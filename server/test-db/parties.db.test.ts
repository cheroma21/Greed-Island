import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { giError, makeCommon, makeSeason, makeUser, newPool, one } from './db';

const db = newPool(10);
let season: string;

beforeAll(async () => {
  season = await makeSeason(db);
});

afterAll(async () => {
  await db.end();
});

async function createParty(leader: string): Promise<string> {
  return (await one<{ id: string }>(db, 'SELECT game.party_create($1, $2) AS id', [leader, season]))
    .id;
}

async function invite(party: string, user: string, by: string, minutes = 5) {
  await db.query(
    `INSERT INTO game.party_invites (party_id, user_id, invited_by, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
    [party, user, by, minutes],
  );
}

const join = (party: string, user: string, max = 6) =>
  db.query('SELECT game.party_join($1, $2, $3)', [party, user, max]);

const size = async (party: string) =>
  Number(
    (
      await one<{ n: string }>(
        db,
        'SELECT count(*)::text AS n FROM game.party_members WHERE party_id = $1',
        [party],
      )
    ).n,
  );

describe('parties', () => {
  it('needs a live invitation, and a player is in one party at a time', async () => {
    const [lead, a, b] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const party = await createParty(lead);
    expect(await giError(createParty(lead))).toBe('GI:in_party');
    expect(await giError(join(party, a))).toBe('GI:no_invite');
    await invite(party, a, lead);
    await join(party, a);
    expect(await size(party)).toBe(2);
    expect(await giError(join(party, a))).toBe('GI:no_invite');

    await invite(party, b, lead, -1);
    expect(await giError(join(party, b))).toBe('GI:no_invite');
    const other = await createParty(b);
    await invite(other, a, b);
    expect(await giError(join(other, a))).toBe('GI:in_party');
    expect(await giError(join('00000000-0000-0000-0000-000000000000', a))).toBe(
      'GI:party_not_found',
    );
  });

  it('never overfills a party when invitations are accepted at once', async () => {
    const lead = await makeUser(db);
    const party = await createParty(lead);
    const guests = await Promise.all([0, 1, 2, 3, 4].map(() => makeUser(db)));
    for (const g of guests) await invite(party, g, lead);
    const results = await Promise.all(guests.map((g) => giError(join(party, g, 3))));
    expect(results.filter((r) => r === null)).toHaveLength(2);
    expect(results.filter((r) => r === 'GI:party_full')).toHaveLength(3);
    expect(await size(party)).toBe(3);
  });

  it('breaks up when the leader leaves', async () => {
    const [lead, a] = [await makeUser(db), await makeUser(db)];
    const party = await createParty(lead);
    await invite(party, a, lead);
    await join(party, a);
    const leave = async (u: string) =>
      (await one<{ r: string }>(db, 'SELECT game.party_leave($1) AS r', [u])).r;
    expect(await leave(a)).toBe('left');
    await invite(party, a, lead);
    await join(party, a);
    expect(await leave(lead)).toBe('disbanded');
    expect(await size(party)).toBe(0);
    expect(await leave(a)).toBe('none');
  });
});

describe('complete_challenge with helpers', () => {
  it('rewards helpers who took part, once per challenge, in the same transaction', async () => {
    const common = await makeCommon(db, season);
    const challenge = (
      await one<{ id: string }>(
        db,
        `INSERT INTO game.challenges (season_id, title, delivery, point, grader, status,
                                      group_min, group_max)
         VALUES ($1, 'Test Group Challenge', 'web',
                 ST_SetSRID(ST_MakePoint(0, 0), 4326)::geography, '{"kind":"steps"}', 'live', 2, 3)
         RETURNING id`,
        [season],
      )
    ).id;
    const [lead, helper, outsider] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    for (const u of [lead, helper, outsider]) {
      await db.query('SELECT game.ensure_player($1, $2)', [u, season]);
    }
    const start = async (leader: string, participants: string[]) =>
      (
        await one<{ id: string }>(
          db,
          `INSERT INTO game.challenge_sessions (challenge_id, season_id, user_id, expires_at,
                                                participants)
           VALUES ($1, $2, $3, now() + interval '30 minutes', $4::uuid[]) RETURNING id`,
          [challenge, season, leader, participants],
        )
      ).id;
    const reward = (userId: string) => ({
      userId,
      xp: 10,
      currency: 3,
      loot: [{ cardId: common, qty: 1 }],
    });
    const complete = (session: string, assists: object[]) =>
      one<{ r: { assistsRewarded: string[] } }>(db, 'SELECT game.complete_challenge($1, $2) AS r', [
        session,
        JSON.stringify({ xp: 10, currency: 3, assists }),
      ]);

    const first = await start(lead, [lead, helper]);
    const { r } = await complete(first, [reward(helper), reward(outsider)]);
    expect(r.assistsRewarded).toEqual([helper]);
    const wallet = async (u: string) =>
      (
        await one<{ currency: string }>(
          db,
          'SELECT currency FROM game.players WHERE user_id = $1 AND season_id = $2',
          [u, season],
        )
      ).currency;
    expect(await wallet(helper)).toBe('3');
    expect(await wallet(outsider)).toBe('0');
    const helperDone = await one<{ n: string }>(
      db,
      'SELECT count(*)::text AS n FROM game.completions WHERE user_id = $1',
      [helper],
    );
    expect(helperDone.n).toBe('0');

    // The helper leads next time: their own completion, but no second helper bonus for lead.
    const second = await start(helper, [helper, lead]);
    const again = await complete(second, [reward(lead)]);
    expect(again.r.assistsRewarded).toEqual([lead]);
    const third = await start(outsider, [outsider, helper]);
    expect((await complete(third, [reward(helper)])).r.assistsRewarded).toEqual([]);
    expect(await wallet(helper)).toBe('6');
  });
});

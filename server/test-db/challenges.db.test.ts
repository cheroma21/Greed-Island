import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  giError,
  grantKey,
  makeCommon,
  makeKeyCard,
  makeSeason,
  makeUser,
  newPool,
  one,
  supply,
} from './db';

const db = newPool(10);
let season: string;
let nextNumber = 60;

beforeAll(async () => {
  season = await makeSeason(db);
});

afterAll(async () => {
  await db.end();
});

async function makeChallenge(cardId: string | null): Promise<string> {
  const row = await one<{ id: string }>(
    db,
    `INSERT INTO game.challenges (season_id, card_def_id, title, delivery, point, grader, status)
     VALUES ($1, $2, 'Test Challenge', 'web', ST_SetSRID(ST_MakePoint(0, 0), 4326)::geography,
             '{"kind":"steps"}', 'live')
     RETURNING id`,
    [season, cardId],
  );
  return row.id;
}

async function startSession(user: string, challenge: string): Promise<string> {
  await db.query('SELECT game.ensure_player($1, $2)', [user, season]);
  const row = await one<{ id: string }>(
    db,
    `INSERT INTO game.challenge_sessions (challenge_id, season_id, user_id, expires_at)
     VALUES ($1, $2, $3, now() + interval '30 minutes') RETURNING id`,
    [challenge, season, user],
  );
  return row.id;
}

function complete(session: string, result: object) {
  return one<{ r: Record<string, unknown> }>(db, 'SELECT game.complete_challenge($1, $2) AS r', [
    session,
    JSON.stringify(result),
  ]);
}

describe('complete_challenge', () => {
  it('grants the Key card, loot, XP and currency and records the completion at once', async () => {
    const card = await makeKeyCard(db, season, nextNumber++, 3);
    const common = await makeCommon(db, season);
    const challenge = await makeChallenge(card);
    const user = await makeUser(db);
    const session = await startSession(user, challenge);

    const { r } = await complete(session, {
      xp: 40,
      level: 2,
      deckSlots: 13,
      currency: 7,
      loot: [{ cardId: common, qty: 2 }],
    });
    expect(r.cardId).toBe(card);
    expect(r.keyGranted).toEqual(expect.any(String));
    expect(r.distinctOwned).toBe(1);

    const player = await one<{ xp: string; level: number; deck_slots: number; currency: string }>(
      db,
      'SELECT xp, level, deck_slots, currency FROM game.players WHERE user_id = $1',
      [user],
    );
    expect(player).toMatchObject({ xp: '40', level: 2, deck_slots: 13, currency: '7' });
    const stack = await one<{ qty: number }>(
      db,
      'SELECT qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2',
      [user, common],
    );
    expect(stack.qty).toBe(2);
    const done = await one<{ received_card: boolean; status: string }>(
      db,
      `SELECT c.received_card, s.status FROM game.completions c
       JOIN game.challenge_sessions s ON s.id = c.session_id WHERE c.session_id = $1`,
      [session],
    );
    expect(done).toEqual({ received_card: true, status: 'passed' });
    const ledger = await one<{ n: string }>(
      db,
      `SELECT count(*)::text AS n FROM game.ledger WHERE ref_type = 'challenge' AND ref_id = $1`,
      [session],
    );
    expect(Number(ledger.n)).toBeGreaterThanOrEqual(2);
  });

  it('completes once per player and closes the session', async () => {
    const challenge = await makeChallenge(await makeKeyCard(db, season, nextNumber++, 3));
    const user = await makeUser(db);
    const first = await startSession(user, challenge);
    await complete(first, { xp: 1 });
    expect(await giError(complete(first, { xp: 1 }))).toBe('GI:session_closed');

    const second = await startSession(user, challenge);
    expect(await giError(complete(second, { xp: 1 }))).toBe('GI:already_completed');
    const missing = '00000000-0000-0000-0000-000000000000';
    expect(await giError(complete(missing, {}))).toBe('GI:session_not_found');
  });

  it('serializes concurrent passes of one session', async () => {
    const card = await makeKeyCard(db, season, nextNumber++, 3);
    const user = await makeUser(db);
    const session = await startSession(user, await makeChallenge(card));
    const results = await Promise.all(
      [0, 1, 2, 3].map(() => giError(complete(session, { xp: 5 }))),
    );
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === 'GI:session_closed')).toHaveLength(3);
    expect((await supply(db, card)).issued).toBe(1);
    const p = await one<{ xp: string }>(db, 'SELECT xp FROM game.players WHERE user_id = $1', [
      user,
    ]);
    expect(p.xp).toBe('5');
  });

  it('still records the completion when the card sold out meanwhile', async () => {
    const card = await makeKeyCard(db, season, nextNumber++, 1);
    await grantKey(db, await makeUser(db), card);
    const user = await makeUser(db);
    const session = await startSession(user, await makeChallenge(card));
    const { r } = await complete(session, { currency: 3 });
    expect(r.keyGranted).toBeNull();
    const done = await one<{ received_card: boolean }>(
      db,
      'SELECT received_card FROM game.completions WHERE session_id = $1',
      [session],
    );
    expect(done.received_card).toBe(false);
  });

  it('rolls everything back when a grant fails', async () => {
    const challenge = await makeChallenge(await makeKeyCard(db, season, nextNumber++, 3));
    const user = await makeUser(db);
    const session = await startSession(user, challenge);
    const notACommon = '00000000-0000-0000-0000-000000000000';
    const err = await giError(complete(session, { xp: 9, loot: [{ cardId: notACommon, qty: 1 }] }));
    expect(err).not.toBeNull();
    const s = await one<{ status: string }>(
      db,
      'SELECT status FROM game.challenge_sessions WHERE id = $1',
      [session],
    );
    expect(s.status).toBe('active');
    const owned = await one<{ n: string }>(
      db,
      'SELECT count(*)::text AS n FROM game.card_instances WHERE owner_user_id = $1',
      [user],
    );
    expect(owned.n).toBe('0');
  });
});

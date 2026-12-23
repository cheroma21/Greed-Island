import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { giError, grantKey, makeKeyCard, makeSeason, makeUser, newPool, one, type Db } from './db';

const db = newPool();
// Only one season can run at a time, so each test puts the developer's own aside first.
let parked: { id: string; status: string } | undefined;
beforeAll(async () => {
  parked = (
    await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM game.seasons WHERE status IN ('live', 'post_win')`,
    )
  ).rows[0];
  if (parked) await setStatus(parked.id, 'archived');
});
afterAll(async () => {
  await retire();
  await db.query(`DELETE FROM game.prize_exclusions WHERE reason = 'Test staff'`);
  if (parked) await setStatus(parked.id, parked.status);
  await db.end();
});

const setStatus = (id: string, status: string) =>
  db.query('UPDATE game.seasons SET status = $2 WHERE id = $1', [id, status]);
let current: string | undefined;
async function retire() {
  if (!current) return;
  // Test seasons only: real ones can't drop a pending finale.
  await db.query('DELETE FROM game.finales WHERE season_id = $1', [current]);
  await setStatus(current, 'archived');
  current = undefined;
}

/** A live season with Key cards #1-99 (two copies each) and the prize card. */
async function liveSeason() {
  await retire();
  const season = await makeSeason(db);
  current = season;
  const cards: string[] = [];
  for (let n = 1; n <= 99; n++) cards.push(await makeKeyCard(db, season, n, 2));
  await makeKeyCard(db, season, 100, 1);
  await setStatus(season, 'live');
  return { season, cards };
}
const finaleOf = async (season: string) =>
  (
    await db.query<{
      id: string;
      triggered_by: string;
      state: string;
      starts_at: Date;
      delays: number;
    }>('SELECT * FROM game.finales WHERE season_id = $1', [season])
  ).rows[0];
/** Hands a copy to someone else the way a trade does, ledger row included. */
async function move(on: Db, copy: string, to: string, season: string) {
  await on.query('SELECT game.ensure_player($1, $2)', [to, season]);
  await on.query(`UPDATE game.card_instances SET zone = 'deck' WHERE id = $1`, [copy]);
  await on.query(
    `SELECT game.transfer_key_card(owner_user_id, $2, $3, id, interval '0', 'test')
     FROM game.card_instances WHERE id = $1`,
    [copy, to, season],
  );
}
async function own(user: string, cards: string[]) {
  for (const c of cards) await grantKey(db, user, c);
}
const giveQuestions = (season: string, n: number) =>
  db.query(
    `INSERT INTO game.quiz_questions (season_id, ordinal, sealed)
     SELECT $1, g, 'test' FROM generate_series(1, $2::int) g ON CONFLICT DO NOTHING`,
    [season, n],
  );
const advance = (season: string, at: Date, questions = 3) =>
  one<{ did: string | null }>(db, 'SELECT game.finale_advance($1, $2, 30, 5, $3) AS did', [
    season,
    questions,
    at,
  ]).then((r) => r.did);
const answer = (finale: string, user: string, ordinal: number, correct: boolean, ms: number) =>
  db.query('INSERT INTO game.finale_answers VALUES ($1, $2, $3, 0, $4, $5, now())', [
    finale,
    user,
    ordinal,
    correct,
    ms,
  ]);
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

describe('start time', () => {
  it.each([
    ['4 PM: tonight', '2026-07-01T16:00-05', '2026-07-01T20:00-05'],
    ['exactly 2 hours', '2026-07-01T18:00-05', '2026-07-01T20:00-05'],
    ['a moment later', '2026-07-01T18:00:01-05', '2026-07-02T20:00-05'],
    ['7:30 PM: tomorrow', '2026-07-01T19:30-05', '2026-07-02T20:00-05'],
    ['after midnight', '2026-07-01T00:30-05', '2026-07-01T20:00-05'],
    ['clocks go forward overnight', '2027-03-13T21:00-06', '2027-03-14T20:00-05'],
    ['clocks go back overnight', '2026-10-31T21:00-05', '2026-11-01T20:00-06'],
    ['new year', '2026-12-31T22:00-06', '2027-01-01T20:00-06'],
  ])('%s', async (_what, now, start) => {
    const r = await one<{ ok: boolean }>(
      db,
      'SELECT game.next_finale_start($1::timestamptz) = $2::timestamptz AS ok',
      [now, start],
    );
    expect(r.ok).toBe(true);
  });
});

describe('trigger', () => {
  it('fires on the 99th different card, once, and survives losing cards', async () => {
    const { season, cards } = await liveSeason();
    const [ann, bob] = [await makeUser(db), await makeUser(db)];
    await own(ann, cards.slice(0, 98));
    await grantKey(db, ann, cards[0] ?? '');
    expect(await finaleOf(season)).toBeUndefined();
    const last = await grantKey(db, ann, cards[98] ?? '');
    const f = await finaleOf(season);
    expect(f).toMatchObject({ triggered_by: ann, state: 'scheduled' });
    const wait = (f?.starts_at.getTime() ?? 0) - Date.now();
    expect(wait).toBeGreaterThan(2 * 3_600_000 - 5000);
    expect(wait).toBeLessThan(27 * 3_600_000);
    // The holder loses a card, and someone else finishes too: nothing changes.
    await move(db, last.instance_id, bob, season);
    await own(bob, cards.slice(1, 98));
    const first = await one<{ id: string }>(
      db,
      'SELECT id FROM game.card_instances WHERE owner_user_id = $1 AND card_def_id = $2 LIMIT 1',
      [ann, cards[0]],
    );
    await move(db, first.id, bob, season);
    expect(await finaleOf(season)).toMatchObject({
      id: f?.id,
      triggered_by: ann,
      starts_at: f?.starts_at,
    });
    expect(await giError(setStatus(season, 'archived'))).toBe('GI:finale_pending');
    expect(await giError(setStatus(season, 'post_win'))).toBe('GI:finale_pending');
  });

  it('fires when the last two cards land at the same moment, by any route', async () => {
    const { season, cards } = await liveSeason();
    const [ann, bob] = [await makeUser(db), await makeUser(db)];
    await own(ann, cards.slice(0, 97));
    const traded = await grantKey(db, bob, cards[97] ?? '');
    const [a, b] = [await db.connect(), await db.connect()];
    await Promise.all([a.query('BEGIN'), b.query('BEGIN')]);
    await move(a, traded.instance_id, ann, season);
    await grantKey(b, ann, cards[98] ?? '');
    await Promise.all([a.query('COMMIT'), b.query('COMMIT')]);
    a.release();
    b.release();
    expect(await finaleOf(season)).toMatchObject({ triggered_by: ann });
  });

  it('ignores a swap that only passes through 99', async () => {
    const { season, cards } = await liveSeason();
    const ann = await makeUser(db);
    await own(ann, cards.slice(0, 98));
    const c = await db.connect();
    await c.query('BEGIN');
    const extra = await grantKey(c, ann, cards[98] ?? '');
    await move(c, extra.instance_id, await makeUser(db), season);
    await c.query('COMMIT');
    c.release();
    expect(await finaleOf(season)).toBeUndefined();
  });
});

describe('running it', () => {
  async function triggered() {
    const { season, cards } = await liveSeason();
    const holder = await makeUser(db);
    await own(holder, cards);
    const f = await finaleOf(season);
    if (!f) throw new Error('no finale');
    return { season, f };
  }

  it('arms complete quizzes, locks them, scores once, and hands over the prize', async () => {
    const { season, f } = await triggered();
    expect(await advance(season, plus(f.starts_at, -6))).toBeNull();
    await giveQuestions(season, 2);
    expect(await advance(season, plus(f.starts_at, -4))).toBe('not_ready');
    await giveQuestions(season, 3);
    expect(await advance(season, plus(f.starts_at, -4))).toBe('armed');
    expect(await giError(giveQuestions(season, 4))).toBe('GI:quiz_locked');
    expect(
      await giError(db.query('DELETE FROM game.quiz_questions WHERE season_id = $1', [season])),
    ).toBe('GI:quiz_locked');

    const [slow, fast, tester, skipper] = await Promise.all([1, 2, 3, 4].map(() => makeUser(db)));
    for (const [user, ms] of [
      [slow, 9000],
      [fast, 8000],
      [tester, 100],
    ] as const) {
      for (const n of [1, 2]) await answer(f.id, user ?? '', n, true, ms);
      await answer(f.id, user ?? '', 3, false, ms);
    }
    // As many right, faster on those, but a question left out costs its full time.
    for (const n of [1, 2]) await answer(f.id, skipper ?? '', n, true, 1000);
    await db.query(`INSERT INTO game.prize_exclusions VALUES ($1, 'Test staff', $1)`, [tester]);

    expect(await advance(season, plus(f.starts_at, 1.7))).toBeNull();
    const race = await Promise.all(
      [1, 2, 3, 4, 5].map(() => advance(season, plus(f.starts_at, 2))),
    );
    expect(race.filter((r) => r === 'finished')).toHaveLength(1);
    const standings = await db.query(
      'SELECT user_id, rank, total_ms::int AS ms FROM game.finale_standings($1) ORDER BY rank NULLS LAST',
      [f.id],
    );
    expect(standings.rows).toEqual([
      { user_id: fast, rank: 1, ms: 24_000 },
      { user_id: slow, rank: 2, ms: 27_000 },
      { user_id: skipper, rank: 3, ms: 32_000 },
      { user_id: tester, rank: null, ms: 300 },
    ]);
    expect(
      await one(
        db,
        `SELECT s.status, s.winner_user_id AS winner, c.status AS claim, c.user_id AS claimant,
           (SELECT owner_user_id FROM game.card_instances i JOIN game.card_defs d ON d.id = i.card_def_id
             WHERE d.season_id = s.id AND d.number = 100) AS prize,
           (SELECT count(*)::int FROM game.ledger WHERE season_id = s.id AND via = 'finale') AS rows
         FROM game.seasons s JOIN game.prize_claims c ON c.finale_id = $2 WHERE s.id = $1`,
        [season, f.id],
      ),
    ).toEqual({
      status: 'post_win',
      winner: fast,
      claim: 'pending',
      claimant: fast,
      prize: fast,
      rows: 1,
    });
    // No more finales, and no payout without both checks.
    expect(await advance(season, plus(f.starts_at, 5))).toBeNull();
    await expect(
      db.query(`UPDATE game.prize_claims SET status = 'paid', id_verified = true`),
    ).rejects.toThrow(/check constraint/);
  });

  it('moves to the next evening when it could not start, or nobody could play', async () => {
    const { season, f } = await triggered();
    expect(await advance(season, plus(f.starts_at, 1))).toBe('delayed');
    const second = await finaleOf(season);
    expect(second).toMatchObject({ state: 'scheduled', delays: 1, announced_at: null });
    expect((second?.starts_at.getTime() ?? 0) - f.starts_at.getTime()).toBeGreaterThan(22 * 3.6e6);

    await giveQuestions(season, 3);
    const start = second?.starts_at ?? new Date();
    expect(await advance(season, plus(start, -1))).toBe('armed');
    const tester = await makeUser(db);
    await db.query(`INSERT INTO game.prize_exclusions VALUES ($1, 'Test staff', $1)`, [tester]);
    await answer(f.id, tester, 1, true, 100);
    expect(await advance(season, plus(start, 2))).toBe('delayed');
    expect(await finaleOf(season)).toMatchObject({ state: 'scheduled', delays: 2 });
    expect(
      await one(db, 'SELECT count(*)::int AS n FROM game.finale_answers WHERE finale_id = $1', [
        f.id,
      ]),
    ).toEqual({ n: 0 });
  });
});

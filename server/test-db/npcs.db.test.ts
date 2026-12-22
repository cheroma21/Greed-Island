import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { giError, makeCommon, makeKeyCard, makeSeason, makeUser, newPool, one } from './db';

const db = newPool();
afterAll(() => db.end());

let season: string;
beforeAll(async () => {
  season = await makeSeason(db);
});

async function makeNpc(o: { gift?: string; limit?: number; active?: boolean; in?: string } = {}) {
  const row = await one<{ id: string }>(
    db,
    `INSERT INTO game.npcs (season_id, name, point, persona, daily_turn_limit, gift_card_id, gift_when, active)
     VALUES ($1, 'Test Character', ST_SetSRID(ST_MakePoint(-91.18, 30.45), 4326)::geography, 'Test.',
             $2, $3, 'Test.', $4) RETURNING id`,
    [o.in ?? season, o.limit ?? 10, o.gift ?? null, o.active ?? true],
  );
  return row.id;
}
const reserve = (user: string | null, npc: string, ceiling = 1e9) =>
  one<{ id: string }>(db, `SELECT game.npc_reserve_turn($1, $2, 'hi', $3, 6000) AS id`, [
    user,
    npc,
    ceiling,
  ]).then((r) => r.id);
const finish = (turn: string, outcome = 'ok', gift = false, tokens = 100) =>
  one<{ g: boolean }>(db, 'SELECT game.npc_finish_turn($1, $2, $3, $4, 0, $5) AS g', [
    turn,
    outcome,
    'Test reply.',
    tokens,
    gift,
  ]).then((r) => r.g);

describe('NPC turns', () => {
  it('lets one message through at a time, and gives failed turns back', async () => {
    const user = await makeUser(db);
    const npc = await makeNpc({ limit: 2 });
    const race = await Promise.allSettled(Array.from({ length: 6 }, () => reserve(user, npc)));
    const won = race.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    expect(won).toHaveLength(1);
    expect(await giError(reserve(user, npc))).toBe('GI:npc_busy');
    await finish(won[0] ?? '', 'failed');
    await finish(await reserve(user, npc));
    const last = await reserve(user, npc);
    await finish(last);
    expect(await giError(reserve(user, npc))).toBe('GI:npc_turns_used');
    expect(await giError(finish(last))).toBe('GI:npc_turn_closed');
  });

  it('stops everyone at the token ceiling, counting replies still on the way', async () => {
    const own = await makeSeason(db);
    const npc = await makeNpc({ in: own });
    const users = await Promise.all(Array.from({ length: 5 }, () => makeUser(db)));
    const race = await Promise.all(users.map((u) => giError(reserve(u, npc, 12_000))));
    expect(race.filter((r) => r === null)).toHaveLength(2);
    expect(race.filter((r) => r === 'GI:npc_ceiling')).toHaveLength(3);
  });

  it('gives its gift once per player, through the ledger', async () => {
    const gift = await makeCommon(db, season);
    const npc = await makeNpc({ gift });
    const user = await makeUser(db);
    expect(await finish(await reserve(user, npc), 'deflected', true)).toBe(false);
    expect(await finish(await reserve(user, npc), 'ok', true)).toBe(true);
    expect(await finish(await reserve(user, npc), 'ok', true)).toBe(false);
    expect(
      await one(
        db,
        `SELECT (SELECT qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2) AS held,
                (SELECT count(*)::int FROM game.ledger WHERE to_user = $1 AND via = 'npc') AS rows`,
        [user, gift],
      ),
    ).toEqual({ held: 1, rows: 1 });
  });

  it('never gives a Key card, even if one is set as the gift', async () => {
    const npc = await makeNpc({ gift: await makeKeyCard(db, season, 60, 5) });
    const user = await makeUser(db);
    const turn = await reserve(user, npc);
    expect(await giError(finish(turn, 'ok', true))).toBe('GI:not_common');
  });

  it('lets a Game Master test an inactive character without a gift', async () => {
    const npc = await makeNpc({ active: false, gift: await makeCommon(db, season) });
    expect(await giError(reserve(await makeUser(db), npc))).toBe('GI:npc_not_found');
    expect(await finish(await reserve(null, npc), 'ok', true)).toBe(false);
  });
});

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
let keyNo = 60;

beforeAll(async () => {
  season = await makeSeason(db);
});

afterAll(async () => {
  // The fixture battles carry placeholder state; don't leave them for the expiry sweep.
  await db.query(
    `UPDATE game.battles SET status = 'expired' WHERE season_id = $1 AND status = 'active'`,
    [season],
  );
  await db.end();
});

const STATE = JSON.stringify({ v: 1, round: 1 });
const soon = () => new Date(Date.now() + 10 * 60_000).toISOString();

async function fingerprint(user: string): Promise<unknown> {
  return (
    await one<{ f: unknown }>(db, 'SELECT game.deck_fingerprint($1, $2) AS f', [user, season])
  ).f;
}

async function start(user: string, deck?: unknown, ref = 'spawn-test'): Promise<string> {
  const fp = deck ?? (await fingerprint(user));
  const row = await one<{ id: string }>(
    db,
    `SELECT game.start_battle($1, $2, 'roamer', $3, 'test-seed', $4::jsonb, $5::jsonb, $6) AS id`,
    [user, season, ref, STATE, JSON.stringify(fp), soon()],
  );
  return row.id;
}

async function commit(
  battle: string,
  version: number,
  outcome: string,
  result: Record<string, unknown>,
) {
  return one<{ r: Record<string, unknown> }>(
    db,
    `SELECT game.commit_battle($1, $2, $3, $4::jsonb, NULL, $5::jsonb) AS r`,
    [battle, version, outcome, STATE, JSON.stringify(result)],
  );
}

async function player(user: string) {
  return one<{
    xp: string;
    level: number;
    deck_slots: number;
    currency: string;
    deck_frozen: boolean;
  }>(
    db,
    'SELECT xp, level, deck_slots, currency, deck_frozen FROM game.players WHERE user_id = $1 AND season_id = $2',
    [user, season],
  );
}

/** A player with one Key card and 5 potions in the Deck. */
async function armedPlayer() {
  const user = await makeUser(db);
  await db.query('SELECT game.ensure_player($1, $2)', [user, season]);
  const card = await makeKeyCard(db, season, keyNo++, 5);
  const { instance_id } = await grantKey(db, user, card);
  await db.query(`SELECT game.move_card($1, $2, 'deck')`, [user, instance_id]);
  const potion = await makeCommon(db, season);
  await db.query(`SELECT game.grant_stack($1, $2, 5, 'admin', 'test', NULL, NULL)`, [user, potion]);
  await db.query(`SELECT game.move_stack($1, $2, $3, 'deck', 5)`, [user, season, potion]);
  return { user, card, instance: instance_id, potion };
}

describe('start_battle', () => {
  it('freezes the Deck and allows one open battle', async () => {
    const { user } = await armedPlayer();
    await start(user);
    expect((await player(user)).deck_frozen).toBe(true);
    expect(await giError(start(user))).toBe('GI:battle_active');
  });

  it('refuses when the Deck changed since the snapshot', async () => {
    const { user, potion } = await armedPlayer();
    const stale = await fingerprint(user);
    await db.query(`SELECT game.move_stack($1, $2, $3, 'binder', 1)`, [user, season, potion]);
    expect(await giError(start(user, stale))).toBe('GI:deck_changed');
    expect((await player(user)).deck_frozen).toBe(false);
  });

  it('blocks Deck moves while frozen', async () => {
    const { user, potion } = await armedPlayer();
    await start(user);
    expect(
      await giError(
        db.query(`SELECT game.move_stack($1, $2, $3, 'binder', 1)`, [user, season, potion]),
      ),
    ).toBe('GI:deck_frozen');
  });
});

describe('save_battle_turn', () => {
  it('advances the version and rejects stale writers', async () => {
    const { user } = await armedPlayer();
    const battle = await start(user);
    const save = (v: number) =>
      db.query(`SELECT game.save_battle_turn($1, $2, $3::jsonb, '{"type":"attack"}', $4)`, [
        battle,
        v,
        STATE,
        soon(),
      ]);
    await save(0);
    expect(await giError(save(0))).toBe('GI:battle_conflict');
    await save(1);
    const row = await one<{ version: number; n: number }>(
      db,
      'SELECT version, jsonb_array_length(actions) AS n FROM game.battles WHERE id = $1',
      [battle],
    );
    expect(row).toEqual({ version: 2, n: 2 });
  });
});

describe('commit_battle', () => {
  it('spends used cards, pays out and unfreezes in one step', async () => {
    const { user, card, instance, potion } = await armedPlayer();
    const loot = await makeCommon(db, season);
    const battle = await start(user);
    const before = await supply(db, card);
    const { r } = await commit(battle, 0, 'victory', {
      xp: 120,
      level: 3,
      deckSlots: 14,
      currency: 7,
      consumeKeys: [instance],
      consumeStacks: [{ cardId: potion, qty: 2 }],
      loot: [{ cardId: loot, qty: 3 }],
      keyReward: null,
      spawnId: 'spawn-test',
      lairId: null,
    });
    expect(r.keyGranted).toBeNull();

    const p = await player(user);
    expect(p).toMatchObject({ level: 3, deck_slots: 14, deck_frozen: false });
    expect(Number(p.xp)).toBe(120);
    expect(Number(p.currency)).toBe(7);
    // The Key card goes back to the pool.
    expect((await supply(db, card)).burned).toBe(before.burned + 1);
    const stacks = await db.query(
      `SELECT card_def_id::text AS c, zone, qty FROM game.stacks WHERE user_id = $1 ORDER BY qty`,
      [user],
    );
    expect(stacks.rows).toEqual(
      expect.arrayContaining([
        { c: potion, zone: 'deck', qty: 3 },
        { c: loot, zone: 'binder', qty: 3 },
      ]),
    );
    const defeat = await db.query(
      'SELECT 1 FROM game.spawn_defeats WHERE user_id = $1 AND spawn_id = $2',
      [user, 'spawn-test'],
    );
    expect(defeat.rowCount).toBe(1);
    const b = await one<{ status: string }>(db, 'SELECT status FROM game.battles WHERE id = $1', [
      battle,
    ]);
    expect(b.status).toBe('victory');
    // A new battle can start now.
    await start(user, undefined, 'spawn-2');
  });

  it('rolls everything back if one consume fails', async () => {
    const { user, potion } = await armedPlayer();
    const battle = await start(user);
    const err = await giError(
      commit(battle, 0, 'defeat', { consumeStacks: [{ cardId: potion, qty: 99 }] }),
    );
    expect(err).toBe('GI:not_enough');
    expect((await player(user)).deck_frozen).toBe(true);
    const b = await one<{ status: string }>(db, 'SELECT status FROM game.battles WHERE id = $1', [
      battle,
    ]);
    expect(b.status).toBe('active');
  });

  it('records no defeat on a loss and refuses a second commit', async () => {
    const { user } = await armedPlayer();
    const battle = await start(user, undefined, 'spawn-lost');
    await commit(battle, 0, 'fled', { spawnId: 'spawn-lost' });
    const defeat = await db.query('SELECT 1 FROM game.spawn_defeats WHERE user_id = $1', [user]);
    expect(defeat.rowCount).toBe(0);
    expect(await giError(commit(battle, 1, 'victory', {}))).toBe('GI:battle_conflict');
    expect(await giError(commit(battle, 0, 'nonsense', {}))).toBe('GI:bad_outcome');
  });

  it('grants a Key card reward, or skips it when sold out', async () => {
    const reward = await makeKeyCard(db, season, keyNo++, 1);
    const a = await armedPlayer();
    const first = await commit(await start(a.user), 0, 'victory', { keyReward: reward });
    expect(first.r.keyGranted).toEqual(expect.any(String));

    const b = await armedPlayer();
    const second = await commit(await start(b.user), 0, 'victory', { keyReward: reward });
    expect(second.r.keyGranted).toBeNull();
    expect((await player(b.user)).deck_frozen).toBe(false);
  });
});

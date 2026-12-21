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
} from './db';

const db = newPool(10);
let season: string;
let remoteCard: string;
let potion: string;
let nextNumber = 1;
const STATE = '{"v":1}';

beforeAll(async () => {
  season = await makeSeason(db);
  remoteCard = await makeCommon(db, season, 'remote_party');
  potion = await makeCommon(db, season);
});

afterAll(async () => {
  // Fixture battles carry placeholder state; don't leave them for the expiry sweep.
  await db.query(
    `UPDATE game.battles SET status = 'expired' WHERE season_id = $1 AND status = 'active'`,
    [season],
  );
  await db.query(`UPDATE game.battle_participants SET active = false WHERE season_id = $1`, [
    season,
  ]);
  await db.end();
});

async function player(potions = 0, remoteCards = 0): Promise<string> {
  const u = await makeUser(db);
  await db.query('SELECT game.ensure_player($1, $2)', [u, season]);
  for (const [card, qty] of [
    [potion, potions],
    [remoteCard, remoteCards],
  ] as const) {
    if (qty === 0) continue;
    await db.query(`SELECT game.grant_stack($1, $2, $3, 'admin', 'test', NULL, NULL)`, [
      u,
      card,
      qty,
    ]);
    await db.query('SELECT game.move_stack($1, $2, $3, $4, $5)', [u, season, card, 'deck', qty]);
  }
  return u;
}

async function keyInDeck(user: string): Promise<string> {
  const card = await makeKeyCard(db, season, nextNumber++, 5);
  const { instance_id } = await grantKey(db, user, card);
  await db.query('SELECT game.move_card($1, $2, $3)', [user, instance_id, 'deck']);
  return instance_id;
}

const frozen = async (u: string) =>
  (
    await one<{ f: boolean }>(db, 'SELECT deck_frozen AS f FROM game.players WHERE user_id = $1', [
      u,
    ])
  ).f;

const challenge = (a: string, b: string, cooldown = 60) =>
  one<{ id: string }>(db, 'SELECT game.pvp_challenge($1, $2, $3, 3, $4) AS id', [
    a,
    b,
    season,
    cooldown,
  ]);

async function members(users: string[], remote: string[] = []) {
  const out = [];
  for (const u of [...users, ...remote]) {
    const { fp } = await one<{ fp: object }>(db, 'SELECT game.deck_fingerprint($1, $2) AS fp', [
      u,
      season,
    ]);
    out.push({ userId: u, combatantId: `p:${u}`, deck: fp, remote: remote.includes(u) });
  }
  return JSON.stringify(out);
}

function startMulti(
  leader: string,
  list: string,
  opts: { kind?: string; challenge?: string | null; remoteCard?: boolean; perDay?: number } = {},
) {
  const kind = opts.kind ?? 'pve';
  return one<{ id: string }>(
    db,
    `SELECT game.start_battle_multi($1, $2, $3, $4, 'ref', 'seed', $5::jsonb, $6::jsonb,
            now() + interval '10 minutes', NULL, $7, $8, $9) AS id`,
    [
      leader,
      season,
      kind,
      kind === 'pvp' ? 'pvp' : 'roamer',
      STATE,
      list,
      opts.challenge ?? null,
      opts.remoteCard ?? false,
      opts.perDay ?? 3,
    ],
  );
}

describe('PvP challenges', () => {
  it('freeze both Decks; a decline unfreezes and starts the cooldown, a cancel does not', async () => {
    const a = await player();
    const b = await player();
    const c = await player();
    const { id } = await challenge(a, b);
    expect([await frozen(a), await frozen(b)]).toEqual([true, true]);
    expect(await giError(challenge(c, b))).toBe('GI:pvp_busy');
    expect(await giError(challenge(a, c))).toBe('GI:deck_frozen');
    expect(await giError(db.query('SELECT game.pvp_close($1, $2)', [id, c]))).toBe(
      'GI:pvp_not_found',
    );

    const { s } = await one<{ s: string }>(db, 'SELECT game.pvp_close($1, $2) AS s', [id, b]);
    expect(s).toBe('declined');
    expect([await frozen(a), await frozen(b)]).toEqual([false, false]);
    expect(await giError(challenge(b, a))).toBe('GI:pvp_cooldown');
    expect(await giError(challenge(b, a, 0))).toBeNull();

    const d = await player();
    const e = await player();
    const second = await challenge(d, e);
    expect(
      (await one<{ s: string }>(db, 'SELECT game.pvp_close($1, $2) AS s', [second.id, d])).s,
    ).toBe('cancelled');
    expect(await giError(challenge(e, d))).toBeNull();
  });

  it('lapse unanswered and unfreeze both Decks', async () => {
    const a = await player();
    const b = await player();
    const { id } = await challenge(a, b);
    await db.query(
      `UPDATE game.pvp_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    await db.query('SELECT game.expire_pvp_challenges($1)', [b]);
    const row = await one<{ status: string }>(
      db,
      'SELECT status FROM game.pvp_challenges WHERE id = $1',
      [id],
    );
    expect(row.status).toBe('expired');
    expect([await frozen(a), await frozen(b)]).toEqual([false, false]);
  });

  it('only one of two simultaneous challenges to the same player succeeds', async () => {
    const a = await player();
    const b = await player();
    const target = await player();
    const results = await Promise.all([
      giError(challenge(a, target)),
      giError(challenge(b, target)),
    ]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === 'GI:pvp_busy' || r === 'GI:deck_frozen')).toHaveLength(1);
  });

  it('accepting starts the duel; the loser hands one used item to the winner', async () => {
    const a = await player();
    const b = await player(2);
    const blade = await keyInDeck(b);
    const { id } = await challenge(a, b);
    const battle = await startMulti(a, await members([a, b]), { kind: 'pvp', challenge: id });
    const ch = await one<{ status: string; battle_id: string }>(
      db,
      'SELECT status, battle_id::text FROM game.pvp_challenges WHERE id = $1',
      [id],
    );
    expect(ch).toEqual({ status: 'accepted', battle_id: battle.id });
    expect(await giError(startMulti(a, await members([a]), {}))).toBe('GI:battle_active');

    const result = {
      members: [
        {
          userId: a,
          xp: 0,
          level: 1,
          deckSlots: 12,
          currency: 0,
          consumeKeys: [],
          consumeStacks: [],
          loot: [],
        },
        {
          userId: b,
          xp: 0,
          level: 1,
          deckSlots: 12,
          currency: 0,
          consumeKeys: [],
          consumeStacks: [{ cardId: potion, qty: 1 }],
          loot: [],
        },
      ],
      spawnId: null,
      lairId: null,
      steal: { from: b, to: a, key: true, ref: blade },
    };
    const { r } = await one<{ r: { steal: { taken: boolean } } }>(
      db,
      `SELECT game.commit_battle_multi($1, 0, 'victory', $2::jsonb, NULL, $3::jsonb) AS r`,
      [battle.id, STATE, JSON.stringify(result)],
    );
    expect(r.steal.taken).toBe(true);
    const owner = await one<{ o: string; zone: string; via: string }>(
      db,
      'SELECT owner_user_id::text AS o, zone, acquired_via AS via FROM game.card_instances WHERE id = $1',
      [blade],
    );
    expect(owner).toEqual({ o: a, zone: 'binder', via: 'pvp' });
    const ledger = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM game.ledger WHERE card_instance_id = $1 AND op = 'transfer' AND via = 'pvp'`,
      [blade],
    );
    expect(ledger.n).toBe(1);
    expect([await frozen(a), await frozen(b)]).toEqual([false, false]);
    const potions = await one<{ qty: number }>(
      db,
      `SELECT qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2 AND zone = 'deck'`,
      [b, potion],
    );
    expect(potions.qty).toBe(1);
    const active = await one<{ n: number }>(
      db,
      'SELECT count(*)::int AS n FROM game.battle_participants WHERE battle_id = $1 AND active',
      [battle.id],
    );
    expect(active.n).toBe(0);
  });

  it('can only be accepted for the challenge’s own two players', async () => {
    const a = await player();
    const b = await player();
    const c = await player();
    const { id } = await challenge(a, b);
    expect(
      await giError(startMulti(a, await members([a, c]), { kind: 'pvp', challenge: id })),
    ).toBe('GI:bad_members');
    expect(
      await giError(startMulti(b, await members([b, a]), { kind: 'pvp', challenge: id })),
    ).toBe('GI:bad_members');
  });
});

describe('party battles', () => {
  it('freeze every member, refuse busy members and changed Decks, and commit for all', async () => {
    const leader = await player();
    const m1 = await player(1);
    const busy = await player();
    await startMulti(busy, await members([busy]));
    expect(await giError(startMulti(leader, await members([leader, busy])))).toBe(
      'GI:battle_active',
    );

    const list = await members([leader, m1]);
    await db.query(`SELECT game.grant_stack($1, $2, 1, 'admin', 'test', NULL, NULL)`, [m1, potion]);
    await db.query('SELECT game.move_stack($1, $2, $3, $4, 1)', [m1, season, potion, 'deck']);
    expect(await giError(startMulti(leader, list))).toBe('GI:deck_changed');

    const battle = await startMulti(leader, await members([leader, m1]));
    expect([await frozen(leader), await frozen(m1)]).toEqual([true, true]);
    const member = (u: string, xp: number, loot: object[]) => ({
      userId: u,
      xp,
      level: 2,
      deckSlots: 12,
      currency: 7,
      consumeKeys: [],
      consumeStacks: [],
      loot,
    });
    await db.query(
      `SELECT game.commit_battle_multi($1, 0, 'victory', $2::jsonb, NULL, $3::jsonb)`,
      [
        battle.id,
        STATE,
        JSON.stringify({
          members: [member(leader, 40, []), member(m1, 40, [{ cardId: potion, qty: 2 }])],
          spawnId: 'test-spawn',
          lairId: null,
          steal: null,
        }),
      ],
    );
    const rows = await db.query<{ xp: string; currency: string; deck_frozen: boolean }>(
      `SELECT xp, currency, deck_frozen FROM game.players WHERE user_id = ANY($1::uuid[]) ORDER BY user_id`,
      [[leader, m1]],
    );
    expect(rows.rows.map((r) => [Number(r.xp), Number(r.currency), r.deck_frozen])).toEqual([
      [40, 7, false],
      [40, 7, false],
    ]);
    const defeats = await one<{ n: number }>(
      db,
      `SELECT count(*)::int AS n FROM game.spawn_defeats WHERE spawn_id = 'test-spawn' AND user_id = ANY($1::uuid[])`,
      [[leader, m1]],
    );
    expect(defeats.n).toBe(2);
  });
});

describe('remote party card', () => {
  async function ready(user: string, leader: string) {
    await db.query(
      `INSERT INTO game.remote_ready (user_id, leader_id, season_id, expires_at)
       VALUES ($1, $2, $3, now() + interval '10 minutes')
       ON CONFLICT (user_id) DO UPDATE SET leader_id = $2, expires_at = EXCLUDED.expires_at`,
      [user, leader, season],
    );
  }
  const close = (battle: string) =>
    db.query(
      `SELECT game.commit_battle_multi($1, 0, 'fled', $2::jsonb, NULL, '{"members":[]}'::jsonb)`,
      [battle, STATE],
    );

  it('needs the friend’s offer and a card, spends one card, and stops at the daily limit', async () => {
    const leader = await player(0, 3);
    const friend = await player();
    const noCard = await player();
    expect(
      await giError(startMulti(leader, await members([leader], [friend]), { remoteCard: true })),
    ).toBe('GI:remote_not_ready');
    await ready(friend, noCard);
    expect(
      await giError(startMulti(noCard, await members([noCard], [friend]), { remoteCard: true })),
    ).toBe('GI:no_remote_card');

    await ready(friend, leader);
    const first = await startMulti(leader, await members([leader], [friend]), { remoteCard: true });
    const offer = await db.query('SELECT 1 FROM game.remote_ready WHERE user_id = $1', [friend]);
    expect(offer.rowCount).toBe(0);
    const cards = await one<{ qty: number }>(
      db,
      `SELECT qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2 AND zone = 'deck'`,
      [leader, remoteCard],
    );
    expect(cards.qty).toBe(2);
    const remote = await one<{ remote: boolean }>(
      db,
      'SELECT remote FROM game.battle_participants WHERE battle_id = $1 AND user_id = $2',
      [first.id, friend],
    );
    expect(remote.remote).toBe(true);
    await close(first.id);

    await ready(friend, leader);
    expect(
      await giError(
        startMulti(leader, await members([leader], [friend]), { remoteCard: true, perDay: 1 }),
      ),
    ).toBe('GI:remote_limit');
  });
});

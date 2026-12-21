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
let tradeCard: string;
let potion: string;
let nextNumber = 1;

beforeAll(async () => {
  season = await makeSeason(db);
  tradeCard = await makeCommon(db, season, 'trade');
  potion = await makeCommon(db, season);
});

afterAll(async () => {
  await db.end();
});

/** A player with `trades` trade cards and `potions` potions in their Deck. */
async function trader(trades = 1, potions = 0): Promise<string> {
  const u = await makeUser(db);
  for (const [card, qty] of [
    [tradeCard, trades],
    [potion, potions],
  ] as const) {
    if (qty === 0) continue;
    await db.query(`SELECT game.grant_stack($1, $2, $3, 'admin', 'test', NULL, NULL)`, [
      u,
      card,
      qty,
    ]);
    await db.query('SELECT game.move_stack($1, $2, $3, $4, $5)', [u, season, card, 'deck', qty]);
  }
  await db.query('SELECT game.ensure_player($1, $2)', [u, season]);
  return u;
}

async function keyInDeck(user: string): Promise<string> {
  const card = await makeKeyCard(db, season, nextNumber++, 5);
  const { instance_id } = await grantKey(db, user, card);
  await db.query('SELECT game.move_card($1, $2, $3)', [user, instance_id, 'deck']);
  return instance_id;
}

async function open(a: string, b: string): Promise<string> {
  return (
    await one<{ id: string }>(db, 'SELECT game.open_trade($1, $2, $3, 10) AS id', [a, b, season])
  ).id;
}

/** Sets both offers and confirmations the way the RPCs do; returns the version. */
async function agree(trade: string, aOffer: object, bOffer: object): Promise<number> {
  const r = await one<{ version: number }>(
    db,
    `UPDATE game.trades SET a_offer = $2, b_offer = $3, a_confirmed = true, b_confirmed = true,
            version = version + 1
     WHERE id = $1 RETURNING version`,
    [trade, JSON.stringify(aOffer), JSON.stringify(bOffer)],
  );
  return r.version;
}

const execute = (trade: string, version: number) =>
  db.query(`SELECT game.execute_trade($1, $2, interval '24 hours')`, [trade, version]);

const stack = async (user: string, card: string, zone: string) =>
  (
    await db.query<{ qty: number }>(
      'SELECT qty FROM game.stacks WHERE user_id = $1 AND card_def_id = $2 AND zone = $3',
      [user, card, zone],
    )
  ).rows[0]?.qty ?? 0;

describe('trades', () => {
  it('swaps everything at once into Binders, spends a trade card each, and locks Key cards', async () => {
    const a = await trader(1, 3);
    const b = await trader(2);
    const key = await keyInDeck(b);
    const trade = await open(a, b);
    const v = await agree(
      trade,
      { keys: [], commons: [{ cardId: potion, qty: 2 }] },
      { keys: [key], commons: [] },
    );
    await execute(trade, v);

    const card = await one<{
      owner_user_id: string;
      zone: string;
      locked: boolean;
      acquired_via: string;
    }>(
      db,
      `SELECT owner_user_id, zone, trade_locked_until > now() + interval '23 hours' AS locked,
              acquired_via FROM game.card_instances WHERE id = $1`,
      [key],
    );
    expect(card).toEqual({ owner_user_id: a, zone: 'binder', locked: true, acquired_via: 'trade' });
    expect(await stack(a, potion, 'deck')).toBe(1);
    expect(await stack(b, potion, 'binder')).toBe(2);
    expect(await stack(a, tradeCard, 'deck')).toBe(0);
    expect(await stack(b, tradeCard, 'deck')).toBe(1);
    const ledger = await one<{ transfers: string; consumes: string }>(
      db,
      `SELECT count(*) FILTER (WHERE op = 'transfer')::text AS transfers,
              count(*) FILTER (WHERE op = 'consume')::text AS consumes
       FROM game.ledger WHERE ref_id = $1`,
      [trade],
    );
    expect(ledger).toEqual({ transfers: '2', consumes: '2' });
    expect(await giError(execute(trade, v))).toBe('GI:trade_closed');

    // The received copy can't go straight back out.
    await db.query('SELECT game.move_card($1, $2, $3)', [a, key, 'deck']);
    const back = await open(a, b);
    const v2 = await agree(back, { keys: [key], commons: [] }, { keys: [], commons: [] });
    await db.query(`SELECT game.grant_stack($1, $2, 1, 'admin', 'test', NULL, NULL)`, [
      a,
      tradeCard,
    ]);
    await db.query('SELECT game.move_stack($1, $2, $3, $4, 1)', [a, season, tradeCard, 'deck']);
    expect(await giError(execute(back, v2))).toBe('GI:trade_locked');
  });

  it('is all-or-nothing when an item left the Deck', async () => {
    const a = await trader(1, 2);
    const b = await trader(1);
    const key = await keyInDeck(b);
    const trade = await open(a, b);
    const v = await agree(
      trade,
      { keys: [], commons: [{ cardId: potion, qty: 2 }] },
      { keys: [key], commons: [] },
    );
    await db.query('SELECT game.move_card($1, $2, $3)', [b, key, 'binder']);
    expect(await giError(execute(trade, v))).toBe('GI:not_in_deck');
    expect(await stack(a, potion, 'deck')).toBe(2);
    expect(await stack(a, tradeCard, 'deck')).toBe(1);
    expect(await stack(b, tradeCard, 'deck')).toBe(1);
  });

  it('needs both confirmations on the current version, trade cards, and unfrozen Decks', async () => {
    const a = await trader(1, 1);
    const b = await trader(0);
    const trade = await open(a, b);
    const v = await agree(
      trade,
      { keys: [], commons: [{ cardId: potion, qty: 1 }] },
      { keys: [], commons: [] },
    );
    expect(await giError(execute(trade, v - 1))).toBe('GI:trade_conflict');
    expect(await giError(execute(trade, v))).toBe('GI:no_trade_card');

    await db.query(`UPDATE game.trades SET status = 'cancelled' WHERE id = $1`, [trade]);
    const c = await trader(1);
    const t2 = await open(a, c);
    const v2 = await agree(
      t2,
      { keys: [], commons: [{ cardId: potion, qty: 1 }] },
      { keys: [], commons: [] },
    );
    await db.query('SELECT game.set_deck_frozen($1, $2, true)', [c, season]);
    expect(await giError(execute(t2, v2))).toBe('GI:deck_frozen');
    await db.query('SELECT game.set_deck_frozen($1, $2, false)', [c, season]);
    const empty = await agree(t2, { keys: [], commons: [] }, { keys: [], commons: [] });
    expect(await giError(execute(t2, empty))).toBe('GI:empty_trade');
  });

  it('allows one open trade per player, even when opened at the same moment', async () => {
    const [a, b, c] = [await trader(), await trader(), await trader()];
    const results = await Promise.all([
      giError(open(a, b)),
      giError(open(c, a)),
      giError(open(b, c)),
    ]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === 'GI:in_trade')).toHaveLength(2);
  });

  it('lets an idle trade expire', async () => {
    const [a, b] = [await trader(), await trader()];
    const trade = await open(a, b);
    await db.query(
      `UPDATE game.trades SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [trade],
    );
    expect(await giError(open(a, b))).toBeNull();
    const old = await one<{ status: string }>(db, 'SELECT status FROM game.trades WHERE id = $1', [
      trade,
    ]);
    expect(old.status).toBe('expired');
  });
});

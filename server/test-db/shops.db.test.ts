import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { giError, makeCommon, makeKeyCard, makeSeason, makeUser, newPool, one } from './db';

const db = newPool();
afterAll(() => db.end());

const AREA = JSON.stringify({
  type: 'Polygon',
  coordinates: [
    [
      [-91.19, 30.45],
      [-91.18, 30.45],
      [-91.18, 30.46],
      [-91.19, 30.45],
    ],
  ],
});

let season: string;
let user: string;
beforeAll(async () => {
  season = await makeSeason(db);
});

async function saveShop(items: object[], id = randomUUID()) {
  await db.query('SELECT game.save_shop($1, $2, $3, $4, $5, $6, $7)', [
    id,
    'Test Shop',
    AREA,
    season,
    '',
    true,
    JSON.stringify(items),
  ]);
  return id;
}
const trade = (shop: string, card: string, side: string, qty: number, unit: number, who = user) =>
  db.query('SELECT game.shop_trade($1, $2, $3, $4, $5, $6) AS c', [
    who,
    shop,
    card,
    side,
    qty,
    unit,
  ]);
const balance = async () =>
  Number(
    (
      await one<{ currency: string }>(
        db,
        'SELECT currency FROM game.players WHERE user_id = $1 AND season_id = $2',
        [user, season],
      )
    ).currency,
  );
async function rich(amount: number) {
  user = await makeUser(db);
  await db.query('INSERT INTO game.players (user_id, season_id, currency) VALUES ($1, $2, $3)', [
    user,
    season,
    amount,
  ]);
}

describe('shops', () => {
  it('trades currency for Commons and back, with ledger rows', async () => {
    await rich(100);
    const card = await makeCommon(db, season);
    const shop = await saveShop([{ cardId: card, price: 10, buyback: 4 }]);
    await trade(shop, card, 'buy', 3, 10);
    expect(await balance()).toBe(70);
    await trade(shop, card, 'sell', 2, 4);
    expect(await balance()).toBe(78);
    const { rows } = await db.query(
      'SELECT op, qty, via FROM game.ledger WHERE card_def_id = $1 ORDER BY id',
      [card],
    );
    expect(rows).toEqual([
      { op: 'grant', qty: 3, via: 'shop' },
      { op: 'burn', qty: 2, via: 'shop' },
    ]);
    expect(await giError(trade(shop, card, 'sell', 2, 4))).toBe('GI:not_enough');
    expect(await giError(trade(shop, card, 'buy', 1, 9))).toBe('GI:price_changed');
    expect(await giError(trade(shop, card, 'buy', 8, 10))).toBe('GI:not_enough_currency');
    expect(await giError(trade(shop, await makeCommon(db, season), 'buy', 1, 1))).toBe(
      'GI:not_stocked',
    );
  });

  it('never overspends or beats the daily limit when purchases race', async () => {
    await rich(50);
    const card = await makeCommon(db, season);
    const shop = await saveShop([{ cardId: card, price: 10 }]);
    const race = await Promise.all(
      Array.from({ length: 8 }, () => giError(trade(shop, card, 'buy', 1, 10))),
    );
    expect(race.filter((r) => r === null)).toHaveLength(5);
    expect(await balance()).toBe(0);

    await rich(1000);
    const limited = await saveShop([{ cardId: card, price: 10, dailyLimit: 2 }]);
    const second = await Promise.all(
      Array.from({ length: 6 }, () => giError(trade(limited, card, 'buy', 1, 10))),
    );
    expect(second.filter((r) => r === null)).toHaveLength(2);
    expect(second.filter((r) => r === 'GI:shop_limit')).toHaveLength(4);
  });

  it('refuses Key cards, skin buyback and cross-shop arbitrage, keeping the old stock', async () => {
    const key = await makeKeyCard(db, season, 60, 1);
    expect(await giError(saveShop([{ cardId: key, price: 10 }]))).toBe('GI:bad_stock');
    const skin = await makeCommon(db, season, 'skin');
    expect(await giError(saveShop([{ cardId: skin, buyback: 1 }]))).toBe('GI:bad_stock');

    const card = await makeCommon(db, season);
    await saveShop([{ cardId: card, price: 5 }]);
    const other = await saveShop([{ cardId: card, buyback: 5 }]);
    expect(await giError(saveShop([{ cardId: card, buyback: 6 }], other))).toBe(
      'GI:shop_arbitrage',
    );
    const kept = await one<{ buyback: number }>(
      db,
      'SELECT buyback FROM game.shop_items WHERE shop_id = $1',
      [other],
    );
    expect(kept.buyback).toBe(5);
  });
});

describe('events', () => {
  it('are live only inside a scheduled window', async () => {
    const live = async (from: string, to: string, status = 'scheduled') =>
      (
        await one<{ live: boolean }>(
          db,
          `WITH e AS (INSERT INTO game.events (season_id, name, area, starts_at, ends_at, status)
             VALUES ($1, 'Test Event', ST_Multi(ST_GeomFromGeoJSON($2))::geography,
                     now() + $3::interval, now() + $4::interval, $5) RETURNING *)
           SELECT game.event_live(e::game.events) AS live FROM (SELECT * FROM e) e`,
          [season, AREA, from, to, status],
        )
      ).live;
    expect(await live('-1 hour', '1 hour')).toBe(true);
    expect(await live('1 hour', '2 hours')).toBe(false);
    expect(await live('-2 hours', '-1 hour')).toBe(false);
    expect(await live('-1 hour', '1 hour', 'postponed')).toBe(false);
  });
});

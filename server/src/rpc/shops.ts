// Neighborhood shops: what is sold depends on the district the player is verified to be
// in. All currency and card changes happen in game.shop_trade.
import { parseQty, parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { loadSettings, requireFreshLocation } from './world';

const HERE = 'ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography';
const MAX_QTY = 99;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Shops of the district the player is in, with prices, plus their currency. */
export function rpcShopsHere(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const here = requireFreshLocation(nk, logger, userId, loadSettings(nk, seasonId));
  const view = withDb(logger, 'shops here', () => {
    const shops = nk
      .sqlQuery(
        `SELECT s.id::text AS id, s.name, s.greeting FROM game.shops s
         WHERE s.season_id = $1 AND s.open AND ST_Intersects(s.area, ${HERE}) ORDER BY s.name`,
        [seasonId, here.lng, here.lat],
      )
      .map((r) => ({
        shopId: String(r.id),
        name: String(r.name),
        greeting: String(r.greeting),
        items: nk
          .sqlQuery(
            `SELECT d.id::text AS id, d.name, d.kind, i.price, i.buyback, i.daily_limit,
                    COALESCE((SELECT qty FROM game.stacks x WHERE x.user_id = $2
                      AND x.season_id = $3 AND x.card_def_id = d.id AND x.zone = 'binder'), 0) AS owned,
                    COALESCE((SELECT sum(t.qty) FROM game.shop_trades t
                      WHERE t.user_id = $2 AND t.shop_id = $1 AND t.card_def_id = d.id AND t.side = 'buy'
                        AND t.ts >= date_trunc('day', now() AT TIME ZONE 'America/Chicago')
                                    AT TIME ZONE 'America/Chicago'), 0)::int AS bought
             FROM game.shop_items i JOIN game.card_defs d ON d.id = i.card_def_id
             WHERE i.shop_id = $1 ORDER BY d.name`,
            [String(r.id), userId, seasonId],
          )
          .map((i) => {
            const limit = num(i.daily_limit);
            return {
              cardId: String(i.id),
              name: String(i.name),
              kind: String(i.kind),
              price: num(i.price),
              buyback: num(i.buyback),
              leftToday: limit === null ? null : Math.max(0, limit - Number(i.bought)),
              inBinder: Number(i.owned),
            };
          }),
      }));
    const p = nk.sqlQuery(
      'SELECT currency::float8 AS c FROM game.players WHERE user_id = $1 AND season_id = $2',
      [userId, seasonId],
    )[0];
    return { currency: Number(p?.c ?? 0), shops };
  });
  return JSON.stringify(view);
}

/**
 * Buys from or sells to a shop (attested). Body: `{ shopId, cardId, side, qty, unitPrice }`,
 * where unitPrice is what the player was shown.
 */
export function rpcShopTrade(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const shopId = parseUuid(body.shopId, 'shopId');
  const cardId = parseUuid(body.cardId, 'cardId');
  const { side, unitPrice } = body;
  if (side !== 'buy' && side !== 'sell') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'side must be "buy" or "sell"');
  }
  if (typeof unitPrice !== 'number' || !Number.isInteger(unitPrice)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'unitPrice must be a whole number');
  }
  const qty = parseQty(body.qty, MAX_QTY);
  const seasonId = currentSeasonId(nk, logger);
  const here = requireFreshLocation(nk, logger, userId, loadSettings(nk, seasonId));
  const currency = withDb(logger, 'shop trade', () => {
    const inside = nk.sqlQuery(
      `SELECT 1 FROM game.shops s
       WHERE s.id = $1 AND s.season_id = $4 AND s.open AND ST_Intersects(s.area, ${HERE})`,
      [shopId, here.lng, here.lat, seasonId],
    );
    if (inside.length === 0) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'you have left that shop\u2019s neighborhood');
    }
    return Number(
      nk.sqlQuery('SELECT game.shop_trade($1, $2, $3, $4, $5, $6)::float8 AS c', [
        userId,
        shopId,
        cardId,
        side,
        qty,
        unitPrice,
      ])[0]?.c,
    );
  });
  return JSON.stringify({ side, cardId, qty, currency });
}

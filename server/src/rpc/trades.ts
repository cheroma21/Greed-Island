// In-person trades. Two players proven together open a trade, each places Deck items,
// and both confirm the same version. Any change resets both confirmations. The swap
// is game.execute_trade: one transaction, one trade card from each, ledger rows.
import { parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { ledgerErrorCode } from '../core/ledger';
import { parseObjectPayload } from '../core/payload';
import type { SeasonSettings } from '../core/settings';
import { EMPTY_OFFER, isEmptyOffer, parseOffer, storedOffer, type Offer } from '../core/trade';
import { iso } from './admin';
import { readAttestedRequest } from './attest';
import { noteKeyCardCount } from './cards';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { blockedEither, isGhost, requireTogether, togetherProblem } from './presence';
import { loadSettings } from './world';

interface TradeRow {
  id: string;
  seasonId: string;
  aUser: string;
  bUser: string;
  aOffer: Offer;
  bOffer: Offer;
  aConfirmed: boolean;
  bConfirmed: boolean;
  version: number;
  status: string;
  expiresAt: string;
}

const TRADE_COLUMNS = `id::text AS id, season_id::text AS season_id, a_user::text AS a_user,
  b_user::text AS b_user, a_offer::text AS a_offer, b_offer::text AS b_offer, a_confirmed,
  b_confirmed, version, status, ${iso('expires_at')} AS expires_at`;

function toTrade(r: nkruntime.SqlQueryResult[number]): TradeRow {
  return {
    id: String(r.id),
    seasonId: String(r.season_id),
    aUser: String(r.a_user),
    bUser: String(r.b_user),
    aOffer: storedOffer(JSON.parse(String(r.a_offer))),
    bOffer: storedOffer(JSON.parse(String(r.b_offer))),
    aConfirmed: r.a_confirmed === true,
    bConfirmed: r.b_confirmed === true,
    version: Number(r.version),
    status: String(r.status),
    expiresAt: String(r.expires_at),
  };
}

/** The caller's open trade, if any (idle ones are closed first). */
function openTrade(nk: nkruntime.Nakama, userId: string): TradeRow | null {
  nk.sqlExec('SELECT game.expire_trades($1)', [userId]);
  const r = nk.sqlQuery(
    `SELECT ${TRADE_COLUMNS} FROM game.trades
     WHERE status = 'open' AND (a_user = $1 OR b_user = $1)`,
    [userId],
  )[0];
  return r ? toTrade(r) : null;
}

function loadTrade(nk: nkruntime.Nakama, userId: string, tradeId: string): TradeRow {
  const r = nk.sqlQuery(
    `SELECT ${TRADE_COLUMNS} FROM game.trades WHERE id = $1 AND (a_user = $2 OR b_user = $2)`,
    [tradeId, userId],
  )[0];
  if (!r) throw rpcError(Codes.NOT_FOUND, 'trade not found');
  return toTrade(r);
}

/** Names the items in an offer (an offer is shown to both players). */
function describeOffer(nk: nkruntime.Nakama, offer: Offer) {
  const keys =
    offer.keys.length === 0
      ? []
      : nk
          .sqlQuery(
            `SELECT i.id::text AS id, d.id::text AS card_id, d.number, d.name, d.tier, d.art_ref
             FROM game.card_instances i JOIN game.card_defs d ON d.id = i.card_def_id
             WHERE i.id = ANY(string_to_array($1, ',')::uuid[])
             ORDER BY d.number`,
            [offer.keys.join(',')],
          )
          .map((r) => ({
            instanceId: String(r.id),
            cardId: String(r.card_id),
            number: Number(r.number),
            name: String(r.name),
            tier: String(r.tier),
            artRef: r.art_ref === null ? null : String(r.art_ref),
          }));
  const names = new Map(
    offer.commons.length === 0
      ? []
      : nk
          .sqlQuery(
            `SELECT id::text AS id, name, kind, art_ref FROM game.card_defs
             WHERE id = ANY(string_to_array($1, ',')::uuid[])`,
            [offer.commons.map((c) => c.cardId).join(',')],
          )
          .map((r) => [
            String(r.id),
            {
              name: String(r.name),
              kind: String(r.kind),
              artRef: r.art_ref === null ? null : String(r.art_ref),
            },
          ]),
  );
  const commons = offer.commons.map((c) => ({
    cardId: c.cardId,
    qty: c.qty,
    name: names.get(c.cardId)?.name ?? 'Card',
    kind: names.get(c.cardId)?.kind ?? 'consumable',
    artRef: names.get(c.cardId)?.artRef ?? null,
  }));
  return { keys, commons };
}

function tradeView(
  nk: nkruntime.Nakama,
  userId: string,
  t: TradeRow,
  settings: SeasonSettings,
): Record<string, unknown> {
  const mine = t.aUser === userId;
  const otherId = mine ? t.bUser : t.aUser;
  const other = nk.sqlQuery(
    `SELECT u.username, COALESCE(p.level, 1) AS level FROM public.users u
     LEFT JOIN game.players p ON p.user_id = u.id AND p.season_id = $2
     WHERE u.id = $1`,
    [otherId, t.seasonId],
  )[0];
  const problem = t.status === 'open' ? togetherProblem(nk, userId, otherId, settings) : null;
  return {
    tradeId: t.id,
    version: t.version,
    status: t.status,
    expiresAt: t.expiresAt,
    together: problem === null,
    reason: problem,
    me: {
      offer: describeOffer(nk, mine ? t.aOffer : t.bOffer),
      confirmed: mine ? t.aConfirmed : t.bConfirmed,
    },
    them: {
      userId: otherId,
      username: String(other?.username ?? 'Player'),
      level: Number(other?.level ?? 1),
      offer: describeOffer(nk, mine ? t.bOffer : t.aOffer),
      confirmed: mine ? t.bConfirmed : t.aConfirmed,
    },
  };
}

/** True when the player has a trade card in their Deck. */
function hasTradeCard(nk: nkruntime.Nakama, userId: string, seasonId: string): boolean {
  return (
    nk.sqlQuery(
      `SELECT 1 FROM game.stacks s JOIN game.card_defs d ON d.id = s.card_def_id
       WHERE s.user_id = $1 AND s.season_id = $2 AND s.zone = 'deck' AND d.kind = 'trade'
       LIMIT 1`,
      [userId, seasonId],
    ).length > 0
  );
}

/**
 * Checks an offer against the player's Deck now, for a clear message early. The swap
 * checks again. One trade card is held back to pay for the trade.
 */
function checkOffer(nk: nkruntime.Nakama, userId: string, seasonId: string, offer: Offer): void {
  if (offer.keys.length > 0) {
    const rows = nk.sqlQuery(
      `SELECT id::text AS id, zone, trade_locked_until > now() AS locked
       FROM game.card_instances
       WHERE id = ANY(string_to_array($1, ',')::uuid[]) AND owner_user_id = $2 AND season_id = $3`,
      [offer.keys.join(','), userId, seasonId],
    );
    if (rows.length !== offer.keys.length) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'you don\u2019t own one of those Key cards');
    }
    if (rows.some((r) => r.zone !== 'deck')) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'only cards in your Deck can be traded');
    }
    if (rows.some((r) => r.locked === true)) {
      throw rpcError(
        Codes.FAILED_PRECONDITION,
        'a Key card received in a trade can\u2019t be traded again yet',
      );
    }
  }
  if (offer.commons.length > 0) {
    const have = new Map(
      nk
        .sqlQuery(
          `SELECT s.card_def_id::text AS id, s.qty, d.kind FROM game.stacks s
           JOIN game.card_defs d ON d.id = s.card_def_id
           WHERE s.user_id = $1 AND s.season_id = $2 AND s.zone = 'deck'
             AND s.card_def_id = ANY(string_to_array($3, ',')::uuid[])`,
          [userId, seasonId, offer.commons.map((c) => c.cardId).join(',')],
        )
        .map((r) => [String(r.id), { qty: Number(r.qty), kind: String(r.kind) }]),
    );
    for (const c of offer.commons) {
      const h = have.get(c.cardId);
      const spare = h ? h.qty - (h.kind === 'trade' ? 1 : 0) : 0;
      if (spare < c.qty) {
        throw rpcError(
          Codes.FAILED_PRECONDITION,
          h?.kind === 'trade'
            ? 'keep one trade card in your Deck to pay for the trade'
            : 'you don\u2019t have that many in your Deck',
        );
      }
    }
  }
}

function context(ctx: nkruntime.Context, logger: nkruntime.Logger, nk: nkruntime.Nakama) {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  return { userId, seasonId, settings: loadSettings(nk, seasonId) };
}

/**
 * The caller's open trade, or `{ trade: null }`. With `{ tradeId }`, that trade in any
 * state (so both players see how it ended).
 */
export function rpcTradeGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, settings } = context(ctx, logger, nk);
  const raw = parseObjectPayload(payload).tradeId;
  const tradeId = raw === undefined || raw === null ? null : parseUuid(raw, 'tradeId');
  return JSON.stringify(
    withDb(logger, 'trade get', () => {
      nk.sqlExec('SELECT game.expire_trades($1)', [userId]);
      const t = tradeId ? loadTrade(nk, userId, tradeId) : openTrade(nk, userId);
      return { trade: t && tradeView(nk, userId, t, settings) };
    }),
  );
}

/** Opens a trade with a player standing next to you. Body: `{ userId }`. */
export function rpcTradeOpen(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const target = parseUuid(parseObjectPayload(payload).userId, 'userId');
  if (target === userId)
    throw rpcError(Codes.INVALID_ARGUMENT, 'you can\u2019t trade with yourself');
  const view = withDb(logger, 'trade open', () => {
    if (isGhost(nk, userId)) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'turn off ghost mode to trade');
    }
    if (blockedEither(nk, userId, target) || isGhost(nk, target)) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'you can\u2019t trade with this player');
    }
    if (!hasTradeCard(nk, userId, seasonId)) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'you need a trade card in your Deck');
    }
    requireTogether(nk, userId, target, settings);
    const id = String(
      nk.sqlQuery('SELECT game.open_trade($1, $2, $3, $4)::text AS id', [
        userId,
        target,
        seasonId,
        settings.tradeIdleMinutes,
      ])[0]?.id,
    );
    return tradeView(nk, userId, loadTrade(nk, userId, id), settings);
  });
  logger.info('trade %s opened by %s with %s', view.tradeId, userId, target);
  return JSON.stringify({ trade: view });
}

/**
 * Replaces your side of the trade. Resets both confirmations.
 * Body: `{ tradeId, version, offer: { keys: [instanceId], commons: [{ cardId, qty }] } }`.
 */
export function rpcTradeOffer(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, settings } = context(ctx, logger, nk);
  const input = parseObjectPayload(payload);
  const tradeId = parseUuid(input.tradeId, 'tradeId');
  const version = Number(input.version);
  if (!Number.isInteger(version)) throw rpcError(Codes.INVALID_ARGUMENT, 'version is required');
  const offer = parseOffer(input.offer ?? EMPTY_OFFER);
  const view = withDb(logger, 'trade offer', () => {
    const t = loadTrade(nk, userId, tradeId);
    if (t.status !== 'open') throw rpcError(Codes.FAILED_PRECONDITION, 'that trade is over');
    checkOffer(nk, userId, t.seasonId, offer);
    const side = t.aUser === userId ? 'a' : 'b';
    const res = nk.sqlExec(
      `UPDATE game.trades
       SET ${side}_offer = $3::jsonb, a_confirmed = false, b_confirmed = false,
           version = version + 1, updated_at = now(),
           expires_at = now() + make_interval(mins => $4)
       WHERE id = $1 AND version = $2 AND status = 'open' AND expires_at > now()`,
      [t.id, version, JSON.stringify(offer), settings.tradeIdleMinutes],
    );
    if (res.rowsAffected !== 1) {
      throw rpcError(Codes.ABORTED, 'the trade changed: look again');
    }
    return tradeView(nk, userId, loadTrade(nk, userId, tradeId), settings);
  });
  return JSON.stringify({ trade: view });
}

/**
 * Confirms the version you looked at (attested). When both have confirmed, and you are
 * still together, the swap happens. Body: `{ tradeId, version }`.
 */
export function rpcTradeConfirm(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, settings } = context(ctx, logger, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const tradeId = parseUuid(body.tradeId, 'tradeId');
  const version = Number(body.version);
  if (!Number.isInteger(version)) throw rpcError(Codes.INVALID_ARGUMENT, 'version is required');
  const view = withDb(logger, 'trade confirm', () => {
    const t = loadTrade(nk, userId, tradeId);
    if (t.status !== 'open') throw rpcError(Codes.FAILED_PRECONDITION, 'that trade is over');
    if (isEmptyOffer(t.aOffer) && isEmptyOffer(t.bOffer)) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'add something to the trade first');
    }
    const side = t.aUser === userId ? 'a' : 'b';
    const res = nk.sqlExec(
      `UPDATE game.trades SET ${side}_confirmed = true, updated_at = now()
       WHERE id = $1 AND version = $2 AND status = 'open' AND expires_at > now()`,
      [t.id, version],
    );
    if (res.rowsAffected !== 1) throw rpcError(Codes.ABORTED, 'the trade changed: look again');
    const now = loadTrade(nk, userId, tradeId);
    if (now.aConfirmed && now.bConfirmed) {
      requireTogether(nk, now.aUser, now.bUser, settings);
      try {
        const r = nk.sqlQuery(
          'SELECT game.execute_trade($1, $2, make_interval(hours => $3))::text AS r',
          [now.id, now.version, settings.tradeLockHours],
        )[0];
        const counts = JSON.parse(String(r?.r)) as { aDistinct: number; bDistinct: number };
        noteKeyCardCount(logger, counts.aDistinct);
        noteKeyCardCount(logger, counts.bDistinct);
        logger.info('trade %s completed', now.id);
      } catch (err) {
        // Both confirmed at once: the other request already made the swap.
        if (ledgerErrorCode(err) !== 'trade_closed') throw err;
        if (loadTrade(nk, userId, tradeId).status !== 'completed') throw err;
      }
    }
    return tradeView(nk, userId, loadTrade(nk, userId, tradeId), settings);
  });
  return JSON.stringify({ trade: view });
}

/** Walks away from the trade. Body: `{ tradeId }`. */
export function rpcTradeCancel(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, settings } = context(ctx, logger, nk);
  const tradeId = parseUuid(parseObjectPayload(payload).tradeId, 'tradeId');
  const view = withDb(logger, 'trade cancel', () => {
    nk.sqlExec(
      `UPDATE game.trades SET status = 'cancelled', closed_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'open' AND (a_user = $2 OR b_user = $2)`,
      [tradeId, userId],
    );
    return tradeView(nk, userId, loadTrade(nk, userId, tradeId), settings);
  });
  return JSON.stringify({ trade: view });
}

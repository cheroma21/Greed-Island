// Ownership changes shared by every caller (admin grants now; challenges, battles and
// loot later). Each is a single call to a ledger function, so it is atomic.
import { FINALE_TRIGGER_COUNT } from '../core/cards';
import { withDb } from './db';

export interface GrantRef {
  via: string;
  refType: string | null;
  refId: string | null;
  actor: string | null;
}

export interface KeyGrantResult {
  instanceId: string;
  available: number;
  distinctOwned: number;
}

export function grantKeyCard(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
  cardDefId: string,
  ref: GrantRef,
): KeyGrantResult {
  const row = withDb(logger, 'grant_key_card', () => {
    return nk.sqlQuery(
      `SELECT instance_id::text AS instance_id, available, distinct_owned
       FROM game.grant_key_card($1, $2, $3, $4, $5, $6)`,
      [userId, cardDefId, ref.via, ref.refType, ref.refId, ref.actor],
    )[0];
  });
  const result: KeyGrantResult = {
    instanceId: String(row?.instance_id),
    available: Number(row?.available),
    distinctOwned: Number(row?.distinct_owned),
  };
  noteKeyCardCount(logger, result.distinctOwned);
  return result;
}

/** Called after any Key card grant with the player's distinct Key card count. */
export function noteKeyCardCount(logger: nkruntime.Logger, distinctOwned: number): void {
  if (distinctOwned === FINALE_TRIGGER_COUNT) {
    // The finale module (Phase 7) hooks in here.
    logger.warn(
      'player reached %d distinct Key cards: finale trigger pending',
      FINALE_TRIGGER_COUNT,
    );
  }
}

export function grantStack(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
  cardDefId: string,
  qty: number,
  ref: GrantRef,
): void {
  withDb(logger, 'grant_stack', () => {
    nk.sqlQuery('SELECT game.grant_stack($1, $2, $3, $4, $5, $6, $7)', [
      userId,
      cardDefId,
      qty,
      ref.via,
      ref.refType,
      ref.refId,
      ref.actor,
    ]);
  });
}

export interface InventoryKeyCard {
  instanceId: string;
  cardId: string;
  number: number;
  tier: string;
  name: string;
  artRef: string | null;
  zone: string;
  slotCost: number;
  tradeLockedUntil: string | null;
}

export interface InventoryCommon {
  cardId: string;
  kind: string;
  name: string;
  artRef: string | null;
  zone: string;
  qty: number;
  slotCost: number;
}

export interface Inventory {
  seasonId: string;
  currency: number;
  deck: { slots: number; used: number; frozen: boolean };
  keyCards: InventoryKeyCard[];
  commons: InventoryCommon[];
}

/** A player's own Binder and Deck. Never includes supply numbers. */
export function loadInventory(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
  seasonId: string,
): Inventory {
  return withDb(logger, 'load inventory', () => {
    nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
    const player = nk.sqlQuery(
      `SELECT currency::float8 AS currency, deck_slots, deck_frozen, game.deck_used(user_id, season_id) AS used
       FROM game.players WHERE user_id = $1 AND season_id = $2`,
      [userId, seasonId],
    )[0];
    const keyRows = nk.sqlQuery(
      `SELECT i.id::text AS id, d.id::text AS card_id, d.number, d.tier, d.name, d.art_ref, i.zone, d.deck_slot_cost,
              to_char(i.trade_locked_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS locked
       FROM game.card_instances i JOIN game.card_defs d ON d.id = i.card_def_id
       WHERE i.owner_user_id = $1 AND i.season_id = $2
       ORDER BY d.number, i.acquired_at`,
      [userId, seasonId],
    );
    const stackRows = nk.sqlQuery(
      `SELECT d.id::text AS card_id, d.kind, d.name, d.art_ref, s.zone, s.qty, d.deck_slot_cost
       FROM game.stacks s JOIN game.card_defs d ON d.id = s.card_def_id
       WHERE s.user_id = $1 AND s.season_id = $2
       ORDER BY d.kind, d.name, s.zone`,
      [userId, seasonId],
    );
    return {
      seasonId,
      currency: Number(player?.currency ?? 0),
      deck: {
        slots: Number(player?.deck_slots ?? 0),
        used: Number(player?.used ?? 0),
        frozen: player?.deck_frozen === true,
      },
      keyCards: keyRows.map((r) => ({
        instanceId: String(r.id),
        cardId: String(r.card_id),
        number: Number(r.number),
        tier: String(r.tier),
        name: String(r.name),
        artRef: r.art_ref === null ? null : String(r.art_ref),
        zone: String(r.zone),
        slotCost: Number(r.deck_slot_cost),
        tradeLockedUntil: r.locked === null ? null : String(r.locked),
      })),
      commons: stackRows.map((r) => ({
        cardId: String(r.card_id),
        kind: String(r.kind),
        name: String(r.name),
        artRef: r.art_ref === null ? null : String(r.art_ref),
        zone: String(r.zone),
        qty: Number(r.qty),
        slotCost: Number(r.deck_slot_cost),
      })),
    };
  });
}

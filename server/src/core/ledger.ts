// Maps errors raised by the PL/pgSQL ledger functions ('GI:<code>') to RPC errors.
// Anything else is logged by the caller and reported to the client as a generic error,
// so database details never leak.
import { Codes, rpcError, type Code } from './errors';

/** Shown when two requests raced on one battle. */
export const BATTLE_CONFLICT_MESSAGE = 'that battle was updated by another request, reload it';

const LEDGER_ERRORS: Record<string, { code: Code; message: string }> = {
  sold_out: { code: Codes.FAILED_PRECONDITION, message: 'no copies of this card are available' },
  reserved_card: {
    code: Codes.PERMISSION_DENIED,
    message: 'this card is only awarded by the finale',
  },
  not_key_card: { code: Codes.INVALID_ARGUMENT, message: 'not a Key card' },
  not_common: { code: Codes.INVALID_ARGUMENT, message: 'not a Common card' },
  card_not_found: { code: Codes.NOT_FOUND, message: 'card not found' },
  not_owner: { code: Codes.NOT_FOUND, message: 'you do not own that card' },
  not_in_deck: { code: Codes.FAILED_PRECONDITION, message: 'that card is not in your Deck' },
  not_enough: { code: Codes.FAILED_PRECONDITION, message: 'not enough copies' },
  deck_full: { code: Codes.FAILED_PRECONDITION, message: 'not enough free Deck slots' },
  deck_frozen: { code: Codes.FAILED_PRECONDITION, message: 'your Deck is frozen for a battle' },
  bad_zone: { code: Codes.INVALID_ARGUMENT, message: 'zone must be "binder" or "deck"' },
  bad_qty: { code: Codes.INVALID_ARGUMENT, message: 'qty must be positive' },
  no_player: { code: Codes.NOT_FOUND, message: 'no player record for this season' },
  no_current_season: { code: Codes.FAILED_PRECONDITION, message: 'no season is running' },
  season_not_draft: {
    code: Codes.FAILED_PRECONDITION,
    message: 'card rules are locked once the season leaves draft',
  },
  ledger_append_only: { code: Codes.PERMISSION_DENIED, message: 'the ledger is append-only' },
  battle_active: { code: Codes.FAILED_PRECONDITION, message: 'finish your current battle first' },
  deck_changed: {
    code: Codes.ABORTED,
    message: 'your Deck changed while the battle was starting, try again',
  },
  battle_conflict: { code: Codes.ABORTED, message: BATTLE_CONFLICT_MESSAGE },
  battle_not_found: { code: Codes.NOT_FOUND, message: 'that battle is over' },
  bad_outcome: { code: Codes.INVALID_ARGUMENT, message: 'unknown battle outcome' },
  session_not_found: { code: Codes.NOT_FOUND, message: 'challenge session not found' },
  session_closed: { code: Codes.FAILED_PRECONDITION, message: 'this challenge session is over' },
  in_party: { code: Codes.FAILED_PRECONDITION, message: 'leave your current party first' },
  party_not_found: { code: Codes.NOT_FOUND, message: 'that party has broken up' },
  no_invite: { code: Codes.FAILED_PRECONDITION, message: 'that invitation has expired' },
  party_full: { code: Codes.FAILED_PRECONDITION, message: 'that party is full' },
  in_trade: { code: Codes.FAILED_PRECONDITION, message: 'one of you is already in a trade' },
  trade_closed: { code: Codes.FAILED_PRECONDITION, message: 'that trade is over' },
  trade_conflict: { code: Codes.ABORTED, message: 'the trade changed: look again and confirm' },
  empty_trade: { code: Codes.FAILED_PRECONDITION, message: 'add something to the trade first' },
  no_trade_card: {
    code: Codes.FAILED_PRECONDITION,
    message: 'both players need a trade card in their Deck',
  },
  trade_locked: {
    code: Codes.FAILED_PRECONDITION,
    message: 'a Key card received in a trade can\u2019t be traded again yet',
  },
  pvp_busy: {
    code: Codes.FAILED_PRECONDITION,
    message: 'that player is busy with another fight or challenge',
  },
  pvp_cooldown: {
    code: Codes.FAILED_PRECONDITION,
    message: 'you two fought recently: try again later',
  },
  pvp_not_found: { code: Codes.NOT_FOUND, message: 'challenge not found' },
  pvp_closed: { code: Codes.FAILED_PRECONDITION, message: 'that challenge is over' },
  bad_members: { code: Codes.INVALID_ARGUMENT, message: 'those players can\u2019t fight together' },
  remote_not_ready: {
    code: Codes.FAILED_PRECONDITION,
    message: 'a friend you picked is no longer ready to join',
  },
  remote_limit: {
    code: Codes.FAILED_PRECONDITION,
    message: 'you have used all your remote party cards for today',
  },
  no_remote_card: {
    code: Codes.FAILED_PRECONDITION,
    message: 'you need a remote party card in your Deck',
  },
  finale_pending: {
    code: Codes.FAILED_PRECONDITION,
    message: 'a finale is scheduled for this season: it can\u2019t end before then',
  },
  quiz_locked: {
    code: Codes.FAILED_PRECONDITION,
    message: 'the finale is about to start or running: questions are locked',
  },
  npc_not_found: { code: Codes.NOT_FOUND, message: 'nobody here can hear you' },
  npc_busy: { code: Codes.FAILED_PRECONDITION, message: 'wait for an answer first' },
  npc_turns_used: {
    code: Codes.FAILED_PRECONDITION,
    message: 'they have nothing more to say to you today',
  },
  npc_ceiling: {
    code: Codes.FAILED_PRECONDITION,
    message: 'nobody is in the mood to talk today. Try again tomorrow',
  },
  npc_turn_closed: { code: Codes.ABORTED, message: 'that conversation has moved on' },
  partner_paused: {
    code: Codes.FAILED_PRECONDITION,
    message: 'this place isn\u2019t hosting challenges right now',
  },
  partner_full: {
    code: Codes.FAILED_PRECONDITION,
    message: 'this place is hosting all the players it can: try again later',
  },
  shop_not_found: { code: Codes.NOT_FOUND, message: 'that shop is closed' },
  not_stocked: { code: Codes.FAILED_PRECONDITION, message: 'this shop doesn\u2019t deal in that' },
  price_changed: { code: Codes.ABORTED, message: 'the price just changed: look again' },
  not_enough_currency: { code: Codes.FAILED_PRECONDITION, message: 'you can\u2019t afford that' },
  shop_limit: {
    code: Codes.FAILED_PRECONDITION,
    message: 'you have bought all you can of that here today',
  },
  bad_stock: {
    code: Codes.INVALID_ARGUMENT,
    message: 'shops deal only in this season\u2019s Commons, and never buy skins',
  },
  shop_arbitrage: {
    code: Codes.INVALID_ARGUMENT,
    message: 'a shop would buy a card for more than some shop sells it: players could farm that',
  },
  already_completed: {
    code: Codes.FAILED_PRECONDITION,
    message: 'you have already completed this challenge',
  },
};

/** Extracts the GI error code from a database error, if there is one. */
export function ledgerErrorCode(err: unknown): string | null {
  const match = /GI:([a-z_]+)/.exec(errMessage(err));
  return match ? (match[1] ?? null) : null;
}

/** True for errors from Postgres unique constraints. */
export function isUniqueViolation(err: unknown): boolean {
  return /SQLSTATE 23505|duplicate key value/.test(errMessage(err));
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/** Converts a database error into an RPC error. Unknown errors become INTERNAL. */
export function toRpcError(err: unknown): nkruntime.Error {
  const code = ledgerErrorCode(err);
  const known = code ? LEDGER_ERRORS[code] : undefined;
  if (known) return rpcError(known.code, known.message);
  return rpcError(Codes.INTERNAL, 'internal error');
}

/** Whether an error already has the shape of an RPC error (thrown by our own code). */
export function isRpcError(err: unknown): err is nkruntime.Error {
  return (
    typeof err === 'object' &&
    err !== null &&
    typeof (err as { code?: unknown }).code === 'number' &&
    typeof (err as { message?: unknown }).message === 'string' &&
    !(err instanceof Error)
  );
}

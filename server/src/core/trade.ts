// Trade rules that don't need the database: what an offer may contain.
// The swap itself is game.execute_trade (one transaction, ledger rows).
import { Codes, rpcError } from './errors';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_OFFER_KEYS = 10;
export const MAX_OFFER_COMMONS = 10;
export const MAX_COMMON_QTY = 99;

export interface Offer {
  keys: string[];
  commons: { cardId: string; qty: number }[];
}

export const EMPTY_OFFER: Offer = { keys: [], commons: [] };

/**
 * Validates an offer: Key card copies by instance id, Commons by card id and count.
 * Duplicate Commons are merged; a duplicate Key copy is refused. Currency is not a card
 * and can never appear here.
 */
export function parseOffer(raw: unknown): Offer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('offer must be an object');
  const o = raw as Record<string, unknown>;
  for (const key of Object.keys(o)) {
    if (key !== 'keys' && key !== 'commons') throw bad(`offers can't include ${key}`);
  }
  const keysRaw = o.keys ?? [];
  const commonsRaw = o.commons ?? [];
  if (!Array.isArray(keysRaw)) throw bad('keys must be a list');
  if (!Array.isArray(commonsRaw)) throw bad('commons must be a list');
  if (keysRaw.length > MAX_OFFER_KEYS) throw bad(`at most ${MAX_OFFER_KEYS} Key cards per offer`);
  const keys: string[] = [];
  for (const k of keysRaw) {
    if (typeof k !== 'string' || !UUID_RE.test(k)) throw bad('bad Key card id');
    const id = k.toLowerCase();
    if (keys.includes(id)) throw bad('the same Key card is offered twice');
    keys.push(id);
  }
  const merged = new Map<string, number>();
  for (const c of commonsRaw) {
    if (!c || typeof c !== 'object') throw bad('each Common must be an object');
    const { cardId, qty } = c as Record<string, unknown>;
    if (typeof cardId !== 'string' || !UUID_RE.test(cardId)) throw bad('bad card id');
    if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1 || qty > MAX_COMMON_QTY) {
      throw bad(`qty must be 1 to ${MAX_COMMON_QTY}`);
    }
    const id = cardId.toLowerCase();
    merged.set(id, (merged.get(id) ?? 0) + qty);
  }
  if (merged.size > MAX_OFFER_COMMONS) {
    throw bad(`at most ${MAX_OFFER_COMMONS} kinds of Common per offer`);
  }
  const commons = [...merged.entries()].map(([cardId, qty]) => {
    if (qty > MAX_COMMON_QTY) throw bad(`qty must be 1 to ${MAX_COMMON_QTY}`);
    return { cardId, qty };
  });
  return { keys, commons };
}

/** Reads a stored offer back (stored offers were validated on the way in). */
export function storedOffer(raw: unknown): Offer {
  const o = (raw ?? {}) as Partial<Offer>;
  return { keys: o.keys ?? [], commons: o.commons ?? [] };
}

export function isEmptyOffer(o: Offer): boolean {
  return o.keys.length === 0 && o.commons.length === 0;
}

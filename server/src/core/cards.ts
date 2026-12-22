// Card rules that don't need the database. The database enforces the same rules with
// CHECK constraints (migration 20261221000000); these give callers clear errors first.
import { parseCardEffect } from './battle/effects';
import { Codes, rpcError } from './errors';

export const TIERS = ['mythic', 'legendary', 'epic', 'rare', 'common'] as const;
export type Tier = (typeof TIERS)[number];

export const KINDS = [
  'key',
  'spell',
  'weapon',
  'gear',
  'consumable',
  'skin',
  'trade',
  'remote_party',
] as const;
export type Kind = (typeof KINDS)[number];

export type Zone = 'binder' | 'deck';

/** Key card #100 goes only to the finale winner. */
export const FINALE_CARD_NUMBER = 100;
/** Owning this many distinct Key cards (#1-99) triggers the finale. */
export const FINALE_TRIGGER_COUNT = 99;
export const MAX_DECK_SLOT_COST = 10;

/** Key cards #1-10 are Mythic, #11-20 Legendary, #21-50 Epic and #51-100 Rare. */
export function tierForNumber(n: number): Exclude<Tier, 'common'> {
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'Key card number must be 1-100');
  }
  if (n <= 10) return 'mythic';
  if (n <= 20) return 'legendary';
  if (n <= 50) return 'epic';
  return 'rare';
}

export interface CardDefInput {
  number: number | null;
  tier: Tier;
  kind: Kind;
  name: string;
  cap: number | null;
  deckSlotCost: number;
  artRef: string | null;
  battleEffect: Record<string, unknown>;
}

function isKind(v: unknown): v is Kind {
  return typeof v === 'string' && (KINDS as readonly string[]).includes(v);
}

function invalid(message: string): nkruntime.Error {
  return rpcError(Codes.INVALID_ARGUMENT, message);
}

/** Validates a Game Master's card definition and derives its tier. */
export function parseCardDefInput(raw: Record<string, unknown>): CardDefInput {
  const kind = raw.kind;
  if (!isKind(kind)) throw invalid(`kind must be one of: ${KINDS.join(', ')}`);

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (name.length < 1 || name.length > 80) throw invalid('name must be 1-80 characters');

  const deckSlotCost = raw.deckSlotCost === undefined ? 1 : raw.deckSlotCost;
  if (
    typeof deckSlotCost !== 'number' ||
    !Number.isInteger(deckSlotCost) ||
    deckSlotCost < 0 ||
    deckSlotCost > MAX_DECK_SLOT_COST
  ) {
    throw invalid(`deckSlotCost must be an integer 0-${MAX_DECK_SLOT_COST}`);
  }

  let artRef: string | null = null;
  if (raw.artRef !== undefined && raw.artRef !== null) {
    if (typeof raw.artRef !== 'string' || raw.artRef.length > 200) {
      throw invalid('artRef must be a string up to 200 characters');
    }
    artRef = raw.artRef;
  }

  let battleEffect: Record<string, unknown> = {};
  if (raw.battleEffect !== undefined && raw.battleEffect !== null) {
    if (typeof raw.battleEffect !== 'object' || Array.isArray(raw.battleEffect)) {
      throw invalid('battleEffect must be an object');
    }
    battleEffect = raw.battleEffect as Record<string, unknown>;
  }
  // Checked now so a bad effect is caught when it's written, not mid-battle.
  parseCardEffect(battleEffect, kind);

  if (kind === 'key') {
    const number = raw.number;
    if (typeof number !== 'number') throw invalid('Key cards need a number 1-100');
    const tier = tierForNumber(number);
    const cap = raw.cap;
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1) {
      throw invalid('Key cards need a cap of at least 1');
    }
    if (number === FINALE_CARD_NUMBER && cap !== 1) {
      throw invalid(`card #${FINALE_CARD_NUMBER} has exactly one copy`);
    }
    return { number, tier, kind, name, cap, deckSlotCost, artRef, battleEffect };
  }

  if (raw.number !== undefined && raw.number !== null) {
    throw invalid('only Key cards have a number');
  }
  if (raw.cap !== undefined && raw.cap !== null) {
    throw invalid('Commons are unlimited and take no cap');
  }
  return {
    number: null,
    tier: 'common',
    kind,
    name,
    cap: null,
    deckSlotCost,
    artRef,
    battleEffect,
  };
}

export type TierCounts = Record<Tier, number>;

/**
 * Counts cards by tier: the only view of a Deck another player ever gets.
 * Each item counts `qty` times (Common stacks), Key cards once each.
 */
export function tierCounts(items: { tier: Tier; qty?: number }[]): TierCounts {
  const counts: TierCounts = { mythic: 0, legendary: 0, epic: 0, rare: 0, common: 0 };
  for (const item of items) counts[item.tier] += item.qty ?? 1;
  return counts;
}

export function isTier(v: unknown): v is Tier {
  return typeof v === 'string' && (TIERS as readonly string[]).includes(v);
}

export function parseZone(v: unknown): Zone {
  if (v === 'binder' || v === 'deck') return v;
  throw invalid('zone must be "binder" or "deck"');
}

export function parseQty(v: unknown, max = 10000): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    throw invalid(`qty must be an integer 1-${max}`);
  }
  return v;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseUuid(v: unknown, field: string): string {
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw invalid(`${field} must be a UUID`);
  return v.toLowerCase();
}

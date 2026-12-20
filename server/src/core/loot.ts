// Loot rolls and contribution-weighted assignment. Pure: the caller grants the result
// through the ledger.
import { Codes, rpcError } from './errors';
import { nextInt, weightedIndex, type RngState } from './battle/rng';
import type { Contribution } from './battle/engine';

export interface LootEntry {
  cardId: string;
  weight: number;
  min: number;
  max: number;
}

export interface LootTable {
  rolls: number;
  entries: LootEntry[];
}

export interface Drop {
  cardId: string;
  qty: number;
  /** Combatant id that receives it. */
  to: string;
}

export const MONSTER_RANKS = ['normal', 'elite', 'boss'] as const;
export type MonsterRank = (typeof MONSTER_RANKS)[number];

/** Stronger opponents drop more: elites roll twice as often, bosses three times. */
export function rollCount(table: LootTable, rank: MonsterRank, level: number): number {
  const mult = rank === 'boss' ? 3 : rank === 'elite' ? 2 : 1;
  return table.rolls * mult + Math.floor(level / 10);
}

/** Contribution score: damage dealt + healing done + damage prevented. */
export function contributionScore(c: Contribution | undefined): number {
  return c ? c.damage + c.healing + c.prevented : 0;
}

/**
 * Rolls the table and assigns each drop to a participant, weighted by contribution.
 * Participants who contributed nothing still get a small weight so nobody is shut out.
 */
export function rollLoot(
  rng: RngState,
  table: LootTable,
  rank: MonsterRank,
  level: number,
  participants: { id: string; contribution: Contribution | undefined }[],
): Drop[] {
  if (participants.length === 0 || table.entries.length === 0) return [];
  const weights = participants.map((p) => Math.max(1, contributionScore(p.contribution)));
  const drops: Drop[] = [];
  const count = rollCount(table, rank, level);
  for (let i = 0; i < count; i++) {
    const entry =
      table.entries[
        weightedIndex(
          rng,
          table.entries.map((e) => e.weight),
        )
      ];
    if (!entry) continue;
    const who = participants[weightedIndex(rng, weights)];
    if (!who) continue;
    const qty = nextInt(rng, entry.min, entry.max);
    if (qty <= 0) continue;
    const same = drops.find((d) => d.cardId === entry.cardId && d.to === who.id);
    if (same) same.qty += qty;
    else drops.push({ cardId: entry.cardId, qty, to: who.id });
  }
  return drops;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates a Game Master's loot table. Card ids are checked against the season by the caller. */
export function parseLootTable(raw: Record<string, unknown>): LootTable {
  const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);
  const rolls = raw.rolls ?? 1;
  if (typeof rolls !== 'number' || !Number.isInteger(rolls) || rolls < 0 || rolls > 10) {
    throw bad('rolls must be an integer 0-10');
  }
  if (!Array.isArray(raw.entries) || raw.entries.length > 50) {
    throw bad('entries must be a list of up to 50');
  }
  const entries = raw.entries.map((e: unknown, i: number): LootEntry => {
    if (!e || typeof e !== 'object') throw bad(`entries[${i}] must be an object`);
    const o = e as Record<string, unknown>;
    if (typeof o.cardId !== 'string' || !UUID_RE.test(o.cardId)) {
      throw bad(`entries[${i}].cardId must be a card id`);
    }
    const num = (v: unknown, name: string, lo: number, hi: number, d: number) => {
      const x = v === undefined ? d : v;
      if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
        throw bad(`entries[${i}].${name} must be an integer ${lo}-${hi}`);
      }
      return x;
    };
    const min = num(o.min, 'min', 1, 99, 1);
    const max = num(o.max, 'max', 1, 99, min);
    if (max < min) throw bad(`entries[${i}].max must be at least min`);
    return {
      cardId: o.cardId.toLowerCase(),
      weight: num(o.weight, 'weight', 1, 1000, 10),
      min,
      max,
    };
  });
  return { rolls, entries };
}

// The `battle_effect` schema for cards and monster abilities. Game Masters write these
// as JSON in the admin console; this module validates them so the engine only ever sees
// well-formed effects.
import { Codes, rpcError } from '../errors';

export const TARGETS = ['enemy', 'all_enemies', 'self', 'ally', 'all_allies'] as const;
export type TargetKind = (typeof TARGETS)[number];

export const STATUS_TYPES = [
  'poison',
  'regen',
  'stun',
  'silence',
  'atk_up',
  'atk_down',
  'def_up',
  'def_down',
  'mag_up',
  'mag_down',
  'spd_up',
  'spd_down',
  'guard',
  'ward',
  'haste',
  'slow',
  'sleep',
  'confuse',
  'rage',
  'blind',
  'dodge',
  'reflect',
  'doom',
  'second_wind',
  'surge',
] as const;
export type StatusType = (typeof STATUS_TYPES)[number];

/** Statuses that help whoever has them; a cleanse leaves these alone. */
export const GOOD_STATUSES: readonly StatusType[] = [
  'regen',
  'guard',
  'ward',
  'haste',
  'dodge',
  'reflect',
  'second_wind',
  'surge',
];

export const ELEMENTS = [
  'fire',
  'frost',
  'storm',
  'water',
  'wind',
  'earth',
  'light',
  'shadow',
] as const;
export type Element = (typeof ELEMENTS)[number];
export type Affinity = 'weak' | 'resist' | 'immune' | 'absorb';

/** What a weapon, gear or charm changes beyond numbers. */
export const TRAITS = [
  'ranged', // full damage from the back row
  'twin', // two lighter strikes
  'thrifty', // MP costs halved
  'counter', // may strike back when hit
  'keen', // more critical hits
  'mending', // regen for the whole fight
  'swift', // starts with haste
  'steady', // can't be confused, enraged or put to sleep
  'clear', // can't be blinded or silenced
  'grounded', // can't be doomed
  'guardian', // takes blows meant for badly hurt allies
  'safety', // guard and ward the first time health runs low
  'lookout', // never caught off guard
  'nimble', // better odds when taking items
  'grit', // hits harder as health falls
  'vigor', // hits harder at high health
  'absorber', // allows the absorb command
  'echoing', // allows the echo command
  'cursed', // starts poisoned and slowed
] as const;
export type Trait = (typeof TRAITS)[number];

export const STAT_KEYS = ['hp', 'mp', 'atk', 'def', 'mag', 'res', 'spd'] as const;
export type StatKey = (typeof STAT_KEYS)[number];
export type Stats = Record<StatKey, number>;

export interface StatusSpec {
  type: StatusType;
  turns: number;
  /** Probability 0-1 that the status lands. */
  chance: number;
  /** Poison/regen amount per turn; 0 means "8% of max HP". */
  potency: number;
}

export type EffectPart =
  | { kind: 'damage'; power: number; stat: 'atk' | 'mag'; status?: StatusSpec; element?: Element }
  | { kind: 'heal'; power: number; revive: boolean }
  | { kind: 'status'; status: StatusSpec }
  | { kind: 'restore_mp'; amount: number }
  | { kind: 'drain_mp'; amount: number }
  | { kind: 'shield'; amount: number; turns: number }
  | { kind: 'cleanse' };

export interface ActiveEffect {
  target: TargetKind;
  mpCost: number;
  /** Spent on use (consumables, Key cards) or reusable for MP (spells). */
  consume: boolean;
  parts: EffectPart[];
}

export type Passive = Partial<Stats>;

export interface BattleEffect {
  active?: ActiveEffect;
  passive?: Passive;
  traits?: Trait[];
}

export interface MonsterAbility {
  name: string;
  weight: number;
  effect: ActiveEffect;
  /** Players who see it used can learn it. */
  learnable?: boolean;
  /** Only hits targets whose level is a multiple of this. */
  levelMultiple?: number;
}

/** What makes a monster more than its stats. Every field is optional. */
export interface MonsterTraits {
  affinity?: Partial<Record<Element, Affinity>>;
  /** Healing hurts it. */
  undead?: boolean;
  /** Falls when its MP runs out. */
  mpBound?: boolean;
  /** Takes a quarter of the damage while it has company. */
  guarded?: boolean;
  /** Chance to answer a hit of this kind with a blow of its own. */
  counter?: { to: 'physical' | 'magic' | 'any'; chance: number };
  /** Every `every` rounds it braces: hits barely hurt and are answered hard. */
  brace?: { every: number; power: number };
  /** Its weakness moves along this list every other round. */
  shifts?: Element[];
  /** Used once as it falls. */
  lastAct?: MonsterAbility;
  /** Gets angry when badly hurt. */
  fury?: boolean;
  /** Leaves after this many rounds, keeping its wounds. */
  leavesAfter?: number;
  /** What the take command can win: usually the first, rarely the second. */
  carries?: { common?: string; rare?: string };
}

class EffectError extends Error {}

function fail(message: string): never {
  throw new EffectError(message);
}

function obj(v: unknown, where: string): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) fail(`${where} must be an object`);
  return v as Record<string, unknown>;
}

function int(v: unknown, where: string, min: number, max: number, dflt?: number): number {
  if (v === undefined && dflt !== undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    fail(`${where} must be an integer ${min}-${max}`);
  }
  return v;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], where: string): T {
  if (typeof v !== 'string' || !(options as readonly string[]).includes(v)) {
    fail(`${where} must be one of: ${options.join(', ')}`);
  }
  return v as T;
}

function parseStatus(raw: unknown, where: string): StatusSpec {
  const o = obj(raw, where);
  const c = o.chance === undefined ? 1 : o.chance;
  if (typeof c !== 'number' || c < 0 || c > 1) fail(`${where}.chance must be 0-1`);
  return {
    type: oneOf(o.type, STATUS_TYPES, `${where}.type`),
    turns: int(o.turns, `${where}.turns`, 1, 5, 3),
    chance: c,
    potency: int(o.potency, `${where}.potency`, 0, 999, 0),
  };
}

function parsePart(raw: unknown, where: string): EffectPart {
  const o = obj(raw, where);
  const kind = oneOf(
    o.kind,
    ['damage', 'heal', 'status', 'restore_mp', 'drain_mp', 'shield', 'cleanse'] as const,
    `${where}.kind`,
  );
  switch (kind) {
    case 'damage': {
      const part: EffectPart = {
        kind,
        power: int(o.power, `${where}.power`, 1, 500),
        stat:
          o.stat === undefined ? 'atk' : oneOf(o.stat, ['atk', 'mag'] as const, `${where}.stat`),
      };
      if (o.status !== undefined) part.status = parseStatus(o.status, `${where}.status`);
      if (o.element !== undefined) part.element = oneOf(o.element, ELEMENTS, `${where}.element`);
      return part;
    }
    case 'heal':
      return { kind, power: int(o.power, `${where}.power`, 1, 500), revive: o.revive === true };
    case 'status':
      return { kind, status: parseStatus(o.status, `${where}.status`) };
    case 'restore_mp':
    case 'drain_mp':
      return { kind, amount: int(o.amount, `${where}.amount`, 1, 999) };
    case 'shield':
      return {
        kind,
        amount: int(o.amount, `${where}.amount`, 1, 9999),
        turns: int(o.turns, `${where}.turns`, 1, 5, 3),
      };
    case 'cleanse':
      return { kind };
  }
}

export function parseActiveEffect(raw: unknown, where = 'active'): ActiveEffect {
  const o = obj(raw, where);
  if (!Array.isArray(o.parts) || o.parts.length < 1 || o.parts.length > 4) {
    fail(`${where}.parts must list 1-4 effects`);
  }
  return {
    target: oneOf(o.target, TARGETS, `${where}.target`),
    mpCost: int(o.mpCost, `${where}.mpCost`, 0, 999, 0),
    consume: o.consume === undefined ? true : o.consume === true,
    parts: o.parts.map((p, i) => parsePart(p, `${where}.parts[${i}]`)),
  };
}

function parsePassive(raw: unknown): Passive {
  const o = obj(raw, 'passive');
  const out: Passive = {};
  for (const [k, v] of Object.entries(o)) {
    const key = oneOf(k, STAT_KEYS, 'passive key');
    out[key] = int(v, `passive.${key}`, -999, 999);
  }
  return out;
}

const WORN = ['weapon', 'gear', 'charm'];

/**
 * Validates a card's battle effect for its kind:
 * - consumable and key: an active effect that is spent on use;
 * - spell: an active effect, reusable for MP unless `consume` is set;
 * - weapon, gear and charm: passive stat bonuses and traits only;
 * - skin, trade, remote_party: no battle effect.
 * An empty object means "no effect yet" and is allowed for every kind.
 */
export function parseCardEffect(raw: unknown, kind: string): BattleEffect {
  try {
    const o = obj(raw ?? {}, 'battleEffect');
    if (Object.keys(o).length === 0) return {};
    for (const k of Object.keys(o)) {
      if (k !== 'active' && k !== 'passive' && k !== 'traits')
        fail(`battleEffect may only have active, passive and traits`);
    }
    const effect: BattleEffect = {};
    if (o.active !== undefined) {
      if (WORN.includes(kind)) fail(`${kind} cards only have passive bonuses`);
      if (!['key', 'consumable', 'spell'].includes(kind)) fail(`${kind} cards have no effect`);
      const active = parseActiveEffect(o.active);
      if (kind === 'key' || kind === 'consumable') active.consume = true;
      if (kind === 'spell' && (o.active as Record<string, unknown>).consume === undefined) {
        active.consume = false;
      }
      effect.active = active;
    }
    if (o.passive !== undefined) {
      if (!WORN.includes(kind)) fail('only weapon and gear cards have passives');
      effect.passive = parsePassive(o.passive);
    }
    if (o.traits !== undefined) {
      if (!WORN.includes(kind)) fail('only weapon and gear cards have traits');
      if (!Array.isArray(o.traits) || o.traits.length > 3) fail('traits must list up to 3');
      effect.traits = o.traits.map((t, i) => oneOf(t, TRAITS, `traits[${i}]`));
    }
    return effect;
  } catch (err) {
    if (err instanceof EffectError) throw rpcError(Codes.INVALID_ARGUMENT, err.message);
    throw err;
  }
}

export function parseStats(raw: unknown): Stats {
  try {
    const o = obj(raw, 'stats');
    return {
      hp: int(o.hp, 'stats.hp', 1, 99999),
      mp: int(o.mp, 'stats.mp', 0, 9999, 0),
      atk: int(o.atk, 'stats.atk', 0, 999),
      def: int(o.def, 'stats.def', 0, 999),
      mag: int(o.mag, 'stats.mag', 0, 999, 0),
      res: int(o.res, 'stats.res', 0, 999, 0),
      spd: int(o.spd, 'stats.spd', 1, 999),
    };
  } catch (err) {
    if (err instanceof EffectError) throw rpcError(Codes.INVALID_ARGUMENT, err.message);
    throw err;
  }
}

export function parseAbilities(raw: unknown): MonsterAbility[] {
  try {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > 8) fail('abilities must be a list of up to 8');
    return raw.map((a, i) => {
      const o = obj(a, `abilities[${i}]`);
      const name = typeof o.name === 'string' ? o.name.trim() : '';
      if (name.length < 1 || name.length > 40) fail(`abilities[${i}].name must be 1-40 characters`);
      const effect = parseActiveEffect(o.effect, `abilities[${i}].effect`);
      effect.consume = false;
      return { name, weight: int(o.weight, `abilities[${i}].weight`, 1, 100, 10), effect };
    });
  } catch (err) {
    if (err instanceof EffectError) throw rpcError(Codes.INVALID_ARGUMENT, err.message);
    throw err;
  }
}

// Classes make a player better at something. They never forbid anything: every class can
// use every card, spell, weapon and skill.
import type { Boost, CombatantSetup } from './battle/engine';
import type { StatKey } from './battle/effects';

export const CLASSES = ['fighter', 'mage', 'healer', 'scout'] as const;
export type PlayerClass = (typeof CLASSES)[number];

export interface ClassRule {
  /** Percent added to base stats, before equipment. */
  stats: Partial<Record<StatKey, number>>;
  boost: Boost;
}

export const CLASS_RULES: Record<PlayerClass, ClassRule> = {
  fighter: { stats: { hp: 10, def: 10 }, boost: { physical: 1.2 } },
  mage: { stats: { mp: 25 }, boost: { magic: 1.2 } },
  healer: { stats: { mp: 15, res: 15 }, boost: { healing: 1.35 } },
  scout: { stats: { spd: 25, atk: 5, mag: 5 }, boost: { physical: 1.05, magic: 1.05 } },
};

/** The same fighter with their class's bonuses. Without a class, nothing changes. */
export function withClass(setup: CombatantSetup, cls: PlayerClass | null): CombatantSetup {
  if (!cls) return setup;
  const rule = CLASS_RULES[cls];
  const stats = { ...setup.stats };
  for (const [k, percent] of Object.entries(rule.stats)) {
    const key = k as StatKey;
    stats[key] = Math.round(stats[key] * (1 + percent / 100));
  }
  return { ...setup, stats, boost: rule.boost };
}

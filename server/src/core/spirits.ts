// Spirits: companions a player meets in the city. One travels with a player at a time. It
// can be summoned once per battle, lends a small bonus, and teaches its skills as battles
// are won. A skill learned is kept for good, whichever spirit travels along.
import type { ActiveEffect, Passive } from './battle/effects';

/** Points needed to know a skill. A lesson with rate 5 takes 20 points. */
export const SKILL_COST = 100;
/** How many learned skills can be readied for battle at once. */
export const READY_SKILLS = 4;

export interface Lesson {
  skillId: string;
  rate: number;
}

export interface Spirit {
  id: string;
  name: string;
  lessons: Lesson[];
  /** Applies only while it travels with the player. */
  bond: Passive;
  summon: { name: string; effect: ActiveEffect };
}

/** Skill id → points, 0 to SKILL_COST. */
export type Learned = Record<string, number>;

/** Points a won battle is worth: one per monster, more for the stronger ranks. */
export function studyPoints(ranks: string[]): number {
  return ranks.reduce((n, r) => n + (r === 'boss' ? 8 : r === 'elite' ? 3 : 1), 0);
}

/** Adds a battle's points to the spirit's lessons. Returns what was finished just now. */
export function study(
  learned: Learned,
  spirit: Spirit,
  points: number,
): { learned: Learned; finished: string[] } {
  const next = { ...learned };
  const finished: string[] = [];
  for (const l of spirit.lessons) {
    const before = next[l.skillId] ?? 0;
    if (before >= SKILL_COST) continue;
    const after = Math.min(SKILL_COST, before + l.rate * Math.max(0, points));
    next[l.skillId] = after;
    if (after >= SKILL_COST) finished.push(l.skillId);
  }
  return { learned: next, finished };
}

/** The chosen skills that are really known, without repeats, up to the limit. */
export function readySkills(chosen: string[], learned: Learned): string[] {
  return [...new Set(chosen)]
    .filter((id) => (learned[id] ?? 0) >= SKILL_COST)
    .slice(0, READY_SKILLS);
}

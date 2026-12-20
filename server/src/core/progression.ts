// Levels, XP and base stats. No jobs or classes: everyone grows the same way, and gear
// makes the difference. The level cap is a season setting.
import type { Stats } from './battle/effects';
import type { SeasonSettings } from './settings';

/** Total XP needed to reach `level` (level 1 needs 0). Grows gently: 50·(n−1)^1.6. */
export function xpForLevel(level: number): number {
  if (level <= 1) return 0;
  return Math.round(50 * Math.pow(level - 1, 1.6));
}

export function levelForXp(xp: number, levelCap: number): number {
  let level = 1;
  while (level < levelCap && xp >= xpForLevel(level + 1)) level += 1;
  return level;
}

export function baseStats(level: number): Stats {
  const n = Math.max(1, level) - 1;
  return {
    hp: 60 + 9 * n,
    mp: 20 + 3 * n,
    atk: 12 + 2 * n,
    def: 8 + 2 * n,
    mag: 10 + 2 * n,
    res: 8 + 2 * n,
    spd: 10 + n,
  };
}

export function deckSlotsForLevel(level: number, s: SeasonSettings): number {
  return s.deckSlotsBase + Math.floor((Math.max(1, level) - 1) / s.deckSlotsEvery);
}

/** XP for beating a monster, scaled down when it is far below the player's level. */
export function xpReward(monsterXp: number, monsterLevel: number, playerLevel: number): number {
  const gap = playerLevel - monsterLevel;
  const factor = gap <= 2 ? 1 : Math.max(0.1, 1 - (gap - 2) * 0.2);
  return Math.max(1, Math.round(monsterXp * factor));
}

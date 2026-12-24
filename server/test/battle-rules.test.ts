import { describe, expect, it } from 'vitest';
import { parseAbilities, parseCardEffect, parseStats } from '../src/core/battle/effects';
import { hashString, nextFloat, seedRng, weightedIndex } from '../src/core/battle/rng';
import { parseLootTable, rollCount, rollLoot } from '../src/core/loot';
import {
  baseStats,
  deckSlotsForLevel,
  levelForXp,
  xpForLevel,
  xpReward,
} from '../src/core/progression';
import { DEFAULT_SETTINGS, parseSettingsOverrides, resolveSettings } from '../src/core/settings';

const CARD = '0e8f8b0a-1b2c-4d3e-8f9a-0b1c2d3e4f50';

describe('rng', () => {
  it('is deterministic and roughly uniform', () => {
    const a = seedRng('x');
    const b = seedRng('x');
    const xs = Array.from({ length: 1000 }, () => nextFloat(a));
    expect(xs).toEqual(Array.from({ length: 1000 }, () => nextFloat(b)));
    const mean = xs.reduce((n, x) => n + x, 0) / xs.length;
    expect(mean).toBeGreaterThan(0.45);
    expect(mean).toBeLessThan(0.55);
    expect(hashString('a')).not.toBe(hashString('b'));
  });

  it('picks by weight', () => {
    const rng = seedRng('w');
    const counts = [0, 0, 0];
    for (let i = 0; i < 3000; i++) {
      const k = weightedIndex(rng, [1, 0, 3]);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    expect(counts[1]).toBe(0);
    expect((counts[2] ?? 0) / (counts[0] ?? 1)).toBeGreaterThan(2.3);
    expect(weightedIndex(rng, [0, 0])).toBe(-1);
  });
});

describe('parseCardEffect', () => {
  const heal = { target: 'self', parts: [{ kind: 'heal', power: 20 }] };

  it('forces consumables and Key cards to be spent, spells to be reusable', () => {
    expect(
      parseCardEffect({ active: { ...heal, consume: false } }, 'consumable').active?.consume,
    ).toBe(true);
    expect(parseCardEffect({ active: heal }, 'key').active?.consume).toBe(true);
    expect(parseCardEffect({ active: { ...heal, mpCost: 5 } }, 'spell').active).toMatchObject({
      consume: false,
      mpCost: 5,
    });
  });

  it('keeps passives to weapons and gear', () => {
    expect(parseCardEffect({ passive: { atk: 5 } }, 'weapon')).toEqual({ passive: { atk: 5 } });
    expect(() => parseCardEffect({ passive: { atk: 5 } }, 'spell')).toThrow(/passives/);
    expect(() => parseCardEffect({ active: heal }, 'weapon')).toThrow(/passive/);
    expect(() => parseCardEffect({ active: heal }, 'skin')).toThrow(/no effect/);
    expect(parseCardEffect({}, 'skin')).toEqual({});
  });

  it('validates parts', () => {
    expect(() => parseCardEffect({ active: { target: 'self', parts: [] } }, 'spell')).toThrow(
      /1-4/,
    );
    expect(() =>
      parseCardEffect({ active: { target: 'nowhere', parts: [{ kind: 'cleanse' }] } }, 'spell'),
    ).toThrow(/target/);
    expect(() =>
      parseCardEffect(
        { active: { target: 'enemy', parts: [{ kind: 'damage', power: 0 }] } },
        'spell',
      ),
    ).toThrow(/power/);
    expect(() =>
      parseCardEffect(
        { active: { target: 'enemy', parts: [{ kind: 'status', status: { type: 'nonsense' } }] } },
        'spell',
      ),
    ).toThrow(/type/);
    expect(() => parseCardEffect({ other: 1 }, 'spell')).toThrow(/active, passive and traits/);
  });

  it('parses monster stats and abilities', () => {
    expect(parseStats({ hp: 40, atk: 9, def: 5, spd: 7 })).toEqual({
      hp: 40,
      mp: 0,
      atk: 9,
      def: 5,
      mag: 0,
      res: 0,
      spd: 7,
    });
    expect(() => parseStats({ hp: 0, atk: 1, def: 1, spd: 1 })).toThrow(/hp/);
    const [a] = parseAbilities([
      { name: 'Test Bite', effect: { target: 'enemy', parts: [{ kind: 'damage', power: 12 }] } },
    ]);
    expect(a).toMatchObject({ name: 'Test Bite', weight: 10, effect: { consume: false } });
  });
});

describe('progression', () => {
  it('has an increasing XP curve and respects the cap', () => {
    expect(xpForLevel(1)).toBe(0);
    for (let l = 2; l < 30; l++) expect(xpForLevel(l)).toBeGreaterThan(xpForLevel(l - 1));
    expect(levelForXp(0, 20)).toBe(1);
    expect(levelForXp(xpForLevel(5), 20)).toBe(5);
    expect(levelForXp(xpForLevel(5) - 1, 20)).toBe(4);
    expect(levelForXp(10_000_000, 20)).toBe(20);
  });

  it('grows stats and Deck slots with level', () => {
    expect(baseStats(1).hp).toBe(60);
    expect(baseStats(10).atk).toBeGreaterThan(baseStats(1).atk);
    expect(deckSlotsForLevel(1, DEFAULT_SETTINGS)).toBe(12);
    expect(deckSlotsForLevel(5, DEFAULT_SETTINGS)).toBe(14);
  });

  it('shrinks XP from much weaker monsters', () => {
    expect(xpReward(100, 5, 5)).toBe(100);
    expect(xpReward(100, 5, 7)).toBe(100);
    expect(xpReward(100, 5, 10)).toBe(40);
    expect(xpReward(100, 1, 20)).toBe(10);
  });
});

describe('loot', () => {
  const table = {
    rolls: 2,
    entries: [
      { cardId: 'a', weight: 1, min: 1, max: 1 },
      { cardId: 'b', weight: 1, min: 2, max: 3 },
    ],
  };

  it('rolls more for stronger monsters', () => {
    expect(rollCount(table, 'normal', 1)).toBe(2);
    expect(rollCount(table, 'elite', 1)).toBe(4);
    expect(rollCount(table, 'boss', 20)).toBe(8);
  });

  it('assigns drops by contribution', () => {
    const counts: Record<string, number> = { big: 0, small: 0 };
    for (let i = 0; i < 200; i++) {
      const drops = rollLoot(seedRng(`l${i}`), table, 'normal', 1, [
        { id: 'big', contribution: { damage: 900, healing: 0, prevented: 0 } },
        { id: 'small', contribution: { damage: 100, healing: 0, prevented: 0 } },
      ]);
      for (const d of drops) counts[d.to] = (counts[d.to] ?? 0) + 1;
    }
    expect((counts.big ?? 0) / (counts.small ?? 1)).toBeGreaterThan(4);
  });

  it('gives everyone a chance and merges repeats', () => {
    const drops = rollLoot(
      seedRng('m'),
      { rolls: 10, entries: [{ cardId: 'a', weight: 1, min: 1, max: 1 }] },
      'normal',
      1,
      [{ id: 'solo', contribution: undefined }],
    );
    expect(drops).toEqual([{ cardId: 'a', qty: 10, to: 'solo' }]);
    expect(rollLoot(seedRng('m'), table, 'normal', 1, [])).toEqual([]);
  });

  it('validates loot tables', () => {
    expect(parseLootTable({ rolls: 1, entries: [{ cardId: CARD, max: 3 }] })).toEqual({
      rolls: 1,
      entries: [{ cardId: CARD, weight: 10, min: 1, max: 3 }],
    });
    expect(() => parseLootTable({ entries: [{ cardId: 'nope' }] })).toThrow(/card id/);
    expect(() => parseLootTable({ entries: [{ cardId: CARD, min: 5, max: 2 }] })).toThrow(
      /at least min/,
    );
    expect(() => parseLootTable({ rolls: 11, entries: [] })).toThrow(/rolls/);
  });
});

describe('settings', () => {
  it('merges valid overrides and ignores junk', () => {
    expect(resolveSettings({ levelCap: 30, bogus: 1, engageMeters: -5 })).toEqual({
      ...DEFAULT_SETTINGS,
      levelCap: 30,
    });
    expect(resolveSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it('validates overrides strictly', () => {
    expect(parseSettingsOverrides({ spawnsPerCellMax: 4 })).toEqual({ spawnsPerCellMax: 4 });
    expect(() => parseSettingsOverrides({ bogus: 1 })).toThrow(/unknown/);
    expect(() => parseSettingsOverrides({ levelCap: 0 })).toThrow(/levelCap/);
    expect(() => parseSettingsOverrides({ spawnsPerCellMin: 5, spawnsPerCellMax: 2 })).toThrow(
      /at least/,
    );
  });
});

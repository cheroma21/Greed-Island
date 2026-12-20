import { describe, expect, it } from 'vitest';
import { parseAreaGeometry, parseLairInput, parseMonsterInput, parsePool } from '../src/core/world';

const ID = '00000000-0000-4000-8000-000000000001';
const ring = [
  [-91.19, 30.45],
  [-91.18, 30.45],
  [-91.18, 30.46],
  [-91.19, 30.45],
];

describe('parseMonsterInput', () => {
  it('fills defaults and validates stats', () => {
    const m = parseMonsterInput({
      name: ' Test Monster ',
      stats: { hp: 10, atk: 3, def: 2, spd: 4 },
    });
    expect(m).toMatchObject({
      name: 'Test Monster',
      rank: 'normal',
      level: 1,
      xp: 10,
      roams: false,
      allowsFlee: true,
      lootTableId: null,
    });
    expect(m.stats.mp).toBe(0);
    expect(() => parseMonsterInput({ name: 'X', stats: {} })).toThrow(/stats/);
    expect(() => parseMonsterInput({ name: 'X', rank: 'king', stats: m.stats })).toThrow(/rank/);
    expect(() =>
      parseMonsterInput({ name: 'X', stats: m.stats, currencyMin: 5, currencyMax: 2 }),
    ).toThrow(/currencyMax/);
  });
});

describe('parsePool', () => {
  it('checks ids, weights and time of day', () => {
    expect(parsePool([{ monsterId: ID, timeOfDay: 'night' }])).toEqual([
      { monsterId: ID, weight: 10, timeOfDay: 'night' },
    ]);
    expect(() => parsePool([{ monsterId: 'nope' }])).toThrow(/monsterId/);
    expect(() => parsePool([{ monsterId: ID, timeOfDay: 'dusk' }])).toThrow(/timeOfDay/);
  });
});

describe('parseAreaGeometry', () => {
  it('accepts closed polygons inside the play area', () => {
    expect(JSON.parse(parseAreaGeometry({ type: 'Polygon', coordinates: [ring] }))).toEqual({
      type: 'Polygon',
      coordinates: [ring],
    });
    parseAreaGeometry({ type: 'MultiPolygon', coordinates: [[ring]] });
  });

  it('rejects open rings, far-away points and other geometry', () => {
    expect(() =>
      parseAreaGeometry({ type: 'Polygon', coordinates: [[...ring.slice(0, 3), [-91.17, 30.47]]] }),
    ).toThrow(/end where it starts/);
    const far = ring.map(([lng, lat]) => [(lng ?? 0) + 10, lat]);
    expect(() => parseAreaGeometry({ type: 'Polygon', coordinates: [far] })).toThrow(/play area/);
    expect(() => parseAreaGeometry({ type: 'Point', coordinates: [0, 0] })).toThrow(/Polygon/);
  });
});

describe('parseLairInput', () => {
  it('needs a location in the play area and a monster', () => {
    expect(
      parseLairInput({ name: 'Test Lair', lat: 30.45, lng: -91.18, monsterId: ID }),
    ).toMatchObject({
      respawnMinutes: 1440,
      rewardCardId: null,
    });
    expect(() => parseLairInput({ name: 'Test Lair', lat: 0, lng: 0, monsterId: ID })).toThrow(
      /play area/,
    );
    expect(() => parseLairInput({ name: 'Test Lair', lat: 30.45, lng: -91.18 })).toThrow(
      /monsterId/,
    );
  });
});

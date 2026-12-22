import { describe, expect, it } from 'vitest';
import { startBlocker } from '../src/core/challenges';
import { eventPhase, parseEventInput, parseShopInput } from '../src/core/events';
import {
  cellSpawns,
  findSpawn,
  geohashBounds,
  geohashEncode,
  parseSpawnId,
  polygonsFromGeoJson,
} from '../src/core/spawns';

const RING = [
  [-91.19, 30.45],
  [-91.18, 30.45],
  [-91.18, 30.46],
  [-91.19, 30.46],
  [-91.19, 30.45],
];
const geometry = { type: 'Polygon', coordinates: [RING] };
const M = '00000000-0000-4000-8000-00000000000a';
const E = '00000000-0000-4000-8000-0000000000e1';

const event = (over: Record<string, unknown> = {}) =>
  parseEventInput({
    name: 'Test Event',
    geometry,
    startsAt: '2027-01-01T18:00:00-06:00',
    endsAt: '2027-01-02T00:00:00-06:00',
    ...over,
  });

const code = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as { message: string }).message;
  }
};

describe('event input', () => {
  it('normalizes the window to UTC and defaults the rest', () => {
    expect(event()).toMatchObject({
      startsAt: '2027-01-02T00:00:00.000Z',
      endsAt: '2027-01-02T06:00:00.000Z',
      status: 'scheduled',
      spawnBonus: 0,
      partyMaxSize: null,
    });
  });

  it('rejects ambiguous times, backwards or endless windows, and a bonus with no pool', () => {
    expect(code(() => event({ startsAt: '2027-01-01T18:00:00' }))).toMatch(/offset/);
    expect(code(() => event({ endsAt: '2027-01-01T17:00:00-06:00' }))).toMatch(/after/);
    expect(code(() => event({ endsAt: '2028-01-01T17:00:00-06:00' }))).toMatch(/at most/);
    expect(code(() => event({ spawnBonus: 2 }))).toMatch(/spawnPool/);
    expect(code(() => event({ status: 'live' }))).toMatch(/status/);
  });

  it('reads the phase from the clock, unless postponed or cancelled', () => {
    const e = { status: 'scheduled', startsMs: 100, endsMs: 200 };
    expect([99, 100, 199, 200].map((t) => eventPhase(e, t))).toEqual([
      'upcoming',
      'live',
      'live',
      'done',
    ]);
    expect(eventPhase({ ...e, status: 'postponed' }, 150)).toBe('postponed');
  });
});

describe('event spawns', () => {
  const at = { lat: 30.455, lng: -91.185 };
  const cell = geohashBounds(geohashEncode(at.lat, at.lng));
  const base = {
    seasonId: 's',
    defaultPool: [{ monsterId: 'usual', weight: 1 }],
    habitats: [],
    exclusions: [],
    timeOfDay: 'day' as const,
    perCellMin: 2,
    perCellMax: 2,
  };
  const live = {
    id: E,
    polygons: polygonsFromGeoJson(geometry),
    pool: [{ monsterId: M, weight: 1 }],
    bonus: 3,
  };

  it('adds monsters without disturbing the usual ones, and finds them again by id', () => {
    const usual = cellSpawns(base, cell, 9);
    const world = { ...base, events: [live] };
    const all = cellSpawns(world, cell, 9);
    expect(all.slice(0, usual.length)).toEqual(usual);
    const extra = all.slice(usual.length);
    expect(extra).toHaveLength(3);
    for (const s of extra) {
      expect(s.monsterId).toBe(M);
      expect(parseSpawnId(s.spawnId)?.bucket).toBe(9);
      expect(findSpawn(world, s.spawnId)).toEqual(s);
      expect(findSpawn(base, s.spawnId)).toBeNull();
    }
  });
});

describe('event-gated challenges', () => {
  const facts = {
    status: 'live' as const,
    distanceM: 0,
    radiusM: 40,
    daylightOnly: false,
    daylight: true,
    groupMin: 1,
    groupMax: 1,
    completed: false,
    available: null,
    hasBundle: true,
    delivery: 'web' as const,
    activeSession: false,
    retryInSeconds: 0,
  };
  it('open only while the event is live', () => {
    expect(startBlocker(facts)).toBeNull();
    expect(startBlocker({ ...facts, eventOpen: true })).toBeNull();
    expect(startBlocker({ ...facts, eventOpen: false })).toMatch(/not open/);
  });
});

describe('shop input', () => {
  const shop = (items: unknown[]) => () => parseShopInput({ name: 'Test Shop', geometry, items });
  it('needs a sensible price for each card', () => {
    expect(shop([{ cardId: M, price: 10, buyback: 4 }])().items).toEqual([
      { cardId: M, price: 10, buyback: 4, dailyLimit: null },
    ]);
    expect(code(shop([{ cardId: M }]))).toMatch(/price/);
    expect(code(shop([{ cardId: M, price: 4, buyback: 5 }]))).toMatch(/buyback/);
    expect(code(shop([{ cardId: M, price: 0 }]))).toMatch(/price/);
    expect(
      code(
        shop([
          { cardId: M, price: 1 },
          { cardId: M, price: 2 },
        ]),
      ),
    ).toMatch(/twice/);
  });
});

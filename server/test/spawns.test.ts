import { describe, expect, it } from 'vitest';
import { distanceMeters } from '../src/core/geo';
import {
  cellSpawns,
  cellsNear,
  findSpawn,
  geohashBounds,
  geohashEncode,
  inPolygon,
  parseSpawnId,
  polygonsFromGeoJson,
  spawnsNear,
  timeBucket,
  timeOfDayForHour,
  type Polygon,
  type SpawnWorld,
} from '../src/core/spawns';

const BR = { lat: 30.4515, lng: -91.1871 };

function square(lat: number, lng: number, d: number): Polygon {
  return [
    [
      [lng - d, lat - d],
      [lng + d, lat - d],
      [lng + d, lat + d],
      [lng - d, lat + d],
      [lng - d, lat - d],
    ],
  ];
}

function world(o: Partial<SpawnWorld> = {}): SpawnWorld {
  return {
    seasonId: 'season-1',
    defaultPool: [{ monsterId: 'roamer', weight: 1 }],
    habitats: [],
    exclusions: [],
    timeOfDay: 'day',
    perCellMin: 2,
    perCellMax: 2,
    ...o,
  };
}

describe('geohash', () => {
  it('matches the reference encoding', () => {
    expect(geohashEncode(57.64911, 10.40744, 11)).toBe('u4pruydqqvj');
  });

  it('round-trips through bounds', () => {
    const hash = geohashEncode(BR.lat, BR.lng);
    const b = geohashBounds(hash);
    expect(hash).toHaveLength(7);
    expect(BR.lat).toBeGreaterThanOrEqual(b.minLat);
    expect(BR.lat).toBeLessThanOrEqual(b.maxLat);
    expect(BR.lng).toBeGreaterThanOrEqual(b.minLng);
    expect(BR.lng).toBeLessThanOrEqual(b.maxLng);
    // Level 7 cells are roughly 150 m across.
    expect(
      distanceMeters({ lat: b.minLat, lng: b.minLng }, { lat: b.minLat, lng: b.maxLng }),
    ).toBeLessThan(160);
  });

  it('finds every cell within a radius', () => {
    const cells = cellsNear(BR, 200);
    expect(cells.length).toBeGreaterThan(4);
    expect(cells.length).toBeLessThan(40);
    expect(cells.map((c) => c.hash)).toContain(geohashEncode(BR.lat, BR.lng));
  });
});

describe('spawn generation', () => {
  it('is the same for everyone in the same bucket and changes between buckets', () => {
    const cell = geohashBounds(geohashEncode(BR.lat, BR.lng));
    expect(cellSpawns(world(), cell, 100)).toEqual(cellSpawns(world(), cell, 100));
    expect(cellSpawns(world(), cell, 100)).not.toEqual(cellSpawns(world(), cell, 101));
    expect(cellSpawns(world({ seasonId: 'other' }), cell, 100)).not.toEqual(
      cellSpawns(world(), cell, 100),
    );
    for (const s of cellSpawns(world(), cell, 100)) {
      expect(s.lat).toBeGreaterThanOrEqual(cell.minLat);
      expect(s.lat).toBeLessThanOrEqual(cell.maxLat);
    }
  });

  it('uses habitat pools, time of day, and drops excluded points', () => {
    const cell = geohashBounds(geohashEncode(BR.lat, BR.lng));
    const everywhere = square(BR.lat, BR.lng, 0.05);
    const marsh = world({
      habitats: [{ id: 'h', polygons: [everywhere], pool: [{ monsterId: 'marsh', weight: 1 }] }],
    });
    expect(cellSpawns(marsh, cell, 7).every((s) => s.monsterId === 'marsh')).toBe(true);

    const nightOnly = world({ defaultPool: [{ monsterId: 'owl', weight: 1, timeOfDay: 'night' }] });
    expect(cellSpawns(nightOnly, cell, 7)).toEqual([]);
    expect(cellSpawns({ ...nightOnly, timeOfDay: 'night' }, cell, 7)).toHaveLength(2);

    expect(cellSpawns(world({ exclusions: [{ polygons: [everywhere] }] }), cell, 7)).toEqual([]);
  });

  it('keeps spawn ids stable when content changes', () => {
    const cell = geohashBounds(geohashEncode(BR.lat, BR.lng));
    const a = cellSpawns(world(), cell, 9);
    const b = cellSpawns(world({ defaultPool: [{ monsterId: 'other', weight: 1 }] }), cell, 9);
    expect(b.map((s) => [s.spawnId, s.lat, s.lng])).toEqual(
      a.map((s) => [s.spawnId, s.lat, s.lng]),
    );
  });

  it('lists nearby spawns sorted by distance and regenerates them by id', () => {
    const near = spawnsNear(world(), BR, 200, 55);
    expect(near.length).toBeGreaterThan(0);
    const distances = near.map((s) => s.distanceM);
    expect(distances).toEqual([...distances].sort((a, b) => a - b));
    expect(near.every((s) => s.distanceM <= 200)).toBe(true);
    const [first] = near;
    if (!first) throw new Error('no spawns');
    expect(findSpawn(world(), first.spawnId)).toMatchObject({
      monsterId: 'roamer',
      lat: first.lat,
      lng: first.lng,
    });
    expect(findSpawn(world(), 'garbage')).toBeNull();
    expect(findSpawn(world(), `55.${first.spawnId.split('.')[1]}.9`)).toBeNull();
  });
});

describe('helpers', () => {
  it('tests points against polygons with holes', () => {
    const [outer] = square(0, 0, 1);
    const [hole] = square(0, 0, 0.2);
    if (!outer || !hole) throw new Error('bad fixture');
    expect(inPolygon({ lat: 0.5, lng: 0.5 }, [outer])).toBe(true);
    expect(inPolygon({ lat: 0, lng: 0 }, [outer, hole])).toBe(false);
    expect(inPolygon({ lat: 2, lng: 0 }, [outer])).toBe(false);
    expect(polygonsFromGeoJson({ type: 'MultiPolygon', coordinates: [[outer]] })).toHaveLength(1);
    expect(polygonsFromGeoJson({ type: 'Point', coordinates: [0, 0] })).toEqual([]);
  });

  it('parses spawn ids and buckets time', () => {
    expect(parseSpawnId('123.9vk1mq2.3')).toEqual({ bucket: 123, cell: '9vk1mq2', index: 3 });
    expect(parseSpawnId('123.9vk1mq2.3; drop')).toBeNull();
    expect(parseSpawnId('1.aaaaaaa.1')).toBeNull();
    expect(timeBucket(20 * 60_000 * 5 + 1, 20)).toBe(5);
    expect(timeOfDayForHour(5)).toBe('night');
    expect(timeOfDayForHour(12)).toBe('day');
    expect(timeOfDayForHour(20)).toBe('night');
  });
});

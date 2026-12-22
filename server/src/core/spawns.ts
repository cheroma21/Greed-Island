// Roaming monster spawns. Nothing is stored: each ~150 m cell (geohash level 7) gets
// its spawns from hash(season, cell, time bucket), so every player near a cell sees the
// same monsters, and the server can regenerate a spawn to check a battle request.
// The full spawn map is never sent; callers filter to what's near a verified location.
import { distanceMeters, type LatLng } from './geo';
import { nextFloat, nextInt, seedRng, weightedIndex, type RngState } from './battle/rng';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
export const CELL_PRECISION = 7;

export function geohashEncode(lat: number, lng: number, precision = CELL_PRECISION): string {
  let minLat = -90;
  let maxLat = 90;
  let minLng = -180;
  let maxLng = 180;
  let hash = '';
  let bits = 0;
  let value = 0;
  let even = true;
  while (hash.length < precision) {
    if (even) {
      const mid = (minLng + maxLng) / 2;
      if (lng >= mid) {
        value = (value << 1) | 1;
        minLng = mid;
      } else {
        value <<= 1;
        maxLng = mid;
      }
    } else {
      const mid = (minLat + maxLat) / 2;
      if (lat >= mid) {
        value = (value << 1) | 1;
        minLat = mid;
      } else {
        value <<= 1;
        maxLat = mid;
      }
    }
    even = !even;
    if (++bits === 5) {
      hash += BASE32[value];
      bits = 0;
      value = 0;
    }
  }
  return hash;
}

export interface Cell {
  hash: string;
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export function geohashBounds(hash: string): Cell {
  let minLat = -90;
  let maxLat = 90;
  let minLng = -180;
  let maxLng = 180;
  let even = true;
  for (const ch of hash) {
    const v = BASE32.indexOf(ch);
    if (v < 0) throw new Error(`invalid geohash ${hash}`);
    for (let bit = 4; bit >= 0; bit--) {
      const on = ((v >> bit) & 1) === 1;
      if (even) {
        const mid = (minLng + maxLng) / 2;
        if (on) minLng = mid;
        else maxLng = mid;
      } else {
        const mid = (minLat + maxLat) / 2;
        if (on) minLat = mid;
        else maxLat = mid;
      }
      even = !even;
    }
  }
  return { hash, minLat, maxLat, minLng, maxLng };
}

/** Cells whose area may lie within `radiusM` of a point. */
export function cellsNear(center: LatLng, radiusM: number, precision = CELL_PRECISION): Cell[] {
  const sample = geohashBounds(geohashEncode(center.lat, center.lng, precision));
  const dLat = sample.maxLat - sample.minLat;
  const dLng = sample.maxLng - sample.minLng;
  const latSpan = radiusM / 111_195;
  const lngSpan = radiusM / (111_195 * Math.cos((center.lat * Math.PI) / 180));
  const seen = new Map<string, Cell>();
  for (let lat = center.lat - latSpan - dLat; lat <= center.lat + latSpan + dLat; lat += dLat / 2) {
    for (
      let lng = center.lng - lngSpan - dLng;
      lng <= center.lng + lngSpan + dLng;
      lng += dLng / 2
    ) {
      const hash = geohashEncode(lat, lng, precision);
      if (seen.has(hash)) continue;
      const cell = geohashBounds(hash);
      const nearest = {
        lat: Math.min(Math.max(center.lat, cell.minLat), cell.maxLat),
        lng: Math.min(Math.max(center.lng, cell.minLng), cell.maxLng),
      };
      if (distanceMeters(center, nearest) <= radiusM) seen.set(hash, cell);
    }
  }
  return [...seen.values()];
}

export function timeBucket(nowMs: number, bucketMinutes: number): number {
  return Math.floor(nowMs / (bucketMinutes * 60_000));
}

// ---- Polygons (GeoJSON coordinates: [lng, lat]) ----

export type Ring = [number, number][];
/** A polygon: outer ring first, then holes. */
export type Polygon = Ring[];

function inRing(p: LatLng, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] ?? [0, 0];
    const [xj, yj] = ring[j] ?? [0, 0];
    if (yi > p.lat !== yj > p.lat && p.lng < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

export function inPolygon(p: LatLng, polygon: Polygon): boolean {
  const [outer, ...holes] = polygon;
  if (!outer || !inRing(p, outer)) return false;
  return !holes.some((h) => inRing(p, h));
}

/** Polygons from a GeoJSON Polygon or MultiPolygon geometry. */
export function polygonsFromGeoJson(geometry: unknown): Polygon[] {
  const g = geometry as { type?: string; coordinates?: unknown };
  if (g?.type === 'Polygon') return [g.coordinates as Polygon];
  if (g?.type === 'MultiPolygon') return g.coordinates as Polygon[];
  return [];
}

// ---- Spawn generation ----

export type TimeOfDay = 'day' | 'night';

export interface PoolEntry {
  monsterId: string;
  weight: number;
  /** Omitted: any time. */
  timeOfDay?: TimeOfDay;
}

export interface Habitat {
  id: string;
  polygons: Polygon[];
  pool: PoolEntry[];
}

export interface Exclusion {
  polygons: Polygon[];
}

/** A live event: extra monsters inside its area, on top of the usual spawns. */
export interface EventSpawns {
  id: string;
  polygons: Polygon[];
  pool: PoolEntry[];
  /** Extra spawn points drawn per cell; those outside the area are dropped. */
  bonus: number;
}

export interface SpawnWorld {
  seasonId: string;
  /** Roaming monsters that appear anywhere no habitat covers. */
  defaultPool: PoolEntry[];
  habitats: Habitat[];
  exclusions: Exclusion[];
  /** Live events only. */
  events?: EventSpawns[];
  timeOfDay: TimeOfDay;
  perCellMin: number;
  perCellMax: number;
}

export interface Spawn {
  spawnId: string;
  monsterId: string;
  lat: number;
  lng: number;
}

/** 06:00-19:59 local time is day. */
export function timeOfDayForHour(hour: number): TimeOfDay {
  return hour >= 6 && hour < 20 ? 'day' : 'night';
}

function pickFromPool(rng: RngState, pool: PoolEntry[], tod: TimeOfDay): string | null {
  const eligible = pool.filter((e) => !e.timeOfDay || e.timeOfDay === tod);
  const entry =
    eligible[
      weightedIndex(
        rng,
        eligible.map((e) => e.weight),
      )
    ];
  return entry?.monsterId ?? null;
}

export function spawnId(bucket: number, cell: string, index: number): string {
  return `${bucket}.${cell}.${index}`;
}

/** `bucket.cell.index`, or `bucket.cell.event.index` for an event's extra spawn. */
export function parseSpawnId(id: string): { bucket: number; cell: string; index: number } | null {
  const m = /^(\d{1,12})\.([0-9b-hjkmnp-z]{7})\.(?:[0-9a-f]{12}\.)?(\d{1,2})$/.exec(id);
  if (!m) return null;
  return { bucket: Number(m[1]), cell: m[2] ?? '', index: Number(m[3]) };
}

/**
 * The spawns of one cell in one time bucket. Always draws the same random numbers in
 * the same order, so a spawn's index is stable even when habitats or exclusions change
 * which monster appears or drop it.
 */
export function cellSpawns(world: SpawnWorld, cell: Cell, bucket: number): Spawn[] {
  const rng = seedRng(`${world.seasonId}|${cell.hash}|${bucket}`);
  const count = nextInt(rng, world.perCellMin, world.perCellMax);
  const spawns: Spawn[] = [];
  for (let i = 0; i < count; i++) {
    const point = {
      lat: cell.minLat + nextFloat(rng) * (cell.maxLat - cell.minLat),
      lng: cell.minLng + nextFloat(rng) * (cell.maxLng - cell.minLng),
    };
    const pickRng = seedRng(`${world.seasonId}|${cell.hash}|${bucket}|${i}`);
    if (world.exclusions.some((x) => x.polygons.some((p) => inPolygon(point, p)))) continue;
    const habitat = world.habitats.find((h) => h.polygons.some((p) => inPolygon(point, p)));
    const monsterId = pickFromPool(
      pickRng,
      habitat ? habitat.pool : world.defaultPool,
      world.timeOfDay,
    );
    if (!monsterId) continue;
    spawns.push({ spawnId: spawnId(bucket, cell.hash, i), monsterId, ...point });
  }
  return [...spawns, ...(world.events ?? []).flatMap((e) => eventSpawns(world, e, cell, bucket))];
}

/** Seeded and numbered per event, so one opening or closing never moves other spawns. */
function eventSpawns(world: SpawnWorld, event: EventSpawns, cell: Cell, bucket: number): Spawn[] {
  const rng = seedRng(`${world.seasonId}|${cell.hash}|${bucket}|event|${event.id}`);
  const tag = event.id.slice(-12);
  const out: Spawn[] = [];
  for (let i = 0; i < event.bonus; i++) {
    const point = {
      lat: cell.minLat + nextFloat(rng) * (cell.maxLat - cell.minLat),
      lng: cell.minLng + nextFloat(rng) * (cell.maxLng - cell.minLng),
    };
    const pickRng = seedRng(`${world.seasonId}|${cell.hash}|${bucket}|event|${event.id}|${i}`);
    if (!event.polygons.some((p) => inPolygon(point, p))) continue;
    if (world.exclusions.some((x) => x.polygons.some((p) => inPolygon(point, p)))) continue;
    const monsterId = pickFromPool(pickRng, event.pool, world.timeOfDay);
    if (monsterId) out.push({ spawnId: `${bucket}.${cell.hash}.${tag}.${i}`, monsterId, ...point });
  }
  return out;
}

/** Every spawn within `radiusM` of a point, nearest first, with its distance. */
export function spawnsNear(
  world: SpawnWorld,
  center: LatLng,
  radiusM: number,
  bucket: number,
): (Spawn & { distanceM: number })[] {
  const out: (Spawn & { distanceM: number })[] = [];
  for (const cell of cellsNear(center, radiusM)) {
    for (const s of cellSpawns(world, cell, bucket)) {
      const d = distanceMeters(center, s);
      if (d <= radiusM) out.push({ ...s, distanceM: Math.round(d) });
    }
  }
  return out.sort((a, b) => a.distanceM - b.distanceM);
}

/** Regenerates one spawn by id, or null if it doesn't exist (any more). */
export function findSpawn(world: SpawnWorld, id: string): Spawn | null {
  const parsed = parseSpawnId(id);
  if (!parsed) return null;
  const cell = geohashBounds(parsed.cell);
  return cellSpawns(world, cell, parsed.bucket).find((s) => s.spawnId === id) ?? null;
}

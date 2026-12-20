// Validation of Game Master world content: monsters, habitats, exclusion zones, lairs.
import { parseAbilities, parseStats, type MonsterAbility, type Stats } from './battle/effects';
import { Codes, rpcError } from './errors';
import { inBox, PLAY_AREA } from './geo';
import { MONSTER_RANKS, type MonsterRank } from './loot';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function name(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < 1 || s.length > 80) throw bad('name must be 1-80 characters');
  return s;
}

function int(v: unknown, field: string, lo: number, hi: number, d?: number): number {
  const x = v === undefined && d !== undefined ? d : v;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
    throw bad(`${field} must be an integer ${lo}-${hi}`);
  }
  return x;
}

function bool(v: unknown, field: string, d: boolean): boolean {
  if (v === undefined) return d;
  if (typeof v !== 'boolean') throw bad(`${field} must be true or false`);
  return v;
}

function optionalUuid(v: unknown, field: string): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad(`${field} must be an id`);
  return v.toLowerCase();
}

export interface MonsterInput {
  name: string;
  rank: MonsterRank;
  level: number;
  stats: Stats;
  abilities: MonsterAbility[];
  lootTableId: string | null;
  xp: number;
  currencyMin: number;
  currencyMax: number;
  roams: boolean;
  roamWeight: number;
  allowsFlee: boolean;
  artRef: string | null;
}

export function parseMonsterInput(raw: Record<string, unknown>): MonsterInput {
  const rank = raw.rank ?? 'normal';
  if (typeof rank !== 'string' || !(MONSTER_RANKS as readonly string[]).includes(rank)) {
    throw bad(`rank must be one of: ${MONSTER_RANKS.join(', ')}`);
  }
  const currencyMin = int(raw.currencyMin, 'currencyMin', 0, 100000, 0);
  const currencyMax = int(raw.currencyMax, 'currencyMax', 0, 100000, currencyMin);
  if (currencyMax < currencyMin) throw bad('currencyMax must be at least currencyMin');
  const artRef = raw.artRef ?? null;
  if (artRef !== null && (typeof artRef !== 'string' || artRef.length > 200)) {
    throw bad('artRef must be text up to 200 characters');
  }
  return {
    name: name(raw.name),
    rank: rank as MonsterRank,
    level: int(raw.level, 'level', 1, 99, 1),
    stats: parseStats(raw.stats),
    abilities: parseAbilities(raw.abilities),
    lootTableId: optionalUuid(raw.lootTableId, 'lootTableId'),
    xp: int(raw.xp, 'xp', 0, 100000, 10),
    currencyMin,
    currencyMax,
    roams: bool(raw.roams, 'roams', false),
    roamWeight: int(raw.roamWeight, 'roamWeight', 1, 1000, 10),
    allowsFlee: bool(raw.allowsFlee, 'allowsFlee', true),
    artRef: artRef as string | null,
  };
}

/** Spawn pool: [{ monsterId, weight, timeOfDay? }]. Monster ids are checked by the caller. */
export function parsePool(
  raw: unknown,
): { monsterId: string; weight: number; timeOfDay?: 'day' | 'night' }[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 30) throw bad('pool must be a list of up to 30');
  return raw.map((e: unknown, i: number) => {
    const o = (e ?? {}) as Record<string, unknown>;
    const monsterId = optionalUuid(o.monsterId, `pool[${i}].monsterId`);
    if (!monsterId) throw bad(`pool[${i}].monsterId must be an id`);
    const entry: { monsterId: string; weight: number; timeOfDay?: 'day' | 'night' } = {
      monsterId,
      weight: int(o.weight, `pool[${i}].weight`, 1, 1000, 10),
    };
    if (o.timeOfDay !== undefined) {
      if (o.timeOfDay !== 'day' && o.timeOfDay !== 'night') {
        throw bad(`pool[${i}].timeOfDay must be "day" or "night"`);
      }
      entry.timeOfDay = o.timeOfDay;
    }
    return entry;
  });
}

function isPosition(p: unknown): p is [number, number] {
  return (
    Array.isArray(p) &&
    p.length >= 2 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    inBox({ lng: p[0], lat: p[1] }, PLAY_AREA)
  );
}

function checkPolygon(poly: unknown, where: string): void {
  if (!Array.isArray(poly) || poly.length < 1 || poly.length > 20) {
    throw bad(`${where} must have 1-20 rings`);
  }
  for (const ring of poly) {
    if (!Array.isArray(ring) || ring.length < 4 || ring.length > 500) {
      throw bad(`${where}: each ring needs 4-500 positions`);
    }
    if (!ring.every(isPosition))
      throw bad(`${where}: every position must be [lng, lat] inside the play area`);
    const [a, z] = [ring[0] as number[], ring[ring.length - 1] as number[]];
    if (a[0] !== z[0] || a[1] !== z[1]) throw bad(`${where}: each ring must end where it starts`);
  }
}

/**
 * A GeoJSON Polygon or MultiPolygon inside the play area. Returned as JSON text for
 * ST_GeomFromGeoJSON.
 */
export function parseAreaGeometry(raw: unknown): string {
  const g = (raw ?? {}) as { type?: unknown; coordinates?: unknown };
  if (g.type === 'Polygon') checkPolygon(g.coordinates, 'geometry');
  else if (g.type === 'MultiPolygon') {
    if (!Array.isArray(g.coordinates) || g.coordinates.length < 1 || g.coordinates.length > 50) {
      throw bad('geometry must have 1-50 polygons');
    }
    g.coordinates.forEach((p, i) => checkPolygon(p, `geometry polygon ${i}`));
  } else throw bad('geometry must be a GeoJSON Polygon or MultiPolygon');
  return JSON.stringify({ type: g.type, coordinates: g.coordinates });
}

export interface LairInput {
  name: string;
  lat: number;
  lng: number;
  monsterId: string;
  respawnMinutes: number;
  rewardCardId: string | null;
}

export function parseLairInput(raw: Record<string, unknown>): LairInput {
  const { lat, lng } = raw;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !inBox({ lat, lng }, PLAY_AREA)) {
    throw bad('lat/lng must be inside the play area');
  }
  const monsterId = optionalUuid(raw.monsterId, 'monsterId');
  if (!monsterId) throw bad('monsterId must be an id');
  return {
    name: name(raw.name),
    lat,
    lng,
    monsterId,
    respawnMinutes: int(raw.respawnMinutes, 'respawnMinutes', 1, 525600, 1440),
    rewardCardId: optionalUuid(raw.rewardCardId, 'rewardCardId'),
  };
}

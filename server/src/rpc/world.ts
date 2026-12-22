// Database loaders shared by spawns and battles.
import { parseAbilities, parseStats } from '../core/battle/effects';
import type { MonsterRow } from '../core/encounter';
import { Codes, rpcError } from '../core/errors';
import type { LatLng } from '../core/geo';
import { MONSTER_RANKS, type LootTable, type MonsterRank } from '../core/loot';
import { resolveSettings, type SeasonSettings } from '../core/settings';
import {
  polygonsFromGeoJson,
  timeOfDayForHour,
  type PoolEntry,
  type SpawnWorld,
} from '../core/spawns';
import { withDb } from './db';

export function loadSettings(nk: nkruntime.Nakama, seasonId: string): SeasonSettings {
  const row = nk.sqlQuery('SELECT settings::text AS s FROM game.seasons WHERE id = $1', [
    seasonId,
  ])[0];
  return resolveSettings(row ? JSON.parse(String(row.s)) : {});
}

/**
 * The player's last server-verified position. Spawns and battles use only this, never a
 * position the client sends, and refuse while it is stale or speed-locked.
 */
export function requireFreshLocation(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
  settings: SeasonSettings,
): LatLng {
  const row = withDb(logger, 'load location', () =>
    nk.sqlQuery(
      `SELECT ST_Y(last_point::geometry) AS lat, ST_X(last_point::geometry) AS lng,
              extract(epoch FROM now() - last_ts)::float8 AS age,
              COALESCE(speed_locked_until > now(), false) AS locked
       FROM game.location_state WHERE user_id = $1`,
      [userId],
    ),
  )[0];
  if (!row || Number(row.age) > settings.locationMaxAgeSeconds) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'your location is out of date: keep the map open');
  }
  if (row.locked === true) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'moving too fast to play');
  }
  return { lat: Number(row.lat), lng: Number(row.lng) };
}

function parsePool(raw: string): PoolEntry[] {
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list.flatMap((e: unknown) => {
      const o = e as Record<string, unknown>;
      if (typeof o?.monsterId !== 'string' || typeof o.weight !== 'number') return [];
      const entry: PoolEntry = { monsterId: o.monsterId, weight: o.weight };
      if (o.timeOfDay === 'day' || o.timeOfDay === 'night') entry.timeOfDay = o.timeOfDay;
      return [entry];
    });
  } catch {
    return [];
  }
}

/** Everything spawn generation needs around a point (habitats, exclusions, pools). */
export function loadSpawnWorld(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  seasonId: string,
  settings: SeasonSettings,
  center: LatLng,
  radiusM: number,
): SpawnWorld {
  return withDb(logger, 'load spawn world', () => {
    const reach = radiusM + 400;
    const point = `ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography`;
    const defaultPool = nk
      .sqlQuery(
        'SELECT id::text AS id, roam_weight FROM game.monster_defs WHERE season_id = $1 AND roams',
        [seasonId],
      )
      .map((r) => ({ monsterId: String(r.id), weight: Number(r.roam_weight) }));
    const habitats = nk
      .sqlQuery(
        `SELECT id::text AS id, ST_AsGeoJSON(area)::text AS geo, pool::text AS pool
         FROM game.habitats WHERE season_id = $1 AND ST_DWithin(area, ${point}, $4)
         ORDER BY created_at`,
        [seasonId, center.lng, center.lat, reach],
      )
      .map((r) => ({
        id: String(r.id),
        polygons: polygonsFromGeoJson(JSON.parse(String(r.geo))),
        pool: parsePool(String(r.pool)),
      }));
    const exclusions = nk
      .sqlQuery(
        `SELECT ST_AsGeoJSON(area)::text AS geo FROM game.exclusion_zones
         WHERE season_id = $1 AND blocks_spawns AND ST_DWithin(area, ${point}, $4)`,
        [seasonId, center.lng, center.lat, reach],
      )
      .map((r) => ({ polygons: polygonsFromGeoJson(JSON.parse(String(r.geo))) }));
    const events = nk
      .sqlQuery(
        `SELECT e.id::text AS id, ST_AsGeoJSON(e.area)::text AS geo, e.spawn_pool::text AS pool,
                e.spawn_bonus
         FROM game.events e WHERE e.season_id = $1 AND e.spawn_bonus > 0 AND game.event_live(e)
           AND ST_DWithin(e.area, ${point}, $4)
         ORDER BY e.id`,
        [seasonId, center.lng, center.lat, reach],
      )
      .map((r) => ({
        id: String(r.id),
        polygons: polygonsFromGeoJson(JSON.parse(String(r.geo))),
        pool: parsePool(String(r.pool)),
        bonus: Number(r.spawn_bonus),
      }));
    const hour = Number(
      nk.sqlQuery(`SELECT extract(hour FROM now() AT TIME ZONE 'America/Chicago')::int AS h`)[0]?.h,
    );
    return {
      seasonId,
      defaultPool,
      habitats,
      exclusions,
      events,
      timeOfDay: timeOfDayForHour(hour),
      perCellMin: settings.spawnsPerCellMin,
      perCellMax: settings.spawnsPerCellMax,
    };
  });
}

function isRank(v: unknown): v is MonsterRank {
  return typeof v === 'string' && (MONSTER_RANKS as readonly string[]).includes(v);
}

/** Monster definitions by id, with their loot tables. Malformed content is skipped. */
export function loadMonsters(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  ids: string[],
): Record<string, MonsterRow> {
  if (ids.length === 0) return {};
  const rows = withDb(logger, 'load monsters', () =>
    nk.sqlQuery(
      `SELECT m.id::text AS id, m.name, m.rank, m.level, m.stats::text AS stats,
              m.abilities::text AS abilities, m.xp, m.currency_min, m.currency_max,
              m.allows_flee, t.rolls, t.entries::text AS entries
       FROM game.monster_defs m LEFT JOIN game.loot_tables t ON t.id = m.loot_table_id
       WHERE m.id = ANY(string_to_array($1, ',')::uuid[])`,
      [ids.join(',')],
    ),
  );
  const out: Record<string, MonsterRow> = {};
  for (const r of rows) {
    try {
      const loot: LootTable | null =
        r.entries === null
          ? null
          : {
              rolls: Number(r.rolls),
              entries: JSON.parse(String(r.entries)) as LootTable['entries'],
            };
      out[String(r.id)] = {
        id: String(r.id),
        name: String(r.name),
        rank: isRank(r.rank) ? r.rank : 'normal',
        level: Number(r.level),
        stats: parseStats(JSON.parse(String(r.stats))),
        abilities: parseAbilities(JSON.parse(String(r.abilities))),
        xp: Number(r.xp),
        currencyMin: Number(r.currency_min),
        currencyMax: Number(r.currency_max),
        allowsFlee: r.allows_flee === true,
        loot,
      };
    } catch (err) {
      logger.warn('skipping malformed monster %s: %v', String(r.id), err);
    }
  }
  return out;
}

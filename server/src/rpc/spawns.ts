import { spawnsNear, timeBucket } from '../core/spawns';
import { iso } from './admin';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { loadMonsters, loadSettings, loadSpawnWorld, requireFreshLocation } from './world';

export interface SpawnView {
  spawnId: string;
  name: string;
  level: number;
  rank: string;
  artRef: string | null;
  lat: number;
  lng: number;
  distanceM: number;
  inRange: boolean;
}

export interface LairView {
  lairId: string;
  name: string;
  monsterName: string;
  level: number;
  rank: string;
  lat: number;
  lng: number;
  distanceM: number;
  inRange: boolean;
  availableAt: string | null;
}

/**
 * Monsters and lairs near the player's verified location. Only what is within the
 * visible radius is returned, so the spawn map can't be scraped.
 */
export function rpcSpawnsNearby(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);
  const radius = settings.spawnVisibleMeters;

  const world = loadSpawnWorld(nk, logger, seasonId, settings, here, radius);
  const bucket = timeBucket(Date.now(), settings.spawnBucketMinutes);
  const all = spawnsNear(world, here, radius, bucket);

  const beaten = new Set(
    withDb(logger, 'spawn defeats', () =>
      nk.sqlQuery(
        `SELECT spawn_id FROM game.spawn_defeats
         WHERE user_id = $1 AND spawn_id LIKE $2`,
        [userId, `${bucket}.%`],
      ),
    ).map((r) => String(r.spawn_id)),
  );
  const fresh = all.filter((s) => !beaten.has(s.spawnId));
  const monsters = loadMonsters(nk, logger, [...new Set(fresh.map((s) => s.monsterId))]);

  const spawns: SpawnView[] = fresh.flatMap((s) => {
    const m = monsters[s.monsterId];
    if (!m) return [];
    return [
      {
        spawnId: s.spawnId,
        name: m.name,
        level: m.level,
        rank: m.rank,
        artRef: null,
        lat: s.lat,
        lng: s.lng,
        distanceM: s.distanceM,
        inRange: s.distanceM <= settings.engageMeters,
      },
    ];
  });

  const lairs: LairView[] = withDb(logger, 'lairs nearby', () =>
    nk.sqlQuery(
      `SELECT l.id::text AS id, l.name, m.name AS monster_name, m.level, m.rank,
              ST_Y(l.point::geometry) AS lat, ST_X(l.point::geometry) AS lng,
              ST_Distance(l.point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography)::float8 AS d,
              to_char(((SELECT max(defeated_at) FROM game.lair_defeats x
                        WHERE x.lair_id = l.id AND x.user_id = $2)
                       + make_interval(mins => l.respawn_minutes)) AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS available_at,
              COALESCE((SELECT max(defeated_at) FROM game.lair_defeats x
                        WHERE x.lair_id = l.id AND x.user_id = $2)
                       + make_interval(mins => l.respawn_minutes) > now(), false) AS resting
       FROM game.lairs l JOIN game.monster_defs m ON m.id = l.monster_id
       WHERE l.season_id = $1
         AND ST_DWithin(l.point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5)
       ORDER BY d`,
      [seasonId, userId, here.lng, here.lat, radius],
    ),
  ).map((r) => ({
    lairId: String(r.id),
    name: String(r.name),
    monsterName: String(r.monster_name),
    level: Number(r.level),
    rank: String(r.rank),
    lat: Number(r.lat),
    lng: Number(r.lng),
    distanceM: Math.round(Number(r.d)),
    inRange: Number(r.d) <= settings.engageMeters,
    availableAt: r.resting === true ? String(r.available_at) : null,
  }));

  // Only events the player is standing in: upcoming ones are never announced here.
  const events = withDb(logger, 'events here', () =>
    nk.sqlQuery(
      `SELECT e.name, ${iso('e.ends_at')} AS ends_at FROM game.events e
       WHERE e.season_id = $1 AND game.event_live(e)
         AND ST_Intersects(e.area, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)
       ORDER BY e.ends_at`,
      [seasonId, here.lng, here.lat],
    ),
  ).map((r) => ({ name: String(r.name), endsAt: String(r.ends_at) }));

  return JSON.stringify({ spawns, lairs, events, engageMeters: settings.engageMeters });
}

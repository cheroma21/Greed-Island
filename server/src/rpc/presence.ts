import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import {
  BLE_SERVICE_UUID,
  HEAT_CELL_DEGREES,
  HEAT_MIN_PLAYERS,
  TOKEN_ROTATE_SECONDS,
  TOKEN_TTL_SECONDS,
  bleToken,
  parseReport,
  parseSightings,
  proofProblem,
  type ProofFacts,
} from '../core/proximity';
import type { SeasonSettings } from '../core/settings';
import { parseUuid } from '../core/cards';
import { audit, iso, requireAdmin } from './admin';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { loadSettings } from './world';

/** Friends see each other's positions this long after the last verified update. */
const FRIEND_POSITION_MAX_AGE = '15 minutes';
/** The nearby list shows players seen over Bluetooth this recently. */
const NEARBY_SECONDS = 120;
const HEAT_RADIUS_M = 5000;
const REPORTS_PER_DAY = 20;

export function isGhost(nk: nkruntime.Nakama, userId: string): boolean {
  const r = nk.sqlQuery('SELECT ghost FROM game.accounts WHERE user_id = $1', [userId])[0];
  return r?.ghost === true;
}

/** True when either player has blocked the other (Nakama friend state 3). */
export function blockedEither(nk: nkruntime.Nakama, a: string, b: string): boolean {
  return (
    nk.sqlQuery(
      `SELECT 1 FROM public.user_edge
       WHERE state = 3 AND ((source_id = $1 AND destination_id = $2)
                         OR (source_id = $2 AND destination_id = $1))
       LIMIT 1`,
      [a, b],
    ).length > 0
  );
}

function proofFacts(nk: nkruntime.Nakama, a: string, b: string): ProofFacts {
  const r = nk.sqlQuery(
    `SELECT
       (SELECT extract(epoch FROM seen_at) * 1000 FROM game.sightings
        WHERE observer = $1 AND observed = $2)::float8 AS a_saw_b,
       (SELECT extract(epoch FROM seen_at) * 1000 FROM game.sightings
        WHERE observer = $2 AND observed = $1)::float8 AS b_saw_a,
       extract(epoch FROM now() - la.last_ts)::float8 AS a_age,
       extract(epoch FROM now() - lb.last_ts)::float8 AS b_age,
       ST_Distance(la.last_point, lb.last_point)::float8 AS dist,
       COALESCE(la.speed_locked_until > now(), false) AS a_locked,
       COALESCE(lb.speed_locked_until > now(), false) AS b_locked
     FROM (SELECT 1) one
     LEFT JOIN game.location_state la ON la.user_id = $1
     LEFT JOIN game.location_state lb ON lb.user_id = $2`,
    [a, b],
  )[0];
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return {
    aSawB: num(r?.a_saw_b),
    bSawA: num(r?.b_saw_a),
    aLocationAge: num(r?.a_age),
    bLocationAge: num(r?.b_age),
    gpsDistanceM: num(r?.dist),
    aSpeedLocked: r?.a_locked === true,
    bSpeedLocked: r?.b_locked === true,
  };
}

/** Why two players aren't proven to be together, or null when they are. */
export function togetherProblem(
  nk: nkruntime.Nakama,
  a: string,
  b: string,
  settings: SeasonSettings,
): string | null {
  if (a === b) return 'that\u2019s you';
  if (blockedEither(nk, a, b)) return 'that player isn\u2019t available';
  return proofProblem(proofFacts(nk, a, b), settings, Date.now());
}

/** Throws unless the two players are proven to be together in person. */
export function requireTogether(
  nk: nkruntime.Nakama,
  a: string,
  b: string,
  settings: SeasonSettings,
): void {
  const problem = togetherProblem(nk, a, b, settings);
  if (problem) throw rpcError(Codes.FAILED_PRECONDITION, problem);
}

/**
 * The token this device should advertise over Bluetooth. Reuses the current one until
 * it is due to rotate. In ghost mode there is no token: the device stays silent.
 */
export function rpcProximityToken(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const out = withDb(logger, 'proximity token', () => {
    if (isGhost(nk, userId)) return { token: null, expiresAt: null };
    const current = nk.sqlQuery(
      `SELECT token, ${iso('expires_at')} AS expires_at FROM game.ble_tokens
       WHERE user_id = $1 AND issued_at > now() - make_interval(secs => $2)
       ORDER BY issued_at DESC LIMIT 1`,
      [userId, TOKEN_ROTATE_SECONDS],
    )[0];
    if (current) return { token: String(current.token), expiresAt: String(current.expires_at) };
    nk.sqlExec(`DELETE FROM game.ble_tokens WHERE expires_at < now() - interval '1 hour'`);
    for (let i = 0; i < 5; i += 1) {
      const token = bleToken(new Uint8Array(nk.secureRandomBytes(8)));
      const r = nk.sqlQuery(
        `INSERT INTO game.ble_tokens (token, user_id, expires_at)
         VALUES ($1, $2, now() + make_interval(secs => $3))
         ON CONFLICT (token) DO NOTHING
         RETURNING ${iso('expires_at')} AS expires_at`,
        [token, userId, TOKEN_TTL_SECONDS],
      )[0];
      if (r) return { token, expiresAt: String(r.expires_at) };
    }
    throw rpcError(Codes.UNAVAILABLE, 'try again');
  });
  return JSON.stringify({
    ...out,
    serviceUuid: BLE_SERVICE_UUID,
    rotateAfterSeconds: TOKEN_ROTATE_SECONDS,
  });
}

interface NearbyPlayer {
  userId: string;
  username: string;
  level: number;
  friend: boolean;
  /** Proven together right now (both phones saw each other, GPS within range). */
  together: boolean;
  reason: string | null;
}

function nearbyPlayers(
  nk: nkruntime.Nakama,
  userId: string,
  seasonId: string,
  settings: SeasonSettings,
): NearbyPlayer[] {
  const rows = nk.sqlQuery(
    `WITH seen AS (
       SELECT observed AS other FROM game.sightings
       WHERE observer = $1 AND seen_at > now() - make_interval(secs => $3)
       UNION
       SELECT observer FROM game.sightings
       WHERE observed = $1 AND seen_at > now() - make_interval(secs => $3)
     )
     SELECT u.id::text AS id, u.username, COALESCE(p.level, 1) AS level,
            EXISTS (SELECT 1 FROM public.user_edge e
                    WHERE e.source_id = $1 AND e.destination_id = u.id AND e.state = 0) AS friend
     FROM seen
     JOIN public.users u ON u.id = seen.other
     JOIN game.accounts a ON a.user_id = u.id
     LEFT JOIN game.players p ON p.user_id = u.id AND p.season_id = $2
     WHERE NOT a.ghost
       AND NOT EXISTS (SELECT 1 FROM public.user_edge b WHERE b.state = 3
                       AND ((b.source_id = $1 AND b.destination_id = u.id)
                         OR (b.source_id = u.id AND b.destination_id = $1)))
     ORDER BY u.username
     LIMIT 30`,
    [userId, seasonId, NEARBY_SECONDS],
  );
  return rows.map((r) => {
    const other = String(r.id);
    const reason = proofProblem(proofFacts(nk, userId, other), settings, Date.now());
    return {
      userId: other,
      username: String(r.username),
      level: Number(r.level),
      friend: r.friend === true,
      together: reason === null,
      reason,
    };
  });
}

/**
 * Tokens this device saw over Bluetooth (attested). Body:
 * `{ sightings: [{ token, seenAt, rssi?, distanceM? }] }`. Returns the nearby list.
 */
export function rpcProximityReport(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const sightings = parseSightings(body.sightings, Date.now());
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const nearby = withDb(logger, 'proximity report', () => {
    for (const s of sightings) {
      // A token counts only for the player it was issued to, while it was valid.
      nk.sqlExec(
        `INSERT INTO game.sightings (observer, observed, seen_at, rssi, distance_m)
         SELECT $1, t.user_id, to_timestamp($3::float8 / 1000), $4, $5
         FROM game.ble_tokens t
         WHERE t.token = $2 AND t.user_id <> $1
           AND to_timestamp($3::float8 / 1000) BETWEEN t.issued_at - interval '5 seconds' AND t.expires_at
         ON CONFLICT (observer, observed) DO UPDATE
         SET seen_at = GREATEST(game.sightings.seen_at, EXCLUDED.seen_at),
             rssi = EXCLUDED.rssi, distance_m = EXCLUDED.distance_m`,
        [userId, s.token, s.seenAt, s.rssi, s.distanceM],
      );
    }
    return nearbyPlayers(nk, userId, seasonId, settings);
  });
  return JSON.stringify({ nearby });
}

/** Players nearby over Bluetooth: username and level only, never a position. */
export function rpcNearby(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  return JSON.stringify({
    nearby: withDb(logger, 'nearby', () => nearbyPlayers(nk, userId, seasonId, settings)),
  });
}

/** Turns ghost mode on or off. Body: `{ ghost: boolean }`. */
export function rpcGhostSet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const ghost = parseObjectPayload(payload).ghost;
  if (typeof ghost !== 'boolean')
    throw rpcError(Codes.INVALID_ARGUMENT, 'ghost must be true or false');
  withDb(logger, 'ghost', () => {
    nk.sqlExec('UPDATE game.accounts SET ghost = $2 WHERE user_id = $1', [userId, ghost]);
    // Going dark: the current token stops resolving to this player at once.
    if (ghost) nk.sqlExec('DELETE FROM game.ble_tokens WHERE user_id = $1', [userId]);
  });
  return JSON.stringify({ ghost });
}

/** Where friends and party members are (exact positions), unless they are in ghost mode. */
export function rpcFriendsPositions(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const friends = withDb(logger, 'friends positions', () =>
    nk
      .sqlQuery(
        `WITH mates AS (
           SELECT destination_id AS id FROM public.user_edge WHERE source_id = $1 AND state = 0
           UNION
           SELECT m2.user_id FROM game.party_members m1
           JOIN game.party_members m2 ON m2.party_id = m1.party_id AND m2.user_id <> $1
           WHERE m1.user_id = $1
         )
         SELECT u.id::text AS id, u.username,
                ST_Y(ls.last_point::geometry) AS lat, ST_X(ls.last_point::geometry) AS lng,
                ${iso('ls.last_ts')} AS ts
         FROM mates
         JOIN public.users u ON u.id = mates.id
         JOIN game.accounts a ON a.user_id = u.id
         JOIN game.location_state ls ON ls.user_id = u.id
         WHERE NOT a.ghost
           AND ls.last_ts > now() - interval '${FRIEND_POSITION_MAX_AGE}'
           AND NOT EXISTS (SELECT 1 FROM public.user_edge b WHERE b.state = 3
                           AND ((b.source_id = $1 AND b.destination_id = u.id)
                             OR (b.source_id = u.id AND b.destination_id = $1)))
         ORDER BY u.username`,
        [userId],
      )
      .map((r) => ({
        userId: String(r.id),
        username: String(r.username),
        lat: Number(r.lat),
        lng: Number(r.lng),
        updatedAt: String(r.ts),
      })),
  );
  return JSON.stringify({ friends });
}

/** Activity over the last hour in ~500 m cells near the player. Thin cells are hidden. */
export function rpcHeatZones(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const zones = withDb(logger, 'heat zones', () => {
    const here = nk.sqlQuery('SELECT last_point FROM game.location_state WHERE user_id = $1', [
      userId,
    ])[0];
    if (!here) return [];
    return nk
      .sqlQuery(
        `SELECT round(ST_Y(s.point::geometry) / $2) * $2 AS lat,
                round(ST_X(s.point::geometry) / $2) * $2 AS lng,
                count(DISTINCT s.user_id) AS players
         FROM game.location_samples s
         JOIN game.accounts a ON a.user_id = s.user_id
         WHERE s.received_at > now() - interval '1 hour' AND s.ts > now() - interval '1 hour'
           AND NOT s.simulated AND NOT a.ghost
           AND ST_DWithin(s.point, (SELECT last_point FROM game.location_state WHERE user_id = $1), $3)
         GROUP BY 1, 2
         HAVING count(DISTINCT s.user_id) >= $4`,
        [userId, HEAT_CELL_DEGREES, HEAT_RADIUS_M, HEAT_MIN_PLAYERS],
      )
      .map((r) => {
        const n = Number(r.players);
        return {
          lat: Number(r.lat),
          lng: Number(r.lng),
          // A level, not a head count.
          level: n >= 15 ? 'high' : n >= 6 ? 'medium' : 'low',
        };
      });
  });
  return JSON.stringify({ cellDegrees: HEAT_CELL_DEGREES, zones });
}

/** Reports a player. Body: `{ userId, reason, note? }`. */
export function rpcReportPlayer(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const input = parseObjectPayload(payload);
  const target = parseUuid(input.userId, 'userId');
  if (target === userId) throw rpcError(Codes.INVALID_ARGUMENT, 'you can\u2019t report yourself');
  const { reason, note } = parseReport(input);
  const id = withDb(logger, 'report', () => {
    if (!nk.sqlQuery('SELECT 1 FROM game.accounts WHERE user_id = $1', [target]).length) {
      throw rpcError(Codes.NOT_FOUND, 'player not found');
    }
    const today = nk.sqlQuery(
      `SELECT count(*) AS n FROM game.reports
       WHERE reporter = $1 AND created_at > now() - interval '1 day'`,
      [userId],
    )[0];
    if (Number(today?.n ?? 0) >= REPORTS_PER_DAY) {
      throw rpcError(Codes.RESOURCE_EXHAUSTED, 'too many reports today');
    }
    return String(
      nk.sqlQuery(
        `INSERT INTO game.reports (reporter, target, reason, note) VALUES ($1, $2, $3, $4)
         RETURNING id::text AS id`,
        [userId, target, reason, note],
      )[0]?.id,
    );
  });
  logger.info('report %s: %s reported %s (%s)', id, userId, target, reason);
  return JSON.stringify({ reported: true });
}

/** The review queue. Body: `{ status?: 'open' | 'resolved' }`. */
export function rpcAdminReportList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const status = parseObjectPayload(payload).status ?? 'open';
  if (status !== 'open' && status !== 'resolved') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'status must be open or resolved');
  }
  const reports = withDb(logger, 'report list', () =>
    nk
      .sqlQuery(
        `SELECT r.id::text AS id, r.reason, r.note, r.status, r.resolution,
                r.reporter::text AS reporter, ur.username AS reporter_name,
                r.target::text AS target, ut.username AS target_name,
                (SELECT count(*) FROM game.reports x WHERE x.target = r.target) AS target_reports,
                ${iso('r.created_at')} AS created_at, ${iso('r.resolved_at')} AS resolved_at
         FROM game.reports r
         JOIN public.users ur ON ur.id = r.reporter
         JOIN public.users ut ON ut.id = r.target
         WHERE r.status = $1
         ORDER BY r.created_at DESC LIMIT 200`,
        [status],
      )
      .map((r) => ({
        id: String(r.id),
        reason: String(r.reason),
        note: String(r.note),
        status: String(r.status),
        resolution: r.resolution === null ? null : String(r.resolution),
        reporter: { userId: String(r.reporter), username: String(r.reporter_name) },
        target: { userId: String(r.target), username: String(r.target_name) },
        targetReports: Number(r.target_reports),
        createdAt: String(r.created_at),
        resolvedAt: r.resolved_at === null ? null : String(r.resolved_at),
      })),
  );
  return JSON.stringify({ reports });
}

/** Closes a report. Body: `{ id, resolution }`. */
export function rpcAdminReportResolve(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const id = input.id;
  if (typeof id !== 'string' || !/^\d+$/.test(id)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'id must be a report id');
  }
  const resolution = input.resolution;
  if (typeof resolution !== 'string' || resolution.trim() === '' || resolution.length > 500) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'resolution must be text up to 500 characters');
  }
  withDb(logger, 'report resolve', () => {
    const res = nk.sqlExec(
      `UPDATE game.reports SET status = 'resolved', resolution = $2, resolved_by = $3,
              resolved_at = now()
       WHERE id = $1::bigint AND status = 'open'`,
      [id, resolution.trim(), actor],
    );
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'no open report with that id');
    audit(nk, actor, 'report.resolve', id, { resolution: resolution.trim() });
  });
  return JSON.stringify({ resolved: id });
}

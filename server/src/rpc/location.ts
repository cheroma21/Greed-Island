import { Codes, rpcError } from '../core/errors';
import {
  analyzeSamples,
  isSpeedLocked,
  parseSamples,
  SampleError,
  type LocationSample,
  type MovementState,
} from '../core/location';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';

function loadState(nk: nkruntime.Nakama, userId: string): MovementState {
  const rows = nk.sqlQuery(
    `SELECT ST_Y(last_point::geometry) AS lat, ST_X(last_point::geometry) AS lng,
            last_accuracy, (extract(epoch FROM last_ts) * 1000)::bigint AS last_ts,
            (extract(epoch FROM speed_locked_until) * 1000)::bigint AS locked_until
     FROM game.location_state WHERE user_id = $1`,
    [userId],
  );
  const row = rows[0];
  if (!row) return { last: null, speedLockedUntil: 0 };
  return {
    last: {
      lat: Number(row.lat),
      lng: Number(row.lng),
      accuracy: Number(row.last_accuracy),
      ts: Number(row.last_ts),
      speed: null,
      simulated: false,
      accessory: false,
    },
    speedLockedUntil: row.locked_until === null ? 0 : Number(row.locked_until),
  };
}

function insertSamples(nk: nkruntime.Nakama, userId: string, samples: LocationSample[]): void {
  if (samples.length === 0) return;
  const values: string[] = [];
  const params: unknown[] = [userId];
  for (const s of samples) {
    const i = params.length;
    values.push(
      `($1, to_timestamp($${i + 1}::double precision / 1000), ` +
        `ST_SetSRID(ST_MakePoint($${i + 2}, $${i + 3}), 4326)::geography, ` +
        `$${i + 4}, $${i + 5}, $${i + 6}, $${i + 7})`,
    );
    params.push(s.ts, s.lng, s.lat, s.accuracy, s.speed, s.simulated, s.accessory);
  }
  nk.sqlExec(
    `INSERT INTO game.location_samples
       (user_id, ts, point, accuracy, reported_speed, simulated, accessory)
     VALUES ${values.join(', ')}
     ON CONFLICT (user_id, ts) DO NOTHING`,
    params,
  );
}

/**
 * Receives a batch of location samples (attested envelope).
 * Body: `{ ts, nonce, samples: [{ lat, lng, accuracy, ts, speed?, simulated?, accessory? }] }`.
 * Returns only what the client needs: whether gameplay is speed-locked.
 * Anti-cheat signals are recorded server-side and never echoed back.
 */
export function rpcLocationReport(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const now = Date.now();

  let samples: LocationSample[];
  try {
    samples = parseSamples(body.samples, now);
  } catch (err) {
    if (err instanceof SampleError) throw rpcError(Codes.INVALID_ARGUMENT, err.message);
    throw err;
  }

  const analysis = analyzeSamples(loadState(nk, userId), samples);
  insertSamples(nk, userId, analysis.accepted);

  const last = analysis.state.last;
  if (last && analysis.accepted.length > 0) {
    nk.sqlExec(
      `INSERT INTO game.location_state
         (user_id, last_point, last_accuracy, last_ts, speed_locked_until, updated_at)
       VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4,
               to_timestamp($5::double precision / 1000),
               to_timestamp(NULLIF($6::bigint, 0)::double precision / 1000), now())
       ON CONFLICT (user_id) DO UPDATE SET
         last_point = EXCLUDED.last_point, last_accuracy = EXCLUDED.last_accuracy,
         last_ts = EXCLUDED.last_ts, speed_locked_until = EXCLUDED.speed_locked_until,
         updated_at = now()`,
      [userId, last.lng, last.lat, last.accuracy, last.ts, analysis.state.speedLockedUntil],
    );
  }

  for (const s of analysis.signals) {
    nk.sqlExec(
      `INSERT INTO game.anticheat_signals (user_id, kind, severity, observed_at, details)
       VALUES ($1, $2, $3, to_timestamp($4::double precision / 1000), $5::jsonb)`,
      [userId, s.kind, s.severity, s.ts, JSON.stringify(s.details)],
    );
  }
  if (analysis.signals.some((s) => s.severity === 'high')) {
    logger.warn('location_report: high-severity signal for user %s', userId);
  }

  const locked = isSpeedLocked(analysis.state, now);
  return JSON.stringify({
    accepted: analysis.accepted.length,
    speedLocked: locked,
    speedLockedUntil: locked ? new Date(analysis.state.speedLockedUntil).toISOString() : null,
  });
}

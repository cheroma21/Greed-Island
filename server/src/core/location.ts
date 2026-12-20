import { distanceMeters, inBox, PLAY_AREA, type LatLng } from './geo';

export interface LocationSample extends LatLng {
  /** Horizontal accuracy radius in meters, as reported by CoreLocation. */
  accuracy: number;
  /** Client timestamp, ms since epoch. */
  ts: number;
  /** CoreLocation speed in m/s, or null when unknown (negative on device). */
  speed: number | null;
  /** CLLocationSourceInformation.isSimulatedBySoftware */
  simulated: boolean;
  /** CLLocationSourceInformation.isProducedByAccessory */
  accessory: boolean;
}

export const LOCATION_RULES = {
  maxSamplesPerReport: 60,
  maxAccuracyM: 1000,
  maxFutureSkewMs: 30 * 1000,
  maxAgeMs: 10 * 60 * 1000,
  /** 15 mph. Above this, gameplay locks (no playing while driving). */
  speedLockMps: 6.7,
  /** The lock holds this long after the last fast sample. */
  speedLockHoldMs: 60 * 1000,
  /** ~155 mph: faster than any ground travel in town. */
  impossibleSpeedMps: 70,
  /** Ignore speed from segments shorter than this (GPS jitter). */
  minSegmentMs: 2000,
  /** On segments shorter than minSegmentMs, a credible jump this large is still a teleport. */
  shortSegmentJumpM: 500,
} as const;

export type SignalKind =
  | 'simulated_location'
  | 'external_accessory'
  | 'impossible_travel'
  | 'suspicious_accuracy'
  | 'outside_play_area';

export interface Signal {
  kind: SignalKind;
  severity: 'low' | 'medium' | 'high';
  ts: number;
  details: Record<string, number | string | boolean>;
}

export class SampleError extends Error {}

function num(raw: Record<string, unknown>, key: string): number {
  const v = raw[key];
  if (typeof v !== 'number' || !Number.isFinite(v))
    throw new SampleError(`${key} must be a number`);
  return v;
}

/** Validates and normalizes one raw sample from the client. */
export function parseSample(raw: unknown, nowMs: number): LocationSample {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SampleError('sample must be an object');
  }
  const r = raw as Record<string, unknown>;
  const lat = num(r, 'lat');
  const lng = num(r, 'lng');
  const accuracy = num(r, 'accuracy');
  const ts = num(r, 'ts');
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180)
    throw new SampleError('coordinates out of range');
  if (accuracy < 0 || accuracy > LOCATION_RULES.maxAccuracyM)
    throw new SampleError('accuracy out of range');
  if (ts > nowMs + LOCATION_RULES.maxFutureSkewMs)
    throw new SampleError('sample is from the future');
  if (ts < nowMs - LOCATION_RULES.maxAgeMs) throw new SampleError('sample is too old');
  const speedRaw = r.speed;
  const speed =
    typeof speedRaw === 'number' && Number.isFinite(speedRaw) && speedRaw >= 0 ? speedRaw : null;
  return {
    lat,
    lng,
    accuracy,
    ts,
    speed,
    simulated: r.simulated === true,
    accessory: r.accessory === true,
  };
}

export function parseSamples(raw: unknown, nowMs: number): LocationSample[] {
  if (!Array.isArray(raw) || raw.length === 0)
    throw new SampleError('samples must be a non-empty array');
  if (raw.length > LOCATION_RULES.maxSamplesPerReport) throw new SampleError('too many samples');
  const samples = raw.map((s) => parseSample(s, nowMs)).sort((a, b) => a.ts - b.ts);
  for (let i = 1; i < samples.length; i++) {
    if ((samples[i] as LocationSample).ts === (samples[i - 1] as LocationSample).ts) {
      throw new SampleError('duplicate sample timestamps');
    }
  }
  return samples;
}

export interface MovementState {
  last: LocationSample | null;
  /** ms since epoch until which gameplay stays locked, or 0. */
  speedLockedUntil: number;
}

export interface Analysis {
  state: MovementState;
  /** Samples newer than the stored last sample, in time order. */
  accepted: LocationSample[];
  signals: Signal[];
  /** Highest believable speed seen in this batch, m/s. */
  maxSpeedMps: number;
}

/**
 * Folds a batch of samples into the player's movement state: computes speed per
 * segment, applies the speed lock, and raises anti-cheat signals. Pure; persistence
 * happens in the RPC.
 */
export function analyzeSamples(prev: MovementState, samples: LocationSample[]): Analysis {
  const signals: Signal[] = [];
  let last = prev.last;
  let speedLockedUntil = prev.speedLockedUntil;
  let maxSpeedMps = 0;
  const accepted: LocationSample[] = [];

  for (const s of samples) {
    if (last && s.ts <= last.ts) continue; // already processed or out of order
    accepted.push(s);

    if (s.simulated)
      signals.push({ kind: 'simulated_location', severity: 'high', ts: s.ts, details: {} });
    if (s.accessory)
      signals.push({ kind: 'external_accessory', severity: 'low', ts: s.ts, details: {} });
    if (s.accuracy === 0)
      signals.push({ kind: 'suspicious_accuracy', severity: 'medium', ts: s.ts, details: {} });
    if (!inBox(s, PLAY_AREA)) {
      signals.push({ kind: 'outside_play_area', severity: 'low', ts: s.ts, details: {} });
    }

    let speed = s.speed ?? 0;
    if (last) {
      const dtMs = s.ts - last.ts;
      const dist = distanceMeters(last, s);
      // Discount distance that GPS error alone could explain.
      const credible = Math.max(0, dist - s.accuracy - last.accuracy);
      const shortJump =
        dtMs < LOCATION_RULES.minSegmentMs && credible > LOCATION_RULES.shortSegmentJumpM;
      if (dtMs >= LOCATION_RULES.minSegmentMs || shortJump) {
        const implied = credible / (Math.max(dtMs, 1) / 1000);
        if (shortJump || implied > LOCATION_RULES.impossibleSpeedMps) {
          signals.push({
            kind: 'impossible_travel',
            severity: 'high',
            ts: s.ts,
            details: {
              meters: Math.round(dist),
              seconds: Math.round(dtMs / 1000),
              mps: Math.round(implied),
            },
          });
        } else {
          speed = Math.max(speed, implied);
        }
      }
    }
    if (speed <= LOCATION_RULES.impossibleSpeedMps) maxSpeedMps = Math.max(maxSpeedMps, speed);
    if (speed > LOCATION_RULES.speedLockMps) {
      speedLockedUntil = Math.max(speedLockedUntil, s.ts + LOCATION_RULES.speedLockHoldMs);
    }
    last = s;
  }

  return { state: { last, speedLockedUntil }, accepted, signals, maxSpeedMps };
}

export function isSpeedLocked(state: MovementState, nowMs: number): boolean {
  return state.speedLockedUntil > nowMs;
}

// Proximity proofs (ARCHITECTURE §7.2). Devices advertise short-lived tokens over
// Bluetooth and report the tokens they see. Two players are "together" only when each
// device saw the other recently AND their verified GPS positions are close.
import { Codes, rpcError } from './errors';

/** The Bluetooth service every Greed Island device advertises. Not a secret. */
export const BLE_SERVICE_UUID = '6A1C0001-6E1E-4F8B-9B7A-2C0D3E4F5A6B';
/** A token is good for this long; devices fetch a new one about every 60 s. */
export const TOKEN_TTL_SECONDS = 90;
export const TOKEN_ROTATE_SECONDS = 60;
/** Sightings older than this, or timestamped in the future, are dropped. */
export const SIGHTING_MAX_AGE_MS = 90_000;
export const MAX_SIGHTINGS = 50;

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** An 8-character token from random bytes (fits a BLE local name). */
export function bleToken(bytes: ArrayLike<number>): string {
  if (bytes.length < 8) throw new Error('bleToken needs 8 random bytes');
  let out = '';
  for (let i = 0; i < 8; i += 1) out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length];
  return out;
}

export interface Sighting {
  token: string;
  /** Epoch ms when the device saw the token. */
  seenAt: number;
  rssi: number | null;
  /** UWB distance, when the devices support it. */
  distanceM: number | null;
}

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);

/** Validates a device's report. Stale or future sightings are dropped, not errors. */
export function parseSightings(raw: unknown, now: number): Sighting[] {
  if (!Array.isArray(raw)) throw bad('sightings must be a list');
  if (raw.length > MAX_SIGHTINGS) throw bad(`at most ${MAX_SIGHTINGS} sightings per report`);
  const latest = new Map<string, Sighting>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw bad('each sighting must be an object');
    const o = item as Record<string, unknown>;
    if (typeof o.token !== 'string' || !/^[0-9a-z]{8}$/.test(o.token)) throw bad('bad token');
    const seenAt =
      typeof o.seenAt === 'number'
        ? o.seenAt
        : typeof o.seenAt === 'string'
          ? Date.parse(o.seenAt)
          : NaN;
    if (!Number.isFinite(seenAt)) throw bad('seenAt must be a time');
    let rssi: number | null = null;
    if (o.rssi !== undefined && o.rssi !== null) {
      if (typeof o.rssi !== 'number' || !Number.isInteger(o.rssi) || o.rssi < -127 || o.rssi > 20)
        throw bad('rssi must be a whole number of dBm');
      rssi = o.rssi;
    }
    let distanceM: number | null = null;
    if (o.distanceM !== undefined && o.distanceM !== null) {
      if (typeof o.distanceM !== 'number' || !(o.distanceM >= 0 && o.distanceM <= 100))
        throw bad('distanceM must be between 0 and 100');
      distanceM = o.distanceM;
    }
    if (seenAt > now + 5_000 || seenAt < now - SIGHTING_MAX_AGE_MS) continue;
    const prev = latest.get(o.token);
    if (!prev || prev.seenAt < seenAt)
      latest.set(o.token, { token: o.token, seenAt, rssi, distanceM });
  }
  return [...latest.values()];
}

export interface ProofFacts {
  /** When A last saw B, and B last saw A (epoch ms), if ever. */
  aSawB: number | null;
  bSawA: number | null;
  /** Ages of each player's verified location, in seconds. */
  aLocationAge: number | null;
  bLocationAge: number | null;
  /** Distance between the two verified locations, in meters. */
  gpsDistanceM: number | null;
  aSpeedLocked: boolean;
  bSpeedLocked: boolean;
}

export interface ProofSettings {
  proximityMeters: number;
  proofMaxAgeSeconds: number;
  locationMaxAgeSeconds: number;
}

/** Why two players don't count as together, or null when they do. Worded for players. */
export function proofProblem(f: ProofFacts, s: ProofSettings, now: number): string | null {
  const maxAge = s.proofMaxAgeSeconds * 1000;
  const fresh = (t: number | null) => t !== null && now - t <= maxAge;
  if (!fresh(f.aSawB) || !fresh(f.bSawA)) {
    return 'your phones haven\u2019t found each other: keep both apps open, side by side';
  }
  if (f.aSpeedLocked || f.bSpeedLocked) return 'moving too fast to play';
  const located = (age: number | null) => age !== null && age <= s.locationMaxAgeSeconds;
  if (!located(f.aLocationAge) || !located(f.bLocationAge) || f.gpsDistanceM === null) {
    return 'a location is out of date: keep the map open';
  }
  if (f.gpsDistanceM > s.proximityMeters) return 'you need to be together in person';
  return null;
}

/** Heat-zone cell size in degrees (about 500 m north-south around Baton Rouge). */
export const HEAT_CELL_DEGREES = 0.005;
/** Cells with fewer distinct players are hidden so nobody can be singled out. */
export const HEAT_MIN_PLAYERS = 3;

export const REPORT_REASONS = [
  'harassment',
  'cheating',
  'unsafe',
  'inappropriate_name',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export function parseReport(raw: Record<string, unknown>): { reason: ReportReason; note: string } {
  const reason = raw.reason;
  if (typeof reason !== 'string' || !(REPORT_REASONS as readonly string[]).includes(reason)) {
    throw bad(`reason must be one of ${REPORT_REASONS.join(', ')}`);
  }
  const note = raw.note === undefined ? '' : raw.note;
  if (typeof note !== 'string' || note.length > 500)
    throw bad('note must be text up to 500 characters');
  return { reason: reason as ReportReason, note: note.trim() };
}

// Partner sites: validation, and the rotating staff code. The code is time-based like an
// authenticator app's, but computed only on the server, so staff devices hold no secret.
import { Codes, rpcError } from './errors';
import { inBox, PLAY_AREA } from './geo';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);

/** A new code every minute. */
export const CODE_PERIOD_SECONDS = 60;

export const PARTNER_KINDS = ['nonprofit', 'retail'] as const;
export type PartnerKind = (typeof PARTNER_KINDS)[number];

export interface PartnerInput {
  name: string;
  kind: PartnerKind;
  lat: number;
  lng: number;
  radiusM: number;
  slotMinutes: number;
  slotCapacity: number | null;
  active: boolean;
}

function int(v: unknown, field: string, lo: number, hi: number, d: number): number {
  const x = v === undefined ? d : v;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
    throw bad(`${field} must be an integer ${lo}-${hi}`);
  }
  return x;
}

export function parsePartnerInput(raw: Record<string, unknown>): PartnerInput {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (name.length < 1 || name.length > 80) throw bad('name must be 1-80 characters');
  const kind = raw.kind;
  if (kind !== 'nonprofit' && kind !== 'retail') throw bad('kind must be nonprofit or retail');
  const { lat, lng } = raw;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !inBox({ lat, lng }, PLAY_AREA)) {
    throw bad('lat/lng must be inside the play area');
  }
  if (raw.active !== undefined && typeof raw.active !== 'boolean') {
    throw bad('active must be true or false');
  }
  const cap = raw.slotCapacity ?? null;
  return {
    name,
    kind,
    lat,
    lng,
    radiusM: int(raw.radiusM, 'radiusM', 10, 500, 60),
    slotMinutes: int(raw.slotMinutes, 'slotMinutes', 5, 1440, 60),
    slotCapacity: cap === null ? null : int(cap, 'slotCapacity', 1, 1000, 1),
    active: raw.active !== false,
  };
}

export type Hmac = (input: string) => ArrayBuffer;

export function codeCounter(nowMs: number): number {
  return Math.floor(nowMs / 1000 / CODE_PERIOD_SECONDS);
}

/** Seconds until the current code changes. */
export function codeSecondsLeft(nowMs: number): number {
  return CODE_PERIOD_SECONDS - (Math.floor(nowMs / 1000) % CODE_PERIOD_SECONDS);
}

/** Six digits from an HMAC of the time step (RFC 4226 truncation, over SHA-256). */
export function staffCode(hmac: Hmac, counter: number): string {
  const bytes = new Uint8Array(hmac(`staff-code|${counter}`));
  const at = (bytes[bytes.length - 1] ?? 0) & 15;
  const n =
    (((bytes[at] ?? 0) & 127) << 24) |
    ((bytes[at + 1] ?? 0) << 16) |
    ((bytes[at + 2] ?? 0) << 8) |
    (bytes[at + 3] ?? 0);
  return ('000000' + String(n % 1_000_000)).slice(-6);
}

/** The code on screen now, or the one before it (typing it in takes a moment). */
export function staffCodeValid(hmac: Hmac, nowMs: number, typed: string): boolean {
  const digits = typed.replace(/\D/g, '');
  if (digits.length !== 6) return false;
  const c = codeCounter(nowMs);
  return digits === staffCode(hmac, c) || digits === staffCode(hmac, c - 1);
}

import { describe, expect, it } from 'vitest';
import { distanceMeters } from '../src/core/geo';
import {
  analyzeSamples,
  isSpeedLocked,
  LOCATION_RULES,
  parseSamples,
  type LocationSample,
} from '../src/core/location';

const now = 1_800_000_000_000;
// Downtown-ish Baton Rouge test point (public coordinates, no game meaning).
const BASE = { lat: 30.4515, lng: -91.1871 };

function sample(overrides: Partial<LocationSample> = {}): LocationSample {
  return {
    ...BASE,
    accuracy: 10,
    ts: now,
    speed: null,
    simulated: false,
    accessory: false,
    ...overrides,
  };
}

/** A point `meters` north of BASE. */
function north(meters: number): { lat: number; lng: number } {
  return { lat: BASE.lat + meters / 111_195, lng: BASE.lng };
}

const empty = { last: null, speedLockedUntil: 0 };

describe('distanceMeters', () => {
  it('is about 111 km per degree of latitude', () => {
    expect(distanceMeters(BASE, north(1000))).toBeCloseTo(1000, -1);
  });
});

describe('parseSamples', () => {
  it('validates, normalizes and sorts', () => {
    const parsed = parseSamples(
      [
        { lat: 30.45, lng: -91.18, accuracy: 5, ts: now - 1000, speed: -1 },
        { lat: 30.45, lng: -91.18, accuracy: 5, ts: now - 2000, simulated: true },
      ],
      now,
    );
    expect(parsed.map((s) => s.ts)).toEqual([now - 2000, now - 1000]);
    expect(parsed[1]?.speed).toBeNull(); // negative speed means "unknown" on iOS
    expect(parsed[0]?.simulated).toBe(true);
  });

  it.each([
    ['empty', []],
    ['not an array', {}],
    ['bad latitude', [{ lat: 91, lng: 0, accuracy: 5, ts: now }]],
    ['huge accuracy', [{ lat: 30, lng: -91, accuracy: 5000, ts: now }]],
    ['future', [{ lat: 30, lng: -91, accuracy: 5, ts: now + 60_000 }]],
    ['too old', [{ lat: 30, lng: -91, accuracy: 5, ts: now - 11 * 60_000 }]],
    ['string coords', [{ lat: '30', lng: -91, accuracy: 5, ts: now }]],
    [
      'duplicate ts',
      [
        { lat: 30, lng: -91, accuracy: 5, ts: now },
        { lat: 30, lng: -91, accuracy: 5, ts: now },
      ],
    ],
  ])('rejects %s', (_name, raw) => {
    expect(() => parseSamples(raw, now)).toThrow();
  });

  it('caps batch size', () => {
    const many = Array.from({ length: LOCATION_RULES.maxSamplesPerReport + 1 }, (_, i) => ({
      lat: 30,
      lng: -91,
      accuracy: 5,
      ts: now - i * 1000,
    }));
    expect(() => parseSamples(many, now)).toThrow(/too many/);
  });
});

describe('analyzeSamples', () => {
  it('walking does not lock gameplay or raise signals', () => {
    const walk = [0, 10, 20, 30].map((sec) =>
      sample({ ...north(sec * 1.4), ts: now + sec * 1000 }),
    );
    const a = analyzeSamples(empty, walk);
    expect(a.signals).toEqual([]);
    expect(isSpeedLocked(a.state, now + 30_000)).toBe(false);
    expect(a.maxSpeedMps).toBeLessThan(2);
  });

  it('driving locks gameplay, and the lock expires after the hold time', () => {
    // 15 m/s ≈ 34 mph over 10 seconds.
    const drive = [sample({ ts: now }), sample({ ...north(150), ts: now + 10_000 })];
    const a = analyzeSamples(empty, drive);
    expect(isSpeedLocked(a.state, now + 10_000)).toBe(true);
    expect(isSpeedLocked(a.state, now + 10_000 + LOCATION_RULES.speedLockHoldMs + 1)).toBe(false);
  });

  it('trusts reported speed from CoreLocation even on a single sample', () => {
    const a = analyzeSamples(empty, [sample({ speed: 12 })]);
    expect(isSpeedLocked(a.state, now)).toBe(true);
  });

  it('discounts GPS jitter within the accuracy radius', () => {
    const jitter = [
      sample({ ts: now, accuracy: 50 }),
      sample({ ...north(80), ts: now + 3000, accuracy: 50 }),
    ];
    const a = analyzeSamples(empty, jitter);
    expect(isSpeedLocked(a.state, now + 3000)).toBe(false);
  });

  it('flags impossible travel and does not count it as speed', () => {
    // 10 km in 20 seconds.
    const teleport = [sample({ ts: now }), sample({ ...north(10_000), ts: now + 20_000 })];
    const a = analyzeSamples(empty, teleport);
    expect(a.signals.map((s) => s.kind)).toEqual(['impossible_travel']);
    expect(a.maxSpeedMps).toBe(0);
  });

  it('flags a large jump even when samples are milliseconds apart', () => {
    const a = analyzeSamples(empty, [
      sample({ ts: now }),
      sample({ ...north(2000), ts: now + 50 }),
    ]);
    expect(a.signals.map((s) => s.kind)).toEqual(['impossible_travel']);
  });

  it('continues from stored state across batches and skips already-seen samples', () => {
    const first = analyzeSamples(empty, [sample({ ts: now })]);
    const second = analyzeSamples(first.state, [
      sample({ ts: now }), // duplicate of the stored last sample
      sample({ ...north(10_000), ts: now + 20_000 }),
    ]);
    expect(second.accepted).toHaveLength(1);
    expect(second.signals.map((s) => s.kind)).toContain('impossible_travel');
  });

  it('flags simulated, accessory, zero-accuracy and out-of-area samples', () => {
    const a = analyzeSamples(empty, [
      sample({ ts: now, simulated: true }),
      sample({ ts: now + 1, accessory: true }),
      sample({ ts: now + 2, accuracy: 0 }),
      sample({ ts: now + 3, lat: 29.95, lng: -90.07 }), // New Orleans
    ]);
    expect(a.signals.map((s) => s.kind)).toEqual([
      'simulated_location',
      'external_accessory',
      'suspicious_accuracy',
      'outside_play_area',
      'impossible_travel', // 120 km in 1 ms
    ]);
  });
});

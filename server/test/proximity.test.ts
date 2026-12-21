import { describe, expect, it } from 'vitest';
import {
  bleToken,
  parseReport,
  parseSightings,
  proofProblem,
  type ProofFacts,
} from '../src/core/proximity';
import { DEFAULT_SETTINGS } from '../src/core/settings';

const NOW = Date.parse('2026-12-21T18:00:00Z');

describe('bleToken', () => {
  it('makes 8 lowercase alphanumerics from random bytes', () => {
    expect(bleToken([0, 1, 35, 36, 255, 10, 20, 30])).toBe('01z03aku');
    expect(() => bleToken([1, 2, 3])).toThrow();
  });
});

describe('parseSightings', () => {
  it('keeps the latest sighting per token and drops stale or future ones', () => {
    const out = parseSightings(
      [
        { token: 'abcd1234', seenAt: NOW - 10_000, rssi: -60 },
        { token: 'abcd1234', seenAt: NOW - 2_000, rssi: -55, distanceM: 1.5 },
        { token: 'zzzz9999', seenAt: NOW - 120_000 },
        { token: 'yyyy8888', seenAt: NOW + 60_000 },
        { token: 'xxxx7777', seenAt: new Date(NOW - 1000).toISOString() },
      ],
      NOW,
    );
    expect(out).toEqual([
      { token: 'abcd1234', seenAt: NOW - 2_000, rssi: -55, distanceM: 1.5 },
      { token: 'xxxx7777', seenAt: NOW - 1000, rssi: null, distanceM: null },
    ]);
  });

  it('rejects malformed reports', () => {
    expect(() => parseSightings('x', NOW)).toThrow(/list/);
    expect(() => parseSightings([{ token: 'ABCD1234', seenAt: NOW }], NOW)).toThrow(/token/);
    expect(() => parseSightings([{ token: 'abcd1234', seenAt: NOW, rssi: -60.5 }], NOW)).toThrow(
      /rssi/,
    );
    expect(() => parseSightings(Array(51).fill({ token: 'abcd1234', seenAt: NOW }), NOW)).toThrow(
      /at most/,
    );
  });
});

describe('proofProblem', () => {
  const together: ProofFacts = {
    aSawB: NOW - 20_000,
    bSawA: NOW - 40_000,
    aLocationAge: 30,
    bLocationAge: 60,
    gpsDistanceM: 12,
    aSpeedLocked: false,
    bSpeedLocked: false,
  };

  it('accepts a mutual, recent sighting with close GPS positions', () => {
    expect(proofProblem(together, DEFAULT_SETTINGS, NOW)).toBeNull();
  });

  it('needs both phones to have seen each other recently', () => {
    expect(proofProblem({ ...together, bSawA: null }, DEFAULT_SETTINGS, NOW)).toMatch(
      /found each other/,
    );
    expect(proofProblem({ ...together, aSawB: NOW - 200_000 }, DEFAULT_SETTINGS, NOW)).toMatch(
      /found each other/,
    );
  });

  it('needs fresh, close GPS positions and no speed lock', () => {
    expect(proofProblem({ ...together, gpsDistanceM: 80 }, DEFAULT_SETTINGS, NOW)).toMatch(
      /in person/,
    );
    expect(proofProblem({ ...together, bLocationAge: 900 }, DEFAULT_SETTINGS, NOW)).toMatch(
      /out of date/,
    );
    expect(proofProblem({ ...together, gpsDistanceM: null }, DEFAULT_SETTINGS, NOW)).toMatch(
      /out of date/,
    );
    expect(proofProblem({ ...together, aSpeedLocked: true }, DEFAULT_SETTINGS, NOW)).toMatch(
      /too fast/,
    );
  });
});

describe('parseReport', () => {
  it('accepts a known reason and an optional note', () => {
    expect(parseReport({ reason: 'cheating' })).toEqual({ reason: 'cheating', note: '' });
    expect(parseReport({ reason: 'other', note: '  test note ' }).note).toBe('test note');
    expect(() => parseReport({ reason: 'rude' })).toThrow(/reason/);
    expect(() => parseReport({ reason: 'other', note: 'x'.repeat(501) })).toThrow(/note/);
  });
});

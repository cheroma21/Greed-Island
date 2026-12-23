import { describe, expect, it } from 'vitest';
import { assertSeasonTransition, parseSeasonName } from '../src/core/seasons';

describe('season transitions', () => {
  it.each([
    ['draft', 'live'],
    ['draft', 'archived'],
    ['live', 'archived'],
    ['post_win', 'archived'],
  ] as const)('allows %s -> %s', (from, to) => {
    expect(() => assertSeasonTransition(from, to)).not.toThrow();
  });

  it.each([
    ['live', 'draft'],
    ['live', 'post_win'],
    ['post_win', 'live'],
    ['archived', 'live'],
    ['draft', 'post_win'],
    ['live', 'live'],
  ] as const)('refuses %s -> %s', (from, to) => {
    expect(() => assertSeasonTransition(from, to)).toThrow();
  });

  it('validates names', () => {
    expect(parseSeasonName('  Test Season  ')).toBe('Test Season');
    expect(() => parseSeasonName('')).toThrow();
    expect(() => parseSeasonName(7)).toThrow();
  });
});

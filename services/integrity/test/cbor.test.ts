import { describe, expect, it } from 'vitest';
import { decodeCbor } from '../src/cbor';
import { encodeCbor } from './fixtures';

describe('decodeCbor', () => {
  it('round-trips maps, arrays, strings, bytes and integers', () => {
    const value = new Map<string, unknown>([
      ['a', 1],
      ['big', 70000],
      ['list', ['x', Buffer.from([1, 2, 3])]],
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const decoded = decodeCbor(encodeCbor(value as any)) as Map<unknown, unknown>;
    expect(decoded.get('a')).toBe(1);
    expect(decoded.get('big')).toBe(70000);
    expect(decoded.get('list')).toEqual(['x', Buffer.from([1, 2, 3])]);
  });

  it('decodes simple values and negative integers', () => {
    expect(decodeCbor(Buffer.from([0xf5]))).toBe(true);
    expect(decodeCbor(Buffer.from([0xf6]))).toBe(null);
    expect(decodeCbor(Buffer.from([0x20]))).toBe(-1);
  });

  it.each([
    ['truncated', [0x62, 0x61]],
    ['trailing bytes', [0x01, 0x02]],
    ['indefinite length', [0x5f]],
    ['tag', [0xc0, 0x01]],
    ['float', [0xfa, 0, 0, 0, 0]],
  ])('rejects %s', (_name, bytes) => {
    expect(() => decodeCbor(Buffer.from(bytes))).toThrow();
  });
});

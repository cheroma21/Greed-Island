import { describe, expect, it } from 'vitest';
import {
  parseCardDefInput,
  parseQty,
  parseUuid,
  parseZone,
  tierCounts,
  tierForNumber,
} from '../src/core/cards';

describe('tierForNumber', () => {
  it.each([
    [1, 'mythic'],
    [10, 'mythic'],
    [11, 'legendary'],
    [20, 'legendary'],
    [21, 'epic'],
    [50, 'epic'],
    [51, 'rare'],
    [100, 'rare'],
  ])('#%i is %s', (n, tier) => {
    expect(tierForNumber(n)).toBe(tier);
  });

  it.each([0, 101, 1.5, -3])('rejects %s', (n) => {
    expect(() => tierForNumber(n)).toThrow();
  });
});

describe('parseCardDefInput', () => {
  it('derives the tier of a Key card', () => {
    expect(
      parseCardDefInput({ kind: 'key', number: 12, name: ' Test Card 012 ', cap: 25 }),
    ).toEqual({
      number: 12,
      tier: 'legendary',
      kind: 'key',
      name: 'Test Card 012',
      cap: 25,
      deckSlotCost: 1,
      artRef: null,
      battleEffect: {},
    });
  });

  it('makes Commons unlimited and numberless', () => {
    expect(parseCardDefInput({ kind: 'spell', name: 'Test Spell', deckSlotCost: 2 })).toMatchObject(
      {
        number: null,
        tier: 'common',
        cap: null,
        deckSlotCost: 2,
      },
    );
    expect(() => parseCardDefInput({ kind: 'spell', name: 'Test Spell', cap: 3 })).toThrow(
      /unlimited/,
    );
    expect(() => parseCardDefInput({ kind: 'spell', name: 'Test Spell', number: 3 })).toThrow(
      /only Key cards/,
    );
  });

  it('requires a positive integer cap on Key cards', () => {
    for (const cap of [undefined, 0, -1, 2.5, '10']) {
      expect(() => parseCardDefInput({ kind: 'key', number: 60, name: 'Test', cap })).toThrow(
        /cap/,
      );
    }
  });

  it('allows one copy of card #100 only', () => {
    expect(() => parseCardDefInput({ kind: 'key', number: 100, name: 'Test', cap: 2 })).toThrow(
      /exactly one/,
    );
    expect(parseCardDefInput({ kind: 'key', number: 100, name: 'Test', cap: 1 }).tier).toBe('rare');
  });

  it('validates kind, name, slot cost, art and effect', () => {
    expect(() => parseCardDefInput({ kind: 'currency', name: 'Test' })).toThrow(/kind/);
    expect(() => parseCardDefInput({ kind: 'spell', name: '' })).toThrow(/name/);
    expect(() => parseCardDefInput({ kind: 'spell', name: 'x'.repeat(81) })).toThrow(/name/);
    expect(() => parseCardDefInput({ kind: 'spell', name: 'Test', deckSlotCost: 11 })).toThrow(
      /deckSlotCost/,
    );
    expect(() => parseCardDefInput({ kind: 'spell', name: 'Test', artRef: 5 })).toThrow(/artRef/);
    expect(() => parseCardDefInput({ kind: 'spell', name: 'Test', battleEffect: [] })).toThrow(
      /battleEffect/,
    );
    expect(() =>
      parseCardDefInput({ kind: 'spell', name: 'Test', battleEffect: { active: { target: 'x' } } }),
    ).toThrow(/active/);
    expect(() =>
      parseCardDefInput({ kind: 'weapon', name: 'Test', battleEffect: { passive: { atk: 3 } } }),
    ).not.toThrow();
  });
});

describe('tierCounts', () => {
  it('counts Key copies once and Common stacks by quantity', () => {
    expect(
      tierCounts([
        { tier: 'mythic' },
        { tier: 'mythic' },
        { tier: 'rare' },
        { tier: 'common', qty: 7 },
      ]),
    ).toEqual({ mythic: 2, legendary: 0, epic: 0, rare: 1, common: 7 });
  });
});

describe('input parsers', () => {
  it('parses zones', () => {
    expect(parseZone('deck')).toBe('deck');
    expect(() => parseZone('void')).toThrow();
  });

  it('parses quantities', () => {
    expect(parseQty(3)).toBe(3);
    for (const q of [0, -1, 1.5, '2', 10001]) expect(() => parseQty(q)).toThrow();
    expect(() => parseQty(201, 200)).toThrow(/1-200/);
  });

  it('parses UUIDs', () => {
    expect(parseUuid('0E8F8B0A-1B2C-4D3E-8F9A-0B1C2D3E4F50', 'id')).toBe(
      '0e8f8b0a-1b2c-4d3e-8f9a-0b1c2d3e4f50',
    );
    expect(() => parseUuid("1' OR '1'='1", 'id')).toThrow(/UUID/);
  });
});

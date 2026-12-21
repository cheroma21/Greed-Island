import { describe, expect, it } from 'vitest';
import { isEmptyOffer, MAX_OFFER_KEYS, parseOffer, storedOffer } from '../src/core/trade';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('parseOffer', () => {
  it('accepts Key copies and Commons, merging repeated Commons', () => {
    const o = parseOffer({
      keys: [id(1).toUpperCase()],
      commons: [
        { cardId: id(2), qty: 2 },
        { cardId: id(2), qty: 3 },
      ],
    });
    expect(o).toEqual({ keys: [id(1)], commons: [{ cardId: id(2), qty: 5 }] });
    expect(parseOffer({})).toEqual({ keys: [], commons: [] });
    expect(isEmptyOffer(parseOffer({}))).toBe(true);
  });

  it('refuses currency and anything else that is not a card', () => {
    expect(() => parseOffer({ keys: [], currency: 10 })).toThrow(/can't include currency/);
    expect(() => parseOffer(null)).toThrow(/object/);
    expect(() => parseOffer([])).toThrow(/object/);
  });

  it('refuses malformed or oversized offers', () => {
    expect(() => parseOffer({ keys: ['nope'] })).toThrow(/Key card id/);
    expect(() => parseOffer({ keys: [id(1), id(1)] })).toThrow(/twice/);
    expect(() =>
      parseOffer({ keys: Array.from({ length: MAX_OFFER_KEYS + 1 }, (_, i) => id(i)) }),
    ).toThrow(/at most/);
    expect(() => parseOffer({ commons: [{ cardId: id(2), qty: 0 }] })).toThrow(/qty/);
    expect(() => parseOffer({ commons: [{ cardId: id(2), qty: 1.5 }] })).toThrow(/qty/);
    expect(() =>
      parseOffer({
        commons: [
          { cardId: id(2), qty: 60 },
          { cardId: id(2), qty: 60 },
        ],
      }),
    ).toThrow(/qty/);
  });

  it('reads stored offers back', () => {
    expect(storedOffer(null)).toEqual({ keys: [], commons: [] });
    expect(storedOffer({ keys: [id(1)] })).toEqual({ keys: [id(1)], commons: [] });
  });
});

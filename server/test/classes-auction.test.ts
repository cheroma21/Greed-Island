import { describe, expect, it } from 'vitest';
import { bidBlocker, minBid, placeBid, type Lot } from '../src/core/auction';
import { act, startBattle, type CombatantSetup } from '../src/core/battle/engine';
import { CLASSES, withClass, type PlayerClass } from '../src/core/classes';

const stats = { hp: 300, mp: 40, atk: 20, def: 10, mag: 20, res: 10, spd: 20 };
const spell = (ref: string, target: 'enemy' | 'self', heal: boolean) => ({
  ref,
  cardId: ref,
  name: ref,
  kind: 'spell',
  tier: 'common',
  qty: 1,
  key: false,
  effect: {
    target,
    mpCost: 1,
    consume: false,
    parts: [
      heal
        ? { kind: 'heal' as const, power: 20, revive: false }
        : { kind: 'damage' as const, power: 10, stat: 'mag' as const },
    ],
  },
});
const hero = (cls: PlayerClass | null): CombatantSetup =>
  withClass(
    {
      id: 'p',
      side: 'players',
      name: 'P',
      level: 5,
      stats,
      userId: 'u',
      hp: 100,
      deck: [spell('zap', 'enemy', false), spell('mend', 'self', true)],
    },
    cls,
  );
const foe: CombatantSetup = {
  id: 'm',
  side: 'monsters',
  name: 'M',
  level: 5,
  stats: { ...stats, spd: 1 },
  monsterId: 'm',
};
/** Mean size of the first damage or heal the player causes. */
function mean(cls: PlayerClass | null, ref: string | null): number {
  let sum = 0;
  for (let i = 0; i < 150; i++) {
    const { state } = startBattle(`c${i}`, [hero(cls), foe]);
    const { events } = act(
      state,
      'p',
      ref ? { type: 'card', ref, ...(ref === 'zap' && { target: 'm' }) } : { type: 'attack' },
    );
    const e = events.find((x) => x.type === 'damage' || x.type === 'heal');
    if (e?.type === 'damage' || e?.type === 'heal') sum += e.amount;
  }
  return sum / 150;
}

describe('classes', () => {
  it('are better at their own thing', () => {
    expect(mean('fighter', null) / mean(null, null)).toBeCloseTo(1.2, 1);
    expect(mean('mage', 'zap') / mean(null, 'zap')).toBeCloseTo(1.2, 1);
    expect(mean('healer', 'mend') / mean(null, 'mend')).toBeCloseTo(1.35, 1);
    expect(hero('scout').stats.spd).toBe(25);
  });

  it('never make anyone worse, or forbid anything', () => {
    for (const cls of CLASSES) {
      for (const ref of [null, 'zap', 'mend']) {
        expect(mean(cls, ref)).toBeGreaterThanOrEqual(mean(null, ref) * 0.97);
      }
    }
  });

  it('no class changes nothing', () => {
    expect(hero(null).stats).toEqual(stats);
    expect(hero(null).boost).toBeUndefined();
  });
});

describe('auction', () => {
  const lot: Lot = {
    id: 'l',
    cardId: 'sample',
    startPrice: 40,
    endsAt: 1_000_000,
    closesAt: 1_000_000,
    high: null,
  };

  it('asks for the start price, then a real raise', () => {
    expect(minBid(lot)).toBe(40);
    expect(minBid({ ...lot, high: { bidder: 'a', amount: 40 } })).toBe(45);
    expect(minBid({ ...lot, high: { bidder: 'a', amount: 200 } })).toBe(220);
  });

  it('refuses low, late, unaffordable and repeated bids', () => {
    expect(bidBlocker(lot, 'a', 40, 40, 0)).toBeNull();
    expect(bidBlocker(lot, 'a', 39, 99, 0)).toMatch(/at least 40/);
    expect(bidBlocker(lot, 'a', 40.5, 99, 0)).toMatch(/at least/);
    expect(bidBlocker(lot, 'a', NaN, 99, 0)).toMatch(/at least/);
    expect(bidBlocker(lot, 'a', 50, 49, 0)).toMatch(/enough/);
    expect(bidBlocker(lot, 'a', 50, 99, 1_000_000)).toMatch(/closed/);
    const mine = placeBid(lot, 'a', 50, 0).lot;
    expect(bidBlocker(mine, 'a', 80, 99, 0)).toMatch(/already/);
  });

  it('returns the earlier bid in full', () => {
    const first = placeBid(lot, 'a', 50, 0);
    expect(first.refund).toBeNull();
    expect(placeBid(first.lot, 'b', 60, 0).refund).toEqual({ bidder: 'a', amount: 50 });
  });

  it('late bids extend a lot, up to a limit', () => {
    expect(placeBid(lot, 'a', 50, 0).lot.closesAt).toBe(1_000_000);
    expect(placeBid(lot, 'a', 50, 990_000).lot.closesAt).toBe(1_050_000);
    const long = { ...lot, closesAt: 1_600_000 };
    expect(placeBid(long, 'a', 50, 1_590_000).lot.closesAt).toBe(1_600_000);
  });
});

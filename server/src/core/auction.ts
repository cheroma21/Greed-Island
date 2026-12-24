// The auction house. The game itself sells Commons to the highest bidder, so currency
// leaves the economy and never passes between players. A bid is paid when it is placed and
// returned in full when someone outbids it.

/** A bid this close to the end keeps the lot open this much longer. */
export const EXTEND_MS = 60_000;
/** However many late bids come in, a lot never runs past its planned end by more. */
export const MAX_EXTENSION_MS = 10 * 60_000;

export interface Lot {
  id: string;
  cardId: string;
  startPrice: number;
  /** The planned end. */
  endsAt: number;
  /** The end as it stands after late bids. */
  closesAt: number;
  high: { bidder: string; amount: number } | null;
}

/** The least anyone can bid now: the start price, then 10% more each time (at least 5). */
export function minBid(lot: Lot): number {
  if (!lot.high) return lot.startPrice;
  return lot.high.amount + Math.max(5, Math.ceil(lot.high.amount * 0.1));
}

/** Why this bid can't be placed, or null. `funds` is what the bidder has to spend. */
export function bidBlocker(
  lot: Lot,
  bidder: string,
  amount: number,
  funds: number,
  now: number,
): string | null {
  if (now >= lot.closesAt) return 'this lot has closed';
  if (lot.high?.bidder === bidder) return 'you already have the highest bid';
  if (!Number.isSafeInteger(amount) || amount < minBid(lot)) return `bid at least ${minBid(lot)}`;
  if (amount > funds) return "you don't have enough coins";
  return null;
}

/** Places an allowed bid. `refund` is the earlier bid to give back, if there was one. */
export function placeBid(
  lot: Lot,
  bidder: string,
  amount: number,
  now: number,
): { lot: Lot; refund: Lot['high'] } {
  const extended = Math.min(now + EXTEND_MS, lot.endsAt + MAX_EXTENSION_MS);
  return {
    lot: { ...lot, high: { bidder, amount }, closesAt: Math.max(lot.closesAt, extended) },
    refund: lot.high,
  };
}

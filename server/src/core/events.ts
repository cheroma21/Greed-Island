// Event windows and shop stock: validation of Game Master input. Pure.
import { Codes, rpcError } from './errors';
import { parseAreaGeometry, parsePool } from './world';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
/** Longest event window. A longer one is almost certainly a typo in a date. */
const MAX_EVENT_DAYS = 60;

export const EVENT_STATUSES = ['scheduled', 'postponed', 'cancelled'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export interface EventInput {
  name: string;
  geometry: string;
  startsAt: string;
  endsAt: string;
  status: EventStatus;
  spawnPool: ReturnType<typeof parsePool>;
  spawnBonus: number;
  partyMaxSize: number | null;
}

function text(v: unknown, field: string, lo: number, hi: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < lo || s.length > hi) throw bad(`${field} must be ${lo}-${hi} characters`);
  return s;
}

function optionalInt(v: unknown, field: string, lo: number, hi: number): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) {
    throw bad(`${field} must be an integer ${lo}-${hi}`);
  }
  return v;
}

/** An instant with an explicit offset, so "8 PM" can't silently mean 8 PM UTC. */
function instant(v: unknown, field: string): number {
  const ok =
    typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(v);
  const ms = ok ? Date.parse(v) : NaN;
  if (Number.isNaN(ms)) {
    throw bad(`${field} must be a time with an offset, like 2027-01-01T18:00:00-06:00`);
  }
  return ms;
}

export function parseEventInput(raw: Record<string, unknown>): EventInput {
  const starts = instant(raw.startsAt, 'startsAt');
  const ends = instant(raw.endsAt, 'endsAt');
  if (ends <= starts) throw bad('endsAt must be after startsAt');
  if (ends - starts > MAX_EVENT_DAYS * DAY_MS) {
    throw bad(`an event can last at most ${MAX_EVENT_DAYS} days`);
  }
  const status = raw.status ?? 'scheduled';
  if (typeof status !== 'string' || !(EVENT_STATUSES as readonly string[]).includes(status)) {
    throw bad(`status must be one of: ${EVENT_STATUSES.join(', ')}`);
  }
  const spawnPool = parsePool(raw.spawnPool);
  const spawnBonus = optionalInt(raw.spawnBonus, 'spawnBonus', 0, 5) ?? 0;
  if (spawnBonus > 0 && spawnPool.length === 0) {
    throw bad('spawnBonus needs monsters in spawnPool');
  }
  return {
    name: text(raw.name, 'name', 1, 80),
    geometry: parseAreaGeometry(raw.geometry),
    startsAt: new Date(starts).toISOString(),
    endsAt: new Date(ends).toISOString(),
    status: status as EventStatus,
    spawnPool,
    spawnBonus,
    partyMaxSize: optionalInt(raw.partyMaxSize, 'partyMaxSize', 2, 10),
  };
}

/** What the console shows: the stored status, refined by the clock. */
export function eventPhase(
  e: { status: string; startsMs: number; endsMs: number },
  now: number,
): 'upcoming' | 'live' | 'done' | 'postponed' | 'cancelled' {
  if (e.status === 'postponed' || e.status === 'cancelled') return e.status;
  if (now < e.startsMs) return 'upcoming';
  return now < e.endsMs ? 'live' : 'done';
}

export interface ShopItemInput {
  cardId: string;
  price: number | null;
  buyback: number | null;
  dailyLimit: number | null;
}

export interface ShopInput {
  name: string;
  greeting: string;
  geometry: string;
  open: boolean;
  items: ShopItemInput[];
}

const MAX_PRICE = 1_000_000;

/** Card kinds and prices across shops are checked by game.set_shop_items. */
export function parseShopInput(raw: Record<string, unknown>): ShopInput {
  const items = raw.items ?? [];
  if (!Array.isArray(items) || items.length > 50) throw bad('items must be a list of up to 50');
  if (raw.open !== undefined && typeof raw.open !== 'boolean') {
    throw bad('open must be true or false');
  }
  const seen = new Set<string>();
  return {
    name: text(raw.name, 'name', 1, 80),
    greeting: text(raw.greeting ?? '', 'greeting', 0, 300),
    geometry: parseAreaGeometry(raw.geometry),
    open: raw.open !== false,
    items: items.map((v: unknown, i: number) => {
      const o = (v ?? {}) as Record<string, unknown>;
      const at = `items[${i}]`;
      if (typeof o.cardId !== 'string' || !UUID_RE.test(o.cardId)) {
        throw bad(`${at}.cardId must be an id`);
      }
      const cardId = o.cardId.toLowerCase();
      if (seen.has(cardId)) throw bad(`${at}: that card is listed twice`);
      seen.add(cardId);
      const item = {
        cardId,
        price: optionalInt(o.price, `${at}.price`, 1, MAX_PRICE),
        buyback: optionalInt(o.buyback, `${at}.buyback`, 1, MAX_PRICE),
        dailyLimit: optionalInt(o.dailyLimit, `${at}.dailyLimit`, 1, 1000),
      };
      if (item.price === null && item.buyback === null) {
        throw bad(`${at} needs a price, a buyback, or both`);
      }
      if (item.price !== null && item.buyback !== null && item.buyback > item.price) {
        throw bad(`${at}.buyback can't be more than its price`);
      }
      return item;
    }),
  };
}

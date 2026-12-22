// AI characters: validating what a Game Master writes and what a player says, and working
// out which secret names a character must never say.
import { UUID_RE } from './cards';
import { Codes, rpcError } from './errors';
import { inBox, PLAY_AREA } from './geo';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);

export const MAX_MESSAGE = 300;
/** Earlier exchanges sent along with a message. */
export const HISTORY_TURNS = 8;
/** What a turn is assumed to cost until its real usage is known. */
export const TURN_TOKEN_ESTIMATE = 6000;

export interface NpcInput {
  name: string;
  greeting: string;
  lat: number;
  lng: number;
  radiusM: number;
  persona: string;
  hints: string[];
  dailyTurnLimit: number;
  model: string | null;
  gift: { cardId: string; qty: number; when: string } | null;
  active: boolean;
}

function text(v: unknown, field: string, min: number, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min || s.length > max) throw bad(`${field} must be ${min}-${max} characters`);
  return s;
}

function int(v: unknown, field: string, lo: number, hi: number, d: number): number {
  const x = v === undefined ? d : v;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
    throw bad(`${field} must be an integer ${lo}-${hi}`);
  }
  return x;
}

export function parseNpcInput(raw: Record<string, unknown>): NpcInput {
  const { lat, lng } = raw;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !inBox({ lat, lng }, PLAY_AREA)) {
    throw bad('lat/lng must be inside the play area');
  }
  const hints = raw.hints ?? [];
  if (!Array.isArray(hints) || hints.length > 40) throw bad('hints must be a list of up to 40');
  if (raw.active !== undefined && typeof raw.active !== 'boolean') {
    throw bad('active must be true or false');
  }
  let gift: NpcInput['gift'] = null;
  if (raw.gift !== undefined && raw.gift !== null) {
    const g = raw.gift as Record<string, unknown>;
    if (typeof g.cardId !== 'string' || !UUID_RE.test(g.cardId)) {
      throw bad('gift.cardId must be an id');
    }
    gift = {
      cardId: g.cardId.toLowerCase(),
      qty: int(g.qty, 'gift.qty', 1, 20, 1),
      when: text(g.when, 'gift.when', 1, 500),
    };
  }
  return {
    name: text(raw.name, 'name', 1, 60),
    greeting: text(raw.greeting ?? '', 'greeting', 0, 300),
    lat,
    lng,
    radiusM: int(raw.radiusM, 'radiusM', 10, 200, 40),
    persona: text(raw.persona, 'persona', 1, 4000),
    hints: hints.map((h: unknown, i: number) => text(h, `hints[${i}]`, 1, 500)),
    dailyTurnLimit: int(raw.dailyTurnLimit, 'dailyTurnLimit', 1, 100, 10),
    model: raw.model === undefined || raw.model === null ? null : text(raw.model, 'model', 1, 80),
    gift,
    active: raw.active === true,
  };
}

/** What a player typed: one line, no control characters. */
export function parseMessage(raw: unknown): string {
  if (typeof raw !== 'string') throw bad('message is required');
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (s.length < 1 || s.length > MAX_MESSAGE)
    throw bad(`message must be 1-${MAX_MESSAGE} characters`);
  return s;
}

const plain = (s: string) =>
  ` ${s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()} `;

/** Secret names the Game Master did not put on this character's own sheet. */
export function forbiddenTerms(secretNames: string[], sheet: string[]): string[] {
  const known = sheet.map(plain).join('|');
  const out = new Set<string>();
  for (const name of secretNames) {
    const p = plain(name);
    if (p.trim().length >= 3 && known.indexOf(p) < 0) out.add(name);
  }
  return [...out];
}

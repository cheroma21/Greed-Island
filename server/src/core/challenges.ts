// Challenge rules: Game Master input, who may start a challenge, and bonus rewards.
// Pure; the RPC layer loads the facts and applies the result through the ledger.
import { nextInt, seedRng } from './battle/rng';
import { Codes, rpcError } from './errors';
import { inBox, PLAY_AREA } from './geo';
import { rollLoot, type LootTable, type MonsterRank } from './loot';
import { groupBlocker, SOLO, type GroupFacts } from './parties';
import { deckSlotsForLevel, levelForXp } from './progression';
import type { SeasonSettings } from './settings';

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Native showpieces built into the app, by module id. Their config holds no answers. */
export const NATIVE_MODULES: Record<string, (config: Record<string, unknown>) => void> = {
  /** A memory game: the player repeats a server-generated sequence (grader: sequence). */
  echo: (c) => {
    const allowed = ['showMillis', 'theme'];
    for (const k of Object.keys(c)) {
      if (!allowed.includes(k)) throw bad(`echo config: unknown field ${k}`);
    }
    if (c.showMillis !== undefined) {
      const v = c.showMillis;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 200 || v > 3000) {
        throw bad('echo config: showMillis must be an integer 200-3000');
      }
    }
    if (c.theme !== undefined && c.theme !== 'light' && c.theme !== 'dark') {
      throw bad('echo config: theme must be "light" or "dark"');
    }
  },
};

export const CHALLENGE_STATUSES = ['draft', 'live', 'paused'] as const;
export type ChallengeStatus = (typeof CHALLENGE_STATUSES)[number];

export interface StepInput {
  name: string;
  lat: number;
  lng: number;
  radiusM: number;
}

export interface ChallengeInput {
  cardId: string | null;
  /** Set: the challenge exists only while this event is live. */
  eventId: string | null;
  /** Set: hosted by this partner, and passing needs its staff code. */
  partnerId: string | null;
  title: string;
  intro: string;
  delivery: 'web' | 'native';
  bundleId: string | null;
  nativeModule: string | null;
  nativeConfig: Record<string, unknown>;
  lat: number;
  lng: number;
  radiusM: number;
  steps: StepInput[];
  daylightOnly: boolean;
  groupMin: number;
  groupMax: number;
  timeLimitMinutes: number;
  maxAttempts: number;
  retryMinutes: number;
  lootTableId: string | null;
  xp: number;
  currencyMin: number;
  currencyMax: number;
  status: ChallengeStatus;
}

function int(v: unknown, field: string, lo: number, hi: number, d?: number): number {
  const x = v === undefined && d !== undefined ? d : v;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
    throw bad(`${field} must be an integer ${lo}-${hi}`);
  }
  return x;
}

function text(v: unknown, field: string, lo: number, hi: number, d?: string): string {
  const x = v === undefined && d !== undefined ? d : v;
  const s = typeof x === 'string' ? x.trim() : '';
  if (typeof x !== 'string' || s.length < lo || s.length > hi) {
    throw bad(`${field} must be ${lo}-${hi} characters`);
  }
  return s;
}

function id(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !UUID_RE.test(v)) throw bad(`${field} must be an id`);
  return v.toLowerCase();
}

function point(o: Record<string, unknown>, where: string): { lat: number; lng: number } {
  const { lat, lng } = o;
  if (typeof lat !== 'number' || typeof lng !== 'number' || !inBox({ lat, lng }, PLAY_AREA)) {
    throw bad(`${where} lat/lng must be inside the play area`);
  }
  return { lat, lng };
}

/** Validates a Game Master's challenge (the grader is parsed separately). */
export function parseChallengeInput(raw: Record<string, unknown>): ChallengeInput {
  const delivery = raw.delivery;
  if (delivery !== 'web' && delivery !== 'native') throw bad('delivery must be "web" or "native"');
  let nativeModule: string | null = null;
  let nativeConfig: Record<string, unknown> = {};
  if (delivery === 'native') {
    if (typeof raw.nativeModule !== 'string' || !NATIVE_MODULES[raw.nativeModule]) {
      throw bad(`nativeModule must be one of: ${Object.keys(NATIVE_MODULES).join(', ')}`);
    }
    nativeModule = raw.nativeModule;
    const cfg = raw.nativeConfig ?? {};
    if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) {
      throw bad('nativeConfig must be an object');
    }
    nativeConfig = cfg as Record<string, unknown>;
    NATIVE_MODULES[nativeModule]?.(nativeConfig);
  }

  const steps = raw.steps ?? [];
  if (!Array.isArray(steps) || steps.length > 20) throw bad('steps must be a list of up to 20');
  const status = raw.status ?? 'draft';
  if (typeof status !== 'string' || !(CHALLENGE_STATUSES as readonly string[]).includes(status)) {
    throw bad('status must be draft, live or paused');
  }
  const groupMin = int(raw.groupMin, 'groupMin', 1, 10, 1);
  const currencyMin = int(raw.currencyMin, 'currencyMin', 0, 100000, 0);
  const currencyMax = int(raw.currencyMax, 'currencyMax', currencyMin, 100000, currencyMin);

  return {
    cardId: id(raw.cardId, 'cardId'),
    eventId: id(raw.eventId, 'eventId'),
    partnerId: id(raw.partnerId, 'partnerId'),
    title: text(raw.title, 'title', 1, 80),
    intro: text(raw.intro, 'intro', 0, 1000, ''),
    delivery,
    bundleId: delivery === 'web' ? id(raw.bundleId, 'bundleId') : null,
    nativeModule,
    nativeConfig,
    ...point(raw, 'challenge'),
    radiusM: int(raw.radiusM, 'radiusM', 5, 500, 40),
    steps: steps.map((s: unknown, i: number) => {
      const o = (s ?? {}) as Record<string, unknown>;
      return {
        name: text(o.name, `steps[${i}].name`, 1, 80),
        ...point(o, `steps[${i}]`),
        radiusM: int(o.radiusM, `steps[${i}].radiusM`, 5, 500, 40),
      };
    }),
    daylightOnly: raw.daylightOnly === true,
    groupMin,
    groupMax: int(raw.groupMax, 'groupMax', groupMin, 10, groupMin),
    timeLimitMinutes: int(raw.timeLimitMinutes, 'timeLimitMinutes', 1, 240, 30),
    maxAttempts: int(raw.maxAttempts, 'maxAttempts', 1, 50, 5),
    retryMinutes: int(raw.retryMinutes, 'retryMinutes', 0, 1440, 10),
    lootTableId: id(raw.lootTableId, 'lootTableId'),
    xp: int(raw.xp, 'xp', 0, 100000, 0),
    currencyMin,
    currencyMax,
    status: status as ChallengeStatus,
  };
}

/** What the server knows when a player asks to start. */
export interface StartFacts {
  status: ChallengeStatus;
  /** False when it is gated by an event that isn't live. Absent: not gated. */
  eventOpen?: boolean;
  distanceM: number;
  radiusM: number;
  daylightOnly: boolean;
  daylight: boolean;
  groupMin: number;
  groupMax: number;
  /** The caller's party at the challenge; absent means playing alone. */
  group?: GroupFacts;
  completed: boolean;
  /** Copies left of its Key card, or null for no Key card. */
  available: number | null;
  /** Partner-hosted only: whether it is hosting, and has a place left in this slot. */
  partner?: { active: boolean; hasRoom: boolean } | null;
  hasBundle: boolean;
  delivery: 'web' | 'native';
  activeSession: boolean;
  /** Seconds until a retry is allowed after a failed or expired session (0 = now). */
  retryInSeconds: number;
}

/** Why a challenge can't be started now, as a player-facing message, or null. */
export function startBlocker(f: StartFacts): string | null {
  if (f.status !== 'live' || f.eventOpen === false) return 'this challenge is not open';
  if (f.distanceM > f.radiusM) return 'you need to be at the challenge to start it';
  if (f.completed) return 'you have already completed this challenge';
  if (f.available !== null && f.available <= 0) return 'every copy of this card has been claimed';
  if (f.daylightOnly && !f.daylight) return 'this challenge is only open in daylight';
  const group = groupBlocker(f.groupMin, f.groupMax, f.group ?? SOLO);
  if (group) return group;
  if (f.delivery === 'web' && !f.hasBundle) return 'this challenge is not ready yet';
  if (f.partner && !f.partner.active) return 'this place isn\u2019t hosting challenges right now';
  if (f.partner && !f.partner.hasRoom) {
    return 'this place is hosting all the players it can: try again later';
  }
  if (f.activeSession) return 'finish your current challenge first';
  if (f.retryInSeconds > 0) {
    return `try again in ${Math.max(1, Math.ceil(f.retryInSeconds / 60))} min`;
  }
  return null;
}

/** Harder challenges give more bonus loot: the card's tier sets the loot rank. */
export function rankForTier(tier: string | null): MonsterRank {
  if (tier === 'mythic' || tier === 'legendary') return 'boss';
  if (tier === 'epic') return 'elite';
  return 'normal';
}

export interface ChallengeRewards {
  xp: number;
  level: number;
  levelUp: boolean;
  deckSlots: number;
  currency: number;
  loot: { cardId: string; qty: number }[];
}

/** Bonus rewards for passing, rolled from the session's id so a retry can't reroll. */
export function challengeRewards(input: {
  sessionId: string;
  tier: string | null;
  xp: number;
  currencyMin: number;
  currencyMax: number;
  loot: LootTable | null;
  playerXp: number;
  playerLevel: number;
  settings: SeasonSettings;
}): ChallengeRewards {
  const rng = seedRng(`${input.sessionId}|challenge`);
  const currency = nextInt(rng, input.currencyMin, Math.max(input.currencyMin, input.currencyMax));
  const loot = input.loot
    ? rollLoot(rng, input.loot, rankForTier(input.tier), input.playerLevel, [
        { id: 'p', contribution: undefined },
      ]).map((d) => ({ cardId: d.cardId, qty: d.qty }))
    : [];
  const level = levelForXp(input.playerXp + input.xp, input.settings.levelCap);
  return {
    xp: input.xp,
    level,
    levelUp: level > input.playerLevel,
    deckSlots: deckSlotsForLevel(level, input.settings),
    currency,
    loot,
  };
}

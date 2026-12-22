// Per-season tunables. Defaults live here; a Game Master overrides them per season in
// the admin console (game.seasons.settings). Values the design leaves open (level cap,
// Deck slots, spawn density) are settings so they can change without a deploy.
import { Codes, rpcError } from './errors';

export interface SeasonSettings {
  levelCap: number;
  deckSlotsBase: number;
  /** Extra Deck slots gained every `deckSlotsEvery` levels. */
  deckSlotsEvery: number;
  /** Roaming monsters per ~150 m cell per time bucket: a random count in [min, max]. */
  spawnsPerCellMin: number;
  spawnsPerCellMax: number;
  /** Roaming spawns reshuffle every this many minutes. */
  spawnBucketMinutes: number;
  /** How far away spawns are visible, and how close a player must be to fight. */
  spawnVisibleMeters: number;
  engageMeters: number;
  /** A verified location older than this can't be used to see or fight monsters. */
  locationMaxAgeSeconds: number;
  /** An idle battle is closed (as fled) after this many minutes. */
  battleIdleMinutes: number;
  /** Two players count as together within this GPS distance (plus a mutual BLE sighting). */
  proximityMeters: number;
  /** A BLE sighting proves proximity for this long. */
  proofMaxAgeSeconds: number;
  /** Most players in one party (events can still ask for bigger groups). */
  partyMaxSize: number;
  /** How long a party invitation stays open. */
  partyInviteMinutes: number;
  /** An open trade nobody touches closes after this long. */
  tradeIdleMinutes: number;
  /** A Key card received in a trade can't be traded again for this long. */
  tradeLockHours: number;
  /** In a battle with more than one person, a turn not taken in time is a Defend. */
  battleTurnSeconds: number;
  /** A PvP challenge nobody answers lapses (and both Decks unfreeze) after this long. */
  pvpChallengeMinutes: number;
  /** The same two players can't fight again (or re-challenge after a no) for this long. */
  pvpCooldownMinutes: number;
  /** PvP levels move this % of the way toward the opponent's (50 = meet in the middle). */
  pvpLevelBlendPercent: number;
  /** Remote party card uses per leader in any 24 hours. */
  remotePartyPerDay: number;
  /** A friend's offer to join a leader's next battle remotely lasts this long. */
  remoteReadyMinutes: number;
  /** Most model tokens AI characters may use per day, all players together (0 = off). */
  npcDailyTokens: number;
}

export const DEFAULT_SETTINGS: SeasonSettings = {
  levelCap: 20,
  deckSlotsBase: 12,
  deckSlotsEvery: 2,
  spawnsPerCellMin: 0,
  spawnsPerCellMax: 2,
  spawnBucketMinutes: 20,
  spawnVisibleMeters: 200,
  engageMeters: 60,
  locationMaxAgeSeconds: 120,
  battleIdleMinutes: 10,
  proximityMeters: 50,
  proofMaxAgeSeconds: 180,
  partyMaxSize: 6,
  partyInviteMinutes: 5,
  tradeIdleMinutes: 10,
  tradeLockHours: 24,
  battleTurnSeconds: 45,
  pvpChallengeMinutes: 3,
  pvpCooldownMinutes: 60,
  pvpLevelBlendPercent: 50,
  remotePartyPerDay: 3,
  remoteReadyMinutes: 10,
  npcDailyTokens: 1_000_000,
};

const LIMITS: Record<keyof SeasonSettings, [number, number]> = {
  levelCap: [1, 99],
  deckSlotsBase: [1, 60],
  deckSlotsEvery: [1, 99],
  spawnsPerCellMin: [0, 10],
  spawnsPerCellMax: [0, 10],
  spawnBucketMinutes: [1, 240],
  spawnVisibleMeters: [50, 1000],
  engageMeters: [10, 500],
  locationMaxAgeSeconds: [15, 900],
  battleIdleMinutes: [1, 120],
  proximityMeters: [10, 200],
  proofMaxAgeSeconds: [30, 900],
  partyMaxSize: [2, 10],
  partyInviteMinutes: [1, 60],
  tradeIdleMinutes: [2, 60],
  tradeLockHours: [1, 168],
  battleTurnSeconds: [10, 300],
  pvpChallengeMinutes: [1, 15],
  pvpCooldownMinutes: [0, 1440],
  pvpLevelBlendPercent: [0, 100],
  remotePartyPerDay: [0, 10],
  remoteReadyMinutes: [1, 60],
  npcDailyTokens: [0, 100_000_000],
};

/** Merges stored overrides over the defaults, ignoring anything unknown or out of range. */
export function resolveSettings(stored: unknown): SeasonSettings {
  const out = { ...DEFAULT_SETTINGS };
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [k, v] of Object.entries(stored)) {
      const limits = LIMITS[k as keyof SeasonSettings];
      if (
        limits &&
        typeof v === 'number' &&
        Number.isInteger(v) &&
        v >= limits[0] &&
        v <= limits[1]
      ) {
        out[k as keyof SeasonSettings] = v;
      }
    }
  }
  if (out.spawnsPerCellMax < out.spawnsPerCellMin) out.spawnsPerCellMax = out.spawnsPerCellMin;
  return out;
}

/** Validates a Game Master's overrides strictly (unknown keys and bad values are errors). */
export function parseSettingsOverrides(raw: unknown): Partial<SeasonSettings> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'settings must be an object');
  }
  const out: Partial<SeasonSettings> = {};
  for (const [k, v] of Object.entries(raw)) {
    const limits = LIMITS[k as keyof SeasonSettings];
    if (!limits) throw rpcError(Codes.INVALID_ARGUMENT, `unknown setting ${k}`);
    if (typeof v !== 'number' || !Number.isInteger(v) || v < limits[0] || v > limits[1]) {
      throw rpcError(Codes.INVALID_ARGUMENT, `${k} must be an integer ${limits[0]}-${limits[1]}`);
    }
    out[k as keyof SeasonSettings] = v;
  }
  const merged = { ...DEFAULT_SETTINGS, ...out };
  if (merged.spawnsPerCellMax < merged.spawnsPerCellMin) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'spawnsPerCellMax must be at least spawnsPerCellMin');
  }
  return out;
}

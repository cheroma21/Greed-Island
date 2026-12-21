// Player-vs-player rules (GAME_DESIGN §7). Pure: the RPCs gather the facts, these
// decide. The challenger fights on the engine's 'players' side and the challenged
// player on the 'monsters' side, so a 'victory' outcome means the challenger won.
import type { BattleState } from './battle/engine';
import { nextInt, seedRng } from './battle/rng';
import { emptyResult, type MemberInput, type PartyResult, type Steal } from './encounter';
import type { SeasonSettings } from './settings';

/**
 * Levels are pulled toward each other so a fight between a new and a veteran player
 * stays winnable: each side fights at own + percent% of the gap (50% meets in the middle).
 */
export function blendedLevel(own: number, opponent: number, percent: number): number {
  return Math.max(1, Math.round(own + ((opponent - own) * percent) / 100));
}

export interface StealCandidate {
  key: boolean;
  ref: string;
  cardId: string;
  name: string;
}

/**
 * What the loser can lose: one item they used in this battle that still exists. A Key
 * card spent in the fight is already gone; a Common counts while copies are left.
 * Equipment carried in counts as used.
 */
export function stealCandidates(state: BattleState, combatantId: string): StealCandidate[] {
  const me = state.combatants.find((c) => c.id === combatantId);
  if (!me) return [];
  const used = state.used[combatantId] ?? {};
  const spent = state.spent[combatantId] ?? {};
  const out: StealCandidate[] = [];
  for (const ref of Object.keys(used).sort()) {
    if ((used[ref] ?? 0) <= 0) continue;
    const card = me.deck.find((d) => d.ref === ref);
    const gear = me.equipment.find((e) => e.ref === ref);
    if (card) {
      if (card.key ? (spent[ref] ?? 0) > 0 : card.qty <= 0) continue;
      out.push({ key: card.key, ref, cardId: card.cardId, name: card.name });
    } else if (gear) {
      out.push({ key: gear.key === true, ref, cardId: gear.cardId, name: gear.name });
    }
  }
  return out;
}

export interface PvpResultInput {
  state: BattleState;
  seed: string;
  /** The challenger ('players' side) and the challenged player ('monsters' side). */
  challenger: MemberInput;
  challenged: MemberInput;
  settings: SeasonSettings;
}

/**
 * What a finished PvP battle changes: both players' spent cards, and on a win one random
 * used item from the loser to the winner's Binder. A draw, or a battle closed for
 * inactivity (outcome null here), moves nothing else. PvP pays no XP or currency, so
 * friends can't farm each other.
 */
export function pvpResult(input: PvpResultInput): PartyResult {
  const { state, challenger, challenged, settings } = input;
  const out: PartyResult = {
    members: [emptyResult(state, challenger, settings), emptyResult(state, challenged, settings)],
    spawnId: null,
    lairId: null,
    steal: null,
  };
  let winner: MemberInput;
  let loser: MemberInput;
  if (state.outcome === 'victory') {
    winner = challenger;
    loser = challenged;
  } else if (state.outcome === 'defeat') {
    winner = challenged;
    loser = challenger;
  } else {
    return out;
  }
  const candidates = stealCandidates(state, loser.combatantId);
  if (candidates.length === 0) return out;
  const rng = seedRng(`${input.seed}|steal`);
  const pick = candidates[nextInt(rng, 0, candidates.length - 1)] as StealCandidate;
  const steal: Steal = { from: loser.userId, to: winner.userId, ...pick };
  out.steal = steal;
  return out;
}

/** Deck size by tier, for the pre-battle look at an opponent: counts, never cards. */
export interface TierCounts {
  mythic: number;
  legendary: number;
  epic: number;
  rare: number;
  common: number;
}

export function tierCounts(rows: { tier: string; qty: number }[]): TierCounts {
  const out: TierCounts = { mythic: 0, legendary: 0, epic: 0, rare: 0, common: 0 };
  for (const r of rows) {
    const t = r.tier as keyof TierCounts;
    if (t in out) out[t] += r.qty;
  }
  return out;
}

export interface ChallengeFacts {
  /** Either player is in ghost mode. */
  ghost: boolean;
  /** Either player stands in a zone that blocks PvP. */
  safeZone: boolean;
  /** Minutes since this pair last fought or a challenge was declined, if ever. */
  minutesSinceLast: number | null;
}

/** Why a PvP challenge can't be issued (beyond being together), or null. */
export function challengeBlocker(f: ChallengeFacts, settings: SeasonSettings): string | null {
  if (f.ghost) return 'PvP is off in ghost mode';
  if (f.safeZone) return 'this is a safe zone: no PvP here';
  if (f.minutesSinceLast !== null && f.minutesSinceLast < settings.pvpCooldownMinutes) {
    const wait = Math.max(1, Math.ceil(settings.pvpCooldownMinutes - f.minutesSinceLast));
    return `you two fought recently: try again in ${wait} min`;
  }
  return null;
}

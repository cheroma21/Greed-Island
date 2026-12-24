// Turns database rows into battle combatants, and a finished battle into the ledger
// changes to commit. Pure, so the rules are unit-tested without a database.
import {
  parseCardEffect,
  type MonsterAbility,
  type MonsterTraits,
  type Passive,
  type Stats,
} from './battle/effects';
import type { BattleState, CombatantSetup, DeckCard, Equipment } from './battle/engine';
import { seedRng, nextInt } from './battle/rng';
import { rollLoot, type LootTable, type MonsterRank } from './loot';
import { baseStats, deckSlotsForLevel, levelForXp, xpReward } from './progression';
import type { SeasonSettings } from './settings';

/** One row of the player's Deck: a Key card copy, or a Common stack. */
export interface DeckRow {
  ref: string;
  cardId: string;
  name: string;
  kind: string;
  tier: string;
  qty: number;
  key: boolean;
  battleEffect: unknown;
}

export interface DeckFingerprint {
  keys: string[];
  stacks: Record<string, number>;
}

/** Must match game.deck_fingerprint(): Key copy ids sorted, Common quantities by card. */
export function deckFingerprint(rows: DeckRow[]): DeckFingerprint {
  return {
    keys: rows
      .filter((r) => r.key)
      .map((r) => r.ref)
      .sort(),
    stacks: Object.fromEntries(rows.filter((r) => !r.key).map((r) => [r.cardId, r.qty])),
  };
}

function passiveScore(p: Passive): number {
  return Object.values(p).reduce((n: number, v) => n + Math.max(0, v ?? 0), 0);
}

/**
 * The player's side of a fight. Usable cards come from the Deck; of the weapons and the
 * gear carried, the best of each (by total bonus) is equipped. Cards with no battle
 * effect yet are left out. Content errors in a card's effect also leave it out, rather
 * than blocking the fight. Up to two charms are worn: the ones the player chose, if the
 * Deck holds them.
 */
export function playerCombatant(
  id: string,
  userId: string,
  name: string,
  level: number,
  rows: DeckRow[],
  charms: string[] = [],
): CombatantSetup {
  const deck: DeckCard[] = [];
  const worn: Equipment[] = [];
  const best: Record<'weapon' | 'gear', Equipment | null> = { weapon: null, gear: null };
  for (const row of rows) {
    let effect;
    try {
      effect = parseCardEffect(row.battleEffect, row.kind);
    } catch {
      continue;
    }
    if (effect.active) {
      deck.push({
        ref: row.ref,
        cardId: row.cardId,
        name: row.name,
        kind: row.kind,
        tier: row.tier,
        qty: row.qty,
        key: row.key,
        effect: effect.active,
      });
    }
    if (row.kind === 'charm' && charms.includes(row.ref) && worn.length < 2) {
      worn.push({
        ref: row.ref,
        cardId: row.cardId,
        name: row.name,
        passive: effect.passive ?? {},
        ...(effect.traits && { traits: effect.traits }),
        key: row.key,
      });
    }
    if (effect.passive && (row.kind === 'weapon' || row.kind === 'gear')) {
      const current = best[row.kind];
      if (!current || passiveScore(effect.passive) > passiveScore(current.passive)) {
        best[row.kind] = {
          ref: row.ref,
          cardId: row.cardId,
          name: row.name,
          passive: effect.passive,
          ...(effect.traits && { traits: effect.traits }),
          key: row.key,
        };
      }
    }
  }
  const equipment = [best.weapon, best.gear, ...worn].filter((e): e is Equipment => e !== null);
  return { id, side: 'players', name, level, stats: baseStats(level), userId, deck, equipment };
}

export interface MonsterRow {
  id: string;
  name: string;
  rank: MonsterRank;
  level: number;
  stats: Stats;
  abilities: MonsterAbility[];
  xp: number;
  currencyMin: number;
  currencyMax: number;
  allowsFlee: boolean;
  loot: LootTable | null;
  traits?: MonsterTraits;
}

export function monsterCombatant(id: string, m: MonsterRow): CombatantSetup {
  return {
    id,
    side: 'monsters',
    name: m.name,
    level: m.level,
    stats: m.stats,
    monsterId: m.id,
    abilities: m.abilities,
    allowsFlee: m.allowsFlee && m.rank !== 'boss',
    ...(m.traits && { traits: m.traits }),
  };
}

export interface BattleResult {
  xp: number;
  level: number;
  levelUp: boolean;
  deckSlots: number;
  currency: number;
  consumeKeys: string[];
  consumeStacks: { cardId: string; qty: number }[];
  loot: { cardId: string; qty: number }[];
  keyReward: string | null;
  spawnId: string | null;
  lairId: string | null;
}

export interface ResultInput {
  state: BattleState;
  seed: string;
  playerId: string;
  playerXp: number;
  playerLevel: number;
  monsters: Record<string, MonsterRow>;
  settings: SeasonSettings;
  keyReward: string | null;
  spawnId: string | null;
  lairId: string | null;
}

/** One person in a battle, as the result needs them. */
export interface MemberInput {
  userId: string;
  combatantId: string;
  xp: number;
  level: number;
}

/** What a battle changes for one person. */
export interface MemberResult {
  userId: string;
  xp: number;
  level: number;
  levelUp: boolean;
  deckSlots: number;
  currency: number;
  consumeKeys: string[];
  consumeStacks: { cardId: string; qty: number }[];
  loot: { cardId: string; qty: number }[];
  keyReward: string | null;
}

/** PvP: the one item the loser hands over. */
export interface Steal {
  from: string;
  to: string;
  key: boolean;
  /** Key card: instance id. Common: card id. */
  ref: string;
  cardId: string;
  name: string;
}

/** What game.commit_battle_multi applies. */
export interface PartyResult {
  members: MemberResult[];
  spawnId: string | null;
  lairId: string | null;
  steal: Steal | null;
}

export interface PartyResultInput {
  state: BattleState;
  seed: string;
  members: MemberInput[];
  leaderId: string;
  monsters: Record<string, MonsterRow>;
  settings: SeasonSettings;
  keyReward: string | null;
  spawnId: string | null;
  lairId: string | null;
}

/** The cards one combatant spent: Key copies by instance, Commons by card and count. */
export function spentCards(
  state: BattleState,
  combatantId: string,
): { consumeKeys: string[]; consumeStacks: { cardId: string; qty: number }[] } {
  const me = state.combatants.find((c) => c.id === combatantId);
  const spent = state.spent[combatantId] ?? {};
  const consumeKeys: string[] = [];
  const consumeStacks: { cardId: string; qty: number }[] = [];
  for (const [ref, qty] of Object.entries(spent)) {
    const card = me?.deck.find((d) => d.ref === ref);
    if (!card || qty <= 0) continue;
    if (card.key) consumeKeys.push(ref);
    else consumeStacks.push({ cardId: card.cardId, qty });
  }
  return { consumeKeys, consumeStacks };
}

/** A member's result with only the cards they spent: nobody won anything. */
export function emptyResult(
  state: BattleState,
  member: MemberInput,
  settings: SeasonSettings,
): MemberResult {
  return {
    userId: member.userId,
    xp: 0,
    level: member.level,
    levelUp: false,
    deckSlots: deckSlotsForLevel(member.level, settings),
    currency: 0,
    ...spentCards(state, member.combatantId),
    loot: [],
    keyReward: null,
  };
}

/**
 * What a finished (or abandoned) PvE battle changes for everyone in it. Cards spent are
 * always spent, win or lose; a monster never takes anything else. Victory pays XP and
 * currency to every member who didn't flee, each against their own level; loot drops
 * go to them weighted by contribution, and any Key card reward goes to the leader (or,
 * if the leader fled, the first member still in the fight). Rewards are rolled from
 * their own seed stream, so they don't depend on how the fight went.
 */
export function partyResult(input: PartyResultInput): PartyResult {
  const { state, settings } = input;
  const results = input.members.map((m) => emptyResult(state, m, settings));
  const out: PartyResult = {
    members: results,
    spawnId: input.spawnId,
    lairId: input.lairId,
    steal: null,
  };
  if (state.outcome !== 'victory') return out;

  const fled = new Set(state.combatants.filter((c) => c.fled).map((c) => c.id));
  const eligible = input.members
    .map((m, i) => ({ m, r: results[i] as MemberResult }))
    .filter(({ m }) => !fled.has(m.combatantId));
  if (eligible.length === 0) return out;
  const byCombatant = new Map(eligible.map((e) => [e.m.combatantId, e]));

  const rng = seedRng(`${input.seed}|rewards`);
  const loot = new Map<string, Map<string, number>>();
  for (const c of state.combatants) {
    if (c.side !== 'monsters' || !c.monsterId) continue;
    const mon = input.monsters[c.monsterId];
    if (!mon) continue;
    for (const { m, r } of eligible) r.xp += xpReward(mon.xp, mon.level, m.level);
    for (const { r } of eligible) {
      r.currency += nextInt(rng, mon.currencyMin, Math.max(mon.currencyMin, mon.currencyMax));
    }
    if (mon.loot) {
      const drops = rollLoot(
        rng,
        mon.loot,
        mon.rank,
        mon.level,
        eligible.map(({ m }) => ({
          id: m.combatantId,
          contribution: state.contribution[m.combatantId],
        })),
      );
      for (const d of drops) {
        const who = byCombatant.get(d.to);
        if (!who) continue;
        const mine = loot.get(who.m.userId) ?? new Map<string, number>();
        mine.set(d.cardId, (mine.get(d.cardId) ?? 0) + d.qty);
        loot.set(who.m.userId, mine);
      }
    }
  }
  // Items won with the take command are kept on a win, on top of the drops.
  for (const { m } of eligible) {
    for (const cardId of state.taken?.[m.combatantId] ?? []) {
      const mine = loot.get(m.userId) ?? new Map<string, number>();
      mine.set(cardId, (mine.get(cardId) ?? 0) + 1);
      loot.set(m.userId, mine);
    }
  }
  for (const { m, r } of eligible) {
    r.loot = [...(loot.get(m.userId) ?? new Map<string, number>()).entries()].map(
      ([cardId, qty]) => ({ cardId, qty }),
    );
    r.level = levelForXp(m.xp + r.xp, settings.levelCap);
    r.levelUp = r.level > m.level;
    r.deckSlots = deckSlotsForLevel(r.level, settings);
  }
  if (input.keyReward) {
    const winner = eligible.find(({ m }) => m.userId === input.leaderId) ?? eligible[0];
    if (winner) winner.r.keyReward = input.keyReward;
  }
  return out;
}

/** A solo PvE battle's result: partyResult() for a party of one. */
export function battleResult(input: ResultInput): BattleResult {
  const r = partyResult({
    state: input.state,
    seed: input.seed,
    members: [
      { userId: '', combatantId: input.playerId, xp: input.playerXp, level: input.playerLevel },
    ],
    leaderId: '',
    monsters: input.monsters,
    settings: input.settings,
    keyReward: input.keyReward,
    spawnId: input.spawnId,
    lairId: input.lairId,
  });
  const m = r.members[0] as MemberResult;
  return {
    xp: m.xp,
    level: m.level,
    levelUp: m.levelUp,
    deckSlots: m.deckSlots,
    currency: m.currency,
    consumeKeys: m.consumeKeys,
    consumeStacks: m.consumeStacks,
    loot: m.loot,
    keyReward: input.state.outcome === 'victory' ? input.keyReward : null,
    spawnId: input.spawnId,
    lairId: input.lairId,
  };
}

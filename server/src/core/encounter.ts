// Turns database rows into battle combatants, and a finished battle into the ledger
// changes to commit. Pure, so the rules are unit-tested without a database.
import { parseCardEffect, type MonsterAbility, type Passive, type Stats } from './battle/effects';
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
 * than blocking the fight.
 */
export function playerCombatant(
  id: string,
  userId: string,
  name: string,
  level: number,
  rows: DeckRow[],
): CombatantSetup {
  const deck: DeckCard[] = [];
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
    if (effect.passive && (row.kind === 'weapon' || row.kind === 'gear')) {
      const current = best[row.kind];
      if (!current || passiveScore(effect.passive) > passiveScore(current.passive)) {
        best[row.kind] = {
          ref: row.ref,
          cardId: row.cardId,
          name: row.name,
          passive: effect.passive,
        };
      }
    }
  }
  const equipment = [best.weapon, best.gear].filter((e): e is Equipment => e !== null);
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

/**
 * What a finished (or abandoned) battle changes. Cards spent are always spent, win or
 * lose; XP, currency, loot and any Key card reward come only with victory. Loot is
 * rolled from its own seed stream, so it doesn't depend on how the fight went.
 */
export function battleResult(input: ResultInput): BattleResult {
  const { state, playerId } = input;
  const me = state.combatants.find((c) => c.id === playerId);
  const spent = state.spent[playerId] ?? {};
  const consumeKeys: string[] = [];
  const consumeStacks: { cardId: string; qty: number }[] = [];
  for (const [ref, qty] of Object.entries(spent)) {
    const card = me?.deck.find((d) => d.ref === ref);
    if (!card || qty <= 0) continue;
    if (card.key) consumeKeys.push(ref);
    else consumeStacks.push({ cardId: card.cardId, qty });
  }

  const result: BattleResult = {
    xp: 0,
    level: input.playerLevel,
    levelUp: false,
    deckSlots: deckSlotsForLevel(input.playerLevel, input.settings),
    currency: 0,
    consumeKeys,
    consumeStacks,
    loot: [],
    keyReward: null,
    spawnId: input.spawnId,
    lairId: input.lairId,
  };
  if (state.outcome !== 'victory') return result;

  const rng = seedRng(`${input.seed}|rewards`);
  const loot = new Map<string, number>();
  for (const c of state.combatants) {
    if (c.side !== 'monsters' || !c.monsterId) continue;
    const m = input.monsters[c.monsterId];
    if (!m) continue;
    result.xp += xpReward(m.xp, m.level, input.playerLevel);
    result.currency += nextInt(rng, m.currencyMin, Math.max(m.currencyMin, m.currencyMax));
    if (m.loot) {
      const drops = rollLoot(rng, m.loot, m.rank, m.level, [
        { id: playerId, contribution: state.contribution[playerId] },
      ]);
      for (const d of drops) loot.set(d.cardId, (loot.get(d.cardId) ?? 0) + d.qty);
    }
  }
  result.loot = [...loot.entries()].map(([cardId, qty]) => ({ cardId, qty }));
  result.level = levelForXp(input.playerXp + result.xp, input.settings.levelCap);
  result.levelUp = result.level > input.playerLevel;
  result.deckSlots = deckSlotsForLevel(result.level, input.settings);
  result.keyReward = input.keyReward;
  return result;
}

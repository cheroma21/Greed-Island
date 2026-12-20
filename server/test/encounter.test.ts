import { describe, expect, it } from 'vitest';
import { act, startBattle, type BattleState } from '../src/core/battle/engine';
import {
  battleResult,
  deckFingerprint,
  monsterCombatant,
  playerCombatant,
  type DeckRow,
  type MonsterRow,
} from '../src/core/encounter';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { xpForLevel } from '../src/core/progression';

const potion: DeckRow = {
  ref: 'card-potion',
  cardId: 'card-potion',
  name: 'Test Potion',
  kind: 'consumable',
  tier: 'common',
  qty: 3,
  key: false,
  battleEffect: { active: { target: 'self', parts: [{ kind: 'heal', power: 20 }] } },
};
const nova: DeckRow = {
  ref: 'inst-1',
  cardId: 'card-nova',
  name: 'Test Card 005',
  kind: 'key',
  tier: 'mythic',
  qty: 1,
  key: true,
  battleEffect: {
    active: { target: 'all_enemies', parts: [{ kind: 'damage', power: 300, stat: 'mag' }] },
  },
};
const weapon = (ref: string, atk: number): DeckRow => ({
  ref,
  cardId: ref,
  name: `Test Blade ${atk}`,
  kind: 'weapon',
  tier: 'common',
  qty: 1,
  key: false,
  battleEffect: { passive: { atk } },
});

const monster: MonsterRow = {
  id: 'mon-1',
  name: 'Test Monster',
  rank: 'normal',
  level: 1,
  stats: { hp: 30, mp: 0, atk: 5, def: 2, mag: 0, res: 0, spd: 1 },
  abilities: [],
  xp: 40,
  currencyMin: 5,
  currencyMax: 5,
  allowsFlee: true,
  loot: { rolls: 1, entries: [{ cardId: 'card-potion', weight: 1, min: 2, max: 2 }] },
};

describe('playerCombatant', () => {
  it('includes usable cards and equips the best weapon only', () => {
    const skin: DeckRow = {
      ...potion,
      ref: 'skin',
      cardId: 'skin',
      kind: 'skin',
      battleEffect: {},
    };
    const broken: DeckRow = {
      ...potion,
      ref: 'bad',
      cardId: 'bad',
      battleEffect: { active: { target: 'x' } },
    };
    const p = playerCombatant('p1', 'u1', 'You', 3, [
      potion,
      nova,
      weapon('w1', 4),
      weapon('w2', 9),
      skin,
      broken,
    ]);
    expect(p.deck?.map((d) => d.ref)).toEqual(['card-potion', 'inst-1']);
    expect(p.equipment?.map((e) => e.ref)).toEqual(['w2']);
    expect(p.level).toBe(3);
  });

  it('fingerprints the Deck like the database does', () => {
    expect(deckFingerprint([potion, { ...nova, ref: 'b' }, { ...nova, ref: 'a' }])).toEqual({
      keys: ['a', 'b'],
      stacks: { 'card-potion': 3 },
    });
  });

  it('makes bosses inescapable', () => {
    expect(monsterCombatant('m1', { ...monster, rank: 'boss' }).allowsFlee).toBe(false);
    expect(monsterCombatant('m1', monster).allowsFlee).toBe(true);
  });
});

function battle(rows: DeckRow[]): BattleState {
  return startBattle('seed', [
    playerCombatant('p1', 'u1', 'You', 1, rows),
    monsterCombatant('m1', monster),
  ]).state;
}

describe('battleResult', () => {
  const base = {
    seed: 'seed',
    playerId: 'p1',
    playerXp: 0,
    playerLevel: 1,
    monsters: { 'mon-1': monster },
    settings: DEFAULT_SETTINGS,
    keyReward: null,
    spawnId: '1.9vk1mq2.0',
    lairId: null,
  };

  it('spends used cards and rewards a victory', () => {
    let state = battle([potion, nova]);
    state = act(state, 'p1', { type: 'card', ref: 'card-potion' }).state;
    state = act(state, 'p1', { type: 'card', ref: 'inst-1' }).state;
    expect(state.outcome).toBe('victory');
    const r = battleResult({ ...base, state });
    expect(r.consumeKeys).toEqual(['inst-1']);
    expect(r.consumeStacks).toEqual([{ cardId: 'card-potion', qty: 1 }]);
    expect(r).toMatchObject({
      xp: 40,
      currency: 5,
      loot: [{ cardId: 'card-potion', qty: 2 }],
      spawnId: '1.9vk1mq2.0',
    });
  });

  it('levels up and grows Deck slots', () => {
    let state = battle([nova]);
    state = act(state, 'p1', { type: 'card', ref: 'inst-1' }).state;
    const r = battleResult({ ...base, state, playerXp: xpForLevel(3) - 10, playerLevel: 2 });
    expect(r).toMatchObject({ level: 3, levelUp: true, deckSlots: 13 });
  });

  it('gives nothing but still spends cards when fleeing or losing', () => {
    let state = battle([potion]);
    state = act(state, 'p1', { type: 'card', ref: 'card-potion' }).state;
    state = { ...state, outcome: 'fled' };
    const r = battleResult({ ...base, state, keyReward: 'card-x' });
    expect(r).toMatchObject({
      xp: 0,
      currency: 0,
      loot: [],
      keyReward: null,
      consumeStacks: [{ cardId: 'card-potion', qty: 1 }],
    });
  });

  it('passes the Key card reward through on victory', () => {
    let state = battle([nova]);
    state = act(state, 'p1', { type: 'card', ref: 'inst-1' }).state;
    expect(
      battleResult({ ...base, state, keyReward: 'card-x', spawnId: null, lairId: 'lair-1' }),
    ).toMatchObject({
      keyReward: 'card-x',
      lairId: 'lair-1',
    });
  });
});

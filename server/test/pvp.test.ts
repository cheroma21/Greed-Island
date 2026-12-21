import { describe, expect, it } from 'vitest';
import {
  act,
  ActionError,
  MAX_ROUNDS,
  startBattle,
  type BattleState,
  type CombatantSetup,
} from '../src/core/battle/engine';
import { battleView } from '../src/core/battle/view';
import {
  monsterCombatant,
  partyResult,
  playerCombatant,
  type DeckRow,
  type MonsterRow,
} from '../src/core/encounter';
import {
  blendedLevel,
  challengeBlocker,
  pvpResult,
  stealCandidates,
  tierCounts,
} from '../src/core/pvp';
import { DEFAULT_SETTINGS } from '../src/core/settings';

const potion: DeckRow = {
  ref: 'card-potion',
  cardId: 'card-potion',
  name: 'Test Potion',
  kind: 'consumable',
  tier: 'common',
  qty: 1,
  key: false,
  battleEffect: { active: { target: 'self', parts: [{ kind: 'heal', power: 5 }] } },
};
const bolt: DeckRow = {
  ref: 'inst-bolt',
  cardId: 'card-bolt',
  name: 'Test Card 042',
  kind: 'key',
  tier: 'epic',
  qty: 1,
  key: true,
  battleEffect: {
    active: { target: 'enemy', parts: [{ kind: 'damage', power: 20, stat: 'mag' }] },
  },
};
const blade: DeckRow = {
  ref: 'inst-blade',
  cardId: 'card-blade',
  name: 'Test Card 077',
  kind: 'weapon',
  tier: 'rare',
  qty: 1,
  key: true,
  battleEffect: { passive: { atk: 3 } },
};
const monster: MonsterRow = {
  id: 'mon-1',
  name: 'Test Monster',
  rank: 'normal',
  level: 1,
  stats: { hp: 1, mp: 0, atk: 1, def: 0, mag: 0, res: 0, spd: 1 },
  abilities: [],
  xp: 40,
  currencyMin: 5,
  currencyMax: 5,
  allowsFlee: true,
  loot: { rolls: 3, entries: [{ cardId: 'card-loot', weight: 1, min: 1, max: 1 }] },
};

function duel(a: DeckRow[], b: DeckRow[], seed = 'seed'): BattleState {
  const setups: CombatantSetup[] = [
    { ...playerCombatant('p:a', 'a', 'Ana', 5, a), allowsFlee: false },
    { ...playerCombatant('p:b', 'b', 'Ben', 5, b), side: 'monsters', allowsFlee: false },
  ];
  return startBattle(seed, setups, 'pvp').state;
}

/** Plays the duel with basic attacks until it ends. */
function fight(state: BattleState): BattleState {
  let s = state;
  while (!s.outcome && s.awaiting) s = act(s, s.awaiting, { type: 'attack' }).state;
  return s;
}

describe('PvP engine', () => {
  it('waits for both people and lets nobody flee', () => {
    const s = duel([], []);
    expect(s.mode).toBe('pvp');
    expect(['p:a', 'p:b']).toContain(s.awaiting);
    expect(() => act(s, s.awaiting as string, { type: 'flee' })).toThrow(ActionError);
  });

  it('needs people on both sides', () => {
    expect(() =>
      startBattle(
        'seed',
        [playerCombatant('p:a', 'a', 'Ana', 1, []), monsterCombatant('m', monster)],
        'pvp',
      ),
    ).toThrow(ActionError);
  });

  it('ends in a draw at the round limit', () => {
    let s = duel([], []);
    while (!s.outcome && s.awaiting) s = act(s, s.awaiting, { type: 'defend' }).state;
    expect(s.outcome).toBe('draw');
    expect(s.round).toBe(MAX_ROUNDS);
  });

  it('shows each player the fight from their own side', () => {
    const s = fight(duel([], []));
    const a = battleView(s, 'p:a', []);
    const b = battleView(s, 'p:b', []);
    expect(a.mode).toBe('pvp');
    expect(a.combatants.find((c) => c.you)?.side).toBe('players');
    expect(b.combatants.find((c) => c.you)?.side).toBe('players');
    expect(b.combatants.find((c) => !c.you)?.side).toBe('monsters');
    expect(new Set([a.outcome, b.outcome])).toEqual(new Set(['victory', 'defeat']));
    expect(a.canFlee).toBe(false);
  });
});

describe('blendedLevel', () => {
  it('pulls levels toward each other', () => {
    expect(blendedLevel(2, 20, 50)).toBe(11);
    expect(blendedLevel(20, 2, 50)).toBe(11);
    expect(blendedLevel(2, 20, 0)).toBe(2);
    expect(blendedLevel(2, 20, 100)).toBe(20);
    expect(blendedLevel(1, 1, 50)).toBe(1);
  });
});

describe('stealCandidates', () => {
  it('offers used items still owned: not spent Key cards or used-up Commons', () => {
    let s = duel([potion, bolt, blade], []);
    // Let Ana use both cards on her turns, then check what she could lose.
    for (let i = 0; i < 6 && !s.outcome; i += 1) {
      const who = s.awaiting as string;
      if (who === 'p:a' && !s.used['p:a']?.['card-potion']) {
        s = act(s, who, { type: 'card', ref: 'card-potion' }).state;
      } else if (who === 'p:a' && !s.used['p:a']?.['inst-bolt']) {
        s = act(s, who, { type: 'card', ref: 'inst-bolt', target: 'p:b' }).state;
      } else {
        s = act(s, who, { type: 'defend' }).state;
      }
    }
    // The potion (qty 1) is used up; the bolt is spent on use only if its effect says so.
    const refs = stealCandidates(s, 'p:a').map((c) => c.ref);
    expect(refs).toContain('inst-blade');
    expect(refs).not.toContain('card-potion');
    const boltSpent = (s.spent['p:a']?.['inst-bolt'] ?? 0) > 0;
    expect(refs.includes('inst-bolt')).toBe(!boltSpent);
    expect(stealCandidates(s, 'p:a').find((c) => c.ref === 'inst-blade')?.key).toBe(true);
  });

  it('is empty for a player who carried nothing', () => {
    expect(stealCandidates(duel([], []), 'p:b')).toEqual([]);
  });
});

describe('pvpResult', () => {
  const challenger = { userId: 'a', combatantId: 'p:a', xp: 0, level: 5 };
  const challenged = { userId: 'b', combatantId: 'p:b', xp: 0, level: 5 };

  it('hands one used item from the loser to the winner, and nothing else', () => {
    for (const seed of ['s1', 's2', 's3', 's4']) {
      const s = fight(
        duel(
          [blade],
          [blade].map((r) => ({ ...r, ref: 'inst-blade-b' })),
          seed,
        ),
      );
      const r = pvpResult({ state: s, seed, challenger, challenged, settings: DEFAULT_SETTINGS });
      const loser = s.outcome === 'victory' ? 'b' : 'a';
      expect(r.steal?.from).toBe(loser);
      expect(r.steal?.to).toBe(loser === 'a' ? 'b' : 'a');
      expect(r.steal?.ref).toBe(loser === 'a' ? 'inst-blade' : 'inst-blade-b');
      expect(r.members.every((m) => m.xp === 0 && m.currency === 0 && m.loot.length === 0)).toBe(
        true,
      );
    }
  });

  it('moves nothing on a draw or a timed-out battle', () => {
    const s = fight(duel([blade], []));
    for (const outcome of ['draw', null] as const) {
      const r = pvpResult({
        state: { ...s, outcome },
        seed: 'x',
        challenger,
        challenged,
        settings: DEFAULT_SETTINGS,
      });
      expect(r.steal).toBeNull();
    }
  });
});

describe('partyResult', () => {
  const members = [
    { userId: 'a', combatantId: 'p:a', xp: 0, level: 1 },
    { userId: 'b', combatantId: 'p:b', xp: 0, level: 1 },
  ];
  function partyBattle(): BattleState {
    let s = startBattle('seed', [
      playerCombatant('p:a', 'a', 'Ana', 1, []),
      playerCombatant('p:b', 'b', 'Ben', 1, []),
      monsterCombatant('m1', monster),
    ]).state;
    while (!s.outcome && s.awaiting) s = act(s, s.awaiting, { type: 'attack' }).state;
    return s;
  }

  it('pays every member, gives the Key card to the leader and shares the loot', () => {
    const s = partyBattle();
    expect(s.outcome).toBe('victory');
    const r = partyResult({
      state: s,
      seed: 'seed',
      members,
      leaderId: 'b',
      monsters: { 'mon-1': monster },
      settings: DEFAULT_SETTINGS,
      keyReward: 'card-key',
      spawnId: 'spawn',
      lairId: null,
    });
    expect(r.members.map((m) => m.xp)).toEqual([40, 40]);
    expect(r.members.map((m) => m.currency)).toEqual([5, 5]);
    expect(r.members.map((m) => m.keyReward)).toEqual([null, 'card-key']);
    expect(r.members.flatMap((m) => m.loot).reduce((n, l) => n + l.qty, 0)).toBe(3);
    expect(r.steal).toBeNull();
  });

  it('pays nobody who fled, and nothing on a loss', () => {
    const s = partyBattle();
    const fled: BattleState = {
      ...s,
      combatants: s.combatants.map((c) => (c.id === 'p:b' ? { ...c, fled: true } : c)),
    };
    const input = {
      seed: 'seed',
      members,
      leaderId: 'b',
      monsters: { 'mon-1': monster },
      settings: DEFAULT_SETTINGS,
      keyReward: 'card-key',
      spawnId: null,
      lairId: null,
    };
    const r = partyResult({ ...input, state: fled });
    expect(r.members.map((m) => m.xp)).toEqual([40, 0]);
    // The leader fled, so the Key card goes to the member still in the fight.
    expect(r.members.map((m) => m.keyReward)).toEqual(['card-key', null]);
    const lost = partyResult({ ...input, state: { ...s, outcome: 'defeat' } });
    expect(lost.members.every((m) => m.xp === 0 && m.keyReward === null)).toBe(true);
  });
});

describe('tierCounts and challengeBlocker', () => {
  it('counts Deck cards by tier', () => {
    expect(
      tierCounts([
        { tier: 'mythic', qty: 1 },
        { tier: 'common', qty: 4 },
        { tier: 'common', qty: 2 },
        { tier: 'bogus', qty: 9 },
      ]),
    ).toEqual({ mythic: 1, legendary: 0, epic: 0, rare: 0, common: 6 });
  });

  it('blocks ghosts, safe zones and pairs in their cooldown', () => {
    const ok = { ghost: false, safeZone: false, minutesSinceLast: null };
    expect(challengeBlocker(ok, DEFAULT_SETTINGS)).toBeNull();
    expect(challengeBlocker({ ...ok, ghost: true }, DEFAULT_SETTINGS)).toMatch(/ghost/);
    expect(challengeBlocker({ ...ok, safeZone: true }, DEFAULT_SETTINGS)).toMatch(/safe zone/);
    expect(challengeBlocker({ ...ok, minutesSinceLast: 10 }, DEFAULT_SETTINGS)).toMatch(/50 min/);
    expect(challengeBlocker({ ...ok, minutesSinceLast: 61 }, DEFAULT_SETTINGS)).toBeNull();
  });
});

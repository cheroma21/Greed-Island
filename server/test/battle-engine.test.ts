import { describe, expect, it } from 'vitest';
import type { ActiveEffect, Stats } from '../src/core/battle/effects';
import {
  act,
  actTimeout,
  ActionError,
  MAX_ROUNDS,
  startBattle,
  type BattleState,
  type CombatantSetup,
  type DeckCard,
} from '../src/core/battle/engine';
import { battleView } from '../src/core/battle/view';

const stats = (o: Partial<Stats> = {}): Stats => ({
  hp: 60,
  mp: 20,
  atk: 12,
  def: 8,
  mag: 10,
  res: 8,
  spd: 10,
  ...o,
});

function card(
  ref: string,
  effect: Partial<ActiveEffect> & Pick<ActiveEffect, 'parts'>,
  qty = 1,
): DeckCard {
  return {
    ref,
    cardId: `def-${ref}`,
    name: `Test ${ref}`,
    kind: 'consumable',
    tier: 'common',
    qty,
    key: false,
    effect: { target: 'self', mpCost: 0, consume: true, ...effect },
  };
}

function player(o: Partial<CombatantSetup> = {}): CombatantSetup {
  return {
    id: 'p1',
    side: 'players',
    name: 'You',
    level: 1,
    stats: stats({ spd: 20 }),
    userId: 'u1',
    ...o,
  };
}

function monster(o: Partial<CombatantSetup> = {}): CombatantSetup {
  return {
    id: 'm1',
    side: 'monsters',
    name: 'Test Monster',
    level: 1,
    stats: stats({ spd: 5 }),
    ...o,
  };
}

function hp(state: BattleState, id: string): number {
  return state.combatants.find((c) => c.id === id)?.hp ?? -1;
}

/** Attacks the first living monster until the battle ends. */
function fight(state: BattleState): BattleState {
  let s = state;
  while (!s.outcome) {
    const target = s.combatants.find((c) => c.side === 'monsters' && c.alive)?.id ?? 'm1';
    s = act(s, s.awaiting ?? 'p1', { type: 'attack', target }).state;
  }
  return s;
}

describe('startBattle', () => {
  it('waits for the faster player before anyone acts', () => {
    const { state, events } = startBattle('seed', [player(), monster()]);
    expect(state.awaiting).toBe('p1');
    expect(events).toEqual([
      { type: 'round', round: 1 },
      { type: 'turn', actor: 'p1' },
    ]);
  });

  it('lets a faster monster strike first', () => {
    const { state, events } = startBattle('seed', [
      player({ stats: stats({ spd: 5 }) }),
      monster({ stats: stats({ spd: 30 }) }),
    ]);
    expect(events.some((e) => e.type === 'attack' && e.actor === 'm1')).toBe(true);
    expect(hp(state, 'p1')).toBeLessThan(60);
    expect(state.awaiting).toBe('p1');
  });

  it('needs both sides and unique ids', () => {
    expect(() => startBattle('s', [player()])).toThrow(ActionError);
    expect(() => startBattle('s', [player(), monster({ id: 'p1' })])).toThrow(/duplicate/);
  });
});

describe('determinism', () => {
  it('replays identically from the same seed and actions', () => {
    const run = (seed: string) => {
      const all: unknown[] = [];
      let { state, events } = startBattle(seed, [player(), monster()]);
      all.push(events);
      while (!state.outcome) {
        ({ state, events } = act(state, 'p1', { type: 'attack', target: 'm1' }));
        all.push(events);
      }
      return { state, all };
    };
    expect(run('abc')).toEqual(run('abc'));
    expect(JSON.stringify(run('abc').all)).not.toEqual(JSON.stringify(run('xyz').all));
  });

  it('never mutates the previous state', () => {
    const { state } = startBattle('s', [player(), monster()]);
    const before = JSON.stringify(state);
    act(state, 'p1', { type: 'attack', target: 'm1' });
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('attacks and outcomes', () => {
  it('deals damage, credits contribution and wins', () => {
    const start = startBattle('s', [player(), monster({ stats: stats({ hp: 30, spd: 5 }) })]).state;
    const after = act(start, 'p1', { type: 'attack', target: 'm1' });
    const dmg = after.events.find((e) => e.type === 'damage' && e.source === 'p1');
    expect(dmg && dmg.type === 'damage' && dmg.amount).toBeGreaterThan(0);
    const end = fight(after.state);
    expect(end.outcome).toBe('victory');
    expect(end.contribution.p1?.damage).toBe(30);
  });

  it('ends in defeat when the player falls', () => {
    const start = startBattle('s', [
      player({ stats: stats({ hp: 5, spd: 20 }) }),
      monster({ stats: stats({ atk: 80, spd: 5 }) }),
    ]).state;
    const end = fight(start);
    expect(end.outcome).toBe('defeat');
  });

  it('rejects invalid actions', () => {
    const { state } = startBattle('s', [player(), monster()]);
    expect(() => act(state, 'm1', { type: 'defend' })).toThrow(/not your turn/);
    expect(() => act(state, 'p1', { type: 'attack', target: 'p1' })).toThrow(/choose an enemy/);
    expect(() => act(state, 'p1', { type: 'attack', target: 'nobody' })).toThrow(ActionError);
    expect(() => act(state, 'p1', { type: 'card', ref: 'missing' })).toThrow(/not in your Deck/);
    const over = fight(state);
    expect(() => act(over, 'p1', { type: 'defend' })).toThrow(/over/);
  });

  it('halves damage while defending and counts it as prevented', () => {
    const setups = [
      player({ stats: stats({ spd: 20 }) }),
      monster({ stats: stats({ atk: 40, spd: 5 }) }),
    ];
    const { state } = startBattle('d', setups);
    const defended = act(state, 'p1', { type: 'defend' });
    const hit = defended.events.find((e) => e.type === 'damage' && e.target === 'p1');
    expect(hit).toBeDefined();
    expect(defended.state.contribution.p1?.prevented).toBeGreaterThan(0);
  });

  it('ends long fights in defeat after the round limit', () => {
    let { state } = startBattle('r', [
      player({ stats: stats({ hp: 99999, spd: 20 }) }),
      monster({ stats: stats({ hp: 99999, atk: 0, spd: 5 }) }),
    ]);
    while (!state.outcome) state = actTimeout(state).state;
    expect(state.outcome).toBe('defeat');
    expect(state.round).toBe(MAX_ROUNDS);
  });
});

describe('cards', () => {
  it('spends consumables and records usage', () => {
    const potion = card(
      'potion',
      { target: 'self', parts: [{ kind: 'heal', power: 20, revive: false }] },
      2,
    );
    let { state } = startBattle('c', [
      player({ deck: [potion] }),
      monster({ stats: stats({ atk: 30, spd: 30 }) }),
    ]);
    const hurt = hp(state, 'p1');
    expect(hurt).toBeLessThan(60);
    const r = act(state, 'p1', { type: 'card', ref: 'potion' });
    state = r.state;
    expect(r.events.find((e) => e.type === 'heal')).toMatchObject({ target: 'p1' });
    const me = state.combatants.find((c) => c.id === 'p1');
    expect(me?.deck[0]?.qty).toBe(1);
    expect(state.spent.p1).toEqual({ potion: 1 });
    expect(state.used.p1).toEqual({ potion: 1 });
    expect(state.contribution.p1?.healing).toBeGreaterThan(0);
  });

  it('reuses spells for MP and refuses without enough MP', () => {
    const bolt = card('bolt', {
      target: 'enemy',
      mpCost: 8,
      consume: false,
      parts: [{ kind: 'damage', power: 15, stat: 'mag' }],
    });
    let { state } = startBattle('m', [
      player({ deck: [bolt] }),
      monster({ stats: stats({ hp: 9999, atk: 1, spd: 5 }) }),
    ]);
    state = act(state, 'p1', { type: 'card', ref: 'bolt', target: 'm1' }).state;
    state = act(state, 'p1', { type: 'card', ref: 'bolt', target: 'm1' }).state;
    const me = state.combatants.find((c) => c.id === 'p1');
    expect(me?.mp).toBe(4);
    expect(me?.deck[0]?.qty).toBe(1);
    expect(state.used.p1).toEqual({ bolt: 2 });
    expect(state.spent.p1).toBeUndefined();
    expect(() => act(state, 'p1', { type: 'card', ref: 'bolt', target: 'm1' })).toThrow(/MP/);
  });

  it('spends Key cards', () => {
    const key: DeckCard = {
      ...card('inst-1', {
        target: 'all_enemies',
        parts: [{ kind: 'damage', power: 200, stat: 'mag' }],
      }),
      key: true,
      kind: 'key',
      tier: 'mythic',
    };
    const { state } = startBattle('k', [player({ deck: [key] }), monster(), monster({ id: 'm2' })]);
    const r = act(state, 'p1', { type: 'card', ref: 'inst-1' });
    expect(r.state.spent.p1).toEqual({ 'inst-1': 1 });
    expect(r.state.outcome).toBe('victory');
  });

  it('targets the only enemy left when none is chosen, else asks', () => {
    const bolt = card('bolt', {
      target: 'enemy',
      parts: [{ kind: 'damage', power: 5, stat: 'mag' }],
    });
    const one = startBattle('t', [player({ deck: [bolt] }), monster()]).state;
    expect(act(one, 'p1', { type: 'attack' }).events[0]).toMatchObject({ target: 'm1' });
    const two = startBattle('t', [
      player({ deck: [bolt] }),
      monster(),
      monster({ id: 'm2' }),
    ]).state;
    expect(() => act(two, 'p1', { type: 'card', ref: 'bolt' })).toThrow(/choose an enemy/);
    expect(() => act(two, 'p1', { type: 'attack' })).toThrow(/choose an enemy/);
  });
});

describe('statuses', () => {
  it('poison ticks and can finish a monster', () => {
    const venom = card('venom', {
      target: 'enemy',
      parts: [{ kind: 'status', status: { type: 'poison', turns: 5, chance: 1, potency: 15 } }],
    });
    let { state } = startBattle('p', [
      player({ deck: [venom] }),
      monster({ stats: stats({ hp: 30, atk: 0, spd: 5 }) }),
    ]);
    state = act(state, 'p1', { type: 'card', ref: 'venom', target: 'm1' }).state;
    expect(hp(state, 'm1')).toBe(15);
    state = act(state, 'p1', { type: 'defend' }).state;
    expect(state.outcome).toBe('victory');
  });

  it('stun skips the next turn', () => {
    const daze = card('daze', {
      target: 'enemy',
      parts: [{ kind: 'status', status: { type: 'stun', turns: 1, chance: 1, potency: 0 } }],
    });
    const { state } = startBattle('st', [player({ deck: [daze] }), monster()]);
    const r = act(state, 'p1', { type: 'card', ref: 'daze', target: 'm1' });
    expect(r.events).toContainEqual({ type: 'stunned', actor: 'm1' });
    expect(r.events.some((e) => e.type === 'attack' && e.actor === 'm1')).toBe(false);
  });

  it('silence blocks MP cards', () => {
    const bolt = card('bolt', {
      target: 'enemy',
      mpCost: 2,
      consume: false,
      parts: [{ kind: 'damage', power: 5, stat: 'mag' }],
    });
    const hush = {
      name: 'Hush',
      weight: 100,
      effect: {
        target: 'enemy' as const,
        mpCost: 0,
        consume: false,
        parts: [
          {
            kind: 'status' as const,
            status: { type: 'silence' as const, turns: 3, chance: 1, potency: 0 },
          },
        ],
      },
    };
    const { state } = startBattle('si', [
      player({ deck: [bolt], stats: stats({ spd: 5 }) }),
      monster({ abilities: [hush], stats: stats({ spd: 30 }) }),
    ]);
    expect(state.combatants.find((c) => c.id === 'p1')?.statuses.map((s) => s.type)).toContain(
      'silence',
    );
    expect(() => act(state, 'p1', { type: 'card', ref: 'bolt', target: 'm1' })).toThrow(/silenced/);
  });

  it('shields absorb damage', () => {
    const ward = card('ward', {
      target: 'self',
      parts: [{ kind: 'shield', amount: 500, turns: 3 }],
    });
    const { state } = startBattle('sh', [
      player({ deck: [ward] }),
      monster({ stats: stats({ atk: 30, spd: 5 }) }),
    ]);
    const r = act(state, 'p1', { type: 'card', ref: 'ward' });
    const hit = r.events.find((e) => e.type === 'damage' && e.target === 'p1');
    expect(hit).toMatchObject({ amount: 0 });
    expect(hp(r.state, 'p1')).toBe(60);
  });
});

describe('fleeing', () => {
  it('can succeed against ordinary monsters', () => {
    let { state } = startBattle('f', [player({ stats: stats({ spd: 60 }) }), monster()]);
    while (!state.outcome) state = act(state, 'p1', { type: 'flee' }).state;
    expect(state.outcome).toBe('fled');
  });

  it('is impossible against a boss', () => {
    const { state } = startBattle('f', [player(), monster({ allowsFlee: false })]);
    expect(() => act(state, 'p1', { type: 'flee' })).toThrow(/no escape/);
    expect(battleView(state, 'p1', []).canFlee).toBe(false);
  });
});

describe('equipment and AI', () => {
  it('applies passives and counts equipment as used', () => {
    const sword = {
      ref: 'sword',
      cardId: 'def-sword',
      name: 'Test Sword',
      passive: { atk: 20, hp: 40 },
    };
    const { state } = startBattle('e', [player({ equipment: [sword] }), monster()]);
    const me = state.combatants.find((c) => c.id === 'p1');
    expect(me?.max.atk).toBe(32);
    expect(me?.hp).toBe(100);
    expect(state.used.p1).toEqual({ sword: 1 });
  });

  it('monsters heal only when hurt', () => {
    const mend = {
      name: 'Mend',
      weight: 50,
      effect: {
        target: 'self' as const,
        mpCost: 0,
        consume: false,
        parts: [{ kind: 'heal' as const, power: 10, revive: false }],
      },
    };
    const healthy = startBattle('ai', [
      player({ stats: stats({ spd: 5 }) }),
      monster({ abilities: [mend], stats: stats({ spd: 30 }) }),
    ]);
    expect(healthy.events.some((e) => e.type === 'ability')).toBe(false);

    let { state } = startBattle('ai2', [
      player({ stats: stats({ atk: 40, spd: 20 }) }),
      monster({ abilities: [mend], stats: stats({ hp: 200, spd: 5 }) }),
    ]);
    let healed = false;
    for (let i = 0; i < 10 && !state.outcome; i++) {
      const r = act(state, 'p1', { type: 'attack', target: 'm1' });
      if (r.events.some((e) => e.type === 'ability' && e.name === 'Mend')) healed = true;
      state = r.state;
    }
    expect(healed).toBe(true);
  });
});

describe('battleView', () => {
  it('shows the viewer their own cards and nothing secret', () => {
    const potion = card('potion', {
      target: 'self',
      parts: [{ kind: 'heal', power: 20, revive: false }],
    });
    const { state, events } = startBattle('v', [player({ deck: [potion] }), monster()]);
    const view = battleView(state, 'p1', events);
    expect(view.yourTurn).toBe(true);
    expect(view.yourCards.map((c) => c.ref)).toEqual(['potion']);
    expect(JSON.stringify(view)).not.toContain('"rng"');
    expect(view.combatants.find((c) => c.id === 'p1')?.you).toBe(true);
    expect(battleView(state, 'someone-else', []).yourCards).toEqual([]);
  });
});

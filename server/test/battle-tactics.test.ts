import { describe, expect, it } from 'vitest';
import {
  act,
  parseAction,
  startBattle,
  type BattleEvent,
  type BattleState,
  type CombatantSetup,
  type Command,
  type PlayerAction,
} from '../src/core/battle/engine';
import {
  parseCardEffect,
  type ActiveEffect,
  type MonsterTraits,
  type StatusType,
  type Trait,
} from '../src/core/battle/effects';
import { battleView } from '../src/core/battle/view';
import { playerCombatant } from '../src/core/encounter';
import { stealCandidates } from '../src/core/pvp';
import { readySkills, study, studyPoints, type Spirit } from '../src/core/spirits';

const ALL: Command[] = ['row', 'charge', 'take', 'absorb', 'echo', 'summon', 'surge'];
const stats = { hp: 400, mp: 50, atk: 20, def: 10, mag: 20, res: 10, spd: 20 };
const bolt: ActiveEffect = {
  target: 'enemy',
  mpCost: 6,
  consume: false,
  parts: [{ kind: 'damage', power: 10, stat: 'mag', element: 'fire' }],
};
const card = (ref: string, effect: ActiveEffect, innate = false) => ({
  ref,
  cardId: ref,
  name: ref,
  kind: 'spell',
  tier: 'common',
  qty: 1,
  key: false,
  effect,
  ...(innate && { innate }),
});
const hero = (o: Partial<CombatantSetup> = {}, traits: Trait[] = []): CombatantSetup => ({
  id: 'p',
  side: 'players',
  name: 'P',
  level: 5,
  stats,
  userId: 'u',
  commands: ALL,
  row: 'front',
  deck: [card('bolt', bolt)],
  equipment: traits.length ? [{ ref: 'c', cardId: 'c', name: 'Charm', passive: {}, traits }] : [],
  ...o,
});
const foe = (traits: MonsterTraits = {}, o: Partial<CombatantSetup> = {}): CombatantSetup => ({
  id: 'm',
  side: 'monsters',
  name: 'M',
  level: 5,
  stats: { ...stats, spd: 5 },
  monsterId: 'm',
  traits,
  ...o,
});
const who = (s: BattleState, id: string) => {
  const c = s.combatants.find((x) => x.id === id);
  if (!c) throw new Error(id);
  return c;
};
const dealt = (events: BattleEvent[], target: string) =>
  events.reduce((n, e) => n + (e.type === 'damage' && e.target === target ? e.amount : 0), 0);
/** Mean damage to `target` from one opening action, over many seeds. */
function mean(setups: () => CombatantSetup[], action: PlayerAction, target = 'm', n = 80): number {
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const { state } = startBattle(`s${i}`, setups());
    sum += dealt(act(state, 'p', action).events, target);
  }
  return sum / n;
}
const hit: PlayerAction = { type: 'attack', target: 'm' };
const has = (events: BattleEvent[], type: BattleEvent['type']) =>
  events.some((e) => e.type === type);
const afflict = (state: BattleState, id: string, type: StatusType, turns = 3) => {
  who(state, id).statuses.push({ type, turns, potency: 1 });
};

describe('commands', () => {
  it('are refused unless the setup grants them', () => {
    const { state } = startBattle('a', [hero({ commands: undefined }), foe()]);
    for (const type of ALL) {
      expect(() => act(state, 'p', { type } as PlayerAction)).toThrow(/can't use/);
    }
    expect(battleView(state, 'p', [])).not.toHaveProperty('tactics');
  });

  it('back row halves blows both ways, except for ranged weapons', () => {
    const front = mean(() => [hero(), foe()], hit);
    const back = mean(() => [hero({ row: 'back' }), foe()], hit);
    const ranged = mean(() => [hero({ row: 'back' }, ['ranged']), foe()], hit);
    expect(back / front).toBeCloseTo(0.5, 1);
    expect(ranged / front).toBeCloseTo(1, 1);
    const taken = mean(() => [hero(), foe()], { type: 'charge' }, 'p');
    const takenBack = mean(() => [hero({ row: 'back' }), foe()], { type: 'charge' }, 'p');
    expect(takenBack / taken).toBeCloseTo(0.5, 1);
  });

  it('charge builds up, caps, and is spent by the next attack', () => {
    let { state } = startBattle('c', [hero(), foe()]);
    for (let i = 1; i <= 3; i++) {
      state = act(state, 'p', { type: 'charge' }).state;
      expect(who(state, 'p').charge).toBe(i);
    }
    expect(() => act(state, 'p', { type: 'charge' })).toThrow(/fully charged/);
    const plain = mean(() => [hero(), foe()], hit);
    const r = act(state, 'p', hit);
    expect(dealt(r.events, 'm')).toBeGreaterThan(plain * 3.5);
    expect(who(r.state, 'p').charge).toBe(0);
  });

  it('take wins at most one item per monster', () => {
    let { state } = startBattle('t', [
      hero({ stats: { ...stats, hp: 5000 } }),
      foe({ carries: { common: 'x' } }),
    ]);
    for (let i = 0; i < 20; i++) state = act(state, 'p', { type: 'take' }).state;
    expect(state.taken).toEqual({ p: ['x'] });
  });

  it('absorb swallows a spell and restores MP', () => {
    const caster = foe({}, { abilities: [{ name: 'Zap', weight: 100, effect: bolt }] });
    for (let i = 0; i < 20; i++) {
      const { state } = startBattle(`ab${i}`, [hero(), caster]);
      who(state, 'p').mp = 0;
      const r = act(state, 'p', { type: 'absorb' });
      if (!has(r.events, 'ability')) continue;
      expect(has(r.events, 'absorbed')).toBe(true);
      expect(dealt(r.events, 'p')).toBe(0);
      expect(who(r.state, 'p').mp).toBe(12);
      return;
    }
    throw new Error('the monster never cast');
  });

  it('echo repeats the last spell for free', () => {
    const { state } = startBattle('e', [hero(), foe()]);
    expect(() => act(state, 'p', { type: 'echo' })).toThrow(/no spell/);
    const cast = act(state, 'p', { type: 'card', ref: 'bolt', target: 'm' }).state;
    const mp = who(cast, 'p').mp;
    const r = act(cast, 'p', { type: 'echo', target: 'm' });
    expect(dealt(r.events, 'm')).toBeGreaterThan(0);
    expect(who(r.state, 'p').mp).toBe(mp);
  });

  it('a spirit answers once per battle', () => {
    const summon = { name: 'Sample spirit', effect: { ...bolt, mpCost: 10 } };
    const { state } = startBattle('s', [hero({ summon }), foe()]);
    const r = act(state, 'p', { type: 'summon', target: 'm' });
    expect(who(r.state, 'p').mp).toBe(40);
    expect(() => act(r.state, 'p', { type: 'summon', target: 'm' })).toThrow(/already/);
  });

  it('surge needs a full gauge, which fighting fills', () => {
    const { state } = startBattle('g', [hero(), foe()]);
    expect(() => act(state, 'p', { type: 'surge' })).toThrow(/not ready/);
    expect(who(act(state, 'p', hit).state, 'p').surge).toBeGreaterThan(0);
    const full = startBattle('g', [hero({ surge: 100 }), foe()]).state;
    const on = act(full, 'p', { type: 'surge' }).state;
    expect(who(on, 'p').statuses.map((s) => s.type)).toContain('surge');
    expect(who(on, 'p').surge).toBeLessThan(100);
  });

  it('parses the new actions', () => {
    expect(parseAction({ type: 'row', x: 1 })).toEqual({ type: 'row' });
    expect(parseAction({ type: 'take', target: 'm' })).toEqual({ type: 'take', target: 'm' });
    expect(() => parseAction({ type: 'dance' })).toThrow();
  });
});

describe('openings', () => {
  const roll = (n: number, h = hero(), f = foe()) =>
    Array.from({ length: n }, (_, i) => startBattle(`o${i}`, [h, f], 'pve', { openings: true }));

  it('happen at the intended rates, and never against a boss', () => {
    const count = (k: string) => roll(2000).filter((r) => r.state.opening === k).length / 2000;
    expect(count('ambush')).toBeCloseTo(0.12, 1);
    expect(count('surprise')).toBeCloseTo(0.08, 1);
    expect(roll(300, hero(), foe({}, { allowsFlee: false })).some((r) => r.state.opening)).toBe(
      false,
    );
  });

  it('decide who moves first', () => {
    const fast = foe({}, { stats: { ...stats, spd: 90 } });
    for (const r of roll(200, hero(), fast)) {
      const moved = r.events.some((e) => e.type === 'turn' && e.actor === 'm');
      if (r.state.opening === 'ambush') expect(moved).toBe(false);
    }
    for (const r of roll(200)) {
      if (r.state.opening !== 'surprise') continue;
      expect(r.events.find((e) => e.type === 'turn')).toMatchObject({ actor: 'm' });
      // Caught from behind: the rows are reversed.
      expect(who(r.state, 'p').row).toBe('back');
    }
  });

  it('a lookout is never caught off guard', () => {
    const kinds = new Set(roll(400, hero({}, ['lookout'])).map((r) => r.state.opening));
    expect(kinds).toEqual(new Set([undefined, 'ambush']));
  });
});

describe('charms and gear traits', () => {
  it('thrifty halves MP costs, in the rules and in the view', () => {
    const { state } = startBattle('t', [hero({}, ['thrifty']), foe()]);
    expect(battleView(state, 'p', []).yourCards[0]?.mpCost).toBe(3);
    expect(who(act(state, 'p', { type: 'card', ref: 'bolt', target: 'm' }).state, 'p').mp).toBe(47);
  });

  it('twin strikes twice for a little more in all', () => {
    const one = mean(() => [hero(), foe()], hit);
    expect(mean(() => [hero({}, ['twin']), foe()], hit) / one).toBeCloseTo(1.3, 1);
  });

  it('a guardian takes the blow for a badly hurt ally', () => {
    const g = hero({ id: 'g', userId: 'u2', hp: 400 }, ['guardian']);
    let covered = false;
    for (let i = 0; i < 20 && !covered; i++) {
      const { state } = startBattle(`k${i}`, [hero({ hp: 50 }), g, foe()]);
      let r = act(state, state.awaiting ?? '', { type: 'charge' });
      r = act(r.state, r.state.awaiting ?? '', { type: 'charge' });
      covered = has(r.events, 'cover') && dealt(r.events, 'g') > 0 && dealt(r.events, 'p') === 0;
    }
    expect(covered).toBe(true);
  });

  it('safety raises guard and ward once when health runs low', () => {
    const { state } = startBattle('s', [hero({ hp: 95 }, ['safety']), foe()]);
    const types = who(act(state, 'p', { type: 'charge' }).state, 'p').statuses.map((s) => s.type);
    expect(types).toEqual(['guard', 'ward']);
  });

  it('steady shrugs off confusion', () => {
    const daze = foe(
      {},
      {
        abilities: [
          {
            name: 'Daze',
            weight: 100,
            effect: {
              target: 'enemy',
              mpCost: 0,
              consume: false,
              parts: [
                { kind: 'status', status: { type: 'confuse', turns: 3, chance: 1, potency: 0 } },
              ],
            },
          },
        ],
      },
    );
    for (let i = 0; i < 10; i++) {
      const { state } = startBattle(`d${i}`, [hero({}, ['steady']), daze]);
      expect(who(act(state, 'p', { type: 'charge' }).state, 'p').statuses).toEqual([]);
    }
  });

  it('accepts traits only on things that are worn', () => {
    expect(parseCardEffect({ traits: ['keen'] }, 'charm')).toEqual({ traits: ['keen'] });
    expect(() => parseCardEffect({ traits: ['keen'] }, 'spell')).toThrow(/traits/);
    expect(() => parseCardEffect({ traits: ['nope'] }, 'gear')).toThrow(/traits/);
  });

  it('wears only chosen charms, two at most', () => {
    const rows = ['a', 'b', 'c'].map((ref) => ({
      ref,
      cardId: ref,
      name: ref,
      kind: 'charm',
      tier: 'common',
      qty: 1,
      key: false,
      battleEffect: { traits: ['keen'] },
    }));
    const worn = (chosen: string[]) =>
      playerCombatant('p', 'u', 'P', 1, rows, chosen).equipment?.map((e) => e.ref);
    expect(worn([])).toEqual([]);
    expect(worn(['c', 'zzz'])).toEqual(['c']);
    expect(worn(['a', 'b', 'c'])).toEqual(['a', 'b']);
  });
});

describe('conditions', () => {
  it('sleep skips turns until a blow lands', () => {
    const { state } = startBattle('z', [hero(), foe()]);
    afflict(state, 'm', 'sleep');
    const r = act(state, 'p', { type: 'charge' });
    expect(has(r.events, 'asleep')).toBe(true);
    const woken = act(state, 'p', hit);
    expect(has(woken.events, 'asleep')).toBe(false);
  });

  it('dodge avoids one blow; reflect returns a spell', () => {
    const { state } = startBattle('r', [hero(), foe()]);
    afflict(state, 'm', 'dodge');
    expect(dealt(act(state, 'p', hit).events, 'm')).toBe(0);
    afflict(state, 'm', 'reflect');
    const r = act(state, 'p', { type: 'card', ref: 'bolt', target: 'm' });
    expect(dealt(r.events, 'm')).toBe(0);
    expect(r.events).toContainEqual({ type: 'reflected', target: 'm' });
  });

  it('doom ends in a knockout, and a second wind undoes one', () => {
    const { state } = startBattle('d', [hero(), foe()]);
    afflict(state, 'm', 'doom', 1);
    expect(act(state, 'p', { type: 'defend' }).state.outcome).toBe('victory');
    afflict(state, 'm', 'second_wind', 9);
    const r = act(state, 'p', { type: 'defend' });
    expect(r.state.outcome).toBeNull();
    expect(who(r.state, 'm').hp).toBe(100);
  });

  it('haste and slow change how often someone acts', () => {
    const turns = (type: StatusType) => {
      const start = startBattle('h', [hero(), foe()]);
      let state = start.state;
      afflict(state, 'p', type, 50);
      let n = 1;
      while (state.round < 11) {
        const r = act(state, 'p', { type: 'defend' });
        state = r.state;
        n += r.events.filter((e) => e.type === 'turn' && e.actor === 'p').length;
      }
      return n;
    };
    expect(turns('haste')).toBeGreaterThan(14);
    expect(turns('slow')).toBeLessThan(8);
  });

  it('carried health never exceeds the maximum', () => {
    expect(who(startBattle('q', [hero({ hp: 9999 }), foe()]).state, 'p').hp).toBe(400);
    expect(who(startBattle('q', [hero({ hp: 30 }), foe()]).state, 'p').max.hp).toBe(400);
  });
});

describe('monster behavior', () => {
  const cast: PlayerAction = { type: 'card', ref: 'bolt', target: 'm' };
  it('elements: weak, resist, immune and absorb', () => {
    const base = mean(() => [hero(), foe()], cast);
    const at = (a: 'weak' | 'resist' | 'immune' | 'absorb') =>
      mean(() => [hero(), foe({ affinity: { fire: a } }, { hp: 300 })], cast);
    expect(at('weak') / base).toBeCloseTo(1.5, 1);
    expect(at('resist') / base).toBeCloseTo(0.5, 1);
    expect(at('immune')).toBe(0);
    const { state } = startBattle('x', [
      hero(),
      foe({ affinity: { fire: 'absorb' } }, { hp: 300 }),
    ]);
    const soaked = act(state, 'p', cast);
    expect(who(soaked.state, 'm').hp).toBeGreaterThan(300);
    expect(soaked.events).toContainEqual(
      expect.objectContaining({ type: 'heal', target: 'm', affinity: 'absorb' }),
    );
  });

  it('a braced monster barely feels a hit and answers it', () => {
    const { state } = startBattle('b', [hero(), foe({ brace: { every: 1, power: 20 } })]);
    const braced = act(state, 'p', { type: 'defend' }).state;
    expect(battleView(braced, 'p', []).combatants[1]?.bracing).toBe(true);
    const r = act(braced, 'p', hit);
    expect(has(r.events, 'counter')).toBe(true);
    expect(dealt(r.events, 'm')).toBeLessThan(20);
    expect(has(act(braced, 'p', { type: 'charge' }).events, 'counter')).toBe(false);
  });

  it('healing hurts the undead', () => {
    const tonic: ActiveEffect = {
      target: 'ally',
      mpCost: 0,
      consume: true,
      parts: [{ kind: 'heal', power: 20, revive: false }],
    };
    const deck = [card('tonic', tonic)];
    const use: PlayerAction = { type: 'card', ref: 'tonic', target: 'm' };
    const undead = startBattle('u', [hero({ deck }), foe({ undead: true })]).state;
    expect(dealt(act(undead, 'p', use).events, 'm')).toBeGreaterThan(0);
    const living = startBattle('u', [hero({ deck }), foe()]).state;
    expect(() => act(living, 'p', use)).toThrow(/ally/);
  });

  it('one bound to its MP falls when it runs out', () => {
    const drain: ActiveEffect = {
      target: 'enemy',
      mpCost: 0,
      consume: false,
      parts: [{ kind: 'drain_mp', amount: 50 }],
    };
    const { state } = startBattle('n', [
      hero({ deck: [card('drain', drain)] }),
      foe({ mpBound: true }),
    ]);
    expect(act(state, 'p', { type: 'card', ref: 'drain', target: 'm' }).state.outcome).toBe(
      'victory',
    );
  });

  it('a last act goes off once, and the win still counts', () => {
    const lastAct = {
      name: 'Burst',
      weight: 1,
      effect: { ...bolt, target: 'all_enemies' as const },
    };
    const { state } = startBattle('l', [hero(), foe({ lastAct }, { hp: 1 })]);
    const r = act(state, 'p', hit);
    expect(r.events.filter((e) => e.type === 'last_act')).toHaveLength(1);
    expect(dealt(r.events, 'p')).toBeGreaterThan(0);
    expect(r.state.outcome).toBe('victory');
  });

  it('a roaming monster leaves with its wounds, and nobody wins', () => {
    let { state } = startBattle('w', [hero(), foe({ leavesAfter: 2 })]);
    while (!state.outcome) state = act(state, 'p', hit).state;
    expect(state.outcome).toBe('fled');
    expect(who(state, 'm').hp).toBeLessThan(400);
    expect(who(state, 'm').alive).toBe(true);
  });

  it('level-keyed abilities spare other levels, and seen abilities can be learned', () => {
    const wave = {
      name: 'Wave',
      weight: 100,
      learnable: true,
      levelMultiple: 4,
      effect: { ...bolt, mpCost: 0, target: 'all_enemies' as const },
    };
    const total = (level: number) => {
      let n = 0;
      for (let i = 0; i < 10; i++) {
        const { state } = startBattle(`v${i}`, [hero({ level }), foe({}, { abilities: [wave] })]);
        const r = act(state, 'p', { type: 'defend' });
        if (!has(r.events, 'ability')) continue;
        expect(r.state.witnessed).toEqual({ p: ['Wave'] });
        n += dealt(r.events, 'p');
      }
      return n;
    };
    expect(total(4)).toBeGreaterThan(0);
    expect(total(5)).toBe(0);
  });

  it('a guarded monster is exposed once it stands alone', () => {
    const helper = foe({}, { id: 'h', stats: { ...stats, spd: 4 } });
    const kept = mean(() => [hero(), foe({ guarded: true }), helper], hit);
    const alone = mean(() => [hero(), foe({ guarded: true })], hit);
    expect(kept / alone).toBeCloseTo(0.25, 1);
  });

  it('a random mix of everything always ends', () => {
    for (let i = 0; i < 150; i++) {
      const traits: MonsterTraits = {
        shifts: ['fire', 'water', 'storm'],
        counter: { to: 'any', chance: 0.4 },
        brace: { every: 3, power: 15 },
        fury: true,
        lastAct: { name: 'B', weight: 1, effect: bolt },
      };
      let { state } = startBattle(
        `f${i}`,
        [
          hero({}, ['twin', 'counter', 'safety']),
          foe(traits),
          foe({ guarded: true }, { id: 'm2' }),
        ],
        'pve',
        { openings: true },
      );
      let n = 0;
      while (!state.outcome && n++ < 400) {
        const t = state.combatants.find((c) => c.side === 'monsters' && c.alive);
        const type = (['attack', 'take', 'charge', 'row', 'defend'] as const)[n % 5] ?? 'defend';
        try {
          state = act(state, 'p', { type, target: t?.id } as PlayerAction).state;
        } catch {
          state = act(state, 'p', { type: 'attack', target: t?.id }).state;
        }
        for (const c of state.combatants) {
          expect(Number.isFinite(c.hp) && c.hp >= 0 && c.hp <= c.max.hp).toBe(true);
        }
      }
      expect(state.outcome).not.toBeNull();
    }
  });
});

describe('spirits', () => {
  const spirit: Spirit = {
    id: 's',
    name: 'Sample spirit',
    lessons: [
      { skillId: 'one', rate: 50 },
      { skillId: 'two', rate: 5 },
    ],
    bond: { mag: 1 },
    summon: { name: 'Sample', effect: bolt },
  };

  it('teach by rate, and report a finished skill once', () => {
    expect(studyPoints(['normal', 'elite', 'boss'])).toBe(12);
    const a = study({}, spirit, 2);
    expect(a).toEqual({ learned: { one: 100, two: 10 }, finished: ['one'] });
    expect(study(a.learned, spirit, 2)).toEqual({ learned: { one: 100, two: 20 }, finished: [] });
  });

  it('ready up to four known skills', () => {
    const learned = { a: 100, b: 100, c: 99, d: 100, e: 100, f: 100 };
    expect(readySkills(['a', 'a', 'c', 'b', 'd', 'e', 'f'], learned)).toEqual(['a', 'b', 'd', 'e']);
  });

  it('known skills are never at risk in a duel', () => {
    const { state } = startBattle(
      'pvp',
      [
        hero({ deck: [card('known', bolt, true), card('bolt', bolt)] }),
        hero({ id: 'q', userId: 'v', side: 'monsters', stats: { ...stats, spd: 1 } }),
      ],
      'pvp',
    );
    const r = act(state, 'p', { type: 'card', ref: 'known', target: 'q' });
    expect(stealCandidates(r.state, 'p')).toEqual([]);
  });
});

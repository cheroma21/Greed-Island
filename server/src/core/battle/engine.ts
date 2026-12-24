// Pure, deterministic turn-based battle engine. No I/O: every function takes a state
// and returns a new one plus the events that happened, so battles can be stored between
// turns, replayed from (seed, actions) and tested exhaustively.
//
// Flow: startBattle() builds the state and runs monster turns until a player must act.
// act() applies that player's action and again runs until the next player turn or the
// end. The server stores the state; clients only ever see battleView().
import { chance, nextFloat, nextInt, seedRng, weightedIndex, type RngState } from './rng';
import {
  GOOD_STATUSES,
  type ActiveEffect,
  type Affinity,
  type EffectPart,
  type Element,
  type MonsterAbility,
  type MonsterTraits,
  type Passive,
  type Trait,
  type StatKey,
  type Stats,
  type StatusSpec,
  type StatusType,
} from './effects';

export type Side = 'players' | 'monsters';
/**
 * Outcomes are from the 'players' side's point of view. In PvP the challenger is on the
 * 'players' side and the challenged player on the 'monsters' side; battleView() turns
 * this around for whoever is looking.
 */
export type Outcome = 'victory' | 'defeat' | 'fled' | 'draw';
/** PvE: people against monsters. PvP: two people; the round limit ends in a draw. */
export type BattleMode = 'pve' | 'pvp';

/** A usable card in a player's frozen Deck snapshot. */
export interface DeckCard {
  /** Key card: the copy's instance id. Common: the card definition id. */
  ref: string;
  cardId: string;
  name: string;
  kind: string;
  tier: string;
  qty: number;
  key: boolean;
  effect: ActiveEffect;
  /** Something the player knows rather than carries: never spent, and never at risk. */
  innate?: boolean;
}

export type Row = 'front' | 'back';
/** How a fight opens. Surrounded: nobody on the players' side has a back row. */
export type Opening = 'normal' | 'ambush' | 'surprise' | 'surrounded';
/**
 * Extra commands. Each person has only the ones their setup lists, so a battle that lists
 * none plays exactly as it did before these existed.
 */
export const COMMANDS = ['row', 'charge', 'take', 'absorb', 'echo', 'summon', 'surge'] as const;
export type Command = (typeof COMMANDS)[number];

export interface Summon {
  name: string;
  effect: ActiveEffect;
}

/** How much better than usual someone is at each kind of action. Missing means 1. */
export interface Boost {
  physical?: number;
  magic?: number;
  healing?: number;
}

export interface BattleOptions {
  /** Roll for an ambush, a surprise or being surrounded. PvE only. */
  openings?: boolean;
}

/** Weapon or gear carried into battle; its passive bonuses apply for the whole fight. */
export interface Equipment {
  ref: string;
  cardId: string;
  name: string;
  passive: Passive;
  traits?: Trait[];
  /** A Key card copy (ref is its instance id) rather than a Common. */
  key?: boolean;
}

export interface CombatantSetup {
  id: string;
  side: Side;
  name: string;
  level: number;
  stats: Stats;
  userId?: string;
  monsterId?: string;
  deck?: DeckCard[];
  equipment?: Equipment[];
  abilities?: MonsterAbility[];
  /** Bosses and PvP opponents set this false: nobody can flee from a fight they are in. */
  allowsFlee?: boolean;
  /** Current health, when it carries over from an earlier fight. Default: full. */
  hp?: number;
  row?: Row;
  commands?: Command[];
  /** Usable once per battle with the summon command. */
  summon?: Summon;
  /** The surge gauge, 0-100, if it carries over. */
  surge?: number;
  traits?: MonsterTraits;
  boost?: Boost;
}

export interface ActiveStatus {
  type: StatusType;
  turns: number;
  potency: number;
}

export interface Combatant {
  id: string;
  side: Side;
  name: string;
  level: number;
  max: Stats;
  hp: number;
  mp: number;
  statuses: ActiveStatus[];
  defending: boolean;
  shield: { amount: number; turns: number } | null;
  alive: boolean;
  fled: boolean;
  userId?: string;
  monsterId?: string;
  deck: DeckCard[];
  equipment: Equipment[];
  abilities: MonsterAbility[];
  allowsFlee: boolean;
  // Everything below is absent unless the setup asked for it.
  row?: Row;
  commands?: Command[];
  summon?: Summon;
  /** 0-100. At 100 the surge command is ready. */
  surge?: number;
  charge?: number;
  absorbing?: boolean;
  bracing?: boolean;
  /** One-time things that have happened: 'summon', 'safety', 'finisher', 'taken', … */
  done?: string[];
  traits?: MonsterTraits;
  boost?: Boost;
}

export interface Contribution {
  damage: number;
  healing: number;
  prevented: number;
}

export interface BattleState {
  v: 1;
  /** Absent in battles stored before PvP existed: those are PvE. */
  mode?: BattleMode;
  rng: RngState;
  round: number;
  queue: string[];
  awaiting: string | null;
  outcome: Outcome | null;
  combatants: Combatant[];
  /** Per combatant: card ref → times used (any card, spent or not). */
  used: Record<string, Record<string, number>>;
  /** Per combatant: card ref → copies spent. */
  spent: Record<string, Record<string, number>>;
  contribution: Record<string, Contribution>;
  actions: number;
  opening?: Opening;
  /** Items won with the take command: combatant id → card ids. Kept only on a win. */
  taken?: Record<string, string[]>;
  /** Monster abilities each person saw and can learn. */
  witnessed?: Record<string, string[]>;
  /** The last reusable spell a person cast, for the echo command. */
  lastSpell?: { name: string; effect: ActiveEffect };
}

export type PlayerAction =
  | { type: 'attack'; target?: string }
  | { type: 'card'; ref: string; target?: string }
  | { type: 'defend' }
  | { type: 'flee' }
  | { type: 'row' | 'charge' | 'absorb' | 'surge' }
  | { type: 'take' | 'echo' | 'summon'; target?: string };

export type BattleEvent =
  | { type: 'round'; round: number }
  | { type: 'turn'; actor: string }
  | { type: 'attack'; actor: string; target: string }
  | { type: 'ability'; actor: string; name: string; targets: string[] }
  | { type: 'card'; actor: string; ref: string; name: string; targets: string[]; spent: boolean }
  | {
      type: 'damage';
      source: string;
      target: string;
      amount: number;
      crit: boolean;
      absorbed: number;
      /** How the target's nature changed the hit, when it did. */
      affinity?: Affinity;
    }
  | {
      type: 'heal';
      source: string;
      target: string;
      amount: number;
      revived: boolean;
      /** The hit was absorbed: it healed instead. */ affinity?: 'absorb';
    }
  | { type: 'mp'; target: string; amount: number }
  | { type: 'shield'; target: string; amount: number }
  | { type: 'status'; target: string; status: StatusType; turns: number }
  | { type: 'resist'; target: string; status: StatusType }
  | { type: 'tick'; target: string; status: StatusType; amount: number }
  | { type: 'expire'; target: string; status: StatusType }
  | { type: 'cleanse'; target: string }
  | { type: 'stunned'; actor: string }
  | { type: 'defend'; actor: string }
  | { type: 'flee'; actor: string; success: boolean }
  | { type: 'ko'; target: string }
  | { type: 'opening'; opening: Opening }
  | { type: 'row'; actor: string; row: Row }
  | { type: 'charge'; actor: string; level: number }
  | { type: 'take'; actor: string; target: string; cardId: string | null }
  | { type: 'absorbing'; actor: string }
  | { type: 'absorbed'; actor: string; source: string; amount: number }
  | { type: 'echo'; actor: string; name: string; targets: string[] }
  | { type: 'summon'; actor: string; name: string; targets: string[] }
  | { type: 'surge'; actor: string }
  | { type: 'finisher'; actor: string }
  | { type: 'miss'; source: string; target: string }
  | { type: 'counter'; actor: string; target: string }
  | { type: 'cover'; actor: string; target: string }
  | { type: 'reflected'; target: string }
  | { type: 'asleep'; actor: string }
  | { type: 'confused'; actor: string }
  | { type: 'brace'; actor: string }
  | { type: 'shift'; actor: string; element: Element }
  | { type: 'fury'; actor: string }
  | { type: 'last_act'; actor: string; name: string }
  | { type: 'leaves'; actor: string }
  | { type: 'learn'; actor: string; name: string }
  | { type: 'end'; outcome: Outcome };

export class ActionError extends Error {}

/**
 * A fight that runs this many rounds ends (PvE: in defeat; PvP: in a draw), so no battle
 * stays open forever.
 */
export const MAX_ROUNDS = 60;
export const BASIC_ATTACK_POWER = 10;
const CRIT_CHANCE = 0.05;
const CRIT_MULTIPLIER = 1.5;
const BUFF_STEP = 0.25;
export const MAX_CHARGE = 3;
/** Attack multiplier by charge level: waiting pays slightly more than attacking each turn. */
const CHARGE_POWER = [1, 2.3, 3.7, 5.2];
const WEAK = 1.5;
const FINISHER_POWER = 4;

const BUFFS: Partial<Record<StatusType, { stat: StatKey; sign: 1 | -1 }>> = {
  atk_up: { stat: 'atk', sign: 1 },
  atk_down: { stat: 'atk', sign: -1 },
  def_up: { stat: 'def', sign: 1 },
  def_down: { stat: 'def', sign: -1 },
  mag_up: { stat: 'mag', sign: 1 },
  mag_down: { stat: 'mag', sign: -1 },
  spd_up: { stat: 'spd', sign: 1 },
  spd_down: { stat: 'spd', sign: -1 },
};

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function withPassives(stats: Stats, equipment: Equipment[]): Stats {
  const out = { ...stats };
  for (const item of equipment) {
    for (const [k, v] of Object.entries(item.passive) as [StatKey, number][]) {
      out[k] = Math.max(k === 'hp' || k === 'spd' ? 1 : 0, out[k] + v);
    }
  }
  return out;
}

/** A stat after buffs and debuffs (each step is ±25%, floored at 25% of base). */
export function effectiveStat(c: Combatant, stat: StatKey): number {
  let mult = 1;
  for (const s of c.statuses) {
    const buff = BUFFS[s.type];
    if (buff && buff.stat === stat) mult += buff.sign * BUFF_STEP;
  }
  return Math.max(0, c.max[stat] * Math.max(0.25, mult));
}

function find(state: BattleState, id: string): Combatant {
  const c = state.combatants.find((x) => x.id === id);
  if (!c) throw new ActionError(`unknown combatant ${id}`);
  return c;
}

function active(c: Combatant): boolean {
  return c.alive && !c.fled;
}

function opponents(state: BattleState, c: Combatant): Combatant[] {
  return state.combatants.filter((x) => x.side !== c.side && active(x));
}

function allies(state: BattleState, c: Combatant): Combatant[] {
  return state.combatants.filter((x) => x.side === c.side && active(x));
}

function bump(map: Record<string, Record<string, number>>, actor: string, ref: string, n = 1) {
  const m = (map[actor] ??= {});
  m[ref] = (m[ref] ?? 0) + n;
}

export function startBattle(
  seed: string,
  setups: CombatantSetup[],
  mode: BattleMode = 'pve',
  options: BattleOptions = {},
): { state: BattleState; events: BattleEvent[] } {
  if (mode === 'pvp' && !setups.every((s) => s.userId)) {
    throw new ActionError('a PvP battle is between people');
  }
  if (!setups.some((s) => s.side === 'players') || !setups.some((s) => s.side === 'monsters')) {
    throw new ActionError('a battle needs both sides');
  }
  const ids = new Set<string>();
  const combatants: Combatant[] = setups.map((s) => {
    if (ids.has(s.id)) throw new ActionError(`duplicate combatant ${s.id}`);
    ids.add(s.id);
    const equipment = s.equipment ?? [];
    const max = withPassives(s.stats, equipment);
    const c: Combatant = {
      id: s.id,
      side: s.side,
      name: s.name,
      level: s.level,
      max,
      hp: Math.max(1, Math.min(max.hp, s.hp ?? max.hp)),
      mp: max.mp,
      statuses: [],
      defending: false,
      shield: null,
      alive: true,
      fled: false,
      deck: clone(s.deck ?? []),
      equipment: clone(equipment),
      abilities: clone(s.abilities ?? []),
      allowsFlee: s.allowsFlee ?? true,
    };
    if (s.userId) c.userId = s.userId;
    if (s.monsterId) c.monsterId = s.monsterId;
    if (s.row) c.row = s.row;
    if (s.boost) c.boost = { ...s.boost };
    if (s.commands) c.commands = [...s.commands];
    if (s.summon) c.summon = clone(s.summon);
    if (s.traits) c.traits = clone(s.traits);
    if (s.commands?.includes('surge')) c.surge = Math.max(0, Math.min(100, s.surge ?? 0));
    if (hasTrait(c, 'absorber')) c.commands = [...(c.commands ?? []), 'absorb'];
    if (hasTrait(c, 'echoing')) c.commands = [...(c.commands ?? []), 'echo'];
    const start = (type: StatusType, turns: number) =>
      c.statuses.push({ type, turns, potency: Math.max(1, Math.round(max.hp * 0.04)) });
    if (hasTrait(c, 'mending')) start('regen', MAX_ROUNDS + 1);
    if (hasTrait(c, 'swift')) start('haste', 4);
    if (hasTrait(c, 'cursed')) {
      start('poison', MAX_ROUNDS + 1);
      start('slow', MAX_ROUNDS + 1);
    }
    return c;
  });
  const state: BattleState = {
    v: 1,
    mode,
    rng: seedRng(seed),
    round: 0,
    queue: [],
    awaiting: null,
    outcome: null,
    combatants,
    used: {},
    spent: {},
    contribution: Object.fromEntries(
      combatants.map((c) => [c.id, { damage: 0, healing: 0, prevented: 0 }]),
    ),
    actions: 0,
  };
  // Equipment carried into the fight counts as used (it is at risk in PvP).
  for (const c of combatants) for (const e of c.equipment) bump(state.used, c.id, e.ref);
  const events: BattleEvent[] = [];
  if (options.openings && mode === 'pve') rollOpening(state, events);
  advance(state, events);
  return { state, events };
}

/** Never against a boss: anything that can't be fled from fights on even terms. */
function rollOpening(state: BattleState, events: BattleEvent[]): void {
  const people = state.combatants.filter((c) => c.side === 'players');
  const lookout = people.some((c) => hasTrait(c, 'lookout'));
  const boss = state.combatants.some((c) => c.side === 'monsters' && !c.allowsFlee);
  const roll = nextFloat(state.rng);
  if (boss) return;
  const ambush = lookout ? 0.25 : 0.12;
  const bad = lookout ? 0 : 0.08;
  const opening: Opening =
    roll < ambush
      ? 'ambush'
      : roll < ambush + bad
        ? 'surprise'
        : roll < ambush + bad * 2
          ? 'surrounded'
          : 'normal';
  if (opening === 'normal') return;
  state.opening = opening;
  if (opening === 'surprise') {
    for (const c of people) if (c.row) c.row = c.row === 'front' ? 'back' : 'front';
  }
  events.push({ type: 'opening', opening });
}

/** Applies the awaited player's action. Throws ActionError for an invalid action. */
export function act(
  previous: BattleState,
  actorId: string,
  action: PlayerAction,
): { state: BattleState; events: BattleEvent[] } {
  if (previous.outcome) throw new ActionError('the battle is over');
  if (previous.awaiting !== actorId) throw new ActionError('it is not your turn');
  const state = clone(previous);
  const actor = find(state, actorId);
  const events: BattleEvent[] = [];

  switch (action.type) {
    case 'attack': {
      const target = enemyTarget(state, actor, action.target);
      basicAttack(state, actor, target, events);
      break;
    }
    case 'row':
      need(actor, 'row');
      actor.row = actor.row === 'back' ? 'front' : 'back';
      events.push({ type: 'row', actor: actor.id, row: actor.row });
      break;
    case 'charge':
      need(actor, 'charge');
      if ((actor.charge ?? 0) >= MAX_CHARGE) throw new ActionError('you are fully charged: attack');
      actor.charge = (actor.charge ?? 0) + 1;
      events.push({ type: 'charge', actor: actor.id, level: actor.charge });
      break;
    case 'absorb':
      need(actor, 'absorb');
      actor.absorbing = true;
      events.push({ type: 'absorbing', actor: actor.id });
      break;
    case 'surge':
      need(actor, 'surge');
      if ((actor.surge ?? 0) < 100) throw new ActionError('your surge is not ready');
      actor.surge = 0;
      actor.statuses.push({ type: 'surge', turns: 4, potency: 1 });
      events.push({ type: 'surge', actor: actor.id });
      break;
    case 'take':
      need(actor, 'take');
      takeItem(state, actor, enemyTarget(state, actor, action.target), events);
      break;
    case 'echo': {
      need(actor, 'echo');
      const spell = state.lastSpell;
      if (!spell) throw new ActionError('there is no spell to repeat yet');
      const targets = resolveTargets(state, actor, spell.effect, action.target);
      events.push({
        type: 'echo',
        actor: actor.id,
        name: spell.name,
        targets: targets.map((t) => t.id),
      });
      applyEffect(state, actor, spell.effect, targets, events);
      break;
    }
    case 'summon': {
      need(actor, 'summon');
      const summon = actor.summon;
      if (!summon) throw new ActionError('no spirit travels with you');
      if (isDone(actor, 'summon')) throw new ActionError('your spirit has already answered');
      const cost = mpCostFor(actor, summon.effect.mpCost);
      if (cost > actor.mp) throw new ActionError('not enough MP');
      const targets = resolveTargets(state, actor, summon.effect, action.target);
      actor.mp -= cost;
      markDone(actor, 'summon');
      events.push({
        type: 'summon',
        actor: actor.id,
        name: summon.name,
        targets: targets.map((t) => t.id),
      });
      applyEffect(state, actor, summon.effect, targets, events);
      break;
    }
    case 'defend':
      actor.defending = true;
      events.push({ type: 'defend', actor: actor.id });
      break;
    case 'flee':
      attemptFlee(state, actor, events);
      break;
    case 'card': {
      const card = actor.deck.find((d) => d.ref === action.ref);
      if (!card || card.qty <= 0) throw new ActionError('that card is not in your Deck');
      const cost = mpCostFor(actor, card.effect.mpCost);
      if (cost > actor.mp) throw new ActionError('not enough MP');
      if (card.effect.mpCost > 0 && hasStatus(actor, 'silence'))
        throw new ActionError('you are silenced');
      const targets = resolveTargets(state, actor, card.effect, action.target);
      actor.mp -= cost;
      if (!card.innate) bump(state.used, actor.id, card.ref);
      if (card.effect.consume) {
        card.qty -= 1;
        bump(state.spent, actor.id, card.ref);
      }
      events.push({
        type: 'card',
        actor: actor.id,
        ref: card.ref,
        name: card.name,
        targets: targets.map((t) => t.id),
        spent: card.effect.consume,
      });
      if (card.effect.mpCost > 0 && !card.effect.consume) {
        state.lastSpell = { name: card.name, effect: card.effect };
      }
      castEffect(state, actor, card.effect, targets, events);
      break;
    }
  }
  state.awaiting = null;
  state.actions += 1;
  advance(state, events);
  return { state, events };
}

/** The awaited player ran out of time: they defend. */
export function actTimeout(state: BattleState): { state: BattleState; events: BattleEvent[] } {
  if (!state.awaiting) throw new ActionError('no turn is pending');
  return act(state, state.awaiting, { type: 'defend' });
}

function hasStatus(c: Combatant, type: StatusType): boolean {
  return c.statuses.some((s) => s.type === type);
}

function hasTrait(c: Combatant, trait: Trait): boolean {
  return c.equipment.some((e) => e.traits?.includes(trait));
}

function need(c: Combatant, command: Command): void {
  if (!c.commands?.includes(command)) throw new ActionError(`you can't use ${command} here`);
}

function isDone(c: Combatant, what: string): boolean {
  return c.done?.includes(what) ?? false;
}

function markDone(c: Combatant, what: string): void {
  (c.done ??= []).push(what);
}

/** What something costs this combatant to cast. */
export function mpCostFor(c: Combatant, cost: number): number {
  return hasTrait(c, 'thrifty') ? Math.ceil(cost / 2) : cost;
}

/** One plain attack: any charge is spent, and a cornered fighter may find a finisher. */
function basicAttack(
  state: BattleState,
  actor: Combatant,
  chosen: Combatant,
  events: BattleEvent[],
): void {
  const target = coveredBy(state, chosen, events);
  events.push({ type: 'attack', actor: actor.id, target: target.id });
  let mult = CHARGE_POWER[actor.charge ?? 0] ?? 1;
  if (actor.charge) actor.charge = 0;
  if (
    actor.commands &&
    actor.hp < actor.max.hp / 5 &&
    !isDone(actor, 'finisher') &&
    chance(state.rng, 0.25)
  ) {
    markDone(actor, 'finisher');
    events.push({ type: 'finisher', actor: actor.id });
    mult = Math.max(mult, FINISHER_POWER);
  }
  const strikes = hasTrait(actor, 'twin') ? 2 : 1;
  if (strikes === 2) mult *= 0.65;
  for (let i = 0; i < strikes; i++) {
    if (active(target) && active(actor)) {
      dealDamage(state, actor, target, BASIC_ATTACK_POWER, 'atk', true, events, { mult });
    }
  }
}

/** A guardian steps in front of a badly hurt ally. */
function coveredBy(state: BattleState, target: Combatant, events: BattleEvent[]): Combatant {
  if (target.hp >= target.max.hp / 4) return target;
  const g = allies(state, target).find(
    (c) => c !== target && hasTrait(c, 'guardian') && !hasStatus(c, 'sleep'),
  );
  if (!g) return target;
  events.push({ type: 'cover', actor: g.id, target: target.id });
  return g;
}

function takeItem(
  state: BattleState,
  actor: Combatant,
  target: Combatant,
  events: BattleEvent[],
): void {
  const carries = target.traits?.carries;
  let cardId: string | null = null;
  if (carries && !isDone(target, 'taken')) {
    const nimble = hasTrait(actor, 'nimble') ? 2 : 1;
    const roll = nextFloat(state.rng);
    if (carries.rare && roll < 0.08 * nimble) cardId = carries.rare;
    else if (carries.common && roll < 0.45 * nimble) cardId = carries.common;
    if (cardId) {
      markDone(target, 'taken');
      ((state.taken ??= {})[actor.id] ??= []).push(cardId);
    }
  }
  events.push({ type: 'take', actor: actor.id, target: target.id, cardId });
}

/**
 * Casts an effect that others can interfere with: an absorbing opponent swallows anything
 * that costs MP, and a reflecting target sends a single-target one back.
 */
function castEffect(
  state: BattleState,
  actor: Combatant,
  effect: ActiveEffect,
  targets: Combatant[],
  events: BattleEvent[],
): void {
  if (effect.mpCost > 0 && targets.some((t) => t.side !== actor.side)) {
    const sink = opponents(state, actor).find((c) => c.absorbing);
    if (sink) {
      const before = sink.mp;
      sink.absorbing = false;
      sink.mp = Math.min(sink.max.mp, sink.mp + effect.mpCost * 2);
      events.push({
        type: 'absorbed',
        actor: sink.id,
        source: actor.id,
        amount: sink.mp - before,
      });
      return;
    }
    const only = targets[0];
    if (targets.length === 1 && only && hasStatus(only, 'reflect')) {
      events.push({ type: 'reflected', target: only.id });
      applyEffect(state, actor, effect, [actor], events);
      return;
    }
  }
  applyEffect(state, actor, effect, targets, events);
}

/** The chosen enemy; with none chosen, the only enemy left standing. */
function enemyTarget(
  state: BattleState,
  actor: Combatant,
  targetId: string | undefined,
): Combatant {
  if (targetId === undefined) {
    const foes = opponents(state, actor);
    if (foes.length === 1 && foes[0]) return foes[0];
    throw new ActionError('choose an enemy');
  }
  const t = find(state, targetId);
  if (t.side === actor.side || !active(t)) throw new ActionError('choose an enemy');
  return t;
}

function resolveTargets(
  state: BattleState,
  actor: Combatant,
  effect: ActiveEffect,
  targetId: string | undefined,
): Combatant[] {
  switch (effect.target) {
    case 'self':
      return [actor];
    case 'all_enemies':
      return opponents(state, actor);
    case 'all_allies':
      return allies(state, actor);
    case 'enemy':
      return [enemyTarget(state, actor, targetId)];
    case 'ally': {
      const t = targetId ? find(state, targetId) : actor;
      const revives = effect.parts.some((p) => p.kind === 'heal' && p.revive);
      // Healing is a weapon against the undead.
      const heals = effect.parts.some((p) => p.kind === 'heal');
      if (heals && t.side !== actor.side && t.traits?.undead && active(t)) return [t];
      if (t.side !== actor.side || t.fled || (!t.alive && !revives))
        throw new ActionError('choose an ally');
      return [t];
    }
  }
}

function applyEffect(
  state: BattleState,
  actor: Combatant,
  effect: ActiveEffect,
  targets: Combatant[],
  events: BattleEvent[],
): void {
  for (const target of targets) {
    for (const part of effect.parts) applyPart(state, actor, target, part, events);
  }
}

function applyPart(
  state: BattleState,
  actor: Combatant,
  target: Combatant,
  part: EffectPart,
  events: BattleEvent[],
) {
  switch (part.kind) {
    case 'damage':
      if (!active(target)) return;
      dealDamage(state, actor, target, part.power, part.stat, part.stat === 'atk', events, {
        element: part.element,
      });
      if (part.status && active(target)) applyStatus(state, target, part.status, events);
      return;
    case 'heal': {
      if (target.fled) return;
      if (!target.alive && !part.revive) return;
      if (target.traits?.undead) {
        dealDamage(state, actor, target, part.power, 'mag', false, events, { element: 'light' });
        return;
      }
      const revived = !target.alive;
      const better = actor.boost?.healing ?? 1;
      const amount = Math.max(
        1,
        Math.round(part.power * (1 + effectiveStat(actor, 'mag') / 10) * better),
      );
      const before = revived ? 0 : target.hp;
      target.alive = true;
      target.hp = Math.min(target.max.hp, before + amount);
      const healed = target.hp - before;
      if (actor.side === target.side) contribution(state, actor).healing += healed;
      events.push({ type: 'heal', source: actor.id, target: target.id, amount: healed, revived });
      return;
    }
    case 'status':
      if (active(target)) applyStatus(state, target, part.status, events);
      return;
    case 'restore_mp': {
      if (!active(target)) return;
      const before = target.mp;
      target.mp = Math.min(target.max.mp, target.mp + part.amount);
      events.push({ type: 'mp', target: target.id, amount: target.mp - before });
      return;
    }
    case 'drain_mp': {
      if (!active(target)) return;
      const amount = Math.min(target.mp, part.amount);
      target.mp -= amount;
      events.push({ type: 'mp', target: target.id, amount: -amount });
      if (actor.id !== target.id) actor.mp = Math.min(actor.max.mp, actor.mp + amount);
      if (target.traits?.mpBound && target.mp <= 0) {
        target.hp = 0;
        fall(state, target, events);
      }
      return;
    }
    case 'shield':
      if (!active(target)) return;
      target.shield = { amount: part.amount, turns: part.turns };
      events.push({ type: 'shield', target: target.id, amount: part.amount });
      return;
    case 'cleanse':
      if (!active(target)) return;
      target.statuses = target.statuses.filter(
        (s) => BUFFS[s.type]?.sign === 1 || GOOD_STATUSES.includes(s.type),
      );
      events.push({ type: 'cleanse', target: target.id });
      return;
  }
}

function contribution(state: BattleState, c: Combatant): Contribution {
  return (state.contribution[c.id] ??= { damage: 0, healing: 0, prevented: 0 });
}

/** Damage = offense × power/10 × 2 × level factor, reduced by the defense stat. */
export function rawDamage(attack: number, power: number, level: number, defense: number): number {
  return attack * (power / 10) * 2 * (1 + level * 0.05) * (100 / (100 + 5 * defense));
}

function dealDamage(
  state: BattleState,
  actor: Combatant,
  target: Combatant,
  power: number,
  stat: 'atk' | 'mag',
  canCrit: boolean,
  events: BattleEvent[],
  how: Hit = {},
): void {
  const physical = stat === 'atk';
  if (physical && hasStatus(target, 'dodge')) {
    target.statuses = target.statuses.filter((s) => s.type !== 'dodge');
    events.push({ type: 'miss', source: actor.id, target: target.id });
    return;
  }
  if (physical && hasStatus(actor, 'blind') && chance(state.rng, 0.5)) {
    events.push({ type: 'miss', source: actor.id, target: target.id });
    return;
  }
  const defense = effectiveStat(target, stat === 'atk' ? 'def' : 'res');
  let amount = rawDamage(effectiveStat(actor, stat), power, actor.level, defense);
  amount *= 0.9 + nextFloat(state.rng) * 0.2;
  const crit = canCrit && chance(state.rng, hasTrait(actor, 'keen') ? 0.25 : CRIT_CHANCE);
  if (crit) amount *= CRIT_MULTIPLIER;
  amount *= (how.mult ?? 1) * situation(state, actor, target, physical);
  const affinity = how.element && target.traits?.affinity?.[how.element];
  if (affinity === 'absorb') {
    const healed = Math.min(target.max.hp - target.hp, Math.max(1, Math.round(amount)));
    target.hp += healed;
    events.push({
      type: 'heal',
      source: actor.id,
      target: target.id,
      amount: healed,
      revived: false,
      affinity,
    });
    return;
  }
  if (affinity === 'weak') amount *= WEAK;
  if (affinity === 'resist') amount *= 0.5;
  if (affinity === 'immune') amount = 0;
  amount = affinity === 'immune' ? 0 : Math.max(1, Math.round(amount));

  let prevented = 0;
  if (target.defending) {
    const half = Math.floor(amount / 2);
    prevented += half;
    amount -= half;
  }
  let absorbed = 0;
  if (target.shield && target.shield.amount > 0) {
    absorbed = Math.min(target.shield.amount, amount);
    target.shield.amount -= absorbed;
    amount -= absorbed;
    if (target.shield.amount <= 0) target.shield = null;
  }
  prevented += absorbed;
  contribution(state, target).prevented += prevented;

  const dealt = Math.min(target.hp, amount);
  target.hp -= dealt;
  contribution(state, actor).damage += dealt;
  events.push({
    type: 'damage',
    source: actor.id,
    target: target.id,
    amount: dealt,
    crit,
    absorbed,
    ...(affinity && { affinity }),
  });
  if (actor.surge !== undefined) actor.surge = Math.min(100, actor.surge + 6);
  if (target.surge !== undefined) {
    target.surge = Math.min(100, target.surge + Math.round((dealt / target.max.hp) * 100));
  }
  if (target.hp <= 0) {
    fall(state, target, events);
    return;
  }
  if (physical) {
    target.statuses = target.statuses.filter((s) => s.type !== 'sleep' && s.type !== 'confuse');
  }
  if (target.hp < target.max.hp / 4 && hasTrait(target, 'safety') && !isDone(target, 'safety')) {
    markDone(target, 'safety');
    for (const type of ['guard', 'ward'] as const) {
      target.statuses.push({ type, turns: 4, potency: 1 });
      events.push({ type: 'status', target: target.id, status: type, turns: 4 });
    }
  }
  if (target.traits?.fury && target.hp < target.max.hp * 0.35 && !isDone(target, 'fury')) {
    markDone(target, 'fury');
    target.statuses.push({ type: 'atk_up', turns: MAX_ROUNDS + 1, potency: 1 });
    events.push({ type: 'fury', actor: target.id });
  }
  if (!how.answer && actor.side !== target.side) answer(state, target, actor, physical, events);
}

interface Hit {
  mult?: number;
  element?: Element;
  /** This hit is itself a counter, so nothing answers it. */
  answer?: boolean;
}

/** Everything about the two fighters' positions and conditions that scales a hit. */
function situation(
  state: BattleState,
  actor: Combatant,
  target: Combatant,
  physical: boolean,
): number {
  let m = (physical ? actor.boost?.physical : actor.boost?.magic) ?? 1;
  const surrounded = state.opening === 'surrounded';
  const back = (c: Combatant) => c.row === 'back' && !(surrounded && c.side === 'players');
  if (physical && back(actor) && !hasTrait(actor, 'ranged')) m *= 0.5;
  if (physical && back(target)) m *= 0.5;
  if (hasStatus(target, physical ? 'guard' : 'ward')) m *= 2 / 3;
  if (hasStatus(actor, 'surge')) m *= 1.8;
  if (hasStatus(target, 'surge') && !physical) m *= 0.5;
  if (physical && hasStatus(actor, 'rage')) m *= 1.4;
  if (actor.side === target.side && actor !== target) m *= 0.5;
  const health = actor.hp / actor.max.hp;
  if (physical && hasTrait(actor, 'grit')) m *= 1 + 0.8 * (1 - health);
  if (physical && hasTrait(actor, 'vigor')) m *= 0.8 + 0.5 * health;
  if (target.bracing) m *= 0.2;
  if (target.traits?.guarded && allies(state, target).length > 1) m *= 0.25;
  return m;
}

/** Counterattacks: a braced monster always, others by chance. */
function answer(
  state: BattleState,
  c: Combatant,
  foe: Combatant,
  physical: boolean,
  events: BattleEvent[],
): void {
  if (!active(c) || !active(foe) || hasStatus(c, 'sleep') || hasStatus(c, 'stun')) return;
  let power = 0;
  const t = c.traits;
  if (c.bracing && t?.brace) power = t.brace.power;
  else if (t?.counter && (t.counter.to === 'any' || (t.counter.to === 'physical') === physical)) {
    if (chance(state.rng, t.counter.chance)) power = BASIC_ATTACK_POWER;
  } else if (physical && hasTrait(c, 'counter') && chance(state.rng, 0.35)) {
    power = BASIC_ATTACK_POWER;
  }
  if (!power) return;
  events.push({ type: 'counter', actor: c.id, target: foe.id });
  dealDamage(state, c, foe, power, 'atk', false, events, { answer: true });
}

/** Health reached zero: a second wind gets them up, a last act goes off, or they're out. */
function fall(state: BattleState, c: Combatant, events: BattleEvent[]): void {
  if (hasStatus(c, 'second_wind')) {
    c.statuses = [];
    c.hp = Math.max(1, Math.round(c.max.hp * 0.25));
    events.push({ type: 'heal', source: c.id, target: c.id, amount: c.hp, revived: true });
    return;
  }
  c.alive = false;
  c.statuses = [];
  c.shield = null;
  c.charge = 0;
  events.push({ type: 'ko', target: c.id });
  const last = c.traits?.lastAct;
  if (!last || isDone(c, 'last')) return;
  markDone(c, 'last');
  events.push({ type: 'last_act', actor: c.id, name: last.name });
  const targets = last.effect.target === 'all_allies' ? allies(state, c) : opponents(state, c);
  applyEffect(state, c, last.effect, targets, events);
}

const IMMUNITY: Partial<Record<StatusType, Trait>> = {
  confuse: 'steady',
  rage: 'steady',
  sleep: 'steady',
  blind: 'clear',
  silence: 'clear',
  doom: 'grounded',
};

function applyStatus(
  state: BattleState,
  target: Combatant,
  spec: StatusSpec,
  events: BattleEvent[],
) {
  const immune = IMMUNITY[spec.type];
  // Nobody walks a boss to its doom.
  const boss = spec.type === 'doom' && !target.userId && !target.allowsFlee;
  if ((immune && hasTrait(target, immune)) || boss || !chance(state.rng, spec.chance)) {
    events.push({ type: 'resist', target: target.id, status: spec.type });
    return;
  }
  const potency = spec.potency > 0 ? spec.potency : Math.max(1, Math.round(target.max.hp * 0.08));
  const existing = target.statuses.find((s) => s.type === spec.type);
  if (existing) {
    existing.turns = Math.max(existing.turns, spec.turns);
    existing.potency = Math.max(existing.potency, potency);
  } else {
    target.statuses.push({ type: spec.type, turns: spec.turns, potency });
  }
  events.push({ type: 'status', target: target.id, status: spec.type, turns: spec.turns });
}

function attemptFlee(state: BattleState, actor: Combatant, events: BattleEvent[]): void {
  const foes = opponents(state, actor);
  if (foes.some((f) => !f.allowsFlee)) throw new ActionError('there is no escape from this fight');
  const avg = (cs: Combatant[]) =>
    cs.reduce((n, c) => n + effectiveStat(c, 'spd'), 0) / Math.max(1, cs.length);
  const p = Math.min(0.9, Math.max(0.1, 0.5 + (effectiveStat(actor, 'spd') - avg(foes)) * 0.02));
  const success = chance(state.rng, p);
  if (success) actor.fled = true;
  events.push({ type: 'flee', actor: actor.id, success });
}

function checkOutcome(state: BattleState): Outcome | null {
  const players = state.combatants.filter((c) => c.side === 'players');
  const monsters = state.combatants.filter((c) => c.side === 'monsters');
  if (monsters.every((m) => !active(m)))
    return monsters.some((m) => m.fled && m.alive) ? 'fled' : 'victory';
  if (players.every((p) => !active(p)))
    return players.some((p) => p.fled && p.alive) ? 'fled' : 'defeat';
  return null;
}

function finish(state: BattleState, outcome: Outcome, events: BattleEvent[]) {
  state.outcome = outcome;
  state.awaiting = null;
  state.queue = [];
  events.push({ type: 'end', outcome });
}

/** Builds the next round's turn order: fastest first, ties broken by the RNG. */
function buildQueue(state: BattleState): string[] {
  const late = state.round === 1 ? { ambush: 'monsters', surprise: 'players' } : {};
  const waits = state.opening ? (late as Record<string, Side>)[state.opening] : undefined;
  const even = state.round % 2 === 0;
  const order = state.combatants
    .filter((c) => active(c) && c.side !== waits && !(even && hasStatus(c, 'slow')))
    .map((c) => ({ id: c.id, key: effectiveStat(c, 'spd') + nextFloat(state.rng) * 0.5 }));
  order.sort((a, b) => b.key - a.key || (a.id < b.id ? -1 : 1));
  // Haste gives an extra turn every other round.
  const again = even ? state.combatants.filter((c) => active(c) && hasStatus(c, 'haste')) : [];
  return [...order.map((o) => o.id), ...again.map((c) => c.id)];
}

/** Runs turns until a player must act or the battle ends. */
function advance(state: BattleState, events: BattleEvent[]): void {
  for (;;) {
    const outcome = checkOutcome(state);
    if (outcome) return finish(state, outcome, events);
    if (state.queue.length === 0) {
      if (state.round >= MAX_ROUNDS)
        return finish(state, state.mode === 'pvp' ? 'draw' : 'defeat', events);
      state.round += 1;
      events.push({ type: 'round', round: state.round });
      state.queue = buildQueue(state);
    }
    const id = state.queue.shift();
    if (!id) continue;
    const c = find(state, id);
    if (!active(c)) continue;

    events.push({ type: 'turn', actor: c.id });
    c.defending = false;
    if (c.absorbing) c.absorbing = false;
    if (c.bracing) c.bracing = false;
    if (startOfTurn(state, c, events)) continue;
    if (!active(c)) continue;
    if (hasStatus(c, 'stun')) {
      c.statuses = c.statuses.filter((s) => s.type !== 'stun');
      events.push({ type: 'stunned', actor: c.id });
      continue;
    }
    if (hasStatus(c, 'sleep')) {
      events.push({ type: 'asleep', actor: c.id });
      continue;
    }
    if (hasStatus(c, 'confuse') || hasStatus(c, 'rage')) {
      loseControl(state, c, events);
      continue;
    }
    // Anyone a person controls waits for their input; the rest are monsters.
    if (c.userId) {
      state.awaiting = c.id;
      return;
    }
    monsterTurn(state, c, events);
  }
}

/** Confused fighters swing at anyone; enraged ones at any opponent. */
function loseControl(state: BattleState, c: Combatant, events: BattleEvent[]): void {
  const confused = hasStatus(c, 'confuse');
  const pool = confused
    ? state.combatants.filter((x) => active(x) && x !== c)
    : opponents(state, c);
  const target = pool[nextInt(state.rng, 0, pool.length - 1)];
  if (!target) return;
  if (confused) events.push({ type: 'confused', actor: c.id });
  basicAttack(state, c, target, events);
}

/** Applies poison/regen, ages statuses and shields. Returns true if the combatant fell. */
function startOfTurn(state: BattleState, c: Combatant, events: BattleEvent[]): boolean {
  for (const s of c.statuses) {
    if (s.type === 'poison') {
      const amount = Math.min(c.hp, s.potency);
      c.hp -= amount;
      events.push({ type: 'tick', target: c.id, status: s.type, amount });
    } else if (s.type === 'regen') {
      const amount = Math.min(c.max.hp - c.hp, s.potency);
      c.hp += amount;
      events.push({ type: 'tick', target: c.id, status: s.type, amount });
    }
  }
  const kept: ActiveStatus[] = [];
  for (const s of c.statuses) {
    // Stun is consumed when it skips a turn, not aged.
    if (s.type === 'stun') {
      kept.push(s);
      continue;
    }
    s.turns -= 1;
    if (s.turns > 0) kept.push(s);
    else {
      events.push({ type: 'expire', target: c.id, status: s.type });
      if (s.type === 'doom') c.hp = 0;
    }
  }
  c.statuses = kept;
  if (c.shield) {
    c.shield.turns -= 1;
    if (c.shield.turns <= 0) c.shield = null;
  }
  if (c.hp <= 0) {
    fall(state, c, events);
    return !c.alive;
  }
  return false;
}

// ---- Monster AI: utility-scored choice between a basic attack and its abilities ----

function monsterTurn(state: BattleState, m: Combatant, events: BattleEvent[]): void {
  const foes = opponents(state, m);
  const friends = allies(state, m);
  const silenced = hasStatus(m, 'silence');
  const t = m.traits;
  if (t?.leavesAfter && state.round > t.leavesAfter) {
    m.fled = true;
    events.push({ type: 'leaves', actor: m.id });
    return;
  }
  if (t?.shifts?.length && state.round % 2 === 1) {
    const i = (state.round - 1) / 2;
    const weak = t.shifts[i % t.shifts.length] as Element;
    const strong = t.shifts[(i + 1) % t.shifts.length] as Element;
    t.affinity = { [strong]: 'absorb', [weak]: 'weak' };
    events.push({ type: 'shift', actor: m.id, element: weak });
  }
  if (t?.brace && state.round % t.brace.every === 0) {
    m.bracing = true;
    events.push({ type: 'brace', actor: m.id });
    return;
  }
  const options: { ability: MonsterAbility | null; score: number }[] = [
    { ability: null, score: 10 },
  ];

  for (const ability of m.abilities) {
    const e = ability.effect;
    if (e.mpCost > m.mp || (e.mpCost > 0 && silenced)) continue;
    let score = ability.weight;
    const heals = e.parts.some((p) => p.kind === 'heal');
    const statusOnly = e.parts.every((p) => p.kind === 'status');
    if (heals) {
      const hurt = friends.some((f) => f.hp / f.max.hp < 0.4);
      score = hurt ? score * 3 : 0;
    }
    if (statusOnly) {
      const types = e.parts.flatMap((p) => (p.kind === 'status' ? [p.status.type] : []));
      const pool =
        e.target === 'self' || e.target.includes('all') || e.target === 'ally' ? friends : foes;
      const alreadyAll = pool.every((t) => types.every((ty) => hasStatus(t, ty)));
      if (alreadyAll) score = 0;
    }
    if (e.target === 'all_enemies' && foes.length > 1) score *= 1.5;
    options.push({ ability, score });
  }

  const pick =
    options[
      weightedIndex(
        state.rng,
        options.map((o) => o.score),
      )
    ] ?? options[0];
  const ability = pick?.ability ?? null;
  if (!ability) {
    const target = chooseFoe(state, foes);
    basicAttack(state, m, target, events);
    return;
  }
  const e = ability.effect;
  let targets: Combatant[];
  switch (e.target) {
    case 'self':
      targets = [m];
      break;
    case 'all_enemies':
      targets = foes;
      break;
    case 'all_allies':
      targets = friends;
      break;
    case 'enemy':
      targets = [chooseFoe(state, foes)];
      break;
    case 'ally': {
      const weakest = [...friends].sort((a, b) => a.hp / a.max.hp - b.hp / b.max.hp)[0];
      targets = [weakest ?? m];
      break;
    }
  }
  m.mp -= e.mpCost;
  events.push({
    type: 'ability',
    actor: m.id,
    name: ability.name,
    targets: targets.map((t) => t.id),
  });
  if (ability.learnable) witness(state, m, ability, events);
  castEffect(state, m, e, targets, events);
}

/** People on their feet and seeing clearly can learn what a monster just did. */
function witness(state: BattleState, m: Combatant, a: MonsterAbility, events: BattleEvent[]) {
  for (const c of opponents(state, m)) {
    if (!c.userId || ['blind', 'sleep', 'confuse'].some((s) => hasStatus(c, s as StatusType)))
      continue;
    const seen = ((state.witnessed ??= {})[c.id] ??= []);
    if (seen.includes(a.name)) continue;
    seen.push(a.name);
    events.push({ type: 'learn', actor: c.id, name: a.name });
  }
}

/** Usually the most wounded player, sometimes anyone. */
function chooseFoe(state: BattleState, foes: Combatant[]): Combatant {
  const first = foes[0];
  if (!first) throw new ActionError('no target');
  if (chance(state.rng, 0.6)) {
    return foes.reduce((a, b) => (b.hp / b.max.hp < a.hp / a.max.hp ? b : a), first);
  }
  return foes[nextInt(state.rng, 0, foes.length - 1)] ?? first;
}

/** Validates a client's action payload. */
export function parseAction(raw: unknown): PlayerAction {
  if (!raw || typeof raw !== 'object') throw new ActionError('action must be an object');
  const o = raw as Record<string, unknown>;
  const id = (v: unknown, field: string): string => {
    if (typeof v !== 'string' || v.length < 1 || v.length > 80)
      throw new ActionError(`${field} is required`);
    return v;
  };
  switch (o.type) {
    case 'attack':
      return o.target === undefined
        ? { type: 'attack' }
        : { type: 'attack', target: id(o.target, 'target') };
    case 'card': {
      const action: PlayerAction = { type: 'card', ref: id(o.ref, 'ref') };
      if (o.target !== undefined) action.target = id(o.target, 'target');
      return action;
    }
    case 'row':
    case 'charge':
    case 'absorb':
    case 'surge':
      return { type: o.type };
    case 'take':
    case 'echo':
    case 'summon':
      return o.target === undefined
        ? { type: o.type }
        : { type: o.type, target: id(o.target, 'target') };
    case 'defend':
      return { type: 'defend' };
    case 'flee':
      return { type: 'flee' };
    default:
      throw new ActionError('unknown action type');
  }
}

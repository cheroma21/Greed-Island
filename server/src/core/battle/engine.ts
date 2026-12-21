// Pure, deterministic turn-based battle engine. No I/O: every function takes a state
// and returns a new one plus the events that happened, so battles can be stored between
// turns, replayed from (seed, actions) and tested exhaustively.
//
// Flow: startBattle() builds the state and runs monster turns until a player must act.
// act() applies that player's action and again runs until the next player turn or the
// end. The server stores the state; clients only ever see battleView().
import { chance, nextFloat, nextInt, seedRng, weightedIndex, type RngState } from './rng';
import type {
  ActiveEffect,
  EffectPart,
  MonsterAbility,
  Passive,
  StatKey,
  Stats,
  StatusSpec,
  StatusType,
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
}

/** Weapon or gear carried into battle; its passive bonuses apply for the whole fight. */
export interface Equipment {
  ref: string;
  cardId: string;
  name: string;
  passive: Passive;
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
}

export type PlayerAction =
  | { type: 'attack'; target?: string }
  | { type: 'card'; ref: string; target?: string }
  | { type: 'defend' }
  | { type: 'flee' };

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
    }
  | { type: 'heal'; source: string; target: string; amount: number; revived: boolean }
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
      hp: max.hp,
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
  advance(state, events);
  return { state, events };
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
      events.push({ type: 'attack', actor: actor.id, target: target.id });
      dealDamage(state, actor, target, BASIC_ATTACK_POWER, 'atk', true, events);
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
      if (card.effect.mpCost > actor.mp) throw new ActionError('not enough MP');
      if (card.effect.mpCost > 0 && hasStatus(actor, 'silence'))
        throw new ActionError('you are silenced');
      const targets = resolveTargets(state, actor, card.effect, action.target);
      actor.mp -= card.effect.mpCost;
      bump(state.used, actor.id, card.ref);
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
      applyEffect(state, actor, card.effect, targets, events);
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
      dealDamage(state, actor, target, part.power, part.stat, part.stat === 'atk', events);
      if (part.status && active(target)) applyStatus(state, target, part.status, events);
      return;
    case 'heal': {
      if (target.fled) return;
      if (!target.alive && !part.revive) return;
      const revived = !target.alive;
      const amount = Math.max(1, Math.round(part.power * (1 + effectiveStat(actor, 'mag') / 10)));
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
    case 'shield':
      if (!active(target)) return;
      target.shield = { amount: part.amount, turns: part.turns };
      events.push({ type: 'shield', target: target.id, amount: part.amount });
      return;
    case 'cleanse':
      if (!active(target)) return;
      target.statuses = target.statuses.filter(
        (s) => BUFFS[s.type]?.sign === 1 || s.type === 'regen',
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
): void {
  const defense = effectiveStat(target, stat === 'atk' ? 'def' : 'res');
  let amount = rawDamage(effectiveStat(actor, stat), power, actor.level, defense);
  amount *= 0.9 + nextFloat(state.rng) * 0.2;
  const crit = canCrit && chance(state.rng, CRIT_CHANCE);
  if (crit) amount *= CRIT_MULTIPLIER;
  amount = Math.max(1, Math.round(amount));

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
  });
  if (target.hp <= 0) {
    target.alive = false;
    target.statuses = [];
    target.shield = null;
    events.push({ type: 'ko', target: target.id });
  }
}

function applyStatus(
  state: BattleState,
  target: Combatant,
  spec: StatusSpec,
  events: BattleEvent[],
) {
  if (!chance(state.rng, spec.chance)) {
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
  if (monsters.every((m) => !active(m))) return 'victory';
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
  const order = state.combatants
    .filter(active)
    .map((c) => ({ id: c.id, key: effectiveStat(c, 'spd') + nextFloat(state.rng) * 0.5 }));
  order.sort((a, b) => b.key - a.key || (a.id < b.id ? -1 : 1));
  return order.map((o) => o.id);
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
    if (startOfTurn(state, c, events)) continue;
    if (!active(c)) continue;
    if (hasStatus(c, 'stun')) {
      c.statuses = c.statuses.filter((s) => s.type !== 'stun');
      events.push({ type: 'stunned', actor: c.id });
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
    else events.push({ type: 'expire', target: c.id, status: s.type });
  }
  c.statuses = kept;
  if (c.shield) {
    c.shield.turns -= 1;
    if (c.shield.turns <= 0) c.shield = null;
  }
  if (c.hp <= 0) {
    c.alive = false;
    c.statuses = [];
    events.push({ type: 'ko', target: c.id });
    return true;
  }
  return false;
}

// ---- Monster AI: utility-scored choice between a basic attack and its abilities ----

function monsterTurn(state: BattleState, m: Combatant, events: BattleEvent[]): void {
  const foes = opponents(state, m);
  const friends = allies(state, m);
  const silenced = hasStatus(m, 'silence');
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
    events.push({ type: 'attack', actor: m.id, target: target.id });
    dealDamage(state, m, target, BASIC_ATTACK_POWER, 'atk', true, events);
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
  applyEffect(state, m, e, targets, events);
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
    case 'defend':
      return { type: 'defend' };
    case 'flee':
      return { type: 'flee' };
    default:
      throw new ActionError('type must be attack, card, defend or flee');
  }
}

// What a player may see of a battle: never the RNG state or other players' Decks.
import {
  mpCostFor,
  type BattleEvent,
  type BattleMode,
  type BattleState,
  type Command,
  type Outcome,
  type Row,
  type Side,
} from './engine';
import type { StatusType, TargetKind } from './effects';

export interface CombatantView {
  id: string;
  side: 'players' | 'monsters';
  name: string;
  level: number;
  hp: number;
  maxHp: number;
  mp: number;
  maxMp: number;
  statuses: { type: StatusType; turns: number }[];
  defending: boolean;
  shield: number;
  alive: boolean;
  fled: boolean;
  you: boolean;
  /** Only in battles that use rows. */
  row?: Row;
  bracing?: boolean;
}

/** What the viewer can do beyond attacking, cards, defending and fleeing. */
export interface TacticsView {
  commands: Command[];
  charge: number;
  surge: number;
  summon: { name: string; mpCost: number; target: TargetKind; ready: boolean } | null;
  echo: { name: string; target: TargetKind } | null;
}

export interface CardView {
  ref: string;
  cardId: string;
  name: string;
  kind: string;
  tier: string;
  qty: number;
  key: boolean;
  mpCost: number;
  target: TargetKind;
  spentOnUse: boolean;
}

export interface BattleView {
  mode: BattleMode;
  round: number;
  awaiting: string | null;
  yourTurn: boolean;
  outcome: Outcome | null;
  canFlee: boolean;
  combatants: CombatantView[];
  yourCards: CardView[];
  tactics?: TacticsView;
  events: BattleEvent[];
}

const FLIPPED: Partial<Record<Outcome, Outcome>> = { victory: 'defeat', defeat: 'victory' };

/**
 * The battle as one viewer sees it. Sides and outcome are always from the viewer's point
 * of view: their own side is 'players' and 'victory' means they won, even when they are
 * the challenged player in PvP (stored on the 'monsters' side).
 */
export function battleView(
  state: BattleState,
  viewerId: string,
  events: BattleEvent[],
): BattleView {
  const me = state.combatants.find((c) => c.id === viewerId);
  const flip = me?.side === 'monsters';
  const side = (s: Side): Side => (flip ? (s === 'players' ? 'monsters' : 'players') : s);
  const mySide = me?.side ?? 'players';
  const outcome = state.outcome && flip ? (FLIPPED[state.outcome] ?? state.outcome) : state.outcome;
  const tactics: TacticsView | null = me?.commands
    ? {
        commands: [...me.commands],
        charge: me.charge ?? 0,
        surge: me.surge ?? 0,
        summon: me.summon
          ? {
              name: me.summon.name,
              mpCost: mpCostFor(me, me.summon.effect.mpCost),
              target: me.summon.effect.target,
              ready: !me.done?.includes('summon'),
            }
          : null,
        echo: state.lastSpell
          ? { name: state.lastSpell.name, target: state.lastSpell.effect.target }
          : null,
      }
    : null;
  return {
    mode: state.mode ?? 'pve',
    round: state.round,
    awaiting: state.awaiting,
    yourTurn: state.awaiting === viewerId,
    outcome,
    canFlee: state.combatants.every((c) => c.side === mySide || !c.alive || c.allowsFlee),
    combatants: state.combatants.map((c) => ({
      id: c.id,
      side: side(c.side),
      name: c.name,
      level: c.level,
      hp: c.hp,
      maxHp: c.max.hp,
      mp: c.mp,
      maxMp: c.max.mp,
      statuses: c.statuses.map((s) => ({ type: s.type, turns: s.turns })),
      defending: c.defending,
      shield: c.shield?.amount ?? 0,
      alive: c.alive,
      fled: c.fled,
      you: c.id === viewerId,
      ...(c.row && { row: c.row }),
      ...(c.bracing && { bracing: true }),
    })),
    yourCards: (me?.deck ?? [])
      .filter((d) => d.qty > 0)
      .map((d) => ({
        ref: d.ref,
        cardId: d.cardId,
        name: d.name,
        kind: d.kind,
        tier: d.tier,
        qty: d.qty,
        key: d.key,
        mpCost: me ? mpCostFor(me, d.effect.mpCost) : d.effect.mpCost,
        target: d.effect.target,
        spentOnUse: d.effect.consume,
      })),
    ...(tactics && { tactics }),
    events,
  };
}

// Loading, saving and closing battles, shared by PvE (rpc/battle.ts) and PvP
// (rpc/pvp.ts). A battle has one or more people in it (game.battle_participants); with
// more than one, the awaited player has battleTurnSeconds to act, after which anyone's
// next request applies a Defend for them, so nobody can stall a fight.
import {
  actTimeout,
  type BattleEvent,
  type BattleState,
  type Outcome,
} from '../core/battle/engine';
import { battleView, type BattleView } from '../core/battle/view';
import {
  partyResult,
  type DeckRow,
  type MemberInput,
  type MemberResult,
  type PartyResult,
  type Steal,
} from '../core/encounter';
import { BATTLE_CONFLICT_MESSAGE, isRpcError } from '../core/ledger';
import { pvpResult } from '../core/pvp';
import type { SeasonSettings } from '../core/settings';
import { iso } from './admin';
import { withDb } from './db';
import { loadMonsters, loadSettings } from './world';

export function combatantIdFor(userId: string): string {
  return `p:${userId}`;
}

export interface Participant {
  userId: string;
  combatantId: string;
  remote: boolean;
}

export interface BattleRow {
  id: string;
  seasonId: string;
  leaderId: string;
  kind: 'pve' | 'pvp';
  source: 'roamer' | 'lair' | 'pvp';
  sourceRef: string;
  seed: string;
  state: BattleState;
  version: number;
  status: string;
  expired: boolean;
  turnDeadline: string | null;
  turnOverdue: boolean;
  lastEvents: BattleEvent[];
  result: StoredResult | null;
  participants: Participant[];
}

/** What game.commit_battle_multi returns and stores. */
export interface StoredResult extends Omit<PartyResult, 'members' | 'steal'> {
  members: (MemberResult & { keyGranted: string | null })[];
  steal: (Steal & { taken: boolean }) | null;
}

const BATTLE_COLUMNS = `b.id::text AS id, b.season_id::text AS season_id, b.user_id::text AS leader,
  b.kind, b.source, b.source_ref, b.seed, b.state::text AS state, b.version, b.status,
  b.expires_at < now() AS expired, ${iso('b.turn_deadline')} AS turn_deadline,
  COALESCE(b.turn_deadline < now(), false) AS overdue, b.last_events::text AS last_events,
  b.result::text AS result`;

function toRow(nk: nkruntime.Nakama, r: Record<string, unknown>): BattleRow {
  const id = String(r.id);
  const participants = nk
    .sqlQuery(
      `SELECT user_id::text AS u, combatant_id, remote FROM game.battle_participants
       WHERE battle_id = $1 ORDER BY combatant_id`,
      [id],
    )
    .map((p) => ({
      userId: String(p.u),
      combatantId: String(p.combatant_id),
      remote: p.remote === true,
    }));
  const source = String(r.source);
  return {
    id,
    seasonId: String(r.season_id),
    leaderId: String(r.leader),
    kind: r.kind === 'pvp' ? 'pvp' : 'pve',
    source: source === 'lair' ? 'lair' : source === 'pvp' ? 'pvp' : 'roamer',
    sourceRef: String(r.source_ref),
    seed: String(r.seed),
    state: JSON.parse(String(r.state)) as BattleState,
    version: Number(r.version),
    status: String(r.status),
    expired: r.expired === true,
    turnDeadline: r.turn_deadline === null ? null : String(r.turn_deadline),
    turnOverdue: r.overdue === true,
    lastEvents: JSON.parse(String(r.last_events)) as BattleEvent[],
    result: r.result === null ? null : (JSON.parse(String(r.result)) as StoredResult),
    participants,
  };
}

/** The open battle the player is in (as leader, member or PvP opponent), if any. */
export function loadActiveBattle(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
): BattleRow | null {
  return withDb(logger, 'load battle', () => {
    const r = nk.sqlQuery(
      `SELECT ${BATTLE_COLUMNS} FROM game.battle_participants p
       JOIN game.battles b ON b.id = p.battle_id
       WHERE p.user_id = $1 AND p.active AND b.status = 'active'`,
      [userId],
    )[0];
    return r ? toRow(nk, r) : null;
  });
}

/** A battle by id, open or finished, if the player was in it. */
export function loadBattleFor(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battleId: string,
  userId: string,
): BattleRow | null {
  return withDb(logger, 'load battle', () => {
    const r = nk.sqlQuery(
      `SELECT ${BATTLE_COLUMNS} FROM game.battles b
       WHERE b.id = $1 AND EXISTS (SELECT 1 FROM game.battle_participants p
                                   WHERE p.battle_id = b.id AND p.user_id = $2)`,
      [battleId, userId],
    )[0];
    return r ? toRow(nk, r) : null;
  });
}

function loadBattleById(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battleId: string,
): BattleRow | null {
  return withDb(logger, 'load battle', () => {
    const r = nk.sqlQuery(`SELECT ${BATTLE_COLUMNS} FROM game.battles b WHERE b.id = $1`, [
      battleId,
    ])[0];
    return r ? toRow(nk, r) : null;
  });
}

export function idleExpiry(settings: SeasonSettings): string {
  return new Date(Date.now() + settings.battleIdleMinutes * 60_000).toISOString();
}

/** With more than one person in the fight, the awaited one must act by this time. */
export function turnDeadline(
  state: BattleState,
  people: number,
  settings: SeasonSettings,
): string | null {
  if (people < 2 || !state.awaiting || state.outcome) return null;
  return new Date(Date.now() + settings.battleTurnSeconds * 1000).toISOString();
}

/** The Deck rows of a player (Key copies and Common stacks), for a battle snapshot. */
export function deckRows(nk: nkruntime.Nakama, userId: string, seasonId: string): DeckRow[] {
  const keys = nk.sqlQuery(
    `SELECT i.id::text AS ref, d.id::text AS card_id, d.name, d.kind, d.tier,
            d.battle_effect::text AS effect
     FROM game.card_instances i JOIN game.card_defs d ON d.id = i.card_def_id
     WHERE i.owner_user_id = $1 AND i.season_id = $2 AND i.zone = 'deck'`,
    [userId, seasonId],
  );
  const stacks = nk.sqlQuery(
    `SELECT d.id::text AS card_id, d.name, d.kind, d.tier, s.qty, d.battle_effect::text AS effect
     FROM game.stacks s JOIN game.card_defs d ON d.id = s.card_def_id
     WHERE s.user_id = $1 AND s.season_id = $2 AND s.zone = 'deck'`,
    [userId, seasonId],
  );
  return [
    ...keys.map((r) => ({
      ref: String(r.ref),
      cardId: String(r.card_id),
      name: String(r.name),
      kind: String(r.kind),
      tier: String(r.tier),
      qty: 1,
      key: true,
      battleEffect: JSON.parse(String(r.effect)) as unknown,
    })),
    ...stacks.map((r) => ({
      ref: String(r.card_id),
      cardId: String(r.card_id),
      name: String(r.name),
      kind: String(r.kind),
      tier: String(r.tier),
      qty: Number(r.qty),
      key: false,
      battleEffect: JSON.parse(String(r.effect)) as unknown,
    })),
  ];
}

export type CloseOutcome = Outcome | 'expired';

export interface ResultView {
  /** From this player's point of view. */
  outcome: CloseOutcome;
  xp: number;
  level: number;
  levelUp: boolean;
  currency: number;
  loot: { cardId: string; name: string; qty: number }[];
  keyCard: { cardId: string; number: number; name: string } | null;
  spent: { name: string; qty: number }[];
  /** PvP: the item this player lost to, or won from, the other. */
  lost: { name: string } | null;
  won: { name: string } | null;
}

function cardNames(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  ids: string[],
): Record<string, { name: string; number: number }> {
  if (ids.length === 0) return {};
  const rows = withDb(logger, 'card names', () =>
    nk.sqlQuery(
      `SELECT id::text AS id, name, COALESCE(number, 0) AS number FROM game.card_defs
       WHERE id = ANY(string_to_array($1, ',')::uuid[])`,
      [[...new Set(ids)].join(',')],
    ),
  );
  return Object.fromEntries(
    rows.map((r) => [String(r.id), { name: String(r.name), number: Number(r.number) }]),
  );
}

/** The battle outcome as one player sees it (the challenged side's win is a 'victory'). */
export function outcomeFor(battle: BattleRow, userId: string, outcome: CloseOutcome): CloseOutcome {
  const me = battle.state.combatants.find((c) => c.id === combatantIdFor(userId));
  if (me?.side !== 'monsters') return outcome;
  if (outcome === 'victory') return 'defeat';
  if (outcome === 'defeat') return 'victory';
  return outcome;
}

/** One player's share of a stored result. */
export function resultViewFor(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  state: BattleState,
  stored: StoredResult,
  userId: string,
): ResultView {
  const mine = stored.members.find((m) => m.userId === userId);
  const names = cardNames(nk, logger, [
    ...(mine?.loot ?? []).map((l) => l.cardId),
    ...(mine?.consumeStacks ?? []).map((c) => c.cardId),
    ...(mine?.keyReward ? [mine.keyReward] : []),
  ]);
  const me = state.combatants.find((c) => c.id === combatantIdFor(userId));
  const status = battle.status === 'active' ? 'expired' : battle.status;
  const steal = stored.steal && stored.steal.taken ? stored.steal : null;
  return {
    outcome: outcomeFor(battle, userId, status as CloseOutcome),
    xp: mine?.xp ?? 0,
    level: mine?.level ?? 1,
    levelUp: mine?.levelUp ?? false,
    currency: mine?.currency ?? 0,
    loot: (mine?.loot ?? []).map((l) => ({ ...l, name: names[l.cardId]?.name ?? 'Unknown card' })),
    keyCard:
      mine?.keyGranted && mine.keyReward
        ? {
            cardId: mine.keyReward,
            number: names[mine.keyReward]?.number ?? 0,
            name: names[mine.keyReward]?.name ?? 'Key card',
          }
        : null,
    spent: [
      ...(mine?.consumeKeys ?? []).map((ref) => ({
        name: me?.deck.find((d) => d.ref === ref)?.name ?? 'Key card',
        qty: 1,
      })),
      ...(mine?.consumeStacks ?? []).map((c) => ({
        name: names[c.cardId]?.name ?? 'Card',
        qty: c.qty,
      })),
    ],
    lost: steal && steal.from === userId ? { name: steal.name } : null,
    won: steal && steal.to === userId ? { name: steal.name } : null,
  };
}

function memberInputs(nk: nkruntime.Nakama, battle: BattleRow): MemberInput[] {
  return battle.participants.map((p) => {
    const r = nk.sqlQuery(
      'SELECT level, xp::float8 AS xp FROM game.players WHERE user_id = $1 AND season_id = $2',
      [p.userId, battle.seasonId],
    )[0];
    return {
      userId: p.userId,
      combatantId: p.combatantId,
      xp: Number(r?.xp ?? 0),
      level: Number(r?.level ?? 1),
    };
  });
}

/** What closing this battle changes for everyone in it. */
function closingResult(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  state: BattleState,
  outcome: CloseOutcome,
): PartyResult {
  const settings = loadSettings(nk, battle.seasonId);
  const members = withDb(logger, 'load players', () => memberInputs(nk, battle));
  if (battle.kind === 'pvp') {
    const challenger = members.find((m) => m.userId === battle.leaderId);
    const challenged = members.find((m) => m.userId !== battle.leaderId);
    if (!challenger || !challenged) throw new Error('a PvP battle needs two players');
    return pvpResult({
      state: outcome === 'expired' ? { ...state, outcome: null } : state,
      seed: battle.seed,
      challenger,
      challenged,
      settings,
    });
  }
  let keyReward: string | null = null;
  if (battle.source === 'lair') {
    const lair = nk.sqlQuery('SELECT reward_card_id::text AS r FROM game.lairs WHERE id = $1', [
      battle.sourceRef,
    ])[0];
    keyReward = lair && lair.r !== null ? String(lair.r) : null;
  }
  const monsterIds = state.combatants.flatMap((c) => (c.monsterId ? [c.monsterId] : []));
  return partyResult({
    state: outcome === 'expired' ? { ...state, outcome: 'fled' } : state,
    seed: battle.seed,
    members,
    leaderId: battle.leaderId,
    monsters: loadMonsters(nk, logger, monsterIds),
    settings,
    keyReward,
    spawnId: battle.source === 'roamer' ? battle.sourceRef : null,
    lairId: battle.source === 'lair' ? battle.sourceRef : null,
  });
}

/** Commits a finished battle for everyone in it; returns the stored result. */
export function commitBattle(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  state: BattleState,
  outcome: CloseOutcome,
  action: unknown,
  events: BattleEvent[] = [],
): StoredResult {
  const result = closingResult(nk, logger, battle, state, outcome);
  const committed = withDb(logger, 'commit_battle_multi', () =>
    nk.sqlQuery(
      `SELECT game.commit_battle_multi($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb,
                                       $7::jsonb)::text AS r`,
      [
        battle.id,
        battle.version,
        outcome,
        JSON.stringify(state),
        action === null ? null : JSON.stringify(action),
        JSON.stringify(result),
        JSON.stringify(events),
      ],
    ),
  )[0];
  return JSON.parse(String(committed?.r)) as StoredResult;
}

/** Saves an unfinished turn; returns the new version. */
export function saveTurn(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  state: BattleState,
  action: unknown,
  events: BattleEvent[],
): number {
  const settings = loadSettings(nk, battle.seasonId);
  return withDb(logger, 'save_battle_state', () =>
    Number(
      nk.sqlQuery(
        `SELECT game.save_battle_state($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::timestamptz,
                                       $7::timestamptz) AS v`,
        [
          battle.id,
          battle.version,
          JSON.stringify(state),
          JSON.stringify(action),
          JSON.stringify(events),
          idleExpiry(settings),
          turnDeadline(state, battle.participants.length, settings),
        ],
      )[0]?.v,
    ),
  );
}

function isConflict(err: unknown): boolean {
  return isRpcError(err) && err.message === BATTLE_CONFLICT_MESSAGE;
}

/** Closes an idle battle as if everyone fled: cards already spent stay spent. */
export function expireBattle(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
): void {
  try {
    commitBattle(nk, logger, battle, battle.state, 'expired', null);
  } catch (err) {
    // Another request closed or advanced it first; that one wins.
    if (!isConflict(err)) throw err;
  }
}

/**
 * Brings an open battle up to date: closes it if idle, or plays a Defend for a player
 * whose turn ran out. Returns the battle as it now stands (possibly closed), or null if
 * it is gone.
 */
export function catchUp(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
): BattleRow | null {
  let current: BattleRow | null = battle;
  // Each timeout gives the next player a fresh deadline, so this loops at most twice.
  for (let i = 0; i < 3 && current && current.status === 'active'; i += 1) {
    if (current.expired) {
      expireBattle(nk, logger, current);
    } else if (current.turnOverdue && current.state.awaiting && !current.state.outcome) {
      const next = actTimeout(current.state);
      const action = { type: 'timeout', actor: current.state.awaiting };
      try {
        if (next.state.outcome) {
          commitBattle(nk, logger, current, next.state, next.state.outcome, action, next.events);
        } else {
          saveTurn(nk, logger, current, next.state, action, next.events);
        }
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    } else {
      return current;
    }
    current = loadBattleById(nk, logger, current.id);
  }
  return current;
}

export interface BattleResponse {
  battleId: string;
  version: number;
  turnDeadline: string | null;
  battle: BattleView;
  result: ResultView | null;
}

/** The response for one player: the view from their seat, and their result if it ended. */
export function respondFor(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  userId: string,
  events: BattleEvent[],
): string {
  const view = battleView(battle.state, combatantIdFor(userId), events);
  const result =
    battle.status !== 'active' && battle.result
      ? resultViewFor(nk, logger, battle, battle.state, battle.result, userId)
      : null;
  const body: BattleResponse = {
    battleId: battle.id,
    version: battle.version,
    turnDeadline: battle.status === 'active' ? battle.turnDeadline : null,
    battle: view,
    result,
  };
  return JSON.stringify(body);
}

/** Reloads a battle after a write and responds with the given events. */
export function respondAfter(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battleId: string,
  userId: string,
  events: BattleEvent[],
): string {
  const battle = loadBattleById(nk, logger, battleId);
  if (!battle) throw new Error('battle vanished');
  return respondFor(nk, logger, battle, userId, events);
}

/** Closes idle battles and lapsed PvP challenges (scheduler). Returns battles closed. */
export function closeExpiredBattles(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  limit: number,
): number {
  withDb(logger, 'expire pvp challenges', () => {
    nk.sqlQuery('SELECT game.expire_pvp_challenges(NULL)', []);
  });
  const ids = withDb(logger, 'expired battles', () =>
    nk.sqlQuery(
      `SELECT id::text AS id FROM game.battles
       WHERE status = 'active' AND expires_at < now() ORDER BY expires_at LIMIT $1`,
      [limit],
    ),
  );
  let closed = 0;
  for (const r of ids) {
    // One battle that can't be closed must not hold up the others.
    try {
      const battle = loadBattleById(nk, logger, String(r.id));
      if (battle?.status === 'active' && battle.expired) {
        expireBattle(nk, logger, battle);
        closed += 1;
      }
    } catch (err) {
      logger.error('could not expire battle %s: %s', String(r.id), String(err));
    }
  }
  return closed;
}

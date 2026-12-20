// PvE battles over RPCs. The engine is pure (core/battle/engine.ts); these wrappers load
// the battle, apply one action, and save. Starting freezes the Deck and ending commits
// every card spent, XP, currency and loot in one transaction (game.commit_battle).
import {
  act,
  ActionError,
  parseAction,
  startBattle,
  type BattleState,
} from '../core/battle/engine';
import { battleView, type BattleView } from '../core/battle/view';
import { parseUuid } from '../core/cards';
import {
  battleResult,
  deckFingerprint,
  monsterCombatant,
  playerCombatant,
  type DeckRow,
} from '../core/encounter';
import { Codes, rpcError } from '../core/errors';
import { distanceMeters } from '../core/geo';
import { BATTLE_CONFLICT_MESSAGE, isRpcError } from '../core/ledger';
import { findSpawn, geohashBounds, parseSpawnId, timeBucket } from '../core/spawns';
import type { SeasonSettings } from '../core/settings';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { loadMonsters, loadSettings, loadSpawnWorld, requireFreshLocation } from './world';

const MONSTER_ID = 'm1';

function playerCombatantId(userId: string): string {
  return `p:${userId}`;
}

interface BattleRow {
  id: string;
  seasonId: string;
  userId: string;
  source: 'roamer' | 'lair';
  sourceRef: string;
  seed: string;
  state: BattleState;
  version: number;
  expired: boolean;
}

function loadActiveBattle(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  userId: string,
): BattleRow | null {
  const r = withDb(logger, 'load battle', () =>
    nk.sqlQuery(
      `SELECT id::text AS id, season_id::text AS season_id, user_id::text AS user_id, source,
              source_ref, seed, state::text AS state, version, expires_at < now() AS expired
       FROM game.battles WHERE user_id = $1 AND status = 'active'`,
      [userId],
    ),
  )[0];
  if (!r) return null;
  return {
    id: String(r.id),
    seasonId: String(r.season_id),
    userId: String(r.user_id),
    source: r.source === 'lair' ? 'lair' : 'roamer',
    sourceRef: String(r.source_ref),
    seed: String(r.seed),
    state: JSON.parse(String(r.state)) as BattleState,
    version: Number(r.version),
    expired: r.expired === true,
  };
}

function expiresAt(settings: SeasonSettings): string {
  return new Date(Date.now() + settings.battleIdleMinutes * 60_000).toISOString();
}

function deckRows(nk: nkruntime.Nakama, userId: string, seasonId: string): DeckRow[] {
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

interface ResultView {
  outcome: string;
  xp: number;
  level: number;
  levelUp: boolean;
  currency: number;
  loot: { cardId: string; name: string; qty: number }[];
  keyCard: { cardId: string; number: number; name: string } | null;
  spent: { name: string; qty: number }[];
}

/** Commits a finished battle and describes the result for the player. */
function commit(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
  state: BattleState,
  outcome: 'victory' | 'defeat' | 'fled' | 'expired',
  action: unknown,
): ResultView {
  const playerId = playerCombatantId(battle.userId);
  const player = withDb(logger, 'load player', () =>
    nk.sqlQuery(
      'SELECT level, xp::float8 AS xp FROM game.players WHERE user_id = $1 AND season_id = $2',
      [battle.userId, battle.seasonId],
    ),
  )[0];
  const settings = loadSettings(nk, battle.seasonId);
  const monsterIds = state.combatants.flatMap((c) => (c.monsterId ? [c.monsterId] : []));
  let keyReward: string | null = null;
  if (battle.source === 'lair') {
    const lair = nk.sqlQuery('SELECT reward_card_id::text AS r FROM game.lairs WHERE id = $1', [
      battle.sourceRef,
    ])[0];
    keyReward = lair && lair.r !== null ? String(lair.r) : null;
  }
  const result = battleResult({
    state: outcome === 'expired' ? { ...state, outcome: 'fled' } : state,
    seed: battle.seed,
    playerId,
    playerXp: Number(player?.xp ?? 0),
    playerLevel: Number(player?.level ?? 1),
    monsters: loadMonsters(nk, logger, monsterIds),
    settings,
    keyReward,
    spawnId: battle.source === 'roamer' ? battle.sourceRef : null,
    lairId: battle.source === 'lair' ? battle.sourceRef : null,
  });

  const committed = withDb(logger, 'commit_battle', () =>
    nk.sqlQuery(
      'SELECT game.commit_battle($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)::text AS r',
      [
        battle.id,
        battle.version,
        outcome,
        JSON.stringify(state),
        action === null ? null : JSON.stringify(action),
        JSON.stringify(result),
      ],
    ),
  )[0];
  const final = JSON.parse(String(committed?.r)) as typeof result & { keyGranted: string | null };

  const names = cardNames(nk, logger, [
    ...final.loot.map((l) => l.cardId),
    ...final.consumeStacks.map((c) => c.cardId),
    ...(final.keyReward ? [final.keyReward] : []),
  ]);
  const me = state.combatants.find((c) => c.id === playerId);
  return {
    outcome,
    xp: final.xp,
    level: final.level,
    levelUp: final.levelUp,
    currency: final.currency,
    loot: final.loot.map((l) => ({ ...l, name: names[l.cardId]?.name ?? 'Unknown card' })),
    keyCard:
      final.keyGranted && final.keyReward
        ? {
            cardId: final.keyReward,
            number: names[final.keyReward]?.number ?? 0,
            name: names[final.keyReward]?.name ?? 'Key card',
          }
        : null,
    spent: [
      ...final.consumeKeys.map((ref) => ({
        name: me?.deck.find((d) => d.ref === ref)?.name ?? 'Key card',
        qty: 1,
      })),
      ...final.consumeStacks.map((c) => ({ name: names[c.cardId]?.name ?? 'Card', qty: c.qty })),
    ],
  };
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

/** Closes an idle battle as if the player fled: cards already spent stay spent. */
export function expireBattle(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  battle: BattleRow,
): void {
  try {
    commit(nk, logger, battle, battle.state, 'expired', null);
  } catch (err) {
    // Another request closed or advanced it first; that one wins.
    if (!(isRpcError(err) && err.message === BATTLE_CONFLICT_MESSAGE)) throw err;
  }
}

function actionError(err: unknown): never {
  if (err instanceof ActionError) throw rpcError(Codes.FAILED_PRECONDITION, err.message);
  throw err;
}

function respond(view: BattleView, battleId: string, result: ResultView | null): string {
  return JSON.stringify({ battleId, battle: view, result });
}

/**
 * Starts a fight (attested envelope). Body: `{ spawnId }` for a roaming monster, or
 * `{ lairId }` for a boss lair. The player must be within the engage radius of their
 * verified location.
 */
export function rpcBattleStart(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);

  const open = loadActiveBattle(nk, logger, userId);
  if (open && open.expired) expireBattle(nk, logger, open);
  else if (open) throw rpcError(Codes.FAILED_PRECONDITION, 'finish your current battle first');

  let monsterId: string;
  let source: 'roamer' | 'lair';
  let sourceRef: string;
  if (typeof body.spawnId === 'string') {
    const parsed = parseSpawnId(body.spawnId);
    const bucket = timeBucket(Date.now(), settings.spawnBucketMinutes);
    if (!parsed || (parsed.bucket !== bucket && parsed.bucket !== bucket - 1)) {
      throw rpcError(Codes.NOT_FOUND, 'that monster has wandered off');
    }
    const cell = geohashBounds(parsed.cell);
    const center = { lat: (cell.minLat + cell.maxLat) / 2, lng: (cell.minLng + cell.maxLng) / 2 };
    const world = loadSpawnWorld(nk, logger, seasonId, settings, center, 200);
    const spawn = findSpawn(world, body.spawnId);
    if (!spawn) throw rpcError(Codes.NOT_FOUND, 'that monster has wandered off');
    if (distanceMeters(here, spawn) > settings.engageMeters) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'get closer to fight');
    }
    const beaten = nk.sqlQuery(
      'SELECT 1 FROM game.spawn_defeats WHERE user_id = $1 AND spawn_id = $2',
      [userId, spawn.spawnId],
    );
    if (beaten.length > 0)
      throw rpcError(Codes.FAILED_PRECONDITION, 'you already beat that monster');
    monsterId = spawn.monsterId;
    source = 'roamer';
    sourceRef = spawn.spawnId;
  } else if (body.lairId !== undefined) {
    const lairId = parseUuid(body.lairId, 'lairId');
    const lair = withDb(logger, 'load lair', () =>
      nk.sqlQuery(
        `SELECT l.monster_id::text AS monster_id,
                ST_Distance(l.point, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography)::float8 AS d,
                EXISTS (SELECT 1 FROM game.lair_defeats x WHERE x.lair_id = l.id AND x.user_id = $2
                        AND x.defeated_at + make_interval(mins => l.respawn_minutes) > now()) AS resting
         FROM game.lairs l WHERE l.id = $1 AND l.season_id = $5`,
        [lairId, userId, here.lng, here.lat, seasonId],
      ),
    )[0];
    if (!lair) throw rpcError(Codes.NOT_FOUND, 'lair not found');
    if (Number(lair.d) > settings.engageMeters)
      throw rpcError(Codes.FAILED_PRECONDITION, 'get closer to fight');
    if (lair.resting === true)
      throw rpcError(Codes.FAILED_PRECONDITION, 'this lair is empty for now');
    monsterId = String(lair.monster_id);
    source = 'lair';
    sourceRef = lairId;
  } else {
    throw rpcError(Codes.INVALID_ARGUMENT, 'give spawnId or lairId');
  }

  const monster = loadMonsters(nk, logger, [monsterId])[monsterId];
  if (!monster) throw rpcError(Codes.NOT_FOUND, 'that monster has wandered off');

  const { player, rows } = withDb(logger, 'battle setup', () => {
    nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
    const p = nk.sqlQuery(
      `SELECT p.level, u.username FROM game.players p JOIN public.users u ON u.id = p.user_id
       WHERE p.user_id = $1 AND p.season_id = $2`,
      [userId, seasonId],
    )[0];
    return { player: p, rows: deckRows(nk, userId, seasonId) };
  });

  const playerId = playerCombatantId(userId);
  const seed = nk.base16Encode(nk.secureRandomBytes(16));
  const level = Number(player?.level ?? 1);
  let started;
  try {
    started = startBattle(seed, [
      playerCombatant(playerId, userId, String(player?.username ?? 'You'), level, rows),
      monsterCombatant(MONSTER_ID, monster),
    ]);
  } catch (err) {
    actionError(err);
  }

  const battleId = withDb(logger, 'start_battle', () =>
    String(
      nk.sqlQuery(
        'SELECT game.start_battle($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::timestamptz)::text AS id',
        [
          userId,
          seasonId,
          source,
          sourceRef,
          seed,
          JSON.stringify(started.state),
          JSON.stringify(deckFingerprint(rows)),
          expiresAt(settings),
        ],
      )[0]?.id,
    ),
  );

  let result: ResultView | null = null;
  if (started.state.outcome) {
    const battle = loadActiveBattle(nk, logger, userId);
    if (battle) result = commit(nk, logger, battle, started.state, started.state.outcome, null);
  }
  return respond(battleView(started.state, playerId, started.events), battleId, result);
}

/** Applies one action (attested envelope). Body: `{ battleId, action }`. */
export function rpcBattleAction(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const battleId = parseUuid(body.battleId, 'battleId');
  const battle = loadActiveBattle(nk, logger, userId);
  if (!battle || battle.id !== battleId) throw rpcError(Codes.NOT_FOUND, 'that battle is over');
  if (battle.expired) {
    expireBattle(nk, logger, battle);
    throw rpcError(Codes.FAILED_PRECONDITION, 'that battle timed out');
  }

  const playerId = playerCombatantId(userId);
  let next;
  try {
    const action = parseAction(body.action);
    next = act(battle.state, playerId, action);
  } catch (err) {
    actionError(err);
  }
  const action = body.action as unknown;

  const outcome = next.state.outcome;
  if (outcome) {
    const result = commit(nk, logger, battle, next.state, outcome, action);
    return respond(battleView(next.state, playerId, next.events), battle.id, result);
  }
  const settings = loadSettings(nk, battle.seasonId);
  withDb(logger, 'save_battle_turn', () => {
    nk.sqlQuery('SELECT game.save_battle_turn($1, $2, $3::jsonb, $4::jsonb, $5::timestamptz)', [
      battle.id,
      battle.version,
      JSON.stringify(next.state),
      JSON.stringify(action),
      expiresAt(settings),
    ]);
  });
  return respond(battleView(next.state, playerId, next.events), battle.id, null);
}

/** The caller's open battle, to resume after the app restarts: `{ battleId, battle }` or nulls. */
export function rpcBattleGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const battle = loadActiveBattle(nk, logger, userId);
  if (!battle) return JSON.stringify({ battleId: null, battle: null, result: null });
  if (battle.expired) {
    expireBattle(nk, logger, battle);
    return JSON.stringify({ battleId: null, battle: null, result: null });
  }
  return respond(battleView(battle.state, playerCombatantId(userId), []), battle.id, null);
}

/** Closes idle battles (scheduler, http_key). Returns how many were closed. */
export function closeExpiredBattles(
  nk: nkruntime.Nakama,
  logger: nkruntime.Logger,
  limit: number,
): number {
  const users = withDb(logger, 'expired battles', () =>
    nk.sqlQuery(
      `SELECT user_id::text AS u FROM game.battles
       WHERE status = 'active' AND expires_at < now() ORDER BY expires_at LIMIT $1`,
      [limit],
    ),
  );
  let closed = 0;
  for (const r of users) {
    // One battle that can't be closed must not hold up the others.
    try {
      const battle = loadActiveBattle(nk, logger, String(r.u));
      if (battle?.expired) {
        expireBattle(nk, logger, battle);
        closed += 1;
      }
    } catch (err) {
      logger.error('could not expire the battle of %s: %s', String(r.u), String(err));
    }
  }
  return closed;
}

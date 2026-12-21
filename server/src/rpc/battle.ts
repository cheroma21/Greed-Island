// PvE battles over RPCs: solo, with the party, and with friends joining remotely. The
// engine is pure (core/battle/engine.ts); these wrappers load the battle, apply one
// action, and save. Starting freezes every Deck in the fight and ending commits every
// card spent, XP, currency and loot in one transaction (game.commit_battle_multi).
import {
  act,
  ActionError,
  parseAction,
  startBattle,
  type CombatantSetup,
} from '../core/battle/engine';
import { parseUuid } from '../core/cards';
import { deckFingerprint, monsterCombatant, playerCombatant } from '../core/encounter';
import { Codes, rpcError } from '../core/errors';
import { distanceMeters } from '../core/geo';
import { parseObjectPayload } from '../core/payload';
import { findSpawn, geohashBounds, parseSpawnId, timeBucket } from '../core/spawns';
import { readAttestedRequest } from './attest';
import {
  catchUp,
  combatantIdFor,
  commitBattle,
  deckRows,
  idleExpiry,
  loadActiveBattle,
  loadBattleFor,
  respondAfter,
  respondFor,
  saveTurn,
  turnDeadline,
} from './battleStore';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { membersWithLeader, partyOf } from './parties';
import { readyRemoteFriends } from './remote';
import { loadMonsters, loadSettings, loadSpawnWorld, requireFreshLocation } from './world';

const MONSTER_ID = 'm1';
const MAX_REMOTE = 2;

function actionError(err: unknown): never {
  if (err instanceof ActionError) throw rpcError(Codes.FAILED_PRECONDITION, err.message);
  throw err;
}

/** Players who can't be pulled into a fight right now: in a battle or a PvP challenge. */
function busyPlayers(nk: nkruntime.Nakama, seasonId: string, ids: string[]): Set<string> {
  if (ids.length === 0) return new Set();
  nk.sqlQuery(
    "SELECT game.expire_pvp_challenges(u) FROM unnest(string_to_array($1, ',')::uuid[]) u",
    [ids.join(',')],
  );
  return new Set(
    nk
      .sqlQuery(
        `SELECT user_id::text AS id FROM game.players
         WHERE season_id = $2 AND user_id = ANY(string_to_array($1, ',')::uuid[])
           AND (deck_frozen OR EXISTS (SELECT 1 FROM game.battle_participants b
                                       WHERE b.user_id = players.user_id AND b.active))`,
        [ids.join(','), seasonId],
      )
      .map((r) => String(r.id)),
  );
}

function parseRemote(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_REMOTE) {
    throw rpcError(Codes.INVALID_ARGUMENT, `remote must list at most ${MAX_REMOTE} friends`);
  }
  const ids = raw.map((v) => parseUuid(v, 'remote'));
  if (new Set(ids).size !== ids.length) throw rpcError(Codes.INVALID_ARGUMENT, 'remote repeats');
  return ids;
}

/**
 * Starts a fight (attested envelope). Body: `{ spawnId }` for a roaming monster, or
 * `{ lairId }` for a boss lair; the player must be within the engage radius of their
 * verified location. `withParty: true` (party leader only) brings every party member
 * proven to be with the leader and free to fight. `remote: [userId]` spends a remote
 * party card to add up to two friends who offered to join (remote_ready).
 * Returns `{ battleId, version, turnDeadline, battle, result, joined }`.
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
  const remote = parseRemote(body.remote);
  if (body.withParty !== undefined && typeof body.withParty !== 'boolean') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'withParty must be true or false');
  }

  const open = loadActiveBattle(nk, logger, userId);
  if (open && catchUp(nk, logger, open)?.status === 'active') {
    throw rpcError(Codes.FAILED_PRECONDITION, 'finish your current battle first');
  }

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

  // Who fights: the leader, party members here with them, and remote friends.
  let inPerson: string[] = [];
  if (body.withParty === true) {
    const party = partyOf(nk, userId, seasonId);
    if (!party) throw rpcError(Codes.FAILED_PRECONDITION, 'you are not in a party');
    if (party.leaderId !== userId) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'only your party leader can start a party battle');
    }
    inPerson = membersWithLeader(nk, party, settings, {
      lat: here.lat,
      lng: here.lng,
      radiusM: settings.engageMeters,
    });
  }
  if (remote.length > 0) {
    const ready = new Set(readyRemoteFriends(nk, userId, seasonId).map((f) => f.userId));
    const missing = remote.filter((id) => !ready.has(id) || inPerson.includes(id));
    if (missing.length > 0) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'a friend you picked is no longer ready to join');
    }
  }
  const busy = withDb(logger, 'busy players', () =>
    busyPlayers(nk, seasonId, [...inPerson, ...remote]),
  );
  if (remote.some((id) => busy.has(id))) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'a friend you picked is busy in another fight');
  }
  inPerson = inPerson.filter((id) => !busy.has(id));
  const people = [
    { userId, remote: false },
    ...inPerson.map((id) => ({ userId: id, remote: false })),
    ...remote.map((id) => ({ userId: id, remote: true })),
  ];

  const loaded = withDb(logger, 'battle setup', () =>
    people.map((p) => {
      nk.sqlExec('SELECT game.ensure_player($1, $2)', [p.userId, seasonId]);
      const row = nk.sqlQuery(
        `SELECT p.level, u.username FROM game.players p JOIN public.users u ON u.id = p.user_id
         WHERE p.user_id = $1 AND p.season_id = $2`,
        [p.userId, seasonId],
      )[0];
      return {
        ...p,
        level: Number(row?.level ?? 1),
        username: String(row?.username ?? 'Player'),
        rows: deckRows(nk, p.userId, seasonId),
      };
    }),
  );

  const seed = nk.base16Encode(nk.secureRandomBytes(16));
  const setups: CombatantSetup[] = loaded.map((p) =>
    playerCombatant(combatantIdFor(p.userId), p.userId, p.username, p.level, p.rows),
  );
  setups.push(monsterCombatant(MONSTER_ID, monster));
  let started;
  try {
    started = startBattle(seed, setups);
  } catch (err) {
    actionError(err);
  }

  const battleId = withDb(logger, 'start_battle_multi', () =>
    String(
      nk.sqlQuery(
        `SELECT game.start_battle_multi($1, $2, 'pve', $3, $4, $5, $6::jsonb, $7::jsonb,
                $8::timestamptz, $9::timestamptz, NULL, $10, $11)::text AS id`,
        [
          userId,
          seasonId,
          source,
          sourceRef,
          seed,
          JSON.stringify(started.state),
          JSON.stringify(
            loaded.map((p) => ({
              userId: p.userId,
              combatantId: combatantIdFor(p.userId),
              deck: deckFingerprint(p.rows),
              remote: p.remote,
            })),
          ),
          idleExpiry(settings),
          turnDeadline(started.state, loaded.length, settings),
          remote.length > 0,
          settings.remotePartyPerDay,
        ],
      )[0]?.id,
    ),
  );

  if (started.state.outcome) {
    const battle = loadBattleFor(nk, logger, battleId, userId);
    if (battle) {
      commitBattle(nk, logger, battle, started.state, started.state.outcome, null, started.events);
    }
  }
  const out = JSON.parse(respondAfter(nk, logger, battleId, userId, started.events)) as Record<
    string,
    unknown
  >;
  out.joined = loaded.filter((p) => p.userId !== userId).map((p) => p.username);
  return JSON.stringify(out);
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
  const open = loadActiveBattle(nk, logger, userId);
  if (!open || open.id !== battleId) throw rpcError(Codes.NOT_FOUND, 'that battle is over');
  const battle = catchUp(nk, logger, open);
  if (!battle || battle.status !== 'active') {
    if (open.expired) throw rpcError(Codes.FAILED_PRECONDITION, 'that battle timed out');
    throw rpcError(Codes.FAILED_PRECONDITION, 'that battle is over');
  }

  const me = combatantIdFor(userId);
  let next;
  try {
    const action = parseAction(body.action);
    if (battle.state.awaiting !== me && open.state.awaiting === me) {
      throw new ActionError('your turn ran out');
    }
    next = act(battle.state, me, action);
  } catch (err) {
    actionError(err);
  }
  const action = { ...(body.action as Record<string, unknown>), actor: me };
  if (next.state.outcome) {
    commitBattle(nk, logger, battle, next.state, next.state.outcome, action, next.events);
  } else {
    saveTurn(nk, logger, battle, next.state, action, next.events);
  }
  return respondAfter(nk, logger, battle.id, userId, next.events);
}

/**
 * The caller's open battle (after the app restarts, or polled while others take their
 * turns): `{ battleId, version, turnDeadline, battle, result }`, or nulls. Events are
 * those of the last turn saved; compare `version` to see whether anything happened.
 * With `{ battleId }`, also a battle that just ended, with the caller's result.
 */
export function rpcBattleGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const body = parseObjectPayload(payload);
  const open = loadActiveBattle(nk, logger, userId);
  // A battle that closes while catching up (timed out, or someone else's turn ended it)
  // is still returned once, with the caller's result.
  let battle = open ? catchUp(nk, logger, open) : null;
  if (!battle && body.battleId !== undefined) {
    battle = loadBattleFor(nk, logger, parseUuid(body.battleId, 'battleId'), userId);
  }
  if (!battle) return JSON.stringify({ battleId: null, battle: null, result: null });
  return respondFor(nk, logger, battle, userId, battle.lastEvents);
}

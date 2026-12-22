// Player-vs-player duels (GAME_DESIGN §7). Both players are proven together in person,
// neither is in ghost mode or a safe zone, and the pair is out of its cooldown. Issuing
// a challenge freezes both Decks; the challenged player sees the challenger's tier
// counts and accepts or declines. The fight is at blended levels with no fleeing, and
// the loser hands one used item to the winner (rpc/battleStore.ts commits it).
import { ActionError, startBattle } from '../core/battle/engine';
import { parseUuid } from '../core/cards';
import { deckFingerprint, playerCombatant } from '../core/encounter';
import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import { blendedLevel, challengeBlocker, tierCounts, type TierCounts } from '../core/pvp';
import type { SeasonSettings } from '../core/settings';
import { iso } from './admin';
import { readAttestedRequest } from './attest';
import {
  combatantIdFor,
  deckRows,
  idleExpiry,
  loadActiveBattle,
  respondAfter,
  turnDeadline,
} from './battleStore';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { isGhost, requireTogether } from './presence';
import { loadSettings } from './world';

function deckTiers(nk: nkruntime.Nakama, userId: string, seasonId: string): TierCounts {
  return tierCounts(
    nk
      .sqlQuery(
        `SELECT d.tier, 1 AS qty FROM game.card_instances i JOIN game.card_defs d ON d.id = i.card_def_id
         WHERE i.owner_user_id = $1 AND i.season_id = $2 AND i.zone = 'deck'
         UNION ALL
         SELECT d.tier, s.qty FROM game.stacks s JOIN game.card_defs d ON d.id = s.card_def_id
         WHERE s.user_id = $1 AND s.season_id = $2 AND s.zone = 'deck'`,
        [userId, seasonId],
      )
      .map((r) => ({ tier: String(r.tier), qty: Number(r.qty) })),
  );
}

/** Ghost mode, safe zones and the per-pair cooldown, checked at challenge and accept. */
function requireCanFight(
  nk: nkruntime.Nakama,
  a: string,
  b: string,
  seasonId: string,
  settings: SeasonSettings,
): void {
  const r = nk.sqlQuery(
    `SELECT
       EXISTS (SELECT 1 FROM game.exclusion_zones z JOIN game.location_state l
                 ON ST_Intersects(z.area, l.last_point)
               WHERE z.season_id = $3 AND z.blocks_pvp AND l.user_id IN ($1, $2))
       -- Nonprofit partner sites are always safe zones.
       OR EXISTS (SELECT 1 FROM game.partners p JOIN game.location_state l
                    ON ST_DWithin(p.point, l.last_point, p.radius_m)
                  WHERE p.kind = 'nonprofit' AND p.active AND l.user_id IN ($1, $2)) AS safe,
       (SELECT extract(epoch FROM now() - max(created_at)) / 60 FROM game.pvp_challenges
        WHERE status IN ('accepted', 'declined')
          AND ((challenger = $1 AND challenged = $2) OR (challenger = $2 AND challenged = $1))
       )::float8 AS since`,
    [a, b, seasonId],
  )[0];
  const blocker = challengeBlocker(
    {
      ghost: isGhost(nk, a) || isGhost(nk, b),
      safeZone: r?.safe === true,
      minutesSinceLast: r?.since === null || r?.since === undefined ? null : Number(r.since),
    },
    settings,
  );
  if (blocker) throw rpcError(Codes.FAILED_PRECONDITION, blocker);
}

interface ChallengeRow {
  id: string;
  challenger: string;
  challenged: string;
  status: string;
  expiresAt: string;
}

function loadChallenge(nk: nkruntime.Nakama, id: string): ChallengeRow | null {
  const r = nk.sqlQuery(
    `SELECT id::text AS id, challenger::text AS a, challenged::text AS b, status,
            ${iso('expires_at')} AS expires_at, expires_at <= now() AS lapsed
     FROM game.pvp_challenges WHERE id = $1`,
    [id],
  )[0];
  if (!r) return null;
  return {
    id: String(r.id),
    challenger: String(r.a),
    challenged: String(r.b),
    status: r.status === 'pending' && r.lapsed === true ? 'expired' : String(r.status),
    expiresAt: String(r.expires_at),
  };
}

function playerCard(nk: nkruntime.Nakama, userId: string, seasonId: string) {
  const r = nk.sqlQuery(
    `SELECT u.username, COALESCE(p.level, 1) AS level FROM public.users u
     LEFT JOIN game.players p ON p.user_id = u.id AND p.season_id = $2 WHERE u.id = $1`,
    [userId, seasonId],
  )[0];
  return {
    userId,
    username: String(r?.username ?? 'Player'),
    level: Number(r?.level ?? 1),
    tiers: deckTiers(nk, userId, seasonId),
  };
}

/** The caller's pending challenge (either way) and open battle id. */
function pvpView(nk: nkruntime.Nakama, logger: nkruntime.Logger, userId: string, seasonId: string) {
  return withDb(logger, 'pvp view', () => {
    nk.sqlQuery('SELECT game.expire_pvp_challenges($1)', [userId]);
    const r = nk.sqlQuery(
      `SELECT id::text AS id FROM game.pvp_challenges
       WHERE status = 'pending' AND (challenger = $1 OR challenged = $1)
       ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )[0];
    const c = r ? loadChallenge(nk, String(r.id)) : null;
    const battle = nk.sqlQuery(
      `SELECT battle_id::text AS id FROM game.battle_participants WHERE user_id = $1 AND active`,
      [userId],
    )[0];
    return {
      challenge: c && {
        challengeId: c.id,
        role: c.challenger === userId ? 'challenger' : 'challenged',
        expiresAt: c.expiresAt,
        you: playerCard(nk, userId, seasonId),
        opponent: playerCard(nk, c.challenger === userId ? c.challenged : c.challenger, seasonId),
      },
      battleId: battle ? String(battle.id) : null,
    };
  });
}

function context(ctx: nkruntime.Context, logger: nkruntime.Logger, nk: nkruntime.Nakama) {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  return { userId, seasonId, settings: loadSettings(nk, seasonId) };
}

/** `{ challenge, battleId }`: the caller's pending challenge with both tier counts. */
export function rpcPvpGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const { userId, seasonId } = context(ctx, logger, nk);
  return JSON.stringify(pvpView(nk, logger, userId, seasonId));
}

/** Challenges a player who is here in person (attested). Body: `{ userId }`. Freezes both Decks. */
export function rpcPvpChallenge(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const target = parseUuid(body.userId, 'userId');
  requireTogether(nk, userId, target, settings);
  requireCanFight(nk, userId, target, seasonId, settings);
  withDb(logger, 'pvp_challenge', () => {
    nk.sqlQuery('SELECT game.pvp_challenge($1, $2, $3, $4, $5)', [
      userId,
      target,
      seasonId,
      settings.pvpChallengeMinutes,
      settings.pvpCooldownMinutes,
    ]);
  });
  return JSON.stringify(pvpView(nk, logger, userId, seasonId));
}

/** Declines (challenged) or withdraws (challenger) a challenge. Body: `{ challengeId }`. */
export function rpcPvpCancel(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId } = context(ctx, logger, nk);
  const challengeId = parseUuid(parseObjectPayload(payload).challengeId, 'challengeId');
  withDb(logger, 'pvp_close', () => {
    nk.sqlQuery('SELECT game.pvp_close($1, $2)', [challengeId, userId]);
  });
  return JSON.stringify(pvpView(nk, logger, userId, seasonId));
}

/**
 * Accepts a challenge (attested; the challenged player only) and starts the fight.
 * Body: `{ challengeId }`. Returns the battle like battle_start.
 */
export function rpcPvpAccept(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const challengeId = parseUuid(body.challengeId, 'challengeId');
  const c = withDb(logger, 'load challenge', () => loadChallenge(nk, challengeId));
  if (!c || c.challenged !== userId) throw rpcError(Codes.NOT_FOUND, 'challenge not found');
  if (c.status !== 'pending') throw rpcError(Codes.FAILED_PRECONDITION, 'that challenge is over');
  if (loadActiveBattle(nk, logger, userId) || loadActiveBattle(nk, logger, c.challenger)) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'one of you is already in a battle');
  }
  requireTogether(nk, userId, c.challenger, settings);
  requireCanFight(nk, userId, c.challenger, seasonId, settings);

  const [a, b] = withDb(logger, 'pvp setup', () =>
    [c.challenger, c.challenged].map((id) => {
      const card = playerCard(nk, id, seasonId);
      return { ...card, rows: deckRows(nk, id, seasonId) };
    }),
  ) as [
    ReturnType<typeof playerCard> & { rows: ReturnType<typeof deckRows> },
    ReturnType<typeof playerCard> & { rows: ReturnType<typeof deckRows> },
  ];
  const pct = settings.pvpLevelBlendPercent;
  const seed = nk.base16Encode(nk.secureRandomBytes(16));
  let started;
  try {
    started = startBattle(
      seed,
      [
        {
          ...playerCombatant(
            combatantIdFor(a.userId),
            a.userId,
            a.username,
            blendedLevel(a.level, b.level, pct),
            a.rows,
          ),
          allowsFlee: false,
        },
        {
          ...playerCombatant(
            combatantIdFor(b.userId),
            b.userId,
            b.username,
            blendedLevel(b.level, a.level, pct),
            b.rows,
          ),
          side: 'monsters',
          allowsFlee: false,
        },
      ],
      'pvp',
    );
  } catch (err) {
    if (err instanceof ActionError) throw rpcError(Codes.FAILED_PRECONDITION, err.message);
    throw err;
  }

  const battleId = withDb(logger, 'start_battle_multi', () =>
    String(
      nk.sqlQuery(
        `SELECT game.start_battle_multi($1, $2, 'pvp', 'pvp', $3, $4, $5::jsonb, $6::jsonb,
                $7::timestamptz, $8::timestamptz, $9, false, 0)::text AS id`,
        [
          a.userId,
          seasonId,
          challengeId,
          seed,
          JSON.stringify(started.state),
          JSON.stringify(
            [a, b].map((p) => ({
              userId: p.userId,
              combatantId: combatantIdFor(p.userId),
              deck: deckFingerprint(p.rows),
              remote: false,
            })),
          ),
          idleExpiry(settings),
          turnDeadline(started.state, 2, settings),
          challengeId,
        ],
      )[0]?.id,
    ),
  );
  return respondAfter(nk, logger, battleId, userId, started.events);
}

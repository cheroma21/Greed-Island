// The remote party card: a leader spends one to add up to two friends who aren't there
// in person to a battle (never to a challenge). Friends consent first: remote_ready
// offers to join one leader's next battle for remoteReadyMinutes. At most
// remotePartyPerDay uses per leader in any 24 hours (checked in game.start_battle_multi).
import { parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import { iso } from './admin';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { blockedEither } from './presence';
import { loadSettings } from './world';

/** True when the two players are friends both ways (Nakama friend state 0). */
export function mutualFriends(nk: nkruntime.Nakama, a: string, b: string): boolean {
  return (
    nk.sqlQuery(
      `SELECT 1 FROM public.user_edge
       WHERE state = 0 AND ((source_id = $1 AND destination_id = $2)
                         OR (source_id = $2 AND destination_id = $1))`,
      [a, b],
    ).length === 2
  );
}

export interface RemoteFriend {
  userId: string;
  username: string;
  level: number;
  expiresAt: string;
}

/** Friends who offered to join this leader's next battle and still can. */
export function readyRemoteFriends(
  nk: nkruntime.Nakama,
  leaderId: string,
  seasonId: string,
): RemoteFriend[] {
  return nk
    .sqlQuery(
      `SELECT r.user_id::text AS id, u.username, COALESCE(p.level, 1) AS level,
              ${iso('r.expires_at')} AS expires_at
       FROM game.remote_ready r
       JOIN public.users u ON u.id = r.user_id
       LEFT JOIN game.players p ON p.user_id = r.user_id AND p.season_id = r.season_id
       WHERE r.leader_id = $1 AND r.season_id = $2 AND r.expires_at > now()
         AND (SELECT count(*) FROM public.user_edge e WHERE e.state = 0
              AND ((e.source_id = r.user_id AND e.destination_id = r.leader_id)
                OR (e.source_id = r.leader_id AND e.destination_id = r.user_id))) = 2
       ORDER BY r.created_at`,
      [leaderId, seasonId],
    )
    .map((r) => ({
      userId: String(r.id),
      username: String(r.username),
      level: Number(r.level),
      expiresAt: String(r.expires_at),
    }));
}

function remoteView(nk: nkruntime.Nakama, userId: string, seasonId: string) {
  const settings = loadSettings(nk, seasonId);
  const used = Number(
    nk.sqlQuery(
      `SELECT count(*) AS n FROM game.battles
       WHERE user_id = $1 AND remote_card AND created_at > now() - interval '24 hours'`,
      [userId],
    )[0]?.n ?? 0,
  );
  const cards = Number(
    nk.sqlQuery(
      `SELECT COALESCE(sum(s.qty), 0) AS n FROM game.stacks s
       JOIN game.card_defs d ON d.id = s.card_def_id
       WHERE s.user_id = $1 AND s.season_id = $2 AND s.zone = 'deck' AND d.kind = 'remote_party'`,
      [userId, seasonId],
    )[0]?.n ?? 0,
  );
  const offer = nk.sqlQuery(
    `SELECT r.leader_id::text AS id, u.username, ${iso('r.expires_at')} AS expires_at
     FROM game.remote_ready r JOIN public.users u ON u.id = r.leader_id
     WHERE r.user_id = $1 AND r.season_id = $2 AND r.expires_at > now()`,
    [userId, seasonId],
  )[0];
  return {
    ready: readyRemoteFriends(nk, userId, seasonId),
    cardsInDeck: cards,
    usesLeft: Math.max(0, settings.remotePartyPerDay - used),
    offer: offer
      ? {
          leaderId: String(offer.id),
          username: String(offer.username),
          expiresAt: String(offer.expires_at),
        }
      : null,
  };
}

/**
 * `{ ready, cardsInDeck, usesLeft, offer }`: friends ready to join the caller's next
 * battle, the caller's remote party cards and uses left today, and the caller's own
 * standing offer to join someone.
 */
export function rpcRemoteGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  return JSON.stringify(withDb(logger, 'remote view', () => remoteView(nk, userId, seasonId)));
}

/** Offers to join a friend's next battle remotely. Body: `{ leaderId }`. Replaces any offer. */
export function rpcRemoteReady(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const leaderId = parseUuid(parseObjectPayload(payload).leaderId, 'leaderId');
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  if (leaderId === userId) throw rpcError(Codes.INVALID_ARGUMENT, 'that\u2019s you');
  if (blockedEither(nk, userId, leaderId) || !mutualFriends(nk, userId, leaderId)) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'you can only join friends remotely');
  }
  withDb(logger, 'remote ready', () => {
    nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
    nk.sqlExec(
      `INSERT INTO game.remote_ready (user_id, leader_id, season_id, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))
       ON CONFLICT (user_id) DO UPDATE
       SET leader_id = EXCLUDED.leader_id, season_id = EXCLUDED.season_id,
           expires_at = EXCLUDED.expires_at, created_at = now()`,
      [userId, leaderId, seasonId, settings.remoteReadyMinutes],
    );
  });
  return JSON.stringify(withDb(logger, 'remote view', () => remoteView(nk, userId, seasonId)));
}

/** Withdraws the caller's offer to join someone remotely. */
export function rpcRemoteCancel(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  withDb(logger, 'remote cancel', () => {
    nk.sqlExec('DELETE FROM game.remote_ready WHERE user_id = $1', [userId]);
  });
  return JSON.stringify(withDb(logger, 'remote view', () => remoteView(nk, userId, seasonId)));
}

// Parties: formed in person (a proximity proof with the leader for every invite and
// join), 2 to partyMaxSize players, one party per player. The leader leaving
// disbands the party. Group challenges and party battles read the party from here.
import { parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { inviteBlocker } from '../core/parties';
import { parseObjectPayload } from '../core/payload';
import type { SeasonSettings } from '../core/settings';
import { iso } from './admin';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { blockedEither, requireTogether, togetherProblem } from './presence';
import { loadSettings } from './world';

export interface PartyMember {
  userId: string;
  username: string;
  level: number;
  leader: boolean;
}

export interface Party {
  partyId: string;
  leaderId: string;
  members: PartyMember[];
}

/** The player's party this season, or null. */
export function partyOf(nk: nkruntime.Nakama, userId: string, seasonId: string): Party | null {
  const head = nk.sqlQuery(
    `SELECT p.id::text AS id, p.leader_id::text AS leader
     FROM game.party_members m JOIN game.parties p ON p.id = m.party_id
     WHERE m.user_id = $1 AND p.season_id = $2`,
    [userId, seasonId],
  )[0];
  if (!head) return null;
  const leaderId = String(head.leader);
  const members = nk
    .sqlQuery(
      `SELECT u.id::text AS id, u.username, COALESCE(pl.level, 1) AS level
       FROM game.party_members m
       JOIN public.users u ON u.id = m.user_id
       LEFT JOIN game.players pl ON pl.user_id = m.user_id AND pl.season_id = $2
       WHERE m.party_id = $1
       ORDER BY m.joined_at`,
      [String(head.id), seasonId],
    )
    .map((r) => ({
      userId: String(r.id),
      username: String(r.username),
      level: Number(r.level),
      leader: String(r.id) === leaderId,
    }));
  return { partyId: String(head.id), leaderId, members };
}

/**
 * The leader's party members proven to be with the leader right now, optionally only
 * those whose verified location is inside a circle (a challenge's start area).
 */
export function membersWithLeader(
  nk: nkruntime.Nakama,
  party: Party,
  settings: SeasonSettings,
  area?: { lat: number; lng: number; radiusM: number },
): string[] {
  const others = party.members.filter((m) => m.userId !== party.leaderId).map((m) => m.userId);
  if (others.length === 0) return [];
  const inArea = area
    ? new Set(
        nk
          .sqlQuery(
            `SELECT user_id::text AS id FROM game.location_state
             WHERE user_id = ANY(string_to_array($1, ',')::uuid[])
               AND ST_DWithin(last_point, ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4)`,
            [others.join(','), area.lng, area.lat, area.radiusM],
          )
          .map((r) => String(r.id)),
      )
    : null;
  return others.filter(
    (id) =>
      (inArea === null || inArea.has(id)) &&
      togetherProblem(nk, party.leaderId, id, settings) === null,
  );
}

/** The season's party limit, raised by a live event the leader is standing in. */
function partyMaxSize(
  nk: nkruntime.Nakama,
  leaderId: string,
  seasonId: string,
  settings: SeasonSettings,
): number {
  const r = nk.sqlQuery(
    `SELECT max(e.party_max_size) AS n FROM game.events e
     JOIN game.location_state l ON l.user_id = $1 AND ST_Intersects(e.area, l.last_point)
     WHERE e.season_id = $2 AND game.event_live(e)`,
    [leaderId, seasonId],
  )[0];
  return Math.max(settings.partyMaxSize, Number(r?.n ?? 0));
}

function partyView(
  nk: nkruntime.Nakama,
  userId: string,
  seasonId: string,
  settings: SeasonSettings,
) {
  const party = partyOf(nk, userId, seasonId);
  const invites = nk
    .sqlQuery(
      `SELECT i.party_id::text AS party_id, u.username AS invited_by, lu.username AS leader,
              ${iso('i.expires_at')} AS expires_at,
              (SELECT count(*) FROM game.party_members m WHERE m.party_id = i.party_id) AS size
       FROM game.party_invites i
       JOIN game.parties p ON p.id = i.party_id AND p.season_id = $2
       JOIN public.users u ON u.id = i.invited_by
       JOIN public.users lu ON lu.id = p.leader_id
       WHERE i.user_id = $1 AND i.expires_at > now()
       ORDER BY i.created_at DESC`,
      [userId, seasonId],
    )
    .map((r) => ({
      partyId: String(r.party_id),
      invitedBy: String(r.invited_by),
      leader: String(r.leader),
      size: Number(r.size),
      expiresAt: String(r.expires_at),
    }));
  const pending = party
    ? nk
        .sqlQuery(
          `SELECT u.id::text AS id, u.username FROM game.party_invites i
           JOIN public.users u ON u.id = i.user_id
           WHERE i.party_id = $1 AND i.expires_at > now() ORDER BY i.created_at`,
          [party.partyId],
        )
        .map((r) => ({ userId: String(r.id), username: String(r.username) }))
    : [];
  // The leader's open group challenge, so members know one is running.
  const session = party
    ? nk.sqlQuery(
        `SELECT c.title, ${iso('s.expires_at')} AS expires_at FROM game.challenge_sessions s
         JOIN game.challenges c ON c.id = s.challenge_id
         WHERE s.party_id = $1 AND s.status = 'active' AND s.expires_at > now()
           AND $2 = ANY (s.participants)`,
        [party.partyId, userId],
      )[0]
    : undefined;
  return {
    party: party && {
      partyId: party.partyId,
      leaderId: party.leaderId,
      maxSize: partyMaxSize(nk, party.leaderId, seasonId, settings),
      members: party.members.map((m) => {
        const reason = m.userId === userId ? null : togetherProblem(nk, userId, m.userId, settings);
        return { ...m, together: reason === null, reason };
      }),
      invited: pending,
      challenge: session
        ? { title: String(session.title), expiresAt: String(session.expires_at) }
        : null,
    },
    invites,
  };
}

function context(ctx: nkruntime.Context, logger: nkruntime.Logger, nk: nkruntime.Nakama) {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  return { userId, seasonId, settings: loadSettings(nk, seasonId) };
}

/** The caller's party (with who is with them right now) and invitations to them. */
export function rpcPartyGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  return JSON.stringify(
    withDb(logger, 'party get', () => partyView(nk, userId, seasonId, settings)),
  );
}

/**
 * Invites a player standing next to you. Starts a party with you as leader if you
 * aren't in one. Body: `{ userId }`.
 */
export function rpcPartyInvite(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const target = parseUuid(parseObjectPayload(payload).userId, 'userId');
  const view = withDb(logger, 'party invite', () => {
    if (!nk.sqlQuery('SELECT 1 FROM game.accounts WHERE user_id = $1', [target]).length) {
      throw rpcError(Codes.NOT_FOUND, 'player not found');
    }
    let party = partyOf(nk, userId, seasonId);
    const seatsTaken = party
      ? Number(
          nk.sqlQuery(
            `SELECT (SELECT count(*) FROM game.party_members WHERE party_id = $1)
                  + (SELECT count(*) FROM game.party_invites
                     WHERE party_id = $1 AND expires_at > now() AND user_id <> $2) AS n`,
            [party.partyId, target],
          )[0]?.n ?? 0,
        )
      : 1;
    const blocker = inviteBlocker({
      self: target === userId,
      isLeader: party === null || party.leaderId === userId,
      blocked: blockedEither(nk, userId, target),
      targetInParty: partyOf(nk, target, seasonId) !== null,
      seatsTaken,
      maxSize: partyMaxSize(nk, userId, seasonId, settings),
    });
    if (blocker) throw rpcError(Codes.FAILED_PRECONDITION, blocker);
    requireTogether(nk, userId, target, settings);
    if (!party) {
      nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
      nk.sqlQuery('SELECT game.party_create($1, $2)', [userId, seasonId]);
      party = partyOf(nk, userId, seasonId);
    }
    nk.sqlExec(
      `INSERT INTO game.party_invites (party_id, user_id, invited_by, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))
       ON CONFLICT (party_id, user_id) DO UPDATE
       SET invited_by = EXCLUDED.invited_by, created_at = now(), expires_at = EXCLUDED.expires_at`,
      [party?.partyId, target, userId, settings.partyInviteMinutes],
    );
    return partyView(nk, userId, seasonId, settings);
  });
  logger.info('party invite: %s invited %s', userId, target);
  return JSON.stringify(view);
}

/** Accepts an invitation; you must still be next to whoever invited you. Body: `{ partyId }`. */
export function rpcPartyJoin(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const partyId = parseUuid(parseObjectPayload(payload).partyId, 'partyId');
  const view = withDb(logger, 'party join', () => {
    const invite = nk.sqlQuery(
      `SELECT invited_by::text AS by FROM game.party_invites
       WHERE party_id = $1 AND user_id = $2 AND expires_at > now()`,
      [partyId, userId],
    )[0];
    if (!invite) throw rpcError(Codes.FAILED_PRECONDITION, 'that invitation has expired');
    requireTogether(nk, userId, String(invite.by), settings);
    nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
    nk.sqlQuery('SELECT game.party_join($1, $2, $3)', [
      partyId,
      userId,
      partyMaxSize(nk, String(invite.by), seasonId, settings),
    ]);
    return partyView(nk, userId, seasonId, settings);
  });
  logger.info('party join: %s joined %s', userId, partyId);
  return JSON.stringify(view);
}

/** Turns down an invitation. Body: `{ partyId }`. */
export function rpcPartyDecline(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const partyId = parseUuid(parseObjectPayload(payload).partyId, 'partyId');
  return JSON.stringify(
    withDb(logger, 'party decline', () => {
      nk.sqlExec('DELETE FROM game.party_invites WHERE party_id = $1 AND user_id = $2', [
        partyId,
        userId,
      ]);
      return partyView(nk, userId, seasonId, settings);
    }),
  );
}

/** Leaves the party. The leader leaving breaks it up. */
export function rpcPartyLeave(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const view = withDb(logger, 'party leave', () => {
    const r = nk.sqlQuery('SELECT game.party_leave($1) AS r', [userId])[0];
    return { outcome: String(r?.r), ...partyView(nk, userId, seasonId, settings) };
  });
  return JSON.stringify(view);
}

/** The leader removes a member, or cancels an invitation. Body: `{ userId }`. */
export function rpcPartyKick(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const { userId, seasonId, settings } = context(ctx, logger, nk);
  const target = parseUuid(parseObjectPayload(payload).userId, 'userId');
  const view = withDb(logger, 'party kick', () => {
    const party = partyOf(nk, userId, seasonId);
    if (!party || party.leaderId !== userId) {
      throw rpcError(Codes.PERMISSION_DENIED, 'only the party leader can do that');
    }
    if (target === userId) throw rpcError(Codes.INVALID_ARGUMENT, 'leave the party instead');
    nk.sqlExec('DELETE FROM game.party_members WHERE party_id = $1 AND user_id = $2', [
      party.partyId,
      target,
    ]);
    nk.sqlExec('DELETE FROM game.party_invites WHERE party_id = $1 AND user_id = $2', [
      party.partyId,
      target,
    ]);
    return partyView(nk, userId, seasonId, settings);
  });
  return JSON.stringify(view);
}

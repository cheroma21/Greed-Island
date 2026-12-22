// Player challenge flow: discover what's here, start a session, check in at chain
// steps, submit for grading. Locations, graders and bundle keys never leave the server
// except as described in docs/ARCHITECTURE.md §4.3.
import { parseUuid } from '../core/cards';
import {
  challengeRewards,
  startBlocker,
  type ChallengeRewards,
  type ChallengeStatus,
} from '../core/challenges';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { distanceMeters } from '../core/geo';
import {
  grade,
  graderBrief,
  parseSubmission,
  readGrader,
  sessionSecret,
  type Grader,
} from '../core/grader';
import type { LootTable } from '../core/loot';
import { SOLO, takesParty, type GroupFacts } from '../core/parties';
import type { SeasonSettings } from '../core/settings';
import { isDaylight } from '../core/sun';
import { readAttestedRequest } from './attest';
import { noteKeyCardCount } from './cards';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { membersWithLeader, partyOf, type Party } from './parties';
import { checkStaffCode } from './partners';
import { loadSettings, requireFreshLocation } from './world';

const POINT = 'ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography';

interface PartnerFacts {
  active: boolean;
  hasRoom: boolean;
  /** Wrapped code secret. Server-side only. */
  wrappedSecret: string;
  lat: number;
  lng: number;
  radiusM: number;
}

interface ChallengeRow {
  id: string;
  title: string;
  intro: string;
  status: ChallengeStatus;
  eventOpen: boolean;
  partner: PartnerFacts | null;
  delivery: 'web' | 'native';
  cardId: string | null;
  tier: string | null;
  available: number | null;
  bundleId: string | null;
  nativeModule: string | null;
  nativeConfig: Record<string, unknown>;
  distanceM: number;
  radiusM: number;
  daylightOnly: boolean;
  groupMin: number;
  groupMax: number;
  /** The start point. Server-side only: never put in a response. */
  lat: number;
  lng: number;
  timeLimitMinutes: number;
  maxAttempts: number;
  retryMinutes: number;
  grader: Grader | null;
  steps: number;
  xp: number;
  currencyMin: number;
  currencyMax: number;
  lootTableId: string | null;
}

const CHALLENGE_COLUMNS = `
  c.id::text AS id, c.title, c.intro, c.status, c.delivery, c.card_def_id::text AS card_id,
  d.tier, CASE WHEN s.card_def_id IS NULL THEN NULL
    ELSE s.cap + s.topups - s.issued + s.burned END AS available,
  c.bundle_id::text AS bundle_id, c.native_module, c.native_config::text AS native_config,
  ST_Distance(c.point, ${POINT})::float8 AS distance_m, c.radius_m, c.daylight_only,
  c.group_min, c.group_max, ST_Y(c.point::geometry) AS lat, ST_X(c.point::geometry) AS lng,
  c.time_limit_minutes, c.max_attempts, c.retry_minutes, c.grader::text AS grader,
  (SELECT count(*)::int FROM game.challenge_steps x WHERE x.challenge_id = c.id) AS steps,
  c.xp, c.currency_min, c.currency_max, c.loot_table_id::text AS loot_table_id,
  (c.event_id IS NULL OR game.event_live(e)) AS event_open,
  p.active AS partner_active, p.wrapped_secret, p.radius_m AS partner_radius,
  ST_Y(p.point::geometry) AS partner_lat, ST_X(p.point::geometry) AS partner_lng,
  (p.slot_capacity IS NULL OR game.partner_slot_used(p) < p.slot_capacity) AS partner_room
  FROM game.challenges c
  LEFT JOIN game.card_defs d ON d.id = c.card_def_id
  LEFT JOIN game.supply s ON s.card_def_id = c.card_def_id
  LEFT JOIN game.events e ON e.id = c.event_id
  LEFT JOIN game.partners p ON p.id = c.partner_id`;

function toChallenge(r: nkruntime.SqlQueryResult[number]): ChallengeRow {
  return {
    id: String(r.id),
    title: String(r.title),
    intro: String(r.intro),
    status: String(r.status) as ChallengeStatus,
    eventOpen: r.event_open === true,
    partner:
      r.wrapped_secret === null
        ? null
        : {
            active: r.partner_active === true,
            hasRoom: r.partner_room === true,
            wrappedSecret: String(r.wrapped_secret),
            lat: Number(r.partner_lat),
            lng: Number(r.partner_lng),
            radiusM: Number(r.partner_radius),
          },
    delivery: r.delivery === 'native' ? 'native' : 'web',
    cardId: r.card_id === null ? null : String(r.card_id),
    tier: r.tier === null ? null : String(r.tier),
    available: r.available === null ? null : Number(r.available),
    bundleId: r.bundle_id === null ? null : String(r.bundle_id),
    nativeModule: r.native_module === null ? null : String(r.native_module),
    nativeConfig: JSON.parse(String(r.native_config)) as Record<string, unknown>,
    distanceM: Number(r.distance_m),
    radiusM: Number(r.radius_m),
    daylightOnly: r.daylight_only === true,
    groupMin: Number(r.group_min),
    groupMax: Number(r.group_max),
    lat: Number(r.lat),
    lng: Number(r.lng),
    timeLimitMinutes: Number(r.time_limit_minutes),
    maxAttempts: Number(r.max_attempts),
    retryMinutes: Number(r.retry_minutes),
    grader: readGrader(JSON.parse(String(r.grader))),
    steps: Number(r.steps),
    xp: Number(r.xp),
    currencyMin: Number(r.currency_min),
    currencyMax: Number(r.currency_max),
    lootTableId: r.loot_table_id === null ? null : String(r.loot_table_id),
  };
}

/** Marks the caller's sessions past their time limit as expired. */
function expireSessions(nk: nkruntime.Nakama, userId: string): void {
  nk.sqlExec(
    `UPDATE game.challenge_sessions SET status = 'expired', ended_at = expires_at
     WHERE user_id = $1 AND status = 'active' AND expires_at < now()`,
    [userId],
  );
}

interface PlayerFacts {
  completed: boolean;
  retryInSeconds: number;
}

function playerFacts(nk: nkruntime.Nakama, userId: string, c: ChallengeRow): PlayerFacts {
  const r = nk.sqlQuery(
    `SELECT EXISTS (SELECT 1 FROM game.completions WHERE user_id = $1 AND challenge_id = $2) AS done,
            COALESCE((SELECT extract(epoch FROM max(ended_at) + make_interval(mins => $3) - now())
                      FROM game.challenge_sessions
                      WHERE user_id = $1 AND challenge_id = $2 AND status <> 'passed'), 0)::float8 AS wait`,
    [userId, c.id, c.retryMinutes],
  )[0];
  return { completed: r?.done === true, retryInSeconds: Math.max(0, Number(r?.wait ?? 0)) };
}

function hasActiveSession(nk: nkruntime.Nakama, userId: string): boolean {
  return (
    nk.sqlQuery(`SELECT 1 FROM game.challenge_sessions WHERE user_id = $1 AND status = 'active'`, [
      userId,
    ]).length > 0
  );
}

/** The caller's party at this challenge: who of it is here, together with the leader. */
function groupAt(
  nk: nkruntime.Nakama,
  userId: string,
  party: Party | null,
  c: ChallengeRow,
  settings: SeasonSettings,
): { facts: GroupFacts; helpers: string[] } {
  if (!party) return { facts: SOLO, helpers: [] };
  const isLeader = party.leaderId === userId;
  const helpers =
    isLeader && c.groupMax > 1
      ? membersWithLeader(nk, party, settings, { lat: c.lat, lng: c.lng, radiusM: c.radiusM })
      : [];
  return { facts: { inParty: true, isLeader, present: 1 + helpers.length }, helpers };
}

/**
 * Live challenges whose start area contains the player's verified location. Nothing
 * is said about challenges anywhere else.
 */
export function rpcChallengesHere(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);
  const now = Date.now();

  const result = withDb(logger, 'challenges here', () => {
    expireSessions(nk, userId);
    const active = hasActiveSession(nk, userId);
    const party = partyOf(nk, userId, seasonId);
    const rows = nk
      .sqlQuery(
        `SELECT ${CHALLENGE_COLUMNS}
         WHERE c.season_id = $1 AND c.status = 'live'
           AND (c.event_id IS NULL OR game.event_live(e))
           AND ST_DWithin(c.point, ${POINT}, c.radius_m)
         ORDER BY distance_m LIMIT 10`,
        [seasonId, here.lng, here.lat],
      )
      .map(toChallenge);
    return rows.map((c) => {
      const p = playerFacts(nk, userId, c);
      const blocker = startBlocker({
        ...c,
        ...p,
        group: groupAt(nk, userId, party, c, settings).facts,
        daylight: isDaylight(now, here),
        hasBundle: c.bundleId !== null,
        activeSession: active,
      });
      return {
        challengeId: c.id,
        title: c.title,
        intro: c.intro,
        delivery: c.delivery,
        groupMin: c.groupMin,
        groupMax: c.groupMax,
        steps: c.steps,
        daylightOnly: c.daylightOnly,
        completed: p.completed,
        canStart: blocker === null,
        reason: blocker,
      };
    });
  });
  return JSON.stringify({ challenges: result });
}

interface SessionRow {
  id: string;
  userId: string;
  participants: string[];
  challengeId: string;
  seasonId: string;
  status: string;
  attempts: number;
  stepsDone: number;
  secret: { sequence?: number[] };
  startedAt: number;
  expiresAt: string;
}

function loadSession(nk: nkruntime.Nakama, userId: string, sessionId: string): SessionRow {
  const r = nk.sqlQuery(
    `SELECT id::text AS id, user_id::text AS user_id, array_to_string(participants, ',') AS participants,
            challenge_id::text AS challenge_id, season_id::text AS season_id,
            status, attempts, steps_done, secret::text AS secret,
            (extract(epoch FROM started_at) * 1000)::float8 AS started_ms,
            to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at,
            expires_at < now() AS expired
     FROM game.challenge_sessions WHERE id = $1 AND user_id = $2`,
    [sessionId, userId],
  )[0];
  if (!r) throw rpcError(Codes.NOT_FOUND, 'challenge session not found');
  if (r.status === 'active' && r.expired === true) {
    expireSessions(nk, userId);
    throw rpcError(Codes.FAILED_PRECONDITION, 'time is up for this challenge');
  }
  if (r.status !== 'active')
    throw rpcError(Codes.FAILED_PRECONDITION, 'this challenge session is over');
  return {
    id: String(r.id),
    userId: String(r.user_id),
    participants: String(r.participants ?? '')
      .split(',')
      .filter((x) => x.length > 0),
    challengeId: String(r.challenge_id),
    seasonId: String(r.season_id),
    status: String(r.status),
    attempts: Number(r.attempts),
    stepsDone: Number(r.steps_done),
    secret: JSON.parse(String(r.secret)) as SessionRow['secret'],
    startedAt: Number(r.started_ms),
    expiresAt: String(r.expires_at),
  };
}

function loadChallenge(nk: nkruntime.Nakama, id: string, from: { lat: number; lng: number }) {
  const r = nk.sqlQuery(`SELECT ${CHALLENGE_COLUMNS} WHERE c.id = $1`, [id, from.lng, from.lat])[0];
  if (!r) throw rpcError(Codes.NOT_FOUND, 'challenge not found');
  return toChallenge(r);
}

function stepNames(nk: nkruntime.Nakama, challengeId: string): string[] {
  return nk
    .sqlQuery('SELECT name FROM game.challenge_steps WHERE challenge_id = $1 ORDER BY ordinal', [
      challengeId,
    ])
    .map((r) => String(r.name));
}

/** Decrypts nothing: returns the stored ciphertext and unwraps the bundle key. */
function bundleFor(ctx: nkruntime.Context, nk: nkruntime.Nakama, bundleId: string) {
  const r = nk.sqlQuery(
    `SELECT replace(encode(ciphertext, 'base64'), E'\\n', '') AS ciphertext, nonce, wrapped_key,
            sha256, size
     FROM game.challenge_bundles WHERE id = $1`,
    [bundleId],
  )[0];
  if (!r) throw rpcError(Codes.FAILED_PRECONDITION, 'this challenge is not ready yet');
  const key = nk.aes256Decrypt(String(r.wrapped_key), configFromContext(ctx).contentKey);
  return {
    ciphertext: String(r.ciphertext),
    nonce: String(r.nonce),
    key,
    sha256: String(r.sha256),
    size: Number(r.size),
  };
}

/** Everything the app needs to run a session. Only for the session's own player. */
function sessionView(
  ctx: nkruntime.Context,
  nk: nkruntime.Nakama,
  c: ChallengeRow,
  s: SessionRow,
): Record<string, unknown> {
  if (!c.grader) throw rpcError(Codes.FAILED_PRECONDITION, 'this challenge is not ready yet');
  return {
    sessionId: s.id,
    challengeId: c.id,
    title: c.title,
    intro: c.intro,
    expiresAt: s.expiresAt,
    attemptsLeft: Math.max(0, c.maxAttempts - s.attempts),
    steps: stepNames(nk, c.id),
    stepsDone: s.stepsDone,
    grader: { ...graderBrief(c.grader, s.secret), ...(c.partner ? { staffCode: true } : {}) },
    delivery: c.delivery,
    bundle: c.delivery === 'web' && c.bundleId ? bundleFor(ctx, nk, c.bundleId) : null,
    nativeModule: c.nativeModule,
    nativeConfig: c.delivery === 'native' ? c.nativeConfig : null,
  };
}

/** Opens a session (attested). Body: `{ challengeId }`. */
export function rpcChallengeStart(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const challengeId = parseUuid(body.challengeId, 'challengeId');
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);

  const view = withDb(logger, 'challenge start', () => {
    expireSessions(nk, userId);
    const c = loadChallenge(nk, challengeId, here);
    const p = playerFacts(nk, userId, c);
    const party = partyOf(nk, userId, seasonId);
    const group = groupAt(nk, userId, party, c, settings);
    const blocker = startBlocker({
      ...c,
      ...p,
      group: group.facts,
      daylight: isDaylight(Date.now(), here),
      hasBundle: c.bundleId !== null,
      activeSession: hasActiveSession(nk, userId),
    });
    if (blocker) throw rpcError(Codes.FAILED_PRECONDITION, blocker);
    if (!c.grader) throw rpcError(Codes.FAILED_PRECONDITION, 'this challenge is not ready yet');

    nk.sqlExec('SELECT game.ensure_player($1, $2)', [userId, seasonId]);
    const secret = sessionSecret(c.grader, (lo, hi) => randomInt(nk, lo, hi));
    // A group session records who was there; helpers are rewarded from this list only.
    const withParty = party !== null && takesParty(c.groupMax, group.facts);
    let row;
    try {
      row = nk.sqlQuery(
        `SELECT game.open_challenge_session($1, $2, $3, $4::jsonb, $5, $6::uuid,
                  string_to_array($7, ',')::uuid[])::text AS id`,
        [
          c.id,
          seasonId,
          userId,
          JSON.stringify(secret),
          c.timeLimitMinutes,
          withParty ? party.partyId : null,
          [userId, ...(withParty ? group.helpers : [])].join(','),
        ],
      )[0];
    } catch (err) {
      if (/challenge_sessions_one_active/.test(String((err as { message?: unknown }).message))) {
        throw rpcError(Codes.FAILED_PRECONDITION, 'finish your current challenge first');
      }
      throw err;
    }
    return sessionView(ctx, nk, c, loadSession(nk, userId, String(row?.id)));
  });
  return JSON.stringify(view);
}

function randomInt(nk: nkruntime.Nakama, lo: number, hi: number): number {
  const bytes = new Uint8Array(nk.secureRandomBytes(4));
  const n =
    ((bytes[0] ?? 0) << 24) | ((bytes[1] ?? 0) << 16) | ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0);
  return lo + ((n >>> 0) % (hi - lo + 1));
}

/** The caller's open session (to resume after a restart), or `{ session: null }`. */
export function rpcChallengeGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const view = withDb(logger, 'challenge get', () => {
    expireSessions(nk, userId);
    const r = nk.sqlQuery(
      `SELECT id::text AS id FROM game.challenge_sessions WHERE user_id = $1 AND status = 'active'`,
      [userId],
    )[0];
    if (!r) return null;
    const s = loadSession(nk, userId, String(r.id));
    // Distance doesn't matter for a session already started.
    return sessionView(ctx, nk, loadChallenge(nk, s.challengeId, { lat: 0, lng: 0 }), s);
  });
  return JSON.stringify({ session: view });
}

/** Checks in at the next chain step (attested). Body: `{ sessionId }`. */
export function rpcChallengeCheckin(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const sessionId = parseUuid(body.sessionId, 'sessionId');
  const s0 = withDb(logger, 'load session', () => loadSession(nk, userId, sessionId));
  const settings = loadSettings(nk, s0.seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);

  const result = withDb(logger, 'challenge checkin', () => {
    const s = loadSession(nk, userId, sessionId);
    const step = nk.sqlQuery(
      `SELECT name, ST_Distance(point, ${POINT})::float8 AS d, radius_m,
              (SELECT count(*)::int FROM game.challenge_steps WHERE challenge_id = $1) AS total
       FROM game.challenge_steps WHERE challenge_id = $1 AND ordinal = $4`,
      [s.challengeId, here.lng, here.lat, s.stepsDone + 1],
    )[0];
    if (!step) throw rpcError(Codes.FAILED_PRECONDITION, 'there are no more steps to check in');
    if (Number(step.d) > Number(step.radius_m)) {
      throw rpcError(Codes.FAILED_PRECONDITION, `you are not at ${String(step.name)} yet`);
    }
    const res = nk.sqlExec(
      `UPDATE game.challenge_sessions SET steps_done = steps_done + 1
       WHERE id = $1 AND status = 'active' AND steps_done = $2`,
      [s.id, s.stepsDone],
    );
    if (res.rowsAffected !== 1) throw rpcError(Codes.ABORTED, 'try that check-in again');
    return {
      stepsDone: s.stepsDone + 1,
      totalSteps: Number(step.total),
      checkedIn: String(step.name),
    };
  });
  return JSON.stringify(result);
}

/**
 * Grades a submission (attested). Body: `{ sessionId, submission }`. A pass commits the
 * Key card, bonus loot, XP and currency in one transaction.
 */
export function rpcChallengeSubmit(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const sessionId = parseUuid(body.sessionId, 'sessionId');
  const submission = parseSubmission(body.submission);
  const s0 = withDb(logger, 'load session', () => loadSession(nk, userId, sessionId));
  const settings = loadSettings(nk, s0.seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);

  const out = withDb(logger, 'challenge submit', () => {
    const s = loadSession(nk, userId, sessionId);
    const c = loadChallenge(nk, s.challengeId, { lat: 0, lng: 0 });
    if (!c.grader) throw rpcError(Codes.FAILED_PRECONDITION, 'this challenge is not ready yet');
    let codeOk: boolean | null | undefined;
    if (c.partner) {
      if (distanceMeters(here, c.partner) > c.partner.radiusM) {
        throw rpcError(Codes.FAILED_PRECONDITION, 'go back to the host to finish this challenge');
      }
      codeOk =
        submission.staffCode === undefined
          ? null
          : checkStaffCode(ctx, nk, c.partner.wrappedSecret, submission.staffCode);
    }
    const verdict = grade(
      c.grader,
      submission,
      {
        elapsedSeconds: (Date.now() - s.startedAt) / 1000,
        stepsDone: s.stepsDone,
        totalSteps: c.steps,
        secret: s.secret,
        staffCode: codeOk,
      },
      (input) => nk.sha256Hash(input),
    );

    if (!verdict.pass) {
      if (!verdict.countsAsAttempt) {
        return { outcome: verdict.reason, attemptsLeft: c.maxAttempts - s.attempts };
      }
      const attempts = s.attempts + 1;
      const failed = attempts >= c.maxAttempts;
      const res = nk.sqlExec(
        `UPDATE game.challenge_sessions
         SET attempts = $3, status = CASE WHEN $4 THEN 'failed' ELSE status END,
             ended_at = CASE WHEN $4 THEN now() ELSE ended_at END
         WHERE id = $1 AND status = 'active' AND attempts = $2`,
        [s.id, s.attempts, attempts, failed],
      );
      if (res.rowsAffected !== 1) throw rpcError(Codes.ABORTED, 'try that again');
      return {
        outcome: failed ? 'failed' : verdict.reason,
        attemptsLeft: c.maxAttempts - attempts,
        retryMinutes: failed ? c.retryMinutes : undefined,
      };
    }

    const player = nk.sqlQuery(
      'SELECT level, xp::float8 AS xp FROM game.players WHERE user_id = $1 AND season_id = $2',
      [userId, s.seasonId],
    )[0];
    const rewards = challengeRewards({
      sessionId: s.id,
      tier: c.tier,
      xp: c.xp,
      currencyMin: c.currencyMin,
      currencyMax: c.currencyMax,
      loot: c.lootTableId ? loadLootTable(nk, c.lootTableId) : null,
      playerXp: Number(player?.xp ?? 0),
      playerLevel: Number(player?.level ?? 1),
      settings,
    });
    const assists = helperRewards(nk, s, c, settings);
    const committed = nk.sqlQuery('SELECT game.complete_challenge($1, $2::jsonb)::text AS r', [
      s.id,
      JSON.stringify({ ...rewards, assists }),
    ])[0];
    const final = JSON.parse(String(committed?.r)) as typeof rewards & {
      cardId: string | null;
      keyGranted: string | null;
      distinctOwned: number | null;
      assistsRewarded: string[];
    };
    if (final.distinctOwned !== null) noteKeyCardCount(logger, final.distinctOwned);
    return {
      outcome: 'passed',
      attemptsLeft: c.maxAttempts - s.attempts,
      rewards: describe(nk, final),
      helpersRewarded: final.assistsRewarded.length,
    };
  });
  return JSON.stringify(out);
}

/**
 * Bonus loot and XP for the party members who were there when the session started.
 * Each roll is seeded by session and player; the ledger skips anyone already rewarded
 * for this challenge.
 */
function helperRewards(
  nk: nkruntime.Nakama,
  s: SessionRow,
  c: ChallengeRow,
  settings: SeasonSettings,
): (ChallengeRewards & { userId: string })[] {
  const helpers = s.participants.filter((id) => id !== s.userId);
  if (helpers.length === 0) return [];
  const loot = c.lootTableId ? loadLootTable(nk, c.lootTableId) : null;
  const players = new Map(
    nk
      .sqlQuery(
        `SELECT user_id::text AS id, level, xp::float8 AS xp FROM game.players
         WHERE season_id = $1 AND user_id = ANY(string_to_array($2, ',')::uuid[])`,
        [s.seasonId, helpers.join(',')],
      )
      .map((r) => [String(r.id), { level: Number(r.level), xp: Number(r.xp) }]),
  );
  return helpers.map((id) => ({
    userId: id,
    ...challengeRewards({
      sessionId: `${s.id}|${id}`,
      tier: c.tier,
      xp: c.xp,
      currencyMin: c.currencyMin,
      currencyMax: c.currencyMax,
      loot,
      playerXp: players.get(id)?.xp ?? 0,
      playerLevel: players.get(id)?.level ?? 1,
      settings,
    }),
  }));
}

function loadLootTable(nk: nkruntime.Nakama, id: string): LootTable | null {
  const r = nk.sqlQuery(
    'SELECT rolls, entries::text AS entries FROM game.loot_tables WHERE id = $1',
    [id],
  )[0];
  if (!r) return null;
  return { rolls: Number(r.rolls), entries: JSON.parse(String(r.entries)) as LootTable['entries'] };
}

/** Names the rewards for the player (only cards they now own). */
function describe(
  nk: nkruntime.Nakama,
  r: {
    xp: number;
    level: number;
    levelUp: boolean;
    currency: number;
    loot: { cardId: string; qty: number }[];
    cardId: string | null;
    keyGranted: string | null;
  },
) {
  const ids = [...r.loot.map((l) => l.cardId), ...(r.keyGranted && r.cardId ? [r.cardId] : [])];
  const names = new Map<string, { name: string; number: number; tier: string }>();
  if (ids.length > 0) {
    for (const row of nk.sqlQuery(
      `SELECT id::text AS id, name, COALESCE(number, 0) AS number, tier FROM game.card_defs
       WHERE id = ANY(string_to_array($1, ',')::uuid[])`,
      [ids.join(',')],
    )) {
      names.set(String(row.id), {
        name: String(row.name),
        number: Number(row.number),
        tier: String(row.tier),
      });
    }
  }
  const key = r.keyGranted && r.cardId ? names.get(r.cardId) : undefined;
  return {
    xp: r.xp,
    level: r.level,
    levelUp: r.levelUp,
    currency: r.currency,
    loot: r.loot.map((l) => ({ ...l, name: names.get(l.cardId)?.name ?? 'Card' })),
    keyCard: key ? { cardId: r.cardId, number: key.number, name: key.name, tier: key.tier } : null,
    // The card sold out while the player was solving: the completion still counts.
    soldOut: r.cardId !== null && !r.keyGranted,
  };
}

/** Gives up the open session (attested). The retry wait applies. Body: `{ sessionId }`. */
export function rpcChallengeAbandon(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const sessionId = parseUuid(body.sessionId, 'sessionId');
  withDb(logger, 'challenge abandon', () => {
    const res = nk.sqlExec(
      `UPDATE game.challenge_sessions SET status = 'abandoned', ended_at = now()
       WHERE id = $1 AND user_id = $2 AND status = 'active'`,
      [sessionId, userId],
    );
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'no open challenge session');
  });
  return JSON.stringify({ abandoned: sessionId });
}

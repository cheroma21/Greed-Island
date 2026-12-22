// Game Master API for challenges and their encrypted bundles. Answers typed here are
// hashed before storage and never returned.
import { parseUuid } from '../core/cards';
import { parseChallengeInput } from '../core/challenges';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import {
  graderSummary,
  parseGraderInput,
  readGrader,
  tierAllowsGrader,
  type Grader,
} from '../core/grader';
import { parseObjectPayload } from '../core/payload';
import { audit, iso, requireAdmin } from './admin';
import { requireInSeason } from './adminWorld';
import { withDb } from './db';

/** Largest bundle accepted (ciphertext bytes). Bundles are single self-contained pages. */
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function b64Bytes(v: unknown, field: string): number {
  if (typeof v !== 'string' || v.length === 0 || v.length % 4 !== 0 || !B64_RE.test(v)) {
    throw rpcError(Codes.INVALID_ARGUMENT, `${field} must be base64`);
  }
  const pad = v.endsWith('==') ? 2 : v.endsWith('=') ? 1 : 0;
  return (v.length / 4) * 3 - pad;
}

// ---- Bundles ----

export function rpcAdminBundleList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  const bundles = withDb(logger, 'bundle list', () =>
    nk
      .sqlQuery(
        `SELECT b.id::text AS id, b.name, b.size, b.sha256, ${iso('b.created_at')} AS created_at,
                (SELECT string_agg(c.title, ', ') FROM game.challenges c WHERE c.bundle_id = b.id) AS used_by
         FROM game.challenge_bundles b WHERE b.season_id = $1 ORDER BY b.created_at DESC`,
        [seasonId],
      )
      .map((r) => ({
        id: String(r.id),
        name: String(r.name),
        size: Number(r.size),
        sha256: String(r.sha256),
        createdAt: String(r.created_at),
        usedBy: r.used_by === null ? null : String(r.used_by),
      })),
  );
  return JSON.stringify({ bundles });
}

/**
 * Stores a bundle the console already encrypted (AES-256-GCM, WebCrypto).
 * Body: `{ seasonId, name, ciphertext, nonce, key, sha256 }`, binary fields in base64.
 * The key is wrapped with the server's content key before it is stored.
 */
export function rpcAdminBundleUpload(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const seasonId = parseUuid(input.seasonId, 'seasonId');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 80) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'name must be 1-80 characters');
  }
  const size = b64Bytes(input.ciphertext, 'ciphertext');
  if (size > MAX_BUNDLE_BYTES) {
    throw rpcError(Codes.INVALID_ARGUMENT, `bundles must be under ${MAX_BUNDLE_BYTES >> 20} MB`);
  }
  if (b64Bytes(input.nonce, 'nonce') !== 12) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'nonce must be 12 bytes');
  }
  if (b64Bytes(input.key, 'key') !== 32)
    throw rpcError(Codes.INVALID_ARGUMENT, 'key must be 32 bytes');
  if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'sha256 must be 64 hex characters');
  }
  const wrapped = nk.aes256Encrypt(String(input.key), configFromContext(ctx).contentKey);
  const id = withDb(logger, 'bundle upload', () => {
    const row = nk.sqlQuery(
      `INSERT INTO game.challenge_bundles (season_id, name, ciphertext, nonce, wrapped_key, sha256, size)
       VALUES ($1, $2, decode($3, 'base64'), $4, $5, $6, $7) RETURNING id::text AS id`,
      [seasonId, name, input.ciphertext, input.nonce, wrapped, input.sha256, size],
    )[0];
    const newId = String(row?.id);
    audit(nk, actor, 'bundle_upload', newId, { name, size, sha256: input.sha256 });
    return newId;
  });
  return JSON.stringify({ bundle: { id, name, size, sha256: input.sha256 } });
}

export function rpcAdminBundleDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  withDb(logger, 'bundle delete', () => {
    const used = nk.sqlQuery('SELECT 1 FROM game.challenges WHERE bundle_id = $1', [id]);
    if (used.length > 0) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'a challenge still uses this bundle');
    }
    const res = nk.sqlExec('DELETE FROM game.challenge_bundles WHERE id = $1', [id]);
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'bundle not found');
    audit(nk, actor, 'bundle_delete', id, {});
  });
  return JSON.stringify({ deleted: id });
}

// ---- Challenges ----

function challengeRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT c.id::text AS id, c.season_id::text AS season_id, c.card_def_id::text AS card_id,
              c.event_id::text AS event_id, ev.name AS event_name, c.partner_id::text AS partner_id, pt.name AS partner_name, d.number AS card_number, d.name AS card_name, d.tier AS card_tier,
              c.title, c.intro, c.delivery, c.bundle_id::text AS bundle_id, b.name AS bundle_name,
              c.native_module, c.native_config::text AS native_config,
              ST_Y(c.point::geometry) AS lat, ST_X(c.point::geometry) AS lng, c.radius_m,
              c.daylight_only, c.group_min, c.group_max, c.time_limit_minutes, c.max_attempts,
              c.retry_minutes, c.grader::text AS grader, c.loot_table_id::text AS loot_table_id,
              c.xp, c.currency_min, c.currency_max, c.status,
              COALESCE((SELECT json_agg(json_build_object('name', s.name,
                  'lat', ST_Y(s.point::geometry), 'lng', ST_X(s.point::geometry),
                  'radiusM', s.radius_m) ORDER BY s.ordinal)
                FROM game.challenge_steps s WHERE s.challenge_id = c.id), '[]')::text AS steps,
              (SELECT count(*)::int FROM game.completions x WHERE x.challenge_id = c.id) AS completions
       FROM game.challenges c
       LEFT JOIN game.card_defs d ON d.id = c.card_def_id
       LEFT JOIN game.partners pt ON pt.id = c.partner_id
       LEFT JOIN game.events ev ON ev.id = c.event_id
       LEFT JOIN game.challenge_bundles b ON b.id = c.bundle_id
       ${where} ORDER BY d.number NULLS LAST, c.title`,
      params,
    )
    .map((r) => {
      const grader = readGrader(JSON.parse(String(r.grader)));
      return {
        id: String(r.id),
        seasonId: String(r.season_id),
        cardId: r.card_id === null ? null : String(r.card_id),
        eventId: r.event_id === null ? null : String(r.event_id),
        partnerId: r.partner_id === null ? null : String(r.partner_id),
        partnerName: r.partner_name === null ? null : String(r.partner_name),
        eventName: r.event_name === null ? null : String(r.event_name),
        cardNumber: r.card_number === null ? null : Number(r.card_number),
        cardName: r.card_name === null ? null : String(r.card_name),
        cardTier: r.card_tier === null ? null : String(r.card_tier),
        title: String(r.title),
        intro: String(r.intro),
        delivery: String(r.delivery),
        bundleId: r.bundle_id === null ? null : String(r.bundle_id),
        bundleName: r.bundle_name === null ? null : String(r.bundle_name),
        nativeModule: r.native_module === null ? null : String(r.native_module),
        nativeConfig: JSON.parse(String(r.native_config)) as unknown,
        lat: Number(r.lat),
        lng: Number(r.lng),
        radiusM: Number(r.radius_m),
        steps: JSON.parse(String(r.steps)) as unknown,
        daylightOnly: r.daylight_only === true,
        groupMin: Number(r.group_min),
        groupMax: Number(r.group_max),
        timeLimitMinutes: Number(r.time_limit_minutes),
        maxAttempts: Number(r.max_attempts),
        retryMinutes: Number(r.retry_minutes),
        grader: grader ? graderSummary(grader) : null,
        lootTableId: r.loot_table_id === null ? null : String(r.loot_table_id),
        xp: Number(r.xp),
        currencyMin: Number(r.currency_min),
        currencyMax: Number(r.currency_max),
        status: String(r.status),
        completions: Number(r.completions),
      };
    });
}

export function rpcAdminChallengeList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    challenges: withDb(logger, 'challenge list', () =>
      challengeRows(nk, 'WHERE c.season_id = $1', [seasonId]),
    ),
  });
}

/**
 * Creates or updates a challenge. `grader` for kind "answer" takes plaintext
 * `answers`, which are hashed with a fresh salt; omit them on an edit to keep the
 * stored answers.
 */
export function rpcAdminChallengeUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const c = parseChallengeInput(input);

  const row = withDb(logger, 'challenge upsert', () => {
    let id: string | null = null;
    let seasonId: string;
    let kept: Grader | undefined;
    if (input.id !== undefined) {
      id = parseUuid(input.id, 'id');
      const existing = nk.sqlQuery(
        'SELECT season_id::text AS s, grader::text AS g FROM game.challenges WHERE id = $1',
        [id],
      )[0];
      if (!existing) throw rpcError(Codes.NOT_FOUND, 'challenge not found');
      seasonId = String(existing.s);
      kept = readGrader(JSON.parse(String(existing.g))) ?? undefined;
    } else {
      seasonId = parseUuid(input.seasonId, 'seasonId');
    }
    const grader = parseGraderInput(
      input.grader,
      (s) => nk.sha256Hash(s),
      () => nk.base16Encode(nk.secureRandomBytes(16)),
      kept,
    );

    let tier: string | null = null;
    if (c.cardId) {
      const card = nk.sqlQuery(
        'SELECT tier, kind FROM game.card_defs WHERE id = $1 AND season_id = $2',
        [c.cardId, seasonId],
      )[0];
      if (!card || card.kind !== 'key') {
        throw rpcError(Codes.INVALID_ARGUMENT, 'cardId must be a Key card of this season');
      }
      tier = String(card.tier);
    }
    if (!tierAllowsGrader(tier, grader.kind, c.steps.length, c.partnerId !== null)) {
      throw rpcError(
        Codes.INVALID_ARGUMENT,
        grader.kind === 'staff'
          ? 'a staff grader needs a partner'
          : grader.kind === 'steps' && c.steps.length === 0
            ? 'a steps grader needs at least one step'
            : `a ${tier} card needs a stronger grader than "${grader.kind}"`,
      );
    }
    if (c.bundleId) {
      const ok = nk.sqlQuery(
        'SELECT 1 FROM game.challenge_bundles WHERE id = $1 AND season_id = $2',
        [c.bundleId, seasonId],
      );
      if (ok.length === 0) throw rpcError(Codes.INVALID_ARGUMENT, 'unknown bundle for this season');
    }
    if (c.partnerId) {
      const ok = nk.sqlQuery('SELECT 1 FROM game.partners WHERE id = $1', [c.partnerId]);
      if (ok.length === 0) throw rpcError(Codes.INVALID_ARGUMENT, 'unknown partner');
    }
    if (c.eventId) requireInSeason(nk, 'events', seasonId, [c.eventId], 'event');
    if (c.lootTableId) {
      const ok = nk.sqlQuery('SELECT 1 FROM game.loot_tables WHERE id = $1 AND season_id = $2', [
        c.lootTableId,
        seasonId,
      ]);
      if (ok.length === 0)
        throw rpcError(Codes.INVALID_ARGUMENT, 'unknown loot table for this season');
    }

    const params = [
      c.cardId,
      c.title,
      c.intro,
      c.delivery,
      c.bundleId,
      c.nativeModule,
      JSON.stringify(c.nativeConfig),
      c.lng,
      c.lat,
      c.radiusM,
      c.daylightOnly,
      c.groupMin,
      c.groupMax,
      c.timeLimitMinutes,
      c.maxAttempts,
      c.retryMinutes,
      JSON.stringify(grader),
      c.lootTableId,
      c.xp,
      c.currencyMin,
      c.currencyMax,
      c.status,
      c.eventId,
      c.partnerId,
    ];
    const point = 'ST_SetSRID(ST_MakePoint($9, $10), 4326)::geography';
    try {
      if (id === null) {
        id = String(
          nk.sqlQuery(
            `INSERT INTO game.challenges (season_id, card_def_id, title, intro, delivery, bundle_id,
               native_module, native_config, point, radius_m, daylight_only, group_min, group_max,
               time_limit_minutes, max_attempts, retry_minutes, grader, loot_table_id, xp,
               currency_min, currency_max, status, event_id, partner_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, ${point}, $11, $12, $13, $14, $15, $16,
               $17, $18::jsonb, $19, $20, $21, $22, $23, $24, $25)
             RETURNING id::text AS id`,
            [seasonId, ...params],
          )[0]?.id,
        );
      } else {
        nk.sqlExec(
          `UPDATE game.challenges SET card_def_id = $2, title = $3, intro = $4, delivery = $5,
             bundle_id = $6, native_module = $7, native_config = $8::jsonb, point = ${point},
             radius_m = $11, daylight_only = $12, group_min = $13, group_max = $14,
             time_limit_minutes = $15, max_attempts = $16, retry_minutes = $17, grader = $18::jsonb,
             loot_table_id = $19, xp = $20, currency_min = $21, currency_max = $22, status = $23,
             event_id = $24, partner_id = $25,
             updated_at = now()
           WHERE id = $1`,
          [id, ...params],
        );
      }
    } catch (err) {
      if (/challenges_card/.test(String((err as { message?: unknown }).message))) {
        throw rpcError(Codes.ALREADY_EXISTS, 'that card already has a challenge');
      }
      throw err;
    }
    nk.sqlExec('DELETE FROM game.challenge_steps WHERE challenge_id = $1', [id]);
    c.steps.forEach((s, i) => {
      nk.sqlExec(
        `INSERT INTO game.challenge_steps (challenge_id, ordinal, name, point, radius_m)
         VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography, $6)`,
        [id, i + 1, s.name, s.lng, s.lat, s.radiusM],
      );
    });
    // Audit what changed, never the answers.
    audit(nk, actor, input.id === undefined ? 'challenge_create' : 'challenge_update', id, {
      title: c.title,
      status: c.status,
      grader: grader.kind,
      answersChanged:
        grader.kind === 'answer' && (input.grader as { answers?: unknown }).answers !== undefined,
    });
    return challengeRows(nk, 'WHERE c.id = $1', [id])[0];
  });
  return JSON.stringify({ challenge: row });
}

/** Deletes a challenge nobody has played yet; otherwise pause it instead. */
export function rpcAdminChallengeDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  withDb(logger, 'challenge delete', () => {
    const played = nk.sqlQuery(
      'SELECT 1 FROM game.challenge_sessions WHERE challenge_id = $1 LIMIT 1',
      [id],
    );
    if (played.length > 0) {
      throw rpcError(
        Codes.FAILED_PRECONDITION,
        'players have started this challenge: pause it instead',
      );
    }
    const res = nk.sqlExec('DELETE FROM game.challenges WHERE id = $1', [id]);
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'challenge not found');
    audit(nk, actor, 'challenge_delete', id, {});
  });
  return JSON.stringify({ deleted: id });
}

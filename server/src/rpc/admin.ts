// Game Master API used by the admin console. Admins sign in with email + password;
// email sign-in is refused for anyone not in game.admins. Admin accounts are created
// server-to-server (http_key) with `admin_create`, never from a client.
import { parseCardDefInput, parseQty, parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { isUniqueViolation } from '../core/ledger';
import { parseObjectPayload } from '../core/payload';
import { assertSeasonTransition, isSeasonStatus, parseSeasonName } from '../core/seasons';
import { grantKeyCard, grantStack, loadInventory } from './cards';
import { withDb } from './db';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_ADMIN_PASSWORD = 12;

export function iso(col: string): string {
  return `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;
}

function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function isAdmin(nk: nkruntime.Nakama, userId: string): boolean {
  return nk.sqlQuery('SELECT 1 FROM game.admins WHERE user_id = $1', [userId]).length > 0;
}

/** The calling Game Master's user id, or PERMISSION_DENIED. */
export function requireAdmin(ctx: nkruntime.Context, nk: nkruntime.Nakama): string {
  if (!ctx.userId) throw rpcError(Codes.UNAUTHENTICATED, 'sign in required');
  if (!isAdmin(nk, ctx.userId)) throw rpcError(Codes.PERMISSION_DENIED, 'admins only');
  return ctx.userId;
}

/** An admin, or a server-to-server call made with the runtime http_key (no session). */
export function requireAdminOrServer(ctx: nkruntime.Context, nk: nkruntime.Nakama): string | null {
  if (!ctx.userId) return null;
  return requireAdmin(ctx, nk);
}

export function audit(
  nk: nkruntime.Nakama,
  actor: string,
  action: string,
  target: string | null,
  details: Record<string, unknown>,
): void {
  nk.sqlExec(
    'INSERT INTO game.admin_audit (actor, action, target, details) VALUES ($1, $2, $3, $4::jsonb)',
    [actor, action, target, JSON.stringify(details)],
  );
}

/** Validates `{ email, password }` for a console or portal login. */
export function parseLogin(input: Record<string, unknown>): { email: string; password: string } {
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(email)) throw rpcError(Codes.INVALID_ARGUMENT, 'a valid email is required');
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length < MIN_ADMIN_PASSWORD) {
    throw rpcError(
      Codes.INVALID_ARGUMENT,
      `password must be at least ${MIN_ADMIN_PASSWORD} characters`,
    );
  }
  return { email, password };
}

/**
 * Email sign-in is for Game Masters (console) and partner staff (portal), and never
 * creates an account.
 */
export function beforeAuthenticateEmail(
  _ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  data: nkruntime.AuthenticateEmailRequest,
): nkruntime.AuthenticateEmailRequest {
  const email = (data.account?.email ?? '').trim().toLowerCase();
  const rows = nk.sqlQuery(
    `SELECT 1 FROM game.admins WHERE email = $1
     UNION ALL SELECT 1 FROM game.partners WHERE login_email = $1`,
    [email],
  );
  if (rows.length === 0) {
    logger.warn('rejected email sign-in for an unknown address');
    throw rpcError(Codes.PERMISSION_DENIED, 'that email has no login here');
  }
  data.create = false;
  return data;
}

/** Creates (or confirms) a Game Master account. http_key only: `{ email, password }`. */
export function rpcAdminCreate(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  if (ctx.userId) throw rpcError(Codes.PERMISSION_DENIED, 'server-to-server only');
  const { email, password } = parseLogin(parseObjectPayload(payload));
  // Partner staff must never become Game Masters.
  if (nk.sqlQuery('SELECT 1 FROM game.partners WHERE login_email = $1', [email]).length > 0) {
    throw rpcError(Codes.ALREADY_EXISTS, 'that email is a partner login');
  }
  let result: nkruntime.AuthResult;
  try {
    result = nk.authenticateEmail(email, password, undefined, true);
  } catch (err) {
    logger.warn('admin_create: authenticateEmail failed: %v', err);
    throw rpcError(Codes.PERMISSION_DENIED, 'could not create or verify that account');
  }
  withDb(logger, 'admin_create', () => {
    nk.sqlExec(
      'INSERT INTO game.admins (user_id, email) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING',
      [result.userId, email],
    );
    audit(nk, result.userId, 'admin_create', result.userId, { created: result.created });
  });
  return JSON.stringify({ userId: result.userId, created: result.created });
}

export function rpcAdminMe(
  ctx: nkruntime.Context,
  _logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireAdmin(ctx, nk);
  const row = nk.sqlQuery('SELECT email FROM game.admins WHERE user_id = $1', [userId])[0];
  return JSON.stringify({ userId, email: str(row?.email) });
}

// ---- Seasons ----

function seasonRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT s.id::text AS id, s.name, s.status, ${iso('s.started_at')} AS started_at,
              ${iso('s.created_at')} AS created_at,
              (SELECT count(*)::int FROM game.card_defs d WHERE d.season_id = s.id) AS cards,
              (SELECT count(*)::int FROM game.players p WHERE p.season_id = s.id) AS players
       FROM game.seasons s ${where} ORDER BY s.created_at DESC`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      name: String(r.name),
      status: String(r.status),
      startedAt: str(r.started_at),
      createdAt: String(r.created_at),
      cards: Number(r.cards),
      players: Number(r.players),
    }));
}

export function rpcAdminSeasonList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  requireAdmin(ctx, nk);
  return JSON.stringify({
    seasons: withDb(logger, 'season list', () => seasonRows(nk, '', [])),
  });
}

export function rpcAdminSeasonCreate(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const name = parseSeasonName(parseObjectPayload(payload).name);
  const season = withDb(logger, 'season create', () => {
    const id = String(
      nk.sqlQuery('INSERT INTO game.seasons (name) VALUES ($1) RETURNING id::text AS id', [name])[0]
        ?.id,
    );
    audit(nk, actor, 'season_create', id, { name });
    return seasonRows(nk, 'WHERE s.id = $1', [id])[0];
  });
  return JSON.stringify({ season });
}

export function rpcAdminSeasonSetStatus(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const seasonId = parseUuid(input.seasonId, 'seasonId');
  const status = input.status;
  if (!isSeasonStatus(status)) throw rpcError(Codes.INVALID_ARGUMENT, 'unknown status');

  const season = withDb(logger, 'season status', () => {
    const current = nk.sqlQuery('SELECT status FROM game.seasons WHERE id = $1', [seasonId])[0];
    if (!current) throw rpcError(Codes.NOT_FOUND, 'season not found');
    const from = String(current.status);
    if (!isSeasonStatus(from)) throw rpcError(Codes.INTERNAL, 'internal error');
    assertSeasonTransition(from, status);
    let changed: number;
    try {
      changed = nk.sqlExec(
        `UPDATE game.seasons
         SET status = $2, started_at = CASE WHEN $2 = 'live' THEN now() ELSE started_at END
         WHERE id = $1 AND status = $3`,
        [seasonId, status, from],
      ).rowsAffected;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw rpcError(Codes.FAILED_PRECONDITION, 'another season is already running');
      }
      throw err;
    }
    if (changed !== 1) throw rpcError(Codes.FAILED_PRECONDITION, 'season changed, reload');
    audit(nk, actor, 'season_status', seasonId, { from, to: status });
    return seasonRows(nk, 'WHERE s.id = $1', [seasonId])[0];
  });
  return JSON.stringify({ season });
}

// ---- Cards ----

function cardRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT d.id::text AS id, d.season_id::text AS season_id, d.number, d.tier, d.kind, d.name,
              d.art_ref, d.battle_effect::text AS battle_effect, d.cap, d.deck_slot_cost,
              s.issued, s.burned, s.topups,
              s.cap + s.topups - s.issued + s.burned AS available
       FROM game.card_defs d LEFT JOIN game.supply s ON s.card_def_id = d.id
       ${where}
       ORDER BY d.number NULLS LAST, d.kind, d.name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      number: r.number === null ? null : Number(r.number),
      tier: String(r.tier),
      kind: String(r.kind),
      name: String(r.name),
      artRef: str(r.art_ref),
      battleEffect: JSON.parse(String(r.battle_effect)) as unknown,
      cap: r.cap === null ? null : Number(r.cap),
      deckSlotCost: Number(r.deck_slot_cost),
      supply:
        r.issued === null
          ? null
          : {
              issued: Number(r.issued),
              burned: Number(r.burned),
              topups: Number(r.topups),
              available: Number(r.available),
            },
    }));
}

export function rpcAdminCardList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    cards: withDb(logger, 'card list', () => cardRows(nk, 'WHERE d.season_id = $1', [seasonId])),
  });
}

/** Creates a card (`seasonId` + fields) or updates one (`id` + fields). */
export function rpcAdminCardUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const card = parseCardDefInput(input);
  const params = [
    card.number,
    card.tier,
    card.kind,
    card.name,
    card.artRef,
    JSON.stringify(card.battleEffect),
    card.cap,
    card.deckSlotCost,
  ];

  const result = withDb(logger, 'card upsert', () => {
    let id: string;
    try {
      if (input.id !== undefined) {
        id = parseUuid(input.id, 'id');
        const res = nk.sqlExec(
          `UPDATE game.card_defs SET number = $2, tier = $3, kind = $4, name = $5, art_ref = $6,
                  battle_effect = $7::jsonb, cap = $8, deck_slot_cost = $9
           WHERE id = $1`,
          [id, ...params],
        );
        if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'card not found');
      } else {
        const seasonId = parseUuid(input.seasonId, 'seasonId');
        id = String(
          nk.sqlQuery(
            `INSERT INTO game.card_defs
               (season_id, number, tier, kind, name, art_ref, battle_effect, cap, deck_slot_cost)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
             RETURNING id::text AS id`,
            [seasonId, ...params],
          )[0]?.id,
        );
      }
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw rpcError(Codes.ALREADY_EXISTS, `card #${card.number} already exists this season`);
      }
      if (/check constraint "supply_check/.test(String((err as { message?: unknown }).message))) {
        throw rpcError(Codes.FAILED_PRECONDITION, 'cap is below the copies already in circulation');
      }
      throw err;
    }
    audit(nk, actor, input.id === undefined ? 'card_create' : 'card_update', id, {
      number: card.number,
      kind: card.kind,
      cap: card.cap,
    });
    return cardRows(nk, 'WHERE d.id = $1', [id])[0];
  });
  return JSON.stringify({ card: result });
}

export function rpcAdminCardDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  withDb(logger, 'card delete', () => {
    const res = nk.sqlExec('DELETE FROM game.card_defs WHERE id = $1', [id]);
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'card not found');
    audit(nk, actor, 'card_delete', id, {});
  });
  return JSON.stringify({ deleted: id });
}

// ---- Players, grants and the ledger ----

/** Finds players by exact user id or username prefix. */
export function rpcAdminPlayerFind(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const query = String(parseObjectPayload(payload).query ?? '').trim();
  if (query.length < 2) throw rpcError(Codes.INVALID_ARGUMENT, 'query must be 2+ characters');
  const players = withDb(logger, 'player find', () =>
    nk
      .sqlQuery(
        `SELECT u.id::text AS id, u.username, a.phone_verified_at IS NOT NULL AS verified
         FROM game.accounts a JOIN public.users u ON u.id = a.user_id
         WHERE u.id::text = $1 OR u.username ILIKE $2
         ORDER BY u.username LIMIT 25`,
        [query.toLowerCase(), query.replace(/[%_\\]/g, (c) => `\\${c}`) + '%'],
      )
      .map((r) => ({
        userId: String(r.id),
        username: String(r.username),
        phoneVerified: r.verified === true,
      })),
  );
  return JSON.stringify({ players });
}

export function rpcAdminInventory(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const userId = parseUuid(input.userId, 'userId');
  const seasonId = parseUuid(input.seasonId, 'seasonId');
  return JSON.stringify(loadInventory(nk, logger, userId, seasonId));
}

/** Grants a card to a player: `{ userId, cardId, qty? }` (qty only for Commons). */
export function rpcAdminGrant(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const userId = parseUuid(input.userId, 'userId');
  const cardId = parseUuid(input.cardId, 'cardId');
  const kindRow = withDb(logger, 'grant lookup', () =>
    nk.sqlQuery('SELECT kind FROM game.card_defs WHERE id = $1', [cardId]),
  )[0];
  if (!kindRow) throw rpcError(Codes.NOT_FOUND, 'card not found');
  const ref = { via: 'admin', refType: 'admin', refId: null, actor };

  if (kindRow.kind === 'key') {
    if (input.qty !== undefined && input.qty !== 1) {
      throw rpcError(Codes.INVALID_ARGUMENT, 'Key cards are granted one copy at a time');
    }
    return JSON.stringify(grantKeyCard(nk, logger, userId, cardId, ref));
  }
  const qty = input.qty === undefined ? 1 : parseQty(input.qty);
  grantStack(nk, logger, userId, cardId, qty, ref);
  return JSON.stringify({ granted: qty });
}

/** Ledger rows, newest first, filtered by player and/or card. Paged with `beforeId`. */
export function rpcAdminLedger(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const where: string[] = [];
  const params: unknown[] = [];
  if (input.userId !== undefined) {
    params.push(parseUuid(input.userId, 'userId'));
    where.push(`($${params.length}::uuid IN (l.to_user, l.from_user))`);
  }
  if (input.cardId !== undefined) {
    params.push(parseUuid(input.cardId, 'cardId'));
    where.push(`l.card_def_id = $${params.length}::uuid`);
  }
  if (input.seasonId !== undefined) {
    params.push(parseUuid(input.seasonId, 'seasonId'));
    where.push(`l.season_id = $${params.length}::uuid`);
  }
  if (input.beforeId !== undefined) {
    if (typeof input.beforeId !== 'number' || !Number.isInteger(input.beforeId)) {
      throw rpcError(Codes.INVALID_ARGUMENT, 'beforeId must be an integer');
    }
    params.push(input.beforeId);
    where.push(`l.id < $${params.length}`);
  }
  const limit = input.limit === undefined ? 50 : parseQty(input.limit, 200);
  params.push(limit);

  const entries = withDb(logger, 'ledger', () =>
    nk
      .sqlQuery(
        `SELECT l.id::float8 AS id, ${iso('l.ts')} AS ts, l.op, l.card_def_id::text AS card_id,
                d.number, d.name AS card_name, l.card_instance_id::text AS instance_id, l.qty,
                l.from_user::text AS from_user, l.to_user::text AS to_user, l.via,
                l.ref_type, l.ref_id, l.actor::text AS actor
         FROM game.ledger l LEFT JOIN game.card_defs d ON d.id = l.card_def_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY l.id DESC LIMIT $${params.length}`,
        params,
      )
      .map((r) => ({
        id: Number(r.id),
        ts: String(r.ts),
        op: String(r.op),
        cardId: String(r.card_id),
        cardNumber: r.number === null ? null : Number(r.number),
        cardName: str(r.card_name),
        instanceId: str(r.instance_id),
        qty: Number(r.qty),
        fromUser: str(r.from_user),
        toUser: str(r.to_user),
        via: str(r.via),
        refType: str(r.ref_type),
        refId: str(r.ref_id),
        actor: str(r.actor),
      })),
  );
  return JSON.stringify({ entries });
}

/**
 * Monthly top-up: every sold-out card gets 5 more copies, once per calendar month.
 * Called by the scheduler (http_key) or an admin. `{ seasonId? }` defaults to the
 * running season.
 */
export function rpcAdminTopup(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdminOrServer(ctx, nk);
  const input = parseObjectPayload(payload);
  const result = withDb(logger, 'monthly_topup', () => {
    const seasonId =
      input.seasonId === undefined
        ? String(nk.sqlQuery('SELECT game.current_season_id()::text AS id')[0]?.id)
        : parseUuid(input.seasonId, 'seasonId');
    const n = Number(
      nk.sqlQuery('SELECT game.monthly_topup($1, $2) AS n', [seasonId, actor])[0]?.n,
    );
    return { seasonId, alreadyRan: n < 0, cardsToppedUp: Math.max(n, 0) };
  });
  logger.info(
    'monthly top-up: season %s, %d cards topped up%s',
    result.seasonId,
    result.cardsToppedUp,
    result.alreadyRan ? ' (already ran this month)' : '',
  );
  return JSON.stringify(result);
}

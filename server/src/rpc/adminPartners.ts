// Game Master API for partner sites and their portal logins. Every write is audited.
import { parseUuid } from '../core/cards';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { parsePartnerInput } from '../core/partners';
import { parseObjectPayload } from '../core/payload';
import { audit, parseLogin, requireAdmin } from './admin';
import { deleteRow } from './adminWorld';
import { withDb } from './db';

function partnerRows(nk: nkruntime.Nakama, where = '', params: unknown[] = []): unknown[] {
  return nk
    .sqlQuery(
      `SELECT p.id::text AS id, p.name, p.kind, ST_Y(p.point::geometry) AS lat,
              ST_X(p.point::geometry) AS lng, p.radius_m, p.slot_minutes, p.slot_capacity, p.active,
              p.login_email, game.partner_slot_used(p) AS used,
              (SELECT count(*)::int FROM game.challenges c WHERE c.partner_id = p.id) AS challenges
       FROM game.partners p ${where} ORDER BY p.name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      name: String(r.name),
      kind: String(r.kind),
      lat: Number(r.lat),
      lng: Number(r.lng),
      radiusM: Number(r.radius_m),
      slotMinutes: Number(r.slot_minutes),
      slotCapacity: r.slot_capacity === null ? null : Number(r.slot_capacity),
      active: r.active === true,
      loginEmail: r.login_email === null ? null : String(r.login_email),
      slotUsed: Number(r.used),
      challengeCount: Number(r.challenges),
    }));
}

export function rpcAdminPartnerList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  requireAdmin(ctx, nk);
  return JSON.stringify({ partners: withDb(logger, 'partner list', () => partnerRows(nk)) });
}

/**
 * `{ id?, name, kind, lat, lng, radiusM?, slotMinutes?, slotCapacity?, active?, newSecret? }`.
 * newSecret replaces the code secret, so codes someone photographed stop working at once.
 */
export function rpcAdminPartnerUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const p = parsePartnerInput(input);
  const given = input.id === undefined ? null : parseUuid(input.id, 'id');
  const wrapSecret = () =>
    nk.aes256Encrypt(nk.base16Encode(nk.secureRandomBytes(32)), configFromContext(ctx).contentKey);
  const row = withDb(logger, 'partner upsert', () => {
    const params = [
      p.name,
      p.kind,
      p.lng,
      p.lat,
      p.radiusM,
      p.slotMinutes,
      p.slotCapacity,
      p.active,
    ];
    let id = given;
    if (id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.partners (name, kind, point, radius_m, slot_minutes, slot_capacity,
             active, wrapped_secret)
           VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, $5, $6, $7, $8, $9)
           RETURNING id::text AS id`,
          [...params, wrapSecret()],
        )[0]?.id,
      );
    } else {
      const res = nk.sqlExec(
        `UPDATE game.partners SET name = $1, kind = $2,
           point = ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography, radius_m = $5,
           slot_minutes = $6, slot_capacity = $7, active = $8,
           wrapped_secret = COALESCE($9, wrapped_secret) WHERE id = $10`,
        [...params, input.newSecret === true ? wrapSecret() : null, id],
      );
      if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'partner not found');
    }
    audit(nk, actor, given === null ? 'partner_create' : 'partner_update', id, {
      name: p.name,
      active: p.active,
      newSecret: input.newSecret === true,
    });
    return partnerRows(nk, 'WHERE p.id = $1', [id])[0];
  });
  return JSON.stringify({ partner: row });
}

/** Removes the staff login, signing its devices out. Codes keep working. */
function removeLogin(nk: nkruntime.Nakama, partnerId: string): boolean {
  const r = nk.sqlQuery(
    'SELECT user_id::text AS u FROM game.partners WHERE id = $1 AND user_id IS NOT NULL',
    [partnerId],
  )[0];
  nk.sqlExec('UPDATE game.partners SET user_id = NULL, login_email = NULL WHERE id = $1', [
    partnerId,
  ]);
  if (r) nk.accountDeleteId(String(r.u), false);
  return r !== undefined;
}

export function rpcAdminPartnerDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  withDb(logger, 'partner unlink', () => {
    const linked = nk.sqlQuery('SELECT 1 FROM game.challenges WHERE partner_id = $1 LIMIT 1', [id]);
    if (linked.length > 0) {
      throw rpcError(
        Codes.FAILED_PRECONDITION,
        'this partner hosts challenges: unlink them, or make the partner inactive instead',
      );
    }
    removeLogin(nk, id);
  });
  return deleteRow(ctx, logger, nk, payload, 'partners', 'partner');
}

/**
 * Sets the portal login: `{ id, email, password }`, replacing any earlier one, or
 * `{ id, email: null }` to remove it.
 */
export function rpcAdminPartnerLogin(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const id = parseUuid(input.id, 'id');
  const login = input.email === null ? null : parseLogin(input);
  const row = withDb(logger, 'partner login', () => {
    const current = nk.sqlQuery('SELECT login_email FROM game.partners WHERE id = $1', [id])[0];
    if (!current) throw rpcError(Codes.NOT_FOUND, 'partner not found');
    if (login && current.login_email !== login.email) requireUnusedEmail(nk, login.email);
    removeLogin(nk, id);
    if (login) {
      const created = nk.authenticateEmail(login.email, login.password, undefined, true);
      nk.sqlExec('UPDATE game.partners SET user_id = $2, login_email = $3 WHERE id = $1', [
        id,
        created.userId,
        login.email,
      ]);
    }
    audit(nk, actor, login ? 'partner_login_set' : 'partner_login_remove', id, {});
    return partnerRows(nk, 'WHERE p.id = $1', [id])[0];
  });
  return JSON.stringify({ partner: row });
}

/** Admin and partner logins never share an account. */
function requireUnusedEmail(nk: nkruntime.Nakama, email: string): void {
  if (nk.sqlQuery('SELECT 1 FROM public.users WHERE lower(email) = $1', [email]).length > 0) {
    throw rpcError(Codes.ALREADY_EXISTS, 'that email already has a login');
  }
}

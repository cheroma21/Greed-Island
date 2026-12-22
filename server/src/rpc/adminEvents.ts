// Game Master API for event windows and shops. Every write is audited.
import { parseUuid } from '../core/cards';
import { eventPhase, parseEventInput, parseShopInput } from '../core/events';
import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import { audit, iso, requireAdmin } from './admin';
import { deleteRow, json, requireInSeason, targetSeason } from './adminWorld';
import { withDb } from './db';

const AREA = 'ST_Multi(ST_GeomFromGeoJSON($3))::geography';

function eventRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT e.id::text AS id, e.season_id::text AS season_id, e.name,
              ST_AsGeoJSON(e.area)::text AS geometry, ${iso('e.starts_at')} AS starts_at,
              ${iso('e.ends_at')} AS ends_at, e.status, e.spawn_pool::text AS pool, e.spawn_bonus,
              e.party_max_size,
              (SELECT count(*)::int FROM game.challenges c WHERE c.event_id = e.id) AS challenges
       FROM game.events e ${where} ORDER BY e.starts_at, e.name`,
      params,
    )
    .map((r) => {
      const startsAt = String(r.starts_at);
      const endsAt = String(r.ends_at);
      const status = String(r.status);
      return {
        id: String(r.id),
        seasonId: String(r.season_id),
        name: String(r.name),
        geometry: json(r.geometry),
        startsAt,
        endsAt,
        status,
        phase: eventPhase(
          { status, startsMs: Date.parse(startsAt), endsMs: Date.parse(endsAt) },
          Date.now(),
        ),
        spawnPool: json(r.pool),
        spawnBonus: Number(r.spawn_bonus),
        partyMaxSize: r.party_max_size === null ? null : Number(r.party_max_size),
        challengeCount: Number(r.challenges),
      };
    });
}

export function rpcAdminEventList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    events: withDb(logger, 'event list', () => eventRows(nk, 'WHERE e.season_id = $1', [seasonId])),
  });
}

/**
 * `{ id?, seasonId?, name, geometry, startsAt, endsAt, status?, spawnPool?, spawnBonus?,
 * partyMaxSize? }`. Postponing is an edit: a new window, or status "postponed".
 */
export function rpcAdminEventUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const e = parseEventInput(input);
  const row = withDb(logger, 'event upsert', () => {
    const t = targetSeason(nk, input, 'events', 'event');
    requireInSeason(
      nk,
      'monster_defs',
      t.seasonId,
      e.spawnPool.map((p) => p.monsterId),
      'monster in spawnPool',
    );
    const params = [
      e.name,
      e.geometry,
      e.startsAt,
      e.endsAt,
      e.status,
      JSON.stringify(e.spawnPool),
      e.spawnBonus,
      e.partyMaxSize,
    ];
    let id = t.id;
    if (id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.events (season_id, name, area, starts_at, ends_at, status, spawn_pool,
             spawn_bonus, party_max_size)
           VALUES ($1, $2, ${AREA}, $4::text::timestamptz, $5::text::timestamptz, $6, $7::jsonb, $8, $9)
           RETURNING id::text AS id`,
          [t.seasonId, ...params],
        )[0]?.id,
      );
    } else {
      nk.sqlExec(
        `UPDATE game.events SET name = $2, area = ${AREA}, starts_at = $4::text::timestamptz,
           ends_at = $5::text::timestamptz, status = $6, spawn_pool = $7::jsonb, spawn_bonus = $8,
           party_max_size = $9 WHERE id = $1`,
        [id, ...params],
      );
    }
    audit(nk, actor, t.id === null ? 'event_create' : 'event_update', id, {
      name: e.name,
      startsAt: e.startsAt,
      endsAt: e.endsAt,
      status: e.status,
    });
    return eventRows(nk, 'WHERE e.id = $1', [id])[0];
  });
  return JSON.stringify({ event: row });
}

export function rpcAdminEventDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  const linked = withDb(logger, 'event challenges', () =>
    nk.sqlQuery('SELECT 1 FROM game.challenges WHERE event_id = $1 LIMIT 1', [id]),
  );
  if (linked.length > 0) {
    throw rpcError(
      Codes.FAILED_PRECONDITION,
      'challenges are linked to this event: unlink them, or cancel the event instead',
    );
  }
  return deleteRow(ctx, logger, nk, payload, 'events', 'event');
}

function shopRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT s.id::text AS id, s.season_id::text AS season_id, s.name, s.greeting, s.open,
              ST_AsGeoJSON(s.area)::text AS geometry,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('cardId', i.card_def_id, 'price', i.price,
                          'buyback', i.buyback, 'dailyLimit', i.daily_limit) ORDER BY d.name)
                        FROM game.shop_items i JOIN game.card_defs d ON d.id = i.card_def_id
                        WHERE i.shop_id = s.id), '[]'::jsonb)::text AS items
       FROM game.shops s ${where} ORDER BY s.name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      name: String(r.name),
      greeting: String(r.greeting),
      open: r.open === true,
      geometry: json(r.geometry),
      items: json(r.items),
    }));
}

export function rpcAdminShopList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    shops: withDb(logger, 'shop list', () => shopRows(nk, 'WHERE s.season_id = $1', [seasonId])),
  });
}

/**
 * `{ id?, seasonId?, name, greeting?, geometry, open?,
 *    items: [{ cardId, price?, buyback?, dailyLimit? }] }`
 */
export function rpcAdminShopUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const s = parseShopInput(input);
  const row = withDb(logger, 'shop upsert', () => {
    const t = targetSeason(nk, input, 'shops', 'shop');
    requireInSeason(
      nk,
      'card_defs',
      t.seasonId,
      s.items.map((i) => i.cardId),
      'card in items',
    );
    // One statement, so a rejected stock list leaves the shop as it was.
    const id = t.id ?? nk.uuidv4();
    nk.sqlQuery(`SELECT game.save_shop($1, $2, $3, $4, $5, $6, $7::jsonb)`, [
      id,
      s.name,
      s.geometry,
      t.seasonId,
      s.greeting,
      s.open,
      JSON.stringify(s.items),
    ]);
    audit(nk, actor, t.id === null ? 'shop_create' : 'shop_update', id, {
      name: s.name,
      open: s.open,
      items: s.items,
    });
    return shopRows(nk, 'WHERE s.id = $1', [id])[0];
  });
  return JSON.stringify({ shop: row });
}

export function rpcAdminShopDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  return deleteRow(ctx, logger, nk, payload, 'shops', 'shop');
}

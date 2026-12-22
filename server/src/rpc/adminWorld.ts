// Game Master API for world content: season settings, loot tables, monsters, habitats,
// exclusion zones and lairs. Every write is audited.
import { parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { parseLootTable } from '../core/loot';
import { parseObjectPayload } from '../core/payload';
import { parseSettingsOverrides, resolveSettings } from '../core/settings';
import { parseAreaGeometry, parseLairInput, parseMonsterInput, parsePool } from '../core/world';
import { audit, requireAdmin, requireAdminOrServer } from './admin';
import { closeExpiredBattles } from './battleStore';
import { withDb } from './db';

export function json(v: unknown): unknown {
  return v === null || v === undefined ? null : JSON.parse(String(v));
}

/** Throws unless every id names a row of `table` in the season. */
export function requireInSeason(
  nk: nkruntime.Nakama,
  table: 'card_defs' | 'monster_defs' | 'loot_tables' | 'events',
  seasonId: string,
  ids: string[],
  what: string,
): void {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const n = Number(
    nk.sqlQuery(
      `SELECT count(*)::int AS n FROM game.${table}
       WHERE season_id = $1 AND id = ANY(string_to_array($2, ',')::uuid[])`,
      [seasonId, unique.join(',')],
    )[0]?.n,
  );
  if (n !== unique.length)
    throw rpcError(Codes.INVALID_ARGUMENT, `unknown ${what} for this season`);
}

/** Season of an existing row, or NOT_FOUND. */
function seasonOf(nk: nkruntime.Nakama, table: string, id: string, what: string): string {
  const row = nk.sqlQuery(`SELECT season_id::text AS s FROM game.${table} WHERE id = $1`, [id])[0];
  if (!row) throw rpcError(Codes.NOT_FOUND, `${what} not found`);
  return String(row.s);
}

/** For an upsert: the season of the row being updated, or the seasonId given for a new one. */
export function targetSeason(
  nk: nkruntime.Nakama,
  input: Record<string, unknown>,
  table: string,
  what: string,
): { id: string | null; seasonId: string } {
  if (input.id !== undefined) {
    const id = parseUuid(input.id, 'id');
    return { id, seasonId: seasonOf(nk, table, id, what) };
  }
  return { id: null, seasonId: parseUuid(input.seasonId, 'seasonId') };
}

export function deleteRow(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
  table: string,
  what: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const id = parseUuid(parseObjectPayload(payload).id, 'id');
  withDb(logger, `${what} delete`, () => {
    const res = nk.sqlExec(`DELETE FROM game.${table} WHERE id = $1`, [id]);
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, `${what} not found`);
    audit(nk, actor, `${table}_delete`, id, {});
  });
  return JSON.stringify({ deleted: id });
}

// ---- Settings ----

/** `{ seasonId }` → `{ overrides, effective }`. */
export function rpcAdminSettingsGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  const row = withDb(logger, 'settings get', () =>
    nk.sqlQuery('SELECT settings::text AS s FROM game.seasons WHERE id = $1', [seasonId]),
  )[0];
  if (!row) throw rpcError(Codes.NOT_FOUND, 'season not found');
  const overrides = json(row.s);
  return JSON.stringify({ overrides, effective: resolveSettings(overrides) });
}

/** `{ seasonId, settings }`: replaces the overrides (omitted keys use the defaults). */
export function rpcAdminSettingsSet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const seasonId = parseUuid(input.seasonId, 'seasonId');
  const overrides = parseSettingsOverrides(input.settings);
  const effective = resolveSettings(overrides);
  if (effective.spawnsPerCellMax < effective.spawnsPerCellMin) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'spawnsPerCellMax must be at least spawnsPerCellMin');
  }
  withDb(logger, 'settings set', () => {
    const res = nk.sqlExec('UPDATE game.seasons SET settings = $2::jsonb WHERE id = $1', [
      seasonId,
      JSON.stringify(overrides),
    ]);
    if (res.rowsAffected !== 1) throw rpcError(Codes.NOT_FOUND, 'season not found');
    audit(nk, actor, 'settings_set', seasonId, overrides);
  });
  return JSON.stringify({ overrides, effective });
}

// ---- Loot tables ----

function lootRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT id::text AS id, season_id::text AS season_id, name, rolls, entries::text AS entries
       FROM game.loot_tables ${where} ORDER BY name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      name: String(r.name),
      rolls: Number(r.rolls),
      entries: json(r.entries),
    }));
}

export function rpcAdminLootList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    lootTables: withDb(logger, 'loot list', () => lootRows(nk, 'WHERE season_id = $1', [seasonId])),
  });
}

/** `{ id? , seasonId?, name, rolls, entries: [{ cardId, weight, min, max }] }` */
export function rpcAdminLootUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const table = parseLootTable(input);
  const nameText = typeof input.name === 'string' ? input.name.trim() : '';
  if (nameText.length < 1 || nameText.length > 80) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'name must be 1-80 characters');
  }
  const row = withDb(logger, 'loot upsert', () => {
    const t = targetSeason(nk, input, 'loot_tables', 'loot table');
    requireInSeason(
      nk,
      'card_defs',
      t.seasonId,
      table.entries.map((e) => e.cardId),
      'card in entries',
    );
    const params = [nameText, table.rolls, JSON.stringify(table.entries)];
    let id: string;
    if (t.id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.loot_tables (season_id, name, rolls, entries)
           VALUES ($1, $2, $3, $4::jsonb) RETURNING id::text AS id`,
          [t.seasonId, ...params],
        )[0]?.id,
      );
    } else {
      id = t.id;
      nk.sqlExec(
        'UPDATE game.loot_tables SET name = $2, rolls = $3, entries = $4::jsonb WHERE id = $1',
        [id, ...params],
      );
    }
    audit(nk, actor, t.id === null ? 'loot_create' : 'loot_update', id, { name: nameText });
    return lootRows(nk, 'WHERE id = $1', [id])[0];
  });
  return JSON.stringify({ lootTable: row });
}

export function rpcAdminLootDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  return deleteRow(ctx, logger, nk, payload, 'loot_tables', 'loot table');
}

// ---- Monsters ----

function monsterRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT id::text AS id, season_id::text AS season_id, name, rank, level, stats::text AS stats,
              abilities::text AS abilities, loot_table_id::text AS loot_table_id, xp,
              currency_min, currency_max, roams, roam_weight, allows_flee, art_ref
       FROM game.monster_defs ${where} ORDER BY level, name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      name: String(r.name),
      rank: String(r.rank),
      level: Number(r.level),
      stats: json(r.stats),
      abilities: json(r.abilities),
      lootTableId: r.loot_table_id === null ? null : String(r.loot_table_id),
      xp: Number(r.xp),
      currencyMin: Number(r.currency_min),
      currencyMax: Number(r.currency_max),
      roams: r.roams === true,
      roamWeight: Number(r.roam_weight),
      allowsFlee: r.allows_flee === true,
      artRef: r.art_ref === null ? null : String(r.art_ref),
    }));
}

export function rpcAdminMonsterList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    monsters: withDb(logger, 'monster list', () =>
      monsterRows(nk, 'WHERE season_id = $1', [seasonId]),
    ),
  });
}

export function rpcAdminMonsterUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const m = parseMonsterInput(input);
  const row = withDb(logger, 'monster upsert', () => {
    const t = targetSeason(nk, input, 'monster_defs', 'monster');
    if (m.lootTableId)
      requireInSeason(nk, 'loot_tables', t.seasonId, [m.lootTableId], 'loot table');
    const params = [
      m.name,
      m.rank,
      m.level,
      JSON.stringify(m.stats),
      JSON.stringify(m.abilities),
      m.lootTableId,
      m.xp,
      m.currencyMin,
      m.currencyMax,
      m.roams,
      m.roamWeight,
      m.allowsFlee,
      m.artRef,
    ];
    let id: string;
    if (t.id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.monster_defs (season_id, name, rank, level, stats, abilities, loot_table_id,
             xp, currency_min, currency_max, roams, roam_weight, allows_flee, art_ref)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14)
           RETURNING id::text AS id`,
          [t.seasonId, ...params],
        )[0]?.id,
      );
    } else {
      id = t.id;
      nk.sqlExec(
        `UPDATE game.monster_defs SET name = $2, rank = $3, level = $4, stats = $5::jsonb,
           abilities = $6::jsonb, loot_table_id = $7, xp = $8, currency_min = $9, currency_max = $10,
           roams = $11, roam_weight = $12, allows_flee = $13, art_ref = $14
         WHERE id = $1`,
        [id, ...params],
      );
    }
    audit(nk, actor, t.id === null ? 'monster_create' : 'monster_update', id, { name: m.name });
    return monsterRows(nk, 'WHERE id = $1', [id])[0];
  });
  return JSON.stringify({ monster: row });
}

export function rpcAdminMonsterDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  return deleteRow(ctx, logger, nk, payload, 'monster_defs', 'monster');
}

// ---- Areas: habitats and exclusion zones ----

type AreaKind = 'habitat' | 'exclusion';

function areaKind(v: unknown): AreaKind {
  if (v !== 'habitat' && v !== 'exclusion') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'kind must be "habitat" or "exclusion"');
  }
  return v;
}

const AREA_TABLE: Record<AreaKind, string> = { habitat: 'habitats', exclusion: 'exclusion_zones' };

function areaRows(
  nk: nkruntime.Nakama,
  kind: AreaKind,
  where: string,
  params: unknown[],
): unknown[] {
  const extra = kind === 'habitat' ? 'pool::text AS pool' : 'blocks_spawns, blocks_pvp';
  return nk
    .sqlQuery(
      `SELECT id::text AS id, season_id::text AS season_id, name,
              ST_AsGeoJSON(area)::text AS geometry, ${extra}
       FROM game.${AREA_TABLE[kind]} ${where} ORDER BY name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      kind,
      seasonId: String(r.season_id),
      name: String(r.name),
      geometry: json(r.geometry),
      ...(kind === 'habitat'
        ? { pool: json(r.pool) }
        : { blocksSpawns: r.blocks_spawns === true, blocksPvp: r.blocks_pvp === true }),
    }));
}

/** `{ seasonId }` → `{ habitats, exclusions }` */
export function rpcAdminAreaList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify(
    withDb(logger, 'area list', () => ({
      habitats: areaRows(nk, 'habitat', 'WHERE season_id = $1', [seasonId]),
      exclusions: areaRows(nk, 'exclusion', 'WHERE season_id = $1', [seasonId]),
    })),
  );
}

/**
 * `{ kind, id?, seasonId?, name, geometry }` plus `pool` for a habitat or
 * `blocksSpawns`/`blocksPvp` for an exclusion zone. geometry: GeoJSON (Multi)Polygon.
 */
export function rpcAdminAreaUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const kind = areaKind(input.kind);
  const nameText = typeof input.name === 'string' ? input.name.trim() : '';
  if (nameText.length < 1 || nameText.length > 80) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'name must be 1-80 characters');
  }
  const geometry = parseAreaGeometry(input.geometry);
  const pool = kind === 'habitat' ? parsePool(input.pool) : [];
  const flag = (v: unknown, d: boolean, f: string): boolean => {
    if (v === undefined) return d;
    if (typeof v !== 'boolean')
      throw rpcError(Codes.INVALID_ARGUMENT, `${f} must be true or false`);
    return v;
  };
  const blocksSpawns = flag(input.blocksSpawns, true, 'blocksSpawns');
  const blocksPvp = flag(input.blocksPvp, false, 'blocksPvp');
  const table = AREA_TABLE[kind];
  const area = 'ST_Multi(ST_GeomFromGeoJSON($3))::geography';

  const row = withDb(logger, 'area upsert', () => {
    const t = targetSeason(nk, input, table, kind);
    requireInSeason(
      nk,
      'monster_defs',
      t.seasonId,
      pool.map((p) => p.monsterId),
      'monster in pool',
    );
    const [cols, vals, sets] =
      kind === 'habitat'
        ? ['pool', '$4::jsonb', 'pool = $4::jsonb']
        : ['blocks_spawns, blocks_pvp', '$4, $5', 'blocks_spawns = $4, blocks_pvp = $5'];
    const extra = kind === 'habitat' ? [JSON.stringify(pool)] : [blocksSpawns, blocksPvp];
    let id: string;
    if (t.id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.${table} (season_id, name, area, ${cols})
           VALUES ($1, $2, ${area}, ${vals}) RETURNING id::text AS id`,
          [t.seasonId, nameText, geometry, ...extra],
        )[0]?.id,
      );
    } else {
      id = t.id;
      nk.sqlExec(`UPDATE game.${table} SET name = $2, area = ${area}, ${sets} WHERE id = $1`, [
        id,
        nameText,
        geometry,
        ...extra,
      ]);
    }
    audit(nk, actor, `${kind}_${t.id === null ? 'create' : 'update'}`, id, { name: nameText });
    return areaRows(nk, kind, 'WHERE id = $1', [id])[0];
  });
  return JSON.stringify({ area: row });
}

/** `{ kind, id }` */
export function rpcAdminAreaDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const kind = areaKind(parseObjectPayload(payload).kind);
  return deleteRow(ctx, logger, nk, payload, AREA_TABLE[kind], kind);
}

// ---- Lairs ----

function lairRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT l.id::text AS id, l.season_id::text AS season_id, l.name,
              ST_Y(l.point::geometry) AS lat, ST_X(l.point::geometry) AS lng,
              l.monster_id::text AS monster_id, m.name AS monster_name, l.respawn_minutes,
              l.reward_card_id::text AS reward_card_id, d.name AS reward_card_name
       FROM game.lairs l JOIN game.monster_defs m ON m.id = l.monster_id
       LEFT JOIN game.card_defs d ON d.id = l.reward_card_id
       ${where} ORDER BY l.name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      name: String(r.name),
      lat: Number(r.lat),
      lng: Number(r.lng),
      monsterId: String(r.monster_id),
      monsterName: String(r.monster_name),
      respawnMinutes: Number(r.respawn_minutes),
      rewardCardId: r.reward_card_id === null ? null : String(r.reward_card_id),
      rewardCardName: r.reward_card_name === null ? null : String(r.reward_card_name),
    }));
}

export function rpcAdminLairList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify({
    lairs: withDb(logger, 'lair list', () => lairRows(nk, 'WHERE l.season_id = $1', [seasonId])),
  });
}

/** `{ id?, seasonId?, name, lat, lng, monsterId, respawnMinutes, rewardCardId? }` */
export function rpcAdminLairUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const lair = parseLairInput(input);
  const row = withDb(logger, 'lair upsert', () => {
    const t = targetSeason(nk, input, 'lairs', 'lair');
    requireInSeason(nk, 'monster_defs', t.seasonId, [lair.monsterId], 'monster');
    if (lair.rewardCardId) {
      const card = nk.sqlQuery(
        `SELECT 1 FROM game.card_defs WHERE id = $1 AND season_id = $2 AND kind = 'key'`,
        [lair.rewardCardId, t.seasonId],
      );
      if (card.length === 0) {
        throw rpcError(Codes.INVALID_ARGUMENT, 'rewardCardId must be a Key card of this season');
      }
    }
    const point = 'ST_SetSRID(ST_MakePoint($3, $4), 4326)::geography';
    const params = [
      lair.name,
      lair.lng,
      lair.lat,
      lair.monsterId,
      lair.respawnMinutes,
      lair.rewardCardId,
    ];
    let id: string;
    if (t.id === null) {
      id = String(
        nk.sqlQuery(
          `INSERT INTO game.lairs (season_id, name, point, monster_id, respawn_minutes, reward_card_id)
           VALUES ($1, $2, ${point}, $5, $6, $7) RETURNING id::text AS id`,
          [t.seasonId, ...params],
        )[0]?.id,
      );
    } else {
      id = t.id;
      nk.sqlExec(
        `UPDATE game.lairs SET name = $2, point = ${point}, monster_id = $5, respawn_minutes = $6,
           reward_card_id = $7 WHERE id = $1`,
        [id, ...params],
      );
    }
    audit(nk, actor, t.id === null ? 'lair_create' : 'lair_update', id, { name: lair.name });
    return lairRows(nk, 'WHERE l.id = $1', [id])[0];
  });
  return JSON.stringify({ lair: row });
}

export function rpcAdminLairDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  return deleteRow(ctx, logger, nk, payload, 'lairs', 'lair');
}

// ---- Jobs ----

/** Closes idle battles (scheduler every few minutes, or an admin). `{ limit? }` */
export function rpcAdminBattleExpire(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdminOrServer(ctx, nk);
  const input = parseObjectPayload(payload);
  const limit =
    typeof input.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 500) : 100;
  const closed = closeExpiredBattles(nk, logger, limit);
  if (closed > 0) logger.info('closed %d idle battles', closed);
  return JSON.stringify({ closed });
}

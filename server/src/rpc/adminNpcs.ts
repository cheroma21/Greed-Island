// Game Master API for AI characters: the editor, a test chat, and transcripts.
import { parseUuid } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { parseMessage, parseNpcInput } from '../core/npcs';
import { parseObjectPayload } from '../core/payload';
import { audit, iso, requireAdmin } from './admin';
import { deleteRow, json, requireInSeason, targetSeason } from './adminWorld';
import { withDb } from './db';
import { takeTurn } from './npcs';

const PAGE = 50;

function npcRows(nk: nkruntime.Nakama, where: string, params: unknown[]): unknown[] {
  return nk
    .sqlQuery(
      `SELECT n.id::text AS id, n.season_id::text AS season_id, n.name, n.greeting,
              ST_Y(n.point::geometry) AS lat, ST_X(n.point::geometry) AS lng, n.radius_m, n.persona,
              n.hints::text AS hints, n.daily_turn_limit, n.model, n.gift_card_id::text AS gift_card_id,
              n.gift_qty, n.gift_when, n.active,
              (SELECT count(*)::int FROM game.npc_turns t
               WHERE t.npc_id = n.id AND t.ts >= game.day_start()) AS turns_today
       FROM game.npcs n ${where} ORDER BY n.name`,
      params,
    )
    .map((r) => ({
      id: String(r.id),
      seasonId: String(r.season_id),
      name: String(r.name),
      greeting: String(r.greeting),
      lat: Number(r.lat),
      lng: Number(r.lng),
      radiusM: Number(r.radius_m),
      persona: String(r.persona),
      hints: json(r.hints),
      dailyTurnLimit: Number(r.daily_turn_limit),
      model: r.model === null ? null : String(r.model),
      gift:
        r.gift_card_id === null
          ? null
          : { cardId: String(r.gift_card_id), qty: Number(r.gift_qty), when: String(r.gift_when) },
      active: r.active === true,
      turnsToday: Number(r.turns_today),
    }));
}

export function rpcAdminNpcList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  return JSON.stringify(
    withDb(logger, 'npc list', () => ({
      npcs: npcRows(nk, 'WHERE n.season_id = $1', [seasonId]),
      tokensToday: Number(
        nk.sqlQuery(
          `SELECT COALESCE(sum(input_tokens + output_tokens), 0)::float8 AS n FROM game.npc_turns
           WHERE season_id = $1 AND ts >= game.day_start()`,
          [seasonId],
        )[0]?.n ?? 0,
      ),
    })),
  );
}

/** `{ id?, seasonId?, ...NpcInput }`. New characters start inactive unless told otherwise. */
export function rpcAdminNpcUpsert(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const n = parseNpcInput(input);
  const row = withDb(logger, 'npc upsert', () => {
    const t = targetSeason(nk, input, 'npcs', 'character');
    if (n.gift) {
      requireInSeason(nk, 'card_defs', t.seasonId, [n.gift.cardId], 'card in gift');
      const common = nk.sqlQuery(`SELECT 1 FROM game.card_defs WHERE id = $1 AND kind <> 'key'`, [
        n.gift.cardId,
      ]);
      if (common.length === 0) throw rpcError(Codes.INVALID_ARGUMENT, 'a gift must be a Common');
    }
    const params = [
      t.seasonId,
      n.name,
      n.greeting,
      n.lng,
      n.lat,
      n.radiusM,
      n.persona,
      JSON.stringify(n.hints),
      n.dailyTurnLimit,
      n.model,
      n.gift?.cardId ?? null,
      n.gift?.qty ?? 1,
      n.gift?.when ?? '',
      n.active,
    ];
    const point = 'ST_SetSRID(ST_MakePoint($4, $5), 4326)::geography';
    const saved = t.id
      ? nk.sqlQuery(
          `UPDATE game.npcs SET name = $2, greeting = $3, point = ${point}, radius_m = $6,
             persona = $7, hints = $8::jsonb, daily_turn_limit = $9, model = $10,
             gift_card_id = $11::uuid, gift_qty = $12, gift_when = $13, active = $14
           WHERE id = $15 AND season_id = $1 RETURNING id::text AS id`,
          [...params, t.id],
        )
      : nk.sqlQuery(
          `INSERT INTO game.npcs (season_id, name, greeting, point, radius_m, persona, hints,
             daily_turn_limit, model, gift_card_id, gift_qty, gift_when, active)
           VALUES ($1, $2, $3, ${point}, $6, $7, $8::jsonb, $9, $10, $11::uuid, $12, $13, $14)
           RETURNING id::text AS id`,
          params,
        );
    const id = String(saved[0]?.id);
    // The audit log names the change, never the secret sheet.
    audit(nk, actor, t.id ? 'npc_update' : 'npc_create', id, { name: n.name, active: n.active });
    return npcRows(nk, 'WHERE n.id = $1', [id])[0];
  });
  return JSON.stringify({ npc: row });
}

export function rpcAdminNpcDelete(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  return deleteRow(ctx, logger, nk, payload, 'npcs', 'character');
}

/**
 * Talks to a character from anywhere, active or not: `{ id, message }`. Nothing is
 * granted, but it is logged and counts toward the day's tokens.
 */
export function rpcAdminNpcTest(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const message = parseMessage(input.message);
  const t = withDb(logger, 'npc test', () => targetSeason(nk, input, 'npcs', 'character'));
  if (!t.id) throw rpcError(Codes.INVALID_ARGUMENT, 'id is required');
  const r = takeTurn(ctx, logger, nk, {
    npcId: t.id,
    seasonId: t.seasonId,
    userId: null,
    message,
  });
  return JSON.stringify({ reply: r.reply, outcome: r.outcome, wouldGift: r.wantsGift });
}

/** Transcripts, newest first: `{ npcId, before? }` (before: the last page's oldest time). */
export function rpcAdminNpcTurns(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const npcId = parseUuid(input.npcId, 'npcId');
  const before = input.before ?? null;
  if (before !== null && (typeof before !== 'string' || isNaN(Date.parse(before)))) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'before must be an ISO time');
  }
  const turns = withDb(logger, 'npc turns', () =>
    nk
      .sqlQuery(
        `SELECT t.id::text AS id, u.username, t.said, t.reply, t.outcome, t.gifted,
                t.input_tokens + t.output_tokens AS tokens, ${iso('t.ts')} AS ts
         FROM game.npc_turns t LEFT JOIN public.users u ON u.id = t.user_id
         WHERE t.npc_id = $1 AND ($2::timestamptz IS NULL OR t.ts < $2::timestamptz)
         ORDER BY t.ts DESC LIMIT ${PAGE}`,
        [npcId, before],
      )
      .map((r) => ({
        id: String(r.id),
        player: r.username === null ? null : String(r.username),
        said: String(r.said),
        reply: r.reply === null ? null : String(r.reply),
        outcome: String(r.outcome),
        gifted: r.gifted === true,
        tokens: Number(r.tokens),
        ts: String(r.ts),
      })),
  );
  return JSON.stringify({ turns });
}

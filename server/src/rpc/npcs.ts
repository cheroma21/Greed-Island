// Talking to AI characters. The turn is reserved in the database before the model is
// called, and a gift is only ever granted by game.npc_finish_turn.
import { parseUuid } from '../core/cards';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { forbiddenTerms, HISTORY_TURNS, parseMessage, TURN_TOKEN_ESTIMATE } from '../core/npcs';
import { askNpc, type NpcReply } from '../services/npc';
import { json } from './adminWorld';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';
import { loadSettings, requireFreshLocation } from './world';

const HERE = 'ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography';

/** Characters near the player. Hints and personas never leave the server. */
export function rpcNpcsNearby(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const settings = loadSettings(nk, seasonId);
  const here = requireFreshLocation(nk, logger, userId, settings);
  const npcs = withDb(logger, 'npcs nearby', () =>
    nk
      .sqlQuery(
        `SELECT n.id::text AS id, n.name, n.greeting, ST_Y(n.point::geometry) AS lat,
                ST_X(n.point::geometry) AS lng, ST_DWithin(n.point, ${HERE}, n.radius_m) AS in_range,
                GREATEST(0, n.daily_turn_limit - game.npc_turns_used($4, n.id)) AS turns_left
         FROM game.npcs n
         WHERE n.season_id = $1 AND n.active AND ST_DWithin(n.point, ${HERE}, $5)
         ORDER BY n.name`,
        [seasonId, here.lng, here.lat, userId, settings.spawnVisibleMeters],
      )
      .map((r) => ({
        npcId: String(r.id),
        name: String(r.name),
        greeting: String(r.greeting),
        lat: Number(r.lat),
        lng: Number(r.lng),
        inRange: r.in_range === true,
        turnsLeft: Number(r.turns_left),
      })),
  );
  return JSON.stringify({ npcs });
}

/** Says something to a character (attested): `{ npcId, message }`. */
export function rpcNpcTalk(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const npcId = parseUuid(body.npcId, 'npcId');
  const message = parseMessage(body.message);
  const seasonId = currentSeasonId(nk, logger);
  const here = requireFreshLocation(nk, logger, userId, loadSettings(nk, seasonId));
  withDb(logger, 'npc range', () => {
    const near = nk.sqlQuery(
      `SELECT 1 FROM game.npcs n WHERE n.id = $1 AND n.season_id = $4 AND n.active
         AND ST_DWithin(n.point, ${HERE}, n.radius_m)`,
      [npcId, here.lng, here.lat, seasonId],
    );
    if (near.length === 0) throw rpcError(Codes.FAILED_PRECONDITION, 'nobody here can hear you');
  });
  const r = takeTurn(ctx, logger, nk, { npcId, seasonId, userId, message });
  const turnsLeft = withDb(logger, 'npc turns left', () =>
    Number(
      nk.sqlQuery(
        `SELECT GREATEST(0, daily_turn_limit - game.npc_turns_used($2, id)) AS n
         FROM game.npcs WHERE id = $1`,
        [npcId, userId],
      )[0]?.n ?? 0,
    ),
  );
  return JSON.stringify({ reply: r.reply, gift: r.gift, turnsLeft });
}

export interface Gift {
  cardId: string;
  name: string;
  qty: number;
}

/** One exchange, for a player or (userId null) a Game Master's test. */
export function takeTurn(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  t: { npcId: string; seasonId: string; userId: string | null; message: string },
): { reply: string; outcome: string; gift: Gift | null; wantsGift: boolean } {
  const { turnId, npc, gift, request } = withDb(logger, 'npc turn', () => {
    const id = String(
      nk.sqlQuery('SELECT game.npc_reserve_turn($1::uuid, $2, $3, $4, $5)::text AS id', [
        t.userId,
        t.npcId,
        t.message,
        loadSettings(nk, t.seasonId).npcDailyTokens,
        TURN_TOKEN_ESTIMATE,
      ])[0]?.id,
    );
    const n = nk.sqlQuery(
      `SELECT n.name, n.greeting, n.persona, n.hints::text AS hints, n.model, n.gift_qty, n.gift_when,
              n.gift_card_id::text AS gift_card_id, d.name AS gift_name,
              EXISTS (SELECT 1 FROM game.npc_turns x WHERE x.npc_id = n.id AND x.user_id = $2::uuid
                      AND x.gifted) AS given
       FROM game.npcs n LEFT JOIN game.card_defs d ON d.id = n.gift_card_id WHERE n.id = $1`,
      [t.npcId, t.userId],
    )[0];
    if (!n) throw rpcError(Codes.NOT_FOUND, 'character not found');
    const hints = json(n.hints) as string[];
    const secrets = nk
      .sqlQuery(
        `SELECT name FROM game.card_defs WHERE season_id = $1 AND kind = 'key'
         UNION SELECT title FROM game.challenges WHERE season_id = $1`,
        [t.seasonId],
      )
      .map((r) => String(r.name));
    const history = t.userId
      ? nk
          .sqlQuery(
            `SELECT said, reply FROM game.npc_turns
             WHERE user_id = $1 AND npc_id = $2 AND outcome = 'ok' AND ts > now() - interval '6 hours'
             ORDER BY ts DESC LIMIT ${HISTORY_TURNS}`,
            [t.userId, t.npcId],
          )
          .map((r) => ({ said: String(r.said), reply: String(r.reply) }))
          .reverse()
      : [];
    const theGift: Gift | null =
      n.gift_card_id === null || n.given === true
        ? null
        : { cardId: String(n.gift_card_id), name: String(n.gift_name), qty: Number(n.gift_qty) };
    const name = String(n.name);
    const persona = String(n.persona);
    return {
      turnId: id,
      npc: name,
      gift: theGift,
      request: {
        model: n.model === null ? null : String(n.model),
        npc: { name, persona, hints },
        gift: theGift && { what: `${theGift.qty} x ${theGift.name}`, when: String(n.gift_when) },
        history,
        message: t.message,
        forbidden: forbiddenTerms(secrets, [name, persona, String(n.greeting), ...hints]),
      },
    };
  });

  const finish = (outcome: string, r: Partial<NpcReply>) =>
    withDb(
      logger,
      'npc finish',
      () =>
        nk.sqlQuery('SELECT game.npc_finish_turn($1, $2, $3, $4, $5, $6) AS gifted', [
          turnId,
          outcome,
          r.reply ?? null,
          r.usage?.input ?? 0,
          r.usage?.output ?? 0,
          r.gift === true,
        ])[0]?.gifted === true,
    );

  let r: NpcReply;
  try {
    r = askNpc(nk, configFromContext(ctx), request);
  } catch (err) {
    logger.error('npc service failed: %v', String(err));
    finish('failed', {});
    throw rpcError(Codes.UNAVAILABLE, `${npc} is lost in thought. Try again in a moment.`);
  }
  const granted = finish(r.outcome, r);
  return { reply: r.reply, outcome: r.outcome, gift: granted ? gift : null, wantsGift: r.gift };
}

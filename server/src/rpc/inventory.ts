import { parseQty, parseUuid, parseZone } from '../core/cards';
import { Codes, rpcError } from '../core/errors';
import { loadInventory } from './cards';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';

/** The caller's Binder, Deck and currency for the running season. */
export function rpcInventoryGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  return JSON.stringify(loadInventory(nk, logger, userId, seasonId));
}

/**
 * Moves a card between Binder and Deck (attested envelope). The body names either a Key
 * card copy `{ instanceId, zone }` or Common copies `{ cardId, zone, qty }`.
 * Returns the updated inventory.
 */
export function rpcInventoryMove(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const seasonId = currentSeasonId(nk, logger);
  const zone = parseZone(body.zone);
  // A PvP challenge that lapsed unanswered still holds the Deck until it is closed.
  withDb(logger, 'expire pvp challenges', () => {
    nk.sqlQuery('SELECT game.expire_pvp_challenges($1)', [userId]);
  });

  if (body.instanceId !== undefined) {
    const instanceId = parseUuid(body.instanceId, 'instanceId');
    withDb(logger, 'move_card', () => {
      nk.sqlQuery('SELECT game.move_card($1, $2, $3)', [userId, instanceId, zone]);
    });
  } else if (body.cardId !== undefined) {
    const cardId = parseUuid(body.cardId, 'cardId');
    const qty = parseQty(body.qty);
    withDb(logger, 'move_stack', () => {
      nk.sqlQuery('SELECT game.move_stack($1, $2, $3, $4, $5)', [
        userId,
        seasonId,
        cardId,
        zone,
        qty,
      ]);
    });
  } else {
    throw rpcError(Codes.INVALID_ARGUMENT, 'give instanceId (Key card) or cardId and qty (Common)');
  }
  return JSON.stringify(loadInventory(nk, logger, userId, seasonId));
}

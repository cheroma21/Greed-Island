import { Codes } from '../core/errors';
import { isRpcError, toRpcError } from '../core/ledger';

/**
 * Runs database work and converts failures into RPC errors: ledger function errors
 * ('GI:<code>') become specific errors, anything else is logged and reported as a
 * generic INTERNAL error so database details never reach the client.
 */
export function withDb<T>(logger: nkruntime.Logger, what: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (isRpcError(err)) throw err;
    const mapped = toRpcError(err);
    if (mapped.code === Codes.INTERNAL) logger.error('%s failed: %v', what, err);
    throw mapped;
  }
}

/** The running season (live, or post_win after a winner). */
export function currentSeasonId(nk: nkruntime.Nakama, logger: nkruntime.Logger): string {
  return withDb(logger, 'current season', () => {
    const row = nk.sqlQuery('SELECT game.current_season_id()::text AS id')[0];
    return String(row?.id);
  });
}

import { SERVER_VERSION } from '../core/version';

export interface HealthcheckResponse {
  ok: boolean;
  version: string;
  db: 'ok' | 'error';
  time: string;
}

/**
 * Reports server version and whether the game schema is reachable.
 * Used by the local smoke test, CI, and uptime monitoring.
 */
export function rpcHealthcheck(
  _ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  let db: HealthcheckResponse['db'] = 'ok';
  try {
    nk.sqlQuery('SELECT count(*) AS seasons FROM game.seasons');
  } catch (err) {
    db = 'error';
    logger.error('healthcheck: game schema query failed: %v', err);
  }
  const response: HealthcheckResponse = {
    ok: db === 'ok',
    version: SERVER_VERSION,
    db,
    time: new Date().toISOString(),
  };
  return JSON.stringify(response);
}

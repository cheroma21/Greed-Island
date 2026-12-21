import { configFromContext } from '../core/config';
import { loadAccount, requireUserId } from './context';
import { isGhost } from './presence';

export interface AccountResponse {
  userId: string;
  phoneVerified: boolean;
  attestationRequired: boolean;
  attested: boolean;
  ghost: boolean;
}

/** What the client needs to route the player through onboarding. */
export function rpcAccountGet(
  ctx: nkruntime.Context,
  _logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireUserId(ctx);
  const account = loadAccount(nk, userId);
  const attestationRequired = configFromContext(ctx).attestMode === 'strict';
  const keys = nk.sqlQuery(
    'SELECT 1 FROM game.app_attest_keys WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1',
    [userId],
  );
  const response: AccountResponse = {
    userId,
    phoneVerified: account.phoneVerified,
    attestationRequired,
    attested: keys.length > 0,
    ghost: isGhost(nk, userId),
  };
  return JSON.stringify(response);
}

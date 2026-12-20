import { Codes, rpcError } from '../core/errors';

export function requireUserId(ctx: nkruntime.Context): string {
  if (!ctx.userId) throw rpcError(Codes.UNAUTHENTICATED, 'sign in required');
  return ctx.userId;
}

/** Inserts the game account row for a Nakama user if it doesn't exist yet. */
export function ensureAccount(nk: nkruntime.Nakama, userId: string, provider: string): void {
  nk.sqlExec(
    `INSERT INTO game.accounts (user_id, auth_provider) VALUES ($1, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, provider],
  );
}

export interface AccountRow {
  userId: string;
  phoneVerified: boolean;
}

export function loadAccount(nk: nkruntime.Nakama, userId: string): AccountRow {
  const rows = nk.sqlQuery(
    'SELECT phone_verified_at IS NOT NULL AS verified FROM game.accounts WHERE user_id = $1',
    [userId],
  );
  const row = rows[0];
  if (!row) throw rpcError(Codes.NOT_FOUND, 'account not found');
  return { userId, phoneVerified: row.verified === true };
}

/** Gameplay requires a verified phone (one account per person). */
export function requireVerifiedAccount(ctx: nkruntime.Context, nk: nkruntime.Nakama): string {
  const userId = requireUserId(ctx);
  if (!loadAccount(nk, userId).phoneVerified) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'phone verification required');
  }
  return userId;
}

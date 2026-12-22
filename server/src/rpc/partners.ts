// The Partner Portal's one call, and staff code checks for challenge submissions.
import type { Config } from '../core/config';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import {
  CODE_PERIOD_SECONDS,
  codeCounter,
  codeSecondsLeft,
  staffCode,
  staffCodeValid,
  type Hmac,
} from '../core/partners';
import { iso } from './admin';
import { requireUserId } from './context';
import { withDb } from './db';

function hmacFor(nk: nkruntime.Nakama, config: Config, wrapped: string): Hmac {
  const secret = nk.aes256Decrypt(wrapped, config.contentKey);
  return (input) => nk.hmacSha256Hash(input, secret);
}

/** Whether a typed code is this partner's, now. */
export function checkStaffCode(
  ctx: nkruntime.Context,
  nk: nkruntime.Nakama,
  wrappedSecret: string,
  typed: string,
): boolean {
  return staffCodeValid(hmacFor(nk, configFromContext(ctx), wrappedSecret), Date.now(), typed);
}

/**
 * What a signed-in partner sees: the current code, how full this slot is, and how many
 * players finished today. Nothing about players, cards or the challenge itself.
 */
export function rpcPartnerHome(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireUserId(ctx);
  const config = configFromContext(ctx);
  const view = withDb(logger, 'partner home', () => {
    const r = nk.sqlQuery(
      `SELECT p.name, p.kind, p.active, p.wrapped_secret, p.slot_capacity, p.slot_minutes,
              game.partner_slot_used(p) AS used,
              ${iso('(game.partner_slot_start(p) + make_interval(mins => p.slot_minutes))')} AS slot_ends,
              (SELECT count(*)::int FROM game.completions x JOIN game.challenges c ON c.id = x.challenge_id
               WHERE c.partner_id = p.id
                 AND x.completed_at >= date_trunc('day', now() AT TIME ZONE 'America/Chicago')
                                       AT TIME ZONE 'America/Chicago') AS today
       FROM game.partners p WHERE p.user_id = $1`,
      [userId],
    )[0];
    if (!r) throw rpcError(Codes.PERMISSION_DENIED, 'partners only');
    const now = Date.now();
    const active = r.active === true;
    return {
      name: String(r.name),
      kind: String(r.kind),
      active,
      code: active
        ? staffCode(hmacFor(nk, config, String(r.wrapped_secret)), codeCounter(now))
        : null,
      secondsLeft: codeSecondsLeft(now),
      periodSeconds: CODE_PERIOD_SECONDS,
      slot: {
        used: Number(r.used),
        capacity: r.slot_capacity === null ? null : Number(r.slot_capacity),
        endsAt: String(r.slot_ends),
      },
      completedToday: Number(r.today),
    };
  });
  return JSON.stringify(view);
}

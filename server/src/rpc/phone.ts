import { configFromContext, type Config } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import { isValidCodeFormat, maskPhone, normalizeUsPhone, VERIFICATION_RULES } from '../core/phone';
import { consoleVerifier, twilioVerifier, type SmsVerifier } from '../core/sms';
import { loadAccount, requireUserId } from './context';

function verifierFor(config: Config, logger: nkruntime.Logger, nk: nkruntime.Nakama): SmsVerifier {
  if (config.smsProvider === 'twilio' && config.twilio) {
    return twilioVerifier(
      config.twilio,
      (req) => {
        const res = nk.httpRequest(req.url, req.method, req.headers, req.body, 10000);
        return { code: res.code, body: res.body };
      },
      (s) => nk.base64Encode(s),
    );
  }
  return consoleVerifier((msg) => logger.info(msg));
}

function phoneHash(nk: nkruntime.Nakama, config: Config, e164: string): string {
  return nk.base16Encode(nk.hmacSha256Hash(e164, config.phoneHashKey));
}

function readPhone(body: Record<string, unknown>): string {
  const raw = body.phone;
  const e164 = typeof raw === 'string' ? normalizeUsPhone(raw) : null;
  if (!e164) throw rpcError(Codes.INVALID_ARGUMENT, 'enter a valid US phone number');
  return e164;
}

function assertPhoneAvailable(nk: nkruntime.Nakama, userId: string, hash: string): void {
  const taken = nk.sqlQuery(
    'SELECT 1 FROM game.accounts WHERE phone_hash = $1 AND user_id <> $2 LIMIT 1',
    [hash, userId],
  );
  if (taken.length > 0) {
    throw rpcError(Codes.ALREADY_EXISTS, 'this phone number is linked to another account');
  }
}

function countSince(
  nk: nkruntime.Nakama,
  column: 'user_id' | 'phone_hash',
  value: string,
  interval: string,
): number {
  const rows = nk.sqlQuery(
    `SELECT count(*)::int AS n FROM game.phone_verifications
     WHERE ${column} = $1 AND created_at > now() - $2::interval`,
    [value, interval],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Sends a one-time code to the player's phone. Payload: `{ "phone": "225-555-0123" }`. */
export function rpcPhoneStart(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireUserId(ctx);
  const config = configFromContext(ctx);
  if (loadAccount(nk, userId).phoneVerified) {
    throw rpcError(Codes.FAILED_PRECONDITION, 'phone already verified');
  }
  const e164 = readPhone(parseObjectPayload(payload));
  const hash = phoneHash(nk, config, e164);
  assertPhoneAvailable(nk, userId, hash);

  if (
    countSince(nk, 'user_id', userId, '1 hour') >= VERIFICATION_RULES.maxStartsPerUserPerHour ||
    countSince(nk, 'phone_hash', hash, '1 day') >= VERIFICATION_RULES.maxStartsPerPhonePerDay
  ) {
    throw rpcError(Codes.UNAVAILABLE, 'too many attempts, try again later');
  }

  try {
    verifierFor(config, logger, nk).start(e164);
  } catch (err) {
    logger.error('phone_start: sms provider failed: %v', err);
    throw rpcError(Codes.UNAVAILABLE, 'could not send a code right now');
  }

  nk.sqlExec(
    `INSERT INTO game.phone_verifications (user_id, phone_hash, expires_at)
     VALUES ($1, $2, now() + $3::interval)`,
    [userId, hash, `${VERIFICATION_RULES.ttlSeconds} seconds`],
  );
  return JSON.stringify({
    sentTo: maskPhone(e164),
    expiresInSeconds: VERIFICATION_RULES.ttlSeconds,
  });
}

/** Confirms the code. Payload: `{ "phone": "...", "code": "123456" }`. */
export function rpcPhoneConfirm(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireUserId(ctx);
  const config = configFromContext(ctx);
  const body = parseObjectPayload(payload);
  const e164 = readPhone(body);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!isValidCodeFormat(code))
    throw rpcError(Codes.INVALID_ARGUMENT, 'enter the code from the text');
  const hash = phoneHash(nk, config, e164);

  // Claim one attempt on the newest live verification for this phone, atomically.
  const claimed = nk.sqlQuery(
    `UPDATE game.phone_verifications SET attempts = attempts + 1
     WHERE id = (
       SELECT id FROM game.phone_verifications
       WHERE user_id = $1 AND phone_hash = $2 AND consumed_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1
     ) AND attempts < $3
     RETURNING id`,
    [userId, hash, VERIFICATION_RULES.maxAttempts],
  );
  const verificationId = claimed[0]?.id;
  if (typeof verificationId !== 'string') {
    throw rpcError(Codes.FAILED_PRECONDITION, 'no active code for this number, request a new one');
  }

  let ok: boolean;
  try {
    ok = verifierFor(config, logger, nk).check(e164, code);
  } catch (err) {
    logger.error('phone_confirm: sms provider failed: %v', err);
    throw rpcError(Codes.UNAVAILABLE, 'could not check the code right now');
  }
  if (!ok) throw rpcError(Codes.INVALID_ARGUMENT, 'that code is not right');

  assertPhoneAvailable(nk, userId, hash);
  try {
    nk.sqlExec(
      `UPDATE game.accounts SET phone_hash = $2, phone_verified_at = now() WHERE user_id = $1`,
      [userId, hash],
    );
  } catch (err) {
    // The unique index caught a race with another account confirming the same number.
    logger.warn('phone_confirm: phone hash conflict: %v', err);
    throw rpcError(Codes.ALREADY_EXISTS, 'this phone number is linked to another account');
  }
  nk.sqlExec('UPDATE game.phone_verifications SET consumed_at = now() WHERE id = $1', [
    verificationId,
  ]);
  return JSON.stringify({ phoneVerified: true });
}

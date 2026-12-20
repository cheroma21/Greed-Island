import { configFromContext } from '../core/config';
import { parseEnvelope, type Envelope } from '../core/envelope';
import { Codes, rpcError } from '../core/errors';
import { parseObjectPayload } from '../core/payload';
import { IntegrityError, verifyAssertion, verifyAttestation } from '../services/integrity';
import { requireUserId } from './context';

const CHALLENGE_TTL = '5 minutes';

/** Issues a one-time challenge for App Attest key attestation. */
export function rpcAttestChallenge(
  ctx: nkruntime.Context,
  _logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireUserId(ctx);
  const challenge = nk.base64UrlEncode(nk.secureRandomBytes(32), false);
  nk.sqlExec(
    `INSERT INTO game.attest_challenges (challenge, user_id, expires_at)
     VALUES ($1, $2, now() + $3::interval)`,
    [challenge, userId, CHALLENGE_TTL],
  );
  return JSON.stringify({ challenge });
}

/**
 * Registers an App Attest key. Payload: `{ keyId, attestation, challenge }`, where the
 * app called `attestKey(keyId, clientDataHash: SHA256(challenge))`.
 */
export function rpcAttestRegister(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const userId = requireUserId(ctx);
  const config = configFromContext(ctx);
  const body = parseObjectPayload(payload);
  const { keyId, attestation, challenge } = body;
  if (
    typeof keyId !== 'string' ||
    typeof attestation !== 'string' ||
    typeof challenge !== 'string'
  ) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'keyId, attestation and challenge are required');
  }
  if (config.attestMode === 'off') {
    throw rpcError(Codes.FAILED_PRECONDITION, 'app attestation is disabled on this server');
  }

  const consumed = nk.sqlQuery(
    `UPDATE game.attest_challenges SET used_at = now()
     WHERE challenge = $1 AND user_id = $2 AND used_at IS NULL AND expires_at > now()
     RETURNING challenge`,
    [challenge, userId],
  );
  if (consumed.length === 0)
    throw rpcError(Codes.FAILED_PRECONDITION, 'challenge expired, try again');

  let result;
  try {
    result = verifyAttestation(nk, config, { keyId, attestation, challenge });
  } catch (err) {
    if (err instanceof IntegrityError && err.status === 400) {
      logger.warn('attest_register: attestation rejected: %s', err.message);
      throw rpcError(Codes.PERMISSION_DENIED, 'this device could not be verified');
    }
    logger.error('attest_register: integrity service error: %v', err);
    throw rpcError(Codes.UNAVAILABLE, 'device verification is unavailable right now');
  }

  nk.sqlExec(
    `INSERT INTO game.app_attest_keys (key_id, user_id, public_key_pem, environment, receipt)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (key_id) DO NOTHING`,
    [keyId, userId, result.publicKeyPem, result.environment, result.receipt],
  );
  const owner = nk.sqlQuery('SELECT user_id FROM game.app_attest_keys WHERE key_id = $1', [keyId]);
  if (owner[0]?.user_id !== userId) {
    throw rpcError(Codes.ALREADY_EXISTS, 'this device key belongs to another account');
  }
  return JSON.stringify({ attested: true });
}

/**
 * Parses an attested request envelope and, in strict mode, verifies its App Attest
 * assertion and advances the key's counter (rejecting replays). Returns the body.
 */
export function readAttestedRequest(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  userId: string,
  payload: string,
): Envelope {
  const config = configFromContext(ctx);
  const envelope = parseEnvelope(payload, Date.now());
  if (config.attestMode === 'off') return envelope;

  if (!envelope.keyId || !envelope.assertion) {
    throw rpcError(Codes.PERMISSION_DENIED, 'this request must be signed by the app');
  }
  const rows = nk.sqlQuery(
    `SELECT public_key_pem, sign_count FROM game.app_attest_keys
     WHERE key_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [envelope.keyId, userId],
  );
  const key = rows[0];
  if (!key) throw rpcError(Codes.PERMISSION_DENIED, 'unknown device key, re-verify this device');

  const storedCount = Number(key.sign_count);
  let signCount: number;
  try {
    signCount = verifyAssertion(nk, config, {
      publicKeyPem: String(key.public_key_pem),
      signCount: storedCount,
      assertion: envelope.assertion,
      clientData: nk.base64Encode(envelope.bodyText),
    }).signCount;
  } catch (err) {
    if (err instanceof IntegrityError && err.status === 400) {
      logger.warn('assertion rejected for user %s: %s', userId, err.message);
      throw rpcError(Codes.PERMISSION_DENIED, 'request signature is invalid');
    }
    logger.error('assertion check failed: %v', err);
    throw rpcError(Codes.UNAVAILABLE, 'request verification is unavailable right now');
  }

  // Compare-and-set: a concurrent or replayed request with the same counter loses.
  const advanced = nk.sqlExec(
    `UPDATE game.app_attest_keys SET sign_count = $3, last_used_at = now()
     WHERE key_id = $1 AND user_id = $2 AND sign_count < $3`,
    [envelope.keyId, userId, signCount],
  );
  if (advanced.rowsAffected !== 1) {
    throw rpcError(Codes.PERMISSION_DENIED, 'request was replayed');
  }
  return envelope;
}

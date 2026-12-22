import { Codes, rpcError } from './errors';

export type Environment = 'dev' | 'beta' | 'prod';
export type SmsProviderKind = 'console' | 'twilio';
export type AttestMode = 'off' | 'strict';

export interface TwilioConfig {
  accountSid: string;
  authToken: string;
  verifyServiceSid: string;
}

export interface Config {
  environment: Environment;
  /** Device-ID login, for the Simulator and tests. Never allowed in prod. */
  allowDevAuth: boolean;
  /** HMAC key for hashing phone numbers. Phone numbers are never stored in plain text. */
  phoneHashKey: string;
  smsProvider: SmsProviderKind;
  twilio?: TwilioConfig;
  /** `off` skips App Attest (Simulator/dev). `strict` requires a valid assertion. */
  attestMode: AttestMode;
  integrityUrl?: string;
  integrityToken?: string;
  /** services/npc. Without it, AI characters answer that they are unavailable. */
  npcUrl?: string;
  npcToken?: string;
  /** 32-character key that wraps challenge bundle keys at rest. */
  contentKey: string;
}

const DEV_PHONE_HASH_KEY = 'dev-only-phone-hash-key';
const DEV_CONTENT_KEY = 'dev-only-content-key-not-secret!';

function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: T[],
  fallback: T,
): T {
  if (value === undefined || value === '') return fallback;
  if ((allowed as string[]).includes(value)) return value as T;
  throw new Error(`config: ${name} must be one of ${allowed.join(', ')} (got "${value}")`);
}

function required(env: Record<string, string>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`config: ${name} is required`);
  return value;
}

/**
 * Builds the server config from Nakama's runtime env (`runtime.env` in the Nakama
 * config). Throws a plain Error describing the first problem; call it from InitModule
 * so a misconfigured server refuses to start.
 */
export function parseConfig(env: Record<string, string>): Config {
  const environment = oneOf('GI_ENV', env.GI_ENV, ['dev', 'beta', 'prod'], 'dev');
  const allowDevAuth = env.ALLOW_DEV_AUTH === 'true';
  const smsProvider = oneOf('SMS_PROVIDER', env.SMS_PROVIDER, ['console', 'twilio'], 'console');
  const attestMode = oneOf('ATTEST_MODE', env.ATTEST_MODE, ['off', 'strict'], 'off');

  let phoneHashKey = env.PHONE_HASH_KEY ?? '';
  if (!phoneHashKey) {
    if (environment !== 'dev') throw new Error('config: PHONE_HASH_KEY is required outside dev');
    phoneHashKey = DEV_PHONE_HASH_KEY;
  }

  let contentKey = env.CONTENT_KEY ?? '';
  if (!contentKey) {
    if (environment !== 'dev') throw new Error('config: CONTENT_KEY is required outside dev');
    contentKey = DEV_CONTENT_KEY;
  }
  if (contentKey.length !== 32) throw new Error('config: CONTENT_KEY must be 32 characters');

  const config: Config = {
    environment,
    allowDevAuth,
    phoneHashKey,
    smsProvider,
    attestMode,
    contentKey,
  };

  if (smsProvider === 'twilio') {
    config.twilio = {
      accountSid: required(env, 'TWILIO_ACCOUNT_SID'),
      authToken: required(env, 'TWILIO_AUTH_TOKEN'),
      verifyServiceSid: required(env, 'TWILIO_VERIFY_SERVICE_SID'),
    };
  }
  if (attestMode === 'strict') {
    config.integrityUrl = required(env, 'INTEGRITY_URL').replace(/\/+$/, '');
    config.integrityToken = required(env, 'INTEGRITY_TOKEN');
  }

  if (env.NPC_URL) {
    config.npcUrl = env.NPC_URL.replace(/\/+$/, '');
    config.npcToken = required(env, 'NPC_TOKEN');
  }

  if (environment === 'prod') {
    if (allowDevAuth) throw new Error('config: ALLOW_DEV_AUTH must be false in prod');
    if (smsProvider === 'console')
      throw new Error('config: SMS_PROVIDER=console is not allowed in prod');
    if (attestMode === 'off') throw new Error('config: ATTEST_MODE=off is not allowed in prod');
    if (phoneHashKey === DEV_PHONE_HASH_KEY) throw new Error('config: set a real PHONE_HASH_KEY');
    if (contentKey === DEV_CONTENT_KEY) throw new Error('config: set a real CONTENT_KEY');
  }
  return config;
}

/** Reads config inside a request. InitModule already validated it, so failures are internal. */
export function configFromContext(ctx: nkruntime.Context): Config {
  try {
    return parseConfig(ctx.env);
  } catch (err) {
    throw rpcError(Codes.INTERNAL, String(err));
  }
}

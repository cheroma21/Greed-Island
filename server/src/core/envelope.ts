import { Codes, rpcError } from './errors';
import { parseObjectPayload } from './payload';

/**
 * Sensitive RPCs wrap their request so App Attest can sign it:
 *
 *   { "body": "<JSON string>", "keyId": "<base64>", "assertion": "<base64>" }
 *
 * The assertion signs the exact `body` string (Apple's "client data"). The body itself
 * must carry `ts` (client time, ms) and a random `nonce`, which bound replay windows
 * on top of the App Attest counter.
 */
export interface Envelope {
  bodyText: string;
  body: Record<string, unknown>;
  keyId?: string;
  assertion?: string;
}

export const ENVELOPE_MAX_SKEW_MS = 5 * 60 * 1000;

export function parseEnvelope(payload: string, nowMs: number): Envelope {
  const outer = parseObjectPayload(payload);
  if (typeof outer.body !== 'string') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'request must be wrapped: body is missing');
  }
  const body = parseObjectPayload(outer.body);
  const ts = body.ts;
  if (typeof ts !== 'number' || !Number.isFinite(ts)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'body.ts must be a number (ms since epoch)');
  }
  if (Math.abs(nowMs - ts) > ENVELOPE_MAX_SKEW_MS) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'request timestamp is too far from server time');
  }
  if (typeof body.nonce !== 'string' || body.nonce.length < 8 || body.nonce.length > 128) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'body.nonce must be a random string');
  }
  const envelope: Envelope = { bodyText: outer.body, body };
  if (typeof outer.keyId === 'string' && outer.keyId) envelope.keyId = outer.keyId;
  if (typeof outer.assertion === 'string' && outer.assertion) envelope.assertion = outer.assertion;
  return envelope;
}

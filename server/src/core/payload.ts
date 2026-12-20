import { Codes, rpcError } from './errors';

/**
 * Parses an RPC payload as a JSON object. An empty payload is treated as `{}`.
 * Throws an INVALID_ARGUMENT error for anything that isn't a JSON object.
 */
export function parseObjectPayload(payload: string): Record<string, unknown> {
  if (payload.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw rpcError(Codes.INVALID_ARGUMENT, 'payload must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'payload must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

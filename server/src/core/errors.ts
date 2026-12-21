// gRPC status codes, which Nakama maps to HTTP statuses for RPC callers.
export const Codes = {
  INVALID_ARGUMENT: 3,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
} as const;

export type Code = (typeof Codes)[keyof typeof Codes];

/** Builds the error object Nakama expects a runtime function to throw. */
export function rpcError(code: Code, message: string): nkruntime.Error {
  return { code, message };
}

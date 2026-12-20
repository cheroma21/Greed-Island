import type { Config } from '../core/config';

// Client for services/integrity, which does the X.509 and ECDSA work that the Nakama
// JS runtime can't. Only called when ATTEST_MODE=strict.

export interface AttestationResult {
  publicKeyPem: string;
  environment: 'development' | 'production';
  receipt: string;
}

export interface AssertionResult {
  signCount: number;
}

export class IntegrityError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function post<T>(nk: nkruntime.Nakama, config: Config, path: string, body: unknown): T {
  if (!config.integrityUrl || !config.integrityToken) {
    throw new IntegrityError('integrity service is not configured', 0);
  }
  const res = nk.httpRequest(
    config.integrityUrl + path,
    'post',
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.integrityToken },
    JSON.stringify(body),
    5000,
  );
  if (res.code !== 200) {
    let message = `integrity service returned HTTP ${res.code}`;
    try {
      const parsed = JSON.parse(res.body) as { error?: string };
      if (parsed.error) message = parsed.error;
    } catch {
      // keep the generic message
    }
    throw new IntegrityError(message, res.code);
  }
  return JSON.parse(res.body) as T;
}

export function verifyAttestation(
  nk: nkruntime.Nakama,
  config: Config,
  req: { keyId: string; attestation: string; challenge: string },
): AttestationResult {
  return post<AttestationResult>(nk, config, '/v1/attestation/verify', req);
}

export function verifyAssertion(
  nk: nkruntime.Nakama,
  config: Config,
  req: { publicKeyPem: string; signCount: number; assertion: string; clientData: string },
): AssertionResult {
  return post<AssertionResult>(nk, config, '/v1/assertion/verify', req);
}

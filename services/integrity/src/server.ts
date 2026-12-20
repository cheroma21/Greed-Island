import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  verifyAssertion,
  verifyAttestation,
  VerificationError,
  type AppIdentity,
} from './appattest';

export interface ServiceConfig {
  token: string;
  /** Null until Apple team ID, bundle ID and root CA are configured. */
  identity: AppIdentity | null;
}

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? '';
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function str(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value === '') throw new HttpError(400, `${key} is required`);
  return value;
}

function requireIdentity(config: ServiceConfig): AppIdentity {
  if (!config.identity) throw new HttpError(503, 'App Attest is not configured on this service');
  return config.identity;
}

async function route(req: IncomingMessage, config: ServiceConfig): Promise<[number, unknown]> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    return [200, { ok: true, configured: config.identity !== null }];
  }
  if (req.method !== 'POST') throw new HttpError(404, 'not found');
  if (!authorized(req, config.token)) throw new HttpError(401, 'unauthorized');

  if (url.pathname === '/v1/attestation/verify') {
    const body = await readJson(req);
    const identity = requireIdentity(config);
    const input = {
      keyId: str(body, 'keyId'),
      attestation: str(body, 'attestation'),
      challenge: str(body, 'challenge'),
    };
    return [200, verifyAttestation(input, identity)];
  }
  if (url.pathname === '/v1/assertion/verify') {
    const body = await readJson(req);
    const identity = requireIdentity(config);
    const signCount = body.signCount;
    if (typeof signCount !== 'number' || !Number.isInteger(signCount) || signCount < 0) {
      throw new HttpError(400, 'signCount must be a non-negative integer');
    }
    const input = {
      publicKeyPem: str(body, 'publicKeyPem'),
      signCount,
      assertion: str(body, 'assertion'),
      clientData: str(body, 'clientData'),
    };
    return [200, verifyAssertion(input, identity)];
  }
  throw new HttpError(404, 'not found');
}

export function createIntegrityServer(config: ServiceConfig, log = console): Server {
  return createServer((req, res) => {
    route(req, config).then(
      ([status, body]) => send(res, status, body),
      (err: unknown) => {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        if (err instanceof VerificationError) return send(res, 400, { error: err.message });
        log.error('integrity: unexpected error', err);
        send(res, 500, { error: 'internal error' });
      },
    );
  });
}

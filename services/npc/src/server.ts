import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { talk, type TalkRequest, type Writer } from './reply';

export interface ServiceConfig {
  token: string;
  write: Writer;
  /** Shown by /healthz: 'claude' or 'stand-in'. */
  backend: string;
}

const MAX_BODY_BYTES = 256 * 1024;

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

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v === '') throw new HttpError(400, `${name} is required`);
  return v;
}

function strings(v: unknown, name: string): string[] {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
    throw new HttpError(400, `${name} must be a list of text`);
  }
  return v as string[];
}

export function parseTalk(body: Record<string, unknown>): TalkRequest {
  const { npc, gift, history } = body;
  if (!isObject(npc)) throw new HttpError(400, 'npc is required');
  if (gift !== null && !isObject(gift)) throw new HttpError(400, 'gift must be an object or null');
  if (!Array.isArray(history)) throw new HttpError(400, 'history must be a list');
  return {
    model: body.model === null ? null : str(body.model, 'model'),
    npc: {
      name: str(npc.name, 'npc.name'),
      persona: str(npc.persona, 'npc.persona'),
      hints: strings(npc.hints, 'npc.hints'),
    },
    gift: gift && { what: str(gift.what, 'gift.what'), when: str(gift.when, 'gift.when') },
    history: history.map((h: unknown) => {
      if (!isObject(h)) throw new HttpError(400, 'history must hold objects');
      return { said: str(h.said, 'history.said'), reply: str(h.reply, 'history.reply') };
    }),
    message: str(body.message, 'message'),
    forbidden: strings(body.forbidden, 'forbidden'),
  };
}

async function route(req: IncomingMessage, config: ServiceConfig): Promise<[number, unknown]> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    return [200, { ok: true, backend: config.backend }];
  }
  if (req.method !== 'POST' || url.pathname !== '/v1/reply') throw new HttpError(404, 'not found');
  if (!authorized(req, config.token)) throw new HttpError(401, 'unauthorized');
  return [200, await talk(parseTalk(await readJson(req)), config.write)];
}

export function createNpcServer(config: ServiceConfig, log = console): Server {
  return createServer((req, res) => {
    route(req, config).then(
      ([status, body]) => send(res, status, body),
      (err: unknown) => {
        if (err instanceof HttpError) return send(res, err.status, { error: err.message });
        log.error('npc: reply failed', err);
        send(res, 502, { error: 'no reply' });
      },
    );
  });
}

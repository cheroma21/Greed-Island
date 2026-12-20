import { describe, expect, it } from 'vitest';
import { parseEnvelope } from '../src/core/envelope';
import { Codes } from '../src/core/errors';

const now = 1_800_000_000_000;
const wrap = (body: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ body: JSON.stringify(body), ...extra });

describe('parseEnvelope', () => {
  it('returns the exact body text, parsed body and signature fields', () => {
    const payload = wrap({ ts: now, nonce: 'abcdefgh', x: 1 }, { keyId: 'k', assertion: 'a' });
    const env = parseEnvelope(payload, now);
    expect(env.body).toEqual({ ts: now, nonce: 'abcdefgh', x: 1 });
    expect(env.bodyText).toBe(JSON.stringify({ ts: now, nonce: 'abcdefgh', x: 1 }));
    expect(env).toMatchObject({ keyId: 'k', assertion: 'a' });
  });

  it.each([
    ['missing body', JSON.stringify({ ts: now })],
    ['body not a string', JSON.stringify({ body: { ts: now } })],
    ['no ts', wrap({ nonce: 'abcdefgh' })],
    ['stale ts', wrap({ ts: now - 6 * 60 * 1000, nonce: 'abcdefgh' })],
    ['short nonce', wrap({ ts: now, nonce: 'abc' })],
  ])('rejects %s', (_name, payload) => {
    expect(() => parseEnvelope(payload, now)).toThrow(
      expect.objectContaining({ code: Codes.INVALID_ARGUMENT }),
    );
  });
});

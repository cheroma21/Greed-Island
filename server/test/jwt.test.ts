import { describe, expect, it } from 'vitest';
import { base64UrlToBinary, sessionUserId } from '../src/core/jwt';

const b64url = (s: string) => Buffer.from(s).toString('base64url');

describe('sessionUserId', () => {
  it('reads the uid claim from a Nakama session token', () => {
    const token = `${b64url('{"alg":"HS256"}')}.${b64url('{"uid":"0f3c-user","usn":"Zoë"}')}.sig`;
    expect(sessionUserId(token)).toBe('0f3c-user');
  });

  it('rejects tokens without a uid', () => {
    expect(() => sessionUserId('a.b')).toThrow(/not a JWT/);
    expect(() => sessionUserId(`x.${b64url('{"usn":"a"}')}.y`)).toThrow(/no uid/);
  });

  it('decodes base64url with and without padding', () => {
    expect(base64UrlToBinary(b64url('hello!?'))).toBe('hello!?');
    expect(base64UrlToBinary('aGk=')).toBe('hi');
    expect(() => base64UrlToBinary('***')).toThrow();
  });
});

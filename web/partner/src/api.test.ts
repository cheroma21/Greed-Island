import { describe, expect, it } from 'vitest';
import { PartnerApi, SignedOutError, slotText, spaced, type Tokens } from './api';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

function setup(responses: (Response | Error)[], start: Tokens | null) {
  let tokens = start;
  const urls: string[] = [];
  const api = new PartnerApi({ get: () => tokens, set: (t) => (tokens = t) }, (async (
    url: string,
  ) => {
    urls.push(url);
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch);
  return { api, urls, tokens: () => tokens };
}
const OLD = { token: 'a', refreshToken: 'r' };

describe('PartnerApi', () => {
  it('refreshes an expired session and carries on', async () => {
    const s = setup(
      [reply(401, {}), reply(200, { token: 'b', refresh_token: 'r2' }), reply(200, { name: 'X' })],
      OLD,
    );
    expect((await s.api.home()).name).toBe('X');
    expect(s.urls[1]).toBe('/v2/account/session/refresh');
    expect(s.tokens()).toEqual({ token: 'b', refreshToken: 'r2' });
  });

  it('signs out when the login was removed, but not when the network drops', async () => {
    const gone = setup([reply(401, {}), reply(401, {})], OLD);
    await expect(gone.api.home()).rejects.toBeInstanceOf(SignedOutError);
    expect(gone.tokens()).toBeNull();

    const offline = setup([reply(401, {}), new TypeError('network')], OLD);
    await expect(offline.api.home()).rejects.toBeInstanceOf(TypeError);
    expect(offline.tokens()).toEqual(OLD);
  });
});

it('formats the code and the slot', () => {
  expect(spaced('004213')).toBe('004 213');
  const endsAt = '2027-01-01T18:00:00Z';
  expect(slotText({ used: 3, capacity: 5, endsAt })).toMatch(/^2 of 5 places left/);
  expect(slotText({ used: 6, capacity: 5, endsAt })).toMatch(/^Full until/);
  expect(slotText({ used: 6, capacity: null, endsAt })).toMatch(/^6 /);
});

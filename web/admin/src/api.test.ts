import { describe, expect, it } from 'vitest';
import { AdminApi, ApiError, nextStatuses, type TokenStore } from './api';

function memoryStore(initial: string | null = null): TokenStore {
  let token = initial;
  return { get: () => token, set: (t) => (token = t) };
}

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(responses: Response[], calls: Call[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  }) as typeof fetch;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('AdminApi', () => {
  it('signs in with email and stores the session token', async () => {
    const calls: Call[] = [];
    const store = memoryStore();
    const api = new AdminApi(store, stubFetch([json(200, { token: 'tok' })], calls));
    await api.login('gm@example.com', 'pw');
    expect(store.get()).toBe('tok');
    expect(calls[0]?.url).toBe('/v2/account/authenticate/email?create=false');
    expect(new Headers(calls[0]?.init.headers).get('Authorization')).toMatch(/^Basic /);
  });

  it('calls RPCs with the bearer token and unwrap', async () => {
    const calls: Call[] = [];
    const api = new AdminApi(
      memoryStore('tok'),
      stubFetch([json(200, { seasons: [{ id: 's1' }] })], calls),
    );
    expect(await api.seasons()).toEqual([{ id: 's1' }]);
    expect(calls[0]?.url).toBe('/v2/rpc/admin_season_list?unwrap');
    expect(new Headers(calls[0]?.init.headers).get('Authorization')).toBe('Bearer tok');
  });

  it('surfaces server messages and drops the token on 401', async () => {
    const store = memoryStore('tok');
    const api = new AdminApi(
      store,
      stubFetch(
        [json(400, { message: 'no copies of this card are available' }), json(401, {})],
        [],
      ),
    );
    await expect(api.grant('u', 'c')).rejects.toEqual(
      new ApiError(400, 'no copies of this card are available'),
    );
    expect(store.get()).toBe('tok');
    await expect(api.me()).rejects.toBeInstanceOf(ApiError);
    expect(store.get()).toBeNull();
  });

  it('refuses RPCs when signed out', async () => {
    const api = new AdminApi(memoryStore(), stubFetch([], []));
    await expect(api.me()).rejects.toMatchObject({ status: 401 });
  });
});

describe('nextStatuses', () => {
  it('only moves forward', () => {
    expect(nextStatuses('draft')).toEqual(['live', 'archived']);
    expect(nextStatuses('post_win')).toEqual(['archived']);
    expect(nextStatuses('archived')).toEqual([]);
  });
});

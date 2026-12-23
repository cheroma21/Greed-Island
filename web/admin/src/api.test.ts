import { describe, expect, it } from 'vitest';
import {
  AdminApi,
  ApiError,
  MOCK_MARKER,
  editableChallenge,
  editableFields,
  nextStatuses,
  parseAnswers,
  sealBundle,
  type TokenStore,
} from './api';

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
    expect(nextStatuses('live')).toEqual(['archived']);
    expect(nextStatuses('post_win')).toEqual(['archived']);
    expect(nextStatuses('archived')).toEqual([]);
  });
});

describe('world content', () => {
  it('routes areas through one RPC with their kind', async () => {
    const calls: Call[] = [];
    const api = new AdminApi(
      memoryStore('tok'),
      stubFetch(
        [
          json(200, { habitats: [], exclusions: [{ id: 'x', seasonId: 's', name: 'Zone' }] }),
          json(200, { area: {} }),
        ],
        calls,
      ),
    );
    expect(await api.content('exclusion', 's')).toEqual([{ id: 'x', seasonId: 's', name: 'Zone' }]);
    await api.saveContent('exclusion', { name: 'Zone' });
    expect(calls[1]?.url).toContain('/v2/rpc/admin_area_upsert');
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ name: 'Zone', kind: 'exclusion' });
  });

  it('keeps only the fields an upsert accepts', () => {
    expect(
      editableFields({
        id: 'l',
        seasonId: 's',
        name: 'Lair',
        monsterId: 'm',
        monsterName: 'Shown only',
        rewardCardName: null,
      }),
    ).toEqual({ id: 'l', name: 'Lair', monsterId: 'm' });
  });
});

describe('challenge helpers', () => {
  it('seals a bundle so AES-GCM with the returned key opens it', async () => {
    const html = new TextEncoder().encode('<p>Test bundle</p>');
    const sealed = await sealBundle(html);
    const bytes = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    expect(bytes(sealed.key)).toHaveLength(32);
    expect(bytes(sealed.nonce)).toHaveLength(12);
    const key = await crypto.subtle.importKey('raw', bytes(sealed.key), 'AES-GCM', false, [
      'decrypt',
    ]);
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes(sealed.nonce) },
      key,
      bytes(sealed.ciphertext),
    );
    expect(new TextDecoder().decode(opened)).toBe('<p>Test bundle</p>');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', html));
    expect(sealed.sha256).toBe([...digest].map((b) => b.toString(16).padStart(2, '0')).join(''));
  });

  it('refuses development mock builds', async () => {
    const html = new TextEncoder().encode(`<script>log('${MOCK_MARKER} ready')</script>`);
    await expect(sealBundle(html)).rejects.toThrow(/--mock/);
  });

  it('edits challenges without answers and parses the answers box', () => {
    const c = {
      id: 'c1',
      seasonId: 's1',
      cardId: 'k1',
      cardNumber: 60,
      cardName: 'Test Card',
      cardTier: 'rare',
      title: 'Test Challenge',
      delivery: 'web',
      bundleId: 'b1',
      bundleName: 'Test Bundle',
      nativeModule: null,
      grader: { kind: 'answer', answers: 2, minSeconds: 5 },
      steps: [],
      status: 'live',
      completions: 3,
    } as const;
    expect(editableChallenge({ ...c, steps: [] })).toEqual({
      cardId: 'k1',
      title: 'Test Challenge',
      delivery: 'web',
      bundleId: 'b1',
      nativeModule: null,
      grader: { kind: 'answer', minSeconds: 5 },
      steps: [],
      status: 'live',
    });
    expect(parseAnswers(' one \n\n two\n')).toEqual(['one', 'two']);
  });
});

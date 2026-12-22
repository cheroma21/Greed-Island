// Client for the Partner Portal's one RPC. The code is computed on the server; this page
// never holds the secret behind it.

const SERVER_KEY = import.meta.env.VITE_NAKAMA_SERVER_KEY ?? 'defaultkey';
const STORE_KEY = 'partner-session';

export interface PartnerHome {
  name: string;
  kind: 'nonprofit' | 'retail';
  active: boolean;
  /** Six digits, or null while the partner is paused. */
  code: string | null;
  secondsLeft: number;
  periodSeconds: number;
  slot: { used: number; capacity: number | null; endsAt: string };
  completedToday: number;
}

export interface Tokens {
  token: string;
  refreshToken: string;
}

export interface TokenStore {
  get(): Tokens | null;
  set(tokens: Tokens | null): void;
}

/** Kept across restarts: a counter tablet should stay signed in. */
export function deviceTokenStore(): TokenStore {
  return {
    get: () => {
      try {
        return JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') as Tokens | null;
      } catch {
        return null;
      }
    },
    set: (t) =>
      t ? localStorage.setItem(STORE_KEY, JSON.stringify(t)) : localStorage.removeItem(STORE_KEY),
  };
}

/** The login is gone or was replaced: sign in again. */
export class SignedOutError extends Error {}

async function errorText(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string };
    if (body.message) return body.message;
  } catch {
    // Not JSON: use the generic message.
  }
  return `request failed (${res.status})`;
}

export class PartnerApi {
  constructor(
    private readonly tokens: TokenStore,
    private readonly fetcher: typeof fetch = (...args) => fetch(...args),
  ) {}

  get signedIn(): boolean {
    return this.tokens.get() !== null;
  }

  signOut(): void {
    this.tokens.set(null);
  }

  signIn(email: string, password: string): Promise<void> {
    return this.authenticate('/v2/account/authenticate/email?create=false', { email, password });
  }

  async home(): Promise<PartnerHome> {
    let res = await this.call();
    if (res.status === 401) {
      await this.refresh();
      res = await this.call();
    }
    if (res.status === 401 || res.status === 403) {
      this.signOut();
      throw new SignedOutError('please sign in again');
    }
    if (!res.ok) throw new Error(await errorText(res));
    return (await res.json()) as PartnerHome;
  }

  private call(): Promise<Response> {
    return this.fetcher('/v2/rpc/partner_home?unwrap', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.tokens.get()?.token ?? ''}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
  }

  private async refresh(): Promise<void> {
    const refreshToken = this.tokens.get()?.refreshToken;
    try {
      if (!refreshToken) throw new SignedOutError('please sign in again');
      await this.authenticate('/v2/account/session/refresh', { token: refreshToken });
    } catch (e) {
      // A network failure keeps the session; a refusal ends it.
      if (e instanceof TypeError) throw e;
      this.signOut();
      throw new SignedOutError('please sign in again');
    }
  }

  private async authenticate(path: string, body: object): Promise<void> {
    const res = await this.fetcher(path, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${SERVER_KEY}:`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await errorText(res));
    const s = (await res.json()) as { token: string; refresh_token: string };
    this.tokens.set({ token: s.token, refreshToken: s.refresh_token });
  }
}

/** "482913" → "482 913", easier to read across a counter. */
export function spaced(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function slotText(slot: PartnerHome['slot'], locale?: string): string {
  const until = new Date(slot.endsAt).toLocaleTimeString(locale, {
    hour: 'numeric',
    minute: '2-digit',
  });
  if (slot.capacity === null) return `${slot.used} playing or finished since the last reset`;
  const left = Math.max(0, slot.capacity - slot.used);
  return left === 0
    ? `Full until ${until}`
    : `${left} of ${slot.capacity} places left until ${until}`;
}

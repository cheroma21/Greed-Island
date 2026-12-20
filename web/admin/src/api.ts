// Thin client for the Nakama admin RPCs. The server decides everything; this only
// sends requests and shows results.

const SERVER_KEY = import.meta.env.VITE_NAKAMA_SERVER_KEY ?? 'defaultkey';
const TOKEN_KEY = 'gi-admin-token';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Season {
  id: string;
  name: string;
  status: 'draft' | 'live' | 'post_win' | 'archived';
  startedAt: string | null;
  createdAt: string;
  cards: number;
  players: number;
}

export interface Supply {
  issued: number;
  burned: number;
  topups: number;
  available: number;
}

export interface Card {
  id: string;
  seasonId: string;
  number: number | null;
  tier: string;
  kind: string;
  name: string;
  artRef: string | null;
  battleEffect: Record<string, unknown>;
  cap: number | null;
  deckSlotCost: number;
  supply: Supply | null;
}

export interface CardInput {
  id?: string;
  seasonId?: string;
  kind: string;
  number?: number | null;
  name: string;
  cap?: number | null;
  deckSlotCost: number;
  artRef?: string | null;
  battleEffect?: Record<string, unknown>;
}

export interface Player {
  userId: string;
  username: string;
  phoneVerified: boolean;
}

export interface Inventory {
  seasonId: string;
  currency: number;
  deck: { slots: number; used: number; frozen: boolean };
  keyCards: {
    instanceId: string;
    cardId: string;
    number: number;
    tier: string;
    name: string;
    zone: string;
    tradeLockedUntil: string | null;
  }[];
  commons: { cardId: string; kind: string; name: string; zone: string; qty: number }[];
}

export interface LedgerEntry {
  id: number;
  ts: string;
  op: string;
  cardId: string;
  cardNumber: number | null;
  cardName: string | null;
  instanceId: string | null;
  qty: number;
  fromUser: string | null;
  toUser: string | null;
  via: string | null;
  refType: string | null;
  refId: string | null;
  actor: string | null;
}

export interface TopupResult {
  seasonId: string;
  alreadyRan: boolean;
  cardsToppedUp: number;
}

export interface Settings {
  levelCap: number;
  deckSlotsBase: number;
  deckSlotsEvery: number;
  spawnsPerCellMin: number;
  spawnsPerCellMax: number;
  spawnBucketMinutes: number;
  spawnVisibleMeters: number;
  engageMeters: number;
  locationMaxAgeSeconds: number;
  battleIdleMinutes: number;
}

export interface SettingsResult {
  overrides: Partial<Settings>;
  effective: Settings;
}

/** World content rows: the server's shape, edited as JSON. */
export interface ContentRow {
  id: string;
  seasonId: string;
  name: string;
  [field: string]: unknown;
}

export type ContentKind = 'loot' | 'monster' | 'habitat' | 'exclusion' | 'lair';

type Fetch = typeof fetch;

export interface TokenStore {
  get(): string | null;
  set(token: string | null): void;
}

export function sessionTokenStore(): TokenStore {
  return {
    get: () => sessionStorage.getItem(TOKEN_KEY),
    set: (t) => (t ? sessionStorage.setItem(TOKEN_KEY, t) : sessionStorage.removeItem(TOKEN_KEY)),
  };
}

async function readError(res: Response): Promise<ApiError> {
  let message = `request failed (${res.status})`;
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    message = body.message ?? body.error ?? message;
  } catch {
    // Not JSON: keep the generic message.
  }
  return new ApiError(res.status, message);
}

export class AdminApi {
  constructor(
    private readonly tokens: TokenStore,
    private readonly fetcher: Fetch = (...args) => fetch(...args),
    private readonly baseUrl = '',
  ) {}

  get signedIn(): boolean {
    return this.tokens.get() !== null;
  }

  async login(email: string, password: string): Promise<void> {
    const res = await this.fetcher(`${this.baseUrl}/v2/account/authenticate/email?create=false`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${btoa(`${SERVER_KEY}:`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) throw await readError(res);
    const body = (await res.json()) as { token: string };
    this.tokens.set(body.token);
  }

  logout(): void {
    this.tokens.set(null);
  }

  async rpc<T>(id: string, payload: object = {}): Promise<T> {
    const token = this.tokens.get();
    if (!token) throw new ApiError(401, 'sign in required');
    const res = await this.fetcher(`${this.baseUrl}/v2/rpc/${id}?unwrap`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 401) this.tokens.set(null);
    if (!res.ok) throw await readError(res);
    return (await res.json()) as T;
  }

  me = () => this.rpc<{ userId: string; email: string }>('admin_me');
  seasons = () => this.rpc<{ seasons: Season[] }>('admin_season_list').then((r) => r.seasons);
  createSeason = (name: string) =>
    this.rpc<{ season: Season }>('admin_season_create', { name }).then((r) => r.season);
  setSeasonStatus = (seasonId: string, status: Season['status']) =>
    this.rpc<{ season: Season }>('admin_season_set_status', { seasonId, status }).then(
      (r) => r.season,
    );
  cards = (seasonId: string) =>
    this.rpc<{ cards: Card[] }>('admin_card_list', { seasonId }).then((r) => r.cards);
  saveCard = (input: CardInput) =>
    this.rpc<{ card: Card }>('admin_card_upsert', input).then((r) => r.card);
  deleteCard = (id: string) => this.rpc<{ deleted: string }>('admin_card_delete', { id });
  findPlayers = (query: string) =>
    this.rpc<{ players: Player[] }>('admin_player_find', { query }).then((r) => r.players);
  inventory = (userId: string, seasonId: string) =>
    this.rpc<Inventory>('admin_inventory', { userId, seasonId });
  grant = (userId: string, cardId: string, qty?: number) =>
    this.rpc<unknown>(
      'admin_grant',
      qty === undefined ? { userId, cardId } : { userId, cardId, qty },
    );
  ledger = (filter: { userId?: string; cardId?: string; seasonId?: string; beforeId?: number }) =>
    this.rpc<{ entries: LedgerEntry[] }>('admin_ledger', { ...filter, limit: 50 }).then(
      (r) => r.entries,
    );
  topup = (seasonId: string) => this.rpc<TopupResult>('admin_topup', { seasonId });
  settings = (seasonId: string) => this.rpc<SettingsResult>('admin_settings_get', { seasonId });
  saveSettings = (seasonId: string, settings: Partial<Settings>) =>
    this.rpc<SettingsResult>('admin_settings_set', { seasonId, settings });

  /** Lists one kind of world content for a season. */
  async content(kind: ContentKind, seasonId: string): Promise<ContentRow[]> {
    switch (kind) {
      case 'loot':
        return (await this.rpc<{ lootTables: ContentRow[] }>('admin_loot_list', { seasonId }))
          .lootTables;
      case 'monster':
        return (await this.rpc<{ monsters: ContentRow[] }>('admin_monster_list', { seasonId }))
          .monsters;
      case 'lair':
        return (await this.rpc<{ lairs: ContentRow[] }>('admin_lair_list', { seasonId })).lairs;
      case 'habitat':
      case 'exclusion': {
        const r = await this.rpc<{ habitats: ContentRow[]; exclusions: ContentRow[] }>(
          'admin_area_list',
          { seasonId },
        );
        return kind === 'habitat' ? r.habitats : r.exclusions;
      }
    }
  }

  /** Creates (no id) or updates (with id) one item of world content. */
  saveContent(kind: ContentKind, input: Record<string, unknown>): Promise<unknown> {
    switch (kind) {
      case 'loot':
        return this.rpc('admin_loot_upsert', input);
      case 'monster':
        return this.rpc('admin_monster_upsert', input);
      case 'lair':
        return this.rpc('admin_lair_upsert', input);
      case 'habitat':
      case 'exclusion':
        return this.rpc('admin_area_upsert', { ...input, kind });
    }
  }

  deleteContent(kind: ContentKind, id: string): Promise<unknown> {
    switch (kind) {
      case 'loot':
        return this.rpc('admin_loot_delete', { id });
      case 'monster':
        return this.rpc('admin_monster_delete', { id });
      case 'lair':
        return this.rpc('admin_lair_delete', { id });
      case 'habitat':
      case 'exclusion':
        return this.rpc('admin_area_delete', { id, kind });
    }
  }
}

/** The editable part of a content row: what the upsert RPC accepts. */
export function editableFields(row: ContentRow): Record<string, unknown> {
  // Server-derived fields are dropped; the rest round-trips into the upsert.
  const { seasonId: _s, kind: _k, monsterName: _m, rewardCardName: _r, ...rest } = row;
  return rest;
}

/** Next statuses a Game Master may pick (the server enforces the same rule). */
export function nextStatuses(status: Season['status']): Season['status'][] {
  switch (status) {
    case 'draft':
      return ['live', 'archived'];
    case 'live':
      return ['post_win', 'archived'];
    case 'post_win':
      return ['archived'];
    case 'archived':
      return [];
  }
}

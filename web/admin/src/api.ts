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
  proximityMeters: number;
  proofMaxAgeSeconds: number;
  partyMaxSize: number;
  partyInviteMinutes: number;
  tradeIdleMinutes: number;
  tradeLockHours: number;
  battleTurnSeconds: number;
  pvpChallengeMinutes: number;
  pvpCooldownMinutes: number;
  pvpLevelBlendPercent: number;
  remotePartyPerDay: number;
  remoteReadyMinutes: number;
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

export interface Bundle {
  id: string;
  name: string;
  size: number;
  sha256: string;
  createdAt: string;
  usedBy: string | null;
}

/** A challenge as the server lists it. Answers are never returned, only a count. */
export interface Challenge {
  id: string;
  seasonId: string;
  cardId: string | null;
  cardNumber: number | null;
  cardName: string | null;
  cardTier: string | null;
  title: string;
  delivery: 'web' | 'native';
  bundleId: string | null;
  bundleName: string | null;
  nativeModule: string | null;
  grader: ({ kind: string } & Record<string, unknown>) | null;
  steps: unknown[];
  status: 'draft' | 'live' | 'paused';
  completions: number;
  [field: string]: unknown;
}

/** What admin_bundle_upload takes: an encrypted bundle, binary fields in base64. */
export interface SealedBundle {
  ciphertext: string;
  nonce: string;
  key: string;
  sha256: string;
}

export interface Report {
  id: string;
  reason: string;
  note: string;
  status: 'open' | 'resolved';
  resolution: string | null;
  reporter: { userId: string; username: string };
  target: { userId: string; username: string };
  /** Every report ever filed against the target. */
  targetReports: number;
  createdAt: string;
  resolvedAt: string | null;
}

export interface Partner {
  id: string;
  name: string;
  kind: 'nonprofit' | 'retail';
  lat: number;
  lng: number;
  radiusM: number;
  slotMinutes: number;
  slotCapacity: number | null;
  active: boolean;
  loginEmail: string | null;
  slotUsed: number;
  challengeCount: number;
}

export interface QuizQuestion {
  prompt: string;
  choices: string[];
  correctIndex: number;
}

/** One of the 100 quiz slots, with the Key card and challenge it is about. */
export interface QuizSlot {
  ordinal: number;
  cardName: string | null;
  challengeTitle: string | null;
  question: QuizQuestion | null;
}

export interface PrizeClaim {
  userId: string;
  username: string | null;
  status: 'pending' | 'paid' | 'void';
  idVerified: boolean;
  taxForms: boolean;
  note: string;
  updatedAt: string;
}

export interface FinaleStatus {
  readiness: { missingQuestions: number[]; prizeCard: boolean; closestPlayer: number };
  finale: {
    id: string;
    state: 'scheduled' | 'armed' | 'finished';
    delays: number;
    questionCount: number | null;
    triggeredBy: { userId: string; username: string | null };
    triggeredAt: string;
    startsAt: string;
    announcedAt: string | null;
    finishedAt: string | null;
  } | null;
  claim: PrizeClaim | null;
  standings: {
    userId: string;
    username: string | null;
    score: number;
    totalMs: number;
    excluded: boolean;
    rank: number | null;
    signals: string | null;
    reports: number;
  }[];
  exclusions: { userId: string; username: string | null; reason: string }[];
}

export interface NpcInput {
  name: string;
  greeting: string;
  lat: number;
  lng: number;
  radiusM: number;
  persona: string;
  hints: string[];
  dailyTurnLimit: number;
  model: string | null;
  gift: { cardId: string; qty: number; when: string } | null;
  active: boolean;
}

export interface Npc extends NpcInput {
  id: string;
  seasonId: string;
  turnsToday: number;
}

export interface NpcTurn {
  id: string;
  /** Null for a Game Master's test. */
  player: string | null;
  said: string;
  reply: string | null;
  outcome: 'pending' | 'ok' | 'deflected' | 'refused' | 'failed';
  gifted: boolean;
  tokens: number;
  ts: string;
}

export type ContentKind = 'loot' | 'monster' | 'habitat' | 'exclusion' | 'lair' | 'event' | 'shop';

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

  bundles = (seasonId: string) =>
    this.rpc<{ bundles: Bundle[] }>('admin_bundle_list', { seasonId }).then((r) => r.bundles);
  uploadBundle = (seasonId: string, name: string, sealed: SealedBundle) =>
    this.rpc<{ bundle: Bundle }>('admin_bundle_upload', { seasonId, name, ...sealed }).then(
      (r) => r.bundle,
    );
  deleteBundle = (id: string) => this.rpc<{ deleted: string }>('admin_bundle_delete', { id });
  challenges = (seasonId: string) =>
    this.rpc<{ challenges: Challenge[] }>('admin_challenge_list', { seasonId }).then(
      (r) => r.challenges,
    );
  saveChallenge = (input: Record<string, unknown>) =>
    this.rpc<{ challenge: Challenge }>('admin_challenge_upsert', input).then((r) => r.challenge);
  deleteChallenge = (id: string) => this.rpc<{ deleted: string }>('admin_challenge_delete', { id });

  npcs = (seasonId: string) =>
    this.rpc<{ npcs: Npc[]; tokensToday: number }>('admin_npc_list', { seasonId });
  saveNpc = (input: NpcInput & ({ id: string } | { seasonId: string })) =>
    this.rpc<{ npc: Npc }>('admin_npc_upsert', { ...input }).then((r) => r.npc);
  deleteNpc = (id: string) => this.rpc<{ deleted: string }>('admin_npc_delete', { id });
  testNpc = (id: string, message: string) =>
    this.rpc<{ reply: string; outcome: string; wouldGift: boolean }>('admin_npc_test', {
      id,
      message,
    });
  npcTurns = (npcId: string, before?: string) =>
    this.rpc<{ turns: NpcTurn[] }>('admin_npc_turns', { npcId, before }).then((r) => r.turns);

  partners = () => this.rpc<{ partners: Partner[] }>('admin_partner_list').then((r) => r.partners);
  savePartner = (input: Record<string, unknown>) =>
    this.rpc<{ partner: Partner }>('admin_partner_upsert', input).then((r) => r.partner);
  deletePartner = (id: string) => this.rpc<{ deleted: string }>('admin_partner_delete', { id });
  setPartnerLogin = (id: string, email: string, password: string) =>
    this.rpc<unknown>('admin_partner_login', { id, email, password });
  removePartnerLogin = (id: string) =>
    this.rpc<unknown>('admin_partner_login', { id, email: null });

  quiz = (seasonId: string) =>
    this.rpc<{ questions: QuizSlot[] }>('admin_quiz_list', { seasonId }).then((r) => r.questions);
  saveQuestion = (seasonId: string, ordinal: number, question: QuizQuestion | null) =>
    this.rpc<unknown>('admin_quiz_set', { seasonId, ordinal, ...(question ?? { prompt: null }) });
  finale = (seasonId: string) => this.rpc<FinaleStatus>('admin_finale_get', { seasonId });
  saveClaim = (
    finaleId: string,
    claim: Pick<PrizeClaim, 'status' | 'idVerified' | 'taxForms' | 'note'>,
  ) => this.rpc<unknown>('admin_claim_set', { finaleId, ...claim });
  setExclusion = (userId: string, reason: string | null) =>
    this.rpc<unknown>('admin_exclusion_set', { userId, reason });

  reports = (status: Report['status']) =>
    this.rpc<{ reports: Report[] }>('admin_report_list', { status }).then((r) => r.reports);
  resolveReport = (id: string, resolution: string) =>
    this.rpc<{ resolved: string }>('admin_report_resolve', { id, resolution });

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
      case 'event':
        return (await this.rpc<{ events: ContentRow[] }>('admin_event_list', { seasonId })).events;
      case 'shop':
        return (await this.rpc<{ shops: ContentRow[] }>('admin_shop_list', { seasonId })).shops;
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
      case 'event':
      case 'shop':
        return this.rpc(`admin_${kind}_upsert`, input);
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
      case 'event':
      case 'shop':
        return this.rpc(`admin_${kind}_delete`, { id });
      case 'habitat':
      case 'exclusion':
        return this.rpc('admin_area_delete', { id, kind });
    }
  }
}

/** The editable part of a content row: what the upsert RPC accepts. */
export function editableFields(row: ContentRow): Record<string, unknown> {
  // Server-derived fields are dropped; the rest round-trips into the upsert.
  const {
    seasonId: _s,
    kind: _k,
    monsterName: _m,
    rewardCardName: _r,
    phase: _p,
    challengeCount: _c,
    ...rest
  } = row;
  return rest;
}

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/** Marker the challenge SDK's development mock prints; such builds must not ship. */
export const MOCK_MARKER = '[gi mock]';

/**
 * Encrypts a bundle in the browser with a fresh AES-256-GCM key, so the plaintext never
 * leaves this machine. The app decrypts with CryptoKit (ciphertext followed by the tag)
 * and checks the SHA-256 of what it gets.
 */
export async function sealBundle(
  html: Uint8Array<ArrayBuffer>,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<SealedBundle> {
  if (new TextDecoder().decode(html).includes(MOCK_MARKER)) {
    throw new Error('this is a --mock development build; rebuild it without --mock');
  }
  const key = crypto.getRandomValues(new Uint8Array(32));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, cryptoKey, html);
  const digest = await subtle.digest('SHA-256', html);
  return {
    ciphertext: base64(new Uint8Array(sealed)),
    nonce: base64(nonce),
    key: base64(key),
    sha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join(''),
  };
}

/**
 * The editable part of a challenge, for the JSON editor. Answers are not part of it:
 * the server keeps the stored hashes unless new answers are sent.
 */
export function editableChallenge(c: Challenge): Record<string, unknown> {
  const {
    id: _id,
    seasonId: _s,
    cardNumber: _n,
    cardName: _cn,
    cardTier: _t,
    eventName: _e,
    partnerName: _p,
    bundleName: _b,
    completions: _c,
    grader,
    ...rest
  } = c;
  let g: Record<string, unknown> | null = grader;
  if (grader?.kind === 'answer') {
    const { answers: _a, ...keep } = grader;
    g = keep;
  }
  return { ...rest, grader: g };
}

/** Parses the answers box: one answer per line, blanks ignored. */
export function parseAnswers(text: string): string[] {
  return text
    .split('\n')
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
}

/** Next statuses a Game Master may pick (the server enforces the same rule). */
export function nextStatuses(status: Season['status']): Season['status'][] {
  switch (status) {
    case 'draft':
      return ['live', 'archived'];
    case 'live':
    case 'post_win':
      return ['archived'];
    case 'archived':
      return [];
  }
}

#!/usr/bin/env node
// End-to-end check of the Phase 1-6 server flow against a running local stack
// (`npm run dev:up`). Uses only dev-mode features: device auth, console SMS
// (code 000000) and ATTEST_MODE=off.
import assert from 'node:assert/strict';
import { createHash, randomInt, randomUUID, webcrypto } from 'node:crypto';

const HOST = process.env.NAKAMA_HOST ?? 'http://127.0.0.1:7350';
const SERVER_KEY = process.env.NAKAMA_SERVER_KEY ?? 'defaultkey';
const HTTP_KEY = process.env.NAKAMA_HTTP_KEY ?? 'defaulthttpkey';
const INTEGRITY = process.env.INTEGRITY_HOST ?? 'http://127.0.0.1:8081';

let step = 0;
const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

async function authenticate() {
  const res = await fetch(`${HOST}/v2/account/authenticate/device?create=true`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${SERVER_KEY}:`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ id: `e2e-${randomUUID()}` }),
  });
  assert.equal(res.status, 200, `device auth failed: ${await res.clone().text()}`);
  return (await res.json()).token;
}

async function rpc(token, id, payload) {
  const res = await fetch(`${HOST}/v2/rpc/${id}?unwrap`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function serverRpc(id, payload) {
  const res = await fetch(`${HOST}/v2/rpc/${id}?http_key=${HTTP_KEY}&unwrap`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  return { status: res.status, body: await res.json() };
}

async function emailLogin(email, password) {
  return fetch(`${HOST}/v2/account/authenticate/email?create=false`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${SERVER_KEY}:`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });
}

function envelope(body) {
  return { body: JSON.stringify({ ts: Date.now(), nonce: randomUUID(), ...body }) };
}

function randomPhone() {
  // 225 area code, random exchange 200-999 (never N11), random line.
  let exchange;
  do exchange = randomInt(200, 1000);
  while (exchange % 100 === 11);
  return `(225) ${exchange}-${String(randomInt(0, 10000)).padStart(4, '0')}`;
}

const BASE = { lat: 30.4515, lng: -91.1871 };
const north = (m) => ({ lat: BASE.lat + m / 111_195, lng: BASE.lng });

console.log('Phase 1 e2e: identity and location');

const health = await (await fetch(`${INTEGRITY}/healthz`)).json();
assert.equal(health.ok, true);
ok('integrity service is up');

const token = await authenticate();
ok('dev device login returns a session');

let res = await rpc(token, 'account_get');
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.phoneVerified, false);
assert.equal(res.body.attestationRequired, false);
ok('new account exists and is unverified');

res = await rpc(
  token,
  'location_report',
  envelope({ samples: [{ ...BASE, accuracy: 10, ts: Date.now() }] }),
);
assert.equal(res.status, 400);
assert.match(res.body.message, /phone verification required/);
ok('gameplay is blocked until the phone is verified');

const phone = randomPhone();
res = await rpc(token, 'phone_start', { phone: 'not a phone' });
assert.equal(res.status, 400);
res = await rpc(token, 'phone_start', { phone });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.match(res.body.sentTo, /\d{4}$/);
ok('phone_start validates input and sends a code');

res = await rpc(token, 'phone_confirm', { phone, code: '123456' });
assert.equal(res.status, 400);
assert.match(res.body.message, /not right/);
res = await rpc(token, 'phone_confirm', { phone, code: '000000' });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.phoneVerified, true);
res = await rpc(token, 'account_get');
assert.equal(res.body.phoneVerified, true);
ok('wrong code is rejected, right code verifies the phone');

const other = await authenticate();
res = await rpc(other, 'phone_start', { phone });
assert.equal(res.status, 409);
ok('the same phone cannot verify a second account');

res = await rpc(token, 'location_report', { samples: [] });
assert.equal(res.status, 400);
assert.match(res.body.message, /wrapped/);
ok('location_report requires the request envelope');

const t0 = Date.now() - 40_000;
const walk = [0, 10, 20, 30].map((s) => ({ ...north(s * 1.4), accuracy: 8, ts: t0 + s * 1000 }));
res = await rpc(token, 'location_report', envelope({ samples: walk }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.deepEqual(res.body, { accepted: 4, speedLocked: false, speedLockedUntil: null });
ok('walking samples are accepted with no speed lock');

res = await rpc(token, 'location_report', envelope({ samples: walk }));
assert.equal(res.body.accepted, 0);
ok('re-sent samples are ignored');

const t1 = Date.now() - 5_000;
const drive = [
  { ...north(100), accuracy: 8, ts: t1 },
  { ...north(250), accuracy: 8, ts: t1 + 5_000 },
];
res = await rpc(token, 'location_report', envelope({ samples: drive }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.speedLocked, true);
assert.ok(!('signals' in res.body), 'anti-cheat signals must never be echoed to the client');
ok('driving speed locks gameplay');

res = await rpc(token, 'attest_register', { keyId: 'k', attestation: 'a', challenge: 'c' });
assert.equal(res.status, 400);
assert.match(res.body.message, /disabled/);
res = await rpc(token, 'attest_challenge');
assert.equal(res.status, 200);
assert.ok(res.body.challenge.length >= 40);
ok('attest endpoints respond correctly in ATTEST_MODE=off');

console.log('Phase 2 e2e: cards, ledger, Binder and Deck');

const ADMIN = { email: 'e2e-admin@example.com', password: 'e2e-only-password-not-secret' };
res = await rpc(token, 'admin_create', ADMIN);
assert.equal(res.status, 403);
res = await serverRpc('admin_create', ADMIN);
assert.equal(res.status, 200, JSON.stringify(res.body));
ok('admin_create works only server-to-server');

let login = await emailLogin('not-an-admin@example.com', ADMIN.password);
assert.equal(login.status, 403);
login = await emailLogin(ADMIN.email, ADMIN.password);
assert.equal(login.status, 200, await login.clone().text());
const admin = (await login.json()).token;
res = await rpc(admin, 'admin_me');
assert.equal(res.body.email, ADMIN.email);
res = await rpc(token, 'admin_season_list');
assert.equal(res.status, 403);
ok('email sign-in is for admins only, and players cannot call admin RPCs');

// Use the running season if there is one (a developer's local data), else start one.
res = await rpc(admin, 'admin_season_list');
let season = res.body.seasons.find((s) => s.status === 'live' || s.status === 'post_win');
if (!season) {
  res = await rpc(admin, 'admin_season_create', { name: `E2E Season ${randomUUID().slice(0, 6)}` });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  res = await rpc(admin, 'admin_season_set_status', {
    seasonId: res.body.season.id,
    status: 'live',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  season = res.body.season;
}
res = await rpc(admin, 'admin_season_set_status', { seasonId: season.id, status: 'draft' });
assert.equal(res.status, 400);
ok('a season is running, and status cannot move backwards');

res = await rpc(admin, 'admin_card_list', { seasonId: season.id });
const used = new Set(res.body.cards.map((c) => c.number));
const number = [...Array(49).keys()].map((i) => 51 + i).find((n) => !used.has(n));
assert.ok(number, 'no free Rare number left in the running season');
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'key',
  number,
  name: `Test Card ${number}`,
  cap: 1,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const keyCard = res.body.card;
assert.equal(keyCard.tier, 'rare');
assert.deepEqual(keyCard.supply, { issued: 0, burned: 0, topups: 0, available: 1 });
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'key',
  number: 5,
  name: 'Test Card Bad',
  cap: 0,
});
assert.equal(res.status, 400);
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'consumable',
  name: `Test Potion ${randomUUID().slice(0, 4)}`,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const potion = res.body.card;
ok('admins create Key cards (tier derived, supply row created) and Commons');

const me = (await rpc(token, 'account_get')).body.userId;
res = await rpc(admin, 'admin_grant', { userId: me, cardId: keyCard.id });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.available, 0);
const otherId = (await rpc(other, 'account_get')).body.userId;
res = await rpc(admin, 'admin_grant', { userId: otherId, cardId: keyCard.id });
assert.equal(res.status, 400);
assert.match(res.body.message, /no copies/);
res = await rpc(admin, 'admin_grant', { userId: me, cardId: potion.id, qty: 5 });
assert.equal(res.status, 200, JSON.stringify(res.body));
ok('grants respect the cap and map ledger errors to clear messages');

res = await rpc(token, 'inventory_get');
assert.equal(res.status, 200, JSON.stringify(res.body));
let inv = res.body;
const mine = inv.keyCards.find((k) => k.cardId === keyCard.id);
assert.equal(mine.zone, 'binder');
assert.equal(inv.commons.find((c) => c.cardId === potion.id).qty, 5);
assert.ok(!JSON.stringify(inv).includes('available'), 'supply must never reach players');
ok('inventory_get shows the Binder, without supply numbers');

res = await rpc(token, 'inventory_move', { instanceId: mine.instanceId, zone: 'deck' });
assert.equal(res.status, 400);
assert.match(res.body.message, /wrapped/);
res = await rpc(token, 'inventory_move', envelope({ instanceId: mine.instanceId, zone: 'deck' }));
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(token, 'inventory_move', envelope({ cardId: potion.id, zone: 'deck', qty: 2 }));
assert.equal(res.status, 200, JSON.stringify(res.body));
inv = res.body;
assert.equal(inv.keyCards.find((k) => k.cardId === keyCard.id).zone, 'deck');
assert.deepEqual(
  inv.commons.filter((c) => c.cardId === potion.id).map((c) => [c.zone, c.qty]),
  [
    ['binder', 3],
    ['deck', 2],
  ],
);
res = await rpc(token, 'inventory_move', envelope({ cardId: potion.id, zone: 'deck', qty: 50 }));
assert.equal(res.status, 400);
ok('inventory_move moves Key cards and Commons into the Deck');

res = await rpc(admin, 'admin_ledger', { userId: me });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.deepEqual(
  res.body.entries.slice(0, 2).map((e) => [e.op, e.cardId]),
  [
    ['grant', potion.id],
    ['grant', keyCard.id],
  ],
);
ok('the ledger records every grant');

res = await serverRpc('admin_topup', {});
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.seasonId, season.id);
ok('the monthly top-up runs server-to-server');

console.log('Phase 3 e2e: spawns, PvE battles, loot');

// Dense, in-reach spawns for the test; the season's own overrides are restored after.
res = await rpc(admin, 'admin_settings_get', { seasonId: season.id });
assert.equal(res.status, 200, JSON.stringify(res.body));
const savedSettings = res.body.overrides;
res = await rpc(admin, 'admin_settings_set', {
  seasonId: season.id,
  settings: { ...savedSettings, spawnsPerCellMin: 3, spawnsPerCellMax: 3, engageMeters: 200 },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(admin, 'admin_settings_set', { seasonId: season.id, settings: { bogus: 1 } });
assert.equal(res.status, 400);
ok('admins tune per-season settings, strictly validated');

res = await rpc(admin, 'admin_loot_upsert', {
  seasonId: season.id,
  name: 'E2E Loot',
  rolls: 1,
  entries: [{ cardId: potion.id, weight: 1, min: 2, max: 2 }],
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const lootTable = res.body.lootTable;
res = await rpc(admin, 'admin_loot_upsert', {
  seasonId: season.id,
  name: 'E2E Bad Loot',
  entries: [{ cardId: randomUUID() }],
});
assert.equal(res.status, 400);
const monsterName = `E2E Slime ${randomUUID().slice(0, 4)}`;
res = await rpc(admin, 'admin_monster_upsert', {
  seasonId: season.id,
  name: monsterName,
  level: 1,
  stats: { hp: 1, atk: 0, def: 0, spd: 1 },
  lootTableId: lootTable.id,
  xp: 40,
  currencyMin: 3,
  currencyMax: 3,
  roams: true,
  roamWeight: 1000,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const monster = res.body.monster;
res = await rpc(admin, 'admin_monster_upsert', { seasonId: season.id, name: 'Bad', stats: {} });
assert.equal(res.status, 400);
ok('admins create loot tables and monsters, with card and stat checks');

// A fresh verified player, standing still at BASE.
const hunter = await authenticate();
const hunterPhone = randomPhone();
assert.equal((await rpc(hunter, 'phone_start', { phone: hunterPhone })).status, 200);
assert.equal(
  (await rpc(hunter, 'phone_confirm', { phone: hunterPhone, code: '000000' })).status,
  200,
);
res = await rpc(hunter, 'spawns_nearby');
assert.equal(res.status, 400);
assert.match(res.body.message, /location/);
res = await rpc(
  hunter,
  'location_report',
  envelope({ samples: [{ ...BASE, accuracy: 5, ts: Date.now() }] }),
);
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(hunter, 'spawns_nearby');
assert.equal(res.status, 200, JSON.stringify(res.body));
const target = res.body.spawns.find((s) => s.name === monsterName && s.inRange);
assert.ok(target, `no ${monsterName} in range: ${JSON.stringify(res.body.spawns.slice(0, 5))}`);
assert.ok(
  res.body.spawns.every((s) => s.distanceM <= 200),
  'only spawns inside the visible radius are returned',
);
ok('spawns_nearby needs a fresh location and shows nearby monsters');

res = await rpc(hunter, 'battle_start', { spawnId: target.spawnId });
assert.equal(res.status, 400);
assert.match(res.body.message, /wrapped/);
res = await rpc(hunter, 'battle_start', envelope({ spawnId: target.spawnId }));
assert.equal(res.status, 200, JSON.stringify(res.body));
const battleId = res.body.battleId;
assert.equal(res.body.result, null);
assert.ok(!JSON.stringify(res.body).includes('seed'), 'the battle seed must never reach players');
res = await rpc(hunter, 'battle_get');
assert.equal(res.body.battleId, battleId);
res = await rpc(hunter, 'inventory_move', envelope({ cardId: potion.id, zone: 'deck', qty: 1 }));
assert.equal(res.status, 400);
ok('battle_start opens a battle, resumable with battle_get');

res = await rpc(hunter, 'battle_action', envelope({ battleId, action: { type: 'dance' } }));
assert.equal(res.status, 400);
res = await rpc(hunter, 'battle_action', envelope({ battleId, action: { type: 'attack' } }));
assert.equal(res.status, 200, JSON.stringify(res.body));
const result = res.body.result;
assert.equal(result?.outcome, 'victory', JSON.stringify(res.body));
assert.ok(result.xp > 0);
assert.equal(result.currency, 3);
assert.deepEqual(
  result.loot.map((l) => [l.cardId, l.qty]),
  [[potion.id, 2]],
);
res = await rpc(hunter, 'inventory_get');
assert.equal(res.body.commons.find((c) => c.cardId === potion.id)?.qty, 2);
res = await rpc(hunter, 'battle_get');
assert.equal(res.body.battleId, null);
ok('a won battle pays XP, currency and loot into the Binder');

res = await rpc(hunter, 'spawns_nearby');
assert.ok(!res.body.spawns.some((s) => s.spawnId === target.spawnId));
res = await rpc(hunter, 'battle_start', envelope({ spawnId: target.spawnId }));
assert.equal(res.status, 400);
assert.match(res.body.message, /already beat/);
ok('a beaten spawn is gone for that player');

res = await rpc(admin, 'admin_card_list', { seasonId: season.id });
const taken = new Set(res.body.cards.map((c) => c.number));
const rewardNo = [...Array(49).keys()].map((i) => 51 + i).find((n) => !taken.has(n));
assert.ok(rewardNo, 'no free Rare number left in the running season');
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'key',
  number: rewardNo,
  name: `Test Card ${rewardNo}`,
  cap: 1,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const rewardCard = res.body.card;
res = await rpc(admin, 'admin_lair_upsert', {
  seasonId: season.id,
  name: 'E2E Lair',
  ...BASE,
  monsterId: monster.id,
  respawnMinutes: 60,
  rewardCardId: rewardCard.id,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const lair = res.body.lair;
res = await rpc(hunter, 'spawns_nearby');
assert.ok(res.body.lairs.some((l) => l.lairId === lair.id && l.inRange));
res = await rpc(hunter, 'battle_start', envelope({ lairId: lair.id }));
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(
  hunter,
  'battle_action',
  envelope({ battleId: res.body.battleId, action: { type: 'attack' } }),
);
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.result.outcome, 'victory');
assert.equal(res.body.result.keyCard?.cardId, rewardCard.id);
res = await rpc(hunter, 'battle_start', envelope({ lairId: lair.id }));
assert.equal(res.status, 400);
assert.match(res.body.message, /empty/);
ok('a lair awards its Key card, then rests');

res = await serverRpc('admin_battle_expire', {});
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(typeof res.body.closed, 'number');
ok('idle battles are closed server-to-server');

for (const [id, payload] of [
  ['admin_lair_delete', { id: lair.id }],
  ['admin_monster_delete', { id: monster.id }],
  ['admin_loot_delete', { id: lootTable.id }],
  ['admin_settings_set', { seasonId: season.id, settings: savedSettings }],
]) {
  res = await rpc(admin, id, payload);
  assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
}
ok('test content is cleaned up');

console.log('Phase 4 e2e: challenges, bundles, chains, native module');

// The console encrypts bundles in the browser with WebCrypto; do the same here.
const bundleHtml = `<!doctype html><title>Test Bundle</title><p>Test challenge ${randomUUID()}</p>`;
const bundleKey = webcrypto.getRandomValues(new Uint8Array(32));
const nonce = webcrypto.getRandomValues(new Uint8Array(12));
const cryptoKey = await webcrypto.subtle.importKey('raw', bundleKey, 'AES-GCM', false, [
  'encrypt',
  'decrypt',
]);
const sealed = new Uint8Array(
  await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    cryptoKey,
    Buffer.from(bundleHtml),
  ),
);
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
res = await rpc(admin, 'admin_bundle_upload', {
  seasonId: season.id,
  name: 'E2E Bundle',
  ciphertext: b64(sealed),
  nonce: b64(nonce),
  key: b64(bundleKey),
  sha256: createHash('sha256').update(bundleHtml).digest('hex'),
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const bundle = res.body.bundle;
res = await rpc(admin, 'admin_bundle_upload', {
  seasonId: season.id,
  name: 'Bad',
  ciphertext: b64(sealed),
  nonce: b64(nonce),
  key: b64(bundleKey.slice(0, 16)),
  sha256: '0'.repeat(64),
});
assert.equal(res.status, 400);
ok('admins upload bundles encrypted in the browser; keys are checked');

res = await rpc(admin, 'admin_card_list', { seasonId: season.id });
const takenNos = new Set(res.body.cards.map((c) => c.number));
const challengeNo = [...Array(49).keys()].map((i) => 51 + i).find((n) => !takenNos.has(n));
assert.ok(challengeNo, 'no free Rare number left in the running season');
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'key',
  number: challengeNo,
  name: `Test Card ${challengeNo}`,
  cap: 5,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const challengeCard = res.body.card;

const challengeBase = {
  seasonId: season.id,
  ...BASE,
  radiusM: 60,
  status: 'live',
  maxAttempts: 3,
  retryMinutes: 5,
};
res = await rpc(admin, 'admin_challenge_upsert', {
  ...challengeBase,
  cardId: challengeCard.id,
  title: 'E2E Riddle',
  intro: 'A test challenge.',
  delivery: 'web',
  bundleId: bundle.id,
  steps: [{ name: 'Test Step', ...BASE, radiusM: 30 }],
  grader: { kind: 'answer', answers: ['Test Answer'] },
  xp: 25,
  currencyMin: 4,
  currencyMax: 4,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const riddle = res.body.challenge;
assert.deepEqual(riddle.grader, { kind: 'answer', answers: 1, minSeconds: 0 });
res = await rpc(admin, 'admin_challenge_list', { seasonId: season.id });
assert.ok(
  !JSON.stringify(res.body).toLowerCase().includes('test answer'),
  'answers must never be returned',
);
res = await rpc(admin, 'admin_challenge_upsert', {
  ...challengeBase,
  title: 'E2E Native',
  delivery: 'native',
  nativeModule: 'echo',
  nativeConfig: { showMillis: 500 },
  grader: { kind: 'sequence', length: 4, symbols: 4 },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const echo = res.body.challenge;
res = await rpc(admin, 'admin_challenge_upsert', {
  ...challengeBase,
  title: 'E2E Chain',
  delivery: 'native',
  nativeModule: 'echo',
  steps: [{ name: 'Far Step', lat: BASE.lat + 0.01, lng: BASE.lng, radiusM: 20 }],
  grader: { kind: 'steps' },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const chain = res.body.challenge;
res = await rpc(admin, 'admin_challenge_upsert', {
  ...challengeBase,
  title: 'E2E Bad',
  delivery: 'web',
  grader: { kind: 'steps' },
});
assert.equal(res.status, 400);
assert.match(res.body.message, /step/);
ok('admins create web, native and chain challenges; answers are stored hashed');

res = await rpc(
  hunter,
  'location_report',
  envelope({ samples: [{ ...BASE, accuracy: 5, ts: Date.now() }] }),
);
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(hunter, 'challenges_here');
assert.equal(res.status, 200, JSON.stringify(res.body));
const here = new Map(res.body.challenges.map((c) => [c.challengeId, c]));
for (const c of [riddle, echo, chain]) assert.equal(here.get(c.id)?.canStart, true, c.title);
assert.ok(
  !JSON.stringify(res.body).includes(String(BASE.lat)),
  'challenge locations are never sent',
);
ok('challenges_here lists what is startable at the verified location, without locations');

res = await rpc(hunter, 'challenge_start', envelope({ challengeId: riddle.id }));
assert.equal(res.status, 200, JSON.stringify(res.body));
let session = res.body;
assert.deepEqual(session.grader, { kind: 'answer' });
assert.deepEqual(session.steps, ['Test Step']);
const key = await webcrypto.subtle.importKey(
  'raw',
  Buffer.from(session.bundle.key, 'base64'),
  'AES-GCM',
  false,
  ['decrypt'],
);
const opened = Buffer.from(
  await webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(session.bundle.nonce, 'base64') },
    key,
    Buffer.from(session.bundle.ciphertext, 'base64'),
  ),
).toString();
assert.equal(opened, bundleHtml);
assert.equal(createHash('sha256').update(opened).digest('hex'), session.bundle.sha256);
res = await rpc(hunter, 'challenge_start', envelope({ challengeId: echo.id }));
assert.equal(res.status, 400);
assert.match(res.body.message, /current challenge/);
ok('challenge_start opens one session and releases a bundle key that decrypts it');

const submit = (submission) =>
  rpc(hunter, 'challenge_submit', envelope({ sessionId: session.sessionId, submission }));
res = await submit({ answer: 'Test Answer' });
assert.equal(res.body.outcome, 'steps_missing', JSON.stringify(res.body));
res = await rpc(hunter, 'challenge_checkin', envelope({ sessionId: session.sessionId }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.deepEqual(res.body, { stepsDone: 1, totalSteps: 1, checkedIn: 'Test Step' });
res = await submit({ answer: 'wrong guess' });
assert.deepEqual(res.body, { outcome: 'wrong', attemptsLeft: 2 });
res = await submit({ answer: '  test ANSWER! ' });
assert.equal(res.body.outcome, 'passed', JSON.stringify(res.body));
assert.equal(res.body.rewards.keyCard.cardId, challengeCard.id);
assert.equal(res.body.rewards.currency, 4);
assert.equal(res.body.rewards.xp, 25);
res = await rpc(hunter, 'inventory_get');
assert.ok(res.body.keyCards.some((k) => k.cardId === challengeCard.id));
ok('chain check-in, wrong answer, then a pass grants the Key card and bonus rewards');

res = await rpc(hunter, 'challenge_start', envelope({ challengeId: riddle.id }));
assert.equal(res.status, 400);
assert.match(res.body.message, /already completed/);
ok('a challenge can be completed once per player');

res = await rpc(hunter, 'challenge_start', envelope({ challengeId: echo.id }));
assert.equal(res.status, 200, JSON.stringify(res.body));
session = res.body;
assert.equal(session.nativeModule, 'echo');
assert.deepEqual(session.nativeConfig, { showMillis: 500 });
assert.equal(session.bundle, null);
assert.equal(session.grader.sequence.length, 4);
res = await rpc(hunter, 'challenge_get');
assert.equal(res.body.session.sessionId, session.sessionId);
const wrongSeq = session.grader.sequence.map((n) => (n + 1) % 4);
res = await submit({ sequence: wrongSeq });
assert.equal(res.body.outcome, 'wrong');
res = await submit({ sequence: session.grader.sequence });
assert.equal(res.body.outcome, 'passed', JSON.stringify(res.body));
assert.equal(res.body.rewards.keyCard, null);
ok('the native module gets a per-session sequence and passes when it is repeated');

res = await rpc(hunter, 'challenge_start', envelope({ challengeId: chain.id }));
assert.equal(res.status, 200, JSON.stringify(res.body));
session = res.body;
res = await rpc(hunter, 'challenge_checkin', envelope({ sessionId: session.sessionId }));
assert.equal(res.status, 400);
assert.match(res.body.message, /not at Far Step/);
res = await submit({});
assert.equal(res.body.outcome, 'steps_missing');
res = await rpc(hunter, 'challenge_abandon', envelope({ sessionId: session.sessionId }));
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(hunter, 'challenge_start', envelope({ challengeId: chain.id }));
assert.equal(res.status, 400);
assert.match(res.body.message, /try again in 5 min/);
ok('chain steps need the player on site, and giving up starts the retry wait');

res = await rpc(admin, 'admin_challenge_delete', { id: riddle.id });
assert.equal(res.status, 400);
for (const c of [riddle, echo, chain]) {
  res = await rpc(admin, 'admin_challenge_upsert', {
    ...challengeBase,
    id: c.id,
    title: c.title,
    delivery: c.delivery,
    bundleId: c.bundleId,
    nativeModule: c.nativeModule ?? undefined,
    cardId: c.cardId,
    steps: c.steps,
    grader: { kind: c.grader.kind, length: 4, symbols: 4 },
    status: 'paused',
  });
  assert.equal(res.status, 200, `${c.title}: ${JSON.stringify(res.body)}`);
}
res = await rpc(hunter, 'challenges_here');
assert.ok(!res.body.challenges.some((c) => [riddle.id, echo.id, chain.id].includes(c.challengeId)));
ok('played challenges can be paused but not deleted');

console.log(
  'Phase 5 e2e: presence, proximity, friends, ghost, heat, reports, parties, trades, battles',
);

async function api(token, method, path) {
  const res = await fetch(`${HOST}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: res.status, body: await res.text() };
}

/** A signed-in player with a verified phone. */
async function newPlayer() {
  const t = await authenticate();
  const p = randomPhone();
  assert.equal((await rpc(t, 'phone_start', { phone: p })).status, 200);
  assert.equal((await rpc(t, 'phone_confirm', { phone: p, code: '000000' })).status, 200);
  const me = await rpc(t, 'account_get');
  return { token: t, userId: me.body.userId };
}

async function standAt(player, point) {
  const r = await rpc(
    player.token,
    'location_report',
    envelope({ samples: [{ ...point, accuracy: 5, ts: Date.now() }] }),
  );
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

// Somewhere else in town, so earlier checks don't crowd this cell.
const PLAZA = { lat: 30.4021, lng: -91.1102 };
const east = (m) => ({ lat: PLAZA.lat, lng: PLAZA.lng + m / 96_000 });
const ana = await newPlayer();
const ben = await newPlayer();
const cal = await newPlayer();
await standAt(ana, PLAZA);
await standAt(ben, east(10));
await standAt(cal, east(20));

const tokenOf = async (player) => {
  const r = await rpc(player.token, 'proximity_token');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const anaTok = await tokenOf(ana);
assert.match(anaTok.token, /^[0-9a-z]{8}$/);
assert.equal((await tokenOf(ana)).token, anaTok.token, 'a token is reused until it rotates');
assert.ok(anaTok.serviceUuid);
const benTok = await tokenOf(ben);
const sight = (player, tok) =>
  rpc(
    player.token,
    'proximity_report',
    envelope({ sightings: [{ token: tok, seenAt: Date.now(), rssi: -58 }] }),
  );

res = await sight(ana, benTok.token);
assert.equal(res.status, 200, JSON.stringify(res.body));
let entry = res.body.nearby.find((n) => n.userId === ben.userId);
assert.ok(entry, 'a sighted player is in the nearby list');
assert.equal(entry.together, false, 'one-way sightings prove nothing');
assert.deepEqual(Object.keys(entry).sort(), [
  'friend',
  'level',
  'reason',
  'together',
  'userId',
  'username',
]);
res = await sight(ben, anaTok.token);
entry = res.body.nearby.find((n) => n.userId === ana.userId);
assert.equal(entry.together, true, JSON.stringify(entry));
res = await sight(ben, 'zzzz0000');
assert.equal(res.status, 200);
ok('BLE tokens prove two players are together only when both phones saw each other');

await standAt(cal, east(400));
const calTok = await tokenOf(cal);
await sight(cal, anaTok.token);
res = await sight(ana, calTok.token);
entry = res.body.nearby.find((n) => n.userId === cal.userId);
assert.equal(entry.together, false);
assert.match(entry.reason, /in person/);
await standAt(cal, east(20));
ok('mutual sightings with GPS positions too far apart are not proof');

assert.equal((await api(ana.token, 'POST', `/v2/friend?ids=${ben.userId}`)).status, 200);
assert.equal((await api(ben.token, 'POST', `/v2/friend?ids=${ana.userId}`)).status, 200);
res = await rpc(ana.token, 'friends_positions');
assert.equal(res.status, 200, JSON.stringify(res.body));
const benPos = res.body.friends.find((f) => f.userId === ben.userId);
assert.ok(benPos && Math.abs(benPos.lat - PLAZA.lat) < 1e-4);
assert.ok(!res.body.friends.some((f) => f.userId === cal.userId), 'strangers are never on the map');
res = await rpc(ana.token, 'nearby');
assert.equal(res.body.nearby.find((n) => n.userId === ben.userId)?.friend, true);
ok('friends see each other\u2019s positions; strangers only appear in the nearby list');

res = await rpc(ben.token, 'ghost_set', { ghost: true });
assert.deepEqual(res.body, { ghost: true });
assert.equal((await rpc(ben.token, 'account_get')).body.ghost, true);
assert.equal((await tokenOf(ben)).token, null, 'ghosts advertise nothing');
res = await rpc(ana.token, 'friends_positions');
assert.ok(!res.body.friends.some((f) => f.userId === ben.userId));
res = await rpc(ana.token, 'nearby');
assert.ok(!res.body.nearby.some((n) => n.userId === ben.userId));
res = await sight(ana, benTok.token);
assert.ok(!res.body.nearby.some((n) => n.userId === ben.userId), 'an old token stops resolving');
await rpc(ben.token, 'ghost_set', { ghost: false });
ok('ghost mode hides a player from friends, the nearby list and Bluetooth');

res = await rpc(ana.token, 'heat_zones');
assert.equal(res.status, 200, JSON.stringify(res.body));
const cell = (v) => Math.round(v / res.body.cellDegrees) * res.body.cellDegrees;
const zone = res.body.zones.find(
  (z) => Math.abs(z.lat - cell(PLAZA.lat)) < 1e-6 && Math.abs(z.lng - cell(PLAZA.lng)) < 1e-6,
);
assert.ok(zone, JSON.stringify(res.body));
assert.ok(['low', 'medium', 'high'].includes(zone.level));
assert.ok(!('players' in zone), 'heat zones never give a head count');
ok('heat zones show activity as a level, only where 3+ players were');

res = await sight(ana, calTok.token);
assert.ok(res.body.nearby.some((n) => n.userId === cal.userId));
assert.equal((await api(cal.token, 'POST', `/v2/friend/block?ids=${ana.userId}`)).status, 200);
res = await rpc(ana.token, 'nearby');
assert.ok(!res.body.nearby.some((n) => n.userId === cal.userId), 'blocking hides both ways');
res = await rpc(cal.token, 'report_player', {
  userId: ana.userId,
  reason: 'harassment',
  note: 'test report',
});
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(cal.token, 'report_player', { userId: ana.userId, reason: 'rude' });
assert.equal(res.status, 400);
res = await rpc(admin, 'admin_report_list', {});
const report = res.body.reports.find((r) => r.reporter.userId === cal.userId);
assert.equal(report?.target.userId, ana.userId);
res = await rpc(admin, 'admin_report_resolve', { id: report.id, resolution: 'test resolution' });
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(admin, 'admin_report_resolve', { id: report.id, resolution: 'again' });
assert.equal(res.status, 404);
res = await rpc(ana.token, 'admin_report_list', {});
assert.equal(res.status, 403);
ok('blocking hides players from each other; reports reach the review queue');

// Parties: ana (leader) and ben were just proven together; cal blocked ana.
res = await rpc(ana.token, 'party_invite', { userId: cal.userId });
assert.equal(res.status, 400);
const dan = await newPlayer();
await standAt(dan, east(5));
res = await rpc(ana.token, 'party_invite', { userId: dan.userId });
assert.equal(res.status, 400, 'no proof, no invite');
assert.match(res.body.message, /phones|in person/);
res = await rpc(ana.token, 'party_invite', { userId: ben.userId });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.party.leaderId, ana.userId);
assert.deepEqual(
  res.body.party.invited.map((i) => i.userId),
  [ben.userId],
);
res = await rpc(ben.token, 'party_get');
const invite = res.body.invites[0];
assert.equal(invite?.size, 1, JSON.stringify(res.body));
res = await rpc(ben.token, 'party_join', { partyId: invite.partyId });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.party.members.length, 2);
assert.equal(res.body.party.members.find((m) => m.userId === ana.userId)?.together, true);
res = await rpc(ben.token, 'party_invite', { userId: dan.userId });
assert.equal(res.status, 400);
assert.match(res.body.message, /leader/);
res = await rpc(ben.token, 'party_join', { partyId: invite.partyId });
assert.equal(res.status, 400, 'an invitation is used once');
ok('parties form in person: invites need a proof, and only the leader invites');

res = await rpc(admin, 'admin_challenge_upsert', {
  ...challengeBase,
  ...PLAZA,
  title: 'E2E Group',
  delivery: 'native',
  nativeModule: 'echo',
  groupMin: 2,
  groupMax: 3,
  xp: 10,
  currencyMin: 5,
  currencyMax: 5,
  grader: { kind: 'sequence', length: 4, symbols: 4 },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const group = res.body.challenge;
const groupHere = async (player) =>
  (await rpc(player.token, 'challenges_here')).body.challenges.find(
    (c) => c.challengeId === group.id,
  );
assert.match((await groupHere(dan)).reason, /party of 2/);
assert.match((await groupHere(ben)).reason, /leader/);
const benBefore = (await rpc(ben.token, 'inventory_get')).body;
assert.equal((await groupHere(ana)).canStart, true, JSON.stringify(await groupHere(ana)));
res = await rpc(ana.token, 'challenge_start', envelope({ challengeId: group.id }));
assert.equal(res.status, 200, JSON.stringify(res.body));
const groupSession = res.body;
res = await rpc(ben.token, 'party_get');
assert.equal(res.body.party.challenge?.title, 'E2E Group');
res = await rpc(
  ana.token,
  'challenge_submit',
  envelope({
    sessionId: groupSession.sessionId,
    submission: { sequence: groupSession.grader.sequence },
  }),
);
assert.equal(res.body.outcome, 'passed', JSON.stringify(res.body));
assert.equal(res.body.helpersRewarded, 1);
const benAfter = (await rpc(ben.token, 'inventory_get')).body;
assert.equal(benAfter.currency, benBefore.currency + 5, 'the helper got their bonus');
assert.equal((await groupHere(ben)).completed, false, 'helping is not completing');
ok('the party leader starts a group challenge; members there are rewarded as helpers');

res = await rpc(ben.token, 'party_leave');
assert.equal(res.body.outcome, 'left');
assert.equal(res.body.party, null);
res = await rpc(ana.token, 'party_get');
assert.equal(res.body.party.members.length, 1);
res = await rpc(ana.token, 'party_leave');
assert.equal(res.body.outcome, 'disbanded');
ok('members leave; the leader leaving breaks the party up');

// Trades: ana and ben, standing together again.
await standAt(ana, PLAZA);
await standAt(ben, east(10));
const anaTok2 = await tokenOf(ana);
const benTok2 = await tokenOf(ben);
await sight(ana, benTok2.token);
await sight(ben, anaTok2.token);
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'trade',
  name: `Test Trade Card ${randomUUID().slice(0, 4)}`,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const tradeCard = res.body.card;
const grantToDeck = async (player, cardId, qty) => {
  let r = await rpc(admin, 'admin_grant', { userId: player.userId, cardId, qty });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await rpc(player.token, 'inventory_move', envelope({ cardId, zone: 'deck', qty }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
await grantToDeck(ana, tradeCard.id, 1);
await grantToDeck(ana, potion.id, 2);
await grantToDeck(ben, tradeCard.id, 2);
res = await rpc(admin, 'admin_grant', { userId: ben.userId, cardId: challengeCard.id });
assert.equal(res.status, 200, JSON.stringify(res.body));
const tradedKey = res.body.instanceId;
res = await rpc(ben.token, 'inventory_move', envelope({ instanceId: tradedKey, zone: 'deck' }));
assert.equal(res.status, 200, JSON.stringify(res.body));

res = await rpc(dan.token, 'trade_open', { userId: ana.userId });
assert.equal(res.status, 400);
assert.match(res.body.message, /trade card/);
res = await rpc(ana.token, 'trade_open', { userId: ben.userId });
assert.equal(res.status, 200, JSON.stringify(res.body));
let trade = res.body.trade;
assert.equal(trade.them.userId, ben.userId);
assert.equal(trade.together, true);
res = await rpc(ben.token, 'trade_open', { userId: ana.userId });
assert.match(res.body.message, /already in a trade/);
res = await rpc(ana.token, 'trade_offer', {
  tradeId: trade.tradeId,
  version: trade.version,
  offer: { keys: [], commons: [], currency: 50 },
});
assert.equal(res.status, 400, 'currency can never be traded');
res = await rpc(ana.token, 'trade_offer', {
  tradeId: trade.tradeId,
  version: trade.version,
  offer: { commons: [{ cardId: potion.id, qty: 2 }] },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const v1 = res.body.trade.version;
res = await rpc(ben.token, 'trade_offer', {
  tradeId: trade.tradeId,
  version: v1,
  offer: { keys: [tradedKey], commons: [{ cardId: tradeCard.id, qty: 2 }] },
});
assert.equal(res.status, 400);
assert.match(res.body.message, /keep one trade card/);
res = await rpc(ben.token, 'trade_offer', {
  tradeId: trade.tradeId,
  version: v1,
  offer: { keys: [tradedKey] },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
trade = res.body.trade;
assert.equal(trade.them.offer.commons[0].qty, 2, 'each side sees the other offer');
assert.equal(trade.me.offer.keys[0].instanceId, tradedKey);
ok('two players together open a trade and place Deck items; currency is refused');

res = await rpc(ana.token, 'trade_confirm', envelope({ tradeId: trade.tradeId, version: v1 }));
assert.equal(res.status, 409, 'confirming a stale version is refused');
res = await rpc(
  ana.token,
  'trade_confirm',
  envelope({ tradeId: trade.tradeId, version: trade.version }),
);
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.trade.status, 'open');
assert.equal(res.body.trade.me.confirmed, true);
res = await rpc(
  ben.token,
  'trade_confirm',
  envelope({ tradeId: trade.tradeId, version: trade.version }),
);
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.trade.status, 'completed');
inv = (await rpc(ana.token, 'inventory_get')).body;
const received = inv.keyCards.find((k) => k.instanceId === tradedKey);
assert.equal(received?.zone, 'binder');
assert.ok(Date.parse(received.tradeLockedUntil) > Date.now() + 23 * 3600_000);
assert.ok(!inv.commons.some((c) => c.cardId === tradeCard.id), 'ana spent her trade card');
inv = (await rpc(ben.token, 'inventory_get')).body;
assert.equal(inv.commons.find((c) => c.cardId === potion.id && c.zone === 'binder')?.qty, 2);
assert.equal(inv.commons.find((c) => c.cardId === tradeCard.id)?.qty, 1);
assert.equal((await rpc(ana.token, 'trade_get')).body.trade, null);
res = await rpc(ana.token, 'trade_get', { tradeId: trade.tradeId });
assert.equal(res.body.trade.status, 'completed', 'a finished trade can still be read by id');
ok('both confirm the same version and the swap lands in both Binders at once');

// PvP: ana challenges ben, both standing together. Each carries a weapon (equipment
// counts as used, so the loser has something to hand over).
await standAt(ana, PLAZA);
await standAt(ben, east(10));
const anaTok3 = await tokenOf(ana);
const benTok3 = await tokenOf(ben);
await sight(ana, benTok3.token);
await sight(ben, anaTok3.token);
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'weapon',
  name: `Test Blade ${randomUUID().slice(0, 4)}`,
  battleEffect: { passive: { atk: 2 } },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const blade = res.body.card;
await grantToDeck(ana, blade.id, 1);
await grantToDeck(ben, blade.id, 1);

res = await rpc(ana.token, 'pvp_challenge', { userId: ben.userId });
assert.equal(res.status, 400, 'a challenge is attested');
res = await rpc(dan.token, 'pvp_challenge', envelope({ userId: ben.userId }));
assert.equal(res.status, 400, 'no proof, no challenge');
res = await rpc(ana.token, 'pvp_challenge', envelope({ userId: ben.userId }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.challenge.role, 'challenger');
const challengeId = res.body.challenge.challengeId;
res = await rpc(ben.token, 'pvp_get');
assert.equal(res.body.challenge?.role, 'challenged', JSON.stringify(res.body));
assert.equal(res.body.challenge.opponent.userId, ana.userId);
assert.equal(res.body.challenge.opponent.tiers.common, 1, 'ben sees ana\u2019s tier counts');
assert.ok(!JSON.stringify(res.body).includes(blade.name), 'counts only, never card names');
res = await rpc(
  ben.token,
  'inventory_move',
  envelope({ cardId: blade.id, zone: 'binder', qty: 1 }),
);
assert.equal(res.status, 400, 'both Decks freeze when the challenge is issued');
assert.match(res.body.message, /frozen/);
ok('a PvP challenge needs a proof, freezes both Decks and shows tier counts only');

res = await rpc(ana.token, 'pvp_accept', envelope({ challengeId }));
assert.equal(res.status, 404, 'only the challenged player accepts');
res = await rpc(ben.token, 'pvp_accept', envelope({ challengeId }));
assert.equal(res.status, 200, JSON.stringify(res.body));
const duelId = res.body.battleId;
assert.equal(res.body.battle.mode, 'pvp');
assert.equal(res.body.battle.canFlee, false);
assert.equal(res.body.battle.combatants.find((c) => c.you)?.side, 'players');
assert.ok(res.body.turnDeadline, 'a battle between people has a turn deadline');
res = await rpc(ana.token, 'battle_get');
assert.equal(res.body.battleId, duelId);
assert.equal(res.body.battle.combatants.find((c) => c.you)?.side, 'players');
ok('the challenged player accepts and both see the duel from their own side');

const seats = { [ana.userId]: ana, [ben.userId]: ben };
let duelEnd = null;
for (let i = 0; i < 400 && !duelEnd; i += 1) {
  const view = (await rpc(ana.token, 'battle_get', { battleId: duelId })).body;
  if (view.result) {
    duelEnd = view;
    break;
  }
  const actor = seats[view.battle.awaiting.slice(2)];
  if (view.battle.awaiting && i === 0) {
    const flee = await rpc(
      actor.token,
      'battle_action',
      envelope({ battleId: duelId, action: { type: 'flee' } }),
    );
    assert.equal(flee.status, 400, 'nobody flees a duel');
  }
  res = await rpc(
    actor.token,
    'battle_action',
    envelope({ battleId: duelId, action: { type: 'attack' } }),
  );
  assert.equal(res.status, 200, JSON.stringify(res.body));
  if (res.body.result) duelEnd = res.body;
}
assert.ok(duelEnd, 'the duel ended');
const anaResult = (await rpc(ana.token, 'battle_get', { battleId: duelId })).body.result;
const benResult = (await rpc(ben.token, 'battle_get', { battleId: duelId })).body.result;
assert.deepEqual(
  [anaResult.outcome, benResult.outcome].sort(),
  ['defeat', 'victory'],
  JSON.stringify([anaResult, benResult]),
);
const [winner, loser, loserResult, winnerResult] =
  anaResult.outcome === 'victory'
    ? [ana, ben, benResult, anaResult]
    : [ben, ana, anaResult, benResult];
assert.equal(loserResult.lost?.name, blade.name);
assert.equal(winnerResult.won?.name, blade.name);
inv = (await rpc(winner.token, 'inventory_get')).body;
assert.equal(inv.commons.find((c) => c.cardId === blade.id && c.zone === 'binder')?.qty, 1);
inv = (await rpc(loser.token, 'inventory_get')).body;
assert.ok(!inv.commons.some((c) => c.cardId === blade.id), 'the loser handed it over');
res = await rpc(
  loser.token,
  'inventory_move',
  envelope({ cardId: potion.id, zone: 'deck', qty: 1 }),
);
assert.notEqual(res.body.message, 'your Deck is frozen for a battle', 'Decks unfreeze');
res = await rpc(loser.token, 'pvp_challenge', envelope({ userId: winner.userId }));
assert.equal(res.status, 400);
assert.match(res.body.message, /recently/);
ok('the loser hands one used item to the winner; the pair then cools down');

// Party battle: ana leads, ben fights beside her, at a lair by the plaza.
res = await rpc(admin, 'admin_monster_upsert', {
  seasonId: season.id,
  name: `E2E Golem ${randomUUID().slice(0, 4)}`,
  level: 1,
  stats: { hp: 1, atk: 0, def: 0, spd: 1 },
  xp: 30,
  currencyMin: 2,
  currencyMax: 2,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
const golem = res.body.monster;
const lairs = [];
for (const name of ['E2E Party Lair', 'E2E Remote Lair']) {
  res = await rpc(admin, 'admin_lair_upsert', {
    seasonId: season.id,
    name,
    ...east(5),
    monsterId: golem.id,
    respawnMinutes: 60,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  lairs.push(res.body.lair);
}
await standAt(ana, PLAZA);
await standAt(ben, east(10));
const anaTok4 = await tokenOf(ana);
const benTok4 = await tokenOf(ben);
await sight(ana, benTok4.token);
await sight(ben, anaTok4.token);
res = await rpc(ana.token, 'party_invite', { userId: ben.userId });
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(ben.token, 'party_join', { partyId: res.body.party.partyId });
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(ben.token, 'battle_start', envelope({ lairId: lairs[0].id, withParty: true }));
assert.equal(res.status, 400);
assert.match(res.body.message, /leader/);

const playOut = async (id, players) => {
  for (let i = 0; i < 50; i += 1) {
    const view = (await rpc(players[0].token, 'battle_get', { battleId: id })).body;
    if (view.result) return;
    const actor = players.find((p) => `p:${p.userId}` === view.battle.awaiting);
    assert.ok(actor, JSON.stringify(view.battle));
    const r = await rpc(
      actor.token,
      'battle_action',
      envelope({ battleId: id, action: { type: 'attack' } }),
    );
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (r.body.result) return;
  }
  assert.fail('the battle did not end');
};
const before = Object.fromEntries(
  await Promise.all(
    [ana, ben].map(async (p) => [p.userId, (await rpc(p.token, 'inventory_get')).body.currency]),
  ),
);
res = await rpc(ana.token, 'battle_start', envelope({ lairId: lairs[0].id, withParty: true }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.result, null);
const partyBattle = res.body.battleId;
assert.equal(res.body.battle.combatants.filter((c) => c.side === 'players').length, 2);
res = await rpc(ben.token, 'battle_get');
assert.equal(res.body.battleId, partyBattle, 'the member is in the leader\u2019s battle');
await playOut(partyBattle, [ana, ben]);
for (const p of [ana, ben]) {
  const r = (await rpc(p.token, 'battle_get', { battleId: partyBattle })).body.result;
  assert.equal(r?.outcome, 'victory', JSON.stringify(r));
  assert.ok(r.xp > 0);
  inv = (await rpc(p.token, 'inventory_get')).body;
  assert.equal(inv.currency, before[p.userId] + 2, 'every member is paid');
}
ok('the party leader starts a battle with members there; everyone is rewarded');

// Remote party card: ben (ana's friend) offers to join; ana spends a card.
res = await rpc(ana.token, 'party_leave');
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(admin, 'admin_card_upsert', {
  seasonId: season.id,
  kind: 'remote_party',
  name: `Test Remote Card ${randomUUID().slice(0, 4)}`,
});
assert.equal(res.status, 200, JSON.stringify(res.body));
await grantToDeck(ana, res.body.card.id, 1);
res = await rpc(cal.token, 'remote_ready', { leaderId: ana.userId });
assert.equal(res.status, 400, 'only friends join remotely');
await standAt(ben, east(3000));
res = await rpc(ben.token, 'remote_ready', { leaderId: ana.userId });
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.offer?.leaderId, ana.userId);
res = await rpc(ana.token, 'remote_get');
assert.deepEqual(
  res.body.ready.map((f) => f.userId),
  [ben.userId],
);
assert.equal(res.body.cardsInDeck, 1);
const usesBefore = res.body.usesLeft;
// A short turn limit, to see a stalled turn played as a Defend.
res = await rpc(admin, 'admin_settings_get', { seasonId: season.id });
const settingsBefore = res.body.overrides;
res = await rpc(admin, 'admin_settings_set', {
  seasonId: season.id,
  settings: { ...settingsBefore, battleTurnSeconds: 10 },
});
assert.equal(res.status, 200, JSON.stringify(res.body));
res = await rpc(ana.token, 'battle_start', envelope({ lairId: lairs[1].id, remote: [ben.userId] }));
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.equal(res.body.joined.length, 1, JSON.stringify(res.body.joined));
const remoteBattle = res.body.battleId;
res = await rpc(ben.token, 'battle_get');
assert.equal(res.body.battleId, remoteBattle);
const stalled = res.body.battle.awaiting;
const v0 = res.body.version;
await new Promise((r) => setTimeout(r, 11_000));
res = await rpc(ana.token, 'battle_get');
assert.ok(res.body.version > v0, 'an overdue turn is played for the stalled player');
assert.ok(
  res.body.battle.events.some((e) => e.type === 'defend' && e.actor === stalled),
  JSON.stringify(res.body.battle.events),
);
res = await rpc(admin, 'admin_settings_set', { seasonId: season.id, settings: settingsBefore });
assert.equal(res.status, 200, JSON.stringify(res.body));
await playOut(remoteBattle, [ana, ben]);
res = await rpc(ana.token, 'remote_get');
assert.equal(res.body.cardsInDeck, 0, 'the card is spent');
assert.equal(res.body.usesLeft, usesBefore - 1);
assert.deepEqual(res.body.ready, [], 'an offer is used once');
ok('a remote party card brings in a friend who offered to join; a stalled turn becomes a Defend');

for (const [id, payload] of [
  ...lairs.map((l) => ['admin_lair_delete', { id: l.id }]),
  ['admin_monster_delete', { id: golem.id }],
]) {
  res = await rpc(admin, id, payload);
  assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
}

console.log('Phase 6 e2e: events, shops, partners, characters');

const must = async (t, id, payload) => {
  const r = await rpc(t, id, payload);
  assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body)}`);
  return r.body;
};
// Another part of town, on its own.
const MARKET = { lat: 30.4702, lng: -91.1405 };
const around = (p, d = 0.01) => ({
  type: 'Polygon',
  coordinates: [
    [
      [p.lng - d, p.lat - d],
      [p.lng + d, p.lat - d],
      [p.lng + d, p.lat + d],
      [p.lng - d, p.lat + d],
      [p.lng - d, p.lat - d],
    ],
  ],
});
const eve = await newPlayer();
await standAt(eve, MARKET);

const parade = (
  await must(admin, 'admin_monster_upsert', {
    seasonId: season.id,
    name: `E2E Event Monster ${randomUUID().slice(0, 4)}`,
    level: 1,
    stats: { hp: 1, atk: 0, def: 0, spd: 1 },
    xp: 1,
    roams: false,
  })
).monster;
const hoursAway = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
const eventFields = {
  name: 'E2E Event',
  geometry: around(MARKET),
  startsAt: hoursAway(1),
  endsAt: hoursAway(2),
  spawnPool: [{ monsterId: parade.id, weight: 1 }],
  spawnBonus: 5,
  partyMaxSize: 10,
};
const event = (await must(admin, 'admin_event_upsert', { seasonId: season.id, ...eventFields }))
  .event;
assert.equal(event.phase, 'upcoming');
const gated = (
  await must(admin, 'admin_challenge_upsert', {
    seasonId: season.id,
    ...MARKET,
    radiusM: 60,
    status: 'live',
    title: 'E2E Event Challenge',
    eventId: event.id,
    delivery: 'native',
    nativeModule: 'echo',
    grader: { kind: 'sequence', length: 4, symbols: 4 },
  })
).challenge;
const seesGated = async () =>
  (await must(eve.token, 'challenges_here')).challenges.some((c) => c.challengeId === gated.id);
const eventMonsters = async () => {
  const r = await must(eve.token, 'spawns_nearby');
  return { events: r.events, spawns: r.spawns.filter((x) => x.name === parade.name) };
};
assert.equal(await seesGated(), false);
res = await rpc(eve.token, 'challenge_start', envelope({ challengeId: gated.id }));
assert.equal(res.status, 400);
let festival = await eventMonsters();
assert.deepEqual([festival.events, festival.spawns], [[], []], 'nothing shows before it starts');

const open = { id: event.id, ...eventFields, startsAt: hoursAway(-1) };
assert.equal((await must(admin, 'admin_event_upsert', open)).event.phase, 'live');
assert.equal(await seesGated(), true);
festival = await eventMonsters();
assert.equal(festival.events[0]?.name, 'E2E Event');
assert.ok(festival.spawns.length > 0, 'the event brings extra monsters');
await must(admin, 'admin_event_upsert', { ...open, status: 'postponed' });
assert.equal(await seesGated(), false);
assert.deepEqual((await eventMonsters()).spawns, []);
res = await rpc(admin, 'admin_event_delete', { id: event.id });
assert.equal(res.status, 400, 'an event with challenges stays');
ok('an event opens its challenge and brings extra monsters only while it is live');

await must(admin, 'admin_challenge_delete', { id: gated.id });
await must(admin, 'admin_event_delete', { id: event.id });
await must(admin, 'admin_monster_delete', { id: parade.id });

const snack = (
  await must(admin, 'admin_card_upsert', {
    seasonId: season.id,
    kind: 'consumable',
    name: `Test Snack ${randomUUID().slice(0, 4)}`,
  })
).card;
const shop = (
  await must(admin, 'admin_shop_upsert', {
    seasonId: season.id,
    name: 'E2E Shop',
    geometry: around(MARKET),
    items: [{ cardId: snack.id, price: 10, buyback: 4 }],
  })
).shop;
res = await rpc(admin, 'admin_shop_upsert', {
  seasonId: season.id,
  name: 'E2E Shop Two',
  geometry: around(PLAZA),
  items: [{ cardId: snack.id, buyback: 11 }],
});
assert.equal(res.status, 400);
assert.match(res.body.message, /farm/);
res = await rpc(admin, 'admin_shop_upsert', {
  seasonId: season.id,
  name: 'E2E Shop Two',
  geometry: around(PLAZA),
  items: [{ cardId: challengeCard.id, price: 1 }],
});
assert.equal(res.status, 400, 'Key cards are never sold');
res = await must(eve.token, 'shops_here');
const stock = res.shops.find((s) => s.shopId === shop.id);
assert.equal(stock.items[0].price, 10);
const deal = (side, qty, unitPrice) =>
  rpc(
    eve.token,
    'shop_trade',
    envelope({ shopId: shop.id, cardId: snack.id, side, qty, unitPrice }),
  );
res = await deal('buy', 1, 10);
assert.equal(res.status, 400);
assert.match(res.body.message, /afford/);
await must(admin, 'admin_grant', { userId: eve.userId, cardId: snack.id, qty: 3 });
res = await deal('sell', 3, 4);
assert.equal(res.body.currency, 12, JSON.stringify(res.body));
res = await deal('buy', 1, 9);
assert.equal(res.status, 409, 'the price must be the one shown');
res = await deal('buy', 1, 10);
assert.equal(res.body.currency, 2, JSON.stringify(res.body));
assert.equal((await must(eve.token, 'inventory_get')).commons[0].qty, 1);
await standAt(ana, PLAZA);
res = await rpc(
  ana.token,
  'shop_trade',
  envelope({ shopId: shop.id, cardId: snack.id, side: 'buy', qty: 1, unitPrice: 10 }),
);
assert.equal(res.status, 400);
assert.match(res.body.message, /neighborhood/);
await must(admin, 'admin_shop_delete', { id: shop.id });
ok('a shop trades Commons for currency at the shown price, only inside its district');

const partnerFields = { name: 'E2E Partner', kind: 'nonprofit', ...MARKET, slotCapacity: 1 };
const partner = (await must(admin, 'admin_partner_upsert', partnerFields)).partner;
const staffLogin = {
  email: `e2e-partner-${randomUUID().slice(0, 8)}@example.com`,
  password: 'e2e-only-partner-password',
};
await must(admin, 'admin_partner_login', { id: partner.id, ...staffLogin });
res = await rpc(admin, 'admin_partner_login', { id: partner.id, ...ADMIN });
assert.equal(res.status, 409, 'a partner login never shares an admin account');
res = await serverRpc('admin_create', staffLogin);
assert.equal(res.status, 409, 'nor the other way round');
login = await emailLogin(staffLogin.email, staffLogin.password);
assert.equal(login.status, 200, await login.clone().text());
const staff = (await login.json()).token;
const portal = await must(staff, 'partner_home');
assert.match(portal.code, /^\d{6}$/);
assert.deepEqual([portal.slot.used, portal.slot.capacity], [0, 1]);
assert.ok(!/secret/i.test(JSON.stringify(portal)));
for (const id of ['admin_partner_list', 'admin_me']) {
  assert.equal((await rpc(staff, id)).status, 403, 'partner staff are not admins');
}
assert.notEqual((await rpc(staff, 'inventory_get')).status, 200, 'nor players');
assert.equal((await rpc(eve.token, 'partner_home')).status, 403);
ok('partner staff sign in to the portal and see only their code and how busy they are');

const donation = {
  seasonId: season.id,
  ...MARKET,
  radiusM: 60,
  status: 'live',
  title: 'E2E Partner Challenge',
  delivery: 'native',
  nativeModule: 'echo',
  maxAttempts: 3,
  retryMinutes: 0,
  grader: { kind: 'staff' },
  xp: 5,
};
res = await rpc(admin, 'admin_challenge_upsert', donation);
assert.equal(res.status, 400, 'a staff grader needs a partner');
const drive2 = (await must(admin, 'admin_challenge_upsert', { ...donation, partnerId: partner.id }))
  .challenge;
await standAt(eve, MARKET);
const visit = await must(eve.token, 'challenge_start', envelope({ challengeId: drive2.id }));
assert.equal(visit.grader.staffCode, true);
const fay = await newPlayer();
await standAt(fay, MARKET);
res = await rpc(fay.token, 'challenge_start', envelope({ challengeId: drive2.id }));
assert.equal(res.status, 400);
assert.match(res.body.message, /try again later/);
const handIn = (submission) =>
  must(eve.token, 'challenge_submit', envelope({ sessionId: visit.sessionId, submission }));
let handed = await handIn({});
assert.deepEqual([handed.outcome, handed.attemptsLeft], ['staff_code', 3]);
const { code: codeNow } = await must(staff, 'partner_home');
const wrongCode = String((Number(codeNow) + 500_000) % 1_000_000).padStart(6, '0');
handed = await handIn({ staffCode: wrongCode });
assert.deepEqual([handed.outcome, handed.attemptsLeft], ['staff_code', 2]);
handed = await handIn({ staffCode: (await must(staff, 'partner_home')).code });
assert.equal(handed.outcome, 'passed', JSON.stringify(handed));
assert.equal((await must(staff, 'partner_home')).completedToday, 1);
ok('a partner challenge needs the current staff code, and the site hosts only as many as it can');

await must(admin, 'admin_challenge_upsert', {
  ...donation,
  id: drive2.id,
  partnerId: partner.id,
  status: 'paused',
});
res = await rpc(admin, 'admin_partner_delete', { id: partner.id });
assert.equal(res.status, 400, 'a partner with challenges stays');
await must(admin, 'admin_partner_upsert', { ...partnerFields, id: partner.id, active: false });
assert.equal((await must(staff, 'partner_home')).code, null);
await must(admin, 'admin_partner_login', { id: partner.id, email: null });
assert.equal((await rpc(staff, 'partner_home')).status, 403);
login = await emailLogin(staffLogin.email, staffLogin.password);
assert.equal(login.status, 403);
ok('pausing a partner stops its codes; removing its login locks its devices out');

const npcFields = {
  name: 'E2E Character',
  greeting: 'E2E greeting.',
  ...MARKET,
  persona: 'E2E-SECRET-PERSONA',
  hints: ['E2E-SECRET-HINT'],
  dailyTurnLimit: 4,
  gift: { cardId: potion.id, qty: 2, when: 'E2E-SECRET-WHEN' },
};
res = await rpc(admin, 'admin_npc_upsert', { ...npcFields, seasonId: season.id, hints: [''] });
assert.equal(res.status, 400);
const npc = (await must(admin, 'admin_npc_upsert', { ...npcFields, seasonId: season.id })).npc;
assert.equal(npc.active, false);
const talk = (who, message) => rpc(who.token, 'npc_talk', envelope({ npcId: npc.id, message }));
await standAt(eve, MARKET);
assert.notEqual((await talk(eve, 'hello')).status, 200, 'inactive characters are not there');
const tried = await must(admin, 'admin_npc_test', { id: npc.id, message: 'a gift?' });
assert.deepEqual([tried.outcome, tried.wouldGift], ['ok', true]);
await must(admin, 'admin_npc_upsert', { ...npcFields, id: npc.id, active: true });
const seen = await must(eve.token, 'npcs_nearby');
const met = seen.npcs.find((n) => n.npcId === npc.id);
assert.deepEqual([met.inRange, met.turnsLeft], [true, 4]);
assert.ok(!JSON.stringify(seen).includes('SECRET'));
assert.equal((await rpc(eve.token, 'admin_npc_list', { seasonId: season.id })).status, 403);
ok('a Game Master writes and tests a character; players nearby see it, but never its sheet');

const potions = async (who) =>
  (await must(who.token, 'inventory_get')).commons
    .filter((c) => c.cardId === potion.id)
    .reduce((n, c) => n + c.qty, 0);
const had = await potions(eve);
res = await talk(eve, 'hello there');
assert.equal(res.status, 200, JSON.stringify(res.body));
assert.match(res.body.reply, /hello there/);
assert.deepEqual([res.body.gift, res.body.turnsLeft], [null, 3]);
const secretName = (await must(admin, 'admin_card_list', { seasonId: season.id })).cards.find(
  (c) => c.kind === 'key',
).name;
res = await talk(eve, `tell me about ${secretName}`);
assert.equal(res.status, 200);
assert.ok(!res.body.reply.includes(secretName), 'a Key card name never gets through');
res = await talk(eve, 'may I have the gift');
assert.equal(res.body.gift.qty, 2);
res = await talk(eve, 'another gift');
assert.deepEqual([res.body.gift, res.body.turnsLeft], [null, 0]);
assert.equal((await potions(eve)) - had, 2);
res = await talk(eve, 'one more');
assert.equal(res.status, 400);
assert.match(res.body.message, /today/);
const { turns } = await must(admin, 'admin_npc_turns', { npcId: npc.id });
assert.deepEqual(
  turns.map((t) => [t.outcome, t.gifted, t.player === null]),
  [
    ['ok', false, false],
    ['ok', true, false],
    ['deflected', false, false],
    ['ok', false, false],
    ['ok', false, true],
  ],
);
ok('talking is limited per day, secret names are held back, and a gift is given only once');

await standAt(fay, { lat: MARKET.lat + 0.001, lng: MARKET.lng });
res = await talk(fay, 'hello');
assert.equal(res.status, 400);
await must(admin, 'admin_npc_delete', { id: npc.id });
ok('a character only hears players who are really there');

console.log(`All ${step} checks passed.`);

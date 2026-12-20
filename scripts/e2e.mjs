#!/usr/bin/env node
// End-to-end check of the Phase 1-3 server flow against a running local stack
// (`npm run dev:up`). Uses only dev-mode features: device auth, console SMS
// (code 000000) and ATTEST_MODE=off.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';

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

console.log(`All ${step} checks passed.`);

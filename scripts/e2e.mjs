#!/usr/bin/env node
// End-to-end check of the Phase 1 server flow against a running local stack
// (`npm run dev:up`). Uses only dev-mode features: device auth, console SMS
// (code 000000) and ATTEST_MODE=off.
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';

const HOST = process.env.NAKAMA_HOST ?? 'http://127.0.0.1:7350';
const SERVER_KEY = process.env.NAKAMA_SERVER_KEY ?? 'defaultkey';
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

console.log('Phase 1 e2e');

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

console.log(`All ${step} checks passed.`);

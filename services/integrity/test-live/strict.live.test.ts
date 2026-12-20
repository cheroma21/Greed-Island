// Strict App Attest end to end: Nakama (ATTEST_MODE=strict) -> integrity service ->
// Postgres, with a throwaway CA standing in for Apple's root. Restarts the local stack
// with docker-compose.strict.yml, then restores the normal dev stack.

import { execFileSync } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildAssertion,
  buildAttestation,
  createDeviceKey,
  createTestCa,
  type TestCa,
  type TestKey,
} from '../test/fixtures';

const ROOT = resolve(__dirname, '../../..');
const HOST = 'http://127.0.0.1:7350';
const trustDir = mkdtempSync(join(tmpdir(), 'strict-trust-'));
const compose = (...args: string[]) =>
  execFileSync(
    'docker',
    ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.strict.yml', ...args],
    {
      cwd: ROOT,
      env: { ...process.env, STRICT_TRUST_DIR: trustDir },
      stdio: 'pipe',
    },
  );

let ca: TestCa;
let key: TestKey;
let token = '';

async function rpc(id: string, payload: unknown) {
  const res = await fetch(`${HOST}/v2/rpc/${id}?unwrap`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
}

function signedEnvelope(body: Record<string, unknown>, counter: number) {
  const bodyText = JSON.stringify({ ts: Date.now(), nonce: randomUUID(), ...body });
  return {
    body: bodyText,
    keyId: key.keyId,
    assertion: buildAssertion(key, Buffer.from(bodyText), counter),
  };
}

const sampleNow = () => [{ lat: 30.4515, lng: -91.1871, accuracy: 8, ts: Date.now() - 1000 }];

beforeAll(async () => {
  ca = createTestCa();
  key = createDeviceKey(ca, 'phone');
  writeFileSync(join(trustDir, 'root.pem'), ca.rootPem);
  compose('up', '-d', '--wait', '--force-recreate', 'integrity', 'nakama');

  const auth = await fetch(`${HOST}/v2/account/authenticate/device?create=true`, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from('defaultkey:').toString('base64') },
    body: JSON.stringify({ id: `strict-${randomUUID()}` }),
  });
  token = ((await auth.json()) as { token: string }).token;
  const phone = `(225) ${randomInt(200, 999)}-${String(randomInt(0, 10000)).padStart(4, '0')}`;
  expect((await rpc('phone_start', { phone })).status).toBe(200);
  expect((await rpc('phone_confirm', { phone, code: '000000' })).status).toBe(200);
});

afterAll(() => {
  // Back to the normal dev stack (ATTEST_MODE=off).
  execFileSync(
    'docker',
    ['compose', 'up', '-d', '--wait', '--force-recreate', 'integrity', 'nakama'],
    {
      cwd: ROOT,
      stdio: 'pipe',
    },
  );
});

describe('strict App Attest', () => {
  it('requires attestation before gameplay requests are accepted', async () => {
    const account = await rpc('account_get', {});
    expect(account.body).toMatchObject({ attestationRequired: true, attested: false });

    const unsigned = await rpc('location_report', {
      body: JSON.stringify({ ts: Date.now(), nonce: randomUUID(), samples: sampleNow() }),
    });
    expect(unsigned.status).toBe(403);
    expect(unsigned.body.message).toMatch(/must be signed/);
  });

  it('rejects an attestation for a different challenge, then accepts a valid one once', async () => {
    const { body: c1 } = await rpc('attest_challenge', {});
    const wrong = await rpc('attest_register', {
      keyId: key.keyId,
      attestation: buildAttestation(ca, key, 'not-the-challenge'),
      challenge: c1.challenge,
    });
    expect(wrong.status).toBe(403);

    const { body: c2 } = await rpc('attest_challenge', {});
    const attestation = buildAttestation(ca, key, c2.challenge as string);
    const ok = await rpc('attest_register', {
      keyId: key.keyId,
      attestation,
      challenge: c2.challenge,
    });
    expect(ok).toEqual({ status: 200, body: { attested: true } });

    const reused = await rpc('attest_register', {
      keyId: key.keyId,
      attestation,
      challenge: c2.challenge,
    });
    expect(reused.status).toBe(400);
    expect(reused.body.message).toMatch(/challenge expired/);

    expect((await rpc('account_get', {})).body).toMatchObject({ attested: true });
  });

  it('accepts signed requests and rejects replays and tampering', async () => {
    const first = signedEnvelope({ samples: sampleNow() }, 1);
    const accepted = await rpc('location_report', first);
    expect(accepted.status).toBe(200);
    expect(accepted.body.accepted).toBe(1);

    const replay = await rpc('location_report', first);
    expect(replay.status).toBe(403);

    const signed = signedEnvelope({ samples: sampleNow() }, 2);
    const tampered = { ...signed, body: signed.body.replace('30.4515', '30.4999') };
    expect((await rpc('location_report', tampered)).status).toBe(403);

    const next = await rpc('location_report', signedEnvelope({ samples: sampleNow() }, 3));
    expect(next.status).toBe(200);
  });
});

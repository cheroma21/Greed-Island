import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIntegrityServer } from '../src/server';
import {
  buildAssertion,
  buildAttestation,
  createDeviceKey,
  createTestCa,
  TEST_APP_ID,
} from './fixtures';

const token = 'test-token';
const ca = createTestCa();
const key = createDeviceKey(ca, 'srv');
const server = createIntegrityServer(
  { token, identity: { appId: TEST_APP_ID, rootCaPem: ca.rootPem, allowDevelopment: false } },
  { ...console, error: () => {} },
);
const unconfigured = createIntegrityServer({ token, identity: null });
let base = '';
let baseUnconfigured = '';

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => unconfigured.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  baseUnconfigured = `http://127.0.0.1:${(unconfigured.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  unconfigured.close();
});

async function post(url: string, body: unknown, auth = token) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('integrity server', () => {
  it('reports health without auth', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(await res.json()).toEqual({ ok: true, configured: true });
  });

  it('requires the bearer token', async () => {
    const res = await post(`${base}/v1/attestation/verify`, {}, 'wrong');
    expect(res.status).toBe(401);
  });

  it('verifies an attestation then an assertion end to end', async () => {
    const challenge = 'c-1';
    const att = await post(`${base}/v1/attestation/verify`, {
      keyId: key.keyId,
      attestation: buildAttestation(ca, key, challenge),
      challenge,
    });
    expect(att.status).toBe(200);
    const clientData = Buffer.from('{"ts":1,"nonce":"abcdefgh"}');
    const asr = await post(`${base}/v1/assertion/verify`, {
      publicKeyPem: att.body.publicKeyPem,
      signCount: 0,
      assertion: buildAssertion(key, clientData, 1),
      clientData: clientData.toString('base64'),
    });
    expect(asr).toEqual({ status: 200, body: { signCount: 1 } });
  });

  it('answers 400 with a reason for a bad attestation', async () => {
    const res = await post(`${base}/v1/attestation/verify`, {
      keyId: key.keyId,
      attestation: buildAttestation(ca, key, 'c-2'),
      challenge: 'different',
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/nonce/);
  });

  it('answers 400 for missing fields and 503 when unconfigured', async () => {
    expect((await post(`${base}/v1/assertion/verify`, { signCount: 0 })).status).toBe(400);
    const res = await post(`${baseUnconfigured}/v1/attestation/verify`, {
      keyId: 'a',
      attestation: 'b',
      challenge: 'c',
    });
    expect(res.status).toBe(503);
  });
});

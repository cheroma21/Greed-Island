import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { verifyAssertion, verifyAttestation, type AppIdentity } from '../src/appattest';
import {
  buildAssertion,
  buildAttestation,
  createDeviceKey,
  createTestCa,
  TEST_APP_ID,
  type TestCa,
  type TestKey,
} from './fixtures';

let ca: TestCa;
let otherCa: TestCa;
let key: TestKey;
let identity: AppIdentity;
const challenge = 'server-challenge-abc123';

beforeAll(() => {
  ca = createTestCa();
  otherCa = createTestCa();
  key = createDeviceKey(ca, 'device');
  identity = { appId: TEST_APP_ID, rootCaPem: ca.rootPem, allowDevelopment: false };
});

describe('verifyAttestation', () => {
  it('accepts a valid production attestation and returns the key', () => {
    const attestation = buildAttestation(ca, key, challenge);
    const result = verifyAttestation({ keyId: key.keyId, attestation, challenge }, identity);
    expect(result.environment).toBe('production');
    expect(result.publicKeyPem).toContain('BEGIN PUBLIC KEY');
    expect(Buffer.from(result.receipt, 'base64').toString()).toBe('test-receipt');
  });

  it('rejects development attestations unless allowed', () => {
    const attestation = buildAttestation(ca, key, challenge, { aaguid: 'development' });
    expect(() => verifyAttestation({ keyId: key.keyId, attestation, challenge }, identity)).toThrow(
      /development attestations/,
    );
    const ok = verifyAttestation(
      { keyId: key.keyId, attestation, challenge },
      { ...identity, allowDevelopment: true },
    );
    expect(ok.environment).toBe('development');
  });

  it('rejects a different challenge', () => {
    const attestation = buildAttestation(ca, key, challenge);
    expect(() =>
      verifyAttestation({ keyId: key.keyId, attestation, challenge: 'other' }, identity),
    ).toThrow(/nonce does not match/);
  });

  it('rejects a chain that does not lead to the trusted root', () => {
    const otherKey = createDeviceKey(otherCa, 'other');
    const attestation = buildAttestation(otherCa, otherKey, challenge);
    expect(() =>
      verifyAttestation({ keyId: otherKey.keyId, attestation, challenge }, identity),
    ).toThrow(/Apple root/);
  });

  it('rejects a keyId that is not the credential key', () => {
    const attestation = buildAttestation(ca, key, challenge);
    const wrongKeyId = createHash('sha256').update('nope').digest('base64');
    expect(() =>
      verifyAttestation({ keyId: wrongKeyId, attestation, challenge }, identity),
    ).toThrow(/keyId does not match/);
  });

  it('rejects another app id', () => {
    const attestation = buildAttestation(ca, key, challenge, { appId: 'OTHER.app' });
    expect(() => verifyAttestation({ keyId: key.keyId, attestation, challenge }, identity)).toThrow(
      /different app/,
    );
  });

  it('rejects a non-zero counter and unknown aaguid', () => {
    const counted = buildAttestation(ca, key, challenge, { counter: 1 });
    expect(() =>
      verifyAttestation({ keyId: key.keyId, attestation: counted, challenge }, identity),
    ).toThrow(/counter must be 0/);
    const weird = buildAttestation(ca, key, challenge, { aaguid: Buffer.alloc(16) });
    expect(() =>
      verifyAttestation({ keyId: key.keyId, attestation: weird, challenge }, identity),
    ).toThrow(/unknown App Attest environment/);
  });

  it('rejects expired certificates', () => {
    const attestation = buildAttestation(ca, key, challenge);
    const future = new Date(Date.now() + 10 * 24 * 3600 * 1000);
    expect(() =>
      verifyAttestation({ keyId: key.keyId, attestation, challenge }, identity, future),
    ).toThrow(/expired/);
  });

  it('rejects garbage', () => {
    expect(() =>
      verifyAttestation({ keyId: key.keyId, attestation: 'AAAA', challenge }, identity),
    ).toThrow(/CBOR/);
  });
});

describe('verifyAssertion', () => {
  let publicKeyPem: string;
  const body = Buffer.from(JSON.stringify({ ts: 1, nonce: 'n-123456789' }));

  beforeAll(() => {
    const attestation = buildAttestation(ca, key, challenge);
    publicKeyPem = verifyAttestation(
      { keyId: key.keyId, attestation, challenge },
      identity,
    ).publicKeyPem;
  });

  it('accepts a signed assertion with an increased counter', () => {
    const assertion = buildAssertion(key, body, 5);
    const res = verifyAssertion(
      { publicKeyPem, signCount: 4, assertion, clientData: body.toString('base64') },
      identity,
    );
    expect(res.signCount).toBe(5);
  });

  it('rejects a replayed counter', () => {
    const assertion = buildAssertion(key, body, 5);
    expect(() =>
      verifyAssertion(
        { publicKeyPem, signCount: 5, assertion, clientData: body.toString('base64') },
        identity,
      ),
    ).toThrow(/did not increase/);
  });

  it('rejects tampered client data', () => {
    const assertion = buildAssertion(key, body, 6);
    const tampered = Buffer.from(JSON.stringify({ ts: 1, nonce: 'n-tampered!' }));
    expect(() =>
      verifyAssertion(
        { publicKeyPem, signCount: 0, assertion, clientData: tampered.toString('base64') },
        identity,
      ),
    ).toThrow(/signature is invalid/);
  });

  it('rejects a signature from another key', () => {
    const other = createDeviceKey(ca, 'intruder');
    const assertion = buildAssertion(other, body, 7);
    expect(() =>
      verifyAssertion(
        { publicKeyPem, signCount: 0, assertion, clientData: body.toString('base64') },
        identity,
      ),
    ).toThrow(/signature is invalid/);
  });

  it('rejects another app id', () => {
    const assertion = buildAssertion(key, body, 8, 'OTHER.app');
    expect(() =>
      verifyAssertion(
        { publicKeyPem, signCount: 0, assertion, clientData: body.toString('base64') },
        identity,
      ),
    ).toThrow(/different app/);
  });
});

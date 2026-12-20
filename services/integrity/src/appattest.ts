// Server-side verification of Apple App Attest, following Apple's "Validating apps
// that connect to your server" (DeviceCheck documentation).

import { createHash, createPublicKey, verify as cryptoVerify, X509Certificate } from 'node:crypto';
import { asMap, decodeCbor, getBytes } from './cbor';
import { findExtensionValue, parseAppAttestNonce } from './der';

export const NONCE_EXTENSION_OID = '1.2.840.113635.100.8.2';
const AAGUID_DEVELOPMENT = Buffer.from('appattestdevelop', 'ascii');
const AAGUID_PRODUCTION = Buffer.concat([Buffer.from('appattest', 'ascii'), Buffer.alloc(7)]);

/** A verification failure caused by the client's data (maps to HTTP 400). */
export class VerificationError extends Error {}

export interface AppIdentity {
  /** `<TEAM_ID>.<BUNDLE_ID>` */
  appId: string;
  /** Apple App Attestation Root CA, PEM. */
  rootCaPem: string;
  /** Accept keys from development-signed builds (aaguid "appattestdevelop"). */
  allowDevelopment: boolean;
}

export interface AttestationInput {
  /** Base64 key identifier from DCAppAttestService.generateKey(). */
  keyId: string;
  /** Base64 attestation object from attestKey(). */
  attestation: string;
  /** The server challenge; the app signed SHA256(challenge UTF-8 bytes). */
  challenge: string;
}

export interface AttestationResult {
  publicKeyPem: string;
  environment: 'development' | 'production';
  /** Base64 App Attest receipt, kept for later fraud-metric checks. */
  receipt: string;
}

const sha256 = (...parts: Buffer[]): Buffer => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

function fail(message: string): never {
  throw new VerificationError(message);
}

function decodeBase64(value: string, what: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) fail(`${what} is not base64`);
  return Buffer.from(value, value.includes('-') || value.includes('_') ? 'base64url' : 'base64');
}

function within(cert: X509Certificate, now: Date): boolean {
  return new Date(cert.validFrom) <= now && now <= new Date(cert.validTo);
}

/** Uncompressed EC point (65 bytes) from a P-256 public key. */
function rawEcPoint(cert: X509Certificate): Buffer {
  const jwk = cert.publicKey.export({ format: 'jwk' });
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    fail('credential certificate key is not P-256');
  }
  return Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]);
}

interface AuthData {
  rpIdHash: Buffer;
  counter: number;
  aaguid?: Buffer;
  credentialId?: Buffer;
}

function parseAuthData(authData: Buffer): AuthData {
  if (authData.length < 37) fail('authenticator data is too short');
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData.readUInt8(32);
  const counter = authData.readUInt32BE(33);
  if (!(flags & 0x40)) return { rpIdHash, counter };
  if (authData.length < 55) fail('attested credential data is truncated');
  const aaguid = authData.subarray(37, 53);
  const credLen = authData.readUInt16BE(53);
  if (authData.length < 55 + credLen) fail('credential id is truncated');
  return { rpIdHash, counter, aaguid, credentialId: authData.subarray(55, 55 + credLen) };
}

export function verifyAttestation(
  input: AttestationInput,
  identity: AppIdentity,
  now: Date = new Date(),
): AttestationResult {
  const keyIdBytes = decodeBase64(input.keyId, 'keyId');
  let attObj;
  try {
    attObj = asMap(decodeCbor(decodeBase64(input.attestation, 'attestation')), 'attestation');
  } catch (err) {
    if (err instanceof VerificationError) throw err;
    fail(`attestation is not valid CBOR: ${(err as Error).message}`);
  }
  if (attObj.get('fmt') !== 'apple-appattest') fail('attestation fmt is not apple-appattest');
  const attStmt = attObj.get('attStmt');
  if (!(attStmt instanceof Map)) fail('attStmt is missing');
  const x5c = attStmt.get('x5c');
  if (!Array.isArray(x5c) || x5c.length < 2 || !x5c.every((c) => Buffer.isBuffer(c))) {
    fail('x5c must contain the credential and intermediate certificates');
  }
  const receipt = attStmt.get('receipt');
  if (!Buffer.isBuffer(receipt)) fail('receipt is missing');
  const authData = getBytes(attObj, 'authData');

  // 1. Certificate chain: credential <- intermediate <- Apple App Attestation Root CA.
  let leaf: X509Certificate, intermediate: X509Certificate, root: X509Certificate;
  try {
    leaf = new X509Certificate(x5c[0] as Buffer);
    intermediate = new X509Certificate(x5c[1] as Buffer);
    root = new X509Certificate(identity.rootCaPem);
  } catch {
    fail('certificates could not be parsed');
  }
  if (!intermediate.ca) fail('intermediate certificate is not a CA');
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) {
    fail('credential certificate is not signed by the intermediate');
  }
  if (!intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) {
    fail('intermediate certificate is not signed by the Apple root');
  }
  if (![leaf, intermediate, root].every((c) => within(c, now))) {
    fail('a certificate in the chain is expired or not yet valid');
  }

  // 2-4. nonce = SHA256(authData || SHA256(challenge)) must match the certificate extension.
  const clientDataHash = sha256(Buffer.from(input.challenge, 'utf8'));
  const nonce = sha256(authData, clientDataHash);
  const ext = findExtensionValue(leaf.raw, NONCE_EXTENSION_OID);
  if (!ext) fail('credential certificate has no App Attest nonce');
  let certNonce: Buffer;
  try {
    certNonce = parseAppAttestNonce(ext);
  } catch {
    fail('App Attest nonce extension is malformed');
  }
  if (!certNonce.equals(nonce)) fail('nonce does not match the challenge');

  // 5. The key identifier is the SHA256 of the credential public key.
  const point = rawEcPoint(leaf);
  if (!sha256(point).equals(keyIdBytes)) fail('keyId does not match the credential key');

  // 6-9. Authenticator data checks.
  const parsed = parseAuthData(authData);
  if (!parsed.rpIdHash.equals(sha256(Buffer.from(identity.appId, 'utf8')))) {
    fail('attestation is for a different app');
  }
  if (parsed.counter !== 0) fail('attestation counter must be 0');
  let environment: AttestationResult['environment'];
  if (parsed.aaguid?.equals(AAGUID_PRODUCTION)) environment = 'production';
  else if (parsed.aaguid?.equals(AAGUID_DEVELOPMENT)) environment = 'development';
  else fail('unknown App Attest environment');
  if (environment === 'development' && !identity.allowDevelopment) {
    fail('development attestations are not accepted');
  }
  if (!parsed.credentialId?.equals(keyIdBytes)) fail('credential id does not match keyId');

  return {
    publicKeyPem: leaf.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    environment,
    receipt: receipt.toString('base64'),
  };
}

export interface AssertionInput {
  publicKeyPem: string;
  /** Last counter accepted for this key. */
  signCount: number;
  /** Base64 assertion from generateAssertion(). */
  assertion: string;
  /** Base64 of the exact client data whose SHA256 the app signed. */
  clientData: string;
}

export function verifyAssertion(
  input: AssertionInput,
  identity: Pick<AppIdentity, 'appId'>,
): { signCount: number } {
  let assertion;
  try {
    assertion = asMap(decodeCbor(decodeBase64(input.assertion, 'assertion')), 'assertion');
  } catch (err) {
    if (err instanceof VerificationError) throw err;
    fail(`assertion is not valid CBOR: ${(err as Error).message}`);
  }
  const signature = getBytes(assertion, 'signature');
  const authenticatorData = getBytes(assertion, 'authenticatorData');
  const clientData = decodeBase64(input.clientData, 'clientData');

  const nonce = sha256(authenticatorData, sha256(clientData));
  let publicKey;
  try {
    publicKey = createPublicKey(input.publicKeyPem);
  } catch {
    fail('stored public key is invalid');
  }
  if (!cryptoVerify('sha256', nonce, publicKey, signature)) fail('assertion signature is invalid');

  const parsed = parseAuthData(authenticatorData);
  if (!parsed.rpIdHash.equals(sha256(Buffer.from(identity.appId, 'utf8')))) {
    fail('assertion is for a different app');
  }
  if (parsed.counter <= input.signCount) fail('assertion counter did not increase');
  return { signCount: parsed.counter };
}

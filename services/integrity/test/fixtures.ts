// Builds App Attest-shaped test data with a throwaway CA, so verification can be
// tested without a real device. Mirrors what Apple produces: a P-384 root and
// intermediate, a P-256 credential certificate carrying the nonce extension, and
// CBOR attestation/assertion objects.

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, sign, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEST_APP_ID = 'TEAMID1234.com.example.greedisland';

const sha256 = (...parts: Buffer[]): Buffer => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};

// ---- tiny CBOR encoder (test-only) ----
type Enc = number | string | Buffer | Enc[] | Map<string, Enc>;

function head(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(length, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(length, 1);
  return b;
}

export function encodeCbor(value: Enc): Buffer {
  if (typeof value === 'number') return head(0, value);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(encodeCbor)]);
  const parts: Buffer[] = [head(5, value.size)];
  for (const [k, v] of value) parts.push(encodeCbor(k), encodeCbor(v));
  return Buffer.concat(parts);
}

// ---- openssl helpers ----
function openssl(dir: string, args: string[]): void {
  execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
}

export interface TestCa {
  dir: string;
  rootPem: string;
  intermediateDer: Buffer;
}

export function createTestCa(): TestCa {
  const dir = mkdtempSync(join(tmpdir(), 'appattest-'));
  writeFileSync(
    join(dir, 'ca.ext'),
    'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n',
  );
  openssl(dir, ['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'root.key']);
  openssl(dir, [
    'req',
    '-x509',
    '-new',
    '-key',
    'root.key',
    '-out',
    'root.pem',
    '-days',
    '2',
    '-subj',
    '/CN=Test App Attestation Root CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  openssl(dir, ['ecparam', '-name', 'secp384r1', '-genkey', '-noout', '-out', 'int.key']);
  openssl(dir, [
    'req',
    '-new',
    '-key',
    'int.key',
    '-out',
    'int.csr',
    '-subj',
    '/CN=Test App Attestation CA 1',
  ]);
  openssl(dir, [
    'x509',
    '-req',
    '-in',
    'int.csr',
    '-CA',
    'root.pem',
    '-CAkey',
    'root.key',
    '-CAcreateserial',
    '-out',
    'int.pem',
    '-days',
    '2',
    '-extfile',
    'ca.ext',
  ]);
  return {
    dir,
    rootPem: readFileSync(join(dir, 'root.pem'), 'utf8'),
    intermediateDer: Buffer.from(new X509Certificate(readFileSync(join(dir, 'int.pem'))).raw),
  };
}

export interface TestKey {
  keyId: string; // base64
  keyIdBytes: Buffer;
  privateKeyPem: string;
  keyFile: string;
}

export function createDeviceKey(ca: TestCa, name: string): TestKey {
  const keyFile = `${name}.key`;
  openssl(ca.dir, ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyFile]);
  const privateKeyPem = readFileSync(join(ca.dir, keyFile), 'utf8');
  const jwk = createPrivateKey(privateKeyPem).export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x as string, 'base64url'),
    Buffer.from(jwk.y as string, 'base64url'),
  ]);
  const keyIdBytes = sha256(point);
  return { keyId: keyIdBytes.toString('base64'), keyIdBytes, privateKeyPem, keyFile };
}

export interface AttestationOptions {
  appId?: string;
  aaguid?: 'development' | 'production' | Buffer;
  counter?: number;
  credentialId?: Buffer;
  /** Overrides the nonce written into the certificate. */
  certNonce?: Buffer;
}

export function authenticatorData(
  appId: string,
  counter: number,
  attested?: { aaguid: Buffer; credentialId: Buffer },
): Buffer {
  const counterBuf = Buffer.alloc(4);
  counterBuf.writeUInt32BE(counter);
  const parts = [
    sha256(Buffer.from(appId, 'utf8')),
    Buffer.from([attested ? 0x40 : 0x00]),
    counterBuf,
  ];
  if (attested) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(attested.credentialId.length);
    // A real attestation ends with a COSE public key; the verifier doesn't need it.
    parts.push(attested.aaguid, len, attested.credentialId, Buffer.from([0xa0]));
  }
  return Buffer.concat(parts);
}

export function buildAttestation(
  ca: TestCa,
  key: TestKey,
  challenge: string,
  opts: AttestationOptions = {},
): string {
  const aaguid =
    opts.aaguid === undefined || opts.aaguid === 'production'
      ? Buffer.concat([Buffer.from('appattest'), Buffer.alloc(7)])
      : opts.aaguid === 'development'
        ? Buffer.from('appattestdevelop')
        : opts.aaguid;
  const authData = authenticatorData(opts.appId ?? TEST_APP_ID, opts.counter ?? 0, {
    aaguid,
    credentialId: opts.credentialId ?? key.keyIdBytes,
  });
  const nonce = opts.certNonce ?? sha256(authData, sha256(Buffer.from(challenge, 'utf8')));

  const leafName = `leaf-${Math.random().toString(36).slice(2)}`;
  writeFileSync(
    join(ca.dir, `${leafName}.ext`),
    `1.2.840.113635.100.8.2=DER:3024A1220420${nonce.toString('hex')}\n`,
  );
  openssl(ca.dir, [
    'req',
    '-new',
    '-key',
    key.keyFile,
    '-out',
    `${leafName}.csr`,
    '-subj',
    `/CN=${key.keyIdBytes.toString('hex')}`,
  ]);
  openssl(ca.dir, [
    'x509',
    '-req',
    '-in',
    `${leafName}.csr`,
    '-CA',
    'int.pem',
    '-CAkey',
    'int.key',
    '-CAcreateserial',
    '-out',
    `${leafName}.pem`,
    '-days',
    '2',
    '-extfile',
    `${leafName}.ext`,
  ]);
  const leafDer = Buffer.from(
    new X509Certificate(readFileSync(join(ca.dir, `${leafName}.pem`))).raw,
  );

  const attStmt = new Map<string, Enc>([
    ['x5c', [leafDer, ca.intermediateDer]],
    ['receipt', Buffer.from('test-receipt')],
  ]);
  const obj = new Map<string, Enc>([
    ['fmt', 'apple-appattest'],
    ['attStmt', attStmt],
    ['authData', authData],
  ]);
  return encodeCbor(obj).toString('base64');
}

export function buildAssertion(
  key: TestKey,
  clientData: Buffer,
  counter: number,
  appId = TEST_APP_ID,
): string {
  const authData = authenticatorData(appId, counter);
  const nonce = sha256(authData, sha256(clientData));
  const signature = sign('sha256', nonce, createPrivateKey(key.privateKeyPem));
  return encodeCbor(
    new Map<string, Enc>([
      ['signature', signature],
      ['authenticatorData', authData],
    ]),
  ).toString('base64');
}

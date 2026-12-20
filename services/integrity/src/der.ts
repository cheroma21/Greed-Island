// Just enough DER parsing to read one extension out of an X.509 certificate.

export class DerError extends Error {}

interface Tlv {
  tag: number;
  valueStart: number;
  end: number;
}

export function readTlv(buf: Buffer, offset: number): Tlv {
  if (offset + 2 > buf.length) throw new DerError('truncated DER');
  const tag = buf.readUInt8(offset);
  let len = buf.readUInt8(offset + 1);
  let pos = offset + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || pos + n > buf.length) throw new DerError('bad DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf.readUInt8(pos + i);
    pos += n;
  }
  if (pos + len > buf.length) throw new DerError('DER value overruns buffer');
  return { tag, valueStart: pos, end: pos + len };
}

/** Encodes a dotted OID as a full DER TLV (tag 0x06). */
export function encodeOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const [first = 0, second = 0, ...rest] = parts;
  const bytes = [first * 40 + second];
  for (const part of rest) {
    const chunk = [part & 0x7f];
    let v = Math.floor(part / 128);
    while (v > 0) {
      chunk.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    bytes.push(...chunk);
  }
  return Buffer.from([0x06, bytes.length, ...bytes]);
}

/**
 * Returns the extnValue contents of the extension with this OID, or null.
 * Extension ::= SEQUENCE { extnID OID, critical BOOLEAN DEFAULT FALSE, extnValue OCTET STRING }
 */
export function findExtensionValue(certDer: Buffer, oid: string): Buffer | null {
  const oidTlv = encodeOid(oid);
  const at = certDer.indexOf(oidTlv);
  if (at === -1) return null;
  let next = readTlv(certDer, at + oidTlv.length);
  if (next.tag === 0x01) next = readTlv(certDer, next.end); // skip `critical`
  if (next.tag !== 0x04) throw new DerError('extension value is not an OCTET STRING');
  return certDer.subarray(next.valueStart, next.end);
}

/**
 * Apple's App Attest nonce extension (1.2.840.113635.100.8.2):
 * SEQUENCE { [1] EXPLICIT OCTET STRING nonce }
 */
export function parseAppAttestNonce(extnValue: Buffer): Buffer {
  const seq = readTlv(extnValue, 0);
  if (seq.tag !== 0x30) throw new DerError('nonce extension is not a SEQUENCE');
  const tagged = readTlv(extnValue, seq.valueStart);
  if (tagged.tag !== 0xa1) throw new DerError('nonce extension missing [1] tag');
  const octets = readTlv(extnValue, tagged.valueStart);
  if (octets.tag !== 0x04) throw new DerError('nonce is not an OCTET STRING');
  return extnValue.subarray(octets.valueStart, octets.end);
}

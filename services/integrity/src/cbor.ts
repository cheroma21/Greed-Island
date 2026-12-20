// Minimal CBOR (RFC 8949) decoder covering what App Attest uses: unsigned/negative
// integers, byte strings, text strings, arrays, maps, and simple true/false/null.
// Indefinite-length items, tags and floats are rejected.

export type CborValue =
  number | Buffer | string | boolean | null | CborValue[] | Map<CborValue, CborValue>;

export class CborError extends Error {}

const MAX_DEPTH = 16;

export function decodeCbor(input: Buffer): CborValue {
  const [value, end] = decodeItem(input, 0, 0);
  if (end !== input.length) throw new CborError('trailing bytes after CBOR item');
  return value;
}

function readLength(buf: Buffer, offset: number, info: number): [number, number] {
  if (info < 24) return [info, offset];
  const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
  if (size === 0) throw new CborError('unsupported CBOR length encoding');
  if (offset + size > buf.length) throw new CborError('truncated CBOR length');
  let value: number;
  if (size === 1) value = buf.readUInt8(offset);
  else if (size === 2) value = buf.readUInt16BE(offset);
  else if (size === 4) value = buf.readUInt32BE(offset);
  else {
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError('CBOR integer too large');
    value = Number(big);
  }
  return [value, offset + size];
}

function decodeItem(buf: Buffer, offset: number, depth: number): [CborValue, number] {
  if (depth > MAX_DEPTH) throw new CborError('CBOR nesting too deep');
  if (offset >= buf.length) throw new CborError('truncated CBOR item');
  const initial = buf.readUInt8(offset);
  const major = initial >> 5;
  const info = initial & 0x1f;
  let pos = offset + 1;

  if (major === 7) {
    if (info === 20) return [false, pos];
    if (info === 21) return [true, pos];
    if (info === 22) return [null, pos];
    throw new CborError('unsupported CBOR simple value or float');
  }
  if (info === 31) throw new CborError('indefinite-length CBOR items are not supported');

  const [length, afterLength] = readLength(buf, pos, info);
  pos = afterLength;

  switch (major) {
    case 0:
      return [length, pos];
    case 1:
      return [-1 - length, pos];
    case 2:
    case 3: {
      if (pos + length > buf.length) throw new CborError('truncated CBOR string');
      const slice = buf.subarray(pos, pos + length);
      return [major === 2 ? Buffer.from(slice) : slice.toString('utf8'), pos + length];
    }
    case 4: {
      const items: CborValue[] = [];
      for (let i = 0; i < length; i++) {
        let item: CborValue;
        [item, pos] = decodeItem(buf, pos, depth + 1);
        items.push(item);
      }
      return [items, pos];
    }
    case 5: {
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < length; i++) {
        let key: CborValue;
        let value: CborValue;
        [key, pos] = decodeItem(buf, pos, depth + 1);
        [value, pos] = decodeItem(buf, pos, depth + 1);
        map.set(key, value);
      }
      return [map, pos];
    }
    default:
      throw new CborError('unsupported CBOR major type (tags are not allowed)');
  }
}

export function asMap(value: CborValue, what: string): Map<CborValue, CborValue> {
  if (!(value instanceof Map)) throw new CborError(`${what} must be a CBOR map`);
  return value;
}

export function getBytes(map: Map<CborValue, CborValue>, key: string): Buffer {
  const value = map.get(key);
  if (!Buffer.isBuffer(value)) throw new CborError(`${key} must be a byte string`);
  return value;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Decodes unpadded or padded base64url into a binary string (one char per byte). */
export function base64UrlToBinary(input: string): string {
  const clean = input.replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const ch of clean) {
    const idx = B64URL.indexOf(ch);
    if (idx === -1) throw new Error('invalid base64url');
    value = (value << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((value >> bits) & 0xff);
    }
  }
  return out;
}

function utf8Decode(binary: string): string {
  // Classic binary-string -> UTF-8 decode without TextDecoder (not available in goja).
  return decodeURIComponent(
    binary
      .split('')
      .map((c) => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2))
      .join(''),
  );
}

/**
 * Extracts the user id (`uid` claim) from a Nakama session token. The token was just
 * issued by Nakama itself inside an after-authenticate hook, so it is not re-verified.
 */
export function sessionUserId(token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) throw new Error('session token is not a JWT');
  const claims = JSON.parse(utf8Decode(base64UrlToBinary(parts[1]))) as { uid?: unknown };
  if (typeof claims.uid !== 'string' || claims.uid === '')
    throw new Error('session token has no uid');
  return claims.uid;
}

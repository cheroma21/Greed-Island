// Lightweight in-memory stand-ins for the Nakama runtime objects, for unit tests.

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
}

export function fakeLogger(entries: LogEntry[] = []): nkruntime.Logger {
  const log =
    (level: LogEntry['level']) =>
    (format: string): void => {
      entries.push({ level, message: format });
    };
  return { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

export function fakeContext(overrides: Partial<nkruntime.Context> = {}): nkruntime.Context {
  return {
    env: {},
    executionMode: 'rpc',
    node: 'test',
    version: 'test',
    headers: {},
    queryParams: {},
    ...overrides,
  };
}

function notImplemented(name: string): () => never {
  return () => {
    throw new Error(`fake nk.${name} is not implemented; pass an override`);
  };
}

export function fakeNakama(overrides: Partial<nkruntime.Nakama> = {}): nkruntime.Nakama {
  return {
    sqlQuery: () => [],
    sqlExec: () => ({ rowsAffected: 0 }),
    uuidv4: () => '00000000-0000-4000-8000-000000000000',
    sha256Hash: notImplemented('sha256Hash'),
    hmacSha256Hash: notImplemented('hmacSha256Hash'),
    secureRandomBytes: notImplemented('secureRandomBytes'),
    aes256Encrypt: notImplemented('aes256Encrypt'),
    aes256Decrypt: notImplemented('aes256Decrypt'),
    base16Encode: notImplemented('base16Encode'),
    base64Encode: notImplemented('base64Encode'),
    base64UrlEncode: notImplemented('base64UrlEncode'),
    httpRequest: notImplemented('httpRequest'),
    notificationSendAll: notImplemented('notificationSendAll'),
    accountDeleteId: notImplemented('accountDeleteId'),
    authenticateEmail: notImplemented('authenticateEmail'),
    ...overrides,
  };
}

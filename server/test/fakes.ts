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

export function fakeNakama(overrides: Partial<nkruntime.Nakama> = {}): nkruntime.Nakama {
  return {
    sqlQuery: () => [],
    sqlExec: () => ({ rowsAffected: 0 }),
    uuidv4: () => '00000000-0000-4000-8000-000000000000',
    ...overrides,
  };
}

import { describe, expect, it } from 'vitest';
import { rpcHealthcheck, type HealthcheckResponse } from '../src/rpc/healthcheck';
import { fakeContext, fakeLogger, fakeNakama, type LogEntry } from './fakes';

function call(nk: nkruntime.Nakama, logs: LogEntry[] = []): HealthcheckResponse {
  return JSON.parse(rpcHealthcheck(fakeContext(), fakeLogger(logs), nk, '')) as HealthcheckResponse;
}

describe('rpcHealthcheck', () => {
  it('reports ok when the game schema is reachable', () => {
    const queries: string[] = [];
    const res = call(
      fakeNakama({
        sqlQuery: (q) => {
          queries.push(q);
          return [{ seasons: 0 }];
        },
      }),
    );
    expect(res).toMatchObject({ ok: true, db: 'ok', version: 'test' });
    expect(queries).toEqual(['SELECT count(*) AS seasons FROM game.seasons']);
    expect(Number.isNaN(Date.parse(res.time))).toBe(false);
  });

  it('reports a db error and logs it when the query fails', () => {
    const logs: LogEntry[] = [];
    const res = call(
      fakeNakama({
        sqlQuery: () => {
          throw new Error('relation "game.seasons" does not exist');
        },
      }),
      logs,
    );
    expect(res).toMatchObject({ ok: false, db: 'error' });
    expect(logs.some((l) => l.level === 'error')).toBe(true);
  });
});

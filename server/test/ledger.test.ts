import { describe, expect, it } from 'vitest';
import { Codes, rpcError } from '../src/core/errors';
import { isRpcError, isUniqueViolation, ledgerErrorCode, toRpcError } from '../src/core/ledger';
import { grantKeyCard } from '../src/rpc/cards';
import { withDb } from '../src/rpc/db';
import { fakeLogger, fakeNakama, type LogEntry } from './fakes';

// How Nakama surfaces a PL/pgSQL RAISE to JS (observed on Nakama 3.43).
const soldOut = new Error('ERROR: GI:sold_out (SQLSTATE P0001)');

describe('ledger error mapping', () => {
  it('extracts GI codes from database errors', () => {
    expect(ledgerErrorCode(soldOut)).toBe('sold_out');
    expect(ledgerErrorCode({ message: 'GI:deck_full' })).toBe('deck_full');
    expect(ledgerErrorCode(new Error('connection refused'))).toBeNull();
  });

  it('maps known codes to client-safe errors', () => {
    expect(toRpcError(soldOut)).toEqual({
      code: Codes.FAILED_PRECONDITION,
      message: 'no copies of this card are available',
    });
    expect(toRpcError(new Error('GI:deck_frozen')).code).toBe(Codes.FAILED_PRECONDITION);
  });

  it('hides unknown database errors', () => {
    expect(toRpcError(new Error('relation "game.secret" does not exist'))).toEqual({
      code: Codes.INTERNAL,
      message: 'internal error',
    });
    expect(toRpcError(new Error('GI:made_up_code')).code).toBe(Codes.INTERNAL);
  });

  it('recognizes unique violations and our own RPC errors', () => {
    expect(isUniqueViolation(new Error('ERROR: duplicate key value (SQLSTATE 23505)'))).toBe(true);
    expect(isUniqueViolation(soldOut)).toBe(false);
    expect(isRpcError(rpcError(Codes.NOT_FOUND, 'x'))).toBe(true);
    expect(isRpcError(soldOut)).toBe(false);
  });
});

describe('withDb', () => {
  it('passes RPC errors through and logs only unknown failures', () => {
    const logs: LogEntry[] = [];
    const logger = fakeLogger(logs);
    const own = rpcError(Codes.NOT_FOUND, 'card not found');
    expect(() =>
      withDb(logger, 'x', () => {
        throw own;
      }),
    ).toThrow(expect.objectContaining(own) as Error);
    expect(() =>
      withDb(logger, 'x', () => {
        throw soldOut;
      }),
    ).toThrow(expect.objectContaining({ code: Codes.FAILED_PRECONDITION }) as Error);
    expect(logs).toHaveLength(0);
    expect(() =>
      withDb(logger, 'x', () => {
        throw new Error('boom');
      }),
    ).toThrow(expect.objectContaining({ code: Codes.INTERNAL }) as Error);
    expect(logs.map((l) => l.level)).toEqual(['error']);
  });
});

describe('grantKeyCard', () => {
  function grant(distinctOwned: number, logs: LogEntry[]) {
    const nk = fakeNakama({
      sqlQuery: () => [{ instance_id: 'i-1', available: 4, distinct_owned: distinctOwned }],
    });
    return grantKeyCard(nk, fakeLogger(logs), 'u-1', 'c-1', {
      via: 'admin',
      refType: 'admin',
      refId: null,
      actor: null,
    });
  }

  it('returns the new copy and remaining supply', () => {
    expect(grant(3, [])).toEqual({ instanceId: 'i-1', available: 4, distinctOwned: 3 });
  });

  it('flags the 99th distinct Key card for the finale', () => {
    const logs: LogEntry[] = [];
    grant(99, logs);
    expect(logs.some((l) => /finale trigger/.test(l.message))).toBe(true);
  });
});

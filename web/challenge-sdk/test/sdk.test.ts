import { afterEach, describe, expect, it } from 'vitest';
import { GI, BridgeError, type BridgeMessage } from '../src/index';
import { createMock, normalizeAnswer } from '../src/mock';

const w = globalThis as unknown as Window;

afterEach(() => {
  delete w.webkit;
  delete w.__giMock;
});

describe('GI bridge', () => {
  it('fails clearly outside the app', async () => {
    expect(GI.isAvailable()).toBe(false);
    await expect(GI.info()).rejects.toBeInstanceOf(BridgeError);
  });

  it('sends versioned messages to the app handler and returns its reply', async () => {
    const sent: BridgeMessage[] = [];
    w.webkit = {
      messageHandlers: {
        gi: {
          async postMessage(m) {
            sent.push(m);
            return { outcome: 'wrong', attemptsLeft: 2 };
          },
        },
      },
    };
    expect(await GI.submit({ answer: 'x' })).toEqual({ outcome: 'wrong', attemptsLeft: 2 });
    expect(sent).toEqual([{ v: 1, op: 'submit', args: { answer: 'x' } }]);
  });

  it('turns app errors into BridgeErrors', async () => {
    w.webkit = {
      messageHandlers: {
        gi: {
          postMessage: () => Promise.reject(new Error('not at Test Step yet')),
        },
      },
    };
    await expect(GI.checkIn()).rejects.toThrow(new BridgeError('not at Test Step yet'));
  });
});

describe('development mock', () => {
  it('normalizes answers like the server', () => {
    expect(normalizeAnswer('  Tést—ANSWER! ')).toBe('test answer');
  });

  it('plays a chain: steps first, wrong answers count, then a pass closes it', async () => {
    w.__giMock = createMock({ answer: 'test answer', steps: ['Test Step'], maxAttempts: 3 });
    expect((await GI.info()).steps).toEqual(['Test Step']);
    expect((await GI.submit({ answer: 'test answer' })).outcome).toBe('steps_missing');
    expect(await GI.checkIn()).toEqual({ stepsDone: 1, totalSteps: 1, checkedIn: 'Test Step' });
    expect(await GI.submit({ answer: 'nope' })).toEqual({ outcome: 'wrong', attemptsLeft: 2 });
    expect((await GI.submit({ answer: 'TEST answer' })).outcome).toBe('passed');
    await expect(GI.info()).rejects.toThrow(/closed/);
  });

  it('fails the session when attempts run out', async () => {
    w.__giMock = createMock({ maxAttempts: 1 });
    expect(await GI.submit({ answer: 'nope' })).toMatchObject({
      outcome: 'failed',
      attemptsLeft: 0,
    });
  });
});

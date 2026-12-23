import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  announcement,
  ANSWER_GRACE_MS,
  answerLatency,
  choiceOrder,
  GAP_SECONDS,
  parseClaim,
  parseQuizQuestion,
  quizClock,
} from '../src/core/finale';

const T = { startsAt: 1_000_000, count: 3, seconds: 30, gapSeconds: 5 };
const at = (s: number) => T.startsAt + s * 1000;

describe('quiz clock', () => {
  it('walks through the questions', () => {
    expect(quizClock(T, at(-0.001))).toEqual({ phase: 'before' });
    expect(quizClock(T, at(0))).toEqual({
      phase: 'question',
      ordinal: 1,
      opensAt: at(0),
      closesAt: at(30),
    });
    expect(quizClock(T, at(30))).toMatchObject({ phase: 'gap', ordinal: 1 });
    expect(quizClock(T, at(35))).toMatchObject({ phase: 'question', ordinal: 2 });
    expect(quizClock(T, at(104.9))).toMatchObject({ phase: 'gap', ordinal: 3 });
    expect(quizClock(T, at(105))).toEqual({ phase: 'over' });
  });

  it('times answers from when the question opened', () => {
    expect(answerLatency(T, 2, at(39.5))).toBe(4500);
    expect(answerLatency(T, 2, at(34.9))).toBeNull();
    expect(answerLatency(T, 1, at(31))).toBe(30_000);
    expect(answerLatency(T, 1, at(32.001))).toBeNull();
    expect(answerLatency(T, 4, at(106))).toBeNull();
    expect(answerLatency(T, 0, at(0))).toBeNull();
    // A late answer must never overlap the next question.
    expect(ANSWER_GRACE_MS).toBeLessThan(GAP_SECONDS * 1000);
  });
});

it('shuffles every choice into some place, evenly', () => {
  const first = [0, 0, 0, 0];
  for (let i = 0; i < 4000; i++) {
    const bytes = createHash('sha256').update(String(i)).digest();
    const order = choiceOrder(bytes, 4);
    expect([...order].sort()).toEqual([0, 1, 2, 3]);
    first[order[0] as number] = (first[order[0] as number] ?? 0) + 1;
  }
  for (const n of first) expect(n).toBeGreaterThan(700);
});

describe('quiz questions', () => {
  const Q = { prompt: ' Test? ', choices: ['A', 'B ', 'C'], correctIndex: 1 };
  it('cleans up a good one', () => {
    expect(parseQuizQuestion(Q)).toEqual({
      prompt: 'Test?',
      choices: ['A', 'B', 'C'],
      correctIndex: 1,
    });
  });
  it.each([
    { prompt: '' },
    { choices: ['A'] },
    { choices: ['A', 'a'] },
    { choices: ['A', ''] },
    { choices: 'AB' },
    { correctIndex: 3 },
    { correctIndex: -1 },
    { correctIndex: '1' },
  ])('refuses %j', (bad) => {
    expect(() => parseQuizQuestion({ ...Q, ...bad })).toThrow();
  });
});

it('announces the hours left, and a move', () => {
  const h = 3_600_000;
  expect(announcement(4 * h, 60_000, 0)).toBe(
    'A player has collected the 99th card. A special event for all players begins in 4 hours.',
  );
  expect(announcement(24 * h, 0, 1)).toMatch(/moved.*24 hours/);
});

it('pays only after ID and tax checks, and voids only with a reason', () => {
  const c = { status: 'pending', idVerified: true, taxForms: false, note: '' };
  expect(parseClaim(c)).toEqual(c);
  expect(() => parseClaim({ ...c, status: 'paid' })).toThrow();
  expect(parseClaim({ ...c, status: 'paid', taxForms: true }).status).toBe('paid');
  expect(() => parseClaim({ ...c, status: 'void' })).toThrow();
  expect(() => parseClaim({ ...c, status: 'won' })).toThrow();
});

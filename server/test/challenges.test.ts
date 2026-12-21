import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  challengeRewards,
  parseChallengeInput,
  rankForTier,
  startBlocker,
  type StartFacts,
} from '../src/core/challenges';
import {
  answerHash,
  grade,
  graderBrief,
  graderSummary,
  normalizeAnswer,
  parseGraderInput,
  parseSubmission,
  readGrader,
  sessionSecret,
  tierAllowsGrader,
  type Grader,
  type SessionFacts,
} from '../src/core/grader';
import { DEFAULT_SETTINGS } from '../src/core/settings';
import { isDaylight, sunTimes } from '../src/core/sun';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const salt = () => 'test-salt';
const facts = (o: Partial<SessionFacts> = {}): SessionFacts => ({
  elapsedSeconds: 60,
  stepsDone: 0,
  totalSteps: 0,
  secret: {},
  ...o,
});
const BR = { lat: 30.4515, lng: -91.1871 };

describe('sun', () => {
  it('puts summer sunrise and sunset at sensible local times', () => {
    // 2027-06-21: Baton Rouge (CDT, UTC-5) sunrise ~06:00, sunset ~20:05.
    const t = sunTimes(new Date(Date.UTC(2027, 5, 21, 12)), BR);
    if (!t) throw new Error('expected sun times');
    const local = (ms: number) => new Date(ms - 5 * 3600_000).getUTCHours();
    expect(local(t.sunrise)).toBe(6);
    expect(local(t.sunset)).toBe(20);
  });

  it('knows day from night across the UTC date line', () => {
    expect(isDaylight(Date.UTC(2027, 5, 21, 17), BR)).toBe(true); // noon local
    expect(isDaylight(Date.UTC(2027, 5, 22, 0, 30), BR)).toBe(true); // 19:30 local
    expect(isDaylight(Date.UTC(2027, 5, 22, 4), BR)).toBe(false); // 23:00 local
    expect(isDaylight(Date.UTC(2027, 11, 21, 11), BR)).toBe(false); // 05:00 local, winter
  });
});

describe('grader', () => {
  it('normalizes answers', () => {
    expect(normalizeAnswer('  Ça  va, Bien! ')).toBe('ca va bien');
    expect(normalizeAnswer('TEST-ANSWER')).toBe('test answer');
  });

  it('stores answers only as salted hashes', () => {
    const g = parseGraderInput(
      { kind: 'answer', answers: ['Test Answer', 'test answer!'] },
      sha,
      salt,
    );
    expect(g).toEqual({
      kind: 'answer',
      salt: 'test-salt',
      hashes: [answerHash(sha, 'test-salt', 'test answer')],
      minSeconds: 0,
    });
    expect(JSON.stringify(g).toLowerCase()).not.toContain('test answer');
    expect(graderSummary(g)).toEqual({ kind: 'answer', answers: 1, minSeconds: 0 });
  });

  it('keeps stored answers on an edit with none typed', () => {
    const g = parseGraderInput({ kind: 'answer', answers: ['x1'] }, sha, salt);
    expect(parseGraderInput({ kind: 'answer', minSeconds: 30 }, sha, salt, g)).toEqual({
      ...g,
      minSeconds: 30,
    });
    expect(() => parseGraderInput({ kind: 'answer' }, sha, salt)).toThrow(/answers/);
  });

  it('grades answers, scores, sequences and steps', () => {
    const answer = parseGraderInput({ kind: 'answer', answers: ['Test Answer'] }, sha, salt);
    expect(grade(answer, { answer: 'test   ANSWER' }, facts(), sha)).toEqual({ pass: true });
    expect(grade(answer, { answer: 'nope' }, facts(), sha)).toMatchObject({
      pass: false,
      reason: 'wrong',
      countsAsAttempt: true,
    });
    const score: Grader = { kind: 'score', min: 100, max: 500, minSeconds: 0 };
    expect(grade(score, { score: 120 }, facts(), sha).pass).toBe(true);
    expect(grade(score, { score: 99 }, facts(), sha).pass).toBe(false);
    expect(grade(score, { score: 9999 }, facts(), sha).pass).toBe(false);
    const seq: Grader = { kind: 'sequence', length: 3, symbols: 4, minSeconds: 0 };
    const secret = { sequence: [1, 3, 0] };
    expect(grade(seq, { sequence: [1, 3, 0] }, facts({ secret }), sha).pass).toBe(true);
    expect(grade(seq, { sequence: [1, 3] }, facts({ secret }), sha).pass).toBe(false);
    expect(grade(seq, { sequence: [] }, facts(), sha).pass).toBe(false);
    expect(
      grade({ kind: 'steps', minSeconds: 0 }, {}, facts({ stepsDone: 2, totalSteps: 2 }), sha),
    ).toEqual({
      pass: true,
    });
  });

  it('does not spend an attempt for missing steps or a too-fast submit', () => {
    const g: Grader = { kind: 'steps', minSeconds: 120 };
    expect(grade(g, {}, facts({ stepsDone: 1, totalSteps: 2 }), sha)).toMatchObject({
      reason: 'steps_missing',
      countsAsAttempt: false,
    });
    expect(grade(g, {}, facts({ elapsedSeconds: 30 }), sha)).toMatchObject({
      reason: 'too_fast',
      countsAsAttempt: false,
    });
  });

  it('generates per-session sequences and tells the challenge only what it needs', () => {
    const seq: Grader = { kind: 'sequence', length: 5, symbols: 3, minSeconds: 0 };
    let i = 0;
    const secret = sessionSecret(seq, (lo, hi) => (i++ % (hi - lo + 1)) + lo);
    expect(secret).toEqual({ sequence: [0, 1, 2, 0, 1] });
    expect(graderBrief(seq, secret)).toEqual({
      kind: 'sequence',
      symbols: 3,
      sequence: [0, 1, 2, 0, 1],
    });
    const answer = parseGraderInput({ kind: 'answer', answers: ['x1'] }, sha, salt);
    expect(graderBrief(answer, {})).toEqual({ kind: 'answer' });
  });

  it('applies tiered verification', () => {
    expect(tierAllowsGrader('mythic', 'answer', 0)).toBe(true);
    expect(tierAllowsGrader('legendary', 'sequence', 0)).toBe(false);
    expect(tierAllowsGrader('epic', 'score', 0)).toBe(false);
    expect(tierAllowsGrader('epic', 'sequence', 0)).toBe(true);
    expect(tierAllowsGrader('rare', 'score', 0)).toBe(true);
    expect(tierAllowsGrader('rare', 'steps', 0)).toBe(false);
    expect(tierAllowsGrader(null, 'steps', 2)).toBe(true);
  });

  it('validates submissions and fails closed on unknown stored graders', () => {
    expect(parseSubmission({ answer: 'x', score: 3, sequence: [1, 2] })).toEqual({
      answer: 'x',
      score: 3,
      sequence: [1, 2],
    });
    expect(() => parseSubmission({ sequence: [1.5] })).toThrow(/sequence/);
    expect(() => parseSubmission({ answer: 5 })).toThrow(/answer/);
    expect(readGrader({ kind: 'mystery' })).toBeNull();
    expect(readGrader({ kind: 'answer', salt: 's' })).toBeNull();
  });
});

const base = {
  title: 'Test Challenge',
  delivery: 'web',
  lat: 30.45,
  lng: -91.18,
};

describe('parseChallengeInput', () => {
  it('fills defaults', () => {
    expect(parseChallengeInput(base)).toMatchObject({
      cardId: null,
      intro: '',
      radiusM: 40,
      steps: [],
      groupMin: 1,
      groupMax: 1,
      timeLimitMinutes: 30,
      maxAttempts: 5,
      retryMinutes: 10,
      status: 'draft',
      nativeModule: null,
    });
  });

  it('checks native modules and their config', () => {
    expect(
      parseChallengeInput({
        ...base,
        delivery: 'native',
        nativeModule: 'echo',
        nativeConfig: { showMillis: 600 },
      }),
    ).toMatchObject({ nativeModule: 'echo', nativeConfig: { showMillis: 600 }, bundleId: null });
    expect(() =>
      parseChallengeInput({ ...base, delivery: 'native', nativeModule: 'nope' }),
    ).toThrow(/nativeModule/);
    expect(() =>
      parseChallengeInput({
        ...base,
        delivery: 'native',
        nativeModule: 'echo',
        nativeConfig: { answer: 1 },
      }),
    ).toThrow(/unknown field/);
  });

  it('keeps every point inside the play area', () => {
    expect(() => parseChallengeInput({ ...base, lat: 0 })).toThrow(/play area/);
    expect(() =>
      parseChallengeInput({ ...base, steps: [{ name: 'Step', lat: 0, lng: 0 }] }),
    ).toThrow(/steps\[0\]/);
    expect(() => parseChallengeInput({ ...base, groupMin: 4, groupMax: 2 })).toThrow(/groupMax/);
  });
});

const open: StartFacts = {
  status: 'live',
  distanceM: 10,
  radiusM: 40,
  daylightOnly: false,
  daylight: true,
  groupMin: 1,
  groupMax: 1,
  completed: false,
  available: 3,
  hasBundle: true,
  delivery: 'web',
  activeSession: false,
  retryInSeconds: 0,
};

describe('startBlocker', () => {
  it('lets an eligible player start', () => {
    expect(startBlocker(open)).toBeNull();
    expect(startBlocker({ ...open, available: null })).toBeNull();
  });

  it('explains each reason a start is refused', () => {
    expect(startBlocker({ ...open, status: 'paused' })).toMatch(/not open/);
    expect(startBlocker({ ...open, distanceM: 41 })).toMatch(/at the challenge/);
    expect(startBlocker({ ...open, completed: true })).toMatch(/already completed/);
    expect(startBlocker({ ...open, available: 0 })).toMatch(/claimed/);
    expect(startBlocker({ ...open, daylightOnly: true, daylight: false })).toMatch(/daylight/);
    expect(startBlocker({ ...open, groupMin: 3, groupMax: 4 })).toMatch(/party of 3/);
    expect(startBlocker({ ...open, hasBundle: false })).toMatch(/not ready/);
    expect(startBlocker({ ...open, activeSession: true })).toMatch(/current challenge/);
    expect(startBlocker({ ...open, retryInSeconds: 61 })).toBe('try again in 2 min');
  });
});

describe('challengeRewards', () => {
  const input = {
    sessionId: 'session-1',
    tier: 'epic',
    xp: 200,
    currencyMin: 5,
    currencyMax: 10,
    loot: { rolls: 1, entries: [{ cardId: 'c1', weight: 1, min: 1, max: 1 }] },
    playerXp: 0,
    playerLevel: 1,
    settings: DEFAULT_SETTINGS,
  };

  it('is the same for the same session and scales loot with tier', () => {
    const a = challengeRewards(input);
    expect(challengeRewards(input)).toEqual(a);
    expect(a.currency).toBeGreaterThanOrEqual(5);
    expect(a.currency).toBeLessThanOrEqual(10);
    expect(a.loot).toEqual([{ cardId: 'c1', qty: 2 }]); // elite rank: rolls twice
    expect(a.level).toBeGreaterThan(1);
    expect(a.levelUp).toBe(true);
    expect(rankForTier('mythic')).toBe('boss');
    expect(rankForTier(null)).toBe('normal');
  });
});

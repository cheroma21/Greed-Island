import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { startBlocker } from '../src/core/challenges';
import { grade, parseGraderInput, parseSubmission, tierAllowsGrader } from '../src/core/grader';
import {
  codeCounter,
  codeSecondsLeft,
  parsePartnerInput,
  staffCode,
  staffCodeValid,
} from '../src/core/partners';

const hmac =
  (secret: string) =>
  (input: string): ArrayBuffer =>
    new Uint8Array(createHmac('sha256', secret).update(input).digest()).buffer;
const NOW = 1_800_000_030_000;

describe('staff codes', () => {
  it('are six digits, change every minute and differ per partner', () => {
    const codes = Array.from({ length: 200 }, (_, i) => staffCode(hmac('a'), i));
    expect(codes.every((c) => /^\d{6}$/.test(c))).toBe(true);
    expect(new Set(codes).size).toBeGreaterThan(195);
    expect(staffCode(hmac('b'), 5)).not.toBe(codes[5]);
    expect(codeSecondsLeft(NOW)).toBe(30);
    expect(codeSecondsLeft(NOW + 30_000)).toBe(60);
  });

  it('accept the current and previous code only, however they are typed', () => {
    const at = (ago: number) => staffCode(hmac('a'), codeCounter(NOW) - ago);
    const valid = (typed: string) => staffCodeValid(hmac('a'), NOW, typed);
    expect(valid(at(0))).toBe(true);
    expect(valid(` ${at(0).slice(0, 3)} ${at(0).slice(3)}`)).toBe(true);
    expect(valid(at(1))).toBe(true);
    expect(valid(at(2))).toBe(false);
    expect(valid(at(-1))).toBe(false);
    expect(valid(at(0).slice(1))).toBe(false);
  });
});

describe('partner-hosted grading', () => {
  const hash = (s: string) => s;
  const facts = { elapsedSeconds: 10, stepsDone: 0, totalSteps: 0, secret: {} };
  const answer = parseGraderInput({ kind: 'answer', answers: ['test'] }, hash, () => 's');
  const staff = parseGraderInput({ kind: 'staff' }, hash, () => 's');

  it('needs the staff code as well as the answer', () => {
    const sub = parseSubmission({ answer: 'test', staffCode: '123456' });
    expect(grade(answer, sub, { ...facts, staffCode: true }, hash)).toEqual({ pass: true });
    expect(grade(answer, sub, { ...facts, staffCode: false }, hash)).toEqual({
      pass: false,
      reason: 'staff_code',
      countsAsAttempt: true,
    });
    expect(grade(answer, sub, { ...facts, staffCode: null }, hash)).toMatchObject({
      reason: 'staff_code',
      countsAsAttempt: false,
    });
    expect(grade(answer, {}, { ...facts, staffCode: true }, hash)).toMatchObject({
      reason: 'wrong',
    });
  });

  it('lets a staff code be the whole check, but never without a partner', () => {
    expect(grade(staff, {}, { ...facts, staffCode: true }, hash)).toEqual({ pass: true });
    expect(grade(staff, {}, facts, hash).pass).toBe(false);
    expect(tierAllowsGrader('mythic', 'staff', 0, true)).toBe(true);
    expect(tierAllowsGrader('rare', 'staff', 0)).toBe(false);
    expect(tierAllowsGrader('mythic', 'score', 0, true)).toBe(false);
  });
});

it('a paused or full partner blocks starting', () => {
  const f = {
    status: 'live' as const,
    distanceM: 0,
    radiusM: 40,
    daylightOnly: false,
    daylight: true,
    groupMin: 1,
    groupMax: 1,
    completed: false,
    available: null,
    hasBundle: true,
    delivery: 'web' as const,
    activeSession: false,
    retryInSeconds: 0,
  };
  expect(startBlocker({ ...f, partner: { active: true, hasRoom: true } })).toBeNull();
  expect(startBlocker({ ...f, partner: { active: false, hasRoom: true } })).toMatch(/hosting/);
  expect(startBlocker({ ...f, partner: { active: true, hasRoom: false } })).toMatch(/later/);
});

it('validates partner input', () => {
  const p = { name: 'Test Partner', kind: 'retail', lat: 30.45, lng: -91.18 };
  expect(parsePartnerInput(p)).toMatchObject({ radiusM: 60, slotCapacity: null, active: true });
  expect(() => parsePartnerInput({ ...p, kind: 'school' })).toThrow();
  expect(() => parsePartnerInput({ ...p, slotCapacity: 0 })).toThrow();
});

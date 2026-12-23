// Finale rules. The whole quiz runs off its start time: which question is open, and
// whether an answer is in time, follow from the clock alone.
import { Codes, rpcError } from './errors';

export const QUIZ_QUESTIONS = 100;
export const QUESTION_SECONDS = 30;
/** Pause between questions. Must stay longer than the answer allowance. */
export const GAP_SECONDS = 5;
/** Answers sent in time may arrive this late. */
export const ANSWER_GRACE_MS = 2000;

export const MIN_CHOICES = 2;
export const MAX_CHOICES = 6;

export interface QuizTiming {
  startsAt: number;
  count: number;
  seconds: number;
  gapSeconds: number;
}

export type QuizClock =
  | { phase: 'before' }
  | { phase: 'over' }
  | { phase: 'question' | 'gap'; ordinal: number; opensAt: number; closesAt: number };

function opensAt(t: QuizTiming, ordinal: number): number {
  return t.startsAt + (ordinal - 1) * (t.seconds + t.gapSeconds) * 1000;
}

/** Where the quiz is at a moment (ms). In a gap, `ordinal` is the question just closed. */
export function quizClock(t: QuizTiming, now: number): QuizClock {
  if (now < t.startsAt) return { phase: 'before' };
  const ordinal = Math.floor((now - t.startsAt) / ((t.seconds + t.gapSeconds) * 1000)) + 1;
  if (ordinal > t.count) return { phase: 'over' };
  const opens = opensAt(t, ordinal);
  const closes = opens + t.seconds * 1000;
  return {
    phase: now < closes ? 'question' : 'gap',
    ordinal,
    opensAt: opens,
    closesAt: closes,
  };
}

/** How long an answer took, or null when that question isn't open at that moment. */
export function answerLatency(t: QuizTiming, ordinal: number, at: number): number | null {
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > t.count) return null;
  const elapsed = at - opensAt(t, ordinal);
  const limit = t.seconds * 1000;
  if (elapsed < 0 || elapsed > limit + ANSWER_GRACE_MS) return null;
  return Math.round(Math.min(elapsed, limit));
}

/**
 * The order one player sees the choices in: `order[shown] = original`. The bytes come from
 * a keyed hash, so nobody can work out the original order from this public code.
 */
export function choiceOrder(bytes: Uint8Array, choices: number): number[] {
  const order = Array.from({ length: choices }, (_, i) => i);
  for (let i = choices - 1; i > 0; i--) {
    const r = (bytes[i * 2] ?? 0) * 256 + (bytes[i * 2 + 1] ?? 0);
    const j = r % (i + 1);
    const a = order[i] as number;
    order[i] = order[j] as number;
    order[j] = a;
  }
  return order;
}

export interface QuizQuestion {
  prompt: string;
  choices: string[];
  correctIndex: number;
}

function text(v: unknown, what: string, max: number): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < 1 || s.length > max) {
    throw rpcError(Codes.INVALID_ARGUMENT, `${what} must be 1-${max} characters`);
  }
  return s;
}

export function parseOrdinal(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > QUIZ_QUESTIONS) {
    throw rpcError(Codes.INVALID_ARGUMENT, `ordinal must be 1-${QUIZ_QUESTIONS}`);
  }
  return v;
}

export function parseChoice(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v >= MAX_CHOICES) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'choice is not valid');
  }
  return v;
}

export function parseQuizQuestion(input: Record<string, unknown>): QuizQuestion {
  const raw = input.choices;
  if (!Array.isArray(raw) || raw.length < MIN_CHOICES || raw.length > MAX_CHOICES) {
    throw rpcError(
      Codes.INVALID_ARGUMENT,
      `a question needs ${MIN_CHOICES}-${MAX_CHOICES} choices`,
    );
  }
  const choices = raw.map((c) => text(c, 'each choice', 200));
  if (new Set(choices.map((c) => c.toLowerCase())).size !== choices.length) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'two choices are the same');
  }
  const correct = input.correctIndex;
  if (typeof correct !== 'number' || !Number.isInteger(correct) || !(correct in choices)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'correctIndex must point at a choice');
  }
  return { prompt: text(input.prompt, 'prompt', 500), choices, correctIndex: correct };
}

/** What every player is told. It never names the holder or says what the event is. */
export function announcement(startsAt: number, now: number, delays: number): string {
  const hours = Math.max(1, Math.round((startsAt - now) / 3_600_000));
  const when = `${hours} hour${hours === 1 ? '' : 's'}`;
  return delays === 0
    ? `A player has collected the 99th card. A special event for all players begins in ${when}.`
    : `The special event has moved. It now begins in ${when}.`;
}

export const CLAIM_STATUSES = ['pending', 'paid', 'void'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export interface ClaimInput {
  status: ClaimStatus;
  idVerified: boolean;
  taxForms: boolean;
  note: string;
}

export function parseClaim(input: Record<string, unknown>): ClaimInput {
  const { status, idVerified, taxForms, note } = input;
  if (!(CLAIM_STATUSES as readonly unknown[]).includes(status)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'unknown claim status');
  }
  if (typeof idVerified !== 'boolean' || typeof taxForms !== 'boolean') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'idVerified and taxForms must be true or false');
  }
  if (typeof note !== 'string' || note.length > 1000) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'note must be at most 1000 characters');
  }
  if (status === 'paid' && !(idVerified && taxForms)) {
    throw rpcError(
      Codes.FAILED_PRECONDITION,
      'verify the winner\u2019s ID and tax forms before marking the prize paid',
    );
  }
  if (status === 'void' && note.trim() === '') {
    throw rpcError(Codes.INVALID_ARGUMENT, 'say in the note why the prize is void');
  }
  return { status: status as ClaimStatus, idVerified, taxForms, note: note.trim() };
}

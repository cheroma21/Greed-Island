// Grading challenge submissions. Answers are stored only as salted hashes, so neither
// the database nor this code holds a solution. Pure: hashing and randomness are passed
// in, so the rules are unit-tested without Nakama.
import { Codes, rpcError } from './errors';

export type HashFn = (input: string) => string;

/**
 * Stored grader config (game.challenges.grader).
 * - answer: a typed answer or on-site code, matched by salted hash.
 * - score: a mini-game reports a score; it must reach `min`. Client-reported, so only
 *   for low tiers (see tierAllowsGrader).
 * - sequence: the server generates a per-session sequence (a memory game shows it);
 *   the player must repeat it.
 * - steps: completing every chain check-in is the whole challenge.
 * - staff: the partner's rotating staff code is the whole check (for example, staff
 *   confirm a donation).
 * Any kind may also require all chain steps first, and a minimum time.
 */
export type Grader =
  | { kind: 'answer'; salt: string; hashes: string[]; minSeconds: number }
  | { kind: 'score'; min: number; max: number; minSeconds: number }
  | { kind: 'sequence'; length: number; symbols: number; minSeconds: number }
  | { kind: 'steps'; minSeconds: number }
  | { kind: 'staff'; minSeconds: number };

export type GraderKind = Grader['kind'];

export interface Submission {
  answer?: string;
  score?: number;
  sequence?: number[];
  /** The code partner staff show, for a partner-hosted challenge. */
  staffCode?: string;
}

export interface SessionFacts {
  elapsedSeconds: number;
  stepsDone: number;
  totalSteps: number;
  /** Per-session values from the session's secret (e.g. the generated sequence). */
  secret: { sequence?: number[] };
  /** Partner-hosted only: whether the submitted staff code was right (null: none sent). */
  staffCode?: boolean | null;
}

export type Verdict =
  | { pass: true }
  | {
      pass: false;
      reason: 'wrong' | 'too_fast' | 'steps_missing' | 'staff_code';
      countsAsAttempt: boolean;
    };

const bad = (m: string) => rpcError(Codes.INVALID_ARGUMENT, m);

/**
 * Makes answers comparable: case, accents, punctuation and spacing don't matter.
 * "  Ça  va, Bien! " → "ca va bien".
 */
export function normalizeAnswer(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function answerHash(hash: HashFn, salt: string, answer: string): string {
  return hash(`${salt}|${normalizeAnswer(answer)}`);
}

function int(v: unknown, field: string, lo: number, hi: number, d?: number): number {
  const x = v === undefined && d !== undefined ? d : v;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) {
    throw bad(`grader.${field} must be an integer ${lo}-${hi}`);
  }
  return x;
}

/**
 * Validates a Game Master's grader. For `answer`, the plaintext `answers` are hashed
 * here and dropped; `keep` (the stored grader being edited) lets an edit keep its
 * existing hashes when no new answers are typed.
 */
export function parseGraderInput(
  raw: unknown,
  hash: HashFn,
  newSalt: () => string,
  keep?: Grader,
): Grader {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('grader must be an object');
  const o = raw as Record<string, unknown>;
  const minSeconds = int(o.minSeconds, 'minSeconds', 0, 3600, 0);
  switch (o.kind) {
    case 'answer': {
      if (o.answers === undefined && keep?.kind === 'answer') {
        return { ...keep, minSeconds };
      }
      if (!Array.isArray(o.answers) || o.answers.length < 1 || o.answers.length > 20) {
        throw bad('grader.answers must list 1-20 accepted answers');
      }
      const salt = newSalt();
      const hashes = o.answers.map((a: unknown, i: number) => {
        if (typeof a !== 'string' || normalizeAnswer(a).length === 0 || a.length > 200) {
          throw bad(`grader.answers[${i}] must be text with letters or digits`);
        }
        return answerHash(hash, salt, a);
      });
      return { kind: 'answer', salt, hashes: [...new Set(hashes)], minSeconds };
    }
    case 'score': {
      const min = int(o.min, 'min', 0, 1_000_000);
      const max = int(o.max, 'max', min, 1_000_000, Math.max(min, 1_000_000));
      return { kind: 'score', min, max, minSeconds };
    }
    case 'sequence':
      return {
        kind: 'sequence',
        length: int(o.length, 'length', 3, 30, 6),
        symbols: int(o.symbols, 'symbols', 2, 9, 4),
        minSeconds,
      };
    case 'steps':
      return { kind: 'steps', minSeconds };
    case 'staff':
      return { kind: 'staff', minSeconds };
    default:
      throw bad('grader.kind must be answer, score, sequence, steps or staff');
  }
}

/** What the admin console may see of a stored grader: never hashes or salt. */
export function graderSummary(g: Grader): Record<string, unknown> {
  if (g.kind === 'answer')
    return { kind: g.kind, answers: g.hashes.length, minSeconds: g.minSeconds };
  return { ...g };
}

/**
 * Tiered verification: Legendary and Mythic Key cards need an input only obtainable on
 * site (an answer or code). A client-reported score is never enough above Rare.
 */
export function tierAllowsGrader(
  tier: string | null,
  kind: GraderKind,
  steps: number,
  hasPartner = false,
): boolean {
  // The staff code can only be read on site, so it is strong enough for any tier.
  if (kind === 'staff') return hasPartner;
  if (kind === 'steps' && steps === 0) return false;
  if (tier === 'mythic' || tier === 'legendary') return kind === 'answer';
  if (tier === 'epic') return kind !== 'score';
  return true;
}

/** Per-session secret values, generated when the session starts. */
export function sessionSecret(g: Grader, randomInt: (lo: number, hi: number) => number) {
  if (g.kind !== 'sequence') return {};
  return { sequence: Array.from({ length: g.length }, () => randomInt(0, g.symbols - 1)) };
}

/** What the challenge (bundle or native module) is told about how it's graded. */
export function graderBrief(g: Grader, secret: SessionFacts['secret']): Record<string, unknown> {
  switch (g.kind) {
    case 'answer':
      return { kind: 'answer' };
    case 'score':
      return { kind: 'score', min: g.min };
    case 'sequence':
      return { kind: 'sequence', symbols: g.symbols, sequence: secret.sequence ?? [] };
    case 'steps':
      return { kind: 'steps' };
    case 'staff':
      return { kind: 'staff' };
  }
}

/** Validates the shape of a submission (before grading). */
export function parseSubmission(raw: unknown): Submission {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('submission must be an object');
  const o = raw as Record<string, unknown>;
  const out: Submission = {};
  if (o.answer !== undefined) {
    if (typeof o.answer !== 'string' || o.answer.length > 200) throw bad('answer must be text');
    out.answer = o.answer;
  }
  if (o.staffCode !== undefined) {
    if (typeof o.staffCode !== 'string' || o.staffCode.length > 20) {
      throw bad('staffCode must be text');
    }
    out.staffCode = o.staffCode;
  }
  if (o.score !== undefined) {
    if (typeof o.score !== 'number' || !Number.isFinite(o.score))
      throw bad('score must be a number');
    out.score = o.score;
  }
  if (o.sequence !== undefined) {
    if (
      !Array.isArray(o.sequence) ||
      o.sequence.length > 30 ||
      !o.sequence.every((n) => Number.isInteger(n))
    ) {
      throw bad('sequence must be a list of whole numbers');
    }
    out.sequence = o.sequence as number[];
  }
  return out;
}

/**
 * Grades one submission. Missing steps and submitting too fast don't use up an attempt
 * (the player did nothing wrong yet); a wrong answer does.
 */
export function grade(g: Grader, sub: Submission, facts: SessionFacts, hash: HashFn): Verdict {
  if (facts.stepsDone < facts.totalSteps) {
    return { pass: false, reason: 'steps_missing', countsAsAttempt: false };
  }
  if (facts.elapsedSeconds < g.minSeconds) {
    return { pass: false, reason: 'too_fast', countsAsAttempt: false };
  }
  // Forgetting the staff code costs nothing; guessing it does.
  if (facts.staffCode === null) {
    return { pass: false, reason: 'staff_code', countsAsAttempt: false };
  }
  if (facts.staffCode === false) {
    return { pass: false, reason: 'staff_code', countsAsAttempt: true };
  }
  const wrong: Verdict = { pass: false, reason: 'wrong', countsAsAttempt: true };
  switch (g.kind) {
    case 'answer':
      if (sub.answer === undefined) return wrong;
      return g.hashes.includes(answerHash(hash, g.salt, sub.answer)) ? { pass: true } : wrong;
    case 'score':
      if (sub.score === undefined || sub.score > g.max) return wrong;
      return sub.score >= g.min ? { pass: true } : wrong;
    case 'sequence': {
      const want = facts.secret.sequence ?? [];
      const got = sub.sequence ?? [];
      return want.length > 0 && want.length === got.length && want.every((n, i) => n === got[i])
        ? { pass: true }
        : wrong;
    }
    case 'steps':
      return { pass: true };
    case 'staff':
      // Fails closed if the challenge lost its partner.
      return facts.staffCode === true ? { pass: true } : wrong;
  }
}

/** A stored grader read back from the database (lenient: unknown shapes fail closed). */
export function readGrader(raw: unknown): Grader | null {
  const o = raw as Partial<Record<string, unknown>> | null;
  if (!o || typeof o !== 'object') return null;
  const minSeconds = typeof o.minSeconds === 'number' ? o.minSeconds : 0;
  switch (o.kind) {
    case 'answer':
      return typeof o.salt === 'string' && Array.isArray(o.hashes)
        ? { kind: 'answer', salt: o.salt, hashes: o.hashes.map(String), minSeconds }
        : null;
    case 'score':
      return typeof o.min === 'number'
        ? {
            kind: 'score',
            min: o.min,
            max: typeof o.max === 'number' ? o.max : 1_000_000,
            minSeconds,
          }
        : null;
    case 'sequence':
      return typeof o.length === 'number' && typeof o.symbols === 'number'
        ? { kind: 'sequence', length: o.length, symbols: o.symbols, minSeconds }
        : null;
    case 'steps':
      return { kind: 'steps', minSeconds };
    case 'staff':
      return { kind: 'staff', minSeconds };
    default:
      return null;
  }
}

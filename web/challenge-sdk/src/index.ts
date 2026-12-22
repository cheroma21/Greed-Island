/**
 * The bridge between a web challenge bundle and the Greed Island app.
 *
 * A bundle is one self-contained HTML file. The app decrypts it, shows it in a
 * locked-down web view with no network access, and answers these calls over
 * `window.webkit.messageHandlers.gi`. Grading happens on the server: a bundle never
 * knows the answer, it only collects the player's input and calls `GI.submit`.
 */

export type GraderBrief = (
  | { kind: 'answer' }
  | { kind: 'score'; min: number }
  | { kind: 'sequence'; symbols: number; sequence: number[] }
  | { kind: 'steps' }
  /** Partner staff confirm it: the staff code is the whole submission. */
  | { kind: 'staff' }
) & {
  /** Hosted by a partner: ask for the code staff show, and submit it as `staffCode`. */
  staffCode?: boolean;
};

export interface ChallengeInfo {
  sessionId: string;
  title: string;
  intro: string;
  /** ISO time when the session expires. */
  expiresAt: string;
  attemptsLeft: number;
  /** Names of chain check-in points, in order. */
  steps: string[];
  stepsDone: number;
  grader: GraderBrief;
}

export interface Submission {
  answer?: string;
  score?: number;
  sequence?: number[];
  staffCode?: string;
}

export type Outcome = 'passed' | 'wrong' | 'failed' | 'too_fast' | 'steps_missing' | 'staff_code';

export interface SubmitResult {
  outcome: Outcome;
  attemptsLeft: number;
  /** Set when the session failed: minutes before the player may try again. */
  retryMinutes?: number;
}

export interface CheckInResult {
  stepsDone: number;
  totalSteps: number;
  checkedIn: string;
}

export type Haptic = 'success' | 'warning' | 'error' | 'light' | 'medium' | 'heavy' | 'selection';

export type Op = 'info' | 'submit' | 'checkIn' | 'haptic' | 'close';

/** The message the app receives. Bump `v` on breaking changes. */
export interface BridgeMessage {
  v: 1;
  op: Op;
  args?: unknown;
}

export interface Bridge {
  postMessage(message: BridgeMessage): Promise<unknown>;
}

declare global {
  interface Window {
    webkit?: { messageHandlers?: { gi?: Bridge } };
    /** Installed by the development mock (`gi-bundle --mock`). */
    __giMock?: Bridge;
  }
}

export class BridgeError extends Error {
  override name = 'BridgeError';
}

function bridge(): Bridge {
  const w = globalThis as unknown as Window;
  const b = w.webkit?.messageHandlers?.gi ?? w.__giMock;
  if (!b) throw new BridgeError('not running inside the Greed Island app');
  return b;
}

async function call<T>(op: Op, args?: unknown): Promise<T> {
  try {
    return (await bridge().postMessage({ v: 1, op, args })) as T;
  } catch (e) {
    if (e instanceof BridgeError) throw e;
    throw new BridgeError(e instanceof Error ? e.message : String(e));
  }
}

/** True when the page is running in the app (or under the development mock). */
function isAvailable(): boolean {
  const w = globalThis as unknown as Window;
  return Boolean(w.webkit?.messageHandlers?.gi ?? w.__giMock);
}

/** The current session: title, attempts left, chain steps and what kind of input is graded. */
function info(): Promise<ChallengeInfo> {
  return call('info');
}

/**
 * Sends the player's input to the server for grading. On `passed` the app shows the
 * rewards and closes the challenge; on `failed` the session is over.
 */
function submit(submission: Submission): Promise<SubmitResult> {
  return call('submit', submission);
}

/** Checks in at the next chain step. The server checks the player's verified location. */
function checkIn(): Promise<CheckInResult> {
  return call('checkIn');
}

function haptic(kind: Haptic = 'light'): Promise<void> {
  return call('haptic', { kind });
}

/** Closes the challenge view. The session stays open until it passes, fails or expires. */
function close(): Promise<void> {
  return call('close');
}

export const GI = { isAvailable, info, submit, checkIn, haptic, close };
export default GI;

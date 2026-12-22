/**
 * A stand-in for the app's bridge, for building bundles in a desktop browser.
 * `gi-bundle --mock` puts this in front of the bundle. It grades locally against the
 * config below, so keep real answers out of anything you commit.
 *
 * Config: an optional `<script type="application/json" id="gi-mock">` in the page:
 * `{ "answer": "...", "minScore": 0, "steps": ["..."], "maxAttempts": 5,
 *    "grader": "answer" | "score" | "sequence" | "steps" | "staff", "staffCode": "000000" }`
 */
import type { Bridge, BridgeMessage, ChallengeInfo, GraderBrief, Submission } from './index';

export interface MockConfig {
  grader: GraderBrief['kind'];
  answer: string;
  minScore: number;
  steps: string[];
  maxAttempts: number;
  sequenceLength: number;
  symbols: number;
  /** Set to act like a partner-hosted challenge that needs this code. */
  staffCode: string | null;
}

export const DEFAULT_MOCK: MockConfig = {
  grader: 'answer',
  answer: 'test answer',
  minScore: 0,
  steps: [],
  maxAttempts: 5,
  sequenceLength: 4,
  symbols: 4,
  staffCode: null,
};

/** The server's answer normalization (server/src/core/grader.ts), so the mock agrees. */
export function normalizeAnswer(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function createMock(
  config: Partial<MockConfig> = {},
  log: (line: string) => void = () => {},
) {
  const c = { ...DEFAULT_MOCK, ...config };
  let attempts = 0;
  let stepsDone = 0;
  let closed = false;
  const sequence = Array.from({ length: c.sequenceLength }, () =>
    Math.floor(Math.random() * c.symbols),
  );

  function brief(): GraderBrief {
    switch (c.grader) {
      case 'score':
        return { kind: 'score', min: c.minScore };
      case 'sequence':
        return { kind: 'sequence', symbols: c.symbols, sequence };
      default:
        return { kind: c.grader };
    }
  }

  const staffCode = c.staffCode ?? (c.grader === 'staff' ? '000000' : null);

  function correct(s: Submission): boolean {
    switch (c.grader) {
      case 'answer':
        return normalizeAnswer(s.answer ?? '') === normalizeAnswer(c.answer);
      case 'score':
        return (s.score ?? -Infinity) >= c.minScore;
      case 'sequence':
        return JSON.stringify(s.sequence ?? []) === JSON.stringify(sequence);
      case 'steps':
      case 'staff':
        return true;
    }
  }

  function handle(m: BridgeMessage): unknown {
    if (closed && m.op !== 'haptic' && m.op !== 'close') throw new Error('challenge is closed');
    switch (m.op) {
      case 'info': {
        const info: ChallengeInfo = {
          sessionId: '00000000-0000-0000-0000-000000000000',
          title: 'Mock Challenge',
          intro: 'Running under the development mock.',
          expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          attemptsLeft: c.maxAttempts - attempts,
          steps: c.steps,
          stepsDone,
          grader: { ...brief(), staffCode: staffCode !== null },
        };
        return info;
      }
      case 'checkIn': {
        if (stepsDone >= c.steps.length) throw new Error('every step is already checked in');
        const name = c.steps[stepsDone] ?? '';
        stepsDone += 1;
        return { stepsDone, totalSteps: c.steps.length, checkedIn: name };
      }
      case 'submit': {
        const s = (m.args ?? {}) as Submission;
        if (stepsDone < c.steps.length)
          return { outcome: 'steps_missing', attemptsLeft: c.maxAttempts - attempts };
        const codeOk = staffCode === null || s.staffCode === staffCode;
        if (!codeOk && s.staffCode === undefined)
          return { outcome: 'staff_code', attemptsLeft: c.maxAttempts - attempts };
        if (codeOk && correct(s)) {
          closed = true;
          return { outcome: 'passed', attemptsLeft: c.maxAttempts - attempts };
        }
        attempts += 1;
        if (attempts >= c.maxAttempts) {
          closed = true;
          return { outcome: 'failed', attemptsLeft: 0, retryMinutes: 10 };
        }
        return { outcome: codeOk ? 'wrong' : 'staff_code', attemptsLeft: c.maxAttempts - attempts };
      }
      case 'haptic':
        return null;
      case 'close':
        closed = true;
        return null;
    }
  }

  const bridge: Bridge = {
    async postMessage(m) {
      try {
        const reply = handle(m);
        log(`${m.op} → ${JSON.stringify(reply)}`);
        return reply;
      } catch (e) {
        log(`${m.op} ✗ ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      }
    },
  };
  return bridge;
}

/** Installs the mock on `window` with a small log strip. Called by the `--mock` build. */
export function installMock(): void {
  const strip = document.createElement('pre');
  strip.setAttribute(
    'style',
    'position:fixed;left:0;right:0;bottom:0;margin:0;max-height:30vh;overflow:auto;' +
      'font:11px ui-monospace,monospace;background:#111;color:#9f9;padding:6px;z-index:2147483647',
  );
  // The admin console refuses uploads containing "[gi mock]" (web/admin/src/api.ts).
  strip.textContent = '[gi mock] ready\n';
  const log = (line: string) => {
    strip.textContent += `[gi mock] ${line}\n`;
    strip.scrollTop = strip.scrollHeight;
  };
  // This runs at the top of <head>, before the page's config element is parsed, so
  // read the config on the first call.
  let mock: Bridge | undefined;
  window.__giMock = {
    postMessage(m) {
      if (!mock) {
        const el = document.getElementById('gi-mock');
        const config = el?.textContent ? (JSON.parse(el.textContent) as Partial<MockConfig>) : {};
        mock = createMock(config, log);
      }
      return mock.postMessage(m);
    },
  };
  if (document.body) document.body.appendChild(strip);
  else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(strip));
}

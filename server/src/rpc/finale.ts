// The finale. Everything is in the database and follows the clock, so a restart or a
// dropped connection loses nothing: a player just asks again.
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import {
  announcement,
  answerLatency,
  choiceOrder,
  GAP_SECONDS,
  parseChoice,
  parseOrdinal,
  QUESTION_SECONDS,
  QUIZ_QUESTIONS,
  quizClock,
  type QuizQuestion,
  type QuizTiming,
} from '../core/finale';
import { requireAdminOrServer } from './admin';
import { readAttestedRequest } from './attest';
import { requireVerifiedAccount } from './context';
import { currentSeasonId, withDb } from './db';

const ANNOUNCEMENT_CODE = 100;
const ARM_BEFORE_MS = 5 * 60_000;

interface FinaleRow {
  id: string;
  seasonId: string;
  state: string;
  startsAt: number;
  /** Null until the quiz is armed. */
  timing: QuizTiming | null;
  winner: string | null;
  /** The database clock when the row was read. */
  now: number;
}

function loadFinale(nk: nkruntime.Nakama, seasonId: string): FinaleRow | null {
  const r = nk.sqlQuery(
    `SELECT id::text AS id, state, question_count, question_seconds, gap_seconds,
            winner_user_id::text AS winner,
            (extract(epoch FROM starts_at) * 1000)::float8 AS starts,
            (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now
     FROM game.finales WHERE season_id = $1`,
    [seasonId],
  )[0];
  if (!r) return null;
  const startsAt = Number(r.starts);
  return {
    id: String(r.id),
    seasonId,
    state: String(r.state),
    startsAt,
    timing:
      r.question_count === null
        ? null
        : {
            startsAt,
            count: Number(r.question_count),
            seconds: Number(r.question_seconds),
            gapSeconds: Number(r.gap_seconds),
          },
    winner: r.winner === null ? null : String(r.winner),
    now: Number(r.now),
  };
}

/** Arms, scores or moves the finale if it is time. Returns what happened, or null. */
function advance(nk: nkruntime.Nakama, logger: nkruntime.Logger, seasonId: string): string | null {
  const r = nk.sqlQuery('SELECT game.finale_advance($1, $2, $3, $4) AS did', [
    seasonId,
    QUIZ_QUESTIONS,
    QUESTION_SECONDS,
    GAP_SECONDS,
  ])[0];
  const did = r?.did ? String(r.did) : null;
  if (did === 'not_ready' || did === 'delayed') {
    logger.error('finale %s: check the Finale page in the admin console', did);
  } else if (did) {
    logger.info('finale %s', did);
  }
  return did;
}

/** Tells every player, once per start time. */
function announce(nk: nkruntime.Nakama, logger: nkruntime.Logger, seasonId: string): boolean {
  const r = nk.sqlQuery(
    `UPDATE game.finales SET announced_at = now()
     WHERE season_id = $1 AND announced_at IS NULL AND state = 'scheduled'
     RETURNING delays, (extract(epoch FROM starts_at) * 1000)::float8 AS starts,
               (extract(epoch FROM now()) * 1000)::float8 AS now`,
    [seasonId],
  )[0];
  if (!r) return false;
  const startsAt = Number(r.starts);
  try {
    nk.notificationSendAll(
      announcement(startsAt, Number(r.now), Number(r.delays)),
      { startsAt: new Date(startsAt).toISOString() },
      ANNOUNCEMENT_CODE,
      true,
    );
  } catch (err) {
    // Try again on the next tick.
    nk.sqlExec('UPDATE game.finales SET announced_at = NULL WHERE season_id = $1', [seasonId]);
    logger.error('finale announcement failed: %v', err);
    return false;
  }
  return true;
}

/** Scheduler job, every minute (http_key or admin). Only ever does what is due. */
export function rpcAdminFinaleTick(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  requireAdminOrServer(ctx, nk);
  return withDb(logger, 'finale tick', () => {
    const row = nk.sqlQuery(
      `SELECT f.season_id::text AS id FROM game.finales f JOIN game.seasons s ON s.id = f.season_id
       WHERE f.state <> 'finished' AND s.status = 'live'`,
      [],
    )[0];
    if (!row) return JSON.stringify({ did: null, announced: false });
    const seasonId = String(row.id);
    const did = advance(nk, logger, seasonId);
    return JSON.stringify({ did, announced: announce(nk, logger, seasonId) });
  });
}

function orderFor(
  ctx: nkruntime.Context,
  nk: nkruntime.Nakama,
  finaleId: string,
  userId: string,
  ordinal: number,
  choices: number,
): number[] {
  const key = configFromContext(ctx).contentKey;
  const hash = nk.hmacSha256Hash(`quiz:${finaleId}:${userId}:${ordinal}`, key);
  return choiceOrder(new Uint8Array(hash), choices);
}

export function openQuestion(
  ctx: nkruntime.Context,
  nk: nkruntime.Nakama,
  sealed: unknown,
): QuizQuestion {
  return JSON.parse(
    nk.aes256Decrypt(String(sealed), configFromContext(ctx).contentKey),
  ) as QuizQuestion;
}

function loadQuestion(
  ctx: nkruntime.Context,
  nk: nkruntime.Nakama,
  seasonId: string,
  ordinal: number,
): QuizQuestion {
  const r = nk.sqlQuery(
    'SELECT sealed FROM game.quiz_questions WHERE season_id = $1 AND ordinal = $2',
    [seasonId, ordinal],
  )[0];
  if (!r) throw rpcError(Codes.INTERNAL, 'internal error');
  return openQuestion(ctx, nk, r.sealed);
}

function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Where the finale is, and the open question if there is one. The app calls this on
 * opening, and at each question's start. Says nothing about right answers, and nothing
 * about the event being a quiz before it starts.
 */
export function rpcFinaleGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  _payload: string,
): string {
  const userId = requireVerifiedAccount(ctx, nk);
  const seasonId = currentSeasonId(nk, logger);
  const out = withDb(logger, 'finale get', () => {
    let f = loadFinale(nk, seasonId);
    if (!f) return { state: 'none' };
    const due = f.timing
      ? quizClock(f.timing, f.now).phase === 'over'
      : f.now >= f.startsAt - ARM_BEFORE_MS;
    if (f.state !== 'finished' && due && advance(nk, logger, seasonId)) {
      f = loadFinale(nk, seasonId) ?? f;
    }

    const base = { serverTime: isoTime(f.now), startsAt: isoTime(f.startsAt) };
    if (f.state === 'finished') {
      const mine = nk.sqlQuery('SELECT score FROM game.finale_standings($1) WHERE user_id = $2', [
        f.id,
        userId,
      ])[0];
      return {
        ...base,
        state: 'finished',
        won: f.winner === userId,
        score: mine ? Number(mine.score) : null,
        questionCount: f.timing?.count,
      };
    }
    const clock = f.timing ? quizClock(f.timing, f.now) : null;
    if (!f.timing || !clock || clock.phase === 'before') return { ...base, state: 'scheduled' };
    if (clock.phase === 'over') return { ...base, state: 'scoring' };

    const live = {
      ...base,
      state: 'live',
      questionCount: f.timing.count,
      ordinal: clock.ordinal,
      opensAt: isoTime(clock.opensAt),
      closesAt: isoTime(clock.closesAt),
      nextAt: isoTime(clock.closesAt + f.timing.gapSeconds * 1000),
    };
    if (clock.phase === 'gap') return { ...live, question: null };
    const q = loadQuestion(ctx, nk, seasonId, clock.ordinal);
    const order = orderFor(ctx, nk, f.id, userId, clock.ordinal, q.choices.length);
    const answer = nk.sqlQuery(
      'SELECT choice FROM game.finale_answers WHERE finale_id = $1 AND user_id = $2 AND ordinal = $3',
      [f.id, userId, clock.ordinal],
    )[0];
    return {
      ...live,
      question: {
        prompt: q.prompt,
        choices: order.map((i) => q.choices[i]),
        answered: answer ? order.indexOf(Number(answer.choice)) : null,
      },
    };
  });
  return JSON.stringify(out);
}

/**
 * Answers the open question: `{ ordinal, choice }`, choice being the position the player
 * saw. The first answer stands: sending again returns that one, so a retry is safe.
 */
export function rpcFinaleAnswer(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  // Checking the signature takes time that isn't the player's.
  const arrived = Date.now();
  const userId = requireVerifiedAccount(ctx, nk);
  const { body } = readAttestedRequest(ctx, logger, nk, userId, payload);
  const ordinal = parseOrdinal(body.ordinal);
  const shown = parseChoice(body.choice);
  const seasonId = currentSeasonId(nk, logger);
  const out = withDb(logger, 'finale answer', () => {
    const f = loadFinale(nk, seasonId);
    if (!f || f.state !== 'armed' || !f.timing) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'nothing to answer right now');
    }
    const at = f.now - (Date.now() - arrived);
    const latency = answerLatency(f.timing, ordinal, at);
    if (latency === null) throw rpcError(Codes.FAILED_PRECONDITION, 'that question is closed');
    const q = loadQuestion(ctx, nk, seasonId, ordinal);
    const order = orderFor(ctx, nk, f.id, userId, ordinal, q.choices.length);
    const choice = order[shown];
    if (choice === undefined) throw rpcError(Codes.INVALID_ARGUMENT, 'choice is not valid');
    // Only while the quiz is still running: a stalled request can't change a scored finale.
    const saved = nk.sqlExec(
      `INSERT INTO game.finale_answers (finale_id, user_id, ordinal, choice, correct, latency_ms, received_at)
       SELECT f.id, $2, $3, $4, $5, $6, to_timestamp($7::float8 / 1000)
       FROM game.finales f WHERE f.id = $1 AND f.state = 'armed' FOR SHARE
       ON CONFLICT (finale_id, user_id, ordinal) DO NOTHING`,
      [f.id, userId, ordinal, choice, choice === q.correctIndex, latency, at],
    );
    if (saved.rowsAffected === 1) return { ordinal, choice: shown };
    const first = nk.sqlQuery(
      'SELECT choice FROM game.finale_answers WHERE finale_id = $1 AND user_id = $2 AND ordinal = $3',
      [f.id, userId, ordinal],
    )[0];
    if (!first) throw rpcError(Codes.FAILED_PRECONDITION, 'nothing to answer right now');
    return { ordinal, choice: order.indexOf(Number(first.choice)) };
  });
  return JSON.stringify(out);
}

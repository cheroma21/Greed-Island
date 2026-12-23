// Game Master API for the quiz and the prize. The finale itself is read-only here: it
// can't be triggered, moved or called off by hand.
import { parseUuid } from '../core/cards';
import { configFromContext } from '../core/config';
import { Codes, rpcError } from '../core/errors';
import { parseClaim, parseOrdinal, parseQuizQuestion, QUIZ_QUESTIONS } from '../core/finale';
import { parseObjectPayload } from '../core/payload';
import { audit, iso, requireAdmin } from './admin';
import { withDb } from './db';
import { openQuestion } from './finale';

function text(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/** All 100 slots, each with its Key card's challenge to write the question about. */
export function rpcAdminQuizList(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  const questions = withDb(logger, 'quiz list', () =>
    nk
      .sqlQuery(
        `SELECT n AS ordinal, d.name AS card, q.sealed,
                (SELECT string_agg(c.title, ' / ' ORDER BY c.title) FROM game.challenges c
                 WHERE c.card_def_id = d.id) AS challenge
         FROM generate_series(1, $2::int) n
         LEFT JOIN game.card_defs d ON d.season_id = $1 AND d.number = n
         LEFT JOIN game.quiz_questions q ON q.season_id = $1 AND q.ordinal = n
         ORDER BY n`,
        [seasonId, QUIZ_QUESTIONS],
      )
      .map((r) => ({
        ordinal: Number(r.ordinal),
        cardName: text(r.card),
        challengeTitle: text(r.challenge),
        question: r.sealed === null ? null : openQuestion(ctx, nk, r.sealed),
      })),
  );
  return JSON.stringify({ questions });
}

/** `{ seasonId, ordinal, prompt, choices, correctIndex }`, or `{ seasonId, ordinal, prompt: null }` to clear it. */
export function rpcAdminQuizSet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const seasonId = parseUuid(input.seasonId, 'seasonId');
  const ordinal = parseOrdinal(input.ordinal);
  const question = input.prompt === null ? null : parseQuizQuestion(input);
  withDb(logger, 'quiz set', () => {
    if (nk.sqlQuery('SELECT 1 FROM game.seasons WHERE id = $1', [seasonId]).length === 0) {
      throw rpcError(Codes.NOT_FOUND, 'season not found');
    }
    if (question) {
      nk.sqlExec(
        `INSERT INTO game.quiz_questions (season_id, ordinal, sealed) VALUES ($1, $2, $3)
         ON CONFLICT (season_id, ordinal) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now()`,
        [
          seasonId,
          ordinal,
          nk.aes256Encrypt(JSON.stringify(question), configFromContext(ctx).contentKey),
        ],
      );
    } else {
      nk.sqlExec('DELETE FROM game.quiz_questions WHERE season_id = $1 AND ordinal = $2', [
        seasonId,
        ordinal,
      ]);
    }
    // Never the question itself: the audit log isn't encrypted.
    audit(nk, actor, question ? 'quiz_set' : 'quiz_clear', seasonId, { ordinal });
  });
  return JSON.stringify({ ordinal, question });
}

/** Status, readiness, results with anti-cheat facts, and the prize claim. */
export function rpcAdminFinaleGet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  requireAdmin(ctx, nk);
  const seasonId = parseUuid(parseObjectPayload(payload).seasonId, 'seasonId');
  const out = withDb(logger, 'admin finale', () => {
    const ready = nk.sqlQuery(
      `SELECT (SELECT string_agg(n::text, ',' ORDER BY n) FROM generate_series(1, $2::int) n
                WHERE NOT EXISTS (SELECT 1 FROM game.quiz_questions q
                                  WHERE q.season_id = $1 AND q.ordinal = n)) AS missing,
              EXISTS (SELECT 1 FROM game.card_defs WHERE season_id = $1 AND number = 100) AS prize,
              (SELECT COALESCE(max(c), 0)::int FROM (
                 SELECT count(DISTINCT d.number) AS c FROM game.card_instances i
                 JOIN game.card_defs d ON d.id = i.card_def_id
                 WHERE i.season_id = $1 AND i.owner_user_id IS NOT NULL AND d.number BETWEEN 1 AND 99
                 GROUP BY i.owner_user_id) x) AS closest`,
      [seasonId, QUIZ_QUESTIONS],
    )[0];
    const f = nk.sqlQuery(
      `SELECT f.id::text AS id, f.state, f.delays, f.question_count,
              f.triggered_by::text AS holder, u.username AS holder_name,
              ${iso('f.triggered_at')} AS triggered_at, ${iso('f.starts_at')} AS starts_at,
              ${iso('f.announced_at')} AS announced_at, ${iso('f.finished_at')} AS finished_at,
              c.user_id::text AS winner, w.username AS winner_name, c.status AS claim, c.id_verified,
              c.tax_forms, c.note, ${iso('c.updated_at')} AS claim_updated
       FROM game.finales f
       LEFT JOIN game.prize_claims c ON c.finale_id = f.id
       LEFT JOIN public.users u ON u.id = f.triggered_by
       LEFT JOIN public.users w ON w.id = c.user_id
       WHERE f.season_id = $1`,
      [seasonId],
    )[0];
    const standings = f
      ? nk
          .sqlQuery(
            `SELECT s.user_id::text AS id, u.username, s.score, s.total_ms::float8 AS total_ms,
                    s.excluded, s.rank,
                    (SELECT string_agg(k.kind || ' ×' || k.n, ', ' ORDER BY k.kind) FROM (
                       SELECT kind, count(*) AS n FROM game.anticheat_signals a
                       WHERE a.user_id = s.user_id GROUP BY kind) k) AS signals,
                    (SELECT count(*)::int FROM game.reports r WHERE r.target = s.user_id) AS reports
             FROM game.finale_standings($1) s LEFT JOIN public.users u ON u.id = s.user_id
             ORDER BY s.score DESC, s.total_ms, s.user_id LIMIT 25`,
            [String(f.id)],
          )
          .map((r) => ({
            userId: String(r.id),
            username: text(r.username),
            score: Number(r.score),
            totalMs: Number(r.total_ms),
            excluded: r.excluded === true,
            rank: r.rank === null ? null : Number(r.rank),
            signals: text(r.signals),
            reports: Number(r.reports),
          }))
      : [];
    const exclusions = nk
      .sqlQuery(
        `SELECT x.user_id::text AS id, u.username, x.reason FROM game.prize_exclusions x
         LEFT JOIN public.users u ON u.id = x.user_id ORDER BY x.created_at`,
        [],
      )
      .map((r) => ({
        userId: String(r.id),
        username: text(r.username),
        reason: String(r.reason),
      }));
    const missing = text(ready?.missing);
    return {
      readiness: {
        missingQuestions: missing ? missing.split(',').map(Number) : [],
        prizeCard: ready?.prize === true,
        closestPlayer: Number(ready?.closest ?? 0),
      },
      finale: f
        ? {
            id: String(f.id),
            state: String(f.state),
            delays: Number(f.delays),
            questionCount: f.question_count === null ? null : Number(f.question_count),
            triggeredBy: { userId: String(f.holder), username: text(f.holder_name) },
            triggeredAt: String(f.triggered_at),
            startsAt: String(f.starts_at),
            announcedAt: text(f.announced_at),
            finishedAt: text(f.finished_at),
          }
        : null,
      claim:
        f && f.winner !== null
          ? {
              userId: String(f.winner),
              username: text(f.winner_name),
              status: String(f.claim),
              idVerified: f.id_verified === true,
              taxForms: f.tax_forms === true,
              note: String(f.note),
              updatedAt: String(f.claim_updated),
            }
          : null,
      standings,
      exclusions,
    };
  });
  return JSON.stringify(out);
}

/** `{ finaleId, status, idVerified, taxForms, note }`. A paid claim is closed. */
export function rpcAdminClaimSet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const finaleId = parseUuid(input.finaleId, 'finaleId');
  const c = parseClaim(input);
  withDb(logger, 'claim set', () => {
    const res = nk.sqlExec(
      `UPDATE game.prize_claims SET status = $2, id_verified = $3, tax_forms = $4, note = $5,
              updated_at = now()
       WHERE finale_id = $1 AND status <> 'paid'`,
      [finaleId, c.status, c.idVerified, c.taxForms, c.note],
    );
    if (res.rowsAffected !== 1) {
      throw rpcError(Codes.FAILED_PRECONDITION, 'there is no open prize claim');
    }
    audit(nk, actor, 'claim_set', finaleId, {
      status: c.status,
      idVerified: c.idVerified,
      taxForms: c.taxForms,
    });
  });
  return JSON.stringify({ claim: c });
}

/** `{ userId, reason }` keeps someone from winning the prize; `reason: null` lifts it. */
export function rpcAdminExclusionSet(
  ctx: nkruntime.Context,
  logger: nkruntime.Logger,
  nk: nkruntime.Nakama,
  payload: string,
): string {
  const actor = requireAdmin(ctx, nk);
  const input = parseObjectPayload(payload);
  const userId = parseUuid(input.userId, 'userId');
  const reason = input.reason === null ? null : String(input.reason ?? '').trim();
  if (reason !== null && (reason.length < 1 || reason.length > 200)) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'reason must be 1-200 characters');
  }
  withDb(logger, 'exclusion set', () => {
    if (nk.sqlQuery('SELECT 1 FROM game.accounts WHERE user_id = $1', [userId]).length === 0) {
      throw rpcError(Codes.NOT_FOUND, 'player not found');
    }
    if (reason === null) {
      nk.sqlExec('DELETE FROM game.prize_exclusions WHERE user_id = $1', [userId]);
    } else {
      nk.sqlExec(
        `INSERT INTO game.prize_exclusions (user_id, reason, created_by) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET reason = EXCLUDED.reason`,
        [userId, reason, actor],
      );
    }
    audit(nk, actor, reason === null ? 'exclusion_remove' : 'exclusion_set', userId, { reason });
  });
  return JSON.stringify({ userId, reason });
}

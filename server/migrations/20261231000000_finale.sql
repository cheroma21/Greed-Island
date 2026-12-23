-- migrate:up
-- Phase 7: the finale. The 99th distinct Key card schedules it; it then runs off the
-- clock, so nothing about a running quiz lives in server memory.

-- One question per Key card number; #100 is the owner's special question. The prompt,
-- choices and right answer are encrypted by the server and never stored in plain text.
CREATE TABLE game.quiz_questions (
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  ordinal    INT NOT NULL CHECK (ordinal BETWEEN 1 AND 100),
  sealed     TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, ordinal)
);

-- scheduled: counting down. armed: questions locked and timings fixed, from 5 minutes
-- before the start until it is scored. finished: there is a winner.
CREATE TABLE game.finales (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id        UUID NOT NULL UNIQUE REFERENCES game.seasons (id) ON DELETE CASCADE,
  triggered_by     UUID NOT NULL,
  triggered_at     TIMESTAMPTZ NOT NULL,
  starts_at        TIMESTAMPTZ NOT NULL,
  state            TEXT NOT NULL DEFAULT 'scheduled'
                   CHECK (state IN ('scheduled', 'armed', 'finished')),
  announced_at     TIMESTAMPTZ,
  -- How often it was moved to a later day (not ready, or the server was down).
  delays           INT NOT NULL DEFAULT 0,
  question_count   INT,
  question_seconds INT,
  gap_seconds      INT,
  finished_at      TIMESTAMPTZ,
  winner_user_id   UUID,
  CHECK (state = 'scheduled' OR (question_count > 0 AND question_seconds > 0 AND gap_seconds > 0)),
  CHECK ((state = 'finished') = (winner_user_id IS NOT NULL))
);

CREATE TABLE game.finale_answers (
  finale_id   UUID NOT NULL REFERENCES game.finales (id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  ordinal     INT NOT NULL,
  -- Position in the original order, not the shuffled one the player saw.
  choice      INT NOT NULL,
  correct     BOOLEAN NOT NULL,
  latency_ms  INT NOT NULL CHECK (latency_ms >= 0),
  received_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (finale_id, user_id, ordinal)
);

-- People who may play but can't win: the owner, and testers who saw real content.
CREATE TABLE game.prize_exclusions (
  user_id    UUID PRIMARY KEY REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  reason     TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Progress of the payout. Never holds documents, ID numbers or tax details: only that a
-- Game Master checked them. No foreign key on the winner, so the record outlives the account.
CREATE TABLE game.prize_claims (
  finale_id   UUID PRIMARY KEY REFERENCES game.finales (id) ON DELETE CASCADE,
  user_id     UUID NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'void')),
  id_verified BOOLEAN NOT NULL DEFAULT false,
  tax_forms   BOOLEAN NOT NULL DEFAULT false,
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 1000),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'paid' OR (id_verified AND tax_forms))
);

-- 8:00 PM in Baton Rouge, the next one at least 2 hours away. Local date math, so it is
-- still 8 PM across a daylight-saving change.
CREATE FUNCTION game.next_finale_start(p_now TIMESTAMPTZ) RETURNS TIMESTAMPTZ
LANGUAGE plpgsql STABLE AS $$
DECLARE
  d DATE := (p_now AT TIME ZONE 'America/Chicago')::date;
  t TIMESTAMPTZ := (d + time '20:00') AT TIME ZONE 'America/Chicago';
BEGIN
  IF t < p_now + interval '2 hours' THEN
    t := (d + 1 + time '20:00') AT TIME ZONE 'America/Chicago';
  END IF;
  RETURN t;
END $$;

-- How many different Key cards out of #1-99 a player owns.
CREATE FUNCTION game.distinct_key_cards(p_user UUID, p_season UUID) RETURNS INT
LANGUAGE sql VOLATILE AS $$
  SELECT count(DISTINCT d.number)::int FROM game.card_instances i
    JOIN game.card_defs d ON d.id = i.card_def_id
   WHERE i.owner_user_id = p_user AND i.season_id = p_season AND d.number BETWEEN 1 AND 99;
$$;

-- Schedules the finale when a player owns #1-99, however the last card reached them
-- (challenge, lair, trade, PvP or admin grant). Runs at commit, so a swap that only
-- passes through 99 cards doesn't count, and it can't be missed by any code path.
CREATE FUNCTION game.finale_check() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owned INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM game.seasons WHERE id = NEW.season_id AND status = 'live')
     OR EXISTS (SELECT 1 FROM game.finales WHERE season_id = NEW.season_id) THEN
    RETURN NULL;
  END IF;
  owned := game.distinct_key_cards(NEW.owner_user_id, NEW.season_id);
  IF owned BETWEEN 90 AND 98 THEN
    -- Two cards arriving at the same moment can't see each other: take turns and recount.
    PERFORM pg_advisory_xact_lock(hashtextextended('finale:' || NEW.season_id, 0));
    owned := game.distinct_key_cards(NEW.owner_user_id, NEW.season_id);
  END IF;
  IF owned = 99 THEN
    INSERT INTO game.finales (season_id, triggered_by, triggered_at, starts_at)
    VALUES (NEW.season_id, NEW.owner_user_id, now(), game.next_finale_start(now()))
    ON CONFLICT (season_id) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER card_instances_finale
  AFTER INSERT OR UPDATE OF owner_user_id ON game.card_instances
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.owner_user_id IS NOT NULL) EXECUTE FUNCTION game.finale_check();

-- Once triggered it can't be called off, so the season can't end around it.
CREATE FUNCTION game.seasons_finale_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status AND EXISTS (
    SELECT 1 FROM game.finales WHERE season_id = OLD.id AND state <> 'finished'
  ) THEN
    RAISE EXCEPTION 'GI:finale_pending';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER seasons_finale_guard BEFORE UPDATE OF status ON game.seasons
  FOR EACH ROW EXECUTE FUNCTION game.seasons_finale_guard();

-- Questions can't change while a quiz is about to run or running.
CREATE FUNCTION game.quiz_lock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st TEXT;
BEGIN
  SELECT state INTO st FROM game.finales
  WHERE season_id = COALESCE(NEW.season_id, OLD.season_id) FOR SHARE;
  IF st = 'armed' THEN
    RAISE EXCEPTION 'GI:quiz_locked';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER quiz_questions_lock BEFORE INSERT OR UPDATE OR DELETE ON game.quiz_questions
  FOR EACH ROW EXECUTE FUNCTION game.quiz_lock();

-- Scores. A question left out counts its full time, so skipping never beats guessing on
-- a tie. Excluded players have a score but no rank.
CREATE FUNCTION game.finale_standings(p_finale UUID)
RETURNS TABLE (user_id UUID, score INT, total_ms BIGINT, excluded BOOLEAN, rank INT)
LANGUAGE sql STABLE AS $$
  WITH s AS (
    SELECT a.user_id, count(*) FILTER (WHERE a.correct)::int AS score,
           sum(a.latency_ms) + (f.question_count - count(*)) * f.question_seconds * 1000 AS total_ms,
           EXISTS (SELECT 1 FROM game.prize_exclusions x WHERE x.user_id = a.user_id) AS excluded
    FROM game.finale_answers a JOIN game.finales f ON f.id = a.finale_id
    WHERE a.finale_id = p_finale
    GROUP BY a.user_id, f.question_count, f.question_seconds
  )
  SELECT s.user_id, s.score, s.total_ms::bigint, s.excluded,
         CASE WHEN NOT s.excluded THEN
           (row_number() OVER (PARTITION BY s.excluded ORDER BY s.score DESC, s.total_ms, s.user_id))::int
         END
  FROM s;
$$;

-- Moves a season's finale along when its time has come, and returns what it did:
-- 'armed', 'not_ready', 'delayed', 'finished', or NULL for nothing. Safe to call at any
-- time from anywhere; only one caller at a time does the work.
CREATE FUNCTION game.finale_advance(
  p_season UUID, p_questions INT, p_seconds INT, p_gap INT, p_now TIMESTAMPTZ DEFAULT now()
) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE
  f game.finales;
  prize UUID;
  ready BOOLEAN;
  winner UUID;
BEGIN
  SELECT * INTO f FROM game.finales
  WHERE season_id = p_season AND state <> 'finished' FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT d.id INTO prize FROM game.card_defs d JOIN game.supply s ON s.card_def_id = d.id
  WHERE d.season_id = p_season AND d.number = 100
    AND s.cap + s.topups - s.issued + s.burned > 0;

  IF f.state = 'scheduled' THEN
    IF p_now < f.starts_at - interval '5 minutes' THEN
      RETURN NULL;
    END IF;
    IF p_now < f.starts_at THEN
      ready := prize IS NOT NULL AND (
        SELECT count(*) FROM game.quiz_questions
        WHERE season_id = p_season AND ordinal <= p_questions) = p_questions;
      IF NOT ready THEN
        RETURN 'not_ready';
      END IF;
      UPDATE game.finales SET state = 'armed', question_count = p_questions,
        question_seconds = p_seconds, gap_seconds = p_gap WHERE id = f.id;
      RETURN 'armed';
    END IF;
    -- It reached its start without being armed: never run a quiz that is incomplete or
    -- already under way.
  ELSE
    IF p_now < f.starts_at + make_interval(secs => f.question_count * (f.question_seconds + f.gap_seconds)) THEN
      RETURN NULL;
    END IF;
    SELECT s.user_id INTO winner FROM game.finale_standings(f.id) s WHERE s.rank = 1;
    IF winner IS NOT NULL THEN
      PERFORM game.grant_key_card(winner, prize, 'finale', 'finale', f.id::text, NULL);
      INSERT INTO game.prize_claims (finale_id, user_id) VALUES (f.id, winner);
      UPDATE game.finales SET state = 'finished', finished_at = p_now, winner_user_id = winner
      WHERE id = f.id;
      UPDATE game.seasons SET status = 'post_win', winner_user_id = winner WHERE id = p_season;
      RETURN 'finished';
    END IF;
    -- Nobody eligible answered anything (an outage): run it again.
    DELETE FROM game.finale_answers WHERE finale_id = f.id;
  END IF;

  UPDATE game.finales SET state = 'scheduled', starts_at = game.next_finale_start(p_now),
    announced_at = NULL, delays = delays + 1,
    question_count = NULL, question_seconds = NULL, gap_seconds = NULL
  WHERE id = f.id;
  RETURN 'delayed';
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.finale_advance(UUID, INT, INT, INT, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS game.finale_standings(UUID);
DROP TRIGGER IF EXISTS card_instances_finale ON game.card_instances;
DROP FUNCTION IF EXISTS game.finale_check();
DROP FUNCTION IF EXISTS game.distinct_key_cards(UUID, UUID);
DROP TRIGGER IF EXISTS seasons_finale_guard ON game.seasons;
DROP FUNCTION IF EXISTS game.seasons_finale_guard();
DROP FUNCTION IF EXISTS game.next_finale_start(TIMESTAMPTZ);
DROP TABLE IF EXISTS game.prize_claims;
DROP TABLE IF EXISTS game.prize_exclusions;
DROP TABLE IF EXISTS game.finale_answers;
DROP TABLE IF EXISTS game.quiz_questions;
DROP FUNCTION IF EXISTS game.quiz_lock();
DROP TABLE IF EXISTS game.finales;

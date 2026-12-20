-- migrate:up
-- Phase 4: challenges, multi-step chains, encrypted bundles, sessions, completions.
-- Everything here is secret content: locations, graders and bundles never leave the
-- server except as the rules in server/src/rpc/challenges.ts allow.

-- Encrypted web bundles. The Game Master's browser encrypts the bundle (AES-256-GCM)
-- before upload; the bundle key is stored wrapped with the server's content key.
CREATE TABLE game.challenge_bundles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id   UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  ciphertext  BYTEA NOT NULL,
  nonce       TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  -- SHA-256 of the plaintext, hex, so the app can check what it decrypted.
  sha256      TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size        INT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX challenge_bundles_season ON game.challenge_bundles (season_id);

CREATE TABLE game.challenges (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id          UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  -- The Key card it awards (null for a bonus-loot-only challenge).
  card_def_id        UUID REFERENCES game.card_defs (id) ON DELETE RESTRICT,
  title              TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  intro              TEXT NOT NULL DEFAULT '' CHECK (length(intro) <= 1000),
  delivery           TEXT NOT NULL CHECK (delivery IN ('web', 'native')),
  bundle_id          UUID REFERENCES game.challenge_bundles (id) ON DELETE SET NULL,
  native_module      TEXT CHECK (native_module ~ '^[a-z][a-z0-9_]{0,39}$'),
  native_config      JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Where it starts. Never sent to clients.
  point              GEOGRAPHY (POINT, 4326) NOT NULL,
  radius_m           INT NOT NULL DEFAULT 40 CHECK (radius_m BETWEEN 5 AND 500),
  daylight_only      BOOLEAN NOT NULL DEFAULT false,
  group_min          INT NOT NULL DEFAULT 1 CHECK (group_min BETWEEN 1 AND 10),
  group_max          INT NOT NULL DEFAULT 1 CHECK (group_max BETWEEN 1 AND 10),
  time_limit_minutes INT NOT NULL DEFAULT 30 CHECK (time_limit_minutes BETWEEN 1 AND 240),
  max_attempts       INT NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 50),
  retry_minutes      INT NOT NULL DEFAULT 10 CHECK (retry_minutes BETWEEN 0 AND 1440),
  -- How a submission is graded. Answers are stored only as salted hashes.
  grader             JSONB NOT NULL,
  loot_table_id      UUID REFERENCES game.loot_tables (id) ON DELETE SET NULL,
  xp                 INT NOT NULL DEFAULT 0 CHECK (xp >= 0),
  currency_min       INT NOT NULL DEFAULT 0 CHECK (currency_min >= 0),
  currency_max       INT NOT NULL DEFAULT 0,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'live', 'paused')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (group_max >= group_min),
  CHECK (currency_max >= currency_min),
  CHECK ((delivery = 'native') = (native_module IS NOT NULL))
);
-- One challenge per Key card.
CREATE UNIQUE INDEX challenges_card ON game.challenges (card_def_id) WHERE card_def_id IS NOT NULL;
CREATE INDEX challenges_point ON game.challenges USING GIST (point);

-- Ordered check-in points of a multi-location chain.
CREATE TABLE game.challenge_steps (
  challenge_id UUID NOT NULL REFERENCES game.challenges (id) ON DELETE CASCADE,
  ordinal      INT NOT NULL CHECK (ordinal BETWEEN 1 AND 20),
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  point        GEOGRAPHY (POINT, 4326) NOT NULL,
  radius_m     INT NOT NULL DEFAULT 40 CHECK (radius_m BETWEEN 5 AND 500),
  PRIMARY KEY (challenge_id, ordinal)
);

CREATE TABLE game.challenge_sessions (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  challenge_id UUID NOT NULL REFERENCES game.challenges (id) ON DELETE CASCADE,
  season_id    UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  user_id      UUID NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'passed', 'failed', 'expired', 'abandoned')),
  attempts     INT NOT NULL DEFAULT 0,
  steps_done   INT NOT NULL DEFAULT 0,
  -- Per-session values the grader compares against (e.g. a generated sequence).
  -- Never sent to clients.
  secret       JSONB NOT NULL DEFAULT '{}'::jsonb,
  result       JSONB,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  ended_at     TIMESTAMPTZ,
  FOREIGN KEY (user_id, season_id) REFERENCES game.players (user_id, season_id)
);
CREATE UNIQUE INDEX challenge_sessions_one_active ON game.challenge_sessions (user_id)
  WHERE status = 'active';
CREATE INDEX challenge_sessions_user ON game.challenge_sessions (user_id, challenge_id, started_at DESC);

CREATE TABLE game.completions (
  user_id          UUID NOT NULL,
  challenge_id     UUID NOT NULL REFERENCES game.challenges (id) ON DELETE CASCADE,
  season_id        UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  session_id       UUID NOT NULL REFERENCES game.challenge_sessions (id),
  party_id         UUID,
  received_card    BOOLEAN NOT NULL,
  card_instance_id UUID,
  completed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, challenge_id)
);

-- Passes a session in one transaction: records the completion (once per player per
-- challenge), grants the Key card (skipped if it sold out meanwhile), bonus loot, XP
-- and currency.
-- p_result: { xp, level, deckSlots, currency, loot: [{cardId, qty}] }
CREATE FUNCTION game.complete_challenge(p_session UUID, p_result JSONB) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  s game.challenge_sessions;
  c game.challenges;
  l JSONB;
  key_granted UUID;
  owned INT;
  final JSONB;
BEGIN
  SELECT * INTO s FROM game.challenge_sessions WHERE id = p_session FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:session_not_found';
  END IF;
  IF s.status <> 'active' THEN
    RAISE EXCEPTION 'GI:session_closed';
  END IF;
  SELECT * INTO c FROM game.challenges WHERE id = s.challenge_id;
  PERFORM game.lock_player(s.user_id, s.season_id);

  IF EXISTS (SELECT 1 FROM game.completions WHERE user_id = s.user_id AND challenge_id = c.id) THEN
    RAISE EXCEPTION 'GI:already_completed';
  END IF;

  IF c.card_def_id IS NOT NULL THEN
    BEGIN
      SELECT g.instance_id, g.distinct_owned INTO key_granted, owned
      FROM game.grant_key_card(s.user_id, c.card_def_id, 'challenge', 'challenge', s.id::text, NULL) g;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'GI:sold_out' THEN
        RAISE;
      END IF;
      key_granted := NULL;
    END;
  END IF;

  FOR l IN SELECT * FROM jsonb_array_elements(COALESCE(p_result -> 'loot', '[]'::jsonb)) LOOP
    PERFORM game.grant_stack(s.user_id, (l ->> 'cardId')::uuid, (l ->> 'qty')::int,
                             'challenge', 'challenge', s.id::text, NULL);
  END LOOP;

  UPDATE game.players
  SET xp = xp + COALESCE((p_result ->> 'xp')::bigint, 0),
      level = GREATEST(level, COALESCE((p_result ->> 'level')::int, level)),
      deck_slots = GREATEST(deck_slots, COALESCE((p_result ->> 'deckSlots')::int, deck_slots)),
      currency = currency + COALESCE((p_result ->> 'currency')::bigint, 0)
  WHERE user_id = s.user_id AND season_id = s.season_id;

  INSERT INTO game.completions (user_id, challenge_id, season_id, session_id, received_card,
                                card_instance_id)
  VALUES (s.user_id, c.id, s.season_id, s.id, key_granted IS NOT NULL, key_granted);

  final := p_result || jsonb_build_object(
    'cardId', c.card_def_id, 'keyGranted', key_granted, 'distinctOwned', owned);
  UPDATE game.challenge_sessions
  SET status = 'passed', result = final, ended_at = now()
  WHERE id = s.id;
  RETURN final;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.complete_challenge(UUID, JSONB);
DROP TABLE IF EXISTS game.completions;
DROP TABLE IF EXISTS game.challenge_sessions;
DROP TABLE IF EXISTS game.challenge_steps;
DROP TABLE IF EXISTS game.challenges;
DROP TABLE IF EXISTS game.challenge_bundles;

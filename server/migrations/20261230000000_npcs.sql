-- migrate:up
-- Phase 6c: AI characters pinned to places. The persona and hints are secret: they go to
-- the NPC service for that one character and to Game Masters, never to a player.

CREATE TABLE game.npcs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id        UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  greeting         TEXT NOT NULL DEFAULT '' CHECK (length(greeting) <= 300),
  point            GEOGRAPHY (POINT, 4326) NOT NULL,
  radius_m         INT NOT NULL DEFAULT 40 CHECK (radius_m BETWEEN 10 AND 200),
  persona          TEXT NOT NULL CHECK (length(persona) BETWEEN 1 AND 4000),
  -- What this character knows: a list of hints, and nothing else.
  hints            JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(hints) = 'array'),
  daily_turn_limit INT NOT NULL DEFAULT 10 CHECK (daily_turn_limit BETWEEN 1 AND 100),
  -- One of the NPC service's configured models, or null for its default.
  model            TEXT CHECK (length(model) BETWEEN 1 AND 80),
  -- A Common the character may give each player once, and when it should.
  gift_card_id     UUID REFERENCES game.card_defs (id) ON DELETE RESTRICT,
  gift_qty         INT NOT NULL DEFAULT 1 CHECK (gift_qty BETWEEN 1 AND 20),
  gift_when        TEXT NOT NULL DEFAULT '' CHECK (length(gift_when) <= 500),
  active           BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (gift_card_id IS NULL OR gift_when <> '')
);
CREATE INDEX npcs_point ON game.npcs USING GIST (point);
CREATE INDEX npcs_season ON game.npcs (season_id);

-- Every exchange, for Game Master review, turn limits and the token ceiling.
CREATE TABLE game.npc_turns (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  npc_id        UUID NOT NULL REFERENCES game.npcs (id) ON DELETE CASCADE,
  season_id     UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  -- Null: a Game Master testing the character.
  user_id       UUID REFERENCES public.users (id) ON DELETE CASCADE,
  said          TEXT NOT NULL,
  reply         TEXT,
  -- deflected: the reply named something off the sheet. refused: the model declined.
  outcome       TEXT NOT NULL DEFAULT 'pending'
                CHECK (outcome IN ('pending', 'ok', 'deflected', 'refused', 'failed')),
  gifted        BOOLEAN NOT NULL DEFAULT false,
  input_tokens  INT NOT NULL DEFAULT 0,
  output_tokens INT NOT NULL DEFAULT 0,
  ts            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX npc_turns_player ON game.npc_turns (user_id, npc_id, ts DESC);
CREATE INDEX npc_turns_season ON game.npc_turns (season_id, ts DESC);
CREATE UNIQUE INDEX npc_turns_one_gift ON game.npc_turns (npc_id, user_id) WHERE gifted;

CREATE FUNCTION game.day_start() RETURNS TIMESTAMPTZ LANGUAGE sql STABLE AS $$
  SELECT date_trunc('day', now() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago';
$$;

-- Turns that count against today's limit. A failed turn is given back, and one still
-- pending after a minute was lost (the server stopped mid-reply).
CREATE FUNCTION game.npc_turns_used(p_user UUID, p_npc UUID) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT count(*)::int FROM game.npc_turns
  WHERE user_id = p_user AND npc_id = p_npc AND ts >= game.day_start()
    AND outcome <> 'failed' AND (outcome <> 'pending' OR ts > now() - interval '1 minute');
$$;

-- Takes a turn before the model is called, so parallel requests can't slip past the
-- player's limit or the season's daily token ceiling. A turn with no result yet counts as
-- p_estimate tokens.
CREATE FUNCTION game.npc_reserve_turn(
  p_user UUID, p_npc UUID, p_said TEXT, p_ceiling BIGINT, p_estimate INT
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  n game.npcs;
  spent BIGINT;
  new_id UUID;
BEGIN
  SELECT * INTO n FROM game.npcs WHERE id = p_npc AND (active OR p_user IS NULL);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:npc_not_found';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('npc:' || n.season_id::text, 0));
  IF p_user IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM game.npc_turns WHERE user_id = p_user AND outcome = 'pending'
               AND ts > now() - interval '1 minute') THEN
      RAISE EXCEPTION 'GI:npc_busy';
    END IF;
    IF game.npc_turns_used(p_user, p_npc) >= n.daily_turn_limit THEN
      RAISE EXCEPTION 'GI:npc_turns_used';
    END IF;
  END IF;
  SELECT COALESCE(sum(CASE WHEN outcome = 'pending' THEN p_estimate
                           ELSE input_tokens + output_tokens END), 0) INTO spent
  FROM game.npc_turns WHERE season_id = n.season_id AND ts >= game.day_start();
  IF spent + p_estimate > p_ceiling THEN
    RAISE EXCEPTION 'GI:npc_ceiling';
  END IF;
  INSERT INTO game.npc_turns (npc_id, season_id, user_id, said)
  VALUES (p_npc, n.season_id, p_user, p_said) RETURNING id INTO new_id;
  RETURN new_id;
END $$;

-- Records the result and hands over the gift, if the character gave one and this player
-- has not had it. Returns whether a gift was granted.
CREATE FUNCTION game.npc_finish_turn(
  p_turn UUID, p_outcome TEXT, p_reply TEXT, p_in INT, p_out INT, p_gift BOOLEAN
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE
  t game.npc_turns;
  n game.npcs;
  give BOOLEAN;
BEGIN
  SELECT * INTO t FROM game.npc_turns WHERE id = p_turn FOR UPDATE;
  IF NOT FOUND OR t.outcome <> 'pending' THEN
    RAISE EXCEPTION 'GI:npc_turn_closed';
  END IF;
  SELECT * INTO n FROM game.npcs WHERE id = t.npc_id;
  IF t.user_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(t.npc_id::text || t.user_id::text, 0));
  END IF;
  give := p_gift AND p_outcome = 'ok' AND t.user_id IS NOT NULL AND n.gift_card_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM game.npc_turns
                    WHERE npc_id = t.npc_id AND user_id = t.user_id AND gifted);
  UPDATE game.npc_turns SET outcome = p_outcome, reply = p_reply, input_tokens = p_in,
    output_tokens = p_out, gifted = give WHERE id = p_turn;
  IF give THEN
    PERFORM game.grant_stack(t.user_id, n.gift_card_id, n.gift_qty, 'npc', 'npc', p_turn::text, NULL);
  END IF;
  RETURN give;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.npc_finish_turn(UUID, TEXT, TEXT, INT, INT, BOOLEAN);
DROP FUNCTION IF EXISTS game.npc_reserve_turn(UUID, UUID, TEXT, BIGINT, INT);
DROP FUNCTION IF EXISTS game.npc_turns_used(UUID, UUID);
DROP TABLE IF EXISTS game.npc_turns;
DROP TABLE IF EXISTS game.npcs;
DROP FUNCTION IF EXISTS game.day_start();

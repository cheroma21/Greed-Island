-- migrate:up
-- Phase 5b: parties (formed in person) and group challenges.

CREATE TABLE game.parties (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  -- The player who formed it. Receives Key card rewards for the party.
  leader_id  UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A player is in at most one party (the primary key).
CREATE TABLE game.party_members (
  user_id   UUID PRIMARY KEY,
  party_id  UUID NOT NULL REFERENCES game.parties (id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX party_members_party ON game.party_members (party_id);

-- Invitations, issued only to someone proven next to the leader.
CREATE TABLE game.party_invites (
  party_id   UUID NOT NULL REFERENCES game.parties (id) ON DELETE CASCADE,
  user_id    UUID NOT NULL,
  invited_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (party_id, user_id)
);
CREATE INDEX party_invites_user ON game.party_invites (user_id);

-- Starts a party with p_user as leader and only member.
CREATE FUNCTION game.party_create(p_user UUID, p_season UUID) RETURNS UUID
LANGUAGE plpgsql AS $$
DECLARE
  pid UUID;
BEGIN
  -- A party from an earlier season doesn't count.
  DELETE FROM game.party_members m USING game.parties p
  WHERE m.party_id = p.id AND m.user_id = p_user AND p.season_id <> p_season;
  IF EXISTS (SELECT 1 FROM game.party_members WHERE user_id = p_user) THEN
    RAISE EXCEPTION 'GI:in_party';
  END IF;
  INSERT INTO game.parties (season_id, leader_id) VALUES (p_season, p_user) RETURNING id INTO pid;
  INSERT INTO game.party_members (user_id, party_id) VALUES (p_user, pid);
  RETURN pid;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'GI:in_party';
END $$;

-- Accepts an invitation. The party row is locked so two joins can't overfill it.
CREATE FUNCTION game.party_join(p_party UUID, p_user UUID, p_max INT) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  season UUID;
BEGIN
  SELECT season_id INTO season FROM game.parties WHERE id = p_party FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:party_not_found';
  END IF;
  DELETE FROM game.party_members m USING game.parties p
  WHERE m.party_id = p.id AND m.user_id = p_user AND p.season_id <> season;
  IF NOT EXISTS (SELECT 1 FROM game.party_invites
                 WHERE party_id = p_party AND user_id = p_user AND expires_at > now()) THEN
    RAISE EXCEPTION 'GI:no_invite';
  END IF;
  IF EXISTS (SELECT 1 FROM game.party_members WHERE user_id = p_user) THEN
    RAISE EXCEPTION 'GI:in_party';
  END IF;
  IF (SELECT count(*) FROM game.party_members WHERE party_id = p_party) >= p_max THEN
    RAISE EXCEPTION 'GI:party_full';
  END IF;
  INSERT INTO game.party_members (user_id, party_id) VALUES (p_user, p_party);
  DELETE FROM game.party_invites WHERE user_id = p_user;
END $$;

-- Leaves the current party. The leader leaving disbands it.
-- Returns 'left', 'disbanded' or 'none'.
CREATE FUNCTION game.party_leave(p_user UUID) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  pid UUID;
  leader UUID;
BEGIN
  SELECT m.party_id, p.leader_id INTO pid, leader
  FROM game.party_members m JOIN game.parties p ON p.id = m.party_id
  WHERE m.user_id = p_user
  FOR UPDATE OF p;
  IF NOT FOUND THEN
    RETURN 'none';
  END IF;
  IF leader = p_user THEN
    DELETE FROM game.parties WHERE id = pid;
    RETURN 'disbanded';
  END IF;
  DELETE FROM game.party_members WHERE user_id = p_user;
  RETURN 'left';
END $$;

-- Group challenges: who took part, and who has already been rewarded for helping.
ALTER TABLE game.challenge_sessions
  ADD COLUMN party_id UUID,
  ADD COLUMN participants UUID[] NOT NULL DEFAULT '{}';

-- A party member who helps the leader pass a challenge gets bonus loot and XP once per
-- challenge. Their own completion (and Key card) still needs them to lead it.
CREATE TABLE game.challenge_assists (
  user_id      UUID NOT NULL,
  challenge_id UUID NOT NULL REFERENCES game.challenges (id) ON DELETE CASCADE,
  season_id    UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  session_id   UUID NOT NULL REFERENCES game.challenge_sessions (id),
  assisted_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, challenge_id)
);

-- Passes a session in one transaction, as before, plus rewards for helpers.
-- p_result: { xp, level, deckSlots, currency, loot: [{cardId, qty}],
--             assists: [{ userId, xp, level, deckSlots, currency, loot }] }
-- Players are locked in user-id order so concurrent completions can't deadlock.
CREATE OR REPLACE FUNCTION game.complete_challenge(p_session UUID, p_result JSONB) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  s game.challenge_sessions;
  c game.challenges;
  l JSONB;
  a JSONB;
  u UUID;
  helper UUID;
  key_granted UUID;
  owned INT;
  rewarded JSONB := '[]'::jsonb;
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

  FOR u IN
    SELECT DISTINCT x FROM unnest(
      ARRAY[s.user_id] || ARRAY(
        SELECT (e ->> 'userId')::uuid
        FROM jsonb_array_elements(COALESCE(p_result -> 'assists', '[]'::jsonb)) e)
    ) AS x ORDER BY x
  LOOP
    PERFORM game.lock_player(u, s.season_id);
  END LOOP;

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

  INSERT INTO game.completions (user_id, challenge_id, season_id, session_id, party_id,
                                received_card, card_instance_id)
  VALUES (s.user_id, c.id, s.season_id, s.id, s.party_id, key_granted IS NOT NULL, key_granted);

  -- Helpers: only participants of this session, only the first time per challenge.
  FOR a IN SELECT * FROM jsonb_array_elements(COALESCE(p_result -> 'assists', '[]'::jsonb)) LOOP
    helper := (a ->> 'userId')::uuid;
    CONTINUE WHEN helper = s.user_id OR NOT (helper = ANY (s.participants));
    INSERT INTO game.challenge_assists (user_id, challenge_id, season_id, session_id)
    VALUES (helper, c.id, s.season_id, s.id)
    ON CONFLICT DO NOTHING;
    CONTINUE WHEN NOT FOUND;
    FOR l IN SELECT * FROM jsonb_array_elements(COALESCE(a -> 'loot', '[]'::jsonb)) LOOP
      PERFORM game.grant_stack(helper, (l ->> 'cardId')::uuid, (l ->> 'qty')::int,
                               'challenge', 'challenge', s.id::text, NULL);
    END LOOP;
    UPDATE game.players
    SET xp = xp + COALESCE((a ->> 'xp')::bigint, 0),
        level = GREATEST(level, COALESCE((a ->> 'level')::int, level)),
        deck_slots = GREATEST(deck_slots, COALESCE((a ->> 'deckSlots')::int, deck_slots)),
        currency = currency + COALESCE((a ->> 'currency')::bigint, 0)
    WHERE user_id = helper AND season_id = s.season_id;
    rewarded := rewarded || jsonb_build_array(helper::text);
  END LOOP;

  final := (p_result - 'assists') || jsonb_build_object(
    'cardId', c.card_def_id, 'keyGranted', key_granted, 'distinctOwned', owned,
    'assistsRewarded', rewarded);
  UPDATE game.challenge_sessions
  SET status = 'passed', result = final, ended_at = now()
  WHERE id = s.id;
  RETURN final;
END $$;

-- migrate:down
-- Restore the Phase 4 version of complete_challenge.
CREATE OR REPLACE FUNCTION game.complete_challenge(p_session UUID, p_result JSONB) RETURNS JSONB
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

DROP TABLE IF EXISTS game.challenge_assists;
ALTER TABLE game.challenge_sessions DROP COLUMN IF EXISTS participants, DROP COLUMN IF EXISTS party_id;
DROP FUNCTION IF EXISTS game.party_leave(UUID);
DROP FUNCTION IF EXISTS game.party_join(UUID, UUID, INT);
DROP FUNCTION IF EXISTS game.party_create(UUID, UUID);
DROP TABLE IF EXISTS game.party_invites;
DROP TABLE IF EXISTS game.party_members;
DROP TABLE IF EXISTS game.parties;

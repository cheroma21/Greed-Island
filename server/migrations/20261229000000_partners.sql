-- migrate:up
-- Phase 6b: partner sites (nonprofits and retailers) with rotating staff codes and a cap
-- on how many players they host per time slot.

-- Not per season: a partner stays a partner. Its challenges carry the season.
CREATE TABLE game.partners (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  kind           TEXT NOT NULL CHECK (kind IN ('nonprofit', 'retail')),
  point          GEOGRAPHY (POINT, 4326) NOT NULL,
  radius_m       INT NOT NULL DEFAULT 60 CHECK (radius_m BETWEEN 10 AND 500),
  -- Code secret, wrapped with the server's content key. It never leaves the server: the
  -- portal only ever receives the current code.
  wrapped_secret TEXT NOT NULL,
  slot_minutes   INT NOT NULL DEFAULT 60 CHECK (slot_minutes BETWEEN 5 AND 1440),
  -- Most challenge sessions per slot, or null for no limit.
  slot_capacity  INT CHECK (slot_capacity BETWEEN 1 AND 1000),
  active         BOOLEAN NOT NULL DEFAULT true,
  -- The staff login for the portal. An email account only, never a player.
  user_id        UUID UNIQUE REFERENCES public.users (id) ON DELETE SET NULL,
  login_email    TEXT UNIQUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX partners_point ON game.partners USING GIST (point);

-- A partner-hosted challenge needs the current staff code to pass.
ALTER TABLE game.challenges
  ADD COLUMN partner_id UUID REFERENCES game.partners (id) ON DELETE RESTRICT;
CREATE INDEX challenges_partner ON game.challenges (partner_id) WHERE partner_id IS NOT NULL;

CREATE FUNCTION game.partner_slot_start(p game.partners) RETURNS TIMESTAMPTZ
LANGUAGE sql STABLE AS $$
  SELECT to_timestamp(floor(extract(epoch FROM now()) / (p.slot_minutes * 60))
                      * (p.slot_minutes * 60));
$$;

-- Places taken in the current slot: running and passed sessions started in it. A failed,
-- abandoned or timed-out try gives its place back.
CREATE FUNCTION game.partner_slot_used(p game.partners) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT count(*)::int FROM game.challenge_sessions s
  JOIN game.challenges c ON c.id = s.challenge_id
  WHERE c.partner_id = p.id AND s.started_at >= game.partner_slot_start(p)
    AND (s.status = 'passed' OR (s.status = 'active' AND s.expires_at > now()));
$$;

-- Opens a session. The partner row is locked while its places are counted, so two
-- players can't both take the last one.
CREATE FUNCTION game.open_challenge_session(
  p_challenge UUID, p_season UUID, p_user UUID, p_secret JSONB, p_minutes INT, p_party UUID,
  p_participants UUID[]
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  p game.partners;
  new_id UUID;
BEGIN
  SELECT x.* INTO p FROM game.partners x JOIN game.challenges c ON c.partner_id = x.id
  WHERE c.id = p_challenge FOR UPDATE OF x;
  IF FOUND THEN
    IF NOT p.active THEN
      RAISE EXCEPTION 'GI:partner_paused';
    END IF;
    IF p.slot_capacity IS NOT NULL AND game.partner_slot_used(p) >= p.slot_capacity THEN
      RAISE EXCEPTION 'GI:partner_full';
    END IF;
  END IF;
  INSERT INTO game.challenge_sessions
    (challenge_id, season_id, user_id, secret, expires_at, party_id, participants)
  VALUES (p_challenge, p_season, p_user, p_secret, now() + make_interval(mins => p_minutes),
          p_party, p_participants)
  RETURNING id INTO new_id;
  RETURN new_id;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.open_challenge_session(UUID, UUID, UUID, JSONB, INT, UUID, UUID[]);
DROP FUNCTION IF EXISTS game.partner_slot_used(game.partners);
DROP FUNCTION IF EXISTS game.partner_slot_start(game.partners);
-- Without the staff code these would be easier to pass: pause them instead.
UPDATE game.challenges SET status = 'paused' WHERE partner_id IS NOT NULL AND status = 'live';
ALTER TABLE game.challenges DROP COLUMN IF EXISTS partner_id;
DROP TABLE IF EXISTS game.partners;

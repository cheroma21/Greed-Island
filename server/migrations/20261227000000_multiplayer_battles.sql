-- migrate:up
-- Phase 5d: battles with more than one person. Party battles against monsters, PvP
-- duels (challenge, freeze, accept, fight, the loser hands over one used item), and the
-- remote party card that lets up to two friends join a leader's battle from afar.

-- Who is in which battle. battles.user_id stays the leader (PvP: the challenger).
CREATE TABLE game.battle_participants (
  battle_id    UUID NOT NULL REFERENCES game.battles (id) ON DELETE CASCADE,
  user_id      UUID NOT NULL,
  season_id    UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  combatant_id TEXT NOT NULL,
  -- Joined with the remote party card rather than in person.
  remote       BOOLEAN NOT NULL DEFAULT false,
  active       BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (battle_id, user_id),
  FOREIGN KEY (user_id, season_id) REFERENCES game.players (user_id, season_id)
);
-- One open battle per person, whoever started it.
CREATE UNIQUE INDEX battle_participants_one_active ON game.battle_participants (user_id)
  WHERE active;

INSERT INTO game.battle_participants (battle_id, user_id, season_id, combatant_id)
SELECT id, user_id, season_id, 'p:' || user_id::text FROM game.battles WHERE status = 'active';

ALTER TABLE game.battles DROP CONSTRAINT battles_source_check;
ALTER TABLE game.battles ADD CONSTRAINT battles_source_check
  CHECK (source IN ('roamer', 'lair', 'pvp'));
ALTER TABLE game.battles DROP CONSTRAINT battles_status_check;
ALTER TABLE game.battles ADD CONSTRAINT battles_status_check
  CHECK (status IN ('active', 'victory', 'defeat', 'fled', 'expired', 'draw'));
-- With more than one person, the awaited player must act by this time (or Defends).
ALTER TABLE game.battles ADD COLUMN turn_deadline TIMESTAMPTZ;
-- What happened in the last turn, so everyone polling can replay it.
ALTER TABLE game.battles ADD COLUMN last_events JSONB NOT NULL DEFAULT '[]'::jsonb;
-- The leader spent a remote party card on this battle.
ALTER TABLE game.battles ADD COLUMN remote_card BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX battles_remote_card ON game.battles (user_id, created_at) WHERE remote_card;

-- PvP challenges. Issuing one freezes both Decks until it is answered or lapses.
CREATE TABLE game.pvp_challenges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id     UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  challenger    UUID NOT NULL,
  challenged    UUID NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  battle_id     UUID REFERENCES game.battles (id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  closed_at     TIMESTAMPTZ,
  CHECK (challenger <> challenged)
);
CREATE INDEX pvp_challenges_challenger ON game.pvp_challenges (challenger, created_at DESC);
CREATE INDEX pvp_challenges_challenged ON game.pvp_challenges (challenged, created_at DESC);
CREATE INDEX pvp_challenges_pending ON game.pvp_challenges (expires_at) WHERE status = 'pending';

-- A friend's consent to be pulled into a leader's next battle with a remote party card.
CREATE TABLE game.remote_ready (
  user_id    UUID PRIMARY KEY,
  leader_id  UUID NOT NULL,
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (user_id <> leader_id)
);
CREATE INDEX remote_ready_leader ON game.remote_ready (leader_id);

-- Lapses unanswered PvP challenges (for one player, or all with NULL) and unfreezes the
-- two Decks. Returns how many lapsed.
CREATE FUNCTION game.expire_pvp_challenges(p_user UUID) RETURNS INT
LANGUAGE plpgsql AS $$
DECLARE
  c RECORD;
  n INT := 0;
BEGIN
  FOR c IN
    SELECT id, season_id, challenger, challenged FROM game.pvp_challenges
    WHERE status = 'pending' AND expires_at <= now()
      AND (p_user IS NULL OR challenger = p_user OR challenged = p_user)
    ORDER BY id
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE game.pvp_challenges SET status = 'expired', closed_at = now() WHERE id = c.id;
    UPDATE game.players SET deck_frozen = false
    WHERE season_id = c.season_id AND user_id IN (c.challenger, c.challenged);
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Issues a challenge: both players locked (in id order), neither busy, the pair not in
-- its cooldown. Both Decks freeze now, so nobody can swap cards after seeing the other's
-- tier counts.
CREATE FUNCTION game.pvp_challenge(
  p_from UUID, p_to UUID, p_season UUID, p_minutes INT, p_cooldown_minutes INT
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  u UUID;
  p game.players;
  cid UUID;
BEGIN
  PERFORM game.ensure_player(p_from, p_season);
  PERFORM game.ensure_player(p_to, p_season);
  PERFORM game.expire_pvp_challenges(p_from);
  PERFORM game.expire_pvp_challenges(p_to);
  FOR u IN SELECT x FROM unnest(ARRAY[p_from, p_to]) x ORDER BY x LOOP
    p := game.lock_player(u, p_season);
    IF p.deck_frozen OR EXISTS (SELECT 1 FROM game.battle_participants
                                WHERE user_id = u AND active) THEN
      RAISE EXCEPTION '%', CASE WHEN u = p_from THEN 'GI:deck_frozen' ELSE 'GI:pvp_busy' END;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM game.pvp_challenges
             WHERE status = 'pending' AND (challenger IN (p_from, p_to) OR challenged IN (p_from, p_to))) THEN
    RAISE EXCEPTION 'GI:pvp_busy';
  END IF;
  IF EXISTS (SELECT 1 FROM game.pvp_challenges
             WHERE status IN ('accepted', 'declined')
               AND ((challenger = p_from AND challenged = p_to) OR (challenger = p_to AND challenged = p_from))
               AND created_at > now() - make_interval(mins => p_cooldown_minutes)) THEN
    RAISE EXCEPTION 'GI:pvp_cooldown';
  END IF;
  UPDATE game.players SET deck_frozen = true
  WHERE season_id = p_season AND user_id IN (p_from, p_to);
  INSERT INTO game.pvp_challenges (season_id, challenger, challenged, expires_at)
  VALUES (p_season, p_from, p_to, now() + make_interval(mins => p_minutes))
  RETURNING id INTO cid;
  RETURN cid;
END $$;

-- Declines (the challenged player) or cancels (the challenger) a pending challenge and
-- unfreezes both Decks.
CREATE FUNCTION game.pvp_close(p_challenge UUID, p_user UUID) RETURNS TEXT
LANGUAGE plpgsql AS $$
DECLARE
  c game.pvp_challenges;
  new_status TEXT;
BEGIN
  SELECT * INTO c FROM game.pvp_challenges WHERE id = p_challenge FOR UPDATE;
  IF NOT FOUND OR p_user NOT IN (c.challenger, c.challenged) THEN
    RAISE EXCEPTION 'GI:pvp_not_found';
  END IF;
  IF c.status <> 'pending' OR c.expires_at <= now() THEN
    RAISE EXCEPTION 'GI:pvp_closed';
  END IF;
  new_status := CASE WHEN p_user = c.challenged THEN 'declined' ELSE 'cancelled' END;
  UPDATE game.pvp_challenges SET status = new_status, closed_at = now() WHERE id = c.id;
  UPDATE game.players SET deck_frozen = false
  WHERE season_id = c.season_id AND user_id IN (c.challenger, c.challenged);
  RETURN new_status;
END $$;

-- Opens a battle for everyone in it and freezes their Decks, in one step.
-- p_members: [{ userId, combatantId, deck (fingerprint), remote }]; the leader first.
-- Each fingerprint is compared under the player locks (taken in id order), so a card
-- moved in between can't end up in the fight. With p_challenge, this accepts that PvP
-- challenge: its two players' Decks are already frozen by it. With p_remote_card, the
-- leader spends a remote party card (at most p_remote_per_day in 24 hours) and every
-- remote member must have offered to join this leader.
CREATE FUNCTION game.start_battle_multi(
  p_leader UUID, p_season UUID, p_kind TEXT, p_source TEXT, p_source_ref TEXT, p_seed TEXT,
  p_state JSONB, p_members JSONB, p_expires TIMESTAMPTZ, p_deadline TIMESTAMPTZ,
  p_challenge UUID, p_remote_card BOOLEAN, p_remote_per_day INT
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  m JSONB;
  u UUID;
  p game.players;
  c game.pvp_challenges;
  card UUID;
  new_id UUID;
  ids UUID[];
BEGIN
  SELECT array_agg((x ->> 'userId')::uuid) INTO ids FROM jsonb_array_elements(p_members) x;
  IF ids IS NULL OR NOT (p_leader = ANY (ids)) THEN
    RAISE EXCEPTION 'GI:bad_members';
  END IF;
  IF p_challenge IS NOT NULL THEN
    SELECT * INTO c FROM game.pvp_challenges WHERE id = p_challenge FOR UPDATE;
    IF NOT FOUND OR c.status <> 'pending' OR c.expires_at <= now() THEN
      RAISE EXCEPTION 'GI:pvp_closed';
    END IF;
    IF cardinality(ids) <> 2 OR NOT (c.challenger = ANY (ids)) OR NOT (c.challenged = ANY (ids))
       OR p_leader <> c.challenger THEN
      RAISE EXCEPTION 'GI:bad_members';
    END IF;
  END IF;

  FOR u IN SELECT DISTINCT x FROM unnest(ids) x ORDER BY x LOOP
    PERFORM game.ensure_player(u, p_season);
    p := game.lock_player(u, p_season);
    IF EXISTS (SELECT 1 FROM game.battle_participants WHERE user_id = u AND active) THEN
      RAISE EXCEPTION 'GI:battle_active';
    END IF;
    IF p.deck_frozen AND p_challenge IS NULL THEN
      RAISE EXCEPTION 'GI:deck_frozen';
    END IF;
  END LOOP;

  FOR m IN SELECT * FROM jsonb_array_elements(p_members) LOOP
    u := (m ->> 'userId')::uuid;
    IF game.deck_fingerprint(u, p_season) <> (m -> 'deck') THEN
      RAISE EXCEPTION 'GI:deck_changed';
    END IF;
    IF COALESCE((m ->> 'remote')::boolean, false) THEN
      IF NOT p_remote_card THEN
        RAISE EXCEPTION 'GI:bad_members';
      END IF;
      DELETE FROM game.remote_ready
      WHERE user_id = u AND leader_id = p_leader AND season_id = p_season AND expires_at > now();
      IF NOT FOUND THEN
        RAISE EXCEPTION 'GI:remote_not_ready';
      END IF;
    END IF;
  END LOOP;

  INSERT INTO game.battles (season_id, kind, user_id, source, source_ref, seed, state,
                            expires_at, turn_deadline, remote_card)
  VALUES (p_season, p_kind, p_leader, p_source, p_source_ref, p_seed, p_state,
          p_expires, p_deadline, COALESCE(p_remote_card, false))
  RETURNING id INTO new_id;

  IF p_remote_card THEN
    IF (SELECT count(*) FROM game.battles
        WHERE user_id = p_leader AND remote_card AND id <> new_id
          AND created_at > now() - interval '24 hours') >= p_remote_per_day THEN
      RAISE EXCEPTION 'GI:remote_limit';
    END IF;
    SELECT s.card_def_id INTO card FROM game.stacks s
    JOIN game.card_defs d ON d.id = s.card_def_id
    WHERE s.user_id = p_leader AND s.season_id = p_season AND s.zone = 'deck'
      AND d.kind = 'remote_party'
    ORDER BY s.card_def_id LIMIT 1;
    IF card IS NULL THEN
      RAISE EXCEPTION 'GI:no_remote_card';
    END IF;
    PERFORM game.consume_stack(p_leader, p_season, card, 1, 'battle', new_id::text);
  END IF;

  UPDATE game.players SET deck_frozen = true WHERE season_id = p_season AND user_id = ANY (ids);
  INSERT INTO game.battle_participants (battle_id, user_id, season_id, combatant_id, remote)
  SELECT new_id, (x ->> 'userId')::uuid, p_season, x ->> 'combatantId',
         COALESCE((x ->> 'remote')::boolean, false)
  FROM jsonb_array_elements(p_members) x;

  IF p_challenge IS NOT NULL THEN
    UPDATE game.pvp_challenges SET status = 'accepted', battle_id = new_id, closed_at = now()
    WHERE id = p_challenge;
  END IF;
  RETURN new_id;
END $$;

-- The solo start, as before, now through start_battle_multi.
CREATE OR REPLACE FUNCTION game.start_battle(
  p_user UUID, p_season UUID, p_source TEXT, p_source_ref TEXT, p_seed TEXT,
  p_state JSONB, p_deck JSONB, p_expires TIMESTAMPTZ
) RETURNS UUID LANGUAGE plpgsql AS $$
BEGIN
  RETURN game.start_battle_multi(
    p_user, p_season, 'pve', p_source, p_source_ref, p_seed, p_state,
    jsonb_build_array(jsonb_build_object('userId', p_user, 'combatantId', 'p:' || p_user::text,
                                         'deck', p_deck, 'remote', false)),
    p_expires, NULL, NULL, false, 0);
END $$;

-- Saves a turn with the events it produced and the next turn's deadline. Optimistic:
-- fails if someone else saved first.
CREATE FUNCTION game.save_battle_state(
  p_battle UUID, p_version INT, p_state JSONB, p_action JSONB, p_events JSONB,
  p_expires TIMESTAMPTZ, p_deadline TIMESTAMPTZ
) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  v INT;
BEGIN
  UPDATE game.battles
  SET state = p_state, actions = actions || jsonb_build_array(p_action), version = version + 1,
      last_events = COALESCE(p_events, '[]'::jsonb), updated_at = now(), expires_at = p_expires,
      turn_deadline = p_deadline
  WHERE id = p_battle AND version = p_version AND status = 'active'
  RETURNING version INTO v;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:battle_conflict';
  END IF;
  RETURN v;
END $$;

-- Hands one PvP item from the loser's Deck to the winner's Binder. Returns false if it
-- is no longer there (nothing else is taken instead).
CREATE FUNCTION game.pvp_take(
  p_from UUID, p_to UUID, p_season UUID, p_key BOOLEAN, p_ref TEXT, p_battle UUID
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE
  i game.card_instances;
  have INT;
BEGIN
  IF p_key THEN
    SELECT * INTO i FROM game.card_instances WHERE id = p_ref::uuid FOR UPDATE;
    IF NOT FOUND OR i.owner_user_id IS DISTINCT FROM p_from OR i.zone IS DISTINCT FROM 'deck' THEN
      RETURN false;
    END IF;
    UPDATE game.card_instances
    SET owner_user_id = p_to, zone = 'binder', acquired_via = 'pvp', acquired_at = now()
    WHERE id = i.id;
    INSERT INTO game.ledger (season_id, op, card_def_id, card_instance_id, qty, from_user, to_user,
                             via, ref_type, ref_id)
    VALUES (p_season, 'transfer', i.card_def_id, i.id, 1, p_from, p_to, 'pvp', 'battle',
            p_battle::text);
    RETURN true;
  END IF;
  SELECT qty INTO have FROM game.stacks
  WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_ref::uuid AND zone = 'deck'
  FOR UPDATE;
  IF have IS NULL THEN
    RETURN false;
  END IF;
  IF have = 1 THEN
    DELETE FROM game.stacks
    WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_ref::uuid AND zone = 'deck';
  ELSE
    UPDATE game.stacks SET qty = qty - 1
    WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_ref::uuid AND zone = 'deck';
  END IF;
  INSERT INTO game.stacks (user_id, season_id, card_def_id, zone, qty)
  VALUES (p_to, p_season, p_ref::uuid, 'binder', 1)
  ON CONFLICT (user_id, season_id, card_def_id, zone) DO UPDATE SET qty = game.stacks.qty + 1;
  INSERT INTO game.ledger (season_id, op, card_def_id, qty, from_user, to_user, via, ref_type, ref_id)
  VALUES (p_season, 'transfer', p_ref::uuid, 1, p_from, p_to, 'pvp', 'battle', p_battle::text);
  RETURN true;
END $$;

-- Ends a battle for everyone in it, in one transaction. Per member: spends the cards
-- they used, adds XP/level/currency, grants loot and any Key card reward, unfreezes the
-- Deck. Then the PvP item changes hands, defeats are recorded for every member, and
-- the battle closes. p_result: { members: [{ userId, xp, level, deckSlots, currency,
-- consumeKeys, consumeStacks, loot, keyReward }], spawnId, lairId,
-- steal: { from, to, key, ref } | null }. A Key card reward that sold out meanwhile is
-- skipped (that member's keyGranted: null). p_events (the last turn's) are kept for
-- players who poll. Returns p_result with keyGranted per member and steal.taken.
CREATE FUNCTION game.commit_battle_multi(
  p_battle UUID, p_version INT, p_outcome TEXT, p_state JSONB, p_action JSONB, p_result JSONB,
  p_events JSONB DEFAULT '[]'::jsonb
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  b game.battles;
  u UUID;
  m JSONB;
  k TEXT;
  s JSONB;
  key_granted UUID;
  members JSONB := '[]'::jsonb;
  steal JSONB := p_result -> 'steal';
  taken BOOLEAN;
  final JSONB;
BEGIN
  IF p_outcome NOT IN ('victory', 'defeat', 'fled', 'expired', 'draw') THEN
    RAISE EXCEPTION 'GI:bad_outcome';
  END IF;
  SELECT * INTO b FROM game.battles WHERE id = p_battle FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:battle_not_found';
  END IF;
  IF b.status <> 'active' OR b.version <> p_version THEN
    RAISE EXCEPTION 'GI:battle_conflict';
  END IF;

  FOR u IN SELECT user_id FROM game.battle_participants WHERE battle_id = b.id ORDER BY user_id LOOP
    PERFORM game.lock_player(u, b.season_id);
  END LOOP;

  FOR m IN SELECT * FROM jsonb_array_elements(COALESCE(p_result -> 'members', '[]'::jsonb)) LOOP
    u := (m ->> 'userId')::uuid;
    IF NOT EXISTS (SELECT 1 FROM game.battle_participants WHERE battle_id = b.id AND user_id = u) THEN
      RAISE EXCEPTION 'GI:bad_members';
    END IF;
    FOR k IN SELECT jsonb_array_elements_text(COALESCE(m -> 'consumeKeys', '[]'::jsonb)) LOOP
      PERFORM game.consume_key_card(u, k::uuid, 'battle', b.id::text);
    END LOOP;
    FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(m -> 'consumeStacks', '[]'::jsonb)) LOOP
      PERFORM game.consume_stack(u, b.season_id, (s ->> 'cardId')::uuid, (s ->> 'qty')::int,
                                 'battle', b.id::text);
    END LOOP;
    UPDATE game.players
    SET xp = xp + COALESCE((m ->> 'xp')::bigint, 0),
        level = GREATEST(level, COALESCE((m ->> 'level')::int, level)),
        deck_slots = GREATEST(deck_slots, COALESCE((m ->> 'deckSlots')::int, deck_slots)),
        currency = currency + COALESCE((m ->> 'currency')::bigint, 0)
    WHERE user_id = u AND season_id = b.season_id;
    FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(m -> 'loot', '[]'::jsonb)) LOOP
      PERFORM game.grant_stack(u, (s ->> 'cardId')::uuid, (s ->> 'qty')::int,
                               'battle', 'battle', b.id::text, NULL);
    END LOOP;
    key_granted := NULL;
    IF m ->> 'keyReward' IS NOT NULL THEN
      BEGIN
        SELECT g.instance_id INTO key_granted
        FROM game.grant_key_card(u, (m ->> 'keyReward')::uuid, 'battle', 'battle',
                                 b.id::text, NULL) g;
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'GI:sold_out' THEN
          RAISE;
        END IF;
        key_granted := NULL;
      END;
    END IF;
    members := members || jsonb_build_array(m || jsonb_build_object('keyGranted', key_granted));
  END LOOP;

  IF steal IS NOT NULL AND jsonb_typeof(steal) = 'object' THEN
    IF NOT EXISTS (SELECT 1 FROM game.battle_participants
                   WHERE battle_id = b.id AND user_id = (steal ->> 'from')::uuid)
       OR NOT EXISTS (SELECT 1 FROM game.battle_participants
                      WHERE battle_id = b.id AND user_id = (steal ->> 'to')::uuid) THEN
      RAISE EXCEPTION 'GI:bad_members';
    END IF;
    taken := game.pvp_take((steal ->> 'from')::uuid, (steal ->> 'to')::uuid, b.season_id,
                           (steal ->> 'key')::boolean, steal ->> 'ref', b.id);
    steal := steal || jsonb_build_object('taken', taken);
  ELSE
    steal := NULL;
  END IF;

  IF p_outcome = 'victory' AND b.kind = 'pve' THEN
    IF p_result ->> 'spawnId' IS NOT NULL THEN
      INSERT INTO game.spawn_defeats (user_id, spawn_id, season_id)
      SELECT user_id, p_result ->> 'spawnId', b.season_id
      FROM game.battle_participants WHERE battle_id = b.id
      ON CONFLICT DO NOTHING;
    END IF;
    IF p_result ->> 'lairId' IS NOT NULL THEN
      INSERT INTO game.lair_defeats (user_id, lair_id)
      SELECT user_id, (p_result ->> 'lairId')::uuid
      FROM game.battle_participants WHERE battle_id = b.id;
    END IF;
  END IF;

  UPDATE game.players SET deck_frozen = false
  WHERE season_id = b.season_id
    AND user_id IN (SELECT user_id FROM game.battle_participants WHERE battle_id = b.id);
  UPDATE game.battle_participants SET active = false WHERE battle_id = b.id;

  final := p_result || jsonb_build_object('members', members, 'steal', steal);
  UPDATE game.battles
  SET status = p_outcome, state = p_state, result = final, version = version + 1,
      actions = CASE WHEN p_action IS NULL THEN actions ELSE actions || jsonb_build_array(p_action) END,
      last_events = COALESCE(p_events, '[]'::jsonb), updated_at = now(), ended_at = now(),
      turn_deadline = NULL
  WHERE id = b.id;
  RETURN final;
END $$;

-- The solo commit, as before (same result shape), now through commit_battle_multi.
CREATE OR REPLACE FUNCTION game.commit_battle(
  p_battle UUID, p_version INT, p_outcome TEXT, p_state JSONB, p_action JSONB, p_result JSONB
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  b game.battles;
  r JSONB;
BEGIN
  SELECT * INTO b FROM game.battles WHERE id = p_battle;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:battle_not_found';
  END IF;
  r := game.commit_battle_multi(
    p_battle, p_version, p_outcome, p_state, p_action,
    jsonb_build_object(
      'members', jsonb_build_array(p_result || jsonb_build_object('userId', b.user_id)),
      'spawnId', p_result -> 'spawnId', 'lairId', p_result -> 'lairId', 'steal', NULL));
  RETURN p_result || jsonb_build_object('keyGranted', r -> 'members' -> 0 -> 'keyGranted');
END $$;

-- migrate:down
-- Restores the solo-only functions from 20261222000000_monsters_and_battles.
CREATE OR REPLACE FUNCTION game.commit_battle(
  p_battle UUID, p_version INT, p_outcome TEXT, p_state JSONB, p_action JSONB, p_result JSONB
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  b game.battles;
  k TEXT;
  s JSONB;
  key_granted UUID;
  final JSONB;
BEGIN
  IF p_outcome NOT IN ('victory', 'defeat', 'fled', 'expired') THEN
    RAISE EXCEPTION 'GI:bad_outcome';
  END IF;
  SELECT * INTO b FROM game.battles WHERE id = p_battle FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:battle_not_found';
  END IF;
  IF b.status <> 'active' OR b.version <> p_version THEN
    RAISE EXCEPTION 'GI:battle_conflict';
  END IF;
  FOR k IN SELECT jsonb_array_elements_text(COALESCE(p_result -> 'consumeKeys', '[]'::jsonb)) LOOP
    PERFORM game.consume_key_card(b.user_id, k::uuid, 'battle', b.id::text);
  END LOOP;
  FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(p_result -> 'consumeStacks', '[]'::jsonb)) LOOP
    PERFORM game.consume_stack(b.user_id, b.season_id, (s ->> 'cardId')::uuid, (s ->> 'qty')::int,
                               'battle', b.id::text);
  END LOOP;
  UPDATE game.players
  SET xp = xp + COALESCE((p_result ->> 'xp')::bigint, 0),
      level = GREATEST(level, COALESCE((p_result ->> 'level')::int, level)),
      deck_slots = GREATEST(deck_slots, COALESCE((p_result ->> 'deckSlots')::int, deck_slots)),
      currency = currency + COALESCE((p_result ->> 'currency')::bigint, 0),
      deck_frozen = false
  WHERE user_id = b.user_id AND season_id = b.season_id;
  FOR s IN SELECT * FROM jsonb_array_elements(COALESCE(p_result -> 'loot', '[]'::jsonb)) LOOP
    PERFORM game.grant_stack(b.user_id, (s ->> 'cardId')::uuid, (s ->> 'qty')::int,
                             'battle', 'battle', b.id::text, NULL);
  END LOOP;
  IF p_result ->> 'keyReward' IS NOT NULL THEN
    BEGIN
      SELECT g.instance_id INTO key_granted
      FROM game.grant_key_card(b.user_id, (p_result ->> 'keyReward')::uuid, 'battle', 'battle',
                               b.id::text, NULL) g;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'GI:sold_out' THEN
        RAISE;
      END IF;
      key_granted := NULL;
    END;
  END IF;
  IF p_outcome = 'victory' AND p_result ->> 'spawnId' IS NOT NULL THEN
    INSERT INTO game.spawn_defeats (user_id, spawn_id, season_id)
    VALUES (b.user_id, p_result ->> 'spawnId', b.season_id) ON CONFLICT DO NOTHING;
  END IF;
  IF p_outcome = 'victory' AND p_result ->> 'lairId' IS NOT NULL THEN
    INSERT INTO game.lair_defeats (user_id, lair_id) VALUES (b.user_id, (p_result ->> 'lairId')::uuid);
  END IF;
  final := p_result || jsonb_build_object('keyGranted', key_granted);
  UPDATE game.battles
  SET status = p_outcome, state = p_state, result = final, version = version + 1,
      actions = CASE WHEN p_action IS NULL THEN actions ELSE actions || jsonb_build_array(p_action) END,
      updated_at = now(), ended_at = now()
  WHERE id = b.id;
  RETURN final;
END $$;

CREATE OR REPLACE FUNCTION game.start_battle(
  p_user UUID, p_season UUID, p_source TEXT, p_source_ref TEXT, p_seed TEXT,
  p_state JSONB, p_deck JSONB, p_expires TIMESTAMPTZ
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  p game.players;
  new_id UUID;
BEGIN
  p := game.lock_player(p_user, p_season);
  IF EXISTS (SELECT 1 FROM game.battles WHERE user_id = p_user AND status = 'active') THEN
    RAISE EXCEPTION 'GI:battle_active';
  END IF;
  IF p.deck_frozen THEN
    RAISE EXCEPTION 'GI:deck_frozen';
  END IF;
  IF game.deck_fingerprint(p_user, p_season) <> p_deck THEN
    RAISE EXCEPTION 'GI:deck_changed';
  END IF;
  UPDATE game.players SET deck_frozen = true WHERE user_id = p_user AND season_id = p_season;
  INSERT INTO game.battles (season_id, user_id, source, source_ref, seed, state, expires_at)
  VALUES (p_season, p_user, p_source, p_source_ref, p_seed, p_state, p_expires)
  RETURNING id INTO new_id;
  RETURN new_id;
END $$;

DROP FUNCTION IF EXISTS game.commit_battle_multi(UUID, INT, TEXT, JSONB, JSONB, JSONB, JSONB);
DROP FUNCTION IF EXISTS game.pvp_take(UUID, UUID, UUID, BOOLEAN, TEXT, UUID);
DROP FUNCTION IF EXISTS game.save_battle_state(UUID, INT, JSONB, JSONB, JSONB, TIMESTAMPTZ, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS game.start_battle_multi(UUID, UUID, TEXT, TEXT, TEXT, TEXT, JSONB, JSONB,
                                                TIMESTAMPTZ, TIMESTAMPTZ, UUID, BOOLEAN, INT);
DROP FUNCTION IF EXISTS game.pvp_close(UUID, UUID);
DROP FUNCTION IF EXISTS game.pvp_challenge(UUID, UUID, UUID, INT, INT);
DROP FUNCTION IF EXISTS game.expire_pvp_challenges(UUID);
DROP TABLE IF EXISTS game.remote_ready;
DROP TABLE IF EXISTS game.pvp_challenges;
DROP INDEX IF EXISTS game.battles_remote_card;
ALTER TABLE game.battles DROP COLUMN IF EXISTS remote_card;
ALTER TABLE game.battles DROP COLUMN IF EXISTS last_events;
ALTER TABLE game.battles DROP COLUMN IF EXISTS turn_deadline;
-- Battles that only the new rules allow are closed out before the old checks return.
UPDATE game.battles SET status = 'expired' WHERE status = 'draw';
DELETE FROM game.battles WHERE source = 'pvp';
ALTER TABLE game.battles DROP CONSTRAINT battles_status_check;
ALTER TABLE game.battles ADD CONSTRAINT battles_status_check
  CHECK (status IN ('active', 'victory', 'defeat', 'fled', 'expired'));
ALTER TABLE game.battles DROP CONSTRAINT battles_source_check;
ALTER TABLE game.battles ADD CONSTRAINT battles_source_check
  CHECK (source IN ('roamer', 'lair'));
DROP TABLE IF EXISTS game.battle_participants;

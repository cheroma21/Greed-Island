-- migrate:up
-- Phase 3: monsters, loot tables, world geography, PvE battles.

-- Per-season tunables (level cap, spawn density, ...). Defaults live in code
-- (server/src/core/settings.ts); this holds only a Game Master's overrides.
ALTER TABLE game.seasons ADD COLUMN settings JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE game.loot_tables (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  rolls      INT NOT NULL DEFAULT 1 CHECK (rolls BETWEEN 0 AND 10),
  -- [{ cardId, weight, min, max }]; card ids are checked against the season on write.
  entries    JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(entries) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE game.monster_defs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id     UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  rank          TEXT NOT NULL DEFAULT 'normal' CHECK (rank IN ('normal', 'elite', 'boss')),
  level         INT NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 99),
  stats         JSONB NOT NULL,
  abilities     JSONB NOT NULL DEFAULT '[]'::jsonb,
  loot_table_id UUID REFERENCES game.loot_tables (id) ON DELETE SET NULL,
  xp            INT NOT NULL DEFAULT 10 CHECK (xp >= 0),
  currency_min  INT NOT NULL DEFAULT 0 CHECK (currency_min >= 0),
  currency_max  INT NOT NULL DEFAULT 0,
  -- Roamers appear anywhere no habitat covers, picked by roam_weight.
  roams         BOOLEAN NOT NULL DEFAULT false,
  roam_weight   INT NOT NULL DEFAULT 10 CHECK (roam_weight BETWEEN 1 AND 1000),
  allows_flee   BOOLEAN NOT NULL DEFAULT true,
  art_ref       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (currency_max >= currency_min)
);
CREATE INDEX monster_defs_season ON game.monster_defs (season_id);

-- Areas that bias which monsters appear. pool: [{ monsterId, weight, timeOfDay? }]
CREATE TABLE game.habitats (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  area       GEOGRAPHY (MULTIPOLYGON, 4326) NOT NULL,
  pool       JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pool) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX habitats_area ON game.habitats USING GIST (area);

-- Roads, water, private property and safe zones.
CREATE TABLE game.exclusion_zones (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id    UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  area         GEOGRAPHY (MULTIPOLYGON, 4326) NOT NULL,
  blocks_spawns BOOLEAN NOT NULL DEFAULT true,
  blocks_pvp   BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX exclusion_zones_area ON game.exclusion_zones USING GIST (area);

-- Fixed boss points. Each player can beat a lair once per respawn window.
CREATE TABLE game.lairs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id       UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  point           GEOGRAPHY (POINT, 4326) NOT NULL,
  monster_id      UUID NOT NULL REFERENCES game.monster_defs (id) ON DELETE CASCADE,
  respawn_minutes INT NOT NULL DEFAULT 1440 CHECK (respawn_minutes BETWEEN 1 AND 525600),
  -- Optional Key card awarded to the winner (the party leader, once parties exist).
  reward_card_id  UUID REFERENCES game.card_defs (id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX lairs_point ON game.lairs USING GIST (point);

CREATE TABLE game.battles (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'pve' CHECK (kind IN ('pve', 'pvp')),
  user_id    UUID NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('roamer', 'lair')),
  source_ref TEXT NOT NULL,
  -- Never sent to clients: knowing it would let a client predict crits and drops.
  seed       TEXT NOT NULL,
  state      JSONB NOT NULL,
  actions    JSONB NOT NULL DEFAULT '[]'::jsonb,
  version    INT NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'active'
             CHECK (status IN ('active', 'victory', 'defeat', 'fled', 'expired')),
  result     JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at   TIMESTAMPTZ,
  FOREIGN KEY (user_id, season_id) REFERENCES game.players (user_id, season_id)
);
-- One open battle per player.
CREATE UNIQUE INDEX battles_one_active ON game.battles (user_id) WHERE status = 'active';
CREATE INDEX battles_expiry ON game.battles (expires_at) WHERE status = 'active';
CREATE INDEX battles_user ON game.battles (user_id, created_at DESC);

-- A beaten roaming spawn is hidden for that player.
CREATE TABLE game.spawn_defeats (
  user_id     UUID NOT NULL,
  spawn_id    TEXT NOT NULL,
  season_id   UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  defeated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, spawn_id)
);

CREATE TABLE game.lair_defeats (
  user_id     UUID NOT NULL,
  lair_id     UUID NOT NULL REFERENCES game.lairs (id) ON DELETE CASCADE,
  defeated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lair_id, defeated_at)
);

-- The player's Deck as a comparable fingerprint: Key copies (sorted) and Common qtys.
CREATE FUNCTION game.deck_fingerprint(p_user UUID, p_season UUID) RETURNS JSONB
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'keys', COALESCE((SELECT jsonb_agg(id::text ORDER BY id) FROM game.card_instances
                      WHERE owner_user_id = p_user AND season_id = p_season AND zone = 'deck'),
                     '[]'::jsonb),
    'stacks', COALESCE((SELECT jsonb_object_agg(card_def_id::text, qty) FROM game.stacks
                        WHERE user_id = p_user AND season_id = p_season AND zone = 'deck'),
                       '{}'::jsonb));
$$;

-- Opens a battle and freezes the Deck in one step. The caller built the battle from a
-- Deck snapshot; p_deck is that snapshot's fingerprint, compared under the player lock
-- so a card moved in between can't end up in the fight.
CREATE FUNCTION game.start_battle(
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

-- Saves a turn. Optimistic: fails if someone else saved first.
CREATE FUNCTION game.save_battle_turn(
  p_battle UUID, p_version INT, p_state JSONB, p_action JSONB, p_expires TIMESTAMPTZ
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE game.battles
  SET state = p_state, actions = actions || jsonb_build_array(p_action), version = version + 1,
      updated_at = now(), expires_at = p_expires
  WHERE id = p_battle AND version = p_version AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:battle_conflict';
  END IF;
END $$;

-- Ends a battle in one transaction: spends the cards used, adds XP/level/currency,
-- grants loot, records the defeat, unfreezes the Deck and closes the battle.
-- p_result: { xp, level, deckSlots, currency, consumeKeys: [instanceId],
--             consumeStacks: [{cardId, qty}], loot: [{cardId, qty}], keyReward,
--             spawnId, lairId }
-- A Key card reward that sold out meanwhile is skipped (keyGranted: null).
CREATE FUNCTION game.commit_battle(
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

-- migrate:down
DROP FUNCTION IF EXISTS game.commit_battle(UUID, INT, TEXT, JSONB, JSONB, JSONB);
DROP FUNCTION IF EXISTS game.save_battle_turn(UUID, INT, JSONB, JSONB, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS game.start_battle(UUID, UUID, TEXT, TEXT, TEXT, JSONB, JSONB, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS game.deck_fingerprint(UUID, UUID);
DROP TABLE IF EXISTS game.lair_defeats;
DROP TABLE IF EXISTS game.spawn_defeats;
DROP TABLE IF EXISTS game.battles;
DROP TABLE IF EXISTS game.lairs;
DROP TABLE IF EXISTS game.exclusion_zones;
DROP TABLE IF EXISTS game.habitats;
DROP TABLE IF EXISTS game.monster_defs;
DROP TABLE IF EXISTS game.loot_tables;
ALTER TABLE game.seasons DROP COLUMN IF EXISTS settings;

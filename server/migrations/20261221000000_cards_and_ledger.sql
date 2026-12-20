-- migrate:up
-- Phase 2: card definitions, supply, ownership, Binder/Deck and the append-only ledger.
--
-- Nakama's JS runtime has no transaction API, so every ownership change is one call to a
-- PL/pgSQL function below: a single statement, hence a single transaction. Functions
-- raise errors whose message starts with 'GI:' (for example 'GI:sold_out'); the server
-- maps those codes to RPC errors (server/src/core/ledger.ts).

-- Game Master accounts. Only these Nakama users may call admin RPCs.
CREATE TABLE game.admins (
  user_id    UUID PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  email      TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every admin mutation that isn't already a ledger row.
CREATE TABLE game.admin_audit (
  id         BIGSERIAL PRIMARY KEY,
  ts         TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor      UUID NOT NULL,
  action     TEXT NOT NULL,
  target     TEXT,
  details    JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX admin_audit_ts ON game.admin_audit (ts DESC);

-- Play continues after a winner (post_win), so at most one season is live or post_win.
DROP INDEX game.seasons_one_live;
CREATE UNIQUE INDEX seasons_one_current ON game.seasons ((true))
  WHERE status IN ('live', 'post_win');

-- Card definitions. Key cards are #1-100 with a fixed tier per number range; everything
-- else is an unlimited Common.
CREATE TABLE game.card_defs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id      UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  number         INT,
  tier           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  art_ref        TEXT,
  battle_effect  JSONB NOT NULL DEFAULT '{}'::jsonb,
  cap            INT,
  deck_slot_cost INT NOT NULL DEFAULT 1 CHECK (deck_slot_cost BETWEEN 0 AND 10),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (season_id, number),
  CHECK (kind IN ('key', 'spell', 'weapon', 'gear', 'consumable', 'skin', 'trade', 'remote_party')),
  CHECK ((kind = 'key') = (number IS NOT NULL)),
  CHECK (
    (number IS NULL AND tier = 'common')
    OR (number BETWEEN 1 AND 10 AND tier = 'mythic')
    OR (number BETWEEN 11 AND 20 AND tier = 'legendary')
    OR (number BETWEEN 21 AND 50 AND tier = 'epic')
    OR (number BETWEEN 51 AND 100 AND tier = 'rare')
  ),
  -- Key cards are capped; Commons are unlimited. Card #100 exists once: the finale prize.
  CHECK ((kind = 'key') = (cap IS NOT NULL)),
  CHECK (cap IS NULL OR cap > 0),
  CHECK (number IS DISTINCT FROM 100 OR cap = 1)
);
CREATE INDEX card_defs_season ON game.card_defs (season_id, number);

-- Supply of each capped card. available = cap + topups - issued + burned.
CREATE TABLE game.supply (
  card_def_id UUID PRIMARY KEY REFERENCES game.card_defs (id) ON DELETE CASCADE,
  cap         INT NOT NULL CHECK (cap > 0),
  issued      INT NOT NULL DEFAULT 0 CHECK (issued >= 0),
  burned      INT NOT NULL DEFAULT 0 CHECK (burned >= 0),
  topups      INT NOT NULL DEFAULT 0 CHECK (topups >= 0),
  CHECK (burned <= issued),
  CHECK (issued - burned <= cap + topups)
);

-- One row per player per season.
CREATE TABLE game.players (
  user_id     UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  season_id   UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  level       INT NOT NULL DEFAULT 1 CHECK (level >= 1),
  xp          BIGINT NOT NULL DEFAULT 0 CHECK (xp >= 0),
  currency    BIGINT NOT NULL DEFAULT 0 CHECK (currency >= 0),
  deck_slots  INT NOT NULL DEFAULT 12 CHECK (deck_slots >= 0),
  deck_frozen BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, season_id)
);

-- Key card copies. A copy is created on grant and never reused: when consumed its
-- owner is cleared and supply.burned goes up, which reopens one copy for the challenge.
CREATE TABLE game.card_instances (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  card_def_id        UUID NOT NULL REFERENCES game.card_defs (id) ON DELETE CASCADE,
  season_id          UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  owner_user_id      UUID,
  zone               TEXT CHECK (zone IN ('binder', 'deck')),
  acquired_via       TEXT NOT NULL,
  acquired_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  trade_locked_until TIMESTAMPTZ,
  consumed_at        TIMESTAMPTZ,
  FOREIGN KEY (owner_user_id, season_id) REFERENCES game.players (user_id, season_id),
  CHECK ((owner_user_id IS NULL) = (zone IS NULL)),
  CHECK (owner_user_id IS NULL OR consumed_at IS NULL)
);
CREATE INDEX card_instances_owner ON game.card_instances (owner_user_id, season_id)
  WHERE owner_user_id IS NOT NULL;
CREATE INDEX card_instances_def ON game.card_instances (card_def_id);

-- Fungible Commons: one row per (player, card, zone).
CREATE TABLE game.stacks (
  user_id     UUID NOT NULL,
  season_id   UUID NOT NULL,
  card_def_id UUID NOT NULL REFERENCES game.card_defs (id) ON DELETE CASCADE,
  zone        TEXT NOT NULL CHECK (zone IN ('binder', 'deck')),
  qty         INT NOT NULL CHECK (qty > 0),
  PRIMARY KEY (user_id, season_id, card_def_id, zone),
  FOREIGN KEY (user_id, season_id) REFERENCES game.players (user_id, season_id) ON DELETE CASCADE
);

-- Append-only record of every ownership and supply change.
CREATE TABLE game.ledger (
  id               BIGSERIAL PRIMARY KEY,
  ts               TIMESTAMPTZ NOT NULL DEFAULT now(),
  season_id        UUID NOT NULL,
  op               TEXT NOT NULL CHECK (op IN ('grant', 'consume', 'transfer', 'topup', 'burn', 'purchase')),
  card_def_id      UUID NOT NULL,
  card_instance_id UUID,
  qty              INT NOT NULL CHECK (qty > 0),
  from_user        UUID,
  to_user          UUID,
  via              TEXT,
  ref_type         TEXT,
  ref_id           TEXT,
  actor            UUID
);
CREATE INDEX ledger_to_user ON game.ledger (to_user, ts DESC) WHERE to_user IS NOT NULL;
CREATE INDEX ledger_from_user ON game.ledger (from_user, ts DESC) WHERE from_user IS NOT NULL;
CREATE INDEX ledger_card_def ON game.ledger (card_def_id, ts DESC);

CREATE FUNCTION game.ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'GI:ledger_append_only';
END $$;
CREATE TRIGGER ledger_no_update BEFORE UPDATE OR DELETE ON game.ledger
  FOR EACH ROW EXECUTE FUNCTION game.ledger_append_only();

-- One top-up per season per calendar month (America/Chicago), so the job is idempotent.
CREATE TABLE game.topup_runs (
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  period     TEXT NOT NULL,
  ran_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cards      INT NOT NULL,
  PRIMARY KEY (season_id, period)
);

-- Keep supply in step with card_defs.cap, in the same statement.
CREATE FUNCTION game.card_defs_sync_supply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.cap IS NOT NULL THEN
      INSERT INTO game.supply (card_def_id, cap) VALUES (NEW.id, NEW.cap);
    END IF;
  ELSIF NEW.cap IS DISTINCT FROM OLD.cap THEN
    -- The supply CHECK rejects a cap below the copies in circulation.
    UPDATE game.supply SET cap = NEW.cap WHERE card_def_id = NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER card_defs_supply AFTER INSERT OR UPDATE OF cap ON game.card_defs
  FOR EACH ROW EXECUTE FUNCTION game.card_defs_sync_supply();

-- Outside a draft season cards can't be deleted, and only presentation and cap may change.
CREATE FUNCTION game.card_defs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  st TEXT;
BEGIN
  SELECT status INTO st FROM game.seasons WHERE id = OLD.season_id;
  IF TG_OP = 'DELETE' THEN
    IF st <> 'draft' THEN
      RAISE EXCEPTION 'GI:season_not_draft';
    END IF;
    RETURN OLD;
  END IF;
  IF st <> 'draft' AND (
    NEW.number IS DISTINCT FROM OLD.number OR NEW.tier <> OLD.tier OR NEW.kind <> OLD.kind
    OR NEW.season_id <> OLD.season_id OR NEW.deck_slot_cost <> OLD.deck_slot_cost
  ) THEN
    RAISE EXCEPTION 'GI:season_not_draft';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER card_defs_guard BEFORE UPDATE OR DELETE ON game.card_defs
  FOR EACH ROW EXECUTE FUNCTION game.card_defs_guard();

-- The current season (live, or post_win after a winner), or an error.
CREATE FUNCTION game.current_season_id() RETURNS UUID LANGUAGE plpgsql STABLE AS $$
DECLARE
  sid UUID;
BEGIN
  SELECT id INTO sid FROM game.seasons WHERE status IN ('live', 'post_win');
  IF sid IS NULL THEN
    RAISE EXCEPTION 'GI:no_current_season';
  END IF;
  RETURN sid;
END $$;

CREATE FUNCTION game.ensure_player(p_user UUID, p_season UUID) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO game.players (user_id, season_id) VALUES (p_user, p_season)
  ON CONFLICT DO NOTHING;
$$;

-- Slots used by a player's Deck: Key copies plus Common copies, each at its slot cost.
CREATE FUNCTION game.deck_used(p_user UUID, p_season UUID) RETURNS INT
LANGUAGE sql STABLE AS $$
  SELECT
    COALESCE((SELECT sum(d.deck_slot_cost) FROM game.card_instances i
              JOIN game.card_defs d ON d.id = i.card_def_id
              WHERE i.owner_user_id = p_user AND i.season_id = p_season AND i.zone = 'deck'), 0)::INT
  + COALESCE((SELECT sum(s.qty * d.deck_slot_cost) FROM game.stacks s
              JOIN game.card_defs d ON d.id = s.card_def_id
              WHERE s.user_id = p_user AND s.season_id = p_season AND s.zone = 'deck'), 0)::INT;
$$;

-- Locks the player row: every Deck change for one player is serialized on it.
CREATE FUNCTION game.lock_player(p_user UUID, p_season UUID) RETURNS game.players
LANGUAGE plpgsql AS $$
DECLARE
  p game.players;
BEGIN
  SELECT * INTO p FROM game.players WHERE user_id = p_user AND season_id = p_season FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:no_player';
  END IF;
  RETURN p;
END $$;

-- Grants one Key card copy into the player's Binder.
-- Returns the new copy, the copies still available, and how many distinct Key numbers
-- #1-99 the player now owns (99 triggers the finale).
CREATE FUNCTION game.grant_key_card(
  p_user UUID, p_card_def UUID, p_via TEXT, p_ref_type TEXT, p_ref_id TEXT, p_actor UUID
) RETURNS TABLE (instance_id UUID, available INT, distinct_owned INT)
LANGUAGE plpgsql AS $$
DECLARE
  d game.card_defs;
  s game.supply;
  new_id UUID;
BEGIN
  SELECT * INTO d FROM game.card_defs WHERE id = p_card_def;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:card_not_found';
  END IF;
  IF d.kind <> 'key' THEN
    RAISE EXCEPTION 'GI:not_key_card';
  END IF;
  IF d.number = 100 AND p_via <> 'finale' THEN
    RAISE EXCEPTION 'GI:reserved_card';
  END IF;
  PERFORM game.ensure_player(p_user, d.season_id);

  SELECT * INTO s FROM game.supply WHERE card_def_id = d.id FOR UPDATE;
  IF s.cap + s.topups - s.issued + s.burned <= 0 THEN
    RAISE EXCEPTION 'GI:sold_out';
  END IF;
  UPDATE game.supply SET issued = issued + 1 WHERE card_def_id = d.id;

  INSERT INTO game.card_instances (card_def_id, season_id, owner_user_id, zone, acquired_via)
  VALUES (d.id, d.season_id, p_user, 'binder', p_via)
  RETURNING id INTO new_id;

  INSERT INTO game.ledger (season_id, op, card_def_id, card_instance_id, qty, to_user, via, ref_type, ref_id, actor)
  VALUES (d.season_id, 'grant', d.id, new_id, 1, p_user, p_via, p_ref_type, p_ref_id, p_actor);

  RETURN QUERY SELECT
    new_id,
    s.cap + s.topups - s.issued - 1 + s.burned,
    (SELECT count(DISTINCT cd.number)::INT FROM game.card_instances i
       JOIN game.card_defs cd ON cd.id = i.card_def_id
      WHERE i.owner_user_id = p_user AND i.season_id = d.season_id AND cd.number BETWEEN 1 AND 99);
END $$;

-- Grants Common copies into the player's Binder.
CREATE FUNCTION game.grant_stack(
  p_user UUID, p_card_def UUID, p_qty INT, p_via TEXT, p_ref_type TEXT, p_ref_id TEXT, p_actor UUID
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  d game.card_defs;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'GI:bad_qty';
  END IF;
  SELECT * INTO d FROM game.card_defs WHERE id = p_card_def;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:card_not_found';
  END IF;
  IF d.kind = 'key' THEN
    RAISE EXCEPTION 'GI:not_common';
  END IF;
  PERFORM game.ensure_player(p_user, d.season_id);

  INSERT INTO game.stacks (user_id, season_id, card_def_id, zone, qty)
  VALUES (p_user, d.season_id, d.id, 'binder', p_qty)
  ON CONFLICT (user_id, season_id, card_def_id, zone) DO UPDATE SET qty = game.stacks.qty + EXCLUDED.qty;

  INSERT INTO game.ledger (season_id, op, card_def_id, qty, to_user, via, ref_type, ref_id, actor)
  VALUES (d.season_id, 'grant', d.id, p_qty, p_user, p_via, p_ref_type, p_ref_id, p_actor);
END $$;

-- Uses up a Key card from the owner's Deck (battle). The copy returns to the pool.
CREATE FUNCTION game.consume_key_card(
  p_user UUID, p_instance UUID, p_ref_type TEXT, p_ref_id TEXT
) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  i game.card_instances;
  avail INT;
BEGIN
  SELECT * INTO i FROM game.card_instances WHERE id = p_instance FOR UPDATE;
  IF NOT FOUND OR i.owner_user_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'GI:not_owner';
  END IF;
  IF i.zone <> 'deck' THEN
    RAISE EXCEPTION 'GI:not_in_deck';
  END IF;

  UPDATE game.card_instances SET owner_user_id = NULL, zone = NULL, consumed_at = now()
  WHERE id = i.id;
  UPDATE game.supply SET burned = burned + 1 WHERE card_def_id = i.card_def_id
  RETURNING cap + topups - issued + burned INTO avail;

  INSERT INTO game.ledger (season_id, op, card_def_id, card_instance_id, qty, from_user, ref_type, ref_id)
  VALUES (i.season_id, 'consume', i.card_def_id, i.id, 1, p_user, p_ref_type, p_ref_id);
  RETURN avail;
END $$;

-- Uses up Common copies from the player's Deck.
CREATE FUNCTION game.consume_stack(
  p_user UUID, p_season UUID, p_card_def UUID, p_qty INT, p_ref_type TEXT, p_ref_id TEXT
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  have INT;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'GI:bad_qty';
  END IF;
  SELECT qty INTO have FROM game.stacks
  WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck'
  FOR UPDATE;
  IF have IS NULL OR have < p_qty THEN
    RAISE EXCEPTION 'GI:not_enough';
  END IF;
  IF have = p_qty THEN
    DELETE FROM game.stacks
    WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck';
  ELSE
    UPDATE game.stacks SET qty = qty - p_qty
    WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck';
  END IF;

  INSERT INTO game.ledger (season_id, op, card_def_id, qty, from_user, ref_type, ref_id)
  VALUES (p_season, 'consume', p_card_def, p_qty, p_user, p_ref_type, p_ref_id);
END $$;

-- Moves a Key card copy between Binder and Deck. Not an ownership change: no ledger row.
CREATE FUNCTION game.move_card(p_user UUID, p_instance UUID, p_zone TEXT) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  i game.card_instances;
  p game.players;
  cost INT;
BEGIN
  IF p_zone NOT IN ('binder', 'deck') THEN
    RAISE EXCEPTION 'GI:bad_zone';
  END IF;
  SELECT * INTO i FROM game.card_instances WHERE id = p_instance;
  IF NOT FOUND OR i.owner_user_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'GI:not_owner';
  END IF;
  p := game.lock_player(p_user, i.season_id);
  IF p.deck_frozen THEN
    RAISE EXCEPTION 'GI:deck_frozen';
  END IF;
  -- Re-read under the player lock: a trade or battle may have moved it meanwhile.
  SELECT * INTO i FROM game.card_instances WHERE id = p_instance FOR UPDATE;
  IF i.owner_user_id IS DISTINCT FROM p_user THEN
    RAISE EXCEPTION 'GI:not_owner';
  END IF;
  IF i.zone = p_zone THEN
    RETURN;
  END IF;
  IF p_zone = 'deck' THEN
    SELECT deck_slot_cost INTO cost FROM game.card_defs WHERE id = i.card_def_id;
    IF game.deck_used(p_user, i.season_id) + cost > p.deck_slots THEN
      RAISE EXCEPTION 'GI:deck_full';
    END IF;
  END IF;
  UPDATE game.card_instances SET zone = p_zone WHERE id = i.id;
END $$;

-- Moves Common copies between Binder and Deck.
CREATE FUNCTION game.move_stack(
  p_user UUID, p_season UUID, p_card_def UUID, p_to_zone TEXT, p_qty INT
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  p game.players;
  from_zone TEXT;
  have INT;
  cost INT;
BEGIN
  IF p_to_zone NOT IN ('binder', 'deck') THEN
    RAISE EXCEPTION 'GI:bad_zone';
  END IF;
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'GI:bad_qty';
  END IF;
  from_zone := CASE p_to_zone WHEN 'deck' THEN 'binder' ELSE 'deck' END;
  p := game.lock_player(p_user, p_season);
  IF p.deck_frozen THEN
    RAISE EXCEPTION 'GI:deck_frozen';
  END IF;
  SELECT qty INTO have FROM game.stacks
  WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = from_zone
  FOR UPDATE;
  IF have IS NULL OR have < p_qty THEN
    RAISE EXCEPTION 'GI:not_enough';
  END IF;
  IF p_to_zone = 'deck' THEN
    SELECT deck_slot_cost INTO cost FROM game.card_defs WHERE id = p_card_def;
    IF game.deck_used(p_user, p_season) + cost * p_qty > p.deck_slots THEN
      RAISE EXCEPTION 'GI:deck_full';
    END IF;
  END IF;

  IF have = p_qty THEN
    DELETE FROM game.stacks
    WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = from_zone;
  ELSE
    UPDATE game.stacks SET qty = qty - p_qty
    WHERE user_id = p_user AND season_id = p_season AND card_def_id = p_card_def AND zone = from_zone;
  END IF;
  INSERT INTO game.stacks (user_id, season_id, card_def_id, zone, qty)
  VALUES (p_user, p_season, p_card_def, p_to_zone, p_qty)
  ON CONFLICT (user_id, season_id, card_def_id, zone) DO UPDATE SET qty = game.stacks.qty + EXCLUDED.qty;
END $$;

-- Freezes or unfreezes a player's Deck (battle challenge issued / battle over).
CREATE FUNCTION game.set_deck_frozen(p_user UUID, p_season UUID, p_frozen BOOLEAN) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM game.lock_player(p_user, p_season);
  UPDATE game.players SET deck_frozen = p_frozen WHERE user_id = p_user AND season_id = p_season;
END $$;

-- Monthly top-up: every sold-out capped card (except #100) gets 5 more copies.
-- Runs at most once per season per calendar month; returns the number of cards topped
-- up, or -1 if this month's run already happened.
CREATE FUNCTION game.monthly_topup(p_season UUID, p_actor UUID, p_now TIMESTAMPTZ DEFAULT now())
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  per TEXT := to_char(p_now AT TIME ZONE 'America/Chicago', 'YYYY-MM');
  n INT := 0;
  r RECORD;
BEGIN
  INSERT INTO game.topup_runs (season_id, period, cards) VALUES (p_season, per, 0)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN -1;
  END IF;

  FOR r IN
    SELECT s.card_def_id FROM game.supply s
    JOIN game.card_defs d ON d.id = s.card_def_id
    WHERE d.season_id = p_season AND d.number <> 100
    ORDER BY d.number
    FOR UPDATE OF s
  LOOP
    UPDATE game.supply SET topups = topups + 5
    WHERE card_def_id = r.card_def_id AND cap + topups - issued + burned <= 0;
    IF FOUND THEN
      n := n + 1;
      INSERT INTO game.ledger (season_id, op, card_def_id, qty, via, ref_type, ref_id, actor)
      VALUES (p_season, 'topup', r.card_def_id, 5, 'topup', 'topup_run', per, p_actor);
    END IF;
  END LOOP;

  UPDATE game.topup_runs SET cards = n WHERE season_id = p_season AND period = per;
  RETURN n;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.monthly_topup(UUID, UUID, TIMESTAMPTZ);
DROP FUNCTION IF EXISTS game.set_deck_frozen(UUID, UUID, BOOLEAN);
DROP FUNCTION IF EXISTS game.move_stack(UUID, UUID, UUID, TEXT, INT);
DROP FUNCTION IF EXISTS game.move_card(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS game.consume_stack(UUID, UUID, UUID, INT, TEXT, TEXT);
DROP FUNCTION IF EXISTS game.consume_key_card(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS game.grant_stack(UUID, UUID, INT, TEXT, TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS game.grant_key_card(UUID, UUID, TEXT, TEXT, TEXT, UUID);
DROP FUNCTION IF EXISTS game.lock_player(UUID, UUID);
DROP FUNCTION IF EXISTS game.deck_used(UUID, UUID);
DROP FUNCTION IF EXISTS game.ensure_player(UUID, UUID);
DROP FUNCTION IF EXISTS game.current_season_id();
DROP TABLE IF EXISTS game.topup_runs;
DROP TABLE IF EXISTS game.ledger;
DROP FUNCTION IF EXISTS game.ledger_append_only();
DROP TABLE IF EXISTS game.stacks;
DROP TABLE IF EXISTS game.card_instances;
DROP TABLE IF EXISTS game.players;
DROP TABLE IF EXISTS game.supply;
DROP TABLE IF EXISTS game.card_defs;
DROP FUNCTION IF EXISTS game.card_defs_guard();
DROP FUNCTION IF EXISTS game.card_defs_sync_supply();
DROP INDEX IF EXISTS game.seasons_one_current;
CREATE UNIQUE INDEX seasons_one_live ON game.seasons ((status)) WHERE status = 'live';
DROP TABLE IF EXISTS game.admin_audit;
DROP TABLE IF EXISTS game.admins;

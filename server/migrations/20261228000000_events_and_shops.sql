-- migrate:up
-- Phase 6a: event windows (challenge gating, extra spawns, bigger parties) and
-- neighborhood shops.

-- A Game Master schedules every window by hand. Whether an event is live is computed
-- from the clock, never stored, so a window opens and closes on time without a job.
-- The next occurrence reuses the row with a new window.
CREATE TABLE game.events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id      UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  area           GEOGRAPHY (MULTIPOLYGON, 4326) NOT NULL,
  starts_at      TIMESTAMPTZ NOT NULL,
  ends_at        TIMESTAMPTZ NOT NULL,
  -- postponed: not live, whatever the window says, until it is scheduled again.
  status         TEXT NOT NULL DEFAULT 'scheduled'
                 CHECK (status IN ('scheduled', 'postponed', 'cancelled')),
  -- Extra roaming monsters per cell inside the area while live, drawn from the pool.
  spawn_pool     JSONB NOT NULL DEFAULT '[]'::jsonb,
  spawn_bonus    INT NOT NULL DEFAULT 0 CHECK (spawn_bonus BETWEEN 0 AND 5),
  -- Raises the party size limit for a leader inside the area while live.
  party_max_size INT CHECK (party_max_size BETWEEN 2 AND 10),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX events_season ON game.events (season_id, starts_at);
CREATE INDEX events_area ON game.events USING GIST (area);

CREATE FUNCTION game.event_live(e game.events) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT e.status = 'scheduled' AND now() >= e.starts_at AND now() < e.ends_at;
$$;

-- An event-gated challenge exists only while its event is live. RESTRICT: deleting the
-- event must not silently open the challenge to everyone.
ALTER TABLE game.challenges
  ADD COLUMN event_id UUID REFERENCES game.events (id) ON DELETE RESTRICT;
CREATE INDEX challenges_event ON game.challenges (event_id) WHERE event_id IS NOT NULL;

-- Shops: each covers a district. Commons only; Key cards are never bought or sold.
CREATE TABLE game.shops (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id  UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  greeting   TEXT NOT NULL DEFAULT '' CHECK (length(greeting) <= 300),
  area       GEOGRAPHY (MULTIPOLYGON, 4326) NOT NULL,
  open       BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX shops_area ON game.shops USING GIST (area);

CREATE TABLE game.shop_items (
  shop_id     UUID NOT NULL REFERENCES game.shops (id) ON DELETE CASCADE,
  card_def_id UUID NOT NULL REFERENCES game.card_defs (id) ON DELETE CASCADE,
  -- What a player pays, or null if the shop doesn't sell it.
  price       INT CHECK (price BETWEEN 1 AND 1000000),
  -- What a player is paid, or null if the shop doesn't buy it.
  buyback     INT CHECK (buyback BETWEEN 1 AND 1000000),
  -- Most copies one player may buy here per day (America/Chicago), or null.
  daily_limit INT CHECK (daily_limit BETWEEN 1 AND 1000),
  PRIMARY KEY (shop_id, card_def_id),
  CHECK (price IS NOT NULL OR buyback IS NOT NULL)
);

-- Every shop trade: the currency side of the ledger row with the same shop.
CREATE TABLE game.shop_trades (
  id          BIGSERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now(),
  season_id   UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  shop_id     UUID NOT NULL,
  user_id     UUID NOT NULL,
  card_def_id UUID NOT NULL,
  side        TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
  qty         INT NOT NULL CHECK (qty > 0),
  unit_price  INT NOT NULL CHECK (unit_price > 0)
);
CREATE INDEX shop_trades_user ON game.shop_trades (user_id, shop_id, card_def_id, ts DESC);

-- Replaces a shop's stock. No shop of the season may buy a card for more than any shop
-- sells it, or players could print currency by carrying items between districts.
CREATE FUNCTION game.set_shop_items(p_shop UUID, p_items JSONB) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  sid UUID;
BEGIN
  SELECT season_id INTO sid FROM game.shops WHERE id = p_shop;
  IF sid IS NULL THEN
    RAISE EXCEPTION 'GI:shop_not_found';
  END IF;
  -- One stock change per season at a time, so two edits can't pass the check together.
  PERFORM 1 FROM game.seasons WHERE id = sid FOR UPDATE;
  DELETE FROM game.shop_items WHERE shop_id = p_shop;
  INSERT INTO game.shop_items (shop_id, card_def_id, price, buyback, daily_limit)
  SELECT p_shop, (i ->> 'cardId')::uuid, (i ->> 'price')::int, (i ->> 'buyback')::int,
         (i ->> 'dailyLimit')::int
  FROM jsonb_array_elements(p_items) i;

  IF EXISTS (SELECT 1 FROM game.shop_items i JOIN game.card_defs d ON d.id = i.card_def_id
             WHERE i.shop_id = p_shop
               AND (d.season_id <> sid OR d.kind = 'key'
                    OR (d.kind = 'skin' AND i.buyback IS NOT NULL))) THEN
    RAISE EXCEPTION 'GI:bad_stock';
  END IF;
  IF EXISTS (
    SELECT 1 FROM game.shop_items i
    JOIN game.shops s ON s.id = i.shop_id AND s.season_id = sid
    GROUP BY i.card_def_id HAVING max(i.buyback) > min(i.price)
  ) THEN
    RAISE EXCEPTION 'GI:shop_arbitrage';
  END IF;
END $$;

-- Creates or updates a shop with its stock in one transaction.
CREATE FUNCTION game.save_shop(
  p_id UUID, p_name TEXT, p_geometry TEXT, p_season UUID, p_greeting TEXT, p_open BOOLEAN,
  p_items JSONB
) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO game.shops (id, season_id, name, greeting, area, open)
  VALUES (p_id, p_season, p_name, p_greeting,
          ST_Multi(ST_GeomFromGeoJSON(p_geometry))::geography, p_open)
  ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, greeting = EXCLUDED.greeting,
    area = EXCLUDED.area, open = EXCLUDED.open;
  PERFORM game.set_shop_items(p_id, p_items);
END $$;

-- One shop trade. p_unit is the price the player saw: if it changed, nothing happens.
-- Bought copies go to the Binder and sold copies come from it, so a frozen Deck or an
-- open trade is never touched. Returns the player's new balance.
CREATE FUNCTION game.shop_trade(
  p_user UUID, p_shop UUID, p_card_def UUID, p_side TEXT, p_qty INT, p_unit INT
) RETURNS BIGINT LANGUAGE plpgsql AS $$
DECLARE
  s game.shops;
  i game.shop_items;
  p game.players;
  unit INT;
  have INT;
  today INT;
  total BIGINT;
  balance BIGINT;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'GI:bad_qty';
  END IF;
  SELECT * INTO s FROM game.shops WHERE id = p_shop AND open;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'GI:shop_not_found';
  END IF;
  PERFORM game.ensure_player(p_user, s.season_id);
  p := game.lock_player(p_user, s.season_id);

  SELECT * INTO i FROM game.shop_items WHERE shop_id = p_shop AND card_def_id = p_card_def FOR SHARE;
  unit := CASE p_side WHEN 'buy' THEN i.price WHEN 'sell' THEN i.buyback END;
  IF unit IS NULL THEN
    RAISE EXCEPTION 'GI:not_stocked';
  END IF;
  IF unit IS DISTINCT FROM p_unit THEN
    RAISE EXCEPTION 'GI:price_changed';
  END IF;
  total := unit::bigint * p_qty;

  IF p_side = 'buy' THEN
    IF p.currency < total THEN
      RAISE EXCEPTION 'GI:not_enough_currency';
    END IF;
    IF i.daily_limit IS NOT NULL THEN
      SELECT COALESCE(sum(qty), 0) INTO today FROM game.shop_trades
      WHERE user_id = p_user AND shop_id = p_shop AND card_def_id = p_card_def AND side = 'buy'
        AND ts >= date_trunc('day', now() AT TIME ZONE 'America/Chicago')
                  AT TIME ZONE 'America/Chicago';
      IF today + p_qty > i.daily_limit THEN
        RAISE EXCEPTION 'GI:shop_limit';
      END IF;
    END IF;
    PERFORM game.grant_stack(p_user, p_card_def, p_qty, 'shop', 'shop', p_shop::text, NULL);
    total := -total;
  ELSE
    SELECT qty INTO have FROM game.stacks
    WHERE user_id = p_user AND season_id = s.season_id AND card_def_id = p_card_def
      AND zone = 'binder' FOR UPDATE;
    IF have IS NULL OR have < p_qty THEN
      RAISE EXCEPTION 'GI:not_enough';
    END IF;
    IF have = p_qty THEN
      DELETE FROM game.stacks
      WHERE user_id = p_user AND season_id = s.season_id AND card_def_id = p_card_def
        AND zone = 'binder';
    ELSE
      UPDATE game.stacks SET qty = qty - p_qty
      WHERE user_id = p_user AND season_id = s.season_id AND card_def_id = p_card_def
        AND zone = 'binder';
    END IF;
    INSERT INTO game.ledger (season_id, op, card_def_id, qty, from_user, via, ref_type, ref_id)
    VALUES (s.season_id, 'burn', p_card_def, p_qty, p_user, 'shop', 'shop', p_shop::text);
  END IF;

  UPDATE game.players SET currency = currency + total
  WHERE user_id = p_user AND season_id = s.season_id RETURNING currency INTO balance;
  INSERT INTO game.shop_trades (season_id, shop_id, user_id, card_def_id, side, qty, unit_price)
  VALUES (s.season_id, p_shop, p_user, p_card_def, p_side, p_qty, unit);
  RETURN balance;
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.shop_trade(UUID, UUID, UUID, TEXT, INT, INT);
DROP FUNCTION IF EXISTS game.save_shop(UUID, TEXT, TEXT, UUID, TEXT, BOOLEAN, JSONB);
DROP FUNCTION IF EXISTS game.set_shop_items(UUID, JSONB);
DROP TABLE IF EXISTS game.shop_trades;
DROP TABLE IF EXISTS game.shop_items;
DROP TABLE IF EXISTS game.shops;
-- Without the gate an event challenge would be open all the time: pause it instead.
UPDATE game.challenges SET status = 'paused' WHERE event_id IS NOT NULL AND status = 'live';
ALTER TABLE game.challenges DROP COLUMN IF EXISTS event_id;
DROP FUNCTION IF EXISTS game.event_live(game.events);
DROP TABLE IF EXISTS game.events;

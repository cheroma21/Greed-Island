-- migrate:up
-- Phase 5c: in-person trades. Deck items only, both players spend a trade card, the swap
-- is all-or-nothing, received Key cards are trade-locked for 24 hours, no currency.

CREATE TABLE game.trades (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id    UUID NOT NULL REFERENCES game.seasons (id) ON DELETE CASCADE,
  a_user       UUID NOT NULL,
  b_user       UUID NOT NULL,
  -- { keys: [instanceId], commons: [{ cardId, qty }] }
  a_offer      JSONB NOT NULL DEFAULT '{"keys":[],"commons":[]}'::jsonb,
  b_offer      JSONB NOT NULL DEFAULT '{"keys":[],"commons":[]}'::jsonb,
  a_confirmed  BOOLEAN NOT NULL DEFAULT false,
  b_confirmed  BOOLEAN NOT NULL DEFAULT false,
  -- Bumped on every change; confirming names the version you looked at.
  version      INT NOT NULL DEFAULT 1,
  status       TEXT NOT NULL DEFAULT 'open'
               CHECK (status IN ('open', 'completed', 'cancelled', 'expired')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- An idle trade closes itself.
  expires_at   TIMESTAMPTZ NOT NULL,
  closed_at    TIMESTAMPTZ,
  CHECK (a_user <> b_user)
);
CREATE INDEX trades_a_open ON game.trades (a_user) WHERE status = 'open';
CREATE INDEX trades_b_open ON game.trades (b_user) WHERE status = 'open';

-- Closes the players' idle trades.
CREATE FUNCTION game.expire_trades(p_user UUID) RETURNS void
LANGUAGE sql AS $$
  UPDATE game.trades SET status = 'expired', closed_at = expires_at
  WHERE status = 'open' AND expires_at <= now() AND (a_user = p_user OR b_user = p_user);
$$;

-- Opens a trade between two players, neither of whom has another open trade. Both
-- players are locked (in id order) so two simultaneous opens can't both succeed.
CREATE FUNCTION game.open_trade(p_a UUID, p_b UUID, p_season UUID, p_idle_minutes INT)
RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  u UUID;
  tid UUID;
BEGIN
  PERFORM game.ensure_player(p_a, p_season);
  PERFORM game.ensure_player(p_b, p_season);
  FOR u IN SELECT x FROM unnest(ARRAY[p_a, p_b]) x ORDER BY x LOOP
    PERFORM game.lock_player(u, p_season);
    PERFORM game.expire_trades(u);
  END LOOP;
  IF EXISTS (SELECT 1 FROM game.trades WHERE status = 'open'
             AND (a_user IN (p_a, p_b) OR b_user IN (p_a, p_b))) THEN
    RAISE EXCEPTION 'GI:in_trade';
  END IF;
  INSERT INTO game.trades (season_id, a_user, b_user, expires_at)
  VALUES (p_season, p_a, p_b, now() + make_interval(mins => p_idle_minutes))
  RETURNING id INTO tid;
  RETURN tid;
END $$;

-- Moves Common copies from one player's Deck to another's Binder, with a ledger row.
CREATE FUNCTION game.transfer_stack(
  p_from UUID, p_to UUID, p_season UUID, p_card_def UUID, p_qty INT, p_ref_type TEXT, p_ref_id TEXT
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  have INT;
BEGIN
  IF p_qty IS NULL OR p_qty <= 0 THEN
    RAISE EXCEPTION 'GI:bad_qty';
  END IF;
  SELECT qty INTO have FROM game.stacks
  WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck'
  FOR UPDATE;
  IF have IS NULL OR have < p_qty THEN
    RAISE EXCEPTION 'GI:not_enough';
  END IF;
  IF have = p_qty THEN
    DELETE FROM game.stacks
    WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck';
  ELSE
    UPDATE game.stacks SET qty = qty - p_qty
    WHERE user_id = p_from AND season_id = p_season AND card_def_id = p_card_def AND zone = 'deck';
  END IF;
  INSERT INTO game.stacks (user_id, season_id, card_def_id, zone, qty)
  VALUES (p_to, p_season, p_card_def, 'binder', p_qty)
  ON CONFLICT (user_id, season_id, card_def_id, zone) DO UPDATE SET qty = game.stacks.qty + EXCLUDED.qty;
  INSERT INTO game.ledger (season_id, op, card_def_id, qty, from_user, to_user, via, ref_type, ref_id)
  VALUES (p_season, 'transfer', p_card_def, p_qty, p_from, p_to, 'trade', p_ref_type, p_ref_id);
END $$;

-- Moves a Key card copy from one player's Deck to another's Binder and trade-locks it.
CREATE FUNCTION game.transfer_key_card(
  p_from UUID, p_to UUID, p_season UUID, p_instance UUID, p_lock INTERVAL, p_ref_id TEXT
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  i game.card_instances;
BEGIN
  SELECT * INTO i FROM game.card_instances WHERE id = p_instance FOR UPDATE;
  IF NOT FOUND OR i.owner_user_id IS DISTINCT FROM p_from OR i.season_id <> p_season THEN
    RAISE EXCEPTION 'GI:not_owner';
  END IF;
  IF i.zone <> 'deck' THEN
    RAISE EXCEPTION 'GI:not_in_deck';
  END IF;
  IF i.trade_locked_until IS NOT NULL AND i.trade_locked_until > now() THEN
    RAISE EXCEPTION 'GI:trade_locked';
  END IF;
  UPDATE game.card_instances
  SET owner_user_id = p_to, zone = 'binder', acquired_via = 'trade', acquired_at = now(),
      trade_locked_until = now() + p_lock
  WHERE id = i.id;
  INSERT INTO game.ledger (season_id, op, card_def_id, card_instance_id, qty, from_user, to_user,
                           via, ref_type, ref_id)
  VALUES (p_season, 'transfer', i.card_def_id, i.id, 1, p_from, p_to, 'trade', 'trade', p_ref_id);
END $$;

-- Spends one trade card from the player's Deck.
CREATE FUNCTION game.spend_trade_card(p_user UUID, p_season UUID, p_ref_id TEXT)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  card UUID;
BEGIN
  SELECT s.card_def_id INTO card FROM game.stacks s
  JOIN game.card_defs d ON d.id = s.card_def_id
  WHERE s.user_id = p_user AND s.season_id = p_season AND s.zone = 'deck' AND d.kind = 'trade'
  ORDER BY s.card_def_id LIMIT 1;
  IF card IS NULL THEN
    RAISE EXCEPTION 'GI:no_trade_card';
  END IF;
  PERFORM game.consume_stack(p_user, p_season, card, 1, 'trade', p_ref_id);
END $$;

-- Executes a trade both players confirmed at p_version, in one transaction: spends a
-- trade card from each, then moves every offered item into the other player's Binder.
-- Anything no longer in the Deck (or trade-locked) fails the whole trade.
-- Returns { aDistinct, bDistinct }: distinct Key numbers #1-99 each now owns.
CREATE FUNCTION game.execute_trade(p_trade UUID, p_version INT, p_lock INTERVAL) RETURNS JSONB
LANGUAGE plpgsql AS $$
DECLARE
  t game.trades;
  u UUID;
  k TEXT;
  c JSONB;
  side RECORD;
BEGIN
  SELECT * INTO t FROM game.trades WHERE id = p_trade FOR UPDATE;
  IF NOT FOUND OR t.status <> 'open' OR t.expires_at <= now() THEN
    RAISE EXCEPTION 'GI:trade_closed';
  END IF;
  IF t.version <> p_version OR NOT (t.a_confirmed AND t.b_confirmed) THEN
    RAISE EXCEPTION 'GI:trade_conflict';
  END IF;
  IF jsonb_array_length(t.a_offer -> 'keys') + jsonb_array_length(t.a_offer -> 'commons')
     + jsonb_array_length(t.b_offer -> 'keys') + jsonb_array_length(t.b_offer -> 'commons') = 0 THEN
    RAISE EXCEPTION 'GI:empty_trade';
  END IF;

  FOR u IN SELECT x FROM unnest(ARRAY[t.a_user, t.b_user]) x ORDER BY x LOOP
    IF (game.lock_player(u, t.season_id)).deck_frozen THEN
      RAISE EXCEPTION 'GI:deck_frozen';
    END IF;
  END LOOP;

  PERFORM game.spend_trade_card(t.a_user, t.season_id, t.id::text);
  PERFORM game.spend_trade_card(t.b_user, t.season_id, t.id::text);

  FOR side IN
    SELECT t.a_user AS giver, t.b_user AS taker, t.a_offer AS offer
    UNION ALL
    SELECT t.b_user, t.a_user, t.b_offer
  LOOP
    FOR k IN SELECT jsonb_array_elements_text(side.offer -> 'keys') LOOP
      PERFORM game.transfer_key_card(side.giver, side.taker, t.season_id, k::uuid, p_lock, t.id::text);
    END LOOP;
    FOR c IN SELECT * FROM jsonb_array_elements(side.offer -> 'commons') LOOP
      PERFORM game.transfer_stack(side.giver, side.taker, t.season_id, (c ->> 'cardId')::uuid,
                                  (c ->> 'qty')::int, 'trade', t.id::text);
    END LOOP;
  END LOOP;

  UPDATE game.trades SET status = 'completed', closed_at = now(), updated_at = now()
  WHERE id = t.id;

  RETURN jsonb_build_object(
    'aDistinct', (SELECT count(DISTINCT d.number) FROM game.card_instances i
                  JOIN game.card_defs d ON d.id = i.card_def_id
                  WHERE i.owner_user_id = t.a_user AND i.season_id = t.season_id
                    AND d.number BETWEEN 1 AND 99),
    'bDistinct', (SELECT count(DISTINCT d.number) FROM game.card_instances i
                  JOIN game.card_defs d ON d.id = i.card_def_id
                  WHERE i.owner_user_id = t.b_user AND i.season_id = t.season_id
                    AND d.number BETWEEN 1 AND 99));
END $$;

-- migrate:down
DROP FUNCTION IF EXISTS game.execute_trade(UUID, INT, INTERVAL);
DROP FUNCTION IF EXISTS game.spend_trade_card(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS game.transfer_key_card(UUID, UUID, UUID, UUID, INTERVAL, TEXT);
DROP FUNCTION IF EXISTS game.transfer_stack(UUID, UUID, UUID, UUID, INT, TEXT, TEXT);
DROP FUNCTION IF EXISTS game.open_trade(UUID, UUID, UUID, INT);
DROP FUNCTION IF EXISTS game.expire_trades(UUID);
DROP TABLE IF EXISTS game.trades;

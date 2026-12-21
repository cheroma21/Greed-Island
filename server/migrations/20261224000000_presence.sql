-- migrate:up
-- Phase 5: presence. Ghost mode, BLE proximity tokens and sightings, player reports.

-- Ghost mode hides a player from friends' maps, the nearby list and heat zones.
ALTER TABLE game.accounts ADD COLUMN ghost BOOLEAN NOT NULL DEFAULT false;

-- Short-lived tokens a device advertises over Bluetooth. Only the server can map a
-- token back to a player, and only while it is valid.
CREATE TABLE game.ble_tokens (
  token      TEXT PRIMARY KEY CHECK (token ~ '^[0-9a-z]{8}$'),
  user_id    UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  issued_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ble_tokens_user ON game.ble_tokens (user_id, issued_at DESC);
CREATE INDEX ble_tokens_expiry ON game.ble_tokens (expires_at);

-- The latest time each device saw another. A proximity proof needs both directions.
CREATE TABLE game.sightings (
  observer   UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  observed   UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  seen_at    TIMESTAMPTZ NOT NULL,
  rssi       INT,
  distance_m REAL,
  PRIMARY KEY (observer, observed),
  CHECK (observer <> observed)
);
CREATE INDEX sightings_observed ON game.sightings (observed, seen_at DESC);

-- Player reports land in the Game Master review queue.
CREATE TABLE game.reports (
  id          BIGSERIAL PRIMARY KEY,
  reporter    UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  target      UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  reason      TEXT NOT NULL
              CHECK (reason IN ('harassment', 'cheating', 'unsafe', 'inappropriate_name', 'other')),
  note        TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolution  TEXT,
  resolved_by UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  CHECK (reporter <> target)
);
CREATE INDEX reports_open ON game.reports (created_at DESC) WHERE status = 'open';
CREATE INDEX reports_reporter ON game.reports (reporter, created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS game.reports;
DROP TABLE IF EXISTS game.sightings;
DROP TABLE IF EXISTS game.ble_tokens;
ALTER TABLE game.accounts DROP COLUMN IF EXISTS ghost;

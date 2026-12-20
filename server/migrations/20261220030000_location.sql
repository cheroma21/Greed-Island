-- migrate:up
-- Raw location samples. Retention: 30 days (cleanup job arrives with the cron work).
CREATE TABLE game.location_samples (
  user_id        UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  ts             TIMESTAMPTZ NOT NULL,
  point          GEOGRAPHY (POINT, 4326) NOT NULL,
  accuracy       REAL NOT NULL,
  reported_speed REAL,
  simulated      BOOLEAN NOT NULL DEFAULT false,
  accessory      BOOLEAN NOT NULL DEFAULT false,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, ts)
);
CREATE INDEX location_samples_received ON game.location_samples (received_at);

-- Latest known position and speed-lock state per player.
CREATE TABLE game.location_state (
  user_id            UUID PRIMARY KEY REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  last_point         GEOGRAPHY (POINT, 4326) NOT NULL,
  last_accuracy      REAL NOT NULL,
  last_ts            TIMESTAMPTZ NOT NULL,
  speed_locked_until TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX location_state_point ON game.location_state USING GIST (last_point);

-- Anti-cheat signals feed the Game Master review queue. Never shown to players.
CREATE TABLE game.anticheat_signals (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  severity    TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  observed_at TIMESTAMPTZ NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX anticheat_signals_user ON game.anticheat_signals (user_id, created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS game.anticheat_signals;
DROP TABLE IF EXISTS game.location_state;
DROP TABLE IF EXISTS game.location_samples;

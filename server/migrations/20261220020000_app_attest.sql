-- migrate:up
CREATE TABLE game.attest_challenges (
  challenge  TEXT PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ
);
CREATE INDEX attest_challenges_expiry ON game.attest_challenges (expires_at);

-- One row per App Attest key (one per app install).
CREATE TABLE game.app_attest_keys (
  key_id         TEXT PRIMARY KEY,
  user_id        UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  public_key_pem TEXT NOT NULL,
  sign_count     BIGINT NOT NULL DEFAULT 0,
  environment    TEXT NOT NULL CHECK (environment IN ('development', 'production')),
  receipt        TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at   TIMESTAMPTZ,
  revoked_at     TIMESTAMPTZ
);
CREATE INDEX app_attest_keys_user ON game.app_attest_keys (user_id);

-- migrate:down
DROP TABLE IF EXISTS game.app_attest_keys;
DROP TABLE IF EXISTS game.attest_challenges;

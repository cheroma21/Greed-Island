-- migrate:up
-- One game account per Nakama user. Phone numbers are stored only as an HMAC hash.
CREATE TABLE game.accounts (
  user_id           UUID PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  auth_provider     TEXT NOT NULL,
  phone_hash        TEXT UNIQUE,
  phone_verified_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((phone_hash IS NULL) = (phone_verified_at IS NULL))
);

-- The SMS provider owns the code itself; this tracks attempts, expiry and rate limits.
CREATE TABLE game.phone_verifications (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES game.accounts (user_id) ON DELETE CASCADE,
  phone_hash  TEXT NOT NULL,
  attempts    INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX phone_verifications_user ON game.phone_verifications (user_id, created_at DESC);
CREATE INDEX phone_verifications_phone ON game.phone_verifications (phone_hash, created_at DESC);

-- migrate:down
DROP TABLE IF EXISTS game.phone_verifications;
DROP TABLE IF EXISTS game.accounts;

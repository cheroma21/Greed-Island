-- migrate:up
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE SCHEMA IF NOT EXISTS game;

-- A season scopes every card, challenge and quiz question (see docs/ARCHITECTURE.md §3).
CREATE TABLE game.seasons (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'live', 'post_win', 'archived')),
  started_at     TIMESTAMPTZ,
  winner_user_id UUID,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- At most one live season at a time.
CREATE UNIQUE INDEX seasons_one_live ON game.seasons ((status)) WHERE status = 'live';

-- migrate:down
DROP TABLE IF EXISTS game.seasons;

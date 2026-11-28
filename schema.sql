-- Core — engine schema (D1 / SQLite)

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT UNIQUE,
  username      TEXT UNIQUE,
  display_name  TEXT,
  avatar_url    TEXT,
  password_hash TEXT,
  provider      TEXT NOT NULL DEFAULT 'local',
  provider_sub  TEXT,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider
  ON users(provider, provider_sub);

CREATE TABLE IF NOT EXISTS searches (
  user_id TEXT NOT NULL,
  at      INTEGER NOT NULL,
  q       TEXT NOT NULL,
  kind    TEXT,
  PRIMARY KEY (user_id, at, q)
);

CREATE INDEX IF NOT EXISTS idx_searches_at ON searches(at);

// Core — engine schema.
//
// The tables are created on the first request, so a brand new D1 database
// works with no manual step (no wrangler command, no SQL console). Every
// statement is IF NOT EXISTS, so it is a no-op on an existing database.
//
// Kept in sync with schema.sql, which is the readable copy.

const DDL = [
  `CREATE TABLE IF NOT EXISTS users (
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
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_provider
    ON users(provider, provider_sub)`,
  `CREATE TABLE IF NOT EXISTS searches (
    user_id TEXT NOT NULL,
    at      INTEGER NOT NULL,
    q       TEXT NOT NULL,
    kind    TEXT,
    PRIMARY KEY (user_id, at, q)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_searches_at ON searches(at)`,
];

let ready = null;

// Runs once per isolate. A failure resets the flag so the next request retries.
export function ensureSchema(env) {
  if (ready) return ready;
  ready = env.d1
    .batch(DDL.map((sql) => env.d1.prepare(sql)))
    .then(() => true)
    .catch((err) => {
      ready = null;
      throw err;
    });
  return ready;
}

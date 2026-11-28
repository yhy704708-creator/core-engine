# Core — engine

Backend for Core. A single Cloudflare Worker with **D1** and **KV**, built so that
the free tier is not just enough, it is barely touched.

Interface lives in the sibling repo `core-interface` (static, Cloudflare Pages).
This repo is the engine only.

---

## Why there is no api subdomain

A Worker cannot take a custom domain or subdomain of `core.kz.ci` without a real
domain pointed at Cloudflare, and we are not paying for one yet. So the engine
runs on its own free `*.workers.dev` hostname.

That makes every call cross-origin, and browsers now drop third-party cookies.
So there are **no cookies at all**. Sign-in returns a bearer token, the interface
keeps it and sends `Authorization: Bearer <token>` on each call. CORS is an
explicit origin allowlist in `wrangler.toml`, so the domain can change without
touching code.

---

## Cost model

| Rule | Where it lives |
| --- | --- |
| Visitors never hit the engine | every `/v1/*` data route requires a session |
| No daily request cap per user | sync is every 8h, not per action |
| One request per interval, both directions | `POST /v1/sync` sends queued searches **and** returns profile + history |
| Hot reads never touch D1 | profile and rolling history are cached in KV |
| Writes are batched | one D1 batch per sync, never per keystroke |
| History is small and disposable | labels cut to 80 chars, kind to 16, max 300 rows, 5 day window |
| Old rows disappear on their own | KV TTL + daily cron prune of D1 |

A signed-in user costs roughly **3 requests a day** and a handful of D1 rows.
A visitor costs zero.

---

## Deploy

The KV namespace id and the D1 database id are already in `wrangler.toml`, so
there is nothing to create. The bindings stay `kv` and `d1`.

```bash
npx wrangler login

# once, creates the tables in the remote database
npx wrangler d1 execute d1 --remote --file=./schema.sql

# every deploy
npx wrangler deploy
```

If `wrangler d1 execute d1` cannot find the database, the name in the dashboard
is not `core-engine-db`; run it with the real name, or fix `database_name` in
`wrangler.toml` to match.

`ALLOWED_ORIGINS` in `wrangler.toml` is the CORS allowlist for the interface's
real host. Change it when the domain changes, then deploy again.

---

Optional Core Account bridge:

```bash
wrangler secret put CORE_ACCOUNT_VERIFY_URL      # where a Core Account token is verified
wrangler secret put CORE_ACCOUNT_SERVICE_TOKEN   # shared secret for /v1/core-account/profile
```

---

## Endpoints

| Method | Path | Auth | What it does |
| --- | --- | --- | --- |
| GET | `/` | none | service info, version, sync interval |
| GET | `/v1/health` | none | liveness |
| POST | `/v1/auth/register` | none | email + password sign up, returns token |
| POST | `/v1/auth/login` | none | email + password sign in, returns token |
| POST | `/v1/auth/core-account` | none | exchange a Core Account token for a Core session |
| POST | `/v1/auth/logout` | bearer | kill the session |
| GET | `/v1/me` | bearer | profile, sync interval, history window |
| POST | `/v1/sync` | bearer | heartbeat: send queued searches, get profile + history |
| GET | `/v1/history` | bearer | rolling history |
| DELETE | `/v1/history` | bearer | wipe history |
| GET | `/v1/core-account/profile` | service | Core Account pulls a user's summary |

Full request and response shapes: `docs/api.md`.

---

## Interface contract

The interface should:

1. Keep the token in `localStorage`, never a cookie.
2. Queue searches locally and flush them on the sync tick, not on every search.
3. Only start syncing after sign-in. Before that, stay completely local.
4. Send `Authorization: Bearer <token>` and expect `401` to mean "show sign in".

Sign-in UI is opened by Core Account once it exists. Until then the interface can
use `/v1/auth/register` and `/v1/auth/login` so the account page is real.

---

## Not built yet

- Core Account sign-in screen (waits on Core Account itself).
- Account page in the interface (`core account` app), showing avatar + name.
- Email verification, password reset, avatar upload.

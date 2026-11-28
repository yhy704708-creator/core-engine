# Core — engine API

Base URL: the worker's `*.workers.dev` host. All bodies are JSON. All responses
carry `ok`. Errors look like:

```json
{ "ok": false, "error": { "code": "bad_credentials", "message": "Wrong email or password." } }
```

Authenticated calls send `Authorization: Bearer <token>`.

---

## POST /v1/auth/register

```json
{ "email": "a@b.com", "password": "at least 8", "username": "hamada", "name": "Hamada" }
```

`201` with `{ ok, user, token, expires_in, sync_interval_hours }`.

Codes: `bad_email`, `weak_password`, `bad_username`, `taken`.

## POST /v1/auth/login

```json
{ "email": "a@b.com", "password": "..." }
```

`200` with the same shape as register. Code: `bad_credentials`.

## POST /v1/auth/core-account

```json
{ "token": "<Core Account token>" }
```

The engine verifies it against `CORE_ACCOUNT_VERIFY_URL`, reads
`sub | id | user_id`, `username`, `name | display_name`, `picture | avatar_url`,
upserts the user by `(provider, provider_sub)` and returns a Core session.

`501 core_account_not_configured` until the bridge secrets are set.

## POST /v1/auth/logout

Kills the bearer token. `{ ok: true }`.

---

## GET /v1/me

```json
{ "ok": true, "user": {...}, "sync_interval_hours": 8, "history_days": 5 }
```

## POST /v1/sync

The only call a signed-in browser needs on a schedule.

```json
{ "searches": [ { "q": "kuwait weather", "k": "weather", "t": 1795000000 } ] }
```

`q` is required and cut to 80 chars, `k` to 16, `t` defaults to now. Returns:

```json
{
  "ok": true,
  "user": {...},
  "history": [ { "q": "...", "k": "...", "t": 1795000000 } ],
  "stored": 3,
  "history_days": 5,
  "sync_interval_hours": 8,
  "next_sync_at": 1795028800
}
```

`history` is newest first, already pruned to the rolling window.

## GET /v1/history

`{ ok: true, history: [...], history_days: 5 }`

## DELETE /v1/history

Wipes KV and D1 rows for the user. `{ ok: true, history: [] }`.

---

## GET /v1/core-account/profile

Service to service. Header `X-Core-Service: <CORE_ACCOUNT_SERVICE_TOKEN>`.
Query: `?user_id=...` or `?email=...`.

```json
{
  "ok": true,
  "user": {...},
  "history_days": 5,
  "history": [...],
  "last_seen_at": 1795000000
}
```

This is the link Core Account uses to pull a user's summaries.

---

## User object

```json
{
  "id": "u_ab12cd34ef56gh78",
  "email": "a@b.com",
  "username": "hamada",
  "name": "Hamada",
  "avatar": null,
  "provider": "local",
  "created_at": 1795000000
}
```

// Core — engine (backend)
//
// Cloudflare Worker. Bindings: kv (KV namespace), d1 (D1 database).
// Runs on the free workers.dev hostname, so it needs no subdomain of the site.
//
// Money rules baked into this file:
//   - Visitors never touch the engine. Every data route needs a session.
//   - A signed in browser talks to us once per sync interval (8h by default),
//     and that single call carries the queued searches and returns the profile.
//   - Hot reads come from KV; D1 is written in batches, never per keystroke.

import { json, fail, body, preflight, str } from './lib/http.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  dropSession,
  requireUser,
  exchangeCoreAccount,
  publicUser,
  cacheProfile,
} from './lib/auth.js';
import {
  readHistory,
  mergeHistory,
  persistToD1,
  clearHistory,
  pruneAll,
  ttlDays,
} from './lib/history.js';
import { now, uid } from './lib/store.js';
import { ensureSchema } from './lib/schema.js';
import {
  denied,
  findUser,
  readSettings,
  writeSettings,
  revokeSessions,
} from './lib/service.js';
import {
  authorizeUrl as caAuthorizeUrl,
  siteOf as caSiteOf,
  redirectFor as caRedirectFor,
  configured as caConfigured,
  exchangeCode as caExchangeCode,
  userinfo as caUserinfo,
  openState as caOpenState,
  takeState as caTakeState,
} from './lib/core-account.js';

const VERSION = '0.2.0';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

function syncHours(env) {
  const hours = Number(env.SYNC_INTERVAL_HOURS || 8);
  return hours > 0 ? hours : 8;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') return preflight(env, request);

    // First request on a fresh database creates the tables. Cheap no-op after that.
    try {
      await ensureSchema(env);
    } catch (err) {
      console.error('schema init failed', err && err.message);
    }

    try {
      if (path === '/' && method === 'GET') {
        return json(env, request, {
          ok: true,
          service: 'core-engine',
          version: VERSION,
          sync_interval_hours: syncHours(env),
          history_days: ttlDays(env),
        });
      }

      if (path === '/v1/health' && method === 'GET') {
        return json(env, request, { ok: true, time: now() });
      }

      if (path === '/v1/auth/register' && method === 'POST') return register(request, env);
      if (path === '/v1/auth/login' && method === 'POST') return login(request, env);
      if (path === '/v1/auth/core-account/start' && method === 'POST') return coreAccountStart(request, env);
      if (path === '/v1/auth/core-account/exchange' && method === 'POST') return coreAccountExchange(request, env);
      if (path === '/v1/auth/core-account' && method === 'POST') return coreAccount(request, env);
      if (path === '/v1/auth/logout' && method === 'POST') return logout(request, env);

      if (path === '/v1/me' && method === 'GET') return me(request, env);
      if (path === '/v1/sync' && method === 'POST') return sync(request, env);
      if (path === '/v1/history/sync' && method === 'POST') return sync(request, env);

      if (path === '/v1/history' && method === 'GET') return historyGet(request, env);
      if (path === '/v1/history' && method === 'DELETE') return historyClear(request, env);

      // Core Account -> Core. Service key, never a browser session.
      if (path === '/v1/core-account/profile' && method === 'GET') return serviceProfile(request, env);
      if (path === '/v1/core-account/state' && method === 'GET') return serviceState(request, env);
      if (path === '/v1/core-account/history' && method === 'GET') return serviceHistory(request, env);
      if (path === '/v1/core-account/history' && method === 'DELETE') return serviceHistoryClear(request, env);
      if (path === '/v1/core-account/settings' && method === 'GET') return serviceSettingsGet(request, env);
      if (path === '/v1/core-account/settings' && (method === 'PUT' || method === 'POST')) return serviceSettingsPut(request, env);
      if (path === '/v1/core-account/revoke' && method === 'POST') return serviceRevoke(request, env);

      // Core Account -> Core Search. Same bridge, its own history and settings.
      if (path === '/v1/core-search/profile' && method === 'GET') return serviceProfile(request, env, 'cs');
      if (path === '/v1/core-search/state' && method === 'GET') return serviceState(request, env, 'cs');
      if (path === '/v1/core-search/history' && method === 'GET') return serviceHistory(request, env, 'cs');
      if (path === '/v1/core-search/history' && method === 'DELETE') return serviceHistoryClear(request, env, 'cs');
      if (path === '/v1/core-search/settings' && method === 'GET') return serviceSettingsGet(request, env, 'cs');
      if (path === '/v1/core-search/settings' && (method === 'PUT' || method === 'POST')) return serviceSettingsPut(request, env, 'cs');
      if (path === '/v1/core-search/revoke' && method === 'POST') return serviceRevoke(request, env, 'cs');


      return fail(env, request, 404, 'not_found', 'No such route.');
    } catch (err) {
      return fail(env, request, 500, 'engine_error', String(err && err.message ? err.message : err));
    }
  },

  async scheduled(event, env, ctx) {
    try {
      await ensureSchema(env);
    } catch (err) {
      console.error('schema init failed', err && err.message);
    }
    ctx.waitUntil(pruneAll(env));
  },
};

// --- accounts -----------------------------------------------------------

async function register(request, env) {
  const data = await body(request);
  const email = str(data.email, 200).toLowerCase();
  const password = str(data.password, 200);
  const username = str(data.username, 32).toLowerCase();
  const displayName = str(data.name || data.display_name, 60) || username || email.split('@')[0];

  if (!EMAIL_RE.test(email)) return fail(env, request, 400, 'bad_email', 'That email looks wrong.');
  if (password.length < 8) return fail(env, request, 400, 'weak_password', 'Use at least 8 characters.');
  if (!USERNAME_RE.test(username)) {
    return fail(env, request, 400, 'bad_username', 'Username: 3-32 chars, a-z 0-9 . _ -');
  }

  const clash = await env.d1
    .prepare('SELECT id FROM users WHERE email = ? OR username = ?')
    .bind(email, username)
    .first();
  if (clash) return fail(env, request, 409, 'taken', 'That email or username is already used.');

  const id = uid('u_');
  const ts = now();
  await env.d1
    .prepare(
      `INSERT INTO users (id, email, username, display_name, avatar_url, password_hash, provider, provider_sub, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, NULL, ?, 'local', NULL, ?, ?)`,
    )
    .bind(id, email, username, displayName, await hashPassword(password), ts, ts)
    .run();

  const user = { id, email, username, name: displayName, avatar: null, provider: 'local', created_at: ts };
  await cacheProfile(env, user);
  const session = await createSession(env, id);
  return json(env, request, { ok: true, user, ...session, sync_interval_hours: syncHours(env) }, 201);
}

async function login(request, env) {
  const data = await body(request);
  const email = str(data.email, 200).toLowerCase();
  const password = str(data.password, 200);
  if (!email || !password) return fail(env, request, 400, 'missing_fields', 'Email and password are required.');

  const row = await env.d1.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  if (!row || !row.password_hash) return fail(env, request, 401, 'bad_credentials', 'Wrong email or password.');
  if (!(await verifyPassword(password, row.password_hash))) {
    return fail(env, request, 401, 'bad_credentials', 'Wrong email or password.');
  }

  await touch(env, row.id);
  const user = publicUser(row);
  await cacheProfile(env, user);
  const session = await createSession(env, row.id);
  return json(env, request, { ok: true, user, ...session, sync_interval_hours: syncHours(env) });
}

async function coreAccountStart(request, env) {
  const data = await body(request);
  const next = str(data.next, 500) || '/';
  if (!caConfigured(env, request)) {
    return fail(env, request, 501, 'core_account_not_configured', 'Core Account sign-in is not set up yet.');
  }
  const redirect = caRedirectFor(env, request);
  const site = caSiteOf(env, request);
  const state = await caOpenState(env, next, redirect, site);
  const prompt = data.prompt === 'none' ? 'none' : '';
  return json(env, request, { ok: true, url: caAuthorizeUrl(env, state, prompt, redirect, request) });
}

async function coreAccountExchange(request, env) {
  const data = await body(request);
  const code = str(data.code, 4000);
  const state = str(data.state, 200);
  if (!code) return fail(env, request, 400, 'missing_code', 'The sign in code is missing.');

  const saved = await caTakeState(env, state);
  if (!saved) return fail(env, request, 400, 'bad_state', 'That sign in link expired. Try again.');

  const exchanged = await caExchangeCode(env, code, saved.redirect, saved.site || request);
  if (exchanged.error) {
    const status = exchanged.error === 'core_account_not_configured' ? 501 : 401;
    return fail(env, request, status, exchanged.error, 'Core Account rejected that sign in.');
  }

  const profile = await caUserinfo(env, exchanged.token);
  if (profile.error) {
    return fail(env, request, 401, profile.error, 'Could not read that account.');
  }

  return signInProfile(env, request, profile, { next: saved.next || '/' });
}

async function coreAccount(request, env) {
  const data = await body(request);
  const raw = str(data.token, 4000);
  if (!raw) return fail(env, request, 400, 'missing_token', 'Core Account token is required.');

  const profile = await exchangeCoreAccount(env, raw);
  if (profile.error) {
    const status = profile.error === 'core_account_not_configured' ? 501 : 401;
    return fail(env, request, status, profile.error, 'Core Account sign-in is not available yet.');
  }

  return signInProfile(env, request, profile);
}

async function signInProfile(env, request, profile, extra) {
  const ts = now();
  let row = await env.d1
    .prepare('SELECT * FROM users WHERE provider = ? AND provider_sub = ?')
    .bind(profile.provider, profile.providerSub)
    .first();

  if (row) {
    await env.d1
      .prepare('UPDATE users SET display_name = ?, avatar_url = ?, email = COALESCE(email, ?), last_seen_at = ? WHERE id = ?')
      .bind(profile.displayName, profile.avatarUrl, profile.email, ts, row.id)
      .run();
    row = { ...row, display_name: profile.displayName, avatar_url: profile.avatarUrl, last_seen_at: ts };
  } else {
    let username = profile.username ? profile.username.toLowerCase() : null;
    if (username && !USERNAME_RE.test(username)) username = null;
    if (username) {
      const taken = await env.d1.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
      if (taken) username = null;
    }
    let email = profile.email;
    if (email) {
      const taken = await env.d1.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
      if (taken) email = null;
    }
    const id = uid('u_');
    await env.d1
      .prepare(
        `INSERT INTO users (id, email, username, display_name, avatar_url, password_hash, provider, provider_sub, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .bind(id, email, username, profile.displayName, profile.avatarUrl, profile.provider, profile.providerSub, ts, ts)
      .run();
    row = {
      id,
      email,
      username,
      display_name: profile.displayName,
      avatar_url: profile.avatarUrl,
      provider: profile.provider,
      created_at: ts,
      last_seen_at: ts,
    };
  }

  const user = publicUser(row);
  await cacheProfile(env, user);
  const session = await createSession(env, row.id);
  return json(env, request, { ok: true, user, ...session, sync_interval_hours: syncHours(env), ...(extra || {}) });
}

async function logout(request, env) {
  await dropSession(env, request);
  return json(env, request, { ok: true });
}

async function touch(env, userId) {
  const key = `t:${userId}`;
  const ts = now();
  const gap = syncHours(env) * 3600;
  const last = await env.kv.get(key);
  if (!last || ts - Number(last) >= gap) {
    await env.kv.put(key, String(ts), { expirationTtl: 30 * 86400 });
    await env.d1.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(ts, userId).run();
  }
}

// --- data ---------------------------------------------------------------

async function me(request, env) {
  const auth = await requireUser(env, request);
  if (auth.error) return fail(env, request, 401, auth.error, 'Sign in first.');
  return json(env, request, {
    ok: true,
    user: auth.user,
    sync_interval_hours: syncHours(env),
    history_days: ttlDays(env),
  });
}

// The one call a signed in browser makes per interval: identify, drop queued
// searches, get the rolling window back. One request, both directions.
function siteScope(env, request) {
  const origin = String(request.headers.get('Origin') || '').replace(/\/+$/, '');
  const sites = String(env.CORE_ACCOUNT_SITES || '')
    .split(',')
    .map((x) => x.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const search = sites.filter((x) => x !== 'https://core.kz.ci');
  return search.includes(origin) ? 'cs' : '';
}

async function sync(request, env) {
  const auth = await requireUser(env, request);
  if (auth.error) return fail(env, request, 401, auth.error, 'Sign in first.');
  const scope = siteScope(env, request);

  const data = await body(request);
  const queued = normalizeQueued(data);
  const days = ttlDays(env);

  // Safe search travels with the sync, not with every search. The browser sends
  // its current mode and when it last changed; the newer side wins, so a change
  // made in Core Account lands on the next sync and a change made in the browser
  // lands on the server the same way.
  let stored = await readSettings(env, auth.user.id, scope);
  const incomingSettings = data && typeof data.settings === 'object' && data.settings ? data.settings : null;
  const incomingAt = Number(data && data.settings_at) || 0;
  if (incomingSettings && incomingAt > Number(stored.updated_at || 0)) {
    stored = await writeSettings(env, auth.user.id, { ...stored.settings, ...incomingSettings }, scope);
  }

  let list = await readHistory(env, auth.user.id, scope);
  let written = 0;
  if (queued.length) {
    const { merged, fresh } = await mergeHistory(env, auth.user.id, queued, scope);
    list = merged;
    written = await persistToD1(env, auth.user.id, fresh, scope);
  }

  await touch(env, auth.user.id);

  return json(env, request, {
    ok: true,
    user: auth.user,
    history: list,
    stored: written,
    history_days: days,
    settings: stored.settings,
    settings_updated_at: stored.updated_at,
    sync_interval_hours: syncHours(env),
    next_sync_at: now() + syncHours(env) * 3600,
  });
}

// The interface queues searches locally and flushes them here. Its entry shape
// is its own, so accept either spelling instead of forcing one.
function normalizeQueued(data) {
  const raw = Array.isArray(data && data.searches)
    ? data.searches
    : Array.isArray(data && data.entries)
      ? data.entries
      : [];
  const out = [];
  for (const item of raw.slice(0, 300)) {
    if (!item) continue;
    const label = item.q ?? item.query ?? item.text ?? item.title ?? item.label ?? item.term;
    if (!label) continue;
    const kind = item.kind ?? item.type ?? item.k;
    const at = Number(item.at ?? item.t ?? item.ts ?? item.time) || undefined;
    out.push({ q: String(label).slice(0, 4000), kind: kind ? String(kind).slice(0, 16) : null, at });
  }
  return out;
}

async function historyGet(request, env) {
  const auth = await requireUser(env, request);
  if (auth.error) return fail(env, request, 401, auth.error, 'Sign in first.');
  const list = await readHistory(env, auth.user.id);
  return json(env, request, { ok: true, history: list, history_days: ttlDays(env) });
}

async function historyClear(request, env) {
  const auth = await requireUser(env, request);
  if (auth.error) return fail(env, request, 401, auth.error, 'Sign in first.');
  await clearHistory(env, auth.user.id);
  return json(env, request, { ok: true, history: [] });
}

// --- Core Account service bridge ---------------------------------------
// Core Account is a server. It proves itself with X-Core-Service and names the
// user by their Core Account sub. Nothing here trusts the browser.

async function serviceUser(request, env, scope = '') {
  const bad = denied(env, request);
  if (bad) {
    const status = bad === 'not_configured' ? 501 : 403;
    const message = bad === 'not_configured' ? 'Core Account bridge is not configured.' : 'Bad service key.';
    return { error: fail(env, request, status, bad, message) };
  }
  const url = new URL(request.url);
  const row = await findUser(env, url);
  if (!row) return { error: fail(env, request, 404, 'not_found', 'No such user.') };
  return { row, url, id: scope ? scope + ':' + row.id : row.id };
}

async function serviceProfile(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  return json(env, request, {
    ok: true,
    user: publicUser(got.row),
    last_seen_at: got.row.last_seen_at,
    history_days: ttlDays(env),
  });
}

// One call for the account page: profile, settings and history together.
async function serviceState(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  const settings = await readSettings(env, got.id, scope);
  const list = await readHistory(env, got.id, scope);
  return json(env, request, {
    ok: true,
    user: publicUser(got.row),
    last_seen_at: got.row.last_seen_at,
    settings: settings.settings,
    settings_updated_at: settings.updated_at,
    history_days: ttlDays(env),
    history: list,
  });
}

async function serviceHistory(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  const asked = Number(got.url.searchParams.get('limit')) || 300;
  const limit = Math.min(Math.max(asked, 1), 300);
  const list = await readHistory(env, got.id, scope);
  return json(env, request, {
    ok: true,
    user_id: got.row.id,
    history_days: ttlDays(env),
    count: list.length,
    history: list.slice(0, limit),
  });
}

async function serviceHistoryClear(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  await clearHistory(env, got.id, scope);
  return json(env, request, { ok: true, cleared: true });
}

async function serviceSettingsGet(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  const settings = await readSettings(env, got.id, scope);
  return json(env, request, { ok: true, user_id: got.row.id, ...settings });
}

async function serviceSettingsPut(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  const data = await body(request);
  const incoming = data && typeof data.settings === 'object' ? data.settings : data;
  const saved = await writeSettings(env, got.id, incoming, scope);
  return json(env, request, { ok: true, user_id: got.row.id, ...saved });
}

async function serviceRevoke(request, env, scope = '') {
  const got = await serviceUser(request, env, scope);
  if (got.error) return got.error;
  const revoked = await revokeSessions(env, got.row.id);
  return json(env, request, { ok: true, user_id: got.row.id, revoked });
}

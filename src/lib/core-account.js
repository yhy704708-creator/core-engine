// Core — Core Account OAuth (authorization code flow).
//
// The client secret lives only here, as a Worker secret, never in the page.
// The browser gets a short code, hands it to the engine, and gets a session
// token back. Nothing about the account is trusted from the page.

const DEFAULT_BASE = 'https://core-account.yhy704708.workers.dev';
const DEFAULT_REDIRECT = 'https://core.kz.ci/auth/callback';
// Every Core site gets its own callback, so one sign in works across them all.
const DEFAULT_SITES = 'https://core.kz.ci,https://search.core.kz.ci';
// Core Search is its own Core Account app, so it has its own client id and secret.
const DEFAULT_SEARCH_SITES = 'https://search.core.kz.ci';
const STATE_TTL = 600;

function trim(value) {
  return String(value || '').replace(/\/+$/, '');
}

export function searchSites(env) {
  return String(env.CORE_SEARCH_SITES || DEFAULT_SEARCH_SITES)
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

// Which Core app is asking: 'core' or 'search'.
export function siteOf(env, request) {
  if (typeof request === 'string') return request === 'search' ? 'search' : 'core';
  const origin = String((request && request.headers && request.headers.get('Origin')) || '').replace(/\/+$/, '');
  return origin && searchSites(env).includes(origin) ? 'search' : 'core';
}

export function config(env, request) {
  const base = trim(env.CORE_ACCOUNT_BASE || DEFAULT_BASE);
  return {
    base,
    authorize: trim(env.CORE_ACCOUNT_AUTHORIZE_URL || base + '/oauth/authorize'),
    token: trim(env.CORE_ACCOUNT_TOKEN_URL || base + '/oauth/token'),
    userinfo: trim(env.CORE_ACCOUNT_VERIFY_URL || base + '/oauth/userinfo'),
    account: trim(env.CORE_ACCOUNT_ACCOUNT_URL || base + '/account'),
    site: siteOf(env, request),
    clientId: siteOf(env, request) === 'search' ? env.CORE_SEARCH_CLIENT_ID || '' : env.CORE_ACCOUNT_CLIENT_ID || '',
    clientSecret:
      siteOf(env, request) === 'search' ? env.CORE_SEARCH_CLIENT_SECRET || '' : env.CORE_ACCOUNT_CLIENT_SECRET || '',
    redirectUri: String(env.CORE_ACCOUNT_REDIRECT_URI || DEFAULT_REDIRECT),
  };
}

export function configured(env, request) {
  const c = config(env, request);
  return Boolean(c.clientId && c.clientSecret);
}

export function sites(env) {
  return String(env.CORE_ACCOUNT_SITES || DEFAULT_SITES)
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

// The callback belongs to whichever Core site asked, never to a fixed domain.
export function redirectFor(env, request) {
  const origin = String((request && request.headers && request.headers.get('Origin')) || '').replace(/\/+$/, '');
  if (origin && sites(env).includes(origin)) return origin + '/auth/callback';
  return String(env.CORE_ACCOUNT_REDIRECT_URI || DEFAULT_REDIRECT);
}

export function authorizeUrl(env, state, prompt, redirectUri, request) {
  const c = config(env, request);
  const q = new URLSearchParams({
    client_id: c.clientId,
    redirect_uri: redirectUri || c.redirectUri,
    state,
  });
  // prompt=none asks Core Account to answer without showing a page, which is
  // what a silent sign in needs.
  if (prompt) q.set('prompt', prompt);
  return c.authorize + '?' + q.toString();
}

// One time state, kept in KV so the callback cannot be replayed.
export async function openState(env, next, redirect, site) {
  const state = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  await env.kv.put(
    'oa:' + state,
    JSON.stringify({ next: next || '/', redirect: redirect || '', site: site || 'core' }),
    { expirationTtl: STATE_TTL },
  );
  return state;
}

export async function takeState(env, state) {
  if (!state) return null;
  const key = 'oa:' + state;
  const raw = await env.kv.get(key);
  if (!raw) return null;
  await env.kv.delete(key);
  try {
    return JSON.parse(raw);
  } catch {
    return { next: '/' };
  }
}

export async function exchangeCode(env, code, redirectUri, request) {
  const c = config(env, request);
  if (!configured(env, request)) return { error: 'core_account_not_configured' };

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: c.clientId,
    client_secret: c.clientSecret,
    redirect_uri: redirectUri || c.redirectUri,
    code,
  });

  let res;
  try {
    res = await fetch(c.token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
    });
  } catch {
    return { error: 'core_account_unreachable' };
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }

  if (!res.ok || data.error || !data.access_token) {
    return { error: data.error || 'core_account_rejected' };
  }
  return { token: data.access_token, expiresIn: data.expires_in || null };
}

export async function userinfo(env, rawToken) {
  const c = config(env);
  let res;
  try {
    res = await fetch(c.userinfo, {
      headers: { Authorization: 'Bearer ' + rawToken, Accept: 'application/json' },
    });
  } catch {
    return { error: 'core_account_unreachable' };
  }
  if (!res.ok) return { error: 'core_account_rejected' };

  let data = {};
  try {
    data = await res.json();
  } catch {
    return { error: 'core_account_bad_payload' };
  }

  const account = data.account || data.user || data;
  const sub = account.sub || account.id || account.user_id;
  if (!sub) return { error: 'core_account_bad_payload' };

  return {
    provider: 'core-account',
    providerSub: String(sub),
    email: account.email || null,
    username: account.username || account.handle || null,
    displayName: account.name || account.display_name || account.username || 'Core user',
    avatarUrl: account.picture || account.avatar_url || null,
  };
}

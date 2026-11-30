import { indexSession, unindexSession } from './service.js';
// Core — engine: accounts and sessions.
//
// Two ways in:
//   1. Core Account (primary). The interface opens the Core Account sign-in,
//      gets a token back, and we exchange it here.
//   2. Local email + password, so the engine works before Core Account ships.

import { kvGet, kvPut, kvDelete, now, token } from './store.js';

const ITERATIONS = 120000;

function toB64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function derive(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await derive(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${toB64(salt)}$${toB64(bits)}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!iterations) return false;
  const bits = await derive(password, fromB64(parts[2]), iterations);
  return same(toB64(bits), parts[3]);
}

export async function createSession(env, userId) {
  const value = token(32);
  const ttl = Number(env.SESSION_TTL_DAYS || 30) * 86400;
  await kvPut(env, `s:${value}`, { uid: userId, iat: now() }, ttl);
  await indexSession(env, userId, value);
  return { token: value, expires_in: ttl };
}

export async function readSession(env, request) {
  const header = request.headers.get('Authorization') || '';
  if (!header.toLowerCase().startsWith('bearer ')) return null;
  const value = header.slice(7).trim();
  if (!value) return null;
  const rec = await kvGet(env, `s:${value}`);
  if (!rec || !rec.uid) return null;
  return { token: value, uid: rec.uid };
}

export async function dropSession(env, request) {
  const header = request.headers.get('Authorization') || '';
  if (!header.toLowerCase().startsWith('bearer ')) return false;
  const value = header.slice(7).trim();
  const rec = await kvGet(env, `s:${value}`);
  await kvDelete(env, `s:${value}`);
  if (rec && rec.uid) await unindexSession(env, rec.uid, value);
  return true;
}

export function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email || null,
    username: row.username || null,
    name: row.display_name || row.username || 'Core user',
    avatar: row.avatar_url || null,
    provider: row.provider || 'local',
    created_at: row.created_at || null,
  };
}

export async function cacheProfile(env, user) {
  await kvPut(env, `p:${user.id}`, user, 7 * 86400);
}

export async function readProfile(env, userId) {
  return await kvGet(env, `p:${userId}`);
}

// KV first, D1 only on a cold cache. Keeps the common path at zero D1 reads.
export async function requireUser(env, request) {
  const session = await readSession(env, request);
  if (!session) return { error: 'no_session' };
  const cached = await readProfile(env, session.uid);
  if (cached) return { user: cached, token: session.token, cold: false };
  const row = await env.d1
    .prepare('SELECT * FROM users WHERE id = ?')
    .bind(session.uid)
    .first();
  if (!row) return { error: 'no_user' };
  const user = publicUser(row);
  await cacheProfile(env, user);
  return { user, token: session.token, cold: true };
}

export async function exchangeCoreAccount(env, rawToken) {
  const endpoint = env.CORE_ACCOUNT_VERIFY_URL;
  if (!endpoint) return { error: 'core_account_not_configured' };
  const res = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${rawToken}`, Accept: 'application/json' },
  });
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

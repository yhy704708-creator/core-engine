// Core — service bridge for Core Account.
//
// Core Account is a server, not a browser: it calls these routes with the
// shared key in X-Core-Service. Nothing here is reachable from a page.
// One user is identified by their Core Account `sub`, which we store as
// provider_sub, so the id never has to change on either side.

const HEADER = 'X-Core-Service';

export function denied(env, request) {
  const expected = env.CORE_ACCOUNT_SERVICE_TOKEN;
  if (!expected) return 'not_configured';
  const given = request.headers.get(HEADER) || '';
  if (!given || given !== expected) return 'forbidden';
  return null;
}

export async function findUser(env, url) {
  const sub = (url.searchParams.get('sub') || '').trim();
  const id = (url.searchParams.get('user_id') || '').trim();
  const email = (url.searchParams.get('email') || '').trim().toLowerCase();

  if (sub) {
    return env.d1
      .prepare("SELECT * FROM users WHERE provider = 'core-account' AND provider_sub = ?")
      .bind(sub)
      .first();
  }
  if (id) return env.d1.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (email) return env.d1.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
  return null;
}

// Settings are stored as one opaque JSON object per user. Core Account owns the
// field names; we only keep them, so adding a switch there never needs a deploy
// here.
function sk(scope, userId) {
  return scope ? scope + ':' + userId : userId;
}

export async function readSettings(env, userId, scope = '') {
  const raw = await env.kv.get('set:' + sk(scope, userId));
  if (!raw) return { settings: {}, updated_at: null };
  try {
    const data = JSON.parse(raw);
    return { settings: data.settings || {}, updated_at: data.updated_at || null };
  } catch {
    return { settings: {}, updated_at: null };
  }
}

export async function writeSettings(env, userId, settings, scope = '') {
  const updated = Math.floor(Date.now() / 1000);
  const clean = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  await env.kv.put('set:' + sk(scope, userId), JSON.stringify({ settings: clean, updated_at: updated }));
  return { settings: clean, updated_at: updated };
}

// Session index, so Core Account can end every session of one user at once.
export async function indexSession(env, userId, token) {
  const key = 'us:' + userId;
  const ttl = Number(env.SESSION_TTL_DAYS || 30) * 86400;
  let list = [];
  try {
    const raw = await env.kv.get(key);
    list = raw ? JSON.parse(raw) : [];
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) list = [];
  if (!list.includes(token)) list.push(token);
  await env.kv.put(key, JSON.stringify(list.slice(-25)), { expirationTtl: ttl });
}

export async function unindexSession(env, userId, token) {
  const key = 'us:' + userId;
  try {
    const raw = await env.kv.get(key);
    const list = raw ? JSON.parse(raw) : [];
    if (Array.isArray(list)) {
      const next = list.filter((t) => t !== token);
      if (next.length) await env.kv.put(key, JSON.stringify(next));
      else await env.kv.delete(key);
    }
  } catch {
    /* nothing to clean */
  }
}

export async function revokeSessions(env, userId) {
  const key = 'us:' + userId;
  let list = [];
  try {
    const raw = await env.kv.get(key);
    list = raw ? JSON.parse(raw) : [];
  } catch {
    list = [];
  }
  if (!Array.isArray(list)) list = [];
  for (const token of list) await env.kv.delete('s:' + token);
  await env.kv.delete(key);
  return list.length;
}

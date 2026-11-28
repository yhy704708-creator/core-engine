// Core — engine: tiny storage helpers shared by the rest of the worker.

export function now() {
  return Math.floor(Date.now() / 1000);
}

export function uid(prefix = '') {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return prefix + btoa(s).replace(/[+/=]/g, '').slice(0, 16);
}

export function token(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  let s = '';
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function kvGet(env, key) {
  try {
    return await env.kv.get(key, 'json');
  } catch {
    return null;
  }
}

export async function kvPut(env, key, value, ttlSeconds) {
  const opts = ttlSeconds ? { expirationTtl: Math.max(60, Math.floor(ttlSeconds)) } : {};
  await env.kv.put(key, JSON.stringify(value), opts);
}

export async function kvDelete(env, key) {
  await env.kv.delete(key);
}

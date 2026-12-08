// Core — engine: search history with a rolling 5 day window.
//
// Cost rules:
//   - The interface queues searches locally and ships them in one request.
//   - The rolling window lives in KV, so a read costs no D1 query.
//   - D1 is the durable log: one batched write per sync, pruned daily by cron.
//   - Entries are compacted hard (short label, short kind) to keep rows small.

import { kvGet, kvPut, now } from './store.js';

const MAX_LABEL = 80;
const MAX_KIND = 16;
const MAX_ENTRIES = 300;

export function ttlDays(env) {
  const days = Number(env.HISTORY_TTL_DAYS || 5);
  return days > 0 ? days : 5;
}

export function compactEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const label = String(raw.q ?? raw.query ?? raw.label ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL);
  if (!label) return null;
  const kind = String(raw.k ?? raw.kind ?? raw.tab ?? '')
    .trim()
    .toLowerCase()
    .slice(0, MAX_KIND);
  const at = Math.floor(Number(raw.t ?? raw.at ?? 0)) || now();
  return { q: label, k: kind || null, t: at };
}

export function compactList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list.slice(0, 100)) {
    const entry = compactEntry(raw);
    if (entry) out.push(entry);
  }
  return out;
}

export function prune(list, days) {
  const cutoff = now() - days * 86400;
  const seen = new Set();
  const kept = [];
  for (const entry of list) {
    if (!entry || entry.t < cutoff) continue;
    const key = `${entry.t}:${entry.q}:${entry.k || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(entry);
  }
  kept.sort((a, b) => b.t - a.t);
  return kept.slice(0, MAX_ENTRIES);
}

function sk(scope, userId) {
  return scope ? scope + ':' + userId : userId;
}

export async function readHistory(env, userId, scope = '') {
  const days = ttlDays(env);
  const cached = await kvGet(env, `h:${sk(scope, userId)}`);
  if (Array.isArray(cached)) return prune(cached, days);
  const { results } = await env.d1
    .prepare('SELECT q, kind, at FROM searches WHERE user_id = ? AND at >= ? ORDER BY at DESC LIMIT ?')
    .bind(sk(scope, userId), now() - days * 86400, MAX_ENTRIES)
    .all();
  const list = (results || []).map((row) => ({ q: row.q, k: row.kind || null, t: row.at }));
  await saveHistory(env, userId, list, scope);
  return list;
}

export async function saveHistory(env, userId, list, scope = '') {
  await kvPut(env, `h:${sk(scope, userId)}`, list, ttlDays(env) * 86400);
}

export async function mergeHistory(env, userId, incoming, scope = '') {
  const days = ttlDays(env);
  const current = await readHistory(env, userId, scope);
  const fresh = compactList(incoming);
  const merged = prune([...fresh, ...current], days);
  await saveHistory(env, userId, merged, scope);
  return { merged, fresh: merged.filter((e) => fresh.some((f) => f.q === e.q && f.t === e.t)) };
}

export async function persistToD1(env, userId, entries, scope = '') {
  if (!entries.length) return 0;
  const statements = entries.map((e) =>
    env.d1
      .prepare('INSERT OR REPLACE INTO searches (user_id, at, q, kind) VALUES (?, ?, ?, ?)')
      .bind(sk(scope, userId), e.t, e.q, e.k || null),
  );
  await env.d1.batch(statements);
  return statements.length;
}

export async function clearHistory(env, userId, scope = '') {
  await env.d1.prepare('DELETE FROM searches WHERE user_id = ?').bind(sk(scope, userId)).run();
  await kvPut(env, `h:${sk(scope, userId)}`, [], ttlDays(env) * 86400);
}

export async function pruneAll(env) {
  const cutoff = now() - ttlDays(env) * 86400;
  const res = await env.d1.prepare('DELETE FROM searches WHERE at < ?').bind(cutoff).run();
  return res?.meta?.changes ?? 0;
}

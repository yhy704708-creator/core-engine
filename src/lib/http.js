// Core — engine: responses and CORS.
//
// No cookies anywhere: the interface is served from a different origin than the
// worker, so auth travels as a Bearer token. That sidesteps third-party cookie
// blocking completely and needs no subdomain of the site domain.

const BASE = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

export function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export function cors(env, request) {
  const origin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Core-Service',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (origin && allowedOrigins(env).includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function json(env, request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE, ...cors(env, request) },
  });
}

export function fail(env, request, status, code, message) {
  return json(env, request, { ok: false, error: { code, message } }, status);
}

export function preflight(env, request) {
  return new Response(null, { status: 204, headers: cors(env, request) });
}

export async function body(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function str(value, max = 200) {
  if (value === null || value === undefined) return '';
  return String(value).trim().slice(0, max);
}

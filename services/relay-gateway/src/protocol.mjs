export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const SPOOFABLE_HEADER_PREFIXES = [
  'x-ciqtek-oneid-',
  'x-recruiting-internal-',
  'x-recruiting-device-',
  'x-relay-internal-',
];

export const RECRUITING_MOBILE_PATH_RE = /^\/__dsh_bots\/recruiting(?:\/|\?|$)/;

export const INTERNAL_DSH_ALLOWED_ROUTES = [
  { method: 'GET', pathRe: /^\/__dsh_bots\/state(?:\?.*)?$/ },
  { method: 'POST', pathRe: /^\/__dsh_bots\/send$/ },
  { method: 'GET', pathRe: /^\/__dsh_bots\/messages(?:\?.*)?$/ },
];

export function isAllowedInternalDshRoute(method, rawPath) {
  const m = String(method ?? '').toUpperCase();
  const p = String(rawPath ?? '');
  if (!p || !p.startsWith('/') || p.includes('..') || /[\r\n\0\\]/.test(p)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(p, 'http://dsh.local');
  } catch {
    return false;
  }
  if (/(?:%2e|%2f|%5c)/i.test(parsed.pathname)) {
    return false;
  }
  const normalized = `${parsed.pathname}${parsed.search}`;
  return INTERNAL_DSH_ALLOWED_ROUTES.some((r) => r.method === m && r.pathRe.test(normalized));
}

export function isRecruitingMobilePath(pathname) {
  return RECRUITING_MOBILE_PATH_RE.test(String(pathname ?? ''));
}

export function sanitizeRequestHeaders(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = k.toLowerCase();
    if (
      HOP_BY_HOP.has(key) ||
      key === 'cookie' ||
      key === 'host' ||
      key === 'content-length' ||
      key === 'x-oneid-access' ||
      SPOOFABLE_HEADER_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      continue;
    }
    if (v === undefined) continue;
    out[key] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

export function sanitizeResponseHeaders(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === 'set-cookie') continue;
    if (v === undefined) continue;
    out[key] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

export function parseAgentAuth(headerValue) {
  const m = /^\s*Bearer\s+([a-z0-9][a-z0-9_-]{1,31}):([A-Za-z0-9_-]{16,256})\s*$/i.exec(String(headerValue ?? ''));
  if (!m) return null;
  return { hostId: m[1].toLowerCase(), secret: m[2] };
}

export function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] ?? '');
  const first = xff.split(',').map((s) => s.trim()).find(Boolean);
  return first || req.socket?.remoteAddress || 'unknown';
}

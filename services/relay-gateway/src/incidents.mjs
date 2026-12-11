import { randomUUID, timingSafeEqual } from 'node:crypto';
import { parseAgentAuth } from './protocol.mjs';
import { HOST_ID_RE, verifySecret } from './store.mjs';

export const INCIDENT_MAX_BODY_BYTES = 64 * 1024;
export const DEFAULT_INCIDENT_COOLDOWN_MS = 30 * 60_000;
export const DEFAULT_INCIDENT_RATE_LIMIT_PER_MIN = 30;
export const DEFAULT_HOST_OFFLINE_GRACE_MS = 10 * 60_000;
export const DEFAULT_INCIDENT_ACTIVE_HOURS = '08:30-21:30';
export const DEFAULT_INCIDENT_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 8_000;
export const DEFAULT_WEBHOOK_RETRY_DELAY_MS = 250;

const SENSITIVE_KEY_RE =
  /cookie|token|secret|password|authorization|wt2|bst|stoken|resumeText|resume_text|messages|phone|mobile|email|credential/i;

const MAX_STRING_LEN = 500;
const MAX_SANITIZE_DEPTH = 8;
const MAX_COLLECTION_ITEMS = 60;

const VALID_SOURCES = new Set(['auto', 'manual', 'gateway_offline']);
const VALID_SEVERITIES = new Set(['p0', 'p1', 'info']);

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function createPerHostRateLimiter(limitPerMinute, now = () => Date.now()) {
  const buckets = new Map();
  return (key) => {
    const t = now();
    if (buckets.size > 5_000) {
      for (const [k, list] of buckets) {
        if (!list.length || t - list[list.length - 1] >= 60_000) buckets.delete(k);
      }
    }
    const list = (buckets.get(key) ?? []).filter((x) => t - x < 60_000);
    if (list.length >= limitPerMinute) {
      buckets.set(key, list);
      return false;
    }
    list.push(t);
    buckets.set(key, list);
    return true;
  };
}

export function sanitizeString(raw, maxLen = MAX_STRING_LEN) {
  let text = String(raw ?? '');
  // Redact Bearer tokens
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]');
  // Redact Basic auth headers
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]');
  // Redact JWTs
  text = text.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED_JWT]');
  // Redact common API keys / tokens
  text = text.replace(
    /\b(?:sk_screening_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{16,}|xox[a-z]-[A-Za-z0-9-]{10,})\b/gi,
    '[REDACTED_TOKEN]',
  );
  // Redact inline cookie / session assignments (including after CJK punctuation)
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:wt2|bst|stoken|__zp_stoken__|JSESSIONID|sessionid|cookie|token|secret|password)\s*[=:]\s*[^\s;,，。]+/gi,
    '[REDACTED_CREDENTIAL]',
  );
  // Redact emails
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');
  // Redact Chinese mobile phone numbers (1[3-9]xxxxxxxxx)
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]');
  // Redact long continuous base64/token blobs (>=80 chars without separators)
  text = text.replace(/(?<![A-Za-z0-9/_-])[A-Za-z0-9+/=_-]{80,}(?![A-Za-z0-9/_-])/g, '[REDACTED_BLOB]');

  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(0, maxLen - 3))}...`;
  }
  return text;
}

export function sanitizeIncidentPayload(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return sanitizeString(value, MAX_STRING_LEN);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (depth >= MAX_SANITIZE_DEPTH) return '[TRUNCATED]';

  if (typeof value !== 'object') return null;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);

  if (Array.isArray(value)) {
    const out = [];
    const limit = Math.min(value.length, MAX_COLLECTION_ITEMS);
    for (let i = 0; i < limit; i += 1) {
      out.push(sanitizeIncidentPayload(value[i], depth + 1, seen));
    }
    return out;
  }

  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= MAX_COLLECTION_ITEMS) break;
    const normalizedKey = k.replace(/[-_]/g, '');
    if (SENSITIVE_KEY_RE.test(k) || SENSITIVE_KEY_RE.test(normalizedKey)) {
      continue;
    }
    if (v === undefined) continue;
    out[k] = sanitizeIncidentPayload(v, depth + 1, seen);
    count += 1;
  }
  return out;
}

function parseActiveHoursWindow(spec) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})\s*$/.exec(String(spec ?? ''));
  if (!m) return { startMin: 8 * 60 + 30, endMin: 21 * 60 + 30 };
  const sh = Number(m[1]);
  const sm = Number(m[2]);
  const eh = Number(m[3]);
  const em = Number(m[4]);
  if (sh > 23 || sm > 59 || eh > 23 || em > 59) {
    return { startMin: 8 * 60 + 30, endMin: 21 * 60 + 30 };
  }
  return { startMin: sh * 60 + sm, endMin: eh * 60 + em };
}

export function isWithinActiveHours(
  nowMs,
  activeHoursSpec = DEFAULT_INCIDENT_ACTIVE_HOURS,
  timeZone = DEFAULT_INCIDENT_TIMEZONE,
) {
  const { startMin, endMin } = parseActiveHoursWindow(activeHoursSpec);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const hourPart = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minutePart = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const currentMin = (hourPart === 24 ? 0 : hourPart) * 60 + minutePart;
  if (startMin <= endMin) {
    return currentMin >= startMin && currentMin <= endMin;
  }
  // Wrap-around window (e.g. 22:00-06:00)
  return currentMin >= startMin || currentMin <= endMin;
}

function parseIncidentAuthHeader(headerValue) {
  const bearer = parseAgentAuth(headerValue);
  if (bearer) return bearer;
  const m = /^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(headerValue ?? ''));
  if (!m) return null;
  let decoded = '';
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const sep = decoded.indexOf(':');
  if (sep <= 0) return null;
  const hostId = decoded.slice(0, sep).trim().toLowerCase();
  const secret = decoded.slice(sep + 1).trim();
  if (!HOST_ID_RE.test(hostId) || !secret) return null;
  return { hostId, secret };
}

function readJsonBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error('payload_too_large');
      err.status = 413;
      err.code = 'payload_too_large';
      reject(err);
      return;
    }
    const chunks = [];
    let received = 0;
    let settled = false;
    const finishErr = (status, code) => {
      if (settled) return;
      settled = true;
      const err = new Error(code);
      err.status = status;
      err.code = code;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      received += chunk.length;
      if (received > maxBytes) {
        req.destroy();
        finishErr(413, 'payload_too_large');
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('invalid_json');
          err.status = 400;
          err.code = 'invalid_json';
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid_json');
        err.status = 400;
        err.code = 'invalid_json';
        reject(err);
      }
    });
    req.on('error', () => finishErr(400, 'request_aborted'));
  });
}

function normalizeTokenField(raw, fallback, maxLen = 64) {
  const cleaned = sanitizeString(raw ?? '', maxLen)
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function computeIncidentKey({ source, hostId, category, platform, errorCode }) {
  if (source === 'manual') {
    return `manual:${hostId}:${randomUUID()}`;
  }
  const cat = normalizeTokenField(category, 'unknown', 48);
  const plat = platform ? normalizeTokenField(platform, 'none', 32) : 'none';
  const code = errorCode ? normalizeTokenField(errorCode, 'unknown', 64) : 'unknown';
  const prefix = source === 'gateway_offline' ? 'gateway_offline' : 'auto';
  return `${prefix}:${hostId}:${cat}:${plat}:${code}`;
}

export function createIncidentManager({
  store,
  webhookUrl = process.env.ORCA_INCIDENT_WEBHOOK_URL || '',
  adminToken = process.env.INCIDENT_ADMIN_TOKEN || '',
  cooldownMs = DEFAULT_INCIDENT_COOLDOWN_MS,
  rateLimitPerMin = DEFAULT_INCIDENT_RATE_LIMIT_PER_MIN,
  maxBodyBytes = INCIDENT_MAX_BODY_BYTES,
  hostOfflineGraceMs = Number(process.env.INCIDENT_HOST_OFFLINE_GRACE_MS ?? DEFAULT_HOST_OFFLINE_GRACE_MS),
  activeHours = process.env.INCIDENT_ACTIVE_HOURS || DEFAULT_INCIDENT_ACTIVE_HOURS,
  activeHoursTimeZone = DEFAULT_INCIDENT_TIMEZONE,
  webhookTimeoutMs = DEFAULT_WEBHOOK_TIMEOUT_MS,
  webhookRetryDelayMs = DEFAULT_WEBHOOK_RETRY_DELAY_MS,
  isHostOnline = () => false,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!store?.db) {
    throw new Error('createIncidentManager requires a HostStore with sqlite db');
  }

  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS incidents (
      incident_id TEXT PRIMARY KEY,
      incident_key TEXT NOT NULL,
      host_id TEXT NOT NULL,
      host_label TEXT NOT NULL,
      source TEXT NOT NULL,
      severity TEXT NOT NULL,
      category TEXT NOT NULL,
      platform TEXT,
      error_code TEXT,
      summary TEXT NOT NULL,
      user_note TEXT,
      occurrences INTEGER NOT NULL DEFAULT 1,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      webhook_delivered INTEGER NOT NULL DEFAULT 0,
      webhook_status INTEGER,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_incidents_key_seen ON incidents(incident_key, first_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_incidents_last_seen ON incidents(last_seen_at DESC);
  `);

  const q = {
    findRecentByKey: db.prepare(`
      SELECT incident_id, incident_key, occurrences, first_seen_at, last_seen_at
      FROM incidents
      WHERE incident_key = ? AND first_seen_at > ?
      ORDER BY first_seen_at DESC
      LIMIT 1
    `),
    incrementOccurrence: db.prepare(`
      UPDATE incidents
      SET occurrences = occurrences + 1, last_seen_at = ?
      WHERE incident_id = ?
    `),
    insert: db.prepare(`
      INSERT INTO incidents(
        incident_id, incident_key, host_id, host_label, source, severity, category,
        platform, error_code, summary, user_note, occurrences, first_seen_at, last_seen_at,
        webhook_delivered, webhook_status, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    updateWebhookResult: db.prepare(`
      UPDATE incidents
      SET webhook_delivered = ?, webhook_status = ?
      WHERE incident_id = ?
    `),
    listRecent: db.prepare(`
      SELECT incident_id, incident_key, host_id, host_label, source, severity, category,
             platform, error_code, summary, user_note, occurrences, first_seen_at, last_seen_at,
             webhook_delivered, webhook_status, payload_json
      FROM incidents
      ORDER BY last_seen_at DESC
      LIMIT ?
    `),
    listRecentByHost: db.prepare(`
      SELECT incident_id, incident_key, host_id, host_label, source, severity, category,
             platform, error_code, summary, user_note, occurrences, first_seen_at, last_seen_at,
             webhook_delivered, webhook_status, payload_json
      FROM incidents
      WHERE host_id = ?
      ORDER BY last_seen_at DESC
      LIMIT ?
    `),
  };

  const allowHostRate = createPerHostRateLimiter(rateLimitPerMin, now);
  const resolvedWebhookUrl = typeof webhookUrl === 'string' ? webhookUrl.trim() : '';
  const resolvedAdminToken = typeof adminToken === 'string' ? adminToken.trim() : '';
  const resolvedGraceMs = Number.isFinite(hostOfflineGraceMs) && hostOfflineGraceMs >= 0
    ? hostOfflineGraceMs
    : DEFAULT_HOST_OFFLINE_GRACE_MS;

  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const offlineTimers = new Map();
  let closed = false;

  async function postWebhookOnce(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), webhookTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(resolvedWebhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      return { ok: res.ok, status: res.status, retryable: res.status >= 500 };
    } catch {
      return { ok: false, status: null, retryable: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function deliverWebhook(payload) {
    if (!resolvedWebhookUrl) {
      return { delivered: false, status: null, reason: 'webhook_not_configured' };
    }
    let attempt = await postWebhookOnce(payload);
    if (!attempt.ok && attempt.retryable && !closed) {
      if (webhookRetryDelayMs > 0) {
        await new Promise((r) => {
          const t = setTimeout(r, webhookRetryDelayMs);
          t.unref?.();
        });
      }
      if (!closed) {
        attempt = await postWebhookOnce(payload);
      }
    }
    if (!attempt.ok) {
      logger?.warn?.(
        `[incidents] webhook delivery failed for ${payload.incidentId} (status=${attempt.status ?? 'network_error'})`,
      );
      return { delivered: false, status: attempt.status, reason: 'webhook_delivery_failed' };
    }
    return { delivered: true, status: attempt.status, reason: null };
  }

  async function recordAndForwardIncident({
    hostId,
    hostLabel,
    source = 'auto',
    severity = 'p1',
    category = 'unknown',
    platform = null,
    errorCode = null,
    summary = '',
    userNote = null,
    occurredAt = null,
    diagnostics = {},
  }) {
    const nowMs = now();
    const cleanSource = VALID_SOURCES.has(source) ? source : 'auto';
    const cleanSeverity = VALID_SEVERITIES.has(severity) ? severity : 'p1';
    const cleanCategory = normalizeTokenField(category, 'unknown', 64);
    const cleanPlatform = platform ? normalizeTokenField(platform, '', 32) || null : null;
    const cleanErrorCode = errorCode ? sanitizeString(errorCode, 96).trim() || null : null;
    const cleanSummary = sanitizeString(summary || `${cleanCategory}${cleanErrorCode ? `: ${cleanErrorCode}` : ''}`, 400).trim()
      || 'incident_reported';
    const cleanUserNote =
      typeof userNote === 'string' && userNote.trim() ? sanitizeString(userNote.trim(), 500) : null;
    const cleanHostLabel = sanitizeString(hostLabel || hostId, 80).trim() || hostId;
    const cleanDiagnostics =
      diagnostics && typeof diagnostics === 'object' ? sanitizeIncidentPayload(diagnostics) : {};
    const cleanOccurredAt =
      typeof occurredAt === 'string' && !Number.isNaN(Date.parse(occurredAt))
        ? new Date(occurredAt).toISOString()
        : new Date(nowMs).toISOString();

    const incidentKey = computeIncidentKey({
      source: cleanSource,
      hostId,
      category: cleanCategory,
      platform: cleanPlatform,
      errorCode: cleanErrorCode,
    });

    if (cleanSource !== 'manual' && cooldownMs > 0) {
      const existing = q.findRecentByKey.get(incidentKey, nowMs - cooldownMs);
      if (existing) {
        q.incrementOccurrence.run(nowMs, existing.incident_id);
        return {
          ok: true,
          accepted: true,
          deduplicated: true,
          incidentId: existing.incident_id,
          incidentKey,
          occurrences: Number(existing.occurrences) + 1,
        };
      }
    }

    const incidentId = `inc_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const normalizedPayload = {
      schemaVersion: 1,
      incidentKey,
      incidentId,
      hostId,
      hostLabel: cleanHostLabel,
      source: cleanSource,
      severity: cleanSeverity,
      category: cleanCategory,
      platform: cleanPlatform,
      errorCode: cleanErrorCode,
      summary: cleanSummary,
      userNote: cleanUserNote,
      occurrences: 1,
      occurredAt: cleanOccurredAt,
      diagnostics: cleanDiagnostics,
    };

    q.insert.run(
      incidentId,
      incidentKey,
      hostId,
      cleanHostLabel,
      cleanSource,
      cleanSeverity,
      cleanCategory,
      cleanPlatform,
      cleanErrorCode,
      cleanSummary,
      cleanUserNote,
      1,
      nowMs,
      nowMs,
      0,
      null,
      JSON.stringify(normalizedPayload),
    );

    const delivery = await deliverWebhook(normalizedPayload);
    q.updateWebhookResult.run(delivery.delivered ? 1 : 0, delivery.status, incidentId);

    return {
      ok: true,
      accepted: true,
      deduplicated: false,
      webhookDelivered: delivery.delivered,
      ...(delivery.reason ? { reason: delivery.reason } : {}),
      incidentId,
      incidentKey,
    };
  }

  function cancelOfflineTimer(hostId) {
    const existing = offlineTimers.get(hostId);
    if (existing) {
      clearTimeout(existing);
      offlineTimers.delete(hostId);
    }
  }

  function onHostConnected(hostId) {
    cancelOfflineTimer(hostId);
  }

  function onHostDisconnected(hostId) {
    if (closed || resolvedGraceMs <= 0) return;
    const hostRecord = store.get(hostId);
    if (!hostRecord || hostRecord.disabled) return;

    cancelOfflineTimer(hostId);
    const timer = setTimeout(() => {
      offlineTimers.delete(hostId);
      if (closed) return;
      if (isHostOnline(hostId)) return;
      const latest = store.get(hostId);
      if (!latest || latest.disabled) return;
      const nowMs = now();
      if (!isWithinActiveHours(nowMs, activeHours, activeHoursTimeZone)) {
        logger?.info?.(`[incidents] host_offline suppressed outside active hours for ${hostId}`);
        return;
      }
      void recordAndForwardIncident({
        hostId: latest.host_id,
        hostLabel: latest.label,
        source: 'gateway_offline',
        severity: 'p1',
        category: 'host_offline',
        platform: null,
        errorCode: 'HOST_OFFLINE',
        summary: `托管主机 ${latest.label || latest.host_id} 中继连接持续离线超过 ${Math.round(resolvedGraceMs / 60_000)} 分钟`,
        occurredAt: new Date(nowMs).toISOString(),
        diagnostics: {
          hostOfflineGraceMs: resolvedGraceMs,
          lastSeenAt: latest.last_seen_at ? new Date(latest.last_seen_at).toISOString() : null,
          activeHours,
        },
      }).catch((err) => {
        logger?.warn?.(`[incidents] host_offline record failed for ${hostId}: ${err?.message || err}`);
      });
    }, resolvedGraceMs);
    timer.unref?.();
    offlineTimers.set(hostId, timer);
  }

  function verifyAdminRequest(req) {
    if (!resolvedAdminToken) return { configured: false, authorized: false };
    const authHeader = String(req.headers.authorization ?? '');
    const bearerMatch = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
    const headerToken = bearerMatch?.[1] || String(req.headers['x-incident-admin-token'] ?? '').trim();
    return {
      configured: true,
      authorized: safeEqualString(headerToken, resolvedAdminToken),
    };
  }

  async function handle(req, res, pathname, url) {
    if (pathname === '/incidents/report') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, reason: 'method_not_allowed' });
        return true;
      }

      const creds = parseIncidentAuthHeader(req.headers.authorization);
      if (!creds) {
        sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        return true;
      }

      const verified = store.verify(creds.hostId, creds.secret);
      if (!verified) {
        const existingHost = store.get(creds.hostId);
        if (existingHost && existingHost.disabled && verifySecret(creds.secret, existingHost.secret_hash)) {
          sendJson(res, 403, { ok: false, reason: 'host_revoked' });
          return true;
        }
        sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        return true;
      }

      if (!allowHostRate(verified.hostId)) {
        sendJson(res, 429, { ok: false, reason: 'rate_limited' });
        return true;
      }

      let rawBody;
      try {
        rawBody = await readJsonBodyLimited(req, maxBodyBytes);
      } catch (err) {
        sendJson(res, err?.status || 400, { ok: false, reason: err?.code || 'bad_request' });
        return true;
      }

      const sanitized = sanitizeIncidentPayload(rawBody);
      if (!sanitized || typeof sanitized !== 'object') {
        sendJson(res, 400, { ok: false, reason: 'invalid_payload' });
        return true;
      }

      const source = sanitized.source === 'manual' ? 'manual' : 'auto';
      const result = await recordAndForwardIncident({
        hostId: verified.hostId,
        hostLabel: verified.label,
        source,
        severity: typeof sanitized.severity === 'string' ? sanitized.severity : source === 'manual' ? 'p1' : 'p1',
        category: typeof sanitized.category === 'string' ? sanitized.category : source === 'manual' ? 'manual_feedback' : 'unknown',
        platform: typeof sanitized.platform === 'string' ? sanitized.platform : null,
        errorCode: typeof sanitized.errorCode === 'string' ? sanitized.errorCode : null,
        summary: typeof sanitized.summary === 'string' ? sanitized.summary : '',
        userNote: typeof sanitized.userNote === 'string' ? sanitized.userNote : null,
        occurredAt: typeof sanitized.occurredAt === 'string' ? sanitized.occurredAt : null,
        diagnostics: sanitized.diagnostics && typeof sanitized.diagnostics === 'object' ? sanitized.diagnostics : {},
      });

      sendJson(res, 200, result);
      return true;
    }

    if (pathname === '/incidents/recent') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, reason: 'method_not_allowed' });
        return true;
      }
      const admin = verifyAdminRequest(req);
      if (!admin.configured) {
        sendJson(res, 404, { ok: false, reason: 'not_found' });
        return true;
      }
      if (!admin.authorized) {
        sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        return true;
      }
      const rawLimit = Number(url.searchParams.get('limit') || 50);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
      const hostIdFilter = String(url.searchParams.get('hostId') || '').trim().toLowerCase();
      const rows = hostIdFilter
        ? q.listRecentByHost.all(hostIdFilter, limit)
        : q.listRecent.all(limit);
      const incidents = rows.map((row) => {
        let payload = null;
        try {
          payload = JSON.parse(row.payload_json);
        } catch {
          payload = null;
        }
        return {
          incidentId: row.incident_id,
          incidentKey: row.incident_key,
          hostId: row.host_id,
          hostLabel: row.host_label,
          source: row.source,
          severity: row.severity,
          category: row.category,
          platform: row.platform,
          errorCode: row.error_code,
          summary: row.summary,
          userNote: row.user_note,
          occurrences: row.occurrences,
          firstSeenAt: new Date(row.first_seen_at).toISOString(),
          lastSeenAt: new Date(row.last_seen_at).toISOString(),
          webhookDelivered: Boolean(row.webhook_delivered),
          webhookStatus: row.webhook_status,
          diagnostics: payload?.diagnostics ?? {},
        };
      });
      sendJson(res, 200, { ok: true, count: incidents.length, incidents });
      return true;
    }

    return false;
  }

  function close() {
    closed = true;
    for (const timer of offlineTimers.values()) {
      clearTimeout(timer);
    }
    offlineTimers.clear();
  }

  return {
    handle,
    recordAndForwardIncident,
    onHostConnected,
    onHostDisconnected,
    cancelOfflineTimer,
    close,
  };
}

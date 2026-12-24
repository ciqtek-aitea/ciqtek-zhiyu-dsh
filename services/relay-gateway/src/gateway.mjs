import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { WebSocketServer } from 'ws';
import { createAppUpdateHandler } from './app-update.mjs';
import { createDingTalkHub } from './dingtalk-hub.mjs';
import { createDownloadPortalHandler } from './download-portal.mjs';
import { createIncidentManager } from './incidents.mjs';
import { createOneIdBff } from './oneid.mjs';
import {
  clientIp,
  isRecruitingMobilePath,
  parseAgentAuth,
  sanitizeRequestHeaders,
  sanitizeResponseHeaders,
} from './protocol.mjs';
import { HOST_ID_RE, HostStore } from './store.mjs';

const DEFAULT_MAX_BODY = 25 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_RATE_LIMIT = 300;
const DEFAULT_MAX_STREAMS = 32;
const DEFAULT_HEARTBEAT_MS = 20_000;

function createRateLimiter(limitPerMinute, now = () => Date.now()) {
  const buckets = new Map();
  return (key) => {
    const t = now();
    if (buckets.size > 20_000) {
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

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function derivePublicBaseFromRedirectUri(redirectUri) {
  if (typeof redirectUri !== 'string') return '';
  const trimmed = redirectUri.trim().replace(/\/+$/, '');
  const suffix = '/auth/oneid/callback';
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, -suffix.length);
  }
  return '';
}

export function createGateway({
  dbPath = ':memory:',
  store: externalStore = null,
  oneid: oneidConfig = null,
  dingtalkHub: dingtalkHubConfig = null,
  zhiyuMobileSsoSecret = null,
  zhiyuMobileSsoUrl = null,
  appReleasesDir = null,
  appUpdateTicketSecret = null,
  appUpdatePublicBaseUrl = null,
  appUpdateTicketTtlMs = 5 * 60_000,
  appUpdateDesktopTicketTtlMs = 20 * 60_000,
  appUpdateRateLimitPerMin = 30,
  appUpdateNow = undefined,
  incidentWebhookUrl = process.env.ORCA_INCIDENT_WEBHOOK_URL || '',
  incidentAdminToken = process.env.INCIDENT_ADMIN_TOKEN || '',
  incidentCooldownMs = undefined,
  incidentRateLimitPerMin = undefined,
  incidentMaxBodyBytes = undefined,
  hostOfflineGraceMs = undefined,
  incidentActiveHours = undefined,
  incidentActiveHoursTimeZone = undefined,
  incidentWebhookTimeoutMs = undefined,
  incidentWebhookRetryDelayMs = undefined,
  incidentFetch = undefined,
  incidentNow = undefined,
  maxBodyBytes = DEFAULT_MAX_BODY,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  rateLimitPerMin = DEFAULT_RATE_LIMIT,
  maxStreamsPerHost = DEFAULT_MAX_STREAMS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  logger = console,
} = {}) {
  const store = externalStore ?? new HostStore(dbPath);
  const ownsStore = !externalStore;
  const allowRate = createRateLimiter(rateLimitPerMin);
  const resolvedZhiyuSsoSecret = oneidConfig?.zhiyuMobileSsoSecret ?? zhiyuMobileSsoSecret ?? '';
  const resolvedZhiyuSsoUrl = oneidConfig?.zhiyuMobileSsoUrl ?? zhiyuMobileSsoUrl ?? '';
  const resolvedPublicBaseUrl =
    (typeof appUpdatePublicBaseUrl === 'string' && appUpdatePublicBaseUrl.trim()
      ? appUpdatePublicBaseUrl.trim().replace(/\/+$/, '')
      : derivePublicBaseFromRedirectUri(oneidConfig?.redirectUri));

  const oneidBff = oneidConfig?.issuer && oneidConfig?.clientId && oneidConfig?.clientSecret
    ? createOneIdBff({
        db: store.db,
        ...oneidConfig,
        publicBaseUrl: resolvedPublicBaseUrl,
        zhiyuMobileSsoSecret: resolvedZhiyuSsoSecret,
        zhiyuMobileSsoUrl: resolvedZhiyuSsoUrl,
        logger,
      })
    : null;

  const resolvedReleasesDir =
    typeof appReleasesDir === 'string' && appReleasesDir.trim()
      ? appReleasesDir.trim()
      : (dbPath && dbPath !== ':memory:' ? join(dirname(dbPath), 'releases') : '');
  const resolvedTicketSecret =
    appUpdateTicketSecret ||
    (oneidConfig?.sessionSecret
      ? createHmac('sha256', String(oneidConfig.sessionSecret)).update('app-update-ticket-v1').digest()
      : null);

  const appUpdateHandler = createAppUpdateHandler({
    releasesDir: resolvedReleasesDir,
    ticketSecret: resolvedTicketSecret,
    publicBaseUrl: resolvedPublicBaseUrl,
    oneidBff,
    ticketTtlMs: appUpdateTicketTtlMs,
    desktopTicketTtlMs: appUpdateDesktopTicketTtlMs,
    rateLimitPerMin: appUpdateRateLimitPerMin,
    ...(typeof appUpdateNow === 'function' ? { now: appUpdateNow } : {}),
    logger,
  });

  const downloadPortalHandler = createDownloadPortalHandler({
    oneidBff,
    appUpdateHandler,
    rateLimitPerMin: appUpdateRateLimitPerMin,
    ...(typeof appUpdateNow === 'function' ? { now: appUpdateNow } : {}),
  });

  /** @type {Map<string, { ws: import('ws').WebSocket, alive: boolean, capabilities: Set<string>, inflight: Map<string, { res: import('node:http').ServerResponse, started: boolean, bytesWritten: number }>, internalInflight: Map<string, { resolve: Function, reject: Function, timer: ReturnType<typeof setTimeout> }> }>} */
  const sessions = new Map();

  function isHostOnline(id) {
    const s = sessions.get(String(id || '').toLowerCase());
    return Boolean(s && s.ws.readyState === s.ws.OPEN);
  }

  function hostSupportsInternalDsh(id) {
    const s = sessions.get(String(id || '').toLowerCase());
    return Boolean(
      s && s.ws.readyState === s.ws.OPEN && s.capabilities.has('internal_dsh_req'),
    );
  }

  function dispatchInternalDshRequest(rawHostId, { method = 'GET', path: reqPath, body, timeoutMs = 15_000 }) {
    const hostId = String(rawHostId || '').trim().toLowerCase();
    const hostRecord = store.get(hostId);
    if (!hostRecord || hostRecord.disabled) {
      const err = new Error(`host_revoked: ${hostId}`);
      err.code = 'HOST_OFFLINE';
      return Promise.reject(err);
    }
    const session = sessions.get(hostId);
    if (!session || session.ws.readyState !== session.ws.OPEN) {
      const err = new Error(`host_offline: ${hostId}`);
      err.code = 'HOST_OFFLINE';
      return Promise.reject(err);
    }
    if (!session.capabilities.has('internal_dsh_req')) {
      const err = new Error(`agent_capability_unsupported: ${hostId} missing internal_dsh_req`);
      err.code = 'AGENT_CAPABILITY_UNSUPPORTED';
      return Promise.reject(err);
    }
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!session.internalInflight.delete(reqId)) return;
        const err = new Error(`internal_dsh_timeout (${method} ${reqPath})`);
        err.code = 'INTERNAL_DSH_TIMEOUT';
        reject(err);
      }, timeoutMs);
      timer.unref?.();
      session.internalInflight.set(reqId, { resolve, reject, timer });
      sendFrame(session.ws, {
        t: 'internal_dsh_req',
        id: reqId,
        method,
        path: reqPath,
        ...(body !== undefined ? { body: String(body) } : {}),
      });
    });
  }

  const dingtalkHub = dingtalkHubConfig
    ? createDingTalkHub({
        hostStore: store,
        isHostOnline,
        hostSupportsInternalDsh,
        dispatchInternalDshRequest,
        dbPath:
          dingtalkHubConfig.dbPath ||
          (dbPath && dbPath !== ':memory:'
            ? join(dirname(dbPath), 'dingtalk-bridge.sqlite')
            : ':memory:'),
        logger,
        ...dingtalkHubConfig,
      })
    : null;

  const incidentManager = createIncidentManager({
    store,
    webhookUrl: incidentWebhookUrl,
    adminToken: incidentAdminToken,
    ...(incidentCooldownMs !== undefined ? { cooldownMs: incidentCooldownMs } : {}),
    ...(incidentRateLimitPerMin !== undefined ? { rateLimitPerMin: incidentRateLimitPerMin } : {}),
    ...(incidentMaxBodyBytes !== undefined ? { maxBodyBytes: incidentMaxBodyBytes } : {}),
    ...(hostOfflineGraceMs !== undefined ? { hostOfflineGraceMs } : {}),
    ...(incidentActiveHours !== undefined ? { activeHours: incidentActiveHours } : {}),
    ...(incidentActiveHoursTimeZone !== undefined ? { activeHoursTimeZone: incidentActiveHoursTimeZone } : {}),
    ...(incidentWebhookTimeoutMs !== undefined ? { webhookTimeoutMs: incidentWebhookTimeoutMs } : {}),
    ...(incidentWebhookRetryDelayMs !== undefined ? { webhookRetryDelayMs: incidentWebhookRetryDelayMs } : {}),
    ...(typeof incidentFetch === 'function' ? { fetchImpl: incidentFetch } : {}),
    ...(typeof incidentNow === 'function' ? { now: incidentNow } : {}),
    isHostOnline,
    logger,
  });

  function sendFrame(ws, obj) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function failAllInflight(session, status = 502, reason = 'host_disconnected') {
    for (const [reqId, entry] of session.inflight) {
      session.inflight.delete(reqId);
      if (!entry.res.writableEnded) {
        if (!entry.started && !entry.res.headersSent) {
          sendJson(entry.res, status, { ok: false, reason });
        } else {
          entry.res.end();
        }
      }
    }
    if (session.internalInflight) {
      for (const [reqId, pending] of session.internalInflight) {
        session.internalInflight.delete(reqId);
        clearTimeout(pending.timer);
        const err = new Error(reason);
        err.code = 'HOST_OFFLINE';
        pending.reject(err);
      }
    }
  }

  function disconnectHost(hostId, code = 4003, reason = 'revoked') {
    incidentManager.cancelOfflineTimer(hostId);
    const s = sessions.get(hostId);
    if (!s) return false;
    sessions.delete(hostId);
    failAllInflight(s, 503, 'host_offline');
    try {
      s.ws.close(code, reason);
    } catch {}
    return true;
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

  wss.on('connection', (ws, req, hostInfo) => {
    const { hostId } = hostInfo;
    const prev = sessions.get(hostId);
    if (prev) {
      sessions.delete(hostId);
      failAllInflight(prev, 503, 'host_reconnecting');
      try {
        prev.ws.close(4001, 'replaced');
      } catch {}
    }

    const rawCaps = String(req?.headers?.['x-agent-capabilities'] ?? '');
    const capabilities = new Set(
      rawCaps
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    );
    const session = { ws, alive: true, capabilities, inflight: new Map(), internalInflight: new Map() };
    sessions.set(hostId, session);
    store.touch(hostId);
    incidentManager.onHostConnected(hostId);
    if (dingtalkHub && session.capabilities.has('internal_dsh_req')) {
      void dingtalkHub.onHostConnected(hostId).catch((err) => {
        logger?.warn?.(`[dingtalk-hub] pending flush failed for host=${hostId}: ${err?.message || err}`);
      });
    }
    logger?.info?.(`[gateway] host connected: ${hostId} (online=${sessions.size}, caps=${[...capabilities].join(',') || 'legacy'})`);

    ws.on('pong', () => {
      session.alive = true;
      store.touch(hostId);
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.t === 'agent_hello') {
        const hadInternal = session.capabilities.has('internal_dsh_req');
        if (Array.isArray(msg.capabilities)) {
          for (const cap of msg.capabilities) {
            const clean = String(cap ?? '').trim();
            if (clean) session.capabilities.add(clean);
          }
        }
        if (!hadInternal && session.capabilities.has('internal_dsh_req') && dingtalkHub) {
          void dingtalkHub.onHostConnected(hostId).catch((err) => {
            logger?.warn?.(`[dingtalk-hub] pending flush after hello failed for host=${hostId}: ${err?.message || err}`);
          });
        }
        return;
      }

      if (typeof msg.id !== 'string') return;

      if (msg.t === 'internal_dsh_res') {
        const pending = session.internalInflight.get(msg.id);
        if (!pending) return;
        session.internalInflight.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve({
          status: Number.isInteger(msg.status) ? msg.status : 502,
          headers: msg.headers && typeof msg.headers === 'object' ? msg.headers : {},
          body: typeof msg.body === 'string' ? msg.body : '',
          error: typeof msg.error === 'string' ? msg.error : undefined,
        });
        return;
      }

      if (msg.t === 'res_error' && session.internalInflight.has(msg.id)) {
        const pending = session.internalInflight.get(msg.id);
        session.internalInflight.delete(msg.id);
        clearTimeout(pending.timer);
        const err = new Error(String(msg.reason || 'unsupported_frame_type'));
        err.code =
          Number(msg.status) === 501 ? 'AGENT_CAPABILITY_UNSUPPORTED' : 'TUNNEL_DSH_ERROR';
        pending.reject(err);
        return;
      }

      const entry = session.inflight.get(msg.id);
      if (!entry) return;
      const { res } = entry;

      if (msg.t === 'res_start') {
        if (entry.started || res.headersSent) return;
        const cleanHeaders = sanitizeResponseHeaders(msg.headers);
        const declaredLen = Number(cleanHeaders['content-length'] ?? 0);
        if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
          session.inflight.delete(msg.id);
          sendFrame(session.ws, { t: 'req_abort', id: msg.id });
          sendJson(res, 502, { ok: false, code: 'RESPONSE_TOO_LARGE', reason: 'response_too_large' });
          return;
        }
        entry.started = true;
        const status = Number.isInteger(msg.status) && msg.status >= 100 && msg.status <= 599 ? msg.status : 502;
        res.writeHead(status, cleanHeaders);
      } else if (msg.t === 'res_chunk') {
        if (!res.writableEnded && typeof msg.b64 === 'string') {
          const buf = Buffer.from(msg.b64, 'base64');
          entry.bytesWritten += buf.length;
          if (entry.bytesWritten > maxResponseBytes) {
            session.inflight.delete(msg.id);
            sendFrame(session.ws, { t: 'req_abort', id: msg.id });
            if (!entry.started && !res.headersSent) {
              sendJson(res, 502, { ok: false, code: 'RESPONSE_TOO_LARGE', reason: 'response_too_large' });
            } else {
              res.destroy();
            }
            return;
          }
          res.write(buf);
        }
      } else if (msg.t === 'res_end') {
        session.inflight.delete(msg.id);
        if (!res.writableEnded) res.end();
      } else if (msg.t === 'res_error') {
        session.inflight.delete(msg.id);
        if (!entry.started && !res.headersSent) {
          sendJson(res, Number(msg.status) || 502, { ok: false, reason: String(msg.reason || 'upstream_error') });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    });

    ws.on('close', () => {
      if (sessions.get(hostId) === session) {
        sessions.delete(hostId);
        failAllInflight(session);
        incidentManager.onHostDisconnected(hostId);
        logger?.info?.(`[gateway] host disconnected: ${hostId} (online=${sessions.size})`);
      }
    });

    ws.on('error', () => {
      if (sessions.get(hostId) === session) {
        sessions.delete(hostId);
        failAllInflight(session);
        incidentManager.onHostDisconnected(hostId);
      }
    });
  });

  const heartbeatTimer = heartbeatMs > 0
    ? setInterval(() => {
        for (const [hostId, session] of sessions) {
          if (!session.alive) {
            sessions.delete(hostId);
            failAllInflight(session, 503, 'host_timeout');
            incidentManager.onHostDisconnected(hostId);
            try {
              session.ws.terminate();
            } catch {}
            continue;
          }
          session.alive = false;
          try {
            session.ws.ping();
          } catch {}
        }
      }, heartbeatMs)
    : null;
  heartbeatTimer?.unref?.();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://gateway.local');
    const pathname = url.pathname;

    if (pathname === '/healthz' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, onlineHosts: sessions.size, oneidEnabled: Boolean(oneidBff) });
    }

    if (pathname.startsWith('/auth/')) {
      if (!oneidBff) {
        return sendJson(res, 503, { ok: false, reason: 'oneid_not_configured' });
      }
      Promise.resolve(oneidBff.handle(req, res, pathname, url))
        .then((handled) => {
          if (handled === false && !res.headersSent) {
            sendJson(res, 404, { ok: false, reason: 'not_found' });
          }
        })
        .catch((err) => {
          logger?.error?.(`[oneid] unhandled error: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal_error' });
        });
      return;
    }

    if (pathname === '/download' || pathname.startsWith('/download/')) {
      Promise.resolve(downloadPortalHandler.handle(req, res, pathname, url))
        .then((handled) => {
          if (handled === false && !res.headersSent) {
            sendJson(res, 404, { ok: false, reason: 'not_found' });
          }
        })
        .catch((err) => {
          logger?.error?.(`[download-portal] unhandled error: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal_error' });
        });
      return;
    }

    if (pathname.startsWith('/app/')) {
      Promise.resolve(appUpdateHandler.handle(req, res, pathname, url))
        .then((handled) => {
          if (handled === false && !res.headersSent) {
            sendJson(res, 404, { ok: false, reason: 'not_found' });
          }
        })
        .catch((err) => {
          logger?.error?.(`[app-update] unhandled error: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal_error' });
        });
      return;
    }

    if (pathname.startsWith('/incidents/')) {
      Promise.resolve(incidentManager.handle(req, res, pathname, url))
        .then((handled) => {
          if (handled === false && !res.headersSent) {
            sendJson(res, 404, { ok: false, reason: 'not_found' });
          }
        })
        .catch((err) => {
          logger?.error?.(`[incidents] unhandled error: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal_error' });
        });
      return;
    }

    if (pathname.startsWith('/dingtalk/')) {
      if (!dingtalkHub) {
        return sendJson(res, 503, {
          ok: false,
          code: 'DINGTALK_HUB_NOT_CONFIGURED',
          reason: 'dingtalk_hub_not_configured',
        });
      }
      Promise.resolve(dingtalkHub.handle(req, res, pathname, url))
        .then((handled) => {
          if (handled === false && !res.headersSent) {
            sendJson(res, 404, { ok: false, reason: 'not_found' });
          }
        })
        .catch((err) => {
          logger?.error?.(`[dingtalk-hub] unhandled error: ${err?.message || err}`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, reason: 'internal_error' });
        });
      return;
    }

    // Route: /h/<hostId>/__dsh_bots/...
    const match = /^\/h\/([^/]+)(\/__dsh_bots(?:\/.*)?)$/.exec(pathname);
    if (!match) {
      return sendJson(res, 404, { ok: false, reason: 'not_found' });
    }

    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      return sendJson(res, 403, { ok: false, reason: 'forbidden' });
    }

    const ip = clientIp(req);
    if (!allowRate(`ip:${ip}`)) {
      return sendJson(res, 429, { ok: false, reason: 'rate_limited' });
    }

    const hostId = match[1].toLowerCase();
    const upstreamPath = `${match[2]}${url.search}`;
    if (!HOST_ID_RE.test(hostId)) {
      return sendJson(res, 400, { ok: false, reason: 'invalid_host_id' });
    }

    // Dual-layer auth for recruiting mobile routes: when OneID BFF is enabled, require an active
    // employee session on X-OneID-Access and fail fast at gateway before touching the host agent.
    let trustedOneIdSub = null;
    if (isRecruitingMobilePath(match[2]) && oneidBff) {
      const rawOneId = Array.isArray(req.headers['x-oneid-access'])
        ? req.headers['x-oneid-access'][0]
        : req.headers['x-oneid-access'];
      const verification = oneidBff.verifySessionAccessToken(rawOneId);
      if (!verification.ok) {
        return sendJson(res, 401, {
          ok: false,
          code: 'ONEID_SESSION_REQUIRED',
          reason: verification.reason,
        });
      }
      trustedOneIdSub = verification.sub;
    }

    // Re-check revocation on every request so a revoked host stops immediately even before socket close.
    const hostRecord = store.get(hostId);
    if (!hostRecord || hostRecord.disabled) {
      disconnectHost(hostId);
      return sendJson(res, 403, { ok: false, reason: 'host_revoked' });
    }

    const session = sessions.get(hostId);
    if (!session || session.ws.readyState !== session.ws.OPEN) {
      return sendJson(res, 503, { ok: false, reason: 'host_offline' });
    }

    if (session.inflight.size >= maxStreamsPerHost) {
      return sendJson(res, 429, { ok: false, reason: 'too_many_streams' });
    }

    const contentLength = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      return sendJson(res, 413, { ok: false, reason: 'payload_too_large' });
    }

    const reqId = randomUUID();
    session.inflight.set(reqId, { res, started: false, bytesWritten: 0 });

    const headers = sanitizeRequestHeaders(req.headers);
    headers['x-forwarded-for'] = ip;
    headers['x-forwarded-proto'] = String(req.headers['x-forwarded-proto'] || 'https');
    if (trustedOneIdSub) {
      headers['x-ciqtek-oneid-sub'] = trustedOneIdSub;
    }

    sendFrame(session.ws, {
      t: 'req_start',
      id: reqId,
      method: req.method || 'GET',
      path: upstreamPath,
      headers,
    });

    let received = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      received += chunk.length;
      if (received > maxBodyBytes) {
        aborted = true;
        session.inflight.delete(reqId);
        sendFrame(session.ws, { t: 'req_abort', id: reqId });
        sendJson(res, 413, { ok: false, reason: 'payload_too_large' });
        req.destroy();
        return;
      }
      sendFrame(session.ws, { t: 'req_chunk', id: reqId, b64: chunk.toString('base64') });
    });

    req.on('end', () => {
      if (aborted) return;
      sendFrame(session.ws, { t: 'req_end', id: reqId });
    });

    const onAbort = () => {
      if (!session.inflight.has(reqId)) return;
      aborted = true;
      session.inflight.delete(reqId);
      sendFrame(session.ws, { t: 'req_abort', id: reqId });
    };
    res.on('close', () => {
      if (!res.writableEnded) onAbort();
    });
    req.on('error', onAbort);
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://gateway.local');
    if (url.pathname !== '/agent/connect') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const creds = parseAgentAuth(req.headers.authorization);
    const verified = creds ? store.verify(creds.hostId, creds.secret) : null;
    if (!verified) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, verified);
    });
  });

  return {
    server,
    store,
    sessions,
    oneidBff,
    dingtalkHub,
    hostSupportsInternalDsh,
    dispatchInternalDshRequest,
    appUpdateHandler,
    downloadPortalHandler,
    incidentManager,
    disconnectHost,
    async listen(port = 18788, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return server.address();
    },
    async close() {
      dingtalkHub?.stop();
      incidentManager.close();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      for (const hostId of [...sessions.keys()]) disconnectHost(hostId, 1001, 'shutdown');
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
      if (ownsStore) store.close();
    },
  };
}

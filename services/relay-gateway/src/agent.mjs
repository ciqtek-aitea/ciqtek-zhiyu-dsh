#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { WebSocket } from 'ws';
import {
  isAllowedInternalDshRoute,
  isRecruitingMobilePath,
  sanitizeResponseHeaders,
} from './protocol.mjs';

const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_INTERNAL_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_INTERNAL_TIMEOUT_MS = 15_000;
const DEFAULT_BACKPRESSURE_HIGH_WATER = 4 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_LOW_WATER = 1 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_POLL_MS = 25;
const DEFAULT_DEVICE_VERIFY_TIMEOUT_MS = 1500;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 2000;
const CLAIM_MAX_BODY_BYTES = 64 * 1024;
const PAIR_TTL_MS = 5 * 60_000;
const MAX_DEVICES = 20;
const LAST_SEEN_THROTTLE_MS = 60_000;
const ROUTE_PREFIX = '/__dsh_bots';
const BRIDGE_UNAVAILABLE_MESSAGE =
  '当前电脑的知遇 DSH 版本暂不支持手机校准台，请升级或重启电脑端 DSH';

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return safeEqualText(a.toLowerCase(), b.toLowerCase());
}

function readJsonSafe(p, fallback = null) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function writePrivateJson(p, value) {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
}

export function loadEnvFile(filePath) {
  if (!filePath || !existsSync(filePath)) return;
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = normalized.indexOf('=');
    if (eq <= 0) continue;
    const k = normalized.slice(0, eq).trim();
    let v = normalized.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

function computerName() {
  if (process.platform === 'darwin') {
    try {
      const n = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (n) return n;
    } catch {}
  }
  return hostname();
}

export function readLiveMobileMeta(profile = process.env.DSH_PROFILE || 'desktop') {
  const candidates = [
    join(homedir(), '.dsh', 'cache', 'bots', 'mobile.json'),
    join(homedir(), '.dsh', 'profiles', profile, 'cache', 'bots', 'mobile.json'),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'cache', 'bots', 'mobile.json'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      const m = readJsonSafe(p);
      if (m && m.port && m.token && !m.off) return m;
    }
  }
  return null;
}

function parseBearerToken(headers = {}) {
  const raw = headers.authorization ?? headers.Authorization ?? '';
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(String(Array.isArray(raw) ? raw[0] : raw));
  return m ? m[1] : '';
}

function defaultWorkbenchPath(filename) {
  return join(homedir(), '.local', 'share', 'zhiyu-workbench', '.workbench', filename);
}

function detectTailscaleIp() {
  const ifaces = networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!/^(utun\d*|tailscale\d*)$/i.test(name) && !/tailscale/i.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(a.address)) {
        return a.address;
      }
    }
  }
  return null;
}

export function resolveUpstreamOrigin({ explicit = process.env.TUNNEL_UPSTREAM_ORIGIN, port = Number(process.env.TUNNEL_LOCAL_DSH_PORT || 7878) } = {}) {
  if (explicit && explicit.trim()) return explicit.trim().replace(/\/+$/, '');
  const ts = detectTailscaleIp();
  return ts ? `http://${ts}:${port}` : `http://127.0.0.1:${port}`;
}

export function createTunnelAgent({
  gatewayWsUrl,
  hostId,
  hostSecret,
  upstreamOrigin = resolveUpstreamOrigin(),
  localBridgeMode = false,
  internalDshToken = '',
  mobileDevicesFile = process.env.DSHBOTS_MOBILE_DEVICES_FILE || defaultWorkbenchPath('dshbots-mobile-devices.json'),
  pairFile = process.env.DSHBOTS_MOBILE_PAIR_FILE || defaultWorkbenchPath('dshbots-mobile-pair.json'),
  recruitingBridgeFile = process.env.RECRUITING_MOBILE_BRIDGE_FILE || defaultWorkbenchPath('recruiting-mobile.json'),
  deliveryIdempotencyFile = process.env.DSHBOTS_RELAY_IDEMPOTENCY_FILE ?? (mobileDevicesFile ? defaultWorkbenchPath('relay-delivery-idempotency.json') : ''),
  deliveryIdempotencyTtlMs = DEFAULT_IDEMPOTENCY_TTL_MS,
  deliveryIdempotencyMaxEntries = DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
  liveMobileMetaResolver = readLiveMobileMeta,
  heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  deviceVerifyTimeoutMs = DEFAULT_DEVICE_VERIFY_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  backpressureHighWaterBytes = DEFAULT_BACKPRESSURE_HIGH_WATER,
  backpressureLowWaterBytes = DEFAULT_BACKPRESSURE_LOW_WATER,
  backpressurePollMs = DEFAULT_BACKPRESSURE_POLL_MS,
  reconnectBaseMs = 2000,
  reconnectMaxMs = 15000,
  logger = console,
}) {
  const upstreamUrl = new URL(upstreamOrigin);
  const reqFn = upstreamUrl.protocol === 'https:' ? httpsRequest : httpRequest;
  const upstreamHostHeader = upstreamUrl.host;

  let ws = null;
  let stopped = false;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let attempt = 0;

  /**
   * @typedef {{
   *   upReq: import('node:http').ClientRequest | null,
   *   upRes: import('node:http').IncomingMessage | null,
   *   pausedTimer: ReturnType<typeof setInterval> | null,
   *   bufferedChunks: Buffer[],
   *   ended: boolean,
   *   aborted: boolean,
   *   responded: boolean
   * }} ActiveStreamState
   */
  /** @type {Map<string, ActiveStreamState>} */
  const active = new Map();
  /** @type {Map<string, import('node:http').ClientRequest>} */
  const activeInternal = new Map();
  /** @type {Map<string, { createdAt: number, expiresAt: number, frame: Record<string, unknown> }>} */
  const internalSendIdempotency = new Map();
  /** @type {Map<string, { chunks: Buffer[], totalBytes: number }>} */
  const claimBodies = new Map();
  /** @type {Map<string, number>} */
  const lastSeenWriteAt = new Map();

  function isCacheableSendSuccessFrame(frame) {
    if (!frame || typeof frame !== 'object') return false;
    const status = Number(frame.status || 0);
    if (status < 200 || status >= 300) return false;
    if (typeof frame.body !== 'string' || !frame.body.trim()) return false;
    let parsed;
    try {
      parsed = JSON.parse(frame.body);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.ok === false) return false;
    const msgId = String(parsed.message?.id ?? parsed.id ?? '').trim();
    return msgId.length > 0;
  }

  function loadDeliveryIdempotencyStore() {
    if (!deliveryIdempotencyFile || !existsSync(deliveryIdempotencyFile)) return;
    const doc = readJsonSafe(deliveryIdempotencyFile);
    const entries = doc && typeof doc === 'object' && doc.entries && typeof doc.entries === 'object' ? doc.entries : null;
    if (!entries) return;
    const ts = Date.now();
    let droppedDirty = false;
    for (const [key, val] of Object.entries(entries)) {
      if (!val || typeof val !== 'object' || !val.frame) {
        droppedDirty = true;
        continue;
      }
      const expiresAt = Number(val.expiresAt || 0);
      if (expiresAt <= ts || !isCacheableSendSuccessFrame(val.frame)) {
        droppedDirty = true;
        continue;
      }
      internalSendIdempotency.set(key, {
        createdAt: Number(val.createdAt || ts),
        expiresAt,
        frame: val.frame,
      });
    }
    if (droppedDirty) {
      persistDeliveryIdempotencyStore();
    }
  }

  function persistDeliveryIdempotencyStore() {
    if (!deliveryIdempotencyFile) return;
    const ts = Date.now();
    for (const [k, v] of internalSendIdempotency.entries()) {
      if (v.expiresAt <= ts) internalSendIdempotency.delete(k);
    }
    while (internalSendIdempotency.size > deliveryIdempotencyMaxEntries) {
      const oldest = internalSendIdempotency.keys().next().value;
      if (oldest === undefined) break;
      internalSendIdempotency.delete(oldest);
    }
    const entries = {};
    for (const [k, v] of internalSendIdempotency.entries()) {
      entries[k] = v;
    }
    try {
      writePrivateJson(deliveryIdempotencyFile, { version: 1, entries });
    } catch (err) {
      logger?.warn?.(`[agent] failed to persist delivery idempotency store: ${err?.message || err}`);
    }
  }

  loadDeliveryIdempotencyStore();

  function sendFrame(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function sendJsonResponse(id, status, body) {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    sendFrame({
      t: 'res_start',
      id,
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': String(payload.length),
      },
    });
    sendFrame({ t: 'res_chunk', id, b64: payload.toString('base64') });
    sendFrame({ t: 'res_end', id });
  }

  function cleanupState(id, state, destroyStreams = true) {
    if (state.pausedTimer) {
      clearInterval(state.pausedTimer);
      state.pausedTimer = null;
    }
    active.delete(id);
    if (destroyStreams) {
      try {
        state.upRes?.destroy();
      } catch {}
      try {
        state.upReq?.destroy();
      } catch {}
    }
  }

  function abortAll() {
    for (const [id, state] of [...active.entries()]) {
      state.aborted = true;
      cleanupState(id, state, true);
    }
    for (const [id, req] of [...activeInternal.entries()]) {
      activeInternal.delete(id);
      try {
        req.destroy();
      } catch {}
    }
    claimBodies.clear();
  }

  function loadDevices() {
    if (!mobileDevicesFile || !existsSync(mobileDevicesFile)) return [];
    const doc = readJsonSafe(mobileDevicesFile, { devices: [] });
    return Array.isArray(doc?.devices) ? doc.devices : [];
  }

  function saveDevices(devices) {
    if (!mobileDevicesFile) return;
    writePrivateJson(mobileDevicesFile, { version: 1, devices });
  }

  function touchDeviceLastSeen(deviceId) {
    if (!localBridgeMode || !mobileDevicesFile || !deviceId || deviceId === 'dev-local') return;
    const now = Date.now();
    const prev = lastSeenWriteAt.get(deviceId) || 0;
    if (now - prev < LAST_SEEN_THROTTLE_MS) return;
    lastSeenWriteAt.set(deviceId, now);
    try {
      const devices = loadDevices();
      const idx = devices.findIndex((d) => d && d.id === deviceId);
      if (idx >= 0) {
        devices[idx] = { ...devices[idx], lastSeenAt: now };
        saveDevices(devices);
      }
    } catch {
      // Best-effort telemetry update only
    }
  }

  function handleClaim(bodyBuf) {
    let body;
    try {
      body = JSON.parse(bodyBuf.toString('utf8') || '{}');
    } catch {
      return { status: 400, json: { ok: false, reason: 'bad-request' } };
    }
    const code = String(body?.code || '').trim();
    const name = String(body?.name || 'Phone').trim().slice(0, 60) || 'Phone';
    const pending = readJsonSafe(pairFile);
    if (!pending || !pending.codeHash || Date.now() > Number(pending.expiresAt || 0)) {
      return { status: 200, json: { ok: false, reason: 'no active pairing code' } };
    }
    if (!safeEqualHex(sha256Hex(code), String(pending.codeHash))) {
      return { status: 200, json: { ok: false, reason: 'invalid pairing code' } };
    }
    // Single-use: consume pairing code immediately
    writePrivateJson(pairFile, { consumedAt: Date.now() });

    const token = b64u(randomBytes(32));
    const device = {
      id: `dev-${b64u(randomBytes(8))}`,
      name,
      hash: sha256Hex(token),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    const devices = loadDevices();
    devices.push(device);
    while (devices.length > MAX_DEVICES) devices.shift();
    saveDevices(devices);
    return { status: 200, json: { ok: true, token, deviceId: device.id } };
  }

  function verifyDeviceInLocalFile(presentedHash) {
    if (!mobileDevicesFile || !existsSync(mobileDevicesFile)) return null;
    try {
      const devices = loadDevices();
      for (const dev of devices) {
        if (dev && typeof dev.hash === 'string' && safeEqualHex(presentedHash, dev.hash)) {
          const deviceId = typeof dev.id === 'string' && dev.id.trim()
            ? dev.id.trim()
            : `dev-${presentedHash.slice(0, 12)}`;
          return { ok: true, deviceId };
        }
      }
    } catch {
      // Fall through
    }
    return null;
  }

  function verifyDeviceViaUpstreamHello(token, presentedHash, overrideTarget = null) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const targetProtocol = overrideTarget ? 'http:' : upstreamUrl.protocol;
      const targetHostname = overrideTarget ? overrideTarget.hostname : upstreamUrl.hostname;
      const targetPort = overrideTarget
        ? overrideTarget.port
        : upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80);
      const targetHostHeader = overrideTarget
        ? `${overrideTarget.hostname}:${overrideTarget.port}`
        : upstreamHostHeader;
      const targetReqFn = overrideTarget ? httpRequest : reqFn;
      const probeReq = targetReqFn(
        {
          protocol: targetProtocol,
          hostname: targetHostname,
          port: targetPort,
          method: 'GET',
          path: '/__dsh_bots/mobile/hello',
          headers: {
            host: targetHostHeader,
            authorization: `Bearer ${token}`,
            accept: 'application/json',
          },
          timeout: deviceVerifyTimeoutMs,
        },
        (probeRes) => {
          const chunks = [];
          let total = 0;
          probeRes.on('data', (c) => {
            if (total < 16_384) {
              chunks.push(c);
              total += c.length;
            }
          });
          probeRes.on('end', () => {
            if (probeRes.statusCode !== 200) {
              return done({ ok: false });
            }
            let deviceId = `dev-${presentedHash.slice(0, 12)}`;
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (typeof body?.deviceId === 'string' && body.deviceId.trim()) {
                deviceId = body.deviceId.trim();
              } else if (typeof body?.device?.id === 'string' && body.device.id.trim()) {
                deviceId = body.device.id.trim();
              }
            } catch {
              // Keep deterministic hash-derived deviceId
            }
            done({ ok: true, deviceId });
          });
          probeRes.on('error', () => done({ ok: false }));
        },
      );
      probeReq.on('timeout', () => {
        probeReq.destroy();
        done({ ok: false });
      });
      probeReq.on('error', () => done({ ok: false }));
      probeReq.end();
    });
  }

  async function verifyMobileDeviceToken(headers) {
    const token = parseBearerToken(headers);
    if (!token) return { ok: false };
    const presentedHash = sha256Hex(token);
    const localHit = verifyDeviceInLocalFile(presentedHash);
    if (localHit) {
      touchDeviceLastSeen(localHit.deviceId);
      return localHit;
    }
    if (localBridgeMode) {
      const meta = liveMobileMetaResolver();
      if (meta?.token && safeEqualText(token, String(meta.token))) {
        return { ok: true, deviceId: 'dev-local' };
      }
      if (meta?.port) {
        const localHello = await verifyDeviceViaUpstreamHello(token, presentedHash, {
          hostname: '127.0.0.1',
          port: Number(meta.port),
        });
        if (localHello.ok) return localHello;
      }
      if (upstreamUrl.hostname !== '127.0.0.1') {
        const tailscaleHello = await verifyDeviceViaUpstreamHello(token, presentedHash);
        if (tailscaleHello.ok) return tailscaleHello;
      }
      return { ok: false };
    }
    return await verifyDeviceViaUpstreamHello(token, presentedHash);
  }

  function readRecruitingBridgeDescriptor() {
    if (!recruitingBridgeFile || !existsSync(recruitingBridgeFile)) return null;
    try {
      const parsed = JSON.parse(readFileSync(recruitingBridgeFile, 'utf8'));
      const port = Number(parsed?.port);
      const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
        return null;
      }
      return { port, token };
    } catch {
      return null;
    }
  }

  function attachUpstreamResponse(msgId, state, upRes) {
    if (state.aborted) {
      try {
        upRes.destroy();
      } catch {}
      return;
    }
    state.upRes = upRes;
    const cleanHeaders = sanitizeResponseHeaders(upRes.headers);
    const declaredLen = Number(cleanHeaders['content-length'] ?? 0);
    if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
      cleanupState(msgId, state, true);
      sendFrame({ t: 'res_error', id: msgId, status: 502, reason: 'response_too_large' });
      return;
    }

    state.responded = true;
    sendFrame({
      t: 'res_start',
      id: msgId,
      status: upRes.statusCode || 502,
      headers: cleanHeaders,
    });

    let bytesSent = 0;
    upRes.on('data', (chunk) => {
      if (state.aborted) return;
      bytesSent += chunk.length;
      if (bytesSent > maxResponseBytes) {
        state.aborted = true;
        cleanupState(msgId, state, true);
        sendFrame({ t: 'res_error', id: msgId, status: 502, reason: 'response_too_large' });
        return;
      }
      sendFrame({ t: 'res_chunk', id: msgId, b64: chunk.toString('base64') });
      if (ws && ws.bufferedAmount > backpressureHighWaterBytes && !state.pausedTimer) {
        upRes.pause();
        state.pausedTimer = setInterval(() => {
          if (state.aborted || !ws || ws.readyState !== WebSocket.OPEN) {
            if (state.pausedTimer) {
              clearInterval(state.pausedTimer);
              state.pausedTimer = null;
            }
            return;
          }
          if (ws.bufferedAmount < backpressureLowWaterBytes) {
            clearInterval(state.pausedTimer);
            state.pausedTimer = null;
            upRes.resume();
          }
        }, backpressurePollMs);
        state.pausedTimer.unref?.();
      }
    });

    upRes.on('end', () => {
      if (state.aborted) return;
      cleanupState(msgId, state, false);
      sendFrame({ t: 'res_end', id: msgId });
    });

    upRes.on('error', (err) => {
      if (state.aborted) return;
      cleanupState(msgId, state, false);
      sendFrame({ t: 'res_error', id: msgId, status: 502, reason: err?.message || 'upstream_stream_error' });
    });
  }

  function flushBufferedRequestBody(state) {
    if (!state.upReq || state.aborted) return;
    while (state.bufferedChunks.length > 0) {
      const chunk = state.bufferedChunks.shift();
      state.upReq.write(chunk);
    }
    if (state.ended) {
      state.upReq.end();
    }
  }

  async function handleRecruitingRequest(msg, state) {
    const auth = await verifyMobileDeviceToken(msg.headers || {});
    if (state.aborted) return;
    if (!auth.ok) {
      cleanupState(msg.id, state, false);
      sendJsonResponse(msg.id, 401, { ok: false, code: 'DEVICE_UNAUTHORIZED' });
      return;
    }

    const bridge = readRecruitingBridgeDescriptor();
    if (!bridge) {
      cleanupState(msg.id, state, false);
      sendJsonResponse(msg.id, 501, {
        ok: false,
        code: 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE',
        message: BRIDGE_UNAVAILABLE_MESSAGE,
      });
      return;
    }

    const rewrittenPath = String(msg.path || '/').replace(
      /^\/__dsh_bots\/recruiting(?=\/|\?|$)/,
      '/recruiting-mobile',
    );
    const forwardHeaders = {};
    for (const [k, v] of Object.entries(msg.headers || {})) {
      const key = k.toLowerCase();
      if (
        key === 'authorization' ||
        key === 'x-oneid-access' ||
        key === 'cookie' ||
        key === 'host' ||
        key === 'x-recruiting-internal-token' ||
        key === 'x-recruiting-device-id'
      ) {
        continue;
      }
      forwardHeaders[key] = v;
    }
    forwardHeaders.host = `127.0.0.1:${bridge.port}`;
    forwardHeaders['x-recruiting-internal-token'] = bridge.token;
    forwardHeaders['x-recruiting-device-id'] = auth.deviceId;

    const upReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: bridge.port,
        method: msg.method || 'GET',
        path: rewrittenPath,
        headers: forwardHeaders,
      },
      (upRes) => attachUpstreamResponse(msg.id, state, upRes),
    );
    state.upReq = upReq;
    upReq.on('error', (err) => {
      if (state.aborted || !active.has(msg.id)) return;
      cleanupState(msg.id, state, false);
      if (!state.responded && (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET' || err?.code === 'EHOSTUNREACH')) {
        sendJsonResponse(msg.id, 501, {
          ok: false,
          code: 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE',
          message: BRIDGE_UNAVAILABLE_MESSAGE,
        });
        return;
      }
      sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'bridge_unreachable' });
    });

    flushBufferedRequestBody(state);
  }

  function handleInternalDshRequest(msg) {
    const id = msg.id;
    const method = String(msg.method || 'GET').toUpperCase();
    const reqPath = String(msg.path || '');
    if (!isAllowedInternalDshRoute(method, reqPath)) {
      sendFrame({
        t: 'internal_dsh_res',
        id,
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: false, code: 'INTERNAL_ROUTE_FORBIDDEN', reason: 'route_not_allowed' }),
      });
      return;
    }

    let targetReqFn = httpRequest;
    let targetProtocol = 'http:';
    let targetHostname = '127.0.0.1';
    let targetPort = 80;
    let targetHostHeader = '';
    let authToken = '';

    if (localBridgeMode) {
      const meta = liveMobileMetaResolver();
      if (!meta || !meta.port || !meta.token) {
        sendFrame({
          t: 'internal_dsh_res',
          id,
          status: 503,
          error: 'dsh_bots_not_running',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ ok: false, reason: 'dsh_bots_not_running' }),
        });
        return;
      }
      targetPort = Number(meta.port);
      targetHostHeader = `127.0.0.1:${targetPort}`;
      authToken = String(meta.token);
    } else {
      targetReqFn = reqFn;
      targetProtocol = upstreamUrl.protocol;
      targetHostname = upstreamUrl.hostname;
      targetPort = upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80);
      targetHostHeader = upstreamHostHeader;
      const liveMeta = liveMobileMetaResolver();
      authToken = String(internalDshToken || liveMeta?.token || '').trim();
    }

    const bodyBuf =
      typeof msg.body === 'string' && msg.body.length > 0 && method !== 'GET'
        ? Buffer.from(msg.body, 'utf8')
        : null;
    if (bodyBuf && bodyBuf.length > 256 * 1024) {
      sendFrame({
        t: 'internal_dsh_res',
        id,
        status: 413,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: false, reason: 'payload_too_large' }),
      });
      return;
    }

    // P1-R2-04 & P1-R3-05: persistent delivery idempotency for `[DINGTALK_DELIVERY_ID:...]` POST /__dsh_bots/send
    let sendDeliveryKey = '';
    if (method === 'POST' && reqPath === '/__dsh_bots/send' && typeof msg.body === 'string') {
      const m = /\[DINGTALK_DELIVERY_ID:([a-zA-Z0-9_-]{4,64})\]/.exec(msg.body);
      if (m) {
        sendDeliveryKey = m[1];
        const cached = internalSendIdempotency.get(sendDeliveryKey);
        if (cached && cached.expiresAt > Date.now()) {
          sendFrame({ t: 'internal_dsh_res', id, ...cached.frame });
          return;
        }
      }
    }

    const headers = {
      accept: 'application/json',
      host: targetHostHeader,
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...(bodyBuf
        ? {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(bodyBuf.length),
          }
        : {}),
    };

    let finished = false;
    const finish = (frame) => {
      if (finished) return;
      finished = true;
      activeInternal.delete(id);
      // P1-R4-05: Cache ONLY verified business-success frames (HTTP 2xx, JSON ok !== false, non-empty message.id)
      if (sendDeliveryKey && isCacheableSendSuccessFrame(frame)) {
        const ts = Date.now();
        internalSendIdempotency.set(sendDeliveryKey, {
          createdAt: ts,
          expiresAt: ts + deliveryIdempotencyTtlMs,
          frame,
        });
        while (internalSendIdempotency.size > deliveryIdempotencyMaxEntries) {
          const oldest = internalSendIdempotency.keys().next().value;
          if (oldest === undefined) break;
          internalSendIdempotency.delete(oldest);
        }
        persistDeliveryIdempotencyStore();
      }
      sendFrame({ t: 'internal_dsh_res', id, ...frame });
    };

    const upReq = targetReqFn(
      {
        protocol: targetProtocol,
        hostname: targetHostname,
        port: targetPort,
        method,
        path: reqPath,
        headers,
        timeout: DEFAULT_INTERNAL_TIMEOUT_MS,
      },
      (upRes) => {
        const chunks = [];
        let total = 0;
        upRes.on('data', (chunk) => {
          if (finished) return;
          total += chunk.length;
          if (total > DEFAULT_MAX_INTERNAL_RESPONSE_BYTES) {
            try {
              upRes.destroy();
            } catch {}
            finish({
              status: 502,
              error: 'response_too_large',
              headers: { 'content-type': 'application/json; charset=utf-8' },
              body: JSON.stringify({ ok: false, reason: 'response_too_large' }),
            });
            return;
          }
          chunks.push(chunk);
        });
        upRes.on('end', () => {
          finish({
            status: upRes.statusCode || 502,
            headers: { 'content-type': String(upRes.headers['content-type'] || 'application/json') },
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        upRes.on('error', (err) => {
          finish({
            status: 502,
            error: err?.message || 'upstream_stream_error',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ ok: false, reason: err?.message || 'upstream_stream_error' }),
          });
        });
      },
    );

    activeInternal.set(id, upReq);
    upReq.on('timeout', () => {
      try {
        upReq.destroy();
      } catch {}
      finish({
        status: 504,
        error: 'upstream_timeout',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: false, reason: 'upstream_timeout' }),
      });
    });
    upReq.on('error', (err) => {
      finish({
        status: 502,
        error: err?.message || 'upstream_unreachable',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ ok: false, reason: err?.message || 'upstream_unreachable' }),
      });
    });
    if (bodyBuf) {
      upReq.write(bodyBuf);
    }
    upReq.end();
  }

  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg.id !== 'string') return;

    if (msg.t === 'internal_dsh_req') {
      handleInternalDshRequest(msg);
      return;
    }

    if (msg.t === 'req_start') {
      const reqPath = String(msg.path || '/');
      const pathname = reqPath.split('?')[0];
      const method = String(msg.method || 'GET').toUpperCase();

      if (localBridgeMode && pathname === `${ROUTE_PREFIX}/mobile/claim`) {
        if (method !== 'POST') {
          sendJsonResponse(msg.id, 405, { ok: false, reason: 'method not allowed' });
          return;
        }
        claimBodies.set(msg.id, { chunks: [], totalBytes: 0 });
        return;
      }

      const state = {
        upReq: null,
        upRes: null,
        pausedTimer: null,
        bufferedChunks: [],
        ended: false,
        aborted: false,
        responded: false,
      };
      active.set(msg.id, state);

      if (isRecruitingMobilePath(reqPath)) {
        void handleRecruitingRequest(msg, state).catch((err) => {
          if (state.aborted || !active.has(msg.id)) return;
          cleanupState(msg.id, state, true);
          sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'recruiting_bridge_error' });
        });
        return;
      }

      if (localBridgeMode) {
        const meta = liveMobileMetaResolver();
        if (!meta) {
          cleanupState(msg.id, state, false);
          sendJsonResponse(msg.id, 503, { ok: false, reason: 'dsh_bots_not_running' });
          return;
        }
        const token = parseBearerToken(msg.headers || {});
        const localHit = token ? verifyDeviceInLocalFile(sha256Hex(token)) : null;
        const isLocalMatch = Boolean(token && meta.token && safeEqualText(token, String(meta.token)));
        if (!localHit && !isLocalMatch) {
          cleanupState(msg.id, state, false);
          sendJsonResponse(msg.id, 401, { ok: false, reason: 'unauthorized' });
          return;
        }
        if (localHit) touchDeviceLastSeen(localHit.deviceId);

        const forwardHeaders = { ...(msg.headers || {}) };
        delete forwardHeaders.origin;
        delete forwardHeaders['sec-fetch-site'];
        delete forwardHeaders.cookie;
        forwardHeaders.host = `127.0.0.1:${meta.port}`;
        forwardHeaders.authorization = `Bearer ${meta.token}`;

        const upReq = httpRequest(
          {
            protocol: 'http:',
            hostname: '127.0.0.1',
            port: meta.port,
            method,
            path: reqPath,
            headers: forwardHeaders,
          },
          (upRes) => attachUpstreamResponse(msg.id, state, upRes),
        );
        state.upReq = upReq;
        upReq.on('error', (err) => {
          if (state.aborted || !active.has(msg.id)) return;
          cleanupState(msg.id, state, false);
          sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'upstream_unreachable' });
        });
        return;
      }

      const headers = { ...(msg.headers || {}), host: upstreamHostHeader };
      const upReq = reqFn(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          method,
          path: reqPath,
          headers,
        },
        (upRes) => attachUpstreamResponse(msg.id, state, upRes),
      );
      state.upReq = upReq;
      upReq.on('error', (err) => {
        if (state.aborted || !active.has(msg.id)) return;
        cleanupState(msg.id, state, false);
        sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'upstream_unreachable' });
      });
    } else if (msg.t === 'req_chunk') {
      if (claimBodies.has(msg.id) && typeof msg.b64 === 'string') {
        const rec = claimBodies.get(msg.id);
        const chunk = Buffer.from(msg.b64, 'base64');
        rec.totalBytes += chunk.length;
        if (rec.totalBytes > CLAIM_MAX_BODY_BYTES) {
          claimBodies.delete(msg.id);
          sendJsonResponse(msg.id, 413, { ok: false, reason: 'payload_too_large' });
          return;
        }
        rec.chunks.push(chunk);
        return;
      }
      const state = active.get(msg.id);
      if (!state || state.aborted || typeof msg.b64 !== 'string') return;
      const chunk = Buffer.from(msg.b64, 'base64');
      if (state.upReq) {
        state.upReq.write(chunk);
      } else {
        state.bufferedChunks.push(chunk);
      }
    } else if (msg.t === 'req_end') {
      if (claimBodies.has(msg.id)) {
        const rec = claimBodies.get(msg.id);
        claimBodies.delete(msg.id);
        const out = handleClaim(Buffer.concat(rec.chunks));
        sendJsonResponse(msg.id, out.status, out.json);
        return;
      }
      const state = active.get(msg.id);
      if (!state || state.aborted) return;
      state.ended = true;
      if (state.upReq) state.upReq.end();
    } else if (msg.t === 'req_abort') {
      claimBodies.delete(msg.id);
      const state = active.get(msg.id);
      if (state) {
        state.aborted = true;
        cleanupState(msg.id, state, true);
      }
    } else if (typeof msg.id === 'string' && msg.id) {
      sendFrame({
        t: 'res_error',
        id: msg.id,
        status: 501,
        reason: `unsupported_frame_type:${String(msg.t || 'unknown')}`,
      });
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = Math.min(reconnectBaseMs * Math.pow(1.5, attempt), reconnectMaxMs);
    attempt += 1;
    reconnectTimer = setTimeout(connect, delay);
    reconnectTimer.unref?.();
  }

  function clearHeartbeat() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function connect() {
    if (stopped) return;
    clearHeartbeat();
    const socket = new WebSocket(gatewayWsUrl, {
      headers: {
        Authorization: `Bearer ${hostId}:${hostSecret}`,
        'X-Agent-Version': '2',
        'X-Agent-Capabilities': 'internal_dsh_req',
      },
      handshakeTimeout: 10_000,
    });
    ws = socket;
    let alive = true;

    socket.on('pong', () => {
      alive = true;
    });

    socket.on('open', () => {
      attempt = 0;
      alive = true;
      sendFrame({
        t: 'agent_hello',
        version: 2,
        capabilities: ['internal_dsh_req'],
      });
      const modeLabel = localBridgeMode ? 'local-bridge mode' : `upstream=${upstreamOrigin}`;
      logger?.info?.(`[agent] connected host=${hostId} -> ${gatewayWsUrl} (${modeLabel})`);
      if (heartbeatIntervalMs > 0) {
        clearHeartbeat();
        heartbeatTimer = setInterval(() => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (!alive) {
            logger?.warn?.('[agent] heartbeat timeout, terminating dead socket to reconnect...');
            try {
              socket.terminate();
            } catch {}
            return;
          }
          alive = false;
          try {
            socket.ping();
          } catch {
            try {
              socket.terminate();
            } catch {}
          }
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      }
    });

    socket.on('message', handleMessage);

    socket.on('close', (code) => {
      if (ws === socket) {
        ws = null;
        clearHeartbeat();
      }
      abortAll();
      if (!stopped) {
        logger?.warn?.(`[agent] disconnected (code=${code}), reconnecting...`);
        scheduleReconnect();
      }
    });

    socket.on('error', (err) => {
      logger?.warn?.(`[agent] socket error: ${err?.message || err}`);
    });
  }

  return {
    start() {
      stopped = false;
      connect();
    },
    async waitConnected(timeoutMs = 5000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (ws && ws.readyState === WebSocket.OPEN) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('tunnel agent failed to connect within timeout');
    },
    async stop() {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearHeartbeat();
      abortAll();
      if (ws) {
        const current = ws;
        ws = null;
        await new Promise((resolve) => {
          if (current.readyState === WebSocket.CLOSED) return resolve();
          current.once('close', resolve);
          try {
            current.close(1000, 'stop');
          } catch {
            resolve();
          }
        });
      }
    },
  };
}

function issueLocalBridgePairUrl() {
  const hostId = (process.env.TUNNEL_HOST_ID || '').trim().toLowerCase();
  const publicBase = (process.env.TUNNEL_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!hostId || !publicBase) {
    console.error('Missing TUNNEL_HOST_ID or TUNNEL_PUBLIC_BASE_URL');
    process.exit(1);
  }
  const pairFile = process.env.DSHBOTS_MOBILE_PAIR_FILE || defaultWorkbenchPath('dshbots-mobile-pair.json');
  const code = b64u(randomBytes(16));
  const expiresAt = Date.now() + PAIR_TTL_MS;
  writePrivateJson(pairFile, { codeHash: sha256Hex(code), expiresAt, createdAt: Date.now() });
  const gatewayUrl = `${publicBase}/h/${hostId}`;
  const name = computerName();
  const pairUrl = `dshbots://pair?u=${encodeURIComponent(gatewayUrl)}&c=${encodeURIComponent(code)}&n=${encodeURIComponent(name)}`;
  console.log(pairUrl);
}

async function runPairCommand() {
  if (!process.env.TUNNEL_UPSTREAM_ORIGIN) {
    issueLocalBridgePairUrl();
    return;
  }
  const hostId = (process.env.TUNNEL_HOST_ID || '').trim().toLowerCase();
  const publicBase = (process.env.TUNNEL_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  const profile = process.env.DSH_PROFILE || 'desktop';
  if (!hostId || !publicBase) {
    console.error('Missing TUNNEL_HOST_ID or TUNNEL_PUBLIC_BASE_URL');
    process.exit(1);
  }
  const candidates = [
    join(homedir(), '.dsh', 'profiles', profile, 'cache', 'bots', 'mobile.json'),
    join(homedir(), '.dsh', 'cache', 'bots', 'mobile.json'),
  ];
  const discovery = candidates.find((p) => existsSync(p));
  if (!discovery) {
    console.error('Could not locate running dsh-bots mobile.json');
    process.exit(1);
  }
  const meta = JSON.parse(readFileSync(discovery, 'utf8'));
  const res = await fetch(`http://127.0.0.1:${meta.port}/__dsh_bots/mobile/pair`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${meta.token}`,
      Host: `127.0.0.1:${meta.port}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    console.error('Failed to issue pairing code:', json);
    process.exit(1);
  }
  const raw = new URL(json.link);
  const code = raw.searchParams.get('c') || '';
  const name = raw.searchParams.get('n') || hostname();
  const gatewayUrl = `${publicBase}/h/${hostId}`;
  const pairUrl = `dshbots://pair?u=${encodeURIComponent(gatewayUrl)}&c=${encodeURIComponent(code)}&n=${encodeURIComponent(name)}`;
  console.log(pairUrl);
}

function runDevicesCommand() {
  const devicesFile = process.env.DSHBOTS_MOBILE_DEVICES_FILE || defaultWorkbenchPath('dshbots-mobile-devices.json');
  const doc = readJsonSafe(devicesFile, { devices: [] });
  const list = Array.isArray(doc?.devices) ? doc.devices : [];
  console.log(
    JSON.stringify(
      list.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadEnvFile(process.env.DSHBOTS_RELAY_ENV_FILE || defaultWorkbenchPath('dshbots-relay.env'));
  if (process.argv[2] === 'pair') {
    await runPairCommand();
  } else if (process.argv[2] === 'devices') {
    runDevicesCommand();
  } else {
    const gatewayWsUrl = process.env.TUNNEL_GATEWAY_WS_URL;
    const hostId = process.env.TUNNEL_HOST_ID;
    const hostSecret = process.env.TUNNEL_HOST_SECRET;
    if (!gatewayWsUrl || !hostId || !hostSecret) {
      console.error('Required env vars: TUNNEL_GATEWAY_WS_URL, TUNNEL_HOST_ID, TUNNEL_HOST_SECRET');
      process.exit(1);
    }
    const localBridgeMode = process.env.TUNNEL_UPSTREAM_MODE !== 'upstream' && !process.env.TUNNEL_UPSTREAM_ORIGIN;
    const agent = createTunnelAgent({ gatewayWsUrl, hostId, hostSecret, localBridgeMode });
    agent.start();
    const stop = async () => {
      await agent.stop();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}

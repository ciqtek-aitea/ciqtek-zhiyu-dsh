#!/usr/bin/env node
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { isRecruitingMobilePath, sanitizeResponseHeaders } from './protocol.mjs';

const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_HIGH_WATER = 4 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_LOW_WATER = 1 * 1024 * 1024;
const DEFAULT_BACKPRESSURE_POLL_MS = 25;
const DEFAULT_DEVICE_VERIFY_TIMEOUT_MS = 1500;
const BRIDGE_UNAVAILABLE_MESSAGE =
  '当前电脑的知遇 DSH 版本暂不支持手机校准台，请升级或重启电脑端 DSH';

function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'utf8');
  const bufB = Buffer.from(b.toLowerCase(), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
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
  mobileDevicesFile = process.env.DSHBOTS_MOBILE_DEVICES_FILE || defaultWorkbenchPath('dshbots-mobile-devices.json'),
  recruitingBridgeFile = process.env.RECRUITING_MOBILE_BRIDGE_FILE || defaultWorkbenchPath('recruiting-mobile.json'),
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
  }

  function verifyDeviceInLocalFile(presentedHash) {
    if (!mobileDevicesFile || !existsSync(mobileDevicesFile)) return null;
    try {
      const parsed = JSON.parse(readFileSync(mobileDevicesFile, 'utf8'));
      const devices = Array.isArray(parsed?.devices) ? parsed.devices : [];
      for (const dev of devices) {
        if (dev && typeof dev.hash === 'string' && safeEqualHex(presentedHash, dev.hash)) {
          const deviceId = typeof dev.id === 'string' && dev.id.trim()
            ? dev.id.trim()
            : `dev-${presentedHash.slice(0, 12)}`;
          return { ok: true, deviceId };
        }
      }
    } catch {
      // Fall through to upstream live hello check
    }
    return null;
  }

  function verifyDeviceViaUpstreamHello(token, presentedHash) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const probeReq = reqFn(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          method: 'GET',
          path: '/__dsh_bots/mobile/hello',
          headers: {
            host: upstreamHostHeader,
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
    if (localHit) return localHit;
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

  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg.id !== 'string') return;

    if (msg.t === 'req_start') {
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

      if (isRecruitingMobilePath(msg.path)) {
        void handleRecruitingRequest(msg, state).catch((err) => {
          if (state.aborted || !active.has(msg.id)) return;
          cleanupState(msg.id, state, true);
          sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'recruiting_bridge_error' });
        });
        return;
      }

      const headers = { ...(msg.headers || {}), host: upstreamHostHeader };
      const upReq = reqFn(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
          method: msg.method || 'GET',
          path: msg.path || '/',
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
      const state = active.get(msg.id);
      if (!state || state.aborted || typeof msg.b64 !== 'string') return;
      const chunk = Buffer.from(msg.b64, 'base64');
      if (state.upReq) {
        state.upReq.write(chunk);
      } else {
        state.bufferedChunks.push(chunk);
      }
    } else if (msg.t === 'req_end') {
      const state = active.get(msg.id);
      if (!state || state.aborted) return;
      state.ended = true;
      if (state.upReq) state.upReq.end();
    } else if (msg.t === 'req_abort') {
      const state = active.get(msg.id);
      if (state) {
        state.aborted = true;
        cleanupState(msg.id, state, true);
      }
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = Math.min(reconnectBaseMs * Math.pow(1.5, attempt), reconnectMaxMs);
    attempt += 1;
    reconnectTimer = setTimeout(connect, delay);
    reconnectTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    const socket = new WebSocket(gatewayWsUrl, {
      headers: {
        Authorization: `Bearer ${hostId}:${hostSecret}`,
        'X-Agent-Version': '1',
      },
      handshakeTimeout: 10_000,
    });
    ws = socket;

    socket.on('open', () => {
      attempt = 0;
      logger?.info?.(`[agent] connected host=${hostId} -> ${gatewayWsUrl} (upstream=${upstreamOrigin})`);
    });

    socket.on('message', handleMessage);

    socket.on('close', (code) => {
      if (ws === socket) ws = null;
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

async function runPairCommand() {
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

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === 'pair') {
    await runPairCommand();
  } else {
    const gatewayWsUrl = process.env.TUNNEL_GATEWAY_WS_URL;
    const hostId = process.env.TUNNEL_HOST_ID;
    const hostSecret = process.env.TUNNEL_HOST_SECRET;
    if (!gatewayWsUrl || !hostId || !hostSecret) {
      console.error('Required env vars: TUNNEL_GATEWAY_WS_URL, TUNNEL_HOST_ID, TUNNEL_HOST_SECRET');
      process.exit(1);
    }
    const agent = createTunnelAgent({ gatewayWsUrl, hostId, hostSecret });
    agent.start();
    const stop = async () => {
      await agent.stop();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}

#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir, hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { sanitizeResponseHeaders } from './protocol.mjs';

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

  /** @type {Map<string, import('node:http').ClientRequest>} */
  const active = new Map();

  function sendFrame(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function abortAll() {
    for (const [id, req] of active) {
      active.delete(id);
      try {
        req.destroy();
      } catch {}
    }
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
        (upRes) => {
          sendFrame({
            t: 'res_start',
            id: msg.id,
            status: upRes.statusCode || 502,
            headers: sanitizeResponseHeaders(upRes.headers),
          });
          upRes.on('data', (chunk) => {
            sendFrame({ t: 'res_chunk', id: msg.id, b64: chunk.toString('base64') });
          });
          upRes.on('end', () => {
            active.delete(msg.id);
            sendFrame({ t: 'res_end', id: msg.id });
          });
          upRes.on('error', (err) => {
            active.delete(msg.id);
            sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'upstream_stream_error' });
          });
        },
      );
      active.set(msg.id, upReq);
      upReq.on('error', (err) => {
        if (!active.has(msg.id)) return;
        active.delete(msg.id);
        sendFrame({ t: 'res_error', id: msg.id, status: 502, reason: err?.message || 'upstream_unreachable' });
      });
    } else if (msg.t === 'req_chunk') {
      const upReq = active.get(msg.id);
      if (upReq && typeof msg.b64 === 'string') {
        upReq.write(Buffer.from(msg.b64, 'base64'));
      }
    } else if (msg.t === 'req_end') {
      const upReq = active.get(msg.id);
      if (upReq) upReq.end();
    } else if (msg.t === 'req_abort') {
      const upReq = active.get(msg.id);
      if (upReq) {
        active.delete(msg.id);
        try {
          upReq.destroy();
        } catch {}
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

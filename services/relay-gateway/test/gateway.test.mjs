import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createTunnelAgent } from '../src/agent.mjs';
import { createGateway } from '../src/gateway.mjs';

function startMockDshBots(name, expectedToken) {
  let abortedStreams = 0;
  const server = createServer((req, res) => {
    // Verify Host header is rewritten to the upstream address
    if (!req.headers.host || req.headers.host.includes('gateway')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, reason: 'bad_host' }));
    }
    if (req.headers.cookie) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, reason: 'cookie_leaked' }));
    }
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
    }
    if (req.url === '/__dsh_bots/mobile/hello') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, host: name }));
    }
    if (req.url === '/__dsh_bots/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: ping\ndata: {"n":1}\n\n');
      const timer = setInterval(() => {
        res.write('event: tick\ndata: {"n":2}\n\n');
      }, 30);
      req.on('close', () => {
        clearInterval(timer);
        abortedStreams += 1;
      });
      return;
    }
    if (req.url === '/__dsh_bots/upload' && req.method === 'POST') {
      const hash = createHash('sha256');
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        hash.update(c);
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, size, sha256: hash.digest('hex') }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, reason: 'not_found' }));
  });
  return {
    server,
    get abortedStreams() {
      return abortedStreams;
    },
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const { port } = server.address();
      return `http://127.0.0.1:${port}`;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

const silent = { info() {}, warn() {}, error() {} };

test('G01-G05: multi-tenant routing, SSE streaming+abort, 2MB upload, isolation/revocation, offline+reconnect', async () => {
  const gw = createGateway({ dbPath: ':memory:', heartbeatMs: 0, logger: silent });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;
  const gwWs = `ws://127.0.0.1:${addr.port}/agent/connect`;

  const hostA = gw.store.issue({ hostId: 'hr-alice', label: 'Alice Mac' });
  const hostB = gw.store.issue({ hostId: 'hr-bob', label: 'Bob Mac' });

  const mockA = startMockDshBots('alice', 'tok-alice-123');
  const mockB = startMockDshBots('bob', 'tok-bob-456');
  const upA = await mockA.listen();
  const upB = await mockB.listen();

  const agentA = createTunnelAgent({ gatewayWsUrl: gwWs, hostId: hostA.hostId, hostSecret: hostA.secret, upstreamOrigin: upA, reconnectBaseMs: 50, logger: silent });
  const agentB = createTunnelAgent({ gatewayWsUrl: gwWs, hostId: hostB.hostId, hostSecret: hostB.secret, upstreamOrigin: upB, reconnectBaseMs: 50, logger: silent });

  try {
    agentA.start();
    agentB.start();
    await Promise.all([agentA.waitConnected(), agentB.waitConnected()]);

    // Healthz shows count + OneID toggle only (no hostId leakage)
    const hz = await (await fetch(`${gwHttp}/healthz`)).json();
    assert.deepEqual(hz, { ok: true, onlineHosts: 2, oneidEnabled: false });

    // G01: Multi-tenant concurrent routing + Cookie stripped
    const [resA, resB] = await Promise.all([
      fetch(`${gwHttp}/h/hr-alice/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-alice-123', Cookie: 'session=secret' } }),
      fetch(`${gwHttp}/h/hr-bob/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-bob-456' } }),
    ]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.deepEqual(await resA.json(), { ok: true, host: 'alice' });
    assert.deepEqual(await resB.json(), { ok: true, host: 'bob' });

    // G04: Cross-tenant token rejected (401) & browser Origin rejected (403)
    const cross = await fetch(`${gwHttp}/h/hr-bob/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-alice-123' } });
    assert.equal(cross.status, 401);
    const csrf = await fetch(`${gwHttp}/h/hr-alice/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-alice-123', Origin: 'https://evil.example' } });
    assert.equal(csrf.status, 403);

    // G02: SSE streaming + client abort propagates req_abort to upstream
    const ac = new AbortController();
    const sseRes = await fetch(`${gwHttp}/h/hr-alice/__dsh_bots/events`, {
      headers: { Authorization: 'Bearer tok-alice-123' },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    assert.match(text, /event: ping/);
    ac.abort();
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(mockA.abortedStreams >= 1, 'upstream SSE should abort when client disconnects');

    // G03: 2MB binary upload SHA-256 integrity
    const payload = randomBytes(2 * 1024 * 1024);
    const wantHash = createHash('sha256').update(payload).digest('hex');
    const upRes = await fetch(`${gwHttp}/h/hr-alice/__dsh_bots/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-alice-123', 'Content-Type': 'application/octet-stream' },
      body: payload,
    });
    assert.equal(upRes.status, 200);
    const upJson = await upRes.json();
    assert.equal(upJson.size, payload.length);
    assert.equal(upJson.sha256, wantHash);

    // G05: Offline degradation (host-b stops -> 503 without impacting host-a, then reconnects -> 200)
    await agentB.stop();
    await new Promise((r) => setTimeout(r, 50));
    const offlineB = await fetch(`${gwHttp}/h/hr-bob/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-bob-456' } });
    assert.equal(offlineB.status, 503);
    const stillAliveA = await fetch(`${gwHttp}/h/hr-alice/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-alice-123' } });
    assert.equal(stillAliveA.status, 200);

    agentB.start();
    await agentB.waitConnected();
    const recoveredB = await fetch(`${gwHttp}/h/hr-bob/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-bob-456' } });
    assert.equal(recoveredB.status, 200);

    // G04 (Revocation): Revoking hr-bob immediately blocks requests with 403
    gw.store.revoke('hr-bob');
    const revokedB = await fetch(`${gwHttp}/h/hr-bob/__dsh_bots/mobile/hello`, { headers: { Authorization: 'Bearer tok-bob-456' } });
    assert.equal(revokedB.status, 403);
  } finally {
    await agentA.stop();
    await agentB.stop();
    await mockA.close();
    await mockB.close();
    await gw.close();
  }
});

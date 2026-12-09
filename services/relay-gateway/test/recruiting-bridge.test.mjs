import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createTunnelAgent } from '../src/agent.mjs';
import { createGateway } from '../src/gateway.mjs';

const silent = { info() {}, warn() {}, error() {} };

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeJwt(payload, privateKey, kid = 'k1') {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function startMockOneId() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const codes = new Map();
  let baseUrl = '';

  const server = createServer((req, res) => {
    const url = new URL(req.url, baseUrl || 'http://127.0.0.1');
    const json = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth2/authorize`,
        token_endpoint: `${baseUrl}/oauth2/token`,
        userinfo_endpoint: `${baseUrl}/oauth2/userinfo`,
        jwks_uri: `${baseUrl}/.well-known/jwks.json`,
        revocation_endpoint: `${baseUrl}/oauth2/revoke`,
        end_session_endpoint: `${baseUrl}/oauth2/logout`,
      });
    }
    if (url.pathname === '/.well-known/jwks.json') {
      return json(200, { keys: [jwk] });
    }
    if (url.pathname === '/oauth2/token' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const rec = codes.get(form.get('code'));
        if (!rec) return json(400, { error: 'invalid_grant' });
        codes.delete(form.get('code'));
        const nowSec = Math.floor(Date.now() / 1000);
        const access = makeJwt(
          {
            iss: baseUrl,
            aud: 'ciqtek-zhiyu-dsh',
            sub: rec.sub,
            sid: 'sid-rec',
            client_id: 'ciqtek-zhiyu-dsh-mobile',
            scope: 'openid profile',
            token_use: 'access_token',
            exp: nowSec + 900,
          },
          privateKey,
        );
        const idToken = makeJwt(
          { iss: baseUrl, aud: 'ciqtek-zhiyu-dsh-mobile', sub: rec.sub, nonce: rec.nonce, exp: nowSec + 900 },
          privateKey,
        );
        return json(200, {
          access_token: access,
          id_token: idToken,
          refresh_token: 'oneid-rt-rec',
          token_type: 'Bearer',
          expires_in: 900,
        });
      });
      return;
    }
    if (url.pathname === '/oauth2/userinfo') {
      return json(200, { sub: 'emp-oneid-888', name: '张敏 HR', status: 'active' });
    }
    if (url.pathname === '/oauth2/revoke' || url.pathname === '/oauth2/logout') {
      return json(200, { ok: true });
    }
    json(404, { error: 'not_found' });
  });

  return {
    issueCode(code, { challenge, nonce, sub = 'emp-oneid-888' }) {
      codes.set(code, { challenge, nonce, sub });
    },
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      return baseUrl;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

async function loginOneId(gwHttp, mockOneId, code = 'code-1') {
  const start = await (
    await fetch(`${gwHttp}/auth/oneid/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'interactive' }),
    })
  ).json();
  const authUrl = new URL(start.authorizeUrl);
  mockOneId.issueCode(code, {
    challenge: authUrl.searchParams.get('code_challenge'),
    nonce: authUrl.searchParams.get('nonce'),
  });
  await fetch(
    `${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=${code}`,
    { redirect: 'manual' },
  );
  return await (
    await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: start.loginId, pollToken: start.pollToken }),
    })
  ).json();
}

function startMockDshBots(validFallbackTokens = new Set()) {
  let helloHits = 0;
  const server = createServer((req, res) => {
    if (req.url === '/__dsh_bots/mobile/hello') {
      helloHits += 1;
      const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization || ''));
      if (m && validFallbackTokens.has(m[1])) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, deviceId: 'dev-upstream-fallback' }));
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, reason: 'unauthorized' }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  return {
    get helloHits() {
      return helloHits;
    },
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

function startMockRecruitingBridge(internalToken, pdfPayload) {
  const received = [];
  const pdfSha = sha256Hex(pdfPayload);
  const etag = `"sha256-${pdfSha}"`;

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body: bodyText,
      });

      if (req.headers['x-recruiting-internal-token'] !== internalToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED_INTERNAL_TOKEN' }));
      }

      if (req.url === '/recruiting-mobile/health' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            ok: true,
            bridgeVersion: 1,
            features: ['calibration', 'zhiyu_push', 'pdf_stream'],
          }),
        );
      }

      if (req.url === '/recruiting-mobile/talent-pool/u-1/attachment' && req.method === 'GET') {
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag, 'x-attachment-sha256': pdfSha, 'cache-control': 'private, no-store' });
          return res.end();
        }
        res.writeHead(200, {
          'content-type': 'application/pdf',
          'content-length': String(pdfPayload.length),
          etag,
          'x-attachment-sha256': pdfSha,
          'cache-control': 'private, no-store',
        });
        return res.end(pdfPayload);
      }

      if (req.url === '/recruiting-mobile/talent-pool/u-1/calibration' && req.method === 'PATCH') {
        const parsed = bodyText ? JSON.parse(bodyText) : {};
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(
          JSON.stringify({
            ok: true,
            data: {
              uid: 'u-1',
              humanVerdict: parsed.humanVerdict,
              actorSub: req.headers['x-ciqtek-oneid-sub'] || null,
              deviceId: req.headers['x-recruiting-device-id'] || null,
            },
          }),
        );
      }

      if (req.url === '/recruiting-mobile/oversized' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        const chunk = Buffer.alloc(64 * 1024, 0x5a);
        for (let i = 0; i < 40; i += 1) {
          res.write(chunk);
        }
        return res.end();
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'ROUTE_NOT_FOUND' }));
    });
  });

  return {
    received,
    pdfSha,
    etag,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return server.address().port;
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

test('E-MC-03: Gateway OneID + Agent dev-* dual auth, spoofed-header stripping, 501 fallback, streaming PDF & calibration PATCH, open-source mode, and maxResponseBytes guard', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'relay-recruiting-test-'));
  const devicesFile = join(workDir, 'dshbots-mobile-devices.json');
  const bridgeFile = join(workDir, 'recruiting-mobile.json');

  const devToken = 'dev-valid-mobile-token-987654';
  const fallbackOnlyToken = 'dev-upstream-only-token-555';
  const internalToken = randomBytes(32).toString('hex');
  const pdfPayload = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(512 * 1024), Buffer.from('\n%%EOF\n')]);

  writeFileSync(
    devicesFile,
    JSON.stringify({
      version: 1,
      devices: [
        {
          id: 'dev-iphone-hr',
          name: 'HR iPhone',
          hash: sha256Hex(devToken),
          createdAt: Date.now(),
        },
      ],
    }),
    { mode: 0o600 },
  );

  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();
  const mockBots = startMockDshBots(new Set([devToken, fallbackOnlyToken]));
  const upstreamOrigin = await mockBots.listen();
  const mockBridge = startMockRecruitingBridge(internalToken, pdfPayload);
  const bridgePort = await mockBridge.listen();

  writeFileSync(
    bridgeFile,
    JSON.stringify({
      version: 1,
      port: bridgePort,
      token: internalToken,
      pid: process.pid,
      updatedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    maxResponseBytes: 1024 * 1024, // 1MB cap for fast test verification
    logger: silent,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret',
      redirectUri: 'https://gw.example.test/auth/oneid/callback',
      sessionSecret: 'test-session-secret',
    },
  });
  const gwAddr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${gwAddr.port}`;
  const gwWs = `ws://127.0.0.1:${gwAddr.port}/agent/connect`;
  const host = gw.store.issue({ hostId: 'hr-neo', label: 'HR Mac' });

  const agent = createTunnelAgent({
    gatewayWsUrl: gwWs,
    hostId: host.hostId,
    hostSecret: host.secret,
    upstreamOrigin,
    mobileDevicesFile: devicesFile,
    recruitingBridgeFile: bridgeFile,
    maxResponseBytes: 1024 * 1024,
    reconnectBaseMs: 50,
    logger: silent,
  });

  // Also test open-source mode (OneID disabled)
  const ossGw = createGateway({ dbPath: ':memory:', heartbeatMs: 0, logger: silent });
  const ossAddr = await ossGw.listen(0, '127.0.0.1');
  const ossHttp = `http://127.0.0.1:${ossAddr.port}`;
  const ossWs = `ws://127.0.0.1:${ossAddr.port}/agent/connect`;
  const ossHost = ossGw.store.issue({ hostId: 'hr-oss', label: 'OSS Mac' });
  const ossAgent = createTunnelAgent({
    gatewayWsUrl: ossWs,
    hostId: ossHost.hostId,
    hostSecret: ossHost.secret,
    upstreamOrigin,
    mobileDevicesFile: devicesFile,
    recruitingBridgeFile: bridgeFile,
    reconnectBaseMs: 50,
    logger: silent,
  });

  try {
    agent.start();
    ossAgent.start();
    await Promise.all([agent.waitConnected(), ossAgent.waitConnected()]);

    // 1. Missing X-OneID-Access -> Gateway returns 401 ONEID_SESSION_REQUIRED with 0 requests to agent/bridge
    const noOneIdRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: { Authorization: `Bearer ${devToken}` },
    });
    assert.equal(noOneIdRes.status, 401);
    const noOneIdJson = await noOneIdRes.json();
    assert.equal(noOneIdJson.code, 'ONEID_SESSION_REQUIRED');
    assert.equal(mockBridge.received.length, 0, 'agent/bridge must receive 0 requests when OneID fails');

    // 2. Valid OneID + valid dev-* token + spoofed identity/internal headers -> stripped & replaced cleanly
    const session1 = await loginOneId(gwHttp, mockOneId, 'code-valid-1');
    assert.equal(session1.status, 'authorized');

    const okHealth = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session1.accessToken,
        'X-CIQTEK-OneID-Sub': 'spoofed-evil-sub',
        'X-Recruiting-Internal-Token': 'spoofed-internal-token',
        'X-Recruiting-Device-Id': 'spoofed-device-id',
        Cookie: 'secret=do-not-forward',
      },
    });
    assert.equal(okHealth.status, 200);
    assert.deepEqual(await okHealth.json(), {
      ok: true,
      bridgeVersion: 1,
      features: ['calibration', 'zhiyu_push', 'pdf_stream'],
    });
    assert.equal(mockBridge.received.length, 1);
    const fwdHeaders = mockBridge.received[0].headers;
    assert.equal(fwdHeaders['x-ciqtek-oneid-sub'], 'emp-oneid-888');
    assert.equal(fwdHeaders['x-recruiting-internal-token'], internalToken);
    assert.equal(fwdHeaders['x-recruiting-device-id'], 'dev-iphone-hr');
    assert.equal(fwdHeaders.authorization, undefined);
    assert.equal(fwdHeaders['x-oneid-access'], undefined);
    assert.equal(fwdHeaders.cookie, undefined);

    // 3. Real end-to-end streaming PDF download + ETag/304 + PATCH calibration body delivery
    const pdfRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/talent-pool/u-1/attachment`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session1.accessToken,
      },
    });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('etag'), mockBridge.etag);
    const gotPdf = Buffer.from(await pdfRes.arrayBuffer());
    assert.equal(sha256Hex(gotPdf), mockBridge.pdfSha);

    const pdf304 = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/talent-pool/u-1/attachment`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session1.accessToken,
        'If-None-Match': mockBridge.etag,
      },
    });
    assert.equal(pdf304.status, 304);
    assert.equal((await pdf304.arrayBuffer()).byteLength, 0);

    const patchRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/talent-pool/u-1/calibration`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session1.accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ humanVerdict: 'aligned', calibrationNote: '很契合' }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.deepEqual(patchJson.data, {
      uid: 'u-1',
      humanVerdict: 'aligned',
      actorSub: 'emp-oneid-888',
      deviceId: 'dev-iphone-hr',
    });

    // 4. Upstream fallback verification (when token is not in local devicesFile, verify via :7878 /mobile/hello)
    const fallbackRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${fallbackOnlyToken}`,
        'X-OneID-Access': session1.accessToken,
      },
    });
    assert.equal(fallbackRes.status, 200);
    assert.ok(mockBots.helloHits >= 1);

    // 5. Revoked dev-* device token -> Agent returns 401 DEVICE_UNAUTHORIZED and bridge receives 0 requests
    const countBeforeBadDev = mockBridge.received.length;
    const badDevRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: 'Bearer dev-revoked-token-000',
        'X-OneID-Access': session1.accessToken,
      },
    });
    assert.equal(badDevRes.status, 401);
    const badDevJson = await badDevRes.json();
    assert.equal(badDevJson.code, 'DEVICE_UNAUTHORIZED');
    assert.equal(mockBridge.received.length, countBeforeBadDev);

    // 6. OneID logout -> Gateway blocks immediately with 401 and 0 requests reach agent/bridge
    await fetch(`${gwHttp}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session1.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'local' }),
    });
    const countBeforeLoggedOut = mockBridge.received.length;
    const afterLogoutRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session1.accessToken,
      },
    });
    assert.equal(afterLogoutRes.status, 401);
    assert.equal((await afterLogoutRes.json()).code, 'ONEID_SESSION_REQUIRED');
    assert.equal(mockBridge.received.length, countBeforeLoggedOut);

    // 7. Resigned / disabled OneID user -> Gateway blocks with 401 (user_disabled) and 0 requests reach agent
    const session2 = await loginOneId(gwHttp, mockOneId, 'code-valid-2');
    gw.store.db.prepare("UPDATE mobile_sessions SET user_status = 'disabled' WHERE oneid_sub = ?").run('emp-oneid-888');
    const countBeforeDisabled = mockBridge.received.length;
    const disabledRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session2.accessToken,
      },
    });
    assert.equal(disabledRes.status, 401);
    const disabledJson = await disabledRes.json();
    assert.equal(disabledJson.code, 'ONEID_SESSION_REQUIRED');
    assert.equal(disabledJson.reason, 'user_disabled');
    assert.equal(mockBridge.received.length, countBeforeDisabled);

    // 8. Open-source mode (no OneID configured): works with dev-* token only, still strips spoofed headers
    const ossRes = await fetch(`${ossHttp}/h/hr-oss/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-CIQTEK-OneID-Sub': 'spoofed-in-oss',
      },
    });
    assert.equal(ossRes.status, 200);
    const lastReq = mockBridge.received[mockBridge.received.length - 1];
    assert.equal(lastReq.headers['x-ciqtek-oneid-sub'], undefined);
    assert.equal(lastReq.headers['x-recruiting-device-id'], 'dev-iphone-hr');

    // 9. Oversized response (> maxResponseBytes) aborts cleanly
    const session3 = await loginOneId(gwHttp, mockOneId, 'code-valid-3');
    let oversizeAborted = false;
    try {
      const overRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/oversized`, {
        headers: {
          Authorization: `Bearer ${devToken}`,
          'X-OneID-Access': session3.accessToken,
        },
      });
      await overRes.arrayBuffer();
      if (overRes.status === 502) oversizeAborted = true;
    } catch {
      oversizeAborted = true;
    }
    assert.equal(oversizeAborted, true, 'oversized response stream must be aborted by maxResponseBytes guard');

    // 10. Legacy desktop (missing recruiting-mobile.json) -> 501 RECRUITING_MOBILE_BRIDGE_UNAVAILABLE, WSS & /mobile/hello unaffected!
    rmSync(bridgeFile, { force: true });
    const legacyRes = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/recruiting/health`, {
      headers: {
        Authorization: `Bearer ${devToken}`,
        'X-OneID-Access': session3.accessToken,
      },
    });
    assert.equal(legacyRes.status, 501);
    const legacyJson = await legacyRes.json();
    assert.equal(legacyJson.code, 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE');

    // Existing /__dsh_bots/mobile/hello still works cleanly over same WSS tunnel!
    const chatHello = await fetch(`${gwHttp}/h/hr-neo/__dsh_bots/mobile/hello`, {
      headers: { Authorization: `Bearer ${devToken}` },
    });
    assert.equal(chatHello.status, 200);
  } finally {
    await agent.stop();
    await ossAgent.stop();
    await mockBridge.close();
    await mockBots.close();
    await gw.close();
    await ossGw.close();
    await mockOneId.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('E-MC-03b: localBridgeMode unifies /mobile/claim + persistent dev-* token forwarding + recruiting bridge', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'relay-local-bridge-'));
  const localToken = `local-${randomBytes(12).toString('hex')}`;
  const internalToken = randomBytes(16).toString('hex');
  const pairCode = `pair-${randomBytes(8).toString('hex')}`;
  const devicesFile = join(workDir, 'dshbots-mobile-devices.json');
  const pairFile = join(workDir, 'dshbots-mobile-pair.json');
  const bridgeFile = join(workDir, 'recruiting-mobile.json');

  writeFileSync(pairFile, JSON.stringify({ codeHash: sha256Hex(pairCode), expiresAt: Date.now() + 60_000 }));

  let lastLocalAuth = '';
  const mockLocalBots = createServer((req, res) => {
    lastLocalAuth = String(req.headers.authorization || '');
    if (lastLocalAuth !== `Bearer ${localToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, reason: 'bad_local_token' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: 'local-bots' }));
  });
  await new Promise((r) => mockLocalBots.listen(0, '127.0.0.1', r));
  const localBotsPort = mockLocalBots.address().port;

  let lastBridgeDeviceId = '';
  const mockBridge = createServer((req, res) => {
    if (req.headers['x-recruiting-internal-token'] !== internalToken) {
      res.writeHead(401);
      res.end();
      return;
    }
    lastBridgeDeviceId = String(req.headers['x-recruiting-device-id'] || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bridgeVersion: 1 }));
  });
  await new Promise((r) => mockBridge.listen(0, '127.0.0.1', r));
  const bridgePort = mockBridge.address().port;
  writeFileSync(bridgeFile, JSON.stringify({ version: 1, port: bridgePort, token: internalToken }));

  const gw = createGateway({ dbPath: ':memory:', heartbeatMs: 0, logger: silent });
  let agent = null;
  try {
    const gwAddr = await gw.listen(0, '127.0.0.1');
    const gwHttp = `http://127.0.0.1:${gwAddr.port}`;
    const host = gw.store.issue({ hostId: 'hr-local-bridge', label: 'Neo' });

    agent = createTunnelAgent({
      gatewayWsUrl: `ws://127.0.0.1:${gwAddr.port}/agent/connect`,
      hostId: host.hostId,
      hostSecret: host.secret,
      localBridgeMode: true,
      mobileDevicesFile: devicesFile,
      pairFile,
      recruitingBridgeFile: bridgeFile,
      liveMobileMetaResolver: () => ({ port: localBotsPort, token: localToken }),
      heartbeatIntervalMs: 0,
      logger: silent,
    });

    agent.start();
    await agent.waitConnected(5000);

    // 1. Pair claim issues persistent dev-* token and writes dshbots-mobile-devices.json
    const claimRes = await fetch(`${gwHttp}/h/hr-local-bridge/__dsh_bots/mobile/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pairCode, name: 'HR iPhone' }),
    });
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();
    assert.equal(claimJson.ok, true);
    assert.match(claimJson.deviceId, /^dev-/);
    assert.ok(claimJson.token);

    // 2. Normal Bots request swaps persistent dev-* token -> live localToken transparently
    const botsRes = await fetch(`${gwHttp}/h/hr-local-bridge/__dsh_bots/mobile/hello`, {
      headers: { Authorization: `Bearer ${claimJson.token}` },
    });
    assert.equal(botsRes.status, 200);
    assert.equal(lastLocalAuth, `Bearer ${localToken}`);

    // 3. Recruiting calibration request routes to loopback bridge with verified deviceId
    const recRes = await fetch(`${gwHttp}/h/hr-local-bridge/__dsh_bots/recruiting/health`, {
      headers: { Authorization: `Bearer ${claimJson.token}` },
    });
    assert.equal(recRes.status, 200);
    assert.equal(lastBridgeDeviceId, claimJson.deviceId);

    // 4. Revoking device immediately rejects both Bots chat and Recruiting calibration
    writeFileSync(devicesFile, JSON.stringify({ version: 1, devices: [] }));
    const revokedBots = await fetch(`${gwHttp}/h/hr-local-bridge/__dsh_bots/mobile/hello`, {
      headers: { Authorization: `Bearer ${claimJson.token}` },
    });
    const revokedRec = await fetch(`${gwHttp}/h/hr-local-bridge/__dsh_bots/recruiting/health`, {
      headers: { Authorization: `Bearer ${claimJson.token}` },
    });
    assert.equal(revokedBots.status, 401);
    assert.equal(revokedRec.status, 401);
  } finally {
    if (agent) await agent.stop();
    await new Promise((r) => mockBridge.close(() => r()));
    await new Promise((r) => mockLocalBots.close(() => r()));
    await gw.close();
    rmSync(workDir, { recursive: true, force: true });
  }
});

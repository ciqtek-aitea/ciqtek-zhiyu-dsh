import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createGateway } from '../src/gateway.mjs';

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
  let userStatus = 'active';
  let badNonce = false;
  let refreshUpstreamStatus = 200;
  let globalLogoutCalls = 0;
  let revokeCalls = 0;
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
        const grant = form.get('grant_type');
        const nowSec = Math.floor(Date.now() / 1000);
        if (grant === 'authorization_code') {
          const rec = codes.get(form.get('code'));
          if (!rec) return json(400, { error: 'invalid_grant' });
          codes.delete(form.get('code'));
          const expectedChallenge = createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
          if (expectedChallenge !== rec.challenge) return json(400, { error: 'invalid_pkce' });
          const access = makeJwt(
            { iss: baseUrl, aud: 'ciqtek-zhiyu-dsh', sub: rec.sub, sid: 'sid-1', jti: 'j1', client_id: 'ciqtek-zhiyu-dsh-mobile', scope: 'openid profile', token_use: 'access_token', exp: nowSec + 900 },
            privateKey,
          );
          const idToken = makeJwt(
            { iss: baseUrl, aud: 'ciqtek-zhiyu-dsh-mobile', sub: rec.sub, nonce: badNonce ? 'wrong-nonce' : rec.nonce, exp: nowSec + 900 },
            privateKey,
          );
          return json(200, { access_token: access, id_token: idToken, refresh_token: 'oneid-rt-1', token_type: 'Bearer', expires_in: 900 });
        }
        if (grant === 'refresh_token') {
          if (refreshUpstreamStatus >= 500) {
            return json(refreshUpstreamStatus, { error: 'temporarily_unavailable' });
          }
          if (form.get('refresh_token') !== 'oneid-rt-1' && form.get('refresh_token') !== 'oneid-rt-2') {
            return json(400, { error: 'invalid_grant' });
          }
          const access = makeJwt(
            { iss: baseUrl, aud: 'ciqtek-zhiyu-dsh', sub: 'u-1001', sid: 'sid-1', jti: 'j2', client_id: 'ciqtek-zhiyu-dsh-mobile', scope: 'openid profile', token_use: 'access_token', exp: nowSec + 900 },
            privateKey,
          );
          return json(200, { access_token: access, refresh_token: 'oneid-rt-2', token_type: 'Bearer', expires_in: 900 });
        }
        return json(400, { error: 'unsupported_grant_type' });
      });
      return;
    }
    if (url.pathname === '/oauth2/userinfo') {
      return json(200, {
        sub: 'u-1001',
        name: 'Alice CIQTEK',
        email: 'alice@ciqtek.com',
        employee_no: 'CQ0182',
        status: userStatus,
      });
    }
    if (url.pathname === '/oauth2/revoke') {
      revokeCalls += 1;
      res.writeHead(200);
      return res.end();
    }
    if (url.pathname === '/oauth2/logout' && req.method === 'POST') {
      globalLogoutCalls += 1;
      return json(200, { ok: true });
    }
    json(404, { error: 'not_found' });
  });

  return {
    issueCode(code, { challenge, nonce, sub = 'u-1001' }) {
      codes.set(code, { challenge, nonce, sub });
    },
    setUserStatus(s) {
      userStatus = s;
    },
    setBadNonce(v) {
      badNonce = v;
    },
    setRefreshUpstreamStatus(code) {
      refreshUpstreamStatus = code;
    },
    get counts() {
      return { globalLogoutCalls, revokeCalls };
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

const silent = { info() {}, warn() {}, error() {} };

test('O01-O05: OneID BFF login, JWKS RS256, nonce/PKCE, replay protection, disabled user, local & global logout', async () => {
  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();
  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret-value',
      redirectUri: 'https://gw.example.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-encryption-key',
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;

  try {
    // O04a: Silent login returning login_required consumes state once and redirects to fixed deep link
    const silentStart = await (await fetch(`${gwHttp}/auth/oneid/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'silent' }),
    })).json();
    assert.equal(silentStart.ok, true);
    const silentAuthUrl = new URL(silentStart.authorizeUrl);
    assert.equal(silentAuthUrl.searchParams.get('prompt'), 'none');

    const silentCb = await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(silentAuthUrl.searchParams.get('state'))}&error=login_required`, { redirect: 'manual' });
    assert.equal(silentCb.status, 302);
    assert.equal(silentCb.headers.get('location'), 'dshbots://oneid?status=login_required&reason=login_required');

    const silentEx = await (await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: silentStart.loginId, pollToken: silentStart.pollToken }),
    })).json();
    assert.equal(silentEx.status, 'login_required');

    // O03a: Replaying consumed state fails
    const replayCb = await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(silentAuthUrl.searchParams.get('state'))}&code=any`, { redirect: 'manual' });
    assert.equal(replayCb.status, 302);
    assert.match(replayCb.headers.get('location'), /status=error&reason=invalid_or_expired_state/);

    // O01: Interactive login happy path + /auth/me + single-use exchange
    const start = await (await fetch(`${gwHttp}/auth/oneid/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'interactive' }),
    })).json();
    const authUrl = new URL(start.authorizeUrl);
    assert.equal(authUrl.searchParams.get('prompt'), null);
    mockOneId.issueCode('code-ok-1', {
      challenge: authUrl.searchParams.get('code_challenge'),
      nonce: authUrl.searchParams.get('nonce'),
    });

    const cb = await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=code-ok-1`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), 'dshbots://oneid?status=ok');

    // Wrong pollToken rejected (401)
    const badPoll = await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: start.loginId, pollToken: 'wrong-poll-token' }),
    });
    assert.equal(badPoll.status, 401);

    const exRes = await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: start.loginId, pollToken: start.pollToken }),
    });
    assert.equal(exRes.status, 200);
    const session1 = await exRes.json();
    assert.equal(session1.status, 'authorized');
    assert.equal(session1.user.name, 'Alice CIQTEK');

    // Second exchange rejected (single-use)
    const exAgain = await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: start.loginId, pollToken: start.pollToken }),
    });
    assert.equal(exAgain.status, 401);

    // /auth/me succeeds
    const me = await (await fetch(`${gwHttp}/auth/me`, { headers: { Authorization: `Bearer ${session1.accessToken}` } })).json();
    assert.equal(me.ok, true);
    assert.equal(me.user.sub, 'u-1001');

    // O02: Refresh token rotation + old refresh token replay revokes whole session!
    const ref1 = await (await fetch(`${gwHttp}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: session1.refreshToken }),
    })).json();
    assert.equal(ref1.ok, true);
    assert.notEqual(ref1.refreshToken, session1.refreshToken);

    // Replay old refreshToken -> 401 AND revokes new accessToken too!
    const refReplay = await fetch(`${gwHttp}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: session1.refreshToken }),
    });
    assert.equal(refReplay.status, 401);
    const meAfterReplay = await fetch(`${gwHttp}/auth/me`, { headers: { Authorization: `Bearer ${ref1.accessToken}` } });
    assert.equal(meAfterReplay.status, 401);

    // O03b: Bad nonce rejected
    mockOneId.setBadNonce(true);
    const sNonce = await (await fetch(`${gwHttp}/auth/oneid/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const uNonce = new URL(sNonce.authorizeUrl);
    mockOneId.issueCode('code-bad-nonce', { challenge: uNonce.searchParams.get('code_challenge'), nonce: uNonce.searchParams.get('nonce') });
    const cbNonce = await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(uNonce.searchParams.get('state'))}&code=code-bad-nonce`, { redirect: 'manual' });
    assert.match(cbNonce.headers.get('location'), /status=error/);
    mockOneId.setBadNonce(false);

    // O04b: Disabled user rejected on callback
    mockOneId.setUserStatus('disabled');
    const sDis = await (await fetch(`${gwHttp}/auth/oneid/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const uDis = new URL(sDis.authorizeUrl);
    mockOneId.issueCode('code-disabled', { challenge: uDis.searchParams.get('code_challenge'), nonce: uDis.searchParams.get('nonce') });
    const cbDis = await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(uDis.searchParams.get('state'))}&code=code-disabled`, { redirect: 'manual' });
    assert.match(cbDis.headers.get('location'), /reason=user_disabled/);
    mockOneId.setUserStatus('active');

    // O05: Global logout + idempotent repeat logout
    const sOut = await (await fetch(`${gwHttp}/auth/oneid/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const uOut = new URL(sOut.authorizeUrl);
    mockOneId.issueCode('code-out', { challenge: uOut.searchParams.get('code_challenge'), nonce: uOut.searchParams.get('nonce') });
    await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(uOut.searchParams.get('state'))}&code=code-out`, { redirect: 'manual' });
    const sessOut = await (await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: sOut.loginId, pollToken: sOut.pollToken }),
    })).json();

    const lo1 = await (await fetch(`${gwHttp}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessOut.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'global' }),
    })).json();
    assert.equal(lo1.ok, true);
    assert.equal(mockOneId.counts.globalLogoutCalls, 1);

    const lo2 = await (await fetch(`${gwHttp}/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sessOut.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'global' }),
    })).json();
    assert.equal(lo2.ok, true);
    assert.equal(lo2.alreadyLoggedOut, true);

    // O06: Transient OneID 503 during /auth/refresh MUST return 502 oneid_unavailable WITHOUT revoking session,
    // and userinfo.status='enabled' MUST be accepted consistently by /auth/me & verifySessionAccessToken.
    mockOneId.setUserStatus('enabled');
    const sEn = await (await fetch(`${gwHttp}/auth/oneid/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    const uEn = new URL(sEn.authorizeUrl);
    mockOneId.issueCode('code-enabled', { challenge: uEn.searchParams.get('code_challenge'), nonce: uEn.searchParams.get('nonce') });
    await fetch(`${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(uEn.searchParams.get('state'))}&code=code-enabled`, { redirect: 'manual' });
    const sessEn = await (await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: sEn.loginId, pollToken: sEn.pollToken }),
    })).json();
    assert.equal(sessEn.status, 'authorized');
    const meEn = await fetch(`${gwHttp}/auth/me`, { headers: { Authorization: `Bearer ${sessEn.accessToken}` } });
    assert.equal(meEn.status, 200);
    assert.equal(gw.oneidBff.verifySessionAccessToken(sessEn.accessToken).ok, true);

    mockOneId.setRefreshUpstreamStatus(503);
    const transientRef = await fetch(`${gwHttp}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: sessEn.refreshToken }),
    });
    assert.equal(transientRef.status, 502);
    assert.equal((await transientRef.json()).reason, 'oneid_unavailable');

    // Once OneID recovers, the SAME refreshToken succeeds without forcing re-login!
    mockOneId.setRefreshUpstreamStatus(200);
    const recoveredRef = await fetch(`${gwHttp}/auth/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: sessEn.refreshToken }),
    });
    assert.equal(recoveredRef.status, 200);
    assert.equal((await recoveredRef.json()).ok, true);
    mockOneId.setUserStatus('active');
  } finally {
    await gw.close();
    await mockOneId.close();
  }
});

async function completeMockLogin(gwHttp, mockOneId, code = 'code-sso') {
  const start = await (await fetch(`${gwHttp}/auth/oneid/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'interactive' }),
  })).json();
  const authUrl = new URL(start.authorizeUrl);
  mockOneId.issueCode(code, {
    challenge: authUrl.searchParams.get('code_challenge'),
    nonce: authUrl.searchParams.get('nonce'),
  });
  await fetch(
    `${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=${encodeURIComponent(code)}`,
    { redirect: 'manual' },
  );
  return await (await fetch(`${gwHttp}/auth/oneid/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ loginId: start.loginId, pollToken: start.pollToken }),
  })).json();
}

test('O07: POST /auth/zhiyu-sso-ticket issues 30s HMAC ticket, verifies auth/403/501, and sanitizes returnTo', async () => {
  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();
  const ssoSecret = 'test-zhiyu-mobile-sso-shared-secret-32bytes-ok';
  const logLines = [];
  const captureLogger = {
    info: (m) => logLines.push(String(m)),
    warn: (m) => logLines.push(String(m)),
    error: (m) => logLines.push(String(m)),
  };

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: captureLogger,
    zhiyuMobileSsoSecret: ssoSecret,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret-value',
      redirectUri: 'https://gw.example.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-encryption-key',
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Unauthenticated requests -> 401
    const noAuthRes = await fetch(`${gwHttp}/auth/zhiyu-sso-ticket`, { method: 'POST' });
    assert.equal(noAuthRes.status, 401);
    const badAuthRes = await fetch(`${gwHttp}/auth/zhiyu-sso-ticket`, {
      method: 'POST',
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(badAuthRes.status, 401);

    // 2. Active session with Authorization: Bearer -> 200 + byte-exact HMAC ticket & Cache-Control: no-store
    const sess = await completeMockLogin(gwHttp, mockOneId, 'code-sso-1');
    const res = await fetch(`${gwHttp}/auth/zhiyu-sso-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${sess.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ returnTo: '/m/?batch=ZY-2026' }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.equal(body.expiresInSec, 30);

    const parsedUrl = new URL(body.url);
    assert.equal(`${parsedUrl.origin}${parsedUrl.pathname}`, 'https://zhiyu.ciqtek.com/auth/oneid/mobile-sso');
    assert.equal(parsedUrl.searchParams.get('return_to'), '/m/?batch=ZY-2026');

    const ticket = parsedUrl.searchParams.get('ticket');
    assert.ok(ticket && ticket.includes('.'));
    const [payloadB64, sigB64] = ticket.split('.');
    const expectedSig = createHmac('sha256', ssoSecret).update(payloadB64, 'utf8').digest('base64url');
    assert.equal(sigB64, expectedSig);

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    assert.equal(payload.v, 1);
    assert.equal(payload.iss, 'dshbots-relay-gateway');
    assert.equal(payload.aud, 'ciqtek-zhiyu-web');
    assert.match(payload.jti, /^[0-9a-f]{32}$/);
    assert.equal(payload.exp - payload.iat, 30);
    assert.equal(payload.sub, 'u-1001');
    assert.equal(payload.name, 'Alice CIQTEK');
    assert.equal(payload.email, 'alice@ciqtek.com');
    assert.equal(payload.employeeNo, 'CQ0182');

    // 3. Also accepts X-OneID-Access header + invalid returnTo safely falls back to '/m/'
    for (const badReturnTo of ['https://evil.example.com/phish', '//evil.example.com/x', '/\\evil.com', '/m/\r\nX-Inject: 1', '/m/\u0000x', 12345, '']) {
      const r = await fetch(`${gwHttp}/auth/zhiyu-sso-ticket`, {
        method: 'POST',
        headers: {
          'X-OneID-Access': sess.accessToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ returnTo: badReturnTo }),
      });
      assert.equal(r.status, 200);
      const data = await r.json();
      const u = new URL(data.url);
      assert.equal(u.searchParams.get('return_to'), '/m/');
      assert.notEqual(u.searchParams.get('ticket'), ticket);
    }

    // 4. Disabled/inactive user session -> 403 user_disabled
    gw.store.db.prepare("UPDATE mobile_sessions SET user_status = 'disabled' WHERE oneid_sub = 'u-1001'").run();
    const disabledRes = await fetch(`${gwHttp}/auth/zhiyu-sso-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${sess.accessToken}` },
    });
    assert.equal(disabledRes.status, 403);
    const disabledBody = await disabledRes.json();
    assert.equal(disabledBody.error, 'user_disabled');

    // 5. Never logs secret or ticket
    const joinedLogs = logLines.join('\n');
    assert.equal(joinedLogs.includes(ssoSecret), false);
    assert.equal(joinedLogs.includes(ticket), false);
  } finally {
    await gw.close();
  }

  // 6. Unconfigured or short (<32 chars) ZHIYU_MOBILE_SSO_SECRET returns 501 { error: 'zhiyu_sso_not_configured' }
  for (const secretCandidate of ['', 'too-short-secret-31-chars-12345']) {
    const gwUnconfigured = createGateway({
      dbPath: ':memory:',
      heartbeatMs: 0,
      logger: silent,
      zhiyuMobileSsoSecret: secretCandidate,
      oneid: {
        issuer,
        appCode: 'ciqtek-zhiyu-dsh',
        clientId: 'ciqtek-zhiyu-dsh-mobile',
        clientSecret: 'test-client-secret-value',
        redirectUri: 'https://gw.example.com/dshbots-gw/auth/oneid/callback',
        sessionSecret: 'test-session-encryption-key',
      },
    });
    const addrU = await gwUnconfigured.listen(0, '127.0.0.1');
    const urlU = `http://127.0.0.1:${addrU.port}`;
    try {
      const sess = await completeMockLogin(urlU, mockOneId, `code-501-${secretCandidate.length}`);
      const res501 = await fetch(`${urlU}/auth/zhiyu-sso-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${sess.accessToken}` },
      });
      assert.equal(res501.status, 501);
      assert.deepEqual(await res501.json(), { error: 'zhiyu_sso_not_configured' });
    } finally {
      await gwUnconfigured.close();
    }
  }

  await mockOneId.close();
});

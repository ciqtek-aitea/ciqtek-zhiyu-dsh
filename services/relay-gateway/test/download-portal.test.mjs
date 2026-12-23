import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createGateway } from '../src/gateway.mjs';

const silent = { info() {}, warn() {}, error() {} };
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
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
  let userStatus = 'active';
  let userActiveFlag;
  let userName = '张伟（招聘团队）';
  let userSub = 'emp-dl-001';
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
        const expectedChallenge = createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
        if (expectedChallenge !== rec.challenge) return json(400, { error: 'invalid_pkce' });
        const nowSec = Math.floor(Date.now() / 1000);
        const access = makeJwt(
          {
            iss: baseUrl,
            aud: 'ciqtek-zhiyu-dsh',
            sub: rec.sub,
            sid: 'sid-web-dl',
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
          refresh_token: 'oneid-rt-dl',
          token_type: 'Bearer',
          expires_in: 900,
        });
      });
      return;
    }
    if (url.pathname === '/oauth2/userinfo') {
      const payload = {
        sub: userSub,
        name: userName,
        email: 'zhangwei@ciqtek.com',
        employee_no: 'CQ0428',
        status: userStatus,
      };
      if (typeof userActiveFlag === 'boolean') {
        payload.active = userActiveFlag;
      }
      return json(200, payload);
    }
    if (url.pathname === '/oauth2/revoke' || url.pathname === '/oauth2/logout') {
      return json(200, { ok: true });
    }
    json(404, { error: 'not_found' });
  });

  return {
    issueCode(code, { challenge, nonce, sub = userSub }) {
      codes.set(code, { challenge, nonce, sub });
    },
    setUser({ status, active, name, sub } = {}) {
      if (status !== undefined) userStatus = status;
      if (active !== undefined) userActiveFlag = active;
      if (name !== undefined) userName = name;
      if (sub !== undefined) userSub = sub;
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

function createFourPlatformFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dshbots-dl-portal-'));
  const releasesDir = join(root, 'releases');
  mkdirSync(join(releasesDir, 'macos'), { recursive: true });
  mkdirSync(join(releasesDir, 'windows'), { recursive: true });
  mkdirSync(join(releasesDir, 'android'), { recursive: true });
  mkdirSync(join(releasesDir, 'ios'), { recursive: true });

  const dmgBytes = Buffer.concat([Buffer.from('FAKE-MACOS-ARM64-DMG-HEADER-'), randomBytes(8192)]);
  const apkBytes = Buffer.concat([Buffer.from('PK\x03\x04FAKE-ANDROID-1.2.11-'), randomBytes(4096)]);
  const ipaBytes = Buffer.concat([Buffer.from('PK\x03\x04FAKE-IOS-1.2.11-'), randomBytes(2048)]);

  const dmgName = 'zhiyu-dsh-macos-arm64-v0.24.2.dmg';
  const apkName = 'ciqtek-zhiyu-dsh-mobile-v1.2.11-b18-arm64.apk';
  const ipaName = 'ciqtek-zhiyu-dsh-mobile-v1.2.11-b18-ios.ipa';

  writeFileSync(join(releasesDir, 'macos', dmgName), dmgBytes);
  writeFileSync(join(releasesDir, 'android', apkName), apkBytes);
  writeFileSync(join(releasesDir, 'ios', ipaName), ipaBytes);

  const manifest = {
    schemaVersion: 1,
    updatedAt: '2026-12-23T03:00:00.000Z',
    macos: {
      version: '0.24.2',
      build: 1,
      arch: 'arm64',
      title: '知遇 AI 招聘桌面版',
      changelog: '1. 内置国仪智聘全流程工作台\n2. 零配置开箱即用',
      publishedAt: '2026-12-23T03:00:00.000Z',
      filename: dmgName,
      sha256: sha256Hex(dmgBytes),
      sizeBytes: dmgBytes.length,
    },
    android: {
      version: '1.2.11',
      build: 18,
      minSupportedBuild: 12,
      changelog: '1. 优化招聘校准与消息体验\n2. 支持应用内更新',
      publishedAt: '2026-12-22T09:00:00.000Z',
      filename: apkName,
      sha256: sha256Hex(apkBytes),
      sizeBytes: apkBytes.length,
    },
    ios: {
      version: '1.2.11',
      build: 18,
      minSupportedBuild: 12,
      changelog: '1. 支持 Safari OTA 一键覆盖安装\n2. 性能提升',
      publishedAt: '2026-12-22T09:00:00.000Z',
      installMode: 'ota',
      bundleId: 'cn.com.ciqtek.dshbots',
      title: 'DSH Bots <Internal>',
      filename: ipaName,
      sha256: sha256Hex(ipaBytes),
      sizeBytes: ipaBytes.length,
      testflightUrl: '',
    },
  };

  writeFileSync(join(releasesDir, 'version.json'), JSON.stringify(manifest, null, 2));

  return {
    root,
    releasesDir,
    dmgName,
    apkName,
    ipaName,
    dmgBytes,
    apkBytes,
    ipaBytes,
    manifest,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

async function performWebDownloadLogin(gwHttp, mockOneId, codeName = 'oauth-web-1') {
  const startRes = await fetch(`${gwHttp}/auth/oneid/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'web_download' }),
  });
  assert.equal(startRes.status, 200);
  const startData = await startRes.json();
  assert.equal(startData.ok, true);
  assert.equal(startData.mode, 'web_download');
  assert.equal(startData.pollToken, undefined, 'web_download must not expose pollToken');

  const authUrl = new URL(startData.authorizeUrl);
  mockOneId.issueCode(codeName, {
    challenge: authUrl.searchParams.get('code_challenge'),
    nonce: authUrl.searchParams.get('nonce'),
  });

  const cbRes = await fetch(
    `${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=${encodeURIComponent(codeName)}`,
    { redirect: 'manual' },
  );
  assert.equal(cbRes.status, 302);
  const location = cbRes.headers.get('location') || '';
  return { startData, authUrl, cbRes, location };
}

test('DP-01: Fail-Closed 401/503, strict CSP nonce, zero Set-Cookie, zero metadata leak, valid client JS', async () => {
  const fixture = createFourPlatformFixture();
  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();

  const gwAuth = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret-value',
      redirectUri: 'https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-secret-key',
    },
  });

  const gwNoOneId = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
  });

  const authAddr = await gwAuth.listen(0, '127.0.0.1');
  const noAuthAddr = await gwNoOneId.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${authAddr.port}`;
  const gwNoOneIdHttp = `http://127.0.0.1:${noAuthAddr.port}`;

  try {
    // Unconfigured OneID MUST fail closed (503) — never anonymously leak corporate installers
    const noOneIdCatalog = await fetch(`${gwNoOneIdHttp}/download/catalog`);
    assert.equal(noOneIdCatalog.status, 503);
    assert.equal((await noOneIdCatalog.json()).code, 'ONEID_NOT_CONFIGURED');

    const noOneIdTicket = await fetch(`${gwNoOneIdHttp}/download/ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'macos' }),
    });
    assert.equal(noOneIdTicket.status, 503);

    const noOneIdSession = await fetch(`${gwNoOneIdHttp}/download/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'abc' }),
    });
    assert.equal(noOneIdSession.status, 503);

    // Configured OneID: missing & forged tokens strictly return 401
    for (const headers of [{}, { Authorization: 'Bearer forged-token' }, { Cookie: 'session=forged' }]) {
      const catRes = await fetch(`${gwHttp}/download/catalog`, { headers });
      assert.equal(catRes.status, 401);
      assert.equal(catRes.headers.get('cache-control'), 'no-store');
      assert.equal(catRes.headers.get('x-robots-tag'), 'noindex, nofollow');
      assert.equal(catRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(catRes.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(catRes.headers.get('set-cookie'), null);
      assert.equal((await catRes.json()).code, 'ONEID_SESSION_REQUIRED');

      const tktRes = await fetch(`${gwHttp}/download/ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ platform: 'macos' }),
      });
      assert.equal(tktRes.status, 401);
      assert.equal((await tktRes.json()).code, 'ONEID_SESSION_REQUIRED');
    }

    // GET /download & /download/ & HEAD /download: strict security headers, unique CSP nonce, zero leaked metadata
    const page1 = await fetch(`${gwHttp}/download`);
    assert.equal(page1.status, 200);
    assert.equal(page1.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(page1.headers.get('cache-control'), 'no-store');
    assert.equal(page1.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page1.headers.get('x-frame-options'), 'DENY');
    assert.equal(page1.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(page1.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(page1.headers.get('set-cookie'), null);

    const csp1 = page1.headers.get('content-security-policy') || '';
    assert.match(csp1, /default-src 'none'/);
    assert.match(csp1, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.match(csp1, /style-src 'nonce-[A-Za-z0-9+/=]+'/);
    assert.match(csp1, /frame-ancestors 'none'/);
    assert.equal(csp1.includes('unsafe-inline'), false);
    assert.equal(csp1.includes('unsafe-eval'), false);

    const html1 = await page1.text();
    // Zero release info or filenames leaked in unauthenticated HTML
    assert.equal(html1.includes(fixture.dmgName), false);
    assert.equal(html1.includes(fixture.apkName), false);
    assert.equal(html1.includes(fixture.manifest.macos.sha256), false);

    // Inline script must be syntactically valid JS
    const scriptMatch = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(html1);
    assert.ok(scriptMatch, 'expected nonce-tagged script block');
    assert.ok(csp1.includes(`'nonce-${scriptMatch[1]}'`), 'script nonce must match CSP header');
    assert.doesNotThrow(() => new Function(scriptMatch[2]), 'inline portal script must parse without syntax errors');

    // Second request must rotate CSP nonce
    const page2 = await fetch(`${gwHttp}/download/`);
    assert.equal(page2.status, 200);
    const csp2 = page2.headers.get('content-security-policy') || '';
    assert.notEqual(csp2, csp1);

    const headRes = await fetch(`${gwHttp}/download`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal((await headRes.text()).length, 0);
  } finally {
    await gwAuth.close();
    await gwNoOneId.close();
    await mockOneId.close();
    fixture.cleanup();
  }
});

test('DP-02: OneID web_download PKCE closed loop, fragment #code, single-use replay & 60s expiry, disabled user, enabled status, logout', async () => {
  const fixture = createFourPlatformFixture();
  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();
  let fakeNow = Date.now();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
    appUpdateNow: () => fakeNow,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret-value',
      redirectUri: 'https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-secret-key',
      now: () => fakeNow,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Happy path: exact ONEID_REDIRECT_URI reused + 302 with #code=... fragment & no-referrer
    const { authUrl, cbRes, location } = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-web-ok');
    assert.equal(authUrl.searchParams.get('redirect_uri'), 'https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(cbRes.headers.get('cache-control'), 'no-store');
    assert.equal(cbRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(cbRes.headers.get('set-cookie'), null);

    const parsedLoc = new URL(location);
    assert.equal(`${parsedLoc.origin}${parsedLoc.pathname}`, 'https://zhiyu.ciqtek.com/dshbots-gw/download');
    assert.equal(parsedLoc.search, '', 'code must NEVER be placed in query string');
    const fragParams = new URLSearchParams(parsedLoc.hash.slice(1));
    const webCode = fragParams.get('code');
    assert.ok(webCode && webCode.length >= 24);

    // Replaying the same OAuth state on callback redirects to /download#auth_error=invalid_or_expired_state
    const replayStateCb = await fetch(
      `${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=any`,
      { redirect: 'manual' },
    );
    assert.equal(replayStateCb.status, 302);
    assert.equal(
      replayStateCb.headers.get('location'),
      'https://zhiyu.ciqtek.com/dshbots-gw/download#auth_error=invalid_or_expired_state',
    );

    // 2. POST /download/session exchanges one-time code for Bearer accessToken
    const sessRes = await fetch(`${gwHttp}/download/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: webCode }),
    });
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.headers.get('set-cookie'), null);
    assert.equal(sessRes.headers.get('cache-control'), 'no-store');
    const sess = await sessRes.json();
    assert.equal(sess.ok, true);
    assert.ok(sess.accessToken && sess.accessToken.length >= 32);
    assert.equal(sess.user.name, '张伟（招聘团队）');
    assert.equal(sess.user.employeeNo, 'CQ0428');

    // 3. Replaying the same one-time code MUST fail 401 CODE_REPLAYED (while first session remains valid)
    const replayCodeRes = await fetch(`${gwHttp}/download/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: webCode }),
    });
    assert.equal(replayCodeRes.status, 401);
    assert.equal((await replayCodeRes.json()).code, 'CODE_REPLAYED');

    const catAfterReplay = await fetch(`${gwHttp}/download/catalog`, {
      headers: { Authorization: `Bearer ${sess.accessToken}` },
    });
    assert.equal(catAfterReplay.status, 200);

    // 4. Logout immediately revokes session
    const logoutRes = await fetch(`${gwHttp}/auth/logout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${sess.accessToken}`,
      },
      body: JSON.stringify({ scope: 'local' }),
    });
    assert.equal(logoutRes.status, 200);

    const catAfterLogout = await fetch(`${gwHttp}/download/catalog`, {
      headers: { Authorization: `Bearer ${sess.accessToken}` },
    });
    assert.equal(catAfterLogout.status, 401);
    assert.equal((await catAfterLogout.json()).reason, 'session_revoked');

    // 5. 60-second short code expires strictly after 60s
    const expLogin = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-web-expire');
    const expCode = new URLSearchParams(new URL(expLogin.location).hash.slice(1)).get('code');
    assert.ok(expCode);
    fakeNow += 61_000;
    const expiredCodeRes = await fetch(`${gwHttp}/download/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: expCode }),
    });
    assert.equal(expiredCodeRes.status, 401);
    assert.equal((await expiredCodeRes.json()).code, 'CODE_EXPIRED');

    // 6. Disabled employee rejected on callback (#auth_error=user_disabled)
    mockOneId.setUser({ status: 'disabled', active: true });
    const disLogin = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-web-disabled');
    assert.equal(disLogin.location, 'https://zhiyu.ciqtek.com/dshbots-gw/download#auth_error=user_disabled');

    mockOneId.setUser({ status: 'active', active: false });
    const inactiveLogin = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-web-inactive');
    assert.equal(inactiveLogin.location, 'https://zhiyu.ciqtek.com/dshbots-gw/download#auth_error=user_disabled');

    // 7. Employee with status='enabled' is accepted cleanly, and mid-session disable immediately blocks catalog/ticket
    mockOneId.setUser({ status: 'enabled', active: true });
    const enLogin = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-web-enabled');
    const enCode = new URLSearchParams(new URL(enLogin.location).hash.slice(1)).get('code');
    const enSess = await (
      await fetch(`${gwHttp}/download/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: enCode }),
      })
    ).json();
    assert.equal(enSess.ok, true);

    const catEnabled = await fetch(`${gwHttp}/download/catalog`, {
      headers: { Authorization: `Bearer ${enSess.accessToken}` },
    });
    assert.equal(catEnabled.status, 200);

    // Mid-session disable circuit breaker
    gw.store.db.prepare("UPDATE mobile_sessions SET user_status = 'disabled' WHERE oneid_sub = ?").run('emp-dl-001');
    const catMidDisabled = await fetch(`${gwHttp}/download/catalog`, {
      headers: { Authorization: `Bearer ${enSess.accessToken}` },
    });
    assert.equal(catMidDisabled.status, 401);
    assert.equal((await catMidDisabled.json()).reason, 'user_disabled');
  } finally {
    await gw.close();
    await mockOneId.close();
    fixture.cleanup();
  }
});

test('DP-03: 4-platform catalog, Windows coming_soon->auto-unlock, 20m desktop vs 5m mobile TTL, Range 206, path traversal/symlink blocks, iOS OTA, mobile 0 regression', async () => {
  const fixture = createFourPlatformFixture();
  const mockOneId = startMockOneId();
  const issuer = await mockOneId.listen();
  let fakeNow = Date.now();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
    appUpdateTicketSecret: 'unit-test-download-portal-hmac-secret',
    appUpdateNow: () => fakeNow,
    oneid: {
      issuer,
      appCode: 'ciqtek-zhiyu-dsh',
      clientId: 'ciqtek-zhiyu-dsh-mobile',
      clientSecret: 'test-client-secret-value',
      redirectUri: 'https://zhiyu.ciqtek.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-secret-key',
      now: () => fakeNow,
    },
  });
  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;

  try {
    const login = await performWebDownloadLogin(gwHttp, mockOneId, 'oauth-dp03-1');
    const webCode = new URLSearchParams(new URL(login.location).hash.slice(1)).get('code');
    const sess = await (
      await fetch(`${gwHttp}/download/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: webCode }),
      })
    ).json();
    const authHeaders = { Authorization: `Bearer ${sess.accessToken}` };

    // 1. 4-platform catalog with Windows as coming_soon
    const catRes = await fetch(`${gwHttp}/download/catalog`, { headers: authHeaders });
    assert.equal(catRes.status, 200);
    const cat = await catRes.json();
    assert.equal(cat.ok, true);
    assert.equal(cat.user.name, '张伟（招聘团队）');
    assert.equal(cat.platforms.macos.status, 'available');
    assert.equal(cat.platforms.macos.arch, 'arm64');
    assert.equal(cat.platforms.macos.version, '0.24.2');
    assert.equal(cat.platforms.macos.ticketTtlSeconds, 1200);
    assert.equal(cat.platforms.windows.status, 'coming_soon');
    assert.equal(cat.platforms.windows.available, false);
    assert.equal(cat.platforms.windows.ticketTtlSeconds, 1200);
    assert.equal(cat.platforms.android.status, 'available');
    assert.equal(cat.platforms.android.version, '1.2.11');
    assert.equal(cat.platforms.android.ticketTtlSeconds, 300);
    assert.equal(cat.platforms.ios.status, 'available');
    assert.equal(cat.platforms.ios.version, '1.2.11');
    assert.equal(cat.platforms.ios.installMode, 'ota');
    assert.equal(cat.platforms.ios.ticketTtlSeconds, 300);

    // Unpublished Windows returns 404 on /download/ticket
    const winSoonTicket = await fetch(`${gwHttp}/download/ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'windows' }),
    });
    assert.equal(winSoonTicket.status, 404);
    assert.equal((await winSoonTicket.json()).code, 'RELEASE_NOT_FOUND');

    // 2. macOS DMG ticket (20-min TTL) + full 200 download + Range 206 streaming + 416
    const macTicketRes = await fetch(`${gwHttp}/download/ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'macos' }),
    });
    assert.equal(macTicketRes.status, 200);
    const macTicket = await macTicketRes.json();
    assert.equal(macTicket.ok, true);
    assert.equal(macTicket.platform, 'macos');
    assert.equal(macTicket.mode, 'file');
    assert.equal(macTicket.ttlSeconds, 1200);
    assert.equal(macTicket.expiresAt - fakeNow, 20 * 60_000);
    assert.ok(macTicket.downloadUrl.startsWith('https://zhiyu.ciqtek.com/dshbots-gw/app/download/'));

    const macPath = new URL(macTicket.downloadUrl).pathname.replace(/^\/dshbots-gw/, '');
    const macHead = await fetch(`${gwHttp}${macPath}`, { method: 'HEAD' });
    assert.equal(macHead.status, 200);
    assert.equal(macHead.headers.get('content-type'), 'application/x-apple-diskimage');
    assert.equal(macHead.headers.get('accept-ranges'), 'bytes');
    assert.equal(macHead.headers.get('content-length'), String(fixture.dmgBytes.length));
    assert.equal(macHead.headers.get('cache-control'), 'no-store');
    assert.equal(macHead.headers.get('x-robots-tag'), 'noindex, nofollow');

    const macFull = await fetch(`${gwHttp}${macPath}`);
    assert.equal(macFull.status, 200);
    const macBuf = Buffer.from(await macFull.arrayBuffer());
    assert.equal(sha256Hex(macBuf), fixture.manifest.macos.sha256);

    const macPart1Res = await fetch(`${gwHttp}${macPath}`, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(macPart1Res.status, 206);
    assert.equal(macPart1Res.headers.get('content-range'), `bytes 0-1023/${fixture.dmgBytes.length}`);
    const macPart1 = Buffer.from(await macPart1Res.arrayBuffer());

    const macPart2Res = await fetch(`${gwHttp}${macPath}`, { headers: { Range: 'bytes=1024-' } });
    assert.equal(macPart2Res.status, 206);
    assert.equal(macPart2Res.headers.get('content-range'), `bytes 1024-${fixture.dmgBytes.length - 1}/${fixture.dmgBytes.length}`);
    const macPart2 = Buffer.from(await macPart2Res.arrayBuffer());
    assert.deepEqual(Buffer.concat([macPart1, macPart2]), fixture.dmgBytes);

    const macBadRange = await fetch(`${gwHttp}${macPath}`, { headers: { Range: 'bytes=9999999-' } });
    assert.equal(macBadRange.status, 416);

    // 3. Android (5-min TTL) vs macOS (20-min TTL) expiry differentiation
    const androidTicket = await (
      await fetch(`${gwHttp}/download/ticket`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'android' }),
      })
    ).json();
    assert.equal(androidTicket.ttlSeconds, 300);
    assert.equal(androidTicket.expiresAt - fakeNow, 5 * 60_000);
    const androidPath = new URL(androidTicket.downloadUrl).pathname.replace(/^\/dshbots-gw/, '');

    // Advance 6 minutes -> mobile expired (410), desktop still valid (200)
    fakeNow += 6 * 60_000;
    const androidExpired = await fetch(`${gwHttp}${androidPath}`);
    assert.equal(androidExpired.status, 410);
    assert.equal((await androidExpired.json()).code, 'TICKET_EXPIRED');

    const macStillValid = await fetch(`${gwHttp}${macPath}`, { method: 'HEAD' });
    assert.equal(macStillValid.status, 200);

    // Advance another 15 minutes (total 21 min) -> desktop expired (410)
    fakeNow += 15 * 60_000;
    const macExpired = await fetch(`${gwHttp}${macPath}`);
    assert.equal(macExpired.status, 410);
    assert.equal((await macExpired.json()).code, 'TICKET_EXPIRED');

    // 4. iOS dynamic OTA manifest & itms-services via /download/ticket
    const iosTicket = await (
      await fetch(`${gwHttp}/download/ticket`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'ios' }),
      })
    ).json();
    assert.equal(iosTicket.ok, true);
    assert.equal(iosTicket.platform, 'ios');
    assert.equal(iosTicket.mode, 'ota');
    assert.equal(iosTicket.ttlSeconds, 300);
    assert.equal(
      iosTicket.itmsUrl,
      `itms-services://?action=download-manifest&url=${encodeURIComponent(iosTicket.manifestUrl)}`,
    );

    const plistPath = new URL(iosTicket.manifestUrl).pathname.replace(/^\/dshbots-gw/, '');
    const plistRes = await fetch(`${gwHttp}${plistPath}`);
    assert.equal(plistRes.status, 200);
    assert.equal(plistRes.headers.get('content-type'), 'application/xml; charset=utf-8');
    const plistXml = await plistRes.text();
    assert.match(plistXml, /<string>cn\.com\.ciqtek\.dshbots<\/string>/);
    assert.match(plistXml, /<string>1\.2\.11<\/string>/);
    assert.match(plistXml, /<string>DSH Bots &lt;Internal&gt;<\/string>/);
    const ipaUrlMatch = /<key>url<\/key>\s*<string>([^<]+)<\/string>/.exec(plistXml);
    assert.ok(ipaUrlMatch);
    const ipaPath = new URL(ipaUrlMatch[1]).pathname.replace(/^\/dshbots-gw/, '');
    const ipaRes = await fetch(`${gwHttp}${ipaPath}`);
    assert.equal(ipaRes.status, 200);
    assert.deepEqual(Buffer.from(await ipaRes.arrayBuffer()), fixture.ipaBytes);

    // 5. Hot-unlock Windows in version.json (zero restart!)
    const winBytes = Buffer.concat([Buffer.from('MZFAKE-WINDOWS-EXE-'), randomBytes(4096)]);
    const winName = 'zhiyu-dsh-windows-x64-v0.24.2-setup.exe';
    writeFileSync(join(fixture.releasesDir, 'windows', winName), winBytes);
    const unlockedManifest = structuredClone(fixture.manifest);
    unlockedManifest.windows = {
      version: '0.24.2',
      arch: 'x64',
      title: '知遇 AI 招聘桌面版',
      changelog: 'Windows x64 首发',
      publishedAt: '2026-12-23T04:00:00.000Z',
      filename: winName,
      sha256: sha256Hex(winBytes),
      sizeBytes: winBytes.length,
    };
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(unlockedManifest, null, 2));

    const catUnlocked = await (await fetch(`${gwHttp}/download/catalog`, { headers: authHeaders })).json();
    assert.equal(catUnlocked.platforms.windows.status, 'available');
    assert.equal(catUnlocked.platforms.windows.available, true);
    assert.equal(catUnlocked.platforms.windows.filename, winName);

    const winTicket = await (
      await fetch(`${gwHttp}/download/ticket`, {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'windows' }),
      })
    ).json();
    assert.equal(winTicket.ok, true);
    assert.equal(winTicket.ttlSeconds, 1200);
    const winDlPath = new URL(winTicket.downloadUrl).pathname.replace(/^\/dshbots-gw/, '');
    const winDlRes = await fetch(`${gwHttp}${winDlPath}`);
    assert.equal(winDlRes.status, 200);
    assert.equal(winDlRes.headers.get('content-type'), 'application/vnd.microsoft.portable-executable');
    assert.deepEqual(Buffer.from(await winDlRes.arrayBuffer()), winBytes);

    // 6. Path traversal, wrong extension, symlink escape, tampered ticket & cross-platform OTA blocked
    const macTicketRaw = winDlPath.split('/')[3];
    const wrongOta = await fetch(`${gwHttp}/app/ota/${macTicketRaw}/manifest.plist`);
    assert.equal(wrongOta.status, 403);
    assert.equal((await wrongOta.json()).code, 'INVALID_TICKET');

    const encodedTraversal = await fetch(`${gwHttp}/app/download/${macTicketRaw}/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(encodedTraversal.status, 403);

    const outsideFile = join(fixture.root, 'outside-secret.dmg');
    writeFileSync(outsideFile, Buffer.from('SECRET'));
    const badManifest = structuredClone(unlockedManifest);
    badManifest.macos.filename = '../../outside-secret.dmg';
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(badManifest));

    const catTraversal = await (await fetch(`${gwHttp}/download/catalog`, { headers: authHeaders })).json();
    assert.equal(catTraversal.platforms.macos.status, 'coming_soon');
    assert.equal(catTraversal.platforms.macos.filename, null);

    const tktTraversal = await fetch(`${gwHttp}/download/ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'macos' }),
    });
    assert.equal(tktTraversal.status, 400);
    assert.equal((await tktTraversal.json()).code, 'INVALID_FILENAME');

    // Extension mismatch (.exe in macos slot)
    badManifest.macos.filename = 'wrong-ext.exe';
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(badManifest));
    const tktWrongExt = await fetch(`${gwHttp}/download/ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'macos' }),
    });
    assert.equal(tktWrongExt.status, 400);
    assert.equal((await tktWrongExt.json()).code, 'INVALID_FILENAME');

    // Symlink escape
    symlinkSync(outsideFile, join(fixture.releasesDir, 'macos', 'escaped.dmg'));
    badManifest.macos.filename = 'escaped.dmg';
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(badManifest));
    const tktSymlink = await fetch(`${gwHttp}/download/ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'macos' }),
    });
    assert.equal(tktSymlink.status, 404);
    assert.equal((await tktSymlink.json()).code, 'RELEASE_FILE_MISSING');

    // 7. Existing mobile /app/version and /app/update-ticket 0 regression
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(unlockedManifest));
    const mobileAndroidVer = await (
      await fetch(`${gwHttp}/app/version?platform=android`, { headers: authHeaders })
    ).json();
    assert.equal(mobileAndroidVer.ok, true);
    assert.equal(mobileAndroidVer.latestVersion, '1.2.11');
    assert.equal(mobileAndroidVer.latestBuild, 18);

    const mobileRejectDesktopVer = await fetch(`${gwHttp}/app/version?platform=macos`, { headers: authHeaders });
    assert.equal(mobileRejectDesktopVer.status, 400);
    assert.equal((await mobileRejectDesktopVer.json()).code, 'INVALID_PLATFORM');

    const mobileRejectDesktopTkt = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'windows' }),
    });
    assert.equal(mobileRejectDesktopTkt.status, 400);
    assert.equal((await mobileRejectDesktopTkt.json()).code, 'INVALID_PLATFORM');
  } finally {
    await gw.close();
    await mockOneId.close();
    fixture.cleanup();
  }
});

test('DP-04: scripts/publish-desktop-release.sh --dry-run validates SHA-256, normalizes filenames, and preserves android/ios slots', () => {
  const work = mkdtempSync(join(tmpdir(), 'dshbots-pub-desktop-'));
  const scriptPath = join(REPO_ROOT, 'scripts', 'publish-desktop-release.sh');
  try {
    const existingManifest = {
      schemaVersion: 1,
      updatedAt: '2026-12-22T09:00:00.000Z',
      android: {
        version: '1.2.11',
        build: 18,
        minSupportedBuild: 12,
        changelog: 'Android release',
        publishedAt: '2026-12-22T09:00:00.000Z',
        filename: 'dshbots-v1.2.11.apk',
        sha256: 'a'.repeat(64),
        sizeBytes: 123456,
      },
      ios: {
        version: '1.2.11',
        build: 18,
        minSupportedBuild: 12,
        changelog: 'iOS release',
        publishedAt: '2026-12-22T09:00:00.000Z',
        installMode: 'ota',
        bundleId: 'cn.com.ciqtek.dshbots',
        title: 'DSH Bots',
        filename: 'dshbots-v1.2.11.ipa',
        sha256: 'b'.repeat(64),
        sizeBytes: 654321,
        testflightUrl: '',
      },
    };
    const existingPath = join(work, 'existing-version.json');
    writeFileSync(existingPath, JSON.stringify(existingManifest, null, 2));

    const dmgPath = join(work, '知遇AI招聘-macOS-arm64.dmg');
    const dmgBuf = Buffer.from('DMG-CONTENT-FOR-PUBLISH-SCRIPT-TEST');
    writeFileSync(dmgPath, dmgBuf);
    const expectedDmgSha = sha256Hex(dmgBuf);

    const outMac = execFileSync(
      'bash',
      [
        scriptPath,
        '--platform',
        'macos',
        '--file',
        dmgPath,
        '--version',
        '0.24.2',
        '--changelog',
        'macOS 首发测试',
        '--expected-sha256',
        expectedDmgSha,
        '--dry-run',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, RELEASE_EXISTING_VERSION_JSON: existingPath },
      },
    );

    assert.match(outMac, /Would backup remote version\.json -> \/data\/dshbots-gateway\/state\/releases\/version\.json\.bak\./);
    assert.match(outMac, /Would upload artifact -> \/data\/dshbots-gateway\/state\/releases\/macos\/zhiyu-dsh-macos-arm64-v0\.24\.2\.dmg/);
    const jsonMarker = 'Generated version.json:\n';
    const jsonIdx = outMac.indexOf(jsonMarker);
    assert.ok(jsonIdx !== -1);
    const mergedMac = JSON.parse(outMac.slice(jsonIdx + jsonMarker.length));
    assert.deepEqual(mergedMac.android, existingManifest.android, 'android slot must remain intact');
    assert.deepEqual(mergedMac.ios, existingManifest.ios, 'ios slot must remain intact');
    assert.equal(mergedMac.macos.version, '0.24.2');
    assert.equal(mergedMac.macos.build, 1);
    assert.equal(mergedMac.macos.arch, 'arm64');
    assert.equal(mergedMac.macos.filename, 'zhiyu-dsh-macos-arm64-v0.24.2.dmg');
    assert.equal(mergedMac.macos.sha256, expectedDmgSha);
    assert.equal(mergedMac.macos.sizeBytes, dmgBuf.length);
    assert.equal(mergedMac.macos.changelog, 'macOS 首发测试');

    // Merge Windows on top of mergedMac -> macos, android, ios all preserved!
    const mergedMacPath = join(work, 'after-mac.json');
    writeFileSync(mergedMacPath, JSON.stringify(mergedMac, null, 2));
    const exePath = join(work, 'zhiyu-dsh-windows-x64-v0.24.2-setup.exe');
    const exeBuf = Buffer.from('EXE-CONTENT-FOR-PUBLISH-SCRIPT-TEST');
    writeFileSync(exePath, exeBuf);

    const outWin = execFileSync(
      'bash',
      [
        scriptPath,
        '--platform',
        'windows',
        '--file',
        exePath,
        '--version',
        '0.24.2',
        '--changelog',
        'Windows 适配版本',
        '--dry-run',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, RELEASE_EXISTING_VERSION_JSON: mergedMacPath },
      },
    );
    const mergedWin = JSON.parse(outWin.slice(outWin.indexOf(jsonMarker) + jsonMarker.length));
    assert.deepEqual(mergedWin.android, existingManifest.android);
    assert.deepEqual(mergedWin.ios, existingManifest.ios);
    assert.deepEqual(mergedWin.macos, mergedMac.macos);
    assert.equal(mergedWin.windows.filename, 'zhiyu-dsh-windows-x64-v0.24.2-setup.exe');
    assert.equal(mergedWin.windows.sha256, sha256Hex(exeBuf));

    // Reject SHA-256 mismatch
    assert.throws(() => {
      execFileSync(
        'bash',
        [
          scriptPath,
          '--platform',
          'macos',
          '--file',
          dmgPath,
          '--version',
          '0.24.2',
          '--expected-sha256',
          '0'.repeat(64),
          '--dry-run',
        ],
        { stdio: 'pipe' },
      );
    });

    // Reject wrong extension for platform
    assert.throws(() => {
      execFileSync(
        'bash',
        [scriptPath, '--platform', 'macos', '--file', exePath, '--version', '0.24.2', '--dry-run'],
        { stdio: 'pipe' },
      );
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

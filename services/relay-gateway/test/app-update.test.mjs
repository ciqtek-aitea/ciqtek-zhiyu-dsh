import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGateway } from '../src/gateway.mjs';

const silent = { info() {}, warn() {}, error() {} };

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
            sid: 'sid-upd',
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
          refresh_token: 'oneid-rt-upd',
          token_type: 'Bearer',
          expires_in: 900,
        });
      });
      return;
    }
    if (url.pathname === '/oauth2/userinfo') {
      return json(200, { sub: 'emp-upd-01', name: '李明 HR', status: userStatus });
    }
    if (url.pathname === '/oauth2/revoke' || url.pathname === '/oauth2/logout') {
      return json(200, { ok: true });
    }
    json(404, { error: 'not_found' });
  });

  return {
    issueCode(code, { challenge, nonce, sub = 'emp-upd-01' }) {
      codes.set(code, { challenge, nonce, sub });
    },
    setUserStatus(status) {
      userStatus = status;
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

async function loginOneId(gwHttp, mockOneId, code = 'code-upd-1') {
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
  const cb = await fetch(
    `${gwHttp}/auth/oneid/callback?state=${encodeURIComponent(authUrl.searchParams.get('state'))}&code=${encodeURIComponent(code)}`,
    { redirect: 'manual' },
  );
  assert.equal(cb.status, 302);
  const ex = await (
    await fetch(`${gwHttp}/auth/oneid/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loginId: start.loginId, pollToken: start.pollToken }),
    })
  ).json();
  assert.equal(ex.ok, true);
  return ex;
}

function createFixtureReleases() {
  const root = mkdtempSync(join(tmpdir(), 'dshbots-app-update-'));
  const releasesDir = join(root, 'releases');
  mkdirSync(join(releasesDir, 'android'), { recursive: true });
  mkdirSync(join(releasesDir, 'ios'), { recursive: true });

  const apkBytes = Buffer.concat([Buffer.from('PK\x03\x04FAKE-ANDROID-APK-'), randomBytes(4096)]);
  const ipaBytes = Buffer.concat([Buffer.from('PK\x03\x04FAKE-IOS-IPA-'), randomBytes(2048)]);
  const apkName = 'dshbots-mobile-v1.2.0-b7-arm64.apk';
  const ipaName = 'dshbots-mobile-v1.2.0-b7-ios.ipa';

  writeFileSync(join(releasesDir, 'android', apkName), apkBytes);
  writeFileSync(join(releasesDir, 'ios', ipaName), ipaBytes);

  const manifest = {
    schemaVersion: 1,
    updatedAt: '2026-12-10T08:00:00.000Z',
    android: {
      version: '1.2.0',
      build: 7,
      minSupportedBuild: 5,
      changelog: '1. 新增应用内一键更新\n2. 优化下载体验',
      publishedAt: '2026-12-10T08:00:00.000Z',
      filename: apkName,
      sha256: sha256Hex(apkBytes),
      sizeBytes: apkBytes.length,
    },
    ios: {
      version: '1.2.0',
      build: 7,
      minSupportedBuild: 5,
      changelog: '1. 新增 iOS OTA 一键更新',
      publishedAt: '2026-12-10T08:00:00.000Z',
      installMode: 'ota',
      bundleId: 'com.example.dshbots',
      title: 'DSH Bots & Co <Beta>',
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
    apkName,
    ipaName,
    apkBytes,
    ipaBytes,
    manifest,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('E-AU-01: OneID auth gate, resigned user 401 circuit breaker, and open-source mode pass-through', async () => {
  const fixture = createFixtureReleases();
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
      redirectUri: 'https://gw.example.com/dshbots-gw/auth/oneid/callback',
      sessionSecret: 'test-session-secret-key',
    },
  });
  const gwOpen = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
  });

  const authAddr = await gwAuth.listen(0, '127.0.0.1');
  const openAddr = await gwOpen.listen(0, '127.0.0.1');
  const gwAuthHttp = `http://127.0.0.1:${authAddr.port}`;
  const gwOpenHttp = `http://127.0.0.1:${openAddr.port}`;

  try {
    // Missing token -> 401 ONEID_SESSION_REQUIRED
    const noAuthVer = await fetch(`${gwAuthHttp}/app/version?platform=android`);
    assert.equal(noAuthVer.status, 401);
    const noAuthVerBody = await noAuthVer.json();
    assert.equal(noAuthVerBody.ok, false);
    assert.equal(noAuthVerBody.code, 'ONEID_SESSION_REQUIRED');

    // Forged token -> 401 ONEID_SESSION_REQUIRED
    const badAuthTicket = await fetch(`${gwAuthHttp}/app/update-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer forged-access-token',
      },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(badAuthTicket.status, 401);
    const badAuthTicketBody = await badAuthTicket.json();
    assert.equal(badAuthTicketBody.code, 'ONEID_SESSION_REQUIRED');

    // Valid OneID session works with both Authorization: Bearer and X-OneID-Access
    const session = await loginOneId(gwAuthHttp, mockOneId, 'code-eau01-1');

    const verBearer = await fetch(`${gwAuthHttp}/app/version?platform=android`, {
      headers: { Authorization: `Bearer ${session.accessToken}` },
    });
    assert.equal(verBearer.status, 200);
    const verData = await verBearer.json();
    assert.equal(verData.ok, true);
    assert.equal(verData.available, true);
    assert.equal(verData.platform, 'android');
    assert.equal(verData.latestVersion, '1.2.0');
    assert.equal(verData.latestBuild, 7);
    assert.equal(verData.minSupportedBuild, 5);
    assert.equal(verData.iosInstallMode, null);
    assert.equal(verData.hasDownload, true);

    const ticketViaHeader = await fetch(`${gwAuthHttp}/app/update-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-OneID-Access': session.accessToken,
      },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(ticketViaHeader.status, 200);
    const ticketBody = await ticketViaHeader.json();
    assert.equal(ticketBody.ok, true);
    assert.equal(ticketBody.mode, 'apk');
    // Derived automatically from ONEID_REDIRECT_URI minus /auth/oneid/callback
    assert.ok(ticketBody.downloadUrl.startsWith('https://gw.example.com/dshbots-gw/app/download/'));

    // Resigned / disabled employee session immediately returns 401 ONEID_SESSION_REQUIRED
    gwAuth.store.db.prepare("UPDATE mobile_sessions SET user_status = 'disabled' WHERE oneid_sub = ?").run('emp-upd-01');
    const disabledVer = await fetch(`${gwAuthHttp}/app/version?platform=android`, {
      headers: { 'X-OneID-Access': session.accessToken },
    });
    assert.equal(disabledVer.status, 401);
    const disabledVerBody = await disabledVer.json();
    assert.equal(disabledVerBody.code, 'ONEID_SESSION_REQUIRED');
    assert.equal(disabledVerBody.reason, 'user_disabled');

    const disabledTicket = await fetch(`${gwAuthHttp}/app/update-ticket`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${session.accessToken}`,
      },
      body: JSON.stringify({ platform: 'ios' }),
    });
    assert.equal(disabledTicket.status, 401);
    assert.equal((await disabledTicket.json()).code, 'ONEID_SESSION_REQUIRED');

    // Open-source mode (no OneID) allows unauthenticated access
    const openVer = await fetch(`${gwOpenHttp}/app/version?platform=android`);
    assert.equal(openVer.status, 200);
    const openVerBody = await openVer.json();
    assert.equal(openVerBody.available, true);
    assert.equal(openVerBody.hasDownload, true);

    const openTicket = await fetch(`${gwOpenHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(openTicket.status, 200);
    assert.equal((await openTicket.json()).mode, 'apk');
  } finally {
    await gwAuth.close();
    await gwOpen.close();
    await mockOneId.close();
    fixture.cleanup();
  }
});

test('E-AU-02: Ticket signature tampering (403), filename swap (403), expiry (410), path traversal & symlink blocks, and rate limit (429)', async () => {
  const fixture = createFixtureReleases();
  let fakeNow = 1_700_000_000_000;

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
    appUpdateTicketSecret: 'unit-test-hmac-secret-32-bytes-ok',
    appUpdateTicketTtlMs: 60_000,
    appUpdateRateLimitPerMin: 5,
    appUpdateNow: () => fakeNow,
  });

  const addr = await gw.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;

  try {
    // Mint valid Android & iOS tickets
    const androidRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(androidRes.status, 200);
    const androidTicketData = await androidRes.json();
    const androidUrl = new URL(androidTicketData.downloadUrl);
    const androidTicket = androidUrl.pathname.split('/')[3];

    const iosRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'ios' }),
    });
    assert.equal(iosRes.status, 200);
    const iosTicketData = await iosRes.json();
    const iosTicket = new URL(iosTicketData.manifestUrl).pathname.split('/')[3];

    // 1. Tampered signature -> 403 INVALID_TICKET
    const [pPart, sPart] = androidTicket.split('.');
    const tamperedSig = `${sPart.slice(0, -1)}${sPart.endsWith('a') ? 'b' : 'a'}`;
    const tamperedRes = await fetch(`${gwHttp}/app/download/${pPart}.${tamperedSig}/${fixture.apkName}`);
    assert.equal(tamperedRes.status, 403);
    assert.equal((await tamperedRes.json()).code, 'INVALID_TICKET');

    // 2. Valid ticket with swapped filename -> 403 INVALID_TICKET
    const swappedRes = await fetch(`${gwHttp}/app/download/${androidTicket}/other-app.apk`);
    assert.equal(swappedRes.status, 403);
    assert.equal((await swappedRes.json()).code, 'INVALID_TICKET');

    // 3. Encoded traversal in URL filename -> 403 INVALID_TICKET
    const encodedTraversal = await fetch(`${gwHttp}/app/download/${androidTicket}/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(encodedTraversal.status, 403);
    assert.equal((await encodedTraversal.json()).code, 'INVALID_TICKET');

    // 4. Android ticket rejected on iOS OTA endpoints -> 403 INVALID_TICKET
    const wrongPlatformPlist = await fetch(`${gwHttp}/app/ota/${androidTicket}/manifest.plist`);
    assert.equal(wrongPlatformPlist.status, 403);
    assert.equal((await wrongPlatformPlist.json()).code, 'INVALID_TICKET');

    // 5. Advance clock past TTL -> 410 TICKET_EXPIRED on both download and OTA endpoints
    fakeNow += 61_000;
    const expiredDl = await fetch(`${gwHttp}/app/download/${androidTicket}/${fixture.apkName}`);
    assert.equal(expiredDl.status, 410);
    assert.equal((await expiredDl.json()).code, 'TICKET_EXPIRED');

    const expiredPlist = await fetch(`${gwHttp}/app/ota/${iosTicket}/manifest.plist`);
    assert.equal(expiredPlist.status, 410);
    assert.equal((await expiredPlist.json()).code, 'TICKET_EXPIRED');

    const expiredHtml = await fetch(`${gwHttp}/app/ota/${iosTicket}/install.html`);
    assert.equal(expiredHtml.status, 410);
    assert.equal((await expiredHtml.json()).code, 'TICKET_EXPIRED');

    // 6. Path traversal filename in version.json rejected
    const outsideSecret = join(fixture.root, 'outside-secret.apk');
    writeFileSync(outsideSecret, Buffer.from('SECRET-DATA'));
    const badManifest = structuredClone(fixture.manifest);
    badManifest.android.filename = '../../outside-secret.apk';
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(badManifest));

    const verTraversal = await (await fetch(`${gwHttp}/app/version?platform=android`)).json();
    assert.equal(verTraversal.hasDownload, false);

    const ticketTraversal = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(ticketTraversal.status, 400);
    assert.equal((await ticketTraversal.json()).code, 'INVALID_FILENAME');

    // 7. Symlink escaping releasesDir rejected even with safe filename
    const symlinkName = 'symlink-escape.apk';
    symlinkSync(outsideSecret, join(fixture.releasesDir, 'android', symlinkName));
    badManifest.android.filename = symlinkName;
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(badManifest));

    const verSymlink = await (await fetch(`${gwHttp}/app/version?platform=android`)).json();
    assert.equal(verSymlink.hasDownload, false);

    const ticketSymlink = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(ticketSymlink.status, 404);
    assert.equal((await ticketSymlink.json()).code, 'RELEASE_FILE_MISSING');

    // Restore valid manifest and verify independent per-IP rate limiting (limit=5/min)
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(fixture.manifest));
    fakeNow += 120_000; // fresh rate-limit window
    for (let i = 0; i < 5; i += 1) {
      const okRes = await fetch(`${gwHttp}/app/update-ticket`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'android' }),
      });
      assert.equal(okRes.status, 200);
    }
    const limitedRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(limitedRes.status, 429);
    assert.equal((await limitedRes.json()).code, 'RATE_LIMITED');
  } finally {
    await gw.close();
    fixture.cleanup();
  }
});

test('E-AU-03: Android 200/206 Range streaming, iOS OTA manifest.plist & install.html, TestFlight hot-switch, and missing releasesDir fallback', async () => {
  const fixture = createFixtureReleases();

  const gw = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: fixture.releasesDir,
    appUpdateTicketSecret: 'unit-test-hmac-secret-eau03',
  });
  const gwNoReleases = createGateway({
    dbPath: ':memory:',
    heartbeatMs: 0,
    logger: silent,
    appReleasesDir: join(fixture.root, 'does-not-exist'),
  });

  const addr = await gw.listen(0, '127.0.0.1');
  const noRelAddr = await gwNoReleases.listen(0, '127.0.0.1');
  const gwHttp = `http://127.0.0.1:${addr.port}`;
  const gwNoRelHttp = `http://127.0.0.1:${noRelAddr.port}`;

  try {
    // 1. Android HEAD + 200 full download + 206 single-range download + 416 out-of-range
    const androidTicketRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android' }),
    });
    assert.equal(androidTicketRes.status, 200);
    const androidTicket = await androidTicketRes.json();
    assert.equal(androidTicket.mode, 'apk');
    assert.equal(androidTicket.filename, fixture.apkName);
    assert.equal(androidTicket.sha256, fixture.manifest.android.sha256);
    assert.equal(androidTicket.sizeBytes, fixture.apkBytes.length);

    const headRes = await fetch(androidTicket.downloadUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-length'), String(fixture.apkBytes.length));
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('cache-control'), 'no-store');
    assert.equal(headRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');

    const fullRes = await fetch(androidTicket.downloadUrl);
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get('cache-control'), 'no-store');
    assert.equal(fullRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(fullRes.headers.get('x-content-type-options'), 'nosniff');
    const downloadedFull = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(downloadedFull.length, fixture.apkBytes.length);
    assert.equal(sha256Hex(downloadedFull), fixture.manifest.android.sha256);

    const range1Res = await fetch(androidTicket.downloadUrl, { headers: { Range: 'bytes=0-127' } });
    assert.equal(range1Res.status, 206);
    assert.equal(range1Res.headers.get('content-range'), `bytes 0-127/${fixture.apkBytes.length}`);
    assert.equal(range1Res.headers.get('accept-ranges'), 'bytes');
    assert.equal(range1Res.headers.get('cache-control'), 'no-store');
    const range1Buf = Buffer.from(await range1Res.arrayBuffer());
    assert.deepEqual(range1Buf, fixture.apkBytes.subarray(0, 128));

    const range2Res = await fetch(androidTicket.downloadUrl, { headers: { Range: 'bytes=128-' } });
    assert.equal(range2Res.status, 206);
    assert.equal(range2Res.headers.get('content-range'), `bytes 128-${fixture.apkBytes.length - 1}/${fixture.apkBytes.length}`);
    const range2Buf = Buffer.from(await range2Res.arrayBuffer());
    assert.deepEqual(Buffer.concat([range1Buf, range2Buf]), fixture.apkBytes);

    const badRangeRes = await fetch(androidTicket.downloadUrl, { headers: { Range: 'bytes=9999999-' } });
    assert.equal(badRangeRes.status, 416);

    // 2. iOS OTA mode: manifest.plist + same-ticket .ipa download + install.html (with XML/HTML escaping)
    const iosVer = await (await fetch(`${gwHttp}/app/version?platform=ios`)).json();
    assert.equal(iosVer.ok, true);
    assert.equal(iosVer.available, true);
    assert.equal(iosVer.iosInstallMode, 'ota');
    assert.equal(iosVer.hasDownload, true);

    const iosTicketRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'ios' }),
    });
    assert.equal(iosTicketRes.status, 200);
    const iosTicket = await iosTicketRes.json();
    assert.equal(iosTicket.mode, 'ota');
    assert.ok(iosTicket.manifestUrl.endsWith('/manifest.plist'));
    assert.equal(
      iosTicket.itmsUrl,
      `itms-services://?action=download-manifest&url=${encodeURIComponent(iosTicket.manifestUrl)}`,
    );
    assert.ok(iosTicket.fallbackPageUrl.endsWith('/install.html'));

    const plistRes = await fetch(iosTicket.manifestUrl);
    assert.equal(plistRes.status, 200);
    assert.equal(plistRes.headers.get('content-type'), 'application/xml; charset=utf-8');
    assert.equal(plistRes.headers.get('cache-control'), 'no-store');
    assert.equal(plistRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const plistXml = await plistRes.text();
    assert.match(plistXml, /<string>com\.example\.dshbots<\/string>/);
    assert.match(plistXml, /<string>1\.2\.0<\/string>/);
    assert.match(plistXml, /<string>DSH Bots &amp; Co &lt;Beta&gt;<\/string>/);
    const ipaUrlMatch = /<key>url<\/key>\s*<string>([^<]+)<\/string>/.exec(plistXml);
    assert.ok(ipaUrlMatch, 'manifest.plist must contain software-package url');
    const ipaUrlFromPlist = ipaUrlMatch[1];
    assert.ok(ipaUrlFromPlist.includes(`/app/download/`));
    assert.ok(ipaUrlFromPlist.endsWith(`/${fixture.ipaName}`));

    // Download IPA via URL embedded in manifest.plist
    const ipaDownloadRes = await fetch(ipaUrlFromPlist);
    assert.equal(ipaDownloadRes.status, 200);
    const downloadedIpa = Buffer.from(await ipaDownloadRes.arrayBuffer());
    assert.deepEqual(downloadedIpa, fixture.ipaBytes);

    // Fallback Safari install.html
    const htmlRes = await fetch(iosTicket.fallbackPageUrl);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.equal(htmlRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await htmlRes.text();
    assert.ok(html.includes('itms-services://?action=download-manifest&amp;url='));
    assert.ok(html.includes('DSH Bots &amp; Co &lt;Beta&gt;'));

    // 3. Hot-switch iOS to TestFlight mode by updating version.json on disk (zero restart)
    const tfManifest = structuredClone(fixture.manifest);
    tfManifest.ios.installMode = 'testflight';
    tfManifest.ios.testflightUrl = 'https://testflight.apple.com/join/ExampleCode';
    writeFileSync(join(fixture.releasesDir, 'version.json'), JSON.stringify(tfManifest));

    const tfVer = await (await fetch(`${gwHttp}/app/version?platform=ios`)).json();
    assert.equal(tfVer.iosInstallMode, 'testflight');
    assert.equal(tfVer.hasDownload, true);

    const tfTicketRes = await fetch(`${gwHttp}/app/update-ticket`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'ios' }),
    });
    assert.equal(tfTicketRes.status, 200);
    const tfTicket = await tfTicketRes.json();
    assert.deepEqual(tfTicket, {
      ok: true,
      mode: 'testflight',
      externalUrl: 'https://testflight.apple.com/join/ExampleCode',
      build: 7,
      version: '1.2.0',
    });

    // 4. Missing releasesDir gracefully returns 200 { ok: true, available: false, platform }
    const missingVerRes = await fetch(`${gwNoRelHttp}/app/version?platform=android`);
    assert.equal(missingVerRes.status, 200);
    assert.deepEqual(await missingVerRes.json(), {
      ok: true,
      available: false,
      platform: 'android',
    });

    // 5. X-Forwarded-Proto + Host derivation when no explicit publicBaseUrl or ONEID_REDIRECT_URI
    const fwdTicket = await new Promise((resolvePromise, rejectPromise) => {
      const payload = JSON.stringify({ platform: 'android' });
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: addr.port,
          path: '/app/update-ticket',
          method: 'POST',
          headers: {
            host: 'relay.example.com',
            'x-forwarded-proto': 'https',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              assert.equal(res.statusCode, 200);
              resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (err) {
              rejectPromise(err);
            }
          });
        },
      );
      req.on('error', rejectPromise);
      req.end(payload);
    });
    assert.ok(fwdTicket.downloadUrl.startsWith('https://relay.example.com/app/download/'));
  } finally {
    await gw.close();
    await gwNoReleases.close();
    fixture.cleanup();
  }
});

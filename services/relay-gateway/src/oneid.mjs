import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';

const TX_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 15 * 60_000;
const WEB_CODE_TTL_MS = 60_000;
const WEB_DOWNLOAD_ACCESS_TTL_MS = 60 * 60_000;
const CLOCK_SKEW_SEC = 30;
const DEEP_LINK_BASE = 'dshbots://oneid';
const DEFAULT_ZHIYU_MOBILE_SSO_URL = 'https://zhiyu.ciqtek.com/auth/oneid/mobile-sso';
const ZHIYU_SSO_TICKET_TTL_SEC = 30;
const ZHIYU_SSO_MIN_SECRET_LEN = 32;
const DEFAULT_ZHIYU_RETURN_TO = '/m/';
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const sha256Hex = (s) => createHash('sha256').update(String(s ?? '')).digest('hex');
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const pkceChallenge = (verifier) => createHash('sha256').update(verifier).digest('base64url');

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function deriveAesKey(secret) {
  return Buffer.from(hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.from('ciqtek-dshbots-oneid-v1'), Buffer.from('aes-256-gcm'), 32));
}

function encryptText(plain, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
}

function decryptText(enc, key) {
  if (typeof enc !== 'string' || !enc) return null;
  const parts = enc.split('.');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ct = Buffer.from(parts[2], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function parseJwtParts(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const signature = Buffer.from(parts[2], 'base64url');
    return { header, payload, signingInput: Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'), signature };
  } catch {
    return null;
  }
}

function audMatches(aud, expected) {
  if (typeof aud === 'string') return aud === expected;
  if (Array.isArray(aud)) return aud.includes(expected);
  return false;
}

function readJsonBody(req, limit = 16_384) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => {
      if (size > limit) return resolve(null);
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function sendRedirect(res, location) {
  if (res.headersSent) return;
  res.writeHead(302, {
    location,
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end();
}

function bearerOf(req) {
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(String(req.headers.authorization ?? ''));
  return m ? m[1] : '';
}

function extractSessionAccessToken(req) {
  const xOneId = Array.isArray(req.headers['x-oneid-access'])
    ? req.headers['x-oneid-access'][0]
    : req.headers['x-oneid-access'];
  if (typeof xOneId === 'string' && xOneId.trim()) {
    return xOneId.trim();
  }
  return bearerOf(req);
}

function extractEmail(userinfo) {
  return String(userinfo?.email ?? '').trim();
}

function extractEmployeeNo(userinfo) {
  return String(
    userinfo?.employeeNo ??
      userinfo?.employee_no ??
      userinfo?.jobNumber ??
      userinfo?.job_number ??
      userinfo?.empNo ??
      userinfo?.employee_id ??
      '',
  ).trim();
}

function sanitizeZhiyuReturnTo(raw) {
  if (typeof raw !== 'string') return DEFAULT_ZHIYU_RETURN_TO;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return DEFAULT_ZHIYU_RETURN_TO;
  }
  if (raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) {
    return DEFAULT_ZHIYU_RETURN_TO;
  }
  return raw;
}

function isActiveUserStatus(status) {
  const st = String(status ?? 'active').toLowerCase().trim();
  return st === 'active' || st === 'enabled' || st === '';
}

function isUserActive(userinfo) {
  if (!userinfo || typeof userinfo !== 'object') return false;
  if (typeof userinfo.active === 'boolean' && !userinfo.active) return false;
  return isActiveUserStatus(userinfo.status);
}

function deriveBaseFromRedirectUri(redirectUri) {
  if (typeof redirectUri !== 'string') return '';
  const trimmed = redirectUri.trim().replace(/\/+$/, '');
  const suffix = '/auth/oneid/callback';
  if (trimmed.endsWith(suffix)) {
    return trimmed.slice(0, -suffix.length);
  }
  return '';
}

function isTransientUpstreamError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.transient === true) return true;
  if (typeof err.status === 'number') {
    return err.status >= 500 || err.status === 429;
  }
  return false;
}

function doneHtml(status = 'ok') {
  const safeStatus = encodeURIComponent(String(status || 'ok'));
  const deepLink = `${DEEP_LINK_BASE}?status=${safeStatus}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>国仪 OneID 登录完成</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 0; padding: 36px 20px; background: #f6f7f9; color: #111827; text-align: center; }
    .card { max-width: 380px; margin: 48px auto; background: #fff; border-radius: 18px; padding: 28px 22px; box-shadow: 0 8px 28px rgba(0,0,0,.06); }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 14px; color: #4b5563; line-height: 1.6; }
    a.btn { display: block; margin-top: 20px; padding: 13px 18px; border-radius: 12px; background: #24473c; color: #fff; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>OneID 认证已返回</h1>
    <p>如果未自动切回 DSH Bots App，请点击下方按钮返回应用完成登录。</p>
    <a class="btn" href="${deepLink}">返回 DSH Bots App</a>
  </div>
  <script>try { window.location.href = ${JSON.stringify(deepLink)}; } catch (_) {}</script>
</body>
</html>`;
}

export function createOneIdBff({
  db,
  issuer,
  appCode,
  clientId,
  clientSecret,
  redirectUri,
  publicBaseUrl = '',
  sessionSecret,
  zhiyuMobileSsoSecret = '',
  zhiyuMobileSsoUrl = '',
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger = console,
}) {
  const normalizedIssuer = String(issuer ?? '').replace(/\/+$/, '');
  const normalizedPublicBaseUrl =
    typeof publicBaseUrl === 'string' && publicBaseUrl.trim()
      ? publicBaseUrl.trim().replace(/\/+$/, '')
      : deriveBaseFromRedirectUri(redirectUri);
  const aesKey = deriveAesKey(sessionSecret || randomBytes(32).toString('hex'));
  const normalizedZhiyuSsoSecret =
    typeof zhiyuMobileSsoSecret === 'string' ? zhiyuMobileSsoSecret.trim() : '';
  const resolvedZhiyuSsoUrl =
    typeof zhiyuMobileSsoUrl === 'string' && zhiyuMobileSsoUrl.trim()
      ? zhiyuMobileSsoUrl.trim()
      : DEFAULT_ZHIYU_MOBILE_SSO_URL;

  db.exec(`
    CREATE TABLE IF NOT EXISTS oneid_transactions (
      login_id TEXT PRIMARY KEY,
      state_hash TEXT UNIQUE NOT NULL,
      poll_token_hash TEXT NOT NULL,
      nonce TEXT NOT NULL,
      pkce_verifier_enc TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      session_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mobile_sessions (
      session_id TEXT PRIMARY KEY,
      oneid_sub TEXT NOT NULL,
      oneid_sid TEXT,
      display_name TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      employee_no TEXT NOT NULL DEFAULT '',
      user_status TEXT NOT NULL,
      access_token_hash TEXT UNIQUE NOT NULL,
      access_expires_at INTEGER NOT NULL,
      refresh_token_hash TEXT UNIQUE NOT NULL,
      previous_refresh_hash TEXT,
      oneid_refresh_enc TEXT,
      oneid_access_enc TEXT,
      revoked INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mobile_sessions_prev_refresh ON mobile_sessions(previous_refresh_hash);
    CREATE TABLE IF NOT EXISTS oneid_web_codes (
      code_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
  `);

  const sessionCols = new Set(db.prepare('PRAGMA table_info(mobile_sessions)').all().map((c) => c.name));
  if (!sessionCols.has('email')) {
    db.exec("ALTER TABLE mobile_sessions ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  }
  if (!sessionCols.has('employee_no')) {
    db.exec("ALTER TABLE mobile_sessions ADD COLUMN employee_no TEXT NOT NULL DEFAULT ''");
  }

  const q = {
    insertTx: db.prepare(`
      INSERT INTO oneid_transactions(login_id, state_hash, poll_token_hash, nonce, pkce_verifier_enc, mode, status, error_code, session_id, expires_at, created_at)
      VALUES(?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)
    `),
    getTxByState: db.prepare('SELECT * FROM oneid_transactions WHERE state_hash = ?'),
    getTxByLogin: db.prepare('SELECT * FROM oneid_transactions WHERE login_id = ?'),
    consumeTxPending: db.prepare(`
      UPDATE oneid_transactions
      SET status = ?, error_code = ?, session_id = ?
      WHERE login_id = ? AND status = 'pending'
    `),
    markTxExchanged: db.prepare(`
      UPDATE oneid_transactions
      SET status = 'exchanged'
      WHERE login_id = ? AND status = 'authorized'
    `),
    pruneTx: db.prepare('DELETE FROM oneid_transactions WHERE expires_at < ?'),

    insertSession: db.prepare(`
      INSERT INTO mobile_sessions(session_id, oneid_sub, oneid_sid, display_name, email, employee_no, user_status, access_token_hash, access_expires_at, refresh_token_hash, previous_refresh_hash, oneid_refresh_enc, oneid_access_enc, revoked, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?)
    `),
    getSessionById: db.prepare('SELECT * FROM mobile_sessions WHERE session_id = ?'),
    getSessionByAccess: db.prepare('SELECT * FROM mobile_sessions WHERE access_token_hash = ?'),
    getSessionByRefresh: db.prepare('SELECT * FROM mobile_sessions WHERE refresh_token_hash = ?'),
    getSessionByPrevRefresh: db.prepare('SELECT * FROM mobile_sessions WHERE previous_refresh_hash = ?'),
    rotateSession: db.prepare(`
      UPDATE mobile_sessions
      SET display_name = ?, email = ?, employee_no = ?, user_status = ?, access_token_hash = ?, access_expires_at = ?,
          previous_refresh_hash = refresh_token_hash, refresh_token_hash = ?,
          oneid_refresh_enc = ?, oneid_access_enc = ?, updated_at = ?
      WHERE session_id = ? AND refresh_token_hash = ? AND revoked = 0
    `),
    revokeSession: db.prepare('UPDATE mobile_sessions SET revoked = 1, updated_at = ? WHERE session_id = ?'),
    activateSessionAccess: db.prepare(`
      UPDATE mobile_sessions
      SET access_token_hash = ?, access_expires_at = ?, updated_at = ?
      WHERE session_id = ? AND revoked = 0
    `),
    insertWebCode: db.prepare(`
      INSERT INTO oneid_web_codes(code_hash, session_id, expires_at, consumed, created_at)
      VALUES(?, ?, ?, 0, ?)
    `),
    getWebCode: db.prepare('SELECT * FROM oneid_web_codes WHERE code_hash = ?'),
    consumeWebCode: db.prepare(`
      UPDATE oneid_web_codes
      SET consumed = 1
      WHERE code_hash = ? AND consumed = 0 AND expires_at >= ?
    `),
    pruneWebCodes: db.prepare('DELETE FROM oneid_web_codes WHERE expires_at < ?'),
  };

  let discoveryCache = null;
  let jwksCache = { keys: new Map(), fetchedAt: 0 };

  async function getDiscovery() {
    if (discoveryCache && now() - discoveryCache.fetchedAt < 10 * 60_000) {
      return discoveryCache.data;
    }
    const res = await fetchImpl(`${normalizedIssuer}/.well-known/openid-configuration`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`discovery failed (${res.status})`);
    const data = await res.json();
    if (!data?.authorization_endpoint || !data?.token_endpoint || !data?.jwks_uri) {
      throw new Error('incomplete openid discovery document');
    }
    discoveryCache = { data, fetchedAt: now() };
    return data;
  }

  async function getJwkByKid(kid, forceRefresh = false) {
    if (!forceRefresh && jwksCache.keys.has(kid) && now() - jwksCache.fetchedAt < 10 * 60_000) {
      return jwksCache.keys.get(kid);
    }
    const disc = await getDiscovery();
    const res = await fetchImpl(disc.jwks_uri, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`jwks fetch failed (${res.status})`);
    const body = await res.json();
    const map = new Map();
    for (const k of body?.keys ?? []) {
      if (k?.kid && k?.kty === 'RSA') {
        map.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
      }
    }
    jwksCache = { keys: map, fetchedAt: now() };
    return map.get(kid) ?? null;
  }

  async function verifyRs256Jwt(token, { expectedAud, expectedTokenUse = null, expectedNonce = null }) {
    const parsed = parseJwtParts(token);
    if (!parsed) throw new Error('malformed_jwt');
    const { header, payload, signingInput, signature } = parsed;
    if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
      throw new Error('unsupported_alg_or_kid');
    }
    let pubKey = await getJwkByKid(header.kid, false);
    if (!pubKey) pubKey = await getJwkByKid(header.kid, true);
    if (!pubKey) throw new Error('unknown_kid');

    const sigOk = cryptoVerify('RSA-SHA256', signingInput, pubKey, signature);
    if (!sigOk) throw new Error('bad_signature');

    const nowSec = Math.floor(now() / 1000);
    if (payload.iss !== normalizedIssuer) throw new Error('bad_issuer');
    if (expectedAud && !audMatches(payload.aud, expectedAud)) throw new Error('bad_audience');
    if (typeof payload.exp !== 'number' || nowSec > payload.exp + CLOCK_SKEW_SEC) throw new Error('token_expired');
    if (typeof payload.nbf === 'number' && nowSec + CLOCK_SKEW_SEC < payload.nbf) throw new Error('token_not_yet_valid');
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) throw new Error('missing_sub');
    if (expectedTokenUse && payload.token_use !== expectedTokenUse) throw new Error('bad_token_use');
    if (expectedNonce && payload.nonce !== expectedNonce) throw new Error('bad_nonce');
    return payload;
  }

  function tokenAuthHeader() {
    return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
  }

  async function fetchUserInfo(oneidAccessToken) {
    const disc = await getDiscovery();
    const userinfoEndpoint = disc.userinfo_endpoint || `${normalizedIssuer}/oauth2/userinfo`;
    let res;
    try {
      res = await fetchImpl(userinfoEndpoint, {
        headers: { Authorization: `Bearer ${oneidAccessToken}`, accept: 'application/json' },
      });
    } catch (cause) {
      const err = new Error(`userinfo_network_error: ${cause?.message || cause}`);
      err.transient = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`userinfo_failed_${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  }

  async function exchangeCodeWithOneId(code, codeVerifier) {
    const disc = await getDiscovery();
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
    });
    const res = await fetchImpl(disc.token_endpoint, {
      method: 'POST',
      headers: {
        Authorization: tokenAuthHeader(),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(data.error || `token_exchange_failed_${res.status}`);
    }
    return data;
  }

  async function refreshWithOneId(oneidRefreshToken) {
    const disc = await getDiscovery();
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: oneidRefreshToken,
      client_id: clientId,
    });
    let res;
    try {
      res = await fetchImpl(disc.token_endpoint, {
        method: 'POST',
        headers: {
          Authorization: tokenAuthHeader(),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: form.toString(),
      });
    } catch (cause) {
      const err = new Error(`oneid_refresh_network_error: ${cause?.message || cause}`);
      err.transient = true;
      throw err;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      const err = new Error(data.error || `oneid_refresh_failed_${res.status}`);
      err.status = res.status;
      if (data.error) err.oauthError = data.error;
      throw err;
    }
    return data;
  }

  async function revokeOneIdToken(token, tokenTypeHint = 'refresh_token') {
    if (!token) return;
    try {
      const disc = await getDiscovery();
      const revokeUrl = disc.revocation_endpoint || `${normalizedIssuer}/oauth2/revoke`;
      const form = new URLSearchParams({ token, token_type_hint: tokenTypeHint, client_id: clientId });
      await fetchImpl(revokeUrl, {
        method: 'POST',
        headers: {
          Authorization: tokenAuthHeader(),
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
    } catch (err) {
      logger?.warn?.(`[oneid] revoke warning: ${err?.message || err}`);
    }
  }

  async function globalLogoutOneId(oneidAccessToken) {
    if (!oneidAccessToken) return;
    try {
      const disc = await getDiscovery();
      const logoutUrl = disc.end_session_endpoint || `${normalizedIssuer}/oauth2/logout`;
      await fetchImpl(logoutUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${oneidAccessToken}`, accept: 'application/json' },
      });
    } catch (err) {
      logger?.warn?.(`[oneid] global logout warning: ${err?.message || err}`);
    }
  }

  // Serializes refresh operations per session_id to avoid concurrent rotation races.
  const refreshLocks = new Map();

  function resolveDownloadPageUrl(req) {
    if (normalizedPublicBaseUrl) {
      return `${normalizedPublicBaseUrl}/download`;
    }
    const rawProto = Array.isArray(req.headers['x-forwarded-proto'])
      ? req.headers['x-forwarded-proto'][0]
      : req.headers['x-forwarded-proto'];
    const firstProto = String(rawProto ?? '').split(',')[0].trim().toLowerCase();
    const proto = firstProto === 'https' || firstProto === 'http'
      ? firstProto
      : (req.socket?.encrypted ? 'https' : 'http');
    const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const host = String(rawHost ?? '127.0.0.1').trim().replace(/\/+$/, '');
    return `${proto}://${host}/download`;
  }

  function redirectAfterCallback(res, req, tx, { ok = false, status = 'error', reason = '', webCode = '' }) {
    if (tx?.mode === 'web_download') {
      const target = resolveDownloadPageUrl(req);
      if (ok && webCode) {
        return sendRedirect(res, `${target}#code=${encodeURIComponent(webCode)}`);
      }
      return sendRedirect(res, `${target}#auth_error=${encodeURIComponent(reason || status || 'auth_failed')}`);
    }
    if (ok) {
      return sendRedirect(res, `${DEEP_LINK_BASE}?status=ok`);
    }
    if (reason) {
      return sendRedirect(res, `${DEEP_LINK_BASE}?status=${encodeURIComponent(status)}&reason=${encodeURIComponent(reason)}`);
    }
    return sendRedirect(res, `${DEEP_LINK_BASE}?status=${encodeURIComponent(status)}`);
  }

  async function handle(req, res, pathname, url) {
    if (pathname === '/auth/oneid/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, reason: 'invalid_json' });
      const mode =
        body.mode === 'silent'
          ? 'silent'
          : body.mode === 'web_download'
            ? 'web_download'
            : 'interactive';
      q.pruneTx.run(now() - 60_000);

      let disc;
      try {
        disc = await getDiscovery();
      } catch (err) {
        logger?.error?.(`[oneid] discovery failed: ${err?.message || err}`);
        return sendJson(res, 502, { ok: false, reason: 'oneid_unavailable' });
      }

      const loginId = randomUUID();
      const state = b64u(randomBytes(24));
      const pollToken = b64u(randomBytes(32));
      const nonce = b64u(randomBytes(16));
      const verifier = b64u(randomBytes(32));
      const challenge = pkceChallenge(verifier);
      const createdAt = now();
      const expiresAt = createdAt + TX_TTL_MS;

      q.insertTx.run(loginId, sha256Hex(state), sha256Hex(pollToken), nonce, encryptText(verifier, aesKey), mode, expiresAt, createdAt);

      const authUrl = new URL(disc.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'openid profile');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      if (mode === 'silent') authUrl.searchParams.set('prompt', 'none');

      if (mode === 'web_download') {
        return sendJson(res, 200, {
          ok: true,
          mode,
          expiresAt,
          authorizeUrl: authUrl.toString(),
        });
      }

      return sendJson(res, 200, {
        ok: true,
        loginId,
        pollToken,
        mode,
        expiresAt,
        authorizeUrl: authUrl.toString(),
      });
    }

    if (pathname === '/auth/oneid/callback' && req.method === 'GET') {
      const state = url.searchParams.get('state') || '';
      const code = url.searchParams.get('code') || '';
      const oauthError = url.searchParams.get('error') || '';
      if (!state) return sendRedirect(res, `${DEEP_LINK_BASE}?status=error&reason=missing_state`);

      const tx = q.getTxByState.get(sha256Hex(state));
      if (!tx || tx.status !== 'pending' || now() > tx.expires_at) {
        return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'invalid_or_expired_state' });
      }

      if (oauthError) {
        const nextStatus = oauthError === 'login_required' ? 'login_required' : 'error';
        const consumed = q.consumeTxPending.run(nextStatus, oauthError, null, tx.login_id);
        if (consumed.changes === 0) {
          return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'state_replayed' });
        }
        return redirectAfterCallback(res, req, tx, { status: nextStatus, reason: oauthError });
      }

      if (!code) {
        q.consumeTxPending.run('error', 'missing_code', null, tx.login_id);
        return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'missing_code' });
      }

      const verifier = decryptText(tx.pkce_verifier_enc, aesKey);
      if (!verifier) {
        q.consumeTxPending.run('error', 'verifier_error', null, tx.login_id);
        return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'verifier_error' });
      }

      try {
        const tokens = await exchangeCodeWithOneId(code, verifier);
        const accessClaims = await verifyRs256Jwt(tokens.access_token, {
          expectedAud: appCode,
          expectedTokenUse: 'access_token',
        });
        if (tokens.id_token) {
          const idClaims = await verifyRs256Jwt(tokens.id_token, {
            expectedAud: clientId,
            expectedNonce: tx.nonce,
          });
          if (idClaims.sub !== accessClaims.sub) throw new Error('sub_mismatch');
        }
        const userinfo = await fetchUserInfo(tokens.access_token);
        if (userinfo.sub && userinfo.sub !== accessClaims.sub) throw new Error('userinfo_sub_mismatch');
        if (!isUserActive(userinfo)) {
          q.consumeTxPending.run('error', 'user_disabled', null, tx.login_id);
          return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'user_disabled' });
        }

        const displayName = String(userinfo.name || userinfo.nickname || userinfo.preferred_username || accessClaims.sub).trim();
        const email = extractEmail(userinfo);
        const employeeNo = extractEmployeeNo(userinfo);
        const sessionId = randomUUID();
        const gwAccess = b64u(randomBytes(32));
        const gwRefresh = b64u(randomBytes(32));
        const ts = now();

        // Store placeholder session; actual plaintext tokens are minted on single-use /exchange or /download/session!
        q.insertSession.run(
          sessionId,
          accessClaims.sub,
          typeof accessClaims.sid === 'string' ? accessClaims.sid : null,
          displayName,
          email,
          employeeNo,
          String(userinfo.status || 'active'),
          sha256Hex(gwAccess),
          ts + (tx.mode === 'web_download' ? WEB_DOWNLOAD_ACCESS_TTL_MS : ACCESS_TTL_MS),
          sha256Hex(gwRefresh),
          tokens.refresh_token ? encryptText(tokens.refresh_token, aesKey) : null,
          encryptText(tokens.access_token, aesKey),
          ts,
        );

        const consumed = q.consumeTxPending.run('authorized', null, sessionId, tx.login_id);
        if (consumed.changes === 0) {
          q.revokeSession.run(now(), sessionId);
          return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'state_replayed' });
        }

        if (tx.mode === 'web_download') {
          q.pruneWebCodes.run(ts - 10 * 60_000);
          const webCode = b64u(randomBytes(32));
          q.insertWebCode.run(sha256Hex(webCode), sessionId, ts + WEB_CODE_TTL_MS, ts);
          return redirectAfterCallback(res, req, tx, { ok: true, webCode });
        }

        return redirectAfterCallback(res, req, tx, { ok: true });
      } catch (err) {
        logger?.warn?.(`[oneid] callback auth failed: ${err?.message || err}`);
        q.consumeTxPending.run('error', String(err?.message || 'auth_failed').slice(0, 64), null, tx.login_id);
        return redirectAfterCallback(res, req, tx, { status: 'error', reason: 'auth_failed' });
      }
    }

    if (pathname === '/auth/oneid/done' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      return res.end(req.method === 'HEAD' ? undefined : doneHtml(url.searchParams.get('status') || 'ok'));
    }

    if (pathname === '/auth/oneid/exchange' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || typeof body.loginId !== 'string' || typeof body.pollToken !== 'string') {
        return sendJson(res, 400, { ok: false, reason: 'missing_credentials' });
      }
      const tx = q.getTxByLogin.get(body.loginId);
      if (!tx || tx.mode === 'web_download' || !safeEqualHex(tx.poll_token_hash, sha256Hex(body.pollToken))) {
        return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      }
      if (tx.status === 'pending') {
        if (now() > tx.expires_at) {
          q.consumeTxPending.run('error', 'expired', null, tx.login_id);
          return sendJson(res, 410, { ok: false, status: 'expired', reason: 'expired' });
        }
        return sendJson(res, 200, { ok: true, status: 'pending' });
      }
      if (tx.status === 'login_required') {
        return sendJson(res, 200, { ok: true, status: 'login_required' });
      }
      if (tx.status === 'error') {
        return sendJson(res, 403, { ok: false, status: 'error', reason: tx.error_code || 'auth_failed' });
      }
      if (tx.status !== 'authorized' || !tx.session_id) {
        return sendJson(res, 401, { ok: false, reason: 'already_exchanged' });
      }

      const claimed = q.markTxExchanged.run(tx.login_id);
      if (claimed.changes === 0) {
        return sendJson(res, 401, { ok: false, reason: 'already_exchanged' });
      }

      const session = q.getSessionById.get(tx.session_id);
      if (!session || session.revoked) {
        return sendJson(res, 401, { ok: false, reason: 'session_revoked' });
      }

      // Mint fresh plaintext gateway access + refresh pair on exchange so tokens never sit in plaintext in SQLite.
      const accessToken = b64u(randomBytes(32));
      const refreshToken = b64u(randomBytes(32));
      const ts = now();
      const accessExpiresAt = ts + ACCESS_TTL_MS;
      db.prepare(`
        UPDATE mobile_sessions
        SET access_token_hash = ?, access_expires_at = ?, refresh_token_hash = ?, updated_at = ?
        WHERE session_id = ?
      `).run(sha256Hex(accessToken), accessExpiresAt, sha256Hex(refreshToken), ts, session.session_id);

      return sendJson(res, 200, {
        ok: true,
        status: 'authorized',
        accessToken,
        refreshToken,
        expiresAt: accessExpiresAt,
        user: {
          sub: session.oneid_sub,
          name: session.display_name,
          status: session.user_status,
        },
      });
    }

    if (pathname === '/auth/me' && req.method === 'GET') {
      const token = bearerOf(req);
      if (!token) return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      const session = q.getSessionByAccess.get(sha256Hex(token));
      if (!session || session.revoked || now() > session.access_expires_at) {
        return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      }
      if (!isActiveUserStatus(session.user_status)) {
        q.revokeSession.run(now(), session.session_id);
        return sendJson(res, 403, { ok: false, reason: 'user_disabled' });
      }
      return sendJson(res, 200, {
        ok: true,
        user: {
          sub: session.oneid_sub,
          name: session.display_name,
          status: session.user_status,
        },
        expiresAt: session.access_expires_at,
      });
    }

    if (pathname === '/auth/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const refreshToken = typeof body?.refreshToken === 'string' ? body.refreshToken.trim() : '';
      if (!refreshToken) return sendJson(res, 400, { ok: false, reason: 'missing_refresh_token' });
      const refreshHash = sha256Hex(refreshToken);

      // Replay detection: if an already-rotated previous refresh token is presented again, revoke entire session!
      const replayed = q.getSessionByPrevRefresh.get(refreshHash);
      if (replayed) {
        q.revokeSession.run(now(), replayed.session_id);
        const oldOneIdRefresh = decryptText(replayed.oneid_refresh_enc, aesKey);
        await revokeOneIdToken(oldOneIdRefresh);
        return sendJson(res, 401, { ok: false, reason: 'refresh_token_replayed' });
      }

      const session = q.getSessionByRefresh.get(refreshHash);
      if (!session || session.revoked) {
        return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
      }

      // Serialize concurrent refreshes per session_id
      const prevLock = refreshLocks.get(session.session_id) || Promise.resolve();
      let release;
      const nextLock = new Promise((r) => {
        release = r;
      });
      refreshLocks.set(session.session_id, nextLock);
      await prevLock;

      try {
        const latest = q.getSessionById.get(session.session_id);
        if (!latest || latest.revoked || latest.refresh_token_hash !== refreshHash) {
          if (latest && latest.previous_refresh_hash === refreshHash) {
            q.revokeSession.run(now(), latest.session_id);
          }
          return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        }

        let nextOneIdRefreshEnc = latest.oneid_refresh_enc;
        let nextOneIdAccessEnc = latest.oneid_access_enc;
        let nextDisplayName = latest.display_name;
        let nextEmail = latest.email || '';
        let nextEmployeeNo = latest.employee_no || '';
        let nextUserStatus = latest.user_status;

        const storedOneIdRefresh = decryptText(latest.oneid_refresh_enc, aesKey);
        if (storedOneIdRefresh) {
          try {
            const refreshed = await refreshWithOneId(storedOneIdRefresh);
            await verifyRs256Jwt(refreshed.access_token, {
              expectedAud: appCode,
              expectedTokenUse: 'access_token',
            });
            const userinfo = await fetchUserInfo(refreshed.access_token);
            if (!isUserActive(userinfo)) {
              q.revokeSession.run(now(), latest.session_id);
              return sendJson(res, 403, { ok: false, reason: 'user_disabled' });
            }
            nextDisplayName = String(userinfo.name || userinfo.nickname || latest.display_name).trim();
            nextEmail = extractEmail(userinfo) || nextEmail;
            nextEmployeeNo = extractEmployeeNo(userinfo) || nextEmployeeNo;
            nextUserStatus = String(userinfo.status || 'active');
            nextOneIdAccessEnc = encryptText(refreshed.access_token, aesKey);
            if (refreshed.refresh_token) {
              nextOneIdRefreshEnc = encryptText(refreshed.refresh_token, aesKey);
            }
          } catch (err) {
            logger?.warn?.(`[oneid] refresh failed: ${err?.message || err}`);
            if (isTransientUpstreamError(err)) {
              return sendJson(res, 502, { ok: false, reason: 'oneid_unavailable' });
            }
            q.revokeSession.run(now(), latest.session_id);
            return sendJson(res, 401, { ok: false, reason: 'oneid_session_expired' });
          }
        }

        const nextAccess = b64u(randomBytes(32));
        const nextRefresh = b64u(randomBytes(32));
        const ts = now();
        const nextAccessExpiresAt = ts + ACCESS_TTL_MS;
        const rotated = q.rotateSession.run(
          nextDisplayName,
          nextEmail,
          nextEmployeeNo,
          nextUserStatus,
          sha256Hex(nextAccess),
          nextAccessExpiresAt,
          sha256Hex(nextRefresh),
          nextOneIdRefreshEnc,
          nextOneIdAccessEnc,
          ts,
          latest.session_id,
          refreshHash,
        );
        if (rotated.changes === 0) {
          return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        }

        return sendJson(res, 200, {
          ok: true,
          accessToken: nextAccess,
          refreshToken: nextRefresh,
          expiresAt: nextAccessExpiresAt,
          user: {
            sub: latest.oneid_sub,
            name: nextDisplayName,
            status: nextUserStatus,
          },
        });
      } finally {
        release();
        if (refreshLocks.get(session.session_id) === nextLock) refreshLocks.delete(session.session_id);
      }
    }

    if (pathname === '/auth/zhiyu-sso-ticket' && req.method === 'POST') {
      const token = extractSessionAccessToken(req);
      const verification = verifySessionAccessToken(token);
      if (!verification.ok) {
        const status = verification.reason === 'user_disabled' ? 403 : 401;
        return sendJson(res, status, {
          ok: false,
          error: status === 403 ? 'user_disabled' : 'unauthorized',
          reason: verification.reason,
        });
      }

      if (normalizedZhiyuSsoSecret.length < ZHIYU_SSO_MIN_SECRET_LEN) {
        return sendJson(res, 501, { error: 'zhiyu_sso_not_configured' });
      }

      const body = (await readJsonBody(req)) || {};
      const returnTo = sanitizeZhiyuReturnTo(body.returnTo);
      const nowSec = Math.floor(now() / 1000);
      const payload = {
        v: 1,
        iss: 'dshbots-relay-gateway',
        aud: 'ciqtek-zhiyu-web',
        jti: randomBytes(16).toString('hex'),
        iat: nowSec,
        exp: nowSec + ZHIYU_SSO_TICKET_TTL_SEC,
        sub: verification.sub,
        name: verification.name || '',
        email: verification.email || '',
        employeeNo: verification.employeeNo || '',
      };
      const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const sigB64 = createHmac('sha256', normalizedZhiyuSsoSecret).update(payloadB64, 'utf8').digest('base64url');
      const ticket = `${payloadB64}.${sigB64}`;
      const ssoUrl = `${resolvedZhiyuSsoUrl}?ticket=${encodeURIComponent(ticket)}&return_to=${encodeURIComponent(returnTo)}`;

      return sendJson(res, 200, {
        url: ssoUrl,
        expiresInSec: ZHIYU_SSO_TICKET_TTL_SEC,
      });
    }

    if (pathname === '/auth/logout' && req.method === 'POST') {
      const body = (await readJsonBody(req)) || {};
      const scope = body.scope === 'global' ? 'global' : 'local';
      const accessToken = bearerOf(req);
      const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';

      const session =
        (accessToken ? q.getSessionByAccess.get(sha256Hex(accessToken)) : null) ||
        (refreshToken ? q.getSessionByRefresh.get(sha256Hex(refreshToken)) : null);

      if (!session || session.revoked) {
        // Idempotent repeat logout succeeds cleanly
        return sendJson(res, 200, { ok: true, scope, alreadyLoggedOut: true });
      }

      q.revokeSession.run(now(), session.session_id);
      const oneidRefresh = decryptText(session.oneid_refresh_enc, aesKey);
      const oneidAccess = decryptText(session.oneid_access_enc, aesKey);

      if (scope === 'global') {
        await globalLogoutOneId(oneidAccess);
      }
      await revokeOneIdToken(oneidRefresh);

      return sendJson(res, 200, { ok: true, scope });
    }

    return false;
  }

  function verifySessionAccessToken(rawToken) {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) return { ok: false, reason: 'missing_access_token' };
    const session = q.getSessionByAccess.get(sha256Hex(token));
    if (!session) return { ok: false, reason: 'invalid_session' };
    if (session.revoked) return { ok: false, reason: 'session_revoked' };
    if (now() > session.access_expires_at) return { ok: false, reason: 'session_expired' };
    if (!isActiveUserStatus(session.user_status)) {
      q.revokeSession.run(now(), session.session_id);
      return { ok: false, reason: 'user_disabled' };
    }
    return {
      ok: true,
      sub: session.oneid_sub,
      name: session.display_name,
      email: session.email || '',
      employeeNo: session.employee_no || '',
    };
  }

  function exchangeWebDownloadCode(rawCode) {
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!code || code.length > 256) {
      return { ok: false, status: 400, code: 'MISSING_CODE', reason: 'missing_code' };
    }
    const ts = now();
    q.pruneWebCodes.run(ts - 10 * 60_000);
    const codeHash = sha256Hex(code);
    const rec = q.getWebCode.get(codeHash);
    if (!rec) {
      return { ok: false, status: 401, code: 'INVALID_CODE', reason: 'invalid_code' };
    }
    if (rec.consumed) {
      return { ok: false, status: 401, code: 'CODE_REPLAYED', reason: 'code_replayed' };
    }
    if (ts > rec.expires_at) {
      return { ok: false, status: 401, code: 'CODE_EXPIRED', reason: 'code_expired' };
    }
    const claimed = q.consumeWebCode.run(codeHash, ts);
    if (claimed.changes === 0) {
      return { ok: false, status: 401, code: 'CODE_REPLAYED', reason: 'code_replayed' };
    }
    const session = q.getSessionById.get(rec.session_id);
    if (!session || session.revoked) {
      return { ok: false, status: 401, code: 'SESSION_REVOKED', reason: 'session_revoked' };
    }
    if (!isActiveUserStatus(session.user_status)) {
      q.revokeSession.run(ts, session.session_id);
      return { ok: false, status: 403, code: 'USER_DISABLED', reason: 'user_disabled' };
    }

    const accessToken = b64u(randomBytes(32));
    const accessExpiresAt = ts + WEB_DOWNLOAD_ACCESS_TTL_MS;
    const activated = q.activateSessionAccess.run(sha256Hex(accessToken), accessExpiresAt, ts, session.session_id);
    if (activated.changes === 0) {
      return { ok: false, status: 401, code: 'SESSION_REVOKED', reason: 'session_revoked' };
    }
    return {
      ok: true,
      accessToken,
      expiresAt: accessExpiresAt,
      user: {
        sub: session.oneid_sub,
        name: session.display_name,
        email: session.email || '',
        employeeNo: session.employee_no || '',
        status: session.user_status,
      },
    };
  }

  return { handle, verifySessionAccessToken, exchangeWebDownloadCode };
}

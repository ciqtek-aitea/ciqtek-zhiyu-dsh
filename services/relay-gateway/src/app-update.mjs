import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { clientIp } from './protocol.mjs';

export const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]{1,128}\.(apk|ipa|dmg|pkg|exe|msi|zip)$/;

const MOBILE_PLATFORMS = new Set(['android', 'ios']);
const DESKTOP_PLATFORMS = new Set(['macos', 'windows']);
const ALL_PLATFORMS = new Set(['macos', 'windows', 'android', 'ios']);
const PLATFORM_EXTS = {
  android: new Set(['.apk']),
  ios: new Set(['.ipa']),
  macos: new Set(['.dmg', '.pkg', '.zip']),
  windows: new Set(['.exe', '.msi', '.zip']),
};
const DEFAULT_ARCH_BY_PLATFORM = {
  macos: 'arm64',
  windows: 'x64',
  android: 'arm64-v8a',
  ios: 'arm64',
};
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_TICKET_TTL_MS = 5 * 60_000;
const DEFAULT_DESKTOP_TICKET_TTL_MS = 20 * 60_000;
const DEFAULT_RATE_LIMIT_PER_MIN = 30;
const MAX_JSON_BODY_BYTES = 16_384;

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
};

function createRateLimiter(limitPerMinute, now) {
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
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(body));
}

function readJsonBody(req, limit = MAX_JSON_BODY_BYTES) {
  return new Promise((resolvePromise) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return resolvePromise(null);
      if (chunks.length === 0) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolvePromise(null);
      }
    });
    req.on('error', () => resolvePromise(null));
  });
}

function extractOneIdToken(req) {
  const xHeader = Array.isArray(req.headers['x-oneid-access'])
    ? req.headers['x-oneid-access'][0]
    : req.headers['x-oneid-access'];
  if (typeof xHeader === 'string' && xHeader.trim()) {
    return xHeader.trim();
  }
  const authHeader = Array.isArray(req.headers.authorization)
    ? req.headers.authorization[0]
    : req.headers.authorization;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(String(authHeader ?? ''));
  return m ? m[1] : '';
}

function escapeXml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isValidTestFlightUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'itms-beta:') return false;
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isSafeReleaseFilename(platform, filename) {
  if (!ALL_PLATFORMS.has(platform) || typeof filename !== 'string') return false;
  if (filename.startsWith('.') || filename.includes('..')) return false;
  if (!SAFE_FILENAME_RE.test(filename)) return false;
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  const ext = filename.slice(dotIdx).toLowerCase();
  return Boolean(PLATFORM_EXTS[platform]?.has(ext));
}

function contentTypeForRelease(platform, filename) {
  const lower = String(filename ?? '').toLowerCase();
  if (platform === 'android' || lower.endsWith('.apk')) return 'application/vnd.android.package-archive';
  if (lower.endsWith('.dmg')) return 'application/x-apple-diskimage';
  if (lower.endsWith('.msi')) return 'application/x-msi';
  if (lower.endsWith('.exe')) return 'application/vnd.microsoft.portable-executable';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function resolveReleaseFile(releasesDir, platform, filename) {
  if (!releasesDir || !isSafeReleaseFilename(platform, filename)) return null;
  const platformDir = resolve(releasesDir, platform);
  const candidate = resolve(platformDir, filename);
  if (!candidate.startsWith(platformDir + sep)) return null;
  try {
    const st = lstatSync(candidate);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const realPlatformDir = realpathSync(platformDir);
    const realCandidate = realpathSync(candidate);
    if (!realCandidate.startsWith(realPlatformDir + sep)) return null;
    return { path: realCandidate, size: st.size };
  } catch {
    return null;
  }
}

function loadVersionManifest(releasesDir, logger) {
  if (!releasesDir) return null;
  const manifestPath = join(releasesDir, 'version.json');
  try {
    const raw = readFileSync(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      logger?.warn?.(`[app-update] failed to read version.json: ${err?.message || err}`);
    }
    return null;
  }
}

function parseSingleByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  if (!trimmed) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
  if (!match) return { invalid: true };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { invalid: true };
  if (totalSize <= 0) return { invalid: true };

  let start;
  let end;
  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return { invalid: true };
  }
  return { invalid: false, start, end };
}

function renderManifestPlist({ ipaUrl, bundleId, bundleVersion, title }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${escapeXml(ipaUrl)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${escapeXml(bundleId)}</string>
        <key>bundle-version</key>
        <string>${escapeXml(bundleVersion)}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${escapeXml(title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>
`;
}

function renderInstallHtml({ title, version, build, itmsUrl }) {
  const safeTitle = escapeHtml(title);
  const safeVersion = escapeHtml(version);
  const safeBuild = escapeHtml(String(build));
  const safeItms = escapeHtml(itmsUrl);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>安装 ${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; margin: 0; padding: 32px 20px; background: #f5f6f8; color: #111827; text-align: center; }
    .card { max-width: 400px; margin: 40px auto; background: #ffffff; border-radius: 18px; padding: 28px 22px; box-shadow: 0 8px 28px rgba(0,0,0,0.06); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .meta { font-size: 13px; color: #6b7280; margin: 0 0 18px; }
    p { font-size: 14px; color: #4b5563; line-height: 1.6; margin: 0 0 16px; }
    a.btn { display: block; padding: 13px 18px; border-radius: 12px; background: #1f4d3f; color: #ffffff; text-decoration: none; font-weight: 600; font-size: 15px; }
    .hint { font-size: 12px; color: #6b7280; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <div class="meta">版本 v${safeVersion} (Build ${safeBuild})</div>
    <p>请在 Safari 浏览器中点击下方按钮开始安装，系统弹出提示后选择「安装」即可在桌面后台覆盖升级。</p>
    <a class="btn" href="${safeItms}">立即安装</a>
    <div class="hint">安全提示：当前安装票据仅在短时间内有效，过期请返回 App 重新点击更新。</div>
  </div>
</body>
</html>
`;
}

export function createAppUpdateHandler({
  releasesDir = '',
  ticketSecret = null,
  publicBaseUrl = '',
  oneidBff = null,
  ticketTtlMs = DEFAULT_TICKET_TTL_MS,
  desktopTicketTtlMs = DEFAULT_DESKTOP_TICKET_TTL_MS,
  rateLimitPerMin = DEFAULT_RATE_LIMIT_PER_MIN,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const normalizedReleasesDir = typeof releasesDir === 'string' && releasesDir.trim() ? resolve(releasesDir.trim()) : '';
  const normalizedPublicBaseUrl = typeof publicBaseUrl === 'string' ? publicBaseUrl.trim().replace(/\/+$/, '') : '';
  const secretBuf = Buffer.isBuffer(ticketSecret) && ticketSecret.length > 0
    ? ticketSecret
    : typeof ticketSecret === 'string' && ticketSecret.length > 0
      ? Buffer.from(ticketSecret, 'utf8')
      : randomBytes(32);
  const allowTicketRate = createRateLimiter(rateLimitPerMin, now);

  function resolvePublicBaseUrl(req) {
    if (normalizedPublicBaseUrl) return normalizedPublicBaseUrl;
    const rawProto = Array.isArray(req.headers['x-forwarded-proto'])
      ? req.headers['x-forwarded-proto'][0]
      : req.headers['x-forwarded-proto'];
    const firstProto = String(rawProto ?? '').split(',')[0].trim().toLowerCase();
    const proto = firstProto === 'https' || firstProto === 'http'
      ? firstProto
      : (req.socket?.encrypted ? 'https' : 'http');
    const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const host = String(rawHost ?? '127.0.0.1').trim().replace(/\/+$/, '');
    return `${proto}://${host}`;
  }

  function signTicket({ platform, build, filename, sub, ttlMs }) {
    const effectiveTtlMs =
      typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0
        ? ttlMs
        : DESKTOP_PLATFORMS.has(platform)
          ? desktopTicketTtlMs
          : ticketTtlMs;
    const expiresAt = now() + effectiveTtlMs;
    const payload = { p: platform, b: build, f: filename, s: sub, exp: expiresAt };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', secretBuf).update(payloadB64).digest('base64url');
    return { ticket: `${payloadB64}.${sigB64}`, expiresAt, ttlMs: effectiveTtlMs };
  }

  function verifyTicket(rawTicket) {
    if (typeof rawTicket !== 'string' || !rawTicket) {
      return { ok: false, status: 403, code: 'INVALID_TICKET', reason: 'malformed_ticket' };
    }
    const parts = rawTicket.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1] || !B64URL_RE.test(parts[0]) || !B64URL_RE.test(parts[1])) {
      return { ok: false, status: 403, code: 'INVALID_TICKET', reason: 'malformed_ticket' };
    }
    const [payloadB64, sigB64] = parts;
    const expectedSig = createHmac('sha256', secretBuf).update(payloadB64).digest();
    const providedSig = Buffer.from(sigB64, 'base64url');
    if (
      providedSig.length !== expectedSig.length ||
      !timingSafeEqual(providedSig, expectedSig) ||
      providedSig.toString('base64url') !== sigB64
    ) {
      return { ok: false, status: 403, code: 'INVALID_TICKET', reason: 'invalid_signature' };
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, status: 403, code: 'INVALID_TICKET', reason: 'invalid_payload' };
    }
    if (
      !payload ||
      typeof payload !== 'object' ||
      !ALL_PLATFORMS.has(payload.p) ||
      !Number.isInteger(payload.b) ||
      payload.b <= 0 ||
      !isSafeReleaseFilename(payload.p, payload.f) ||
      typeof payload.exp !== 'number' ||
      !Number.isFinite(payload.exp)
    ) {
      return { ok: false, status: 403, code: 'INVALID_TICKET', reason: 'invalid_payload' };
    }
    if (now() > payload.exp) {
      return { ok: false, status: 410, code: 'TICKET_EXPIRED', reason: 'ticket_expired' };
    }
    return { ok: true, payload };
  }

  function authenticateOneId(req, res) {
    if (!oneidBff) return { ok: true, sub: 'anonymous' };
    const token = extractOneIdToken(req);
    const verification = oneidBff.verifySessionAccessToken(token);
    if (!verification.ok) {
      sendJson(res, 401, {
        ok: false,
        code: 'ONEID_SESSION_REQUIRED',
        reason: verification.reason,
      });
      return { ok: false };
    }
    return { ok: true, sub: verification.sub };
  }

  function readManifestMeta() {
    const manifest = loadVersionManifest(normalizedReleasesDir, logger);
    return {
      updatedAt: typeof manifest?.updatedAt === 'string' ? manifest.updatedAt.trim() : '',
    };
  }

  function readPlatformRelease(platform) {
    if (!ALL_PLATFORMS.has(platform)) return null;
    const manifest = loadVersionManifest(normalizedReleasesDir, logger);
    if (!manifest) return null;
    const entry = manifest[platform];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const version = typeof entry.version === 'string' ? entry.version.trim() : '';
    if (!version) return null;

    const rawBuild = Number(entry.build);
    const isDesktop = DESKTOP_PLATFORMS.has(platform);
    const build = Number.isInteger(rawBuild) && rawBuild > 0
      ? rawBuild
      : (isDesktop ? 1 : NaN);
    if (!Number.isInteger(build) || build <= 0) return null;

    const minSupportedBuildRaw = Number(entry.minSupportedBuild ?? 0);
    const minSupportedBuild = Number.isInteger(minSupportedBuildRaw) && minSupportedBuildRaw >= 0 ? minSupportedBuildRaw : 0;
    const changelog = typeof entry.changelog === 'string' ? entry.changelog : '';
    const publishedAt = typeof entry.publishedAt === 'string' && entry.publishedAt.trim()
      ? entry.publishedAt.trim()
      : (typeof manifest.updatedAt === 'string' ? manifest.updatedAt.trim() : '');
    const filename = typeof entry.filename === 'string' ? entry.filename.trim() : '';
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.trim() : '';
    const arch = typeof entry.arch === 'string' && entry.arch.trim()
      ? entry.arch.trim()
      : (DEFAULT_ARCH_BY_PLATFORM[platform] || '');
    const iosInstallMode = platform === 'ios'
      ? (entry.installMode === 'testflight' ? 'testflight' : 'ota')
      : null;
    const bundleId = typeof entry.bundleId === 'string' ? entry.bundleId.trim() : '';
    const defaultTitle = isDesktop ? '知遇 AI 招聘桌面版' : 'DSH Bots';
    const title = typeof entry.title === 'string' && entry.title.trim() ? entry.title.trim() : defaultTitle;
    const testflightUrl = typeof entry.testflightUrl === 'string' ? entry.testflightUrl.trim() : '';

    const filenameUnsafe = Boolean(filename) && !isSafeReleaseFilename(platform, filename);
    if (filenameUnsafe) {
      logger?.warn?.(`[app-update] rejected unsafe filename in version.json for ${platform}`);
    }

    const fileInfo = filenameUnsafe ? null : resolveReleaseFile(normalizedReleasesDir, platform, filename);
    const declaredSize = Number(entry.sizeBytes);
    const sizeBytes = Number.isInteger(declaredSize) && declaredSize >= 0
      ? declaredSize
      : (fileInfo?.size ?? 0);

    let hasDownload = false;
    if (platform === 'ios') {
      hasDownload = iosInstallMode === 'testflight'
        ? isValidTestFlightUrl(testflightUrl)
        : Boolean(fileInfo && bundleId);
    } else {
      hasDownload = Boolean(fileInfo);
    }

    return {
      platform,
      version,
      build,
      arch,
      minSupportedBuild,
      changelog,
      publishedAt,
      filename,
      filenameUnsafe,
      sha256,
      sizeBytes,
      iosInstallMode,
      bundleId,
      title,
      testflightUrl,
      fileInfo,
      hasDownload,
    };
  }

  function issueTicketForPlatform(req, platform, sub, { includePortalMeta = false } = {}) {
    const release = readPlatformRelease(platform);
    if (!release) {
      return { ok: false, status: 404, body: { ok: false, code: 'RELEASE_NOT_FOUND', reason: 'release_not_found' } };
    }

    if (platform === 'ios' && release.iosInstallMode === 'testflight') {
      if (!isValidTestFlightUrl(release.testflightUrl)) {
        return { ok: false, status: 404, body: { ok: false, code: 'RELEASE_UNAVAILABLE', reason: 'invalid_testflight_url' } };
      }
      const body = {
        ok: true,
        mode: 'testflight',
        externalUrl: release.testflightUrl,
        build: release.build,
        version: release.version,
      };
      if (includePortalMeta) {
        body.platform = platform;
      }
      return { ok: true, status: 200, body };
    }

    if (release.filenameUnsafe || !isSafeReleaseFilename(platform, release.filename)) {
      return { ok: false, status: 400, body: { ok: false, code: 'INVALID_FILENAME', reason: 'unsafe_release_filename' } };
    }
    if (!release.fileInfo) {
      return { ok: false, status: 404, body: { ok: false, code: 'RELEASE_FILE_MISSING', reason: 'release_file_missing' } };
    }
    if (platform === 'ios' && !release.bundleId) {
      return { ok: false, status: 404, body: { ok: false, code: 'RELEASE_UNAVAILABLE', reason: 'missing_bundle_id' } };
    }

    const { ticket, expiresAt, ttlMs } = signTicket({
      platform,
      build: release.build,
      filename: release.filename,
      sub,
    });
    const base = resolvePublicBaseUrl(req);
    const downloadUrl = `${base}/app/download/${ticket}/${encodeURIComponent(release.filename)}`;

    if (platform === 'ios') {
      const manifestUrl = `${base}/app/ota/${ticket}/manifest.plist`;
      const itmsUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;
      const fallbackPageUrl = `${base}/app/ota/${ticket}/install.html`;
      const body = {
        ok: true,
        mode: 'ota',
        manifestUrl,
        itmsUrl,
        fallbackPageUrl,
        build: release.build,
        version: release.version,
        expiresAt,
      };
      if (includePortalMeta) {
        body.platform = platform;
        body.filename = release.filename;
        body.sha256 = release.sha256;
        body.sizeBytes = release.sizeBytes;
        body.ttlSeconds = Math.round(ttlMs / 1000);
      }
      return { ok: true, status: 200, body };
    }

    const mode = platform === 'android' ? 'apk' : 'file';
    const body = {
      ok: true,
      mode,
      downloadUrl,
      filename: release.filename,
      sha256: release.sha256,
      sizeBytes: release.sizeBytes,
      build: release.build,
      version: release.version,
      expiresAt,
    };
    if (includePortalMeta) {
      body.platform = platform;
      body.arch = release.arch;
      body.ttlSeconds = Math.round(ttlMs / 1000);
    }
    return { ok: true, status: 200, body };
  }

  async function handle(req, res, pathname, url) {
    // Route 1: GET /app/version?platform=android|ios
    if (pathname === '/app/version' && req.method === 'GET') {
      const auth = authenticateOneId(req, res);
      if (!auth.ok) return true;

      const platform = String(url.searchParams.get('platform') ?? '').trim().toLowerCase();
      if (!MOBILE_PLATFORMS.has(platform)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PLATFORM', reason: 'invalid_platform' });
        return true;
      }

      const release = readPlatformRelease(platform);
      if (!release) {
        sendJson(res, 200, { ok: true, available: false, platform });
        return true;
      }

      sendJson(res, 200, {
        ok: true,
        available: true,
        platform,
        latestVersion: release.version,
        latestBuild: release.build,
        minSupportedBuild: release.minSupportedBuild,
        changelog: release.changelog,
        publishedAt: release.publishedAt,
        sizeBytes: release.sizeBytes,
        sha256: release.sha256,
        iosInstallMode: release.iosInstallMode,
        hasDownload: release.hasDownload,
      });
      return true;
    }

    // Route 2: POST /app/update-ticket
    if (pathname === '/app/update-ticket' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!allowTicketRate(`app-update:${ip}`)) {
        sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', reason: 'rate_limited' });
        return true;
      }

      const auth = authenticateOneId(req, res);
      if (!auth.ok) return true;

      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, code: 'INVALID_JSON', reason: 'invalid_json' });
        return true;
      }

      const platform = String(body.platform ?? '').trim().toLowerCase();
      if (!MOBILE_PLATFORMS.has(platform)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PLATFORM', reason: 'invalid_platform' });
        return true;
      }

      const issued = issueTicketForPlatform(req, platform, auth.sub, { includePortalMeta: false });
      sendJson(res, issued.status, issued.body);
      return true;
    }

    // Route 3: GET/HEAD /app/download/:ticket/:filename
    const downloadMatch = /^\/app\/download\/([^/]+)\/([^/]+)$/.exec(pathname);
    if (downloadMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const rawTicket = downloadMatch[1];
      let requestedFilename;
      try {
        requestedFilename = decodeURIComponent(downloadMatch[2]);
      } catch {
        sendJson(res, 403, { ok: false, code: 'INVALID_TICKET', reason: 'invalid_filename' });
        return true;
      }

      const verified = verifyTicket(rawTicket);
      if (!verified.ok) {
        sendJson(res, verified.status, { ok: false, code: verified.code, reason: verified.reason });
        return true;
      }
      const { payload } = verified;
      if (requestedFilename !== payload.f || !isSafeReleaseFilename(payload.p, requestedFilename)) {
        sendJson(res, 403, { ok: false, code: 'INVALID_TICKET', reason: 'filename_mismatch' });
        return true;
      }

      const fileInfo = resolveReleaseFile(normalizedReleasesDir, payload.p, payload.f);
      if (!fileInfo) {
        sendJson(res, 404, { ok: false, code: 'RELEASE_FILE_MISSING', reason: 'release_file_missing' });
        return true;
      }

      const contentType = contentTypeForRelease(payload.p, payload.f);
      const baseHeaders = {
        ...SECURITY_HEADERS,
        'content-type': contentType,
        'accept-ranges': 'bytes',
        'content-disposition': `attachment; filename="${payload.f}"`,
      };

      const rangeHeader = Array.isArray(req.headers.range) ? req.headers.range[0] : req.headers.range;
      if (rangeHeader) {
        const parsedRange = parseSingleByteRange(rangeHeader, fileInfo.size);
        if (!parsedRange || parsedRange.invalid) {
          res.writeHead(416, {
            ...SECURITY_HEADERS,
            'content-range': `bytes */${fileInfo.size}`,
          });
          res.end();
          return true;
        }
        const { start, end } = parsedRange;
        res.writeHead(206, {
          ...baseHeaders,
          'content-range': `bytes ${start}-${end}/${fileInfo.size}`,
          'content-length': String(end - start + 1),
        });
        if (req.method === 'HEAD') {
          res.end();
          return true;
        }
        const stream = createReadStream(fileInfo.path, { start, end });
        stream.on('error', (err) => {
          logger?.warn?.(`[app-update] download range stream error: ${err?.message || err}`);
          if (!res.writableEnded) res.destroy();
        });
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return true;
      }

      res.writeHead(200, {
        ...baseHeaders,
        'content-length': String(fileInfo.size),
      });
      if (req.method === 'HEAD') {
        res.end();
        return true;
      }
      const stream = createReadStream(fileInfo.path);
      stream.on('error', (err) => {
        logger?.warn?.(`[app-update] download stream error: ${err?.message || err}`);
        if (!res.writableEnded) res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return true;
    }

    // Route 4: GET/HEAD /app/ota/:ticket/manifest.plist & /app/ota/:ticket/install.html
    const otaMatch = /^\/app\/ota\/([^/]+)\/(manifest\.plist|install\.html)$/.exec(pathname);
    if (otaMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const rawTicket = otaMatch[1];
      const artifact = otaMatch[2];
      const verified = verifyTicket(rawTicket);
      if (!verified.ok) {
        sendJson(res, verified.status, { ok: false, code: verified.code, reason: verified.reason });
        return true;
      }
      const { payload } = verified;
      if (payload.p !== 'ios') {
        sendJson(res, 403, { ok: false, code: 'INVALID_TICKET', reason: 'platform_mismatch' });
        return true;
      }

      const fileInfo = resolveReleaseFile(normalizedReleasesDir, 'ios', payload.f);
      if (!fileInfo) {
        sendJson(res, 404, { ok: false, code: 'RELEASE_FILE_MISSING', reason: 'release_file_missing' });
        return true;
      }

      const iosRelease = readPlatformRelease('ios');
      const bundleId = iosRelease?.bundleId || '';
      if (!bundleId) {
        sendJson(res, 404, { ok: false, code: 'RELEASE_UNAVAILABLE', reason: 'missing_bundle_id' });
        return true;
      }
      const version = iosRelease?.version || String(payload.b);
      const title = iosRelease?.title || 'DSH Bots';
      const base = resolvePublicBaseUrl(req);
      const ipaUrl = `${base}/app/download/${rawTicket}/${encodeURIComponent(payload.f)}`;
      const manifestUrl = `${base}/app/ota/${rawTicket}/manifest.plist`;
      const itmsUrl = `itms-services://?action=download-manifest&url=${encodeURIComponent(manifestUrl)}`;

      if (artifact === 'manifest.plist') {
        const xml = renderManifestPlist({
          ipaUrl,
          bundleId,
          bundleVersion: version,
          title,
        });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-type': 'application/xml; charset=utf-8',
        });
        res.end(req.method === 'HEAD' ? undefined : xml);
        return true;
      }

      const html = renderInstallHtml({
        title,
        version,
        build: payload.b,
        itmsUrl,
      });
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/html; charset=utf-8',
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return true;
    }

    return false;
  }

  return {
    handle,
    signTicket,
    verifyTicket,
    readPlatformRelease,
    readManifestMeta,
    issueTicketForPlatform,
    allowTicketRate,
    ticketTtlMs,
    desktopTicketTtlMs,
  };
}

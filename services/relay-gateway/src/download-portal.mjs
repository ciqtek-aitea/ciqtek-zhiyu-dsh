import { randomBytes } from 'node:crypto';
import { clientIp } from './protocol.mjs';

const PORTAL_PLATFORMS = ['macos', 'windows', 'android', 'ios'];
const DESKTOP_PLATFORMS = new Set(['macos', 'windows']);
const ALL_PLATFORMS = new Set(PORTAL_PLATFORMS);
const DEFAULT_SESSION_RATE_LIMIT_PER_MIN = 30;
const MAX_JSON_BODY_BYTES = 16_384;

const DEFAULT_META = {
  macos: { arch: 'arm64', title: '知遇 AI 招聘桌面版' },
  windows: { arch: 'x64', title: '知遇 AI 招聘桌面版' },
  android: { arch: 'arm64-v8a', title: 'DSH Bots Android' },
  ios: { arch: 'arm64', title: 'DSH Bots' },
};

const BASE_SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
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

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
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

function extractBearerToken(req) {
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

export function buildDownloadCsp(nonce) {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
}

export function renderDownloadPortalHtml(nonce) {
  const safeNonce = escapeHtml(nonce);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <meta name="referrer" content="no-referrer" />
  <meta name="theme-color" content="#18473a" />
  <title>国仪智聘 · 全端客户端下载中心</title>
  <style nonce="${safeNonce}">
    :root {
      --bg: #f3f6f8;
      --surface: #ffffff;
      --surface-muted: #f8fafb;
      --text: #111827;
      --text-secondary: #4b5563;
      --text-muted: #6b7280;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --brand: #18473a;
      --brand-hover: #12372d;
      --brand-soft: #eaf4f0;
      --brand-border: #8ec5b3;
      --tip-bg: #fff9ec;
      --tip-border: #f3dfb3;
      --tip-text: #7c4a03;
      --err-bg: #fef2f2;
      --err-border: #fecaca;
      --err-text: #991b1b;
      --ok-bg: #ecfdf5;
      --ok-border: #a7f3d0;
      --ok-text: #065f46;
      --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
      --shadow-md: 0 10px 30px rgba(15, 23, 42, 0.07);
      --radius-lg: 18px;
      --radius-md: 12px;
      --radius-sm: 8px;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
      min-height: 100%;
    }

    body {
      background-image: radial-gradient(circle at 12% 0%, rgba(24, 71, 58, 0.07), transparent 36%),
                        radial-gradient(circle at 88% 8%, rgba(24, 71, 58, 0.05), transparent 32%);
      min-height: 100vh;
    }

    .is-hidden {
      display: none !important;
    }

    .copy-helper {
      position: fixed;
      left: -9999px;
      top: 0;
      opacity: 0;
      pointer-events: none;
    }

    .page-shell {
      width: 100%;
      max-width: 1120px;
      margin: 0 auto;
      padding: 24px 24px 56px;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 22px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-sm);
      margin-bottom: 28px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
      min-width: 0;
    }

    .brand-mark {
      width: 42px;
      height: 42px;
      border-radius: 12px;
      background: linear-gradient(135deg, #1d5848 0%, #12372d 100%);
      color: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      box-shadow: 0 4px 12px rgba(24, 71, 58, 0.22);
    }

    .brand-text {
      min-width: 0;
    }

    .brand-title {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--text);
      line-height: 1.3;
    }

    .brand-subtitle {
      margin: 2px 0 0;
      font-size: 12.5px;
      color: var(--text-muted);
      line-height: 1.4;
    }

    .user-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }

    .user-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 12px;
      border-radius: 999px;
      background: var(--brand-soft);
      border: 1px solid #cfe4dc;
      color: var(--brand);
      font-size: 13px;
      font-weight: 600;
      max-width: 280px;
    }

    .user-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #10b981;
      flex-shrink: 0;
    }

    .user-name-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .btn-ghost {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text-secondary);
      border-radius: 10px;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }

    .btn-ghost:hover:not(:disabled) {
      background: #f1f5f9;
      border-color: #94a3b8;
      color: var(--text);
    }

    .btn-ghost:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }

    /* Alert / notice banners */
    .banner {
      padding: 12px 16px;
      border-radius: var(--radius-md);
      font-size: 13.5px;
      line-height: 1.55;
      margin-bottom: 18px;
      border: 1px solid transparent;
      word-break: break-word;
    }

    .banner-error {
      background: var(--err-bg);
      border-color: var(--err-border);
      color: var(--err-text);
    }

    .banner-info {
      background: var(--ok-bg);
      border-color: var(--ok-border);
      color: var(--ok-text);
    }

    /* Login Gate */
    .gate-wrap {
      display: flex;
      justify-content: center;
      padding: 28px 0 36px;
    }

    .gate-card {
      width: 100%;
      max-width: 460px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 22px;
      box-shadow: var(--shadow-md);
      overflow: hidden;
    }

    .gate-accent {
      height: 5px;
      background: linear-gradient(90deg, #18473a 0%, #2d7a63 55%, #18473a 100%);
    }

    .gate-body {
      padding: 34px 30px 30px;
      text-align: center;
    }

    .gate-icon {
      width: 60px;
      height: 60px;
      margin: 0 auto 18px;
      border-radius: 16px;
      background: var(--brand-soft);
      color: var(--brand);
      display: flex;
      align-items: center;
      justify-content: center;
      border: 1px solid #d1e7de;
    }

    .gate-title {
      margin: 0 0 10px;
      font-size: 22px;
      font-weight: 700;
      color: var(--text);
      letter-spacing: -0.01em;
    }

    .gate-desc {
      margin: 0 0 24px;
      font-size: 14px;
      line-height: 1.65;
      color: var(--text-secondary);
    }

    .btn-primary {
      appearance: none;
      width: 100%;
      min-height: 48px;
      padding: 12px 20px;
      border: none;
      border-radius: 12px;
      background: var(--brand);
      color: #ffffff;
      font-size: 15px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 9px;
      transition: background-color 0.15s ease, transform 0.1s ease, box-shadow 0.15s ease;
      box-shadow: 0 4px 14px rgba(24, 71, 58, 0.22);
      text-decoration: none;
    }

    .btn-primary:hover:not(:disabled) {
      background: var(--brand-hover);
      box-shadow: 0 6px 18px rgba(24, 71, 58, 0.28);
    }

    .btn-primary:active:not(:disabled) {
      transform: translateY(1px);
    }

    .btn-primary:disabled {
      background: #9ca3af;
      box-shadow: none;
      cursor: not-allowed;
    }

    .gate-platforms {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px;
      margin-top: 22px;
      padding-top: 20px;
      border-top: 1px solid var(--border);
    }

    .gate-chip {
      font-size: 12px;
      color: var(--text-muted);
      background: var(--surface-muted);
      border: 1px solid var(--border);
      padding: 4px 10px;
      border-radius: 999px;
    }

    .gate-footnote {
      margin: 14px 0 0;
      font-size: 12px;
      color: var(--text-muted);
      line-height: 1.5;
    }

    /* Loading state */
    .loading-card {
      max-width: 440px;
      margin: 56px auto;
      padding: 36px 24px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      text-align: center;
      box-shadow: var(--shadow-sm);
    }

    .spinner {
      width: 34px;
      height: 34px;
      margin: 0 auto 14px;
      border: 3px solid #d9e8e2;
      border-top-color: var(--brand);
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }

    @keyframes spin {
      to { transform: rotate(360deg); }
    }

    .loading-text {
      margin: 0;
      font-size: 14.5px;
      color: var(--text-secondary);
      font-weight: 500;
    }

    /* Portal Header Summary */
    .portal-hero {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 20px;
    }

    .portal-heading {
      margin: 0;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
    }

    .portal-sub {
      margin: 6px 0 0;
      font-size: 14px;
      color: var(--text-secondary);
      line-height: 1.5;
    }

    .device-badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 7px 14px;
      border-radius: 999px;
      background: var(--surface);
      border: 1px solid var(--brand-border);
      color: var(--brand);
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      flex-shrink: 0;
      box-shadow: var(--shadow-sm);
    }

    /* 4-Platform Grid */
    .cards-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 20px;
      margin-bottom: 26px;
    }

    .platform-card {
      position: relative;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 22px 22px 20px;
      box-shadow: var(--shadow-sm);
      transition: border-color 0.18s ease, box-shadow 0.18s ease;
      min-width: 0;
    }

    .platform-card.is-current {
      border: 2px solid var(--brand);
      box-shadow: 0 12px 28px rgba(24, 71, 58, 0.11);
      background: linear-gradient(180deg, #f6fbf9 0%, #ffffff 110px);
    }

    .platform-card.is-coming-soon {
      background: #fafbfc;
      border-style: dashed;
      border-color: var(--border-strong);
    }

    .card-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }

    .card-identity {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }

    .platform-icon {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      color: var(--brand);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .platform-card.is-current .platform-icon {
      background: var(--brand);
      border-color: var(--brand);
      color: #ffffff;
    }

    .platform-card.is-coming-soon .platform-icon {
      color: var(--text-muted);
    }

    .card-title-wrap {
      min-width: 0;
    }

    .card-title {
      margin: 0;
      font-size: 17px;
      font-weight: 700;
      color: var(--text);
      line-height: 1.3;
    }

    .card-arch {
      margin: 3px 0 0;
      font-size: 12.5px;
      color: var(--text-muted);
    }

    .card-badges {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 6px;
      flex-shrink: 0;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.3;
      white-space: nowrap;
    }

    .badge-current {
      background: var(--brand);
      color: #ffffff;
    }

    .badge-available {
      background: var(--brand-soft);
      color: var(--brand);
      border: 1px solid #cde4db;
    }

    .badge-soon {
      background: #f1f5f9;
      color: #475569;
      border: 1px solid #cbd5e1;
    }

    .meta-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-muted);
      border: 1px solid var(--border);
      margin-bottom: 14px;
      font-size: 12.5px;
      color: var(--text-secondary);
    }

    .meta-item {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .meta-label {
      color: var(--text-muted);
    }

    .meta-value {
      font-weight: 600;
      color: var(--text);
      font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace;
      font-size: 12px;
    }

    .changelog-box {
      margin: 0 0 14px;
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-muted);
      border-left: 3px solid var(--brand-border);
      font-size: 13px;
      line-height: 1.55;
      color: var(--text-secondary);
      white-space: pre-line;
      word-break: break-word;
    }

    .sha-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      background: #f8fafc;
      border: 1px solid var(--border);
      margin-bottom: 14px;
      min-width: 0;
    }

    .sha-text-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      flex: 1;
    }

    .sha-tag {
      font-size: 11px;
      font-weight: 700;
      color: var(--text-muted);
      flex-shrink: 0;
    }

    .sha-code {
      font-family: "SF Mono", ui-monospace, Menlo, Consolas, monospace;
      font-size: 11.5px;
      color: var(--text-secondary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    .btn-copy {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text-secondary);
      border-radius: 7px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
      transition: all 0.15s ease;
    }

    .btn-copy:hover {
      border-color: var(--brand);
      color: var(--brand);
      background: var(--brand-soft);
    }

    .btn-copy.is-copied {
      background: var(--ok-bg);
      border-color: var(--ok-border);
      color: var(--ok-text);
    }

    .soon-box {
      padding: 18px 16px;
      border-radius: var(--radius-md);
      background: #f1f5f9;
      border: 1px solid var(--border);
      margin-bottom: 16px;
      text-align: left;
    }

    .soon-headline {
      margin: 0 0 6px;
      font-size: 15px;
      font-weight: 700;
      color: #334155;
    }

    .soon-desc {
      margin: 0;
      font-size: 13px;
      line-height: 1.6;
      color: var(--text-muted);
    }

    .card-actions {
      margin-top: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .ticket-feedback {
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--ok-bg);
      border: 1px solid var(--ok-border);
      color: var(--ok-text);
      font-size: 12.5px;
      line-height: 1.55;
      word-break: break-word;
    }

    .ticket-feedback.is-error {
      background: var(--err-bg);
      border-color: var(--err-border);
      color: var(--err-text);
    }

    .ticket-links {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }

    .ticket-link-btn {
      display: inline-flex;
      align-items: center;
      padding: 5px 10px;
      border-radius: 7px;
      background: #ffffff;
      border: 1px solid #9bd3be;
      color: var(--brand);
      font-size: 12px;
      font-weight: 600;
      text-decoration: none;
      cursor: pointer;
    }

    .ticket-link-btn:hover {
      background: var(--brand-soft);
    }

    .tip-box {
      margin-top: 12px;
      padding: 11px 13px;
      border-radius: var(--radius-sm);
      background: var(--tip-bg);
      border: 1px solid var(--tip-border);
      color: var(--tip-text);
      font-size: 12.5px;
      line-height: 1.55;
      word-break: break-word;
    }

    .tip-title {
      font-weight: 700;
      margin-right: 4px;
    }

    /* Manual / Guide Section */
    .guide-section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 20px 22px;
      box-shadow: var(--shadow-sm);
    }

    .guide-header {
      display: flex;
      align-items: center;
      gap: 9px;
      margin: 0 0 14px;
      font-size: 15.5px;
      font-weight: 700;
      color: var(--text);
    }

    .guide-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
    }

    .guide-item {
      padding: 13px 14px;
      border-radius: var(--radius-md);
      background: var(--surface-muted);
      border: 1px solid var(--border);
    }

    .guide-item-title {
      margin: 0 0 6px;
      font-size: 13.5px;
      font-weight: 700;
      color: var(--brand);
    }

    .guide-item-text {
      margin: 0;
      font-size: 12.5px;
      line-height: 1.6;
      color: var(--text-secondary);
    }

    .footer-meta {
      margin-top: 22px;
      text-align: center;
      font-size: 12px;
      color: var(--text-muted);
    }

    /* Responsive Mobile (390px and tablet <= 860px) */
    @media (max-width: 860px) {
      .cards-grid {
        grid-template-columns: 1fr;
        gap: 16px;
      }

      .platform-card.is-current {
        order: -1;
      }

      .guide-grid {
        grid-template-columns: 1fr;
      }

      .portal-hero {
        flex-direction: column;
        align-items: flex-start;
      }
    }

    @media (max-width: 560px) {
      .page-shell {
        padding: 14px 14px 40px;
      }

      .topbar {
        flex-direction: column;
        align-items: stretch;
        padding: 14px 16px;
        gap: 12px;
        margin-bottom: 18px;
      }

      .user-controls {
        justify-content: space-between;
        width: 100%;
        padding-top: 10px;
        border-top: 1px solid var(--border);
      }

      .user-pill {
        max-width: calc(100% - 96px);
      }

      .brand-title {
        font-size: 16px;
      }

      .portal-heading {
        font-size: 20px;
      }

      .gate-wrap {
        padding: 12px 0 24px;
      }

      .gate-body {
        padding: 26px 20px 24px;
      }

      .platform-card {
        padding: 18px 16px;
      }

      .card-head {
        flex-direction: column;
        align-items: flex-start;
        gap: 8px;
      }

      .card-badges {
        justify-content: flex-start;
      }
    }
  </style>
</head>
<body>
  <div class="page-shell">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2L3 7v10l9 5 9-5V7l-9-5z"></path>
            <path d="M12 22V12"></path>
            <path d="M21 7l-9 5-9-5"></path>
          </svg>
        </div>
        <div class="brand-text">
          <h1 class="brand-title">国仪智聘 · 全端客户端下载中心</h1>
          <p class="brand-subtitle">知遇 DSH Bots 内部专属分发门户 · OneID 身份认证保护</p>
        </div>
      </div>
      <div id="user-controls" class="user-controls is-hidden">
        <div class="user-pill" title="已通过国仪 OneID 在职员工认证">
          <span class="user-dot" aria-hidden="true"></span>
          <span id="user-name" class="user-name-text">已登录</span>
        </div>
        <button id="logout-btn" type="button" class="btn-ghost">退出登录</button>
      </div>
    </header>

    <div id="global-notice" class="banner banner-info is-hidden" role="status"></div>

    <!-- Loading View -->
    <section id="view-loading" class="loading-card is-hidden" aria-live="polite">
      <div class="spinner" aria-hidden="true"></div>
      <p id="loading-text" class="loading-text">正在验证国仪 OneID 身份...</p>
    </section>

    <!-- Unauthenticated Gate View -->
    <main id="view-gate" class="gate-wrap is-hidden">
      <section class="gate-card" aria-labelledby="gate-title">
        <div class="gate-accent"></div>
        <div class="gate-body">
          <div class="gate-icon" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
          </div>
          <h2 id="gate-title" class="gate-title">国仪 OneID 员工认证</h2>
          <p class="gate-desc">本下载页仅面向国仪量子在职员工开放。请使用国仪 OneID（钉钉扫码或快捷授权）登录，获取桌面端与移动端官方安装包。</p>
          <div id="gate-error" class="banner banner-error is-hidden" role="alert"></div>
          <button id="login-btn" type="button" class="btn-primary">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"></path>
              <polyline points="10 17 15 12 10 7"></polyline>
              <line x1="15" y1="12" x2="3" y2="12"></line>
            </svg>
            <span id="login-btn-label">使用国仪 OneID（钉钉）一键登录</span>
          </button>
          <div class="gate-platforms" aria-label="支持平台">
            <span class="gate-chip">macOS Apple Silicon</span>
            <span class="gate-chip">Windows</span>
            <span class="gate-chip">Android APK</span>
            <span class="gate-chip">iOS Safari OTA</span>
          </div>
          <p class="gate-footnote">一次性短码 + 短期签名票据保护 · 请勿对外传播内部安装包</p>
        </div>
      </section>
    </main>

    <!-- Authenticated Download Portal View -->
    <main id="view-portal" class="is-hidden">
      <div class="portal-hero">
        <div>
          <h2 class="portal-heading">选择您的设备安装包</h2>
          <p class="portal-sub">已根据您的访问设备自动高亮推荐卡片；点击下载将实时签发专属短期加密票据。</p>
        </div>
        <div id="detected-device-badge" class="device-badge is-hidden"></div>
      </div>

      <div id="portal-error" class="banner banner-error is-hidden" role="alert"></div>

      <section id="cards-grid" class="cards-grid" aria-label="四端安装包列表"></section>

      <section class="guide-section" aria-labelledby="guide-heading">
        <h3 id="guide-heading" class="guide-header">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path>
            <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path>
          </svg>
          使用手册与快速上手小提示
        </h3>
        <div class="guide-grid">
          <div class="guide-item">
            <h4 class="guide-item-title">1. 安装后首次登录</h4>
            <p class="guide-item-text">桌面端与移动端均统一使用国仪 OneID（钉钉）账号登录。手机端首次配对电脑工作台时，可直接在桌面端查看配对引导并完成连接。</p>
          </div>
          <div class="guide-item">
            <h4 class="guide-item-title">2. 签名链接时效与续传</h4>
            <p class="guide-item-text">桌面端安装包票据有效期为 20 分钟，移动端票据有效期为 5 分钟，均支持 HTTP Range 断点续传；超时后重新点击按钮即可刷新链接。</p>
          </div>
          <div class="guide-item">
            <h4 class="guide-item-title">3. 校验值核对与支持</h4>
            <p class="guide-item-text">可使用每张卡片内置的「复制 SHA-256」核对安装包完整性。如需登记 iOS 新机 UDID 或排查安装拦截，请联系国仪 AI / IT 支持团队。</p>
          </div>
        </div>
      </section>

      <footer class="footer-meta">
        国仪量子内部软件分发 · 严禁将短期下载链接或安装包转发至公司外部
      </footer>
    </main>
  </div>

  <script nonce="${safeNonce}">
    (function () {
      'use strict';

      var TOKEN_KEY = 'ciqtek_dsh_download_access_token';
      var BASE_PATH = window.location.pathname.replace(/\\/download\\/?$/, '');
      var accessToken = '';
      var currentUser = null;
      var detectedPlatform = detectVisitorPlatform();

      var elLoading = document.getElementById('view-loading');
      var elLoadingText = document.getElementById('loading-text');
      var elGate = document.getElementById('view-gate');
      var elGateError = document.getElementById('gate-error');
      var elPortal = document.getElementById('view-portal');
      var elPortalError = document.getElementById('portal-error');
      var elGlobalNotice = document.getElementById('global-notice');
      var elUserControls = document.getElementById('user-controls');
      var elUserName = document.getElementById('user-name');
      var elLogoutBtn = document.getElementById('logout-btn');
      var elLoginBtn = document.getElementById('login-btn');
      var elLoginBtnLabel = document.getElementById('login-btn-label');
      var elDeviceBadge = document.getElementById('detected-device-badge');
      var elCardsGrid = document.getElementById('cards-grid');

      var PLATFORM_META = {
        macos: {
          title: 'macOS 桌面版',
          subtitle: 'Apple Silicon (arm64) · DMG 安装包',
          deviceLabel: 'macOS 电脑',
          tipTitle: '首次打开提示：',
          tipText: '双击 DMG 将应用拖入「应用程序」文件夹。如遇 macOS 提示“无法验证开发者”，请在访达中右键点击应用选择「打开」，或在「系统设置 → 隐私与安全性」中点击「仍要打开」。',
          ctaLabel: '下载 macOS 安装包 (.dmg)',
        },
        windows: {
          title: 'Windows 桌面版',
          subtitle: 'Windows 10 / 11 (x64)',
          deviceLabel: 'Windows 电脑',
          tipTitle: '首次运行提示：',
          tipText: '双击安装包按向导完成安装。如遇 Windows Defender SmartScreen 提示，请点击「更多信息 → 仍要运行」继续安装。',
          ctaLabel: '下载 Windows 安装包',
        },
        android: {
          title: 'Android 手机版',
          subtitle: 'Android 9+ · 官方签名 APK',
          deviceLabel: 'Android 手机',
          tipTitle: '华为 / 鸿蒙纯净模式提示：',
          tipText: '下载完成后请允许浏览器「安装未知应用」。如华为或鸿蒙手机拦截安装，请在「设置 → 系统和更新 → 纯净模式」中关闭增强防护，或点击「了解风险并继续安装」。',
          ctaLabel: '下载 Android APK',
        },
        ios: {
          title: 'iOS 手机版',
          subtitle: 'iPhone · Safari 动态 OTA 一键安装',
          deviceLabel: 'iPhone / iPad',
          tipTitle: '新机 UDID / 老机升级提示：',
          tipText: '请使用 iPhone 自带 Safari 浏览器点击一键安装（微信/钉钉内置浏览器请先点右上角「在 Safari 中打开」）。新机首次安装需先联系管理员登记 UDID；已安装旧版的老机也可直接在 App 内「更多 → 版本与更新」在线升级。',
          ctaLabel: 'Safari OTA 一键安装',
        },
      };

      var AUTH_ERROR_MESSAGES = {
        user_disabled: '您的国仪员工账号当前处于停用状态，无权访问内部客户端下载中心。',
        invalid_or_expired_state: '本次 OneID 登录授权已过期，请重新点击下方按钮登录。',
        state_replayed: '登录状态已使用，请重新发起 OneID 登录。',
        access_denied: '您已取消国仪 OneID 授权登录，如需下载请重新点击登录。',
        code_replayed: '一次性登录短码已被使用，请重新发起 OneID 登录。',
        code_expired: '一次性登录短码已超过 60 秒有效期，请重新登录。',
        oneid_unavailable: '国仪 OneID 认证服务暂时不可达，请稍后重试。',
        oneid_not_configured: '当前网关尚未配置国仪 OneID 认证服务，请联系管理员。',
        auth_failed: '国仪 OneID 身份验证未通过，请重试或联系 IT 管理员。',
      };

      function detectVisitorPlatform() {
        var ua = navigator.userAgent || '';
        var uadPlatform = (navigator.userAgentData && navigator.userAgentData.platform) || '';
        var navPlatform = navigator.platform || '';
        if (/iPhone|iPad|iPod/i.test(ua) || (navPlatform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1)) {
          return 'ios';
        }
        if (/Android/i.test(ua)) {
          return 'android';
        }
        if (/Win/i.test(uadPlatform) || /Windows/i.test(ua)) {
          return 'windows';
        }
        if (/Mac/i.test(uadPlatform) || /Macintosh|Mac OS X/i.test(ua)) {
          return 'macos';
        }
        return null;
      }

      function saveToken(token) {
        accessToken = token || '';
        try {
          if (accessToken) {
            window.sessionStorage.setItem(TOKEN_KEY, accessToken);
          } else {
            window.sessionStorage.removeItem(TOKEN_KEY);
          }
        } catch (_) {}
      }

      function loadSavedToken() {
        try {
          return window.sessionStorage.getItem(TOKEN_KEY) || '';
        } catch (_) {
          return '';
        }
      }

      function setBanner(el, text) {
        if (!text) {
          el.textContent = '';
          el.classList.add('is-hidden');
        } else {
          el.textContent = text;
          el.classList.remove('is-hidden');
        }
      }

      function showView(viewName, loadingText) {
        elLoading.classList.toggle('is-hidden', viewName !== 'loading');
        elGate.classList.toggle('is-hidden', viewName !== 'gate');
        elPortal.classList.toggle('is-hidden', viewName !== 'portal');
        elUserControls.classList.toggle('is-hidden', viewName !== 'portal');
        if (loadingText) {
          elLoadingText.textContent = loadingText;
        }
      }

      function formatBytes(bytes) {
        var n = Number(bytes);
        if (!Number.isFinite(n) || n <= 0) return '-';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
        return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
      }

      function formatDate(iso) {
        if (!iso || typeof iso !== 'string') return '-';
        var d = new Date(iso);
        if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
        var y = d.getFullYear();
        var m = String(d.getMonth() + 1).padStart(2, '0');
        var day = String(d.getDate()).padStart(2, '0');
        return y + '-' + m + '-' + day;
      }

      function isSafeHttpUrl(url) {
        return typeof url === 'string' && /^https?:\\/\\//i.test(url.trim());
      }

      function isSafeItmsUrl(url) {
        return typeof url === 'string' && /^itms-services:\\/\\/\\?action=download-manifest&url=/i.test(url.trim());
      }

      function isSafeTestFlightUrl(url) {
        return typeof url === 'string' && /^(https?:\\/\\/|itms-beta:\\/\\/)/i.test(url.trim());
      }

      function createSvgIcon(platform) {
        var ns = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('width', '22');
        svg.setAttribute('height', '22');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');

        function addEl(tag, attrs) {
          var node = document.createElementNS(ns, tag);
          for (var k in attrs) {
            if (Object.prototype.hasOwnProperty.call(attrs, k)) {
              node.setAttribute(k, attrs[k]);
            }
          }
          svg.appendChild(node);
        }

        if (platform === 'macos') {
          addEl('rect', { x: '2', y: '3', width: '20', height: '14', rx: '2', ry: '2' });
          addEl('line', { x1: '8', y1: '21', x2: '16', y2: '21' });
          addEl('line', { x1: '12', y1: '17', x2: '12', y2: '21' });
        } else if (platform === 'windows') {
          addEl('rect', { x: '3', y: '3', width: '8', height: '8', rx: '1' });
          addEl('rect', { x: '13', y: '3', width: '8', height: '8', rx: '1' });
          addEl('rect', { x: '3', y: '13', width: '8', height: '8', rx: '1' });
          addEl('rect', { x: '13', y: '13', width: '8', height: '8', rx: '1' });
        } else if (platform === 'android') {
          addEl('rect', { x: '5', y: '2', width: '14', height: '20', rx: '2', ry: '2' });
          addEl('line', { x1: '12', y1: '18', x2: '12.01', y2: '18' });
        } else {
          addEl('rect', { x: '6', y: '2', width: '12', height: '20', rx: '3', ry: '3' });
          addEl('line', { x1: '10', y1: '5', x2: '14', y2: '5' });
          addEl('line', { x1: '12', y1: '18', x2: '12.01', y2: '18' });
        }
        return svg;
      }

      async function copyText(text, buttonEl, defaultLabel) {
        var copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          try {
            await navigator.clipboard.writeText(text);
            copied = true;
          } catch (_) {}
        }
        if (!copied) {
          try {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.className = 'copy-helper';
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand('copy');
            document.body.removeChild(ta);
          } catch (_) {}
        }
        if (copied) {
          buttonEl.textContent = '已复制';
          buttonEl.classList.add('is-copied');
          window.setTimeout(function () {
            buttonEl.textContent = defaultLabel;
            buttonEl.classList.remove('is-copied');
          }, 2000);
        }
      }

      function triggerBrowserDownload(url, filename) {
        var a = document.createElement('a');
        a.href = url;
        if (filename) a.setAttribute('download', filename);
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }

      function renderMetaItem(label, value) {
        var span = document.createElement('span');
        span.className = 'meta-item';
        var l = document.createElement('span');
        l.className = 'meta-label';
        l.textContent = label;
        var v = document.createElement('span');
        v.className = 'meta-value';
        v.textContent = value;
        span.appendChild(l);
        span.appendChild(v);
        return span;
      }

      function renderPlatformCard(platform, item) {
        var meta = PLATFORM_META[platform];
        var isCurrent = detectedPlatform === platform;
        var isAvailable = Boolean(item && item.status === 'available' && item.available);

        var card = document.createElement('article');
        card.className = 'platform-card'
          + (isCurrent ? ' is-current' : '')
          + (!isAvailable ? ' is-coming-soon' : '');
        card.setAttribute('data-platform', platform);

        // Card header
        var head = document.createElement('div');
        head.className = 'card-head';

        var ident = document.createElement('div');
        ident.className = 'card-identity';
        var iconBox = document.createElement('div');
        iconBox.className = 'platform-icon';
        iconBox.appendChild(createSvgIcon(platform));

        var titleWrap = document.createElement('div');
        titleWrap.className = 'card-title-wrap';
        var titleEl = document.createElement('h3');
        titleEl.className = 'card-title';
        titleEl.textContent = meta.title;
        var archEl = document.createElement('p');
        archEl.className = 'card-arch';
        if (platform === 'macos' && item && item.arch) {
          archEl.textContent = 'Apple Silicon (' + item.arch + ') · DMG 安装包';
        } else if (platform === 'ios' && item && item.installMode === 'testflight') {
          archEl.textContent = 'iPhone · TestFlight 官方测试版';
        } else {
          archEl.textContent = meta.subtitle;
        }
        titleWrap.appendChild(titleEl);
        titleWrap.appendChild(archEl);
        ident.appendChild(iconBox);
        ident.appendChild(titleWrap);

        var badges = document.createElement('div');
        badges.className = 'card-badges';
        if (isCurrent) {
          var curBadge = document.createElement('span');
          curBadge.className = 'badge badge-current';
          curBadge.textContent = '当前设备推荐';
          badges.appendChild(curBadge);
        }
        var statusBadge = document.createElement('span');
        statusBadge.className = isAvailable ? 'badge badge-available' : 'badge badge-soon';
        statusBadge.textContent = isAvailable ? '可下载' : '筹备中';
        badges.appendChild(statusBadge);

        head.appendChild(ident);
        head.appendChild(badges);
        card.appendChild(head);

        if (!isAvailable) {
          var soonBox = document.createElement('div');
          soonBox.className = 'soon-box';
          var soonTitle = document.createElement('p');
          soonTitle.className = 'soon-headline';
          soonTitle.textContent = platform === 'windows'
            ? '筹备中 · 当前仅支持 macOS'
            : '筹备中 · 暂未发布';
          var soonDesc = document.createElement('p');
          soonDesc.className = 'soon-desc';
          soonDesc.textContent = platform === 'windows'
            ? 'Windows 客户端正在适配与测试中；一旦发版并写入版本清单，本卡片将自动解锁下载。'
            : '当前平台安装包正在准备中，发布后将在此自动开放下载。';
          soonBox.appendChild(soonTitle);
          soonBox.appendChild(soonDesc);
          card.appendChild(soonBox);

          var soonActions = document.createElement('div');
          soonActions.className = 'card-actions';
          var soonBtn = document.createElement('button');
          soonBtn.type = 'button';
          soonBtn.className = 'btn-primary';
          soonBtn.disabled = true;
          soonBtn.textContent = '筹备中（敬请期待）';
          soonActions.appendChild(soonBtn);
          card.appendChild(soonActions);
          return card;
        }

        // Version & metadata grid
        var metaGrid = document.createElement('div');
        metaGrid.className = 'meta-grid';
        var verLabel = 'v' + String(item.version || '');
        if ((platform === 'android' || platform === 'ios') && item.build) {
          verLabel += ' (Build ' + String(item.build) + ')';
        }
        metaGrid.appendChild(renderMetaItem('版本', verLabel));
        if (item.sizeBytes > 0) {
          metaGrid.appendChild(renderMetaItem('大小', formatBytes(item.sizeBytes)));
        }
        if (item.publishedAt) {
          metaGrid.appendChild(renderMetaItem('更新', formatDate(item.publishedAt)));
        }
        if (item.ticketTtlSeconds) {
          metaGrid.appendChild(renderMetaItem('票据', Math.round(item.ticketTtlSeconds / 60) + ' 分钟'));
        }
        card.appendChild(metaGrid);

        // Changelog
        if (item.changelog && item.changelog.trim()) {
          var changelogEl = document.createElement('div');
          changelogEl.className = 'changelog-box';
          changelogEl.textContent = item.changelog.trim();
          card.appendChild(changelogEl);
        }

        // SHA-256 checksum bar
        if (item.sha256 && item.sha256.trim()) {
          var shaRow = document.createElement('div');
          shaRow.className = 'sha-row';
          var shaWrap = document.createElement('div');
          shaWrap.className = 'sha-text-wrap';
          var shaTag = document.createElement('span');
          shaTag.className = 'sha-tag';
          shaTag.textContent = 'SHA-256';
          var shaCode = document.createElement('code');
          shaCode.className = 'sha-code';
          shaCode.textContent = item.sha256.trim();
          shaCode.title = item.sha256.trim();
          shaWrap.appendChild(shaTag);
          shaWrap.appendChild(shaCode);

          var copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'btn-copy';
          copyBtn.textContent = '复制 SHA-256';
          copyBtn.addEventListener('click', function () {
            copyText(item.sha256.trim(), copyBtn, '复制 SHA-256');
          });

          shaRow.appendChild(shaWrap);
          shaRow.appendChild(copyBtn);
          card.appendChild(shaRow);
        }

        // Actions & dynamic ticket feedback
        var actions = document.createElement('div');
        actions.className = 'card-actions';

        var ctaBtn = document.createElement('button');
        ctaBtn.type = 'button';
        ctaBtn.className = 'btn-primary';
        ctaBtn.setAttribute('data-action-platform', platform);
        var defaultCtaText = meta.ctaLabel;
        if (platform === 'macos' && item.filename) {
          var extMatch = /\\.([a-z0-9]+)$/i.exec(item.filename);
          if (extMatch) defaultCtaText = '下载 macOS 安装包 (.' + extMatch[1].toLowerCase() + ')';
        } else if (platform === 'windows' && item.filename) {
          var wExtMatch = /\\.([a-z0-9]+)$/i.exec(item.filename);
          if (wExtMatch) defaultCtaText = '下载 Windows 安装包 (.' + wExtMatch[1].toLowerCase() + ')';
        } else if (platform === 'ios' && item.installMode === 'testflight') {
          defaultCtaText = '打开 TestFlight 安装';
        }
        ctaBtn.textContent = defaultCtaText;

        var feedback = document.createElement('div');
        feedback.className = 'ticket-feedback is-hidden';
        feedback.setAttribute('role', 'status');

        ctaBtn.addEventListener('click', function () {
          requestDownloadTicket(platform, ctaBtn, defaultCtaText, feedback);
        });

        actions.appendChild(ctaBtn);
        actions.appendChild(feedback);

        // Install tip callout
        var tipBox = document.createElement('div');
        tipBox.className = 'tip-box';
        var tipTitleEl = document.createElement('span');
        tipTitleEl.className = 'tip-title';
        tipTitleEl.textContent = meta.tipTitle;
        var tipTextEl = document.createElement('span');
        tipTextEl.textContent = meta.tipText;
        tipBox.appendChild(tipTitleEl);
        tipBox.appendChild(tipTextEl);
        actions.appendChild(tipBox);

        card.appendChild(actions);
        return card;
      }

      async function requestDownloadTicket(platform, btn, defaultLabel, feedbackEl) {
        if (!accessToken) {
          handleSessionExpired('登录会话已失效，请重新使用国仪 OneID 登录。');
          return;
        }
        btn.disabled = true;
        btn.textContent = '正在签发短期下载票据...';
        feedbackEl.className = 'ticket-feedback is-hidden';
        feedbackEl.textContent = '';

        try {
          var res = await fetch(BASE_PATH + '/download/ticket', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              Authorization: 'Bearer ' + accessToken,
            },
            body: JSON.stringify({ platform: platform }),
          });

          if (res.status === 401) {
            handleSessionExpired('登录会话已过期或已失效，请重新使用国仪 OneID 登录。');
            return;
          }

          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) {
            feedbackEl.className = 'ticket-feedback is-error';
            feedbackEl.textContent = data.code === 'RATE_LIMITED'
              ? '请求过于频繁，请 1 分钟后再试。'
              : '签发下载票据失败：' + String(data.reason || data.code || ('HTTP ' + res.status));
            return;
          }

          var mins = data.ttlSeconds ? Math.round(data.ttlSeconds / 60) : (platform === 'macos' || platform === 'windows' ? 20 : 5);
          feedbackEl.className = 'ticket-feedback';
          feedbackEl.textContent = '';

          if (data.mode === 'testflight' && isSafeTestFlightUrl(data.externalUrl)) {
            var tfMsg = document.createElement('div');
            tfMsg.textContent = '已获取 TestFlight 安装地址，正在为您打开。';
            feedbackEl.appendChild(tfMsg);
            window.location.assign(data.externalUrl);
            return;
          }

          if (data.mode === 'ota') {
            var isIosVisitor = detectedPlatform === 'ios';
            var otaMsg = document.createElement('div');
            otaMsg.textContent = isIosVisitor
              ? '已签发 iOS OTA 安装票据（' + mins + ' 分钟内有效），正在调起系统安装弹窗；如未弹出，请点击下方 Safari 兜底页。'
              : '已签发 iOS OTA 安装票据（' + mins + ' 分钟内有效）。检测到当前非 iOS 设备，请在 iPhone Safari 中打开下方安装页链接：';
            feedbackEl.appendChild(otaMsg);

            var otaLinks = document.createElement('div');
            otaLinks.className = 'ticket-links';
            if (isSafeItmsUrl(data.itmsUrl)) {
              var itmsA = document.createElement('a');
              itmsA.className = 'ticket-link-btn';
              itmsA.href = data.itmsUrl;
              itmsA.textContent = '直接调起 iOS 安装';
              otaLinks.appendChild(itmsA);
            }
            if (isSafeHttpUrl(data.fallbackPageUrl)) {
              var fallbackA = document.createElement('a');
              fallbackA.className = 'ticket-link-btn';
              fallbackA.href = data.fallbackPageUrl;
              fallbackA.target = '_blank';
              fallbackA.rel = 'noopener noreferrer';
              fallbackA.textContent = '打开 Safari 安装页';
              otaLinks.appendChild(fallbackA);

              var copyOtaBtn = document.createElement('button');
              copyOtaBtn.type = 'button';
              copyOtaBtn.className = 'ticket-link-btn';
              copyOtaBtn.textContent = '复制安装页链接';
              copyOtaBtn.addEventListener('click', function () {
                copyText(data.fallbackPageUrl, copyOtaBtn, '复制安装页链接');
              });
              otaLinks.appendChild(copyOtaBtn);
            }
            feedbackEl.appendChild(otaLinks);

            if (isIosVisitor && isSafeItmsUrl(data.itmsUrl)) {
              window.location.assign(data.itmsUrl);
            }
            return;
          }

          if (isSafeHttpUrl(data.downloadUrl)) {
            var dlMsg = document.createElement('div');
            dlMsg.textContent = '已签发短期签名下载票据（' + mins + ' 分钟内有效，支持断点续传），即将开始下载 ' + String(data.filename || '') + '。';
            feedbackEl.appendChild(dlMsg);

            var dlLinks = document.createElement('div');
            dlLinks.className = 'ticket-links';
            var directA = document.createElement('a');
            directA.className = 'ticket-link-btn';
            directA.href = data.downloadUrl;
            directA.setAttribute('download', data.filename || '');
            directA.rel = 'noopener noreferrer';
            directA.textContent = '未自动下载？点此重试';
            dlLinks.appendChild(directA);
            feedbackEl.appendChild(dlLinks);

            triggerBrowserDownload(data.downloadUrl, data.filename || '');
          } else {
            feedbackEl.className = 'ticket-feedback is-error';
            feedbackEl.textContent = '服务端返回了无效的下载地址。';
          }
        } catch (_) {
          feedbackEl.className = 'ticket-feedback is-error';
          feedbackEl.textContent = '网络请求失败，请检查网络连接后重试。';
        } finally {
          btn.disabled = false;
          btn.textContent = defaultLabel;
        }
      }

      function renderCatalog(catalog) {
        currentUser = catalog.user || null;
        var displayName = (currentUser && currentUser.name) ? String(currentUser.name) : '国仪员工';
        var empNo = (currentUser && currentUser.employeeNo) ? ' (' + String(currentUser.employeeNo) + ')' : '';
        elUserName.textContent = displayName + empNo;

        if (detectedPlatform && PLATFORM_META[detectedPlatform]) {
          elDeviceBadge.textContent = '当前设备：' + PLATFORM_META[detectedPlatform].deviceLabel;
          elDeviceBadge.classList.remove('is-hidden');
        } else {
          elDeviceBadge.classList.add('is-hidden');
        }

        elCardsGrid.textContent = '';
        var platforms = catalog.platforms || {};
        ['macos', 'windows', 'android', 'ios'].forEach(function (platform) {
          elCardsGrid.appendChild(renderPlatformCard(platform, platforms[platform] || null));
        });

        setBanner(elPortalError, '');
        setBanner(elGateError, '');
        showView('portal');
      }

      function handleSessionExpired(message) {
        saveToken('');
        currentUser = null;
        elCardsGrid.textContent = '';
        setBanner(elGlobalNotice, '');
        setBanner(elGateError, message || '');
        showView('gate');
      }

      async function loadCatalog(silentOn401) {
        showView('loading', '正在加载全端版本清单...');
        try {
          var res = await fetch(BASE_PATH + '/download/catalog', {
            method: 'GET',
            headers: {
              Authorization: 'Bearer ' + accessToken,
              Accept: 'application/json',
            },
          });

          if (res.status === 401) {
            handleSessionExpired(silentOn401 ? '' : '登录会话已过期，请重新使用国仪 OneID 登录。');
            return;
          }

          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok) {
            if (res.status === 503) {
              handleSessionExpired(AUTH_ERROR_MESSAGES.oneid_not_configured);
              return;
            }
            showView('portal');
            setBanner(elPortalError, '加载版本目录失败：' + String(data.reason || ('HTTP ' + res.status)));
            return;
          }

          renderCatalog(data);
        } catch (_) {
          handleSessionExpired('无法连接下载服务，请检查网络后重试。');
        }
      }

      async function exchangeWebCode(code) {
        showView('loading', '正在完成国仪 OneID 安全登录...');
        try {
          var res = await fetch(BASE_PATH + '/download/session', {
            method: 'POST',
            headers: { 'content-type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ code: code }),
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok || !data.accessToken) {
            var reasonKey = String(data.reason || 'auth_failed');
            var msg = AUTH_ERROR_MESSAGES[reasonKey] || ('登录短码兑换失败（' + reasonKey + '），请重新登录。');
            handleSessionExpired(msg);
            return;
          }
          saveToken(data.accessToken);
          await loadCatalog(false);
        } catch (_) {
          handleSessionExpired('登录校验网络异常，请重新点击 OneID 登录。');
        }
      }

      elLoginBtn.addEventListener('click', async function () {
        setBanner(elGateError, '');
        setBanner(elGlobalNotice, '');
        elLoginBtn.disabled = true;
        elLoginBtnLabel.textContent = '正在跳转国仪 OneID...';
        try {
          var res = await fetch(BASE_PATH + '/auth/oneid/start', {
            method: 'POST',
            headers: { 'content-type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ mode: 'web_download' }),
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok || !data.ok || !isSafeHttpUrl(data.authorizeUrl)) {
            var reason = String(data.reason || 'oneid_unavailable');
            setBanner(elGateError, AUTH_ERROR_MESSAGES[reason] || ('发起 OneID 登录失败：' + reason));
            elLoginBtn.disabled = false;
            elLoginBtnLabel.textContent = '使用国仪 OneID（钉钉）一键登录';
            return;
          }
          window.location.assign(data.authorizeUrl);
        } catch (_) {
          setBanner(elGateError, '无法连接网关服务，请稍后重试。');
          elLoginBtn.disabled = false;
          elLoginBtnLabel.textContent = '使用国仪 OneID（钉钉）一键登录';
        }
      });

      elLogoutBtn.addEventListener('click', async function () {
        elLogoutBtn.disabled = true;
        var tokenToRevoke = accessToken;
        saveToken('');
        currentUser = null;
        if (tokenToRevoke) {
          try {
            await fetch(BASE_PATH + '/auth/logout', {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                Authorization: 'Bearer ' + tokenToRevoke,
              },
              body: JSON.stringify({ scope: 'local' }),
            });
          } catch (_) {}
        }
        elCardsGrid.textContent = '';
        elLogoutBtn.disabled = false;
        setBanner(elGateError, '');
        setBanner(elGlobalNotice, '您已安全退出登录。');
        showView('gate');
      });

      // Boot sequence: silently read & wipe URL fragment before any network calls
      function boot() {
        var rawHash = window.location.hash ? window.location.hash.slice(1) : '';
        var hashParams = new URLSearchParams(rawHash);
        var code = hashParams.get('code') || '';
        var authError = hashParams.get('auth_error') || '';

        if (rawHash && (code || authError)) {
          try {
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
          } catch (_) {}
        }

        if (authError) {
          var errMsg = AUTH_ERROR_MESSAGES[authError] || ('OneID 登录未完成（' + authError + '），请重新登录。');
          handleSessionExpired(errMsg);
          return;
        }

        if (code) {
          exchangeWebCode(code);
          return;
        }

        var saved = loadSavedToken();
        if (saved) {
          accessToken = saved;
          loadCatalog(true);
          return;
        }

        showView('gate');
      }

      boot();
    })();
  </script>
</body>
</html>
`;
}

export function createDownloadPortalHandler({
  oneidBff = null,
  appUpdateHandler,
  rateLimitPerMin = DEFAULT_SESSION_RATE_LIMIT_PER_MIN,
  now = () => Date.now(),
} = {}) {
  const allowSessionRate = createRateLimiter(rateLimitPerMin, now);

  function requireAuthenticatedUser(req, res) {
    if (!oneidBff) {
      sendJson(res, 503, {
        ok: false,
        code: 'ONEID_NOT_CONFIGURED',
        reason: 'oneid_not_configured',
      });
      return null;
    }
    const token = extractBearerToken(req);
    const verification = oneidBff.verifySessionAccessToken(token);
    if (!verification.ok) {
      sendJson(res, 401, {
        ok: false,
        code: 'ONEID_SESSION_REQUIRED',
        reason: verification.reason,
      });
      return null;
    }
    return verification;
  }

  function buildPlatformCatalogEntry(platform) {
    const isDesktop = DESKTOP_PLATFORMS.has(platform);
    const defaults = DEFAULT_META[platform];
    const ticketTtlSeconds = Math.round(
      (isDesktop ? appUpdateHandler.desktopTicketTtlMs : appUpdateHandler.ticketTtlMs) / 1000,
    );
    const release = appUpdateHandler.readPlatformRelease(platform);

    if (!release || !release.hasDownload || release.filenameUnsafe) {
      return {
        platform,
        category: isDesktop ? 'desktop' : 'mobile',
        status: 'coming_soon',
        available: false,
        version: null,
        build: null,
        arch: defaults.arch,
        title: defaults.title,
        filename: null,
        sha256: null,
        sizeBytes: 0,
        changelog: '',
        publishedAt: '',
        ticketTtlSeconds,
        ...(platform === 'ios' ? { installMode: 'ota', bundleId: '' } : {}),
      };
    }

    return {
      platform,
      category: isDesktop ? 'desktop' : 'mobile',
      status: 'available',
      available: true,
      version: release.version,
      build: release.build,
      arch: release.arch || defaults.arch,
      title: release.title || defaults.title,
      filename: release.filename || null,
      sha256: release.sha256 || null,
      sizeBytes: release.sizeBytes,
      changelog: release.changelog,
      publishedAt: release.publishedAt,
      ticketTtlSeconds,
      ...(platform === 'ios'
        ? { installMode: release.iosInstallMode, bundleId: release.bundleId }
        : {}),
    };
  }

  async function handle(req, res, pathname, url) {
    // 1. HTML Portal Shell: GET/HEAD /download or /download/
    if ((pathname === '/download' || pathname === '/download/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const nonce = randomBytes(16).toString('base64');
      const html = renderDownloadPortalHtml(nonce);
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'cross-origin-opener-policy': 'same-origin',
        'permissions-policy': 'geolocation=(), microphone=(), camera=()',
        'content-security-policy': buildDownloadCsp(nonce),
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return true;
    }

    // 2. Single-use web code exchange: POST /download/session
    if (pathname === '/download/session' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!allowSessionRate(`download-session:${ip}`)) {
        sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', reason: 'rate_limited' });
        return true;
      }
      if (!oneidBff) {
        sendJson(res, 503, { ok: false, code: 'ONEID_NOT_CONFIGURED', reason: 'oneid_not_configured' });
        return true;
      }
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, code: 'INVALID_JSON', reason: 'invalid_json' });
        return true;
      }
      const result = oneidBff.exchangeWebDownloadCode(body.code);
      if (!result.ok) {
        sendJson(res, result.status, {
          ok: false,
          code: result.code,
          reason: result.reason,
        });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        accessToken: result.accessToken,
        expiresAt: result.expiresAt,
        user: result.user,
      });
      return true;
    }

    // 3. Authenticated 4-platform catalog: GET /download/catalog
    if (pathname === '/download/catalog' && req.method === 'GET') {
      const user = requireAuthenticatedUser(req, res);
      if (!user) return true;

      const meta = appUpdateHandler.readManifestMeta();
      const platforms = {};
      for (const platform of PORTAL_PLATFORMS) {
        platforms[platform] = buildPlatformCatalogEntry(platform);
      }

      sendJson(res, 200, {
        ok: true,
        user: {
          sub: user.sub,
          name: user.name,
          email: user.email || '',
          employeeNo: user.employeeNo || '',
        },
        updatedAt: meta.updatedAt,
        platforms,
      });
      return true;
    }

    // 4. Authenticated 4-platform ticket issuance: POST /download/ticket
    if (pathname === '/download/ticket' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!appUpdateHandler.allowTicketRate(`download-ticket:${ip}`)) {
        sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', reason: 'rate_limited' });
        return true;
      }

      const user = requireAuthenticatedUser(req, res);
      if (!user) return true;

      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, code: 'INVALID_JSON', reason: 'invalid_json' });
        return true;
      }

      const platform = String(body.platform ?? '').trim().toLowerCase();
      if (!ALL_PLATFORMS.has(platform)) {
        sendJson(res, 400, { ok: false, code: 'INVALID_PLATFORM', reason: 'invalid_platform' });
        return true;
      }

      const issued = appUpdateHandler.issueTicketForPlatform(req, platform, user.sub, { includePortalMeta: true });
      sendJson(res, issued.status, issued.body);
      return true;
    }

    // 5. Convenience logout alias: POST /download/logout -> delegates to OneID /auth/logout
    if (pathname === '/download/logout' && req.method === 'POST') {
      if (!oneidBff) {
        sendJson(res, 503, { ok: false, code: 'ONEID_NOT_CONFIGURED', reason: 'oneid_not_configured' });
        return true;
      }
      await oneidBff.handle(req, res, '/auth/logout', url);
      return true;
    }

    return false;
  }

  return { handle };
}

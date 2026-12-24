/**
 * CIQTEK OneID Directory API client (`scope=users.read`) for resolving employee DingTalk `staffId`
 * (`externalUserId`) by name, employee number, or email without requiring local `dws` on HR Macs.
 *
 * Security invariants:
 * - Uses independent confidential `client_credentials` credentials (`ONEID_DIRECTORY_CLIENT_ID/SECRET`).
 * - Access tokens are cached ONLY in memory (never persisted to SQLite/disk) and never logged.
 * - Query results are cached in a bounded in-memory TTL cache.
 */
export class OneIdDirectoryClient {
  /**
   * @param {{
   *   issuer: string,
   *   clientId: string,
   *   clientSecret: string,
   *   cacheTtlMs?: number,
   *   maxCacheEntries?: number,
   *   fetchImpl?: typeof globalThis.fetch,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.issuer = String(options.issuer || '').trim().replace(/\/+$/, '');
    this.clientId = String(options.clientId || '').trim();
    this.clientSecret = String(options.clientSecret || '').trim();
    this.cacheTtlMs = Number(options.cacheTtlMs ?? 5 * 60_000);
    this.maxCacheEntries = Math.max(10, Number(options.maxCacheEntries ?? 200));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());

    this.cachedToken = null;
    this.tokenExpiresAt = 0;
    this.tokenEndpoint = '';
    /** @type {Map<string, { expiresAt: number, matches: Array<Record<string, string>> }>} */
    this.queryCache = new Map();
  }

  isConfigured() {
    return Boolean(this.issuer && this.clientId && this.clientSecret);
  }

  redact(text) {
    let out = String(text ?? '');
    for (const secret of [this.clientId, this.clientSecret, this.cachedToken]) {
      const clean = String(secret ?? '').trim();
      if (clean.length >= 6) {
        out = out.split(clean).join('[REDACTED]');
      }
    }
    return out.replace(
      /(access_?token|client_?secret|authorization)["']?\s*[:=]\s*["']?[^\s"',}]+/gi,
      '$1=[REDACTED]',
    );
  }

  async resolveTokenEndpoint() {
    if (this.tokenEndpoint) return this.tokenEndpoint;
    try {
      const res = await this.fetchImpl(`${this.issuer}/.well-known/openid-configuration`, {
        headers: { accept: 'application/json' },
      });
      if (res.ok) {
        const doc = await res.json().catch(() => null);
        if (typeof doc?.token_endpoint === 'string' && doc.token_endpoint.trim()) {
          this.tokenEndpoint = doc.token_endpoint.trim();
          return this.tokenEndpoint;
        }
      }
    } catch {
      // Fallback to standard OneID token endpoint
    }
    this.tokenEndpoint = `${this.issuer}/oauth2/token`;
    return this.tokenEndpoint;
  }

  async getAccessToken(forceRefresh = false) {
    const ts = this.now();
    if (!forceRefresh && this.cachedToken && ts < this.tokenExpiresAt - 60_000) {
      return this.cachedToken;
    }
    if (!this.isConfigured()) {
      const err = new Error('ONEID_DIRECTORY_NOT_CONFIGURED: 未配置 OneID 通讯录目录凭据');
      err.code = 'ONEID_DIRECTORY_NOT_CONFIGURED';
      throw err;
    }
    const endpoint = await this.resolveTokenEndpoint();
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      scope: 'users.read',
    });
    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
    });
    const txt = await res.text();
    let data = {};
    try {
      data = JSON.parse(txt);
    } catch {
      data = {};
    }
    if (!res.ok || !data.access_token) {
      const err = new Error(
        this.redact(
          `ONEID_DIRECTORY_TOKEN_FAILED (${res.status}): ${data.error_description || data.error || txt.slice(0, 160)}`,
        ),
      );
      err.code = 'ONEID_DIRECTORY_TOKEN_FAILED';
      throw err;
    }
    this.cachedToken = String(data.access_token);
    const expiresInSec = Number(data.expires_in) || 3600;
    this.tokenExpiresAt = ts + expiresInSec * 1000;
    return this.cachedToken;
  }

  normalizeUserItem(item) {
    if (!item || typeof item !== 'object') return null;
    const status = String(item.status ?? 'active').trim().toLowerCase();
    if (status && status !== 'active' && status !== 'enabled') return null;
    const staffId = String(item.externalUserId ?? item.external_user_id ?? item.dingtalkUserId ?? '').trim();
    const name = String(item.name ?? item.displayName ?? '').trim();
    const employeeNo = String(item.employeeNo ?? item.employee_no ?? item.jobNumber ?? '').trim();
    const department =
      Array.isArray(item.departmentNames) && item.departmentNames.length > 0
        ? item.departmentNames.map((d) => String(d ?? '').trim()).filter(Boolean).join(' / ')
        : Array.isArray(item.departments) && item.departments.length > 0
          ? item.departments
              .map((d) => String(d?.name ?? d?.path ?? '').trim())
              .filter(Boolean)
              .join(' / ')
          : String(item.department ?? item.departmentName ?? '').trim();
    const title = String(item.positionName ?? item.position_name ?? item.title ?? '').trim();
    const userId = String(item.userId ?? item.user_id ?? item.id ?? '').trim();
    if (!name && !staffId) return null;
    return {
      userId,
      name,
      employeeNo,
      department,
      title,
      staffId,
    };
  }

  /**
   * Search active employees in CIQTEK OneID Directory and return sendable candidates with non-empty DingTalk `staffId`.
   * Prefers exact matches on name/employeeNo when present to avoid noisy substring collisions.
   *
   * @param {string} rawQuery
   * @returns {Promise<Array<{ userId: string, name: string, employeeNo: string, department: string, title: string, staffId: string }>>}
   */
  async searchUsers(rawQuery) {
    const query = String(rawQuery ?? '').trim();
    if (!query) return [];

    const cacheKey = query.toLowerCase();
    const ts = this.now();
    const cached = this.queryCache.get(cacheKey);
    if (cached && ts < cached.expiresAt) {
      return cached.matches.map((m) => ({ ...m }));
    }

    const fetchPage = async (forceRefresh) => {
      const token = await this.getAccessToken(forceRefresh);
      const url = `${this.issuer}/api/directory/users?q=${encodeURIComponent(query)}&page=1&page_size=50&status=active`;
      return await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
      });
    };

    let res = await fetchPage(false);
    if (res.status === 401) {
      res = await fetchPage(true);
    }
    const txt = await res.text();
    let data = {};
    try {
      data = JSON.parse(txt);
    } catch {
      data = {};
    }
    if (!res.ok) {
      const err = new Error(
        this.redact(
          `ONEID_DIRECTORY_QUERY_FAILED (${res.status}): ${data.message || data.error || txt.slice(0, 160)}`,
        ),
      );
      err.code = 'ONEID_DIRECTORY_QUERY_FAILED';
      throw err;
    }

    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.users)
        ? data.users
        : Array.isArray(data.data)
          ? data.data
          : [];

    const normalized = rawItems
      .map((item) => this.normalizeUserItem(item))
      .filter((u) => Boolean(u && u.staffId));

    // Deduplicate by staffId
    const deduped = [];
    const seenStaff = new Set();
    for (const u of normalized) {
      if (seenStaff.has(u.staffId)) continue;
      seenStaff.add(u.staffId);
      deduped.push(u);
    }

    const lowerQ = query.toLowerCase();
    const exact = deduped.filter(
      (u) =>
        u.name.toLowerCase() === lowerQ ||
        (u.employeeNo && u.employeeNo.toLowerCase() === lowerQ) ||
        u.staffId.toLowerCase() === lowerQ,
    );
    const matches = exact.length > 0 ? exact : deduped;

    if (this.cacheTtlMs > 0) {
      if (this.queryCache.size >= this.maxCacheEntries) {
        const oldestKey = this.queryCache.keys().next().value;
        if (oldestKey !== undefined) this.queryCache.delete(oldestKey);
      }
      this.queryCache.set(cacheKey, {
        expiresAt: ts + this.cacheTtlMs,
        matches: matches.map((m) => ({ ...m })),
      });
    }

    return matches;
  }
}

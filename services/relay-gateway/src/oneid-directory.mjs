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
    this.maxPages = Math.max(1, Number(options.maxPages ?? 5));
    this.pageSize = Math.min(100, Math.max(1, Number(options.pageSize ?? 50)));
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());

    this.cachedToken = null;
    this.tokenExpiresAt = 0;
    this.tokenEndpoint = '';
    /** @type {Map<string, { expiresAt: number, result: Record<string, unknown> }>} */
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

  normalizeRawUserItem(item) {
    if (!item || typeof item !== 'object') return null;
    const status = String(item.status ?? 'active').trim().toLowerCase();
    const isActive = !status || status === 'active' || status === 'enabled';
    const staffId = String(
      item.externalUserId ?? item.external_user_id ?? item.dingtalkUserId ?? '',
    ).trim();
    const name = String(item.name ?? item.displayName ?? '').trim();
    const displayName = String(item.displayName ?? item.display_name ?? '').trim();
    const employeeNo = String(item.employeeNo ?? item.employee_no ?? item.jobNumber ?? '').trim();
    const email = String(item.email ?? '').trim();
    const mobile = String(item.mobile ?? item.phone ?? '').trim();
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
    if (!name && !displayName && !staffId && !employeeNo && !email) return null;
    return {
      userId,
      name: name || displayName,
      displayName,
      employeeNo,
      email,
      mobile,
      department,
      title,
      staffId,
      status: status || 'active',
      isActive,
      isBound: Boolean(staffId),
    };
  }

  normalizeUserItem(item) {
    const raw = this.normalizeRawUserItem(item);
    if (!raw || !raw.isActive) return null;
    return {
      userId: raw.userId,
      name: raw.name,
      employeeNo: raw.employeeNo,
      department: raw.department,
      title: raw.title,
      staffId: raw.staffId,
    };
  }

  _toPublicCandidate(u) {
    return {
      userId: u.userId,
      name: u.name,
      employeeNo: u.employeeNo,
      department: u.department,
      title: u.title,
      staffId: u.staffId,
    };
  }

  _isExactIdentityMatch(u, lowerQ) {
    if (!lowerQ) return false;
    return (
      (u.name && u.name.toLowerCase() === lowerQ) ||
      (u.displayName && u.displayName.toLowerCase() === lowerQ) ||
      (u.employeeNo && u.employeeNo.toLowerCase() === lowerQ) ||
      (u.email && u.email.toLowerCase() === lowerQ) ||
      (u.mobile && u.mobile.toLowerCase() === lowerQ) ||
      (u.staffId && u.staffId.toLowerCase() === lowerQ)
    );
  }

  /**
   * Fail-closed OneID Directory lookup with full pagination detection and pre-filter exact identity
   * checking:
   * - Evaluates exact matches (name/displayName/employeeNo/email/mobile/staffId) BEFORE filtering
   *   out unbound or inactive users, so an exact unbound match (e.g. "王立" without DingTalk)
   *   NEVER falls back to a fuzzy bound match (e.g. "王立平").
   * - Never marks fuzzy/substring-only matches or truncated pagination as auto-sendable.
   */
  async searchUsersDetailed(rawQuery) {
    const query = String(rawQuery ?? '').trim();
    if (!query) {
      return {
        status: 'not_found',
        reason: 'empty_query',
        autoSendAllowed: false,
        matches: [],
        exactUnbound: [],
        truncated: false,
        total: 0,
      };
    }

    const cacheKey = query.toLowerCase();
    const ts = this.now();
    const cached = this.queryCache.get(cacheKey);
    if (cached && ts < cached.expiresAt) {
      const r = cached.result;
      return {
        ...r,
        matches: r.matches.map((m) => ({ ...m })),
        exactUnbound: r.exactUnbound.map((m) => ({ ...m })),
      };
    }

    const fetchPage = async (page, forceRefresh) => {
      const token = await this.getAccessToken(forceRefresh);
      const url = `${this.issuer}/api/directory/users?q=${encodeURIComponent(query)}&page=${page}&page_size=${this.pageSize}&status=active`;
      return await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          accept: 'application/json',
        },
      });
    };

    const collected = [];
    const seenKeys = new Set();
    let total = null;
    let truncated = false;
    let page = 1;

    while (page <= this.maxPages) {
      let res;
      try {
        res = await fetchPage(page, false);
        if (res.status === 401) {
          res = await fetchPage(page, true);
        }
      } catch (err) {
        if (page > 1) {
          truncated = true;
          break;
        }
        throw err;
      }
      const txt = await res.text();
      let data = null;
      let parseOk = false;
      try {
        data = JSON.parse(txt);
        parseOk = true;
      } catch {
        data = null;
        parseOk = false;
      }

      const hasBizError =
        !parseOk ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        Boolean(data.error) ||
        data.ok === false ||
        data.success === false ||
        (data.errcode !== undefined && Number(data.errcode) !== 0) ||
        (typeof data.code === 'string' &&
          data.code.trim() !== '' &&
          data.code.trim() !== '0' &&
          data.code.trim().toLowerCase() !== 'ok' &&
          data.code.trim().toLowerCase() !== 'success');

      const rawItems =
        !hasBizError && Array.isArray(data.items)
          ? data.items
          : !hasBizError && Array.isArray(data.users)
            ? data.users
            : !hasBizError && Array.isArray(data.data)
              ? data.data
              : null;

      if (!res.ok || hasBizError || !Array.isArray(rawItems)) {
        // P1-R2-10: Any HTTP/JSON/schema/business error on page >= 2 MUST mark truncated=true (NEVER auto-send!)
        if (page > 1) {
          truncated = true;
          break;
        }
        const err = new Error(
          this.redact(
            `ONEID_DIRECTORY_QUERY_FAILED (${res.status}): ${
              (data && typeof data === 'object' && (data.message || data.error || data.errmsg)) ||
              txt.slice(0, 160)
            }`,
          ),
        );
        err.code = 'ONEID_DIRECTORY_QUERY_FAILED';
        throw err;
      }

      let addedThisPage = 0;
      for (const item of rawItems) {
        const norm = this.normalizeRawUserItem(item);
        if (!norm) continue;
        const dedupKey = norm.userId || norm.staffId || norm.employeeNo || `${norm.name}:${norm.department}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        collected.push(norm);
        addedThisPage += 1;
      }

      const pageTotal = Number(
        data.total ?? data.totalCount ?? data.pagination?.total ?? NaN,
      );
      if (Number.isFinite(pageTotal) && pageTotal >= 0) {
        total = pageTotal;
      }

      const explicitHasMore =
        data.hasNext === true ||
        data.has_next === true ||
        data.hasMore === true ||
        data.has_more === true ||
        Boolean(data.nextPage || data.next_page || data.nextCursor || data.next_cursor) ||
        (Number.isFinite(Number(data.totalPages ?? data.total_pages)) &&
          page < Number(data.totalPages ?? data.total_pages));
      const countIndicatesMore = total !== null && collected.length < total;
      const fullPageWithoutTotal = total === null && rawItems.length >= this.pageSize;
      const morePagesExpected = explicitHasMore || countIndicatesMore || fullPageWithoutTotal;

      // On page >= 2, an empty or completely duplicate page despite prior page claiming more items is truncated!
      if (page > 1 && (rawItems.length === 0 || addedThisPage === 0)) {
        truncated = true;
        break;
      }
      if (!morePagesExpected) {
        break;
      }
      if (page >= this.maxPages) {
        truncated = true;
        break;
      }
      if (rawItems.length === 0) {
        truncated = explicitHasMore || countIndicatesMore;
        break;
      }
      page += 1;
    }

    const lowerQ = query.toLowerCase();
    const exactAll = collected.filter((u) => this._isExactIdentityMatch(u, lowerQ));
    const exactBoundActive = [];
    const seenExactStaff = new Set();
    const exactUnbound = [];
    for (const u of exactAll) {
      if (u.isActive && u.isBound) {
        if (!seenExactStaff.has(u.staffId)) {
          seenExactStaff.add(u.staffId);
          exactBoundActive.push(this._toPublicCandidate(u));
        }
      } else {
        exactUnbound.push({
          ...this._toPublicCandidate(u),
          status: u.status,
          bound: u.isBound,
        });
      }
    }

    const fuzzyBoundActive = [];
    const seenFuzzyStaff = new Set(seenExactStaff);
    for (const u of collected) {
      if (exactAll.includes(u)) continue;
      if (!u.isActive || !u.isBound) continue;
      if (seenFuzzyStaff.has(u.staffId)) continue;
      seenFuzzyStaff.add(u.staffId);
      fuzzyBoundActive.push(this._toPublicCandidate(u));
    }

    let result;
    if (exactAll.length > 0) {
      if (exactBoundActive.length === 0) {
        result = {
          status: 'exact_unbound',
          reason: 'exact_match_dingtalk_unbound',
          autoSendAllowed: false,
          matches: [],
          exactUnbound,
          truncated,
          total: total ?? collected.length,
        };
      } else if (exactBoundActive.length === 1 && exactUnbound.length === 0 && !truncated) {
        result = {
          status: 'unique_exact',
          reason: 'unique_exact_match',
          autoSendAllowed: true,
          matches: exactBoundActive,
          exactUnbound: [],
          truncated: false,
          total: total ?? collected.length,
        };
      } else {
        result = {
          status: 'disambiguation_required',
          reason: truncated
            ? 'pagination_truncated'
            : exactUnbound.length > 0
              ? 'exact_match_mixed_unbound'
              : 'multiple_exact_matches',
          autoSendAllowed: false,
          matches: exactBoundActive,
          exactUnbound,
          truncated,
          total: total ?? collected.length,
        };
      }
    } else if (fuzzyBoundActive.length > 0) {
      result = {
        status: 'disambiguation_required',
        reason: truncated ? 'fuzzy_and_truncated' : 'fuzzy_match_only',
        autoSendAllowed: false,
        matches: fuzzyBoundActive,
        exactUnbound: [],
        truncated,
        total: total ?? collected.length,
      };
    } else {
      result = {
        status: 'not_found',
        reason: truncated ? 'not_found_truncated' : 'not_found',
        autoSendAllowed: false,
        matches: [],
        exactUnbound: [],
        truncated,
        total: total ?? collected.length,
      };
    }

    if (this.cacheTtlMs > 0) {
      if (this.queryCache.size >= this.maxCacheEntries) {
        const oldestKey = this.queryCache.keys().next().value;
        if (oldestKey !== undefined) this.queryCache.delete(oldestKey);
      }
      this.queryCache.set(cacheKey, {
        expiresAt: ts + this.cacheTtlMs,
        result: {
          ...result,
          matches: result.matches.map((m) => ({ ...m })),
          exactUnbound: result.exactUnbound.map((m) => ({ ...m })),
        },
      });
    }

    return result;
  }

  /**
   * Search active employees in CIQTEK OneID Directory and return sendable candidates with non-empty DingTalk `staffId`.
   *
   * @param {string} rawQuery
   * @returns {Promise<Array<{ userId: string, name: string, employeeNo: string, department: string, title: string, staffId: string }>>}
   */
  async searchUsers(rawQuery) {
    const detailed = await this.searchUsersDetailed(rawQuery);
    return detailed.matches;
  }
}

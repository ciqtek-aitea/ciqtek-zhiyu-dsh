import {
  BEISEN_WEB_ORIGIN,
  BeisenOfferError,
  assertQuarkRuntimeHealthy,
  computeQuarkPolicyTtlMs,
  decodeQuarkPolicy,
  encodeBeisenRequestBody,
  signQuarkRequest
} from './quark.mjs'
import { redactText } from './redact.mjs'
import {
  buildCookieHeader,
  computeHostFingerprint,
  defaultBeisenSessionPath,
  isAllowedBeisenDomain,
  readBeisenSessionFileReadOnly
} from './session.mjs'

const RELOGIN_REMEDIATION =
  '请前往知遇左侧「北森」页面重新登录本人北森账号（或重新导入本机 0600 会话快照）后重试。'

export function dataOf(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  return 'Data' in raw ? raw.Data : raw.data
}

export function codeOf(raw) {
  if (!raw || typeof raw !== 'object') return null
  const val = 'Code' in raw ? raw.Code : raw.code
  return typeof val === 'number' || typeof val === 'string' ? val : null
}

function applyInMemorySetCookieDelta(existing, response, nowMs = Date.now()) {
  const getSetCookie = response.headers?.getSetCookie
  const setCookies = typeof getSetCookie === 'function' ? getSetCookie.call(response.headers) : []
  if (!setCookies.length) return existing
  let next = [...existing]
  for (const line of setCookies) {
    const pieces = line.split(';')
    const pair = pieces.shift() ?? ''
    const eqIdx = pair.indexOf('=')
    if (eqIdx < 1) continue
    const name = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    if (!name) continue
    let domain = 'cloud.italent.cn'
    let hostOnly = true
    let cookiePath = '/'
    let secure = false
    let httpOnly = false
    let expiresAt
    let expiredNow = false
    for (const part of pieces) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const pEq = trimmed.indexOf('=')
      const attrKey = (pEq >= 0 ? trimmed.slice(0, pEq) : trimmed).trim().toLowerCase()
      const attrVal = pEq >= 0 ? trimmed.slice(pEq + 1).trim() : ''
      if (attrKey === 'domain') {
        domain = attrVal.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
        hostOnly = false
      } else if (attrKey === 'path') {
        cookiePath = attrVal.startsWith('/') ? attrVal : '/'
      } else if (attrKey === 'max-age' && /^-?\d+$/.test(attrVal)) {
        const sec = Number(attrVal)
        if (sec <= 0) expiredNow = true
        else expiresAt = nowMs + sec * 1_000
      } else if (attrKey === 'expires') {
        const parsed = Date.parse(attrVal)
        if (Number.isFinite(parsed)) {
          if (parsed <= nowMs) expiredNow = true
          else expiresAt = parsed
        }
      } else if (attrKey === 'secure') {
        secure = true
      } else if (attrKey === 'httponly') {
        httpOnly = true
      }
    }
    if (!isAllowedBeisenDomain(domain)) continue
    next = next.filter((c) => !(c.name === name && c.domain === domain && c.path === cookiePath))
    if (!expiredNow && value.length > 0) {
      next.push({
        name,
        value,
        domain,
        path: cookiePath,
        hostOnly,
        secure,
        httpOnly,
        ...(expiresAt !== undefined ? { expiresAt } : {})
      })
    }
  }
  return next
}

export class BeisenSignedHttpClient {
  constructor(options = {}) {
    this.sessionFilePath = options.sessionFilePath ?? defaultBeisenSessionPath()
    this.hostFingerprint = options.hostFingerprint ?? computeHostFingerprint()
    this.ignoreHostMismatch = Boolean(options.ignoreHostMismatch)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = Math.max(2_000, options.timeoutMs ?? 25_000)
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.sessionOverride = options.session ?? null
    this.ramSession = null
    this.ramPolicy = null
  }

  async loadSession() {
    if (this.ramSession) return this.ramSession
    const loaded = this.sessionOverride
      ? structuredClone(this.sessionOverride)
      : await readBeisenSessionFileReadOnly(this.sessionFilePath, {
          expectedHostFingerprint: this.hostFingerprint,
          ignoreHostMismatch: this.ignoreHostMismatch
        })
    assertQuarkRuntimeHealthy(loaded.quarkRuntimeCheck)
    const tid = Number(loaded.identity?.tenantId)
    const uid = Number(loaded.identity?.operatorUserId)
    if (!Number.isSafeInteger(tid) || tid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) {
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森个人会话快照缺少有效 tenantId 或 operatorUserId，请重新同步登录态。',
        { remediation: RELOGIN_REMEDIATION }
      )
    }
    this.ramSession = loaded
    return loaded
  }

  async rawRequest(session, url, { method = 'GET', wireBody, contentType, extraHeaders = {} } = {}) {
    if (url.origin !== BEISEN_WEB_ORIGIN) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `禁止向非 ${BEISEN_WEB_ORIGIN} 域发送北森私有协议请求。`
      )
    }
    const cookieHeader = buildCookieHeader(session.cookies, url, this.nowFn())
    if (!cookieHeader) {
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '当前请求缺少可用的 italent.cn 会话 Cookie。',
        { remediation: RELOGIN_REMEDIATION }
      )
    }
    const headers = {
      accept: 'application/json, text/plain, */*',
      'x-sourced-by': 'ajax',
      origin: BEISEN_WEB_ORIGIN,
      referer: session.referer || `${BEISEN_WEB_ORIGIN}/`,
      'user-agent': session.userAgent,
      user_id: String(session.identity.operatorUserId),
      tenant_id: String(session.identity.tenantId),
      cookie: cookieHeader,
      ...(contentType ? { 'content-type': contentType } : {}),
      ...extraHeaders
    }

    let response
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: wireBody,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch {
      throw new BeisenOfferError(
        'BEISEN_WEB_OUTCOME_UNKNOWN',
        '北森私有协议网络请求超时或连接中断，已按 0 重试策略停止；请先只读回读核对服务端状态。'
      )
    }

    // Apply Set-Cookie delta strictly in RAM (NEVER writes back to disk/browser!)
    const updatedCookies = applyInMemorySetCookieDelta(session.cookies, response, this.nowFn())
    if (updatedCookies !== session.cookies) {
      session.cookies = updatedCookies
    }

    if (response.status === 401 || response.status === 403 || response.status === 412) {
      this.ramPolicy = null
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森个人会话鉴权或签名被拒（HTTP ${response.status}），已 0 重试秒停。`,
        { remediation: RELOGIN_REMEDIATION }
      )
    }

    const text = await response.text()
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('<')) {
      this.ramPolicy = null
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森返回非 JSON 登录页响应，个人会话已过期，已 0 重试秒停。',
        { remediation: RELOGIN_REMEDIATION }
      )
    }

    let raw
    try {
      raw = JSON.parse(trimmed)
    } catch {
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森返回无法解析的非 JSON 响应（HTTP ${response.status}）。`,
        { remediation: RELOGIN_REMEDIATION }
      )
    }

    return { http: response.status, ok: response.ok, raw, session }
  }

  async ensureQuarkPolicy(session, { app = 'Recruitment', force = false } = {}) {
    const tenantId = Number(session.identity.tenantId)
    const operatorUserId = Number(session.identity.operatorUserId)
    assertQuarkRuntimeHealthy(session.quarkRuntimeCheck)

    const now = this.nowFn()
    if (
      !force &&
      this.ramPolicy &&
      this.ramPolicy.tenantId === tenantId &&
      this.ramPolicy.operatorUserId === operatorUserId &&
      now + 5_000 < this.ramPolicy.expiresAt
    ) {
      return this.ramPolicy.tablePatch
    }

    const keyUrl = new URL('/quark/s/k', BEISEN_WEB_ORIGIN)
    keyUrl.searchParams.set('tid', String(tenantId))
    keyUrl.searchParams.set('uid', String(operatorUserId))
    keyUrl.searchParams.set('_t', String(now))
    keyUrl.searchParams.set('a', app)
    keyUrl.searchParams.set('u', '1')

    const keyRes = await this.rawRequest(session, keyUrl, { method: 'GET' })
    const keyData = dataOf(keyRes.raw)
    if (
      !keyData ||
      String(keyData.tid) !== String(tenantId) ||
      String(keyData.uid) !== String(operatorUserId)
    ) {
      throw new BeisenOfferError(
        'BEISEN_WEB_IDENTITY_MISMATCH',
        '北森 /quark/s/k 返回的身份（uid/tid）与当前登录会话不一致，已熔断停止。',
        { remediation: RELOGIN_REMEDIATION }
      )
    }

    const polUrl = new URL('/quark/s/tp', BEISEN_WEB_ORIGIN)
    polUrl.searchParams.set('v', String(keyData.vt ?? ''))
    polUrl.searchParams.set('tid', String(tenantId))
    polUrl.searchParams.set('uid', String(operatorUserId))
    polUrl.searchParams.set('_t', String(this.nowFn()))

    const polRes = await this.rawRequest(session, polUrl, { method: 'GET' })
    const polData = dataOf(polRes.raw)
    const tablePatch = decodeQuarkPolicy(keyData, polData)
    const ttlMs = computeQuarkPolicyTtlMs({ tl: Number(keyData.tl) }, tablePatch)

    this.ramPolicy = {
      tenantId,
      operatorUserId,
      tablePatch,
      expiresAt: this.nowFn() + ttlMs
    }
    return tablePatch
  }

  async signedRequest(
    routePath,
    {
      method = 'GET',
      app = 'Recruitment',
      query = {},
      body = undefined,
      forceJson = false,
      allowNon2xx = false
    } = {}
  ) {
    const session = await this.loadSession()
    const tablePatch = await this.ensureQuarkPolicy(session, { app })

    const url = new URL(routePath, BEISEN_WEB_ORIGIN)
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v))
      }
    }
    if (!url.searchParams.has('shadow_context')) {
      url.searchParams.set('shadow_context', '{appModel:"italent",uppid:""}')
    }
    if (method === 'GET' && !url.searchParams.has('__t')) {
      url.searchParams.set('__t', String(this.nowFn()))
    }
    if (!url.searchParams.has('_qsrcapp')) {
      url.searchParams.set('_qsrcapp', app)
    }

    const { contentType, wireBody } = encodeBeisenRequestBody(url.pathname, body, { forceJson })
    const signature = signQuarkRequest({
      userid: Number(session.identity.operatorUserId),
      tenantid: Number(session.identity.tenantId),
      tablePatch,
      uri: url.pathname,
      search: url.searchParams,
      body: wireBody,
      rule: session.quarkRuntimeCheck?.rule,
      hookOverride: session.quarkRuntimeCheck?.hookOverride
    })
    url.searchParams.set('quark_s', signature)

    const res = await this.rawRequest(session, url, { method, wireBody, contentType })
    if (!allowNon2xx && !res.ok) {
      const msg =
        (typeof res.raw?.message === 'string' && res.raw.message) ||
        (typeof res.raw?.Message === 'string' && res.raw.Message) ||
        `HTTP ${res.http}`
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `北森接口 ${url.pathname} 返回 HTTP ${res.http}：${redactText(msg)}`
      )
    }
    return res
  }
}

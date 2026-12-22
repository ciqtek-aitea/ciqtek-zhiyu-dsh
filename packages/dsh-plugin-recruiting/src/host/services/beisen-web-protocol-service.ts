import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  BeisenNormalizedCookie,
  BeisenPersonalWebErrorCode,
  BeisenPersonalWebStatus,
  BeisenScreenerCandidate,
  BeisenScreenerSearchResult,
  BeisenScreeningLedgerRecord,
  BeisenWebSessionFileData,
  BeisenWebSyncRequest,
  BeisenWebSyncResponse,
  BeisenWebVerifyResponse
} from '../../shared/types.js'
import {
  assertQuarkRuntimeHealthy,
  BeisenOneShot,
  BeisenWebProtocolError,
  buildDefaultAgentPostscript,
  computeQuarkPolicyTtlMs,
  computeScreeningDedupeKey,
  decodeQuarkPolicy,
  MAX_FILTER_POSTSCRIPT_CHARS,
  type QuarkKeyResponse,
  type QuarkPolicyResponse,
  type QuarkTablePatch,
  sameBeisenGuid,
  signQuarkRequest,
  validateBeisenScreeningPayload,
  validateBeisenScreeningScope,
  type BeisenScreeningScope
} from './beisen-web-quark.js'
import {
  BEISEN_WEB_ORIGIN,
  computeHostFingerprint,
  defaultBeisenScreeningLedgerDir,
  defaultBeisenWebSessionPath,
  defaultLegacyBeisenScreeningLedgerDir,
  isAllowedBeisenDomain,
  readBeisenWebSessionFile,
  syncBrowserSnapshotToBeisenFile,
  updateBeisenWebSessionFileDelta,
  writeJsonFileAtomically0600
} from './beisen-web-session-bridge.js'
import { redactSecrets } from './secret-store.js'

const RECRUITMENT_V6_ROOT = '/mrest/Recruitment/RecruitmentV6/100000'
export const BEISEN_PORTAL_HOME_URL = 'https://www.italent.cn/portal/iTalentHome/'

export const BEISEN_WEB_ROUTES = Object.freeze({
  quarkKey: '/quark/s/k',
  quarkPolicy: '/quark/s/tp',
  check: `${RECRUITMENT_V6_ROOT}/CheckApplicant/FilterResumeCheck`,
  page: `${RECRUITMENT_V6_ROOT}/PageData/FilterResumePageDataV2`,
  staff: '/AppFSystemMRest/100000/UserControl/GetUsersByKeywordWithoutAuth',
  officer: `${RECRUITMENT_V6_ROOT}/CheckApplicant/FilterResumeOfficerCheck`,
  history: `${RECRUITMENT_V6_ROOT}/FilterResume/GetFiltersByApplyId`,
  create: `${RECRUITMENT_V6_ROOT}/ApplicantOperate/FilterResumeOperate`
} as const)

type BusinessRouteKey = 'check' | 'page' | 'staff' | 'officer' | 'history' | 'create'

const RELOGIN_REMEDIATION = '请前往知遇左侧「北森」页面重新登录本人北森账号，登录后将自动恢复在线状态。'

export function parsePositiveBeisenId(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val > 0 ? val : null
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const n = Number(val.trim())
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }
  return null
}

export function parseBeisenPortalIdentityFromHtml(html: string): {
  tenantId: number | null
  operatorUserId: number | null
  operatorName: string | null
} {
  if (!html || typeof html !== 'string') {
    return { tenantId: null, operatorUserId: null, operatorName: null }
  }

  let tenantId: number | null = null
  let operatorUserId: number | null = null
  let operatorName: string | null = null

  const toPosInt = (v: unknown): number | null => {
    const n =
      typeof v === 'number'
        ? v
        : typeof v === 'string' && /^\d+$/.test(v.trim())
          ? Number(v.trim())
          : NaN
    return Number.isSafeInteger(n) && n > 0 ? n : null
  }

  // Primary: structured `iTalentGlobal = { "userInfo": { "userId": ..., "userName": ... }, "tenantInfo": { "tenantId": ... } }`
  const tenantInfoMatch = /"tenantInfo"\s*:\s*\{[\s\S]{0,400}?"tenantId"\s*:\s*"?(\d{4,10})"?/i.exec(
    html
  )
  if (tenantInfoMatch?.[1]) {
    tenantId = toPosInt(tenantInfoMatch[1])
  }
  const userInfoMatch =
    /"userInfo"\s*:\s*\{[\s\S]{0,400}?"userId"\s*:\s*"?(\d{4,12})"?/i.exec(html)
  if (userInfoMatch?.[1]) {
    operatorUserId = toPosInt(userInfoMatch[1])
  }
  const userNameMatch =
    /"userInfo"\s*:\s*\{[\s\S]{0,400}?"userName"\s*:\s*"([^"\\]{1,120})"/i.exec(html)
  if (userNameMatch?.[1]?.trim()) {
    operatorName = userNameMatch[1].trim()
  }

  // Fallback for alternative BSGlobal bootstrap layouts
  if (tenantId === null) {
    const fallbackTid = /(?:tenant_?id|TenantId)["']?\s*[:=]\s*["']?(\d{4,10})["']?/i.exec(html)
    if (fallbackTid?.[1]) tenantId = toPosInt(fallbackTid[1])
  }
  if (operatorUserId === null) {
    const fallbackUid = /(?:user_?id|UserId)["']?\s*[:=]\s*["']?(\d{4,12})["']?/i.exec(html)
    if (fallbackUid?.[1]) operatorUserId = toPosInt(fallbackUid[1])
  }
  if (operatorName === null) {
    const fallbackName =
      /(?:userName|UserName|realName|displayName)["']?\s*[:=]\s*["']([^"'\\]{1,80})["']/i.exec(html)
    if (fallbackName?.[1]?.trim()) operatorName = fallbackName[1].trim()
  }

  return { tenantId, operatorUserId, operatorName }
}

export function redactBeisenWebText(input: string): string {
  return redactSecrets(input)
    .replace(/([?&]quark_s=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(set-cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
}

function dataOf(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  return 'Data' in obj ? obj.Data : obj.data
}

function codeOf(raw: unknown): number | string | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const val = 'Code' in obj ? obj.Code : obj.code
  if (typeof val === 'number' || typeof val === 'string') return val
  return null
}

function isSuccessBusinessCode(code: number | string | null): boolean {
  return code === 1 || code === 200 || code === '1' || code === '200'
}

function safeReceiptSummary(raw: unknown): {
  businessCode: number | string | null
  totalCount: number | null
  successCount: number | null
} {
  const d = dataOf(raw)
  const obj = d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : null
  const toNumOrNull = (val: unknown): number | null =>
    typeof val === 'number' && Number.isFinite(val) ? val : null
  return {
    businessCode: codeOf(raw),
    totalCount: toNumOrNull(obj?.TotalCount ?? obj?.totalCount),
    successCount: toNumOrNull(obj?.SuccessCount ?? obj?.successCount)
  }
}

function buildCookieHeader(
  cookies: readonly BeisenNormalizedCookie[],
  url: URL,
  nowMs = Date.now()
): string {
  const host = url.hostname.toLowerCase()
  return cookies
    .filter((c) => {
      if (c.expiresAt !== undefined && c.expiresAt <= nowMs) return false
      if (!url.pathname.startsWith(c.path || '/')) return false
      if (c.hostOnly) return host === c.domain
      return host === c.domain || host.endsWith(`.${c.domain}`)
    })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
}

function applySetCookieDelta(
  existing: readonly BeisenNormalizedCookie[],
  response: Response,
  nowMs = Date.now()
): { cookies: BeisenNormalizedCookie[]; changed: boolean } {
  const headersObj = response.headers as Headers & { getSetCookie?: () => string[] }
  const setCookies =
    typeof headersObj.getSetCookie === 'function' ? headersObj.getSetCookie() : []
  if (setCookies.length === 0) {
    return { cookies: [...existing], changed: false }
  }

  let next = [...existing]
  let changed = false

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
    let expiresAt: number | undefined
    let expiredNow = false

    for (const part of pieces) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const pEq = trimmed.indexOf('=')
      const attrKey = (pEq >= 0 ? trimmed.slice(0, pEq) : trimmed).trim().toLowerCase()
      const attrVal = pEq >= 0 ? trimmed.slice(pEq + 1).trim() : ''
      switch (attrKey) {
        case 'domain':
          domain = attrVal.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
          hostOnly = false
          break
        case 'path':
          cookiePath = attrVal.startsWith('/') ? attrVal : '/'
          break
        case 'max-age':
          if (/^-?\d+$/.test(attrVal)) {
            const sec = Number(attrVal)
            if (sec <= 0) expiredNow = true
            else expiresAt = nowMs + sec * 1_000
          }
          break
        case 'expires': {
          const parsed = Date.parse(attrVal)
          if (Number.isFinite(parsed)) {
            if (parsed <= nowMs) expiredNow = true
            else expiresAt = parsed
          }
          break
        }
        case 'secure':
          secure = true
          break
        case 'httponly':
          httpOnly = true
          break
      }
    }

    if (!isAllowedBeisenDomain(domain)) continue

    next = next.filter(
      (c) => !(c.name === name && c.domain === domain && c.path === cookiePath)
    )
    changed = true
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

  return { cookies: next, changed }
}

export interface ResolveBeisenPortalIdentityOptions {
  readonly session: BeisenWebSessionFileData
  readonly sessionFilePath: string
  readonly hostFingerprint: string
  readonly fetchImpl: typeof globalThis.fetch
  readonly timeoutMs: number
  readonly nowFn: () => number
  readonly forceRefresh?: boolean
  readonly persistToDisk?: boolean
}

/**
 * Resolves the authoritative logged-in Beisen operator (`tenantId`, `operatorUserId`, `operatorName`)
 * directly from `https://www.italent.cn/portal/iTalentHome/` using the active italent.cn cookies.
 * Newly parsed portal fields ALWAYS take precedence over stale cached identity; never pairs an old
 * operator's cached name with a newly resolved `operatorUserId`.
 */
export async function resolveBeisenPortalIdentity(
  options: ResolveBeisenPortalIdentityOptions
): Promise<BeisenWebSessionFileData> {
  const {
    sessionFilePath,
    hostFingerprint,
    fetchImpl,
    timeoutMs,
    nowFn,
    forceRefresh = false,
    persistToDisk = true
  } = options
  let activeSession = options.session
  let currentUrl = new URL(BEISEN_PORTAL_HOME_URL)

  for (let hop = 0; hop < 4; hop += 1) {
    if (!isAllowedBeisenDomain(currentUrl.hostname)) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森门户重定向至非 italent.cn 域，个人会话无效，已 0 重试秒停。',
        RELOGIN_REMEDIATION
      )
    }

    const cookieHeader = buildCookieHeader(activeSession.cookies, currentUrl, nowFn())
    if (!cookieHeader) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '当前缺少可用的 italent.cn 登录 Cookie，无法解析北森操作人身份。',
        RELOGIN_REMEDIATION
      )
    }

    let response: Response
    try {
      response = await fetchImpl(currentUrl.toString(), {
        method: 'GET',
        headers: {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'user-agent': activeSession.userAgent,
          cookie: cookieHeader
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      })
    } catch {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森门户身份探活请求超时或网络中断，请稍后重试。',
        RELOGIN_REMEDIATION
      )
    }

    const delta = applySetCookieDelta(activeSession.cookies, response, nowFn())
    if (delta.changed) {
      const updated = persistToDisk
        ? await updateBeisenWebSessionFileDelta(
            sessionFilePath,
            { cookies: delta.cookies },
            { expectedHostFingerprint: hostFingerprint }
          ).catch(() => null)
        : null
      activeSession = updated ?? { ...activeSession, cookies: delta.cookies }
    }

    if (response.status === 401 || response.status === 403) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森个人会话已过期（门户返回 HTTP ${response.status}），已 0 重试秒停。`,
        RELOGIN_REMEDIATION
      )
    }

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location')
      if (!loc) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_AUTH_EXPIRED',
          '北森门户重定向缺少目标地址，请重新登录北森。',
          RELOGIN_REMEDIATION
        )
      }
      const nextUrl = new URL(loc, currentUrl)
      if (/\/login\b|\/errors\//i.test(nextUrl.pathname)) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_AUTH_EXPIRED',
          '北森个人会话已过期（门户跳转至登录页），已 0 重试秒停。',
          RELOGIN_REMEDIATION
        )
      }
      currentUrl = nextUrl
      continue
    }

    if (!response.ok) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森门户身份探活返回 HTTP ${response.status}，请重新登录北森。`,
        RELOGIN_REMEDIATION
      )
    }

    const html = await response.text()
    const parsed = parseBeisenPortalIdentityFromHtml(html)

    // Portal-resolved fields take strict priority over cached identity.
    // On forceRefresh, do NOT fall back to stale tenantId/operatorUserId if portal omits them.
    const resolvedTenantId =
      parsed.tenantId ?? (forceRefresh ? null : activeSession.identity.tenantId)
    const resolvedOperatorUserId =
      parsed.operatorUserId ?? (forceRefresh ? null : activeSession.identity.operatorUserId)
    const operatorChanged =
      resolvedOperatorUserId !== null &&
      activeSession.identity.operatorUserId !== null &&
      resolvedOperatorUserId !== activeSession.identity.operatorUserId
    const resolvedOperatorName =
      parsed.operatorName ??
      (!operatorChanged && resolvedOperatorUserId === activeSession.identity.operatorUserId
        ? activeSession.identity.operatorName
        : null)

    if (!resolvedTenantId || !resolvedOperatorUserId) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '未能从北森门户页面解析出有效登录身份（tenantId / operatorUserId），请确认已登录本人北森账号。',
        RELOGIN_REMEDIATION
      )
    }

    const persisted = persistToDisk
      ? await updateBeisenWebSessionFileDelta(
          sessionFilePath,
          {
            identity: {
              tenantId: resolvedTenantId,
              operatorUserId: resolvedOperatorUserId,
              operatorName: resolvedOperatorName
            }
          },
          { expectedHostFingerprint: hostFingerprint }
        ).catch(() => null)
      : null

    return (
      persisted ?? {
        ...activeSession,
        identity: {
          tenantId: resolvedTenantId,
          operatorUserId: resolvedOperatorUserId,
          operatorName: resolvedOperatorName
        }
      }
    )
  }

  throw new BeisenWebProtocolError(
    'BEISEN_WEB_AUTH_EXPIRED',
    '北森门户重定向次数过多，未能确认登录身份，请重新登录。',
    RELOGIN_REMEDIATION
  )
}

export interface BeisenScreeningInput {
  readonly applyId: string
  readonly applicantId: string
  readonly processId: string
  readonly phaseId: string
  readonly jobCode: string
  readonly screenerUserId: number
  readonly screenerName: string
  readonly filterPostscript?: string
  readonly useDefaultAgentPostscript?: boolean
  readonly authorizationRef?: string
  readonly purpose?: string
}

export interface BeisenScreeningPreflightResult {
  readonly ready: boolean
  readonly mode: 'preflight'
  readonly scope: BeisenScreeningScope
  readonly payload: Record<string, unknown>
  readonly preview: {
    readonly applyId: string
    readonly applicantId: string
    readonly jobCode: string
    readonly screenerUserId: number
    readonly screenerName: string
    readonly sendContent: readonly ['2']
    readonly validityDays: 7
    readonly emailNotice: false
    readonly smsNotice: false
    readonly ccCount: 0
    readonly filterPostscript: string
    readonly templateCode: string
    readonly existingHistoryCount: number
    readonly duplicateInLedger: boolean
  }
  readonly officerCheck: {
    readonly businessCode: number | string | null
  }
  readonly historyCount: number
}

export interface BeisenScreeningSubmitResult {
  readonly ok: boolean
  readonly mode: 'submit'
  readonly status: 'submitted_and_verified' | 'submitted_pending_readback'
  readonly ledgerPath: string
  readonly receipt: BeisenScreeningLedgerRecord
  readonly readback: {
    readonly webHistoryBeforeCount: number
    readonly webHistoryAfterCount: number
    readonly webDeltaCount: number
    readonly openApiVerified: boolean | null
    readonly openApiNote: string | null
  }
}

export type BeisenWebStatusListener = (status: BeisenPersonalWebStatus) => void

export interface BeisenWebProtocolServiceOptions {
  sessionFilePath?: string
  ledgerDir?: string
  legacyLedgerDir?: string
  forbiddenRoots?: readonly string[]
  hostFingerprint?: string
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
  nowFn?: () => number
}

interface RamQuarkPolicyCache {
  readonly tenantId: number
  readonly operatorUserId: number
  readonly tablePatch: QuarkTablePatch
  readonly expiresAt: number
}

export class BeisenWebProtocolService {
  private readonly sessionFilePath: string
  private readonly ledgerDir: string
  private readonly legacyLedgerDir: string
  private readonly forbiddenRoots: readonly string[]
  private readonly hostFingerprint: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly timeoutMs: number
  private readonly nowFn: () => number

  /** Quark dynamic policy is kept strictly in RAM and NEVER persisted to disk. */
  private ramPolicy: RamQuarkPolicyCache | null = null
  private serialQueue: Promise<unknown> = Promise.resolve()
  private readonly listeners = new Set<BeisenWebStatusListener>()
  private status: BeisenPersonalWebStatus = {
    state: 'logged_out',
    verified: false,
    busy: false,
    tenantId: null,
    operatorUserId: null,
    operatorName: null,
    cookieCount: 0,
    lastSyncedAt: null,
    lastVerifiedAt: null,
    errorCode: null,
    remediation: RELOGIN_REMEDIATION
  }

  constructor(options: BeisenWebProtocolServiceOptions = {}) {
    this.sessionFilePath = options.sessionFilePath ?? defaultBeisenWebSessionPath()
    this.ledgerDir = options.ledgerDir ?? defaultBeisenScreeningLedgerDir()
    this.legacyLedgerDir = options.legacyLedgerDir ?? defaultLegacyBeisenScreeningLedgerDir()
    this.forbiddenRoots = options.forbiddenRoots ?? []
    this.hostFingerprint = options.hostFingerprint ?? computeHostFingerprint()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = Math.max(2_000, options.timeoutMs ?? 25_000)
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  getSessionFilePath(): string {
    return this.sessionFilePath
  }

  getLedgerDir(): string {
    return this.ledgerDir
  }

  getStatus(): BeisenPersonalWebStatus {
    return { ...this.status }
  }

  subscribe(listener: BeisenWebStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private updateStatus(patch: Partial<BeisenPersonalWebStatus>): BeisenPersonalWebStatus {
    this.status = {
      ...this.status,
      ...patch
    }
    const snapshot = this.getStatus()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Never break state updates due to subscriber errors
      }
    }
    return snapshot
  }

  private async withSerialLock<T>(
    fn: () => Promise<T>,
    options: { broadcastBusy?: boolean } = {}
  ): Promise<T> {
    const broadcastBusy = options.broadcastBusy !== false
    const prev = this.serialQueue
    let release!: () => void
    this.serialQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev.catch(() => undefined)
    if (broadcastBusy) {
      this.updateStatus({ busy: true })
    }
    try {
      return await fn()
    } finally {
      if (broadcastBusy) {
        this.updateStatus({ busy: false })
      }
      release()
    }
  }

  /**
   * Hydrates disk-only snapshot metadata on startup.
   * STRICT INVARIANT: Disk-only cookies NEVER mark `verified: true` or `state: 'online'`.
   */
  async hydrateFromDisk(): Promise<BeisenPersonalWebStatus> {
    try {
      const file = await readBeisenWebSessionFile(this.sessionFilePath, {
        expectedHostFingerprint: this.hostFingerprint
      })
      if (!file || file.cookies.length === 0) {
        return this.updateStatus({
          state: 'logged_out',
          verified: false,
          tenantId: null,
          operatorUserId: null,
          operatorName: null,
          cookieCount: 0,
          lastSyncedAt: null,
          lastVerifiedAt: null,
          errorCode: null,
          remediation: RELOGIN_REMEDIATION
        })
      }
      return this.updateStatus({
        state: 'expired',
        verified: false,
        tenantId: file.identity.tenantId,
        operatorUserId: file.identity.operatorUserId,
        operatorName: file.identity.operatorName,
        cookieCount: file.cookies.length,
        lastSyncedAt: file.updatedAt,
        lastVerifiedAt: null,
        errorCode: null,
        remediation: '已检测到本地北森快照，正在等待在线验明；如登录已过期请前往「北森」重登。'
      })
    } catch (err) {
      const code =
        err instanceof BeisenWebProtocolError ? err.code : 'BEISEN_WEB_AUTH_EXPIRED'
      return this.updateStatus({
        state: 'expired',
        verified: false,
        errorCode: code,
        remediation: RELOGIN_REMEDIATION
      })
    }
  }

  async syncFromBrowserSnapshot(req: BeisenWebSyncRequest): Promise<BeisenWebSyncResponse> {
    // Passive one-way browser sync is strictly serialized against active AI protocol operations
    // via `serialQueue`, but MUST NEVER broadcast `busy: true` (which is reserved exclusively
    // for active AI protocol execution and locks the Beisen browser UI).
    const res = await this.withSerialLock(
      async () => {
        const written = await syncBrowserSnapshotToBeisenFile({
          filePath: this.sessionFilePath,
          snapshot: req.snapshot,
          beisenIdentity: req.beisenIdentity,
          forbiddenRoots: this.forbiddenRoots,
          hostFingerprint: this.hostFingerprint,
          nowMs: this.nowFn()
        })

        // Invalidate RAM policy when browser snapshot changes
        this.ramPolicy = null

        if (req.verifyLive === false) {
          this.updateStatus({
            state: 'expired',
            verified: false,
            tenantId: written.session.identity.tenantId,
            operatorUserId: written.session.identity.operatorUserId,
            operatorName: written.session.identity.operatorName,
            cookieCount: written.cookieCount,
            lastSyncedAt: written.updatedAt,
            errorCode: null,
            remediation: '已单向同步北森快照，正在在线验明登录态…'
          })
          return {
            ok: true,
            synced: true,
            cookieCount: written.cookieCount
          }
        }

        // When verifying live in the same call, do NOT broadcast a premature `state: 'expired'`
        // intermediate transition before `verifyLiveUnlocked()` finishes — otherwise an already
        // online session flashes expired banners or triggers an unintended redirect to /Login.
        const verifyRes = await this.verifyLiveUnlocked()
        if (!verifyRes.ok) {
          const nextTenantId = written.cookiesChanged
            ? written.session.identity.tenantId
            : (written.session.identity.tenantId ?? this.status.tenantId)
          const nextOperatorUserId = written.cookiesChanged
            ? written.session.identity.operatorUserId
            : (written.session.identity.operatorUserId ?? this.status.operatorUserId)
          const canReuseStatusOperatorName =
            nextOperatorUserId !== null && nextOperatorUserId === this.status.operatorUserId
          const nextOperatorName =
            written.session.identity.operatorName ??
            (canReuseStatusOperatorName ? this.status.operatorName : null)
          this.updateStatus({
            tenantId: nextTenantId,
            operatorUserId: nextOperatorUserId,
            operatorName: nextOperatorName,
            cookieCount: written.cookieCount,
            lastSyncedAt: written.updatedAt
          })
        }
        return {
          ok: verifyRes.ok,
          synced: true,
          cookieCount: written.cookieCount
        }
      },
      { broadcastBusy: false }
    )
    return {
      ...res,
      personalWeb: this.getStatus()
    }
  }

  async verifyLive(): Promise<BeisenWebVerifyResponse> {
    // Read-only liveness probe is serialized via `serialQueue` without broadcasting `busy: true`
    // so passive health checks never flash the AI mutex lock overlay.
    const res = await this.withSerialLock(() => this.verifyLiveUnlocked(), {
      broadcastBusy: false
    })
    return {
      ok: res.ok,
      personalWeb: this.getStatus()
    }
  }

  private async verifyLiveUnlocked(): Promise<BeisenWebVerifyResponse> {
    try {
      const session = await this.loadActiveSessionForProtocol()
      const { session: verifiedSession } = await this.refreshQuarkPolicy(session, { force: true })
      const nowIso = new Date(this.nowFn()).toISOString()
      const personalWeb = this.updateStatus({
        state: 'online',
        verified: true,
        tenantId: verifiedSession.identity.tenantId,
        operatorUserId: verifiedSession.identity.operatorUserId,
        operatorName: verifiedSession.identity.operatorName,
        cookieCount: verifiedSession.cookies.length,
        lastSyncedAt: verifiedSession.updatedAt,
        lastVerifiedAt: nowIso,
        errorCode: null,
        remediation: null
      })
      return { ok: true, personalWeb }
    } catch (err) {
      const mapped = this.classifyAndApplyFailureStatus(err)
      return {
        ok: false,
        personalWeb: mapped.status
      }
    }
  }

  private classifyAndApplyFailureStatus(err: unknown): {
    error: BeisenWebProtocolError
    status: BeisenPersonalWebStatus
  } {
    const protocolErr =
      err instanceof BeisenWebProtocolError
        ? err
        : new BeisenWebProtocolError(
            'BEISEN_WEB_AUTH_EXPIRED',
            redactBeisenWebText(err instanceof Error ? err.message : String(err)),
            RELOGIN_REMEDIATION
          )

    if (
      protocolErr.code === 'BEISEN_WEB_AUTH_EXPIRED' ||
      protocolErr.code === 'BEISEN_WEB_IDENTITY_MISMATCH'
    ) {
      this.ramPolicy = null
      const status = this.updateStatus({
        state: 'expired',
        verified: false,
        errorCode: protocolErr.code,
        remediation: protocolErr.remediation ?? RELOGIN_REMEDIATION
      })
      return { error: protocolErr, status }
    }

    if (protocolErr.code === 'BEISEN_WEB_QUARK_DRIFT') {
      this.ramPolicy = null
      const status = this.updateStatus({
        state: 'quark_drift',
        verified: false,
        errorCode: protocolErr.code,
        remediation:
          protocolErr.remediation ?? '检测到北森前端签名策略变更，已熔断停止私有写操作。'
      })
      return { error: protocolErr, status }
    }

    return { error: protocolErr, status: this.getStatus() }
  }

  private async resolveIdentityFromPortal(
    session: BeisenWebSessionFileData,
    options?: { forceRefresh?: boolean }
  ): Promise<BeisenWebSessionFileData> {
    const resolved = await resolveBeisenPortalIdentity({
      session,
      sessionFilePath: this.sessionFilePath,
      hostFingerprint: this.hostFingerprint,
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      nowFn: this.nowFn,
      forceRefresh: options?.forceRefresh === true
    })
    if (
      resolved.identity.tenantId !== session.identity.tenantId ||
      resolved.identity.operatorUserId !== session.identity.operatorUserId
    ) {
      this.ramPolicy = null
    }
    return resolved
  }

  private async loadActiveSessionForProtocol(): Promise<BeisenWebSessionFileData> {
    let session = await readBeisenWebSessionFile(this.sessionFilePath, {
      expectedHostFingerprint: this.hostFingerprint
    })
    if (!session || session.cookies.length === 0) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '尚未检测到有效的北森个人登录快照。',
        RELOGIN_REMEDIATION
      )
    }

    assertQuarkRuntimeHealthy(session.quarkRuntimeCheck)

    const hasValidTenant =
      Boolean(session.identity.tenantId) &&
      Number.isSafeInteger(session.identity.tenantId) &&
      (session.identity.tenantId ?? 0) > 0
    const hasValidOperator =
      Boolean(session.identity.operatorUserId) &&
      Number.isSafeInteger(session.identity.operatorUserId) &&
      (session.identity.operatorUserId ?? 0) > 0

    if (!hasValidTenant || !hasValidOperator) {
      session = await this.resolveIdentityFromPortal(session)
    }

    return session
  }

  private async executeRawHttp(
    session: BeisenWebSessionFileData,
    url: URL,
    method: 'GET' | 'POST',
    body?: unknown,
    rawOptions?: {
      rawWireBody?: string
      contentType?: string
      allowNon2xx?: boolean
    }
  ): Promise<{ http: number; ok: boolean; raw: unknown; session: BeisenWebSessionFileData }> {
    if (url.origin !== BEISEN_WEB_ORIGIN) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        '禁止向非 https://cloud.italent.cn 源发送北森私有协议请求。'
      )
    }

    const cookieHeader = buildCookieHeader(session.cookies, url, this.nowFn())
    if (!cookieHeader) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '当前请求缺少可用的 italent.cn 会话 Cookie。',
        RELOGIN_REMEDIATION
      )
    }

    const headers: Record<string, string> = {
      accept: 'application/json, text/plain, */*',
      'x-sourced-by': 'ajax',
      origin: BEISEN_WEB_ORIGIN,
      referer: session.referer || `${BEISEN_WEB_ORIGIN}/`,
      'user-agent': session.userAgent,
      user_id: String(session.identity.operatorUserId),
      tenant_id: String(session.identity.tenantId),
      cookie: cookieHeader
    }

    let serializedBody: string | undefined
    if (rawOptions?.rawWireBody !== undefined) {
      headers['content-type'] = rawOptions.contentType ?? 'application/json'
      serializedBody = rawOptions.rawWireBody
    } else if (body !== undefined) {
      headers['content-type'] = rawOptions?.contentType ?? 'application/json'
      serializedBody = typeof body === 'string' ? body : JSON.stringify(body)
    }

    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: serializedBody,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_OUTCOME_UNKNOWN',
        '北森私有协议网络请求超时或中断，已按 0 重试策略停止。'
      )
    }

    // Apply server Set-Cookie deltas strictly to memory + local 0600 file (NEVER to Electron browser)
    let activeSession = session
    const delta = applySetCookieDelta(session.cookies, response, this.nowFn())
    if (delta.changed) {
      const updated = await updateBeisenWebSessionFileDelta(
        this.sessionFilePath,
        { cookies: delta.cookies },
        { expectedHostFingerprint: this.hostFingerprint }
      ).catch(() => null)
      if (updated) {
        activeSession = updated
      } else {
        activeSession = { ...session, cookies: delta.cookies }
      }
    }

    if (response.status === 401 || response.status === 403 || response.status === 412) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森个人会话鉴权或签名被拒（HTTP ${response.status}），已 0 重试秒停。`,
        RELOGIN_REMEDIATION
      )
    }

    const text = await response.text()
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('<')) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森返回非 JSON 登录页响应，个人会话已过期，已 0 重试秒停。',
        RELOGIN_REMEDIATION
      )
    }

    let raw: unknown
    try {
      raw = JSON.parse(trimmed)
    } catch {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森返回无法解析的非 JSON 响应，个人会话可能已过期。',
        RELOGIN_REMEDIATION
      )
    }

    if (!rawOptions?.allowNon2xx && !response.ok) {
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null
      const serverMsg =
        typeof obj?.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : typeof obj?.Message === 'string' && obj.Message.trim()
            ? obj.Message.trim()
            : ''
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        serverMsg
          ? `北森私有接口返回 HTTP ${response.status}：${redactBeisenWebText(serverMsg)}`
          : `北森私有接口返回 HTTP ${response.status}。`
      )
    }

    return { http: response.status, ok: response.ok, raw, session: activeSession }
  }

  private async refreshQuarkPolicy(
    session: BeisenWebSessionFileData,
    options?: { force?: boolean; _identityRetried?: boolean }
  ): Promise<{ policy: QuarkTablePatch; session: BeisenWebSessionFileData }> {
    const tenantId = session.identity.tenantId!
    const operatorUserId = session.identity.operatorUserId!

    assertQuarkRuntimeHealthy(session.quarkRuntimeCheck)

    const now = this.nowFn()
    if (
      !options?.force &&
      this.ramPolicy &&
      this.ramPolicy.tenantId === tenantId &&
      this.ramPolicy.operatorUserId === operatorUserId &&
      now + 5_000 < this.ramPolicy.expiresAt
    ) {
      return { policy: this.ramPolicy.tablePatch, session }
    }

    const keyUrl = new URL(BEISEN_WEB_ROUTES.quarkKey, BEISEN_WEB_ORIGIN)
    keyUrl.searchParams.set('tid', String(tenantId))
    keyUrl.searchParams.set('uid', String(operatorUserId))
    keyUrl.searchParams.set('_t', String(now))
    keyUrl.searchParams.set('a', 'Recruitment')
    keyUrl.searchParams.set('u', '1')

    const keyRes = await this.executeRawHttp(session, keyUrl, 'GET')
    const keyCode = codeOf(keyRes.raw)
    if (keyCode === 401 || keyCode === '401' || keyCode === 403 || keyCode === '403') {
      this.ramPolicy = null
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森 /quark/s/k 鉴权失效（code=${String(keyCode)}），个人登录态已过期，已 0 重试秒停。`,
        RELOGIN_REMEDIATION
      )
    }
    const keyData = dataOf(keyRes.raw) as Partial<QuarkKeyResponse> | undefined
    const actualTid = parsePositiveBeisenId(keyData?.tid)
    const actualUid = parsePositiveBeisenId(keyData?.uid)

    // Empty / 0 / invalid tid or uid from /quark/s/k means the Cookie session expired, NOT an identity conflict.
    if (!keyData || actualTid === null || actualUid === null) {
      this.ramPolicy = null
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森 /quark/s/k 返回空或无效身份（tid=${String(keyData?.tid ?? 'null')}, uid=${String(keyData?.uid ?? 'null')}），个人登录态已过期，已 0 重试秒停。`,
        RELOGIN_REMEDIATION
      )
    }

    if (actualTid !== tenantId || actualUid !== operatorUserId) {
      const hostMatches =
        !keyRes.session.hostFingerprint?.trim() ||
        keyRes.session.hostFingerprint === this.hostFingerprint
      // Local account switch self-healing: strictly max 1 forced portal refresh + single /quark/s/k re-verify.
      if (hostMatches && !options?._identityRetried) {
        this.ramPolicy = null
        const healedSession = await this.resolveIdentityFromPortal(keyRes.session, {
          forceRefresh: true
        })
        return this.refreshQuarkPolicy(healedSession, {
          force: true,
          _identityRetried: true
        })
      }
      this.ramPolicy = null
      const mismatchDetail = `北森 /quark/s/k 返回身份（tid=${actualTid}, uid=${actualUid}）与门户/当前会话预期身份（tid=${tenantId}, uid=${operatorUserId}）不一致，已熔断停止。`
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_IDENTITY_MISMATCH',
        mismatchDetail,
        `${mismatchDetail}${RELOGIN_REMEDIATION}`,
        {
          expectedTenantId: tenantId,
          expectedOperatorUserId: operatorUserId,
          actualTenantId: actualTid,
          actualOperatorUserId: actualUid
        }
      )
    }

    const policyUrl = new URL(BEISEN_WEB_ROUTES.quarkPolicy, BEISEN_WEB_ORIGIN)
    policyUrl.searchParams.set('v', String(keyData.vt ?? ''))
    policyUrl.searchParams.set('tid', String(tenantId))
    policyUrl.searchParams.set('uid', String(operatorUserId))
    policyUrl.searchParams.set('_t', String(this.nowFn()))

    const policyRes = await this.executeRawHttp(keyRes.session, policyUrl, 'GET')
    const policyData = dataOf(policyRes.raw) as Partial<QuarkPolicyResponse> | undefined

    const decoded = decodeQuarkPolicy(keyData, policyData)
    const ttlMs = computeQuarkPolicyTtlMs({ tl: Number(keyData.tl) }, decoded)

    this.ramPolicy = {
      tenantId,
      operatorUserId,
      tablePatch: decoded,
      expiresAt: this.nowFn() + ttlMs
    }

    return { policy: decoded, session: policyRes.session }
  }

  private async signedRequest(
    session: BeisenWebSessionFileData,
    routeKey: BusinessRouteKey,
    method: 'GET' | 'POST',
    params: Record<string, string | number | boolean> = {},
    body?: unknown
  ): Promise<{ http: number; raw: unknown; session: BeisenWebSessionFileData }> {
    const routePath = BEISEN_WEB_ROUTES[routeKey]
    if (!routePath) {
      throw new BeisenWebProtocolError('BEISEN_WEB_PREFLIGHT_FAILED', '未在白名单内的北森私有路由。')
    }

    const refreshed = await this.refreshQuarkPolicy(session)
    const activeSession = refreshed.session
    const url = new URL(routePath, BEISEN_WEB_ORIGIN)
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v))
    }
    url.searchParams.set('shadow_context', '{appModel:"italent",uppid:""}')
    if (method === 'GET') {
      url.searchParams.set('__t', String(this.nowFn()))
    }
    url.searchParams.set('_qsrcapp', 'Recruitment')

    const signature = signQuarkRequest({
      userid: activeSession.identity.operatorUserId!,
      tenantid: activeSession.identity.tenantId!,
      tablePatch: refreshed.policy,
      uri: url.pathname,
      search: url.searchParams,
      body: body === undefined ? undefined : JSON.stringify(body),
      rule: activeSession.quarkRuntimeCheck.rule,
      hookOverride: activeSession.quarkRuntimeCheck.hookOverride
    })
    url.searchParams.set('quark_s', signature)

    const res = await this.executeRawHttp(activeSession, url, method, body)
    const bizCode = codeOf(res.raw)
    if (routeKey !== 'create' && !isSuccessBusinessCode(bizCode)) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `北森业务接口 ${routeKey} 返回业务错误码（code=${String(bizCode)}）。`
      )
    }

    const nowIso = new Date(this.nowFn()).toISOString()
    this.updateStatus({
      state: 'online',
      verified: true,
      tenantId: res.session.identity.tenantId,
      operatorUserId: res.session.identity.operatorUserId,
      operatorName: res.session.identity.operatorName,
      cookieCount: res.session.cookies.length,
      lastSyncedAt: res.session.updatedAt,
      lastVerifiedAt: nowIso,
      errorCode: null,
      remediation: null
    })

    return res
  }

  private extractScreenerCandidates(raw: unknown): BeisenScreenerCandidate[] {
    const d = dataOf(raw)
    const list: unknown[] = Array.isArray(d)
      ? d
      : d && typeof d === 'object' && Array.isArray((d as Record<string, unknown>).SimpleUserModel)
        ? ((d as Record<string, unknown>).SimpleUserModel as unknown[])
        : []

    const out: BeisenScreenerCandidate[] = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const idNum = Number(row.Id ?? row.id ?? row.UserId ?? row.userId)
      const name = String(row.Name ?? row.name ?? '').trim()
      if (!Number.isSafeInteger(idNum) || idNum <= 0 || !name) continue
      const department =
        typeof row.DepartmentName === 'string' && row.DepartmentName.trim()
          ? row.DepartmentName.trim()
          : typeof row.OIdDepartmentName === 'string' && row.OIdDepartmentName.trim()
            ? row.OIdDepartmentName.trim()
            : typeof row.OrgName === 'string' && row.OrgName.trim()
              ? row.OrgName.trim()
              : null
      const emailRaw = String(row.Email ?? row.email ?? row.UserName ?? '').trim()
      const accountHint = emailRaw
        ? emailRaw.includes('@')
          ? `${emailRaw.split('@')[0]?.slice(0, 3) ?? ''}***@${emailRaw.split('@')[1]}`
          : `${emailRaw.slice(0, 3)}***`
        : null
      out.push({
        userId: idNum,
        name,
        department,
        accountHint
      })
    }
    return out
  }

  async searchScreener(keyword: string): Promise<BeisenScreenerSearchResult> {
    return this.withSerialLock(async () => {
      const cleanKeyword = keyword.trim()
      if (!cleanKeyword) {
        return {
          ok: false,
          exactMatches: [],
          candidates: [],
          uniqueScreener: null,
          ambiguous: false,
          errorCode: 'BEISEN_WEB_PREFLIGHT_FAILED',
          remediation: '筛选官姓名关键词不能为空。'
        }
      }

      try {
        const session = await this.loadActiveSessionForProtocol()
        const staffRes = await this.signedRequest(session, 'staff', 'GET', {
          filters: cleanKeyword,
          isWithoutDisabled: true,
          isOnlyStaff: true,
          isWithoutUnconfirmed: false,
          isOnlyEnableUser: true,
          apiVersion: 2,
          app: 'Recruitment',
          processId: '',
          applyIds: ''
        })

        const candidates = this.extractScreenerCandidates(staffRes.raw)
        const exactMatches = candidates.filter((c) => c.name === cleanKeyword)

        if (exactMatches.length > 1) {
          return {
            ok: false,
            exactMatches,
            candidates,
            uniqueScreener: null,
            ambiguous: true,
            errorCode: 'BEISEN_WEB_AMBIGUOUS_SCREENER',
            remediation: `检测到 ${exactMatches.length} 位同名筛选官「${cleanKeyword}」，请向 HR 展示部门与账号提示确认唯一人选，严禁猜测或以操作人顶替。`
          }
        }

        if (exactMatches.length === 1) {
          return {
            ok: true,
            exactMatches,
            candidates,
            uniqueScreener: exactMatches[0] ?? null,
            ambiguous: false,
            errorCode: null,
            remediation: null
          }
        }

        if (candidates.length > 1) {
          return {
            ok: false,
            exactMatches: [],
            candidates,
            uniqueScreener: null,
            ambiguous: true,
            errorCode: 'BEISEN_WEB_AMBIGUOUS_SCREENER',
            remediation: `未精确匹配「${cleanKeyword}」，但命中 ${candidates.length} 位相近候选筛选官，请由 HR 明确指定。`
          }
        }

        return {
          ok: candidates.length === 1,
          exactMatches: [],
          candidates,
          uniqueScreener: candidates.length === 1 ? (candidates[0] ?? null) : null,
          ambiguous: false,
          errorCode: candidates.length === 1 ? null : 'BEISEN_WEB_PREFLIGHT_FAILED',
          remediation:
            candidates.length === 1
              ? null
              : `未在北森在职员工中找到筛选官「${cleanKeyword}」，请核对姓名。`
        }
      } catch (err) {
        const { error } = this.classifyAndApplyFailureStatus(err)
        return {
          ok: false,
          exactMatches: [],
          candidates: [],
          uniqueScreener: null,
          ambiguous: false,
          errorCode: error.code,
          remediation: error.remediation ?? error.message
        }
      }
    })
  }

  async getScreeningHistory(applyId: string): Promise<{
    ok: boolean
    applyId: string
    count: number
    items: Record<string, unknown>[]
    errorCode: BeisenPersonalWebErrorCode | string | null
    remediation: string | null
  }> {
    return this.withSerialLock(async () => {
      try {
        const session = await this.loadActiveSessionForProtocol()
        const res = await this.signedRequest(session, 'history', 'GET', {
          applyId: applyId.trim()
        })
        const items = this.extractHistoryItems(res.raw)
        return {
          ok: true,
          applyId: applyId.trim(),
          count: items.length,
          items,
          errorCode: null,
          remediation: null
        }
      } catch (err) {
        const { error } = this.classifyAndApplyFailureStatus(err)
        return {
          ok: false,
          applyId: applyId.trim(),
          count: 0,
          items: [],
          errorCode: error.code,
          remediation: error.remediation ?? error.message
        }
      }
    })
  }

  private extractHistoryItems(raw: unknown): Record<string, unknown>[] {
    const d = dataOf(raw)
    if (Array.isArray(d)) {
      return d.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    }
    if (d && typeof d === 'object') {
      const obj = d as Record<string, unknown>
      for (const key of ['Items', 'items', 'List', 'list', 'FilterResumes', 'filterResumes']) {
        if (Array.isArray(obj[key])) {
          return (obj[key] as unknown[]).filter(
            (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
          )
        }
      }
    }
    return []
  }

  private checkLedgerExistsSync(dedupeKey: string): {
    exists: boolean
    existingPath: string | null
  } {
    const fileName = `${dedupeKey}.json`
    const primaryPath = path.join(this.ledgerDir, fileName)
    if (fsSync.existsSync(primaryPath)) {
      return { exists: true, existingPath: primaryPath }
    }
    const legacyPath = path.join(this.legacyLedgerDir, fileName)
    if (fsSync.existsSync(legacyPath)) {
      return { exists: true, existingPath: legacyPath }
    }
    return { exists: false, existingPath: null }
  }

  private resolvePostscript(
    input: BeisenScreeningInput,
    operatorName: string | null
  ): string {
    if (input.filterPostscript !== undefined) {
      if (input.filterPostscript.length > MAX_FILTER_POSTSCRIPT_CHARS) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_PREFLIGHT_FAILED',
          `筛选附言长度超出上限（最大 ${MAX_FILTER_POSTSCRIPT_CHARS} 字）。`
        )
      }
      return input.filterPostscript
    }
    if (input.useDefaultAgentPostscript === false) {
      return ''
    }
    return buildDefaultAgentPostscript(operatorName)
  }

  private buildValidatedPayload(
    preflightData: unknown,
    pageData: unknown,
    scope: BeisenScreeningScope
  ): { payload: Record<string, unknown>; templateCode: string } {
    const pageObj =
      pageData && typeof pageData === 'object' ? (pageData as Record<string, unknown>) : {}
    if (pageObj.IsAutoNextPhase === true) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED',
        '北森表单元数据返回 IsAutoNextPhase=true（会触发自动推进阶段），已立即中止发起业务筛选。',
        '请 HR 在北森界面核对该职位流程配置后再决定是否手工推进。'
      )
    }

    const preflightObj =
      preflightData && typeof preflightData === 'object'
        ? (preflightData as Record<string, unknown>)
        : {}
    const candidates = preflightObj.Applicants
    if (
      !Array.isArray(candidates) ||
      candidates.length !== 1 ||
      !sameBeisenGuid(
        (candidates[0] as Record<string, unknown> | undefined)?.ApplyId,
        scope.applyId
      ) ||
      !sameBeisenGuid(
        (candidates[0] as Record<string, unknown> | undefined)?.ApplicantId,
        scope.applicantId
      )
    ) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        'FilterResumeCheck 预检未返回唯一匹配的申请候选人条目。'
      )
    }

    const sendContents = pageObj.SendContents
    const hasStandardResume =
      Array.isArray(sendContents) &&
      sendContents.some((item) => {
        const row = item as Record<string, unknown>
        return String(row?.ContentId) === '2' && String(row?.ContentName) === '标准简历'
      })
    if (!hasStandardResume) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        'FilterResumePageDataV2 未确认「标准简历（ContentId=2）」选项可用，已中止。'
      )
    }

    const templates = Array.isArray(pageObj.MessageTemplates)
      ? (pageObj.MessageTemplates as Array<Record<string, unknown>>)
      : []
    const selectedCode = String(pageObj.SelectedTemplateCode ?? '')
    const template = templates.find((t) => String(t?.value ?? '') === selectedCode)
    if (!template) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        'FilterResumePageDataV2 未能从实时 MessageTemplates 匹配到 SelectedTemplateCode，禁止使用历史常量。'
      )
    }

    const languageType = Number(
      pageObj.SelectedTemplateLanguage ?? template.LanguageType ?? 0
    )
    const payload: Record<string, unknown> = {
      FilterUserIds: [scope.screenerUserId],
      FilterPostscript: scope.filterPostscript ?? '',
      SendContent: ['2'],
      ValidateDay: 1,
      SpecifyDays: '',
      CustomDate: null,
      MessageTemplate: {
        key: template.key,
        value: template.value,
        label: template.label,
        SelectedNoticeLanguageType: Number.isFinite(languageType) ? languageType : 0
      },
      Subject: '',
      NoticeContent: '',
      SmsContent: '',
      Candidates: candidates,
      ProjectId: '',
      IsHideStandardResume: false,
      CarbonCopyIds: [],
      NoticeMethod: [],
      TemplateIsExpend: false,
      CarbonCopyNoticeTemplateId: '',
      CarbonCopyNoticeSetting: [],
      CarbonCopyEmailNoticeTitle: '',
      CarbonCopyEmailNoticeContent: '',
      CarbonCopyNoticeLanguageType: 0,
      CarbonCopySMSNoticeContent: '',
      CarbonCopyShowNoticeDetail: false,
      IsViewTest: Boolean(pageObj.IsViewTest)
    }

    validateBeisenScreeningPayload(payload, scope)
    return { payload, templateCode: String(template.value) }
  }

  private async runPreflightUnlocked(
    input: BeisenScreeningInput
  ): Promise<{
    result: BeisenScreeningPreflightResult
    session: BeisenWebSessionFileData
  }> {
    const loadedSession = await this.loadActiveSessionForProtocol()
    const { session } = await this.refreshQuarkPolicy(loadedSession)
    const filterPostscript = this.resolvePostscript(input, session.identity.operatorName)
    const scope: BeisenScreeningScope = {
      tenantId: session.identity.tenantId!,
      operatorUserId: session.identity.operatorUserId!,
      applyId: input.applyId.trim().toLowerCase(),
      applicantId: input.applicantId.trim().toLowerCase(),
      processId: input.processId.trim().toLowerCase(),
      phaseId: input.phaseId.trim().toLowerCase(),
      jobCode: input.jobCode.trim(),
      screenerUserId: input.screenerUserId,
      screenerName: input.screenerName.trim(),
      authorizationRef: (input.authorizationRef || input.purpose || 'hr-preflight').trim(),
      filterPostscript
    }
    validateBeisenScreeningScope(scope)

    // 1. FilterResumeCheck
    const checkRes = await this.signedRequest(session, 'check', 'POST', {}, {
      Candidates: [{ ApplyId: scope.applyId, ApplicantId: scope.applicantId }]
    })

    // 2. FilterResumePageDataV2?deviceType=pc (enforces IsAutoNextPhase !== true)
    const pageRes = await this.signedRequest(
      checkRes.session,
      'page',
      'POST',
      { deviceType: 'pc' },
      {
        applyIds: [scope.applyId],
        processId: scope.processId,
        phaseId: scope.phaseId
      }
    )

    // 3. GetUsersByKeywordWithoutAuth — verify exact screener identity & guard against ambiguity
    const staffRes = await this.signedRequest(pageRes.session, 'staff', 'GET', {
      filters: scope.screenerName,
      isWithoutDisabled: true,
      isOnlyStaff: true,
      isWithoutUnconfirmed: false,
      isOnlyEnableUser: true,
      apiVersion: 2,
      app: 'Recruitment',
      processId: '',
      applyIds: ''
    })
    const candidates = this.extractScreenerCandidates(staffRes.raw)
    const exactIdMatches = candidates.filter(
      (c) => c.userId === scope.screenerUserId && c.name === scope.screenerName
    )
    if (exactIdMatches.length !== 1) {
      const sameNameMatches = candidates.filter((c) => c.name === scope.screenerName)
      if (sameNameMatches.length > 1) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_AMBIGUOUS_SCREENER',
          `检测到 ${sameNameMatches.length} 位同名筛选官「${scope.screenerName}」，请先明确消歧后再提交。`
        )
      }
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `筛选官核验未通过：未能唯一确认 ${scope.screenerName}（ID=${scope.screenerUserId}）。`
      )
    }

    const { payload, templateCode } = this.buildValidatedPayload(
      dataOf(checkRes.raw),
      dataOf(pageRes.raw),
      scope
    )

    const msgTpl = payload.MessageTemplate as Record<string, unknown>

    // 4. FilterResumeOfficerCheck
    const officerRes = await this.signedRequest(staffRes.session, 'officer', 'POST', {}, {
      OfficerIds: [scope.screenerUserId],
      MsgTemplateCode: msgTpl.value,
      MsgTemplateLanguage: msgTpl.SelectedNoticeLanguageType
    })

    // 5. GetFiltersByApplyId baseline
    const historyRes = await this.signedRequest(officerRes.session, 'history', 'GET', {
      applyId: scope.applyId
    })
    const historyItems = this.extractHistoryItems(historyRes.raw)
    const dedupeKey = computeScreeningDedupeKey(
      scope.tenantId,
      scope.applyId,
      scope.screenerUserId
    )
    const ledgerCheck = this.checkLedgerExistsSync(dedupeKey)

    return {
      session: historyRes.session,
      result: {
        ready: !ledgerCheck.exists,
        mode: 'preflight',
        scope,
        payload,
        preview: {
          applyId: scope.applyId,
          applicantId: scope.applicantId,
          jobCode: scope.jobCode,
          screenerUserId: scope.screenerUserId,
          screenerName: scope.screenerName,
          sendContent: ['2'],
          validityDays: 7,
          emailNotice: false,
          smsNotice: false,
          ccCount: 0,
          filterPostscript: scope.filterPostscript ?? '',
          templateCode,
          existingHistoryCount: historyItems.length,
          duplicateInLedger: ledgerCheck.exists
        },
        officerCheck: {
          businessCode: codeOf(officerRes.raw)
        },
        historyCount: historyItems.length
      }
    }
  }

  async preflightScreening(input: BeisenScreeningInput): Promise<BeisenScreeningPreflightResult> {
    return this.withSerialLock(async () => {
      try {
        const { result } = await this.runPreflightUnlocked(input)
        return result
      } catch (err) {
        const { error } = this.classifyAndApplyFailureStatus(err)
        throw error
      }
    })
  }

  async submitScreening(
    input: BeisenScreeningInput,
    options?: {
      openApiReadback?: (applyId: string) => Promise<{ verified: boolean; note: string }>
    }
  ): Promise<BeisenScreeningSubmitResult> {
    return this.withSerialLock(async () => {
      if (!input.authorizationRef?.trim() && !input.purpose?.trim()) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_PREFLIGHT_FAILED',
          '发起北森业务筛选必须提供 authorizationRef 或 purpose 说明业务授权来源。'
        )
      }

      try {
        // Re-run full live preflight immediately before single-shot submit
        const { result: preflight, session } = await this.runPreflightUnlocked(input)
        const { scope, payload } = preflight
        const dedupeKey = computeScreeningDedupeKey(
          scope.tenantId,
          scope.applyId,
          scope.screenerUserId
        )

        // Read-only check against legacy ledger dir to prevent duplicating historical submissions
        const legacyLedgerPath = path.join(this.legacyLedgerDir, `${dedupeKey}.json`)
        if (fsSync.existsSync(legacyLedgerPath)) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_DUPLICATE_BLOCKED',
            '历史防重账本已存在同一申请与筛选官的发起记录，禁止重复提交；请先回读核对。'
          )
        }

        await fs.mkdir(this.ledgerDir, { recursive: true, mode: 0o700 })
        await fs.chmod(this.ledgerDir, 0o700).catch(() => undefined)
        const ledgerPath = path.join(this.ledgerDir, `${dedupeKey}.json`)

        const oneShot = new BeisenOneShot(scope)
        const initialRecord: BeisenScreeningLedgerRecord = {
          operationId: randomUUID(),
          attemptedAt: new Date(this.nowFn()).toISOString(),
          tenantId: scope.tenantId,
          applyId: scope.applyId,
          screenerUserId: scope.screenerUserId,
          status: 'outcome_unknown',
          mode: 'dsh_beisen_web_protocol',
          maximumAttempts: 1
        }

        const submitOutcome = await oneShot.execute(payload, async () => {
          // Atomic O_EXCL lock BEFORE any network write (0600)
          try {
            const handle = await fs.open(ledgerPath, 'wx', 0o600)
            try {
              await handle.writeFile(`${JSON.stringify(initialRecord, null, 2)}\n`, 'utf8')
              await handle.sync().catch(() => undefined)
            } finally {
              await handle.close()
            }
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
              throw new BeisenWebProtocolError(
                'BEISEN_WEB_DUPLICATE_BLOCKED',
                '本地防重账本已存在该申请与筛选官的提交记录，禁止重复发起；如上次结果未知请先回读对账。'
              )
            }
            throw err
          }

          // Single-shot write to FilterResumeOperate (0 retry; timeout/error preserves outcome_unknown!)
          let createRes: { http: number; raw: unknown; session: BeisenWebSessionFileData }
          try {
            createRes = await this.signedRequest(session, 'create', 'POST', {}, payload)
          } catch (err) {
            if (err instanceof BeisenWebProtocolError) {
              if (err.code === 'BEISEN_WEB_AUTH_EXPIRED') {
                this.classifyAndApplyFailureStatus(err)
              }
              throw err
            }
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_OUTCOME_UNKNOWN',
              '发起业务筛选请求发生异常，已保留 outcome_unknown 防重记录，严禁重发，请先回读确认。'
            )
          }

          const receipt = safeReceiptSummary(createRes.raw)
          const completedRecord: BeisenScreeningLedgerRecord = {
            ...initialRecord,
            status: 'response_received',
            http: createRes.http,
            businessCode: receipt.businessCode,
            totalCount: receipt.totalCount,
            successCount: receipt.successCount,
            updatedAt: new Date(this.nowFn()).toISOString()
          }
          await writeJsonFileAtomically0600(ledgerPath, completedRecord)
          return { completedRecord, sessionAfterCreate: createRes.session }
        })

        // Dual-channel post-write readback (Web GetFiltersByApplyId + optional OpenAPI readback)
        let webHistoryAfterCount = preflight.historyCount
        try {
          const afterHistoryRes = await this.signedRequest(
            submitOutcome.sessionAfterCreate,
            'history',
            'GET',
            { applyId: scope.applyId }
          )
          webHistoryAfterCount = this.extractHistoryItems(afterHistoryRes.raw).length
        } catch {
          // Non-fatal readback failure; caller sees delta=0 and pending readback status
        }

        let openApiVerified: boolean | null = null
        let openApiNote: string | null = null
        if (options?.openApiReadback) {
          try {
            const oaRes = await options.openApiReadback(scope.applyId)
            openApiVerified = oaRes.verified
            openApiNote = oaRes.note
          } catch (err) {
            openApiVerified = false
            openApiNote = redactBeisenWebText(err instanceof Error ? err.message : String(err))
          }
        }

        const webDeltaCount = Math.max(0, webHistoryAfterCount - preflight.historyCount)
        const verified = webDeltaCount > 0 || openApiVerified === true

        return {
          ok: true,
          mode: 'submit',
          status: verified ? 'submitted_and_verified' : 'submitted_pending_readback',
          ledgerPath,
          receipt: submitOutcome.completedRecord,
          readback: {
            webHistoryBeforeCount: preflight.historyCount,
            webHistoryAfterCount,
            webDeltaCount,
            openApiVerified,
            openApiNote
          }
        }
      } catch (err) {
        const { error } = this.classifyAndApplyFailureStatus(err)
        throw error
      }
    })
  }

  /**
   * Controlled serial-locked signed request transport for Offer personal-web protocol operations.
   * Reuses the same 0600 session loader, RAM Quark policy cache, and status broadcaster.
   */
  async withControlledSerialLock<T>(
    fn: (context: {
      readonly session: BeisenWebSessionFileData
      readonly signedCall: (options: {
        routePath: string
        method?: 'GET' | 'POST'
        app?: 'Recruitment' | 'TenantBase'
        query?: Record<string, string | number | boolean>
        wireBody?: string
        contentType?: string
        allowNon2xx?: boolean
      }) => Promise<{ http: number; ok: boolean; raw: unknown; session: BeisenWebSessionFileData }>
    }) => Promise<T>,
    options?: { broadcastBusy?: boolean }
  ): Promise<T> {
    return this.withSerialLock(async () => {
      try {
        let activeSession = await this.loadActiveSessionForProtocol()
        const initialRefreshed = await this.refreshQuarkPolicy(activeSession)
        activeSession = initialRefreshed.session
        const signedCall = async (req: {
          routePath: string
          method?: 'GET' | 'POST'
          app?: 'Recruitment' | 'TenantBase'
          query?: Record<string, string | number | boolean>
          wireBody?: string
          contentType?: string
          allowNon2xx?: boolean
        }) => {
          const method = req.method ?? 'GET'
          const app = req.app ?? 'Recruitment'
          const refreshed = await this.refreshQuarkPolicy(activeSession)
          activeSession = refreshed.session

          const url = new URL(req.routePath, BEISEN_WEB_ORIGIN)
          for (const [k, v] of Object.entries(req.query ?? {})) {
            url.searchParams.set(k, String(v))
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

          const signature = signQuarkRequest({
            userid: activeSession.identity.operatorUserId!,
            tenantid: activeSession.identity.tenantId!,
            tablePatch: refreshed.policy,
            uri: url.pathname,
            search: url.searchParams,
            body: req.wireBody,
            rule: activeSession.quarkRuntimeCheck.rule,
            hookOverride: activeSession.quarkRuntimeCheck.hookOverride
          })
          url.searchParams.set('quark_s', signature)

          const res = await this.executeRawHttp(activeSession, url, method, undefined, {
            rawWireBody: req.wireBody,
            contentType: req.contentType,
            allowNon2xx: req.allowNon2xx
          })
          activeSession = res.session

          const nowIso = new Date(this.nowFn()).toISOString()
          this.updateStatus({
            state: 'online',
            verified: true,
            tenantId: activeSession.identity.tenantId,
            operatorUserId: activeSession.identity.operatorUserId,
            operatorName: activeSession.identity.operatorName,
            cookieCount: activeSession.cookies.length,
            lastSyncedAt: activeSession.updatedAt,
            lastVerifiedAt: nowIso,
            errorCode: null,
            remediation: null
          })
          return res
        }

        return await fn({ session: activeSession, signedCall })
      } catch (err) {
        const { error } = this.classifyAndApplyFailureStatus(err)
        throw error
      }
    }, options)
  }
}

import { createHash } from 'node:crypto'
import type { BrowserSessionSnapshot, PlatformId } from '../../shared/types.js'

type BrowserSessionCookie = BrowserSessionSnapshot['cookies'][number]

export interface AutoReloginCandidateEvaluation {
  readonly allowAutoRelogin: boolean
  readonly reason:
    | 'eligible_new_core_cookie'
    | 'unsupported_platform'
    | 'not_session_expiry_only'
    | 'risk_evidence_present'
    | 'not_logged_in_workbench_url'
    | 'missing_core_auth_cookie'
    | 'cookie_unchanged_vs_disk'
    | 'already_attempted_cookie_hash'
  readonly newCookieHash: string | null
  readonly diskCookieHash: string | null
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function extractCookieValueFromList(
  cookies: readonly BrowserSessionCookie[] | undefined,
  cookieName: string
): string | null {
  if (!Array.isArray(cookies)) return null
  for (const c of cookies) {
    if (!c || typeof c.name !== 'string' || typeof c.value !== 'string') continue
    if (c.name.trim() === cookieName && c.value.trim().length > 0) {
      return c.value.trim()
    }
  }
  return null
}

function extractCookieValueFromHeaderString(cookieHeader: string, cookieName: string): string | null {
  if (!cookieHeader) return null
  const parts = cookieHeader.split(';')
  for (const part of parts) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const k = part.slice(0, eqIdx).trim()
    if (k === cookieName) {
      const val = part.slice(eqIdx + 1).trim()
      return val.length > 0 ? val : null
    }
  }
  return null
}

export function extractCoreAuthCookieHashFromSnapshot(
  platform: PlatformId,
  snapshot?: BrowserSessionSnapshot | null
): string | null {
  if (!snapshot || !Array.isArray(snapshot.cookies) || snapshot.cookies.length === 0) return null
  if (platform === 'boss') {
    const wt2 = extractCookieValueFromList(snapshot.cookies, 'wt2')
    return wt2 ? sha256Hex(`boss:wt2:${wt2}`) : null
  }
  if (platform === 'zhilian') {
    const at = extractCookieValueFromList(snapshot.cookies, 'at')
    return at ? sha256Hex(`zhilian:at:${at}`) : null
  }
  return null
}

export function extractCoreAuthCookieHashFromDiskSession(
  platform: PlatformId,
  diskSessionObj: Record<string, unknown> | null | undefined
): string | null {
  if (!diskSessionObj) return null
  const coreName = platform === 'boss' ? 'wt2' : platform === 'zhilian' ? 'at' : null
  if (!coreName) return null

  const cookieHeader =
    typeof diskSessionObj.cookie === 'string'
      ? diskSessionObj.cookie
      : typeof diskSessionObj.cookieHeader === 'string'
        ? diskSessionObj.cookieHeader
        : ''
  const fromHeader = extractCookieValueFromHeaderString(cookieHeader, coreName)
  if (fromHeader) {
    return sha256Hex(`${platform}:${coreName}:${fromHeader}`)
  }

  const cookiesArr = Array.isArray(diskSessionObj.cookies)
    ? (diskSessionObj.cookies as BrowserSessionCookie[])
    : undefined
  const fromArr = extractCookieValueFromList(cookiesArr, coreName)
  if (fromArr) {
    return sha256Hex(`${platform}:${coreName}:${fromArr}`)
  }

  return null
}

/**
 * Verifies the browser snapshot comes from an actual logged-in recruiter workbench page
 * (not a login / QR / verification / error page).
 */
export function isLoggedInWorkbenchUrlForAutoRelogin(
  platform: PlatformId,
  url?: string | null
): boolean {
  const clean = typeof url === 'string' ? url.trim() : ''
  if (!clean) return false
  let parsed: URL
  try {
    parsed = new URL(clean)
  } catch {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  const pathname = parsed.pathname.toLowerCase()
  const fullLower = clean.toLowerCase()

  // Explicitly reject login / QR / captcha / security verification / risk pages
  if (
    /\/(?:login|user\/login|passport|qrcode|verify|captcha|safe|risk|slider|security|error|403|404)\b/i.test(
      pathname
    ) ||
    /verify-slider|captcha|qrcode-login|passport\.zhaopin|login\.zhipin/i.test(fullLower)
  ) {
    return false
  }

  if (platform === 'boss') {
    if (!host.endsWith('zhipin.com')) return false
    return (
      pathname.startsWith('/web/boss') ||
      pathname.startsWith('/web/chat') ||
      pathname.startsWith('/web/geek') ||
      pathname.startsWith('/boss/')
    )
  }
  if (platform === 'zhilian') {
    if (!host.endsWith('zhaopin.com')) return false
    return (
      host.startsWith('rd6.') ||
      host.startsWith('rd5.') ||
      pathname.startsWith('/app/') ||
      pathname.startsWith('/resume/') ||
      pathname.startsWith('/im')
    )
  }
  return false
}

/**
 * Item #816 Fix C: Evaluates whether a `mode=auto` background browser snapshot captured on an
 * embedded workbench page should safely trigger a bounded 1-shot `auto-relogin-sync` recovery
 * for a pure session-expiry stop (`BOSS_SESSION_INVALID` / `ZHILIAN_SESSION_INVALID`).
 *
 * Strict safety invariants:
 * 1. ONLY `boss` (`wt2`) or `zhilian` (`at`).
 * 2. ONLY when `isSessionExpiryOnly === true` AND `riskEvidencePresent === false` (0 risk/captcha/probe-risk).
 * 3. ONLY when snapshot URL is a real logged-in workbench page (never a login/QR/verify page).
 * 4. ONLY when the new core auth cookie SHA-256 hash is STRICTLY DIFFERENT from disk `session.json`.
 * 5. Bounded 1-shot per `(slotKey, newCookieHash)`: an already-attempted cookie hash NEVER retries automatically.
 */
export function evaluateBackgroundAutoReloginCandidate(params: {
  platform: PlatformId
  isSessionExpiryOnly: boolean
  riskEvidencePresent: boolean
  snapshot?: BrowserSessionSnapshot | null
  diskSessionObj?: Record<string, unknown> | null
  attemptedCookieHashes?: ReadonlySet<string> | null
}): AutoReloginCandidateEvaluation {
  if (params.platform !== 'boss' && params.platform !== 'zhilian') {
    return {
      allowAutoRelogin: false,
      reason: 'unsupported_platform',
      newCookieHash: null,
      diskCookieHash: null
    }
  }
  if (!params.isSessionExpiryOnly) {
    return {
      allowAutoRelogin: false,
      reason: 'not_session_expiry_only',
      newCookieHash: null,
      diskCookieHash: null
    }
  }
  if (params.riskEvidencePresent) {
    return {
      allowAutoRelogin: false,
      reason: 'risk_evidence_present',
      newCookieHash: null,
      diskCookieHash: null
    }
  }
  if (!isLoggedInWorkbenchUrlForAutoRelogin(params.platform, params.snapshot?.url)) {
    return {
      allowAutoRelogin: false,
      reason: 'not_logged_in_workbench_url',
      newCookieHash: null,
      diskCookieHash: null
    }
  }
  const newCookieHash = extractCoreAuthCookieHashFromSnapshot(params.platform, params.snapshot)
  if (!newCookieHash) {
    return {
      allowAutoRelogin: false,
      reason: 'missing_core_auth_cookie',
      newCookieHash: null,
      diskCookieHash: null
    }
  }
  const diskCookieHash = extractCoreAuthCookieHashFromDiskSession(
    params.platform,
    params.diskSessionObj
  )
  if (diskCookieHash && diskCookieHash === newCookieHash) {
    return {
      allowAutoRelogin: false,
      reason: 'cookie_unchanged_vs_disk',
      newCookieHash,
      diskCookieHash
    }
  }
  if (params.attemptedCookieHashes?.has(newCookieHash)) {
    return {
      allowAutoRelogin: false,
      reason: 'already_attempted_cookie_hash',
      newCookieHash,
      diskCookieHash
    }
  }
  return {
    allowAutoRelogin: true,
    reason: 'eligible_new_core_cookie',
    newCookieHash,
    diskCookieHash
  }
}

export interface PausedSlotScheduleSkipDecision {
  readonly shouldSkip: boolean
  readonly reason: 'platform_muted' | 'already_alerted_paused_slot' | 'allow'
  readonly detail: string
}

/**
 * Knife 3: Zero-wakeup short-circuit check for scheduled turns targeting a platform/account
 * that is either explicitly muted by HR OR already in an alerted paused/stopped state with
 * no newer sync/recovery since the alert.
 */
export function evaluatePausedSlotScheduleSkip(params: {
  platform: PlatformId
  accountId: string
  isMuted: boolean
  slotState: string
  hasInterventionOrStop: boolean
  lastSyncedAtMs?: number | null
  lastAlertedAtMs?: number | null
}): PausedSlotScheduleSkipDecision {
  if (params.isMuted) {
    return {
      shouldSkip: true,
      reason: 'platform_muted',
      detail: `${params.platform}:${params.accountId} 已被 HR 静音，定时轮零唤醒静默跳过。`
    }
  }
  const isPausedState =
    params.hasInterventionOrStop ||
    params.slotState === 'intervention_required' ||
    params.slotState === 'logged_out'
  if (isPausedState && typeof params.lastAlertedAtMs === 'number' && params.lastAlertedAtMs > 0) {
    const syncedAfterAlert =
      typeof params.lastSyncedAtMs === 'number' &&
      Number.isFinite(params.lastSyncedAtMs) &&
      params.lastSyncedAtMs > params.lastAlertedAtMs
    if (!syncedAfterAlert) {
      return {
        shouldSkip: true,
        reason: 'already_alerted_paused_slot',
        detail: `${params.platform}:${params.accountId} 仍处于已告警的暂停态且无新登录/同步变化，本轮定时静默跳过（0 Token、0 重复告警）。`
      }
    }
  }
  return {
    shouldSkip: false,
    reason: 'allow',
    detail: 'allow'
  }
}

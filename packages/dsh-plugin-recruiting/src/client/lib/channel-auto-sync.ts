import { isChannelLockedStatus } from '../../shared/channels.js'
import type { ChannelDescriptor, ChannelSessionStatus, PlatformId } from '../../shared/types.js'

export { isChannelLockedStatus }

export interface WebviewNavigationEventLike {
  url?: string
  isMainFrame?: boolean
}

export interface AutoSyncWebviewTarget {
  src?: string
  getURL?: () => string
  getAttribute?: (name: string) => string | null
  addEventListener: (
    type: string,
    listener: (event: Event & WebviewNavigationEventLike) => void
  ) => void
  removeEventListener: (
    type: string,
    listener: (event: Event & WebviewNavigationEventLike) => void
  ) => void
}

export type AutoSyncAttemptOutcome = boolean | void | 'synced' | 'retry' | 'cooldown'

export interface AttachLiepinAutoSyncOptions {
  webview: AutoSyncWebviewTarget
  debounceMs?: number
  cooldownMs?: number
  retryDelaysMs?: readonly number[]
  now?: () => number
  canSync: () => boolean
  onTriggerSync: (url: string) => Promise<AutoSyncAttemptOutcome> | AutoSyncAttemptOutcome
}

export interface LiepinAutoSyncHandle {
  cancelPending: () => void
  markSynced?: (url?: string) => void
  dispose: () => void
}

export const DEFAULT_AUTO_SYNC_DEBOUNCE_MS = 800
export const DEFAULT_AUTO_SYNC_COOLDOWN_MS = 15_000
export const DEFAULT_AUTO_SYNC_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000]

const PLATFORM_DOMAIN_RULES: Readonly<
  Record<PlatformId, { root: string; loginHostRe: RegExp; loginSegmentRe: RegExp }>
> = {
  liepin: {
    root: 'liepin.com',
    loginHostRe: /^(?:passport|login|account)\.liepin\.com$/i,
    loginSegmentRe: /(^|\/)(?:login|passport|account|signin|qrcode)(\/|$)/i
  },
  boss: {
    root: 'zhipin.com',
    loginHostRe: /^(?:login|passport)\.zhipin\.com$/i,
    loginSegmentRe: /(^|\/)(?:web\/user|login|passport|signin|qrcode)(\/|$)/i
  },
  zhilian: {
    root: 'zhaopin.com',
    loginHostRe: /^(?:passport|login|i)\.zhaopin\.com$/i,
    loginSegmentRe: /(^|\/)(?:login|passport|signin|qrcode)(\/|$)/i
  },
  '51job': {
    root: '51job.com',
    loginHostRe: /^(?:login|passport)\.51job\.com$/i,
    loginSegmentRe: /(^|\/)(?:login|passport|signin|qrcode|MainLogin)(\/|$)/i
  }
}

export function isAutoSyncEligibleChannelUrl(
  platform: PlatformId,
  rawUrl: string | null | undefined
): boolean {
  if (!rawUrl) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }
  const rule = PLATFORM_DOMAIN_RULES[platform]
  const host = parsed.hostname.toLowerCase()
  if (host !== rule.root && !host.endsWith(`.${rule.root}`)) {
    return false
  }
  if (rule.loginHostRe.test(host)) {
    return false
  }
  if (rule.loginSegmentRe.test(parsed.pathname)) {
    return false
  }
  const hashPath = parsed.hash.replace(/^#!?/, '').split('?')[0] || ''
  if (hashPath && rule.loginSegmentRe.test(hashPath)) {
    return false
  }
  return true
}

/**
 * Determines whether a navigated Liepin URL is eligible for automatic one-way
 * read-only session snapshot sync.
 *
 * Accepts `*.liepin.com` pages (e.g. `lpt.liepin.com/recommend`, `lpt.liepin.com/`)
 * while excluding pure login/QR/passport/account pages so we do not spam sync
 * requests before the HR finishes scanning.
 */
export function isAutoSyncEligibleLiepinUrl(rawUrl: string | null | undefined): boolean {
  return isAutoSyncEligibleChannelUrl('liepin', rawUrl)
}

const AUTH_EXPIRED_INTERVENTION_CODE_RE =
  /(?:AUTH_EXPIRED|AUTH_REQUIRED|LOGIN_REQUIRED|LOGIN_EXPIRED|LOGIN_TOKEN_MISSING|SESSION_EXPIRED|SESSION_INVALID|SESSION_KICKED|COOKIE_EXPIRED|NOT_LOGGED_IN|LOGGED_OUT)/i

const AUTH_EXPIRED_INTERVENTION_REASON_RE =
  /登录(?:态)?(?:已)?失效|登录(?:态)?(?:已)?过期|重新登录|扫码登录|被踢下线/

export function isAuthExpiredChannelStatus(
  status?:
    | Pick<
        ChannelSessionStatus,
        'state' | 'interventionKind' | 'interventionCode' | 'interventionReason'
      >
    | null
): boolean {
  if (!status) return false
  if (status.state === 'logged_out') return true
  if (status.state === 'intervention_required') {
    const code = status.interventionCode?.trim() || ''
    const reason = status.interventionReason?.trim() || ''
    if (
      (code && AUTH_EXPIRED_INTERVENTION_CODE_RE.test(code)) ||
      (reason && AUTH_EXPIRED_INTERVENTION_REASON_RE.test(reason))
    ) {
      return true
    }
  }
  return false
}

/**
 * Resolves the initial URL a channel `<webview>` should navigate to on `dom-ready`.
 *
 * When status indicates the channel is logged out or auth-expired, opens `descriptor.loginUrl`
 * directly instead of navigating to a protected workbench route with stale cookies.
 * For BOSS (`platform === 'boss'`), also routes disk-hydrated unverified sessions
 * (`state === 'human_gui'` with empty `accountName` & `accountId`) through `loginUrl`
 * (`https://www.zhipin.com/web/user/`), which cleanly redirects to the workbench if cookies
 * are still valid or shows a clean QR login page if expired without any stale-session error toast.
 */
export function resolveChannelInitialUrl(
  descriptor: Pick<ChannelDescriptor, 'homeUrl' | 'loginUrl'> & { platform?: PlatformId },
  status?:
    | (Pick<
        ChannelSessionStatus,
        'state' | 'interventionKind' | 'interventionCode' | 'interventionReason'
      > & { accountName?: string | null; accountId?: string | null })
    | null,
  rememberedUrl?: string | null
): string {
  const fallbackUrl = rememberedUrl?.trim() || descriptor.homeUrl
  if (!status) {
    return fallbackUrl
  }
  if (isAuthExpiredChannelStatus(status)) {
    return descriptor.loginUrl || descriptor.homeUrl
  }
  if (
    descriptor.platform === 'boss' &&
    status.state === 'human_gui' &&
    !status.accountName?.trim() &&
    !status.accountId?.trim()
  ) {
    return descriptor.loginUrl || descriptor.homeUrl
  }
  return fallbackUrl
}

/**
 * Pure transition guard determining whether a mounted `<webview>` should auto-redirect
 * to `descriptor.loginUrl` after a live auth-expiration transition while sitting on a
 * non-login business route (e.g. BOSS `/web/chat/recommend`).
 */
export function shouldAutoRedirectWebviewToLogin(
  descriptor: Pick<ChannelDescriptor, 'platform' | 'loginUrl'>,
  prevStatus:
    | Pick<
        ChannelSessionStatus,
        'state' | 'interventionKind' | 'interventionCode' | 'interventionReason'
      >
    | null
    | undefined,
  nextStatus:
    | Pick<
        ChannelSessionStatus,
        'state' | 'interventionKind' | 'interventionCode' | 'interventionReason'
      >
    | null
    | undefined,
  currentWebviewUrl: string | null | undefined
): boolean {
  if (!descriptor.loginUrl || !currentWebviewUrl) return false
  const nextIsAuthExpired = isAuthExpiredChannelStatus(nextStatus)
  if (!nextIsAuthExpired) return false

  const prevIsAuthExpired = isAuthExpiredChannelStatus(prevStatus)
  const isNewAuthExpiredTransition =
    (!prevIsAuthExpired && nextIsAuthExpired) ||
    (nextStatus?.state === 'intervention_required' && prevStatus?.state !== 'intervention_required')
  if (!isNewAuthExpiredTransition) return false

  if (!isAutoSyncEligibleChannelUrl(descriptor.platform, currentWebviewUrl)) {
    return false
  }
  return (
    normalizeLiepinCooldownUrl(currentWebviewUrl) !==
    normalizeLiepinCooldownUrl(descriptor.loginUrl)
  )
}

export function normalizeLiepinCooldownUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const hashPath = parsed.hash.split('?')[0] || ''
    return `${parsed.origin.toLowerCase()}${parsed.pathname}${hashPath}`
  } catch {
    return rawUrl.trim()
  }
}

/**
 * Pure gate controlling whether browser navigation/load events may trigger background auto-sync.
 * Strictly returns `false` whenever the channel is AI-locked or an active session turn is running
 * so zero concurrent `sync-session` / `whoami` traffic can ever collide with AI protocol tools.
 */
export function shouldTriggerAutoSync(
  status:
    | Pick<ChannelSessionStatus, 'state' | 'officialViewLocked' | 'sessionTurnActive'>
    | null
    | undefined
): boolean {
  if (!status) return true
  return !isChannelLockedStatus(status)
}

export function isSilentAutoSyncError(err: unknown): boolean {
  const errObj = err as { code?: unknown; message?: unknown } | null | undefined
  const code = typeof errObj?.code === 'string' ? errObj.code : ''
  const message = typeof errObj?.message === 'string' ? errObj.message : ''
  if (
    code === 'LIEPIN_COOKIES_INCOMPLETE' ||
    code === 'BOSS_COOKIES_INCOMPLETE' ||
    code === 'ZHILIAN_COOKIES_INCOMPLETE' ||
    code === '51JOB_COOKIES_INCOMPLETE' ||
    code === 'FIFTYONEJOB_LOGIN_REQUIRED' ||
    code === 'FIFTYONEJOB_LOGIN_IDENTITY_UNVERIFIED' ||
    code === 'CHANNEL_NOT_LOGGED_IN' ||
    code === 'CHANNEL_BUSY_AI_RUNNING' ||
    code === 'CHANNEL_LOCKED_BY_AI_SESSION' ||
    code === 'LIEPIN_AUTH_EXPIRED' ||
    code === 'AUTH_REQUIRED'
  ) {
    return true
  }
  return /缺少(?:猎聘|BOSS直聘|智联招聘|前程无忧).*?(?:登录态|核心 Cookie)|缺少非 HttpOnly|未登录|AI 正在托管中|AI 会话正在托管操作/i.test(
    message
  )
}

const TRANSPORT_AUTO_SYNC_CODE_RE =
  /^(?:[A-Z0-9_]+_(?:TRANSPORT|NETWORK|RESPONSE)_FAILED|CLI_TIMEOUT|TIMEOUT_ERR|NETWORK_ERROR|FETCH_FAILED|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|LIEPIN_SSO_BOOTSTRAP_FAILED)$/i

const TRANSPORT_AUTO_SYNC_MSG_RE =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|CLI_TIMEOUT|TIMEOUT_ERR|ACCOUNT_BUSY|TRANSPORT_FAILED|NETWORK_FAILED|TimeoutError)\b|fetch failed|network error|timed?\s*out|网络(?:异常|错误|超时)|请求超时|代理/i

export function isTransportAutoSyncError(errOrWarning: unknown): boolean {
  const obj = errOrWarning as { code?: unknown; errorCode?: unknown; message?: unknown } | null | undefined
  const code =
    typeof obj?.code === 'string'
      ? obj.code.trim()
      : typeof obj?.errorCode === 'string'
        ? obj.errorCode.trim()
        : ''
  if (code && TRANSPORT_AUTO_SYNC_CODE_RE.test(code)) {
    return true
  }
  const message = typeof obj?.message === 'string' ? obj.message : ''
  return Boolean(message && TRANSPORT_AUTO_SYNC_MSG_RE.test(message))
}

export function formatSyncTimeHms(isoString: string | null | undefined): string | null {
  if (!isoString) return null
  const date = new Date(isoString)
  if (Number.isNaN(date.getTime())) return null
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export interface LiepinSyncStatusDisplay {
  synced: boolean
  text: string
  title: string
}

export function formatChannelSyncStatus(
  platform: PlatformId,
  status: ChannelSessionStatus | undefined,
  syncing: boolean,
  autoSyncHint?: string | null
): LiepinSyncStatusDisplay {
  const defaultAccountName =
    platform === 'boss'
      ? 'BOSS账号'
      : platform === 'zhilian'
        ? '智联账号'
        : platform === '51job'
          ? '51job账号'
          : '猎聘账号'
  if (syncing) {
    return {
      synced: false,
      text: '单向同步中…',
      title: '正在严格单向读取浏览器 Cookie + UA 写入 0600 会话文件'
    }
  }
  if (status?.workspaceWarning) {
    const isProtectiveCooldown =
      Boolean(status.workspaceWarning.isProtectiveCooldown) ||
      /^(?:LIEPIN_SAFETY_BUDGET_REACHED|LIEPIN_TRANSPORT_COOLDOWN)$/i.test(
        status.workspaceWarning.code
      )
    if (isProtectiveCooldown) {
      const until = status.workspaceWarning.cooldownUntil || status.safetyCooldownUntil
      const text = until ? `防封冷静保护中 · 至 ${until}` : '防封冷静保护中'
      return {
        synced: false,
        text,
        title: status.workspaceWarning.message || text
      }
    }
    if (status.workspaceWarning.code.trim().toUpperCase() === 'MULTI_DEVICE_COLLISION_SUSPECTED') {
      const text = '碰撞预警 · 待核查'
      return {
        synced: false,
        text,
        title: status.workspaceWarning.message || text
      }
    }
    const isStopPause =
      Boolean(status.workspaceWarning.canClearStop) ||
      /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD/i.test(
        status.workspaceWarning.code
      )
    const text = isStopPause
      ? '安全暂停 · 待确认恢复'
      : `配置待处理 · ${status.workspaceWarning.code}`
    return {
      synced: false,
      text,
      title: status.workspaceWarning.message || text
    }
  }
  if (status?.lastSyncedAt && status.state !== 'logged_out') {
    const accountLabel = status.accountName?.trim() || status.accountId?.trim() || defaultAccountName
    const timeLabel = formatSyncTimeHms(status.lastSyncedAt)
    const text = timeLabel ? `已同步 · ${accountLabel} · ${timeLabel}` : `已同步 · ${accountLabel}`
    const extraParts = [
      status.quotaSummary?.rawSummary ? `配额：${status.quotaSummary.rawSummary}` : null,
      autoSyncHint ? `提示：${autoSyncHint}` : null
    ].filter(Boolean)
    return {
      synced: true,
      text,
      title: extraParts.length > 0 ? `${text}（${extraParts.join('；')}）` : text
    }
  }
  const fallbackText = '未同步 / 请扫码后自动同步'
  const trimmedHint = autoSyncHint?.trim() || ''
  if (trimmedHint) {
    return {
      synced: false,
      text: `同步异常 · ${trimmedHint}`,
      title: `${fallbackText}（${trimmedHint}）`
    }
  }
  return {
    synced: false,
    text: fallbackText,
    title: fallbackText
  }
}

export function formatLiepinSyncStatus(
  status: ChannelSessionStatus | undefined,
  syncing: boolean,
  autoSyncHint?: string | null
): LiepinSyncStatusDisplay {
  return formatChannelSyncStatus('liepin', status, syncing, autoSyncHint)
}

function readLiveWebviewUrl(webview: AutoSyncWebviewTarget): string {
  if (typeof webview.getURL !== 'function') return ''
  try {
    const current = webview.getURL()
    return typeof current === 'string' ? current.trim() : ''
  } catch {
    return ''
  }
}

function resolveWebviewUrl(
  webview: AutoSyncWebviewTarget,
  event?: WebviewNavigationEventLike
): string {
  if (typeof event?.url === 'string' && event.url.trim().length > 0) {
    return event.url.trim()
  }
  const live = readLiveWebviewUrl(webview)
  if (live) return live
  const attrSrc = webview.getAttribute?.('src')
  if (typeof attrSrc === 'string' && attrSrc.trim().length > 0) {
    return attrSrc.trim()
  }
  return typeof webview.src === 'string' ? webview.src.trim() : ''
}

export interface AttachChannelAutoSyncOptions extends AttachLiepinAutoSyncOptions {
  platform: PlatformId
}

/**
 * Attaches debounced, cooldown-protected automatic one-way sync listeners
 * (`did-finish-load`, `did-navigate`, `did-navigate-in-page`) to a platform `<webview>`.
 * Always call `dispose()` on unmount to remove listeners and cancel pending timers.
 */
export function attachChannelWebviewAutoSync(
  options: AttachChannelAutoSyncOptions
): LiepinAutoSyncHandle {
  const {
    platform,
    webview,
    debounceMs = DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
    cooldownMs = DEFAULT_AUTO_SYNC_COOLDOWN_MS,
    retryDelaysMs = DEFAULT_AUTO_SYNC_RETRY_DELAYS_MS,
    now = () => Date.now(),
    canSync,
    onTriggerSync
  } = options

  let disposed = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let navigationGeneration = 0
  let inFlight = false
  let activeUrlKey: string | null = null
  const lastSyncAttemptByUrl = new Map<string, number>()

  const cancelPending = () => {
    navigationGeneration += 1
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const markSynced = (url?: string) => {
    cancelPending()
    const target = url?.trim() || readLiveWebviewUrl(webview)
    if (target && isAutoSyncEligibleChannelUrl(platform, target)) {
      lastSyncAttemptByUrl.set(normalizeLiepinCooldownUrl(target), now())
    }
  }

  const scheduleRetry = (targetUrl: string, generation: number, retryIndex: number) => {
    if (disposed || generation !== navigationGeneration) return
    if (retryIndex >= retryDelaysMs.length) return
    if (!canSync()) return

    const delayMs = retryDelaysMs[retryIndex]
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (disposed || generation !== navigationGeneration) return
      if (!canSync()) {
        cancelPending()
        return
      }
      const liveUrl = readLiveWebviewUrl(webview)
      const latestUrl = liveUrl && !liveUrl.startsWith('about:') ? liveUrl : targetUrl
      if (!isAutoSyncEligibleChannelUrl(platform, latestUrl)) {
        cancelPending()
        return
      }
      if (normalizeLiepinCooldownUrl(latestUrl) !== normalizeLiepinCooldownUrl(targetUrl)) {
        return
      }
      void runSyncAttempt(latestUrl, generation, retryIndex + 1)
    }, delayMs)
  }

  const runSyncAttempt = async (
    targetUrl: string,
    generation: number,
    retryIndex: number
  ): Promise<void> => {
    if (disposed || generation !== navigationGeneration) return
    if (!canSync()) {
      cancelPending()
      return
    }

    const latestKey = normalizeLiepinCooldownUrl(targetUrl)
    const latestAt = lastSyncAttemptByUrl.get(latestKey)
    const triggerTime = now()
    if (latestAt !== undefined && triggerTime - latestAt < cooldownMs) {
      return
    }

    inFlight = true
    activeUrlKey = latestKey
    let outcome: 'synced' | 'retry' | 'cooldown' = 'retry'
    try {
      const result = await onTriggerSync(targetUrl)
      if (result === 'cooldown') {
        outcome = 'cooldown'
      } else if (result === 'retry' || result === false) {
        outcome = 'retry'
      } else {
        outcome = 'synced'
      }
    } catch (err) {
      outcome = isTransportAutoSyncError(err) ? 'cooldown' : 'retry'
    } finally {
      inFlight = false
      activeUrlKey = null
    }

    if (disposed || generation !== navigationGeneration) return

    if (outcome === 'synced' || outcome === 'cooldown') {
      lastSyncAttemptByUrl.set(latestKey, now())
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      return
    }

    // Do NOT record same-URL cooldown on incomplete-cookie / logged-out state;
    // schedule bounded retries in case the SPA writes auth cookies shortly after load.
    scheduleRetry(targetUrl, generation, retryIndex)
  }

  const scheduleSyncForEvent = (event?: Event & WebviewNavigationEventLike) => {
    if (disposed) return
    if (event && event.isMainFrame === false) return
    if (!canSync()) {
      cancelPending()
      return
    }

    const url = resolveWebviewUrl(webview, event)
    if (!isAutoSyncEligibleChannelUrl(platform, url)) {
      cancelPending()
      return
    }

    const cooldownKey = normalizeLiepinCooldownUrl(url)
    const lastAt = lastSyncAttemptByUrl.get(cooldownKey)
    if (lastAt !== undefined && now() - lastAt < cooldownMs) {
      return
    }
    if (inFlight && activeUrlKey === cooldownKey) {
      return
    }

    cancelPending()
    const currentGen = navigationGeneration
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (disposed || currentGen !== navigationGeneration) return
      if (!canSync()) return

      const liveUrl = readLiveWebviewUrl(webview)
      const latestUrl = liveUrl && !liveUrl.startsWith('about:') ? liveUrl : url
      if (!isAutoSyncEligibleChannelUrl(platform, latestUrl)) return

      void runSyncAttempt(latestUrl, currentGen, 0)
    }, debounceMs)
  }

  const onDidFinishLoad = (event: Event & WebviewNavigationEventLike) => {
    scheduleSyncForEvent(event)
  }
  const onDidNavigate = (event: Event & WebviewNavigationEventLike) => {
    scheduleSyncForEvent(event)
  }
  const onDidNavigateInPage = (event: Event & WebviewNavigationEventLike) => {
    scheduleSyncForEvent(event)
  }

  webview.addEventListener('did-finish-load', onDidFinishLoad)
  webview.addEventListener('did-navigate', onDidNavigate)
  webview.addEventListener('did-navigate-in-page', onDidNavigateInPage)

  return {
    cancelPending,
    markSynced,
    dispose: () => {
      if (disposed) return
      disposed = true
      cancelPending()
      webview.removeEventListener('did-finish-load', onDidFinishLoad)
      webview.removeEventListener('did-navigate', onDidNavigate)
      webview.removeEventListener('did-navigate-in-page', onDidNavigateInPage)
    }
  }
}

export function attachLiepinWebviewAutoSync(
  options: AttachLiepinAutoSyncOptions
): LiepinAutoSyncHandle {
  return attachChannelWebviewAutoSync({ ...options, platform: 'liepin' })
}

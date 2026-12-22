import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Home,
  Lock,
  LogIn,
  PhoneCall,
  RefreshCw,
  ShieldAlert,
  X
} from 'lucide-react'
import { BEISEN_CHANNEL_DESCRIPTOR } from '../../shared/channels.js'
import type {
  BeisenOpenApiHealthDetail,
  BeisenOpenApiHealthState,
  BeisenOpenApiMode,
  BeisenPersonalWebStatus,
  BeisenPhoneCounts,
  BeisenPhoneUpdateSsePayload,
  BeisenStatusSsePayload
} from '../../shared/types.js'
import {
  attachBrowserTabUrlMemory,
  clearRememberedBrowserUrl,
  loadRememberedBrowserUrl
} from '../lib/browser-tab-url-memory.js'
import {
  DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  DEFAULT_AUTO_SYNC_RETRY_DELAYS_MS,
  formatSyncTimeHms,
  normalizeLiepinCooldownUrl,
  type WebviewNavigationEventLike
} from '../lib/channel-auto-sync.js'
import {
  useEmbeddedFullWidth,
  useWebviewZoomFactor
} from '../lib/embedded-viewport-controls.js'
import {
  parseBeisenPhoneSnapshotSsePayload,
  parseBeisenPhoneUpdateSsePayload,
  parseBeisenStatusSsePayload,
  type DesktopBrowserBridge,
  type RecruitingApiClient
} from '../types.js'
import { BeisenAiPhoneView } from './BeisenAiPhoneView.js'
import {
  EMPTY_MULTI_PAGE_NAV_STATE,
  MultiPageWebviewStack,
  WebviewNavControls,
  type MultiPageNavState,
  type MultiPageWebviewHandle,
  type WebviewElementLike
} from './MultiPageWebviewStack.js'

interface BeisenAutoSyncHandle {
  cancelPending: () => void
  markSynced: (url?: string) => void
  dispose: () => void
}

export interface BeisenBrowserTabProps {
  apiClient: RecruitingApiClient
  browserBridge?: DesktopBrowserBridge | null
  isActive?: boolean
  initialStatus?: BeisenPersonalWebStatus | null
  initialSubView?: 'web' | 'phone'
  /** Optional imperative sub-view switch trigger (e.g. from HR User Guide direct CTA). */
  targetSubView?: 'web' | 'phone' | null
  targetSubViewNonce?: number
  initialPhoneCallingCount?: number
  initialWebCandidateHint?: {
    candidateName: string
    applyId: string | null
    jobTitle: string | null
  } | null
  onBeisenStatusChanged?: (payload: BeisenStatusSsePayload) => void
  headerAction?: ReactNode
}

const BEISEN_LOGIN_HOST_RE = /^(?:login|passport|sso|auth|account)\.italent\.cn$/i
const BEISEN_LOGIN_SEGMENT_RE = /(^|\/)(?:login|signin|passport|sso|oauth|auth|qrcode|errors)(\/|$)/i

/**
 * Determines whether a navigated Beisen URL is eligible for automatic one-way
 * read-only session snapshot sync (`cloud.italent.cn` / `*.italent.cn` non-login pages).
 */
export function isAutoSyncEligibleBeisenUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== 'italent.cn' && !host.endsWith('.italent.cn')) {
    return false
  }
  if (BEISEN_LOGIN_HOST_RE.test(host)) {
    return false
  }
  if (BEISEN_LOGIN_SEGMENT_RE.test(parsed.pathname)) {
    return false
  }
  const hashPath = parsed.hash.replace(/^#!?/, '').split('?')[0] || ''
  if (hashPath && BEISEN_LOGIN_SEGMENT_RE.test(hashPath)) {
    return false
  }
  return true
}

export function isSilentBeisenAutoSyncError(err: unknown): boolean {
  const errObj = err as { code?: unknown; message?: unknown } | null | undefined
  const code = typeof errObj?.code === 'string' ? errObj.code : ''
  const message = typeof errObj?.message === 'string' ? errObj.message : ''
  if (
    code === 'BEISEN_WEB_AUTH_EXPIRED' ||
    code === 'BEISEN_WEB_NOT_LOGGED_IN' ||
    code === 'BEISEN_WEB_COOKIES_INCOMPLETE' ||
    code === 'BEISEN_WEB_BUSY' ||
    code === 'AUTH_REQUIRED'
  ) {
    return true
  }
  return /未登录|登录态|缺少.*?Cookie|正在执行|请先登录/i.test(message)
}

export function beisenStateBadgeLabel(status: BeisenPersonalWebStatus | null | undefined): string {
  if (status?.busy) return '协议执行中'
  if (status?.state === 'online' && status.verified) return '已验明在线'
  if (status?.state === 'quark_drift') return '签名策略漂移'
  if (status?.state === 'expired') return '登录已过期'
  if (status?.state === 'online' && !status.verified) return '待在线验明'
  return '未登录'
}

export interface BeisenSyncStatusDisplay {
  synced: boolean
  text: string
  title: string
}

export function formatBeisenSyncStatus(
  status: BeisenPersonalWebStatus | null | undefined,
  syncing: boolean,
  autoSyncHint?: string | null
): BeisenSyncStatusDisplay {
  if (syncing) {
    return {
      synced: false,
      text: '同步并校验中…',
      title: '正在严格单向读取 italent.cn 会话快照并实时探活 Quark 签名校验'
    }
  }
  if (status?.busy) {
    return {
      synced: false,
      text: '私有协议执行中…',
      title: '正在串行执行北森业务筛选私有协议，完成后自动解除页面锁定'
    }
  }
  if (status?.state === 'online' && status.verified) {
    const identityLabel =
      status.operatorName?.trim() ||
      (status.operatorUserId ? `操作人 #${status.operatorUserId}` : '已验明北森账号')
    const timeLabel = formatSyncTimeHms(status.lastVerifiedAt ?? status.lastSyncedAt)
    const text = timeLabel ? `已验明 · ${identityLabel} · ${timeLabel}` : `已验明 · ${identityLabel}`
    return {
      synced: true,
      text,
      title: status.tenantId ? `${text}（租户 ${status.tenantId}）` : text
    }
  }
  if (status?.state === 'quark_drift') {
    const text = '签名策略漂移 · 已安全熔断'
    return {
      synced: false,
      text,
      title: status.remediation || text
    }
  }
  if (status?.state === 'expired') {
    const text = '会话已过期 · 请重新登录'
    return {
      synced: false,
      text,
      title: status.remediation || text
    }
  }
  const trimmedHint = autoSyncHint?.trim() || ''
  if (trimmedHint) {
    return {
      synced: false,
      text: `校验提示 · ${trimmedHint}`,
      title: trimmedHint
    }
  }
  const fallback = '未验明 / 请登录北森后自动同步'
  return {
    synced: false,
    text: fallback,
    title: fallback
  }
}

function readLiveWebviewUrl(webview: WebviewElementLike): string {
  if (typeof webview.getURL !== 'function') return ''
  try {
    const current = webview.getURL()
    return typeof current === 'string' ? current.trim() : ''
  } catch {
    return ''
  }
}

function resolveWebviewUrl(
  webview: WebviewElementLike,
  event?: WebviewNavigationEventLike
): string {
  if (typeof event?.url === 'string' && event.url.trim().length > 0) {
    return event.url.trim()
  }
  const live = readLiveWebviewUrl(webview)
  if (live) return live
  const attrSrc = webview.getAttribute('src')
  if (typeof attrSrc === 'string' && attrSrc.trim().length > 0) {
    return attrSrc.trim()
  }
  return typeof webview.src === 'string' ? webview.src.trim() : ''
}

function attachBeisenWebviewAutoSync(options: {
  webview: WebviewElementLike
  debounceMs?: number
  cooldownMs?: number
  retryDelaysMs?: readonly number[]
  canSync: () => boolean
  onTriggerSync: () => Promise<boolean>
}): BeisenAutoSyncHandle {
  const {
    webview,
    debounceMs = DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
    cooldownMs = DEFAULT_AUTO_SYNC_COOLDOWN_MS,
    retryDelaysMs = DEFAULT_AUTO_SYNC_RETRY_DELAYS_MS,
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
    if (target && isAutoSyncEligibleBeisenUrl(target)) {
      lastSyncAttemptByUrl.set(normalizeLiepinCooldownUrl(target), Date.now())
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
      if (!isAutoSyncEligibleBeisenUrl(latestUrl)) {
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
    if (latestAt !== undefined && Date.now() - latestAt < cooldownMs) {
      return
    }

    inFlight = true
    activeUrlKey = latestKey
    let succeeded = false
    try {
      succeeded = await onTriggerSync()
    } catch {
      succeeded = false
    } finally {
      inFlight = false
      activeUrlKey = null
    }

    if (disposed || generation !== navigationGeneration) return

    if (succeeded) {
      lastSyncAttemptByUrl.set(latestKey, Date.now())
      if (retryTimer !== null) {
        clearTimeout(retryTimer)
        retryTimer = null
      }
      return
    }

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
    if (!isAutoSyncEligibleBeisenUrl(url)) {
      cancelPending()
      return
    }

    const cooldownKey = normalizeLiepinCooldownUrl(url)
    const lastAt = lastSyncAttemptByUrl.get(cooldownKey)
    if (lastAt !== undefined && Date.now() - lastAt < cooldownMs) {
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
      if (!isAutoSyncEligibleBeisenUrl(latestUrl)) return

      void runSyncAttempt(latestUrl, currentGen, 0)
    }, debounceMs)
  }

  const listener = (ev: Event) => {
    scheduleSyncForEvent(ev as Event & WebviewNavigationEventLike)
  }

  webview.addEventListener('did-finish-load', listener)
  webview.addEventListener('did-navigate', listener)
  webview.addEventListener('did-navigate-in-page', listener)

  return {
    cancelPending,
    markSynced,
    dispose: () => {
      if (disposed) return
      disposed = true
      cancelPending()
      webview.removeEventListener('did-finish-load', listener)
      webview.removeEventListener('did-navigate', listener)
      webview.removeEventListener('did-navigate-in-page', listener)
    }
  }
}

export function BeisenBrowserTab({
  apiClient,
  browserBridge,
  isActive = true,
  initialStatus = null,
  initialSubView = 'web',
  targetSubView = null,
  targetSubViewNonce = 0,
  initialPhoneCallingCount = 0,
  initialWebCandidateHint = null,
  onBeisenStatusChanged,
  headerAction
}: BeisenBrowserTabProps) {
  const descriptor = BEISEN_CHANNEL_DESCRIPTOR
  const [subView, setSubView] = useState<'web' | 'phone'>(initialSubView)
  useEffect(() => {
    if (!targetSubViewNonce || !targetSubView) return
    setSubView(targetSubView)
  }, [targetSubView, targetSubViewNonce])
  const [phoneCallingCount, setPhoneCallingCount] = useState<number>(initialPhoneCallingCount)
  const [latestPhoneEvent, setLatestPhoneEvent] = useState<BeisenPhoneUpdateSsePayload | null>(null)
  const [webCandidateHint, setWebCandidateHint] = useState<{
    candidateName: string
    applyId: string | null
    jobTitle: string | null
  } | null>(initialWebCandidateHint)
  const [copiedApplyId, setCopiedApplyId] = useState(false)
  const [personalWeb, setPersonalWeb] = useState<BeisenPersonalWebStatus | null>(initialStatus)
  const [openApiConfigured, setOpenApiConfigured] = useState<boolean>(false)
  const [syncing, setSyncing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [autoSyncHint, setAutoSyncHint] = useState<string | null>(null)
  const [sseDegraded, setSseDegraded] = useState(false)
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [navState, setNavState] = useState<MultiPageNavState>(EMPTY_MULTI_PAGE_NAV_STATE)
  const { zoomFactor, cycleZoom } = useWebviewZoomFactor('beisen')
  const { fullWidth, toggleFullWidth } = useEmbeddedFullWidth()

  const stackHandleRef = useRef<MultiPageWebviewHandle | null>(null)
  const leaseRef = useRef<string | null>(null)
  const autoSyncHandleRef = useRef<BeisenAutoSyncHandle | null>(null)
  const syncingRef = useRef(false)
  const isBusyRef = useRef(Boolean(initialStatus?.busy))
  const isActiveRef = useRef(isActive)
  const wasActiveRef = useRef(isActive)
  const personalWebRef = useRef<BeisenPersonalWebStatus | null>(initialStatus)
  const openApiConfiguredRef = useRef(openApiConfigured)
  const openApiHealthMetaRef = useRef<{
    transportMode?: BeisenOpenApiMode
    openApiHealth?: BeisenOpenApiHealthState
    openApiHealthDetail?: BeisenOpenApiHealthDetail
    proxyUserName?: string | null
    openApiLastErrorCode?: string | null
    openApiLastErrorSummary?: string | null
    openApiLastCheckedAt?: string | null
  }>({})
  const prevStateRef = useRef<BeisenPersonalWebStatus['state'] | null>(initialStatus?.state ?? null)
  const redirectedForExpiredRef = useRef(false)
  const onBeisenStatusChangedRef = useRef(onBeisenStatusChanged)

  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  useEffect(() => {
    personalWebRef.current = personalWeb
  }, [personalWeb])

  useEffect(() => {
    onBeisenStatusChangedRef.current = onBeisenStatusChanged
  }, [onBeisenStatusChanged])

  useEffect(() => {
    openApiConfiguredRef.current = openApiConfigured
  }, [openApiConfigured])

  const isBusy = Boolean(personalWeb?.busy)

  const notifyStatus = useCallback(
    (
      nextWeb: BeisenPersonalWebStatus,
      nextOpenApiConfigured?: boolean,
      nextOpenApiHealthMeta?: {
        transportMode?: BeisenOpenApiMode
        openApiHealth?: BeisenOpenApiHealthState
        openApiHealthDetail?: BeisenOpenApiHealthDetail
        proxyUserName?: string | null
        openApiLastErrorCode?: string | null
        openApiLastErrorSummary?: string | null
        openApiLastCheckedAt?: string | null
      }
    ) => {
      const openApi = nextOpenApiConfigured ?? openApiConfiguredRef.current
      if (nextOpenApiConfigured !== undefined) {
        setOpenApiConfigured(nextOpenApiConfigured)
      }
      if (nextOpenApiHealthMeta) {
        openApiHealthMetaRef.current = {
          ...openApiHealthMetaRef.current,
          ...nextOpenApiHealthMeta
        }
      }
      setPersonalWeb(nextWeb)
      onBeisenStatusChangedRef.current?.({
        personalWeb: nextWeb,
        openApiConfigured: openApi,
        ...openApiHealthMetaRef.current,
        updatedAt: new Date().toISOString()
      })
    },
    []
  )

  const refreshStatus = useCallback(async () => {
    if (!apiClient.getBeisenStatus) return
    try {
      const res = await apiClient.getBeisenStatus(false)
      notifyStatus(res.personalWeb, res.configured, {
        transportMode: res.transportMode,
        openApiHealth: res.openApiHealth,
        openApiHealthDetail: res.openApiHealthDetail,
        proxyUserName: res.proxyUserName,
        openApiLastErrorCode: res.openApiLastErrorCode,
        openApiLastErrorSummary: res.openApiLastErrorSummary,
        openApiLastCheckedAt: res.openApiLastCheckedAt
      })
    } catch {
      // Non-fatal in preview or offline mode
    }
  }, [apiClient, notifyStatus])

  // Real-time SSE `event: beisen_status` subscription stays live even when hidden so busy lock & status dots always sync
  useEffect(() => {
    void refreshStatus()

    const eventsUrl = apiClient.getChannelEventsUrl?.()
    if (typeof EventSource === 'undefined' || !eventsUrl) {
      setSseDegraded(true)
      return
    }

    let closed = false
    const es = new EventSource(eventsUrl)

    es.onopen = () => {
      if (closed) return
      setSseDegraded(false)
    }

    const onBeisenStatus = (event: MessageEvent) => {
      if (closed) return
      const payload = parseBeisenStatusSsePayload(String(event.data || '{}'))
      if (!payload) return
      setOpenApiConfigured(payload.openApiConfigured)
      openApiHealthMetaRef.current = {
        ...openApiHealthMetaRef.current,
        ...(payload.transportMode !== undefined ? { transportMode: payload.transportMode } : {}),
        ...(payload.openApiHealth !== undefined ? { openApiHealth: payload.openApiHealth } : {}),
        ...(payload.openApiHealthDetail !== undefined
          ? { openApiHealthDetail: payload.openApiHealthDetail }
          : {}),
        ...(payload.proxyUserName !== undefined ? { proxyUserName: payload.proxyUserName } : {}),
        ...(payload.openApiLastErrorCode !== undefined
          ? { openApiLastErrorCode: payload.openApiLastErrorCode }
          : {}),
        ...(payload.openApiLastErrorSummary !== undefined
          ? { openApiLastErrorSummary: payload.openApiLastErrorSummary }
          : {}),
        ...(payload.openApiLastCheckedAt !== undefined
          ? { openApiLastCheckedAt: payload.openApiLastCheckedAt }
          : {})
      }
      setPersonalWeb(payload.personalWeb)
      onBeisenStatusChangedRef.current?.(payload)
    }

    const onBeisenPhoneSnapshot = (event: MessageEvent) => {
      if (closed) return
      const snap = parseBeisenPhoneSnapshotSsePayload(String(event.data || '{}'))
      if (!snap) return
      setPhoneCallingCount(snap.counts.calling)
    }

    const onBeisenPhoneUpdate = (event: MessageEvent) => {
      if (closed) return
      const update = parseBeisenPhoneUpdateSsePayload(String(event.data || '{}'))
      if (!update) return
      setPhoneCallingCount(update.counts.calling)
      setLatestPhoneEvent(update)
    }

    es.addEventListener('beisen_status', onBeisenStatus as EventListener)
    es.addEventListener('beisen_phone_snapshot', onBeisenPhoneSnapshot as EventListener)
    es.addEventListener('beisen_phone_update', onBeisenPhoneUpdate as EventListener)
    es.onerror = () => {
      if (closed) return
      setSseDegraded(true)
      if (isActiveRef.current) {
        void refreshStatus()
      }
    }

    return () => {
      closed = true
      es.removeEventListener('beisen_status', onBeisenStatus as EventListener)
      es.removeEventListener('beisen_phone_snapshot', onBeisenPhoneSnapshot as EventListener)
      es.removeEventListener('beisen_phone_update', onBeisenPhoneUpdate as EventListener)
      es.close()
    }
  }, [apiClient, refreshStatus])

  // Pause non-essential fallback polling while inactive to save resources
  useEffect(() => {
    if (!isActive || !sseDegraded) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshStatus()
    }, 3_000)
    return () => clearInterval(timer)
  }, [isActive, sseDegraded, refreshStatus])

  // Refresh once when switching back to active and track focus/visibility only while active
  useEffect(() => {
    const becameActive = !wasActiveRef.current && isActive
    wasActiveRef.current = isActive
    if (becameActive) {
      void refreshStatus()
    }
    if (!isActive) return

    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshStatus()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onVisibilityOrFocus)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityOrFocus)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onVisibilityOrFocus)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityOrFocus)
      }
    }
  }, [isActive, refreshStatus])

  // Cancel pending auto-sync while private protocol is executing
  useEffect(() => {
    isBusyRef.current = isBusy
    if (isBusy) {
      autoSyncHandleRef.current?.cancelPending()
    }
  }, [isBusy])

  // Auto-redirect mounted webview to https://cloud.italent.cn/ when live session transitions to expired/logged_out
  useEffect(() => {
    const prev = prevStateRef.current
    const curr = personalWeb?.state ?? null
    prevStateRef.current = curr

    if (curr === 'online' && personalWeb?.verified) {
      redirectedForExpiredRef.current = false
      autoSyncHandleRef.current?.markSynced()
      return
    }
    const transitionedToExpired =
      (curr === 'expired' || curr === 'logged_out') && prev === 'online'
    if (!transitionedToExpired || redirectedForExpiredRef.current || webviewState !== 'ready' || isBusy) {
      return
    }
    const el = stackHandleRef.current?.getPrimaryWebview()
    if (!el?.loadURL) return
    const currentUrl = resolveWebviewUrl(el)
    if (
      currentUrl &&
      normalizeLiepinCooldownUrl(currentUrl) !== normalizeLiepinCooldownUrl(descriptor.loginUrl)
    ) {
      redirectedForExpiredRef.current = true
      autoSyncHandleRef.current?.cancelPending()
      stackHandleRef.current?.navigatePrimary(descriptor.loginUrl, { focusPrimary: true })
    }
  }, [personalWeb?.state, personalWeb?.verified, webviewState, isBusy, descriptor.loginUrl])

  const performSyncAndVerify = useCallback(
    async (mode: 'manual' | 'auto'): Promise<boolean> => {
      if (syncingRef.current || isBusyRef.current) return false
      if (mode === 'auto' && !browserBridge?.readSessionSnapshot) return false

      if (mode === 'manual') {
        setActionError(null)
      }

      const alreadyVerifiedOnline =
        personalWebRef.current?.state === 'online' && personalWebRef.current.verified === true
      const showSyncingUi = mode === 'manual' || !alreadyVerifiedOnline

      syncingRef.current = true
      if (showSyncingUi) {
        setSyncing(true)
      }
      try {
        if (browserBridge?.readSessionSnapshot && apiClient.syncBeisenWebSession) {
          const lease =
            stackHandleRef.current?.getBestLeaseForSnapshot('https://cloud.italent.cn') ||
            leaseRef.current ||
            descriptor.partition
          const snapshot = await browserBridge.readSessionSnapshot(lease, descriptor.allowedDomains)
          const res = await apiClient.syncBeisenWebSession({
            snapshot,
            ...(snapshot.beisenIdentity ? { beisenIdentity: snapshot.beisenIdentity } : {}),
            verifyLive: true
          })
          notifyStatus(res.personalWeb)
          setAutoSyncHint(null)
          setActionError(null)
          return res.personalWeb.state === 'online' && res.personalWeb.verified === true
        }
        if (mode === 'manual' && apiClient.verifyBeisenWebSession) {
          const res = await apiClient.verifyBeisenWebSession()
          notifyStatus(res.personalWeb)
          setAutoSyncHint(null)
          setActionError(null)
          return res.personalWeb.state === 'online' && res.personalWeb.verified === true
        }
        throw new Error(
          '当前环境未挂载 DSH Desktop readSessionSnapshot 桥接，请在二开版 DSH Desktop 中同步北森登录态。'
        )
      } catch (err) {
        const message = (err as Error)?.message || '同步并校验北森登录态失败'
        if (mode === 'manual') {
          setActionError(message)
        } else if (isSilentBeisenAutoSyncError(err)) {
          setAutoSyncHint(null)
        } else {
          setAutoSyncHint(message)
        }
        return false
      } finally {
        syncingRef.current = false
        if (showSyncingUi) {
          setSyncing(false)
        }
      }
    },
    [apiClient, browserBridge, descriptor.allowedDomains, descriptor.partition, notifyStatus]
  )

  const performSyncAndVerifyRef = useRef(performSyncAndVerify)
  useEffect(() => {
    performSyncAndVerifyRef.current = performSyncAndVerify
  }, [performSyncAndVerify])

  const resolveInitialUrl = useCallback(() => {
    const rememberedUrl = loadRememberedBrowserUrl('beisen', {
      allowedDomains: descriptor.allowedDomains
    })
    return personalWebRef.current?.state === 'expired'
      ? descriptor.loginUrl
      : (rememberedUrl ?? descriptor.homeUrl)
  }, [descriptor.allowedDomains, descriptor.homeUrl, descriptor.loginUrl])

  const handlePrimaryWebviewAttached = useCallback(
    (webview: WebviewElementLike) => {
      let active = true
      const autoSyncHandle = attachBeisenWebviewAutoSync({
        webview,
        canSync: () =>
          active &&
          typeof browserBridge?.readSessionSnapshot === 'function' &&
          !isBusyRef.current,
        onTriggerSync: () => performSyncAndVerifyRef.current('auto')
      })
      autoSyncHandleRef.current = autoSyncHandle

      const urlMemoryHandle = attachBrowserTabUrlMemory({
        channel: 'beisen',
        webview,
        allowedDomains: descriptor.allowedDomains
      })

      return () => {
        active = false
        urlMemoryHandle.dispose()
        autoSyncHandle.dispose()
        if (autoSyncHandleRef.current === autoSyncHandle) {
          autoSyncHandleRef.current = null
        }
      }
    },
    [browserBridge, descriptor.allowedDomains]
  )

  const handlePrimaryLeaseChange = useCallback((lease: string | null) => {
    leaseRef.current = lease
  }, [])

  const handlePrimaryStateChange = useCallback(
    (nextState: 'idle' | 'ready' | 'fallback' | 'error') => {
      setWebviewState(nextState)
    },
    []
  )

  const handleStackReady = useCallback((handle: MultiPageWebviewHandle | null) => {
    stackHandleRef.current = handle
  }, [])

  const handleGoHome = () => {
    if (isBusy) return
    setActionError(null)
    clearRememberedBrowserUrl('beisen')
    autoSyncHandleRef.current?.cancelPending()
    stackHandleRef.current?.navigatePrimary(descriptor.homeUrl, { focusPrimary: true })
  }

  const handleRelogin = () => {
    if (isBusy) return
    setActionError(null)
    setSubView('web')
    autoSyncHandleRef.current?.cancelPending()
    stackHandleRef.current?.navigatePrimary(descriptor.loginUrl, { focusPrimary: true })
  }

  const handleOpenInBeisenWeb = useCallback(
    (target: { candidateName: string; applyId: string | null; jobTitle: string | null }) => {
      setCopiedApplyId(false)
      setWebCandidateHint(target)
      setSubView('web')
    },
    []
  )

  const handlePhoneCountsChanged = useCallback((nextCounts: BeisenPhoneCounts) => {
    setPhoneCallingCount(nextCounts.calling)
  }, [])

  const handleCopyApplyId = useCallback(() => {
    const id = webCandidateHint?.applyId
    if (!id) return
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(id).catch(() => undefined)
    }
    setCopiedApplyId(true)
    setTimeout(() => setCopiedApplyId(false), 1_800)
  }, [webCandidateHint?.applyId])

  const isVerifiedOnline = personalWeb?.state === 'online' && personalWeb.verified === true
  const syncDisplay = formatBeisenSyncStatus(personalWeb, syncing, autoSyncHint)

  return (
    <div
      data-testid="beisen-browser-tab"
      className="flex h-full min-h-0 flex-col bg-bg-canvas"
    >
      {/* Top Identity Header & One-Way Sync / Relogin Actions */}
      <div
        data-window-drag="true"
        className={`flex min-h-[36px] shrink-0 flex-wrap items-center justify-between border-b border-border-default bg-bg-subtle py-1 text-[11.5px] ${
          subView === 'web' ? 'gap-1.5 px-2' : 'gap-2 px-2.5'
        }`}
      >
        <div
          data-testid="channel-single-header-beisen"
          className="flex items-center gap-2"
        >
          <span className="text-[12.5px] font-semibold text-text-primary">
            {descriptor.label}
          </span>
          <span
            data-testid="beisen-state-badge"
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              isBusy
                ? 'bg-accent-ai-soft text-accent-ai'
                : isVerifiedOnline
                  ? 'bg-status-success-bg text-status-success'
                  : personalWeb?.state === 'quark_drift' || personalWeb?.state === 'expired'
                    ? 'bg-status-warning-bg text-status-warning'
                    : 'bg-bg-inset text-text-muted'
            }`}
          >
            {isBusy && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-ai" />}
            <span>{beisenStateBadgeLabel(personalWeb)}</span>
          </span>

          <span className="h-3.5 w-[1px] bg-border-default" />

          {/* Dual-View Segmented Switch: 北森网页 | AI 电话 [M] */}
          <div
            data-testid="beisen-subview-switch"
            role="tablist"
            aria-label="北森视图切换"
            className="inline-flex h-[24px] items-center rounded-md bg-bg-inset p-0.5 text-[11px]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'web'}
              data-testid="beisen-seg-web"
              onClick={() => setSubView('web')}
              className={`inline-flex h-[20px] items-center rounded px-2 font-medium transition ${
                subView === 'web'
                  ? 'bg-bg-elevated text-text-primary shadow-2xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              北森网页
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === 'phone'}
              data-testid="beisen-seg-phone"
              onClick={() => setSubView('phone')}
              className={`inline-flex h-[20px] items-center gap-1 rounded px-2 font-medium transition ${
                subView === 'phone'
                  ? 'bg-bg-elevated text-text-primary shadow-2xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <PhoneCall className="h-3 w-3" />
              <span>AI 电话</span>
              {phoneCallingCount > 0 && (
                <span
                  data-testid="beisen-phone-calling-badge"
                  className="inline-flex min-w-[16px] items-center justify-center rounded-full bg-accent-ai px-1 text-[10px] font-semibold text-white tabular-nums"
                >
                  {phoneCallingCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className={`flex flex-wrap items-center ${subView === 'web' ? 'gap-1' : 'gap-1.5'}`}>
          <span
            data-testid="beisen-sync-status"
            title={syncDisplay.title}
            className={`inline-flex items-center gap-1.5 truncate rounded-md py-0.5 text-[11px] ${
              subView === 'web' ? 'max-w-[160px] px-1.5' : 'max-w-[260px] px-2'
            } ${
              syncDisplay.synced
                ? 'bg-status-success-bg/70 text-status-success'
                : personalWeb?.state === 'quark_drift' ||
                    personalWeb?.state === 'expired' ||
                    autoSyncHint
                  ? 'bg-status-warning-bg/80 text-status-warning'
                  : 'bg-bg-inset text-text-secondary'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                syncDisplay.synced
                  ? 'bg-status-success'
                  : syncing || isBusy
                    ? 'animate-pulse bg-accent-ai'
                    : personalWeb?.state === 'quark_drift' ||
                        personalWeb?.state === 'expired' ||
                        autoSyncHint
                      ? 'bg-status-warning'
                      : 'bg-text-muted'
              }`}
            />
            <span className="truncate">{syncDisplay.text}</span>
          </span>

          {subView === 'web' && (
            <>
              <WebviewNavControls
                testIdPrefix="beisen"
                navState={navState}
                disabled={isBusy}
                onGoBack={() => stackHandleRef.current?.goBack()}
                onGoForward={() => stackHandleRef.current?.goForward()}
                onReload={() => stackHandleRef.current?.reload()}
                zoomFactor={zoomFactor}
                onCycleZoom={cycleZoom}
                fullWidth={fullWidth}
                onToggleFullWidth={toggleFullWidth}
              />

              <button
                type="button"
                data-testid="beisen-home-btn"
                disabled={isBusy}
                onClick={handleGoHome}
                title={
                  isBusy
                    ? '北森私有协议执行中，锁态下禁止跳转'
                    : '返回北森默认首页并重置记忆页面'
                }
                className="inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-1.5 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Home className="h-3 w-3" />
                <span>回首页</span>
              </button>
            </>
          )}

          <button
            type="button"
            data-testid="beisen-sync-verify-btn"
            disabled={syncing || isBusy}
            onClick={() => {
              if (isBusy) return
              void performSyncAndVerify('manual')
            }}
            title="严格单向从北森分区读取 italent.cn 会话快照并实时探活验明身份（零反向写 Cookie）"
            className={`inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas text-[11px] font-medium text-text-primary hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50 ${
              subView === 'web' ? 'px-1.5' : 'px-2'
            }`}
          >
            <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? '同步校验中…' : '同步并校验登录态'}</span>
          </button>

          <button
            type="button"
            data-testid="beisen-relogin-btn"
            disabled={isBusy}
            onClick={handleRelogin}
            title="跳转到 https://www.italent.cn/Login 重新登录北森账号"
            className={`inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 ${
              subView === 'web' ? 'px-1.5' : 'px-2'
            }`}
          >
            <LogIn className="h-3 w-3" />
            <span>重新登录北森</span>
          </button>

          {headerAction}
        </div>
      </div>

      {/* Expired / Quark Drift Remediation Banner */}
      {(personalWeb?.state === 'expired' || personalWeb?.state === 'quark_drift') && (
        <div
          data-testid="beisen-remediation-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold">
                {personalWeb.state === 'quark_drift'
                  ? '北森签名策略漂移 · 私有业务筛选通道已安全熔断'
                  : '北森个人登录态已过期 · 请在下方常驻页面重新登录'}
              </div>
              <div className="mt-0.5 opacity-95">
                {personalWeb.remediation ||
                  '登录后将自动单向同步并实时校验会话；您也可点击右上角「同步并校验登录态」立即核验。'}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Non-Silent Auto-Sync Notice Bar */}
      {!actionError && autoSyncHint && (
        <div
          data-testid="beisen-auto-sync-hint"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg/80 px-3 py-1.5 text-[11.5px] text-status-warning"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate" title={autoSyncHint}>
              自动同步提示：{autoSyncHint}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setAutoSyncHint(null)}
            className="shrink-0 text-[11px] underline"
          >
            关闭
          </button>
        </div>
      )}

      {/* Manual Action Error Toast */}
      {actionError && (
        <div
          data-testid="beisen-action-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-status-danger-border bg-status-danger-bg px-3 py-1.5 text-[11.5px] text-status-danger"
        >
          <span className="flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{actionError}</span>
          </span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-[11px] underline"
          >
            关闭
          </button>
        </div>
      )}

      {/* Seamless "去北森看档案" 1-line guidance banner (ZERO webview reload) */}
      {subView === 'web' && webCandidateHint && (
        <div
          data-testid="beisen-web-candidate-banner"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-accent-ai-border bg-accent-ai-soft px-3 py-1.5 text-[11.5px] text-accent-ai"
        >
          <span className="min-w-0 truncate font-medium">
            已切回北森保活页面（未刷新）· 请定位候选人：{webCandidateHint.candidateName}
            {webCandidateHint.jobTitle ? ` · ${webCandidateHint.jobTitle}` : ''}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {webCandidateHint.applyId && (
              <button
                type="button"
                data-testid="beisen-web-copy-applyid-btn"
                onClick={handleCopyApplyId}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-accent-ai-border bg-bg-canvas px-2 py-0.5 font-mono text-[10.5px] text-accent-ai hover:bg-bg-hover"
              >
                {copiedApplyId ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>
                  {copiedApplyId
                    ? '已复制 applyId'
                    : `复制 applyId (${webCandidateHint.applyId.slice(0, 8)}…)`}
                </span>
              </button>
            )}
            <button
              type="button"
              data-testid="beisen-web-back-phone-btn"
              onClick={() => setSubView('phone')}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-accent-ai-border bg-bg-canvas px-2 py-0.5 text-[11px] font-medium text-accent-ai hover:bg-bg-hover"
            >
              <PhoneCall className="h-3 w-3" />
              <span>返回 AI 电话</span>
            </button>
            <button
              type="button"
              data-testid="beisen-web-candidate-banner-close"
              onClick={() => setWebCandidateHint(null)}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-accent-ai hover:bg-bg-canvas/60"
              aria-label="关闭候选人提示条"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Persistent Beisen Webview Pane (Electron-safe keep-alive) + AI Phone Dual-View Layer */}
      <div
        data-testid="channel-pane-beisen"
        className="relative min-h-0 flex-1 overflow-hidden"
      >
        {/* Keep-Alive Wrapper: ALWAYS mounted, NEVER display:none so Electron <webview> never unloads or resets scroll */}
        <div
          data-testid="beisen-webview-keepalive-layer"
          aria-hidden={subView !== 'web'}
          inert={subView !== 'web'}
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            overflow: 'hidden',
            visibility: subView === 'web' ? 'visible' : 'hidden',
            pointerEvents: subView === 'web' ? 'auto' : 'none',
            zIndex: subView === 'web' ? 2 : 0
          }}
        >
          <MultiPageWebviewStack
            partition={descriptor.partition}
            primaryTabLabel="北森主页面"
            browserBridge={browserBridge}
            resolveInitialUrl={resolveInitialUrl}
            onPrimaryWebviewAttached={handlePrimaryWebviewAttached}
            onPrimaryLeaseChange={handlePrimaryLeaseChange}
            onPrimaryStateChange={handlePrimaryStateChange}
            onNavStateChange={setNavState}
            onHandleReady={handleStackReady}
            isLocked={isBusy}
            zoomFactor={zoomFactor}
            testIdPrefix="beisen"
            errorFallbackMessage="初始化北森持久化浏览器失败"
            renderFallback={({ error }) => (
              <div className="flex h-full flex-col items-center justify-center p-6 text-center">
                <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
                  <div className="text-[13.5px] font-semibold text-text-primary">
                    {descriptor.label}常驻个人浏览器（{descriptor.partition}）
                  </div>
                  {error && (
                    <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                      {error}
                    </div>
                  )}
                  <p className="text-[12px] leading-relaxed text-text-secondary">
                    在二开版 DeepSeek Harness Desktop 中此处常驻保活{' '}
                    <code className="font-mono text-[11px]">&lt;webview&gt;</code> 访问{' '}
                    <span className="font-mono">{descriptor.homeUrl}</span>
                    ；登录后重启不掉线，通过严格单向只读{' '}
                    <code className="font-mono text-[11px]">readSessionSnapshot</code> 同步个人会话供
                    @beisen 执行业务筛选。
                  </p>
                  <div className="rounded-md border border-border-subtle bg-bg-canvas p-2.5 text-left text-[11.5px] text-text-secondary">
                    <div>当前会话状态：{beisenStateBadgeLabel(personalWeb)}</div>
                    {personalWeb?.operatorName && (
                      <div className="mt-1">已验明操作人：{personalWeb.operatorName}</div>
                    )}
                    <div className="mt-1">域名白名单：{descriptor.allowedDomains.join(', ')}</div>
                  </div>
                </div>
              </div>
            )}
          />
        </div>

        {/* AI Phone Sub-View Overlay (mounts cleanly over keep-alive webview) */}
        {subView === 'phone' && (
          <div
            data-testid="beisen-phone-pane-layer"
            className="absolute inset-0 z-10 flex flex-col overflow-hidden bg-bg-canvas"
          >
            <BeisenAiPhoneView
              apiClient={apiClient}
              personalWeb={personalWeb}
              isActive={isActive && subView === 'phone'}
              latestPhoneEvent={latestPhoneEvent}
              onCountsChanged={handlePhoneCountsChanged}
              onOpenInBeisenWeb={handleOpenInBeisenWeb}
            />
          </div>
        )}

        {/* Private Protocol Execution Mutex Lock Overlay (Full-coverage z-30 barrier) */}
        {isBusy && (
          <div
            data-testid="beisen-busy-lock-overlay"
            tabIndex={0}
            onMouseDown={(e) => {
              e.preventDefault()
              e.stopPropagation()
            }}
            onClick={(e) => {
              e.stopPropagation()
            }}
            onWheel={(e) => {
              e.stopPropagation()
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
            }}
            className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-bg-scrim/80 p-6 backdrop-blur-[2px] select-none"
          >
            <div className="w-[400px] max-w-full space-y-3 rounded-[10px] border border-accent-ai-border bg-bg-elevated p-5 text-center shadow-2xl">
              <div className="relative mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-accent-ai-soft text-accent-ai">
                <span className="absolute inset-0 animate-ping rounded-full bg-accent-ai/25" />
                <Bot className="relative h-5 w-5" />
              </div>
              <div className="space-y-1">
                <div className="flex items-center justify-center gap-1.5 text-[14px] font-semibold text-text-primary">
                  <Lock className="h-3.5 w-3.5 shrink-0 text-accent-ai" />
                  <span>北森私有协议执行中（界面已临时锁定）</span>
                </div>
                <p className="text-[12px] leading-relaxed text-text-secondary">
                  @beisen 正在使用个人北森通道串行执行业务筛选私有协议，为防止人机并发冲突已临时锁定点击，浏览器保持常驻并在执行完成后自动解锁。
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

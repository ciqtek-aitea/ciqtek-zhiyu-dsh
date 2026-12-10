import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Bot,
  Hand,
  Home,
  Info,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles
} from 'lucide-react'
import { DEFAULT_CHANNEL_REGISTRY } from '../../shared/channels.js'
import type {
  BrowserSessionSnapshot,
  ChannelDescriptor,
  ChannelSessionStatus,
  PlatformId
} from '../../shared/types.js'
import {
  attachBrowserTabUrlMemory,
  clearRememberedBrowserUrl,
  loadRememberedBrowserUrl,
  type BrowserTabUrlMemoryHandle
} from '../lib/browser-tab-url-memory.js'
import {
  attachChannelWebviewAutoSync,
  DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  formatChannelSyncStatus,
  isAuthExpiredChannelStatus,
  isChannelLockedStatus,
  isSilentAutoSyncError,
  resolveChannelInitialUrl,
  shouldAutoRedirectWebviewToLogin,
  shouldTriggerAutoSync,
  type LiepinAutoSyncHandle
} from '../lib/channel-auto-sync.js'
import { controlStateLabel, formatElapsedTimer } from '../lib/review-utils.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../types.js'

/** Restrained cross-device & 24h-cooldown anti-risk reminder shown in ChannelBrowserTab banners and status tips. */
export const ANTI_RISK_DEVICE_HYGIENE_NOTICE =
  '建议一机一号专用，切勿在多台电脑短时间切换同一招聘账号；若平台显示 24 小时限制请静待倒计时归零，切勿反复点重试。'

interface WebviewElementLike extends HTMLElement {
  src: string
  getURL?: () => string
  reload?: () => void
  loadURL?: (url: string) => Promise<void> | void
}

export interface ChannelBrowserTabProps {
  apiClient: RecruitingApiClient
  browserBridge?: DesktopBrowserBridge | null
  isActive?: boolean
  initialPlatform?: PlatformId
  /**
   * When set, locks this view exclusively to a single recruiting platform:
   * hides the 4-platform secondary tab bar, never mounts or preloads any other platform's `<webview>`,
   * and enforces the same zero-`<webview>` lock barrier while AI is running.
   */
  singlePlatform?: PlatformId
  onChannelStatusChanged?: (status: ChannelSessionStatus) => void
  headerAction?: ReactNode
}

interface ChannelPaneActions {
  navigateHome: () => void
}

interface PersistentChannelWebviewPaneProps {
  descriptor: ChannelDescriptor
  visible: boolean
  status?: ChannelSessionStatus
  isAiLocked: boolean
  modeSwitching: boolean
  nowMs: number
  browserBridge?: DesktopBrowserBridge | null
  onLeaseReady: (platform: PlatformId, lease: string | null) => void
  onRegisterPaneActions: (platform: PlatformId, actions: ChannelPaneActions | null) => void
  onTriggerAutoSync: (platform: PlatformId) => Promise<boolean>
  onTakeOver: (platform: PlatformId) => Promise<void>
}

function PersistentChannelWebviewPane({
  descriptor,
  visible,
  status,
  isAiLocked,
  modeSwitching,
  nowMs,
  browserBridge,
  onLeaseReady,
  onRegisterPaneActions,
  onTriggerAutoSync,
  onTakeOver
}: PersistentChannelWebviewPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const webviewRef = useRef<WebviewElementLike | null>(null)
  const autoSyncHandleRef = useRef<LiepinAutoSyncHandle | null>(null)
  const isAiLockedRef = useRef(isAiLocked)
  const statusRef = useRef(status)
  const prevStatusForAuthRedirectRef = useRef<ChannelSessionStatus | undefined>(status)
  const redirectedForAuthEpisodeRef = useRef(false)
  const lastObservedSyncedAtRef = useRef<string | null>(
    status?.state === 'human_gui' ? (status.lastSyncedAt ?? null) : null
  )
  const onTriggerAutoSyncRef = useRef(onTriggerAutoSync)
  const onLeaseReadyRef = useRef(onLeaseReady)
  const onRegisterPaneActionsRef = useRef(onRegisterPaneActions)
  const allowedDomainsRef = useRef(descriptor.allowedDomains)
  allowedDomainsRef.current = descriptor.allowedDomains
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')
  const [webviewError, setWebviewError] = useState<string | null>(null)

  useEffect(() => {
    statusRef.current = status
  }, [status])

  useEffect(() => {
    const nextSyncedAt = status?.state === 'human_gui' ? (status.lastSyncedAt ?? null) : null
    if (nextSyncedAt && nextSyncedAt !== lastObservedSyncedAtRef.current) {
      autoSyncHandleRef.current?.markSynced?.()
    }
    lastObservedSyncedAtRef.current = nextSyncedAt
  }, [status?.state, status?.lastSyncedAt])

  useEffect(() => {
    const prevStatus = prevStatusForAuthRedirectRef.current
    prevStatusForAuthRedirectRef.current = status

    if (!isAuthExpiredChannelStatus(status)) {
      redirectedForAuthEpisodeRef.current = false
      return
    }
    if (redirectedForAuthEpisodeRef.current || webviewState !== 'ready' || isAiLocked) {
      return
    }
    const el = webviewRef.current
    if (!el?.loadURL) return
    let currentUrl = ''
    try {
      currentUrl = el.getURL?.() || el.getAttribute('src') || el.src || ''
    } catch {
      currentUrl = el.getAttribute('src') || el.src || ''
    }
    if (shouldAutoRedirectWebviewToLogin(descriptor, prevStatus, status, currentUrl)) {
      redirectedForAuthEpisodeRef.current = true
      autoSyncHandleRef.current?.cancelPending()
      void el.loadURL(descriptor.loginUrl)
    }
  }, [status, descriptor, isAiLocked, webviewState])

  useEffect(() => {
    onTriggerAutoSyncRef.current = onTriggerAutoSync
  }, [onTriggerAutoSync])

  useEffect(() => {
    onLeaseReadyRef.current = onLeaseReady
  }, [onLeaseReady])

  useEffect(() => {
    onRegisterPaneActionsRef.current = onRegisterPaneActions
  }, [onRegisterPaneActions])

  useEffect(() => {
    isAiLockedRef.current = isAiLocked
    if (isAiLocked) {
      autoSyncHandleRef.current?.cancelPending()
    }
    const el = webviewRef.current
    if (!el) return
    el.style.pointerEvents = isAiLocked ? 'none' : 'auto'
    if (isAiLocked) {
      el.setAttribute('inert', '')
    } else {
      el.removeAttribute('inert')
    }
  }, [isAiLocked])

  useEffect(() => {
    const isElectronEnv =
      typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      /Electron/i.test(navigator.userAgent)

    if (!isElectronEnv || !browserBridge?.acquire) {
      setWebviewState('fallback')
      return
    }

    const container = containerRef.current
    if (!container) return

    let mounted = true
    let acquiredLease: string | null = null
    let mountedEl: WebviewElementLike | null = null
    let onDomReadyRef: (() => void) | null = null
    let autoSyncHandle: LiepinAutoSyncHandle | null = null
    let urlMemoryHandle: BrowserTabUrlMemoryHandle | null = null

    void browserBridge
      .acquire(descriptor.partition)
      .then((reservation) => {
        if (!mounted) {
          void browserBridge.release?.(reservation.lease)
          return
        }
        acquiredLease = reservation.lease
        onLeaseReadyRef.current(descriptor.platform, reservation.lease)

        const webview = document.createElement('webview') as unknown as WebviewElementLike
        webview.dataset.sidebarBrowserFrame = 'webview'
        webview.setAttribute('name', reservation.lease)
        webview.setAttribute('partition', reservation.partition)
        webview.setAttribute('allowpopups', '')
        webview.setAttribute('src', `about:blank#${reservation.lease}`)
        webview.style.width = '100%'
        webview.style.height = '100%'
        webview.style.border = 'none'
        webview.style.pointerEvents = isAiLockedRef.current ? 'none' : 'auto'
        if (isAiLockedRef.current) {
          webview.setAttribute('inert', '')
        }

        const onDomReady = () => {
          if (!mounted) return
          setWebviewState('ready')
          if (webview.loadURL) {
            const rememberedUrl = loadRememberedBrowserUrl(descriptor.platform, {
              allowedDomains: allowedDomainsRef.current
            })
            const initialUrl = resolveChannelInitialUrl(
              {
                platform: descriptor.platform,
                homeUrl: descriptor.homeUrl,
                loginUrl: descriptor.loginUrl
              },
              statusRef.current,
              rememberedUrl
            )
            void webview.loadURL(initialUrl)
          }
        }
        onDomReadyRef = onDomReady
        webview.addEventListener('dom-ready', onDomReady, { once: true })

        autoSyncHandle = attachChannelWebviewAutoSync({
          platform: descriptor.platform,
          webview,
          debounceMs: DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
          cooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
          canSync: () =>
            mounted &&
            typeof browserBridge.readSessionSnapshot === 'function' &&
            !isAiLockedRef.current &&
            shouldTriggerAutoSync(statusRef.current),
          onTriggerSync: () => onTriggerAutoSyncRef.current(descriptor.platform)
        })
        autoSyncHandleRef.current = autoSyncHandle

        urlMemoryHandle = attachBrowserTabUrlMemory({
          channel: descriptor.platform,
          webview,
          allowedDomains: allowedDomainsRef.current
        })

        onRegisterPaneActionsRef.current(descriptor.platform, {
          navigateHome: () => {
            if (!mounted || isAiLockedRef.current) return
            autoSyncHandleRef.current?.cancelPending()
            if (webview.loadURL) {
              void webview.loadURL(descriptor.homeUrl)
            } else if (webview.reload) {
              webview.reload()
            }
          }
        })

        container.replaceChildren(webview)
        mountedEl = webview
        webviewRef.current = webview
      })
      .catch((err: unknown) => {
        if (!mounted) return
        setWebviewState('error')
        setWebviewError((err as Error)?.message || `初始化${descriptor.label}持久化浏览器失败`)
      })

    return () => {
      mounted = false
      onRegisterPaneActionsRef.current(descriptor.platform, null)
      if (urlMemoryHandle) {
        urlMemoryHandle.dispose()
        urlMemoryHandle = null
      }
      if (autoSyncHandle) {
        autoSyncHandle.dispose()
        if (autoSyncHandleRef.current === autoSyncHandle) {
          autoSyncHandleRef.current = null
        }
        autoSyncHandle = null
      }
      if (mountedEl) {
        if (onDomReadyRef) {
          mountedEl.removeEventListener('dom-ready', onDomReadyRef)
          onDomReadyRef = null
        }
        mountedEl.remove()
        mountedEl = null
      }
      webviewRef.current = null
      if (acquiredLease) {
        void browserBridge.release?.(acquiredLease)
        onLeaseReadyRef.current(descriptor.platform, null)
      }
    }
  }, [
    browserBridge,
    descriptor.platform,
    descriptor.partition,
    descriptor.homeUrl,
    descriptor.loginUrl,
    descriptor.label
  ])

  return (
    <div
      data-testid={`channel-pane-${descriptor.platform}`}
      aria-hidden={!visible}
      inert={!visible}
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        visibility: visible ? 'visible' : 'hidden',
        pointerEvents: visible ? 'auto' : 'none',
        zIndex: visible ? 2 : 0
      }}
    >
      <div
        ref={containerRef}
        className={`h-full w-full ${webviewState === 'fallback' || webviewState === 'error' ? 'hidden' : 'block'}`}
      />
      {(webviewState === 'fallback' || webviewState === 'error') && (
        <div className="flex h-full flex-col items-center justify-center p-6 text-center">
          <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
            <div className="text-[13.5px] font-semibold text-text-primary">
              {descriptor.label}常驻官方浏览器（{descriptor.partition}）
            </div>
            {webviewError && (
              <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                {webviewError}
              </div>
            )}
            <p className="text-[12px] leading-relaxed text-text-secondary">
              在二开版 DeepSeek Harness Desktop 中此处常驻保活{' '}
              <code className="font-mono text-[11px]">&lt;webview&gt;</code> 访问{' '}
              <span className="font-mono">{resolveChannelInitialUrl(descriptor, status)}</span>
              ；扫码登录后重启不掉线，通过严格单向只读{' '}
              <code className="font-mono text-[11px]">readSessionSnapshot</code> 同步登录态。
            </p>
            <div className="rounded-md border border-border-subtle bg-bg-canvas p-2.5 text-left text-[11.5px] text-text-secondary">
              <div>当前渠道状态：{controlStateLabel(status?.state ?? 'logged_out')}</div>
              {status?.accountName && (
                <div className="mt-1">
                  已核{descriptor.shortLabel}账号：{status.accountName}
                </div>
              )}
              <div className="mt-1">域名白名单：{descriptor.allowedDomains.join(', ')}</div>
              <div className="mt-1.5 text-[11px] text-text-muted">
                {ANTI_RISK_DEVICE_HYGIENE_NOTICE}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* AI Running DOM Lock Overlay (Full-coverage z-30 barrier: blocks ALL human interaction without destroying webview!) */}
      {isAiLocked && (
        <div
          data-testid={
            descriptor.platform === 'liepin'
              ? 'liepin-ai-lock-overlay'
              : `${descriptor.platform}-ai-lock-overlay`
          }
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
                <span>AI 正在托管操作{descriptor.label}（界面已锁定，防人机并发风控）</span>
              </div>
              <p className="text-[12px] leading-relaxed text-text-secondary">
                {status?.activeActionLabel ||
                  `AI 正在串行执行${descriptor.label}寻聘任务，已临时锁定页面点击但保持浏览器常驻不销毁。`}
              </p>
            </div>
            <div className="font-mono tabular-nums rounded-md bg-bg-subtle py-1.5 text-[12px] text-accent-ai">
              已托管时长：{formatElapsedTimer(status?.aiStartedAt ?? null, nowMs)}
            </div>
            {status?.sessionTurnActive ? (
              <div
                data-testid={`${descriptor.platform}-session-turn-locked-notice`}
                className="rounded-md border border-accent-ai-border/70 bg-accent-ai-soft/70 px-3 py-2 text-[11.5px] font-medium text-accent-ai"
              >
                AI 会话运行中，禁止人工接管 · 会话结束后将自动解除锁定恢复人工模式
              </div>
            ) : (
              <button
                type="button"
                disabled={modeSwitching}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => void onTakeOver(descriptor.platform)}
                className="inline-flex h-[32px] items-center justify-center gap-1.5 rounded-md bg-action-primary-bg px-4 text-[12.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <Hand className="h-3.5 w-3.5" />
                <span>立即人工接管</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function ChannelBrowserTab({
  apiClient,
  browserBridge,
  isActive = true,
  initialPlatform = 'liepin',
  singlePlatform,
  onChannelStatusChanged,
  headerAction
}: ChannelBrowserTabProps) {
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformId>(
    singlePlatform ?? initialPlatform
  )
  const activePlatform: PlatformId = singlePlatform ?? selectedPlatform
  // NEVER preload `'liepin'` or any locked platform: only mount a platform's `<webview>`
  // after channel statuses are loaded AND that platform is NOT AI-locked / active in a turn!
  const [visitedPlatforms, setVisitedPlatforms] = useState<Set<PlatformId>>(
    () => new Set<PlatformId>()
  )
  const [statusLoaded, setStatusLoaded] = useState(false)
  const [sseDegraded, setSseDegraded] = useState(false)
  const [descriptors, setDescriptors] = useState<readonly ChannelDescriptor[]>(
    DEFAULT_CHANNEL_REGISTRY
  )
  const [statusMap, setStatusMap] = useState<Partial<Record<PlatformId, ChannelSessionStatus>>>({})
  const [syncingPlatform, setSyncingPlatform] = useState<PlatformId | null>(null)
  const [modeSwitching, setModeSwitching] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [autoSyncHints, setAutoSyncHints] = useState<Partial<Record<PlatformId, string | null>>>({})
  const [nowMs, setNowMs] = useState(() => Date.now())

  const leasesRef = useRef<Partial<Record<PlatformId, string>>>({})
  const paneActionsRef = useRef<Partial<Record<PlatformId, ChannelPaneActions>>>({})
  const syncingSetRef = useRef<Set<PlatformId>>(new Set())
  const statusMapRef = useRef<Partial<Record<PlatformId, ChannelSessionStatus>>>({})
  const isActiveRef = useRef(isActive)
  const wasActiveRef = useRef(isActive)
  const onChannelStatusChangedRef = useRef(onChannelStatusChanged)

  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  useEffect(() => {
    onChannelStatusChangedRef.current = onChannelStatusChanged
  }, [onChannelStatusChanged])

  useEffect(() => {
    statusMapRef.current = statusMap
  }, [statusMap])

  const refreshChannels = useCallback(async () => {
    try {
      const res = await apiClient.getChannels()
      if (res.descriptors?.length) setDescriptors(res.descriptors)
      const nextMap: Partial<Record<PlatformId, ChannelSessionStatus>> = {}
      for (const s of res.statuses) {
        nextMap[s.platform] = s
      }
      setStatusMap(nextMap)
    } catch {
      // Non-fatal in preview mode
    } finally {
      setStatusLoaded(true)
    }
  }, [apiClient])

  const handleSelectPlatform = (platform: PlatformId) => {
    if (singlePlatform) return
    setSelectedPlatform(platform)
    setActionError(null)
    void refreshChannels()
  }

  // Real-time SSE channel status subscription stays live even when hidden so AI mutex lock & status dots stay synced
  useEffect(() => {
    void refreshChannels()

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

    const onSnapshot = (event: MessageEvent) => {
      if (closed) return
      try {
        const parsed = JSON.parse(String(event.data || '{}')) as {
          descriptors?: ChannelDescriptor[]
          statuses?: ChannelSessionStatus[]
        }
        if (parsed.descriptors?.length) {
          setDescriptors(parsed.descriptors)
        }
        if (Array.isArray(parsed.statuses)) {
          const nextMap: Partial<Record<PlatformId, ChannelSessionStatus>> = {}
          for (const st of parsed.statuses) {
            nextMap[st.platform] = st
          }
          setStatusMap(nextMap)
          setStatusLoaded(true)
        }
      } catch {
        // Ignore malformed SSE snapshot
      }
    }

    const onStatus = (event: MessageEvent) => {
      if (closed) return
      try {
        const st = JSON.parse(String(event.data || '{}')) as ChannelSessionStatus
        if (!st?.platform) return
        setStatusMap((prev) => ({ ...prev, [st.platform]: st }))
        onChannelStatusChangedRef.current?.(st)
      } catch {
        // Ignore malformed SSE status event
      }
    }

    es.addEventListener('snapshot', onSnapshot as EventListener)
    es.addEventListener('status', onStatus as EventListener)

    es.onerror = () => {
      if (closed) return
      setSseDegraded(true)
      if (isActiveRef.current) {
        void refreshChannels()
      }
    }

    return () => {
      closed = true
      es.removeEventListener('snapshot', onSnapshot as EventListener)
      es.removeEventListener('status', onStatus as EventListener)
      es.close()
    }
  }, [apiClient, refreshChannels])

  // Pause non-essential 1s fallback polling while inactive
  useEffect(() => {
    if (!isActive || !sseDegraded) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshChannels()
    }, 1000)
    return () => clearInterval(timer)
  }, [isActive, sseDegraded, refreshChannels])

  // Refresh once when tab becomes active again and listen to focus/visibility only while active
  useEffect(() => {
    const becameActive = !wasActiveRef.current && isActive
    wasActiveRef.current = isActive
    if (becameActive) {
      setNowMs(Date.now())
      void refreshChannels()
    }
    if (!isActive) return

    const onVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshChannels()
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
  }, [isActive, refreshChannels])

  const isPlatformLocked = (st?: ChannelSessionStatus): boolean => isChannelLockedStatus(st)

  const anyPlatformAiLocked = descriptors.some((d) => isPlatformLocked(statusMap[d.platform]))
  const anySessionTurnActive = descriptors.some((d) => Boolean(statusMap[d.platform]?.sessionTurnActive))

  useEffect(() => {
    if (!anyPlatformAiLocked || !isActive) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [anyPlatformAiLocked, isActive])

  // Lightweight 1s insurance sync ONLY while this tab is active so hidden kept-alive tabs never spam polls
  useEffect(() => {
    if (!isActive) return
    const isElectronProtocol =
      typeof window !== 'undefined' &&
      (window.location?.protocol === 'dsh-app:' ||
        (typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)))
    if (!anyPlatformAiLocked && !anySessionTurnActive && !isElectronProtocol) {
      return
    }
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshChannels()
    }, 1000)
    return () => clearInterval(timer)
  }, [isActive, anyPlatformAiLocked, anySessionTurnActive, refreshChannels])

  const handleLeaseReady = useCallback((platform: PlatformId, lease: string | null) => {
    if (lease) {
      leasesRef.current[platform] = lease
    } else {
      delete leasesRef.current[platform]
    }
  }, [])

  const handleRegisterPaneActions = useCallback(
    (platform: PlatformId, actions: ChannelPaneActions | null) => {
      if (actions) {
        paneActionsRef.current[platform] = actions
      } else {
        delete paneActionsRef.current[platform]
      }
    },
    []
  )

  const performOneWaySyncSnapshot = useCallback(
    async (platform: PlatformId, mode: 'manual' | 'auto'): Promise<boolean> => {
      const st = statusMapRef.current[platform]
      if (
        syncingSetRef.current.has(platform) ||
        isChannelLockedStatus(st) ||
        !shouldTriggerAutoSync(st)
      ) {
        return false
      }
      if (mode === 'auto' && !browserBridge?.readSessionSnapshot) return false

      const descriptor =
        descriptors.find((d) => d.platform === platform) ?? DEFAULT_CHANNEL_REGISTRY[0]

      if (mode === 'manual') {
        setActionError(null)
      }

      syncingSetRef.current.add(platform)
      setSyncingPlatform(platform)
      try {
        if (!browserBridge?.readSessionSnapshot) {
          throw new Error(
            '当前环境未挂载 DSH Desktop readSessionSnapshot 桥接，请在二开版 DSH Desktop 中执行单向同步。'
          )
        }
        const lease = leasesRef.current[platform] || descriptor.partition
        const snapshot = await browserBridge.readSessionSnapshot(lease, descriptor.allowedDomains)
        const nextStatus = await apiClient.syncChannelSnapshot(platform, snapshot)
        setStatusMap((prev) => ({ ...prev, [platform]: nextStatus }))
        setAutoSyncHints((prev) => ({ ...prev, [platform]: null }))
        setActionError(null)
        onChannelStatusChangedRef.current?.(nextStatus)
        return nextStatus.state === 'human_gui' && Boolean(nextStatus.lastSyncedAt)
      } catch (err) {
        const message = (err as Error)?.message || `单向同步${descriptor.label}登录态失败`
        if (mode === 'manual') {
          setActionError(message)
        } else if (isSilentAutoSyncError(err)) {
          setAutoSyncHints((prev) => ({ ...prev, [platform]: null }))
        } else {
          setAutoSyncHints((prev) => ({ ...prev, [platform]: message }))
        }
        return false
      } finally {
        syncingSetRef.current.delete(platform)
        setSyncingPlatform((curr) => (curr === platform ? null : curr))
      }
    },
    [apiClient, browserBridge, descriptors]
  )

  const handleAutoSyncForPlatform = useCallback(
    (platform: PlatformId): Promise<boolean> => performOneWaySyncSnapshot(platform, 'auto'),
    [performOneWaySyncSnapshot]
  )

  const visibleDescriptors: readonly ChannelDescriptor[] = singlePlatform
    ? (() => {
        const matched =
          descriptors.find((d) => d.platform === singlePlatform) ??
          DEFAULT_CHANNEL_REGISTRY.find((d) => d.platform === singlePlatform)
        return matched ? [matched] : [DEFAULT_CHANNEL_REGISTRY[0]]
      })()
    : descriptors

  const activeDescriptor =
    visibleDescriptors.find((d) => d.platform === activePlatform) ?? visibleDescriptors[0]
  const activeStatus = statusMap[activePlatform]
  const activeIsAiLocked = isPlatformLocked(activeStatus)
  const activeIsManualHumanTakeover =
    activeStatus?.state === 'human_gui' && activeStatus.lockMode === 'manual_human_takeover'
  const activeSyncing = syncingPlatform === activePlatform
  const activeAutoSyncHint = autoSyncHints[activePlatform] ?? null
  const activeSyncDisplay = formatChannelSyncStatus(
    activePlatform,
    activeStatus,
    activeSyncing,
    activeAutoSyncHint
  )

  // Only mount a platform's `<webview>` once active, status has loaded, AND it is NOT locked by AI!
  // If a platform was already mounted prior to locking, it stays in `visitedPlatforms` frozen behind z-30 overlay.
  useEffect(() => {
    if (!isActive || !statusLoaded || activeIsAiLocked) return
    setVisitedPlatforms((prev) => {
      if (prev.has(activePlatform)) return prev
      const next = new Set(prev)
      next.add(activePlatform)
      return next
    })
  }, [activePlatform, isActive, statusLoaded, activeIsAiLocked])

  const handleGoHome = () => {
    if (activeIsAiLocked || activeStatus?.sessionTurnActive) return
    setActionError(null)
    clearRememberedBrowserUrl(activePlatform)
    paneActionsRef.current[activePlatform]?.navigateHome()
  }

  const handleTakeOver = useCallback(
    async (platform: PlatformId) => {
      if (modeSwitching) return
      const descriptor =
        descriptors.find((d) => d.platform === platform) ?? DEFAULT_CHANNEL_REGISTRY[0]
      setModeSwitching(true)
      setActionError(null)
      try {
        const nextStatus = await apiClient.switchChannelMode(
          platform,
          'human_gui',
          `HR 点击立即人工接管，已暂停 AI 工具并解锁${descriptor.label}浏览器`
        )
        setStatusMap((prev) => ({ ...prev, [platform]: nextStatus }))
        onChannelStatusChangedRef.current?.(nextStatus)
      } catch (err) {
        setActionError((err as Error).message || '立即人工接管失败')
      } finally {
        setModeSwitching(false)
      }
    },
    [apiClient, descriptors, modeSwitching]
  )

  const handleHandOverToAi = async () => {
    if (modeSwitching) return
    setModeSwitching(true)
    setActionError(null)
    try {
      if (browserBridge?.readSessionSnapshot) {
        const lease = leasesRef.current[activePlatform] || activeDescriptor.partition
        const snapshot = await browserBridge.readSessionSnapshot(
          lease,
          activeDescriptor.allowedDomains
        )
        await apiClient.syncChannelSnapshot(activePlatform, snapshot)
      }
      const nextStatus = await apiClient.switchChannelMode(activePlatform, 'ai_running')
      setStatusMap((prev) => ({ ...prev, [activePlatform]: nextStatus }))
      onChannelStatusChanged?.(nextStatus)
    } catch (err) {
      setActionError(
        (err as Error).message || `交由 AI 托管失败，请确认${activeDescriptor.label}已扫码登录`
      )
    } finally {
      setModeSwitching(false)
    }
  }

  const handleReleaseHumanTakeover = async () => {
    if (modeSwitching) return
    setModeSwitching(true)
    setActionError(null)
    try {
      const nextStatus = await apiClient.switchChannelMode(
        activePlatform,
        'release_human_takeover'
      )
      setStatusMap((prev) => ({ ...prev, [activePlatform]: nextStatus }))
      onChannelStatusChanged?.(nextStatus)
    } catch (err) {
      setActionError((err as Error).message || '恢复 AI 可用失败')
    } finally {
      setModeSwitching(false)
    }
  }

  const [clearingStop, setClearingStop] = useState(false)

  const handleClearPlatformStop = async () => {
    if (clearingStop || modeSwitching) return
    setClearingStop(true)
    setActionError(null)
    try {
      let snapshot: BrowserSessionSnapshot | undefined
      if (browserBridge?.readSessionSnapshot) {
        try {
          const lease = leasesRef.current[activePlatform] || activeDescriptor.partition
          snapshot = await browserBridge.readSessionSnapshot(lease, activeDescriptor.allowedDomains)
        } catch {
          snapshot = undefined
        }
      }
      if (apiClient.clearChannelStop) {
        const res = await apiClient.clearChannelStop(activePlatform, {
          confirmVerified: true,
          snapshot
        })
        setStatusMap((prev) => ({ ...prev, [activePlatform]: res.status }))
        setAutoSyncHints((prev) => ({ ...prev, [activePlatform]: null }))
        onChannelStatusChanged?.(res.status)
      } else if (snapshot) {
        const nextStatus = await apiClient.syncChannelSnapshot(activePlatform, snapshot)
        setStatusMap((prev) => ({ ...prev, [activePlatform]: nextStatus }))
        onChannelStatusChanged?.(nextStatus)
      }
    } catch (err) {
      setActionError((err as Error).message || '解除平台安全暂停失败，请确认官网账号状态后重试')
    } finally {
      setClearingStop(false)
    }
  }

  const handleResumeAfterIntervention = async () => {
    if (modeSwitching) return
    setModeSwitching(true)
    setActionError(null)
    try {
      let snapshot: BrowserSessionSnapshot | undefined
      if (browserBridge?.readSessionSnapshot) {
        const lease = leasesRef.current[activePlatform] || activeDescriptor.partition
        snapshot = await browserBridge.readSessionSnapshot(
          lease,
          activeDescriptor.allowedDomains
        )
      }
      const isStopPause =
        Boolean(activeStatus?.workspaceWarning?.canClearStop) ||
        /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD/i.test(
          activeStatus?.interventionCode || ''
        )
      if (isStopPause && apiClient.clearChannelStop) {
        await apiClient.clearChannelStop(activePlatform, {
          confirmVerified: true,
          snapshot
        })
      } else if (snapshot) {
        await apiClient.syncChannelSnapshot(activePlatform, snapshot)
      }
      const nextStatus = await apiClient.switchChannelMode(
        activePlatform,
        'resume_after_intervention'
      )
      setStatusMap((prev) => ({ ...prev, [activePlatform]: nextStatus }))
      onChannelStatusChanged?.(nextStatus)
    } catch (err) {
      setActionError((err as Error).message || '恢复 AI 托管失败，请确认已完成安全验证或重登')
    } finally {
      setModeSwitching(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-canvas">
      {/* Top Channel Switcher (or Single-Platform Identity Header) & Active Channel Sync Bar */}
      <div
        data-window-drag="true"
        className="flex min-h-[36px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-bg-subtle px-2.5 py-1 text-[11.5px]"
      >
        {singlePlatform ? (
          <div
            data-testid={`channel-single-header-${singlePlatform}`}
            className="flex items-center gap-2"
          >
            <span className="text-[12.5px] font-semibold text-text-primary">
              {activeDescriptor.label}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                activeStatus?.state === 'ai_running' || activeStatus?.state === 'syncing_to_ai'
                  ? 'bg-accent-ai-soft text-accent-ai'
                  : activeStatus?.state === 'intervention_required' ||
                      (activeStatus?.state === 'human_gui' &&
                        activeStatus?.lockMode === 'manual_human_takeover')
                    ? 'bg-status-warning-bg text-status-warning'
                    : activeStatus?.state === 'human_gui'
                      ? 'bg-status-success-bg text-status-success'
                      : 'bg-bg-inset text-text-muted'
              }`}
            >
              {(activeStatus?.state === 'ai_running' ||
                activeStatus?.state === 'syncing_to_ai') && (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-ai" />
              )}
              <span>
                {activeStatus?.state === 'human_gui' &&
                activeStatus?.lockMode === 'manual_human_takeover'
                  ? '人工接管中'
                  : controlStateLabel(activeStatus?.state ?? 'logged_out')}
              </span>
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-1">
            {visibleDescriptors.map((ch) => {
              const active = activePlatform === ch.platform
              const st = statusMap[ch.platform]
              return (
                <button
                  key={ch.platform}
                  type="button"
                  data-testid={`channel-tab-${ch.platform}`}
                  onClick={() => handleSelectPlatform(ch.platform)}
                  className={`inline-flex h-[24px] items-center gap-1 rounded-md px-2 text-[11.5px] whitespace-nowrap transition-colors ${
                    active
                      ? 'bg-bg-canvas font-medium text-text-primary shadow-2xs ring-1 ring-border-default'
                      : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                  }`}
                >
                  <span>{ch.shortLabel}</span>
                  <span
                    className={`inline-flex items-center gap-1 rounded px-1.5 text-[9.5px] font-medium ${
                      st?.state === 'ai_running' || st?.state === 'syncing_to_ai'
                        ? 'bg-accent-ai-soft text-accent-ai'
                        : st?.state === 'intervention_required' ||
                            (st?.state === 'human_gui' &&
                              st?.lockMode === 'manual_human_takeover')
                          ? 'bg-status-warning-bg text-status-warning'
                          : st?.state === 'human_gui'
                            ? 'bg-status-success-bg text-status-success'
                            : 'bg-bg-inset text-text-muted'
                    }`}
                  >
                    {(st?.state === 'ai_running' || st?.state === 'syncing_to_ai') && (
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent-ai" />
                    )}
                    <span>
                      {st?.state === 'human_gui' && st?.lockMode === 'manual_human_takeover'
                        ? '人工接管中'
                        : controlStateLabel(st?.state ?? 'logged_out')}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* Active Platform Mode Switch + One-Way Sync Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid={
              activePlatform === 'liepin'
                ? 'liepin-sync-status'
                : `${activePlatform}-sync-status`
            }
            title={`${activeSyncDisplay.title}\n${ANTI_RISK_DEVICE_HYGIENE_NOTICE}`}
            className={`inline-flex max-w-[260px] items-center gap-1.5 truncate rounded-md px-2 py-0.5 text-[11px] ${
              activeSyncDisplay.synced
                ? 'bg-status-success-bg/70 text-status-success'
                : activeStatus?.workspaceWarning || activeAutoSyncHint
                  ? 'bg-status-warning-bg/80 text-status-warning'
                  : 'bg-bg-inset text-text-secondary'
            }`}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                activeSyncDisplay.synced
                  ? 'bg-status-success'
                  : activeSyncing
                    ? 'animate-pulse bg-accent-ai'
                    : activeStatus?.workspaceWarning || activeAutoSyncHint
                      ? 'bg-status-warning'
                      : 'bg-text-muted'
              }`}
            />
            <span className="truncate">{activeSyncDisplay.text}</span>
          </span>

          {activeIsAiLocked ? (
            <button
              type="button"
              disabled={modeSwitching || Boolean(activeStatus?.sessionTurnActive)}
              title={
                activeStatus?.sessionTurnActive
                  ? 'AI 会话运行中，请先等待或停止左侧会话'
                  : `暂停 AI 工具并解锁${activeDescriptor.label}浏览器`
              }
              onClick={() => {
                if (activeStatus?.sessionTurnActive) return
                void handleTakeOver(activePlatform)
              }}
              className="inline-flex h-[24px] items-center gap-1 rounded-md bg-action-primary-bg px-2 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Hand className="h-3 w-3" />
              <span>立即人工接管</span>
            </button>
          ) : activeStatus?.state === 'human_gui' ? (
            <>
              <button
                type="button"
                disabled={modeSwitching || activeSyncing}
                onClick={() => void handleHandOverToAi()}
                title={`先单向同步最新登录态，再手动切入 AI 托管并锁定${activeDescriptor.label}页；空闲时 AI 运行任务也会自动接管并锁定`}
                className="inline-flex h-[24px] items-center gap-1 rounded-md border border-accent-ai-border bg-accent-ai-soft px-2 text-[11px] font-medium text-accent-ai hover:opacity-90 disabled:opacity-50"
              >
                <Bot className="h-3 w-3" />
                <span>交由 AI 托管</span>
              </button>
              {activeIsManualHumanTakeover && (
                <button
                  type="button"
                  disabled={modeSwitching}
                  onClick={() => void handleReleaseHumanTakeover()}
                  title="退出人工独占接管，恢复空闲态（AI 发起任务时将自动接管并锁定页面）"
                  className="inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                >
                  <span>恢复 AI 可用</span>
                </button>
              )}
            </>
          ) : null}

          <button
            type="button"
            data-testid={`${activePlatform}-home-btn`}
            disabled={activeIsAiLocked || Boolean(activeStatus?.sessionTurnActive)}
            onClick={handleGoHome}
            title={
              activeIsAiLocked || activeStatus?.sessionTurnActive
                ? 'AI 会话正在托管操作该平台，锁态下禁止跳转'
                : `返回${activeDescriptor.label}默认首页并重置记忆页面`
            }
            className="inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Home className="h-3 w-3" />
            <span>回首页</span>
          </button>

          <button
            type="button"
            disabled={activeSyncing || activeIsAiLocked || Boolean(activeStatus?.sessionTurnActive)}
            onClick={() => {
              if (activeIsAiLocked || activeStatus?.sessionTurnActive) return
              void performOneWaySyncSnapshot(activePlatform, 'manual')
            }}
            title={
              activeIsAiLocked || activeStatus?.sessionTurnActive
                ? 'AI 会话正在托管操作该平台，锁态下禁止同步登录态'
                : '严格单向从浏览器读取最新 Cookie + UA 至 0600 会话文件（零反向写 Cookie）'
            }
            className="inline-flex h-[24px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium text-text-primary hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${activeSyncing ? 'animate-spin' : ''}`} />
            <span>{activeSyncing ? '单向同步中…' : '单向同步登录态'}</span>
          </button>

          {headerAction}
        </div>
      </div>

      {/* Manual Human Takeover Banner */}
      {activeIsManualHumanTakeover && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg/70 px-3 py-1.5 text-[11.5px] text-status-warning">
          <div className="flex min-w-0 items-center gap-1.5">
            <Hand className="h-3.5 w-3.5 shrink-0" />
            <span>
              当前为人工独占接管状态：AI {activeDescriptor.label}工具已强互斥暂停（防人机并发风控）。操作完成后请点击「交由 AI 托管」或「恢复 AI 可用」。
            </span>
          </div>
        </div>
      )}

      {/* Risk / Auth Intervention Amber Bar */}
      {activeStatus?.state === 'intervention_required' && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold">
                AI 协议工具已自动暂停并解锁{activeDescriptor.label}页 · 请人工完成验证或重登
              </div>
              <div className="mt-0.5 opacity-95">
                {activeStatus.interventionReason ||
                  `检测到${activeDescriptor.label}风控拦截或登录态失效，请在下方常驻页面处理完成后点击继续。`}
              </div>
              <div
                data-testid={`${activePlatform}-risk-hygiene-notice`}
                className="mt-1 text-[11px] opacity-90"
              >
                {ANTI_RISK_DEVICE_HYGIENE_NOTICE}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleResumeAfterIntervention()}
            className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover"
          >
            <Sparkles className="h-3 w-3" />
            <span>处理完成，继续 AI</span>
          </button>
        </div>
      )}

      {/* Non-Risk Workspace / Config / Platform-Stop Notice Bar */}
      {activeStatus?.state !== 'intervention_required' && activeStatus?.workspaceWarning && (() => {
        const warn = activeStatus.workspaceWarning
        const isStopPause =
          Boolean(warn.canClearStop) ||
          /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD/i.test(warn.code)
        return (
          <div
            data-testid={isStopPause ? `${activePlatform}-stop-pause-banner` : undefined}
            className={`flex shrink-0 items-center justify-between gap-3 border-b px-3 py-2 text-[11.5px] ${
              isStopPause
                ? 'border-status-warning-border bg-status-warning-bg/70 text-status-warning'
                : 'border-border-default bg-bg-subtle text-text-secondary'
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              {isStopPause ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-warning" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent-ai" />
              )}
              <div className="min-w-0 flex-1">
                <div className="font-medium text-text-primary">
                  {isStopPause
                    ? `${activeDescriptor.label}安全暂停保护（已暂停自动访问）`
                    : `工作区配置提示（${warn.code}）`}
                </div>
                <div>{warn.message}</div>
                {warn.remediation && (
                  <div className="mt-0.5 text-[11px] text-text-muted">
                    {isStopPause ? warn.remediation : `建议：${warn.remediation}`}
                  </div>
                )}
                {isStopPause && (
                  <div
                    data-testid={`${activePlatform}-stop-risk-hygiene-notice`}
                    className="mt-1 text-[11px] opacity-90"
                  >
                    {ANTI_RISK_DEVICE_HYGIENE_NOTICE}
                  </div>
                )}
              </div>
            </div>
            {isStopPause && (
              <button
                type="button"
                data-testid={`${activePlatform}-clear-stop-btn`}
                disabled={clearingStop || modeSwitching}
                onClick={() => void handleClearPlatformStop()}
                className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${clearingStop ? 'animate-spin' : ''}`} />
                <span>
                  {clearingStop ? '正在恢复并核验…' : '已确认账号正常，解除暂停并重试'}
                </span>
              </button>
            )}
          </div>
        )
      })()}

      {/* Restrained Anti-Risk Status Notice (shown when no top risk/stop banner is already displaying it) */}
      {activeStatus?.state !== 'intervention_required' &&
        !(
          activeStatus?.workspaceWarning &&
          (Boolean(activeStatus.workspaceWarning.canClearStop) ||
            /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD/i.test(
              activeStatus.workspaceWarning.code
            ))
        ) && (
          <div
            data-testid={`${activePlatform}-anti-risk-status-tip`}
            className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle bg-bg-subtle/60 px-3 py-1 text-[11px] text-text-muted"
          >
            <Info className="h-3 w-3 shrink-0 opacity-80" />
            <span className="truncate" title={ANTI_RISK_DEVICE_HYGIENE_NOTICE}>
              防风控提示：{ANTI_RISK_DEVICE_HYGIENE_NOTICE}
            </span>
          </div>
        )}

      {/* Non-Silent Auto-Sync Error Notice Bar */}
      {!actionError && activeAutoSyncHint && (
        <div
          data-testid={`${activePlatform}-auto-sync-hint`}
          className="flex shrink-0 items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg/80 px-3 py-1.5 text-[11.5px] text-status-warning"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate" title={activeAutoSyncHint}>
              自动同步提示：{activeAutoSyncHint}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setAutoSyncHints((prev) => ({ ...prev, [activePlatform]: null }))}
            className="shrink-0 text-[11px] underline"
          >
            关闭
          </button>
        </div>
      )}

      {/* Action Error Toast */}
      {actionError && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-status-danger-border bg-status-danger-bg px-3 py-1.5 text-[11.5px] text-status-danger">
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

      {/* Persistent Webview Stack (Lazy-Mounted ONLY when unlocked; NEVER mounts other platforms in singlePlatform mode or any locked platform's `<webview>`!) */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {visibleDescriptors.map((ch) => {
          if (!visitedPlatforms.has(ch.platform)) return null
          const st = statusMap[ch.platform]
          return (
            <PersistentChannelWebviewPane
              key={ch.platform}
              descriptor={ch}
              visible={activePlatform === ch.platform}
              status={st}
              isAiLocked={isPlatformLocked(st)}
              modeSwitching={modeSwitching}
              nowMs={nowMs}
              browserBridge={browserBridge}
              onLeaseReady={handleLeaseReady}
              onRegisterPaneActions={handleRegisterPaneActions}
              onTriggerAutoSync={handleAutoSyncForPlatform}
              onTakeOver={handleTakeOver}
            />
          )
        })}

        {!visitedPlatforms.has(activePlatform) && activeIsAiLocked && (
          <div
            data-testid={`${activePlatform}-locked-unmounted-card`}
            className="flex h-full w-full flex-col items-center justify-center bg-bg-canvas p-6 text-center select-none"
          >
            <div className="w-[420px] max-w-full space-y-3 rounded-[10px] border border-accent-ai-border bg-bg-elevated p-5 text-center shadow-lg">
              <div className="relative mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-accent-ai-soft text-accent-ai">
                <span className="absolute inset-0 animate-ping rounded-full bg-accent-ai/25" />
                <Bot className="relative h-5 w-5" />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-center gap-1.5 text-[14px] font-semibold text-text-primary">
                  <Lock className="h-3.5 w-3.5 shrink-0 text-accent-ai" />
                  <span>AI 会话正在执行任务并托管{activeDescriptor.label}</span>
                </div>
                <p className="text-[12px] leading-relaxed text-text-secondary">
                  AI 会话正在执行任务并托管该平台，当前已禁止打开或跳转页面，会话结束后自动恢复。
                </p>
              </div>
              <div className="font-mono tabular-nums rounded-md bg-bg-subtle py-1.5 text-[12px] text-accent-ai">
                已托管时长：{formatElapsedTimer(activeStatus?.aiStartedAt ?? null, nowMs)}
              </div>
              {activeStatus?.sessionTurnActive ? (
                <div
                  data-testid={`${activePlatform}-session-turn-locked-notice`}
                  className="rounded-md border border-accent-ai-border/70 bg-accent-ai-soft/70 px-3 py-2 text-[11.5px] font-medium text-accent-ai"
                >
                  AI 会话运行中，禁止人工接管 · 会话结束后将自动解除锁定恢复人工模式
                </div>
              ) : (
                <button
                  type="button"
                  disabled={modeSwitching}
                  onClick={() => void handleTakeOver(activePlatform)}
                  className="inline-flex h-[32px] items-center justify-center gap-1.5 rounded-md bg-action-primary-bg px-4 text-[12.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                >
                  <Hand className="h-3.5 w-3.5" />
                  <span>立即人工接管</span>
                </button>
              )}
            </div>
          </div>
        )}

        {!visitedPlatforms.has(activePlatform) && !activeIsAiLocked && !statusLoaded && (
          <div className="flex h-full w-full items-center justify-center text-[12px] text-text-muted">
            正在核验{activeDescriptor.label}渠道状态…
          </div>
        )}
      </div>
    </div>
  )
}

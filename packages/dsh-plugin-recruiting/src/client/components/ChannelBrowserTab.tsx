import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  Edit3,
  Hand,
  Home,
  Lock,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  X
} from 'lucide-react'
import {
  buildChannelSlotPartition,
  DEFAULT_CHANNEL_REGISTRY,
  formatPlatformDisabledMessage,
  makeChannelSlotKey,
  normalizeDisabledPlatforms,
  PLATFORM_DISPLAY_LABELS,
  PLATFORM_TO_BOT_HANDLE
} from '../../shared/channels.js'
import { previewDedicatedBotIdentity } from '../../shared/pinyin-slug.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  MAX_CHANNEL_ACCOUNT_SLOTS,
  type ChannelAccountSlotStatusView,
  type ChannelDescriptor,
  type ChannelReconcileStaleLockResult,
  type ChannelSessionStatus,
  type ChannelSlotKey,
  type PlatformId,
  type StaleLockConfirmDisposition
} from '../../shared/types.js'
import {
  attachBrowserTabUrlMemory,
  clearRememberedBrowserUrl,
  loadRememberedBrowserUrl
} from '../lib/browser-tab-url-memory.js'
import {
  attachChannelWebviewAutoSync,
  createSlotStatusGenerationTracker,
  DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  isAuthExpiredChannelStatus,
  isChannelLockedStatus,
  isTransportAutoSyncError,
  mergeSlotStatusMapMonotonic,
  resolveChannelInitialUrl,
  shouldAcceptIncomingSlotStatus,
  shouldAutoRedirectWebviewToLogin,
  type SlotStatusGenerationTracker,
  shouldTriggerAutoSync,
  type AutoSyncAttemptOutcome,
  type LiepinAutoSyncHandle
} from '../lib/channel-auto-sync.js'
import { formatElapsedTimer } from '../lib/review-utils.js'
import {
  cycleWebviewZoomFactor,
  loadWebviewZoomFactor,
  saveWebviewZoomFactor,
  useEmbeddedFullWidth,
  type WebviewZoomFactor
} from '../lib/embedded-viewport-controls.js'
import type { DesktopBrowserBridge, RecruitingApiClient } from '../types.js'
import {
  EMPTY_MULTI_PAGE_NAV_STATE,
  MultiPageWebviewStack,
  WebviewNavControls,
  type MultiPageNavState,
  type MultiPageWebviewHandle,
  type WebviewElementLike
} from './MultiPageWebviewStack.js'

/** Exported for legacy reference only; intentionally never rendered on recruiting platform pages. */
export const ANTI_RISK_DEVICE_HYGIENE_NOTICE =
  '建议一机一号专用，切勿在多台电脑短时间切换同一招聘账号；若平台显示 24 小时限制请静待倒计时归零，切勿反复点重试。'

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
  /** Optional initial disabled platforms (hydrated from host `/channels` on mount as well). */
  initialDisabledPlatforms?: readonly PlatformId[]
  /** Optional initial slot views (e.g. for SSR/testing hydration before mount effect). */
  initialSlotsByPlatform?: Partial<Record<PlatformId, ChannelAccountSlotStatusView[]>>
  onChannelStatusChanged?: (status: ChannelSessionStatus) => void
  /** Opens a specific dedicated Bot chat in the left Bots rail (e.g. `@boss`, `@boss-limin`). */
  onOpenBotChat?: (handle: string, prefillText?: string) => void
  headerAction?: ReactNode
}

function getPlatformSemanticCssVars(platform: PlatformId): {
  fg: string
  bg: string
  border: string
} {
  const tokenKey = platform === '51job' ? '51job' : platform
  return {
    fg: `var(--plat-${tokenKey}-fg)`,
    bg: `var(--plat-${tokenKey}-bg)`,
    border: `var(--plat-${tokenKey}-border)`
  }
}

interface ChannelPaneActions {
  navigateHome: () => void
  goBack: () => void
  goForward: () => void
  reload: () => void
  cancelPendingAutoSync?: () => void
}

interface PersistentChannelWebviewPaneProps {
  descriptor: ChannelDescriptor
  accountId: string
  slotKey: ChannelSlotKey
  slotLabel: string
  partition: string
  visible: boolean
  status?: ChannelSessionStatus
  isAiLocked: boolean
  zoomFactor?: number
  modeSwitching: boolean
  nowMs: number
  browserBridge?: DesktopBrowserBridge | null
  onLeaseReady: (slotKey: ChannelSlotKey, lease: string | null) => void
  onRegisterPaneActions: (slotKey: ChannelSlotKey, actions: ChannelPaneActions | null) => void
  onNavStateChange: (slotKey: ChannelSlotKey, navState: MultiPageNavState) => void
  onTriggerAutoSync: (
    platform: PlatformId,
    accountId: string
  ) => Promise<AutoSyncAttemptOutcome>
  onTakeOver: (platform: PlatformId, accountId: string) => Promise<void>
}

function PersistentChannelWebviewPane({
  descriptor,
  accountId,
  slotKey,
  slotLabel,
  partition,
  visible,
  status,
  isAiLocked,
  zoomFactor = 1,
  modeSwitching,
  nowMs,
  browserBridge,
  onLeaseReady,
  onRegisterPaneActions,
  onNavStateChange,
  onTriggerAutoSync,
  onTakeOver
}: PersistentChannelWebviewPaneProps) {
  const stackHandleRef = useRef<MultiPageWebviewHandle | null>(null)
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
  const onNavStateChangeRef = useRef(onNavStateChange)
  const allowedDomainsRef = useRef(descriptor.allowedDomains)
  allowedDomainsRef.current = descriptor.allowedDomains
  const [webviewState, setWebviewState] = useState<'idle' | 'ready' | 'fallback' | 'error'>('idle')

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
    const el = stackHandleRef.current?.getPrimaryWebview()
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
      stackHandleRef.current?.navigatePrimary(descriptor.loginUrl, { focusPrimary: true })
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
    onNavStateChangeRef.current = onNavStateChange
  }, [onNavStateChange])

  useEffect(() => {
    isAiLockedRef.current = isAiLocked
    if (isAiLocked) {
      autoSyncHandleRef.current?.cancelPending()
    }
  }, [isAiLocked])

  const resolveInitialUrl = useCallback(() => {
    const rememberedUrl = loadRememberedBrowserUrl(descriptor.platform, {
      allowedDomains: allowedDomainsRef.current,
      accountId
    })
    return resolveChannelInitialUrl(
      {
        platform: descriptor.platform,
        homeUrl: descriptor.homeUrl,
        loginUrl: descriptor.loginUrl
      },
      statusRef.current,
      rememberedUrl
    )
  }, [descriptor.platform, descriptor.homeUrl, descriptor.loginUrl, accountId])

  const handlePrimaryWebviewAttached = useCallback(
    (webview: WebviewElementLike) => {
      let active = true
      const autoSyncHandle = attachChannelWebviewAutoSync({
        platform: descriptor.platform,
        webview,
        debounceMs: DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
        cooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
        canSync: () =>
          active &&
          typeof browserBridge?.readSessionSnapshot === 'function' &&
          !isAiLockedRef.current &&
          shouldTriggerAutoSync(statusRef.current),
        onTriggerSync: () => onTriggerAutoSyncRef.current(descriptor.platform, accountId)
      })
      autoSyncHandleRef.current = autoSyncHandle

      const urlMemoryHandle = attachBrowserTabUrlMemory({
        channel: descriptor.platform,
        accountId,
        webview,
        allowedDomains: allowedDomainsRef.current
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
    [browserBridge, descriptor.platform, accountId]
  )

  const handlePrimaryLeaseChange = useCallback(
    (lease: string | null) => {
      onLeaseReadyRef.current(slotKey, lease)
    },
    [slotKey]
  )

  const handlePrimaryStateChange = useCallback(
    (nextState: 'idle' | 'ready' | 'fallback' | 'error') => {
      setWebviewState(nextState)
    },
    []
  )

  const handleNavStateChange = useCallback(
    (nextNav: MultiPageNavState) => {
      onNavStateChangeRef.current(slotKey, nextNav)
    },
    [slotKey]
  )

  const handleStackReady = useCallback(
    (handle: MultiPageWebviewHandle | null) => {
      stackHandleRef.current = handle
      if (handle) {
        onRegisterPaneActionsRef.current(slotKey, {
          navigateHome: () => {
            if (isAiLockedRef.current) return
            autoSyncHandleRef.current?.cancelPending()
            handle.navigatePrimary(descriptor.homeUrl, { focusPrimary: true })
          },
          goBack: () => handle.goBack(),
          goForward: () => handle.goForward(),
          reload: () => handle.reload(),
          cancelPendingAutoSync: () => autoSyncHandleRef.current?.cancelPending()
        })
      } else {
        onRegisterPaneActionsRef.current(slotKey, null)
      }
    },
    [slotKey, descriptor.homeUrl]
  )

  const isDefaultSlot = accountId === DEFAULT_ACCOUNT_SLOT_ID
  const paneTestId = isDefaultSlot
    ? `channel-pane-${descriptor.platform}`
    : `channel-pane-${slotKey}`
  const lockOverlayTestId = isDefaultSlot
    ? descriptor.platform === 'liepin'
      ? 'liepin-ai-lock-overlay'
      : `${descriptor.platform}-ai-lock-overlay`
    : `${slotKey}-ai-lock-overlay`
  const stackTestIdPrefix = isDefaultSlot ? descriptor.platform : slotKey

  return (
    <div
      data-testid={paneTestId}
      data-slot-key={slotKey}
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
      <MultiPageWebviewStack
        partition={partition}
        primaryTabLabel={`${descriptor.shortLabel}主页面`}
        browserBridge={browserBridge}
        resolveInitialUrl={resolveInitialUrl}
        onPrimaryWebviewAttached={handlePrimaryWebviewAttached}
        onPrimaryLeaseChange={handlePrimaryLeaseChange}
        onPrimaryStateChange={handlePrimaryStateChange}
        onNavStateChange={handleNavStateChange}
        onHandleReady={handleStackReady}
        isLocked={isAiLocked}
        zoomFactor={zoomFactor}
        testIdPrefix={stackTestIdPrefix}
        errorFallbackMessage={`初始化${descriptor.label}持久化浏览器失败`}
        renderFallback={() => (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
              <div className="text-[13.5px] font-semibold text-text-primary">
                {descriptor.label}常驻官方浏览器（{partition}）
              </div>
              <p className="text-[12px] leading-relaxed text-text-secondary">
                在二开版 DeepSeek Harness Desktop 中此处常驻保活{' '}
                <code className="font-mono text-[11px]">&lt;webview&gt;</code> 访问{' '}
                <span className="font-mono">{resolveChannelInitialUrl(descriptor, status)}</span>
                ；扫码登录后重启不掉线，通过严格单向只读{' '}
                <code className="font-mono text-[11px]">readSessionSnapshot</code> 同步登录态。
              </p>
              <div className="rounded-md border border-border-subtle bg-bg-canvas p-2.5 text-left text-[11.5px] text-text-secondary">
                <div>当前账号槽位：{slotLabel}</div>
                {status?.accountName && (
                  <div className="mt-1">
                    已核{descriptor.shortLabel}账号：{status.accountName}
                  </div>
                )}
                <div className="mt-1">域名白名单：{descriptor.allowedDomains.join(', ')}</div>
              </div>
            </div>
          </div>
        )}
      />

      {/* AI Running DOM Lock Overlay (Full-coverage z-30 barrier: blocks ALL human interaction without destroying webview!) */}
      {isAiLocked && (
        <div
          data-testid={lockOverlayTestId}
          data-slot-key={slotKey}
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
                <span>
                  AI 正在执行{descriptor.label}任务
                  {!isDefaultSlot ? ` · ${slotLabel}` : ''}
                </span>
              </div>
              <p className="text-[12px] leading-relaxed text-text-secondary">
                {status?.activeActionLabel ||
                  `AI 正在串行执行${descriptor.label}寻聘任务，已临时锁定当前账号页面（不影响同平台其他账号操作）。`}
              </p>
            </div>
            <div className="font-mono tabular-nums rounded-md bg-bg-subtle py-1.5 text-[12px] text-accent-ai">
              已托管时长：{formatElapsedTimer(status?.aiStartedAt ?? null, nowMs)}
            </div>
            {status?.sessionTurnActive ? (
              <div
                data-testid={
                  isDefaultSlot
                    ? `${descriptor.platform}-session-turn-locked-notice`
                    : `${slotKey}-session-turn-locked-notice`
                }
                className="rounded-md border border-accent-ai-border/70 bg-accent-ai-soft/70 px-3 py-2 text-[11.5px] font-medium text-accent-ai"
              >
                AI 会话运行中 · 结束后将自动解除锁定
              </div>
            ) : (
              <button
                type="button"
                disabled={modeSwitching}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={() => void onTakeOver(descriptor.platform, accountId)}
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

export interface OneClickSafeRecoveryFollowup {
  readonly confirmDisposition: StaleLockConfirmDisposition
  readonly requestId?: string
  readonly settleAllHistorical?: boolean
  readonly reason: string
}

/**
 * Item #336: Deterministic follow-up disposition router for the `"确认恢复（不重发）"` button.
 * - Proven-unsubmitted dead locks (`pidAlive === false && hasSubmission === false && !unreadable`,
 *   including `missing-receipt` / `prepared` with `ageHours < 24`) ALWAYS route to `confirmed-not-sent`
 *   and NEVER fall into the 24-hour `abandoned-no-retry` legacy batch path.
 * - Fail-closed: NEVER returns a follow-up settle when `pidAlive === true`, `unreadable === true`,
 *   or `<24h` `hasSubmission === true` (`canConfirmSettle === false && canAbandonHistorical === false`).
 */
export function resolveOneClickSafeRecoveryFollowup(
  res: ChannelReconcileStaleLockResult
): OneClickSafeRecoveryFollowup | null {
  if (res.cleared || res.lock?.pidAlive === true || res.lock?.unreadable === true) {
    return null
  }
  const reqId = res.evidence?.requestId ?? res.lock?.requestId ?? undefined
  const isProvenUnsubmittedDeadLock = Boolean(
    res.lock &&
      res.lock.pidAlive === false &&
      res.lock.hasSubmission === false &&
      (res.lock.provenPreSubmission === true ||
        res.lock.receiptState === 'missing-receipt' ||
        res.lock.intentStatus === 'prepared')
  )
  if (
    isProvenUnsubmittedDeadLock ||
    (res.canConfirmSettle && res.recommendedDisposition === 'confirmed-not-sent')
  ) {
    return {
      ...(reqId ? { requestId: reqId } : {}),
      confirmDisposition: 'confirmed-not-sent',
      reason: isProvenUnsubmittedDeadLock
        ? 'HR 一键安全恢复：预提交死锁无提交回执（hasSubmission=false，pidAlive=false），离线 confirmed-not-sent 归档结案且绝不重发'
        : 'HR 一键安全恢复：只读核实未发出，安全归档残留锁且绝不重发'
    }
  }
  if (res.canConfirmSettle && res.recommendedDisposition === 'confirmed-sent') {
    return {
      ...(reqId ? { requestId: reqId } : {}),
      confirmDisposition: 'confirmed-sent',
      reason: 'HR 一键安全恢复：只读核实已发出，安全归档结案且绝不重发'
    }
  }
  if (res.canAbandonHistorical && res.lock?.hasSubmission !== true) {
    return {
      settleAllHistorical: true,
      confirmDisposition: 'abandoned-no-retry',
      reason: 'HR 一键安全恢复：安全归档历史未决记录并恢复自动寻聘（永不重发）'
    }
  }
  return null
}

function resolveSlotDisplayName(
  slot: Pick<ChannelAccountSlotStatusView, 'label' | 'labelCustomized' | 'accountName'>,
  status?: ChannelSessionStatus
): string {
  const realName = status?.accountName?.trim() || slot.accountName?.trim() || ''
  if (slot.labelCustomized === true) {
    return slot.label
  }
  return realName || slot.label
}

function synthesizeDefaultSlotView(
  platform: PlatformId,
  status?: ChannelSessionStatus
): ChannelAccountSlotStatusView {
  const slotKey = makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)
  const partition = status?.partition || buildChannelSlotPartition(platform, DEFAULT_ACCOUNT_SLOT_ID)
  const effectiveStatus: ChannelSessionStatus = status ?? {
    platform,
    slotId: DEFAULT_ACCOUNT_SLOT_ID,
    slotKey,
    accountLabel: '主账号',
    partition,
    isDefault: true,
    state: 'logged_out',
    accountName: null,
    accountId: null,
    companyName: null,
    quotaSummary: null,
    interventionReason: null,
    interventionCode: null,
    aiStartedAt: null,
    lastSyncedAt: null,
    officialViewLocked: false,
    protocolAllowed: false,
    sessionTurnActive: false,
    updatedAt: new Date(0).toISOString()
  }
  return {
    platform,
    accountId: DEFAULT_ACCOUNT_SLOT_ID,
    slotKey,
    label: status?.accountLabel || '主账号',
    isDefault: true,
    createdAt: effectiveStatus.updatedAt,
    partition,
    state: effectiveStatus.state,
    accountName: effectiveStatus.accountName,
    remoteAccountId: effectiveStatus.accountId,
    companyName: effectiveStatus.companyName,
    isAiRunning:
      effectiveStatus.state === 'ai_running' ||
      effectiveStatus.state === 'syncing_to_ai' ||
      effectiveStatus.state === 'pausing_ai',
    hasHold: effectiveStatus.state === 'intervention_required',
    status: effectiveStatus
  }
}

export function ChannelBrowserTab({
  apiClient,
  browserBridge,
  isActive = true,
  initialPlatform = 'liepin',
  singlePlatform,
  initialDisabledPlatforms,
  initialSlotsByPlatform,
  onChannelStatusChanged,
  onOpenBotChat,
  headerAction
}: ChannelBrowserTabProps) {
  const [selectedPlatform, setSelectedPlatform] = useState<PlatformId>(
    singlePlatform ?? initialPlatform
  )
  const activePlatform: PlatformId = singlePlatform ?? selectedPlatform
  // NEVER preload any locked slot: only mount a slot's `<webview>`
  // after channel statuses are loaded AND that slot is NOT AI-locked / active in a turn!
  const [visitedSlots, setVisitedSlots] = useState<Set<ChannelSlotKey>>(
    () => new Set<ChannelSlotKey>()
  )
  // Item #332: After an automated `auto_turn` releases to idle `human_gui` (`manualTakeover: false`),
  // keep `<webview>` in lightweight standby until HR clicks "进入人工页面 / 打开官方页" or needs
  // manual intervention (`manual_human_takeover` / `intervention_required` / `paused_risk` / `logged_out`).
  const [autoTurnStandbySlots, setAutoTurnStandbySlots] = useState<Set<ChannelSlotKey>>(
    () => new Set<ChannelSlotKey>()
  )
  const autoTurnStandbySlotsRef = useRef<Set<ChannelSlotKey>>(new Set())
  const prevSlotModeRef = useRef<
    Map<ChannelSlotKey, { state?: ChannelSessionStatus['state']; lockMode?: ChannelSessionStatus['lockMode'] }>
  >(new Map())
  const [statusLoaded, setStatusLoaded] = useState(false)
  const [sseDegraded, setSseDegraded] = useState(false)
  const [descriptors, setDescriptors] = useState<readonly ChannelDescriptor[]>(
    DEFAULT_CHANNEL_REGISTRY
  )
  const [disabledPlatforms, setDisabledPlatforms] = useState<PlatformId[]>(() =>
    normalizeDisabledPlatforms(initialDisabledPlatforms)
  )
  const [slotStatusMap, setSlotStatusMap] = useState<
    Partial<Record<ChannelSlotKey, ChannelSessionStatus>>
  >({})
  const slotGenerationTrackerRef = useRef<SlotStatusGenerationTracker>(
    createSlotStatusGenerationTracker()
  )
  const [slotsByPlatform, setSlotsByPlatform] = useState<
    Partial<Record<PlatformId, ChannelAccountSlotStatusView[]>>
  >(() => initialSlotsByPlatform ?? {})
  const [selectedAccountByPlatform, setSelectedAccountByPlatform] = useState<
    Partial<Record<PlatformId, string>>
  >({})
  const [syncingSlotKey, setSyncingSlotKey] = useState<ChannelSlotKey | null>(null)
  const [modeSwitching, setModeSwitching] = useState(false)
  const [navStateBySlot, setNavStateBySlot] = useState<Partial<Record<ChannelSlotKey, MultiPageNavState>>>(
    {}
  )
  const [zoomByPlatform, setZoomByPlatform] = useState<Record<PlatformId, WebviewZoomFactor>>(() => ({
    liepin: loadWebviewZoomFactor('liepin'),
    boss: loadWebviewZoomFactor('boss'),
    zhilian: loadWebviewZoomFactor('zhilian'),
    '51job': loadWebviewZoomFactor('51job')
  }))
  const { fullWidth, toggleFullWidth } = useEmbeddedFullWidth()
  const handleCyclePlatformZoom = useCallback(() => {
    setZoomByPlatform((prev) => {
      const next = cycleWebviewZoomFactor(prev[activePlatform] ?? 1)
      const saved = saveWebviewZoomFactor(activePlatform, next)
      return { ...prev, [activePlatform]: saved }
    })
  }, [activePlatform])
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Lightweight inline slot CRUD & dedicated bot provisioning states
  const [addingAccount, setAddingAccount] = useState(false)
  const [newAccountLabel, setNewAccountLabel] = useState('')
  const [autoCreateBotOnAdd, setAutoCreateBotOnAdd] = useState(true)
  const [slotMutating, setSlotMutating] = useState(false)
  const [renamingSlotKey, setRenamingSlotKey] = useState<ChannelSlotKey | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmRemoveSlot, setConfirmRemoveSlot] = useState<ChannelAccountSlotStatusView | null>(
    null
  )
  const [hardDeleteBotOnRemove, setHardDeleteBotOnRemove] = useState(false)
  const [provisioningSlotKeys, setProvisioningSlotKeys] = useState<ReadonlySet<ChannelSlotKey>>(
    () => new Set<ChannelSlotKey>()
  )
  const [batchProvisioning, setBatchProvisioning] = useState(false)
  const addPopoverRef = useRef<HTMLDivElement | null>(null)

  const leasesRef = useRef<Partial<Record<ChannelSlotKey, string>>>({})
  const paneActionsRef = useRef<Partial<Record<ChannelSlotKey, ChannelPaneActions>>>({})
  const syncingSetRef = useRef<Set<ChannelSlotKey>>(new Set())
  const slotStatusMapRef = useRef<Partial<Record<ChannelSlotKey, ChannelSessionStatus>>>({})
  const isActiveRef = useRef(isActive)
  const wasActiveRef = useRef(isActive)
  const onChannelStatusChangedRef = useRef(onChannelStatusChanged)

  useEffect(() => {
    if (!addingAccount) return
    const onPointerDown = (ev: MouseEvent) => {
      if (addPopoverRef.current && !addPopoverRef.current.contains(ev.target as Node)) {
        setAddingAccount(false)
        setNewAccountLabel('')
      }
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setAddingAccount(false)
        setNewAccountLabel('')
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [addingAccount])

  useEffect(() => {
    isActiveRef.current = isActive
  }, [isActive])

  useEffect(() => {
    onChannelStatusChangedRef.current = onChannelStatusChanged
  }, [onChannelStatusChanged])

  useEffect(() => {
    slotStatusMapRef.current = slotStatusMap
  }, [slotStatusMap])

  const getStatusKey = (st: ChannelSessionStatus): ChannelSlotKey =>
    st.slotKey ?? makeChannelSlotKey(st.platform, st.slotId ?? DEFAULT_ACCOUNT_SLOT_ID)

  const applyIncomingSlotStatuses = useCallback(
    (
      entries: ReadonlyArray<readonly [ChannelSlotKey, ChannelSessionStatus]>,
      options?: {
        pruneMissing?: boolean
        notify?: boolean
        serverInstanceId?: string
        snapshotSeq?: number
        isAuthoritativeSnapshot?: boolean
      }
    ) => {
      const tracker = slotGenerationTrackerRef.current
      const syncMerged = mergeSlotStatusMapMonotonic(slotStatusMapRef.current, entries, {
        pruneMissing: options?.pruneMissing,
        tracker,
        serverInstanceId: options?.serverInstanceId,
        snapshotSeq: options?.snapshotSeq,
        isAuthoritativeSnapshot: options?.isAuthoritativeSnapshot
      })
      if (syncMerged.changed) {
        slotStatusMapRef.current = syncMerged.nextMap
        setSlotStatusMap(syncMerged.nextMap)
      }
      if (options?.notify && syncMerged.accepted.length > 0) {
        for (const st of syncMerged.accepted) {
          onChannelStatusChangedRef.current?.(st)
        }
      }
    },
    []
  )

  const refreshChannels = useCallback(async () => {
    try {
      const [channelsRes, accountsRes] = await Promise.all([
        apiClient.getChannels(),
        apiClient.listChannelAccounts ? apiClient.listChannelAccounts().catch(() => null) : Promise.resolve(null)
      ])
      const tracker = slotGenerationTrackerRef.current
      const statusList =
        Array.isArray(channelsRes.slotStatuses) && channelsRes.slotStatuses.length > 0
          ? channelsRes.slotStatuses
          : channelsRes.statuses
      const channelsInstanceId =
        (typeof channelsRes.serverInstanceId === 'string' && channelsRes.serverInstanceId.trim()) ||
        statusList.find((s) => typeof s.serverInstanceId === 'string' && s.serverInstanceId.trim())
          ?.serverInstanceId?.trim() ||
        undefined
      const accountsInstanceId =
        (typeof accountsRes?.serverInstanceId === 'string' && accountsRes.serverInstanceId.trim()) ||
        accountsRes?.slots?.find(
          (v) => typeof v.status?.serverInstanceId === 'string' && v.status.serverInstanceId.trim()
        )?.status?.serverInstanceId?.trim() ||
        undefined
      const incomingSeq =
        typeof channelsRes.snapshotSeq === 'number' && Number.isFinite(channelsRes.snapshotSeq)
          ? channelsRes.snapshotSeq
          : null
      // B09: Reject responses from retired server instances or stale snapshotSeq BEFORE
      // mutating descriptors/slots, and keep parallel `getChannels` + `listChannelAccounts`
      // strictly same-generation (never cross-overwrite!).
      if (channelsInstanceId && tracker.retiredServerInstanceIds.has(channelsInstanceId)) {
        return
      }
      if (
        incomingSeq !== null &&
        (!channelsInstanceId || !tracker.serverInstanceId || channelsInstanceId === tracker.serverInstanceId) &&
        incomingSeq < tracker.lastSnapshotSeq
      ) {
        return
      }
      const nextDisabled = normalizeDisabledPlatforms(channelsRes.disabledPlatforms)
      setDisabledPlatforms(nextDisabled)
      if (channelsRes.descriptors?.length) {
        setDescriptors(channelsRes.descriptors)
        if (!singlePlatform) {
          setSelectedPlatform((prev) =>
            channelsRes.descriptors.some((d) => d.platform === prev)
              ? prev
              : channelsRes.descriptors[0].platform
          )
        }
      }
      const nextMap: Partial<Record<ChannelSlotKey, ChannelSessionStatus>> = {}
      for (const s of statusList) {
        const key = getStatusKey(s)
        if (shouldAcceptIncomingSlotStatus(nextMap[key], s, tracker)) {
          nextMap[key] = s
        }
      }
      const accountsSameGeneration =
        !accountsInstanceId ||
        (!tracker.retiredServerInstanceIds.has(accountsInstanceId) &&
          (!channelsInstanceId || accountsInstanceId === channelsInstanceId))
      if (accountsRes?.byPlatform && accountsSameGeneration) {
        setSlotsByPlatform(accountsRes.byPlatform)
        for (const view of accountsRes.slots ?? []) {
          if (shouldAcceptIncomingSlotStatus(nextMap[view.slotKey], view.status, tracker)) {
            nextMap[view.slotKey] = view.status
          }
        }
      }
      const incomingEntries = Object.entries(nextMap) as Array<[ChannelSlotKey, ChannelSessionStatus]>
      applyIncomingSlotStatuses(incomingEntries, {
        pruneMissing: true,
        isAuthoritativeSnapshot: true,
        serverInstanceId: channelsInstanceId,
        snapshotSeq:
          typeof channelsRes.snapshotSeq === 'number' ? channelsRes.snapshotSeq : undefined
      })
    } catch {
      // Non-fatal in preview mode
    } finally {
      setStatusLoaded(true)
    }
  }, [apiClient, applyIncomingSlotStatuses, singlePlatform])

  const handleSelectPlatform = (platform: PlatformId) => {
    if (singlePlatform) return
    setSelectedPlatform(platform)
    setAddingAccount(false)
    setRenamingSlotKey(null)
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
          slotStatuses?: ChannelSessionStatus[]
          disabledPlatforms?: PlatformId[]
          serverInstanceId?: string
          snapshotSeq?: number
        }
        const incomingStatuses =
          Array.isArray(parsed.slotStatuses) && parsed.slotStatuses.length > 0
            ? parsed.slotStatuses
            : Array.isArray(parsed.statuses)
              ? parsed.statuses
              : null
        const snapInstance =
          (typeof parsed.serverInstanceId === 'string' && parsed.serverInstanceId.trim()) ||
          incomingStatuses?.find((s) => typeof s.serverInstanceId === 'string' && s.serverInstanceId.trim())
            ?.serverInstanceId?.trim() ||
          undefined
        if (
          snapInstance &&
          slotGenerationTrackerRef.current.retiredServerInstanceIds.has(snapInstance)
        ) {
          return
        }
        if (Array.isArray(parsed.disabledPlatforms)) {
          setDisabledPlatforms(normalizeDisabledPlatforms(parsed.disabledPlatforms))
        }
        if (parsed.descriptors?.length) {
          setDescriptors(parsed.descriptors)
          if (!singlePlatform) {
            setSelectedPlatform((prev) =>
              parsed.descriptors!.some((d) => d.platform === prev)
                ? prev
                : parsed.descriptors![0].platform
            )
          }
        }
        if (incomingStatuses) {
          const incomingEntries: Array<[ChannelSlotKey, ChannelSessionStatus]> = incomingStatuses.map(
            (st) => [getStatusKey(st), st]
          )
          applyIncomingSlotStatuses(incomingEntries, {
            pruneMissing: true,
            isAuthoritativeSnapshot: true,
            serverInstanceId: snapInstance,
            snapshotSeq: typeof parsed.snapshotSeq === 'number' ? parsed.snapshotSeq : undefined
          })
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
        const key = getStatusKey(st)
        applyIncomingSlotStatuses([[key, st]], { notify: true })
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
  }, [apiClient, applyIncomingSlotStatuses, refreshChannels, singlePlatform])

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

  const isSlotLocked = (st?: ChannelSessionStatus): boolean => isChannelLockedStatus(st)

  const getPlatformSlots = useCallback(
    (platform: PlatformId): ChannelAccountSlotStatusView[] => {
      const configured = slotsByPlatform[platform]
      if (configured && configured.length > 0) {
        return configured.map((slot) => {
          const live = slotStatusMap[slot.slotKey] ?? slot.status
          return {
            ...slot,
            state: live.state,
            accountName: live.accountName ?? slot.accountName,
            remoteAccountId: live.accountId ?? slot.remoteAccountId,
            companyName: live.companyName ?? slot.companyName,
            isAiRunning:
              live.state === 'ai_running' ||
              live.state === 'syncing_to_ai' ||
              live.state === 'pausing_ai',
            hasHold: live.state === 'intervention_required',
            status: live
          }
        })
      }
      const defaultKey = makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)
      return [synthesizeDefaultSlotView(platform, slotStatusMap[defaultKey])]
    },
    [slotsByPlatform, slotStatusMap]
  )

  const allSlotStatuses = Object.values(slotStatusMap).filter(Boolean) as ChannelSessionStatus[]
  const anySlotAiLocked = allSlotStatuses.some((st) => isSlotLocked(st))
  const anySessionTurnActive = allSlotStatuses.some((st) => Boolean(st.sessionTurnActive))

  useEffect(() => {
    if (!anySlotAiLocked || !isActive) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [anySlotAiLocked, isActive])

  // Lightweight 1s insurance sync ONLY while this tab is active so hidden kept-alive tabs never spam polls
  useEffect(() => {
    if (!isActive) return
    const isElectronProtocol =
      typeof window !== 'undefined' &&
      (window.location?.protocol === 'dsh-app:' ||
        (typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)))
    if (!anySlotAiLocked && !anySessionTurnActive && !isElectronProtocol) {
      return
    }
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refreshChannels()
    }, 1000)
    return () => clearInterval(timer)
  }, [isActive, anySlotAiLocked, anySessionTurnActive, refreshChannels])

  const handleLeaseReady = useCallback((slotKey: ChannelSlotKey, lease: string | null) => {
    if (lease) {
      leasesRef.current[slotKey] = lease
    } else {
      delete leasesRef.current[slotKey]
    }
  }, [])

  const handleRegisterPaneActions = useCallback(
    (slotKey: ChannelSlotKey, actions: ChannelPaneActions | null) => {
      if (actions) {
        paneActionsRef.current[slotKey] = actions
      } else {
        delete paneActionsRef.current[slotKey]
      }
    },
    []
  )

  const handlePaneNavStateChange = useCallback(
    (slotKey: ChannelSlotKey, navState: MultiPageNavState) => {
      setNavStateBySlot((prev) => {
        const cur = prev[slotKey]
        if (
          cur &&
          cur.canGoBack === navState.canGoBack &&
          cur.canGoForward === navState.canGoForward &&
          cur.isLoading === navState.isLoading &&
          cur.subTabCount === navState.subTabCount &&
          cur.activeTabId === navState.activeTabId
        ) {
          return prev
        }
        return { ...prev, [slotKey]: navState }
      })
    },
    []
  )

  const performOneWaySyncSnapshot = useCallback(
    async (
      platform: PlatformId,
      mode: 'manual' | 'auto',
      accountId: string = DEFAULT_ACCOUNT_SLOT_ID
    ): Promise<AutoSyncAttemptOutcome> => {
      const slotKey = makeChannelSlotKey(platform, accountId)
      const st = slotStatusMapRef.current[slotKey]
      if (
        syncingSetRef.current.has(slotKey) ||
        isChannelLockedStatus(st) ||
        !shouldTriggerAutoSync(st)
      ) {
        return false
      }
      if (!browserBridge?.readSessionSnapshot) return false

      const descriptor =
        descriptors.find((d) => d.platform === platform) ?? DEFAULT_CHANNEL_REGISTRY[0]
      const partition = st?.partition || buildChannelSlotPartition(platform, accountId)

      if (mode === 'manual') {
        paneActionsRef.current[slotKey]?.cancelPendingAutoSync?.()
      }
      syncingSetRef.current.add(slotKey)
      setSyncingSlotKey(slotKey)
      try {
        const lease = leasesRef.current[slotKey] || partition
        const snapshot = await browserBridge.readSessionSnapshot(lease, descriptor.allowedDomains)
        const syncOpts = mode === 'auto' ? { mode: 'auto' as const } : undefined
        const nextStatus =
          accountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.syncChannelSnapshot(platform, snapshot, accountId, syncOpts)
            : await apiClient.syncChannelSnapshot(platform, snapshot, undefined, syncOpts)
        applyIncomingSlotStatuses([[slotKey, nextStatus]], { notify: true })
        const transportWarn =
          nextStatus.workspaceWarning && isTransportAutoSyncError(nextStatus.workspaceWarning)
            ? nextStatus.workspaceWarning
            : null
        if (transportWarn) {
          return 'cooldown'
        }
        return nextStatus.state === 'human_gui' && Boolean(nextStatus.lastSyncedAt)
          ? 'synced'
          : 'retry'
      } catch (err) {
        if (mode === 'manual') {
          void refreshChannels()
        }
        return isTransportAutoSyncError(err) ? 'cooldown' : 'retry'
      } finally {
        syncingSetRef.current.delete(slotKey)
        setSyncingSlotKey((curr) => (curr === slotKey ? null : curr))
      }
    },
    [apiClient, applyIncomingSlotStatuses, browserBridge, descriptors, refreshChannels]
  )

  const handleAutoSyncForSlot = useCallback(
    (platform: PlatformId, accountId: string): Promise<AutoSyncAttemptOutcome> =>
      performOneWaySyncSnapshot(platform, 'auto', accountId),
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
  const activePlatformSlots = getPlatformSlots(activePlatform)
  const activeAccountId = (() => {
    const selected = selectedAccountByPlatform[activePlatform]
    if (selected && activePlatformSlots.some((s) => s.accountId === selected)) {
      return selected
    }
    return (
      activePlatformSlots.find((s) => s.isDefault)?.accountId ??
      activePlatformSlots[0]?.accountId ??
      DEFAULT_ACCOUNT_SLOT_ID
    )
  })()
  const activeSlot =
    activePlatformSlots.find((s) => s.accountId === activeAccountId) ?? activePlatformSlots[0]
  const activeSlotKey = activeSlot.slotKey
  const activeSlotDisplayName = resolveSlotDisplayName(activeSlot, slotStatusMap[activeSlotKey])
  const activeStatus = slotStatusMap[activeSlotKey] ?? activeSlot.status
  const activeIsAiLocked = isSlotLocked(activeStatus)
  const activeSyncing = syncingSlotKey === activeSlotKey
  const hasMultipleSlotsOnActivePlatform = activePlatformSlots.length > 1
  const canManageAccounts = Boolean(apiClient.createChannelAccount)

  // Item #290 P0-2 + Item #332: Physically evict locked slots from `visitedSlots`, sever partition sockets,
  // and place slots returning from automated `auto_turn` -> idle `human_gui` into lightweight standby
  // so background scheduled turns never immediately auto-remount WebSocket-heavy `<webview>`s.
  const lockedPartitionsRef = useRef<Map<ChannelSlotKey, string>>(new Map())

  useEffect(() => {
    const standbyAdds: ChannelSlotKey[] = []
    const standbyDeletes: ChannelSlotKey[] = []
    for (const [skKey, st] of Object.entries(slotStatusMap)) {
      if (!st) continue
      const sk = skKey as ChannelSlotKey
      const prevMeta = prevSlotModeRef.current.get(sk)
      const wasAutoTurnLocked =
        (prevMeta?.state === 'ai_running' || prevMeta?.state === 'syncing_to_ai') &&
        prevMeta?.lockMode === 'auto_turn'
      const isIdleHumanRelease = st.state === 'human_gui' && st.lockMode === 'idle'
      const needsImmediateHumanWebview =
        (st.state === 'human_gui' && st.lockMode === 'manual_human_takeover') ||
        st.state === 'intervention_required' ||
        String(st.state) === 'paused_risk' ||
        st.state === 'logged_out'

      if (wasAutoTurnLocked && isIdleHumanRelease) {
        standbyAdds.push(sk)
      } else if (needsImmediateHumanWebview || isChannelLockedStatus(st)) {
        standbyDeletes.push(sk)
      }
      prevSlotModeRef.current.set(sk, { state: st.state, lockMode: st.lockMode })
    }

    let standbyChanged = false
    for (const sk of standbyAdds) {
      if (!autoTurnStandbySlotsRef.current.has(sk)) {
        autoTurnStandbySlotsRef.current.add(sk)
        standbyChanged = true
      }
    }
    for (const sk of standbyDeletes) {
      if (autoTurnStandbySlotsRef.current.delete(sk)) {
        standbyChanged = true
      }
    }
    if (standbyChanged) {
      setAutoTurnStandbySlots(new Set(autoTurnStandbySlotsRef.current))
    }

    setVisitedSlots((prev) => {
      let changed = false
      const next = new Set<ChannelSlotKey>()
      for (const sk of prev) {
        const st = slotStatusMap[sk]
        if (isChannelLockedStatus(st) || autoTurnStandbySlotsRef.current.has(sk)) {
          changed = true
        } else {
          next.add(sk)
        }
      }
      return changed ? next : prev
    })

    // Sync Electron partition lock + host `closeAllConnections()` per slot across all 4 platforms
    const currentlyLocked = new Map<ChannelSlotKey, { platform: PlatformId; accountId: string; partition: string }>()
    for (const st of Object.values(slotStatusMap)) {
      if (!st || !isChannelLockedStatus(st)) continue
      const accountId = st.slotId || DEFAULT_ACCOUNT_SLOT_ID
      const sk = st.slotKey || makeChannelSlotKey(st.platform, accountId)
      const part = st.partition || buildChannelSlotPartition(st.platform, accountId)
      currentlyLocked.set(sk, { platform: st.platform, accountId, partition: part })
    }

    for (const [sk, info] of currentlyLocked.entries()) {
      if (!lockedPartitionsRef.current.has(sk)) {
        lockedPartitionsRef.current.set(sk, info.partition)
        void browserBridge?.setPartitionLocked?.(info.partition, true)?.catch(() => undefined)
        void apiClient
          .disconnectChannelWebview?.(info.platform, info.accountId)
          ?.catch(() => undefined)
      }
    }
    for (const [sk, part] of [...lockedPartitionsRef.current.entries()]) {
      if (!currentlyLocked.has(sk)) {
        lockedPartitionsRef.current.delete(sk)
        void browserBridge?.setPartitionLocked?.(part, false)?.catch(() => undefined)
      }
    }
  }, [slotStatusMap, browserBridge, apiClient])

  useEffect(() => {
    const tracked = lockedPartitionsRef.current
    return () => {
      for (const part of tracked.values()) {
        void browserBridge?.setPartitionLocked?.(part, false)?.catch(() => undefined)
      }
      tracked.clear()
    }
  }, [browserBridge])

  const activeIsAutoTurnStandby =
    !activeIsAiLocked && statusLoaded && autoTurnStandbySlots.has(activeSlotKey)

  const handleOpenOfficialPageFromStandby = useCallback(() => {
    autoTurnStandbySlotsRef.current.delete(activeSlotKey)
    setAutoTurnStandbySlots(new Set(autoTurnStandbySlotsRef.current))
    setVisitedSlots((prev) => {
      if (prev.has(activeSlotKey)) return prev
      const next = new Set(prev)
      next.add(activeSlotKey)
      return next
    })
    void apiClient
      .recordChannelWebviewActivity?.(activePlatform, activeAccountId)
      ?.catch(() => undefined)
  }, [activeAccountId, activePlatform, activeSlotKey, apiClient])

  // Only mount a slot's `<webview>` once active, status has loaded, NOT locked by AI, AND NOT in
  // post-auto_turn idle standby! Whenever `<webview>` mounts/activates, report WebView activity
  // to the host coordinator so `armHandoverCooldown()` NEVER skips the 5-10s socket-drain cooldown.
  useEffect(() => {
    if (
      !isActive ||
      !statusLoaded ||
      activeIsAiLocked ||
      autoTurnStandbySlots.has(activeSlotKey) ||
      autoTurnStandbySlotsRef.current.has(activeSlotKey)
    ) {
      return
    }
    setVisitedSlots((prev) => {
      if (prev.has(activeSlotKey)) return prev
      const next = new Set(prev)
      next.add(activeSlotKey)
      return next
    })
    void apiClient
      .recordChannelWebviewActivity?.(activePlatform, activeAccountId)
      ?.catch(() => undefined)
  }, [
    activeAccountId,
    activePlatform,
    activeSlotKey,
    isActive,
    statusLoaded,
    activeIsAiLocked,
    autoTurnStandbySlots,
    apiClient
  ])

  const handleSelectAccountSlot = (platform: PlatformId, accountId: string) => {
    setSelectedAccountByPlatform((prev) => ({ ...prev, [platform]: accountId }))
    setRenamingSlotKey(null)
  }

  const handleCreateAccountSlot = async () => {
    if (!apiClient.createChannelAccount || slotMutating) return
    setSlotMutating(true)
    try {
      const label = newAccountLabel.trim() || undefined
      const created = await apiClient.createChannelAccount(activePlatform, {
        ...(label ? { label } : {}),
        autoCreateBot: autoCreateBotOnAdd
      })
      setAddingAccount(false)
      setNewAccountLabel('')
      setAutoCreateBotOnAdd(true)
      await refreshChannels()
      setSelectedAccountByPlatform((prev) => ({ ...prev, [activePlatform]: created.accountId }))
    } catch {
      // Keep platform page clean: errors are handled in Bot chat rather than platform banners
    } finally {
      setSlotMutating(false)
    }
  }

  const handleProvisionSingleBot = async (slot: ChannelAccountSlotStatusView) => {
    if (!apiClient.provisionChannelAccountBot || provisioningSlotKeys.has(slot.slotKey)) return
    setProvisioningSlotKeys((prev) => {
      const next = new Set(prev)
      next.add(slot.slotKey)
      return next
    })
    try {
      await apiClient.provisionChannelAccountBot(slot.platform, slot.accountId)
      await refreshChannels()
    } catch {
      // Keep platform page clean: errors are handled in Bot chat rather than platform banners
    } finally {
      setProvisioningSlotKeys((prev) => {
        if (!prev.has(slot.slotKey)) return prev
        const next = new Set(prev)
        next.delete(slot.slotKey)
        return next
      })
    }
  }

  const handleProvisionAllSecondaryBots = async () => {
    if (!apiClient.provisionAllChannelAccountBots || batchProvisioning) return
    setBatchProvisioning(true)
    try {
      await apiClient.provisionAllChannelAccountBots(activePlatform)
      await refreshChannels()
    } catch {
      // Keep platform page clean: errors are handled in Bot chat rather than platform banners
    } finally {
      setBatchProvisioning(false)
    }
  }

  const handleRenameSlot = async (slot: ChannelAccountSlotStatusView) => {
    const nextLabel = renameDraft.trim()
    if (!apiClient.updateChannelAccount || !nextLabel || slotMutating) {
      setRenamingSlotKey(null)
      return
    }
    setSlotMutating(true)
    try {
      await apiClient.updateChannelAccount(slot.platform, slot.accountId, { label: nextLabel })
      setRenamingSlotKey(null)
      setRenameDraft('')
      await refreshChannels()
    } catch {
      // Non-fatal
    } finally {
      setSlotMutating(false)
    }
  }

  const handleSetDefaultSlot = async (slot: ChannelAccountSlotStatusView) => {
    if (!apiClient.updateChannelAccount || slot.isDefault || slotMutating) return
    setSlotMutating(true)
    try {
      await apiClient.updateChannelAccount(slot.platform, slot.accountId, { isDefault: true })
      await refreshChannels()
    } catch {
      // Non-fatal
    } finally {
      setSlotMutating(false)
    }
  }

  const handleConfirmRemoveSlot = async () => {
    const target = confirmRemoveSlot
    if (!target || !apiClient.deleteChannelAccount || slotMutating) return
    setSlotMutating(true)
    try {
      const res = await apiClient.deleteChannelAccount(target.platform, target.accountId, {
        botAction: hardDeleteBotOnRemove ? 'delete' : 'park'
      })
      setConfirmRemoveSlot(null)
      setHardDeleteBotOnRemove(false)
      setSelectedAccountByPlatform((prev) => ({
        ...prev,
        [target.platform]: DEFAULT_ACCOUNT_SLOT_ID
      }))
      setVisitedSlots((prev) => {
        if (!prev.has(target.slotKey)) return prev
        const next = new Set(prev)
        next.delete(target.slotKey)
        return next
      })
      clearRememberedBrowserUrl(target.platform, { accountId: target.accountId })
      await refreshChannels()
      if (browserBridge?.clearPartition && res.partition) {
        // Defer one tick so unmounted webview finishes releasing its Electron guest lease first
        setTimeout(() => {
          void browserBridge.clearPartition?.(res.partition).catch(() => undefined)
        }, 120)
      }
    } catch {
      setConfirmRemoveSlot(null)
      setHardDeleteBotOnRemove(false)
    } finally {
      setSlotMutating(false)
    }
  }

  const handleGoHome = () => {
    if (activeIsAiLocked || activeStatus?.sessionTurnActive) return
    clearRememberedBrowserUrl(activePlatform, { accountId: activeAccountId })
    paneActionsRef.current[activeSlotKey]?.navigateHome()
  }

  const handleTakeOver = useCallback(
    async (platform: PlatformId, accountId: string = DEFAULT_ACCOUNT_SLOT_ID) => {
      if (modeSwitching) return
      const descriptor =
        descriptors.find((d) => d.platform === platform) ?? DEFAULT_CHANNEL_REGISTRY[0]
      const slotKey = makeChannelSlotKey(platform, accountId)
      setModeSwitching(true)
      try {
        const reason = `HR 点击立即人工接管，已暂停 AI 工具并解锁${descriptor.label}浏览器`
        const nextStatus =
          accountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.switchChannelMode(platform, 'human_gui', reason, accountId)
            : await apiClient.switchChannelMode(platform, 'human_gui', reason)
        applyIncomingSlotStatuses([[slotKey, nextStatus]], { notify: true })
      } catch {
        // Non-fatal; underlying state remains protected by host coordinator
      } finally {
        setModeSwitching(false)
      }
    },
    [apiClient, applyIncomingSlotStatuses, descriptors, modeSwitching]
  )

  const isSinglePlatformDisabled = Boolean(
    singlePlatform && disabledPlatforms.includes(singlePlatform)
  )

  if (isSinglePlatformDisabled && singlePlatform) {
    const disabledLabel = PLATFORM_DISPLAY_LABELS[singlePlatform]
    return (
      <div
        data-testid={`channel-disabled-notice-${singlePlatform}`}
        className="flex h-full min-h-0 flex-col items-center justify-center bg-bg-canvas p-6 text-center"
      >
        <div className="max-w-sm space-y-2 rounded-lg border border-border-default bg-bg-subtle p-5">
          <div className="text-[13.5px] font-semibold text-text-primary">
            {disabledLabel}本机暂未开放
          </div>
          <p className="text-[12px] leading-relaxed text-text-secondary">
            {formatPlatformDisabledMessage(singlePlatform, disabledPlatforms)}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg-canvas">
      {/* Clean Top Header Bar (Zero error/warning badges, zero redundant mode noise) */}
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
          </div>
        ) : (
          <div className="flex items-center gap-1">
            {visibleDescriptors.map((ch) => {
              const active = activePlatform === ch.platform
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
                </button>
              )
            })}
          </div>
        )}

        {/* Minimal Browser Controls + One-Way Sync (+ Manual Takeover ONLY while AI is actively running) */}
        <div className="flex flex-wrap items-center gap-1.5">
          {activeIsAiLocked && (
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
                void handleTakeOver(activePlatform, activeAccountId)
              }}
              className="inline-flex h-[24px] items-center gap-1 rounded-md bg-action-primary-bg px-2 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Hand className="h-3 w-3" />
              <span>立即人工接管</span>
            </button>
          )}

          <WebviewNavControls
            testIdPrefix={activePlatform}
            navState={navStateBySlot[activeSlotKey] ?? EMPTY_MULTI_PAGE_NAV_STATE}
            disabled={activeIsAiLocked || Boolean(activeStatus?.sessionTurnActive)}
            onGoBack={() => paneActionsRef.current[activeSlotKey]?.goBack()}
            onGoForward={() => paneActionsRef.current[activeSlotKey]?.goForward()}
            onReload={() => paneActionsRef.current[activeSlotKey]?.reload()}
            zoomFactor={zoomByPlatform[activePlatform]}
            onCycleZoom={handleCyclePlatformZoom}
            fullWidth={fullWidth}
            onToggleFullWidth={toggleFullWidth}
          />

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
              void performOneWaySyncSnapshot(activePlatform, 'manual', activeAccountId)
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

      {/* Compact 34px Multi-Account Switcher Strip (1:1 Item #380 Gemini Spec — 0px WebView push) */}
      {(() => {
        const platformTone = getPlatformSemanticCssVars(activePlatform)
        const canProvisionBots = Boolean(apiClient.provisionChannelAccountBot)
        const unboundSecondarySlots = hasMultipleSlotsOnActivePlatform
          ? activePlatformSlots.filter(
              (s) => s.accountId !== DEFAULT_ACCOUNT_SLOT_ID && s.bot?.status !== 'bound'
            )
          : []
        const occupiedHandlesForPreview = new Set<string>(
          activePlatformSlots
            .map((s) => s.bot?.handle)
            .filter((h): h is string => Boolean(h))
        )
        const existingNamesForPreview = new Set<string>(
          activePlatformSlots
            .map((s) => s.bot?.name)
            .filter((n): n is string => Boolean(n))
        )
        const nextAddPreview = previewDedicatedBotIdentity({
          platform: activePlatform,
          nextOrdinal: activePlatformSlots.length + 1,
          label: newAccountLabel,
          occupiedHandles: occupiedHandlesForPreview,
          existingDisplayNames: existingNamesForPreview
        })
        const isAtSlotLimit = activePlatformSlots.length >= MAX_CHANNEL_ACCOUNT_SLOTS

        return (
          <div
            data-testid={`${activePlatform}-account-switcher`}
            className="relative z-30 flex min-h-[34px] shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border-default bg-bg-canvas px-2.5 py-1 text-[11.5px]"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {activePlatformSlots.map((slot) => {
                const isSelectedSlot = slot.accountId === activeAccountId
                const isPrimarySlot = slot.accountId === DEFAULT_ACCOUNT_SLOT_ID
                const st = slotStatusMap[slot.slotKey] ?? slot.status
                const displayName = resolveSlotDisplayName(slot, st)
                const locked = isSlotLocked(st)
                const isVerifiedOnline =
                  st.state === 'human_gui' &&
                  (Boolean(st.accountName?.trim()) ||
                    Boolean(st.accountId?.trim()) ||
                    st.protocolAllowed === true)
                const isProvisioningThis = provisioningSlotKeys.has(slot.slotKey)
                const boundBot =
                  slot.bot?.status === 'bound'
                    ? slot.bot
                    : isPrimarySlot
                      ? {
                          botId: '',
                          handle: PLATFORM_TO_BOT_HANDLE[activePlatform],
                          name: `${activeDescriptor.label}专员`,
                          status: 'bound' as const,
                          customNameLocked: false,
                          scopeMode: 'primary_compat' as const
                        }
                      : null
                const isRenaming = renamingSlotKey === slot.slotKey

                if (isRenaming) {
                  return (
                    <div
                      key={slot.slotKey}
                      className="inline-flex h-[24px] items-center gap-1 rounded-md border border-accent-ai bg-bg-subtle px-1.5"
                    >
                      <input
                        type="text"
                        autoFocus
                        maxLength={40}
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleRenameSlot(slot)
                          if (e.key === 'Escape') setRenamingSlotKey(null)
                        }}
                        placeholder="账号备注名"
                        data-testid={`rename-account-input-${slot.slotKey}`}
                        className="w-[104px] bg-transparent text-[11px] text-text-primary focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={slotMutating}
                        onClick={() => void handleRenameSlot(slot)}
                        title="保存备注名"
                        className="text-status-success hover:opacity-80"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenamingSlotKey(null)}
                        title="取消"
                        className="text-text-muted hover:text-text-primary"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  )
                }

                const pillBorderStyle = isSelectedSlot
                  ? undefined
                  : hasMultipleSlotsOnActivePlatform
                    ? isPrimarySlot
                      ? {
                          borderStyle: 'solid' as const,
                          borderColor: platformTone.border,
                          backgroundColor: platformTone.bg
                        }
                      : {
                          borderStyle: 'dashed' as const,
                          borderColor: platformTone.border
                        }
                    : undefined

                return (
                  <div
                    key={slot.slotKey}
                    data-slot-role={isPrimarySlot ? 'primary' : 'secondary'}
                    style={pillBorderStyle}
                    className={`inline-flex h-[24px] items-center rounded-md border transition-colors ${
                      isSelectedSlot
                        ? 'border-accent-ai-border bg-accent-ai-soft/75 text-text-primary font-medium'
                        : 'border-border-default bg-bg-subtle text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    <button
                      type="button"
                      data-testid={`channel-account-pill-${slot.slotKey}`}
                      onClick={() => handleSelectAccountSlot(activePlatform, slot.accountId)}
                      title={`${activeDescriptor.label} · ${displayName}${
                        st.accountName && st.accountName !== displayName
                          ? `（实名：${st.accountName}）`
                          : ''
                      }`}
                      className="inline-flex h-full items-center gap-1.5 px-2 text-[11px] whitespace-nowrap"
                    >
                      {hasMultipleSlotsOnActivePlatform ? (
                        isPrimarySlot ? (
                          <span
                            aria-hidden="true"
                            style={{ backgroundColor: platformTone.fg }}
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${locked ? 'animate-pulse' : ''}`}
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            style={{ borderColor: platformTone.fg }}
                            className={`h-1.5 w-1.5 shrink-0 rounded-full border-[1.5px] bg-transparent ${locked ? 'animate-pulse' : ''}`}
                          />
                        )
                      ) : (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            locked
                              ? 'animate-pulse bg-accent-ai'
                              : isVerifiedOnline
                                ? 'bg-status-success'
                                : 'bg-text-muted/60'
                          }`}
                        />
                      )}
                      <span
                        data-testid={`channel-account-active-name-${slot.slotKey}`}
                        className="max-w-[96px] truncate"
                      >
                        {st.accountName?.trim()
                          ? displayName
                          : isVerifiedOnline
                            ? displayName
                            : `${displayName} · 未确认`}
                      </span>
                    </button>

                    {/* Dedicated Bot Jump Chip OR Inline + 一键创建 Bot CTA */}
                    {(boundBot || (!isPrimarySlot && canProvisionBots)) && (
                      <>
                        <span
                          aria-hidden="true"
                          className="h-3 w-px shrink-0 bg-border-default"
                        />
                        {boundBot ? (() => {
                          const botDisplayLabel = (boundBot.botDisplayName || boundBot.name || '').trim()
                          const liveAccLabel = (
                            boundBot.activeAccountName ??
                            st.accountName ??
                            ''
                          ).trim()
                          const lastKnownAccLabel = (boundBot.lastKnownAccountName ?? '').trim()
                          const accountDisplayText = liveAccLabel || '未确认'
                          const chipTitle = [
                            `Bot 名称：${botDisplayLabel || `@${boundBot.handle}`} (@${boundBot.handle})`,
                            `当前执行账号：${accountDisplayText}`,
                            !liveAccLabel && lastKnownAccLabel
                              ? `历史账号：${lastKnownAccLabel}`
                              : null,
                            `硬锁槽位：${slot.slotKey} · 点击直达对话`
                          ]
                            .filter(Boolean)
                            .join(' · ')
                          return (
                            <button
                              type="button"
                              data-testid={`channel-account-bot-jump-${slot.slotKey}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenBotChat?.(boundBot.handle)
                              }}
                              title={chipTitle}
                              className="mx-1 inline-flex h-[18px] min-w-0 max-w-[180px] items-center gap-1 rounded border border-border-default bg-bg-elevated px-1.5 text-[10px] font-semibold text-text-secondary transition-colors hover:border-accent-ai-border hover:bg-accent-ai-soft hover:text-accent-ai"
                            >
                              <Lock className="h-2.5 w-2.5 shrink-0 opacity-75" />
                              {botDisplayLabel && (
                                <span
                                  data-testid={`channel-account-bot-name-${slot.slotKey}`}
                                  className="max-w-[76px] truncate"
                                >
                                  {botDisplayLabel}
                                </span>
                              )}
                              <span className="shrink-0 font-mono text-[9.5px] opacity-80">
                                @{boundBot.handle}
                              </span>
                            </button>
                          )
                        })() : (
                          <button
                            type="button"
                            data-testid={`channel-account-create-bot-btn-${slot.slotKey}`}
                            disabled={isProvisioningThis || batchProvisioning}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleProvisionSingleBot(slot)
                            }}
                            title={`为「${displayName}」一键创建专属 Bot（继承主 Bot 模型与技能、代码级硬锁 ${slot.slotKey}）`}
                            className="mx-1 inline-flex h-[18px] items-center gap-1 rounded border border-accent-ai-border bg-accent-ai-soft px-1.5 text-[10px] font-semibold whitespace-nowrap text-accent-ai transition-colors hover:bg-accent-ai hover:text-white disabled:cursor-wait disabled:opacity-65"
                          >
                            {isProvisioningThis ? (
                              <>
                                <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                                <span>创建中…</span>
                              </>
                            ) : (
                              <>
                                <Bot className="h-2.5 w-2.5 shrink-0" />
                                <span>+ 一键创建 Bot</span>
                              </>
                            )}
                          </button>
                        )}
                      </>
                    )}

                    {isSelectedSlot && canManageAccounts && (
                      <span className="inline-flex items-center gap-0.5 pr-1">
                        <button
                          type="button"
                          data-testid={`rename-account-btn-${slot.slotKey}`}
                          disabled={slotMutating}
                          onClick={(e) => {
                            e.stopPropagation()
                            setRenamingSlotKey(slot.slotKey)
                            setRenameDraft(slot.label)
                          }}
                          title="重命名账号备注"
                          className="rounded p-0.5 text-text-muted hover:bg-bg-canvas hover:text-text-primary disabled:opacity-40"
                        >
                          <Edit3 className="h-2.5 w-2.5" />
                        </button>
                        {!slot.isDefault && hasMultipleSlotsOnActivePlatform && (
                          <button
                            type="button"
                            data-testid={`set-default-account-btn-${slot.slotKey}`}
                            disabled={slotMutating}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleSetDefaultSlot(slot)
                            }}
                            title="设为该平台默认账号"
                            className="rounded p-0.5 text-text-muted hover:bg-bg-canvas hover:text-accent-ai disabled:opacity-40"
                          >
                            <Star className="h-2.5 w-2.5" />
                          </button>
                        )}
                        {slot.accountId !== DEFAULT_ACCOUNT_SLOT_ID && (
                          <button
                            type="button"
                            data-testid={`remove-account-btn-${slot.slotKey}`}
                            disabled={slotMutating || locked}
                            onClick={(e) => {
                              e.stopPropagation()
                              if (locked) return
                              setHardDeleteBotOnRemove(false)
                              setConfirmRemoveSlot(slot)
                            }}
                            title={locked ? 'AI 运行中，暂停后可移除' : '移除该副号槽位'}
                            className="rounded p-0.5 text-text-muted hover:bg-status-danger-bg hover:text-status-danger disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Trash2 className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                )
              })}

              {/* + 添加账号 Trigger & Anchored Floating Popover (0px WebView push!) */}
              {canManageAccounts && (
                <div ref={addPopoverRef} className="relative inline-flex">
                  <button
                    type="button"
                    data-testid={`${activePlatform}-add-account-btn`}
                    disabled={slotMutating || isAtSlotLimit}
                    onClick={() => {
                      setAddingAccount((prev) => !prev)
                      setNewAccountLabel('')
                      setAutoCreateBotOnAdd(true)
                    }}
                    title={
                      isAtSlotLimit
                        ? `单平台最多支持 ${MAX_CHANNEL_ACCOUNT_SLOTS} 个独立账号槽位`
                        : `为${activeDescriptor.label}添加独立账号（独立浏览器 Cookie 分区与专属 Bot）`
                    }
                    className="inline-flex h-[24px] items-center gap-1 rounded-md border border-dashed border-border-strong bg-bg-subtle px-2 text-[11px] text-text-secondary hover:border-accent-ai-border hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Plus className="h-3 w-3" />
                    <span>添加账号</span>
                  </button>

                  {addingAccount && (
                    <div
                      data-testid={`${activePlatform}-add-account-popover`}
                      role="dialog"
                      aria-label={`为 ${activeDescriptor.label} 添加独立账号`}
                      style={{
                        position: 'absolute',
                        top: 'calc(100% + 6px)',
                        left: 0,
                        width: 296,
                        zIndex: 40
                      }}
                      className="flex flex-col gap-2.5 rounded-[10px] border border-border-strong bg-bg-elevated p-3 shadow-xl"
                    >
                      <div className="flex items-center justify-between text-[12px] font-semibold text-text-primary">
                        <span>为 {activeDescriptor.label} 添加独立账号</span>
                        <button
                          type="button"
                          aria-label="关闭添加账号浮层"
                          onClick={() => {
                            setAddingAccount(false)
                            setNewAccountLabel('')
                          }}
                          className="rounded p-0.5 text-text-muted hover:bg-bg-hover hover:text-text-primary"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <input
                        type="text"
                        autoFocus
                        maxLength={40}
                        value={newAccountLabel}
                        onChange={(e) => setNewAccountLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleCreateAccountSlot()
                          if (e.key === 'Escape') {
                            setAddingAccount(false)
                            setNewAccountLabel('')
                          }
                        }}
                        placeholder="账号备注名（可选，如：李敏）"
                        data-testid={`${activePlatform}-new-account-input`}
                        className="h-[30px] w-full rounded-md border border-border-default bg-bg-canvas px-2.5 text-[12px] text-text-primary focus:border-accent-ai focus:outline-none"
                      />

                      <div className="flex flex-col gap-1 rounded-lg border border-accent-ai-border bg-accent-ai-soft p-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[11.5px] font-semibold text-text-primary">
                          <input
                            type="checkbox"
                            checked={autoCreateBotOnAdd}
                            onChange={(e) => setAutoCreateBotOnAdd(e.target.checked)}
                            data-testid="add-account-auto-create-bot-checkbox"
                            className="h-3.5 w-3.5 accent-[var(--accent-ai)]"
                          />
                          <span>同时一键创建专属 Bot</span>
                        </label>
                        <p className="pl-5 text-[10.5px] leading-snug text-text-secondary">
                          自动沿用当前平台技能与主 Bot 模型、代码级硬锁本账号，扫码后自动同步实名
                        </p>
                        {autoCreateBotOnAdd && (
                          <div
                            data-testid="add-account-bot-preview"
                            className="mt-0.5 ml-5 inline-flex items-center gap-1 rounded bg-bg-canvas/80 px-1.5 py-0.5 font-mono text-[10px] text-accent-ai"
                          >
                            <span>
                              将同步创建：{nextAddPreview.name} (@{nextAddPreview.handle})
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-0.5">
                        <button
                          type="button"
                          disabled={slotMutating}
                          onClick={() => {
                            setAddingAccount(false)
                            setNewAccountLabel('')
                          }}
                          className="h-[26px] rounded-md border border-border-default bg-bg-canvas px-2.5 text-[11px] text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={slotMutating}
                          data-testid={`${activePlatform}-confirm-add-account-btn`}
                          onClick={() => void handleCreateAccountSlot()}
                          className="h-[26px] rounded-md bg-action-primary-bg px-3 text-[11px] font-semibold text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                        >
                          {slotMutating
                            ? '创建中…'
                            : autoCreateBotOnAdd
                              ? '创建账号并生成 Bot'
                              : '仅创建账号'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right Conditional Zone: strictly empty in single-account mode (zero noise!) */}
            {hasMultipleSlotsOnActivePlatform && (
              <div className="flex shrink-0 items-center gap-2">
                {unboundSecondarySlots.length >= 1 && canProvisionBots && (
                  <button
                    type="button"
                    data-testid="provision-all-secondary-bots-btn"
                    disabled={batchProvisioning}
                    onClick={() => void handleProvisionAllSecondaryBots()}
                    className="inline-flex h-[24px] items-center gap-1 rounded-md border border-accent-ai-border bg-accent-ai-soft px-2 text-[11px] font-semibold text-accent-ai transition-colors hover:bg-accent-ai hover:text-white disabled:cursor-wait disabled:opacity-60"
                  >
                    {batchProvisioning ? (
                      <>
                        <RefreshCw className="h-3 w-3 animate-spin" />
                        <span>补建中…</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-3 w-3" />
                        <span>一键补建全部副号 Bot ({unboundSecondarySlots.length})</span>
                      </>
                    )}
                  </button>
                )}
                <span
                  data-testid={`${activePlatform}-account-count-meta`}
                  className="text-[10.5px] text-text-secondary tabular-nums"
                >
                  {isAtSlotLimit
                    ? `${MAX_CHANNEL_ACCOUNT_SLOTS}/${MAX_CHANNEL_ACCOUNT_SLOTS} 账号（已达上限）`
                    : `${activePlatformSlots.length}/${MAX_CHANNEL_ACCOUNT_SLOTS} 账号 · 代码级硬隔离`}
                </span>
              </div>
            )}
          </div>
        )
      })()}

      {/* Confirm Remove Secondary Account Banner (Default Soft-Park; Explicit Hard-Delete Checkbox) */}
      {confirmRemoveSlot && (
        <div
          data-testid="remove-account-confirm-modal"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                确认移除账号「
                {resolveSlotDisplayName(confirmRemoveSlot, slotStatusMap[confirmRemoveSlot.slotKey])}
                」？将清理该账号浏览器登录态；
                {confirmRemoveSlot.bot?.handle
                  ? hardDeleteBotOnRemove
                    ? `对应专属 Bot「${confirmRemoveSlot.bot.name} (@${confirmRemoveSlot.bot.handle})」将被永久删除 Bot 定义（从 bots.json 移除且句柄不复用，仍保留校准台历史简历）。`
                    : `对应专属 Bot「${confirmRemoveSlot.bot.name} (@${confirmRemoveSlot.bot.handle})」将默认归档停放（左侧 Bots 栏隐藏并停止派单，历史聊天与校准台人才档案完整保留）。`
                  : '历史留痕人才库与审阅记录会完整保留。'}
              </span>
            </div>
            {confirmRemoveSlot.bot?.handle && (
              <label className="ml-5 inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-text-primary">
                <input
                  type="checkbox"
                  checked={hardDeleteBotOnRemove}
                  onChange={(e) => setHardDeleteBotOnRemove(e.target.checked)}
                  data-testid="remove-account-hard-delete-bot-checkbox"
                  className="h-3.5 w-3.5 shrink-0 cursor-pointer appearance-none rounded-[3px] border border-border-strong bg-bg-elevated transition-colors"
                  style={
                    hardDeleteBotOnRemove
                      ? {
                          backgroundColor: '#dc2626',
                          borderColor: '#dc2626',
                          backgroundImage:
                            "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12' fill='none' stroke='white' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2.5 6.2L5 8.7L9.5 3.5'/%3E%3C/svg%3E\")",
                          backgroundPosition: 'center',
                          backgroundRepeat: 'no-repeat'
                        }
                      : undefined
                  }
                />
                <span>
                  连同彻底删除该专属 Bot 定义（从 bots.json 永久移除，仍保留校准台历史简历）
                </span>
                {hardDeleteBotOnRemove && (
                  <span className="rounded bg-status-danger/15 px-1.5 py-0.5 text-[10px] font-semibold text-status-danger">
                    ⚠ 不可撤销 Bot 定义
                  </span>
                )}
              </label>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={slotMutating}
              data-testid="confirm-remove-account-btn"
              onClick={() => void handleConfirmRemoveSlot()}
              className="rounded-md bg-[#dc2626] px-2.5 py-1 text-[11px] font-semibold text-white transition-colors hover:bg-[#b91c1c] disabled:opacity-50"
            >
              {confirmRemoveSlot.bot?.handle
                ? hardDeleteBotOnRemove
                  ? '⚠ 确认移除并彻底删除 Bot'
                  : '确认移除并软停放 Bot'
                : '确认移除'}
            </button>
            <button
              type="button"
              disabled={slotMutating}
              onClick={() => {
                setConfirmRemoveSlot(null)
                setHardDeleteBotOnRemove(false)
              }}
              className="rounded-md border border-border-default bg-bg-canvas px-2 py-1 text-[11px] text-text-primary hover:bg-bg-hover"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Zero-Problem Platform Viewport: all diagnostics, warnings, lock/risk recovery live in Bot chat (@zp) */}
      {/* Persistent Webview Stack (Physically unmounts locked slots across ALL 4 platforms -> 0 background <webview> traffic!) */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {visibleDescriptors.flatMap((ch) =>
          getPlatformSlots(ch.platform).map((slot) => {
            const st = slotStatusMap[slot.slotKey] ?? slot.status
            if (!visitedSlots.has(slot.slotKey) || isSlotLocked(st)) return null
            return (
              <PersistentChannelWebviewPane
                key={slot.slotKey}
                descriptor={ch}
                accountId={slot.accountId}
                slotKey={slot.slotKey}
                slotLabel={resolveSlotDisplayName(slot, st)}
                partition={slot.partition}
                visible={activePlatform === ch.platform && activeAccountId === slot.accountId}
                status={st}
                isAiLocked={false}
                zoomFactor={zoomByPlatform[ch.platform]}
                modeSwitching={modeSwitching}
                nowMs={nowMs}
                browserBridge={browserBridge}
                onLeaseReady={handleLeaseReady}
                onRegisterPaneActions={handleRegisterPaneActions}
                onNavStateChange={handlePaneNavStateChange}
                onTriggerAutoSync={handleAutoSyncForSlot}
                onTakeOver={handleTakeOver}
              />
            )
          })
        )}

        {activeIsAiLocked && (
          <div
            data-testid={
              activeAccountId === DEFAULT_ACCOUNT_SLOT_ID
                ? `${activePlatform}-locked-unmounted-card`
                : `${activeSlotKey}-locked-unmounted-card`
            }
            data-slot-key={activeSlotKey}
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
                  <span>
                    AI 正在执行{activeDescriptor.label}任务
                    {hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''}
                  </span>
                </div>
                <p className="text-[12px] leading-relaxed text-text-secondary">
                  AI 正在串行执行当前账号任务，页面已临时锁定以防并发冲突；任务结束后会自动恢复
                  {hasMultipleSlotsOnActivePlatform ? '（可切至上方其他账号继续正常操作）' : ''}。
                </p>
              </div>
              <div className="font-mono tabular-nums rounded-md bg-bg-subtle py-1.5 text-[12px] text-accent-ai">
                已托管时长：{formatElapsedTimer(activeStatus?.aiStartedAt ?? null, nowMs)}
              </div>
              {activeStatus?.sessionTurnActive ? (
                <div
                  data-testid={
                    activeAccountId === DEFAULT_ACCOUNT_SLOT_ID
                      ? `${activePlatform}-session-turn-locked-notice`
                      : `${activeSlotKey}-session-turn-locked-notice`
                  }
                  className="rounded-md border border-accent-ai-border/70 bg-accent-ai-soft/70 px-3 py-2 text-[11.5px] font-medium text-accent-ai"
                >
                  AI 会话运行中 · 结束后将自动解除锁定
                </div>
              ) : (
                <button
                  type="button"
                  disabled={modeSwitching}
                  onClick={() => void handleTakeOver(activePlatform, activeAccountId)}
                  className="inline-flex h-[32px] items-center justify-center gap-1.5 rounded-md bg-action-primary-bg px-4 text-[12.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                >
                  <Hand className="h-3.5 w-3.5" />
                  <span>立即人工接管</span>
                </button>
              )}
            </div>
          </div>
        )}

        {activeIsAutoTurnStandby && (
          <div
            data-testid={
              activeAccountId === DEFAULT_ACCOUNT_SLOT_ID
                ? `${activePlatform}-auto-turn-standby-card`
                : `${activeSlotKey}-auto-turn-standby-card`
            }
            data-slot-key={activeSlotKey}
            className="flex h-full w-full flex-col items-center justify-center bg-bg-canvas p-6 text-center select-none"
          >
            <div className="w-[430px] max-w-full space-y-3 rounded-[10px] border border-border-default bg-bg-elevated p-5 text-center shadow-sm">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-bg-subtle text-text-secondary">
                <ShieldCheck className="h-5 w-5 text-status-success" />
              </div>
              <div className="space-y-1.5">
                <div className="text-[14px] font-semibold text-text-primary">
                  {activeDescriptor.label}
                  {hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''} · 低扰动待机就绪
                </div>
                <p className="text-[12px] leading-relaxed text-text-secondary">
                  本轮 AI 自动寻聘已结束，通道已恢复空闲就绪（下一轮定时/自动任务可直接接管执行）。为避免频繁挂载官方页长连接触发双端风控，当前保持轻量待机；如需人工查看或操作官网页面，点击下方按钮即可随时打开。
                </p>
              </div>
              <button
                type="button"
                data-testid={
                  activeAccountId === DEFAULT_ACCOUNT_SLOT_ID
                    ? `${activePlatform}-open-official-page-btn`
                    : `${activeSlotKey}-open-official-page-btn`
                }
                onClick={handleOpenOfficialPageFromStandby}
                className="inline-flex h-[32px] items-center justify-center gap-1.5 rounded-md bg-action-primary-bg px-4 text-[12.5px] font-medium text-action-primary-text hover:bg-action-primary-hover"
              >
                <Hand className="h-3.5 w-3.5" />
                <span>进入人工页面 / 打开官方页</span>
              </button>
            </div>
          </div>
        )}

        {!visitedSlots.has(activeSlotKey) && !activeIsAiLocked && !statusLoaded && (
          <div className="flex h-full w-full items-center justify-center text-[12px] text-text-muted">
            正在核验{activeDescriptor.label}渠道状态…
          </div>
        )}
      </div>
    </div>
  )
}

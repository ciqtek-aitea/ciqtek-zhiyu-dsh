import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  Edit3,
  Hand,
  Home,
  Info,
  Lock,
  Plus,
  RefreshCw,
  ShieldAlert,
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
  type BrowserSessionSnapshot,
  type ChannelAccountSlotStatusView,
  type ChannelDescriptor,
  type ChannelReconcileStaleLockResult,
  type ChannelSessionStatus,
  type ChannelSlotKey,
  type ChannelUpstreamErrorDetails,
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
  formatChannelSyncStatus,
  isAuthExpiredChannelStatus,
  isChannelLockedStatus,
  isSilentAutoSyncError,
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
import { controlStateLabel, formatElapsedTimer } from '../lib/review-utils.js'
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

/** Restrained cross-device & 24h-cooldown anti-risk reminder shown in ChannelBrowserTab banners and status tips. */
export const ANTI_RISK_DEVICE_HYGIENE_NOTICE =
  '建议一机一号专用，切勿在多台电脑短时间切换同一招聘账号；若平台显示 24 小时限制请静待倒计时归零，切勿反复点重试。'

const RISK_HOLD_CODE_RE =
  /LIEPIN_REJECTED|LIEPIN_RISK_BLOCKED|LIEPIN_RATE_LIMITED|LIEPIN_FORBIDDEN_403|BOSS_RISK_CONFIRMATION_REQUIRED|BOSS_RATE_LIMITED|BOSS_PLATFORM_PAUSED|BOSS_ACCOUNT_RISK_PAUSED|ZHILIAN_RISK_BLOCKED|ZHILIAN_RATE_LIMITED|ZHILIAN_PLATFORM_PAUSED|FIFTYONEJOB_RISK_BLOCKED|FIFTYONEJOB_RATE_LIMITED|RISK_BLOCKED|RISK_VERIFICATION_REQUIRED|RATE_LIMITED|PLATFORM_STOPPED|PLATFORM_PAUSED|\b100715\b/i

const PROTECTIVE_COOLDOWN_CODE_RE =
  /^(?:LIEPIN_SAFETY_BUDGET_REACHED|LIEPIN_TRANSPORT_COOLDOWN|ZHILIAN_SAFETY_BUDGET_REACHED|ZHILIAN_TRANSPORT_COOLDOWN|ZHILIAN_ERROR_CIRCUIT_OPEN)$|(?:_SAFETY_BUDGET_REACHED|_TRANSPORT_COOLDOWN|_ERROR_CIRCUIT_OPEN)$/i

const MULTI_DEVICE_COLLISION_CODE_RE =
  /^(?:MULTI_DEVICE_COLLISION_SUSPECTED|MULTI_ACCOUNT_STATE_DIR_COLLISION)$/i

function isRiskHoldBannerStatus(status?: ChannelSessionStatus): boolean {
  if (!status) return false
  if (status.workspaceWarning?.isRiskHold === true) return true
  if (status.interventionCode && RISK_HOLD_CODE_RE.test(status.interventionCode)) return true
  if (status.workspaceWarning?.code && RISK_HOLD_CODE_RE.test(status.workspaceWarning.code)) {
    return true
  }
  return false
}

function sanitizeHrInterventionReason(
  platformLabel: string,
  slotDisplayName: string,
  rawReason?: string | null,
  isAuthExpiry = false
): string {
  const trimmed = typeof rawReason === 'string' ? rawReason.trim() : ''
  const containsCliJargon =
    /recruit-(?:boss|zhilian|liepin|51job)|platform-stop\.json|--workspace|--probe-session-stop/i.test(
      trimmed
    )
  if (!trimmed || containsCliJargon) {
    return isAuthExpiry
      ? `${platformLabel}（${slotDisplayName}）登录状态已失效，请确认已在下方官方页面扫码登录当前绑定账号，完成后点击「已登录，重新核验」。`
      : `检测到${platformLabel}（${slotDisplayName}）安全暂停或登录态失效，请在下方常驻页面处理完成后点击继续。`
  }
  return trimmed
}

function formatUpstreamDiagnosticChips(
  details?: ChannelUpstreamErrorDetails | null
): Array<{ label: string; value: string }> {
  if (!details) return []
  const chips: Array<{ label: string; value: string }> = []
  if (typeof details.httpStatus === 'number') {
    chips.push({ label: 'HTTP', value: String(details.httpStatus) })
  }
  if (details.endpoint) {
    chips.push({ label: '端点', value: details.endpoint })
  }
  if (details.businessCode !== undefined && details.businessCode !== null && details.businessCode !== '') {
    chips.push({ label: '业务码', value: String(details.businessCode) })
  }
  if (details.hasSecInterceptHeader === true) {
    chips.push({ label: '安全拦截头', value: '命中' })
  }
  if (Array.isArray(details.setCookieNames) && details.setCookieNames.length > 0) {
    chips.push({ label: 'Set-Cookie 键', value: details.setCookieNames.join(', ') })
  }
  if (details.businessMsgSnippet) {
    chips.push({ label: '上游提示', value: details.businessMsgSnippet })
  }
  return chips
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
          reload: () => handle.reload()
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
        renderFallback={({ error }) => (
          <div className="flex h-full flex-col items-center justify-center p-6 text-center">
            <div className="max-w-md space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-5">
              <div className="text-[13.5px] font-semibold text-text-primary">
                {descriptor.label}常驻官方浏览器（{partition}）
              </div>
              {error && (
                <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                  {error}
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
                <div>当前账号槽位：{slotLabel}</div>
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
                  AI 正在托管操作{descriptor.label}
                  {!isDefaultSlot ? ` · ${slotLabel}` : ''}（界面已锁定，防人机并发风控）
                </span>
              </div>
              <p className="text-[12px] leading-relaxed text-text-secondary">
                {status?.activeActionLabel ||
                  `AI 正在串行执行${descriptor.label}寻聘任务，已临时锁定当前账号页面但保持浏览器常驻不销毁（不影响同平台其他账号操作）。`}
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
                AI 会话运行中，禁止人工接管 · 会话结束后将自动解除锁定恢复人工模式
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

function formatWriteLockOperationChinese(op?: string | null): string {
  const normalized = (op ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (normalized === 'greet') return '打招呼'
  if (normalized === 'send' || normalized === 'send-message') return '发消息'
  if (normalized === 'request-attachment') return '索要附件'
  if (normalized === 'accept-attachment') return '接收附件'
  return '写入操作'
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
  const [actionErrorBySlot, setActionErrorBySlot] = useState<
    Partial<Record<ChannelSlotKey, string | null>>
  >({})
  const setSlotActionError = useCallback(
    (slotKey: ChannelSlotKey, message: string | null) => {
      setActionErrorBySlot((prev) =>
        prev[slotKey] === message ? prev : { ...prev, [slotKey]: message }
      )
    },
    []
  )
  const [autoSyncHints, setAutoSyncHints] = useState<Partial<Record<ChannelSlotKey, string | null>>>(
    {}
  )
  const [oneClickRecoveryConfirmBySlot, setOneClickRecoveryConfirmBySlot] = useState<
    Partial<Record<ChannelSlotKey, boolean>>
  >({})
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
  const [provisionErrorBySlot, setProvisionErrorBySlot] = useState<
    Partial<Record<ChannelSlotKey, string>>
  >({})
  const [provisionErrorBanner, setProvisionErrorBanner] = useState<{
    slotKey?: ChannelSlotKey
    accountId?: string
    displayName?: string
    message: string
  } | null>(null)
  const addPopoverRef = useRef<HTMLDivElement | null>(null)

  const leasesRef = useRef<Partial<Record<ChannelSlotKey, string>>>({})
  const paneActionsRef = useRef<Partial<Record<ChannelSlotKey, ChannelPaneActions>>>({})
  const syncingSetRef = useRef<Set<ChannelSlotKey>>(new Set())
  const resumeInFlightBySlotRef = useRef<Set<ChannelSlotKey>>(new Set())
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
        resumeInFlightBySlotRef.current.has(slotKey) ||
        isChannelLockedStatus(st) ||
        !shouldTriggerAutoSync(st)
      ) {
        return false
      }
      if (mode === 'auto' && !browserBridge?.readSessionSnapshot) return false

      const descriptor =
        descriptors.find((d) => d.platform === platform) ?? DEFAULT_CHANNEL_REGISTRY[0]
      const partition = st?.partition || buildChannelSlotPartition(platform, accountId)

      if (mode === 'manual') {
        setSlotActionError(slotKey, null)
      }

      syncingSetRef.current.add(slotKey)
      setSyncingSlotKey(slotKey)
      try {
        if (!browserBridge?.readSessionSnapshot) {
          throw new Error(
            '当前环境未挂载 DSH Desktop readSessionSnapshot 桥接，请在二开版 DSH Desktop 中执行单向同步。'
          )
        }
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
          if (mode === 'auto') {
            setAutoSyncHints((prev) => ({ ...prev, [slotKey]: transportWarn.message }))
          }
        } else {
          setAutoSyncHints((prev) => ({ ...prev, [slotKey]: null }))
        }
        setSlotActionError(slotKey, null)
        if (transportWarn) {
          return 'cooldown'
        }
        return nextStatus.state === 'human_gui' && Boolean(nextStatus.lastSyncedAt)
          ? 'synced'
          : 'retry'
      } catch (err) {
        const errCode = (err as { code?: string })?.code
        const message = (err as Error)?.message || `单向同步${descriptor.label}登录态失败`
        if (mode === 'manual' || errCode === 'DUPLICATE_PLATFORM_ACCOUNT') {
          setSlotActionError(slotKey, message)
        } else if (isSilentAutoSyncError(err)) {
          setAutoSyncHints((prev) => ({ ...prev, [slotKey]: null }))
        } else {
          setAutoSyncHints((prev) => ({ ...prev, [slotKey]: message }))
        }
        return isTransportAutoSyncError(err) ? 'cooldown' : 'retry'
      } finally {
        syncingSetRef.current.delete(slotKey)
        setSyncingSlotKey((curr) => (curr === slotKey ? null : curr))
      }
    },
    [apiClient, applyIncomingSlotStatuses, browserBridge, descriptors, setSlotActionError]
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
  const actionError = actionErrorBySlot[activeSlotKey] ?? null
  const setActionError = (message: string | null) => setSlotActionError(activeSlotKey, message)
  const activeSlotDisplayName = resolveSlotDisplayName(activeSlot, slotStatusMap[activeSlotKey])
  const activeStatus = slotStatusMap[activeSlotKey] ?? activeSlot.status
  const activeIsAiLocked = isSlotLocked(activeStatus)
  const activeIsManualHumanTakeover =
    activeStatus?.state === 'human_gui' && activeStatus.lockMode === 'manual_human_takeover'
  const activeSyncing = syncingSlotKey === activeSlotKey
  const activeAutoSyncHint = autoSyncHints[activeSlotKey] ?? null
  const activeSyncDisplay = formatChannelSyncStatus(
    activePlatform,
    activeStatus,
    activeSyncing,
    activeAutoSyncHint,
    nowMs
  )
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
    setActionError(null)
    setRenamingSlotKey(null)
  }

  const handleCreateAccountSlot = async () => {
    if (!apiClient.createChannelAccount || slotMutating) return
    setSlotMutating(true)
    setActionError(null)
    setProvisionErrorBanner(null)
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
      if (autoCreateBotOnAdd && created.botProvision && !created.botProvision.ok) {
        const msg = created.botProvision.errorMessage || '专属 Bot 热创建失败，请重试'
        setProvisionErrorBySlot((prev) => ({ ...prev, [created.slotKey]: msg }))
        setProvisionErrorBanner({
          slotKey: created.slotKey,
          accountId: created.accountId,
          displayName: created.label || created.accountId,
          message: msg
        })
      }
    } catch (err) {
      setActionError((err as Error).message || '添加账号槽位失败')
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
    setProvisionErrorBySlot((prev) => {
      if (!prev[slot.slotKey]) return prev
      const next = { ...prev }
      delete next[slot.slotKey]
      return next
    })
    setProvisionErrorBanner((prev) => (prev?.slotKey === slot.slotKey ? null : prev))
    try {
      await apiClient.provisionChannelAccountBot(slot.platform, slot.accountId)
      await refreshChannels()
    } catch (err) {
      const msg = (err as Error).message || '创建专属 Bot 失败，请重试'
      setProvisionErrorBySlot((prev) => ({ ...prev, [slot.slotKey]: msg }))
      setProvisionErrorBanner({
        slotKey: slot.slotKey,
        accountId: slot.accountId,
        displayName: resolveSlotDisplayName(slot, slotStatusMap[slot.slotKey]),
        message: msg
      })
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
    setProvisionErrorBanner(null)
    try {
      const res = await apiClient.provisionAllChannelAccountBots(activePlatform)
      await refreshChannels()
      if (res.failed && res.failed.length > 0) {
        const first = res.failed[0]!
        setProvisionErrorBySlot((prev) => {
          const next = { ...prev }
          for (const f of res.failed) {
            next[f.slotKey] = f.errorMessage
          }
          return next
        })
        setProvisionErrorBanner({
          slotKey: first.slotKey,
          accountId: first.accountId,
          displayName: first.accountId,
          message: `部分副号创建专属 Bot 失败（${res.failed.length} 个）：${first.errorMessage}`
        })
      } else {
        setProvisionErrorBySlot({})
      }
    } catch (err) {
      setProvisionErrorBanner({
        message: (err as Error).message || '批量补建专属 Bot 失败，请重试'
      })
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
    setActionError(null)
    try {
      await apiClient.updateChannelAccount(slot.platform, slot.accountId, { label: nextLabel })
      setRenamingSlotKey(null)
      setRenameDraft('')
      await refreshChannels()
    } catch (err) {
      setActionError((err as Error).message || '重命名账号失败')
    } finally {
      setSlotMutating(false)
    }
  }

  const handleSetDefaultSlot = async (slot: ChannelAccountSlotStatusView) => {
    if (!apiClient.updateChannelAccount || slot.isDefault || slotMutating) return
    setSlotMutating(true)
    setActionError(null)
    try {
      await apiClient.updateChannelAccount(slot.platform, slot.accountId, { isDefault: true })
      await refreshChannels()
    } catch (err) {
      setActionError((err as Error).message || '设为默认账号失败')
    } finally {
      setSlotMutating(false)
    }
  }

  const handleConfirmRemoveSlot = async () => {
    const target = confirmRemoveSlot
    if (!target || !apiClient.deleteChannelAccount || slotMutating) return
    setSlotMutating(true)
    setActionError(null)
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
    } catch (err) {
      setActionError((err as Error).message || '移除账号槽位失败')
      setConfirmRemoveSlot(null)
      setHardDeleteBotOnRemove(false)
    } finally {
      setSlotMutating(false)
    }
  }

  const handleGoHome = () => {
    if (activeIsAiLocked || activeStatus?.sessionTurnActive) return
    setActionError(null)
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
      setSlotActionError(slotKey, null)
      try {
        const reason = `HR 点击立即人工接管，已暂停 AI 工具并解锁${descriptor.label}浏览器`
        const nextStatus =
          accountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.switchChannelMode(platform, 'human_gui', reason, accountId)
            : await apiClient.switchChannelMode(platform, 'human_gui', reason)
        applyIncomingSlotStatuses([[slotKey, nextStatus]], { notify: true })
      } catch (err) {
        setSlotActionError(slotKey, (err as Error).message || '立即人工接管失败')
      } finally {
        setModeSwitching(false)
      }
    },
    [apiClient, applyIncomingSlotStatuses, descriptors, modeSwitching, setSlotActionError]
  )

  const handleHandOverToAi = async () => {
    if (modeSwitching) return
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    const targetPartition = activeSlot.partition
    const targetAllowedDomains = activeDescriptor.allowedDomains
    const targetLabel = activeDescriptor.label
    setModeSwitching(true)
    setSlotActionError(targetSlotKey, null)
    try {
      if (browserBridge?.readSessionSnapshot) {
        const lease = leasesRef.current[targetSlotKey] || targetPartition
        const snapshot = await browserBridge.readSessionSnapshot(lease, targetAllowedDomains)
        if (targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID) {
          await apiClient.syncChannelSnapshot(targetPlatform, snapshot, targetAccountId)
        } else {
          await apiClient.syncChannelSnapshot(targetPlatform, snapshot)
        }
      }
      const nextStatus =
        targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
          ? await apiClient.switchChannelMode(targetPlatform, 'ai_running', undefined, targetAccountId)
          : await apiClient.switchChannelMode(targetPlatform, 'ai_running')
      applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
    } catch (err) {
      setSlotActionError(
        targetSlotKey,
        (err as Error).message || `交由 AI 托管失败，请确认${targetLabel}已扫码登录`
      )
    } finally {
      setModeSwitching(false)
    }
  }

  const handleReleaseHumanTakeover = async () => {
    if (modeSwitching) return
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    setModeSwitching(true)
    setSlotActionError(targetSlotKey, null)
    try {
      const nextStatus =
        targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
          ? await apiClient.switchChannelMode(
              targetPlatform,
              'release_human_takeover',
              undefined,
              targetAccountId
            )
          : await apiClient.switchChannelMode(targetPlatform, 'release_human_takeover')
      applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
    } catch (err) {
      setSlotActionError(targetSlotKey, (err as Error).message || '恢复 AI 可用失败')
    } finally {
      setModeSwitching(false)
    }
  }

  const [clearingStop, setClearingStop] = useState(false)
  const [acknowledgingCollisionBySlot, setAcknowledgingCollisionBySlot] = useState<
    Partial<Record<ChannelSlotKey, boolean>>
  >({})
  const acknowledgingCollision = Boolean(acknowledgingCollisionBySlot[activeSlotKey])
  const [reverifyingCoexistenceBySlot, setReverifyingCoexistenceBySlot] = useState<
    Partial<Record<ChannelSlotKey, boolean>>
  >({})
  const reverifyCoexistenceInFlightRef = useRef<Partial<Record<ChannelSlotKey, boolean>>>({})
  const reverifyingCoexistence = Boolean(reverifyingCoexistenceBySlot[activeSlotKey])
  const [riskUnlockConfirmedBySlot, setRiskUnlockConfirmedBySlot] = useState<
    Record<string, boolean>
  >({})
  const [reconcilingLock, setReconcilingLock] = useState(false)
  const [lockReconcileHints, setLockReconcileHints] = useState<Record<string, string | null>>({})
  const [lockReconcileResults, setLockReconcileResults] = useState<
    Record<string, ChannelReconcileStaleLockResult | null>
  >({})
  const [abandonHistoricalConfirmedBySlot, setAbandonHistoricalConfirmedBySlot] = useState<
    Record<string, boolean>
  >({})

  const handleReconcileStaleLock = async (confirmOptions?: {
    confirmDisposition?: StaleLockConfirmDisposition
    requestId?: string
    requestIds?: string[]
    settleAllHistorical?: boolean
    reason?: string
  }) => {
    if (reconcilingLock || modeSwitching || !apiClient.reconcileStaleLock) return
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    setReconcilingLock(true)
    setSlotActionError(targetSlotKey, null)
    try {
      const res = await apiClient.reconcileStaleLock(targetPlatform, {
        ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {}),
        ...(confirmOptions?.requestId ? { requestId: confirmOptions.requestId } : {}),
        ...(confirmOptions?.requestIds && confirmOptions.requestIds.length > 0
          ? { requestIds: confirmOptions.requestIds }
          : {}),
        ...(confirmOptions?.settleAllHistorical ? { settleAllHistorical: true } : {}),
        ...(confirmOptions?.confirmDisposition
          ? { confirmDisposition: confirmOptions.confirmDisposition }
          : {}),
        ...(confirmOptions?.reason ? { reason: confirmOptions.reason } : {})
      })
      applyIncomingSlotStatuses([[targetSlotKey, res.status]], { notify: true })
      setLockReconcileHints((prev) => ({
        ...prev,
        [targetSlotKey]: res.message
      }))
      setLockReconcileResults((prev) => ({
        ...prev,
        [targetSlotKey]: res.cleared ? null : res
      }))
      if (res.cleared || (res.settledRequestIds && res.settledRequestIds.length > 0)) {
        setAbandonHistoricalConfirmedBySlot((prev) => ({
          ...prev,
          [targetSlotKey]: false
        }))
      }
    } catch (err) {
      setSlotActionError(targetSlotKey, (err as Error).message || '核对残留写锁失败，请稍后重试')
    } finally {
      setReconcilingLock(false)
    }
  }

  const handleOneClickSafeRecovery = async () => {
    if (reconcilingLock || modeSwitching || !apiClient.reconcileStaleLock) return
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    const targetLabel = activeDescriptor.label
    const wasLockIntervention =
      activeStatus?.state === 'intervention_required' &&
      !isRiskHoldBannerStatus(activeStatus) &&
      !isAuthExpiredChannelStatus(activeStatus)
    setReconcilingLock(true)
    setSlotActionError(targetSlotKey, null)
    try {
      const accountOpt =
        targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {}
      let finalRes = await apiClient.reconcileStaleLock(targetPlatform, accountOpt)
      const followup = resolveOneClickSafeRecoveryFollowup(finalRes)
      if (followup) {
        finalRes = await apiClient.reconcileStaleLock(targetPlatform, {
          ...accountOpt,
          ...followup
        })
      }

      let nextStatus = finalRes.status
      if (finalRes.cleared && wasLockIntervention) {
        const resumed = await (
          targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? apiClient.switchChannelMode(targetPlatform, 'ai_running', undefined, targetAccountId)
            : apiClient.switchChannelMode(targetPlatform, 'ai_running')
        ).catch(() => null)
        if (resumed) nextStatus = resumed
      }

      applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
      setOneClickRecoveryConfirmBySlot((prev) => ({ ...prev, [targetSlotKey]: false }))
      setLockReconcileHints((prev) => ({
        ...prev,
        [targetSlotKey]: finalRes.cleared
          ? `${targetLabel}已安全归档未确认记录（绝不重发），自动寻聘已恢复。`
          : finalRes.message
      }))
      setLockReconcileResults((prev) => ({
        ...prev,
        [targetSlotKey]: finalRes.cleared ? null : finalRes
      }))
      if (finalRes.cleared || (finalRes.settledRequestIds && finalRes.settledRequestIds.length > 0)) {
        setAbandonHistoricalConfirmedBySlot((prev) => ({
          ...prev,
          [targetSlotKey]: false
        }))
      }
    } catch (err) {
      setSlotActionError(targetSlotKey, (err as Error).message || '一键安全恢复失败，请稍后重试')
    } finally {
      setReconcilingLock(false)
    }
  }

  const handleAcknowledgeCollision = async () => {
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    if (
      acknowledgingCollisionBySlot[targetSlotKey] ||
      modeSwitching ||
      !apiClient.acknowledgeChannelCollision
    ) {
      return
    }
    setAcknowledgingCollisionBySlot((prev) => ({ ...prev, [targetSlotKey]: true }))
    setSlotActionError(targetSlotKey, null)
    try {
      const res = await apiClient.acknowledgeChannelCollision(targetPlatform, {
        slotKey: targetSlotKey,
        ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {})
      })
      applyIncomingSlotStatuses([[targetSlotKey, res.status]], { notify: true })
      if (res.stillActive) {
        const countLabel =
          typeof res.remainingCount === 'number' && res.remainingCount > 0
            ? `（当前仍有 ${res.remainingCount} 条未消除的活跃 401 异常记录）`
            : ''
        setSlotActionError(
          targetSlotKey,
          `碰撞预警尚未完全消除${countLabel}，请核查本机系统时间或诊断记录后重试。`
        )
      }
    } catch (err) {
      setSlotActionError(targetSlotKey, (err as Error).message || '消除碰撞预警失败，请稍后重试')
    } finally {
      setAcknowledgingCollisionBySlot((prev) => ({ ...prev, [targetSlotKey]: false }))
    }
  }

  const handleReverifyBossCoexistence = async () => {
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    if (
      targetPlatform !== 'boss' ||
      reverifyCoexistenceInFlightRef.current[targetSlotKey] ||
      reverifyingCoexistenceBySlot[targetSlotKey] ||
      modeSwitching ||
      !apiClient.reverifyBossCoexistence
    ) {
      return
    }
    reverifyCoexistenceInFlightRef.current[targetSlotKey] = true
    setReverifyingCoexistenceBySlot((prev) => ({ ...prev, [targetSlotKey]: true }))
    setSlotActionError(targetSlotKey, null)
    try {
      await apiClient.reverifyBossCoexistence({
        ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {}),
        reason: 'ui_channel_tab_reverify'
      })
      await refreshChannels()
    } catch (err) {
      setSlotActionError(
        targetSlotKey,
        (err as Error).message || 'BOSS 共存凭证重新核验未通过，旧凭证已原样保留。'
      )
      await refreshChannels().catch(() => undefined)
    } finally {
      reverifyCoexistenceInFlightRef.current[targetSlotKey] = false
      setReverifyingCoexistenceBySlot((prev) => ({ ...prev, [targetSlotKey]: false }))
    }
  }

  const handleClearPlatformStop = async () => {
    if (clearingStop || modeSwitching) return
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    const targetPartition = activeSlot.partition
    const targetAllowedDomains = activeDescriptor.allowedDomains
    const isRiskHold = isRiskHoldBannerStatus(activeStatus)
    if (isRiskHold && !riskUnlockConfirmedBySlot[targetSlotKey]) {
      setSlotActionError(
        targetSlotKey,
        '请先勾选确认您已在独立浏览器或官方 App 核验账号状态并等待冷却期。'
      )
      return
    }
    setClearingStop(true)
    setSlotActionError(targetSlotKey, null)
    try {
      let snapshot: BrowserSessionSnapshot | undefined
      if (browserBridge?.readSessionSnapshot) {
        try {
          const lease = leasesRef.current[targetSlotKey] || targetPartition
          snapshot = await browserBridge.readSessionSnapshot(lease, targetAllowedDomains)
        } catch {
          snapshot = undefined
        }
      }
      if (apiClient.clearChannelStop) {
        const res = await apiClient.clearChannelStop(targetPlatform, {
          confirmVerified: true,
          snapshot,
          ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {})
        })
        applyIncomingSlotStatuses([[targetSlotKey, res.status]], { notify: true })
        setAutoSyncHints((prev) => ({ ...prev, [targetSlotKey]: null }))
        setRiskUnlockConfirmedBySlot((prev) => ({ ...prev, [targetSlotKey]: false }))
      } else if (snapshot) {
        const nextStatus =
          targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.syncChannelSnapshot(targetPlatform, snapshot, targetAccountId)
            : await apiClient.syncChannelSnapshot(targetPlatform, snapshot)
        applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
      }
    } catch (err) {
      setSlotActionError(
        targetSlotKey,
        (err as Error).message || '解除平台安全暂停失败，请确认官网账号状态后重试'
      )
    } finally {
      setClearingStop(false)
    }
  }

  const handleResumeAfterIntervention = async () => {
    const targetPlatform = activePlatform
    const targetSlotKey = activeSlotKey
    const targetAccountId = activeAccountId
    const targetPartition = activeSlot.partition
    const targetAllowedDomains = activeDescriptor.allowedDomains
    const targetLabel = activeDescriptor.label
    if (modeSwitching || resumeInFlightBySlotRef.current.has(targetSlotKey)) return
    const isRiskIntervention =
      isRiskHoldBannerStatus(activeStatus) && !isAuthExpiredChannelStatus(activeStatus)
    const isAuthExpiryIntervention =
      isAuthExpiredChannelStatus(activeStatus) && !isRiskIntervention
    if (isRiskIntervention && !riskUnlockConfirmedBySlot[targetSlotKey]) {
      setSlotActionError(
        targetSlotKey,
        '请先勾选确认您已在独立浏览器或官方 App 完成安全核验并等待冷却期。'
      )
      return
    }
    resumeInFlightBySlotRef.current.add(targetSlotKey)
    syncingSetRef.current.add(targetSlotKey)
    setModeSwitching(true)
    setSlotActionError(targetSlotKey, null)
    try {
      let snapshot: BrowserSessionSnapshot | undefined
      if (browserBridge?.readSessionSnapshot) {
        try {
          const lease = leasesRef.current[targetSlotKey] || targetPartition
          snapshot = await browserBridge.readSessionSnapshot(lease, targetAllowedDomains)
        } catch {
          snapshot = undefined
        }
      }
      // Item #290 P1-2: For risk interventions (LIEPIN_REJECTED / LIEPIN_RISK_BLOCKED / etc.),
      // clear the hold/stop ONLY and enter the 15~30s post-clear cooldown without slamming `whoami` or immediately entering AI mode!
      if (isRiskIntervention && apiClient.clearChannelStop) {
        const cleared = await apiClient.clearChannelStop(targetPlatform, {
          confirmVerified: true,
          snapshot,
          ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {})
        })
        applyIncomingSlotStatuses([[targetSlotKey, cleared.status]], { notify: true })
        setRiskUnlockConfirmedBySlot((prev) => ({ ...prev, [targetSlotKey]: false }))
        await refreshChannels().catch(() => undefined)
        return
      }
      // Item #558 e6457: For auth-expiry recovery (BOSS_SESSION_INVALID / ZHILIAN_SESSION_INVALID /
      // SESSION_EXPIRED), perform ONE single authoritative verification via `syncChannelSnapshot`
      // using ONLY a freshly-read snapshot from this slot's partition — NEVER fall back to stale cache,
      // NEVER unconditionally fire a second `switchChannelMode('resume_after_intervention')`, and ALWAYS
      // inspect the returned business state instead of assuming HTTP 200 means recovered!
      if (isAuthExpiryIntervention) {
        if (!snapshot) {
          setSlotActionError(
            targetSlotKey,
            `未能读取当前${targetLabel}页面登录状态，请先确认已在下方官方页面扫码登录当前绑定账号，再点击核验。`
          )
          return
        }
        const nextStatus =
          targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.syncChannelSnapshot(targetPlatform, snapshot, targetAccountId)
            : await apiClient.syncChannelSnapshot(targetPlatform, snapshot)
        applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
        await refreshChannels().catch(() => undefined)
        if (nextStatus.state === 'intervention_required') {
          const code = nextStatus.interventionCode || ''
          const hrMsg =
            code === 'RECOVERY_PROBE_UNSUPPORTED'
              ? `${targetLabel}当前运行组件尚不支持在线重新核验登录状态，已保留暂停保护；请勿重复点击，请联系管理员升级组件。`
              : isRiskHoldBannerStatus(nextStatus)
                ? sanitizeHrInterventionReason(
                    targetLabel,
                    activeSlotDisplayName,
                    nextStatus.interventionReason,
                    false
                  )
                : sanitizeHrInterventionReason(
                    targetLabel,
                    activeSlotDisplayName,
                    nextStatus.interventionReason,
                    true
                  )
          setSlotActionError(targetSlotKey, hrMsg)
        } else if (nextStatus.state === 'logged_out') {
          setSlotActionError(
            targetSlotKey,
            sanitizeHrInterventionReason(
              targetLabel,
              activeSlotDisplayName,
              nextStatus.workspaceWarning?.message,
              true
            )
          )
        } else {
          setAutoSyncHints((prev) => ({ ...prev, [targetSlotKey]: null }))
          setSlotActionError(targetSlotKey, null)
        }
        return
      }
      const isStopPause =
        Boolean(activeStatus?.workspaceWarning?.canClearStop) ||
        /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD|\b100715\b/i.test(
          activeStatus?.interventionCode || ''
        )
      if (isStopPause && apiClient.clearChannelStop) {
        await apiClient.clearChannelStop(targetPlatform, {
          confirmVerified: true,
          snapshot,
          ...(targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID ? { accountId: targetAccountId } : {})
        })
      } else if (snapshot) {
        const syncedStatus =
          targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
            ? await apiClient.syncChannelSnapshot(targetPlatform, snapshot, targetAccountId)
            : await apiClient.syncChannelSnapshot(targetPlatform, snapshot)
        applyIncomingSlotStatuses([[targetSlotKey, syncedStatus]], { notify: true })
        if (syncedStatus.state === 'intervention_required' || syncedStatus.state === 'logged_out') {
          setSlotActionError(
            targetSlotKey,
            sanitizeHrInterventionReason(
              targetLabel,
              activeSlotDisplayName,
              syncedStatus.interventionReason || syncedStatus.workspaceWarning?.message,
              isAuthExpiredChannelStatus(syncedStatus)
            )
          )
          await refreshChannels().catch(() => undefined)
          return
        }
      }
      const nextStatus =
        targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
          ? await apiClient.switchChannelMode(
              targetPlatform,
              'resume_after_intervention',
              undefined,
              targetAccountId
            )
          : await apiClient.switchChannelMode(targetPlatform, 'resume_after_intervention')
      applyIncomingSlotStatuses([[targetSlotKey, nextStatus]], { notify: true })
      await refreshChannels().catch(() => undefined)
    } catch (err) {
      setSlotActionError(
        targetSlotKey,
        sanitizeHrInterventionReason(
          targetLabel,
          activeSlotDisplayName,
          (err as Error).message,
          isAuthExpiryIntervention
        )
      )
    } finally {
      resumeInFlightBySlotRef.current.delete(targetSlotKey)
      syncingSetRef.current.delete(targetSlotKey)
      setModeSwitching(false)
    }
  }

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
              const slotsForPlat = getPlatformSlots(ch.platform)
              const selectedAccForPlat =
                selectedAccountByPlatform[ch.platform] ??
                slotsForPlat.find((s) => s.isDefault)?.accountId ??
                DEFAULT_ACCOUNT_SLOT_ID
              const st =
                slotStatusMap[makeChannelSlotKey(ch.platform, selectedAccForPlat)] ??
                slotsForPlat[0]?.status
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
                void handleTakeOver(activePlatform, activeAccountId)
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
                const isAuthExpiredSlot =
                  st.state === 'intervention_required' &&
                  isAuthExpiredChannelStatus(st) &&
                  !isRiskHoldBannerStatus(st)
                const isRiskPaused = st.state === 'intervention_required' && !isAuthExpiredSlot
                const isVerifiedOnline =
                  st.state === 'human_gui' &&
                  (Boolean(st.accountName?.trim()) ||
                    Boolean(st.accountId?.trim()) ||
                    st.protocolAllowed === true)
                const isProvisioningThis = provisioningSlotKeys.has(slot.slotKey)
                const provisionErr = provisionErrorBySlot[slot.slotKey]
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

                const pillBorderStyle = isRiskPaused || isAuthExpiredSlot
                  ? {
                      borderStyle: 'solid' as const,
                      borderColor: 'var(--status-warning-border)',
                      backgroundColor: 'var(--status-warning-bg)'
                    }
                  : provisionErr
                    ? {
                        borderStyle: 'dashed' as const,
                        borderColor: 'var(--status-danger-border)',
                        backgroundColor: 'var(--status-danger-bg)'
                      }
                    : isSelectedSlot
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
                      isSelectedSlot && !isRiskPaused && !provisionErr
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
                      } · ${controlStateLabel(st.state)}`}
                      className="inline-flex h-full items-center gap-1.5 px-2 text-[11px] whitespace-nowrap"
                    >
                      {hasMultipleSlotsOnActivePlatform ? (
                        isRiskPaused ? (
                          <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-status-warning" />
                        ) : isPrimarySlot ? (
                          <span
                            aria-hidden="true"
                            style={{ backgroundColor: platformTone.fg }}
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${locked ? 'animate-pulse' : ''}`}
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            style={{
                              borderColor: provisionErr ? 'var(--status-danger)' : platformTone.fg
                            }}
                            className={`h-1.5 w-1.5 shrink-0 rounded-full border-[1.5px] bg-transparent ${locked ? 'animate-pulse' : ''}`}
                          />
                        )
                      ) : (
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            locked
                              ? 'animate-pulse bg-accent-ai'
                              : isRiskPaused
                                ? 'bg-status-warning'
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
                      {isRiskPaused && (
                        <span className="text-[9.5px] font-semibold text-status-warning">
                          ⚠ 风控暂停
                        </span>
                      )}
                      {isAuthExpiredSlot && (
                        <span className="text-[9.5px] font-semibold text-status-warning">
                          ⚠ 登录失效
                        </span>
                      )}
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
                          const isMismatch =
                            Boolean(liveAccLabel) &&
                            Boolean(botDisplayLabel) &&
                            !botDisplayLabel.includes(liveAccLabel) &&
                            !liveAccLabel.includes(botDisplayLabel)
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
                              className={`mx-1 inline-flex h-[18px] min-w-0 max-w-[180px] items-center gap-1 rounded border px-1.5 text-[10px] font-semibold transition-colors hover:border-accent-ai-border hover:bg-accent-ai-soft hover:text-accent-ai ${
                                isMismatch
                                  ? 'border-status-warning/50 bg-status-warning/10 text-text-primary'
                                  : 'border-border-default bg-bg-elevated text-text-secondary'
                              }`}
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
                            title={
                              provisionErr
                                ? `创建失败：${provisionErr}（点击重试）`
                                : `为「${displayName}」一键创建专属 Bot（继承主 Bot 模型与技能、代码级硬锁 ${slot.slotKey}）`
                            }
                            className={`mx-1 inline-flex h-[18px] items-center gap-1 rounded border px-1.5 text-[10px] font-semibold whitespace-nowrap transition-colors disabled:cursor-wait disabled:opacity-65 ${
                              provisionErr
                                ? 'border-status-danger-border bg-status-danger-bg text-status-danger hover:border-[#dc2626] hover:bg-[#dc2626] hover:text-white'
                                : 'border-accent-ai-border bg-accent-ai-soft text-accent-ai hover:bg-accent-ai hover:text-white'
                            }`}
                          >
                            {isProvisioningThis ? (
                              <>
                                <RefreshCw className="h-2.5 w-2.5 animate-spin" />
                                <span>创建中…</span>
                              </>
                            ) : provisionErr ? (
                              <span>创建失败 · 重试</span>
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
                      setActionError(null)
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

      {/* Provisioning Failure Recovery Banner (never corrupts account login state) */}
      {provisionErrorBanner && (
        <div
          data-testid="bot-provision-error-banner"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-danger-border bg-status-danger-bg px-3 py-1.5 text-[11.5px] text-status-danger"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              创建{provisionErrorBanner.displayName ? ` ${provisionErrorBanner.displayName} ` : ' '}专属 Bot 失败：
              {provisionErrorBanner.message}
              {/登录态未受影响|登录态.*不受影响/.test(provisionErrorBanner.message)
                ? ''
                : '（已有账号登录态不受影响）'}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {provisionErrorBanner.accountId && (
              <button
                type="button"
                data-testid="bot-provision-error-retry-btn"
                onClick={() => {
                  const target = activePlatformSlots.find(
                    (s) => s.accountId === provisionErrorBanner.accountId
                  )
                  if (target) void handleProvisionSingleBot(target)
                }}
                className="rounded border border-status-danger-border bg-bg-canvas px-2 py-0.5 text-[10.5px] font-semibold text-status-danger hover:border-[#dc2626] hover:bg-[#dc2626] hover:text-white"
              >
                重试
              </button>
            )}
            <button
              type="button"
              onClick={() => setProvisionErrorBanner(null)}
              className="rounded px-1.5 py-0.5 text-[10.5px] font-medium text-status-danger hover:bg-status-danger/10"
            >
              关闭
            </button>
          </div>
        </div>
      )}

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

      {/* Manual Human Takeover Banner */}
      {activeIsManualHumanTakeover && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg/70 px-3 py-1.5 text-[11.5px] text-status-warning">
          <div className="flex min-w-0 items-center gap-1.5">
            <Hand className="h-3.5 w-3.5 shrink-0" />
            <span>
              当前为人工独占接管状态：AI {activeDescriptor.label}
              {hasMultipleSlotsOnActivePlatform ? `（${activeSlotDisplayName}）` : ''}工具已强互斥暂停（防人机并发风控
              {hasMultipleSlotsOnActivePlatform ? '，不影响同平台其他账号运行' : ''}）。操作完成后请点击「交由 AI 托管」或「恢复 AI 可用」。
            </span>
          </div>
        </div>
      )}

      {/* Risk / Auth Intervention Amber Bar */}
      {activeStatus?.state === 'intervention_required' && (() => {
        const isRiskIntervention =
          isRiskHoldBannerStatus(activeStatus) && !isAuthExpiredChannelStatus(activeStatus)
        const isAuthExpiryIntervention =
          isAuthExpiredChannelStatus(activeStatus) && !isRiskIntervention
        const upstreamChips = formatUpstreamDiagnosticChips(activeStatus.interventionDetails)
        const riskConfirmed = Boolean(riskUnlockConfirmedBySlot[activeSlotKey])
        return (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="min-w-0">
                <div className="font-semibold">
                  {isAuthExpiryIntervention
                    ? hasMultipleSlotsOnActivePlatform
                      ? `登录状态已失效（${activeSlotDisplayName}）· 请确认下方官方页面已登录本账号`
                      : `登录状态已失效 · 请确认下方${activeDescriptor.label}官方页面已登录当前账号`
                    : hasMultipleSlotsOnActivePlatform
                      ? `仅暂停 ${activeSlotDisplayName}${
                          activePlatformSlots.find((s) => s.accountId === activeAccountId)?.bot?.handle
                            ? ` (@${activePlatformSlots.find((s) => s.accountId === activeAccountId)?.bot?.handle})`
                            : ''
                        } 工具调用 · 请人工完成验证或重登（同平台兄弟专属 Bot 保持独立并行运行、不受连坐）`
                      : `AI 协议工具已自动暂停并解锁${activeDescriptor.label}页 · 请人工完成验证或重登`}
                </div>
                <div className="mt-0.5 opacity-95">
                  {sanitizeHrInterventionReason(
                    activeDescriptor.label,
                    activeSlotDisplayName,
                    activeStatus.interventionReason,
                    isAuthExpiryIntervention
                  )}
                </div>
                {upstreamChips.length > 0 && (
                  <div
                    data-testid={`${activePlatform}-upstream-risk-details`}
                    className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]"
                  >
                    {upstreamChips.map((chip) => (
                      <span
                        key={chip.label}
                        className="rounded border border-status-warning-border/70 bg-bg-canvas/70 px-1.5 py-0.5 font-mono text-text-primary"
                      >
                        {chip.label}: {chip.value}
                      </span>
                    ))}
                  </div>
                )}
                <div
                  data-testid={`${activePlatform}-risk-hygiene-notice`}
                  className="mt-1 text-[11px] opacity-90"
                >
                  {ANTI_RISK_DEVICE_HYGIENE_NOTICE}
                </div>
                {isRiskIntervention && (
                  <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-text-primary">
                    <input
                      type="checkbox"
                      data-testid={`${activePlatform}-risk-unlock-confirm-checkbox`}
                      checked={riskConfirmed}
                      onChange={(e) =>
                        setRiskUnlockConfirmedBySlot((prev) => ({
                          ...prev,
                          [activeSlotKey]: e.target.checked
                        }))
                      }
                      className="h-3.5 w-3.5 rounded border-status-warning-border accent-action-primary-bg"
                    />
                    <span>
                      我已在独立浏览器或官方 App 核验账号状态、完成安全验证，并已等待充分冷却期（解除后不立即发包，进入 15~30s 静默冷静期）
                    </span>
                  </label>
                )}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {apiClient.reconcileStaleLock &&
                /WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|ACCOUNT_ACTION_UNRESOLVED|STALE_WRITE_LOCK_DEAD_PID|STALE_WRITE_LOCK|WRITE_LOCK_STUCK|EXTERNAL_ACTION_UNKNOWN|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|STALE_ACCOUNT_LOCK/i.test(
                  activeStatus.interventionCode || ''
                ) && (
                  oneClickRecoveryConfirmBySlot[activeSlotKey] ? (
                    <div
                      data-testid={`${activePlatform}-one-click-recovery-confirm`}
                      className="flex items-center gap-1.5 rounded-md border border-status-warning-border bg-bg-canvas px-2 py-1 text-[11px] text-text-primary"
                    >
                      <span>不会重复打扰该候选人，仅安全归档记录并立即恢复自动寻聘</span>
                      <button
                        type="button"
                        data-testid={`${activePlatform}-confirm-one-click-recovery-btn`}
                        disabled={reconcilingLock || modeSwitching}
                        onClick={() => void handleOneClickSafeRecovery()}
                        className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded bg-action-primary-bg px-2 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                      >
                        <RefreshCw className={`h-3 w-3 ${reconcilingLock ? 'animate-spin' : ''}`} />
                        <span>{reconcilingLock ? '正在安全恢复…' : '确认恢复（不重发）'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={reconcilingLock}
                        onClick={() =>
                          setOneClickRecoveryConfirmBySlot((prev) => ({
                            ...prev,
                            [activeSlotKey]: false
                          }))
                        }
                        className="inline-flex h-[24px] shrink-0 items-center rounded border border-border-default px-2 text-[11px] text-text-secondary hover:bg-bg-hover"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      data-testid={`${activePlatform}-reconcile-stale-lock-btn`}
                      disabled={reconcilingLock || modeSwitching}
                      onClick={() =>
                        setOneClickRecoveryConfirmBySlot((prev) => ({
                          ...prev,
                          [activeSlotKey]: true
                        }))
                      }
                      className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${reconcilingLock ? 'animate-spin' : ''}`} />
                      <span>{reconcilingLock ? '正在安全恢复…' : '一键安全恢复（不重发）'}</span>
                    </button>
                  )
                )}
              <button
                type="button"
                data-testid={`${activePlatform}-intervention-resume-btn`}
                disabled={modeSwitching || (isRiskIntervention && !riskConfirmed)}
                onClick={() => void handleResumeAfterIntervention()}
                className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <Sparkles className="h-3 w-3" />
                <span>
                  {isRiskIntervention
                    ? '已独立核验并等待冷却，确认解除暂停'
                    : isAuthExpiryIntervention
                      ? modeSwitching
                        ? '正在核验登录态…'
                        : '已登录，重新核验'
                      : '处理完成，继续 AI'}
                </span>
              </button>
            </div>
          </div>
        )
      })()}

      {/* Post-Clear Risk Cooldown Notice Bar (15~30s silent cooldown after clearing a risk hold) */}
      {activeStatus?.state !== 'intervention_required' &&
        activeStatus?.postClearCooldownUntil &&
        Date.parse(activeStatus.postClearCooldownUntil) > nowMs && (
          <div
            data-testid={`${activePlatform}-post-clear-cooldown-banner`}
            className="flex shrink-0 items-center gap-2 border-b border-border-default bg-bg-subtle px-3 py-1.5 text-[11.5px] text-text-secondary"
          >
            <Info className="h-3.5 w-3.5 shrink-0 text-accent-ai" />
            <span>
              风险暂停已解除，当前正处于防撞墙静默冷静期（至 {activeStatus.postClearCooldownUntil}），期间不自动发送 whoami/探活请求，冷静期结束后即可恢复正常操作。
            </span>
          </div>
        )}

      {/* Non-Risk Workspace / Config / Protective Cooldown / Platform-Stop / Write-Lock Notice Bar */}
      {activeStatus?.state !== 'intervention_required' && activeStatus?.workspaceWarning && (() => {
        const warn = activeStatus.workspaceWarning
        const isProtectiveCooldown =
          Boolean(warn.isProtectiveCooldown) || PROTECTIVE_COOLDOWN_CODE_RE.test(warn.code)
        const isMultiDeviceCollision =
          !isProtectiveCooldown && MULTI_DEVICE_COLLISION_CODE_RE.test(warn.code)
        const isMultiDevice401Collision =
          !isProtectiveCooldown && /^MULTI_DEVICE_COLLISION_SUSPECTED$/i.test(warn.code)
        const isBossCoexistenceMismatch =
          activePlatform === 'boss' && /^BOSS_SLOT_COEXISTENCE_MISMATCH$/i.test(warn.code)
        const isStopPause =
          !isProtectiveCooldown &&
          !isMultiDeviceCollision &&
          (Boolean(warn.canClearStop) ||
            /PLATFORM_(?:PAUSED|STOPPED)|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD|\b100715\b/i.test(warn.code))
        const isRiskHoldStop = isStopPause && isRiskHoldBannerStatus(activeStatus)
        const riskConfirmed = Boolean(riskUnlockConfirmedBySlot[activeSlotKey])
        const upstreamChips = formatUpstreamDiagnosticChips(warn.upstreamDetails)
        const isWriteLockWarning =
          !isProtectiveCooldown &&
          !isMultiDeviceCollision &&
          (Boolean(warn.canReconcileStaleLock) ||
            /WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|ACCOUNT_ACTION_UNRESOLVED|STALE_WRITE_LOCK_DEAD_PID|STALE_WRITE_LOCK|WRITE_LOCK_STUCK|EXTERNAL_ACTION_UNKNOWN|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|STALE_ACCOUNT_LOCK/i.test(
              warn.code
            ))
        const warnUnresolvedList = warn.unresolvedSummary ?? []
        const lockCount = Math.max(1, warn.unresolvedCount ?? warnUnresolvedList.length ?? 1)
        const lockOpZh = formatWriteLockOperationChinese(warn.lockOperation)
        const showOneClickConfirm = Boolean(oneClickRecoveryConfirmBySlot[activeSlotKey])
        return (
          <div
            data-testid={
              isProtectiveCooldown
                ? `${activePlatform}-protective-cooldown-banner`
                : isMultiDeviceCollision
                  ? `${activePlatform}-multi-device-collision-banner`
                  : isBossCoexistenceMismatch
                    ? 'boss-coexistence-mismatch-banner'
                    : isStopPause
                      ? `${activePlatform}-stop-pause-banner`
                      : isWriteLockWarning
                        ? `${activePlatform}-stale-lock-banner`
                        : undefined
            }
            className={`flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-3 py-2 text-[11.5px] ${
              isStopPause || isWriteLockWarning || isMultiDeviceCollision || isBossCoexistenceMismatch
                ? 'border-status-warning-border bg-status-warning-bg/85 text-status-warning'
                : 'border-border-default bg-bg-subtle text-text-secondary'
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              {isStopPause || isWriteLockWarning || isMultiDeviceCollision || isBossCoexistenceMismatch ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-status-warning" />
              ) : (
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent-ai" />
              )}
              <div className="min-w-0 flex-1">
                <div className="font-semibold text-text-primary">
                  {isProtectiveCooldown
                    ? `${activeDescriptor.label}${
                        hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''
                      }防封安全限流 / 冷静保护（${warn.code}）`
                    : isMultiDeviceCollision
                      ? `${activeDescriptor.label}${
                          hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''
                        }多设备登录碰撞预警（${warn.code}）`
                      : isBossCoexistenceMismatch
                        ? `${activeDescriptor.label}${
                            hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''
                          }共存凭证需重新核验（旧凭证已原样保留，未自动覆盖）`
                        : isStopPause
                        ? `${activeDescriptor.label}${
                            hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''
                          }安全暂停保护（已暂停自动访问${
                            hasMultipleSlotsOnActivePlatform ? '，不影响同平台其他账号运行' : ''
                          }）`
                        : isWriteLockWarning
                          ? `${activeDescriptor.label}${
                              hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''
                            } 有 ${lockCount} 条因网络中断未确认的${lockOpZh}，为防止重复打扰候选人已暂停自动${lockOpZh}`
                          : `工作区配置提示（${warn.code}）`}
                </div>
                <div>{warn.message}</div>
                {!isStopPause && isWriteLockWarning && showOneClickConfirm && (
                  <div
                    data-testid={`${activePlatform}-one-click-recovery-confirm`}
                    className="mt-1.5 flex flex-wrap items-center gap-2 rounded-md border border-status-warning-border bg-bg-canvas px-2.5 py-1.5 text-[11.5px] text-text-primary"
                  >
                    <span>不会重复打扰该候选人，仅安全归档记录并立即恢复自动寻聘</span>
                    <button
                      type="button"
                      data-testid={`${activePlatform}-confirm-one-click-recovery-btn`}
                      disabled={reconcilingLock || modeSwitching}
                      onClick={() => void handleOneClickSafeRecovery()}
                      className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${reconcilingLock ? 'animate-spin' : ''}`} />
                      <span>{reconcilingLock ? '正在安全恢复…' : '确认恢复（不重发）'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={reconcilingLock}
                      onClick={() =>
                        setOneClickRecoveryConfirmBySlot((prev) => ({
                          ...prev,
                          [activeSlotKey]: false
                        }))
                      }
                      className="inline-flex h-[26px] shrink-0 items-center rounded-md border border-border-default px-2 text-[11px] text-text-secondary hover:bg-bg-hover"
                    >
                      取消
                    </button>
                  </div>
                )}
                {isWriteLockWarning && warnUnresolvedList.length > 0 && (
                  <div
                    data-testid={`${activePlatform}-unresolved-history-summary`}
                    className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]"
                  >
                    {warnUnresolvedList.slice(0, 8).map((item) => {
                      const day = item.startedAt ? item.startedAt.slice(0, 10) : '日期未知'
                      return (
                        <span
                          key={item.requestId}
                          className="rounded border border-status-warning-border/70 bg-bg-canvas/80 px-1.5 py-0.5 font-mono text-text-primary"
                        >
                          {item.requestId} · {item.operation || 'write'} · {day} · hasSubmission=
                          {String(item.hasSubmission)}
                        </span>
                      )
                    })}
                    {(warn.unresolvedCount ?? warnUnresolvedList.length) > 8 && (
                      <span className="text-text-muted">
                        +{(warn.unresolvedCount ?? warnUnresolvedList.length) - 8} 条更多
                      </span>
                    )}
                  </div>
                )}
                {upstreamChips.length > 0 && (
                  <div
                    data-testid={`${activePlatform}-upstream-risk-details`}
                    className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]"
                  >
                    {upstreamChips.map((chip) => (
                      <span
                        key={chip.label}
                        className="rounded border border-status-warning-border/70 bg-bg-canvas/70 px-1.5 py-0.5 font-mono text-text-primary"
                      >
                        {chip.label}: {chip.value}
                      </span>
                    ))}
                  </div>
                )}
                {warn.remediation && (
                  <div className="mt-0.5 text-[11px] text-text-muted">
                    {isProtectiveCooldown || isStopPause || isWriteLockWarning
                      ? warn.remediation
                      : `建议：${warn.remediation}`}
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
                {isRiskHoldStop && (
                  <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-text-primary">
                    <input
                      type="checkbox"
                      data-testid={`${activePlatform}-risk-unlock-confirm-checkbox`}
                      checked={riskConfirmed}
                      onChange={(e) =>
                        setRiskUnlockConfirmedBySlot((prev) => ({
                          ...prev,
                          [activeSlotKey]: e.target.checked
                        }))
                      }
                      className="h-3.5 w-3.5 rounded border-status-warning-border accent-action-primary-bg"
                    />
                    <span>
                      我已在独立浏览器或官方 App 核验账号状态、完成安全验证并等待冷却期（解除后进入 15~30s 静默冷静期，不立即发包）
                    </span>
                  </label>
                )}
              </div>
            </div>
            {isBossCoexistenceMismatch && apiClient.reverifyBossCoexistence && (
              <button
                type="button"
                data-testid="boss-reverify-coexistence-btn"
                disabled={reverifyingCoexistence || modeSwitching}
                onClick={() => void handleReverifyBossCoexistence()}
                className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${reverifyingCoexistence ? 'animate-spin' : ''}`} />
                <span>
                  {reverifyingCoexistence ? '正在核验共存状态…' : '重新核验本槽共存状态'}
                </span>
              </button>
            )}
            {isMultiDevice401Collision && apiClient.acknowledgeChannelCollision && (
              <button
                type="button"
                data-testid={`${activePlatform}-acknowledge-collision-btn`}
                disabled={acknowledgingCollision || modeSwitching}
                onClick={() => void handleAcknowledgeCollision()}
                className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${acknowledgingCollision ? 'animate-spin' : ''}`} />
                <span>
                  {acknowledgingCollision ? '正在消除预警…' : '已核实单机专用，消除预警'}
                </span>
              </button>
            )}
            {isStopPause && (
              <button
                type="button"
                data-testid={`${activePlatform}-clear-stop-btn`}
                disabled={clearingStop || modeSwitching || (isRiskHoldStop && !riskConfirmed)}
                onClick={() => void handleClearPlatformStop()}
                className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${clearingStop ? 'animate-spin' : ''}`} />
                <span>
                  {clearingStop
                    ? '正在归档并解除…'
                    : isRiskHoldStop
                      ? '已独立核验并等待冷却，确认解除暂停'
                      : '已确认账号正常，解除暂停'}
                </span>
              </button>
            )}
            {!isStopPause && isWriteLockWarning && apiClient.reconcileStaleLock && !showOneClickConfirm && (
              <button
                type="button"
                data-testid={`${activePlatform}-reconcile-stale-lock-btn`}
                disabled={reconcilingLock || modeSwitching}
                onClick={() =>
                  setOneClickRecoveryConfirmBySlot((prev) => ({
                    ...prev,
                    [activeSlotKey]: true
                  }))
                }
                className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${reconcilingLock ? 'animate-spin' : ''}`} />
                <span>{reconcilingLock ? '正在安全恢复…' : '一键安全恢复（不重发）'}</span>
              </button>
            )}
          </div>
        )
      })()}

      {/* Lock Reconcile Feedback & Two-Step Tier C Confirmation Notice */}
      {!actionError &&
        (lockReconcileHints[activeSlotKey] || lockReconcileResults[activeSlotKey]) &&
        (() => {
          const recResult = lockReconcileResults[activeSlotKey] ?? null
          const ev = recResult?.evidence ?? null
          const reqId = ev?.requestId ?? recResult?.lock?.requestId ?? undefined
          const opLabel = ev?.operation ?? recResult?.lock?.operation ?? '写入'
          const historyCount = ev?.historyCount ?? recResult?.historyCount ?? null
          const confirmed = ev?.confirmed ?? recResult?.confirmed ?? null
          const canConfirmNotSent = Boolean(
            recResult &&
              !recResult.cleared &&
              recResult.canConfirmSettle &&
              recResult.recommendedDisposition === 'confirmed-not-sent' &&
              ev?.pidAlive === false &&
              ev?.hasSubmission === false &&
              confirmed === false
          )
          const isConfirmedSent = Boolean(recResult && !recResult.cleared && confirmed === true)
          const canConfirmSent = Boolean(
            isConfirmedSent &&
              recResult?.canConfirmSettle &&
              recResult?.recommendedDisposition === 'confirmed-sent'
          )
          const recSummary =
            recResult?.unresolvedSummary ?? activeStatus?.workspaceWarning?.unresolvedSummary ?? []
          const recUnresolvedCount = recResult?.unresolvedCount ?? recSummary.length
          const canAbandonHistorical = Boolean(
            recResult &&
              !recResult.cleared &&
              recResult.needsConfirmation &&
              recResult.canAbandonHistorical &&
              recUnresolvedCount >= 1 &&
              recResult.lock?.pidAlive !== true
          )
          const abandonConfirmed = Boolean(abandonHistoricalConfirmedBySlot[activeSlotKey])
          const isAmbiguousFallback = Boolean(
            recResult &&
              !recResult.cleared &&
              recResult.refusedAutoClear &&
              !canConfirmNotSent &&
              !isConfirmedSent &&
              !canAbandonHistorical
          )
          return (
            <div
              data-testid={`${activePlatform}-reconcile-lock-hint`}
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-default bg-bg-subtle px-3 py-2 text-[11.5px] text-text-secondary"
            >
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-ai" />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="break-words text-text-primary">
                    {lockReconcileHints[activeSlotKey]}
                  </div>
                  {recSummary.length > 0 && (
                    <div
                      data-testid={`${activePlatform}-reconcile-unresolved-list`}
                      className="mt-1 space-y-0.5 rounded border border-border-default bg-bg-canvas/70 px-2 py-1 text-[10.5px]"
                    >
                      <div className="font-medium text-text-primary">
                        待处理未决记录清单（共 {recUnresolvedCount} 条）：
                      </div>
                      <div className="flex max-h-[84px] flex-wrap gap-1 overflow-y-auto">
                        {recSummary.slice(0, 12).map((item) => {
                          const day = item.startedAt ? item.startedAt.slice(0, 10) : '日期未知'
                          return (
                            <span
                              key={item.requestId}
                              className="rounded border border-border-default px-1.5 py-0.5 font-mono text-text-secondary"
                            >
                              {item.requestId} ({item.operation || 'write'} · {day} · hasSubmission=
                              {String(item.hasSubmission)})
                            </span>
                          )
                        })}
                        {recUnresolvedCount > 12 && (
                          <span className="text-text-muted">+{recUnresolvedCount - 12} 条更多</span>
                        )}
                      </div>
                    </div>
                  )}
                  {canConfirmNotSent && (
                    <div
                      data-testid={`${activePlatform}-reconcile-confirm-evidence`}
                      className="text-[11px] text-text-muted"
                    >
                      核验依据：原进程已退出（pidAlive=false），无外发提交记录（hasSubmission=false），只读对账证实未发出（历史记录{' '}
                      {historyCount ?? 0} 条，操作={opLabel}
                      {reqId ? `，请求=${reqId}` : ''}）。确认后将执行原生可审计结算并解锁写入通道。
                    </div>
                  )}
                  {isConfirmedSent && (
                    <div
                      data-testid={`${activePlatform}-reconcile-sent-warning`}
                      className="text-[11px] text-status-warning"
                    >
                      核验依据：平台只读对账已证实该消息实际发出（严禁按“未发出”清锁以防重复联系候选人）。请勿重发。
                    </div>
                  )}
                  {canAbandonHistorical && (
                    <div
                      data-testid={`${activePlatform}-reconcile-abandon-warning`}
                      className="mt-1 space-y-1 text-[11px] text-status-warning"
                    >
                      <div>
                        历史旧账结案说明：此操作仅离线将所选历史未决记录归档为「已放弃/永不重发（abandoned-no-retry）」并保留审计记录，不会向平台发包，也绝不会重试旧操作。
                      </div>
                      <label className="flex cursor-pointer items-center gap-1.5 font-medium text-text-primary">
                        <input
                          type="checkbox"
                          data-testid={`${activePlatform}-abandon-historical-confirm-checkbox`}
                          checked={abandonConfirmed}
                          onChange={(e) =>
                            setAbandonHistoricalConfirmedBySlot((prev) => ({
                              ...prev,
                              [activeSlotKey]: e.target.checked
                            }))
                          }
                          className="h-3.5 w-3.5 rounded border-status-warning-border accent-action-primary-bg"
                        />
                        <span>
                          我已核对以上 {recUnresolvedCount} 条记录均为历史旧账，确认归档结案且永不重发
                        </span>
                      </label>
                    </div>
                  )}
                  {isAmbiguousFallback && (
                    <div
                      data-testid={`${activePlatform}-reconcile-ambiguous-notice`}
                      className="text-[11px] text-text-muted"
                    >
                      安全保护：当前尚无法排除外发可能（或平台暂不支持自动结算），系统已保留写锁，请先在下方官网确认该候选人实际聊天记录后再处理。
                    </div>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {canConfirmNotSent && apiClient.reconcileStaleLock && (
                  <button
                    type="button"
                    data-testid={`${activePlatform}-confirm-settle-not-sent-btn`}
                    disabled={reconcilingLock || modeSwitching}
                    onClick={() =>
                      void handleReconcileStaleLock({
                        confirmDisposition: 'confirmed-not-sent',
                        requestId: reqId,
                        reason: 'HR 在 DSH 确认只读对账未发出（0 条记录、无提交、进程已退出），执行二步结算解锁'
                      })
                    }
                    className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    <span>
                      {reconcilingLock ? '正在结算并解锁…' : '已核实未发出，确认结算并解锁'}
                    </span>
                  </button>
                )}
                {canConfirmSent && apiClient.reconcileStaleLock && (
                  <button
                    type="button"
                    data-testid={`${activePlatform}-confirm-settle-sent-btn`}
                    disabled={reconcilingLock || modeSwitching}
                    onClick={() =>
                      void handleReconcileStaleLock({
                        confirmDisposition: 'confirmed-sent',
                        requestId: reqId,
                        reason: 'HR 在 DSH 确认该消息已实际发出，按 confirmed-sent 归档结案（不重发）'
                      })
                    }
                    className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md border border-status-warning-border bg-bg-canvas px-2.5 text-[11.5px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    <span>
                      {reconcilingLock ? '正在归档结案…' : '已核实已发出，归档结案（不重发）'}
                    </span>
                  </button>
                )}
                {canAbandonHistorical && apiClient.reconcileStaleLock && (
                  <button
                    type="button"
                    data-testid={`${activePlatform}-confirm-settle-abandoned-btn`}
                    disabled={reconcilingLock || modeSwitching || !abandonConfirmed}
                    onClick={() =>
                      void handleReconcileStaleLock({
                        confirmDisposition: 'abandoned_no_retry',
                        ...(recSummary.length > 0
                          ? { requestIds: recSummary.map((item) => item.requestId) }
                          : reqId
                            ? { requestId: reqId }
                            : {}),
                        ...(recUnresolvedCount > 1 ? { settleAllHistorical: true } : {}),
                        reason:
                          recUnresolvedCount > 1
                            ? `HR 在 DSH 确认以上 ${recUnresolvedCount} 条历史未决记录均为旧账，批量归档结案且永不重发`
                            : 'HR 在 DSH 确认该历史未决记录为旧账，归档结案且永不重发'
                      })
                    }
                    className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md border border-status-warning-border bg-status-warning-bg px-2.5 text-[11.5px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
                  >
                    <Check className="h-3 w-3" />
                    <span>
                      {reconcilingLock
                        ? '正在归档历史旧账…'
                        : recUnresolvedCount > 1
                          ? `历史旧账归档结案（共 ${recUnresolvedCount} 条，永不重发）`
                          : '历史旧账归档结案（永不重发）'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setLockReconcileHints((prev) => ({ ...prev, [activeSlotKey]: null }))
                    setLockReconcileResults((prev) => ({ ...prev, [activeSlotKey]: null }))
                  }}
                  className="shrink-0 text-[11px] underline"
                >
                  关闭
                </button>
              </div>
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
            onClick={() => setAutoSyncHints((prev) => ({ ...prev, [activeSlotKey]: null }))}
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
                    AI 会话正在执行任务并托管{activeDescriptor.label}
                    {hasMultipleSlotsOnActivePlatform ? ` · ${activeSlotDisplayName}` : ''}
                  </span>
                </div>
                <p className="text-[12px] leading-relaxed text-text-secondary">
                  为彻底杜绝同 Cookie 双端并发风控，当前槽位内置浏览器已物理卸载并断开连接；会话结束后点击「立即人工接管」或恢复人工态即可按需重新加载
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
                  AI 会话运行中，禁止人工接管 · 会话结束后将自动解除锁定恢复人工模式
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

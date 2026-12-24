import { useCallback, useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react'
import { Briefcase, ClipboardCheck, Globe, PanelRight } from 'lucide-react'
import { normalizeDisabledPlatforms } from '../shared/channels.js'
import type { PlatformId } from '../shared/types.js'
import { BeisenBrowserTab } from './components/BeisenBrowserTab.js'
import { ChannelBrowserTab } from './components/ChannelBrowserTab.js'
import { CommissionPlatformTab } from './components/CommissionPlatformTab.js'
import { RecruitingReviewTab } from './components/RecruitingReviewTab.js'
import { ZhiyuPlatformTab } from './components/ZhiyuPlatformTab.js'
import { installBotsPanelCalibrationBridge } from './lib/bots-panel-bridge.js'
import { setConfiguredZhiyuOrigin } from './lib/browser-tab-url-memory.js'
import {
  installColdStartAutoOpenBots,
  type DshLayoutPanelInfoLike
} from './lib/cold-start-bots-panel.js'
import {
  createFetchRecruitingApiClient,
  type DesktopBrowserBridge,
  type RecruitingApiClient
} from './types.js'

export const RECRUITING_ZHIYU_PANEL_ID = 'recruiting-zhiyu'
export const RECRUITING_CHANNELS_PANEL_ID = 'recruiting-channels'
export const RECRUITING_CHANNEL_LIEPIN_PANEL_ID = 'recruiting-channel-liepin'
export const RECRUITING_CHANNEL_BOSS_PANEL_ID = 'recruiting-channel-boss'
export const RECRUITING_CHANNEL_ZHILIAN_PANEL_ID = 'recruiting-channel-zhilian'
export const RECRUITING_CHANNEL_51JOB_PANEL_ID = 'recruiting-channel-51job'
export const RECRUITING_CHANNEL_BEISEN_PANEL_ID = 'recruiting-channel-beisen'
export const RECRUITING_COMMISSION_PANEL_ID = 'recruiting-commission'
export const RECRUITING_REVIEW_PANEL_ID = 'recruiting-review'

export const RECRUITING_ZHIYU_TAB_ID = '@ciqtek/dsh-plugin-recruiting:zhiyu'
export const RECRUITING_ZHIYU_TAB_KIND = RECRUITING_ZHIYU_PANEL_ID

export const RECRUITING_CHANNELS_TAB_ID = '@ciqtek/dsh-plugin-recruiting:channels'
export const RECRUITING_CHANNELS_TAB_KIND = RECRUITING_CHANNELS_PANEL_ID

export const RECRUITING_REVIEW_TAB_ID = '@ciqtek/dsh-plugin-recruiting:review'
export const RECRUITING_REVIEW_TAB_KIND = RECRUITING_REVIEW_PANEL_ID

export interface DshSidebarRightGuideEntry {
  readonly commandId?: string
  readonly id: string
  readonly order: number
  readonly title: () => string
  readonly description?: () => string
  readonly icon?: ComponentType<{ size?: number; className?: string }>
}

export interface DshSidebarRightTabDefinition {
  readonly id: string
  readonly kind: string
  readonly multiple?: boolean
  readonly keepMounted?: boolean
  readonly priority?: 'extension' | 'builtin' | 'fallback'
  readonly title: (address: string) => string
  readonly guide?: readonly DshSidebarRightGuideEntry[]
}

export interface DshSidebarRightTabInfo {
  readonly tab: {
    readonly id: string
    readonly navigation?: {
      readonly address?: string
      readonly params?: Record<string, unknown>
      readonly revision?: number
    }
    readonly actions?: {
      openTab: (
        kind: string,
        options?: { revealIfOpened?: boolean; params?: Record<string, unknown> }
      ) => void
    }
  }
}

export interface DshSidebarTabBodyProps {
  readonly useTabInfo?: () => DshSidebarRightTabInfo
}

export interface DshSlotDescriptor {
  readonly name: string
  readonly key?: string
  readonly id?: string
  readonly order?: number
  readonly label?: string
}

export interface DshSidebarRightServiceLike {
  readonly mounted?: { getSnapshot: () => string | undefined }
  openTab: (
    kind: string,
    options?: { revealIfOpened?: boolean; params?: Record<string, unknown> }
  ) => void
  commandTarget?: (element: unknown) => unknown
  openTabFromTarget?: (kind: string, target: unknown) => void
}

export interface DshLayoutServiceLike {
  selectPanel: (panelId: string | null) => void
  readonly panelInfo?: DshLayoutPanelInfoLike
}

export interface DshClientContext {
  readonly slots: {
    inject: (slotName: string, factory: () => () => void) => () => void
    register: (
      descriptor: DshSlotDescriptor,
      component: ComponentType<DshSidebarTabBodyProps>
    ) => () => void
  }
  readonly layout?: DshLayoutServiceLike
  readonly sidebarRight?: DshSidebarRightServiceLike
  readonly sidebarRightTabs?: {
    register: (definition: DshSidebarRightTabDefinition) => () => void
  }
  readonly shortcuts?: {
    register: (command: {
      readonly id: string
      readonly label: () => string
      readonly aliases?: readonly string[]
      readonly regions?: readonly string[]
      readonly modals?: readonly string[]
      readonly resolve: (ctx: { target: unknown }) =>
        | { status: 'blocked'; reason: string }
        | { status: 'handled'; run: () => void }
    }) => () => void
  }
  effect: (callback: () => (() => void) | void, label?: string) => () => void
  inject: (
    deps: readonly string[],
    callback: (scopedCtx: DshClientContext) => void
  ) => unknown
}

interface SharedNavigationState {
  layout: DshLayoutServiceLike | null
  sidebarRight: DshSidebarRightServiceLike | null
  pendingZhiyuBatchId: string | null
  zhiyuOrigin?: string
}

/**
 * Safely resolves the DSH Desktop v1 browser bridge (`window.dshDesktop.browser`),
 * strictly read-only (`acquire`, `release`, `readSessionSnapshot`, `onOpenRequested`).
 */
export function getDshDesktopBrowserBridge(): DesktopBrowserBridge | null {
  const carrier = (
    globalThis as typeof globalThis & {
      dshDesktop?: {
        readonly protocolVersion?: number
        readonly browser?: DesktopBrowserBridge
      }
    }
  ).dshDesktop
  return carrier?.protocolVersion === 1 && carrier.browser ? carrier.browser : null
}

const SIDEBAR_ICON_WRAPPER_STYLE = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: '100%',
  height: '100%',
  lineHeight: 1
} as const

/** 16x16 linear icon matching DSH left-sidebar row icons (`stroke="currentColor"`). */
function SidebarZhiyuIcon(): ReactNode {
  return (
    <span
      data-e2e="recruiting-zhiyu-row"
      style={SIDEBAR_ICON_WRAPPER_STYLE}
      title="知遇平台 — 直连知遇筛选平台与设备码授权"
    >
      <svg
        width={16}
        height={16}
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.65}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="3" y="7" width="18" height="13" rx="2.5" />
        <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        <path d="M3 12.5h18" />
      </svg>
    </span>
  )
}

/** 16x16 linear-outline micro-badge icon for each direct-access recruiting platform in the left rail. */
function SidebarPlatformBadgeIcon({
  e2e,
  title,
  badge,
  fontSize
}: {
  readonly e2e: string
  readonly title: string
  readonly badge: string
  readonly fontSize: number
}): ReactNode {
  return (
    <span data-e2e={e2e} style={SIDEBAR_ICON_WRAPPER_STYLE} title={title}>
      <svg width={16} height={16} viewBox="0 0 24 24" aria-hidden="true" fill="none">
        <rect
          x="3"
          y="3"
          width="18"
          height="18"
          rx="4.5"
          stroke="currentColor"
          strokeWidth={1.65}
        />
        <text
          x="12"
          y="12.6"
          textAnchor="middle"
          dominantBaseline="central"
          fill="currentColor"
          fontSize={fontSize}
          fontWeight={650}
          fontFamily="system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
        >
          {badge}
        </text>
      </svg>
    </span>
  )
}

function SidebarLiepinIcon(): ReactNode {
  return (
    <SidebarPlatformBadgeIcon
      e2e="recruiting-channel-liepin-row"
      title="猎聘 — 猎聘常驻浏览器与单向登录态同步"
      badge="猎"
      fontSize={10.5}
    />
  )
}

function SidebarBossIcon(): ReactNode {
  return (
    <SidebarPlatformBadgeIcon
      e2e="recruiting-channel-boss-row"
      title="BOSS直聘 — BOSS直聘常驻浏览器与单向登录态同步"
      badge="B"
      fontSize={11.5}
    />
  )
}

function SidebarZhilianIcon(): ReactNode {
  return (
    <SidebarPlatformBadgeIcon
      e2e="recruiting-channel-zhilian-row"
      title="智联招聘 — 智联招聘常驻浏览器与单向登录态同步"
      badge="智"
      fontSize={10.5}
    />
  )
}

function Sidebar51jobIcon(): ReactNode {
  return (
    <SidebarPlatformBadgeIcon
      e2e="recruiting-channel-51job-row"
      title="前程无忧 — 前程无忧常驻浏览器与单向登录态同步"
      badge="51"
      fontSize={9.8}
    />
  )
}

function SidebarBeisenIcon(): ReactNode {
  return (
    <SidebarPlatformBadgeIcon
      e2e="recruiting-channel-beisen-row"
      title="北森 — 北森个人登录常驻浏览器与单向登录态同步"
      badge="森"
      fontSize={10.5}
    />
  )
}

function SidebarCommissionIcon(): ReactNode {
  return (
    <span
      data-e2e="recruiting-commission-row"
      style={{ ...SIDEBAR_ICON_WRAPPER_STYLE, color: '#10b981' }}
      title="提成中台 — 销售提成审核台独立隔离浏览器（persist:dsh-commission）"
    >
      <svg width={16} height={16} viewBox="0 0 24 24" aria-hidden="true" fill="none">
        <rect
          x="3"
          y="3"
          width="18"
          height="18"
          rx="4.5"
          stroke="currentColor"
          strokeWidth={1.65}
        />
        <text
          x="12"
          y="12.6"
          textAnchor="middle"
          dominantBaseline="central"
          fill="currentColor"
          fontSize={10.5}
          fontWeight={650}
          fontFamily="system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
        >
          提
        </text>
      </svg>
    </span>
  )
}

/** 16x16 linear icon for AI recruiting review workbench (`stroke="currentColor"`). */
function SidebarReviewIcon(): ReactNode {
  return (
    <span
      data-e2e="recruiting-review-row"
      style={SIDEBAR_ICON_WRAPPER_STYLE}
      title="招聘审阅台 — 策略 2 原件门禁与知遇推送"
    >
      <svg
        width={16}
        height={16}
        viewBox="0 0 24 24"
        aria-hidden="true"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.65}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="5" y="4" width="14" height="17" rx="2.5" />
        <path d="M9 4.5h6" />
        <path d="m9 12.5 2 2 4-4.5" />
      </svg>
    </span>
  )
}

function ZhiyuGuideIcon({ className }: { size?: number; className?: string }): ReactNode {
  return <Briefcase className={className ?? 'h-4 w-4'} />
}

function ReviewGuideIcon({ className }: { size?: number; className?: string }): ReactNode {
  return <ClipboardCheck className={className ?? 'h-4 w-4'} />
}

function focusHostChatComposer(): void {
  if (typeof document === 'undefined') return
  const composer = document.querySelector<HTMLElement>(
    'textarea, [contenteditable="true"][role="textbox"], [data-testid*="composer"]'
  )
  composer?.focus()
}

/**
 * Quiet action button shown in main-panel headers so HR can dock the view into
 * the right sidebar beside the AI chat. Releases the main panel first via
 * `layout.selectPanel(null)` to avoid dual-webview lease conflicts.
 */
function DockRightButton({
  kind,
  navState
}: {
  readonly kind: string
  readonly navState: SharedNavigationState
}): ReactNode {
  const [notice, setNotice] = useState<string | null>(null)

  const handleDockRight = useCallback(() => {
    const right = navState.sidebarRight
    if (!right) {
      setNotice('右侧分栏暂未就绪')
      return
    }
    setNotice(null)
    // Switch central column back to the AI conversation FIRST so this main panel
    // unmounts and releases its `<webview>` lease before opening the right-sidebar tab.
    if (navState.layout) {
      try {
        navState.layout.selectPanel(null)
      } catch {
        // Ignore if layout panel is already cleared
      }
    }
    const openDocked = () => {
      try {
        right.openTab(kind, { revealIfOpened: true })
      } catch {
        // Session may not be selected yet; user is now on the conversation screen and can pick a session
        setNotice('请先选中会话后点击右侧分栏')
      }
    }
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(openDocked, 40)
    } else {
      openDocked()
    }
  }, [kind, navState])

  return (
    <button
      type="button"
      data-e2e={`dock-right-${kind}`}
      onClick={handleDockRight}
      title={notice ?? '切回 AI 对话并在右侧边栏并排打开（自动释放主区视图租约）'}
      className="inline-flex h-[24px] shrink-0 items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium whitespace-nowrap text-text-secondary hover:bg-bg-hover hover:text-text-primary"
    >
      <PanelRight className="h-3 w-3" />
      <span>{notice ?? '右侧并排打开'}</span>
    </button>
  )
}

function createZhiyuTabBody(
  apiClient: RecruitingApiClient,
  navState: SharedNavigationState,
  surface: 'main' | 'sidebarRight'
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingZhiyuTabBody(props: DshSidebarTabBodyProps): ReactNode {
    const info = props.useTabInfo?.()
    const rawBatchId = info?.tab?.navigation?.params?.batchId
    const targetBatchId =
      typeof rawBatchId === 'string' && rawBatchId.trim()
        ? rawBatchId
        : surface === 'main'
          ? navState.pendingZhiyuBatchId
          : null
    const browserBridge = useMemo(() => getDshDesktopBrowserBridge(), [])

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_ZHIYU_PANEL_ID}-${surface}`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <ZhiyuPlatformTab
          apiClient={apiClient}
          browserBridge={browserBridge}
          origin={navState.zhiyuOrigin}
          targetBatchId={targetBatchId}
          headerAction={
            surface === 'main' ? (
              <DockRightButton kind={RECRUITING_ZHIYU_TAB_KIND} navState={navState} />
            ) : undefined
          }
        />
      </div>
    )
  }
}

function createMainSingleChannelTabBody(
  apiClient: RecruitingApiClient,
  platform: PlatformId,
  panelId: string
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingSingleChannelMainBody(): ReactNode {
    const browserBridge = useMemo(() => getDshDesktopBrowserBridge(), [])

    return (
      <div
        data-e2e={`recruiting-panel-${panelId}-main`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <ChannelBrowserTab
          apiClient={apiClient}
          browserBridge={browserBridge}
          singlePlatform={platform}
        />
      </div>
    )
  }
}

function createMainChannelsTabBody(
  apiClient: RecruitingApiClient
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingChannelsMainBody(): ReactNode {
    const browserBridge = useMemo(() => getDshDesktopBrowserBridge(), [])

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_CHANNELS_PANEL_ID}-main`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <ChannelBrowserTab apiClient={apiClient} browserBridge={browserBridge} />
      </div>
    )
  }
}

function createMainBeisenTabBody(
  apiClient: RecruitingApiClient
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingBeisenMainBody(): ReactNode {
    const browserBridge = useMemo(() => getDshDesktopBrowserBridge(), [])

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_CHANNEL_BEISEN_PANEL_ID}-main`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <BeisenBrowserTab apiClient={apiClient} browserBridge={browserBridge} />
      </div>
    )
  }
}

function createMainCommissionTabBody(
  apiClient: RecruitingApiClient
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingCommissionMainBody(): ReactNode {
    const browserBridge = useMemo(() => getDshDesktopBrowserBridge(), [])

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_COMMISSION_PANEL_ID}-main`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <CommissionPlatformTab apiClient={apiClient} browserBridge={browserBridge} />
      </div>
    )
  }
}

const LEGACY_REDIRECT_PLATFORM_LINKS: ReadonlyArray<{
  readonly panelId: string
  readonly platform: PlatformId
  readonly label: string
}> = [
  { panelId: RECRUITING_CHANNEL_LIEPIN_PANEL_ID, platform: 'liepin', label: '猎聘' },
  { panelId: RECRUITING_CHANNEL_BOSS_PANEL_ID, platform: 'boss', label: 'BOSS直聘' },
  { panelId: RECRUITING_CHANNEL_ZHILIAN_PANEL_ID, platform: 'zhilian', label: '智联招聘' },
  { panelId: RECRUITING_CHANNEL_51JOB_PANEL_ID, platform: '51job', label: '前程无忧' }
]

/**
 * Pure static fallback body for legacy saved DockKit layouts that still contain a
 * `recruiting-channels` right-sidebar tab. NEVER renders `ChannelBrowserTab` or any `<webview>`
 * so multi-session concurrent browser mounting is structurally impossible.
 */
function createLegacyRightChannelsRedirectBody(
  navState: SharedNavigationState,
  apiClient: RecruitingApiClient
): ComponentType<DshSidebarTabBodyProps> {
  return function LegacyRecruitingChannelsSidebarNotice(): ReactNode {
    const [disabledPlatforms, setDisabledPlatforms] = useState<readonly PlatformId[]>([])

    useEffect(() => {
      let active = true
      void apiClient
        .getPreferences?.()
        .then((prefs) => {
          if (!active) return
          setDisabledPlatforms(normalizeDisabledPlatforms(prefs?.disabledPlatforms))
        })
        .catch(() => undefined)
      return () => {
        active = false
      }
    }, [])

    const visibleLinks = useMemo(() => {
      const disabledSet = new Set(disabledPlatforms)
      return LEGACY_REDIRECT_PLATFORM_LINKS.filter((item) => !disabledSet.has(item.platform))
    }, [disabledPlatforms])

    const handleSelectLeftPanel = (panelId: string) => {
      try {
        navState.layout?.selectPanel(panelId)
      } catch {
        // Ignore if layout service is unavailable
      }
    }

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_CHANNELS_PANEL_ID}-sidebarRight-legacy`}
        className="dsh-recruiting-root flex h-full w-full flex-col items-center justify-center bg-bg-canvas p-6 text-center"
      >
        <div className="w-full max-w-sm space-y-3 rounded-lg border border-border-default bg-bg-subtle p-5">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-accent-ai-soft text-accent-ai">
            <Globe className="h-5 w-5" />
          </div>
          <div className="text-[13.5px] font-semibold text-text-primary">
            招聘渠道已统一收口至左侧全局导航栏（防多会话并发风控）
          </div>
          <p className="text-[12px] leading-relaxed text-text-secondary">
            已开放的招聘平台已拆分为左侧全局导航栏独立直达入口，点击下方按钮或左侧导航栏对应平台即可一步直达；会话右侧分栏请继续使用「招聘审阅台」与「知遇平台」。
          </p>
          <div className="grid grid-cols-2 gap-2 pt-1">
            {visibleLinks.map((item) => (
              <button
                key={item.panelId}
                type="button"
                data-e2e={`goto-left-${item.panelId}`}
                onClick={() => handleSelectLeftPanel(item.panelId)}
                className="inline-flex h-[32px] items-center justify-center gap-1.5 rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover"
              >
                <Globe className="h-3.5 w-3.5" />
                <span>前往{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    )
  }
}

function createReviewTabBody(
  apiClient: RecruitingApiClient,
  navState: SharedNavigationState,
  surface: 'main' | 'sidebarRight'
): ComponentType<DshSidebarTabBodyProps> {
  return function RecruitingReviewTabBody(props: DshSidebarTabBodyProps): ReactNode {
    const info = props.useTabInfo?.()

    const handleOpenZhiyuBatch = (batchId: string) => {
      navState.pendingZhiyuBatchId = batchId
      if (surface === 'sidebarRight' && info?.tab?.actions?.openTab) {
        info.tab.actions.openTab(RECRUITING_ZHIYU_TAB_KIND, {
          revealIfOpened: true,
          params: { batchId }
        })
      } else if (surface === 'main' && navState.layout) {
        navState.layout.selectPanel(RECRUITING_ZHIYU_PANEL_ID)
      } else {
        navState.sidebarRight?.openTab(RECRUITING_ZHIYU_TAB_KIND, {
          revealIfOpened: true,
          params: { batchId }
        })
      }
    }

    const handleFocusAiChat = () => {
      if (surface === 'main' && navState.layout) {
        try {
          navState.layout.selectPanel(null)
        } catch {
          // Ignore if already on conversation
        }
      }
      focusHostChatComposer()
    }

    const handleFocusChannelSlot = (platform: PlatformId) => {
      const panelIdByPlatform: Record<PlatformId, string> = {
        liepin: RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
        boss: RECRUITING_CHANNEL_BOSS_PANEL_ID,
        zhilian: RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
        '51job': RECRUITING_CHANNEL_51JOB_PANEL_ID
      }
      const targetPanelId = panelIdByPlatform[platform]
      if (targetPanelId && navState.layout) {
        try {
          navState.layout.selectPanel(targetPanelId)
          return
        } catch {
          // Fallback to legacy channels tab below
        }
      }
      navState.sidebarRight?.openTab(RECRUITING_CHANNELS_TAB_ID, { revealIfOpened: true })
    }

    return (
      <div
        data-e2e={`recruiting-panel-${RECRUITING_REVIEW_PANEL_ID}-${surface}`}
        className="dsh-recruiting-root h-full w-full overflow-hidden"
      >
        <RecruitingReviewTab
          apiClient={apiClient}
          onOpenZhiyuBatch={handleOpenZhiyuBatch}
          onFocusAiChat={handleFocusAiChat}
          onFocusChannelSlot={handleFocusChannelSlot}
          headerAction={
            surface === 'main' ? (
              <DockRightButton kind={RECRUITING_REVIEW_TAB_KIND} navState={navState} />
            ) : undefined
          }
        />
      </div>
    )
  }
}

/** Standard Cordis Client named plugin export: plugin name. */
export const name = 'recruiting-client'

/**
 * Only `slots` is required at root activation so the 3 left-sidebar navigation entries
 * (`sidebar.panellist` + `main`) appear immediately on startup regardless of whether a
 * conversation session or right sidebar is mounted yet.
 */
export const inject = ['slots'] as const

/**
 * Standard Cordis Client plugin entrypoint (`apply(ctx)`).
 *
 * 1. Immediately registers 3 top-level left-sidebar entries (`sidebar.panellist` + `main`):
 *    - `recruiting-zhiyu` (order 80, 「知遇平台」)
 *    - `recruiting-channels` (order 81, 「招聘渠道」)
 *    - `recruiting-review` (order 82, 「招聘审阅台」)
 * 2. Optionally injects `layout` for switching back to conversation / opening panels.
 * 3. Optionally injects `sidebarRight` + `sidebarRightTabs` (and `shortcuts`) to retain all
 *    3 `keepMounted: true` DockKit right-sidebar tabs for side-by-side use with AI chat.
 */
export function apply(ctx: DshClientContext): void {
  const apiClient = createFetchRecruitingApiClient('')
  // Never read undeclared optional services directly off root `ctx` (Cordis Proxy throws `cannot get property without inject`).
  const navState: SharedNavigationState = {
    layout: null,
    sidebarRight: null,
    pendingZhiyuBatchId: null
  }

  const mainZhiyuBody = createZhiyuTabBody(apiClient, navState, 'main')
  const mainLiepinBody = createMainSingleChannelTabBody(
    apiClient,
    'liepin',
    RECRUITING_CHANNEL_LIEPIN_PANEL_ID
  )
  const mainBossBody = createMainSingleChannelTabBody(
    apiClient,
    'boss',
    RECRUITING_CHANNEL_BOSS_PANEL_ID
  )
  const mainZhilianBody = createMainSingleChannelTabBody(
    apiClient,
    'zhilian',
    RECRUITING_CHANNEL_ZHILIAN_PANEL_ID
  )
  const main51jobBody = createMainSingleChannelTabBody(
    apiClient,
    '51job',
    RECRUITING_CHANNEL_51JOB_PANEL_ID
  )
  const mainBeisenBody = createMainBeisenTabBody(apiClient)
  const mainCommissionBody = createMainCommissionTabBody(apiClient)
  const mainLegacyChannelsBody = createMainChannelsTabBody(apiClient)
  const mainReviewBody = createReviewTabBody(apiClient, navState, 'main')

  // 1. Register left-sidebar entries + main panels (never blocked by session/sidebarRight)
  const leftEntries: ReadonlyArray<{
    readonly id: string
    readonly platform?: PlatformId
    readonly order: number
    readonly label: string
    readonly icon: ComponentType<DshSidebarTabBodyProps>
    readonly body: ComponentType<DshSidebarTabBodyProps>
  }> = [
    {
      id: RECRUITING_ZHIYU_PANEL_ID,
      order: 80,
      label: '知遇平台',
      icon: SidebarZhiyuIcon,
      body: mainZhiyuBody
    },
    {
      id: RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
      platform: 'liepin',
      order: 81,
      label: '猎聘',
      icon: SidebarLiepinIcon,
      body: mainLiepinBody
    },
    {
      id: RECRUITING_CHANNEL_BOSS_PANEL_ID,
      platform: 'boss',
      order: 82,
      label: 'BOSS直聘',
      icon: SidebarBossIcon,
      body: mainBossBody
    },
    {
      id: RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
      platform: 'zhilian',
      order: 83,
      label: '智联招聘',
      icon: SidebarZhilianIcon,
      body: mainZhilianBody
    },
    {
      id: RECRUITING_CHANNEL_51JOB_PANEL_ID,
      platform: '51job',
      order: 84,
      label: '前程无忧',
      icon: Sidebar51jobIcon,
      body: main51jobBody
    },
    {
      id: RECRUITING_CHANNEL_BEISEN_PANEL_ID,
      order: 85,
      label: '北森',
      icon: SidebarBeisenIcon,
      body: mainBeisenBody
    },
    {
      id: RECRUITING_REVIEW_PANEL_ID,
      order: 86,
      label: '招聘审阅台',
      icon: SidebarReviewIcon,
      body: mainReviewBody
    },
    {
      id: RECRUITING_COMMISSION_PANEL_ID,
      order: 87,
      label: '提成中台',
      icon: SidebarCommissionIcon,
      body: mainCommissionBody
    }
  ]

  for (const entry of leftEntries) {
    ctx.effect(
      () =>
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: entry.id }, entry.body)
        ),
      `recruiting.main.${entry.id}`
    )
  }

  // Register all 6 standalone outer left-sidebar entries by default (SSR/tests/fallback), and
  // automatically collapse ALL 6 when `@kadaliao/dsh-bots` is active so HR works inside ONE
  // unified Bot workspace (`校准台` + `知遇` + 4 platforms all live inside BotsPanel);
  // auto-restores all 6 immediately if `@kadaliao/dsh-bots` is absent or changes DOM structure.
  ctx.effect(() => {
    let sidebarDisposers: Array<() => void> = []
    let standaloneVisible = false
    let disabledPlatformSet = new Set<PlatformId>()
    let enableCommission = true
    let enableBeisen = true
    let disposed = false

    const clearStandaloneSidebars = () => {
      if (sidebarDisposers.length === 0) return
      const prev = sidebarDisposers
      sidebarDisposers = []
      for (const dispose of prev) dispose()
    }

    const rebuildStandaloneSidebars = () => {
      clearStandaloneSidebars()
      if (!standaloneVisible || disposed) return
      sidebarDisposers = leftEntries
        .filter((entry) => {
          if (entry.platform && disabledPlatformSet.has(entry.platform)) return false
          if (entry.id === RECRUITING_COMMISSION_PANEL_ID && !enableCommission) return false
          if (entry.id === RECRUITING_CHANNEL_BEISEN_PANEL_ID && !enableBeisen) return false
          return true
        })
        .map((entry) =>
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: entry.id,
                order: entry.order,
                label: entry.label
              },
              entry.icon
            )
          )
        )
    }

    const ensureStandaloneSidebars = (show: boolean) => {
      if (standaloneVisible === show && (show ? sidebarDisposers.length > 0 : sidebarDisposers.length === 0)) {
        return
      }
      standaloneVisible = show
      rebuildStandaloneSidebars()
    }

    // Always start visible until embedded bridge confirms `@kadaliao/dsh-bots` is live & compatible
    ensureStandaloneSidebars(true)

    void apiClient
      .getPreferences?.()
      .then((prefs) => {
        if (disposed) return
        if (typeof prefs?.zhiyuOrigin === 'string' && prefs.zhiyuOrigin.trim()) {
          navState.zhiyuOrigin = prefs.zhiyuOrigin.trim().replace(/\/+$/, '')
          setConfiguredZhiyuOrigin(navState.zhiyuOrigin)
        }
        const nextDisabled = new Set<PlatformId>(
          normalizeDisabledPlatforms(prefs?.disabledPlatforms)
        )
        const nextEnableCommission = prefs?.enableCommission !== false
        const nextEnableBeisen = prefs?.enableBeisen !== false
        const changed =
          nextDisabled.size !== disabledPlatformSet.size ||
          [...nextDisabled].some((p) => !disabledPlatformSet.has(p)) ||
          nextEnableCommission !== enableCommission ||
          nextEnableBeisen !== enableBeisen
        if (changed) {
          disabledPlatformSet = nextDisabled
          enableCommission = nextEnableCommission
          enableBeisen = nextEnableBeisen
          if (standaloneVisible) {
            rebuildStandaloneSidebars()
          }
        }
      })
      .catch(() => undefined)

    const disposeBridge = installBotsPanelCalibrationBridge({
      apiClient,
      getBrowserBridge: getDshDesktopBrowserBridge,
      onOpenZhiyuBatch: (batchId) => {
        navState.pendingZhiyuBatchId = batchId
      },
      onEmbeddedAvailabilityChange: (embeddedReady) => {
        ensureStandaloneSidebars(!embeddedReady)
      }
    })

    return () => {
      disposed = true
      disposeBridge()
      ensureStandaloneSidebars(false)
    }
  }, 'recruiting.sidebar.unified-bridge')

  // Keep legacy `recruiting-channels` registered on `main` slot ONLY (not in `sidebar.panellist`)
  // for backward compatibility if any saved reference calls `layout.selectPanel('recruiting-channels')`.
  ctx.effect(
    () =>
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: RECRUITING_CHANNELS_PANEL_ID }, mainLegacyChannelsBody)
      ),
    `recruiting.main.${RECRUITING_CHANNELS_PANEL_ID}`
  )

  // 2. Optional `layout` injection so main panels can switch back to conversation or cross-navigate
  //    + one-shot cold-start auto-open of `@kadaliao/dsh-bots` (`PANEL_ID = "bots"`, 0-byte `patches/` diff)
  ctx.inject(['layout'], (layoutCtx) => {
    if (!layoutCtx.layout) return
    navState.layout = layoutCtx.layout
    layoutCtx.effect(() => {
      const disposeAutoOpen = installColdStartAutoOpenBots({
        layout: layoutCtx.layout,
        getPreferences: apiClient.getPreferences
      })
      return () => {
        disposeAutoOpen()
        if (navState.layout === layoutCtx.layout) {
          navState.layout = null
        }
      }
    }, 'recruiting.layout.ref')
  })

  // 3. Optional `sidebarRight` + `sidebarRightTabs` injection for side-by-side keepMounted DockKit tabs
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], (rightCtx) => {
    const sidebarRight = rightCtx.sidebarRight
    const sidebarRightTabs = rightCtx.sidebarRightTabs
    if (!sidebarRight || !sidebarRightTabs) return

    navState.sidebarRight = sidebarRight
    rightCtx.effect(
      () => () => {
        if (navState.sidebarRight === sidebarRight) {
          navState.sidebarRight = null
        }
      },
      'recruiting.sidebarRight.ref'
    )

    const rightZhiyuBody = createZhiyuTabBody(apiClient, navState, 'sidebarRight')
    const legacyRightChannelsBody = createLegacyRightChannelsRedirectBody(navState, apiClient)
    const rightReviewBody = createReviewTabBody(apiClient, navState, 'sidebarRight')

    rightCtx.effect(
      () =>
        sidebarRightTabs.register({
          id: RECRUITING_ZHIYU_TAB_ID,
          kind: RECRUITING_ZHIYU_TAB_KIND,
          multiple: false,
          keepMounted: true,
          priority: 'extension',
          title: () => '知遇平台',
          guide: [
            {
              commandId: 'recruiting.open-zhiyu',
              id: 'open-recruiting-zhiyu',
              order: 40,
              title: () => '知遇平台',
              description: () => '直连知遇筛选平台与设备码一键授权',
              icon: ZhiyuGuideIcon
            }
          ]
        }),
      'recruiting.tab.zhiyu'
    )

    // Legacy layout compatibility ONLY: omit `guide` so「招聘渠道」is NEVER offered in right-sidebar
    // add-panel/guide menus; any persisted legacy tab renders a pure static redirect with 0 `<webview>`.
    rightCtx.effect(
      () =>
        sidebarRightTabs.register({
          id: RECRUITING_CHANNELS_TAB_ID,
          kind: RECRUITING_CHANNELS_TAB_KIND,
          multiple: false,
          keepMounted: false,
          priority: 'extension',
          title: () => '招聘渠道（已迁至左栏）'
        }),
      'recruiting.tab.channels'
    )

    rightCtx.effect(
      () =>
        sidebarRightTabs.register({
          id: RECRUITING_REVIEW_TAB_ID,
          kind: RECRUITING_REVIEW_TAB_KIND,
          multiple: false,
          keepMounted: true,
          priority: 'extension',
          title: () => 'AI 招聘审阅中台',
          guide: [
            {
              commandId: 'recruiting.open-review',
              id: 'open-recruiting-review',
              order: 42,
              title: () => 'AI 招聘审阅中台',
              description: () => '策略 2 原件门禁、同名面试官预览确认与未知态对账',
              icon: ReviewGuideIcon
            }
          ]
        }),
      'recruiting.tab.review'
    )

    rightCtx.effect(
      () =>
        rightCtx.slots.inject('sidebar.right.pane.tab', () =>
          rightCtx.slots.register(
            { name: 'sidebar.right.pane.tab', key: RECRUITING_ZHIYU_TAB_ID },
            rightZhiyuBody
          )
        ),
      'recruiting.body.zhiyu'
    )

    rightCtx.effect(
      () =>
        rightCtx.slots.inject('sidebar.right.pane.tab', () =>
          rightCtx.slots.register(
            { name: 'sidebar.right.pane.tab', key: RECRUITING_CHANNELS_TAB_ID },
            legacyRightChannelsBody
          )
        ),
      'recruiting.body.channels'
    )

    rightCtx.effect(
      () =>
        rightCtx.slots.inject('sidebar.right.pane.tab', () =>
          rightCtx.slots.register(
            { name: 'sidebar.right.pane.tab', key: RECRUITING_REVIEW_TAB_ID },
            rightReviewBody
          )
        ),
      'recruiting.body.review'
    )

    // 4. Optional command/shortcut palette integration (only right-sidebar eligible tabs: zhiyu & review)
    rightCtx.inject(['shortcuts'], (scCtx) => {
      const shortcuts = scCtx.shortcuts
      if (!shortcuts) return

      const registerOpenCommand = (
        id: string,
        label: string,
        kind: string,
        aliases: readonly string[]
      ) => {
        scCtx.effect(
          () =>
            shortcuts.register({
              id,
              label: () => label,
              aliases,
              regions: ['page', 'editable', 'terminal'],
              modals: [],
              resolve: ({ target: element }) => {
                if (sidebarRight.commandTarget && sidebarRight.openTabFromTarget) {
                  const target = sidebarRight.commandTarget(element)
                  if (target === undefined) {
                    return { status: 'blocked', reason: '请先选中一个对话会话后再打开招聘分栏。' }
                  }
                  return {
                    status: 'handled',
                    run: () => {
                      sidebarRight.openTabFromTarget?.(kind, target)
                    }
                  }
                }
                return {
                  status: 'handled',
                  run: () => {
                    sidebarRight.openTab(kind, { revealIfOpened: true })
                  }
                }
              }
            }),
          `recruiting.command.${id}`
        )
      }

      registerOpenCommand('recruiting.open-zhiyu', '打开知遇平台', RECRUITING_ZHIYU_TAB_KIND, [
        'zhiyu',
        '知遇',
        '知遇平台'
      ])
      registerOpenCommand(
        'recruiting.open-review',
        '打开 AI 招聘审阅中台',
        RECRUITING_REVIEW_TAB_KIND,
        ['review', '审阅中台', '招聘审阅', '候选人']
      )
    })
  })
}

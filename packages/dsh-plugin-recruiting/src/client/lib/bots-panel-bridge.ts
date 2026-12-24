import { createElement, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { isKnownPlatformId, normalizeDisabledPlatforms } from '../../shared/channels.js'
import type {
  BeisenDualStatusResponse,
  BeisenOpenApiHealthDetail,
  BeisenOpenApiHealthState,
  BeisenOpenApiMode,
  BeisenPersonalWebStatus,
  BeisenStatusSsePayload,
  BlockerAlertItem,
  CaptureBatchView,
  ChannelSessionStatus,
  ChannelWorkspaceWarning,
  CommissionStatusResponse,
  PlatformId,
  RecruitingGuideReadinessResponse
} from '../../shared/types.js'
import { BeisenBrowserTab } from '../components/BeisenBrowserTab.js'
import { BeisenConnectionsPanel } from '../components/BeisenConnectionsPanel.js'
import { ChannelBrowserTab } from '../components/ChannelBrowserTab.js'
import { CommissionConnectionsPanel } from '../components/CommissionConnectionsPanel.js'
import { CommissionPlatformTab } from '../components/CommissionPlatformTab.js'
import { IncidentReportModal } from '../components/IncidentReportModal.js'
import { MobileRelaySettingsCard } from '../components/MobileRelaySettingsCard.js'
import { RecruitingReviewTab } from '../components/RecruitingReviewTab.js'
import { RecruitingUserGuideView } from '../components/RecruitingUserGuideView.js'
import { ZhiyuPlatformTab } from '../components/ZhiyuPlatformTab.js'
import { setConfiguredZhiyuOrigin } from './browser-tab-url-memory.js'
import {
  readUserGuideSeen,
  shouldShowUserGuideUnreadDot,
  writeUserGuideSeen,
  type GuideNavigationTarget
} from './user-guide-content.js'
import {
  parseBeisenStatusSsePayload,
  type DesktopBrowserBridge,
  type RecruitingApiClient
} from '../types.js'
import {
  applyEmbeddedFullWidthToPanel,
  BOTS_PANEL_FULLWIDTH_ATTR,
  BOTS_RAIL_COLLAPSED_ATTR,
  getEmbeddedFullWidth,
  setEmbeddedFullWidth,
  subscribeEmbeddedFullWidth,
  toggleEmbeddedFullWidth
} from './embedded-viewport-controls.js'

export {
  applyEmbeddedFullWidthToPanel,
  BOTS_PANEL_FULLWIDTH_ATTR,
  BOTS_RAIL_COLLAPSED_ATTR,
  getEmbeddedFullWidth,
  setEmbeddedFullWidth,
  subscribeEmbeddedFullWidth,
  toggleEmbeddedFullWidth
}

export const BOTS_PANEL_SELECTOR = '[data-dsh-bots-panel]'
export const BOTS_RAIL_SELECTOR = '[data-dsh-bots-rail]'
export const BOTS_NAV_SELECTOR = '[data-dsh-bots-nav]'
export const BOTS_CALIBRATION_TILE_ATTR = 'data-dsh-bots-recruiting-calibration-entry'

/**
 * Monotonic version guard preventing stale out-of-order HTTP poll responses
 * from overwriting a newer SSE / recovery channel status (e.g. overwriting green back to red),
 * while resetting cleanly whenever `serverInstanceId` changes across host restarts (P1-06).
 */
export function shouldAcceptSlotStatus(
  prev: ChannelSessionStatus | undefined,
  incoming: ChannelSessionStatus
): boolean {
  if (!prev) return true
  if (
    prev.serverInstanceId &&
    incoming.serverInstanceId &&
    prev.serverInstanceId !== incoming.serverInstanceId
  ) {
    return true
  }
  const prevVer = prev.statusVersion
  const nextVer = incoming.statusVersion
  const hasPrevVer = typeof prevVer === 'number' && Number.isFinite(prevVer) && prevVer > 0
  const hasNextVer = typeof nextVer === 'number' && Number.isFinite(nextVer) && nextVer > 0
  if (hasPrevVer) {
    // Reject versionless fallback/stale statuses once the slot has a live positive statusVersion
    if (!hasNextVer) return false
    return nextVer >= prevVer
  }
  if (prev.updatedAt && incoming.updatedAt) {
    const prevMs = Date.parse(prev.updatedAt)
    const incomingMs = Date.parse(incoming.updatedAt)
    if (Number.isFinite(prevMs) && Number.isFinite(incomingMs)) {
      return incomingMs >= prevMs
    }
  }
  return true
}

export interface ChannelSlotCacheState {
  serverInstanceId: string | null
  lastSnapshotSeq: number
  statusesByPlatform: Map<PlatformId, Map<string, ChannelSessionStatus>>
  deletedSlotKeys: Set<string>
  /** Server instance IDs superseded by a host restart — stale events/responses from these are rejected! */
  retiredServerInstanceIds: Set<string>
}

export function createChannelSlotCacheState(): ChannelSlotCacheState {
  return {
    serverInstanceId: null,
    lastSnapshotSeq: 0,
    statusesByPlatform: new Map<PlatformId, Map<string, ChannelSessionStatus>>(),
    deletedSlotKeys: new Set<string>(),
    retiredServerInstanceIds: new Set<string>()
  }
}

/**
 * Authoritatively reconciles a full `GET /api/recruiting/channels` snapshot against client cache:
 * - Detects host restarts via `serverInstanceId` and rebuilds from scratch (avoiding stuck statusVersion).
 * - Rejects out-of-order older `snapshotSeq` responses within the same server instance.
 * - Prunes deleted slots so removed secondary accounts never leave stale red dots behind.
 */
export function applyChannelsSnapshotToCache(
  cache: ChannelSlotCacheState,
  snapshot: {
    list: readonly ChannelSessionStatus[]
    serverInstanceId?: string
    snapshotSeq?: number
  }
): { applied: boolean; touchedPlatforms: PlatformId[] } {
  const incomingInstance =
    typeof snapshot.serverInstanceId === 'string' && snapshot.serverInstanceId.trim()
      ? snapshot.serverInstanceId.trim()
      : snapshot.list.find((s) => typeof s.serverInstanceId === 'string' && s.serverInstanceId.trim())
          ?.serverInstanceId ?? null
  const incomingSeq =
    typeof snapshot.snapshotSeq === 'number' && Number.isFinite(snapshot.snapshotSeq)
      ? snapshot.snapshotSeq
      : null

  if (incomingInstance && cache.retiredServerInstanceIds.has(incomingInstance)) {
    return { applied: false, touchedPlatforms: [] }
  }
  const isNewInstance = Boolean(
    incomingInstance && cache.serverInstanceId && incomingInstance !== cache.serverInstanceId
  )
  if (isNewInstance) {
    if (cache.serverInstanceId) {
      cache.retiredServerInstanceIds.add(cache.serverInstanceId)
    }
    cache.serverInstanceId = incomingInstance
    cache.lastSnapshotSeq = incomingSeq ?? 0
    cache.statusesByPlatform.clear()
    cache.deletedSlotKeys.clear()
  } else {
    if (incomingInstance && !cache.serverInstanceId) {
      cache.serverInstanceId = incomingInstance
    }
    if (incomingSeq !== null) {
      if (incomingSeq < cache.lastSnapshotSeq) {
        return { applied: false, touchedPlatforms: [] }
      }
      cache.lastSnapshotSeq = incomingSeq
    }
  }

  const prevPlatforms = new Set<PlatformId>(cache.statusesByPlatform.keys())
  const nextByPlatform = new Map<PlatformId, Map<string, ChannelSessionStatus>>()
  const presentKeys = new Set<string>()

  for (const st of snapshot.list) {
    const slotId = st.slotId ?? 'default'
    const compositeKey = `${st.platform}:${slotId}`
    presentKeys.add(compositeKey)
    cache.deletedSlotKeys.delete(compositeKey)

    let nextPlat = nextByPlatform.get(st.platform)
    if (!nextPlat) {
      nextPlat = new Map<string, ChannelSessionStatus>()
      nextByPlatform.set(st.platform, nextPlat)
    }
    const prevSt = isNewInstance
      ? undefined
      : cache.statusesByPlatform.get(st.platform)?.get(slotId)
    if (prevSt && !shouldAcceptSlotStatus(prevSt, st)) {
      nextPlat.set(slotId, prevSt)
    } else {
      nextPlat.set(slotId, st)
    }
  }

  // Record any previously-known slots absent from this authoritative full snapshot as deleted
  for (const [plat, oldMap] of cache.statusesByPlatform.entries()) {
    for (const slotId of oldMap.keys()) {
      const compositeKey = `${plat}:${slotId}`
      if (!presentKeys.has(compositeKey)) {
        cache.deletedSlotKeys.add(compositeKey)
      }
    }
  }

  cache.statusesByPlatform.clear()
  for (const [plat, perPlat] of nextByPlatform.entries()) {
    cache.statusesByPlatform.set(plat, perPlat)
    prevPlatforms.add(plat)
  }

  return { applied: true, touchedPlatforms: [...prevPlatforms] }
}

/**
 * Applies an incremental SSE channel status update to the client slot cache, honoring
 * `serverInstanceId` resets, monotonic `statusVersion`, and deleted-slot tombstones.
 */
export function applyChannelStatusEventToCache(
  cache: ChannelSlotCacheState,
  st: ChannelSessionStatus
): boolean {
  const incomingInstance =
    typeof st.serverInstanceId === 'string' && st.serverInstanceId.trim()
      ? st.serverInstanceId.trim()
      : null
  if (incomingInstance && cache.retiredServerInstanceIds.has(incomingInstance)) {
    return false
  }
  if (incomingInstance && cache.serverInstanceId && incomingInstance !== cache.serverInstanceId) {
    // B09: Incremental events MUST NOT unilaterally switch/retire the active serverInstanceId;
    // require an authoritative snapshot to advance instance generation.
    return false
  }
  if (incomingInstance && !cache.serverInstanceId) {
    cache.serverInstanceId = incomingInstance
  }

  const slotId = st.slotId ?? 'default'
  const compositeKey = `${st.platform}:${slotId}`
  if (cache.deletedSlotKeys.has(compositeKey)) {
    return false
  }

  let perPlat = cache.statusesByPlatform.get(st.platform)
  if (!perPlat) {
    perPlat = new Map<string, ChannelSessionStatus>()
    cache.statusesByPlatform.set(st.platform, perPlat)
  }
  const prevSt = perPlat.get(slotId)
  if (!shouldAcceptSlotStatus(prevSt, st)) {
    return false
  }
  perPlat.set(slotId, st)
  return true
}
export const BOTS_CALIBRATION_PANE_ATTR = 'data-dsh-bots-recruiting-calibration-pane'
export const BOTS_SUITE_TILE_ATTR = 'data-dsh-bots-recruiting-entry'
export const BOTS_MORE_TOGGLE_ATTR = 'data-dsh-bots-recruiting-more-toggle'
export const BOTS_SUMMARY_TOGGLE_ATTR = 'data-dsh-bots-recruiting-summary-toggle'
export const BOTS_SUMMARY_SETTING_ATTR = 'data-dsh-bots-recruiting-summary-setting'
export const BOTS_BLOCKER_BANNER_ATTR = 'data-dsh-bots-recruiting-blocker-banner'
export const BOTS_ZP_BLOCKER_BADGE_ATTR = 'data-dsh-bots-recruiting-zp-blocker-badge'
export const BOTS_BLOCKER_NOTIFY_SETTING_ATTR = 'data-dsh-bots-recruiting-blocker-notify-setting'
export const BOTS_MOBILE_RELAY_SETTING_ATTR = 'data-dsh-bots-recruiting-mobile-relay'
export const BOTS_CLI_UPDATE_ATTR = 'data-dsh-bots-recruiting-cli-update'
export const BOTS_FOOTER_SPLIT_ATTR = 'data-dsh-bots-recruiting-footer-split'
export const BOTS_USER_GUIDE_ATTR = 'data-dsh-bots-recruiting-user-guide'
export const BOTS_USER_GUIDE_DOT_ATTR = 'data-dsh-bots-recruiting-user-guide-dot'
export const BOTS_INCIDENT_REPORT_ATTR = 'data-dsh-bots-recruiting-incident-report'
export const BOTS_INCIDENT_MODAL_ATTR = 'data-dsh-bots-recruiting-incident-modal'
export const BOTS_COMMISSION_HEADER_ATTR = 'data-dsh-bots-commission-header-status'
export const BOTS_COMMISSION_CONNECTIONS_ATTR = 'data-dsh-bots-commission-connections'
export const BOTS_COMMISSION_TEMPLATE_ATTR = 'data-dsh-bots-commission-template-chip'
export const BOTS_BEISEN_HEADER_ATTR = 'data-dsh-bots-beisen-header-status'
export const BOTS_BEISEN_CONNECTIONS_ATTR = 'data-dsh-bots-beisen-connections'
export const BOTS_RAIL_HEAD_SELECTOR = '[data-dsh-bots-rail-head]'
export const BOTS_WINDOW_DRAG_STRIP_ATTR = 'data-dsh-bots-window-drag-strip'
const BOTS_DRAG_OWNED_ATTR = 'data-dsh-recruiting-drag-owned'

const MORE_STORAGE_KEY = 'dsh.recruiting.botsNavMoreOpen'

/**
 * Native `@kadaliao/dsh-bots` bottom-left tiles folded under「更多管理」by default
 * so the primary 2×4 grid stays cleanly focused on HR's daily recruiting suite.
 * Kept in-place in React's DOM tree (CSS order + display only; NEVER re-parented).
 */
export const BOTS_FOLDED_NATIVE_ATTRS = [
  'data-dsh-bots-activity',
  'data-dsh-bots-usage-entry',
  'data-dsh-bots-memory-entry',
  'data-dsh-bots-apps-entry',
  'data-dsh-bots-teams-entry'
] as const

export const BOTS_PRIMARY_NATIVE_ATTRS = [
  'data-dsh-bots-needs-entry',
  'data-dsh-bots-tasks-entry'
] as const

export type EmbeddedRecruitingView =
  | 'none'
  | 'guide'
  | 'calibration'
  | 'zhiyu'
  | 'liepin'
  | 'boss'
  | 'zhilian'
  | '51job'
  | 'beisen'
  | 'commission'

type SuiteTileView = Exclude<EmbeddedRecruitingView, 'none' | 'guide'>

export type PlatformDotTone = 'online' | 'running' | 'paused_risk' | 'offline'

export type CommissionDotTone = 'loading' | 'green' | 'amber' | 'red'

interface SuiteTileSpec {
  readonly view: SuiteTileView
  readonly label: string
  readonly title: string
  readonly order: number
  readonly badgeText?: string
  readonly badgeFontSize?: number
  readonly accentColor?: string
}

const SUITE_TILE_SPECS: readonly SuiteTileSpec[] = [
  {
    view: 'calibration',
    label: '校准台',
    title: '画像校准台 · 冷启动试抓纠偏与主 JD 画像 Diff 修订',
    order: 3
  },
  {
    view: 'zhiyu',
    label: '知遇',
    title: '知遇平台 · 直连知遇筛选平台与设备码授权',
    order: 4
  },
  {
    view: 'liepin',
    label: '猎聘',
    title: '猎聘 · 猎聘常驻浏览器与单向登录态同步',
    order: 5,
    badgeText: '猎',
    badgeFontSize: 10.5
  },
  {
    view: 'boss',
    label: 'BOSS',
    title: 'BOSS直聘 · BOSS直聘常驻浏览器与单向登录态同步',
    order: 6,
    badgeText: 'B',
    badgeFontSize: 11.5
  },
  {
    view: 'zhilian',
    label: '智联',
    title: '智联招聘 · 智联招聘常驻浏览器与单向登录态同步',
    order: 7,
    badgeText: '智',
    badgeFontSize: 10.5
  },
  {
    view: '51job',
    label: '51job',
    title: '前程无忧 · 前程无忧常驻浏览器与单向登录态同步',
    order: 8,
    badgeText: '51',
    badgeFontSize: 9.8
  },
  {
    view: 'beisen',
    label: '北森',
    title: '北森 · 北森个人登录常驻浏览器与单向登录态同步',
    order: 9,
    badgeText: '森',
    badgeFontSize: 10.5
  },
  {
    view: 'commission',
    label: '提成中台',
    title: '销售提成中台 · 高敏薪酬隔离域（独立分区 persist:dsh-commission）',
    order: 10,
    badgeText: '提',
    badgeFontSize: 10.5,
    accentColor: '#10b981'
  }
]

export type BotsPanelMountLookup =
  | { status: 'absent' }
  | {
      status: 'ready'
      panel: HTMLElement
      rail: HTMLElement
      nav: HTMLElement
      contentPane: HTMLElement
    }
  | {
      status: 'incompatible'
      panel: HTMLElement
    }

/**
 * Inspects DOM for `@kadaliao/dsh-bots`'s BotsPanel and its stable rail/nav/content containers.
 * Returns `incompatible` when BotsPanel exists but upstream DOM changed so callers can restore the
 * standalone left-sidebar fallback immediately without white-screening.
 */
export function findBotsPanelMountTargets(
  root: ParentNode | null | undefined
): BotsPanelMountLookup {
  if (!root || typeof root.querySelector !== 'function') return { status: 'absent' }
  const panel = root.querySelector<HTMLElement>(BOTS_PANEL_SELECTOR)
  if (!panel) return { status: 'absent' }
  const rail = panel.querySelector<HTMLElement>(BOTS_RAIL_SELECTOR)
  const nav = rail?.querySelector<HTMLElement>(BOTS_NAV_SELECTOR) ?? null
  const contentPane = (rail?.nextElementSibling as HTMLElement | null) ?? null
  if (!rail || !nav || !contentPane) {
    return { status: 'incompatible', panel }
  }
  return { status: 'ready', panel, rail, nav, contentPane }
}

/**
 * Finds the primary dispatcher bot row (`@zp` or first bot row above the nav grid) inside BotsPanel's rail.
 */
export function findPrimaryBotRow(rail: ParentNode | null | undefined): HTMLButtonElement | null {
  if (!rail || typeof rail.querySelectorAll !== 'function') return null
  const buttons = Array.from(
    rail.querySelectorAll<HTMLButtonElement>('button.dshb-row:not(.dshb-navtile)')
  )
  if (buttons.length === 0) return null
  const zp = findBotRowByHandle(rail, 'zp')
  if (zp) return zp
  const dispatcher = buttons.find((b) =>
    Boolean(b.querySelector('[title*="调度"], [title*="Dispatcher"], [title*="总控"]'))
  )
  return dispatcher ?? buttons[0] ?? null
}

/**
 * Finds a specific bot row by exact normalized `@handle` inside BotsPanel's rail.
 * Uses exact `.dshb-mono` token matching first and boundary regex fallback so `@boss`
 * NEVER falsely matches `@boss-limin` or `@boss-2`.
 */
export function findBotRowByHandle(
  rail: ParentNode | null | undefined,
  rawHandle: string | null | undefined
): HTMLButtonElement | null {
  if (!rail || typeof rail.querySelectorAll !== 'function' || !rawHandle) return null
  const cleanHandle = rawHandle.trim().replace(/^@+/, '').toLowerCase()
  if (!cleanHandle) return null
  const exactToken = `@${cleanHandle}`
  const buttons = Array.from(
    rail.querySelectorAll<HTMLButtonElement>('button.dshb-row:not(.dshb-navtile)')
  )
  if (buttons.length === 0) return null

  // 1. Prefer exact `.dshb-mono` handle element match
  for (const btn of buttons) {
    if (typeof btn.querySelectorAll !== 'function') continue
    const monos = Array.from(btn.querySelectorAll<HTMLElement>('.dshb-mono'))
    for (const m of monos) {
      if ((m.textContent ?? '').trim().toLowerCase() === exactToken) {
        return btn
      }
    }
  }

  // 2. Fallback: exact boundary match in button textContent (prevents `@boss` hitting `@boss-limin`)
  const escaped = cleanHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const boundaryRe = new RegExp(`(?:^|[\\s·(（])${escaped}(?=$|[\\s·)）])`, 'i')
  const atBoundaryRe = new RegExp(`(?:^|[\\s·(（])@${escaped}(?=$|[\\s·)）])`, 'i')
  for (const btn of buttons) {
    const text = (btn.textContent ?? '').trim()
    if (atBoundaryRe.test(text)) return btn
  }
  for (const btn of buttons) {
    const attrHandle = (btn.getAttribute('data-bot-handle') ?? '').trim().replace(/^@+/, '').toLowerCase()
    if (attrHandle && attrHandle === cleanHandle) return btn
    const title = (btn.getAttribute('title') ?? '').trim()
    if (title && (atBoundaryRe.test(title) || boundaryRe.test(title))) return btn
  }
  return null
}

/**
 * Detects whether an active `[data-dsh-bots-detail]` container belongs to the Sales Commission
 * Specialist (`@commission` / `@xs` or display name containing `销售提成`).
 */
export function isCommissionBotDetail(detail: HTMLElement | null | undefined): boolean {
  if (!detail || typeof detail.querySelector !== 'function') return false
  const header = detail.querySelector('header') ?? detail
  const monoSpans = Array.from(header.querySelectorAll<HTMLElement>('.dshb-mono'))
  for (const span of monoSpans) {
    const raw = (span.textContent ?? '').trim().toLowerCase()
    if (raw === '@commission' || raw === '@xs') return true
  }
  const headerText = (header.textContent ?? '').trim()
  if (headerText.includes('销售提成')) return true
  return false
}

/**
 * Detects whether an active `[data-dsh-bots-detail]` container belongs to the Beisen
 * Process Specialist (`@beisen` or display name containing `北森流程专员`).
 */
export function isBeisenBotDetail(detail: HTMLElement | null | undefined): boolean {
  if (!detail || typeof detail.querySelector !== 'function') return false
  const header = detail.querySelector('header') ?? detail
  const monoSpans = Array.from(header.querySelectorAll<HTMLElement>('.dshb-mono'))
  for (const span of monoSpans) {
    const raw = (span.textContent ?? '').trim().toLowerCase()
    if (raw === '@beisen') return true
  }
  const headerText = (header.textContent ?? '').trim()
  if (headerText.includes('北森流程专员')) return true
  return false
}

/**
 * Maps a Beisen personal web session status to the strict 3-state nav dot tone:
 * - `running` (blue): active AI private protocol execution in progress (`busy === true`; passive sync/verify never sets `busy`)
 * - `online` (green): ONLY when `state === 'online' && verified === true` (disk-only unverified stays red!)
 * - `offline` (red): logged out, expired, quark drift, or unverified
 */
export function resolveBeisenDotTone(
  status: Pick<BeisenPersonalWebStatus, 'state' | 'verified' | 'busy'> | null | undefined
): PlatformDotTone {
  if (!status) return 'offline'
  if (status.busy === true) return 'running'
  if (status.state === 'online' && status.verified === true) return 'online'
  return 'offline'
}

export type BeisenHeaderDotTone = 'green' | 'amber' | 'red'

/**
 * Maps Beisen dual-engine status to compact header pill dot tones for `@beisen`.
 */
export function resolveBeisenHeaderDotTones(
  status:
    | {
        configured?: boolean
        registryReady?: boolean
        transportMode?: BeisenOpenApiMode
        openApiHealth?: BeisenOpenApiHealthState
        openApiHealthDetail?: BeisenOpenApiHealthDetail
        personalWeb?: Pick<BeisenPersonalWebStatus, 'state' | 'verified' | 'busy'> | null
      }
    | null
    | undefined
): { openApi: BeisenHeaderDotTone; personalWeb: BeisenHeaderDotTone } {
  const detailState = status?.openApiHealthDetail?.state
  const openApi: BeisenHeaderDotTone = !status
    ? 'red'
    : status.transportMode === 'proxy' && detailState
      ? detailState === 'healthy'
        ? status.registryReady !== false
          ? 'green'
          : 'amber'
        : detailState === 'auth_required' ||
            detailState === 'upstream_403_ip_or_perm' ||
            detailState === 'unknown' ||
            detailState === 'error'
          ? 'amber'
          : 'red'
      : !status.configured
        ? 'red'
        : status.openApiHealth === 'auth_failed' || status.openApiHealth === 'ip_blocked'
          ? 'red'
          : status.openApiHealth === 'error' || status.openApiHealth === 'unknown'
            ? 'amber'
            : status.registryReady !== false
              ? 'green'
              : 'amber'
  const pw = status?.personalWeb
  const personalWeb: BeisenHeaderDotTone = !pw
    ? 'red'
    : pw.busy === true
      ? 'amber'
      : pw.state === 'online' && pw.verified === true
        ? 'green'
        : pw.state === 'quark_drift'
          ? 'amber'
          : 'red'
  return { openApi, personalWeb }
}

/**
 * Formats a concise human-readable OpenAPI health label for the `@beisen` header pill tooltip.
 */
export function formatBeisenOpenApiStatusLabel(
  status:
    | {
        configured?: boolean
        registryReady?: boolean
        transportMode?: BeisenOpenApiMode
        openApiHealth?: BeisenOpenApiHealthState
        openApiHealthDetail?: BeisenOpenApiHealthDetail
        proxyUserName?: string | null
        openApiLastErrorSummary?: string | null
      }
    | null
    | undefined
): string {
  if (!status) return '未配置'
  if (status.transportMode === 'proxy' && status.openApiHealthDetail?.state) {
    const st = status.openApiHealthDetail.state
    if (st === 'healthy') {
      if (status.registryReady === false) return '注册表未就绪'
      return status.proxyUserName?.trim()
        ? `已连接 · 云端托管（${status.proxyUserName.trim()}）`
        : '已连接 · 云端托管'
    }
    if (st === 'auth_required') return '待知遇授权'
    if (st === 'permission_denied') return '未开通代理权限'
    if (st === 'connector_disabled') return '未启用托管服务'
    if (st === 'upstream_401') return '云端凭据异常 (401)'
    if (st === 'upstream_403_ip_or_perm') return '北森接口受限 (403)'
    if (st === 'unreachable') return '知遇连接中断'
    if (st === 'unknown') return '云端托管 · 待验证'
    return status.openApiHealthDetail.message?.trim() || '云端代理异常'
  }
  if (!status.configured) return '未配置'
  if (status.openApiHealth === 'auth_failed') {
    return status.openApiLastErrorSummary?.trim() || '北森 OpenAPI 鉴权失败（401）'
  }
  if (status.openApiHealth === 'ip_blocked') {
    return status.openApiLastErrorSummary?.trim() || '当前网络出口 IP 不在北森受信白名单（403）'
  }
  if (status.openApiHealth === 'error') {
    return status.openApiLastErrorSummary?.trim() || '北森 OpenAPI 调用异常'
  }
  if (status.registryReady === false) return '注册表未就绪'
  if (status.openApiHealth === 'unknown') return '已配置（待调用验证）'
  return '已连接'
}

/**
 * Counts unique candidates awaiting calibration (`!humanVerdict || humanVerdict === 'unreviewed'`).
 */
export function countUncalibratedCandidates(
  batches: readonly CaptureBatchView[]
): { total: number; uncalibrated: number } {
  const seen = new Map<string, boolean>()
  for (const batch of batches) {
    for (const c of batch.candidates) {
      if (!seen.has(c.uid)) {
        seen.set(c.uid, !c.humanVerdict || c.humanVerdict === 'unreviewed')
      }
    }
  }
  let uncalibrated = 0
  for (const pending of seen.values()) {
    if (pending) uncalibrated += 1
  }
  return { total: seen.size, uncalibrated }
}

export type PlatformBlockingAlertKind = 'write_lock' | 'platform_stop' | 'risk_blocked'

export type PlatformDotStatusInput = Pick<
  ChannelSessionStatus,
  'state' | 'lastSyncedAt' | 'protocolAllowed'
> & {
  platform?: PlatformId
  slotId?: string
  accountId?: string | null
  accountName?: string | null
  workspaceWarning?: ChannelWorkspaceWarning | null
}

export interface PlatformBlockerSummaryInput {
  source: string
  platform?: PlatformId | 'beisen' | 'zhiyu' | null
  accountSlotId?: string | null
  errorCode?: string | null
  resolvedAt?: string | null
}

const WORKSPACE_WARNING_WRITE_LOCK_RE =
  /\b(?:WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|ACCOUNT_ACTION_UNRESOLVED|STALE_WRITE_LOCK_DEAD_PID|STALE_WRITE_LOCK|WRITE_LOCK_STUCK|EXTERNAL_ACTION_UNKNOWN|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|STALE_ACCOUNT_LOCK)\b/i

const WORKSPACE_WARNING_STOP_RE =
  /\b(?:PLATFORM_STOPPED|PLATFORM_PAUSED|BOSS_PLATFORM_PAUSED|LIEPIN_PLATFORM_PAUSED|ZHILIAN_PLATFORM_PAUSED|FIFTYONEJOB_PLATFORM_PAUSED|ACCOUNT_ON_HOLD|WORKSPACE_ON_HOLD|ACCOUNT_HOLD)\b/i

const WORKSPACE_WARNING_RISK_RE =
  /\b(?:RISK_BLOCKED|LIEPIN_REJECTED|LIEPIN_RISK_BLOCKED|BOSS_RISK_BLOCKED|ZHILIAN_RISK_BLOCKED|FIFTYONEJOB_RISK_BLOCKED|CAPTCHA_REQUIRED|SECURITY_VERIFY|SLIDER_REQUIRED|ANTI_BOT)\b/i

function resolveWorkspaceWarningAlertKind(
  warning: ChannelWorkspaceWarning | null | undefined
): PlatformBlockingAlertKind | null {
  if (!warning) return null
  if (warning.canReconcileStaleLock === true) return 'write_lock'
  if (warning.canReconcileStaleLock !== false && WORKSPACE_WARNING_WRITE_LOCK_RE.test(warning.code)) {
    return 'write_lock'
  }
  if (warning.canClearStop === true) return 'platform_stop'
  if (warning.canClearStop !== false && WORKSPACE_WARNING_STOP_RE.test(warning.code)) {
    return 'platform_stop'
  }
  if (warning.isRiskHold === true) return 'risk_blocked'
  if (warning.isProtectiveCooldown !== true && WORKSPACE_WARNING_RISK_RE.test(warning.code)) {
    return 'risk_blocked'
  }
  return null
}

function classifyActiveBlockerKind(
  blocker: PlatformBlockerSummaryInput
): PlatformBlockingAlertKind | null {
  if (blocker.resolvedAt) return null
  const src = (blocker.source ?? '').trim().toLowerCase()
  const code = (blocker.errorCode ?? '').trim()
  if (src === 'write_lock_stuck') return 'write_lock'
  if (src === 'platform_stop') return 'platform_stop'
  if (src === 'risk_blocked') return 'risk_blocked'
  if (src === 'tool_blocker' && code) {
    if (WORKSPACE_WARNING_WRITE_LOCK_RE.test(code)) return 'write_lock'
    if (WORKSPACE_WARNING_STOP_RE.test(code)) return 'platform_stop'
    if (WORKSPACE_WARNING_RISK_RE.test(code)) return 'risk_blocked'
  }
  return null
}

function blockerMatchesStatus(
  status: PlatformDotStatusInput,
  blocker: PlatformBlockerSummaryInput
): boolean {
  if (status.platform && blocker.platform && blocker.platform !== status.platform) {
    return false
  }
  const statusSlot = status.slotId?.trim()
  const blockerSlot = blocker.accountSlotId?.trim()
  if (statusSlot && blockerSlot && statusSlot !== blockerSlot) {
    return false
  }
  return true
}

export function resolvePlatformBlockingAlertKind(
  status: PlatformDotStatusInput | null | undefined,
  activeBlockers?: ReadonlyArray<PlatformBlockerSummaryInput> | null
): PlatformBlockingAlertKind | null {
  if (!status) return null
  const warningKind = resolveWorkspaceWarningAlertKind(status.workspaceWarning)
  if (warningKind) return warningKind
  if (!activeBlockers || activeBlockers.length === 0) return null
  let foundStop = false
  let foundRisk = false
  for (const blocker of activeBlockers) {
    if (!blockerMatchesStatus(status, blocker)) continue
    const kind = classifyActiveBlockerKind(blocker)
    if (kind === 'write_lock') return 'write_lock'
    if (kind === 'platform_stop') foundStop = true
    else if (kind === 'risk_blocked') foundRisk = true
  }
  if (foundStop) return 'platform_stop'
  if (foundRisk) return 'risk_blocked'
  return null
}

function formatBlockingAlertTooltip(
  kind: PlatformBlockingAlertKind | null,
  compact = false,
  warning?: ChannelWorkspaceWarning | null
): string {
  if (kind === 'write_lock') {
    if (warning?.hasActiveLockFile === false && (warning.unresolvedCount ?? 0) > 0) {
      return compact
        ? `历史未决(${warning.unresolvedCount}条)`
        : `存在 ${warning.unresolvedCount} 条历史未决写入记录，待核对结案`
    }
    return compact ? '残留写锁' : '存在残留写锁，待核对清理'
  }
  if (kind === 'platform_stop') {
    return compact ? '安全暂停' : '安全暂停保护，待处理'
  }
  return compact ? '风控待处理' : '触发风控/安全保护，待处理'
}

/**
 * Maps a recruiting channel session status to a compact status-dot tone on its Bots nav tile.
 *
 * Strict semantics requested by HR:
 * - `running` (blue): AI is actively executing or transitioning lock state
 * - `paused_risk` (amber): logged-in `human_gui` session with an active blocking `workspaceWarning`
 *   (residual write lock / platform stop / risk hold) or unresolved platform blocker
 * - `online` (green): live-verified logged-in session (`human_gui` with verified account identity
 *   or active protocol allowance) with zero active write-lock/stop/risk warnings; unverified
 *   disk-only hydration does NOT falsely light green
 * - `offline` (red): logged out, auth expired, or unverified
 */
export function resolvePlatformDotTone(
  status: PlatformDotStatusInput | null | undefined,
  activeBlockers?: ReadonlyArray<PlatformBlockerSummaryInput> | null
): PlatformDotTone {
  if (!status) return 'offline'
  if (status.state === 'ai_running' || status.state === 'syncing_to_ai' || status.state === 'pausing_ai') {
    return 'running'
  }
  if (status.state === 'human_gui') {
    const hasVerifiedIdentity =
      Boolean(status.accountId?.trim()) ||
      Boolean(status.accountName?.trim()) ||
      status.protocolAllowed === true
    if (hasVerifiedIdentity) {
      if (resolvePlatformBlockingAlertKind(status, activeBlockers) !== null) {
        return 'paused_risk'
      }
      return 'online'
    }
  }
  return 'offline'
}

/**
 * Multi-account aggregated platform dot tone for the 4 fixed left-sidebar platform tiles.
 * Priority: `running` (blue) > `paused_risk` (amber) > `online` (green) > `offline` (red).
 */
export function resolveAggregatedPlatformDotTone(
  statuses: ReadonlyArray<PlatformDotStatusInput>,
  activeBlockers?: ReadonlyArray<PlatformBlockerSummaryInput> | null
): PlatformDotTone {
  if (!statuses || statuses.length === 0) return 'offline'
  let hasPausedRisk = false
  let hasOnline = false
  for (const st of statuses) {
    if (st.state === 'ai_running' || st.state === 'syncing_to_ai' || st.state === 'pausing_ai') {
      return 'running'
    }
    if (st.state === 'intervention_required') {
      hasPausedRisk = true
      continue
    }
    const slotTone = resolvePlatformDotTone(st, activeBlockers)
    if (slotTone === 'paused_risk') {
      hasPausedRisk = true
    } else if (slotTone === 'online') {
      hasOnline = true
    }
  }
  if (hasPausedRisk) return 'paused_risk'
  if (hasOnline) return 'online'
  return 'offline'
}

export function formatAggregatedPlatformTooltip(
  statuses: ReadonlyArray<
    PlatformDotStatusInput & Pick<ChannelSessionStatus, 'accountLabel' | 'slotId'>
  >,
  activeBlockers?: ReadonlyArray<PlatformBlockerSummaryInput> | null
): string {
  if (!statuses || statuses.length <= 1) {
    const single = statuses?.[0]
    if (single?.state === 'intervention_required') return '待人工验证'
    const tone = resolvePlatformDotTone(single, activeBlockers)
    if (tone === 'running') return 'AI 运行中'
    if (tone === 'paused_risk') {
      return formatBlockingAlertTooltip(
        resolvePlatformBlockingAlertKind(single, activeBlockers),
        false,
        single?.workspaceWarning
      )
    }
    if (tone === 'online') return '登录态正常'
    return '登录已掉线或未登录，点击扫码'
  }
  const perSlot = statuses.map((st) => {
    const label = st.accountName?.trim() || st.accountLabel?.trim() || st.slotId || '主账号'
    const slotTone = resolvePlatformDotTone(st, activeBlockers)
    const stateText =
      st.state === 'ai_running' || st.state === 'syncing_to_ai' || st.state === 'pausing_ai'
        ? 'AI执行中'
        : st.state === 'intervention_required'
          ? '待验证'
          : slotTone === 'paused_risk'
            ? formatBlockingAlertTooltip(
                resolvePlatformBlockingAlertKind(st, activeBlockers),
                true,
                st.workspaceWarning
              )
            : slotTone === 'online'
              ? '在线'
              : '离线'
    return `${label}(${stateText})`
  })
  const onlineCount = statuses.filter((st) => {
    const t = resolvePlatformDotTone(st, activeBlockers)
    return t === 'online' || t === 'running'
  }).length
  return `${onlineCount}/${statuses.length} 在线 · ${perSlot.join('、')}`
}

export function resolveCommissionPlatformDotTone(
  status: CommissionStatusResponse | null | undefined,
  hasLoadedOnce: boolean
): CommissionDotTone {
  if (!status) return hasLoadedOnce ? 'red' : 'loading'
  return status.platform.tone
}

export function resolveCommissionHorizonDotTone(
  status: CommissionStatusResponse | null | undefined,
  hasLoadedOnce: boolean
): CommissionDotTone {
  if (!status) return hasLoadedOnce ? 'red' : 'loading'
  return status.horizon.tone
}

export function formatCommissionPlatformSummary(
  status: CommissionStatusResponse | null | undefined,
  lastError?: string | null
): string {
  if (!status) {
    return lastError
      ? `状态检查暂不可用（${lastError}，将在下轮自动重试）`
      : '正在检测销售提成中台凭据状态…'
  }
  const p = status.platform
  if (!p.connected) {
    return p.message || '尚未连接销售提成中台'
  }
  const parts: string[] = []
  if (p.ownerName) parts.push(p.ownerName)
  if (p.departments && p.departments.length > 0) {
    parts.push(p.departments.join('/'))
  }
  if (p.daysRemaining !== null) {
    parts.push(`剩余 ${p.daysRemaining} 天`)
  } else if (p.remoteVerified) {
    parts.push('长期有效')
  }
  if (parts.length === 0) return p.message
  const base =
    p.state === 'expiring_soon'
      ? `即将到期（${parts.join(' · ')}）`
      : `已连接（${parts.join(' · ')}）`
  return p.remoteError ? `${base} · 暂未联网验活` : base
}

export function formatCommissionStatusTooltip(
  status: CommissionStatusResponse | null | undefined,
  options: { forHeader?: boolean; lastError?: string | null } = {}
): string {
  const pSummary = formatCommissionPlatformSummary(status, options.lastError)
  if (options.forHeader) {
    const hSummary = status
      ? status.horizon.message
      : options.lastError
        ? '状态检查暂不可用（自动重试中）'
        : '正在检测 Horizon 钥匙串状态…'
    return `提成中台：${pSummary} ｜ Horizon：${hSummary}（点击直达「连接」管理页）`
  }
  return `销售提成中台 · ${pSummary} · 高敏薪酬隔离域（独立分区 persist:dsh-commission）`
}

function commissionDotColor(tone: CommissionDotTone): string {
  if (tone === 'loading') return '#8a909b'
  if (tone === 'green') return '#10b981'
  if (tone === 'amber') return '#f59e0b'
  return '#ef4444'
}

/**
 * Applies CSS-only grid ordering & folding to native `@kadaliao/dsh-bots` tiles inside `nav`
 * WITHOUT detaching or re-parenting any React-owned DOM node.
 * Returns count of folded native tiles currently found.
 */
export function applyCollapsibleBotsNavLayout(
  nav: ParentNode | null | undefined,
  moreExpanded: boolean
): number {
  if (!nav || typeof nav.querySelector !== 'function') return 0

  BOTS_PRIMARY_NATIVE_ATTRS.forEach((attr, idx) => {
    const el = nav.querySelector<HTMLElement>(`[${attr}]`)
    if (el) {
      el.style.order = String(idx + 1)
    }
  })

  let foldedCount = 0
  BOTS_FOLDED_NATIVE_ATTRS.forEach((attr, idx) => {
    const el = nav.querySelector<HTMLElement>(`[${attr}]`)
    if (!el) return
    foldedCount += 1
    el.style.order = String(12 + idx)
    const isActive = el.getAttribute('data-active') === 'true'
    el.style.display = moreExpanded || isActive ? '' : 'none'
  })
  return foldedCount
}

/**
 * Restores all modified native `@kadaliao/dsh-bots` tile styles back to default on teardown.
 */
export function restoreCollapsibleBotsNavLayout(nav: ParentNode | null | undefined): void {
  if (!nav || typeof nav.querySelector !== 'function') return
  for (const attr of [...BOTS_PRIMARY_NATIVE_ATTRS, ...BOTS_FOLDED_NATIVE_ATTRS]) {
    const el = nav.querySelector<HTMLElement>(`[${attr}]`)
    if (el) {
      el.style.order = ''
      el.style.display = ''
    }
  }
}

/**
 * Adds macOS Electron window-drag regions (`data-window-drag="true"`) to `@kadaliao/dsh-bots`'s
 * `BotsPanel` header without modifying `@kadaliao/dsh-bots` upstream:
 * 1. Marks `[data-dsh-bots-rail-head]` as draggable (interactive buttons inside stay `no-drag`).
 * 2. Mounts a slim 10px top-bezel drag strip spanning the right portion of `panel` (starting at
 *    `left: 152px` so macOS traffic lights and collapsed-sidebar buttons stay untouched).
 */
export function applyBotsPanelWindowDrag(
  panel: HTMLElement | null | undefined,
  rail: HTMLElement | null | undefined
): HTMLDivElement | null {
  if (rail && typeof rail.querySelector === 'function') {
    const railHead = rail.querySelector<HTMLElement>(BOTS_RAIL_HEAD_SELECTOR)
    if (railHead && !railHead.hasAttribute('data-window-drag')) {
      railHead.setAttribute('data-window-drag', 'true')
      railHead.setAttribute(BOTS_DRAG_OWNED_ATTR, 'true')
    }
  }
  if (!panel || typeof document === 'undefined') return null
  const existing = panel.querySelector<HTMLDivElement>(`[${BOTS_WINDOW_DRAG_STRIP_ATTR}]`)
  if (existing) return existing
  const computedPos =
    typeof window !== 'undefined' ? window.getComputedStyle?.(panel)?.position : undefined
  if (!computedPos || computedPos === 'static') {
    panel.style.position = 'relative'
  }
  const strip = document.createElement('div')
  strip.setAttribute(BOTS_WINDOW_DRAG_STRIP_ATTR, 'true')
  strip.setAttribute('data-window-drag', 'true')
  strip.setAttribute('aria-hidden', 'true')
  strip.style.position = 'absolute'
  strip.style.top = '0'
  strip.style.left = '152px'
  strip.style.right = '0'
  strip.style.height = '18px'
  // Sit below our recruiting overlay (zIndex: 30, whose own 36-46px headers carry data-window-drag="true")
  // so native Bots pages without a header stay draggable while never covering recruiting header buttons.
  strip.style.zIndex = '15'
  strip.style.pointerEvents = 'auto'
  strip.style.setProperty('-webkit-app-region', 'drag')
  panel.append(strip)
  return strip
}

/**
 * Removes window-drag regions added by `applyBotsPanelWindowDrag` on teardown.
 */
export function restoreBotsPanelWindowDrag(
  panel: HTMLElement | null | undefined,
  rail: HTMLElement | null | undefined
): void {
  if (rail && typeof rail.querySelector === 'function') {
    const railHead = rail.querySelector<HTMLElement>(BOTS_RAIL_HEAD_SELECTOR)
    if (railHead?.getAttribute(BOTS_DRAG_OWNED_ATTR) === 'true') {
      railHead.removeAttribute('data-window-drag')
      railHead.removeAttribute(BOTS_DRAG_OWNED_ATTR)
    }
  }
  panel?.querySelector(`[${BOTS_WINDOW_DRAG_STRIP_ATTR}]`)?.remove()
}

/**
 * React-controlled-input-safe textarea prefill inside BotsPanel's ChatTab composer.
 */
export function prefillBotsComposer(
  container: ParentNode | null | undefined,
  text?: string
): boolean {
  if (!container || typeof container.querySelector !== 'function') return false
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
  if (!textarea) return false
  if (typeof text === 'string' && text.trim().length > 0) {
    const proto = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : undefined
    if (setter) {
      setter.call(textarea, text)
    } else {
      textarea.value = text
    }
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    textarea.dispatchEvent(new Event('change', { bubbles: true }))
  }
  textarea.focus()
  return true
}

function readStoredMoreOpen(): boolean {
  try {
    return window.localStorage?.getItem(MORE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function writeStoredMoreOpen(open: boolean): void {
  try {
    window.localStorage?.setItem(MORE_STORAGE_KEY, open ? '1' : '0')
  } catch {
    // Ignore storage errors
  }
}

function buildCalibrationTileSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '5')
  rect.setAttribute('y', '4')
  rect.setAttribute('width', '14')
  rect.setAttribute('height', '17')
  rect.setAttribute('rx', '2.5')
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M9 4.5h6')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'm9 12.5 2 2 4-4.5')
  svg.append(rect, p1, p2)
  return svg
}

function buildZhiyuTileSvg(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')

  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '3')
  rect.setAttribute('y', '7')
  rect.setAttribute('width', '18')
  rect.setAttribute('height', '13')
  rect.setAttribute('rx', '2.5')
  const p1 = document.createElementNS(ns, 'path')
  p1.setAttribute('d', 'M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2')
  const p2 = document.createElementNS(ns, 'path')
  p2.setAttribute('d', 'M3 12.5h18')
  svg.append(rect, p1, p2)
  return svg
}

function buildPlatformBadgeSvg(badgeText: string, fontSize: number): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '15')
  svg.setAttribute('height', '15')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')

  const rect = document.createElementNS(ns, 'rect')
  rect.setAttribute('x', '3')
  rect.setAttribute('y', '3')
  rect.setAttribute('width', '18')
  rect.setAttribute('height', '18')
  rect.setAttribute('rx', '4.5')
  rect.setAttribute('stroke', 'currentColor')
  rect.setAttribute('stroke-width', '1.7')

  const text = document.createElementNS(ns, 'text')
  text.setAttribute('x', '12')
  text.setAttribute('y', '12.6')
  text.setAttribute('text-anchor', 'middle')
  text.setAttribute('dominant-baseline', 'central')
  text.setAttribute('fill', 'currentColor')
  text.setAttribute('font-size', String(fontSize))
  text.setAttribute('font-weight', '650')
  text.setAttribute('font-family', 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif')
  text.textContent = badgeText
  svg.append(rect, text)
  return svg
}

function buildTileIcon(spec: SuiteTileSpec): SVGSVGElement {
  if (spec.view === 'calibration') return buildCalibrationTileSvg()
  if (spec.view === 'zhiyu') return buildZhiyuTileSvg()
  return buildPlatformBadgeSvg(spec.badgeText ?? spec.label.slice(0, 1), spec.badgeFontSize ?? 10.5)
}

function buildChevronSvg(expanded: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', expanded ? 'm18 15-6-6-6 6' : 'm6 9 6 6 6-6')
  svg.append(path)
  return svg
}

export interface OverlayViewState {
  activeView: EmbeddedRecruitingView
  zhiyuBatchId: string | null
  zhiyuBatchNonce?: number
  zhiyuOrigin?: string
  enableCommission?: boolean
  enableBeisen?: boolean
  beisenTargetSubView?: 'web' | 'phone' | null
  beisenSubViewNonce?: number
  disabledPlatforms?: readonly PlatformId[]
}

export type KeepAliveEmbeddedView = Exclude<EmbeddedRecruitingView, 'none'>

const KEEP_ALIVE_PLATFORM_VIEWS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']

/**
 * Applies non-collapsing visibility to the BotsPanel recruiting overlay host container.
 *
 * CRITICAL: Never switches the host container to `display: none` because doing so collapses
 * mounted Electron `<webview>` guests to 0x0, causing SPAs (iTalent / BOSS / Liepin) to reflow,
 * lose scroll positions, or reset open modals when switching back to Bot chat.
 */
export function applyOverlayHostVisibility(overlay: HTMLElement, isOpen: boolean): void {
  overlay.style.display = 'flex'
  overlay.style.visibility = isOpen ? 'visible' : 'hidden'
  overlay.style.pointerEvents = isOpen ? 'auto' : 'none'
  overlay.style.zIndex = isOpen ? '30' : '-1'
  overlay.setAttribute('aria-hidden', isOpen ? 'false' : 'true')
  overlay.setAttribute('data-overlay-open', isOpen ? 'true' : 'false')
  if (isOpen) {
    overlay.removeAttribute('inert')
  } else {
    overlay.setAttribute('inert', '')
  }
}

/**
 * Keeps the IncidentReportModal portal host strictly out of `[data-dsh-bots-panel]`'s
 * horizontal flex flow.
 *
 * CRITICAL: `.dsh-recruiting-root` applies `width: 100%; height: 100%; display: flex` and
 * `background-color: var(--bg-canvas)`. Mounting `modalHost` in normal flex flow inside
 * `[data-dsh-bots-panel]` collapses `contentPane` (`flex: 1; min-width: 0`) to `0px` width,
 * squishing native views (`任务`, `需求`, `动态`, etc.) to 1-character vertical columns even
 * after the modal closes.
 */
export function applyIncidentModalHostVisibility(modalHost: HTMLElement, isOpen: boolean): void {
  modalHost.style.position = 'fixed'
  modalHost.style.inset = '0'
  modalHost.style.zIndex = '60'
  modalHost.style.backgroundColor = 'transparent'
  modalHost.style.display = isOpen ? 'flex' : 'none'
  modalHost.style.pointerEvents = isOpen ? 'auto' : 'none'
  modalHost.setAttribute('aria-hidden', isOpen ? 'false' : 'true')
  modalHost.setAttribute('data-modal-open', isOpen ? 'true' : 'false')
  if (isOpen) {
    modalHost.removeAttribute('inert')
  } else {
    modalHost.setAttribute('inert', '')
  }
}

export function EmbeddedRecruitingSuiteOverlay({
  apiClient,
  browserBridge,
  subscribe,
  onOpenZhiyuBatch,
  onFocusAiChat,
  onOpenBotChat,
  onZhiyuAuthChanged,
  onChannelStatusChanged,
  onBeisenStatusChanged,
  onCommissionStatusChanged,
  onNavigateFromGuide,
  onCloseGuide,
  onGuideReadinessLoaded
}: {
  apiClient: RecruitingApiClient
  browserBridge: DesktopBrowserBridge | null
  subscribe: (listener: (state: OverlayViewState) => void) => () => void
  onOpenZhiyuBatch: (batchId: string) => void
  onFocusAiChat: (prefillText?: string) => void
  onOpenBotChat?: (handle: string, prefillText?: string) => void
  onZhiyuAuthChanged: (authenticated: boolean) => void
  onChannelStatusChanged?: (status: ChannelSessionStatus) => void
  onBeisenStatusChanged: (payload: BeisenStatusSsePayload) => void
  onCommissionStatusChanged?: (status: CommissionStatusResponse) => void
  onNavigateFromGuide?: (target: GuideNavigationTarget) => boolean | void
  onCloseGuide?: () => void
  onGuideReadinessLoaded?: (readiness: RecruitingGuideReadinessResponse) => void
}) {
  const [state, setState] = useState<OverlayViewState>({
    activeView: 'none',
    zhiyuBatchId: null,
    zhiyuBatchNonce: 0
  })
  const [openedViews, setOpenedViews] = useState<ReadonlySet<KeepAliveEmbeddedView>>(
    () => new Set<KeepAliveEmbeddedView>()
  )

  useEffect(() => {
    return subscribe((next) => {
      setState(next)
      if (next.activeView !== 'none') {
        const openedView = next.activeView
        setOpenedViews((prev) => {
          if (prev.has(openedView)) return prev
          const updated = new Set(prev)
          updated.add(openedView)
          return updated
        })
      }
    })
  }, [subscribe])

  const active = state.activeView
  const disabledPlatformSet = new Set<PlatformId>(
    normalizeDisabledPlatforms(state.disabledPlatforms)
  )

  const renderKeepAliveLayer = (view: KeepAliveEmbeddedView, child: ReturnType<typeof createElement>) => {
    if (!openedViews.has(view)) return null
    const isPaneActive = active === view
    return createElement(
      'div',
      {
        key: view,
        'data-keepalive-view': view,
        'data-keepalive-active': isPaneActive ? 'true' : 'false',
        'aria-hidden': isPaneActive ? false : true,
        inert: !isPaneActive,
        style: {
          position: 'absolute',
          inset: 0,
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          height: '100%',
          overflow: 'hidden',
          visibility: isPaneActive ? 'visible' : 'hidden',
          pointerEvents: isPaneActive ? 'auto' : 'none',
          zIndex: isPaneActive ? 2 : 0
        }
      },
      child
    )
  }

  return createElement(
    'div',
    {
      className: 'h-full w-full overflow-hidden',
      'data-testid': 'embedded-recruiting-suite-overlay',
      style: {
        position: 'relative',
        width: '100%',
        height: '100%',
        overflow: 'hidden'
      }
    },
    renderKeepAliveLayer(
      'calibration',
      createElement(RecruitingReviewTab, {
        apiClient,
        isActive: active === 'calibration',
        onOpenZhiyuBatch,
        onFocusAiChat
      })
    ),
    renderKeepAliveLayer(
      'zhiyu',
      createElement(ZhiyuPlatformTab, {
        apiClient,
        browserBridge,
        origin: state.zhiyuOrigin,
        isActive: active === 'zhiyu',
        targetBatchId: state.zhiyuBatchId,
        targetBatchNonce: state.zhiyuBatchNonce,
        onAuthStatusChanged: (st) => onZhiyuAuthChanged(st.authenticated)
      })
    ),
    ...KEEP_ALIVE_PLATFORM_VIEWS.filter((platform) => !disabledPlatformSet.has(platform)).map(
      (platform) =>
        renderKeepAliveLayer(
          platform,
          createElement(ChannelBrowserTab, {
            apiClient,
            browserBridge,
            isActive: active === platform,
            singlePlatform: platform,
            onChannelStatusChanged,
            onOpenBotChat
          })
        )
    ),
    state.enableBeisen !== false
      ? renderKeepAliveLayer(
          'beisen',
          createElement(BeisenBrowserTab, {
            apiClient,
            browserBridge,
            isActive: active === 'beisen',
            targetSubView: state.beisenTargetSubView ?? null,
            targetSubViewNonce: state.beisenSubViewNonce ?? 0,
            onBeisenStatusChanged
          })
        )
      : null,
    state.enableCommission !== false
      ? renderKeepAliveLayer(
          'commission',
          createElement(CommissionPlatformTab, {
            apiClient,
            browserBridge,
            isActive: active === 'commission',
            onStatusChanged: onCommissionStatusChanged
          })
        )
      : null,
    renderKeepAliveLayer(
      'guide',
      createElement(RecruitingUserGuideView, {
        apiClient,
        isActive: active === 'guide',
        disabledPlatforms: state.disabledPlatforms,
        enableBeisen: state.enableBeisen,
        onNavigate: onNavigateFromGuide ?? (() => undefined),
        onClose: onCloseGuide ?? (() => undefined),
        onReadinessLoaded: onGuideReadinessLoaded
      })
    )
  )
}

export interface BotsPanelCalibrationBridgeOptions {
  apiClient: RecruitingApiClient
  getBrowserBridge?: () => DesktopBrowserBridge | null
  onOpenZhiyuBatch: (batchId: string) => void
  onEmbeddedAvailabilityChange: (embeddedAvailable: boolean) => void
  fetchImpl?: typeof globalThis.fetch
  mountRoot?: ParentNode
}

/**
 * Non-invasive bridge (Plan A): embeds the entire Recruiting Suite (Calibration Studio + Zhiyu +
 * 4 channel browsers) directly inside `@kadaliao/dsh-bots`'s `BotsPanel` with ZERO forks or
 * patches to `@kadaliao/dsh-bots`.
 *
 * - Primary bottom-left 2×4 grid: `需求`, `任务`, `校准台`, `知遇`, `猎聘`, `BOSS`, `智联`, `51job`.
 * - Low-frequency native tiles (`动态`, `用量`, `团队记忆`, `应用`, `团队模板`) fold neatly under a
 *   collapsible「更多管理」toggle in-place (CSS only; zero React DOM mutations).
 * - Automatically collapses all 6 standalone outer left-sidebar recruiting icons while active, and
 *   restores them immediately if `@kadaliao/dsh-bots` is absent or changes DOM structure.
 */
export function installBotsPanelCalibrationBridge(
  options: BotsPanelCalibrationBridgeOptions
): () => void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return () => undefined
  }

  const rootNode: ParentNode = options.mountRoot ?? document.body
  const fetchFn = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)
  let disposed = false
  let incompatibleDetected = false
  let lastNotifiedEmbedded: boolean | null = null

  const notifyAvailability = (available: boolean) => {
    if (disposed) return
    if (lastNotifiedEmbedded === available) return
    lastNotifiedEmbedded = available
    options.onEmbeddedAvailabilityChange(available)
  }

  let mountedPanel: HTMLElement | null = null
  let mountedRail: HTMLElement | null = null
  let mountedNav: HTMLElement | null = null
  let mountedContentPane: HTMLElement | null = null
  const tileButtons = new Map<SuiteTileView, HTMLButtonElement>()
  const dotSpans = new Map<Exclude<SuiteTileView, 'calibration'>, HTMLSpanElement>()
  let calibrationBadgeSpan: HTMLSpanElement | null = null
  let moreToggleButton: HTMLButtonElement | null = null
  let moreToggleLabel: HTMLSpanElement | null = null
  let moreToggleChevron: HTMLSpanElement | null = null
  let lastRenderedMoreExpanded: boolean | null = null
  let summaryHeaderButton: HTMLButtonElement | null = null
  let summaryHeaderDot: HTMLSpanElement | null = null
  let summaryHeaderLabel: HTMLSpanElement | null = null
  let summarySettingRow: HTMLDivElement | null = null
  let summarySettingButton: HTMLButtonElement | null = null
  let blockerNotifySettingRow: HTMLDivElement | null = null
  let blockerNotifySettingButton: HTMLButtonElement | null = null
  let blockerBannerEl: HTMLDivElement | null = null
  let zpBlockerBadgeSpan: HTMLSpanElement | null = null
  let dispatcherSummaryOnly = true
  let blockerDesktopNotify = true
  let blockerNotifySaving = false
  let summarySaving = false
  let summaryPrefLoaded = false
  let summaryLastError: string | null = null
  const activeBlockers = new Map<string, BlockerAlertItem>()
  const desktopNotifiedIds = new Set<string>()
  let cliUpdateButton: HTMLButtonElement | null = null
  let cliUpdating = false
  let cliStatusHint = '更新四平台 CLI'
  let footerSplitContainer: HTMLDivElement | null = null
  let userGuideButton: HTMLButtonElement | null = null
  let userGuideDotSpan: HTMLSpanElement | null = null
  let previousViewBeforeGuide: EmbeddedRecruitingView = 'none'
  let userGuideSeen = readUserGuideSeen()
  let guideReadinessLoaded = false
  let guideLoggedInPlatformCount = 0
  let beisenSubViewNonce = 0
  let incidentReportButton: HTMLButtonElement | null = null
  let incidentModalHost: HTMLDivElement | null = null
  let incidentModalRoot: Root | null = null
  let incidentModalOpen = false
  let commissionHeaderButton: HTMLButtonElement | null = null
  let commissionPlatformDot: HTMLSpanElement | null = null
  let commissionHorizonDot: HTMLSpanElement | null = null
  let commissionHeaderBadge: HTMLSpanElement | null = null
  let commissionConnectionsHost: HTMLDivElement | null = null
  let commissionConnectionsRoot: Root | null = null
  let mobileRelaySettingsHost: HTMLDivElement | null = null
  let mobileRelaySettingsRoot: Root | null = null
  let commissionTemplateButton: HTMLButtonElement | null = null
  let commissionTemplateCreating = false
  let commissionStatusCache: CommissionStatusResponse | null = null
  let commissionStatusLoadedOnce = false
  let commissionStatusLastError: string | null = null
  let commissionStatusFetching = false
  let commissionStatusLoadedAt = 0
  let lastFocusRefreshAt = 0
  let beisenHeaderButton: HTMLButtonElement | null = null
  let beisenOpenApiDot: HTMLSpanElement | null = null
  let beisenPersonalWebDot: HTMLSpanElement | null = null
  let beisenConnectionsHost: HTMLDivElement | null = null
  let beisenConnectionsRoot: Root | null = null
  let beisenStatusCache: BeisenDualStatusResponse | null = null
  let beisenPersonalWebCache: BeisenPersonalWebStatus | null = null
  let beisenOpenApiConfigured: boolean | null = null
  let beisenTransportMode: BeisenOpenApiMode | undefined = undefined
  let beisenOpenApiHealth: BeisenOpenApiHealthState | undefined = undefined
  let beisenOpenApiHealthDetail: BeisenOpenApiHealthDetail | undefined = undefined
  let beisenProxyUserName: string | null | undefined = undefined
  let beisenOpenApiLastErrorSummary: string | null = null
  let beisenStatusFetching = false
  let beisenStatusLoadedAt = 0
  let moreExpanded = readStoredMoreOpen()
  let overlayDiv: HTMLDivElement | null = null
  let reactRoot: Root | null = null
  let railClickListener: ((ev: Event) => void) | null = null

  let zhiyuBatchNonce = 0
  let overlayState: OverlayViewState = { activeView: 'none', zhiyuBatchId: null, zhiyuBatchNonce: 0 }
  const overlayListeners = new Set<(state: OverlayViewState) => void>()

  let uncalibratedCount = 0
  let totalCandidateCount = 0
  let zhiyuAuthenticated: boolean | null = null
  let disabledPlatformsList: PlatformId[] = []
  let tenantZhiyuOrigin: string | undefined = undefined
  let enableCommissionFeature = true
  let enableBeisenFeature = true
  const channelTones = new Map<PlatformId, PlatformDotTone>()
  const channelSlotCache = createChannelSlotCacheState()
  const channelSlotStatuses = channelSlotCache.statusesByPlatform
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let sseSource: EventSource | null = null

  const emitOverlayState = () => {
    for (const listener of overlayListeners) {
      listener(overlayState)
    }
  }

  const applyDisabledPlatformsVisibility = (nextRaw?: readonly PlatformId[] | null) => {
    if (nextRaw !== undefined) {
      const normalized = normalizeDisabledPlatforms(nextRaw)
      const prevKey = disabledPlatformsList.join(',')
      const nextKey = normalized.join(',')
      disabledPlatformsList = normalized
      if (prevKey !== nextKey) {
        overlayState = {
          ...overlayState,
          disabledPlatforms: [...disabledPlatformsList]
        }
        emitOverlayState()
      }
    }
    const disabledSet = new Set<PlatformId>(disabledPlatformsList)
    for (const plat of KEEP_ALIVE_PLATFORM_VIEWS) {
      const btn = tileButtons.get(plat)
      if (!btn) continue
      const isDisabled = disabledSet.has(plat)
      btn.style.display = isDisabled ? 'none' : ''
      btn.hidden = isDisabled
      if (isDisabled) {
        btn.setAttribute('data-platform-disabled', 'true')
        btn.setAttribute('aria-hidden', 'true')
      } else {
        btn.removeAttribute('data-platform-disabled')
        btn.removeAttribute('aria-hidden')
      }
    }
    if (isKnownPlatformId(overlayState.activeView) && disabledSet.has(overlayState.activeView)) {
      setActiveView('none')
    }
    const applyFeatureTile = (view: 'commission' | 'beisen', enabled: boolean) => {
      const btn = tileButtons.get(view)
      if (btn) {
        btn.style.display = enabled ? '' : 'none'
        btn.hidden = !enabled
        if (enabled) {
          btn.removeAttribute('data-feature-disabled')
          btn.removeAttribute('aria-hidden')
        } else {
          btn.setAttribute('data-feature-disabled', 'true')
          btn.setAttribute('aria-hidden', 'true')
        }
      }
      if (!enabled && overlayState.activeView === view) {
        setActiveView('none')
      }
    }
    applyFeatureTile('commission', enableCommissionFeature)
    applyFeatureTile('beisen', enableBeisenFeature)
  }

  const updateMoreToggleUi = () => {
    if (!moreToggleButton || !mountedNav) return
    const foldedCount = applyCollapsibleBotsNavLayout(mountedNav, moreExpanded)
    const nextDisplay = foldedCount > 0 ? 'flex' : 'none'
    if (moreToggleButton.style.display !== nextDisplay) {
      moreToggleButton.style.display = nextDisplay
    }
    const nextExpandedAttr = moreExpanded ? 'true' : 'false'
    if (moreToggleButton.getAttribute('aria-expanded') !== nextExpandedAttr) {
      moreToggleButton.setAttribute('aria-expanded', nextExpandedAttr)
    }

    // Never call replaceChildren() unconditionally inside MutationObserver scans —
    // replacing children on every animation frame triggers an infinite 60fps DOM loop
    // that detaches mousedown targets before mouseup and swallows clicks in Chromium.
    if (!moreToggleLabel || !moreToggleChevron || moreToggleLabel.parentElement !== moreToggleButton) {
      moreToggleButton.replaceChildren()
      const label = document.createElement('span')
      label.style.flex = '1'
      label.style.minWidth = '0'
      label.style.overflow = 'hidden'
      label.style.textOverflow = 'ellipsis'
      label.style.whiteSpace = 'nowrap'
      label.style.textAlign = 'left'

      const chev = document.createElement('span')
      chev.style.display = 'inline-flex'
      chev.style.flex = 'none'
      chev.style.opacity = '0.75'

      moreToggleButton.append(label, chev)
      moreToggleLabel = label
      moreToggleChevron = chev
      lastRenderedMoreExpanded = null
    }

    if (lastRenderedMoreExpanded !== moreExpanded) {
      moreToggleLabel.textContent = moreExpanded
        ? '收起管理入口'
        : '更多管理（动态 · 用量 · 记忆 · 应用 · 模板）'
      moreToggleChevron.replaceChildren(buildChevronSvg(moreExpanded))
      lastRenderedMoreExpanded = moreExpanded
    }

    if (cliUpdateButton) {
      const nextCliDisplay = moreExpanded ? 'flex' : 'none'
      if (cliUpdateButton.style.display !== nextCliDisplay) {
        cliUpdateButton.style.display = nextCliDisplay
      }
    }
  }

  const renderAllSummaryToggles = () => {
    const baseTooltip = dispatcherSummaryOnly
      ? '已开启：专员完成任务只向 @zp 汇报，不直接弹出专员气泡，全部由「招聘总控 @zp」统一总结回复（点击切换，下一条消息立即生效）'
      : '已关闭：单专员任务完成后由对应专员直接回复在对话里（点击开启「总控统一回复」，下一条消息立即生效）'
    const tooltip = summaryLastError ? `上次切换失败：${summaryLastError} · ${baseTooltip}` : baseTooltip
    const checkedAttr = dispatcherSummaryOnly ? 'true' : 'false'

    if (summaryHeaderButton && summaryHeaderDot && summaryHeaderLabel) {
      if (summaryHeaderButton.getAttribute('aria-checked') !== checkedAttr) {
        summaryHeaderButton.setAttribute('aria-checked', checkedAttr)
      }
      if (summaryHeaderButton.getAttribute('data-summary-only') !== checkedAttr) {
        summaryHeaderButton.setAttribute('data-summary-only', checkedAttr)
      }
      summaryHeaderButton.disabled = summarySaving
      if (summaryHeaderButton.title !== tooltip) {
        summaryHeaderButton.title = tooltip
      }
      summaryHeaderButton.style.background = dispatcherSummaryOnly
        ? 'rgba(48, 164, 108, 0.14)'
        : 'rgba(138, 144, 155, 0.12)'
      summaryHeaderButton.style.border = dispatcherSummaryOnly
        ? '1px solid rgba(48, 164, 108, 0.36)'
        : '1px solid rgba(138, 144, 155, 0.28)'
      summaryHeaderButton.style.color = dispatcherSummaryOnly
        ? '#30a46c'
        : 'var(--dshb-muted, #8a909b)'
      summaryHeaderDot.style.background = dispatcherSummaryOnly
        ? '#30a46c'
        : 'var(--dshb-muted, #8a909b)'
      const nextHeaderLabel = summarySaving
        ? '保存中…'
        : dispatcherSummaryOnly
          ? '总控统一回复：开'
          : '总控统一回复：关'
      if (summaryHeaderLabel.textContent !== nextHeaderLabel) {
        summaryHeaderLabel.textContent = nextHeaderLabel
      }
    }

    if (summarySettingButton) {
      if (summarySettingButton.getAttribute('aria-checked') !== checkedAttr) {
        summarySettingButton.setAttribute('aria-checked', checkedAttr)
      }
      if (summarySettingButton.getAttribute('data-summary-only') !== checkedAttr) {
        summarySettingButton.setAttribute('data-summary-only', checkedAttr)
      }
      summarySettingButton.disabled = summarySaving
      if (summarySettingButton.title !== tooltip) {
        summarySettingButton.title = tooltip
      }
      const nextSettingLabel = summarySaving
        ? '保存中…'
        : dispatcherSummaryOnly
          ? '已开启'
          : '已关闭'
      if (summarySettingButton.textContent !== nextSettingLabel) {
        summarySettingButton.textContent = nextSettingLabel
      }
      if (dispatcherSummaryOnly) {
        summarySettingButton.style.background = 'rgba(48, 164, 108, 0.16)'
        summarySettingButton.style.color = '#30a46c'
        summarySettingButton.style.border = '1px solid rgba(48, 164, 108, 0.36)'
      } else {
        summarySettingButton.style.background = 'rgba(138, 144, 155, 0.14)'
        summarySettingButton.style.color = 'var(--dshb-muted, #8a909b)'
        summarySettingButton.style.border = '1px solid rgba(138, 144, 155, 0.28)'
      }
    }
  }

  const refreshSummaryPref = () => {
    if (!options.apiClient.getPreferences) return
    void options.apiClient
      .getPreferences()
      .then((prefs) => {
        if (disposed || summarySaving) return
        if (typeof prefs?.dispatcherSummaryOnly === 'boolean') {
          dispatcherSummaryOnly = prefs.dispatcherSummaryOnly
          summaryPrefLoaded = true
          renderAllSummaryToggles()
        }
        if (typeof prefs?.blockerDesktopNotify === 'boolean' && !blockerNotifySaving) {
          blockerDesktopNotify = prefs.blockerDesktopNotify
          renderBlockerNotifyToggle()
        }
        if (Array.isArray(prefs?.disabledPlatforms)) {
          applyDisabledPlatformsVisibility(prefs.disabledPlatforms)
          renderBadgeAndDots()
        }
        let tenantOverlayDirty = false
        if (typeof prefs?.zhiyuOrigin === 'string' && prefs.zhiyuOrigin.trim()) {
          const cleanOrigin = prefs.zhiyuOrigin.trim().replace(/\/+$/, '')
          setConfiguredZhiyuOrigin(cleanOrigin)
          if (tenantZhiyuOrigin !== cleanOrigin) {
            tenantZhiyuOrigin = cleanOrigin
            tenantOverlayDirty = true
          }
        }
        if (typeof prefs?.enableCommission === 'boolean' && prefs.enableCommission !== enableCommissionFeature) {
          enableCommissionFeature = prefs.enableCommission
          tenantOverlayDirty = true
        }
        if (typeof prefs?.enableBeisen === 'boolean' && prefs.enableBeisen !== enableBeisenFeature) {
          enableBeisenFeature = prefs.enableBeisen
          tenantOverlayDirty = true
        }
        if (tenantOverlayDirty) {
          overlayState = {
            ...overlayState,
            zhiyuOrigin: tenantZhiyuOrigin,
            enableCommission: enableCommissionFeature,
            enableBeisen: enableBeisenFeature
          }
          emitOverlayState()
          applyDisabledPlatformsVisibility()
          if (!enableCommissionFeature) {
            commissionTemplateButton?.remove()
            commissionTemplateButton = null
            commissionHeaderButton?.remove()
            commissionHeaderButton = null
            unmountCommissionConnectionsPanel()
          }
          if (!enableBeisenFeature) {
            beisenHeaderButton?.remove()
            beisenHeaderButton = null
            unmountBeisenConnectionsPanel()
          }
          renderBadgeAndDots()
        }
      })
      .catch(() => undefined)
  }

  const toggleDispatcherSummaryOnly = () => {
    if (summarySaving) return
    const prev = dispatcherSummaryOnly
    const next = !prev
    dispatcherSummaryOnly = next
    summaryLastError = null
    if (!options.apiClient.updatePreferences) {
      renderAllSummaryToggles()
      return
    }
    summarySaving = true
    renderAllSummaryToggles()
    void options.apiClient
      .updatePreferences({ dispatcherSummaryOnly: next })
      .then((saved) => {
        if (disposed) return
        dispatcherSummaryOnly = Boolean(saved?.dispatcherSummaryOnly)
        summaryPrefLoaded = true
        summaryLastError = null
      })
      .catch((err) => {
        if (disposed) return
        dispatcherSummaryOnly = prev
        summaryLastError = err instanceof Error ? err.message : String(err)
      })
      .finally(() => {
        if (disposed) return
        summarySaving = false
        renderAllSummaryToggles()
      })
  }

  const renderBlockerNotifyToggle = () => {
    if (!blockerNotifySettingButton) return
    const checkedAttr = blockerDesktopNotify ? 'true' : 'false'
    if (blockerNotifySettingButton.getAttribute('aria-checked') !== checkedAttr) {
      blockerNotifySettingButton.setAttribute('aria-checked', checkedAttr)
    }
    blockerNotifySettingButton.disabled = blockerNotifySaving
    const label = blockerNotifySaving ? '保存中…' : blockerDesktopNotify ? '已开启' : '已关闭'
    if (blockerNotifySettingButton.textContent !== label) {
      blockerNotifySettingButton.textContent = label
    }
    if (blockerDesktopNotify) {
      blockerNotifySettingButton.style.background = 'rgba(48, 164, 108, 0.16)'
      blockerNotifySettingButton.style.color = '#30a46c'
      blockerNotifySettingButton.style.border = '1px solid rgba(48, 164, 108, 0.36)'
    } else {
      blockerNotifySettingButton.style.background = 'rgba(138, 144, 155, 0.14)'
      blockerNotifySettingButton.style.color = 'var(--dshb-muted, #8a909b)'
      blockerNotifySettingButton.style.border = '1px solid rgba(138, 144, 155, 0.28)'
    }
  }

  const toggleBlockerDesktopNotify = () => {
    if (blockerNotifySaving) return
    const prev = blockerDesktopNotify
    const next = !prev
    blockerDesktopNotify = next
    if (!options.apiClient.updatePreferences) {
      renderBlockerNotifyToggle()
      return
    }
    blockerNotifySaving = true
    renderBlockerNotifyToggle()
    void options.apiClient
      .updatePreferences({ blockerDesktopNotify: next })
      .then((saved) => {
        if (disposed) return
        blockerDesktopNotify = saved?.blockerDesktopNotify !== false
      })
      .catch(() => {
        if (disposed) return
        blockerDesktopNotify = prev
      })
      .finally(() => {
        if (disposed) return
        blockerNotifySaving = false
        renderBlockerNotifyToggle()
      })
  }

  const isWindowFocusedAndVisible = (): boolean => {
    if (typeof document === 'undefined') return true
    if (document.visibilityState === 'hidden') return false
    if (typeof document.hasFocus === 'function' && !document.hasFocus()) return false
    return true
  }

  const isUserActivelyViewingZpChat = (): boolean => {
    if (!isWindowFocusedAndVisible()) return false
    if (overlayState.activeView !== 'none') return false
    const primaryBtn = findPrimaryBotRow(mountedRail)
    return Boolean(primaryBtn && primaryBtn.getAttribute('data-active') === 'true')
  }

  const listUnackedBlockers = (): BlockerAlertItem[] =>
    [...activeBlockers.values()]
      .filter((item) => !item.resolvedAt && !item.acknowledgedAt)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))

  const acknowledgeAllBlockers = () => {
    const at = new Date().toISOString()
    let changed = false
    for (const item of activeBlockers.values()) {
      if (!item.resolvedAt && !item.acknowledgedAt) {
        item.acknowledgedAt = at
        changed = true
      }
    }
    if (changed) {
      renderBlockerAlertsUi()
      void options.apiClient.ackBlockers?.({ all: true }).catch(() => undefined)
    }
  }

  const triggerUnfocusedDesktopNotification = (alert: BlockerAlertItem) => {
    if (!blockerDesktopNotify) return
    if (isWindowFocusedAndVisible()) return
    if (desktopNotifiedIds.has(alert.alertId)) return
    const NotifCtor =
      typeof window !== 'undefined'
        ? (window as unknown as { Notification?: typeof Notification }).Notification
        : undefined
    if (typeof NotifCtor !== 'function') return
    desktopNotifiedIds.add(alert.alertId)
    if (desktopNotifiedIds.size > 200) {
      const oldest = desktopNotifiedIds.values().next().value
      if (oldest) desktopNotifiedIds.delete(oldest)
    }
    const spawn = () => {
      try {
        const notif = new NotifCtor('招聘总控 @zp 发来需处理提醒', {
          body: `${alert.title} — 点击查看并处理`,
          tag: alert.fingerprint
        })
        notif.onclick = () => {
          try {
            window.focus?.()
          } catch {
            // Ignore window focus restrictions
          }
          acknowledgeAllBlockers()
          handleReturnToBotChat()
        }
      } catch {
        // Silent downgrade to in-panel banner + red badge
      }
    }
    try {
      if (NotifCtor.permission === 'granted') {
        spawn()
      } else if (NotifCtor.permission === 'default' && typeof NotifCtor.requestPermission === 'function') {
        void Promise.resolve(NotifCtor.requestPermission())
          .then((perm) => {
            if (!disposed && perm === 'granted' && !isWindowFocusedAndVisible()) {
              spawn()
            }
          })
          .catch(() => undefined)
      }
    } catch {
      // Silent downgrade
    }
  }

  const TARGET_VIEW_LABELS: Record<Exclude<EmbeddedRecruitingView, 'none'>, string> = {
    guide: '使用指南',
    calibration: '校准台',
    zhiyu: '知遇',
    liepin: '猎聘',
    boss: 'BOSS',
    zhilian: '智联',
    '51job': '51job',
    beisen: '北森',
    commission: '提成'
  }

  const renderBlockerAlertsUi = () => {
    const unacked = listUnackedBlockers()
    const viewingZp = isUserActivelyViewingZpChat()
    const hasUiFallback = unacked.some((item) => item.zpDeliveryMode === 'ui_fallback_only')

    // 1. Left rail @zp row unread red badge
    const primaryBtn = findPrimaryBotRow(mountedRail)
    if (primaryBtn && unacked.length > 0 && !viewingZp) {
      if (!zpBlockerBadgeSpan || zpBlockerBadgeSpan.parentElement !== primaryBtn) {
        zpBlockerBadgeSpan?.remove()
        const badge = document.createElement('span')
        badge.setAttribute(BOTS_ZP_BLOCKER_BADGE_ATTR, 'true')
        badge.style.flex = 'none'
        badge.style.display = 'inline-flex'
        badge.style.alignItems = 'center'
        badge.style.justifyContent = 'center'
        badge.style.minWidth = '18px'
        badge.style.height = '18px'
        badge.style.padding = '0 5px'
        badge.style.borderRadius = '999px'
        badge.style.background = '#e5484d'
        badge.style.color = '#ffffff'
        badge.style.fontSize = '10.5px'
        badge.style.fontWeight = '700'
        badge.style.lineHeight = '1'
        badge.style.marginLeft = 'auto'
        badge.style.boxShadow = '0 0 0 2px rgba(229, 72, 77, 0.22)'
        primaryBtn.append(badge)
        zpBlockerBadgeSpan = badge
      }
      const badgeText = unacked.length > 9 ? '9+' : String(unacked.length)
      if (zpBlockerBadgeSpan.textContent !== badgeText) {
        zpBlockerBadgeSpan.textContent = badgeText
      }
      zpBlockerBadgeSpan.title = `招聘总控 @zp 有 ${unacked.length} 条需处理提醒`
    } else if (zpBlockerBadgeSpan) {
      zpBlockerBadgeSpan.remove()
      zpBlockerBadgeSpan = null
    }

    // 2. Non-intrusive top sticky banner inside mountedContentPane (zIndex: 45 > overlay zIndex: 30)
    // Owner subtraction: NEVER overlay alert/blocker banners on recruiting platform embedded views (BOSS/智联/猎聘/51job)
    const isViewingChannelPlatform = isKnownPlatformId(overlayState.activeView)
    const shouldShowBanner = Boolean(
      mountedContentPane &&
        unacked.length > 0 &&
        !isViewingChannelPlatform &&
        (!viewingZp || hasUiFallback)
    )
    if (!shouldShowBanner) {
      if (blockerBannerEl) {
        blockerBannerEl.remove()
        blockerBannerEl = null
      }
      return
    }
    const contentPane = mountedContentPane!
    const topAlert = unacked[0]
    if (!blockerBannerEl || blockerBannerEl.parentElement !== contentPane) {
      blockerBannerEl?.remove()
      const banner = document.createElement('div')
      banner.setAttribute(BOTS_BLOCKER_BANNER_ATTR, 'true')
      banner.setAttribute('role', 'status')
      banner.style.position = 'absolute'
      banner.style.top = '10px'
      banner.style.left = '16px'
      banner.style.right = '16px'
      banner.style.zIndex = '45'
      banner.style.display = 'flex'
      banner.style.alignItems = 'center'
      banner.style.gap = '10px'
      banner.style.padding = '8px 12px'
      banner.style.borderRadius = '10px'
      banner.style.background = 'var(--dshb-layer1, #1f1b18)'
      banner.style.border = '1px solid rgba(229, 72, 77, 0.55)'
      banner.style.boxShadow = '0 6px 20px rgba(0, 0, 0, 0.22)'
      banner.style.color = 'var(--dshb-primary, #f5f5f7)'
      banner.style.fontSize = '12.5px'
      banner.style.lineHeight = '1.4'
      banner.style.setProperty('-webkit-app-region', 'no-drag')
      contentPane.append(banner)
      blockerBannerEl = banner
    }

    const digest = `${topAlert.alertId}:${unacked.length}:${topAlert.title}:${topAlert.targetView ?? ''}`
    if (blockerBannerEl.getAttribute('data-alert-digest') === digest) {
      return
    }
    blockerBannerEl.setAttribute('data-alert-digest', digest)
    while (blockerBannerEl.firstChild) {
      blockerBannerEl.removeChild(blockerBannerEl.firstChild)
    }

    const dot = document.createElement('span')
    dot.style.width = '8px'
    dot.style.height = '8px'
    dot.style.borderRadius = '999px'
    dot.style.background = '#e5484d'
    dot.style.flex = 'none'

    const textWrap = document.createElement('div')
    textWrap.style.flex = '1'
    textWrap.style.minWidth = '0'
    textWrap.style.overflow = 'hidden'
    textWrap.style.textOverflow = 'ellipsis'
    textWrap.style.whiteSpace = 'nowrap'
    const countSuffix = unacked.length > 1 ? `（共 ${unacked.length} 条）` : ''
    textWrap.textContent = `招聘总控 @zp 发来需处理提醒：${topAlert.title}${countSuffix}`
    textWrap.title = `${topAlert.summary}\n${topAlert.recommendedAction}`

    const goZpBtn = document.createElement('button')
    goZpBtn.type = 'button'
    goZpBtn.setAttribute('data-dsh-bots-recruiting-blocker-open-zp', 'true')
    goZpBtn.textContent = '查看 @zp'
    goZpBtn.style.flex = 'none'
    goZpBtn.style.padding = '4px 10px'
    goZpBtn.style.borderRadius = '6px'
    goZpBtn.style.border = 'none'
    goZpBtn.style.background = '#e5484d'
    goZpBtn.style.color = '#ffffff'
    goZpBtn.style.fontSize = '11.5px'
    goZpBtn.style.fontWeight = '600'
    goZpBtn.style.cursor = 'pointer'
    goZpBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      acknowledgeAllBlockers()
      handleReturnToBotChat()
    })

    blockerBannerEl.append(dot, textWrap, goZpBtn)

    if (
      topAlert.targetView &&
      topAlert.targetView !== overlayState.activeView &&
      topAlert.targetView in TARGET_VIEW_LABELS
    ) {
      const targetView = topAlert.targetView
      const jumpBtn = document.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.setAttribute('data-dsh-bots-recruiting-blocker-jump-view', targetView)
      jumpBtn.textContent = `去 ${TARGET_VIEW_LABELS[targetView]} 处理`
      jumpBtn.style.flex = 'none'
      jumpBtn.style.padding = '4px 9px'
      jumpBtn.style.borderRadius = '6px'
      jumpBtn.style.border = '1px solid rgba(229, 72, 77, 0.45)'
      jumpBtn.style.background = 'transparent'
      jumpBtn.style.color = 'inherit'
      jumpBtn.style.fontSize = '11.5px'
      jumpBtn.style.fontWeight = '600'
      jumpBtn.style.cursor = 'pointer'
      jumpBtn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        setActiveView(targetView)
      })
      blockerBannerEl.append(jumpBtn)
    }

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.setAttribute('data-dsh-bots-recruiting-blocker-dismiss', 'true')
    closeBtn.setAttribute('aria-label', '收起提醒')
    closeBtn.textContent = '×'
    closeBtn.style.flex = 'none'
    closeBtn.style.width = '22px'
    closeBtn.style.height = '22px'
    closeBtn.style.borderRadius = '6px'
    closeBtn.style.border = 'none'
    closeBtn.style.background = 'transparent'
    closeBtn.style.color = 'var(--dshb-muted, #8a909b)'
    closeBtn.style.fontSize = '15px'
    closeBtn.style.lineHeight = '1'
    closeBtn.style.cursor = 'pointer'
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      acknowledgeAllBlockers()
    })
    blockerBannerEl.append(closeBtn)
  }

  const handleIncomingBlockerAlert = (alert: BlockerAlertItem, isInitialHydration = false) => {
    if (!alert || typeof alert.alertId !== 'string' || alert.resolvedAt) return
    const isNew = !activeBlockers.has(alert.alertId)
    activeBlockers.set(alert.alertId, alert)
    if (isUserActivelyViewingZpChat() && alert.zpDeliveryMode !== 'ui_fallback_only') {
      alert.acknowledgedAt = new Date().toISOString()
      void options.apiClient.ackBlockers?.({ alertId: alert.alertId }).catch(() => undefined)
    }
    renderBlockerAlertsUi()
    renderBadgeAndDots()
    if (isNew && !isInitialHydration && !alert.acknowledgedAt) {
      triggerUnfocusedDesktopNotification(alert)
    }
  }

  const handleResolvedBlockerEvent = (payload: { alertId?: string; fingerprint?: string }) => {
    let changed = false
    if (payload.alertId && activeBlockers.delete(payload.alertId)) {
      changed = true
    }
    if (payload.fingerprint) {
      for (const [id, item] of activeBlockers.entries()) {
        if (item.fingerprint === payload.fingerprint) {
          activeBlockers.delete(id)
          changed = true
        }
      }
    }
    if (changed) {
      renderBlockerAlertsUi()
      renderBadgeAndDots()
    }
  }

  /**
   * Mounts a compact, always-visible pill switch directly in `@zp` (primary dispatcher) header
   * tablist bar (right-aligned, 0 clicks to find) — zero React conflict with `@kadaliao/dsh-bots`.
   */
  const syncDispatcherHeaderSummaryToggle = (contentPane: HTMLElement | null) => {
    if (!contentPane) {
      summaryHeaderButton?.remove()
      summaryHeaderButton = null
      summaryHeaderDot = null
      summaryHeaderLabel = null
      return
    }
    const detail = contentPane.querySelector<HTMLElement>('[data-dsh-bots-detail]')
    // Primary dispatcher (`@zp`) omits the "Set as dispatcher" button (`data-dsh-bots-primary`)
    const tablist =
      detail && !detail.querySelector('[data-dsh-bots-primary]')
        ? detail.querySelector<HTMLElement>('header nav[role="tablist"]')
        : null
    if (!tablist) {
      summaryHeaderButton?.remove()
      summaryHeaderButton = null
      summaryHeaderDot = null
      summaryHeaderLabel = null
      return
    }
    if (summaryHeaderButton && summaryHeaderButton.parentElement === tablist) {
      return
    }
    summaryHeaderButton?.remove()
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute(BOTS_SUMMARY_TOGGLE_ATTR, 'true')
    btn.setAttribute('role', 'switch')
    btn.style.marginLeft = 'auto'
    btn.style.alignSelf = 'center'
    btn.style.marginBottom = '6px'
    btn.style.display = 'inline-flex'
    btn.style.alignItems = 'center'
    btn.style.gap = '6px'
    btn.style.padding = '3px 10px'
    btn.style.borderRadius = '999px'
    btn.style.fontSize = '11.5px'
    btn.style.fontWeight = '600'
    btn.style.lineHeight = '1.3'
    btn.style.cursor = 'pointer'
    btn.style.whiteSpace = 'nowrap'
    btn.style.flex = 'none'
    btn.style.setProperty('-webkit-app-region', 'no-drag')
    btn.style.transition = 'background 140ms ease, border-color 140ms ease, color 140ms ease'

    const dot = document.createElement('span')
    dot.style.width = '6px'
    dot.style.height = '6px'
    dot.style.borderRadius = '999px'
    dot.style.flex = 'none'
    dot.style.pointerEvents = 'none'

    const txt = document.createElement('span')
    txt.style.pointerEvents = 'none'

    btn.append(dot, txt)
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      toggleDispatcherSummaryOnly()
    })
    tablist.append(btn)
    summaryHeaderButton = btn
    summaryHeaderDot = dot
    summaryHeaderLabel = txt
    renderAllSummaryToggles()
    if (!summaryPrefLoaded) refreshSummaryPref()
  }

  const renderCommissionHeaderPill = () => {
    if (!commissionHeaderButton || !commissionPlatformDot || !commissionHorizonDot) return
    const pTone = resolveCommissionPlatformDotTone(commissionStatusCache, commissionStatusLoadedOnce)
    const hTone = resolveCommissionHorizonDotTone(commissionStatusCache, commissionStatusLoadedOnce)
    commissionPlatformDot.style.background = commissionDotColor(pTone)
    commissionHorizonDot.style.background = commissionDotColor(hTone)
    if (commissionHeaderBadge) {
      const hasUpdate = Boolean(commissionStatusCache?.skill.updateAvailable)
      commissionHeaderBadge.style.display = hasUpdate ? 'inline-flex' : 'none'
      if (hasUpdate && commissionHeaderBadge.textContent !== '技能可更新') {
        commissionHeaderBadge.textContent = '技能可更新'
      }
    }
    const nextTitle = formatCommissionStatusTooltip(commissionStatusCache, {
      forHeader: true,
      lastError: commissionStatusLastError
    })
    if (commissionHeaderButton.title !== nextTitle) {
      commissionHeaderButton.title = nextTitle
    }
  }

  const refreshCommissionStatus = (force = false): Promise<void> => {
    if (!enableCommissionFeature || !options.apiClient.getCommissionStatus || commissionStatusFetching) {
      return Promise.resolve()
    }
    const nowMs = Date.now()
    const throttleMs = commissionStatusCache?.keychainGuard?.blocked ? 60_000 : 12_000
    if (!force && commissionStatusLoadedAt > 0 && nowMs - commissionStatusLoadedAt < throttleMs) {
      return Promise.resolve()
    }
    commissionStatusFetching = true
    // Background/passive refreshes NEVER pass `{ force: true }` so the host reuses its
    // in-memory credential cache and keychain circuit breaker without spawning uv/python3.12.
    return options.apiClient
      .getCommissionStatus(true)
      .then((st) => {
        if (disposed) return
        commissionStatusCache = st
        commissionStatusLoadedOnce = true
        commissionStatusLastError = null
        commissionStatusLoadedAt = Date.now()
        renderCommissionHeaderPill()
        renderBadgeAndDots()
      })
      .catch((err) => {
        if (disposed) return
        commissionStatusLastError = err instanceof Error ? err.message : String(err)
        // Throttle error retries so transient failures never storm the host on focus/poll.
        commissionStatusLoadedAt = Date.now()
        renderCommissionHeaderPill()
        renderBadgeAndDots()
      })
      .finally(() => {
        commissionStatusFetching = false
      })
  }

  const unmountCommissionConnectionsPanel = () => {
    if (commissionConnectionsRoot) {
      try {
        commissionConnectionsRoot.unmount()
      } catch {
        // Ignore teardown errors
      }
      commissionConnectionsRoot = null
    }
    commissionConnectionsHost?.remove()
    commissionConnectionsHost = null
  }

  /**
   * Mounts compact dual status dots (`提成中台` + `Horizon`) in the Commission Bot's header
   * tablist bar (zero clutter on recruiting bots) and mounts `CommissionConnectionsPanel`
   * inside its native「连接」tab (`[data-dsh-bots-connections]`).
   */
  const syncCommissionBotUi = (contentPane: HTMLElement | null) => {
    if (!enableCommissionFeature) {
      commissionHeaderButton?.remove()
      commissionHeaderButton = null
      commissionPlatformDot = null
      commissionHorizonDot = null
      commissionHeaderBadge = null
      unmountCommissionConnectionsPanel()
      return
    }
    const detail = contentPane?.querySelector<HTMLElement>('[data-dsh-bots-detail]') ?? null
    const isCommission = isCommissionBotDetail(detail)
    if (!detail || !isCommission) {
      commissionHeaderButton?.remove()
      commissionHeaderButton = null
      commissionPlatformDot = null
      commissionHorizonDot = null
      commissionHeaderBadge = null
      unmountCommissionConnectionsPanel()
      return
    }

    // 1. Header dual status-dot pill
    const tablist = detail.querySelector<HTMLElement>('header nav[role="tablist"]')
    if (tablist) {
      if (!commissionHeaderButton || commissionHeaderButton.parentElement !== tablist) {
        commissionHeaderButton?.remove()
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.setAttribute(BOTS_COMMISSION_HEADER_ATTR, 'true')
        btn.style.marginLeft = 'auto'
        btn.style.alignSelf = 'center'
        btn.style.marginBottom = '6px'
        btn.style.display = 'inline-flex'
        btn.style.alignItems = 'center'
        btn.style.gap = '10px'
        btn.style.padding = '3px 10px'
        btn.style.borderRadius = '999px'
        btn.style.fontSize = '11.5px'
        btn.style.fontWeight = '600'
        btn.style.lineHeight = '1.3'
        btn.style.cursor = 'pointer'
        btn.style.whiteSpace = 'nowrap'
        btn.style.flex = 'none'
        btn.style.background = 'rgba(16, 185, 129, 0.1)'
        btn.style.border = '1px solid rgba(16, 185, 129, 0.32)'
        btn.style.color = 'var(--dshb-text, #eceff4)'
        btn.style.setProperty('-webkit-app-region', 'no-drag')

        const makeItem = (label: string, attr: string) => {
          const wrap = document.createElement('span')
          wrap.style.display = 'inline-flex'
          wrap.style.alignItems = 'center'
          wrap.style.gap = '5px'
          wrap.style.pointerEvents = 'none'
          const dot = document.createElement('span')
          dot.setAttribute(attr, 'true')
          dot.style.width = '7px'
          dot.style.height = '7px'
          dot.style.borderRadius = '999px'
          dot.style.background = '#8a909b'
          dot.style.display = 'inline-block'
          const txt = document.createElement('span')
          txt.textContent = label
          wrap.append(dot, txt)
          return { wrap, dot }
        }

        const pItem = makeItem('提成中台', 'data-commission-dot-platform')
        const hItem = makeItem('Horizon', 'data-commission-dot-horizon')
        const badge = document.createElement('span')
        badge.setAttribute('data-commission-skill-update-badge', 'true')
        badge.style.display = 'none'
        badge.style.padding = '1px 6px'
        badge.style.borderRadius = '999px'
        badge.style.background = 'rgba(245, 158, 11, 0.2)'
        badge.style.color = '#f59e0b'
        badge.style.fontSize = '10.5px'
        badge.style.fontWeight = '700'
        badge.style.pointerEvents = 'none'

        btn.append(pItem.wrap, hItem.wrap, badge)
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          const connTab = detail.querySelector<HTMLButtonElement>(
            'button[data-dsh-bots-tab="connections"]'
          )
          connTab?.click()
        })
        tablist.append(btn)
        commissionHeaderButton = btn
        commissionPlatformDot = pItem.dot
        commissionHorizonDot = hItem.dot
        commissionHeaderBadge = badge
        renderCommissionHeaderPill()
        void refreshCommissionStatus(true)
      }
    }

    // 2. Native「连接」tab panel injection
    const connContainer = detail.querySelector<HTMLElement>('[data-dsh-bots-connections]')
    if (!connContainer) {
      unmountCommissionConnectionsPanel()
      return
    }
    const innerCol = (connContainer.firstElementChild as HTMLElement | null) ?? connContainer
    if (commissionConnectionsHost && commissionConnectionsHost.parentElement === innerCol) {
      return
    }
    unmountCommissionConnectionsPanel()
    const hostDiv = document.createElement('div')
    hostDiv.setAttribute(BOTS_COMMISSION_CONNECTIONS_ATTR, 'true')
    innerCol.prepend(hostDiv)
    commissionConnectionsHost = hostDiv
    commissionConnectionsRoot = createRoot(hostDiv)
    commissionConnectionsRoot.render(
      createElement(CommissionConnectionsPanel, {
        apiClient: options.apiClient,
        initialStatus: commissionStatusCache,
        onStatusChange: (st) => {
          commissionStatusCache = st
          commissionStatusLoadedOnce = true
          commissionStatusLastError = null
          commissionStatusLoadedAt = Date.now()
          renderCommissionHeaderPill()
          renderBadgeAndDots()
        }
      })
    )
  }

  const applyBeisenFullStatusCache = (st: BeisenDualStatusResponse) => {
    beisenStatusCache = st
    beisenPersonalWebCache = st.personalWeb
    beisenOpenApiConfigured = st.configured
    beisenTransportMode = st.transportMode
    beisenOpenApiHealth = st.openApiHealth
    beisenOpenApiHealthDetail = st.openApiHealthDetail
    beisenProxyUserName = st.proxyUserName
    beisenOpenApiLastErrorSummary = st.openApiLastErrorSummary ?? null
    beisenStatusLoadedAt = Date.now()
  }

  const applyBeisenSsePayloadCache = (payload: BeisenStatusSsePayload) => {
    beisenPersonalWebCache = payload.personalWeb
    beisenOpenApiConfigured = payload.openApiConfigured
    if (payload.transportMode !== undefined) {
      beisenTransportMode = payload.transportMode
    }
    if (payload.openApiHealth !== undefined) {
      beisenOpenApiHealth = payload.openApiHealth
    }
    if (payload.openApiHealthDetail !== undefined) {
      beisenOpenApiHealthDetail = payload.openApiHealthDetail
    }
    if (payload.proxyUserName !== undefined) {
      beisenProxyUserName = payload.proxyUserName
    }
    if (payload.openApiLastErrorSummary !== undefined) {
      beisenOpenApiLastErrorSummary = payload.openApiLastErrorSummary
    }
    if (beisenStatusCache) {
      beisenStatusCache = {
        ...beisenStatusCache,
        configured: payload.openApiConfigured,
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
          : {}),
        personalWeb: payload.personalWeb
      }
    }
  }

  const renderBeisenHeaderPill = () => {
    if (!beisenHeaderButton || !beisenOpenApiDot || !beisenPersonalWebDot) return
    const effectiveStatus =
      beisenStatusCache ??
      (beisenPersonalWebCache || beisenOpenApiConfigured !== null
        ? {
            configured: beisenOpenApiConfigured ?? false,
            registryReady: true,
            transportMode: beisenTransportMode,
            openApiHealth: beisenOpenApiHealth,
            openApiHealthDetail: beisenOpenApiHealthDetail,
            proxyUserName: beisenProxyUserName,
            openApiLastErrorSummary: beisenOpenApiLastErrorSummary,
            personalWeb: beisenPersonalWebCache
          }
        : null)
    const tones = resolveBeisenHeaderDotTones(effectiveStatus)
    const colorOf = (t: BeisenHeaderDotTone) =>
      t === 'green' ? '#10b981' : t === 'amber' ? '#f59e0b' : '#ef4444'
    beisenOpenApiDot.style.background = colorOf(tones.openApi)
    beisenPersonalWebDot.style.background = colorOf(tones.personalWeb)
    const hasOpenApiAlert = tones.openApi === 'red'
    beisenHeaderButton.style.background = hasOpenApiAlert
      ? 'rgba(239, 68, 68, 0.12)'
      : 'rgba(16, 185, 129, 0.1)'
    beisenHeaderButton.style.border = hasOpenApiAlert
      ? '1px solid rgba(239, 68, 68, 0.4)'
      : '1px solid rgba(16, 185, 129, 0.32)'
    const pw = beisenStatusCache?.personalWeb ?? beisenPersonalWebCache
    const openApiLabel = formatBeisenOpenApiStatusLabel(effectiveStatus)
    const personalLabel = pw?.busy
      ? '协议执行中'
      : pw?.state === 'online' && pw.verified
        ? pw.operatorName
          ? `已验明（${pw.operatorName}）`
          : '已验明在线'
        : pw?.state === 'quark_drift'
          ? '签名策略漂移'
          : pw?.state === 'expired'
            ? '登录已过期'
            : '未登录'
    const nextTitle = `北森 OpenAPI：${openApiLabel} ｜ 北森个人登录：${personalLabel}（点击直达「连接」管理页）`
    if (beisenHeaderButton.title !== nextTitle) {
      beisenHeaderButton.title = nextTitle
    }
  }

  const refreshBeisenStatus = (force = false) => {
    if (!enableBeisenFeature || !options.apiClient.getBeisenStatus || beisenStatusFetching) return
    const nowMs = Date.now()
    if (!force && beisenStatusLoadedAt > 0 && nowMs - beisenStatusLoadedAt < 15_000) {
      return
    }
    beisenStatusFetching = true
    void options.apiClient
      .getBeisenStatus(false)
      .then((st) => {
        if (disposed) return
        applyBeisenFullStatusCache(st)
        renderBadgeAndDots()
        renderBeisenHeaderPill()
      })
      .catch(() => undefined)
      .finally(() => {
        beisenStatusFetching = false
      })
  }

  const unmountBeisenConnectionsPanel = () => {
    if (beisenConnectionsRoot) {
      try {
        beisenConnectionsRoot.unmount()
      } catch {
        // Ignore teardown errors
      }
      beisenConnectionsRoot = null
    }
    beisenConnectionsHost?.remove()
    beisenConnectionsHost = null
  }

  /**
   * Mounts compact dual status dots (`北森 OpenAPI` + `北森个人登录`) in `@beisen`'s header
   * tablist bar and mounts `BeisenConnectionsPanel` inside its native「连接」tab
   * (`[data-dsh-bots-connections]`).
   */
  const syncBeisenBotUi = (contentPane: HTMLElement | null) => {
    if (!enableBeisenFeature) {
      beisenHeaderButton?.remove()
      beisenHeaderButton = null
      beisenOpenApiDot = null
      beisenPersonalWebDot = null
      unmountBeisenConnectionsPanel()
      return
    }
    const detail = contentPane?.querySelector<HTMLElement>('[data-dsh-bots-detail]') ?? null
    const isBeisen = isBeisenBotDetail(detail)
    if (!detail || !isBeisen) {
      beisenHeaderButton?.remove()
      beisenHeaderButton = null
      beisenOpenApiDot = null
      beisenPersonalWebDot = null
      unmountBeisenConnectionsPanel()
      return
    }

    // 1. Header dual status-dot pill
    const tablist = detail.querySelector<HTMLElement>('header nav[role="tablist"]')
    if (tablist) {
      if (!beisenHeaderButton || beisenHeaderButton.parentElement !== tablist) {
        beisenHeaderButton?.remove()
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.setAttribute(BOTS_BEISEN_HEADER_ATTR, 'true')
        btn.style.marginLeft = 'auto'
        btn.style.alignSelf = 'center'
        btn.style.marginBottom = '6px'
        btn.style.display = 'inline-flex'
        btn.style.alignItems = 'center'
        btn.style.gap = '10px'
        btn.style.padding = '3px 10px'
        btn.style.borderRadius = '999px'
        btn.style.fontSize = '11.5px'
        btn.style.fontWeight = '600'
        btn.style.lineHeight = '1.3'
        btn.style.cursor = 'pointer'
        btn.style.whiteSpace = 'nowrap'
        btn.style.flex = 'none'
        btn.style.background = 'rgba(16, 185, 129, 0.1)'
        btn.style.border = '1px solid rgba(16, 185, 129, 0.32)'
        btn.style.color = 'var(--dshb-text, #eceff4)'
        btn.style.setProperty('-webkit-app-region', 'no-drag')

        const makeItem = (label: string, attr: string) => {
          const wrap = document.createElement('span')
          wrap.style.display = 'inline-flex'
          wrap.style.alignItems = 'center'
          wrap.style.gap = '5px'
          wrap.style.pointerEvents = 'none'
          const dot = document.createElement('span')
          dot.setAttribute(attr, 'true')
          dot.style.width = '7px'
          dot.style.height = '7px'
          dot.style.borderRadius = '999px'
          dot.style.background = '#8a909b'
          dot.style.display = 'inline-block'
          const txt = document.createElement('span')
          txt.textContent = label
          wrap.append(dot, txt)
          return { wrap, dot }
        }

        const openApiItem = makeItem('北森 OpenAPI', 'data-beisen-dot-openapi')
        const personalWebItem = makeItem('北森个人登录', 'data-beisen-dot-personal-web')
        btn.append(openApiItem.wrap, personalWebItem.wrap)
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          const connTab = detail.querySelector<HTMLButtonElement>(
            'button[data-dsh-bots-tab="connections"]'
          )
          connTab?.click()
        })
        tablist.append(btn)
        beisenHeaderButton = btn
        beisenOpenApiDot = openApiItem.dot
        beisenPersonalWebDot = personalWebItem.dot
        renderBeisenHeaderPill()
        refreshBeisenStatus(false)
      }
    }

    // 2. Native「连接」tab panel injection
    const connContainer = detail.querySelector<HTMLElement>('[data-dsh-bots-connections]')
    if (!connContainer) {
      unmountBeisenConnectionsPanel()
      return
    }
    const innerCol = (connContainer.firstElementChild as HTMLElement | null) ?? connContainer
    if (beisenConnectionsHost && beisenConnectionsHost.parentElement === innerCol) {
      return
    }
    unmountBeisenConnectionsPanel()
    const hostDiv = document.createElement('div')
    hostDiv.setAttribute(BOTS_BEISEN_CONNECTIONS_ATTR, 'true')
    innerCol.prepend(hostDiv)
    beisenConnectionsHost = hostDiv
    beisenConnectionsRoot = createRoot(hostDiv)
    beisenConnectionsRoot.render(
      createElement(BeisenConnectionsPanel, {
        apiClient: options.apiClient,
        initialStatus: beisenStatusCache,
        onStatusChange: (st) => {
          applyBeisenFullStatusCache(st)
          renderBadgeAndDots()
          renderBeisenHeaderPill()
        },
        onOpenBeisenLogin: () => {
          setActiveView('beisen')
        }
      })
    )
  }

  /**
   * Injects a built-in「销售提成专员（内置模板）」chip into `@kadaliao/dsh-bots`'s `+ 新建 Bot`
   * modal next to the native persona chips (0 modification to `@kadaliao/dsh-bots`).
   */
  const syncNewBotCommissionTemplateChip = () => {
    if (!enableCommissionFeature || !options.apiClient.ensureCommissionBot) {
      commissionTemplateButton?.remove()
      commissionTemplateButton = null
      return
    }
    const customChip = rootNode.querySelector<HTMLElement>('[data-dsh-bots-persona="custom"]')
    const chipGroup = customChip?.parentElement ?? null
    if (!chipGroup) {
      commissionTemplateButton?.remove()
      commissionTemplateButton = null
      return
    }
    if (commissionTemplateButton && commissionTemplateButton.parentElement === chipGroup) {
      return
    }
    commissionTemplateButton?.remove()
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.setAttribute(BOTS_COMMISSION_TEMPLATE_ATTR, 'true')
    btn.textContent = '销售提成专员（内置模板 · 独立工作区）'
    btn.title =
      '一键创建/升级「销售提成专员 @commission」：配置独立文件工作区 sales-commission、屏蔽全部招聘工具并关联中台一体化技能'
    btn.style.display = 'inline-flex'
    btn.style.alignItems = 'center'
    btn.style.gap = '6px'
    btn.style.padding = '5px 11px'
    btn.style.borderRadius = '999px'
    btn.style.fontSize = '12px'
    btn.style.fontWeight = '600'
    btn.style.cursor = 'pointer'
    btn.style.background = 'rgba(16, 185, 129, 0.14)'
    btn.style.border = '1px solid rgba(16, 185, 129, 0.45)'
    btn.style.color = '#10b981'
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (commissionTemplateCreating || !options.apiClient.ensureCommissionBot) return
      commissionTemplateCreating = true
      btn.disabled = true
      btn.textContent = '正在创建/配置独立工作区…'
      void options.apiClient
        .ensureCommissionBot({ applyVisualDefaults: true })
        .then((res) => {
          if (disposed) return
          btn.textContent =
            res.action === 'created'
              ? `已创建 @${res.handle}（独立目录已配置）`
              : `已升级 @${res.handle}（独立目录与隔离已补齐）`
          // Close modal cleanly if a close button is present, then select the bot row when visible
          const modal = btn.closest('[role="dialog"]') ?? btn.closest('.dshb-modal')
          const closeBtn = modal?.querySelector<HTMLButtonElement>(
            'button[aria-label*="关闭"], button[aria-label*="Close"]'
          )
          window.setTimeout(() => {
            closeBtn?.click()
            window.setTimeout(() => {
              const targetRow = mountedRail?.querySelector<HTMLButtonElement>(
                `button[data-dsh-bots-row="${res.botId}"]`
              )
              targetRow?.click()
            }, 250)
          }, 450)
        })
        .catch((err) => {
          if (disposed) return
          const msg = err instanceof Error ? err.message : String(err)
          btn.textContent = `创建失败：${msg.slice(0, 40)}`
        })
        .finally(() => {
          commissionTemplateCreating = false
          btn.disabled = false
        })
    })
    chipGroup.append(btn)
    commissionTemplateButton = btn
  }

  /**
   * Mirrors the「总控统一回复」toggle inside `@kadaliao/dsh-bots`'s native `⚙️` Settings Modal
   * right underneath「Bot 之间的消息」in the「聊天」section.
   */
  const syncSettingsModalSummaryRow = () => {
    const botMsgControl = rootNode.querySelector<HTMLElement>('[data-dsh-bots-setting="botMessages"]')
    const botMsgRow = botMsgControl?.parentElement ?? null
    const chatSection = botMsgRow?.parentElement ?? null
    if (!chatSection) {
      summarySettingRow?.remove()
      summarySettingRow = null
      summarySettingButton = null
      blockerNotifySettingRow?.remove()
      blockerNotifySettingRow = null
      blockerNotifySettingButton = null
      return
    }
    if (
      summarySettingRow &&
      summarySettingRow.parentElement === chatSection &&
      blockerNotifySettingRow &&
      blockerNotifySettingRow.parentElement === chatSection
    ) {
      return
    }
    summarySettingRow?.remove()
    blockerNotifySettingRow?.remove()

    const row = document.createElement('div')
    row.setAttribute(BOTS_SUMMARY_SETTING_ATTR, 'true')
    row.style.display = 'flex'
    row.style.alignItems = 'center'
    row.style.gap = '14px'
    row.style.marginTop = '12px'
    row.style.paddingTop = '12px'
    row.style.borderTop = '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.08))'

    const left = document.createElement('div')
    left.style.flex = '1'
    left.style.minWidth = '0'

    const title = document.createElement('div')
    title.textContent = '总控统一回复'
    title.style.fontWeight = '600'
    title.style.fontSize = '13px'

    const hint = document.createElement('div')
    hint.textContent =
      '开启后专员只向 @zp 内部汇报，由招聘总控统一总结回复给您；关闭后单专员完成后可直接回复（点击立即生效）。'
    hint.style.fontSize = '11.5px'
    hint.style.color = 'var(--dshb-faint, #8a909b)'
    hint.style.lineHeight = '1.5'
    hint.style.marginTop = '2px'

    left.append(title, hint)

    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.setAttribute('role', 'switch')
    toggleBtn.setAttribute('data-dsh-bots-recruiting-summary-setting-btn', 'true')
    toggleBtn.style.flex = 'none'
    toggleBtn.style.padding = '4px 12px'
    toggleBtn.style.borderRadius = '999px'
    toggleBtn.style.fontSize = '12px'
    toggleBtn.style.fontWeight = '600'
    toggleBtn.style.cursor = 'pointer'
    toggleBtn.style.whiteSpace = 'nowrap'
    toggleBtn.style.setProperty('-webkit-app-region', 'no-drag')
    toggleBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      toggleDispatcherSummaryOnly()
    })

    row.append(left, toggleBtn)
    chatSection.append(row)
    summarySettingRow = row
    summarySettingButton = toggleBtn

    // Mirror「卡点切出桌面通知」right beneath「总控统一回复」
    const notifyRow = document.createElement('div')
    notifyRow.setAttribute(BOTS_BLOCKER_NOTIFY_SETTING_ATTR, 'true')
    notifyRow.style.display = 'flex'
    notifyRow.style.alignItems = 'center'
    notifyRow.style.gap = '14px'
    notifyRow.style.marginTop = '12px'
    notifyRow.style.paddingTop = '12px'
    notifyRow.style.borderTop = '1px solid var(--dshb-border1, rgba(255, 255, 255, 0.08))'

    const notifyLeft = document.createElement('div')
    notifyLeft.style.flex = '1'
    notifyLeft.style.minWidth = '0'

    const notifyTitle = document.createElement('div')
    notifyTitle.textContent = '卡点切出桌面通知'
    notifyTitle.style.fontWeight = '600'
    notifyTitle.style.fontSize = '13px'

    const notifyHint = document.createElement('div')
    notifyHint.textContent =
      '仅在您切换到其他应用（窗口失焦）且 @zp 发来需处理卡点提醒时弹出系统通知，在 DSH 内操作时不打扰。'
    notifyHint.style.fontSize = '11.5px'
    notifyHint.style.color = 'var(--dshb-faint, #8a909b)'
    notifyHint.style.lineHeight = '1.5'
    notifyHint.style.marginTop = '2px'

    notifyLeft.append(notifyTitle, notifyHint)

    const notifyToggleBtn = document.createElement('button')
    notifyToggleBtn.type = 'button'
    notifyToggleBtn.setAttribute('role', 'switch')
    notifyToggleBtn.setAttribute('data-dsh-bots-recruiting-blocker-notify-btn', 'true')
    notifyToggleBtn.style.flex = 'none'
    notifyToggleBtn.style.padding = '4px 12px'
    notifyToggleBtn.style.borderRadius = '999px'
    notifyToggleBtn.style.fontSize = '12px'
    notifyToggleBtn.style.fontWeight = '600'
    notifyToggleBtn.style.cursor = 'pointer'
    notifyToggleBtn.style.whiteSpace = 'nowrap'
    notifyToggleBtn.style.setProperty('-webkit-app-region', 'no-drag')
    notifyToggleBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      toggleBlockerDesktopNotify()
    })

    notifyRow.append(notifyLeft, notifyToggleBtn)
    chatSection.append(notifyRow)
    blockerNotifySettingRow = notifyRow
    blockerNotifySettingButton = notifyToggleBtn

    renderAllSummaryToggles()
    renderBlockerNotifyToggle()
    refreshSummaryPref()
  }

  const unmountMobileRelaySettingsCard = () => {
    if (mobileRelaySettingsRoot) {
      try {
        mobileRelaySettingsRoot.unmount()
      } catch {
        // Ignore teardown errors
      }
      mobileRelaySettingsRoot = null
    }
    mobileRelaySettingsHost?.remove()
    mobileRelaySettingsHost = null
  }

  /**
   * Injects「知遇公网手机直连（免 Tailscale）」QR pairing & paired-device management card
   * at the top of `@kadaliao/dsh-bots`'s native `⚙️ 设置 → 手机` section (CSS order only;
   * DOM-appended at the end so React reconciliation stays 100% intact).
   */
  const syncSettingsModalMobileRelayCard = () => {
    const phoneControl =
      rootNode.querySelector<HTMLElement>('[data-dsh-bots-setting="phoneTailscale"]') ??
      rootNode.querySelector<HTMLElement>('[data-dsh-bots-setting="phoneSsh"]')
    const phoneSection = phoneControl?.closest('section') ?? phoneControl?.parentElement?.parentElement ?? null
    if (!phoneSection) {
      unmountMobileRelaySettingsCard()
      return
    }
    if (mobileRelaySettingsHost && mobileRelaySettingsHost.parentElement === phoneSection) {
      return
    }
    unmountMobileRelaySettingsCard()

    // Visually place card right beneath the Phone section heading (order -2 heading, order -1 our card)
    const sectionHeader = phoneSection.firstElementChild as HTMLElement | null
    if (sectionHeader && !sectionHeader.querySelector('[data-dsh-bots-setting]')) {
      sectionHeader.style.order = '-2'
    }

    const hostDiv = document.createElement('div')
    hostDiv.setAttribute(BOTS_MOBILE_RELAY_SETTING_ATTR, 'true')
    hostDiv.style.order = '-1'
    phoneSection.append(hostDiv)
    mobileRelaySettingsHost = hostDiv
    mobileRelaySettingsRoot = createRoot(hostDiv)
    mobileRelaySettingsRoot.render(
      createElement(MobileRelaySettingsCard, {
        apiClient: options.apiClient
      })
    )
  }

  const renderBadgeAndDots = () => {
    const calBtn = tileButtons.get('calibration')
    if (calibrationBadgeSpan && calBtn) {
      if (uncalibratedCount > 0) {
        calibrationBadgeSpan.textContent =
          uncalibratedCount > 99 ? '99+' : String(uncalibratedCount)
        calibrationBadgeSpan.style.display = 'inline-flex'
        calibrationBadgeSpan.style.background = '#e5484d'
        calibrationBadgeSpan.style.color = '#ffffff'
        calBtn.title = `画像校准台 · ${uncalibratedCount} 位试抓人选待校准（共 ${totalCandidateCount} 人）`
      } else if (totalCandidateCount > 0) {
        calibrationBadgeSpan.textContent = String(totalCandidateCount)
        calibrationBadgeSpan.style.display = 'inline-flex'
        calibrationBadgeSpan.style.background = 'transparent'
        calibrationBadgeSpan.style.color = 'var(--dshb-muted, #8a909b)'
        calBtn.title = `画像校准台 · 已全部校准（共 ${totalCandidateCount} 人）`
      } else {
        calibrationBadgeSpan.style.display = 'none'
        calBtn.title = '画像校准台 · 冷启动试抓纠偏与主 JD 画像 Diff 修订'
      }
    }

    const setDot = (
      view: Exclude<SuiteTileView, 'calibration'>,
      tone: PlatformDotTone,
      titleSuffix?: string
    ) => {
      const dot = dotSpans.get(view)
      const btn = tileButtons.get(view)
      if (!dot) return
      if (tone === 'online') {
        dot.style.background = '#30a46c'
        dot.style.opacity = '0.95'
      } else if (tone === 'running') {
        dot.style.background = '#3b82f6'
        dot.style.opacity = '1'
      } else if (tone === 'paused_risk') {
        dot.style.background = '#f59e0b'
        dot.style.opacity = '1'
      } else {
        dot.style.background = '#e5484d'
        dot.style.opacity = '0.95'
      }
      if (btn && titleSuffix) {
        const spec = SUITE_TILE_SPECS.find((s) => s.view === view)
        if (spec) btn.title = `${spec.title}（${titleSuffix}）`
      }
    }

    if (zhiyuAuthenticated !== null) {
      setDot('zhiyu', zhiyuAuthenticated ? 'online' : 'offline', zhiyuAuthenticated ? '已授权' : '未授权')
    }
    const unresolvedBlockers = [...activeBlockers.values()].filter((b) => !b.resolvedAt)
    const disabledSet = new Set<PlatformId>(disabledPlatformsList)
    for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      if (disabledSet.has(p)) continue
      const slotMap = channelSlotStatuses.get(p)
      const slotList = slotMap ? [...slotMap.values()] : []
      const platformBlockers = unresolvedBlockers.filter((b) => b.platform === p)
      const tone =
        slotList.length > 0
          ? resolveAggregatedPlatformDotTone(slotList, platformBlockers)
          : (channelTones.get(p) ?? 'offline')
      const suffix =
        slotList.length > 0
          ? formatAggregatedPlatformTooltip(slotList, platformBlockers)
          : tone === 'running'
            ? 'AI 运行中'
            : tone === 'paused_risk'
              ? '待人工验证'
              : tone === 'online'
                ? '登录态正常'
                : '登录已掉线或未登录，点击扫码'
      setDot(p, tone, suffix)
    }

    const beisenTone = resolveBeisenDotTone(beisenPersonalWebCache)
    const beisenSuffix =
      beisenTone === 'running'
        ? '私有协议执行中'
        : beisenTone === 'online'
          ? beisenPersonalWebCache?.operatorName
            ? `已验明在线 · ${beisenPersonalWebCache.operatorName}`
            : '已验明在线'
          : beisenPersonalWebCache?.state === 'quark_drift'
            ? '签名策略漂移，请检查'
            : '未登录或已过期，点击登录北森'
    setDot('beisen', beisenTone, beisenSuffix)

    const commDot = dotSpans.get('commission')
    const commBtn = tileButtons.get('commission')
    if (commDot) {
      const commTone = resolveCommissionPlatformDotTone(
        commissionStatusCache,
        commissionStatusLoadedOnce
      )
      commDot.style.background = commissionDotColor(commTone)
      commDot.style.opacity = commTone === 'loading' ? '0.65' : '0.95'
    }
    if (commBtn) {
      commBtn.title = formatCommissionStatusTooltip(commissionStatusCache, {
        forHeader: false,
        lastError: commissionStatusLastError
      })
    }
    renderUserGuideFooterState()
  }

  const computeLoggedInPlatformCountFromCache = (): number => {
    const disabledSet = new Set<PlatformId>(disabledPlatformsList)
    let count = 0
    for (const p of KEEP_ALIVE_PLATFORM_VIEWS) {
      if (disabledSet.has(p)) continue
      const tone = channelTones.get(p)
      if (tone === 'online' || tone === 'running') {
        count += 1
      }
    }
    return count
  }

  const renderUserGuideFooterState = () => {
    const isGuideActive = overlayState.activeView === 'guide'
    if (userGuideButton) {
      userGuideButton.setAttribute('data-active', isGuideActive ? 'true' : 'false')
      userGuideButton.style.background = isGuideActive
        ? 'var(--accent-ai-soft, rgba(116, 148, 255, 0.14))'
        : 'transparent'
      userGuideButton.style.color = isGuideActive
        ? 'var(--accent-ai, #7494ff)'
        : 'var(--dshb-muted, #8a909b)'
      userGuideButton.style.fontWeight = isGuideActive ? '600' : '500'
    }
    if (userGuideDotSpan) {
      const showDot = shouldShowUserGuideUnreadDot({
        seen: userGuideSeen,
        readinessLoaded: guideReadinessLoaded,
        loggedInPlatformCount: guideLoggedInPlatformCount
      })
      userGuideDotSpan.style.display = showDot ? 'block' : 'none'
      userGuideDotSpan.setAttribute('data-visible', showDot ? 'true' : 'false')
    }
  }

  const markUserGuideSeen = () => {
    if (!userGuideSeen) {
      userGuideSeen = true
      writeUserGuideSeen(true)
    }
    renderUserGuideFooterState()
  }

  const refreshLiveStatuses = async () => {
    if (disposed) return
    const tasks: Array<Promise<void>> = []

    if (options.apiClient.listBatches) {
      tasks.push(
        options.apiClient
          .listBatches()
          .then((res) => {
            if (disposed) return
            const counts = countUncalibratedCandidates(res.batches ?? [])
            uncalibratedCount = counts.uncalibrated
            totalCandidateCount = counts.total
          })
          .catch(() => undefined)
      )
    }

    if (options.apiClient.getZhiyuAuth) {
      tasks.push(
        options.apiClient
          .getZhiyuAuth(false)
          .then((st) => {
            if (disposed) return
            zhiyuAuthenticated = Boolean(st?.authenticated)
          })
          .catch(() => undefined)
      )
    }

    if (options.apiClient.getChannels) {
      tasks.push(
        options.apiClient
          .getChannels()
          .then((res) => {
            if (disposed) return
            if (Array.isArray(res.disabledPlatforms)) {
              applyDisabledPlatformsVisibility(res.disabledPlatforms)
            }
            const list =
              Array.isArray(res.slotStatuses) && res.slotStatuses.length > 0
                ? res.slotStatuses
                : (res.statuses ?? [])
            const appliedRes = applyChannelsSnapshotToCache(channelSlotCache, {
              list,
              serverInstanceId: res.serverInstanceId,
              snapshotSeq: res.snapshotSeq
            })
            if (appliedRes.applied) {
              const unresolvedBlockers = [...activeBlockers.values()].filter((b) => !b.resolvedAt)
              for (const plat of appliedRes.touchedPlatforms) {
                const perPlat = channelSlotStatuses.get(plat)
                if (!perPlat || perPlat.size === 0) {
                  channelTones.delete(plat)
                } else {
                  channelTones.set(
                    plat,
                    resolveAggregatedPlatformDotTone(
                      [...perPlat.values()],
                      unresolvedBlockers.filter((b) => b.platform === plat)
                    )
                  )
                }
              }
              guideLoggedInPlatformCount = computeLoggedInPlatformCountFromCache()
              guideReadinessLoaded = true
            }
          })
          .catch(() => undefined)
      )
    }

    if (options.apiClient.getGuideReadiness && !guideReadinessLoaded) {
      tasks.push(
        options.apiClient
          .getGuideReadiness()
          .then((res) => {
            if (disposed || !res) return
            if (Array.isArray(res.disabledPlatforms)) {
              applyDisabledPlatformsVisibility(res.disabledPlatforms)
            }
            guideLoggedInPlatformCount = res.platforms.loggedInPlatformCount
            guideReadinessLoaded = true
            renderUserGuideFooterState()
          })
          .catch(() => undefined)
      )
    }

    if (enableBeisenFeature && options.apiClient.getBeisenStatus) {
      tasks.push(
        options.apiClient
          .getBeisenStatus(false)
          .then((st) => {
            if (disposed) return
            applyBeisenFullStatusCache(st)
          })
          .catch(() => undefined)
      )
    }

    if (enableCommissionFeature && options.apiClient.getCommissionStatus) {
      tasks.push(refreshCommissionStatus(false))
    }

    if (options.apiClient.getActiveBlockers) {
      tasks.push(
        options.apiClient
          .getActiveBlockers()
          .then((res) => {
            if (disposed) return
            const liveIds = new Set<string>()
            for (const item of res?.items ?? []) {
              if (!item.resolvedAt) {
                liveIds.add(item.alertId)
                handleIncomingBlockerAlert(item, true)
              }
            }
            for (const existingId of [...activeBlockers.keys()]) {
              if (!liveIds.has(existingId)) {
                activeBlockers.delete(existingId)
              }
            }
          })
          .catch(() => undefined)
      )
    }

    await Promise.all(tasks)
    if (!disposed) {
      renderBadgeAndDots()
      renderBeisenHeaderPill()
      renderCommissionHeaderPill()
      renderBlockerAlertsUi()
    }
  }

  const syncFullWidthDom = () => {
    const allowFullWidth =
      overlayState.activeView !== 'none' &&
      overlayState.activeView !== 'calibration' &&
      overlayState.activeView !== 'guide'
    const effective = allowFullWidth && getEmbeddedFullWidth()
    if (!allowFullWidth && getEmbeddedFullWidth()) {
      setEmbeddedFullWidth(false)
    }
    applyEmbeddedFullWidthToPanel(mountedPanel, mountedRail, effective)
  }

  const unsubscribeFullWidth = subscribeEmbeddedFullWidth(() => {
    if (disposed) return
    syncFullWidthDom()
  })

  const setActiveView = (
    nextView: EmbeddedRecruitingView,
    zhiyuBatchId: string | null = null,
    beisenSubView: 'web' | 'phone' | null = null
  ) => {
    if (isKnownPlatformId(nextView) && disabledPlatformsList.includes(nextView)) {
      return
    }
    if (nextView === 'guide') {
      if (overlayState.activeView !== 'guide') {
        previousViewBeforeGuide = overlayState.activeView
      }
      markUserGuideSeen()
    }
    const normalizedBatchId =
      nextView === 'zhiyu' && typeof zhiyuBatchId === 'string' && zhiyuBatchId.trim().length > 0
        ? zhiyuBatchId.trim()
        : null
    if (normalizedBatchId) {
      zhiyuBatchNonce += 1
    }
    if (nextView === 'beisen' && beisenSubView) {
      beisenSubViewNonce += 1
    }
    overlayState = {
      activeView: nextView,
      zhiyuBatchId: normalizedBatchId,
      zhiyuBatchNonce,
      beisenTargetSubView: nextView === 'beisen' ? beisenSubView : overlayState.beisenTargetSubView,
      beisenSubViewNonce,
      disabledPlatforms: [...disabledPlatformsList]
    }
    const isOpen = nextView !== 'none'
    if (nextView === 'none' || nextView === 'calibration') {
      if (getEmbeddedFullWidth()) {
        setEmbeddedFullWidth(false)
      }
      applyEmbeddedFullWidthToPanel(mountedPanel, mountedRail, false)
    } else if (nextView === 'guide') {
      if (getEmbeddedFullWidth()) {
        setEmbeddedFullWidth(false)
      }
      applyEmbeddedFullWidthToPanel(mountedPanel, mountedRail, false)
    } else {
      syncFullWidthDom()
    }
    if (overlayDiv) {
      applyOverlayHostVisibility(overlayDiv, isOpen)
    }
    for (const [view, btn] of tileButtons.entries()) {
      btn.setAttribute('data-active', view === nextView ? 'true' : 'false')
    }
    renderUserGuideFooterState()
    emitOverlayState()
    renderBlockerAlertsUi()
    if (isOpen && nextView !== 'guide') {
      void refreshLiveStatuses()
    }
  }

  const closeUserGuide = () => {
    const returnTarget =
      previousViewBeforeGuide !== 'guide' &&
      !(isKnownPlatformId(previousViewBeforeGuide) && disabledPlatformsList.includes(previousViewBeforeGuide))
        ? previousViewBeforeGuide
        : 'none'
    setActiveView(returnTarget)
  }

  const openMobilePairingSettings = (): boolean => {
    const settingsBtn =
      mountedPanel?.querySelector<HTMLButtonElement>('[data-dsh-bots-settings]') ??
      rootNode.querySelector<HTMLButtonElement>('[data-dsh-bots-settings]')
    if (!settingsBtn) {
      return false
    }
    setActiveView('none')
    settingsBtn.click()
    let attempts = 0
    const tryScrollToPhone = () => {
      if (disposed) return
      const target = rootNode.querySelector<HTMLElement>(
        `[${BOTS_MOBILE_RELAY_SETTING_ATTR}], [data-dsh-bots-setting="phoneTailscale"], [data-dsh-bots-setting="phoneSsh"]`
      )
      if (target) {
        if (typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
        return
      }
      attempts += 1
      if (attempts < 15) {
        window.setTimeout(tryScrollToPhone, 60)
      }
    }
    window.setTimeout(tryScrollToPhone, 60)
    return true
  }

  const handleReturnToBotChat = (prefillText?: string) => {
    setActiveView('none')
    const primaryBtn = findPrimaryBotRow(mountedRail)
    if (primaryBtn) {
      primaryBtn.click()
    }
    const tryFocus = () => {
      if (disposed || !mountedContentPane) return
      prefillBotsComposer(mountedContentPane, prefillText)
    }
    window.setTimeout(tryFocus, 120)
  }

  const handleOpenBotChat = (handle: string, prefillText?: string) => {
    setActiveView('none')
    const cleanHandle = handle.trim().replace(/^@+/, '').toLowerCase()
    if (!cleanHandle) return

    const focusAfterClick = () => {
      if (disposed || !mountedContentPane || !prefillText) return
      window.setTimeout(() => {
        if (!disposed && mountedContentPane) {
          prefillBotsComposer(mountedContentPane, prefillText)
        }
      }, 120)
    }

    const immediate = findBotRowByHandle(mountedRail, cleanHandle)
    if (immediate) {
      immediate.click()
      focusAfterClick()
      return
    }

    // Newly hot-created bot may still be committing into BotsPanel's rail: poke state & retry up to 600ms
    if (fetchFn) {
      void fetchFn('/__dsh_bots/state', { headers: { Accept: 'application/json' } }).catch(() => undefined)
    }
    let attempts = 0
    const retry = () => {
      if (disposed) return
      const found = findBotRowByHandle(mountedRail, cleanHandle)
      if (found) {
        found.click()
        focusAfterClick()
        return
      }
      attempts += 1
      if (attempts < 10) {
        window.setTimeout(retry, 60)
      }
    }
    window.setTimeout(retry, 60)
  }

  const unmountFromPanel = () => {
    applyEmbeddedFullWidthToPanel(mountedPanel, mountedRail, false)
    if (getEmbeddedFullWidth()) {
      setEmbeddedFullWidth(false)
    }
    if (mountedRail && railClickListener) {
      mountedRail.removeEventListener('click', railClickListener, true)
    }
    railClickListener = null
    if (mountedNav) {
      restoreCollapsibleBotsNavLayout(mountedNav)
    }
    restoreBotsPanelWindowDrag(mountedPanel, mountedRail)
    if (reactRoot) {
      try {
        reactRoot.unmount()
      } catch {
        // Ignore React unmount errors during host teardown
      }
      reactRoot = null
    }
    for (const btn of tileButtons.values()) {
      btn.remove()
    }
    tileButtons.clear()
    dotSpans.clear()
    moreToggleButton?.remove()
    moreToggleButton = null
    moreToggleLabel = null
    moreToggleChevron = null
    lastRenderedMoreExpanded = null
    summaryHeaderButton?.remove()
    summaryHeaderButton = null
    summaryHeaderDot = null
    summaryHeaderLabel = null
    summarySettingRow?.remove()
    summarySettingRow = null
    summarySettingButton = null
    blockerNotifySettingRow?.remove()
    blockerNotifySettingRow = null
    blockerNotifySettingButton = null
    blockerBannerEl?.remove()
    blockerBannerEl = null
    zpBlockerBadgeSpan?.remove()
    zpBlockerBadgeSpan = null
    cliUpdateButton?.remove()
    cliUpdateButton = null
    footerSplitContainer?.remove()
    footerSplitContainer = null
    userGuideButton = null
    userGuideDotSpan = null
    incidentReportButton?.remove()
    incidentReportButton = null
    if (incidentModalRoot) {
      try {
        incidentModalRoot.unmount()
      } catch {
        // Ignore React unmount errors during host teardown
      }
      incidentModalRoot = null
    }
    incidentModalHost?.remove()
    incidentModalHost = null
    incidentModalOpen = false
    commissionHeaderButton?.remove()
    commissionHeaderButton = null
    commissionPlatformDot = null
    commissionHorizonDot = null
    commissionHeaderBadge = null
    unmountCommissionConnectionsPanel()
    beisenHeaderButton?.remove()
    beisenHeaderButton = null
    beisenOpenApiDot = null
    beisenPersonalWebDot = null
    unmountBeisenConnectionsPanel()
    unmountMobileRelaySettingsCard()
    commissionTemplateButton?.remove()
    commissionTemplateButton = null
    calibrationBadgeSpan = null
    overlayDiv?.remove()
    overlayDiv = null
    mountedPanel = null
    mountedRail = null
    mountedNav = null
    mountedContentPane = null
    overlayState = { activeView: 'none', zhiyuBatchId: null, zhiyuBatchNonce: 0 }
  }

  const mountIntoPanel = (
    panel: HTMLElement,
    rail: HTMLElement,
    nav: HTMLElement,
    contentPane: HTMLElement
  ) => {
    const calBtn = tileButtons.get('calibration')
    if (mountedPanel === panel && calBtn?.isConnected && overlayDiv?.isConnected) {
      // Keep native tile folding/order, window-drag regions, and visible summary toggles synced across React re-renders
      updateMoreToggleUi()
      syncDispatcherHeaderSummaryToggle(contentPane)
      syncSettingsModalSummaryRow()
      syncSettingsModalMobileRelayCard()
      syncCommissionBotUi(contentPane)
      syncBeisenBotUi(contentPane)
      syncNewBotCommissionTemplateChip()
      renderBlockerAlertsUi()
      applyBotsPanelWindowDrag(panel, rail)
      syncFullWidthDom()
      return
    }
    unmountFromPanel()
    mountedPanel = panel
    mountedRail = rail
    mountedNav = nav
    mountedContentPane = contentPane
    applyBotsPanelWindowDrag(panel, rail)
    syncFullWidthDom()

    // 1. Inject 6 recruiting tiles (`校准台`, `知遇`, `猎聘`, `BOSS`, `智联`, `51job`) into the 2×4 grid
    for (const spec of SUITE_TILE_SPECS) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dshb-row dshb-navtile'
      btn.setAttribute(BOTS_SUITE_TILE_ATTR, spec.view)
      if (spec.view === 'calibration') {
        btn.setAttribute(BOTS_CALIBRATION_TILE_ATTR, 'true')
      }
      btn.setAttribute('data-active', 'false')
      btn.setAttribute('aria-label', spec.label)
      btn.title = spec.title
      btn.style.order = String(spec.order)

      const iconWrap = document.createElement('span')
      iconWrap.style.display = 'inline-flex'
      iconWrap.style.flex = 'none'
      iconWrap.style.color = spec.accentColor ?? 'currentColor'
      if (spec.view === 'commission') {
        btn.setAttribute('data-commission-domain-tile', 'true')
      }
      iconWrap.append(buildTileIcon(spec))

      const labelSpan = document.createElement('span')
      labelSpan.textContent = spec.label
      labelSpan.style.flex = '1'
      labelSpan.style.minWidth = '0'
      labelSpan.style.fontWeight = '600'
      labelSpan.style.overflow = 'hidden'
      labelSpan.style.textOverflow = 'ellipsis'
      labelSpan.style.whiteSpace = 'nowrap'

      btn.append(iconWrap, labelSpan)

      if (spec.view === 'calibration') {
        const badge = document.createElement('span')
        badge.setAttribute('data-dsh-bots-calibration-badge', 'true')
        badge.style.display = 'none'
        badge.style.flex = 'none'
        badge.style.minWidth = '18px'
        badge.style.height = '18px'
        badge.style.padding = '0 5px'
        badge.style.borderRadius = '999px'
        badge.style.alignItems = 'center'
        badge.style.justifyContent = 'center'
        badge.style.fontSize = '11px'
        badge.style.fontWeight = '700'
        badge.style.fontVariantNumeric = 'tabular-nums'
        btn.append(badge)
        calibrationBadgeSpan = badge
      } else {
        const dot = document.createElement('span')
        dot.setAttribute('data-dsh-bots-platform-dot', spec.view)
        dot.style.display = 'inline-block'
        dot.style.flex = 'none'
        dot.style.width = '7px'
        dot.style.height = '7px'
        dot.style.borderRadius = '999px'
        dot.style.background = spec.view === 'commission' ? '#8a909b' : '#e5484d'
        dot.style.opacity = spec.view === 'commission' ? '0.65' : '0.85'
        btn.append(dot)
        dotSpans.set(spec.view, dot)
      }

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation()
        setActiveView(overlayState.activeView === spec.view ? 'none' : spec.view)
      })
      nav.append(btn)
      tileButtons.set(spec.view, btn)
    }
    applyDisabledPlatformsVisibility()
    refreshSummaryPref()

    // 2. Slim collapsible「更多管理」toggle for low-frequency native `@kadaliao/dsh-bots` tiles
    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'dshb-row'
    moreBtn.setAttribute(BOTS_MORE_TOGGLE_ATTR, 'true')
    moreBtn.style.gridColumn = '1 / -1'
    moreBtn.style.order = '11'
    moreBtn.style.padding = '4px 8px'
    moreBtn.style.minHeight = '26px'
    moreBtn.style.marginTop = '2px'
    moreBtn.style.fontSize = '11px'
    moreBtn.style.color = 'var(--dshb-muted, #8a909b)'
    moreBtn.style.display = 'flex'
    moreBtn.style.alignItems = 'center'
    moreBtn.style.gap = '6px'
    moreBtn.title = '展开或收起 Bots 面板原生管理入口（动态 / 用量 / 团队记忆 / 应用 / 团队模板）'
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      moreExpanded = !moreExpanded
      writeStoredMoreOpen(moreExpanded)
      updateMoreToggleUi()
    })
    nav.append(moreBtn)
    moreToggleButton = moreBtn

    // 2b. Compact one-click「更新四平台 CLI」entry inside expanded「更多管理」(zero clutter when collapsed)
    const cliBtn = document.createElement('button')
    cliBtn.type = 'button'
    cliBtn.className = 'dshb-row'
    cliBtn.setAttribute(BOTS_CLI_UPDATE_ATTR, 'true')
    cliBtn.style.gridColumn = '1 / -1'
    cliBtn.style.order = '17'
    cliBtn.style.padding = '5px 8px'
    cliBtn.style.minHeight = '28px'
    cliBtn.style.fontSize = '11.5px'
    cliBtn.style.color = 'var(--dshb-muted, #8a909b)'
    cliBtn.style.display = moreExpanded ? 'flex' : 'none'
    cliBtn.style.alignItems = 'center'
    cliBtn.style.justifyContent = 'space-between'
    cliBtn.style.gap = '6px'
    cliBtn.textContent = cliStatusHint
    cliBtn.title = '一键热更新四平台协议 CLI（终端等价命令：zhiyu-update-cli）'
    const refreshCliBtnMeta = () => {
      if (!options.apiClient.getCliStatus || !cliUpdateButton || cliUpdating) return
      void options.apiClient
        .getCliStatus()
        .then((st) => {
          if (disposed || !cliUpdateButton || cliUpdating) return
          const tag = st.manifest?.commitSha
            ? st.manifest.commitSha.slice(0, 7)
            : st.source === 'bundled'
              ? '内置'
              : st.source
          cliStatusHint = `更新四平台 CLI (${tag})`
          cliUpdateButton.textContent = cliStatusHint
          cliUpdateButton.title = `当前来源: ${st.source} · ${st.activePath} · 终端更新命令: ${st.updateCommand}`
        })
        .catch(() => undefined)
    }
    cliBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (cliUpdating || !options.apiClient.updateCli) return
      cliUpdating = true
      cliBtn.disabled = true
      cliBtn.textContent = '正在更新四平台 CLI…'
      void options.apiClient
        .updateCli({})
        .then((res) => {
          if (disposed) return
          const shortSha = res.commitSha ? res.commitSha.slice(0, 7) : '最新'
          cliStatusHint = `CLI 已更新 (${shortSha})`
          cliBtn.textContent = cliStatusHint
          cliBtn.title = `四平台校验通过 (${res.verifiedPlatforms.join('/')}) · 路径: ${res.activePath}`
        })
        .catch((err) => {
          if (disposed) return
          const msg = err instanceof Error ? err.message : String(err)
          cliBtn.textContent = 'CLI 更新失败（悬停查看）'
          cliBtn.title = `更新失败: ${msg} · 可在终端运行 zhiyu-update-cli`
        })
        .finally(() => {
          cliUpdating = false
          cliBtn.disabled = false
        })
    })
    nav.append(cliBtn)
    cliUpdateButton = cliBtn
    refreshCliBtnMeta()
    updateMoreToggleUi()

    // 2c. Compact one-click「报障反馈」utility entry in sidebar footer (always reachable, zero clutter)
    const syncIncidentModalTheme = (hostEl: HTMLDivElement) => {
      try {
        const bg = window.getComputedStyle?.(panel)?.backgroundColor ?? ''
        const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
        if (m) {
          const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
          hostEl.setAttribute('data-theme', lum < 128 ? 'dark' : 'light')
        }
      } catch {
        // Ignore computed style errors in jsdom
      }
    }

    const renderIncidentModal = (open: boolean) => {
      incidentModalOpen = open
      if (!open && !incidentModalRoot) return
      if (!incidentModalHost) {
        const modalHost = document.createElement('div')
        modalHost.setAttribute(BOTS_INCIDENT_MODAL_ATTR, 'true')
        modalHost.className = 'dsh-recruiting-root'
        applyIncidentModalHostVisibility(modalHost, open)
        syncIncidentModalTheme(modalHost)
        panel.append(modalHost)
        incidentModalHost = modalHost
        incidentModalRoot = createRoot(modalHost)
      } else {
        applyIncidentModalHostVisibility(incidentModalHost, open)
        syncIncidentModalTheme(incidentModalHost)
      }
      incidentModalRoot?.render(
        createElement(IncidentReportModal, {
          open: incidentModalOpen,
          apiClient: options.apiClient,
          onClose: () => renderIncidentModal(false)
        })
      )
    }

    // 2c. Zero-height-increase split footer: `📖 使用指南 | 🐞 报障反馈` (order: 18, height: 26px)
    const footerSplit = document.createElement('div')
    footerSplit.setAttribute(BOTS_FOOTER_SPLIT_ATTR, 'true')
    footerSplit.style.gridColumn = '1 / -1'
    footerSplit.style.order = '18'
    footerSplit.style.height = '26px'
    footerSplit.style.minHeight = '26px'
    footerSplit.style.marginTop = '2px'
    footerSplit.style.borderRadius = '6px'
    footerSplit.style.border = '1px solid var(--dshb-border1, rgba(127, 127, 127, 0.22))'
    footerSplit.style.display = 'grid'
    footerSplit.style.gridTemplateColumns = '1fr 1px 1fr'
    footerSplit.style.alignItems = 'center'
    footerSplit.style.overflow = 'hidden'

    const ns = 'http://www.w3.org/2000/svg'

    // Left half: 📖 使用指南 (with new-device-only 6px unread blue dot)
    const guideBtn = document.createElement('button')
    guideBtn.type = 'button'
    guideBtn.className = 'dshb-row'
    guideBtn.setAttribute(BOTS_USER_GUIDE_ATTR, 'true')
    guideBtn.setAttribute('data-active', 'false')
    guideBtn.setAttribute('aria-label', '使用指南')
    guideBtn.style.height = '100%'
    guideBtn.style.minHeight = '0'
    guideBtn.style.padding = '0 6px'
    guideBtn.style.border = 'none'
    guideBtn.style.borderRadius = '0'
    guideBtn.style.fontSize = '11px'
    guideBtn.style.fontWeight = '500'
    guideBtn.style.color = 'var(--dshb-muted, #8a909b)'
    guideBtn.style.background = 'transparent'
    guideBtn.style.display = 'inline-flex'
    guideBtn.style.alignItems = 'center'
    guideBtn.style.justifyContent = 'center'
    guideBtn.style.gap = '5px'
    guideBtn.style.whiteSpace = 'nowrap'
    guideBtn.style.cursor = 'pointer'
    guideBtn.title = '打开或返回内置 HR 使用指南（3 分钟上手、高频话术与排障速查）'

    const guideIconWrap = document.createElement('span')
    guideIconWrap.style.position = 'relative'
    guideIconWrap.style.display = 'inline-flex'
    guideIconWrap.style.alignItems = 'center'
    guideIconWrap.style.flex = 'none'

    const bookSvg = document.createElementNS(ns, 'svg')
    bookSvg.setAttribute('width', '13')
    bookSvg.setAttribute('height', '13')
    bookSvg.setAttribute('viewBox', '0 0 24 24')
    bookSvg.setAttribute('fill', 'none')
    bookSvg.setAttribute('stroke', 'currentColor')
    bookSvg.setAttribute('stroke-width', '1.8')
    bookSvg.setAttribute('stroke-linecap', 'round')
    bookSvg.setAttribute('stroke-linejoin', 'round')
    bookSvg.setAttribute('aria-hidden', 'true')
    const bookPath1 = document.createElementNS(ns, 'path')
    bookPath1.setAttribute('d', 'M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z')
    const bookPath2 = document.createElementNS(ns, 'path')
    bookPath2.setAttribute('d', 'M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z')
    bookSvg.append(bookPath1, bookPath2)

    const guideDot = document.createElement('span')
    guideDot.setAttribute(BOTS_USER_GUIDE_DOT_ATTR, 'true')
    guideDot.setAttribute('data-visible', 'false')
    guideDot.setAttribute('title', '新设备开箱指引')
    guideDot.style.display = 'none'
    guideDot.style.position = 'absolute'
    guideDot.style.top = '-2px'
    guideDot.style.right = '-3px'
    guideDot.style.width = '6px'
    guideDot.style.height = '6px'
    guideDot.style.borderRadius = '999px'
    guideDot.style.background = 'var(--accent-ai, #3b5bdb)'
    guideDot.style.boxShadow = '0 0 0 1.5px var(--dshb-rail, #14171d)'
    guideIconWrap.append(bookSvg, guideDot)

    const guideLabel = document.createElement('span')
    guideLabel.textContent = '使用指南'
    guideBtn.append(guideIconWrap, guideLabel)
    guideBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      if (overlayState.activeView === 'guide') {
        closeUserGuide()
      } else {
        setActiveView('guide')
      }
    })

    const footerDivider = document.createElement('span')
    footerDivider.setAttribute('aria-hidden', 'true')
    footerDivider.style.width = '1px'
    footerDivider.style.height = '12px'
    footerDivider.style.background = 'var(--dshb-border1, rgba(127, 127, 127, 0.24))'

    // Right half: 🐞 报障反馈 (preserves BOTS_INCIDENT_REPORT_ATTR & IncidentReportModal 100%)
    const incidentBtn = document.createElement('button')
    incidentBtn.type = 'button'
    incidentBtn.className = 'dshb-row'
    incidentBtn.setAttribute(BOTS_INCIDENT_REPORT_ATTR, 'true')
    incidentBtn.setAttribute('aria-label', '报障反馈')
    incidentBtn.style.height = '100%'
    incidentBtn.style.minHeight = '0'
    incidentBtn.style.padding = '0 6px'
    incidentBtn.style.border = 'none'
    incidentBtn.style.borderRadius = '0'
    incidentBtn.style.fontSize = '11px'
    incidentBtn.style.fontWeight = '500'
    incidentBtn.style.color = 'var(--dshb-muted, #8a909b)'
    incidentBtn.style.background = 'transparent'
    incidentBtn.style.display = 'inline-flex'
    incidentBtn.style.alignItems = 'center'
    incidentBtn.style.justifyContent = 'center'
    incidentBtn.style.gap = '5px'
    incidentBtn.style.whiteSpace = 'nowrap'
    incidentBtn.style.cursor = 'pointer'
    incidentBtn.title = '遇到卡顿、登录或发消息异常？一键脱敏反馈给技术支持'
    const incidentIconWrap = document.createElement('span')
    incidentIconWrap.style.display = 'inline-flex'
    incidentIconWrap.style.flex = 'none'
    const lifeSvg = document.createElementNS(ns, 'svg')
    lifeSvg.setAttribute('width', '13')
    lifeSvg.setAttribute('height', '13')
    lifeSvg.setAttribute('viewBox', '0 0 24 24')
    lifeSvg.setAttribute('fill', 'none')
    lifeSvg.setAttribute('stroke', 'currentColor')
    lifeSvg.setAttribute('stroke-width', '1.8')
    lifeSvg.setAttribute('stroke-linecap', 'round')
    lifeSvg.setAttribute('stroke-linejoin', 'round')
    lifeSvg.setAttribute('aria-hidden', 'true')
    const cOuter = document.createElementNS(ns, 'circle')
    cOuter.setAttribute('cx', '12')
    cOuter.setAttribute('cy', '12')
    cOuter.setAttribute('r', '9')
    const cInner = document.createElementNS(ns, 'circle')
    cInner.setAttribute('cx', '12')
    cInner.setAttribute('cy', '12')
    cInner.setAttribute('r', '3.5')
    const l1 = document.createElementNS(ns, 'path')
    l1.setAttribute('d', 'm4.93 4.93 4.24 4.24M14.83 14.83l4.24 4.24M14.83 9.17l4.24-4.24M4.93 19.07l4.24-4.24')
    lifeSvg.append(cOuter, cInner, l1)
    incidentIconWrap.append(lifeSvg)
    const incidentLabel = document.createElement('span')
    incidentLabel.textContent = '报障反馈'
    incidentBtn.append(incidentIconWrap, incidentLabel)
    incidentBtn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      renderIncidentModal(true)
    })

    footerSplit.append(guideBtn, footerDivider, incidentBtn)
    nav.append(footerSplit)
    footerSplitContainer = footerSplit
    userGuideButton = guideBtn
    userGuideDotSpan = guideDot
    incidentReportButton = incidentBtn
    renderUserGuideFooterState()

    // 3. Right-pane embedded Recruiting Suite overlay (zero React conflict with BotsPanel)
    const computedPos = window.getComputedStyle?.(contentPane)?.position
    if (!computedPos || computedPos === 'static') {
      contentPane.style.position = 'relative'
    }
    const overlay = document.createElement('div')
    overlay.setAttribute(BOTS_CALIBRATION_PANE_ATTR, 'true')
    overlay.className = 'dsh-recruiting-root'
    // Sync dark/light theme attribute from BotsPanel background so tokens always match host theme
    try {
      const bg = window.getComputedStyle?.(panel)?.backgroundColor ?? ''
      const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
        overlay.setAttribute('data-theme', lum < 128 ? 'dark' : 'light')
      }
    } catch {
      // Ignore computed style errors in jsdom
    }
    overlay.style.position = 'absolute'
    overlay.style.inset = '0'
    overlay.style.flexDirection = 'column'
    overlay.style.width = '100%'
    overlay.style.height = '100%'
    overlay.style.overflow = 'hidden'
    overlay.style.backgroundColor = 'var(--bg-canvas, #14171d)'
    overlay.style.color = 'var(--text-primary, #eceff4)'
    applyOverlayHostVisibility(overlay, false)
    contentPane.append(overlay)
    overlayDiv = overlay

    const subscribeOverlay = (listener: (state: OverlayViewState) => void) => {
      overlayListeners.add(listener)
      listener(overlayState)
      return () => {
        overlayListeners.delete(listener)
      }
    }

    reactRoot = createRoot(overlay)
    reactRoot.render(
      createElement(EmbeddedRecruitingSuiteOverlay, {
        apiClient: options.apiClient,
        browserBridge: options.getBrowserBridge?.() ?? null,
        subscribe: subscribeOverlay,
        onOpenZhiyuBatch: (batchId) => {
          setActiveView('zhiyu', batchId)
          options.onOpenZhiyuBatch(batchId)
        },
        onFocusAiChat: handleReturnToBotChat,
        onOpenBotChat: handleOpenBotChat,
        onZhiyuAuthChanged: (authenticated) => {
          zhiyuAuthenticated = authenticated
          renderBadgeAndDots()
        },
        onChannelStatusChanged: (st) => {
          if (!applyChannelStatusEventToCache(channelSlotCache, st)) {
            return
          }
          const perPlat = channelSlotStatuses.get(st.platform)
          const unresolvedForPlatform = [...activeBlockers.values()].filter(
            (b) => !b.resolvedAt && b.platform === st.platform
          )
          channelTones.set(
            st.platform,
            resolveAggregatedPlatformDotTone(
              perPlat ? [...perPlat.values()] : [st],
              unresolvedForPlatform
            )
          )
          guideLoggedInPlatformCount = computeLoggedInPlatformCountFromCache()
          guideReadinessLoaded = true
          renderBadgeAndDots()
        },
        onBeisenStatusChanged: (payload) => {
          applyBeisenSsePayloadCache(payload)
          renderBadgeAndDots()
          renderBeisenHeaderPill()
        },
        onCommissionStatusChanged: (st) => {
          commissionStatusCache = st
          commissionStatusLoadedOnce = true
          commissionStatusLastError = null
          commissionStatusLoadedAt = Date.now()
          renderBadgeAndDots()
          renderCommissionHeaderPill()
        },
        onNavigateFromGuide: (target: GuideNavigationTarget): boolean => {
          switch (target.kind) {
            case 'platform':
              setActiveView(target.platform)
              return true
            case 'calibration':
              setActiveView('calibration')
              return true
            case 'zhiyu':
              setActiveView('zhiyu')
              return true
            case 'beisen':
              if (!enableBeisenFeature) return false
              setActiveView('beisen', null, target.subView ?? null)
              return true
            case 'commission':
              if (!enableCommissionFeature) return false
              setActiveView('commission')
              return true
            case 'bot':
              if (target.handle === 'zp' && !findBotRowByHandle(mountedRail, 'zp')) {
                handleReturnToBotChat(target.prefillText)
              } else {
                handleOpenBotChat(target.handle, target.prefillText)
              }
              return true
            case 'incident':
              renderIncidentModal(true)
              return true
            case 'mobile-pairing':
              return openMobilePairingSettings()
          }
        },
        onCloseGuide: closeUserGuide,
        onGuideReadinessLoaded: (res) => {
          guideLoggedInPlatformCount = res.platforms.loggedInPlatformCount
          guideReadinessLoaded = true
          if (Array.isArray(res.disabledPlatforms)) {
            applyDisabledPlatformsVisibility(res.disabledPlatforms)
          }
          renderUserGuideFooterState()
        }
      })
    )

    // 4. Clicking any Bot row or native NavTile hides our overlay while keeping opened views alive
    railClickListener = (ev: Event) => {
      const target = ev.target as Element | null
      if (!target) return
      if (moreToggleButton && (target === moreToggleButton || moreToggleButton.contains(target))) {
        return
      }
      if (cliUpdateButton && (target === cliUpdateButton || cliUpdateButton.contains(target))) {
        return
      }
      if (
        footerSplitContainer &&
        (target === footerSplitContainer || footerSplitContainer.contains(target))
      ) {
        return
      }
      if (
        incidentReportButton &&
        (target === incidentReportButton || incidentReportButton.contains(target))
      ) {
        return
      }
      for (const btn of tileButtons.values()) {
        if (target === btn || btn.contains(target)) return
      }
      if (overlayState.activeView !== 'none') {
        const clickedNavOrBot = target.closest('button.dshb-row')
        if (clickedNavOrBot) {
          setActiveView('none')
        }
      }
      const primaryBtn = findPrimaryBotRow(mountedRail)
      if (primaryBtn && (target === primaryBtn || primaryBtn.contains(target))) {
        acknowledgeAllBlockers()
      } else {
        window.setTimeout(() => {
          if (!disposed) renderBlockerAlertsUi()
        }, 0)
      }
    }
    rail.addEventListener('click', railClickListener, true)

    incompatibleDetected = false
    notifyAvailability(true)
    renderBadgeAndDots()
    syncDispatcherHeaderSummaryToggle(contentPane)
    syncSettingsModalSummaryRow()
    syncSettingsModalMobileRelayCard()
    syncCommissionBotUi(contentPane)
    syncBeisenBotUi(contentPane)
    syncNewBotCommissionTemplateChip()
    renderBlockerAlertsUi()
    refreshSummaryPref()
    void refreshLiveStatuses()
  }

  let scanScheduled = false
  const scanDom = () => {
    scanScheduled = false
    if (disposed) return
    const lookup = findBotsPanelMountTargets(rootNode)
    if (lookup.status === 'ready') {
      mountIntoPanel(lookup.panel, lookup.rail, lookup.nav, lookup.contentPane)
    } else if (lookup.status === 'incompatible') {
      unmountFromPanel()
      incompatibleDetected = true
      notifyAvailability(false)
    } else if (mountedPanel) {
      unmountFromPanel()
    }
  }

  const scheduleScan = () => {
    if (disposed || scanScheduled) return
    scanScheduled = true
    window.requestAnimationFrame(scanDom)
  }

  // Probe whether `@kadaliao/dsh-bots` host routes are live on startup so standalone sidebar entries hide cleanly
  if (fetchFn) {
    void fetchFn('/__dsh_bots/state', { headers: { Accept: 'application/json' } })
      .then((res) => {
        if (!disposed && !incompatibleDetected) {
          notifyAvailability(res.ok)
        }
      })
      .catch(() => {
        if (!disposed) notifyAvailability(false)
      })
  }

  const isSelfInjectedTarget = (node: Node | null): boolean => {
    const el =
      node instanceof Element
        ? node
        : node?.parentElement ?? null
    if (!el) return false
    return Boolean(
      el.closest(
        `[${BOTS_SUMMARY_TOGGLE_ATTR}], [${BOTS_SUMMARY_SETTING_ATTR}], [${BOTS_BLOCKER_BANNER_ATTR}], [${BOTS_ZP_BLOCKER_BADGE_ATTR}], [${BOTS_BLOCKER_NOTIFY_SETTING_ATTR}], [${BOTS_MOBILE_RELAY_SETTING_ATTR}], [${BOTS_MORE_TOGGLE_ATTR}], [${BOTS_CLI_UPDATE_ATTR}], [${BOTS_FOOTER_SPLIT_ATTR}], [${BOTS_USER_GUIDE_ATTR}], [${BOTS_INCIDENT_REPORT_ATTR}], [${BOTS_INCIDENT_MODAL_ATTR}], [${BOTS_CALIBRATION_PANE_ATTR}], [${BOTS_COMMISSION_HEADER_ATTR}], [${BOTS_COMMISSION_CONNECTIONS_ATTR}], [${BOTS_COMMISSION_TEMPLATE_ATTR}], [${BOTS_BEISEN_HEADER_ATTR}], [${BOTS_BEISEN_CONNECTIONS_ATTR}]`
      )
    )
  }

  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          if (records.length > 0 && records.every((rec) => isSelfInjectedTarget(rec.target))) {
            return
          }
          scheduleScan()
        })
      : null
  if (observer && rootNode instanceof Node) {
    observer.observe(rootNode, { childList: true, subtree: true })
  }

  // Live SSE updates when Bot grabs candidates or channel login status changes
  const eventsUrl = options.apiClient.getChannelEventsUrl?.()
  if (eventsUrl && typeof EventSource !== 'undefined') {
    try {
      const es = new EventSource(eventsUrl)
      es.addEventListener('snapshot', (event: Event) => {
        try {
          const snap = JSON.parse(String((event as MessageEvent).data || '{}')) as {
            activeBlockers?: BlockerAlertItem[]
          }
          if (Array.isArray(snap?.activeBlockers)) {
            for (const item of snap.activeBlockers) {
              handleIncomingBlockerAlert(item, true)
            }
          }
        } catch {
          // Ignore malformed snapshot
        }
      })
      es.addEventListener('blocker_alert', (event: Event) => {
        try {
          const item = JSON.parse(String((event as MessageEvent).data || '{}')) as BlockerAlertItem
          handleIncomingBlockerAlert(item, false)
        } catch {
          // Ignore malformed blocker_alert payload
        }
      })
      es.addEventListener('blocker_resolved', (event: Event) => {
        try {
          const payload = JSON.parse(String((event as MessageEvent).data || '{}')) as {
            alertId?: string
            fingerprint?: string
          }
          handleResolvedBlockerEvent(payload)
        } catch {
          // Ignore malformed blocker_resolved payload
        }
      })
      es.addEventListener('batch_update', () => {
        void refreshLiveStatuses()
      })
      es.addEventListener('status', () => {
        void refreshLiveStatuses()
      })
      es.addEventListener('channel_status', () => {
        void refreshLiveStatuses()
      })
      es.addEventListener('beisen_status', (event: Event) => {
        const payload = parseBeisenStatusSsePayload(String((event as MessageEvent).data || '{}'))
        if (!payload) {
          void refreshLiveStatuses()
          return
        }
        applyBeisenSsePayloadCache(payload)
        renderBadgeAndDots()
        renderBeisenHeaderPill()
      })
      sseSource = es
    } catch {
      // Non-fatal; fallback interval still refreshes badges/dots
    }
  }
  pollTimer = setInterval(() => {
    if (mountedPanel) void refreshLiveStatuses()
  }, 25_000)

  const handleWindowFocusOrVisible = () => {
    if (disposed || !mountedPanel) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (isUserActivelyViewingZpChat()) {
      acknowledgeAllBlockers()
    } else {
      renderBlockerAlertsUi()
    }
    // Never re-trigger commission probes on window focus while keychain access is circuit-broken
    // (dismissing a macOS SecurityAgent modal itself returns focus to the Electron window).
    if (!enableCommissionFeature || commissionStatusCache?.keychainGuard?.blocked) return
    const nowMs = Date.now()
    if (nowMs - lastFocusRefreshAt < 15_000) return
    lastFocusRefreshAt = nowMs
    void refreshCommissionStatus(false)
  }
  window.addEventListener('focus', handleWindowFocusOrVisible)
  document.addEventListener('visibilitychange', handleWindowFocusOrVisible)

  scanDom()

  return () => {
    disposed = true
    unsubscribeFullWidth()
    window.removeEventListener('focus', handleWindowFocusOrVisible)
    document.removeEventListener('visibilitychange', handleWindowFocusOrVisible)
    observer?.disconnect()
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    sseSource?.close()
    sseSource = null
    unmountFromPanel()
  }
}

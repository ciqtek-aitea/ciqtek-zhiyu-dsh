import fs from 'node:fs/promises'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import type { InboxUnreadState } from './compact-card-projector.js'

export const DEFAULT_ROUND_TARGET_GREETS: Readonly<Record<PlatformId, number>> = Object.freeze({
  boss: 10,
  zhilian: 15,
  liepin: 8,
  '51job': 8
})

export const DEFAULT_ROUND_TIME_BUDGET_MINUTES = 20

export const DEFAULT_INBOX_RECONCILE_FRESH_MS = 20 * 60_000

export type RoundExitReason =
  | 'in_progress'
  | 'target_greets_reached'
  | 'time_budget_reached'
  | 'all_streams_exhausted'
  | 'outbound_reserve_reached'

export interface RoundDeliveryContext {
  deliveryId?: string | null
  deliveryStartedAtMs?: number | null
}

export interface RoundProgressSnapshot {
  roundId: string
  deliveryId: string | null
  deliveryStartedAt?: string
  platform: PlatformId
  accountId: string
  sessionId: string
  startedAt: string
  elapsedMinutes: number
  targetGreets: number
  timeBudgetMinutes: number
  pagesScanned: number
  freshCards: number
  visibleCards: number
  unshownFreshCards: number
  resumesRead: number
  greetsSucceeded: number
  attachmentsDownloaded: number
  zhiyuPushed: number
  invalidAttachBlocked: number
  streamsExhausted: number
  totalStreamsObserved: number
  allStreamsExhausted: boolean
  inboxReconciledAtMs: number | null
  pendingAttachmentsRemaining: number
  pendingRepliesRemaining: number
  inboxUnreadState: InboxUnreadState | null
  unknownUnreadSessions: number | null
  pendingHistoryChecksRemaining: number
  backstopCount: number
  outboundReserveReached: boolean
  targetMet: boolean
  exitReason: RoundExitReason
  progressBanner: string
}

export interface RoundTelemetryRecord {
  at: string
  roundId: string
  deliveryId?: string | null
  platform: PlatformId
  accountId: string
  exitReason: RoundExitReason
  wallSec: number
  pagesScanned: number
  freshCards: number
  visibleCards?: number
  unshownFreshCards?: number
  resumesRead: number
  greetsSucceeded: number
  hitRate: number
  attachmentsDownloaded: number
  zhiyuPushed: number
  invalidAttachBlocked: number
  streamsExhausted: number
}

export interface RoundTelemetrySummary {
  totalRounds: number
  avgGreetsPerRound: number
  avgResumesPerRound: number
  avgWallSec: number
  avgHitRate: number
  totalInvalidAttachBlocked: number
  byPlatform: Partial<
    Record<
      PlatformId,
      {
        rounds: number
        avgGreetsPerRound: number
        avgWallSec: number
        avgHitRate: number
        invalidAttachBlocked: number
      }
    >
  >
}

export interface RoundProgressTrackerOptions {
  workbenchDir: string
  now?: () => number
  targetGreetsByPlatform?: Partial<Record<PlatformId, number>>
  timeBudgetMinutes?: number
  /** Auto-start a fresh round if an existing round has been idle longer than this (default 25m). */
  roundIdleResetMs?: number
}

interface ActiveRoundState {
  roundId: string
  deliveryId: string | null
  platform: PlatformId
  accountId: string
  sessionId: string
  startedAtMs: number
  lastEventAtMs: number
  targetGreets: number
  timeBudgetMinutes: number
  pagesScanned: number
  freshCards: number
  visibleCards: number
  unshownFreshCards: number
  resumesRead: number
  greetsSucceeded: number
  attachmentsDownloaded: number
  zhiyuPushed: number
  invalidAttachBlocked: number
  observedStreams: Map<string, boolean>
  inboxReconciledAtMs: number | null
  pendingAttachmentsRemaining: number
  pendingRepliesRemaining: number
  inboxUnreadState: InboxUnreadState | null
  unknownUnreadSessions: number | null
  pendingHistoryChecksRemaining: number
  backstopCount: number
  outboundReserveReached: boolean
  flushedOnce: boolean
}

export type RoundProgressEvent =
  | {
      kind: 'sourcing_page'
      streamKey?: string
      freshCards?: number
      visibleCards?: number
      unshownFreshCards?: number
      exhausted?: boolean
    }
  | { kind: 'resume_read' }
  | { kind: 'greet_succeeded' }
  | { kind: 'attachment_downloaded' }
  | { kind: 'zhiyu_pushed'; count?: number }
  | { kind: 'invalid_attach_blocked' }
  | { kind: 'review_saved'; count?: number }
  | {
      kind: 'inbox_reconciled'
      pendingAttachments?: number
      pendingReplies?: number
      unreadState?: InboxUnreadState
      unknownUnreadSessions?: number | null
      pendingHistoryChecks?: number
      backstopCount?: number
    }
  | { kind: 'history_checked' }
  | { kind: 'reply_handled' }
  | { kind: 'outbound_reserve_reached' }

const DEFAULT_ROUND_IDLE_RESET_MS = 25 * 60_000

function roundKey(platform: PlatformId, accountId: string, sessionId: string): string {
  return `${platform}::${accountId || 'default'}::${sessionId || 'default'}`
}

function makeRoundId(platform: PlatformId, startedAtMs: number): string {
  const iso = new Date(startedAtMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `${platform}-${iso}`
}

function exitReasonLabelZh(reason: RoundExitReason): string {
  switch (reason) {
    case 'target_greets_reached':
      return '已达本轮打招呼目标'
    case 'time_budget_reached':
      return '已满本轮20分钟时间预算'
    case 'all_streams_exhausted':
      return '当前寻源词池已全部翻底'
    case 'outbound_reserve_reached':
      return '已达外发预留水位线，剩余额度留给收件与附件收割'
    default:
      return '进行中'
  }
}

export function formatRoundProgressBanner(snapshot: Omit<RoundProgressSnapshot, 'progressBanner'>): string {
  const elapsed = snapshot.elapsedMinutes.toFixed(1)
  const budget = snapshot.timeBudgetMinutes.toFixed(1)
  const unreadState: InboxUnreadState = snapshot.inboxUnreadState ?? 'verified'
  const isDegradedInbox =
    unreadState === 'unverified_fallback' || unreadState === 'partial_unread'
  const pendingChecks = Math.max(0, snapshot.pendingHistoryChecksRemaining ?? 0)
  const backstop = Math.max(0, snapshot.backstopCount ?? 0)
  let inboxPart: string
  if (snapshot.inboxReconciledAtMs === null) {
    inboxPart = '收件未清(请先调 recruit_channel_inbox) · '
  } else if (unreadState === 'unverified_fallback') {
    const unknownLabel =
      typeof snapshot.unknownUnreadSessions === 'number'
        ? String(snapshot.unknownUnreadSessions)
        : '?'
    inboxPart = `收件降级待核(未核验 ${unknownLabel} 人 · 推荐核查 ${pendingChecks} 人 · 待收附件 ${snapshot.pendingAttachmentsRemaining} / 待复 ${snapshot.pendingRepliesRemaining}) · `
  } else if (unreadState === 'partial_unread') {
    const unknownLabel =
      typeof snapshot.unknownUnreadSessions === 'number'
        ? String(snapshot.unknownUnreadSessions)
        : '?'
    inboxPart = `收件部分核验(未核验 ${unknownLabel} 人 · 推荐核查 ${pendingChecks} 人 · 待收附件 ${snapshot.pendingAttachmentsRemaining} / 待复 ${snapshot.pendingRepliesRemaining}) · `
  } else if (pendingChecks > 0) {
    inboxPart = `收件待核(推荐核查 ${pendingChecks} 人 · 待收附件 ${snapshot.pendingAttachmentsRemaining} / 待复 ${snapshot.pendingRepliesRemaining}) · `
  } else if (backstop > 0) {
    inboxPart = `收件已核(待收附件 ${snapshot.pendingAttachmentsRemaining} / 待复 ${snapshot.pendingRepliesRemaining} · 72h兜底 ${backstop} 人待抽查) · `
  } else {
    inboxPart = `收件已清(待收附件 ${snapshot.pendingAttachmentsRemaining} / 待复 ${snapshot.pendingRepliesRemaining}) · `
  }
  const unshownPart =
    snapshot.unshownFreshCards > 0
      ? ` · 待评估未展示新卡 ${snapshot.unshownFreshCards}`
      : ''
  if (snapshot.targetMet) {
    return `[本轮达标: ${inboxPart}已打招呼 ${snapshot.greetsSucceeded}/${snapshot.targetGreets} · 已读简历 ${snapshot.resumesRead}${unshownPart} · 已耗时 ${elapsed}/${budget}m · 退出原因: ${exitReasonLabelZh(snapshot.exitReason)} · 可落盘并结束本轮向 @zp 汇报]`
  }
  const highStepCheckpointHint =
    snapshot.pagesScanned >= 12 && snapshot.resumesRead >= 5
      ? ' · 建议先分批调 recruit_round_save_review 落盘当前阶段成果，避免单轮上下文过长'
      : ''
  const trailingGuidance =
    snapshot.inboxReconciledAtMs !== null && isDegradedInbox && pendingChecks > 0
      ? '请先对 recommendedHistoryChecks 与置顶候选人逐个调 recruit_channel_history 排查附件与回复，严禁跳过直接打招呼'
      : `目标未达标，请继续翻页/换词/串行切岗，勿提前结束${highStepCheckpointHint}`
  return `[本轮进度: ${inboxPart}已打招呼 ${snapshot.greetsSucceeded}/${snapshot.targetGreets} · 已读简历 ${snapshot.resumesRead}${unshownPart} · 已耗时 ${elapsed}/${budget}m · ${trailingGuidance}]`
}

/**
 * Product-level deterministic round progress tracker & zero-PII efficiency telemetry store.
 * Tracks per-round sourcing KPIs across all 4 platforms and injects structured progress feedback
 * into tool results so any model reliably works through target greets / time budget without early-stop.
 */
export class RoundProgressTracker {
  private readonly workbenchDir: string
  private readonly now: () => number
  private readonly targetGreetsByPlatform: Record<PlatformId, number>
  private readonly timeBudgetMinutes: number
  private readonly roundIdleResetMs: number
  private readonly activeRounds = new Map<string, ActiveRoundState>()
  private readonly sessionDeliveries = new Map<
    string,
    { deliveryId: string; startedAtMs: number }
  >()

  constructor(options: RoundProgressTrackerOptions) {
    this.workbenchDir = options.workbenchDir
    this.now = options.now ?? (() => Date.now())
    this.targetGreetsByPlatform = {
      ...DEFAULT_ROUND_TARGET_GREETS,
      ...(options.targetGreetsByPlatform ?? {})
    }
    this.timeBudgetMinutes = Math.max(1, options.timeBudgetMinutes ?? DEFAULT_ROUND_TIME_BUDGET_MINUTES)
    this.roundIdleResetMs = Math.max(60_000, options.roundIdleResetMs ?? DEFAULT_ROUND_IDLE_RESET_MS)
  }

  getTelemetryFilePath(): string {
    return path.join(this.workbenchDir, 'rounds', 'efficiency-telemetry.jsonl')
  }

  /**
   * Registers the start of a discrete scheduled or interactive turn delivery for `sessionId`.
   * Any prior active round in the same session with a different `deliveryId` is settled immediately,
   * eliminating the 25-minute idle heuristic bug on 30-minute recurring schedules.
   */
  beginTurnDelivery(
    sessionId: string,
    deliveryId: string,
    startedAtMs?: number
  ): void {
    const cleanSession = (sessionId || 'default').trim() || 'default'
    const cleanDelivery = deliveryId.trim()
    if (!cleanDelivery) return
    const effectiveStartedAtMs =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs > 0
        ? startedAtMs
        : this.now()
    this.sessionDeliveries.set(cleanSession, {
      deliveryId: cleanDelivery,
      startedAtMs: effectiveStartedAtMs
    })
    for (const [key, state] of [...this.activeRounds.entries()]) {
      if (state.sessionId === cleanSession && state.deliveryId !== cleanDelivery) {
        if (!state.flushedOnce) {
          state.flushedOnce = true
          void this.persistTelemetryRecord(this.toSnapshot(state)).catch(() => undefined)
        }
        this.activeRounds.delete(key)
      }
    }
  }

  /**
   * Settles and flushes all active rounds associated with `sessionId` when a turn ends, aborts, or errors.
   */
  async endTurnDelivery(
    sessionId: string,
    deliveryId?: string | null
  ): Promise<RoundTelemetryRecord[]> {
    const cleanSession = (sessionId || 'default').trim() || 'default'
    const cleanDelivery = typeof deliveryId === 'string' && deliveryId.trim() ? deliveryId.trim() : null
    const current = this.sessionDeliveries.get(cleanSession)
    if (!cleanDelivery || !current || current.deliveryId === cleanDelivery) {
      this.sessionDeliveries.delete(cleanSession)
    }
    const flushed: RoundTelemetryRecord[] = []
    for (const [key, state] of [...this.activeRounds.entries()]) {
      if (state.sessionId !== cleanSession) continue
      if (cleanDelivery && state.deliveryId && state.deliveryId !== cleanDelivery) continue
      const snapshot = this.toSnapshot(state)
      if (!state.flushedOnce) {
        state.flushedOnce = true
        const rec = await this.persistTelemetryRecord(snapshot).catch(() => null)
        if (rec) flushed.push(rec)
      }
      this.activeRounds.delete(key)
    }
    return flushed
  }

  getActiveDeliveryForSession(
    sessionId: string
  ): { deliveryId: string; startedAtMs: number } | null {
    const cleanSession = (sessionId || 'default').trim() || 'default'
    return this.sessionDeliveries.get(cleanSession) ?? null
  }

  private getOrCreateRound(
    platform: PlatformId,
    accountId: string,
    sessionId: string,
    deliveryCtx?: RoundDeliveryContext
  ): ActiveRoundState {
    const cleanSession = sessionId || 'default'
    const key = roundKey(platform, accountId, cleanSession)
    const nowMs = this.now()
    const registeredDelivery = this.sessionDeliveries.get(cleanSession)
    const effectiveDeliveryId =
      (typeof deliveryCtx?.deliveryId === 'string' && deliveryCtx.deliveryId.trim()
        ? deliveryCtx.deliveryId.trim()
        : null) ??
      registeredDelivery?.deliveryId ??
      null
    const effectiveStartedAtMs =
      (typeof deliveryCtx?.deliveryStartedAtMs === 'number' &&
      Number.isFinite(deliveryCtx.deliveryStartedAtMs) &&
      deliveryCtx.deliveryStartedAtMs > 0
        ? deliveryCtx.deliveryStartedAtMs
        : null) ??
      registeredDelivery?.startedAtMs ??
      nowMs

    const existing = this.activeRounds.get(key)
    if (effectiveDeliveryId) {
      if (existing && existing.deliveryId === effectiveDeliveryId) {
        return existing
      }
    } else if (existing && nowMs - existing.lastEventAtMs <= this.roundIdleResetMs) {
      return existing
    }
    if (existing && !existing.flushedOnce) {
      existing.flushedOnce = true
      void this.persistTelemetryRecord(this.toSnapshot(existing)).catch(() => undefined)
    }
    const startMs = effectiveDeliveryId ? effectiveStartedAtMs : nowMs
    const fresh: ActiveRoundState = {
      roundId: makeRoundId(platform, startMs),
      deliveryId: effectiveDeliveryId,
      platform,
      accountId: accountId || 'default',
      sessionId: cleanSession,
      startedAtMs: startMs,
      lastEventAtMs: nowMs,
      targetGreets: this.targetGreetsByPlatform[platform] ?? 10,
      timeBudgetMinutes: this.timeBudgetMinutes,
      pagesScanned: 0,
      freshCards: 0,
      visibleCards: 0,
      unshownFreshCards: 0,
      resumesRead: 0,
      greetsSucceeded: 0,
      attachmentsDownloaded: 0,
      zhiyuPushed: 0,
      invalidAttachBlocked: 0,
      observedStreams: new Map<string, boolean>(),
      inboxReconciledAtMs: null,
      pendingAttachmentsRemaining: 0,
      pendingRepliesRemaining: 0,
      inboxUnreadState: null,
      unknownUnreadSessions: null,
      pendingHistoryChecksRemaining: 0,
      backstopCount: 0,
      outboundReserveReached: false,
      flushedOnce: false
    }
    this.activeRounds.set(key, fresh)
    return fresh
  }

  private toSnapshot(state: ActiveRoundState): RoundProgressSnapshot {
    const nowMs = this.now()
    const elapsedMinutes = Math.max(0, Math.round(((nowMs - state.startedAtMs) / 60_000) * 10) / 10)
    const totalStreamsObserved = state.observedStreams.size
    let streamsExhausted = 0
    for (const exhausted of state.observedStreams.values()) {
      if (exhausted) streamsExhausted += 1
    }
    const allStreamsExhausted =
      totalStreamsObserved > 0 && streamsExhausted === totalStreamsObserved

    let exitReason: RoundExitReason = 'in_progress'
    if (state.outboundReserveReached) {
      exitReason = 'outbound_reserve_reached'
    } else if (state.greetsSucceeded >= state.targetGreets) {
      exitReason = 'target_greets_reached'
    } else if (elapsedMinutes >= state.timeBudgetMinutes) {
      exitReason = 'time_budget_reached'
    } else if (allStreamsExhausted) {
      exitReason = 'all_streams_exhausted'
    }

    const targetMet = exitReason !== 'in_progress'
    const base: Omit<RoundProgressSnapshot, 'progressBanner'> = {
      roundId: state.roundId,
      deliveryId: state.deliveryId,
      ...(state.deliveryId ? { deliveryStartedAt: new Date(state.startedAtMs).toISOString() } : {}),
      platform: state.platform,
      accountId: state.accountId,
      sessionId: state.sessionId,
      startedAt: new Date(state.startedAtMs).toISOString(),
      elapsedMinutes,
      targetGreets: state.targetGreets,
      timeBudgetMinutes: state.timeBudgetMinutes,
      pagesScanned: state.pagesScanned,
      freshCards: state.freshCards,
      visibleCards: state.visibleCards,
      unshownFreshCards: state.unshownFreshCards,
      resumesRead: state.resumesRead,
      greetsSucceeded: state.greetsSucceeded,
      attachmentsDownloaded: state.attachmentsDownloaded,
      zhiyuPushed: state.zhiyuPushed,
      invalidAttachBlocked: state.invalidAttachBlocked,
      streamsExhausted,
      totalStreamsObserved,
      allStreamsExhausted,
      inboxReconciledAtMs: state.inboxReconciledAtMs,
      pendingAttachmentsRemaining: state.pendingAttachmentsRemaining,
      pendingRepliesRemaining: state.pendingRepliesRemaining,
      inboxUnreadState: state.inboxUnreadState,
      unknownUnreadSessions: state.unknownUnreadSessions,
      pendingHistoryChecksRemaining: state.pendingHistoryChecksRemaining,
      backstopCount: state.backstopCount,
      outboundReserveReached: state.outboundReserveReached,
      targetMet,
      exitReason
    }
    return {
      ...base,
      progressBanner: formatRoundProgressBanner(base)
    }
  }

  recordEvent(
    platform: PlatformId,
    accountId: string,
    sessionId: string,
    event: RoundProgressEvent,
    deliveryCtx?: RoundDeliveryContext
  ): RoundProgressSnapshot {
    const state = this.getOrCreateRound(platform, accountId, sessionId, deliveryCtx)
    state.lastEventAtMs = this.now()

    switch (event.kind) {
      case 'sourcing_page': {
        state.pagesScanned += 1
        const pageFresh = Math.max(0, Math.trunc(event.freshCards ?? 0))
        const pageVisible =
          typeof event.visibleCards === 'number' && Number.isFinite(event.visibleCards)
            ? Math.max(0, Math.min(pageFresh, Math.trunc(event.visibleCards)))
            : pageFresh
        const pageUnshown =
          typeof event.unshownFreshCards === 'number' && Number.isFinite(event.unshownFreshCards)
            ? Math.max(0, Math.trunc(event.unshownFreshCards))
            : Math.max(0, pageFresh - pageVisible)
        state.freshCards += pageFresh
        state.visibleCards += pageVisible
        state.unshownFreshCards += pageUnshown
        if (event.streamKey) {
          state.observedStreams.set(event.streamKey, event.exhausted === true)
        }
        break
      }
      case 'resume_read':
        state.resumesRead += 1
        break
      case 'greet_succeeded':
        state.greetsSucceeded += 1
        break
      case 'attachment_downloaded':
        state.attachmentsDownloaded += 1
        state.pendingAttachmentsRemaining = Math.max(0, state.pendingAttachmentsRemaining - 1)
        break
      case 'zhiyu_pushed':
        state.zhiyuPushed += Math.max(1, Math.trunc(event.count ?? 1))
        break
      case 'invalid_attach_blocked':
        state.invalidAttachBlocked += 1
        break
      case 'review_saved':
        break
      case 'inbox_reconciled':
        state.inboxReconciledAtMs = state.lastEventAtMs
        state.pendingAttachmentsRemaining = Math.max(0, Math.trunc(event.pendingAttachments ?? 0))
        state.pendingRepliesRemaining = Math.max(0, Math.trunc(event.pendingReplies ?? 0))
        state.inboxUnreadState = event.unreadState ?? 'verified'
        state.unknownUnreadSessions =
          typeof event.unknownUnreadSessions === 'number' &&
          Number.isFinite(event.unknownUnreadSessions)
            ? Math.max(0, Math.trunc(event.unknownUnreadSessions))
            : null
        state.pendingHistoryChecksRemaining = Math.max(
          0,
          Math.trunc(event.pendingHistoryChecks ?? 0)
        )
        state.backstopCount = Math.max(0, Math.trunc(event.backstopCount ?? 0))
        break
      case 'history_checked':
        state.pendingHistoryChecksRemaining = Math.max(0, state.pendingHistoryChecksRemaining - 1)
        break
      case 'reply_handled':
        state.pendingRepliesRemaining = Math.max(0, state.pendingRepliesRemaining - 1)
        break
      case 'outbound_reserve_reached':
        state.outboundReserveReached = true
        break
    }

    const snapshot = this.toSnapshot(state)
    if (snapshot.targetMet && !state.flushedOnce) {
      state.flushedOnce = true
      void this.persistTelemetryRecord(snapshot).catch(() => undefined)
    }
    return snapshot
  }

  getSnapshot(
    platform: PlatformId,
    accountId: string,
    sessionId: string
  ): RoundProgressSnapshot | null {
    const state = this.activeRounds.get(roundKey(platform, accountId, sessionId))
    if (!state) return null
    return this.toSnapshot(state)
  }

  /**
   * Returns true if `(platform, accountId, sessionId)` has completed an inbox reconciliation
   * within `freshWindowMs` (default 20 minutes). Strictly scoped by platform + accountId + sessionId.
   */
  isInboxReconcileFresh(
    platform: PlatformId,
    accountId: string,
    sessionId: string,
    freshWindowMs = DEFAULT_INBOX_RECONCILE_FRESH_MS
  ): boolean {
    const state = this.activeRounds.get(roundKey(platform, accountId, sessionId))
    if (!state || state.inboxReconciledAtMs === null) return false
    const nowMs = this.now()
    if (nowMs - state.lastEventAtMs > this.roundIdleResetMs) return false
    return nowMs - state.inboxReconciledAtMs <= freshWindowMs
  }

  listActiveSnapshots(): RoundProgressSnapshot[] {
    return [...this.activeRounds.values()].map((s) => this.toSnapshot(s))
  }

  async flushRound(
    platform: PlatformId,
    accountId: string,
    sessionId: string
  ): Promise<RoundTelemetryRecord | null> {
    const key = roundKey(platform, accountId, sessionId)
    const state = this.activeRounds.get(key)
    if (!state) return null
    const snapshot = this.toSnapshot(state)
    state.flushedOnce = true
    const rec = await this.persistTelemetryRecord(snapshot)
    this.activeRounds.delete(key)
    return rec
  }

  private async persistTelemetryRecord(
    snapshot: RoundProgressSnapshot
  ): Promise<RoundTelemetryRecord> {
    const wallSec = Math.max(0, Math.round(snapshot.elapsedMinutes * 60))
    const hitRate =
      snapshot.resumesRead > 0
        ? Math.round((snapshot.greetsSucceeded / snapshot.resumesRead) * 100) / 100
        : 0
    // Strictly zero-PII numeric/enum telemetry record only
    const record: RoundTelemetryRecord = {
      at: new Date(this.now()).toISOString(),
      roundId: snapshot.roundId,
      ...(snapshot.deliveryId ? { deliveryId: snapshot.deliveryId } : {}),
      platform: snapshot.platform,
      accountId: snapshot.accountId,
      exitReason: snapshot.exitReason,
      wallSec,
      pagesScanned: snapshot.pagesScanned,
      freshCards: snapshot.freshCards,
      visibleCards: snapshot.visibleCards,
      unshownFreshCards: snapshot.unshownFreshCards,
      resumesRead: snapshot.resumesRead,
      greetsSucceeded: snapshot.greetsSucceeded,
      hitRate,
      attachmentsDownloaded: snapshot.attachmentsDownloaded,
      zhiyuPushed: snapshot.zhiyuPushed,
      invalidAttachBlocked: snapshot.invalidAttachBlocked,
      streamsExhausted: snapshot.streamsExhausted
    }
    const filePath = this.getTelemetryFilePath()
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
    await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 })
    return record
  }

  async readRecentTelemetry(limit = 50): Promise<{
    records: RoundTelemetryRecord[]
    summary: RoundTelemetrySummary
    activeRounds: RoundProgressSnapshot[]
  }> {
    const filePath = this.getTelemetryFilePath()
    const records: RoundTelemetryRecord[] = []
    try {
      const text = await fs.readFile(filePath, 'utf8')
      const lines = text.split('\n').filter((l) => l.trim().length > 0)
      for (const line of lines.slice(-Math.max(1, limit))) {
        try {
          const parsed = JSON.parse(line) as RoundTelemetryRecord
          if (parsed && typeof parsed.roundId === 'string' && typeof parsed.platform === 'string') {
            records.push(parsed)
          }
        } catch {
          // ignore corrupted line
        }
      }
    } catch {
      // No telemetry file yet
    }

    const totalRounds = records.length
    const sumGreets = records.reduce((acc, r) => acc + (r.greetsSucceeded || 0), 0)
    const sumResumes = records.reduce((acc, r) => acc + (r.resumesRead || 0), 0)
    const sumWall = records.reduce((acc, r) => acc + (r.wallSec || 0), 0)
    const sumHit = records.reduce((acc, r) => acc + (r.hitRate || 0), 0)
    const totalInvalidAttachBlocked = records.reduce(
      (acc, r) => acc + (r.invalidAttachBlocked || 0),
      0
    )

    const byPlatform: RoundTelemetrySummary['byPlatform'] = {}
    for (const plat of ['boss', 'zhilian', 'liepin', '51job'] as const) {
      const sub = records.filter((r) => r.platform === plat)
      if (sub.length === 0) continue
      byPlatform[plat] = {
        rounds: sub.length,
        avgGreetsPerRound:
          Math.round((sub.reduce((a, r) => a + r.greetsSucceeded, 0) / sub.length) * 10) / 10,
        avgWallSec: Math.round(sub.reduce((a, r) => a + r.wallSec, 0) / sub.length),
        avgHitRate:
          Math.round((sub.reduce((a, r) => a + r.hitRate, 0) / sub.length) * 100) / 100,
        invalidAttachBlocked: sub.reduce((a, r) => a + (r.invalidAttachBlocked || 0), 0)
      }
    }

    return {
      records,
      summary: {
        totalRounds,
        avgGreetsPerRound: totalRounds ? Math.round((sumGreets / totalRounds) * 10) / 10 : 0,
        avgResumesPerRound: totalRounds ? Math.round((sumResumes / totalRounds) * 10) / 10 : 0,
        avgWallSec: totalRounds ? Math.round(sumWall / totalRounds) : 0,
        avgHitRate: totalRounds ? Math.round((sumHit / totalRounds) * 100) / 100 : 0,
        totalInvalidAttachBlocked,
        byPlatform
      },
      activeRounds: this.listActiveSnapshots()
    }
  }
}

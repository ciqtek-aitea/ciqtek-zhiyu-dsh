import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import type { InboxUnreadState } from './compact-card-projector.js'
import {
  collectDistinctJobIds,
  computeAmbiguousTitlesFromGroups,
  isNumericEncryptedJobIdPair,
  isPureNumericJobId,
  normalizeCanonicalJobTitle,
  type JobAliasGroupInput
} from './job-rotation-store.js'

export const DEFAULT_ROUND_TARGET_GREETS: Readonly<Record<PlatformId, number>> = Object.freeze({
  boss: 10,
  zhilian: 15,
  liepin: 8,
  '51job': 8
})

/**
 * Legacy constant kept solely for backward-compatible optional caller signatures.
 * Same-round inbox reconcile no longer expires mid-round (goal-driven execution).
 */
export const DEFAULT_INBOX_RECONCILE_FRESH_MS = Number.POSITIVE_INFINITY

export type RoundExitReason =
  | 'in_progress'
  | 'target_greets_reached'
  | 'all_streams_exhausted'
  | 'outbound_reserve_reached'

export interface RoundJobProgressItem {
  jobId: string
  jobTitle?: string
  targetGreets: number
  greetsSucceeded: number
  resumesRead: number
  pagesScanned: number
  exhausted: boolean
}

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
  /** Neutral wall-clock elapsed minutes (observational only; NEVER triggers round exit). */
  elapsedMinutes: number
  /** Neutral sourcing-only elapsed minutes decoupled from inbox/history/download time. */
  sourcingElapsedMinutes: number
  targetGreets: number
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
  /** Per-job progress breakdown within the current round (prevents multi-job starvation). */
  jobProgress: RoundJobProgressItem[]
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
  /** @deprecated Ignored — rounds are strictly goal-driven with no arbitrary time cap. */
  timeBudgetMinutes?: number
  /** Auto-start a fresh round if an existing delivery-less round has been idle longer than this (default 25m). */
  roundIdleResetMs?: number
}

interface ActiveJobProgressState {
  jobId: string
  jobTitle?: string
  targetGreets: number
  greetsSucceeded: number
  resumesRead: number
  pagesScanned: number
  observedStreams: Map<string, boolean>
  plannedStreams: Set<string>
}

interface ActiveRoundState {
  roundId: string
  deliveryId: string | null
  platform: PlatformId
  accountId: string
  sessionId: string
  startedAtMs: number
  sourcingStartedAtMs: number | null
  lastEventAtMs: number
  targetGreets: number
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
  /** Per-job progress map keyed by normalized jobId (prevents job-1 from starving job-2..N). */
  jobs: Map<string, ActiveJobProgressState>
  /** A06: Independent per-page unshown backlog so a new page never clears an earlier page's backlog! */
  unshownByPage: Map<string, number>
  /** A06: Total fresh cards captured for each page so remaining unshown count derives from exact delivered index coverage. */
  pageFreshTotalByPage: Map<string, number>
  /** A06: Exact set of zero-based snapshot indices delivered per page (prevents out-of-range offsets from clearing backlog). */
  deliveredIndicesByPage: Map<string, Set<number>>
  /** Tracks which localOffset windows were already counted per page to prevent duplicate double-counting. */
  seenWindowsByPage: Map<string, Set<number>>
  /** Most recent pageKey per streamKey for localContinuation calls omitting explicit pageId. */
  latestPageKeyByStream: Map<string, string>
  /** Planned complementary streams (e.g., Zhilian 综合排序) that must be visited before declaring `all_streams_exhausted`. */
  plannedStreams: Set<string>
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
      jobId?: string | null
      encryptJobId?: string | null
      aliasJobIds?: ReadonlyArray<string | null | undefined>
      jobTitle?: string | null
      jobTargetGreets?: number
      /** Opaque page/batch identifier keeping each page's unshown backlog independent (A06). */
      pageId?: string
      /** Zero-based window offset for deduplicating repeated localContinuation calls (A06). */
      windowOffset?: number
      freshCards?: number
      visibleCards?: number
      unshownFreshCards?: number
      exhausted?: boolean
      /** True when serving a local continuation slice of an already-fetched page (does not double-count pagesScanned or freshCards). */
      localContinuation?: boolean
      /** Optional planned complementary streams (e.g. complementary sort) required before all_streams_exhausted. */
      plannedStreams?: readonly string[]
    }
  | {
      kind: 'register_jobs'
      jobs: ReadonlyArray<{
        jobId: string
        encryptJobId?: string | null
        aliasJobIds?: ReadonlyArray<string | null | undefined>
        linkedPlatformJobIds?: ReadonlyArray<string | null | undefined>
        jobTitle?: string | null
        targetGreets?: number
      }>
    }
  | {
      kind: 'resume_read'
      jobId?: string | null
      encryptJobId?: string | null
      aliasJobIds?: ReadonlyArray<string | null | undefined>
      jobTitle?: string | null
      jobTargetGreets?: number
    }
  | {
      kind: 'greet_succeeded'
      jobId?: string | null
      encryptJobId?: string | null
      aliasJobIds?: ReadonlyArray<string | null | undefined>
      jobTitle?: string | null
      jobTargetGreets?: number
    }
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
      isPartialOrIncomplete?: boolean
    }
  | { kind: 'history_checked' }
  | { kind: 'reply_handled' }
  | { kind: 'outbound_reserve_reached' }

const DEFAULT_ROUND_IDLE_RESET_MS = 25 * 60_000
const MAX_ACTIVE_ROUNDS = 200
const MAX_SESSION_DELIVERIES = 200
const MAX_SETTLED_DELIVERIES = 500
const ORPHAN_ROUND_TTL_MS = 4 * 60 * 60_000

let roundIdCounter = 0

/** Normalizes empty or legacy `'__default__'` session markers to canonical `'default'`. */
export function normalizeTrackerSessionKey(sessionId?: string | null): string {
  const clean = (sessionId ?? '').trim()
  if (!clean || clean === '__default__') return 'default'
  return clean
}

/** Generates an opaque, zero-PII random delivery identifier (never embeds session keys). */
export function generateOpaqueDeliveryId(): string {
  return `del_${randomUUID().replace(/-/g, '').slice(0, 16)}`
}

/**
 * C01: Ensures persisted `deliveryId` is always an opaque hash/token (never raw caller strings
 * that might embed session keys, user handles, or PII).
 */
export function toOpaquePersistedDeliveryId(raw?: string | null): string | undefined {
  const clean = typeof raw === 'string' ? raw.trim() : ''
  if (!clean) return undefined
  if (/^del_[0-9a-f]{12,24}$/.test(clean)) return clean
  return `del_${createHash('sha256').update(clean).digest('hex').slice(0, 16)}`
}

function settledDeliveryKey(sessionId: string, deliveryId: string): string {
  return `${normalizeTrackerSessionKey(sessionId)}::${deliveryId}`
}

function roundKey(platform: PlatformId, accountId: string, sessionId: string): string {
  return `${platform}::${accountId || 'default'}::${normalizeTrackerSessionKey(sessionId)}`
}

function makeRoundId(platform: PlatformId, startedAtMs: number, accountId = 'default'): string {
  const iso = new Date(startedAtMs)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  roundIdCounter = (roundIdCounter + 1) % 100_000
  const slotSafe = (accountId || 'default').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 12) || 'default'
  const seq = String(roundIdCounter).padStart(3, '0')
  return `${platform}-${slotSafe}-${iso}-${seq}`
}

function exitReasonLabelZh(reason: RoundExitReason): string {
  switch (reason) {
    case 'target_greets_reached':
      return '已达本轮全部目标岗位打招呼目标'
    case 'all_streams_exhausted':
      return '当前寻源词池已全部翻底'
    case 'outbound_reserve_reached':
      return '已达平台真实安全/外发预留水位线，剩余额度留给收件与附件收割'
    default:
      return '进行中'
  }
}

export function formatRoundProgressBanner(snapshot: Omit<RoundProgressSnapshot, 'progressBanner'>): string {
  const elapsed = snapshot.elapsedMinutes.toFixed(1)
  const sourcingElapsed = snapshot.sourcingElapsedMinutes.toFixed(1)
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
  const jobProgressList = snapshot.jobProgress ?? []
  const perJobPart =
    jobProgressList.length > 0
      ? ` · 分岗进度: ${jobProgressList
          .slice(0, 5)
          .map((j) => {
            const label = (j.jobTitle || j.jobId).slice(0, 14)
            const suffix = j.exhausted && j.greetsSucceeded < j.targetGreets ? '(已见底)' : ''
            return `${label} ${j.greetsSucceeded}/${j.targetGreets}${suffix}`
          })
          .join(' | ')}${jobProgressList.length > 5 ? ` 等${jobProgressList.length}岗` : ''}`
      : ''
  const effectiveTargetGreets =
    jobProgressList.length > 1
      ? jobProgressList.reduce((sum, j) => sum + j.targetGreets, 0)
      : jobProgressList.length === 1
        ? jobProgressList[0]!.targetGreets
        : snapshot.targetGreets
  const timingPart =
    snapshot.sourcingElapsedMinutes > 0 && snapshot.sourcingElapsedMinutes + 0.5 < snapshot.elapsedMinutes
      ? `已运行 ${elapsed}m(寻源 ${sourcingElapsed}m)`
      : `已运行 ${elapsed}m`
  if (snapshot.targetMet) {
    return `[本轮达标: ${inboxPart}已打招呼 ${snapshot.greetsSucceeded}/${effectiveTargetGreets} · 已读简历 ${snapshot.resumesRead}${perJobPart}${unshownPart} · ${timingPart} · 退出原因: ${exitReasonLabelZh(snapshot.exitReason)} · 可落盘并结束本轮向 @zp 汇报]`
  }
  const highStepCheckpointHint =
    snapshot.pagesScanned >= 12 && snapshot.resumesRead >= 5
      ? ' · 建议先分批调 recruit_round_save_review 落盘当前阶段成果，避免单轮上下文过长'
      : ''
  const trailingGuidance =
    snapshot.inboxReconciledAtMs !== null && isDegradedInbox && pendingChecks > 0
      ? '请先对 recommendedHistoryChecks 与置顶候选人逐个调 recruit_channel_history 排查附件与回复，严禁跳过直接打招呼'
      : `目标未达标（纯目标驱动无时间上限），请继续翻页/换词/串行切岗，勿提前结束${highStepCheckpointHint}`
  return `[本轮进度: ${inboxPart}已打招呼 ${snapshot.greetsSucceeded}/${effectiveTargetGreets} · 已读简历 ${snapshot.resumesRead}${perJobPart}${unshownPart} · ${timingPart} · ${trailingGuidance}]`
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
  private readonly roundIdleResetMs: number
  private readonly activeRounds = new Map<string, ActiveRoundState>()
  private readonly jobAliasToCanonicalBySlot = new Map<string, Map<string, string>>()
  private readonly jobTitleByCanonicalBySlot = new Map<string, Map<string, string>>()
  private readonly ambiguousJobTitlesBySlot = new Map<string, Set<string>>()
  private readonly sessionDeliveries = new Map<
    string,
    { deliveryId: string; deliveryEpoch: number; startedAtMs: number }
  >()
  private readonly settledDeliveries = new Map<
    string,
    { sessionId: string; deliveryEpoch: number; settledAtMs: number }
  >()
  private deliveryEpochSeq = 0
  private readonly actionOutcomeCounts = {
    primarySucceeded: 0,
    primaryFailed: 0,
    sideEffectAutoMarkReadSucceeded: 0,
    sideEffectAutoMarkReadSkipped: 0,
    sideEffectOnlineExportCompleted: 0,
    sideEffectOnlineExportDeferred: 0,
    sideEffectOnlineExportFailed: 0
  }

  constructor(options: RoundProgressTrackerOptions) {
    this.workbenchDir = options.workbenchDir
    this.now = options.now ?? (() => Date.now())
    this.targetGreetsByPlatform = {
      ...DEFAULT_ROUND_TARGET_GREETS,
      ...(options.targetGreetsByPlatform ?? {})
    }
    this.roundIdleResetMs = Math.max(60_000, options.roundIdleResetMs ?? DEFAULT_ROUND_IDLE_RESET_MS)
  }

  getTelemetryFilePath(): string {
    return path.join(this.workbenchDir, 'rounds', 'efficiency-telemetry.jsonl')
  }

  private pruneBoundedState(nowMs: number): void {
    // Prune stale orphaned active rounds exceeding 4h TTL or max capacity
    if (this.activeRounds.size > MAX_ACTIVE_ROUNDS) {
      const sorted = [...this.activeRounds.entries()].sort(
        (a, b) => a[1].lastEventAtMs - b[1].lastEventAtMs
      )
      for (const [key, st] of sorted) {
        if (
          this.activeRounds.size <= MAX_ACTIVE_ROUNDS &&
          nowMs - st.lastEventAtMs <= ORPHAN_ROUND_TTL_MS
        ) {
          break
        }
        this.activeRounds.delete(key)
      }
    } else {
      for (const [key, st] of [...this.activeRounds.entries()]) {
        if (nowMs - st.lastEventAtMs > ORPHAN_ROUND_TTL_MS) {
          this.activeRounds.delete(key)
        }
      }
    }
    while (this.settledDeliveries.size > MAX_SETTLED_DELIVERIES) {
      const oldestKey = this.settledDeliveries.keys().next().value
      if (!oldestKey) break
      this.settledDeliveries.delete(oldestKey)
    }
    // B02: Bound `sessionDeliveries` for abnormally unended turns so memory never grows unboundedly
    for (const [sessKey, del] of [...this.sessionDeliveries.entries()]) {
      if (nowMs - del.startedAtMs > ORPHAN_ROUND_TTL_MS) {
        this.sessionDeliveries.delete(sessKey)
      }
    }
    while (this.sessionDeliveries.size > MAX_SESSION_DELIVERIES) {
      const oldestKey = this.sessionDeliveries.keys().next().value
      if (!oldestKey) break
      this.sessionDeliveries.delete(oldestKey)
    }
  }

  /**
   * Registers the start of a discrete scheduled or interactive turn delivery for `sessionId`.
   * Any prior active round in the same session with a different `deliveryId` is synchronously
   * detached before asynchronous telemetry persistence, eliminating both the 25-minute idle
   * heuristic bug and endTurnDelivery-vs-beginTurnDelivery race conditions.
   */
  beginTurnDelivery(
    sessionId: string,
    deliveryId?: string | null,
    startedAtMs?: number
  ): { deliveryId: string; deliveryEpoch: number; startedAtMs: number } {
    const cleanSession = normalizeTrackerSessionKey(sessionId)
    const cleanDelivery =
      typeof deliveryId === 'string' && deliveryId.trim()
        ? deliveryId.trim()
        : generateOpaqueDeliveryId()
    const nowMs = this.now()
    const effectiveStartedAtMs =
      typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs > 0
        ? startedAtMs
        : nowMs
    const prev = this.sessionDeliveries.get(cleanSession)
    if (prev && prev.deliveryId !== cleanDelivery) {
      this.settledDeliveries.set(settledDeliveryKey(cleanSession, prev.deliveryId), {
        sessionId: cleanSession,
        deliveryEpoch: prev.deliveryEpoch,
        settledAtMs: nowMs
      })
    }
    this.deliveryEpochSeq += 1
    const entry = {
      deliveryId: cleanDelivery,
      deliveryEpoch: this.deliveryEpochSeq,
      startedAtMs: effectiveStartedAtMs
    }
    this.sessionDeliveries.set(cleanSession, entry)
    this.settledDeliveries.delete(settledDeliveryKey(cleanSession, cleanDelivery))

    // Synchronously detach prior rounds of this session before async telemetry flush
    const toFlush: RoundProgressSnapshot[] = []
    for (const [key, state] of [...this.activeRounds.entries()]) {
      if (state.sessionId === cleanSession && state.deliveryId !== cleanDelivery) {
        this.activeRounds.delete(key)
        if (!state.flushedOnce) {
          state.flushedOnce = true
          toFlush.push(this.toSnapshot(state))
        }
      }
    }
    for (const snap of toFlush) {
      void this.persistTelemetryRecord(snap).catch(() => undefined)
    }
    this.pruneBoundedState(nowMs)
    return entry
  }

  /**
   * Settles and flushes active rounds associated with `sessionId` when a turn ends, aborts, errors,
   * or hits lock-timeout fallback.
   *
   * P0-09 race invariant: matching state entries are detached SYNCHRONOUSLY before awaiting
   * disk persistence so a concurrent `beginTurnDelivery(sessionId, B)` is NEVER deleted when
   * delivery A's persistence promise resolves!
   */
  async endTurnDelivery(
    sessionId: string,
    deliveryId?: string | null
  ): Promise<RoundTelemetryRecord[]> {
    const cleanSession = normalizeTrackerSessionKey(sessionId)
    const cleanDelivery = typeof deliveryId === 'string' && deliveryId.trim() ? deliveryId.trim() : null
    const nowMs = this.now()
    const current = this.sessionDeliveries.get(cleanSession)

    // B02: Key settled deliveries strictly by `(sessionId, deliveryId)` so ending `turnId="t1"`
    // in Session 1 NEVER marks `turnId="t1"` settled in Session 2!
    if (cleanDelivery && current && current.deliveryId !== cleanDelivery) {
      this.settledDeliveries.set(settledDeliveryKey(cleanSession, cleanDelivery), {
        sessionId: cleanSession,
        deliveryEpoch: current.deliveryEpoch - 1,
        settledAtMs: nowMs
      })
    } else if (!cleanDelivery || !current || current.deliveryId === cleanDelivery) {
      if (current) {
        this.settledDeliveries.set(settledDeliveryKey(cleanSession, current.deliveryId), {
          sessionId: cleanSession,
          deliveryEpoch: current.deliveryEpoch,
          settledAtMs: nowMs
        })
      }
      this.sessionDeliveries.delete(cleanSession)
    }

    // Step 1: Synchronously detach ONLY the rounds belonging to the ending delivery BEFORE any `await`
    const detachedSnapshots: RoundProgressSnapshot[] = []
    for (const [key, state] of [...this.activeRounds.entries()]) {
      if (state.sessionId !== cleanSession) continue
      if (cleanDelivery) {
        if (state.deliveryId !== cleanDelivery) continue
      } else if (current && state.deliveryId && state.deliveryId !== current.deliveryId) {
        continue
      }
      // Remove immediately while synchronous so newer deliveries in same slot/session are untouched
      this.activeRounds.delete(key)
      if (!state.flushedOnce) {
        state.flushedOnce = true
        detachedSnapshots.push(this.toSnapshot(state))
      }
    }

    // Step 2: Persist detached snapshots asynchronously (no map deletion after await!)
    const flushed: RoundTelemetryRecord[] = []
    for (const snapshot of detachedSnapshots) {
      const rec = await this.persistTelemetryRecord(snapshot).catch(() => null)
      if (rec) flushed.push(rec)
    }
    this.pruneBoundedState(nowMs)
    return flushed
  }

  getActiveDeliveryForSession(
    sessionId: string
  ): { deliveryId: string; deliveryEpoch: number; startedAtMs: number } | null {
    const cleanSession = normalizeTrackerSessionKey(sessionId)
    return this.sessionDeliveries.get(cleanSession) ?? null
  }

  recordActionOutcome(
    kind:
      | 'primary_succeeded'
      | 'primary_failed'
      | 'side_effect_auto_mark_read_succeeded'
      | 'side_effect_auto_mark_read_skipped'
      | 'side_effect_online_export_completed'
      | 'side_effect_online_export_deferred'
      | 'side_effect_online_export_failed'
  ): void {
    switch (kind) {
      case 'primary_succeeded':
        this.actionOutcomeCounts.primarySucceeded += 1
        break
      case 'primary_failed':
        this.actionOutcomeCounts.primaryFailed += 1
        break
      case 'side_effect_auto_mark_read_succeeded':
        this.actionOutcomeCounts.sideEffectAutoMarkReadSucceeded += 1
        break
      case 'side_effect_auto_mark_read_skipped':
        this.actionOutcomeCounts.sideEffectAutoMarkReadSkipped += 1
        break
      case 'side_effect_online_export_completed':
        this.actionOutcomeCounts.sideEffectOnlineExportCompleted += 1
        break
      case 'side_effect_online_export_deferred':
        this.actionOutcomeCounts.sideEffectOnlineExportDeferred += 1
        break
      case 'side_effect_online_export_failed':
        this.actionOutcomeCounts.sideEffectOnlineExportFailed += 1
        break
    }
  }

  getDiagnosticsSummary(): {
    activeRoundsCount: number
    activeDeliveriesCount: number
    settledDeliveriesCount: number
    totalUnshownFreshCards: number
    actionOutcomes: {
      primarySucceeded: number
      primaryFailed: number
      sideEffectAutoMarkReadSucceeded: number
      sideEffectAutoMarkReadSkipped: number
      sideEffectOnlineExportCompleted: number
      sideEffectOnlineExportDeferred: number
      sideEffectOnlineExportFailed: number
    }
  } {
    let totalUnshownFreshCards = 0
    for (const st of this.activeRounds.values()) {
      totalUnshownFreshCards += Math.max(0, st.unshownFreshCards)
    }
    return {
      activeRoundsCount: this.activeRounds.size,
      activeDeliveriesCount: this.sessionDeliveries.size,
      settledDeliveriesCount: this.settledDeliveries.size,
      totalUnshownFreshCards,
      actionOutcomes: { ...this.actionOutcomeCounts }
    }
  }

  private getOrCreateRound(
    platform: PlatformId,
    accountId: string,
    sessionId: string,
    deliveryCtx?: RoundDeliveryContext
  ): { state: ActiveRoundState; isLateDetached: boolean } {
    const cleanSession = normalizeTrackerSessionKey(sessionId)
    const key = roundKey(platform, accountId, cleanSession)
    const nowMs = this.now()
    const registeredDelivery = this.sessionDeliveries.get(cleanSession)
    const explicitDeliveryId =
      typeof deliveryCtx?.deliveryId === 'string' && deliveryCtx.deliveryId.trim()
        ? deliveryCtx.deliveryId.trim()
        : null

    // P0-09 & B02: Detect late tool events belonging to an older/settled delivery A in THIS session!
    // Settled lookup is strictly session-scoped so identically named turnIds in another session NEVER collide!
    const isLateStaleDelivery = Boolean(
      explicitDeliveryId &&
        ((registeredDelivery && registeredDelivery.deliveryId !== explicitDeliveryId) ||
          this.settledDeliveries.has(settledDeliveryKey(cleanSession, explicitDeliveryId)))
    )

    if (isLateStaleDelivery && explicitDeliveryId) {
      const lateStartMs =
        typeof deliveryCtx?.deliveryStartedAtMs === 'number' &&
        Number.isFinite(deliveryCtx.deliveryStartedAtMs) &&
        deliveryCtx.deliveryStartedAtMs > 0
          ? deliveryCtx.deliveryStartedAtMs
          : nowMs
      const lateState: ActiveRoundState = {
        roundId: makeRoundId(platform, lateStartMs, accountId || 'default'),
        deliveryId: explicitDeliveryId,
        platform,
        accountId: accountId || 'default',
        sessionId: cleanSession,
        startedAtMs: lateStartMs,
        sourcingStartedAtMs: null,
        lastEventAtMs: nowMs,
        targetGreets: this.targetGreetsByPlatform[platform] ?? 10,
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
        jobs: new Map<string, ActiveJobProgressState>(),
        unshownByPage: new Map<string, number>(),
        pageFreshTotalByPage: new Map<string, number>(),
        deliveredIndicesByPage: new Map<string, Set<number>>(),
        seenWindowsByPage: new Map<string, Set<number>>(),
        latestPageKeyByStream: new Map<string, string>(),
        plannedStreams: new Set<string>(),
        inboxReconciledAtMs: null,
        pendingAttachmentsRemaining: 0,
        pendingRepliesRemaining: 0,
        inboxUnreadState: null,
        unknownUnreadSessions: null,
        pendingHistoryChecksRemaining: 0,
        backstopCount: 0,
        outboundReserveReached: false,
        flushedOnce: true
      }
      return { state: lateState, isLateDetached: true }
    }

    const effectiveDeliveryId = explicitDeliveryId ?? registeredDelivery?.deliveryId ?? null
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
      // Delivery-scoped round: ONLY reuse when exact `deliveryId` matches (NEVER reuse an ID-less old round!)
      if (existing && existing.deliveryId === effectiveDeliveryId) {
        return { state: existing, isLateDetached: false }
      }
    } else if (
      existing &&
      existing.deliveryId === null &&
      nowMs - existing.lastEventAtMs <= this.roundIdleResetMs
    ) {
      return { state: existing, isLateDetached: false }
    }
    if (existing && !existing.flushedOnce) {
      existing.flushedOnce = true
      void this.persistTelemetryRecord(this.toSnapshot(existing)).catch(() => undefined)
    }
    const startMs = effectiveDeliveryId ? effectiveStartedAtMs : nowMs
    const fresh: ActiveRoundState = {
      roundId: makeRoundId(platform, startMs, accountId || 'default'),
      deliveryId: effectiveDeliveryId,
      platform,
      accountId: accountId || 'default',
      sessionId: cleanSession,
      startedAtMs: startMs,
      sourcingStartedAtMs: null,
      lastEventAtMs: nowMs,
      targetGreets: this.targetGreetsByPlatform[platform] ?? 10,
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
      jobs: new Map<string, ActiveJobProgressState>(),
      unshownByPage: new Map<string, number>(),
      pageFreshTotalByPage: new Map<string, number>(),
      deliveredIndicesByPage: new Map<string, Set<number>>(),
      seenWindowsByPage: new Map<string, Set<number>>(),
      latestPageKeyByStream: new Map<string, string>(),
      plannedStreams: new Set<string>(),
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
    this.pruneBoundedState(nowMs)
    return { state: fresh, isLateDetached: false }
  }

  private makeJobSlotScopeKey(platform: PlatformId, accountId?: string | null): string {
    const cleanAcc = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : 'default'
    return `${platform}::${cleanAcc}`
  }

  private resolveSlotJobAliasRoot(slotScope: string, rawId: string): string {
    const aliasMap = this.jobAliasToCanonicalBySlot.get(slotScope)
    if (!aliasMap) return rawId.trim()
    let cur = rawId.trim()
    const visited = new Set<string>()
    while (cur && aliasMap.has(cur) && !visited.has(cur)) {
      visited.add(cur)
      cur = aliasMap.get(cur)!
    }
    return cur
  }

  private rememberSlotJobTitle(
    slotScope: string,
    canonicalId: string,
    jobTitle?: string | null
  ): void {
    const cleanId = canonicalId.trim()
    const cleanTitle = typeof jobTitle === 'string' && jobTitle.trim() ? jobTitle.trim() : ''
    if (!cleanId || !cleanTitle) return
    let titleMap = this.jobTitleByCanonicalBySlot.get(slotScope)
    if (!titleMap) {
      titleMap = new Map<string, string>()
      this.jobTitleByCanonicalBySlot.set(slotScope, titleMap)
    }
    const root = this.resolveSlotJobAliasRoot(slotScope, cleanId)
    titleMap.set(root, cleanTitle)
    if (root !== cleanId) {
      titleMap.delete(cleanId)
    }
  }

  private lookupSlotJobTitle(slotScope: string, ids: readonly string[]): string | undefined {
    const titleMap = this.jobTitleByCanonicalBySlot.get(slotScope)
    if (!titleMap) return undefined
    for (const rawId of ids) {
      const cleanId = rawId.trim()
      if (!cleanId) continue
      const root = this.resolveSlotJobAliasRoot(slotScope, cleanId)
      const hit = titleMap.get(root) ?? titleMap.get(cleanId)
      if (hit) return hit
    }
    return undefined
  }

  lookupKnownJobTitle(
    platform: PlatformId,
    accountId: string | null | undefined,
    ...ids: Array<string | null | undefined>
  ): string | null {
    const cleanIds = collectDistinctJobIds(ids[0], ids.slice(1))
    if (cleanIds.length === 0) return null
    const slotScope = this.makeJobSlotScopeKey(platform, accountId)
    const fromCache = this.lookupSlotJobTitle(slotScope, cleanIds)
    if (fromCache) return fromCache
    for (const st of this.activeRounds.values()) {
      if (this.makeJobSlotScopeKey(st.platform, st.accountId) !== slotScope) continue
      for (const id of cleanIds) {
        const root = this.resolveSlotJobAliasRoot(slotScope, id)
        const hit = st.jobs.get(root)?.jobTitle ?? st.jobs.get(id)?.jobTitle
        if (hit) return hit
      }
    }
    return null
  }

  private linkSlotJobAliases(slotScope: string, canonicalId: string, aliasIds: readonly string[]): void {
    let aliasMap = this.jobAliasToCanonicalBySlot.get(slotScope)
    if (!aliasMap) {
      aliasMap = new Map<string, string>()
      this.jobAliasToCanonicalBySlot.set(slotScope, aliasMap)
    }
    const titleMap = this.jobTitleByCanonicalBySlot.get(slotScope)
    let inheritedTitle = titleMap?.get(canonicalId)
    for (const rawAlias of aliasIds) {
      const alias = rawAlias.trim()
      if (!alias || alias === canonicalId) continue
      const prevRoot = this.resolveSlotJobAliasRoot(slotScope, alias)
      if (!inheritedTitle && titleMap) {
        inheritedTitle = titleMap.get(prevRoot) ?? titleMap.get(alias)
      }
      aliasMap.set(alias, canonicalId)
      if (prevRoot && prevRoot !== canonicalId && prevRoot !== alias) {
        aliasMap.set(prevRoot, canonicalId)
      }
      if (titleMap) {
        titleMap.delete(alias)
        if (prevRoot && prevRoot !== canonicalId) titleMap.delete(prevRoot)
      }
    }
    if (inheritedTitle && titleMap) {
      titleMap.set(canonicalId, inheritedTitle)
    }
    for (const [k, v] of [...aliasMap.entries()]) {
      if (k === canonicalId) {
        aliasMap.delete(k)
        continue
      }
      const root = this.resolveSlotJobAliasRoot(slotScope, v)
      if (root !== v) aliasMap.set(k, root)
    }
  }

  private isSlotJobTitleAmbiguous(state: ActiveRoundState, slotScope: string, normTitle: string): boolean {
    if (!normTitle) return true
    if (this.ambiguousJobTitlesBySlot.get(slotScope)?.has(normTitle)) return true
    let numericCount = 0
    let nonNumericCount = 0
    for (const entry of state.jobs.values()) {
      if (normalizeCanonicalJobTitle(entry.jobTitle) !== normTitle) continue
      if (isPureNumericJobId(entry.jobId)) numericCount += 1
      else nonNumericCount += 1
    }
    return numericCount >= 2 || nonNumericCount >= 2
  }

  private mergeRoundJobEntries(
    state: ActiveRoundState,
    slotScope: string,
    targetKey: string,
    sourceKey: string
  ): ActiveJobProgressState | null {
    if (!targetKey || !sourceKey || targetKey === sourceKey) {
      return state.jobs.get(targetKey) ?? null
    }
    const target = state.jobs.get(targetKey)
    const source = state.jobs.get(sourceKey)
    if (!source) {
      this.linkSlotJobAliases(slotScope, targetKey, [sourceKey])
      return target ?? null
    }
    if (!target) {
      const moved: ActiveJobProgressState = { ...source, jobId: targetKey }
      state.jobs.set(targetKey, moved)
      state.jobs.delete(sourceKey)
      this.linkSlotJobAliases(slotScope, targetKey, [sourceKey])
      return moved
    }
    if (!target.jobTitle && source.jobTitle) {
      target.jobTitle = source.jobTitle
    }
    if (target.jobTitle) {
      this.rememberSlotJobTitle(slotScope, targetKey, target.jobTitle)
    }
    target.greetsSucceeded += source.greetsSucceeded
    target.resumesRead += source.resumesRead
    target.pagesScanned += source.pagesScanned
    for (const [sk, exhausted] of source.observedStreams.entries()) {
      target.observedStreams.set(sk, target.observedStreams.get(sk) === true || exhausted)
    }
    for (const ps of source.plannedStreams) {
      target.plannedStreams.add(ps)
    }
    state.jobs.delete(sourceKey)
    this.linkSlotJobAliases(slotScope, targetKey, [sourceKey])
    return target
  }

  private coalesceRoundJobEntries(state: ActiveRoundState): void {
    const slotScope = this.makeJobSlotScopeKey(state.platform, state.accountId)
    // Pass 1: Merge any entries unified by explicit alias mappings
    for (const key of [...state.jobs.keys()]) {
      const root = this.resolveSlotJobAliasRoot(slotScope, key)
      if (root && root !== key && state.jobs.has(root)) {
        this.mergeRoundJobEntries(state, slotScope, root, key)
      }
    }
    // Pass 2: Merge unique pure-numeric vs non-numeric pairs sharing the exact same non-ambiguous normalized title
    const byTitle = new Map<string, string[]>()
    for (const [key, entry] of state.jobs.entries()) {
      const nt = normalizeCanonicalJobTitle(entry.jobTitle)
      if (!nt || this.isSlotJobTitleAmbiguous(state, slotScope, nt)) continue
      const arr = byTitle.get(nt) ?? []
      arr.push(key)
      byTitle.set(nt, arr)
    }
    for (const keys of byTitle.values()) {
      if (keys.length !== 2) continue
      const [first, second] = keys
      if (first && second && isNumericEncryptedJobIdPair(first, second)) {
        this.mergeRoundJobEntries(state, slotScope, first, second)
      }
    }
  }

  /**
   * Registers canonical job ID aliases (e.g. BOSS numeric `jobId` <-> `encryptJobId` / `linkedPlatformJobIds`)
   * for a `(platform, accountId)` slot and retroactively merges any duplicate job entries in active rounds.
   */
  registerJobAliases(
    platform: PlatformId,
    accountId: string | null | undefined,
    groups: ReadonlyArray<JobAliasGroupInput>,
    options?: { replaceSlotSnapshot?: boolean }
  ): void {
    if (!groups || groups.length === 0) return
    const slotScope = this.makeJobSlotScopeKey(platform, accountId)
    const newlyAmbiguous = computeAmbiguousTitlesFromGroups(groups)
    let ambiguousSet = this.ambiguousJobTitlesBySlot.get(slotScope)
    if (!ambiguousSet || options?.replaceSlotSnapshot) {
      ambiguousSet = new Set<string>()
      this.ambiguousJobTitlesBySlot.set(slotScope, ambiguousSet)
    }
    for (const t of newlyAmbiguous) ambiguousSet.add(t)

    const matchingRounds = [...this.activeRounds.values()].filter(
      (st) => this.makeJobSlotScopeKey(st.platform, st.accountId) === slotScope
    )
    for (const g of groups) {
      const ids = collectDistinctJobIds(
        g.jobId,
        g.encryptJobId,
        g.aliasJobIds,
        g.linkedPlatformJobIds
      )
      if (ids.length === 0) continue
      const roots = ids.map((id) => this.resolveSlotJobAliasRoot(slotScope, id))
      const existingInActive =
        roots.find((r) => matchingRounds.some((st) => st.jobs.has(r))) ??
        ids.find((id) => matchingRounds.some((st) => st.jobs.has(id))) ??
        roots[0] ??
        ids[0]!
      this.linkSlotJobAliases(slotScope, existingInActive, [...ids, ...roots])
      const cleanTitle = typeof g.jobTitle === 'string' && g.jobTitle.trim() ? g.jobTitle.trim() : ''
      if (cleanTitle) {
        this.rememberSlotJobTitle(slotScope, existingInActive, cleanTitle)
      }
      for (const st of matchingRounds) {
        for (const candidate of new Set([...ids, ...roots])) {
          if (candidate !== existingInActive && st.jobs.has(candidate)) {
            this.mergeRoundJobEntries(st, slotScope, existingInActive, candidate)
          }
        }
        const surviving = st.jobs.get(existingInActive)
        if (surviving && cleanTitle && !surviving.jobTitle) {
          surviving.jobTitle = cleanTitle
        }
      }
    }
    for (const st of matchingRounds) {
      this.coalesceRoundJobEntries(st)
    }
  }

  private ensureJobState(
    state: ActiveRoundState,
    jobId?: string | null,
    jobTitle?: string | null,
    jobTargetGreets?: number,
    aliasJobIds?: ReadonlyArray<string | null | undefined>
  ): ActiveJobProgressState | null {
    const allIds = collectDistinctJobIds(jobId, aliasJobIds)
    const cleanJobId = allIds[0] ?? ''
    if (!cleanJobId) return null
    const slotScope = this.makeJobSlotScopeKey(state.platform, state.accountId)
    const explicitCleanTitle =
      typeof jobTitle === 'string' && jobTitle.trim() ? jobTitle.trim() : undefined

    // Priority 1: Resolve via explicit alias mapping (numeric jobId <-> encryptJobId / linkedPlatformJobIds)
    const resolvedRoots = allIds.map((id) => this.resolveSlotJobAliasRoot(slotScope, id))
    const cleanTitle =
      explicitCleanTitle ?? this.lookupSlotJobTitle(slotScope, [...resolvedRoots, ...allIds])
    const normTitle = normalizeCanonicalJobTitle(cleanTitle)
    let canonicalKey =
      resolvedRoots.find((r) => state.jobs.has(r)) ??
      allIds.find((id) => state.jobs.has(id)) ??
      resolvedRoots[0] ??
      cleanJobId

    // Priority 2: Numeric vs encrypted ID with identical non-ambiguous normalized jobTitle in same slot
    if (!state.jobs.has(canonicalKey) && normTitle && !this.isSlotJobTitleAmbiguous(state, slotScope, normTitle)) {
      const titleMatches = [...state.jobs.entries()]
        .filter(
          ([existingKey, existingEntry]) =>
            normalizeCanonicalJobTitle(existingEntry.jobTitle) === normTitle &&
            allIds.some((id) => isNumericEncryptedJobIdPair(existingKey, id))
        )
        .map(([existingKey]) => existingKey)
      if (titleMatches.length === 1) {
        canonicalKey = titleMatches[0]!
      }
    }

    // Link all companion IDs to canonicalKey and merge any pre-existing duplicate keys in state.jobs
    this.linkSlotJobAliases(slotScope, canonicalKey, [...allIds, ...resolvedRoots])
    if (cleanTitle) {
      this.rememberSlotJobTitle(slotScope, canonicalKey, cleanTitle)
    }
    for (const candidate of new Set([...allIds, ...resolvedRoots])) {
      if (candidate !== canonicalKey && state.jobs.has(candidate)) {
        this.mergeRoundJobEntries(state, slotScope, canonicalKey, candidate)
      }
    }

    let entry = state.jobs.get(canonicalKey)
    if (!entry) {
      const target =
        typeof jobTargetGreets === 'number' && Number.isFinite(jobTargetGreets) && jobTargetGreets >= 1
          ? Math.trunc(jobTargetGreets)
          : state.targetGreets
      entry = {
        jobId: canonicalKey,
        ...(cleanTitle ? { jobTitle: cleanTitle } : {}),
        targetGreets: target,
        greetsSucceeded: 0,
        resumesRead: 0,
        pagesScanned: 0,
        observedStreams: new Map<string, boolean>(),
        plannedStreams: new Set<string>()
      }
      state.jobs.set(canonicalKey, entry)
    } else {
      if (cleanTitle && !entry.jobTitle) {
        entry.jobTitle = cleanTitle
      }
      if (
        typeof jobTargetGreets === 'number' &&
        Number.isFinite(jobTargetGreets) &&
        jobTargetGreets >= 1
      ) {
        entry.targetGreets = Math.trunc(jobTargetGreets)
      }
    }

    // Retroactively merge if this entry just acquired a title matching a unique numeric/encrypted counterpart
    this.coalesceRoundJobEntries(state)
    const finalCanonicalKey = this.resolveSlotJobAliasRoot(slotScope, canonicalKey)
    return state.jobs.get(finalCanonicalKey) ?? state.jobs.get(canonicalKey) ?? entry
  }

  private toSnapshot(state: ActiveRoundState): RoundProgressSnapshot {
    const nowMs = this.now()
    const elapsedMinutes = Math.max(0, Math.round(((nowMs - state.startedAtMs) / 60_000) * 10) / 10)
    const sourcingElapsedMinutes =
      state.sourcingStartedAtMs !== null
        ? Math.max(0, Math.round(((nowMs - state.sourcingStartedAtMs) / 60_000) * 10) / 10)
        : 0
    const totalStreamsObserved = state.observedStreams.size
    let streamsExhausted = 0
    for (const exhausted of state.observedStreams.values()) {
      if (exhausted) streamsExhausted += 1
    }
    let hasUncoveredPlannedStream = false
    for (const planned of state.plannedStreams) {
      if (state.observedStreams.get(planned) !== true) {
        hasUncoveredPlannedStream = true
        break
      }
    }
    // P0-08: NEVER declare `allStreamsExhausted` while unshown fresh cards remain unevaluated OR planned complementary streams are uncovered!
    const allStreamsExhausted =
      totalStreamsObserved > 0 &&
      streamsExhausted === totalStreamsObserved &&
      state.unshownFreshCards === 0 &&
      !hasUncoveredPlannedStream

    const jobProgress: RoundJobProgressItem[] = [...state.jobs.values()].map((j) => {
      const obsSize = j.observedStreams.size
      let obsExh = 0
      for (const ex of j.observedStreams.values()) {
        if (ex) obsExh += 1
      }
      let jobUncoveredPlanned = false
      for (const p of j.plannedStreams) {
        if (j.observedStreams.get(p) !== true) {
          jobUncoveredPlanned = true
          break
        }
      }
      const jobExhausted =
        obsSize > 0 && obsExh === obsSize && !jobUncoveredPlanned && state.unshownFreshCards === 0
      return {
        jobId: j.jobId,
        ...(j.jobTitle ? { jobTitle: j.jobTitle } : {}),
        targetGreets: j.targetGreets,
        greetsSucceeded: j.greetsSucceeded,
        resumesRead: j.resumesRead,
        pagesScanned: j.pagesScanned,
        exhausted: jobExhausted
      }
    })

    // Strictly goal-driven exit evaluation — ZERO arbitrary time-budget termination!
    let exitReason: RoundExitReason = 'in_progress'
    if (state.outboundReserveReached) {
      exitReason = 'outbound_reserve_reached'
    } else if (jobProgress.length > 1) {
      const allJobsHitGreet = jobProgress.every((j) => j.greetsSucceeded >= j.targetGreets)
      const allJobsSettled = jobProgress.every(
        (j) => j.greetsSucceeded >= j.targetGreets || j.exhausted
      )
      const anyJobHitGreet = jobProgress.some((j) => j.greetsSucceeded >= j.targetGreets)
      const allJobsExhausted = jobProgress.every((j) => j.exhausted)
      if (allJobsHitGreet || (allJobsSettled && anyJobHitGreet && state.unshownFreshCards === 0)) {
        exitReason = 'target_greets_reached'
      } else if (allStreamsExhausted && allJobsExhausted) {
        exitReason = 'all_streams_exhausted'
      }
    } else if (jobProgress.length === 1) {
      const onlyJob = jobProgress[0]!
      if (state.greetsSucceeded >= onlyJob.targetGreets) {
        exitReason = 'target_greets_reached'
      } else if (allStreamsExhausted) {
        exitReason = 'all_streams_exhausted'
      }
    } else if (state.greetsSucceeded >= state.targetGreets) {
      exitReason = 'target_greets_reached'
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
      sourcingElapsedMinutes,
      targetGreets: state.targetGreets,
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
      jobProgress,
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
    const { state, isLateDetached } = this.getOrCreateRound(
      platform,
      accountId,
      sessionId,
      deliveryCtx
    )
    state.lastEventAtMs = this.now()

    switch (event.kind) {
      case 'register_jobs': {
        this.registerJobAliases(state.platform, state.accountId, event.jobs)
        for (const job of event.jobs) {
          const aliases = collectDistinctJobIds(
            job.encryptJobId,
            job.aliasJobIds,
            job.linkedPlatformJobIds
          )
          this.ensureJobState(state, job.jobId, job.jobTitle, job.targetGreets, aliases)
        }
        break
      }
      case 'sourcing_page': {
        if (state.sourcingStartedAtMs === null) {
          state.sourcingStartedAtMs = state.lastEventAtMs
        }
        const jobState = this.ensureJobState(
          state,
          event.jobId,
          event.jobTitle,
          event.jobTargetGreets,
          collectDistinctJobIds(event.encryptJobId, event.aliasJobIds)
        )
        const streamKey = event.streamKey?.trim() || '__default_stream__'
        const pageFresh = Math.max(0, Math.trunc(event.freshCards ?? 0))
        const pageVisible =
          typeof event.visibleCards === 'number' && Number.isFinite(event.visibleCards)
            ? Math.max(0, Math.min(pageFresh, Math.trunc(event.visibleCards)))
            : pageFresh
        const pageUnshown =
          typeof event.unshownFreshCards === 'number' && Number.isFinite(event.unshownFreshCards)
            ? Math.max(0, Math.trunc(event.unshownFreshCards))
            : Math.max(0, pageFresh - pageVisible)
        if (event.localContinuation) {
          // A06: Update ONLY this specific page's delivered index set & unshown backlog;
          // reject out-of-range offsets so bogus offsets NEVER zero out remaining unshown cards!
          const pageKey = event.pageId?.trim()
            ? `${streamKey}::${event.pageId.trim()}`
            : state.latestPageKeyByStream.get(streamKey) ?? `${streamKey}::p1`
          let seenOffsets = state.seenWindowsByPage.get(pageKey)
          if (!seenOffsets) {
            seenOffsets = new Set<number>()
            state.seenWindowsByPage.set(pageKey, seenOffsets)
          }
          const winOffset =
            typeof event.windowOffset === 'number' && Number.isFinite(event.windowOffset)
              ? Math.trunc(event.windowOffset)
              : null
          const knownTotal = state.pageFreshTotalByPage.get(pageKey)
          const effectiveTotal =
            knownTotal !== undefined ? knownTotal : pageFresh > 0 ? pageFresh : undefined
          const isOutOfRange =
            winOffset !== null &&
            (winOffset < 0 ||
              (effectiveTotal !== undefined && effectiveTotal > 0 && winOffset >= effectiveTotal))
          const isDuplicateWindow = winOffset !== null && seenOffsets.has(winOffset)
          if (!isOutOfRange && !isDuplicateWindow) {
            if (winOffset !== null) seenOffsets.add(winOffset)
            let deliveredSet = state.deliveredIndicesByPage.get(pageKey)
            if (!deliveredSet) {
              deliveredSet = new Set<number>()
              state.deliveredIndicesByPage.set(pageKey, deliveredSet)
            }
            if (winOffset !== null && effectiveTotal !== undefined) {
              const beforeSize = deliveredSet.size
              const upper = Math.min(effectiveTotal, winOffset + pageVisible)
              for (let idx = winOffset; idx < upper; idx += 1) {
                deliveredSet.add(idx)
              }
              const newlyAdded = deliveredSet.size - beforeSize
              state.visibleCards += newlyAdded
              state.unshownByPage.set(pageKey, Math.max(0, effectiveTotal - deliveredSet.size))
            } else {
              state.visibleCards += pageVisible
              state.unshownByPage.set(pageKey, pageUnshown)
            }
          }
        } else {
          // A06: Each newly fetched page gets its OWN independent backlog & delivered-index set so
          // fetching a subsequent page with 1 card NEVER zeroes out an earlier page's 20 unshown cards!
          state.pagesScanned += 1
          state.freshCards += pageFresh
          state.visibleCards += pageVisible
          const pageKey = `${streamKey}::${event.pageId?.trim() || `p${state.pagesScanned}`}`
          const initialOffset =
            typeof event.windowOffset === 'number' && Number.isFinite(event.windowOffset)
              ? Math.max(0, Math.trunc(event.windowOffset))
              : 0
          const deliveredSet = new Set<number>()
          const upper = Math.min(pageFresh, initialOffset + pageVisible)
          for (let idx = initialOffset; idx < upper; idx += 1) {
            deliveredSet.add(idx)
          }
          state.pageFreshTotalByPage.set(pageKey, pageFresh)
          state.deliveredIndicesByPage.set(pageKey, deliveredSet)
          state.unshownByPage.set(
            pageKey,
            typeof event.unshownFreshCards === 'number' && Number.isFinite(event.unshownFreshCards)
              ? Math.max(pageUnshown, Math.max(0, pageFresh - deliveredSet.size))
              : Math.max(0, pageFresh - deliveredSet.size)
          )
          state.latestPageKeyByStream.set(streamKey, pageKey)
          state.seenWindowsByPage.set(pageKey, new Set<number>([initialOffset]))
        }
        let totalUnshown = 0
        for (const rem of state.unshownByPage.values()) {
          totalUnshown += Math.max(0, rem)
        }
        state.unshownFreshCards = totalUnshown
        // A06: ONLY fresh platform network responses may update `observedStreams` exhaustion flags!
        // Local `batchToken`/`localOffset` continuations and replayed windows update delivery progress
        // ONLY and MUST NEVER downgrade an already-exhausted stream back to `false`.
        if (event.streamKey && !event.localContinuation) {
          state.observedStreams.set(event.streamKey, event.exhausted === true)
          if (jobState) {
            jobState.pagesScanned += 1
            jobState.observedStreams.set(event.streamKey, event.exhausted === true)
          }
        } else if (!event.localContinuation && jobState) {
          jobState.pagesScanned += 1
          jobState.observedStreams.set(streamKey, event.exhausted === true)
        }
        if (Array.isArray(event.plannedStreams)) {
          for (const planned of event.plannedStreams) {
            const p = planned.trim()
            if (p) {
              state.plannedStreams.add(p)
              jobState?.plannedStreams.add(p)
            }
          }
        }
        break
      }
      case 'resume_read': {
        if (state.sourcingStartedAtMs === null) {
          state.sourcingStartedAtMs = state.lastEventAtMs
        }
        state.resumesRead += 1
        const jobState = this.ensureJobState(
          state,
          event.jobId,
          event.jobTitle,
          event.jobTargetGreets,
          collectDistinctJobIds(event.encryptJobId, event.aliasJobIds)
        )
        if (jobState) jobState.resumesRead += 1
        break
      }
      case 'greet_succeeded': {
        if (state.sourcingStartedAtMs === null) {
          state.sourcingStartedAtMs = state.lastEventAtMs
        }
        state.greetsSucceeded += 1
        const jobState = this.ensureJobState(
          state,
          event.jobId,
          event.jobTitle,
          event.jobTargetGreets,
          collectDistinctJobIds(event.encryptJobId, event.aliasJobIds)
        )
        if (jobState) jobState.greetsSucceeded += 1
        break
      }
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
        if (event.isPartialOrIncomplete !== true) {
          state.inboxReconciledAtMs = state.lastEventAtMs
        }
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
    if (!isLateDetached && snapshot.targetMet && !state.flushedOnce) {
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
   * in the CURRENT active round/delivery.
   *
   * Strictly goal-driven: once reconciled in an active round/delivery, freshness NEVER expires
   * mid-round (whether the round runs 25m, 60m, or 90m+); a new round/delivery or abandoned
   * delivery-less idle session still requires a fresh inbox reconcile first.
   */
  isInboxReconcileFresh(
    platform: PlatformId,
    accountId: string,
    sessionId: string,
    freshWindowMs?: number
  ): boolean {
    const state = this.activeRounds.get(roundKey(platform, accountId, sessionId))
    if (!state || state.inboxReconciledAtMs === null) return false
    const nowMs = this.now()
    if (state.deliveryId === null && nowMs - state.lastEventAtMs > this.roundIdleResetMs) {
      return false
    }
    if (
      typeof freshWindowMs === 'number' &&
      Number.isFinite(freshWindowMs) &&
      freshWindowMs > 0
    ) {
      return nowMs - state.inboxReconciledAtMs <= freshWindowMs
    }
    return true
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
    this.activeRounds.delete(key)
    const rec = await this.persistTelemetryRecord(snapshot)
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
    // C01: Strictly zero-PII numeric/enum telemetry record with opaque hashed deliveryId
    const opaqueDeliveryId = toOpaquePersistedDeliveryId(snapshot.deliveryId)
    const record: RoundTelemetryRecord = {
      at: new Date(this.now()).toISOString(),
      roundId: snapshot.roundId,
      ...(opaqueDeliveryId ? { deliveryId: opaqueDeliveryId } : {}),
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

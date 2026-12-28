import type { PlatformId } from '../../shared/types.js'
import type { CliExecutionResult } from './node-cli-runner.js'
import type { InboxReconcileStore, InboxThreadReconcileRecord } from './inbox-reconcile-store.js'

export const DEFAULT_STALE_INBOX_DAYS = 14
export const MIN_STALE_INBOX_DAYS = 7
export const MAX_STALE_INBOX_DAYS = 90
export const ACTIVE_REPLY_PROTECT_MS = 72 * 3_600_000
export const MAX_SYNC_PLATFORM_MARK_READ_BATCH = 20

export const ZHILIAN_GHOST_MIN_UNAVAILABLE_COUNT = 2
export const ZHILIAN_GHOST_MIN_AGE_MS = 14 * 86_400_000
export const BOSS_PENDING_ACCEPT_EXPIRED_MIN_COUNT = 3
export const BOSS_PENDING_ACCEPT_EXPIRED_MIN_AGE_MS = 7 * 86_400_000
export const HISTORICAL_GHOST_PENDING_MIN_AGE_MS = 7 * 86_400_000
export const UNAVAILABLE_DEDUP_WINDOW_MS = 5 * 60_000

/**
 * Item #817 Knife 2 Fix 4: Selects >7-day historical `pending_download` ghost threads that carry
 * ZERO concrete `pendingAttachmentIds` AND match at least one safe settlement signal:
 *  - `lastSenderType !== 'CANDIDATE'` (recruiter/system tail message)
 *  - candidate is already marked `reject` in local talent pool
 *  - weak `attachmentEvidence === 'text_hint'` only
 * Any future candidate message automatically re-wakes a settled thread.
 */
export function selectHistoricalGhostPendingThreads(
  threads: readonly InboxThreadReconcileRecord[],
  options: {
    nowMs?: number
    rejectedUids?: ReadonlySet<string>
    excludeJobIds?: ReadonlySet<string>
    excludeUids?: ReadonlySet<string>
    minAgeMs?: number
  } = {}
): InboxThreadReconcileRecord[] {
  const nowMs = options.nowMs ?? Date.now()
  const minAgeMs = Math.max(86_400_000, options.minAgeMs ?? HISTORICAL_GHOST_PENDING_MIN_AGE_MS)
  const out: InboxThreadReconcileRecord[] = []
  for (const t of threads) {
    if (t.attachmentState !== 'pending_download') continue
    if (t.jobId && options.excludeJobIds?.has(t.jobId)) continue
    if (options.excludeUids?.has(t.uid)) continue
    if ((t.pendingAttachmentIds?.length ?? 0) > 0) continue
    const refMs =
      typeof t.lastSeenMsgTimeMs === 'number' && t.lastSeenMsgTimeMs > 0
        ? t.lastSeenMsgTimeMs
        : t.updatedAtMs
    if (!Number.isFinite(refMs) || refMs <= 0) continue
    if (nowMs - refMs <= minAgeMs) continue

    const isNonCandidateTail = Boolean(t.lastSenderType && t.lastSenderType !== 'CANDIDATE')
    const isRejectedInPool = Boolean(
      options.rejectedUids?.has(t.uid) || (t.candidateRef && options.rejectedUids?.has(t.candidateRef))
    )
    const isWeakTextHint = t.attachmentEvidence === 'text_hint'
    if (isNonCandidateTail || isRejectedInPool || isWeakTextHint) {
      out.push(t)
    }
  }
  return out
}

/**
 * Unrecoverable history/conversation business codes that indicate a historical ghost thread
 * (strictly EXCLUDES network timeouts, 401 auth expiry, and risk/captcha stops).
 */
export const UNRECOVERABLE_HISTORY_ERROR_CODES: ReadonlySet<string> = new Set([
  'SESSION_HISTORY_UNAVAILABLE',
  'CHAT_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'MISSING_USER_ID'
])

export const EXPIRED_ACCEPT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ACCEPT_ATTACHMENT_EXPIRED',
  'INVITATION_EXPIRED',
  'ATTACHMENT_INVITATION_EXPIRED',
  'RESUME_ACCEPT_EXPIRED',
  'ATTACHMENT_UNAVAILABLE'
])

export interface GhostSettlementEvaluation {
  shouldSettle: boolean
  reason: string | null
  minRequiredCount: number
  minAgeDays: number
}

/**
 * Evaluates whether a repeatedly failing historical pending attachment thread should automatically
 * settle into `stale_unrecoverable` so it stops burning round steps on every reconcile sweep.
 * Strictly requires BOTH multi-round repeat failures AND minimum age (>14d for pending_download,
 * >7d for BOSS pending_accept). A brand-new candidate message automatically wakes it back up.
 */
export function evaluateGhostAttachmentSettlement(
  thread: Pick<
    InboxThreadReconcileRecord,
    'platform' | 'attachmentState' | 'historyUnavailableCount' | 'lastSeenMsgTimeMs' | 'updatedAtMs'
  >,
  nowMs: number = Date.now()
): GhostSettlementEvaluation {
  const count = thread.historyUnavailableCount ?? 0
  const referenceMs =
    typeof thread.lastSeenMsgTimeMs === 'number' && thread.lastSeenMsgTimeMs > 0
      ? thread.lastSeenMsgTimeMs
      : thread.updatedAtMs
  const ageMs = Number.isFinite(referenceMs) && referenceMs > 0 ? Math.max(0, nowMs - referenceMs) : 0

  if (thread.attachmentState === 'pending_download') {
    const settle =
      count >= ZHILIAN_GHOST_MIN_UNAVAILABLE_COUNT && ageMs >= ZHILIAN_GHOST_MIN_AGE_MS
    return {
      shouldSettle: settle,
      reason: settle
        ? `连续 ${count} 轮历史会话不可达且挂账超过 ${Math.floor(ageMs / 86_400_000)} 天，自动沉降为 stale_unrecoverable`
        : null,
      minRequiredCount: ZHILIAN_GHOST_MIN_UNAVAILABLE_COUNT,
      minAgeDays: 14
    }
  }

  if (thread.platform === 'boss' && thread.attachmentState === 'pending_accept') {
    const settle =
      count >= BOSS_PENDING_ACCEPT_EXPIRED_MIN_COUNT && ageMs >= BOSS_PENDING_ACCEPT_EXPIRED_MIN_AGE_MS
    return {
      shouldSettle: settle,
      reason: settle
        ? `BOSS 待接受附件邀请连续 ${count} 轮失效且超 ${Math.floor(ageMs / 86_400_000)} 天无更新，自动沉降为 stale_unrecoverable`
        : null,
      minRequiredCount: BOSS_PENDING_ACCEPT_EXPIRED_MIN_COUNT,
      minAgeDays: 7
    }
  }

  return {
    shouldSettle: false,
    reason: null,
    minRequiredCount: ZHILIAN_GHOST_MIN_UNAVAILABLE_COUNT,
    minAgeDays: 14
  }
}

export function isUnrecoverableHistoryErrorCode(code?: string | null): boolean {
  const clean = typeof code === 'string' ? code.trim().toUpperCase() : ''
  return clean.length > 0 && UNRECOVERABLE_HISTORY_ERROR_CODES.has(clean)
}

export function isExpiredAcceptErrorCode(code?: string | null): boolean {
  const clean = typeof code === 'string' ? code.trim().toUpperCase() : ''
  return clean.length > 0 && EXPIRED_ACCEPT_ERROR_CODES.has(clean)
}

export interface SelectStaleInboxThreadsOptions {
  staleDays?: number
  nowMs?: number
  offlineJobIds?: ReadonlySet<string>
  limit?: number
}

export interface StaleInboxSelectionResult {
  staleDays: number
  cutoffMs: number
  eligible: InboxThreadReconcileRecord[]
  protectedActiveAttachmentCount: number
  protectedRecentCount: number
}

/**
 * Pure deterministic selector for historical silent inbox backlog settlement.
 * Never selects:
 *  - Threads with activity within the last 72h (`ACTIVE_REPLY_PROTECT_MS`)
 *  - Active-job threads carrying `pending_accept` or explicit unarchived attachment cards
 *  - Already handled / declined / stale_archived / stale_unrecoverable threads
 */
export function selectStaleInboxThreadsForSettlement(
  threads: readonly InboxThreadReconcileRecord[],
  options: SelectStaleInboxThreadsOptions = {}
): StaleInboxSelectionResult {
  const nowMs = options.nowMs ?? Date.now()
  const rawDays = typeof options.staleDays === 'number' && Number.isFinite(options.staleDays)
    ? Math.trunc(options.staleDays)
    : DEFAULT_STALE_INBOX_DAYS
  const staleDays = Math.min(MAX_STALE_INBOX_DAYS, Math.max(MIN_STALE_INBOX_DAYS, rawDays))
  const cutoffMs = nowMs - staleDays * 86_400_000
  const recentCutoffMs = nowMs - ACTIVE_REPLY_PROTECT_MS

  const eligible: InboxThreadReconcileRecord[] = []
  let protectedActiveAttachmentCount = 0
  let protectedRecentCount = 0

  for (const t of threads) {
    if (
      t.replyTriageState === 'handled' ||
      t.replyTriageState === 'declined' ||
      t.replyTriageState === 'stale_archived'
    ) {
      continue
    }
    if (t.attachmentState === 'stale_unrecoverable') continue

    const refMs =
      typeof t.lastSeenMsgTimeMs === 'number' && t.lastSeenMsgTimeMs > 0
        ? t.lastSeenMsgTimeMs
        : t.updatedAtMs
    if (!Number.isFinite(refMs) || refMs <= 0) continue

    if (refMs >= recentCutoffMs) {
      protectedRecentCount += 1
      continue
    }
    if (refMs > cutoffMs) continue

    const isOfflineJob = Boolean(t.jobId && options.offlineJobIds?.has(t.jobId))
    const hasProtectedExplicitAttachment =
      !isOfflineJob &&
      (t.attachmentState === 'pending_accept' ||
        (t.attachmentState === 'pending_download' &&
          (t.attachmentEvidence === 'card' ||
            t.attachmentEvidence === 'history' ||
            t.attachmentEvidence === 'accept' ||
            (t.pendingAttachmentIds?.length ?? 0) > 0)))
    if (hasProtectedExplicitAttachment) {
      protectedActiveAttachmentCount += 1
      continue
    }

    const needsSettlement =
      t.replyTriageState === 'needs_reply' ||
      t.replyTriageState === 'needs_hr_decision' ||
      t.replyTriageState === 'needs_download' ||
      t.attachmentState === 'pending_download' ||
      t.attachmentState === 'pending_accept'
    if (!needsSettlement) continue

    eligible.push(t)
  }

  // Oldest stale threads first so historical backlog drains cleanly from the tail
  eligible.sort((a, b) => {
    const ta = a.lastSeenMsgTimeMs ?? a.updatedAtMs ?? 0
    const tb = b.lastSeenMsgTimeMs ?? b.updatedAtMs ?? 0
    return ta - tb
  })

  const bounded =
    typeof options.limit === 'number' && options.limit > 0
      ? eligible.slice(0, Math.trunc(options.limit))
      : eligible

  return {
    staleDays,
    cutoffMs,
    eligible: bounded,
    protectedActiveAttachmentCount,
    protectedRecentCount
  }
}

export interface SettleStaleInboxBacklogParams {
  platform: PlatformId
  accountId: string
  accountLabel: string
  staleDays?: number
  syncPlatformRead?: boolean
  maxPlatformMarkRead?: number
  confirmedByUser?: boolean
  reason?: string
  nowMs?: number
}

export interface SettleStaleInboxBacklogDeps {
  reconcileStore: InboxReconcileStore
  offlineJobIds?: ReadonlySet<string>
  /** Optional serial single-thread mark-read runner (strictly throttled, NEVER sends messages). */
  markReadSingle?: (thread: InboxThreadReconcileRecord) => Promise<CliExecutionResult<unknown>>
}

export interface SettleStaleInboxBacklogResult {
  ok: boolean
  mode: 'preview' | 'executed'
  code?: string
  message: string
  staleDays: number
  eligibleCount: number
  settledLocalCount: number
  platformMarkReadAttempted: number
  platformMarkReadSucceeded: number
  platformMarkReadStoppedReason: string | null
  protectedActiveAttachmentCount: number
  protectedRecentCount: number
  sampleTargets: Array<{
    uid: string
    jobTitle: string | null
    lastSeenAt: string | null
    replyTriageState: string
    attachmentState: string
  }>
}

/**
 * Safely settles historical unanswered inbox backlog WITHOUT sending polite messages:
 * - L1 (default, 0 network): marks eligible >N-day stale threads `stale_archived` in local store
 *   with a watermark; any future candidate reply automatically re-wakes the thread.
 * - L2 (optional `syncPlatformRead=true`): serially marks at most 20 threads as read via existing
 *   anti-ban paced `mark-read` (stops immediately on any risk/auth/stop signal, zero concurrency).
 */
export async function executeStaleInboxBacklogSettlement(
  deps: SettleStaleInboxBacklogDeps,
  params: SettleStaleInboxBacklogParams
): Promise<SettleStaleInboxBacklogResult> {
  const nowMs = params.nowMs ?? Date.now()
  const threads = await deps.reconcileStore.listThreadsForSlot(params.platform, params.accountId)
  const selection = selectStaleInboxThreadsForSettlement(threads, {
    staleDays: params.staleDays,
    nowMs,
    offlineJobIds: deps.offlineJobIds
  })

  const sampleTargets = selection.eligible.slice(0, 15).map((t) => ({
    uid: t.uid,
    jobTitle: t.jobTitle ?? null,
    lastSeenAt: t.lastSeenMsgTimeMs ? new Date(t.lastSeenMsgTimeMs).toISOString() : null,
    replyTriageState: t.replyTriageState,
    attachmentState: t.attachmentState
  }))

  if (selection.eligible.length === 0) {
    return {
      ok: true,
      mode: 'executed',
      message: `当前 ${params.accountLabel} 没有超过 ${selection.staleDays} 天且可安全静默沉降的存量旧消息（已保护近期活跃 ${selection.protectedRecentCount} 条、在招岗未收附件 ${selection.protectedActiveAttachmentCount} 条）。`,
      staleDays: selection.staleDays,
      eligibleCount: 0,
      settledLocalCount: 0,
      platformMarkReadAttempted: 0,
      platformMarkReadSucceeded: 0,
      platformMarkReadStoppedReason: null,
      protectedActiveAttachmentCount: selection.protectedActiveAttachmentCount,
      protectedRecentCount: selection.protectedRecentCount,
      sampleTargets: []
    }
  }

  const wantSyncPlatform = params.syncPlatformRead === true && params.platform !== '51job'
  const maxSyncBatch = Math.min(
    MAX_SYNC_PLATFORM_MARK_READ_BATCH,
    Math.max(1, Math.trunc(params.maxPlatformMarkRead ?? MAX_SYNC_PLATFORM_MARK_READ_BATCH))
  )

  if (params.confirmedByUser !== true) {
    const syncNote = wantSyncPlatform
      ? `；若同步消除平台红点将按拟人节拍串行处理最多 ${Math.min(maxSyncBatch, selection.eligible.length)} 条（严禁群发礼貌消息）`
      : '（纯本地静默归档，0 平台请求、不发任何消息；若对方后续再来新消息会自动重新唤醒）'
    return {
      ok: true,
      mode: 'preview',
      code: 'USER_CONFIRMATION_REQUIRED',
      message: `找到 ${selection.eligible.length} 条超过 ${selection.staleDays} 天无回复的存量旧会话可安全静默沉降（自动保护近 72h 活跃 ${selection.protectedRecentCount} 条与在招岗待收附件 ${selection.protectedActiveAttachmentCount} 条）${syncNote}。请向 HR 确认后传 confirmedByUser: true 执行。`,
      staleDays: selection.staleDays,
      eligibleCount: selection.eligible.length,
      settledLocalCount: 0,
      platformMarkReadAttempted: 0,
      platformMarkReadSucceeded: 0,
      platformMarkReadStoppedReason: null,
      protectedActiveAttachmentCount: selection.protectedActiveAttachmentCount,
      protectedRecentCount: selection.protectedRecentCount,
      sampleTargets
    }
  }

  const settledUids = selection.eligible.map((t) => t.uid)
  const settledLocalCount = await deps.reconcileStore.markThreadsStaleArchived(
    params.platform,
    params.accountId,
    settledUids,
    {
      nowMs,
      reason: params.reason?.trim() || `超过 ${selection.staleDays} 天无回复旧会话静默沉降`
    }
  )

  let platformMarkReadAttempted = 0
  let platformMarkReadSucceeded = 0
  let platformMarkReadStoppedReason: string | null = null

  if (wantSyncPlatform && deps.markReadSingle) {
    const batch = selection.eligible.slice(0, maxSyncBatch)
    for (const thread of batch) {
      platformMarkReadAttempted += 1
      try {
        const res = await deps.markReadSingle(thread)
        if (res.ok) {
          platformMarkReadSucceeded += 1
        } else if (res.signal?.isRiskBlocked || res.signal?.isAuthLost) {
          platformMarkReadStoppedReason = res.errorCode || res.signal.code || 'RISK_OR_AUTH_STOP'
          break
        }
      } catch (err) {
        platformMarkReadStoppedReason = err instanceof Error ? err.message : String(err)
        break
      }
    }
  }

  const syncSummary = wantSyncPlatform
    ? `，并按拟人节拍串行静默标已读 ${platformMarkReadSucceeded}/${platformMarkReadAttempted} 条${platformMarkReadStoppedReason ? `（遇 ${platformMarkReadStoppedReason} 自动止损）` : ''}`
    : ''
  return {
    ok: true,
    mode: 'executed',
    message: `已完成 ${params.accountLabel} 存量旧消息静默沉降：本地归档 ${settledLocalCount} 条超 ${selection.staleDays} 天无回复会话（未发任何消息、已保护在招岗待收附件 ${selection.protectedActiveAttachmentCount} 条）${syncSummary}；若对方日后再发新消息会自动重新唤醒。`,
    staleDays: selection.staleDays,
    eligibleCount: selection.eligible.length,
    settledLocalCount,
    platformMarkReadAttempted,
    platformMarkReadSucceeded,
    platformMarkReadStoppedReason,
    protectedActiveAttachmentCount: selection.protectedActiveAttachmentCount,
    protectedRecentCount: selection.protectedRecentCount,
    sampleTargets
  }
}

/**
 * Shared thin helper for `recruit_channel_history` / `recruit_channel_attachments` /
 * `recruit_channel_accept_attachment` failure callbacks: records unrecoverable ghost errors and
 * annotates the returned CLI result when a stale ghost thread auto-settles to `stale_unrecoverable`.
 */
export async function maybeSettleUnrecoverableGhostOnError(params: {
  reconcileStore: InboxReconcileStore
  platform: PlatformId
  accountId: string
  targetUid?: string | null
  errorCode?: string | null
  isBossAccept?: boolean
  nowMs?: number
}): Promise<{ settled: boolean; reason: string | null }> {
  const uid = params.targetUid?.trim()
  const code = params.errorCode?.trim()
  if (!uid || !code) return { settled: false, reason: null }
  const matched = params.isBossAccept
    ? isExpiredAcceptErrorCode(code) || isUnrecoverableHistoryErrorCode(code)
    : isUnrecoverableHistoryErrorCode(code)
  if (!matched) return { settled: false, reason: null }
  const res = await params.reconcileStore
    .recordHistoryUnavailable(params.platform, params.accountId, uid, code, params.nowMs)
    .catch(() => null)
  return {
    settled: res?.settledAsStaleUnrecoverable === true,
    reason: res?.reason ?? null
  }
}

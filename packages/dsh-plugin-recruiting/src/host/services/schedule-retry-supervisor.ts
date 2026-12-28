import type { PlatformId } from '../../shared/types.js'
import type { ActiveScheduleSummary } from './round-hygiene-supervisor.js'

export const DEFAULT_NETWORK_RETRY_DELAY_MS = 15 * 60_000
export const DEFAULT_NEXT_RUN_SUPPRESS_WINDOW_MS = 20 * 60_000
export const DEFAULT_RETRY_JITTER_MIN_MS = 10_000
export const DEFAULT_RETRY_JITTER_MAX_MS = 30_000
export const RETRY_QUIET_START_MINUTES = 7 * 60 + 30 // 07:30 local time
export const RETRY_QUIET_END_MINUTES = 22 * 60 + 30 // 22:30 local time

export function isWithinRetryDaytimeWindow(nowMs: number): boolean {
  const d = new Date(nowMs)
  const mins = d.getHours() * 60 + d.getMinutes()
  return mins >= RETRY_QUIET_START_MINUTES && mins <= RETRY_QUIET_END_MINUTES
}

const NETWORK_FAILURE_ERROR_RE =
  /\b(?:UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|NETWORK_ERROR|TIMEOUT_ERR|FETCH_FAILED|CONNECT_TIMEOUT|502|503|504)\b|socket\s+hang\s+up|network\s+timeout|connect\s+timeout|request\s+timed\s+out|fetch\s+failed|service\s+unavailable|bad\s+gateway|gateway\s+timeout|连接超时|网络超时|网络异常|断网/i

const NON_RETRYABLE_BUSINESS_ERROR_RE =
  /\b(?:RISK_VERIFICATION_REQUIRED|PLATFORM_STOPPED|ACCOUNT_ON_HOLD|RISK_BLOCKED|CAPTCHA|SLIDER|SESSION_INVALID|SESSION_EXPIRED|LOGIN_REQUIRED|RELOGIN_REQUIRED|QUOTA_EXHAUSTED|OUTBOUND_RESERVE_BUDGET_REACHED|ROUND_BUDGET_LIMIT|ZHILIAN_SAFETY_BUDGET_REACHED|JOB_PROMPT_REQUIRED_BEFORE_SOURCING|JOB_PROMPT_INCOMPLETE_BLOCKED|JOB_PROMPT_DUPLICATE_CONFLICT|ABORTED_BY_USER|ACTIVE_CLI_PROCESS_RUNNING)\b|401\b|风控|验证码|滑块|登录态.*失效|封号/i

export interface ScheduledTurnOutcomeInput {
  sessionId: string
  botId: string | null
  botHandle?: string | null
  platform?: PlatformId | null
  wasScheduledTurn: boolean
  eventType: 'turn/end' | 'turn/error' | 'turn/abort' | 'agent/error'
  /** Error message(s) observed during this delivery (e.g. from tool result or agent/error). */
  errorText?: string | null
  /** Count of effective business steps completed in this delivery (MUST be 0 to retry). */
  effectiveStepsCount: number
  /** Count of total tool calls attempted in this delivery (0 with turn/error => transport drop). */
  toolCallsCount: number
  nowMs?: number
}

export interface ScheduleRetryDecision {
  scheduled: boolean
  scheduleId: string | null
  bucketKey: string | null
  runAtMs: number | null
  reason: string
}

export interface ScheduleRetrySupervisorDeps {
  listRecruitingSchedules: () => Promise<ActiveScheduleSummary[]>
  runRecruitingScheduleNow: (params: {
    scheduleId: string
    reason: string
  }) => Promise<{ ok: boolean; code?: string; message?: string }>
  isBotIdle: (botId: string) => Promise<boolean>
  isPlatformBusyOrPaused: (platform: PlatformId | null, accountId?: string | null) => boolean
  recordAudit?: (entry: {
    at: string
    action:
      | 'schedule_network_retry_scheduled'
      | 'schedule_network_retry_triggered'
      | 'schedule_network_retry_skipped'
    targetId: string
    botHandle: string | null
    platform: PlatformId | null
    reason: string
    ok: boolean
    error?: string
  }) => Promise<void>
  now?: () => number
  delayMs?: number
  nextRunSuppressWindowMs?: number
  computeJitterMs?: (scheduleId: string) => number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

export function isPureNetworkFailureError(
  errorText: string | null | undefined,
  eventType: ScheduledTurnOutcomeInput['eventType'],
  toolCallsCount: number
): boolean {
  const clean = String(errorText ?? '').trim()
  if (clean && NON_RETRYABLE_BUSINESS_ERROR_RE.test(clean)) {
    return false
  }
  if (clean && NETWORK_FAILURE_ERROR_RE.test(clean)) {
    return true
  }
  // Early-morning outage where DSH LLM connection itself drops on turn/error or agent/error with 0 tool calls
  if ((eventType === 'turn/error' || eventType === 'agent/error') && toolCallsCount === 0) {
    return true
  }
  return false
}

function deterministicJitterMs(scheduleId: string): number {
  let hash = 0
  for (let i = 0; i < scheduleId.length; i += 1) {
    hash = (hash * 31 + scheduleId.charCodeAt(i)) >>> 0
  }
  const span = DEFAULT_RETRY_JITTER_MAX_MS - DEFAULT_RETRY_JITTER_MIN_MS
  return DEFAULT_RETRY_JITTER_MIN_MS + (hash % (span + 1))
}

function buildOccurrenceBucketKey(schedule: ActiveScheduleSummary, nowMs: number): string {
  const anchor = schedule.lastDeliveryMessageId || schedule.lastDeliveredAt
  if (anchor) {
    return `${schedule.scheduleId}::${anchor}`
  }
  // Fallback: 30-minute wall-clock window bucket prevents double-scheduling the same slot
  const halfHourBucket = Math.floor(nowMs / (30 * 60_000))
  return `${schedule.scheduleId}::win-${halfHourBucket}`
}

/**
 * Step 5 Pure-Network 0-Step Failure Auto-Retry Supervisor.
 *
 * Strict safety & anti-storm guarantees:
 * 1. Only fires for active recurring recruiting schedules (`wasScheduledTurn === true`).
 * 2. Requires STRICTLY 0 effective business steps (0 greets, 0 downloads, 0 reviews, 0 sourcing pages, 0 resumes).
 * 3. Requires pure network/transport failure (never retries risk/captcha/401/quota/prompt-gate/user-abort).
 * 4. Strictly at most 1 retry per scheduled occurrence (`attemptedBuckets` idempotency set).
 * 5. Suppresses retry when the next regular cron occurrence is < 20 minutes away.
 * 6. Runs 5 live safety checks right before executing the delayed retry after 15 minutes (+ 10-30s jitter).
 */
export class ScheduleRetrySupervisor {
  private readonly deps: ScheduleRetrySupervisorDeps
  private readonly now: () => number
  private readonly delayMs: number
  private readonly nextRunSuppressWindowMs: number
  private readonly computeJitterMs: (scheduleId: string) => number
  private readonly setTimerFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimerFn: (handle: ReturnType<typeof setTimeout>) => void

  private readonly attemptedBuckets = new Set<string>()
  private readonly pendingTimers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>
      scheduleId: string
      bucketKey: string
      runAtMs: number
      baselineDeliveryMessageId: string | null
      baselineDeliveredAt: string | null
    }
  >()
  private readonly observedErrorBySession = new Map<string, string>()
  private readonly observedToolCallsBySession = new Map<string, number>()
  private disposed = false

  constructor(deps: ScheduleRetrySupervisorDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.delayMs = Math.max(0, deps.delayMs ?? DEFAULT_NETWORK_RETRY_DELAY_MS)
    this.nextRunSuppressWindowMs = Math.max(
      0,
      deps.nextRunSuppressWindowMs ?? DEFAULT_NEXT_RUN_SUPPRESS_WINDOW_MS
    )
    this.computeJitterMs = deps.computeJitterMs ?? deterministicJitterMs
    this.setTimerFn = deps.setTimer ?? ((fn, ms) => {
      const t = setTimeout(fn, ms)
      t.unref?.()
      return t
    })
    this.clearTimerFn = deps.clearTimer ?? ((h) => clearTimeout(h))
  }

  beginTurn(sessionId: string): void {
    const clean = sessionId.trim()
    if (!clean) return
    this.observedErrorBySession.delete(clean)
    this.observedToolCallsBySession.set(clean, 0)
  }

  recordToolCall(sessionId: string, errorText?: string | null): void {
    const clean = sessionId.trim()
    if (!clean) return
    this.observedToolCallsBySession.set(
      clean,
      (this.observedToolCallsBySession.get(clean) ?? 0) + 1
    )
    if (errorText && errorText.trim()) {
      const prev = this.observedErrorBySession.get(clean)
      this.observedErrorBySession.set(
        clean,
        prev ? `${prev} | ${errorText.trim()}` : errorText.trim()
      )
    }
  }

  recordSessionError(sessionId: string, errorText: string): void {
    const clean = sessionId.trim()
    if (!clean || !errorText.trim()) return
    const prev = this.observedErrorBySession.get(clean)
    this.observedErrorBySession.set(
      clean,
      prev ? `${prev} | ${errorText.trim()}` : errorText.trim()
    )
  }

  consumeTurnTelemetry(sessionId: string): { errorText: string | null; toolCallsCount: number } {
    const clean = sessionId.trim()
    const errorText = this.observedErrorBySession.get(clean) ?? null
    const toolCallsCount = this.observedToolCallsBySession.get(clean) ?? 0
    this.observedErrorBySession.delete(clean)
    this.observedToolCallsBySession.delete(clean)
    return { errorText, toolCallsCount }
  }

  getPendingRetryCount(): number {
    return this.pendingTimers.size
  }

  async observeScheduledTurnOutcome(
    input: ScheduledTurnOutcomeInput
  ): Promise<ScheduleRetryDecision> {
    if (this.disposed) {
      return { scheduled: false, scheduleId: null, bucketKey: null, runAtMs: null, reason: 'disposed' }
    }
    if (!input.wasScheduledTurn) {
      return { scheduled: false, scheduleId: null, bucketKey: null, runAtMs: null, reason: 'not_scheduled_turn' }
    }
    if (input.effectiveStepsCount > 0) {
      return {
        scheduled: false,
        scheduleId: null,
        bucketKey: null,
        runAtMs: null,
        reason: 'has_effective_progress_no_retry'
      }
    }
    if (input.eventType === 'turn/abort' && !input.errorText) {
      return {
        scheduled: false,
        scheduleId: null,
        bucketKey: null,
        runAtMs: null,
        reason: 'aborted_without_network_error'
      }
    }
    if (!isPureNetworkFailureError(input.errorText, input.eventType, input.toolCallsCount)) {
      return {
        scheduled: false,
        scheduleId: null,
        bucketKey: null,
        runAtMs: null,
        reason: 'not_pure_network_failure'
      }
    }

    const nowMs = input.nowMs ?? this.now()
    const schedules = await this.deps.listRecruitingSchedules().catch(() => [])
    const matched = schedules.find(
      (s) =>
        s.status === 'active' &&
        ((s.sessionId && s.sessionId === input.sessionId) ||
          (s.activeBotSessionId && s.activeBotSessionId === input.sessionId) ||
          (input.botId && s.botId === input.botId))
    )
    if (!matched) {
      return {
        scheduled: false,
        scheduleId: null,
        bucketKey: null,
        runAtMs: null,
        reason: 'no_active_matching_schedule'
      }
    }

    const bucketKey = buildOccurrenceBucketKey(matched, nowMs)
    if (this.attemptedBuckets.has(bucketKey) || this.pendingTimers.has(matched.scheduleId)) {
      return {
        scheduled: false,
        scheduleId: matched.scheduleId,
        bucketKey,
        runAtMs: null,
        reason: 'already_retried_once_for_occurrence'
      }
    }

    // Suppress retry if the next regular scheduled run is already < 20 minutes away
    const nextRunMs = matched.nextScheduledAt ? Date.parse(matched.nextScheduledAt) : Number.NaN
    if (
      Number.isFinite(nextRunMs) &&
      nextRunMs > nowMs &&
      nextRunMs - nowMs < this.nextRunSuppressWindowMs
    ) {
      await this.deps
        .recordAudit?.({
          at: new Date(nowMs).toISOString(),
          action: 'schedule_network_retry_skipped',
          targetId: matched.scheduleId,
          botHandle: matched.botHandle ?? input.botHandle ?? null,
          platform: matched.platform ?? input.platform ?? null,
          reason: `next_regular_run_within_${Math.round((nextRunMs - nowMs) / 60_000)}m`,
          ok: true
        })
        .catch(() => undefined)
      return {
        scheduled: false,
        scheduleId: matched.scheduleId,
        bucketKey,
        runAtMs: null,
        reason: 'next_regular_run_imminent'
      }
    }

    const waitMs = this.delayMs + Math.max(0, this.computeJitterMs(matched.scheduleId))
    const runAtMs = nowMs + waitMs
    this.attemptedBuckets.add(bucketKey)
    if (this.attemptedBuckets.size > 500) {
      const oldest = this.attemptedBuckets.values().next().value
      if (oldest) this.attemptedBuckets.delete(oldest)
    }

    const baselineDeliveryMessageId = matched.lastDeliveryMessageId ?? null
    const baselineDeliveredAt = matched.lastDeliveredAt ?? null

    const timer = this.setTimerFn(() => {
      this.pendingTimers.delete(matched.scheduleId)
      void this.executeDelayedRetry({
        scheduleId: matched.scheduleId,
        bucketKey,
        botId: matched.botId,
        botHandle: matched.botHandle ?? input.botHandle ?? null,
        platform: matched.platform ?? input.platform ?? null,
        accountId: matched.accountId ?? null,
        baselineDeliveryMessageId,
        baselineDeliveredAt
      })
    }, waitMs)

    this.pendingTimers.set(matched.scheduleId, {
      timer,
      scheduleId: matched.scheduleId,
      bucketKey,
      runAtMs,
      baselineDeliveryMessageId,
      baselineDeliveredAt
    })

    await this.deps
      .recordAudit?.({
        at: new Date(nowMs).toISOString(),
        action: 'schedule_network_retry_scheduled',
        targetId: matched.scheduleId,
        botHandle: matched.botHandle ?? input.botHandle ?? null,
        platform: matched.platform ?? input.platform ?? null,
        reason: `pure_network_0_step_failure_retry_in_${Math.round(waitMs / 60_000)}m`,
        ok: true
      })
      .catch(() => undefined)

    return {
      scheduled: true,
      scheduleId: matched.scheduleId,
      bucketKey,
      runAtMs,
      reason: 'scheduled_single_network_retry'
    }
  }

  private async executeDelayedRetry(ctx: {
    scheduleId: string
    bucketKey: string
    botId: string | null
    botHandle: string | null
    platform: PlatformId | null
    accountId: string | null
    baselineDeliveryMessageId: string | null
    baselineDeliveredAt: string | null
  }): Promise<void> {
    if (this.disposed) return
    const nowMs = this.now()
    const skip = async (reason: string) => {
      await this.deps
        .recordAudit?.({
          at: new Date(nowMs).toISOString(),
          action: 'schedule_network_retry_skipped',
          targetId: ctx.scheduleId,
          botHandle: ctx.botHandle,
          platform: ctx.platform,
          reason,
          ok: true
        })
        .catch(() => undefined)
    }

    // Check 1: schedule still active
    const liveSchedules = await this.deps.listRecruitingSchedules().catch(() => [])
    const live = liveSchedules.find((s) => s.scheduleId === ctx.scheduleId)
    if (!live || live.status !== 'active') {
      await skip('schedule_no_longer_active')
      return
    }

    // Check 2: no newer delivery occurred during the 15-minute wait
    if (
      (live.lastDeliveryMessageId &&
        live.lastDeliveryMessageId !== ctx.baselineDeliveryMessageId) ||
      (live.lastDeliveredAt && live.lastDeliveredAt !== ctx.baselineDeliveredAt) ||
      live.executionActive === true
    ) {
      await skip('newer_delivery_or_active_execution_detected')
      return
    }

    // Check 3: target bot is idle
    if (live.botId) {
      const idle = await this.deps.isBotIdle(live.botId).catch(() => false)
      if (!idle) {
        await skip('target_bot_not_idle')
        return
      }
    }

    // Check 4: target platform has 0 active CLI and is not paused/intervention_required
    if (this.deps.isPlatformBusyOrPaused(live.platform ?? ctx.platform, live.accountId ?? ctx.accountId)) {
      await skip('platform_busy_or_paused')
      return
    }

    // Check 5: local daytime retry window (07:30–22:30) — never disturb HR overnight
    if (!isWithinRetryDaytimeWindow(nowMs)) {
      await skip('outside_daytime_retry_window')
      return
    }

    // Check 6: trigger via existing safe single-writer runner (strictly max 1 retry)
    const runRes = await this.deps
      .runRecruitingScheduleNow({
        scheduleId: ctx.scheduleId,
        reason: 'auto_network_retry_once'
      })
      .catch((err) => ({
        ok: false,
        code: 'RETRY_THROW',
        message: err instanceof Error ? err.message : String(err)
      }))

    await this.deps
      .recordAudit?.({
        at: new Date(this.now()).toISOString(),
        action: 'schedule_network_retry_triggered',
        targetId: ctx.scheduleId,
        botHandle: live.botHandle ?? ctx.botHandle,
        platform: live.platform ?? ctx.platform,
        reason: runRes.ok
          ? 'auto_network_retry_once_triggered'
          : `auto_network_retry_rejected:${runRes.code ?? 'unknown'}`,
        ok: runRes.ok,
        ...(runRes.ok ? {} : { error: runRes.message })
      })
      .catch(() => undefined)
  }

  dispose(): void {
    this.disposed = true
    for (const pending of this.pendingTimers.values()) {
      this.clearTimerFn(pending.timer)
    }
    this.pendingTimers.clear()
    this.observedErrorBySession.clear()
    this.observedToolCallsBySession.clear()
  }
}

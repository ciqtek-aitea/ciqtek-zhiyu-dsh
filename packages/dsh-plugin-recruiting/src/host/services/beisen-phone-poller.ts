import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type {
  BeisenPhoneCallListItem,
  BeisenPhoneCounts,
  BeisenPhoneSnapshotSsePayload,
  BeisenPhoneUpdateSsePayload
} from '../../shared/types.js'
import {
  computeBeisenPhoneCounts,
  getAsiaShanghaiClock,
  isTerminalMavensAsyncStatus,
  sanitizeBeisenPhoneText,
  type BeisenMavensPhoneService,
  type BeisenPhoneLedgerEntry
} from './beisen-mavens-phone-service.js'
import { BeisenWebProtocolError } from './beisen-web-quark.js'
import type { DshAgentsServiceLike } from './job-prompt-generator.js'
import type {
  DshSessionControllerLike,
  DshWakeableAgentLike
} from './specialist-blocker-watcher.js'

export const BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX = 'bots:report:beisen-phone-readback-'
export const BEISEN_PHONE_READBACK_NOTIFY_MARKER = '[BEISEN_PHONE_READBACK_NOTIFY]'

export const DEFAULT_BEISEN_PHONE_POLL_INTERVAL_MS = 12_000
export const DEFAULT_BEISEN_PHONE_POLL_MAX_DURATION_MS = 10 * 60 * 1_000
export const DEFAULT_BEISEN_PHONE_POLL_MAX_ATTEMPTS = 50

export type BeisenPhoneSseListener = (event: BeisenPhoneUpdateSsePayload) => void

export interface BeisenPhoneNotifyDeliveryInput {
  readonly sessionId: string
  readonly messageId: string
  readonly text: string
  readonly item: BeisenPhoneCallListItem
  readonly entry: BeisenPhoneLedgerEntry
}

export interface BeisenPhoneAutoPollerOptions {
  readonly phoneService: BeisenMavensPhoneService
  readonly botsCacheDir?: string
  readonly getAgents?: () => DshAgentsServiceLike | null | undefined
  readonly getSessionController?: () => DshSessionControllerLike | null | undefined
  readonly isCommissionSession?: (sessionId: string) => boolean
  readonly isDingTalkHmSession?: (sessionId: string) => boolean
  readonly deliverToBeisen?: (
    input: BeisenPhoneNotifyDeliveryInput
  ) => Promise<'beisen_passive' | 'beisen_followup' | 'sse_only' | boolean>
  readonly pollIntervalMs?: number
  readonly maxDurationMs?: number
  readonly maxAttempts?: number
  readonly nowFn?: () => number
  readonly logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
  }
}

interface WatchJob {
  readonly operationId: string
  readonly taskId: string
  readonly startedAtMs: number
  attempts: number
  inFlight: boolean
  timer: ReturnType<typeof setInterval> | null
}

interface RawBotEntry {
  readonly id: string
  readonly handle: string
  readonly sessionId: string | null
}

function defaultBotsCacheDir(): string {
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'cache', 'bots')
}

function shortDedupeHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

function parseRawBotsJson(raw: unknown): RawBotEntry[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).bots)
      ? ((raw as Record<string, unknown>).bots as unknown[])
      : []
  const out: RawBotEntry[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const handle = typeof rec.handle === 'string' ? rec.handle.trim().replace(/^@+/, '').toLowerCase() : ''
    const sessionId =
      typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null
    if (id && handle) {
      out.push({ id, handle, sessionId })
    }
  }
  return out
}

export function buildBeisenPhoneReadbackNotificationText(item: BeisenPhoneCallListItem): string {
  const statusLabel =
    item.uiStatus === 'connected'
      ? '已接通'
      : item.uiStatus === 'unreached'
        ? '未接通（未自动重拨）'
        : item.uiStatus === 'failed'
          ? '外呼异常（未自动重试）'
          : '已结束'
  const lines: string[] = [
    BEISEN_PHONE_READBACK_NOTIFY_MARKER,
    '【北森 AI 电话自动回读结果通知（纯只读回执，0 重复拨打）】',
    `- 候选人：${sanitizeBeisenPhoneText(item.candidateName)}${item.phoneMasked ? `（${item.phoneMasked}）` : ''}`,
    ...(item.jobTitle ? [`- 应聘职位：${sanitizeBeisenPhoneText(item.jobTitle)}`] : []),
    `- 外呼场景：${item.scenarioLabel}`,
    `- 通话状态：${statusLabel}${item.durationLabel ? ` · 时长 ${item.durationLabel}` : ''}`
  ]
  if (item.selectedSlot) {
    lines.push(
      `- 选定面试时段：${sanitizeBeisenPhoneText(item.selectedSlot)}${item.slotMismatch ? '（⚠️ 与预检提供时段不一致，请 HR 核实）' : '（已核对与预检时段一致）'}`
    )
  }
  if (item.summaryText) {
    lines.push(`- AI 通话摘要：${sanitizeBeisenPhoneText(item.summaryText).slice(0, 600)}`)
  }
  lines.push('')
  lines.push(
    '【播报要求（严格遵守）】这是宿主机后台自动回读完成的最终通知。请直接将上方中文结果卡片呈现给 HR；严禁调用任何工具、严禁发起任何新外呼或修改北森数据、严禁联系其他 Bot，输出完结果后立即结束本轮。'
  )
  return lines.join('\n')
}

/**
 * Strictly read-only background poller for Beisen Mavens+ AI phone outbound calls:
 * - Physically holds NO execute/dial method (0 redials guaranteed).
 * - Polls GetAsyncTaskListByCursor every 12s up to a 10-minute / 50-attempt hard cap.
 * - On terminal state: executes readback (GetTaskHistoryV2 cache first -> max 1 idempotent
 *   viewResultPrompt pull), persists 0600 ledger, emits SSE `beisen_phone_update`, and delivers
 *   a single restart-safe deduplicated summary notification to `@beisen`.
 */
export class BeisenPhoneAutoPoller {
  private readonly phoneService: BeisenMavensPhoneService
  private readonly botsCacheDir: string
  private readonly getAgents?: () => DshAgentsServiceLike | null | undefined
  private readonly getSessionController?: () => DshSessionControllerLike | null | undefined
  private readonly isCommissionSession?: (sessionId: string) => boolean
  private readonly isDingTalkHmSession?: (sessionId: string) => boolean
  private readonly customDeliver?: BeisenPhoneAutoPollerOptions['deliverToBeisen']
  private readonly pollIntervalMs: number
  private readonly maxDurationMs: number
  private readonly maxAttempts: number
  private readonly nowFn: () => number
  private readonly logger?: BeisenPhoneAutoPollerOptions['logger']

  private readonly watches = new Map<string, WatchJob>()
  private readonly listeners = new Set<BeisenPhoneSseListener>()
  private readonly notifyingOps = new Set<string>()
  private unsubscribeInitiated: (() => void) | null = null
  private disposed = false

  constructor(options: BeisenPhoneAutoPollerOptions) {
    this.phoneService = options.phoneService
    this.botsCacheDir = options.botsCacheDir ?? defaultBotsCacheDir()
    this.getAgents = options.getAgents
    this.getSessionController = options.getSessionController
    this.isCommissionSession = options.isCommissionSession
    this.isDingTalkHmSession = options.isDingTalkHmSession
    this.customDeliver = options.deliverToBeisen
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? DEFAULT_BEISEN_PHONE_POLL_INTERVAL_MS)
    this.maxDurationMs = Math.max(100, options.maxDurationMs ?? DEFAULT_BEISEN_PHONE_POLL_MAX_DURATION_MS)
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_BEISEN_PHONE_POLL_MAX_ATTEMPTS)
    this.nowFn = options.nowFn ?? (() => options.phoneService.getNowMs())
    this.logger = options.logger

    this.unsubscribeInitiated = this.phoneService.subscribeInitiated((entry) => {
      if (this.disposed) return
      void this.handleNewlyInitiated(entry)
    })
  }

  subscribe(listener: BeisenPhoneSseListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getActivePollingCount(): number {
    return this.watches.size
  }

  getWatchedOperationIds(): string[] {
    return [...this.watches.keys()]
  }

  async getSseSnapshot(): Promise<BeisenPhoneSnapshotSsePayload> {
    const clock = getAsiaShanghaiClock(this.nowFn())
    const counts = await this.computeLocalCounts()
    return {
      counts,
      activePollingCount: this.watches.size,
      withinCallingWindow: clock.withinCallingWindow,
      updatedAt: new Date(this.nowFn()).toISOString()
    }
  }

  private async computeLocalCounts(): Promise<BeisenPhoneCounts> {
    const entries = await this.phoneService.listLedgerEntries()
    const seenTasks = new Set<string>()
    const items: BeisenPhoneCallListItem[] = []
    for (const e of entries) {
      if (e.action === 'readback' || e.status === 'cancelled') continue
      if (e.taskId) {
        if (seenTasks.has(e.taskId)) continue
        seenTasks.add(e.taskId)
      }
      items.push(this.phoneService.projectLedgerEntryToCallItem(e))
    }
    return computeBeisenPhoneCounts(items)
  }

  private async emitUpdate(
    reason: BeisenPhoneUpdateSsePayload['reason'],
    call: BeisenPhoneCallListItem
  ): Promise<void> {
    const counts = await this.computeLocalCounts()
    const payload: BeisenPhoneUpdateSsePayload = {
      reason,
      call,
      counts,
      activePollingCount: this.watches.size,
      updatedAt: new Date(this.nowFn()).toISOString()
    }
    for (const listener of this.listeners) {
      try {
        listener(payload)
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  private async handleNewlyInitiated(entry: BeisenPhoneLedgerEntry): Promise<void> {
    if (this.disposed || !entry.taskId) return
    this.watchEntry(entry)
    const item = this.phoneService.projectLedgerEntryToCallItem(entry)
    await this.emitUpdate('initiated', item)
  }

  watchEntry(entry: BeisenPhoneLedgerEntry): void {
    if (this.disposed || !entry.taskId) return
    if (this.watches.has(entry.operationId)) return
    const startedAtMs = Date.parse(entry.pollStartedAt || entry.attemptedAt) || this.nowFn()
    const job: WatchJob = {
      operationId: entry.operationId,
      taskId: entry.taskId,
      startedAtMs,
      attempts: entry.pollAttempts ?? 0,
      inFlight: false,
      timer: null
    }
    const timer = setInterval(() => {
      void this.tickWatch(job.operationId)
    }, this.pollIntervalMs)
    timer.unref?.()
    job.timer = timer
    this.watches.set(entry.operationId, job)
  }

  stopWatch(operationId: string): void {
    const job = this.watches.get(operationId)
    if (!job) return
    if (job.timer !== null) {
      clearInterval(job.timer)
      job.timer = null
    }
    this.watches.delete(operationId)
  }

  /**
   * Startup recovery:
   * - Re-attaches unsettled `initiated` calls within the 10-minute window.
   * - Performs 1 read-only reconcile for unsettled calls older than 10 minutes.
   * - Guarantees 0 duplicate notifications for entries with persisted `notifiedAt !== null`.
   */
  async recoverOnStartup(): Promise<{ resumed: number; reconciled: number }> {
    if (this.disposed) return { resumed: 0, reconciled: 0 }
    const entries = await this.phoneService.listLedgerEntries()
    let resumed = 0
    let reconciled = 0
    const now = this.nowFn()

    for (const entry of entries) {
      if (entry.action === 'readback' || !entry.taskId) continue
      if (entry.status !== 'initiated') continue
      if (entry.pollerState === 'settled' || entry.pollerState === 'timed_out') continue
      if (isTerminalMavensAsyncStatus(entry.lastReadback?.logicalStatus)) continue

      const startedAt = Date.parse(entry.pollStartedAt || entry.attemptedAt) || now
      const elapsed = Math.max(0, now - startedAt)
      if (elapsed < this.maxDurationMs && (entry.pollAttempts ?? 0) < this.maxAttempts) {
        this.watchEntry(entry)
        resumed += 1
      } else {
        reconciled += 1
        await this.reconcileExpiredOnStartup(entry)
      }
    }
    return { resumed, reconciled }
  }

  private async reconcileExpiredOnStartup(entry: BeisenPhoneLedgerEntry): Promise<void> {
    if (!entry.taskId) return
    try {
      const tasks = await this.phoneService.pollAsyncTasksReadOnly(entry.taskId)
      const target = entry.asyncTaskId
        ? tasks.find((t) => t.asyncTaskId === entry.asyncTaskId) ?? tasks[0] ?? null
        : tasks[0] ?? null
      if (target && isTerminalMavensAsyncStatus(target.logicalStatus)) {
        const res = await this.phoneService.readbackAndPersistById(entry.operationId, {
          allowFetchResult: true
        })
        await this.emitUpdate('readback_completed', res.item)
        if (res.entry) {
          await this.notifyBeisenSessionOnce(res.entry, res.item)
        }
        return
      }
    } catch {
      // Fall through to mark timed_out without redialing
    }
    const updated = await this.phoneService.updateLedgerByOperationId(entry.operationId, {
      pollerState: 'timed_out',
      lastPolledAt: new Date(this.nowFn()).toISOString()
    })
    if (updated) {
      await this.emitUpdate('poll_timeout', this.phoneService.projectLedgerEntryToCallItem(updated))
    }
  }

  async tickWatch(operationId: string): Promise<void> {
    if (this.disposed) return
    const job = this.watches.get(operationId)
    if (!job || job.inFlight) return
    job.inFlight = true

    try {
      const now = this.nowFn()
      const elapsed = now - job.startedAtMs
      if (elapsed >= this.maxDurationMs || job.attempts >= this.maxAttempts) {
        this.stopWatch(operationId)
        const updated = await this.phoneService.updateLedgerByOperationId(operationId, {
          pollerState: 'timed_out',
          lastPolledAt: new Date(now).toISOString(),
          pollAttempts: job.attempts
        })
        if (updated) {
          await this.emitUpdate(
            'poll_timeout',
            this.phoneService.projectLedgerEntryToCallItem(updated)
          )
        }
        return
      }

      job.attempts += 1
      const tasks = await this.phoneService.pollAsyncTasksReadOnly(job.taskId)
      const currentEntry = await this.phoneService.readLedgerEntryByOperationId(operationId)
      if (!currentEntry || currentEntry.pollerState === 'settled') {
        this.stopWatch(operationId)
        return
      }

      const target = currentEntry.asyncTaskId
        ? tasks.find((t) => t.asyncTaskId === currentEntry.asyncTaskId) ?? tasks[0] ?? null
        : tasks[0] ?? null

      await this.phoneService.updateLedgerByOperationId(operationId, {
        asyncTaskId: target?.asyncTaskId ?? currentEntry.asyncTaskId,
        lastPolledAt: new Date(now).toISOString(),
        pollAttempts: job.attempts
      })

      if (target && isTerminalMavensAsyncStatus(target.logicalStatus)) {
        this.stopWatch(operationId)
        const res = await this.phoneService.readbackAndPersistById(operationId, {
          allowFetchResult: true
        })
        await this.emitUpdate('readback_completed', res.item)
        if (res.entry) {
          await this.notifyBeisenSessionOnce(res.entry, res.item)
        }
        return
      }

      // Check post-attempt cap so the final attempt cleanly transitions to timed_out
      if (job.attempts >= this.maxAttempts || this.nowFn() - job.startedAtMs >= this.maxDurationMs) {
        this.stopWatch(operationId)
        const timedOutEntry = await this.phoneService.updateLedgerByOperationId(operationId, {
          pollerState: 'timed_out',
          lastPolledAt: new Date(this.nowFn()).toISOString(),
          pollAttempts: job.attempts
        })
        if (timedOutEntry) {
          await this.emitUpdate(
            'poll_timeout',
            this.phoneService.projectLedgerEntryToCallItem(timedOutEntry)
          )
        }
        return
      }

      const refreshed = await this.phoneService.readLedgerEntryByOperationId(operationId)
      if (refreshed) {
        await this.emitUpdate(
          'poll_tick',
          this.phoneService.projectLedgerEntryToCallItem(refreshed, target)
        )
      }
    } catch (err) {
      if (
        err instanceof BeisenWebProtocolError &&
        (err.code === 'BEISEN_WEB_AUTH_EXPIRED' || err.code === 'BEISEN_WEB_QUARK_DRIFT')
      ) {
        // Stop polling on expired session; user can relogin and trigger manual readback
        this.stopWatch(operationId)
        this.logger?.warn?.(
          `[beisen-phone-poller] paused watch ${operationId} due to ${err.code}`
        )
      }
    } finally {
      job.inFlight = false
    }
  }

  /**
   * Called after an explicit manual readback (`POST /calls/:id/readback`):
   * stops any redundant background watch, broadcasts SSE, and triggers deduplicated `@beisen` push
   * if the call reached terminal state and was not yet notified.
   */
  async handleManualReadback(
    item: BeisenPhoneCallListItem,
    entry: BeisenPhoneLedgerEntry | null
  ): Promise<{ notifiedNow: boolean }> {
    let notifiedNow = false
    if (entry && (entry.pollerState === 'settled' || isTerminalMavensAsyncStatus(item.logicalStatus))) {
      this.stopWatch(entry.operationId)
      notifiedNow = await this.notifyBeisenSessionOnce(entry, item)
    }
    const latestEntry = entry
      ? (await this.phoneService.readLedgerEntryByOperationId(entry.operationId)) ?? entry
      : null
    const finalItem = latestEntry ? this.phoneService.projectLedgerEntryToCallItem(latestEntry) : item
    await this.emitUpdate('manual_readback', finalItem)
    return { notifiedNow }
  }

  private resolveBeisenBotSessionId(): string | null {
    try {
      const raw = fsSync.readFileSync(path.join(this.botsCacheDir, 'bots.json'), 'utf8')
      const bots = parseRawBotsJson(JSON.parse(raw) as unknown)
      const beisen = bots.find((b) => b.handle === 'beisen')
      if (!beisen?.sessionId) return null
      if (this.isCommissionSession?.(beisen.sessionId)) return null
      if (this.isDingTalkHmSession?.(beisen.sessionId)) return null
      return beisen.sessionId
    } catch {
      return null
    }
  }

  /**
   * Restart-safe, strictly deduplicated notification push into `@beisen` main session.
   * Persists `notifiedAt` + `notifiedMessageId` BEFORE delivery so restarts or concurrent triggers
   * NEVER double-push. Prefers passive zero-LLM session append if available, else controlled
   * `agent.followup` guarded by `[BEISEN_PHONE_READBACK_NOTIFY]` + `source.kind: 'agent-message'`.
   */
  async notifyBeisenSessionOnce(
    entry: BeisenPhoneLedgerEntry,
    item: BeisenPhoneCallListItem
  ): Promise<boolean> {
    if (this.disposed) return false
    if (this.notifyingOps.has(entry.operationId)) return false
    this.notifyingOps.add(entry.operationId)

    try {
      const fresh = await this.phoneService.readLedgerEntryByOperationId(entry.operationId)
      if (!fresh || fresh.notifiedAt) {
        return false
      }

      const dedupeKey = fresh.asyncTaskId || fresh.operationId
      const messageId = `${BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX}${shortDedupeHash(dedupeKey)}`
      const notifiedAt = new Date(this.nowFn()).toISOString()

      // Persist notifiedAt + messageId atomically BEFORE dispatch (restart-safe at-most-once)
      await this.phoneService.updateLedgerByOperationId(fresh.operationId, {
        notifiedAt,
        notifiedMessageId: messageId,
        notifiedChannel: 'sse_only'
      })

      const sessionId = this.resolveBeisenBotSessionId()
      const text = buildBeisenPhoneReadbackNotificationText(item)

      if (this.customDeliver) {
        if (!sessionId) {
          return false
        }
        try {
          const delivered = await this.customDeliver({
            sessionId,
            messageId,
            text,
            item,
            entry: fresh
          })
          const channel: 'beisen_passive' | 'beisen_followup' | 'sse_only' =
            delivered === 'beisen_passive' || delivered === 'beisen_followup'
              ? delivered
              : delivered === true
                ? 'beisen_followup'
                : 'sse_only'
          await this.phoneService.updateLedgerByOperationId(fresh.operationId, {
            notifiedChannel: channel
          })
          return channel !== 'sse_only'
        } catch (err) {
          this.logger?.warn?.(
            `[beisen-phone-poller] custom @beisen delivery failed: ${err instanceof Error ? err.message : String(err)}`
          )
          return false
        }
      }

      if (!sessionId) {
        return false
      }

      type PassiveCapableAgent = DshWakeableAgentLike & {
        readonly session?: {
          readonly id?: string
          appendAssistantMessage?: (msg: unknown) => unknown
          appendEvent?: (ev: unknown) => unknown
        }
      }
      let agent: PassiveCapableAgent | null = null

      try {
        const agentsSvc = this.getAgents?.() as
          | (DshAgentsServiceLike & { get?: (id: string) => DshWakeableAgentLike | undefined })
          | null
          | undefined
        const existingAgent = agentsSvc?.get?.(sessionId)
        if (existingAgent) {
          agent = existingAgent as PassiveCapableAgent
        }
        if (!agent) {
          const controller = this.getSessionController?.()
          const resolved = await controller?.resolveAgent?.(sessionId)
          if (resolved && !('error' in resolved && resolved.error) && resolved.agent) {
            agent = resolved.agent as PassiveCapableAgent
          }
        }
      } catch {
        agent = null
      }

      if (!agent) {
        return false
      }

      // 1) Prefer true zero-LLM passive append if DSH runtime exposes it
      try {
        if (typeof agent.session?.appendAssistantMessage === 'function') {
          await agent.session.appendAssistantMessage({
            id: messageId,
            role: 'assistant',
            content: [{ type: 'text', text }]
          })
          await this.phoneService.updateLedgerByOperationId(fresh.operationId, {
            notifiedChannel: 'beisen_passive'
          })
          return true
        }
        if (typeof agent.session?.appendEvent === 'function') {
          await agent.session.appendEvent({
            type: 'assistant/message',
            data: {
              id: messageId,
              message: {
                role: 'assistant',
                content: [{ type: 'text', text }]
              }
            }
          })
          await this.phoneService.updateLedgerByOperationId(fresh.operationId, {
            notifiedChannel: 'beisen_passive'
          })
          return true
        }
      } catch (err) {
        this.logger?.warn?.(
          `[beisen-phone-poller] passive append failed, falling back to guarded followup: ${err instanceof Error ? err.message : String(err)}`
        )
      }

      // 2) Fallback: guarded `agent.followup` (non-human turn -> mutations code-level hard blocked)
      if (typeof agent.followup === 'function') {
        const message = Object.freeze({
          id: messageId,
          role: 'user',
          content: Object.freeze([Object.freeze({ type: 'text', text })]),
          source: Object.freeze({ kind: 'agent-message', form: 'relay' })
        })
        try {
          agent.followup(message)
          await this.phoneService.updateLedgerByOperationId(fresh.operationId, {
            notifiedChannel: 'beisen_followup'
          })
          return true
        } catch (err) {
          this.logger?.warn?.(
            `[beisen-phone-poller] guarded followup into @beisen failed: ${err instanceof Error ? err.message : String(err)}`
          )
        }
      }

      return false
    } finally {
      this.notifyingOps.delete(entry.operationId)
    }
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeInitiated?.()
    this.unsubscribeInitiated = null
    for (const opId of [...this.watches.keys()]) {
      this.stopWatch(opId)
    }
    this.listeners.clear()
  }
}

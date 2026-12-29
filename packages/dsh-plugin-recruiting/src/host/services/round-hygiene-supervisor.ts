import { inspectStartup } from '../../../bin/desktop-startup.mjs'
import { consistentTopicEvidence, matchScheduleTarget } from '../../../bin/schedule-rebind.mjs'
import { assertSingleWriter, checkBotsReply, ScheduleBlocked, withScheduleWriter } from './schedule-dispatch.js'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'

export const DEFAULT_ROTATION_SWEEP_MS = 60_000
export const DEFAULT_ZOMBIE_SWEEP_MS = 5 * 60_000
export const DEFAULT_ROTATE_MIN_TASKS = 2
export const DEFAULT_ROTATE_MIN_PROMPT_TOKENS = 80_000
export const DEFAULT_SCHEDULED_ROTATE_MIN_TASKS = 1
export const DEFAULT_SCHEDULED_ROTATE_MIN_PROMPT_TOKENS = 65_000
export const DEFAULT_ROTATE_SETTLE_GRACE_MS = 60_000
export const DEFAULT_ZOMBIE_QUIET_HOURS = 2
export const DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS = 4
export const DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES = 60
export const DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS = 3
export const DEFAULT_ZOMBIE_MAX_AGE_HOURS = 24
export const DEFAULT_ZOMBIE_CLI_IDLE_HOURS = 2
export const DEFAULT_RESTART_ZOMBIE_GRACE_MS = 60_000
export const RESTART_ZOMBIE_SETTLE_REASON_ZH = '宿主重启前中断，已自动清理挂起状态' as const

const STANDBY_PROGRESS_REPORT_RE =
  /待命中|继续待命|保持待命|原地待命|等您放行|等您.*确认|等您.*指示|等待.*放行|等待.*确认|等待.*指示|未下载.*未打招呼|未打招呼.*未耗点|本轮.*无新增|无新增.*待命/

/**
 * Returns true when a trailing `progress` report text explicitly describes a passive
 * waiting-on-human standby loop (e.g. "待命中，等您放行...未下载、未打招呼、未耗点")
 * instead of productive recruiting progress.
 */
export function isStandbyProgressReportText(text?: string | null): boolean {
  if (typeof text !== 'string') return false
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  return STANDBY_PROGRESS_REPORT_RE.test(normalized)
}

const SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM: Readonly<Record<string, PlatformId>> = Object.freeze({
  boss: 'boss',
  zhilian: 'zhilian',
  liepin: 'liepin',
  job51: '51job',
  '51job': '51job'
})

const RECRUITING_TICKET_HANDLES = new Set(['boss', 'zhilian', 'liepin', 'job51', '51job', 'beisen'])
const RECRUITING_OPS_HANDLES = new Set(['zp', 'boss', 'zhilian', 'liepin', 'job51', '51job', 'beisen'])

export interface ActiveScheduleSummary {
  scheduleId: string
  executionActive?: boolean
  lastDeliverySessionId?: string
  lastDeliveryMessageId?: string
  title: string
  kind: string
  status: string
  botId: string | null
  botHandle: string | null
  platform: PlatformId | null
  accountId?: string | null
  sessionId: string | null
  /** Item #558 P1-1: Current live sessionId of the bound bot (may differ from target.sessionId after topic rotation). */
  activeBotSessionId?: string | null
  /** Item #558 P1-1: True when schedule target.sessionId has drifted from the bot's current active sessionId. */
  sessionDrifted?: boolean
  /** Item #558 P1-1: How this schedule was deterministically bound to its owning bot without mutating schedule.json. */
  bindingSource?: 'bot_id' | 'current_session' | 'topic_history' | 'bot_handle' | 'account_binding' | 'unresolved'
  /** Item #558 P1-1: Read-only view of HR's configured cron/time-window expression (never modified). */
  scheduleExpression?: string | null
  nextScheduledAt?: string | null
  lastDeliveredAt: string | null
  /** B08: Original topicId recorded on `lastDelivery`, required whenever current topic has a topicId. */
  lastDeliveryTopicId?: string | null
  promptPreview?: string | null
  /** Step 5: Read-only audit marker distinguishing unified `@zp` hub schedules vs legacy direct-specialist schedules. */
  routingMode?: 'zp_hub' | 'direct_specialist_legacy'
}

export interface OpsOpenTicketSummary {
  ticketId: string
  botId: string | null
  botHandle: string | null
  platform: PlatformId | null
  accountId?: string | null
  title: string
  createdAt: string | null
  updatedAt: string | null
  ageMinutes: number
  lastReportStatus: string | null
  lastReportSummary: string | null
  reportCount: number
  isStaleBlocked: boolean
  hasActiveCliProcess: boolean
  isBotRunning: boolean
}

export interface OpsOverviewResult {
  schedules: ActiveScheduleSummary[]
  openTickets: OpsOpenTicketSummary[]
  counts: {
    activeSchedules: number
    pausedSchedules: number
    openTickets: number
    staleBlockedTickets: number
    activeCliProcesses: number
    legacyDirectSpecialistSchedules?: number
  }
  legacyDirectSpecialistNotice?: string | null
  botsApiReachable: boolean
}

export interface HygieneAuditEntry {
  at: string
  action:
    | 'topic_rotated'
    | 'zombie_ticket_stopped'
    | 'restart_zombie_settled'
    | 'handover_takeover_human'
    | 'handover_release_to_ai'
    | 'schedule_paused'
    | 'schedule_resumed'
    | 'schedule_run_now'
    | 'schedule_activation_blocked'
    | 'schedule_network_retry_scheduled'
    | 'schedule_network_retry_triggered'
    | 'schedule_network_retry_skipped'
    | 'ticket_stopped_by_hr'
    | 'ticket_closed_by_hr'
    | 'boss_paid_search_configured'
    | 'offline_job_archive_updated'
    | 'stale_inbox_backlog_settled'
    | 'platform_alerts_muted'
    | 'platform_alerts_unmuted'
    | 'bot_memory_pruned'
  targetId: string
  botHandle: string | null
  platform: PlatformId | null
  reason: string
  ok: boolean
  error?: string
}

export interface RoundHygieneSupervisorOptions {
  coordinator?: ChannelSessionCoordinator
  listProcesses?: () => Promise<string>
  inspectStartupFn?: typeof inspectStartup
  logger?: {
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  validScheduleBinding?: (bot: { id: string; handle: string }, platform: PlatformId | null, slot: string | null) => boolean
  botsCacheDir?: string
  scheduleJsonPath?: string
  workbenchDir?: string
  fetchImpl?: typeof globalThis.fetch
  now?: () => number
  rotationSweepMs?: number
  zombieSweepMs?: number
  rotateMinTasks?: number
  rotateMinPromptTokens?: number
  scheduledRotateMinTasks?: number
  scheduledRotateMinPromptTokens?: number
  rotateSettleGraceMs?: number
  zombieQuietHours?: number
  zombieMinProgressReports?: number
  zombieStandbyQuietMinutes?: number
  zombieStandbyMinReports?: number
  zombieMaxAgeHours?: number
  zombieCliIdleHours?: number
  /** Item #845: Host process startup timestamp (epoch ms); defaults to `now()` at construction time. */
  bootAtMs?: number
  /** Item #845: Startup grace window (ms) before reaping pre-boot orphan tickets (default 60s). */
  restartZombieGraceMs?: number
  /** Item #845: Optional in-memory check returning true if a ticket currently has a live running turn. */
  hasLiveTurnForTicket?: (ticket: {
    ticketId: string
    botId: string | null
    sessionId: string | null
    platform: PlatformId | null
  }) => boolean
  /** Optional callback invoked when a zombie ticket is settled so stale blocker badges can clear. */
  onTicketSettled?: (ticketId: string) => void
  /** Optional callback returning last CLI execution epoch ms for a platform (for 24h idle check). */
  getLastCliActivityAt?: (platform: PlatformId | null) => number | null
  /** Optional callback returning active CLI execution count for a platform. */
  getActiveCliCount?: (platform: PlatformId) => number
  /** Optional registry lookup mapping any dedicated account bot (`@boss-limin`) to `(platform, accountId)`. */
  resolveAccountBot?: (bot: { id: string; handle: string }) => {
    platform: PlatformId
    accountId: string
    handle: string
  } | null
}

interface StoredBot {
  id: string
  handle?: string
  sessionId?: string | null
}

interface StoredTopicCurrent {
  sessionId?: string
  topicId?: string
  startedAt?: number
  lastActiveAt?: number
  lastHumanAt?: number
  lastScheduledDeliveryAt?: number
  pendingConfirmation?: boolean
  awaitingUserReply?: boolean
  lastPrompt?: number
  tasks?: number
}

interface StoredTopicHistoryEntry {
  sessionId?: string
  topicId?: string
}

interface StoredBotTopicsEntry {
  current?: StoredTopicCurrent
  history?: StoredTopicHistoryEntry[]
  topics?: StoredTopicHistoryEntry[]
  sessions?: Array<string | StoredTopicHistoryEntry>
}

interface StoredTopicsDoc {
  bots?: Record<string, StoredBotTopicsEntry>
}

function collectBotKnownSessionIds(
  bot: StoredBot,
  topicsEntry?: StoredBotTopicsEntry | null,
  extraSessions?: ReadonlySet<string>
): Set<string> {
  const out = new Set<string>()
  if (typeof bot.sessionId === 'string' && bot.sessionId.trim()) out.add(bot.sessionId.trim())
  if (typeof topicsEntry?.current?.sessionId === 'string' && topicsEntry.current.sessionId.trim()) {
    out.add(topicsEntry.current.sessionId.trim())
  }
  for (const h of topicsEntry?.history ?? []) {
    if (typeof h?.sessionId === 'string' && h.sessionId.trim()) out.add(h.sessionId.trim())
  }
  for (const t of topicsEntry?.topics ?? []) {
    if (typeof t?.sessionId === 'string' && t.sessionId.trim()) out.add(t.sessionId.trim())
  }
  for (const s of topicsEntry?.sessions ?? []) {
    if (typeof s === 'string' && s.trim()) out.add(s.trim())
    else if (s && typeof s === 'object' && typeof s.sessionId === 'string' && s.sessionId.trim()) {
      out.add(s.sessionId.trim())
    }
  }
  if (extraSessions) {
    for (const s of extraSessions) {
      if (s.trim()) out.add(s.trim())
    }
  }
  return out
}

function extractScheduleExpression(record: Record<string, unknown> | null): string | null {
  if (!record) return null
  for (const key of ['cron', 'cronExpression', 'expression', 'rrule', 'schedule', 'window']) {
    const val = record[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  const interval = record.intervalMs ?? record.everyMs ?? record.every
  if (typeof interval === 'number' && Number.isFinite(interval) && interval > 0) {
    return `interval:${interval}ms`
  }
  return null
}

interface StoredTicketReport {
  at?: number
  status?: string
  text?: string
  summary?: string
  body?: string
}

function extractTicketReportText(report?: StoredTicketReport | null): string {
  if (!report) return ''
  if (typeof report.text === 'string' && report.text.trim()) return report.text
  if (typeof report.summary === 'string' && report.summary.trim()) return report.summary
  if (typeof report.body === 'string' && report.body.trim()) return report.body
  return ''
}

export interface StoredTicket {
  id: string
  botId?: string
  agentId?: string
  sessionId?: string | null
  status?: string
  createdAt?: number
  updatedAt?: number
  startedAt?: number
  lastEventAt?: number
  lastHumanAt?: number
  lastRequesterAt?: number
  ended?: boolean | { at?: number; by?: string; outcome?: string } | null
  archivedAt?: number | string | null
  reports?: StoredTicketReport[]
}

const TERMINAL_TICKET_STATUSES = new Set([
  'closed',
  'done',
  'stopped',
  'resolved',
  'cancelled',
  'canceled',
  'failed',
  'completed',
  'archived'
])

/**
 * Single source of truth for whether a `tickets.json` entry is still open/active.
 * Real DSH `tickets.json` records omit `status` and mark completion via `ended: { at, by, outcome }`
 * and/or `archivedAt` (and synthetic/newer schemas may also use boolean `ended: true` or terminal `status`).
 * A ticket is considered open ONLY when it is neither ended nor archived nor in an explicit terminal status.
 */
export function isStoredTicketOpen(ticket: StoredTicket | null | undefined): boolean {
  if (!ticket) return false
  if (
    (typeof ticket.archivedAt === 'number' && Number.isFinite(ticket.archivedAt) && ticket.archivedAt > 0) ||
    (typeof ticket.archivedAt === 'string' && ticket.archivedAt.trim().length > 0)
  ) {
    return false
  }
  if (ticket.ended === true) return false
  if (ticket.ended && typeof ticket.ended === 'object') {
    return false
  }
  const st = String(ticket.status ?? '').trim().toLowerCase()
  if (st && TERMINAL_TICKET_STATUSES.has(st)) {
    return false
  }
  return true
}

function resolveStoredTicketBotId(ticket: StoredTicket | null | undefined): string | null {
  if (!ticket) return null
  const raw = typeof ticket.botId === 'string' && ticket.botId.trim()
    ? ticket.botId.trim()
    : typeof ticket.agentId === 'string' && ticket.agentId.trim()
      ? ticket.agentId.trim()
      : null
  return raw
}

interface LocalMobileCreds {
  port: number
  token: string
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * Plugin-side Automatic Session Hygiene & Zombie Ticket Reaper (Option A: 0-byte patches/ diff).
 * Communicates with `@kadaliao/dsh-bots` via its sanctioned local HTTP API (`127.0.0.1:<port>/__dsh_bots/...`),
 * strictly scoped to recruiting specialist bots and recruiting tickets.
 */
export class RoundHygieneSupervisor {
  private readonly coordinator?: ChannelSessionCoordinator
  private readonly listProcesses?: () => Promise<string>
  private readonly inspectStartupFn: typeof inspectStartup
  private readonly logger?: RoundHygieneSupervisorOptions['logger']
  private readonly validScheduleBinding?: RoundHygieneSupervisorOptions['validScheduleBinding']
  private readonly botsCacheDir: string
  private readonly scheduleJsonPath: string
  private readonly workbenchDir?: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly rotationSweepMs: number
  private readonly zombieSweepMs: number
  private readonly rotateMinTasks: number
  private readonly rotateMinPromptTokens: number
  private readonly scheduledRotateMinTasks: number
  private readonly scheduledRotateMinPromptTokens: number
  private readonly rotateSettleGraceMs: number
  private readonly zombieQuietHours: number
  private readonly zombieMinProgressReports: number
  private readonly zombieStandbyQuietMinutes: number
  private readonly zombieStandbyMinReports: number
  private readonly zombieMaxAgeHours: number
  private readonly zombieCliIdleHours: number
  private readonly bootAtMs: number
  private readonly restartZombieGraceMs: number
  private hasLiveTurnForTicket?: RoundHygieneSupervisorOptions['hasLiveTurnForTicket']
  private onTicketSettled?: RoundHygieneSupervisorOptions['onTicketSettled']
  private readonly getLastCliActivityAt?: (platform: PlatformId | null) => number | null
  private readonly getActiveCliCount?: (platform: PlatformId) => number
  private resolveAccountBot?: (bot: { id: string; handle: string }) => {
    platform: PlatformId
    accountId: string
    handle: string
  } | null
  private readonly humanInteractionAtBySession = new Map<string, number>()
  private readonly pendingConfirmationBySession = new Map<string, boolean>()
  private readonly completedScheduledDeliveryByBot = new Map<
    string,
    { sessionId: string; topicId?: string | null; topicStartedAtMs?: number | null; completedAtMs: number }
  >()
  /** Item #558 P1-1: Remembers prior sessionIds rotated away from a bot so active schedules stay bound to that bot. */
  private readonly knownHistoricalSessionsByBot = new Map<string, Set<string>>()

  private rotationTimer: ReturnType<typeof setInterval> | null = null
  private zombieTimer: ReturnType<typeof setInterval> | null = null
  private restartZombieTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private readonly auditLog: HygieneAuditEntry[] = []

  constructor(options: RoundHygieneSupervisorOptions = {}) {
    const dshHome = path.join(os.homedir(), '.dsh')
    this.coordinator = options.coordinator
    this.listProcesses = options.listProcesses
    this.inspectStartupFn = options.inspectStartupFn ?? inspectStartup
    this.logger = options.logger
    this.validScheduleBinding = options.validScheduleBinding
    this.botsCacheDir = options.botsCacheDir ?? path.join(dshHome, 'cache', 'bots')
    this.scheduleJsonPath =
      options.scheduleJsonPath ?? path.join(dshHome, 'storages', 'schedule.json')
    this.workbenchDir = options.workbenchDir
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => Date.now())
    this.rotationSweepMs = Math.max(5_000, options.rotationSweepMs ?? DEFAULT_ROTATION_SWEEP_MS)
    this.zombieSweepMs = Math.max(10_000, options.zombieSweepMs ?? DEFAULT_ZOMBIE_SWEEP_MS)
    this.rotateMinTasks = Math.max(1, options.rotateMinTasks ?? DEFAULT_ROTATE_MIN_TASKS)
    this.rotateMinPromptTokens = Math.max(
      10_000,
      options.rotateMinPromptTokens ?? DEFAULT_ROTATE_MIN_PROMPT_TOKENS
    )
    this.scheduledRotateMinTasks = Math.max(
      1,
      options.scheduledRotateMinTasks ??
        (options.rotateMinTasks !== undefined
          ? options.rotateMinTasks
          : DEFAULT_SCHEDULED_ROTATE_MIN_TASKS)
    )
    this.scheduledRotateMinPromptTokens = Math.max(
      10_000,
      options.scheduledRotateMinPromptTokens ??
        (options.rotateMinPromptTokens !== undefined
          ? options.rotateMinPromptTokens
          : DEFAULT_SCHEDULED_ROTATE_MIN_PROMPT_TOKENS)
    )
    this.rotateSettleGraceMs = Math.max(
      0,
      options.rotateSettleGraceMs ?? DEFAULT_ROTATE_SETTLE_GRACE_MS
    )
    this.zombieQuietHours = Math.max(1, options.zombieQuietHours ?? DEFAULT_ZOMBIE_QUIET_HOURS)
    this.zombieMinProgressReports = Math.max(
      2,
      options.zombieMinProgressReports ?? DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS
    )
    this.zombieStandbyQuietMinutes = Math.max(
      1,
      options.zombieStandbyQuietMinutes ?? DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES
    )
    this.zombieStandbyMinReports = Math.max(
      2,
      options.zombieStandbyMinReports ?? DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS
    )
    this.zombieMaxAgeHours = Math.max(2, options.zombieMaxAgeHours ?? DEFAULT_ZOMBIE_MAX_AGE_HOURS)
    this.zombieCliIdleHours = Math.max(1, options.zombieCliIdleHours ?? DEFAULT_ZOMBIE_CLI_IDLE_HOURS)
    this.bootAtMs =
      typeof options.bootAtMs === 'number' && Number.isFinite(options.bootAtMs) && options.bootAtMs > 0
        ? Math.trunc(options.bootAtMs)
        : this.now()
    this.restartZombieGraceMs = Math.max(
      0,
      options.restartZombieGraceMs ?? DEFAULT_RESTART_ZOMBIE_GRACE_MS
    )
    this.hasLiveTurnForTicket = options.hasLiveTurnForTicket
    this.onTicketSettled = options.onTicketSettled
    this.getLastCliActivityAt = options.getLastCliActivityAt
    this.getActiveCliCount = options.getActiveCliCount
    this.resolveAccountBot = options.resolveAccountBot
  }

  setAccountBotResolver(
    resolver?: (bot: { id: string; handle: string }) => {
      platform: PlatformId
      accountId: string
      handle: string
    } | null
  ): void {
    this.resolveAccountBot = resolver
  }

  /** Item #845: Wires in-memory active session turn check so live turns are NEVER mistaken for restart orphans. */
  setLiveTurnChecker(checker?: RoundHygieneSupervisorOptions['hasLiveTurnForTicket']): void {
    this.hasLiveTurnForTicket = checker
  }

  setOnTicketSettled(listener?: RoundHygieneSupervisorOptions['onTicketSettled']): void {
    this.onTicketSettled = listener
  }

  getBootAtMs(): number {
    return this.bootAtMs
  }

  /** Records a non-scheduled human message/turn on `sessionId` so automatic topic rotation will NEVER interrupt a live HR follow-up. */
  recordHumanInteraction(sessionId: string, atMs = this.now()): void {
    const clean = sessionId.trim()
    if (!clean) return
    const prev = this.humanInteractionAtBySession.get(clean) ?? 0
    if (atMs >= prev) {
      this.humanInteractionAtBySession.set(clean, atMs)
    }
  }

  /** Marks whether `sessionId` currently has an unresolved HR confirmation or pending question. */
  setPendingConfirmation(sessionId: string, pending: boolean): void {
    const clean = sessionId.trim()
    if (!clean) return
    if (pending) this.pendingConfirmationBySession.set(clean, true)
    else this.pendingConfirmationBySession.delete(clean)
  }

  /** Records completion of a scheduled delivery bound to `(botId, sessionId, topicId?, topicStartedAtMs?)`. */
  recordScheduledDeliveryCompleted(
    botId: string,
    sessionId: string,
    atMs = this.now(),
    topicId?: string | null,
    topicStartedAtMs?: number | null
  ): void {
    const cleanBot = botId.trim()
    const cleanSession = sessionId.trim()
    if (!cleanBot || !cleanSession) return
    const validStartedAt =
      typeof topicStartedAtMs === 'number' && Number.isFinite(topicStartedAtMs) && topicStartedAtMs > 0
        ? Math.trunc(topicStartedAtMs)
        : null
    this.completedScheduledDeliveryByBot.set(cleanBot, {
      sessionId: cleanSession,
      topicId: typeof topicId === 'string' && topicId.trim() ? topicId.trim() : null,
      topicStartedAtMs: validStartedAt,
      completedAtMs: atMs
    })
  }

  /** Item #817: Reads `(sessionId, topicId, startedAt)` from `topics.json` so rotation works even when `dsh-bots` omits `topicId`. */
  readCurrentTopicAnchorForBotSync(botId: string): {
    sessionId: string | null
    topicId: string | null
    startedAt: number | null
  } {
    const cleanBot = botId.trim()
    if (!cleanBot) return { sessionId: null, topicId: null, startedAt: null }
    try {
      const raw = fsSync.readFileSync(path.join(this.botsCacheDir, 'topics.json'), 'utf8')
      const topicsDoc = JSON.parse(raw) as { bots?: Record<string, { current?: StoredTopicCurrent }> }
      const cur = topicsDoc?.bots?.[cleanBot]?.current
      const rawSessionId = cur?.sessionId
      const rawTopicId = cur?.topicId
      const rawStartedAt = Number(cur?.startedAt ?? 0)
      return {
        sessionId: typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : null,
        topicId: typeof rawTopicId === 'string' && rawTopicId.trim() ? rawTopicId.trim() : null,
        startedAt: Number.isFinite(rawStartedAt) && rawStartedAt > 0 ? Math.trunc(rawStartedAt) : null
      }
    } catch {
      return { sessionId: null, topicId: null, startedAt: null }
    }
  }

  /** B08: Reads the bot's current `topicId` from `topics.json` so turn start/end capture exact topic identity. */
  async readCurrentTopicIdForBot(botId: string): Promise<string | null> {
    const cleanBot = botId.trim()
    if (!cleanBot) return null
    const topicsDoc = await readJsonSafe<{ bots?: Record<string, { current?: StoredTopicCurrent }> }>(
      path.join(this.botsCacheDir, 'topics.json')
    )
    const rawTopicId = topicsDoc?.bots?.[cleanBot]?.current?.topicId
    return typeof rawTopicId === 'string' && rawTopicId.trim() ? rawTopicId.trim() : null
  }

  /** B08: Synchronous variant for synchronous `turn/start` listeners when event lacks explicit `topicId`. */
  readCurrentTopicIdForBotSync(botId: string): string | null {
    const cleanBot = botId.trim()
    if (!cleanBot) return null
    try {
      const raw = fsSync.readFileSync(path.join(this.botsCacheDir, 'topics.json'), 'utf8')
      const topicsDoc = JSON.parse(raw) as { bots?: Record<string, { current?: StoredTopicCurrent }> }
      const rawTopicId = topicsDoc?.bots?.[cleanBot]?.current?.topicId
      return typeof rawTopicId === 'string' && rawTopicId.trim() ? rawTopicId.trim() : null
    } catch {
      return null
    }
  }

  private resolveRecruitingBotTarget(bot: StoredBot | null | undefined): {
    isOpsBot: boolean
    isTicketBot: boolean
    platform: PlatformId | null
    accountId: string | null
    handle: string | null
  } {
    if (!bot) {
      return { isOpsBot: false, isTicketBot: false, platform: null, accountId: null, handle: null }
    }
    const handle = bot.handle?.toLowerCase() ?? null
    const bound = this.resolveAccountBot?.({ id: bot.id, handle: handle ?? '' }) ?? null
    if (bound) {
      return {
        isOpsBot: true,
        isTicketBot: true,
        platform: bound.platform,
        accountId: bound.accountId,
        handle: handle || bound.handle
      }
    }
    if (!handle) {
      return { isOpsBot: false, isTicketBot: false, platform: null, accountId: null, handle: null }
    }
    const platform = SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM[handle] ?? null
    return {
      isOpsBot: RECRUITING_OPS_HANDLES.has(handle),
      isTicketBot: RECRUITING_TICKET_HANDLES.has(handle),
      platform,
      accountId: platform ? 'default' : null,
      handle
    }
  }

  start(): void {
    if (this.disposed) return
    if (!this.rotationTimer) {
      this.rotationTimer = setInterval(() => {
        void this.sweepTopicRotations().catch(() => undefined)
      }, this.rotationSweepMs)
      this.rotationTimer.unref?.()
    }
    if (!this.zombieTimer) {
      this.zombieTimer = setInterval(() => {
        void this.sweepZombieTickets().catch(() => undefined)
      }, this.zombieSweepMs)
      this.zombieTimer.unref?.()
    }
    if (!this.restartZombieTimer && this.restartZombieGraceMs < this.zombieSweepMs) {
      this.restartZombieTimer = setTimeout(() => {
        this.restartZombieTimer = null
        void this.sweepZombieTickets().catch(() => undefined)
      }, this.restartZombieGraceMs + 1_000)
      this.restartZombieTimer.unref?.()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.rotationTimer) {
      clearInterval(this.rotationTimer)
      this.rotationTimer = null
    }
    if (this.zombieTimer) {
      clearInterval(this.zombieTimer)
      this.zombieTimer = null
    }
    if (this.restartZombieTimer) {
      clearTimeout(this.restartZombieTimer)
      this.restartZombieTimer = null
    }
  }

  getRecentAuditEntries(limit = 50): HygieneAuditEntry[] {
    return this.auditLog.slice(-Math.max(1, limit))
  }

  /** Appends a zero-PII Chief-of-Staff governance audit entry to memory and `hygiene-audit.jsonl`. */
  async recordGovernanceAudit(entry: Omit<HygieneAuditEntry, 'at'> & { at?: string }): Promise<void> {
    await this.recordAudit({
      ...entry,
      at: entry.at ?? new Date(this.now()).toISOString()
    })
  }

  private async recordAudit(entry: HygieneAuditEntry): Promise<void> {
    this.auditLog.push(entry)
    if (this.auditLog.length > 200) {
      this.auditLog.splice(0, this.auditLog.length - 200)
    }
    if (!this.workbenchDir) return
    const filePath = path.join(this.workbenchDir, 'rounds', 'hygiene-audit.jsonl')
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
      await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Non-fatal audit write failure
    }
  }

  private async readBots(): Promise<StoredBot[]> {
    const raw = await readJsonSafe<unknown>(path.join(this.botsCacheDir, 'bots.json'))
    if (Array.isArray(raw)) return raw as StoredBot[]
    const rec = asRecord(raw)
    return Array.isArray(rec?.bots) ? (rec.bots as StoredBot[]) : []
  }

  private async readMobileCreds(): Promise<LocalMobileCreds | null> {
    const raw = await readJsonSafe<Record<string, unknown>>(
      path.join(this.botsCacheDir, 'mobile.json')
    )
    if (!raw) return null
    const port = Number(raw.port)
    const token = typeof raw.token === 'string' ? raw.token.trim() : ''
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !token) return null
    return { port, token }
  }

  private async callBotsApi<T>(
    creds: LocalMobileCreds,
    method: 'GET' | 'POST',
    relPath: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const url = `http://127.0.0.1:${creds.port}/__dsh_bots/${relPath}`
    const resp = await this.fetchImpl(url, {
      method, signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bearer ${creds.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    })
    return checkBotsReply(resp.status, await resp.text()) as T
  }

  private rememberBotSession(botId: string, sessionId?: string | null): void {
    const cleanBot = botId.trim()
    const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!cleanBot || !cleanSession) return
    const set = this.knownHistoricalSessionsByBot.get(cleanBot) ?? new Set<string>()
    set.add(cleanSession)
    this.knownHistoricalSessionsByBot.set(cleanBot, set)
  }

  private resolveScheduleOwnerBot(
    entry: Record<string, unknown>,
    record: Record<string, unknown> | null,
    target: Record<string, unknown> | null,
    bots: readonly StoredBot[],
    topicsDoc: StoredTopicsDoc | null
  ): {
    bot: StoredBot | null
    activeBotSessionId: string | null
    bindingSource: NonNullable<ActiveScheduleSummary['bindingSource']>
  } {
    const candidates = bots.map(bot => {
      const current = topicsDoc?.bots?.[bot.id]?.current?.sessionId?.trim() || bot.sessionId?.trim() || null
      const history = collectBotKnownSessionIds(
        bot, topicsDoc?.bots?.[bot.id], this.knownHistoricalSessionsByBot.get(bot.id)
      )
      const { platform, accountId, handle, isOpsBot } = this.resolveRecruitingBotTarget(bot)
      const valid = !!bot.id && !!handle && isOpsBot && (!bot.sessionId || current === bot.sessionId.trim()) &&
        (this.validScheduleBinding?.({ id: bot.id, handle }, platform, accountId) ?? true)
      return { id: bot.id, current, history, valid, platform, accountId, handle }
    })
    const match = matchScheduleTarget(candidates, target, record, entry)
    if (match && !consistentTopicEvidence(topicsDoc?.bots ?? {}, candidates[match.index], target, record, entry)) {
      return { bot: null, activeBotSessionId: null, bindingSource: 'unresolved' }
    }
    if (!match) return { bot: null, activeBotSessionId: null, bindingSource: 'unresolved' }
    return { bot: bots[match.index], activeBotSessionId: candidates[match.index].current, bindingSource: match.bindingSource }
  }

  /**
   * Read-only lookup of active recurring recruiting schedules from `schedule.json` + `bots.json` + `topics.json`.
   * Used by `recruit_channel_accounts` so `@zp` can avoid spawning conflicting ad-hoc tickets.
   */
  async listActiveRecruitingSchedules(): Promise<ActiveScheduleSummary[]> {
    const [schedDoc, bots, topicsDoc] = await Promise.all([
      readJsonSafe<Record<string, unknown>>(this.scheduleJsonPath),
      this.readBots(),
      readJsonSafe<StoredTopicsDoc>(path.join(this.botsCacheDir, 'topics.json'))
    ])
    const tables = asRecord(schedDoc?.tables)
    const tasks = asRecord(tables?.tasks)
    if (!tasks) return []

    const out: ActiveScheduleSummary[] = []
    for (const [scheduleId, entryRaw] of Object.entries(tasks)) {
      const entry = asRecord(entryRaw)
      if (!entry || entry.status !== 'active') continue
      const record = asRecord(entry.record)
      const target = asRecord(entry.target)
      const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : null
      const owner = this.resolveScheduleOwnerBot(entry, record, target, bots, topicsDoc)
      const bot = owner.bot
      const resolved = this.resolveRecruitingBotTarget(bot)
      const handle = resolved.handle
      const platform = resolved.platform
      const activeBotSessionId = owner.activeBotSessionId
      const sessionDrifted = Boolean(sessionId && activeBotSessionId && sessionId !== activeBotSessionId)
      const scheduleExpression = extractScheduleExpression(record)
      const lastDelivery = asRecord(entry.lastDelivery)
      const deliveryStatus = String(lastDelivery?.status ?? lastDelivery?.outcome ?? '')
        .trim()
        .toLowerCase()
      const explicitCompletedAt =
        (deliveryStatus === 'completed' || deliveryStatus === 'succeeded' || deliveryStatus === 'done') &&
        typeof lastDelivery?.completedAt === 'string' &&
        lastDelivery.completedAt.trim()
          ? lastDelivery.completedAt.trim()
          : null
      const lastDeliveryTopicObj = asRecord(lastDelivery?.topic)
      const explicitDeliveryTopicId =
        typeof lastDelivery?.topicId === 'string' && lastDelivery.topicId.trim()
          ? lastDelivery.topicId.trim()
          : typeof lastDeliveryTopicObj?.id === 'string' && lastDeliveryTopicObj.id.trim()
            ? lastDeliveryTopicObj.id.trim()
            : null
      out.push({
        scheduleId,
        ...(typeof lastDelivery?.targetSessionId === 'string' ? { lastDeliverySessionId: lastDelivery.targetSessionId } : {}),
        ...(typeof lastDelivery?.messageId === 'string' ? { lastDeliveryMessageId: lastDelivery.messageId } : {}),
        ...(entry.executionActive || record?.executionActive || entry.activeExecution || entry.running ||
          entry.pendingDelivery || /^(?:running|pending|active|queued|started|in_progress)$/i.test(String(lastDelivery?.status))
          ? { executionActive: true } : {}),
        title: typeof record?.title === 'string' ? record.title : scheduleId,
        kind: typeof record?.kind === 'string' ? record.kind : 'unknown',
        status: String(entry.status),
        botId: bot?.id ?? null,
        botHandle: handle,
        platform,
        ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
        sessionId,
        ...(activeBotSessionId ? { activeBotSessionId } : {}),
        ...(sessionDrifted ? { sessionDrifted: true } : {}),
        bindingSource: owner.bindingSource,
        ...(scheduleExpression ? { scheduleExpression } : {}),
        lastDeliveredAt: explicitCompletedAt,
        ...(explicitDeliveryTopicId ? { lastDeliveryTopicId: explicitDeliveryTopicId } : {})
      })
    }
    return out
  }

  /**
   * Sweeps scheduled recruiting specialist bots and rotates idle topics ONLY when strictly bound
   * to a completed scheduled delivery on the exact current topic, with confirmed `'idle'` activity,
   * zero open tickets, zero recent human follow-ups or pending confirmations, and a fresh live
   * activity + topic re-read immediately before calling `POST topic/new`.
   */
  async sweepTopicRotations(): Promise<HygieneAuditEntry[]> {
    if (this.disposed) return []
    const [creds, bots, activeSchedules, topicsDoc, ticketsDoc] = await Promise.all([
      this.readMobileCreds(),
      this.readBots(),
      this.listActiveRecruitingSchedules(),
      readJsonSafe<{ bots?: Record<string, { current?: StoredTopicCurrent }> }>(
        path.join(this.botsCacheDir, 'topics.json')
      ),
      readJsonSafe<{ tickets?: StoredTicket[] }>(path.join(this.botsCacheDir, 'tickets.json'))
    ])
    if (!creds || !topicsDoc?.bots) return []

    const schedulesByBot = new Map<string, ActiveScheduleSummary[]>()
    for (const s of activeSchedules) {
      if (s.status !== 'active' || s.kind === 'at' || !s.botId || !s.platform) continue
      const arr = schedulesByBot.get(s.botId) ?? []
      arr.push(s)
      schedulesByBot.set(s.botId, arr)
    }
    if (schedulesByBot.size === 0) return []

    const botsWithOpenTickets = new Set<string>()
    for (const t of ticketsDoc?.tickets ?? []) {
      const ownerBotId = resolveStoredTicketBotId(t)
      if (ownerBotId && isStoredTicketOpen(t)) {
        botsWithOpenTickets.add(ownerBotId)
      }
    }

    let activityBots: Record<string, { status?: string }> = {}
    try {
      const act = await this.callBotsApi<{ bots?: Record<string, { status?: string }> }>(
        creds,
        'GET',
        'activity'
      )
      activityBots = act.bots ?? {}
    } catch {
      return []
    }

    const actions: HygieneAuditEntry[] = []
    const nowMs = this.now()

    for (const bot of bots) {
      const botSchedules = schedulesByBot.get(bot.id)
      if (!botSchedules || botSchedules.length === 0) continue
      const resolved = this.resolveRecruitingBotTarget(bot)
      const handle = resolved.handle ?? ''
      const platform = resolved.platform
      if (!platform) continue

      // Precondition 1 (P1-05): bot activity MUST be explicitly confirmed `'idle'` (unknown/missing entry -> DO NOT rotate!)
      const activityEntry = activityBots[bot.id]
      if (!activityEntry || activityEntry.status !== 'idle') continue

      // Precondition 2: never rotate a bot that currently has an open ticket
      if (botsWithOpenTickets.has(bot.id)) continue

      // Precondition 3: target account slot must not be locked in ai_running or running any CLI process
      if (this.coordinator) {
        const slotTarget = resolved.accountId ? (`${platform}:${resolved.accountId}` as const) : platform
        const status = this.coordinator.getStatus(platform, resolved.accountId ?? undefined)
        if (
          status.state === 'ai_running' ||
          status.state === 'syncing_to_ai' ||
          this.coordinator.isSlotActivelyLockedOrExecuting(slotTarget)
        ) {
          continue
        }
      }
      if (this.getActiveCliCount && this.getActiveCliCount(platform) > 0) continue

      // Precondition 4 (P1-05 & B08 & Item #817): current topic MUST match an active schedule AND have a
      // VERIFIED completion event bound to THIS exact topic!
      // - When `currentTopic.topicId` is explicitly present: strictly require exact `topicId` match.
      // - When `currentTopic.topicId` is missing (real `dsh-bots/lib/topics.mjs` only stores `sessionId` + `startedAt`):
      //   require valid `currentTopic.startedAt > 0` AND a completion explicitly anchored to `(sessionId, startedAt)`.
      const currentTopic = topicsDoc.bots[bot.id]?.current
      if (!currentTopic || !currentTopic.sessionId) continue
      const topicSessionId = currentTopic.sessionId
      const currentTopicId =
        typeof currentTopic.topicId === 'string' && currentTopic.topicId.trim()
          ? currentTopic.topicId.trim()
          : null
      const topicStartedAt = Number(currentTopic.startedAt ?? 0)
      const hasValidStartedAtAnchor = Number.isFinite(topicStartedAt) && topicStartedAt > 0
      const completionTopicMatches = (
        candidateTopicId?: string | null,
        candidateTopicStartedAt?: number | null
      ): boolean => {
        if (currentTopicId) {
          const clean = typeof candidateTopicId === 'string' ? candidateTopicId.trim() : ''
          return clean.length > 0 && clean === currentTopicId
        }
        if (!hasValidStartedAtAnchor) return false
        return (
          typeof candidateTopicStartedAt === 'number' &&
          Number.isFinite(candidateTopicStartedAt) &&
          Math.trunc(candidateTopicStartedAt) === Math.trunc(topicStartedAt)
        )
      }
      const matchingSchedule = botSchedules.find(
        (s) => s.sessionId === topicSessionId || (s.botId === bot.id && s.activeBotSessionId === topicSessionId)
      )
      const recordedCompletion = this.completedScheduledDeliveryByBot.get(bot.id)
      const hasMatchingCompletion = Boolean(
        recordedCompletion &&
          recordedCompletion.sessionId === topicSessionId &&
          completionTopicMatches(recordedCompletion.topicId, recordedCompletion.topicStartedAtMs)
      )
      if (!matchingSchedule && !hasMatchingCompletion) continue

      const verifiedScheduleCompletedMs =
        matchingSchedule?.lastDeliveredAt &&
        completionTopicMatches(matchingSchedule.lastDeliveryTopicId, null)
          ? Date.parse(matchingSchedule.lastDeliveredAt)
          : Number.NaN
      const completedScheduledMs = Math.max(
        Number.isFinite(verifiedScheduleCompletedMs) ? verifiedScheduleCompletedMs : 0,
        hasMatchingCompletion ? recordedCompletion!.completedAtMs : 0
      )
      if (completedScheduledMs <= 0) {
        // No verified completed scheduled delivery on this topic -> conservative preserve!
        continue
      }
      if (topicStartedAt > 0 && completedScheduledMs < topicStartedAt) {
        // Last scheduled delivery happened BEFORE this topic started (current topic is a fresh human topic!) -> preserve!
        continue
      }

      // Precondition 5 (P1-05): exclude human follow-ups & pending confirmations
      if (
        currentTopic.pendingConfirmation === true ||
        currentTopic.awaitingUserReply === true ||
        this.pendingConfirmationBySession.get(topicSessionId) === true
      ) {
        continue
      }
      const lastHumanMs = Math.max(
        Number(currentTopic.lastHumanAt ?? 0),
        this.humanInteractionAtBySession.get(topicSessionId) ?? 0
      )
      if (lastHumanMs > 0 && lastHumanMs >= completedScheduledMs) {
        continue
      }

      // Precondition 6: scheduled specialist topic exceeds single-round/prompt threshold AND settle grace elapsed
      const tasks = Number(currentTopic.tasks ?? 0)
      const lastPrompt = Number(currentTopic.lastPrompt ?? 0)
      const lastActiveAt = Number(currentTopic.lastActiveAt ?? 0)
      const effectiveMinTasks = this.scheduledRotateMinTasks
      const effectiveMinPromptTokens = this.scheduledRotateMinPromptTokens
      if (tasks < effectiveMinTasks && lastPrompt < effectiveMinPromptTokens) continue
      if (lastActiveAt > 0 && nowMs - lastActiveAt < this.rotateSettleGraceMs) continue

      // Precondition 7 (P1-05 & B08): Live re-read of `/activity`, `topics.json` (incl. topicId!),
      // AND `tickets.json` immediately before calling `POST topic/new`. Any error or mismatch -> preserve!
      try {
        const [liveAct, liveTopics, liveTickets] = await Promise.all([
          this.callBotsApi<{ bots?: Record<string, { status?: string }> }>(creds, 'GET', 'activity'),
          readJsonSafe<{ bots?: Record<string, { current?: StoredTopicCurrent }> }>(
            path.join(this.botsCacheDir, 'topics.json')
          ),
          readJsonSafe<{ tickets?: StoredTicket[] }>(path.join(this.botsCacheDir, 'tickets.json'))
        ])
        if (liveAct.bots?.[bot.id]?.status !== 'idle') continue
        const hasLiveOpenTicket = (liveTickets?.tickets ?? []).some((t) => {
          if (resolveStoredTicketBotId(t) !== bot.id) return false
          return isStoredTicketOpen(t)
        })
        if (hasLiveOpenTicket) continue
        const liveTopic = liveTopics?.bots?.[bot.id]?.current
        const liveTopicId =
          typeof liveTopic?.topicId === 'string' && liveTopic.topicId.trim()
            ? liveTopic.topicId.trim()
            : null
        const liveStartedAt = Number(liveTopic?.startedAt ?? 0)
        const liveAnchorMatches = currentTopicId
          ? Boolean(liveTopicId && liveTopicId === currentTopicId)
          : Boolean(
              !liveTopicId &&
                hasValidStartedAtAnchor &&
                Number.isFinite(liveStartedAt) &&
                Math.trunc(liveStartedAt) === Math.trunc(topicStartedAt)
            )
        if (
          !liveTopic ||
          liveTopic.sessionId !== topicSessionId ||
          !liveAnchorMatches ||
          Number(liveTopic.lastActiveAt ?? 0) !== lastActiveAt ||
          liveTopic.pendingConfirmation === true ||
          liveTopic.awaitingUserReply === true
        ) {
          continue
        }
        const liveHumanMs = Math.max(
          Number(liveTopic.lastHumanAt ?? 0),
          this.humanInteractionAtBySession.get(topicSessionId) ?? 0
        )
        if (liveHumanMs > 0 && liveHumanMs >= completedScheduledMs) continue
      } catch {
        // Activity/topic/ticket re-check failed -> conservative preserve!
        continue
      }

      const reason =
        lastPrompt >= effectiveMinPromptTokens
          ? `context_threshold(lastPrompt=${lastPrompt},tasks=${tasks})`
          : `task_threshold(tasks=${tasks},lastPrompt=${lastPrompt})`

      try {
        const rotatedRes = await withScheduleWriter(this.scheduleJsonPath, this.listProcesses, handle, () =>
          this.callBotsApi<{ ok?: boolean; sessionId?: string }>(creds, 'POST', 'topic/new', { id: bot.id })
        )
        if (!rotatedRes.ok) continue
        // Item #558 P1-1: Remember both the rotated-out sessionId and new sessionId so schedules bound to
        // the old sessionId never lose their owning botId/platform/account mapping after topic rotation.
        this.rememberBotSession(bot.id, topicSessionId)
        if (typeof rotatedRes?.sessionId === 'string' && rotatedRes.sessionId.trim()) {
          this.rememberBotSession(bot.id, rotatedRes.sessionId)
        }
        const entry: HygieneAuditEntry = {
          at: new Date(nowMs).toISOString(),
          action: 'topic_rotated',
          targetId: bot.id,
          botHandle: handle,
          platform,
          reason,
          ok: true
        }
        await this.recordAudit(entry)
        actions.push(entry)
      } catch (err) {
        const entry: HygieneAuditEntry = {
          at: new Date(nowMs).toISOString(),
          action: 'topic_rotated',
          targetId: bot.id,
          botHandle: handle,
          platform,
          reason,
          ok: false,
          error: (err as Error)?.message ?? String(err)
        }
        await this.recordAudit(entry)
        actions.push(entry)
      }
    }

    return actions
  }

  /**
   * Sweeps open recruiting tickets and stops zombie `progress`-only nudge loops
   * (fast standby-loop reaper, general progress-loop reaper, and 24h aged-idle reaper)
   * via `POST /__dsh_bots/tickets/:id/stop`, while never stopping platforms with active CLI work.
   */
  async sweepZombieTickets(): Promise<HygieneAuditEntry[]> {
    if (this.disposed) return []
    const [creds, bots, ticketsDoc] = await Promise.all([
      this.readMobileCreds(),
      this.readBots(),
      readJsonSafe<{ tickets?: StoredTicket[] }>(path.join(this.botsCacheDir, 'tickets.json'))
    ])
    if (!creds || !Array.isArray(ticketsDoc?.tickets)) return []

    const botById = new Map<string, StoredBot>(bots.map((b) => [b.id, b]))
    const actions: HygieneAuditEntry[] = []
    const nowMs = this.now()
    const quietThresholdMs = this.zombieQuietHours * 3_600_000
    const standbyQuietThresholdMs = this.zombieStandbyQuietMinutes * 60_000
    const minQuietThresholdMs = Math.min(quietThresholdMs, standbyQuietThresholdMs)
    const maxAgeMs = this.zombieMaxAgeHours * 3_600_000
    const cliIdleMs = this.zombieCliIdleHours * 3_600_000

    // Item #845: Cross-restart orphan ticket reaper.
    // After startup grace (`restartZombieGraceMs`), detect open recruiting tickets whose `startedAt < bootAtMs`
    // and latest event `(lastEventAt ?? updatedAt ?? createdAt) < bootAtMs` with zero live running turns.
    const bootGraceElapsed = nowMs - this.bootAtMs >= this.restartZombieGraceMs
    let cachedActivityChecked = false
    let cachedActivityReachable = false
    let cachedActivityBots: Record<string, { status?: string }> = {}
    let cachedTaskActivity: Record<string, unknown> = {}
    const ensureLiveActivityChecked = async (): Promise<boolean> => {
      if (cachedActivityChecked) return cachedActivityReachable
      cachedActivityChecked = true
      try {
        const act = await this.callBotsApi<{
          bots?: Record<string, { status?: string }>
          taskActivity?: Record<string, unknown>
        }>(creds, 'GET', 'activity')
        cachedActivityBots = act?.bots ?? {}
        cachedTaskActivity =
          act?.taskActivity && typeof act.taskActivity === 'object' ? act.taskActivity : {}
        cachedActivityReachable = true
      } catch {
        cachedActivityReachable = false
      }
      return cachedActivityReachable
    }

    for (const ticket of ticketsDoc.tickets) {
      if (!ticket?.id || !isStoredTicketOpen(ticket)) continue
      const ownerBotId = resolveStoredTicketBotId(ticket)
      const bot = ownerBotId ? botById.get(ownerBotId) : undefined
      const resolved = this.resolveRecruitingBotTarget(bot)
      const handle = resolved.handle ?? ''
      if (!resolved.isTicketBot) continue
      const platform = resolved.platform

      // Active-CLI safety guard: never kill a ticket while its platform is actively executing CLI work
      if (platform && this.getActiveCliCount && this.getActiveCliCount(platform) > 0) continue

      const ticketSessionId =
        typeof ticket.sessionId === 'string' && ticket.sessionId.trim()
          ? ticket.sessionId.trim()
          : `ticket-${ticket.id}`
      const hasMemoryLiveTurn = Boolean(
        this.hasLiveTurnForTicket?.({
          ticketId: ticket.id,
          botId: ownerBotId,
          sessionId: ticketSessionId,
          platform
        })
      )
      if (hasMemoryLiveTurn) continue

      if (bootGraceElapsed) {
        const rawStartedAt =
          typeof ticket.startedAt === 'number' &&
          Number.isFinite(ticket.startedAt) &&
          ticket.startedAt > 0
            ? ticket.startedAt
            : Number(ticket.createdAt ?? 0)
        const primaryLastEvent = Number(
          ticket.lastEventAt ?? ticket.updatedAt ?? ticket.createdAt ?? 0
        )
        const maxObservedActivity = Math.max(
          primaryLastEvent,
          Number(ticket.updatedAt ?? 0),
          Number(ticket.createdAt ?? 0),
          Number(ticket.lastHumanAt ?? 0),
          Number(ticket.lastRequesterAt ?? 0)
        )
        const isPreBootOrphanCandidate =
          Number.isFinite(rawStartedAt) &&
          rawStartedAt > 0 &&
          rawStartedAt < this.bootAtMs &&
          Number.isFinite(primaryLastEvent) &&
          primaryLastEvent > 0 &&
          primaryLastEvent < this.bootAtMs &&
          maxObservedActivity < this.bootAtMs

        if (isPreBootOrphanCandidate) {
          const activityOk = await ensureLiveActivityChecked()
          const isBotActivelyRunning = Boolean(
            ownerBotId && cachedActivityBots[ownerBotId]?.status === 'running'
          )
          const hasLiveTaskEntry = Boolean(
            cachedTaskActivity[ticket.id] || cachedTaskActivity[ticketSessionId]
          )
          if (activityOk && !isBotActivelyRunning && !hasLiveTaskEntry) {
            const settleReason = `${RESTART_ZOMBIE_SETTLE_REASON_ZH} (startedAt=${rawStartedAt},lastEventAt=${primaryLastEvent},bootAt=${this.bootAtMs})`
            try {
              await this.callBotsApi<{ ok?: boolean }>(
                creds,
                'POST',
                `tickets/${encodeURIComponent(ticket.id)}/stop`,
                { reason: RESTART_ZOMBIE_SETTLE_REASON_ZH }
              )
              this.onTicketSettled?.(ticket.id)
              const entry: HygieneAuditEntry = {
                at: new Date(nowMs).toISOString(),
                action: 'restart_zombie_settled',
                targetId: ticket.id,
                botHandle: handle,
                platform,
                reason: settleReason,
                ok: true
              }
              await this.recordAudit(entry)
              actions.push(entry)
            } catch (err) {
              const entry: HygieneAuditEntry = {
                at: new Date(nowMs).toISOString(),
                action: 'restart_zombie_settled',
                targetId: ticket.id,
                botHandle: handle,
                platform,
                reason: settleReason,
                ok: false,
                error: (err as Error)?.message ?? String(err)
              }
              await this.recordAudit(entry)
              actions.push(entry)
            }
            continue
          }
          if (isBotActivelyRunning || hasLiveTaskEntry) {
            continue
          }
        }
      }

      const lastExternalAt = Math.max(
        Number(ticket.lastHumanAt ?? 0),
        Number(ticket.lastRequesterAt ?? 0),
        Number(ticket.createdAt ?? 0)
      )
      const quietMs = nowMs - lastExternalAt
      if (!lastExternalAt || quietMs < minQuietThresholdMs) continue

      // Collect consecutive trailing `progress`-only reports (newest first)
      const reports = Array.isArray(ticket.reports) ? ticket.reports : []
      const trailingProgressReports: StoredTicketReport[] = []
      for (let i = reports.length - 1; i >= 0; i -= 1) {
        const rep = reports[i]
        if (rep?.status === 'progress') {
          trailingProgressReports.push(rep)
        } else {
          break
        }
      }
      const trailingProgressCount = trailingProgressReports.length

      const lastTwoStandby =
        trailingProgressCount >= 2 &&
        isStandbyProgressReportText(extractTicketReportText(trailingProgressReports[0])) &&
        isStandbyProgressReportText(extractTicketReportText(trailingProgressReports[1]))

      const ageMs = nowMs - Number(ticket.createdAt ?? nowMs)
      const lastCliAt = this.getLastCliActivityAt ? this.getLastCliActivityAt(platform) : null
      const cliIdleLongEnough = lastCliAt === null || nowMs - lastCliAt >= cliIdleMs

      const isStandbyLoopZombie =
        quietMs >= standbyQuietThresholdMs &&
        trailingProgressCount >= this.zombieStandbyMinReports &&
        lastTwoStandby
      const isProgressLoopZombie =
        quietMs >= quietThresholdMs &&
        trailingProgressCount >= this.zombieMinProgressReports
      const isAgedIdleZombie =
        quietMs >= quietThresholdMs &&
        ageMs >= maxAgeMs &&
        cliIdleLongEnough

      if (!isStandbyLoopZombie && !isProgressLoopZombie && !isAgedIdleZombie) continue

      const quietMinutes = Math.round(quietMs / 60_000)
      const quietHours = Math.round(quietMs / 3_600_000)
      const reason = isStandbyLoopZombie
        ? `zombie_standby_loop(quietMinutes=${quietMinutes},trailingProgress=${trailingProgressCount})`
        : isProgressLoopZombie
          ? `zombie_progress_loop(quietHours=${quietHours},trailingProgress=${trailingProgressCount})`
          : `zombie_aged_idle(ageHours=${Math.round(ageMs / 3_600_000)},quietHours=${quietHours})`

      try {
        await this.callBotsApi<{ ok?: boolean }>(
          creds,
          'POST',
          `tickets/${encodeURIComponent(ticket.id)}/stop`,
          {}
        )
        const entry: HygieneAuditEntry = {
          at: new Date(nowMs).toISOString(),
          action: 'zombie_ticket_stopped',
          targetId: ticket.id,
          botHandle: handle,
          platform,
          reason,
          ok: true
        }
        await this.recordAudit(entry)
        actions.push(entry)
      } catch (err) {
        const entry: HygieneAuditEntry = {
          at: new Date(nowMs).toISOString(),
          action: 'zombie_ticket_stopped',
          targetId: ticket.id,
          botHandle: handle,
          platform,
          reason,
          ok: false,
          error: (err as Error)?.message ?? String(err)
        }
        await this.recordAudit(entry)
        actions.push(entry)
      }
    }

    return actions
  }

  /**
   * Read-only listing of all recruiting schedules (active & paused), strictly excluding non-recruiting bots (e.g. `@xs`).
   */
  async listRecruitingSchedules(options?: {
    includePaused?: boolean
    platform?: PlatformId | 'beisen'
  }): Promise<ActiveScheduleSummary[]> {
    const includePaused = options?.includePaused !== false
    const [schedDoc, bots, topicsDoc] = await Promise.all([
      readJsonSafe<Record<string, unknown>>(this.scheduleJsonPath),
      this.readBots(),
      readJsonSafe<StoredTopicsDoc>(path.join(this.botsCacheDir, 'topics.json'))
    ])
    const tables = asRecord(schedDoc?.tables)
    const tasks = asRecord(tables?.tasks)
    if (!tasks) return []

    const out: ActiveScheduleSummary[] = []
    for (const [scheduleId, entryRaw] of Object.entries(tasks)) {
      const entry = asRecord(entryRaw)
      if (!entry) continue
      const status = String(entry.status ?? '')
      if (status !== 'active' && !(includePaused && status === 'paused')) continue
      const record = asRecord(entry.record)
      const target = asRecord(entry.target)
      const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : null
      const owner = this.resolveScheduleOwnerBot(entry, record, target, bots, topicsDoc)
      const bot = owner.bot
      const resolved = this.resolveRecruitingBotTarget(bot)
      const handle = resolved.handle
      if (!handle || !resolved.isOpsBot) continue
      const platform = resolved.platform
      if (options?.platform) {
        if (options.platform === 'beisen') {
          if (handle !== 'beisen') continue
        } else if (platform !== options.platform) {
          continue
        }
      }
      const activeBotSessionId = owner.activeBotSessionId
      const sessionDrifted = Boolean(sessionId && activeBotSessionId && sessionId !== activeBotSessionId)
      const scheduleExpression = extractScheduleExpression(record)
      const lastDelivery = asRecord(entry.lastDelivery)
      const rawPrompt = typeof record?.prompt === 'string' ? record.prompt.replace(/\s+/g, ' ').trim() : ''
      out.push({
        scheduleId,
        ...(typeof lastDelivery?.targetSessionId === 'string' ? { lastDeliverySessionId: lastDelivery.targetSessionId } : {}),
        ...(typeof lastDelivery?.messageId === 'string' ? { lastDeliveryMessageId: lastDelivery.messageId } : {}),
        ...(entry.executionActive || record?.executionActive || entry.activeExecution || entry.running ||
          entry.pendingDelivery || /^(?:running|pending|active|queued|started|in_progress)$/i.test(String(lastDelivery?.status))
          ? { executionActive: true } : {}),
        title: typeof record?.title === 'string' ? record.title : scheduleId,
        kind: typeof record?.kind === 'string' ? record.kind : 'unknown',
        status,
        botId: bot?.id ?? null,
        botHandle: handle,
        platform,
        ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
        sessionId,
        ...(activeBotSessionId ? { activeBotSessionId } : {}),
        ...(sessionDrifted ? { sessionDrifted: true } : {}),
        bindingSource: owner.bindingSource,
        ...(scheduleExpression ? { scheduleExpression } : {}),
        nextScheduledAt: typeof record?.scheduledAt === 'string' ? record.scheduledAt : null,
        lastDeliveredAt:
          typeof lastDelivery?.deliveredAt === 'string'
            ? lastDelivery.deliveredAt
            : typeof lastDelivery?.scheduledAt === 'string'
              ? lastDelivery.scheduledAt
              : null,
        promptPreview: rawPrompt ? (rawPrompt.length > 120 ? `${rawPrompt.slice(0, 120)}…` : rawPrompt) : null,
        routingMode: handle === 'zp' ? 'zp_hub' : 'direct_specialist_legacy'
      })
    }
    return out
  }

  /**
   * 1-call zero-network overview of recruiting schedules, open/blocked/stale tickets, and live activity.
   * Strictly blind to `@xs` / Commission Bot.
   */
  async getOpsOverview(options?: {
    platform?: PlatformId | 'beisen'
    minStaleAgeMinutes?: number
  }): Promise<OpsOverviewResult> {
    const minStaleMs = Math.max(1, options?.minStaleAgeMinutes ?? 30) * 60_000
    const [creds, bots, schedules, ticketsDoc] = await Promise.all([
      this.readMobileCreds(),
      this.readBots(),
      this.listRecruitingSchedules({ includePaused: true, platform: options?.platform }),
      readJsonSafe<{ tickets?: StoredTicket[] }>(path.join(this.botsCacheDir, 'tickets.json'))
    ])

    let activityBots: Record<string, { status?: string }> = {}
    let botsApiReachable = false
    if (creds) {
      try {
        const act = await this.callBotsApi<{ bots?: Record<string, { status?: string }> }>(
          creds,
          'GET',
          'activity'
        )
        activityBots = act.bots ?? {}
        botsApiReachable = true
      } catch {
        botsApiReachable = false
      }
    }

    const botById = new Map<string, StoredBot>(bots.map((b) => [b.id, b]))
    const nowMs = this.now()
    const openTickets: OpsOpenTicketSummary[] = []
    for (const ticket of ticketsDoc?.tickets ?? []) {
      if (!ticket?.id || !isStoredTicketOpen(ticket)) continue
      const ownerBotId = resolveStoredTicketBotId(ticket)
      const bot = ownerBotId ? botById.get(ownerBotId) : undefined
      const resolved = this.resolveRecruitingBotTarget(bot)
      const handle = resolved.handle
      if (!handle || !resolved.isTicketBot) continue
      const platform = resolved.platform
      if (options?.platform) {
        if (options.platform === 'beisen') {
          if (handle !== 'beisen') continue
        } else if (platform !== options.platform) {
          continue
        }
      }
      const reports = Array.isArray(ticket.reports) ? ticket.reports : []
      const lastRep = reports.length > 0 ? reports[reports.length - 1] : null
      const lastRepStatus = typeof lastRep?.status === 'string' ? lastRep.status : null
      const lastRepText = extractTicketReportText(lastRep).replace(/\s+/g, ' ').trim()
      const refTime = Number(ticket.updatedAt ?? lastRep?.at ?? ticket.createdAt ?? nowMs)
      const ageMs = Math.max(0, nowMs - refTime)
      const hasActiveCli = Boolean(platform && this.getActiveCliCount && this.getActiveCliCount(platform) > 0)
      const isBotRunning = Boolean(bot?.id && activityBots[bot.id]?.status === 'running')
      const titleRaw = typeof (ticket as unknown as Record<string, unknown>).title === 'string'
        ? String((ticket as unknown as Record<string, unknown>).title).trim()
        : ticket.id

      openTickets.push({
        ticketId: ticket.id,
        botId: bot?.id ?? null,
        botHandle: handle,
        platform,
        ...(resolved.accountId ? { accountId: resolved.accountId } : {}),
        title: titleRaw.length > 100 ? `${titleRaw.slice(0, 100)}…` : titleRaw,
        createdAt: ticket.createdAt ? new Date(ticket.createdAt).toISOString() : null,
        updatedAt: ticket.updatedAt ? new Date(ticket.updatedAt).toISOString() : null,
        ageMinutes: Math.round(ageMs / 60_000),
        lastReportStatus: lastRepStatus,
        lastReportSummary: lastRepText
          ? lastRepText.length > 160
            ? `${lastRepText.slice(0, 160)}…`
            : lastRepText
          : null,
        reportCount: reports.length,
        isStaleBlocked:
          !hasActiveCli &&
          !isBotRunning &&
          (lastRepStatus === 'blocked' || lastRepStatus === 'question') &&
          ageMs >= minStaleMs,
        hasActiveCliProcess: hasActiveCli,
        isBotRunning
      })
    }

    const activePlatforms: readonly PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
    let activeCliProcesses = 0
    for (const plat of activePlatforms) {
      if (this.getActiveCliCount) activeCliProcesses += this.getActiveCliCount(plat)
    }

    const legacyDirectActive = schedules.filter(
      (s) => s.status === 'active' && s.routingMode === 'direct_specialist_legacy'
    )
    const legacyDirectSpecialistNotice =
      legacyDirectActive.length > 0
        ? `提示：当前有 ${legacyDirectActive.length} 条存量招聘定时直连专员（${legacyDirectActive.map((s) => `${s.title}[@${s.botHandle ?? 'specialist'}]`).slice(0, 4).join('、')}），仍会兼容正常运行；建议后续统一收口至 @zp 总控以便失败告警、双路汇总与知遇推送闭环。`
        : null

    return {
      schedules,
      openTickets,
      counts: {
        activeSchedules: schedules.filter((s) => s.status === 'active').length,
        pausedSchedules: schedules.filter((s) => s.status === 'paused').length,
        openTickets: openTickets.length,
        staleBlockedTickets: openTickets.filter((t) => t.isStaleBlocked).length,
        activeCliProcesses,
        legacyDirectSpecialistSchedules: legacyDirectActive.length
      },
      ...(legacyDirectSpecialistNotice ? { legacyDirectSpecialistNotice } : {}),
      botsApiReachable
    }
  }

  /** Read-only helper for `ScheduleRetrySupervisor` to confirm a bot is idle before delayed network retry. */
  async isBotCurrentlyIdle(botId: string): Promise<boolean> {
    const creds = await this.readMobileCreds()
    if (!creds) return false
    try {
      const act = await this.callBotsApi<{ bots?: Record<string, { status?: string }> }>(
        creds,
        'GET',
        'activity'
      )
      const st = act.bots?.[botId]?.status
      return st === 'idle' || st === 'offline'
    } catch {
      return false
    }
  }

  /**
   * Pauses or resumes a recruiting schedule via local `POST /__dsh_bots/schedules/toggle`.
   * Strictly refuses schedules belonging to non-recruiting bots (e.g. `@xs`).
   */
  async toggleRecruitingSchedule(params: {
    scheduleId: string
    active: boolean
    reason?: string
  }): Promise<{ ok: true; schedule: ActiveScheduleSummary } | { ok: false; code: string; message: string }> {
    const scheduleId = params.scheduleId.trim()
    const allRecruiting = await this.listRecruitingSchedules({ includePaused: true })
    const matched = allRecruiting.find((s) => s.scheduleId === scheduleId)
    if (!matched) {
      const schedDoc = await readJsonSafe<Record<string, unknown>>(this.scheduleJsonPath)
      const tasks = asRecord(asRecord(schedDoc?.tables)?.tasks)
      if (tasks && scheduleId in tasks) {
        return {
          ok: false,
          code: 'CROSS_DOMAIN_SCHEDULE_FORBIDDEN',
          message: '安全隔离红线：该定时任务不属于招聘团队（或已归属隔离域），@zp 禁止操作。'
        }
      }
      return {
        ok: false,
        code: 'SCHEDULE_NOT_FOUND',
        message: `未找到编号为「${scheduleId}」的招聘定时任务。`
      }
    }
    const creds = await this.readMobileCreds()
    if (!creds) {
      return {
        ok: false,
        code: 'DSH_BOTS_API_UNAVAILABLE',
        message: '本机 DSH Bots 服务凭据暂不可用，请确认桌面端处于运行状态后重试。'
      }
    }
    try {
      await withScheduleWriter(this.scheduleJsonPath, this.listProcesses, matched.botHandle, async () => {
        if (params.active && matched.sessionDrifted) throw new ScheduleBlocked('SCHEDULE_SESSION_DRIFTED', '请先核对旧话题归属。')
        await this.verifyCurrentSchedule(matched)
        await this.callBotsApi(creds, 'POST', 'schedules/toggle', { id: scheduleId, active: params.active })
      })
      const updated: ActiveScheduleSummary = {
        ...matched,
        status: params.active ? 'active' : 'paused'
      }
      await this.recordAudit({
        at: new Date(this.now()).toISOString(),
        action: params.active ? 'schedule_resumed' : 'schedule_paused',
        targetId: scheduleId,
        botHandle: matched.botHandle,
        platform: matched.platform,
        reason: params.reason?.trim() || (params.active ? 'HR 指令恢复定时任务' : 'HR 指令暂停定时任务'),
        ok: true
      })
      return { ok: true, schedule: updated }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await this.recordAudit({
        at: new Date(this.now()).toISOString(),
        action: params.active ? 'schedule_resumed' : 'schedule_paused',
        targetId: scheduleId,
        botHandle: matched.botHandle,
        platform: matched.platform,
        reason: params.reason?.trim() || 'schedule_toggle',
        ok: false,
        error: msg
      })
      if (err instanceof ScheduleBlocked) return { ok: false, code: err.code, message: err.message }
      return { ok: false, code: 'SCHEDULE_TOGGLE_FAILED', message: `操作定时任务失败：${msg}` }
    }
  }

  // The native ScheduleRuntime uses this waterfall for both timed and manual activation.
  // Never wake an old topic to recover pending work after a relocation.
  async beforeScheduleActivation(sessionId: string): Promise<void> {
    const [bots, topics] = await Promise.all([
      this.readBots(), readJsonSafe<StoredTopicsDoc>(path.join(this.botsCacheDir, 'topics.json'))
    ])
    const owners = bots.filter(bot => collectBotKnownSessionIds(
      bot, topics?.bots?.[bot.id], this.knownHistoricalSessionsByBot.get(bot.id)
    ).has(sessionId))
    if (!owners.some(bot => /^(?:zp|(?:boss|zhilian)(?:-.+)?)$/i.test(bot.handle ?? ''))) return
    const owner = this.resolveScheduleOwnerBot({}, null, { sessionId }, bots, topics)
    if (!owner.bot || owner.activeBotSessionId !== sessionId) {
      throw new ScheduleBlocked('SCHEDULE_BINDING_CHANGED', '定时目标已过期或归属不唯一，未打开会话。')
    }
    try {
      await this.inspectStartupFn({ handle: owner.bot.handle })
    } catch (err) {
      const errObj = err as Error & { code?: unknown; spawnCode?: unknown; probeCwd?: unknown }
      const errorMessage = err instanceof Error ? err.message : String(err)
      const errorCode =
        typeof errObj?.code === 'string' && errObj.code.trim()
          ? errObj.code.trim()
          : 'WORKSPACE_PROBE_FAILED'
      const meta = {
        event: 'schedule_activation_blocked',
        sessionId,
        botId: owner.bot.id,
        botHandle: owner.bot.handle ?? null,
        errorCode,
        spawnCode: typeof errObj?.spawnCode === 'string' ? errObj.spawnCode : null,
        probeCwd: typeof errObj?.probeCwd === 'string' ? errObj.probeCwd : null,
        tmpdir: process.env.TMPDIR ?? null,
        error: errorMessage
      }
      this.logger?.warn?.(
        `[recruiting] schedule activation blocked by startup probe: bot=@${owner.bot.handle ?? 'unknown'} session=${sessionId} code=${errorCode} error=${errorMessage}`,
        meta
      )
      await this.recordAudit({
        at: new Date(this.now()).toISOString(),
        action: 'schedule_activation_blocked',
        targetId: sessionId,
        botHandle: owner.bot.handle ?? null,
        platform: this.resolveRecruitingBotTarget(owner.bot).platform,
        reason: `startup_probe_failed:${errorCode}`,
        ok: false,
        error: errorMessage
      })
      throw err
    }
    await assertSingleWriter(this.listProcesses)
  }

  async runMobileAction(action: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const botId = action === 'send' ? input.to : action === 'topic/new' ? input.id : input.botId
    const reject = { ok: false, reason: '未能核对招聘专员与会话归属，未下发。' }
    if (typeof botId !== 'string' || !botId.trim()) return reject
    const lookup = async () => {
      const bots = await this.readBots()
      const hits = bots.filter(b => b.id === botId)
      const bot = hits[0]
      if (hits.length !== 1 || !bot.handle || !/^(?:zp|(?:boss|zhilian)(?:-.+)?)$/i.test(bot.handle)) return null
      const { platform, accountId, handle, isOpsBot } = this.resolveRecruitingBotTarget(bot)
      if (!handle || !isOpsBot || bots.filter(b => b.handle?.toLowerCase() === handle).length !== 1 ||
          this.validScheduleBinding?.({ id: botId, handle }, platform, accountId) === false) return null
      return { handle, sessionId: bot.sessionId, platform, accountId }
    }
    const bot = await lookup()
    if (!bot) return reject
    if (action === 'schedules/run' && typeof input.id === 'string') {
      const r = await this.runRecruitingScheduleNow({ scheduleId: input.id, expectedBotId: botId })
      return r.ok ? { ok: true } : { ok: false, code: r.code, reason: r.message }
    }
    if (action !== 'topic/new' && action !== 'send') return reject
    const creds = await this.readMobileCreds()
    if (!creds) return reject
    const body = action === 'topic/new' ? { id: botId } : {
      to: botId, text: input.text, replyTo: input.replyTo, images: input.images, files: input.files
    }
    try {
      return await withScheduleWriter(this.scheduleJsonPath, this.listProcesses, bot.handle, async () => {
        if (JSON.stringify(await lookup()) !== JSON.stringify(bot)) return reject
        const reply = await this.callBotsApi<Record<string, unknown>>(creds, 'POST', action, body)
        return reply?.ok === true ? reply : reject
      })
    } catch (err) {
      return err instanceof ScheduleBlocked ? { ok: false, code: err.code, reason: err.message } :
        { ok: false, reason: '未确认任务执行结果，请先查看原会话。' }
    }
  }

  private async verifyCurrentSchedule(matched: ActiveScheduleSummary, after = false): Promise<ActiveScheduleSummary> {
    const live = (await this.listRecruitingSchedules()).find(s => s.scheduleId === matched.scheduleId)
    if (!live || !live.botId || !live.activeBotSessionId ||
        live.botId !== matched.botId || live.activeBotSessionId !== matched.activeBotSessionId ||
        live.sessionId !== matched.sessionId || live.status !== matched.status ||
        live.platform !== matched.platform || live.accountId !== matched.accountId || live.botHandle !== matched.botHandle) {
      throw new ScheduleBlocked('SCHEDULE_BINDING_CHANGED', '任务或会话归属已变更，未下发。')
    }
    if (after) return live
    if (live.executionActive || (live.platform && this.getActiveCliCount?.(live.platform))) {
      throw new ScheduleBlocked('ACTIVE_CLI_PROCESS_RUNNING', '目标平台有活动任务，未下发。')
    }
    return live
  }

  /**
   * Triggers an immediate run of a recruiting schedule after verifying the target bot and platform are idle.
   */
  async runRecruitingScheduleNow(params: {
    expectedBotId?: string
    scheduleId: string
    reason?: string
  }): Promise<{ ok: true; schedule: ActiveScheduleSummary } | { ok: false; code: string; message: string }> {
    const scheduleId = params.scheduleId.trim()
    const allRecruiting = await this.listRecruitingSchedules({ includePaused: true })
    const matched = allRecruiting.find((s) => s.scheduleId === scheduleId)
    if (!matched) {
      const schedDoc = await readJsonSafe<Record<string, unknown>>(this.scheduleJsonPath)
      const tasks = asRecord(asRecord(schedDoc?.tables)?.tasks)
      if (tasks && scheduleId in tasks) {
        return {
          ok: false,
          code: 'CROSS_DOMAIN_SCHEDULE_FORBIDDEN',
          message: '安全隔离红线：该定时任务不属于招聘团队，@zp 禁止触发。'
        }
      }
      return {
        ok: false,
        code: 'SCHEDULE_NOT_FOUND',
        message: `未找到编号为「${scheduleId}」的招聘定时任务。`
      }
    }
    if (params.expectedBotId && matched.botId !== params.expectedBotId) {
      return { ok: false, code: 'SCHEDULE_BINDING_CHANGED', message: '定时任务专员已变更，未下发。' }
    }
    if (matched.platform && this.getActiveCliCount && this.getActiveCliCount(matched.platform) > 0) {
      return {
        ok: false,
        code: 'ACTIVE_CLI_PROCESS_RUNNING',
        message: `该定时任务对应的平台（${matched.platform}）当前有实时任务正在运行，严禁并发触发冲突轮次；请等本轮完成后再试。`
      }
    }
    const creds = await this.readMobileCreds()
    if (!creds) {
      return {
        ok: false,
        code: 'DSH_BOTS_API_UNAVAILABLE',
        message: '本机 DSH Bots 服务凭据暂不可用，请确认桌面端处于运行状态后重试。'
      }
    }
    try {
      await withScheduleWriter(this.scheduleJsonPath, this.listProcesses, matched.botHandle, async () => {
        const act = await this.callBotsApi<{ bots?: Record<string, { status?: string }> }>(creds, 'GET', 'activity')
        const status = matched.botId && act.bots?.[matched.botId]?.status
        if (matched.botId && status === 'offline' && matched.sessionId === matched.activeBotSessionId) {
          // Bots 0.24.2 labels a cold, unattached Agent "offline". Require the actual runtime
          // catalog to confirm that this exact Session is runnable before allowing activation.
          const catalog = await this.callBotsApi<{ items?: Record<string, unknown>[] }>(
            creds, 'GET', `schedules?bot=${encodeURIComponent(matched.botId)}`
          )
          const rows = catalog.items?.filter(row => row.id === scheduleId)
          if (rows?.length !== 1 || rows[0].botId !== matched.botId ||
              rows[0].sessionId !== matched.sessionId || rows[0].executionActive ||
              rows[0].status !== matched.status || asRecord(rows[0].lastDelivery)?.messageId !== matched.lastDeliveryMessageId) {
            throw new ScheduleBlocked('SCHEDULE_BINDING_CHANGED', '冷启动时无法确认实际调度目标，未下发。')
          }
        } else if (status !== 'idle') {
          throw new ScheduleBlocked('BOT_CURRENTLY_RUNNING', '无法确认目标专员空闲，未下发。')
        }
        await assertSingleWriter(this.listProcesses)
        const before = await this.verifyCurrentSchedule(matched)
        if (before.lastDeliveryMessageId !== matched.lastDeliveryMessageId ||
            before.lastDeliveredAt !== matched.lastDeliveredAt) {
          throw new ScheduleBlocked('SCHEDULE_BINDING_CHANGED', '检测到新的投递记录，未重复触发。')
        }
        if (!matched.sessionId || matched.sessionId !== matched.activeBotSessionId) {
          throw new ScheduleBlocked('SCHEDULE_SESSION_DRIFTED', '任务仍指向旧话题。请在空闲时正常退出再启动桌面端，重新核对绑定。未触发任务。')
        }
        // Bots 0.24 accepts an ID only. The pre-backend migration has to be visible in storage first.
        const reply = await this.callBotsApi<Record<string, unknown>>(creds, 'POST', 'schedules/run', { id: scheduleId })
        const live = await this.verifyCurrentSchedule(matched, true)
        const fields = { id: scheduleId, botId: live.botId, sessionId: live.sessionId,
          platform: live.platform, accountId: live.accountId ?? null }
        const conflict = Object.entries(fields).some(([key, value]) => key in reply && reply[key] !== value)
        const exact = reply.botId === live.botId && reply.sessionId === live.sessionId
        // Bots 0.24.2 returns just {ok:true}. Schedule v2 records the actual durable inbox
        // destination under targetSessionId. A timestamp change alone cannot identify this delivery.
        const advanced = live.lastDeliverySessionId === live.sessionId &&
          live.lastDeliveryMessageId && live.lastDeliveryMessageId !== matched.lastDeliveryMessageId &&
          live.lastDeliveredAt && live.lastDeliveredAt !== matched.lastDeliveredAt
        if (reply.ok !== true || conflict || (!exact && !advanced)) {
          throw new ScheduleBlocked('SCHEDULE_DELIVERY_UNVERIFIED', '缺少与当前会话匹配的执行回执，请先核对原任务，勿重复执行。')
        }
      })
      await this.recordAudit({
        at: new Date(this.now()).toISOString(),
        action: 'schedule_run_now',
        targetId: scheduleId,
        botHandle: matched.botHandle,
        platform: matched.platform,
        reason: params.reason?.trim() || 'HR 指令立即执行定时任务',
        ok: true
      })
      return { ok: true, schedule: matched }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof ScheduleBlocked) return { ok: false, code: err.code, message: err.message }
      if (/already owned by an active write handle|active write handle|write handle/i.test(msg)) {
        return {
          ok: false,
          code: 'SESSION_WRITE_HANDLE_LOCKED',
          message: '目标会话有其他写入实例，未确认运行结果，请先核查。'
        }
      }
      if (matched.sessionDrifted && /404|not found|session/i.test(msg)) {
        return {
          ok: false,
          code: 'SCHEDULE_SESSION_DRIFTED',
          message: `该定时任务仍指向轮转前旧会话（当前专员 @${matched.botHandle ?? ''} 已切换至新会话），已保留原任务自定义与时窗配置未自动改写；请确认或使用当前会话触发。`
        }
      }
      return { ok: false, code: 'SCHEDULE_RUN_FAILED', message: '未确认定时任务结果，请核对原任务再决定是否重试。' }
    }
  }

  /**
   * Stops or closes recruiting tickets via `POST /__dsh_bots/tickets/:id/{stop|close}`.
   * Hard-refuses non-recruiting tickets and any ticket whose platform has an active CLI process or running bot.
   */
  async stopOrCloseRecruitingTickets(params: {
    mode: 'stop' | 'close'
    ticketIds?: string[]
    staleBlockedOnly?: boolean
    minAgeMinutes?: number
    confirmedByUser?: boolean
    reason?: string
    onTicketClosed?: (ticketId: string) => void
  }): Promise<{
    ok: boolean
    mode: 'preview' | 'executed'
    code?: string
    message: string
    targets: OpsOpenTicketSummary[]
    processed: Array<{ ticketId: string; botHandle: string | null; ok: boolean; error?: string }>
    refusedActive: Array<{ ticketId: string; botHandle: string | null; code: string; reason: string }>
  }> {
    const overview = await this.getOpsOverview({ minStaleAgeMinutes: params.minAgeMinutes ?? 30 })
    const openById = new Map(overview.openTickets.map((t) => [t.ticketId, t]))

    let selected: OpsOpenTicketSummary[] = []
    if (params.ticketIds && params.ticketIds.length > 0) {
      const ticketsDoc = await readJsonSafe<{ tickets?: StoredTicket[] }>(
        path.join(this.botsCacheDir, 'tickets.json')
      )
      const bots = await this.readBots()
      const botById = new Map(bots.map((b) => [b.id, b]))
      const rawById = new Map((ticketsDoc?.tickets ?? []).map((t) => [t.id, t]))
      for (const rawId of [...new Set(params.ticketIds.map((x) => x.trim()).filter(Boolean))]) {
        const hit = openById.get(rawId)
        if (hit) {
          selected.push(hit)
          continue
        }
        const raw = rawById.get(rawId)
        if (raw) {
          const targetBot = raw.botId ? botById.get(raw.botId) : undefined
          if (!this.resolveRecruitingBotTarget(targetBot).isTicketBot) {
            return {
              ok: false,
              mode: 'preview',
              code: 'CROSS_DOMAIN_TICKET_FORBIDDEN',
              message: `安全隔离红线：工单「${rawId}」不属于招聘团队，@zp 严禁关闭。`,
              targets: [],
              processed: [],
              refusedActive: []
            }
          }
        }
      }
    } else if (params.staleBlockedOnly) {
      selected = overview.openTickets.filter((t) => t.isStaleBlocked)
    }

    if (selected.length === 0) {
      return {
        ok: true,
        mode: 'executed',
        message: '当前没有符合条件的未结招聘工单需要清理。',
        targets: [],
        processed: [],
        refusedActive: []
      }
    }

    const refusedActive: Array<{ ticketId: string; botHandle: string | null; code: string; reason: string }> = []
    const actionable: OpsOpenTicketSummary[] = []
    for (const t of selected) {
      if (t.hasActiveCliProcess) {
        refusedActive.push({
          ticketId: t.ticketId,
          botHandle: t.botHandle,
          code: 'ACTIVE_CLI_PROCESS_RUNNING',
          reason: `平台 ${t.platform ?? ''} 当前有活跃 CLI 进程正在运行，严禁中途强杀工单。`
        })
      } else if (t.isBotRunning) {
        refusedActive.push({
          ticketId: t.ticketId,
          botHandle: t.botHandle,
          code: 'BOT_CURRENTLY_RUNNING',
          reason: `专员 @${t.botHandle ?? ''} 当前正在运行本工单，严禁中途强杀。`
        })
      } else {
        actionable.push(t)
      }
    }

    // Batch preview guard: require explicit confirmation when stopping >1 ticket or using staleBlockedOnly selector
    const requiresConfirm = Boolean(params.staleBlockedOnly || selected.length > 1)
    if (requiresConfirm && params.confirmedByUser !== true) {
      return {
        ok: true,
        mode: 'preview',
        code: 'CONFIRMATION_REQUIRED',
        message: `共找到 ${actionable.length} 条可安全清理的未结工单${refusedActive.length > 0 ? `（另有 ${refusedActive.length} 条因正在运行已自动保护跳过）` : ''}；请向 HR 列出确认后再传 confirmedByUser: true 执行。`,
        targets: actionable,
        processed: [],
        refusedActive
      }
    }

    if (actionable.length === 0) {
      return {
        ok: false,
        mode: 'executed',
        code: refusedActive[0]?.code ?? 'ACTIVE_CLI_PROCESS_RUNNING',
        message: refusedActive[0]?.reason ?? '目标工单均处于运行保护中，未执行关闭。',
        targets: [],
        processed: [],
        refusedActive
      }
    }

    const creds = await this.readMobileCreds()
    if (!creds) {
      return {
        ok: false,
        mode: 'executed',
        code: 'DSH_BOTS_API_UNAVAILABLE',
        message: '本机 DSH Bots 服务凭据暂不可用，无法清理工单。',
        targets: actionable,
        processed: [],
        refusedActive
      }
    }

    const endpointSuffix = params.mode === 'close' ? 'close' : 'stop'
    const auditAction = params.mode === 'close' ? 'ticket_closed_by_hr' : 'ticket_stopped_by_hr'
    const processed: Array<{ ticketId: string; botHandle: string | null; ok: boolean; error?: string }> = []

    for (const t of actionable) {
      try {
        await this.callBotsApi(creds, 'POST', `tickets/${encodeURIComponent(t.ticketId)}/${endpointSuffix}`, {})
        params.onTicketClosed?.(t.ticketId)
        await this.recordAudit({
          at: new Date(this.now()).toISOString(),
          action: auditAction,
          targetId: t.ticketId,
          botHandle: t.botHandle,
          platform: t.platform,
          reason: params.reason?.trim() || `HR 指令清理工单 (${params.mode})`,
          ok: true
        })
        processed.push({ ticketId: t.ticketId, botHandle: t.botHandle, ok: true })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        await this.recordAudit({
          at: new Date(this.now()).toISOString(),
          action: auditAction,
          targetId: t.ticketId,
          botHandle: t.botHandle,
          platform: t.platform,
          reason: params.reason?.trim() || `HR 指令清理工单 (${params.mode})`,
          ok: false,
          error: msg
        })
        processed.push({ ticketId: t.ticketId, botHandle: t.botHandle, ok: false, error: msg })
      }
    }

    const okCount = processed.filter((p) => p.ok).length
    return {
      ok: okCount > 0 && okCount === processed.length,
      mode: 'executed',
      message: `已安全清理 ${okCount}/${processed.length} 条滞留工单${refusedActive.length > 0 ? `，另有 ${refusedActive.length} 条因运行中已保护跳过` : ''}。`,
      targets: actionable,
      processed,
      refusedActive
    }
  }
}

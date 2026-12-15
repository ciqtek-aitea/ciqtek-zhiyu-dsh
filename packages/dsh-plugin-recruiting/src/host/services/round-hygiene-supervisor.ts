import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'

export const DEFAULT_ROTATION_SWEEP_MS = 60_000
export const DEFAULT_ZOMBIE_SWEEP_MS = 5 * 60_000
export const DEFAULT_ROTATE_MIN_TASKS = 2
export const DEFAULT_ROTATE_MIN_PROMPT_TOKENS = 80_000
export const DEFAULT_ROTATE_SETTLE_GRACE_MS = 60_000
export const DEFAULT_ZOMBIE_QUIET_HOURS = 2
export const DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS = 4
export const DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES = 60
export const DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS = 3
export const DEFAULT_ZOMBIE_MAX_AGE_HOURS = 24
export const DEFAULT_ZOMBIE_CLI_IDLE_HOURS = 2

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

export interface ActiveScheduleSummary {
  scheduleId: string
  title: string
  kind: string
  status: string
  botId: string | null
  botHandle: string | null
  platform: PlatformId | null
  sessionId: string | null
  lastDeliveredAt: string | null
}

export interface HygieneAuditEntry {
  at: string
  action: 'topic_rotated' | 'zombie_ticket_stopped'
  targetId: string
  botHandle: string | null
  platform: PlatformId | null
  reason: string
  ok: boolean
  error?: string
}

export interface RoundHygieneSupervisorOptions {
  coordinator?: ChannelSessionCoordinator
  botsCacheDir?: string
  scheduleJsonPath?: string
  workbenchDir?: string
  fetchImpl?: typeof globalThis.fetch
  now?: () => number
  rotationSweepMs?: number
  zombieSweepMs?: number
  rotateMinTasks?: number
  rotateMinPromptTokens?: number
  rotateSettleGraceMs?: number
  zombieQuietHours?: number
  zombieMinProgressReports?: number
  zombieStandbyQuietMinutes?: number
  zombieStandbyMinReports?: number
  zombieMaxAgeHours?: number
  zombieCliIdleHours?: number
  /** Optional callback returning last CLI execution epoch ms for a platform (for 24h idle check). */
  getLastCliActivityAt?: (platform: PlatformId | null) => number | null
  /** Optional callback returning active CLI execution count for a platform. */
  getActiveCliCount?: (platform: PlatformId) => number
}

interface StoredBot {
  id: string
  handle?: string
  sessionId?: string | null
}

interface StoredTopicCurrent {
  sessionId?: string
  startedAt?: number
  lastActiveAt?: number
  lastPrompt?: number
  tasks?: number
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

interface StoredTicket {
  id: string
  botId?: string
  createdAt?: number
  updatedAt?: number
  startedAt?: number
  lastHumanAt?: number
  lastRequesterAt?: number
  ended?: { at?: number; by?: string; outcome?: string }
  archivedAt?: number
  reports?: StoredTicketReport[]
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
  private readonly botsCacheDir: string
  private readonly scheduleJsonPath: string
  private readonly workbenchDir?: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly rotationSweepMs: number
  private readonly zombieSweepMs: number
  private readonly rotateMinTasks: number
  private readonly rotateMinPromptTokens: number
  private readonly rotateSettleGraceMs: number
  private readonly zombieQuietHours: number
  private readonly zombieMinProgressReports: number
  private readonly zombieStandbyQuietMinutes: number
  private readonly zombieStandbyMinReports: number
  private readonly zombieMaxAgeHours: number
  private readonly zombieCliIdleHours: number
  private readonly getLastCliActivityAt?: (platform: PlatformId | null) => number | null
  private readonly getActiveCliCount?: (platform: PlatformId) => number

  private rotationTimer: ReturnType<typeof setInterval> | null = null
  private zombieTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false
  private readonly auditLog: HygieneAuditEntry[] = []

  constructor(options: RoundHygieneSupervisorOptions = {}) {
    const dshHome = path.join(os.homedir(), '.dsh')
    this.coordinator = options.coordinator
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
    this.getLastCliActivityAt = options.getLastCliActivityAt
    this.getActiveCliCount = options.getActiveCliCount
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
  }

  getRecentAuditEntries(limit = 50): HygieneAuditEntry[] {
    return this.auditLog.slice(-Math.max(1, limit))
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
      method,
      headers: {
        Authorization: `Bearer ${creds.token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    })
    if (!resp.ok) {
      throw new Error(`DSH Bots API ${method} /${relPath} returned HTTP ${resp.status}`)
    }
    return (await resp.json()) as T
  }

  /**
   * Read-only lookup of active recurring recruiting schedules from `schedule.json` + `bots.json`.
   * Used by `recruit_channel_accounts` so `@zp` can avoid spawning conflicting ad-hoc tickets.
   */
  async listActiveRecruitingSchedules(): Promise<ActiveScheduleSummary[]> {
    const [schedDoc, bots] = await Promise.all([
      readJsonSafe<Record<string, unknown>>(this.scheduleJsonPath),
      this.readBots()
    ])
    const tables = asRecord(schedDoc?.tables)
    const tasks = asRecord(tables?.tasks)
    if (!tasks) return []

    const botBySession = new Map<string, StoredBot>()
    for (const bot of bots) {
      if (bot.sessionId) botBySession.set(bot.sessionId, bot)
    }

    const out: ActiveScheduleSummary[] = []
    for (const [scheduleId, entryRaw] of Object.entries(tasks)) {
      const entry = asRecord(entryRaw)
      if (!entry || entry.status !== 'active') continue
      const record = asRecord(entry.record)
      const target = asRecord(entry.target)
      const sessionId = typeof target?.sessionId === 'string' ? target.sessionId : null
      const bot = sessionId ? botBySession.get(sessionId) ?? null : null
      const handle = bot?.handle?.toLowerCase() ?? null
      const platform = handle ? SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM[handle] ?? null : null
      const lastDelivery = asRecord(entry.lastDelivery)
      out.push({
        scheduleId,
        title: typeof record?.title === 'string' ? record.title : scheduleId,
        kind: typeof record?.kind === 'string' ? record.kind : 'unknown',
        status: String(entry.status),
        botId: bot?.id ?? null,
        botHandle: handle,
        platform,
        sessionId,
        lastDeliveredAt:
          typeof lastDelivery?.deliveredAt === 'string'
            ? lastDelivery.deliveredAt
            : typeof lastDelivery?.scheduledAt === 'string'
              ? lastDelivery.scheduledAt
              : null
      })
    }
    return out
  }

  /**
   * Sweeps scheduled recruiting specialist bots and rotates idle topics once they exceed
   * `tasks >= 2` or `lastPrompt >= 80K` (with 60s post-round settle grace and 0 active CLI checks).
   */
  async sweepTopicRotations(): Promise<HygieneAuditEntry[]> {
    if (this.disposed) return []
    const [creds, bots, activeSchedules, topicsDoc] = await Promise.all([
      this.readMobileCreds(),
      this.readBots(),
      this.listActiveRecruitingSchedules(),
      readJsonSafe<{ bots?: Record<string, { current?: StoredTopicCurrent }> }>(
        path.join(this.botsCacheDir, 'topics.json')
      )
    ])
    if (!creds || !topicsDoc?.bots) return []

    const scheduledBotIds = new Set(
      activeSchedules
        .filter((s) => s.status === 'active' && s.kind !== 'at' && s.botId && s.platform)
        .map((s) => s.botId!)
    )
    if (scheduledBotIds.size === 0) return []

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
      if (!scheduledBotIds.has(bot.id)) continue
      const handle = bot.handle?.toLowerCase() ?? ''
      const platform = SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM[handle]
      if (!platform) continue

      // Precondition 1: bot must be idle (not running)
      if (activityBots[bot.id]?.status === 'running') continue

      // Precondition 2: platform must not be locked in ai_running or running any CLI process
      if (this.coordinator) {
        const status = this.coordinator.getStatus(platform)
        if (
          status.state === 'ai_running' ||
          status.state === 'syncing_to_ai' ||
          this.coordinator.isSlotActivelyLockedOrExecuting(platform)
        ) {
          continue
        }
      }
      if (this.getActiveCliCount && this.getActiveCliCount(platform) > 0) continue

      // Precondition 3: topic exceeds tasks or prompt threshold AND settle grace elapsed
      const currentTopic = topicsDoc.bots[bot.id]?.current
      if (!currentTopic) continue
      const tasks = Number(currentTopic.tasks ?? 0)
      const lastPrompt = Number(currentTopic.lastPrompt ?? 0)
      const lastActiveAt = Number(currentTopic.lastActiveAt ?? 0)
      if (tasks < this.rotateMinTasks && lastPrompt < this.rotateMinPromptTokens) continue
      if (lastActiveAt > 0 && nowMs - lastActiveAt < this.rotateSettleGraceMs) continue

      const reason =
        lastPrompt >= this.rotateMinPromptTokens
          ? `context_threshold(lastPrompt=${lastPrompt},tasks=${tasks})`
          : `task_threshold(tasks=${tasks},lastPrompt=${lastPrompt})`

      try {
        await this.callBotsApi<{ ok?: boolean; sessionId?: string }>(creds, 'POST', 'topic/new', {
          id: bot.id
        })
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

    for (const ticket of ticketsDoc.tickets) {
      if (!ticket?.id || ticket.ended || ticket.archivedAt) continue
      const bot = ticket.botId ? botById.get(ticket.botId) : undefined
      const handle = bot?.handle?.toLowerCase() ?? ''
      if (!RECRUITING_TICKET_HANDLES.has(handle)) continue
      const platform = SCHEDULED_SPECIALIST_HANDLE_TO_PLATFORM[handle] ?? null

      // Active-CLI safety guard: never kill a ticket while its platform is actively executing CLI work
      if (platform && this.getActiveCliCount && this.getActiveCliCount(platform) > 0) continue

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
}

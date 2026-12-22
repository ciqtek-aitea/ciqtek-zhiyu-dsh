import { TurnIsolation } from './turn-isolation.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const MACOS_DOCUMENTS_TCC_BLOCKED_CODE = 'MACOS_DOCUMENTS_TCC_BLOCKED'
export const COLD_START_TURN_INIT_TIMEOUT_CODE = 'COLD_START_TURN_INIT_TIMEOUT'
export const RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE = 'RETRY_DUPLICATE_OUTBOUND_BLOCKED'

export const DEFAULT_PRE_STEP_TIMEOUT_MS = 45_000
export const DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS = 1_500
export const DEFAULT_RETRY_OUTBOUND_TTL_MS = 30 * 60_000
export const DEFAULT_MAX_RECENT_INCIDENTS = 20

const MACOS_TCC_PROTECTED_SUBDIRS = ['Documents', 'Desktop', 'Downloads'] as const

export interface WorkspaceAccessibilityProbeResult {
  readonly ok: boolean
  readonly status: 'accessible' | 'tcc_blocked' | 'missing' | 'timeout' | 'error'
  readonly code: string | null
  readonly isTccProtectedPath: boolean
  readonly durationMs: number
  readonly message: string
  readonly remediation?: string
}

export interface WorkspaceAccessibilityProbeOptions {
  readonly timeoutMs?: number
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  /** Optional injectable async probe for deterministic unit tests (defaults to isolated child probe on macOS). */
  readonly probeFn?: (dir: string) => Promise<void>
  readonly nodeBinaryPath?: string
  readonly now?: () => number
}

export interface ColdStartTurnIncident {
  readonly at: string
  readonly code: string
  readonly sessionHash: string
  readonly botHandle: string | null
  readonly isInitialEmptySession: boolean
  readonly elapsedMs: number
  readonly probeStatus: WorkspaceAccessibilityProbeResult['status'] | 'skipped'
  readonly reason: string
  readonly remediation?: string
}

export interface ColdStartTurnWatchdogOptions {
  readonly preStepTimeoutMs?: number
  readonly probeTimeoutMs?: number
  readonly retryOutboundTtlMs?: number
  readonly maxRecentIncidents?: number
  readonly now?: () => number
  readonly probeWorkspace?: (
    workspaceDir: string,
    options?: WorkspaceAccessibilityProbeOptions
  ) => Promise<WorkspaceAccessibilityProbeResult>
  readonly onTimeout?: (incident: ColdStartTurnIncident, meta: { sessionKey: string; turnId: string }) => void | Promise<void>
}

export interface BeginColdStartTurnParams {
  readonly sessionId?: string | null
  readonly turnId?: string | null
  readonly botId?: string | null
  readonly botHandle?: string | null
  readonly workspaceDir?: string | null
  readonly isInitialEmptySession?: boolean
  readonly retryKey?: string | null
  readonly onDeadline?: (sessionKey: string, turnId: string) => void
  readonly onTimeout?: (incident: ColdStartTurnIncident) => void | Promise<void>
}

export interface TrackedPreStepTurnView {
  readonly sessionKey: string
  readonly turnId: string
  readonly startedAtMs: number
  readonly isInitialEmptySession: boolean
  readonly status: 'waiting_step' | 'step_started' | 'settled' | 'timed_out'
}

export interface ColdStartTurnDiagnosticsSummary {
  readonly activePreStepTurns: number
  readonly pendingTerminationCount: number
  readonly timedOutCount: number
  readonly tccBlockedCount: number
  readonly concurrentInitDeduplicatedCount: number
  readonly suppressedDuplicateRetries: number
  readonly recentIncidents: readonly ColdStartTurnIncident[]
}

export function hashRedactedSessionId(sessionId?: string | null): string {
  const clean = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!clean) return 'sess_empty'
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 8)
  return `sess_${digest}`
}

/**
 * Detects whether `targetPath` resides inside a macOS TCC user-consent-protected folder
 * (`~/Documents`, `~/Desktop`, `~/Downloads`) where an unattended background process
 * calling `open()` / `readdir()` can hang indefinitely on `AUTHREQ_PROMPTING`.
 */
export function isMacOsTccProtectedPath(
  targetPath: string,
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'darwin') return false
  const cleanTarget = targetPath.trim()
  if (!cleanTarget) return false
  const resolvedHome = path.resolve(homeDir)
  const resolvedTarget = path.resolve(cleanTarget)
  for (const sub of MACOS_TCC_PROTECTED_SUBDIRS) {
    const protectedRoot = path.join(resolvedHome, sub)
    if (
      resolvedTarget === protectedRoot ||
      resolvedTarget.startsWith(`${protectedRoot}${path.sep}`)
    ) {
      return true
    }
  }
  return false
}

function runIsolatedChildDirProbe(
  dir: string,
  timeoutMs: number,
  nodeBin: string
): Promise<{ status: 'ok' | 'enoent' | 'eperm' | 'timeout' | 'error'; detail?: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (res: { status: 'ok' | 'enoent' | 'eperm' | 'timeout' | 'error'; detail?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }

    const child = spawn(
      nodeBin,
      [
        '-e',
        'const fs=require("node:fs");try{fs.readdirSync(process.argv[1]);process.exit(0)}catch(e){process.exit(e&&e.code==="ENOENT"?2:(e&&(e.code==="EPERM"||e.code==="EACCES")?3:4))}',
        dir
      ],
      {
        stdio: 'ignore',
        env: { PATH: process.env.PATH ?? '' }
      }
    )

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, 250)
      killTimer.unref?.()
      finish({ status: 'timeout', detail: `probe exceeded ${timeoutMs}ms` })
    }, timeoutMs)
    timer.unref?.()

    child.once('error', (err) => {
      finish({ status: 'error', detail: err.message })
    })
    child.once('close', (code) => {
      if (code === 0) finish({ status: 'ok' })
      else if (code === 2) finish({ status: 'enoent' })
      else if (code === 3) finish({ status: 'eperm' })
      else finish({ status: 'error', detail: `exit=${String(code)}` })
    })
  })
}

/**
 * Bounded non-blocking accessibility probe for an agent workspace directory.
 * On macOS without an injected `probeFn`, runs in an isolated child process so a kernel
 * `tccd` `AUTHREQ_PROMPTING` hang NEVER blocks `dsh-desktop-host`'s own libuv thread pool.
 */
export async function probeWorkspaceAccessibilityBounded(
  workspaceDir: string,
  options: WorkspaceAccessibilityProbeOptions = {}
): Promise<WorkspaceAccessibilityProbeResult> {
  const now = options.now ?? Date.now
  const startedAt = now()
  const timeoutMs = Math.max(50, Math.trunc(options.timeoutMs ?? DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS))
  const platform = options.platform ?? process.platform
  const homeDir = options.homeDir ?? os.homedir()
  const cleanDir = workspaceDir.trim()
  const isTccPath = isMacOsTccProtectedPath(cleanDir, homeDir, platform)

  if (!cleanDir) {
    return {
      ok: false,
      status: 'missing',
      code: 'WORKSPACE_PATH_EMPTY',
      isTccProtectedPath: false,
      durationMs: Math.max(0, now() - startedAt),
      message: '工作目录路径为空。'
    }
  }

  if (options.probeFn) {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        options.probeFn(cleanDir),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`WORKSPACE_PROBE_TIMEOUT:${timeoutMs}ms`) as Error & { code?: string }
            err.code = 'ETIMEDOUT'
            reject(err)
          }, timeoutMs)
          timer.unref?.()
        })
      ])
      if (timer) clearTimeout(timer)
      return {
        ok: true,
        status: 'accessible',
        code: null,
        isTccProtectedPath: isTccPath,
        durationMs: Math.max(0, now() - startedAt),
        message: '工作目录可读。'
      }
    } catch (err) {
      if (timer) clearTimeout(timer)
      const durationMs = Math.max(0, now() - startedAt)
      const errCode = String((err as NodeJS.ErrnoException)?.code ?? '').toUpperCase()
      if (errCode === 'ENOENT') {
        return {
          ok: false,
          status: 'missing',
          code: 'WORKSPACE_MISSING',
          isTccProtectedPath: isTccPath,
          durationMs,
          message: '工作目录不存在。'
        }
      }
      if (errCode === 'ETIMEDOUT') {
        if (isTccPath) {
          return {
            ok: false,
            status: 'tcc_blocked',
            code: MACOS_DOCUMENTS_TCC_BLOCKED_CODE,
            isTccProtectedPath: true,
            durationMs,
            message:
              '检测到 macOS 受控目录（Documents/Desktop/Downloads）访问在限定时间内阻塞，疑似无人值守场景下等待 TCC 权限弹窗授权。',
            remediation:
              '请在本机「系统设置 -> 隐私与安全性 -> 文件与文件夹」为 DeepSeek Harness 授予文稿访问权限，或在新装无人值守设备启用 --workdir-mode tcc-safe。'
          }
        }
        return {
          ok: false,
          status: 'timeout',
          code: 'WORKSPACE_ACCESS_TIMEOUT',
          isTccProtectedPath: false,
          durationMs,
          message: `工作目录可达性探测超时（>${timeoutMs}ms）。`
        }
      }
      if (errCode === 'EPERM' || errCode === 'EACCES') {
        return {
          ok: false,
          status: isTccPath ? 'tcc_blocked' : 'error',
          code: isTccPath ? MACOS_DOCUMENTS_TCC_BLOCKED_CODE : 'WORKSPACE_ACCESS_DENIED',
          isTccProtectedPath: isTccPath,
          durationMs,
          message: isTccPath
            ? 'macOS TCC 拒绝了受控目录访问权限（EPERM/EACCES）。'
            : '工作目录访问权限不足（EPERM/EACCES）。',
          remediation: isTccPath
            ? '请在「系统设置 -> 隐私与安全性 -> 文件与文件夹」授予 DeepSeek Harness 文稿访问权限。'
            : undefined
        }
      }
      return {
        ok: false,
        status: 'error',
        code: 'WORKSPACE_PROBE_ERROR',
        isTccProtectedPath: isTccPath,
        durationMs,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

  // Real runtime probe: use isolated child process on macOS so kernel TCC hang never wedges host libuv pool
  if (platform === 'darwin') {
    const childRes = await runIsolatedChildDirProbe(
      cleanDir,
      timeoutMs,
      options.nodeBinaryPath || process.execPath
    )
    const durationMs = Math.max(0, now() - startedAt)
    if (childRes.status === 'ok') {
      return {
        ok: true,
        status: 'accessible',
        code: null,
        isTccProtectedPath: isTccPath,
        durationMs,
        message: '工作目录可读。'
      }
    }
    if (childRes.status === 'enoent') {
      return {
        ok: false,
        status: 'missing',
        code: 'WORKSPACE_MISSING',
        isTccProtectedPath: isTccPath,
        durationMs,
        message: '工作目录不存在。'
      }
    }
    if (childRes.status === 'timeout' || childRes.status === 'eperm') {
      return {
        ok: false,
        status: isTccPath ? 'tcc_blocked' : childRes.status === 'timeout' ? 'timeout' : 'error',
        code: isTccPath
          ? MACOS_DOCUMENTS_TCC_BLOCKED_CODE
          : childRes.status === 'timeout'
            ? 'WORKSPACE_ACCESS_TIMEOUT'
            : 'WORKSPACE_ACCESS_DENIED',
        isTccProtectedPath: isTccPath,
        durationMs,
        message: isTccPath
          ? '检测到 macOS TCC 阻断受控目录访问（疑似无人值守弹窗阻塞或未授权）。'
          : `工作目录访问异常（${childRes.status}）。`,
        remediation: isTccPath
          ? '请在「系统设置 -> 隐私与安全性 -> 文件与文件夹」授予 DeepSeek Harness 访问权限，或在新装机采用 tcc-safe 目录。'
          : undefined
      }
    }
    return {
      ok: false,
      status: 'error',
      code: 'WORKSPACE_PROBE_ERROR',
      isTccProtectedPath: isTccPath,
      durationMs,
      message: childRes.detail || '工作目录探测失败。'
    }
  }

  try {
    await fs.readdir(cleanDir)
    return {
      ok: true,
      status: 'accessible',
      code: null,
      isTccProtectedPath: false,
      durationMs: Math.max(0, now() - startedAt),
      message: '工作目录可读。'
    }
  } catch (err) {
    const errCode = String((err as NodeJS.ErrnoException)?.code ?? '').toUpperCase()
    return {
      ok: false,
      status: errCode === 'ENOENT' ? 'missing' : 'error',
      code: errCode === 'ENOENT' ? 'WORKSPACE_MISSING' : 'WORKSPACE_PROBE_ERROR',
      isTccProtectedPath: false,
      durationMs: Math.max(0, now() - startedAt),
      message: err instanceof Error ? err.message : String(err)
    }
  }
}

interface InternalTrackedTurn {
  sessionKey: string
  turnId: string
  botId: string | null
  botHandle: string | null
  workspaceDir: string | null
  isInitialEmptySession: boolean
  retryKey: string | null
  startedAtMs: number
  status: 'waiting_step' | 'step_started' | 'settled' | 'timed_out'
  timer: ReturnType<typeof setTimeout> | null
  onDeadline?: (sessionKey: string, turnId: string) => void
  onTimeout?: (incident: ColdStartTurnIncident) => void | Promise<void>
}

interface OutboundWriteReceipt {
  readonly scopeKey: string
  readonly intentFingerprint: string
  readonly recordedAtMs: number
  readonly turnId: string | null
}

/**
 * Bounded cold-start pre-step watchdog & retry outbound-deduplication guard (Item #558 P0-1).
 *
 * Guarantees:
 * - Covers initial empty `sessionId` (`null` / `""`), dual simultaneous bots, concurrent initialization,
 *   and cancellation/failure clean exit with ZERO leaked timers.
 * - Detects turns stalled after `turn/start` without reaching `step/start` within a bounded window,
 *   classifying macOS Documents TCC deadlocks (`MACOS_DOCUMENTS_TCC_BLOCKED`) vs generic init timeouts.
 * - Prevents duplicate outbound writes if a retried turn targets the same `(scopeKey, intentFingerprint)`
 *   that already transmitted an outbound write before timeout/abort.
 */
export class ColdStartTurnWatchdog {
  readonly isolation = new TurnIsolation()
  private readonly preStepTimeoutMs: number
  private readonly probeTimeoutMs: number
  private readonly retryOutboundTtlMs: number
  private readonly maxRecentIncidents: number
  private readonly now: () => number
  private readonly probeWorkspace: (
    workspaceDir: string,
    options?: WorkspaceAccessibilityProbeOptions
  ) => Promise<WorkspaceAccessibilityProbeResult>
  private readonly globalOnTimeout?: (
    incident: ColdStartTurnIncident,
    meta: { sessionKey: string; turnId: string }
  ) => void | Promise<void>

  private readonly activeTurns = new Map<string, InternalTrackedTurn>()
  private readonly recentIncidents: ColdStartTurnIncident[] = []
  private readonly outboundWriteLedger = new Map<string, OutboundWriteReceipt>()

  private timedOutCount = 0
  private tccBlockedCount = 0
  private concurrentInitDeduplicatedCount = 0
  private suppressedDuplicateRetries = 0
  private pendingSeq = 0
  private disposed = false

  constructor(options: ColdStartTurnWatchdogOptions = {}) {
    this.preStepTimeoutMs = Math.max(50, Math.trunc(options.preStepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS))
    this.probeTimeoutMs = Math.max(50, Math.trunc(options.probeTimeoutMs ?? DEFAULT_WORKSPACE_PROBE_TIMEOUT_MS))
    this.retryOutboundTtlMs = Math.max(
      1_000,
      Math.trunc(options.retryOutboundTtlMs ?? DEFAULT_RETRY_OUTBOUND_TTL_MS)
    )
    this.maxRecentIncidents = Math.max(
      1,
      Math.trunc(options.maxRecentIncidents ?? DEFAULT_MAX_RECENT_INCIDENTS)
    )
    this.now = options.now ?? Date.now
    this.probeWorkspace = options.probeWorkspace ?? probeWorkspaceAccessibilityBounded
    this.globalOnTimeout = options.onTimeout
  }

  private normalizeSessionKey(sessionId?: string | null, botId?: string | null, turnId?: string | null): {
    key: string
    isEmptySession: boolean
  } {
    const cleanSession = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (cleanSession) {
      return { key: cleanSession, isEmptySession: false }
    }
    const cleanBot = typeof botId === 'string' ? botId.trim() : ''
    if (cleanBot) {
      return { key: `cold-empty::bot:${cleanBot}`, isEmptySession: true }
    }
    const cleanTurn = typeof turnId === 'string' ? turnId.trim() : ''
    if (cleanTurn) {
      return { key: `cold-empty::turn:${cleanTurn}`, isEmptySession: true }
    }
    this.pendingSeq += 1
    return { key: `cold-empty::seq:${this.pendingSeq}`, isEmptySession: true }
  }

  beginTurn(params: BeginColdStartTurnParams): TrackedPreStepTurnView {
    if (this.disposed) {
      const { key, isEmptySession } = this.normalizeSessionKey(
        params.sessionId,
        params.botId,
        params.turnId
      )
      return {
        sessionKey: key,
        turnId: params.turnId?.trim() || 'disposed',
        startedAtMs: this.now(),
        isInitialEmptySession: Boolean(params.isInitialEmptySession ?? isEmptySession),
        status: 'settled'
      }
    }

    const { key, isEmptySession } = this.normalizeSessionKey(
      params.sessionId,
      params.botId,
      params.turnId
    )
    const effectiveTurnId = params.turnId?.trim() || `turn-${++this.pendingSeq}`
    const existing = this.activeTurns.get(key)
    if (existing) {
      if (existing.turnId === effectiveTurnId && existing.status === 'waiting_step') {
        // Exact duplicate concurrent init for the same turn -> idempotent dedup!
        this.concurrentInitDeduplicatedCount += 1
        return {
          sessionKey: existing.sessionKey,
          turnId: existing.turnId,
          startedAtMs: existing.startedAtMs,
          isInitialEmptySession: existing.isInitialEmptySession,
          status: existing.status
        }
      }
      // Newer turn supersedes previous pending init cleanly without leaking prior timer
      if (existing.timer) clearTimeout(existing.timer)
      existing.timer = null
      existing.status = 'settled'
      this.concurrentInitDeduplicatedCount += 1
      this.activeTurns.delete(key)
    }

    const startedAtMs = this.now()
    const entry: InternalTrackedTurn = {
      sessionKey: key,
      turnId: effectiveTurnId,
      botId: params.botId?.trim() || null,
      botHandle: params.botHandle?.trim() || null,
      workspaceDir: params.workspaceDir?.trim() || null,
      isInitialEmptySession: Boolean(params.isInitialEmptySession ?? isEmptySession),
      retryKey: params.retryKey?.trim() || null,
      startedAtMs,
      status: 'waiting_step',
      timer: null,
      onDeadline: params.onDeadline,
      onTimeout: params.onTimeout
    }

    entry.timer = setTimeout(() => {
      void this.handleTurnTimeout(entry)
    }, this.preStepTimeoutMs)
    entry.timer.unref?.()

    this.isolation.begin(key, effectiveTurnId)
    this.activeTurns.set(key, entry)
    return {
      sessionKey: entry.sessionKey,
      turnId: entry.turnId,
      startedAtMs: entry.startedAtMs,
      isInitialEmptySession: entry.isInitialEmptySession,
      status: entry.status
    }
  }

  /**
   * Migrates an initial empty-session entry (`cold-empty::bot:...`) to its concrete newly-created
   * `sessionId` once session creation emits the persisted ID.
   */
  bindResolvedSession(pendingKey: string, realSessionId: string): boolean {
    const cleanReal = realSessionId.trim()
    if (!cleanReal || pendingKey === cleanReal) return false
    const existing = this.activeTurns.get(pendingKey)
    if (!existing) return false
    if (this.activeTurns.has(cleanReal)) return false
    this.activeTurns.delete(pendingKey)
    this.isolation.bind(pendingKey, cleanReal, existing.turnId)
    existing.sessionKey = cleanReal
    this.activeTurns.set(cleanReal, existing)
    return true
  }

  markStepStarted(sessionKey: string | null | undefined, turnId?: string | null): boolean {
    const cleanKey = typeof sessionKey === 'string' ? sessionKey.trim() : ''
    if (!cleanKey) return false
    const entry = this.activeTurns.get(cleanKey)
    if (!entry || entry.status !== 'waiting_step') return false
    const cleanTurn = typeof turnId === 'string' ? turnId.trim() : ''
    if (cleanTurn && entry.turnId !== cleanTurn) return false
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    entry.status = 'step_started'
    this.activeTurns.delete(cleanKey)
    return true
  }

  markTurnSettled(
    sessionKey: string | null | undefined,
    _outcome: 'completed' | 'aborted' | 'errored' | 'disposed' = 'completed',
    turnId?: string | null
  ): boolean {
    const cleanKey = typeof sessionKey === 'string' ? sessionKey.trim() : ''
    if (!cleanKey) return false
    if (turnId) this.isolation.finish(cleanKey, turnId)
    const entry = this.activeTurns.get(cleanKey)
    if (!entry) return false
    const cleanTurn = typeof turnId === 'string' ? turnId.trim() : ''
    if (cleanTurn && entry.turnId !== cleanTurn) return false
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = null
    entry.status = 'settled'
    this.activeTurns.delete(cleanKey)
    return true
  }

  private async handleTurnTimeout(entry: InternalTrackedTurn): Promise<void> {
    if (this.disposed || entry.status !== 'waiting_step') return
    if (this.activeTurns.get(entry.sessionKey) !== entry) return
    entry.timer = null
    entry.status = 'timed_out'
    this.activeTurns.delete(entry.sessionKey)

    this.timedOutCount += 1
    this.isolation.quarantine(entry.sessionKey, entry.turnId)
    // Do not wait for the optional diagnostic probe before fencing writes or requesting cancellation.
    try { entry.onDeadline?.(entry.sessionKey, entry.turnId) } catch { /* still quarantined */ }
    const elapsedMs = Math.max(0, this.now() - entry.startedAtMs)
    let probeStatus: ColdStartTurnIncident['probeStatus'] = 'skipped'
    let code = COLD_START_TURN_INIT_TIMEOUT_CODE
    let reason = `会话在 turn/start 后 ${elapsedMs}ms 内未进入首步执行（step/start），已隔离该轮，等待终止确认。`
    let remediation: string | undefined

    if (entry.workspaceDir) {
      try {
        const probe = await this.probeWorkspace(entry.workspaceDir, {
          timeoutMs: this.probeTimeoutMs,
          now: this.now
        })
        probeStatus = probe.status
        if (probe.status === 'tcc_blocked' || probe.code === MACOS_DOCUMENTS_TCC_BLOCKED_CODE) {
          code = MACOS_DOCUMENTS_TCC_BLOCKED_CODE
          reason = probe.message
          remediation = probe.remediation
          this.tccBlockedCount += 1
        }
      } catch {
        probeStatus = 'error'
      }
    }

    if (this.disposed) return
    const incident: ColdStartTurnIncident = {
      at: new Date(this.now()).toISOString(),
      code,
      sessionHash: hashRedactedSessionId(entry.sessionKey),
      botHandle: entry.botHandle,
      isInitialEmptySession: entry.isInitialEmptySession,
      elapsedMs,
      probeStatus,
      reason,
      ...(remediation ? { remediation } : {})
    }
    this.recentIncidents.push(incident)
    if (this.recentIncidents.length > this.maxRecentIncidents) {
      this.recentIncidents.splice(0, this.recentIncidents.length - this.maxRecentIncidents)
    }

    if (!this.isolation.isCurrent(entry.sessionKey, entry.turnId)) return
    if (entry.onTimeout) {
      try {
        await entry.onTimeout(incident)
      } catch {
        // Never throw unhandled errors from bounded timeout callbacks
      }
    }
    if (this.globalOnTimeout && this.isolation.isCurrent(entry.sessionKey, entry.turnId)) {
      try {
        await this.globalOnTimeout(incident, {
          sessionKey: entry.sessionKey,
          turnId: entry.turnId
        })
      } catch {
        // Never throw unhandled errors from bounded timeout callbacks
      }
    }
  }

  private pruneExpiredOutboundReceipts(): void {
    const cutoff = this.now() - this.retryOutboundTtlMs
    for (const [k, rec] of this.outboundWriteLedger.entries()) {
      if (rec.recordedAtMs < cutoff) {
        this.outboundWriteLedger.delete(k)
      }
    }
  }

  /**
   * Records that an outbound write intent already executed for `(scopeKey, intentFingerprint)`
   * so any subsequent retry of a timed-out/cancelled cold-start turn will NOT duplicate the send.
   */
  recordOutboundWriteExecuted(
    scopeKey: string,
    intentFingerprint: string,
    turnId?: string | null
  ): void {
    const cleanScope = scopeKey.trim()
    const cleanFp = intentFingerprint.trim()
    if (!cleanScope || !cleanFp) return
    this.pruneExpiredOutboundReceipts()
    const key = `${cleanScope}::${cleanFp}`
    this.outboundWriteLedger.set(key, {
      scopeKey: cleanScope,
      intentFingerprint: cleanFp,
      recordedAtMs: this.now(),
      turnId: turnId?.trim() || null
    })
  }

  /**
   * Returns true if `(scopeKey, intentFingerprint)` already executed an outbound write within the
   * deduplication window, blocking duplicate outbound sends on retry.
   */
  shouldSuppressRetryOutboundWrite(scopeKey: string, intentFingerprint: string): boolean {
    const cleanScope = scopeKey.trim()
    const cleanFp = intentFingerprint.trim()
    if (!cleanScope || !cleanFp) return false
    this.pruneExpiredOutboundReceipts()
    const key = `${cleanScope}::${cleanFp}`
    if (this.outboundWriteLedger.has(key)) {
      this.suppressedDuplicateRetries += 1
      return true
    }
    return false
  }

  noteDuplicateOutbound(): void {
    this.suppressedDuplicateRetries += 1
  }

  getActiveCount(): number {
    return this.activeTurns.size
  }

  getDiagnosticsSummary(): ColdStartTurnDiagnosticsSummary {
    return {
      activePreStepTurns: this.activeTurns.size,
      pendingTerminationCount: this.isolation.count,
      timedOutCount: this.timedOutCount,
      tccBlockedCount: this.tccBlockedCount,
      concurrentInitDeduplicatedCount: this.concurrentInitDeduplicatedCount,
      suppressedDuplicateRetries: this.suppressedDuplicateRetries,
      recentIncidents: [...this.recentIncidents]
    }
  }

  dispose(): void {
    this.disposed = true
    for (const entry of this.activeTurns.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = null
      entry.status = 'settled'
    }
    this.activeTurns.clear()
  }
}

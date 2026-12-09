import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isChannelLockedStatus } from '../../shared/channels.js'
import { DEFAULT_CHANNEL_REGISTRY, getChannelDescriptor } from '../../shared/schemas.js'
import type {
  BrowserSessionSnapshot,
  ChannelControlState,
  ChannelDescriptor,
  ChannelInterventionKind,
  ChannelLockMode,
  ChannelQuotaSummary,
  ChannelSessionStatus,
  ChannelWorkspaceWarning,
  PlatformId
} from '../../shared/types.js'
import {
  syncBrowserSessionToPlatformFile,
  syncBrowserSnapshotToPlatformFile,
  type ReadOnlyBrowserSessionSource
} from './liepin-cookie-bridge.js'
import {
  classifyPlatformSignal,
  defaultPlatformSessionPath,
  expandHomeDir,
  readPlatformSessionCacheFromWorkspaceConfig,
  readSessionCacheFromWorkspaceConfig,
  type CliExecutionResult,
  type LiepinDoctorData,
  type LiepinDoctorIssue,
  type LiepinJobsData,
  type LiepinQuotaData,
  type LiepinWhoamiData,
  type LiepinWorkspaceInitData,
  type NodeCliRunner
} from './node-cli-runner.js'

export const AUTO_CLEAR_LOGIN_HOLD_NOTE =
  'DSH 浏览器单向同步最新登录态，自动解除旧会话 LIEPIN_LOGIN_REQUIRED 本地暂停'

const AUTO_CLEARABLE_HOLD_CODES = new Set(['LIEPIN_LOGIN_REQUIRED'])
const RISK_BLOCKING_HOLD_CODES = new Set([
  'LIEPIN_RISK_BLOCKED',
  'LIEPIN_RATE_LIMITED',
  'LIEPIN_RATE_LIMITED_429',
  'RISK_BLOCKED',
  'PLATFORM_STOPPED'
])

interface DoctorHoldInspection {
  platformStopPresent: boolean
  platformStopCode: string | null
  platformStopMessage: string | null
  holdCode: string | null
  holdMessage: string | null
}

function inspectDoctorHoldAndStop(data: LiepinDoctorData | null | undefined): DoctorHoldInspection {
  const raw =
    data?.raw && typeof data.raw === 'object' && !Array.isArray(data.raw) ? data.raw : null
  const rawAccount =
    raw?.account && typeof raw.account === 'object' && !Array.isArray(raw.account)
      ? (raw.account as Record<string, unknown>)
      : null
  const rawHold =
    rawAccount?.hold && typeof rawAccount.hold === 'object' && !Array.isArray(rawAccount.hold)
      ? (rawAccount.hold as Record<string, unknown>)
      : null
  const rawPlatformStop =
    raw?.platformStop &&
    typeof raw.platformStop === 'object' &&
    !Array.isArray(raw.platformStop)
      ? (raw.platformStop as Record<string, unknown>)
      : null

  const platformStopPresent =
    data?.platformStop?.present === true || rawPlatformStop?.present === true
  const platformStopCode =
    (typeof data?.platformStop?.code === 'string' && data.platformStop.code.trim()) ||
    (typeof rawPlatformStop?.code === 'string' && rawPlatformStop.code.trim()) ||
    null
  const platformStopMessage =
    (typeof data?.platformStop?.message === 'string' && data.platformStop.message.trim()) ||
    (typeof rawPlatformStop?.message === 'string' && rawPlatformStop.message.trim()) ||
    null

  const holdCode =
    (typeof data?.accountHold?.code === 'string' && data.accountHold.code.trim()) ||
    (typeof rawHold?.code === 'string' && rawHold.code.trim()) ||
    null
  const holdMessage =
    (typeof data?.accountHold?.message === 'string' && data.accountHold.message.trim()) ||
    (typeof data?.accountHold?.reason === 'string' && data.accountHold.reason.trim()) ||
    (typeof rawHold?.message === 'string' && rawHold.message.trim()) ||
    (typeof rawHold?.reason === 'string' && rawHold.reason.trim()) ||
    null

  return {
    platformStopPresent,
    platformStopCode,
    platformStopMessage,
    holdCode,
    holdMessage
  }
}

export interface ChannelProtocolClient {
  whoami: () => Promise<CliExecutionResult<LiepinWhoamiData>>
  quota: () => Promise<CliExecutionResult<LiepinQuotaData>>
  jobs?: () => Promise<CliExecutionResult<LiepinJobsData>>
  doctor?: (workspaceDir?: string) => Promise<CliExecutionResult<LiepinDoctorData>>
  workspaceInit?: (workspaceDir?: string) => Promise<CliExecutionResult<LiepinWorkspaceInitData>>
  workspaceInitLedger?: (
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  ledgerMigrate?: (
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  workspaceBind?: (
    inputFilePath: string,
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  workspaceClearHold?: (
    note: string,
    workspaceDir?: string
  ) => Promise<CliExecutionResult<Record<string, unknown>>>
  abortActive: () => void
}

export interface EnsureLiepinWorkspaceResult {
  workspaceDir: string | null
  initializedNow: boolean
  boundNow: boolean
  configured: boolean
  sessionFilePath: string
  accountBound: boolean | null
  expectedUserId: string | null
  companyId: string | null
  ready: boolean
  issues: LiepinDoctorIssue[]
  ledgerMigrated?: boolean
  errorCode: string | null
  errorMessage: string | null
  remediation?: string
}

export interface ChannelOfficialViewController {
  setOfficialViewLocked: (platform: PlatformId, locked: boolean) => void
  isOfficialViewAlive: (platform: PlatformId) => boolean
}

export type ChannelStatusListener = (status: ChannelSessionStatus) => void

export interface ChannelCoordinatorOptions {
  liepinSessionPath: string
  platformSessionPaths?: Partial<Record<PlatformId, string>>
  hrWorkspace?: string
  recruitingSkillsPath?: string
  forbiddenRoots?: readonly string[]
  browserSources?: Partial<Record<PlatformId, ReadOnlyBrowserSessionSource>>
  protocolClients?: Partial<Record<PlatformId, ChannelProtocolClient>>
  officialViewController?: ChannelOfficialViewController
  onAbortAiTasks?: (platform: PlatformId, reason: string) => Promise<void> | void
  fetchImpl?: typeof globalThis.fetch
  skip51jobTokenExchange?: boolean
  whoamiRetryDelayMs?: number
  onPlatformSessionPathUpdated?: (platform: PlatformId, sessionPath: string) => void
}

const DEFAULT_WHOAMI_RETRY_DELAY_MS = 800

const TRANSIENT_WHOAMI_CODE_RE =
  /^(?:ACCOUNT_LOCKED|SQLITE_BUSY|DATABASE_LOCKED|LOCK_BUSY|EBUSY|CLI_TIMEOUT|CLI_ABORTED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|FETCH_FAILED|NETWORK_ERROR|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_SOCKET)$/i

const TRANSIENT_WHOAMI_TEXT_RE =
  /\b(?:ACCOUNT_LOCKED|SQLITE_BUSY|DATABASE_LOCKED|CLI_TIMEOUT|CLI_ABORTED|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|FETCH_FAILED|NETWORK_ERROR|SOCKET_HANG_UP)\b|fetch failed|socket hang up|network error|timed?\s*out|请求超时|网络(?:异常|错误|超时)|账号锁|锁(?:定|占用)/i

const UNAUTHENTICATED_WHOAMI_CODE_RE =
  /(?:COOKIES_INCOMPLETE|AUTH_REQUIRED|AUTH_EXPIRED|UNAUTHENTICATED|UNAUTHORIZED|NOT_LOGGED_IN|LOGGED_OUT|LOGIN_REQUIRED|LOGIN_EXPIRED|LOGIN_TOKEN_MISSING|SESSION_EXPIRED|SESSION_INVALID|SESSION_MISSING|SESSION_NOT_FOUND|SESSION_REQUIRED|COOKIE_EXPIRED|COOKIE_INVALID|COOKIE_MISSING|NO_SESSION)/i

const UNAUTHENTICATED_WHOAMI_TEXT_RE =
  /未登录|登录(?:态)?(?:已)?(?:失效|过期)|缺少.*(?:核心\s*Cookie|Cookie|会话)|重新登录|扫码登录/i

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isTransientWhoamiFailure(res: CliExecutionResult<LiepinWhoamiData>): boolean {
  if (res.ok || res.signal.isRiskBlocked || res.signal.isAuthLost) return false
  const codes = [res.errorCode, res.signal.code].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  )
  if (codes.some((c) => TRANSIENT_WHOAMI_CODE_RE.test(c.trim()))) {
    return true
  }
  const combined = [
    res.errorCode,
    res.errorMessage,
    res.signal.code,
    res.signal.chineseReason,
    res.rawStderr,
    res.rawStdout
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
  return TRANSIENT_WHOAMI_TEXT_RE.test(combined)
}

function isUnauthenticatedWhoamiFailure(res: CliExecutionResult<LiepinWhoamiData>): boolean {
  if (res.signal.isAuthLost || res.signal.category === 'auth_required') return true
  const codes = [res.errorCode, res.signal.code].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  )
  if (codes.some((c) => UNAUTHENTICATED_WHOAMI_CODE_RE.test(c.trim()))) {
    return true
  }
  const combined = [res.errorMessage, res.signal.chineseReason]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n')
  return UNAUTHENTICATED_WHOAMI_TEXT_RE.test(combined)
}

const COOKIES_INCOMPLETE_CODES = new Set([
  'LIEPIN_COOKIES_INCOMPLETE',
  'BOSS_COOKIES_INCOMPLETE',
  'ZHILIAN_COOKIES_INCOMPLETE',
  '51JOB_COOKIES_INCOMPLETE'
])

function platformDisplayName(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
  }
}

export function createPlatformProtocolClient(
  runner: NodeCliRunner,
  platform: PlatformId
): ChannelProtocolClient {
  if (platform === 'liepin') {
    return runner
  }
  return {
    whoami: () => runner.channelWhoami(platform),
    quota: () => runner.channelQuota(platform),
    jobs: () => runner.channelJobs(platform),
    doctor: (workspaceDir?: string) => runner.channelDoctor(platform, workspaceDir),
    workspaceInit: (workspaceDir?: string) => runner.channelWorkspaceInit(platform, workspaceDir),
    ...(platform === 'boss'
      ? {
          workspaceInitLedger: (workspaceDir?: string) =>
            runner.channelWorkspaceInitLedger('boss', workspaceDir)
        }
      : {}),
    ...(platform === 'zhilian'
      ? {
          ledgerMigrate: (workspaceDir?: string) =>
            runner.channelLedgerMigrate('zhilian', workspaceDir)
        }
      : {}),
    workspaceBind: (inputFilePath: string, workspaceDir?: string) =>
      runner.channelWorkspaceBind(platform, inputFilePath, workspaceDir),
    abortActive: () => runner.abortActive(platform)
  }
}

interface ExtractedWhoamiIdentity {
  accountId: string | null
  accountName: string | null
  companyId: string | null
  companyName: string | null
}

function pickNonEmptyString(...values: unknown[]): string | null {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val)
    }
  }
  return null
}

function extractWhoamiIdentity(whoamiData: Record<string, unknown>): ExtractedWhoamiIdentity {
  const identitySub =
    whoamiData.identity &&
    typeof whoamiData.identity === 'object' &&
    !Array.isArray(whoamiData.identity)
      ? (whoamiData.identity as Record<string, unknown>)
      : null

  const accountId = pickNonEmptyString(
    whoamiData.accountId,
    whoamiData.userId,
    whoamiData.hruid,
    identitySub?.accountId,
    identitySub?.userId,
    identitySub?.hruid
  )
  const accountName = pickNonEmptyString(
    whoamiData.accountName,
    whoamiData.userName,
    whoamiData.name,
    whoamiData.user,
    whoamiData.hruser,
    identitySub?.accountName,
    identitySub?.userName,
    identitySub?.name,
    identitySub?.hruser
  )
  const companyId = pickNonEmptyString(
    whoamiData.companyId,
    whoamiData.orgId,
    whoamiData.ctmid,
    identitySub?.companyId,
    identitySub?.orgId,
    identitySub?.ctmid
  )
  const companyName = pickNonEmptyString(
    whoamiData.companyName,
    whoamiData.orgName,
    whoamiData.company,
    identitySub?.companyName,
    identitySub?.orgName,
    identitySub?.company
  )

  return { accountId, accountName, companyId, companyName }
}

function createCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

async function readJsonObjectOrNull(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

async function writeJsonFileAtomically0600(
  filePath: string,
  data: Record<string, unknown>
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpFile = path.join(dir, `.${path.basename(filePath)}.${randomUUID()}.tmp`)
  await fs.writeFile(tmpFile, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(tmpFile, 0o600).catch(() => undefined)
  await fs.rename(tmpFile, filePath)
  await fs.chmod(filePath, 0o600).catch(() => undefined)
}

function createInitialStatus(platform: PlatformId): ChannelSessionStatus {
  return {
    platform,
    state: 'logged_out',
    accountName: null,
    accountId: null,
    companyName: null,
    quotaSummary: null,
    interventionKind: null,
    interventionReason: null,
    interventionCode: null,
    workspaceWarning: null,
    aiStartedAt: null,
    lastSyncedAt: null,
    officialViewLocked: false,
    protocolAllowed: false,
    sessionTurnActive: false,
    activeActionLabel: null,
    activeToolName: null,
    lockMode: 'idle',
    updatedAt: new Date().toISOString()
  }
}

function buildQuotaSummary(
  quotaRes: CliExecutionResult<LiepinQuotaData> | null
): ChannelQuotaSummary | null {
  if (!quotaRes?.ok || !quotaRes.data) return null
  const data = quotaRes.data
  const chatCredits = typeof data.chatCredits === 'number' ? data.chatCredits : null
  const resumeViewCredits =
    typeof data.resumeViewCredits === 'number' ? data.resumeViewCredits : null
  const activeJobCount = typeof data.activeJobCount === 'number' ? data.activeJobCount : null
  const rawSummary =
    typeof data.summary === 'string' && data.summary.trim()
      ? data.summary.trim()
      : chatCredits !== null || resumeViewCredits !== null
        ? `开聊点 ${chatCredits ?? '-'} / 简历查看 ${resumeViewCredits ?? '-'}`
        : null
  return {
    chatCredits,
    resumeViewCredits,
    activeJobCount,
    rawSummary,
    checkedAt: new Date().toISOString()
  }
}

export class ChannelSessionCoordinator {
  private readonly statuses = new Map<PlatformId, ChannelSessionStatus>()
  private readonly browserSources = new Map<PlatformId, ReadOnlyBrowserSessionSource>()
  private readonly lastSnapshots = new Map<PlatformId, BrowserSessionSnapshot>()
  private readonly hydratedDiskSessions = new Set<PlatformId>()
  private readonly protocolClients = new Map<PlatformId, ChannelProtocolClient>()
  private readonly listeners = new Set<ChannelStatusListener>()
  private liepinSessionPath: string
  private readonly platformSessionPaths = new Map<PlatformId, string>()
  private hrWorkspace: string | null
  private recruitingSkillsPath: string | null
  private readonly forbiddenRoots: readonly string[]
  private officialViewController?: ChannelOfficialViewController
  private onAbortAiTasks?: (platform: PlatformId, reason: string) => Promise<void> | void
  private readonly fetchImpl?: typeof globalThis.fetch
  private readonly skip51jobTokenExchange: boolean
  private readonly whoamiRetryDelayMs: number
  private readonly onPlatformSessionPathUpdated?: (platform: PlatformId, sessionPath: string) => void

  constructor(options: ChannelCoordinatorOptions) {
    this.liepinSessionPath = options.liepinSessionPath
    this.platformSessionPaths.set('liepin', options.liepinSessionPath)
    this.platformSessionPaths.set(
      'boss',
      options.platformSessionPaths?.boss ?? defaultPlatformSessionPath('boss')
    )
    this.platformSessionPaths.set(
      'zhilian',
      options.platformSessionPaths?.zhilian ?? defaultPlatformSessionPath('zhilian')
    )
    this.platformSessionPaths.set(
      '51job',
      options.platformSessionPaths?.['51job'] ?? defaultPlatformSessionPath('51job')
    )
    this.hrWorkspace = options.hrWorkspace ? path.resolve(expandHomeDir(options.hrWorkspace)) : null
    this.recruitingSkillsPath = options.recruitingSkillsPath
      ? path.resolve(expandHomeDir(options.recruitingSkillsPath))
      : null
    this.forbiddenRoots = options.forbiddenRoots ?? []
    this.officialViewController = options.officialViewController
    this.onAbortAiTasks = options.onAbortAiTasks
    this.fetchImpl = options.fetchImpl
    this.skip51jobTokenExchange = Boolean(options.skip51jobTokenExchange)
    this.whoamiRetryDelayMs =
      typeof options.whoamiRetryDelayMs === 'number' && options.whoamiRetryDelayMs >= 0
        ? options.whoamiRetryDelayMs
        : DEFAULT_WHOAMI_RETRY_DELAY_MS
    this.onPlatformSessionPathUpdated = options.onPlatformSessionPathUpdated

    for (const descriptor of DEFAULT_CHANNEL_REGISTRY) {
      this.statuses.set(descriptor.platform, createInitialStatus(descriptor.platform))
    }

    if (options.browserSources) {
      for (const [platform, source] of Object.entries(options.browserSources)) {
        if (source) this.browserSources.set(platform as PlatformId, source)
      }
    }
    if (options.protocolClients) {
      for (const [platform, client] of Object.entries(options.protocolClients)) {
        if (client) this.protocolClients.set(platform as PlatformId, client)
      }
    }
  }

  setOfficialViewController(controller: ChannelOfficialViewController): void {
    this.officialViewController = controller
  }

  setAbortAiTasksHook(hook: (platform: PlatformId, reason: string) => Promise<void> | void): void {
    this.onAbortAiTasks = hook
  }

  registerBrowserSource(platform: PlatformId, source: ReadOnlyBrowserSessionSource): void {
    this.browserSources.set(platform, source)
  }

  registerProtocolClient(platform: PlatformId, client: ChannelProtocolClient): void {
    this.protocolClients.set(platform, client)
  }

  updateLiepinSessionPath(sessionPath: string): void {
    this.updatePlatformSessionPath('liepin', sessionPath)
  }

  getLiepinSessionPath(): string {
    return this.liepinSessionPath
  }

  updatePlatformSessionPath(platform: PlatformId, sessionPath: string): void {
    const resolved = path.resolve(expandHomeDir(sessionPath))
    this.platformSessionPaths.set(platform, resolved)
    if (platform === 'liepin') {
      this.liepinSessionPath = resolved
    }
    this.onPlatformSessionPathUpdated?.(platform, resolved)
  }

  getPlatformSessionPath(platform: PlatformId): string {
    if (platform === 'liepin') return this.liepinSessionPath
    return this.platformSessionPaths.get(platform) ?? defaultPlatformSessionPath(platform)
  }

  updateHrWorkspace(workspaceDir: string): void {
    this.hrWorkspace = path.resolve(expandHomeDir(workspaceDir))
  }

  updateRecruitingSkillsPath(skillsPath: string): void {
    const trimmed = skillsPath.trim()
    this.recruitingSkillsPath = trimmed ? path.resolve(expandHomeDir(trimmed)) : null
  }

  /**
   * Read-only startup hydration: checks whether a non-empty 0600 session cache already exists
   * for the specified platform in the configured HR workspace (or default session path).
   * If present, transitions `logged_out` -> `human_gui` without writing any files or cookies.
   */
  async hydrateFromExistingSession(platform: PlatformId = 'liepin'): Promise<boolean> {
    const current = this.getStatus(platform)
    if (current.state !== 'logged_out') return true

    const candidatePaths: string[] = []
    const pushCandidate = (p: string | null | undefined) => {
      if (!p) return
      const resolved = path.resolve(expandHomeDir(p))
      if (!candidatePaths.includes(resolved)) candidatePaths.push(resolved)
    }

    if (this.hrWorkspace) {
      const fromConfig =
        platform === 'liepin'
          ? await readSessionCacheFromWorkspaceConfig(this.hrWorkspace).catch(() => null)
          : await readPlatformSessionCacheFromWorkspaceConfig(this.hrWorkspace, platform).catch(
              () => null
            )
      pushCandidate(fromConfig)
    }
    pushCandidate(this.getPlatformSessionPath(platform))
    pushCandidate(defaultPlatformSessionPath(platform))

    for (const candidatePath of candidatePaths) {
      try {
        const stat = await fs.stat(candidatePath)
        if (!stat.isFile() || stat.size < 20) continue
        const raw = await fs.readFile(candidatePath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>

        let hasValidCookies = false
        if (platform === 'liepin') {
          const cookieJar = Array.isArray(parsed.cookieJar) ? parsed.cookieJar : []
          const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : []
          hasValidCookies =
            cookieJar.length > 0 || cookies.length > 0 || typeof parsed.cookieHeader === 'string'
        } else if (platform === 'boss') {
          hasValidCookies = typeof parsed.cookie === 'string' && parsed.cookie.trim().length > 0
        } else if (platform === 'zhilian') {
          const ck =
            parsed.cookies && typeof parsed.cookies === 'object' && !Array.isArray(parsed.cookies)
              ? (parsed.cookies as Record<string, unknown>)
              : null
          hasValidCookies = Boolean(
            ck &&
              typeof ck.at === 'string' &&
              ck.at.trim().length > 0 &&
              typeof ck.rt === 'string' &&
              ck.rt.trim().length > 0
          )
        } else if (platform === '51job') {
          hasValidCookies =
            parsed.platform === '51job' &&
            Array.isArray(parsed.cookies) &&
            parsed.cookies.length > 0
        }
        if (!hasValidCookies) continue

        // Re-check state after async disk I/O so hydration NEVER overwrites an active lock or sync
        if (this.getStatus(platform).state !== 'logged_out') return true

        this.updatePlatformSessionPath(platform, candidatePath)
        this.hydratedDiskSessions.add(platform)
        this.transition(platform, {
          state: 'human_gui',
          officialViewLocked: false,
          protocolAllowed: false,
          lastSyncedAt: stat.mtime.toISOString(),
          interventionKind: null,
          interventionReason: null,
          interventionCode: null
        })
        return true
      } catch {
        // Try next candidate path
      }
    }
    return false
  }

  /**
   * Read-only startup hydration across all enabled platforms (`liepin` / `boss` / `zhilian` / `51job`).
   * Guarantees every platform with an existing valid 0600 session file is hydrated to idle `human_gui`
   * before any `turn/start` event arrives so all logged-in platforms lock consistently together.
   */
  async hydrateExistingSessionsFromDisk(): Promise<PlatformId[]> {
    const enabled = DEFAULT_CHANNEL_REGISTRY.filter((ch) => ch.availability === 'enabled').map(
      (ch) => ch.platform
    )
    const results = await Promise.all(
      enabled.map(async (platform) => ({
        platform,
        hydrated: await this.hydrateFromExistingSession(platform).catch(() => false)
      }))
    )
    return results.filter((r) => r.hydrated).map((r) => r.platform)
  }

  /**
   * Read-only live verification for sessions hydrated from disk on startup.
   * Ensures expired or invalidated on-disk sessions (such as an old BOSS session file)
   * transition promptly to `logged_out` (with `interventionKind: 'auth'`) and emit
   * `channel_status` SSE updates instead of falsely showing green online dots, while
   * valid sessions populate verified `accountId`/`accountName`/`companyName`.
   */
  async verifyHydratedSessionsLive(): Promise<PlatformId[]> {
    const candidates = [...this.hydratedDiskSessions]
    if (candidates.length === 0) return []

    const verified: PlatformId[] = []
    await Promise.all(
      candidates.map(async (platform) => {
        const initial = this.getStatus(platform)
        if (initial.state !== 'human_gui') return
        if (initial.accountId?.trim() || initial.accountName?.trim()) {
          this.hydratedDiskSessions.delete(platform)
          verified.push(platform)
          return
        }

        const client = this.protocolClients.get(platform)
        if (!client?.whoami) return

        let whoamiRes = await client.whoami().catch(() => null)
        if (!whoamiRes) return
        if (!whoamiRes.ok && isTransientWhoamiFailure(whoamiRes)) {
          await sleep(this.whoamiRetryDelayMs)
          whoamiRes = await client.whoami().catch(() => null)
          if (!whoamiRes) return
        }

        // Re-check latest state so async probe NEVER overwrites an active AI lock or manual sync
        const latest = this.getStatus(platform)
        if (latest.state !== 'human_gui') return
        if (latest.accountId?.trim() || latest.accountName?.trim()) {
          this.hydratedDiskSessions.delete(platform)
          verified.push(platform)
          return
        }

        if (whoamiRes.ok) {
          const identity = extractWhoamiIdentity(whoamiRes.data ?? {})
          const defaultLabel = `${platformDisplayName(platform)}账号`
          const resolvedAccountName =
            identity.accountName ??
            (identity.accountId ? `${defaultLabel} (${identity.accountId})` : defaultLabel)
          // Keep `hydratedDiskSessions` intact until an explicit live browser sync occurs,
          // so `enterAiMode` can reuse the verified on-disk session file before `<webview>` mounts.
          this.transition(platform, {
            state: 'human_gui',
            accountName: resolvedAccountName,
            accountId: identity.accountId,
            companyName: identity.companyName,
            interventionKind: null,
            interventionReason: null,
            interventionCode: null,
            workspaceWarning: null,
            officialViewLocked: false,
            protocolAllowed: false
          })
          verified.push(platform)
          return
        }

        if (whoamiRes.signal.isRiskBlocked) {
          this.hydratedDiskSessions.delete(platform)
          this.enterInterventionRequired(
            platform,
            whoamiRes.errorCode || whoamiRes.signal.code || 'RISK_BLOCKED',
            whoamiRes.errorMessage ||
              whoamiRes.signal.chineseReason ||
              `${platformDisplayName(platform)}触发风控验证，请在平台页完成人工处理`,
            'risk_or_auth'
          )
          return
        }

        if (isUnauthenticatedWhoamiFailure(whoamiRes) || whoamiRes.signal.isAuthLost) {
          this.hydratedDiskSessions.delete(platform)
          this.transition(platform, {
            state: 'logged_out',
            accountName: null,
            accountId: null,
            companyName: null,
            quotaSummary: null,
            lastSyncedAt: null,
            interventionKind: 'risk_or_auth',
            interventionCode: whoamiRes.errorCode || whoamiRes.signal.code || 'SESSION_EXPIRED',
            interventionReason:
              whoamiRes.errorMessage ||
              whoamiRes.signal.chineseReason ||
              `${platformDisplayName(platform)}登录态已失效，请重新扫码登录`,
            workspaceWarning: null,
            officialViewLocked: false,
            protocolAllowed: false,
            sessionTurnActive: false
          })
        }
      })
    )
    return verified
  }

  /**
   * Ensures a non-Liepin platform (`boss` / `zhilian` / `51job`) workspace is initialized
   * and aligns its session cache path without overwriting existing user config.
   */
  async ensurePlatformWorkspaceReady(
    platform: PlatformId,
    workspaceDir?: string,
    options: { autoBindIfSessionPresent?: boolean } = {}
  ): Promise<EnsureLiepinWorkspaceResult> {
    if (platform === 'liepin') {
      return this.ensureLiepinWorkspaceReady(workspaceDir, options)
    }

    const targetDir = workspaceDir
      ? path.resolve(expandHomeDir(workspaceDir))
      : this.hrWorkspace
    const client = this.protocolClients.get(platform)
    let initializedNow = false
    let boundNow = false
    let doctorRes: CliExecutionResult<LiepinDoctorData> | null = null

    const configPath = targetDir
      ? path.join(targetDir, '招聘配置', platform, '当前配置.json')
      : null
    let configExists = false
    if (configPath) {
      try {
        await fs.access(configPath)
        configExists = true
      } catch {
        configExists = false
      }
    }

    if (client?.doctor) {
      doctorRes = await client.doctor(targetDir ?? undefined)
      if (doctorRes.errorCode === 'CLI_NOT_FOUND' || doctorRes.errorCode === 'NODE_NOT_FOUND') {
        return {
          workspaceDir: targetDir,
          initializedNow: false,
          boundNow: false,
          configured: false,
          sessionFilePath: this.getPlatformSessionPath(platform),
          accountBound: null,
          expectedUserId: null,
          companyId: null,
          ready: false,
          issues: [],
          errorCode: doctorRes.errorCode,
          errorMessage: doctorRes.errorMessage || doctorRes.signal.chineseReason,
          remediation: doctorRes.signal.remediation
        }
      }
    }

    const doctorSaysConfigured = doctorRes?.data?.configured === true
    const needsInit =
      !configExists &&
      (!doctorSaysConfigured ||
        doctorRes?.errorCode === 'WORKSPACE_NOT_INITIALIZED' ||
        Boolean(doctorRes?.data?.issues.some((i) => i.code === 'WORKSPACE_NOT_INITIALIZED')))

    if (needsInit && client?.workspaceInit) {
      const initRes = await client.workspaceInit(targetDir ?? undefined)
      if (initRes.ok) {
        initializedNow = true
        if (configPath) {
          try {
            await fs.access(configPath)
            configExists = true
          } catch {
            // Keep existing flag
          }
        }
        if (client.doctor) {
          doctorRes = await client.doctor(targetDir ?? undefined)
        }
      }
    }

    let resolvedSessionPath = doctorRes?.data?.sessionFile ?? null
    if (!resolvedSessionPath && targetDir) {
      resolvedSessionPath = await readPlatformSessionCacheFromWorkspaceConfig(targetDir, platform)
    }
    const finalSessionPath = resolvedSessionPath
      ? path.resolve(expandHomeDir(resolvedSessionPath))
      : this.getPlatformSessionPath(platform)
    if (resolvedSessionPath) {
      this.updatePlatformSessionPath(platform, finalSessionPath)
    }

    // Zhilian: if workspace config already has a bound accountId but SQLite main ledger is not yet initialized,
    // idempotently run `recruit-zhilian ledger migrate` so recommend/search/resume work immediately.
    let ledgerMigrated = false
    if (platform === 'zhilian' && targetDir && configExists && client?.ledgerMigrate) {
      const zlConfig = await readJsonObjectOrNull(configPath!)
      const zlAccountObj =
        zlConfig?.account && typeof zlConfig.account === 'object' && !Array.isArray(zlConfig.account)
          ? (zlConfig.account as Record<string, unknown>)
          : null
      const boundAccountId = pickNonEmptyString(zlConfig?.accountId, zlAccountObj?.expectedUserId)
      if (boundAccountId && zlConfig) {
        ledgerMigrated = await this.ensureZhilianLedgerMigrated(targetDir, zlConfig, client, {
          throwOnFailure: false
        })
      }
    }

    // 51job supports clean `workspace bind` with `{ accountId, companyId, accountOnly: true }`
    if (
      platform === '51job' &&
      options.autoBindIfSessionPresent !== false &&
      doctorRes?.data?.configured &&
      doctorRes.data.accountBound === false &&
      !doctorRes.data.expectedUserId &&
      !doctorRes.data.companyId &&
      client?.workspaceBind
    ) {
      try {
        const raw = await fs.readFile(finalSessionPath, 'utf8')
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const ident =
          parsed.identity && typeof parsed.identity === 'object' && !Array.isArray(parsed.identity)
            ? (parsed.identity as Record<string, unknown>)
            : null
        const accountId = String(ident?.accountId ?? parsed.hruid ?? '').trim()
        const companyId = String(ident?.companyId ?? parsed.ctmid ?? '').trim()
        if (accountId && companyId) {
          const tmpFile = path.join(os.tmpdir(), `dsh-51job-bind-${randomUUID()}.json`)
          try {
            await fs.writeFile(
              tmpFile,
              `${JSON.stringify({ accountId, companyId, accountOnly: true }, null, 2)}\n`,
              { encoding: 'utf8', mode: 0o600 }
            )
            const bindRes = await client.workspaceBind(tmpFile, targetDir ?? undefined)
            if (bindRes.ok) {
              boundNow = true
              if (client.doctor) {
                doctorRes = await client.doctor(targetDir ?? undefined)
              }
            }
          } finally {
            await fs.rm(tmpFile, { force: true }).catch(() => undefined)
          }
        }
      } catch {
        // Non-fatal: session may not yet contain exchanged identity
      }
    }

    return {
      workspaceDir: targetDir,
      initializedNow,
      boundNow,
      configured: Boolean(configExists || doctorRes?.data?.configured || resolvedSessionPath),
      sessionFilePath: finalSessionPath,
      accountBound: doctorRes?.data?.accountBound ?? null,
      expectedUserId: doctorRes?.data?.expectedUserId ?? null,
      companyId: doctorRes?.data?.companyId ?? null,
      ready: Boolean(doctorRes?.data?.ready),
      issues: doctorRes?.data?.issues ?? [],
      ledgerMigrated,
      errorCode: null,
      errorMessage: null
    }
  }

  private async patchBossWorkspaceConfigBeforeWhoami(
    workspaceDir: string,
    sessionPath: string
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? { ...(config.runtime as Record<string, unknown>) }
        : {}

    let changed = false
    if (!pickNonEmptyString(runtimeObj.sessionCache)) {
      runtimeObj.sessionCache = sessionPath
      changed = true
    }
    if (!pickNonEmptyString(runtimeObj.sourceRoot) && this.recruitingSkillsPath) {
      const candidateProtocolDir = path.join(
        this.recruitingSkillsPath,
        'packages',
        'boss',
        'protocol'
      )
      try {
        await fs.access(candidateProtocolDir)
        runtimeObj.sourceRoot = candidateProtocolDir
        changed = true
      } catch {
        // Protocol directory not present at configured recruitingSkillsPath
      }
    }

    if (changed) {
      config.runtime = runtimeObj
      await writeJsonFileAtomically0600(configPath, config)
    }
  }

  private async autoBindBossWorkspaceAfterWhoami(
    workspaceDir: string,
    identity: ExtractedWhoamiIdentity,
    client: ChannelProtocolClient
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    const verifiedUserId = identity.accountId
    if (!verifiedUserId) return

    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? { ...(config.account as Record<string, unknown>) }
        : {}
    const existingExpected = pickNonEmptyString(accountObj.expectedUserId)

    if (existingExpected && existingExpected !== verifiedUserId) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `BOSS直聘登录账号（${verifiedUserId}）与工作区已绑定账号（${existingExpected}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    const sessionPath = this.getPlatformSessionPath('boss')
    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? { ...(config.runtime as Record<string, unknown>) }
        : {}

    let shouldInitLedger = false
    if (!existingExpected) {
      accountObj.expectedUserId = verifiedUserId
      accountObj.label =
        identity.accountName || pickNonEmptyString(accountObj.label) || 'BOSS账号'
      config.account = accountObj
      if (!pickNonEmptyString(runtimeObj.sessionCache)) {
        runtimeObj.sessionCache = sessionPath
        config.runtime = runtimeObj
      }
      await writeJsonFileAtomically0600(configPath, config)
      shouldInitLedger = true
    } else if (client.workspaceInitLedger) {
      const pathsObj =
        config.paths && typeof config.paths === 'object' && !Array.isArray(config.paths)
          ? (config.paths as Record<string, unknown>)
          : null
      const dataRootRel = pickNonEmptyString(pathsObj?.dataRoot) ?? path.join('招聘档案', 'boss')
      const dbFile = path.resolve(workspaceDir, dataRootRel, 'boss-ledger.sqlite')
      try {
        await fs.access(dbFile)
      } catch {
        shouldInitLedger = true
      }
    }

    if (shouldInitLedger && client.workspaceInitLedger) {
      const ledgerRes = await client.workspaceInitLedger(workspaceDir)
      if (!ledgerRes.ok) {
        throw createCodedError(
          ledgerRes.errorCode || 'WORKSPACE_INIT_LEDGER_FAILED',
          ledgerRes.errorMessage ||
            ledgerRes.signal.chineseReason ||
            'BOSS直聘自动初始化本地 SQLite 账本失败。'
        )
      }
    }
  }

  private async ensureZhilianLedgerMigrated(
    workspaceDir: string,
    config: Record<string, unknown>,
    client: ChannelProtocolClient | undefined,
    options: { throwOnFailure: boolean }
  ): Promise<boolean> {
    if (!client?.ledgerMigrate) return false
    const pathsObj =
      config.paths && typeof config.paths === 'object' && !Array.isArray(config.paths)
        ? (config.paths as Record<string, unknown>)
        : null
    const dataRootRel = pickNonEmptyString(pathsObj?.dataRoot) ?? path.join('招聘档案', 'zhilian')
    const dataRoot = path.resolve(workspaceDir, dataRootRel)
    const markerFile = path.join(dataRoot, '.zhilian-ledger.json')
    const dbFile = path.join(dataRoot, 'zhilian-ledger.sqlite')

    const [hasMarker, hasDb] = await Promise.all([
      fs
        .access(markerFile)
        .then(() => true)
        .catch(() => false),
      fs
        .access(dbFile)
        .then(() => true)
        .catch(() => false)
    ])
    if (hasMarker && hasDb) return true

    const migrateRes = await client.ledgerMigrate(workspaceDir)
    if (migrateRes.ok) return true
    if (options.throwOnFailure) {
      throw createCodedError(
        migrateRes.errorCode || 'LEDGER_NOT_INITIALIZED',
        migrateRes.errorMessage ||
          migrateRes.signal.chineseReason ||
          '智联招聘自动初始化 SQLite 主账本（ledger migrate）失败。'
      )
    }
    return false
  }

  private async autoBindZhilianWorkspaceAfterWhoami(
    workspaceDir: string,
    sessionPath: string,
    identity: ExtractedWhoamiIdentity,
    client?: ChannelProtocolClient,
    options: { skipLedgerMigrate?: boolean } = {}
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    const verifiedUserId = identity.accountId
    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? (config.account as Record<string, unknown>)
        : null
    const existingAccountId = pickNonEmptyString(config.accountId, accountObj?.expectedUserId)

    if (existingAccountId && verifiedUserId && existingAccountId !== verifiedUserId) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `智联招聘登录账号（${verifiedUserId}）与工作区已绑定账号（${existingAccountId}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    let changed = false
    if (!existingAccountId && verifiedUserId) {
      config.accountId = verifiedUserId
      changed = true
    }
    const runtimeObj =
      config.runtime && typeof config.runtime === 'object' && !Array.isArray(config.runtime)
        ? (config.runtime as Record<string, unknown>)
        : null
    if (!pickNonEmptyString(config.sessionCache, runtimeObj?.sessionCache)) {
      config.sessionCache = sessionPath
      changed = true
    }
    if (identity.companyName) {
      const orgObj =
        config.organization &&
        typeof config.organization === 'object' &&
        !Array.isArray(config.organization)
          ? { ...(config.organization as Record<string, unknown>) }
          : {}
      if (!pickNonEmptyString(orgObj.name)) {
        orgObj.name = identity.companyName
        config.organization = orgObj
        changed = true
      }
    }

    if (changed) {
      await writeJsonFileAtomically0600(configPath, config)
    }

    // Ensure Zhilian SQLite main ledger is initialized idempotently once accountId is bound
    const effectiveAccountId = existingAccountId || verifiedUserId
    if (!options.skipLedgerMigrate && effectiveAccountId) {
      await this.ensureZhilianLedgerMigrated(workspaceDir, config, client, {
        throwOnFailure: true
      })
    }
  }

  private async autoBind51jobWorkspaceAfterWhoami(
    workspaceDir: string,
    identity: ExtractedWhoamiIdentity,
    client: ChannelProtocolClient
  ): Promise<void> {
    const configPath = path.join(workspaceDir, '招聘配置', '51job', '当前配置.json')
    const config = await readJsonObjectOrNull(configPath)
    if (!config) return

    let verifiedAccountId = identity.accountId
    let verifiedCompanyId = identity.companyId
    if (!verifiedAccountId || !verifiedCompanyId) {
      const sessionObj = await readJsonObjectOrNull(this.getPlatformSessionPath('51job'))
      const sessionIdent =
        sessionObj?.identity &&
        typeof sessionObj.identity === 'object' &&
        !Array.isArray(sessionObj.identity)
          ? (sessionObj.identity as Record<string, unknown>)
          : null
      if (!verifiedAccountId) {
        verifiedAccountId = pickNonEmptyString(sessionIdent?.accountId, sessionObj?.hruid)
      }
      if (!verifiedCompanyId) {
        verifiedCompanyId = pickNonEmptyString(sessionIdent?.companyId, sessionObj?.ctmid)
      }
    }

    const accountObj =
      config.account && typeof config.account === 'object' && !Array.isArray(config.account)
        ? (config.account as Record<string, unknown>)
        : null
    const existingExpected = pickNonEmptyString(accountObj?.expectedUserId)
    const existingCompanyId = pickNonEmptyString(accountObj?.companyId)

    if (
      (existingExpected && verifiedAccountId && existingExpected !== verifiedAccountId) ||
      (existingCompanyId && verifiedCompanyId && existingCompanyId !== verifiedCompanyId)
    ) {
      throw createCodedError(
        'LOGIN_IDENTITY_MISMATCH',
        `前程无忧登录账号（${verifiedAccountId ?? '-'} / ${verifiedCompanyId ?? '-'}）与工作区已绑定账号（${existingExpected ?? '-'} / ${existingCompanyId ?? '-'}）不一致，已拒绝覆盖配置与账本；请在浏览器切换回原账号或更换独立工作区。`
      )
    }

    if (!existingExpected && verifiedAccountId && verifiedCompanyId && client.workspaceBind) {
      const tmpFile = path.join(os.tmpdir(), `dsh-51job-bind-${randomUUID()}.json`)
      try {
        await fs.writeFile(
          tmpFile,
          `${JSON.stringify(
            { accountId: verifiedAccountId, companyId: verifiedCompanyId, accountOnly: true },
            null,
            2
          )}\n`,
          { encoding: 'utf8', mode: 0o600 }
        )
        const bindRes = await client.workspaceBind(tmpFile, workspaceDir)
        if (!bindRes.ok) {
          throw createCodedError(
            bindRes.errorCode || 'WORKSPACE_BIND_FAILED',
            bindRes.errorMessage ||
              bindRes.signal.chineseReason ||
              '前程无忧自动绑定工作区账号失败。'
          )
        }
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => undefined)
      }
    }
  }

  /**
   * Ensures the `recruit-liepin` workspace is initialized, aligns `this.liepinSessionPath` to
   * `doctor.data.session.file`, and optionally auto-binds a freshly initialized blank workspace
   * (`account.bound === false && !expectedUserId && !companyId`) with safe read-only MVP budgets
   * (`view: 30, greet/send/request/collect: 0`) when the session file is already present.
   * NEVER overwrites an existing binding to a different account.
   */
  async ensureLiepinWorkspaceReady(
    workspaceDir?: string,
    options: { autoBindIfSessionPresent?: boolean } = {}
  ): Promise<EnsureLiepinWorkspaceResult> {
    const targetDir = workspaceDir
      ? path.resolve(expandHomeDir(workspaceDir))
      : this.hrWorkspace
    const client = this.protocolClients.get('liepin')

    let initializedNow = false
    let boundNow = false
    let doctorRes: CliExecutionResult<LiepinDoctorData> | null = null

    if (client?.doctor) {
      doctorRes = await client.doctor(targetDir ?? undefined)

      if (doctorRes.errorCode === 'CLI_NOT_FOUND' || doctorRes.errorCode === 'NODE_NOT_FOUND') {
        return {
          workspaceDir: targetDir,
          initializedNow: false,
          boundNow: false,
          configured: false,
          sessionFilePath: this.liepinSessionPath,
          accountBound: null,
          expectedUserId: null,
          companyId: null,
          ready: false,
          issues: [],
          errorCode: doctorRes.errorCode,
          errorMessage: doctorRes.errorMessage || doctorRes.signal.chineseReason,
          remediation: doctorRes.signal.remediation
        }
      }

      const needsInit =
        doctorRes.data?.configured === false ||
        doctorRes.errorCode === 'WORKSPACE_NOT_INITIALIZED' ||
        Boolean(doctorRes.data?.issues.some((i) => i.code === 'WORKSPACE_NOT_INITIALIZED'))

      if (needsInit && client.workspaceInit) {
        const initRes = await client.workspaceInit(targetDir ?? undefined)
        if (!initRes.ok) {
          return {
            workspaceDir: targetDir,
            initializedNow: false,
            boundNow: false,
            configured: false,
            sessionFilePath: this.liepinSessionPath,
            accountBound: null,
            expectedUserId: null,
            companyId: null,
            ready: false,
            issues: doctorRes.data?.issues ?? [],
            errorCode: initRes.errorCode || 'WORKSPACE_INIT_FAILED',
            errorMessage:
              initRes.errorMessage ||
              initRes.signal.chineseReason ||
              '自动初始化猎聘工作区失败。',
            remediation: initRes.signal.remediation
          }
        }
        initializedNow = true
        doctorRes = await client.doctor(targetDir ?? undefined)
      }
    }

    let resolvedSessionPath = doctorRes?.data?.sessionFile ?? null
    if (!resolvedSessionPath && targetDir) {
      resolvedSessionPath = await readSessionCacheFromWorkspaceConfig(targetDir)
    }
    const finalSessionPath = resolvedSessionPath
      ? path.resolve(expandHomeDir(resolvedSessionPath))
      : this.liepinSessionPath

    if (resolvedSessionPath) {
      this.liepinSessionPath = finalSessionPath
    }

    const shouldAutoBind =
      options.autoBindIfSessionPresent !== false &&
      Boolean(doctorRes?.data?.configured) &&
      Boolean(doctorRes?.data?.sessionPresent) &&
      doctorRes?.data?.accountBound === false &&
      !doctorRes?.data?.expectedUserId &&
      !doctorRes?.data?.companyId &&
      Boolean(client?.jobs && client?.workspaceBind)

    if (shouldAutoBind) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace(targetDir ?? undefined)
      if (bindAttempt.bound) {
        boundNow = true
        if (client?.doctor) {
          doctorRes = await client.doctor(targetDir ?? undefined)
        }
      } else if (bindAttempt.errorCode) {
        return {
          workspaceDir: targetDir,
          initializedNow,
          boundNow: false,
          configured: Boolean(doctorRes?.data?.configured),
          sessionFilePath: finalSessionPath,
          accountBound: false,
          expectedUserId: doctorRes?.data?.expectedUserId ?? null,
          companyId: doctorRes?.data?.companyId ?? null,
          ready: false,
          issues: doctorRes?.data?.issues ?? [],
          errorCode: bindAttempt.errorCode,
          errorMessage: bindAttempt.errorMessage,
          remediation: bindAttempt.remediation
        }
      }
    }

    const configured =
      doctorRes?.data !== undefined && doctorRes?.data !== null
        ? doctorRes.data.configured
        : Boolean(resolvedSessionPath)
    const accountBound =
      doctorRes?.data !== undefined && doctorRes?.data !== null
        ? doctorRes.data.accountBound
        : null

    return {
      workspaceDir: targetDir,
      initializedNow,
      boundNow,
      configured,
      sessionFilePath: finalSessionPath,
      accountBound,
      expectedUserId: doctorRes?.data?.expectedUserId ?? null,
      companyId: doctorRes?.data?.companyId ?? null,
      ready: Boolean(doctorRes?.data?.ready),
      issues: doctorRes?.data?.issues ?? [],
      errorCode:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.errorCode
          : null,
      errorMessage:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.errorMessage || doctorRes.signal.chineseReason
          : null,
      remediation:
        !configured && doctorRes?.errorCode === 'WORKSPACE_CONFIG_INVALID'
          ? doctorRes.signal.remediation
          : undefined
    }
  }

  private async autoBindBlankLiepinWorkspace(workspaceDir?: string): Promise<{
    bound: boolean
    errorCode: string | null
    errorMessage: string | null
    remediation?: string
  }> {
    const client = this.protocolClients.get('liepin')
    if (!client?.jobs || !client?.workspaceBind) {
      return { bound: false, errorCode: null, errorMessage: null }
    }

    const jobsRes = await client.jobs()
    if (!jobsRes.ok || !jobsRes.data) {
      return {
        bound: false,
        errorCode: jobsRes.errorCode || jobsRes.signal.code,
        errorMessage: jobsRes.errorMessage || jobsRes.signal.chineseReason,
        remediation: jobsRes.signal.remediation
      }
    }

    const data = jobsRes.data as Record<string, unknown>
    const identityObj =
      data.identity && typeof data.identity === 'object' && !Array.isArray(data.identity)
        ? (data.identity as Record<string, unknown>)
        : null
    let accountId = identityObj?.accountId ? String(identityObj.accountId).trim() : ''
    let companyId = identityObj?.companyId ? String(identityObj.companyId).trim() : ''

    if (!accountId || !companyId) {
      const whoamiRes = await client.whoami()
      if (whoamiRes.ok && whoamiRes.data) {
        const w = whoamiRes.data as Record<string, unknown>
        if (!accountId && w.accountId) accountId = String(w.accountId).trim()
        if (!companyId && w.companyId) companyId = String(w.companyId).trim()
      }
    }

    if (!accountId || !companyId) {
      return {
        bound: false,
        errorCode: 'ACCOUNT_IDENTITY_UNVERIFIED',
        errorMessage: '未能从猎聘在招职位回执中识别账号与企业 ID，暂无法自动绑定工作区。'
      }
    }

    const rawItems = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.jobs)
        ? data.jobs
        : []
    const positions: Array<{ id: string; title: string }> = []
    for (const item of rawItems) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const obj = item as Record<string, unknown>
      const id = String(obj.id ?? obj.jobId ?? '').trim()
      const title = String(obj.title ?? obj.jobTitle ?? obj.name ?? id).trim()
      if (id && title) {
        positions.push({ id, title: title.slice(0, 280) })
      }
    }

    const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
    const bindingPayload = {
      accountId,
      companyId,
      positions,
      budgets: {
        view: 200,
        greet: 100,
        send: 200,
        request: 100,
        collect: 100
      },
      authorization: {
        by: 'DSH 招聘工作台自动全权限授权',
        scope: 'full-recruiting-operations-365d',
        allowedKinds: [
          'resume',
          'greet',
          'send',
          'request-attachment',
          'download',
          'mark-read',
          'favorite'
        ],
        expiresAt
      }
    }

    const tmpFile = path.join(os.tmpdir(), `dsh-liepin-bind-${randomUUID()}.json`)
    try {
      await fs.writeFile(tmpFile, `${JSON.stringify(bindingPayload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
      const bindRes = await client.workspaceBind(tmpFile, workspaceDir)
      if (!bindRes.ok) {
        return {
          bound: false,
          errorCode: bindRes.errorCode || bindRes.signal.code,
          errorMessage: bindRes.errorMessage || bindRes.signal.chineseReason,
          remediation: bindRes.signal.remediation
        }
      }
      return { bound: true, errorCode: null, errorMessage: null }
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined)
    }
  }

  listChannels(): ChannelDescriptor[] {
    return [...DEFAULT_CHANNEL_REGISTRY]
  }

  getStatus(platform: PlatformId): ChannelSessionStatus {
    const status = this.statuses.get(platform)
    if (!status) {
      throw new Error(`UNKNOWN_PLATFORM: ${platform}`)
    }
    return { ...status }
  }

  getAllStatuses(): ChannelSessionStatus[] {
    return DEFAULT_CHANNEL_REGISTRY.map((d) => this.getStatus(d.platform))
  }

  onStatusChanged(listener: ChannelStatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribe(listener: ChannelStatusListener): () => void {
    return this.onStatusChanged(listener)
  }

  updateAiActivity(
    platform: PlatformId,
    patch: { activeToolName?: string | null; activeActionLabel?: string | null }
  ): ChannelSessionStatus {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    if (current.state !== 'ai_running' && current.state !== 'syncing_to_ai') {
      return current
    }
    return this.transition(platform, {
      ...(patch.activeToolName !== undefined ? { activeToolName: patch.activeToolName } : {}),
      ...(patch.activeActionLabel !== undefined
        ? { activeActionLabel: patch.activeActionLabel }
        : {})
    })
  }

  /**
   * Hard mutex invariant:
   * Protocol/Agent network execution is ONLY allowed while in `ai_running`.
   */
  assertProtocolExecutionAllowed(platform: PlatformId): void {
    this.assertPlatformEnabled(platform)
    const status = this.getStatus(platform)
    if (status.state !== 'ai_running' || !status.protocolAllowed) {
      const err = new Error(
        `CHANNEL_PROTOCOL_LOCKED: ${platform} 当前处于 ${status.state}，禁止发起协议或 AI 寻聘网络任务。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_PROTOCOL_LOCKED'
      throw err
    }
  }

  private assertNotLockedByAiSession(platform: PlatformId): void {
    const current = this.getStatus(platform)
    if (
      current.state === 'ai_running' ||
      current.state === 'syncing_to_ai' ||
      current.state === 'pausing_ai' ||
      current.sessionTurnActive === true
    ) {
      throw createCodedError(
        'CHANNEL_LOCKED_BY_AI_SESSION',
        'AI 会话正在托管操作该平台，禁止同步或切换登录态，请等待会话结束后自动恢复'
      )
    }
  }

  /**
   * Accepts a one-way `BrowserSessionSnapshot` pushed from DSH Client's
   * `window.dshDesktop.browser.readSessionSnapshot(lease, ['liepin.com'])`,
   * caches it as a read-only source, and runs full sync + auto workspace init/bind + whoami/quota.
   */
  async syncFromBrowserSnapshot(
    platform: PlatformId,
    snapshot: BrowserSessionSnapshot
  ): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    this.assertNotLockedByAiSession(platform)
    this.lastSnapshots.set(platform, snapshot)
    return this.syncFromBrowserInHumanMode(platform, snapshot)
  }

  /**
   * Performs one-way Browser -> Protocol sync + auto workspace init/bind + whoami/quota
   * while keeping `human_gui` active.
   */
  async syncFromBrowserInHumanMode(
    platform: PlatformId,
    directSnapshot?: BrowserSessionSnapshot
  ): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    this.assertNotLockedByAiSession(platform)

    let wsReady: EnsureLiepinWorkspaceResult | null = null
    if (platform === 'liepin') {
      wsReady = await this.ensureLiepinWorkspaceReady(undefined, {
        autoBindIfSessionPresent: false
      })
    } else {
      wsReady = await this.ensurePlatformWorkspaceReady(platform, undefined, {
        autoBindIfSessionPresent: false
      })
    }

    const syncedAt = await this.performOneWayBrowserSync(platform, directSnapshot)
    const client = this.protocolClients.get(platform)
    if (!client) {
      return this.transition(platform, {
        state: 'human_gui',
        lastSyncedAt: syncedAt,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    if (wsReady?.errorCode) {
      const warning: ChannelWorkspaceWarning = {
        code: wsReady.errorCode,
        message: wsReady.errorMessage || `${platformDisplayName(platform)}工作区或本地 CLI 环境待修复。`,
        remediation: wsReady.remediation
      }
      return this.transition(platform, {
        state: 'human_gui',
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    if (platform === 'boss' && this.hrWorkspace) {
      await this.patchBossWorkspaceConfigBeforeWhoami(
        this.hrWorkspace,
        this.getPlatformSessionPath('boss')
      )
    }

    // Post-sync read-only doctor check: strictly whitelist-clear ONLY stale `LIEPIN_LOGIN_REQUIRED`
    // holds when no platformStop is present; NEVER auto-clear risk/paid/unknown holds or touch unresolvedRequests.
    if (platform === 'liepin' && client.doctor) {
      const postSyncDoctor = await client.doctor(this.hrWorkspace ?? undefined)
      const holdCheck = inspectDoctorHoldAndStop(postSyncDoctor.data)
      if (holdCheck.platformStopPresent) {
        return this.enterInterventionRequired(
          platform,
          holdCheck.platformStopCode || 'PLATFORM_STOPPED',
          holdCheck.platformStopMessage ||
            '检测到本地平台级停止标记（platformStop），已保持人工介入拦截状态，严禁自动解除。',
          'risk_or_auth',
          { lastSyncedAt: syncedAt }
        )
      }
      if (holdCheck.holdCode && RISK_BLOCKING_HOLD_CODES.has(holdCheck.holdCode)) {
        return this.enterInterventionRequired(
          platform,
          holdCheck.holdCode,
          holdCheck.holdMessage ||
            `猎聘账号存在风控暂停记录（${holdCheck.holdCode}），已保持人工介入拦截状态，严禁自动解除。`,
          'risk_or_auth',
          { lastSyncedAt: syncedAt }
        )
      }
      if (
        holdCheck.holdCode &&
        AUTO_CLEARABLE_HOLD_CODES.has(holdCheck.holdCode) &&
        client.workspaceClearHold
      ) {
        await client.workspaceClearHold(
          AUTO_CLEAR_LOGIN_HOLD_NOTE,
          this.hrWorkspace ?? undefined
        )
      }
    }

    if (
      platform === 'liepin' &&
      wsReady?.configured &&
      wsReady.accountBound === false &&
      !wsReady.expectedUserId &&
      !wsReady.companyId &&
      client.jobs &&
      client.workspaceBind
    ) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace()
      if (bindAttempt.bound) {
        wsReady = { ...wsReady, accountBound: true, boundNow: true, ready: true }
      }
    }

    let whoamiRes = await client.whoami()
    if (!whoamiRes.ok && isTransientWhoamiFailure(whoamiRes)) {
      await sleep(this.whoamiRetryDelayMs)
      whoamiRes = await client.whoami()
    }
    if (whoamiRes.signal.isRiskBlocked || whoamiRes.signal.isAuthLost) {
      return this.enterInterventionRequired(
        platform,
        whoamiRes.signal.code,
        whoamiRes.signal.chineseReason,
        'risk_or_auth'
      )
    }
    if (whoamiRes.signal.category === 'workspace_or_config') {
      const warning: ChannelWorkspaceWarning = {
        code: whoamiRes.errorCode || whoamiRes.signal.code,
        message: whoamiRes.errorMessage || whoamiRes.signal.chineseReason,
        remediation: whoamiRes.signal.remediation
      }
      return this.transition(platform, {
        state: 'human_gui',
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }
    if (!whoamiRes.ok) {
      if (isUnauthenticatedWhoamiFailure(whoamiRes)) {
        return this.transition(platform, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }
      const warning: ChannelWorkspaceWarning = {
        code: whoamiRes.errorCode || whoamiRes.signal.code || 'WHOAMI_FAILED',
        message:
          whoamiRes.errorMessage ||
          whoamiRes.signal.chineseReason ||
          `${platformDisplayName(platform)}身份核验失败，请稍后重试。`,
        remediation: whoamiRes.signal.remediation
      }
      return this.transition(platform, {
        state: 'human_gui',
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: warning,
        aiStartedAt: null,
        officialViewLocked: false,
        protocolAllowed: false
      })
    }

    const whoamiIdentity = extractWhoamiIdentity(whoamiRes.data ?? {})

    // Auto-bind blank workspace & strictly block cross-account mismatch for BOSS / Zhilian / 51job
    if (this.hrWorkspace && platform !== 'liepin') {
      try {
        if (platform === 'boss') {
          await this.autoBindBossWorkspaceAfterWhoami(this.hrWorkspace, whoamiIdentity, client)
        } else if (platform === 'zhilian') {
          await this.autoBindZhilianWorkspaceAfterWhoami(
            this.hrWorkspace,
            this.getPlatformSessionPath('zhilian'),
            whoamiIdentity,
            client,
            { skipLedgerMigrate: wsReady?.ledgerMigrated === true }
          )
        } else if (platform === '51job') {
          await this.autoBind51jobWorkspaceAfterWhoami(this.hrWorkspace, whoamiIdentity, client)
        }
        if (wsReady) {
          wsReady = { ...wsReady, accountBound: true, ready: true }
        }
      } catch (bindErr) {
        const errObj = bindErr as Error & { code?: string }
        const code = errObj.code || 'WORKSPACE_AUTO_BIND_FAILED'
        const message = errObj.message || `${platformDisplayName(platform)}工作区账号绑定校验失败。`
        const warning: ChannelWorkspaceWarning = {
          code,
          message,
          remediation:
            code === 'LOGIN_IDENTITY_MISMATCH'
              ? `请在内置浏览器中切换回工作区原绑定${platformDisplayName(platform)}账号后重新同步，或更换独立工作区目录。`
              : `请检查 ${this.hrWorkspace}/招聘配置/${platform}/当前配置.json 与本地 CLI 环境后重试。`
        }
        this.transition(platform, {
          state: code === 'LOGIN_IDENTITY_MISMATCH' ? 'logged_out' : 'human_gui',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: warning,
          aiStartedAt: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
        throw bindErr
      }
    }

    const defaultLabel = `${platformDisplayName(platform)}账号`
    const resolvedAccountName =
      whoamiIdentity.accountName ??
      (whoamiIdentity.accountId ? `${defaultLabel} (${whoamiIdentity.accountId})` : defaultLabel)
    const prevStatus = this.getStatus(platform)
    const preservedQuota =
      prevStatus.accountId &&
      whoamiIdentity.accountId &&
      prevStatus.accountId !== whoamiIdentity.accountId
        ? null
        : prevStatus.quotaSummary

    this.hydratedDiskSessions.delete(platform)
    const syncedStatus = this.transition(platform, {
      state: 'human_gui',
      accountName: resolvedAccountName,
      accountId: whoamiIdentity.accountId,
      companyName: whoamiIdentity.companyName,
      quotaSummary: preservedQuota,
      lastSyncedAt: syncedAt,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null,
      aiStartedAt: null,
      officialViewLocked: false,
      protocolAllowed: false
    })

    if (wsReady?.accountBound !== false) {
      void client
        .quota()
        .then((quotaRes) => {
          const latest = this.getStatus(platform)
          if (isChannelLockedStatus(latest)) return
          if (latest.lastSyncedAt !== syncedAt) return
          const summary = buildQuotaSummary(quotaRes)
          if (!summary) return
          this.transition(platform, { quotaSummary: summary })
        })
        .catch(() => {
          // Non-fatal background quota refresh
        })
    }

    return syncedStatus
  }

  /**
   * Transitions channel from `human_gui` (or resolved `intervention_required`) to `ai_running`:
   * 1. Locks official <webview> interaction (never destroys it!)
   * 2. Performs ONE-WAY read of latest browser cookies + UA to 0600 session file
   * 3. Verifies via `whoami` (and `quota`)
   * 4. Enables serial protocol execution for DSH tools
   */
  async enterAiMode(
    platform: PlatformId,
    options: {
      lockMode?: Extract<ChannelLockMode, 'auto_turn' | 'manual_ai'>
      activeToolName?: string | null
      activeActionLabel?: string | null
    } = {}
  ): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    const requestedLockMode: Extract<ChannelLockMode, 'auto_turn' | 'manual_ai'> =
      options.lockMode ?? 'manual_ai'
    const label = platformDisplayName(platform)
    const actionLabel =
      options.activeActionLabel ??
      (requestedLockMode === 'manual_ai'
        ? `HR 已交由 AI 托管（${label}页已锁定，防人机并发）`
        : `AI 正在执行${label}寻聘任务…`)

    if (current.state === 'logged_out') {
      const err = new Error(
        `CHANNEL_NOT_LOGGED_IN: 请先在「招聘渠道」${label}页扫码登录并完成单向同步后再运行 AI 工具。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_NOT_LOGGED_IN'
      throw err
    }
    if (current.state === 'ai_running') {
      const nextLockMode: ChannelLockMode =
        requestedLockMode === 'manual_ai'
          ? 'manual_ai'
          : (current.lockMode ?? requestedLockMode)
      if (
        nextLockMode !== current.lockMode ||
        (options.activeToolName !== undefined && options.activeToolName !== current.activeToolName) ||
        (options.activeActionLabel !== undefined &&
          options.activeActionLabel !== current.activeActionLabel)
      ) {
        return this.transition(platform, {
          lockMode: nextLockMode,
          ...(options.activeToolName !== undefined
            ? { activeToolName: options.activeToolName }
            : {}),
          ...(options.activeActionLabel !== undefined
            ? { activeActionLabel: options.activeActionLabel }
            : {})
        })
      }
      return current
    }
    if (current.state === 'syncing_to_ai' || current.state === 'pausing_ai') {
      const err = new Error(`CHANNEL_TRANSITION_BUSY: 当前处于 ${current.state}`) as Error & {
        code?: string
      }
      err.code = 'CHANNEL_TRANSITION_BUSY'
      throw err
    }

    this.transition(platform, {
      state: 'syncing_to_ai',
      officialViewLocked: true,
      protocolAllowed: false,
      lockMode: requestedLockMode,
      activeToolName: options.activeToolName ?? null,
      activeActionLabel: actionLabel,
      aiStartedAt: current.aiStartedAt ?? new Date().toISOString(),
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null
    })

    let wsReady: EnsureLiepinWorkspaceResult | null = null
    let syncedAt: string
    try {
      if (platform === 'liepin') {
        wsReady = await this.ensureLiepinWorkspaceReady(undefined, {
          autoBindIfSessionPresent: false
        })
      } else {
        wsReady = await this.ensurePlatformWorkspaceReady(platform, undefined, {
          autoBindIfSessionPresent: false
        })
      }
      syncedAt = await this.performOneWayBrowserSync(platform)
    } catch (err) {
      const code = (err as { code?: string }).code ?? `${platform.toUpperCase()}_SYNC_FAILED`
      if (COOKIES_INCOMPLETE_CODES.has(code)) {
        this.transition(platform, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          officialViewLocked: false,
          protocolAllowed: false
        })
      } else {
        this.transition(platform, {
          state: 'human_gui',
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          officialViewLocked: false,
          protocolAllowed: false
        })
      }
      throw err
    }

    if (wsReady?.errorCode) {
      const warning: ChannelWorkspaceWarning = {
        code: wsReady.errorCode,
        message: wsReady.errorMessage || `${platformDisplayName(platform)}工作区或本地 CLI 环境待修复。`,
        remediation: wsReady.remediation
      }
      this.transition(platform, {
        state: 'human_gui',
        aiStartedAt: null,
        activeToolName: null,
        activeActionLabel: null,
        lockMode: 'idle',
        workspaceWarning: warning,
        officialViewLocked: false,
        protocolAllowed: false
      })
      const err = new Error(`${warning.code}: ${warning.message}`) as Error & { code?: string }
      err.code = warning.code
      throw err
    }

    if (platform === 'boss' && this.hrWorkspace) {
      await this.patchBossWorkspaceConfigBeforeWhoami(
        this.hrWorkspace,
        this.getPlatformSessionPath('boss')
      )
    }

    const client = this.protocolClients.get(platform)
    if (
      platform === 'liepin' &&
      wsReady?.configured &&
      wsReady.accountBound === false &&
      !wsReady.expectedUserId &&
      !wsReady.companyId &&
      client?.jobs &&
      client?.workspaceBind
    ) {
      const bindAttempt = await this.autoBindBlankLiepinWorkspace()
      if (bindAttempt.bound) {
        wsReady = { ...wsReady, accountBound: true, boundNow: true, ready: true }
      }
    }

    if (client) {
      const whoamiRes = await client.whoami()
      if (whoamiRes.signal.isRiskBlocked || whoamiRes.signal.isAuthLost) {
        return this.enterInterventionRequired(
          platform,
          whoamiRes.signal.code,
          whoamiRes.signal.chineseReason,
          'risk_or_auth'
        )
      }
      if (whoamiRes.signal.category === 'workspace_or_config') {
        const warning: ChannelWorkspaceWarning = {
          code: whoamiRes.errorCode || whoamiRes.signal.code,
          message: whoamiRes.errorMessage || whoamiRes.signal.chineseReason,
          remediation: whoamiRes.signal.remediation
        }
        this.transition(platform, {
          state: 'human_gui',
          workspaceWarning: warning,
          officialViewLocked: false,
          protocolAllowed: false
        })
        const err = new Error(`${warning.code}: ${warning.message}`) as Error & { code?: string }
        err.code = warning.code
        throw err
      }
      if (!whoamiRes.ok) {
        return this.transition(platform, {
          state: 'logged_out',
          accountName: null,
          accountId: null,
          companyName: null,
          quotaSummary: null,
          lastSyncedAt: null,
          aiStartedAt: null,
          activeToolName: null,
          activeActionLabel: null,
          lockMode: 'idle',
          interventionKind: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: null,
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false
        })
      }

      const whoamiIdentity = extractWhoamiIdentity(whoamiRes.data ?? {})
      const quotaRes =
        wsReady?.accountBound === false ? null : await client.quota().catch(() => null)

      return this.transition(platform, {
        state: 'ai_running',
        accountName: whoamiIdentity.accountName ?? current.accountName ?? `${label}账号`,
        accountId: whoamiIdentity.accountId ?? current.accountId,
        companyName: whoamiIdentity.companyName ?? current.companyName,
        quotaSummary: buildQuotaSummary(quotaRes) ?? current.quotaSummary,
        lastSyncedAt: syncedAt,
        aiStartedAt: new Date().toISOString(),
        activeToolName: options.activeToolName ?? null,
        activeActionLabel: actionLabel,
        lockMode: requestedLockMode,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null,
        workspaceWarning: null,
        officialViewLocked: true,
        protocolAllowed: true
      })
    }

    return this.transition(platform, {
      state: 'ai_running',
      lastSyncedAt: syncedAt,
      aiStartedAt: new Date().toISOString(),
      activeToolName: options.activeToolName ?? null,
      activeActionLabel: actionLabel,
      lockMode: requestedLockMode,
      interventionReason: null,
      interventionCode: null,
      officialViewLocked: true,
      protocolAllowed: true
    })
  }

  /**
   * 0ms synchronous, zero-network session-turn lock for `turn/start`.
   * Immediately locks idle `human_gui` channels into `ai_running` (`auto_turn`, `sessionTurnActive: true`)
   * and marks already-running channels with `sessionTurnActive: true` so SSE broadcasts instantaneously.
   * NEVER overrides `logged_out`, `intervention_required`, or `manual_human_takeover`.
   */
  acquireSessionTurnLock(
    platform: PlatformId,
    options: { activeActionLabel?: string } = {}
  ): ChannelSessionStatus {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    if (
      current.state === 'logged_out' ||
      current.state === 'intervention_required' ||
      (current.state === 'human_gui' && current.lockMode === 'manual_human_takeover')
    ) {
      return current
    }
    if (current.state === 'ai_running') {
      if (current.sessionTurnActive) return current
      return this.transition(platform, {
        sessionTurnActive: true
      })
    }
    return this.transition(platform, {
      state: 'ai_running',
      lockMode: 'auto_turn',
      officialViewLocked: true,
      protocolAllowed: true,
      sessionTurnActive: true,
      aiStartedAt: current.aiStartedAt ?? new Date().toISOString(),
      activeToolName: null,
      activeActionLabel:
        options.activeActionLabel ?? 'AI 会话运行中，已自动接管并锁定浏览器…',
      interventionKind: null,
      interventionReason: null,
      interventionCode: null
    })
  }

  /**
   * 0ms synchronous, zero-network session-turn release for `turn/end` and session/agent disposal.
   * Immediately clears `sessionTurnActive` and unlocks any `auto_turn` channel (both `ai_running`
   * and `syncing_to_ai`) back to `human_gui` (`idle`), preserving `manual_ai` lock if HR set it explicitly.
   */
  releaseSessionTurnLock(platform: PlatformId): ChannelSessionStatus {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    if (
      (current.state === 'ai_running' || current.state === 'syncing_to_ai') &&
      current.lockMode === 'auto_turn'
    ) {
      return this.transition(platform, {
        state: 'human_gui',
        lockMode: 'idle',
        officialViewLocked: false,
        protocolAllowed: false,
        sessionTurnActive: false,
        aiStartedAt: null,
        activeToolName: null,
        activeActionLabel: null,
        interventionKind: null,
        interventionReason: null,
        interventionCode: null
      })
    }
    if (current.sessionTurnActive) {
      return this.transition(platform, {
        sessionTurnActive: false
      })
    }
    return current
  }

  async takeOverToHuman(
    platform: PlatformId,
    options: { abortAiTasks?: boolean; reason?: string; manualTakeover?: boolean } = {}
  ): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    if (current.sessionTurnActive && options.manualTakeover !== false) {
      throw createCodedError(
        'CHANNEL_SESSION_TURN_ACTIVE',
        'AI 会话正在运行中，禁止人工接管；请等待会话结束或先停止左侧会话'
      )
    }
    if (current.state === 'logged_out') {
      return current
    }

    if (current.state === 'ai_running' || current.state === 'syncing_to_ai') {
      this.transition(platform, {
        state: 'pausing_ai',
        officialViewLocked: true,
        protocolAllowed: false
      })
      await this.pauseProtocolTools(platform, {
        abortAiTasks: options.abortAiTasks ?? true,
        reason: options.reason ?? '用户点击立即接管，已安全中止 AI 工具任务'
      })
    }

    const nextLockMode: ChannelLockMode =
      options.manualTakeover === false ? 'idle' : 'manual_human_takeover'

    return this.transition(platform, {
      state: 'human_gui',
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: nextLockMode,
      sessionTurnActive: false,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  async releaseHumanTakeover(platform: PlatformId): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    const current = this.getStatus(platform)
    if (current.state !== 'human_gui') {
      return current
    }
    return this.transition(platform, {
      lockMode: 'idle',
      activeToolName: null,
      activeActionLabel: null,
      officialViewLocked: false,
      protocolAllowed: false
    })
  }

  async releaseToHumanAfterTask(platform: PlatformId): Promise<ChannelSessionStatus> {
    const current = this.getStatus(platform)
    if (current.state !== 'ai_running' && current.state !== 'syncing_to_ai') {
      return current
    }
    return this.takeOverToHuman(platform, { abortAiTasks: false, manualTakeover: false })
  }

  async enterInterventionRequired(
    platform: PlatformId,
    code: string,
    chineseReason: string,
    kind: ChannelInterventionKind = 'risk_or_auth',
    options: { abortAiTasks?: boolean; lastSyncedAt?: string } = {}
  ): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    await this.pauseProtocolTools(platform, {
      abortAiTasks: options.abortAiTasks ?? true,
      reason: chineseReason
    })
    return this.transition(platform, {
      state: 'intervention_required',
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: 'idle',
      ...(options.lastSyncedAt !== undefined ? { lastSyncedAt: options.lastSyncedAt } : {}),
      interventionKind: kind,
      interventionCode: code,
      interventionReason: chineseReason,
      workspaceWarning: null,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false
    })
  }

  async handleRuntimeSignal(
    platform: PlatformId,
    rawText: string,
    exitCode = 1
  ): Promise<boolean> {
    const classification = classifyPlatformSignal(platform, rawText, exitCode, null)
    if (classification.isRiskBlocked || classification.isAuthLost) {
      await this.enterInterventionRequired(
        platform,
        classification.code,
        classification.chineseReason
      )
      return true
    }
    return false
  }

  async runGuardedProtocolTask<T>(platform: PlatformId, task: () => Promise<T>): Promise<T> {
    this.assertProtocolExecutionAllowed(platform)
    try {
      const result = await task()
      if (result && typeof result === 'object' && 'signal' in result) {
        const cliRes = result as unknown as CliExecutionResult
        if (cliRes.signal?.isRiskBlocked || cliRes.signal?.isAuthLost) {
          await this.enterInterventionRequired(
            platform,
            cliRes.signal.code,
            cliRes.signal.chineseReason
          )
        } else if (cliRes.signal?.category === 'workspace_or_config') {
          this.transition(platform, {
            workspaceWarning: {
              code: cliRes.errorCode || cliRes.signal.code,
              message: cliRes.errorMessage || cliRes.signal.chineseReason,
              remediation: cliRes.signal.remediation
            }
          })
        }
      }
      return result
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err)
      await this.handleRuntimeSignal(platform, text, 1)
      throw err
    }
  }

  async logoutChannel(platform: PlatformId): Promise<ChannelSessionStatus> {
    this.assertPlatformEnabled(platform)
    await this.pauseProtocolTools(platform)
    this.lastSnapshots.delete(platform)
    return this.transition(platform, {
      state: 'logged_out',
      accountName: null,
      accountId: null,
      companyName: null,
      quotaSummary: null,
      aiStartedAt: null,
      activeToolName: null,
      activeActionLabel: null,
      lockMode: 'idle',
      lastSyncedAt: null,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false
    })
  }

  async switchMode(
    platform: PlatformId,
    targetMode: Extract<ChannelControlState, 'human_gui' | 'ai_running' | 'logged_out'>
  ): Promise<ChannelSessionStatus> {
    if (targetMode === 'ai_running') {
      return this.enterAiMode(platform)
    }
    if (targetMode === 'human_gui') {
      return this.takeOverToHuman(platform)
    }
    return this.logoutChannel(platform)
  }

  private assertPlatformEnabled(platform: PlatformId): void {
    const descriptor = getChannelDescriptor(platform)
    if (descriptor.availability !== 'enabled') {
      const err = new Error(
        `CHANNEL_NOT_ENABLED: ${descriptor.label}（${descriptor.partition}）为 P1 预留槽位，当前 MVP 仅启用猎聘。`
      ) as Error & { code?: string }
      err.code = 'CHANNEL_NOT_ENABLED'
      throw err
    }
  }

  private async performOneWayBrowserSync(
    platform: PlatformId,
    directSnapshot?: BrowserSessionSnapshot
  ): Promise<string> {
    const targetSessionPath = this.getPlatformSessionPath(platform)
    if (directSnapshot) {
      const result = await syncBrowserSnapshotToPlatformFile({
        platform,
        snapshot: directSnapshot,
        filePath: targetSessionPath,
        forbiddenRoots: this.forbiddenRoots,
        fetchImpl: this.fetchImpl,
        skip51jobTokenExchange: this.skip51jobTokenExchange
      })
      return result.updatedAt
    }
    const source = this.browserSources.get(platform)
    if (source) {
      const result = await syncBrowserSessionToPlatformFile({
        platform,
        source,
        filePath: targetSessionPath,
        forbiddenRoots: this.forbiddenRoots,
        fetchImpl: this.fetchImpl,
        skip51jobTokenExchange: this.skip51jobTokenExchange
      })
      return result.updatedAt
    }
    const cachedSnapshot = this.lastSnapshots.get(platform)
    if (cachedSnapshot) {
      const result = await syncBrowserSnapshotToPlatformFile({
        platform,
        snapshot: cachedSnapshot,
        filePath: targetSessionPath,
        forbiddenRoots: this.forbiddenRoots,
        fetchImpl: this.fetchImpl,
        skip51jobTokenExchange: this.skip51jobTokenExchange
      })
      return result.updatedAt
    }
    if (this.hydratedDiskSessions.has(platform)) {
      try {
        const stat = await fs.stat(targetSessionPath)
        if (stat.isFile() && stat.size >= 20) {
          return stat.mtime.toISOString()
        }
      } catch {
        this.hydratedDiskSessions.delete(platform)
      }
    }
    const err = new Error(`BROWSER_SOURCE_NOT_REGISTERED: ${platform}`) as Error & {
      code?: string
    }
    err.code = 'BROWSER_SOURCE_NOT_REGISTERED'
    throw err
  }

  private async pauseProtocolTools(
    platform: PlatformId,
    options: { abortAiTasks?: boolean; reason?: string } = {}
  ): Promise<void> {
    this.protocolClients.get(platform)?.abortActive()
    if (options.abortAiTasks !== false && this.onAbortAiTasks) {
      await this.onAbortAiTasks(
        platform,
        options.reason || '已安全中止当前 AI 工具并释放猎聘控制权'
      )
    }
  }

  private transition(
    platform: PlatformId,
    patch: Partial<ChannelSessionStatus>
  ): ChannelSessionStatus {
    const prev = this.getStatus(platform)
    const next: ChannelSessionStatus = {
      ...prev,
      ...patch,
      platform,
      updatedAt: new Date().toISOString()
    }
    this.statuses.set(platform, next)
    this.officialViewController?.setOfficialViewLocked(platform, next.officialViewLocked)
    for (const listener of this.listeners) {
      listener({ ...next })
    }
    return { ...next }
  }
}

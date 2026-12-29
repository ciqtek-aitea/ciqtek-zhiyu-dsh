import type { RoundHygieneSupervisor } from './round-hygiene-supervisor.js'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import path from 'node:path'
import type {
  AvailableJobOption,
  CandidateDecision,
  PlatformId,
  RecommendedJobOption
} from '../../shared/types.js'
import {
  executeZhiyuPush,
  jsonError,
  jsonOk,
  mapErrorToResponse,
  patchCandidateBodySchema,
  streamVerifiedAttachment,
  type HttpResponseLike
} from '../http-api.js'
import {
  MobileBridgeResponseCache,
  computePathsStatFingerprint,
  encodeHttpResponsePayload,
  projectMobileBatchesResponse,
  writeCompressedHttpResponse,
  type CachedHttpPayload
} from './mobile-bridge-perf.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import {
  redactRoleToolDiagnostics,
  type RoleToolApplicationDiagnostic
} from './role-tool-profile.js'
import type { ColdStartTurnWatchdog } from './cold-start-turn-guard.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import {
  buildConfiguredAccountsSnapshot,
  enrichCaptureBatchListWithAccounts
} from './configured-accounts-projector.js'
import type { ConfigStore } from './config-store.js'
import { JobPromptStore, normalizeJobTitleForMatch } from './job-prompt-store.js'
import type { JobPromptGenerator } from './job-prompt-generator.js'
import {
  createMobileJobPromptsHandler,
  type MobileJobPromptsHandler
} from './mobile-job-prompts-handler.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import {
  beisenPhoneReadbackBodySchema,
  zhiyuSyncResultsInputSchema
} from '../../shared/schemas.js'
import type { BeisenMavensPhoneService } from './beisen-mavens-phone-service.js'
import type { BeisenPhoneAutoPoller } from './beisen-phone-poller.js'
import { ZhiyuClientError, type ZhiyuClient } from './zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from './zhiyu-feedback-sync-service.js'
import { ZhiyuPushService } from './zhiyu-push-service.js'

const MAX_JSON_BODY_BYTES = 1024 * 1024 // 1MB
const BRIDGE_VERSION = 1 as const
const BRIDGE_FEATURES = [
  'calibration',
  'zhiyu_push',
  'pdf_stream',
  'beisen_phone_readback',
  'zhiyu_feedback',
  'job_prompts'
] as const

export interface RecruitingMobileBridgeDescriptor {
  version: 1
  port: number
  token: string
  pid: number
  updatedAt: string
}

export interface MobileCalibrationAuditEntry {
  ts: string
  action:
    | 'calibration_talent_pool'
    | 'calibration_round'
    | 'zhiyu_push'
    | 'beisen_phone_readback'
    | 'zhiyu_feedback_sync'
    | 'job_prompt_save'
    | 'job_prompt_finalize'
    | 'job_prompt_calibrate'
    | 'job_prompt_rollback'
  deviceId: string | null
  actorSub: string | null
  uid: string | null
  roundId: string | null
  resultCode: string
  batchId: string | null
  jobKey?: string | null
  version?: number | null
  isCrossJob?: boolean
}

export interface RecruitingMobileBridgeOptions {
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  zhiyuClient: ZhiyuClient
  coordinator?: ChannelSessionCoordinator
  zhiyuPushService?: ZhiyuPushService
  zhiyuFeedbackSyncService?: ZhiyuFeedbackSyncService
  jobPromptStore?: JobPromptStore
  jobPromptGenerator?: JobPromptGenerator
  beisenMavensPhoneService?: BeisenMavensPhoneService
  beisenPhonePoller?: BeisenPhoneAutoPoller
  roundHygieneSupervisor?: RoundHygieneSupervisor
  coldStartTurnWatchdog?: ColdStartTurnWatchdog
  getRoleToolDiagnostics?: () => readonly RoleToolApplicationDiagnostic[]
  workbenchDir?: string
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
}

function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function safeEqualToken(presented: string | undefined, expected: string | null): boolean {
  if (!presented || !expected) return false
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function readSingleHeader(req: IncomingMessage, key: string): string | null {
  const raw = req.headers[key]
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed ? trimmed.slice(0, 128) : null
  }
  if (Array.isArray(raw) && raw.length > 0) {
    const trimmed = String(raw[0] ?? '').trim()
    return trimmed ? trimmed.slice(0, 128) : null
  }
  return null
}

function parsePlatformHint(raw: string | undefined): PlatformId | undefined {
  if (raw === 'liepin' || raw === 'boss' || raw === 'zhilian' || raw === '51job') {
    return raw
  }
  return undefined
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  const body = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

async function readJsonBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      const err = new Error('请求体过大') as Error & { code: string }
      err.code = 'PAYLOAD_TOO_LARGE'
      throw err
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return undefined
  return JSON.parse(raw) as unknown
}

function writeHttpResponseLike(
  req: IncomingMessage,
  res: ServerResponse,
  response: HttpResponseLike | CachedHttpPayload
): Promise<void> {
  return writeCompressedHttpResponse(req, res, response)
}

function extractResponseErrorCode(response: HttpResponseLike): string {
  const body = response.body as { error?: { code?: string }; code?: string } | null
  return body?.error?.code || body?.code || `HTTP_${response.status}`
}

/**
 * Dedicated loopback-only (`127.0.0.1:0`) whitelisted HTTP bridge for the DSH Mobile Calibration Studio.
 *
 * Security invariants:
 * - Binds strictly to `127.0.0.1` with an ephemeral port and a fresh 256-bit random hex token on every start.
 * - Rejects non-loopback sockets and verifies `X-Recruiting-Internal-Token` using `timingSafeEqual`.
 * - Enforces a strict 8-route recruiting whitelist; all admin/channel/CLI/commission/relay endpoints return 404.
 * - Appends PII-free audit records to `0600 <workbenchDir>/mobile-calibration-audit.jsonl` for every write action.
 */
export class RecruitingMobileBridge {
  private readonly configStore: ConfigStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly captureBatchStore: CaptureBatchStore
  private readonly zhiyuClient: ZhiyuClient
  private readonly coordinator?: ChannelSessionCoordinator
  private readonly zhiyuPushService: ZhiyuPushService
  private readonly zhiyuFeedbackSyncService: ZhiyuFeedbackSyncService
  private readonly jobPromptStore: JobPromptStore
  private readonly jobPromptsHandler: MobileJobPromptsHandler
  private readonly beisenMavensPhoneService?: BeisenMavensPhoneService
  private readonly beisenPhonePoller?: BeisenPhoneAutoPoller
  private readonly roundHygieneSupervisor?: RoundHygieneSupervisor
  private readonly coldStartTurnWatchdog?: ColdStartTurnWatchdog
  private readonly getRoleToolDiagnostics?: () => readonly RoleToolApplicationDiagnostic[]
  private readonly explicitWorkbenchDir?: string
  private readonly logger?: RecruitingMobileBridgeOptions['logger']

  private server: Server | null = null
  private boundPort: number | null = null
  private token: string | null = null
  private exitHandlerRegistered = false
  private auditWriteQueue: Promise<void> = Promise.resolve()
  private batchesMutationEpoch = 0
  private readonly inFlightBatchesByKey = new Map<string, Promise<CachedHttpPayload>>()
  private readonly inFlightJobPromptsByKey = new Map<string, Promise<CachedHttpPayload>>()
  private readonly responseCache = new MobileBridgeResponseCache()

  private readonly handleProcessExit = (): void => {
    this.removeDescriptorIfOwnedSync()
  }

  constructor(options: RecruitingMobileBridgeOptions) {
    this.configStore = options.configStore
    this.talentPoolStore = options.talentPoolStore
    this.captureBatchStore = options.captureBatchStore
    this.zhiyuClient = options.zhiyuClient
    this.coordinator = options.coordinator
    this.zhiyuPushService =
      options.zhiyuPushService ??
      new ZhiyuPushService({
        configStore: options.configStore,
        talentPoolStore: options.talentPoolStore,
        captureBatchStore: options.captureBatchStore,
        zhiyuClient: options.zhiyuClient,
        coordinator: options.coordinator
      })
    this.zhiyuFeedbackSyncService =
      options.zhiyuFeedbackSyncService ??
      new ZhiyuFeedbackSyncService({
        configStore: options.configStore,
        talentPoolStore: options.talentPoolStore,
        zhiyuClient: options.zhiyuClient
      })
    this.jobPromptStore = options.jobPromptStore ?? new JobPromptStore({ configStore: options.configStore })
    this.jobPromptsHandler = createMobileJobPromptsHandler({
      configStore: this.configStore,
      jobPromptStore: this.jobPromptStore,
      captureBatchStore: this.captureBatchStore,
      zhiyuFeedbackSyncService: this.zhiyuFeedbackSyncService,
      coordinator: this.coordinator,
      jobPromptGenerator: options.jobPromptGenerator,
      getMutationEpoch: () => this.batchesMutationEpoch,
      bumpMutationEpoch: () => {
        this.batchesMutationEpoch += 1
        this.responseCache.clear()
      },
      appendRawAudit: (entry) => this.appendAuditEntry(entry),
      mapErrorToResponse,
      parseJsonBody: (req, res) => this.parseJsonBodyOrRespondError(req, res),
      parseFailedSentinel: PARSE_FAILED
    })
    this.beisenMavensPhoneService = options.beisenMavensPhoneService
    this.beisenPhonePoller = options.beisenPhonePoller
    this.roundHygieneSupervisor = options.roundHygieneSupervisor
    this.coldStartTurnWatchdog = options.coldStartTurnWatchdog
    this.getRoleToolDiagnostics = options.getRoleToolDiagnostics
    this.explicitWorkbenchDir = options.workbenchDir
    this.logger = options.logger
  }

  getWorkbenchDir(): string {
    return this.explicitWorkbenchDir ?? this.configStore.getWorkbenchDir()
  }

  getDescriptorPath(): string {
    return path.join(this.getWorkbenchDir(), 'recruiting-mobile.json')
  }

  getAuditLogPath(): string {
    return path.join(this.getWorkbenchDir(), 'mobile-calibration-audit.jsonl')
  }

  getPort(): number | null {
    return this.boundPort
  }

  getToken(): string | null {
    return this.token
  }

  getBaseUrl(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}` : null
  }

  isListening(): boolean {
    return Boolean(this.server?.listening && this.boundPort !== null && this.token)
  }

  async start(): Promise<RecruitingMobileBridgeDescriptor> {
    if (this.isListening() && this.boundPort !== null && this.token) {
      return {
        version: BRIDGE_VERSION,
        port: this.boundPort,
        token: this.token,
        pid: process.pid,
        updatedAt: new Date().toISOString()
      }
    }

    const token = randomBytes(32).toString('hex')
    const server = createServer((req, res) => {
      void this.handleRequest(req, res)
    })

    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind RecruitingMobileBridge to 127.0.0.1'))
          return
        }
        resolve(addr.port)
      })
    })

    server.unref()
    this.server = server
    this.boundPort = port
    this.token = token

    const descriptor: RecruitingMobileBridgeDescriptor = {
      version: BRIDGE_VERSION,
      port,
      token,
      pid: process.pid,
      updatedAt: new Date().toISOString()
    }

    await atomicWriteJson0600(this.getDescriptorPath(), descriptor)

    if (!this.exitHandlerRegistered) {
      process.once('exit', this.handleProcessExit)
      this.exitHandlerRegistered = true
    }

    this.logger?.info?.(
      `[recruiting-mobile-bridge] listening on 127.0.0.1:${port} (descriptor=${this.getDescriptorPath()})`
    )
    return descriptor
  }

  async close(): Promise<void> {
    if (this.exitHandlerRegistered) {
      process.off('exit', this.handleProcessExit)
      this.exitHandlerRegistered = false
    }

    const srv = this.server
    this.server = null

    if (srv) {
      await new Promise<void>((resolve) => {
        try {
          srv.closeAllConnections?.()
        } catch {
          // Ignore Node versions without closeAllConnections
        }
        srv.close(() => resolve())
      })
    }

    await this.auditWriteQueue.catch(() => undefined)
    await this.removeDescriptorIfOwned()
    this.boundPort = null
    this.token = null
  }

  private removeDescriptorIfOwnedSync(): void {
    const filePath = this.getDescriptorPath()
    try {
      const raw = fsSync.readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<RecruitingMobileBridgeDescriptor>
      if (parsed.pid !== process.pid) return
      if (this.token && parsed.token && parsed.token !== this.token) return
      fsSync.unlinkSync(filePath)
    } catch {
      // File already removed or unreadable
    }
  }

  private async removeDescriptorIfOwned(): Promise<void> {
    const filePath = this.getDescriptorPath()
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<RecruitingMobileBridgeDescriptor>
      if (parsed.pid !== process.pid) return
      if (this.token && parsed.token && parsed.token !== this.token) return
      await fs.unlink(filePath)
    } catch {
      // File already removed or unreadable
    }
  }

  private appendAuditEntry(entry: MobileCalibrationAuditEntry): Promise<void> {
    // Strict PII-free whitelist of fields: never persist name, resume text, notes, phone, email, or tokens.
    const sanitized: MobileCalibrationAuditEntry = {
      ts: entry.ts,
      action: entry.action,
      deviceId: entry.deviceId ? entry.deviceId.slice(0, 128) : null,
      actorSub: entry.actorSub ? entry.actorSub.slice(0, 128) : null,
      uid: entry.uid ? entry.uid.slice(0, 256) : null,
      roundId: entry.roundId ? entry.roundId.slice(0, 160) : null,
      resultCode: entry.resultCode.slice(0, 80),
      batchId: entry.batchId ? entry.batchId.slice(0, 160) : null,
      ...(entry.jobKey !== undefined ? { jobKey: entry.jobKey ? entry.jobKey.slice(0, 200) : null } : {}),
      ...(entry.version !== undefined ? { version: typeof entry.version === 'number' && Number.isFinite(entry.version) ? entry.version : null } : {}),
      ...(entry.isCrossJob !== undefined ? { isCrossJob: Boolean(entry.isCrossJob) } : {})
    }
    const line = `${JSON.stringify(sanitized)}\n`
    const filePath = this.getAuditLogPath()
    this.auditWriteQueue = this.auditWriteQueue
      .catch(() => undefined)
      .then(async () => {
        const dir = path.dirname(filePath)
        await fs.mkdir(dir, { recursive: true, mode: 0o700 })
        const handle = await fs.open(filePath, 'a', 0o600)
        try {
          await handle.writeFile(line, 'utf8')
        } finally {
          await handle.close()
        }
        if (process.platform !== 'win32') {
          await fs.chmod(filePath, 0o600).catch(() => undefined)
        }
      })
    return this.auditWriteQueue
  }

  private async computeBridgeCacheFingerprint(): Promise<string> {
    const statPaths: string[] = [
      this.captureBatchStore.getIndexFilePath(),
      this.talentPoolStore.getIndexFilePath(),
      this.jobPromptStore.getFilePath(),
      this.zhiyuFeedbackSyncService.getCachePath(),
      this.configStore.getConfigPath(),
      this.configStore.getRoundsDir(),
      this.configStore.getPushTransactionsDir()
    ]
    if (this.coordinator) {
      for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
        statPaths.push(this.coordinator.getSlotStateDir(`${plat}:default`))
      }
    }
    const statFp = await computePathsStatFingerprint(statPaths)
    return [
      `me=${this.batchesMutationEpoch}`,
      `bs=${this.captureBatchStore.getStateRevision()}`,
      `cs=${this.configStore.getMutationVersion()}`,
      `jp=${this.jobPromptStore.getMutationVersion()}`,
      `zy=${this.zhiyuFeedbackSyncService.getCacheUpdatedAt() ?? ''}`,
      statFp
    ].join('#')
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // 1. Strict loopback check
      if (!isLoopbackAddress(req.socket?.remoteAddress)) {
        await writeHttpResponseLike(
          req,
          res,
          jsonError(403, 'FORBIDDEN_NON_LOOPBACK', '仅允许本机回环地址访问移动校准子服务。')
        )
        return
      }

      // 2. Strict constant-time internal token check
      const presentedToken = readSingleHeader(req, 'x-recruiting-internal-token') ?? undefined
      if (!safeEqualToken(presentedToken, this.token)) {
        await writeHttpResponseLike(
          req,
          res,
          jsonError(401, 'UNAUTHORIZED_INTERNAL_TOKEN', '内部访问令牌无效或缺失。')
        )
        return
      }

      const method = (req.method || 'GET').toUpperCase()
      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const cleanPath = parsedUrl.pathname.replace(/\/+$/, '') || '/'
      const query: Record<string, string | undefined> = {}
      for (const [k, v] of parsedUrl.searchParams.entries()) {
        query[k] = v
      }

      const deviceId = readSingleHeader(req, 'x-recruiting-device-id')
      const actorSub = readSingleHeader(req, 'x-ciqtek-oneid-sub')

      if (method === 'PATCH' || method === 'POST' || method === 'PUT') {
        this.batchesMutationEpoch += 1
        this.responseCache.clear()
      }

      const action = /^\/recruiting-mobile\/(topic\/new|send|schedules\/run)$/.exec(cleanPath)?.[1]
      if (method === 'POST' && action && this.roundHygieneSupervisor) {
        const body = await readJsonBodyWithLimit(req, MAX_JSON_BODY_BYTES)
        if (!deviceId || !body || typeof body !== 'object' || Array.isArray(body)) {
          await writeHttpResponseLike(req, res, jsonError(400, 'INVALID_MOBILE_ACTION', '缺少设备或任务信息。'))
          return
        }
        const reply = await this.roundHygieneSupervisor.runMobileAction(action, body as Record<string, unknown>)
        await writeHttpResponseLike(req, res, jsonOk(reply))
        return
      }

      // Route 1: GET /recruiting-mobile/health
      if (method === 'GET' && cleanPath === '/recruiting-mobile/health') {
        const coldStartSummary = this.coldStartTurnWatchdog?.getDiagnosticsSummary()
        const hasColdStartSignal = Boolean(
          coldStartSummary &&
            (coldStartSummary.activePreStepTurns > 0 ||
              coldStartSummary.timedOutCount > 0 ||
              coldStartSummary.tccBlockedCount > 0 ||
              coldStartSummary.concurrentInitDeduplicatedCount > 0 ||
              coldStartSummary.suppressedDuplicateRetries > 0 ||
              coldStartSummary.recentIncidents.length > 0)
        )
        const redactedRoleTools = this.getRoleToolDiagnostics
          ? redactRoleToolDiagnostics(this.getRoleToolDiagnostics())
          : []
        const enableBeisen = this.configStore.getEnableBeisenSync()
        const features = [
          ...BRIDGE_FEATURES.filter((f) => enableBeisen || f !== 'beisen_phone_readback'),
          ...(this.roundHygieneSupervisor ? ['guarded_start'] : [])
        ]
        await writeHttpResponseLike(
          req,
          res,
          jsonOk({
            ok: true,
            bridgeVersion: BRIDGE_VERSION,
            features,
            disabledPlatforms: this.configStore.getDisabledPlatformsSync(),
            enabledPlatforms: this.configStore.getEnabledPlatformsSync(),
            tenant: {
              isExternalTenant: this.configStore.isExternalTenantSync(),
              brandName: this.configStore.getTenantBrandNameSync(),
              enableBeisen
            },
            ...(hasColdStartSignal && coldStartSummary ? { coldStartTurnGuard: coldStartSummary } : {}),
            ...(redactedRoleTools.length > 0 ? { roleToolDiagnostics: redactedRoleTools } : {})
          })
        )
        return
      }

      // Route 2: GET /recruiting-mobile/batches
      if (method === 'GET' && cleanPath === '/recruiting-mobile/batches') {
        const canonicalQueryKey = Object.entries(query)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v ?? ''}`)
          .join('&')
        const cacheKey = `batches::${canonicalQueryKey}`
        const fingerprint = await this.computeBridgeCacheFingerprint()
        const cachedPayload = this.responseCache.get(cacheKey, fingerprint)
        if (cachedPayload) {
          await writeHttpResponseLike(req, res, cachedPayload)
          return
        }

        const inflightKey = `${fingerprint}::${canonicalQueryKey}`
        let responsePromise = this.inFlightBatchesByKey.get(inflightKey)
        if (!responsePromise) {
          const epochBefore = this.batchesMutationEpoch
          const jpVerBefore = this.jobPromptStore.getMutationVersion()
          responsePromise = (async (): Promise<CachedHttpPayload> => {
            // Item #856: NEVER pass talentPoolStore to listAvailableJobs() here — avoids redundant 18.5MB index.json read!
            const [list, configuredAccounts, availableJobs] = await Promise.all([
              this.captureBatchStore.listCaptureBatches(),
              buildConfiguredAccountsSnapshot({
                configStore: this.configStore,
                coordinator: this.coordinator
              }),
              this.jobPromptStore
                .listAvailableJobs({ includeUnconfiguredOffline: false })
                .catch(() => [] as AvailableJobOption[])
            ])
            const zhiyuEnriched = await this.zhiyuFeedbackSyncService.enrichCaptureBatches(list)
            const enriched = enrichCaptureBatchListWithAccounts(zhiyuEnriched, configuredAccounts)
            const batchJobsForRec: string[] = []
            const seenBatchJob = new Set<string>()
            for (const b of enriched.batches) {
              if (b.jobTitle?.trim() && !seenBatchJob.has(b.jobTitle.trim())) {
                seenBatchJob.add(b.jobTitle.trim())
                batchJobsForRec.push(b.jobTitle.trim())
              }
              for (const c of b.candidates) {
                const jt =
                  c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed'
                    ? ''
                    : (c.jobTitle ?? '').trim()
                if (jt && !seenBatchJob.has(jt)) {
                  seenBatchJob.add(jt)
                  batchJobsForRec.push(jt)
                }
              }
            }
            const recommendedJobOptions = await this.buildRecommendedJobOptions(
              batchJobsForRec,
              availableJobs
            )
            const projected = projectMobileBatchesResponse(enriched, query, {
              configuredAccounts,
              recommendedJobOptions
            })
            const encoded = await encodeHttpResponsePayload(
              jsonOk({
                ok: true,
                data: projected
              })
            )
            if (
              this.batchesMutationEpoch === epochBefore &&
              this.jobPromptStore.getMutationVersion() === jpVerBefore
            ) {
              const fpAfter = await this.computeBridgeCacheFingerprint()
              this.responseCache.set(cacheKey, fpAfter, encoded)
            }
            return encoded
          })().finally(() => {
            if (this.inFlightBatchesByKey.get(inflightKey) === responsePromise) {
              this.inFlightBatchesByKey.delete(inflightKey)
            }
          })
          this.inFlightBatchesByKey.set(inflightKey, responsePromise)
        }
        await writeHttpResponseLike(req, res, await responsePromise)
        return
      }

      // Route 3: GET /recruiting-mobile/talent-pool
      if (method === 'GET' && cleanPath === '/recruiting-mobile/talent-pool') {
        if (query.sync === '1' || query.sync === 'true') {
          await this.talentPoolStore.hydrateFromLiepinLedgerAndRounds()
        }
        const decisionParam = query.decision
        const decision: 'all' | CandidateDecision =
          decisionParam === 'recommend' ||
          decisionParam === 'review' ||
          decisionParam === 'reject'
            ? decisionParam
            : 'all'
        const humanParam = (query.humanFilter ?? '').trim().toLowerCase()
        const humanFilter =
          humanParam === 'suitable' ||
          humanParam === 'unsuitable' ||
          humanParam === 'unreviewed'
            ? humanParam
            : 'all'
        const includeArchived =
          query.includeArchived === '1' || query.includeArchived === 'true'
        const platform = parsePlatformHint(query.platform) ?? 'all'
        const list = await this.talentPoolStore.listTalentPool({
          q: query.q,
          decision,
          humanFilter,
          foregroundOnly: !includeArchived,
          platform,
          accountId: query.accountId?.trim() || undefined,
          jobTitle: query.jobTitle,
          onlyWithOriginalResume:
            query.onlyWithOriginalResume === '1' || query.onlyWithOriginalResume === 'true',
          onlyWithAttachment:
            query.onlyWithAttachment === '1' || query.onlyWithAttachment === 'true'
        })
        const enriched = await this.zhiyuFeedbackSyncService.enrichTalentPoolList(list)
        await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: enriched }))
        return
      }

      // Route 5: GET /recruiting-mobile/talent-pool/:uid/attachment
      const attMatch = /^\/recruiting-mobile\/talent-pool\/([^/]+)\/attachment$/.exec(cleanPath)
      if (method === 'GET' && attMatch) {
        const uid = decodeURIComponent(attMatch[1]!)
        const platformHint = parsePlatformHint(query.platform)
        const accountIdHint = query.accountId?.trim() || undefined
        const resolved = await this.talentPoolStore.resolveArchivedAttachment(
          uid,
          platformHint,
          accountIdHint
        )
        if (!resolved) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(
              404,
              'ATTACHMENT_NOT_FOUND',
              '该候选人暂无已归档的本人附件原件（完整在线简历可在「在线简历」中查看）。'
            )
          )
          return
        }
        await streamVerifiedAttachment(req, res, resolved)
        return
      }

      // Route 6: PATCH /recruiting-mobile/talent-pool/:uid/calibration (roundId == null)
      const calMatch = /^\/recruiting-mobile\/talent-pool\/([^/]+)\/calibration$/.exec(cleanPath)
      if (method === 'PATCH' && calMatch) {
        const uid = decodeURIComponent(calMatch[1]!)
        const body = await this.parseJsonBodyOrRespondError(req, res)
        if (body === PARSE_FAILED) return
        try {
          const patch = patchCandidateBodySchema.parse(body)
          const updatedEntry = await this.talentPoolStore.updateCandidateCalibration(uid, {
            platform: patch.platform,
            accountId: patch.accountId,
            decision: patch.decision,
            draftReason: patch.draftReason,
            aiDecision: patch.aiDecision,
            humanVerdict: patch.humanVerdict,
            calibrationNote: patch.calibrationNote
          })
          if (!updatedEntry) {
            await this.appendAuditEntry({
              ts: new Date().toISOString(),
              action: 'calibration_talent_pool',
              deviceId,
              actorSub,
              uid,
              roundId: null,
              resultCode: 'TALENT_NOT_FOUND',
              batchId: patch.batchId ?? null
            })
            await writeHttpResponseLike(
              req,
              res,
              jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
            )
            return
          }
          const updatedBatch = await this.captureBatchStore
            .updateMemberReview({
              platform: patch.platform ?? updatedEntry.platform,
              accountId: patch.accountId ?? updatedEntry.accountId ?? null,
              roundId: updatedEntry.latestRoundId ?? null,
              uid: updatedEntry.uid,
              aliasUids: [
                uid,
                updatedEntry.uid,
                updatedEntry.candidateRef ?? '',
                updatedEntry.candidateId ?? '',
                updatedEntry.resumeId ?? ''
              ].filter((v) => v.length > 0),
              batchId: patch.batchId,
              decision: patch.decision,
              draftReason: patch.draftReason,
              aiDecision: patch.aiDecision,
              humanVerdict: patch.humanVerdict,
              calibrationNote: patch.calibrationNote
            })
            .catch(() => false)
          if (!updatedBatch) {
            this.captureBatchStore.notifyExternalChange(patch.platform ?? updatedEntry.platform)
          }
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'calibration_talent_pool',
            deviceId,
            actorSub,
            uid: updatedEntry.uid,
            roundId: updatedEntry.latestRoundId ?? null,
            resultCode: 'ok',
            batchId: patch.batchId ?? null
          })
          await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: updatedEntry }))
        } catch (err) {
          const mapped = mapErrorToResponse(err)
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'calibration_talent_pool',
            deviceId,
            actorSub,
            uid,
            roundId: null,
            resultCode: extractResponseErrorCode(mapped),
            batchId: null
          })
          await writeHttpResponseLike(req, res, mapped)
        }
        return
      }

      // Route 4: GET /recruiting-mobile/talent-pool/:uid
      const detailMatch = /^\/recruiting-mobile\/talent-pool\/([^/]+)$/.exec(cleanPath)
      if (method === 'GET' && detailMatch) {
        const uid = decodeURIComponent(detailMatch[1]!)
        const platformHint = parsePlatformHint(query.platform)
        const accountIdHint = query.accountId?.trim() || undefined
        const detail = await this.talentPoolStore.getTalentPoolCandidate(
          uid,
          platformHint,
          accountIdHint
        )
        if (!detail) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          )
          return
        }
        const enrichedDetail = await this.zhiyuFeedbackSyncService.enrichTalentPoolDetail(detail)
        await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: enrichedDetail }))
        return
      }

      // Route 7: PATCH /recruiting-mobile/rounds/:roundId/candidates/:uid
      const roundCandMatch =
        /^\/recruiting-mobile\/rounds\/([^/]+)\/candidates\/([^/]+)$/.exec(cleanPath)
      if (method === 'PATCH' && roundCandMatch) {
        const roundId = decodeURIComponent(roundCandMatch[1]!)
        const uid = decodeURIComponent(roundCandMatch[2]!)
        const body = await this.parseJsonBodyOrRespondError(req, res)
        if (body === PARSE_FAILED) return
        try {
          const patch = patchCandidateBodySchema.parse(body)
          const updatedRound = await this.configStore.updateCandidate(roundId, uid, {
            decision: patch.decision,
            draftReason: patch.draftReason,
            aiDecision: patch.aiDecision,
            humanVerdict: patch.humanVerdict,
            calibrationNote: patch.calibrationNote
          })
          const enrichedCandidates = await this.talentPoolStore.recordRoundEvaluations(updatedRound)
          const poolDetail = await this.talentPoolStore
            .getTalentPoolCandidate(uid, updatedRound.platform)
            .catch(() => null)
          const roundAliasUids = [
            uid,
            poolDetail?.profile.uid ?? '',
            poolDetail?.profile.candidateRef ?? '',
            poolDetail?.profile.candidateId ?? '',
            poolDetail?.profile.resumeId ?? ''
          ].filter((v) => v.length > 0)
          const updatedBatch = await this.captureBatchStore
            .updateMemberReview({
              platform: updatedRound.platform,
              roundId,
              uid,
              aliasUids: roundAliasUids,
              batchId: patch.batchId,
              decision: patch.decision,
              draftReason: patch.draftReason,
              aiDecision: patch.aiDecision,
              humanVerdict: patch.humanVerdict,
              calibrationNote: patch.calibrationNote
            })
            .catch(() => false)
          if (!updatedBatch) {
            this.captureBatchStore.notifyExternalChange(updatedRound.platform)
          }
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'calibration_round',
            deviceId,
            actorSub,
            uid,
            roundId,
            resultCode: 'ok',
            batchId: patch.batchId ?? null
          })
          await writeHttpResponseLike(
            req,
            res,
            jsonOk({
              ok: true,
              data: {
                ...updatedRound,
                candidates: enrichedCandidates
              }
            })
          )
        } catch (err) {
          const mapped = mapErrorToResponse(err)
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'calibration_round',
            deviceId,
            actorSub,
            uid,
            roundId,
            resultCode: extractResponseErrorCode(mapped),
            batchId: null
          })
          await writeHttpResponseLike(req, res, mapped)
        }
        return
      }

      // Route 8a: GET /recruiting-mobile/zhiyu/reviewers
      if (method === 'GET' && cleanPath === '/recruiting-mobile/zhiyu/reviewers') {
        const authStatus = await this.zhiyuClient.getAuthStatus(false)
        if (!authStatus.authenticated) {
          throw new ZhiyuClientError(
            'ZHIYU_AUTH_REQUIRED',
            authStatus.error || '电脑端尚未完成知遇设备码授权，请先在电脑 DSH 的「知遇」页授权。',
            { status: 401 }
          )
        }
        const q = (query.q ?? '').trim()
        const page = query.page ? Math.max(1, Number(query.page) || 1) : 1
        const { reviewers, source } =
          await this.zhiyuPushService.searchReviewersWithSourceForHttp(q, page)
        await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: { reviewers, source } }))
        return
      }

      // Route 8b: POST /recruiting-mobile/zhiyu/push
      if (method === 'POST' && cleanPath === '/recruiting-mobile/zhiyu/push') {
        const body = await this.parseJsonBodyOrRespondError(req, res)
        if (body === PARSE_FAILED) return
        const rawObj =
          body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : {}
        const rawRoundId = typeof rawObj.roundId === 'string' ? rawObj.roundId.trim() || null : null
        const rawUids = Array.isArray(rawObj.candidateUids)
          ? rawObj.candidateUids.filter((u): u is string => typeof u === 'string').join(',')
          : null
        try {
          const { result, resolvedRoundId, candidateUids } = await executeZhiyuPush(
            {
              configStore: this.configStore,
              talentPoolStore: this.talentPoolStore,
              captureBatchStore: this.captureBatchStore,
              zhiyuClient: this.zhiyuClient,
              zhiyuPushService: this.zhiyuPushService
            },
            body
          )
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'zhiyu_push',
            deviceId,
            actorSub,
            uid: candidateUids.join(','),
            roundId: resolvedRoundId,
            resultCode: 'ok',
            batchId: result.transaction.batchId,
            isCrossJob: Boolean(result.transaction.isCrossJob)
          })
          await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: result }))
        } catch (err) {
          const mapped = mapErrorToResponse(err)
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'zhiyu_push',
            deviceId,
            actorSub,
            uid: rawUids,
            roundId: rawRoundId,
            resultCode: extractResponseErrorCode(mapped),
            batchId: null
          })
          await writeHttpResponseLike(req, res, mapped)
        }
        return
      }

      // Route 8c: POST /recruiting-mobile/zhiyu/sync-results (STRICTLY read-only pull; 401/403/network degraded in HTTP 200!)
      if (method === 'POST' && cleanPath === '/recruiting-mobile/zhiyu/sync-results') {
        const rawBody = await this.parseJsonBodyOrRespondError(req, res)
        if (rawBody === PARSE_FAILED) return
        try {
          const parsed = zhiyuSyncResultsInputSchema.parse(rawBody ?? {})
          const result = await this.zhiyuFeedbackSyncService.syncResults({
            force: parsed.force ?? true,
            jobTitle: parsed.jobTitle,
            batchIds: parsed.batchIds,
            maxBatches: parsed.maxBatches
          })
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'zhiyu_feedback_sync',
            deviceId,
            actorSub,
            uid: null,
            roundId: null,
            resultCode: result.degraded ? (result.degradedError?.code ?? 'DEGRADED') : 'ok',
            batchId: parsed.batchIds?.[0] ?? null
          })
          // Always return HTTP 200 for business-layer Zhiyu 401/403/network degradation so mobile
          // never confuses Zhiyu auth expiry with device pairing revocation.
          await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: result }))
        } catch (err) {
          const mapped = mapErrorToResponse(err)
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'zhiyu_feedback_sync',
            deviceId,
            actorSub,
            uid: null,
            roundId: null,
            resultCode: extractResponseErrorCode(mapped),
            batchId: null
          })
          await writeHttpResponseLike(req, res, mapped)
        }
        return
      }

      // External tenant defense-in-depth: block all /recruiting-mobile/beisen/* routes when Beisen is disabled
      if (
        (cleanPath === '/recruiting-mobile/beisen' ||
          cleanPath.startsWith('/recruiting-mobile/beisen/')) &&
        !this.configStore.getEnableBeisenSync()
      ) {
        await writeHttpResponseLike(
          req,
          res,
          jsonError(403, 'BEISEN_FEATURE_DISABLED', '当前租户未启用该功能')
        )
        return
      }

      // 9. GET /recruiting-mobile/beisen/phone/calls (STRICTLY read-only ledger for mobile)
      if (method === 'GET' && cleanPath === '/recruiting-mobile/beisen/phone/calls') {
        if (!this.beisenMavensPhoneService) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话台账服务')
          )
          return
        }
        const syncRaw = query.sync
        const sync = syncRaw === '0' || syncRaw === 'false' ? false : true
        const forceSync = query.forceSync === '1' || query.forceSync === 'true'
        const limitRaw = query.limit ? Number(query.limit) : undefined
        const data = await this.beisenMavensPhoneService.listCalls({
          status: query.status,
          q: query.q,
          sync,
          forceSync,
          limit: Number.isFinite(limitRaw) ? limitRaw : undefined
        })
        await writeHttpResponseLike(req, res, jsonOk({ ok: true, data, ...data }))
        return
      }

      // 10. POST /recruiting-mobile/beisen/phone/calls/:id/readback (read-only / max-1 idempotent result pull; 0 redials)
      const mobilePhoneReadbackMatch = cleanPath.match(
        /^\/recruiting-mobile\/beisen\/phone\/calls\/([^/]+)\/readback$/
      )
      if (method === 'POST' && mobilePhoneReadbackMatch) {
        if (!this.beisenMavensPhoneService) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话台账服务')
          )
          return
        }
        const callId = decodeURIComponent(mobilePhoneReadbackMatch[1])
        try {
          const rawBody = await readJsonBodyWithLimit(req, MAX_JSON_BODY_BYTES)
          const parsed = beisenPhoneReadbackBodySchema.parse(rawBody ?? {})
          const rb = await this.beisenMavensPhoneService.readbackAndPersistById(callId, {
            allowFetchResult: parsed.allowFetchResult
          })
          const manualOut = await this.beisenPhonePoller?.handleManualReadback(rb.item, rb.entry)
          const latestDetail = await this.beisenMavensPhoneService.getCallDetail(rb.item.id)
          const finalItem = latestDetail?.item ?? rb.item
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'beisen_phone_readback',
            deviceId,
            actorSub,
            uid: finalItem.id,
            roundId: finalItem.taskId,
            resultCode: 'ok',
            batchId: null
          })
          const payload = {
            item: finalItem,
            source: rb.source,
            writesPerformed: rb.writesPerformed,
            slotMismatch: rb.slotMismatch,
            notifiedNow: manualOut?.notifiedNow ?? false
          }
          await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: payload, ...payload }))
        } catch (err) {
          const mapped = mapErrorToResponse(err)
          await this.appendAuditEntry({
            ts: new Date().toISOString(),
            action: 'beisen_phone_readback',
            deviceId,
            actorSub,
            uid: callId,
            roundId: null,
            resultCode: extractResponseErrorCode(mapped),
            batchId: null
          })
          await writeHttpResponseLike(req, res, mapped)
        }
        return
      }

      // 11. GET /recruiting-mobile/beisen/phone/calls/:id (STRICTLY read-only detail; write routes intentionally 404)
      const mobilePhoneDetailMatch = cleanPath.match(
        /^\/recruiting-mobile\/beisen\/phone\/calls\/([^/]+)$/
      )
      if (method === 'GET' && mobilePhoneDetailMatch) {
        if (!this.beisenMavensPhoneService) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话台账服务')
          )
          return
        }
        const callId = decodeURIComponent(mobilePhoneDetailMatch[1])
        const detail = await this.beisenMavensPhoneService.getCallDetail(callId)
        if (!detail) {
          await writeHttpResponseLike(
            req,
            res,
            jsonError(404, 'BEISEN_PHONE_CALL_NOT_FOUND', `未找到北森 AI 外呼记录：${callId}`)
          )
          return
        }
        await writeHttpResponseLike(req, res, jsonOk({ ok: true, data: detail, ...detail }))
        return
      }

      // 12. Mobile Job Prompts routes (strict 4-route whitelist delegated to standalone handler)
      if (cleanPath === '/recruiting-mobile/job-prompts' || cleanPath.startsWith('/recruiting-mobile/job-prompts/')) {
        if (method === 'GET' && cleanPath === '/recruiting-mobile/job-prompts') {
          const canonicalQueryKey = Object.entries(query)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}=${v ?? ''}`)
            .join('&')
          const cacheKey = `job-prompts::${canonicalQueryKey}`
          const fingerprint = await this.computeBridgeCacheFingerprint()
          const cachedPayload = this.responseCache.get(cacheKey, fingerprint)
          if (cachedPayload) {
            await writeHttpResponseLike(req, res, cachedPayload)
            return
          }
          const inflightKey = `${fingerprint}::${canonicalQueryKey}`
          let pending = this.inFlightJobPromptsByKey.get(inflightKey)
          if (!pending) {
            const epochBefore = this.batchesMutationEpoch
            const jpVerBefore = this.jobPromptStore.getMutationVersion()
            pending = (async (): Promise<CachedHttpPayload> => {
              const handled = await this.jobPromptsHandler.handle({
                req,
                res,
                method,
                cleanPath,
                query,
                deviceId,
                actorSub
              })
              const finalResp =
                handled ??
                jsonError(404, 'ROUTE_NOT_FOUND', `移动校准子服务未开放该路由：${method} ${cleanPath}`)
              const encoded = await encodeHttpResponsePayload(finalResp)
              if (
                finalResp.status === 200 &&
                this.batchesMutationEpoch === epochBefore &&
                this.jobPromptStore.getMutationVersion() === jpVerBefore
              ) {
                const fpAfter = await this.computeBridgeCacheFingerprint()
                this.responseCache.set(cacheKey, fpAfter, encoded)
              }
              return encoded
            })().finally(() => {
              if (this.inFlightJobPromptsByKey.get(inflightKey) === pending) {
                this.inFlightJobPromptsByKey.delete(inflightKey)
              }
            })
            this.inFlightJobPromptsByKey.set(inflightKey, pending)
          }
          await writeHttpResponseLike(req, res, await pending)
          return
        }

        const handled = await this.jobPromptsHandler.handle({ req, res, method, cleanPath, query, deviceId, actorSub })
        if (handled) {
          if (!res.headersSent) await writeHttpResponseLike(req, res, handled)
          return
        }
      }

      // Strict whitelist: everything else returns 404 (including any mobile dial/preview/execute/continue/cancel routes)
      await writeHttpResponseLike(
        req,
        res,
        jsonError(404, 'ROUTE_NOT_FOUND', `移动校准子服务未开放该路由：${method} ${cleanPath}`)
      )
    } catch (err) {
      await writeHttpResponseLike(req, res, mapErrorToResponse(err))
    }
  }

  private async buildRecommendedJobOptions(
    batchJobs: readonly string[],
    preloadedAvailableJobs?: readonly AvailableJobOption[]
  ): Promise<RecommendedJobOption[]> {
    const available =
      preloadedAvailableJobs ??
      (await this.jobPromptStore
        .listAvailableJobs({ includeUnconfiguredOffline: false })
        .catch(() => []))
    const byNormTitle = new Map<string, RecommendedJobOption>()
    for (const opt of available) {
      const title = opt.jobTitle.trim()
      if (!title) continue
      const norm = normalizeJobTitleForMatch(title)
      if (!norm) continue
      const existing = byNormTitle.get(norm)
      if (!existing) {
        byNormTitle.set(norm, {
          jobTitle: title,
          jobKey: opt.jobKey ?? null,
          jobStatus: opt.jobStatus ?? 'unknown',
          hasPrompt: Boolean(opt.hasPrompt),
          source: opt.source
        })
      } else {
        if (existing.jobStatus !== 'active' && opt.jobStatus === 'active') {
          existing.jobStatus = 'active'
        }
        if (!existing.hasPrompt && opt.hasPrompt) {
          existing.hasPrompt = true
        }
        if (!existing.jobKey && opt.jobKey) {
          existing.jobKey = opt.jobKey
        }
      }
    }
    for (const rawTitle of batchJobs) {
      const title = rawTitle.trim()
      if (!title) continue
      const norm = normalizeJobTitleForMatch(title)
      if (!norm || byNormTitle.has(norm)) continue
      byNormTitle.set(norm, {
        jobTitle: title,
        jobKey: null,
        jobStatus: 'unknown',
        hasPrompt: false,
        source: 'batches'
      })
    }
    const statusRank = (s?: RecommendedJobOption['jobStatus']): number =>
      s === 'active' ? 0 : s === 'offline' ? 2 : 1
    return [...byNormTitle.values()]
      .sort((a, b) => {
        const sr = statusRank(a.jobStatus) - statusRank(b.jobStatus)
        if (sr !== 0) return sr
        if (Boolean(a.hasPrompt) !== Boolean(b.hasPrompt)) return a.hasPrompt ? -1 : 1
        return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
      })
      .slice(0, 100)
  }

  private async parseJsonBodyOrRespondError(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<unknown | typeof PARSE_FAILED> {
    try {
      return await readJsonBodyWithLimit(req, MAX_JSON_BODY_BYTES)
    } catch (err) {
      if ((err as { code?: string }).code === 'PAYLOAD_TOO_LARGE') {
        await writeHttpResponseLike(req, res, jsonError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 1MB 上限。'))
        return PARSE_FAILED
      }
      await writeHttpResponseLike(req, res, jsonError(400, 'INVALID_JSON_BODY', '请求体不是有效的 JSON'))
      return PARSE_FAILED
    }
  }
}

const PARSE_FAILED = Symbol('PARSE_FAILED')

import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  browserSessionSnapshotSchema,
  calibrateJobPromptInputSchema,
  generateJobPromptInputSchema,
  humanCalibrationVerdictSchema,
  jobPromptPlatformSchema,
  platformIdSchema,
  rollbackJobPromptInputSchema,
  upsertJobPromptInputSchema
} from '../shared/schemas.js'
import type {
  CandidateDecision,
  JobPromptListResponse,
  JobPromptPlatform,
  PlatformId,
  ReviewRoundFile
} from '../shared/types.js'
import { executeWithPreExecuteGuard } from './guard-policy.js'
import { CaptureBatchStore } from './services/capture-batch-store.js'
import type { BeisenWorkflowService } from './services/beisen-service.js'
import type { DingTalkHmService } from './services/dingtalk-hm-service.js'
import type { ChannelSessionCoordinator } from './services/channel-coordinator.js'
import type { CliRuntimeManager } from './services/cli-runtime-manager.js'
import {
  CommissionRuntimeError,
  type CommissionRuntimeManager
} from './services/commission-runtime.js'
import type { ConfigStore } from './services/config-store.js'
import { runRecruitingDiagnostics } from './services/diagnostics.js'
import {
  JobPromptGenerator,
  JobPromptGeneratorError
} from './services/job-prompt-generator.js'
import {
  extractLivePlatformJobs,
  JobPromptStore,
  type LiveJobDiscoveryItem
} from './services/job-prompt-store.js'
import { MobileRelayError, MobileRelayService } from './services/mobile-relay-service.js'
import type { CommandExecutor, NodeCliRunner } from './services/node-cli-runner.js'
import { redactSecrets } from './services/secret-store.js'
import { ingestDiscoveredWorkspaceCaptureDirs } from './services/shell-resume-ingestor.js'
import { TalentPoolStore } from './services/talent-pool-store.js'
import { ZhiyuClientError, type ZhiyuClient } from './services/zhiyu-client.js'

export interface HttpRequestLike {
  method: string
  path: string
  query?: Record<string, string | undefined>
  body?: unknown
}

export interface HttpResponseLike {
  status: number
  headers: Record<string, string>
  body: unknown
  rawBody?: Buffer
}

export interface RecruitingHttpRouterDependencies {
  configStore: ConfigStore
  talentPoolStore?: TalentPoolStore
  captureBatchStore?: CaptureBatchStore
  captureDiscoveryRoots?: readonly string[]
  jobPromptStore?: JobPromptStore
  jobPromptGenerator?: JobPromptGenerator
  coordinator: ChannelSessionCoordinator
  zhiyuClient: ZhiyuClient
  cliRunner?: NodeCliRunner
  cliRuntimeManager?: CliRuntimeManager
  commissionRuntimeManager?: CommissionRuntimeManager
  beisenService?: BeisenWorkflowService
  dingtalkHmService?: DingTalkHmService
  mobileRelayService?: MobileRelayService
  diagnosticsExecutor?: CommandExecutor
}

export interface RecruitingHttpRouter {
  handleRequest: (req: HttpRequestLike) => Promise<HttpResponseLike>
}

const channelModeBodySchema = z.object({
  mode: z.enum([
    'human_gui',
    'ai_running',
    'logged_out',
    'resume_after_intervention',
    'release_human_takeover'
  ]),
  reason: z.string().optional()
})

const channelClearStopBodySchema = z.object({
  confirmVerified: z.boolean().optional(),
  note: z.string().max(300).optional(),
  snapshot: browserSessionSnapshotSchema.optional()
})

const zhiyuAuthStartBodySchema = z
  .object({
    deviceName: z.string().min(1).max(100).optional()
  })
  .default({})

const zhiyuAuthPollBodySchema = z.object({
  deviceCode: z.string().min(1)
})

const patchCandidateBodySchema = z.object({
  decision: z.enum(['recommend', 'review', 'reject']).optional(),
  draftReason: z.string().optional(),
  aiDecision: z.enum(['recommend', 'review', 'reject']).optional(),
  humanVerdict: humanCalibrationVerdictSchema.optional(),
  calibrationNote: z.string().max(1_000).optional(),
  batchId: z.string().min(1).optional(),
  platform: platformIdSchema.optional()
})

const pushBatchBodySchema = z.object({
  roundId: z.string().min(1),
  platform: platformIdSchema.default('liepin'),
  candidateUids: z.array(z.string().min(1)).min(1),
  reviewerIds: z.array(z.string().min(1)).min(1),
  account: z.string().min(1).default('liepin-account'),
  title: z.string().optional(),
  jobTitle: z.string().min(1).max(200).optional(),
  reportMarkdown: z.string().optional(),
  confirmedByUser: z.boolean(),
  requestId: z.string().min(1).optional()
})

const reconcileBodySchema = z.object({
  requestId: z.string().min(1)
})

const cliUpdateBodySchema = z
  .object({
    repoUrl: z.string().min(1).max(500).optional(),
    branch: z.string().min(1).max(120).optional(),
    sourceDir: z.string().min(1).max(500).optional(),
    resetToBundled: z.boolean().optional()
  })
  .default({})

function jsonOk(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): HttpResponseLike {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders
    },
    body
  }
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): HttpResponseLike {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders
    },
    body: {
      ok: false,
      error: {
        code,
        message: redactSecrets(message),
        ...extra
      }
    }
  }
}

function parsePlatformParam(raw: string): PlatformId {
  return platformIdSchema.parse(decodeURIComponent(raw))
}

function mapErrorToResponse(err: unknown): HttpResponseLike {
  if (err instanceof z.ZodError) {
    return jsonError(400, 'VALIDATION_ERROR', err.issues.map((i) => i.message).join('；'), {
      issues: err.issues
    })
  }
  if (err instanceof ZhiyuClientError) {
    const headers: Record<string, string> = {}
    if (err.exitCode !== undefined) {
      headers['x-recruiting-exit-code'] = String(err.exitCode)
    }
    const status =
      err.exitCode === 4
        ? 409
        : err.code === 'ORIGINAL_ATTACHMENT_REQUIRED' ||
            err.code === 'ORIGINAL_ATTACHMENT_METADATA_INCOMPLETE' ||
            err.code === 'ATTACHMENT_SHA256_MISMATCH' ||
            err.code === 'ATTACHMENT_SIZE_INVALID' ||
            err.code === 'ATTACHMENT_UNREADABLE' ||
            err.code === 'USER_CONFIRMATION_REQUIRED' ||
            err.code === 'NO_CANDIDATES_SELECTED' ||
            err.code === 'NO_REVIEWERS_SELECTED'
          ? 422
          : err.status ?? 400
    return jsonError(
      status,
      err.code,
      err.message,
      {
        ...(err.exitCode !== undefined ? { exitCode: err.exitCode } : {}),
        ...(err.requestId ? { requestId: err.requestId } : {})
      },
      headers
    )
  }
  if (err instanceof JobPromptGeneratorError) {
    return jsonError(err.status, err.code, err.message)
  }
  if (err instanceof CommissionRuntimeError) {
    return jsonError(err.status, err.code, err.message)
  }
  if (err instanceof MobileRelayError) {
    return jsonError(err.status, err.code, err.message)
  }
  const errorObj = err as Error & { code?: string }
  const code = errorObj.code || 'INTERNAL_ERROR'
  if (errorObj.message.startsWith('INVALID_JOB_KEY')) {
    return jsonError(400, 'INVALID_JOB_KEY', errorObj.message)
  }
  if (code === 'ENOENT' || /NOT_FOUND/.test(errorObj.message)) {
    return jsonError(404, code, errorObj.message)
  }
  if (
    code === 'CHANNEL_NOT_ENABLED' ||
    code === 'CHANNEL_NOT_LOGGED_IN' ||
    code === 'CHANNEL_BUSY_AI_RUNNING' ||
    code === 'CHANNEL_LOCKED_BY_AI_SESSION' ||
    code === 'CHANNEL_SESSION_TURN_ACTIVE' ||
    code === 'LOGIN_IDENTITY_MISMATCH' ||
    code === 'LIEPIN_COOKIES_INCOMPLETE' ||
    code === 'BOSS_COOKIES_INCOMPLETE' ||
    code === 'ZHILIAN_COOKIES_INCOMPLETE' ||
    code === '51JOB_COOKIES_INCOMPLETE' ||
    code === 'FIFTYONEJOB_LOGIN_REQUIRED' ||
    code === 'FIFTYONEJOB_LOGIN_IDENTITY_UNVERIFIED'
  ) {
    return jsonError(409, code, errorObj.message)
  }
  return jsonError(500, code, errorObj.message || '内部服务异常')
}

function buildInlineContentDisposition(filename: string): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .trim() || 'attachment'
  const encodedUtf8 = encodeURIComponent(filename)
  return `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}

export function createRecruitingHttpRouter(
  deps: RecruitingHttpRouterDependencies
): RecruitingHttpRouter {
  const { configStore, coordinator, zhiyuClient, cliRunner, diagnosticsExecutor } = deps
  const talentPoolStore = deps.talentPoolStore ?? new TalentPoolStore({ configStore })
  const captureBatchStore =
    deps.captureBatchStore ?? new CaptureBatchStore({ configStore, talentPoolStore })
  const jobPromptStore = deps.jobPromptStore ?? new JobPromptStore({ configStore })
  const jobPromptGenerator =
    deps.jobPromptGenerator ?? new JobPromptGenerator({ talentPoolStore })
  const mobileRelayService = deps.mobileRelayService ?? new MobileRelayService({ configStore })

  return {
    handleRequest: async (req: HttpRequestLike): Promise<HttpResponseLike> => {
      const method = req.method.toUpperCase()
      const cleanPath = req.path.replace(/\/+$/, '') || '/'
      const query = req.query ?? {}

      try {
        // 1. GET /api/recruiting/health
        if (method === 'GET' && cleanPath === '/api/recruiting/health') {
          const report = await runRecruitingDiagnostics({
            configStore,
            zhiyuClient,
            channelCoordinator: coordinator,
            cliRunner,
            executor: diagnosticsExecutor
          })
          return jsonOk({ ok: true, data: report })
        }

        // 2. GET /api/recruiting/channels and GET /api/recruiting/channels/status
        if (
          method === 'GET' &&
          (cleanPath === '/api/recruiting/channels' || cleanPath === '/api/recruiting/channels/status')
        ) {
          return jsonOk({
            ok: true,
            data: {
              descriptors: coordinator.listChannels(),
              statuses: coordinator.getAllStatuses()
            }
          })
        }

        // 3. POST /api/recruiting/channels/:platform/sync-snapshot | sync-session (and legacy /api/recruiting/liepin/sync-session)
        const syncMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/(?:sync-snapshot|sync-session)$/.exec(cleanPath)
        if (method === 'POST' && (syncMatch || cleanPath === '/api/recruiting/liepin/sync-session')) {
          const platform: PlatformId = syncMatch ? parsePlatformParam(syncMatch[1]) : 'liepin'
          const snapshot = browserSessionSnapshotSchema.parse(req.body)
          const status = await coordinator.syncFromBrowserSnapshot(platform, snapshot)
          return jsonOk({ ok: true, data: status })
        }

        // 4. POST /api/recruiting/channels/:platform/mode
        const modeMatch = /^\/api\/recruiting\/channels\/([^/]+)\/mode$/.exec(cleanPath)
        if (method === 'POST' && modeMatch) {
          const platform = parsePlatformParam(modeMatch[1])
          const parsed = channelModeBodySchema.parse(req.body)
          const status =
            parsed.mode === 'resume_after_intervention' || parsed.mode === 'ai_running'
              ? await coordinator.enterAiMode(platform, { lockMode: 'manual_ai' })
              : parsed.mode === 'human_gui'
                ? await coordinator.takeOverToHuman(platform, {
                    reason: parsed.reason,
                    manualTakeover: true
                  })
                : parsed.mode === 'release_human_takeover'
                  ? await coordinator.releaseHumanTakeover(platform)
                  : await coordinator.switchMode(platform, parsed.mode)
          return jsonOk({ ok: true, data: status })
        }

        // 4b. POST /api/recruiting/channels/:platform/clear-stop (HR one-click stop recovery with audit archive)
        const clearStopMatch = /^\/api\/recruiting\/channels\/([^/]+)\/clear-stop$/.exec(cleanPath)
        if (method === 'POST' && clearStopMatch) {
          const platform = parsePlatformParam(clearStopMatch[1])
          const parsed = channelClearStopBodySchema.parse(req.body ?? {})
          if (parsed.confirmVerified === false) {
            return jsonError(
              400,
              'CONFIRMATION_REQUIRED',
              '请先在官网确认账号状态正常后再解除平台安全暂停。'
            )
          }
          const result = await coordinator.clearPlatformStopAndVerify(platform, {
            note: parsed.note,
            snapshot: parsed.snapshot
          })
          return jsonOk({ ok: true, data: result })
        }

        // 5. GET /api/recruiting/zhiyu/auth
        if (method === 'GET' && cleanPath === '/api/recruiting/zhiyu/auth') {
          const verifyRemote = query.verify === 'true' || query.verify === '1'
          const status = await zhiyuClient.getAuthStatus(verifyRemote)
          return jsonOk({ ok: true, data: status })
        }

        // 6. POST /api/recruiting/zhiyu/auth/start
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/auth/start') {
          const parsed = zhiyuAuthStartBodySchema.parse(req.body ?? {})
          const started = await zhiyuClient.startDeviceAuth(parsed.deviceName)
          return jsonOk({ ok: true, data: started })
        }

        // 7. POST /api/recruiting/zhiyu/auth/poll
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/auth/poll') {
          const parsed = zhiyuAuthPollBodySchema.parse(req.body)
          const polled = await zhiyuClient.pollDeviceAuth(parsed.deviceCode)
          return jsonOk({ ok: true, data: polled })
        }

        // 8. POST /api/recruiting/zhiyu/auth/logout
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/auth/logout') {
          const res = await zhiyuClient.logout()
          return jsonOk({ ok: true, data: res })
        }

        // 9. GET /api/recruiting/zhiyu/reviewers?q=&page=
        if (method === 'GET' && cleanPath === '/api/recruiting/zhiyu/reviewers') {
          const q = (query.q ?? '').trim()
          const page = query.page ? Math.max(1, Number(query.page) || 1) : 1
          const reviewers = await zhiyuClient.searchReviewers(q, page)
          return jsonOk({ ok: true, data: { reviewers } })
        }

        // 10. GET /api/recruiting/rounds
        if (method === 'GET' && cleanPath === '/api/recruiting/rounds') {
          const rounds = await configStore.listRounds()
          return jsonOk({ ok: true, data: { rounds } })
        }

        // 11. GET /api/recruiting/rounds/:id
        const roundMatch = /^\/api\/recruiting\/rounds\/([^/]+)$/.exec(cleanPath)
        if (method === 'GET' && roundMatch) {
          const roundId = decodeURIComponent(roundMatch[1])
          const round = await configStore.readRound(roundId)
          const enrichedCandidates = await talentPoolStore.enrichRoundCandidates(round.candidates)
          return jsonOk({
            ok: true,
            data: {
              ...round,
              candidates: enrichedCandidates
            }
          })
        }

        // 12. PATCH /api/recruiting/rounds/:id/candidates/:uid
        const candMatch = /^\/api\/recruiting\/rounds\/([^/]+)\/candidates\/([^/]+)$/.exec(
          cleanPath
        )
        if (method === 'PATCH' && candMatch) {
          const roundId = decodeURIComponent(candMatch[1])
          const uid = decodeURIComponent(candMatch[2])
          const patch = patchCandidateBodySchema.parse(req.body)
          const updatedRound = await configStore.updateCandidate(roundId, uid, {
            decision: patch.decision,
            draftReason: patch.draftReason,
            aiDecision: patch.aiDecision,
            humanVerdict: patch.humanVerdict,
            calibrationNote: patch.calibrationNote
          })
          const enrichedCandidates = await talentPoolStore.recordRoundEvaluations(updatedRound)
          const poolDetail = await talentPoolStore
            .getTalentPoolCandidate(uid, updatedRound.platform)
            .catch(() => null)
          const roundAliasUids = [
            uid,
            poolDetail?.profile.uid ?? '',
            poolDetail?.profile.candidateRef ?? '',
            poolDetail?.profile.candidateId ?? '',
            poolDetail?.profile.resumeId ?? ''
          ].filter((v) => v.length > 0)
          await captureBatchStore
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
            .catch(() => undefined)
          return jsonOk({
            ok: true,
            data: {
              ...updatedRound,
              candidates: enrichedCandidates
            }
          })
        }

        // 12b. GET /api/recruiting/batches
        if (method === 'GET' && cleanPath === '/api/recruiting/batches') {
          const batches = await captureBatchStore.listCaptureBatches()
          return jsonOk({ ok: true, data: batches })
        }

        // 13. GET /api/recruiting/talent-pool
        if (method === 'GET' && cleanPath === '/api/recruiting/talent-pool') {
          if (query.sync === '1' || query.sync === 'true') {
            await talentPoolStore.hydrateFromLiepinLedgerAndRounds()
          }
          const decisionParam = query.decision
          const decision: 'all' | CandidateDecision =
            decisionParam === 'recommend' ||
            decisionParam === 'review' ||
            decisionParam === 'reject'
              ? decisionParam
              : 'all'
          const platformParam = query.platform
          const platform: 'all' | PlatformId =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : 'all'
          const list = await talentPoolStore.listTalentPool({
            q: query.q,
            decision,
            platform,
            jobTitle: query.jobTitle,
            onlyWithOriginalResume:
              query.onlyWithOriginalResume === '1' || query.onlyWithOriginalResume === 'true',
            onlyWithAttachment:
              query.onlyWithAttachment === '1' || query.onlyWithAttachment === 'true'
          })
          return jsonOk({ ok: true, data: list })
        }

        // 14. POST /api/recruiting/talent-pool/sync
        if (method === 'POST' && cleanPath === '/api/recruiting/talent-pool/sync') {
          const synced = await talentPoolStore.hydrateFromLiepinLedgerAndRounds()
          const discovered = await ingestDiscoveredWorkspaceCaptureDirs({
            talentPoolStore,
            captureBatchStore,
            roots: deps.captureDiscoveryRoots
          }).catch(() => ({ dirsScanned: 0, totalImported: 0 }))
          if (discovered.totalImported > 0) {
            const refreshedPool = await talentPoolStore.listTalentPool({})
            synced.totalInPool = refreshedPool.stats.totalCount
          }
          return jsonOk({ ok: true, data: synced })
        }

        // 15. GET /api/recruiting/talent-pool/:uid/attachment
        const talentAttMatch = /^\/api\/recruiting\/talent-pool\/([^/]+)\/attachment$/.exec(
          cleanPath
        )
        if (method === 'GET' && talentAttMatch) {
          const uid = decodeURIComponent(talentAttMatch[1])
          const resolved = await talentPoolStore.resolveArchivedAttachment(uid)
          if (!resolved) {
            return jsonError(
              404,
              'ATTACHMENT_NOT_FOUND',
              '该候选人暂无已归档的本人附件原件（完整在线简历可在「原始简历」中查看）。'
            )
          }
          const buffer = await fs.readFile(resolved.filePath)
          return {
            status: 200,
            headers: {
              'content-type': resolved.mimeType,
              'content-disposition': buildInlineContentDisposition(resolved.filename),
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              ...(resolved.sha256 ? { 'x-attachment-sha256': resolved.sha256 } : {})
            },
            body: null,
            rawBody: buffer
          }
        }

        // 15b. PATCH /api/recruiting/talent-pool/:uid/calibration (unlocks HR calibration even when roundId === null)
        const talentCalMatch = /^\/api\/recruiting\/talent-pool\/([^/]+)\/calibration$/.exec(
          cleanPath
        )
        if (method === 'PATCH' && talentCalMatch) {
          const uid = decodeURIComponent(talentCalMatch[1])
          const patch = patchCandidateBodySchema.parse(req.body)
          const updatedEntry = await talentPoolStore.updateCandidateCalibration(uid, {
            platform: patch.platform,
            decision: patch.decision,
            draftReason: patch.draftReason,
            aiDecision: patch.aiDecision,
            humanVerdict: patch.humanVerdict,
            calibrationNote: patch.calibrationNote
          })
          if (!updatedEntry) {
            return jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          }
          await captureBatchStore
            .updateMemberReview({
              platform: patch.platform ?? updatedEntry.platform,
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
            .catch(() => undefined)
          return jsonOk({ ok: true, data: updatedEntry })
        }

        // 16. GET /api/recruiting/talent-pool/:uid
        const talentDetailMatch = /^\/api\/recruiting\/talent-pool\/([^/]+)$/.exec(cleanPath)
        if (method === 'GET' && talentDetailMatch) {
          const uid = decodeURIComponent(talentDetailMatch[1])
          const platformParam = query.platform
          const platformHint: PlatformId | undefined =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : undefined
          const detail = await talentPoolStore.getTalentPoolCandidate(uid, platformHint)
          if (!detail) {
            return jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          }
          return jsonOk({ ok: true, data: detail })
        }

        // 17. POST /api/recruiting/zhiyu/push
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/push') {
          const parsed = pushBatchBodySchema.parse(req.body)
          // Support direct push for verified-attachment candidates captured via IM / ledger (`roundId === null`):
          // materialize missing candidates into `parsed.roundId` from TalentPoolStore while strictly keeping
          // all Strategy 2 hard gates (genuine verified original attachment file + SHA-256 + pushState locks).
          const existingRound = await configStore.readRoundIfExists(parsed.roundId).catch(() => null)
          const existingUidSet = new Set((existingRound?.candidates ?? []).map((c) => c.uid))
          const missingUids = parsed.candidateUids.filter((u) => !existingUidSet.has(u))
          if (missingUids.length > 0) {
            const materializedCandidates: ReviewRoundFile['candidates'] = []
            let inferredJobTitle = parsed.jobTitle?.trim() || existingRound?.jobContext.title || ''
            for (const targetUid of missingUids) {
              const detail = await talentPoolStore
                .getTalentPoolCandidate(targetUid, parsed.platform)
                .catch(() => null)
              if (!detail) continue
              const resolvedAtt = await talentPoolStore
                .resolveArchivedAttachment(targetUid, parsed.platform)
                .catch(() => null)
              const profile = detail.profile
              if (!inferredJobTitle && profile.latestJobTitle) {
                inferredJobTitle = profile.latestJobTitle
              }
              const attachment = resolvedAtt
                ? {
                    kind: 'original_attachment' as const,
                    verified: true,
                    localPath: resolvedAtt.filePath,
                    sha256: resolvedAtt.sha256,
                    filename: resolvedAtt.filename,
                    sizeBytes: resolvedAtt.sizeBytes
                  }
                : {
                    kind: 'none' as const,
                    verified: false,
                    localPath: null,
                    sha256: null,
                    filename: null
                  }
              const preservedPushState = profile.latestPushState
                ? { ...profile.latestPushState }
                : { status: 'not_pushed' as const, requestId: null, batchId: null }
              materializedCandidates.push({
                uid: targetUid,
                name: profile.name || targetUid,
                platform: parsed.platform,
                decision: profile.latestDecision ?? 'recommend',
                score: profile.latestScore ?? 0,
                summary:
                  profile.latestSummary ||
                  '已归档本人附件原件（HR 审阅原件确认直推知遇）',
                evidence: [],
                gaps: [],
                draftReason:
                  profile.latestCalibrationNote ||
                  profile.latestDraftReason ||
                  'HR 已审阅本人原始附件并确认推荐推送知遇',
                ...(profile.latestAiDecision ? { aiDecision: profile.latestAiDecision } : {}),
                ...(profile.latestHumanVerdict ? { humanVerdict: profile.latestHumanVerdict } : {}),
                ...(profile.latestCalibrationNote != null
                  ? { calibrationNote: profile.latestCalibrationNote }
                  : {}),
                sourcingChannel: profile.sourcingChannel ?? 'im',
                attachment,
                pushState: preservedPushState,
                ...(profile.currentTitle ? { currentTitle: profile.currentTitle } : {}),
                ...(profile.company ? { company: profile.company } : {}),
                ...(profile.salary ? { salary: profile.salary } : {}),
                ...(profile.experienceYears ? { experienceYears: profile.experienceYears } : {}),
                ...(profile.education ? { education: profile.education } : {}),
                ...(profile.city ? { city: profile.city } : {}),
                hasArchivedOriginalResume: profile.hasOriginalResume,
                originalResumeSha256: profile.originalResumeSha256,
                originalResumeCharCount: profile.originalResumeCharCount,
                originalResumeArchivedAt: profile.originalResumeArchivedAt,
                roundId: parsed.roundId,
                jobTitle: profile.latestJobTitle ?? (inferredJobTitle || '招聘筛选')
              })
            }

            if (materializedCandidates.length > 0) {
              const effectiveJobTitle = inferredJobTitle || '招聘筛选'
              const nextRound: ReviewRoundFile = existingRound
                ? {
                    ...existingRound,
                    updatedAt: new Date().toISOString(),
                    candidates: [...existingRound.candidates, ...materializedCandidates]
                  }
                : {
                    schemaVersion: 1,
                    platform: parsed.platform,
                    roundId: parsed.roundId,
                    jobContext: {
                      key: parsed.roundId,
                      title: effectiveJobTitle
                    },
                    updatedAt: new Date().toISOString(),
                    candidates: materializedCandidates
                  }
              await configStore.writeRound(nextRound)
            }
          }

          try {
            const result = await zhiyuClient.pushBatch(parsed)
            return jsonOk({ ok: true, data: result })
          } finally {
            const latestRound = await configStore.readRoundIfExists(parsed.roundId).catch(() => null)
            if (latestRound) {
              await talentPoolStore.recordRoundEvaluations(latestRound).catch(() => undefined)
            }
            captureBatchStore.notifyExternalChange(parsed.platform)
          }
        }

        // 18. POST /api/recruiting/zhiyu/reconcile
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/reconcile') {
          const parsed = reconcileBodySchema.parse(req.body)
          const result = await zhiyuClient.reconcilePushTransaction(parsed.requestId)
          if (result.matched) {
            const latestRound = await configStore
              .readRoundIfExists(result.transaction.roundId)
              .catch(() => null)
            if (latestRound) {
              await talentPoolStore.recordRoundEvaluations(latestRound).catch(() => undefined)
            }
            captureBatchStore.notifyExternalChange(result.transaction.platform)
          }
          return jsonOk({ ok: true, data: result })
        }

        // 19. GET /api/recruiting/job-prompts
        if (method === 'GET' && cleanPath === '/api/recruiting/job-prompts') {
          const platform: JobPromptPlatform | undefined = query.platform
            ? jobPromptPlatformSchema.parse(query.platform)
            : undefined
          const jobId = query.jobId?.trim() || undefined
          const jobTitle = query.jobTitle?.trim() || undefined
          const syncLive = query.syncLive === '1' || query.syncLive === 'true'

          let liveJobs: LiveJobDiscoveryItem[] = []
          let liveSyncError: string | null | undefined = undefined

          if (syncLive) {
            const syncPlatform: PlatformId =
              platform && platform !== 'all' ? platform : 'liepin'
            const platformName =
              syncPlatform === 'boss'
                ? 'BOSS直聘'
                : syncPlatform === 'zhilian'
                  ? '智联招聘'
                  : syncPlatform === '51job'
                    ? '前程无忧'
                    : '猎聘'
            if (!cliRunner) {
              liveSyncError = `当前环境未启用${platformName} CLI，无法拉取在招职位，已回退展示本地岗位列表。`
            } else {
              try {
                const toolName =
                  syncPlatform === 'liepin' ? 'recruit_liepin_jobs' : 'recruit_channel_jobs'
                const guardArgs =
                  syncPlatform === 'liepin' ? {} : { platform: syncPlatform }
                const { result } = await executeWithPreExecuteGuard(
                  toolName,
                  guardArgs,
                  coordinator,
                  () =>
                    syncPlatform === 'liepin'
                      ? cliRunner.jobs()
                      : cliRunner.channelJobs(syncPlatform)
                )
                if (result.ok) {
                  liveJobs = extractLivePlatformJobs(syncPlatform, result.data)
                  await jobPromptStore.reconcileLiveJobs(syncPlatform, liveJobs)
                  liveSyncError = null
                } else {
                  liveSyncError =
                    result.signal?.chineseReason ||
                    result.errorMessage ||
                    `拉取${platformName}在招职位失败，已回退展示本地岗位列表。`
                }
              } catch (syncErr) {
                liveSyncError =
                  syncErr instanceof Error
                    ? syncErr.message
                    : `拉取${platformName}在招职位失败，已回退展示本地岗位列表。`
              }
            }
          }

          const items = await jobPromptStore.list(platform)
          const availableJobs = await jobPromptStore.listAvailableJobs({
            talentPoolStore,
            liveJobs,
            platform
          })

          const resolved =
            jobId || jobTitle
              ? await jobPromptStore.resolveForJob({ platform, jobId, jobTitle })
              : { hasPrompt: false, matched: null }

          const payload: JobPromptListResponse = {
            items,
            availableJobs,
            matched: resolved.matched,
            hasPrompt: resolved.hasPrompt,
            ...(liveSyncError !== undefined ? { liveSyncError } : {})
          }
          return jsonOk({ ok: true, data: payload, ...payload })
        }

        // 19b. POST /api/recruiting/job-prompts/sync-jobs
        if (method === 'POST' && cleanPath === '/api/recruiting/job-prompts/sync-jobs') {
          const bodyObj =
            req.body && typeof req.body === 'object' && !Array.isArray(req.body)
              ? (req.body as Record<string, unknown>)
              : {}
          const syncPlatform: PlatformId = bodyObj.platform
            ? platformIdSchema.parse(bodyObj.platform)
            : 'liepin'
          const platformName =
            syncPlatform === 'boss'
              ? 'BOSS直聘'
              : syncPlatform === 'zhilian'
                ? '智联招聘'
                : syncPlatform === '51job'
                  ? '前程无忧'
                  : '猎聘'

          let liveJobs: LiveJobDiscoveryItem[] = []
          let liveSyncError: string | null = null

          if (!cliRunner) {
            liveSyncError = `当前环境未启用${platformName} CLI，无法拉取在招职位，已回退展示本地岗位列表。`
          } else {
            try {
              const toolName =
                syncPlatform === 'liepin' ? 'recruit_liepin_jobs' : 'recruit_channel_jobs'
              const guardArgs =
                syncPlatform === 'liepin' ? {} : { platform: syncPlatform }
              const { result } = await executeWithPreExecuteGuard(
                toolName,
                guardArgs,
                coordinator,
                () =>
                  syncPlatform === 'liepin'
                    ? cliRunner.jobs()
                    : cliRunner.channelJobs(syncPlatform)
              )
              if (result.ok) {
                liveJobs = extractLivePlatformJobs(syncPlatform, result.data)
                await jobPromptStore.reconcileLiveJobs(syncPlatform, liveJobs)
              } else {
                liveSyncError =
                  result.signal?.chineseReason ||
                  result.errorMessage ||
                  `拉取${platformName}在招职位失败，已回退展示本地岗位列表。`
              }
            } catch (syncErr) {
              liveSyncError =
                syncErr instanceof Error
                  ? syncErr.message
                  : `拉取${platformName}在招职位失败，已回退展示本地岗位列表。`
            }
          }

          const items = await jobPromptStore.list(syncPlatform)
          const availableJobs = await jobPromptStore.listAvailableJobs({
            talentPoolStore,
            liveJobs,
            platform: syncPlatform
          })
          const payload: JobPromptListResponse = {
            items,
            availableJobs,
            matched: null,
            hasPrompt: false,
            liveSyncError
          }
          return jsonOk({ ok: true, data: payload, ...payload })
        }

        // 20. POST /api/recruiting/job-prompts/generate
        if (method === 'POST' && cleanPath === '/api/recruiting/job-prompts/generate') {
          const parsed = generateJobPromptInputSchema.parse(req.body)
          const generated = await jobPromptGenerator.generate(parsed)
          return jsonOk({ ok: true, data: generated, ...generated })
        }

        // 20b. POST /api/recruiting/job-prompts/calibrate (HITL preview only; never writes disk)
        if (method === 'POST' && cleanPath === '/api/recruiting/job-prompts/calibrate') {
          const parsed = calibrateJobPromptInputSchema.parse(req.body)
          const calibrated = await jobPromptGenerator.calibrateFromFeedback(parsed)
          return jsonOk({ ok: true, data: calibrated, ...calibrated })
        }

        // 20c. POST /api/recruiting/job-prompts/:jobKey/rollback
        const jobPromptRollbackMatch =
          /^\/api\/recruiting\/job-prompts\/([^/]+)\/rollback$/.exec(cleanPath)
        if (method === 'POST' && jobPromptRollbackMatch) {
          const jobKey = decodeURIComponent(jobPromptRollbackMatch[1])
          const parsed = rollbackJobPromptInputSchema.parse(req.body)
          const item = await jobPromptStore.rollback(jobKey, parsed.version)
          return jsonOk({ ok: true, data: { item }, item })
        }

        // 21. PUT /api/recruiting/job-prompts/:jobKey
        const jobPromptPutMatch = /^\/api\/recruiting\/job-prompts\/([^/]+)$/.exec(cleanPath)
        if (method === 'PUT' && jobPromptPutMatch) {
          const jobKey = decodeURIComponent(jobPromptPutMatch[1])
          const parsed = upsertJobPromptInputSchema.parse(req.body)
          const item = await jobPromptStore.upsert({
            jobKey,
            platform: parsed.platform,
            jobId: parsed.jobId,
            jobTitle: parsed.jobTitle,
            prompt: parsed.prompt,
            platformKeywords: parsed.platformKeywords,
            calibrationStatus: parsed.calibrationStatus,
            revisionSummary: parsed.revisionSummary,
            feedbackCount: parsed.feedbackCount
          })
          return jsonOk({ ok: true, data: { item }, item })
        }

        // 21. DELETE /api/recruiting/job-prompts/:jobKey
        const jobPromptDelMatch = /^\/api\/recruiting\/job-prompts\/([^/]+)$/.exec(cleanPath)
        if (method === 'DELETE' && jobPromptDelMatch) {
          const jobKey = decodeURIComponent(jobPromptDelMatch[1])
          const result = await jobPromptStore.remove(jobKey)
          return jsonOk({ ok: true, data: result, ...result })
        }

        // 22. GET /api/recruiting/cli/status
        if (method === 'GET' && cleanPath === '/api/recruiting/cli/status') {
          if (!deps.cliRuntimeManager) {
            return jsonError(503, 'CLI_MANAGER_UNAVAILABLE', '当前环境未启用四平台 CLI 运行时管理器')
          }
          const status = await deps.cliRuntimeManager.getStatus()
          return jsonOk({ ok: true, data: status, ...status })
        }

        // 23. POST /api/recruiting/cli/update
        if (method === 'POST' && cleanPath === '/api/recruiting/cli/update') {
          if (!deps.cliRuntimeManager) {
            return jsonError(503, 'CLI_MANAGER_UNAVAILABLE', '当前环境未启用四平台 CLI 运行时管理器')
          }
          const parsed = cliUpdateBodySchema.parse(req.body ?? {})
          const result = await deps.cliRuntimeManager.updateCli(parsed)
          return jsonOk({ ...result, data: result })
        }

        // 24. GET /api/recruiting/beisen/status
        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/status') {
          if (!deps.beisenService) {
            return jsonError(503, 'BEISEN_SERVICE_UNAVAILABLE', '当前环境未启用北森 OpenAPI 流程服务')
          }
          const status = await deps.beisenService.getStatus()
          return jsonOk({ ok: true, data: status, ...status })
        }

        // 25. GET /api/recruiting/dingtalk/status
        if (method === 'GET' && cleanPath === '/api/recruiting/dingtalk/status') {
          if (!deps.dingtalkHmService) {
            return jsonError(503, 'DINGTALK_HM_SERVICE_UNAVAILABLE', '当前环境未启用钉钉用人部门追问服务')
          }
          const status = await deps.dingtalkHmService.getStatus()
          return jsonOk({ ok: true, data: status, ...status })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/preferences') {
          const cfg = await configStore.getConfig()
          const prefs = { dispatcherSummaryOnly: cfg.dispatcherSummaryOnly }
          return jsonOk({ ok: true, data: prefs, ...prefs })
        }

        if (method === 'PATCH' && cleanPath === '/api/recruiting/preferences') {
          const bodySchema = z.object({
            dispatcherSummaryOnly: z.boolean().optional()
          })
          const parsed = bodySchema.parse(req.body ?? {})
          const updated = await configStore.updateConfig({
            ...(parsed.dispatcherSummaryOnly !== undefined
              ? { dispatcherSummaryOnly: parsed.dispatcherSummaryOnly }
              : {})
          })
          const prefs = { dispatcherSummaryOnly: updated.dispatcherSummaryOnly }
          return jsonOk({ ok: true, data: prefs, ...prefs })
        }

        // 26. Sales Commission Specialist routes (`/api/recruiting/commission/*`, owner-only)
        if (cleanPath.startsWith('/api/recruiting/commission/')) {
          if (!deps.commissionRuntimeManager) {
            return jsonError(
              503,
              'COMMISSION_MANAGER_UNAVAILABLE',
              '当前环境未启用销售提成专员连接与技能热更新服务'
            )
          }
          const mgr = deps.commissionRuntimeManager

          if (method === 'GET' && cleanPath === '/api/recruiting/commission/status') {
            const verify = req.query?.verify !== '0' && req.query?.verify !== 'false'
            const status = await mgr.getStatus(verify)
            return jsonOk({ ok: true, data: status, ...status })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/auth/start') {
            const bodySchema = z
              .object({
                label: z.string().min(1).max(64).optional(),
                openBrowser: z.boolean().optional()
              })
              .default({})
            const parsed = bodySchema.parse(req.body ?? {})
            const flow = await mgr.startPlatformAuth(parsed)
            return jsonOk({ ok: true, data: flow, ...flow })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/auth/cancel') {
            const res = mgr.cancelPlatformAuth()
            return jsonOk({ ok: true, data: res, ...res })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/auth/logout') {
            const res = await mgr.logoutPlatform()
            return jsonOk({ ok: true, data: res, ...res })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/horizon/login') {
            const flow = await mgr.startHorizonLogin()
            return jsonOk({ ok: true, data: flow, ...flow })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/horizon/cancel') {
            const res = mgr.cancelHorizonLogin()
            return jsonOk({ ok: true, data: res, ...res })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/horizon/logout') {
            const res = await mgr.logoutHorizon()
            return jsonOk({ ok: true, data: res, ...res })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/skill/update') {
            const result = await mgr.updateSkillBundle()
            return jsonOk({ ...result, data: result })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/bot/ensure') {
            const bodySchema = z
              .object({
                applyVisualDefaults: z.boolean().optional(),
                upgradeExistingOnly: z.boolean().optional()
              })
              .default({})
            const parsed = bodySchema.parse(req.body ?? {})
            const result = await mgr.ensureCommissionBot(parsed)
            return jsonOk({ ...result, data: result })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/workspace/open') {
            const result = await mgr.openWorkspaceInFinder()
            return jsonOk({ ok: true, data: result, ...result })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/commission/workspace/new-topic') {
            const result = await mgr.startNewWorkspaceTopic()
            return jsonOk({ ...result, data: result })
          }
        }

        // 27. Multi-HR Public Mobile Relay routes (`/api/recruiting/mobile-relay/*`, owner-only)
        if (cleanPath.startsWith('/api/recruiting/mobile-relay/')) {
          if (method === 'GET' && cleanPath === '/api/recruiting/mobile-relay/status') {
            const verify = query.verify !== '0' && query.verify !== 'false'
            const status = await mobileRelayService.getStatus(verify)
            return jsonOk({ ok: true, data: status, ...status })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/mobile-relay/pair') {
            const pair = await mobileRelayService.issuePairCode()
            return jsonOk({ ...pair, data: pair })
          }

          if (method === 'POST' && cleanPath === '/api/recruiting/mobile-relay/revoke') {
            const bodySchema = z.object({
              id: z.string().min(1).max(128)
            })
            const parsed = bodySchema.parse(req.body ?? {})
            const status = await mobileRelayService.revokeDevice(parsed.id)
            return jsonOk({ ok: true, data: status, ...status })
          }
        }

        return jsonError(404, 'ROUTE_NOT_FOUND', `未匹配路由：${method} ${cleanPath}`)
      } catch (err) {
        return mapErrorToResponse(err)
      }
    }
  }
}

async function readNodeRequestJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return undefined
  return JSON.parse(raw) as unknown
}

/**
 * Node `http` middleware adapter so M2 can mount `/api/recruiting/*` onto DSH Host HTTP server in one line.
 * Returns `true` if handled, `false` if the path does not belong to `/api/recruiting`.
 */
export function createNodeHttpHandler(router: RecruitingHttpRouter) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const rawUrl = req.url || '/'
    const parsedUrl = new URL(rawUrl, 'http://127.0.0.1')
    if (!parsedUrl.pathname.startsWith('/api/recruiting')) {
      return false
    }

    const query: Record<string, string | undefined> = {}
    for (const [key, value] of parsedUrl.searchParams.entries()) {
      query[key] = value
    }

    let body: unknown = undefined
    const method = (req.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await readNodeRequestJsonBody(req)
      } catch {
        const invalidResp = jsonError(400, 'INVALID_JSON_BODY', '请求体不是有效的 JSON')
        res.writeHead(invalidResp.status, invalidResp.headers)
        res.end(JSON.stringify(invalidResp.body))
        return true
      }
    }

    const response = await router.handleRequest({
      method,
      path: parsedUrl.pathname,
      query,
      body
    })
    if (response.rawBody !== undefined) {
      res.writeHead(response.status, {
        ...response.headers,
        'content-length': String(response.rawBody.byteLength)
      })
      res.end(response.rawBody)
      return true
    }
    res.writeHead(response.status, response.headers)
    res.end(JSON.stringify(response.body))
    return true
  }
}

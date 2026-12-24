import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import {
  beisenPhoneCancelBodySchema,
  beisenPhoneContinueBodySchema,
  beisenPhoneExecuteBodySchema,
  beisenPhonePreflightSlotsBodySchema,
  beisenPhonePreviewBodySchema,
  beisenPhoneReadbackBodySchema,
  beisenWebSyncRequestSchema,
  bindFromHistoryInputSchema,
  browserSessionSnapshotSchema,
  calibrateJobPromptInputSchema,
  generateJobPromptInputSchema,
  humanCalibrationVerdictSchema,
  jobPromptPlatformSchema,
  platformIdSchema,
  rollbackJobPromptInputSchema,
  upsertJobPromptInputSchema,
  zhiyuReviewerProfileSnapshotSchema,
  zhiyuSyncResultsInputSchema
} from '../shared/schemas.js'
import {
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  formatPlatformDisabledMessage,
  makeChannelSlotKey
} from '../shared/channels.js'
import {
  classifyHumanJudgment,
  isVisibleInCalibrationWorkbench,
  type HumanFilterValue
} from '../shared/calibration-semantics.js'
import {
  normalizeAccountId,
  toCandidateAccountKey
} from '../shared/account-display.js'
import { parseCalibrationJobKey } from '../shared/calibration-scope.js'
import {
  buildConfiguredAccountsSnapshot,
  enrichCaptureBatchListWithAccounts,
  enrichJobPromptListWithAccounts
} from './services/configured-accounts-projector.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT,
  type BeisenPersonalWebState,
  type CandidateDecision,
  type CaptureBatchListResponse,
  type CaptureBatchView,
  type ChannelAccountSlotStatusView,
  type ChannelAccountsListResponse,
  type ChannelSessionStatus,
  type GuidePlatformReadinessItem,
  type GuideReadinessSubsystem,
  type JobPromptListResponse,
  type JobPromptPlatform,
  type JobPromptPlatformSyncItem,
  type JobPromptRecord,
  type LiepinOnlineExportFormat,
  type PlatformId,
  type RecruitingGuideReadinessResponse,
  type ResolvedChannelAccountSlot,
  type ReviewCandidate,
  type SourcingChannel,
  type ZhiyuScreeningStatus
} from '../shared/types.js'
import { executeWithPreExecuteGuard } from './guard-policy.js'
import { extractLocalAttachmentText } from './services/attachment-text-extractor.js'
import { CaptureBatchStore } from './services/capture-batch-store.js'
import type { BeisenWorkflowService } from './services/beisen-service.js'
import type { BeisenMavensPhoneService } from './services/beisen-mavens-phone-service.js'
import type { BeisenPhoneAutoPoller } from './services/beisen-phone-poller.js'
import type { BeisenPhonePreflightService } from './services/beisen-phone-preflight-service.js'
import type { BotVisibilityReconciler } from './services/bot-visibility-reconciler.js'
import type { AccountBotService } from './services/account-bot-service.js'
import { BeisenWebProtocolError } from './services/beisen-web-quark.js'
import type { DingTalkHmService } from './services/dingtalk-hm-service.js'
import {
  computeSlotAiReadiness,
  createPlatformProtocolClient,
  type ChannelSessionCoordinator
} from './services/channel-coordinator.js'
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
import { IncidentReporter } from './services/incident-reporter.js'
import type { RoundHygieneSupervisor } from './services/round-hygiene-supervisor.js'
import type { ColdStartTurnWatchdog } from './services/cold-start-turn-guard.js'
import type { RoleToolApplicationDiagnostic } from './services/role-tool-profile.js'
import type { RoundProgressTracker } from './services/round-progress-tracker.js'
import type { SpecialistBlockerWatcher } from './services/specialist-blocker-watcher.js'
import { MobileRelayError, MobileRelayService } from './services/mobile-relay-service.js'
import type { CommandExecutor, NodeCliRunner } from './services/node-cli-runner.js'
import { redactSecrets } from './services/secret-store.js'
import { ingestDiscoveredWorkspaceCaptureDirs } from './services/shell-resume-ingestor.js'
import {
  TalentPoolStore,
  type ResolvedArchivedAttachment
} from './services/talent-pool-store.js'
import {
  ZhiyuClientError,
  type PushBatchResult,
  type ZhiyuClient
} from './services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from './services/zhiyu-feedback-sync-service.js'
import { ZhiyuPushService } from './services/zhiyu-push-service.js'

export const MAX_MOBILE_ATTACHMENT_BYTES = 30 * 1024 * 1024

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
  streamAttachment?: ResolvedArchivedAttachment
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
  zhiyuPushService?: ZhiyuPushService
  zhiyuFeedbackSyncService?: ZhiyuFeedbackSyncService
  cliRunner?: NodeCliRunner
  cliRuntimeManager?: CliRuntimeManager
  commissionRuntimeManager?: CommissionRuntimeManager
  beisenService?: BeisenWorkflowService
  beisenMavensPhoneService?: BeisenMavensPhoneService
  beisenPhonePreflightService?: BeisenPhonePreflightService
  beisenPhonePoller?: BeisenPhoneAutoPoller
  dingtalkHmService?: DingTalkHmService
  mobileRelayService?: MobileRelayService
  incidentReporter?: IncidentReporter
  blockerWatcher?: SpecialistBlockerWatcher
  botVisibilityReconciler?: BotVisibilityReconciler
  accountBotService?: AccountBotService
  roundProgressTracker?: RoundProgressTracker
  roundHygieneSupervisor?: RoundHygieneSupervisor
  coldStartTurnWatchdog?: ColdStartTurnWatchdog
  getRoleToolDiagnostics?: () => readonly RoleToolApplicationDiagnostic[]
  diagnosticsExecutor?: CommandExecutor
  /** Optional local-only override for Sales Commission visibility in HR User Guide. */
  isCommissionVisible?: () => boolean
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
  reason: z.string().optional(),
  accountId: z.string().min(1).max(32).optional()
})

const channelClearStopBodySchema = z.object({
  confirmVerified: z.boolean().optional(),
  note: z.string().max(300).optional(),
  snapshot: browserSessionSnapshotSchema.optional(),
  accountId: z.string().min(1).max(32).optional()
})

const channelReconcileStaleLockBodySchema = z.object({
  accountId: z.string().min(1).max(32).optional(),
  requestId: z.string().min(1).max(120).optional(),
  requestIds: z.array(z.string().min(1).max(120)).max(200).optional(),
  settleAllHistorical: z.boolean().optional(),
  note: z.string().max(300).optional(),
  confirmDisposition: z
    .enum([
      'confirmed-not-sent',
      'confirmed-sent',
      'abandoned-no-retry',
      'confirmed_not_sent',
      'confirmed_sent',
      'abandoned_no_retry'
    ])
    .optional(),
  reason: z.string().max(300).optional()
})

const channelDisconnectWebviewBodySchema = z
  .object({
    accountId: z.string().min(1).max(32).optional()
  })
  .default({})

const channelAcknowledgeCollisionBodySchema = z
  .object({
    accountId: z.string().min(1).max(32).optional(),
    slotKey: z.string().min(1).max(64).optional()
  })
  .default({})

const createAccountSlotBodySchema = z
  .object({
    label: z.string().min(1).max(40).optional(),
    accountId: z.string().min(1).max(32).optional(),
    autoCreateBot: z.boolean().optional()
  })
  .default({})

const removeAccountSlotBodySchema = z
  .object({
    botAction: z.enum(['park', 'delete']).optional()
  })
  .default({})

const provisionAccountBotBodySchema = z
  .object({
    forceRestore: z.boolean().optional()
  })
  .default({})

const updateAccountSlotBodySchema = z.object({
  label: z.string().min(1).max(40).optional(),
  isDefault: z.boolean().optional()
})

const zhiyuAuthStartBodySchema = z
  .object({
    deviceName: z.string().min(1).max(100).optional()
  })
  .default({})

const zhiyuAuthPollBodySchema = z.object({
  deviceCode: z.string().min(1)
})

export const patchCandidateBodySchema = z.object({
  decision: z.enum(['recommend', 'review', 'reject']).optional(),
  draftReason: z.string().optional(),
  aiDecision: z.enum(['recommend', 'review', 'reject']).optional(),
  humanVerdict: humanCalibrationVerdictSchema.optional(),
  calibrationNote: z.string().max(1_000).optional(),
  calibrationNoteSource: z.enum(['hr_manual']).nullable().optional(),
  batchId: z.string().min(1).optional(),
  platform: platformIdSchema.optional(),
  accountId: z.string().min(1).optional()
})

export const pushBatchBodySchema = z.object({
  roundId: z.string().nullable().optional(),
  platform: platformIdSchema.default('liepin'),
  accountId: z.string().min(1).optional(),
  accountLabel: z.string().min(1).optional(),
  candidateUids: z.array(z.string().min(1)).min(1),
  reviewerIds: z.array(z.string().min(1)).min(1),
  reviewerProfiles: z.array(zhiyuReviewerProfileSnapshotSchema).max(20).optional(),
  account: z.string().min(1).optional(),
  title: z.string().optional(),
  jobTitle: z.string().min(1).max(200).optional(),
  recommendedJobTitle: z.string().trim().min(1).max(200).optional(),
  recommendedJobKey: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine(
      (v) => !v.includes('\0') && !v.includes('..') && !v.includes('/') && !v.includes('\\'),
      { message: 'recommendedJobKey 包含非法路径字符' }
    )
    .optional(),
  reportMarkdown: z.string().optional(),
  confirmedByUser: z.boolean(),
  requestId: z.string().min(1).optional(),
  appendTo: z.string().min(1).max(200).optional(),
  revisionReason: z.string().min(1).max(5000).optional(),
  allowCrossPlatformDuplicatePush: z.boolean().optional().default(false)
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

export function jsonOk(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): HttpResponseLike {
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

export function jsonError(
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

export function mapErrorToResponse(err: unknown): HttpResponseLike {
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
  if (err instanceof BeisenWebProtocolError) {
    const status =
      err.code === 'BEISEN_WEB_AUTH_EXPIRED'
        ? 401
        : err.code === 'BEISEN_PHONE_OUTSIDE_CALLING_WINDOW'
          ? 403
          : err.code === 'BEISEN_PHONE_CALL_NOT_FOUND'
            ? 404
            : err.code === 'BEISEN_PHONE_ACTIVE_CALL_EXISTS' ||
                err.code === 'OPERATION_ALREADY_ATTEMPTED_READ_HISTORY'
              ? 409
              : err.code === 'BEISEN_WEB_OUTCOME_UNKNOWN'
                ? 502
                : 400
    return jsonError(status, err.code, err.message, {
      remediation: err.remediation ?? null,
      ...(err.details ? { details: err.details } : {})
    })
  }
  const errorObj = err as Error & { code?: string; details?: Record<string, unknown> }
  const code = errorObj.code || 'INTERNAL_ERROR'
  if (errorObj.message.startsWith('INVALID_JOB_KEY')) {
    return jsonError(400, 'INVALID_JOB_KEY', errorObj.message)
  }
  if (errorObj.message.startsWith('AUTO_PUSH_REQUIRES_CALIBRATED_JOB')) {
    return jsonError(400, 'AUTO_PUSH_REQUIRES_CALIBRATED_JOB', errorObj.message)
  }
  if (errorObj.message.startsWith('AUTO_PUSH_REVIEWER_REQUIRED')) {
    return jsonError(400, 'AUTO_PUSH_REVIEWER_REQUIRED', errorObj.message)
  }
  if (
    code === 'ACCOUNT_SLOT_LIMIT_EXCEEDED' ||
    code === 'INVALID_ACCOUNT_SLOT_ID' ||
    code === 'INVALID_SLOT_KEY' ||
    code === 'SLOT_KEY_ACCOUNT_MISMATCH' ||
    code === 'CANNOT_REMOVE_DEFAULT_ACCOUNT_SLOT' ||
    code === 'STALE_LOCK_REASON_REQUIRED' ||
    code === 'RECONCILE_REASON_REQUIRED' ||
    code === 'COLLISION_ACKNOWLEDGE_UNSUPPORTED' ||
    code === 'COLLISION_DIAGNOSTICS_UNSAFE_PATH'
  ) {
    return jsonError(400, code, errorObj.message)
  }
  if (code === 'ENOENT' || code === 'ACCOUNT_SLOT_NOT_FOUND' || /NOT_FOUND/.test(errorObj.message)) {
    return jsonError(404, code, errorObj.message)
  }
  if (code === PLATFORM_DISABLED_ON_DEVICE_CODE) {
    return jsonError(403, code, errorObj.message)
  }
  if (
    code === 'ACCOUNT_DIAGNOSTICS_LOCK_TIMEOUT' ||
    code === 'POST_CLEAR_LOCK_TIMEOUT' ||
    code === 'PLATFORM_STOP_LOCK_TIMEOUT'
  ) {
    return jsonError(
      503,
      code,
      errorObj.message,
      errorObj.details ? { details: errorObj.details } : {}
    )
  }
  if (
    code === 'ACCOUNT_LOCK_ACTIVE_PID' ||
    code === 'RECONCILE_SUBMISSION_EXISTS' ||
    code === 'RECONCILE_CONFLICT_PLATFORM_ACCEPTED' ||
    code === 'STALE_LOCK_HAS_SUBMISSION' ||
    code === 'STALE_LOCK_RECONCILE_CONFLICT' ||
    code === 'STALE_LOCK_RECONCILE_UNVERIFIED' ||
    code === 'STALE_LOCK_ABANDON_RECENT_REFUSED' ||
    code === 'CHANNEL_NOT_ENABLED' ||
    code === 'CHANNEL_NOT_LOGGED_IN' ||
    code === 'CHANNEL_BUSY_AI_RUNNING' ||
    code === 'CHANNEL_LOCKED_BY_AI_SESSION' ||
    code === 'CHANNEL_SESSION_TURN_ACTIVE' ||
    code === 'CHANNEL_CONFLICT_ACTIVE_TASK' ||
    code === 'DUPLICATE_PLATFORM_ACCOUNT' ||
    code === 'ACCOUNT_SLOT_AI_RUNNING' ||
    code === 'ACCOUNT_SLOT_ALREADY_EXISTS' ||
    code === 'LOGIN_IDENTITY_MISMATCH' ||
    code === 'LIEPIN_COOKIES_INCOMPLETE' ||
    code === 'BOSS_COOKIES_INCOMPLETE' ||
    code === 'ZHILIAN_COOKIES_INCOMPLETE' ||
    code === '51JOB_COOKIES_INCOMPLETE' ||
    code === 'FIFTYONEJOB_LOGIN_REQUIRED' ||
    code === 'FIFTYONEJOB_LOGIN_IDENTITY_UNVERIFIED' ||
    code === 'POST_CLEAR_COOLDOWN_ACTIVE' ||
    code === 'CLEAR_ALREADY_IN_PROGRESS' ||
    code === 'ACCOUNT_DIAGNOSTICS_CORRUPT' ||
    code === 'ACCOUNT_DIAGNOSTICS_LOCK_LOST' ||
    code === 'COLLISION_DIAGNOSTICS_CORRUPT' ||
    code === 'COLLISION_DIAGNOSTICS_LOCK_BUSY' ||
    code === 'COLLISION_DIAGNOSTICS_AMBIGUOUS_STATE_DIR' ||
    code === 'INVALID_ACCOUNT_STATE_BINDING' ||
    code === 'AMBIGUOUS_ACCOUNT_STATE_BINDING' ||
    code === 'NEW_RISK_STOP_DETECTED' ||
    code === 'WORKSPACE_CLEAR_HOLD_FAILED' ||
    code === 'TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED'
  ) {
    return jsonError(
      409,
      code,
      errorObj.message,
      errorObj.details ? { details: errorObj.details } : {}
    )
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

function buildAttachmentContentDisposition(filename: string): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .trim() || 'online-resume'
  const encodedUtf8 = encodeURIComponent(filename)
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`
}

const exportOnlineResumeBodySchema = z
  .object({
    format: z.enum(['pdf', 'word']).optional()
  })
  .default({})

function stableShortHashHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function buildHostDirectPushRoundId(
  platform: PlatformId,
  jobTitle?: string | null,
  accountId?: string | null
): string {
  const normalizedJob = (jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const suffix = normalizedJob ? stableShortHashHex(normalizedJob) : 'general'
  const normAcc = normalizeAccountId(accountId)
  if (normAcc !== DEFAULT_ACCOUNT_SLOT_ID) {
    const safeAcc = normAcc.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 24) || 'slot'
    return `direct-push-${platform}-${safeAcc}-${suffix}`
  }
  return `direct-push-${platform}-${suffix}`
}

function etagMatchesIfNoneMatch(
  headerValue: string | string[] | undefined,
  etag: string
): boolean {
  if (!headerValue) return false
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue
  if (!raw.trim()) return false
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*') return true
    const normalized = token.replace(/^W\//i, '').trim()
    if (normalized === etag) return true
  }
  return false
}

async function computeFileSha256Streaming(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = fsSync.createReadStream(filePath)
    stream.on('data', (chunk) => {
      hash.update(chunk)
    })
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

function sendAttachmentJsonError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string
): void {
  if (res.headersSent) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff'
  })
  res.end(
    JSON.stringify({
      ok: false,
      code,
      error: message
    })
  )
}

/**
 * Shared streaming attachment helper for both main desktop `http-api.ts` and `RecruitingMobileBridge`.
 * Enforces 1B..30MB size guard (413 ATTACHMENT_TOO_LARGE), ETag `"sha256-..."` / `If-None-Match` 304,
 * and `fs.createReadStream` output with FD-leak cleanup on client abort.
 */
export async function streamVerifiedAttachment(
  req: IncomingMessage,
  res: ServerResponse,
  resolved: ResolvedArchivedAttachment
): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(resolved.filePath)
  } catch {
    sendAttachmentJsonError(res, 404, 'ATTACHMENT_NOT_FOUND', '附件原件不存在或不可读取。')
    return
  }

  if (!stat.isFile()) {
    sendAttachmentJsonError(res, 404, 'ATTACHMENT_NOT_FOUND', '附件原件路径无效。')
    return
  }

  if (stat.size < 1) {
    sendAttachmentJsonError(res, 422, 'ATTACHMENT_SIZE_INVALID', '附件原件为空文件，无法预览。')
    return
  }

  if (stat.size > MAX_MOBILE_ATTACHMENT_BYTES) {
    sendAttachmentJsonError(
      res,
      413,
      'ATTACHMENT_TOO_LARGE',
      `附件原件超过 30MB 上限（当前 ${(stat.size / (1024 * 1024)).toFixed(1)} MB），不支持流式预览。`
    )
    return
  }

  let sha256 = (resolved.sha256 || '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    try {
      sha256 = await computeFileSha256Streaming(resolved.filePath)
    } catch {
      sendAttachmentJsonError(res, 500, 'ATTACHMENT_UNREADABLE', '读取附件原件失败。')
      return
    }
  }

  const etag = `"sha256-${sha256}"`
  const ifNoneMatch = req.headers?.['if-none-match']
  if (etagMatchesIfNoneMatch(ifNoneMatch, etag)) {
    res.writeHead(304, {
      etag,
      'x-attachment-sha256': sha256,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff'
    })
    res.end()
    return
  }

  const responseHeaders: Record<string, string> = {
    'content-type': resolved.mimeType || 'application/octet-stream',
    'content-length': String(stat.size),
    'content-disposition': buildInlineContentDisposition(resolved.filename),
    etag,
    'x-attachment-sha256': sha256,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff'
  }

  const supportsStreamingPipe =
    typeof (res as unknown as { write?: unknown }).write === 'function' &&
    typeof (res as unknown as { on?: unknown }).on === 'function'

  if (!supportsStreamingPipe) {
    // Compatibility path for minimal unit-test ServerResponse fakes that only implement writeHead/end
    const chunks: Buffer[] = []
    const readStream = fsSync.createReadStream(resolved.filePath)
    const onReqClose = () => {
      if ((req as { aborted?: boolean; destroyed?: boolean }).aborted || req.socket?.destroyed) {
        if (!readStream.destroyed) readStream.destroy()
      }
    }
    req.on?.('close', onReqClose)
    try {
      for await (const chunk of readStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      res.writeHead(200, responseHeaders)
      res.end(Buffer.concat(chunks))
    } catch {
      sendAttachmentJsonError(res, 500, 'ATTACHMENT_UNREADABLE', '流式读取附件原件失败。')
    } finally {
      req.off?.('close', onReqClose)
    }
    return
  }

  res.writeHead(200, responseHeaders)

  await new Promise<void>((resolve) => {
    let settled = false
    const readStream = fsSync.createReadStream(resolved.filePath)
    const finish = () => {
      if (settled) return
      settled = true
      req.off?.('aborted', onAbort)
      req.off?.('close', onReqClose)
      res.off?.('close', onResClose)
      res.off?.('finish', finish)
      resolve()
    }
    const onAbort = () => {
      if (!readStream.destroyed) {
        readStream.destroy()
      }
      finish()
    }
    const onReqClose = () => {
      // In Node 18+, IncomingMessage emits 'close' after reading an empty GET body;
      // only destroy the file stream if the client actually aborted or socket closed prematurely.
      if (
        ((req as { aborted?: boolean }).aborted || req.socket?.destroyed) &&
        !res.writableEnded
      ) {
        onAbort()
      }
    }
    const onResClose = () => {
      if (!res.writableEnded) {
        onAbort()
      } else {
        finish()
      }
    }

    req.on?.('aborted', onAbort)
    req.on?.('close', onReqClose)
    res.on?.('close', onResClose)
    res.on?.('finish', finish)
    readStream.on('error', () => {
      if (!res.writableEnded) {
        res.destroy?.()
      }
      finish()
    })
    readStream.pipe(res)
  })
}

function stripCandidateRawResumeText(candidate: ReviewCandidate): ReviewCandidate {
  if (candidate.rawResumeText === undefined) return candidate
  const copy = { ...candidate }
  delete copy.rawResumeText
  return copy
}

export function filterAndProjectCaptureBatches(
  list: CaptureBatchListResponse,
  query: Record<string, string | undefined> = {},
  options: { stripRawResumeText?: boolean; includeAllArchived?: boolean } = {}
): CaptureBatchListResponse & {
  unreviewedCount: number
  humanCounts: { suitable: number; unsuitable: number; unreviewed: number }
  jobs: string[]
} {
  const stripRaw = options.stripRawResumeText ?? true
  const includeAllArchived = options.includeAllArchived ?? false

  // Compute global `jobs` dropdown options, `unreviewedCount`, and `humanCounts` across foreground-visible batches
  const jobCounts = new Map<string, number>()
  const unreviewedKeys = new Set<string>()
  const humanJudgmentByKey = new Map<string, 'suitable' | 'unsuitable' | 'unreviewed'>()
  for (const batch of list.batches) {
    const batchJob = batch.jobTitle?.trim()
    if (batchJob && batch.candidates.length === 0 && batch.status === 'running') {
      jobCounts.set(batchJob, jobCounts.get(batchJob) ?? 0)
    }
    for (const c of batch.candidates) {
      if (!includeAllArchived && !isVisibleInCalibrationWorkbench(c)) continue
      const jt =
        c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed'
          ? ''
          : (c.jobTitle ?? '').trim()
      if (jt) {
        jobCounts.set(jt, (jobCounts.get(jt) ?? 0) + 1)
      }
      const plat = c.platform ?? batch.platform
      const key = toCandidateAccountKey(plat, c.uid, c.accountId ?? batch.accountId)
      const judgment = classifyHumanJudgment(c)
      if (!humanJudgmentByKey.has(key)) {
        humanJudgmentByKey.set(key, judgment)
      }
      if (judgment === 'unreviewed') {
        unreviewedKeys.add(key)
      }
    }
  }
  const humanCounts = { suitable: 0, unsuitable: 0, unreviewed: 0 }
  for (const j of humanJudgmentByKey.values()) {
    humanCounts[j] += 1
  }
  const jobs = [...jobCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([title]) => title)
  const unreviewedCount = unreviewedKeys.size

  const platformParam = (query.platform ?? '').trim().toLowerCase()
  const platformFilter: PlatformId | null =
    platformParam === 'liepin' ||
    platformParam === 'boss' ||
    platformParam === 'zhilian' ||
    platformParam === '51job'
      ? platformParam
      : null

  const accountIdRaw = (query.accountId ?? '').trim()
  const accountIdFilter =
    accountIdRaw && accountIdRaw.toLowerCase() !== 'all' ? accountIdRaw : null

  const jobTitleRaw = (query.jobTitle ?? '').trim()
  const jobTitleFilter = jobTitleRaw && jobTitleRaw.toLowerCase() !== 'all' ? jobTitleRaw : null

  const sourceRaw = (query.sourceChannel ?? query.sourcingChannel ?? '').trim().toLowerCase()
  const sourceFilter: SourcingChannel | null =
    sourceRaw === 'recommend' || sourceRaw === 'search' || sourceRaw === 'im' ? sourceRaw : null

  const hasOriginalRaw = (query.hasOriginal ?? '').trim().toLowerCase()
  const hasOriginalFilter: boolean | null =
    hasOriginalRaw === '1' || hasOriginalRaw === 'true'
      ? true
      : hasOriginalRaw === '0' || hasOriginalRaw === 'false'
        ? false
        : null

  const humanFilterRaw = (query.humanFilter ?? '').trim().toLowerCase()
  const humanFilter: Exclude<HumanFilterValue, 'all'> | null =
    humanFilterRaw === 'suitable' ||
    humanFilterRaw === 'unsuitable' ||
    humanFilterRaw === 'unreviewed'
      ? humanFilterRaw
      : null

  const calibrationRaw = (query.calibration ?? '').trim().toLowerCase()
  const calibrationFilter =
    calibrationRaw && calibrationRaw !== 'all' ? calibrationRaw : null

  const zhiyuStatusRaw = (query.zhiyuStatus ?? '').trim().toLowerCase()
  const zhiyuStatusFilter: ZhiyuScreeningStatus | null =
    zhiyuStatusRaw === 'interview' ||
    zhiyuStatusRaw === 'reject' ||
    zhiyuStatusRaw === 'hold' ||
    zhiyuStatusRaw === 'pending'
      ? zhiyuStatusRaw
      : null

  const searchQ = (query.q ?? '').trim().toLowerCase()

  const limitNum = query.limit ? Number(query.limit) : NaN
  const limitFilter =
    Number.isFinite(limitNum) && limitNum > 0 ? Math.min(200, Math.trunc(limitNum)) : null

  const hasNarrowingFilter = Boolean(
    accountIdFilter ||
      jobTitleFilter ||
      sourceFilter ||
      hasOriginalFilter !== null ||
      humanFilter ||
      calibrationFilter ||
      zhiyuStatusFilter ||
      searchQ
  )

  const filteredBatches: CaptureBatchView[] = []
  const uniqueFilteredKeys = new Set<string>()
  let totalBatchEntries = 0

  for (const batch of list.batches) {
    if (platformFilter && batch.platform !== platformFilter) {
      continue
    }

    const matchedCandidates: ReviewCandidate[] = []
    for (const c of batch.candidates) {
      if (!includeAllArchived && !isVisibleInCalibrationWorkbench(c)) continue

      const candPlatform = c.platform ?? batch.platform
      if (platformFilter && candPlatform !== platformFilter) continue

      if (accountIdFilter) {
        const candAccountId = (c.accountId ?? batch.accountId ?? DEFAULT_ACCOUNT_SLOT_ID).trim() || DEFAULT_ACCOUNT_SLOT_ID
        if (candAccountId !== accountIdFilter) continue
      }

      if (jobTitleFilter) {
        const candJob =
          c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed'
            ? ''
            : (c.jobTitle ?? '').trim()
        if (candJob !== jobTitleFilter) continue
      }

      if (sourceFilter && c.sourcingChannel !== sourceFilter) continue

      if (hasOriginalFilter !== null) {
        const hasVerifiedOriginal =
          c.attachment.kind === 'original_attachment' && c.attachment.verified === true
        if (hasVerifiedOriginal !== hasOriginalFilter) continue
      }

      const judgment = classifyHumanJudgment(c)
      if (humanFilter && judgment !== humanFilter) {
        continue
      }

      if (calibrationFilter) {
        const verdict = c.humanVerdict ?? 'unreviewed'
        if (calibrationFilter === 'unreviewed' || calibrationFilter === 'pending') {
          if (judgment !== 'unreviewed') continue
        } else if (calibrationFilter === 'reviewed') {
          if (judgment === 'unreviewed') continue
        } else if (calibrationFilter === 'suitable' || calibrationFilter === 'agreed') {
          if (judgment !== 'suitable') continue
        } else if (
          calibrationFilter === 'unsuitable' ||
          calibrationFilter === 'rejected' ||
          calibrationFilter === 'mismatch'
        ) {
          if (judgment !== 'unsuitable') continue
        } else if (verdict !== calibrationFilter) {
          continue
        }
      }

      if (zhiyuStatusFilter) {
        const effectiveZhiyuStatus: ZhiyuScreeningStatus | null =
          c.zhiyuScreening?.aggregatedStatus ??
          (c.pushState?.status === 'succeeded' ? 'pending' : null)
        if (effectiveZhiyuStatus !== zhiyuStatusFilter) continue
      }

      if (searchQ) {
        const haystack = [
          c.name,
          c.jobTitle,
          batch.jobTitle,
          c.currentTitle,
          c.company,
          c.education,
          c.city,
          c.summary,
          c.draftReason,
          c.calibrationNote,
          ...c.evidence.map((e) => `${e.claim} ${e.sourceQuote}`),
          ...c.gaps
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        if (!haystack.includes(searchQ)) continue
      }

      const projected = stripRaw ? stripCandidateRawResumeText(c) : { ...c }
      projected.humanJudgment = judgment
      matchedCandidates.push(projected)
      uniqueFilteredKeys.add(
        toCandidateAccountKey(candPlatform, c.uid, c.accountId ?? batch.accountId)
      )
    }

    if (matchedCandidates.length === 0) {
      if (hasNarrowingFilter || batch.status !== 'running') {
        continue
      }
    }

    totalBatchEntries += matchedCandidates.length
    filteredBatches.push({
      ...batch,
      candidateCount: matchedCandidates.length,
      candidates: matchedCandidates
    })

    if (limitFilter !== null && filteredBatches.length >= limitFilter) {
      break
    }
  }

  return {
    batches: filteredBatches,
    totalUniqueCandidates: uniqueFilteredKeys.size,
    totalBatchEntries,
    unreviewedCount,
    humanCounts,
    jobs,
    ...(list.configuredAccounts !== undefined
      ? { configuredAccounts: list.configuredAccounts }
      : {}),
    ...(list.zhiyuLastSyncAt !== undefined ? { zhiyuLastSyncAt: list.zhiyuLastSyncAt } : {}),
    ...(list.zhiyuDegradedError !== undefined ? { zhiyuDegradedError: list.zhiyuDegradedError } : {})
  }
}

export async function executeZhiyuPush(
  deps: {
    configStore: ConfigStore
    talentPoolStore: TalentPoolStore
    captureBatchStore: CaptureBatchStore
    zhiyuClient: ZhiyuClient
    zhiyuPushService?: ZhiyuPushService
  },
  rawBody: unknown
): Promise<{
  result: PushBatchResult
  resolvedRoundId: string
  platform: PlatformId
  candidateUids: string[]
}> {
  const parsed = pushBatchBodySchema.parse(rawBody)
  const service =
    deps.zhiyuPushService ??
    new ZhiyuPushService({
      configStore: deps.configStore,
      talentPoolStore: deps.talentPoolStore,
      captureBatchStore: deps.captureBatchStore,
      zhiyuClient: deps.zhiyuClient
    })
  const result = await service.executePushForHttp(parsed)
  return {
    result,
    resolvedRoundId: result.transaction.roundId,
    platform: parsed.platform,
    candidateUids: result.transaction.candidateUids
  }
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
  const incidentReporter = deps.incidentReporter ?? new IncidentReporter({ configStore })
  const zhiyuPushService =
    deps.zhiyuPushService ??
    new ZhiyuPushService({
      configStore,
      talentPoolStore,
      captureBatchStore,
      zhiyuClient,
      coordinator
    })
  const zhiyuFeedbackSyncService =
    deps.zhiyuFeedbackSyncService ??
    new ZhiyuFeedbackSyncService({
      configStore,
      talentPoolStore,
      zhiyuClient
    })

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
            roundProgressTracker: deps.roundProgressTracker,
            blockerWatcher: deps.blockerWatcher,
            coldStartTurnWatchdog: deps.coldStartTurnWatchdog,
            getRoleToolDiagnostics: deps.getRoleToolDiagnostics,
            executor: diagnosticsExecutor
          })
          return jsonOk({ ok: true, data: report })
        }

        // 2. GET /api/recruiting/channels and GET /api/recruiting/channels/status
        if (
          method === 'GET' &&
          (cleanPath === '/api/recruiting/channels' || cleanPath === '/api/recruiting/channels/status')
        ) {
          await coordinator.refreshResidualLockWarnings().catch(() => undefined)
          return jsonOk({
            ok: true,
            data: {
              descriptors: coordinator.listChannels(),
              statuses: coordinator.getAllStatuses(),
              slotStatuses: coordinator.getAllSlotStatuses(),
              disabledPlatforms: configStore.getDisabledPlatformsSync(),
              enabledPlatforms: configStore.getEnabledPlatformsSync(),
              serverInstanceId: coordinator.getServerInstanceId(),
              snapshotSeq: coordinator.nextSnapshotSeq()
            }
          })
        }

        const buildSlotStatusView = (
          slot: ResolvedChannelAccountSlot,
          status: ChannelSessionStatus,
          syncedJobCount?: number,
          bot?: ChannelAccountSlotStatusView['bot']
        ): ChannelAccountSlotStatusView => {
          const hasHold =
            status.state === 'intervention_required' ||
            Boolean(status.workspaceWarning?.canClearStop) ||
            Boolean(status.workspaceWarning?.isRiskHold)
          const readiness = computeSlotAiReadiness({
            state: status.state,
            lockMode: status.lockMode,
            hasHold,
            platformDisabled: configStore.isPlatformDisabledSync(slot.platform),
            interventionCode: status.interventionCode,
            interventionReason: status.interventionReason,
            workspaceWarning: status.workspaceWarning
          })
          return {
            platform: slot.platform,
            accountId: slot.accountId,
            slotKey: slot.slotKey,
            label: slot.label,
            ...(slot.labelCustomized !== undefined ? { labelCustomized: slot.labelCustomized } : {}),
            isDefault: slot.isDefault,
            createdAt: slot.createdAt,
            partition: slot.partition,
            state: status.state,
            accountName: status.accountName,
            remoteAccountId: status.accountId,
            companyName: status.companyName,
            isAiRunning:
              status.state === 'ai_running' ||
              status.state === 'syncing_to_ai' ||
              status.state === 'pausing_ai',
            hasHold,
            aiCanExecute: readiness.aiCanExecute,
            aiReadyToTakeover: readiness.aiReadyToTakeover,
            blockedByHuman: readiness.blockedByHuman,
            blockedReason: readiness.blockedReason,
            stateMeaning: readiness.stateMeaning,
            ...(syncedJobCount !== undefined ? { syncedJobCount } : {}),
            ...(bot !== undefined ? { bot } : {}),
            status
          }
        }

        // 2b. GET /api/recruiting/channels/accounts
        if (method === 'GET' && cleanPath === '/api/recruiting/channels/accounts') {
          const allSlots = await configStore.listAllAccountSlots()
          coordinator.syncConfiguredAccountSlots(
            allSlots,
            cliRunner ? (slot) => createPlatformProtocolClient(cliRunner, slot.platform, slot) : undefined
          )
          if (cliRunner) {
            for (const list of Object.values(allSlots)) {
              for (const slot of list) {
                cliRunner.registerAccountSlot(slot)
              }
            }
          }
          await coordinator.refreshResidualLockWarnings().catch(() => undefined)
          const availableJobs = await jobPromptStore
            .listAvailableJobs({ talentPoolStore })
            .catch(() => [])
          const botSummaries = deps.accountBotService
            ? await deps.accountBotService.listSlotBotSummaries().catch(() => new Map())
            : new Map()
          const byPlatform = {} as Record<PlatformId, ChannelAccountSlotStatusView[]>
          const flatSlots: ChannelAccountSlotStatusView[] = []
          const enabledPlatforms = configStore.getEnabledPlatformsSync()
          for (const platform of enabledPlatforms) {
            const slotsForPlat = allSlots[platform] ?? []
            const views: ChannelAccountSlotStatusView[] = slotsForPlat.map((slot) => {
              const st = coordinator.getStatus(platform, slot.accountId)
              const syncedJobCount = availableJobs.filter(
                (j) =>
                  j.platform === platform &&
                  (j.accountId ?? DEFAULT_ACCOUNT_SLOT_ID) === slot.accountId &&
                  j.jobStatus !== 'offline'
              ).length
              return buildSlotStatusView(
                slot,
                st,
                syncedJobCount,
                botSummaries.get(slot.slotKey) ?? null
              )
            })
            byPlatform[platform] = views
            flatSlots.push(...views)
          }
          const responsePayload: ChannelAccountsListResponse = {
            byPlatform,
            slots: flatSlots,
            serverInstanceId: coordinator.getServerInstanceId(),
            snapshotSeq: coordinator.nextSnapshotSeq()
          }
          return jsonOk({
            ok: true,
            data: {
              ...responsePayload,
              disabledPlatforms: configStore.getDisabledPlatformsSync(),
              enabledPlatforms
            },
            ...responsePayload,
            disabledPlatforms: configStore.getDisabledPlatformsSync(),
            enabledPlatforms
          })
        }

        const rejectIfPlatformDisabled = (platform: PlatformId): HttpResponseLike | null => {
          if (!configStore.isPlatformDisabledSync(platform)) return null
          return jsonError(
            403,
            PLATFORM_DISABLED_ON_DEVICE_CODE,
            formatPlatformDisabledMessage(platform, configStore.getDisabledPlatformsSync())
          )
        }

        // 2c. POST /api/recruiting/channels/:platform/accounts
        const createAccountMatch = /^\/api\/recruiting\/channels\/([^/]+)\/accounts$/.exec(cleanPath)
        if (method === 'POST' && createAccountMatch) {
          const platform = parsePlatformParam(createAccountMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = createAccountSlotBodySchema.parse(req.body ?? {})
          const created = await configStore.addChannelAccountSlot(platform, {
            label: parsed.label,
            accountId: parsed.accountId
          })
          if (cliRunner) {
            cliRunner.registerAccountSlot(created)
          }
          const status = coordinator.registerAccountSlot(
            created,
            cliRunner ? createPlatformProtocolClient(cliRunner, platform, created) : undefined
          )
          let botSummary: ChannelAccountSlotStatusView['bot'] = null
          let botProvision:
            | {
                attempted: boolean
                ok: boolean
                action?: 'created' | 'restored' | 'existing'
                bot?: ChannelAccountSlotStatusView['bot']
                errorCode?: string
                errorMessage?: string
              }
            | undefined
          if (parsed.autoCreateBot === true && deps.accountBotService) {
            try {
              const prov = await deps.accountBotService.provisionBotForAccount({
                platform,
                accountId: created.accountId
              })
              botSummary = prov.bot
              botProvision = {
                attempted: true,
                ok: true,
                action: prov.action,
                bot: prov.bot
              }
            } catch (err) {
              // Never roll back the created account slot if bot provisioning fails
              const errObj = err as Error & { code?: string }
              botProvision = {
                attempted: true,
                ok: false,
                errorCode: errObj.code || 'BOT_PROVISION_FAILED',
                errorMessage: errObj.message || '创建专属 Bot 失败'
              }
            }
          }
          const view = buildSlotStatusView(created, status, 0, botSummary)
          return jsonOk(
            {
              ok: true,
              data: view,
              slot: view,
              ...(botProvision ? { botProvision } : {})
            },
            201
          )
        }

        // 2c-1. POST /api/recruiting/channels/:platform/accounts/provision-bots
        const batchProvisionMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/accounts\/provision-bots$/.exec(cleanPath)
        if (method === 'POST' && batchProvisionMatch) {
          const platform = parsePlatformParam(batchProvisionMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          if (!deps.accountBotService) {
            return jsonError(503, 'ACCOUNT_BOT_SERVICE_UNAVAILABLE', '账号专属 Bot 服务未就绪。')
          }
          const result = await deps.accountBotService.provisionAllUnboundSecondaryBots(platform)
          const slots = await configStore.listPlatformAccountSlots(platform)
          const summaries = await deps.accountBotService
            .listSlotBotSummaries(platform)
            .catch(() => new Map())
          const views = slots.map((slot) =>
            buildSlotStatusView(
              slot,
              coordinator.getStatus(platform, slot.accountId),
              undefined,
              summaries.get(slot.slotKey) ?? null
            )
          )
          return jsonOk({
            ...result,
            platform,
            slots: views,
            data: { platform, ...result, slots: views }
          })
        }

        // 2c-2. POST /api/recruiting/channels/:platform/accounts/:accountId/bot
        const singleProvisionMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/accounts\/([^/]+)\/bot$/.exec(cleanPath)
        if (method === 'POST' && singleProvisionMatch) {
          const platform = parsePlatformParam(singleProvisionMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          if (!deps.accountBotService) {
            return jsonError(503, 'ACCOUNT_BOT_SERVICE_UNAVAILABLE', '账号专属 Bot 服务未就绪。')
          }
          const accountId = decodeURIComponent(singleProvisionMatch[2])
          const parsed = provisionAccountBotBodySchema.parse(req.body ?? {})
          try {
            const prov = await deps.accountBotService.provisionBotForAccount({
              platform,
              accountId,
              forceRestore: parsed.forceRestore
            })
            const slots = await configStore.listPlatformAccountSlots(platform)
            const matchedSlot = slots.find((s) => s.accountId === accountId)
            const view = matchedSlot
              ? buildSlotStatusView(
                  matchedSlot,
                  coordinator.getStatus(platform, accountId),
                  undefined,
                  prov.bot
                )
              : undefined
            return jsonOk({
              ok: true,
              action: prov.action,
              bot: prov.bot,
              liveRefreshed: prov.liveRefreshed,
              ...(view ? { slot: view, data: { ...prov, slot: view } } : { data: prov })
            })
          } catch (err) {
            const errObj = err as Error & { code?: string }
            if (errObj.code === 'ACCOUNT_NOT_FOUND') {
              return jsonError(404, 'ACCOUNT_NOT_FOUND', errObj.message)
            }
            return jsonError(
              502,
              errObj.code || 'BOT_PROVISION_FAILED',
              errObj.message || '创建专属 Bot 失败'
            )
          }
        }

        // 2d. PATCH /api/recruiting/channels/:platform/accounts/:accountId
        const patchAccountMatch = /^\/api\/recruiting\/channels\/([^/]+)\/accounts\/([^/]+)$/.exec(
          cleanPath
        )
        if (method === 'PATCH' && patchAccountMatch) {
          const platform = parsePlatformParam(patchAccountMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const accountId = decodeURIComponent(patchAccountMatch[2])
          const parsed = updateAccountSlotBodySchema.parse(req.body ?? {})
          const updated = await configStore.updateChannelAccountSlot(platform, accountId, parsed)
          const allSlots = await configStore.listAllAccountSlots()
          coordinator.syncConfiguredAccountSlots(
            allSlots,
            cliRunner ? (slot) => createPlatformProtocolClient(cliRunner, slot.platform, slot) : undefined
          )
          if (cliRunner) {
            for (const slot of allSlots[platform] ?? []) {
              cliRunner.registerAccountSlot(slot)
            }
          }
          const status = coordinator.getStatus(platform, updated.accountId)
          // If label updated before QR login reveals real name, sync dedicated bot display name smoothly
          if (parsed.label && deps.accountBotService && !status.accountName?.trim()) {
            await deps.accountBotService
              .syncAccountRealName(platform, updated.accountId, null, {
                labelOverride: updated.label
              })
              .catch(() => undefined)
          }
          const summaries = deps.accountBotService
            ? await deps.accountBotService.listSlotBotSummaries(platform).catch(() => new Map())
            : new Map()
          const view = buildSlotStatusView(
            updated,
            status,
            undefined,
            summaries.get(updated.slotKey) ?? null
          )
          return jsonOk({ ok: true, data: view, slot: view })
        }

        // 2e. DELETE /api/recruiting/channels/:platform/accounts/:accountId
        const deleteAccountMatch = /^\/api\/recruiting\/channels\/([^/]+)\/accounts\/([^/]+)$/.exec(
          cleanPath
        )
        if (method === 'DELETE' && deleteAccountMatch) {
          const platform = parsePlatformParam(deleteAccountMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const accountId = decodeURIComponent(deleteAccountMatch[2])
          if (accountId === DEFAULT_ACCOUNT_SLOT_ID) {
            return jsonError(
              400,
              'CANNOT_REMOVE_DEFAULT_ACCOUNT_SLOT',
              '不允许移除主账号默认槽位。'
            )
          }
          const currentStatus = coordinator.getStatus(platform, accountId)
          if (
            currentStatus.state === 'ai_running' ||
            currentStatus.state === 'syncing_to_ai' ||
            currentStatus.state === 'pausing_ai' ||
            currentStatus.sessionTurnActive
          ) {
            return jsonError(
              409,
              'ACCOUNT_SLOT_AI_RUNNING',
              `账号「${currentStatus.accountLabel ?? accountId}」正在执行 AI 任务，请先暂停后再移除。`
            )
          }
          const bodyParsed = removeAccountSlotBodySchema.safeParse(req.body ?? {})
          const rawAction = query.botAction ?? (bodyParsed.success ? bodyParsed.data.botAction : undefined)
          const botAction: 'park' | 'delete' = rawAction === 'delete' ? 'delete' : 'park'
          const { removed, remaining } = await configStore.removeChannelAccountSlot(
            platform,
            accountId
          )
          coordinator.unregisterAccountSlot(platform, accountId)
          cliRunner?.unregisterAccountSlot(makeChannelSlotKey(platform, accountId))
          // Refresh default flags on remaining slots
          for (const slot of remaining) {
            coordinator.registerAccountSlot(slot)
            cliRunner?.registerAccountSlot(slot)
          }
          const botCleanup = deps.accountBotService
            ? await deps.accountBotService
                .handleAccountRemoved(platform, accountId, botAction)
                .catch(() => ({ action: 'none' as const }))
            : { action: 'none' as const }
          return jsonOk({
            ok: true,
            data: {
              removed,
              partition: removed.partition,
              remainingCount: remaining.length,
              botCleanup
            },
            botCleanup
          })
        }

        // 3. POST /api/recruiting/channels/:platform/sync-snapshot | sync-session (and legacy /api/recruiting/liepin/sync-session)
        const syncMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/(?:sync-snapshot|sync-session)$/.exec(cleanPath)
        if (method === 'POST' && (syncMatch || cleanPath === '/api/recruiting/liepin/sync-session')) {
          const platform: PlatformId = syncMatch ? parsePlatformParam(syncMatch[1]) : 'liepin'
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const rawBodyObj =
            req.body && typeof req.body === 'object' && !Array.isArray(req.body)
              ? (req.body as Record<string, unknown>)
              : null
          const accountId =
            query.accountId?.trim() ||
            (typeof rawBodyObj?.accountId === 'string' && rawBodyObj.accountId.trim()
              ? rawBodyObj.accountId.trim()
              : undefined)
          const snapshot = browserSessionSnapshotSchema.parse(req.body)
          if (accountId && accountId !== DEFAULT_ACCOUNT_SLOT_ID) {
            const slots = await configStore.listPlatformAccountSlots(platform)
            const matchedSlot = slots.find((s) => s.accountId === accountId)
            if (matchedSlot) {
              cliRunner?.registerAccountSlot(matchedSlot)
              coordinator.registerAccountSlot(
                matchedSlot,
                cliRunner ? createPlatformProtocolClient(cliRunner, platform, matchedSlot) : undefined
              )
            }
          }
          const isBackgroundAutoSync =
            query.source === 'auto' ||
            query.mode === 'auto' ||
            rawBodyObj?.source === 'auto' ||
            rawBodyObj?.mode === 'auto'
          const status = await coordinator.syncFromBrowserSnapshot(platform, snapshot, accountId, {
            background: isBackgroundAutoSync
          })
          if (
            status.state === 'human_gui' &&
            !status.interventionKind &&
            !status.workspaceWarning &&
            (Boolean(status.accountId) || Boolean(status.accountName))
          ) {
            const recoveryIncidentId = coordinator.getLastRecoveryIncidentForSync(
              platform,
              accountId,
              status.lastSyncedAt
            )
            if (recoveryIncidentId && !coordinator.hasOnPlatformRecoveredListener()) {
              deps.blockerWatcher?.markPlatformRecovered(platform, status.slotId ?? accountId, {
                scope: 'session_stop',
                incidentId: recoveryIncidentId
              })
            }
          }
          return jsonOk({ ok: true, data: status })
        }

        // 4. POST /api/recruiting/channels/:platform/mode
        const modeMatch = /^\/api\/recruiting\/channels\/([^/]+)\/mode$/.exec(cleanPath)
        if (method === 'POST' && modeMatch) {
          const platform = parsePlatformParam(modeMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelModeBodySchema.parse(req.body)
          const accountId = parsed.accountId ?? query.accountId?.trim() ?? undefined
          const status =
            parsed.mode === 'resume_after_intervention' || parsed.mode === 'ai_running'
              ? await coordinator.enterAiMode(platform, { lockMode: 'manual_ai', accountId })
              : parsed.mode === 'human_gui'
                ? await coordinator.takeOverToHuman(platform, {
                    reason: parsed.reason,
                    manualTakeover: true,
                    accountId
                  })
                : parsed.mode === 'release_human_takeover'
                  ? await coordinator.releaseHumanTakeover(platform, accountId)
                  : await coordinator.switchMode(platform, parsed.mode, accountId)
          if (
            (parsed.mode === 'resume_after_intervention' || parsed.mode === 'ai_running') &&
            status.state === 'ai_running' &&
            !status.interventionKind
          ) {
            deps.blockerWatcher?.markPlatformRecovered(platform, status.slotId ?? accountId, {
              scope: 'stop_only'
            })
          }
          return jsonOk({ ok: true, data: status })
        }

        // 4b. POST /api/recruiting/channels/:platform/clear-stop (HR one-click stop recovery with audit archive)
        const clearStopMatch = /^\/api\/recruiting\/channels\/([^/]+)\/clear-stop$/.exec(cleanPath)
        if (method === 'POST' && clearStopMatch) {
          const platform = parsePlatformParam(clearStopMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelClearStopBodySchema.parse(req.body ?? {})
          if (parsed.confirmVerified === false) {
            return jsonError(
              400,
              'CONFIRMATION_REQUIRED',
              '请先在官网确认账号状态正常后再解除平台安全暂停。'
            )
          }
          const accountId = parsed.accountId ?? query.accountId?.trim() ?? undefined
          const result = await coordinator.clearPlatformStopAndVerify(platform, {
            note: parsed.note,
            snapshot: parsed.snapshot,
            accountId
          })
          if (result.status.state !== 'intervention_required') {
            deps.blockerWatcher?.markPlatformRecovered(platform, result.status.slotId ?? accountId, {
              scope: 'stop_only',
              clearedEventId: result.clearedEventId ?? null,
              clearedStopHash: result.clearedStopHash ?? null,
              clearedEventIds: result.clearedEventIds,
              clearedStopHashes: result.clearedStopHashes
            })
          }
          return jsonOk({ ok: true, data: result })
        }

        // 4c. POST /api/recruiting/channels/:platform/reconcile-stale-lock (strictly bounded safe lock reconcile)
        const reconcileStaleLockMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/reconcile-stale-lock$/.exec(cleanPath)
        if (method === 'POST' && reconcileStaleLockMatch) {
          const platform = parsePlatformParam(reconcileStaleLockMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelReconcileStaleLockBodySchema.parse(req.body ?? {})
          const accountId = parsed.accountId ?? query.accountId?.trim() ?? undefined
          const result = await coordinator.reconcileStaleLock(platform, {
            accountId,
            requestId: parsed.requestId,
            requestIds: parsed.requestIds,
            settleAllHistorical: parsed.settleAllHistorical,
            note: parsed.note,
            confirmDisposition: parsed.confirmDisposition,
            reason: parsed.reason
          })
          if (result.cleared) {
            deps.blockerWatcher?.markPlatformRecovered(platform, accountId, {
              scope: 'lock_only'
            })
          }
          return jsonOk({ ok: true, data: result })
        }

        // 4c-2. POST /api/recruiting/channels/:platform/acknowledge-collision (0-network local collision warning ack)
        const acknowledgeCollisionMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/acknowledge-collision$/.exec(cleanPath)
        if (method === 'POST' && acknowledgeCollisionMatch) {
          const platform = parsePlatformParam(acknowledgeCollisionMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelAcknowledgeCollisionBodySchema.parse(req.body ?? {})
          const bodySlotKey = parsed.slotKey?.trim() || ''
          const querySlotKey = query.slotKey?.trim() || ''
          if (bodySlotKey && querySlotKey && bodySlotKey !== querySlotKey) {
            return jsonError(
              400,
              'INVALID_SLOT_KEY',
              `请求体 slotKey (${bodySlotKey}) 与查询参数 slotKey (${querySlotKey}) 不一致。`
            )
          }
          const bodyAccountId = parsed.accountId?.trim() || ''
          const queryAccountId = query.accountId?.trim() || ''
          if (bodyAccountId && queryAccountId && bodyAccountId !== queryAccountId) {
            return jsonError(
              400,
              'SLOT_KEY_ACCOUNT_MISMATCH',
              `请求体 accountId (${bodyAccountId}) 与查询参数 accountId (${queryAccountId}) 不一致。`
            )
          }
          const slotKey = bodySlotKey || querySlotKey || undefined
          const accountId = bodyAccountId || queryAccountId || undefined
          const result = await coordinator.acknowledgeCollisionWarning(platform, {
            accountId,
            slotKey
          })
          return jsonOk({ ok: true, data: result })
        }

        // 4c-3. POST /api/recruiting/channels/boss/reverify-coexistence (audited archive + slot-bound re-verification)
        if (method === 'POST' && cleanPath === '/api/recruiting/channels/boss/reverify-coexistence') {
          const disabledRes = rejectIfPlatformDisabled('boss')
          if (disabledRes) return disabledRes
          const rawBody =
            req.body && typeof req.body === 'object' && !Array.isArray(req.body)
              ? (req.body as Record<string, unknown>)
              : {}
          const bodyAccountId = typeof rawBody.accountId === 'string' ? rawBody.accountId.trim() : ''
          const queryAccountId = query.accountId?.trim() || ''
          if (bodyAccountId && queryAccountId && bodyAccountId !== queryAccountId) {
            return jsonError(
              400,
              'SLOT_KEY_ACCOUNT_MISMATCH',
              `请求体 accountId (${bodyAccountId}) 与查询参数 accountId (${queryAccountId}) 不一致。`
            )
          }
          const targetAccountId = bodyAccountId || queryAccountId || undefined
          const reason = typeof rawBody.reason === 'string' && rawBody.reason.trim() ? rawBody.reason.trim() : undefined
          const result = await coordinator.reverifyBossSlotCoexistence(targetAccountId, {
            reason,
            actor: 'http-api-reverify'
          })
          if (!result.ok) {
            return jsonError(
              409,
              result.reason ?? 'BOSS_COEXISTENCE_REVERIFY_BLOCKED',
              result.detail ?? 'BOSS 槽位共存复验被安全前置门禁阻断，旧收据已原样保留。',
              result
            )
          }
          return jsonOk({ ok: true, data: result })
        }

        // 4d. POST /api/recruiting/channels/:platform/disconnect-webview (sever partition HTTP/2 & WS sockets on lock)
        const disconnectWebviewMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/disconnect-webview$/.exec(cleanPath)
        if (method === 'POST' && disconnectWebviewMatch) {
          const platform = parsePlatformParam(disconnectWebviewMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelDisconnectWebviewBodySchema.parse(req.body ?? {})
          const accountId = parsed.accountId ?? query.accountId?.trim() ?? undefined
          const result = await coordinator.disconnectPartitionWebview(platform, accountId)
          return jsonOk({ ok: true, data: result })
        }

        // 4e. POST /api/recruiting/channels/:platform/webview-activity (record WebView activity for smart 15s handover window)
        const webviewActivityMatch =
          /^\/api\/recruiting\/channels\/([^/]+)\/webview-activity$/.exec(cleanPath)
        if (method === 'POST' && webviewActivityMatch) {
          const platform = parsePlatformParam(webviewActivityMatch[1])
          const disabledRes = rejectIfPlatformDisabled(platform)
          if (disabledRes) return disabledRes
          const parsed = channelDisconnectWebviewBodySchema.parse(req.body ?? {})
          const accountId = parsed.accountId ?? query.accountId?.trim() ?? undefined
          coordinator.recordWebviewActivity(platform, accountId)
          return jsonOk({
            ok: true,
            data: {
              platform,
              accountId: accountId ?? DEFAULT_ACCOUNT_SLOT_ID,
              lastWebviewActivityAt: coordinator.getLastWebviewActivityAt(platform, accountId)
            }
          })
        }

        // 4f. GET /api/recruiting/telemetry/rounds (zero-PII per-round efficiency KPIs & hygiene audit)
        if (method === 'GET' && cleanPath === '/api/recruiting/telemetry/rounds') {
          const limitNum = Number(query.limit ?? 50)
          const limit = Number.isFinite(limitNum) && limitNum > 0 ? Math.min(200, Math.trunc(limitNum)) : 50
          const telemetry = deps.roundProgressTracker
            ? await deps.roundProgressTracker.readRecentTelemetry(limit)
            : {
                records: [],
                summary: {
                  totalRounds: 0,
                  avgGreetsPerRound: 0,
                  avgResumesPerRound: 0,
                  avgWallSec: 0,
                  avgHitRate: 0,
                  totalInvalidAttachBlocked: 0,
                  byPlatform: {}
                },
                activeRounds: []
              }
          const hygieneAudit = deps.roundHygieneSupervisor?.getRecentAuditEntries(limit) ?? []
          return jsonOk({ ok: true, data: { ...telemetry, hygieneAudit } })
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
          const authStatus = await zhiyuClient.getAuthStatus(false)
          if (!authStatus.authenticated) {
            throw new ZhiyuClientError(
              'ZHIYU_AUTH_REQUIRED',
              authStatus.error || '电脑端尚未完成知遇设备码授权，请先在电脑 DSH 的「知遇」页授权。',
              { status: 401 }
            )
          }
          const q = (query.q ?? '').trim()
          const page = query.page ? Math.max(1, Number(query.page) || 1) : 1
          const { reviewers, source } = await zhiyuPushService.searchReviewersWithSourceForHttp(
            q,
            page
          )
          return jsonOk({ ok: true, data: { reviewers, source } })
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
            calibrationNote: patch.calibrationNote,
            calibrationNoteSource: patch.calibrationNoteSource
          })
          const enrichedCandidates = await talentPoolStore.recordRoundEvaluations(updatedRound)
          const poolDetail = await talentPoolStore
            .getTalentPoolCandidate(uid, updatedRound.platform, patch.accountId)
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
              accountId: patch.accountId ?? poolDetail?.profile.accountId ?? null,
              roundId,
              uid,
              aliasUids: roundAliasUids,
              batchId: patch.batchId,
              decision: patch.decision,
              draftReason: patch.draftReason,
              aiDecision: patch.aiDecision,
              humanVerdict: patch.humanVerdict,
              calibrationNote: patch.calibrationNote,
              calibrationNoteSource: patch.calibrationNoteSource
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
          const includeAllArchived =
            query.includeArchived === '1' || query.includeArchived === 'true'
          const [rawBatches, configuredAccounts] = await Promise.all([
            captureBatchStore.listCaptureBatches({ includeAllArchived }),
            buildConfiguredAccountsSnapshot({ configStore, coordinator })
          ])
          const zhiyuEnriched = await zhiyuFeedbackSyncService
            .enrichCaptureBatches(rawBatches)
            .catch(() => rawBatches)
          const batches = enrichCaptureBatchListWithAccounts(zhiyuEnriched, configuredAccounts)
          const projected = filterAndProjectCaptureBatches(batches, query, {
            stripRawResumeText: true,
            includeAllArchived
          })
          const hasFilterQuery = Object.values(query).some(
            (v) => typeof v === 'string' && v.trim().length > 0
          )
          if (!hasFilterQuery) {
            return jsonOk({
              ok: true,
              data: {
                batches: projected.batches,
                totalUniqueCandidates: projected.totalUniqueCandidates,
                totalBatchEntries: projected.totalBatchEntries,
                humanCounts: projected.humanCounts,
                configuredAccounts,
                ...(projected.zhiyuLastSyncAt !== undefined
                  ? { zhiyuLastSyncAt: projected.zhiyuLastSyncAt }
                  : {}),
                ...(projected.zhiyuDegradedError !== undefined
                  ? { zhiyuDegradedError: projected.zhiyuDegradedError }
                  : {})
              }
            })
          }
          return jsonOk({ ok: true, data: { ...projected, configuredAccounts } })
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
          const humanParam = (query.humanFilter ?? '').trim().toLowerCase()
          const humanFilter: HumanFilterValue =
            humanParam === 'suitable' ||
            humanParam === 'unsuitable' ||
            humanParam === 'unreviewed'
              ? humanParam
              : 'all'
          const platformParam = query.platform
          const platform: 'all' | PlatformId =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : 'all'
          const includeArchived =
            query.includeArchived === '1' || query.includeArchived === 'true'
          const rawList = await talentPoolStore.listTalentPool({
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
          const list = await zhiyuFeedbackSyncService
            .enrichTalentPoolList(rawList)
            .catch(() => rawList)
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
          const platformParam = query.platform
          const platformHint: PlatformId | undefined =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : undefined
          const accountIdHint = query.accountId?.trim() || undefined
          const resolved = await talentPoolStore.resolveArchivedAttachment(
            uid,
            platformHint,
            accountIdHint
          )
          if (!resolved) {
            return jsonError(
              404,
              'ATTACHMENT_NOT_FOUND',
              '该候选人暂无已归档的本人附件原件（完整在线简历可在「原始简历」中查看）。'
            )
          }
          return {
            status: 200,
            headers: {
              'content-type': resolved.mimeType,
              'content-disposition': buildInlineContentDisposition(resolved.filename),
              'cache-control': 'private, no-store',
              'x-content-type-options': 'nosniff',
              ...(resolved.sha256 ? { 'x-attachment-sha256': resolved.sha256 } : {})
            },
            body: null,
            streamAttachment: resolved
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
            accountId: patch.accountId,
            decision: patch.decision,
            draftReason: patch.draftReason,
            aiDecision: patch.aiDecision,
            humanVerdict: patch.humanVerdict,
            calibrationNote: patch.calibrationNote,
            calibrationNoteSource: patch.calibrationNoteSource
          })
          if (!updatedEntry) {
            return jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          }
          await captureBatchStore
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
              calibrationNote: patch.calibrationNote,
              calibrationNoteSource: patch.calibrationNoteSource
            })
            .catch(() => undefined)
          return jsonOk({ ok: true, data: updatedEntry })
        }

        // 15c. GET /api/recruiting/talent-pool/:uid/online-export (strictly isolated from candidate attachments)
        const talentOnlineExportMatch =
          /^\/api\/recruiting\/talent-pool\/([^/]+)\/online-export$/.exec(cleanPath)
        if (method === 'GET' && talentOnlineExportMatch) {
          const uid = decodeURIComponent(talentOnlineExportMatch[1])
          const platformParam = query.platform
          const platformHint: PlatformId | undefined =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : undefined
          const accountIdHint = query.accountId?.trim() || undefined
          const resolvedExport = await talentPoolStore.resolveArchivedOnlineResumeExport(
            uid,
            platformHint,
            accountIdHint
          )
          if (!resolvedExport) {
            return jsonError(
              404,
              'ONLINE_EXPORT_NOT_FOUND',
              '该候选人尚未归档官方导出的在线简历文件，可点击「导出在线简历」按需生成。'
            )
          }
          const wantInline =
            query.disposition === 'inline' && resolvedExport.mimeType === 'application/pdf'
          return {
            status: 200,
            headers: {
              'content-type': resolvedExport.mimeType,
              'content-disposition': wantInline
                ? buildInlineContentDisposition(resolvedExport.filename)
                : buildAttachmentContentDisposition(resolvedExport.filename),
              'cache-control': 'private, no-store',
              'x-content-type-options': 'nosniff',
              ...(resolvedExport.sha256 ? { 'x-attachment-sha256': resolvedExport.sha256 } : {})
            },
            body: null,
            streamAttachment: resolvedExport
          }
        }

        // 15d. POST /api/recruiting/talent-pool/:uid/export-online-resume (on-demand Liepin / Zhilian official export)
        const talentTriggerExportMatch =
          /^\/api\/recruiting\/talent-pool\/([^/]+)\/export-online-resume$/.exec(cleanPath)
        if (method === 'POST' && talentTriggerExportMatch) {
          const uid = decodeURIComponent(talentTriggerExportMatch[1])
          const body = exportOnlineResumeBodySchema.parse(req.body ?? {})
          const detail = await talentPoolStore.getTalentPoolCandidate(uid)
          if (!detail) {
            return jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          }
          const targetPlatform = detail.profile.platform
          if (targetPlatform !== 'liepin' && targetPlatform !== 'zhilian') {
            return jsonError(
              400,
              'ONLINE_EXPORT_PLATFORM_UNSUPPORTED',
              '当前仅智联招聘与猎聘支持官方在线简历旁路导出。'
            )
          }
          if (!deps.cliRunner) {
            return jsonError(503, 'CLI_RUNNER_UNAVAILABLE', '当前宿主未启用平台 CLI 运行器。')
          }

          if (targetPlatform === 'zhilian') {
            const slots = await configStore.listPlatformAccountSlots('zhilian').catch(() => [])
            const matchedSlot =
              (detail.profile.accountId
                ? slots.find((s) => s.accountId === detail.profile.accountId)
                : undefined) ??
              slots.find((s) => s.isDefault) ??
              slots[0] ??
              null
            const workspaceDir = matchedSlot?.workspaceDir || configStore.getHrWorkspace()

            const asObj = (v: unknown): Record<string, unknown> | null =>
              v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
            const pickStr = (obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined => {
              if (!obj) return undefined
              for (const k of keys) {
                const val = obj[k]
                if (typeof val === 'string' && val.trim()) return val.trim()
              }
              return undefined
            }
            const origVo = asObj(detail.originalResume?.resumeDetailVo)
            const origReqBody = asObj(asObj(origVo?.request)?.body)
            const origRespData = asObj(asObj(origVo?.response)?.data)
            const origRespCand = asObj(origRespData?.candidate)
            const origRespJob = asObj(origRespData?.job)
            const origRespResume = asObj(origRespData?.resume)
            const zlMeta = detail.profile.contactMeta?.zhilian
            const rawLatestJobKey = detail.profile.latestJobKey?.trim() || ''

            let jobNumber =
              pickStr(origReqBody, ['jobNumber']) ||
              pickStr(origRespCand, ['jobNumber']) ||
              pickStr(origRespJob, ['jobNumber']) ||
              zlMeta?.jobNumber?.trim() ||
              detail.originalResume?.jobId?.trim() ||
              detail.profile.contactMeta?.jobId?.trim() ||
              (rawLatestJobKey && !rawLatestJobKey.includes(':') ? rawLatestJobKey : undefined)
            let resumeNumber =
              pickStr(origReqBody, ['resumeNumber']) ||
              pickStr(origRespResume, ['resumeNumber', 'number']) ||
              zlMeta?.resumeNumber?.trim() ||
              detail.originalResume?.resumeId?.trim() ||
              detail.profile.resumeId?.trim() ||
              detail.profile.candidateRef?.trim() ||
              undefined
            let resumeLanguage: string | number =
              (typeof origReqBody?.resumeLanguage === 'string' && origReqBody.resumeLanguage.trim()) ||
              (typeof origReqBody?.resumeLanguage === 'number' ? origReqBody.resumeLanguage : null) ||
              (typeof origRespResume?.language === 'number' || typeof origRespResume?.language === 'string'
                ? origRespResume.language
                : null) ||
              '1'

            if ((!jobNumber || !resumeNumber) && typeof deps.cliRunner.lookupZhilianResumeRouteHint === 'function') {
              const cached = await deps.cliRunner
                .lookupZhilianResumeRouteHint({
                  hints: [
                    detail.profile.uid,
                    zlMeta?.resumeNumber,
                    zlMeta?.userId,
                    detail.profile.candidateRef,
                    detail.profile.resumeId
                  ],
                  workspaceDir
                })
                .catch(() => null)
              if (!jobNumber && cached?.jobNumber) jobNumber = cached.jobNumber
              if (!resumeNumber && cached?.resumeNumber) resumeNumber = cached.resumeNumber
              if (cached?.resumeLanguage) resumeLanguage = cached.resumeLanguage
            }

            if (!jobNumber || !resumeNumber) {
              return jsonError(
                400,
                'ONLINE_EXPORT_ROUTE_MISSING',
                '该智联候选人缺少可核实的 jobNumber 或 resumeNumber，无法导出智联官方 PDF。'
              )
            }

            const runExport = () =>
              deps.cliRunner!.exportZhilianOnlineResume({
                jobNumber,
                resumeNumber,
                resumeLanguage,
                enterScene: 'RECOMMEND_TAB',
                format: 'pdf',
                workspaceDir
              })
            const cliRes =
              matchedSlot && typeof deps.cliRunner.runWithAccountSlot === 'function'
                ? await deps.cliRunner.runWithAccountSlot(matchedSlot, runExport)
                : await runExport()
            if (!cliRes.ok || !cliRes.data) {
              const code = cliRes.errorCode || 'ONLINE_EXPORT_FAILED'
              const status =
                code === 'ZHILIAN_ONLINE_EXPORT_UNAVAILABLE' || code === 'ZHILIAN_PLATFORM_PAUSED'
                  ? 409
                  : code === 'ZHILIAN_ONLINE_EXPORT_TIMEOUT'
                    ? 504
                    : 502
              return jsonError(
                status,
                code,
                cliRes.errorMessage || '导出智联官方 PDF 失败，请确认智联登录态正常后重试。'
              )
            }
            const rootData = cliRes.data as Record<string, unknown>
            const nestedData =
              rootData.data && typeof rootData.data === 'object' && !Array.isArray(rootData.data)
                ? (rootData.data as Record<string, unknown>)
                : rootData
            const rawFilePath =
              (typeof nestedData.file === 'string' && nestedData.file.trim()) ||
              (typeof nestedData.saved === 'string' && nestedData.saved.trim()) ||
              (typeof nestedData.savedPath === 'string' && nestedData.savedPath.trim()) ||
              (typeof nestedData.outputFile === 'string' && nestedData.outputFile.trim()) ||
              (typeof rootData.file === 'string' && rootData.file.trim()) ||
              (typeof rootData.saved === 'string' && rootData.saved.trim()) ||
              (typeof rootData.savedPath === 'string' && rootData.savedPath.trim()) ||
              (typeof rootData.outputFile === 'string' && rootData.outputFile.trim()) ||
              ''
            if (!rawFilePath) {
              return jsonError(502, 'ONLINE_EXPORT_FILE_MISSING', '智联导出回执缺少有效本地文件路径。')
            }
            const resolvedLocalPath = path.isAbsolute(rawFilePath)
              ? rawFilePath
              : path.resolve(workspaceDir, rawFilePath)
            const suggestedFilename =
              (typeof nestedData.suggestedFilename === 'string' &&
                nestedData.suggestedFilename.trim()) ||
              (typeof nestedData.filename === 'string' && nestedData.filename.trim()) ||
              path.basename(resolvedLocalPath)
            const probe = await extractLocalAttachmentText({
              filePath: resolvedLocalPath,
              filename: suggestedFilename,
              mimeType: 'application/pdf',
              maxChars: 16_000
            }).catch(() => null)
            const compactProbe = probe?.text ? probe.text.replace(/[\s\u00a0-]+/g, '') : ''
            const containsContactInfo =
              probe?.text && probe.text.trim()
                ? /(?<!\d)1[3-9]\d{9}(?!\d)/.test(compactProbe) ||
                  /[^\s@*]+@[^\s@*]+\.[a-zA-Z]{2,}/.test(probe.text)
                : null
            const archivedExport = await talentPoolStore.archiveOnlineResumeExport({
              platform: 'zhilian',
              uid: detail.profile.uid,
              localPath: resolvedLocalPath,
              format: 'pdf',
              source: 'zhilian_official_save_local',
              filename: suggestedFilename,
              sourceResumeSha256:
                detail.originalResume?.responseSha256 ??
                detail.profile.originalResumeSha256 ??
                null,
              containsContactInfo,
              accountId: detail.profile.accountId ?? matchedSlot?.accountId ?? null,
              accountLabel: detail.profile.accountLabel ?? matchedSlot?.label ?? null
            })
            captureBatchStore.notifyExternalChange('zhilian')
            const onlineExportContactUrls = await talentPoolStore
              .extractArchivedZhilianOnlineExportContactUrls(archivedExport.uid)
              .catch(() => [])
            return jsonOk({
              ok: true,
              data: {
                uid: archivedExport.uid,
                onlineResumeExport: archivedExport.onlineResumeExport,
                ...(onlineExportContactUrls.length > 0 ? { onlineExportContactUrls } : {})
              }
            })
          }

          const requestedFormat: LiepinOnlineExportFormat =
            body.format ?? DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT
          const candidateRef = detail.profile.candidateRef?.trim() || undefined
          const resumeId =
            detail.originalResume?.resumeId?.trim() ||
            detail.profile.resumeId?.trim() ||
            undefined
          const rawLatestJobKey = detail.profile.latestJobKey?.trim() || ''
          const jobId =
            detail.originalResume?.jobId?.trim() ||
            detail.profile.contactMeta?.jobId?.trim() ||
            (rawLatestJobKey && !rawLatestJobKey.includes(':') ? rawLatestJobKey : undefined)
          if (!candidateRef && !resumeId) {
            return jsonError(
              400,
              'ONLINE_EXPORT_ROUTE_MISSING',
              '该猎聘候选人缺少可核实的 candidateRef 或 resumeId，无法导出官方在线简历。'
            )
          }
          const liepinSlots = await configStore.listPlatformAccountSlots('liepin').catch(() => [])
          const matchedSlot =
            (detail.profile.accountId
              ? liepinSlots.find((s) => s.accountId === detail.profile.accountId)
              : undefined) ??
            liepinSlots.find((s) => s.isDefault) ??
            liepinSlots[0] ??
            null
          const workspaceDir = matchedSlot?.workspaceDir || configStore.getHrWorkspace()
          const execWithSlot = (opts: {
            candidateRef?: string
            resumeId?: string
            jobId?: string
          }) => {
            const runExport = () =>
              deps.cliRunner!.exportLiepinOnlineResume({
                ...opts,
                format: requestedFormat,
                workspaceDir
              })
            return matchedSlot && typeof deps.cliRunner!.runWithAccountSlot === 'function'
              ? deps.cliRunner!.runWithAccountSlot(matchedSlot, runExport)
              : runExport()
          }
          let cliRes = await execWithSlot({ candidateRef, resumeId, jobId })
          if (
            !cliRes.ok &&
            candidateRef &&
            resumeId &&
            (cliRes.errorCode === 'CANDIDATE_NOT_FOUND' ||
              cliRes.errorCode === 'CANDIDATE_SCOPE_MISMATCH' ||
              cliRes.errorCode === 'CANDIDATE_JOB_MISMATCH')
          ) {
            cliRes = await execWithSlot({ resumeId, jobId })
          }
          if (!cliRes.ok || !cliRes.data) {
            const code = cliRes.errorCode || 'ONLINE_EXPORT_FAILED'
            const status = code === 'LIEPIN_ONLINE_EXPORT_UNAVAILABLE' ? 409 : 502
            return jsonError(
              status,
              code,
              cliRes.errorMessage || '导出猎聘官方在线简历失败，请确认猎聘登录态及账号版本权限。'
            )
          }
          const rootData = cliRes.data as Record<string, unknown>
          const nestedData =
            rootData.data && typeof rootData.data === 'object' && !Array.isArray(rootData.data)
              ? (rootData.data as Record<string, unknown>)
              : rootData
          const rawFilePath =
            (typeof nestedData.file === 'string' && nestedData.file.trim()) ||
            (typeof nestedData.savedPath === 'string' && nestedData.savedPath.trim()) ||
            (typeof rootData.file === 'string' && rootData.file.trim()) ||
            (typeof rootData.savedPath === 'string' && rootData.savedPath.trim()) ||
            ''
          if (!rawFilePath) {
            return jsonError(502, 'ONLINE_EXPORT_FILE_MISSING', '猎聘导出回执缺少有效本地文件路径。')
          }
          const resolvedLocalPath = path.isAbsolute(rawFilePath)
            ? rawFilePath
            : path.resolve(workspaceDir, rawFilePath)
          const suggestedFilename =
            (typeof nestedData.suggestedFilename === 'string' &&
              nestedData.suggestedFilename.trim()) ||
            (typeof nestedData.filename === 'string' && nestedData.filename.trim()) ||
            path.basename(resolvedLocalPath)
          const probe = await extractLocalAttachmentText({
            filePath: resolvedLocalPath,
            filename: suggestedFilename,
            mimeType: requestedFormat === 'pdf' ? 'application/pdf' : undefined,
            maxChars: 16_000
          }).catch(() => null)
          const compactProbe = probe?.text ? probe.text.replace(/[\s\u00a0-]+/g, '') : ''
          const containsContactInfo =
            probe?.text && probe.text.trim()
              ? /(?<!\d)1[3-9]\d{9}(?!\d)/.test(compactProbe) ||
                /[^\s@*]+@[^\s@*]+\.[a-zA-Z]{2,}/.test(probe.text)
              : null
          const archivedExport = await talentPoolStore.archiveOnlineResumeExport({
            platform: 'liepin',
            uid: detail.profile.uid,
            localPath: resolvedLocalPath,
            format: requestedFormat,
            filename: suggestedFilename,
            sourceResumeSha256:
              detail.originalResume?.responseSha256 ??
              detail.profile.originalResumeSha256 ??
              null,
            containsContactInfo,
            accountId: detail.profile.accountId ?? matchedSlot?.accountId ?? null,
            accountLabel: detail.profile.accountLabel ?? matchedSlot?.label ?? null
          })
          return jsonOk({
            ok: true,
            data: {
              uid: archivedExport.uid,
              onlineResumeExport: archivedExport.onlineResumeExport
            }
          })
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
          const accountIdHint = query.accountId?.trim() || undefined
          const detail = await talentPoolStore.getTalentPoolCandidate(
            uid,
            platformHint,
            accountIdHint
          )
          if (!detail) {
            return jsonError(404, 'TALENT_NOT_FOUND', `留痕人才库中未找到候选人：${uid}`)
          }
          let responseDetail = detail
          if (
            detail.profile.platform === 'zhilian' &&
            detail.profile.onlineResumeExport?.kind === 'platform_online_export' &&
            detail.profile.onlineResumeExport.verified === true &&
            detail.profile.onlineResumeExport.format === 'pdf'
          ) {
            const contactUrls = await talentPoolStore
              .extractArchivedZhilianOnlineExportContactUrls(detail.profile.uid)
              .catch(() => [])
            if (contactUrls.length > 0) {
              responseDetail = {
                ...detail,
                onlineExportContactUrls: contactUrls
              }
            }
          }
          const enrichedDetail = await zhiyuFeedbackSyncService
            .enrichTalentPoolDetail(responseDetail)
            .catch(() => responseDetail)
          return jsonOk({ ok: true, data: enrichedDetail })
        }

        // 17. POST /api/recruiting/zhiyu/push
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/push') {
          const parsed = pushBatchBodySchema.parse(req.body)
          const result = await zhiyuPushService.executePushForHttp(parsed)
          return jsonOk({ ok: true, data: result })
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

        // 18b. POST /api/recruiting/zhiyu/sync-results (Item #358 read-only Zhiyu screening feedback pull)
        if (method === 'POST' && cleanPath === '/api/recruiting/zhiyu/sync-results') {
          const parsed = zhiyuSyncResultsInputSchema.parse(req.body ?? {})
          const result = await zhiyuFeedbackSyncService.syncResults(parsed)
          return jsonOk({ ok: true, data: result, ...result })
        }

        // 18c. GET /api/recruiting/zhiyu/results-summary (Item #358 cached job-level Zhiyu conversion summary)
        if (method === 'GET' && cleanPath === '/api/recruiting/zhiyu/results-summary') {
          const platformParam = query.platform?.trim()
          const platformFilter: PlatformId | undefined =
            platformParam === 'liepin' ||
            platformParam === 'boss' ||
            platformParam === 'zhilian' ||
            platformParam === '51job'
              ? platformParam
              : undefined
          const summary = await zhiyuFeedbackSyncService.getResultsSummary({
            jobTitle: query.jobTitle?.trim() || undefined,
            platform: platformFilter,
            accountId: query.accountId?.trim() || undefined
          })
          return jsonOk({ ok: true, data: summary, ...summary })
        }

        const ALL_SYNC_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
        const platformFullName = (p: PlatformId): string =>
          p === 'boss' ? 'BOSS直聘' : p === 'zhilian' ? '智联招聘' : p === '51job' ? '前程无忧' : '猎聘'
        const platformShortName = (p: PlatformId): string =>
          p === 'boss' ? 'BOSS' : p === 'zhilian' ? '智联' : p === '51job' ? '51job' : '猎聘'

        const syncSingleSlotLiveJobs = async (
          syncPlatform: PlatformId,
          slot: ResolvedChannelAccountSlot
        ): Promise<{ jobs: LiveJobDiscoveryItem[]; error: string | null }> => {
          const fullName = platformFullName(syncPlatform)
          if (!cliRunner) {
            return {
              jobs: [],
              error: `当前环境未启用${fullName} CLI，无法拉取在招职位，已回退展示本地岗位列表。`
            }
          }
          const slotStatus = coordinator.getStatus(syncPlatform, slot.accountId)
          try {
            const toolName =
              syncPlatform === 'liepin' ? 'recruit_liepin_jobs' : 'recruit_channel_jobs'
            const guardArgs =
              syncPlatform === 'liepin'
                ? { ...(slot.accountId !== DEFAULT_ACCOUNT_SLOT_ID ? { account: slot.accountId } : {}) }
                : {
                    platform: syncPlatform,
                    ...(slot.accountId !== DEFAULT_ACCOUNT_SLOT_ID ? { account: slot.accountId } : {})
                  }
            const { result } = await executeWithPreExecuteGuard(
              toolName,
              guardArgs,
              coordinator,
              () =>
                cliRunner.runWithAccountSlot(slot, () =>
                  cliRunner.channelJobsAllOnline(syncPlatform, { workspaceDir: slot.workspaceDir })
                ),
              { accountId: slot.accountId }
            )
            if (result.ok) {
              const rawDiscovered = extractLivePlatformJobs(syncPlatform, result.data)
              const truncated = Boolean(
                result.data &&
                  typeof result.data === 'object' &&
                  (result.data as Record<string, unknown>).truncated === true
              )
              const discovered: LiveJobDiscoveryItem[] = rawDiscovered.map((job) => ({
                ...job,
                accountId: slot.accountId,
                accountLabel: slot.label,
                ...(slotStatus.accountName ? { accountName: slotStatus.accountName } : {})
              }))
              await jobPromptStore.reconcileLiveJobs(syncPlatform, discovered, {
                accountId: slot.accountId,
                accountLabel: slot.label,
                accountName: slotStatus.accountName,
                skipOfflineReconcile: truncated
              })
              return { jobs: discovered, error: null }
            }
            return {
              jobs: [],
              error:
                result.signal?.chineseReason ||
                result.errorMessage ||
                `拉取${fullName}在招职位失败，已回退展示本地岗位列表。`
            }
          } catch (syncErr) {
            return {
              jobs: [],
              error:
                syncErr instanceof Error
                  ? syncErr.message
                  : `拉取${fullName}在招职位失败，已回退展示本地岗位列表。`
            }
          }
        }

        const runLiveJobsSync = async (
          target: JobPromptPlatform,
          accountIdFilter?: string
        ): Promise<{
          liveJobs: LiveJobDiscoveryItem[]
          liveSyncError: string | null
          liveSyncSummary: string | null
          syncResults: JobPromptPlatformSyncItem[]
        }> => {
          const allConfiguredSlots = await configStore.listAllAccountSlots()
          const enabledPlatforms = configStore.getEnabledPlatformsSync()
          const targetPlatforms: readonly PlatformId[] =
            target === 'all'
              ? ALL_SYNC_PLATFORMS.filter((p) => enabledPlatforms.includes(p))
              : enabledPlatforms.includes(target)
                ? [target]
                : []
          if (
            target !== 'all' &&
            ((accountIdFilter && accountIdFilter.trim().length > 0) ||
              (allConfiguredSlots[target]?.length ?? 1) <= 1)
          ) {
            const slots = allConfiguredSlots[target] ?? []
            const chosen =
              (accountIdFilter ? slots.find((s) => s.accountId === accountIdFilter) : slots[0]) ??
              slots[0]
            if (!chosen) {
              return {
                liveJobs: [],
                liveSyncError: `未找到 ${platformShortName(target)} 目标账号槽位`,
                liveSyncSummary: null,
                syncResults: [
                  {
                    platform: target,
                    accountId: accountIdFilter,
                    status: 'failed',
                    reason: '未找到账号槽位'
                  }
                ]
              }
            }
            const status = coordinator.getStatus(target, chosen.accountId)
            const shortName = platformShortName(target)
            const fullName = platformFullName(target)
            const acctDisplay =
              slots.length > 1 || chosen.accountId !== DEFAULT_ACCOUNT_SLOT_ID
                ? `·${status.accountName || chosen.label}`
                : ''
            if (status.state === 'logged_out') {
              const loggedOutMsg = `${shortName}${acctDisplay} 尚未登录，请先在左侧「${fullName}」页签切换至该账号扫码登录后再同步。`
              return {
                liveJobs: [],
                liveSyncError: loggedOutMsg,
                liveSyncSummary: null,
                syncResults: [
                  {
                    platform: target,
                    ...(slots.length > 1 || chosen.accountId !== DEFAULT_ACCOUNT_SLOT_ID
                      ? {
                          accountId: chosen.accountId,
                          accountLabel: chosen.label,
                          accountName: status.accountName
                        }
                      : {}),
                    status: 'skipped',
                    reason: '未登录'
                  }
                ]
              }
            }
            const { jobs, error } = await syncSingleSlotLiveJobs(target, chosen)
            if (error) {
              return {
                liveJobs: [],
                liveSyncError: error,
                liveSyncSummary: null,
                syncResults: [
                  {
                    platform: target,
                    ...(slots.length > 1 || chosen.accountId !== DEFAULT_ACCOUNT_SLOT_ID
                      ? {
                          accountId: chosen.accountId,
                          accountLabel: chosen.label,
                          accountName: status.accountName
                        }
                      : {}),
                    status: 'failed',
                    reason: error
                  }
                ]
              }
            }
            return {
              liveJobs: jobs,
              liveSyncError: null,
              liveSyncSummary: `已同步 ${shortName}${acctDisplay} 共 ${jobs.length} 个在招岗`,
              syncResults: [
                {
                  platform: target,
                  ...(slots.length > 1 || chosen.accountId !== DEFAULT_ACCOUNT_SLOT_ID
                    ? {
                        accountId: chosen.accountId,
                        accountLabel: chosen.label,
                        accountName: status.accountName
                      }
                    : {}),
                  status: 'synced',
                  jobCount: jobs.length
                }
              ]
            }
          }

          interface PlatformSyncBatchOutcome {
            liveJobs: LiveJobDiscoveryItem[]
            syncResults: JobPromptPlatformSyncItem[]
            syncedItems: Array<{ label: string; jobCount: number }>
            skippedLabels: string[]
            failedItems: Array<{ label: string; reason: string }>
          }

          // Item #367: Execute distinct platforms in parallel so a slow/failing platform (e.g. BOSS)
          // never starves healthy fast platforms (e.g. Zhilian). Within the SAME platform, account
          // slots remain strictly sequential to preserve our single-platform anti-ban serial invariant.
          const platformBatches: PlatformSyncBatchOutcome[] = await Promise.all(
            targetPlatforms.map(async (p): Promise<PlatformSyncBatchOutcome> => {
              const batch: PlatformSyncBatchOutcome = {
                liveJobs: [],
                syncResults: [],
                syncedItems: [],
                skippedLabels: [],
                failedItems: []
              }
              const slots = allConfiguredSlots[p] ?? []
              const multiSlot = slots.length > 1
              for (const slot of slots) {
                if (accountIdFilter && slot.accountId !== accountIdFilter) continue
                const status = coordinator.getStatus(p, slot.accountId)
                const displayLabel = multiSlot
                  ? `${platformShortName(p)}·${status.accountName || slot.label}`
                  : platformShortName(p)
                const isOnline =
                  status.state === 'ai_running' ||
                  (status.state === 'human_gui' && status.lockMode !== 'manual_human_takeover')
                const accountSyncMeta =
                  multiSlot || slot.accountId !== DEFAULT_ACCOUNT_SLOT_ID
                    ? {
                        accountId: slot.accountId,
                        accountLabel: slot.label,
                        accountName: status.accountName
                      }
                    : {}
                if (!isOnline) {
                  const reason =
                    status.state === 'logged_out'
                      ? '未登录'
                      : status.state === 'intervention_required'
                        ? '待人工验证'
                        : status.lockMode === 'manual_human_takeover'
                          ? '人工接管中'
                          : '状态切换中'
                  batch.skippedLabels.push(displayLabel)
                  batch.syncResults.push({
                    platform: p,
                    ...accountSyncMeta,
                    status: 'skipped',
                    reason
                  })
                  continue
                }
                let jobs: LiveJobDiscoveryItem[] = []
                let error: string | null = null
                try {
                  const slotOut = await syncSingleSlotLiveJobs(p, slot)
                  jobs = slotOut.jobs
                  error = slotOut.error
                } catch (unexpectedErr) {
                  error =
                    unexpectedErr instanceof Error
                      ? unexpectedErr.message
                      : `拉取${platformFullName(p)}在招职位失败，已回退展示本地岗位列表。`
                }
                if (error) {
                  batch.failedItems.push({ label: displayLabel, reason: error })
                  batch.syncResults.push({
                    platform: p,
                    ...accountSyncMeta,
                    status: 'failed',
                    reason: error
                  })
                } else {
                  batch.liveJobs.push(...jobs)
                  batch.syncedItems.push({ label: displayLabel, jobCount: jobs.length })
                  batch.syncResults.push({
                    platform: p,
                    ...accountSyncMeta,
                    status: 'synced',
                    jobCount: jobs.length
                  })
                }
              }
              return batch
            })
          )

          const allLiveJobs: LiveJobDiscoveryItem[] = []
          const syncResults: JobPromptPlatformSyncItem[] = []
          const syncedItems: Array<{ label: string; jobCount: number }> = []
          const skippedLabels: string[] = []
          const failedItems: Array<{ label: string; reason: string }> = []

          // Merge in deterministic targetPlatforms order so UI messages & tests remain stable
          for (const batch of platformBatches) {
            allLiveJobs.push(...batch.liveJobs)
            syncResults.push(...batch.syncResults)
            syncedItems.push(...batch.syncedItems)
            skippedLabels.push(...batch.skippedLabels)
            failedItems.push(...batch.failedItems)
          }

          const anyMultiSlot = targetPlatforms.some(
            (p) => (allConfiguredSlots[p]?.length ?? 1) > 1
          )
          const skippedUnitLabel = anyMultiSlot ? '离线账号' : '离线平台'
          const skippedLabel = skippedLabels.join('、')
          let liveSyncSummary: string | null = null
          if (syncedItems.length > 0) {
            const syncedDesc = syncedItems.map((s) => `${s.label}(${s.jobCount})`).join('、')
            const totalJobs = syncedItems.reduce((sum, s) => sum + s.jobCount, 0)
            liveSyncSummary = `已同步 ${syncedDesc} 共 ${totalJobs} 个在招岗${
              skippedLabel ? `；已跳过${skippedUnitLabel}：${skippedLabel}` : ''
            }`
          } else if (failedItems.length === 0) {
            liveSyncSummary = `当前无在线招聘平台（已跳过${skippedUnitLabel}：${skippedLabel || '全部'}），已保留本地岗位列表`
          } else if (skippedLabel) {
            liveSyncSummary = `已跳过${skippedUnitLabel}：${skippedLabel}`
          }

          const liveSyncError =
            failedItems.length > 0
              ? `部分账号同步失败：${failedItems.map((f) => `${f.label}（${f.reason}）`).join('；')}`
              : null

          return {
            liveJobs: allLiveJobs,
            liveSyncError,
            liveSyncSummary,
            syncResults
          }
        }

        // 19. GET /api/recruiting/job-prompts
        if (method === 'GET' && cleanPath === '/api/recruiting/job-prompts') {
          const platform: JobPromptPlatform | undefined = query.platform
            ? jobPromptPlatformSchema.parse(query.platform)
            : undefined
          const accountId = query.accountId?.trim() || undefined
          const jobId = query.jobId?.trim() || undefined
          const jobTitle = query.jobTitle?.trim() || undefined
          const syncLive = query.syncLive === '1' || query.syncLive === 'true'

          let liveJobs: LiveJobDiscoveryItem[] = []
          let liveSyncError: string | null | undefined = undefined
          let liveSyncSummary: string | null | undefined = undefined
          let syncResults: JobPromptPlatformSyncItem[] | undefined = undefined

          if (syncLive) {
            const syncTarget: JobPromptPlatform = platform ?? 'liepin'
            const syncOut = await runLiveJobsSync(syncTarget, accountId)
            liveJobs = syncOut.liveJobs
            liveSyncError = syncOut.liveSyncError
            liveSyncSummary = syncOut.liveSyncSummary
            syncResults = syncOut.syncResults
          }

          const disabledPlatforms = configStore.getDisabledPlatformsSync()
          const includeUnconfiguredOffline =
            query.includeUnconfiguredOffline === '1' || query.includeUnconfiguredOffline === 'true'
          const items = (await jobPromptStore.list(platform, accountId)).filter(
            (i) => i.platform === 'all' || !disabledPlatforms.includes(i.platform)
          )
          const availableJobs = await jobPromptStore.listAvailableJobs({
            talentPoolStore,
            liveJobs,
            platform,
            accountId,
            includeUnconfiguredOffline,
            disabledPlatforms
          })
          const zhiyuStatsByJob = await zhiyuFeedbackSyncService
            .buildJobZhiyuStatsMap()
            .catch(() => undefined)
          const historicalStandards = await jobPromptStore.listHistoricalStandards({
            platform,
            accountId,
            disabledPlatforms,
            zhiyuStatsByJob
          })
          const archivedJobs = (await jobPromptStore.listArchivedJobs(platform)).filter(
            (a) => a.platform === 'all' || !disabledPlatforms.includes(a.platform)
          )
          const activeJobCount = availableJobs.filter((j) => j.jobStatus !== 'offline').length

          const resolved =
            jobId || jobTitle
              ? await jobPromptStore.resolveForJob({ platform, accountId, jobId, jobTitle })
              : { hasPrompt: false, matched: null }

          const configuredAccounts = await buildConfiguredAccountsSnapshot({
            configStore,
            coordinator
          })
          const payload: JobPromptListResponse = enrichJobPromptListWithAccounts(
            {
              items,
              availableJobs,
              historicalStandards,
              archivedJobs,
              activeJobCount,
              historicalStandardCount: historicalStandards.length,
              matched: resolved.matched,
              hasPrompt: resolved.hasPrompt,
              ...(liveSyncError !== undefined ? { liveSyncError } : {}),
              ...(liveSyncSummary !== undefined ? { liveSyncSummary } : {}),
              ...(syncResults !== undefined ? { syncResults } : {})
            },
            configuredAccounts
          )
          return jsonOk({ ok: true, data: payload, ...payload })
        }

        // 19b. POST /api/recruiting/job-prompts/sync-jobs
        if (method === 'POST' && cleanPath === '/api/recruiting/job-prompts/sync-jobs') {
          const bodyObj =
            req.body && typeof req.body === 'object' && !Array.isArray(req.body)
              ? (req.body as Record<string, unknown>)
              : {}
          const syncTarget: JobPromptPlatform = bodyObj.platform
            ? jobPromptPlatformSchema.parse(bodyObj.platform)
            : 'all'
          const accountId =
            typeof bodyObj.accountId === 'string' && bodyObj.accountId.trim()
              ? bodyObj.accountId.trim()
              : undefined

          const syncOut = await runLiveJobsSync(syncTarget, accountId)
          const listScope = syncTarget === 'all' ? undefined : syncTarget
          const disabledPlatforms = configStore.getDisabledPlatformsSync()
          const items = (await jobPromptStore.list(listScope, accountId)).filter(
            (i) => i.platform === 'all' || !disabledPlatforms.includes(i.platform)
          )
          const availableJobs = await jobPromptStore.listAvailableJobs({
            talentPoolStore,
            liveJobs: syncOut.liveJobs,
            platform: listScope,
            accountId,
            includeUnconfiguredOffline: false,
            disabledPlatforms
          })
          const zhiyuStatsByJob = await zhiyuFeedbackSyncService
            .buildJobZhiyuStatsMap()
            .catch(() => undefined)
          const historicalStandards = await jobPromptStore.listHistoricalStandards({
            platform: listScope,
            accountId,
            disabledPlatforms,
            zhiyuStatsByJob
          })
          const archivedJobs = (await jobPromptStore.listArchivedJobs(listScope)).filter(
            (a) => a.platform === 'all' || !disabledPlatforms.includes(a.platform)
          )
          const activeJobCount = availableJobs.filter((j) => j.jobStatus !== 'offline').length
          const configuredAccounts = await buildConfiguredAccountsSnapshot({
            configStore,
            coordinator
          })
          const payload: JobPromptListResponse = enrichJobPromptListWithAccounts(
            {
              items,
              availableJobs,
              historicalStandards,
              archivedJobs,
              activeJobCount,
              historicalStandardCount: historicalStandards.length,
              matched: null,
              hasPrompt: false,
              liveSyncError: syncOut.liveSyncError,
              liveSyncSummary: syncOut.liveSyncSummary,
              syncResults: syncOut.syncResults
            },
            configuredAccounts
          )
          return jsonOk({ ok: true, data: payload, ...payload })
        }

        // 19c. POST /api/recruiting/job-prompts/bind-from-history (Item #358 deep-clone reuse from Historical Standard Library)
        if (method === 'POST' && cleanPath === '/api/recruiting/job-prompts/bind-from-history') {
          const parsed = bindFromHistoryInputSchema.parse(req.body ?? {})
          const result = await jobPromptStore.bindFromHistory(parsed)
          return jsonOk({ ok: true, data: result, ...result })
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
          // Item #573 R4 P0-4: Fail-closed authoritative lookup in JobPromptStore.
          // (1) Never swallow store read errors; (2) Cross-check contradictory title/platform/accountId;
          // (3) Inherit authoritative `(platform, accountId)` from stored record when omitted in request!
          let effectiveInput = parsed
          const reqJobKey = parsed.jobKey?.trim()
          if (reqJobKey) {
            let storedItems: JobPromptRecord[]
            try {
              storedItems = await jobPromptStore.list()
            } catch {
              return jsonError(
                500,
                'JOB_PROMPT_STORE_ERROR',
                '读取岗位画像存储失败，为防止绕过归属约束已拦截校准请求，请稍后重试。'
              )
            }
            let storedRec: JobPromptRecord | undefined = storedItems.find(
              (it) => it.jobKey === reqJobKey
            )
            if (!storedRec) {
              const parsedReqKey = parseCalibrationJobKey(reqJobKey)
              if (
                parsedReqKey &&
                !parsedReqKey.isUnifiedAll &&
                !parsedReqKey.isSyntheticTitleKey &&
                parsedReqKey.comparableRealJobId
              ) {
                const realIdMatches = storedItems.filter((it) => {
                  if (it.platform === 'all') return false
                  const itRealId =
                    parseCalibrationJobKey(it.jobKey)?.comparableRealJobId ??
                    (it.jobId?.trim() && !it.jobId.trim().startsWith('title:')
                      ? it.jobId.trim()
                      : null)
                  if (itRealId !== parsedReqKey.comparableRealJobId) return false
                  if (parsedReqKey.platform && it.platform !== parsedReqKey.platform) return false
                  if (
                    parsed.platform &&
                    parsed.platform !== 'all' &&
                    it.platform !== parsed.platform
                  ) {
                    return false
                  }
                  return true
                })
                if (realIdMatches.length === 1) {
                  storedRec = realIdMatches[0]
                } else if (realIdMatches.length > 1) {
                  const reqAccTrim = parsed.accountId?.trim()
                  if (reqAccTrim && reqAccTrim !== 'all') {
                    const accMatches = realIdMatches.filter(
                      (it) =>
                        it.accountId?.trim() &&
                        normalizeAccountId(it.accountId) === normalizeAccountId(reqAccTrim)
                    )
                    if (accMatches.length === 1) {
                      storedRec = accMatches[0]
                    } else if (accMatches.length > 1) {
                      return jsonError(
                        400,
                        'FEEDBACK_JOB_MISMATCH',
                        `目标岗位键「${reqJobKey}」命中多条已存画像，存在归属歧义，请使用完整岗位键后重试。`
                      )
                    }
                  } else {
                    const distinctScopes = new Set(
                      realIdMatches.map(
                        (it) => `${it.platform}:${it.accountId?.trim() ? normalizeAccountId(it.accountId) : ''}`
                      )
                    )
                    if (distinctScopes.size > 1) {
                      return jsonError(
                        400,
                        'FEEDBACK_JOB_MISMATCH',
                        `目标岗位键「${reqJobKey}」同时命中多个平台或账号的已存画像，请指定完整岗位键或单一账号后重试。`
                      )
                    }
                    storedRec = realIdMatches[0]
                  }
                }
              }
            }
            if (storedRec) {
              const normStoredTitle = storedRec.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase()
              const normReqTitle = parsed.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase()
              if (normStoredTitle && normReqTitle && normStoredTitle !== normReqTitle) {
                return jsonError(
                  400,
                  'FEEDBACK_JOB_MISMATCH',
                  `目标岗位标识冲突：已存画像键「${reqJobKey}」对应岗位「${storedRec.jobTitle}」，与请求岗位「${parsed.jobTitle}」不一致，已拦截以防跨岗污染。`
                )
              }
              if (
                storedRec.platform !== 'all' &&
                parsed.platform &&
                parsed.platform !== 'all' &&
                parsed.platform !== storedRec.platform
              ) {
                return jsonError(
                  400,
                  'FEEDBACK_JOB_MISMATCH',
                  `目标岗位平台冲突：已存画像键「${reqJobKey}」属于「${storedRec.platform}」，与请求平台「${parsed.platform}」不一致，已拦截以防跨平台污染。`
                )
              }
              if (
                storedRec.platform !== 'all' &&
                storedRec.accountId?.trim() &&
                parsed.accountId?.trim() &&
                normalizeAccountId(storedRec.accountId) !== normalizeAccountId(parsed.accountId)
              ) {
                return jsonError(
                  400,
                  'FEEDBACK_JOB_MISMATCH',
                  `目标岗位账号冲突：已存画像键「${reqJobKey}」绑定账号「${storedRec.accountId}」，与请求账号「${parsed.accountId}」不一致，已拦截以防跨账号污染。`
                )
              }
              if (storedRec.platform !== 'all') {
                const inheritedPlatform =
                  !parsed.platform || parsed.platform === 'all'
                    ? storedRec.platform
                    : parsed.platform
                const inheritedAccountId =
                  !parsed.accountId?.trim() && storedRec.accountId?.trim()
                    ? storedRec.accountId.trim()
                    : parsed.accountId
                effectiveInput = {
                  ...parsed,
                  platform: inheritedPlatform,
                  ...(inheritedAccountId ? { accountId: inheritedAccountId } : {})
                }
              }
            }
          }
          const calibrated = await jobPromptGenerator.calibrateFromFeedback(effectiveInput)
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
            accountId: parsed.accountId,
            accountLabel: parsed.accountLabel,
            accountName: parsed.accountName,
            jobId: parsed.jobId,
            jobTitle: parsed.jobTitle,
            prompt: parsed.prompt,
            platformKeywords: parsed.platformKeywords,
            calibrationStatus: parsed.calibrationStatus,
            revisionSummary: parsed.revisionSummary,
            feedbackCount: parsed.feedbackCount,
            handedOverAt: parsed.handedOverAt,
            autoPushConfig: parsed.autoPushConfig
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

        // 24. Beisen dual-engine & Mavens+ AI Phone routes (`/api/recruiting/beisen/*`)
        if (cleanPath.startsWith('/api/recruiting/beisen/') && !configStore.getEnableBeisenSync()) {
          return jsonError(
            403,
            'BEISEN_FEATURE_DISABLED',
            '当前租户未启用北森集成与 AI 电话外呼功能'
          )
        }

        // 24. GET /api/recruiting/beisen/status (dual-engine OpenAPI + Personal Web)
        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/status') {
          if (!deps.beisenService) {
            return jsonError(503, 'BEISEN_SERVICE_UNAVAILABLE', '当前环境未启用北森 OpenAPI 流程服务')
          }
          const verifyParam = req.query?.verify === '1' || req.query?.verify === 'true'
          const verifyOpenApiParam =
            req.query?.verifyOpenApi === '1' || req.query?.verifyOpenApi === 'true'
          const verifyWebLive = verifyParam
          const verifyOpenApiLive = verifyOpenApiParam || verifyParam
          const status = await deps.beisenService.getStatus({
            verifyWebLive,
            verifyOpenApiLive,
            verifyOpenApi: verifyOpenApiLive
          })
          return jsonOk({ ok: true, data: status, ...status })
        }

        // 24b. POST /api/recruiting/beisen/web/sync (one-way read-only browser snapshot -> 0600 local file)
        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/web/sync') {
          if (!deps.beisenService) {
            return jsonError(503, 'BEISEN_SERVICE_UNAVAILABLE', '当前环境未启用北森个人登录服务')
          }
          const parsed = beisenWebSyncRequestSchema.parse(req.body ?? {})
          try {
            const result = await deps.beisenService.webProtocol.syncFromBrowserSnapshot(parsed)
            return jsonOk({
              ok: true,
              data: result,
              synced: result.synced,
              verified: result.ok,
              cookieCount: result.cookieCount,
              personalWeb: result.personalWeb
            })
          } catch (err) {
            if (err instanceof BeisenWebProtocolError) {
              return jsonError(400, err.code, err.message, {
                remediation: err.remediation ?? null
              })
            }
            throw err
          }
        }

        // 24c. POST /api/recruiting/beisen/web/verify (live /quark/s/k + /quark/s/tp probe)
        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/web/verify') {
          if (!deps.beisenService) {
            return jsonError(503, 'BEISEN_SERVICE_UNAVAILABLE', '当前环境未启用北森个人登录服务')
          }
          const result = await deps.beisenService.webProtocol.verifyLive()
          return jsonOk({
            ok: true,
            data: result,
            verified: result.ok,
            personalWeb: result.personalWeb
          })
        }

        // 24d. Item #347: Beisen Mavens+ AI Phone Desktop Workbench API (Owner Peer only)
        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/phone/status') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const status = await deps.beisenMavensPhoneService.getStatus()
          const counts = (await deps.beisenPhonePoller?.getSseSnapshot())?.counts ?? {
            all: 0,
            calling: 0,
            connected: 0,
            unreached: 0,
            unknown: 0
          }
          const payload = {
            ...status,
            counts,
            activePollingCount: deps.beisenPhonePoller?.getActivePollingCount() ?? 0
          }
          return jsonOk({ ...payload, ok: true, data: payload })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/phone/calls') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const syncRaw = req.query?.sync
          const sync = syncRaw === '0' || syncRaw === 'false' ? false : true
          const limitRaw = req.query?.limit ? Number(req.query.limit) : undefined
          const data = await deps.beisenMavensPhoneService.listCalls({
            status: req.query?.status,
            q: req.query?.q,
            sync,
            limit: Number.isFinite(limitRaw) ? limitRaw : undefined
          })
          return jsonOk({ ok: true, data, ...data })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/phone/preflight/applicants') {
          if (!deps.beisenPhonePreflightService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话预检服务')
          }
          const limitRaw = req.query?.limit ? Number(req.query.limit) : undefined
          const data = await deps.beisenPhonePreflightService.searchApplicants(
            req.query?.q ?? '',
            Number.isFinite(limitRaw) ? limitRaw : 15
          )
          return jsonOk({ ok: true, data, ...data })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/phone/preflight/interviewers') {
          if (!deps.beisenPhonePreflightService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话预检服务')
          }
          const data = await deps.beisenPhonePreflightService.searchInterviewers(req.query?.q ?? '')
          return jsonOk({ ...data, ok: true, data })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/phone/preflight/slots') {
          if (!deps.beisenPhonePreflightService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话预检服务')
          }
          const parsed = beisenPhonePreflightSlotsBodySchema.parse(req.body ?? {})
          const data = await deps.beisenPhonePreflightService.listReservableSlots(parsed)
          return jsonOk({ ok: true, data, ...data })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/beisen/phone/preflight/templates') {
          if (!deps.beisenPhonePreflightService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话预检服务')
          }
          const refresh = req.query?.refresh === '1' || req.query?.refresh === 'true'
          const data = await deps.beisenPhonePreflightService.listIntentionTemplates({ refresh })
          return jsonOk({ ok: true, data, ...data })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/phone/calls/preview') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const parsed = beisenPhonePreviewBodySchema.parse(req.body ?? {})
          const result = await deps.beisenMavensPhoneService.previewCall(parsed)
          return jsonOk({ ...result, ok: true, data: result })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/phone/calls/execute') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const parsed = beisenPhoneExecuteBodySchema.parse(req.body ?? {})
          const result = await deps.beisenMavensPhoneService.executeCall(parsed)
          return jsonOk({ ...result, ok: true, data: result })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/phone/calls/continue') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const parsed = beisenPhoneContinueBodySchema.parse(req.body ?? {})
          const result = await deps.beisenMavensPhoneService.continueCall(parsed)
          return jsonOk({ ...result, ok: true, data: result })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/beisen/phone/calls/cancel') {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const parsed = beisenPhoneCancelBodySchema.parse(req.body ?? {})
          const result = await deps.beisenMavensPhoneService.cancelCall(parsed)
          return jsonOk({ ...result, ok: true, data: result })
        }

        const beisenPhoneReadbackMatch = cleanPath.match(
          /^\/api\/recruiting\/beisen\/phone\/calls\/([^/]+)\/readback$/
        )
        if (method === 'POST' && beisenPhoneReadbackMatch) {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const callId = decodeURIComponent(beisenPhoneReadbackMatch[1])
          const parsed = beisenPhoneReadbackBodySchema.parse(req.body ?? {})
          const res = await deps.beisenMavensPhoneService.readbackAndPersistById(callId, {
            allowFetchResult: parsed.allowFetchResult
          })
          const manualOut = await deps.beisenPhonePoller?.handleManualReadback(res.item, res.entry)
          const latestDetail = await deps.beisenMavensPhoneService.getCallDetail(res.item.id)
          const finalItem = latestDetail?.item ?? res.item
          const payload = {
            item: finalItem,
            source: res.source,
            writesPerformed: res.writesPerformed,
            slotMismatch: res.slotMismatch,
            notifiedNow: manualOut?.notifiedNow ?? false
          }
          return jsonOk({ ok: true, data: payload, ...payload })
        }

        const beisenPhoneDetailMatch = cleanPath.match(
          /^\/api\/recruiting\/beisen\/phone\/calls\/([^/]+)$/
        )
        if (method === 'GET' && beisenPhoneDetailMatch) {
          if (!deps.beisenMavensPhoneService) {
            return jsonError(503, 'BEISEN_PHONE_SERVICE_UNAVAILABLE', '当前环境未启用北森 AI 电话外呼服务')
          }
          const callId = decodeURIComponent(beisenPhoneDetailMatch[1])
          const detail = await deps.beisenMavensPhoneService.getCallDetail(callId)
          if (!detail) {
            return jsonError(404, 'BEISEN_PHONE_CALL_NOT_FOUND', `未找到北森 AI 外呼记录：${callId}`)
          }
          return jsonOk({ ok: true, data: detail, ...detail })
        }

        // 25. GET /api/recruiting/dingtalk/status
        if (method === 'GET' && cleanPath === '/api/recruiting/dingtalk/status') {
          if (!deps.dingtalkHmService) {
            return jsonError(503, 'DINGTALK_HM_SERVICE_UNAVAILABLE', '当前环境未启用钉钉用人部门追问服务')
          }
          const status = await deps.dingtalkHmService.getStatus()
          return jsonOk({ ok: true, data: status, ...status })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/guide/readiness') {
          const GUIDE_PLATFORM_DISPLAY_ORDER: readonly PlatformId[] = [
            'boss',
            'zhilian',
            'liepin',
            '51job'
          ]
          const GUIDE_PLATFORM_SHORT_LABEL: Readonly<Record<PlatformId, string>> = {
            boss: 'BOSS',
            zhilian: '智联',
            liepin: '猎聘',
            '51job': '51job'
          }
          const isSlotVerifiedOnline = (st: ChannelSessionStatus): boolean => {
            if (
              st.state === 'ai_running' ||
              st.state === 'syncing_to_ai' ||
              st.state === 'pausing_ai'
            ) {
              return true
            }
            if (st.state === 'human_gui') {
              return (
                Boolean(st.accountId?.trim()) ||
                Boolean(st.accountName?.trim()) ||
                st.protocolAllowed === true
              )
            }
            return false
          }
          const isSlotNeedsAttention = (st: ChannelSessionStatus): boolean =>
            st.state === 'intervention_required' ||
            Boolean(st.workspaceWarning?.isRiskHold) ||
            Boolean(st.workspaceWarning?.canClearStop)

          const degradedSubsystems: GuideReadinessSubsystem[] = []

          let disabledPlatforms: PlatformId[] = []
          let enabledPlatforms: PlatformId[] = [...GUIDE_PLATFORM_DISPLAY_ORDER]
          const platformItems: GuidePlatformReadinessItem[] = []
          let totalOnlineAccounts = 0
          let totalConfiguredAccounts = 0

          try {
            disabledPlatforms = configStore.getDisabledPlatformsSync()
            const disabledSet = new Set<PlatformId>(disabledPlatforms)
            enabledPlatforms = GUIDE_PLATFORM_DISPLAY_ORDER.filter((p) => !disabledSet.has(p))
            const allSlots = configStore.listAllAccountSlotsSync()
            for (const platform of enabledPlatforms) {
              const configured = allSlots[platform] ?? []
              const slotIds =
                configured.length > 0
                  ? configured.map((slot) => slot.accountId)
                  : [DEFAULT_ACCOUNT_SLOT_ID]
              let onlineSlots = 0
              let needsAttention = false
              for (const accountId of slotIds) {
                const st = coordinator.getStatus(platform, accountId)
                if (isSlotVerifiedOnline(st)) {
                  onlineSlots += 1
                }
                if (isSlotNeedsAttention(st)) {
                  needsAttention = true
                }
              }
              totalConfiguredAccounts += slotIds.length
              totalOnlineAccounts += onlineSlots
              platformItems.push({
                platform,
                label: GUIDE_PLATFORM_SHORT_LABEL[platform],
                totalSlots: slotIds.length,
                onlineSlots,
                loggedIn: onlineSlots > 0,
                needsAttention
              })
            }
          } catch {
            degradedSubsystems.push('channels')
          }

          let zhiyuReady = false
          let zhiyuExpired = false
          try {
            const zhiyuAuth = await zhiyuClient.getAuthStatus(false)
            zhiyuReady = Boolean(zhiyuAuth?.authenticated)
            zhiyuExpired = Boolean(!zhiyuReady && zhiyuAuth?.error)
          } catch {
            degradedSubsystems.push('zhiyu')
          }

          const enableBeisen = configStore.getEnableBeisenSync()
          let beisenPersonalWebReady = false
          let beisenPersonalWebState: BeisenPersonalWebState = 'logged_out'
          let beisenOpenApiReady = false
          if (enableBeisen) {
            try {
              if (!deps.beisenService) {
                degradedSubsystems.push('beisen')
              } else {
                const beisenStatus =
                  typeof deps.beisenService.runLocalOnlyStatus === 'function'
                    ? await deps.beisenService.runLocalOnlyStatus(() =>
                        deps.beisenService!.getStatus({ verifyWebLive: false })
                      )
                    : await deps.beisenService.getStatus({ verifyWebLive: false })
                beisenOpenApiReady =
                  beisenStatus?.transportMode === 'proxy'
                    ? Boolean(
                        beisenStatus.configured &&
                          beisenStatus.openApiHealthDetail?.state === 'healthy'
                      )
                    : Boolean(
                        beisenStatus?.configured &&
                          beisenStatus.openApiHealth !== 'auth_failed' &&
                          beisenStatus.openApiHealth !== 'ip_blocked' &&
                          beisenStatus.openApiHealth !== 'error'
                      )
                beisenPersonalWebState = beisenStatus?.personalWeb?.state ?? 'logged_out'
                beisenPersonalWebReady = beisenPersonalWebState === 'online'
              }
            } catch {
              degradedSubsystems.push('beisen')
            }
          }

          let mobilePairedCount = 0
          let mobileRelayConfigured = false
          try {
            const mobileStatus = await mobileRelayService.getStatus(false)
            mobilePairedCount = Array.isArray(mobileStatus?.devices) ? mobileStatus.devices.length : 0
            mobileRelayConfigured = Boolean(mobileStatus?.configured)
          } catch {
            degradedSubsystems.push('mobile')
          }

          let commissionVisible = false
          if (configStore.getEnableCommissionSync()) {
            try {
              if (typeof deps.isCommissionVisible === 'function') {
                commissionVisible = Boolean(deps.isCommissionVisible())
              } else if (deps.commissionRuntimeManager) {
                commissionVisible =
                  deps.commissionRuntimeManager.getDomainResolver().findCommissionBots().length > 0
              }
            } catch {
              degradedSubsystems.push('commission')
              commissionVisible = false
            }
          }

          const loggedInPlatformCount = platformItems.filter((item) => item.loggedIn).length
          const readiness: RecruitingGuideReadinessResponse = {
            enabledPlatforms,
            disabledPlatforms,
            platforms: {
              ready: loggedInPlatformCount > 0,
              loggedInPlatformCount,
              enabledPlatformCount: enabledPlatforms.length,
              totalOnlineAccounts,
              totalConfiguredAccounts,
              items: platformItems
            },
            zhiyu: {
              ready: zhiyuReady,
              expired: zhiyuExpired
            },
            beisen: {
              ready: beisenPersonalWebReady,
              personalWebReady: beisenPersonalWebReady,
              personalWebState: beisenPersonalWebState,
              openApiReady: beisenOpenApiReady
            },
            mobile: {
              ready: mobilePairedCount > 0,
              pairedDeviceCount: mobilePairedCount,
              relayConfigured: mobileRelayConfigured
            },
            commissionVisible,
            enableBeisen,
            degradedSubsystems,
            checkedAt: new Date().toISOString()
          }
          return jsonOk({ ok: true, data: readiness, ...readiness })
        }

        if (method === 'GET' && cleanPath === '/api/recruiting/preferences') {
          const cfg = await configStore.getConfig()
          const prefs = {
            dispatcherSummaryOnly: cfg.dispatcherSummaryOnly,
            blockerDesktopNotify: cfg.blockerDesktopNotify !== false,
            disabledPlatforms: configStore.getDisabledPlatformsSync(),
            enabledPlatforms: configStore.getEnabledPlatformsSync(),
            autoOpenBotsOnStartup: cfg.autoOpenBotsOnStartup !== false,
            zhiyuOrigin: configStore.getZhiyuOriginSync(),
            enableCommission: configStore.getEnableCommissionSync(),
            enableBeisen: configStore.getEnableBeisenSync(),
            tenantBrandName: configStore.getTenantBrandNameSync()
          }
          return jsonOk({ ok: true, data: prefs, ...prefs })
        }

        if (method === 'PATCH' && cleanPath === '/api/recruiting/preferences') {
          const bodySchema = z.object({
            dispatcherSummaryOnly: z.boolean().optional(),
            blockerDesktopNotify: z.boolean().optional(),
            disabledPlatforms: z.array(platformIdSchema).optional(),
            autoOpenBotsOnStartup: z.boolean().optional(),
            zhiyuOrigin: z.string().url().optional(),
            enableCommission: z.boolean().optional(),
            enableBeisen: z.boolean().optional(),
            tenantBrandName: z.string().trim().min(1).max(80).optional()
          })
          const parsed = bodySchema.parse(req.body ?? {})
          const updated = await configStore.updateConfig({
            ...(parsed.dispatcherSummaryOnly !== undefined
              ? { dispatcherSummaryOnly: parsed.dispatcherSummaryOnly }
              : {}),
            ...(parsed.blockerDesktopNotify !== undefined
              ? { blockerDesktopNotify: parsed.blockerDesktopNotify }
              : {}),
            ...(parsed.disabledPlatforms !== undefined
              ? { disabledPlatforms: parsed.disabledPlatforms }
              : {}),
            ...(parsed.autoOpenBotsOnStartup !== undefined
              ? { autoOpenBotsOnStartup: parsed.autoOpenBotsOnStartup }
              : {}),
            ...(parsed.zhiyuOrigin !== undefined ? { zhiyuOrigin: parsed.zhiyuOrigin } : {}),
            ...(parsed.enableCommission !== undefined
              ? { enableCommission: parsed.enableCommission }
              : {}),
            ...(parsed.enableBeisen !== undefined ? { enableBeisen: parsed.enableBeisen } : {}),
            ...(parsed.tenantBrandName !== undefined
              ? { tenantBrandName: parsed.tenantBrandName }
              : {})
          })
          if (
            (parsed.disabledPlatforms !== undefined ||
              parsed.enableBeisen !== undefined ||
              parsed.zhiyuOrigin !== undefined) &&
            deps.botVisibilityReconciler
          ) {
            await deps.botVisibilityReconciler
              .reconcile(updated.disabledPlatforms ?? [], configStore.getEnableBeisenSync())
              .catch(() => undefined)
          }
          const prefs = {
            dispatcherSummaryOnly: updated.dispatcherSummaryOnly,
            blockerDesktopNotify: updated.blockerDesktopNotify !== false,
            disabledPlatforms: configStore.getDisabledPlatformsSync(),
            enabledPlatforms: configStore.getEnabledPlatformsSync(),
            autoOpenBotsOnStartup: updated.autoOpenBotsOnStartup !== false,
            zhiyuOrigin: configStore.getZhiyuOriginSync(),
            enableCommission: configStore.getEnableCommissionSync(),
            enableBeisen: configStore.getEnableBeisenSync(),
            tenantBrandName: configStore.getTenantBrandNameSync()
          }
          return jsonOk({ ok: true, data: prefs, ...prefs })
        }

        // 26. Sales Commission Specialist routes (`/api/recruiting/commission/*`, owner-only)
        if (cleanPath.startsWith('/api/recruiting/commission/')) {
          if (!configStore.getEnableCommissionSync()) {
            return jsonError(
              403,
              'COMMISSION_FEATURE_DISABLED',
              '当前租户未启用销售提成功能'
            )
          }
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
            const forceRefresh = req.query?.force === '1' || req.query?.force === 'true'
            const status = await mgr.getStatus(verify, { forceRefresh })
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

        // 28. Manual One-Click Incident Report (`/api/recruiting/incidents/report`, owner-only)
        if (method === 'POST' && cleanPath === '/api/recruiting/incidents/report') {
          const bodySchema = z
            .object({
              category: z.string().max(64).optional(),
              tag: z.string().max(64).optional(),
              userNote: z.string().max(1_000).optional(),
              includeDiagnostics: z.boolean().optional()
            })
            .default({})
          const parsed = bodySchema.parse(req.body ?? {})
          const result = await incidentReporter.reportManual(parsed)
          return jsonOk({ ok: true, data: result, ...result })
        }

        // 29. Active Specialist Blocker Alerts (`/api/recruiting/blockers/*`, owner-only)
        if (method === 'GET' && cleanPath === '/api/recruiting/blockers/active') {
          const items = deps.blockerWatcher?.listActiveAlerts() ?? []
          return jsonOk({ ok: true, data: { items }, items })
        }

        if (method === 'POST' && cleanPath === '/api/recruiting/blockers/ack') {
          const bodySchema = z
            .object({
              alertId: z.string().min(1).max(128).optional(),
              all: z.boolean().optional()
            })
            .default({})
          const parsed = bodySchema.parse(req.body ?? {})
          const acknowledged =
            parsed.all || !parsed.alertId
              ? (deps.blockerWatcher?.ackAllAlerts() ?? 0)
              : deps.blockerWatcher?.ackAlert(parsed.alertId)
                ? 1
                : 0
          return jsonOk({
            ok: true,
            data: { acknowledged },
            acknowledged
          })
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
    if (response.streamAttachment) {
      await streamVerifiedAttachment(req, res, response.streamAttachment)
      return true
    }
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

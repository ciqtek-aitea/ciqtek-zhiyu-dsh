import type { TurnIsolation } from './services/turn-isolation.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  classifyHumanJudgment,
  isVisibleInCalibrationWorkbench
} from '../shared/calibration-semantics.js'
import {
  doesSyntheticTitleKeyMatchTitle,
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey
} from '../shared/calibration-scope.js'
import {
  PLATFORM_DISPLAY_LABELS,
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  formatPlatformDisabledMessage
} from '../shared/channels.js'
import { expandZhilianKeywordsForRead } from '../shared/zhilian-keywords.js'
import {
  MAX_COMMUNICATION_CONFIRMATIONS,
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations
} from '../shared/communication-confirmations.js'
import { validateChannelOutboundMessagePolicy } from '../shared/greeting-policy.js'
import {
  candidateHandoffProfileSchema,
  channelAcceptAttachmentInputSchema,
  communicationConfirmationSchema,
  inferSourcingChannelFromIdentifier,
  jobContextSchema,
  jobPromptPlatformSchema,
  normalizeSourcingChannel,
  platformIdSchema,
  reviewCandidateSchema,
  reviewRoundFileSchema
} from '../shared/schemas.js'
export { channelAcceptAttachmentInputSchema } from '../shared/schemas.js'
import {
  DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT,
  type AutoPushAttemptResult,
  type BossPaidSearchPolicyInfo,
  type BossSearchChatSummary,
  type CalibrationKeywordNotice,
  type CandidateDecision,
  type CandidateFollowUpHandle,
  type ChannelAccountSlotStatusView,
  type ChannelSlotKey,
  type CrossJobBacklogNotice,
  type JobPromptPlatform,
  type JobPromptRecord,
  type LiepinOnlineExportFormat,
  type NeverReconciledSlotSummary,
  type PlatformId,
  type PlatformKeywordsMap,
  type ReviewCandidate,
  type ReviewRoundFile,
  type TalentPoolArchivedAttachmentVersion,
  type TalentPoolCandidateDetail
} from '../shared/types.js'
import { enforceRoundGrounding } from './grounding.js'
import {
  ACCOUNT_BOT_PROVISION_TOOL_NAME,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_STATUS_TOOL_NAME,
  CALIBRATION_MANAGE_TOOL_NAME,
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  CLEAR_DEAD_LOCK_TOOL_NAME,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME,
  evaluateAccountBotProvisionGuard,
  evaluateBeisenPhoneToolGuard,
  evaluateBotAccountScopeGuard,
  evaluateChiefOfStaffToolGuard,
  evaluateClearDeadLockAccessGuard,
  evaluatePreExecuteGuard,
  executeWithPreExecuteGuard,
  extractPlatformGreetExecuteTarget,
  fullResumeRequiredErrorCode,
  PreExecuteGuardBlockedError,
  runWithPreExecuteGuardOptions,
  type EvaluatePreExecuteGuardOptions
} from './guard-policy.js'
import type { AccountBotService } from './services/account-bot-service.js'
import type { BotsDomainResolver } from './services/commission-isolation.js'
import { CalibrationManageService } from './services/calibration-manage-service.js'
import { BeisenMavensPhoneService } from './services/beisen-mavens-phone-service.js'
import { LocalLedgerAggregator } from './services/local-ledger-aggregator.js'
import {
  CANDIDATE_PRIOR_ACTION_SKIP_CODES,
  auditAndSkipCorruptOrUnattributableHistory,
  autoHealZhilianFreeGreetFalseAlarmStop,
  extractCandidateIdsFromObject,
  inspectSlotLocksAndIntents,
  inspectSlotRiskHold,
  isCorruptOrUnattributableHistoricalIntent,
  matchCandidateHistoricalUnresolved,
  mergeSlotLockInspections
} from './services/lock-inspector.js'
import type { SpecialistBlockerWatcher } from './services/specialist-blocker-watcher.js'
import { autoDrainInboxAttachments } from './services/inbox-attachment-auto-drainer.js'
import {
  executeAuditAndPruneMemoryOpsAction,
  executeMutePlatformOpsAction
} from './services/ops-hygiene-actions.js'
import type { PlatformMuteStore } from './services/platform-mute-store.js'
import { ZhiyuQueryService } from './services/zhiyu-query-service.js'
import {
  resolveChannelAccount,
  type AccountResolverCandidateSummary,
  type ResolvedAccountInfo
} from './services/account-resolver.js'
import {
  ZhilianExportQuotaStore,
  resolveZhilianAutoExportDailyCap
} from './services/zhilian-export-quota.js'
import { extractLocalAttachmentText } from './services/attachment-text-extractor.js'
import { AutoZhiyuPushService } from './services/auto-zhiyu-push-service.js'
import { CaptureBatchStore } from './services/capture-batch-store.js'
import {
  computeSlotAiReadiness,
  extractBossQuotaChannels,
  extractZhilianQuotaScenes,
  inspectPlatformStopFile,
  type BossWorkspacePaidSearchInspection,
  type ChannelSessionCoordinator
} from './services/channel-coordinator.js'
import {
  evaluateAttachmentsPreGuard,
  extractRawInboxRowIdentity,
  inspectLocalCandidateLedger,
  projectCompactJobPromptDirectoryItem,
  projectCompactSourcingOutput,
  type CompactCandidateCard
} from './services/compact-card-projector.js'
import { InboxReconcileStore } from './services/inbox-reconcile-store.js'
import {
  analyzeHistoryMessagesForReconcile,
  computeCrossJobBacklogNotice,
  extractPlatformOwnUserId,
  runUnifiedInboxReconcile
} from './services/inbox-reconciler.js'
import type { ConfigStore } from './services/config-store.js'
import type { RoundHygieneSupervisor } from './services/round-hygiene-supervisor.js'
import {
  RoundProgressTracker,
  type RoundProgressSnapshot
} from './services/round-progress-tracker.js'
import {
  buildJobPromptMissingHighRiskAlert,
  CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
  evaluateCandidateGreetHardRedlines,
  findReviewDecisionContradictions,
  JOB_PROMPT_MISSING_HIGH_RISK_CODE,
  parseJobPromptHardRedlines,
  REVIEW_DECISION_CONTRADICTION_CODE,
  type JobPromptMissingHighRiskAlert
} from './services/candidate-hard-redline.js'
import {
  buildCalibrationGateBlockedCliResult,
  evaluatePreSourcingCalibrationGate,
  type PreSourcingCalibrationGateResult
} from './services/calibration-truth-gate.js'
import {
  buildZpBlockedJobsSnapshotSync,
  type PlatformSlotHaltInput
} from './services/zp-gate-visibility.js'
import {
  buildAuditedSaveReviewJobContext,
  collectSaveReviewHardRedlineWarnings,
  rejectIfSyntheticChannelJobId,
  resolveAuthoritativeJobTitleForGate,
  resolveUniqueSaveReviewAuditPrompt,
  resolveZhiyuPushAccountId,
  type SaveReviewHardRedlineWarning
} from './services/channel-job-id-guard.js'
import {
  executeStaleInboxBacklogSettlement,
  maybeSettleUnrecoverableGhostOnError
} from './services/inbox-stale-settler.js'
import {
  buildWidePoolSliceBlockedCliResult,
  evaluateWidePoolSliceFeedback,
  hasEffectiveSearchSlice,
  planZhilianPreSearchSlices,
  WidePoolSpinTracker
} from './services/search-slice-planner.js'
import {
  compactCalibrationFollowUpHandle,
  isPlaceholderJobKey,
  resolveInboxCandidateRealJob,
  truncateCalibrationListText
} from './services/inbox-job-attributor.js'
import { buildSanitizedAttachmentSummary } from './services/attachment-summary-sanitizer.js'
import {
  collectDistinctJobIds,
  formatJobRotationHintLine,
  isNumericEncryptedJobIdPair,
  JobRotationStore
} from './services/job-rotation-store.js'
import {
  assembleJobPromptForPlatform,
  extractLiveJobMetadata,
  extractLivePlatformJobs,
  JobPromptStore
} from './services/job-prompt-store.js'
import {
  buildCompactSingleJobDescriptionPayload,
  JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE,
  LiveJobDescriptionService
} from './services/live-job-description-service.js'
import {
  buildOutboundMessagePolicyBlockedCliResult,
  inspectSingleResumePayloadValidity,
  loadOptionalZhilianJobRoleKeyMap,
  normalizeZhilianSearchSort,
  sanitizeZhilianSearchKeyword,
  normalizeZhilianChannelInput,
  resolveAndValidateZhilianSearchControls,
  validateNormalizedZhilianSearchFilters,
  validateZhilianSearchKeywordGuard,
  type CliExecutionResult,
  type NodeCliRunner
} from './services/node-cli-runner.js'
import { ingestResumeJsonFiles } from './services/shell-resume-ingestor.js'
import {
  extractUnmaskedEmail,
  extractUnmaskedPhone,
  extractUnmaskedWechat,
  needsUnlockedOnlineResumeRefresh,
  TalentPoolStore
} from './services/talent-pool-store.js'
import type { ZhiyuClient } from './services/zhiyu-client.js'
import {
  ZhiyuPushService,
  type BotListReviewersResult,
  type BotPushBatchResult
} from './services/zhiyu-push-service.js'

const POST_DOWNLOAD_HYDRATION_TIMEOUT_MS = 45_000

function withSoftTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    }),
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`${label}_TIMEOUT`) as Error & { code?: string }
        err.code = `${label}_TIMEOUT`
        reject(err)
      }, timeoutMs)
    })
  ])
}

function detectContactPresenceInText(text: string | null | undefined): boolean | null {
  if (typeof text !== 'string' || !text.trim()) return null
  const compact = text.replace(/[\s\u00a0-]+/g, '')
  const hasPhone = /(?<!\d)1[3-9]\d{9}(?!\d)/.test(compact)
  const hasEmail = /[^\s@*]+@[^\s@*]+\.[a-zA-Z]{2,}/.test(text)
  return hasPhone || hasEmail
}

function extractExportedOnlineResumeFile(data: unknown): {
  localPath: string
  filename: string | null
  format: LiepinOnlineExportFormat
} | null {
  const root =
    data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null
  if (!root) return null
  const nested =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root
  const rawPath =
    (typeof nested.file === 'string' && nested.file.trim()) ||
    (typeof nested.saved === 'string' && nested.saved.trim()) ||
    (typeof nested.savedPath === 'string' && nested.savedPath.trim()) ||
    (typeof nested.outputFile === 'string' && nested.outputFile.trim()) ||
    (typeof root.file === 'string' && root.file.trim()) ||
    (typeof root.saved === 'string' && root.saved.trim()) ||
    (typeof root.savedPath === 'string' && root.savedPath.trim()) ||
    (typeof root.outputFile === 'string' && root.outputFile.trim()) ||
    ''
  if (!rawPath) return null
  const rawFilename =
    (typeof nested.suggestedFilename === 'string' && nested.suggestedFilename.trim()) ||
    (typeof nested.filename === 'string' && nested.filename.trim()) ||
    (typeof root.suggestedFilename === 'string' && root.suggestedFilename.trim()) ||
    (typeof root.filename === 'string' && root.filename.trim()) ||
    null
  const rawFmt = nested.format ?? root.format
  const format: LiepinOnlineExportFormat = rawFmt === 'word' ? 'word' : DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT
  return { localPath: rawPath, filename: rawFilename, format }
}

export interface RecruitingToolDefinition<TOutputInput = Record<string, unknown>, TOutput = unknown> {
  name: string
  description: string
  readOnly: boolean
  inputSchema: z.ZodType<TOutputInput, z.ZodTypeDef, unknown>
  execute: (input: TOutputInput) => Promise<TOutput>
}

export interface RecruitingToolsDependencies {
  turnIsolation?: TurnIsolation
  cliRunner: NodeCliRunner
  coordinator: ChannelSessionCoordinator
  configStore: ConfigStore
  domainResolver?: BotsDomainResolver
  talentPoolStore?: TalentPoolStore
  captureBatchStore?: CaptureBatchStore
  jobPromptStore?: JobPromptStore
  liveJobDescriptionService?: LiveJobDescriptionService
  zhiyuClient?: ZhiyuClient
  zhiyuPushService?: ZhiyuPushService
  autoZhiyuPushService?: AutoZhiyuPushService
  roundProgressTracker?: RoundProgressTracker
  jobRotationStore?: JobRotationStore
  inboxReconcileStore?: InboxReconcileStore
  enforceInboxFirstOnScheduledTurns?: boolean
  /** Step 1: Hard-block active sourcing/greet when target job prompt is missing/incomplete/conflicting. */
  enforceCalibrationTruthGate?: boolean
  /** Item #817 Knife 2: Default post-reconcile automatic attachment drain (true in prod, false with mock cliExecutor unless overridden). */
  autoDrainAttachmentsDefault?: boolean
  roundHygieneSupervisor?: RoundHygieneSupervisor
  platformMuteStore?: PlatformMuteStore
  blockerWatcher?: SpecialistBlockerWatcher
  accountBotService?: AccountBotService
  localLedgerAggregator?: LocalLedgerAggregator
  calibrationManageService?: CalibrationManageService
  zhiyuQueryService?: ZhiyuQueryService
  beisenMavensPhoneService?: BeisenMavensPhoneService
  /** Optional override for Zhilian online PDF export soft timeout (default 45s; test hook). */
  onlineExportSoftTimeoutMs?: number
}

const optionalAccountField = z.string().trim().min(1).max(80).optional()

const optionalIdStringField = z
  .union([z.string(), z.number().finite()])
  .transform((v) => String(v).trim())
  .pipe(z.string().min(1))
  .optional()

function parseJsonStringIfWrapped(raw: unknown): unknown {
  let current: unknown = raw
  for (let depth = 0; depth < 2; depth += 1) {
    if (typeof current !== 'string') break
    const trimmed = current.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        current = JSON.parse(trimmed) as unknown
      } catch {
        break
      }
    } else {
      break
    }
  }
  return current
}

const optionalJsonObjectField = z.preprocess((raw) => {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string' && !raw.trim()) return undefined
  const parsed = parseJsonStringIfWrapped(raw)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed
  }
  return raw
}, z.record(z.string(), z.unknown()).optional())

const requiredJsonObjectField = (emptyMessage: string) =>
  z.preprocess(
    (raw) => parseJsonStringIfWrapped(raw),
    z.record(z.string(), z.unknown()).refine((obj) => Object.keys(obj).length > 0, {
      message: emptyMessage
    })
  )

const REVIEW_PLACEHOLDER_VALUES = new Set(['', 'n/a', 'na', 'none', 'null', 'undefined', '-', 't'])

function cleanOptionalReviewString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (REVIEW_PLACEHOLDER_VALUES.has(trimmed.toLowerCase())) return null
  return trimmed
}

function normalizeReviewDecision(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const v = raw.trim().toLowerCase()
  if (v === 'recommend' || v === 'review' || v === 'reject') return v
  if (v === 'hold' || v === 'maybe' || v === 'pending' || v === 'borderline' || v === '待核' || v === '待定') {
    return 'review'
  }
  if (v === 'pass' || v === 'strong_recommend' || v === '推荐') return 'recommend'
  if (v === 'fail' || v === 'no' || v === '淘汰' || v === '不合适') return 'reject'
  return raw
}

function normalizeReviewJobContextInput(raw: unknown): unknown {
  const parsed = parseJsonStringIfWrapped(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed
  const obj = parsed as Record<string, unknown>
  const title = typeof obj.title === 'string' ? obj.title.trim() : ''
  const rawKey = typeof obj.key === 'string' ? obj.key.trim() : ''
  const rawJobId =
    typeof obj.jobId === 'string'
      ? obj.jobId.trim()
      : typeof obj.jobId === 'number' && Number.isFinite(obj.jobId)
        ? String(obj.jobId)
        : typeof obj.jobNumber === 'string'
          ? obj.jobNumber.trim()
          : ''
  const effectiveKey = rawKey || rawJobId || title
  const next: Record<string, unknown> = {
    ...obj,
    ...(effectiveKey ? { key: effectiveKey } : {}),
    ...(title ? { title } : {})
  }
  if (
    next.recruitmentType !== undefined &&
    next.recruitmentType !== 'social' &&
    next.recruitmentType !== 'campus' &&
    next.recruitmentType !== 'unknown'
  ) {
    delete next.recruitmentType
  }
  return next
}

function normalizeReviewAttachmentInput(raw: unknown): Record<string, unknown> {
  const defaultAttachment = {
    kind: 'none',
    verified: false,
    localPath: null,
    sha256: null,
    filename: null
  }
  const parsed = parseJsonStringIfWrapped(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaultAttachment
  }
  const obj = parsed as Record<string, unknown>
  const rawKind = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : ''
  let kind: 'original_attachment' | 'none' = 'none'
  if (
    rawKind === 'original_attachment' ||
    rawKind === 'pdf' ||
    rawKind === 'word' ||
    rawKind === 'doc' ||
    rawKind === 'docx' ||
    rawKind === 'file' ||
    rawKind === 'attachment' ||
    rawKind === 'resume_pdf'
  ) {
    kind = 'original_attachment'
  } else if (
    rawKind === 'none' ||
    rawKind === 'online_resume' ||
    rawKind === 'online' ||
    rawKind === ''
  ) {
    kind = 'none'
  }
  const localPath = cleanOptionalReviewString(obj.localPath)
  const rawSha = cleanOptionalReviewString(obj.sha256)
  const sha256 = rawSha && /^[a-f0-9]{64}$/i.test(rawSha) ? rawSha.toLowerCase() : null
  const filename = cleanOptionalReviewString(obj.filename)
  const verified =
    kind === 'original_attachment' && Boolean(obj.verified === true) && Boolean(sha256) && Boolean(localPath)
  return {
    kind,
    verified,
    localPath: kind === 'original_attachment' ? localPath : null,
    sha256: kind === 'original_attachment' ? sha256 : null,
    filename: kind === 'original_attachment' ? filename : null,
    ...(typeof obj.reason === 'string' ? { reason: obj.reason } : {}),
    ...(typeof obj.sizeLabel === 'string' ? { sizeLabel: obj.sizeLabel } : {}),
    ...(typeof obj.sourceUrl === 'string' ? { sourceUrl: obj.sourceUrl } : {})
  }
}

function normalizeReviewPushStateInput(raw: unknown): Record<string, unknown> {
  const defaultPushState = {
    status: 'not_pushed',
    requestId: null,
    batchId: null
  }
  const parsed = parseJsonStringIfWrapped(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return defaultPushState
  }
  const obj = parsed as Record<string, unknown>
  const validStatuses = new Set(['not_pushed', 'pushing', 'succeeded', 'unknown', 'failed'])
  const status =
    typeof obj.status === 'string' && validStatuses.has(obj.status.trim())
      ? obj.status.trim()
      : 'not_pushed'
  return {
    ...obj,
    status,
    requestId: cleanOptionalReviewString(obj.requestId),
    batchId: cleanOptionalReviewString(obj.batchId),
    ...(obj.pushedAt !== undefined ? { pushedAt: cleanOptionalReviewString(obj.pushedAt) } : {})
  }
}

function normalizeReviewCandidateInput(raw: unknown): unknown {
  const parsed = parseJsonStringIfWrapped(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed
  const obj = parsed as Record<string, unknown>
  const summary = typeof obj.summary === 'string' ? obj.summary : ''
  const draftReason =
    typeof obj.draftReason === 'string' && obj.draftReason.trim().length > 0
      ? obj.draftReason
      : summary

  // Coerce score from numeric string and clamp 0..100
  let score: unknown = obj.score
  if (typeof score === 'string' && score.trim() !== '') {
    const n = Number(score.trim())
    if (Number.isFinite(n)) score = n
  }
  if (typeof score === 'number' && Number.isFinite(score)) {
    score = Math.max(0, Math.min(100, score))
  }

  // Normalize evidence array (`field`/`point` -> `claim`)
  const rawEvidence = parseJsonStringIfWrapped(obj.evidence)
  const evidence = Array.isArray(rawEvidence)
    ? rawEvidence.map((item) => {
        const parsedItem = parseJsonStringIfWrapped(item)
        if (!parsedItem || typeof parsedItem !== 'object' || Array.isArray(parsedItem)) {
          return parsedItem
        }
        const evObj = parsedItem as Record<string, unknown>
        const claim =
          (typeof evObj.claim === 'string' && evObj.claim.trim()) ||
          (typeof evObj.field === 'string' && evObj.field.trim()) ||
          (typeof evObj.point === 'string' && evObj.point.trim()) ||
          ''
        const sourceQuote =
          (typeof evObj.sourceQuote === 'string' && evObj.sourceQuote) ||
          (typeof evObj.quote === 'string' && evObj.quote) ||
          ''
        return { claim, sourceQuote }
      })
    : rawEvidence === undefined || rawEvidence === null
      ? []
      : rawEvidence

  // Normalize gaps array
  const rawGaps = parseJsonStringIfWrapped(obj.gaps)
  const gaps =
    rawGaps === undefined || rawGaps === null
      ? []
      : typeof rawGaps === 'string'
        ? rawGaps.trim()
          ? [rawGaps.trim()]
          : []
        : Array.isArray(rawGaps)
          ? rawGaps.map((g) => (typeof g === 'string' ? g : String(g ?? ''))).filter((g) => g.trim().length > 0)
          : rawGaps

  const coerceOptionalString = (v: unknown): string | undefined => {
    if (typeof v === 'string') return v
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    return undefined
  }

  const normalizedChannel =
    obj.sourcingChannel === undefined || obj.sourcingChannel === null
      ? obj.sourcingChannel
      : normalizeSourcingChannel(obj.sourcingChannel) ?? undefined

  // Normalize optional communicationConfirmations (unwrap JSON string, preserve empty quotes so Zod hard-rejects)
  const rawConfirmations = parseJsonStringIfWrapped(obj.communicationConfirmations)
  const communicationConfirmations =
    rawConfirmations === undefined || rawConfirmations === null
      ? undefined
      : Array.isArray(rawConfirmations)
        ? rawConfirmations.map((item) => {
            const parsedItem = parseJsonStringIfWrapped(item)
            if (!parsedItem || typeof parsedItem !== 'object' || Array.isArray(parsedItem)) {
              return parsedItem
            }
            const cObj = parsedItem as Record<string, unknown>
            const topic =
              typeof cObj.topic === 'string' ? cObj.topic.trim().toLowerCase() : cObj.topic
            const platformVal =
              typeof cObj.platform === 'string'
                ? cObj.platform.trim().toLowerCase()
                : cObj.platform
            const candidateQuote =
              typeof cObj.candidateQuote === 'string'
                ? cObj.candidateQuote
                : typeof cObj.quote === 'string'
                  ? cObj.quote
                  : cObj.candidateQuote
            return {
              ...cObj,
              topic,
              candidateQuote,
              ...(platformVal !== undefined && platformVal !== ''
                ? { platform: platformVal }
                : {})
            }
          })
        : rawConfirmations

  // Normalize optional handoffProfile (unwrap JSON string wrapper)
  const rawHandoffProfile = parseJsonStringIfWrapped(obj.handoffProfile)
  const handoffProfile =
    rawHandoffProfile === undefined || rawHandoffProfile === null
      ? undefined
      : rawHandoffProfile && typeof rawHandoffProfile === 'object' && !Array.isArray(rawHandoffProfile)
        ? (() => {
            const hObj = rawHandoffProfile as Record<string, unknown>
            const rawTags = parseJsonStringIfWrapped(hObj.tags)
            return {
              ...hObj,
              ...(rawTags !== undefined ? { tags: rawTags } : {})
            }
          })()
        : rawHandoffProfile

  return {
    ...obj,
    uid:
      typeof obj.uid === 'number' && Number.isFinite(obj.uid)
        ? String(obj.uid)
        : typeof obj.uid === 'string'
          ? obj.uid.trim()
          : obj.uid,
    decision: normalizeReviewDecision(obj.decision),
    score,
    summary,
    draftReason,
    evidence,
    gaps,
    ...(normalizedChannel !== undefined ? { sourcingChannel: normalizedChannel } : {}),
    ...(communicationConfirmations !== undefined ? { communicationConfirmations } : {}),
    ...(handoffProfile !== undefined ? { handoffProfile } : {}),
    ...(obj.experienceYears !== undefined
      ? { experienceYears: coerceOptionalString(obj.experienceYears) }
      : {}),
    ...(obj.salary !== undefined ? { salary: coerceOptionalString(obj.salary) } : {}),
    attachment: normalizeReviewAttachmentInput(obj.attachment),
    pushState: normalizeReviewPushStateInput(obj.pushState)
  }
}

const saveReviewJobContextInputSchema = z.preprocess(
  normalizeReviewJobContextInput,
  jobContextSchema
)

const saveReviewCandidatesInputSchema = z.preprocess((raw) => {
  const parsed = parseJsonStringIfWrapped(raw)
  if (!Array.isArray(parsed)) return parsed
  return parsed.map((item) => normalizeReviewCandidateInput(item))
}, z.array(reviewCandidateSchema).min(1))

export interface ChannelAccountsToolResult {
  ok: true
  byPlatform: Partial<Record<PlatformId, ChannelAccountSlotStatusView[]>>
  slots: Array<{
    platform: PlatformId
    accountId: string
    slotKey: string
    label: string
    accountName: string | null
    isDefault: boolean
    state: string
    isAiRunning: boolean
    hasHold: boolean
    aiCanExecute: boolean
    aiReadyToTakeover: boolean
    blockedByHuman: boolean
    blockedReason: string | null
    stateMeaning: string
    syncedJobCount: number
  }>
  count: number
  activeSchedules?: Array<{
    scheduleId: string
    title: string
    kind: string
    status: string
    botId: string | null
    botHandle: string | null
    platform: PlatformId | null
    accountId?: string | null
    sessionId: string | null
    nextScheduledAt?: string | null
    lastDeliveredAt: string | null
    promptPreview?: string | null
  }>
}

export const channelAccountsInputSchema = z
  .object({
    platform: platformIdSchema.optional()
  })
  .default({})

export const whoamiInputSchema = z.object({ account: optionalAccountField }).strict().default({})
export const jobsInputSchema = z.object({ account: optionalAccountField }).strict().default({})
export const quotaInputSchema = z.object({ account: optionalAccountField }).strict().default({})

export const recommendInputSchema = z.object({
  account: optionalAccountField,
  jobId: z.string().min(1, '必须提供猎聘职位 jobId'),
  continuation: z.string().optional(),
  limit: z.number().int().min(1).max(30).optional(),
  resume: z.boolean().optional(),
  extraInput: optionalJsonObjectField
})

export const searchInputSchema = z.object({
  account: optionalAccountField,
  jobId: z.string().min(1, '必须提供猎聘职位 jobId'),
  input: requiredJsonObjectField('必须提供已核平台搜索载荷 input 对象'),
  resume: z.boolean().optional()
})

export const resumeInputSchema = z.object({
  account: optionalAccountField,
  input: requiredJsonObjectField('必须提供简历查询参数 input（含 requestId / jobId / candidateRef 等）'),
  execute: z.boolean().optional().default(false)
})

export const attachmentsInputSchema = z.object({
  account: optionalAccountField,
  candidateRef: z.string().min(1).optional(),
  attachmentMessageId: z.string().min(1).optional(),
  downloadInput: optionalJsonObjectField,
  executeDownload: z.boolean().optional().default(false)
})

export const saveReviewInputSchema = z.object({
  roundId: z.string().min(1).max(120),
  platform: platformIdSchema,
  account: optionalAccountField,
  jobContext: saveReviewJobContextInputSchema,
  candidates: saveReviewCandidatesInputSchema,
  mergeMode: z.enum(['merge', 'replace']).optional().default('merge')
})

export const jobPromptGetInputSchema = z
  .object({
    platform: jobPromptPlatformSchema.optional(),
    account: optionalAccountField,
    jobId: z.string().trim().min(1).optional(),
    jobTitle: z.string().trim().min(1).optional(),
    includeAll: z.boolean().optional(),
    includeFullPrompts: z.boolean().optional()
  })
  .default({})

export const liepinCursorsInputSchema = z
  .object({
    account: optionalAccountField,
    jobId: z.string().trim().min(1).optional(),
    channel: z.enum(['recommend', 'search']).optional(),
    reset: z.boolean().optional()
  })
  .default({})

export const channelWhoamiInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  forceFresh: z.boolean().optional()
})

export const channelJobsInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  page: z.number().int().min(1).optional(),
  states: z.string().trim().min(1).optional(),
  includeFullPrompt: z.boolean().optional(),
  jobId: z.string().trim().min(1).max(120).optional(),
  includeDescription: z.boolean().optional(),
  refreshDescription: z.boolean().optional()
})

export const channelQuotaInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  candidateRef: z.string().trim().min(1).optional()
})

export const channelRecommendInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  jobId: z.string().trim().min(1, '必须提供在招职位 jobId / jobNumber'),
  continuation: z.string().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  maxPages: z.number().int().min(1).max(20).optional(),
  startPage: z.number().int().min(1).max(1000).optional(),
  pageNo: z.number().int().min(0).max(1000).optional(),
  resume: z.boolean().optional(),
  /** Zero-based local batch offset to evaluate remaining unshown fresh cards without another network call. */
  localOffset: z.number().int().min(0).max(5000).optional(),
  /** Optional opaque batch token returned by the initial page fetch to lock localOffset slicing. */
  batchToken: z.string().trim().min(1).max(64).optional(),
  input: optionalJsonObjectField,
  extraInput: optionalJsonObjectField
})

export const channelSearchInputSchema = z
  .object({
    platform: platformIdSchema,
    account: optionalAccountField,
    jobId: z.string().trim().min(1).optional(),
    keyword: z.string().trim().min(1).optional(),
    input: optionalJsonObjectField,
    limit: z.number().int().min(1).max(50).optional(),
    maxPages: z.number().int().min(1).max(20).optional(),
    startPage: z.number().int().min(1).max(1000).optional(),
    pageNo: z.number().int().min(0).max(1000).optional(),
    resume: z.boolean().optional(),
    /** Zero-based local batch offset to evaluate remaining unshown fresh cards without another network call. */
    localOffset: z.number().int().min(0).max(5000).optional(),
    /** Optional opaque batch token returned by the initial page fetch to lock localOffset slicing. */
    batchToken: z.string().trim().min(1).max(64).optional(),
    schemaOnly: z.boolean().optional(),
    allowUnslicedWidePool: z.boolean().optional()
  })
  .refine(
    (val) => {
      if (val.schemaOnly === true) return true
      if (typeof val.jobId === 'string' && val.jobId.trim().length > 0) return true
      const rawInp = val.input
      if (rawInp && typeof rawInp === 'object' && !Array.isArray(rawInp)) {
        const obj = rawInp as Record<string, unknown>
        const nestedFilters =
          obj.filters && typeof obj.filters === 'object' && !Array.isArray(obj.filters)
            ? (obj.filters as Record<string, unknown>)
            : null
        for (const source of nestedFilters ? [obj, nestedFilters] : [obj]) {
          for (const key of ['jobId', 'jobNumber', 'encryptJobId', 'positionId', 'jobTitle', 'jobName']) {
            const v = source[key]
            if (typeof v === 'string' && v.trim().length > 0) return true
            if (typeof v === 'number' && Number.isFinite(v)) return true
          }
        }
      }
      return false
    },
    {
      message: '非 schemaOnly 模式下必须提供在招职位 jobId / jobNumber（或在 input 中提供 jobId / jobTitle）',
      path: ['jobId']
    }
  )

export const channelResumeInputSchema = z
  .object({
    platform: platformIdSchema,
    account: optionalAccountField,
    input: optionalJsonObjectField,
    candidateRef: z.string().trim().min(1).optional(),
    jobId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
    execute: z.boolean().optional().default(false)
  })
  .refine(
    (val) =>
      (val.input && Object.keys(val.input).length > 0) ||
      Boolean(val.candidateRef),
    {
      message: '必须提供 input 对象或 candidateRef',
      path: ['input']
    }
  )

export const channelAttachmentsInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  mode: z.enum(['attachments', 'conversations']).optional().default('attachments'),
  candidateRef: z.string().trim().min(1).optional(),
  uid: optionalIdStringField,
  jobId: z.string().trim().min(1).optional(),
  attachmentMessageId: z.string().trim().min(1).optional(),
  src: z.number().int().min(0).max(100).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
  maxPages: z.number().int().min(1).max(100).optional(),
  input: optionalJsonObjectField,
  downloadInput: optionalJsonObjectField,
  executeDownload: z.boolean().optional().default(false),
  force: z.boolean().optional()
})

export const channelCursorsInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  jobId: z.string().trim().min(1).optional(),
  channel: z.enum(['recommend', 'search']).optional(),
  reset: z.boolean().optional()
})

export const channelConversationsActionSchema = z.enum([
  'list',
  'schema',
  'filters',
  'count',
  'search',
  'quick-greetings'
])

export const channelConversationsSearchDimensionSchema = z.enum([
  'ALL',
  'MESSAGE',
  'USER_NAME',
  'JOB',
  'RESUME_COMPANY'
])

export const channelInboxInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  tab: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  tags: z.array(z.string().trim().min(1)).min(1).optional(),
  customLabel: z.string().trim().min(1).optional(),
  jobId: z.string().trim().min(1).optional(),
  contact: z.string().trim().min(1).optional(),
  contacts: z.array(z.string().trim().min(1)).min(1).optional(),
  messageTime: z.string().trim().min(1).optional(),
  chatStatus: z.array(z.string().trim().min(1)).min(1).optional(),
  before: z.string().trim().min(1).optional(),
  input: optionalJsonObjectField,
  resume: z.boolean().optional(),
  incremental: z.boolean().optional(),
  full: z.boolean().optional(),
  maxHydrate: z.number().int().min(1).max(1000).optional(),
  mode: z.enum(['reconcile', 'incremental', 'full']).optional(),
  targetJobIds: z.array(z.string().trim().min(1)).min(1).optional(),
  includeBackstop: z.boolean().optional(),
  pendingUserIds: z.array(z.string().trim().min(1)).min(1).max(50).optional(),
  maxPages: z.number().int().min(1).max(10).optional(),
  autoDrainAttachments: z.boolean().optional(),
  compact: z.boolean().optional()
})

export const channelConversationsInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  action: channelConversationsActionSchema.optional(),
  tab: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  tags: z.array(z.string().trim().min(1)).min(1).optional(),
  customLabel: z.string().trim().min(1).optional(),
  unread: z.boolean().optional(),
  jobId: z.string().trim().min(1).optional(),
  keyword: z.string().trim().min(1).optional(),
  dimension: channelConversationsSearchDimensionSchema.optional(),
  messageType: z.string().trim().min(1).optional(),
  contact: z.string().trim().min(1).optional(),
  contacts: z.array(z.string().trim().min(1)).min(1).optional(),
  messageTime: z.string().trim().min(1).optional(),
  chatStatus: z.array(z.string().trim().min(1)).min(1).optional(),
  days: z.number().int().min(1).max(90).optional(),
  page: z.number().int().min(1).max(1000).optional(),
  pageSize: z.number().int().min(1).max(50).optional(),
  input: optionalJsonObjectField,
  resume: z.boolean().optional()
})

export const channelHistoryInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  input: optionalJsonObjectField,
  candidateRef: z.string().trim().min(1).optional(),
  uid: optionalIdStringField,
  sessionId: z.string().trim().min(1).optional()
})

export const channelDownloadInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  input: optionalJsonObjectField,
  uid: optionalIdStringField,
  candidateRef: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  jobKey: z.string().trim().min(1).optional(),
  jobTitle: z.string().trim().min(1).optional(),
  out: z.string().trim().min(1).optional(),
  execute: z.boolean().optional().default(true)
})

export const channelControlledChatWriteInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  input: optionalJsonObjectField,
  execute: z.boolean().optional().default(false),
  preflight: z.boolean().optional().default(false),
  requestId: z.string().trim().min(1).optional(),
  // Optional top-level convenience fields (merged cleanly into `input` across all 4 platforms)
  source: z.enum(['recommend', 'search']).optional(),
  candidate: optionalJsonObjectField,
  conversation: optionalJsonObjectField,
  candidateRef: z.string().trim().min(1).optional(),
  uid: optionalIdStringField,
  securityId: z.string().trim().min(1).optional(),
  jobId: z.string().trim().min(1).optional(),
  encryptJobId: z.string().trim().min(1).optional(),
  jobName: z.string().trim().min(1).optional(),
  expectId: z.string().trim().min(1).optional(),
  lid: z.string().trim().min(1).optional(),
  suid: z.string().trim().min(1).optional(),
  geekSource: z.number().int().min(0).max(100).optional(),
  friendSource: z.number().int().min(0).max(100).optional(),
  message: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      '可选：消息正文；严禁包含加微信/留电话/手机号/用WPS/转Word等站外引流词（0网络拦截 OFF_PLATFORM_SOLICITATION_BLOCKED）；recruit_channel_greet 首聊打招呼严格控制在 35–60 字（硬上限 75 字 -> GREETING_TOO_LONG）；recruit_channel_send 沟通跟进推荐 80 字以内（硬上限 140 字 -> MESSAGE_TOO_LONG），严禁生硬截断。'
    ),
  template: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      '可选：BOSS recommend 首聊打招呼开场白模板（推荐 35–60 字、代码硬上限 75 字，超限返回 GREETING_TOO_LONG 需精简重写，严禁生硬截断）。'
    ),
  greetingText: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      '可选：首聊打招呼话术（严格控制在 35–60 字、代码硬上限 75 字，1~2 句自然口语点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件；超限返回 GREETING_TOO_LONG 需精简重写为完整句子，严禁生硬截断）。'
    ),
  text: z.string().trim().min(1).optional(),
  searchChatBudgetRemaining: z
    .union([z.number().int().min(0).max(100000), z.literal('unlimited')])
    .optional(),
  dailyTargetUsed: z.number().int().min(1).max(100000).optional(),
  messageIds: z.array(z.union([z.string(), z.number()]).transform((v) => String(v).trim())).optional(),
  reason: z.string().trim().min(1).optional(),
  handledEvidence: z.string().trim().min(1).optional(),
  recruitmentType: z.enum(['social', 'campus', 'internship', 'any']).optional(),
  roleKey: z.string().trim().min(1).optional()
})

export const workbenchImportResumesInputSchema = z.object({
  platform: platformIdSchema,
  paths: z.array(z.string().trim().min(1)).min(1),
  jobTitle: z.string().trim().min(1).optional(),
  roundId: z.string().trim().min(1).optional()
})

export const zhiyuReviewersInputSchema = z.object({
  query: z.string().trim().min(1, '请提供面试官姓名、部门或工号检索关键词'),
  limit: z.number().int().min(1).max(50).optional()
})

export const zhiyuPushInputSchema = z.object({
  platform: platformIdSchema,
  candidateUids: z
    .array(z.string().trim().min(1))
    .min(1, '请至少提供 1 位候选人 UID')
    .max(50, '单次最多推送 50 位候选人'),
  reviewerIds: z
    .array(z.string().trim().min(1))
    .min(1, '请至少提供 1 位来自 recruit_zhiyu_reviewers 的真实面试官 ID')
    .max(20, '单次最多指定 20 位面试官'),
  roundId: z.string().trim().min(1).max(120).optional(),
  jobTitle: z.string().trim().min(1).max(200).optional(),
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
  title: z.string().trim().min(1).max(200).optional(),
  account: z.string().trim().min(1).max(120).optional(),
  accountId: z.string().trim().min(1).max(64).optional(),
  reportMarkdown: z.string().optional(),
  requestId: z.string().trim().min(1).max(160).optional(),
  appendTo: z.string().trim().min(1).max(200).optional(),
  revisionReason: z.string().trim().min(1).max(5000).optional(),
  execute: z.boolean().optional().default(false),
  confirmedByUser: z.boolean().optional().default(false),
  allowCrossPlatformDuplicatePush: z.boolean().optional().default(false)
})

export const calibrationListInputSchema = z.object({
  batch: z.union([z.string().trim().min(1), z.number().int().min(1)]).optional(),
  jobTitle: z.string().trim().min(1).max(200).optional(),
  platform: platformIdSchema.optional(),
  account: optionalAccountField,
  humanFilter: z.enum(['all', 'suitable', 'unsuitable', 'unreviewed']).optional().default('all'),
  pushStatus: z
    .enum(['all', 'not_pushed', 'succeeded', 'failed', 'unknown', 'pushing'])
    .optional()
    .default('all'),
  hasOriginalAttachment: z.boolean().optional(),
  sourcingChannel: z.enum(['recommend', 'search', 'im']).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  offset: z.number().int().min(0).max(10_000).optional().default(0),
  limit: z.number().int().min(1).max(100).optional().default(15),
  includeFollowUpHandle: z.boolean().optional().default(false)
})

export const calibrationGetInputSchema = z
  .object({
    uid: z.string().trim().min(1).optional(),
    uids: z.array(z.string().trim().min(1)).min(1).max(5).optional(),
    platform: platformIdSchema.optional(),
    maxTextChars: z.number().int().min(500).max(24000).optional(),
    fullText: z.boolean().optional().default(false),
    includeLegacyTopLevel: z.boolean().optional().default(false)
  })
  .refine((val) => Boolean(val.uid) || (Array.isArray(val.uids) && val.uids.length > 0), {
    message: '必须提供 uid 或 uids（最多 5 人横向对比）'
  })

export interface WorkbenchImportResumesToolResult {
  ok: true
  platform: PlatformId
  batchId: string | null
  importedCount: number
  skippedCount: number
  uids: string[]
}

export interface JobPromptGetToolResult {
  ok: true
  hasPrompt: boolean
  matched: JobPromptRecord | null
  items: JobPromptRecord[]
  count: number
  totalConfiguredCount?: number
  warningCode?: typeof JOB_PROMPT_MISSING_HIGH_RISK_CODE
  jobPromptMissingAlert?: JobPromptMissingHighRiskAlert
  availableJobs?: Array<{
    jobKey: string
    jobId: string
    jobTitle: string
    platform: JobPromptPlatform
    accountId?: string
    version?: number
    calibrationStatus?: string
  }>
  effectivePlatform?: JobPromptPlatform
  resolvedAccountId?: string
}

export interface SaveReviewToolResult {
  ok: true
  roundId: string
  filePath: string
  mergeMode: 'merge' | 'replace'
  batchSavedCount: number
  totalRoundCandidateCount: number
  batchCandidates: Array<{
    uid: string
    name: string
    decision: CandidateDecision
    score: number
  }>
  round: ReviewRoundFile
  grounding: {
    totalQuotesChecked: number
    totalQuotesMatched: number
    totalStrippedQuotes: number
    totalStrippedCommunicationConfirmations?: number
    downgradedUids: string[]
  }
  autoPushResults?: AutoPushAttemptResult[]
  hardRedlineWarnings?: SaveReviewHardRedlineWarning[]
  roundProgress?: RoundProgressSnapshot
  progressBanner?: string
}

export const channelClearDeadLockInputSchema = z.object({
  platform: platformIdSchema,
  account: optionalAccountField,
  slotId: optionalAccountField,
  requestId: z.string().trim().min(1).max(120).optional(),
  disposition: z
    .enum(['auto_from_audit', 'confirmed_sent', 'confirmed_not_sent', 'abandoned_no_retry'])
    .optional(),
  confirmedByUser: z.boolean(),
  reason: z.string().trim().min(1).max(500)
})

export const channelHandoverControlInputSchema = z.object({
  action: z.enum(['status', 'takeover_human', 'release_to_ai', 'verify_and_recover']),
  platform: platformIdSchema.optional(),
  account: optionalAccountField,
  confirmedByUser: z.boolean().optional(),
  userCommandQuote: z.string().trim().max(240).optional(),
  reason: z.string().trim().max(200).optional()
})

export const opsControlInputSchema = z.object({
  action: z.enum([
    'overview',
    'pause_schedule',
    'resume_schedule',
    'run_schedule_now',
    'stop_ticket',
    'close_ticket',
    'configure_boss_paid_search',
    'set_offline_job_archive_state',
    'settle_stale_inbox_backlog',
    'mute_platform_alerts',
    'unmute_platform_alerts',
    'audit_and_prune_memory'
  ]),
  platform: z.enum(['boss', 'zhilian', 'liepin', '51job', 'beisen']).optional(),
  account: optionalAccountField,
  scheduleId: z.string().trim().min(1).max(160).optional(),
  ticketIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  staleBlockedOnly: z.boolean().optional(),
  minAgeMinutes: z.number().int().min(1).max(10_080).optional(),
  staleDays: z.number().int().min(7).max(90).optional(),
  syncPlatformRead: z.boolean().optional(),
  maxPlatformMarkRead: z.number().int().min(1).max(20).optional(),
  confirmedByUser: z.boolean().optional(),
  reason: z.string().trim().max(200).optional(),
  enabled: z.boolean().optional(),
  userApprovalQuote: z.string().trim().min(2).max(300).optional(),
  jobIds: z.array(z.string().trim().min(1).max(160)).min(1).max(50).optional(),
  jobTitle: z.string().trim().min(1).max(120).optional(),
  archiveState: z.enum(['asked_once', 'archived_muted', 'keep_following']).optional(),
  muteMode: z.enum(['until_user_resumes', 'until_ts']).optional(),
  muteUntilHours: z.number().int().min(1).max(720).optional(),
  execute: z.boolean().optional(),
  maxNotesPerBot: z.number().int().min(5).max(100).optional(),
  botsCacheDir: z.string().trim().min(1).max(400).optional()
})

export const localLedgerSummaryInputSchema = z.object({
  range: z.enum(['today', 'yesterday', 'last_7_days', 'custom']).optional(),
  from: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  platform: platformIdSchema.optional(),
  account: optionalAccountField,
  jobTitle: z.string().trim().min(1).max(120).optional(),
  includeShiftReport: z.boolean().optional(),
  detailLevel: z.enum(['compact', 'full']).optional()
})

export const localCandidateLookupInputSchema = z.object({
  query: z.string().trim().min(1).max(120).optional(),
  uid: z.string().trim().min(1).max(160).optional(),
  platform: platformIdSchema.optional(),
  account: optionalAccountField,
  limit: z.number().int().min(1).max(30).optional()
})

const optionalCommunicationConfirmationsField = z.preprocess(
  (raw) => {
    const parsed = parseJsonStringIfWrapped(raw)
    return parsed === null ? undefined : parsed
  },
  z.array(communicationConfirmationSchema).max(MAX_COMMUNICATION_CONFIRMATIONS).optional()
)

const optionalHandoffProfileField = z.preprocess((raw) => {
  const parsed = parseJsonStringIfWrapped(raw)
  return parsed === null ? undefined : parsed
}, candidateHandoffProfileSchema.optional())

export const calibrationManageInputSchema = z.object({
  action: z.enum([
    'set_verdict',
    'record_communication_confirmations',
    'configure_job_auto_push',
    'list_failed_pushes',
    'retry_failed_push',
    'cleanup_job_drafts'
  ]),
  uid: z.string().trim().min(1).max(160).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  items: z
    .array(
      z.object({
        uid: z.string().trim().min(1).max(160).optional(),
        name: z.string().trim().min(1).max(80).optional(),
        platform: platformIdSchema.optional(),
        verdict: z.enum(['approved', 'rejected', 'pending']).optional(),
        note: z.string().trim().max(1000).optional(),
        communicationConfirmations: optionalCommunicationConfirmationsField,
        handoffProfile: optionalHandoffProfileField
      })
    )
    .max(20)
    .optional(),
  communicationConfirmations: optionalCommunicationConfirmationsField,
  handoffProfile: optionalHandoffProfileField,
  jobKey: z.string().trim().min(1).max(200).optional(),
  jobTitle: z.string().trim().min(1).max(160).optional(),
  platform: jobPromptPlatformSchema.optional(),
  account: optionalAccountField,
  calibrationStatus: z.enum(['calibrating', 'calibrated']).optional(),
  autoPushEnabled: z.boolean().optional(),
  recommendedJobTitle: z.string().trim().max(160).nullable().optional(),
  recommendedJobKey: z.string().trim().max(200).nullable().optional(),
  reviewerIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  reviewerProfiles: z
    .array(
      z.object({
        userId: z.string().trim().min(1).max(120),
        name: z.string().trim().min(1).max(120),
        department: z.string().trim().max(160).optional(),
        title: z.string().trim().max(160).optional(),
        employeeNo: z.string().trim().max(80).optional()
      })
    )
    .max(20)
    .optional(),
  reviewerQueries: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  candidateUids: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  jobKeys: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
  confirmedByUser: z.boolean().optional()
})

export const zhiyuQueryInputSchema = z.object({
  mode: z.enum([
    'overview',
    'batches',
    'batch_detail',
    'results',
    'reviewer_backlog',
    'candidate_status',
    'my_tasks',
    'execution_stats',
    'hrbp_stats'
  ]),
  batchId: z.string().trim().min(1).max(160).optional(),
  reviewerId: z.string().trim().min(1).max(160).optional(),
  reviewerQuery: z.string().trim().min(1).max(80).optional(),
  candidateName: z.string().trim().min(1).max(80).optional(),
  uid: z.string().trim().min(1).max(160).optional(),
  platform: platformIdSchema.optional(),
  account: optionalAccountField,
  role: z.string().trim().min(1).max(160).optional(),
  department: z.string().trim().min(1).max(160).optional(),
  status: z.enum(['pending', 'hold', 'interview', 'reject', 'open', 'all']).optional(),
  range: z.enum(['this-week', 'last-week', 'this-month', 'last-month', 'custom', 'all']).optional(),
  from: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  q: z.string().trim().min(1).max(160).optional(),
  page: z.number().int().min(1).max(200).optional(),
  pageSize: z.number().int().min(1).max(50).optional()
})

export interface InvokeToolOptions extends EvaluatePreExecuteGuardOptions {
  /** Optional outer AbortSignal (e.g. from DSH tool execution context) propagated to NodeCliRunner. */
  signal?: AbortSignal
  /** Explicit flag marking external DingTalk HM / commission sessions that must never trigger auto-push. */
  forbiddenAutoPushSession?: boolean
  /** Optional explicit caller bot handle (e.g. 'zp' | 'zhilian' | 'xs') for role-gated tools. */
  callerBotHandle?: string | null
  /** Explicit flag when invoked inside `[DINGTALK_HM_SESSION]`. */
  isDingTalkHmSession?: boolean
  /** Explicit flag when invoked inside a scheduled / watchdog / background automated turn. */
  isAutomatedTurn?: boolean
  /** Optional description of the automated turn trigger source. */
  automatedTurnSource?: string | null
  /** Per-turn delivery ID for isolated round timing (replaces 25-minute idle guess). */
  deliveryId?: string | null
  /** Turn start timestamp (ms) paired with `deliveryId`. */
  deliveryStartedAtMs?: number | null
  /** Verbatim raw text of the current human turn when captured at runtime. */
  currentUserTurnText?: string | null
  /** Authoritative proof from live DSH turn events that a ticket session turn was triggered directly by a human HR reply (source.kind === 'user'). */
  hasDirectHumanTicketTurn?: boolean
}

const ambientInvokeToolOptions = new AsyncLocalStorage<InvokeToolOptions>()

export interface RecruitingToolRegistry {
  readonly tools: readonly RecruitingToolDefinition<unknown, unknown>[]
  listTools: () => Array<{
    name: string
    description: string
    readOnly: boolean
    inputSchema: z.ZodType<unknown, z.ZodTypeDef, unknown>
  }>
  getTool: (name: string) => RecruitingToolDefinition<unknown, unknown> | undefined
  invokeTool: (
    name: string,
    rawArgs?: Record<string, unknown>,
    options?: InvokeToolOptions
  ) => Promise<unknown>
}

function formatCliToolResult<T>(res: CliExecutionResult<T>) {
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    category: res.category,
    data: res.data,
    errorCode: res.errorCode,
    errorMessage: res.errorMessage,
    signal: res.signal,
    durationMs: res.durationMs,
    ...(!res.ok && res.errorMeta ? { errorMeta: res.errorMeta } : {})
  }
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readFirstNonEmptyString(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[]
): string | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return null
}

function extractJobTitleHint(data: unknown, extra?: Record<string, unknown>): string | null {
  const fromExtra = readFirstNonEmptyString(extra, ['jobTitle', 'jobName', 'title'])
  if (fromExtra) return fromExtra
  const root = asPlainObject(data)
  if (!root) return null
  const direct = readFirstNonEmptyString(root, ['jobTitle', 'jobName', 'title', 'positionName'])
  if (direct) return direct
  const jobObj = asPlainObject(root.job) ?? asPlainObject(root.jobContext)
  const fromJob = readFirstNonEmptyString(jobObj, ['jobTitle', 'jobName', 'title', 'name'])
  if (fromJob) return fromJob
  const promptObj = asPlainObject(root.jobPrompt)
  const fromPrompt = readFirstNonEmptyString(promptObj, ['jobTitle', 'title'])
  if (fromPrompt) return fromPrompt
  const nestedData = asPlainObject(root.data)
  if (nestedData) {
    const fromNested = readFirstNonEmptyString(nestedData, [
      'jobTitle',
      'jobName',
      'title',
      'positionName'
    ])
    if (fromNested) return fromNested
    const nestedJob = asPlainObject(nestedData.job) ?? asPlainObject(nestedData.jobContext)
    const fromNestedJob = readFirstNonEmptyString(nestedJob, [
      'jobTitle',
      'jobName',
      'title',
      'name'
    ])
    if (fromNestedJob) return fromNestedJob
  }
  return null
}

function readFirstNumericIdString(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[]
): string | null {
  if (!obj) return null
  for (const key of keys) {
    const val = obj[key]
    const str =
      typeof val === 'string'
        ? val.trim()
        : typeof val === 'number' && Number.isFinite(val)
          ? String(val)
          : ''
    if (str && /^\d+$/.test(str)) return str
  }
  return null
}

export function normalizeCandidateRecordIdentity(
  platform: PlatformId,
  item: unknown
): unknown {
  const obj = asPlainObject(item)
  if (!obj) return item
  const nestedCand = asPlainObject(obj.candidate) ?? asPlainObject(obj.geekCard)
  const nestedUser = asPlainObject(obj.user)
  const zhilianNumericUid =
    platform === 'zhilian'
      ? (readFirstNumericIdString(obj, ['userMasterId', 'userId', 'uid', 'rawUid']) ??
        readFirstNumericIdString(nestedUser, ['userMasterId', 'userId', 'id', 'uid']) ??
        readFirstNumericIdString(nestedCand, ['userMasterId', 'userId', 'uid']))
      : null
  const uid =
    zhilianNumericUid ??
    readFirstNonEmptyString(obj, [
      'userMasterId',
      'uid',
      'rawUid',
      'userId',
      'geekId',
      'candidateId',
      'resumeNumber',
      'securityId',
      'candidateRef'
    ]) ??
    readFirstNonEmptyString(nestedCand, [
      'userMasterId',
      'uid',
      'rawUid',
      'userId',
      'geekId',
      'securityId',
      'candidateRef'
    ]) ??
    readFirstNonEmptyString(nestedUser, ['userMasterId', 'userId', 'id', 'uid']) ??
    null
  const candidateRef =
    readFirstNonEmptyString(obj, [
      'candidateRef',
      'ref',
      'securityId',
      'resumeNumber',
      'uid',
      'rawUid',
      'userMasterId',
      'userId'
    ]) ??
    readFirstNonEmptyString(nestedCand, ['candidateRef', 'securityId', 'resumeNumber', 'uid']) ??
    uid
  return {
    ...obj,
    platform,
    ...(uid ? { uid } : {}),
    ...(candidateRef ? { candidateRef } : {})
  }
}

export function normalizePlatformCandidatePayload(
  platform: PlatformId,
  rawData: unknown,
  fallbackMeta?: { candidateRef?: string | null; uid?: string | null }
): unknown {
  const root = asPlainObject(rawData)
  if (!root) return rawData

  const cloned: Record<string, unknown> = {
    ...root,
    platform
  }
  const arrayKeys = [
    'items',
    'cards',
    'candidates',
    'list',
    'conversations',
    'attachments'
  ] as const
  for (const key of arrayKeys) {
    if (Array.isArray(cloned[key])) {
      cloned[key] = (cloned[key] as unknown[]).map((entry) =>
        normalizeCandidateRecordIdentity(platform, entry)
      )
    }
  }

  const responseObj = asPlainObject(cloned.response)
  if (responseObj) {
    const clonedResp: Record<string, unknown> = { ...responseObj }
    if (Array.isArray(clonedResp.data)) {
      clonedResp.data = (clonedResp.data as unknown[]).map((entry) =>
        normalizeCandidateRecordIdentity(platform, entry)
      )
    } else {
      const respData = asPlainObject(clonedResp.data)
      if (respData) {
        const clonedRespData: Record<string, unknown> = { ...respData }
        for (const key of arrayKeys) {
          if (Array.isArray(clonedRespData[key])) {
            clonedRespData[key] = (clonedRespData[key] as unknown[]).map((entry) =>
              normalizeCandidateRecordIdentity(platform, entry)
            )
          }
        }
        clonedResp.data = clonedRespData
      }
    }
    cloned.response = clonedResp
  }

  const topZhilianNumericUid =
    platform === 'zhilian'
      ? readFirstNumericIdString(cloned, ['userMasterId', 'userId', 'uid', 'rawUid'])
      : null
  const topUid =
    topZhilianNumericUid ??
    readFirstNonEmptyString(cloned, [
      'userMasterId',
      'uid',
      'rawUid',
      'userId',
      'geekId',
      'candidateId',
      'resumeNumber',
      'securityId'
    ]) ??
    fallbackMeta?.uid ??
    null
  const topRef =
    readFirstNonEmptyString(cloned, ['candidateRef', 'securityId', 'resumeNumber']) ??
    fallbackMeta?.candidateRef ??
    topUid
  if (topUid && !cloned.uid) cloned.uid = topUid
  if (topRef && !cloned.candidateRef) cloned.candidateRef = topRef
  return cloned
}

async function attachPromptsToPlatformJobsPayload(
  platform: PlatformId,
  rawData: unknown,
  jobPromptStore: JobPromptStore,
  accountId?: string | null,
  optionalRoleKeyMap?: ReadonlyMap<string, string>
): Promise<unknown> {
  if (!rawData || typeof rawData !== 'object') return rawData

  const configuredMap = new Map<string, JobPromptRecord>()

  const annotateJobArray = async (arr: unknown[]): Promise<unknown[]> => {
    const out: unknown[] = []
    for (const entry of arr) {
      const obj = asPlainObject(entry)
      if (!obj) {
        out.push(entry)
        continue
      }
      const jobId = readFirstNonEmptyString(obj, [
        'jobId',
        'encryptJobId',
        'jobNumber',
        'id',
        'ejobId',
        'job_id',
        'positionId'
      ])
      const jobNumber = readFirstNonEmptyString(obj, ['jobNumber', 'positionNumber', 'number'])
      const jobTitle = readFirstNonEmptyString(obj, [
        'jobTitle',
        'jobName',
        'title',
        'name',
        'positionName'
      ])
      const liveMeta = extractLiveJobMetadata(platform, obj, jobTitle)
      const resolvedRoleKey =
        liveMeta.roleKey ??
        (jobNumber ? optionalRoleKeyMap?.get(jobNumber) : undefined) ??
        (jobId ? optionalRoleKeyMap?.get(jobId) : undefined) ??
        null
      const baseAnnotated: Record<string, unknown> = {
        ...obj,
        platform,
        recruitmentType: liveMeta.recruitmentType,
        jobTypeCode: liveMeta.jobTypeCode,
        roleKey: resolvedRoleKey
      }
      if (!jobId && !jobTitle) {
        out.push(baseAnnotated)
        continue
      }
      const resolved = await jobPromptStore.resolveForJob({
        platform,
        jobId,
        jobTitle,
        accountId
      })
      if (resolved.hasPrompt && resolved.matched) {
        configuredMap.set(resolved.matched.jobKey, resolved.matched)
        const rawPlatKws = resolved.matched.platformKeywords?.[platform]
        const effectivePlatKws =
          platform === 'zhilian' && rawPlatKws && rawPlatKws.length > 0
            ? expandZhilianKeywordsForRead(rawPlatKws).keywords
            : rawPlatKws ?? []
        out.push({
          ...baseAnnotated,
          reviewJobPrompt: resolved.matched.prompt,
          reviewJobPromptKey: resolved.matched.jobKey,
          reviewJobPromptUpdatedAt: resolved.matched.updatedAt,
          reviewJobPromptVersion: Math.max(1, resolved.matched.version ?? 1),
          reviewJobPromptCalibrationStatus: resolved.matched.calibrationStatus ?? 'calibrating',
          ...(effectivePlatKws.length > 0 ? { reviewJobPromptKeywords: effectivePlatKws } : {}),
          ...(resolved.matched.platformKeywords
            ? { reviewJobPromptPlatformKeywords: resolved.matched.platformKeywords }
            : {})
        })
      } else {
        out.push(baseAnnotated)
      }
    }
    return out
  }

  if (Array.isArray(rawData)) {
    return annotateJobArray(rawData)
  }

  const cloned: Record<string, unknown> = { ...(rawData as Record<string, unknown>), platform }
  const arrayKeys = ['items', 'jobs', 'activeJobs', 'onlineJobs', 'list'] as const

  for (const key of arrayKeys) {
    if (Array.isArray(cloned[key])) {
      cloned[key] = await annotateJobArray(cloned[key] as unknown[])
    }
  }

  const nestedData = asPlainObject(cloned.data)
  if (nestedData) {
    const clonedNested: Record<string, unknown> = { ...nestedData }
    let nestedMutated = false
    for (const key of arrayKeys) {
      if (Array.isArray(clonedNested[key])) {
        clonedNested[key] = await annotateJobArray(clonedNested[key] as unknown[])
        nestedMutated = true
      }
    }
    if (nestedMutated) {
      cloned.data = clonedNested
    }
  }

  const nestedResponse = asPlainObject(cloned.response)
  if (nestedResponse && Array.isArray(nestedResponse.data)) {
    cloned.response = {
      ...nestedResponse,
      data: await annotateJobArray(nestedResponse.data as unknown[])
    }
  }

  cloned.configuredJobPrompts = Array.from(configuredMap.values())
  return cloned
}

async function attachPromptsToLiepinJobsPayload(
  rawData: unknown,
  jobPromptStore: JobPromptStore,
  accountId?: string | null
): Promise<unknown> {
  return attachPromptsToPlatformJobsPayload('liepin', rawData, jobPromptStore, accountId)
}

function buildCalibrationKeywordNotice(params: {
  platform: PlatformId
  matched: JobPromptRecord
  usedKeyword: string | null | undefined
}): CalibrationKeywordNotice | null {
  const { platform, matched } = params
  const rawKws = matched.platformKeywords?.[platform]
  if (!rawKws || rawKws.length === 0) return null

  const effectiveKws =
    platform === 'zhilian'
      ? expandZhilianKeywordsForRead(rawKws).keywords
      : rawKws.map((k) => k.trim()).filter(Boolean)
  if (effectiveKws.length === 0) return null

  const rawUsed = typeof params.usedKeyword === 'string' ? params.usedKeyword.trim() : ''
  const normSet = new Set(effectiveKws.map((k) => k.trim().replace(/\s+/g, ' ').toLowerCase()))

  let isMatched = false
  if (rawUsed) {
    if (platform === 'zhilian') {
      const sanitized = sanitizeZhilianSearchKeyword(rawUsed).keyword.trim().toLowerCase()
      isMatched = Boolean(sanitized && normSet.has(sanitized))
    } else {
      const normUsed = rawUsed.replace(/\s+/g, ' ').toLowerCase()
      isMatched = normSet.has(normUsed)
    }
  }

  if (isMatched) return null

  const version = Math.max(1, matched.version ?? 1)
  const platLabel = PLATFORM_DISPLAY_LABELS[platform]
  const preview = effectiveKws.slice(0, 10).join('、')
  const suffix = effectiveKws.length > 10 ? `（等共 ${effectiveKws.length} 词）` : ''
  const usedLabel = rawUsed || '(未传词)'
  return {
    matched: false,
    usedKeyword: rawUsed || null,
    jobKey: matched.jobKey,
    jobTitle: matched.jobTitle,
    jobPromptVersion: version,
    configuredKeywords: effectiveKws.slice(0, 15),
    totalConfiguredCount: effectiveKws.length,
    messageZh: `当前搜索词「${usedLabel}」未命中校准台「${matched.jobTitle}」(v${version}) 配置的${platLabel}检索词表；建议优先使用校准台推荐词：${preview}${suffix}。如属有意发散拓展，可忽略此提示继续。`
  }
}

async function attachPromptToPlatformCandidatePayload(
  platform: PlatformId,
  rawData: unknown,
  jobPromptStore: JobPromptStore,
  jobId: string | null | undefined,
  extra?: Record<string, unknown>,
  accountId?: string | null,
  options?: {
    searchKeyword?: string | null
  }
): Promise<unknown> {
  const normalized = normalizePlatformCandidatePayload(platform, rawData)
  const root = asPlainObject(normalized)
  if (!root) return normalized

  const cleanJobId = typeof jobId === 'string' && jobId.trim().length > 0 ? jobId.trim() : null
  const titleHint = extractJobTitleHint(root, extra)
  const resolved = await jobPromptStore.resolveForJob({
    platform,
    jobId: cleanJobId,
    jobTitle: titleHint,
    accountId
  })

  const rawPlatKws = resolved.matched?.platformKeywords?.[platform]
  const zhilianExpanded =
    platform === 'zhilian' && rawPlatKws && rawPlatKws.length > 0
      ? expandZhilianKeywordsForRead(rawPlatKws)
      : null
  const scopedPlatformKeywords: PlatformKeywordsMap | undefined =
    rawPlatKws && rawPlatKws.length > 0 ? { [platform]: [...rawPlatKws] } : undefined

  const missingPromptAlert =
    resolved.hasPrompt && resolved.matched
      ? null
      : buildJobPromptMissingHighRiskAlert(platform, cleanJobId, titleHint)

  const jobPromptBlock =
    resolved.hasPrompt && resolved.matched
      ? {
          hasPrompt: true,
          jobKey: resolved.matched.jobKey,
          platform: resolved.matched.platform,
          jobId: resolved.matched.jobId,
          jobTitle: resolved.matched.jobTitle,
          prompt: resolved.matched.prompt,
          updatedAt: resolved.matched.updatedAt,
          version: Math.max(1, resolved.matched.version ?? 1),
          calibrationStatus: resolved.matched.calibrationStatus ?? 'calibrating',
          ...(scopedPlatformKeywords ? { platformKeywords: scopedPlatformKeywords } : {}),
          ...(zhilianExpanded?.expandedFromLegacyMultiWord
            ? { zhilianSearchKeywords: zhilianExpanded.keywords }
            : {})
        }
      : {
          hasPrompt: false,
          jobKey: null,
          platform,
          jobId: cleanJobId,
          jobTitle: titleHint ?? null,
          prompt: null,
          updatedAt: null,
          warningCode: JOB_PROMPT_MISSING_HIGH_RISK_CODE,
          highRiskAlert: missingPromptAlert!.message,
          notice: missingPromptAlert!.message
        }

  const calibrationKeywordNotice =
    options?.searchKeyword !== undefined && resolved.hasPrompt && resolved.matched
      ? buildCalibrationKeywordNotice({
          platform,
          matched: resolved.matched,
          usedKeyword: options.searchKeyword
        })
      : null

  return {
    ...root,
    platform,
    jobPrompt: jobPromptBlock,
    ...(missingPromptAlert ? { jobPromptMissingAlert: missingPromptAlert } : {}),
    ...(calibrationKeywordNotice ? { calibrationKeywordNotice } : {})
  }
}

async function attachPromptToLiepinCandidatePayload(
  rawData: unknown,
  jobPromptStore: JobPromptStore,
  jobId: string,
  extra?: Record<string, unknown>,
  accountId?: string | null
): Promise<unknown> {
  return attachPromptToPlatformCandidatePayload(
    'liepin',
    rawData,
    jobPromptStore,
    jobId,
    extra,
    accountId
  )
}

interface PostDownloadResumeHydrationRoute {
  channelResumeParams: {
    input?: Record<string, unknown>
    candidateRef?: string
    jobId?: string
    requestId?: string
    execute?: boolean
    workspaceDir?: string
  }
  archiveCandidateRef?: string
  archiveJobId?: string
  contactMeta?: CandidateFollowUpHandle
}

function readRawNonCompositeJobId(...values: ReadonlyArray<string | null | undefined>): string | undefined {
  for (const val of values) {
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (trimmed && !trimmed.includes(':')) return trimmed
  }
  return undefined
}

function readNonNumericRef(...values: ReadonlyArray<string | null | undefined>): string | undefined {
  for (const val of values) {
    if (typeof val !== 'string') continue
    const trimmed = val.trim()
    if (trimmed && !/^\d+$/.test(trimmed)) return trimmed
  }
  return undefined
}

function readNumericId(...values: ReadonlyArray<unknown>): string | undefined {
  for (const val of values) {
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) {
      return String(val)
    }
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (/^\d+$/.test(trimmed)) return trimmed
    }
  }
  return undefined
}

async function resolvePostDownloadResumeHydrationRoute(params: {
  platform: PlatformId
  archivedUid: string
  input: z.infer<typeof channelDownloadInputSchema>
  rawInp: Record<string, unknown>
  dataObj: Record<string, unknown> | null
  resolvedJobKey: string | null
  currentDetail: TalentPoolCandidateDetail | null
  candidateWorkspaceDir: string
  cliRunner: NodeCliRunner
}): Promise<PostDownloadResumeHydrationRoute | null> {
  const {
    platform,
    archivedUid,
    input,
    rawInp,
    dataObj,
    resolvedJobKey,
    currentDetail,
    candidateWorkspaceDir,
    cliRunner
  } = params
  const safeUid = archivedUid.replace(/[^a-zA-Z0-9._-]/g, '_')
  const profile = currentDetail?.profile
  const origResume = currentDetail?.originalResume
  const origVo = asPlainObject(origResume?.resumeDetailVo)

  if (platform === 'liepin') {
    const hydrateCandidateRef =
      input.candidateRef?.trim() ||
      readFirstNonEmptyString(rawInp, ['candidateRef']) ||
      profile?.candidateRef?.trim() ||
      profile?.contactMeta?.candidateRef?.trim() ||
      origResume?.candidateRef?.trim() ||
      undefined
    const hydrateJobId = readRawNonCompositeJobId(
      resolvedJobKey,
      origResume?.jobId,
      profile?.contactMeta?.jobId,
      profile?.latestJobKey
    )
    if (!hydrateCandidateRef || !hydrateJobId) return null
    return {
      channelResumeParams: {
        candidateRef: hydrateCandidateRef,
        jobId: hydrateJobId,
        requestId: `post-dl-resume-${safeUid}-${Date.now()}`,
        execute: true,
        workspaceDir: candidateWorkspaceDir
      },
      archiveCandidateRef: hydrateCandidateRef,
      archiveJobId: hydrateJobId,
      contactMeta: {
        candidateRef: hydrateCandidateRef,
        jobId: hydrateJobId
      }
    }
  }

  if (platform === 'boss') {
    const rawCand = asPlainObject(rawInp.candidate)
    const rawConv = asPlainObject(rawInp.conversation)
    const origInnerResume = asPlainObject(origVo?.resume) ?? origVo
    const origContact = asPlainObject(origInnerResume?.contact)
    const origGbi = asPlainObject(origInnerResume?.geekBaseInfo)
    const bossMeta = profile?.contactMeta?.boss

    const numericUid = readNumericId(
      input.uid,
      rawInp.uid,
      rawInp.rawUid,
      rawInp.geekId,
      rawInp.userId,
      rawCand?.uid,
      rawCand?.rawUid,
      rawCand?.geekId,
      rawCand?.userId,
      rawConv?.uid,
      rawConv?.friendId,
      rawConv?.geekId,
      bossMeta?.numericUid,
      archivedUid,
      origGbi?.userId,
      origGbi?.geekId
    )
    const directSecurityId =
      readFirstNonEmptyString(rawInp, ['securityId']) ??
      readFirstNonEmptyString(rawCand, ['securityId']) ??
      readFirstNonEmptyString(rawConv, ['securityId']) ??
      readNonNumericRef(
        input.candidateRef,
        readFirstNonEmptyString(rawInp, ['candidateRef']),
        bossMeta?.securityId,
        profile?.contactMeta?.candidateRef,
        profile?.candidateRef && profile.candidateRef !== archivedUid
          ? profile.candidateRef
          : undefined,
        readFirstNonEmptyString(origVo, ['securityId']),
        readFirstNonEmptyString(origContact, ['securityId']),
        readFirstNonEmptyString(origInnerResume, ['securityId'])
      )
    const cachedBoss =
      typeof cliRunner.lookupBossResumeRouteHint === 'function'
        ? await cliRunner
            .lookupBossResumeRouteHint(
              [
                directSecurityId,
                numericUid,
                archivedUid,
                input.uid,
                input.candidateRef,
                profile?.candidateRef,
                bossMeta?.securityId,
                bossMeta?.numericUid
              ],
              candidateWorkspaceDir
            )
            .catch(() => null)
        : null
    const cachedBossObj = asPlainObject(cachedBoss)
    const securityId =
      directSecurityId ?? readFirstNonEmptyString(cachedBossObj, ['securityId']) ?? undefined
    if (!securityId) return null

    const encryptUid =
      readFirstNonEmptyString(rawInp, ['encryptUid', 'encryptGeekId']) ??
      readFirstNonEmptyString(rawCand, ['encryptUid', 'encryptGeekId']) ??
      readFirstNonEmptyString(rawConv, ['encryptUid', 'encryptGeekId']) ??
      readFirstNonEmptyString(origVo, ['encryptUid', 'encryptGeekId']) ??
      readFirstNonEmptyString(origContact, ['encryptUid', 'encryptGeekId']) ??
      readFirstNonEmptyString(cachedBossObj, ['encryptUid', 'encryptGeekId']) ??
      undefined
    const expectId =
      readFirstNonEmptyString(rawInp, ['expectId']) ??
      readFirstNonEmptyString(rawCand, ['expectId']) ??
      readFirstNonEmptyString(rawConv, ['expectId']) ??
      readFirstNonEmptyString(origContact, ['expectId']) ??
      readFirstNonEmptyString(cachedBossObj, ['expectId']) ??
      undefined
    const encryptJobId = readRawNonCompositeJobId(
      readFirstNonEmptyString(rawInp, ['encryptJobId', 'jobId']),
      readFirstNonEmptyString(rawCand, ['encryptJobId', 'jobId']),
      readFirstNonEmptyString(rawConv, ['encryptJobId', 'jobId']),
      resolvedJobKey,
      origResume?.jobId,
      profile?.contactMeta?.jobId,
      profile?.latestJobKey,
      readFirstNonEmptyString(origContact, ['encryptJobId']),
      readFirstNonEmptyString(cachedBossObj, ['encryptJobId', 'jobId'])
    )
    const lid =
      readFirstNonEmptyString(rawInp, ['lid']) ??
      readFirstNonEmptyString(rawCand, ['lid']) ??
      readFirstNonEmptyString(rawConv, ['lid']) ??
      readFirstNonEmptyString(cachedBossObj, ['lid']) ??
      undefined
    const suid =
      readFirstNonEmptyString(rawInp, ['suid']) ??
      readFirstNonEmptyString(rawCand, ['suid']) ??
      readFirstNonEmptyString(cachedBossObj, ['suid']) ??
      undefined

    const bossCandidate: Record<string, unknown> = {
      ...(cachedBossObj ?? {}),
      securityId,
      ...(numericUid ? { uid: numericUid, geekId: numericUid } : {}),
      ...(encryptUid ? { encryptUid, encryptGeekId: encryptUid } : {}),
      ...(expectId ? { expectId } : {}),
      ...(encryptJobId ? { encryptJobId } : {}),
      ...(lid ? { lid } : {}),
      ...(suid ? { suid } : {})
    }
    const friendSourceRaw =
      rawInp.friendSource ??
      rawInp.src ??
      rawConv?.friendSource ??
      rawCand?.friendSource ??
      bossMeta?.friendSource
    const friendSource =
      typeof friendSourceRaw === 'number' && Number.isFinite(friendSourceRaw)
        ? friendSourceRaw
        : null

    return {
      channelResumeParams: {
        input: { candidate: bossCandidate },
        candidateRef: securityId,
        ...(encryptJobId ? { jobId: encryptJobId } : {}),
        workspaceDir: candidateWorkspaceDir
      },
      archiveCandidateRef: securityId,
      archiveJobId: encryptJobId,
      contactMeta: {
        candidateRef: securityId,
        jobId: encryptJobId ?? null,
        boss: {
          numericUid: numericUid ?? null,
          securityId,
          friendSource
        }
      }
    }
  }

  if (platform === 'zhilian') {
    const origReqBody = asPlainObject(asPlainObject(origVo?.request)?.body)
    const origRespResume = asPlainObject(asPlainObject(asPlainObject(origVo?.response)?.data)?.resume)
    const zlMeta = profile?.contactMeta?.zhilian
    const cachedZl =
      typeof cliRunner.lookupZhilianResumeRouteHint === 'function'
        ? await cliRunner
            .lookupZhilianResumeRouteHint({
              hints: [
                archivedUid,
                input.uid,
                input.candidateRef,
                readFirstNonEmptyString(rawInp, ['resumeNumber', 'candidateRef', 'uid', 'userId']),
                zlMeta?.resumeNumber,
                zlMeta?.userId,
                profile?.candidateRef,
                profile?.resumeId
              ],
              attachmentId:
                readFirstNonEmptyString(rawInp, [
                  'attachmentIdText',
                  'attachmentId',
                  'attachmentMessageId'
                ]) ?? readFirstNonEmptyString(dataObj, ['attachmentId']),
              sourceEvidence:
                readFirstNonEmptyString(rawInp, ['sourceEvidence']) ??
                readFirstNonEmptyString(dataObj, ['sourceEvidence']),
              workspaceDir: candidateWorkspaceDir
            })
            .catch(() => null)
        : null

    const resumeNumber =
      readFirstNonEmptyString(rawInp, ['resumeNumber']) ??
      input.candidateRef?.trim() ??
      readFirstNonEmptyString(rawInp, ['candidateRef']) ??
      zlMeta?.resumeNumber?.trim() ??
      profile?.contactMeta?.candidateRef?.trim() ??
      profile?.resumeId?.trim() ??
      profile?.candidateRef?.trim() ??
      origResume?.resumeId?.trim() ??
      readFirstNonEmptyString(origReqBody, ['resumeNumber']) ??
      readFirstNonEmptyString(origRespResume, ['resumeNumber', 'number']) ??
      cachedZl?.resumeNumber ??
      undefined
    const jobNumber = readRawNonCompositeJobId(
      readFirstNonEmptyString(rawInp, ['jobNumber', 'jobId']),
      resolvedJobKey,
      zlMeta?.jobNumber,
      profile?.contactMeta?.jobId,
      origResume?.jobId,
      profile?.latestJobKey,
      readFirstNonEmptyString(origReqBody, ['jobNumber']),
      cachedZl?.jobNumber
    )
    if (!resumeNumber || !jobNumber) return null

    const rawLang =
      rawInp.resumeLanguage ??
      rawInp.language ??
      origReqBody?.resumeLanguage ??
      origRespResume?.language ??
      cachedZl?.resumeLanguage ??
      1
    const resumeLanguage =
      typeof rawLang === 'number' || (typeof rawLang === 'string' && rawLang.trim())
        ? rawLang
        : 1
    const resumeK =
      readFirstNonEmptyString(rawInp, ['resumeK', 'k']) ??
      readFirstNonEmptyString(origReqBody, ['k', 'resumeK']) ??
      cachedZl?.resumeK ??
      undefined
    const resumeT =
      readFirstNonEmptyString(rawInp, ['resumeT', 't']) ??
      readFirstNonEmptyString(origReqBody, ['t', 'resumeT']) ??
      cachedZl?.resumeT ??
      undefined
    const rawContext = readFirstNonEmptyString(rawInp, ['context'])
    const context =
      rawContext === 'im' || rawContext === 'recommend' || rawContext === 'search'
        ? rawContext
        : 'im'

    return {
      channelResumeParams: {
        candidateRef: resumeNumber,
        jobId: jobNumber,
        input: {
          jobNumber,
          resumeNumber,
          resumeLanguage,
          ...(resumeK ? { resumeK } : {}),
          ...(resumeT ? { resumeT } : {}),
          context
        },
        workspaceDir: candidateWorkspaceDir
      },
      archiveCandidateRef: resumeNumber,
      archiveJobId: jobNumber,
      contactMeta: {
        candidateRef: resumeNumber,
        jobId: jobNumber,
        zhilian: {
          userId: zlMeta?.userId ?? archivedUid,
          resumeNumber,
          jobNumber
        }
      }
    }
  }

  // 51job: single-candidate `resume` with fresh `requestId` + `execute: true`, strictly omitting `roundId`
  const hydrateCandidateRef =
    input.candidateRef?.trim() ||
    readFirstNonEmptyString(rawInp, ['candidateRef']) ||
    profile?.candidateRef?.trim() ||
    profile?.contactMeta?.candidateRef?.trim() ||
    origResume?.candidateRef?.trim() ||
    undefined
  const hydrateJobId = readRawNonCompositeJobId(
    resolvedJobKey,
    readFirstNonEmptyString(rawInp, ['jobId']),
    origResume?.jobId,
    profile?.contactMeta?.jobId,
    profile?.latestJobKey
  )
  if (!hydrateCandidateRef || !hydrateJobId) return null
  return {
    channelResumeParams: {
      candidateRef: hydrateCandidateRef,
      jobId: hydrateJobId,
      requestId: `post-dl-resume-${safeUid}-${Date.now()}`,
      execute: true,
      workspaceDir: candidateWorkspaceDir
    },
    archiveCandidateRef: hydrateCandidateRef,
    archiveJobId: hydrateJobId,
    contactMeta: {
      candidateRef: hydrateCandidateRef,
      jobId: hydrateJobId
    }
  }
}

export function createRecruitingToolRegistry(
  deps: RecruitingToolsDependencies
): RecruitingToolRegistry {
  const {
    cliRunner,
    coordinator,
    configStore,
    domainResolver,
    talentPoolStore,
    captureBatchStore,
    zhiyuClient,
    blockerWatcher,
    accountBotService,
    localLedgerAggregator,
    calibrationManageService,
    zhiyuQueryService
  } = deps

  // Item #251 + Item #332 + Item #530 P0-06: Zhilian official PDF export state machine
  // - Atomically reserves per-(accountScope, canonicalUid) lock & quota slot BEFORE any async call
  // - Tracks unified requestId, taskId, AbortController, and background late-arrival settlement
  // - NEVER drops late-arriving PDF or duplicates export creation after 45s soft timeout (even >301s later)
  // - Only allows re-creating a fresh export task after a definitive failure (`status === 'failed'`)
  const effectiveOnlineExportSoftTimeoutMs =
    typeof deps.onlineExportSoftTimeoutMs === 'number' &&
    Number.isFinite(deps.onlineExportSoftTimeoutMs) &&
    deps.onlineExportSoftTimeoutMs > 0
      ? deps.onlineExportSoftTimeoutMs
      : POST_DOWNLOAD_HYDRATION_TIMEOUT_MS
  interface ZhilianOnlineExportTaskState {
    requestId: string
    taskId: string | null
    status: 'pending' | 'accepted' | 'create_outcome_unknown' | 'completed' | 'failed'
    accountScope: string
    canonicalUid: string
    jobNumber: string
    resumeNumber: string
    quotaReserved: boolean
    quotaCommitted: boolean
    dispatched: boolean
    createdAtMs: number
    updatedAtMs: number
    abortController: AbortController
    inFlightPromise: Promise<void> | null
    sha256?: string | null
    containsContactInfo?: boolean | null
    lastErrorCode?: string | null
  }
  const zhilianExportTasksByKey = new Map<string, ZhilianOnlineExportTaskState>()
  const zhilianReservedQuotaByAccount = new Map<string, number>()
  const getZhilianExportIntentPath = (accountScope: string, uidKey: string): string => {
    const hash = createHash('sha256').update(`${accountScope}::${uidKey}`).digest('hex').slice(0, 24)
    return path.join(configStore.getWorkbenchDir(), 'zhilian-export-intents', `${hash}.json`)
  }
  const readPersistedExportIntent = (
    accountScope: string,
    uidKey: string
  ): {
    requestId: string
    taskId: string | null
    status: 'pending' | 'accepted' | 'create_outcome_unknown' | 'completed' | 'failed'
    canonicalUid: string
    jobNumber: string
    resumeNumber: string
    updatedAtMs: number
    sha256?: string | null
    containsContactInfo?: boolean | null
    lastErrorCode?: string | null
  } | null => {
    try {
      const p = getZhilianExportIntentPath(accountScope, uidKey)
      const st = fsSync.lstatSync(p)
      if (st.isSymbolicLink() || !st.isFile()) return null
      const parsed = JSON.parse(fsSync.readFileSync(p, 'utf8')) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const status = String(parsed.status ?? '')
      if (
        status !== 'pending' &&
        status !== 'accepted' &&
        status !== 'create_outcome_unknown' &&
        status !== 'completed' &&
        status !== 'failed'
      ) {
        return null
      }
      const updatedAtMs = typeof parsed.updatedAtMs === 'number' ? parsed.updatedAtMs : 0
      // Expire stale non-completed intents older than 24h
      if (status !== 'completed' && updatedAtMs > 0 && Date.now() - updatedAtMs > 24 * 60 * 60 * 1000) {
        return null
      }
      return {
        requestId: String(parsed.requestId ?? ''),
        taskId: typeof parsed.taskId === 'string' && parsed.taskId.trim() ? parsed.taskId.trim() : null,
        status,
        canonicalUid: String(parsed.canonicalUid ?? uidKey),
        jobNumber: String(parsed.jobNumber ?? ''),
        resumeNumber: String(parsed.resumeNumber ?? ''),
        updatedAtMs,
        sha256: typeof parsed.sha256 === 'string' ? parsed.sha256 : null,
        containsContactInfo:
          typeof parsed.containsContactInfo === 'boolean' ? parsed.containsContactInfo : null,
        lastErrorCode: typeof parsed.lastErrorCode === 'string' ? parsed.lastErrorCode : null
      }
    } catch {
      return null
    }
  }
  const persistExportIntent = async (
    task: ZhilianOnlineExportTaskState,
    keys: readonly string[]
  ): Promise<void> => {
    const dir = path.join(configStore.getWorkbenchDir(), 'zhilian-export-intents')
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    } catch (err) {
      const wrapped = new Error(
        `持久化智联导出意图目录失败：${err instanceof Error ? err.message : String(err)}`
      ) as Error & { code?: string; cause?: unknown }
      wrapped.code = 'EXPORT_INTENT_PERSIST_FAILED'
      wrapped.cause = err
      throw wrapped
    }
    const payload = JSON.stringify(
      {
        requestId: task.requestId,
        taskId: task.taskId,
        status: task.status,
        accountScope: task.accountScope,
        canonicalUid: task.canonicalUid,
        jobNumber: task.jobNumber,
        resumeNumber: task.resumeNumber,
        updatedAtMs: task.updatedAtMs,
        sha256: task.sha256 ?? null,
        containsContactInfo: task.containsContactInfo ?? null,
        lastErrorCode: task.lastErrorCode ?? null
      },
      null,
      2
    )
    const uniqKeys = [...new Set(keys.filter(Boolean))]
    for (const k of uniqKeys) {
      const target = getZhilianExportIntentPath(task.accountScope, k)
      const tmp = `${target}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
      try {
        await fs.writeFile(tmp, `${payload}\n`, { encoding: 'utf8', mode: 0o600 })
        await fs.rename(tmp, target)
      } catch (err) {
        await fs.unlink(tmp).catch(() => undefined)
        const wrapped = new Error(
          `持久化智联导出意图失败：${err instanceof Error ? err.message : String(err)}`
        ) as Error & { code?: string; cause?: unknown }
        wrapped.code = 'EXPORT_INTENT_PERSIST_FAILED'
        wrapped.cause = err
        throw wrapped
      }
    }
  }
  const deletePersistedExportIntent = async (
    accountScope: string,
    keys: readonly string[],
    expectedRequestId?: string
  ): Promise<void> => {
    for (const k of new Set(keys.filter(Boolean))) {
      const target = getZhilianExportIntentPath(accountScope, k)
      if (expectedRequestId) {
        const cur = readPersistedExportIntent(accountScope, k)
        if (cur && cur.requestId && cur.requestId !== expectedRequestId) continue
      }
      await fs.unlink(target).catch(() => undefined)
    }
  }
  const releaseReservedExportQuota = (task: ZhilianOnlineExportTaskState): void => {
    if (!task.quotaReserved) return
    task.quotaReserved = false
    const cur = zhilianReservedQuotaByAccount.get(task.accountScope) ?? 0
    if (cur <= 1) zhilianReservedQuotaByAccount.delete(task.accountScope)
    else zhilianReservedQuotaByAccount.set(task.accountScope, cur - 1)
  }
  const extractExportTaskId = (
    data: unknown,
    errorMeta?: { taskId?: string | null } | null
  ): string | null => {
    if (typeof errorMeta?.taskId === 'string' && errorMeta.taskId.trim()) {
      return errorMeta.taskId.trim()
    }
    const obj = asPlainObject(data)
    if (!obj) return null
    const nested =
      asPlainObject(obj.details) ??
      asPlainObject(obj.task) ??
      asPlainObject(obj.data) ??
      asPlainObject(obj.exportTask)
    const raw =
      obj.taskId ??
      obj.exportTaskId ??
      nested?.taskId ??
      nested?.exportTaskId ??
      null
    if (typeof raw === 'string' && raw.trim()) return raw.trim()
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
    return null
  }
  const isValidZhilianResumeNumber = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (!trimmed || /^\d+$/.test(trimmed)) return undefined
    return trimmed
  }
  // P0-08 & A06: Bounded in-memory local sourcing batch cache indexed strictly by opaque `batchToken`
  // (storing an IMMUTABLE ordered fresh card snapshot, allowed continuation offsets, and delivered
  // index coverage bound to `(platform, accountId, sessionId, mode, jobKey, queryHash)`).
  // Multiple fetched pages for the same query coexist independently; archiving earlier windows
  // into TalentPoolStore NEVER shifts indices or drops candidates!
  const jobRotationStore =
    deps.jobRotationStore ?? new JobRotationStore({ workbenchDir: configStore.getWorkbenchDir() })

  interface CachedSourcingBatch {
    batchToken: string
    platform: PlatformId
    accountId: string
    sessionId: string
    mode: 'recommend' | 'search'
    jobKey: string
    keyword?: string
    sort?: string
    queryHash: string
    scopeKeys: Set<string>
    rawData: Record<string, unknown>
    immutableFreshSnapshot: CompactCandidateCard[]
    deliveredIndices: Set<number>
    allowedContinuationOffsets: Set<number>
    totalFetchedCount: number
    alreadyProcessedAtFetchCount: number
    streamKey: string
    plannedStreams?: string[]
    savedAtMs: number
  }
  const MAX_SOURCING_BATCH_CACHE = 300
  const sourcingBatchCache = new Map<string, CachedSourcingBatch>()
  const setCachedSourcingBatch = (entry: CachedSourcingBatch): void => {
    if (sourcingBatchCache.has(entry.batchToken)) {
      sourcingBatchCache.delete(entry.batchToken)
    }
    sourcingBatchCache.set(entry.batchToken, entry)
    while (sourcingBatchCache.size > MAX_SOURCING_BATCH_CACHE) {
      const oldest = sourcingBatchCache.keys().next().value
      if (!oldest) break
      sourcingBatchCache.delete(oldest)
    }
  }
  const resolveCachedSourcingBatch = (
    scopeKey: string,
    requestedBatchToken?: string,
    matchContext?: {
      platform: PlatformId
      accountId: string
      sessionId: string
      mode: 'recommend' | 'search'
      jobKey?: string
      explicitKeyword?: string
      explicitSort?: string
      hasExplicitFilters?: boolean
    }
  ):
    | { kind: 'hit'; batch: CachedSourcingBatch }
    | { kind: 'expired' }
    | { kind: 'ambiguous'; availableBatchTokens: string[] } => {
    const cleanToken = typeof requestedBatchToken === 'string' ? requestedBatchToken.trim() : ''
    if (cleanToken) {
      const exact = sourcingBatchCache.get(cleanToken)
      if (!exact) {
        return { kind: 'expired' }
      }
      if (exact.scopeKeys.has(scopeKey)) {
        return { kind: 'hit', batch: exact }
      }
      // Item #764 P1-1 #3: Reduce false `LOCAL_BATCH_CACHE_EXPIRED` when caller passes an explicit
      // valid `batchToken` on the same (platform, accountId, sessionId, mode) and simply omits
      // transient pagination/control fields or filters without introducing any conflicting filter/job/keyword/sort!
      if (
        matchContext &&
        exact.platform === matchContext.platform &&
        exact.accountId === matchContext.accountId &&
        exact.sessionId === matchContext.sessionId &&
        exact.mode === matchContext.mode &&
        !matchContext.hasExplicitFilters
      ) {
        const jobCompatible =
          !matchContext.jobKey || !exact.jobKey || matchContext.jobKey === exact.jobKey
        const kwCompatible =
          !matchContext.explicitKeyword ||
          !exact.keyword ||
          matchContext.explicitKeyword === exact.keyword
        const sortCompatible =
          !matchContext.explicitSort || !exact.sort || matchContext.explicitSort === exact.sort
        if (jobCompatible && kwCompatible && sortCompatible) {
          return { kind: 'hit', batch: exact }
        }
      }
      return { kind: 'expired' }
    }
    const matching: CachedSourcingBatch[] = []
    for (const entry of sourcingBatchCache.values()) {
      if (entry.scopeKeys.has(scopeKey)) matching.push(entry)
    }
    if (matching.length === 0) return { kind: 'expired' }
    if (matching.length > 1) {
      return { kind: 'ambiguous', availableBatchTokens: matching.map((b) => b.batchToken) }
    }
    return { kind: 'hit', batch: matching[0]! }
  }
  const omitTransientRecommendControlFields = (
    inp: Record<string, unknown> | null | undefined
  ): Record<string, unknown> | undefined => {
    if (!inp) return undefined
    const copy: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(inp)) {
      if (
        k === 'resume' ||
        k === 'pageNo' ||
        k === 'startPage' ||
        k === 'limit' ||
        k === 'maxPages' ||
        k === 'localOffset' ||
        k === 'batchToken' ||
        k === 'continuation'
      ) {
        continue
      }
      copy[k] = v
    }
    return Object.keys(copy).length > 0 ? copy : undefined
  }
  const omitRawSortFromFiltersForHash = (
    filtersObj: Record<string, unknown> | null | undefined
  ): Record<string, unknown> | null => {
    if (!filtersObj) return null
    const copy: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(filtersObj)) {
      if (k === 'sort' || k === '排序') continue
      copy[k] = v
    }
    return Object.keys(copy).length > 0 ? copy : null
  }
  const normalizeSearchSortMode = (raw: unknown, platform?: PlatformId): string => {
    if (platform === 'zhilian') {
      return normalizeZhilianSearchSort(raw).canonicalKey
    }
    const s =
      typeof raw === 'object' && raw !== null
        ? String((raw as Record<string, unknown>).type ?? '').trim()
        : String(raw ?? '').trim()
    if (!s) return 'comprehensive'
    const lower = s.toLowerCase()
    if (
      lower === 'relevance' ||
      lower === 'match' ||
      lower === 'matching' ||
      s === '匹配' ||
      s === '匹配度' ||
      s === '匹配优先' ||
      s === '推荐优先'
    ) {
      return 'relevance'
    }
    if (
      lower === 'default' ||
      lower === 'comprehensive' ||
      lower === 'complex' ||
      lower === '0' ||
      s === '综合' ||
      s === '综合排序' ||
      s === '默认'
    ) {
      return 'comprehensive'
    }
    if (
      lower === 'active' ||
      lower === 'recent_active' ||
      lower === 'activity' ||
      lower === 'recently_active' ||
      lower === '1' ||
      s === '活跃' ||
      s === '最新活跃' ||
      s === '活跃度' ||
      s === '最近活跃'
    ) {
      return 'active'
    }
    if (lower === 'latest' || lower === 'time' || lower === 'newest' || s === '最新') {
      return 'latest'
    }
    return lower
  }
  const executeLocalBatchContinuation = async (params: {
    platform: PlatformId
    mode: 'recommend' | 'search'
    resolved: ResolvedAccountInfo
    jobId?: string
    scopeKey: string
    localOffset: number
    batchToken?: string
    sessionId?: string
    explicitKeyword?: string
    explicitSort?: string
    hasExplicitFilters?: boolean
  }): Promise<Record<string, unknown>> => {
    const lookup = resolveCachedSourcingBatch(params.scopeKey, params.batchToken, {
      platform: params.platform,
      accountId: params.resolved.accountId,
      sessionId: params.sessionId ?? getAmbientSessionKey(),
      mode: params.mode,
      jobKey: params.jobId,
      explicitKeyword: params.explicitKeyword,
      explicitSort: params.explicitSort,
      hasExplicitFilters: params.hasExplicitFilters
    })
    if (lookup.kind === 'expired') {
      const modeZh = params.mode === 'recommend' ? '推荐' : '搜索'
      return formatAccountCliToolResult(
        {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            needsRefresh: true,
            localBatchExpired: true,
            errorCode: 'LOCAL_BATCH_CACHE_EXPIRED'
          },
          errorCode: 'LOCAL_BATCH_CACHE_EXPIRED',
          errorMessage: `本地${modeZh}批次快照已失效或与当前账号/会话/岗位/查询不匹配，请省略 localOffset 重新拉取最新${modeZh}页（本次未发起平台网络请求）。`,
          rawStdout: '',
          rawStderr: '',
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: true,
            code: 'LOCAL_BATCH_CACHE_EXPIRED',
            chineseReason: '本地批次快照已失效，请刷新当前页'
          },
          durationMs: 0
        },
        params.resolved
      )
    }
    if (lookup.kind === 'ambiguous') {
      return formatAccountCliToolResult(
        {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            needsBatchToken: true,
            availableBatchTokens: lookup.availableBatchTokens,
            errorCode: 'LOCAL_BATCH_TOKEN_REQUIRED'
          },
          errorCode: 'LOCAL_BATCH_TOKEN_REQUIRED',
          errorMessage: `当前查询存在多个本地已缓存批次（${lookup.availableBatchTokens.length} 批），禁止省略 batchToken 隐式选取最新批；请显式传入目标批次的 batchToken（可选：${lookup.availableBatchTokens.join(', ')}）继续续评（本次未发起平台网络请求）。`,
          rawStdout: '',
          rawStderr: '',
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: true,
            code: 'LOCAL_BATCH_TOKEN_REQUIRED',
            chineseReason: '多批并存，必须显式传 batchToken'
          },
          durationMs: 0
        },
        params.resolved
      )
    }

    const cachedBatch = lookup.batch
    const snapshotLen = cachedBatch.immutableFreshSnapshot.length
    const reqOffset = Math.trunc(params.localOffset)
    const remainingUndelivered = Math.max(0, snapshotLen - cachedBatch.deliveredIndices.size)
    const isValidOffset =
      Number.isInteger(params.localOffset) &&
      reqOffset > 0 &&
      reqOffset < snapshotLen &&
      cachedBatch.allowedContinuationOffsets.has(reqOffset)
    if (!isValidOffset) {
      const allowedList = [...cachedBatch.allowedContinuationOffsets].sort((a, b) => a - b)
      return formatAccountCliToolResult(
        {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            batchToken: cachedBatch.batchToken,
            requestedLocalOffset: params.localOffset,
            freshTotal: snapshotLen,
            unshownFreshCount: remainingUndelivered,
            allowedContinuationOffsets: allowedList,
            errorCode: 'LOCAL_BATCH_OFFSET_OUT_OF_RANGE'
          },
          errorCode: 'LOCAL_BATCH_OFFSET_OUT_OF_RANGE',
          errorMessage: `非法的本地续评偏移 localOffset=${params.localOffset}（当前批次共 ${snapshotLen} 条新卡、剩余 ${remainingUndelivered} 条未展示，合法续取偏移：${allowedList.length > 0 ? allowedList.join(', ') : '无'}），已保留未展示计数且未发起平台请求。`,
          rawStdout: '',
          rawStderr: '',
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: true,
            code: 'LOCAL_BATCH_OFFSET_OUT_OF_RANGE',
            chineseReason: '本地续评偏移越界或未经下发'
          },
          durationMs: 0
        },
        params.resolved
      )
    }

    const ledgerIndex = await inspectLocalCandidateLedger(
      params.platform,
      params.resolved.slot.workspaceDir,
      effectiveTalentPoolStore,
      params.resolved.accountId
    )
    const compact = await projectCompactSourcingOutput({
      platform: params.platform,
      mode: params.mode,
      rawData: cachedBatch.rawData,
      workspaceDir: params.resolved.slot.workspaceDir,
      ledgerIndex,
      jobId: params.jobId || undefined,
      localOffset: reqOffset,
      frozenFreshSnapshot: cachedBatch.immutableFreshSnapshot,
      frozenTotalReturned: cachedBatch.totalFetchedCount,
      frozenAlreadyProcessedCount: cachedBatch.alreadyProcessedAtFetchCount,
      deliveredIndices: cachedBatch.deliveredIndices,
      batchToken: cachedBatch.batchToken
    })
    for (let idx = reqOffset; idx < Math.min(snapshotLen, reqOffset + compact.visibleCount); idx += 1) {
      cachedBatch.deliveredIndices.add(idx)
    }
    if (
      typeof compact.nextLocalOffset === 'number' &&
      compact.nextLocalOffset > 0 &&
      compact.nextLocalOffset < snapshotLen
    ) {
      cachedBatch.allowedContinuationOffsets.add(compact.nextLocalOffset)
    }
    const roundProgress = recordRoundEvent(params.platform, params.resolved.accountId, {
      kind: 'sourcing_page',
      streamKey: cachedBatch.streamKey,
      pageId: cachedBatch.batchToken,
      windowOffset: reqOffset,
      freshCards: compact.freshCount,
      visibleCards: compact.visibleCount,
      unshownFreshCards: compact.unshownFreshCount,
      // A06: Local continuation / window replay MUST NEVER overwrite stream exhaustion (`observedStreams`)!
      localContinuation: true,
      ...(cachedBatch.plannedStreams ? { plannedStreams: cachedBatch.plannedStreams } : {})
    })
    return formatAccountCliToolResult(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: withFreshCardsCompatAlias(
          {
            ...compact,
            localBatchContinuation: true,
            roundProgress,
            progressBanner: roundProgress.progressBanner
          },
          compact.freshCards
        ),
        errorCode: null,
        errorMessage: null,
        rawStdout: '',
        rawStderr: '',
        signal: {
          exitCode: 0,
          category: 'success',
          kind: 'none',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: 'LOCAL_BATCH_CONTINUATION',
          chineseReason: '本地批次续评未展示新卡'
        },
        durationMs: 0
      },
      params.resolved
    )
  }
  const computeBatchQueryHash = (obj: unknown): string => {
    const canonicalize = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(canonicalize)
      if (v && typeof v === 'object') {
        const rec = v as Record<string, unknown>
        const out: Record<string, unknown> = {}
        for (const k of Object.keys(rec).sort()) {
          if (rec[k] !== undefined) out[k] = canonicalize(rec[k])
        }
        return out
      }
      return v
    }
    return createHash('sha256')
      .update(JSON.stringify(canonicalize(obj)))
      .digest('hex')
      .slice(0, 16)
  }
  const getAmbientSessionKey = (): string => {
    const raw = ambientInvokeToolOptions.getStore()?.sessionId?.trim()
    return raw || 'default'
  }
  const withFreshCardsCompatAlias = <T extends Record<string, unknown>>(
    payload: T,
    freshCards: unknown
  ): T => {
    Object.defineProperty(payload, 'freshCards', {
      value: freshCards,
      enumerable: false,
      configurable: true,
      writable: true
    })
    return payload
  }
  const recordRoundEvent = (
    platform: PlatformId,
    accountId: string,
    event: Parameters<RoundProgressTracker['recordEvent']>[3],
    invokeOptsOverride?: InvokeToolOptions
  ) => {
    const opts = invokeOptsOverride ?? ambientInvokeToolOptions.getStore()
    return roundProgressTracker.recordEvent(
      platform,
      accountId,
      opts?.sessionId ?? 'default',
      event,
      opts?.deliveryId
        ? {
            deliveryId: opts.deliveryId,
            ...(typeof opts.deliveryStartedAtMs === 'number'
              ? { deliveryStartedAtMs: opts.deliveryStartedAtMs }
              : {})
          }
        : undefined
    )
  }
  const makeGateJobTitleResolver =
    (platform: PlatformId, accountId: string) => (jobId: string) =>
      resolveAuthoritativeJobTitleForGate({
        platform, accountId, jobId, jobPromptStore, jobRotationStore,
        roundProgressTracker, captureBatchStore, talentPoolStore,
        isMultiAccountPlatform: (coordinator.getPlatformAccountSlots?.(platform)?.length ?? 0) > 1
      })
  const notifyCalibrationGateBlocked = (
    calGate: PreSourcingCalibrationGateResult,
    ctx: { platform: PlatformId; accountId: string; jobId?: string | null; jobTitle?: string | null; action: 'recommend' | 'search' | 'greet' }
  ): void => {
    if (calGate.allowed || !calGate.code || !blockerWatcher) return
    const det = calGate.details
    blockerWatcher.observeCalibrationGateBlocker({
      sessionId: getAmbientSessionKey(),
      platform: ctx.platform,
      accountSlotId: ctx.accountId,
      jobId: (typeof det?.jobId === 'string' ? det.jobId : null) ?? ctx.jobId ?? calGate.matched?.jobId ?? null,
      jobKey: (typeof det?.jobKey === 'string' ? det.jobKey : null) ?? calGate.matched?.jobKey ?? null,
      jobTitle: (typeof det?.jobTitle === 'string' ? det.jobTitle : null) ?? calGate.matched?.jobTitle ?? ctx.jobTitle ?? null,
      blockerCode: calGate.code,
      promptRevision: typeof det?.promptRevision === 'string' ? det.promptRevision : null,
      action: ctx.action,
      actionCueZh: calGate.actionCueZh ?? calGate.message ?? null,
      conflictingJobKeys: Array.isArray(det?.conflictingJobKeys) ? (det.conflictingJobKeys as string[]) : undefined
    })
  }
  const guardSyntheticJobId = (
    platform: PlatformId,
    toolName: string,
    args: Parameters<typeof rejectIfSyntheticChannelJobId>[2]
  ) => {
    const bad = rejectIfSyntheticChannelJobId(platform, toolName, args)
    return bad ? formatCliToolResult(bad) : null
  }

  const resolveKnownJobContextForSlot = async (
    platform: PlatformId,
    accountId: string,
    rawJobIds: ReadonlyArray<string | null | undefined>,
    explicitTitleHint?: string | null
  ): Promise<{ jobTitle: string | null; aliasJobIds: string[] }> => {
    const cleanIds = collectDistinctJobIds(rawJobIds[0], rawJobIds.slice(1))
    let resolvedTitle =
      typeof explicitTitleHint === 'string' && explicitTitleHint.trim()
        ? explicitTitleHint.trim()
        : null
    const aliasSet = new Set<string>(cleanIds)
    const persistedMeta =
      cleanIds.length > 0
        ? jobRotationStore.lookupKnownJobMetaSync(platform, accountId, ...cleanIds)
        : null
    if (persistedMeta) {
      for (const id of persistedMeta.aliasJobIds) aliasSet.add(id)
      if (!resolvedTitle && persistedMeta.jobTitle) {
        resolvedTitle = persistedMeta.jobTitle
      }
    }
    const expandedIds = [...aliasSet]
    if (!resolvedTitle && expandedIds.length > 0) {
      resolvedTitle = roundProgressTracker.lookupKnownJobTitle(platform, accountId, ...expandedIds)
    }
    if (!resolvedTitle && captureBatchStore && expandedIds.length > 0) {
      resolvedTitle = captureBatchStore.lookupJobTitle(platform, ...expandedIds)
    }
    if (!resolvedTitle && expandedIds.length > 0) {
      const idLookup = new Set(expandedIds)
      const normalizedSlotAcc = accountId.trim() || 'default'
      const [promptItems, archivedItems] = await Promise.all([
        jobPromptStore.list(platform, accountId).catch(() => []),
        jobPromptStore.listArchivedJobs(platform).catch(() => [])
      ])
      const matchedPrompt = promptItems.find(
        (item) =>
          item.platform === platform &&
          ((item.jobId && idLookup.has(item.jobId)) || idLookup.has(item.jobKey)) &&
          typeof item.jobTitle === 'string' &&
          item.jobTitle.trim().length > 0
      )
      if (matchedPrompt) {
        resolvedTitle = matchedPrompt.jobTitle.trim()
        if (matchedPrompt.jobId) aliasSet.add(matchedPrompt.jobId)
      } else {
        const matchedArchived = archivedItems.find(
          (arch) =>
            arch.platform === platform &&
            (arch.accountId?.trim() || 'default') === normalizedSlotAcc &&
            ((arch.jobId && idLookup.has(arch.jobId)) || idLookup.has(arch.jobKey)) &&
            typeof arch.jobTitle === 'string' &&
            arch.jobTitle.trim().length > 0
        )
        if (matchedArchived) {
          resolvedTitle = matchedArchived.jobTitle.trim()
          if (matchedArchived.jobId) aliasSet.add(matchedArchived.jobId)
        }
      }
    }
    const finalAliasIds = [...aliasSet]
    // Hydrate tracker & batch title cache before creating any slot (prevents anonymous duplicate slots
    // even after process restarts when persisted JobRotationStore/JobPromptStore already knows the job).
    if (finalAliasIds.length > 0 && (finalAliasIds.length > 1 || resolvedTitle)) {
      roundProgressTracker.registerJobAliases(platform, accountId, [
        {
          jobId: finalAliasIds[0]!,
          aliasJobIds: finalAliasIds.slice(1),
          ...(resolvedTitle ? { jobTitle: resolvedTitle } : {})
        }
      ])
      if (resolvedTitle && captureBatchStore) {
        for (const id of finalAliasIds) {
          captureBatchStore.rememberJobTitle(platform, id, resolvedTitle)
        }
      }
    }
    return {
      jobTitle: resolvedTitle,
      aliasJobIds: finalAliasIds
    }
  }
  const zhilianExportQuotaStore = new ZhilianExportQuotaStore({
    workbenchDir: configStore.getWorkbenchDir()
  })

  interface ZhilianAutoExportResult {
    attempted: boolean
    ok: boolean
    format: 'pdf'
    status?:
      | 'pending'
      | 'accepted'
      | 'create_outcome_unknown'
      | 'completed'
      | 'failed'
      | 'skipped'
    requestId?: string | null
    taskId?: string | null
    sha256?: string | null
    containsContactInfo?: boolean | null
    skippedReason?: string
    errorCode?: string
  }

  /**
   * Best-effort 1-time official Zhilian PDF export triggered strictly on candidate-replied IM / explicit
   * attachment-download hydration (NEVER auto-triggered on cold greets or mass sourcing/search scans).
   * Daily cap (default 15/day) is persisted to disk (`0600` atomic JSON) across DSH restarts.
   * Failures NEVER block IM archiving, attachment archiving, or AutoZhiyuPushService.
   */
  const maybeAutoExportZhilianOfficialPdf = async (params: {
    uid: string
    resolved: ResolvedAccountInfo
    displayLabel: string
    rawInput?: Record<string, unknown> | null
    jobKeyHint?: string | null
    resumeNumberHint?: string | null
    resumeLanguageHint?: string | number | null
    enterScene?: 'RECOMMEND_TAB' | 'IM_SESSION'
    preferLiveRoute?: boolean
  }): Promise<ZhilianAutoExportResult> => {
    const { uid, resolved, displayLabel } = params
    if (typeof cliRunner.exportZhilianOnlineResume !== 'function') {
      return {
        attempted: false,
        ok: false,
        format: 'pdf',
        status: 'skipped',
        skippedReason: 'cli_runner_unsupported'
      }
    }

    const dailyCap = resolveZhilianAutoExportDailyCap()
    if (dailyCap <= 0) {
      return {
        attempted: false,
        ok: false,
        format: 'pdf',
        status: 'skipped',
        skippedReason: 'daily_auto_cap_disabled'
      }
    }

    const slotStatus = coordinator.getStatus(resolved.slot.slotKey)
    if (
      slotStatus.state === 'intervention_required' ||
      Boolean(slotStatus.workspaceWarning?.canClearStop) ||
      Boolean(slotStatus.interventionKind)
    ) {
      return {
        attempted: false,
        ok: false,
        format: 'pdf',
        status: 'skipped',
        skippedReason: 'account_paused_or_intervention'
      }
    }

    const accountScope = resolved.accountId || 'default'
    const prelimKey = `${accountScope}::${uid}`
    const candidateWorkspaceDir = resolved.slot.workspaceDir || configStore.getHrWorkspace()
    const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })

    const isUnknownCreateOutcomeError = (
      errCode: string,
      exportStateStr: string
    ): boolean => {
      const upperCode = errCode.toUpperCase()
      const lowerState = exportStateStr.toLowerCase()
      if (lowerState === 'create_outcome_unknown' || upperCode === 'EXPORT_CREATE_OUTCOME_UNKNOWN') {
        return true
      }
      if (
        upperCode === 'INVALID_ARGUMENT' ||
        upperCode === 'EXPORT_REQUEST_ID_CONFLICT' ||
        upperCode === 'ZHILIAN_ONLINE_EXPORT_CANCELLED' ||
        upperCode === 'MISSING_ROUTE_FOR_ONLINE_EXPORT' ||
        upperCode === 'DAILY_AUTO_CAP_REACHED' ||
        upperCode === 'ZHILIAN_EXPORT_QUOTA_EXCEEDED' ||
        upperCode === 'EXPORT_REJECTED' ||
        upperCode === 'ZHILIAN_AUTH_REQUIRED' ||
        upperCode === 'ZHILIAN_SESSION_EXPIRED' ||
        upperCode === 'ZHILIAN_PLATFORM_PAUSED'
      ) {
        return false
      }
      return /TIMEOUT|TIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|NETWORK|FETCH_FAILED|SOCKET|UNKNOWN|UNAVAILABLE|ABORTED|INTERRUPTED|TRANSIENT/i.test(
        `${upperCode} ${lowerState}`
      )
    }

    const settleTaskResponse = async (
      task: ZhilianOnlineExportTaskState,
      exportRes: CliExecutionResult<Record<string, unknown>>,
      opts: {
        isRefetchByTaskId: boolean
        latestResumeSha?: string | null
        onDefinitiveFailure: (errCode: string) => void
      }
    ): Promise<ZhilianAutoExportResult> => {
      const returnedTaskId = extractExportTaskId(exportRes.data, exportRes.errorMeta)
      if (returnedTaskId) {
        task.taskId = returnedTaskId
      }
      const exportedFile = exportRes.ok ? extractExportedOnlineResumeFile(exportRes.data) : null
      if (!exportRes.ok || !exportedFile) {
        const errCode = exportRes.errorCode ?? 'ONLINE_EXPORT_FAILED'
        const errDetailsObj = asPlainObject(asPlainObject(exportRes.data)?.details)
        const acceptedFlag =
          exportRes.errorMeta?.accepted === true || errDetailsObj?.accepted === true
        const exportStateStr = String(
          exportRes.errorMeta?.exportState ??
            errDetailsObj?.exportState ??
            asPlainObject(exportRes.data)?.status ??
            ''
        )
        const effectiveTaskId = task.taskId
        const isPendingOrAcceptedOnServer = Boolean(
          effectiveTaskId &&
            (opts.isRefetchByTaskId ||
              acceptedFlag ||
              /PENDING|ACCEPTED|POLLING|IN_PROGRESS|RUNNING|TIMEOUT|UNAVAILABLE/i.test(
                `${errCode} ${exportStateStr}`
              ))
        )
        if (isPendingOrAcceptedOnServer) {
          task.status = 'accepted'
          task.lastErrorCode = errCode
          task.updatedAtMs = Date.now()
          await persistExportIntent(task, [uid, task.canonicalUid])
          return {
            attempted: true,
            ok: false,
            format: 'pdf',
            status: 'accepted',
            requestId: task.requestId,
            taskId: task.taskId,
            errorCode: errCode
          }
        }
        // A05: Unknown create outcome (no taskId returned + transport/timeout error) MUST preserve
        // requestId, quota reservation, and `create_outcome_unknown` reconciliation state — NEVER
        // allow blind duplicate creates!
        if (!effectiveTaskId && isUnknownCreateOutcomeError(errCode, exportStateStr)) {
          task.status = 'create_outcome_unknown'
          task.lastErrorCode = errCode
          task.updatedAtMs = Date.now()
          await persistExportIntent(task, [uid, task.canonicalUid])
          return {
            attempted: true,
            ok: false,
            format: 'pdf',
            status: 'create_outcome_unknown',
            requestId: task.requestId,
            taskId: null,
            errorCode:
              errCode === 'ONLINE_EXPORT_FAILED' ? 'EXPORT_CREATE_OUTCOME_UNKNOWN' : errCode
          }
        }
        opts.onDefinitiveFailure(errCode)
        await deletePersistedExportIntent(accountScope, [uid, task.canonicalUid], task.requestId)
        return {
          attempted: true,
          ok: false,
          format: 'pdf',
          status: 'failed',
          requestId: task.requestId,
          taskId: task.taskId,
          errorCode: errCode
        }
      }

      const detailForSave =
        opts.latestResumeSha !== undefined
          ? null
          : await effectivePool
              .getTalentPoolCandidate(task.canonicalUid, 'zhilian', accountScope)
              .catch(() => null)
      const resolvedExportPath = path.isAbsolute(exportedFile.localPath)
        ? exportedFile.localPath
        : path.resolve(candidateWorkspaceDir, exportedFile.localPath)
      const extractedProbe = await extractLocalAttachmentText({
        filePath: resolvedExportPath,
        filename: exportedFile.filename ?? path.basename(resolvedExportPath),
        mimeType: 'application/pdf',
        maxChars: 16_000
      }).catch(() => null)
      const containsContactInfo = detectContactPresenceInText(extractedProbe?.text)
      const latestResumeSha =
        opts.latestResumeSha !== undefined
          ? opts.latestResumeSha
          : (detailForSave?.originalResume?.responseSha256 ??
            detailForSave?.profile.originalResumeSha256 ??
            null)
      const savedExport = await effectivePool.archiveOnlineResumeExport({
        platform: 'zhilian',
        uid: task.canonicalUid,
        localPath: resolvedExportPath,
        format: 'pdf',
        source: 'zhilian_official_save_local',
        filename: exportedFile.filename ?? path.basename(resolvedExportPath),
        sourceResumeSha256: latestResumeSha,
        containsContactInfo,
        accountId: resolved.accountId,
        accountLabel: displayLabel
      })
      if (!task.quotaCommitted) {
        await zhilianExportQuotaStore.increment(accountScope)
        task.quotaCommitted = true
      }
      releaseReservedExportQuota(task)
      task.status = 'completed'
      task.updatedAtMs = Date.now()
      task.sha256 = savedExport.onlineResumeExport.sha256
      task.containsContactInfo = savedExport.onlineResumeExport.containsContactInfo ?? null
      await persistExportIntent(task, [uid, task.canonicalUid])
      captureBatchStore?.notifyExternalChange('zhilian')
      return {
        attempted: true,
        ok: true,
        format: 'pdf',
        status: 'completed',
        requestId: task.requestId,
        taskId: task.taskId,
        sha256: task.sha256,
        containsContactInfo: task.containsContactInfo
      }
    }

    // Shared in-flight lock + background settlement runner for BOTH initial create AND taskId re-fetch (A05)!
    const runExportThroughSharedPipeline = async (
      task: ZhilianOnlineExportTaskState,
      runExportFn: (onDispatched: () => void) => Promise<CliExecutionResult<Record<string, unknown>>>,
      opts: {
        isRefetchByTaskId: boolean
        latestResumeSha?: string | null
        onDefinitiveFailure: (errCode: string, deleteEntry: boolean) => void
      }
    ): Promise<ZhilianAutoExportResult> => {
      const guardedRun = async (): Promise<CliExecutionResult<Record<string, unknown>>> => {
        if (task.abortController.signal.aborted) {
          throw Object.assign(new Error('导出任务在排队期间已取消，未发起平台请求。'), {
            code: 'ZHILIAN_ONLINE_EXPORT_CANCELLED'
          })
        }
        // A05: `task.dispatched` is ONLY set when `onDispatched()` fires inside `NodeCliRunner`'s
        // per-slot FIFO mutex immediately before launching `this.executor`!
        const res = await runExportFn(() => {
          task.dispatched = true
        })
        if (res.errorCode === 'CLI_ABORTED' && !task.dispatched) {
          throw Object.assign(new Error('导出任务在排队期间已取消，未发起平台请求。'), {
            code: 'ZHILIAN_ONLINE_EXPORT_CANCELLED'
          })
        }
        if (!task.dispatched) {
          // Mock/stub runners that return a real response without calling `onDispatched` still ran the call
          task.dispatched = true
        }
        return res
      }
      const rawPromise =
        typeof cliRunner.runWithAccountSlot === 'function'
          ? cliRunner.runWithAccountSlot(resolved.slot, guardedRun)
          : guardedRun()

      const settledPromise = rawPromise
        .then((res) =>
          settleTaskResponse(task, res, {
            isRefetchByTaskId: opts.isRefetchByTaskId,
            latestResumeSha: opts.latestResumeSha,
            onDefinitiveFailure: (errCode) => opts.onDefinitiveFailure(errCode, false)
          })
        )
        .catch(async (err) => {
          const errCode =
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code?: unknown }).code || 'ONLINE_EXPORT_ERROR')
              : 'ONLINE_EXPORT_ERROR'
          if (errCode === 'ZHILIAN_ONLINE_EXPORT_CANCELLED' && !task.dispatched) {
            opts.onDefinitiveFailure(errCode, !opts.isRefetchByTaskId)
            if (!opts.isRefetchByTaskId) {
              await deletePersistedExportIntent(accountScope, [uid, task.canonicalUid], task.requestId)
            }
            return {
              attempted: false,
              ok: false,
              format: 'pdf' as const,
              status: 'failed' as const,
              requestId: task.requestId,
              taskId: task.taskId,
              errorCode: errCode
            }
          }
          if (opts.isRefetchByTaskId && task.taskId) {
            task.status = 'accepted'
            task.lastErrorCode = errCode
            task.updatedAtMs = Date.now()
            await persistExportIntent(task, [uid, task.canonicalUid])
            return {
              attempted: true,
              ok: false,
              format: 'pdf' as const,
              status: 'accepted' as const,
              requestId: task.requestId,
              taskId: task.taskId,
              errorCode: errCode
            }
          }
          if (!task.taskId && task.dispatched && isUnknownCreateOutcomeError(errCode, '')) {
            task.status = 'create_outcome_unknown'
            task.lastErrorCode = errCode
            task.updatedAtMs = Date.now()
            await persistExportIntent(task, [uid, task.canonicalUid])
            return {
              attempted: true,
              ok: false,
              format: 'pdf' as const,
              status: 'create_outcome_unknown' as const,
              requestId: task.requestId,
              taskId: null,
              errorCode: 'EXPORT_CREATE_OUTCOME_UNKNOWN'
            }
          }
          opts.onDefinitiveFailure(errCode, false)
          await deletePersistedExportIntent(accountScope, [uid, task.canonicalUid], task.requestId)
          return {
            attempted: true,
            ok: false,
            format: 'pdf' as const,
            status: 'failed' as const,
            requestId: task.requestId,
            taskId: task.taskId,
            errorCode: errCode
          }
        })
        .finally(() => {
          task.inFlightPromise = null
        })
      task.inFlightPromise = settledPromise.then(() => undefined)

      try {
        return await withSoftTimeout(
          settledPromise,
          effectiveOnlineExportSoftTimeoutMs,
          'ZHILIAN_ONLINE_EXPORT'
        )
      } catch (timeoutErr) {
        const errCode =
          timeoutErr && typeof timeoutErr === 'object' && 'code' in timeoutErr
            ? String((timeoutErr as { code?: unknown }).code || 'ONLINE_EXPORT_ERROR')
            : 'ONLINE_EXPORT_ERROR'
        if (errCode === 'ZHILIAN_ONLINE_EXPORT_TIMEOUT') {
          if (!task.dispatched && !opts.isRefetchByTaskId) {
            task.abortController.abort()
            opts.onDefinitiveFailure(errCode, true)
            await deletePersistedExportIntent(accountScope, [uid, task.canonicalUid], task.requestId)
            return {
              attempted: false,
              ok: false,
              format: 'pdf',
              status: 'failed',
              requestId: task.requestId,
              errorCode: errCode
            }
          }
          if (task.status === 'pending' && task.taskId) {
            task.status = 'accepted'
          }
          task.updatedAtMs = Date.now()
          await persistExportIntent(task, [uid, task.canonicalUid])
          return {
            attempted: true,
            ok: false,
            format: 'pdf',
            status: task.taskId ? 'accepted' : 'pending',
            requestId: task.requestId,
            taskId: task.taskId,
            errorCode: errCode
          }
        }
        opts.onDefinitiveFailure(errCode, false)
        return {
          attempted: true,
          ok: false,
          format: 'pdf',
          status: 'failed',
          requestId: task.requestId,
          taskId: task.taskId,
          errorCode: errCode
        }
      }
    }

    // Restore persisted intent from disk if process restarted (A05)
    let existingPrelim = zhilianExportTasksByKey.get(prelimKey)
    if (!existingPrelim) {
      const persisted = readPersistedExportIntent(accountScope, uid)
      if (persisted && persisted.status !== 'failed') {
        const restored: ZhilianOnlineExportTaskState = {
          requestId: persisted.requestId,
          taskId: persisted.taskId,
          status: persisted.status,
          accountScope,
          canonicalUid: persisted.canonicalUid || uid,
          jobNumber: persisted.jobNumber,
          resumeNumber: persisted.resumeNumber,
          quotaReserved: persisted.status !== 'completed',
          quotaCommitted: persisted.status === 'completed',
          dispatched: persisted.status !== 'pending',
          createdAtMs: persisted.updatedAtMs || Date.now(),
          updatedAtMs: persisted.updatedAtMs || Date.now(),
          abortController: new AbortController(),
          inFlightPromise: null,
          sha256: persisted.sha256 ?? null,
          containsContactInfo: persisted.containsContactInfo ?? null,
          lastErrorCode: persisted.lastErrorCode ?? null
        }
        zhilianExportTasksByKey.set(prelimKey, restored)
        if (restored.quotaReserved) {
          zhilianReservedQuotaByAccount.set(
            accountScope,
            (zhilianReservedQuotaByAccount.get(accountScope) ?? 0) + 1
          )
        }
        existingPrelim = restored
      }
    }

    if (existingPrelim) {
      if (existingPrelim.status === 'completed') {
        return {
          attempted: false,
          ok: true,
          format: 'pdf',
          status: 'completed',
          requestId: existingPrelim.requestId,
          taskId: existingPrelim.taskId,
          sha256: existingPrelim.sha256 ?? null,
          containsContactInfo: existingPrelim.containsContactInfo ?? null,
          skippedReason: 'already_exported'
        }
      }
      if (existingPrelim.status === 'create_outcome_unknown') {
        return {
          attempted: false,
          ok: false,
          format: 'pdf',
          status: 'create_outcome_unknown',
          requestId: existingPrelim.requestId,
          taskId: null,
          errorCode: existingPrelim.lastErrorCode || 'EXPORT_CREATE_OUTCOME_UNKNOWN'
        }
      }
      if (existingPrelim.status === 'pending' || existingPrelim.status === 'accepted') {
        // A05: Re-fetch by accepted `taskId` uses the EXACT SAME shared in-flight Promise lock
        // and background settlement/archiving pipeline as initial create!
        if (
          existingPrelim.status === 'accepted' &&
          existingPrelim.taskId &&
          !existingPrelim.inFlightPromise
        ) {
          existingPrelim.abortController = new AbortController()
          existingPrelim.dispatched = false
          return runExportThroughSharedPipeline(
            existingPrelim,
            (onDispatched) =>
              cliRunner.exportZhilianOnlineResume({
                jobNumber: existingPrelim!.jobNumber,
                resumeNumber: existingPrelim!.resumeNumber,
                resumeLanguage: params.resumeLanguageHint ?? '1',
                enterScene: params.enterScene ?? 'RECOMMEND_TAB',
                format: 'pdf',
                requestId: existingPrelim!.requestId,
                taskId: existingPrelim!.taskId!,
                workspaceDir: candidateWorkspaceDir,
                signal: existingPrelim!.abortController.signal,
                onDispatched
              }),
            {
              isRefetchByTaskId: true,
              onDefinitiveFailure: (errCode) => {
                existingPrelim!.lastErrorCode = errCode
                existingPrelim!.updatedAtMs = Date.now()
              }
            }
          )
        }
        return {
          attempted: false,
          ok: false,
          format: 'pdf',
          status: existingPrelim.status,
          requestId: existingPrelim.requestId,
          taskId: existingPrelim.taskId
        }
      }
    }

    // P0-06: Atomically reserve BOTH the task lock AND a provisional quota slot SYNCHRONOUSLY
    // BEFORE the first `await` so concurrent callers cannot double-enter or burst past dailyCap!
    const taskAbort = new AbortController()
    const deterministicExportRequestId = `zl_exp_${createHash('sha256')
      .update(`${accountScope}|${uid}|${String(params.jobKeyHint ?? '')}|${String(params.resumeNumberHint ?? '')}`)
      .digest('hex')
      .slice(0, 16)}`
    const taskState: ZhilianOnlineExportTaskState = {
      requestId: deterministicExportRequestId,
      taskId: null,
      status: 'pending',
      accountScope,
      canonicalUid: uid,
      jobNumber: '',
      resumeNumber: '',
      quotaReserved: true,
      quotaCommitted: false,
      dispatched: false,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      abortController: taskAbort,
      inFlightPromise: null
    }
    zhilianExportTasksByKey.set(prelimKey, taskState)
    const reservedCountBefore = zhilianReservedQuotaByAccount.get(accountScope) ?? 0
    zhilianReservedQuotaByAccount.set(accountScope, reservedCountBefore + 1)

    const markTaskDefinitiveFailure = (errorCode: string, deleteEntry = false) => {
      taskState.status = 'failed'
      taskState.lastErrorCode = errorCode
      taskState.updatedAtMs = Date.now()
      releaseReservedExportQuota(taskState)
      if (deleteEntry) {
        if (zhilianExportTasksByKey.get(prelimKey) === taskState) {
          zhilianExportTasksByKey.delete(prelimKey)
        }
        const canonicalKey = `${accountScope}::${taskState.canonicalUid}`
        if (zhilianExportTasksByKey.get(canonicalKey) === taskState) {
          zhilianExportTasksByKey.delete(canonicalKey)
        }
      }
    }

    let flightKey = prelimKey
    try {
      const currentDetail = await effectivePool
        .getTalentPoolCandidate(uid, 'zhilian', accountScope)
        .catch(() => null)
      const canonicalUid = currentDetail?.profile.uid ?? uid
      taskState.canonicalUid = canonicalUid
      flightKey = `${accountScope}::${canonicalUid}`

      if (flightKey !== prelimKey) {
        const existingCanonical = zhilianExportTasksByKey.get(flightKey)
        if (
          existingCanonical &&
          existingCanonical !== taskState &&
          (existingCanonical.status === 'pending' ||
            existingCanonical.status === 'accepted' ||
            existingCanonical.status === 'create_outcome_unknown' ||
            existingCanonical.status === 'completed')
        ) {
          markTaskDefinitiveFailure('DEDUP_CANONICAL_TASK', true)
          return {
            attempted: false,
            ok: existingCanonical.status === 'completed',
            format: 'pdf',
            status: existingCanonical.status,
            requestId: existingCanonical.requestId,
            taskId: existingCanonical.taskId,
            ...(existingCanonical.status === 'completed'
              ? {
                  sha256: existingCanonical.sha256 ?? null,
                  containsContactInfo: existingCanonical.containsContactInfo ?? null,
                  skippedReason: 'already_exported'
                }
              : existingCanonical.status === 'create_outcome_unknown'
                ? {
                    errorCode:
                      existingCanonical.lastErrorCode || 'EXPORT_CREATE_OUTCOME_UNKNOWN'
                  }
                : {})
          }
        }
        zhilianExportTasksByKey.set(flightKey, taskState)
      }

      const existingExport = currentDetail?.profile.onlineResumeExport
      if (
        existingExport?.kind === 'platform_online_export' &&
        existingExport.verified === true &&
        existingExport.format === 'pdf'
      ) {
        taskState.status = 'completed'
        taskState.sha256 = existingExport.sha256
        taskState.containsContactInfo = existingExport.containsContactInfo ?? null
        releaseReservedExportQuota(taskState)
        return {
          attempted: false,
          ok: true,
          format: 'pdf',
          status: 'completed',
          sha256: existingExport.sha256,
          containsContactInfo: existingExport.containsContactInfo ?? null,
          skippedReason: 'already_exported'
        }
      }

      const persistedDailyCount = await zhilianExportQuotaStore.getCount(accountScope)
      // Include ALL other in-flight reservations (`reservedCountBefore`) so concurrent multi-candidate calls respect dailyCap!
      if (persistedDailyCount + reservedCountBefore >= dailyCap) {
        markTaskDefinitiveFailure('DAILY_AUTO_CAP_REACHED', true)
        return {
          attempted: false,
          ok: false,
          format: 'pdf',
          status: 'skipped',
          skippedReason: 'daily_auto_cap_reached'
        }
      }

      const rawInp = params.rawInput ?? {}
      const candObj = asPlainObject(rawInp.candidate)
      const origVo = asPlainObject(currentDetail?.originalResume?.resumeDetailVo)
      const origReqBody = asPlainObject(asPlainObject(origVo?.request)?.body)
      const origRespData = asPlainObject(asPlainObject(origVo?.response)?.data)
      const origRespCand = asPlainObject(origRespData?.candidate)
      const origRespJob = asPlainObject(origRespData?.job)
      const origRespResume = asPlainObject(origRespData?.resume)
      const zlMeta = currentDetail?.profile.contactMeta?.zhilian

      let jobNumber =
        readRawNonCompositeJobId(
          params.jobKeyHint,
          readFirstNonEmptyString(rawInp, ['jobNumber', 'jobId']),
          readFirstNonEmptyString(candObj, ['jobNumber', 'jobId']),
          readFirstNonEmptyString(origReqBody, ['jobNumber']),
          readFirstNonEmptyString(origRespCand, ['jobNumber']),
          readFirstNonEmptyString(origRespJob, ['jobNumber']),
          zlMeta?.jobNumber,
          currentDetail?.originalResume?.jobId,
          currentDetail?.profile.contactMeta?.jobId,
          currentDetail?.profile.latestJobKey
        ) ?? undefined
      const origReqJobNumber = readFirstNonEmptyString(origReqBody, ['jobNumber'])
      const origReqMatchesJob = !jobNumber || !origReqJobNumber || origReqJobNumber === jobNumber
      let resumeNumber =
        (params.preferLiveRoute ? isValidZhilianResumeNumber(params.resumeNumberHint) : undefined) ||
        (origReqMatchesJob
          ? isValidZhilianResumeNumber(readFirstNonEmptyString(origReqBody, ['resumeNumber']))
          : undefined) ||
        (origReqMatchesJob
          ? isValidZhilianResumeNumber(
              readFirstNonEmptyString(origRespResume, ['resumeNumber', 'number'])
            )
          : undefined) ||
        isValidZhilianResumeNumber(params.resumeNumberHint) ||
        isValidZhilianResumeNumber(readFirstNonEmptyString(rawInp, ['resumeNumber'])) ||
        isValidZhilianResumeNumber(readFirstNonEmptyString(candObj, ['resumeNumber'])) ||
        isValidZhilianResumeNumber(zlMeta?.resumeNumber) ||
        isValidZhilianResumeNumber(currentDetail?.originalResume?.resumeId) ||
        isValidZhilianResumeNumber(currentDetail?.profile.resumeId) ||
        isValidZhilianResumeNumber(currentDetail?.profile.candidateRef) ||
        undefined
      const rawLang =
        params.resumeLanguageHint ??
        rawInp.resumeLanguage ??
        rawInp.language ??
        candObj?.resumeLanguage ??
        origReqBody?.resumeLanguage ??
        origRespResume?.language ??
        '1'
      let resumeLanguage: string | number =
        typeof rawLang === 'number' || (typeof rawLang === 'string' && rawLang.trim()) ? rawLang : '1'

      if ((!jobNumber || !resumeNumber) && typeof cliRunner.lookupZhilianResumeRouteHint === 'function') {
        const lookupRoute = () =>
          cliRunner.lookupZhilianResumeRouteHint({
            hints: [
              canonicalUid,
              uid,
              params.resumeNumberHint,
              zlMeta?.resumeNumber,
              zlMeta?.userId,
              currentDetail?.profile.candidateRef,
              currentDetail?.profile.resumeId
            ],
            jobNumber: jobNumber ?? null,
            workspaceDir: candidateWorkspaceDir
          })
        // P0-05: Execute route cache lookup INSIDE resolved.slot context so slot-2 reads slot-2 cache!
        const cached = await (typeof cliRunner.runWithAccountSlot === 'function'
          ? cliRunner.runWithAccountSlot(resolved.slot, lookupRoute)
          : lookupRoute()
        ).catch(() => null)
        if (!jobNumber && cached?.jobNumber) jobNumber = cached.jobNumber
        if (!resumeNumber) {
          const cachedValidRn = isValidZhilianResumeNumber(cached?.resumeNumber)
          if (cachedValidRn) resumeNumber = cachedValidRn
        }
        if (cached?.resumeLanguage) resumeLanguage = cached.resumeLanguage
      }

      if (!jobNumber || !resumeNumber) {
        markTaskDefinitiveFailure('MISSING_ROUTE_FOR_ONLINE_EXPORT', true)
        return {
          attempted: false,
          ok: false,
          format: 'pdf',
          status: 'skipped',
          skippedReason: 'missing_route_for_online_export'
        }
      }

      taskState.jobNumber = jobNumber
      taskState.resumeNumber = resumeNumber
      taskState.requestId = `zl_exp_${createHash('sha256')
        .update(`${accountScope}|${canonicalUid}|${jobNumber}|${resumeNumber}`)
        .digest('hex')
        .slice(0, 16)}`
      taskState.updatedAtMs = Date.now()
      // A05: Persist request intent BEFORE launching CLI create so unknown outcomes / restarts
      // retain the exact requestId & reconciliation state!
      await persistExportIntent(taskState, [uid, canonicalUid])

      const latestResumeSha =
        currentDetail?.originalResume?.responseSha256 ??
        currentDetail?.profile.originalResumeSha256 ??
        null

      return await runExportThroughSharedPipeline(
        taskState,
        (onDispatched) =>
          cliRunner.exportZhilianOnlineResume({
            jobNumber: jobNumber!,
            resumeNumber: resumeNumber!,
            resumeLanguage,
            enterScene: params.enterScene ?? 'RECOMMEND_TAB',
            format: 'pdf',
            requestId: taskState.requestId,
            workspaceDir: candidateWorkspaceDir,
            signal: taskAbort.signal,
            onDispatched
          }),
        {
          isRefetchByTaskId: false,
          latestResumeSha,
          onDefinitiveFailure: (errCode, deleteEntry) =>
            markTaskDefinitiveFailure(errCode, deleteEntry)
        }
      )
    } catch (outerErr) {
      const errCode =
        outerErr && typeof outerErr === 'object' && 'code' in outerErr
          ? String((outerErr as { code?: unknown }).code || 'ONLINE_EXPORT_ERROR')
          : 'ONLINE_EXPORT_ERROR'
      markTaskDefinitiveFailure(errCode, !taskState.dispatched)
      return {
        attempted: taskState.dispatched,
        ok: false,
        format: 'pdf',
        status: 'failed',
        requestId: taskState.requestId,
        taskId: taskState.taskId,
        errorCode: errCode
      }
    }
  }
  const jobPromptStore = deps.jobPromptStore ?? new JobPromptStore({ configStore })
  const effectiveTalentPoolStore = talentPoolStore ?? new TalentPoolStore({ configStore })
  const effectiveCaptureBatchStore =
    captureBatchStore ?? new CaptureBatchStore({ configStore, talentPoolStore: effectiveTalentPoolStore })
  const zhiyuPushService =
    deps.zhiyuPushService ??
    (zhiyuClient
      ? new ZhiyuPushService({
          configStore,
          talentPoolStore: effectiveTalentPoolStore,
          captureBatchStore: effectiveCaptureBatchStore,
          zhiyuClient,
          coordinator
        })
      : undefined)
  const autoZhiyuPushService =
    deps.autoZhiyuPushService ??
    (zhiyuPushService
      ? new AutoZhiyuPushService({
          jobPromptStore,
          talentPoolStore: effectiveTalentPoolStore,
          captureBatchStore: effectiveCaptureBatchStore,
          zhiyuPushService
        })
      : undefined)

  const roundProgressTracker =
    deps.roundProgressTracker ??
    new RoundProgressTracker({ workbenchDir: configStore.getWorkbenchDir() })
  const inboxReconcileStore =
    deps.inboxReconcileStore ??
    new InboxReconcileStore({ workbenchDir: configStore.getWorkbenchDir() })
  const enforceInboxFirstOnScheduledTurns = deps.enforceInboxFirstOnScheduledTurns !== false
  const enforceCalibrationTruthGate = deps.enforceCalibrationTruthGate === true
  const widePoolSpinTracker = new WidePoolSpinTracker()
  const roundHygieneSupervisor = deps.roundHygieneSupervisor
  const recentInboxActivityBySlot = new Map<
    string,
    Map<string, { unreadCount: number; lastMsgTime?: string; observedAt: number }>
  >()
  const lastAttachmentCheckedBySlot = new Map<string, Map<string, number>>()

  const BOSS_QUOTA_CACHE_FRESH_MS = 10 * 60_000
  const ZHILIAN_QUOTA_CACHE_FRESH_MS = 6 * 60 * 60_000
  const ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED_CODE = 'ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED'

  const isSameLocalCalendarDay = (aMs: number, bMs: number): boolean => {
    const da = new Date(aMs)
    const db = new Date(bMs)
    return (
      da.getFullYear() === db.getFullYear() &&
      da.getMonth() === db.getMonth() &&
      da.getDate() === db.getDate()
    )
  }

  const resolveFreshZhilianQuotaForSlot = (
    slotKey: ChannelSlotKey,
    workspaceDir?: string
  ): {
    searchChatRemaining: number | null
    freelyChatRemaining: number | null
    talentRemaining: number | null
    checkedAt: string
  } | null => {
    const nowMs = Date.now()
    const latestRunnerQuota =
      typeof cliRunner.getLastChannelQuota === 'function'
        ? cliRunner.getLastChannelQuota('zhilian', workspaceDir, slotKey)
        : null
    let summary = coordinator.getStatus(slotKey).quotaSummary
    if (latestRunnerQuota?.res?.ok && latestRunnerQuota.res.data) {
      const summaryCheckedMs = summary?.checkedAt ? Date.parse(summary.checkedAt) : Number.NaN
      const runnerIsNewer =
        !Number.isFinite(summaryCheckedMs) || latestRunnerQuota.atMs > summaryCheckedMs
      const summaryMissingZhilian =
        summary?.searchChatRemaining === undefined &&
        summary?.freelyChatRemaining === undefined &&
        summary?.talentRemaining === undefined
      if (runnerIsNewer || summaryMissingZhilian) {
        coordinator.recordQuotaSummary(slotKey, latestRunnerQuota.res)
        summary = coordinator.getStatus(slotKey).quotaSummary
      }
    }
    if (!summary) return null
    const checkedMs = summary.checkedAt ? Date.parse(summary.checkedAt) : Number.NaN
    if (
      !Number.isFinite(checkedMs) ||
      Math.abs(nowMs - checkedMs) > ZHILIAN_QUOTA_CACHE_FRESH_MS ||
      !isSameLocalCalendarDay(checkedMs, nowMs)
    ) {
      return null
    }
    const searchChatRemaining =
      typeof summary.searchChatRemaining === 'number' && Number.isFinite(summary.searchChatRemaining)
        ? Math.max(0, Math.trunc(summary.searchChatRemaining))
        : null
    const freelyChatRemaining =
      typeof summary.freelyChatRemaining === 'number' && Number.isFinite(summary.freelyChatRemaining)
        ? Math.max(0, Math.trunc(summary.freelyChatRemaining))
        : null
    const talentRemaining =
      typeof summary.talentRemaining === 'number' && Number.isFinite(summary.talentRemaining)
        ? Math.max(0, Math.trunc(summary.talentRemaining))
        : null
    if (
      searchChatRemaining === null &&
      freelyChatRemaining === null &&
      talentRemaining === null
    ) {
      return null
    }
    return {
      searchChatRemaining,
      freelyChatRemaining,
      talentRemaining,
      checkedAt: summary.checkedAt
    }
  }
  const FORBIDDEN_BOSS_UI_MYTH = 'BOSS 页签预算开关不存在，严禁引导 HR 去点击'

  const buildBossPaidSearchPolicyInfo = (params: {
    accountId: string
    accountLabel: string
    inspection: BossWorkspacePaidSearchInspection
    searchChatCardsRemaining: number | null
    communicationRemaining: number | null
    balanceStatus: 'verified' | 'unavailable'
    balanceVerifiedAt: string | null
    errorCodeHint?: string | null
  }): BossPaidSearchPolicyInfo => {
    const {
      accountId,
      accountLabel,
      inspection,
      searchChatCardsRemaining,
      communicationRemaining,
      balanceStatus,
      balanceVerifiedAt,
      errorCodeHint
    } = params
    const isZeroCards =
      errorCodeHint === 'QUOTA_EXHAUSTED' ||
      errorCodeHint === 'BOSS_SEARCH_CHAT_CARDS_EMPTY' ||
      (balanceStatus === 'verified' && searchChatCardsRemaining === 0)
    const isInsufficient = errorCodeHint === 'QUOTA_INSUFFICIENT_FOR_CANDIDATE'

    let actionCueZh: string
    if (isZeroCards) {
      actionCueZh =
        '当前 BOSS 账号搜索畅聊卡余额为 0 张，搜索池无法打招呼，禁止继续翻搜索页。请立即改挖免费推荐池（recruit_channel_recommend）并清理存量回件，严禁引导 HR 去点不存在的「BOSS 页签预算开关」。'
    } else if (isInsufficient) {
      actionCueZh =
        balanceStatus === 'verified' && searchChatCardsRemaining !== null
          ? `当前 BOSS 账号搜索畅聊卡余量不足以支付该候选人单次报价（剩余 ${searchChatCardsRemaining} 张，绝不触发现金充值）。请跳过该候选人或改挖免费推荐池（recruit_channel_recommend），严禁引导 HR 去点不存在的「BOSS 页签预算开关」。`
          : '当前 BOSS 账号搜索畅聊卡余量不足以支付该候选人单次报价（绝不触发现金充值）。请跳过该候选人或改挖免费推荐池（recruit_channel_recommend），严禁引导 HR 去点不存在的「BOSS 页签预算开关」。'
    } else if (!inspection.authorized) {
      actionCueZh =
        balanceStatus === 'verified' && searchChatCardsRemaining !== null
          ? `当前 BOSS 账号尚未授权消耗搜索畅聊卡（实查剩余 ${searchChatCardsRemaining} 张）。未获授权前禁止继续翻搜索池或读搜索简历，请立即先挖免费推荐池（recruit_channel_recommend）并清理存量回件，并在汇报中向 HR 一次性请示授权（严禁引导 HR 去点不存在的「BOSS 页签预算开关」）。`
          : '当前 BOSS 账号尚未授权消耗搜索畅聊卡（畅聊卡实时余量暂未查到，严禁编造余额数字）。未获授权前禁止继续翻搜索池或读搜索简历，请立即先挖免费推荐池（recruit_channel_recommend）并清理存量回件，并在汇报中向 HR 一次性请示授权（严禁引导 HR 去点不存在的「BOSS 页签预算开关」）。'
    } else {
      actionCueZh =
        balanceStatus === 'verified' && searchChatCardsRemaining !== null
          ? `当前 BOSS 账号已开启搜索畅聊卡对话授权（不设单轮卡数上限，实查剩余 ${searchChatCardsRemaining} 张，仅受本轮打招呼目标与真实余量 > 0 约束，绝不触发现金充值）。`
          : '当前 BOSS 账号已开启搜索畅聊卡对话授权（不设单轮卡数上限，仅受本轮打招呼目标与真实余量 > 0 约束，绝不触发现金充值）。'
    }

    return {
      authorized: inspection.authorized,
      policyMode: inspection.policyMode,
      accountId,
      accountLabel,
      searchChatCardsRemaining: balanceStatus === 'verified' ? searchChatCardsRemaining : null,
      communicationRemaining,
      balanceStatus,
      balanceVerifiedAt: balanceStatus === 'verified' ? balanceVerifiedAt : null,
      recommendedFallbackTool: 'recruit_channel_recommend',
      forbiddenUiMyth: FORBIDDEN_BOSS_UI_MYTH,
      unlockInstruction: `获 HR 主对话明确同意后，由 @zp 调用 recruit_ops_control(action: 'configure_boss_paid_search', platform: 'boss', account: '${accountId}', enabled: true, confirmedByUser: true, userApprovalQuote: '<HR原话>')`,
      actionCueZh
    }
  }

  const recordGovernanceAuditSafe = async (entry: {
    action:
      | 'boss_paid_search_configured'
      | 'offline_job_archive_updated'
      | 'stale_inbox_backlog_settled'
      | 'platform_alerts_muted'
      | 'platform_alerts_unmuted'
      | 'bot_memory_pruned'
    targetId: string
    platform?: PlatformId | null
    reason: string
    ok: boolean
    error?: string
  }): Promise<void> => {
    if (roundHygieneSupervisor) {
      await roundHygieneSupervisor.recordGovernanceAudit({
        ...entry,
        platform: entry.platform ?? null,
        botHandle: 'zp'
      })
      return
    }
    const auditPath = path.join(configStore.getWorkbenchDir(), 'rounds', 'hygiene-audit.jsonl')
    try {
      await fs.mkdir(path.dirname(auditPath), { recursive: true, mode: 0o700 })
      const line = `${JSON.stringify({
        at: new Date().toISOString(),
        botHandle: 'zp',
        ...entry
      })}\n`
      await fs.appendFile(auditPath, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Non-fatal local audit failure
    }
  }

  const evaluateInboxBeforeSourcingGuard = async (
    platform: PlatformId,
    accountId: string
  ): Promise<{
    blocked: boolean
    blockedResult?: CliExecutionResult<Record<string, unknown>>
    warning?: string
  }> => {
    const ambient = ambientInvokeToolOptions.getStore()
    const sessionId = ambient?.sessionId ?? 'default'
    if (roundProgressTracker.isInboxReconcileFresh(platform, accountId, sessionId)) {
      return { blocked: false }
    }
    const ticketOrigin = ambient?.sessionId
      ? (domainResolver?.inspectSessionTicketOrigin(ambient.sessionId) ?? null)
      : null
    const isScheduledTurn =
      ambient?.isAutomatedTurn === true || ticketOrigin?.isScheduleOriginated === true
    if (isScheduledTurn && enforceInboxFirstOnScheduledTurns) {
      const msg =
        '定时寻聘回合必须先完成收件与附件对账再进行新寻源或打招呼：请先调用一次 recruit_channel_inbox({ platform, mode: "reconcile" }) 清点待收附件与候选人回复。'
      return {
        blocked: true,
        blockedResult: {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            platform,
            accountId,
            code: 'INBOX_RECONCILE_REQUIRED_FIRST',
            nextAction: `recruit_channel_inbox({ platform: "${platform}", mode: "reconcile" })`
          },
          errorCode: 'INBOX_RECONCILE_REQUIRED_FIRST',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: true,
            code: 'INBOX_RECONCILE_REQUIRED_FIRST',
            chineseReason: msg
          },
          durationMs: 0
        }
      }
    }
    if (platform === 'boss' || platform === 'zhilian') {
      const slotMeta = await inboxReconcileStore.getSlotMeta(platform, accountId).catch(() => null)
      if (!slotMeta || slotMeta.lastReconcileAtMs === null) {
        return {
          blocked: false,
          warning:
            '提示：该账号从未执行过收件与附件对账（存在漏看跨岗候选人附件/回复风险），强烈建议先调用 recruit_channel_inbox({ platform, mode: "reconcile" }) 再推进新寻源。'
        }
      }
    }
    return {
      blocked: false,
      warning:
        '提示：本轮尚未执行收件与附件对账，建议先调用 recruit_channel_inbox({ platform, mode: "reconcile" }) 避免漏看候选人回复。'
    }
  }

  const enrichOutboundReserveIfTriggered = (
    platform: PlatformId,
    accountId: string,
    result: CliExecutionResult<Record<string, unknown>>
  ): CliExecutionResult<Record<string, unknown>> => {
    if (
      !result.ok &&
      typeof result.errorCode === 'string' &&
      /OUTBOUND_RESERVE_BUDGET_REACHED$/i.test(result.errorCode)
    ) {
      const roundProgress = recordRoundEvent(platform, accountId, {
        kind: 'outbound_reserve_reached'
      })
      return {
        ...result,
        data: {
          ...(asPlainObject(result.data) ?? {}),
          isBenignReservePause: true,
          roundProgress,
          progressBanner: roundProgress.progressBanner
        }
      }
    }
    return result
  }

  const ALL_PLATFORMS_ORDER: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']

  const buildPlatformSlotViews = async (
    platform: PlatformId
  ): Promise<{
    slots: Awaited<ReturnType<ConfigStore['listPlatformAccountSlots']>>
    views: ChannelAccountSlotStatusView[]
  }> => {
    const slots = await configStore.listPlatformAccountSlots(platform)
    const archivedJobs = await jobPromptStore.listArchivedJobs(platform).catch(() => [])
    const views: ChannelAccountSlotStatusView[] = slots.map((slot) => {
      const status = coordinator.getStatus(slot.slotKey)
      const syncedJobCount = archivedJobs.filter(
        (j) =>
          j.platform === platform &&
          j.jobStatus === 'active' &&
          (j.accountId?.trim() || 'default') === slot.accountId
      ).length
      const hasHold =
        status.state === 'intervention_required' ||
        Boolean(status.workspaceWarning?.canClearStop) ||
        Boolean(status.workspaceWarning?.isRiskHold)
      const readiness = computeSlotAiReadiness({
        state: status.state,
        lockMode: status.lockMode,
        hasHold,
        platformDisabled: configStore.isPlatformDisabledSync(platform),
        interventionCode: status.interventionCode,
        interventionReason: status.interventionReason,
        workspaceWarning: status.workspaceWarning
      })
      return {
        platform,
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
        isAiRunning: status.state === 'ai_running' || status.state === 'syncing_to_ai',
        hasHold,
        aiCanExecute: readiness.aiCanExecute,
        aiReadyToTakeover: readiness.aiReadyToTakeover,
        blockedByHuman: readiness.blockedByHuman,
        blockedReason: readiness.blockedReason,
        stateMeaning: readiness.stateMeaning,
        syncedJobCount,
        status
      }
    })
    return { slots, views }
  }

  const findCandidateOwnerAccountIds = async (
    platform: PlatformId,
    candidateIds: ReadonlyArray<string | null | undefined>
  ): Promise<string[]> => {
    const cleanIds = candidateIds
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter((v) => v.length > 0)
    if (cleanIds.length === 0) return []
    const owners = new Set<string>()
    try {
      const pool = await effectiveTalentPoolStore.listTalentPool({ platform })
      for (const entry of pool.items) {
        const matches = cleanIds.some(
          (id) =>
            entry.uid === id ||
            entry.candidateRef === id ||
            entry.candidateId === id ||
            entry.resumeId === id
        )
        if (matches) {
          owners.add(entry.accountId?.trim() || 'default')
        }
      }
    } catch {
      // Non-fatal fallback
    }
    if (owners.size === 0) {
      try {
        const batches = await effectiveCaptureBatchStore.listCaptureBatches()
        for (const batch of batches.batches) {
          if (batch.platform !== platform) continue
          for (const cand of batch.candidates) {
            if (cleanIds.includes(cand.uid)) {
              owners.add(cand.accountId?.trim() || batch.accountId?.trim() || 'default')
            }
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }
    return [...owners]
  }

  type ResolvedAccountWithHint = ResolvedAccountInfo & {
    otherOnlineAccounts?: AccountResolverCandidateSummary[]
  }

  const resolveAmbientAccountBinding = () => {
    const ambient = ambientInvokeToolOptions.getStore()
    const ambientSessionId = ambient?.sessionId ?? null
    const callerBot = ambientSessionId
      ? domainResolver?.resolveBotForSession(ambientSessionId) ?? null
      : ambient?.callerBotHandle
        ? { id: '', handle: ambient.callerBotHandle }
        : null
    return callerBot ? accountBotService?.getBindingByBotSync(callerBot) ?? null : null
  }

  const resolveToolAccount = async (opts: {
    platform: PlatformId
    account?: string | null
    jobId?: string | null
    jobTitle?: string | null
    candidateHints?: ReadonlyArray<string | null | undefined>
    isWriteAction: boolean
    toolName?: string
  }): Promise<ResolvedAccountWithHint> => {
    if (configStore.isPlatformDisabledSync(opts.platform)) {
      const reason = formatPlatformDisabledMessage(
        opts.platform,
        configStore.getDisabledPlatformsSync()
      )
      throw new PreExecuteGuardBlockedError({
        allowed: false,
        code: PLATFORM_DISABLED_ON_DEVICE_CODE,
        reason,
        remediation: reason,
        acquiredLock: false,
        platform: opts.platform
      })
    }
    const { slots, views } = await buildPlatformSlotViews(opts.platform)

    const activeBinding = resolveAmbientAccountBinding()

    if (activeBinding) {
      const boundStatus = coordinator.getStatus(activeBinding.platform, activeBinding.accountId)
      const boundSlot = slots.find((s) => s.accountId === activeBinding.accountId)
      const scopeDecision = evaluateBotAccountScopeGuard({
        toolName: opts.toolName || 'recruit_channel_tool',
        args: {
          platform: opts.platform,
          ...(opts.account ? { account: opts.account } : {})
        },
        binding: {
          platform: activeBinding.platform,
          accountId: activeBinding.accountId,
          handle: activeBinding.handle,
          scopeMode: activeBinding.scopeMode,
          accountDisplayName: boundStatus.accountName?.trim() || boundSlot?.label || null
        },
        resolveExplicitAccountId: (plat, rawAcc) => {
          const check = resolveChannelAccount({
            platform: plat,
            account: rawAcc,
            isWriteAction: false,
            slots,
            statuses: views
          })
          return check.ok ? check.resolved.accountId : null
        },
        hasActiveDedicatedBotForSlot: (plat, accId) =>
          accountBotService?.hasActiveDedicatedBotForSlotSync(plat, accId) ?? false,
        getDedicatedBotHandleForSlot: (plat, accId) =>
          accountBotService?.getBindingBySlotSync(plat, accId)?.handle ?? null
      })
      if (!scopeDecision.allowed) {
        throw new PreExecuteGuardBlockedError({
          allowed: false,
          code: scopeDecision.code,
          reason: scopeDecision.reason,
          remediation: scopeDecision.reason,
          acquiredLock: false,
          platform: opts.platform
        })
      }
    }

    const boundAccountId =
      activeBinding && activeBinding.platform === opts.platform ? activeBinding.accountId : null

    const syncedJobs =
      opts.jobId || opts.jobTitle
        ? await jobPromptStore.listArchivedJobs(opts.platform).catch(() => [])
        : undefined
    const candidateOwnerAccountIds =
      !opts.account && !boundAccountId && slots.length > 1 && opts.candidateHints?.length
        ? await findCandidateOwnerAccountIds(opts.platform, opts.candidateHints)
        : undefined

    const resolution = resolveChannelAccount({
      platform: opts.platform,
      account: opts.account,
      boundAccountId,
      jobId: opts.jobId,
      jobTitle: opts.jobTitle,
      candidateOwnerAccountIds,
      isWriteAction: opts.isWriteAction,
      slots,
      statuses: views,
      syncedJobs
    })
    if (!resolution.ok) {
      const err = new PreExecuteGuardBlockedError({
        allowed: false,
        code: resolution.code,
        reason: resolution.message,
        remediation: resolution.remediation,
        acquiredLock: false,
        platform: opts.platform
      }) as PreExecuteGuardBlockedError & {
        onlineAccounts?: AccountResolverCandidateSummary[]
        allAccounts?: AccountResolverCandidateSummary[]
      }
      err.onlineAccounts = resolution.onlineAccounts
      err.allAccounts = resolution.allAccounts
      throw err
    }
    cliRunner.registerAccountSlot(resolution.resolved.slot)
    return {
      ...resolution.resolved,
      ...(resolution.otherOnlineAccounts && resolution.otherOnlineAccounts.length > 0
        ? { otherOnlineAccounts: resolution.otherOnlineAccounts }
        : {})
    }
  }

  const runForResolvedAccount = async <T>(
    toolName: string,
    rawArgs: Record<string, unknown>,
    resolved: ResolvedAccountInfo,
    fn: () => Promise<T>
  ): Promise<{ result: T }> => {
    const displayLabel = resolved.accountName || resolved.label
    const wrapped = () =>
      cliRunner.runWithAccountSlot(resolved.slot, () =>
        executeWithPreExecuteGuard(
          toolName,
          { ...rawArgs, accountId: resolved.accountId },
          coordinator,
          fn,
          { accountId: resolved.accountId }
        )
      )
    const res = captureBatchStore
      ? await captureBatchStore.runWithExecutionContext(
          {
            platform: resolved.platform,
            accountId: resolved.accountId,
            accountLabel: displayLabel
          },
          wrapped
        )
      : await wrapped()
    return { result: res.result }
  }

  const formatAccountCliToolResult = <T>(
    result: CliExecutionResult<T>,
    resolved: ResolvedAccountWithHint
  ): Record<string, unknown> => {
    const formatted = formatCliToolResult(result) as Record<string, unknown>
    const hasOthers = Boolean(resolved.otherOnlineAccounts && resolved.otherOnlineAccounts.length > 0)
    if (
      hasOthers ||
      resolved.resolvedBy === 'bot_binding' ||
      resolved.resolvedBy === 'default_fallback' ||
      resolved.resolvedBy === 'job_owner' ||
      resolved.resolvedBy === 'candidate_owner' ||
      resolved.accountId !== 'default' ||
      resolved.resolvedBy === 'explicit_id' ||
      resolved.resolvedBy === 'explicit_label' ||
      resolved.resolvedBy === 'explicit_fuzzy'
    ) {
      formatted.resolvedAccount = {
        platform: resolved.platform,
        accountId: resolved.accountId,
        slotKey: resolved.slotKey,
        label: resolved.label,
        accountName: resolved.accountName,
        resolvedBy: resolved.resolvedBy
      }
    }
    if (resolved.resolvedBy === 'default_fallback' && hasOthers && resolved.otherOnlineAccounts) {
      const enrichedOthers = resolved.otherOnlineAccounts.map((acc) => {
        const botHandle = accountBotService?.getBindingBySlotSync(resolved.platform, acc.accountId)?.handle
        return {
          ...acc,
          ...(botHandle ? { botHandle } : {})
        }
      })
      formatted.otherOnlineAccounts = enrichedOthers
      const otherNames = enrichedOthers
        .map((acc) => {
          const name = acc.accountName || acc.label || acc.accountId
          return acc.botHandle ? `${name} (@${acc.botHandle})` : `${name} (${acc.accountId})`
        })
        .join('、')
      const curName = resolved.accountName || resolved.label || resolved.accountId
      formatted.multiAccountWarning = `⚠️ 当前平台另有 ${enrichedOthers.length} 个在线账号未扫描（${otherNames}）；本次仅查询了「${curName} (${resolved.accountId})」，如需全量覆盖请分别传入 account 或派单对应专属 Bot。`
    }
    return formatted
  }

  const channelAccountsTool: RecruitingToolDefinition<z.infer<typeof channelAccountsInputSchema>> = {
    name: 'recruit_channel_accounts',
    description:
      '本地零网络只读列出四平台（猎聘 / BOSS / 智联 / 51job）全部已配置账号槽位、备注名、登录人实名、在线状态、AI 可执行就绪态（aiCanExecute / aiReadyToTakeover / blockedByHuman / blockedReason / stateMeaning）、是否默认、AI 占用状态、风控暂停态与已同步在招岗数量。注意：state: "human_gui" 且 aiCanExecute: true 表示正常空闲就绪（非人工接管阻塞），调用任意寻聘工具时会自动托管执行，严禁催 HR 去页面点恢复按钮；仅当 aiCanExecute: false 时按 blockedReason / stateMeaning 汇报真实卡点。',
    readOnly: true,
    inputSchema: channelAccountsInputSchema,
    execute: async (input) => {
      if (input.platform && configStore.isPlatformDisabledSync(input.platform)) {
        const reason = formatPlatformDisabledMessage(
          input.platform,
          configStore.getDisabledPlatformsSync()
        )
        throw new PreExecuteGuardBlockedError({
          allowed: false,
          code: PLATFORM_DISABLED_ON_DEVICE_CODE,
          reason,
          remediation: reason,
          acquiredLock: false,
          platform: input.platform
        })
      }
      const targetPlatforms: readonly PlatformId[] = input.platform
        ? [input.platform]
        : ALL_PLATFORMS_ORDER.filter((p) => !configStore.isPlatformDisabledSync(p))
      const byPlatform: Partial<Record<PlatformId, ChannelAccountSlotStatusView[]>> = {}
      const slots: ChannelAccountSlotStatusView[] = []
      const botSummaries = accountBotService
        ? await accountBotService.listSlotBotSummaries(input.platform).catch(() => new Map())
        : new Map()
      for (const plat of targetPlatforms) {
        const { views } = await buildPlatformSlotViews(plat)
        const enrichedViews = views.map((v) => ({
          ...v,
          bot: botSummaries.get(v.slotKey) ?? null
        }))
        byPlatform[plat] = enrichedViews
        slots.push(...enrichedViews)
      }
      const activeSchedules = roundHygieneSupervisor
        ? (await roundHygieneSupervisor.listActiveRecruitingSchedules().catch(() => [])).filter(
            (s) => !input.platform || s.platform === input.platform
          )
        : []
      return {
        ok: true,
        byPlatform,
        slots: slots.map((s) => {
          const readiness = computeSlotAiReadiness({
            state: s.state,
            lockMode: s.status?.lockMode,
            hasHold: s.hasHold,
            platformDisabled: configStore.isPlatformDisabledSync(s.platform),
            interventionCode: s.status?.interventionCode,
            interventionReason: s.status?.interventionReason,
            workspaceWarning: s.status?.workspaceWarning
          })
          return {
            platform: s.platform,
            accountId: s.accountId,
            slotKey: s.slotKey,
            label: s.label,
            accountName: s.accountName,
            isDefault: s.isDefault,
            state: s.state,
            isAiRunning: s.isAiRunning,
            hasHold: s.hasHold,
            aiCanExecute: s.aiCanExecute ?? readiness.aiCanExecute,
            aiReadyToTakeover: s.aiReadyToTakeover ?? readiness.aiReadyToTakeover,
            blockedByHuman: s.blockedByHuman ?? readiness.blockedByHuman,
            blockedReason: s.blockedReason !== undefined ? s.blockedReason : readiness.blockedReason,
            stateMeaning: s.stateMeaning ?? readiness.stateMeaning,
            syncedJobCount: s.syncedJobCount ?? 0,
            bot: s.bot ?? null
          }
        }),
        count: slots.length,
        activeSchedules
      }
    }
  }

  const accountBotProvisionInputSchema = z.object({
    platform: z.enum(['liepin', 'boss', 'zhilian', '51job']).optional(),
    account: optionalAccountField,
    mode: z.enum(['single', 'all_unbound']).optional()
  })

  const accountBotProvisionTool: RecruitingToolDefinition<
    z.infer<typeof accountBotProvisionInputSchema>
  > = {
    name: ACCOUNT_BOT_PROVISION_TOOL_NAME,
    description:
      '仅限招聘总控 @zp 直接对话使用：为已配置的多账号槽位一键热创建或恢复「一账号一专属 Bot」（自动克隆平台技能、继承主 Bot 模型并代码级硬锁唯一槽位；严格幂等防重，严禁 @xs、子专员、外部钉钉与定时自动回合调用）。',
    readOnly: false,
    inputSchema: accountBotProvisionInputSchema,
    execute: async (input) => {
      const ambient = ambientInvokeToolOptions.getStore()
      const sessionId = ambient?.sessionId ?? null
      const resolvedBot = sessionId ? domainResolver?.resolveBotForSession(sessionId) ?? null : null
      const ticketOrigin = sessionId
        ? domainResolver?.inspectSessionTicketOrigin(sessionId) ?? null
        : null
      const callerDomain = sessionId
        ? domainResolver?.resolveSessionDomain(sessionId) ?? 'unknown'
        : 'unknown'
      const effectiveHandle =
        ambient?.callerBotHandle ??
        (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
        ticketOrigin?.botHandle ??
        null
      const guard = evaluateAccountBotProvisionGuard({
        toolName: ACCOUNT_BOT_PROVISION_TOOL_NAME,
        args: input as unknown as Record<string, unknown>,
        callerBotHandle: effectiveHandle,
        callerDomain,
        isDispatcherSession: Boolean(sessionId && domainResolver?.isDispatcherSession(sessionId)),
        isDingTalkHmSession: ambient?.isDingTalkHmSession === true,
        isAutomatedTurn: ambient?.isAutomatedTurn === true,
        automatedTurnSource:
          ambient?.automatedTurnSource ??
          (ticketOrigin?.isScheduleOriginated
            ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
            : null),
        isTicketSession: ticketOrigin?.isTicketSession === true,
        isScheduleOriginatedTicket: ticketOrigin?.isScheduleOriginated === true
      })
      if (!guard.allowed) {
        const err = new Error(guard.reason) as Error & { code?: string }
        err.code = guard.code
        throw err
      }
      if (!accountBotService) {
        const err = new Error('ACCOUNT_BOT_SERVICE_UNAVAILABLE: 账号专属 Bot 服务未就绪') as Error & {
          code?: string
        }
        err.code = 'ACCOUNT_BOT_SERVICE_UNAVAILABLE'
        throw err
      }
      if (input.platform && configStore.isPlatformDisabledSync(input.platform)) {
        const reason = formatPlatformDisabledMessage(
          input.platform,
          configStore.getDisabledPlatformsSync()
        )
        throw new PreExecuteGuardBlockedError({
          allowed: false,
          code: PLATFORM_DISABLED_ON_DEVICE_CODE,
          reason,
          remediation: reason,
          acquiredLock: false,
          platform: input.platform
        })
      }

      const effectiveMode = input.mode ?? (input.account ? 'single' : 'all_unbound')
      if (effectiveMode === 'single') {
        if (!input.platform) {
          const err = new Error('SINGLE_PROVISION_REQUIRES_PLATFORM: 单槽位创建必须指定 platform') as Error & {
            code?: string
          }
          err.code = 'SINGLE_PROVISION_REQUIRES_PLATFORM'
          throw err
        }
        const resolved = await resolveToolAccount({
          platform: input.platform,
          account: input.account,
          isWriteAction: false,
          toolName: ACCOUNT_BOT_PROVISION_TOOL_NAME
        })
        const res = await accountBotService.provisionBotForAccount({
          platform: input.platform,
          accountId: resolved.accountId
        })
        return {
          ok: true,
          mode: 'single',
          created: res.action === 'created' ? [res] : [],
          restored: res.action === 'restored' ? [res] : [],
          existing: res.action === 'existing' ? [res] : [],
          failed: [],
          summary:
            res.action === 'created'
              ? `已为 ${res.slotKey} 创建专属 Bot「${res.bot.name} (@${res.bot.handle})」。`
              : res.action === 'restored'
                ? `已为 ${res.slotKey} 无损恢复专属 Bot「${res.bot.name} (@${res.bot.handle})」。`
                : `${res.slotKey} 已绑定专属 Bot「${res.bot.name} (@${res.bot.handle})」（幂等未重复创建）。`
        }
      }

      const batch = await accountBotService.provisionAllUnboundSecondaryBots(input.platform)
      return {
        ok: batch.ok,
        mode: 'all_unbound',
        created: batch.created,
        restored: batch.restored,
        existing: batch.existing,
        failed: batch.failed,
        summary: `批量补建完成：新创建 ${batch.created.length} 个、恢复 ${batch.restored.length} 个、已有 ${batch.existing.length} 个、失败 ${batch.failed.length} 个。`
      }
    }
  }

  const whoamiTool: RecruitingToolDefinition<z.infer<typeof whoamiInputSchema>> = {
    name: 'recruit_liepin_whoami',
    description: '只读查询当前猎聘登录账号与企业身份（自动执行人机互斥锁与单向 Cookie 同步）。',
    readOnly: true,
    inputSchema: whoamiInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input?.account,
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_liepin_whoami',
        (input ?? {}) as Record<string, unknown>,
        resolved,
        () => cliRunner.whoami()
      )
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const jobsTool: RecruitingToolDefinition<z.infer<typeof jobsInputSchema>> = {
    name: 'recruit_liepin_jobs',
    description: '只读拉取猎聘在招职位列表与已核账号/企业上下文（自动附带已配置的岗位提示词）。',
    readOnly: true,
    inputSchema: jobsInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input?.account,
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_liepin_jobs',
        (input ?? {}) as Record<string, unknown>,
        resolved,
        () => cliRunner.jobs()
      )
      if (result.ok && result.data) {
        const liveJobs = extractLivePlatformJobs('liepin', result.data)
        if (captureBatchStore) {
          for (const j of liveJobs) {
            captureBatchStore.rememberJobTitle('liepin', j.jobId, j.jobTitle)
          }
        }
        if (liveJobs.length > 0) {
          await jobPromptStore
            .reconcileLiveJobs('liepin', liveJobs, {
              accountId: resolved.accountId,
              accountLabel: resolved.label,
              accountName: resolved.accountName
            })
            .catch(() => undefined)
        }
        const enrichedData = await attachPromptsToLiepinJobsPayload(
          result.data,
          jobPromptStore,
          resolved.accountId
        ).catch(() => result.data)
        return formatAccountCliToolResult({ ...result, data: enrichedData }, resolved)
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const quotaTool: RecruitingToolDefinition<z.infer<typeof quotaInputSchema>> = {
    name: 'recruit_liepin_quota',
    description: '只读查询猎聘商业权益额度（开聊点、简历查看额度与在招职位数）。',
    readOnly: true,
    inputSchema: quotaInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input?.account,
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_liepin_quota',
        (input ?? {}) as Record<string, unknown>,
        resolved,
        () => cliRunner.quota()
      )
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const recommendTool: RecruitingToolDefinition<z.infer<typeof recommendInputSchema>> = {
    name: 'recruit_liepin_recommend',
    description:
      '按职位 ID 只读拉取一批猎聘推荐候选人（单账号串行节流，自动附带该岗位已配置的岗位提示词）。传 resume: true 时沿 SQLite 已保存游标自动续翻下一页，到达末页自动返回 exhausted: true 且不发网络请求。',
    readOnly: true,
    inputSchema: recommendInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId('liepin', 'recruit_liepin_recommend', { jobId: input.jobId, extraInput: input.extraInput })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input.account,
        jobId: input.jobId,
        jobTitle: extractJobTitleHint(input.extraInput),
        isWriteAction: false
      })
      const payload: Record<string, unknown> = { ...(input.extraInput ?? {}) }
      if (input.continuation) payload.continuation = input.continuation
      if (input.limit !== undefined) payload.limit = input.limit

      const activity = captureBatchStore?.beginSourcingActivity({
        platform: 'liepin',
        accountId: resolved.accountId,
        accountLabel: resolved.accountName || resolved.label,
        stage: 'browsing',
        label: '正在翻阅推荐名单',
        jobKey: input.jobId,
        jobTitle: extractJobTitleHint(input.extraInput),
        sourcingChannel: 'recommend'
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_liepin_recommend',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.recommend({
              jobId: input.jobId,
              ...(Object.keys(payload).length > 0 ? { input: payload } : {}),
              ...(input.resume === true ? { resume: true } : {})
            })
        )
        if (result.ok && result.data) {
          const enrichedData = await attachPromptToLiepinCandidatePayload(
            result.data,
            jobPromptStore,
            input.jobId,
            input.extraInput,
            resolved.accountId
          ).catch(() => result.data)
          const discoveredTitle = extractJobTitleHint(enrichedData) ?? extractJobTitleHint(result.data)
          captureBatchStore?.rememberSourcingChannelsFromPayload(
            'liepin',
            enrichedData,
            'recommend',
            { jobKey: input.jobId, jobTitle: discoveredTitle }
          )
          if (discoveredTitle) {
            captureBatchStore?.updateSourcingActivityMetadata({
              platform: 'liepin',
              jobKey: input.jobId,
              jobTitle: discoveredTitle
            })
          }
          return formatAccountCliToolResult({ ...result, data: enrichedData }, resolved)
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const searchTool: RecruitingToolDefinition<z.infer<typeof searchInputSchema>> = {
    name: 'recruit_liepin_search',
    description:
      '使用已核平台搜索载荷在猎聘只读检索候选人（单账号串行节流，自动附带该岗位已配置的岗位提示词）。首页检索 input 示例：{"keywords":"硬件工程师","curPage":0,"keysRelation":"","eduLevelTzCode":"040"}（注意字段名为 keywords 而非 keyword，curPage 固定 0）；逐页续翻推荐传相同筛选条件（不含 curPage/continuation）并加 resume: true，由 CLI 沿 SQLite 游标续翻下一页，末页自动返回 exhausted: true 且零网络。',
    readOnly: true,
    inputSchema: searchInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId('liepin', 'recruit_liepin_search', { jobId: input.jobId, input: input.input })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input.account,
        jobId: input.jobId,
        jobTitle: extractJobTitleHint(input.input),
        isWriteAction: false
      })
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: 'liepin',
        accountId: resolved.accountId,
        accountLabel: resolved.accountName || resolved.label,
        stage: 'searching',
        label: '正在检索候选人',
        jobKey: input.jobId,
        jobTitle: extractJobTitleHint(input.input),
        sourcingChannel: 'search'
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_liepin_search',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.search({
              jobId: input.jobId,
              input: input.input,
              ...(input.resume === true ? { resume: true } : {})
            })
        )
        if (result.ok && result.data) {
          const enrichedData = await attachPromptToLiepinCandidatePayload(
            result.data,
            jobPromptStore,
            input.jobId,
            input.input,
            resolved.accountId
          ).catch(() => result.data)
          const discoveredTitle = extractJobTitleHint(enrichedData) ?? extractJobTitleHint(result.data)
          captureBatchStore?.rememberSourcingChannelsFromPayload('liepin', enrichedData, 'search', {
            jobKey: input.jobId,
            jobTitle: discoveredTitle
          })
          if (discoveredTitle) {
            captureBatchStore?.updateSourcingActivityMetadata({
              platform: 'liepin',
              jobKey: input.jobId,
              jobTitle: discoveredTitle
            })
          }
          return formatAccountCliToolResult({ ...result, data: enrichedData }, resolved)
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const resumeTool: RecruitingToolDefinition<z.infer<typeof resumeInputSchema>> = {
    name: 'recruit_liepin_resume',
    description:
      '只读查看猎聘候选人在线简历详情（默认 execute=false 零网络预览；execute=true 受本地 view 预算上限控制，且要求工作区 authorization 含 resume 权限，未授权时返回 ACTION_AUTHORIZATION_REQUIRED，严禁擅自绕过）。成功拉取后自动 100% 无损归档至本地永久留痕人才库。',
    readOnly: true,
    inputSchema: resumeInputSchema,
    execute: async (input) => {
      const rawInp = input.input
      const badJobId = guardSyntheticJobId('liepin', 'recruit_liepin_resume', { input: rawInp })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input.account,
        jobId: typeof rawInp.jobId === 'string' ? rawInp.jobId : null,
        jobTitle: extractJobTitleHint(rawInp),
        candidateHints: [
          typeof rawInp.candidateRef === 'string' ? rawInp.candidateRef : null,
          typeof rawInp.uid === 'string' ? rawInp.uid : null
        ],
        isWriteAction: false
      })
      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: 'liepin',
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'capturing_resumes',
        label: '正在抓取简历',
        jobKey: typeof rawInp.jobId === 'string' ? rawInp.jobId : null,
        jobTitle: extractJobTitleHint(rawInp)
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_liepin_resume',
          input as unknown as Record<string, unknown>,
          resolved,
          () => cliRunner.resume({ input: input.input, execute: input.execute })
        )
        if (result.ok && result.data && talentPoolStore) {
          const rawCandidateRef =
            typeof rawInp.candidateRef === 'string' ? rawInp.candidateRef : null
          const cachedJob = captureBatchStore?.lookupCandidateJobContext('liepin', rawCandidateRef)
          const resolvedSourcingChannel =
            normalizeSourcingChannel(rawInp.sourcingChannel ?? rawInp.context ?? rawInp.source) ??
            captureBatchStore?.lookupSourcingChannel('liepin', rawCandidateRef) ??
            null
          const resolvedJobId =
            (typeof rawInp.jobId === 'string' ? rawInp.jobId : null) ?? cachedJob?.jobKey ?? null
          const resolvedJobTitle = extractJobTitleHint(rawInp) ?? cachedJob?.jobTitle ?? null
          const archived = await talentPoolStore
            .archiveOriginalResumeFromPayload(result.data, {
              platform: 'liepin',
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              candidateRef: rawCandidateRef,
              requestId: typeof rawInp.requestId === 'string' ? rawInp.requestId : null,
              jobId: resolvedJobId,
              sourcingChannel: resolvedSourcingChannel
            })
            .catch(() => null)
          if (archived && captureBatchStore) {
            const finalChannel =
              resolvedSourcingChannel ??
              captureBatchStore.lookupSourcingChannel('liepin', archived.uid, rawCandidateRef)
            if (finalChannel || resolvedJobId || resolvedJobTitle) {
              captureBatchStore.rememberCandidateContext('liepin', archived.uid, {
                sourcingChannel: finalChannel,
                jobKey: archived.jobId ?? resolvedJobId,
                jobTitle: resolvedJobTitle
              })
            }
            // Pillar 1 North-Star Entry Gate: un-greeted recommend/search online resumes are archived
            // silently in TalentPoolStore and promoted to foreground CaptureBatchStore only on greet, IM, or attachment download.
            if (finalChannel === 'im') {
              await captureBatchStore
                .recordResumeCapture({
                  platform: 'liepin',
                  accountId: resolved.accountId,
                  accountLabel: displayLabel,
                  uid: archived.uid,
                  capturedAt: archived.archivedAt,
                  jobKey: archived.jobId ?? resolvedJobId,
                  jobTitle: resolvedJobTitle,
                  sourcingChannel: finalChannel,
                  hasArchivedOriginalResume: true
                })
                .catch(() => undefined)
            }
          }
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const attachmentsTool: RecruitingToolDefinition<z.infer<typeof attachmentsInputSchema>> = {
    name: 'recruit_liepin_attachments',
    description:
      '只读查看猎聘候选人会话附件元数据快照（底层命令 recruit-liepin attachments，严格只读、绝不扣点索要附件），并可按需下载已收到的本人原件（download）核验 SHA-256。',
    readOnly: true,
    inputSchema: attachmentsInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input.account,
        candidateHints: [input.candidateRef],
        isWriteAction: false
      })
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: 'liepin',
        accountId: resolved.accountId,
        accountLabel: resolved.accountName || resolved.label,
        stage: 'checking_attachments',
        label: '正在核验原件附件'
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_liepin_attachments',
          input as unknown as Record<string, unknown>,
          resolved,
          async () => {
            const infoRes = await cliRunner.attachments({
              candidateRef: input.candidateRef,
              attachmentMessageId: input.attachmentMessageId
            })
            if (!infoRes.ok || !input.downloadInput) {
              return infoRes
            }
            return cliRunner.download({
              input: input.downloadInput,
              execute: input.executeDownload
            })
          }
        )
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const saveReviewTool: RecruitingToolDefinition<
    z.infer<typeof saveReviewInputSchema>,
    SaveReviewToolResult
  > = {
    name: 'recruit_round_save_review',
    description:
      '将结构化 AI 初筛结果经 Zod Schema 校验、原文 sourceQuote 逐字溯源及缺项防幻觉校验后落盘至 .workbench/rounds/<roundId>/review-candidates.json。默认 mergeMode="merge" 按 uid 增量合并进同 roundId（不覆盖同轮已保存候选人，并保留已核原件、历史站内沟通补证与推送状态）；每次调用最多落盘 5 位候选人（建议 3–5 人/批分批保存），严禁一次性塞入 10–20 人导致模型输出 token 截断；优先只落盘已调用 recruit_channel_resume 读取完整在线简历全文或已下载本人附件原件的候选人。支持可选 communicationConfirmations（站内沟通补充确认，每条必填 topic/label/conclusion/candidateQuote 候选人原话摘录，严禁脑补、严禁写手机号/邮箱/微信号）与 handoffProfile（在职/薪资/到岗/意向地/标签）。attachment 与 pushState 可省略，后端自动挂载本地已拉取的 100% 完整原始在线简历、已核本人原件与真实推送状态并永久写入留痕人才库。',
    readOnly: false,
    inputSchema: saveReviewInputSchema,
    execute: async (input) => {
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        stage: 'saving_review',
        label: '正在保存初筛评审',
        jobKey: input.jobContext.key,
        jobTitle: input.jobContext.title,
        roundId: input.roundId
      })
      try {
        const mergeMode = input.mergeMode ?? 'merge'
        const existingRound = await configStore.readRoundIfExists(input.roundId)
        let resolvedReviewAccountId: string | undefined
        if (input.account) {
          const resolvedAcc = await resolveToolAccount({
            platform: input.platform,
            account: input.account,
            jobId: input.jobContext.key,
            jobTitle: input.jobContext.title,
            isWriteAction: false
          }).catch(() => null)
          resolvedReviewAccountId = resolvedAcc?.accountId
        } else {
          const activeBinding = resolveAmbientAccountBinding()
          if (activeBinding && activeBinding.platform === input.platform) {
            resolvedReviewAccountId = activeBinding.accountId
          }
        }

        const incomingCandidates = talentPoolStore
          ? await talentPoolStore.enrichRoundCandidates(input.candidates, {
              includeGroundingFallback: true,
              platform: input.platform,
              accountId: resolvedReviewAccountId,
              canonicalizeUid: true
            })
          : input.candidates
        const channelEnrichedIncoming = incomingCandidates.map((cand) => {
          const resolvedChannel =
            normalizeSourcingChannel(cand.sourcingChannel) ??
            captureBatchStore?.lookupSourcingChannel(input.platform, cand.uid) ??
            inferSourcingChannelFromIdentifier(input.roundId) ??
            undefined
          return resolvedChannel ? { ...cand, sourcingChannel: resolvedChannel } : cand
        })

        const grounding = enforceRoundGrounding(
          channelEnrichedIncoming,
          input.jobContext.requirements ?? existingRound?.jobContext.requirements ?? '',
          existingRound
        )

        // Deduplicate within the incoming batch (last entry wins while preserving batch order)
        const batchByUid = new Map<string, ReviewCandidate>()
        const batchUidOrder: string[] = []
        for (const cand of grounding.candidates) {
          if (!batchByUid.has(cand.uid)) {
            batchUidOrder.push(cand.uid)
          }
          batchByUid.set(cand.uid, cand)
        }
        const dedupedBatch = batchUidOrder.map((uid) => batchByUid.get(uid)!)

        // Item #764 P0-3 #3: Forbid contradictory review saves (`greeted=true` or `score>=75` marked `decision="reject"`)
        const existingByUid = new Map<string, ReviewCandidate>()
        if (existingRound) {
          for (const ex of existingRound.candidates) {
            existingByUid.set(ex.uid, ex)
          }
        }
        const consistencyCheckItems = await Promise.all(
          dedupedBatch.map(async (cand) => {
            let isGreeted = Boolean(
              (cand as unknown as Record<string, unknown>).greeted === true ||
                (existingByUid.get(cand.uid) as unknown as Record<string, unknown> | undefined)
                  ?.greeted === true
            )
            if (!isGreeted && cand.decision === 'reject' && talentPoolStore) {
              const poolDetail = await talentPoolStore
                .getTalentPoolCandidate(cand.uid, input.platform, resolvedReviewAccountId)
                .catch(() => null)
              if (poolDetail?.profile?.greeted === true) {
                isGreeted = true
              }
            }
            return {
              uid: cand.uid,
              name: cand.name,
              decision: cand.decision,
              score: cand.score,
              greeted: isGreeted
            }
          })
        )
        const decisionContradictions = findReviewDecisionContradictions(consistencyCheckItems)
        if (decisionContradictions.length > 0) {
          throw new PreExecuteGuardBlockedError({
            allowed: false,
            code: REVIEW_DECISION_CONTRADICTION_CODE,
            reason: `落盘决策自相矛盾（${REVIEW_DECISION_CONTRADICTION_CODE}）：${decisionContradictions
              .map((c) => c.reason)
              .join('；')}。禁止将已打招呼（greeted=true）或高评分（score>=75）候选人标为 decision="reject"，请修正为 recommend/review（或核实低分与未打招呼状态）后重新落盘。`,
            remediation:
              '请将高分（>=75）或已打招呼候选人的 decision 更正为 recommend 或 review 后重试 recruit_round_save_review。',
            acquiredLock: false,
            platform: input.platform
          })
        }

        const {
          jobPromptKey: _ignoredKey,
          jobPromptVersion: _ignoredVer,
          jobPromptUpdatedAt: _ignoredAt,
          jobPromptCalibrationStatus: _ignoredStatus,
          ...baseJobContext
        } = input.jobContext
        void _ignoredKey
        void _ignoredVer
        void _ignoredAt
        void _ignoredStatus
        const auditedJobContext = baseJobContext

        // Item #573 R4 P0-3: Strict distinction between:
        // (1) Pure legacy whole-round single-job call (ALL candidates omit jobTitle, jobKey, and jobTitleSource), vs
        // (2) Mixed / explicit per-candidate attribution input (ANY candidate carries jobTitle, jobKey, or jobTitleSource).
        // In mixed/keyed mode, omitted jobTitle is treated identically to `null` (`unattributed`) and foreign jobKeys
        // NEVER receive the round's jobTitle + `'candidate'` trust stamp.
        const candHasExplicitJobTitle = (c: ReviewCandidate): boolean =>
          Object.prototype.hasOwnProperty.call(c, 'jobTitle') && c.jobTitle !== undefined
        const candHasExplicitJobKey = (c: ReviewCandidate): boolean =>
          Object.prototype.hasOwnProperty.call(c, 'jobKey') && c.jobKey !== undefined
        const candHasExplicitJobSource = (c: ReviewCandidate): boolean =>
          Object.prototype.hasOwnProperty.call(c, 'jobTitleSource') && c.jobTitleSource !== undefined

        const batchHasExplicitCandidateJob = dedupedBatch.some(
          (c) =>
            candHasExplicitJobTitle(c) || candHasExplicitJobKey(c) || candHasExplicitJobSource(c)
        )
        const cleanRoundTitle =
          typeof auditedJobContext.title === 'string' ? auditedJobContext.title.trim() : ''
        const cleanRoundKey =
          typeof auditedJobContext.key === 'string' && auditedJobContext.key.trim()
            ? auditedJobContext.key.trim()
            : null
        const normRoundTitle = normalizeCalibrationTitle(cleanRoundTitle)
        const parsedRoundKey = parseCalibrationJobKey(cleanRoundKey)

        const isCandidateKeyCompatibleWithRound = (ownKey: string): boolean => {
          if (!cleanRoundKey || !parsedRoundKey) return false
          const parsedOwn = parseCalibrationJobKey(ownKey)
          if (!parsedOwn) return false
          if (parsedOwn.platform && parsedRoundKey.platform && parsedOwn.platform !== parsedRoundKey.platform) {
            return false
          }
          if (
            parsedOwn.accountId &&
            parsedRoundKey.accountId &&
            normalizeAccountScopeId(parsedOwn.accountId) !==
              normalizeAccountScopeId(parsedRoundKey.accountId)
          ) {
            return false
          }
          const roundAcc = normalizeOptionalAccountId(resolvedReviewAccountId)
          if (
            parsedOwn.accountId &&
            roundAcc &&
            normalizeAccountScopeId(parsedOwn.accountId) !== normalizeAccountScopeId(roundAcc)
          ) {
            return false
          }
          if (
            parsedRoundKey.comparableRealJobId &&
            isComparableRealJobIdConflict({
              targetRealJobId: parsedRoundKey.comparableRealJobId,
              targetPlatform: parsedRoundKey.platform ?? input.platform,
              sampleJobKey: ownKey,
              samplePlatform: parsedOwn.platform ?? input.platform
            })
          ) {
            return false
          }
          if (
            parsedOwn.comparableRealJobId &&
            !parsedRoundKey.comparableRealJobId &&
            !parsedRoundKey.isUnifiedAll
          ) {
            return false
          }
          if (
            parsedOwn.isSyntheticTitleKey &&
            cleanRoundTitle &&
            !doesSyntheticTitleKeyMatchTitle(parsedOwn, cleanRoundTitle)
          ) {
            return false
          }
          return true
        }

        const attributedBatch: ReviewCandidate[] = await Promise.all(
          dedupedBatch.map(async (cand): Promise<ReviewCandidate> => {
            const hasOwnTitle = candHasExplicitJobTitle(cand)
            const hasOwnKey = candHasExplicitJobKey(cand)
            const isExplicitUntrusted =
              cand.jobTitleSource === 'batch_inferred' || cand.jobTitleSource === 'unattributed'
            const tryRebind = async (curKey: string | null, curTitle: string | null) => {
              if (!isPlaceholderJobKey(curKey) && curTitle) return null
              const rb = await resolveInboxCandidateRealJob({
                platform: input.platform, accountId: resolvedReviewAccountId, uid: cand.uid,
                explicitJobKey: curKey, explicitJobTitle: curTitle,
                inboxReconcileStore, captureBatchStore, talentPoolStore, jobPromptStore
              })
              return rb.attributed && (rb.jobKey || rb.jobTitle)
                ? { ...cand, jobTitle: rb.jobTitle, jobKey: rb.jobKey, jobTitleSource: 'candidate' as const }
                : null
            }
            if (isExplicitUntrusted) return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
            if (hasOwnTitle) {
              const cleanOwnTitle = typeof cand.jobTitle === 'string' ? cand.jobTitle.trim() : ''
              if (!cleanOwnTitle) return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
              const matchesRoundTitle = Boolean(normRoundTitle) && normalizeCalibrationTitle(cleanOwnTitle) === normRoundTitle
              const cleanOwnKey =
                hasOwnKey && typeof cand.jobKey === 'string' && cand.jobKey.trim()
                  ? cand.jobKey.trim()
                  : hasOwnKey && cand.jobKey === null ? null : matchesRoundTitle ? cleanRoundKey : null
              if (isPlaceholderJobKey(cleanOwnKey)) {
                const rb = await tryRebind(cleanOwnKey, cleanOwnTitle)
                if (rb) return rb
              }
              return { ...cand, jobTitle: cleanOwnTitle, jobKey: cleanOwnKey, jobTitleSource: 'candidate' as const }
            }
            if (hasOwnKey) {
              const rawOwnKey = typeof cand.jobKey === 'string' ? cand.jobKey.trim() : ''
              if (isPlaceholderJobKey(rawOwnKey)) {
                const rb = await tryRebind(rawOwnKey, null)
                if (rb) return rb
              }
              if (!rawOwnKey || !isCandidateKeyCompatibleWithRound(rawOwnKey)) {
                return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
              }
              return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
            }
            if (batchHasExplicitCandidateJob) return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
            if (isPlaceholderJobKey(cleanRoundKey)) {
              const rb = await tryRebind(cleanRoundKey, cleanRoundTitle || null)
              if (rb) return rb
            }
            if (!cleanRoundTitle) return { ...cand, jobTitle: null, jobKey: null, jobTitleSource: 'unattributed' as const }
            return { ...cand, jobTitle: cleanRoundTitle, jobKey: cleanRoundKey, jobTitleSource: 'candidate' as const }
          })
        )

        const uniqueAuditPrompt = await resolveUniqueSaveReviewAuditPrompt({
          platform: input.platform, accountId: resolvedReviewAccountId,
          jobKey: baseJobContext.key, jobTitle: baseJobContext.title, candidates: attributedBatch,
          jobPromptStore, resolveJobTitleForId: makeGateJobTitleResolver(input.platform, resolvedReviewAccountId ?? 'default')
        })
        const finalAuditedJobContext = buildAuditedSaveReviewJobContext({
          baseJobContext, uniqueAuditPrompt, mergeMode, existingRound
        })

        let finalMergedCandidates: ReviewCandidate[]
        if (existingRound && mergeMode !== 'replace') {
          const incomingUidSet = new Set(batchUidOrder)
          const preservedExisting = existingRound.candidates.filter(
            (cand) => !incomingUidSet.has(cand.uid)
          )
          finalMergedCandidates = [...preservedExisting, ...attributedBatch]
        } else {
          finalMergedCandidates = attributedBatch
        }

        const roundFile: ReviewRoundFile = reviewRoundFileSchema.parse({
          schemaVersion: 1,
          platform: input.platform,
          roundId: input.roundId,
          jobContext: finalAuditedJobContext,
          updatedAt: new Date().toISOString(),
          candidates: finalMergedCandidates
        })

        const saved = await configStore.writeRound(roundFile)
        let enrichedSavedCandidates: ReviewCandidate[] | null = null
        if (talentPoolStore) {
          enrichedSavedCandidates = await talentPoolStore
            .recordRoundEvaluations(saved)
            .catch(() => null)
        }
        if (captureBatchStore) {
          const enrichedByUid = new Map((enrichedSavedCandidates ?? []).map((c) => [c.uid, c]))
          const batchMembers = attributedBatch.map((c) => enrichedByUid.get(c.uid) ?? c)
          await captureBatchStore
            .recordReviewBatch({
              platform: saved.platform,
              roundId: saved.roundId,
              jobKey: saved.jobContext.key,
              jobTitle: saved.jobContext.title,
              ...(resolvedReviewAccountId ? { accountId: resolvedReviewAccountId } : {}),
              candidates: batchMembers,
              capturedAt: saved.updatedAt
            })
            .catch(() => undefined)
        }
        const autoPushResults: AutoPushAttemptResult[] = []
        if (autoZhiyuPushService) {
          const invokeOpts = ambientInvokeToolOptions.getStore()
          const enrichedByUid = new Map((enrichedSavedCandidates ?? []).map((c) => [c.uid, c]))
          for (const batchCand of dedupedBatch) {
            const effectiveCand = enrichedByUid.get(batchCand.uid) ?? batchCand
            if (effectiveCand.decision !== 'recommend') continue
            const hasVerifiedAtt =
              effectiveCand.attachment.kind === 'original_attachment' &&
              effectiveCand.attachment.verified === true
            if (!hasVerifiedAtt) continue
            const pushRes = await autoZhiyuPushService
              .maybeAutoPushCandidate({
                platform: saved.platform,
                uid: effectiveCand.uid,
                accountId: effectiveCand.accountId ?? resolvedReviewAccountId ?? null,
                accountLabel: effectiveCand.accountLabel ?? null,
                jobKey: effectiveCand.jobKey ?? saved.jobContext.key ?? null,
                jobTitle: effectiveCand.jobTitle ?? saved.jobContext.title ?? null,
                roundId: saved.roundId,
                trigger: 'review_saved',
                sessionId: invokeOpts?.sessionId ?? null,
                forbiddenSession: invokeOpts?.forbiddenAutoPushSession
              })
              .catch(() => null)
            if (pushRes && (pushRes.attempted || pushRes.doNotCallZhiyuPushAgain)) {
              autoPushResults.push(pushRes)
            }
          }
        }
        const hardRedlineWarnings = await collectSaveReviewHardRedlineWarnings({
          platform: saved.platform,
          accountId: resolvedReviewAccountId ?? null,
          candidates: dedupedBatch,
          matchedPrompt: uniqueAuditPrompt,
          talentPoolStore
        })
        return {
          ok: true,
          roundId: saved.roundId,
          filePath: configStore.getRoundFilePath(saved.roundId),
          mergeMode,
          batchSavedCount: dedupedBatch.length,
          totalRoundCandidateCount: saved.candidates.length,
          batchCandidates: dedupedBatch.map((c) => ({
            uid: c.uid,
            name: c.name,
            decision: c.decision,
            score: c.score
          })),
          round: saved,
          grounding: {
            totalQuotesChecked: grounding.totalQuotesChecked,
            totalQuotesMatched: grounding.totalQuotesMatched,
            totalStrippedQuotes: grounding.totalStrippedQuotes,
            ...(grounding.totalStrippedCommunicationConfirmations > 0
              ? {
                  totalStrippedCommunicationConfirmations:
                    grounding.totalStrippedCommunicationConfirmations
                }
              : {}),
            downgradedUids: grounding.downgradedUids
          },
          ...(autoPushResults.length > 0 ? { autoPushResults } : {}),
          ...(hardRedlineWarnings.length > 0 ? { hardRedlineWarnings } : {}),
          ...(() => {
            const prog = recordRoundEvent(
              input.platform,
              resolvedReviewAccountId ?? 'default',
              { kind: 'review_saved', count: input.candidates.length }
            )
            return { roundProgress: prog, progressBanner: prog.progressBanner }
          })()
        }
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const jobPromptGetTool: RecruitingToolDefinition<
    z.infer<typeof jobPromptGetInputSchema>,
    JobPromptGetToolResult
  > = {
    name: 'recruit_job_prompt_get',
    description:
      '本地零网络读取 HR 在「JD 画像校准台」中配置的岗位主画像与对应平台极简检索词（自动装配「通用核心主画像 + 目标平台补充检索词」，并携带 calibrationStatus/version；不触发招聘平台网络请求、不占用渠道互斥锁）。',
    readOnly: true,
    inputSchema: jobPromptGetInputSchema,
    execute: async (input) => {
      const activeBinding = resolveAmbientAccountBinding()
      let effectivePlatform: JobPromptPlatform | undefined = input.platform
      let resolvedAccountId: string | undefined

      if (activeBinding) {
        const targetPlatform: PlatformId =
          input.platform && input.platform !== 'all' ? input.platform : activeBinding.platform
        const resolvedAcc = await resolveToolAccount({
          platform: targetPlatform,
          account: input.account,
          jobId: input.jobId,
          jobTitle: input.jobTitle,
          isWriteAction: false
        })
        effectivePlatform = targetPlatform
        resolvedAccountId = resolvedAcc.accountId
      } else if (input.account && input.platform && input.platform !== 'all') {
        const resolvedAcc = await resolveToolAccount({
          platform: input.platform,
          account: input.account,
          jobId: input.jobId,
          jobTitle: input.jobTitle,
          isWriteAction: false
        })
        resolvedAccountId = resolvedAcc.accountId
      }

      const allItems = await jobPromptStore.list(effectivePlatform, resolvedAccountId)
      const configuredItems = allItems
        .filter((item) => {
          if (item.prompt.trim().length === 0) return false
          if (resolvedAccountId && item.platform !== 'all') {
            return (item.accountId?.trim() || 'default') === resolvedAccountId
          }
          return true
        })
        .map((item) => assembleJobPromptForPlatform(item, effectivePlatform))

      if (input.jobId || input.jobTitle) {
        const resolved = await jobPromptStore.resolveForJob({
          platform: effectivePlatform,
          jobId: input.jobId,
          jobTitle: input.jobTitle,
          accountId: resolvedAccountId
        })
        const singleItems = input.includeAll === true ? configuredItems : []
        const missingAlert = !resolved.hasPrompt
          ? buildJobPromptMissingHighRiskAlert(
              effectivePlatform ?? 'all',
              input.jobId,
              input.jobTitle
            )
          : null
        return {
          ok: true,
          hasPrompt: resolved.hasPrompt,
          matched: resolved.matched,
          items: singleItems,
          count: input.includeAll === true ? singleItems.length : resolved.matched ? 1 : 0,
          totalConfiguredCount: configuredItems.length,
          ...(missingAlert
            ? {
                warningCode: JOB_PROMPT_MISSING_HIGH_RISK_CODE,
                jobPromptMissingAlert: missingAlert
              }
            : {}),
          ...(!resolved.matched && input.includeAll !== true && configuredItems.length > 0
            ? {
                availableJobs: configuredItems.map((j) => ({
                  jobKey: j.jobKey,
                  jobId: j.jobId ?? '',
                  jobTitle: j.jobTitle,
                  platform: j.platform,
                  ...(j.accountId ? { accountId: j.accountId } : {}),
                  ...(typeof j.version === 'number' && Number.isFinite(j.version)
                    ? { version: Math.trunc(j.version) }
                    : {}),
                  ...(j.calibrationStatus ? { calibrationStatus: j.calibrationStatus } : {})
                }))
              }
            : {}),
          ...(effectivePlatform ? { effectivePlatform } : {}),
          ...(resolvedAccountId ? { resolvedAccountId } : {})
        }
      }
      const emptyAllAlert =
        configuredItems.length === 0
          ? buildJobPromptMissingHighRiskAlert(effectivePlatform ?? 'all', null, null)
          : null
      const totalPromptChars = configuredItems.reduce((sum, item) => sum + item.prompt.length, 0)
      const useCompactDirectory =
        input.includeFullPrompts !== true && input.includeAll !== true && totalPromptChars > 1_800
      const directoryItems = useCompactDirectory
        ? configuredItems.slice(0, 20).map((item) => projectCompactJobPromptDirectoryItem(item))
        : configuredItems
      return {
        ok: true,
        hasPrompt: configuredItems.length > 0,
        matched: null,
        items: directoryItems,
        count: directoryItems.length,
        totalConfiguredCount: configuredItems.length,
        ...(emptyAllAlert
          ? {
              warningCode: JOB_PROMPT_MISSING_HIGH_RISK_CODE,
              jobPromptMissingAlert: emptyAllAlert
            }
          : {}),
        ...(effectivePlatform ? { effectivePlatform } : {}),
        ...(resolvedAccountId ? { resolvedAccountId } : {})
      }
    }
  }

  const liepinCursorsTool: RecruitingToolDefinition<z.infer<typeof liepinCursorsInputSchema>> = {
    name: 'recruit_liepin_cursors',
    description:
      '本地零网络查询或重置猎聘 SQLite 断点续翻游标进度（不发网络请求、不占用猎聘渠道互斥锁）。默认返回所有岗位与渠道的已翻页数、累计见人数与是否末页；传 jobId/channel 可筛选，传 reset: true 可重置对应游标。',
    readOnly: true,
    inputSchema: liepinCursorsInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: 'liepin',
        account: input.account,
        jobId: input.jobId,
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_liepin_cursors',
        input as unknown as Record<string, unknown>,
        resolved,
        () =>
          cliRunner.ledgerCursors({
            jobId: input.jobId,
            channel: input.channel,
            reset: input.reset
          })
      )
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelWhoamiTool: RecruitingToolDefinition<z.infer<typeof channelWhoamiInputSchema>> = {
    name: 'recruit_channel_whoami',
    description:
      '跨平台只读核验当前登录账号与企业身份（支持 liepin / boss / zhilian / 51job，支持可选 account 参数指定账号槽位，自动执行账号级互斥锁与单向 Cookie 同步）。',
    readOnly: true,
    inputSchema: channelWhoamiInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        isWriteAction: false
      })
      if (input.forceFresh !== true) {
        const preCached = coordinator.getFreshWhoamiCache(resolved.slotKey)
        if (preCached) {
          return formatAccountCliToolResult(preCached, resolved)
        }
      }
      const { result } = await runForResolvedAccount(
        'recruit_channel_whoami',
        input as unknown as Record<string, unknown>,
        resolved,
        async () => {
          if (input.forceFresh !== true) {
            const cached = coordinator.getFreshWhoamiCache(resolved.slotKey)
            if (cached) return cached
          }
          const live = await cliRunner.channelWhoami(input.platform)
          coordinator.recordFreshWhoamiResult(resolved.slotKey, live)
          return live
        }
      )
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelJobsTool: RecruitingToolDefinition<z.infer<typeof channelJobsInputSchema>> = {
    name: 'recruit_channel_jobs',
    description:
      '跨平台只读拉取在招职位列表（支持 liepin / boss / zhilian / 51job，支持可选 account 参数指定账号），按账号独立同步在招/下架状态并附带该账号专属「岗位提示词」；传 jobId + includeDescription: true 时仅单岗只读拉取完整在招 JD 正文（<=4KB，严禁无 jobId 批量扫全岗）。',
    readOnly: true,
    inputSchema: channelJobsInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_jobs', { jobId: input.jobId })
      if (badJobId) return badJobId
      if (input.includeDescription === true) {
        const cleanJobId = input.jobId?.trim() || ''
        if (!cleanJobId) {
          const msg =
            '参数拦截（JOB_ID_REQUIRED_FOR_DESCRIPTION）：传 includeDescription: true 时必须同时提供单个在招岗位 jobId，严禁批量拉取全部在招岗位 JD 正文以防触发平台风控。'
          return formatCliToolResult({
            ok: false,
            exitCode: 2,
            category: 'business_error',
            data: null,
            errorCode: JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE,
            errorMessage: msg,
            rawStdout: '',
            rawStderr: msg,
            signal: {
              exitCode: 2,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE,
              chineseReason: msg
            },
            durationMs: 0
          })
        }
        const resolved = await resolveToolAccount({
          platform: input.platform,
          account: input.account,
          jobId: cleanJobId,
          isWriteAction: false
        })
        const startedAt = Date.now()
        const jdSvc =
          deps.liveJobDescriptionService ??
          new LiveJobDescriptionService({
            configStore,
            cliRunner,
            coordinator,
            jobPromptStore
          })
        const jd = await jdSvc.getSingleJobDescription({
          platform: input.platform,
          accountId: resolved.accountId,
          jobId: cleanJobId,
          refresh: input.refreshDescription === true,
          slot: resolved.slot
        })
        const existingPrompt = await jobPromptStore
          .resolveForJob({
            platform: input.platform,
            accountId: resolved.accountId,
            jobId: cleanJobId,
            jobTitle: jd.title ?? undefined
          })
          .catch(() => ({ hasPrompt: false, matched: null }))
        const compactPayload = buildCompactSingleJobDescriptionPayload(jd, {
          hasPrompt: existingPrompt.hasPrompt,
          jobKey: existingPrompt.matched?.jobKey ?? null,
          calibrationStatus: existingPrompt.matched?.calibrationStatus ?? null,
          version: existingPrompt.matched?.version ?? null,
          promptCharCount: existingPrompt.matched?.prompt?.length ?? 0,
          updatedAt: existingPrompt.matched?.updatedAt ?? null
        })
        return formatAccountCliToolResult(
          {
            ok: true,
            exitCode: 0,
            category: 'success',
            data: compactPayload,
            errorCode: null,
            errorMessage: null,
            rawStdout: '',
            rawStderr: '',
            signal: {
              exitCode: 0,
              category: 'success',
              kind: 'none',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: 'OK',
              chineseReason: ''
            },
            durationMs: Math.max(0, Date.now() - startedAt)
          },
          resolved
        )
      }
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        isWriteAction: false
      })
      const effectiveZhilianStates =
        input.platform === 'zhilian' ? (input.states?.trim() || 'RELEASED') : input.states
      const isZhilianNonReleasedOrPaged =
        input.platform === 'zhilian' &&
        (effectiveZhilianStates?.trim().toUpperCase() !== 'RELEASED' ||
          (input.page !== undefined && input.page > 1))
      const { result } = await runForResolvedAccount(
        'recruit_channel_jobs',
        input as unknown as Record<string, unknown>,
        resolved,
        () =>
          cliRunner.channelJobs(input.platform, {
            page: input.page,
            states: effectiveZhilianStates
          })
      )
      if (result.ok && result.data) {
        const liveJobs = extractLivePlatformJobs(input.platform, result.data)
        const liveJobAliasGroups = liveJobs.map((j) => ({
          jobId: j.jobId,
          encryptJobId: j.encryptJobId,
          aliasJobIds: j.aliasJobIds,
          jobTitle: j.jobTitle
        }))
        if (liveJobs.length > 0 && !isZhilianNonReleasedOrPaged) {
          if (captureBatchStore) {
            for (const j of liveJobs) {
              captureBatchStore.rememberJobTitle(input.platform, j.jobId, j.jobTitle)
              for (const aliasId of j.aliasJobIds ?? []) {
                captureBatchStore.rememberJobTitle(input.platform, aliasId, j.jobTitle)
              }
            }
          }
          roundProgressTracker.registerJobAliases(
            input.platform,
            resolved.accountId,
            liveJobAliasGroups,
            { replaceSlotSnapshot: !(input.platform === 'zhilian' && liveJobs.length >= 20) }
          )
          await jobRotationStore
            .registerJobAliases(input.platform, resolved.accountId, liveJobAliasGroups, {
              replaceSlotSnapshot: !(input.platform === 'zhilian' && liveJobs.length >= 20)
            })
            .catch(() => undefined)
          await jobPromptStore
            .reconcileLiveJobs(input.platform, liveJobs, {
              accountId: resolved.accountId,
              accountLabel: resolved.label,
              accountName: resolved.accountName,
              skipOfflineReconcile: input.platform === 'zhilian' && liveJobs.length >= 20
            })
            .catch(() => undefined)
        } else if (liveJobAliasGroups.length > 0) {
          roundProgressTracker.registerJobAliases(
            input.platform,
            resolved.accountId,
            liveJobAliasGroups
          )
          await jobRotationStore
            .registerJobAliases(input.platform, resolved.accountId, liveJobAliasGroups)
            .catch(() => undefined)
        }
        const optionalRoleKeyMap =
          input.platform === 'zhilian' && resolved.slot.workspaceDir
            ? await loadOptionalZhilianJobRoleKeyMap(resolved.slot.workspaceDir).catch(
                () => new Map<string, string>()
              )
            : undefined
        const enrichedData = await attachPromptsToPlatformJobsPayload(
          input.platform,
          result.data,
          jobPromptStore,
          resolved.accountId,
          optionalRoleKeyMap
        ).catch(() => result.data)
        const rotationQueue =
          liveJobs.length > 1
            ? jobRotationStore.getRotationQueueSync(
                input.platform,
                resolved.accountId,
                liveJobs
                  .filter((j): j is typeof j & { jobId: string } => typeof j.jobId === 'string' && j.jobId.trim().length > 0)
                  .map((j) => ({
                    jobId: j.jobId,
                    encryptJobId: j.encryptJobId,
                    aliasJobIds: j.aliasJobIds,
                    jobTitle: j.jobTitle
                  }))
              )
            : []
        const rotationHint = formatJobRotationHintLine(rotationQueue)
        const enrichedObj = asPlainObject(enrichedData)
        const finalJobsData =
          enrichedObj && rotationQueue.length > 1
            ? {
                ...enrichedObj,
                jobRotationQueue: rotationQueue,
                ...(rotationHint ? { jobRotationHint: rotationHint } : {})
              }
            : enrichedData
        return formatAccountCliToolResult({ ...result, data: finalJobsData }, resolved)
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelQuotaTool: RecruitingToolDefinition<z.infer<typeof channelQuotaInputSchema>> = {
    name: 'recruit_channel_quota',
    description:
      '跨平台只读查询商业权益额度（支持 liepin / boss / zhilian / 51job，支持可选 account 参数，51job 可选传 candidateRef 核验单人权益）。',
    readOnly: true,
    inputSchema: channelQuotaInputSchema,
    execute: async (input) => {
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        candidateHints: [input.candidateRef],
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_channel_quota',
        input as unknown as Record<string, unknown>,
        resolved,
        () =>
          cliRunner.channelQuota(input.platform, {
            candidateRef: input.candidateRef
          })
      )
      if (result.ok) {
        coordinator.recordQuotaSummary(resolved.slotKey, result)
        if (input.platform === 'boss' && result.data) {
          const updatedSummary = coordinator.getStatus(resolved.slotKey).quotaSummary
          const channels = extractBossQuotaChannels(result.data)
          const commRem = updatedSummary?.communicationRemaining ?? channels.communicationRemaining
          const searchRem = updatedSummary?.searchChatRemaining ?? channels.searchChatRemaining
          const policyCheck = await coordinator.inspectBossSlotPaidSearchPolicy(resolved.slotKey)
          const accountLabel = resolved.accountName || resolved.label
          const bossSearchChatSummary: BossSearchChatSummary = {
            accountId: resolved.accountId,
            accountLabel,
            communicationRemaining: commRem,
            searchChatCardsRemaining: searchRem,
            authorized: policyCheck.authorized,
            policyMode: policyCheck.policyMode,
            summaryZh:
              typeof searchRem === 'number'
                ? `沟通余 ${commRem ?? '-'} / 搜索畅聊卡 ${searchRem} 张（搜索池付费授权：${policyCheck.authorized ? (policyCheck.policyMode === 'user-target-unlimited' ? '已授权不限单轮上限' : `已授权单轮上限 ${policyCheck.paidSearchMaxCardsPerRound} 张`) : '默认锁定'}）`
                : `沟通余 ${commRem ?? '-'} / 搜索畅聊卡余量暂不可读（搜索池付费授权：${policyCheck.authorized ? '已授权' : '默认锁定'}）`
          }
          const baseObj = asPlainObject(result.data) ?? {}
          return formatAccountCliToolResult(
            {
              ...result,
              data: {
                ...baseObj,
                bossSearchChatSummary
              }
            },
            resolved
          )
        }
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelRecommendTool: RecruitingToolDefinition<
    z.infer<typeof channelRecommendInputSchema>
  > = {
    name: 'recruit_channel_recommend',
    description:
      '跨平台只读拉取岗位推荐候选人（支持 liepin / boss / zhilian / 51job 与可选 account 参数；自动附带岗位提示词并显式返回标准化 candidateRef/uid/platform 字段）。传 resume: true 时沿本地游标续翻下一页，末页返回 exhausted: true 且不发网络请求。',
    readOnly: true,
    inputSchema: channelRecommendInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_recommend', { jobId: input.jobId, input: input.input, extraInput: input.extraInput })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: input.jobId,
        jobTitle: extractJobTitleHint(input.extraInput),
        isWriteAction: false
      })
      // P0-07: Deep-merge input.filters and extraInput.filters (`extraInput.filters` wins on same key,
      // preserving all non-overlapping filters from both objects instead of clobbering!)
      const mergedRecommendInput =
        input.input || input.extraInput
          ? (() => {
              const baseObj = input.input ?? {}
              const extraObj = input.extraInput ?? {}
              const baseFilters = asPlainObject(baseObj.filters)
              const extraFilters = asPlainObject(extraObj.filters)
              return {
                ...baseObj,
                ...extraObj,
                ...(baseFilters || extraFilters
                  ? { filters: { ...(baseFilters ?? {}), ...(extraFilters ?? {}) } }
                  : {})
              }
            })()
          : undefined
      const activeSessionKey = getAmbientSessionKey()
      const cleanRecommendInputForHash = omitTransientRecommendControlFields(mergedRecommendInput)
      const recQueryHash = computeBatchQueryHash({
        jobId: input.jobId,
        input: cleanRecommendInputForHash
      })
      const recommendBatchScopeKey = `${input.platform}::${resolved.accountId}::${activeSessionKey}::recommend::${input.jobId}::${recQueryHash}`
      // A06: Local continuation MUST execute FIRST right after account+session resolution —
      // ZERO inbox guard, ZERO quota probes, ZERO platform network requests!
      if (typeof input.localOffset === 'number' && input.localOffset > 0) {
        return executeLocalBatchContinuation({
          platform: input.platform,
          mode: 'recommend',
          resolved,
          jobId: input.jobId,
          scopeKey: recommendBatchScopeKey,
          localOffset: input.localOffset,
          batchToken: input.batchToken,
          sessionId: activeSessionKey,
          hasExplicitFilters: Boolean(cleanRecommendInputForHash)
        })
      }
      const inboxGuard = await evaluateInboxBeforeSourcingGuard(input.platform, resolved.accountId)
      if (inboxGuard.blocked && inboxGuard.blockedResult) {
        return formatAccountCliToolResult(inboxGuard.blockedResult, resolved)
      }
      if (enforceCalibrationTruthGate) {
        const recTitleHint = extractJobTitleHint(mergedRecommendInput)
        const calGate = await evaluatePreSourcingCalibrationGate({
          jobPromptStore, platform: input.platform, accountId: resolved.accountId,
          jobId: input.jobId, jobTitle: recTitleHint, action: 'recommend',
          resolveJobTitleForId: makeGateJobTitleResolver(input.platform, resolved.accountId)
        })
        if (!calGate.allowed) {
          notifyCalibrationGateBlocked(calGate, { platform: input.platform, accountId: resolved.accountId, jobId: input.jobId, jobTitle: recTitleHint, action: 'recommend' })
          return formatAccountCliToolResult(buildCalibrationGateBlockedCliResult(input.platform, calGate), resolved)
        }
      }
      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'browsing',
        label: '正在翻阅推荐名单',
        jobKey: input.jobId,
        jobTitle: extractJobTitleHint(mergedRecommendInput),
        sourcingChannel: 'recommend'
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_channel_recommend',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelRecommend(input.platform, {
              jobId: input.jobId,
              input: mergedRecommendInput,
              continuation: input.continuation,
              limit: input.limit,
              maxPages: input.maxPages,
              startPage: input.startPage,
              pageNo: input.pageNo,
              resume: input.resume
            })
        )
        if (result.ok && result.data) {
          const enrichedData = await attachPromptToPlatformCandidatePayload(
            input.platform,
            result.data,
            jobPromptStore,
            input.jobId,
            mergedRecommendInput,
            resolved.accountId
          ).catch(() => result.data)
          const rawObj = asPlainObject(enrichedData) ?? {}
          const baseRecAliasJobIds = collectDistinctJobIds(
            input.jobId,
            readFirstNonEmptyString(mergedRecommendInput, ['jobId', 'jobNumber', 'encryptJobId']),
            readFirstNonEmptyString(rawObj, ['jobId', 'jobNumber', 'encryptJobId', 'positionId']),
            readFirstNonEmptyString(asPlainObject(rawObj.jobPrompt), ['jobId', 'encryptJobId'])
          )
          const knownRecJobCtx = await resolveKnownJobContextForSlot(
            input.platform,
            resolved.accountId,
            baseRecAliasJobIds,
            extractJobTitleHint(enrichedData) ?? extractJobTitleHint(result.data)
          )
          const discoveredTitle = knownRecJobCtx.jobTitle
          const recAliasJobIds = knownRecJobCtx.aliasJobIds
          captureBatchStore?.rememberSourcingChannelsFromPayload(
            input.platform,
            enrichedData,
            'recommend',
            { accountId: resolved.accountId, jobKey: input.jobId, jobTitle: discoveredTitle }
          )
          if (discoveredTitle) {
            captureBatchStore?.updateSourcingActivityMetadata({
              platform: input.platform,
              jobKey: input.jobId,
              jobTitle: discoveredTitle
            })
          }
          const ledgerIndex = await inspectLocalCandidateLedger(
            input.platform,
            resolved.slot.workspaceDir,
            effectiveTalentPoolStore,
            resolved.accountId
          )
          const batchToken = `bat_${randomBytes(8).toString('hex')}`
          const compact = await projectCompactSourcingOutput({
            platform: input.platform,
            mode: 'recommend',
            rawData: rawObj,
            workspaceDir: resolved.slot.workspaceDir,
            ledgerIndex,
            jobId: input.jobId,
            batchToken
          })
          const streamKey = `recommend:${input.jobId}`
          const recSnapshot = [...(compact.freshCardsSnapshot ?? compact.items)]
          const recDelivered = new Set<number>()
          for (let idx = 0; idx < Math.min(recSnapshot.length, compact.visibleCount); idx += 1) {
            recDelivered.add(idx)
          }
          const recAllowedOffsets = new Set<number>()
          if (
            typeof compact.nextLocalOffset === 'number' &&
            compact.nextLocalOffset > 0 &&
            compact.nextLocalOffset < recSnapshot.length
          ) {
            recAllowedOffsets.add(compact.nextLocalOffset)
          }
          setCachedSourcingBatch({
            batchToken,
            platform: input.platform,
            accountId: resolved.accountId,
            sessionId: activeSessionKey,
            mode: 'recommend',
            jobKey: input.jobId,
            queryHash: recQueryHash,
            scopeKeys: new Set([recommendBatchScopeKey]),
            rawData: rawObj,
            immutableFreshSnapshot: recSnapshot,
            deliveredIndices: recDelivered,
            allowedContinuationOffsets: recAllowedOffsets,
            totalFetchedCount: compact.totalReturned,
            alreadyProcessedAtFetchCount: compact.alreadyContactedOrReviewedCount,
            streamKey,
            savedAtMs: Date.now()
          })
          await jobRotationStore
            .recordJobActivity({
              platform: input.platform,
              accountId: resolved.accountId,
              jobId: input.jobId,
              aliasJobIds: recAliasJobIds,
              jobTitle: discoveredTitle,
              kind: 'sourcing'
            })
            .catch(() => undefined)
          const roundProgress = recordRoundEvent(input.platform, resolved.accountId, {
            kind: 'sourcing_page',
            streamKey,
            jobId: input.jobId,
            aliasJobIds: recAliasJobIds,
            jobTitle: discoveredTitle,
            pageId: batchToken,
            windowOffset: 0,
            freshCards: compact.freshCount,
            visibleCards: compact.visibleCount,
            unshownFreshCards: compact.unshownFreshCount,
            exhausted: compact.hardExhausted === true
          })
          return formatAccountCliToolResult(
            {
              ...result,
              data: withFreshCardsCompatAlias(
                {
                  ...compact,
                  ...(rawObj.jobPromptMissingAlert
                    ? { jobPromptMissingAlert: rawObj.jobPromptMissingAlert }
                    : {}),
                  roundProgress,
                  progressBanner: roundProgress.progressBanner,
                  ...(inboxGuard.warning ? { inboxGuardWarning: inboxGuard.warning } : {})
                },
                compact.freshCards
              )
            },
            resolved
          )
        }
        return formatAccountCliToolResult(
          enrichOutboundReserveIfTriggered(input.platform, resolved.accountId, result),
          resolved
        )
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const channelSearchTool: RecruitingToolDefinition<z.infer<typeof channelSearchInputSchema>> = {
    name: 'recruit_channel_search',
    description:
      '跨平台只读条件搜索候选人（支持 liepin / boss / zhilian / 51job 与可选 account 参数；自动附带岗位提示词并显式返回标准化 candidateRef/uid/platform 字段）。参数边界：jobId、keyword、resume、localOffset、batchToken、limit、pageNo 均为顶层宿主控制参数，禁止放入 input.filters（智联仅在 input 内无歧义时兼容归位，顶层与 input 冲突或未知筛选字段将 0 网络报错）。全岗位通用策略：每次只传 1 个独立特殊经验/核心技术短词（如「低温」「超导」「核磁」「STM32」），严禁多词拼接或混入硕士/校招/27届/工程师等泛词；智联默认全国、不限活跃、每页 50 条、匹配优先（硬见底后补跑综合排序去重，超 1000 切片，绝不因相关性低提前停翻）。传 schemaOnly: true 离线查白名单；传 resume: true 续翻下一页。',
    readOnly: true,
    inputSchema: channelSearchInputSchema,
    execute: async (input) => {
      const badJobId = input.schemaOnly !== true ? guardSyntheticJobId(input.platform, 'recruit_channel_search', { jobId: input.jobId, input: input.input }) : null
      if (badJobId) return badJobId
      let effectiveJobIdParam = input.jobId
      let effectiveResumeParam = input.resume
      let effectiveLocalOffsetParam = input.localOffset
      let effectiveBatchTokenParam = input.batchToken
      let effectiveRawInput = input.input

      if (input.platform === 'zhilian' && input.schemaOnly !== true) {
        const ctrl = resolveAndValidateZhilianSearchControls({
          jobId: input.jobId,
          resume: input.resume,
          localOffset: input.localOffset,
          batchToken: input.batchToken,
          input: input.input
        })
        if (!ctrl.ok) {
          return formatCliToolResult({
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: { ok: false, errorCode: ctrl.code, details: ctrl.details },
            errorCode: ctrl.code,
            errorMessage: ctrl.message,
            rawStdout: '',
            rawStderr: ctrl.message,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: ctrl.code,
              chineseReason: ctrl.message
            },
            durationMs: 0
          })
        }
        effectiveJobIdParam = ctrl.jobId ?? input.jobId
        effectiveResumeParam = ctrl.resume ?? input.resume
        effectiveLocalOffsetParam = ctrl.localOffset ?? input.localOffset
        effectiveBatchTokenParam = ctrl.batchToken ?? input.batchToken
        effectiveRawInput = ctrl.cleanedInput
      }

      const effectiveInputJobId =
        effectiveJobIdParam?.trim() ||
        readFirstNonEmptyString(effectiveRawInput, ['jobId', 'jobNumber', 'encryptJobId', 'positionId']) ||
        undefined
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: effectiveInputJobId,
        jobTitle: extractJobTitleHint(effectiveRawInput),
        isWriteAction: false
      })
      let autoAppliedSearchSlices: ReturnType<typeof planZhilianPreSearchSlices>['autoAppliedSlices'] = []
      let resolvedSearchRules = parseJobPromptHardRedlines(null, null)
      if (input.platform === 'zhilian' && input.schemaOnly !== true && !(typeof effectiveLocalOffsetParam === 'number' && effectiveLocalOffsetParam > 0)) {
        const prePromptRes = await jobPromptStore.resolveForJob({
          platform: 'zhilian', accountId: resolved.accountId, jobId: effectiveInputJobId, jobTitle: extractJobTitleHint(effectiveRawInput)
        }).catch(() => ({ hasPrompt: false, matched: null }))
        if (prePromptRes.hasPrompt && prePromptRes.matched) {
          resolvedSearchRules = parseJobPromptHardRedlines(prePromptRes.matched.prompt, prePromptRes.matched.jobTitle, prePromptRes.matched.excludedCompanies)
          const slicePlan = planZhilianPreSearchSlices({ rules: resolvedSearchRules, rawInput: effectiveRawInput })
          if (slicePlan.autoAppliedSlices.length > 0) {
            effectiveRawInput = slicePlan.patchedInput
            autoAppliedSearchSlices = slicePlan.autoAppliedSlices
          }
        }
      }

      // Item #558 P1-2: Reject explicit account/job mismatch before localOffset continuation or CLI search
      if (input.platform === 'zhilian' && input.schemaOnly !== true && effectiveInputJobId && jobPromptStore) {
        const allPlatformSlots = coordinator.getPlatformAccountSlots('zhilian')
        if (allPlatformSlots.length > 1) {
          const owningAccounts: string[] = []
          for (const slot of allPlatformSlots) {
            const snap = await jobPromptStore
              .getSlotOnlineJobsSnapshot('zhilian', slot.accountId)
              .catch(() => null)
            if (snap?.activeJobIds?.has(effectiveInputJobId)) {
              owningAccounts.push(slot.accountId)
            }
          }
          if (owningAccounts.length > 0 && !owningAccounts.includes(resolved.accountId)) {
            const mismatchMsg = `账号与岗位归属冲突：职位 ${effectiveInputJobId} 仅归属于智联账号槽位 [${owningAccounts.join(', ')}]，与当前目标账号槽位 ${resolved.accountId} 不匹配，已拒绝搜索与批次续翻。`
            return formatAccountCliToolResult(
              {
                ok: false,
                exitCode: 1,
                category: 'business_error',
                data: {
                  ok: false,
                  errorCode: 'ACCOUNT_JOB_MISMATCH',
                  jobId: effectiveInputJobId,
                  targetAccountId: resolved.accountId,
                  owningAccountIds: owningAccounts
                },
                errorCode: 'ACCOUNT_JOB_MISMATCH',
                errorMessage: mismatchMsg,
                rawStdout: '',
                rawStderr: mismatchMsg,
                signal: {
                  exitCode: 1,
                  category: 'business_error',
                  kind: 'business_error',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  retryable: false,
                  code: 'ACCOUNT_JOB_MISMATCH',
                  chineseReason: mismatchMsg
                },
                durationMs: 0
              },
              resolved
            )
          }
        }
      }

      let zhilianNormalizedSearchFilters: Record<string, unknown> | null = null
      if (input.platform === 'zhilian' && input.schemaOnly !== true) {
        const previewNormalized = normalizeZhilianChannelInput('search', effectiveRawInput, {
          jobNumber: effectiveInputJobId ?? '',
          pageNo: input.pageNo ?? 1,
          pageSize: 50,
          keyword: input.keyword,
          explicitTopLevelLimit: input.limit
        })
        const filterCheck = validateNormalizedZhilianSearchFilters(previewNormalized)
        if (!filterCheck.ok) {
          return formatAccountCliToolResult(
            {
              ok: false,
              exitCode: 1,
              category: 'business_error',
              data: { ok: false, errorCode: filterCheck.code, details: filterCheck.details },
              errorCode: filterCheck.code,
              errorMessage: filterCheck.message,
              rawStdout: '',
              rawStderr: filterCheck.message,
              signal: {
                exitCode: 1,
                category: 'business_error',
                kind: 'business_error',
                isRiskBlocked: false,
                isAuthLost: false,
                retryable: false,
                code: filterCheck.code,
                chineseReason: filterCheck.message
              },
              durationMs: 0
            },
            resolved
          )
        }
        zhilianNormalizedSearchFilters = asPlainObject(previewNormalized.filters)
      }

      const preInputFiltersObj =
        zhilianNormalizedSearchFilters ?? asPlainObject(effectiveRawInput?.filters)
      const preRawSortVal =
        effectiveRawInput?.sort ??
        preInputFiltersObj?.sort ??
        effectiveRawInput?.['排序'] ??
        preInputFiltersObj?.['排序'] ??
        ''
      const preSearchSort = normalizeSearchSortMode(preRawSortVal, input.platform)
      const preSearchKeyword =
        input.keyword?.trim() ||
        readFirstNonEmptyString(effectiveRawInput, ['keyword', 'keywords', 'query', 'q']) ||
        ''
      const activeSessionKey = getAmbientSessionKey()
      const preSearchHashFilters = omitRawSortFromFiltersForHash(preInputFiltersObj)
      const preSearchQueryHash = computeBatchQueryHash({
        keyword: preSearchKeyword,
        sort: preSearchSort,
        filters: preSearchHashFilters
      })
      const preSearchBatchScopeKey = `${input.platform}::${resolved.accountId}::${activeSessionKey}::search::${effectiveInputJobId ?? ''}::${preSearchQueryHash}`
      // A06: Local continuation MUST execute FIRST right after account+session resolution —
      // BEFORE inbox guard AND BEFORE BOSS paid-search policy / quota checks (0 quota & 0 platform calls)!
      if (typeof effectiveLocalOffsetParam === 'number' && effectiveLocalOffsetParam > 0 && !input.schemaOnly) {
        const callerHadExplicitFilters = Boolean(
          effectiveRawInput &&
            Object.keys(effectiveRawInput).some(
              (k) =>
                ![
                  'jobId',
                  'jobNumber',
                  'keyword',
                  'keywords',
                  'query',
                  'q',
                  'sort',
                  '排序',
                  'resume',
                  'localOffset',
                  'batchToken',
                  'pageNo',
                  'pageSize',
                  'limit'
                ].includes(k)
            )
        )
        return executeLocalBatchContinuation({
          platform: input.platform,
          mode: 'search',
          resolved,
          jobId: effectiveInputJobId,
          scopeKey: preSearchBatchScopeKey,
          localOffset: effectiveLocalOffsetParam,
          batchToken: effectiveBatchTokenParam,
          sessionId: activeSessionKey,
          explicitKeyword: preSearchKeyword || undefined,
          explicitSort: preRawSortVal ? preSearchSort : undefined,
          hasExplicitFilters: callerHadExplicitFilters
        })
      }

      // Item #764 P1-1 #4: Zhilian search keyword hard validation (0-HTTP block on pure generic job-title/meta words
      // like "系统工程师"/"工程师"/"经理" or overly long multi-word concatenations)
      if (input.platform === 'zhilian' && input.schemaOnly !== true && preSearchKeyword) {
        const kwGuard = validateZhilianSearchKeywordGuard(preSearchKeyword)
        if (!kwGuard.ok) {
          return formatAccountCliToolResult(
            {
              ok: false,
              exitCode: 1,
              category: 'business_error',
              data: { ok: false, errorCode: kwGuard.code, details: kwGuard.details },
              errorCode: kwGuard.code,
              errorMessage: kwGuard.message,
              rawStdout: '',
              rawStderr: kwGuard.message,
              signal: {
                exitCode: 1,
                category: 'business_error',
                kind: 'business_error',
                isRiskBlocked: false,
                isAuthLost: false,
                retryable: false,
                code: kwGuard.code,
                chineseReason: kwGuard.message
              },
              durationMs: 0
            },
            resolved
          )
        }
      }
      const inboxGuard =
        input.schemaOnly === true
          ? { blocked: false }
          : await evaluateInboxBeforeSourcingGuard(input.platform, resolved.accountId)
      if (inboxGuard.blocked && inboxGuard.blockedResult) {
        return formatAccountCliToolResult(inboxGuard.blockedResult, resolved)
      }
      if (enforceCalibrationTruthGate && input.schemaOnly !== true) {
        const searchTitleHint = extractJobTitleHint(effectiveRawInput)
        const calGate = await evaluatePreSourcingCalibrationGate({
          jobPromptStore, platform: input.platform, accountId: resolved.accountId,
          jobId: effectiveInputJobId, jobTitle: searchTitleHint, action: 'search',
          resolveJobTitleForId: makeGateJobTitleResolver(input.platform, resolved.accountId)
        })
        if (!calGate.allowed) {
          notifyCalibrationGateBlocked(calGate, { platform: input.platform, accountId: resolved.accountId, jobId: effectiveInputJobId, jobTitle: searchTitleHint, action: 'search' })
          return formatAccountCliToolResult(buildCalibrationGateBlockedCliResult(input.platform, calGate), resolved)
        }
      }
      if (input.platform === 'zhilian' && input.schemaOnly !== true && input.allowUnslicedWidePool !== true) {
        const prevSpin = widePoolSpinTracker.getState(activeSessionKey, 'zhilian', resolved.accountId, effectiveInputJobId ?? '', preSearchKeyword)
        const prePageNo = Math.max(1, input.pageNo ?? (prevSpin ? prevSpin.consecutiveZeroReadPages + 1 : 1))
        if (prevSpin?.lastWasUnslicedWidePool && !hasEffectiveSearchSlice(preInputFiltersObj)) {
          const fb = evaluateWidePoolSliceFeedback({
            platform: 'zhilian', foundTotal: prevSpin.lastFoundTotal, appliedFilters: preInputFiltersObj,
            rules: resolvedSearchRules, pageNo: prePageNo, consecutiveZeroReadPages: prevSpin.consecutiveZeroReadPages,
            allowUnslicedWidePool: input.allowUnslicedWidePool
          })
          if (fb.shouldBlockUnslicedNextPage && fb.directive) {
            return formatAccountCliToolResult(buildWidePoolSliceBlockedCliResult(fb.directive), resolved)
          }
        }
      }
      const displayLabel = resolved.accountName || resolved.label

      // Item #766 Bug 1: Zero-waste Zhilian search pre-check — ONLY when verified live slot quota
      // explicitly confirms `searchChat === 0 && freelyChat === 0` AND recommend pool `talent > 0`,
      // block search at 0 network and direct the specialist straight to `recruit_channel_recommend`!
      if (input.platform === 'zhilian' && input.schemaOnly !== true) {
        const zhilianQuota = resolveFreshZhilianQuotaForSlot(
          resolved.slotKey,
          resolved.slot.workspaceDir
        )
        if (
          zhilianQuota &&
          zhilianQuota.searchChatRemaining === 0 &&
          zhilianQuota.freelyChatRemaining === 0 &&
          typeof zhilianQuota.talentRemaining === 'number' &&
          zhilianQuota.talentRemaining > 0
        ) {
          const actionCueZh = `当前智联账号（${displayLabel}）搜索开聊权益已耗尽（searchChat: 0, freelyChat: 0），继续翻搜索池将无法打招呼（会撞 ROUND_BUDGET_LIMIT）；推荐池仍有 ${zhilianQuota.talentRemaining} 个可用额度（talent: ${zhilianQuota.talentRemaining}），请立即改用 recruit_channel_recommend 寻源，停止空翻搜索池。`
          const blockedResult: CliExecutionResult<Record<string, unknown>> = {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: {
              ok: false,
              platform: 'zhilian',
              accountId: resolved.accountId,
              code: ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED_CODE,
              errorCode: ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED_CODE,
              recommendedFallbackTool: 'recruit_channel_recommend',
              searchChatRemaining: 0,
              freelyChatRemaining: 0,
              talentRemaining: zhilianQuota.talentRemaining,
              quotaCheckedAt: zhilianQuota.checkedAt,
              actionCueZh
            },
            errorCode: ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED_CODE,
            errorMessage: actionCueZh,
            rawStdout: '',
            rawStderr: actionCueZh,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED_CODE,
              chineseReason: actionCueZh,
              remediation:
                '请立即改用 recruit_channel_recommend 从推荐池寻源并打招呼，严禁继续消耗步数空翻搜索池。'
            },
            durationMs: 0
          }
          return formatAccountCliToolResult(blockedResult, resolved)
        }
      }

      // Item #430 Pillar 1: Zero-waste BOSS search guard (0 search pages when unauthorized or 0 cards)
      if (input.platform === 'boss' && input.schemaOnly !== true) {
        const policyCheck = await coordinator.inspectBossSlotPaidSearchPolicy(
          resolved.slotKey,
          undefined,
          effectiveInputJobId
        )
        const cachedQuota = coordinator.getStatus(resolved.slotKey).quotaSummary
        const checkedMs = cachedQuota?.checkedAt ? Date.parse(cachedQuota.checkedAt) : Number.NaN
        const hasFreshVerifiedBalance = Boolean(
          cachedQuota &&
            Number.isFinite(checkedMs) &&
            Date.now() - checkedMs <= BOSS_QUOTA_CACHE_FRESH_MS &&
            typeof cachedQuota.searchChatRemaining === 'number'
        )

        if (policyCheck.authorized) {
          if (hasFreshVerifiedBalance && cachedQuota!.searchChatRemaining === 0) {
            const bossPaidSearchPolicy = buildBossPaidSearchPolicyInfo({
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              inspection: policyCheck,
              searchChatCardsRemaining: 0,
              communicationRemaining: cachedQuota?.communicationRemaining ?? null,
              balanceStatus: 'verified',
              balanceVerifiedAt: cachedQuota!.checkedAt,
              errorCodeHint: 'BOSS_SEARCH_CHAT_CARDS_EMPTY'
            })
            const blockedResult: CliExecutionResult<Record<string, unknown>> = {
              ok: false,
              exitCode: 1,
              category: 'business_error',
              data: {
                platform: 'boss',
                accountId: resolved.accountId,
                code: 'BOSS_SEARCH_CHAT_CARDS_EMPTY',
                recommendedFallbackTool: 'recruit_channel_recommend',
                bossPaidSearchPolicy,
                actionCueZh: bossPaidSearchPolicy.actionCueZh
              },
              errorCode: 'BOSS_SEARCH_CHAT_CARDS_EMPTY',
              errorMessage: bossPaidSearchPolicy.actionCueZh,
              rawStdout: '',
              rawStderr: bossPaidSearchPolicy.actionCueZh,
              signal: {
                exitCode: 1,
                category: 'business_error',
                kind: 'business_error',
                isRiskBlocked: false,
                isAuthLost: false,
                retryable: false,
                code: 'BOSS_SEARCH_CHAT_CARDS_EMPTY',
                chineseReason: bossPaidSearchPolicy.actionCueZh
              },
              durationMs: 0
            }
            return formatAccountCliToolResult(blockedResult, resolved)
          }
        } else {
          let searchChatCardsRemaining: number | null = null
          let communicationRemaining: number | null = cachedQuota?.communicationRemaining ?? null
          let balanceStatus: 'verified' | 'unavailable' = 'unavailable'
          let balanceVerifiedAt: string | null = null

          if (hasFreshVerifiedBalance) {
            searchChatCardsRemaining = cachedQuota!.searchChatRemaining ?? null
            communicationRemaining = cachedQuota!.communicationRemaining ?? null
            balanceStatus = 'verified'
            balanceVerifiedAt = cachedQuota!.checkedAt
          } else {
            try {
              const { result: quotaRes } = await runForResolvedAccount(
                'recruit_channel_quota',
                { platform: 'boss', account: resolved.accountId },
                resolved,
                () => cliRunner.channelQuota('boss', {})
              )
              if (quotaRes.ok && quotaRes.data) {
                coordinator.recordQuotaSummary(resolved.slotKey, quotaRes)
                const refreshed = coordinator.getStatus(resolved.slotKey).quotaSummary
                const extracted = extractBossQuotaChannels(quotaRes.data)
                const resolvedSearch =
                  refreshed?.searchChatRemaining ?? extracted.searchChatRemaining
                const resolvedComm =
                  refreshed?.communicationRemaining ?? extracted.communicationRemaining
                communicationRemaining = resolvedComm
                if (typeof resolvedSearch === 'number') {
                  searchChatCardsRemaining = resolvedSearch
                  balanceStatus = 'verified'
                  balanceVerifiedAt = refreshed?.checkedAt ?? new Date().toISOString()
                }
              }
            } catch {
              // Fail-closed without fabricating balance numbers
              balanceStatus = 'unavailable'
              searchChatCardsRemaining = null
            }
          }

          const isZeroCards = balanceStatus === 'verified' && searchChatCardsRemaining === 0
          const errorCode = isZeroCards
            ? 'BOSS_SEARCH_CHAT_CARDS_EMPTY'
            : 'BOSS_PAID_SEARCH_APPROVAL_REQUIRED'
          const bossPaidSearchPolicy = buildBossPaidSearchPolicyInfo({
            accountId: resolved.accountId,
            accountLabel: displayLabel,
            inspection: policyCheck,
            searchChatCardsRemaining,
            communicationRemaining,
            balanceStatus,
            balanceVerifiedAt,
            errorCodeHint: errorCode
          })
          const blockedResult: CliExecutionResult<Record<string, unknown>> = {
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: {
              platform: 'boss',
              accountId: resolved.accountId,
              code: errorCode,
              recommendedFallbackTool: 'recruit_channel_recommend',
              bossPaidSearchPolicy,
              actionCueZh: bossPaidSearchPolicy.actionCueZh
            },
            errorCode,
            errorMessage: bossPaidSearchPolicy.actionCueZh,
            rawStdout: '',
            rawStderr: bossPaidSearchPolicy.actionCueZh,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: errorCode,
              chineseReason: bossPaidSearchPolicy.actionCueZh
            },
            durationMs: 0
          }
          return formatAccountCliToolResult(blockedResult, resolved)
        }
      }
      const activity =
        input.schemaOnly === true
          ? undefined
          : captureBatchStore?.beginSourcingActivity({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              stage: 'searching',
              label: '正在检索候选人',
              jobKey: effectiveInputJobId ?? null,
              jobTitle: extractJobTitleHint(input.input),
              sourcingChannel: 'search'
            })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_channel_search',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelSearch(input.platform, {
              jobId: effectiveInputJobId,
              keyword: input.keyword,
              input: effectiveRawInput,
              limit: input.limit,
              maxPages: input.maxPages,
              startPage: input.startPage,
              pageNo: input.pageNo,
              resume: effectiveResumeParam,
              schemaOnly: input.schemaOnly
            })
        )
        const effectiveSearchJobId =
          effectiveInputJobId ||
          readFirstNonEmptyString(asPlainObject(result.data), ['jobId', 'jobNumber', 'encryptJobId']) ||
          ''
        const effectiveSearchTitle =
          extractJobTitleHint(input.input) ?? extractJobTitleHint(result.data) ?? null
        const effectiveSearchKeyword =
          input.keyword?.trim() ||
          readFirstNonEmptyString(input.input, ['keyword', 'keywords', 'query', 'q']) ||
          ''
        if (
          result.ok &&
          result.data &&
          !input.schemaOnly &&
          (effectiveSearchJobId || effectiveSearchTitle)
        ) {
          const enrichedData = await attachPromptToPlatformCandidatePayload(
            input.platform,
            result.data,
            jobPromptStore,
            effectiveSearchJobId || null,
            input.input,
            resolved.accountId,
            { searchKeyword: effectiveSearchKeyword }
          ).catch(() => result.data)
          const discoveredTitle = extractJobTitleHint(enrichedData) ?? extractJobTitleHint(result.data)
          captureBatchStore?.rememberSourcingChannelsFromPayload(
            input.platform,
            enrichedData,
            'search',
            { accountId: resolved.accountId, jobKey: effectiveSearchJobId || null, jobTitle: discoveredTitle }
          )
          if (discoveredTitle) {
            captureBatchStore?.updateSourcingActivityMetadata({
              platform: input.platform,
              jobKey: effectiveSearchJobId || null,
              jobTitle: discoveredTitle
            })
          }
          const rawObj = asPlainObject(enrichedData) ?? {}
          const ledgerIndex = await inspectLocalCandidateLedger(
            input.platform,
            resolved.slot.workspaceDir,
            effectiveTalentPoolStore,
            resolved.accountId
          )
          const batchToken = `bat_${randomBytes(8).toString('hex')}`
          const compact = await projectCompactSourcingOutput({
            platform: input.platform,
            mode: 'search',
            rawData: rawObj,
            workspaceDir: resolved.slot.workspaceDir,
            ledgerIndex,
            jobId: effectiveSearchJobId || undefined,
            batchToken
          })
          const inputFiltersObj =
            zhilianNormalizedSearchFilters ?? asPlainObject(effectiveRawInput?.filters)
          const rawSortVal =
            effectiveRawInput?.sort ??
            inputFiltersObj?.sort ??
            effectiveRawInput?.['排序'] ??
            inputFiltersObj?.['排序'] ??
            rawObj.sortMode ??
            ''
          // B01: Share the exact Zhilian sort normalizer (`RELEVANCE` vs `COMPLEX`) across
          // request params, cursor keys, batch cache, round tracking, and complementary planning!
          const effectiveSearchSort = normalizeSearchSortMode(rawSortVal, input.platform)
          const streamKey = `search:${effectiveSearchJobId}:${effectiveSearchKeyword}:${effectiveSearchSort}`
          const plannedStreams: string[] = []
          const rawCompSort =
            typeof compact.complementarySort === 'string' && compact.complementarySort.trim()
              ? compact.complementarySort.trim()
              : input.platform === 'zhilian'
                ? normalizeZhilianSearchSort(rawSortVal).complementaryKey
                : ''
          const compSort = rawCompSort ? normalizeSearchSortMode(rawCompSort, input.platform) : ''
          if (compSort && compSort !== effectiveSearchSort) {
            plannedStreams.push(
              `search:${effectiveSearchJobId}:${effectiveSearchKeyword}:${compSort}`
            )
          }
          const postSearchQueryHash = computeBatchQueryHash({
            keyword: effectiveSearchKeyword,
            sort: effectiveSearchSort,
            filters: omitRawSortFromFiltersForHash(inputFiltersObj)
          })
          const searchBatchScopeKey = `${input.platform}::${resolved.accountId}::${activeSessionKey}::search::${effectiveSearchJobId}::${postSearchQueryHash}`
          const searchSnapshot = [...(compact.freshCardsSnapshot ?? compact.items)]
          const searchDelivered = new Set<number>()
          for (let idx = 0; idx < Math.min(searchSnapshot.length, compact.visibleCount); idx += 1) {
            searchDelivered.add(idx)
          }
          const searchAllowedOffsets = new Set<number>()
          if (
            typeof compact.nextLocalOffset === 'number' &&
            compact.nextLocalOffset > 0 &&
            compact.nextLocalOffset < searchSnapshot.length
          ) {
            searchAllowedOffsets.add(compact.nextLocalOffset)
          }
          const batchScopeKeys = new Set<string>([searchBatchScopeKey, preSearchBatchScopeKey])
          setCachedSourcingBatch({
            batchToken,
            platform: input.platform,
            accountId: resolved.accountId,
            sessionId: activeSessionKey,
            mode: 'search',
            jobKey: effectiveSearchJobId,
            keyword: effectiveSearchKeyword,
            sort: effectiveSearchSort,
            queryHash: postSearchQueryHash,
            scopeKeys: batchScopeKeys,
            rawData: rawObj,
            immutableFreshSnapshot: searchSnapshot,
            deliveredIndices: searchDelivered,
            allowedContinuationOffsets: searchAllowedOffsets,
            totalFetchedCount: compact.totalReturned,
            alreadyProcessedAtFetchCount: compact.alreadyContactedOrReviewedCount,
            streamKey,
            ...(plannedStreams.length > 0 ? { plannedStreams } : {}),
            savedAtMs: Date.now()
          })
          const baseSearchAliasJobIds = collectDistinctJobIds(
            effectiveSearchJobId,
            effectiveInputJobId,
            readFirstNonEmptyString(effectiveRawInput, ['jobId', 'jobNumber', 'encryptJobId']),
            readFirstNonEmptyString(rawObj, ['jobId', 'jobNumber', 'encryptJobId', 'positionId']),
            readFirstNonEmptyString(asPlainObject(rawObj.jobPrompt), ['jobId', 'encryptJobId'])
          )
          const knownSearchJobCtx = await resolveKnownJobContextForSlot(
            input.platform,
            resolved.accountId,
            baseSearchAliasJobIds,
            discoveredTitle ?? effectiveSearchTitle
          )
          const searchAliasJobIds = knownSearchJobCtx.aliasJobIds
          const resolvedSearchTitle = knownSearchJobCtx.jobTitle
          if (effectiveSearchJobId) {
            await jobRotationStore
              .recordJobActivity({
                platform: input.platform,
                accountId: resolved.accountId,
                jobId: effectiveSearchJobId,
                aliasJobIds: searchAliasJobIds,
                jobTitle: resolvedSearchTitle,
                kind: 'sourcing'
              })
              .catch(() => undefined)
          }
          const roundProgress = recordRoundEvent(input.platform, resolved.accountId, {
            kind: 'sourcing_page',
            streamKey,
            jobId: effectiveSearchJobId || null,
            aliasJobIds: searchAliasJobIds,
            jobTitle: resolvedSearchTitle,
            pageId: batchToken,
            windowOffset: 0,
            freshCards: compact.freshCount,
            visibleCards: compact.visibleCount,
            unshownFreshCards: compact.unshownFreshCount,
            exhausted: compact.hardExhausted === true,
            ...(plannedStreams.length > 0 ? { plannedStreams } : {})
          })
          const zhilianSearchAuditWarnings: Array<{ code: string; message: string }> = []
          const rawFoundTotal = typeof rawObj.foundTotal === 'number' && Number.isFinite(rawObj.foundTotal) ? rawObj.foundTotal : null
          const rawPageNo = typeof rawObj.pageNo === 'number' && Number.isFinite(rawObj.pageNo) ? rawObj.pageNo : Math.max(1, input.pageNo ?? 1)
          const matchedPromptText = typeof asPlainObject(rawObj.jobPrompt)?.prompt === 'string' ? String(asPlainObject(rawObj.jobPrompt)?.prompt) : null
          const jobRedlines = parseJobPromptHardRedlines(matchedPromptText, discoveredTitle ?? effectiveSearchTitle)
          const spinState = widePoolSpinTracker.recordSearchPage({
            sessionId: activeSessionKey, platform: input.platform, accountId: resolved.accountId,
            jobId: effectiveSearchJobId, keyword: effectiveSearchKeyword, freshCards: compact.freshCount,
            foundTotal: rawFoundTotal, isUnslicedWidePool: rawFoundTotal !== null && rawFoundTotal > 5_000 && !hasEffectiveSearchSlice(inputFiltersObj)
          })
          const widePoolFb = evaluateWidePoolSliceFeedback({
            platform: input.platform, foundTotal: rawFoundTotal, appliedFilters: inputFiltersObj,
            rules: jobRedlines, pageNo: rawPageNo, consecutiveZeroReadPages: spinState.consecutiveZeroReadPages,
            allowUnslicedWidePool: input.allowUnslicedWidePool
          })
          if (input.platform === 'zhilian') {
            const rawCityIds = inputFiltersObj?.expectedCityIds
            const hasCityLock = Array.isArray(rawCityIds) && rawCityIds.length > 0
            if (hasCityLock && !jobRedlines.requiresCityRestriction) {
              zhilianSearchAuditWarnings.push({
                code: 'ZHILIAN_CITY_LOCK_WARNING',
                message: `【纠偏提示】当前智联搜索锁定了意向城市（expectedCityIds=${JSON.stringify(rawCityIds)}），而岗位画像未要求限城，极易漏掉全国/跨城对口候选人；除非岗位明确限城，否则请改传 expectedCityIds: []（全国）。`
              })
            }
            if (effectiveSearchKeyword && compSort && compSort !== effectiveSearchSort) {
              const compLabel = compSort === 'COMPLEX' ? '综合排序(COMPLEX)' : '匹配优先(RELEVANCE)'
              zhilianSearchAuditWarnings.push({
                code: 'ZHILIAN_DUAL_SORT_REMINDER',
                message: `智联「匹配优先」与「综合排序」召回池高度互补；当前关键词「${effectiveSearchKeyword}」翻底后请补跑「${compLabel}」去重，避免漏掉约 40% 对口人选。`
              })
            }
          }
          return formatAccountCliToolResult(
            {
              ...result,
              data: withFreshCardsCompatAlias(
                {
                  ...compact,
                  ...(rawObj.jobPromptMissingAlert ? { jobPromptMissingAlert: rawObj.jobPromptMissingAlert } : {}),
                  ...(autoAppliedSearchSlices.length > 0 ? { autoAppliedSlices: autoAppliedSearchSlices } : {}),
                  ...(widePoolFb.directive ? { searchSliceDirective: widePoolFb.directive } : {}),
                  ...(zhilianSearchAuditWarnings.length > 0 ? { zhilianSearchAuditWarnings } : {}),
                  roundProgress,
                  progressBanner: roundProgress.progressBanner,
                  ...(inboxGuard.warning ? { inboxGuardWarning: inboxGuard.warning } : {})
                },
                compact.freshCards
              )
            },
            resolved
          )
        }
        return formatAccountCliToolResult(
          enrichOutboundReserveIfTriggered(input.platform, resolved.accountId, result),
          resolved
        )
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const channelResumeTool: RecruitingToolDefinition<z.infer<typeof channelResumeInputSchema>> = {
    name: 'recruit_channel_resume',
    description:
      '跨平台单人只读读取候选人完整在线简历全文（支持 liepin / boss / zhilian / 51job 与可选 account 参数；严禁批量查看；打招呼前必读）。成功读取后自动 100% 无损归档至本地留痕人才库并显式返回 candidateRef/uid/platform。',
    readOnly: true,
    inputSchema: channelResumeInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_resume', { jobId: input.jobId, input: input.input })
      if (badJobId) return badJobId
      const rawInp = input.input ?? {}
      const preCandidateRef =
        input.candidateRef ??
        readFirstNonEmptyString(rawInp, ['candidateRef', 'securityId', 'resumeNumber'])
      const preUidHint = readFirstNonEmptyString(rawInp, ['uid', 'rawUid', 'userId'])
      const explicitCallerJobKey =
        input.jobId ??
        (typeof rawInp.jobId === 'string' && rawInp.jobId.trim()
          ? rawInp.jobId.trim()
          : typeof rawInp.jobNumber === 'string' && rawInp.jobNumber.trim()
            ? rawInp.jobNumber.trim()
            : null)
      const explicitCallerJobTitle = extractJobTitleHint(rawInp)
      // A04: Resolve the explicit account/slot FIRST! NEVER borrow the `default` slot's cached
      // jobKey before resolving `slot-2` (prevents `default`'s MAIN job from polluting `slot-2`'s SUB!).
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: explicitCallerJobKey,
        jobTitle: explicitCallerJobTitle,
        candidateHints: [preUidHint, preCandidateRef],
        isWriteAction: false
      })
      const slotCachedJobHint = captureBatchStore?.lookupCandidateJobContextForSlot(
        input.platform,
        resolved.accountId,
        preUidHint,
        preCandidateRef
      )
      const resolvedJobKey = explicitCallerJobKey ?? slotCachedJobHint?.jobKey ?? null
      const resolvedJobTitleHint = explicitCallerJobTitle ?? slotCachedJobHint?.jobTitle ?? null
      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'capturing_resumes',
        label: '正在抓取简历',
        jobKey: resolvedJobKey,
        jobTitle: resolvedJobTitleHint
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_channel_resume',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelResume(input.platform, {
              input: input.input,
              candidateRef: input.candidateRef,
              jobId: input.jobId,
              requestId: input.requestId,
              execute: input.execute
            })
        )
        if (result.ok && result.data) {
          // P0-10: Shared single-entity resume validity gate BEFORE counting `resume_read` or archiving
          const resumeValidity = inspectSingleResumePayloadValidity(input.platform, result.data, {
            execute: input.execute
          })
          if (!resumeValidity.valid && !resumeValidity.isPreview) {
            const emptyErrCode = resumeValidity.reason || 'RESUME_BODY_EMPTY'
            const emptyMsg =
              '在线简历正文为空或仅含身份字段（无有效经历/正文内容），已阻止按成功归档与计入读取；请核对候选人凭证或刷新列表后重试。'
            return formatAccountCliToolResult(
              {
                ...result,
                ok: false,
                exitCode: result.exitCode === 0 ? 2 : result.exitCode,
                category: 'business_error',
                errorCode: emptyErrCode,
                errorMessage: emptyMsg,
                signal: {
                  ...result.signal,
                  category: 'business_error',
                  kind: 'business_error',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  retryable: false,
                  code: emptyErrCode,
                  chineseReason: emptyMsg
                },
                data: {
                  ...(asPlainObject(result.data) ?? {}),
                  emptyResumeBody: true,
                  errorCode: emptyErrCode
                }
              },
              resolved
            )
          }

          // P0-04: Prefer the SINGLE verified/corrected candidate identity propagated by cliRunner
          // over raw caller args so archiving & downstream context NEVER re-read dirty caller tokens!
          const resolvedCandObj = asPlainObject(asPlainObject(result.data)?.resolvedCandidate)
          const rawCandidateRef =
            input.candidateRef ??
            readFirstNonEmptyString(rawInp, ['candidateRef', 'securityId', 'resumeNumber']) ??
            readFirstNonEmptyString(asPlainObject(rawInp.candidate), [
              'candidateRef',
              'securityId',
              'uid'
            ])
          const candidateRef =
            readFirstNonEmptyString(resolvedCandObj, ['securityId', 'candidateRef']) ??
            (input.platform === 'boss'
              ? readFirstNonEmptyString(asPlainObject(result.data), ['securityId', 'candidateRef'])
              : null) ??
            rawCandidateRef
          const rawUidHint =
            readFirstNonEmptyString(input as unknown as Record<string, unknown>, ['uid']) ??
            readFirstNonEmptyString(rawInp, ['uid', 'rawUid', 'userId']) ??
            readFirstNonEmptyString(asPlainObject(rawInp.candidate), ['uid', 'rawUid', 'geekId'])
          const uidHint =
            readFirstNonEmptyString(resolvedCandObj, ['uid', 'numericUid']) ?? rawUidHint
          const explicitChannel = normalizeSourcingChannel(
            rawInp.sourcingChannel ?? rawInp.context ?? rawInp.source
          )
          const resolvedSourcingChannel =
            explicitChannel ??
            captureBatchStore?.lookupSourcingChannelForSlot(
              input.platform,
              resolved.accountId,
              uidHint,
              candidateRef
            ) ??
            null
          const bossResumeObjPre = asPlainObject(asPlainObject(result.data)?.resume)
          const bossGbiPre = asPlainObject(bossResumeObjPre?.geekBaseInfo)
          const bossNumericUidPre = readFirstNonEmptyString(bossGbiPre, ['userId', 'geekId'])
          // A03: Secondary conflict guard in tools layer — if returned BOSS numeric UID explicitly
          // disagrees with requested numeric UID (cold cache cross-candidate mismatch), HARD-REJECT
          // before archiving, recording resume_read, or updating candidate context!
          const requestedNumericUidForCheck =
            rawUidHint && /^\d+$/.test(rawUidHint) ? rawUidHint : null
          const isIdentityConflict =
            resolvedCandObj?.identityStatus === 'conflict' ||
            Boolean(
              input.platform === 'boss' &&
                requestedNumericUidForCheck &&
                bossNumericUidPre &&
                /^\d+$/.test(bossNumericUidPre) &&
                requestedNumericUidForCheck !== bossNumericUidPre
            )
          if (isIdentityConflict) {
            const conflictMsg = `读取到的候选人数字身份（${bossNumericUidPre ?? 'unknown'}）与请求目标（${requestedNumericUidForCheck ?? 'unknown'}）冲突，已阻断归档与后续操作。`
            return formatAccountCliToolResult(
              {
                ...result,
                ok: false,
                exitCode: 1,
                category: 'business_error',
                errorCode: 'BOSS_RESUME_IDENTITY_MISMATCH',
                errorMessage: conflictMsg,
                data: {
                  ok: false,
                  archived: false,
                  identityStatus: 'conflict',
                  errorCode: 'BOSS_RESUME_IDENTITY_MISMATCH',
                  expectedUid: requestedNumericUidForCheck,
                  returnedUid: bossNumericUidPre ?? null
                },
                signal: {
                  ...result.signal,
                  exitCode: 1,
                  category: 'business_error',
                  kind: 'business_error',
                  code: 'BOSS_RESUME_IDENTITY_MISMATCH',
                  chineseReason: conflictMsg
                }
              },
              resolved
            )
          }

          // A04: Derive authoritative job context strictly inside `resolved.accountId`:
          // explicit caller jobId > live response route jobNumber/jobId > slot-scoped cache (NEVER default slot!).
          const resDataObj = asPlainObject(result.data)
          const resReqObj = asPlainObject(resDataObj?.request)
          const resRespData = asPlainObject(asPlainObject(resDataObj?.response)?.data)
          const liveRouteJobKey =
            readFirstNonEmptyString(asPlainObject(resDataObj?.resolvedResumeRoute), [
              'jobNumber',
              'jobId'
            ]) ??
            readFirstNonEmptyString(asPlainObject(resReqObj?.scope), ['jobNumber', 'jobId']) ??
            readFirstNonEmptyString(asPlainObject(resReqObj?.body), ['jobNumber', 'jobId']) ??
            readFirstNonEmptyString(asPlainObject(resRespData?.job), ['jobNumber', 'jobId']) ??
            readFirstNonEmptyString(asPlainObject(resRespData?.candidate), ['jobNumber', 'jobId']) ??
            readFirstNonEmptyString(resDataObj, ['jobNumber', 'jobId', 'encryptJobId']) ??
            null
          const authoritativeJobKey = explicitCallerJobKey ?? liveRouteJobKey ?? resolvedJobKey ?? null
          const authoritativeJobTitle =
            explicitCallerJobTitle ?? extractJobTitleHint(result.data) ?? resolvedJobTitleHint ?? null

          const resumeContactMeta: CandidateFollowUpHandle = {
            candidateRef: candidateRef ?? null,
            jobId: authoritativeJobKey ?? null,
            ...(input.platform === 'boss'
              ? {
                  boss: {
                    numericUid:
                      bossNumericUidPre ??
                      (uidHint && /^\d+$/.test(uidHint) ? uidHint : null),
                    securityId:
                      candidateRef && !/^\d+$/.test(candidateRef) ? candidateRef : null,
                    friendSource:
                      typeof resolvedCandObj?.friendSource === 'number'
                        ? resolvedCandObj.friendSource
                        : typeof resolvedCandObj?.geekSource === 'number'
                          ? resolvedCandObj.geekSource
                          : typeof rawInp.friendSource === 'number'
                            ? rawInp.friendSource
                            : typeof rawInp.geekSource === 'number'
                              ? rawInp.geekSource
                              : null
                  }
                }
              : {}),
            ...(input.platform === 'zhilian'
              ? {
                  zhilian: {
                    userId: uidHint ?? null,
                    resumeNumber:
                      isValidZhilianResumeNumber(
                        asPlainObject(asPlainObject(result.data)?.resolvedResumeRoute)?.resumeNumber
                      ) ??
                      isValidZhilianResumeNumber(candidateRef) ??
                      isValidZhilianResumeNumber(readFirstNonEmptyString(rawInp, ['resumeNumber'])) ??
                      null,
                    jobNumber: authoritativeJobKey ?? null
                  }
                }
              : {})
          }
          const archivedRaw =
            !resumeValidity.isPreview && talentPoolStore
              ? await talentPoolStore
                  .archiveOriginalResumeFromPayload(result.data, {
                    platform: input.platform,
                    accountId: resolved.accountId,
                    accountLabel: displayLabel,
                    uid: uidHint,
                    candidateRef,
                    requestId:
                      input.requestId ??
                      (typeof rawInp.requestId === 'string' ? rawInp.requestId : null),
                    jobId: authoritativeJobKey,
                    jobTitle: authoritativeJobTitle,
                    sourcingChannel: resolvedSourcingChannel,
                    contactMeta: resumeContactMeta
                  })
                  .catch(() => null)
              : null
          // P0-10: Verify archive non-empty independently
          const archived =
            archivedRaw && archivedRaw.charCount > 0 && archivedRaw.fullText.trim().length > 0
              ? archivedRaw
              : null

          let imOnlineResumeExport: ZhilianAutoExportResult | null = null
          if (archived && captureBatchStore) {
            const finalChannel =
              resolvedSourcingChannel ??
              captureBatchStore.lookupSourcingChannelForSlot(
                input.platform,
                resolved.accountId,
                archived.uid,
                uidHint,
                candidateRef
              )
            const finalJobCtx = captureBatchStore.lookupCandidateJobContextForSlot(
              input.platform,
              resolved.accountId,
              archived.uid,
              uidHint,
              candidateRef
            )
            const finalJobKey =
              authoritativeJobKey ?? archived.jobId ?? finalJobCtx.jobKey
            const finalJobTitle = authoritativeJobTitle ?? finalJobCtx.jobTitle
            if (finalChannel || finalJobKey || finalJobTitle) {
              captureBatchStore.rememberCandidateContext(input.platform, archived.uid, {
                accountId: resolved.accountId,
                sourcingChannel: finalChannel,
                jobKey: finalJobKey,
                jobTitle: finalJobTitle
              })
            }
            // Pillar 1 North-Star Entry Gate: un-greeted recommend/search online resumes are archived
            // silently in TalentPoolStore and promoted to foreground CaptureBatchStore only on greet, IM, or attachment download.
            if (finalChannel === 'im') {
              await captureBatchStore
                .recordResumeCapture({
                  platform: input.platform,
                  accountId: resolved.accountId,
                  accountLabel: displayLabel,
                  uid: archived.uid,
                  capturedAt: archived.archivedAt,
                  jobKey: finalJobKey,
                  jobTitle: finalJobTitle,
                  sourcingChannel: finalChannel,
                  hasArchivedOriginalResume: true
                })
                .catch(() => undefined)
              // Item #251 Hook 2 (Workbench-Entry-Only): active IM Zhilian candidate enters foreground Workbench -> 1-time official PDF export
              if (input.platform === 'zhilian') {
                const resolvedZlRoute = asPlainObject(asPlainObject(result.data)?.resolvedResumeRoute)
                const validResumeNumberHint =
                  isValidZhilianResumeNumber(resolvedZlRoute?.resumeNumber) ??
                  isValidZhilianResumeNumber(candidateRef) ??
                  isValidZhilianResumeNumber(archived.candidateRef) ??
                  null
                imOnlineResumeExport = await maybeAutoExportZhilianOfficialPdf({
                  uid: archived.uid,
                  resolved,
                  displayLabel,
                  rawInput: rawInp,
                  jobKeyHint: finalJobKey,
                  resumeNumberHint: validResumeNumberHint,
                  enterScene: finalChannel === 'im' ? 'IM_SESSION' : 'RECOMMEND_TAB',
                  preferLiveRoute: true
                }).catch(() => ({
                  attempted: true,
                  ok: false,
                  format: 'pdf' as const,
                  status: 'failed' as const,
                  errorCode: 'ONLINE_EXPORT_ERROR'
                }))
              }
            }
          }

          const normalizedData = normalizePlatformCandidatePayload(input.platform, result.data, {
            candidateRef: archived?.candidateRef ?? candidateRef,
            uid: archived?.uid ?? uidHint
          })
          const bossResumeObj = asPlainObject(asPlainObject(result.data)?.resume)
          const bossGbi = asPlainObject(bossResumeObj?.geekBaseInfo)
          const bossEncryptGeekId = readFirstNonEmptyString(bossGbi, ['encryptGeekId'])
          const normObj =
            normalizedData && typeof normalizedData === 'object' && !Array.isArray(normalizedData)
              ? (normalizedData as Record<string, unknown>)
              : null
          const fallbackStructuredFullText =
            !normObj?.resumeText && !normObj?.fullText
              ? (archived?.fullText ?? resumeValidity.formattedText ?? null)
              : null
          const enriched = normObj
            ? {
                ...normObj,
                ...(bossEncryptGeekId ? { encryptGeekId: bossEncryptGeekId } : {}),
                ...(fallbackStructuredFullText ? { fullText: fallbackStructuredFullText } : {}),
                ...(imOnlineResumeExport ? { onlineResumeExport: imOnlineResumeExport } : {}),
                ...(archived
                  ? {
                      uid: archived.uid,
                      candidateRef: archived.candidateRef ?? candidateRef ?? archived.uid,
                      ...(archived.structured.baseInfo.name
                        ? { candidateName: archived.structured.baseInfo.name }
                        : {}),
                      archivedOriginalResume: {
                        archived: true,
                        platform: archived.platform,
                        uid: archived.uid,
                        charCount: archived.charCount,
                        sha256: archived.responseSha256,
                        archivedAt: archived.archivedAt
                      }
                    }
                  : {})
              }
            : normalizedData
          // C01: Unified primary vs side-effect outcome telemetry (opaque counts, 0 PII)
          roundProgressTracker.recordActionOutcome(
            resumeValidity.valid ? 'primary_succeeded' : 'primary_failed'
          )
          if (imOnlineResumeExport?.attempted) {
            if (imOnlineResumeExport.ok) {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_completed')
            } else if (
              imOnlineResumeExport.status === 'accepted' ||
              imOnlineResumeExport.status === 'pending' ||
              imOnlineResumeExport.status === 'create_outcome_unknown' ||
              imOnlineResumeExport.errorCode === 'EXPORT_ACCEPTED_PENDING_FETCH' ||
              imOnlineResumeExport.errorCode === 'EXPORT_CREATE_OUTCOME_UNKNOWN'
            ) {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_deferred')
            } else {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_failed')
            }
          }
          const cachedResumeJobKeyForAlias =
            slotCachedJobHint?.jobKey &&
            (!authoritativeJobKey ||
              slotCachedJobHint.jobKey === authoritativeJobKey ||
              isNumericEncryptedJobIdPair(authoritativeJobKey, slotCachedJobHint.jobKey))
              ? slotCachedJobHint.jobKey
              : null
          const baseResumeAliasJobIds = collectDistinctJobIds(
            authoritativeJobKey,
            cachedResumeJobKeyForAlias,
            readFirstNonEmptyString(resolvedCandObj, ['encryptJobId', 'jobId', 'jobNumber']),
            readFirstNonEmptyString(rawInp, ['jobId']),
            readFirstNonEmptyString(rawInp, ['encryptJobId']),
            readFirstNonEmptyString(rawInp, ['jobNumber']),
            readFirstNonEmptyString(resDataObj, ['jobId']),
            readFirstNonEmptyString(resDataObj, ['encryptJobId']),
            readFirstNonEmptyString(resDataObj, ['jobNumber']),
            readFirstNonEmptyString(bossResumeObj, ['encryptJobId', 'jobId'])
          )
          const knownResumeJobCtx = await resolveKnownJobContextForSlot(
            input.platform,
            resolved.accountId,
            baseResumeAliasJobIds,
            authoritativeJobTitle
          )
          const resumeAliasJobIds = knownResumeJobCtx.aliasJobIds
          const finalResumeJobTitle = knownResumeJobCtx.jobTitle
          const roundProgress = resumeValidity.valid
            ? recordRoundEvent(input.platform, resolved.accountId, {
                kind: 'resume_read',
                jobId: authoritativeJobKey,
                aliasJobIds: resumeAliasJobIds,
                jobTitle: finalResumeJobTitle
              })
            : null
          if (resumeValidity.valid) {
            widePoolSpinTracker.recordResumeRead({
              sessionId: getAmbientSessionKey(), platform: input.platform,
              accountId: resolved.accountId, jobId: authoritativeJobKey
            })
          }
          const enrichedWithProgress =
            enriched && typeof enriched === 'object' && !Array.isArray(enriched)
              ? {
                  ...(enriched as Record<string, unknown>),
                  ...(roundProgress
                    ? { roundProgress, progressBanner: roundProgress.progressBanner }
                    : {})
                }
              : enriched
          return formatAccountCliToolResult({ ...result, data: enrichedWithProgress }, resolved)
        }
        // Item #764 P0-2: Read-only `recruit_channel_resume` MUST NEVER be mis-killed by outbound reserve!
        // 1) If upstream CLI returned OUTBOUND_RESERVE_BUDGET_REACHED or *_SAFETY_BUDGET_REACHED and the
        //    candidate's verified full online resume is already archived locally in TalentPoolStore,
        //    seamlessly serve the local verified archive without failing or terminating the round!
        // 2) NEVER call `enrichOutboundReserveIfTriggered` on read-only resume (do not mark round outbound_reserve_reached).
        const isResumeReserveOrSafetyBlock =
          typeof result.errorCode === 'string' &&
          (/OUTBOUND_RESERVE_BUDGET_REACHED$/i.test(result.errorCode) ||
            /_SAFETY_BUDGET_REACHED$/i.test(result.errorCode))
        if (isResumeReserveOrSafetyBlock && talentPoolStore) {
          const fallbackKeys = [preUidHint, preCandidateRef].filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0
          )
          for (const fk of fallbackKeys) {
            const localResume = await talentPoolStore
              .readOriginalResume(fk, input.platform, resolved.accountId)
              .catch(() => null)
            if (localResume && localResume.charCount > 0 && localResume.fullText.trim().length > 0) {
              const fallbackJobCtx = await resolveKnownJobContextForSlot(
                input.platform,
                resolved.accountId,
                collectDistinctJobIds(resolvedJobKey, localResume.jobId),
                resolvedJobTitleHint
              )
              const roundProgress = recordRoundEvent(input.platform, resolved.accountId, {
                kind: 'resume_read',
                jobId: resolvedJobKey ?? localResume.jobId ?? null,
                aliasJobIds: fallbackJobCtx.aliasJobIds,
                jobTitle: fallbackJobCtx.jobTitle
              })
              roundProgressTracker.recordActionOutcome('primary_succeeded')
              return formatAccountCliToolResult(
                {
                  ok: true,
                  exitCode: 0,
                  category: 'success',
                  data: {
                    platform: input.platform,
                    uid: localResume.uid,
                    candidateRef: localResume.candidateRef ?? preCandidateRef ?? localResume.uid,
                    ...(localResume.structured.baseInfo.name
                      ? { candidateName: localResume.structured.baseInfo.name }
                      : {}),
                    fullText: localResume.fullText,
                    resumeText: localResume.fullText,
                    structured: localResume.structured,
                    servedFromLocalArchiveFallback: true,
                    bypassedBudgetCode: result.errorCode,
                    archivedOriginalResume: {
                      archived: true,
                      platform: localResume.platform,
                      uid: localResume.uid,
                      charCount: localResume.charCount,
                      sha256: localResume.responseSha256,
                      archivedAt: localResume.archivedAt
                    },
                    roundProgress,
                    progressBanner: roundProgress.progressBanner
                  },
                  errorCode: null,
                  errorMessage: null,
                  rawStdout: '',
                  rawStderr: '',
                  signal: {
                    exitCode: 0,
                    category: 'success',
                    kind: 'none',
                    isRiskBlocked: false,
                    isAuthLost: false,
                    retryable: false,
                    code: 'LOCAL_ARCHIVE_FALLBACK_OK',
                    chineseReason: '已从本地留痕人才库命中完整在线简历，绕开外发预留拦截'
                  },
                  durationMs: result.durationMs
                },
                resolved
              )
            }
          }
        }
        roundProgressTracker.recordActionOutcome('primary_failed')
        if (result.errorCode === 'ZHILIAN_RESUME_COMPANY_ACCESS_DENIED') {
          return formatAccountCliToolResult(
            {
              ...result,
              data: {
                ...(asPlainObject(result.data) ?? {}),
                skipCandidate: true,
                accountBlocked: false,
                errorCode: 'ZHILIAN_RESUME_COMPANY_ACCESS_DENIED'
              }
            },
            resolved
          )
        }
        if (isResumeReserveOrSafetyBlock) {
          return formatAccountCliToolResult(
            {
              ...result,
              data: {
                ...(asPlainObject(result.data) ?? {}),
                isReadOnlyResumeReserveBlock: /OUTBOUND_RESERVE_BUDGET_REACHED$/i.test(
                  result.errorCode ?? ''
                ),
                doNotEndRound: /OUTBOUND_RESERVE_BUDGET_REACHED$/i.test(result.errorCode ?? '')
              }
            },
            resolved
          )
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  /**
   * Item #720 R4-P1-1 & R4-P1-2: Centralized persistent candidate ownership & equivalence graph
   * scoped strictly to `(platform, normalizedAccountId)` across BOTH `TalentPoolStore` AND
   * `InboxReconcileStore` (+ SQLite ledger), NEVER poisoned by volatile runner caches!
   * - Unifies explicitly linked IDs on the same candidate record (e.g. search UID `kxvQ*` + numeric IM UID)
   *   via Union-Find BEFORE checking conflicts (eliminates false 2-candidate conflicts on same candidate!).
   * - Authoritatively resolves persistent ownership (`TalentPoolStore` first, then `InboxReconcileStore` + SQLite)
   *   so volatile cache writes can NEVER override or hijack a TalentPool-only candidate alias!
   */
  const buildPersistentCandidateOwnershipGraph = async (
    platform: PlatformId,
    accountId: string,
    slot: { workspaceDir: string; sessionPath?: string; stateRoot?: string }
  ) => {
    const cleanAccount = accountId?.trim() || 'default'
    const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
    const [poolListed, persistedAliases, slotThreads, baseLedger] = await Promise.all([
      effectivePool.listTalentPool({ platform, accountId: cleanAccount }).catch(() => ({ items: [] })),
      inboxReconcileStore.getAliasesForSlot(platform, cleanAccount).catch(() => new Map<string, string>()),
      inboxReconcileStore.listThreadsForSlot(platform, cleanAccount).catch(() => []),
      inspectLocalCandidateLedger(platform, slot.workspaceDir, effectivePool, cleanAccount).catch(() => null)
    ])

    const ufParent = new Map<string, string>()
    const knownTokens = new Set<string>()
    const ufFind = (x: string): string => {
      if (!ufParent.has(x)) {
        ufParent.set(x, x)
        return x
      }
      let root = x
      while (ufParent.get(root) !== root) {
        root = ufParent.get(root)!
      }
      let curr = x
      while (curr !== root) {
        const next = ufParent.get(curr)!
        ufParent.set(curr, root)
        curr = next
      }
      return root
    }

    // 1. Authoritative TalentPoolStore candidate records FIRST: union EVERY explicitly linked ID on each candidate
    const poolOwnerRootByToken = new Map<string, string>()
    // Item #720 R6-P1-1: Track authoritative TalentPool owner per UF component root AND distinct thread UIDs
    // per UF component root so NO reconcile alias or shared ref can EVER transitively merge two distinct
    // TalentPool candidates OR two distinct IM threads!
    const poolOwnerForUfRoot = new Map<string, string>()
    const threadUidForUfRoot = new Map<string, string>()
    const ufUnionSafe = (
      canonical: string,
      member: string,
      opts?: { fromAuthoritativePool?: boolean }
    ): boolean => {
      if (!canonical || !member) return false
      knownTokens.add(canonical)
      knownTokens.add(member)
      const rCanon = ufFind(canonical)
      const rMem = ufFind(member)
      if (rCanon === rMem) return true
      const poolCanon = poolOwnerForUfRoot.get(rCanon) ?? null
      const poolMem = poolOwnerForUfRoot.get(rMem) ?? null
      if (poolCanon && poolMem && poolCanon !== poolMem) {
        return false
      }
      if (!opts?.fromAuthoritativePool) {
        const thCanon = threadUidForUfRoot.get(rCanon) ?? null
        const thMem = threadUidForUfRoot.get(rMem) ?? null
        if (thCanon && thMem && thCanon !== thMem) {
          return false
        }
      }
      ufParent.set(rMem, rCanon)
      const mergedPool = poolCanon ?? poolMem
      if (mergedPool) poolOwnerForUfRoot.set(rCanon, mergedPool)
      const mergedThread = threadUidForUfRoot.get(rCanon) ?? threadUidForUfRoot.get(rMem) ?? null
      if (mergedThread) threadUidForUfRoot.set(rCanon, mergedThread)
      return true
    }

    const registerPoolRecordTokens = (canonicalUid: string, linked: ReadonlyArray<string | null | undefined>) => {
      const cleanCanon = canonicalUid.trim()
      if (!cleanCanon) return
      knownTokens.add(cleanCanon)
      const canonRoot = ufFind(cleanCanon)
      poolOwnerRootByToken.set(cleanCanon, canonRoot)
      poolOwnerForUfRoot.set(canonRoot, cleanCanon)
      for (const raw of linked) {
        const tok = typeof raw === 'string' ? raw.trim() : ''
        if (!tok || tok === cleanCanon) continue
        const existingPoolOwner = poolOwnerRootByToken.get(tok)
        if (existingPoolOwner && ufFind(existingPoolOwner) !== ufFind(cleanCanon)) continue
        if (ufUnionSafe(cleanCanon, tok, { fromAuthoritativePool: true })) {
          poolOwnerRootByToken.set(tok, ufFind(cleanCanon))
        }
      }
    }

    for (const item of poolListed.items ?? []) {
      const uid = String(item.uid ?? '').trim()
      if (!uid) continue
      const itemAcc = (typeof item.accountId === 'string' && item.accountId.trim()) || 'default'
      if (itemAcc !== cleanAccount) continue
      const rec = item as unknown as Record<string, unknown>
      const linked: Array<string | null | undefined> = [
        typeof item.candidateRef === 'string' ? item.candidateRef : null,
        typeof item.candidateId === 'string' ? item.candidateId : null,
        typeof item.resumeId === 'string' ? item.resumeId : null,
        typeof rec.encodeUsercId === 'string' ? rec.encodeUsercId : null,
        ...(Array.isArray(item.aliases) ? item.aliases : [])
      ]
      registerPoolRecordTokens(uid, linked)
    }

    // 2. InboxReconcileStore persisted threads & aliases (strictly excluding refs shared across >1 distinct threads
    //    AND forbidding transitive merges across distinct TalentPool candidates or distinct threads!)
    const threadByUid = new Map<string, (typeof slotThreads)[number]>()
    const threadRefCounts = new Map<string, Set<string>>()
    for (const th of slotThreads) {
      threadByUid.set(th.uid, th)
      knownTokens.add(th.uid)
      const thRoot = ufFind(th.uid)
      if (!threadUidForUfRoot.has(thRoot)) {
        threadUidForUfRoot.set(thRoot, th.uid)
      }
      if (th.candidateRef && th.candidateRef !== th.uid) {
        let owners = threadRefCounts.get(th.candidateRef)
        if (!owners) {
          owners = new Set<string>()
          threadRefCounts.set(th.candidateRef, owners)
        }
        owners.add(th.uid)
      }
    }
    const ambiguousThreadRefs = new Set<string>()
    for (const [refTok, owners] of threadRefCounts.entries()) {
      if (owners.size > 1) ambiguousThreadRefs.add(refTok)
    }
    for (const th of slotThreads) {
      if (
        th.candidateRef &&
        th.candidateRef !== th.uid &&
        !ambiguousThreadRefs.has(th.candidateRef)
      ) {
        const poolRef = poolOwnerRootByToken.get(th.candidateRef)
        const poolTh = poolOwnerRootByToken.get(th.uid)
        if (!poolRef || (poolTh && ufFind(poolRef) === ufFind(poolTh))) {
          ufUnionSafe(th.uid, th.candidateRef)
        }
      }
    }
    for (const [alias, uid] of persistedAliases.entries()) {
      if (!alias || !uid) continue
      knownTokens.add(uid)
      ufFind(uid)
      if (alias === uid || ambiguousThreadRefs.has(alias)) continue
      const poolAlias = poolOwnerRootByToken.get(alias)
      const poolUid = poolOwnerRootByToken.get(uid)
      if (poolAlias && (!poolUid || ufFind(poolAlias) !== ufFind(poolUid))) {
        // Authoritative TalentPool ownership of `alias` beats a stale/conflicting reconcile alias!
        continue
      }
      ufUnionSafe(uid, alias)
    }

    // 3. Persistent SQLite / TalentPool ledger index (built WITHOUT volatile runner cache)
    if (baseLedger) {
      for (const [alias, uid] of baseLedger.aliasToUid.entries()) {
        if (!alias || !uid) continue
        knownTokens.add(uid)
        ufFind(uid)
        if (alias === uid || ambiguousThreadRefs.has(alias)) continue
        const poolAlias = poolOwnerRootByToken.get(alias)
        const poolUid = poolOwnerRootByToken.get(uid)
        if (poolAlias && (!poolUid || ufFind(poolAlias) !== ufFind(poolUid))) continue
        ufUnionSafe(uid, alias)
      }
      for (const uid of [
        ...baseLedger.verifiedAttachmentUids,
        ...baseLedger.greetedUids.keys(),
        ...baseLedger.inboundUids,
        ...baseLedger.poolUids.keys()
      ]) {
        if (uid) {
          knownTokens.add(uid)
          ufFind(uid)
        }
      }
    }

    const hydratedDirectLookups = new Set<string>()
    const ensureDirectPoolHydrated = async (tok: string): Promise<void> => {
      if (!tok || hydratedDirectLookups.has(tok)) return
      hydratedDirectLookups.add(tok)
      const detail = await effectivePool
        .getTalentPoolCandidate(tok, platform, cleanAccount)
        .catch(() => null)
      if (
        detail &&
        detail.profile.platform === platform &&
        (detail.profile.accountId?.trim() || 'default') === cleanAccount
      ) {
        registerPoolRecordTokens(detail.profile.uid, [
          detail.profile.candidateRef,
          detail.profile.candidateId,
          detail.profile.resumeId,
          detail.profile.encodeUsercId,
          ...(detail.profile.aliases ?? [])
        ])
      }
    }

    const resolveCanonicalOwner = async (tok: string): Promise<string | null> => {
      const clean = tok.trim()
      if (!clean) return null
      await ensureDirectPoolHydrated(clean)
      const poolRoot = poolOwnerRootByToken.get(clean)
      if (poolRoot) return ufFind(poolRoot)
      if (knownTokens.has(clean)) return ufFind(clean)
      return null
    }

    const resolveCanonicalOwnerSync = (tok: string): string | null => {
      const clean = tok.trim()
      if (!clean) return null
      const poolRoot = poolOwnerRootByToken.get(clean)
      if (poolRoot) return ufFind(poolRoot)
      if (knownTokens.has(clean)) return ufFind(clean)
      return null
    }

    const isAliasConflictingWithTarget = async (
      aliasTok: string,
      targetTok: string
    ): Promise<{ conflict: boolean; owner: string | null }> => {
      const cleanAlias = aliasTok.trim()
      const cleanTarget = targetTok.trim()
      if (!cleanAlias || !cleanTarget || cleanAlias === cleanTarget) {
        return { conflict: false, owner: null }
      }
      const aliasOwner = await resolveCanonicalOwner(cleanAlias)
      if (!aliasOwner) return { conflict: false, owner: null }
      const targetOwner = await resolveCanonicalOwner(cleanTarget)
      if (targetOwner) {
        return { conflict: aliasOwner !== targetOwner, owner: aliasOwner }
      }
      return { conflict: aliasOwner !== cleanTarget, owner: aliasOwner }
    }

    const isAliasConflictingWithTargetSync = (
      aliasTok: string,
      targetTok: string
    ): { conflict: boolean; owner: string | null } => {
      const cleanAlias = aliasTok.trim()
      const cleanTarget = targetTok.trim()
      if (!cleanAlias || !cleanTarget || cleanAlias === cleanTarget) {
        return { conflict: false, owner: null }
      }
      const aliasOwner = resolveCanonicalOwnerSync(cleanAlias)
      if (!aliasOwner) return { conflict: false, owner: null }
      const targetOwner = resolveCanonicalOwnerSync(cleanTarget)
      if (targetOwner) {
        return { conflict: aliasOwner !== targetOwner, owner: aliasOwner }
      }
      return { conflict: aliasOwner !== cleanTarget, owner: aliasOwner }
    }

    const getLinkedTokensForCandidate = async (tok: string): Promise<string[]> => {
      const clean = tok.trim()
      if (!clean) return []
      const root = await resolveCanonicalOwner(clean)
      if (!root) return [clean]
      const members = new Set<string>([clean, root])
      for (const known of knownTokens) {
        if (ufFind(known) === root) {
          members.add(known)
        }
      }
      for (const [poolTok, poolRoot] of poolOwnerRootByToken.entries()) {
        if (ufFind(poolRoot) === root) {
          members.add(poolTok)
        }
      }
      return [...members]
    }

    return {
      persistedAliases,
      slotThreads,
      threadByUid,
      baseLedger,
      resolveCanonicalOwner,
      resolveCanonicalOwnerSync,
      getLinkedTokensForCandidate,
      isAliasConflictingWithTarget,
      isAliasConflictingWithTargetSync
    }
  }

  const evictConflictingRunnerAlias = async (
    platform: PlatformId,
    slot: { workspaceDir: string; sessionPath?: string; stateRoot?: string },
    alias: string,
    conflictingUid?: string
  ): Promise<void> => {
    if (platform !== 'zhilian' || typeof cliRunner.evictZhilianSlotAlias !== 'function') return
    if (typeof cliRunner.runWithAccountSlot === 'function') {
      await cliRunner
        .runWithAccountSlot(
          slot as Parameters<typeof cliRunner.runWithAccountSlot>[0],
          async () => {
            cliRunner.evictZhilianSlotAlias(alias, conflictingUid)
          }
        )
        .catch(() => undefined)
    } else {
      cliRunner.evictZhilianSlotAlias(alias, conflictingUid)
    }
  }

  const loadSlotAliasesForAttachments = async (
    platform: PlatformId,
    accountId: string,
    slot: { workspaceDir: string; sessionPath?: string; stateRoot?: string },
    ownershipGraph?: Awaited<ReturnType<typeof buildPersistentCandidateOwnershipGraph>>
  ): Promise<Map<string, string>> => {
    const graph =
      ownershipGraph ?? (await buildPersistentCandidateOwnershipGraph(platform, accountId, slot))
    const extraAliases = new Map<string, string>()
    // Persisted InboxReconcileStore aliases FIRST (skipping any alias owned by a different TalentPool candidate)
    for (const [alias, uid] of graph.persistedAliases.entries()) {
      const check = graph.isAliasConflictingWithTargetSync(alias, uid)
      if (!check.conflict) {
        extraAliases.set(alias, uid)
      }
    }
    // Volatile Zhilian runner aliases ONLY as fallback when persistent stores do NOT assign that alias to another candidate!
    if (platform === 'zhilian' && typeof cliRunner.exportZhilianSlotAliases === 'function') {
      const slotRuntimeAliases =
        typeof cliRunner.runWithAccountSlot === 'function'
          ? await cliRunner.runWithAccountSlot(
              slot as Parameters<typeof cliRunner.runWithAccountSlot>[0],
              async () => cliRunner.exportZhilianSlotAliases()
            )
          : cliRunner.exportZhilianSlotAliases()
      for (const [alias, uid] of slotRuntimeAliases.entries()) {
        if (extraAliases.has(alias)) continue
        const check = graph.isAliasConflictingWithTargetSync(alias, uid)
        if (check.conflict) {
          await evictConflictingRunnerAlias(platform, slot, alias, uid)
          continue
        }
        extraAliases.set(alias, uid)
      }
    }
    return extraAliases
  }

  const readSafeEvidenceFileMetadata = async (
    evidencePath: string | null | undefined,
    workspaceDir: string
  ): Promise<{ attachmentId: string | null; uid: string | null; candidateRef: string | null }> => {
    const empty = { attachmentId: null, uid: null, candidateRef: null }
    const raw = typeof evidencePath === 'string' ? evidencePath.trim() : ''
    if (!raw || !path.isAbsolute(raw) || raw.includes('\0')) return empty
    const resolvedWs = path.resolve(workspaceDir)
    const resolvedFile = path.resolve(raw)
    if (resolvedFile !== resolvedWs && !resolvedFile.startsWith(`${resolvedWs}${path.sep}`)) {
      return empty
    }
    try {
      const stat = await fs.lstat(resolvedFile)
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > 128 * 1024) {
        return empty
      }
      const parsed = JSON.parse(await fs.readFile(resolvedFile, 'utf8')) as unknown
      const obj = asPlainObject(parsed)
      const reqObj = asPlainObject(obj?.request)
      const reqBody = asPlainObject(reqObj?.body)
      const dataObj = asPlainObject(obj?.data)
      const attachmentId =
        readFirstNonEmptyString(obj, ['attachmentId', 'attachmentIdText', 'fileId', 'attachmentMessageId']) ??
        readFirstNonEmptyString(reqObj, ['attachmentId', 'attachmentIdText', 'fileId']) ??
        readFirstNonEmptyString(reqBody, ['attachmentId', 'attachmentIdText', 'fileId']) ??
        readFirstNonEmptyString(dataObj, ['attachmentId', 'attachmentIdText', 'fileId']) ??
        null
      const uid =
        readFirstNonEmptyString(obj, ['uid', 'userId', 'geekId', 'candidateId']) ??
        readFirstNonEmptyString(reqObj, ['uid', 'userId', 'geekId', 'candidateId']) ??
        readFirstNonEmptyString(reqBody, ['uid', 'userId', 'geekId', 'candidateId']) ??
        readFirstNonEmptyString(dataObj, ['uid', 'userId', 'geekId', 'candidateId']) ??
        null
      const candidateRef =
        readFirstNonEmptyString(obj, ['candidateRef', 'resumeNumber', 'securityId']) ??
        readFirstNonEmptyString(reqObj, ['candidateRef', 'resumeNumber', 'securityId']) ??
        readFirstNonEmptyString(reqBody, ['candidateRef', 'resumeNumber', 'securityId']) ??
        readFirstNonEmptyString(dataObj, ['candidateRef', 'resumeNumber', 'securityId']) ??
        null
      return { attachmentId, uid, candidateRef }
    } catch {
      return empty
    }
  }

  const readAttachmentIdFromSafeEvidenceFile = async (
    evidencePath: string | null | undefined,
    workspaceDir: string
  ): Promise<string | null> => {
    const meta = await readSafeEvidenceFileMetadata(evidencePath, workspaceDir)
    return meta.attachmentId
  }

  /** Item #720 R3-P1-2: Unified conversation/summary timestamp extractor covering ALL platform row variants. */
  const extractConversationRowTimestampMs = (row: Record<string, unknown>): number | null => {
    const convSummary = asPlainObject(row.conversationSummary)
    const lastMsgObj = asPlainObject(row.lastMessage)
    const latestMsgObj = asPlainObject(row.latestMessage)
    const lastSentenceObj = asPlainObject(row.lastSentence)
    const candidates: unknown[] = [
      row.lastSendTime,
      row.sendTime,
      row.lastMsgTime,
      row.latestMsgTime,
      row.lastMessageTime,
      row.latestMessageTime,
      row.lastChatTime,
      row.msgTime,
      row.messageTime,
      row.lastTime,
      row.lastActiveTime,
      row.timestamp,
      row.updateTime,
      row.updatedAt,
      convSummary?.lastMsgTime,
      convSummary?.latestMsgTime,
      convSummary?.lastSendTime,
      convSummary?.sendTime,
      convSummary?.lastMessageTime,
      convSummary?.latestMessageTime,
      convSummary?.timestamp,
      convSummary?.updatedAt,
      lastMsgObj?.sendTime,
      lastMsgObj?.msgTime,
      lastMsgObj?.timestamp,
      lastMsgObj?.createdAt,
      latestMsgObj?.sendTime,
      latestMsgObj?.msgTime,
      latestMsgObj?.timestamp,
      latestMsgObj?.createdAt,
      lastSentenceObj?.sendTime,
      lastSentenceObj?.msgTime,
      lastSentenceObj?.timestamp
    ]
    let maxMs: number | null = null
    for (const rawVal of candidates) {
      const parsedMs = parseLooseTimestampMs(rawVal)
      if (parsedMs !== null && (maxMs === null || parsedMs > maxMs)) {
        maxMs = parsedMs
      }
    }
    return maxMs
  }

  /** Item #720 R3-P1-1 / R5-P1-2: Pre-download fail-closed candidate identity conflict detector + linked equivalence resolver (runs BEFORE dedup AND BEFORE CLI!). */
  const detectDownloadCandidateIdentityConflict = async (params: {
    platform: PlatformId
    accountId: string
    slot: { workspaceDir: string; sessionPath?: string; stateRoot?: string }
    primaryUidHints: readonly (string | null | undefined)[]
    secondaryRefHints: readonly (string | null | undefined)[]
    sourceEvidencePath?: string | null
  }): Promise<{ conflict: boolean; reason: string | null; linkedUids: string[] }> => {
    const cleanAccount = params.accountId?.trim() || 'default'
    const primaryUids = [
      ...new Set(
        params.primaryUidHints
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter((v): v is string => Boolean(v))
      )
    ]
    const secondaryRefs = [
      ...new Set(
        params.secondaryRefHints
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter((v): v is string => Boolean(v))
      )
    ]
    const evMeta = params.sourceEvidencePath
      ? await readSafeEvidenceFileMetadata(params.sourceEvidencePath, params.slot.workspaceDir)
      : { attachmentId: null, uid: null, candidateRef: null }
    if (evMeta.uid && !primaryUids.includes(evMeta.uid)) {
      primaryUids.push(evMeta.uid)
    }
    if (evMeta.candidateRef && !secondaryRefs.includes(evMeta.candidateRef)) {
      secondaryRefs.push(evMeta.candidateRef)
    }
    const allTokens = [...new Set([...primaryUids, ...secondaryRefs])]
    if (allTokens.length === 0) return { conflict: false, reason: null, linkedUids: [] }

    const ownership = await buildPersistentCandidateOwnershipGraph(
      params.platform,
      cleanAccount,
      params.slot
    )

    if (allTokens.length === 1) {
      const linkedUids = await ownership.getLinkedTokensForCandidate(allTokens[0]!)
      return { conflict: false, reason: null, linkedUids }
    }

    const ownerByToken = new Map<string, string | null>()
    const knownOwners = new Set<string>()
    for (const tok of allTokens) {
      const owner = await ownership.resolveCanonicalOwner(tok)
      ownerByToken.set(tok, owner)
      if (owner) knownOwners.add(owner)
    }

    // 1. Two or more caller identity tokens resolve to DIFFERENT canonical candidates
    // (explicitly linked search UID + numeric IM UID on the same candidate record have ALREADY
    // collapsed to the exact same canonical root via Union-Find, so zero false conflicts!)
    if (knownOwners.size > 1) {
      return {
        conflict: true,
        reason: `候选人身份冲突：传入标识（${allTokens.join(' / ')}）指向了多个不同候选人（${[...knownOwners].join(' vs ')}），已阻断下载并禁止跨候选人写入档案或别名。`,
        linkedUids: []
      }
    }

    // 2. Multiple explicit primary UIDs that are not explicitly linked to the same candidate
    if (primaryUids.length > 1) {
      const soleOwner = knownOwners.size === 1 ? [...knownOwners][0]! : null
      const allBelongToSole =
        soleOwner !== null && primaryUids.every((p) => ownerByToken.get(p) === soleOwner)
      if (!allBelongToSole) {
        return {
          conflict: true,
          reason: `候选人身份冲突：传入了多个不一致的主标识（${primaryUids.join(' vs ')}），已阻断下载。`,
          linkedUids: []
        }
      }
    }

    // 3. A secondary ref (candidateRef / resumeNumber / securityId) belongs to existing Candidate X,
    //    while caller supplied an explicit primary UID Y that is NOT linked to Candidate X!
    if (knownOwners.size === 1 && primaryUids.length > 0) {
      const soleOwner = [...knownOwners][0]!
      const ownedBySecondaryRef = secondaryRefs.some((ref) => ownerByToken.get(ref) === soleOwner)
      if (ownedBySecondaryRef) {
        for (const prim of primaryUids) {
          if (ownerByToken.get(prim) !== soleOwner) {
            return {
              conflict: true,
              reason: `候选人身份冲突：candidateRef/引用已归属现有候选人 ${soleOwner}，与当前目标 uid=${prim} 不一致，已阻断下载以防止错归档他人简历或串写别名。`,
              linkedUids: []
            }
          }
        }
      }
    }

    const linkedSet = new Set<string>(allTokens)
    for (const tok of allTokens) {
      for (const eq of await ownership.getLinkedTokensForCandidate(tok)) {
        linkedSet.add(eq)
      }
    }
    return { conflict: false, reason: null, linkedUids: [...linkedSet] }
  }

  const parseNonNegativeSafeInt = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const n = Number(value.trim())
      if (Number.isSafeInteger(n) && n >= 0) return n
    }
    return null
  }

  const parseLooseTimestampMs = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value < 1e11 ? Math.trunc(value * 1000) : Math.trunc(value)
    }
    if (typeof value === 'string' && value.trim()) {
      const s = value.trim()
      if (/^\d+$/.test(s)) {
        const n = Number(s)
        if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n)
      }
      const parsed = Date.parse(s)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return null
  }

  const verifyArchivedAttachmentFileIntegrity = async (
    filePath: string,
    expected: {
      sha256?: string | null
      sizeBytes?: number | null
      filename?: string | null
      mimeType?: string | null
    }
  ): Promise<boolean> => {
    try {
      const st = await fs.lstat(filePath)
      if (st.isSymbolicLink() || !st.isFile() || st.size < 32) return false
      if (
        typeof expected.sizeBytes === 'number' &&
        Number.isFinite(expected.sizeBytes) &&
        expected.sizeBytes > 0 &&
        st.size !== expected.sizeBytes
      ) {
        return false
      }
      const bytes = await fs.readFile(filePath)
      if (bytes.byteLength < 32) return false
      if (
        typeof expected.sizeBytes === 'number' &&
        Number.isFinite(expected.sizeBytes) &&
        expected.sizeBytes > 0 &&
        bytes.byteLength !== expected.sizeBytes
      ) {
        return false
      }
      const expSha = expected.sha256?.trim().toLowerCase() || null
      if (expSha && /^[a-f0-9]{64}$/.test(expSha)) {
        const actualSha = createHash('sha256').update(bytes).digest('hex').toLowerCase()
        if (actualSha !== expSha) return false
      }
      const ext = path.extname(expected.filename || filePath).toLowerCase()
      const mime = (expected.mimeType || '').toLowerCase()
      if (ext === '.pdf' || mime.includes('pdf')) {
        if (bytes.byteLength < 64) return false
        const head = bytes.subarray(0, 16).toString('latin1')
        const tail = bytes.subarray(Math.max(0, bytes.byteLength - 2048)).toString('latin1')
        if (!head.includes('%PDF-') || !tail.includes('%%EOF')) return false
      } else if (
        ext === '.docx' ||
        ext === '.xlsx' ||
        ext === '.pptx' ||
        ext === '.zip' ||
        mime.includes('officedocument') ||
        mime.includes('zip')
      ) {
        const isZip =
          bytes.byteLength >= 4 &&
          bytes[0] === 0x50 &&
          bytes[1] === 0x4b &&
          (bytes[2] === 0x03 || bytes[2] === 0x05) &&
          (bytes[3] === 0x04 || bytes[3] === 0x06)
        if (!isZip) return false
      } else if (ext === '.doc' || mime.includes('msword')) {
        const isOle =
          bytes.byteLength >= 8 &&
          bytes[0] === 0xd0 &&
          bytes[1] === 0xcf &&
          bytes[2] === 0x11 &&
          bytes[3] === 0xe0 &&
          bytes[4] === 0xa1 &&
          bytes[5] === 0xb1 &&
          bytes[6] === 0x1a &&
          bytes[7] === 0xe1
        const isZip =
          bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
        const headText = bytes.subarray(0, 32).toString('latin1').trimStart()
        const isRtfOrMarkup = headText.startsWith('{\\rtf') || headText.startsWith('<')
        if (!isOle && !isZip && !isRtfOrMarkup) return false
      } else if (ext === '.png' || mime === 'image/png') {
        const isPng =
          bytes.byteLength >= 8 &&
          bytes[0] === 0x89 &&
          bytes[1] === 0x50 &&
          bytes[2] === 0x4e &&
          bytes[3] === 0x47 &&
          bytes[4] === 0x0d &&
          bytes[5] === 0x0a &&
          bytes[6] === 0x1a &&
          bytes[7] === 0x0a
        if (!isPng) return false
      } else if (ext === '.jpg' || ext === '.jpeg' || mime === 'image/jpeg') {
        const isJpg =
          bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        if (!isJpg) return false
      } else if (ext === '.webp' || mime === 'image/webp') {
        const isWebp =
          bytes.byteLength >= 12 &&
          bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
          bytes.subarray(8, 12).toString('latin1') === 'WEBP'
        if (!isWebp) return false
      }
      return true
    } catch {
      return false
    }
  }

  const resolveExistingArchivedAttachmentMatch = async (params: {
    platform: PlatformId
    accountId: string
    slot: { workspaceDir: string; sessionPath?: string; stateRoot?: string }
    uidHints: readonly (string | null | undefined)[]
    requestedAttachmentId?: string | null
    requestedMessageId?: string | null
    requestedAttachmentIndex?: number | null
    requestedFilename?: string | null
    requestedSentAt?: unknown
    sourceEvidencePath?: string | null
    allowThreadTimestampMatch?: boolean
  }): Promise<{
    matched: boolean
    matchMode: 'attachment_id' | 'thread_timestamp' | 'none'
    attachmentId: string | null
    canonicalUid: string | null
    primaryImUid: string | null
    sha256: string | null
    archivedAt: string | null
    archivedAtMs: number | null
    filename: string | null
    filePath: string | null
    aliases: string[]
  }> => {
    const none = {
      matched: false,
      matchMode: 'none' as const,
      attachmentId: null,
      canonicalUid: null,
      primaryImUid: null,
      sha256: null,
      archivedAt: null,
      archivedAtMs: null,
      filename: null,
      filePath: null,
      aliases: [] as string[]
    }
    const cleanAccount = params.accountId?.trim() || 'default'
    const cleanHints = [
      ...new Set(
        params.uidHints
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter((v): v is string => Boolean(v))
      )
    ]
    // Item #720 P1-1: Strictly require candidate identity hints scoped to (platform, cleanAccount).
    // NEVER scan unrelated candidates by bare attachmentId!
    if (cleanHints.length === 0) return none
    let requestedAttId = params.requestedAttachmentId?.trim() || null
    if (!requestedAttId && params.sourceEvidencePath) {
      requestedAttId = await readAttachmentIdFromSafeEvidenceFile(
        params.sourceEvidencePath,
        params.slot.workspaceDir
      )
    }
    const requestedMsgId = params.requestedMessageId?.trim() || null
    const requestedIndex = parseNonNegativeSafeInt(params.requestedAttachmentIndex)
    const requestedFilename = params.requestedFilename?.trim() || null
    const requestedSentAtMs = parseLooseTimestampMs(params.requestedSentAt)

    const dedupOwnership = await buildPersistentCandidateOwnershipGraph(
      params.platform,
      cleanAccount,
      params.slot
    )
    const extraAliases = await loadSlotAliasesForAttachments(
      params.platform,
      cleanAccount,
      params.slot,
      dedupOwnership
    )
    const ledgerIndex = await inspectLocalCandidateLedger(
      params.platform,
      params.slot.workspaceDir,
      effectiveTalentPoolStore,
      cleanAccount,
      extraAliases
    )
    const matchedMetasByCanonical = new Map<
      string,
      NonNullable<NonNullable<typeof ledgerIndex.verifiedAttachmentMetaByUid> extends ReadonlyMap<string, infer V> ? V : never>
    >()
    for (const h of cleanHints) {
      const direct = ledgerIndex.verifiedAttachmentMetaByUid?.get(h)
      if (direct) {
        matchedMetasByCanonical.set(direct.canonicalUid, direct)
        continue
      }
      const canonical = ledgerIndex.resolveCanonicalUid(h, h)
      if (canonical) {
        const byCanonical = ledgerIndex.verifiedAttachmentMetaByUid?.get(canonical)
        if (byCanonical) {
          matchedMetasByCanonical.set(byCanonical.canonicalUid, byCanonical)
          continue
        }
      }
      const ownerRoot = await dedupOwnership.resolveCanonicalOwner(h)
      if (ownerRoot) {
        const byOwner = ledgerIndex.verifiedAttachmentMetaByUid?.get(ownerRoot)
        if (byOwner) {
          matchedMetasByCanonical.set(byOwner.canonicalUid, byOwner)
        }
      }
    }
    // Item #720 R2-P1-1: Refuse 0-network dedup whenever hints match 0 or >=2 distinct candidates!
    if (matchedMetasByCanonical.size !== 1) return none
    const verifiedMeta = [...matchedMetasByCanonical.values()][0]!
    if (!verifiedMeta.sha256 || verifiedMeta.accountId !== cleanAccount) return none

    // Item #720 R2-P1-1 / R4-P1-2: EVERY caller identity hint MUST belong to the SAME canonical candidate!
    // Explicitly linked IDs on the same candidate record (e.g. search UID + numeric IM UID) unify via
    // `dedupOwnership`, while conflicting hints from another candidate are strictly rejected!
    const verifiedTokenSet = new Set<string>([verifiedMeta.canonicalUid, ...verifiedMeta.aliases])
    const verifiedCanonicalRoot = await dedupOwnership.resolveCanonicalOwner(verifiedMeta.canonicalUid)
    for (const h of cleanHints) {
      if (verifiedTokenSet.has(h)) continue
      const resolvedCanon = ledgerIndex.resolveCanonicalUid(h, h)
      const aliasedSlot = extraAliases.get(h)
      const hintRoot = await dedupOwnership.resolveCanonicalOwner(h)
      const belongsToMatched = Boolean(
        (resolvedCanon && verifiedTokenSet.has(resolvedCanon)) ||
          (aliasedSlot && verifiedTokenSet.has(aliasedSlot)) ||
          (verifiedCanonicalRoot && hintRoot && hintRoot === verifiedCanonicalRoot)
      )
      if (!belongsToMatched) {
        return none
      }
    }

    const candidateDetail = await effectiveTalentPoolStore
      .getTalentPoolCandidate(verifiedMeta.canonicalUid, params.platform, cleanAccount)
      .catch(() => null)
    if (!candidateDetail) return none
    const detailAcc = candidateDetail.profile.accountId?.trim() || 'default'
    if (
      candidateDetail.profile.platform !== params.platform ||
      detailAcc !== cleanAccount ||
      candidateDetail.profile.uid !== verifiedMeta.canonicalUid
    ) {
      return none
    }

    // Never blind-append unverified caller hints into aliases or thread lookup!
    const threadLookupTokens = [...verifiedTokenSet]
    let matchedThread = null as Awaited<ReturnType<typeof inboxReconcileStore.getThread>>
    for (const tok of threadLookupTokens) {
      const th = await inboxReconcileStore
        .getThread(params.platform, cleanAccount, tok)
        .catch(() => null)
      if (th) {
        if (!matchedThread || (th.lastSeenMsgTimeMs ?? 0) > (matchedThread.lastSeenMsgTimeMs ?? 0)) {
          matchedThread = th
        }
      }
    }

    // Build exact per-version catalog so requesting A NEVER returns B and index 1 NEVER hits index 0!
    const profileAtt = candidateDetail.profile.attachment
    const versions: TalentPoolArchivedAttachmentVersion[] =
      Array.isArray(profileAtt.archivedVersions) && profileAtt.archivedVersions.length > 0
        ? [...profileAtt.archivedVersions]
        : verifiedMeta.archivedVersions.length > 0
          ? [...verifiedMeta.archivedVersions]
          : profileAtt.verified && profileAtt.archivedPath && profileAtt.sha256 && profileAtt.filename
            ? [
                {
                  // Item #720 R3-P1-3: Exact complete token equality only (no ambiguous prefix/substring match)
                  attachmentId: (() => {
                    const flatIds = [
                      ...new Set([
                        ...(profileAtt.attachmentIds ?? []),
                        ...verifiedMeta.attachmentIds
                      ].map((x) => x.trim()).filter(Boolean))
                    ]
                    if (flatIds.length === 1) return flatIds[0]!
                    if (flatIds.length === 0) return null
                    const baseName = path.basename(profileAtt.filename!).trim()
                    const ext = path.extname(baseName)
                    const stem = ext ? baseName.slice(0, -ext.length) : baseName
                    const exactStemMatches = flatIds.filter(
                      (id) => stem === id || baseName === id
                    )
                    if (exactStemMatches.length === 1) return exactStemMatches[0]!
                    const zhilianNum = /^(\d{10,24})(?:[-_.]|$)/.exec(baseName)?.[1] ?? null
                    if (zhilianNum) {
                      const zMatches = flatIds.filter((id) => id === zhilianNum)
                      if (zMatches.length === 1) return zMatches[0]!
                    }
                    const job51Match = /(51job-attachment:[a-f0-9]{64})/i.exec(baseName)?.[1] ?? null
                    if (job51Match) {
                      const jMatches = flatIds.filter(
                        (id) => id.toLowerCase() === job51Match.toLowerCase()
                      )
                      if (jMatches.length === 1) return jMatches[0]!
                    }
                    return null
                  })(),
                  messageId: null,
                  attachmentIndex: null,
                  filename: profileAtt.filename,
                  archivedPath: profileAtt.archivedPath,
                  sha256: profileAtt.sha256,
                  sizeBytes: profileAtt.sizeBytes ?? 0,
                  mimeType: profileAtt.mimeType ?? 'application/octet-stream',
                  sentAt: null,
                  archivedAt: profileAtt.archivedAt ?? verifiedMeta.archivedAt ?? ''
                }
              ]
            : []
    if (versions.length === 0) return none

    const matchesFilename = (v: TalentPoolArchivedAttachmentVersion): boolean => {
      if (!requestedFilename) return true
      return (
        path.basename(v.filename).toLowerCase() === path.basename(requestedFilename).toLowerCase()
      )
    }

    let matchedVersion: TalentPoolArchivedAttachmentVersion | null = null
    let matchMode: 'attachment_id' | 'thread_timestamp' | 'none' = 'none'

    const hasStrongImmutableId = Boolean(requestedAttId || requestedMsgId)
    if (hasStrongImmutableId) {
      // Item #720 R4-P1-3: Require exact recorded attachmentId / messageId match ONLY —
      // NEVER match arbitrary filename prefixes when version attachmentId is null/missing!
      for (let i = versions.length - 1; i >= 0; i--) {
        const v = versions[i]!
        const attMatch =
          !requestedAttId ||
          v.attachmentId === requestedAttId ||
          v.messageId === requestedAttId
        const msgMatch =
          !requestedMsgId || v.messageId === requestedMsgId || v.attachmentId === requestedMsgId
        const idxMatch = requestedIndex === null || v.attachmentIndex === requestedIndex
        if (attMatch && msgMatch && idxMatch && matchesFilename(v)) {
          matchedVersion = v
          matchMode = 'attachment_id'
          break
        }
      }
    } else if (params.allowThreadTimestampMatch === true) {
      // Item #720 R2-P1-2: Positional (BOSS attachmentIndex) or bare download MUST require positive
      // proof that the thread is settled with NO newer or uninspected activity since archive time!
      const threadSettled =
        matchedThread?.attachmentState === 'downloaded_verified' &&
        matchedThread.lastSeenMsgTimeMs != null &&
        matchedThread.lastHandledMsgTimeMs != null &&
        matchedThread.lastSeenMsgTimeMs <= matchedThread.lastHandledMsgTimeMs &&
        (matchedThread.replyTriageState === 'handled' || matchedThread.replyTriageState === 'none') &&
        (matchedThread.pendingAttachmentIds?.length ?? 0) === 0
      if (threadSettled && matchedThread?.lastSeenMsgTimeMs != null) {
        if (requestedIndex !== null) {
          for (let i = versions.length - 1; i >= 0; i--) {
            const v = versions[i]!
            if (v.attachmentIndex !== requestedIndex) continue
            const vArchMs = parseLooseTimestampMs(v.archivedAt)
            if (vArchMs === null || matchedThread.lastSeenMsgTimeMs > vArchMs) continue
            if (!matchesFilename(v)) continue
            if (requestedSentAtMs !== null && requestedSentAtMs > vArchMs + 60_000) continue
            matchedVersion = v
            matchMode = 'thread_timestamp'
            break
          }
        } else if (versions.length === 1) {
          const v = versions[0]!
          const vArchMs = parseLooseTimestampMs(v.archivedAt)
          if (
            vArchMs !== null &&
            matchedThread.lastSeenMsgTimeMs <= vArchMs &&
            matchesFilename(v) &&
            (requestedSentAtMs === null || requestedSentAtMs <= vArchMs + 60_000)
          ) {
            matchedVersion = v
            matchMode = 'thread_timestamp'
          }
        }
      }
    }

    if (!matchedVersion) return none

    // Item #720 P1-2: Strict on-disk integrity check (size, SHA-256, magic bytes).
    // Fail open to real re-download if missing, 1-byte, truncated, or corrupted!
    const fileHealthy = await verifyArchivedAttachmentFileIntegrity(matchedVersion.archivedPath, {
      sha256: matchedVersion.sha256,
      sizeBytes: matchedVersion.sizeBytes,
      filename: matchedVersion.filename,
      mimeType: matchedVersion.mimeType
    })
    if (!fileHealthy) return none

    const primaryImUid = matchedThread?.uid ?? cleanHints[0] ?? verifiedMeta.canonicalUid
    return {
      matched: true,
      matchMode,
      attachmentId:
        requestedAttId ?? requestedMsgId ?? matchedVersion.attachmentId ?? matchedVersion.messageId ?? null,
      canonicalUid: verifiedMeta.canonicalUid,
      primaryImUid,
      sha256: matchedVersion.sha256,
      archivedAt: matchedVersion.archivedAt || verifiedMeta.archivedAt,
      archivedAtMs: parseLooseTimestampMs(matchedVersion.archivedAt) ?? verifiedMeta.archivedAtMs,
      filename: matchedVersion.filename,
      filePath: matchedVersion.archivedPath,
      aliases: threadLookupTokens
    }
  }

  const channelAttachmentsTool: RecruitingToolDefinition<
    z.infer<typeof channelAttachmentsInputSchema>
  > = {
    name: 'recruit_channel_attachments',
    description:
      '跨平台只读查询候选人本人附件原件元数据或会话列表（支持 liepin / boss / zhilian / 51job 与可选 account 参数；智联 platform="zhilian" 下本工具按单个已知附件查签名下载元数据，非附件列表工具——必须先调 recruit_channel_history 核对候选人发来的 type 177 卡片，提取 jobNumber、resumeNumber、language 与原样字符串 attachmentIdText 映射为 attachmentId 后传入，严禁用 uid/简历号/在线导出任务号代替；mode="attachments" 仅限已建会话或有新来信候选人，严禁对未打招呼陌生人轮询，内置零网络门禁自动拦截，传 force=true 可强查；mode="conversations" 查会话列表，严禁扣点索要附件）。',
    readOnly: true,
    inputSchema: channelAttachmentsInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_attachments', { jobId: input.jobId, input: input.input })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: input.jobId,
        jobTitle: extractJobTitleHint(input.input),
        candidateHints: [
          input.uid,
          input.candidateRef,
          readFirstNonEmptyString(input.input, ['uid', 'userId', 'candidateRef', 'resumeNumber'])
        ],
        isWriteAction: false
      })
      const targetUidHint =
        input.uid ??
        readFirstNonEmptyString(input.input, ['uid', 'userId', 'geekId']) ??
        null
      const targetRefHint =
        input.candidateRef ??
        readFirstNonEmptyString(input.input, ['candidateRef', 'securityId', 'resumeNumber']) ??
        null
      const requestedAttachmentId =
        input.attachmentMessageId?.trim() ||
        readFirstNonEmptyString(input.input, [
          'attachmentIdText',
          'attachmentId',
          'attachmentMessageId',
          'fileId'
        ]) ||
        null

      // Item #306 + #404 + #720: Zero-HTTP pre-guard & already-archived same-version short-circuit
      if (input.mode !== 'conversations' && input.force !== true) {
        const extraAliases = await loadSlotAliasesForAttachments(
          input.platform,
          resolved.accountId,
          resolved.slot
        )
        const ledgerIndex = await inspectLocalCandidateLedger(
          input.platform,
          resolved.slot.workspaceDir,
          effectiveTalentPoolStore,
          resolved.accountId,
          extraAliases
        )
        if (requestedAttachmentId) {
          const archivedHit = await resolveExistingArchivedAttachmentMatch({
            platform: input.platform,
            accountId: resolved.accountId,
            slot: resolved.slot,
            uidHints: [targetUidHint, targetRefHint],
            requestedAttachmentId,
            allowThreadTimestampMatch: false
          }).catch(() => null)
          if (archivedHit?.matched && archivedHit.primaryImUid) {
            await inboxReconcileStore
              .markAttachmentVerified(
                input.platform,
                resolved.accountId,
                archivedHit.primaryImUid,
                archivedHit.sha256,
                undefined,
                {
                  attachmentId: requestedAttachmentId,
                  aliases: archivedHit.aliases,
                  archivedAtMs: archivedHit.archivedAtMs,
                  isHistoricalReplay: true
                }
              )
              .catch(() => undefined)
            const msg = `零网络跳过：该候选人的同版本附件简历原件（attachmentId=${requestedAttachmentId}）已于 ${archivedHit.archivedAt ?? '此前'} 核验归档至本地人才库，无需重复查询或下载（仅当候选人发送新 attachmentId 或传 force: true 时才重新拉取）。`
            return formatAccountCliToolResult(
              {
                ok: true,
                exitCode: 0,
                category: 'success',
                data: {
                  platform: input.platform,
                  skippedByGuard: true,
                  alreadyArchived: true,
                  code: 'ATTACHMENT_ALREADY_ARCHIVED',
                  attachmentId: requestedAttachmentId,
                  sha256: archivedHit.sha256,
                  archivedAt: archivedHit.archivedAt,
                  filename: archivedHit.filename,
                  localPath: archivedHit.filePath,
                  attachments: [],
                  message: msg
                },
                errorCode: null,
                errorMessage: null,
                rawStdout: '',
                rawStderr: '',
                signal: {
                  exitCode: 0,
                  category: 'success',
                  kind: 'none',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  code: 'ATTACHMENT_ALREADY_ARCHIVED',
                  chineseReason: msg
                },
                durationMs: 0
              },
              resolved
            )
          }
        }
        const slotInbox = recentInboxActivityBySlot.get(resolved.slotKey)
        const slotChecked = lastAttachmentCheckedBySlot.get(resolved.slotKey)
        const canonical = ledgerIndex.resolveCanonicalUid(targetUidHint, targetRefHint)
        const lastCheckedAtMs =
          (canonical ? slotChecked?.get(canonical) : undefined) ??
          (targetUidHint ? slotChecked?.get(targetUidHint) : undefined) ??
          (targetRefHint ? slotChecked?.get(targetRefHint) : undefined) ??
          null
        const guard = evaluateAttachmentsPreGuard({
          platform: input.platform,
          uid: targetUidHint,
          candidateRef: targetRefHint,
          ledgerIndex,
          recentInboxActivity: slotInbox,
          lastCheckedAtMs,
          force: input.force
        })
        if (!guard.allowed) {
          const roundProgress = recordRoundEvent(input.platform, resolved.accountId, {
            kind: 'invalid_attach_blocked'
          })
          return formatAccountCliToolResult(
            {
              ok: true,
              exitCode: 0,
              category: 'success',
              data: {
                platform: input.platform,
                skippedByGuard: true,
                code: guard.code,
                attachments: [],
                message: guard.message,
                roundProgress,
                progressBanner: roundProgress.progressBanner
              },
              errorCode: null,
              errorMessage: null,
              rawStdout: '',
              rawStderr: '',
              signal: {
                exitCode: 0,
                category: 'success',
                kind: 'none',
                isRiskBlocked: false,
                isAuthLost: false,
                code: guard.code ?? 'OK',
                chineseReason: guard.message ?? '零网络门禁跳过'
              },
              durationMs: 0
            },
            resolved
          )
        }
      }

      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'checking_attachments',
        label: '正在核验原件附件',
        jobKey: input.jobId ?? null,
        jobTitle: extractJobTitleHint(input.input)
      })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_channel_attachments',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelAttachments(input.platform, {
              mode: input.mode,
              candidateRef: input.candidateRef,
              uid: input.uid,
              jobId: input.jobId,
              attachmentMessageId: input.attachmentMessageId,
              src: input.src,
              limit: input.limit,
              offset: input.offset,
              maxPages: input.maxPages,
              input: input.input,
              downloadInput: input.downloadInput,
              executeDownload: input.executeDownload
            })
        )
        if (result.ok && result.data) {
          if (input.mode !== 'conversations') {
            let slotChecked = lastAttachmentCheckedBySlot.get(resolved.slotKey)
            if (!slotChecked) {
              slotChecked = new Map<string, number>()
              lastAttachmentCheckedBySlot.set(resolved.slotKey, slotChecked)
            }
            const checkedNow = Date.now()
            if (targetUidHint) slotChecked.set(targetUidHint, checkedNow)
            if (targetRefHint) slotChecked.set(targetRefHint, checkedNow)
            // Item #817 Knife 2 Fix 2: Settle `pending_download -> none` when real attachments inspection
            // explicitly confirms complete=true, attachments=[], and hasAttachmentEvidence=false.
            const rawAttObj = asPlainObject(result.data)
            const attList = Array.isArray(rawAttObj?.attachments) ? rawAttObj.attachments : null
            if (
              rawAttObj &&
              rawAttObj.skippedByGuard !== true &&
              rawAttObj.complete === true &&
              attList &&
              attList.length === 0 &&
              rawAttObj.hasAttachmentEvidence === false &&
              (targetUidHint || targetRefHint)
            ) {
              await inboxReconcileStore
                .recordAttachmentsInspectionEmpty(
                  input.platform,
                  resolved.accountId,
                  targetUidHint ?? targetRefHint!,
                  checkedNow
                )
                .catch(() => undefined)
            }
          }
          const normalizedData = normalizePlatformCandidatePayload(input.platform, result.data, {
            candidateRef: input.candidateRef ?? null,
            uid: input.uid ?? null
          })
          return formatAccountCliToolResult({ ...result, data: normalizedData }, resolved)
        }
        if (!result.ok) {
          const settled = await maybeSettleUnrecoverableGhostOnError({
            reconcileStore: inboxReconcileStore, platform: input.platform,
            accountId: resolved.accountId, targetUid: targetUidHint ?? targetRefHint,
            errorCode: result.errorCode ?? result.signal?.code
          })
          if (settled.settled) {
            return formatAccountCliToolResult({ ...result, data: { ...(asPlainObject(result.data) ?? {}), ghostAttachmentSettled: true, ghostSettlementReason: settled.reason } }, resolved)
          }
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const channelCursorsTool: RecruitingToolDefinition<z.infer<typeof channelCursorsInputSchema>> = {
    name: 'recruit_channel_cursors',
    description:
      '跨平台本地零网络查询或重置断点续翻游标进度（支持 liepin / boss / zhilian / 51job 与可选 account 参数，不发网络请求、不占用渠道互斥锁）。',
    readOnly: true,
    inputSchema: channelCursorsInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_cursors', { jobId: input.jobId })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: input.jobId,
        isWriteAction: false
      })
      const { result } = await runForResolvedAccount(
        'recruit_channel_cursors',
        input as unknown as Record<string, unknown>,
        resolved,
        () =>
          cliRunner.channelCursors(input.platform, {
            jobId: input.jobId,
            channel: input.channel,
            reset: input.reset
          })
      )
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelInboxTool: RecruitingToolDefinition<z.infer<typeof channelInboxInputSchema>> = {
    name: 'recruit_channel_inbox',
    description:
      '跨平台只读拉取未读沟通/收件箱候选人名单（支持 liepin / boss / zhilian / 51job 与可选 account 参数，支持智联 tab/tag/tags/customLabel/jobId/contact/contacts/messageTime/chatStatus/before 筛选，自动执行账号级互斥锁与单向 Cookie 同步）。',
    readOnly: true,
    inputSchema: channelInboxInputSchema,
    execute: async (input) => {
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_inbox', { jobId: input.jobId, targetJobIds: input.targetJobIds, input: input.input })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
        jobTitle: extractJobTitleHint(input.input),
        isWriteAction: false
      })
      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'browsing',
        label: '正在查看未读沟通名单',
        jobKey: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
        jobTitle: extractJobTitleHint(input.input)
      })
      try {
        const stateDir =
          resolved.slot.stateRoot ??
          (resolved.slot.sessionPath ? path.dirname(resolved.slot.sessionPath) : undefined)
        const { result: reconcileOutcome } = await runForResolvedAccount(
          'recruit_channel_inbox',
          input as unknown as Record<string, unknown>,
          resolved,
          async () => {
            const outcome = await runUnifiedInboxReconcile({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              workspaceDir: resolved.slot.workspaceDir,
              stateDir,
              cliRunner,
              talentPoolStore: effectiveTalentPoolStore,
              reconcileStore: inboxReconcileStore,
              jobPromptStore,
              mode: input.mode,
              tab: input.tab,
              tag: input.tag,
              tags: input.tags,
              customLabel: input.customLabel,
              jobId: input.jobId,
              targetJobIds: input.targetJobIds,
              includeBackstop: input.includeBackstop,
              contact: input.contact,
              contacts: input.contacts,
              messageTime: input.messageTime,
              chatStatus: input.chatStatus,
              before: input.before,
              input: input.input,
              resume: input.resume,
              incremental: input.incremental,
              full: input.full,
              maxHydrate: input.maxHydrate,
              pendingUserIds: input.pendingUserIds,
              maxPages: input.maxPages
            })
            const shouldAutoDrain =
              outcome.cliResult.ok &&
              (input.mode ?? 'reconcile') === 'reconcile' &&
              (input.platform === 'boss' || input.platform === 'zhilian') &&
              (input.autoDrainAttachments ?? deps.autoDrainAttachmentsDefault === true) &&
              outcome.pendingAttachmentsCount > 0
            if (!shouldAutoDrain) return outcome
            const autoDrainSummary = await autoDrainInboxAttachments({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              workspaceDir: resolved.slot.workspaceDir,
              stateDir,
              items: outcome.allItems,
              crossJobBacklogNotice: outcome.projected?.crossJobBacklogNotice ?? null,
              cliRunner,
              talentPoolStore: effectiveTalentPoolStore,
              reconcileStore: inboxReconcileStore,
              zhilianExportQuotaStore,
              autoZhiyuPushService: deps.autoZhiyuPushService
            }).catch(() => null)
            return autoDrainSummary
              ? {
                  ...outcome,
                  pendingAttachmentsCount: autoDrainSummary.remainingPendingCount,
                  projected: outcome.projected
                    ? { ...outcome.projected, autoDrainSummary }
                    : outcome.projected
                }
              : outcome
          }
        )
        const result = reconcileOutcome.cliResult
        if (result.ok && reconcileOutcome.projected) {
          const normalizedData = normalizePlatformCandidatePayload(
            input.platform,
            reconcileOutcome.projected
          )
          captureBatchStore?.rememberSourcingChannelsFromPayload(
            input.platform,
            normalizedData,
            'im',
            {
              preserveExistingChannel: true,
              jobKey: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
              jobTitle: extractJobTitleHint(input.input)
            }
          )
          // Feed FULL un-truncated allItems into recentInboxActivityBySlot (Item #404 zero false NO_CONVERSATION_WITH_CANDIDATE)
          let slotInbox = recentInboxActivityBySlot.get(resolved.slotKey)
          if (!slotInbox) {
            slotInbox = new Map()
            recentInboxActivityBySlot.set(resolved.slotKey, slotInbox)
          }
          const observedAt = Date.now()
          for (const item of reconcileOutcome.allItems) {
            const meta = {
              unreadCount: item.unreadCount ?? 0,
              lastMsgTime: item.lastMsgTime,
              observedAt
            }
            if (item.uid) slotInbox.set(item.uid, meta)
            if (item.candidateRef) slotInbox.set(item.candidateRef, meta)
            if (item.resumeNumber) slotInbox.set(item.resumeNumber, meta)
            if (item.conversationId) slotInbox.set(item.conversationId, meta)
          }
          // Item #766 Bug 2: Distinguish benign pagination truncation (e.g. Zhilian `tab:"全部"` >30 chats
          // or BOSS big-account `paginated_truncation` with `ok: true` and `unreadState: "verified"`)
          // from genuine reconcile failures / unverified degradations / review flags!
          const proj = reconcileOutcome.projected
          const hasGenuineReviewOrEvidenceIssue = Boolean(
            proj.reviewCode === 'COMMUNICATION_REVIEW_REQUIRED' ||
              proj.requiresOriginalRequestReview === true ||
              (proj.verifySessionUids?.length ?? 0) > 0 ||
              (proj.verifyAttachmentUids?.length ?? 0) > 0 ||
              (proj.pendingEvidenceCount ?? 0) > 0
          )
          const isDegradedUnreadState = Boolean(
            proj.unreadState === 'unverified_fallback' ||
              proj.unreadState === 'partial_unread' ||
              proj.partialUnread === true ||
              (typeof proj.unknownUnreadSessions === 'number' && proj.unknownUnreadSessions > 0) ||
              Boolean(proj.nativeUnreadFallbackReason)
          )
          const hasTransportOrReadFailure = Boolean(
            !result.ok ||
              result.signal?.isAuthLost ||
              result.signal?.isRiskBlocked ||
              result.errorCode === 'READ_INCOMPLETE' ||
              result.signal?.code === 'READ_INCOMPLETE' ||
              proj.reviewCode === 'READ_INCOMPLETE' ||
              proj.truncationCategory === 'partial_read_incomplete' ||
              proj.nonAuthFailure === true
          )
          const hasZhilianPaginationEvidence = Boolean(
            input.platform === 'zhilian' &&
              proj.pagesFetched !== 0 &&
              (proj.hasMore === true ||
                Boolean(
                  proj.nextPageByOrigin && Object.keys(proj.nextPageByOrigin).length > 0
                ) ||
                proj.stoppedAtWatermark === true ||
                (typeof proj.pagesFetched === 'number' && proj.pagesFetched > 0))
          )
          const isBenignPaginatedTruncation = Boolean(
            result.ok &&
              !hasGenuineReviewOrEvidenceIssue &&
              !isDegradedUnreadState &&
              !hasTransportOrReadFailure &&
              proj.unreadState === 'verified' &&
              (proj.paginatedTruncation === true ||
                proj.truncationCategory === 'paginated_truncation' ||
                result.signal?.partialCategory === 'paginated_truncation' ||
                (result.signal?.code === 'PARTIAL_OK' && proj.hasMore === true) ||
                hasZhilianPaginationEvidence)
          )
          const isPartialOrIncompleteInbox = Boolean(
            hasGenuineReviewOrEvidenceIssue ||
              hasTransportOrReadFailure ||
              isDegradedUnreadState ||
              ((proj.partial === true || proj.complete === false) && !isBenignPaginatedTruncation)
          )
          const roundProgress = recordRoundEvent(input.platform, resolved.accountId, {
            kind: 'inbox_reconciled',
            pendingAttachments: reconcileOutcome.pendingAttachmentsCount,
            pendingReplies: reconcileOutcome.pendingRepliesCount,
            unreadState: reconcileOutcome.projected.unreadState,
            unknownUnreadSessions: reconcileOutcome.projected.unknownUnreadSessions,
            pendingHistoryChecks:
              reconcileOutcome.projected.reconcileSummary?.recommendedHistoryChecks?.length ?? 0,
            backstopCount: reconcileOutcome.projected.reconcileSummary?.backstopCount ?? 0,
            isPartialOrIncomplete: isPartialOrIncompleteInbox
          })
          return formatAccountCliToolResult(
            {
              ...result,
              data: {
                ...reconcileOutcome.projected,
                roundProgress,
                progressBanner: roundProgress.progressBanner
              }
            },
            resolved
          )
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const workbenchImportResumesTool: RecruitingToolDefinition<
    z.infer<typeof workbenchImportResumesInputSchema>,
    WorkbenchImportResumesToolResult
  > = {
    name: 'recruit_workbench_import_resumes',
    description:
      '本地零网络将平台 CLI（`recruit-<platform>.mjs resume --out <dir>` 或 `download`）写出的原始简历 JSON / 附件简历原件（PDF/DOCX）无损导入留痕人才库与审阅台批次（自动跳过 index.json / history / conversations / in 等非简历文件并触发 SSE 实时刷新）。',
    readOnly: false,
    inputSchema: workbenchImportResumesInputSchema,
    execute: async (input) => {
      const effectivePoolStore = talentPoolStore ?? new TalentPoolStore({ configStore })
      const effectiveBatchStore =
        captureBatchStore ??
        new CaptureBatchStore({ configStore, talentPoolStore: effectivePoolStore })
      const res = await ingestResumeJsonFiles({
        platform: input.platform,
        paths: input.paths,
        talentPoolStore: effectivePoolStore,
        captureBatchStore: effectiveBatchStore,
        jobTitle: input.jobTitle ?? null,
        roundId: input.roundId ?? null,
        deterministicDirBatch: true
      })
      return {
        ok: true,
        platform: res.platform,
        batchId: res.batchId,
        importedCount: res.importedCount,
        skippedCount: res.skippedCount,
        uids: res.uids
      }
    }
  }

  const channelConversationsTool: RecruitingToolDefinition<
    z.infer<typeof channelConversationsInputSchema>
  > = {
    name: 'recruit_channel_conversations',
    description:
      '跨平台只读拉取沟通会话列表及配套聊天筛选能力（支持 liepin / boss / zhilian / 51job；支持 action: "list" | "schema" | "filters" | "count" | "search" | "quick-greetings"，其中 schema 离线零网络返回筛选字典，其余支持 tab/tag/tags/customLabel/unread/jobId/keyword/dimension/messageType/contact/contacts/messageTime/chatStatus/days/page/pageSize 与兼容 input 载荷）。',
    readOnly: true,
    inputSchema: channelConversationsInputSchema,
    execute: async (input) => {
      const action = input.action ?? 'list'
      const badJobId = action !== 'schema' ? guardSyntheticJobId(input.platform, 'recruit_channel_conversations', { jobId: input.jobId, input: input.input }) : null
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
        jobTitle: extractJobTitleHint(input.input),
        isWriteAction: false
      })
      const displayLabel = resolved.accountName || resolved.label
      const activity =
        action === 'schema'
          ? undefined
          : captureBatchStore?.beginSourcingActivity({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              stage: 'browsing',
              label:
                action === 'filters'
                  ? '正在查询沟通自定义标签'
                  : action === 'count'
                    ? '正在统计沟通会话数量'
                    : action === 'search'
                      ? '正在搜索沟通聊天记录'
                      : action === 'quick-greetings'
                        ? '正在拉取快速处理新招呼队列'
                        : '正在查看沟通会话列表',
              jobKey: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
              jobTitle: extractJobTitleHint(input.input)
            })
      try {
        const { result } = await runForResolvedAccount(
          'recruit_channel_conversations',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelConversations(input.platform, {
              action: input.action,
              tab: input.tab,
              tag: input.tag,
              tags: input.tags,
              customLabel: input.customLabel,
              unread: input.unread,
              jobId: input.jobId,
              keyword: input.keyword,
              dimension: input.dimension,
              messageType: input.messageType,
              contact: input.contact,
              contacts: input.contacts,
              messageTime: input.messageTime,
              chatStatus: input.chatStatus,
              days: input.days,
              page: input.page,
              pageSize: input.pageSize,
              input: input.input,
              resume: input.resume
            })
        )
        if (result.ok && result.data && (action === 'list' || action === 'quick-greetings')) {
          const normalizedData = normalizePlatformCandidatePayload(input.platform, result.data)
          captureBatchStore?.rememberSourcingChannelsFromPayload(
            input.platform,
            normalizedData,
            'im',
            {
              preserveExistingChannel: true,
              jobKey: input.jobId ?? readFirstNonEmptyString(input.input, ['jobNumber', 'jobId']),
              jobTitle: extractJobTitleHint(input.input)
            }
          )
          // Item #720: 0ms local archived-attachment annotation on conversations list so stale unread rows
          // (e.g. when platform auto-mark-read failed/skipped) clearly show `attachmentAlreadyArchived: true`.
          try {
            const convOwnership = await buildPersistentCandidateOwnershipGraph(
              input.platform,
              resolved.accountId,
              resolved.slot
            )
            const convAliases = await loadSlotAliasesForAttachments(
              input.platform,
              resolved.accountId,
              resolved.slot,
              convOwnership
            )
            const [convLedger, slotThreads] = await Promise.all([
              inspectLocalCandidateLedger(
                input.platform,
                resolved.slot.workspaceDir,
                effectiveTalentPoolStore,
                resolved.accountId,
                convAliases
              ),
              inboxReconcileStore.listThreadsForSlot(input.platform, resolved.accountId)
            ])
            const threadByKey = new Map<string, (typeof slotThreads)[number]>()
            for (const th of slotThreads) {
              threadByKey.set(th.uid, th)
              if (
                th.candidateRef &&
                !convOwnership.isAliasConflictingWithTargetSync(th.candidateRef, th.uid).conflict
              ) {
                threadByKey.set(th.candidateRef, th)
              }
            }
            const observedConvThreads: Array<{
              uid: string
              candidateRef?: string | null
              sessionId?: string | null
              jobId?: string | null
              unreadCount?: number
              lastMsgTimeMs?: number | null
              lastMessageText?: string | null
              hasExplicitAttachmentCard?: boolean
              pendingResumeAccept?: boolean
              attachmentIdText?: string | null
            }> = []
            const poisonedRunnerAliases: Array<{ alias: string; conflictingUid?: string }> = []
            // Item #720 R6-P1-1 / R6-P1-3: Pre-scan ALL conversation rows in this batch (top-level + nested user/candidate)
            // for same-batch ambiguous refs!
            const convBatchRefOwners = new Map<string, Set<string>>()
            const collectConvBatchRows = (rows: unknown[]) => {
              for (const rawRow of rows) {
                const row = asPlainObject(rawRow)
                if (!row) continue
                const rowIdentity = extractRawInboxRowIdentity(row)
                const rowUid = rowIdentity.uid
                if (!rowUid) continue
                const rowRefs = [
                  ...rowIdentity.allSecondaryRefs,
                  ...[readFirstNonEmptyString(row, ['sessionId', 'conversationId'])].filter(
                    (v): v is string => Boolean(v && v !== rowUid)
                  )
                ]
                for (const val of rowRefs) {
                  let owners = convBatchRefOwners.get(val)
                  if (!owners) {
                    owners = new Set<string>()
                    convBatchRefOwners.set(val, owners)
                  }
                  owners.add(rowUid)
                }
              }
            }
            const ndObjForPreScan = asPlainObject(normalizedData)
            if (ndObjForPreScan) {
              if (Array.isArray(ndObjForPreScan.items)) collectConvBatchRows(ndObjForPreScan.items)
              if (Array.isArray(ndObjForPreScan.conversations)) collectConvBatchRows(ndObjForPreScan.conversations)
              if (Array.isArray(ndObjForPreScan.list)) collectConvBatchRows(ndObjForPreScan.list)
              const preRespData = asPlainObject(asPlainObject(ndObjForPreScan.response)?.data)
              if (preRespData) {
                if (Array.isArray(preRespData.items)) collectConvBatchRows(preRespData.items)
                if (Array.isArray(preRespData.list)) collectConvBatchRows(preRespData.list)
                if (Array.isArray(preRespData.sessions)) collectConvBatchRows(preRespData.sessions)
              }
            }
            const convBatchAmbiguousRefs = new Set<string>()
            for (const [refTok, owners] of convBatchRefOwners.entries()) {
              if (owners.size > 1) {
                convBatchAmbiguousRefs.add(refTok)
                threadByKey.delete(refTok)
                poisonedRunnerAliases.push({ alias: refTok })
              }
            }
            const enrichRows = (rows: unknown[]) => {
              for (const rawRow of rows) {
                const row = asPlainObject(rawRow)
                if (!row) continue
                const rowIdentity = extractRawInboxRowIdentity(row)
                const rowUid = rowIdentity.uid
                const rawRowRef = rowIdentity.candidateRef ?? rowUid
                // Item #720 R3-P1-1 / R4-P1-1 / R6-P1-1 / R6-P1-3: Check persistent ownership AND batch ambiguity
                // across ALL top-level and nested alias/ref fields BEFORE any alias sync or volatile cache trust!
                for (const val of rowIdentity.allSecondaryRefs) {
                  if (val && rowUid && val !== rowUid) {
                    const fldCheck = convOwnership.isAliasConflictingWithTargetSync(val, rowUid)
                    if (fldCheck.conflict || convBatchAmbiguousRefs.has(val)) {
                      poisonedRunnerAliases.push({
                        alias: val,
                        conflictingUid: convBatchAmbiguousRefs.has(val) ? undefined : rowUid
                      })
                    }
                  }
                }
                const refConflictCheck =
                  rawRowRef && rowUid && rawRowRef !== rowUid
                    ? convOwnership.isAliasConflictingWithTargetSync(rawRowRef, rowUid)
                    : { conflict: false, owner: null }
                const rowRefConflictsWithUid = Boolean(
                  refConflictCheck.conflict || (rawRowRef && convBatchAmbiguousRefs.has(rawRowRef))
                )
                const rawRowSessionId = readFirstNonEmptyString(row, ['sessionId', 'conversationId'])
                const sessConflictCheck =
                  rawRowSessionId && rowUid && rawRowSessionId !== rowUid
                    ? convOwnership.isAliasConflictingWithTargetSync(rawRowSessionId, rowUid)
                    : { conflict: false, owner: null }
                const rowSessionBlocked = Boolean(
                  sessConflictCheck.conflict ||
                    (rawRowSessionId && convBatchAmbiguousRefs.has(rawRowSessionId))
                )
                if (rowSessionBlocked && rawRowSessionId && rowUid) {
                  poisonedRunnerAliases.push({
                    alias: rawRowSessionId,
                    conflictingUid: convBatchAmbiguousRefs.has(rawRowSessionId) ? undefined : rowUid
                  })
                }
                const safeRowSessionId = rowSessionBlocked ? null : rawRowSessionId
                const rowRef = rowRefConflictsWithUid ? rowUid : rawRowRef
                // Item #720 R3-P1-2: Unified timestamp normalization across ALL conversation/summary fields
                const rowMsgMs = extractConversationRowTimestampMs(row)
                const rowAttachmentId = readFirstNonEmptyString(row, [
                  'attachmentIdText',
                  'attachmentId',
                  'attachmentMessageId'
                ])
                const rowHasExplicitCard =
                  row.hasExplicitAttachmentCard === true || row.hasAttachmentCard === true
                const rowPendingAcceptFlag = row.pendingResumeAccept === true
                const rowUnreadCount =
                  typeof row.unreadCount === 'number' && Number.isFinite(row.unreadCount)
                    ? row.unreadCount
                    : undefined
                // Item #720 R2-P1-2 / R3-P1-1 / R4-P1-1: Persist observed conversation activity timestamps into
                // InboxReconcileStore while stripping any conflicting candidateRef/sessionId!
                if (
                  rowUid &&
                  (rowMsgMs !== null ||
                    (rowUnreadCount !== undefined && rowUnreadCount > 0) ||
                    rowHasExplicitCard ||
                    rowPendingAcceptFlag ||
                    Boolean(rowAttachmentId))
                ) {
                  observedConvThreads.push({
                    uid: rowUid,
                    ...(rowRef && rowRef !== rowUid && !rowRefConflictsWithUid
                      ? { candidateRef: rowRef }
                      : {}),
                    ...(safeRowSessionId ? { sessionId: safeRowSessionId } : {}),
                    ...(readFirstNonEmptyString(row, ['jobNumber', 'jobId'])
                      ? { jobId: readFirstNonEmptyString(row, ['jobNumber', 'jobId']) }
                      : {}),
                    ...(rowUnreadCount !== undefined ? { unreadCount: rowUnreadCount } : {}),
                    ...(rowMsgMs !== null ? { lastMsgTimeMs: rowMsgMs } : {}),
                    ...(readFirstNonEmptyString(row, ['lastMessage', 'lastMsg', 'lastText'])
                      ? { lastMessageText: readFirstNonEmptyString(row, ['lastMessage', 'lastMsg', 'lastText']) }
                      : {}),
                    ...(rowHasExplicitCard ? { hasExplicitAttachmentCard: true } : {}),
                    ...(rowPendingAcceptFlag ? { pendingResumeAccept: true } : {}),
                    ...(rowAttachmentId ? { attachmentIdText: rowAttachmentId } : {})
                  })
                }
                const canonical = convLedger.resolveCanonicalUid(rowUid, rowRef)
                const vMeta =
                  (canonical ? convLedger.verifiedAttachmentMetaByUid?.get(canonical) : undefined) ??
                  (rowUid ? convLedger.verifiedAttachmentMetaByUid?.get(rowUid) : undefined) ??
                  (!rowRefConflictsWithUid && rowRef
                    ? convLedger.verifiedAttachmentMetaByUid?.get(rowRef)
                    : undefined)
                const th =
                  (rowUid ? threadByKey.get(rowUid) : undefined) ??
                  (!rowRefConflictsWithUid && rowRef ? threadByKey.get(rowRef) : undefined) ??
                  (canonical ? threadByKey.get(canonical) : undefined)
                if (!vMeta && th?.attachmentState !== 'downloaded_verified') continue
                const knownIds = [
                  ...new Set([
                    ...(th?.downloadedAttachmentIds ?? []),
                    ...(vMeta?.attachmentIds ?? [])
                  ])
                ]
                const rowPendingAccept =
                  rowPendingAcceptFlag || th?.attachmentState === 'pending_accept'
                if (rowPendingAccept) continue
                const rowHasUnarchivedPending = Boolean(
                  (th?.pendingAttachmentIds ?? []).some((id) => !knownIds.includes(id))
                )
                if (rowHasUnarchivedPending) continue
                if (rowAttachmentId && !knownIds.includes(rowAttachmentId)) continue
                // Item #720 P1-2: A next-day/newer message after archivedAtMs MUST NOT be stamped
                // `attachmentAlreadyArchived: true` unless its explicit attachmentId is already archived
                // or history has already been checked at/after `rowMsgMs` without a new attachment card!
                const rowCoveredByVerifiedHistoryCheck = Boolean(
                  th?.attachmentState === 'downloaded_verified' &&
                    !rowHasExplicitCard &&
                    th.lastCheckedMsgTimeMs != null &&
                    rowMsgMs !== null &&
                    rowMsgMs <= th.lastCheckedMsgTimeMs
                )
                const isNewerThanArchive = Boolean(
                  !rowAttachmentId &&
                    rowMsgMs !== null &&
                    vMeta?.archivedAtMs != null &&
                    rowMsgMs > vMeta.archivedAtMs + 60_000 &&
                    !rowCoveredByVerifiedHistoryCheck
                )
                if (isNewerThanArchive) continue
                if (th?.attachmentState === 'pending_download' && !rowAttachmentId) continue
                row.attachmentState = 'downloaded_verified'
                row.attachmentAlreadyArchived = true
                if (vMeta?.archivedAt) row.attachmentArchivedAt = vMeta.archivedAt
                if (knownIds.length > 0) row.downloadedAttachmentIds = knownIds
              }
            }
            const ndObj = asPlainObject(normalizedData)
            if (ndObj) {
              if (Array.isArray(ndObj.items)) enrichRows(ndObj.items)
              if (Array.isArray(ndObj.conversations)) enrichRows(ndObj.conversations)
              if (Array.isArray(ndObj.list)) enrichRows(ndObj.list)
              const respData = asPlainObject(asPlainObject(ndObj.response)?.data)
              if (respData) {
                if (Array.isArray(respData.items)) enrichRows(respData.items)
                if (Array.isArray(respData.list)) enrichRows(respData.list)
                if (Array.isArray(respData.sessions)) enrichRows(respData.sessions)
              }
            }
            for (const bad of poisonedRunnerAliases) {
              await evictConflictingRunnerAlias(
                input.platform,
                resolved.slot,
                bad.alias,
                bad.conflictingUid
              )
            }
            if (observedConvThreads.length > 0) {
              await inboxReconcileStore
                .recordObservedThreads(
                  input.platform,
                  resolved.accountId,
                  observedConvThreads,
                  undefined,
                  {
                    isAliasAllowed: (alias, targetUid) =>
                      !convBatchAmbiguousRefs.has(alias) &&
                      !convOwnership.isAliasConflictingWithTargetSync(alias, targetUid).conflict
                  }
                )
                .catch(() => undefined)
            }
          } catch {
            // Non-fatal enrichment
          }
          return formatAccountCliToolResult({ ...result, data: normalizedData }, resolved)
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const channelHistoryTool: RecruitingToolDefinition<z.infer<typeof channelHistoryInputSchema>> = {
    name: 'recruit_channel_history',
    description:
      '跨平台拉取单个候选人的沟通聊天消息历史（支持 liepin / boss / zhilian / 51job 与可选 account 参数；未传 account 时自动反查候选人归属账号原号回聊）。',
    readOnly: true,
    inputSchema: channelHistoryInputSchema,
    execute: async (input) => {
      if (input.platform === 'zhilian') {
        const topUid = input.uid?.trim() || ''
        const inpUserId = readFirstNonEmptyString(input.input, ['userId']) || ''
        const inpUid = readFirstNonEmptyString(input.input, ['uid']) || ''
        const distinctTargetIds = [
          ...new Set([topUid, inpUserId, inpUid].filter((v): v is string => Boolean(v)))
        ]
        if (distinctTargetIds.length > 1) {
          const msg = `智联 history 目标候选人标识冲突（顶层 uid 与 input.userId/uid 不一致），已拒绝执行且未写回本地状态。`
          return formatCliToolResult({
            ok: false,
            exitCode: 1,
            category: 'business_error',
            data: { ok: false, errorCode: 'TARGET_UID_CONFLICT' },
            errorCode: 'TARGET_UID_CONFLICT',
            errorMessage: msg,
            rawStdout: '',
            rawStderr: msg,
            signal: {
              exitCode: 1,
              category: 'business_error',
              kind: 'business_error',
              isRiskBlocked: false,
              isAuthLost: false,
              retryable: false,
              code: 'TARGET_UID_CONFLICT',
              chineseReason: msg
            },
            durationMs: 0
          })
        }
      }
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        candidateHints: [
          input.uid,
          input.candidateRef,
          input.sessionId,
          readFirstNonEmptyString(input.input, ['uid', 'userId', 'candidateRef', 'resumeNumber', 'conversationId'])
        ],
        isWriteAction: false
      })
      const histTarget =
        input.uid ??
        readFirstNonEmptyString(input.input, ['uid', 'userId']) ??
        input.candidateRef ??
        readFirstNonEmptyString(input.input, ['candidateRef', 'resumeNumber'])
      const preReadThread = histTarget
        ? await inboxReconcileStore
            .getThread(input.platform, resolved.accountId, histTarget)
            .catch(() => null)
        : null
      const expectedRecordVersion = preReadThread?.recordVersion ?? 0
      const expectedLastMsgId = preReadThread ? preReadThread.lastSeenMsgId : null
      const expectedLastMessageFingerprint = preReadThread
        ? (preReadThread.lastMessageFingerprint ?? null)
        : null
      const { result } = await runForResolvedAccount(
        'recruit_channel_history',
        input as unknown as Record<string, unknown>,
        resolved,
        () =>
          cliRunner.channelHistory(input.platform, {
            input: input.input,
            candidateRef: input.candidateRef,
            uid: input.uid,
            sessionId: input.sessionId
          })
      )
      if (result.ok && result.data) {
        if (histTarget) {
          const histOwnUid = extractPlatformOwnUserId(result.data) ?? resolved.accountId
          const isPartialOrIncompleteHistory = Boolean(
            (result as unknown as { partial?: boolean }).partial === true ||
              result.signal?.code === 'READ_INCOMPLETE' ||
              result.signal?.code === 'RESULT_INCOMPLETE' ||
              result.errorCode === 'READ_INCOMPLETE'
          )
          const histSummary = analyzeHistoryMessagesForReconcile(
            input.platform,
            result.data,
            histOwnUid,
            {
              isPartialResult: isPartialOrIncompleteHistory,
              negativeSelfHealAllowed: !isPartialOrIncompleteHistory,
              expectedTargetUid: histTarget
            }
          )
          // Item #720 R4-P1-1: Check persistent ownership (TalentPoolStore + InboxReconcileStore) BEFORE
          // recording history aliases or looking up archived attachment metadata so calling `history` for
          // uid=Y with a conflicting candidateRef=ref-cand-X NEVER hijacks X's alias or leaks X's archive!
          const histOwnership = await buildPersistentCandidateOwnershipGraph(
            input.platform,
            resolved.accountId,
            resolved.slot
          )
          const sanitizeHistRefForTarget = async (
            rawRef: string | null | undefined
          ): Promise<string | null> => {
            const clean = typeof rawRef === 'string' ? rawRef.trim() : ''
            if (!clean) return null
            const check = await histOwnership.isAliasConflictingWithTarget(clean, histTarget)
            if (check.conflict) {
              await evictConflictingRunnerAlias(input.platform, resolved.slot, clean, histTarget)
              return null
            }
            return clean
          }
          const safeHistCandidateRef = await sanitizeHistRefForTarget(
            histSummary.candidateRef ?? input.candidateRef
          )
          const safeHistResumeNumber = await sanitizeHistRefForTarget(histSummary.resumeNumber)
          const safeHistSessionId = await sanitizeHistRefForTarget(
            histSummary.sessionId ?? input.sessionId
          )
          const safeHistAliases: string[] = []
          for (const rawAlias of histSummary.aliases ?? []) {
            const safe = await sanitizeHistRefForTarget(rawAlias)
            if (safe) safeHistAliases.push(safe)
          }
          let updatedThread = await inboxReconcileStore
            .recordHistoryInspection(input.platform, resolved.accountId, histTarget, {
              ...histSummary,
              candidateRef: safeHistCandidateRef,
              resumeNumber: safeHistResumeNumber,
              sessionId: safeHistSessionId,
              aliases: safeHistAliases,
              expectedRecordVersion,
              expectedLastMsgId,
              expectedLastMessageFingerprint
            })
            .catch(() => null)
          // Item #720: Cross-check history attachment IDs against local TalentPool + InboxReconcileStore
          // so already-archived historical attachments are surfaced & settled without re-downloading.
          try {
            const histAliases = await loadSlotAliasesForAttachments(
              input.platform,
              resolved.accountId,
              resolved.slot,
              histOwnership
            )
            const histLedger = await inspectLocalCandidateLedger(
              input.platform,
              resolved.slot.workspaceDir,
              effectiveTalentPoolStore,
              resolved.accountId,
              histAliases
            )
            const histLookupTokens = [
              histTarget,
              safeHistCandidateRef,
              safeHistResumeNumber,
              ...safeHistAliases
            ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            let vMeta = histLookupTokens
              .map((t) => histLedger.verifiedAttachmentMetaByUid?.get(t))
              .find((m) => Boolean(m))
            if (!vMeta) {
              for (const t of histLookupTokens) {
                const c = histLedger.resolveCanonicalUid(t, t)
                if (c) {
                  vMeta = histLedger.verifiedAttachmentMetaByUid?.get(c)
                  if (vMeta) break
                }
              }
            }
            const knownArchivedIds = [
              ...new Set([
                ...(updatedThread?.downloadedAttachmentIds ?? []),
                ...(vMeta?.attachmentIds ?? [])
              ])
            ]
            const validIds = histSummary.validAttachmentIds ?? []
            const alreadyArchivedAttachmentIds = validIds.filter((id) =>
              knownArchivedIds.includes(id)
            )
            const unarchivedAttachmentIds = validIds.filter(
              (id) => !knownArchivedIds.includes(id)
            )
            const histLatestMs = histSummary.latestMsgTimeMs ?? null
            const histCoversLatest =
              !isPartialOrIncompleteHistory &&
              histSummary.partialResult !== true &&
              histSummary.hasPendingEvidence !== true &&
              histSummary.sessionConflict !== true &&
              histSummary.verifyAttachment !== true &&
              histSummary.attachmentVerificationRequired !== true &&
              histLatestMs !== null &&
              (updatedThread?.lastSeenMsgTimeMs == null ||
                histLatestMs >= updatedThread.lastSeenMsgTimeMs) &&
              (updatedThread?.pendingAttachmentMsgTimeMs == null ||
                histLatestMs >= updatedThread.pendingAttachmentMsgTimeMs) &&
              !(updatedThread?.pendingAttachmentIds ?? []).some(
                (id) => !knownArchivedIds.includes(id)
              )
            if (
              histCoversLatest &&
              alreadyArchivedAttachmentIds.length > 0 &&
              unarchivedAttachmentIds.length === 0 &&
              vMeta?.sha256 &&
              updatedThread?.attachmentState !== 'downloaded_verified' &&
              histSummary.pendingResumeAccept !== true &&
              histSummary.pendingResumeAcceptState !== 'valid'
            ) {
              updatedThread =
                (await inboxReconcileStore
                  .markAttachmentVerified(
                    input.platform,
                    resolved.accountId,
                    histTarget,
                    vMeta.sha256,
                    undefined,
                    {
                      attachmentId: alreadyArchivedAttachmentIds[0],
                      aliases: [...histLookupTokens, vMeta.canonicalUid, ...vMeta.aliases],
                      archivedAtMs: vMeta.archivedAtMs
                    }
                  )
                  .catch(() => null)) ?? updatedThread
            }
            const dataTarget = asPlainObject(result.data)
            if (dataTarget) {
              if (updatedThread?.attachmentState) {
                dataTarget.attachmentState = updatedThread.attachmentState
              }
              if (alreadyArchivedAttachmentIds.length > 0 || unarchivedAttachmentIds.length > 0) {
                dataTarget.alreadyArchivedAttachmentIds = alreadyArchivedAttachmentIds
                dataTarget.unarchivedAttachmentIds = unarchivedAttachmentIds
                dataTarget.attachmentAlreadyArchived =
                  alreadyArchivedAttachmentIds.length > 0 && unarchivedAttachmentIds.length === 0
                if (vMeta?.archivedAt && alreadyArchivedAttachmentIds.length > 0) {
                  dataTarget.attachmentArchivedAt = vMeta.archivedAt
                }
              }
            }
          } catch {
            // Non-fatal history archive annotation
          }
        }
        const invokeOpts = ambientInvokeToolOptions.getStore()
        const activeSessionId = invokeOpts?.sessionId ?? 'default'
        if (
          roundProgressTracker.getSnapshot(input.platform, resolved.accountId, activeSessionId) ||
          invokeOpts?.deliveryId
        ) {
          recordRoundEvent(
            input.platform,
            resolved.accountId,
            { kind: 'history_checked' },
            invokeOpts
          )
        }
      }
      if (!result.ok && histTarget) {
        const settled = await maybeSettleUnrecoverableGhostOnError({
          reconcileStore: inboxReconcileStore, platform: input.platform,
          accountId: resolved.accountId, targetUid: histTarget,
          errorCode: result.errorCode ?? result.signal?.code
        })
        if (settled.settled) {
          return formatAccountCliToolResult({ ...result, data: { ...(asPlainObject(result.data) ?? {}), ghostAttachmentSettled: true, ghostSettlementReason: settled.reason } }, resolved)
        }
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const extractDownloadedFilePath = (
    raw: unknown,
    fallbackOut?: string
  ): { localPath: string; filename: string | null } | null => {
    const pickPath = (obj: Record<string, unknown> | null): { localPath: string; filename: string | null } | null => {
      if (!obj) return null
      const foundPath = readFirstNonEmptyString(obj, [
        'savedPath',
        'localPath',
        'filePath',
        'outputPath',
        'saved',
        'path',
        'file'
      ])
      if (foundPath) {
        const fname = readFirstNonEmptyString(obj, ['filename', 'fileName', 'name']) ?? path.basename(foundPath)
        return { localPath: foundPath, filename: fname }
      }
      return null
    }

    const root = asPlainObject(raw)
    if (root) {
      const direct = pickPath(root)
      if (direct) return direct
      const nestedResult = asPlainObject(root.result)
      const fromResult = pickPath(nestedResult)
      if (fromResult) return fromResult
      const nestedResultData = asPlainObject(nestedResult?.data)
      const fromResultData = pickPath(nestedResultData)
      if (fromResultData) return fromResultData
      const nestedData = asPlainObject(root.data)
      const fromData = pickPath(nestedData)
      if (fromData) return fromData
      const nestedDataResult = asPlainObject(nestedData?.result)
      const fromDataResult = pickPath(nestedDataResult)
      if (fromDataResult) return fromDataResult
      const nestedFile =
        asPlainObject(root.file) ??
        asPlainObject(nestedResult?.file) ??
        asPlainObject(nestedData?.file)
      const fromFileObj = pickPath(nestedFile)
      if (fromFileObj) return fromFileObj
      const attList = Array.isArray(root.attachments)
        ? root.attachments
        : Array.isArray(nestedData?.attachments)
          ? nestedData.attachments
          : []
      for (const entry of attList) {
        const picked = pickPath(asPlainObject(entry))
        if (picked) return picked
      }
    }
    if (fallbackOut && fallbackOut.trim()) {
      return { localPath: fallbackOut.trim(), filename: path.basename(fallbackOut.trim()) }
    }
    return null
  }

  const channelDownloadTool: RecruitingToolDefinition<
    z.infer<typeof channelDownloadInputSchema>
  > = {
    name: 'recruit_channel_download',
    description:
      '跨平台下载候选人本人附件简历原件（PDF/Word），下载成功后自动校验真实 SHA-256 与 MIME 类型并无损归档至「招聘审阅台」留痕人才库与当前批次（自动解锁 PDF 原件优先阅读与策略 2 知遇推送门禁）。',
    readOnly: false,
    inputSchema: channelDownloadInputSchema,
    execute: async (input) => {
      const rawInp = input.input ?? {}
      const resolvedJobKey =
        input.jobKey ?? readFirstNonEmptyString(rawInp, ['jobKey', 'jobNumber', 'jobId'])
      const resolvedJobTitle = input.jobTitle ?? extractJobTitleHint(rawInp)
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: resolvedJobKey,
        jobTitle: resolvedJobTitle,
        candidateHints: [
          input.uid,
          input.candidateRef,
          readFirstNonEmptyString(rawInp, ['uid', 'userId', 'candidateRef', 'resumeNumber', 'securityId'])
        ],
        isWriteAction: false
      })
      const displayLabel = resolved.accountName || resolved.label
      const activity = captureBatchStore?.beginSourcingActivity({
        platform: input.platform,
        accountId: resolved.accountId,
        accountLabel: displayLabel,
        stage: 'checking_attachments',
        label: '正在下载附件简历原件',
        jobKey: resolvedJobKey,
        jobTitle: resolvedJobTitle
      })
      try {
        const preDownloadAttachmentId = readFirstNonEmptyString(rawInp, [
          'attachmentIdText',
          'attachmentId',
          'attachmentMessageId',
          'fileId'
        ])
        const preDownloadMessageId = readFirstNonEmptyString(rawInp, ['msgId', 'messageId'])
        const preDownloadAttachmentIndex = parseNonNegativeSafeInt(
          rawInp.attachmentIndex !== undefined ? rawInp.attachmentIndex : rawInp.index
        )
        const preDownloadFilename = readFirstNonEmptyString(rawInp, ['filename', 'fileName'])
        const preDownloadSentAt = rawInp.sentAt ?? rawInp.sendTime ?? null
        const preDownloadSourceEvidence = readFirstNonEmptyString(rawInp, [
          'sourceEvidence',
          'evidenceFile'
        ])
        const readAllIdHints = (
          obj: Record<string, unknown>,
          keys: readonly string[]
        ): string[] => {
          const out: string[] = []
          for (const k of keys) {
            const v = obj[k]
            if (typeof v === 'string' && v.trim()) out.push(v.trim())
            else if (typeof v === 'number' && Number.isSafeInteger(v)) out.push(String(v))
          }
          return out
        }
        // Item #720 R3-P1-1 / R6-P1-2: Hard-abort BEFORE 0-network dedup AND BEFORE CLI download whenever
        // candidate identifiers (`uid`, numeric `input.userId`, `candidateRef`, `sourceEvidence`) conflict across distinct candidates!
        const identityConflict = await detectDownloadCandidateIdentityConflict({
          platform: input.platform,
          accountId: resolved.accountId,
          slot: resolved.slot,
          primaryUidHints: [
            input.uid,
            ...readAllIdHints(rawInp, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId'])
          ],
          secondaryRefHints: [
            input.candidateRef,
            ...readAllIdHints(rawInp, ['candidateRef', 'resumeNumber', 'resumeId', 'securityId'])
          ],
          sourceEvidencePath: preDownloadSourceEvidence
        }).catch(() => ({ conflict: false, reason: null, linkedUids: [] as string[] }))
        if (identityConflict.conflict) {
          const conflictMsg =
            identityConflict.reason ??
            '候选人身份冲突：传入的 uid 与 candidateRef/附件证据分属不同候选人，已阻断下载。'
          return formatAccountCliToolResult(
            {
              ok: false,
              exitCode: 1,
              category: 'business_error',
              data: null,
              errorCode: 'CANDIDATE_IDENTITY_CONFLICT',
              errorMessage: conflictMsg,
              rawStdout: '',
              rawStderr: conflictMsg,
              signal: {
                exitCode: 1,
                category: 'business_error',
                kind: 'none',
                isRiskBlocked: false,
                isAuthLost: false,
                code: 'CANDIDATE_IDENTITY_CONFLICT',
                chineseReason: conflictMsg
              },
              durationMs: 0
            },
            resolved
          )
        }
        // Item #720: Zero-network short-circuit when the exact same verified attachment version is
        // already archived and passes strict integrity checks on disk (all 4 platforms).
        if (input.execute !== false && !input.out) {
          const archivedHit = await resolveExistingArchivedAttachmentMatch({
            platform: input.platform,
            accountId: resolved.accountId,
            slot: resolved.slot,
            uidHints: [
              input.uid,
              input.candidateRef,
              ...readAllIdHints(rawInp, [
                'uid',
                'userId',
                'userMasterId',
                'geekId',
                'candidateId',
                'candidateRef',
                'resumeNumber',
                'resumeId',
                'securityId'
              ])
            ],
            requestedAttachmentId: preDownloadAttachmentId,
            requestedMessageId: preDownloadMessageId,
            requestedAttachmentIndex: preDownloadAttachmentIndex,
            requestedFilename: preDownloadFilename,
            requestedSentAt: preDownloadSentAt,
            sourceEvidencePath: preDownloadSourceEvidence,
            allowThreadTimestampMatch: !input.out
          }).catch(() => null)
          if (archivedHit?.matched && archivedHit.primaryImUid && archivedHit.filePath) {
            await inboxReconcileStore
              .markAttachmentVerified(
                input.platform,
                resolved.accountId,
                archivedHit.primaryImUid,
                archivedHit.sha256,
                undefined,
                {
                  attachmentId: archivedHit.attachmentId,
                  aliases: archivedHit.aliases,
                  archivedAtMs: archivedHit.archivedAtMs,
                  isHistoricalReplay: true
                }
              )
              .catch(() => undefined)
            const existingDetail = await effectiveTalentPoolStore
              .getTalentPoolCandidate(
                archivedHit.canonicalUid ?? archivedHit.primaryImUid,
                input.platform,
                resolved.accountId
              )
              .catch(() => null)
            const existingContact = existingDetail?.profile.unlockedContact
            const alreadyHydrated = existingDetail
              ? !needsUnlockedOnlineResumeRefresh(existingDetail)
              : false
            const onlineResumeHydration = {
              attempted: false,
              ok: true,
              hasUnlockedPhone: Boolean(extractUnmaskedPhone(existingContact?.phone)),
              hasUnlockedEmail: Boolean(extractUnmaskedEmail(existingContact?.email)),
              hasUnlockedWechat: Boolean(extractUnmaskedWechat(existingContact?.wechat)),
              mobileType: existingContact?.mobileType ?? null,
              skippedReason: alreadyHydrated
                ? 'already_hydrated_with_contact'
                : 'attachment_already_archived'
            }
            const dedupSummary = await buildSanitizedAttachmentSummary({ filePath: archivedHit.filePath, filename: archivedHit.filename })
            const msg = `零网络去重跳过：该候选人的同版本附件简历原件${archivedHit.attachmentId ? `（attachmentId=${archivedHit.attachmentId}）` : ''}已于 ${archivedHit.archivedAt ?? '此前'} 核验归档在本地人才库，已同步消警并直接复用本地原件，无需重复下载。`
            return formatAccountCliToolResult(
              {
                ok: true,
                exitCode: 0,
                category: 'success',
                data: {
                  platform: input.platform,
                  api: 'download',
                  alreadyArchived: true,
                  deduped: true,
                  skippedNetworkDownload: true,
                  attachmentId: archivedHit.attachmentId,
                  sha256: archivedHit.sha256,
                  saved: archivedHit.filePath,
                  savedPath: archivedHit.filePath,
                  archivedAt: archivedHit.archivedAt,
                  message: msg,
                  attachmentTextSummary: dedupSummary,
                  onlineResumeHydration,
                  workbenchArchived: {
                    archived: true,
                    uid: archivedHit.canonicalUid,
                    filename: archivedHit.filename,
                    sha256: archivedHit.sha256,
                    verified: true,
                    alreadyArchived: true
                  }
                },
                errorCode: null,
                errorMessage: null,
                rawStdout: '',
                rawStderr: '',
                signal: {
                  exitCode: 0,
                  category: 'success',
                  kind: 'none',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  code: 'ATTACHMENT_ALREADY_ARCHIVED',
                  chineseReason: msg
                },
                durationMs: 0
              },
              resolved
            )
          }
        }

        const { result } = await runForResolvedAccount(
          'recruit_channel_download',
          input as unknown as Record<string, unknown>,
          resolved,
          () =>
            cliRunner.channelDownload(input.platform, {
              input: input.input,
              candidateRef: input.candidateRef,
              uid: input.uid,
              out: input.out,
              execute: input.execute,
              workspaceDir: resolved.slot.workspaceDir,
              // Defer autoMarkRead until AFTER SHA-256 verification & InboxReconcileStore check
              skipAutoMarkRead: true,
              ...(identityConflict.linkedUids.length > 0
                ? { linkedCandidateUids: identityConflict.linkedUids }
                : {})
            })
        )

        if (result.ok && result.data) {
          const downloaded = extractDownloadedFilePath(result.data, input.out)
          const dataObj = asPlainObject(result.data)
          const resolvedUid =
            input.uid ??
            readAllIdHints(rawInp, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId'])[0] ??
            readFirstNonEmptyString(dataObj, ['uid', 'userId', 'candidateId']) ??
            input.candidateRef ??
            readAllIdHints(rawInp, ['candidateRef', 'resumeNumber', 'resumeId', 'securityId'])[0] ??
            (downloaded ? path.basename(downloaded.localPath, path.extname(downloaded.localPath)) : null)
          const resolvedName =
            input.name ??
            readFirstNonEmptyString(rawInp, ['name', 'candidateName', 'userName']) ??
            readFirstNonEmptyString(dataObj, ['name', 'candidateName', 'userName'])

          let autoPushResult: AutoPushAttemptResult | null = null
          let onlineResumeHydration: {
            attempted: boolean
            ok: boolean
            hasUnlockedPhone: boolean
            hasUnlockedEmail: boolean
            hasUnlockedWechat: boolean
            mobileType: number | null
            skippedReason?: string
            errorCode?: string
          } | null = null
          let onlineResumeExportHydration: {
            attempted: boolean
            ok: boolean
            format: LiepinOnlineExportFormat
            sha256?: string | null
            containsContactInfo?: boolean | null
            skippedReason?: string
            errorCode?: string
          } | null = null
          let workbenchArchived: {
            archived: boolean
            uid: string | null
            filename: string | null
            sha256: string | null
            verified: boolean
            reason?: string
          } = {
            archived: false,
            uid: resolvedUid,
            filename: downloaded?.filename ?? null,
            sha256: null,
            verified: false
          }

          let attachmentTextSummary: Awaited<ReturnType<typeof buildSanitizedAttachmentSummary>> | null = null
          if (downloaded && resolvedUid) {
            const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
            try {
              const resolvedLocalPath = path.isAbsolute(downloaded.localPath)
                ? downloaded.localPath
                : path.resolve(resolved.slot.workspaceDir || configStore.getHrWorkspace(), downloaded.localPath)
              const resolvedChannel =
                captureBatchStore?.lookupSourcingChannel(input.platform, resolvedUid, input.candidateRef ?? null) ?? 'im'
              const reboundJob = await resolveInboxCandidateRealJob({
                platform: input.platform, accountId: resolved.accountId, uid: resolvedUid,
                uidAliases: [input.uid, input.candidateRef, readFirstNonEmptyString(dataObj, ['uid', 'userId'])],
                explicitJobKey: resolvedJobKey ?? readFirstNonEmptyString(dataObj, ['jobKey', 'jobNumber', 'jobId', 'encryptJobId']),
                explicitJobTitle: resolvedJobTitle ?? extractJobTitleHint(dataObj),
                inboxReconcileStore, captureBatchStore, talentPoolStore: effectivePool, jobPromptStore
              })
              const effectiveDownloadJobKey = reboundJob.attributed ? reboundJob.jobKey : resolvedJobKey
              const effectiveDownloadJobTitle = reboundJob.attributed ? reboundJob.jobTitle : resolvedJobTitle
              const downloadedAttachmentId =
                readFirstNonEmptyString(input.input, ['attachmentIdText', 'attachmentId', 'attachmentMessageId', 'fileId']) ??
                readFirstNonEmptyString(dataObj, ['attachmentId', 'attachmentIdText', 'attachmentMessageId', 'fileId']) ??
                null
              const downloadedMessageId =
                readFirstNonEmptyString(input.input, ['msgId', 'messageId']) ??
                readFirstNonEmptyString(dataObj, ['msgId', 'messageId']) ??
                null
              const downloadedAttachmentIndex =
                parseNonNegativeSafeInt(rawInp.attachmentIndex !== undefined ? rawInp.attachmentIndex : rawInp.index) ??
                parseNonNegativeSafeInt(dataObj?.attachmentIndex !== undefined ? dataObj.attachmentIndex : dataObj?.index)
              const downloadedSentAt =
                readFirstNonEmptyString(input.input, ['sentAt', 'sendTime']) ??
                readFirstNonEmptyString(dataObj, ['sentAt', 'sendTime']) ??
                null
              const archivedRes = await effectivePool.archiveVerifiedOriginalAttachment({
                platform: input.platform, accountId: resolved.accountId, accountLabel: displayLabel,
                uid: resolvedUid, localPath: resolvedLocalPath, name: resolvedName,
                jobKey: effectiveDownloadJobKey, jobTitle: effectiveDownloadJobTitle,
                filename: downloaded.filename, attachmentId: downloadedAttachmentId,
                messageId: downloadedMessageId, attachmentIndex: downloadedAttachmentIndex,
                sentAt: downloadedSentAt, sourcingChannel: resolvedChannel
              })
              attachmentTextSummary = await buildSanitizedAttachmentSummary({
                filePath: archivedRes.attachment.archivedPath ?? resolvedLocalPath,
                filename: archivedRes.attachment.filename ?? downloaded.filename,
                mimeType: archivedRes.attachment.mimeType
              })
              if (captureBatchStore) {
                await captureBatchStore.recordAttachmentCapture({
                  platform: input.platform, accountId: resolved.accountId, accountLabel: displayLabel,
                  uid: archivedRes.uid, capturedAt: archivedRes.attachment.archivedAt ?? new Date().toISOString(),
                  jobKey: effectiveDownloadJobKey ?? archivedRes.jobKey ?? null,
                  jobTitle: effectiveDownloadJobTitle ?? archivedRes.jobTitle ?? null,
                  sourcingChannel: 'im', preserveExistingSourcingChannel: false, surfaceInFreshImBatch: true,
                  greeted: archivedRes.greeted ?? false, greetedAt: archivedRes.greetedAt ?? null,
                  hasArchivedOriginalResume: archivedRes.hasOriginalResume ?? false, attachmentVerified: true
                }).catch(() => undefined)
              }
              workbenchArchived = {
                archived: true,
                uid: archivedRes.uid,
                filename: archivedRes.attachment.filename,
                sha256: archivedRes.attachment.sha256,
                verified: archivedRes.attachment.verified
              }
              if (archivedRes.attachment.verified) {
                const preThreadForVerify = await inboxReconcileStore
                  .getThread(input.platform, resolved.accountId, resolvedUid)
                  .catch(() => null)
                const rawCandidateAliases = [
                  archivedRes.uid,
                  input.uid,
                  input.candidateRef,
                  readFirstNonEmptyString(rawInp, ['uid', 'userId', 'geekId']),
                  readFirstNonEmptyString(rawInp, ['candidateRef', 'resumeNumber', 'securityId']),
                  readFirstNonEmptyString(dataObj, ['uid', 'userId', 'candidateId']),
                  readFirstNonEmptyString(dataObj, ['resumeNumber', 'candidateRef', 'securityId'])
                ].filter((v): v is string => Boolean(v))
                // Item #720 R2-P1-1: Never merge an alias that already belongs to a DIFFERENT candidate
                // (checking InboxReconcileStore aliases/threads AND TalentPool / SQLite ledger index)!
                const postDownloadLedger = await inspectLocalCandidateLedger(
                  input.platform,
                  resolved.slot.workspaceDir || configStore.getHrWorkspace(),
                  effectivePool,
                  resolved.accountId
                ).catch(() => null)
                const isAliasOwnedByOtherCandidate = async (candTok: string): Promise<boolean> => {
                  if (candTok === resolvedUid || candTok === archivedRes.uid) return false
                  const existingAliased = await inboxReconcileStore
                    .resolveAlias(input.platform, resolved.accountId, candTok)
                    .catch(() => null)
                  if (
                    existingAliased &&
                    existingAliased !== resolvedUid &&
                    existingAliased !== archivedRes.uid
                  ) {
                    return true
                  }
                  const existingThread = await inboxReconcileStore
                    .getThread(input.platform, resolved.accountId, candTok)
                    .catch(() => null)
                  if (
                    existingThread &&
                    existingThread.uid !== resolvedUid &&
                    existingThread.uid !== archivedRes.uid
                  ) {
                    return true
                  }
                  const existingLedgerCanon =
                    postDownloadLedger?.resolveCanonicalUid(candTok, candTok) ?? null
                  if (
                    existingLedgerCanon &&
                    existingLedgerCanon !== candTok &&
                    existingLedgerCanon !== resolvedUid &&
                    existingLedgerCanon !== archivedRes.uid
                  ) {
                    return true
                  }
                  const existingLedgerMeta =
                    postDownloadLedger?.verifiedAttachmentMetaByUid?.get(candTok)
                  if (
                    existingLedgerMeta &&
                    existingLedgerMeta.canonicalUid !== resolvedUid &&
                    existingLedgerMeta.canonicalUid !== archivedRes.uid
                  ) {
                    return true
                  }
                  const existingPool = await effectivePool
                    .getTalentPoolCandidate(candTok, input.platform, resolved.accountId)
                    .catch(() => null)
                  if (
                    existingPool &&
                    existingPool.profile.uid !== resolvedUid &&
                    existingPool.profile.uid !== archivedRes.uid
                  ) {
                    return true
                  }
                  return false
                }
                const verifyAliases: string[] = []
                for (const candTok of [...new Set(rawCandidateAliases)]) {
                  if (!(await isAliasOwnedByOtherCandidate(candTok))) {
                    verifyAliases.push(candTok)
                  }
                }
                // Item #720 R2-P1-4 / R3-P1-4: Re-downloading an already-archived historical attachment A
                // (even after archiving another version C!) MUST pass A's ORIGINAL archived/sent timestamp
                // (NOT Date.now()!) so newer ID-less pending attachment B is NEVER cleared!
                const matchedHistoricalVersion = (archivedRes.attachment.archivedVersions ?? []).find(
                  (v) =>
                    (archivedRes.attachment.sha256 &&
                      v.sha256.trim().toLowerCase() ===
                        archivedRes.attachment.sha256.trim().toLowerCase()) ||
                    (downloadedAttachmentId && v.attachmentId === downloadedAttachmentId)
                )
                const originalArchivedAtMs =
                  parseLooseTimestampMs(matchedHistoricalVersion?.archivedAt) ??
                  parseLooseTimestampMs(matchedHistoricalVersion?.sentAt) ??
                  parseLooseTimestampMs(archivedRes.attachment.archivedAt)
                const isHistoricalReplay =
                  archivedRes.isNewAttachment === false ||
                  Boolean(
                    downloadedAttachmentId &&
                      preThreadForVerify?.downloadedAttachmentIds?.includes(downloadedAttachmentId)
                  )
                await inboxReconcileStore
                  .markAttachmentVerified(
                    input.platform,
                    resolved.accountId,
                    resolvedUid,
                    archivedRes.attachment.sha256,
                    undefined,
                    {
                      attachmentId: downloadedAttachmentId,
                      aliases: verifyAliases,
                      archivedAtMs: originalArchivedAtMs,
                      isHistoricalReplay
                    }
                  )
                  .catch(() => undefined)
                recordRoundEvent(input.platform, resolved.accountId, {
                  kind: 'attachment_downloaded'
                })
              }

              // Item #244 (All 4 platforms): Best-effort unlocked online-resume hydration after attachment archive;
              // Part 3 official PDF/Word sidecar export remains Liepin-only.
              // Wrapped in independent try/catch with 45s soft timeouts so ANY failure NEVER blocks attachment archive or auto Zhiyu push.
              if (input.execute !== false) {
                const candidateWorkspaceDir = resolved.slot.workspaceDir || configStore.getHrWorkspace()
                let currentDetail = await effectivePool
                  .getTalentPoolCandidate(archivedRes.uid, input.platform, resolved.accountId)
                  .catch(() => null)
                const runHydrationRoute = () =>
                  resolvePostDownloadResumeHydrationRoute({
                    platform: input.platform,
                    archivedUid: archivedRes.uid,
                    input,
                    rawInp,
                    dataObj,
                    resolvedJobKey: resolvedJobKey ?? null,
                    currentDetail,
                    candidateWorkspaceDir,
                    cliRunner
                  })
                const hydrationRoute = await (typeof cliRunner.runWithAccountSlot === 'function'
                  ? cliRunner.runWithAccountSlot(resolved.slot, runHydrationRoute)
                  : runHydrationRoute()
                ).catch(() => null)

                // Step A (All 4 platforms): Hydrate unlocked online resume once when missing or lacking unlocked contact
                try {
                  if (!needsUnlockedOnlineResumeRefresh(currentDetail)) {
                    const existingContact = currentDetail?.profile.unlockedContact
                    onlineResumeHydration = {
                      attempted: false,
                      ok: true,
                      hasUnlockedPhone: Boolean(extractUnmaskedPhone(existingContact?.phone)),
                      hasUnlockedEmail: Boolean(extractUnmaskedEmail(existingContact?.email)),
                      hasUnlockedWechat: Boolean(extractUnmaskedWechat(existingContact?.wechat)),
                      mobileType: existingContact?.mobileType ?? null,
                      skippedReason: 'already_hydrated_with_contact'
                    }
                  } else if (!hydrationRoute) {
                    onlineResumeHydration = {
                      attempted: false,
                      ok: false,
                      hasUnlockedPhone: false,
                      hasUnlockedEmail: false,
                      hasUnlockedWechat: false,
                      mobileType: null,
                      skippedReason: 'missing_route_for_resume_refresh'
                    }
                  } else {
                    const runHydrateResume = () =>
                      cliRunner.channelResume(input.platform, hydrationRoute.channelResumeParams)
                    const resumeRes = await withSoftTimeout(
                      typeof cliRunner.runWithAccountSlot === 'function'
                        ? cliRunner.runWithAccountSlot(resolved.slot, runHydrateResume)
                        : runHydrateResume(),
                      POST_DOWNLOAD_HYDRATION_TIMEOUT_MS,
                      `${input.platform.toUpperCase()}_ONLINE_RESUME_HYDRATION`
                    )
                    if (resumeRes.ok && resumeRes.data) {
                      await effectivePool.archiveOriginalResumeFromPayload(resumeRes.data, {
                        uid: archivedRes.uid,
                        platform: input.platform,
                        candidateRef: hydrationRoute.archiveCandidateRef,
                        jobId: hydrationRoute.archiveJobId,
                        jobTitle: resolvedJobTitle ?? archivedRes.jobTitle ?? null,
                        accountId: resolved.accountId,
                        accountLabel: displayLabel,
                        sourcingChannel: 'im',
                        ...(hydrationRoute.contactMeta ? { contactMeta: hydrationRoute.contactMeta } : {})
                      })
                      currentDetail = await effectivePool
                        .getTalentPoolCandidate(archivedRes.uid, input.platform, resolved.accountId)
                        .catch(() => currentDetail)
                      if (captureBatchStore) {
                        await captureBatchStore
                          .recordAttachmentCapture({
                            platform: input.platform,
                            accountId: resolved.accountId,
                            accountLabel: displayLabel,
                            uid: archivedRes.uid,
                            capturedAt: archivedRes.attachment.archivedAt ?? new Date().toISOString(),
                            jobKey: hydrationRoute.archiveJobId ?? resolvedJobKey ?? archivedRes.jobKey ?? null,
                            jobTitle: resolvedJobTitle ?? archivedRes.jobTitle ?? null,
                            sourcingChannel: 'im',
                            preserveExistingSourcingChannel: true,
                            surfaceInFreshImBatch: false,
                            greeted: archivedRes.greeted ?? false,
                            greetedAt: archivedRes.greetedAt ?? null,
                            hasArchivedOriginalResume: true,
                            attachmentVerified: true
                          })
                          .catch(() => undefined)
                      }
                      const refreshedContact = currentDetail?.profile.unlockedContact
                      onlineResumeHydration = {
                        attempted: true,
                        ok: true,
                        hasUnlockedPhone: Boolean(extractUnmaskedPhone(refreshedContact?.phone)),
                        hasUnlockedEmail: Boolean(extractUnmaskedEmail(refreshedContact?.email)),
                        hasUnlockedWechat: Boolean(extractUnmaskedWechat(refreshedContact?.wechat)),
                        mobileType: refreshedContact?.mobileType ?? null
                      }
                    } else {
                      onlineResumeHydration = {
                        attempted: true,
                        ok: false,
                        hasUnlockedPhone: false,
                        hasUnlockedEmail: false,
                        hasUnlockedWechat: false,
                        mobileType: null,
                        errorCode: resumeRes.errorCode ?? 'RESUME_HYDRATION_FAILED'
                      }
                    }
                  }
                } catch (hydrateErr) {
                  const errCode =
                    hydrateErr && typeof hydrateErr === 'object' && 'code' in hydrateErr
                      ? String((hydrateErr as { code?: unknown }).code || 'RESUME_HYDRATION_ERROR')
                      : 'RESUME_HYDRATION_ERROR'
                  onlineResumeHydration = {
                    attempted: true,
                    ok: false,
                    hasUnlockedPhone: false,
                    hasUnlockedEmail: false,
                    hasUnlockedWechat: false,
                    mobileType: null,
                    errorCode: errCode
                  }
                }

                // Step B (Liepin & Zhilian): Official platform online-resume export sidecar (strictly isolated from `attachment`)
                if (input.platform === 'liepin') {
                  const hydrateCandidateRef =
                    hydrationRoute?.archiveCandidateRef ||
                    input.candidateRef?.trim() ||
                    readFirstNonEmptyString(rawInp, ['candidateRef']) ||
                    currentDetail?.profile.candidateRef ||
                    undefined
                  const hydrateJobId =
                    hydrationRoute?.archiveJobId ||
                    readRawNonCompositeJobId(
                      resolvedJobKey,
                      currentDetail?.originalResume?.jobId,
                      currentDetail?.profile.contactMeta?.jobId,
                      currentDetail?.profile.latestJobKey
                    )
                  try {
                    const defaultFmt: LiepinOnlineExportFormat = DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT
                    const latestResumeSha =
                      currentDetail?.originalResume?.responseSha256 ??
                      currentDetail?.profile.originalResumeSha256 ??
                      null
                    const existingExport = currentDetail?.profile.onlineResumeExport
                    const exportResumeId =
                      currentDetail?.originalResume?.resumeId ??
                      currentDetail?.profile.resumeId ??
                      undefined
                    if (
                      existingExport?.kind === 'platform_online_export' &&
                      existingExport.verified &&
                      existingExport.format === defaultFmt &&
                      latestResumeSha &&
                      existingExport.sourceResumeSha256 === latestResumeSha
                    ) {
                      onlineResumeExportHydration = {
                        attempted: false,
                        ok: true,
                        format: defaultFmt,
                        sha256: existingExport.sha256,
                        containsContactInfo: existingExport.containsContactInfo ?? null,
                        skippedReason: 'already_exported_for_current_resume'
                      }
                    } else if (!hydrateCandidateRef && !exportResumeId) {
                      onlineResumeExportHydration = {
                        attempted: false,
                        ok: false,
                        format: defaultFmt,
                        skippedReason: 'missing_route_for_online_export'
                      }
                    } else {
                      const exportRes = await withSoftTimeout(
                        cliRunner.exportLiepinOnlineResume({
                          candidateRef: hydrateCandidateRef,
                          resumeId: exportResumeId,
                          jobId: hydrateJobId,
                          format: defaultFmt,
                          workspaceDir: candidateWorkspaceDir
                        }),
                        POST_DOWNLOAD_HYDRATION_TIMEOUT_MS,
                        'LIEPIN_ONLINE_EXPORT'
                      )
                      const exportedFile = exportRes.ok
                        ? extractExportedOnlineResumeFile(exportRes.data)
                        : null
                      if (exportRes.ok && exportedFile) {
                        const resolvedExportPath = path.isAbsolute(exportedFile.localPath)
                          ? exportedFile.localPath
                          : path.resolve(candidateWorkspaceDir, exportedFile.localPath)
                        const extractedProbe = await extractLocalAttachmentText({
                          filePath: resolvedExportPath,
                          filename: exportedFile.filename ?? path.basename(resolvedExportPath),
                          mimeType: exportedFile.format === 'pdf' ? 'application/pdf' : undefined,
                          maxChars: 16_000
                        }).catch(() => null)
                        const containsContactInfo = detectContactPresenceInText(extractedProbe?.text)
                        const savedExport = await effectivePool.archiveOnlineResumeExport({
                          platform: 'liepin',
                          uid: archivedRes.uid,
                          localPath: resolvedExportPath,
                          format: exportedFile.format,
                          filename: exportedFile.filename,
                          sourceResumeSha256: latestResumeSha,
                          containsContactInfo,
                          accountId: resolved.accountId,
                          accountLabel: displayLabel
                        })
                        onlineResumeExportHydration = {
                          attempted: true,
                          ok: true,
                          format: savedExport.onlineResumeExport.format,
                          sha256: savedExport.onlineResumeExport.sha256,
                          containsContactInfo: savedExport.onlineResumeExport.containsContactInfo ?? null
                        }
                      } else {
                        onlineResumeExportHydration = {
                          attempted: true,
                          ok: false,
                          format: defaultFmt,
                          errorCode: exportRes.errorCode ?? 'ONLINE_EXPORT_FAILED'
                        }
                      }
                    }
                  } catch (exportErr) {
                    const errCode =
                      exportErr && typeof exportErr === 'object' && 'code' in exportErr
                        ? String((exportErr as { code?: unknown }).code || 'ONLINE_EXPORT_ERROR')
                        : 'ONLINE_EXPORT_ERROR'
                      onlineResumeExportHydration = {
                        attempted: true,
                        ok: false,
                        format: DEFAULT_LIEPIN_ONLINE_EXPORT_FORMAT,
                        errorCode: errCode
                      }
                    }
                  } else if (input.platform === 'zhilian') {
                    // Item #251 Hook 3 (Workbench-Entry-Only): attachment-arrived Zhilian candidate -> best-effort 1-time official PDF export
                    // Completely independent from Priority 1 original attachment archive & AutoZhiyuPushService.
                    onlineResumeExportHydration = await maybeAutoExportZhilianOfficialPdf({
                      uid: archivedRes.uid,
                      resolved,
                      displayLabel,
                      rawInput: rawInp,
                      jobKeyHint: hydrationRoute?.archiveJobId ?? resolvedJobKey ?? archivedRes.jobKey ?? null,
                      resumeNumberHint: hydrationRoute?.archiveCandidateRef ?? input.candidateRef ?? null,
                      enterScene: 'RECOMMEND_TAB'
                    }).catch(() => ({
                      attempted: true,
                      ok: false,
                      format: 'pdf' as const,
                      errorCode: 'ONLINE_EXPORT_ERROR'
                    }))
                  }
                }

              if (autoZhiyuPushService) {
                const invokeOpts = ambientInvokeToolOptions.getStore()
                autoPushResult = await autoZhiyuPushService
                  .maybeAutoPushCandidate({
                    platform: input.platform,
                    uid: archivedRes.uid,
                    accountId: resolved.accountId,
                    accountLabel: displayLabel,
                    jobKey: effectiveDownloadJobKey ?? archivedRes.jobKey ?? null,
                    jobTitle: effectiveDownloadJobTitle ?? archivedRes.jobTitle ?? null,
                    trigger: 'attachment_archived',
                    isNewAttachment: archivedRes.isNewAttachment,
                    sessionId: invokeOpts?.sessionId ?? null,
                    forbiddenSession: invokeOpts?.forbiddenAutoPushSession
                  })
                  .catch(() => null)
              }
            } catch (archErr) {
              workbenchArchived = {
                archived: false,
                uid: resolvedUid,
                filename: downloaded.filename,
                sha256: null,
                verified: false,
                reason: archErr instanceof Error ? archErr.message : String(archErr)
              }
            }
          }

          let finalDownloadResult: CliExecutionResult<Record<string, unknown>> = result
          const isRealExecute = input.execute !== false
          if (
            isRealExecute &&
            workbenchArchived.archived &&
            workbenchArchived.verified &&
            typeof cliRunner.maybeAutoMarkReadAfterVerifiedAction === 'function'
          ) {
            // A04: Only accept plausible chat UIDs (1-15 digits for Zhilian, 1-18 for BOSS, rejecting
            // 32-digit synthetic numeric archive/export keys), prefer chat-evidenced slot aliases,
            // and skip safely on conflicting chat UIDs!
            const pickPlausibleChatUid = (values: readonly unknown[]): string[] => {
              const found: string[] = []
              const maxExtraDigits = input.platform === 'zhilian' ? 14 : 17
              const re = new RegExp(`^[1-9]\\d{0,${maxExtraDigits}}$`)
              for (const v of values) {
                const s =
                  typeof v === 'string'
                    ? v.trim()
                    : typeof v === 'number' && Number.isSafeInteger(v) && v > 0
                      ? String(v)
                      : ''
                if (s && re.test(s) && !found.includes(s)) found.push(s)
              }
              return found
            }
            const reliableChatUidForMarkRead: string | undefined =
              input.platform === 'zhilian' || input.platform === 'boss'
                ? await (async (): Promise<string | undefined> => {
                    const directCandidates = pickPlausibleChatUid([
                      rawInp.userId,
                      dataObj?.userId,
                      dataObj?.uid,
                      input.uid,
                      rawInp.uid
                    ])
                    let aliasCandidates: string[] = []
                    if (
                      input.platform === 'zhilian' &&
                      typeof cliRunner.lookupZhilianUidAlias === 'function'
                    ) {
                      const lookupAliasInSlot = async (): Promise<string[]> => {
                        const hits: string[] = []
                        for (const cand of [
                          input.candidateRef,
                          readFirstNonEmptyString(rawInp, [
                            'resumeNumber',
                            'sessionId',
                            'attachmentIdText',
                            'attachmentId'
                          ]),
                          input.uid
                        ]) {
                          if (!cand) continue
                          const mapped = cliRunner.lookupZhilianUidAlias(cand)
                          if (mapped && /^[1-9]\d{0,14}$/.test(mapped) && !hits.includes(mapped)) {
                            hits.push(mapped)
                          }
                        }
                        return hits
                      }
                      aliasCandidates = await (typeof cliRunner.runWithAccountSlot === 'function'
                        ? cliRunner.runWithAccountSlot(resolved.slot, lookupAliasInSlot)
                        : lookupAliasInSlot())
                    }
                    if (aliasCandidates.length > 1 || directCandidates.length > 1) {
                      return undefined
                    }
                    const primaryAlias = aliasCandidates[0]
                    const primaryDirect = directCandidates[0]
                    if (primaryAlias && primaryDirect && primaryAlias !== primaryDirect) {
                      return undefined
                    }
                    return primaryAlias ?? primaryDirect
                  })()
                : workbenchArchived.uid ?? input.uid
            if ((input.platform === 'zhilian' || input.platform === 'boss') && !reliableChatUidForMarkRead) {
              // P0-05: NEVER fall back to workbenchArchived.uid (neither non-numeric archive key nor
              // unverified numeric archive key) when no reliable platform chat UID is available!
              finalDownloadResult = {
                ...result,
                data: {
                  ...(dataObj ?? {}),
                  autoMarkRead: {
                    attempted: false,
                    ok: false,
                    platform: input.platform,
                    skippedReason: 'missing_reliable_chat_uid'
                  }
                }
              }
            } else {
              const { result: marked } = await runForResolvedAccount(
                'recruit_channel_download',
                input as unknown as Record<string, unknown>,
                resolved,
                () =>
                  cliRunner.maybeAutoMarkReadAfterVerifiedAction(input.platform, result, {
                    action: 'download',
                    candidateRef: input.candidateRef,
                    uid: reliableChatUidForMarkRead,
                    input: rawInp,
                    workspaceDir: resolved.slot.workspaceDir
                  })
              )
              finalDownloadResult = marked
            }
          }
          const finalDataObj = asPlainObject(finalDownloadResult.data) ?? dataObj
          // C01: Unified primary vs side-effect outcome telemetry (opaque counts, 0 PII)
          roundProgressTracker.recordActionOutcome(
            workbenchArchived.archived ? 'primary_succeeded' : 'primary_failed'
          )
          const autoMarkReadSummary = asPlainObject(finalDataObj?.autoMarkRead)
          if (autoMarkReadSummary) {
            roundProgressTracker.recordActionOutcome(
              autoMarkReadSummary.ok === true
                ? 'side_effect_auto_mark_read_succeeded'
                : 'side_effect_auto_mark_read_skipped'
            )
          }
          if (onlineResumeExportHydration?.attempted) {
            const hydrationStatus =
              'status' in onlineResumeExportHydration
                ? (onlineResumeExportHydration as { status?: string }).status
                : undefined
            if (onlineResumeExportHydration.ok) {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_completed')
            } else if (
              hydrationStatus === 'accepted' ||
              hydrationStatus === 'pending' ||
              hydrationStatus === 'create_outcome_unknown' ||
              onlineResumeExportHydration.errorCode === 'EXPORT_ACCEPTED_PENDING_FETCH' ||
              onlineResumeExportHydration.errorCode === 'EXPORT_CREATE_OUTCOME_UNKNOWN'
            ) {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_deferred')
            } else {
              roundProgressTracker.recordActionOutcome('side_effect_online_export_failed')
            }
          }
          const enrichedData =
            finalDataObj !== null
              ? {
                  ...finalDataObj,
                  workbenchArchived,
                  ...(attachmentTextSummary ? { attachmentTextSummary } : {}),
                  ...(onlineResumeHydration ? { onlineResumeHydration } : {}),
                  ...(onlineResumeExportHydration ? { onlineResumeExportHydration } : {}),
                  ...(autoPushResult ? { autoPushResult } : {})
                }
              : {
                  result: finalDownloadResult.data,
                  workbenchArchived,
                  ...(attachmentTextSummary ? { attachmentTextSummary } : {}),
                  ...(onlineResumeHydration ? { onlineResumeHydration } : {}),
                  ...(onlineResumeExportHydration ? { onlineResumeExportHydration } : {}),
                  ...(autoPushResult ? { autoPushResult } : {})
                }
          return formatAccountCliToolResult(
            { ...finalDownloadResult, data: enrichedData },
            resolved
          )
        }
        return formatAccountCliToolResult(result, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const mergeControlledChatWriteInput = (
    parsed: z.infer<typeof channelControlledChatWriteInputSchema>
  ): Record<string, unknown> | undefined => {
    const base: Record<string, unknown> = { ...(parsed.input ?? {}) }
    if (parsed.candidate) {
      const existingCand = asPlainObject(base.candidate)
      base.candidate = existingCand ? { ...parsed.candidate, ...existingCand } : { ...parsed.candidate }
    }
    if (parsed.conversation) {
      const existingConv = asPlainObject(base.conversation)
      base.conversation = existingConv
        ? { ...parsed.conversation, ...existingConv }
        : { ...parsed.conversation }
    }
    const topScalarPairs: ReadonlyArray<[string, unknown]> = [
      ['source', parsed.source],
      ['candidateRef', parsed.candidateRef],
      ['uid', parsed.uid],
      ['securityId', parsed.securityId],
      ['jobId', parsed.jobId],
      ['encryptJobId', parsed.encryptJobId],
      ['jobName', parsed.jobName],
      ['expectId', parsed.expectId],
      ['lid', parsed.lid],
      ['suid', parsed.suid],
      ['geekSource', parsed.geekSource],
      ['friendSource', parsed.friendSource],
      ['message', parsed.message],
      ['template', parsed.template],
      ['greetingText', parsed.greetingText],
      ['text', parsed.text],
      ['searchChatBudgetRemaining', parsed.searchChatBudgetRemaining],
      ['dailyTargetUsed', parsed.dailyTargetUsed],
      ['messageIds', parsed.messageIds],
      ['reason', parsed.reason],
      ['handledEvidence', parsed.handledEvidence],
      ['recruitmentType', parsed.recruitmentType],
      ['roleKey', parsed.roleKey]
    ]
    for (const [k, v] of topScalarPairs) {
      if (v !== undefined && base[k] === undefined) {
        base[k] = v
      }
    }
    return Object.keys(base).length > 0 ? base : undefined
  }

  const extractWriteCandidateHints = (rawInp?: Record<string, unknown>): Array<string | null> => {
    if (!rawInp) return []
    const cand = asPlainObject(rawInp.candidate)
    const conv = asPlainObject(rawInp.conversation)
    return [
      readFirstNonEmptyString(rawInp, ['uid', 'userId', 'candidateId', 'candidateRef', 'resumeNumber', 'securityId', 'conversationId']),
      readFirstNonEmptyString(cand, ['uid', 'userId', 'geekId', 'encryptGeekId', 'candidateRef', 'resumeNumber', 'securityId']),
      readFirstNonEmptyString(conv, ['uid', 'conversationId', 'sessionId'])
    ]
  }

  /**
   * Unified candidate-scoped pre-write gate for `recruit_channel_greet`, `recruit_channel_send`,
   * and `recruit_channel_request_attachment` (`execute === true`).
   *
   * Core product principle:
   * - ONLY real platform ban/risk/captcha/login-expiry (`platform-stop.json`) or an active live
   *   concurrent process lock (`pidAlive === true`) blocks the account slot.
   * - Historical unresolved write records are checked strictly at `(same account + same candidate)`
   *   granularity: matching candidates return a clear non-fatal skip result (`ok: true`, `data.skipped: true`,
   *   `CANDIDATE_UNRESOLVED_HISTORY_SKIPPED`) instructing the Bot to skip this candidate and continue to
   *   the next one without resending; ALL other candidates pass with zero interception.
   * - Corrupt or unattributable historical records (and dead lock files with `pidAlive !== true`)
   *   are automatically audit-archived to `resolved/` and skipped without freezing the account.
   */
  const evaluateCandidatePreWriteGate = async (params: {
    platform: PlatformId
    operation: 'greet' | 'send' | 'request-attachment'
    resolved: ResolvedAccountInfo
    effectiveInput?: Record<string, unknown>
    extraCandidateHints?: ReadonlyArray<string | null | undefined>
  }): Promise<
    | { action: 'allow' }
    | { action: 'block' | 'skip_candidate'; result: CliExecutionResult<Record<string, unknown>> }
  > => {
    const { platform, operation, resolved, effectiveInput, extraCandidateHints } = params
    const opLabelZh =
      operation === 'greet'
        ? '打招呼'
        : operation === 'send'
          ? '发送消息'
          : '索要附件请求'

    const resolvedDirs = coordinator.resolveEffectiveSlotStateDirs
      ? await coordinator.resolveEffectiveSlotStateDirs(resolved.slotKey)
      : {
          primaryDir: coordinator.getSlotStateDir(resolved.slotKey),
          allDirs: [coordinator.getSlotStateDir(resolved.slotKey)],
          bindingError: null
        }
    const stateRootOverride = coordinator.getPlatformStateRoot?.() ?? null
    let diskStop: Awaited<ReturnType<typeof inspectPlatformStopFile>> = null
    try {
      for (const dirPath of resolvedDirs.allDirs) {
        const foundStop = await inspectPlatformStopFile(
          platform,
          stateRootOverride,
          resolved.accountId,
          dirPath,
          {
            boundStateDir: dirPath !== resolved.slot.stateRoot ? dirPath : null,
            disableAllBindingsScan: true
          }
        )
        if (foundStop) {
          diskStop = foundStop
          break
        }
      }
      if (!diskStop) {
        diskStop = await inspectPlatformStopFile(
          platform,
          stateRootOverride,
          resolved.accountId,
          resolvedDirs.primaryDir
        )
      }
    } catch (stopErr) {
      const msg = `只读核查平台停机保护文件失败（${stopErr instanceof Error ? stopErr.message : String(stopErr)}），已保守拦截${opLabelZh}。`
      return {
        action: 'block',
        result: {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: { ok: false, errorCode: 'PLATFORM_STOP_READ_FAILED', operation },
          errorCode: 'PLATFORM_STOP_READ_FAILED',
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: false,
            code: 'PLATFORM_STOP_READ_FAILED',
            chineseReason: msg
          },
          durationMs: 0
        }
      }
    }
    if (diskStop) {
      const isAuthExpiry = diskStop.isSessionExpiryOnly === true
      const stopCode = isAuthExpiry
        ? platform === 'zhilian'
          ? 'ZHILIAN_SESSION_INVALID'
          : platform === 'boss'
            ? 'BOSS_SESSION_INVALID'
            : 'SESSION_EXPIRED'
        : diskStop.code || 'PLATFORM_STOP_PRESENT'
      const msg = isAuthExpiry
        ? `磁盘检测到${PLATFORM_DISPLAY_LABELS[platform]}登录态已失效（${diskStop.summary}），严禁在未重新登录核验前下发${opLabelZh}。`
        : `磁盘检测到${PLATFORM_DISPLAY_LABELS[platform]}平台风控/安全暂停记录（${stopCode}），严禁下发${opLabelZh}。`
      return {
        action: 'block',
        result: {
          ok: false,
          exitCode: 2,
          category: isAuthExpiry ? 'auth_required' : 'risk_blocked',
          data: { ok: false, errorCode: stopCode, operation },
          errorCode: stopCode,
          errorMessage: msg,
          rawStdout: '',
          rawStderr: msg,
          signal: {
            exitCode: 2,
            category: isAuthExpiry ? 'auth_required' : 'risk_blocked',
            kind: 'risk_or_auth',
            isRiskBlocked: !isAuthExpiry,
            isAuthLost: isAuthExpiry,
            retryable: false,
            code: stopCode,
            chineseReason: msg
          },
          durationMs: 0
        }
      }
    }

    const effectiveIsPidAlive = coordinator.getIsPidAlive?.()
    let dirInspections: Awaited<ReturnType<typeof inspectSlotLocksAndIntents>>[] = []
    let lockState: Awaited<ReturnType<typeof inspectSlotLocksAndIntents>> | null = null
    try {
      dirInspections = await Promise.all(
        resolvedDirs.allDirs.map((dirPath) =>
          inspectSlotLocksAndIntents(dirPath, {
            platform,
            workspaceDir: resolved.slot.workspaceDir,
            isPidAlive: effectiveIsPidAlive
          })
        )
      )
      lockState =
        dirInspections.length === 1 ? dirInspections[0]! : mergeSlotLockInspections(dirInspections)
    } catch {
      // Non-fatal: do not freeze account on unexpected historical inspection failure
      return { action: 'allow' }
    }

    // 1. Live concurrent process lock (`pidAlive === true`) still blocks concurrent writes on this slot
    const activeLock = lockState.activePidLocks[0] ?? null
    if (activeLock) {
      const reqId = activeLock.requestId ?? null
      const blockMsg = `当前账号槽位有活跃写进程锁（PID=${activeLock.pid ?? '未知'}），严禁并发下发${opLabelZh}，请等待原任务自然结束后继续。`
      return {
        action: 'block',
        result: {
          ok: false,
          exitCode: 1,
          category: 'business_error',
          data: {
            ok: false,
            errorCode: 'ACCOUNT_LOCK_ACTIVE_PID',
            unresolvedRequestId: reqId,
            operation: activeLock.operation ?? operation
          },
          errorCode: 'ACCOUNT_LOCK_ACTIVE_PID',
          errorMessage: blockMsg,
          rawStdout: '',
          rawStderr: blockMsg,
          signal: {
            exitCode: 1,
            category: 'business_error',
            kind: 'business_error',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: false,
            code: 'ACCOUNT_LOCK_ACTIVE_PID',
            chineseReason: blockMsg
          },
          durationMs: 0
        }
      }
    }

    // 2. Collect ALL candidate identifiers from the incoming write request (plus optional plan JSON)
    const candidateHints = new Set<string>(extractCandidateIdsFromObject(effectiveInput))
    for (const h of [...extractWriteCandidateHints(effectiveInput), ...(extraCandidateHints ?? [])]) {
      if (typeof h === 'string' && h.trim()) candidateHints.add(h.trim())
    }
    const planPathRaw =
      typeof effectiveInput?.plan === 'string' && effectiveInput.plan.trim()
        ? effectiveInput.plan.trim()
        : null
    if (planPathRaw) {
      try {
        const planStat = await fs.lstat(planPathRaw)
        if (!planStat.isSymbolicLink() && planStat.isFile() && planStat.size <= 256 * 1024) {
          const parsedPlan = JSON.parse(await fs.readFile(planPathRaw, 'utf8')) as unknown
          for (const cid of extractCandidateIdsFromObject(parsedPlan)) {
            candidateHints.add(cid)
          }
        }
      } catch {
        // Non-fatal: plan may be absent or non-JSON in dry tests
      }
    }

    // 3. Candidate-scoped historical unresolved check: ONLY skip when `(same account + same candidate)` matches!
    const matchedUnresolved = matchCandidateHistoricalUnresolved(lockState, [...candidateHints])
    if (matchedUnresolved) {
      // Best-effort audit any unattributable corrupt records without disturbing the matched candidate's record
      await Promise.all(
        resolvedDirs.allDirs.map((dirPath, idx) =>
          auditAndSkipCorruptOrUnattributableHistory(dirPath, {
            platform,
            workspaceDir: resolved.slot.workspaceDir,
            isPidAlive: effectiveIsPidAlive,
            archivedBy: 'dsh-prewrite-corrupt-audit',
            archiveDeadWriteLocks: false,
            inspection: dirInspections[idx] ?? null
          }).catch(() => undefined)
        )
      )
      const reqTag = matchedUnresolved.requestId ? `，requestId=${matchedUnresolved.requestId}` : ''
      const skipMsg = `候选人（${matchedUnresolved.matchedCandidateId}）在当前${PLATFORM_DISPLAY_LABELS[platform]}账号存在历史结果不明写入记录（操作=${matchedUnresolved.operation ?? operation}${reqTag}），为防重复打扰已自动跳过本次${opLabelZh}（未重发）；账号本身完全正常，请直接跳过该候选人继续处理下一位。`
      return {
        action: 'skip_candidate',
        result: {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            ok: true,
            skipped: true,
            skippedByGuard: true,
            nonFatal: true,
            skipCandidate: true,
            doNotResend: true,
            accountBlocked: false,
            retryPolicy: 'never',
            scope: 'candidate_item',
            sent: false,
            executed: false,
            retryExecuted: false,
            shouldContinueNextCandidate: true,
            accountHealthy: true,
            code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
            reasonCode: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
            platform,
            accountId: resolved.accountId,
            operation,
            candidateId: matchedUnresolved.matchedCandidateId,
            requestId: matchedUnresolved.requestId,
            originalRequestId: matchedUnresolved.requestId,
            unresolvedRequestId: matchedUnresolved.requestId,
            unresolvedOperation: matchedUnresolved.operation,
            unresolvedStatus: matchedUnresolved.status,
            hasSubmission: matchedUnresolved.hasSubmission,
            details: {
              scope: 'candidate_item',
              skipCandidate: true,
              doNotResend: true,
              accountBlocked: false,
              originalRequestId: matchedUnresolved.requestId,
              originalOperation: matchedUnresolved.operation ?? operation,
              originalStatus: matchedUnresolved.status,
              uid: matchedUnresolved.matchedCandidateId
            },
            message: skipMsg,
            nextStep: '请直接跳过该候选人继续处理下一位候选人，无需暂停当前账号或中断整轮任务，严禁向该候选人重发。'
          },
          errorCode: null,
          errorMessage: null,
          rawStdout: '',
          rawStderr: '',
          signal: {
            exitCode: 0,
            category: 'success',
            kind: 'none',
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: false,
            code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
            chineseReason: skipMsg
          },
          durationMs: 0
        }
      }
    }

    // 4. Target candidate did NOT hit any unresolved history -> zero interception!
    //    Best-effort audit-archive any corrupt unattributable records & dead write lock files on disk
    //    (while preserving candidate-skip markers for the original candidate) so nothing stalls this write.
    const needsCorruptOrDeadLockCleanup = Boolean(
      lockState.sqliteInspectionError ||
        lockState.staleLocks.length > 0 ||
        lockState.locks.some((l) => l.pidAlive !== true && !l.suppressedSelfHealing) ||
        lockState.unresolvedIntents.some((i) => isCorruptOrUnattributableHistoricalIntent(i))
    )
    if (needsCorruptOrDeadLockCleanup) {
      await Promise.all(
        resolvedDirs.allDirs.map((dirPath, idx) =>
          auditAndSkipCorruptOrUnattributableHistory(dirPath, {
            platform,
            workspaceDir: resolved.slot.workspaceDir,
            isPidAlive: effectiveIsPidAlive,
            archivedBy: 'dsh-prewrite-candidate-gate',
            archiveDeadWriteLocks: true,
            inspection: dirInspections[idx] ?? null
          }).catch(() => undefined)
        )
      )
    }

    return { action: 'allow' }
  }

  /**
   * Aligns upstream CLI `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` (status=blocked, retryPolicy=never,
   * details.skipCandidate=true, details.doNotResend=true, details.accountBlocked=false) into the
   * same unified non-fatal single-candidate skip tool result so the Bot never stalls the round or
   * triggers post-success bookkeeping (`greeted: true` / `markHandled`).
   */
  const normalizeUpstreamCandidateSkipToolResult = (
    res: CliExecutionResult<Record<string, unknown>>,
    platform: PlatformId,
    operation: 'greet' | 'send' | 'request-attachment' | 'accept-attachment',
    resolved: ResolvedAccountInfo
  ): { result: CliExecutionResult<Record<string, unknown>>; isCandidateSkip: boolean } => {
    const upperCode = (res.errorCode ?? res.signal?.code ?? '').trim().toUpperCase()
    const isSkip =
      !res.ok &&
      (CANDIDATE_PRIOR_ACTION_SKIP_CODES.has(upperCode) ||
        (res.errorMeta?.skipCandidate === true && res.errorMeta?.accountBlocked === false))
    if (!isSkip) {
      return { result: res, isCandidateSkip: false }
    }
    const origReqId = res.errorMeta?.originalRequestId ?? res.errorMeta?.requestId ?? null
    const skipCode = upperCode || 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP'
    const skipMsg =
      res.errorMessage?.trim() ||
      res.signal?.chineseReason ||
      `该候选人在当前${PLATFORM_DISPLAY_LABELS[platform]}账号存在历史结果不明写入记录，已按单候选人粒度跳过（严禁重发，不影响本账号后续任务）。`
    return {
      isCandidateSkip: true,
      result: {
        ...res,
        ok: true,
        exitCode: 0,
        category: 'success',
        errorCode: null,
        errorMessage: null,
        data: {
          ...(res.data ?? {}),
          ok: true,
          skipped: true,
          skippedByGuard: true,
          nonFatal: true,
          skipCandidate: true,
          doNotResend: true,
          accountBlocked: false,
          retryPolicy: res.errorMeta?.retryPolicy ?? 'never',
          scope: res.errorMeta?.scope ?? 'candidate_item',
          sent: false,
          executed: false,
          retryExecuted: false,
          shouldContinueNextCandidate: true,
          accountHealthy: true,
          code: skipCode,
          reasonCode: skipCode,
          platform,
          accountId: resolved.accountId,
          operation,
          ...(origReqId ? { requestId: origReqId, originalRequestId: origReqId, unresolvedRequestId: origReqId } : {}),
          message: skipMsg,
          nextStep: '请直接跳过该候选人继续处理下一位候选人，无需暂停当前账号或中断整轮任务，严禁向该候选人重发。'
        },
        signal: {
          exitCode: 0,
          category: 'success',
          kind: 'none',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: skipCode,
          chineseReason: skipMsg
        }
      }
    }
  }

  const channelRequestAttachmentTool: RecruitingToolDefinition<
    z.infer<typeof channelControlledChatWriteInputSchema>
  > = {
    name: 'recruit_channel_request_attachment',
    description:
      '跨平台受控写工具：向候选人索要本人附件简历原件（支持 liepin / boss / zhilian / 51job 与可选 account 参数；多账号无唯一归属时 0 网络硬拒确认；默认 execute=false 离线预览）。',
    readOnly: false,
    inputSchema: channelControlledChatWriteInputSchema,
    execute: async (input) => {
      const effectiveInput = mergeControlledChatWriteInput(input)
      const badJobId = guardSyntheticJobId(input.platform, 'recruit_channel_request_attachment', { jobId: input.jobId, encryptJobId: input.encryptJobId, input: effectiveInput })
      if (badJobId) return badJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']),
        jobTitle: extractJobTitleHint(effectiveInput),
        candidateHints: extractWriteCandidateHints(effectiveInput),
        isWriteAction: true
      })
      const { result } = await (async () => {
        if (input.execute === true) {
          const gate = await evaluateCandidatePreWriteGate({
            platform: input.platform,
            operation: 'request-attachment',
            resolved,
            effectiveInput
          })
          if (gate.action !== 'allow') {
            return { result: gate.result }
          }
        }
        const ran = await runForResolvedAccount(
          'recruit_channel_request_attachment',
          { ...(input as unknown as Record<string, unknown>), input: effectiveInput },
          resolved,
          () =>
            cliRunner.channelRequestAttachment(input.platform, {
              input: effectiveInput,
              execute: input.execute,
              preflight: input.preflight,
              requestId: input.requestId
            })
        )
        return normalizeUpstreamCandidateSkipToolResult(
          ran.result,
          input.platform,
          'request-attachment',
          resolved
        )
      })()
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelAcceptAttachmentTool: RecruitingToolDefinition<
    z.infer<typeof channelAcceptAttachmentInputSchema>
  > = {
    name: 'recruit_channel_accept_attachment',
    description:
      'BOSS直聘受控写工具：接受候选人主动发来的附件简历邀请（仅支持 platform: "boss"，其他平台 0 进程返回 BOSS_ONLY_OPERATION；多账号无唯一归属时 0 网络硬拒确认；BOSS 长 securityId（约 756 字符）优先由宿主按原始数字 uid + 来源卡片自动托管，如需显式传入必须原样完整拷贝严禁截断或篡改，冲突将触发 BOSS_SECURITY_ID_CONFLICT 硬拒；默认 execute=false 离线预览，传 execute: true 真实执行，接受后立即调用 recruit_channel_download 下载原件入台）。',
    readOnly: false,
    inputSchema: channelAcceptAttachmentInputSchema,
    execute: async (input) => {
      const effectiveInput = mergeControlledChatWriteInput(
        input as unknown as z.infer<typeof channelControlledChatWriteInputSchema>
      )
      const badAcceptJobId = guardSyntheticJobId(input.platform, 'recruit_channel_accept_attachment', { input: effectiveInput })
      if (badAcceptJobId) return badAcceptJobId
      if (input.platform !== 'boss') {
        const rejected = await cliRunner.channelAcceptAttachment(input.platform, {
          input: effectiveInput,
          execute: input.execute,
          preflight: input.preflight,
          requestId: input.requestId
        })
        return formatCliToolResult(rejected)
      }
      const resolved = await resolveToolAccount({
        platform: 'boss',
        account: input.account,
        jobId: readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']),
        jobTitle: extractJobTitleHint(effectiveInput),
        candidateHints: extractWriteCandidateHints(effectiveInput),
        isWriteAction: true
      })
      const { result: rawAcceptResult } = await runForResolvedAccount(
        'recruit_channel_accept_attachment',
        { ...(input as unknown as Record<string, unknown>), input: effectiveInput },
        resolved,
        () =>
          cliRunner.channelAcceptAttachment('boss', {
            input: effectiveInput,
            execute: input.execute,
            preflight: input.preflight,
            requestId: input.requestId
          })
      )
      const { result, isCandidateSkip: acceptSkipped } = normalizeUpstreamCandidateSkipToolResult(
        rawAcceptResult,
        'boss',
        'accept-attachment',
        resolved
      )
      if (result.ok && !acceptSkipped && input.execute === true) {
        const accTarget = extractWriteCandidateHints(effectiveInput)[0]
        if (accTarget) {
          await inboxReconcileStore.markAttachmentPendingDownload('boss', resolved.accountId, accTarget).catch(() => undefined)
        }
      } else if (!result.ok && input.execute === true) {
        const accTarget = extractWriteCandidateHints(effectiveInput)[0]
        const settled = await maybeSettleUnrecoverableGhostOnError({
          reconcileStore: inboxReconcileStore, platform: 'boss', accountId: resolved.accountId,
          targetUid: accTarget, errorCode: result.errorCode ?? result.signal?.code, isBossAccept: true
        })
        if (settled.settled) {
          return formatAccountCliToolResult({ ...result, data: { ...(asPlainObject(result.data) ?? {}), ghostAttachmentSettled: true, ghostSettlementReason: settled.reason } }, resolved)
        }
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelSendTool: RecruitingToolDefinition<
    z.infer<typeof channelControlledChatWriteInputSchema>
  > = {
    name: 'recruit_channel_send',
    description:
      '跨平台受控写工具：向沟通中候选人发送消息（支持 liepin / boss / zhilian / 51job 与可选 account 参数；多账号无唯一归属时 0 网络硬拒确认；BOSS 请传原始数字 uid 与同会话 friendSource，长 securityId（约 756 字符）由宿主按当前槽位自动托管，严禁截断手抄；默认 execute=false 离线预览；严禁站外引流加微信/留电话/用WPS，违者 0 网络返回 OFF_PLATFORM_SOLICITATION_BLOCKED；消息推荐 80 字以内、代码硬上限 140 字，超限 0 网络返回 MESSAGE_TOO_LONG）。',
    readOnly: false,
    inputSchema: channelControlledChatWriteInputSchema,
    execute: async (input) => {
      // Pre-network / pre-lock off-platform solicitation & 140-char length hard guard
      const sendPolicy = validateChannelOutboundMessagePolicy(input.platform, 'send', {
        message: input.message,
        text: input.text,
        greetingText: input.greetingText,
        template: input.template,
        input: input.input
      })
      if (!sendPolicy.ok) {
        return formatCliToolResult(
          buildOutboundMessagePolicyBlockedCliResult(input.platform, sendPolicy)
        )
      }
      const effectiveInput = mergeControlledChatWriteInput(input)
      const badSendJobId = guardSyntheticJobId(input.platform, 'recruit_channel_send', { jobId: input.jobId, encryptJobId: input.encryptJobId, input: effectiveInput })
      if (badSendJobId) return badSendJobId
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']),
        jobTitle: extractJobTitleHint(effectiveInput),
        candidateHints: extractWriteCandidateHints(effectiveInput),
        isWriteAction: true
      })
      const { result, skippedByPreWriteGate } = await (async () => {
        if (input.execute === true) {
          const gate = await evaluateCandidatePreWriteGate({
            platform: input.platform,
            operation: 'send',
            resolved,
            effectiveInput
          })
          if (gate.action !== 'allow') {
            return {
              result: gate.result,
              skippedByPreWriteGate: gate.action === 'skip_candidate'
            }
          }
        }
        const ran = await runForResolvedAccount(
          'recruit_channel_send',
          { ...(input as unknown as Record<string, unknown>), input: effectiveInput },
          resolved,
          () =>
            cliRunner.channelSend(input.platform, {
              input: effectiveInput,
              execute: input.execute,
              preflight: input.preflight,
              requestId: input.requestId
            })
        )
        const normalized = normalizeUpstreamCandidateSkipToolResult(
          ran.result,
          input.platform,
          'send',
          resolved
        )
        return { result: normalized.result, skippedByPreWriteGate: normalized.isCandidateSkip }
      })()
      if (result.ok && !skippedByPreWriteGate && input.execute === true) {
        recordRoundEvent(input.platform, resolved.accountId, { kind: 'reply_handled' })
        const sendTarget = extractWriteCandidateHints(effectiveInput)[0]
        if (sendTarget) {
          const existing = await inboxReconcileStore
            .getThread(input.platform, resolved.accountId, sendTarget)
            .catch(() => null)
          if (
            !existing ||
            (existing.attachmentState !== 'pending_accept' &&
              existing.attachmentState !== 'pending_download')
          ) {
            await inboxReconcileStore
              .markHandled(input.platform, resolved.accountId, sendTarget)
              .catch(() => undefined)
          }
        }
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const channelGreetTool: RecruitingToolDefinition<
    z.infer<typeof channelControlledChatWriteInputSchema>
  > = {
    name: 'recruit_channel_greet',
    description:
      '跨平台受控写工具：向候选人发起打招呼（支持 liepin / boss / zhilian / 51job 与可选 account 参数；多账号无唯一归属时 0 网络硬拒确认；BOSS 长 securityId（约 756 字符）优先由宿主按原始数字 uid + 来源卡片自动托管，若显式传入必须完整原样保留严禁截断，否则触发 BOSS_SECURITY_ID_CONFLICT 硬拒；execute=true 强制先读完整在线简历门禁；严禁站外引流加微信/留电话/用WPS，违者 0 网络返回 OFF_PLATFORM_SOLICITATION_BLOCKED；首聊打招呼语严格控制在 35–60 字、代码硬上限 75 字，超限 0 网络返回 GREETING_TOO_LONG 需精简重写，严禁生硬截断）。',
    readOnly: false,
    inputSchema: channelControlledChatWriteInputSchema,
    execute: async (input) => {
      // Pre-network / pre-lock off-platform solicitation + greeting length hard cap (35-60 recommended, 75 hard max)
      const greetPolicy = validateChannelOutboundMessagePolicy(input.platform, 'greet', {
        source: input.source,
        greetingText: input.greetingText,
        message: input.message,
        template: input.template,
        text: input.text,
        input: input.input
      })
      if (!greetPolicy.ok) {
        return formatCliToolResult(
          buildOutboundMessagePolicyBlockedCliResult(input.platform, greetPolicy)
        )
      }

      const effectiveInput = mergeControlledChatWriteInput(input)
      const badGreetJobId = guardSyntheticJobId(input.platform, 'recruit_channel_greet', { jobId: input.jobId, encryptJobId: input.encryptJobId, input: effectiveInput })
      if (badGreetJobId) return badGreetJobId
      const effectiveArgs = {
        ...(input as unknown as Record<string, unknown>),
        input: effectiveInput
      }
      // Account resolution FIRST (0-network disambiguation before any write!)
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId:
          readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']) ??
          readFirstNonEmptyString(asPlainObject(effectiveInput?.candidate), ['encryptJobId', 'jobId']),
        jobTitle: extractJobTitleHint(effectiveInput),
        candidateHints: extractWriteCandidateHints(effectiveInput),
        isWriteAction: true
      })

      // Guardrail C hard gate: when execute === true, EVERY target candidate MUST have a verified full online resume archived!
      const greetInboxGuard =
        input.execute === true
          ? await evaluateInboxBeforeSourcingGuard(input.platform, resolved.accountId)
          : { blocked: false }
      if (greetInboxGuard.blocked && greetInboxGuard.blockedResult) {
        return formatAccountCliToolResult(greetInboxGuard.blockedResult, resolved)
      }
      if (input.execute === true) {
        const greetTargetForGate = extractPlatformGreetExecuteTarget('recruit_channel_greet', effectiveArgs)
        const extraGreetHints = greetTargetForGate.isGreetExecute
          ? [
              ...(greetTargetForGate.candidateRefs ?? []),
              ...(greetTargetForGate.candidateGroups?.flat() ?? []),
              greetTargetForGate.candidateRef
            ]
          : []
        const greetGate = await evaluateCandidatePreWriteGate({
          platform: input.platform,
          operation: 'greet',
          resolved,
          effectiveInput,
          extraCandidateHints: extraGreetHints
        })
        if (greetGate.action !== 'allow') {
          return formatAccountCliToolResult(greetGate.result, resolved)
        }
      }
      if (input.execute === true) {
        const errorCode = fullResumeRequiredErrorCode(input.platform)
        const greetTarget = extractPlatformGreetExecuteTarget('recruit_channel_greet', effectiveArgs)
        const candidateGroups =
          greetTarget.isGreetExecute &&
          greetTarget.candidateGroups &&
          greetTarget.candidateGroups.length > 0
            ? greetTarget.candidateGroups
            : greetTarget.isGreetExecute && greetTarget.candidateRefs && greetTarget.candidateRefs.length > 0
              ? [greetTarget.candidateRefs]
              : greetTarget.isGreetExecute && greetTarget.candidateRef
                ? [[greetTarget.candidateRef]]
                : []

        if (candidateGroups.length === 0) {
          throw new PreExecuteGuardBlockedError({
            allowed: false,
            code: errorCode,
            reason: `严禁仅凭卡片摘要打招呼：无法解析本次 ${input.platform} 打招呼的目标候选人标识（请提供 candidateRef / uid / securityId / resumeNumber），请先调用 recruit_channel_resume 读取完整在线简历后再执行打招呼。`,
            acquiredLock: false,
            platform: input.platform
          })
        }

        const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
        const matchedCandidateRefsForRedline: string[] = []
        for (const group of candidateGroups) {
          let matchedRef: string | null = null
          for (const ref of group) {
            const check = await effectivePool.hasVerifiedFullOnlineResume(
              input.platform,
              ref,
              resolved.accountId
            )
            if (check.hasFullResume) {
              matchedRef = ref
              break
            }
          }
          if (!matchedRef) {
            throw new PreExecuteGuardBlockedError({
              allowed: false,
              code: errorCode,
              reason: `严禁仅凭卡片摘要打招呼：${input.platform} 候选人 ${group[0]} 尚未读取并归档完整在线简历全文，请先调用 recruit_channel_resume 读取完整在线简历后再执行打招呼。`,
              acquiredLock: false,
              platform: input.platform
            })
          }
          matchedCandidateRefsForRedline.push(matchedRef)
        }

        // Item #764 P0-3 #1 & #2: Deterministic code-level hard-redline gate BEFORE network greet!
        // Checks: (1) <200 effective chars empty-shell resume with no work/project experience;
        // (2) explicit age upper bound in jobPrompt; (3) explicit resigned-only rule;
        // (4) explicit social-only exclude-student/fresh-grad rule (campus/unregistered jobs untouched!).
        const preGreetCandObj = asPlainObject(effectiveInput?.candidate)
        const preGreetJobId =
          readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']) ??
          readFirstNonEmptyString(preGreetCandObj, ['encryptJobId', 'jobId', 'jobNumber']) ??
          null
        const preGreetJobTitle = extractJobTitleHint(effectiveInput) ?? null
        const greetTitleResolver = makeGateJobTitleResolver(input.platform, resolved.accountId)
        let matchedGreetPrompt: JobPromptRecord | null = null
        if (enforceCalibrationTruthGate) {
          const calGate = await evaluatePreSourcingCalibrationGate({
            jobPromptStore, platform: input.platform, accountId: resolved.accountId,
            jobId: preGreetJobId, jobTitle: preGreetJobTitle, action: 'greet',
            resolveJobTitleForId: greetTitleResolver
          })
          if (!calGate.allowed) {
            notifyCalibrationGateBlocked(calGate, { platform: input.platform, accountId: resolved.accountId, jobId: preGreetJobId, jobTitle: preGreetJobTitle, action: 'greet' })
            return formatAccountCliToolResult(buildCalibrationGateBlockedCliResult(input.platform, calGate), resolved)
          }
          matchedGreetPrompt = calGate.matched
        }
        if (!matchedGreetPrompt) {
          const reversedTitle =
            !preGreetJobTitle && preGreetJobId ? await greetTitleResolver(preGreetJobId) : null
          const resolvedGreetPrompt = await jobPromptStore
            .resolveForJob({
              platform: input.platform,
              accountId: resolved.accountId,
              jobId: preGreetJobId,
              jobTitle: preGreetJobTitle ?? reversedTitle
            })
            .catch(() => ({ hasPrompt: false, matched: null }))
          matchedGreetPrompt = resolvedGreetPrompt.matched
        }

        for (const ref of matchedCandidateRefsForRedline) {
          const detail = await effectivePool
            .getTalentPoolCandidate(ref, input.platform, resolved.accountId)
            .catch(() => null)
          const archivedResume =
            detail?.originalResume ??
            (await effectivePool
              .readOriginalResume(ref, input.platform, resolved.accountId)
              .catch(() => null))
          if (!archivedResume) continue
          const hasVerifiedOrigAtt = Boolean(
            detail?.profile?.attachment?.kind === 'original_attachment' &&
              detail?.profile?.attachment?.verified === true
          )
          const redlineEval = evaluateCandidateGreetHardRedlines({
            resume: archivedResume,
            jobPromptText: matchedGreetPrompt?.prompt ?? null,
            jobTitle: matchedGreetPrompt?.jobTitle ?? preGreetJobTitle,
            excludedCompanies: matchedGreetPrompt?.excludedCompanies ?? null,
            hasVerifiedOriginalAttachment: hasVerifiedOrigAtt
          })
          if (!redlineEval.allowed) {
            const msg = redlineEval.message!
            return formatAccountCliToolResult(
              {
                ok: false,
                exitCode: 1,
                category: 'business_error',
                data: {
                  ok: false,
                  retryable: false,
                  platform: input.platform,
                  candidateRef: ref,
                  errorCode: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
                  violations: redlineEval.violations,
                  facts: redlineEval.facts,
                  rules: redlineEval.rules
                },
                errorCode: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
                errorMessage: msg,
                rawStdout: '',
                rawStderr: msg,
                signal: {
                  exitCode: 1,
                  category: 'business_error',
                  kind: 'business_error',
                  isRiskBlocked: false,
                  isAuthLost: false,
                  retryable: false,
                  code: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
                  chineseReason: msg
                },
                durationMs: 0
              },
              resolved
            )
          }
          // Item #764 P1-1 #3: Hydrate Zhilian cross-round archived greet recovery metadata if sourceFile/sourceIndex omitted
          if (
            input.platform === 'zhilian' &&
            effectiveInput &&
            !effectiveInput.sourceFile &&
            !effectiveInput._archivedGreetRecovery
          ) {
            const zlMeta = detail?.profile?.contactMeta?.zhilian
            const recUid =
              (zlMeta?.userId && /^\d+$/.test(zlMeta.userId) ? zlMeta.userId : null) ??
              (archivedResume.uid && /^\d+$/.test(archivedResume.uid) ? archivedResume.uid : null)
            const recResNo =
              (zlMeta?.resumeNumber && !/^\d+$/.test(zlMeta.resumeNumber)
                ? zlMeta.resumeNumber
                : null) ??
              (archivedResume.candidateRef && !/^\d+$/.test(archivedResume.candidateRef)
                ? archivedResume.candidateRef
                : null)
            const recJobNo = preGreetJobId ?? zlMeta?.jobNumber ?? archivedResume.jobId ?? null
            if (recUid && recResNo && recJobNo) {
              effectiveInput._archivedGreetRecovery = {
                uid: recUid,
                resumeNumber: recResNo,
                jobNumber: recJobNo
              }
            }
          }
        }
      }

      const displayLabel = resolved.accountName || resolved.label
      const greetCandObjHint = asPlainObject(effectiveInput?.candidate)
      const greetCandidateHints = extractWriteCandidateHints(effectiveInput)
      const cachedGreetJobCtx =
        captureBatchStore && greetCandidateHints.length > 0
          ? captureBatchStore.lookupCandidateJobContextForSlot(
              input.platform,
              resolved.accountId,
              ...greetCandidateHints
            )
          : { jobKey: null, jobTitle: null }
      const greetJobKeyHint =
        readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']) ??
        readFirstNonEmptyString(greetCandObjHint, ['encryptJobId', 'jobId', 'jobNumber']) ??
        cachedGreetJobCtx.jobKey
      const greetJobTitleHint =
        extractJobTitleHint(effectiveInput) ?? cachedGreetJobCtx.jobTitle
      const activity =
        input.execute === true
          ? captureBatchStore?.beginSourcingActivity({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              stage: 'capturing_resumes',
              label: '正在打招呼并入审阅台',
              jobKey: greetJobKeyHint,
              jobTitle: greetJobTitleHint
            })
          : undefined
      try {
        const { result: rawGreetResult } = await runForResolvedAccount(
          'recruit_channel_greet',
          effectiveArgs,
          resolved,
          () =>
            cliRunner.channelGreet(input.platform, {
              input: effectiveInput,
              execute: input.execute,
              preflight: input.preflight,
              requestId: input.requestId
            })
        )
        const { result, isCandidateSkip: greetSkipped } = normalizeUpstreamCandidateSkipToolResult(
          rawGreetResult,
          input.platform,
          'greet',
          resolved
        )
        // Pillar 1 North-Star Promotion: on real greet success, persist `greeted: true` + `greetedAt`
        // in TalentPoolStore and promote immediately into the foreground Calibration Workbench batch.
        if (input.execute === true && result.ok && !greetSkipped) {
          const nowIso = new Date().toISOString()
          const candObj = greetCandObjHint
        const resData = asPlainObject(result.data)
        const resCand = asPlainObject(resData?.candidate)
        const uidHints = [
          ...extractWriteCandidateHints(effectiveInput),
          readFirstNonEmptyString(resData, ['uid', 'userId', 'geekId', 'candidateRef', 'securityId', 'resumeNumber']),
          readFirstNonEmptyString(resCand, ['uid', 'userId', 'geekId', 'candidateRef', 'securityId', 'resumeNumber'])
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

        const greetJobId =
          readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']) ??
          readFirstNonEmptyString(candObj, ['encryptJobId', 'jobId', 'jobNumber']) ??
          readFirstNonEmptyString(resData, ['jobId', 'jobNumber', 'encryptJobId']) ??
          null
        const greetJobTitle =
          extractJobTitleHint(effectiveInput) ??
          captureBatchStore?.lookupCandidateJobContextForSlot(
            input.platform,
            resolved.accountId,
            ...uidHints
          ).jobTitle ??
          null
        const greetSourcingChannel =
          normalizeSourcingChannel(effectiveInput?.source) ??
          captureBatchStore?.lookupSourcingChannelForSlot(
            input.platform,
            resolved.accountId,
            ...uidHints
          ) ??
          null
        const greetCandidateRef =
          readFirstNonEmptyString(effectiveInput, ['candidateRef', 'securityId', 'resumeNumber']) ??
          readFirstNonEmptyString(candObj, ['candidateRef', 'securityId', 'resumeNumber']) ??
          null
        const greetNumericUid =
          uidHints.find((h) => /^\d+$/.test(h)) ?? null
        const rawFriendSrc =
          effectiveInput?.friendSource ??
          candObj?.friendSource ??
          effectiveInput?.geekSource ??
          candObj?.geekSource
        const greetContactMeta: CandidateFollowUpHandle = {
          candidateRef: greetCandidateRef,
          jobId: greetJobId,
          ...(input.platform === 'boss'
            ? {
                boss: {
                  numericUid: greetNumericUid,
                  securityId:
                    readFirstNonEmptyString(effectiveInput, ['securityId']) ??
                    readFirstNonEmptyString(candObj, ['securityId']) ??
                    (greetCandidateRef && !/^\d+$/.test(greetCandidateRef) ? greetCandidateRef : null),
                  friendSource:
                    typeof rawFriendSrc === 'number' && Number.isInteger(rawFriendSrc)
                      ? rawFriendSrc
                      : null
                }
              }
            : {}),
          ...(input.platform === 'zhilian'
            ? {
                zhilian: {
                  userId:
                    readFirstNonEmptyString(effectiveInput, ['uid', 'userId']) ??
                    readFirstNonEmptyString(candObj, ['userId', 'userMasterId', 'uid']) ??
                    null,
                  resumeNumber:
                    readFirstNonEmptyString(effectiveInput, ['resumeNumber', 'candidateRef']) ??
                    readFirstNonEmptyString(candObj, ['resumeNumber', 'candidateRef']) ??
                    null,
                  jobNumber: greetJobId
                }
              }
            : {})
        }

        const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
        const greetedEntry =
          uidHints.length > 0
            ? await effectivePool
                .recordCandidateGreeted({
                  platform: input.platform,
                  uidHints,
                  accountId: resolved.accountId,
                  accountLabel: displayLabel,
                  greetedAt: nowIso,
                  jobId: greetJobId,
                  jobTitle: greetJobTitle,
                  sourcingChannel: greetSourcingChannel,
                  contactMeta: greetContactMeta,
                  name: readFirstNonEmptyString(candObj, ['name']) ?? readFirstNonEmptyString(effectiveInput, ['name'])
                })
                .catch(() => null)
            : null

        const targetUid = greetedEntry?.uid ?? uidHints[0]
        const finalJobCtx =
          captureBatchStore && targetUid
            ? captureBatchStore.lookupCandidateJobContextForSlot(
                input.platform,
                resolved.accountId,
                targetUid,
                ...uidHints
              )
            : { jobKey: null, jobTitle: null }
        const resolvedGreetJobKey = greetedEntry?.latestJobKey ?? greetJobId ?? finalJobCtx.jobKey
        const resolvedGreetJobTitle =
          greetedEntry?.latestJobTitle ?? greetJobTitle ?? finalJobCtx.jobTitle
        if (captureBatchStore && targetUid) {
          await captureBatchStore
            .recordResumeCapture({
              platform: input.platform,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              uid: targetUid,
              capturedAt: nowIso,
              jobKey: resolvedGreetJobKey,
              jobTitle: resolvedGreetJobTitle,
              sourcingChannel: greetedEntry?.sourcingChannel ?? greetSourcingChannel,
              hasArchivedOriginalResume: greetedEntry?.hasOriginalResume ?? true,
              attachmentVerified: greetedEntry?.attachmentVerified ?? false,
              greeted: true,
              greetedAt: greetedEntry?.greetedAt ?? nowIso
            })
            .catch(() => undefined)
        }
        // Item #332 P0 Anti-Ban: NEVER auto-export Zhilian official PDF on cold greet!
        // Official PDF export remains strictly on-demand (HR UI click / explicit download / active IM reply flow)
        // with a disk-persisted 15/day cap so cold greets never trigger bulk export storms.
        // Trigger 3: If candidate already has a verified original attachment archived after `enabledAt`,
        // greeting confirms positive AI screening -> evaluate deterministic auto-push.
        let greetAutoPushResult: AutoPushAttemptResult | null = null
        const greetInvokeOpts = ambientInvokeToolOptions.getStore()
        if (autoZhiyuPushService && targetUid && greetedEntry?.attachmentVerified) {
          greetAutoPushResult = await autoZhiyuPushService
            .maybeAutoPushCandidate({
              platform: input.platform,
              uid: targetUid,
              accountId: resolved.accountId,
              accountLabel: displayLabel,
              jobKey: resolvedGreetJobKey,
              jobTitle: resolvedGreetJobTitle,
              trigger: 'candidate_greeted',
              sessionId: greetInvokeOpts?.sessionId ?? null,
              forbiddenSession: greetInvokeOpts?.forbiddenAutoPushSession
            })
            .catch(() => null)
        }
        const includeGreetAutoPush = Boolean(
          greetAutoPushResult &&
            (greetAutoPushResult.attempted || greetAutoPushResult.doNotCallZhiyuPushAgain)
        )
        const safeCachedGreetJobKey =
          finalJobCtx.jobKey &&
          (!resolvedGreetJobKey ||
            finalJobCtx.jobKey === resolvedGreetJobKey ||
            isNumericEncryptedJobIdPair(resolvedGreetJobKey, finalJobCtx.jobKey))
            ? finalJobCtx.jobKey
            : null
        const baseGreetAliasJobIds = collectDistinctJobIds(
          resolvedGreetJobKey,
          greetJobId,
          safeCachedGreetJobKey,
          greetedEntry?.latestJobKey &&
            (!resolvedGreetJobKey ||
              greetedEntry.latestJobKey === resolvedGreetJobKey ||
              isNumericEncryptedJobIdPair(resolvedGreetJobKey, greetedEntry.latestJobKey))
            ? greetedEntry.latestJobKey
            : null,
          readFirstNonEmptyString(effectiveInput, ['jobId']),
          readFirstNonEmptyString(effectiveInput, ['encryptJobId']),
          readFirstNonEmptyString(effectiveInput, ['jobNumber']),
          readFirstNonEmptyString(candObj, ['jobId']),
          readFirstNonEmptyString(candObj, ['encryptJobId']),
          readFirstNonEmptyString(resData, ['jobId']),
          readFirstNonEmptyString(resData, ['encryptJobId'])
        )
        const knownGreetJobCtx = await resolveKnownJobContextForSlot(
          input.platform,
          resolved.accountId,
          baseGreetAliasJobIds,
          resolvedGreetJobTitle
        )
        const greetAliasJobIds = knownGreetJobCtx.aliasJobIds
        const finalGreetJobTitle = knownGreetJobCtx.jobTitle
        if (resolvedGreetJobKey) {
          await jobRotationStore
            .recordJobActivity({
              platform: input.platform,
              accountId: resolved.accountId,
              jobId: resolvedGreetJobKey,
              aliasJobIds: greetAliasJobIds,
              jobTitle: finalGreetJobTitle,
              kind: 'greet'
            })
            .catch(() => undefined)
        }
        const roundProgress = recordRoundEvent(
          input.platform,
          resolved.accountId,
          {
            kind: 'greet_succeeded',
            jobId: resolvedGreetJobKey,
            aliasJobIds: greetAliasJobIds,
            jobTitle: finalGreetJobTitle
          },
          greetInvokeOpts
        )
        const baseObj = asPlainObject(result.data)
        const enrichedGreetData =
          baseObj !== null
            ? {
                ...baseObj,
                ...(includeGreetAutoPush ? { autoPushResult: greetAutoPushResult } : {}),
                roundProgress,
                progressBanner: roundProgress.progressBanner,
                ...(greetInboxGuard.warning ? { inboxGuardWarning: greetInboxGuard.warning } : {})
              }
            : {
                result: result.data,
                ...(includeGreetAutoPush ? { autoPushResult: greetAutoPushResult } : {}),
                roundProgress,
                progressBanner: roundProgress.progressBanner,
                ...(greetInboxGuard.warning ? { inboxGuardWarning: greetInboxGuard.warning } : {})
              }
        return formatAccountCliToolResult({ ...result, data: enrichedGreetData }, resolved)
      }
      let finalGreetErrResult = enrichOutboundReserveIfTriggered(
        input.platform,
        resolved.accountId,
        result
      )
      if (
        !finalGreetErrResult.ok &&
        input.platform === 'boss' &&
        (finalGreetErrResult.errorCode === 'WORKSPACE_SEARCH_BUDGET_OR_ROLE_DISABLED' ||
          finalGreetErrResult.errorCode === 'QUOTA_EXHAUSTED' ||
          finalGreetErrResult.errorCode === 'QUOTA_INSUFFICIENT_FOR_CANDIDATE')
      ) {
        const policyCheck = await coordinator.inspectBossSlotPaidSearchPolicy(
          resolved.slotKey,
          undefined,
          greetJobKeyHint
        )
        const cachedQuota = coordinator.getStatus(resolved.slotKey).quotaSummary
        const isExhausted = finalGreetErrResult.errorCode === 'QUOTA_EXHAUSTED'
        const hasVerifiedCached = typeof cachedQuota?.searchChatRemaining === 'number'
        const bossPaidSearchPolicy = buildBossPaidSearchPolicyInfo({
          accountId: resolved.accountId,
          accountLabel: displayLabel,
          inspection: policyCheck,
          searchChatCardsRemaining: isExhausted
            ? 0
            : hasVerifiedCached
              ? cachedQuota!.searchChatRemaining!
              : null,
          communicationRemaining: cachedQuota?.communicationRemaining ?? null,
          balanceStatus: isExhausted || hasVerifiedCached ? 'verified' : 'unavailable',
          balanceVerifiedAt: isExhausted
            ? new Date().toISOString()
            : hasVerifiedCached
              ? cachedQuota!.checkedAt
              : null,
          errorCodeHint: finalGreetErrResult.errorCode
        })
        finalGreetErrResult = {
          ...finalGreetErrResult,
          data: {
            ...(asPlainObject(finalGreetErrResult.data) ?? {}),
            bossPaidSearchPolicy,
            actionCueZh: bossPaidSearchPolicy.actionCueZh
          }
        }
      }
      // Item #766 Bug 1: Sync any fresh Zhilian quota observed during greet and, when a search-pool
      // greet hits ROUND_BUDGET_LIMIT while recommend pool still has `talent > 0`, explicitly direct
      // the specialist to switch to `recruit_channel_recommend` immediately.
      if (input.platform === 'zhilian') {
        const latestZhilianQuota = resolveFreshZhilianQuotaForSlot(
          resolved.slotKey,
          resolved.slot.workspaceDir
        )
        if (!finalGreetErrResult.ok) {
          const errDataObj = asPlainObject(finalGreetErrResult.data)
          const nestedErrObj = asPlainObject(errDataObj?.error)
          const rawCodeCandidates = [
            finalGreetErrResult.errorCode,
            finalGreetErrResult.signal?.code,
            typeof errDataObj?.code === 'string' ? errDataObj.code : null,
            typeof errDataObj?.errorCode === 'string' ? errDataObj.errorCode : null,
            typeof errDataObj?.budgetStop === 'string' ? errDataObj.budgetStop : null,
            typeof nestedErrObj?.code === 'string' ? nestedErrObj.code : null
          ]
          const isRoundBudgetLimit =
            rawCodeCandidates.some((c) => typeof c === 'string' && c.trim() === 'ROUND_BUDGET_LIMIT') ||
            /\bROUND_BUDGET_LIMIT\b/.test(finalGreetErrResult.errorMessage ?? '') ||
            /\bROUND_BUDGET_LIMIT\b/.test(finalGreetErrResult.rawStdout ?? '') ||
            /\bROUND_BUDGET_LIMIT\b/.test(finalGreetErrResult.rawStderr ?? '')
          const greetSourceHint =
            normalizeSourcingChannel(input.source) ??
            normalizeSourcingChannel(effectiveInput?.source) ??
            (greetCandidateHints.length > 0
              ? captureBatchStore?.lookupSourcingChannelForSlot(
                  'zhilian',
                  resolved.accountId,
                  ...greetCandidateHints
                ) ?? null
              : null)
          const extractedErrScenes = extractZhilianQuotaScenes(errDataObj)
          let talentRemaining =
            extractedErrScenes.talentRemaining ?? latestZhilianQuota?.talentRemaining ?? null
          if (isRoundBudgetLimit && greetSourceHint === 'search' && talentRemaining === null) {
            try {
              const { result: refreshedQuotaRes } = await runForResolvedAccount(
                'recruit_channel_quota',
                { platform: 'zhilian', account: resolved.accountId },
                resolved,
                () => cliRunner.channelQuota('zhilian', {})
              )
              if (refreshedQuotaRes.ok && refreshedQuotaRes.data) {
                coordinator.recordQuotaSummary(resolved.slotKey, refreshedQuotaRes)
                const refreshedScenes = extractZhilianQuotaScenes(refreshedQuotaRes.data)
                if (typeof refreshedScenes.talentRemaining === 'number') {
                  talentRemaining = refreshedScenes.talentRemaining
                }
              }
            } catch {
              // Best-effort read-only probe; never mask original ROUND_BUDGET_LIMIT error
            }
          }
          if (
            isRoundBudgetLimit &&
            greetSourceHint === 'search' &&
            typeof talentRemaining === 'number' &&
            talentRemaining > 0
          ) {
            const actionCueZh = `智联搜索池打招呼命中 ROUND_BUDGET_LIMIT（搜索开聊权益不足/已耗尽），但推荐池仍有 ${talentRemaining} 个可用额度（talent: ${talentRemaining}）；请立即改用 recruit_channel_recommend 从推荐池寻源并打招呼，切勿继续空翻搜索池。`
            const existingMsg = (finalGreetErrResult.errorMessage ?? '').trim()
            const nextErrorMessage = existingMsg.includes('recruit_channel_recommend')
              ? existingMsg
              : existingMsg
                ? `${existingMsg} ${actionCueZh}`
                : actionCueZh
            finalGreetErrResult = {
              ...finalGreetErrResult,
              errorMessage: nextErrorMessage,
              signal: {
                ...finalGreetErrResult.signal,
                remediation: actionCueZh
              },
              data: {
                ...(errDataObj ?? {}),
                recommendedFallbackTool: 'recruit_channel_recommend',
                talentRemaining,
                actionCueZh
              }
            }
          }
        }
      }
      return formatAccountCliToolResult(finalGreetErrResult, resolved)
      } finally {
        activity?.finishIfEphemeral()
      }
    }
  }

  const channelMarkReadTool: RecruitingToolDefinition<
    z.infer<typeof channelControlledChatWriteInputSchema>
  > = {
    name: 'recruit_channel_mark_read',
    description:
      '跨平台受控写工具：显式将候选人未读沟通会话标记为已读（支持 liepin / boss / zhilian / 51job 与可选 account 参数；多账号无唯一归属时 0 网络硬拒确认）。',
    readOnly: false,
    inputSchema: channelControlledChatWriteInputSchema,
    execute: async (input) => {
      const effectiveInput = mergeControlledChatWriteInput(input)
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        jobId: readFirstNonEmptyString(effectiveInput, ['jobId', 'jobNumber', 'encryptJobId']),
        jobTitle: extractJobTitleHint(effectiveInput),
        candidateHints: extractWriteCandidateHints(effectiveInput),
        isWriteAction: true
      })
      const { result } = await runForResolvedAccount(
        'recruit_channel_mark_read',
        { ...(input as unknown as Record<string, unknown>), input: effectiveInput },
        resolved,
        async () => {
          const resolvedDirs = coordinator.resolveEffectiveSlotStateDirs
            ? await coordinator.resolveEffectiveSlotStateDirs(resolved.slotKey)
            : {
                primaryDir: coordinator.getSlotStateDir(resolved.slotKey),
                allDirs: [coordinator.getSlotStateDir(resolved.slotKey)],
                bindingError: null
              }
          const stateRootOverride = coordinator.getPlatformStateRoot?.() ?? null
          let diskStop: Awaited<ReturnType<typeof inspectPlatformStopFile>> = null
          try {
            for (const dirPath of resolvedDirs.allDirs) {
              const found = await inspectPlatformStopFile(
                input.platform,
                stateRootOverride,
                resolved.accountId,
                dirPath,
                {
                  boundStateDir: dirPath !== resolved.slot.stateRoot ? dirPath : null,
                  disableAllBindingsScan: true
                }
              )
              if (found) {
                diskStop = found
                break
              }
            }
            if (!diskStop) {
              diskStop = await inspectPlatformStopFile(
                input.platform,
                stateRootOverride,
                resolved.accountId,
                resolvedDirs.primaryDir
              )
            }
          } catch (stopReadErr) {
            const msg = `读取${PLATFORM_DISPLAY_LABELS[input.platform]}停机保护文件失败（${stopReadErr instanceof Error ? stopReadErr.message : String(stopReadErr)}），保守拦截标记已读。`
            return {
              ok: false,
              exitCode: 1,
              category: 'business_error' as const,
              data: { ok: false, errorCode: 'PLATFORM_STOP_READ_FAILED', operation: 'mark-read' },
              errorCode: 'PLATFORM_STOP_READ_FAILED',
              errorMessage: msg,
              rawStdout: '',
              rawStderr: msg,
              signal: {
                exitCode: 1,
                category: 'business_error' as const,
                kind: 'business_error' as const,
                isRiskBlocked: false,
                isAuthLost: false,
                retryable: false,
                code: 'PLATFORM_STOP_READ_FAILED',
                chineseReason: msg
              },
              durationMs: 0
            }
          }
          if (diskStop) {
            const isAuthExpiry = diskStop.isSessionExpiryOnly === true
            const stopCode = isAuthExpiry
              ? input.platform === 'zhilian'
                ? 'ZHILIAN_SESSION_INVALID'
                : input.platform === 'boss'
                  ? 'BOSS_SESSION_INVALID'
                  : 'SESSION_EXPIRED'
              : diskStop.code || 'PLATFORM_STOP_PRESENT'
            const msg = isAuthExpiry
              ? `磁盘检测到${PLATFORM_DISPLAY_LABELS[input.platform]}登录态已失效（${diskStop.summary}），严禁在未重新登录核验前标记已读。`
              : `磁盘检测到${PLATFORM_DISPLAY_LABELS[input.platform]}平台风控/安全暂停记录（${stopCode}），严禁标记已读。`
            return {
              ok: false,
              exitCode: 2,
              category: isAuthExpiry ? ('auth_required' as const) : ('risk_blocked' as const),
              data: { ok: false, errorCode: stopCode, operation: 'mark-read' },
              errorCode: stopCode,
              errorMessage: msg,
              rawStdout: '',
              rawStderr: msg,
              signal: {
                exitCode: 2,
                category: isAuthExpiry ? ('auth_required' as const) : ('risk_blocked' as const),
                kind: 'risk_or_auth' as const,
                isRiskBlocked: !isAuthExpiry,
                isAuthLost: isAuthExpiry,
                retryable: false,
                code: stopCode,
                chineseReason: msg
              },
              durationMs: 0
            }
          }
          return cliRunner.channelMarkRead(input.platform, {
            input: effectiveInput,
            execute: input.execute,
            preflight: input.preflight,
            requestId: input.requestId
          })
        }
      )
      if (result.ok && input.execute === true) {
        const mrTarget = extractWriteCandidateHints(effectiveInput)[0]
        if (mrTarget) {
          await inboxReconcileStore
            .markHandled(input.platform, resolved.accountId, mrTarget)
            .catch(() => undefined)
        }
      }
      return formatAccountCliToolResult(result, resolved)
    }
  }

  const zhiyuReviewersTool: RecruitingToolDefinition<
    z.infer<typeof zhiyuReviewersInputSchema>,
    BotListReviewersResult
  > = {
    name: 'recruit_zhiyu_reviewers',
    description:
      '只读检索知遇平台业务面试官（复用本机知遇 OneID 设备码 Token），返回唯一命中标识 uniqueMatch、重名提示 ambiguous 及面试官 ID/部门/职级/工号；若未授权返回 ZHIYU_AUTH_REQUIRED。外部钉钉会话禁止调用。',
    readOnly: true,
    inputSchema: zhiyuReviewersInputSchema,
    execute: async (input) => {
      if (!zhiyuPushService) {
        return {
          ok: false,
          code: 'ZHIYU_CLIENT_NOT_CONFIGURED',
          message: '知遇客户端尚未初始化，无法检索面试官。',
          query: input.query.trim(),
          total: 0,
          uniqueMatch: false,
          ambiguous: false,
          reviewers: []
        }
      }
      return zhiyuPushService.listReviewersForBot({
        query: input.query,
        limit: input.limit
      })
    }
  }

  const zhiyuPushTool: RecruitingToolDefinition<
    z.infer<typeof zhiyuPushInputSchema>,
    BotPushBatchResult
  > = {
    name: 'recruit_zhiyu_push',
    description:
      '受控将候选人推送至知遇平台发起业务筛选（模式 B）：默认 execute=false 仅返回推送预览与逐人策略 2 本人原件 SHA-256 核验结果（0 网络写入）；仅在 HR 明确要求上传知遇且全员具备已核本人原件、面试官唯一命中时传 execute=true 与 confirmedByUser=true 执行推送，同步更新校准台并广播 SSE。',
    readOnly: false,
    inputSchema: zhiyuPushInputSchema,
    execute: async (input) => {
      if (!zhiyuPushService) {
        return {
          ok: false,
          mode: 'blocked',
          code: 'ZHIYU_CLIENT_NOT_CONFIGURED',
          message: '知遇客户端尚未初始化，无法推送知遇。',
          exitCode: null,
          idempotent: false,
          platform: input.platform,
          roundId: input.roundId ?? `direct-push-${input.platform}-general`,
          jobTitle: input.jobTitle ?? '招聘筛选',
          title: input.title ?? `${input.platform}-招聘筛选`,
          account: input.account ?? `${input.platform}-account`,
          requestId: input.requestId ?? 'unconfigured',
          reviewerIds: input.reviewerIds,
          zhiyuAuthenticated: false,
          canExecute: false,
          batchId: null,
          batchUrl: null,
          readyCandidates: [],
          missingOriginalCandidates: [],
          lockedUnknownCandidates: [],
          inProgressCandidates: [],
          alreadyPushedCandidates: [],
          nextStep: '请检查知遇插件初始化配置。'
        }
      }
      const resolvedPushAccountId = resolveZhiyuPushAccountId({
        platform: input.platform, explicitAccountId: input.accountId, explicitAccount: input.account,
        slots: coordinator.getPlatformAccountSlots?.(input.platform) ?? configStore.listAllAccountSlotsSync()[input.platform] ?? [],
        getAccountName: (accId) => coordinator.getStatus?.(input.platform, accId)?.accountName,
        ambientBinding: resolveAmbientAccountBinding()
      })
      return zhiyuPushService.previewOrExecuteBotPush({
        platform: input.platform,
        accountId: resolvedPushAccountId,
        candidateUids: input.candidateUids,
        reviewerIds: input.reviewerIds,
        roundId: input.roundId,
        jobTitle: input.jobTitle,
        recommendedJobTitle: input.recommendedJobTitle,
        recommendedJobKey: input.recommendedJobKey,
        title: input.title,
        account: input.account,
        reportMarkdown: input.reportMarkdown,
        requestId: input.requestId,
        appendTo: input.appendTo,
        revisionReason: input.revisionReason,
        execute: input.execute,
        confirmedByUser: input.confirmedByUser,
        allowCrossPlatformDuplicatePush: input.allowCrossPlatformDuplicatePush
      })
    }
  }

  const buildFollowUpHandle = (
    platform: PlatformId,
    entry?: {
      uid: string
      candidateRef?: string | null
      resumeId?: string | null
      latestJobKey?: string | null
      contactMeta?: CandidateFollowUpHandle | null
    } | null,
    fallbackJobId?: string | null
  ): CandidateFollowUpHandle => {
    const meta = entry?.contactMeta
    const candidateRef = meta?.candidateRef ?? entry?.candidateRef ?? null
    const jobId = meta?.jobId ?? entry?.latestJobKey ?? fallbackJobId ?? null
    return {
      candidateRef,
      jobId,
      ...(platform === 'boss'
        ? {
            boss: {
              numericUid:
                meta?.boss?.numericUid ??
                (entry?.uid && /^\d+$/.test(entry.uid) ? entry.uid : null),
              securityId:
                meta?.boss?.securityId ??
                (candidateRef && !/^\d+$/.test(candidateRef) ? candidateRef : null),
              friendSource: meta?.boss?.friendSource ?? 0
            }
          }
        : {}),
      ...(platform === 'zhilian'
        ? {
            zhilian: {
              userId: meta?.zhilian?.userId ?? entry?.uid ?? null,
              resumeNumber: meta?.zhilian?.resumeNumber ?? candidateRef ?? entry?.resumeId ?? null,
              jobNumber: meta?.zhilian?.jobNumber ?? jobId ?? null
            }
          }
        : {})
    }
  }

  const calibrationListTool: RecruitingToolDefinition<
    z.infer<typeof calibrationListInputSchema>
  > = {
    name: 'recruit_calibration_list',
    description:
      '本地零网络只读查询前台「招聘校准台」可见候选人名单（按批次 #N/latest、岗位、平台、账号槽位、人工判定 suitable/unsuitable/unreviewed、是否有本人附件原件、来源渠道、姓名/公司检索），返回精简列表、原始归属账号槽位与轻量跟进句柄（不含完整简历正文）。外部钉钉会话与销售提成 Bot 禁止调用。',
    readOnly: true,
    inputSchema: calibrationListInputSchema,
    execute: async (input) => {
      const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
      const effectiveBatches =
        captureBatchStore ??
        new CaptureBatchStore({ configStore, talentPoolStore: effectivePool })

      const [batchList, poolList] = await Promise.all([
        effectiveBatches.listCaptureBatches(),
        effectivePool.listTalentPool({ foregroundOnly: false })
      ])

      const poolByKey = new Map<string, (typeof poolList.items)[number]>()
      const poolByPlatUid = new Map<string, (typeof poolList.items)[number]>()
      for (const item of poolList.items) {
        const acc = item.accountId?.trim() || 'default'
        poolByKey.set(`${item.platform}:${acc}:${item.uid}`, item)
        if (!poolByPlatUid.has(`${item.platform}:${item.uid}`)) {
          poolByPlatUid.set(`${item.platform}:${item.uid}`, item)
        }
      }

      // Filter foreground-visible batches first so `latest` resolves to the newest non-empty visible batch
      const visibleBatches = batchList.batches
        .map((b) => ({
          ...b,
          candidates: b.candidates.filter((c) => isVisibleInCalibrationWorkbench(c))
        }))
        .filter((b) => b.candidates.length > 0)

      let targetBatches = visibleBatches
      if (input.batch !== undefined) {
        const rawBatch = String(input.batch).trim()
        if (rawBatch.toLowerCase() === 'latest') {
          targetBatches = visibleBatches.length > 0 ? [visibleBatches[0]!] : []
        } else {
          const numMatch = /^#?(\d+)$/.exec(rawBatch)
          if (numMatch) {
            const num = Number(numMatch[1])
            targetBatches = visibleBatches.filter((b) => b.batchNumber === num)
          } else {
            targetBatches = visibleBatches.filter((b) => b.batchId === rawBatch)
          }
        }
      }

      const accountNeedle = input.account?.trim().toLowerCase() ?? ''
      const jobNeedle = input.jobTitle?.trim().toLowerCase() ?? ''
      const qNeedle = input.q?.trim().toLowerCase() ?? ''

      const seen = new Set<string>()
      const matched: Array<Record<string, unknown>> = []

      for (const batch of targetBatches) {
        if (input.platform && batch.platform !== input.platform) continue
        for (const c of batch.candidates) {
          const plat = c.platform ?? batch.platform
          if (input.platform && plat !== input.platform) continue

          const accId = (c.accountId ?? batch.accountId ?? 'default').trim() || 'default'
          const accLabel = (c.accountLabel ?? batch.accountLabel ?? null)?.trim() || null
          if (accountNeedle) {
            const idMatch = accId.toLowerCase() === accountNeedle
            const labelMatch = accLabel ? accLabel.toLowerCase().includes(accountNeedle) : false
            if (!idMatch && !labelMatch) continue
          }

          const candJobTitle = (c.jobTitle ?? batch.jobTitle ?? '').trim() || null
          if (jobNeedle) {
            if (!candJobTitle || !candJobTitle.toLowerCase().includes(jobNeedle)) continue
          }

          const judgment = classifyHumanJudgment(c)
          if (input.humanFilter && input.humanFilter !== 'all' && judgment !== input.humanFilter) {
            continue
          }

          const hasVerifiedAttachment =
            c.attachment.kind === 'original_attachment' && c.attachment.verified === true
          if (
            input.hasOriginalAttachment !== undefined &&
            hasVerifiedAttachment !== input.hasOriginalAttachment
          ) {
            continue
          }

          if (input.sourcingChannel && c.sourcingChannel !== input.sourcingChannel) continue
          if (input.pushStatus && input.pushStatus !== 'all' && c.pushState.status !== input.pushStatus) continue

          if (qNeedle) {
            const hay = [
              c.name,
              c.company,
              c.currentTitle,
              candJobTitle,
              c.education,
              c.city,
              c.calibrationNote
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase()
            if (!hay.includes(qNeedle)) continue
          }

          const dedupKey = `${plat}:${accId}:${c.uid}`
          if (seen.has(dedupKey)) continue
          seen.add(dedupKey)

          const poolItem =
            poolByKey.get(dedupKey) ?? poolByPlatUid.get(`${plat}:${c.uid}`) ?? null
          const followUpHandle = compactCalibrationFollowUpHandle(
            buildFollowUpHandle(plat, poolItem ?? { uid: c.uid, latestJobKey: c.jobKey ?? null }, c.jobKey ?? null),
            input.includeFollowUpHandle === true
          )

          const attachmentArchivedAt = c.attachment.archivedAt ?? poolItem?.attachmentArchivedAt ?? null
          const resumeKind: 'attachment' | 'online_only' = hasVerifiedAttachment ? 'attachment' : 'online_only'

          matched.push({
            uid: c.uid,
            name: c.name,
            company: c.company ?? null,
            jobTitle: candJobTitle,
            platform: plat,
            accountId: accId,
            accountLabel: accLabel,
            batchLabel: `#${batch.batchNumber}`,
            humanJudgment: judgment,
            calibrationNote: truncateCalibrationListText(c.calibrationNote),
            hasVerifiedAttachment,
            resumeKind,
            attachmentArchivedAt,
            pushStatus: c.pushState.status,
            pushMode: c.pushState.pushMode ?? null,
            autoPushedAt: c.pushState.autoPushedAt ?? null,
            autoPushError: truncateCalibrationListText(c.pushState.autoPushError),
            sourcingChannel: c.sourcingChannel ?? null,
            greetedAt: c.greetedAt ?? poolItem?.greetedAt ?? null,
            followUpHandle
          })
        }
      }

      if (input.hasOriginalAttachment === true) {
        matched.sort((a, b) => {
          const tsA = Date.parse(String(a.attachmentArchivedAt ?? '')) || 0
          const tsB = Date.parse(String(b.attachmentArchivedAt ?? '')) || 0
          return tsB - tsA
        })
      }

      const offset = input.offset ?? 0
      const limit = input.limit ?? 15
      const sliced = matched.slice(offset, offset + limit)
      const hasMore = offset + sliced.length < matched.length
      return {
        ok: true,
        totalMatched: matched.length,
        returnedCount: sliced.length,
        offset,
        limit,
        hasMore,
        nextOffset: hasMore ? offset + sliced.length : null,
        items: sliced
      }
    }
  }

  const calibrationGetTool: RecruitingToolDefinition<
    z.infer<typeof calibrationGetInputSchema>
  > = {
    name: 'recruit_calibration_get',
    description:
      '本地零网络只读读取校准台单个或最多 5 位候选人的完整分析档案（结构化摘要、完整在线简历全文、结构化分段、已核验附件简历 PDF/DOCX 提取正文、AI 评分与逐字证据、HR 校准判定与纠偏备注、原始归属账号槽位与轻量跟进句柄），适合深度分析匹配度、生成面试题或横向对比。纯只读无需方案 B 二次确认；外部钉钉会话与销售提成 Bot 禁止调用。',
    readOnly: true,
    inputSchema: calibrationGetInputSchema,
    execute: async (input) => {
      const effectivePool = talentPoolStore ?? new TalentPoolStore({ configStore })
      const effectiveBatches =
        captureBatchStore ??
        new CaptureBatchStore({ configStore, talentPoolStore: effectivePool })

      const targetUids = [
        ...new Set([
          ...(input.uid ? [input.uid] : []),
          ...(input.uids ?? [])
        ])
      ].slice(0, 5)

      const defaultBudget = input.fullText === true ? 12_000 : 1_500
      const requestedBudget = Math.min(24_000, Math.max(500, input.maxTextChars ?? defaultBudget))
      // Keep multi-candidate comparison total text bounded while preserving rich per-candidate detail
      const perCandidateChars =
        targetUids.length > 1
          ? Math.max(
              input.fullText === true || input.maxTextChars !== undefined ? 3_000 : 1_000,
              Math.floor(Math.min(24_000, requestedBudget * 2) / targetUids.length)
            )
          : requestedBudget

      // Optional batchLabel lookup from foreground batches (best-effort)
      const batchLabelByUid = new Map<string, string>()
      try {
        const batchList = await effectiveBatches.listCaptureBatches()
        for (const b of batchList.batches) {
          for (const c of b.candidates) {
            if (!batchLabelByUid.has(c.uid)) {
              batchLabelByUid.set(c.uid, `#${b.batchNumber}`)
            }
          }
        }
      } catch {
        // Non-fatal
      }

      const items: Array<Record<string, unknown>> = []
      const missingUids: string[] = []

      for (const reqUid of targetUids) {
        const detail = await effectivePool.getTalentPoolCandidate(reqUid, input.platform)
        if (!detail) {
          missingUids.push(reqUid)
          continue
        }
        const { profile, originalResume } = detail
        const rawText = originalResume?.fullText ?? ''
        const resumeTruncated = rawText.length > perCandidateChars
        const resumeText = resumeTruncated ? rawText.slice(0, perCandidateChars) : rawText
        const structuredSections = (originalResume?.sections ?? [])
          .slice(0, 12)
          .map((sec) => ({
            title: sec.title,
            text: sec.text.length > 2000 ? `${sec.text.slice(0, 2000)}…` : sec.text
          }))

        const hasVerifiedAttachment =
          profile.attachment.kind === 'original_attachment' && profile.attachment.verified === true
        let resolvedAttFilePath: string | null = null
        let resolvedAttFilename: string | null = profile.attachment.filename ?? null
        let resolvedAttMime: string | null = profile.attachment.mimeType ?? null
        if (hasVerifiedAttachment) {
          const resolvedAtt = await effectivePool
            .resolveArchivedAttachment(profile.uid, profile.platform)
            .catch(() => null)
          if (resolvedAtt) {
            resolvedAttFilePath = resolvedAtt.filePath
            resolvedAttFilename = resolvedAtt.filename
            resolvedAttMime = resolvedAtt.mimeType
          }
        }
        const attExtracted = hasVerifiedAttachment
          ? await extractLocalAttachmentText({
              filePath: resolvedAttFilePath,
              filename: resolvedAttFilename,
              mimeType: resolvedAttMime,
              maxChars: perCandidateChars
            })
          : { kind: 'none' as const, status: 'none' as const, text: null, truncated: false, totalChars: 0 }

        const latestEval = profile.evaluations[0] ?? null
        const humanVerdict = latestEval?.humanVerdict ?? profile.latestHumanVerdict ?? 'unreviewed'
        const judgment = classifyHumanJudgment({
          humanVerdict,
          aiDecision: latestEval?.aiDecision ?? profile.latestAiDecision,
          decision: profile.latestDecision,
          score: profile.latestScore,
          evidence: latestEval?.evidence ?? []
        })
        const followUpHandle = buildFollowUpHandle(
          profile.platform,
          {
            uid: profile.uid,
            candidateRef: profile.candidateRef ?? originalResume?.candidateRef ?? null,
            resumeId: profile.resumeId ?? originalResume?.resumeId ?? null,
            latestJobKey:
              latestEval?.jobKey ?? profile.latestJobKey ?? originalResume?.jobId ?? null,
            contactMeta: profile.contactMeta ?? null
          },
          originalResume?.jobId ?? null
        )

        const candidateObj = {
          uid: profile.uid,
          name: profile.name,
          platform: profile.platform,
          accountId: profile.accountId?.trim() || 'default',
          accountLabel: profile.accountLabel ?? null,
          batchLabel: batchLabelByUid.get(profile.uid) ?? null,
          company: profile.company ?? null,
          currentTitle: profile.currentTitle ?? null,
          education: profile.education ?? null,
          experienceYears: profile.experienceYears ?? null,
          city: profile.city ?? null,
          jobTitle: profile.latestJobTitle ?? null,
          aiDecision:
            latestEval?.aiDecision ?? profile.latestAiDecision ?? profile.latestDecision ?? null,
          score: profile.latestScore ?? null,
          summary: profile.latestSummary ?? null,
          aiReview: latestEval
            ? {
                decision: latestEval.decision,
                score: latestEval.score,
                summary: latestEval.summary,
                evidence: latestEval.evidence.slice(0, 8),
                gaps: latestEval.gaps.slice(0, 8),
                draftReason: latestEval.draftReason
              }
            : null,
          humanVerdict,
          humanJudgment: judgment,
          calibrationNote: latestEval?.calibrationNote ?? profile.latestCalibrationNote ?? null,
          communicationConfirmations: sanitizeCommunicationConfirmations(
            profile.communicationConfirmations,
            { defaultPlatform: profile.platform }
          ),
          handoffProfile: sanitizeCandidateHandoffProfile(profile.handoffProfile) ?? null,
          hasVerifiedAttachment,
          attachmentFilename: resolvedAttFilename,
          attachmentKind: attExtracted.kind,
          unlockedContact: profile.unlockedContact
            ? {
                phone: profile.unlockedContact.phone ?? null,
                email: profile.unlockedContact.email ?? null,
                wechat: profile.unlockedContact.wechat ?? null,
                phoneVerified: profile.unlockedContact.phoneVerified ?? null,
                emailVerified: profile.unlockedContact.emailVerified ?? null,
                mobileType: profile.unlockedContact.mobileType ?? null,
                capturedAt: profile.unlockedContact.capturedAt
              }
            : null,
          onlineResumeExport:
            profile.onlineResumeExport?.kind === 'platform_online_export' &&
            profile.onlineResumeExport.verified
              ? {
                  archived: true,
                  format: profile.onlineResumeExport.format,
                  filename: profile.onlineResumeExport.filename,
                  localPath:
                    profile.onlineResumeExport.archivedPath ??
                    profile.onlineResumeExport.localPath,
                  sha256: profile.onlineResumeExport.sha256,
                  archivedAt: profile.onlineResumeExport.archivedAt,
                  containsContactInfo: profile.onlineResumeExport.containsContactInfo ?? null
                }
              : {
                  archived: false,
                  format: null,
                  filename: null,
                  localPath: null,
                  sha256: null,
                  archivedAt: null,
                  containsContactInfo: null
                },
          pushStatus: profile.latestPushState?.status ?? 'not_pushed',
          pushMode: profile.latestPushState?.pushMode ?? null,
          autoPushedAt: profile.latestPushState?.autoPushedAt ?? null,
          autoPushError: profile.latestPushState?.autoPushError ?? null,
          sourcingChannel: profile.sourcingChannel ?? null,
          greetedAt: profile.greetedAt ?? null,
          followUpHandle
        }

        items.push({
          candidate: candidateObj,
          resumeText,
          resumeTruncated,
          resumeTotalChars: rawText.length,
          structuredSections,
          attachmentText: attExtracted.text,
          attachmentTextTruncated: attExtracted.truncated,
          attachmentTextTotalChars: attExtracted.totalChars,
          attachmentTextStatus: attExtracted.status
        })
      }

      if (items.length === 0) {
        return {
          ok: false,
          code: 'CANDIDATE_NOT_FOUND',
          message: `校准台与人才库中未找到候选人：${targetUids.join(', ')}`,
          missingUids
        }
      }

      const first = items[0]!
      const firstCand =
        first.candidate && typeof first.candidate === 'object' && !Array.isArray(first.candidate)
          ? (first.candidate as Record<string, unknown>)
          : {}
      const firstUid = typeof firstCand.uid === 'string' ? firstCand.uid : ''
      const firstPlatform = typeof firstCand.platform === 'string' ? firstCand.platform : ''
      const firstName = typeof firstCand.name === 'string' ? firstCand.name : ''
      const includeLegacyTopLevel = input.includeLegacyTopLevel === true
      return {
        ok: true,
        returnedCount: items.length,
        missingUids,
        items,
        ...(items.length === 1
          ? includeLegacyTopLevel
            ? {
                uid: firstUid,
                platform: firstPlatform,
                candidateName: firstName,
                candidate: first.candidate,
                resumeText: first.resumeText,
                resumeTruncated: first.resumeTruncated,
                resumeTotalChars: first.resumeTotalChars,
                structuredSections: first.structuredSections,
                attachmentText: first.attachmentText,
                attachmentTextTruncated: first.attachmentTextTruncated,
                attachmentTextTotalChars: first.attachmentTextTotalChars,
                attachmentTextStatus: first.attachmentTextStatus
              }
            : {
                uid: firstUid,
                platform: firstPlatform,
                candidateName: firstName,
                resumeTruncated: first.resumeTruncated,
                resumeTotalChars: first.resumeTotalChars,
                attachmentTextTruncated: first.attachmentTextTruncated,
                attachmentTextTotalChars: first.attachmentTextTotalChars,
                attachmentTextStatus: first.attachmentTextStatus
              }
          : {})
      }
    }
  }

  const channelClearDeadLockTool: RecruitingToolDefinition<
    z.infer<typeof channelClearDeadLockInputSchema>
  > = {
    name: CLEAR_DEAD_LOCK_TOOL_NAME,
    description:
      '【仅限招聘总控 @zp · 一键彻底离线清死锁（含 SQLite 同步结案）】在 HR 主对话明确要求清锁/恢复时，单次调用即可扫清四平台（boss / zhilian / liepin / 51job）指定账号槽位下的全部死进程锁文件（account.lock / reconcile.lock / account-sessions/*.lock 等）、全部未决意图文件及 SQLite actions 表未决行（如 unknown -> abandoned_no_retry，含 0600 备份与 PRAGMA integrity_check）：① 仅 @zp 主对话可用（子专员/@xs/外部钉钉/定时轮硬拒）；② 活跃 PID（ACCOUNT_LOCK_ACTIVE_PID）与平台风控/验证码锁（platform-stop.json / state.hold）严格不碰；③ 0 网络、永不重发，清完自动复检返回 clearedLocks/clearedIntents/clearedSqliteActions/remainingUnresolved/readyToWork。',
    readOnly: false,
    inputSchema: channelClearDeadLockInputSchema,
    execute: async (input) => {
      const ambient = ambientInvokeToolOptions.getStore()
      const sessionId = ambient?.sessionId ?? null
      const resolvedBot = sessionId ? domainResolver?.resolveBotForSession(sessionId) ?? null : null
      const ticketOrigin = sessionId
        ? domainResolver?.inspectSessionTicketOrigin(sessionId) ?? null
        : null
      const callerDomain = sessionId
        ? domainResolver?.resolveSessionDomain(sessionId) ?? 'unknown'
        : 'unknown'
      const isDispatcherSession = Boolean(
        sessionId && domainResolver?.isDispatcherSession(sessionId)
      )
      const effectiveHandle =
        ambient?.callerBotHandle ??
        (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
        ticketOrigin?.botHandle ??
        null

      const accessDecision = evaluateClearDeadLockAccessGuard({
        toolName: CLEAR_DEAD_LOCK_TOOL_NAME,
        args: input as unknown as Record<string, unknown>,
        callerBotHandle: effectiveHandle,
        callerDomain,
        isDispatcherSession,
        isDingTalkHmSession: ambient?.isDingTalkHmSession === true,
        isAutomatedTurn: ambient?.isAutomatedTurn === true,
        automatedTurnSource:
          ambient?.automatedTurnSource ??
          (ticketOrigin?.isScheduleOriginated
            ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
            : null),
        isTicketSession: ticketOrigin?.isTicketSession === true,
        isScheduleOriginatedTicket: ticketOrigin?.isScheduleOriginated === true,
        validateArgs: true
      })
      if (!accessDecision.allowed) {
        const err = new Error(accessDecision.reason) as Error & { code?: string }
        err.code = accessDecision.code
        throw err
      }

      return coordinator.clearDeadWriteLockOffline(input.platform, {
        account: input.account,
        slotId: input.slotId,
        requestId: input.requestId,
        disposition: input.disposition,
        confirmedByUser: input.confirmedByUser,
        reason: input.reason,
        caller: '@zp'
      })
    }
  }

  const assertChiefOfStaffAccess = (
    toolName: string,
    args: Record<string, unknown>
  ): void => {
    const ambient = ambientInvokeToolOptions.getStore()
    const sessionId = ambient?.sessionId ?? null
    const resolvedBot = sessionId ? domainResolver?.resolveBotForSession(sessionId) ?? null : null
    const ticketOrigin = sessionId
      ? domainResolver?.inspectSessionTicketOrigin(sessionId) ?? null
      : null
    const callerDomain = sessionId
      ? domainResolver?.resolveSessionDomain(sessionId) ?? 'unknown'
      : 'unknown'
    const isDispatcherSession = Boolean(
      sessionId && domainResolver?.isDispatcherSession(sessionId)
    )
    const effectiveHandle =
      ambient?.callerBotHandle ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin?.botHandle ??
      null

    const decision = evaluateChiefOfStaffToolGuard({
      toolName,
      args,
      callerBotHandle: effectiveHandle,
      callerDomain,
      isDispatcherSession,
      isDingTalkHmSession: ambient?.isDingTalkHmSession === true,
      isAutomatedTurn: ambient?.isAutomatedTurn === true,
      automatedTurnSource:
        ambient?.automatedTurnSource ??
        (ticketOrigin?.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin?.isTicketSession === true,
      isScheduleOriginatedTicket: ticketOrigin?.isScheduleOriginated === true,
      currentUserTurnText: ambient?.currentUserTurnText ?? null,
      hasDirectHumanTicketTurn: ambient?.hasDirectHumanTicketTurn === true
    })
    if (!decision.allowed) {
      const err = new Error(decision.reason) as Error & { code?: string }
      err.code = decision.code
      throw err
    }
  }

  const channelHandoverControlTool: RecruitingToolDefinition<
    z.infer<typeof channelHandoverControlInputSchema>
  > = {
    name: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
    description:
      '【@zp 与已启用 BOSS/智联专员受控入口】查看账号状态（status）、切换人工接管/归还 AI（takeover_human / release_to_ai，仅 @zp），或在 HR 本轮直接明确回复肯定恢复指令（如「恢复 BOSS」「智联已经正常了，继续刚才的任务」）时执行本地过期暂停正规核验恢复（verify_and_recover，须传 confirmedByUser: true、原样 userCommandQuote 与 reason）。铁律：仅在同账号同槽经平台正规核验有效且无真实风控/验证码/在途未知写入时解除本地过期暂停，绝不解除真实风控锁、不改绑账号、不自动发起新外联；省略摘录、定时、后台、问状态、否定、引用/转述或模型自发严禁触发。',
    readOnly: false,
    inputSchema: channelHandoverControlInputSchema,
    execute: async (input) => {
      const ambient = ambientInvokeToolOptions.getStore()
      const sessionId = ambient?.sessionId ?? null
      const resolvedBot = sessionId ? domainResolver?.resolveBotForSession(sessionId) ?? null : null
      const callerHandle =
        ambient?.callerBotHandle ??
        (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
        null

      assertChiefOfStaffAccess(
        CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
        input as unknown as Record<string, unknown>
      )
      if (input.platform && configStore.isPlatformDisabledSync(input.platform)) {
        const reason = formatPlatformDisabledMessage(
          input.platform,
          configStore.getDisabledPlatformsSync()
        )
        return { ok: false, action: input.action, code: PLATFORM_DISABLED_ON_DEVICE_CODE, message: reason }
      }

      if (input.action === 'verify_and_recover') {
        if (!input.platform) {
          return {
            ok: false,
            action: 'verify_and_recover',
            code: 'PLATFORM_REQUIRED',
            message: '核验恢复必须明确指定目标平台（boss 或 zhilian）。'
          }
        }
        if (input.platform !== 'boss' && input.platform !== 'zhilian') {
          return {
            ok: false,
            action: 'verify_and_recover',
            platform: input.platform,
            code: 'PLATFORM_CHAT_RECOVERY_UNSUPPORTED',
            message: `当前对话核验恢复仅支持 BOSS 直聘与智联招聘，未改动或调用${PLATFORM_DISPLAY_LABELS[input.platform]}。`
          }
        }
        const isZpCaller =
          Boolean(sessionId && domainResolver?.isDispatcherSession(sessionId)) ||
          callerHandle === 'zp'
        let targetAccount = input.account?.trim() || undefined
        const configuredSlots = configStore.listAllAccountSlotsSync()[input.platform] ?? []

        if (!isZpCaller && callerHandle) {
          const boundByHandle = accountBotService?.getBindingByHandleSync?.(callerHandle) ?? null
          if (boundByHandle) {
            if (boundByHandle.platform !== input.platform) {
              return {
                ok: false,
                action: 'verify_and_recover',
                platform: input.platform,
                code: 'CROSS_ACCOUNT_RECOVERY_FORBIDDEN',
                message: '专员仅可核验恢复自身绑定的平台账号，禁止跨平台恢复。'
              }
            }
            if (
              targetAccount &&
              targetAccount.toLowerCase() !== boundByHandle.accountId.toLowerCase()
            ) {
              return {
                ok: false,
                action: 'verify_and_recover',
                platform: input.platform,
                code: 'CROSS_ACCOUNT_RECOVERY_FORBIDDEN',
                message: '专员仅可核验恢复自身绑定的账号槽位，禁止跨账号恢复。'
              }
            }
            targetAccount = boundByHandle.accountId
          }
        }

        if (!targetAccount && configuredSlots.length > 1) {
          return {
            ok: false,
            action: 'verify_and_recover',
            platform: input.platform,
            code: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
            message: `${PLATFORM_DISPLAY_LABELS[input.platform]}当前配置了 ${configuredSlots.length} 个账号，请指定需要核验恢复的具体账号（${configuredSlots.map((s) => `${s.label} (${s.accountId})`).join('、')}）。`,
            slots: configuredSlots.map((s) => ({
              platform: s.platform,
              accountId: s.accountId,
              label: s.label,
              state: coordinator.getStatus(s.slotKey).state
            }))
          }
        }

        const resolvedAccountId =
          targetAccount ??
          configuredSlots[0]?.accountId ??
          'default'
        const matchedSlot =
          configuredSlots.find(
            (s) =>
              s.accountId.toLowerCase() === resolvedAccountId.toLowerCase() ||
              s.label.trim().toLowerCase() === resolvedAccountId.toLowerCase()
          ) ??
          configuredSlots.find((s) => {
            const st = coordinator.getStatus(s.slotKey)
            return Boolean(
              st.accountName &&
                st.accountName.trim().toLowerCase() === resolvedAccountId.toLowerCase()
            )
          })
        const canonicalAccountId = matchedSlot?.accountId ?? resolvedAccountId
        const recResult = await coordinator.verifyAndRecoverLocalPauseFromBot(input.platform, {
          account: canonicalAccountId,
          reason: input.reason ?? 'HR 明确指令核验恢复',
          confirmedByUser: input.confirmedByUser === true,
          callerBotHandle: callerHandle
        })
        if (recResult.ok && (recResult.recovered || recResult.alreadyHealthy)) {
          await deps.platformMuteStore?.unmutePlatform(input.platform, canonicalAccountId).catch(() => undefined)
        }
        return recResult
      }

      if (input.action === 'status') {
        const targetPlatforms: readonly PlatformId[] = input.platform
          ? [input.platform]
          : ALL_PLATFORMS_ORDER.filter((p) => !configStore.isPlatformDisabledSync(p))
        const slots: Array<Record<string, unknown>> = []
        for (const plat of targetPlatforms) {
          const { views } = await buildPlatformSlotViews(plat)
          for (const s of views) {
            if (input.account) {
              const needle = input.account.trim().toLowerCase()
              const hit =
                s.accountId.toLowerCase() === needle ||
                s.label.trim().toLowerCase().includes(needle) ||
                Boolean(s.accountName && s.accountName.trim().toLowerCase().includes(needle))
              if (!hit) continue
            }
            const slotDir = coordinator.getSlotStateDir(s.slotKey)
            const slotWs = coordinator.getSlotWorkspaceDir(s.slotKey) ?? configStore.getHrWorkspace()
            if (plat === 'zhilian') {
              await autoHealZhilianFreeGreetFalseAlarmStop(slotDir, {
                platform: 'zhilian',
                workspaceDir: slotWs
              }).catch(() => undefined)
            }
            const [riskHold, lockInfo] = await Promise.all([
              inspectSlotRiskHold(slotDir, { platform: plat, workspaceDir: slotWs }).catch(() => ({
                hasActiveRiskHold: false,
                stopFilePresent: false,
                stopCode: null,
                accountStateHoldCode: null,
                summary: null
              })),
              inspectSlotLocksAndIntents(slotDir, { platform: plat, workspaceDir: slotWs }).catch(() => ({
                staleLocks: [],
                unresolvedIntents: []
              }))
            ])
            const effectiveHasHold = Boolean(s.hasHold || riskHold.hasActiveRiskHold)
            const holdCode = riskHold.stopCode ?? riskHold.accountStateHoldCode ?? null
            const holdSummary = riskHold.summary ?? null
            const readiness = computeSlotAiReadiness({
              state: s.state,
              lockMode: s.status?.lockMode,
              hasHold: effectiveHasHold,
              platformDisabled: false,
              interventionCode: s.status?.interventionCode ?? holdCode,
              interventionReason: s.status?.interventionReason ?? holdSummary,
              workspaceWarning: s.status?.workspaceWarning
            })
            slots.push({
              platform: s.platform,
              accountId: s.accountId,
              label: s.label,
              accountName: s.accountName,
              state: s.state,
              lockMode: s.status?.lockMode ?? 'idle',
              aiCanExecute: readiness.aiCanExecute,
              blockedByHuman: readiness.blockedByHuman,
              hasHold: effectiveHasHold,
              interventionCode: s.status?.interventionCode ?? holdCode,
              interventionReason: s.status?.interventionReason ?? holdSummary,
              staleLockCount: lockInfo.staleLocks.length,
              unresolvedIntentCount: lockInfo.unresolvedIntents.length,
              stateMeaning: readiness.stateMeaning
            })
          }
        }
        return { ok: true, action: 'status', count: slots.length, slots }
      }

      if (!input.platform) {
        return {
          ok: false,
          action: input.action,
          code: 'PLATFORM_REQUIRED',
          message: '切换托管状态必须明确指定目标平台（boss / zhilian / liepin / 51job）。'
        }
      }
      const resolved = await resolveToolAccount({
        platform: input.platform,
        account: input.account,
        isWriteAction: true
      })
      const slotKey = resolved.slotKey
      const current = coordinator.getStatus(slotKey)
      const slotDir = coordinator.getSlotStateDir(slotKey)
      const slotWs = coordinator.getSlotWorkspaceDir(slotKey) ?? configStore.getHrWorkspace()
      const riskHold = await inspectSlotRiskHold(slotDir, {
        platform: input.platform,
        workspaceDir: slotWs
      }).catch(() => ({
        hasActiveRiskHold: false,
        stopFilePresent: false
      }))

      // Ironclad Red Line: NEVER clear or mask platform-stop.json / risk hold / intervention_required
      if (
        riskHold.hasActiveRiskHold ||
        riskHold.stopFilePresent ||
        current.state === 'intervention_required'
      ) {
        return {
          ok: false,
          action: input.action,
          platform: input.platform,
          accountId: resolved.accountId,
          code: 'BOT_CLEAR_HOLD_FORBIDDEN',
          message:
            '该账号当前处于本地暂停保护态；如需在官方页面确认正常后核验恢复，请由 HR 直接发指令并走 verify_and_recover 受控核验恢复链（禁止用 release_to_ai 直接覆盖暂停态）。'
        }
      }
      if (current.state === 'logged_out') {
        return {
          ok: false,
          action: input.action,
          platform: input.platform,
          accountId: resolved.accountId,
          code: 'CHANNEL_AUTH_REQUIRED',
          message: '该账号当前未登录或已掉线，请先在左侧对应平台页完成扫码登录，再切回 AI 托管。'
        }
      }

      if (input.action === 'takeover_human') {
        if (
          current.sessionTurnActive ||
          current.state === 'syncing_to_ai' ||
          current.state === 'pausing_ai' ||
          cliRunner.getActiveCliCount(input.platform) > 0
        ) {
          return {
            ok: false,
            action: 'takeover_human',
            platform: input.platform,
            accountId: resolved.accountId,
            code: 'CHANNEL_SESSION_TURN_ACTIVE',
            message: '该账号当前有实时 AI 任务正在执行中，请等当前步骤结束后再切换人工接管。'
          }
        }
        const next = await coordinator.takeOverToHuman(input.platform, {
          accountId: resolved.accountId,
          manualTakeover: true,
          abortAiTasks: false,
          reason: input.reason?.trim() || 'HR 通过 @zp 切换为人工接管'
        })
        await roundHygieneSupervisor?.recordGovernanceAudit({
          action: 'handover_takeover_human',
          targetId: slotKey,
          botHandle: 'zp',
          platform: input.platform,
          reason: input.reason?.trim() || 'HR 指令切人工接管',
          ok: true
        })
        return {
          ok: true,
          action: 'takeover_human',
          platform: input.platform,
          accountId: resolved.accountId,
          label: resolved.label,
          state: next.state,
          lockMode: next.lockMode,
          aiCanExecute: false,
          message: `已将 ${resolved.label} 切换为人工接管模式（AI 将暂停访问该账号，直到您告诉我归还 AI 托管）。`
        }
      }

      // action === 'release_to_ai'
      const alreadyAiReady = current.state === 'human_gui' && current.lockMode !== 'manual_human_takeover'
      const next = await coordinator.releaseHumanTakeover(input.platform, resolved.accountId)
      const lockInfo = await inspectSlotLocksAndIntents(slotDir, {
        platform: input.platform,
        workspaceDir: slotWs,
        isPidAlive: coordinator.getIsPidAlive?.()
      }).catch(() => ({ activePidLocks: [], staleLocks: [], unresolvedIntents: [] }))
      await roundHygieneSupervisor?.recordGovernanceAudit({
        action: 'handover_release_to_ai',
        targetId: slotKey,
        botHandle: 'zp',
        platform: input.platform,
        reason: input.reason?.trim() || 'HR 指令归还 AI 就绪态',
        ok: true
      })
      return {
        ok: true,
        action: 'release_to_ai',
        platform: input.platform,
        accountId: resolved.accountId,
        label: resolved.label,
        state: next.state,
        lockMode: next.lockMode,
        aiCanExecute: true,
        alreadyAiReady,
        staleLockCount: lockInfo.activePidLocks.length,
        ...(lockInfo.activePidLocks.length > 0
          ? { warning: 'ACCOUNT_LOCK_ACTIVE_PID' }
          : {}),
        message: alreadyAiReady
          ? `${resolved.label} 本来就是 AI 就绪态，可直接派单执行。`
          : `已将 ${resolved.label} 归还给 AI 托管就绪态，后续定时任务与派单可正常执行。`
      }
    }
  }

  const opsControlTool: RecruitingToolDefinition<z.infer<typeof opsControlInputSchema>> = {
    name: OPS_CONTROL_TOOL_NAME,
    description:
      '【@zp 专属】零外网统一运维大盘与安全治理：1 次调用查看全部招聘定时任务（active/paused）、滞留/卡住的未结工单、活跃 CLI 进程与账号健康度（overview），或在 HR 直接指令下安全暂停/恢复/立即触发招聘定时任务（pause_schedule/resume_schedule/run_schedule_now）及清理历史滞留 blocked 工单（stop_ticket/close_ticket，绝不强杀正在运行的活跃 CLI 进程，100% 隔离销售提成 @xs）。',
    readOnly: false,
    inputSchema: opsControlInputSchema,
    execute: async (input) => {
      assertChiefOfStaffAccess(OPS_CONTROL_TOOL_NAME, input as unknown as Record<string, unknown>)

      if (input.action === 'mute_platform_alerts' || input.action === 'unmute_platform_alerts') {
        if (!deps.platformMuteStore) {
          return { ok: false, action: input.action, code: 'MUTE_STORE_UNAVAILABLE', message: '静音存储未初始化。' }
        }
        return executeMutePlatformOpsAction({
          action: input.action,
          platform: input.platform,
          account: input.account,
          muteMode: input.muteMode,
          muteUntilHours: input.muteUntilHours,
          reason: input.reason,
          platformMuteStore: deps.platformMuteStore,
          recordAudit: async (entry) =>
            recordGovernanceAuditSafe({
              ...entry,
              action: entry.action as 'platform_alerts_muted' | 'platform_alerts_unmuted'
            })
        })
      }

      if (input.action === 'audit_and_prune_memory') {
        return executeAuditAndPruneMemoryOpsAction({
          workbenchDir: configStore.getWorkbenchDir(),
          botsCacheDir: input.botsCacheDir,
          execute: input.execute === true,
          maxNotesPerBot: input.maxNotesPerBot,
          recordAudit: async (entry) =>
            recordGovernanceAuditSafe({
              ...entry,
              action: 'bot_memory_pruned',
              platform: null
            })
        })
      }

      if (input.action === 'configure_boss_paid_search') {
        const targetPlatform = input.platform ?? 'boss'
        if (targetPlatform !== 'boss') {
          return {
            ok: false,
            action: input.action,
            code: 'INVALID_ARGUMENT',
            message: 'configure_boss_paid_search 仅支持 BOSS直聘（platform: "boss"）。'
          }
        }
        const { slots, views } = await buildPlatformSlotViews('boss')
        if (slots.length > 1 && !input.account?.trim()) {
          const targets = await Promise.all(
            slots.map(async (slot) => {
              const status = coordinator.getStatus(slot.slotKey)
              const insp = await coordinator.inspectBossSlotPaidSearchPolicy(slot.slotKey)
              return {
                platform: 'boss',
                accountId: slot.accountId,
                accountLabel: status.accountName?.trim() || slot.label,
                authorized: insp.authorized,
                policyMode: insp.policyMode,
                searchChatCardsRemaining: status.quotaSummary?.searchChatRemaining ?? null,
                communicationRemaining: status.quotaSummary?.communicationRemaining ?? null
              }
            })
          )
          return {
            ok: false,
            action: input.action,
            code: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
            message:
              '本机配置了多个 BOSS直聘账号，请明确指定目标 account（槽位 ID、备注名或实名），绝不跨账号猜写搜索畅聊卡策略。',
            targets
          }
        }
        const resolution = resolveChannelAccount({
          platform: 'boss',
          account: input.account,
          isWriteAction: input.enabled !== undefined,
          slots,
          statuses: views
        })
        if (!resolution.ok) {
          return {
            ok: false,
            action: input.action,
            code: resolution.code,
            message: resolution.message,
            targets: resolution.allAccounts ?? resolution.onlineAccounts
          }
        }
        const targetSlot = resolution.resolved
        const targetLabel = targetSlot.accountName || targetSlot.label
        const currentInspection = await coordinator.inspectBossSlotPaidSearchPolicy(targetSlot.slotKey)
        const currentQuota = coordinator.getStatus(targetSlot.slotKey).quotaSummary
        const hasVerifiedQuota = typeof currentQuota?.searchChatRemaining === 'number'
        const currentPolicyInfo = buildBossPaidSearchPolicyInfo({
          accountId: targetSlot.accountId,
          accountLabel: targetLabel,
          inspection: currentInspection,
          searchChatCardsRemaining: hasVerifiedQuota ? currentQuota!.searchChatRemaining! : null,
          communicationRemaining: currentQuota?.communicationRemaining ?? null,
          balanceStatus: hasVerifiedQuota ? 'verified' : 'unavailable',
          balanceVerifiedAt: hasVerifiedQuota ? currentQuota!.checkedAt : null
        })

        if (input.enabled === undefined) {
          return {
            ok: true,
            action: input.action,
            mode: 'status',
            accountId: targetSlot.accountId,
            accountLabel: targetLabel,
            message: currentPolicyInfo.actionCueZh,
            bossPaidSearchPolicy: currentPolicyInfo
          }
        }

        if (input.enabled === true) {
          const quote = input.userApprovalQuote?.trim() ?? ''
          if (input.confirmedByUser !== true || quote.length < 2) {
            return {
              ok: false,
              action: input.action,
              mode: 'preview',
              code: 'USER_CONFIRMATION_REQUIRED',
              accountId: targetSlot.accountId,
              accountLabel: targetLabel,
              message:
                '开启 BOSS 搜索畅聊卡授权必须获得 HR 主对话明确同意，并同时传入 confirmedByUser: true 与 userApprovalQuote（引用 HR 原话，至少 2 个字符）。',
              bossPaidSearchPolicy: currentPolicyInfo
            }
          }
        } else if (input.confirmedByUser !== true) {
          return {
            ok: false,
            action: input.action,
            mode: 'preview',
            code: 'USER_CONFIRMATION_REQUIRED',
            accountId: targetSlot.accountId,
            accountLabel: targetLabel,
            message: '关闭 BOSS 搜索畅聊卡授权需传入 confirmedByUser: true 确认。',
            bossPaidSearchPolicy: currentPolicyInfo
          }
        }

        const updateRes = await coordinator.configureBossSlotPaidSearchPolicy(targetSlot.slotKey, {
          enabled: input.enabled,
          userApprovalQuote: input.userApprovalQuote,
          reason: input.reason
        })
        await recordGovernanceAuditSafe({
          action: 'boss_paid_search_configured',
          targetId: targetSlot.slotKey,
          platform: 'boss',
          reason: input.enabled
            ? `enabled=user-target-unlimited${input.reason ? ` (${input.reason})` : ''}`
            : `disabled${input.reason ? ` (${input.reason})` : ''}`,
          ok: updateRes.ok,
          ...(!updateRes.ok && updateRes.code ? { error: updateRes.code } : {})
        })
        if (!updateRes.ok) {
          return {
            ok: false,
            action: input.action,
            code: updateRes.code ?? 'BOSS_PAID_SEARCH_CONFIG_FAILED',
            accountId: targetSlot.accountId,
            accountLabel: targetLabel,
            message: updateRes.message
          }
        }
        const refreshedInspection = await coordinator.inspectBossSlotPaidSearchPolicy(targetSlot.slotKey)
        const updatedPolicyInfo = buildBossPaidSearchPolicyInfo({
          accountId: targetSlot.accountId,
          accountLabel: targetLabel,
          inspection: refreshedInspection,
          searchChatCardsRemaining: hasVerifiedQuota ? currentQuota!.searchChatRemaining! : null,
          communicationRemaining: currentQuota?.communicationRemaining ?? null,
          balanceStatus: hasVerifiedQuota ? 'verified' : 'unavailable',
          balanceVerifiedAt: hasVerifiedQuota ? currentQuota!.checkedAt : null
        })
        return {
          ok: true,
          action: input.action,
          mode: 'executed',
          accountId: targetSlot.accountId,
          accountLabel: targetLabel,
          ...(typeof updateRes.revision === 'number' ? { revision: updateRes.revision } : {}),
          ...(updateRes.backupFile ? { backupFile: updateRes.backupFile } : {}),
          message: updateRes.message,
          bossPaidSearchPolicy: updatedPolicyInfo
        }
      }

      if (input.action === 'set_offline_job_archive_state') {
        if (input.platform !== 'boss' && input.platform !== 'zhilian') {
          return {
            ok: false,
            action: input.action,
            code: 'INVALID_ARGUMENT',
            message:
              'set_offline_job_archive_state 仅支持 boss 或 zhilian 平台（严格不触碰猎聘与 51job）。'
          }
        }
        if (!input.jobIds || input.jobIds.length === 0 || !input.archiveState) {
          return {
            ok: false,
            action: input.action,
            code: 'INVALID_ARGUMENT',
            message: '必须同时提供 jobIds（1~50 个岗位 ID）与 archiveState（asked_once / archived_muted / keep_following）。'
          }
        }
        const { slots, views } = await buildPlatformSlotViews(input.platform)
        if (slots.length > 1 && !input.account?.trim()) {
          return {
            ok: false,
            action: input.action,
            code: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
            message: `本机配置了多个 ${input.platform} 账号，请明确指定目标 account 后再更新停招老岗归档状态。`,
            targets: views.map((v) => ({
              platform: v.platform,
              accountId: v.accountId,
              label: v.accountName || v.label
            }))
          }
        }
        const resolution = resolveChannelAccount({
          platform: input.platform,
          account: input.account,
          isWriteAction: true,
          slots,
          statuses: views
        })
        if (!resolution.ok) {
          return {
            ok: false,
            action: input.action,
            code: resolution.code,
            message: resolution.message,
            targets: resolution.allAccounts ?? resolution.onlineAccounts
          }
        }
        const targetSlot = resolution.resolved
        const targetLabel = targetSlot.accountName || targetSlot.label
        if (
          (input.archiveState === 'archived_muted' || input.archiveState === 'keep_following') &&
          input.confirmedByUser !== true
        ) {
          return {
            ok: false,
            action: input.action,
            mode: 'preview',
            code: 'USER_CONFIRMATION_REQUIRED',
            accountId: targetSlot.accountId,
            accountLabel: targetLabel,
            message: `将 ${input.jobIds.length} 个已下线老岗位设为「${input.archiveState === 'archived_muted' ? '忽略归档静音' : '保留继续跟进'}」前必须获得 HR 明确确认（confirmedByUser: true）。`,
            targets: input.jobIds.map((jobId) => ({
              platform: input.platform,
              accountId: targetSlot.accountId,
              jobId,
              ...(input.jobTitle ? { jobTitle: input.jobTitle } : {}),
              archiveState: input.archiveState
            }))
          }
        }

        const updated = await inboxReconcileStore.setOfflineJobArchiveStates(
          input.platform,
          targetSlot.accountId,
          input.jobIds.map((jobId) => ({
            jobId,
            jobTitle: input.jobTitle,
            archiveState: input.archiveState!,
            confirmedByUser: input.confirmedByUser === true,
            reason: input.reason
          }))
        )
        await recordGovernanceAuditSafe({
          action: 'offline_job_archive_updated',
          targetId: `${input.platform}:${targetSlot.accountId}:${input.jobIds.slice(0, 3).join(',')}`,
          platform: input.platform,
          reason: `archiveState=${input.archiveState} count=${updated.length}${input.reason ? ` (${input.reason})` : ''}`,
          ok: true
        })
        return {
          ok: true,
          action: input.action,
          mode: 'executed',
          accountId: targetSlot.accountId,
          accountLabel: targetLabel,
          message:
            input.archiveState === 'archived_muted'
              ? `已将 ${updated.length} 个已下线老岗位归档静音，后续提醒与未决待办计数不再包含这些岗位。`
              : input.archiveState === 'keep_following'
                ? `已将 ${updated.length} 个已下线老岗位标记为继续跟进。`
                : `已记录 ${updated.length} 个已下线老岗位为已询问一次（asked_once）。`,
          processed: updated,
          counts: { updated: updated.length }
        }
      }

      if (input.action === 'settle_stale_inbox_backlog') {
        if (!input.platform || input.platform === 'beisen') {
          return { ok: false, action: input.action, code: 'INVALID_ARGUMENT', message: 'settle_stale_inbox_backlog 必须指定招聘平台（boss / zhilian / liepin / 51job）。' }
        }
        const { slots, views } = await buildPlatformSlotViews(input.platform)
        if (slots.length > 1 && !input.account?.trim()) {
          return {
            ok: false, action: input.action, code: 'ACCOUNT_DISAMBIGUATION_REQUIRED',
            message: `本机配置了多个 ${input.platform} 账号，请明确指定目标 account 后再静默清理存量旧消息。`,
            targets: views.map((v) => ({ platform: v.platform, accountId: v.accountId, label: v.accountName || v.label }))
          }
        }
        const resolution = resolveChannelAccount({ platform: input.platform, account: input.account, isWriteAction: true, slots, statuses: views })
        if (!resolution.ok) return { ok: false, action: input.action, code: resolution.code, message: resolution.message, targets: resolution.allAccounts ?? resolution.onlineAccounts }
        const targetSlot = resolution.resolved
        const targetLabel = targetSlot.accountName || targetSlot.label
        const offlineMap = await inboxReconcileStore.listOfflineJobStatesForSlot(input.platform, targetSlot.accountId)
        const offlineJobIds = new Set<string>([...offlineMap.values()].filter((r) => r.archiveState === 'archived_muted').map((r) => r.jobId))
        const settledRes = await executeStaleInboxBacklogSettlement(
          {
            reconcileStore: inboxReconcileStore,
            offlineJobIds,
            markReadSingle: input.syncPlatformRead
              ? async (thread) =>
                  (await runForResolvedAccount(
                    'recruit_channel_mark_read',
                    { platform: input.platform, account: targetSlot.accountId, uid: thread.uid, execute: true },
                    targetSlot,
                    () => cliRunner.channelMarkRead(input.platform as PlatformId, { input: { uid: thread.uid, candidateRef: thread.candidateRef ?? thread.uid }, execute: true })
                  )).result
              : undefined
          },
          {
            platform: input.platform, accountId: targetSlot.accountId, accountLabel: targetLabel,
            staleDays: input.staleDays, syncPlatformRead: input.syncPlatformRead,
            maxPlatformMarkRead: input.maxPlatformMarkRead, confirmedByUser: input.confirmedByUser, reason: input.reason
          }
        )
        if (settledRes.mode === 'executed' && settledRes.settledLocalCount > 0) {
          await recordGovernanceAuditSafe({
            action: 'stale_inbox_backlog_settled', targetId: `${input.platform}:${targetSlot.accountId}`,
            platform: input.platform, reason: `settled=${settledRes.settledLocalCount} syncRead=${settledRes.platformMarkReadSucceeded}/${settledRes.platformMarkReadAttempted}`, ok: true
          })
        }
        return { ...settledRes, action: input.action, accountId: targetSlot.accountId, accountLabel: targetLabel }
      }

      if (!roundHygieneSupervisor) {
        return {
          ok: false,
          action: input.action,
          code: 'HYGIENE_SUPERVISOR_UNAVAILABLE',
          message: '运行态运维管家尚未初始化。'
        }
      }
      if (input.action === 'overview') {
        const overview = await roundHygieneSupervisor.getOpsOverview({
          platform: input.platform,
          minStaleAgeMinutes: input.minAgeMinutes ?? 30
        })
        const enabledPlatforms = ALL_PLATFORMS_ORDER.filter(
          (p) => !configStore.isPlatformDisabledSync(p) && (!input.platform || input.platform === p)
        )
        const channelSummary: Array<Record<string, unknown>> = []
        const bossPaidSearchSummary: Array<Record<string, unknown>> = []
        const crossJobBacklogNotices: CrossJobBacklogNotice[] = []
        const neverReconciledSlots: NeverReconciledSlotSummary[] = []
        let slotsWithHold = 0
        let slotsWithStaleLock = 0
        const nowMs = Date.now()
        for (const plat of enabledPlatforms) {
          const { views } = await buildPlatformSlotViews(plat)
          for (const s of views) {
            const slotDir = coordinator.getSlotStateDir(s.slotKey)
            const slotWs = coordinator.getSlotWorkspaceDir(s.slotKey) ?? configStore.getHrWorkspace()
            if (plat === 'zhilian') {
              await autoHealZhilianFreeGreetFalseAlarmStop(slotDir, {
                platform: 'zhilian',
                workspaceDir: slotWs
              }).catch(() => undefined)
            }
            const [riskHold, lockInfo] = await Promise.all([
              inspectSlotRiskHold(slotDir, { platform: plat, workspaceDir: slotWs }).catch(() => ({
                hasActiveRiskHold: false
              })),
              inspectSlotLocksAndIntents(slotDir, {
                platform: plat,
                workspaceDir: slotWs,
                isPidAlive: coordinator.getIsPidAlive?.()
              }).catch(() => ({
                activePidLocks: [],
                staleLocks: []
              }))
            ])
            const hasHold = Boolean(s.hasHold || riskHold.hasActiveRiskHold)
            const staleLockCount = lockInfo.activePidLocks.length
            if (hasHold) slotsWithHold += 1
            if (staleLockCount > 0) slotsWithStaleLock += 1

            let bossPolicyRow: Record<string, unknown> | undefined
            if (plat === 'boss') {
              const insp = await coordinator
                .inspectBossSlotPaidSearchPolicy(s.slotKey)
                .catch(() => null)
              const st = coordinator.getStatus(s.slotKey)
              bossPolicyRow = {
                accountId: s.accountId,
                label: s.accountName || s.label,
                authorized: insp?.authorized ?? false,
                policyMode: insp?.policyMode ?? 'disabled',
                searchChatCardsRemaining: st.quotaSummary?.searchChatRemaining ?? null,
                communicationRemaining: st.quotaSummary?.communicationRemaining ?? null
              }
              bossPaidSearchSummary.push(bossPolicyRow)
            }

            if (plat === 'boss' || plat === 'zhilian') {
              const [slotMeta, slotThreads, offlineStates, onlineSnapshot] = await Promise.all([
                inboxReconcileStore.getSlotMeta(plat, s.accountId).catch(() => null),
                inboxReconcileStore.listThreadsForSlot(plat, s.accountId).catch(() => []),
                inboxReconcileStore
                  .listOfflineJobStatesForSlot(plat, s.accountId)
                  .catch(() => new Map()),
                jobPromptStore
                  .getSlotOnlineJobsSnapshot(plat, s.accountId, undefined, nowMs)
                  .catch(() => null)
              ])
              if (!slotMeta || slotMeta.lastReconcileAtMs === null) {
                neverReconciledSlots.push({
                  platform: plat,
                  accountId: s.accountId,
                  accountLabel: s.accountName || s.label
                })
              }
              const notice = computeCrossJobBacklogNotice({
                platform: plat,
                accountId: s.accountId,
                accountLabel: s.accountName || s.label,
                threads: slotThreads,
                onlineSnapshot,
                offlineJobStates: offlineStates,
                nowMs
              })
              if (notice?.hasNotice) {
                crossJobBacklogNotices.push(notice)
              }
            }

            channelSummary.push({
              platform: s.platform,
              accountId: s.accountId,
              label: s.label,
              aiCanExecute: s.aiCanExecute,
              blockedByHuman: s.blockedByHuman,
              hasHold,
              staleLockCount,
              ...(bossPolicyRow ? { bossPaidSearchPolicy: bossPolicyRow } : {})
            })
          }
        }
        const platformSlotsForGate: PlatformSlotHaltInput[] = channelSummary.map((c) => {
          const plat = c.platform as PlatformId
          const accId = String(c.accountId ?? 'default')
          const liveSt = coordinator.getStatus(plat, accId)
          return {
            platform: plat,
            slotId: accId,
            accountId: accId,
            label: typeof c.label === 'string' ? c.label : null,
            accountLabel: liveSt.accountLabel ?? null,
            accountName: liveSt.accountName ?? null,
            state: liveSt.state,
            aiCanExecute: Boolean(c.aiCanExecute),
            hasHold: Boolean(c.hasHold),
            interventionReason: liveSt.interventionReason ?? null,
            interventionCode: liveSt.interventionCode ?? null
          }
        })
        const gateVisibility = buildZpBlockedJobsSnapshotSync({
          jobPromptStore,
          disabledPlatforms: configStore.getDisabledPlatformsSync(),
          platformFilter: input.platform && input.platform !== 'beisen' ? input.platform : null,
          platformSlots: platformSlotsForGate,
          isPlatformMuted: (p, a) => deps.platformMuteStore?.isMutedSync(p, a) ?? false
        })
        return {
          ok: true,
          action: 'overview',
          ...overview,
          channelSummary,
          bossPaidSearchSummary,
          crossJobBacklogNotices,
          neverReconciledSlots,
          blockedJobsSummary: gateVisibility.summaryLine,
          blockedJobs: gateVisibility.blockedJobs,
          counts: {
            ...overview.counts,
            slotsWithHold,
            slotsWithStaleLock,
            blockedActiveJobs: gateVisibility.counts.total
          }
        }
      }

      if (input.action === 'pause_schedule' || input.action === 'resume_schedule') {
        if (!input.scheduleId) {
          return {
            ok: false,
            action: input.action,
            code: 'SCHEDULE_ID_REQUIRED',
            message: '暂停或恢复定时任务必须提供 scheduleId（可先调 overview 查询）。'
          }
        }
        const res = await roundHygieneSupervisor.toggleRecruitingSchedule({
          scheduleId: input.scheduleId,
          active: input.action === 'resume_schedule',
          reason: input.reason
        })
        return { action: input.action, ...res }
      }

      if (input.action === 'run_schedule_now') {
        if (!input.scheduleId) {
          return {
            ok: false,
            action: 'run_schedule_now',
            code: 'SCHEDULE_ID_REQUIRED',
            message: '立即执行定时任务必须提供 scheduleId。'
          }
        }
        const res = await roundHygieneSupervisor.runRecruitingScheduleNow({
          scheduleId: input.scheduleId,
          reason: input.reason
        })
        return { action: 'run_schedule_now', ...res }
      }

      // stop_ticket / close_ticket
      const res = await roundHygieneSupervisor.stopOrCloseRecruitingTickets({
        mode: input.action === 'close_ticket' ? 'close' : 'stop',
        ticketIds: input.ticketIds,
        staleBlockedOnly: input.staleBlockedOnly,
        minAgeMinutes: input.minAgeMinutes,
        confirmedByUser: input.confirmedByUser,
        reason: input.reason,
        onTicketClosed: (tid) => {
          blockerWatcher?.resolveAlertsByTicketId(tid)
        }
      })
      return { action: input.action, ...res }
    }
  }

  const effectiveLocalLedger =
    localLedgerAggregator ??
    new LocalLedgerAggregator({
      configStore,
      coordinator,
      talentPoolStore: talentPoolStore ?? new TalentPoolStore({ configStore }),
      jobPromptStore,
      inboxReconcileStore,
      zhilianExportQuotaStore
    })

  const localLedgerSummaryTool: RecruitingToolDefinition<
    z.infer<typeof localLedgerSummaryInputSchema>
  > = {
    name: LOCAL_LEDGER_SUMMARY_TOOL_NAME,
    description:
      '【@zp 专属 · 100% 离线 <100ms 零外网】聚合本地四平台 SQLite 账本、校准台档案、智联日安全配额（35 招呼 / 15 导出）与岗位画像，秒级输出今日/昨日/近7日/自定义日期（北京时间）分平台分账号分岗位招聘总账与确定性收班日报（shiftReportMarkdown），无需派单给子专员。外部钉钉会话与 @xs 严禁调用。',
    readOnly: true,
    inputSchema: localLedgerSummaryInputSchema,
    execute: async (input) => {
      assertChiefOfStaffAccess(
        LOCAL_LEDGER_SUMMARY_TOOL_NAME,
        input as unknown as Record<string, unknown>
      )
      return effectiveLocalLedger.summarizeLedger(input)
    }
  }

  const localCandidateLookupTool: RecruitingToolDefinition<
    z.infer<typeof localCandidateLookupInputSchema>
  > = {
    name: LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
    description:
      '【@zp 专属 · 100% 离线 <100ms 零外网】跨四平台本地 SQLite 账本与校准台秒查某位候选人历史触达记录（是否打过招呼、归属哪个平台哪个账号、有无已核验本人附件、人工校准判定与知遇推送状态），自动提示同名歧义且绝不误合并、绝不暴露本机文件路径。外部钉钉会话与 @xs 严禁调用。',
    readOnly: true,
    inputSchema: localCandidateLookupInputSchema,
    execute: async (input) => {
      assertChiefOfStaffAccess(
        LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
        input as unknown as Record<string, unknown>
      )
      if (!input.query && !input.uid) {
        return {
          ok: false,
          code: 'QUERY_OR_UID_REQUIRED',
          message: '请提供候选人姓名/关键词（query）或 UID（uid）。'
        }
      }
      return effectiveLocalLedger.lookupCandidate(input)
    }
  }

  const effectiveCalibrationManage =
    calibrationManageService ??
    new CalibrationManageService({
      talentPoolStore: talentPoolStore ?? new TalentPoolStore({ configStore }),
      captureBatchStore:
        captureBatchStore ??
        new CaptureBatchStore({
          configStore,
          talentPoolStore: talentPoolStore ?? new TalentPoolStore({ configStore })
        }),
      jobPromptStore,
      zhiyuPushService
    })

  const calibrationManageTool: RecruitingToolDefinition<
    z.infer<typeof calibrationManageInputSchema>
  > = {
    name: CALIBRATION_MANAGE_TOOL_NAME,
    description:
      '【@zp 专属】对话式校准台与自动推知遇治理：支持单人/批量标记候选人人工判定与备注（set_verdict，可选顺带写入站内沟通补证 communicationConfirmations 与 handoffProfile，自动同步桌面与手机端）、单调追加候选人站内沟通补充确认与交接画像（record_communication_confirmations，无需改判，必填候选人原话摘录、禁含手机号/邮箱/微信号）、岗位定稿与绑定知遇推荐岗/面试官及开关「收到本人原件自动推知遇」（configure_job_auto_push，严守水位线绝不补推历史旧附件）、查看与确认重试失败推送项（list_failed_pushes / retry_failed_push，硬拒退出码 4 未知态与人工不合适）、清理草稿岗位（cleanup_job_drafts）。写操作仅限 HR 本轮直接对话。',
    readOnly: false,
    inputSchema: calibrationManageInputSchema,
    execute: async (input) => {
      assertChiefOfStaffAccess(
        CALIBRATION_MANAGE_TOOL_NAME,
        input as unknown as Record<string, unknown>
      )
      return effectiveCalibrationManage.execute(input)
    }
  }

  const effectiveZhiyuQuery =
    zhiyuQueryService ??
    (zhiyuClient ? new ZhiyuQueryService({ zhiyuClient }) : null)

  const zhiyuQueryTool: RecruitingToolDefinition<z.infer<typeof zhiyuQueryInputSchema>> = {
    name: ZHIYU_QUERY_TOOL_NAME,
    description:
      '【@zp 专属 · 严格只读】使用当前 HR 本人知遇 OneID 设备码凭据直查知遇平台业务筛选进展与分析统计（overview / batches / batch_detail / results / reviewer_backlog「某面试官还有多少简历没筛」/ candidate_status / my_tasks / execution_stats / hrbp_stats）。绝不执行任何写入；非管理员查询全公司统计时自动优雅降级为本人可见批次。外部钉钉会话与 @xs 严禁调用。',
    readOnly: true,
    inputSchema: zhiyuQueryInputSchema,
    execute: async (input) => {
      assertChiefOfStaffAccess(ZHIYU_QUERY_TOOL_NAME, input as unknown as Record<string, unknown>)
      if (!effectiveZhiyuQuery) {
        return {
          ok: false,
          mode: input.mode,
          code: 'ZHIYU_CLIENT_NOT_CONFIGURED',
          message: '知遇客户端尚未初始化，无法查询知遇数据。'
        }
      }
      return effectiveZhiyuQuery.query(input)
    }
  }

  const effectiveBeisenPhone = deps.beisenMavensPhoneService ?? new BeisenMavensPhoneService()

  const assertBeisenPhoneAccess = (toolName: string, args: Record<string, unknown>): void => {
    const ambient = ambientInvokeToolOptions.getStore()
    const sessionId = ambient?.sessionId ?? null
    const resolvedBot = sessionId ? domainResolver?.resolveBotForSession(sessionId) ?? null : null
    const ticketOrigin = sessionId
      ? domainResolver?.inspectSessionTicketOrigin(sessionId) ?? null
      : null
    const callerDomain = sessionId
      ? domainResolver?.resolveSessionDomain(sessionId) ?? 'unknown'
      : 'unknown'
    const isDispatcherSession = Boolean(
      sessionId && domainResolver?.isDispatcherSession(sessionId)
    )
    const effectiveHandle =
      ambient?.callerBotHandle ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin?.botHandle ??
      null
    const decision = evaluateBeisenPhoneToolGuard({
      toolName,
      args,
      callerBotHandle: effectiveHandle,
      callerDomain,
      isDispatcherSession,
      isDingTalkHmSession: ambient?.isDingTalkHmSession === true,
      isAutomatedTurn: ambient?.isAutomatedTurn === true,
      automatedTurnSource:
        ambient?.automatedTurnSource ??
        (ticketOrigin?.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin?.isTicketSession === true,
      isScheduleOriginatedTicket: ticketOrigin?.isScheduleOriginated === true
    })
    if (!decision.allowed) {
      const err = new Error(decision.reason) as Error & { code?: string }
      err.code = decision.code
      throw err
    }
  }

  const beisenPhoneStatusTool: RecruitingToolDefinition = {
    name: BEISEN_PHONE_STATUS_TOOL_NAME,
    description:
      '【100% 只读 · 仅限 @beisen / @zp】校验北森个人登录态、AIIntelligent Quark 签名与 AIRecruiter 权限，并列出近期外呼相关会话与异步任务状态。',
    readOnly: true,
    inputSchema: z.object({
      maxTasks: z.number().int().min(1).max(20).optional()
    }),
    execute: async (input) => {
      assertBeisenPhoneAccess(BEISEN_PHONE_STATUS_TOOL_NAME, input as unknown as Record<string, unknown>)
      return effectiveBeisenPhone.getStatus(input as { maxTasks?: number })
    }
  }

  const beisenPhoneReadbackTool: RecruitingToolDefinition = {
    name: BEISEN_PHONE_READBACK_TOOL_NAME,
    description:
      '【只读优先 · 仅限 @beisen / @zp】回读北森 AI 电话外呼异步任务状态与通话摘要；优先命中 GetTaskHistoryV2 历史缓存（0 写入），仅当 CompletedUnread 且历史缺失时按 operationId 单次拉取 viewResultPrompt（绝不重拨）。',
    readOnly: false,
    inputSchema: z.object({
      taskId: z.string().trim().min(1),
      asyncTaskId: z.string().trim().min(1).optional(),
      operationId: z.string().trim().min(8).max(100).optional(),
      allowFetchResult: z.boolean().optional()
    }),
    execute: async (input) => {
      assertBeisenPhoneAccess(BEISEN_PHONE_READBACK_TOOL_NAME, input as unknown as Record<string, unknown>)
      return effectiveBeisenPhone.readback(
        input as {
          taskId: string
          asyncTaskId?: string
          operationId?: string
          allowFetchResult?: boolean
        }
      )
    }
  }

  const beisenPhoneCallTool: RecruitingToolDefinition = {
    name: BEISEN_PHONE_CALL_TOOL_NAME,
    description:
      '【两段式 HITL · 仅限 @beisen / @zp】受控发起或续传北森 Mavens AIRecruiter AI 电话外呼（自助约面外呼 / 求职意向外呼）。默认 action="preview"/execute=false 仅做只读预检与时段校验；真发起须 confirmedByUser=true + 5 分钟有效 confirmToken + 稳定 operationId；硬禁裸手机号、批量外呼、非 09:00–21:00 时段与定时自动发起。',
    readOnly: false,
    inputSchema: z.object({
      action: z.enum(['preview', 'execute', 'continue', 'cancel']).optional(),
      execute: z.boolean().optional(),
      scenario: z.enum(['self_reservation_call', 'intention_call']).optional(),
      applyId: z.string().trim().optional(),
      applyIds: z.array(z.string()).optional(),
      mobile: z.string().optional(),
      phone: z.string().optional(),
      candidateName: z.string().optional(),
      jobId: z.string().optional(),
      jobTitle: z.string().optional(),
      interviewerUserId: z.number().int().positive().optional(),
      interviewerName: z.string().optional(),
      interviewTypeName: z.string().optional(),
      interviewWayId: z.number().int().optional(),
      videoWay: z.number().int().optional(),
      durationMinutes: z.number().int().optional(),
      reservableTimes: z
        .array(z.object({ startTime: z.string(), endTime: z.string() }))
        .optional(),
      templateId: z.string().optional(),
      templateName: z.string().optional(),
      extraInstruction: z.string().optional(),
      skipLivePreflight: z.boolean().optional(),
      operationId: z.string().optional(),
      confirmToken: z.string().optional(),
      confirmedByUser: z.boolean().optional(),
      taskId: z.string().optional(),
      conversationId: z.string().optional(),
      continueToken: z.string().optional(),
      answers: z.array(z.object({ question: z.string(), answer: z.string() })).optional(),
      replyText: z.string().optional()
    }),
    execute: async (input) => {
      const raw = input as Record<string, unknown>
      assertBeisenPhoneAccess(BEISEN_PHONE_CALL_TOOL_NAME, raw)
      const explicitAction = typeof raw.action === 'string' ? raw.action : null
      const action =
        explicitAction ?? (raw.execute === true ? 'execute' : 'preview')
      if (action === 'preview') {
        return effectiveBeisenPhone.previewCall(raw)
      }
      if (action === 'execute') {
        return effectiveBeisenPhone.executeCall(raw)
      }
      if (action === 'continue') {
        return effectiveBeisenPhone.continueCall(raw)
      }
      return effectiveBeisenPhone.cancelCall(raw)
    }
  }

  const tools = [
    whoamiTool,
    jobsTool,
    quotaTool,
    recommendTool,
    searchTool,
    resumeTool,
    attachmentsTool,
    saveReviewTool,
    jobPromptGetTool,
    liepinCursorsTool,
    channelAccountsTool,
    accountBotProvisionTool,
    channelWhoamiTool,
    channelJobsTool,
    channelQuotaTool,
    channelRecommendTool,
    channelSearchTool,
    channelResumeTool,
    channelAttachmentsTool,
    channelCursorsTool,
    channelInboxTool,
    workbenchImportResumesTool,
    channelConversationsTool,
    channelHistoryTool,
    channelDownloadTool,
    channelRequestAttachmentTool,
    channelAcceptAttachmentTool,
    channelSendTool,
    channelGreetTool,
    channelMarkReadTool,
    channelClearDeadLockTool,
    channelHandoverControlTool,
    opsControlTool,
    localLedgerSummaryTool,
    localCandidateLookupTool,
    calibrationManageTool,
    zhiyuQueryTool,
    beisenPhoneStatusTool,
    beisenPhoneReadbackTool,
    beisenPhoneCallTool,
    zhiyuReviewersTool,
    zhiyuPushTool,
    calibrationListTool,
    calibrationGetTool
  ] as unknown as readonly RecruitingToolDefinition<unknown, unknown>[]

  const toolMap = new Map<string, RecruitingToolDefinition<unknown, unknown>>()
  for (const tool of tools) {
    toolMap.set(tool.name, tool)
  }

  return {
    tools,
    listTools: () =>
      tools.map((t) => ({
        name: t.name,
        description: t.description,
        readOnly: t.readOnly,
        inputSchema: t.inputSchema
      })),
    getTool: (name: string) => toolMap.get(name),
    invokeTool: async (
      name: string,
      rawArgs: Record<string, unknown> = {},
      options?: InvokeToolOptions
    ) => {
      const runInvocation = async () => {
        const tool = toolMap.get(name)
        if (!tool) {
          // Always run pre-execute guard first so forbidden write tools or shell injections return structured guard block!
          const decision = await evaluatePreExecuteGuard(name, rawArgs, coordinator, options)
          if (!decision.allowed) {
            throw new PreExecuteGuardBlockedError(decision)
          }
          const err = new Error(`UNKNOWN_RECRUITING_TOOL: ${name}`) as Error & { code?: string }
          err.code = 'UNKNOWN_RECRUITING_TOOL'
          throw err
        }
        const parsedArgs = tool.inputSchema.parse(rawArgs)
        return tool.execute(parsedArgs)
      }
      const runWithOptions = () =>
        ambientInvokeToolOptions.run(options ?? {}, () =>
          runWithPreExecuteGuardOptions(options, runInvocation)
        )
      const invoke = () => typeof cliRunner?.runWithAbortSignal === 'function'
        ? cliRunner.runWithAbortSignal(options?.signal, runWithOptions)
        : runWithOptions()
      return deps.turnIsolation && name.startsWith('recruit_channel_')
        ? deps.turnIsolation.run(options?.sessionId, options?.deliveryId, invoke)
        : invoke()
    }
  }
}

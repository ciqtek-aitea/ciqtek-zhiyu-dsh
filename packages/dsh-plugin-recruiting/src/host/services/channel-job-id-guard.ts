import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'
import type {
  CandidateDecision,
  JobContext,
  JobPromptRecord,
  PlatformId,
  ReviewCandidate,
  ReviewRoundFile
} from '../../shared/types.js'
import { inspectDuplicateJobPrompts } from './calibration-truth-gate.js'
import {
  CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
  evaluateCandidateGreetHardRedlines,
  type CandidateRedlineResumeInput,
  type HardRedlineViolation
} from './candidate-hard-redline.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { JobRotationStore } from './job-rotation-store.js'
import type { CliExecutionResult } from './node-cli-runner.js'
import type { RoundProgressTracker } from './round-progress-tracker.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export const INVALID_CHANNEL_JOB_ID_CODE = 'INVALID_CHANNEL_JOB_ID' as const

const SYNTHETIC_CALIBRATION_JOB_KEY_PREFIX_RE =
  /^(?:all|(?:liepin|boss|zhilian|51job)(?:@[^:\s]+)?|title|prompt|job[_-]?prompt|calibration|default|slot[-_]?\d+):/i

const SYNTHETIC_TITLE_SEGMENT_RE = /^[^:\s]+:title:/i

/**
 * Returns true when `rawJobId` is an internal Calibration Studio key (e.g. `all:title:*`,
 * `boss:*`, `zhilian@slot-2:*`, `liepin:*`, `51job:*`, `*:title:*`, `prompt:*`) rather than a
 * real recruiting platform job ID (`encryptJobId` / `jobNumber` / numeric platform ID).
 */
export function isSyntheticCalibrationJobKey(rawJobId: string | null | undefined): boolean {
  const clean = typeof rawJobId === 'string' ? rawJobId.trim() : ''
  if (!clean) return false
  return (
    SYNTHETIC_CALIBRATION_JOB_KEY_PREFIX_RE.test(clean) ||
    SYNTHETIC_TITLE_SEGMENT_RE.test(clean)
  )
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function readStr(obj: Record<string, unknown> | null, key: string): string | null {
  if (!obj) return null
  const v = obj[key]
  if (typeof v === 'string' && v.trim()) return v.trim()
  return null
}

export interface SyntheticChannelJobIdHit {
  invalidJobId: string
  field: string
}

/**
 * Inspects every channel-tool `jobId` carrier (top-level and nested `input`/`filters`/`candidate`/
 * `conversation`/`extraInput`/`targetJobIds`) and returns the first synthetic calibration key found.
 */
export function inspectChannelToolJobIdsForSyntheticKey(args: {
  jobId?: string | null
  encryptJobId?: string | null
  targetJobIds?: readonly string[] | null
  input?: Record<string, unknown> | null
  extraInput?: Record<string, unknown> | null
}): SyntheticChannelJobIdHit | null {
  const check = (val: string | null | undefined, field: string): SyntheticChannelJobIdHit | null => {
    if (typeof val === 'string' && isSyntheticCalibrationJobKey(val)) {
      return { invalidJobId: val.trim(), field }
    }
    return null
  }

  const directHit =
    check(args.jobId, 'jobId') ??
    check(args.encryptJobId, 'encryptJobId')
  if (directHit) return directHit

  if (Array.isArray(args.targetJobIds)) {
    for (let i = 0; i < args.targetJobIds.length; i += 1) {
      const hit = check(args.targetJobIds[i], `targetJobIds[${i}]`)
      if (hit) return hit
    }
  }

  const scanObj = (obj: Record<string, unknown> | null, prefix: string): SyntheticChannelJobIdHit | null => {
    if (!obj) return null
    for (const k of ['jobId', 'jobNumber', 'encryptJobId', 'positionId', 'job_id']) {
      const hit = check(readStr(obj, k), `${prefix}.${k}`)
      if (hit) return hit
    }
    const filters = asObj(obj.filters)
    if (filters) {
      for (const k of ['jobId', 'jobNumber', 'encryptJobId', 'positionId', 'job_id']) {
        const hit = check(readStr(filters, k), `${prefix}.filters.${k}`)
        if (hit) return hit
      }
    }
    const cand = asObj(obj.candidate)
    if (cand) {
      for (const k of ['jobId', 'jobNumber', 'encryptJobId', 'positionId', 'job_id']) {
        const hit = check(readStr(cand, k), `${prefix}.candidate.${k}`)
        if (hit) return hit
      }
    }
    const conv = asObj(obj.conversation)
    if (conv) {
      for (const k of ['jobId', 'jobNumber', 'encryptJobId', 'positionId', 'job_id']) {
        const hit = check(readStr(conv, k), `${prefix}.conversation.${k}`)
        if (hit) return hit
      }
    }
    return null
  }

  return scanObj(asObj(args.input), 'input') ?? scanObj(asObj(args.extraInput), 'extraInput')
}

export function buildInvalidChannelJobIdCliResult(
  platform: PlatformId,
  hit: SyntheticChannelJobIdHit,
  toolName: string
): CliExecutionResult<Record<string, unknown>> {
  const actionCueZh = `参数硬拦截（${INVALID_CHANNEL_JOB_ID_CODE}，0 网络外发）：入参 ${hit.field}="${hit.invalidJobId}" 是校准台内部画像键（jobKey），不是 ${platform} 平台真实在招职位 ID，严禁传入渠道工具以防制造 greet-unknown 或平台报错。请先调用 recruit_channel_jobs(platform="${platform}") 获取真实平台 jobId / encryptJobId / jobNumber 后再重试 ${toolName}。`
  return {
    ok: false,
    exitCode: 2,
    category: 'business_error',
    data: {
      ok: false,
      platform,
      code: INVALID_CHANNEL_JOB_ID_CODE,
      errorCode: INVALID_CHANNEL_JOB_ID_CODE,
      invalidJobId: hit.invalidJobId,
      field: hit.field,
      toolName,
      actionCueZh
    },
    errorCode: INVALID_CHANNEL_JOB_ID_CODE,
    errorMessage: actionCueZh,
    rawStdout: '',
    rawStderr: actionCueZh,
    signal: {
      exitCode: 2,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: INVALID_CHANNEL_JOB_ID_CODE,
      chineseReason: actionCueZh,
      remediation: `请调用 recruit_channel_jobs(platform="${platform}") 获取真实平台职位 jobId，严禁把校准台 jobKey（如 all:title:* / ${platform}:* / prompt:*）当作平台 jobId。`
    },
    durationMs: 0
  }
}

export function rejectIfSyntheticChannelJobId(
  platform: PlatformId,
  toolName: string,
  args: {
    jobId?: string | null
    encryptJobId?: string | null
    targetJobIds?: readonly string[] | null
    input?: Record<string, unknown> | null
    extraInput?: Record<string, unknown> | null
  }
): CliExecutionResult<Record<string, unknown>> | null {
  const hit = inspectChannelToolJobIdsForSyntheticKey(args)
  if (!hit) return null
  return buildInvalidChannelJobIdCliResult(platform, hit, toolName)
}

/**
 * Zero-network, strictly `(platform, accountId)`-scoped reverse lookup from a real platform `jobId`
 * to its authoritative jobTitle across JobPromptStore (`archivedJobs` + `linkedPlatformJobIds`),
 * JobRotationStore, RoundProgressTracker, TalentPoolStore, and (single-account only) CaptureBatchStore.
 * Fails closed (`null`) if `jobId` exclusively belongs to another account or maps ambiguously.
 */
export async function resolveAuthoritativeJobTitleForGate(params: {
  platform: PlatformId
  accountId?: string | null
  jobId: string
  jobPromptStore: JobPromptStore
  jobRotationStore?: JobRotationStore
  roundProgressTracker?: RoundProgressTracker
  captureBatchStore?: CaptureBatchStore
  talentPoolStore?: TalentPoolStore
  isMultiAccountPlatform?: boolean
}): Promise<string | null> {
  const cleanJobId = params.jobId.trim()
  if (!cleanJobId || isSyntheticCalibrationJobKey(cleanJobId)) return null
  const accScope =
    typeof params.accountId === 'string' && params.accountId.trim()
      ? params.accountId.trim()
      : DEFAULT_ACCOUNT_SLOT_ID

  // 1. JobPromptStore authoritative archivedJobs (incl. encryptJobId/aliasJobIds) & linkedPlatformJobIds
  const fromPromptStore = await params.jobPromptStore
    .resolveAuthoritativeJobTitleForId({
      platform: params.platform,
      accountId: accScope,
      jobId: cleanJobId
    })
    .catch(() => ({ jobTitle: null, aliasJobIds: [] as string[], ambiguous: false, ownedByOtherAccount: false }))
  if (fromPromptStore.ownedByOtherAccount || fromPromptStore.ambiguous) {
    return null
  }
  if (fromPromptStore.jobTitle) {
    return fromPromptStore.jobTitle
  }

  // 2. JobRotationStore persisted disk alias table (strictly per platform + accountId)
  const fromRotation = params.jobRotationStore?.lookupKnownJobMetaSync(
    params.platform,
    accScope,
    cleanJobId
  )
  if (fromRotation?.jobTitle?.trim()) {
    return fromRotation.jobTitle.trim()
  }

  // 3. RoundProgressTracker live session alias table (strictly per platform + accountId)
  const fromTracker = params.roundProgressTracker?.lookupKnownJobTitle(
    params.platform,
    accScope,
    cleanJobId
  )
  if (fromTracker?.trim()) {
    return fromTracker.trim()
  }

  // 4. TalentPoolStore local ledger/index (strictly scoped to platform + accountId, unambiguous title only)
  if (params.talentPoolStore) {
    const pool = await params.talentPoolStore
      .listTalentPool({
        platform: params.platform,
        accountId: accScope,
        foregroundOnly: false
      })
      .catch(() => null)
    if (pool && pool.items.length > 0) {
      const matchedTitles = new Map<string, string>()
      for (const item of pool.items) {
        if (item.latestJobKey?.trim() !== cleanJobId) continue
        const t = item.latestJobTitle?.trim()
        if (!t) continue
        const norm = t.replace(/\s+/g, ' ').toLowerCase()
        if (!matchedTitles.has(norm)) matchedTitles.set(norm, t)
      }
      if (matchedTitles.size === 1) {
        return [...matchedTitles.values()][0]!
      }
      if (matchedTitles.size > 1) {
        return null
      }
    }
  }

  // 5. CaptureBatchStore title cache (ONLY on single-account platforms since cache key lacks accountId)
  if (!params.isMultiAccountPlatform && params.captureBatchStore) {
    const fromBatch = params.captureBatchStore.lookupJobTitle(params.platform, cleanJobId)
    if (fromBatch?.trim()) {
      return fromBatch.trim()
    }
  }

  return null
}

/**
 * Resolves a unique, conflict-free Calibration Studio prompt for `recruit_round_save_review`
 * auto-backfill of `jobPromptKey` / `jobPromptVersion`.
 * Returns `null` when unmatched OR when duplicate conflicting prompts exist (never guesses!).
 */
export async function resolveUniqueSaveReviewAuditPrompt(params: {
  platform: PlatformId
  accountId?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  candidates?: ReadonlyArray<Pick<ReviewCandidate, 'jobKey' | 'jobTitle'>>
  jobPromptStore: JobPromptStore
  resolveJobTitleForId?: (jobId: string) => Promise<string | null>
}): Promise<JobPromptRecord | null> {
  const cleanKey = typeof params.jobKey === 'string' && params.jobKey.trim() ? params.jobKey.trim() : null
  const cleanTitle =
    typeof params.jobTitle === 'string' && params.jobTitle.trim() ? params.jobTitle.trim() : null

  const tryResolveSingle = async (
    jobId: string | null,
    jobTitle: string | null
  ): Promise<{ matched: JobPromptRecord | null; conflict: boolean }> => {
    let resolved = await params.jobPromptStore
      .resolveForJob({
        platform: params.platform,
        accountId: params.accountId,
        jobId,
        jobTitle
      })
      .catch(() => ({ hasPrompt: false, matched: null as JobPromptRecord | null }))

    let effectiveTitle = resolved.matched?.jobTitle ?? jobTitle
    if (!resolved.matched && jobId && params.resolveJobTitleForId) {
      const reversedTitle = await params.resolveJobTitleForId(jobId).catch(() => null)
      if (reversedTitle && reversedTitle.trim()) {
        effectiveTitle = reversedTitle.trim()
        resolved = await params.jobPromptStore
          .resolveForJob({
            platform: params.platform,
            accountId: params.accountId,
            jobId,
            jobTitle: effectiveTitle
          })
          .catch(() => ({ hasPrompt: false, matched: null as JobPromptRecord | null }))
        if (resolved.matched?.jobTitle) {
          effectiveTitle = resolved.matched.jobTitle
        }
      }
    }

    if (!resolved.hasPrompt || !resolved.matched) {
      return { matched: null, conflict: false }
    }

    const titleForDup = effectiveTitle || resolved.matched.jobTitle
    if (titleForDup) {
      const allForSlot = await params.jobPromptStore
        .list(params.platform, params.accountId ?? undefined)
        .catch(() => [] as JobPromptRecord[])
      const distinctTracks = await params.jobPromptStore
        .hasDistinctRecruitmentTracksForJob(params.platform, titleForDup)
        .catch(() => false)
      const dupCheck = inspectDuplicateJobPrompts({
        records: allForSlot,
        platform: params.platform,
        accountId: params.accountId,
        jobId: jobId ?? resolved.matched.jobId ?? null,
        jobTitle: titleForDup,
        hasDistinctRecruitmentTracks: distinctTracks
      })
      if (dupCheck.hasBlockingConflict) {
        return { matched: null, conflict: true }
      }
      return { matched: dupCheck.preferredRecord ?? resolved.matched, conflict: false }
    }

    return { matched: resolved.matched, conflict: false }
  }

  const primary = await tryResolveSingle(cleanKey, cleanTitle)
  if (primary.conflict) return null
  if (primary.matched) return primary.matched

  // Fallback: when round jobContext was generic/placeholder, check if all attributed candidates agree on ONE prompt
  if (params.candidates && params.candidates.length > 0) {
    const matchedByJobKey = new Map<string, JobPromptRecord>()
    for (const cand of params.candidates) {
      const cKey = typeof cand.jobKey === 'string' && cand.jobKey.trim() ? cand.jobKey.trim() : null
      const cTitle = typeof cand.jobTitle === 'string' && cand.jobTitle.trim() ? cand.jobTitle.trim() : null
      if (!cKey && !cTitle) continue
      const candRes = await tryResolveSingle(cKey, cTitle)
      if (candRes.conflict) return null
      if (candRes.matched) {
        matchedByJobKey.set(candRes.matched.jobKey, candRes.matched)
        if (matchedByJobKey.size > 1) return null
      }
    }
    if (matchedByJobKey.size === 1) {
      return [...matchedByJobKey.values()][0]!
    }
  }

  return null
}

export function buildAuditedSaveReviewJobContext(params: {
  baseJobContext: JobContext
  uniqueAuditPrompt: JobPromptRecord | null
  mergeMode: 'merge' | 'replace'
  existingRound: ReviewRoundFile | null
}): JobContext {
  const { baseJobContext, uniqueAuditPrompt, mergeMode, existingRound } = params
  if (uniqueAuditPrompt) {
    return {
      ...baseJobContext,
      jobPromptKey: uniqueAuditPrompt.jobKey,
      jobPromptVersion: Math.max(1, uniqueAuditPrompt.version ?? 1),
      jobPromptUpdatedAt: uniqueAuditPrompt.updatedAt,
      jobPromptCalibrationStatus:
        uniqueAuditPrompt.calibrationStatus ?? ('calibrating' as const)
    }
  }
  if (mergeMode !== 'replace' && existingRound?.jobContext) {
    return {
      ...baseJobContext,
      ...(existingRound.jobContext.jobPromptKey
        ? { jobPromptKey: existingRound.jobContext.jobPromptKey }
        : {}),
      ...(typeof existingRound.jobContext.jobPromptVersion === 'number'
        ? { jobPromptVersion: existingRound.jobContext.jobPromptVersion }
        : {}),
      ...(existingRound.jobContext.jobPromptUpdatedAt
        ? { jobPromptUpdatedAt: existingRound.jobContext.jobPromptUpdatedAt }
        : {}),
      ...(existingRound.jobContext.jobPromptCalibrationStatus
        ? { jobPromptCalibrationStatus: existingRound.jobContext.jobPromptCalibrationStatus }
        : {})
    }
  }
  return baseJobContext
}

export function resolveZhiyuPushAccountId(params: {
  platform: PlatformId
  explicitAccountId?: string | null
  explicitAccount?: string | null
  slots: ReadonlyArray<{ accountId: string; label?: string | null }>
  getAccountName?: (accountId: string) => string | null | undefined
  ambientBinding?: { platform: PlatformId; accountId: string } | null
}): string | undefined {
  const explicitId = params.explicitAccountId?.trim()
  if (explicitId) return explicitId
  if (params.explicitAccount) {
    const cleanAcc = params.explicitAccount.trim().toLowerCase()
    const matchedSlot = params.slots.find((slot) => {
      if (slot.accountId.toLowerCase() === cleanAcc) return true
      if (slot.label && slot.label.trim().toLowerCase() === cleanAcc) return true
      const accName = params.getAccountName?.(slot.accountId)
      return Boolean(accName && accName.trim().toLowerCase() === cleanAcc)
    })
    if (matchedSlot) return matchedSlot.accountId
  }
  if (params.ambientBinding && params.ambientBinding.platform === params.platform) {
    return params.ambientBinding.accountId
  }
  return undefined
}

export interface SaveReviewHardRedlineWarning {
  uid: string
  name: string
  decision: CandidateDecision
  score: number
  code: typeof CANDIDATE_HARD_REDLINE_VIOLATION_CODE
  violations: HardRedlineViolation[]
  message: string
}

/**
 * Evaluates hard redlines (age cap, excluded company, education floor, employed/student rules)
 * for candidates being saved via `recruit_round_save_review` so LLM & HR get an immediate,
 * deterministic redline warning even if the AI missed an explicit age/redline fact in the resume.
 */
export async function collectSaveReviewHardRedlineWarnings(params: {
  platform: PlatformId
  accountId?: string | null
  candidates: readonly ReviewCandidate[]
  matchedPrompt: JobPromptRecord | null
  talentPoolStore?: TalentPoolStore
  nowMs?: number
}): Promise<SaveReviewHardRedlineWarning[]> {
  if (!params.matchedPrompt || !params.matchedPrompt.prompt.trim()) {
    return []
  }
  const warnings: SaveReviewHardRedlineWarning[] = []
  for (const cand of params.candidates) {
    let resumeForCheck: CandidateRedlineResumeInput | null = null
    if (params.talentPoolStore) {
      const detail = await params.talentPoolStore
        .getTalentPoolCandidate(cand.uid, params.platform, params.accountId ?? cand.accountId ?? null)
        .catch(() => null)
      if (detail?.originalResume) {
        resumeForCheck = detail.originalResume
      }
    }
    const rawText = typeof cand.rawResumeText === 'string' ? cand.rawResumeText.trim() : ''
    if (!resumeForCheck && rawText) {
      resumeForCheck = {
        fullText: rawText,
        charCount: rawText.length
      }
    } else if (resumeForCheck && rawText && rawText.length > resumeForCheck.fullText.length) {
      resumeForCheck = {
        ...resumeForCheck,
        fullText: `${resumeForCheck.fullText}\n${rawText}`,
        charCount: resumeForCheck.fullText.length + rawText.length + 1
      }
    }
    if (!resumeForCheck) continue

    const evalRes = evaluateCandidateGreetHardRedlines({
      resume: resumeForCheck,
      jobPromptText: params.matchedPrompt.prompt,
      jobTitle: params.matchedPrompt.jobTitle,
      excludedCompanies: params.matchedPrompt.excludedCompanies ?? null,
      // Skip empty_shell_resume during save_review warnings; focus on substantive hard redlines
      hasVerifiedOriginalAttachment: true,
      nowMs: params.nowMs
    })
    if (!evalRes.allowed && evalRes.violations.length > 0) {
      const summary = evalRes.violations.map((v) => v.message).join(' ')
      warnings.push({
        uid: cand.uid,
        name: cand.name,
        decision: cand.decision,
        score: cand.score,
        code: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
        violations: evalRes.violations,
        message: `硬红线告警（${cand.name} / ${cand.uid}，当前评定 ${cand.decision}(${cand.score}分)）：${summary} 自动推知遇与主动打招呼已确定性拦截，请核实后调整为 reject 或跳过。`
      })
    }
  }
  return warnings
}

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  isMultiAccountPlatform,
  normalizeAccountId,
  resolveEffectiveAccountDisplayName
} from '../../shared/account-display.js'
import {
  buildJobPromptKeyShared,
  checkAccountlessSinglePlatformAmbiguity,
  isSinglePlatformIdShared,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope,
  validateCalibrationSampleAgainstScope
} from '../../shared/calibration-scope.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  formatPlatformDisabledMessage,
  normalizeDisabledPlatforms
} from '../../shared/channels.js'
import {
  calibrateJobPromptInputSchema,
  jobPromptPlatformSchema,
  mobileUpsertJobPromptInputSchema,
  rollbackJobPromptInputSchema
} from '../../shared/schemas.js'
import type {
  AvailableJobOption,
  CalibrationFeedbackItem,
  ConfiguredAccountsByPlatform,
  HumanCalibrationVerdict,
  JobCalibrationStatus,
  JobPromptCalibrateRequest,
  JobPromptLifecycleStatus,
  JobPromptPlatform,
  JobPromptRecord,
  JobPromptRevision,
  JobZhiyuConversionSummary,
  PlatformId,
  PlatformKeywordsMap,
  ReviewCandidate,
  ZhiyuRejectFeedbackSample
} from '../../shared/types.js'
import {
  assessJobPromptQuality,
  inspectDuplicateJobPrompts,
  type JobPromptQualityAssessment
} from './calibration-truth-gate.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import {
  buildConfiguredAccountsSnapshot,
  enrichJobPromptListWithAccounts
} from './configured-accounts-projector.js'
import type { ConfigStore } from './config-store.js'
import { JobPromptGeneratorError, type JobPromptGenerator } from './job-prompt-generator.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { ZhiyuFeedbackSyncService } from './zhiyu-feedback-sync-service.js'

const ORDERED_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
const MAX_FEEDBACK_ITEMS = 20

export interface MobileJobPromptHttpResponseLike {
  status: number
  headers: Record<string, string>
  body: unknown
}

export interface MobileJobPromptAutoPushReadOnly {
  enabled: boolean
  reviewerCount: number
  recommendedJobTitle: string | null
}

export interface MobileJobPromptDuplicateInfo {
  hasDuplicates: boolean
  hasBlockingConflict: boolean
  warningMessage: string | null
}

export interface MobileJobPromptFeedbackBreakdown {
  zhiyuReject: number
  falsePositive: number
  falseNegative: number
  aligned: number
}

export interface MobileJobPromptFeedbackSummary {
  totalCount: number
  selectedCount: number
  truncated: boolean
  breakdown: MobileJobPromptFeedbackBreakdown
  fullBreakdown: MobileJobPromptFeedbackBreakdown
  excludedUnattributedCount: number
  ambiguousMultiAccountBlocked: boolean
  items: CalibrationFeedbackItem[]
}

export interface MobileJobPromptEntry {
  entryKey: string
  jobKey: string
  jobTitle: string
  platform: JobPromptPlatform
  isScopedAccount: boolean
  accountId: string | null
  accountLabel: string | null
  accountName: string | null
  accountDisplayName: string | null
  jobId: string | null
  platforms: PlatformId[]
  platformStatus: Partial<Record<PlatformId, 'active' | 'offline' | 'linked'>>
  jobStatus: JobPromptLifecycleStatus
  hasPrompt: boolean
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string | null
  prompt: string
  platformKeywords: Partial<Record<PlatformId, string[]>>
  excludedCompanies: string[]
  revisions: JobPromptRevision[]
  autoPushReadOnly: MobileJobPromptAutoPushReadOnly | null
  quality: JobPromptQualityAssessment
  duplicateConflict: MobileJobPromptDuplicateInfo
  feedbackSummary: MobileJobPromptFeedbackSummary
}

export interface MobileJobPromptListSummary {
  totalCount: number
  activeCount: number
  needsAttentionCount: number
  missingCount: number
  incompleteCount: number
  conflictCount: number
}

export interface MobileJobPromptAuditInput {
  ts: string
  action: 'job_prompt_save' | 'job_prompt_finalize' | 'job_prompt_calibrate' | 'job_prompt_rollback'
  deviceId: string | null
  actorSub: string | null
  jobKey: string | null
  version: number | null
  resultCode: string
}

export interface MobileJobPromptsHandlerOptions {
  configStore: ConfigStore
  jobPromptStore: JobPromptStore
  captureBatchStore: CaptureBatchStore
  zhiyuFeedbackSyncService: ZhiyuFeedbackSyncService
  coordinator?: ChannelSessionCoordinator
  jobPromptGenerator?: JobPromptGenerator
  getMutationEpoch: () => number
  bumpMutationEpoch: () => void
  appendAudit: (entry: MobileJobPromptAuditInput) => Promise<void>
  mapErrorToResponse: (err: unknown) => MobileJobPromptHttpResponseLike
  parseJsonBody: (req: IncomingMessage, res: ServerResponse) => Promise<unknown | symbol>
  parseFailedSentinel: symbol
}

export interface MobileJobPromptsRequestContext {
  req: IncomingMessage
  res: ServerResponse
  method: string
  cleanPath: string
  query: Record<string, string | undefined>
  deviceId: string | null
  actorSub: string | null
}

function jsonOkLocal(body: unknown, status = 200): MobileJobPromptHttpResponseLike {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    },
    body
  }
}

function jsonErrorLocal(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): MobileJobPromptHttpResponseLike {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    },
    body: {
      ok: false,
      error: {
        code,
        message,
        ...extra
      }
    }
  }
}

function extractErrorCode(response: MobileJobPromptHttpResponseLike): string {
  const body = response.body as { error?: { code?: string }; code?: string } | null
  return body?.error?.code || body?.code || `HTTP_${response.status}`
}

function filterKeywordsByEnabledPlatforms(
  keywords: PlatformKeywordsMap | undefined,
  enabledSet: ReadonlySet<PlatformId>
): Partial<Record<PlatformId, string[]>> {
  const out: Partial<Record<PlatformId, string[]>> = {}
  if (!keywords) return out
  for (const p of ORDERED_PLATFORMS) {
    if (!enabledSet.has(p)) continue
    const list = keywords[p]
    if (Array.isArray(list) && list.length > 0) {
      out[p] = [...list]
    }
  }
  return out
}

function filterRevisionsByEnabledPlatforms(
  revisions: readonly JobPromptRevision[] | undefined,
  enabledSet: ReadonlySet<PlatformId>
): JobPromptRevision[] {
  if (!Array.isArray(revisions) || revisions.length === 0) return []
  return revisions.slice(0, 15).map((rev) => {
    const filteredKws = filterKeywordsByEnabledPlatforms(rev.platformKeywords, enabledSet)
    return {
      version: rev.version,
      prompt: rev.prompt,
      ...(Object.keys(filteredKws).length > 0 ? { platformKeywords: filteredKws } : {}),
      summary: rev.summary,
      feedbackCount: rev.feedbackCount ?? 0,
      createdAt: rev.createdAt
    }
  })
}

function extractComparableRealJobId(jobKey?: string | null, jobId?: string | null): string | null {
  const fromKey = parseCalibrationJobKey(jobKey)?.comparableRealJobId ?? null
  if (fromKey) return fromKey
  const clean = typeof jobId === 'string' ? jobId.trim() : ''
  if (!clean || clean.startsWith('title:')) return null
  return clean
}

function mergePlatformState(
  prev: 'active' | 'offline' | 'linked' | undefined,
  next: 'active' | 'offline' | 'linked'
): 'active' | 'offline' | 'linked' {
  if (prev === 'active' || next === 'active') return 'active'
  if (prev === 'offline' || next === 'offline') return 'offline'
  return 'linked'
}

function isCandidateJobTitleTrusted(
  c: Pick<ReviewCandidate, 'jobTitle' | 'jobTitleSource'>
): boolean {
  if (c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed') return false
  return normalizeCalibrationTitle(c.jobTitle).length > 0
}

function dedupeCandidatesForCalibration(candidates: readonly ReviewCandidate[]): ReviewCandidate[] {
  const unique = new Map<string, ReviewCandidate>()
  const isCalibrated = (c: ReviewCandidate): boolean =>
    Boolean(c.humanVerdict && c.humanVerdict !== 'unreviewed')
  const shouldReplace = (existing: ReviewCandidate, incoming: ReviewCandidate): boolean => {
    const exCal = isCalibrated(existing)
    const inCal = isCalibrated(incoming)
    if (exCal !== inCal) return inCal
    const exManual = resolveCalibrationNoteOrigin(existing) === 'hr_manual' ? 1 : 0
    const inManual = resolveCalibrationNoteOrigin(incoming) === 'hr_manual' ? 1 : 0
    if (exManual !== inManual) return inManual > exManual
    const exMs = existing.capturedAt ? Date.parse(existing.capturedAt) : 0
    const inMs = incoming.capturedAt ? Date.parse(incoming.capturedAt) : 0
    if (Number.isFinite(inMs) && Number.isFinite(exMs) && inMs !== exMs) {
      return inMs > exMs
    }
    return false
  }
  for (const cand of candidates) {
    const key = `${cand.platform ?? ''}:${normalizeAccountScopeId(cand.accountId)}:${cand.uid}`
    const existing = unique.get(key)
    if (!existing || shouldReplace(existing, cand)) {
      unique.set(key, cand)
    }
  }
  return [...unique.values()]
}

function computeFeedbackBreakdown(
  items: readonly CalibrationFeedbackItem[]
): MobileJobPromptFeedbackBreakdown {
  let zhiyuReject = 0
  let falsePositive = 0
  let falseNegative = 0
  let aligned = 0
  for (const fb of items) {
    if (fb.source === 'zhiyu_business_reject') zhiyuReject += 1
    else if (fb.humanVerdict === 'false_positive') falsePositive += 1
    else if (fb.humanVerdict === 'false_negative') falseNegative += 1
    else aligned += 1
  }
  return { zhiyuReject, falsePositive, falseNegative, aligned }
}

function buildFeedbackCompositeKey(item: {
  platform?: PlatformId | null
  accountId?: string | null
  uid: string
}): string {
  return `${item.platform ?? ''}:${normalizeAccountScopeId(item.accountId)}:${item.uid}`
}

function collectScopedFeedbackForEntry(params: {
  candidates: readonly ReviewCandidate[]
  precomputedDeduped?: readonly ReviewCandidate[]
  precomputedLocalByPlatformUid?: ReadonlyMap<string, readonly ReviewCandidate[]>
  zhiyuSummarySamples: readonly ZhiyuRejectFeedbackSample[]
  jobTitle: string
  jobKey: string
  platform: JobPromptPlatform
  accountId: string | null
  jobId: string | null
  disallowMultiAccountMerge: boolean
  enabledSet: ReadonlySet<PlatformId>
}): MobileJobPromptFeedbackSummary {
  const scopeRes = resolveTargetCalibrationScope({
    jobTitle: params.jobTitle,
    jobKey: params.jobKey,
    platform: params.platform,
    accountId: params.accountId,
    jobId: params.jobId
  })
  const emptyBreakdown: MobileJobPromptFeedbackBreakdown = {
    zhiyuReject: 0,
    falsePositive: 0,
    falseNegative: 0,
    aligned: 0
  }
  if (!scopeRes.ok) {
    return {
      totalCount: 0,
      selectedCount: 0,
      truncated: false,
      breakdown: emptyBreakdown,
      fullBreakdown: emptyBreakdown,
      excludedUnattributedCount: 0,
      ambiguousMultiAccountBlocked: false,
      items: []
    }
  }
  const scope = scopeRes.scope

  const dedupedAll =
    params.precomputedDeduped ??
    dedupeCandidatesForCalibration(
      params.candidates.filter((c) => !c.platform || params.enabledSet.has(c.platform))
    )
  const scopedMatched: ReviewCandidate[] = []
  for (const c of dedupedAll) {
    if (!isCandidateJobTitleTrusted(c)) continue
    if (
      !validateCalibrationSampleAgainstScope(
        {
          jobTitle: c.jobTitle,
          jobKey: c.jobKey,
          platform: c.platform,
          accountId: c.accountId
        },
        scope,
        params.jobKey
      ).ok
    ) {
      continue
    }
    scopedMatched.push(c)
  }

  const calibratedCandidates = scopedMatched.filter((c) =>
    Boolean(c.humanVerdict && c.humanVerdict !== 'unreviewed')
  )
  if (
    params.disallowMultiAccountMerge &&
    checkAccountlessSinglePlatformAmbiguity(calibratedCandidates, scope).ambiguous
  ) {
    return {
      totalCount: 0,
      selectedCount: 0,
      truncated: false,
      breakdown: emptyBreakdown,
      fullBreakdown: emptyBreakdown,
      excludedUnattributedCount: 0,
      ambiguousMultiAccountBlocked: true,
      items: []
    }
  }

  // Local lookup for unique attribution recovery on pre-aggregated Zhiyu reject samples
  let localByPlatformUid: ReadonlyMap<string, readonly ReviewCandidate[]>
  if (params.precomputedLocalByPlatformUid) {
    localByPlatformUid = params.precomputedLocalByPlatformUid
  } else {
    const built = new Map<string, ReviewCandidate[]>()
    for (const c of dedupedAll) {
      if (!c.platform || !c.uid) continue
      const key = `${c.platform}:${c.uid}`
      const arr = built.get(key)
      if (arr) arr.push(c)
      else built.set(key, [c])
    }
    localByPlatformUid = built
  }

  const businessItems: CalibrationFeedbackItem[] = []
  const seenKeys = new Set<string>()
  let excludedUnattributedCount = 0

  for (const sample of params.zhiyuSummarySamples) {
    if (!sample.uid) continue
    if (sample.platform && !params.enabledSet.has(sample.platform)) continue
    const localMatches = sample.platform
      ? (localByPlatformUid.get(`${sample.platform}:${sample.uid}`) ?? [])
      : []
    const uniqueLocal = localMatches.length === 1 ? localMatches[0]! : null

    const resolvedPlatform: PlatformId | undefined = sample.platform ?? uniqueLocal?.platform
    if (resolvedPlatform && !params.enabledSet.has(resolvedPlatform)) continue
    const resolvedAccountId: string | null =
      normalizeOptionalAccountId(sample.accountId) ??
      (uniqueLocal ? normalizeOptionalAccountId(uniqueLocal.accountId) : null)
    const resolvedJobTitle: string | undefined =
      sample.jobTitle?.trim() ||
      (uniqueLocal && isCandidateJobTitleTrusted(uniqueLocal)
        ? uniqueLocal.jobTitle!.trim()
        : undefined)
    const resolvedJobKey: string | null =
      sample.jobKey ?? (uniqueLocal ? (uniqueLocal.jobKey ?? null) : null)

    if (!resolvedJobTitle || normalizeCalibrationTitle(resolvedJobTitle) !== scope.normJobTitle) {
      if (!resolvedJobTitle) excludedUnattributedCount += 1
      continue
    }
    if (scope.platform && (!resolvedPlatform || resolvedPlatform !== scope.platform)) {
      if (!resolvedPlatform) excludedUnattributedCount += 1
      continue
    }
    if (scope.accountId) {
      if (!resolvedAccountId) {
        excludedUnattributedCount += 1
        continue
      }
      if (normalizeAccountScopeId(resolvedAccountId) !== scope.accountId) continue
    }
    if (
      !validateCalibrationSampleAgainstScope(
        {
          jobTitle: resolvedJobTitle,
          jobKey: resolvedJobKey,
          platform: resolvedPlatform,
          accountId: resolvedAccountId
        },
        scope,
        params.jobKey
      ).ok
    ) {
      continue
    }

    const dedupeKey = buildFeedbackCompositeKey({
      platform: resolvedPlatform ?? null,
      accountId: resolvedAccountId,
      uid: sample.uid
    })
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)

    businessItems.push({
      uid: sample.uid,
      name: sample.name,
      jobTitle: resolvedJobTitle,
      ...(resolvedJobKey !== null ? { jobKey: resolvedJobKey } : {}),
      ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
      ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
      currentTitle: sample.currentTitle,
      company: sample.company,
      experienceYears: sample.experienceYears,
      aiDecision: sample.aiDecision,
      humanVerdict: 'false_positive',
      calibrationNote: (sample.note || '').trim() || '知遇业务筛选标记不合适',
      noteOrigin: 'hr_manual',
      summarySnippet: sample.summarySnippet,
      source: 'zhiyu_business_reject',
      reviewerName: sample.reviewerName,
      zhiyuBatchId: sample.batchId
    })
  }

  for (const c of scopedMatched) {
    const snap = c.zhiyuScreening
    if (!snap || snap.aggregatedStatus !== 'reject') continue
    const dedupeKey = buildFeedbackCompositeKey({
      platform: c.platform ?? null,
      accountId: c.accountId ?? null,
      uid: c.uid
    })
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    const rejectReviewer =
      snap.reviewers.find((r) => r.status === 'reject' && r.note?.trim()) ??
      snap.reviewers.find((r) => r.status === 'reject') ??
      snap.reviewers[0]
    businessItems.push({
      uid: c.uid,
      name: c.name,
      ...(c.jobTitle?.trim() ? { jobTitle: c.jobTitle.trim() } : {}),
      ...(c.jobKey !== undefined ? { jobKey: c.jobKey } : {}),
      ...(c.platform ? { platform: c.platform } : {}),
      ...(c.accountId !== undefined ? { accountId: c.accountId } : {}),
      currentTitle: c.currentTitle,
      company: c.company,
      experienceYears: c.experienceYears,
      aiDecision: c.aiDecision ?? c.decision,
      humanVerdict: 'false_positive',
      calibrationNote:
        (rejectReviewer?.note ?? snap.primaryNote ?? '').trim() || '知遇业务筛选标记不合适',
      noteOrigin: 'hr_manual',
      summarySnippet: c.summary ? c.summary.slice(0, 240) : undefined,
      source: 'zhiyu_business_reject',
      reviewerName: rejectReviewer?.reviewerName ?? snap.primaryReviewerName ?? '业务面试官',
      zhiyuBatchId: snap.batchId
    })
  }

  const priority = (v: ReviewCandidate['humanVerdict']): number =>
    v === 'false_positive' ? 0 : v === 'false_negative' ? 1 : 2
  const sortedHr = [...calibratedCandidates].sort(
    (a, b) => priority(a.humanVerdict) - priority(b.humanVerdict)
  )

  const merged: CalibrationFeedbackItem[] = [...businessItems]
  for (const c of sortedHr) {
    const dedupeKey = buildFeedbackCompositeKey({
      platform: c.platform ?? null,
      accountId: c.accountId ?? null,
      uid: c.uid
    })
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    const noteOrigin = resolveCalibrationNoteOrigin(c)
    const cleanCalibrationNote = noteOrigin === 'hr_manual' ? (c.calibrationNote ?? '').trim() : ''
    const cleanDraftReason = (c.draftReason ?? '').trim()
    merged.push({
      uid: c.uid,
      name: c.name,
      ...(c.jobTitle?.trim() ? { jobTitle: c.jobTitle.trim() } : {}),
      ...(c.jobKey !== undefined ? { jobKey: c.jobKey } : {}),
      ...(c.platform ? { platform: c.platform } : {}),
      ...(c.accountId !== undefined ? { accountId: c.accountId } : {}),
      currentTitle: c.currentTitle,
      company: c.company,
      experienceYears: c.experienceYears,
      aiDecision: c.aiDecision ?? c.decision,
      humanVerdict: c.humanVerdict as Exclude<HumanCalibrationVerdict, 'unreviewed'>,
      calibrationNote: cleanCalibrationNote,
      noteOrigin,
      summarySnippet: c.summary ? c.summary.slice(0, 240) : undefined,
      ...(cleanDraftReason ? { aiReason: cleanDraftReason.slice(0, 240) } : {}),
      source: 'hr_calibration'
    })
  }

  const fullBreakdown = computeFeedbackBreakdown(merged)
  const sliced = merged.slice(0, MAX_FEEDBACK_ITEMS)
  const breakdown = computeFeedbackBreakdown(sliced)
  return {
    totalCount: merged.length,
    selectedCount: sliced.length,
    truncated: merged.length > sliced.length,
    breakdown,
    fullBreakdown,
    excludedUnattributedCount,
    ambiguousMultiAccountBlocked: false,
    items: sliced
  }
}

export type ResolveCalibrateStoredScopeResult =
  | {
      ok: true
      effectiveInput: JobPromptCalibrateRequest
      storedRecord: JobPromptRecord | null
    }
  | {
      ok: false
      status: number
      code: string
      message: string
    }

/**
 * Shared Fail-Closed authoritative storage lookup & attribution verification for
 * `POST /api/recruiting/job-prompts/calibrate` and `POST /recruiting-mobile/job-prompts/calibrate`
 * (Item #573 R4 P0-4). Never swallows store read errors and inherits authoritative `(platform, accountId)`.
 */
export async function resolveCalibrateInputWithStoredScope(
  jobPromptStore: Pick<JobPromptStore, 'list'>,
  parsed: JobPromptCalibrateRequest
): Promise<ResolveCalibrateStoredScopeResult> {
  let effectiveInput: JobPromptCalibrateRequest = parsed
  let storedRecord: JobPromptRecord | null = null
  const reqJobKey = parsed.jobKey?.trim()
  if (!reqJobKey) {
    return { ok: true, effectiveInput, storedRecord: null }
  }

  let storedItems: JobPromptRecord[]
  try {
    storedItems = await jobPromptStore.list()
  } catch {
    return {
      ok: false,
      status: 500,
      code: 'JOB_PROMPT_STORE_ERROR',
      message: '读取岗位画像存储失败，为防止绕过归属约束已拦截校准请求，请稍后重试。'
    }
  }

  let storedRec: JobPromptRecord | undefined = storedItems.find((it) => it.jobKey === reqJobKey)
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
          (it.jobId?.trim() && !it.jobId.trim().startsWith('title:') ? it.jobId.trim() : null)
        if (itRealId !== parsedReqKey.comparableRealJobId) return false
        if (parsedReqKey.platform && it.platform !== parsedReqKey.platform) return false
        if (parsed.platform && parsed.platform !== 'all' && it.platform !== parsed.platform) {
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
            return {
              ok: false,
              status: 400,
              code: 'FEEDBACK_JOB_MISMATCH',
              message: `目标岗位键「${reqJobKey}」命中多条已存画像，存在归属歧义，请使用完整岗位键后重试。`
            }
          }
        } else {
          const distinctScopes = new Set(
            realIdMatches.map(
              (it) =>
                `${it.platform}:${it.accountId?.trim() ? normalizeAccountId(it.accountId) : ''}`
            )
          )
          if (distinctScopes.size > 1) {
            return {
              ok: false,
              status: 400,
              code: 'FEEDBACK_JOB_MISMATCH',
              message: `目标岗位键「${reqJobKey}」同时命中多个平台或账号的已存画像，请指定完整岗位键或单一账号后重试。`
            }
          }
          storedRec = realIdMatches[0]
        }
      }
    }
  }

  if (storedRec) {
    storedRecord = storedRec
    const normStoredTitle = normalizeCalibrationTitle(storedRec.jobTitle)
    const normReqTitle = normalizeCalibrationTitle(parsed.jobTitle)
    if (normStoredTitle && normReqTitle && normStoredTitle !== normReqTitle) {
      return {
        ok: false,
        status: 400,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `目标岗位标识冲突：已存画像键「${reqJobKey}」对应岗位「${storedRec.jobTitle}」，与请求岗位「${parsed.jobTitle}」不一致，已拦截以防跨岗污染。`
      }
    }
    if (
      storedRec.platform !== 'all' &&
      parsed.platform &&
      parsed.platform !== 'all' &&
      parsed.platform !== storedRec.platform
    ) {
      return {
        ok: false,
        status: 400,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `目标岗位平台冲突：已存画像键「${reqJobKey}」属于「${storedRec.platform}」，与请求平台「${parsed.platform}」不一致，已拦截以防跨平台污染。`
      }
    }
    if (
      storedRec.platform !== 'all' &&
      storedRec.accountId?.trim() &&
      parsed.accountId?.trim() &&
      normalizeAccountId(storedRec.accountId) !== normalizeAccountId(parsed.accountId)
    ) {
      return {
        ok: false,
        status: 400,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `目标岗位账号冲突：已存画像键「${reqJobKey}」绑定账号「${storedRec.accountId}」，与请求账号「${parsed.accountId}」不一致，已拦截以防跨账号污染。`
      }
    }
    if (storedRec.platform !== 'all') {
      const inheritedPlatform =
        !parsed.platform || parsed.platform === 'all' ? storedRec.platform : parsed.platform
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

  return { ok: true, effectiveInput, storedRecord }
}

interface InternalEntryDraft {
  entryKey: string
  normTitle: string
  jobTitle: string
  masterRecord: JobPromptRecord | null
  legacyRecord: JobPromptRecord | null
  platformSet: Set<PlatformId>
  platformStatus: Partial<Record<PlatformId, 'active' | 'offline' | 'linked'>>
  scopedPlatform: PlatformId | null
  accountId: string | null
  accountLabel: string | null
  accountName: string | null
  accountDisplayName: string | null
  jobId: string | null
  jobStatus: JobPromptLifecycleStatus
}

function projectAutoPushReadOnly(
  record: JobPromptRecord | null
): MobileJobPromptAutoPushReadOnly | null {
  if (!record) return null
  if (record.calibrationStatus !== 'calibrated') return null
  const cfg = record.autoPushConfig
  if (!cfg?.enabled || !Array.isArray(cfg.reviewerIds) || cfg.reviewerIds.length === 0) {
    return null
  }
  return {
    enabled: true,
    reviewerCount: cfg.reviewerIds.length,
    recommendedJobTitle: cfg.recommendedJobTitle?.trim() || null
  }
}

function buildTenantInfo(configStore: ConfigStore): {
  isExternalTenant: boolean
  brandName: string
  enableBeisen: boolean
} {
  return {
    isExternalTenant: configStore.isExternalTenantSync(),
    brandName: configStore.getTenantBrandNameSync(),
    enableBeisen: configStore.getEnableBeisenSync()
  }
}

export interface MobileJobPromptsBridgeAdapter {
  configStore: ConfigStore
  jobPromptStore: JobPromptStore
  captureBatchStore: CaptureBatchStore
  zhiyuFeedbackSyncService: ZhiyuFeedbackSyncService
  coordinator?: ChannelSessionCoordinator
  jobPromptGenerator?: JobPromptGenerator
  getMutationEpoch: () => number
  bumpMutationEpoch: () => void
  appendRawAudit: (entry: {
    ts: string
    action: MobileJobPromptAuditInput['action']
    deviceId: string | null
    actorSub: string | null
    uid: null
    roundId: null
    resultCode: string
    batchId: null
    jobKey: string | null
    version: number | null
  }) => Promise<void>
  mapErrorToResponse: (err: unknown) => MobileJobPromptHttpResponseLike
  parseJsonBody: (req: IncomingMessage, res: ServerResponse) => Promise<unknown | symbol>
  parseFailedSentinel: symbol
}

export function createMobileJobPromptsHandler(
  adapter: MobileJobPromptsBridgeAdapter
): MobileJobPromptsHandler {
  return new MobileJobPromptsHandler({
    configStore: adapter.configStore,
    jobPromptStore: adapter.jobPromptStore,
    captureBatchStore: adapter.captureBatchStore,
    zhiyuFeedbackSyncService: adapter.zhiyuFeedbackSyncService,
    coordinator: adapter.coordinator,
    jobPromptGenerator: adapter.jobPromptGenerator,
    getMutationEpoch: adapter.getMutationEpoch,
    bumpMutationEpoch: adapter.bumpMutationEpoch,
    appendAudit: (e) =>
      adapter.appendRawAudit({ ...e, uid: null, roundId: null, batchId: null }),
    mapErrorToResponse: adapter.mapErrorToResponse,
    parseJsonBody: adapter.parseJsonBody,
    parseFailedSentinel: adapter.parseFailedSentinel
  })
}

export class MobileJobPromptsHandler {
  private readonly opts: MobileJobPromptsHandlerOptions
  private readonly inFlightListByKey = new Map<string, Promise<MobileJobPromptHttpResponseLike>>()

  constructor(opts: MobileJobPromptsHandlerOptions) {
    this.opts = opts
  }

  /**
   * Handles mobile job-prompts routes. Returns `null` when the path/method is outside the
   * strict 4-route whitelist (so the bridge responds with 404 ROUTE_NOT_FOUND).
   */
  async handle(ctx: MobileJobPromptsRequestContext): Promise<MobileJobPromptHttpResponseLike | null> {
    const { method, cleanPath } = ctx

    // 1. GET /recruiting-mobile/job-prompts
    if (method === 'GET' && cleanPath === '/recruiting-mobile/job-prompts') {
      return this.handleList(ctx.query)
    }

    // 2. POST /recruiting-mobile/job-prompts/calibrate (HITL preview only; NEVER writes disk)
    if (method === 'POST' && cleanPath === '/recruiting-mobile/job-prompts/calibrate') {
      return this.handleCalibrate(ctx)
    }

    // 3. POST /recruiting-mobile/job-prompts/:jobKey/rollback
    const rollbackMatch = /^\/recruiting-mobile\/job-prompts\/([^/]+)\/rollback$/.exec(cleanPath)
    if (method === 'POST' && rollbackMatch) {
      const jobKey = decodeURIComponent(rollbackMatch[1]!)
      return this.handleRollback(ctx, jobKey)
    }

    // 4. PUT /recruiting-mobile/job-prompts/:jobKey
    const putMatch = /^\/recruiting-mobile\/job-prompts\/([^/]+)$/.exec(cleanPath)
    if (method === 'PUT' && putMatch) {
      const jobKey = decodeURIComponent(putMatch[1]!)
      // Guard reserved action segments against accidental PUT collisions
      if (
        jobKey === 'calibrate' ||
        jobKey === 'sync-jobs' ||
        jobKey === 'bind-from-history' ||
        jobKey === 'generate'
      ) {
        return null
      }
      return this.handleUpsert(ctx, jobKey)
    }

    // Strict whitelist: DELETE, sync-jobs, bind-from-history, generate, etc. -> 404
    return null
  }

  private async handleList(
    query: Record<string, string | undefined>
  ): Promise<MobileJobPromptHttpResponseLike> {
    const platform: JobPromptPlatform | undefined = query.platform
      ? jobPromptPlatformSchema.parse(query.platform)
      : undefined
    const accountId = query.accountId?.trim() || undefined
    const mode = query.mode?.trim().toLowerCase() === 'summary' ? 'summary' : 'full'
    const targetJobKey = query.jobKey?.trim() || undefined
    const targetEntryKey = query.entryKey?.trim() || undefined

    const disabledPlatforms = normalizeDisabledPlatforms(
      this.opts.configStore.getDisabledPlatformsSync()
    )
    if (platform && platform !== 'all' && disabledPlatforms.includes(platform)) {
      return jsonErrorLocal(
        403,
        PLATFORM_DISABLED_ON_DEVICE_CODE,
        formatPlatformDisabledMessage(platform)
      )
    }

    const canonicalQueryKey = `platform=${platform ?? ''}&accountId=${accountId ?? ''}&mode=${mode}&jobKey=${targetJobKey ?? ''}&entryKey=${targetEntryKey ?? ''}`
    const inflightKey = `${this.opts.getMutationEpoch()}::${canonicalQueryKey}`
    let pending = this.inFlightListByKey.get(inflightKey)
    if (!pending) {
      pending = this.computeListResponse(platform, accountId, {
        summaryMode: mode === 'summary',
        targetJobKey,
        targetEntryKey
      }).finally(() => {
        if (this.inFlightListByKey.get(inflightKey) === pending) {
          this.inFlightListByKey.delete(inflightKey)
        }
      })
      this.inFlightListByKey.set(inflightKey, pending)
    }
    return pending
  }

  private projectSummaryEntry(entry: MobileJobPromptEntry): Record<string, unknown> {
    return {
      entryKey: entry.entryKey,
      jobKey: entry.jobKey,
      jobTitle: entry.jobTitle,
      platform: entry.platform,
      ...(entry.isScopedAccount ? { isScopedAccount: true } : {}),
      ...(entry.accountId ? { accountId: entry.accountId } : {}),
      ...(entry.accountDisplayName ? { accountDisplayName: entry.accountDisplayName } : {}),
      ...(entry.jobId ? { jobId: entry.jobId } : {}),
      ...(entry.platforms.length > 0 ? { platforms: entry.platforms } : {}),
      ...(Object.keys(entry.platformStatus).length > 0
        ? { platformStatus: entry.platformStatus }
        : {}),
      jobStatus: entry.jobStatus,
      hasPrompt: entry.hasPrompt,
      calibrationStatus: entry.calibrationStatus,
      version: entry.version,
      ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
      ...(entry.autoPushReadOnly ? { autoPushReadOnly: entry.autoPushReadOnly } : {}),
      quality: {
        isComplete: entry.quality.isComplete,
        effectiveCharCount: entry.quality.effectiveCharCount,
        hasCoreRequirements: entry.quality.hasCoreRequirements,
        hasExclusionCriteria: entry.quality.hasExclusionCriteria
      },
      ...(entry.duplicateConflict.hasDuplicates || entry.duplicateConflict.hasBlockingConflict
        ? { duplicateConflict: entry.duplicateConflict }
        : {}),
      ...(entry.feedbackSummary.totalCount > 0 || entry.feedbackSummary.ambiguousMultiAccountBlocked
        ? {
            feedbackSummary: {
              totalCount: entry.feedbackSummary.totalCount,
              selectedCount: entry.feedbackSummary.selectedCount,
              ...(entry.feedbackSummary.truncated ? { truncated: true } : {}),
              ...(entry.feedbackSummary.ambiguousMultiAccountBlocked
                ? { ambiguousMultiAccountBlocked: true }
                : {}),
              breakdown: entry.feedbackSummary.breakdown
            }
          }
        : {}),
      summaryOnly: true
    }
  }

  private async computeListResponse(
    platform?: JobPromptPlatform,
    accountId?: string,
    options?: {
      summaryMode?: boolean
      targetJobKey?: string
      targetEntryKey?: string
    }
  ): Promise<MobileJobPromptHttpResponseLike> {
    const disabledPlatforms = normalizeDisabledPlatforms(
      this.opts.configStore.getDisabledPlatformsSync()
    )
    const enabledPlatforms = this.opts.configStore.getEnabledPlatformsSync()
    const enabledSet = new Set<PlatformId>(enabledPlatforms)
    const disabledSet = new Set<PlatformId>(disabledPlatforms)

    // Never pass talentPoolStore when includeUnconfiguredOffline=false to prevent 6MB index.json read amplification
    const [rawItems, rawAvailable, rawBatches, zhiyuSummaries, configuredAccounts] =
      await Promise.all([
        this.opts.jobPromptStore.list(platform, accountId),
        this.opts.jobPromptStore.listAvailableJobs({
          platform,
          accountId,
          includeUnconfiguredOffline: false,
          disabledPlatforms
        }),
        this.opts.captureBatchStore.listCaptureBatches(),
        this.opts.zhiyuFeedbackSyncService.buildJobConversionSummaries({}).catch(
          () => [] as JobZhiyuConversionSummary[]
        ),
        buildConfiguredAccountsSnapshot({
          configStore: this.opts.configStore,
          coordinator: this.opts.coordinator
        })
      ])

    const filteredItems = rawItems.filter(
      (i) => i.platform === 'all' || !disabledSet.has(i.platform)
    )
    const filteredAvailable = rawAvailable.filter(
      (o) => o.platform === 'all' || !disabledSet.has(o.platform)
    )

    const enrichedPayload = enrichJobPromptListWithAccounts(
      {
        items: filteredItems,
        availableJobs: filteredAvailable,
        matched: null,
        hasPrompt: false
      },
      configuredAccounts
    )

    const enrichedBatches = await this.opts.zhiyuFeedbackSyncService.enrichCaptureBatches(rawBatches)
    const allCandidates: ReviewCandidate[] = []
    for (const batch of enrichedBatches.batches) {
      if (disabledSet.has(batch.platform)) continue
      for (const cand of batch.candidates) {
        allCandidates.push({
          ...cand,
          platform: cand.platform ?? batch.platform,
          accountId: cand.accountId ?? batch.accountId ?? null
        })
      }
    }

    const zhiyuSamplesByNormTitle = new Map<string, ZhiyuRejectFeedbackSample[]>()
    for (const s of zhiyuSummaries) {
      const norm = normalizeCalibrationTitle(s.jobTitle)
      if (!norm) continue
      const existing = zhiyuSamplesByNormTitle.get(norm)
      if (existing) existing.push(...s.rejectFeedbackSamples)
      else zhiyuSamplesByNormTitle.set(norm, [...s.rejectFeedbackSamples])
    }

    const entries = this.projectEntries({
      items: enrichedPayload.items,
      availableJobs: enrichedPayload.availableJobs,
      configuredAccounts,
      allCandidates,
      zhiyuSamplesByNormTitle,
      enabledPlatforms,
      enabledSet,
      targetJobKey: options?.targetJobKey,
      targetEntryKey: options?.targetEntryKey
    })

    let activeCount = 0
    let missingCount = 0
    let incompleteCount = 0
    let conflictCount = 0
    let needsAttentionCount = 0
    for (const entry of entries) {
      const isOffline = entry.jobStatus === 'offline'
      if (!isOffline) {
        activeCount += 1
        const missing = !entry.hasPrompt
        const incomplete = entry.hasPrompt && !entry.quality.isComplete
        const conflict = entry.duplicateConflict.hasBlockingConflict
        if (missing) missingCount += 1
        if (incomplete) incompleteCount += 1
        if (conflict) conflictCount += 1
        if (missing || incomplete || conflict) needsAttentionCount += 1
      }
    }

    const summary: MobileJobPromptListSummary = {
      totalCount: entries.length,
      activeCount,
      needsAttentionCount,
      missingCount,
      incompleteCount,
      conflictCount
    }

    const isSummaryMode = Boolean(options?.summaryMode)
    const serializedEntries = isSummaryMode
      ? entries.map((e) => this.projectSummaryEntry(e))
      : entries

    return jsonOkLocal({
      ok: true,
      data: {
        ...(isSummaryMode ? { mode: 'summary' } : {}),
        syncedAt: new Date().toISOString(),
        disabledPlatforms,
        enabledPlatforms,
        tenant: buildTenantInfo(this.opts.configStore),
        configuredAccounts,
        summary,
        entries: serializedEntries
      }
    })
  }

  private projectEntries(params: {
    items: readonly JobPromptRecord[]
    availableJobs: readonly AvailableJobOption[]
    configuredAccounts: ConfiguredAccountsByPlatform
    allCandidates: readonly ReviewCandidate[]
    zhiyuSamplesByNormTitle: ReadonlyMap<string, readonly ZhiyuRejectFeedbackSample[]>
    enabledPlatforms: readonly PlatformId[]
    enabledSet: ReadonlySet<PlatformId>
    targetJobKey?: string
    targetEntryKey?: string
  }): MobileJobPromptEntry[] {
    const { items, availableJobs, configuredAccounts, enabledPlatforms, enabledSet } = params

    // 1. Detect multi-account platforms (Plan A)
    const accountsByPlatform = new Map<PlatformId, Set<string>>()
    const multiAccountPlatforms = new Set<PlatformId>()
    const trackPlatformAccount = (platform: JobPromptPlatform, accountId?: string | null) => {
      if (!isSinglePlatformIdShared(platform)) return
      const acc = normalizeAccountScopeId(accountId)
      let set = accountsByPlatform.get(platform)
      if (!set) {
        set = new Set<string>()
        accountsByPlatform.set(platform, set)
      }
      set.add(acc)
      if (acc !== DEFAULT_ACCOUNT_SLOT_ID || set.size > 1) {
        multiAccountPlatforms.add(platform)
      }
    }
    for (const item of items) trackPlatformAccount(item.platform, item.accountId)
    for (const opt of availableJobs) trackPlatformAccount(opt.platform, opt.accountId)
    for (const p of enabledPlatforms) {
      if (isMultiAccountPlatform(p, configuredAccounts, accountsByPlatform.get(p))) {
        multiAccountPlatforms.add(p)
      }
    }

    // 2. Detect same-(platform, accountId, normTitle) groups with >= 2 distinct non-offline real jobIds
    const savedRealIdsByScopeTitle = new Map<string, Set<string>>()
    const allRealIdsByScopeTitle = new Map<string, Set<string>>()
    const activeRealIdsByScopeTitle = new Map<string, Set<string>>()
    const unpromptedLiveRealIdsByScopeTitle = new Map<string, Set<string>>()
    const addRealId = (target: Map<string, Set<string>>, scopeKey: string, realId: string) => {
      let set = target.get(scopeKey)
      if (!set) {
        set = new Set<string>()
        target.set(scopeKey, set)
      }
      set.add(realId)
    }

    for (const item of items) {
      if (!isSinglePlatformIdShared(item.platform) || item.jobStatus === 'offline') continue
      const norm = normalizeCalibrationTitle(item.jobTitle)
      const realId = extractComparableRealJobId(item.jobKey, item.jobId)
      if (!norm || !realId) continue
      const scopeKey = `${item.platform}@${normalizeAccountScopeId(item.accountId)}::${norm}`
      addRealId(savedRealIdsByScopeTitle, scopeKey, realId)
      addRealId(allRealIdsByScopeTitle, scopeKey, realId)
      if (item.jobStatus === 'active') addRealId(activeRealIdsByScopeTitle, scopeKey, realId)
    }
    for (const opt of availableJobs) {
      if (!isSinglePlatformIdShared(opt.platform) || opt.jobStatus === 'offline') continue
      const norm = normalizeCalibrationTitle(opt.jobTitle)
      const realId = extractComparableRealJobId(opt.jobKey, opt.jobId)
      if (!norm || !realId) continue
      const scopeKey = `${opt.platform}@${normalizeAccountScopeId(opt.accountId)}::${norm}`
      addRealId(allRealIdsByScopeTitle, scopeKey, realId)
      if (
        opt.jobStatus === 'active' ||
        opt.source === 'live_liepin' ||
        opt.source === 'live_platform'
      ) {
        addRealId(activeRealIdsByScopeTitle, scopeKey, realId)
      }
      if (!opt.hasPrompt) addRealId(unpromptedLiveRealIdsByScopeTitle, scopeKey, realId)
    }

    const splitRealIdScopes = new Set<string>()
    for (const [scopeKey, idSet] of allRealIdsByScopeTitle.entries()) {
      if (idSet.size <= 1) continue
      const plat = scopeKey.split('@')[0] as PlatformId
      const savedIds = savedRealIdsByScopeTitle.get(scopeKey)
      const unpromptedIds = unpromptedLiveRealIdsByScopeTitle.get(scopeKey)
      if (
        multiAccountPlatforms.has(plat) ||
        (savedIds && savedIds.size > 1) ||
        (unpromptedIds && unpromptedIds.size > 0)
      ) {
        splitRealIdScopes.add(scopeKey)
      }
    }

    const draftMap = new Map<string, InternalEntryDraft>()
    const ensureDraft = (
      jobTitle: string,
      scope?: {
        platform: PlatformId
        accountId: string
        accountLabel?: string | null
        accountName?: string | null
        accountDisplayName?: string | null
        jobId?: string | null
        realJobId?: string | null
        forceSplitByRealId?: boolean
      }
    ): InternalEntryDraft | null => {
      const clean = jobTitle.trim()
      if (!clean) return null
      const norm = normalizeCalibrationTitle(clean)
      const baseScopedKey = scope ? `${scope.platform}@${scope.accountId}::${norm}` : norm
      const splitByRealId = Boolean(
        scope &&
          scope.realJobId &&
          (scope.forceSplitByRealId || splitRealIdScopes.has(baseScopedKey))
      )
      const entryKey = splitByRealId ? `${baseScopedKey}#${scope!.realJobId}` : baseScopedKey
      let entry = draftMap.get(entryKey)
      if (!entry) {
        entry = {
          entryKey,
          normTitle: norm,
          jobTitle: clean,
          masterRecord: null,
          legacyRecord: null,
          platformSet: new Set<PlatformId>(),
          platformStatus: {},
          scopedPlatform: scope?.platform ?? null,
          accountId: scope?.accountId ?? null,
          accountLabel: scope?.accountLabel ?? null,
          accountName: scope?.accountName ?? null,
          accountDisplayName: scope?.accountDisplayName ?? null,
          jobId: scope ? (scope.realJobId ?? scope.jobId ?? null) : null,
          jobStatus: 'unknown'
        }
        draftMap.set(entryKey, entry)
      } else if (scope) {
        if (!entry.accountLabel && scope.accountLabel) entry.accountLabel = scope.accountLabel
        if (!entry.accountName && scope.accountName) entry.accountName = scope.accountName
        if (!entry.accountDisplayName && scope.accountDisplayName) {
          entry.accountDisplayName = scope.accountDisplayName
        }
        if (!entry.jobId && (scope.realJobId ?? scope.jobId)) {
          entry.jobId = scope.realJobId ?? scope.jobId ?? null
        }
      }
      return entry
    }

    const computeIsScoped = (
      platform: JobPromptPlatform,
      accountId: string | null | undefined,
      jobTitle: string,
      jobKey: string,
      jobId: string | null,
      jobStatus?: JobPromptLifecycleStatus
    ) => {
      if (!isSinglePlatformIdShared(platform)) {
        return { isScoped: false, realJobId: null, forceSplitByRealId: false, acc: DEFAULT_ACCOUNT_SLOT_ID }
      }
      const norm = normalizeCalibrationTitle(jobTitle)
      const acc = normalizeAccountScopeId(accountId)
      const scopeTitleKey = `${platform}@${acc}::${norm}`
      const realJobId = extractComparableRealJobId(jobKey, jobId)
      const activePeers = activeRealIdsByScopeTitle.get(scopeTitleKey)
      const isOfflineSuperseded = Boolean(
        jobStatus === 'offline' &&
          realJobId &&
          activePeers &&
          activePeers.size > 0 &&
          !activePeers.has(realJobId)
      )
      const isScoped =
        multiAccountPlatforms.has(platform) ||
        splitRealIdScopes.has(scopeTitleKey) ||
        isOfflineSuperseded
      return { isScoped, realJobId, forceSplitByRealId: isOfflineSuperseded, acc }
    }

    for (const item of items) {
      const { isScoped, realJobId, forceSplitByRealId, acc } = computeIsScoped(
        item.platform,
        item.accountId,
        item.jobTitle,
        item.jobKey,
        item.jobId,
        item.jobStatus
      )
      const entry = ensureDraft(
        item.jobTitle,
        isScoped && isSinglePlatformIdShared(item.platform)
          ? {
              platform: item.platform,
              accountId: acc,
              accountLabel: item.accountLabel ?? null,
              accountName: item.accountName ?? null,
              accountDisplayName: item.accountDisplayName ?? null,
              jobId: item.jobId ?? null,
              realJobId,
              forceSplitByRealId
            }
          : undefined
      )
      if (!entry) continue
      if (item.platform === 'all' || isScoped) {
        if (
          !entry.masterRecord ||
          Date.parse(item.updatedAt) >= Date.parse(entry.masterRecord.updatedAt)
        ) {
          entry.masterRecord = item
        }
      } else if (isSinglePlatformIdShared(item.platform)) {
        if (
          !entry.legacyRecord ||
          Date.parse(item.updatedAt) > Date.parse(entry.legacyRecord.updatedAt)
        ) {
          entry.legacyRecord = item
        }
      }
      if (isSinglePlatformIdShared(item.platform) && enabledSet.has(item.platform)) {
        entry.platformSet.add(item.platform)
        const state =
          item.jobStatus === 'active'
            ? 'active'
            : item.jobStatus === 'offline'
              ? 'offline'
              : 'linked'
        entry.platformStatus[item.platform] = mergePlatformState(
          entry.platformStatus[item.platform],
          state
        )
      }
      if (item.jobStatus === 'active') {
        entry.jobStatus = 'active'
      } else if (item.jobStatus === 'offline' && entry.jobStatus === 'unknown') {
        entry.jobStatus = 'offline'
      }
    }

    for (const opt of availableJobs) {
      const { isScoped, realJobId, forceSplitByRealId, acc } = computeIsScoped(
        opt.platform,
        opt.accountId,
        opt.jobTitle,
        opt.jobKey,
        opt.jobId,
        opt.jobStatus
      )
      const entry = ensureDraft(
        opt.jobTitle,
        isScoped && isSinglePlatformIdShared(opt.platform)
          ? {
              platform: opt.platform,
              accountId: acc,
              accountLabel: opt.accountLabel ?? null,
              accountName: opt.accountName ?? null,
              accountDisplayName: opt.accountDisplayName ?? null,
              jobId: opt.jobId ?? null,
              realJobId,
              forceSplitByRealId
            }
          : undefined
      )
      if (!entry) continue
      if (isSinglePlatformIdShared(opt.platform) && enabledSet.has(opt.platform)) {
        entry.platformSet.add(opt.platform)
        const state =
          opt.jobStatus === 'active'
            ? 'active'
            : opt.jobStatus === 'offline'
              ? 'offline'
              : 'linked'
        entry.platformStatus[opt.platform] = mergePlatformState(
          entry.platformStatus[opt.platform],
          state
        )
      }
      if (opt.jobStatus === 'active') {
        entry.jobStatus = 'active'
      } else if (opt.jobStatus === 'offline' && entry.jobStatus === 'unknown') {
        entry.jobStatus = 'offline'
      }
    }

    // Item #856: Hoist candidate dedupe + platform:uid lookup map ONCE outside the per-job loop
    const enabledCandidates = params.allCandidates.filter(
      (c) => !c.platform || enabledSet.has(c.platform)
    )
    const precomputedDeduped = dedupeCandidatesForCalibration(enabledCandidates)
    const precomputedLocalByPlatformUid = new Map<string, ReviewCandidate[]>()
    for (const c of precomputedDeduped) {
      if (!c.platform || !c.uid) continue
      const key = `${c.platform}:${c.uid}`
      const arr = precomputedLocalByPlatformUid.get(key)
      if (arr) arr.push(c)
      else precomputedLocalByPlatformUid.set(key, [c])
    }

    const projected: MobileJobPromptEntry[] = []
    for (const draft of draftMap.values()) {
      const activeRecord = draft.masterRecord ?? draft.legacyRecord
      const isScopedAccount = Boolean(draft.scopedPlatform)
      const effectivePlatform: JobPromptPlatform = draft.scopedPlatform ?? 'all'
      const canonicalJobKey = isScopedAccount
        ? (activeRecord?.jobKey ??
          buildJobPromptKeyShared(
            draft.scopedPlatform!,
            draft.jobId,
            draft.jobTitle,
            draft.accountId
          ))
        : (draft.masterRecord?.jobKey ??
          buildJobPromptKeyShared('all', null, draft.jobTitle, null))

      if (params.targetEntryKey && draft.entryKey !== params.targetEntryKey) {
        continue
      }
      if (
        params.targetJobKey &&
        canonicalJobKey !== params.targetJobKey &&
        activeRecord?.jobKey !== params.targetJobKey
      ) {
        continue
      }

      const promptText = activeRecord?.prompt ?? ''
      const hasPrompt = promptText.trim().length > 0
      const excludedCompanies = Array.isArray(activeRecord?.excludedCompanies)
        ? [...activeRecord.excludedCompanies]
        : []
      const quality = assessJobPromptQuality(promptText, excludedCompanies)

      const mergedKeywords = filterKeywordsByEnabledPlatforms(
        activeRecord?.platformKeywords,
        enabledSet
      )
      const revisions = filterRevisionsByEnabledPlatforms(activeRecord?.revisions, enabledSet)
      const platforms = ORDERED_PLATFORMS.filter(
        (p) => enabledSet.has(p) && draft.platformSet.has(p)
      )

      // Determine effective lifecycle status across linked platforms
      const platStatuses = Object.values(draft.platformStatus)
      let jobStatus: JobPromptLifecycleStatus = draft.jobStatus
      if (platStatuses.includes('active')) {
        jobStatus = 'active'
      } else if (
        platStatuses.length > 0 &&
        platStatuses.every((s) => s === 'offline') &&
        jobStatus !== 'active'
      ) {
        jobStatus = 'offline'
      }

      // Duplicate conflict inspection (Item #803)
      let duplicateConflict: MobileJobPromptDuplicateInfo = {
        hasDuplicates: false,
        hasBlockingConflict: false,
        warningMessage: null
      }
      const platformsToInspect: PlatformId[] = isScopedAccount
        ? [draft.scopedPlatform!]
        : platforms.length > 0
          ? platforms
          : enabledPlatforms.slice(0, 1)
      for (const inspectPlat of platformsToInspect) {
        const insp = inspectDuplicateJobPrompts({
          records: items,
          platform: inspectPlat,
          accountId: isScopedAccount ? draft.accountId : DEFAULT_ACCOUNT_SLOT_ID,
          jobId: draft.jobId,
          jobTitle: draft.jobTitle,
          hasDistinctRecruitmentTracks: false
        })
        if (insp.hasBlockingConflict) {
          duplicateConflict = {
            hasDuplicates: true,
            hasBlockingConflict: true,
            warningMessage: insp.warningMessage
          }
          break
        }
        if (insp.hasDuplicates && !duplicateConflict.hasDuplicates) {
          duplicateConflict = {
            hasDuplicates: true,
            hasBlockingConflict: false,
            warningMessage: insp.warningMessage
          }
        }
      }

      const feedbackSummary = collectScopedFeedbackForEntry({
        candidates: params.allCandidates,
        precomputedDeduped,
        precomputedLocalByPlatformUid,
        zhiyuSummarySamples: params.zhiyuSamplesByNormTitle.get(draft.normTitle) ?? [],
        jobTitle: draft.jobTitle,
        jobKey: canonicalJobKey,
        platform: effectivePlatform,
        accountId: isScopedAccount ? draft.accountId : null,
        jobId: isScopedAccount ? draft.jobId : null,
        disallowMultiAccountMerge:
          isScopedAccount && !draft.accountId && effectivePlatform !== 'all',
        enabledSet
      })

      const resolvedAccountDisplayName =
        isScopedAccount && draft.scopedPlatform
          ? resolveEffectiveAccountDisplayName({
              platform: draft.scopedPlatform,
              accountId: draft.accountId,
              accountName: draft.accountName ?? activeRecord?.accountName,
              accountLabel: draft.accountLabel ?? activeRecord?.accountLabel,
              accountDisplayName: draft.accountDisplayName ?? activeRecord?.accountDisplayName,
              configuredAccounts
            })
          : null

      projected.push({
        entryKey: draft.entryKey,
        jobKey: canonicalJobKey,
        jobTitle: draft.jobTitle,
        platform: effectivePlatform,
        isScopedAccount,
        accountId: isScopedAccount ? (draft.accountId ?? DEFAULT_ACCOUNT_SLOT_ID) : null,
        accountLabel: isScopedAccount
          ? (draft.accountLabel ?? activeRecord?.accountLabel ?? null)
          : null,
        accountName: isScopedAccount
          ? (draft.accountName ?? activeRecord?.accountName ?? null)
          : null,
        accountDisplayName: resolvedAccountDisplayName,
        jobId: isScopedAccount ? (draft.jobId ?? activeRecord?.jobId ?? null) : null,
        platforms,
        platformStatus: draft.platformStatus,
        jobStatus,
        hasPrompt,
        calibrationStatus:
          activeRecord?.calibrationStatus ?? (hasPrompt ? 'calibrating' : 'draft'),
        version: activeRecord ? (activeRecord.version ?? 1) : 0,
        updatedAt: activeRecord?.updatedAt ?? null,
        prompt: promptText,
        platformKeywords: mergedKeywords,
        excludedCompanies,
        revisions,
        autoPushReadOnly: projectAutoPushReadOnly(activeRecord),
        quality,
        duplicateConflict,
        feedbackSummary
      })
    }

    const statusRank = (s: JobPromptLifecycleStatus): number =>
      s === 'active' ? 0 : s === 'unknown' ? 1 : 2
    const needsAttention = (e: MobileJobPromptEntry): boolean =>
      e.jobStatus !== 'offline' &&
      (!e.hasPrompt || !e.quality.isComplete || e.duplicateConflict.hasBlockingConflict)

    return projected.sort((a, b) => {
      const sr = statusRank(a.jobStatus) - statusRank(b.jobStatus)
      if (sr !== 0) return sr
      const na = needsAttention(a) ? 0 : 1
      const nb = needsAttention(b) ? 0 : 1
      if (na !== nb) return na - nb
      const tDiff = (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0)
      if (tDiff !== 0) return tDiff
      return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
    })
  }

  private async handleUpsert(
    ctx: MobileJobPromptsRequestContext,
    jobKey: string
  ): Promise<MobileJobPromptHttpResponseLike> {
    const rawBody = await this.opts.parseJsonBody(ctx.req, ctx.res)
    if (rawBody === this.opts.parseFailedSentinel) {
      // Response already written by bridge helper
      return jsonOkLocal({ __alreadySent: true })
    }

    let actionKind: 'job_prompt_save' | 'job_prompt_finalize' = 'job_prompt_save'
    try {
      const parsed = mobileUpsertJobPromptInputSchema.parse(rawBody)
      actionKind =
        parsed.calibrationStatus === 'calibrated' ? 'job_prompt_finalize' : 'job_prompt_save'

      const disabledPlatforms = normalizeDisabledPlatforms(
        this.opts.configStore.getDisabledPlatformsSync()
      )
      const enabledSet = new Set<PlatformId>(this.opts.configStore.getEnabledPlatformsSync())
      const disabledSet = new Set<PlatformId>(disabledPlatforms)

      if (parsed.platform !== 'all' && disabledSet.has(parsed.platform)) {
        const resp = jsonErrorLocal(
          403,
          PLATFORM_DISABLED_ON_DEVICE_CODE,
          formatPlatformDisabledMessage(parsed.platform)
        )
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: actionKind,
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey,
          version: null,
          resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
        })
        return resp
      }

      const parsedKeyInfo = parseCalibrationJobKey(jobKey)
      if (parsedKeyInfo?.platform && disabledSet.has(parsedKeyInfo.platform)) {
        const resp = jsonErrorLocal(
          403,
          PLATFORM_DISABLED_ON_DEVICE_CODE,
          formatPlatformDisabledMessage(parsedKeyInfo.platform)
        )
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: actionKind,
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey,
          version: null,
          resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
        })
        return resp
      }

      const scopeCheck = resolveTargetCalibrationScope({
        jobKey,
        jobTitle: parsed.jobTitle,
        platform: parsed.platform,
        accountId: parsed.accountId,
        jobId: parsed.jobId
      })
      if (!scopeCheck.ok) {
        const resp = jsonErrorLocal(400, scopeCheck.code, scopeCheck.message)
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: actionKind,
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey,
          version: null,
          resultCode: scopeCheck.code
        })
        return resp
      }

      // Preserve untouched hidden/disabled platform keywords on existing disk record
      let mergedPlatformKeywords: PlatformKeywordsMap | undefined = undefined
      if (parsed.platformKeywords !== undefined) {
        const existingItems = await this.opts.jobPromptStore.list()
        const existingRec = existingItems.find((i) => i.jobKey === jobKey)
        const nextMap: PlatformKeywordsMap = {}
        for (const p of ORDERED_PLATFORMS) {
          if (enabledSet.has(p)) {
            const incoming = parsed.platformKeywords[p]
            if (Array.isArray(incoming) && incoming.length > 0) {
              nextMap[p] = incoming
            }
          } else if (existingRec?.platformKeywords?.[p]?.length) {
            nextMap[p] = [...existingRec.platformKeywords[p]!]
          }
        }
        mergedPlatformKeywords = nextMap
      }

      // Explicitly omit autoPushConfig so desktop config is preserved untouched
      const saved = await this.opts.jobPromptStore.upsert({
        jobKey,
        platform: parsed.platform,
        accountId: parsed.accountId,
        accountLabel: parsed.accountLabel,
        accountName: parsed.accountName,
        jobId: parsed.jobId,
        jobTitle: parsed.jobTitle,
        prompt: parsed.prompt,
        ...(mergedPlatformKeywords !== undefined
          ? { platformKeywords: mergedPlatformKeywords }
          : {}),
        ...(parsed.excludedCompanies !== undefined
          ? { excludedCompanies: parsed.excludedCompanies }
          : {}),
        ...(parsed.confirmShrink !== undefined ? { confirmShrink: parsed.confirmShrink } : {}),
        ...(parsed.expectedVersion !== undefined
          ? { expectedVersion: parsed.expectedVersion }
          : {}),
        enforceCalibratedCompleteness: parsed.calibrationStatus === 'calibrated',
        calibrationStatus: parsed.calibrationStatus,
        revisionSummary: parsed.revisionSummary,
        feedbackCount: parsed.feedbackCount
      })

      this.opts.bumpMutationEpoch()
      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: actionKind,
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey: saved.jobKey,
        version: saved.version ?? 1,
        resultCode: 'ok'
      })

      const quality = assessJobPromptQuality(saved.prompt, saved.excludedCompanies)
      const filteredItem: JobPromptRecord = {
        ...saved,
        platformKeywords: filterKeywordsByEnabledPlatforms(saved.platformKeywords, enabledSet),
        revisions: filterRevisionsByEnabledPlatforms(saved.revisions, enabledSet),
        autoPushConfig: undefined
      }
      const listResp = await this.computeListResponse(
        saved.platform === 'all' ? undefined : saved.platform,
        saved.platform === 'all' ? undefined : (saved.accountId ?? undefined)
      )
      const listBody = listResp.body as { data?: { entries?: MobileJobPromptEntry[] } }
      const entry =
        listBody.data?.entries?.find((e) => e.jobKey === saved.jobKey) ??
        listBody.data?.entries?.find(
          (e) =>
            normalizeCalibrationTitle(e.jobTitle) === normalizeCalibrationTitle(saved.jobTitle) &&
            e.platform === saved.platform
        ) ??
        null

      return jsonOkLocal({
        ok: true,
        data: {
          item: filteredItem,
          entry,
          quality,
          autoPushReadOnly: projectAutoPushReadOnly(saved)
        }
      })
    } catch (err) {
      const mapped = this.opts.mapErrorToResponse(err)
      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: actionKind,
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey,
        version: null,
        resultCode: extractErrorCode(mapped)
      })
      return mapped
    }
  }

  private async handleCalibrate(
    ctx: MobileJobPromptsRequestContext
  ): Promise<MobileJobPromptHttpResponseLike> {
    const rawBody = await this.opts.parseJsonBody(ctx.req, ctx.res)
    if (rawBody === this.opts.parseFailedSentinel) {
      return jsonOkLocal({ __alreadySent: true })
    }

    let auditJobKey: string | null = null
    try {
      if (!this.opts.jobPromptGenerator) {
        throw new JobPromptGeneratorError(
          'LLM_UNAVAILABLE',
          503,
          '当前电脑端未挂载 AI 模型服务，无法生成 AI 纠偏修订；您仍可手动编辑并保存筛选条件。'
        )
      }

      const parsed = calibrateJobPromptInputSchema.parse(rawBody)
      auditJobKey = parsed.jobKey?.trim() || null

      const disabledPlatforms = normalizeDisabledPlatforms(
        this.opts.configStore.getDisabledPlatformsSync()
      )
      const enabledSet = new Set<PlatformId>(this.opts.configStore.getEnabledPlatformsSync())
      const disabledSet = new Set<PlatformId>(disabledPlatforms)

      if (parsed.platform && parsed.platform !== 'all' && disabledSet.has(parsed.platform)) {
        const resp = jsonErrorLocal(
          403,
          PLATFORM_DISABLED_ON_DEVICE_CODE,
          formatPlatformDisabledMessage(parsed.platform)
        )
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: 'job_prompt_calibrate',
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey: auditJobKey,
          version: null,
          resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
        })
        return resp
      }

      for (const fb of parsed.feedbackItems) {
        if (fb.platform && disabledSet.has(fb.platform)) {
          const resp = jsonErrorLocal(
            403,
            PLATFORM_DISABLED_ON_DEVICE_CODE,
            formatPlatformDisabledMessage(fb.platform)
          )
          await this.opts.appendAudit({
            ts: new Date().toISOString(),
            action: 'job_prompt_calibrate',
            deviceId: ctx.deviceId,
            actorSub: ctx.actorSub,
            jobKey: auditJobKey,
            version: null,
            resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
          })
          return resp
        }
      }

      const storedCheck = await resolveCalibrateInputWithStoredScope(
        this.opts.jobPromptStore,
        parsed
      )
      if (!storedCheck.ok) {
        const resp = jsonErrorLocal(storedCheck.status, storedCheck.code, storedCheck.message)
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: 'job_prompt_calibrate',
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey: auditJobKey,
          version: null,
          resultCode: storedCheck.code
        })
        return resp
      }

      const effectiveInput = storedCheck.effectiveInput
      if (
        effectiveInput.platform &&
        effectiveInput.platform !== 'all' &&
        disabledSet.has(effectiveInput.platform)
      ) {
        const resp = jsonErrorLocal(
          403,
          PLATFORM_DISABLED_ON_DEVICE_CODE,
          formatPlatformDisabledMessage(effectiveInput.platform)
        )
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: 'job_prompt_calibrate',
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey: auditJobKey,
          version: null,
          resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
        })
        return resp
      }

      const filteredCurrentKws = filterKeywordsByEnabledPlatforms(
        effectiveInput.currentPlatformKeywords,
        enabledSet
      )
      // Strictly HITL preview only: NEVER writes disk!
      const calibrated = await this.opts.jobPromptGenerator.calibrateFromFeedback({
        ...effectiveInput,
        currentPlatformKeywords:
          Object.keys(filteredCurrentKws).length > 0 ? filteredCurrentKws : undefined
      })

      const filteredSuggestedKws = filterKeywordsByEnabledPlatforms(
        calibrated.suggestedPlatformKeywords,
        enabledSet
      )
      const revisedQuality = assessJobPromptQuality(
        calibrated.revisedPrompt,
        storedCheck.storedRecord?.excludedCompanies
      )

      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: 'job_prompt_calibrate',
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey: auditJobKey,
        version: null,
        resultCode: 'ok'
      })

      return jsonOkLocal({
        ok: true,
        data: {
          ...calibrated,
          ...(Object.keys(filteredSuggestedKws).length > 0
            ? { suggestedPlatformKeywords: filteredSuggestedKws }
            : { suggestedPlatformKeywords: undefined }),
          revisedQuality
        }
      })
    } catch (err) {
      const mapped = this.opts.mapErrorToResponse(err)
      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: 'job_prompt_calibrate',
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey: auditJobKey,
        version: null,
        resultCode: extractErrorCode(mapped)
      })
      return mapped
    }
  }

  private async handleRollback(
    ctx: MobileJobPromptsRequestContext,
    jobKey: string
  ): Promise<MobileJobPromptHttpResponseLike> {
    const rawBody = await this.opts.parseJsonBody(ctx.req, ctx.res)
    if (rawBody === this.opts.parseFailedSentinel) {
      return jsonOkLocal({ __alreadySent: true })
    }

    try {
      const parsed = rollbackJobPromptInputSchema.parse(rawBody)
      const disabledSet = new Set<PlatformId>(
        normalizeDisabledPlatforms(this.opts.configStore.getDisabledPlatformsSync())
      )
      const enabledSet = new Set<PlatformId>(this.opts.configStore.getEnabledPlatformsSync())

      const parsedKeyInfo = parseCalibrationJobKey(jobKey)
      if (parsedKeyInfo?.platform && disabledSet.has(parsedKeyInfo.platform)) {
        const resp = jsonErrorLocal(
          403,
          PLATFORM_DISABLED_ON_DEVICE_CODE,
          formatPlatformDisabledMessage(parsedKeyInfo.platform)
        )
        await this.opts.appendAudit({
          ts: new Date().toISOString(),
          action: 'job_prompt_rollback',
          deviceId: ctx.deviceId,
          actorSub: ctx.actorSub,
          jobKey,
          version: null,
          resultCode: PLATFORM_DISABLED_ON_DEVICE_CODE
        })
        return resp
      }

      const restored = await this.opts.jobPromptStore.rollback(jobKey, parsed.version, {
        ...(parsed.expectedVersion !== undefined
          ? { expectedVersion: parsed.expectedVersion }
          : {})
      })

      this.opts.bumpMutationEpoch()
      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: 'job_prompt_rollback',
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey: restored.jobKey,
        version: restored.version ?? null,
        resultCode: 'ok'
      })

      const quality = assessJobPromptQuality(restored.prompt, restored.excludedCompanies)
      const filteredItem: JobPromptRecord = {
        ...restored,
        platformKeywords: filterKeywordsByEnabledPlatforms(restored.platformKeywords, enabledSet),
        revisions: filterRevisionsByEnabledPlatforms(restored.revisions, enabledSet),
        autoPushConfig: undefined
      }
      const listResp = await this.computeListResponse(
        restored.platform === 'all' ? undefined : restored.platform,
        restored.platform === 'all' ? undefined : (restored.accountId ?? undefined)
      )
      const listBody = listResp.body as { data?: { entries?: MobileJobPromptEntry[] } }
      const entry =
        listBody.data?.entries?.find((e) => e.jobKey === restored.jobKey) ??
        listBody.data?.entries?.find(
          (e) =>
            normalizeCalibrationTitle(e.jobTitle) ===
              normalizeCalibrationTitle(restored.jobTitle) && e.platform === restored.platform
        ) ??
        null

      return jsonOkLocal({
        ok: true,
        data: {
          item: filteredItem,
          entry,
          quality,
          autoPushReadOnly: projectAutoPushReadOnly(restored)
        }
      })
    } catch (err) {
      const mapped = this.opts.mapErrorToResponse(err)
      await this.opts.appendAudit({
        ts: new Date().toISOString(),
        action: 'job_prompt_rollback',
        deviceId: ctx.deviceId,
        actorSub: ctx.actorSub,
        jobKey,
        version: null,
        resultCode: extractErrorCode(mapped)
      })
      return mapped
    }
  }
}

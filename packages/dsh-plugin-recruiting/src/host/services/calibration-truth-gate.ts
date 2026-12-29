import { createHash } from 'node:crypto'
import type { JobPromptPlatform, JobPromptRecord, PlatformId } from '../../shared/types.js'
import type { CliExecutionResult } from './node-cli-runner.js'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'

export const MIN_COMPLETE_JOB_PROMPT_CHARS = 200
export const SHORT_OVERWRITE_MAX_RATIO = 0.35

export const JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE = 'JOB_PROMPT_REQUIRED_BEFORE_SOURCING' as const
export const JOB_PROMPT_INCOMPLETE_BLOCKED_CODE = 'JOB_PROMPT_INCOMPLETE_BLOCKED' as const
export const JOB_PROMPT_DUPLICATE_CONFLICT_CODE = 'JOB_PROMPT_DUPLICATE_CONFLICT' as const
export const JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE = 'JOB_PROMPT_SHORT_OVERWRITE_BLOCKED' as const
export const CALIBRATED_PROMPT_INCOMPLETE_CODE = 'CALIBRATED_PROMPT_INCOMPLETE' as const
export const JOB_PROMPT_VERSION_CONFLICT_CODE = 'JOB_PROMPT_VERSION_CONFLICT' as const

const CORE_REQUIREMENT_MARKER_RE =
  /(?:核心要求|岗位要求|任职要求|任职资格|硬门槛|必须具备|硬性条件|硬性要求|能力要求|经验要求|学历要求|核心技能|工作经验|岗位职责|核心方向|目标画像|技能要求|专业要求|要求[：:]|熟悉|精通|熟练|具备|掌握|主导|负责|研发|设计|开发|工艺|工程|测试|销售|市场|硕士|博士|本科|大专|经验|经历|require|experience|must\s+have)/i

const EXCLUSION_CRITERIA_MARKER_RE =
  /(?:排除|不招|不考虑|不看|不要|严禁|禁止|淘汰|一票否决|慎选|避开|不推荐|红线|禁区|黑名单|不接受|不予考虑|拒绝|不打招呼|一律不打|不挖|屏蔽|限\s*(?:20)?2\d\s*届|仅招|只招|仅限|exclude|reject|avoid|blacklist)/i

export interface JobPromptQualityAssessment {
  isComplete: boolean
  effectiveCharCount: number
  hasCoreRequirements: boolean
  hasExclusionCriteria: boolean
  missingReasons: string[]
}

export interface ShortOverwriteCheckResult {
  blocked: boolean
  code?: typeof JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE
  reason?: string
  existingEffectiveChars: number
  incomingEffectiveChars: number
}

export interface DuplicateJobPromptInspection {
  hasDuplicates: boolean
  hasBlockingConflict: boolean
  preferredRecord: JobPromptRecord | null
  conflictingRecords: JobPromptRecord[]
  warningMessage: string | null
  /** Non-blocking hint when an exact `(platform, accountId, jobId)` prompt supersedes legacy `all:title:*` prompt(s). */
  shadowedLegacyAllPromptKey?: string | null
  shadowedLegacyAllPromptKeys?: string[]
}

export interface PreSourcingCalibrationGateResult {
  allowed: boolean
  code?:
    | typeof JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE
    | typeof JOB_PROMPT_INCOMPLETE_BLOCKED_CODE
    | typeof JOB_PROMPT_DUPLICATE_CONFLICT_CODE
  matched: JobPromptRecord | null
  quality?: JobPromptQualityAssessment
  duplicateWarning?: string | null
  shadowedLegacyAllPromptKey?: string | null
  message?: string
  actionCueZh?: string
  details?: Record<string, unknown>
}

export function countEffectivePromptChars(promptText?: string | null): number {
  return String(promptText ?? '')
    .replace(/\s+/g, '')
    .length
}

export function normalizeExcludedCompanies(
  raw?: readonly string[] | null
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    const clean = String(entry ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 60)
    if (clean.length < 2) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
    if (out.length >= 50) break
  }
  return out.length > 0 ? out : undefined
}

/**
 * Deterministically evaluates whether a Calibration Studio job prompt meets the
 * single-source-of-truth completeness baseline (>= 200 effective chars + core requirements +
 * explicit exclusion/redline criteria). Strictly tenant-neutral with zero hardcoded company names.
 */
export function assessJobPromptQuality(
  promptText?: string | null,
  excludedCompanies?: readonly string[] | null
): JobPromptQualityAssessment {
  const cleanText = String(promptText ?? '').trim()
  const effectiveCharCount = countEffectivePromptChars(cleanText)
  const hasCoreRequirements = CORE_REQUIREMENT_MARKER_RE.test(cleanText)
  const hasStructuredExclusions =
    Array.isArray(excludedCompanies) &&
    excludedCompanies.some((c) => typeof c === 'string' && c.trim().length >= 2)
  const hasExclusionCriteria = hasStructuredExclusions || EXCLUSION_CRITERIA_MARKER_RE.test(cleanText)

  const missingReasons: string[] = []
  if (effectiveCharCount < MIN_COMPLETE_JOB_PROMPT_CHARS) {
    missingReasons.push(
      `有效字数仅 ${effectiveCharCount} 字（完整标准须不少于 ${MIN_COMPLETE_JOB_PROMPT_CHARS} 字）`
    )
  }
  if (!hasCoreRequirements) {
    missingReasons.push('缺少核心岗位要求/硬门槛说明')
  }
  if (!hasExclusionCriteria) {
    missingReasons.push('缺少明确的排除项或硬红线（如排除方向/排除公司/在职或学历门槛）')
  }

  return {
    isComplete: missingReasons.length === 0,
    effectiveCharCount,
    hasCoreRequirements,
    hasExclusionCriteria,
    missingReasons
  }
}

/**
 * Prevents a short/incomplete prompt from accidentally clobbering an already complete (>=200 chars)
 * job prompt in Calibration Studio (e.g. a 91-char stub overwriting a 1,000-char detailed spec).
 */
export function checkShortOverwriteOfCompletePrompt(params: {
  existingPrompt?: string | null
  existingExcludedCompanies?: readonly string[] | null
  incomingPrompt?: string | null
  incomingExcludedCompanies?: readonly string[] | null
  confirmShrink?: boolean
}): ShortOverwriteCheckResult {
  const existingQ = assessJobPromptQuality(params.existingPrompt, params.existingExcludedCompanies)
  const incomingQ = assessJobPromptQuality(params.incomingPrompt, params.incomingExcludedCompanies)

  if (params.confirmShrink === true || existingQ.effectiveCharCount < MIN_COMPLETE_JOB_PROMPT_CHARS) {
    return {
      blocked: false,
      existingEffectiveChars: existingQ.effectiveCharCount,
      incomingEffectiveChars: incomingQ.effectiveCharCount
    }
  }

  const droppedBelowMin = incomingQ.effectiveCharCount < MIN_COMPLETE_JOB_PROMPT_CHARS
  const drasticShrinkLosingStructure =
    incomingQ.effectiveCharCount < existingQ.effectiveCharCount * SHORT_OVERWRITE_MAX_RATIO &&
    ((existingQ.hasExclusionCriteria && !incomingQ.hasExclusionCriteria) ||
      (existingQ.hasCoreRequirements && !incomingQ.hasCoreRequirements))

  if (droppedBelowMin || drasticShrinkLosingStructure) {
    return {
      blocked: true,
      code: JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE,
      reason: `保护拦截（${JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE}）：当前岗位在校准台已有完整画像（${existingQ.effectiveCharCount} 字），禁止用残缺简短内容（${incomingQ.effectiveCharCount} 字）直接覆盖完整标准；请保留原有核心要求与排除项后再增量更新。`,
      existingEffectiveChars: existingQ.effectiveCharCount,
      incomingEffectiveChars: incomingQ.effectiveCharCount
    }
  }

  return {
    blocked: false,
    existingEffectiveChars: existingQ.effectiveCharCount,
    incomingEffectiveChars: incomingQ.effectiveCharCount
  }
}

function normalizeTitleForDuplicateCheck(title?: string | null): string {
  return String(title ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function normalizePromptBodyForDiff(prompt?: string | null): string {
  return String(prompt ?? '')
    .replace(/\s+/g, '')
    .toLowerCase()
}

function normalizeAccountScope(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

/**
 * Ranks duplicate prompt candidates so complete (>=200 chars + requirements + exclusions) records
 * ALWAYS beat short/incomplete stubs (even if a stub was erroneously marked `calibrated`),
 * while preserving existing status (`calibrated > calibrating > draft`) and recency ordering
 * whenever two candidates sit in the same completeness tier.
 */
export function compareJobPromptCandidatesForRead(
  a: Pick<JobPromptRecord, 'prompt' | 'excludedCompanies' | 'calibrationStatus' | 'updatedAt'>,
  b: Pick<JobPromptRecord, 'prompt' | 'excludedCompanies' | 'calibrationStatus' | 'updatedAt'>
): number {
  const qa = assessJobPromptQuality(a.prompt, a.excludedCompanies)
  const qb = assessJobPromptQuality(b.prompt, b.excludedCompanies)
  if (qa.isComplete !== qb.isComplete) {
    return qa.isComplete ? -1 : 1
  }
  const aAboveMin = qa.effectiveCharCount >= MIN_COMPLETE_JOB_PROMPT_CHARS
  const bAboveMin = qb.effectiveCharCount >= MIN_COMPLETE_JOB_PROMPT_CHARS
  if (aAboveMin !== bAboveMin) {
    return aAboveMin ? -1 : 1
  }
  const statusRank = (s?: string): number =>
    s === 'calibrated' ? 0 : s === 'calibrating' ? 1 : 2
  const sDiff = statusRank(a.calibrationStatus) - statusRank(b.calibrationStatus)
  if (sDiff !== 0) return sDiff
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
}

/**
 * Inspects active non-empty records sharing `(platform, accountId, normalizedJobTitle)`.
 * - If 1 record is complete and the rest are short stubs -> auto-selects the complete record with a
 *   non-blocking cleanup warning (keeps legacy dirty workspaces unblocked!).
 * - If >=2 records are BOTH complete with materially distinct bodies (and not separated by distinct
 *   recruitment tracks such as social vs campus) -> flags `hasBlockingConflict: true`.
 */
export function inspectDuplicateJobPrompts(params: {
  records: readonly JobPromptRecord[]
  platform: PlatformId
  accountId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  hasDistinctRecruitmentTracks?: boolean
}): DuplicateJobPromptInspection {
  const targetNormTitle = normalizeTitleForDuplicateCheck(params.jobTitle)
  const targetAcc = normalizeAccountScope(params.accountId)
  const cleanJobId = typeof params.jobId === 'string' && params.jobId.trim() ? params.jobId.trim() : null

  if (!targetNormTitle) {
    return {
      hasDuplicates: false,
      hasBlockingConflict: false,
      preferredRecord: null,
      conflictingRecords: [],
      warningMessage: null
    }
  }

  const sameTitleActive = params.records.filter((item) => {
    if (item.prompt.trim().length === 0) return false
    if (item.jobStatus === 'offline') return false
    if (normalizeTitleForDuplicateCheck(item.jobTitle) !== targetNormTitle) return false
    if (item.platform === 'all') return true
    if (item.platform !== params.platform) return false
    return normalizeAccountScope(item.accountId) === targetAcc
  })

  // Item #845 Rule A & Rule B:
  // When caller specifies an explicit real platform `jobId` and that exact `(platform, accountId, jobId)`
  // already has its own directly bound prompt:
  // - Rule A: A valid complete exact-jobId prompt (`calibrated` or directly bound complete `calibrating`)
  //   ALWAYS beats historical generic `all:title:*` prompts (never reverse-locked; reports non-blocking
  //   `shadowedLegacyAllPromptKey` for optional cleanup).
  // - Rule B: Other distinct active `jobId` postings sharing the same title are independent jobs and
  //   NEVER falsely conflict with this exact `jobId`!
  if (cleanJobId) {
    const exactJobRecords = sameTitleActive.filter(
      (item) =>
        item.platform === params.platform &&
        normalizeAccountScope(item.accountId) === targetAcc &&
        item.jobId === cleanJobId
    )
    if (exactJobRecords.length > 0) {
      const sortedExact = [...exactJobRecords].sort(compareJobPromptCandidatesForRead)
      const exactComplete = sortedExact.filter((r) => {
        const st = r.calibrationStatus ?? 'calibrating'
        return st !== 'draft' && assessJobPromptQuality(r.prompt, r.excludedCompanies).isComplete
      })
      const distinctExactComplete: JobPromptRecord[] = []
      const seenExactBodies = new Set<string>()
      for (const rec of exactComplete) {
        const normBody = normalizePromptBodyForDiff(rec.prompt)
        if (seenExactBodies.has(normBody)) continue
        seenExactBodies.add(normBody)
        distinctExactComplete.push(rec)
      }

      if (distinctExactComplete.length >= 2) {
        return {
          hasDuplicates: true,
          hasBlockingConflict: true,
          preferredRecord: distinctExactComplete[0] ?? sortedExact[0] ?? null,
          conflictingRecords: distinctExactComplete,
          warningMessage: `「${params.jobTitle}」(${cleanJobId}) 在校准台存在 ${distinctExactComplete.length} 份内容冲突的重名完整画像，请先合并保留唯一版本后再开跑。`,
          shadowedLegacyAllPromptKey: null
        }
      }

      if (distinctExactComplete.length === 1) {
        const exactWinner = distinctExactComplete[0]!
        const legacyAllRecords = sameTitleActive
          .filter((item) => item.platform === 'all')
          .sort(compareJobPromptCandidatesForRead)
        const shadowedKeys = legacyAllRecords.map((r) => r.jobKey)
        const primaryShadowedKey = shadowedKeys[0] ?? null
        const hasOtherRecords = sameTitleActive.length > exactJobRecords.length
        const warningMessage = primaryShadowedKey
          ? `提示：「${params.jobTitle}」已优先采用精确岗位画像（${exactWinner.jobKey}），历史通用画像（${primaryShadowedKey}）已自动忽略不阻塞，建议抽空清理。`
          : null
        return {
          hasDuplicates: hasOtherRecords || exactJobRecords.length > 1,
          hasBlockingConflict: false,
          preferredRecord: exactWinner,
          conflictingRecords: [],
          warningMessage,
          shadowedLegacyAllPromptKey: primaryShadowedKey,
          ...(shadowedKeys.length > 0 ? { shadowedLegacyAllPromptKeys: shadowedKeys } : {})
        }
      }

      // Exact jobId record exists but is incomplete/draft: still isolate from distinct sibling jobIds
      // so incomplete exact prompts trigger JOB_PROMPT_INCOMPLETE_BLOCKED instead of false duplicate conflict.
      return {
        hasDuplicates: exactJobRecords.length > 1,
        hasBlockingConflict: false,
        preferredRecord: sortedExact[0] ?? null,
        conflictingRecords: [],
        warningMessage: null,
        shadowedLegacyAllPromptKey: null
      }
    }
  }

  // If distinct recruitment tracks (e.g. social vs campus) exist and caller passed a specific jobId,
  // isolate matching jobId records so sibling tracks never falsely conflict.
  const scoped =
    params.hasDistinctRecruitmentTracks && cleanJobId
      ? sameTitleActive.filter((item) => !item.jobId || item.jobId === cleanJobId)
      : sameTitleActive

  if (scoped.length <= 1) {
    return {
      hasDuplicates: false,
      hasBlockingConflict: false,
      preferredRecord: scoped[0] ?? null,
      conflictingRecords: [],
      warningMessage: null
    }
  }

  const sorted = [...scoped].sort(compareJobPromptCandidatesForRead)
  const completeRecords = sorted.filter((r) => assessJobPromptQuality(r.prompt, r.excludedCompanies).isComplete)

  // Deduplicate identical bodies (same content under two keys is redundant, not conflicting)
  const distinctComplete: JobPromptRecord[] = []
  const seenBodies = new Set<string>()
  for (const rec of completeRecords) {
    const normBody = normalizePromptBodyForDiff(rec.prompt)
    if (seenBodies.has(normBody)) continue
    seenBodies.add(normBody)
    distinctComplete.push(rec)
  }

  if (distinctComplete.length >= 2) {
    return {
      hasDuplicates: true,
      hasBlockingConflict: true,
      preferredRecord: distinctComplete[0] ?? sorted[0] ?? null,
      conflictingRecords: distinctComplete,
      warningMessage: `「${params.jobTitle}」在校准台存在 ${distinctComplete.length} 份内容冲突的重名完整画像，请先合并保留唯一版本后再开跑。`
    }
  }

  return {
    hasDuplicates: true,
    hasBlockingConflict: false,
    preferredRecord: sorted[0] ?? null,
    conflictingRecords: [],
    warningMessage: `提示：「${params.jobTitle}」在校准台检测到 ${scoped.length} 份历史重名记录，已自动优先采用最完整版本（${sorted[0]?.jobKey ?? ''}），建议抽空清理冗余残缺草稿。`
  }
}

export interface CalibrationTruthGateStoreLike {
  list(platform?: JobPromptPlatform, accountId?: string): Promise<JobPromptRecord[]>
  resolveForJob(query: {
    platform?: JobPromptPlatform
    jobId?: string | null
    jobTitle?: string | null
    accountId?: string | null
  }): Promise<{ hasPrompt: boolean; matched: JobPromptRecord | null }>
  hasDistinctRecruitmentTracksForJob?: (
    platform: PlatformId,
    jobTitle: string | null | undefined
  ) => Promise<boolean> | boolean
}

/**
 * Step 1 Pre-Sourcing Calibration Studio Single-Source-of-Truth Gate.
 * Strictly guards active sourcing & greeting (`recommend` / `search` / `greet(execute=true)`):
 * - Blocks missing prompt (`JOB_PROMPT_REQUIRED_BEFORE_SOURCING`)
 * - Blocks incomplete/stub prompt (<200 chars or missing core requirements/exclusions, incl. stub `calibrated`) (`JOB_PROMPT_INCOMPLETE_BLOCKED`)
 * - Blocks materially conflicting duplicate active prompts (`JOB_PROMPT_DUPLICATE_CONFLICT`)
 * - ALLOWS complete `calibrating` / `draft` prompts so new HR can run small-batch calibration smoothly!
 * - NEVER called on inbox/history/download/resume/send/jobs/quota tools!
 */
export async function evaluatePreSourcingCalibrationGate(params: {
  jobPromptStore: CalibrationTruthGateStoreLike
  platform: PlatformId
  accountId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  action: 'recommend' | 'search' | 'greet'
  /** Optional strictly slot-scoped zero-network resolver mapping a real platform jobId -> authoritative jobTitle. */
  resolveJobTitleForId?: (jobId: string) => Promise<string | null> | string | null
}): Promise<PreSourcingCalibrationGateResult> {
  const cleanJobId = typeof params.jobId === 'string' && params.jobId.trim() ? params.jobId.trim() : null
  const cleanJobTitle =
    typeof params.jobTitle === 'string' && params.jobTitle.trim() ? params.jobTitle.trim() : null

  let resolved = await params.jobPromptStore
    .resolveForJob({
      platform: params.platform,
      accountId: params.accountId,
      jobId: cleanJobId,
      jobTitle: cleanJobTitle
    })
    .catch(() => ({ hasPrompt: false, matched: null as JobPromptRecord | null }))

  // P0-2A: When caller passed only a real platform jobId (or a shortened title) and missed direct lookup,
  // reverse-lookup the authoritative slot-scoped jobTitle so `all:title:*` unified prompts match cleanly.
  let reverseLookedUpTitle: string | null = null
  if (!resolved.matched && cleanJobId && params.resolveJobTitleForId) {
    const candidateTitle = await Promise.resolve(params.resolveJobTitleForId(cleanJobId)).catch(() => null)
    if (typeof candidateTitle === 'string' && candidateTitle.trim()) {
      reverseLookedUpTitle = candidateTitle.trim()
      resolved = await params.jobPromptStore
        .resolveForJob({
          platform: params.platform,
          accountId: params.accountId,
          jobId: cleanJobId,
          jobTitle: reverseLookedUpTitle
        })
        .catch(() => ({ hasPrompt: false, matched: null as JobPromptRecord | null }))
    }
  }

  const matched = resolved.matched
  const effectiveTitle = matched?.jobTitle || reverseLookedUpTitle || cleanJobTitle || null
  const displayTarget = effectiveTitle || cleanJobId || '当前目标岗位'

  // Inspect duplicate conflicts for the resolved job title
  let duplicateCheck: DuplicateJobPromptInspection = {
    hasDuplicates: false,
    hasBlockingConflict: false,
    preferredRecord: matched,
    conflictingRecords: [],
    warningMessage: null
  }
  if (effectiveTitle) {
    const allForSlot = await params.jobPromptStore
      .list(params.platform, params.accountId ?? undefined)
      .catch(() => [] as JobPromptRecord[])
    const distinctTracks = params.jobPromptStore.hasDistinctRecruitmentTracksForJob
      ? await Promise.resolve(
          params.jobPromptStore.hasDistinctRecruitmentTracksForJob(params.platform, effectiveTitle)
        ).catch(() => false)
      : false
    duplicateCheck = inspectDuplicateJobPrompts({
      records: allForSlot,
      platform: params.platform,
      accountId: params.accountId,
      // Strictly pass ONLY the caller's explicit `cleanJobId` (never fabricate from `matched?.jobId`),
      // so title-only ambiguous queries (`jobId` omitted) still block when multiple candidate prompts exist!
      jobId: cleanJobId,
      jobTitle: effectiveTitle,
      hasDistinctRecruitmentTracks: distinctTracks
    })
  }

  if (duplicateCheck.hasBlockingConflict) {
    const conflictSummary = duplicateCheck.conflictingRecords
      .slice(0, 3)
      .map(
        (r) =>
          `「${r.jobTitle}」(${r.calibrationStatus ?? 'calibrating'} · v${r.version ?? 1} · ${countEffectivePromptChars(r.prompt)}字)`
      )
      .join(' / ')
    const conflictRevSeed = duplicateCheck.conflictingRecords
      .map((r) => `${r.jobKey}:v${r.version ?? 1}@${r.updatedAt}`)
      .sort()
      .join('|')
    const promptRevision = `conflict:${createHash('sha256').update(conflictRevSeed).digest('hex').slice(0, 12)}`
    const actionCueZh = `「${displayTarget}」在校准台同时存在 ${duplicateCheck.conflictingRecords.length} 份内容冲突的重名画像（${conflictSummary}），已暂停主动寻源与打招呼以防口径打架。请先在校准台合并保留唯一标准（或把最终口径发给 @zp 一键整理入台）后再开跑；清收件箱与下载已有附件不受影响。`
    return {
      allowed: false,
      code: JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
      matched: duplicateCheck.preferredRecord,
      message: actionCueZh,
      actionCueZh,
      details: {
        action: params.action,
        platform: params.platform,
        jobId: cleanJobId,
        jobTitle: effectiveTitle,
        promptRevision,
        conflictingJobKeys: duplicateCheck.conflictingRecords.map((r) => r.jobKey)
      }
    }
  }

  const effectiveRecord =
    duplicateCheck.preferredRecord &&
    matched &&
    duplicateCheck.preferredRecord.jobKey === matched.jobKey
      ? matched
      : duplicateCheck.preferredRecord ?? matched
  if (!effectiveRecord || effectiveRecord.prompt.trim().length === 0) {
    const actionCueZh = `「${displayTarget}」在校准台还没有配置筛选画像与排除红线，为避免盲打放水，已暂停主动寻源与打招呼。可让 @zp 直接只读拉取该岗渠道在招 JD 自动起草校准台初稿供您确认（免手工重填），或打开左下角「校准台」点「AI 起草」自动带入在招 JD 后保存再开跑；收件箱查信与下载已有附件可正常使用。`
    return {
      allowed: false,
      code: JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
      matched: null,
      message: actionCueZh,
      actionCueZh,
      details: {
        action: params.action,
        platform: params.platform,
        jobId: cleanJobId,
        jobTitle: effectiveTitle,
        promptRevision: 'missing'
      }
    }
  }

  const quality = assessJobPromptQuality(effectiveRecord.prompt, effectiveRecord.excludedCompanies)
  if (!quality.isComplete) {
    const statusLabel =
      effectiveRecord.calibrationStatus === 'calibrated'
        ? '已定稿（残缺）'
        : effectiveRecord.calibrationStatus === 'draft'
          ? '草稿（残缺）'
          : '校准中（残缺）'
    const reasonsText = quality.missingReasons.join('；')
    const promptRevision = `${effectiveRecord.jobKey}:v${effectiveRecord.version ?? 1}@${effectiveRecord.updatedAt}`
    const actionCueZh = `「${effectiveRecord.jobTitle}」当前的校准台画像为${statusLabel}（${reasonsText}），为防止漏掉核心门槛或放水凑数，已暂停主动寻源与打招呼。可让 @zp 自动拉取该岗在招 JD 补全为校准台草稿供您确认，或在「校准台」点「AI 润色」自动补齐后再开跑；收件箱查信与下载已有附件不受影响。`
    return {
      allowed: false,
      code: JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
      matched: effectiveRecord,
      quality,
      message: actionCueZh,
      actionCueZh,
      details: {
        action: params.action,
        platform: params.platform,
        jobKey: effectiveRecord.jobKey,
        jobId: effectiveRecord.jobId ?? cleanJobId,
        jobTitle: effectiveRecord.jobTitle,
        calibrationStatus: effectiveRecord.calibrationStatus ?? 'calibrating',
        promptRevision,
        effectiveCharCount: quality.effectiveCharCount,
        missingReasons: quality.missingReasons
      }
    }
  }

  return {
    allowed: true,
    matched: effectiveRecord,
    quality,
    duplicateWarning: duplicateCheck.warningMessage,
    ...(duplicateCheck.shadowedLegacyAllPromptKey
      ? { shadowedLegacyAllPromptKey: duplicateCheck.shadowedLegacyAllPromptKey }
      : {})
  }
}

/**
 * Safely merges a new HR requirement articulated in chat into an existing Calibration Studio
 * prompt as a structured addendum without deleting any existing sections.
 */
export function mergeChatRequirementIntoPrompt(
  existingPrompt: string,
  chatRequirement: string
): string {
  const base = existingPrompt.trim()
  const addition = chatRequirement.trim()
  if (!addition) return base
  if (!base) return addition
  if (base.includes(addition)) return base
  const sectionHeader = '【对话补充要求（校准台草稿 · 请 HR 确认）】'
  if (base.includes(sectionHeader)) {
    return `${base}\n- ${addition}`
  }
  return `${base}\n\n${sectionHeader}\n- ${addition}`
}

export function buildCalibrationGateBlockedCliResult(
  platform: PlatformId,
  gate: PreSourcingCalibrationGateResult
): CliExecutionResult<Record<string, unknown>> {
  const code = gate.code ?? JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE
  const msg = gate.actionCueZh ?? gate.message ?? '请先在校准台完善岗位画像后再开始主动寻源或打招呼。'
  return {
    ok: false,
    exitCode: 1,
    category: 'business_error',
    data: {
      ok: false,
      platform,
      code,
      errorCode: code,
      actionCueZh: msg,
      ...(gate.details ? { details: gate.details } : {})
    },
    errorCode: code,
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
      code,
      chineseReason: msg,
      remediation: msg
    },
    durationMs: 0
  }
}

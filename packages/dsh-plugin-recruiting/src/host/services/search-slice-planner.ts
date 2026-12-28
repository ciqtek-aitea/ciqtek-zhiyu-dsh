import type { PlatformId } from '../../shared/types.js'
import type { CliExecutionResult } from './node-cli-runner.js'
import type { MinEducationRequirement, ParsedJobHardRedlines } from './candidate-hard-redline.js'

export const ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE = 'ZHILIAN_WIDE_POOL_SLICE_REQUIRED' as const
export const WIDE_POOL_FOUND_TOTAL_THRESHOLD = 5_000
export const MAX_UNSLICED_WIDE_POOL_PAGES_BEFORE_BLOCK = 3
export const ZERO_READ_SPIN_PAGE_THRESHOLD = 2

/** 1:1 aligned with `ZHILIAN_EDU_PRESET_CODES` in `node-cli-runner.ts` and upstream Zhilian `api.mjs`. */
const ZHILIAN_MIN_EDU_TO_CODES: Readonly<Record<MinEducationRequirement, readonly string[]>> = {
  doctor: ['1'],
  master: ['3', '10', '1'],
  bachelor: ['4', '3', '10', '1']
}

const MIN_EDU_LABEL_CN: Readonly<Record<MinEducationRequirement, string>> = {
  doctor: '博士',
  master: '硕士及以上',
  bachelor: '本科及以上'
}

export interface AutoAppliedSearchSlice {
  field: 'careerStatuses' | 'educations'
  value: string[]
  reason: string
}

export interface PlannedZhilianPreSearchSlices {
  patchedInput: Record<string, unknown> | undefined
  autoAppliedSlices: AutoAppliedSearchSlice[]
  notes: string[]
}

function asPlainObj(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null
  return val as Record<string, unknown>
}

function hasAnyKeyPresent(
  obj: Record<string, unknown> | null | undefined,
  keys: readonly string[]
): boolean {
  if (!obj) return false
  return keys.some((k) => Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined)
}

/**
 * Deterministically plans safe pre-search filter slices for Zhilian based on Calibration Studio
 * hard redlines (`requireResignedOnly`, `minEducation`).
 *
 * Strict anti-false-positive & zero-miss guarantees:
 * 1. NEVER overrides an explicitly provided caller filter (including explicit `careerStatuses: []`
 *    or `educations: []` used to widen after exhausting the priority slice).
 * 2. NEVER injects social career-status slices on campus/internship jobs (`isCampusRole === true`).
 * 3. NEVER auto-injects `expectedCityIds` (strictly preserves nationwide zero-miss search).
 */
export function planZhilianPreSearchSlices(params: {
  rules: ParsedJobHardRedlines
  rawInput?: Record<string, unknown>
}): PlannedZhilianPreSearchSlices {
  const { rules, rawInput } = params
  const autoAppliedSlices: AutoAppliedSearchSlice[] = []
  const notes: string[] = []

  const topFilters = asPlainObj(rawInput?.filters)
  const careerKeys = ['careerStatuses', 'careerStates']
  const eduKeys = [
    'educations',
    'education',
    'degree',
    'minEducation',
    'educationLabel',
    'educationLabels',
    'educationCodes',
    'educationRequirement',
    '学历',
    '学历要求'
  ]

  const callerExplicitCareer =
    hasAnyKeyPresent(rawInput, careerKeys) || hasAnyKeyPresent(topFilters, careerKeys)
  const callerExplicitEdu =
    hasAnyKeyPresent(rawInput, eduKeys) || hasAnyKeyPresent(topFilters, eduKeys)

  const injectedFilters: Record<string, unknown> = {}

  if (rules.requireResignedOnly && !rules.isCampusRole && !callerExplicitCareer) {
    const val = ['1']
    injectedFilters.careerStatuses = val
    autoAppliedSlices.push({
      field: 'careerStatuses',
      value: val,
      reason:
        '校准台明确要求「仅招已离职」，自动优先注入 careerStatuses: ["1"] 先扫离职高转化池（扫完若需放宽可显式传 careerStatuses: [] 覆盖）'
    })
    notes.push('已按校准台「仅招已离职」红线自动优先切片 careerStatuses: ["1"]')
  }

  if (rules.minEducation !== null && !callerExplicitEdu) {
    const codes = [...ZHILIAN_MIN_EDU_TO_CODES[rules.minEducation]]
    const label = MIN_EDU_LABEL_CN[rules.minEducation]
    injectedFilters.educations = codes
    autoAppliedSlices.push({
      field: 'educations',
      value: codes,
      reason: `校准台明确要求学历「${label}」，自动优先注入 educations: ${JSON.stringify(codes)} 过滤低于门槛的大池噪点（扫完若需复查可显式传 educations: [] 覆盖）`
    })
    notes.push(`已按校准台「${label}」红线自动优先切片 educations: ${JSON.stringify(codes)}`)
  }

  if (autoAppliedSlices.length === 0) {
    return {
      patchedInput: rawInput,
      autoAppliedSlices: [],
      notes: []
    }
  }

  const nextFilters = {
    ...(topFilters ?? {}),
    ...injectedFilters
  }
  const patchedInput: Record<string, unknown> = {
    ...(rawInput ?? {}),
    filters: nextFilters
  }

  return {
    patchedInput,
    autoAppliedSlices,
    notes
  }
}

export function hasEffectiveSearchSlice(filters?: Record<string, unknown> | null): boolean {
  if (!filters) return false
  const nonEmptyArray = (v: unknown): boolean => Array.isArray(v) && v.length > 0
  const nonEmptyScalar = (v: unknown): boolean =>
    (typeof v === 'string' && v.trim().length > 0) || typeof v === 'number'

  if (nonEmptyArray(filters.careerStatuses) || nonEmptyArray(filters.careerStates)) return true
  if (nonEmptyArray(filters.educations) || nonEmptyScalar(filters.education)) {
    if (typeof filters.education === 'string' && filters.education.trim() === '不限') {
      // "不限" is not a slice
    } else {
      return true
    }
  }
  if (nonEmptyArray(filters.workYears) || nonEmptyScalar(filters.workYears)) return true
  if (nonEmptyArray(filters.graduationYears) || nonEmptyScalar(filters.graduationYears)) return true
  if (nonEmptyArray(filters.schoolTypes) || nonEmptyArray(filters.schoolNatures)) return true
  if (
    typeof filters.activeTime === 'string' &&
    filters.activeTime.trim().length > 0 &&
    filters.activeTime.trim() !== '不限'
  ) {
    return true
  }
  return false
}

export interface SearchSliceDirective {
  code: string
  foundTotal: number | null
  pageNo: number
  isUnslicedWidePool: boolean
  consecutiveZeroReadPages: number
  recommendedFilters: Record<string, unknown>
  recommendedStepsZh: string[]
  messageZh: string
}

export interface WidePoolSliceFeedbackResult {
  directive: SearchSliceDirective | null
  shouldBlockUnslicedNextPage: boolean
}

/**
 * Evaluates post-search wide-pool conditions (`foundTotal > 5000` without slices, or consecutive
 * zero-resume-read pages) and generates actionable, tenant-neutral slicing directives.
 */
export function evaluateWidePoolSliceFeedback(params: {
  platform: PlatformId
  foundTotal: number | null
  appliedFilters?: Record<string, unknown> | null
  rules: ParsedJobHardRedlines
  pageNo: number
  consecutiveZeroReadPages: number
  allowUnslicedWidePool?: boolean
}): WidePoolSliceFeedbackResult {
  const { platform, foundTotal, appliedFilters, rules, pageNo, consecutiveZeroReadPages } = params
  const hasSlice = hasEffectiveSearchSlice(appliedFilters)
  const isWidePool =
    typeof foundTotal === 'number' &&
    Number.isFinite(foundTotal) &&
    foundTotal > WIDE_POOL_FOUND_TOTAL_THRESHOLD
  const isUnslicedWidePool = isWidePool && !hasSlice
  const isSpinning = consecutiveZeroReadPages >= ZERO_READ_SPIN_PAGE_THRESHOLD

  if (!isUnslicedWidePool && !isSpinning) {
    return { directive: null, shouldBlockUnslicedNextPage: false }
  }

  const recommendedFilters: Record<string, unknown> = {}
  const recommendedStepsZh: string[] = []

  if (rules.requireResignedOnly && !rules.isCampusRole) {
    recommendedFilters.careerStatuses = ['1']
    recommendedStepsZh.push('优先切片离职状态：filters.careerStatuses = ["1"]（离职-随时到岗）')
  }
  if (rules.minEducation !== null) {
    const codes = [...ZHILIAN_MIN_EDU_TO_CODES[rules.minEducation]]
    recommendedFilters.educations = codes
    recommendedStepsZh.push(
      `按校准台学历硬门槛切片（${MIN_EDU_LABEL_CN[rules.minEducation]}）：filters.educations = ${JSON.stringify(codes)}`
    )
  }
  if (recommendedStepsZh.length === 0) {
    if (rules.isCampusRole) {
      recommendedStepsZh.push(
        '校招岗请按届别（graduationYears）或学历（educations）切片，绝不盲锁社招在职状态或城市'
      )
    } else {
      recommendedStepsZh.push(
        '请按「学历（博士/硕士/本科）→ 工作年限（workYears）→ 活跃时间（30/180/不限）」逐级切片拆成 <1000 子池后再扫，避免宽池空转'
      )
    }
  }

  const poolDesc = foundTotal !== null ? `foundTotal=${foundTotal}` : '大池'
  const reasonParts: string[] = []
  if (isUnslicedWidePool) {
    reasonParts.push(`当前搜索命中宽池（${poolDesc} > ${WIDE_POOL_FOUND_TOTAL_THRESHOLD}）且未带任何结构化切片`)
  }
  if (isSpinning) {
    reasonParts.push(`已连续 ${consecutiveZeroReadPages} 页零精读转化`)
  }

  const messageZh = `【宽池防空转切片指引】${reasonParts.join('，')}。${recommendedStepsZh.join('；')}。严禁无切片继续硬翻大池白烧步数。`

  const shouldBlockUnslicedNextPage = Boolean(
    platform === 'zhilian' &&
      isUnslicedWidePool &&
      pageNo >= MAX_UNSLICED_WIDE_POOL_PAGES_BEFORE_BLOCK &&
      (rules.requireResignedOnly || rules.minEducation !== null || isSpinning) &&
      params.allowUnslicedWidePool !== true
  )

  return {
    directive: {
      code: ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE,
      foundTotal,
      pageNo,
      isUnslicedWidePool,
      consecutiveZeroReadPages,
      recommendedFilters,
      recommendedStepsZh,
      messageZh
    },
    shouldBlockUnslicedNextPage
  }
}

interface SpinBucketState {
  consecutiveZeroReadPages: number
  lastPageFreshCards: number
  lastFoundTotal: number | null
  lastWasUnslicedWidePool: boolean
  updatedAtMs: number
}

/**
 * Lightweight per-session in-memory tracker detecting consecutive wide-pool search pages
 * yielding fresh cards with 0 resume reads (eliminating 20-page / 317-card 0-conversion spins).
 */
export class WidePoolSpinTracker {
  private readonly buckets = new Map<string, SpinBucketState>()

  private keyOf(
    sessionId: string,
    platform: PlatformId,
    accountId: string,
    jobId: string,
    keyword: string
  ): string {
    return `${sessionId}::${platform}::${accountId}::${jobId}::${keyword.trim().toLowerCase()}`
  }

  recordSearchPage(params: {
    sessionId: string
    platform: PlatformId
    accountId: string
    jobId: string
    keyword: string
    freshCards: number
    foundTotal: number | null
    isUnslicedWidePool: boolean
    nowMs?: number
  }): SpinBucketState {
    const k = this.keyOf(
      params.sessionId,
      params.platform,
      params.accountId,
      params.jobId,
      params.keyword
    )
    const prev = this.buckets.get(k)
    const nextZeroPages =
      params.freshCards > 0 ? (prev?.consecutiveZeroReadPages ?? 0) + 1 : 0
    const next: SpinBucketState = {
      consecutiveZeroReadPages: nextZeroPages,
      lastPageFreshCards: params.freshCards,
      lastFoundTotal: params.foundTotal,
      lastWasUnslicedWidePool: params.isUnslicedWidePool,
      updatedAtMs: params.nowMs ?? Date.now()
    }
    this.buckets.set(k, next)
    if (this.buckets.size > 500) {
      const oldestKey = this.buckets.keys().next().value
      if (oldestKey) this.buckets.delete(oldestKey)
    }
    return next
  }

  recordResumeRead(params: {
    sessionId: string
    platform: PlatformId
    accountId: string
    jobId?: string | null
  }): void {
    const prefix = `${params.sessionId}::${params.platform}::${params.accountId}::`
    for (const [k, state] of this.buckets.entries()) {
      if (!k.startsWith(prefix)) continue
      if (params.jobId && !k.startsWith(`${prefix}${params.jobId}::`)) continue
      state.consecutiveZeroReadPages = 0
    }
  }

  getState(
    sessionId: string,
    platform: PlatformId,
    accountId: string,
    jobId: string,
    keyword: string
  ): SpinBucketState | null {
    return (
      this.buckets.get(this.keyOf(sessionId, platform, accountId, jobId, keyword)) ?? null
    )
  }
}

export function buildWidePoolSliceBlockedCliResult(
  directive: SearchSliceDirective
): CliExecutionResult<Record<string, unknown>> {
  return {
    ok: false,
    exitCode: 1,
    category: 'business_error',
    data: {
      ok: false,
      errorCode: ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE,
      searchSliceDirective: directive
    },
    errorCode: ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE,
    errorMessage: directive.messageZh,
    rawStdout: '',
    rawStderr: directive.messageZh,
    signal: {
      exitCode: 1,
      category: 'business_error',
      kind: 'business_error',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE,
      chineseReason: directive.messageZh,
      remediation: directive.recommendedStepsZh.join('；')
    },
    durationMs: 0
  }
}

import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type CalibrationNoteOrigin,
  type CalibrationNoteSource,
  type JobPromptPlatform,
  type PlatformId
} from './types.js'

const SINGLE_PLATFORM_SET = new Set<string>(['liepin', 'boss', 'zhilian', '51job'])

export function isSinglePlatformIdShared(
  platform: JobPromptPlatform | string | null | undefined
): platform is PlatformId {
  return typeof platform === 'string' && SINGLE_PLATFORM_SET.has(platform)
}

export function normalizeCalibrationTitle(title: string | null | undefined): string {
  return typeof title === 'string' ? title.trim().replace(/\s+/g, ' ').toLowerCase() : ''
}

export function normalizeAccountScopeId(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

export function normalizeOptionalAccountId(accountId?: string | null): string | null {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  if (!clean || clean === 'all') return null
  return clean
}

export function formatCalibrationPlatformLabel(platform: JobPromptPlatform): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
    case 'all':
      return '全平台通用'
  }
}

export interface ParsedCalibrationJobKey {
  raw: string
  isUnifiedAll: boolean
  platform: PlatformId | null
  accountId: string | null
  isSyntheticTitleKey: boolean
  /** Real platform job ID stripped of `platform:` / `platform@account:` prefix, or null if unified/synthetic/empty. */
  comparableRealJobId: string | null
}

/**
 * Parses a jobKey across unified (`all:title:...`), account-scoped (`boss@boss_acc_1:BK1`),
 * legacy single-platform (`zhilian:CC...`), synthetic title (`boss:title:...`), and raw ID (`BK1`) forms.
 */
export function parseCalibrationJobKey(jobKey?: string | null): ParsedCalibrationJobKey | null {
  const raw = typeof jobKey === 'string' ? jobKey.trim() : ''
  if (!raw) return null

  if (raw.startsWith('all:')) {
    return {
      raw,
      isUnifiedAll: true,
      platform: null,
      accountId: null,
      isSyntheticTitleKey: raw.startsWith('all:title:'),
      comparableRealJobId: null
    }
  }

  const prefixed = /^(liepin|boss|zhilian|51job)(?:@([^:]+))?:(.*)$/.exec(raw)
  if (prefixed) {
    const platform = prefixed[1] as PlatformId
    const accountId = prefixed[2]?.trim() || null
    const rest = (prefixed[3] ?? '').trim()
    const isSyntheticTitleKey = !rest || rest.startsWith('title:')
    return {
      raw,
      isUnifiedAll: false,
      platform,
      accountId,
      isSyntheticTitleKey,
      comparableRealJobId: isSyntheticTitleKey ? null : rest
    }
  }

  if (raw.startsWith('title:')) {
    return {
      raw,
      isUnifiedAll: false,
      platform: null,
      accountId: null,
      isSyntheticTitleKey: true,
      comparableRealJobId: null
    }
  }

  return {
    raw,
    isUnifiedAll: false,
    platform: null,
    accountId: null,
    isSyntheticTitleKey: false,
    comparableRealJobId: raw
  }
}

export interface ResolvedTargetCalibrationScope {
  jobTitle: string
  normJobTitle: string
  /** True when target is an explicit unified cross-platform prompt (`all:title:...` without single-platform lock). */
  isUnifiedAll: boolean
  /** Single platform lock if target is single-platform; null when cross-platform unified. */
  platform: PlatformId | null
  /** Explicit accountId lock if bound to a specific account; null when account is not explicitly bound. */
  accountId: string | null
  /** Comparable real platform jobId when target is single-platform and carries a real job ID. */
  comparableRealJobId: string | null
  parsedJobKey: ParsedCalibrationJobKey | null
}

export type ResolveTargetCalibrationScopeResult =
  | { ok: true; scope: ResolvedTargetCalibrationScope }
  | { ok: false; code: 'FEEDBACK_JOB_MISMATCH' | 'VALIDATION_ERROR'; message: string }

/**
 * Single source of truth for resolving calibration target scope shared by frontend & backend.
 * Detects conflicting `(jobKey, platform, accountId)` combinations fail-closed.
 */
export function resolveTargetCalibrationScope(input: {
  jobKey?: string | null
  jobTitle: string
  platform?: JobPromptPlatform | null
  accountId?: string | null
  jobId?: string | null
}): ResolveTargetCalibrationScopeResult {
  const jobTitle = input.jobTitle.trim()
  const normJobTitle = normalizeCalibrationTitle(jobTitle)
  if (!normJobTitle) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: '目标岗位名称不能为空。'
    }
  }

  const parsedJobKey = parseCalibrationJobKey(input.jobKey)
  const explicitPlatform: PlatformId | null = isSinglePlatformIdShared(input.platform)
    ? input.platform
    : null
  const explicitAccountId = normalizeOptionalAccountId(input.accountId)

  if (parsedJobKey?.platform && explicitPlatform && parsedJobKey.platform !== explicitPlatform) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `目标岗位标识冲突：岗位键属于「${formatCalibrationPlatformLabel(parsedJobKey.platform)}」，但请求指定平台为「${formatCalibrationPlatformLabel(explicitPlatform)}」，已拦截以防跨平台污染。`
    }
  }

  if (
    parsedJobKey?.accountId &&
    explicitAccountId &&
    normalizeAccountScopeId(parsedJobKey.accountId) !== normalizeAccountScopeId(explicitAccountId)
  ) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `目标账号标识冲突：岗位键绑定账号「${parsedJobKey.accountId}」，但请求指定账号为「${explicitAccountId}」，已拦截以防跨账号污染。`
    }
  }

  const resolvedPlatform: PlatformId | null = explicitPlatform ?? parsedJobKey?.platform ?? null
  const isUnifiedAll =
    !resolvedPlatform && (Boolean(parsedJobKey?.isUnifiedAll) || input.platform === 'all' || !parsedJobKey)
  const resolvedAccountId: string | null =
    explicitAccountId !== null
      ? normalizeAccountScopeId(explicitAccountId)
      : parsedJobKey?.accountId
        ? normalizeAccountScopeId(parsedJobKey.accountId)
        : null

  const cleanJobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
  const comparableRealJobId: string | null = !isUnifiedAll
    ? (parsedJobKey?.comparableRealJobId ?? (cleanJobId && !cleanJobId.startsWith('title:') ? cleanJobId : null))
    : null

  return {
    ok: true,
    scope: {
      jobTitle,
      normJobTitle,
      isUnifiedAll,
      platform: resolvedPlatform,
      accountId: resolvedAccountId,
      comparableRealJobId,
      parsedJobKey
    }
  }
}

/**
 * Checks whether a sample's jobKey conflicts with the target's comparable real platform job ID.
 * Preserves legal mappings between:
 * - unified `all:title:...` target and any platform jobKey
 * - raw ID (`BK1`), legacy (`boss:BK1`), and account-scoped (`boss@boss_acc_1:BK1`)
 * - synthetic `*:title:...` keys
 */
export function isComparableRealJobIdConflict(params: {
  targetRealJobId: string | null
  targetPlatform: PlatformId | null
  sampleJobKey?: string | null
  samplePlatform?: PlatformId | null
}): boolean {
  const { targetRealJobId, targetPlatform, sampleJobKey, samplePlatform } = params
  if (!targetRealJobId) return false
  const parsedSample = parseCalibrationJobKey(sampleJobKey)
  if (!parsedSample || parsedSample.isUnifiedAll || !parsedSample.comparableRealJobId) {
    return false
  }
  const effectiveSamplePlatform = samplePlatform ?? parsedSample.platform
  if (targetPlatform && effectiveSamplePlatform && targetPlatform !== effectiveSamplePlatform) {
    return true
  }
  return parsedSample.comparableRealJobId !== targetRealJobId
}

/**
 * Read-only classifier distinguishing:
 * - `'hr_manual'`: confirmed HR manual note (typed or selected quick-reason chip, or non-matching text)
 * - `'legacy_copied_ai'`: historical bug where clicking a quick button copied AI `draftReason` verbatim into `calibrationNote` without an explicit HR write marker
 * - `'none'`: no calibration note provided
 */
export function resolveCalibrationNoteOrigin(input: {
  calibrationNote?: string | null
  draftReason?: string | null
  aiReason?: string | null
  calibrationNoteSource?: CalibrationNoteSource | null
  noteOrigin?: CalibrationNoteOrigin | null
  source?: 'hr_calibration' | 'zhiyu_business_reject'
}): CalibrationNoteOrigin {
  if (input.source === 'zhiyu_business_reject') {
    return (input.calibrationNote ?? '').trim() ? 'hr_manual' : 'none'
  }
  if (
    input.noteOrigin === 'hr_manual' ||
    input.noteOrigin === 'legacy_copied_ai' ||
    input.noteOrigin === 'none'
  ) {
    return input.noteOrigin
  }
  const cleanNote = (input.calibrationNote ?? '').trim()
  if (!cleanNote) return 'none'
  if (input.calibrationNoteSource === 'hr_manual') return 'hr_manual'
  const cleanAi = (input.draftReason ?? input.aiReason ?? '').trim()
  if (cleanAi && cleanNote === cleanAi) {
    return 'legacy_copied_ai'
  }
  return 'hr_manual'
}

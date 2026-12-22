import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type AvailableJobOption,
  type CalibrationFeedbackItem,
  type CalibrationTargetRef,
  type ChannelControlState,
  type ConfiguredAccountsByPlatform,
  type HistoricalStandardEntry,
  type HumanCalibrationVerdict,
  type JobCalibrationStatus,
  type JobPromptBoundFrom,
  type JobPromptPlatform,
  type JobPromptRecord,
  type JobZhiyuConversionSummary,
  type PlatformId,
  type PlatformKeywordsMap,
  type ReviewCandidate,
  type ZhiyuRejectFeedbackSample
} from '../../shared/types.js'
import {
  formatPlatformAccountCompact,
  isMultiAccountPlatform,
  normalizeAccountId,
  resolveEffectiveAccountDisplayName
} from '../../shared/account-display.js'
import {
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope
} from '../../shared/calibration-scope.js'
export {
  isComparableRealJobIdConflict,
  parseCalibrationJobKey,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope
} from '../../shared/calibration-scope.js'
export {
  computeRoleSimilarity,
  normalizeRoleCore,
  recommendHistoricalStandards,
  tokenizeRoleCore
} from '../../shared/historical-standard-match.js'

export interface DiffLine {
  type: 'same' | 'add' | 'remove'
  text: string
  oldLineNo: number | null
  newLineNo: number | null
}

export interface DiffStats {
  added: number
  removed: number
  unchanged: number
}

export interface CalibrationMetrics {
  total: number
  calibratedCount: number
  alignedCount: number
  falsePositiveCount: number
  falseNegativeCount: number
  mismatchCount: number
  agreementRate: number | null
}

export const EMPTY_CALIBRATION_METRICS: CalibrationMetrics = {
  total: 0,
  calibratedCount: 0,
  alignedCount: 0,
  falsePositiveCount: 0,
  falseNegativeCount: 0,
  mismatchCount: 0,
  agreementRate: null
}

export interface CalibrationFeedbackScopeOptions {
  platform?: PlatformId | 'all' | null
  accountId?: string | null
  jobKey?: string | null
  jobId?: string | null
  /** When true on an account-less single-platform legacy record, refuses to silently merge multi-account samples. */
  disallowMultiAccountMerge?: boolean
  maxItems?: number
}

export interface CalibrationFeedbackBreakdown {
  zhiyuReject: number
  falsePositive: number
  falseNegative: number
  aligned: number
}

export interface CalibrationFeedbackCollection {
  items: CalibrationFeedbackItem[]
  totalCount: number
  selectedCount: number
  truncated: boolean
  /** Breakdown of the selected slice (<= maxItems) */
  breakdown: CalibrationFeedbackBreakdown
  /** Full breakdown across ALL matching samples BEFORE slicing */
  fullBreakdown: CalibrationFeedbackBreakdown
  totalDisagreements: number
  totalFalsePositive: number
  totalFalseNegative: number
  totalAligned: number
  selectedFalsePositive: number
  selectedFalseNegative: number
  selectedAligned: number
  excludedUnattributedCount?: number
  ambiguousMultiAccountBlocked?: boolean
}

export interface UnifiedJobTargetResolution {
  entry: UnifiedJobEntry | null
  ambiguous: UnifiedJobEntry[]
}

export const QUICK_CALIBRATION_REASONS: readonly string[] = [
  '缺核心硬件/仪器背景',
  '偏纯软件/纯应用层',
  '经验年限或项目深度不足',
  '学历/基础条件不达标',
  '背景可迁移·AI误杀',
  '核心交付匹配度高'
]

export const CALIBRATION_PLATFORMS: readonly {
  id: PlatformId
  label: string
  badge: string
  fullLabel: string
}[] = [
  { id: 'liepin', label: '猎聘', badge: '猎', fullLabel: '猎聘' },
  { id: 'boss', label: 'BOSS', badge: 'BOSS', fullLabel: 'BOSS直聘' },
  { id: 'zhilian', label: '智联', badge: '智', fullLabel: '智联招聘' },
  { id: '51job', label: '51job', badge: '51', fullLabel: '前程无忧' }
]

export type PlatformFilterValue = 'all' | PlatformId | 'manual'

export type UnifiedJobPlatformState = 'active' | 'offline' | 'linked'

export interface UnifiedJobEntry {
  /** Unique entry identifier: equals `normTitle` for legacy single-account rows, or `${platform}@${accountId}::${normTitle}` when split per account (Plan A). */
  entryKey: string
  normTitle: string
  jobTitle: string
  masterRecord: JobPromptRecord | null
  legacyRecord: JobPromptRecord | null
  /** Deduplicated platforms in fixed order: liepin -> boss -> zhilian -> 51job */
  platforms: PlatformId[]
  /** Platforms where this job is currently synced as active */
  syncedActivePlatforms: PlatformId[]
  /** Per-platform provenance state for synced/archived/linked badges */
  platformStatus: Partial<Record<PlatformId, UnifiedJobPlatformState>>
  /** When non-null, this row represents an independent account-scoped JD (Plan A). */
  scopedPlatform?: PlatformId | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  jobId?: string | null
  /** True when the job was only created locally without any platform association */
  isManualOnly: boolean
  hasPrompt: boolean
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string | null
  boundFrom?: JobPromptBoundFrom | null
  isOfflineOnly?: boolean
}

export interface CalibrationAccountFilterOption {
  accountId: string
  label: string
  count: number
  platform?: PlatformId
  slotKey?: string
  fullLabel?: string
  isDefault?: boolean
  state?: ChannelControlState
  isLoggedOut?: boolean
}

export interface PlatformFilterCounts {
  all: number
  liepin: number
  boss: number
  zhilian: number
  '51job': number
  manual: number
}

const SINGLE_PLATFORM_SET = new Set<string>(['liepin', 'boss', 'zhilian', '51job'])

export function isSinglePlatformId(platform: JobPromptPlatform | string | null | undefined): platform is PlatformId {
  return typeof platform === 'string' && SINGLE_PLATFORM_SET.has(platform)
}

export function normalizeCalibrationTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function mergePlatformState(
  prev: UnifiedJobPlatformState | undefined,
  next: UnifiedJobPlatformState
): UnifiedJobPlatformState {
  if (prev === 'active' || next === 'active') return 'active'
  if (prev === 'offline' || next === 'offline') return 'offline'
  return 'linked'
}

function normalizeAccountScope(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

export function buildAccountScopedJobKey(
  platform: PlatformId,
  accountId: string | null | undefined,
  jobId: string | null | undefined,
  jobTitle: string
): string {
  const scope = normalizeAccountScope(accountId)
  const cleanId = (jobId ?? '').trim()
  const prefix = scope === DEFAULT_ACCOUNT_SLOT_ID ? platform : `${platform}@${scope}`
  if (cleanId) {
    return `${prefix}:${cleanId}`
  }
  const norm = normalizeCalibrationTitleKey(jobTitle)
  const slug = norm
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  let hash = 0
  for (let i = 0; i < norm.length; i += 1) {
    hash = (hash * 31 + norm.charCodeAt(i)) >>> 0
  }
  return `${prefix}:title:${slug || 'job'}-${hash.toString(16).padStart(8, '0')}`
}

export function formatJobAccountDisplayName(
  entry: {
    platform?: JobPromptPlatform | null
    accountName?: string | null
    accountLabel?: string | null
    accountDisplayName?: string | null
    accountId?: string | null
  },
  configuredAccounts?: ConfiguredAccountsByPlatform | null
): string {
  if (entry.platform && isSinglePlatformId(entry.platform)) {
    return resolveEffectiveAccountDisplayName({
      platform: entry.platform,
      accountId: entry.accountId,
      accountName: entry.accountName,
      accountLabel: entry.accountLabel,
      accountDisplayName: entry.accountDisplayName,
      configuredAccounts
    })
  }
  const explicitDisplay = entry.accountDisplayName?.trim()
  if (explicitDisplay) return explicitDisplay
  const name = entry.accountName?.trim()
  if (name) return name
  const label = entry.accountLabel?.trim()
  if (label) return label
  const id = entry.accountId?.trim()
  if (!id || id === DEFAULT_ACCOUNT_SLOT_ID) return '主账号'
  return id
}

/**
 * Deduplicates and aggregates job prompts & availableJobs into unified job entries.
 *
 * Plan A (multi-account JD independence):
 * - Whenever a platform has >= 2 distinct accounts OR any non-default `accountId`,
 *   each `(platform, accountId, normTitle)` becomes its own independent row so same-name
 *   JDs across accounts NEVER merge or overwrite each other.
 * - Single-account legacy data (only `default` or empty `accountId`) preserves exact
 *   1-master-per-jobTitle aggregation (`entryKey === normTitle`).
 */
export function aggregateUnifiedJobs(
  items: readonly JobPromptRecord[],
  availableJobs: readonly AvailableJobOption[],
  configuredAccounts?: ConfiguredAccountsByPlatform | null
): UnifiedJobEntry[] {
  // Detect platforms that have multi-account config (>=2 slots) OR multi-account / non-default data
  const accountsByPlatform = new Map<PlatformId, Set<string>>()
  const multiAccountPlatforms = new Set<PlatformId>()
  const trackPlatformAccount = (platform: JobPromptPlatform, accountId?: string | null) => {
    if (!isSinglePlatformId(platform)) return
    const acc = normalizeAccountScope(accountId)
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
  if (configuredAccounts) {
    for (const p of CALIBRATION_PLATFORMS) {
      if (isMultiAccountPlatform(p.id, configuredAccounts, accountsByPlatform.get(p.id))) {
        multiAccountPlatforms.add(p.id)
      }
    }
  }

  const map = new Map<string, UnifiedJobEntry>()
  const platformSets = new Map<string, Set<PlatformId>>()

  const ensure = (
    jobTitle: string,
    scope?: {
      platform: PlatformId
      accountId: string
      accountLabel?: string | null
      accountName?: string | null
      jobId?: string | null
    }
  ): UnifiedJobEntry | null => {
    const clean = jobTitle.trim()
    if (!clean) return null
    const norm = normalizeCalibrationTitleKey(clean)
    const entryKey = scope ? `${scope.platform}@${scope.accountId}::${norm}` : norm
    let entry = map.get(entryKey)
    if (!entry) {
      entry = {
        entryKey,
        normTitle: norm,
        jobTitle: clean,
        masterRecord: null,
        legacyRecord: null,
        platforms: [],
        syncedActivePlatforms: [],
        platformStatus: {},
        ...(scope
          ? {
              scopedPlatform: scope.platform,
              accountId: scope.accountId,
              accountLabel: scope.accountLabel ?? null,
              accountName: scope.accountName ?? null,
              jobId: scope.jobId ?? null
            }
          : {}),
        isManualOnly: true,
        hasPrompt: false,
        calibrationStatus: 'draft',
        version: 0,
        updatedAt: null
      }
      map.set(entryKey, entry)
      platformSets.set(entryKey, new Set<PlatformId>())
    } else if (scope) {
      if (!entry.accountLabel && scope.accountLabel) entry.accountLabel = scope.accountLabel
      if (!entry.accountName && scope.accountName) entry.accountName = scope.accountName
      if (!entry.jobId && scope.jobId) entry.jobId = scope.jobId
    }
    return entry
  }

  for (const item of items) {
    const isScoped = isSinglePlatformId(item.platform) && multiAccountPlatforms.has(item.platform)
    const entry = ensure(
      item.jobTitle,
      isScoped && isSinglePlatformId(item.platform)
        ? {
            platform: item.platform,
            accountId: normalizeAccountScope(item.accountId),
            accountLabel: item.accountLabel ?? null,
            accountName: item.accountName ?? null,
            jobId: item.jobId ?? null
          }
        : undefined
    )
    if (!entry) continue
    if (item.platform === 'all') {
      if (
        !entry.masterRecord ||
        Date.parse(item.updatedAt) >= Date.parse(entry.masterRecord.updatedAt)
      ) {
        entry.masterRecord = item
      }
    } else if (isSinglePlatformId(item.platform)) {
      if (isScoped) {
        if (
          !entry.masterRecord ||
          Date.parse(item.updatedAt) >= Date.parse(entry.masterRecord.updatedAt)
        ) {
          entry.masterRecord = item
        }
      } else if (
        !entry.legacyRecord ||
        Date.parse(item.updatedAt) > Date.parse(entry.legacyRecord.updatedAt)
      ) {
        entry.legacyRecord = item
      }
      platformSets.get(entry.entryKey)!.add(item.platform)
      const state: UnifiedJobPlatformState =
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
  }

  for (const opt of availableJobs) {
    const isScoped = isSinglePlatformId(opt.platform) && multiAccountPlatforms.has(opt.platform)
    const entry = ensure(
      opt.jobTitle,
      isScoped && isSinglePlatformId(opt.platform)
        ? {
            platform: opt.platform,
            accountId: normalizeAccountScope(opt.accountId),
            accountLabel: opt.accountLabel ?? null,
            accountName: opt.accountName ?? null,
            jobId: opt.jobId ?? null
          }
        : undefined
    )
    if (!entry) continue
    if (isSinglePlatformId(opt.platform)) {
      platformSets.get(entry.entryKey)!.add(opt.platform)
      const state: UnifiedJobPlatformState =
        opt.jobStatus === 'active' ||
        opt.source === 'live_liepin' ||
        opt.source === 'live_platform'
          ? 'active'
          : opt.jobStatus === 'offline'
            ? 'offline'
            : 'linked'
      entry.platformStatus[opt.platform] = mergePlatformState(
        entry.platformStatus[opt.platform],
        state
      )
    }
  }

  for (const entry of map.values()) {
    const pSet = platformSets.get(entry.entryKey)!
    entry.platforms = CALIBRATION_PLATFORMS.map((p) => p.id).filter((id) => pSet.has(id))
    entry.syncedActivePlatforms = entry.platforms.filter(
      (id) => entry.platformStatus[id] === 'active'
    )
    entry.isManualOnly = entry.platforms.length === 0

    const primary = entry.masterRecord ?? entry.legacyRecord
    entry.hasPrompt = Boolean(primary && primary.prompt.trim().length > 0)
    entry.calibrationStatus =
      primary?.calibrationStatus ?? (entry.hasPrompt ? 'calibrating' : 'draft')
    entry.version = primary?.version ?? (entry.hasPrompt ? 1 : 0)
    entry.updatedAt = primary?.updatedAt ?? null
    entry.boundFrom = primary?.boundFrom ?? null
    entry.isOfflineOnly =
      !entry.isManualOnly &&
      entry.platforms.length > 0 &&
      entry.platforms.every((pid) => entry.platformStatus[pid] === 'offline')
  }

  const rank = (s: JobCalibrationStatus) => (s === 'calibrating' ? 0 : s === 'calibrated' ? 1 : 2)
  return [...map.values()].sort((a, b) => {
    if (a.hasPrompt !== b.hasPrompt) return a.hasPrompt ? -1 : 1
    const rDiff = rank(a.calibrationStatus) - rank(b.calibrationStatus)
    if (rDiff !== 0) return rDiff
    const titleDiff = a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
    if (titleDiff !== 0) return titleDiff
    return (a.accountId ?? '').localeCompare(b.accountId ?? '', 'zh-CN')
  })
}

export function computeAccountFilterOptions(
  jobs: readonly UnifiedJobEntry[],
  platform: PlatformFilterValue,
  configuredAccounts?: ConfiguredAccountsByPlatform | null,
  options?: {
    historicalStandards?: readonly HistoricalStandardEntry[]
    section?: 'active' | 'historical'
    enabledPlatforms?: readonly PlatformId[]
  }
): CalibrationAccountFilterOption[] {
  const section = options?.section ?? 'active'
  const historicalStandards = options?.historicalStandards ?? []
  const enabledPlatforms: readonly PlatformId[] =
    options?.enabledPlatforms && options.enabledPlatforms.length > 0
      ? options.enabledPlatforms
      : CALIBRATION_PLATFORMS.map((p) => p.id)

  if (platform === 'manual') return []

  const targetPlatforms: readonly PlatformId[] =
    platform === 'all' ? enabledPlatforms : isSinglePlatformId(platform) ? [platform] : []

  // Legacy 2-arg call without configuredAccounts on 'all' keeps returning [] unless configured/observed multi-account
  if (platform === 'all' && !configuredAccounts && !options) {
    return []
  }

  const countBySlotKey = new Map<string, number>()
  const observedByPlatform = new Map<PlatformId, Set<string>>()
  const observedMetaBySlotKey = new Map<
    string,
    { accountName?: string | null; accountLabel?: string | null; accountDisplayName?: string | null }
  >()

  const trackObserved = (
    plat: PlatformId,
    accountId: string | null | undefined,
    meta: {
      accountName?: string | null
      accountLabel?: string | null
      accountDisplayName?: string | null
    },
    incrementCount: boolean
  ) => {
    const accId = normalizeAccountId(accountId)
    let set = observedByPlatform.get(plat)
    if (!set) {
      set = new Set<string>()
      observedByPlatform.set(plat, set)
    }
    set.add(accId)
    const slotKey = `${plat}:${accId}`
    if (incrementCount) {
      countBySlotKey.set(slotKey, (countBySlotKey.get(slotKey) ?? 0) + 1)
    }
    if (!observedMetaBySlotKey.has(slotKey)) {
      observedMetaBySlotKey.set(slotKey, { ...meta })
    } else {
      const prev = observedMetaBySlotKey.get(slotKey)!
      if (!prev.accountName && meta.accountName) prev.accountName = meta.accountName
      if (!prev.accountLabel && meta.accountLabel) prev.accountLabel = meta.accountLabel
      if (!prev.accountDisplayName && meta.accountDisplayName) {
        prev.accountDisplayName = meta.accountDisplayName
      }
    }
  }

  for (const job of jobs) {
    if (job.scopedPlatform && isSinglePlatformId(job.scopedPlatform)) {
      trackObserved(
        job.scopedPlatform,
        job.accountId,
        { accountName: job.accountName, accountLabel: job.accountLabel },
        section === 'active'
      )
    } else {
      for (const p of job.platforms) {
        trackObserved(
          p,
          job.accountId,
          { accountName: job.accountName, accountLabel: job.accountLabel },
          section === 'active'
        )
      }
    }
  }
  for (const hist of historicalStandards) {
    if (isSinglePlatformId(hist.platform)) {
      trackObserved(
        hist.platform,
        hist.accountId,
        {
          accountName: hist.accountName,
          accountLabel: hist.accountLabel,
          accountDisplayName: hist.accountDisplayName
        },
        section === 'historical'
      )
    }
  }

  const result: CalibrationAccountFilterOption[] = []
  for (const plat of targetPlatforms) {
    const obsSet = observedByPlatform.get(plat)
    if (!isMultiAccountPlatform(plat, configuredAccounts, obsSet)) continue

    const seenAccountIds = new Set<string>()
    const configuredSlots = configuredAccounts?.[plat] ?? []
    for (const slot of configuredSlots) {
      const accId = normalizeAccountId(slot.accountId)
      if (seenAccountIds.has(accId)) continue
      seenAccountIds.add(accId)
      const slotKey = `${plat}:${accId}`
      const displayName =
        slot.displayName ||
        resolveEffectiveAccountDisplayName({
          platform: plat,
          accountId: accId,
          accountName: slot.accountName,
          accountLabel: slot.accountLabel,
          configuredAccounts
        })
      result.push({
        platform: plat,
        accountId: accId,
        slotKey,
        label: displayName,
        fullLabel: formatPlatformAccountCompact(plat, displayName),
        count: countBySlotKey.get(slotKey) ?? 0,
        isDefault: slot.isDefault ?? accId === DEFAULT_ACCOUNT_SLOT_ID,
        state: slot.state,
        isLoggedOut: slot.state === 'logged_out'
      })
    }

    if (obsSet) {
      const extraIds = [...obsSet].filter((id) => !seenAccountIds.has(id)).sort((a, b) => {
        if (a === DEFAULT_ACCOUNT_SLOT_ID) return -1
        if (b === DEFAULT_ACCOUNT_SLOT_ID) return 1
        return a.localeCompare(b, 'zh-CN')
      })
      for (const accId of extraIds) {
        seenAccountIds.add(accId)
        const slotKey = `${plat}:${accId}`
        const meta = observedMetaBySlotKey.get(slotKey)
        const displayName = resolveEffectiveAccountDisplayName({
          platform: plat,
          accountId: accId,
          accountName: meta?.accountName,
          accountLabel: meta?.accountLabel,
          accountDisplayName: meta?.accountDisplayName,
          configuredAccounts
        })
        result.push({
          platform: plat,
          accountId: accId,
          slotKey,
          label: displayName,
          fullLabel: formatPlatformAccountCompact(plat, displayName),
          count: countBySlotKey.get(slotKey) ?? 0,
          isDefault: accId === DEFAULT_ACCOUNT_SLOT_ID,
          state: 'human_gui',
          isLoggedOut: false
        })
      }
    }
  }

  return result
}

export function filterUnifiedJobsByAccount(
  jobs: readonly UnifiedJobEntry[],
  accountFilter: string
): UnifiedJobEntry[] {
  const clean = accountFilter.trim()
  if (!clean || clean === 'all') return [...jobs]
  if (clean.includes(':')) {
    const [plat, accId] = clean.split(':')
    const normAcc = normalizeAccountScope(accId)
    return jobs.filter((j) => {
      const matchesPlat = j.scopedPlatform ? j.scopedPlatform === plat : j.platforms.includes(plat as PlatformId)
      return matchesPlat && normalizeAccountScope(j.accountId) === normAcc
    })
  }
  return jobs.filter((j) => normalizeAccountScope(j.accountId) === clean)
}

export function filterHistoricalStandardsByAccount(
  standards: readonly HistoricalStandardEntry[],
  accountFilter: string
): HistoricalStandardEntry[] {
  const clean = accountFilter.trim()
  if (!clean || clean === 'all') return [...standards]
  if (clean.includes(':')) {
    const [plat, accId] = clean.split(':')
    const normAcc = normalizeAccountScope(accId)
    return standards.filter(
      (h) => h.platform === plat && normalizeAccountScope(h.accountId) === normAcc
    )
  }
  return standards.filter((h) => normalizeAccountScope(h.accountId) === clean)
}

export function computePlatformFilterCounts(
  jobs: readonly UnifiedJobEntry[]
): PlatformFilterCounts {
  const counts: PlatformFilterCounts = {
    all: jobs.length,
    liepin: 0,
    boss: 0,
    zhilian: 0,
    '51job': 0,
    manual: 0
  }
  for (const job of jobs) {
    if (job.isManualOnly) {
      counts.manual += 1
      continue
    }
    for (const p of job.platforms) {
      counts[p] += 1
    }
  }
  return counts
}

export function filterUnifiedJobsByPlatform(
  jobs: readonly UnifiedJobEntry[],
  filter: PlatformFilterValue
): UnifiedJobEntry[] {
  if (filter === 'all') return [...jobs]
  if (filter === 'manual') return jobs.filter((j) => j.isManualOnly)
  return jobs.filter((j) => j.platforms.includes(filter))
}

/**
 * Computes the selected job normTitle after switching platform filter.
 * Preserves current selection whenever there are unsaved edits or manual creation in progress.
 */
export function resolveSelectionAfterFilterChange(params: {
  filteredJobs: readonly UnifiedJobEntry[]
  currentSelectedNormTitle: string | null
  hasUnsavedEdits: boolean
  addingManual: boolean
}): string | null {
  const { filteredJobs, currentSelectedNormTitle, hasUnsavedEdits, addingManual } = params
  if (hasUnsavedEdits || addingManual) {
    return currentSelectedNormTitle
  }
  if (
    currentSelectedNormTitle &&
    filteredJobs.some(
      (j) => j.entryKey === currentSelectedNormTitle || j.normTitle === currentSelectedNormTitle
    )
  ) {
    return currentSelectedNormTitle
  }
  return filteredJobs[0]?.entryKey ?? currentSelectedNormTitle
}

export function resolveSyncTargetForFilter(filter: PlatformFilterValue): PlatformId | 'all' {
  if (filter === 'all' || filter === 'manual') return 'all'
  return filter
}

export function calibrationStatusLabel(status?: JobCalibrationStatus): string {
  switch (status) {
    case 'calibrated':
      return '已定稿·交由Bot'
    case 'calibrating':
      return '校准中'
    default:
      return '待校准'
  }
}

export function humanVerdictLabel(verdict?: HumanCalibrationVerdict | null): string {
  switch (verdict) {
    case 'aligned':
      return '认同AI'
    case 'false_positive':
      return '不合适'
    case 'false_negative':
      return '捞回'
    default:
      return '未校准'
  }
}

/**
 * Pure Myers/LCS line-based diff (zero external deps).
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const beforeLines = beforeText === '' ? [] : beforeText.replace(/\r\n/g, '\n').split('\n')
  const afterLines = afterText === '' ? [] : afterText.replace(/\r\n/g, '\n').split('\n')

  const n = beforeLines.length
  const m = afterLines.length

  if (n === 0 && m === 0) return []
  if (n === 0) {
    return afterLines.map((text, idx) => ({
      type: 'add',
      text,
      oldLineNo: null,
      newLineNo: idx + 1
    }))
  }
  if (m === 0) {
    return beforeLines.map((text, idx) => ({
      type: 'remove',
      text,
      oldLineNo: idx + 1,
      newLineNo: null
    }))
  }

  // Guard extreme line counts gracefully (fallback to simple replace diff beyond 600x600)
  if (n * m > 360_000) {
    return [
      ...beforeLines.map((text, idx) => ({
        type: 'remove' as const,
        text,
        oldLineNo: idx + 1,
        newLineNo: null
      })),
      ...afterLines.map((text, idx) => ({
        type: 'add' as const,
        text,
        oldLineNo: null,
        newLineNo: idx + 1
      }))
    ]
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    const aLine = beforeLines[i]!
    for (let j = m - 1; j >= 0; j -= 1) {
      if (aLine === afterLines[j]) {
        row[j] = nextRow[j + 1]! + 1
      } else {
        const down = nextRow[j]!
        const right = row[j + 1]!
        row[j] = down >= right ? down : right
      }
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      out.push({
        type: 'same',
        text: beforeLines[i]!,
        oldLineNo: i + 1,
        newLineNo: j + 1
      })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({
        type: 'remove',
        text: beforeLines[i]!,
        oldLineNo: i + 1,
        newLineNo: null
      })
      i += 1
    } else {
      out.push({
        type: 'add',
        text: afterLines[j]!,
        oldLineNo: null,
        newLineNo: j + 1
      })
      j += 1
    }
  }
  while (i < n) {
    out.push({ type: 'remove', text: beforeLines[i]!, oldLineNo: i + 1, newLineNo: null })
    i += 1
  }
  while (j < m) {
    out.push({ type: 'add', text: afterLines[j]!, oldLineNo: null, newLineNo: j + 1 })
    j += 1
  }
  return out
}

export function summarizeDiffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0
  let removed = 0
  let unchanged = 0
  for (const line of lines) {
    if (line.type === 'add') added += 1
    else if (line.type === 'remove') removed += 1
    else unchanged += 1
  }
  return { added, removed, unchanged }
}

/**
 * Strict multi-stage target entry resolution (Item #573 P0-4).
 * Never lets an account-scoped row hijack an explicit unified (`all:title:...`) selection,
 * and never silently picks Account 1 when multiple same-name rows cannot be disambiguated.
 */
export function resolveUnifiedJobEntryTarget(
  unifiedJobs: readonly UnifiedJobEntry[],
  target: CalibrationTargetRef | null | undefined
): UnifiedJobTargetResolution {
  if (!target || unifiedJobs.length === 0) {
    return { entry: null, ambiguous: [] }
  }

  const cleanEntryKey = target.entryKey?.trim() || ''
  if (cleanEntryKey) {
    const exactEntry = unifiedJobs.find((j) => j.entryKey === cleanEntryKey)
    if (exactEntry) return { entry: exactEntry, ambiguous: [] }
  }

  const cleanJobKey = target.jobKey?.trim() || ''
  if (cleanJobKey) {
    const exactKey = unifiedJobs.find(
      (j) => j.masterRecord?.jobKey === cleanJobKey || j.legacyRecord?.jobKey === cleanJobKey
    )
    if (exactKey) return { entry: exactKey, ambiguous: [] }
  }

  const normTitle = normalizeCalibrationTitle(target.jobTitle)
  if (!normTitle) {
    return { entry: null, ambiguous: [] }
  }

  const singlePlatform: PlatformId | null = isSinglePlatformId(target.platform)
    ? target.platform
    : null
  const cleanAccountId = normalizeOptionalAccountId(target.accountId)

  // Stage 3: explicit (normTitle + singlePlatform + accountId)
  if (singlePlatform && cleanAccountId) {
    const normAcc = normalizeAccountId(cleanAccountId)
    const exactAccount = unifiedJobs.find(
      (j) =>
        j.normTitle === normTitle &&
        (j.scopedPlatform === singlePlatform ||
          (!j.scopedPlatform && j.platforms.includes(singlePlatform))) &&
        normalizeAccountId(j.accountId) === normAcc
    )
    if (exactAccount) return { entry: exactAccount, ambiguous: [] }
  }

  // Stage 4: explicit unified target (`platform === 'all'` or `all:` jobKey) -> unified row only, NEVER hijack by account row
  const explicitlyUnified =
    target.platform === 'all' || (cleanJobKey.length > 0 && cleanJobKey.startsWith('all:'))
  if (explicitlyUnified && !cleanAccountId) {
    const unifiedRow = unifiedJobs.find(
      (j) =>
        j.normTitle === normTitle &&
        (!j.scopedPlatform || j.masterRecord?.platform === 'all')
    )
    if (unifiedRow) return { entry: unifiedRow, ambiguous: [] }
  }

  // Stage 5: (normTitle + singlePlatform) without explicit accountId
  if (singlePlatform) {
    const platMatches = unifiedJobs.filter(
      (j) =>
        j.normTitle === normTitle &&
        (j.scopedPlatform === singlePlatform ||
          (!j.scopedPlatform && j.platforms.includes(singlePlatform)))
    )
    if (platMatches.length === 1) {
      return { entry: platMatches[0]!, ambiguous: [] }
    }
    if (platMatches.length > 1) {
      return { entry: null, ambiguous: platMatches }
    }
  }

  // Stage 6: normTitle-only fallback MUST be globally unique
  const titleMatches = unifiedJobs.filter((j) => j.normTitle === normTitle)
  if (titleMatches.length === 1) {
    return { entry: titleMatches[0]!, ambiguous: [] }
  }
  if (titleMatches.length > 1) {
    return { entry: null, ambiguous: titleMatches }
  }

  return { entry: null, ambiguous: [] }
}

/**
 * Shared candidate deduplication snapshot (Item #573 P1-3).
 * Keyed by `(platform, accountId, uid)`, preferring calibrated over unreviewed entries,
 * then manual HR notes over legacy/empty notes, then newer `capturedAt`.
 */
export function dedupeCandidatesForCalibration(
  candidates: readonly ReviewCandidate[]
): ReviewCandidate[] {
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
    const key = `${cand.platform ?? ''}:${normalizeAccountScope(cand.accountId)}:${cand.uid}`
    const existing = unique.get(key)
    if (!existing || shouldReplace(existing, cand)) {
      unique.set(key, cand)
    }
  }
  return [...unique.values()]
}

/**
 * Computes live AI-vs-HR calibration KPIs over unique candidates using the shared dedup snapshot.
 */
export function computeCalibrationMetrics(
  candidates: readonly ReviewCandidate[]
): CalibrationMetrics {
  const unique = dedupeCandidatesForCalibration(candidates)

  let alignedCount = 0
  let falsePositiveCount = 0
  let falseNegativeCount = 0

  for (const c of unique) {
    if (c.humanVerdict === 'aligned') alignedCount += 1
    else if (c.humanVerdict === 'false_positive') falsePositiveCount += 1
    else if (c.humanVerdict === 'false_negative') falseNegativeCount += 1
  }

  const calibratedCount = alignedCount + falsePositiveCount + falseNegativeCount
  const mismatchCount = falsePositiveCount + falseNegativeCount
  const agreementRate =
    calibratedCount > 0 ? Math.round((alignedCount / calibratedCount) * 100) : null

  return {
    total: unique.length,
    calibratedCount,
    alignedCount,
    falsePositiveCount,
    falseNegativeCount,
    mismatchCount,
    agreementRate
  }
}

export function isCandidateJobTitleTrusted(c: Pick<ReviewCandidate, 'jobTitle' | 'jobTitleSource'>): boolean {
  if (c.jobTitleSource === 'batch_inferred') return false
  return normalizeCalibrationTitle(c.jobTitle).length > 0
}

function detectMultiAccountAmbiguityOnLegacyPlatform(
  candidates: readonly ReviewCandidate[],
  scope: { platform: PlatformId | null; accountId: string | null },
  disallowMultiAccountMerge?: boolean
): boolean {
  if (!disallowMultiAccountMerge || !scope.platform || scope.accountId) return false
  const accounts = new Set<string>()
  for (const c of candidates) {
    accounts.add(normalizeAccountScopeId(c.accountId))
    if (accounts.size > 1) return true
  }
  return false
}

/**
 * Strictly filters candidates for a single job (and platform/account/real-jobId scope).
 * Never leaks candidates with empty/null/batch-inferred `jobTitle`, and never falls back to global pool
 * when `jobTitle` is empty. Uses the shared dedup snapshot.
 */
export function filterCandidatesForCalibrationScope(
  candidates: readonly ReviewCandidate[],
  jobTitle?: string | null,
  options?: CalibrationFeedbackScopeOptions
): ReviewCandidate[] {
  const scopeRes = resolveTargetCalibrationScope({
    jobTitle: jobTitle ?? '',
    jobKey: options?.jobKey,
    platform: options?.platform,
    accountId: options?.accountId,
    jobId: options?.jobId
  })
  if (!scopeRes.ok) return []
  const scope = scopeRes.scope

  const matched: ReviewCandidate[] = []
  for (const c of candidates) {
    if (!isCandidateJobTitleTrusted(c)) continue
    if (normalizeCalibrationTitle(c.jobTitle) !== scope.normJobTitle) continue
    if (scope.platform && c.platform !== scope.platform) continue
    if (scope.accountId && normalizeAccountScopeId(c.accountId) !== scope.accountId) continue
    if (
      isComparableRealJobIdConflict({
        targetRealJobId: scope.comparableRealJobId,
        targetPlatform: scope.platform,
        sampleJobKey: c.jobKey,
        samplePlatform: c.platform
      })
    ) {
      continue
    }
    matched.push(c)
  }

  const deduped = dedupeCandidatesForCalibration(matched)
  if (
    detectMultiAccountAmbiguityOnLegacyPlatform(
      deduped,
      scope,
      options?.disallowMultiAccountMerge
    )
  ) {
    return []
  }
  return deduped
}

/**
 * Checks whether an individual feedback item belongs to the target job/platform/account/jobId scope.
 * Fail-closed: rejects empty/null/missing `jobTitle` and rejects missing `platform`/`accountId` when scoped.
 */
export function isCalibrationFeedbackItemMatchingScope(
  item: CalibrationFeedbackItem,
  jobTitle?: string | null,
  options?: CalibrationFeedbackScopeOptions
): boolean {
  const scopeRes = resolveTargetCalibrationScope({
    jobTitle: jobTitle ?? '',
    jobKey: options?.jobKey,
    platform: options?.platform,
    accountId: options?.accountId,
    jobId: options?.jobId
  })
  if (!scopeRes.ok) return false
  const scope = scopeRes.scope

  const itemJob = normalizeCalibrationTitle(item.jobTitle)
  if (!itemJob || itemJob !== scope.normJobTitle) return false

  const parsedItemKey = parseCalibrationJobKey(item.jobKey)
  const explicitItemAccount = normalizeOptionalAccountId(item.accountId)

  if (item.platform && parsedItemKey?.platform && item.platform !== parsedItemKey.platform) {
    return false
  }
  if (
    explicitItemAccount &&
    parsedItemKey?.accountId &&
    normalizeAccountScopeId(explicitItemAccount) !== normalizeAccountScopeId(parsedItemKey.accountId)
  ) {
    return false
  }

  if (scope.platform) {
    const effectivePlatform = item.platform ?? parsedItemKey?.platform ?? null
    if (!effectivePlatform || effectivePlatform !== scope.platform) return false
  }

  if (scope.accountId) {
    if (!explicitItemAccount) return false
    if (normalizeAccountScopeId(explicitItemAccount) !== scope.accountId) return false
  }

  if (
    isComparableRealJobIdConflict({
      targetRealJobId: scope.comparableRealJobId,
      targetPlatform: scope.platform,
      sampleJobKey: item.jobKey,
      samplePlatform: item.platform ?? parsedItemKey?.platform ?? null
    })
  ) {
    return false
  }

  return true
}

/**
 * Honest UI placeholder when HR recorded a verdict without writing a custom calibration note.
 */
export function formatEmptyCalibrationNotePlaceholder(
  verdict: Exclude<HumanCalibrationVerdict, 'unreviewed'>
): string {
  switch (verdict) {
    case 'false_positive':
      return 'HR 仅标不合适（未填手写理由）'
    case 'false_negative':
      return 'HR 仅标漏报（未填手写理由）'
    case 'aligned':
      return 'HR 已认同'
  }
}

export function computeCalibrationFeedbackBreakdown(
  items: readonly CalibrationFeedbackItem[]
): CalibrationFeedbackBreakdown {
  let zhiyuReject = 0
  let falsePositive = 0
  let falseNegative = 0
  let aligned = 0
  for (const fb of items) {
    if (fb.source === 'zhiyu_business_reject') {
      zhiyuReject += 1
    } else if (fb.humanVerdict === 'false_positive') {
      falsePositive += 1
    } else if (fb.humanVerdict === 'false_negative') {
      falseNegative += 1
    } else {
      aligned += 1
    }
  }
  return { zhiyuReject, falsePositive, falseNegative, aligned }
}

export function buildCalibrationFeedbackCollection(
  allSortedItems: readonly CalibrationFeedbackItem[],
  maxItems = 20,
  extra?: {
    excludedUnattributedCount?: number
    ambiguousMultiAccountBlocked?: boolean
  }
): CalibrationFeedbackCollection {
  const safeMax = Math.max(1, maxItems)
  const fullBreakdown = computeCalibrationFeedbackBreakdown(allSortedItems)
  const sliced = allSortedItems.slice(0, safeMax)
  const breakdown = computeCalibrationFeedbackBreakdown(sliced)
  return {
    items: sliced,
    totalCount: allSortedItems.length,
    selectedCount: sliced.length,
    truncated: allSortedItems.length > sliced.length,
    breakdown,
    fullBreakdown,
    totalDisagreements:
      fullBreakdown.zhiyuReject + fullBreakdown.falsePositive + fullBreakdown.falseNegative,
    totalFalsePositive: fullBreakdown.falsePositive,
    totalFalseNegative: fullBreakdown.falseNegative,
    totalAligned: fullBreakdown.aligned,
    selectedFalsePositive: breakdown.falsePositive,
    selectedFalseNegative: breakdown.falseNegative,
    selectedAligned: breakdown.aligned,
    ...(extra?.excludedUnattributedCount ? { excludedUnattributedCount: extra.excludedUnattributedCount } : {}),
    ...(extra?.ambiguousMultiAccountBlocked ? { ambiguousMultiAccountBlocked: true } : {})
  }
}

export const EMPTY_FEEDBACK_COLLECTION: CalibrationFeedbackCollection =
  buildCalibrationFeedbackCollection([])

/**
 * Extracts deduplicated, PII-safe candidate calibration feedback items (mismatches first)
 * along with pre-truncation full disagreement counts and selected-slice metadata.
 * Shares the exact same deduplication snapshot as `computeCalibrationMetrics`,
 * strictly isolates by jobTitle/platform/accountId/realJobId, and classifies legacy copied AI notes honestly.
 */
export function collectCalibrationFeedbackSummary(
  candidates: readonly ReviewCandidate[],
  jobTitle?: string | null,
  options?: CalibrationFeedbackScopeOptions
): CalibrationFeedbackCollection {
  const scopeRes = resolveTargetCalibrationScope({
    jobTitle: jobTitle ?? '',
    jobKey: options?.jobKey,
    platform: options?.platform,
    accountId: options?.accountId,
    jobId: options?.jobId
  })
  if (!scopeRes.ok) {
    return EMPTY_FEEDBACK_COLLECTION
  }
  const scope = scopeRes.scope
  const maxItems = Math.max(1, options?.maxItems ?? 20)

  // First filter without multi-account blocking so we can detect multi-account ambiguity explicitly
  const scopedRaw = filterCandidatesForCalibrationScope(candidates, jobTitle, {
    ...options,
    disallowMultiAccountMerge: false
  })
  const calibrated = scopedRaw.filter(
    (c) => Boolean(c.humanVerdict && c.humanVerdict !== 'unreviewed')
  )
  if (
    detectMultiAccountAmbiguityOnLegacyPlatform(
      calibrated,
      scope,
      options?.disallowMultiAccountMerge
    )
  ) {
    return buildCalibrationFeedbackCollection([], maxItems, {
      ambiguousMultiAccountBlocked: true
    })
  }

  const priority = (v: ReviewCandidate['humanVerdict']) =>
    v === 'false_positive' ? 0 : v === 'false_negative' ? 1 : 2

  const sorted = [...calibrated].sort(
    (a, b) => priority(a.humanVerdict) - priority(b.humanVerdict)
  )

  const allItems: CalibrationFeedbackItem[] = sorted.map((c) => {
    const noteOrigin = resolveCalibrationNoteOrigin(c)
    const cleanCalibrationNote = noteOrigin === 'hr_manual' ? (c.calibrationNote ?? '').trim() : ''
    const cleanDraftReason = (c.draftReason ?? '').trim()
    return {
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
      source: 'hr_calibration' as const
    }
  })

  return buildCalibrationFeedbackCollection(allItems, maxItems)
}

/**
 * Extracts up to 20 deduplicated, PII-safe candidate calibration feedback items (mismatches first).
 */
export function collectCalibrationFeedbackItems(
  candidates: readonly ReviewCandidate[],
  jobTitle?: string | null,
  options?: CalibrationFeedbackScopeOptions
): CalibrationFeedbackItem[] {
  return collectCalibrationFeedbackSummary(candidates, jobTitle, options).items
}

function buildFeedbackCompositeKey(item: {
  platform?: PlatformId | null
  accountId?: string | null
  uid: string
}): string {
  return `${item.platform ?? ''}:${normalizeAccountScopeId(item.accountId)}:${item.uid}`
}

/**
 * Extracts Zhiyu business-screening reject feedback items for a job and merges them
 * ahead of existing HR calibration feedback with composite `(platform, accountId, uid)` dedup,
 * preserving pre-truncation totals & breakdown and strictly isolating by platform/account/jobId.
 */
export function extractZhiyuRejectFeedbackSummary(params: {
  candidates: readonly ReviewCandidate[]
  jobTitle?: string | null
  platform?: PlatformId | 'all' | null
  accountId?: string | null
  jobKey?: string | null
  jobId?: string | null
  summarySamples?: readonly ZhiyuRejectFeedbackSample[]
  existingHrFeedback?: readonly CalibrationFeedbackItem[]
  maxItems?: number
}): CalibrationFeedbackCollection {
  const scopeRes = resolveTargetCalibrationScope({
    jobTitle: params.jobTitle ?? '',
    jobKey: params.jobKey,
    platform: params.platform,
    accountId: params.accountId,
    jobId: params.jobId
  })
  if (!scopeRes.ok) return EMPTY_FEEDBACK_COLLECTION
  const scope = scopeRes.scope
  const maxItems = Math.max(1, params.maxItems ?? 20)

  // Build trusted local lookup by `${platform}:${uid}` for unique attribution recovery
  const localByPlatformUid = new Map<string, ReviewCandidate[]>()
  for (const c of dedupeCandidatesForCalibration(params.candidates)) {
    if (!c.platform || !c.uid) continue
    const k = `${c.platform}:${c.uid}`
    const arr = localByPlatformUid.get(k)
    if (arr) arr.push(c)
    else localByPlatformUid.set(k, [c])
  }

  const businessItems: CalibrationFeedbackItem[] = []
  const seenKeys = new Set<string>()
  let excludedUnattributedCount = 0

  // Priority 1: pre-aggregated server reject samples (preserving original attribution; never stamping target title)
  for (const sample of params.summarySamples ?? []) {
    if (!sample.uid) continue
    const localMatches = sample.platform ? (localByPlatformUid.get(`${sample.platform}:${sample.uid}`) ?? []) : []
    const uniqueLocal = localMatches.length === 1 ? localMatches[0]! : null

    const resolvedPlatform: PlatformId | undefined = sample.platform ?? uniqueLocal?.platform
    const resolvedAccountId: string | null =
      normalizeOptionalAccountId(sample.accountId) ??
      (uniqueLocal ? normalizeOptionalAccountId(uniqueLocal.accountId) : null)
    const resolvedJobTitle: string | undefined =
      sample.jobTitle?.trim() ||
      (uniqueLocal && isCandidateJobTitleTrusted(uniqueLocal)
        ? uniqueLocal.jobTitle!.trim()
        : undefined)
    const resolvedJobKey: string | null =
      sample.jobKey ?? (uniqueLocal ? uniqueLocal.jobKey ?? null : null)

    // Strict attribution gate: never allow unattributable business samples into scoped targets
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
      if (normalizeAccountScopeId(resolvedAccountId) !== scope.accountId) {
        continue
      }
    }
    if (
      isComparableRealJobIdConflict({
        targetRealJobId: scope.comparableRealJobId,
        targetPlatform: scope.platform,
        sampleJobKey: resolvedJobKey,
        samplePlatform: resolvedPlatform ?? null
      })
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

  // Priority 2: candidate-level snapshots attached to visible scoped candidates
  const scopedCandidates = filterCandidatesForCalibrationScope(params.candidates, params.jobTitle, {
    platform: params.platform,
    accountId: params.accountId,
    jobKey: params.jobKey,
    jobId: params.jobId
  })
  for (const c of scopedCandidates) {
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

  // Merge existing HR calibration samples after business reject samples with composite dedup
  const merged: CalibrationFeedbackItem[] = [...businessItems]
  for (const hrItem of params.existingHrFeedback ?? []) {
    if (
      !isCalibrationFeedbackItemMatchingScope(hrItem, params.jobTitle, {
        platform: params.platform,
        accountId: params.accountId,
        jobKey: params.jobKey,
        jobId: params.jobId
      })
    ) {
      continue
    }
    const dedupeKey = buildFeedbackCompositeKey({
      platform: hrItem.platform ?? null,
      accountId: hrItem.accountId ?? null,
      uid: hrItem.uid
    })
    if (seenKeys.has(dedupeKey)) continue
    seenKeys.add(dedupeKey)
    merged.push({
      ...hrItem,
      source: hrItem.source ?? 'hr_calibration'
    })
  }

  return buildCalibrationFeedbackCollection(merged, maxItems, {
    excludedUnattributedCount
  })
}

/**
 * Extracts Zhiyu business-screening reject feedback items for a job and merges them
 * ahead of existing HR calibration feedback (deduplicated by platform+account+uid, capped at 20).
 * Strictly prepares preview input for HITL Diff — never writes any prompt.
 */
export function extractZhiyuRejectFeedbackItems(params: {
  candidates: readonly ReviewCandidate[]
  jobTitle?: string | null
  platform?: PlatformId | 'all' | null
  accountId?: string | null
  jobKey?: string | null
  jobId?: string | null
  summarySamples?: readonly ZhiyuRejectFeedbackSample[]
  existingHrFeedback?: readonly CalibrationFeedbackItem[]
}): CalibrationFeedbackItem[] {
  return extractZhiyuRejectFeedbackSummary(params).items
}

/**
 * Local fallback Zhiyu conversion summary computed directly from candidates when
 * server summary has not yet loaded (or in demo mode). 0 Token, deterministic.
 */
export function computeJobZhiyuMetrics(
  candidates: readonly ReviewCandidate[],
  jobTitle?: string | null
): JobZhiyuConversionSummary | null {
  const normJob = jobTitle?.trim().replace(/\s+/g, ' ').toLowerCase() ?? ''
  const unique = new Map<string, ReviewCandidate>()
  for (const c of candidates) {
    if (normJob) {
      const cJob = (c.jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
      if (cJob !== normJob) continue
    }
    if (c.pushState.status !== 'succeeded' && !c.zhiyuScreening) continue
    if (!unique.has(c.uid)) unique.set(c.uid, c)
  }
  if (unique.size === 0) return null

  let interviewCount = 0
  let rejectCount = 0
  let holdCount = 0
  let pendingCount = 0
  const reasonMap = new Map<string, { label: string; count: number }>()
  const rejectFeedbackSamples: ZhiyuRejectFeedbackSample[] = []

  const NOISE_REASONS = new Set(['不合适', '淘汰', 'pass', 'reject', 'no', '暂不合适', '不符合'])

  for (const c of unique.values()) {
    const snap = c.zhiyuScreening
    const st = snap?.aggregatedStatus ?? 'pending'
    if (st === 'interview') interviewCount += 1
    else if (st === 'reject') rejectCount += 1
    else if (st === 'hold') holdCount += 1
    else pendingCount += 1

    if (st === 'reject' && snap) {
      const rejectReviewer =
        snap.reviewers.find((r) => r.status === 'reject' && r.note?.trim()) ??
        snap.reviewers.find((r) => r.status === 'reject') ??
        snap.reviewers[0]
      const note = (rejectReviewer?.note ?? snap.primaryNote ?? '').trim()
      rejectFeedbackSamples.push({
        uid: c.uid,
        platform: c.platform ?? 'boss',
        name: c.name,
        currentTitle: c.currentTitle,
        company: c.company,
        experienceYears: c.experienceYears,
        aiDecision: c.aiDecision ?? c.decision,
        reviewerName: rejectReviewer?.reviewerName ?? snap.primaryReviewerName ?? '业务面试官',
        note: note || '知遇业务筛选标记不合适',
        batchId: snap.batchId,
        updatedAt: rejectReviewer?.updatedAt ?? snap.latestUpdatedAt ?? null,
        summarySnippet: c.summary ? c.summary.slice(0, 240) : undefined
      })
      if (note) {
        const seenInCandidate = new Set<string>()
        for (const rawPart of note.split(/[。；;，,\n！!]+/)) {
          const clean = rawPart.trim()
          if (clean.length < 3 || NOISE_REASONS.has(clean.toLowerCase())) continue
          const key = clean.toLowerCase().slice(0, 24)
          if (seenInCandidate.has(key)) continue
          seenInCandidate.add(key)
          const prev = reasonMap.get(key)
          if (prev) prev.count += 1
          else reasonMap.set(key, { label: clean.slice(0, 24), count: 1 })
        }
      }
    }
  }

  const pushedCount = unique.size
  const topRejectReasons = [...reasonMap.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'))
    .slice(0, 3)
    .map((r) => ({ reason: r.label, count: r.count }))

  return {
    jobTitle: jobTitle?.trim() || '当前岗位',
    normJobTitle: normJob,
    pushedCount,
    interviewCount,
    rejectCount,
    holdCount,
    pendingCount,
    interviewRate: pushedCount > 0 ? Math.round((interviewCount / pushedCount) * 100) : null,
    topRejectReasons,
    rejectFeedbackSamples
  }
}

export function parseKeywordsInput(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、\n;；]+/)) {
    const clean = part.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean.slice(0, 60))
    if (out.length >= 30) break
  }
  return out
}

export function mergePlatformKeywords(
  base?: PlatformKeywordsMap,
  suggested?: PlatformKeywordsMap
): PlatformKeywordsMap {
  const out: PlatformKeywordsMap = {}
  for (const { id } of CALIBRATION_PLATFORMS) {
    const merged = parseKeywordsInput(
      [...(base?.[id] ?? []), ...(suggested?.[id] ?? [])].join(',')
    )
    if (merged.length > 0) out[id] = merged
  }
  return out
}

/**
 * Generates a ready-to-send command handing off a calibrated job profile to `@zp`.
 */
export function buildBotHandoffCommand(params: {
  jobTitle: string
  record?: JobPromptRecord | null
  metrics?: CalibrationMetrics | null
}): string {
  const title = params.jobTitle.trim() || '当前岗位'
  const versionTag = params.record?.version ? `v${params.record.version}` : '最新版'
  const ratePart =
    params.metrics && params.metrics.agreementRate !== null
      ? `（本轮校准 ${params.metrics.calibratedCount} 人，AI-HR 一致率 ${params.metrics.agreementRate}%）`
      : ''
  const autoCfg = params.record?.autoPushConfig
  let autoPushPart = ''
  if (autoCfg?.enabled && autoCfg.reviewerIds.length > 0) {
    const reviewerNames = autoCfg.reviewerIds.map(
      (id) => autoCfg.reviewerProfiles.find((p) => p.userId === id)?.name?.trim() || id
    )
    const targetJob = autoCfg.recommendedJobTitle?.trim() || title
    const targetJobSuffix = targetJob !== title ? `（推荐目标岗：${targetJob}）` : ''
    autoPushPart = `本岗位已开启「收到已验证附件原件自动发起知遇业务筛选」${targetJobSuffix}（默认业务面试官：${reviewerNames.join('、')}）；后续收到新附件原件且满足初筛条件时由宿主机自动推送知遇（无需重复调用推知遇），冷投递未评级附件请正常研读评分全量入校准台。`
  }
  return `@zp 岗位「${title}」的通用主 JD 画像已完成校准定稿（${versionTag}）${ratePart}。${autoPushPart}请先调用 recruit_job_prompt_get 读取该岗位最新定稿主画像与各平台补充检索关键词，随后协调四平台寻聘专员按定稿口径开展常态寻聘，优先筛选高匹配候选人并把汇总与推荐理由发给我。`
}

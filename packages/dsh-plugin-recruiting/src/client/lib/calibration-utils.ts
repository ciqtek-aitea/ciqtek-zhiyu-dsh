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
  buildJobPromptKeyShared,
  checkAccountlessSinglePlatformAmbiguity,
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope,
  validateCalibrationSampleAgainstScope
} from '../../shared/calibration-scope.js'
import { isPushStateCompatibleWithJob } from '../../shared/push-timestamp.js'
export {
  buildJobPromptKeyShared,
  checkAccountlessSinglePlatformAmbiguity,
  doesSyntheticTitleKeyMatchTitle,
  isComparableRealJobIdConflict,
  parseCalibrationJobKey,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope,
  validateCalibrationSampleAgainstScope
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
  /** Active real platform job IDs converged into a single-account unified row (Item #611). */
  linkedPlatformJobIds?: Partial<Record<PlatformId, string[]>>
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
  return buildJobPromptKeyShared(platform, jobId, jobTitle, accountId)
}

export function extractComparableRealJobId(
  jobKey?: string | null,
  jobId?: string | null
): string | null {
  const fromKey = parseCalibrationJobKey(jobKey)?.comparableRealJobId ?? null
  if (fromKey) return fromKey
  const clean = typeof jobId === 'string' ? jobId.trim() : ''
  if (!clean || clean.startsWith('title:')) return null
  return clean
}

export function formatShortJobIdLabel(jobId?: string | null): string | null {
  const clean = typeof jobId === 'string' ? jobId.trim() : ''
  if (!clean || clean.startsWith('title:')) return null
  return clean.length > 8 ? `…${clean.slice(-6)}` : clean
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

  // Item #573 R4 P0-2 & Item #611: Detect same-(platform, accountId, normTitle) groups that have >= 2 distinct
  // NON-OFFLINE real job IDs (e.g. saved BK3 + live BK2 on boss_acc_2, or 2 simultaneously active postings) so they
  // ALWAYS remain independent rows, while historical `offline` jobs NEVER split a single active job away from its unified master!
  const savedRealIdsByScopeTitle = new Map<string, Set<string>>()
  const allRealIdsByScopeTitle = new Map<string, Set<string>>()
  const activeRealIdsByScopeTitle = new Map<string, Set<string>>()
  const unpromptedLiveRealIdsByScopeTitle = new Map<string, Set<string>>()
  const addRealId = (
    targetMap: Map<string, Set<string>>,
    scopeKey: string,
    realId: string
  ) => {
    let set = targetMap.get(scopeKey)
    if (!set) {
      set = new Set<string>()
      targetMap.set(scopeKey, set)
    }
    set.add(realId)
  }
  for (const item of items) {
    if (!isSinglePlatformId(item.platform)) continue
    if (item.jobStatus === 'offline') continue
    const norm = normalizeCalibrationTitleKey(item.jobTitle)
    const realId = extractComparableRealJobId(item.jobKey, item.jobId)
    if (!norm || !realId) continue
    const scopeKey = `${item.platform}@${normalizeAccountScope(item.accountId)}::${norm}`
    addRealId(savedRealIdsByScopeTitle, scopeKey, realId)
    addRealId(allRealIdsByScopeTitle, scopeKey, realId)
    if (item.jobStatus === 'active') {
      addRealId(activeRealIdsByScopeTitle, scopeKey, realId)
    }
  }
  for (const opt of availableJobs) {
    if (!isSinglePlatformId(opt.platform)) continue
    if (opt.jobStatus === 'offline') continue
    const norm = normalizeCalibrationTitleKey(opt.jobTitle)
    const realId = extractComparableRealJobId(opt.jobKey, opt.jobId)
    if (!norm || !realId) continue
    const scopeKey = `${opt.platform}@${normalizeAccountScope(opt.accountId)}::${norm}`
    addRealId(allRealIdsByScopeTitle, scopeKey, realId)
    if (
      opt.jobStatus === 'active' ||
      opt.source === 'live_liepin' ||
      opt.source === 'live_platform'
    ) {
      addRealId(activeRealIdsByScopeTitle, scopeKey, realId)
    }
    if (!opt.hasPrompt) {
      addRealId(unpromptedLiveRealIdsByScopeTitle, scopeKey, realId)
    }
  }
  const splitRealIdScopes = new Set<string>()
  for (const [scopeKey, idSet] of allRealIdsByScopeTitle.entries()) {
    if (idSet.size <= 1) continue
    const plat = scopeKey.split('@')[0] as PlatformId
    const savedIds = savedRealIdsByScopeTitle.get(scopeKey)
    const unpromptedIds = unpromptedLiveRealIdsByScopeTitle.get(scopeKey)
    // On multi-account platforms ALWAYS split distinct real IDs;
    // on legacy single-account platforms split whenever >=2 non-offline saved prompts have distinct real IDs
    // OR an unprompted non-offline live job (hasPrompt=false) has a distinct real ID alongside another non-offline job.
    if (
      multiAccountPlatforms.has(plat) ||
      (savedIds && savedIds.size > 1) ||
      (unpromptedIds && unpromptedIds.size > 0)
    ) {
      splitRealIdScopes.add(scopeKey)
    }
  }

  const map = new Map<string, UnifiedJobEntry>()
  const platformSets = new Map<string, Set<PlatformId>>()
  const linkedRealIdSets = new Map<string, Partial<Record<PlatformId, Set<string>>>>()

  const recordLinkedPlatformRealId = (
    entryKey: string,
    platform: PlatformId,
    realJobId: string | null
  ) => {
    if (!realJobId) return
    let byPlat = linkedRealIdSets.get(entryKey)
    if (!byPlat) {
      byPlat = {}
      linkedRealIdSets.set(entryKey, byPlat)
    }
    let set = byPlat[platform]
    if (!set) {
      set = new Set<string>()
      byPlat[platform] = set
    }
    set.add(realJobId)
  }

  const ensure = (
    jobTitle: string,
    scope?: {
      platform: PlatformId
      accountId: string
      accountLabel?: string | null
      accountName?: string | null
      jobId?: string | null
      realJobId?: string | null
      forceSplitByRealId?: boolean
    }
  ): UnifiedJobEntry | null => {
    const clean = jobTitle.trim()
    if (!clean) return null
    const norm = normalizeCalibrationTitleKey(clean)
    const baseScopedKey = scope ? `${scope.platform}@${scope.accountId}::${norm}` : norm
    const splitByRealId = Boolean(
      scope &&
        scope.realJobId &&
        (scope.forceSplitByRealId || splitRealIdScopes.has(baseScopedKey))
    )
    const entryKey = splitByRealId ? `${baseScopedKey}#${scope!.realJobId}` : baseScopedKey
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
              jobId: scope.realJobId ?? scope.jobId ?? null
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
      if (!entry.jobId && (scope.realJobId ?? scope.jobId)) {
        entry.jobId = scope.realJobId ?? scope.jobId ?? null
      }
    }
    return entry
  }

  for (const item of items) {
    const itemNorm = normalizeCalibrationTitleKey(item.jobTitle)
    const itemAcc = normalizeAccountScope(item.accountId)
    const itemScopeTitleKey = isSinglePlatformId(item.platform)
      ? `${item.platform}@${itemAcc}::${itemNorm}`
      : ''
    const itemRealJobId = isSinglePlatformId(item.platform)
      ? extractComparableRealJobId(item.jobKey, item.jobId)
      : null
    const activePeers = itemScopeTitleKey ? activeRealIdsByScopeTitle.get(itemScopeTitleKey) : undefined
    // Keep an offline platform-specific saved prompt isolated (so it stays in Historical Standard Library)
    // whenever a live active job on the same (platform, account, title) has a DIFFERENT real ID.
    const isOfflineSupersededByDifferentActiveId = Boolean(
      isSinglePlatformId(item.platform) &&
        item.jobStatus === 'offline' &&
        itemRealJobId &&
        activePeers &&
        activePeers.size > 0 &&
        !activePeers.has(itemRealJobId)
    )
    const isScoped =
      isSinglePlatformId(item.platform) &&
      (multiAccountPlatforms.has(item.platform) ||
        splitRealIdScopes.has(itemScopeTitleKey) ||
        isOfflineSupersededByDifferentActiveId)
    const entry = ensure(
      item.jobTitle,
      isScoped && isSinglePlatformId(item.platform)
        ? {
            platform: item.platform,
            accountId: itemAcc,
            accountLabel: item.accountLabel ?? null,
            accountName: item.accountName ?? null,
            jobId: item.jobId ?? null,
            realJobId: itemRealJobId,
            forceSplitByRealId: isOfflineSupersededByDifferentActiveId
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
      } else {
        if (
          !entry.legacyRecord ||
          Date.parse(item.updatedAt) > Date.parse(entry.legacyRecord.updatedAt)
        ) {
          entry.legacyRecord = item
        }
        if (item.jobStatus !== 'offline') {
          recordLinkedPlatformRealId(entry.entryKey, item.platform, itemRealJobId)
        }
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
    const optNorm = normalizeCalibrationTitleKey(opt.jobTitle)
    const optAcc = normalizeAccountScope(opt.accountId)
    const optScopeTitleKey = isSinglePlatformId(opt.platform)
      ? `${opt.platform}@${optAcc}::${optNorm}`
      : ''
    const optRealJobId = isSinglePlatformId(opt.platform)
      ? extractComparableRealJobId(opt.jobKey, opt.jobId)
      : null
    const activePeers = optScopeTitleKey ? activeRealIdsByScopeTitle.get(optScopeTitleKey) : undefined
    const isOfflineSupersededByDifferentActiveId = Boolean(
      isSinglePlatformId(opt.platform) &&
        opt.jobStatus === 'offline' &&
        optRealJobId &&
        activePeers &&
        activePeers.size > 0 &&
        !activePeers.has(optRealJobId)
    )
    const isScoped =
      isSinglePlatformId(opt.platform) &&
      (multiAccountPlatforms.has(opt.platform) ||
        splitRealIdScopes.has(optScopeTitleKey) ||
        isOfflineSupersededByDifferentActiveId)
    const entry = ensure(
      opt.jobTitle,
      isScoped && isSinglePlatformId(opt.platform)
        ? {
            platform: opt.platform,
            accountId: optAcc,
            accountLabel: opt.accountLabel ?? null,
            accountName: opt.accountName ?? null,
            jobId: opt.jobId ?? null,
            realJobId: optRealJobId,
            forceSplitByRealId: isOfflineSupersededByDifferentActiveId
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
      if (!isScoped && state !== 'offline') {
        recordLinkedPlatformRealId(entry.entryKey, opt.platform, optRealJobId)
      }
    }
  }

  for (const entry of map.values()) {
    const pSet = platformSets.get(entry.entryKey)!
    entry.platforms = CALIBRATION_PLATFORMS.map((p) => p.id).filter((id) => pSet.has(id))
    entry.syncedActivePlatforms = entry.platforms.filter(
      (id) => entry.platformStatus[id] === 'active'
    )
    const linkedByPlat = linkedRealIdSets.get(entry.entryKey)
    if (linkedByPlat) {
      const serialized: Partial<Record<PlatformId, string[]>> = {}
      for (const pid of CALIBRATION_PLATFORMS.map((p) => p.id)) {
        const set = linkedByPlat[pid]
        if (set && set.size > 0) {
          serialized[pid] = [...set]
        }
      }
      if (Object.keys(serialized).length > 0) {
        entry.linkedPlatformJobIds = serialized
      }
    }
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
    const accDiff = (a.accountId ?? '').localeCompare(b.accountId ?? '', 'zh-CN')
    if (accDiff !== 0) return accDiff
    return (a.jobId ?? '').localeCompare(b.jobId ?? '', 'zh-CN')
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
  target: CalibrationTargetRef | null | undefined,
  options?: {
    configuredAccounts?: ConfiguredAccountsByPlatform | null
  }
): UnifiedJobTargetResolution {
  if (!target || unifiedJobs.length === 0) {
    return { entry: null, ambiguous: [] }
  }

  const singlePlatform: PlatformId | null = isSinglePlatformId(target.platform)
    ? target.platform
    : null
  const cleanAccountId = normalizeOptionalAccountId(target.accountId)
  const cleanJobKey = target.jobKey?.trim() || ''
  const targetRealJobId = extractComparableRealJobId(cleanJobKey, null)
  const normTitleHint = normalizeCalibrationTitle(target.jobTitle)

  const getEntryRealJobId = (j: UnifiedJobEntry): string | null =>
    extractComparableRealJobId(
      j.masterRecord?.jobKey ?? j.legacyRecord?.jobKey ?? null,
      j.jobId ?? j.masterRecord?.jobId ?? j.legacyRecord?.jobId ?? null
    )

  const isTargetPlatformMultiAccount = Boolean(
    singlePlatform &&
      (isMultiAccountPlatform(singlePlatform, options?.configuredAccounts) ||
        unifiedJobs.some(
          (j) =>
            j.scopedPlatform === singlePlatform &&
            normalizeAccountId(j.accountId) !== DEFAULT_ACCOUNT_SLOT_ID
        ))
  )

  // Item #573 R4 P0-2: When target carries a real platform job ID (e.g. BK2), NEVER match a different real ID (e.g. BK3)!
  const isEntryRealIdCompatible = (j: UnifiedJobEntry): boolean => {
    if (!targetRealJobId) return true
    const entryRealId = getEntryRealJobId(j)
    return !entryRealId || entryRealId === targetRealJobId
  }

  const cleanEntryKey = target.entryKey?.trim() || ''
  if (cleanEntryKey) {
    const exactEntry = unifiedJobs.find((j) => j.entryKey === cleanEntryKey)
    if (exactEntry && isEntryRealIdCompatible(exactEntry)) {
      return { entry: exactEntry, ambiguous: [] }
    }
  }

  if (cleanJobKey) {
    const exactKey = unifiedJobs.find(
      (j) =>
        (j.masterRecord?.jobKey === cleanJobKey ||
          j.legacyRecord?.jobKey === cleanJobKey ||
          (j.scopedPlatform &&
            j.jobId &&
            buildAccountScopedJobKey(j.scopedPlatform, j.accountId, j.jobId, j.jobTitle) ===
              cleanJobKey)) &&
        (!cleanAccountId ||
          !j.scopedPlatform ||
          normalizeAccountId(j.accountId) === normalizeAccountId(cleanAccountId)) &&
        (!singlePlatform || !j.scopedPlatform || j.scopedPlatform === singlePlatform)
    )
    if (exactKey) return { entry: exactKey, ambiguous: [] }

    if (targetRealJobId) {
      const realIdMatches = unifiedJobs.filter((j) => {
        const entryRealId = getEntryRealJobId(j)
        if (entryRealId !== targetRealJobId) return false
        if (
          singlePlatform &&
          j.scopedPlatform &&
          j.scopedPlatform !== singlePlatform
        ) {
          return false
        }
        if (
          singlePlatform &&
          !j.scopedPlatform &&
          j.platforms.length > 0 &&
          !j.platforms.includes(singlePlatform)
        ) {
          return false
        }
        if (
          cleanAccountId &&
          (j.scopedPlatform || j.accountId) &&
          normalizeAccountId(j.accountId) !== normalizeAccountId(cleanAccountId)
        ) {
          return false
        }
        return true
      })
      if (realIdMatches.length === 1) {
        return { entry: realIdMatches[0]!, ambiguous: [] }
      }
      if (realIdMatches.length > 1) {
        return { entry: null, ambiguous: realIdMatches }
      }

      // Item #611: Single-account unified entries track their converged active real job IDs in `linkedPlatformJobIds`.
      // Resolve `boss:<realJobId>` (account `default` or omitted) directly to its unified row so it NEVER spawns a blank ghost draft!
      if (
        singlePlatform &&
        !isTargetPlatformMultiAccount &&
        (!cleanAccountId || normalizeAccountId(cleanAccountId) === DEFAULT_ACCOUNT_SLOT_ID)
      ) {
        const linkedMatches = unifiedJobs.filter(
          (j) =>
            !j.scopedPlatform &&
            (!normTitleHint || j.normTitle === normTitleHint) &&
            Boolean(j.linkedPlatformJobIds?.[singlePlatform]?.includes(targetRealJobId)) &&
            isEntryRealIdCompatible(j)
        )
        if (linkedMatches.length === 1) {
          return { entry: linkedMatches[0]!, ambiguous: [] }
        }
      }
    }
  }

  const normTitle = normTitleHint
  if (!normTitle) {
    return { entry: null, ambiguous: [] }
  }

  // Stage 3: explicit (normTitle + singlePlatform + accountId)
  // Item #573 P0-2 & R4 P0-2: NEVER hijack another account's prompt AND NEVER hijack another real job ID on the same account!
  if (singlePlatform && cleanAccountId) {
    const normAcc = normalizeAccountId(cleanAccountId)
    const exactAccountMatches = unifiedJobs.filter(
      (j) =>
        j.normTitle === normTitle &&
        ((j.scopedPlatform === singlePlatform && normalizeAccountId(j.accountId) === normAcc) ||
          (!j.scopedPlatform &&
            j.masterRecord?.platform !== 'all' &&
            j.platforms.includes(singlePlatform) &&
            normalizeAccountId(j.accountId) === normAcc)) &&
        isEntryRealIdCompatible(j)
    )
    if (targetRealJobId) {
      const strictRealMatch = exactAccountMatches.find(
        (j) => getEntryRealJobId(j) === targetRealJobId
      )
      if (strictRealMatch) {
        return { entry: strictRealMatch, ambiguous: [] }
      }
    } else if (exactAccountMatches.length === 1) {
      return { entry: exactAccountMatches[0]!, ambiguous: [] }
    } else if (exactAccountMatches.length > 1) {
      return { entry: null, ambiguous: exactAccountMatches }
    }

    // Item #611: On a single-account platform (`default` slot, NOT multi-account, NO scoped/split row for this title),
    // converge cleanly onto the unified `all:title:*` master row instead of materializing a duplicate blank draft entry.
    if (
      exactAccountMatches.length === 0 &&
      normAcc === DEFAULT_ACCOUNT_SLOT_ID &&
      !isTargetPlatformMultiAccount
    ) {
      const hasAnyScopedForTitlePlatform = unifiedJobs.some(
        (j) => j.normTitle === normTitle && j.scopedPlatform === singlePlatform
      )
      if (!hasAnyScopedForTitlePlatform) {
        const unifiedFallback = unifiedJobs.filter(
          (j) =>
            j.normTitle === normTitle &&
            !j.scopedPlatform &&
            j.masterRecord?.platform === 'all' &&
            isEntryRealIdCompatible(j)
        )
        if (unifiedFallback.length === 1) {
          return { entry: unifiedFallback[0]!, ambiguous: [] }
        }
      }
    }
    return { entry: null, ambiguous: [] }
  }

  // Stage 4: explicit unified target (`platform === 'all'` or `all:` jobKey) -> unified row only, NEVER hijack by account row
  const explicitlyUnified =
    target.platform === 'all' || (cleanJobKey.length > 0 && cleanJobKey.startsWith('all:'))
  if (explicitlyUnified && !cleanAccountId && !targetRealJobId) {
    const unifiedRow = unifiedJobs.find(
      (j) =>
        j.normTitle === normTitle &&
        (!j.scopedPlatform || j.masterRecord?.platform === 'all')
    )
    return { entry: unifiedRow ?? null, ambiguous: [] }
  }

  // Stage 5: (normTitle + singlePlatform) without explicit accountId
  if (singlePlatform) {
    const platMatches = unifiedJobs.filter(
      (j) =>
        j.normTitle === normTitle &&
        (j.scopedPlatform === singlePlatform ||
          (!j.scopedPlatform && j.platforms.includes(singlePlatform))) &&
        isEntryRealIdCompatible(j)
    )
    if (platMatches.length === 1) {
      return { entry: platMatches[0]!, ambiguous: [] }
    }
    if (platMatches.length > 1) {
      return { entry: null, ambiguous: platMatches }
    }
    if (targetRealJobId) {
      return { entry: null, ambiguous: [] }
    }
    const unifiedOnly = unifiedJobs.filter(
      (j) => j.normTitle === normTitle && !j.scopedPlatform && j.masterRecord?.platform === 'all'
    )
    if (unifiedOnly.length === 1) {
      return { entry: unifiedOnly[0]!, ambiguous: [] }
    }
    return { entry: null, ambiguous: [] }
  }

  // Stage 6: normTitle-only fallback MUST be globally unique (and real-ID compatible)
  const titleMatches = unifiedJobs.filter(
    (j) => j.normTitle === normTitle && isEntryRealIdCompatible(j)
  )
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
  if (c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed') return false
  return normalizeCalibrationTitle(c.jobTitle).length > 0
}

function detectMultiAccountAmbiguityOnLegacyPlatform(
  candidates: readonly { accountId?: string | null; jobKey?: string | null }[],
  scope: { platform: PlatformId | null; accountId: string | null },
  disallowMultiAccountMerge?: boolean
): boolean {
  if (!disallowMultiAccountMerge) return false
  return checkAccountlessSinglePlatformAmbiguity(candidates, scope).ambiguous
}

/**
 * Strictly filters candidates for a single job (and platform/account/real-jobId scope) using the shared
 * `validateCalibrationSampleAgainstScope` contract so frontend & backend agree 100%.
 * Never leaks candidates with empty/null/batch-inferred/unattributed `jobTitle`, and evaluates legacy
 * multi-account ambiguity strictly on the calibrated subset so metrics and feedback never diverge.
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
    if (
      !validateCalibrationSampleAgainstScope(
        {
          jobTitle: c.jobTitle,
          jobKey: c.jobKey,
          platform: c.platform,
          accountId: c.accountId
        },
        scope,
        options?.jobKey
      ).ok
    ) {
      continue
    }
    matched.push(c)
  }

  const deduped = dedupeCandidatesForCalibration(matched)
  const calibratedSubset = deduped.filter((c) => Boolean(c.humanVerdict && c.humanVerdict !== 'unreviewed'))
  if (
    detectMultiAccountAmbiguityOnLegacyPlatform(
      calibratedSubset,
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
 * Delegates directly to shared `validateCalibrationSampleAgainstScope` for 100% frontend-backend parity.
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
  return validateCalibrationSampleAgainstScope(
    {
      jobTitle: item.jobTitle,
      jobKey: item.jobKey,
      platform: item.platform,
      accountId: item.accountId
    },
    scopeRes.scope,
    options?.jobKey
  ).ok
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
  jobTitle?: string | null,
  options?: {
    platform?: PlatformId | null
    accountId?: string | null
    jobKey?: string | null
  }
): JobZhiyuConversionSummary | null {
  const normJob = jobTitle?.trim().replace(/\s+/g, ' ').toLowerCase() ?? ''
  const targetRealJobId = extractComparableRealJobId(options?.jobKey, null)
  const unique = new Map<string, ReviewCandidate>()
  for (const c of candidates) {
    if (normJob) {
      if (!isCandidateJobTitleTrusted(c)) continue
      const cJob = (c.jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
      if (cJob !== normJob) continue
    }
    if (
      targetRealJobId &&
      c.jobKey &&
      isComparableRealJobIdConflict({
        targetRealJobId,
        targetPlatform: options?.platform ?? c.platform ?? null,
        sampleJobKey: c.jobKey,
        samplePlatform: c.platform ?? null
      })
    ) {
      continue
    }
    // Item #573 R4 P1-6: Only count local `pushState.status === 'succeeded'` when push attribution is compatible with THIS job!
    const pushBelongsToJob =
      c.pushState.status === 'succeeded' &&
      isPushStateCompatibleWithJob(c.pushState, {
        platform: options?.platform ?? c.platform ?? null,
        accountId: options?.accountId ?? c.accountId ?? null,
        jobTitle: jobTitle ?? c.jobTitle ?? null,
        jobKey: options?.jobKey ?? c.jobKey ?? null,
        roundId: c.roundId ?? null
      })
    if (!pushBelongsToJob && !c.zhiyuScreening) continue
    const compositeKey = `${c.platform ?? ''}:${normalizeAccountScopeId(c.accountId)}:${c.uid}`
    if (!unique.has(compositeKey)) unique.set(compositeKey, c)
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
      const cleanJobTitle = isCandidateJobTitleTrusted(c) ? c.jobTitle?.trim() : undefined
      rejectFeedbackSamples.push({
        uid: c.uid,
        platform: c.platform ?? 'boss',
        ...(c.accountId ? { accountId: c.accountId } : {}),
        ...(c.jobKey !== undefined ? { jobKey: c.jobKey } : {}),
        ...(cleanJobTitle ? { jobTitle: cleanJobTitle } : {}),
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

function extractScopedTopRejectReasons(
  notes: readonly string[],
  limit = 3
): Array<{ reason: string; count: number }> {
  const NOISE_REASONS = new Set(['不合适', '淘汰', 'pass', 'reject', 'no', '暂不合适', '不符合'])
  const reasonMap = new Map<string, { label: string; count: number }>()
  for (const rawNote of notes) {
    const cleanNote = rawNote.trim()
    if (!cleanNote || cleanNote === '知遇业务筛选标记不合适') continue
    const seenInNote = new Set<string>()
    for (const rawPart of cleanNote.split(/[。；;，,\n！!]+/)) {
      const clean = rawPart.trim()
      if (clean.length < 3 || NOISE_REASONS.has(clean.toLowerCase())) continue
      const key = clean.toLowerCase().slice(0, 42)
      if (seenInNote.has(key)) continue
      seenInNote.add(key)
      const prev = reasonMap.get(key)
      if (prev) prev.count += 1
      else reasonMap.set(key, { label: clean.slice(0, 42), count: 1 })
    }
  }
  return [...reasonMap.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'))
    .slice(0, limit)
    .map((r) => ({ reason: r.label, count: r.count }))
}

/**
 * Item #573 P1-7: Strictly scopes a job's Zhiyu conversion overview (counts, topRejectReasons, and samples)
 * to the active `(platform, accountId)` view so filtering Account 1 NEVER leaks Account 2's counts or notes.
 */
export function scopeJobZhiyuConversionSummary(
  rawServerSummary: JobZhiyuConversionSummary | null,
  options: {
    jobTitle?: string | null
    platform?: PlatformId | 'all' | null
    accountId?: string | null
    jobKey?: string | null
    candidates: readonly ReviewCandidate[]
  }
): JobZhiyuConversionSummary | null {
  const singlePlatform: PlatformId | null = isSinglePlatformId(options.platform)
    ? options.platform
    : null
  const scopedAccount = normalizeOptionalAccountId(options.accountId)
  const scopedAccountNorm = scopedAccount ? normalizeAccountScopeId(scopedAccount) : null
  const isScoped = Boolean(singlePlatform || scopedAccountNorm)

  const localCandidates = isScoped
    ? options.candidates.filter((c) => {
        if (singlePlatform && c.platform !== singlePlatform) return false
        if (scopedAccountNorm && (!c.accountId?.trim() || normalizeAccountScopeId(c.accountId) !== scopedAccountNorm)) {
          return false
        }
        return true
      })
    : options.candidates
  const localFallback = computeJobZhiyuMetrics(
    localCandidates,
    options.jobTitle?.trim() || null,
    {
      platform: singlePlatform,
      accountId: scopedAccountNorm,
      jobKey: options.jobKey
    }
  )

  if (!rawServerSummary) return localFallback
  if (!isScoped) return rawServerSummary

  const scopedRejects = extractZhiyuRejectFeedbackSummary({
    candidates: localCandidates,
    jobTitle: options.jobTitle ?? rawServerSummary.jobTitle,
    platform: singlePlatform,
    accountId: scopedAccountNorm,
    jobKey: options.jobKey,
    summarySamples: rawServerSummary.rejectFeedbackSamples,
    maxItems: Number.MAX_SAFE_INTEGER
  })
  const allowedKeys = new Set(
    scopedRejects.items.map(
      (i) => `${i.platform ?? ''}:${normalizeAccountScopeId(i.accountId)}:${i.uid}`
    )
  )
  const filteredSamples = rawServerSummary.rejectFeedbackSamples.filter((s) => {
    const sAcc = normalizeOptionalAccountId(s.accountId)
    if (singlePlatform && s.platform !== singlePlatform) return false
    if (scopedAccountNorm && (!sAcc || normalizeAccountScopeId(sAcc) !== scopedAccountNorm)) {
      return false
    }
    const key = `${s.platform}:${normalizeAccountScopeId(sAcc)}:${s.uid}`
    return allowedKeys.has(key)
  })

  if (rawServerSummary.scopedBreakdowns && rawServerSummary.scopedBreakdowns.length > 0) {
    const matchedBreakdowns = rawServerSummary.scopedBreakdowns.filter((b) => {
      if (singlePlatform && b.platform !== singlePlatform) return false
      if (scopedAccountNorm && normalizeAccountScopeId(b.accountId) !== scopedAccountNorm) {
        return false
      }
      return true
    })
    if (matchedBreakdowns.length === 0) {
      return localFallback
    }
    let pushedCount = 0
    let interviewCount = 0
    let rejectCount = 0
    let holdCount = 0
    let pendingCount = 0
    const mergedReasons = new Map<string, { reason: string; count: number }>()
    for (const b of matchedBreakdowns) {
      pushedCount += b.pushedCount
      interviewCount += b.interviewCount
      rejectCount += b.rejectCount
      holdCount += b.holdCount
      pendingCount += b.pendingCount
      for (const r of b.topRejectReasons) {
        const key = r.reason.toLowerCase().replace(/\s+/g, '')
        const prev = mergedReasons.get(key)
        if (prev) prev.count += r.count
        else mergedReasons.set(key, { reason: r.reason, count: r.count })
      }
    }
    if (pushedCount <= 0) return localFallback
    const topRejectReasons = [...mergedReasons.values()]
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason, 'zh-CN'))
      .slice(0, 3)
    return {
      jobTitle: rawServerSummary.jobTitle,
      normJobTitle: rawServerSummary.normJobTitle,
      pushedCount,
      interviewCount,
      rejectCount,
      holdCount,
      pendingCount,
      interviewRate: Math.round((interviewCount / pushedCount) * 100),
      topRejectReasons,
      rejectFeedbackSamples: filteredSamples
    }
  }

  // Legacy/mock server summary without `scopedBreakdowns`: NEVER leak global counts or another account's reasons!
  if (filteredSamples.length === 0) {
    return localFallback
  }
  const mergedSampleKeys = new Set<string>()
  const mergedSamples: ZhiyuRejectFeedbackSample[] = []
  for (const s of [...filteredSamples, ...(localFallback?.rejectFeedbackSamples ?? [])]) {
    const k = `${s.platform}:${normalizeAccountScopeId(s.accountId)}:${s.uid}`
    if (mergedSampleKeys.has(k)) continue
    mergedSampleKeys.add(k)
    mergedSamples.push(s)
  }
  const interviewCount = localFallback?.interviewCount ?? 0
  const holdCount = localFallback?.holdCount ?? 0
  const pendingCount = localFallback?.pendingCount ?? 0
  const rejectCount = Math.max(localFallback?.rejectCount ?? 0, mergedSamples.length)
  const pushedCount = Math.max(
    localFallback?.pushedCount ?? 0,
    interviewCount + rejectCount + holdCount + pendingCount
  )
  return {
    jobTitle: rawServerSummary.jobTitle,
    normJobTitle: rawServerSummary.normJobTitle,
    pushedCount,
    interviewCount,
    rejectCount,
    holdCount,
    pendingCount,
    interviewRate: pushedCount > 0 ? Math.round((interviewCount / pushedCount) * 100) : null,
    topRejectReasons: extractScopedTopRejectReasons(mergedSamples.map((s) => s.note), 3),
    rejectFeedbackSamples: mergedSamples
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

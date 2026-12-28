import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Archive,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  GitCompare,
  History,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  X
} from 'lucide-react'
import { normalizeDisabledPlatforms } from '../../shared/channels.js'
import { inspectZhilianKeywords } from '../../shared/zhilian-keywords.js'
import type {
  AvailableJobOption,
  BindFromHistoryInput,
  BindFromHistoryOverwritePreview,
  BindFromHistoryResult,
  CalibrationFeedbackItem,
  CalibrationTargetSnapshot,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobCalibrationStatus,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptRecord,
  JobZhiyuConversionSummary,
  PlatformId,
  PlatformKeywordsMap,
  ReviewCandidate
} from '../../shared/types.js'
import {
  formatPlatformAccountCompact,
  isMultiAccountPlatform,
  normalizeAccountId,
  resolveEffectiveAccountDisplayName
} from '../../shared/account-display.js'
import {
  CALIBRATION_PLATFORMS,
  EMPTY_CALIBRATION_METRICS,
  EMPTY_FEEDBACK_COLLECTION,
  aggregateUnifiedJobs,
  buildAccountScopedJobKey,
  buildCalibrationFeedbackCollection,
  buildJobPromptKeyShared,
  calibrationStatusLabel,
  collectCalibrationFeedbackSummary,
  computeAccountFilterOptions,
  computeCalibrationMetrics,
  computeLineDiff,
  computePlatformFilterCounts,
  dedupeCandidatesForCalibration,
  doesSyntheticTitleKeyMatchTitle,
  extractComparableRealJobId,
  filterCandidatesForCalibrationScope,
  filterHistoricalStandardsByAccount,
  filterUnifiedJobsByAccount,
  filterUnifiedJobsByPlatform,
  formatEmptyCalibrationNotePlaceholder,
  formatJobAccountDisplayName,
  formatShortJobIdLabel,
  isCalibrationFeedbackItemMatchingScope,
  isSinglePlatformId,
  mergePlatformKeywords,
  normalizeCalibrationTitleKey,
  parseCalibrationJobKey,
  parseKeywordsInput,
  recommendHistoricalStandards,
  resolveCalibrationNoteOrigin,
  resolveSelectionAfterFilterChange,
  resolveSyncTargetForFilter,
  resolveUnifiedJobEntryTarget,
  summarizeDiffStats,
  type CalibrationFeedbackCollection,
  type CalibrationMetrics,
  type PlatformFilterValue,
  type UnifiedJobEntry
} from '../lib/calibration-utils.js'
import type { SaveJobPromptPayload } from '../types.js'
import { AccountAttributionBadge } from './AccountAttributionBadge.js'

const MAX_PROMPT_LENGTH = 20_000

const PLATFORM_META_BY_ID = Object.fromEntries(
  CALIBRATION_PLATFORMS.map((p) => [p.id, p])
) as Record<PlatformId, (typeof CALIBRATION_PLATFORMS)[number]>

export interface CalibrationDiffDrawerProps {
  open: boolean
  disabledPlatforms?: readonly PlatformId[]
  configuredAccounts?: ConfiguredAccountsByPlatform | null
  onFocusChannelSlot?: (platform: PlatformId, accountId?: string) => void
  initialTab?: 'master' | 'diff' | 'history'
  initialRailSection?: 'active' | 'historical'
  initialDiffPreview?: JobPromptCalibrateResponse | null
  initialPlatformFilter?: PlatformFilterValue
  initialAccountId?: string | null
  initialJobKey?: string | null
  initialEntryKey?: string | null
  isDemoMode: boolean
  items: JobPromptRecord[]
  availableJobs: AvailableJobOption[]
  historicalStandards?: HistoricalStandardEntry[]
  initialJobTitle?: string | null
  candidates?: readonly ReviewCandidate[]
  zhiyuJobSummaries?: readonly JobZhiyuConversionSummary[]
  feedbackItems?: CalibrationFeedbackItem[]
  initialFeedbackOverride?: CalibrationFeedbackItem[] | null
  metrics?: CalibrationMetrics
  syncingLive: boolean
  liveSyncError: string | null
  liveSyncSummary?: string | null
  onSyncLiveJobs: (
    platform?: PlatformId | 'all',
    accountId?: string
  ) => Promise<{ summary?: string | null; error?: string | null } | void>
  onSavePrompt: (jobKey: string, payload: SaveJobPromptPayload) => Promise<JobPromptRecord>
  onDeletePrompt: (jobKey: string) => Promise<void>
  onBindFromHistory?: (payload: BindFromHistoryInput) => Promise<BindFromHistoryResult>
  onGeneratePrompt?: (payload: JobPromptGenerateRequest) => Promise<JobPromptGenerateResponse>
  onCalibratePrompt?: (payload: JobPromptCalibrateRequest) => Promise<JobPromptCalibrateResponse>
  onRollbackPrompt?: (jobKey: string, version: number) => Promise<JobPromptRecord>
  onHandoffToBot?: (jobTitle: string, record: JobPromptRecord | null) => Promise<void>
  onClose: () => void
}

function isTargetSnapshotMatch(
  a: CalibrationTargetSnapshot | null | undefined,
  b: CalibrationTargetSnapshot | null | undefined
): boolean {
  if (!a || !b) return false
  return (
    a.targetJobKey === b.targetJobKey &&
    a.normalizedTitle === b.normalizedTitle &&
    a.effectivePlatform === b.effectivePlatform &&
    (a.effectiveAccountId ?? null) === (b.effectiveAccountId ?? null) &&
    a.baseVersion === b.baseVersion &&
    a.mode === b.mode &&
    (a.entryKey ?? null) === (b.entryKey ?? null)
  )
}

function isCalibrateResponseCompatibleWithTarget(
  preview: JobPromptCalibrateResponse | null | undefined,
  target: CalibrationTargetSnapshot | null
): boolean {
  if (!preview || !target) return false
  if (preview.targetSnapshot && !isTargetSnapshotMatch(preview.targetSnapshot, target)) {
    return false
  }
  const previewTitle = preview.jobTitle?.trim() || ''
  if (previewTitle && normalizeCalibrationTitleKey(previewTitle) !== target.normalizedTitle) {
    return false
  }
  const previewKey = preview.jobKey?.trim() || ''
  if (previewKey) {
    const matchesDirectKey =
      previewKey === target.targetJobKey || previewKey === (target.calibrationJobKey ?? '')
    const matchesLegalUnifiedUpgrade =
      !matchesDirectKey &&
      previewKey.startsWith('all:title:') &&
      target.targetJobKey.startsWith('all:title:') &&
      doesSyntheticTitleKeyMatchTitle(parseCalibrationJobKey(previewKey), target.normalizedTitle)
    if (!matchesDirectKey && !matchesLegalUnifiedUpgrade) {
      return false
    }
  }
  return true
}

function buildMasterJobKey(jobTitle: string): string {
  return buildJobPromptKeyShared('all', null, jobTitle)
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '未保存'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${m}-${d} ${hh}:${mm}`
}

export function CalibrationDiffDrawer({
  open,
  disabledPlatforms = [],
  configuredAccounts = null,
  onFocusChannelSlot,
  initialTab = 'master',
  initialRailSection = 'active',
  initialDiffPreview = null,
  initialPlatformFilter = 'all',
  initialAccountId = null,
  initialJobKey = null,
  initialEntryKey = null,
  isDemoMode,
  items,
  availableJobs,
  historicalStandards: historicalStandardsProp,
  initialJobTitle = null,
  candidates,
  feedbackItems = [],
  initialFeedbackOverride = null,
  metrics = EMPTY_CALIBRATION_METRICS,
  syncingLive,
  liveSyncError,
  liveSyncSummary = null,
  onSyncLiveJobs,
  onSavePrompt,
  onDeletePrompt,
  onBindFromHistory,
  onGeneratePrompt,
  onCalibratePrompt,
  onRollbackPrompt,
  onHandoffToBot,
  onClose
}: CalibrationDiffDrawerProps) {
  const [railSection, setRailSection] = useState<'active' | 'historical'>(initialRailSection)
  const [selectedHistoryKey, setSelectedHistoryKey] = useState<string | null>(null)
  const [historyTargetJobKey, setHistoryTargetJobKey] = useState<string>('')
  const [recommendCollapsed, setRecommendCollapsed] = useState(false)
  const [bindingHistory, setBindingHistory] = useState(false)
  const [boundRecordOverride, setBoundRecordOverride] = useState<JobPromptRecord | null>(null)
  const [overwriteConfirm, setOverwriteConfirm] = useState<{
    source: HistoricalStandardEntry
    target: UnifiedJobEntry
    preview: BindFromHistoryOverwritePreview | null
  } | null>(null)
  const [deleteHistoryConfirmKey, setDeleteHistoryConfirmKey] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'master' | 'diff' | 'history'>(initialTab)
  const [platformFilter, setPlatformFilter] = useState<PlatformFilterValue>(initialPlatformFilter)
  const [accountFilter, setAccountFilter] = useState<string>('all')
  const [selectedNormTitle, setSelectedNormTitle] = useState<string | null>(null)
  const [addingManual, setAddingManual] = useState(false)
  const [manualTitle, setManualTitle] = useState('')

  // Master prompt editor state
  const [draftPrompt, setDraftPrompt] = useState('')
  const [keywordsOpen, setKeywordsOpen] = useState(true)
  const [keywordInputs, setKeywordInputs] = useState<Record<PlatformId, string>>({
    liepin: '',
    boss: '',
    zhilian: '',
    '51job': ''
  })
  const [extraHint, setExtraHint] = useState('')

  // Calibration AI diff state (HITL preview — NEVER auto-saves)
  const [calibrating, setCalibrating] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [diffResult, setDiffResult] = useState<JobPromptCalibrateResponse | null>(null)
  const [diffTargetSnapshot, setDiffTargetSnapshot] = useState<CalibrationTargetSnapshot | null>(null)
  const [diffDraftPrompt, setDiffDraftPrompt] = useState('')
  const [editingDiffFinal, setEditingDiffFinal] = useState(false)
  const [applySuggestedKeywords, setApplySuggestedKeywords] = useState(true)
  const [overrideInvalidated, setOverrideInvalidated] = useState(false)

  // Save/rollback status
  const [saving, setSaving] = useState(false)
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [infoMsg, setInfoMsg] = useState<string | null>(null)

  const disabledPlatformSet = useMemo(
    () => new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms)),
    [disabledPlatforms]
  )

  // Deduplicate all jobs into unified job entries (config-driven multi-account splitting)
  const allUnifiedJobs = useMemo<UnifiedJobEntry[]>(
    () => aggregateUnifiedJobs(items, availableJobs, configuredAccounts),
    [items, availableJobs, configuredAccounts]
  )

  // Active partition: exclude pure-offline jobs & disabled-only platforms (unconfigured offline shells hidden)
  const baseUnifiedJobs = useMemo<UnifiedJobEntry[]>(
    () =>
      allUnifiedJobs.filter((j) => {
        if (j.isOfflineOnly) return false
        if (j.platforms.length > 0 && j.platforms.every((p) => disabledPlatformSet.has(p))) {
          return false
        }
        return true
      }),
    [allUnifiedJobs, disabledPlatformSet]
  )

  // Item #573 P0-2: When opened for an explicit single-platform + account target that has neither a saved prompt
  // nor a live option yet (e.g. Account 2 without saved prompt), materialize an explicit account-bound draft entry
  // so it NEVER hijacks Account 1's saved prompt or silently falls into unified `all:title:...` mode.
  const unifiedJobs = useMemo<UnifiedJobEntry[]>(() => {
    const cleanTitle = initialJobTitle?.trim() || ''
    const cleanAcc = initialAccountId?.trim() || ''
    if (
      !open ||
      !cleanTitle ||
      !isSinglePlatformId(initialPlatformFilter) ||
      !cleanAcc ||
      cleanAcc === 'all'
    ) {
      return baseUnifiedJobs
    }
    const baseRes = resolveUnifiedJobEntryTarget(
      baseUnifiedJobs,
      {
        entryKey: initialEntryKey,
        jobKey: initialJobKey,
        jobTitle: cleanTitle,
        platform: initialPlatformFilter,
        accountId: cleanAcc
      },
      { configuredAccounts }
    )
    if (baseRes.entry || baseRes.ambiguous.length > 0) {
      return baseUnifiedJobs
    }
    const norm = normalizeCalibrationTitleKey(cleanTitle)
    const normAcc = normalizeAccountId(cleanAcc)
    const parsedInitKey = parseCalibrationJobKey(initialJobKey)
    const draftJobId =
      parsedInitKey &&
      !parsedInitKey.isUnifiedAll &&
      !parsedInitKey.isSyntheticTitleKey &&
      (!parsedInitKey.platform || parsedInitKey.platform === initialPlatformFilter) &&
      (!parsedInitKey.accountId || normalizeAccountId(parsedInitKey.accountId) === normAcc)
        ? parsedInitKey.comparableRealJobId
        : null
    const baseDraftEntryKey = `${initialPlatformFilter}@${normAcc}::${norm}`
    const baseExists = baseUnifiedJobs.some((j) => j.entryKey === baseDraftEntryKey)
    const draftEntryKey =
      baseExists && draftJobId ? `${baseDraftEntryKey}#${draftJobId}` : baseDraftEntryKey
    if (baseUnifiedJobs.some((j) => j.entryKey === draftEntryKey)) {
      return baseUnifiedJobs
    }
    const draftEntry: UnifiedJobEntry = {
      entryKey: draftEntryKey,
      normTitle: norm,
      jobTitle: cleanTitle,
      masterRecord: null,
      legacyRecord: null,
      platforms: [initialPlatformFilter],
      syncedActivePlatforms: [],
      platformStatus: { [initialPlatformFilter]: 'linked' },
      scopedPlatform: initialPlatformFilter,
      accountId: normAcc,
      accountLabel: null,
      accountName: null,
      jobId: draftJobId,
      isManualOnly: false,
      hasPrompt: false,
      calibrationStatus: 'draft',
      version: 0,
      updatedAt: null
    }
    return [draftEntry, ...baseUnifiedJobs]
  }, [
    open,
    baseUnifiedJobs,
    initialEntryKey,
    initialJobKey,
    initialJobTitle,
    initialPlatformFilter,
    initialAccountId,
    configuredAccounts
  ])

  // Historical Standard Library: configured offline prompts only, strictly respecting disabledPlatforms
  const effectiveHistoricalStandards = useMemo<HistoricalStandardEntry[]>(() => {
    const base: HistoricalStandardEntry[] =
      historicalStandardsProp !== undefined
        ? historicalStandardsProp
        : items
            .filter((item) => item.jobStatus === 'offline' && item.prompt.trim().length > 0)
            .map((item) => ({
              jobKey: item.jobKey,
              platform: item.platform,
              accountId: item.accountId ?? null,
              accountLabel: item.accountLabel ?? null,
              accountName: item.accountName ?? null,
              jobId: item.jobId,
              jobTitle: item.jobTitle,
              prompt: item.prompt,
              ...(item.platformKeywords ? { platformKeywords: item.platformKeywords } : {}),
              calibrationStatus: item.calibrationStatus ?? 'calibrating',
              version: item.version ?? 1,
              updatedAt: item.updatedAt,
              lastSeenOnlineAt: item.lastSeenOnlineAt ?? null,
              zhiyuStats: null
            }))
    return base.filter(
      (entry) => entry.platform === 'all' || !disabledPlatformSet.has(entry.platform)
    )
  }, [historicalStandardsProp, items, disabledPlatformSet])

  const enabledCalibrationPlatforms = useMemo(
    () => CALIBRATION_PLATFORMS.filter((p) => !disabledPlatformSet.has(p.id)),
    [disabledPlatformSet]
  )
  const visibleCalibrationPlatforms = useMemo(
    () =>
      enabledCalibrationPlatforms.length > 0 ? enabledCalibrationPlatforms : CALIBRATION_PLATFORMS,
    [enabledCalibrationPlatforms]
  )

  const platformFilteredHistoricalStandards = useMemo(() => {
    if (platformFilter === 'all') return effectiveHistoricalStandards
    if (platformFilter === 'manual') {
      return effectiveHistoricalStandards.filter((e) => e.platform === 'all')
    }
    return effectiveHistoricalStandards.filter((e) => e.platform === platformFilter)
  }, [effectiveHistoricalStandards, platformFilter])

  const accountFilterOptions = useMemo(
    () =>
      computeAccountFilterOptions(unifiedJobs, platformFilter, configuredAccounts, {
        historicalStandards: effectiveHistoricalStandards,
        section: railSection,
        enabledPlatforms: visibleCalibrationPlatforms.map((p) => p.id)
      }),
    [
      unifiedJobs,
      platformFilter,
      configuredAccounts,
      effectiveHistoricalStandards,
      railSection,
      visibleCalibrationPlatforms
    ]
  )

  const selectedAccountFilterOption = useMemo(() => {
    if (accountFilter === 'all') return null
    return (
      accountFilterOptions.find(
        (opt) => opt.slotKey === accountFilter || opt.accountId === accountFilter
      ) ?? null
    )
  }, [accountFilter, accountFilterOptions])

  const filteredHistoricalStandards = useMemo(
    () =>
      accountFilterOptions.length > 0 && accountFilter !== 'all'
        ? filterHistoricalStandardsByAccount(platformFilteredHistoricalStandards, accountFilter)
        : platformFilteredHistoricalStandards,
    [platformFilteredHistoricalStandards, accountFilterOptions.length, accountFilter]
  )

  const selectedHistoryEntry = useMemo(
    () =>
      filteredHistoricalStandards.find((e) => e.jobKey === selectedHistoryKey) ??
      filteredHistoricalStandards[0] ??
      null,
    [filteredHistoricalStandards, selectedHistoryKey]
  )

  const platformCounts = useMemo(
    () => computePlatformFilterCounts(unifiedJobs),
    [unifiedJobs]
  )

  const historyPlatformCounts = useMemo(() => {
    const counts: Record<PlatformFilterValue, number> = {
      all: effectiveHistoricalStandards.length,
      liepin: 0,
      boss: 0,
      zhilian: 0,
      '51job': 0,
      manual: 0
    }
    for (const item of effectiveHistoricalStandards) {
      if (item.platform === 'all') {
        counts.manual += 1
      } else if (item.platform in counts) {
        counts[item.platform as PlatformId] += 1
      }
    }
    return counts
  }, [effectiveHistoricalStandards])

  const platformFilteredJobs = useMemo(
    () => filterUnifiedJobsByPlatform(unifiedJobs, platformFilter),
    [unifiedJobs, platformFilter]
  )

  const filteredJobs = useMemo(
    () =>
      accountFilterOptions.length > 0 && accountFilter !== 'all'
        ? filterUnifiedJobsByAccount(platformFilteredJobs, accountFilter)
        : platformFilteredJobs,
    [platformFilteredJobs, accountFilterOptions.length, accountFilter]
  )

  // Item #573 P0-4: Strict multi-stage initial target resolution
  const initialTargetResolution = useMemo(
    () =>
      resolveUnifiedJobEntryTarget(
        unifiedJobs,
        {
          entryKey: initialEntryKey,
          jobKey: initialJobKey,
          jobTitle: initialJobTitle,
          platform: isSinglePlatformId(initialPlatformFilter) ? initialPlatformFilter : null,
          accountId: initialAccountId
        },
        { configuredAccounts }
      ),
    [
      unifiedJobs,
      initialEntryKey,
      initialJobKey,
      initialJobTitle,
      initialPlatformFilter,
      initialAccountId,
      configuredAccounts
    ]
  )

  const hasExplicitInitialTarget = Boolean(
    initialEntryKey?.trim() || initialJobKey?.trim() || initialJobTitle?.trim()
  )

  // Look up selectedEntry strictly by exact entryKey first (never let account row hijack unified row)
  const selectedEntry = useMemo(() => {
    if (addingManual) return null
    if (selectedNormTitle !== null) {
      const exactEntry = unifiedJobs.find((j) => j.entryKey === selectedNormTitle)
      if (exactEntry) return exactEntry
      // When async refreshJobPrompts loads real prompts/availableJobs:
      // 1) A peer job with a different real ID on the same account may split `platform@acc::title` <-> `platform@acc::title#<realId>`;
      // 2) Or a temporary pre-load single-account draft `platform@default::title[#realId]` may converge onto the loaded unified entry `title` (Item #611).
      if (
        initialTargetResolution.entry &&
        (initialTargetResolution.entry.entryKey.startsWith(`${selectedNormTitle}#`) ||
          selectedNormTitle.startsWith(`${initialTargetResolution.entry.entryKey}#`) ||
          (!initialTargetResolution.entry.scopedPlatform &&
            (selectedNormTitle.endsWith(`::${initialTargetResolution.entry.normTitle}`) ||
              selectedNormTitle.includes(`::${initialTargetResolution.entry.normTitle}#`))))
      ) {
        return initialTargetResolution.entry
      }
      const titleMatches = unifiedJobs.filter((j) => j.normTitle === selectedNormTitle)
      if (titleMatches.length === 1) return titleMatches[0]!
      return null
    }
    if (initialTargetResolution.entry) return initialTargetResolution.entry
    if (initialTargetResolution.ambiguous.length > 1) return null
    if (hasExplicitInitialTarget) return null
    return filteredJobs[0] ?? unifiedJobs[0] ?? null
  }, [
    addingManual,
    selectedNormTitle,
    unifiedJobs,
    initialTargetResolution,
    hasExplicitInitialTarget,
    filteredJobs
  ])

  const ambiguousTargetEntries = useMemo<UnifiedJobEntry[]>(() => {
    if (addingManual || selectedEntry !== null || selectedNormTitle !== null) return []
    return initialTargetResolution.ambiguous.length > 1 ? initialTargetResolution.ambiguous : []
  }, [addingManual, selectedEntry, selectedNormTitle, initialTargetResolution.ambiguous])

  const duplicateScopedTitleKeys = useMemo(() => {
    const counts = new Map<string, number>()
    for (const j of unifiedJobs) {
      if (!j.scopedPlatform) continue
      const k = `${j.scopedPlatform}@${j.accountId ?? 'default'}::${j.normTitle}`
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    const dups = new Set<string>()
    for (const [k, cnt] of counts.entries()) {
      if (cnt > 1) dups.add(k)
    }
    return dups
  }, [unifiedJobs])

  const getDistinctRealIdBadge = (job: UnifiedJobEntry): string | null => {
    if (!job.scopedPlatform) return null
    const k = `${job.scopedPlatform}@${job.accountId ?? 'default'}::${job.normTitle}`
    if (!duplicateScopedTitleKeys.has(k)) return null
    return formatShortJobIdLabel(
      extractComparableRealJobId(job.masterRecord?.jobKey ?? job.legacyRecord?.jobKey, job.jobId)
    )
  }

  const baseActiveRecord = addingManual
    ? null
    : (selectedEntry?.masterRecord ?? selectedEntry?.legacyRecord ?? null)
  const selectedEntryRealJobId = selectedEntry
    ? extractComparableRealJobId(
        selectedEntry.masterRecord?.jobKey ?? selectedEntry.legacyRecord?.jobKey,
        selectedEntry.jobId
      )
    : null
  const overrideRealJobId = boundRecordOverride
    ? extractComparableRealJobId(boundRecordOverride.jobKey, boundRecordOverride.jobId)
    : null
  const activeRecord =
    !addingManual &&
    boundRecordOverride &&
    ((baseActiveRecord && boundRecordOverride.jobKey === baseActiveRecord.jobKey) ||
      (selectedEntry &&
        normalizeCalibrationTitleKey(boundRecordOverride.jobTitle) === selectedEntry.normTitle &&
        (!selectedEntry.scopedPlatform ||
          boundRecordOverride.platform === selectedEntry.scopedPlatform) &&
        (!selectedEntry.accountId ||
          (boundRecordOverride.accountId ?? 'default') === selectedEntry.accountId) &&
        (!selectedEntryRealJobId ||
          !overrideRealJobId ||
          selectedEntryRealJobId === overrideRealJobId))) &&
    (!baseActiveRecord || boundRecordOverride.updatedAt >= baseActiveRecord.updatedAt)
      ? boundRecordOverride
      : baseActiveRecord

  const activeJobTitle = addingManual
    ? manualTitle.trim()
    : (selectedEntry?.jobTitle ?? (ambiguousTargetEntries.length > 0 ? '' : (initialJobTitle?.trim() ?? '')))

  // Detect collision when manually creating a job whose title matches an existing saved prompt
  const manualCollidingRecord = useMemo<JobPromptRecord | null>(() => {
    if (!addingManual) return null
    const clean = manualTitle.trim()
    if (!clean) return null
    const norm = normalizeCalibrationTitleKey(clean)
    const targetKey = buildMasterJobKey(clean)
    return (
      items.find((it) => it.jobKey === targetKey && it.prompt.trim().length > 0) ??
      items.find(
        (it) =>
          it.platform === 'all' &&
          normalizeCalibrationTitleKey(it.jobTitle) === norm &&
          it.prompt.trim().length > 0
      ) ??
      unifiedJobs.find((u) => !u.scopedPlatform && u.normTitle === norm && u.hasPrompt)?.masterRecord ??
      unifiedJobs.find((u) => !u.scopedPlatform && u.normTitle === norm && u.hasPrompt)?.legacyRecord ??
      null
    )
  }, [addingManual, manualTitle, items, unifiedJobs])

  const isScopedAccountJob = Boolean(!addingManual && selectedEntry?.scopedPlatform)
  const isLegacySinglePlatformRecord = Boolean(
    !addingManual &&
      selectedEntry &&
      !selectedEntry.scopedPlatform &&
      activeRecord &&
      isSinglePlatformId(activeRecord.platform)
  )

  // Item #573 P1-3: Reuse existing unified record's exact jobKey on collision so PUT updates v1 -> v2 instead of spawning a duplicate v1!
  const manualTargetJobKey = useMemo(() => {
    const clean = activeJobTitle || 'job'
    if (
      addingManual &&
      manualCollidingRecord &&
      (manualCollidingRecord.platform === 'all' || manualCollidingRecord.jobKey.startsWith('all:'))
    ) {
      return manualCollidingRecord.jobKey
    }
    return buildMasterJobKey(clean)
  }, [addingManual, activeJobTitle, manualCollidingRecord])

  // Deterministic save target key (manual mode reuses colliding unified key or derives shared SHA-256 all:title:... key)
  const saveTargetJobKey = useMemo(() => {
    if (addingManual) {
      return manualTargetJobKey
    }
    if (isScopedAccountJob && selectedEntry) {
      return (
        activeRecord?.jobKey ??
        buildAccountScopedJobKey(
          selectedEntry.scopedPlatform!,
          selectedEntry.accountId,
          selectedEntry.jobId,
          activeJobTitle || 'job'
        )
      )
    }
    if (activeRecord && activeRecord.platform === 'all') {
      return activeRecord.jobKey
    }
    return buildMasterJobKey(activeJobTitle || 'job')
  }, [addingManual, manualTargetJobKey, activeJobTitle, isScopedAccountJob, selectedEntry, activeRecord])

  // Calibration request jobKey: preserves legacy single-platform key for backend scope checks while manual mode NEVER reuses previous jobKey
  const activeJobKey = addingManual
    ? manualTargetJobKey
    : (activeRecord?.jobKey ?? saveTargetJobKey)

  const openNonceRef = useRef(0)
  const asyncEpochRef = useRef(0)
  const saveSeqRef = useRef(0)
  const prevOpenRef = useRef(false)
  const manualWorkBoundTitleRef = useRef<string | null>(null)
  const lastSyncedRecordRef = useRef<string | null>(null)
  const prevScopeKeyRef = useRef<string | null>(null)
  const pendingOpenScopeKeyRef = useRef<string | null>(null)
  const openSettledRef = useRef(false)
  const latestTargetKeyRef = useRef<string>('')
  const latestTargetSnapshotRef = useRef<CalibrationTargetSnapshot | null>(null)

  const resetTransientDiffState = useCallback(
    (options?: {
      invalidateOverride?: boolean
      preserveExtraHint?: boolean
      preserveKeywordsOpen?: boolean
    }) => {
      asyncEpochRef.current += 1
      pendingOpenScopeKeyRef.current = null
      openSettledRef.current = true
      setCalibrating(false)
      setGenerating(false)
      setRollingBackVersion(null)
      setDiffResult(null)
      setDiffTargetSnapshot(null)
      setDiffDraftPrompt('')
      setEditingDiffFinal(false)
      setErrorMsg(null)
      setInfoMsg(null)
      if (!options?.preserveExtraHint) {
        setExtraHint('')
        manualWorkBoundTitleRef.current = null
      }
      if (!options?.preserveKeywordsOpen) {
        setKeywordsOpen(true)
      }
      if (options?.invalidateOverride) {
        setOverrideInvalidated(true)
      }
    },
    []
  )

  const hasUnsavedEdits = useMemo(() => {
    if (addingManual) {
      return (
        manualTitle.trim().length > 0 ||
        draftPrompt.trim().length > 0 ||
        CALIBRATION_PLATFORMS.some(({ id }) => (keywordInputs[id] ?? '').trim().length > 0)
      )
    }
    if (!selectedEntry) return false
    if (draftPrompt !== (activeRecord?.prompt ?? '')) return true
    for (const { id } of CALIBRATION_PLATFORMS) {
      const savedKw = (activeRecord?.platformKeywords?.[id] ?? []).join('、')
      if ((keywordInputs[id] ?? '') !== savedKw) return true
    }
    return false
  }, [addingManual, manualTitle, draftPrompt, keywordInputs, selectedEntry, activeRecord])

  const selectedHiddenByFilter = useMemo(
    () =>
      Boolean(
        !addingManual &&
          selectedEntry &&
          !filteredJobs.some((j) => j.entryKey === selectedEntry.entryKey)
      ),
    [addingManual, selectedEntry, filteredJobs]
  )

  // Item #573 P0-6: Lock single-platform scope for BOTH multi-account scoped rows AND legacy single-platform records
  const effectiveScopePlatform: PlatformId | 'all' =
    !addingManual && selectedEntry
      ? selectedEntry.scopedPlatform
        ? selectedEntry.scopedPlatform
        : isLegacySinglePlatformRecord && activeRecord && isSinglePlatformId(activeRecord.platform)
          ? activeRecord.platform
          : !selectedHiddenByFilter && isSinglePlatformId(platformFilter)
            ? platformFilter
            : 'all'
      : 'all'

  const effectiveScopeAccountId: string | null =
    !addingManual && selectedEntry
      ? selectedEntry.scopedPlatform
        ? selectedEntry.accountId ?? 'default'
        : isLegacySinglePlatformRecord && activeRecord
          ? (activeRecord.accountId?.trim() ||
              (!selectedHiddenByFilter && selectedAccountFilterOption
                ? selectedAccountFilterOption.accountId
                : null))
          : !selectedHiddenByFilter && selectedAccountFilterOption
            ? selectedAccountFilterOption.accountId
            : null
      : null

  const isAccountlessLegacySinglePlatform = Boolean(
    isLegacySinglePlatformRecord && !effectiveScopeAccountId
  )

  const effectiveScopeJobKey: string | null =
    !addingManual && selectedEntry ? activeJobKey : null

  const currentTargetSnapshot = useMemo<CalibrationTargetSnapshot | null>(() => {
    if (addingManual) {
      const clean = manualTitle.trim()
      if (!clean) return null
      const norm = normalizeCalibrationTitleKey(clean)
      return {
        targetJobKey: manualTargetJobKey,
        calibrationJobKey: manualTargetJobKey,
        normalizedTitle: norm,
        effectivePlatform: 'all',
        effectiveAccountId: null,
        baseVersion: manualCollidingRecord?.version ?? 0,
        mode: 'manual',
        entryKey: null
      }
    }
    if (!selectedEntry) return null
    return {
      targetJobKey: saveTargetJobKey,
      calibrationJobKey: activeJobKey,
      normalizedTitle: selectedEntry.normTitle,
      effectivePlatform: effectiveScopePlatform,
      effectiveAccountId: effectiveScopeAccountId,
      baseVersion: activeRecord?.version ?? 0,
      mode: 'existing',
      entryKey: selectedEntry.entryKey
    }
  }, [
    addingManual,
    manualTitle,
    manualTargetJobKey,
    manualCollidingRecord?.version,
    selectedEntry,
    saveTargetJobKey,
    activeJobKey,
    effectiveScopePlatform,
    effectiveScopeAccountId,
    activeRecord?.version
  ])

  const currentScopeKey = addingManual
    ? `manual:${normalizeCalibrationTitleKey(manualTitle)}|v${manualCollidingRecord?.version ?? 0}`
    : `${selectedEntry?.entryKey ?? 'none'}|${effectiveScopePlatform}|${effectiveScopeAccountId ?? 'all'}|v${activeRecord?.version ?? 0}`

  latestTargetKeyRef.current = currentScopeKey
  latestTargetSnapshotRef.current = currentTargetSnapshot

  const captureAsyncToken = () => ({
    openNonce: openNonceRef.current,
    asyncEpoch: asyncEpochRef.current,
    targetKey: latestTargetKeyRef.current
  })

  const isAsyncTokenCurrent = (token: {
    openNonce: number
    asyncEpoch: number
    targetKey: string
  }): boolean =>
    token.openNonce === openNonceRef.current &&
    token.asyncEpoch === asyncEpochRef.current &&
    token.targetKey === latestTargetKeyRef.current

  // SSR / initial-mount support for valid initialDiffPreview when rendered directly with open=true
  const effectiveDiffResult =
    diffResult ??
    (!prevOpenRef.current &&
    open &&
    initialDiffPreview &&
    isCalibrateResponseCompatibleWithTarget(initialDiffPreview, currentTargetSnapshot)
      ? initialDiffPreview
      : null)
  const effectiveDiffDraftPrompt =
    diffResult !== null
      ? diffDraftPrompt
      : (effectiveDiffResult?.revisedPrompt ?? diffDraftPrompt)

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    const justClosed = !open && prevOpenRef.current
    prevOpenRef.current = open

    if (justClosed) {
      openNonceRef.current += 1
      asyncEpochRef.current += 1
      saveSeqRef.current += 1
      openSettledRef.current = false
      pendingOpenScopeKeyRef.current = null
      prevScopeKeyRef.current = null
      lastSyncedRecordRef.current = null
      setSelectedNormTitle(null)
      setAddingManual(false)
      setSaving(false)
      setCalibrating(false)
      setGenerating(false)
      setRollingBackVersion(null)
      setDiffResult(null)
      setDiffTargetSnapshot(null)
      setDiffDraftPrompt('')
      setEditingDiffFinal(false)
      setExtraHint('')
      manualWorkBoundTitleRef.current = null
      setKeywordsOpen(true)
      setErrorMsg(null)
      setInfoMsg(null)
      setOverrideInvalidated(false)
      return
    }

    if (!justOpened) return

    openNonceRef.current += 1
    asyncEpochRef.current += 1
    saveSeqRef.current += 1
    openSettledRef.current = false
    setSaving(false)
    setCalibrating(false)
    setGenerating(false)
    setRollingBackVersion(null)
    setOverrideInvalidated(false)
    setActiveTab(initialTab)
    setPlatformFilter(initialPlatformFilter)
    setAccountFilter(initialAccountId?.trim() || 'all')
    setExtraHint('')
    manualWorkBoundTitleRef.current = null
    setKeywordsOpen(true)
    setErrorMsg(null)
    setInfoMsg(null)
    setEditingDiffFinal(false)
    setBoundRecordOverride(null)

    const resolution = resolveUnifiedJobEntryTarget(
      unifiedJobs,
      {
        entryKey: initialEntryKey,
        jobKey: initialJobKey,
        jobTitle: initialJobTitle,
        platform: isSinglePlatformId(initialPlatformFilter) ? initialPlatformFilter : null,
        accountId: initialAccountId
      },
      { configuredAccounts }
    )

    let resolvedEntry: UnifiedJobEntry | null = null
    let nextAddingManual = false
    let nextManualTitle = ''

    if (resolution.entry) {
      resolvedEntry = resolution.entry
      setSelectedNormTitle(resolution.entry.entryKey)
      setAddingManual(false)
    } else if (resolution.ambiguous.length > 1) {
      resolvedEntry = null
      setSelectedNormTitle(null)
      setAddingManual(false)
    } else if (initialJobTitle?.trim()) {
      nextAddingManual = true
      nextManualTitle = initialJobTitle.trim()
      setManualTitle(nextManualTitle)
      setAddingManual(true)
      setSelectedNormTitle(null)
    } else if (unifiedJobs.length > 0) {
      resolvedEntry = unifiedJobs[0]!
      setSelectedNormTitle(resolvedEntry.entryKey)
      setAddingManual(false)
    } else {
      nextAddingManual = true
      setAddingManual(true)
      setSelectedNormTitle(null)
    }

    // Atomically hydrate editor state & expected scopeKey on open so initialFeedbackOverride is NEVER wiped by stale pre-open selection
    const initRec = resolvedEntry
      ? (resolvedEntry.masterRecord ?? resolvedEntry.legacyRecord ?? null)
      : null
    const initSyncStamp = nextAddingManual
      ? null
      : initRec
        ? `${initRec.jobKey}@${initRec.updatedAt}`
        : `empty:${resolvedEntry?.entryKey ?? ''}`
    lastSyncedRecordRef.current = initSyncStamp
    setDraftPrompt(initRec?.prompt ?? '')
    setKeywordInputs({
      liepin: (initRec?.platformKeywords?.liepin ?? []).join('、'),
      boss: (initRec?.platformKeywords?.boss ?? []).join('、'),
      zhilian: (initRec?.platformKeywords?.zhilian ?? []).join('、'),
      '51job': (initRec?.platformKeywords?.['51job'] ?? []).join('、')
    })

    const initLegacySinglePlatform = Boolean(
      resolvedEntry &&
        !resolvedEntry.scopedPlatform &&
        initRec &&
        isSinglePlatformId(initRec.platform)
    )
    const initEffectivePlatform: PlatformId | 'all' = resolvedEntry
      ? resolvedEntry.scopedPlatform
        ? resolvedEntry.scopedPlatform
        : initLegacySinglePlatform && initRec && isSinglePlatformId(initRec.platform)
          ? initRec.platform
          : isSinglePlatformId(initialPlatformFilter)
            ? initialPlatformFilter
            : 'all'
      : 'all'
    const initAccountTrim = initialAccountId?.trim() || ''
    const initMatchedAccountOpt =
      initAccountTrim && initAccountTrim !== 'all'
        ? accountFilterOptions.find(
            (opt) => opt.slotKey === initAccountTrim || opt.accountId === initAccountTrim
          ) ?? null
        : null
    const initEffectiveAccountId: string | null = resolvedEntry
      ? resolvedEntry.scopedPlatform
        ? resolvedEntry.accountId ?? 'default'
        : initLegacySinglePlatform && initRec
          ? (initRec.accountId?.trim() || initMatchedAccountOpt?.accountId || null)
          : (initMatchedAccountOpt?.accountId ?? null)
      : null

    const initSaveKey = nextAddingManual
      ? buildMasterJobKey(nextManualTitle || 'job')
      : resolvedEntry?.scopedPlatform
        ? (initRec?.jobKey ??
          buildAccountScopedJobKey(
            resolvedEntry.scopedPlatform,
            resolvedEntry.accountId,
            resolvedEntry.jobId,
            resolvedEntry.jobTitle
          ))
        : initRec && initRec.platform === 'all'
          ? initRec.jobKey
          : buildMasterJobKey(resolvedEntry?.jobTitle || 'job')

    const initTargetSnap: CalibrationTargetSnapshot | null = nextAddingManual
      ? nextManualTitle
        ? {
            targetJobKey: initSaveKey,
            calibrationJobKey: initSaveKey,
            normalizedTitle: normalizeCalibrationTitleKey(nextManualTitle),
            effectivePlatform: 'all',
            effectiveAccountId: null,
            baseVersion: 0,
            mode: 'manual',
            entryKey: null
          }
        : null
      : resolvedEntry
        ? {
            targetJobKey: initSaveKey,
            calibrationJobKey: initRec?.jobKey ?? initSaveKey,
            normalizedTitle: resolvedEntry.normTitle,
            effectivePlatform: initEffectivePlatform,
            effectiveAccountId: initEffectiveAccountId,
            baseVersion: initRec?.version ?? 0,
            mode: 'existing',
            entryKey: resolvedEntry.entryKey
          }
        : null

    const expectedScopeKey = nextAddingManual
      ? `manual:${normalizeCalibrationTitleKey(nextManualTitle)}|v0`
      : `${resolvedEntry?.entryKey ?? 'none'}|${initEffectivePlatform}|${initEffectiveAccountId ?? 'all'}|v${initRec?.version ?? 0}`
    pendingOpenScopeKeyRef.current = expectedScopeKey
    prevScopeKeyRef.current = expectedScopeKey

    if (initialDiffPreview) {
      if (isCalibrateResponseCompatibleWithTarget(initialDiffPreview, initTargetSnap)) {
        setDiffResult(initialDiffPreview)
        setDiffTargetSnapshot(initTargetSnap)
        setDiffDraftPrompt(initialDiffPreview.revisedPrompt)
      } else {
        setDiffResult(null)
        setDiffTargetSnapshot(null)
        setDiffDraftPrompt('')
        setErrorMsg('检测到与当前岗位不匹配的预载 Diff 草稿，已自动拦截以防跨岗覆盖，请重新生成 Diff。')
      }
    } else {
      setDiffResult(null)
      setDiffTargetSnapshot(null)
      setDiffDraftPrompt('')
    }
  }, [
    open,
    initialTab,
    initialDiffPreview,
    initialPlatformFilter,
    initialAccountId,
    initialJobKey,
    initialEntryKey,
    initialJobTitle,
    unifiedJobs,
    accountFilterOptions,
    configuredAccounts
  ])

  // Invalidate stale Diff preview & initial override whenever active job, manual title, version, or platform/account scope changes AFTER open settles
  useEffect(() => {
    if (!open) return
    if (pendingOpenScopeKeyRef.current !== null) {
      if (currentScopeKey === pendingOpenScopeKeyRef.current) {
        pendingOpenScopeKeyRef.current = null
        prevScopeKeyRef.current = currentScopeKey
        openSettledRef.current = true
      }
      return
    }
    if (!openSettledRef.current) {
      prevScopeKeyRef.current = currentScopeKey
      openSettledRef.current = true
      return
    }
    if (prevScopeKeyRef.current !== null && prevScopeKeyRef.current !== currentScopeKey) {
      const sameManualMode =
        prevScopeKeyRef.current.startsWith('manual:') && currentScopeKey.startsWith('manual:')
      const prevManualNorm = sameManualMode
        ? prevScopeKeyRef.current.slice('manual:'.length).split('|')[0] ?? ''
        : ''
      const nextManualNorm = sameManualMode
        ? currentScopeKey.slice('manual:'.length).split('|')[0] ?? ''
        : ''
      const manualTitleChangedAfterWork =
        sameManualMode &&
        prevManualNorm !== nextManualNorm &&
        (diffResult !== null ||
          diffTargetSnapshot !== null ||
          (manualWorkBoundTitleRef.current !== null &&
            manualWorkBoundTitleRef.current !== nextManualNorm))
      resetTransientDiffState({
        invalidateOverride: true,
        preserveExtraHint: sameManualMode && !manualTitleChangedAfterWork,
        preserveKeywordsOpen: sameManualMode
      })
    }
    prevScopeKeyRef.current = currentScopeKey
  }, [open, currentScopeKey, resetTransientDiffState, diffResult, diffTargetSnapshot])

  // Sync editor fields when selected job changes
  useEffect(() => {
    if (!open || addingManual || !selectedEntry) return
    const syncStamp = activeRecord
      ? `${activeRecord.jobKey}@${activeRecord.updatedAt}`
      : `empty:${selectedEntry.entryKey}`
    if (lastSyncedRecordRef.current === syncStamp) return
    const hadPriorSync = lastSyncedRecordRef.current !== null
    lastSyncedRecordRef.current = syncStamp
    setDraftPrompt(activeRecord?.prompt ?? '')
    setKeywordInputs({
      liepin: (activeRecord?.platformKeywords?.liepin ?? []).join('、'),
      boss: (activeRecord?.platformKeywords?.boss ?? []).join('、'),
      zhilian: (activeRecord?.platformKeywords?.zhilian ?? []).join('、'),
      '51job': (activeRecord?.platformKeywords?.['51job'] ?? []).join('、')
    })
    if (hadPriorSync && openSettledRef.current) {
      resetTransientDiffState({ invalidateOverride: true })
    }
  }, [open, addingManual, activeRecord, selectedEntry, resetTransientDiffState])

  const currentPlatformKeywords = useMemo<PlatformKeywordsMap>(() => {
    const out: PlatformKeywordsMap = {}
    for (const { id } of CALIBRATION_PLATFORMS) {
      const parsed = parseKeywordsInput(keywordInputs[id] ?? '')
      if (parsed.length > 0) out[id] = parsed
    }
    return out
  }, [keywordInputs])

  const zhilianKeywordAudit = useMemo(() => {
    const rawZhilian =
      keywordInputs.zhilian ||
      (lastSyncedRecordRef.current === null && !addingManual
        ? (activeRecord?.platformKeywords?.zhilian ?? []).join('、')
        : '')
    return inspectZhilianKeywords(parseKeywordsInput(rawZhilian))
  }, [keywordInputs.zhilian, addingManual, activeRecord])

  const diffLines = useMemo(
    () => (effectiveDiffResult ? computeLineDiff(draftPrompt, effectiveDiffDraftPrompt) : []),
    [effectiveDiffResult, draftPrompt, effectiveDiffDraftPrompt]
  )
  const diffStats = useMemo(() => summarizeDiffStats(diffLines), [diffLines])

  const isInitialOverrideActive = useMemo(() => {
    if (overrideInvalidated) return false
    if (addingManual || !selectedEntry) return false
    if (!initialFeedbackOverride || initialFeedbackOverride.length === 0) return false
    const normInitialTitle = initialJobTitle?.trim()
      ? normalizeCalibrationTitleKey(initialJobTitle)
      : ''
    if (normInitialTitle && selectedEntry.normTitle !== normInitialTitle) {
      return false
    }
    if (
      isSinglePlatformId(initialPlatformFilter) &&
      effectiveScopePlatform !== 'all' &&
      effectiveScopePlatform !== initialPlatformFilter
    ) {
      return false
    }
    if (
      initialAccountId?.trim() &&
      effectiveScopeAccountId &&
      normalizeAccountId(effectiveScopeAccountId) !== normalizeAccountId(initialAccountId)
    ) {
      return false
    }
    return true
  }, [
    overrideInvalidated,
    addingManual,
    selectedEntry,
    initialFeedbackOverride,
    initialJobTitle,
    initialPlatformFilter,
    initialAccountId,
    effectiveScopePlatform,
    effectiveScopeAccountId
  ])

  const effectiveMetrics = useMemo<CalibrationMetrics>(() => {
    if (addingManual || !selectedEntry) {
      return EMPTY_CALIBRATION_METRICS
    }
    if (candidates !== undefined) {
      const scoped = filterCandidatesForCalibrationScope(candidates, selectedEntry.jobTitle, {
        platform: effectiveScopePlatform,
        accountId: effectiveScopeAccountId,
        jobKey: effectiveScopeJobKey,
        disallowMultiAccountMerge: isAccountlessLegacySinglePlatform
      })
      return computeCalibrationMetrics(scoped)
    }
    const normInitialTitle = initialJobTitle?.trim()
      ? normalizeCalibrationTitleKey(initialJobTitle)
      : ''
    if (normInitialTitle && selectedEntry.normTitle !== normInitialTitle) {
      return EMPTY_CALIBRATION_METRICS
    }
    return metrics
  }, [
    addingManual,
    selectedEntry,
    candidates,
    effectiveScopePlatform,
    effectiveScopeAccountId,
    effectiveScopeJobKey,
    isAccountlessLegacySinglePlatform,
    initialJobTitle,
    metrics
  ])

  const effectiveFeedbackState = useMemo<CalibrationFeedbackCollection>(() => {
    if (addingManual || !selectedEntry) {
      return EMPTY_FEEDBACK_COLLECTION
    }
    const scopeOpts = {
      platform: effectiveScopePlatform,
      accountId: effectiveScopeAccountId,
      jobKey: effectiveScopeJobKey,
      disallowMultiAccountMerge: isAccountlessLegacySinglePlatform
    }
    if (isInitialOverrideActive && initialFeedbackOverride) {
      // Build trusted local lookup for unique attribution recovery when override samples lack accountId
      const localByPlatUid = new Map<string, ReviewCandidate[]>()
      if (candidates !== undefined) {
        for (const c of dedupeCandidatesForCalibration(candidates)) {
          if (!c.platform || !c.uid) continue
          const k = `${c.platform}:${c.uid}`
          const arr = localByPlatUid.get(k)
          if (arr) arr.push(c)
          else localByPlatUid.set(k, [c])
        }
      }

      const mergedAll: CalibrationFeedbackItem[] = []
      const seenComposite = new Set<string>()
      let excludedUnattributedCount = 0

      for (const rawFb of initialFeedbackOverride) {
        let fb = rawFb
        if (effectiveScopeAccountId && !fb.accountId?.trim() && fb.platform && fb.uid) {
          const localMatches = localByPlatUid.get(`${fb.platform}:${fb.uid}`) ?? []
          if (localMatches.length === 1 && localMatches[0]!.accountId?.trim()) {
            fb = { ...fb, accountId: localMatches[0]!.accountId }
          } else {
            excludedUnattributedCount += 1
            continue
          }
        }
        if (!isCalibrationFeedbackItemMatchingScope(fb, selectedEntry.jobTitle, scopeOpts)) {
          continue
        }
        const compKey = `${fb.platform ?? ''}:${normalizeAccountId(fb.accountId)}:${fb.uid}`
        if (seenComposite.has(compKey)) continue
        seenComposite.add(compKey)
        mergedAll.push(fb)
      }

      if (candidates !== undefined) {
        const hrFull = collectCalibrationFeedbackSummary(candidates, selectedEntry.jobTitle, {
          ...scopeOpts,
          maxItems: Number.MAX_SAFE_INTEGER
        })
        for (const hrItem of hrFull.items) {
          const compKey = `${hrItem.platform ?? ''}:${normalizeAccountId(hrItem.accountId)}:${hrItem.uid}`
          if (seenComposite.has(compKey)) continue
          seenComposite.add(compKey)
          mergedAll.push(hrItem)
        }
      }

      return buildCalibrationFeedbackCollection(mergedAll, 20, { excludedUnattributedCount })
    }
    if (candidates !== undefined) {
      return collectCalibrationFeedbackSummary(candidates, selectedEntry.jobTitle, scopeOpts)
    }
    const normInitialTitle = initialJobTitle?.trim()
      ? normalizeCalibrationTitleKey(initialJobTitle)
      : ''
    if (normInitialTitle && selectedEntry.normTitle !== normInitialTitle) {
      return EMPTY_FEEDBACK_COLLECTION
    }
    const safeLegacy = feedbackItems.filter((fb) =>
      isCalibrationFeedbackItemMatchingScope(fb, selectedEntry.jobTitle, scopeOpts)
    )
    return buildCalibrationFeedbackCollection(safeLegacy, 20)
  }, [
    addingManual,
    selectedEntry,
    effectiveScopePlatform,
    effectiveScopeAccountId,
    effectiveScopeJobKey,
    isAccountlessLegacySinglePlatform,
    isInitialOverrideActive,
    initialFeedbackOverride,
    candidates,
    initialJobTitle,
    feedbackItems
  ])

  const jobFeedbackItems = effectiveFeedbackState.items
  const totalFeedbackCount = effectiveFeedbackState.totalCount
  const diffFeedbackBreakdown = effectiveFeedbackState.breakdown
  const fullFeedbackBreakdown = effectiveFeedbackState.fullBreakdown
  const totalDisagreementsCount = effectiveFeedbackState.totalDisagreements
  const excludedUnattributedCount = effectiveFeedbackState.excludedUnattributedCount ?? 0
  const ambiguousMultiAccountBlocked = Boolean(effectiveFeedbackState.ambiguousMultiAccountBlocked)

  const recommendedHistory = useMemo(() => {
    if (addingManual || !selectedEntry || effectiveHistoricalStandards.length === 0) return []
    return recommendHistoricalStandards({
      targetTitle: selectedEntry.jobTitle,
      historicalStandards: effectiveHistoricalStandards,
      disabledPlatforms,
      limit: 3
    })
  }, [addingManual, selectedEntry, effectiveHistoricalStandards, disabledPlatforms])

  const resolveTargetBindPayload = (
    source: HistoricalStandardEntry,
    target: UnifiedJobEntry,
    confirmOverwrite: boolean
  ): BindFromHistoryInput => {
    const isScopedAccountJob = Boolean(target.scopedPlatform)
    const targetRec = target.masterRecord ?? target.legacyRecord
    const targetJobKey = isScopedAccountJob
      ? targetRec?.jobKey ??
        buildAccountScopedJobKey(
          target.scopedPlatform!,
          target.accountId,
          target.jobId,
          target.jobTitle
        )
      : targetRec?.jobKey ?? buildMasterJobKey(target.jobTitle)
    return {
      sourceJobKey: source.jobKey,
      targetJobKey,
      targetPlatform: isScopedAccountJob ? target.scopedPlatform! : (target.platforms[0] ?? 'all'),
      targetAccountId: target.accountId ?? 'default',
      targetAccountLabel: target.accountLabel ?? null,
      targetAccountName: target.accountName ?? null,
      targetJobId: target.jobId ?? targetRec?.jobId ?? null,
      targetJobTitle: target.jobTitle,
      confirmOverwrite
    }
  }

  const executeBindFromHistory = async (
    source: HistoricalStandardEntry,
    target: UnifiedJobEntry,
    confirmOverwrite: boolean
  ) => {
    const targetRec = target.masterRecord ?? target.legacyRecord
    const targetAlreadyHasPrompt =
      Boolean(target.hasPrompt) ||
      (target.entryKey === selectedEntry?.entryKey && draftPrompt.trim().length > 0)

    if (targetAlreadyHasPrompt && !confirmOverwrite) {
      setOverwriteConfirm({
        source,
        target,
        preview: {
          requiresOverwriteConfirm: true,
          targetJobKey: targetRec?.jobKey ?? buildMasterJobKey(target.jobTitle),
          existingVersion: targetRec?.version ?? target.version ?? 1,
          existingUpdatedAt: targetRec?.updatedAt ?? target.updatedAt ?? new Date().toISOString(),
          existingPromptPreview: (targetRec?.prompt ?? draftPrompt).slice(0, 220),
          sourceJobKey: source.jobKey,
          sourceJobTitle: source.jobTitle,
          sourcePlatform: source.platform,
          sourceVersion: source.version
        }
      })
      return
    }

    setBindingHistory(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const input = resolveTargetBindPayload(source, target, confirmOverwrite)
      let boundItem: JobPromptRecord
      if (onBindFromHistory) {
        const result = await onBindFromHistory(input)
        boundItem = result.item
      } else {
        const clonedKws: PlatformKeywordsMap | undefined = source.platformKeywords
          ? JSON.parse(JSON.stringify(source.platformKeywords))
          : undefined
        const fallbackKey = input.targetJobKey || buildMasterJobKey(input.targetJobTitle)
        boundItem = await onSavePrompt(fallbackKey, {
          platform: input.targetPlatform,
          accountId: input.targetAccountId,
          accountLabel: input.targetAccountLabel,
          accountName: input.targetAccountName,
          jobId: input.targetJobId,
          jobTitle: input.targetJobTitle,
          prompt: source.prompt,
          platformKeywords: clonedKws,
          calibrationStatus: 'calibrating',
          revisionSummary: `复用过往标准《${source.jobTitle}》(v${source.version})`,
          autoPushConfig: null
        })
      }
      setOverwriteConfirm(null)
      setBoundRecordOverride(boundItem)
      setRailSection('active')
      setAddingManual(false)
      setSelectedNormTitle(target.entryKey)
      setDraftPrompt(boundItem.prompt)
      setKeywordInputs({
        liepin: (boundItem.platformKeywords?.liepin ?? []).join('、'),
        boss: (boundItem.platformKeywords?.boss ?? []).join('、'),
        zhilian: (boundItem.platformKeywords?.zhilian ?? []).join('、'),
        '51job': (boundItem.platformKeywords?.['51job'] ?? []).join('、')
      })
      setActiveTab('master')
      setInfoMsg(
        `已从《${source.jobTitle}》创建独立副本并关闭自动推知遇，核对后可随时微调保存（不影响过往标准原件）。`
      )
    } catch (err) {
      const apiErr = err as Error & {
        code?: string
        details?: { preview?: BindFromHistoryOverwritePreview }
      }
      if (apiErr.code === 'TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED' && !confirmOverwrite) {
        setOverwriteConfirm({
          source,
          target,
          preview: apiErr.details?.preview ?? null
        })
        return
      }
      setErrorMsg(apiErr.message || String(err))
    } finally {
      setBindingHistory(false)
    }
  }

  // Allow Escape key to close the calibration modal anytime
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, onClose])

  if (!open) return null

  const handleSaveMaster = async (overrides?: {
    prompt?: string
    platformKeywords?: PlatformKeywordsMap
    calibrationStatus?: JobCalibrationStatus
    revisionSummary?: string
    feedbackCount?: number
  }): Promise<JobPromptRecord | null> => {
    const title = activeJobTitle.trim()
    if (!title) {
      setErrorMsg('请先选择或输入岗位名称。')
      return null
    }
    const nextPrompt = (overrides?.prompt ?? draftPrompt).trim()
    if (!nextPrompt) {
      setErrorMsg('通用核心 JD 画像内容不能为空。')
      return null
    }
    const reqToken = captureAsyncToken()
    const mySaveSeq = ++saveSeqRef.current
    const snapshotEntry = selectedEntry
    const snapshotScoped = isScopedAccountJob
    const wasManualCreate = addingManual
    const targetKey = saveTargetJobKey
    // Item #573 R4 P0-2: Re-verify real platform jobId before PUT so BK2 can NEVER overwrite BK3!
    if (!wasManualCreate && snapshotEntry) {
      const entryRealId = extractComparableRealJobId(
        snapshotEntry.masterRecord?.jobKey ?? snapshotEntry.legacyRecord?.jobKey,
        snapshotEntry.jobId
      )
      const targetRealId = extractComparableRealJobId(targetKey, snapshotEntry.jobId)
      if (entryRealId && targetRealId && entryRealId !== targetRealId) {
        setErrorMsg(
          `检测到目标职位 ID 冲突（入口 ID「${entryRealId}」与保存键「${targetKey}」不一致），已拦截以防跨岗覆盖。`
        )
        return null
      }
    }
    if (wasManualCreate) {
      manualWorkBoundTitleRef.current = normalizeCalibrationTitleKey(title)
    }

    setSaving(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const saved = await onSavePrompt(targetKey, {
        platform: snapshotScoped && snapshotEntry ? snapshotEntry.scopedPlatform! : 'all',
        ...(snapshotScoped && snapshotEntry
          ? {
              accountId: snapshotEntry.accountId ?? 'default',
              accountLabel: snapshotEntry.accountLabel ?? null,
              accountName: snapshotEntry.accountName ?? null,
              jobId: snapshotEntry.jobId ?? null
            }
          : { jobId: null }),
        jobTitle: title,
        prompt: nextPrompt,
        platformKeywords: overrides?.platformKeywords ?? currentPlatformKeywords,
        calibrationStatus: overrides?.calibrationStatus,
        revisionSummary: overrides?.revisionSummary,
        feedbackCount: overrides?.feedbackCount
      })
      // Item #573 P0-3 & P1-1: If target changed or drawer closed while save was in-flight,
      // abort cleanly and return `null` so callers (including handoff-to-bot) NEVER close the new drawer or open stale modals!
      if (!isAsyncTokenCurrent(reqToken)) {
        return null
      }
      setAddingManual(false)
      setSelectedNormTitle(
        snapshotScoped && snapshotEntry
          ? snapshotEntry.entryKey
          : normalizeCalibrationTitleKey(saved.jobTitle)
      )
      if (wasManualCreate && platformFilter !== 'all' && platformFilter !== 'manual') {
        setPlatformFilter('all')
      }
      lastSyncedRecordRef.current = `${saved.jobKey}@${saved.updatedAt}`
      setDraftPrompt(saved.prompt)
      setDiffResult(null)
      setDiffTargetSnapshot(null)
      setEditingDiffFinal(false)
      const accountSuffix =
        snapshotScoped && snapshotEntry
          ? `（${PLATFORM_META_BY_ID[snapshotEntry.scopedPlatform!].label}·${formatJobAccountDisplayName(snapshotEntry)} 独立口径）`
          : '（四平台 Bot 自动装配生效）'
      setInfoMsg(
        `已保存「${saved.jobTitle}」岗位画像 v${saved.version ?? 1}${accountSuffix}`
      )
      return saved
    } catch (err) {
      if (isAsyncTokenCurrent(reqToken)) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
      return null
    } finally {
      if (saveSeqRef.current === mySaveSeq) {
        setSaving(false)
      }
    }
  }

  const handleAiGenerateOrPolish = async () => {
    if (!onGeneratePrompt) return
    const title = activeJobTitle.trim()
    if (!title) {
      setErrorMsg('请先输入岗位名称。')
      return
    }
    const reqToken = captureAsyncToken()
    if (addingManual) {
      manualWorkBoundTitleRef.current = normalizeCalibrationTitleKey(title)
    }
    setGenerating(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const selectedJobId = !addingManual ? selectedEntry?.jobId?.trim() || undefined : undefined
      const selectedAccountId = !addingManual ? effectiveScopeAccountId?.trim() || undefined : undefined
      const res = await onGeneratePrompt({
        jobTitle: title,
        ...(selectedJobId ? { jobId: selectedJobId } : {}),
        platform: effectiveScopePlatform === 'all' ? 'all' : effectiveScopePlatform,
        ...(selectedAccountId ? { accountId: selectedAccountId } : {}),
        currentPrompt: draftPrompt,
        extraHint: extraHint.trim() || undefined
      })
      if (!isAsyncTokenCurrent(reqToken)) return
      setDraftPrompt(res.prompt)
      setInfoMsg(
        res.jdSource?.applied
          ? `${res.jdSource.summaryZh}（由 ${res.model} ${res.mode === 'polish' ? '润色' : '起草'}，请核对后点击「保存主画像」。）`
          : `已由 ${res.model} ${res.mode === 'polish' ? '润色' : '起草'}主画像草稿，请核对后点击「保存主画像」。`
      )
    } catch (err) {
      if (!isAsyncTokenCurrent(reqToken)) return
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (isAsyncTokenCurrent(reqToken)) {
        setGenerating(false)
      }
    }
  }

  const handleRunCalibrationDiff = async () => {
    if (!onCalibratePrompt) return
    const title = activeJobTitle.trim()
    if (!title || !currentTargetSnapshot) {
      setErrorMsg('请先选择或输入岗位名称。')
      return
    }
    if (jobFeedbackItems.length === 0 && !extraHint.trim()) {
      setErrorMsg('请先在审阅台对至少 1 名候选人标注「误报/漏报/认同」，或填写一句补充纠偏说明。')
      return
    }
    const reqToken = captureAsyncToken()
    const snapshotAtRequest = currentTargetSnapshot
    // Item #573 R4 P0-2: Pre-generate real-ID guard so BK2 can NEVER send BK3 to calibrate!
    if (!addingManual && selectedEntry) {
      const entryRealId = extractComparableRealJobId(
        selectedEntry.masterRecord?.jobKey ?? selectedEntry.legacyRecord?.jobKey,
        selectedEntry.jobId
      )
      const reqJobKey = snapshotAtRequest.calibrationJobKey ?? snapshotAtRequest.targetJobKey
      const reqRealId = extractComparableRealJobId(reqJobKey, null)
      if (entryRealId && reqRealId && entryRealId !== reqRealId) {
        setErrorMsg(
          `检测到目标职位 ID 冲突（入口 ID「${entryRealId}」与请求键「${reqJobKey}」不一致），已拦截以防跨岗污染。`
        )
        return
      }
    }
    if (addingManual) {
      manualWorkBoundTitleRef.current = normalizeCalibrationTitleKey(title)
    }
    setCalibrating(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const res = await onCalibratePrompt({
        jobKey: snapshotAtRequest.calibrationJobKey ?? snapshotAtRequest.targetJobKey,
        jobTitle: title,
        ...(effectiveScopePlatform !== 'all' ? { platform: effectiveScopePlatform } : {}),
        ...(effectiveScopeAccountId ? { accountId: effectiveScopeAccountId } : {}),
        currentPrompt: draftPrompt,
        currentPlatformKeywords: currentPlatformKeywords,
        feedbackItems: jobFeedbackItems,
        extraHint: extraHint.trim() || undefined
      })
      if (
        !isAsyncTokenCurrent(reqToken) ||
        !isTargetSnapshotMatch(snapshotAtRequest, latestTargetSnapshotRef.current)
      ) {
        return
      }
      // Item #573 P1-4: Verify returned response's own jobKey/jobTitle matches active target snapshot!
      if (!isCalibrateResponseCompatibleWithTarget(res, snapshotAtRequest)) {
        setDiffResult(null)
        setDiffTargetSnapshot(null)
        setDiffDraftPrompt('')
        setEditingDiffFinal(false)
        setErrorMsg('检测到模型返回的岗位标识与当前目标岗位不一致，已自动拦截以防跨岗覆盖，请重试。')
        return
      }
      setDiffResult(res)
      setDiffTargetSnapshot(snapshotAtRequest)
      setDiffDraftPrompt(res.revisedPrompt)
      setEditingDiffFinal(false)
      setApplySuggestedKeywords(true)
      setActiveTab('diff')
    } catch (err) {
      if (!isAsyncTokenCurrent(reqToken)) return
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (isAsyncTokenCurrent(reqToken)) {
        setCalibrating(false)
      }
    }
  }

  const handleConfirmDiffApply = async () => {
    const activePreview = effectiveDiffResult
    if (!activePreview) return
    // Item #573 P0-1 & P1-4: Re-verify BOTH target snapshot AND response identity before applying Diff
    const boundSnapshot =
      diffTargetSnapshot ??
      (isCalibrateResponseCompatibleWithTarget(activePreview, currentTargetSnapshot)
        ? currentTargetSnapshot
        : null)
    if (
      !currentTargetSnapshot ||
      !boundSnapshot ||
      !isTargetSnapshotMatch(boundSnapshot, currentTargetSnapshot) ||
      !isCalibrateResponseCompatibleWithTarget(activePreview, currentTargetSnapshot)
    ) {
      setDiffResult(null)
      setDiffTargetSnapshot(null)
      setEditingDiffFinal(false)
      setErrorMsg('当前目标岗位、名称、模式、响应标识或基准版本已变更，已阻断旧 Diff 应用，请重新生成 Diff 后再确认生效。')
      return
    }
    const reqToken = captureAsyncToken()
    const mergedKws =
      applySuggestedKeywords && activePreview.suggestedPlatformKeywords
        ? mergePlatformKeywords(currentPlatformKeywords, activePreview.suggestedPlatformKeywords)
        : currentPlatformKeywords
    const saved = await handleSaveMaster({
      prompt: effectiveDiffDraftPrompt,
      platformKeywords: mergedKws,
      calibrationStatus: activeRecord?.calibrationStatus === 'calibrated' ? 'calibrated' : 'calibrating',
      revisionSummary: activePreview.changeSummary.slice(0, 2).join('；'),
      feedbackCount: activePreview.usedFeedbackCount
    })
    if (saved && isAsyncTokenCurrent(reqToken)) {
      setKeywordInputs({
        liepin: (saved.platformKeywords?.liepin ?? []).join('、'),
        boss: (saved.platformKeywords?.boss ?? []).join('、'),
        zhilian: (saved.platformKeywords?.zhilian ?? []).join('、'),
        '51job': (saved.platformKeywords?.['51job'] ?? []).join('、')
      })
      setActiveTab('master')
    }
  }

  const handleRollback = async (targetVersion: number) => {
    if (!onRollbackPrompt || !activeRecord) return
    const reqToken = captureAsyncToken()
    setRollingBackVersion(targetVersion)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const restored = await onRollbackPrompt(activeRecord.jobKey, targetVersion)
      if (!isAsyncTokenCurrent(reqToken)) return
      lastSyncedRecordRef.current = `${restored.jobKey}@${restored.updatedAt}`
      setDraftPrompt(restored.prompt)
      setKeywordInputs({
        liepin: (restored.platformKeywords?.liepin ?? []).join('、'),
        boss: (restored.platformKeywords?.boss ?? []).join('、'),
        zhilian: (restored.platformKeywords?.zhilian ?? []).join('、'),
        '51job': (restored.platformKeywords?.['51job'] ?? []).join('、')
      })
      setInfoMsg(`已无损回滚至 v${targetVersion}（保存为新版本 v${restored.version ?? targetVersion + 1}）`)
      setActiveTab('master')
    } catch (err) {
      if (!isAsyncTokenCurrent(reqToken)) return
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      if (isAsyncTokenCurrent(reqToken)) {
        setRollingBackVersion(null)
      }
    }
  }

  const handleMarkCalibratedAndHandoff = async () => {
    const reqToken = captureAsyncToken()
    const saved = await handleSaveMaster({
      calibrationStatus: 'calibrated',
      revisionSummary: '定稿放行并移交 Bot 常态寻聘'
    })
    if (!saved || !isAsyncTokenCurrent(reqToken)) {
      return
    }
    if (onHandoffToBot) {
      await onHandoffToBot(saved.jobTitle, saved)
      if (isAsyncTokenCurrent(reqToken)) {
        onClose()
      }
    }
  }

  const handleDeleteCurrent = async () => {
    if (!activeRecord) return
    setSaving(true)
    setErrorMsg(null)
    try {
      await onDeletePrompt(activeRecord.jobKey)
      setDraftPrompt('')
      setInfoMsg(`已删除「${activeRecord.jobTitle}」主画像`)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const syncTarget = resolveSyncTargetForFilter(platformFilter)
  const syncTargetMeta = syncTarget === 'all' ? null : PLATFORM_META_BY_ID[syncTarget]

  const handleSelectPlatformFilter = (nextFilter: PlatformFilterValue) => {
    if (saving) return
    const nextFiltered = filterUnifiedJobsByPlatform(unifiedJobs, nextFilter)
    if (nextFilter !== platformFilter) {
      resetTransientDiffState({ invalidateOverride: true })
    }
    setPlatformFilter(nextFilter)
    setAccountFilter('all')
    const nextSelected = resolveSelectionAfterFilterChange({
      filteredJobs: nextFiltered,
      currentSelectedNormTitle: selectedEntry?.entryKey ?? selectedNormTitle,
      hasUnsavedEdits,
      addingManual
    })
    if (nextSelected !== selectedNormTitle) {
      setSelectedNormTitle(nextSelected)
    }
  }

  const handleSelectAccountFilter = (nextAccountKey: string) => {
    if (saving) return
    if (nextAccountKey !== accountFilter) {
      resetTransientDiffState({ invalidateOverride: true })
    }
    setAccountFilter(nextAccountKey)
    let targetPlatformJobs = platformFilteredJobs
    if (nextAccountKey !== 'all' && nextAccountKey.includes(':')) {
      const [plat] = nextAccountKey.split(':')
      if (plat === 'liepin' || plat === 'boss' || plat === 'zhilian' || plat === '51job') {
        setPlatformFilter(plat)
        targetPlatformJobs = filterUnifiedJobsByPlatform(unifiedJobs, plat)
      }
    }
    const nextFiltered = filterUnifiedJobsByAccount(targetPlatformJobs, nextAccountKey)
    const nextSelected = resolveSelectionAfterFilterChange({
      filteredJobs: nextFiltered,
      currentSelectedNormTitle: selectedEntry?.entryKey ?? selectedNormTitle,
      hasUnsavedEdits,
      addingManual
    })
    if (nextSelected !== selectedNormTitle) {
      setSelectedNormTitle(nextSelected)
    }
  }

  const handleTriggerSyncLiveJobs = async (
    overrideTarget?: PlatformId | 'all',
    overrideAccountId?: string
  ) => {
    const effectivePlatform =
      overrideTarget ?? selectedAccountFilterOption?.platform ?? syncTarget
    const effectiveAccountId =
      overrideAccountId ??
      (effectivePlatform !== 'all' ? selectedAccountFilterOption?.accountId : undefined)
    setErrorMsg(null)
    setInfoMsg(null)

    if (selectedAccountFilterOption?.isLoggedOut && !overrideTarget) {
      const platFull = PLATFORM_META_BY_ID[selectedAccountFilterOption.platform!].fullLabel
      setErrorMsg(
        `${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 未登录，请先在左侧「${platFull}」页签切换至该账号扫码登录后再同步。`
      )
      return
    }

    try {
      const res = await onSyncLiveJobs(effectivePlatform, effectiveAccountId)
      if (res && typeof res === 'object') {
        if (res.summary && liveSyncSummary === null) {
          setInfoMsg(res.summary)
        }
        if (res.error) {
          setErrorMsg(res.error)
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const activeFilterCounts =
    railSection === 'historical' ? historyPlatformCounts : platformCounts

  const drawerSyncButtonLabel = selectedAccountFilterOption
    ? `同步 ${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label}`
    : syncTargetMeta
      ? accountFilterOptions.length >= 2
        ? `同步 ${syncTargetMeta.label} 全部账号`
        : `同步 ${syncTargetMeta.label} 在招岗`
      : '同步全部在招岗'

  const drawerSyncButtonTitle = selectedAccountFilterOption
    ? selectedAccountFilterOption.isLoggedOut
      ? `${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 未登录，点击查看扫码指引`
      : `仅触发 ${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 单槽位只读同步（不影响同平台其他账号）`
    : syncTargetMeta
      ? `从 ${syncTargetMeta.fullLabel} 同步最新在招岗位清单（同平台多账号严格串行防风控）`
      : '同步全部当前在线平台的在招岗位清单（跨平台并行、同平台多账号严格串行防风控）'

  const filterOptions: Array<{ id: PlatformFilterValue; label: string; count: number }> = [
    { id: 'all', label: '全部', count: activeFilterCounts.all },
    ...visibleCalibrationPlatforms.map((p) => ({
      id: p.id as PlatformFilterValue,
      label: p.label,
      count: activeFilterCounts[p.id]
    })),
    ...(activeFilterCounts.manual > 0
      ? [{ id: 'manual' as PlatformFilterValue, label: '手动', count: activeFilterCounts.manual }]
      : [])
  ]

  const revisions = activeRecord?.revisions ?? []

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      style={{ position: 'fixed', inset: 0, zIndex: 9999 }}
      role="dialog"
      aria-modal="true"
      aria-label="JD 画像校准与 Diff 修订"
      data-testid="calibration-diff-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        className="flex h-[min(86vh,760px)] max-h-[calc(100vh-32px)] w-[min(96vw,1080px)] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-xl border border-border-default bg-bg-canvas shadow-2xl"
        style={{
          height: 'min(86vh, 760px)',
          maxHeight: 'calc(100vh - 32px)',
          width: 'min(96vw, 1080px)',
          maxWidth: 'calc(100vw - 32px)'
        }}
        data-testid="calibration-diff-drawer-panel"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer Header */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-bg-subtle px-4 py-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Sparkles className="h-4 w-4 shrink-0 text-accent-ai" />
            <div className="min-w-0">
              <h2 className="truncate text-[14px] font-semibold text-text-primary">
                JD 主画像校准台 · 1 份通用口径 + 四平台极简检索词
              </h2>
              <p className="truncate text-[11px] text-text-muted">
                冷启动试抓纠偏后确认 Diff 生效，定稿即移交 @zp 与四平台专员常态运行
                {isDemoMode ? '（当前为演练模式）' : ''}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={syncingLive || saving}
              data-testid="sync-live-jobs-btn"
              data-sync-target={selectedAccountFilterOption?.platform ?? syncTarget}
              data-sync-account={selectedAccountFilterOption?.accountId ?? 'all'}
              onClick={() => void handleTriggerSyncLiveJobs()}
              className="er-btn er-btn-sm er-btn-outline"
              title={drawerSyncButtonTitle}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingLive ? 'animate-spin' : ''}`} />
              <span>{drawerSyncButtonLabel}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭校准面板"
              title="关闭 (Esc)"
              data-testid="close-calibration-drawer-btn"
              className="er-btn er-btn-sm er-btn-outline"
            >
              <X className="h-4 w-4" />
              <span>关闭</span>
            </button>
          </div>
        </div>

        {/* Narrow-viewport (< 640px) compact job selector so feedback rows keep full readable width */}
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-bg-subtle/60 px-3 py-2 sm:hidden"
          data-testid="calibration-narrow-job-bar"
        >
          <select
            aria-label="选择在招岗位"
            disabled={saving}
            value={addingManual ? '__manual__' : (selectedEntry?.entryKey ?? '')}
            onChange={(e) => {
              if (saving) return
              const val = e.target.value
              if (val === '__manual__') {
                resetTransientDiffState({ invalidateOverride: true })
                lastSyncedRecordRef.current = null
                setAddingManual(true)
                setManualTitle('')
                setDraftPrompt('')
                setKeywordInputs({ liepin: '', boss: '', zhilian: '', '51job': '' })
                setActiveTab('master')
                return
              }
              const target = unifiedJobs.find((u) => u.entryKey === val)
              if (target) {
                if (addingManual || selectedEntry?.entryKey !== target.entryKey) {
                  resetTransientDiffState({ invalidateOverride: true })
                }
                setAddingManual(false)
                setSelectedNormTitle(target.entryKey)
              }
            }}
            className="min-w-0 flex-1 rounded-md border border-border-default bg-bg-canvas px-2 py-1 text-[12px] text-text-primary"
          >
            {ambiguousTargetEntries.length > 1 && !selectedEntry && !addingManual && (
              <option value="">请选择目标岗位口径…</option>
            )}
            {filteredJobs.map((job) => {
              const idBadge = getDistinctRealIdBadge(job)
              return (
                <option key={job.entryKey} value={job.entryKey}>
                  {job.scopedPlatform
                    ? `[${PLATFORM_META_BY_ID[job.scopedPlatform].label}·${formatJobAccountDisplayName(job, configuredAccounts)}] `
                    : ''}
                  {job.jobTitle}
                  {idBadge ? ` [${idBadge}]` : ''}
                  {job.version > 0 ? ` (v${job.version})` : ''}
                </option>
              )
            })}
            <option value="__manual__">+ 新建手动岗位</option>
          </select>
        </div>

        {/* Main 2-Pane Body (stacks cleanly on < 640px; keeps 280px left rail on >= 640px) */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
          {/* Left Unified Job List (280px Dual Partition: 在招岗位 | 过往标准库) */}
          <aside className="hidden min-h-0 w-[280px] shrink-0 flex-col overflow-hidden border-r border-border-subtle bg-bg-subtle/60 sm:flex">
            {/* Dual-Partition Segmented Toggle */}
            <div
              className="flex shrink-0 items-center gap-1 border-b border-border-subtle bg-bg-inset/70 p-1.5"
              role="tablist"
              aria-label="岗位分区切换"
              data-testid="drawer-rail-section-toggle"
            >
              <button
                type="button"
                role="tab"
                disabled={saving}
                aria-selected={railSection === 'active'}
                data-testid="drawer-section-active"
                onClick={() => {
                  if (saving) return
                  setRailSection('active')
                  setDeleteHistoryConfirmKey(null)
                }}
                className={`flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors tabular-nums ${
                  railSection === 'active'
                    ? 'bg-bg-canvas text-text-primary shadow-2xs ring-1 ring-border-default'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                在招岗位 ({unifiedJobs.length})
              </button>
              <button
                type="button"
                role="tab"
                disabled={saving}
                aria-selected={railSection === 'historical'}
                data-testid="drawer-section-historical"
                onClick={() => {
                  if (saving) return
                  setRailSection('historical')
                  setDeleteHistoryConfirmKey(null)
                  if (!selectedHistoryKey && effectiveHistoricalStandards[0]) {
                    setSelectedHistoryKey(effectiveHistoricalStandards[0].jobKey)
                  }
                }}
                className={`flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors tabular-nums ${
                  railSection === 'historical'
                    ? 'bg-bg-canvas text-text-primary shadow-2xs ring-1 ring-border-default'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                过往标准库 ({effectiveHistoricalStandards.length})
              </button>
            </div>

            <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-3 py-2">
              <span className="text-[11px] font-semibold text-text-muted">
                {railSection === 'active'
                  ? `在招岗位（${filteredJobs.length}${platformFilter !== 'all' ? `/${unifiedJobs.length}` : ''}）`
                  : `过往标准库（${filteredHistoricalStandards.length}）`}
              </span>
              {railSection === 'active' && (
                <button
                  type="button"
                  disabled={saving}
                  data-testid="add-manual-job-btn"
                  onClick={() => {
                    if (saving) return
                    resetTransientDiffState({ invalidateOverride: true })
                    lastSyncedRecordRef.current = null
                    setAddingManual(true)
                    setManualTitle('')
                    setDraftPrompt('')
                    setKeywordInputs({ liepin: '', boss: '', zhilian: '', '51job': '' })
                    setActiveTab('master')
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-accent-ai hover:bg-accent-ai-soft disabled:opacity-50"
                >
                  <Plus className="h-3 w-3" />
                  <span>新建岗位</span>
                </button>
              )}
            </div>

            {/* Compact 4-Platform Filter Strip */}
            <div
              className="er-cal-filter-strip shrink-0"
              role="group"
              aria-label="按招聘平台筛选岗位"
              data-testid="calibration-platform-filter-strip"
            >
              {filterOptions.map((opt) => {
                const active = platformFilter === opt.id
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={saving}
                    aria-pressed={active}
                    data-testid={`calibration-platform-filter-${opt.id}`}
                    onClick={() => handleSelectPlatformFilter(opt.id)}
                    className={`er-cal-filter-pill ${active ? 'is-active' : ''}`}
                  >
                    <span>{opt.label}</span>
                    <span className="er-cal-filter-count">{opt.count}</span>
                  </button>
                )
              })}
            </div>

            {/* Config-Driven Secondary Account Filter Strip (visible across BOTH Active & Historical dual sections when multi-account) */}
            {accountFilterOptions.length > 0 && (
              <div
                className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle bg-bg-canvas/50 px-2.5 py-1.5"
                role="group"
                aria-label="按账号筛选岗位"
                data-testid="calibration-account-filter-strip"
              >
                <button
                  type="button"
                  disabled={saving}
                  aria-pressed={accountFilter === 'all'}
                  data-testid="calibration-account-filter-all"
                  onClick={() => handleSelectAccountFilter('all')}
                  className={`er-acc-pill ${accountFilter === 'all' ? 'is-active' : ''}`}
                >
                  <span>{syncTargetMeta ? `全部 ${syncTargetMeta.label}` : '全部账号'}</span>
                  <span className="er-acc-pill-cnt tabular-nums">
                    {railSection === 'historical'
                      ? platformFilteredHistoricalStandards.length
                      : platformFilteredJobs.length}
                  </span>
                </button>
                {accountFilterOptions.map((acc) => {
                  const inAllPlatformView = platformFilter === 'all'
                  const filterKey = inAllPlatformView
                    ? (acc.slotKey ?? acc.accountId)
                    : acc.accountId
                  const active =
                    accountFilter === acc.slotKey ||
                    (platformFilter === acc.platform && accountFilter === acc.accountId) ||
                    accountFilter === acc.accountId
                  const platId = acc.platform ?? (syncTargetMeta?.id ?? 'boss')
                  const dotRoleClass = acc.isLoggedOut
                    ? 'is-unlogged'
                    : acc.isDefault !== false
                      ? `is-primary plat-${platId}`
                      : `is-secondary plat-${platId}`
                  return (
                    <button
                      key={acc.slotKey ?? acc.accountId}
                      type="button"
                      disabled={saving}
                      aria-pressed={active}
                      data-testid={`calibration-account-filter-${inAllPlatformView ? (acc.slotKey ?? acc.accountId) : acc.accountId}`}
                      onClick={() => handleSelectAccountFilter(filterKey)}
                      className={`er-acc-pill ${acc.isDefault === false ? 'is-secondary' : ''} ${acc.isLoggedOut ? 'is-unlogged' : ''} ${active ? 'is-active' : ''}`}
                    >
                      <span className={`er-acc-pill-dot ${dotRoleClass}`} aria-hidden="true" />
                      <span>{inAllPlatformView ? (acc.fullLabel ?? acc.label) : acc.label}</span>
                      {acc.isLoggedOut ? (
                        <span className="er-acc-pill-warn">未登录</span>
                      ) : (
                        <span className="er-acc-pill-cnt tabular-nums">{acc.count}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}

            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              {railSection === 'historical' ? (
                filteredHistoricalStandards.length === 0 ? (
                  <div
                    className="rounded-lg border border-dashed border-border-default px-3 py-6 text-center text-[11.5px] text-text-muted"
                    data-testid="historical-library-empty"
                  >
                    暂无已沉淀的过往筛选标准；已下架但配置过条件的岗位会自动归档于此，供新在招岗一键复用。
                  </div>
                ) : (
                  filteredHistoricalStandards.map((hist) => {
                    const isSelected = selectedHistoryEntry?.jobKey === hist.jobKey
                    const platMeta =
                      hist.platform !== 'all' ? PLATFORM_META_BY_ID[hist.platform] : null
                    return (
                      <button
                        key={hist.jobKey}
                        type="button"
                        data-testid={`historical-standard-card-${hist.jobKey}`}
                        onClick={() => {
                          setSelectedHistoryKey(hist.jobKey)
                          setDeleteHistoryConfirmKey(null)
                        }}
                        className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
                          isSelected
                            ? 'border-accent-ai-border bg-accent-ai-soft/70 text-text-primary'
                            : 'border-transparent bg-transparent text-text-secondary hover:bg-bg-canvas'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-text-primary">
                            {hist.jobTitle}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-text-muted">
                            v{hist.version}
                          </span>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px]">
                          {platMeta ? (
                            <AccountAttributionBadge
                              platform={platMeta.id}
                              accountId={hist.accountId}
                              accountLabel={hist.accountLabel}
                              accountName={hist.accountName}
                              accountDisplayName={hist.accountDisplayName}
                              configuredAccounts={configuredAccounts}
                              multiAccount={isMultiAccountPlatform(platMeta.id, configuredAccounts, [
                                hist.accountId
                              ])}
                              size="xs"
                              testId={`history-card-account-badge-${hist.jobKey}`}
                            />
                          ) : (
                            <span className="er-plat-badge er-plat-badge-manual">通用</span>
                          )}
                          <span className="er-cal-offline-badge">
                            已下架 · {formatDateTime(hist.updatedAt).slice(0, 5)} 沉淀
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center justify-between gap-1 text-[10.5px]">
                          {hist.zhiyuStats ? (
                            <span className="er-zy-pill is-interview tabular-nums">
                              约面率 {hist.zhiyuStats.interviewRate}% ({hist.zhiyuStats.interviewCount}/
                              {hist.zhiyuStats.pushedCount})
                            </span>
                          ) : (
                            <span className="text-text-muted" data-testid="history-no-zhiyu-data">
                              知遇暂无数据
                            </span>
                          )}
                        </div>
                      </button>
                    )
                  })
                )
              ) : filteredJobs.length === 0 ? (
                <div
                  className="rounded-lg border border-dashed border-border-default px-3 py-6 text-center text-[11.5px] text-text-muted"
                  data-testid="calibration-filtered-empty"
                >
                  <p>
                    {selectedAccountFilterOption
                      ? selectedAccountFilterOption.isLoggedOut
                        ? `${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 尚未登录，请先前往左侧平台页签扫码登录`
                        : `${selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 暂无已同步在招岗位`
                      : platformFilter === 'manual'
                        ? '暂无纯手动新建岗位'
                        : syncTargetMeta
                          ? `${syncTargetMeta.fullLabel} 暂无已同步岗位`
                          : '暂无岗位，可同步在招岗或手动新建'}
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                    {selectedAccountFilterOption?.isLoggedOut &&
                      selectedAccountFilterOption.platform &&
                      onFocusChannelSlot && (
                        <button
                          type="button"
                          data-testid="drawer-empty-go-scan-btn"
                          onClick={() =>
                            onFocusChannelSlot(
                              selectedAccountFilterOption.platform!,
                              selectedAccountFilterOption.accountId
                            )
                          }
                          className="er-btn er-btn-sm er-btn-primary"
                        >
                          前往 {selectedAccountFilterOption.fullLabel ?? selectedAccountFilterOption.label} 扫码
                        </button>
                      )}
                    {(selectedAccountFilterOption || syncTargetMeta) &&
                      !selectedAccountFilterOption?.isLoggedOut && (
                        <button
                          type="button"
                          disabled={syncingLive}
                          data-testid="drawer-empty-sync-account-btn"
                          onClick={() =>
                            void handleTriggerSyncLiveJobs(
                              selectedAccountFilterOption?.platform ?? syncTargetMeta?.id,
                              selectedAccountFilterOption?.accountId
                            )
                          }
                          className="er-btn er-btn-sm er-btn-outline"
                        >
                          <RefreshCw className={`h-3 w-3 ${syncingLive ? 'animate-spin' : ''}`} />
                          <span>
                            同步{' '}
                            {selectedAccountFilterOption
                              ? (selectedAccountFilterOption.fullLabel ??
                                selectedAccountFilterOption.label)
                              : syncTargetMeta!.label}
                          </span>
                        </button>
                      )}
                    {(platformFilter !== 'all' || accountFilter !== 'all') && (
                      <button
                        type="button"
                        onClick={() => handleSelectPlatformFilter('all')}
                        className="er-btn er-btn-sm er-btn-ghost"
                      >
                        <span>查看全部</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                filteredJobs.map((job) => {
                  const isSelected = !addingManual && selectedEntry?.entryKey === job.entryKey
                  return (
                    <button
                      key={job.entryKey}
                      type="button"
                      disabled={saving}
                      data-testid={`calibration-job-card-${job.entryKey}`}
                      onClick={() => {
                        if (saving) return
                        if (addingManual || selectedEntry?.entryKey !== job.entryKey) {
                          resetTransientDiffState({ invalidateOverride: true })
                        }
                        setAddingManual(false)
                        setSelectedNormTitle(job.entryKey)
                      }}
                      className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-60 ${
                        isSelected
                          ? 'border-accent-ai-border bg-accent-ai-soft/70 text-text-primary'
                          : 'border-transparent bg-transparent text-text-secondary hover:bg-bg-canvas'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-text-primary">
                          {job.jobTitle}
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                          {getDistinctRealIdBadge(job) && (
                            <span
                              className="rounded bg-bg-inset px-1 py-0.5 font-mono text-[9.5px] text-text-muted"
                              title={`平台职位 ID: ${job.jobId ?? ''}`}
                            >
                              #{getDistinctRealIdBadge(job)}
                            </span>
                          )}
                          {job.version > 0 && (
                            <span className="font-mono text-[10px] text-text-muted">
                              v{job.version}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {job.platforms.length > 0 ? (
                          job.platforms.map((pid) => {
                            const isScopedMulti =
                              job.scopedPlatform === pid ||
                              isMultiAccountPlatform(pid, configuredAccounts, [job.accountId])
                            return (
                              <AccountAttributionBadge
                                key={pid}
                                platform={pid}
                                accountId={job.accountId}
                                accountLabel={job.accountLabel}
                                accountName={job.accountName}
                                configuredAccounts={configuredAccounts}
                                multiAccount={isScopedMulti}
                                size="xs"
                                testId={`job-platform-badge-${pid}`}
                              />
                            )
                          })
                        ) : (
                          <span
                            data-testid="job-platform-badge-manual"
                            title="本地手动新建岗位（无平台同步记录）"
                            className="er-plat-badge er-plat-badge-manual"
                          >
                            手动
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-1 text-[10.5px]">
                        <span
                          className={`rounded px-1.5 py-0.5 font-medium ${
                            job.calibrationStatus === 'calibrated'
                              ? 'bg-status-success-bg text-status-success'
                              : job.calibrationStatus === 'calibrating'
                                ? 'bg-status-warning-bg text-status-warning'
                                : 'bg-bg-inset text-text-muted'
                          }`}
                        >
                          {calibrationStatusLabel(job.calibrationStatus)}
                        </span>
                        <span className="text-text-muted">{formatDateTime(job.updatedAt)}</span>
                      </div>
                      {job.boundFrom && (
                        <div className="mt-1">
                          <span
                            className="er-provenance-chip truncate"
                            data-testid={`job-provenance-badge-${job.entryKey}`}
                            title={`独立副本复用自《${job.boundFrom.jobTitle}》(v${job.boundFrom.version})`}
                          >
                            ↳ 复用自《{job.boundFrom.jobTitle}》
                          </span>
                        </div>
                      )}
                    </button>
                  )
                })
              )}
            </div>
          </aside>

          {/* Right Workspace: Tabs (Master Prompt | AI Diff | History) */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {/* Sub-header Tabs */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2">
              <div className="flex items-center gap-1.5">
                {(
                  [
                    ['master', '主画像与平台检索词', Sparkles],
                    ['diff', `纠偏反哺 Diff (${jobFeedbackItems.length})`, GitCompare],
                    ['history', `版本历史 (${revisions.length})`, History]
                  ] as const
                ).map(([tabId, label, Icon]) => (
                  <button
                    key={tabId}
                    type="button"
                    data-testid={`calibration-tab-${tabId}`}
                    onClick={() => setActiveTab(tabId)}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                      activeTab === tabId
                        ? 'bg-accent-ai-soft text-accent-ai'
                        : 'text-text-secondary hover:bg-bg-subtle'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              {selectedEntry && !addingManual && (
                <div
                  className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted"
                  data-testid="calibration-drawer-metrics"
                >
                  <span>
                    本轮已校准{' '}
                    <strong className="text-text-primary">{effectiveMetrics.calibratedCount}</strong>{' '}
                    人
                    {effectiveMetrics.agreementRate !== null
                      ? ` · 一致率 ${effectiveMetrics.agreementRate}%`
                      : ''}
                    {effectiveMetrics.mismatchCount > 0 ? (
                      <>
                        {' · '}分歧{' '}
                        <strong className="text-text-primary">
                          {effectiveMetrics.mismatchCount}
                        </strong>
                        （误报{' '}
                        <strong className="text-rose-400">
                          {effectiveMetrics.falsePositiveCount}
                        </strong>
                        {' / '}漏报{' '}
                        <strong className="text-amber-400">
                          {effectiveMetrics.falseNegativeCount}
                        </strong>
                        ）
                      </>
                    ) : null}
                  </span>
                </div>
              )}
            </div>

            {/* Ambiguous multi-account disambiguation banner (Item #573 P0-4) */}
            {ambiguousTargetEntries.length > 1 && (
              <div
                className="border-b border-status-warning-border bg-status-warning-bg/70 px-4 py-2.5 text-[12px] text-status-warning"
                data-testid="calibration-ambiguous-target-banner"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    检测到「{initialJobTitle}」存在 {ambiguousTargetEntries.length}{' '}
                    个同名口径，为防跨账号误校准，请先明确选择目标口径：
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {ambiguousTargetEntries.map((entry) => (
                    <button
                      key={entry.entryKey}
                      type="button"
                      disabled={saving}
                      data-testid={`disambiguate-job-btn-${entry.entryKey}`}
                      onClick={() => {
                        if (saving) return
                        resetTransientDiffState({ invalidateOverride: false })
                        setAddingManual(false)
                        setSelectedNormTitle(entry.entryKey)
                      }}
                      className="er-btn er-btn-sm er-btn-outline"
                    >
                      {entry.scopedPlatform
                        ? `${PLATFORM_META_BY_ID[entry.scopedPlatform].label} · ${formatJobAccountDisplayName(entry, configuredAccounts)}`
                        : '全平台通用主画像'}
                      {getDistinctRealIdBadge(entry) ? ` · #${getDistinctRealIdBadge(entry)}` : ''}
                      {entry.version > 0 ? ` (v${entry.version})` : ''}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Alerts */}
            {(liveSyncSummary || liveSyncError || errorMsg || infoMsg) && (
              <div className="space-y-1 border-b border-border-subtle px-4 py-2 text-[12px]">
                {liveSyncSummary && (
                  <div
                    className="flex items-center gap-1.5 text-status-success"
                    data-testid="calibration-live-sync-summary"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>{liveSyncSummary}</span>
                  </div>
                )}
                {liveSyncError && (
                  <div
                    className="flex items-center gap-1.5 text-status-warning"
                    data-testid="calibration-live-sync-error"
                  >
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{liveSyncError}</span>
                  </div>
                )}
                {errorMsg && errorMsg !== liveSyncError && (
                  <div className="flex items-center gap-1.5 text-status-danger" data-testid="calibration-error">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}
                {infoMsg && infoMsg !== liveSyncSummary && (
                  <div className="flex items-center gap-1.5 text-status-success" data-testid="calibration-info">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>{infoMsg}</span>
                  </div>
                )}
              </div>
            )}

            {/* Tab Content */}
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {railSection === 'historical' ? (
                selectedHistoryEntry ? (
                  <div className="space-y-3" data-testid="historical-standard-preview">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 px-3 py-2.5">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Archive className="h-3.5 w-3.5 text-text-muted" />
                          <span className="truncate text-[13.5px] font-semibold text-text-primary">
                            {selectedHistoryEntry.jobTitle}
                          </span>
                          <span className="font-mono text-[11px] text-text-muted">
                            v{selectedHistoryEntry.version}
                          </span>
                          {selectedHistoryEntry.platform !== 'all' ? (
                            <AccountAttributionBadge
                              platform={selectedHistoryEntry.platform}
                              accountId={selectedHistoryEntry.accountId}
                              accountLabel={selectedHistoryEntry.accountLabel}
                              accountName={selectedHistoryEntry.accountName}
                              accountDisplayName={selectedHistoryEntry.accountDisplayName}
                              configuredAccounts={configuredAccounts}
                              multiAccount={isMultiAccountPlatform(
                                selectedHistoryEntry.platform,
                                configuredAccounts,
                                [selectedHistoryEntry.accountId]
                              )}
                              size="sm"
                              testId="drawer-history-header-account-badge"
                            />
                          ) : (
                            <span className="er-plat-badge er-plat-badge-manual">通用</span>
                          )}
                          <span className="er-cal-offline-badge">已下架 · 只读标准库</span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                          <span>沉淀于 {formatDateTime(selectedHistoryEntry.updatedAt)}</span>
                          {selectedHistoryEntry.zhiyuStats ? (
                            <span className="er-zy-pill is-interview tabular-nums">
                              历史知遇约面率 {selectedHistoryEntry.zhiyuStats.interviewRate}% (
                              {selectedHistoryEntry.zhiyuStats.interviewCount}/
                              {selectedHistoryEntry.zhiyuStats.pushedCount})
                            </span>
                          ) : (
                            <span>知遇暂无数据</span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {unifiedJobs.length > 0 && (
                          <div className="flex items-center gap-1.5">
                            <select
                              aria-label="选择要绑定的在招岗位"
                              data-testid="history-bind-target-select"
                              value={historyTargetJobKey || unifiedJobs[0]?.entryKey || ''}
                              onChange={(e) => setHistoryTargetJobKey(e.target.value)}
                              className="er-select-pill text-[11.5px]"
                            >
                              {unifiedJobs.map((u) => {
                                const targetPlatform =
                                  u.scopedPlatform ??
                                  (u.platforms.length === 1 ? u.platforms[0] : null)
                                const isTargetMulti = Boolean(
                                  targetPlatform &&
                                    (u.scopedPlatform ||
                                      isMultiAccountPlatform(targetPlatform, configuredAccounts, [
                                        u.accountId
                                      ]))
                                )
                                const targetPrefix =
                                  isTargetMulti && targetPlatform
                                    ? `[${formatPlatformAccountCompact(
                                        targetPlatform,
                                        resolveEffectiveAccountDisplayName({
                                          platform: targetPlatform,
                                          accountId: u.accountId,
                                          accountName: u.accountName,
                                          accountLabel: u.accountLabel,
                                          configuredAccounts
                                        })
                                      )}] `
                                    : ''
                                return (
                                  <option key={u.entryKey} value={u.entryKey}>
                                    {targetPrefix}
                                    {u.jobTitle}
                                    {u.hasPrompt ? '（已有条件）' : '（待配置）'}
                                  </option>
                                )
                              })}
                            </select>
                            <button
                              type="button"
                              disabled={bindingHistory}
                              data-testid="bind-selected-history-to-active-btn"
                              onClick={() => {
                                const targetKey = historyTargetJobKey || unifiedJobs[0]?.entryKey
                                const target = unifiedJobs.find((u) => u.entryKey === targetKey)
                                if (target) {
                                  void executeBindFromHistory(selectedHistoryEntry, target, false)
                                }
                              }}
                              className="er-btn er-btn-sm er-btn-primary"
                            >
                              {bindingHistory ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                              <span>绑定至在招岗</span>
                            </button>
                          </div>
                        )}

                        {deleteHistoryConfirmKey === selectedHistoryEntry.jobKey ? (
                          <div className="flex items-center gap-1.5 rounded-md border border-status-danger-border bg-status-danger-bg px-2 py-1 text-[11px] text-status-danger">
                            <span>仅删标准，不删候选人</span>
                            <button
                              type="button"
                              disabled={saving}
                              data-testid="delete-history-confirm-btn"
                              onClick={async () => {
                                setSaving(true)
                                try {
                                  await onDeletePrompt(selectedHistoryEntry.jobKey)
                                  setDeleteHistoryConfirmKey(null)
                                  setSelectedHistoryKey(null)
                                  setInfoMsg(`已从过往标准库删除《${selectedHistoryEntry.jobTitle}》`)
                                } catch (err) {
                                  setErrorMsg(err instanceof Error ? err.message : String(err))
                                } finally {
                                  setSaving(false)
                                }
                              }}
                              className="rounded bg-status-danger px-2 py-0.5 font-medium text-white"
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteHistoryConfirmKey(null)}
                              className="underline"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            data-testid="delete-history-btn"
                            onClick={() => setDeleteHistoryConfirmKey(selectedHistoryEntry.jobKey)}
                            className="er-btn er-btn-sm er-btn-ghost text-status-danger"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            <span>删除该旧标准</span>
                          </button>
                        )}
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 text-[11.5px] font-medium text-text-secondary">
                        主 JD 筛选标准（只读预览 · 绑定将深拷贝为独立副本）
                      </div>
                      <pre className="max-h-[300px] overflow-y-auto whitespace-pre-wrap rounded-lg border border-border-default bg-bg-subtle p-3 font-mono text-[12px] leading-relaxed text-text-primary">
                        {selectedHistoryEntry.prompt}
                      </pre>
                    </div>

                    {selectedHistoryEntry.platformKeywords &&
                      Object.keys(selectedHistoryEntry.platformKeywords).length > 0 && (
                        <div className="rounded-lg border border-border-subtle bg-bg-subtle/50 p-3">
                          <div className="mb-1.5 text-[11.5px] font-medium text-text-secondary">
                            沉淀的各平台补充检索词（随绑定一并深拷贝）
                          </div>
                          <div className="flex flex-wrap gap-2 text-[11.5px]">
                            {visibleCalibrationPlatforms
                              .filter(
                                (p) =>
                                  (selectedHistoryEntry.platformKeywords?.[p.id]?.length ?? 0) > 0
                              )
                              .map((p) => (
                                <div
                                  key={p.id}
                                  className="inline-flex items-center gap-1.5 rounded border border-border-subtle bg-bg-canvas px-2 py-1"
                                >
                                  <span className={`er-plat-badge er-plat-badge-${p.id}`}>
                                    {p.badge}
                                  </span>
                                  <span className="text-text-secondary">
                                    {(selectedHistoryEntry.platformKeywords?.[p.id] ?? []).join('、')}
                                  </span>
                                </div>
                              ))}
                          </div>
                        </div>
                      )}
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-border-default px-4 py-12 text-center text-[12.5px] text-text-muted">
                    暂无过往标准记录；已配置过筛选条件的岗位下架后会自动沉淀于此。
                  </div>
                )
              ) : activeTab === 'master' && (
                <div className="space-y-3">
                  {addingManual ? (
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-text-secondary">
                        新岗位名称（创建后全平台共享同一份主画像，默认标注为「手动」）
                      </label>
                      <input
                        type="text"
                        disabled={saving}
                        value={manualTitle}
                        onChange={(e) => {
                          if (saving) return
                          const nextVal = e.target.value
                          const nextNorm = normalizeCalibrationTitleKey(nextVal)
                          const prevNorm = normalizeCalibrationTitleKey(manualTitle)
                          if (
                            nextNorm !== prevNorm &&
                            (diffResult !== null ||
                              diffTargetSnapshot !== null ||
                              (manualWorkBoundTitleRef.current !== null &&
                                manualWorkBoundTitleRef.current !== nextNorm))
                          ) {
                            setDiffResult(null)
                            setDiffTargetSnapshot(null)
                            setDiffDraftPrompt('')
                            setEditingDiffFinal(false)
                            setExtraHint('')
                            manualWorkBoundTitleRef.current = null
                          }
                          setManualTitle(nextVal)
                        }}
                        placeholder="例如：高级嵌入式软件工程师 / 量子测控硬件工程师"
                        className="w-full rounded-lg border border-border-default bg-bg-subtle px-3 py-2 text-[13px] text-text-primary focus:border-accent-ai focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                      />
                      {manualCollidingRecord && (
                        <div
                          className="mt-2 flex items-start gap-1.5 rounded-lg border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
                          data-testid="manual-overwrite-warning"
                        >
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            注意：该名称已命中现有主画像「{manualCollidingRecord.jobTitle}」（v
                            {manualCollidingRecord.version ?? 1}），保存或应用 Diff 将覆盖更新为 v
                            {(manualCollidingRecord.version ?? 1) + 1}（旧版会自动留存于版本历史）。
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      {selectedEntry && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 px-3 py-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13px] font-semibold text-text-primary">
                              {selectedEntry.jobTitle}
                            </span>
                            {selectedEntry.platforms.length > 0 ? (
                              selectedEntry.platforms.map((pid) => (
                                <AccountAttributionBadge
                                  key={pid}
                                  platform={pid}
                                  accountId={selectedEntry.accountId}
                                  accountLabel={selectedEntry.accountLabel}
                                  accountName={selectedEntry.accountName}
                                  configuredAccounts={configuredAccounts}
                                  multiAccount={
                                    selectedEntry.scopedPlatform === pid ||
                                    isMultiAccountPlatform(pid, configuredAccounts, [
                                      selectedEntry.accountId
                                    ])
                                  }
                                  size="sm"
                                  testId={`drawer-active-header-account-badge-${pid}`}
                                />
                              ))
                            ) : (
                              <span className="er-plat-badge er-plat-badge-manual">手动</span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {!addingManual &&
                              selectedEntry &&
                              draftPrompt.trim().length > 0 &&
                              effectiveHistoricalStandards.length > 0 && (
                                <button
                                  type="button"
                                  data-testid="replace-from-history-btn"
                                  onClick={() => {
                                    setHistoryTargetJobKey(selectedEntry.entryKey)
                                    setRailSection('historical')
                                  }}
                                  className="er-btn er-btn-sm er-btn-ghost"
                                  title="从过往标准库挑选一条标准替换当前配置（覆盖前将弹窗二次确认并自动保留回滚快照）"
                                >
                                  <Link2 className="h-3 w-3" />
                                  <span>从过往库替换绑定</span>
                                </button>
                              )}
                            {hasUnsavedEdits && (
                              <span
                                className="rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-warning"
                                data-testid="unsaved-edits-indicator"
                              >
                                {selectedHiddenByFilter
                                  ? '有未保存修改（切换筛选已保留）'
                                  : '有未保存修改'}
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                      {selectedEntry?.boundFrom && (
                        <div
                          className="flex items-center gap-1.5 rounded-lg border border-accent-ai-border bg-accent-ai-soft/50 px-3 py-1.5 text-[11.5px] text-accent-ai"
                          data-testid="active-job-provenance-banner"
                        >
                          <Link2 className="h-3.5 w-3.5 shrink-0" />
                          <span>
                            已复用自《{selectedEntry.boundFrom.jobTitle}》（
                            {selectedEntry.boundFrom.platform === 'all'
                              ? '通用'
                              : PLATFORM_META_BY_ID[selectedEntry.boundFrom.platform].label}{' '}
                            · v{selectedEntry.boundFrom.version} · 独立副本，修改不影响原件）
                          </span>
                        </div>
                      )}
                      {!addingManual &&
                        selectedEntry &&
                        !draftPrompt.trim() &&
                        effectiveHistoricalStandards.length > 0 && (
                          <div
                            className="rounded-lg border border-accent-ai-border bg-accent-ai-soft/35 p-2.5"
                            data-testid="historical-recommend-banner"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => setRecommendCollapsed((v) => !v)}
                                className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-text-primary"
                              >
                                {recommendCollapsed ? (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                )}
                                <Sparkles className="h-3.5 w-3.5 text-accent-ai" />
                                <span>
                                  从过往标准库一键绑定 · 智能推荐 Top {recommendedHistory.length}
                                </span>
                              </button>
                              <button
                                type="button"
                                data-testid="browse-all-history-btn"
                                onClick={() => {
                                  setHistoryTargetJobKey(selectedEntry.entryKey)
                                  setRailSection('historical')
                                }}
                                className="text-[11px] font-medium text-accent-ai hover:underline"
                              >
                                浏览全部过往标准 ({effectiveHistoricalStandards.length})
                              </button>
                            </div>
                            {!recommendCollapsed && (
                              <div className="mt-2 space-y-1.5">
                                {recommendedHistory.length === 0 ? (
                                  <div className="text-[11.5px] text-text-muted">
                                    暂无高相似度推荐，可点击右侧「浏览全部过往标准」手工挑选复用。
                                  </div>
                                ) : (
                                  recommendedHistory.map((rec) => {
                                    const srcPlat =
                                      rec.entry.platform !== 'all'
                                        ? PLATFORM_META_BY_ID[rec.entry.platform]
                                        : null
                                    return (
                                      <div
                                        key={rec.entry.jobKey}
                                        data-testid={`historical-rec-row-${rec.entry.jobKey}`}
                                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-bg-canvas/90 px-2.5 py-1.5 text-[11.5px]"
                                      >
                                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                          <span className="font-medium text-text-primary">
                                            {rec.entry.jobTitle}
                                          </span>
                                          <span className="rounded bg-accent-ai-soft px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-accent-ai tabular-nums">
                                            相似度 {rec.similarity}%
                                          </span>
                                          {srcPlat ? (
                                            <span
                                              className={`er-plat-badge er-plat-badge-${srcPlat.id}`}
                                            >
                                              {srcPlat.badge}
                                            </span>
                                          ) : null}
                                          <span className="font-mono text-[10.5px] text-text-muted">
                                            v{rec.entry.version}
                                          </span>
                                          {rec.entry.zhiyuStats ? (
                                            <span className="er-zy-pill is-interview tabular-nums">
                                              约面率 {rec.entry.zhiyuStats.interviewRate}% (
                                              {rec.entry.zhiyuStats.interviewCount}/
                                              {rec.entry.zhiyuStats.pushedCount})
                                            </span>
                                          ) : (
                                            <span
                                              className="text-[10.5px] text-text-muted"
                                              data-testid={`rec-no-zhiyu-${rec.entry.jobKey}`}
                                            >
                                              知遇暂无数据
                                            </span>
                                          )}
                                        </div>
                                        <button
                                          type="button"
                                          disabled={bindingHistory}
                                          data-testid={`bind-history-rec-btn-${rec.entry.jobKey}`}
                                          onClick={() =>
                                            void executeBindFromHistory(
                                              rec.entry,
                                              selectedEntry,
                                              false
                                            )
                                          }
                                          className="er-btn er-btn-sm er-btn-primary shrink-0"
                                        >
                                          一键绑定
                                        </button>
                                      </div>
                                    )
                                  })
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      {selectedEntry?.legacyRecord && !selectedEntry.masterRecord && (
                        <div className="rounded-lg border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning">
                          检测到该岗位为旧版单平台提示词，已自动载入正文；点击「保存主画像」将无损升级为四平台共享主画像。
                        </div>
                      )}
                    </>
                  )}

                  {/* Quick AI Draft/Polish + Feedback Calibrate Bar */}
                  <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 p-2.5">
                    <input
                      type="text"
                      value={extraHint}
                      onChange={(e) => setExtraHint(e.target.value)}
                      placeholder="可选补充要求，例如：必须有仪器/硬件量产经验，排除纯外包或纯应用层…"
                      className="min-w-[220px] flex-1 rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] text-text-primary focus:border-accent-ai focus:outline-none"
                    />
                    {onGeneratePrompt && (
                      <button
                        type="button"
                        disabled={generating || calibrating}
                        onClick={() => void handleAiGenerateOrPolish()}
                        className="er-btn er-btn-sm er-btn-outline"
                      >
                        {generating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5 text-accent-ai" />
                        )}
                        <span>{draftPrompt.trim() ? 'AI 润色' : 'AI 起草'}</span>
                      </button>
                    )}
                    {onCalibratePrompt && (
                      <button
                        type="button"
                        data-testid="run-calibration-diff-btn"
                        disabled={calibrating || generating}
                        onClick={() => void handleRunCalibrationDiff()}
                        className="er-btn er-btn-sm er-btn-primary"
                      >
                        {calibrating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitCompare className="h-3.5 w-3.5" />
                        )}
                        <span>基于纠偏生成 Diff（{jobFeedbackItems.length}）</span>
                      </button>
                    )}
                  </div>

                  {/* Master Prompt Textarea */}
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[11.5px] text-text-muted">
                      <span>通用核心 JD 画像（核心硬门槛 / 可迁移背景 / 优先加分项 / 明确排除反例）</span>
                      <span className="font-mono">
                        {draftPrompt.length} / {MAX_PROMPT_LENGTH}
                      </span>
                    </div>
                    <textarea
                      value={draftPrompt}
                      onChange={(e) => setDraftPrompt(e.target.value.slice(0, MAX_PROMPT_LENGTH))}
                      rows={9}
                      placeholder="输入该岗位的通用核心画像与正反例规则；四平台 Bot 将统一读取此主画像…"
                      className="w-full resize-y rounded-lg border border-border-default bg-bg-subtle p-3 font-mono text-[12.5px] leading-relaxed text-text-primary focus:border-accent-ai focus:outline-none"
                    />
                  </div>

                  {/* Collapsible 4-Platform Minimal Search Keywords */}
                  <div className="rounded-lg border border-border-subtle bg-bg-subtle/50">
                    <button
                      type="button"
                      onClick={() => setKeywordsOpen((v) => !v)}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-[12px] font-medium text-text-primary"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {keywordsOpen ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {visibleCalibrationPlatforms.length === CALIBRATION_PLATFORMS.length
                            ? '四平台极简检索关键词覆盖（可选，留空即继承主画像）'
                            : '各平台极简检索关键词覆盖（可选，留空即继承主画像）'}
                        </span>
                      </span>
                      <span className="inline-flex items-center gap-2 text-[11px] text-text-muted">
                        {zhilianKeywordAudit.hasIssues && (
                          <span
                            data-testid="zhilian-keywords-header-hint"
                            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-300"
                          >
                            智联 {zhilianKeywordAudit.issues.length} 条多词待拆
                          </span>
                        )}
                        <span>
                          已配置{' '}
                          {visibleCalibrationPlatforms.filter((p) => (currentPlatformKeywords[p.id]?.length ?? 0) > 0).length}
                          /{visibleCalibrationPlatforms.length} 平台
                        </span>
                      </span>
                    </button>
                    {keywordsOpen && (
                      <div className="grid grid-cols-1 gap-2.5 border-t border-border-subtle p-3 md:grid-cols-2">
                        {visibleCalibrationPlatforms.map(({ id, label, badge, fullLabel }) => {
                          const platState = !addingManual
                            ? selectedEntry?.platformStatus[id]
                            : undefined
                          return (
                            <div key={id}>
                              <div className="mb-1 flex items-center justify-between gap-1.5">
                                <label
                                  htmlFor={`calibration-kw-${id}`}
                                  className="inline-flex items-center gap-1.5 text-[11px] font-medium text-text-secondary"
                                >
                                  <span className={`er-plat-badge er-plat-badge-${id}`}>
                                    {badge}
                                  </span>
                                  <span>{label} 补充检索词（顿号或逗号分隔）</span>
                                </label>
                                {platState === 'active' && (
                                  <span
                                    data-testid={`keyword-source-badge-${id}`}
                                    title={`该岗位已在 ${fullLabel} 同步为在招状态，可直接修改检索词`}
                                    className="er-cal-synced-badge"
                                  >
                                    已同步在招
                                  </span>
                                )}
                                {platState === 'offline' && (
                                  <span
                                    data-testid={`keyword-source-badge-${id}`}
                                    title={`该岗位在 ${fullLabel} 已下架，历史记录已保留`}
                                    className="er-cal-offline-badge"
                                  >
                                    已下架
                                  </span>
                                )}
                                {platState === 'linked' && (
                                  <span
                                    data-testid={`keyword-source-badge-${id}`}
                                    title={`该岗位在 ${fullLabel} 存在历史关联记录`}
                                    className="er-cal-linked-badge"
                                  >
                                    已关联
                                  </span>
                                )}
                              </div>
                              <input
                                id={`calibration-kw-${id}`}
                                type="text"
                                value={keywordInputs[id]}
                                onChange={(e) =>
                                  setKeywordInputs((prev) => ({ ...prev, [id]: e.target.value }))
                                }
                                placeholder={
                                  id === 'zhilian'
                                    ? '例如：低温、超导、核磁、STM32（每词独立单短词）'
                                    : '例如：FPGA、高速PCB、科学仪器'
                                }
                                className="w-full rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] text-text-primary focus:border-accent-ai focus:outline-none"
                              />
                              {id === 'zhilian' && zhilianKeywordAudit.hasIssues && (
                                <div
                                  data-testid="zhilian-keywords-warning"
                                  className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-snug text-amber-200"
                                >
                                  <span className="inline-flex items-start gap-1.5">
                                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                                    <span>
                                      智联单次搜索只认 1 个独立经验短词，检测到{' '}
                                      <strong>{zhilianKeywordAudit.issues.length}</strong>{' '}
                                      条含空格/斜杠或学历城市泛词（搜索时会被自动拆断）。
                                    </span>
                                  </span>
                                  {zhilianKeywordAudit.cleanedKeywords.length > 0 && (
                                    <button
                                      type="button"
                                      data-testid="zhilian-keywords-clean-btn"
                                      onClick={() =>
                                        setKeywordInputs((prev) => ({
                                          ...prev,
                                          zhilian: zhilianKeywordAudit.cleanedKeywords.join('、')
                                        }))
                                      }
                                      className="er-btn er-btn-xs er-btn-outline shrink-0 border-amber-400/50 text-amber-200 hover:bg-amber-500/20"
                                    >
                                      一键拆分为 {zhilianKeywordAudit.cleanedKeywords.length} 个单短词
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {railSection === 'active' && activeTab === 'diff' && (
                <div className="space-y-3">
                  {/* Calibration Input Summary (Item #573 P1-3: honest full disagreement + top-20 slice disclosure) */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 p-3">
                    <div
                      className="min-w-0 flex-1 text-[12px] text-text-secondary"
                      data-testid="diff-feedback-summary"
                    >
                      本轮待反哺样本：
                      {totalFeedbackCount > jobFeedbackItems.length ? (
                        <>
                          共 <strong className="text-text-primary">{totalFeedbackCount}</strong> 条（共{' '}
                          <strong className="text-text-primary">{totalDisagreementsCount}</strong>{' '}
                          条分歧：
                          {fullFeedbackBreakdown.zhiyuReject > 0 && (
                            <>
                              知遇不合适{' '}
                              <strong className="text-rose-400">
                                {fullFeedbackBreakdown.zhiyuReject}
                              </strong>{' '}
                              ·{' '}
                            </>
                          )}
                          误报{' '}
                          <strong className="text-rose-400">
                            {fullFeedbackBreakdown.falsePositive}
                          </strong>{' '}
                          · 漏报{' '}
                          <strong className="text-amber-400">
                            {fullFeedbackBreakdown.falseNegative}
                          </strong>
                          {fullFeedbackBreakdown.aligned > 0 && (
                            <>
                              {' · '}认同{' '}
                              <strong className="text-emerald-400">
                                {fullFeedbackBreakdown.aligned}
                              </strong>
                            </>
                          )}
                          ），本次送审前{' '}
                          <strong className="text-text-primary">{jobFeedbackItems.length}</strong>{' '}
                          条（
                          {diffFeedbackBreakdown.zhiyuReject > 0 && (
                            <>
                              知遇不合适{' '}
                              <strong className="text-rose-400">
                                {diffFeedbackBreakdown.zhiyuReject}
                              </strong>{' '}
                              ·{' '}
                            </>
                          )}
                          误报{' '}
                          <strong className="text-rose-400">
                            {diffFeedbackBreakdown.falsePositive}
                          </strong>{' '}
                          · 漏报{' '}
                          <strong className="text-amber-400">
                            {diffFeedbackBreakdown.falseNegative}
                          </strong>{' '}
                          · {diffFeedbackBreakdown.aligned > 0 ? '认同补位' : '认同'}{' '}
                          <strong className="text-emerald-400">
                            {diffFeedbackBreakdown.aligned}
                          </strong>
                          ）
                        </>
                      ) : (
                        <>
                          <strong className="text-text-primary">{jobFeedbackItems.length}</strong>{' '}
                          条（
                          {diffFeedbackBreakdown.zhiyuReject > 0 && (
                            <>
                              知遇不合适{' '}
                              <strong className="text-rose-400">
                                {diffFeedbackBreakdown.zhiyuReject}
                              </strong>{' '}
                              ·{' '}
                            </>
                          )}
                          误报{' '}
                          <strong className="text-rose-400">
                            {diffFeedbackBreakdown.falsePositive}
                          </strong>{' '}
                          · 漏报{' '}
                          <strong className="text-amber-400">
                            {diffFeedbackBreakdown.falseNegative}
                          </strong>{' '}
                          · 认同{' '}
                          <strong className="text-emerald-400">
                            {diffFeedbackBreakdown.aligned}
                          </strong>
                          ）
                        </>
                      )}
                    </div>
                    <button
                      type="button"
                      disabled={calibrating || saving || ambiguousTargetEntries.length > 1}
                      onClick={() => void handleRunCalibrationDiff()}
                      className="er-btn er-btn-sm er-btn-primary shrink-0"
                    >
                      {calibrating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitCompare className="h-3.5 w-3.5" />
                      )}
                      <span>{effectiveDiffResult ? '重新生成 Diff' : '立即生成修订建议与 Diff'}</span>
                    </button>
                  </div>

                  {excludedUnattributedCount > 0 && (
                    <div
                      className="flex items-center gap-1.5 rounded-lg border border-status-warning-border bg-status-warning-bg/70 px-3 py-1.5 text-[11px] text-status-warning"
                      data-testid="diff-excluded-unattributed-notice"
                    >
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        已自动排除 {excludedUnattributedCount}{' '}
                        条缺少平台或账号归属的业务反馈，以防止跨账号串入当前独立口径。
                      </span>
                    </div>
                  )}

                  {ambiguousMultiAccountBlocked && (
                    <div
                      className="flex items-center gap-1.5 rounded-lg border border-status-warning-border bg-status-warning-bg/70 px-3 py-1.5 text-[11px] text-status-warning"
                      data-testid="diff-ambiguous-multi-account-notice"
                    >
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        该旧版单平台画像下存在多个账号的同名校准样本，为防止跨账号静默合并已暂停自动汇总；请先在左侧按账号筛选后再生成 Diff。
                      </span>
                    </div>
                  )}

                  {addingManual && manualCollidingRecord && (
                    <div
                      className="flex items-start gap-1.5 rounded-lg border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
                      data-testid="manual-diff-overwrite-warning"
                    >
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        注意：当前手动名称「{activeJobTitle}」将覆盖已有主画像「
                        {manualCollidingRecord.jobTitle}」（v{manualCollidingRecord.version ?? 1}
                        ），确认生效后会升级为 v{(manualCollidingRecord.version ?? 1) + 1}。
                      </span>
                    </div>
                  )}

                  {/* Pre-loaded Feedback Samples Preview (clearly marks Zhiyu business rejects & honest AI-reason separation) */}
                  {jobFeedbackItems.length > 0 && (
                    <div
                      className="max-h-[168px] space-y-2 overflow-y-auto rounded-lg border border-border-subtle bg-bg-subtle/40 p-2.5"
                      data-testid="diff-feedback-samples"
                    >
                      {jobFeedbackItems.map((fb, idx) => {
                        const platLabel = fb.platform ? PLATFORM_META_BY_ID[fb.platform]?.label : null
                        const verdictShort =
                          fb.source === 'zhiyu_business_reject'
                            ? '知遇驳回'
                            : fb.humanVerdict === 'false_positive'
                              ? '误报'
                              : fb.humanVerdict === 'false_negative'
                                ? '漏报'
                                : '认同'
                        const attributionLabel = platLabel
                          ? `${platLabel} · ${verdictShort}`
                          : verdictShort
                        const attributionClass =
                          fb.source === 'zhiyu_business_reject' || fb.humanVerdict === 'false_positive'
                            ? 'bg-rose-500/15 text-rose-400'
                            : fb.humanVerdict === 'false_negative'
                              ? 'bg-amber-500/15 text-amber-400'
                              : 'bg-emerald-500/15 text-emerald-400'
                        const noteOrigin = resolveCalibrationNoteOrigin(fb)
                        const isZhiyu = fb.source === 'zhiyu_business_reject'
                        const primaryNoteText = isZhiyu
                          ? fb.calibrationNote.trim() || '知遇业务筛选标记不合适'
                          : noteOrigin === 'hr_manual'
                            ? fb.calibrationNote.trim()
                            : noteOrigin === 'legacy_copied_ai'
                              ? '与 AI 初筛相同（旧版快捷操作，未确认独立 HR 理由）'
                              : formatEmptyCalibrationNotePlaceholder(fb.humanVerdict)
                        const rawSecondaryAi = isZhiyu
                          ? fb.aiReason?.trim() && fb.aiReason.trim() !== primaryNoteText
                            ? fb.aiReason.trim()
                            : ''
                          : noteOrigin === 'legacy_copied_ai'
                            ? (fb.aiReason || fb.calibrationNote || '').trim()
                            : noteOrigin === 'none'
                              ? (fb.aiReason || '').trim()
                              : fb.aiReason?.trim() && fb.aiReason.trim() !== primaryNoteText
                                ? fb.aiReason.trim()
                                : ''
                        return (
                          <div
                            key={`${fb.platform ?? ''}:${fb.accountId ?? ''}:${fb.uid}-${idx}`}
                            data-testid="diff-feedback-sample-row"
                            className="flex flex-col gap-1 text-[11.5px] sm:flex-row sm:items-baseline sm:gap-1.5"
                          >
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:contents">
                              {isZhiyu ? (
                                <span
                                  className="er-zy-pill is-reject shrink-0"
                                  data-testid="diff-feedback-zhiyu-badge"
                                >
                                  [知遇业务筛选·{fb.reviewerName || '业务面试官'}]
                                </span>
                              ) : (
                                <span className="shrink-0 rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-secondary">
                                  HR 校准
                                </span>
                              )}
                              <span
                                className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${attributionClass}`}
                                data-testid="diff-feedback-attribution-badge"
                              >
                                {attributionLabel}
                              </span>
                              <span className="shrink-0 font-medium text-text-primary">{fb.name}</span>
                            </div>
                            <span
                              className="min-w-0 w-full flex-1 break-words text-text-secondary sm:w-auto"
                              data-testid="diff-feedback-sample-note"
                            >
                              <span>{primaryNoteText}</span>
                              {rawSecondaryAi && (
                                <span
                                  data-testid="diff-feedback-ai-reason"
                                  className="mt-0.5 block text-[10.5px] text-text-muted"
                                >
                                  AI 初筛依据：{rawSecondaryAi}
                                </span>
                              )}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}

                  {!effectiveDiffResult ? (
                    <div className="rounded-lg border border-dashed border-border-default px-4 py-10 text-center text-[12.5px] text-text-muted">
                      <p>点击上方按钮，AI 将结合本轮「误报 / 漏报」理由生成主画像修订版与逐行 Diff。</p>
                      <p className="mt-1 text-[11.5px]">
                        修订版仅作预览，必须经你查看 Diff 并点「确认生效」后才会覆盖保存。
                      </p>
                    </div>
                  ) : (
                    <>
                      {/* Change Summary */}
                      <div className="rounded-lg border border-accent-ai-border bg-accent-ai-soft/40 p-3">
                        <div className="mb-1.5 flex items-center justify-between text-[12px] font-semibold text-text-primary">
                          <span>AI 修订要点摘要（{effectiveDiffResult.model}）</span>
                          <span className="font-mono text-[11px] font-normal text-text-muted">
                            <span className="text-emerald-400">+{diffStats.added}</span> /{' '}
                            <span className="text-rose-400">-{diffStats.removed}</span> 行
                          </span>
                        </div>
                        <ul className="list-disc space-y-1 pl-4 text-[12px] text-text-secondary">
                          {effectiveDiffResult.changeSummary.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>

                      {/* Suggested Platform Keywords */}
                      {effectiveDiffResult.suggestedPlatformKeywords &&
                        Object.keys(effectiveDiffResult.suggestedPlatformKeywords).length > 0 && (
                          <label className="flex items-start gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 p-2.5 text-[12px]">
                            <input
                              type="checkbox"
                              checked={applySuggestedKeywords}
                              onChange={(e) => setApplySuggestedKeywords(e.target.checked)}
                              className="mt-0.5"
                            />
                            <div>
                              <div className="font-medium text-text-primary">
                                同步合并建议的平台检索关键词
                              </div>
                              <div className="mt-0.5 text-[11px] text-text-muted">
                                {Object.entries(effectiveDiffResult.suggestedPlatformKeywords)
                                  .map(([p, kws]) => `${p}: ${(kws ?? []).join('、')}`)
                                  .join(' ｜ ')}
                              </div>
                            </div>
                          </label>
                        )}

                      {/* Diff View vs Manual Final Edit Toggle */}
                      <div className="flex items-center justify-between">
                        <span className="text-[11.5px] font-medium text-text-secondary">
                          {editingDiffFinal ? '手动微调终稿（确认生效后将保存此正文）' : '前后逐行 Diff 对比'}
                        </span>
                        <button
                          type="button"
                          onClick={() => setEditingDiffFinal((v) => !v)}
                          className="text-[11.5px] text-accent-ai hover:underline"
                        >
                          {editingDiffFinal ? '返回 Diff 视图' : '微调终稿正文'}
                        </button>
                      </div>

                      {editingDiffFinal ? (
                        <textarea
                          value={effectiveDiffDraftPrompt}
                          onChange={(e) => setDiffDraftPrompt(e.target.value.slice(0, MAX_PROMPT_LENGTH))}
                          rows={12}
                          className="w-full rounded-lg border border-border-default bg-bg-subtle p-3 font-mono text-[12px] leading-relaxed text-text-primary focus:border-accent-ai focus:outline-none"
                        />
                      ) : (
                        <div
                          className="max-h-[300px] overflow-y-auto rounded-lg border border-border-default bg-bg-subtle font-mono text-[12px]"
                          data-testid="calibration-diff-view"
                        >
                          {diffLines.map((line, idx) => (
                            <div
                              key={idx}
                              className={`flex gap-2 whitespace-pre-wrap px-3 py-0.5 ${
                                line.type === 'add'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : line.type === 'remove'
                                    ? 'bg-rose-500/15 text-rose-300 line-through decoration-rose-400/60'
                                    : 'text-text-secondary'
                              }`}
                            >
                              <span className="w-4 shrink-0 select-none font-bold">
                                {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
                              </span>
                              <span className="min-w-0 flex-1 break-words">{line.text || ' '}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* HITL confirmation moved to sticky drawer footer to prevent CTA ambiguity at 1440x900 */}
                    </>
                  )}
                </div>
              )}

              {railSection === 'active' && activeTab === 'history' && (
                <div className="space-y-2.5">
                  {revisions.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border-default px-4 py-10 text-center text-[12.5px] text-text-muted">
                      暂无修订快照；保存或确认 Diff 后会自动记录历史版本并支持一键回滚。
                    </div>
                  ) : (
                    revisions.map((rev) => (
                      <div
                        key={`${rev.version}-${rev.createdAt}`}
                        className="rounded-lg border border-border-subtle bg-bg-subtle/60 p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="rounded bg-accent-ai-soft px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-ai">
                              v{rev.version}
                            </span>
                            <span className="text-[12.5px] font-medium text-text-primary">
                              {rev.summary}
                            </span>
                            {rev.feedbackCount > 0 && (
                              <span className="text-[11px] text-text-muted">
                                · 基于 {rev.feedbackCount} 条纠偏
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-[11px] text-text-muted">
                              {formatDateTime(rev.createdAt)}
                            </span>
                            {onRollbackPrompt && activeRecord && rev.version !== activeRecord.version && (
                              <button
                                type="button"
                                disabled={rollingBackVersion !== null}
                                onClick={() => void handleRollback(rev.version)}
                                className="er-btn er-btn-sm er-btn-outline"
                              >
                                {rollingBackVersion === rev.version ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <RotateCcw className="h-3 w-3" />
                                )}
                                <span>回滚至此版</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <pre className="mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap rounded bg-bg-canvas p-2 font-mono text-[11px] text-text-secondary">
                          {rev.prompt}
                        </pre>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>

            {/* Sticky Footer Actions (context-aware: historical read-only vs Diff HITL confirm vs editor save) */}
            <div
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-bg-subtle px-4 py-2.5"
              data-testid="calibration-drawer-footer"
            >
              {railSection === 'historical' ? (
                <>
                  <span className="text-[11.5px] text-text-muted">
                    过往标准库只读预览 · 点击上方「绑定至在招岗」即可创建独立副本
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onClose}
                      className="er-btn er-btn-sm er-btn-outline"
                      data-testid="footer-close-calibration-drawer-btn"
                    >
                      <span>关闭</span>
                    </button>
                  </div>
                </>
              ) : activeTab === 'diff' && effectiveDiffResult ? (
                <>
                  <span className="text-[11.5px] text-text-secondary">
                    人工复核修订 Diff 后点击确认生效，未确认前不会修改当前在招岗标准
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      data-testid="discard-diff-draft-btn"
                      disabled={saving}
                      onClick={() => {
                        setDiffResult(null)
                        setDiffTargetSnapshot(null)
                        setEditingDiffFinal(false)
                      }}
                      className="er-btn er-btn-sm er-btn-ghost"
                    >
                      <span>放弃本次草稿</span>
                    </button>
                    <button
                      type="button"
                      data-testid="confirm-apply-diff-btn"
                      disabled={saving}
                      onClick={() => void handleConfirmDiffApply()}
                      className="er-btn er-btn-sm er-btn-primary"
                    >
                      {saving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="h-3.5 w-3.5" />
                      )}
                      <span>
                        确认应用新版画像（v
                        {((addingManual ? manualCollidingRecord?.version : activeRecord?.version) ??
                          0) + 1}
                        ）
                      </span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div>
                    {activeRecord && !addingManual && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleDeleteCurrent()}
                        className="er-btn er-btn-sm er-btn-ghost text-rose-400 hover:text-rose-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>删除画像</span>
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onClose}
                      className="er-btn er-btn-sm er-btn-ghost"
                      data-testid="footer-close-calibration-drawer-btn"
                    >
                      <span>关闭</span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSaveMaster()}
                      className="er-btn er-btn-sm er-btn-outline"
                      data-testid="save-master-prompt-btn"
                    >
                      {saving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      <span>保存主画像</span>
                    </button>
                    {onHandoffToBot && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleMarkCalibratedAndHandoff()}
                        className="er-btn er-btn-sm er-btn-primary"
                        data-testid="handoff-bot-btn"
                      >
                        <Bot className="h-3.5 w-3.5" />
                        <span>定稿并移交 @zp</span>
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Overwrite Double-Confirm Modal for Bind-From-History */}
      {overwriteConfirm && (
        <div
          className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/65 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="确认覆盖当前在招岗位筛选标准"
          data-testid="bind-overwrite-confirm-modal"
          onClick={(e) => {
            e.stopPropagation()
            if (e.target === e.currentTarget && !bindingHistory) {
              setOverwriteConfirm(null)
            }
          }}
        >
          <div
            className="w-full max-w-[600px] rounded-xl border border-border-default bg-bg-canvas p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2 text-[14px] font-semibold text-text-primary">
              <AlertTriangle className="h-4 w-4 text-status-warning" />
              <span>确认替换「{overwriteConfirm.target.jobTitle}」的现有筛选标准？</span>
            </div>
            <p className="mt-1.5 text-[12px] text-text-secondary">
              覆盖前将自动保存当前版本（v
              {overwriteConfirm.preview?.existingVersion ?? overwriteConfirm.target.version ?? 1}
              ）至历史快照，随时可在「版本历史」一键无损回滚。新副本将默认关闭自动推知遇。
            </p>
            <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <div className="rounded-lg border border-border-subtle bg-bg-subtle p-2.5">
                <div className="mb-1 text-[11px] font-semibold text-text-muted">
                  当前版本（将被自动快照留存）
                </div>
                <div className="max-h-[120px] overflow-y-auto whitespace-pre-wrap font-mono text-[11px] text-text-secondary">
                  {overwriteConfirm.preview?.existingPromptPreview ||
                    (overwriteConfirm.target.masterRecord?.prompt ??
                      overwriteConfirm.target.legacyRecord?.prompt ??
                      '')}
                </div>
              </div>
              <div className="rounded-lg border border-accent-ai-border bg-accent-ai-soft/30 p-2.5">
                <div className="mb-1 text-[11px] font-semibold text-accent-ai">
                  将绑定的过往标准《{overwriteConfirm.source.jobTitle}》(v
                  {overwriteConfirm.source.version})
                </div>
                <div className="max-h-[120px] overflow-y-auto whitespace-pre-wrap font-mono text-[11px] text-text-primary">
                  {overwriteConfirm.source.prompt.slice(0, 220)}
                </div>
              </div>
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={bindingHistory}
                data-testid="cancel-overwrite-bind-btn"
                onClick={() => setOverwriteConfirm(null)}
                className="er-btn er-btn-sm er-btn-outline"
              >
                取消
              </button>
              <button
                type="button"
                disabled={bindingHistory}
                data-testid="confirm-overwrite-bind-btn"
                onClick={() =>
                  void executeBindFromHistory(
                    overwriteConfirm.source,
                    overwriteConfirm.target,
                    true
                  )
                }
                className="er-btn er-btn-sm er-btn-primary"
              >
                {bindingHistory ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Check className="h-3.5 w-3.5" />
                )}
                <span>确认覆盖并创建独立副本</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

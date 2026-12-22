import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import {
  Activity,
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  FileText,
  GitCompare,
  History,
  List,
  Loader2,
  Lock,
  Mail,
  Maximize2,
  Moon,
  Paperclip,
  Phone,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Sun,
  ThumbsDown,
  ThumbsUp,
  UserCheck,
  X,
  XCircle
} from 'lucide-react'
import {
  formatCommunicationPlatformLabel,
  formatCommunicationTopicLabel,
  formatShortVerifiedAt,
  mergeCommunicationConfirmations
} from '../../shared/communication-confirmations.js'
import {
  formatCrossPlatformMatchByLabels
} from '../../shared/dedup-semantics.js'
import { DEFAULT_ACCOUNT_SLOT_ID, normalizeDisabledPlatforms } from '../../shared/channels.js'
import type {
  ArchivedOriginalResume,
  AvailableJobOption,
  CalibrationTargetRef,
  CandidateDecision,
  CandidateEvidence,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  DiagnosticReport,
  HumanCalibrationVerdict,
  JobPromptRecord,
  JobZhiyuConversionSummary,
  LiepinOnlineExportFormat,
  PlatformId,
  ReviewCandidate,
  ReviewRoundFile,
  RoundSummary,
  TalentPoolArchivedAttachment,
  TalentPoolCandidateDetail,
  TalentPoolOnlineResumeExport,
  ZhiyuScreeningStatus,
  ZhiyuSyncDegradedError
} from '../../shared/types.js'
import {
  QUICK_CALIBRATION_REASONS,
  calibrationStatusLabel,
  computeCalibrationMetrics,
  extractComparableRealJobId,
  humanVerdictLabel,
  isCandidateJobTitleTrusted,
  isComparableRealJobIdConflict,
  isSinglePlatformId,
  resolveCalibrationNoteOrigin,
  scopeJobZhiyuConversionSummary
} from '../lib/calibration-utils.js'
import { AccountAttributionBadge } from './AccountAttributionBadge.js'
import { CandidateCalibrationBar } from './CalibrationBar.js'
import { ZhiyuAccuracyStrip } from './ZhiyuAccuracyStrip.js'
import { ZhiyuCompareCard, zhiyuStatusLabel } from './ZhiyuCompareCard.js'
import { isDemoRoundId } from '../lib/demo-data.js'
import {
  buildFallbackCaptureBatches,
  canSelectCandidateForPush,
  collectObservedAccountIdsByPlatform,
  computeDefaultExpandedBatchIds,
  computeHumanFilterCounts,
  computeScopedJobFilterOptions,
  computeSelectionSummary,
  computeWorkbenchAccountFilterOptions,
  computeZhiyuFilterCounts,
  countUniqueCandidatesInBatches,
  decisionLabel,
  decisionShortLabel,
  dedupeCandidatesByUid,
  detectAttachmentFileKind,
  filterCaptureBatches,
  formatBatchOptionLabel,
  formatBatchRelativeTime,
  formatCandidateCaptureTime,
  formatPlatformAccountCompact,
  getCandidateCheckboxTooltip,
  hasVerifiedOnlinePdfExport,
  hasVerifiedOriginalAttachment,
  isMultiAccountPlatform,
  isRunningBatch,
  isUnratedCandidate,
  matchesTalentDetail,
  normalizeAccountId,
  parseScopedJobFilterValue,
  platformDisplayLabel,
  platformShortLabel,
  resolveCandidateZhiyuStatus,
  resolveEffectiveDocMode,
  resolveManualPushFileSourceKind,
  resolvePrimaryPushAction,
  resolveSmartDefaultDocMode,
  sourcingChannelLabel,
  splitTextWithCitations,
  toBatchEntryKey,
  toCandidateAccountKey,
  type AttachmentFileKind,
  type DeskThemeMode,
  type ReviewFilterState,
  type WorkbenchDocMode
} from '../lib/review-utils.js'

export interface ReviewWorkbenchProps {
  round?: ReviewRoundFile | null
  candidates?: ReviewCandidate[]
  defaultPlatform?: PlatformId
  disabledPlatforms?: readonly PlatformId[]
  configuredAccounts?: ConfiguredAccountsByPlatform | null
  onFocusChannelSlot?: (platform: PlatformId, accountId?: string) => void
  isDemoMode?: boolean
  loading?: boolean
  loadError?: string | null
  onRetryLoad?: () => void
  fullTextMatchedUids?: ReadonlySet<string> | null
  onSearchQueryChange?: (query: string) => void
  selectedUids: Set<string>
  onToggleSelect: (uid: string, checked: boolean) => void
  onToggleSelectAllVisible: (uids: string[], checked: boolean) => void
  onClearSelection: () => void
  inspectorOpen: boolean
  activeCandidateUid: string | null
  inspectorTab: 'ai' | 'resume' | 'pdf'
  highlightedCitation: { uid: string; index: number } | null
  onOpenInspector: (uid: string, tab?: 'ai' | 'resume' | 'pdf') => void
  onCloseInspector: () => void
  onChangeInspectorTab: (tab: 'ai' | 'resume' | 'pdf') => void
  onHighlightCitation: (uid: string, index: number) => void
  onUpdateCandidate: (
    uid: string,
    patch: {
      decision?: CandidateDecision
      draftReason?: string
      aiDecision?: CandidateDecision
      humanVerdict?: HumanCalibrationVerdict
      calibrationNote?: string
      calibrationNoteSource?: 'hr_manual' | null
    },
    batchId?: string | null
  ) => void
  onOpenPushPreview: (overrideUids?: string[]) => void
  onOpenUnknownReconcile: (candidate: ReviewCandidate) => void
  onOpenAttachmentPreview: (candidate: ReviewCandidate) => void
  onOpenZhiyuBatch: (batchId: string) => void
  onStartQuickSourcing: () => void
  onLoadDemoRound?: () => void
  onExitDemoMode?: () => void
  onSyncTalentPool?: () => void
  configuredJobTitles?: ReadonlySet<string>
  onOpenJobPromptForJob?: (
    jobTitle: string,
    platform?: PlatformId,
    accountId?: string | null,
    target?: CalibrationTargetRef | null
  ) => void
  talentDetail?: TalentPoolCandidateDetail | null
  talentDetailLoading?: boolean
  talentDetailError?: string | null
  onRetryTalentDetail?: () => void
  attachmentDownloadUrl?: string | null
  onlineExportDownloadUrl?: string | null
  onOpenExternalAttachment?: (localPath: string) => void
  onExportOnlineResume?: (
    uid: string,
    format?: LiepinOnlineExportFormat
  ) => Promise<TalentPoolOnlineResumeExport | null>
  // Optional timeline capture batches (newest-first, multi-batch history)
  batches?: readonly CaptureBatchView[]
  activeBatchScope?: string
  onChangeBatchScope?: (scope: string) => void
  activeCandidateBatchId?: string | null
  onSelectCandidateEntry?: (
    batchId: string | null,
    uid: string,
    tab?: 'ai' | 'resume' | 'pdf'
  ) => void
  // Optional unified workspace topbar integrations (all optional for 100% backwards compatibility)
  rounds?: readonly RoundSummary[]
  activeRoundScope?: string
  onChangeRoundScope?: (scope: string) => void
  configuredPromptCount?: number
  onOpenJobPrompts?: (
    jobTitle?: string | null,
    platform?: PlatformId,
    accountId?: string | null,
    target?: CalibrationTargetRef | null
  ) => void
  jobPromptItems?: readonly JobPromptRecord[]
  availableJobs?: readonly AvailableJobOption[]
  activeJobTitles?: ReadonlySet<string>
  offlineJobTitles?: ReadonlySet<string>
  zhiyuJobSummaries?: readonly JobZhiyuConversionSummary[]
  zhiyuSyncing?: boolean
  zhiyuLastSyncAt?: string | null
  zhiyuDegradedError?: ZhiyuSyncDegradedError | null
  onSyncZhiyuResults?: (options?: { jobTitle?: string | null; batchIds?: string[] }) => void
  onOpenZhiyuAuth?: () => void
  onOpenBusinessFeedbackDiff?: (
    jobTitle: string | null,
    target?: CalibrationTargetRef | null
  ) => void
  onOpenCalibrationDiff?: (
    jobTitle?: string | null,
    target?: CalibrationTargetRef | null
  ) => void
  onHandoffToBot?: (jobTitle?: string | null, record?: JobPromptRecord | null) => void
  syncing?: boolean
  syncMessage?: string | null
  onDismissSyncMessage?: () => void
  diagnostics?: DiagnosticReport | null
  diagOpen?: boolean
  diagLoading?: boolean
  onToggleDiag?: () => void
  onRefreshDiag?: () => void
  headerAction?: ReactNode
  deskThemeMode?: DeskThemeMode
  onChangeDeskThemeMode?: (mode: DeskThemeMode) => void
  anyModalOpen?: boolean
  initialFilters?: Partial<ReviewFilterState>
}

const DESK_THEME_STORAGE_KEY = 'dsh-recruiting:desk-theme-mode'

function readStoredDeskTheme(): DeskThemeMode {
  try {
    const raw = window.localStorage.getItem(DESK_THEME_STORAGE_KEY)
    if (raw === 'dark-warm' || raw === 'dark-tinted' || raw === 'light') {
      return raw
    }
  } catch {
    // Ignore storage errors in restricted environments
  }
  return 'dark-warm'
}

function shellThemeLabel(mode: DeskThemeMode): string {
  return mode === 'light' ? '浅色' : '深色'
}

function formatArchiveTimestamp(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

function formatBytesLabel(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return null
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function buildFallbackRawText(
  c: ReviewCandidate,
  platform: PlatformId,
  originalResume: ArchivedOriginalResume | null
): string {
  if (originalResume?.fullText) return originalResume.fullText
  if (c.rawResumeText) return c.rawResumeText
  const lines = [
    `=== ${c.name} · ${platformDisplayLabel(platform)} ===`,
    [c.currentTitle, c.company, c.experienceYears, c.education, c.city, c.salary]
      .filter(Boolean)
      .join(' ｜ '),
    '',
    c.summary ? `【核心摘要】\n${c.summary}` : '',
    ...(c.resumeBlocks ?? []).map((b) => `\n【${b.org}】（${b.period}）\n${b.detail}`)
  ].filter((l) => l !== '')
  return lines.join('\n')
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

export function toggleOriginalAttachmentFilter(prev: ReviewFilterState): ReviewFilterState {
  const isCurrentlyOnly = prev.attachmentFilter === 'has_attachment' || prev.onlyWithAttachment
  const next = isCurrentlyOnly ? 'all' : 'has_attachment'
  return {
    ...prev,
    attachmentFilter: next,
    onlyWithAttachment: next === 'has_attachment'
  }
}

export function selectVisibleRunningBatches(
  batches: readonly CaptureBatchView[],
  platformFilter: PlatformId | 'all'
): CaptureBatchView[] {
  return batches.filter(
    (b) => isRunningBatch(b) && (platformFilter === 'all' || b.platform === platformFilter)
  )
}

export function clearNarrowingFiltersForRunningBatch(prev: ReviewFilterState): ReviewFilterState {
  return {
    ...prev,
    accountId: 'all',
    sourcingChannel: 'all',
    jobTitle: 'all',
    decision: 'all',
    humanFilter: 'all',
    attachmentFilter: 'all',
    onlyWithAttachment: false,
    onlyWithOriginalResume: false,
    searchQuery: ''
  }
}

export function ReviewWorkbench({
  round = null,
  candidates: directCandidates,
  defaultPlatform = 'liepin',
  disabledPlatforms = [],
  configuredAccounts = null,
  onFocusChannelSlot,
  isDemoMode,
  loading = false,
  loadError = null,
  onRetryLoad,
  fullTextMatchedUids = null,
  onSearchQueryChange,
  selectedUids,
  onToggleSelect,
  onToggleSelectAllVisible: _onToggleSelectAllVisible,
  onClearSelection,
  inspectorOpen: _inspectorOpen,
  activeCandidateUid,
  inspectorTab: _inspectorTab,
  highlightedCitation,
  onOpenInspector,
  onCloseInspector: _onCloseInspector,
  onChangeInspectorTab,
  onHighlightCitation,
  onUpdateCandidate,
  onOpenPushPreview,
  onOpenUnknownReconcile,
  onOpenAttachmentPreview,
  onOpenZhiyuBatch,
  onStartQuickSourcing,
  onLoadDemoRound,
  onExitDemoMode,
  onSyncTalentPool,
  configuredJobTitles: _configuredJobTitles,
  onOpenJobPromptForJob,
  talentDetail,
  talentDetailLoading = false,
  talentDetailError = null,
  onRetryTalentDetail,
  attachmentDownloadUrl,
  onlineExportDownloadUrl,
  onExportOnlineResume,
  batches: batchesProp,
  activeBatchScope: controlledBatchScope,
  onChangeBatchScope,
  activeCandidateBatchId: controlledActiveBatchId,
  onSelectCandidateEntry,
  rounds: _rounds,
  activeRoundScope: _controlledRoundScope,
  onChangeRoundScope,
  configuredPromptCount = 0,
  onOpenJobPrompts,
  jobPromptItems = [],
  availableJobs = [],
  activeJobTitles,
  offlineJobTitles,
  zhiyuJobSummaries = [],
  zhiyuSyncing = false,
  zhiyuLastSyncAt = null,
  zhiyuDegradedError = null,
  onSyncZhiyuResults,
  onOpenZhiyuAuth,
  onOpenBusinessFeedbackDiff,
  onOpenCalibrationDiff,
  onHandoffToBot,
  syncing = false,
  syncMessage = null,
  onDismissSyncMessage,
  diagnostics = null,
  diagOpen = false,
  diagLoading = false,
  onToggleDiag,
  onRefreshDiag,
  headerAction,
  deskThemeMode: controlledThemeMode,
  onChangeDeskThemeMode,
  anyModalOpen = false,
  initialFilters
}: ReviewWorkbenchProps) {
  const [internalThemeMode, setInternalThemeMode] = useState<DeskThemeMode>(readStoredDeskTheme)
  const themeMode = controlledThemeMode ?? internalThemeMode
  const lastDarkPaperRef = useRef<'dark-warm' | 'dark-tinted'>(
    themeMode === 'dark-tinted' ? 'dark-tinted' : 'dark-warm'
  )
  useEffect(() => {
    if (themeMode === 'dark-warm' || themeMode === 'dark-tinted') {
      lastDarkPaperRef.current = themeMode
    }
  }, [themeMode])
  const setThemeMode = useCallback(
    (next: DeskThemeMode) => {
      if (next === 'dark-warm' || next === 'dark-tinted') {
        lastDarkPaperRef.current = next
      }
      if (onChangeDeskThemeMode) {
        onChangeDeskThemeMode(next)
      } else {
        setInternalThemeMode(next)
        try {
          window.localStorage.setItem(DESK_THEME_STORAGE_KEY, next)
        } catch {
          // Ignore
        }
      }
    },
    [onChangeDeskThemeMode]
  )
  const toggleShellTheme = useCallback(() => {
    if (themeMode === 'light') {
      setThemeMode(lastDarkPaperRef.current)
    } else {
      setThemeMode('light')
    }
  }, [themeMode, setThemeMode])

  const [localBatchScope, setLocalBatchScope] = useState<string>('all')
  const [localActiveBatchId, setLocalActiveBatchId] = useState<string | null>(null)
  const [batchExpandOverrides, setBatchExpandOverrides] = useState<Record<string, boolean>>({})

  const handleBatchScopeChange = useCallback(
    (nextScope: string) => {
      if (onChangeBatchScope) {
        onChangeBatchScope(nextScope)
      } else {
        setLocalBatchScope(nextScope)
      }
      if (nextScope === 'all' && onChangeRoundScope) {
        onChangeRoundScope('all')
      }
    },
    [onChangeBatchScope, onChangeRoundScope]
  )

  const [filters, setFilters] = useState<ReviewFilterState>(() => ({
    platform: 'all',
    sourcingChannel: 'all',
    jobTitle: 'all',
    decision: 'all',
    humanFilter: 'all',
    attachmentFilter: 'all',
    onlyWithAttachment: false,
    onlyWithOriginalResume: false,
    searchQuery: '',
    ...initialFilters
  }))

  // Reading stage local UI state
  const [docModeByUid, setDocModeByUid] = useState<Record<string, WorkbenchDocMode>>({})
  const [aiExpanded, setAiExpanded] = useState(false)
  const [traceExpanded, setTraceExpanded] = useState(false)
  const [quickCalPopoverOpen, setQuickCalPopoverOpen] = useState(false)
  const [quickCalNote, setQuickCalNote] = useState('')
  const [pdfZoom, setPdfZoom] = useState(100)
  const [fitWidth, setFitWidth] = useState(false)
  const [copiedFullText, setCopiedFullText] = useState(false)
  const [copiedContactKey, setCopiedContactKey] = useState<'phone' | 'email' | 'wechat' | null>(null)
  const [exportingOnlineResume, setExportingOnlineResume] = useState(false)
  const [exportOnlineError, setExportOnlineError] = useState<string | null>(null)
  const [railDrawerOpen, setRailDrawerOpen] = useState(false)
  const [fullscreenPdfOpen, setFullscreenPdfOpen] = useState(false)
  const [includeOfflineJobs, setIncludeOfflineJobs] = useState(false)
  const [offlineHistoryExpanded, setOfflineHistoryExpanded] = useState(false)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const deskMatRef = useRef<HTMLDivElement | null>(null)
  const railListRef = useRef<HTMLDivElement | null>(null)
  const lastFocusTriggerRef = useRef<HTMLElement | null>(null)

  const candidates = useMemo(() => {
    if (directCandidates) return directCandidates
    if (!round) return []
    return round.candidates.map((c) => ({
      ...c,
      roundId: c.roundId ?? round.roundId,
      jobKey: c.jobKey ?? round.jobContext.key,
      jobTitle: c.jobTitle ?? round.jobContext.title,
      platform: c.platform ?? round.platform
    }))
  }, [directCandidates, round])

  const fallbackPlatform: PlatformId = round?.platform ?? defaultPlatform
  const isDemo = isDemoMode ?? Boolean(round && isDemoRoundId(round.roundId))

  const effectiveBatches = useMemo(() => {
    if (batchesProp && batchesProp.length > 0) {
      return batchesProp
    }
    if (candidates.length > 0) {
      return buildFallbackCaptureBatches(candidates, fallbackPlatform)
    }
    return [] as CaptureBatchView[]
  }, [batchesProp, candidates, fallbackPlatform])

  const rawBatchScope = controlledBatchScope ?? localBatchScope
  const effectiveBatchScope = useMemo(() => {
    if (rawBatchScope === 'all') return 'all'
    return effectiveBatches.some((b) => b.batchId === rawBatchScope) ? rawBatchScope : 'all'
  }, [rawBatchScope, effectiveBatches])

  const visiblePlatformFilterOptions = useMemo(() => {
    const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms))
    const platformsPresentInData = new Set<PlatformId>()
    for (const c of candidates) {
      if (c.platform) platformsPresentInData.add(c.platform)
    }
    for (const b of effectiveBatches) {
      if (b.platform) platformsPresentInData.add(b.platform)
    }
    const allOptions: ReadonlyArray<readonly ['all' | PlatformId, string]> = [
      ['all', '全部'],
      ['liepin', '猎聘'],
      ['boss', 'BOSS'],
      ['zhilian', '智联'],
      ['51job', '51job']
    ]
    return allOptions.filter(
      ([pid]) => pid === 'all' || !disabledSet.has(pid) || platformsPresentInData.has(pid)
    )
  }, [disabledPlatforms, candidates, effectiveBatches])

  useEffect(() => {
    if (
      filters.platform !== 'all' &&
      !visiblePlatformFilterOptions.some(([pid]) => pid === filters.platform)
    ) {
      setFilters((f) => ({ ...f, platform: 'all', accountId: 'all' }))
    }
  }, [filters.platform, visiblePlatformFilterOptions])

  const totalUniqueCandidateCount = useMemo(
    () => countUniqueCandidatesInBatches(effectiveBatches),
    [effectiveBatches]
  )

  const scopedBatches = useMemo(() => {
    if (effectiveBatchScope === 'all') return effectiveBatches
    return effectiveBatches.filter((b) => b.batchId === effectiveBatchScope)
  }, [effectiveBatches, effectiveBatchScope])

  const allUniqueCandidates = useMemo(
    () => dedupeCandidatesByUid(effectiveBatches.flatMap((b) => b.candidates)),
    [effectiveBatches]
  )

  const scopedUniqueCandidates = useMemo(
    () => dedupeCandidatesByUid(scopedBatches.flatMap((b) => b.candidates)),
    [scopedBatches]
  )

  const scopedJobOptions = useMemo(
    () => computeScopedJobFilterOptions(scopedUniqueCandidates, configuredAccounts, fallbackPlatform),
    [scopedUniqueCandidates, configuredAccounts, fallbackPlatform]
  )

  const observedAccountsByPlatform = useMemo(
    () => collectObservedAccountIdsByPlatform(allUniqueCandidates, fallbackPlatform, effectiveBatches),
    [allUniqueCandidates, fallbackPlatform, effectiveBatches]
  )

  const isPlatformMultiAccount = useCallback(
    (plat: PlatformId): boolean =>
      isMultiAccountPlatform(plat, configuredAccounts, observedAccountsByPlatform.get(plat)),
    [configuredAccounts, observedAccountsByPlatform]
  )

  // Determine normalized offline-only job titles (props or derived from jobPromptItems)
  const effectiveOfflineJobTitles = useMemo(() => {
    const norm = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase()
    const offlineSet = new Set<string>()
    const activeSet = new Set<string>()
    if (activeJobTitles) {
      for (const t of activeJobTitles) activeSet.add(norm(t))
    }
    if (offlineJobTitles) {
      for (const t of offlineJobTitles) offlineSet.add(norm(t))
    }
    for (const rec of jobPromptItems) {
      const k = norm(rec.jobTitle)
      if (!k) continue
      if (rec.jobStatus === 'offline') offlineSet.add(k)
      else if (rec.jobStatus === 'active') activeSet.add(k)
    }
    for (const k of activeSet) offlineSet.delete(k)
    return offlineSet
  }, [activeJobTitles, offlineJobTitles, jobPromptItems])

  const isOfflineJobTitle = useCallback(
    (title: string | null | undefined): boolean => {
      if (!title?.trim() || effectiveOfflineJobTitles.size === 0) return false
      const norm = title.trim().replace(/\s+/g, ' ').toLowerCase()
      return effectiveOfflineJobTitles.has(norm)
    },
    [effectiveOfflineJobTitles]
  )

  const activeJobOptions = useMemo(
    () => scopedJobOptions.filter((opt) => !isOfflineJobTitle(opt.jobTitle)),
    [scopedJobOptions, isOfflineJobTitle]
  )
  const offlineJobOptions = useMemo(
    () => scopedJobOptions.filter((opt) => isOfflineJobTitle(opt.jobTitle)),
    [scopedJobOptions, isOfflineJobTitle]
  )
  const activeScopedCandidateCount = useMemo(
    () => scopedUniqueCandidates.filter((c) => !isOfflineJobTitle(c.jobTitle)).length,
    [scopedUniqueCandidates, isOfflineJobTitle]
  )

  const visibleEnabledPlatformIds = useMemo<PlatformId[]>(
    () =>
      visiblePlatformFilterOptions
        .map(([pid]) => pid)
        .filter((pid): pid is PlatformId => pid !== 'all'),
    [visiblePlatformFilterOptions]
  )

  const workbenchAccountOptions = useMemo(
    () =>
      computeWorkbenchAccountFilterOptions({
        platform: filters.platform,
        candidates: scopedUniqueCandidates,
        configuredAccounts,
        enabledPlatforms: visibleEnabledPlatformIds,
        fallbackPlatform,
        batches: effectiveBatches
      }),
    [
      filters.platform,
      scopedUniqueCandidates,
      configuredAccounts,
      visibleEnabledPlatformIds,
      fallbackPlatform,
      effectiveBatches
    ]
  )

  const selectedAccountOption = useMemo(() => {
    const raw = (filters.accountId ?? 'all').trim()
    if (!raw || raw === 'all') return null
    if (raw.includes(':')) {
      return workbenchAccountOptions.find((o) => o.slotKey === raw) ?? null
    }
    if (filters.platform !== 'all') {
      return (
        workbenchAccountOptions.find(
          (o) => o.platform === filters.platform && o.accountId === raw
        ) ?? null
      )
    }
    return workbenchAccountOptions.find((o) => o.accountId === raw) ?? null
  }, [filters.accountId, filters.platform, workbenchAccountOptions])

  const hasMultiAccountCandidates = useMemo(
    () => visibleEnabledPlatformIds.some((plat) => isPlatformMultiAccount(plat)),
    [visibleEnabledPlatformIds, isPlatformMultiAccount]
  )

  const humanFilterBaseCandidates = useMemo(() => {
    const baseBatches = filterCaptureBatches(
      scopedBatches,
      { ...filters, decision: 'all', humanFilter: 'all' },
      fullTextMatchedUids
    )
    return dedupeCandidatesByUid(baseBatches.flatMap((b) => b.candidates))
  }, [scopedBatches, filters, fullTextMatchedUids])

  const humanFilterCounts = useMemo(
    () => computeHumanFilterCounts(humanFilterBaseCandidates),
    [humanFilterBaseCandidates]
  )

  const zhiyuFilterBaseCandidates = useMemo(() => {
    const baseBatches = filterCaptureBatches(
      scopedBatches,
      { ...filters, decision: 'all', zhiyuStatusFilter: 'all' },
      fullTextMatchedUids
    )
    return dedupeCandidatesByUid(baseBatches.flatMap((b) => b.candidates))
  }, [scopedBatches, filters, fullTextMatchedUids])

  const zhiyuFilterCounts = useMemo(
    () => computeZhiyuFilterCounts(zhiyuFilterBaseCandidates),
    [zhiyuFilterBaseCandidates]
  )
  const hasAnyZhiyuCandidates =
    zhiyuFilterCounts.interview +
      zhiyuFilterCounts.reject +
      zhiyuFilterCounts.hold +
      zhiyuFilterCounts.pending >
    0

  const filteredBatches = useMemo(
    () => filterCaptureBatches(scopedBatches, { ...filters, decision: 'all' }, fullTextMatchedUids),
    [scopedBatches, filters, fullTextMatchedUids]
  )

  // Partition filteredBatches into active primary batches vs collapsed offline job history batches
  const isSearchPenetrating = Boolean(filters.searchQuery.trim())
  const parsedSelectedJob = parseScopedJobFilterValue(filters.jobTitle)
  const isSpecificOfflineJobSelected =
    Boolean(filters.jobTitle && filters.jobTitle !== 'all') &&
    isOfflineJobTitle(parsedSelectedJob ? parsedSelectedJob.jobTitle : filters.jobTitle)
  const showOfflineInline =
    isSearchPenetrating ||
    includeOfflineJobs ||
    isSpecificOfflineJobSelected ||
    Boolean(filters.zhiyuStatusFilter && filters.zhiyuStatusFilter !== 'all')

  const { primaryDisplayBatches, collapsedOfflineBatches, offlineHistoryStats } = useMemo(() => {
    if (effectiveOfflineJobTitles.size === 0 || showOfflineInline) {
      return {
        primaryDisplayBatches: filteredBatches,
        collapsedOfflineBatches: [] as CaptureBatchView[],
        offlineHistoryStats: { jobCount: 0, candidateCount: 0 }
      }
    }
    const activeList: CaptureBatchView[] = []
    const offlineList: CaptureBatchView[] = []
    const offlineJobSet = new Set<string>()
    const offlineUidSet = new Set<string>()
    for (const b of filteredBatches) {
      const batchIsOffline =
        b.candidates.length > 0
          ? b.candidates.every((c) => isOfflineJobTitle(c.jobTitle ?? b.jobTitle))
          : isOfflineJobTitle(b.jobTitle)
      if (batchIsOffline) {
        offlineList.push(b)
        for (const c of b.candidates) {
          offlineUidSet.add(c.uid)
          const jt = (c.jobTitle ?? b.jobTitle ?? '').trim().toLowerCase()
          if (jt) offlineJobSet.add(jt)
        }
      } else {
        activeList.push(b)
      }
    }
    return {
      primaryDisplayBatches: activeList,
      collapsedOfflineBatches: offlineList,
      offlineHistoryStats: {
        jobCount: offlineJobSet.size,
        candidateCount: offlineUidSet.size
      }
    }
  }, [filteredBatches, effectiveOfflineJobTitles.size, showOfflineInline, isOfflineJobTitle])

  const runningBatches = useMemo(
    () => selectVisibleRunningBatches(effectiveBatches, filters.platform),
    [effectiveBatches, filters.platform]
  )
  const primaryRunningBatch = runningBatches[0] ?? null
  const extraRunningBatchCount = Math.max(0, runningBatches.length - 1)

  const filteredEntries = useMemo(
    () =>
      filteredBatches.flatMap((batch) =>
        batch.candidates.map((candidate) => ({
          batch,
          candidate,
          entryKey: toBatchEntryKey(batch.batchId, candidate.uid)
        }))
      ),
    [filteredBatches]
  )

  const filteredUniqueCandidates = useMemo(
    () => dedupeCandidatesByUid(filteredEntries.map((entry) => entry.candidate)),
    [filteredEntries]
  )

  const defaultExpandedBatchIds = useMemo(
    () => computeDefaultExpandedBatchIds(filteredBatches, 2),
    [filteredBatches]
  )

  const hasContentFilters =
    filters.platform !== 'all' ||
    Boolean(filters.accountId && filters.accountId !== 'all') ||
    Boolean(filters.sourcingChannel && filters.sourcingChannel !== 'all') ||
    Boolean(filters.jobTitle && filters.jobTitle !== 'all') ||
    Boolean(filters.humanFilter && filters.humanFilter !== 'all') ||
    Boolean(filters.zhiyuStatusFilter && filters.zhiyuStatusFilter !== 'all') ||
    Boolean(filters.attachmentFilter && filters.attachmentFilter !== 'all') ||
    filters.onlyWithAttachment ||
    Boolean(filters.searchQuery.trim())

  const filterExpansionSignature = useMemo(
    () =>
      JSON.stringify([
        filters.platform,
        filters.accountId ?? 'all',
        filters.sourcingChannel ?? 'all',
        filters.jobTitle ?? 'all',
        filters.humanFilter ?? 'all',
        filters.zhiyuStatusFilter ?? 'all',
        filters.attachmentFilter ?? 'all',
        Boolean(filters.onlyWithAttachment),
        filters.searchQuery.trim(),
        effectiveBatchScope
      ]),
    [
      filters.platform,
      filters.accountId,
      filters.sourcingChannel,
      filters.jobTitle,
      filters.humanFilter,
      filters.zhiyuStatusFilter,
      filters.attachmentFilter,
      filters.onlyWithAttachment,
      filters.searchQuery,
      effectiveBatchScope
    ]
  )

  const prevFilterExpansionSignatureRef = useRef<string>(filterExpansionSignature)
  useEffect(() => {
    if (prevFilterExpansionSignatureRef.current !== filterExpansionSignature) {
      prevFilterExpansionSignatureRef.current = filterExpansionSignature
      setBatchExpandOverrides({})
    }
  }, [filterExpansionSignature])

  const getDefaultBatchExpanded = useCallback(
    (batchId: string): boolean =>
      hasContentFilters || effectiveBatchScope !== 'all'
        ? true
        : defaultExpandedBatchIds.has(batchId),
    [hasContentFilters, effectiveBatchScope, defaultExpandedBatchIds]
  )

  const isBatchExpanded = useCallback(
    (batchId: string): boolean => {
      const override = batchExpandOverrides[batchId]
      if (override !== undefined) return override
      return getDefaultBatchExpanded(batchId)
    },
    [batchExpandOverrides, getDefaultBatchExpanded]
  )

  const toggleBatchExpanded = useCallback(
    (batchId: string) => {
      setBatchExpandOverrides((prev) => {
        const current =
          prev[batchId] !== undefined ? prev[batchId] : getDefaultBatchExpanded(batchId)
        return { ...prev, [batchId]: !current }
      })
    },
    [getDefaultBatchExpanded]
  )

  const selectionSummary = useMemo(
    () => computeSelectionSummary(allUniqueCandidates, filteredUniqueCandidates, selectedUids),
    [allUniqueCandidates, filteredUniqueCandidates, selectedUids]
  )

  const effectiveActiveBatchId =
    controlledActiveBatchId !== undefined ? controlledActiveBatchId : localActiveBatchId

  const activeEntry = useMemo(() => {
    if (filteredEntries.length === 0) return null
    if (activeCandidateUid && effectiveActiveBatchId) {
      const exact = filteredEntries.find(
        (e) => e.candidate.uid === activeCandidateUid && e.batch.batchId === effectiveActiveBatchId
      )
      if (exact) return exact
    }
    if (activeCandidateUid) {
      const byUid = filteredEntries.find((e) => e.candidate.uid === activeCandidateUid)
      if (byUid) return byUid
    }
    return filteredEntries[0] ?? null
  }, [filteredEntries, activeCandidateUid, effectiveActiveBatchId])

  const activeCandidate = activeEntry?.candidate ?? null
  const activeBatch = activeEntry?.batch ?? null
  const activeEntryKey = activeEntry?.entryKey ?? null

  const activeTalentDetail: TalentPoolCandidateDetail | null =
    activeCandidate && talentDetail && matchesTalentDetail(activeCandidate, talentDetail)
      ? talentDetail
      : null
  const activeArchivedAttachment: TalentPoolArchivedAttachment | null =
    activeTalentDetail?.profile.attachment ?? null
  const activeOriginalResume: ArchivedOriginalResume | null =
    activeTalentDetail?.originalResume ?? null
  const activeOnlineResumeExport: TalentPoolOnlineResumeExport | null = useMemo(() => {
    if (
      activeTalentDetail?.profile.onlineResumeExport?.kind === 'platform_online_export' &&
      activeTalentDetail.profile.onlineResumeExport.verified
    ) {
      return activeTalentDetail.profile.onlineResumeExport
    }
    if (
      activeCandidate?.onlineResumeExport?.kind === 'platform_online_export' &&
      activeCandidate.onlineResumeExport.verified
    ) {
      return {
        kind: 'platform_online_export',
        format: activeCandidate.onlineResumeExport.format,
        verified: true,
        filename: activeCandidate.onlineResumeExport.filename,
        localPath: activeCandidate.onlineResumeExport.localPath ?? null,
        archivedPath: null,
        sha256: activeCandidate.onlineResumeExport.sha256,
        sizeBytes: activeCandidate.onlineResumeExport.sizeBytes ?? null,
        mimeType: activeCandidate.onlineResumeExport.format === 'pdf' ? 'application/pdf' : null,
        source:
          activeCandidate.onlineResumeExport.source ??
          (activeCandidate.platform === 'zhilian'
            ? 'zhilian_official_save_local'
            : 'liepin_sphinx_generate_doc'),
        archivedAt: activeCandidate.onlineResumeExport.archivedAt ?? null,
        sourceResumeSha256: null
      }
    }
    return null
  }, [activeTalentDetail, activeCandidate])
  const onlineExportInlineUrl: string | null = useMemo(() => {
    if (!onlineExportDownloadUrl) return null
    return `${onlineExportDownloadUrl}${onlineExportDownloadUrl.includes('?') ? '&' : '?'}disposition=inline`
  }, [onlineExportDownloadUrl])
  const activeUnlockedContact = useMemo(() => {
    const prof = activeTalentDetail?.profile.unlockedContact
    const base = activeOriginalResume?.structured.baseInfo
    const phone = prof?.phone?.trim() || base?.phone?.trim() || null
    const email = prof?.email?.trim() || base?.email?.trim() || null
    const wechat = prof?.wechat?.trim() || base?.wechat?.trim() || null
    if (!phone && !email && !wechat) return null
    return {
      phone,
      email,
      wechat,
      phoneVerified: prof?.phoneVerified ?? base?.phoneVerified ?? null,
      emailVerified: prof?.emailVerified ?? base?.emailVerified ?? null
    }
  }, [activeTalentDetail, activeOriginalResume])

  useEffect(() => {
    setExportOnlineError(null)
    setCopiedContactKey(null)
  }, [activeCandidateUid])

  // Sync active candidate selection up to host tab so `talentDetail` & `attachmentDownloadUrl` load automatically
  useEffect(() => {
    if (!activeEntry) return
    const uidMismatch = activeEntry.candidate.uid !== activeCandidateUid
    const batchMismatch =
      controlledActiveBatchId !== undefined &&
      activeEntry.batch.batchId !== controlledActiveBatchId
    if (uidMismatch || batchMismatch) {
      const smartMode = resolveSmartDefaultDocMode(activeEntry.candidate, null)
      const smartTab: 'pdf' | 'resume' = smartMode === 'pdf' ? 'pdf' : 'resume'
      if (onSelectCandidateEntry) {
        onSelectCandidateEntry(activeEntry.batch.batchId, activeEntry.candidate.uid, smartTab)
      } else {
        onOpenInspector(activeEntry.candidate.uid, smartTab)
      }
    }
  }, [
    activeEntry,
    activeCandidateUid,
    controlledActiveBatchId,
    onSelectCandidateEntry,
    onOpenInspector
  ])

  // Select candidate entry helper (preserves composite batchId::uid, auto-expands batch, resets scroll + zoom)
  const selectCandidateEntry = useCallback(
    (batchId: string, candidate: ReviewCandidate) => {
      const smartMode = resolveSmartDefaultDocMode(candidate, null)
      const smartTab: 'pdf' | 'resume' = smartMode === 'pdf' ? 'pdf' : 'resume'
      setPdfZoom(100)
      setFitWidth(false)
      setFullscreenPdfOpen(false)
      setRailDrawerOpen(false)
      setQuickCalPopoverOpen(false)
      setQuickCalNote(
        resolveCalibrationNoteOrigin(candidate) === 'hr_manual'
          ? (candidate.calibrationNote ?? '')
          : ''
      )
      setLocalActiveBatchId(batchId)
      setBatchExpandOverrides((prev) => (prev[batchId] === true ? prev : { ...prev, [batchId]: true }))
      if (onSelectCandidateEntry) {
        onSelectCandidateEntry(batchId, candidate.uid, smartTab)
      } else {
        onOpenInspector(candidate.uid, smartTab)
      }
      if (deskMatRef.current) {
        deskMatRef.current.scrollTo({
          top: 0,
          behavior: prefersReducedMotion() ? 'auto' : 'smooth'
        })
      }
    },
    [onSelectCandidateEntry, onOpenInspector]
  )

  const jumpToCrossPlatformPeer = useCallback(
    (peerPlatform: PlatformId, peerUid: string, peerBatchId: string | null) => {
      // Clear restrictive filters so the peer candidate card is guaranteed visible
      setFilters((prev) => ({
        ...prev,
        ...(prev.platform !== 'all' && prev.platform !== peerPlatform ? { platform: 'all' } : {}),
        ...(prev.accountId && prev.accountId !== 'all' ? { accountId: 'all' } : {}),
        ...(prev.searchQuery.trim() ? { searchQuery: '' } : {}),
        ...(prev.humanFilter && prev.humanFilter !== 'all' ? { humanFilter: 'all' } : {}),
        ...(prev.jobTitle && prev.jobTitle !== 'all' ? { jobTitle: 'all' } : {})
      }))
      if (effectiveBatchScope !== 'all' && (!peerBatchId || effectiveBatchScope !== peerBatchId)) {
        handleBatchScopeChange('all')
      }
      let targetBatchId = peerBatchId
      let targetCandidate: ReviewCandidate | undefined
      for (const b of effectiveBatches) {
        const hit = b.candidates.find(
          (cand) => cand.uid === peerUid && (cand.platform ?? b.platform) === peerPlatform
        )
        if (hit) {
          targetBatchId = b.batchId
          targetCandidate = hit
          break
        }
      }
      if (targetCandidate && targetBatchId) {
        selectCandidateEntry(targetBatchId, targetCandidate)
      } else if (targetBatchId && onSelectCandidateEntry) {
        setBatchExpandOverrides((prev) => ({ ...prev, [targetBatchId!]: true }))
        setLocalActiveBatchId(targetBatchId)
        onSelectCandidateEntry(targetBatchId, peerUid, 'resume')
      } else {
        onOpenInspector(peerUid, 'resume')
      }
    },
    [
      effectiveBatchScope,
      effectiveBatches,
      handleBatchScopeChange,
      onOpenInspector,
      onSelectCandidateEntry,
      selectCandidateEntry
    ]
  )

  const openJobPromptsForTarget = useCallback(
    (
      jobTitle?: string | null,
      platform?: PlatformId,
      accountId?: string | null,
      target?: CalibrationTargetRef | null
    ) => {
      lastFocusTriggerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (onOpenJobPrompts) {
        onOpenJobPrompts(jobTitle ?? null, platform, accountId, target)
        return
      }
      if (jobTitle && onOpenJobPromptForJob) {
        onOpenJobPromptForJob(jobTitle, platform, accountId, target)
      }
    },
    [onOpenJobPrompts, onOpenJobPromptForJob]
  )

  const activeDocMode: WorkbenchDocMode = useMemo(() => {
    if (!activeCandidate) return 'resume'
    return resolveEffectiveDocMode(
      activeCandidate,
      docModeByUid[activeCandidate.uid],
      activeArchivedAttachment,
      activeOnlineResumeExport
    )
  }, [activeCandidate, docModeByUid, activeArchivedAttachment, activeOnlineResumeExport])

  const handleSetDocMode = useCallback(
    (mode: WorkbenchDocMode) => {
      if (!activeCandidate) return
      setDocModeByUid((prev) => ({ ...prev, [activeCandidate.uid]: mode }))
      if (mode === 'pdf' || mode === 'resume') {
        onChangeInspectorTab(mode)
      }
    },
    [activeCandidate, onChangeInspectorTab]
  )

  // Live citation click: switch to online resume view if on PDF/raw, highlight & smoothly scroll to quote
  const pendingScrollCiteRef = useRef<number | null>(null)

  const handleClickCitation = useCallback(
    (uid: string, citeIndex: number) => {
      onHighlightCitation(uid, citeIndex)
      pendingScrollCiteRef.current = citeIndex
      if (activeDocMode !== 'resume') {
        setDocModeByUid((prev) => ({ ...prev, [uid]: 'resume' }))
        onChangeInspectorTab('resume')
      }
    },
    [activeDocMode, onHighlightCitation, onChangeInspectorTab]
  )

  useEffect(() => {
    const targetIdx = pendingScrollCiteRef.current
    if (
      targetIdx === null ||
      !activeCandidate ||
      highlightedCitation?.uid !== activeCandidate.uid ||
      highlightedCitation?.index !== targetIdx ||
      activeDocMode !== 'resume'
    ) {
      return
    }
    const raf = window.requestAnimationFrame(() => {
      const root = deskMatRef.current
      if (!root) return
      const anchor = root.querySelector<HTMLElement>(`[data-cite-index="${targetIdx}"]`)
      if (anchor) {
        const anchorRect = anchor.getBoundingClientRect()
        const rootRect = root.getBoundingClientRect()
        const targetTop = Math.max(
          0,
          root.scrollTop +
            (anchorRect.top - rootRect.top) -
            root.clientHeight / 2 +
            anchorRect.height / 2
        )
        root.scrollTo({
          top: targetTop,
          behavior: prefersReducedMotion() ? 'auto' : 'smooth'
        })
      }
      pendingScrollCiteRef.current = null
    })
    return () => window.cancelAnimationFrame(raf)
  }, [activeCandidate, highlightedCitation, activeDocMode, activeOriginalResume])

  // Keyboard shortcuts: ↑/↓ (or J/K), E, P, / or ⌘K, Esc
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const domModalOpen = Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'))
      const modalBlocking = anyModalOpen || domModalOpen

      if (e.key === 'Escape') {
        if (fullscreenPdfOpen) {
          e.preventDefault()
          setFullscreenPdfOpen(false)
          lastFocusTriggerRef.current?.focus()
          lastFocusTriggerRef.current = null
          return
        }
        if (railDrawerOpen) {
          e.preventDefault()
          setRailDrawerOpen(false)
          lastFocusTriggerRef.current?.focus()
          lastFocusTriggerRef.current = null
          return
        }
        if (quickCalPopoverOpen) {
          e.preventDefault()
          setQuickCalPopoverOpen(false)
          return
        }
        if (diagOpen && onToggleDiag) {
          e.preventDefault()
          onToggleDiag()
          return
        }
        return
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        if (modalBlocking) return
        e.preventDefault()
        searchInputRef.current?.focus()
        return
      }

      if (modalBlocking || isEditableElement(e.target) || effectiveBatches.length === 0) {
        return
      }

      if (e.key === '/') {
        e.preventDefault()
        searchInputRef.current?.focus()
        return
      }

      const lower = e.key.toLowerCase()
      if (e.key === 'ArrowDown' || lower === 'j') {
        if (filteredEntries.length === 0) return
        e.preventDefault()
        const curIdx = filteredEntries.findIndex((entry) => entry.entryKey === activeEntryKey)
        const next = filteredEntries[(curIdx + 1) % filteredEntries.length]
        if (next) {
          selectCandidateEntry(next.batch.batchId, next.candidate)
          window.requestAnimationFrame(() => {
            const el = railListRef.current?.querySelector<HTMLElement>(
              `[data-cand-entry-key="${CSS.escape(next.entryKey)}"]`
            )
            el?.scrollIntoView({ block: 'nearest' })
          })
        }
        return
      }

      if (e.key === 'ArrowUp' || lower === 'k') {
        if (filteredEntries.length === 0) return
        e.preventDefault()
        const curIdx = filteredEntries.findIndex((entry) => entry.entryKey === activeEntryKey)
        const prev = filteredEntries[(curIdx - 1 + filteredEntries.length) % filteredEntries.length]
        if (prev) {
          selectCandidateEntry(prev.batch.batchId, prev.candidate)
          window.requestAnimationFrame(() => {
            const el = railListRef.current?.querySelector<HTMLElement>(
              `[data-cand-entry-key="${CSS.escape(prev.entryKey)}"]`
            )
            el?.scrollIntoView({ block: 'nearest' })
          })
        }
        return
      }

      if (lower === 'e') {
        e.preventDefault()
        setAiExpanded((v) => !v)
        return
      }

      if (lower === 'p') {
        e.preventDefault()
        if (activeCandidate) {
          const candPlatform = activeCandidate.platform ?? activeBatch?.platform ?? fallbackPlatform
          const candAccountId = activeCandidate.accountId ?? activeBatch?.accountId ?? null
          openJobPromptsForTarget(activeCandidate.jobTitle ?? null, candPlatform, candAccountId, {
            jobTitle: activeCandidate.jobTitle ?? null,
            jobKey: activeCandidate.jobKey ?? null,
            platform: candPlatform,
            accountId: candAccountId
          })
        } else {
          openJobPromptsForTarget(null, fallbackPlatform)
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    anyModalOpen,
    fullscreenPdfOpen,
    railDrawerOpen,
    quickCalPopoverOpen,
    diagOpen,
    onToggleDiag,
    effectiveBatches.length,
    filteredEntries,
    activeEntryKey,
    activeCandidate,
    activeBatch,
    selectCandidateEntry,
    openJobPromptsForTarget,
    fallbackPlatform
  ])

  const resetAllFilters = () => {
    setFilters({
      platform: 'all',
      accountId: 'all',
      sourcingChannel: 'all',
      jobTitle: 'all',
      decision: 'all',
      humanFilter: 'all',
      zhiyuStatusFilter: 'all',
      attachmentFilter: 'all',
      onlyWithAttachment: false,
      onlyWithOriginalResume: false,
      searchQuery: ''
    })
    handleBatchScopeChange('all')
    onSearchQueryChange?.('')
  }

  const hasActiveFilters = hasContentFilters || effectiveBatchScope !== 'all'

  const passedDiagCount = diagnostics?.items.filter((i) => i.status === 'pass').length ?? 0
  const totalDiagCount = diagnostics?.items.length ?? 4

  const dataErTheme = themeMode === 'light' ? 'light' : 'dark'
  const dataErPaper = themeMode === 'dark-tinted' ? 'tinted' : 'warm'

  // Active candidate derived metadata
  const activePlatform: PlatformId = activeCandidate?.platform ?? fallbackPlatform
  const activeHasVerifiedAttachment = activeCandidate
    ? hasVerifiedOriginalAttachment(activeCandidate, activeArchivedAttachment)
    : false
  const activeHasOnlinePdfExport = activeCandidate
    ? hasVerifiedOnlinePdfExport(activeCandidate, activeOnlineResumeExport)
    : false
  const activeManualPushSourceKind = activeCandidate
    ? resolveManualPushFileSourceKind(
        activeCandidate,
        activeArchivedAttachment,
        activeOnlineResumeExport
      )
    : null
  const activeAttachmentKind: AttachmentFileKind = activeCandidate
    ? detectAttachmentFileKind(activeCandidate, activeArchivedAttachment)
    : 'none'
  const activeAttachmentFilename =
    activeArchivedAttachment?.filename || activeCandidate?.attachment.filename || '本人附件原件'
  const activeAttachmentSha =
    activeArchivedAttachment?.sha256 || activeCandidate?.attachment.sha256 || null
  const activeAttachmentSize =
    formatBytesLabel(activeArchivedAttachment?.sizeBytes) ||
    activeCandidate?.attachment.sizeLabel ||
    null
  const activeReadOnly = activeCandidate ? activeCandidate.roundId === null : false
  const activePrimaryAction = activeCandidate
    ? resolvePrimaryPushAction(
        activeCandidate,
        activeArchivedAttachment,
        activeOnlineResumeExport
      )
    : 'locked_readonly'

  const handleCopyContact = useCallback(async (key: 'phone' | 'email' | 'wechat', value: string) => {
    if (!value) return
    try {
      await navigator.clipboard.writeText(value)
      setCopiedContactKey(key)
      window.setTimeout(() => {
        setCopiedContactKey((cur) => (cur === key ? null : cur))
      }, 1500)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }, [])

  const handleCopyFullText = async () => {
    if (!activeCandidate) return
    const text = buildFallbackRawText(activeCandidate, activePlatform, activeOriginalResume)
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedFullText(true)
      window.setTimeout(() => setCopiedFullText(false), 1800)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  const handleDownloadAttachment = useCallback(
    async (url: string, filename: string) => {
      try {
        const res = await fetch(url, { credentials: 'include' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const blob = await res.blob()
        const objectUrl = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = objectUrl
        a.download = filename || 'attachment.pdf'
        a.style.display = 'none'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000)
      } catch {
        // Fallback for non-Electron standard browser contexts
        const a = document.createElement('a')
        a.href = url
        a.download = filename || 'attachment.pdf'
        a.rel = 'noopener noreferrer'
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
      }
    },
    []
  )

  const handleTriggerOnlineResumeExport = useCallback(async () => {
    if (!activeCandidate || !onExportOnlineResume || exportingOnlineResume) return
    setExportingOnlineResume(true)
    setExportOnlineError(null)
    try {
      const exported = await onExportOnlineResume(activeCandidate.uid, 'pdf')
      if (exported?.verified) {
        if (activePlatform === 'zhilian' && exported.format === 'pdf') {
          setDocModeByUid((prev) => ({ ...prev, [activeCandidate.uid]: 'online_pdf' }))
        } else if (onlineExportDownloadUrl) {
          void handleDownloadAttachment(
            onlineExportDownloadUrl,
            exported.filename || 'online-resume.pdf'
          )
        }
      }
    } catch (err) {
      setExportOnlineError(err instanceof Error ? err.message : '导出在线简历失败')
    } finally {
      setExportingOnlineResume(false)
    }
  }, [
    activeCandidate,
    activePlatform,
    onExportOnlineResume,
    exportingOnlineResume,
    onlineExportDownloadUrl,
    handleDownloadAttachment
  ])

  const handleOpenPdfNewWindow = () => {
    if (!activeCandidate) return
    lastFocusTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (attachmentDownloadUrl) {
      // Open in-app fullscreen modal directly so Electron NEVER escapes to an unauthenticated external browser (401)
      setFullscreenPdfOpen(true)
      return
    }
    onOpenAttachmentPreview(activeCandidate)
  }

  const selectedJobFilterTitle =
    filters.jobTitle && filters.jobTitle !== 'all'
      ? parsedSelectedJob
        ? parsedSelectedJob.jobTitle
        : filters.jobTitle
      : null

  const focusJobTitle = activeCandidate?.jobTitle ?? selectedJobFilterTitle ?? null
  const filterExplicitAccountId =
    filters.accountId && filters.accountId !== 'all'
      ? (filters.accountId.includes(':')
          ? filters.accountId.split(':').slice(1).join(':')
          : filters.accountId)
      : null
  const focusPlatform =
    activeCandidate?.platform ??
    activeBatch?.platform ??
    parsedSelectedJob?.platform ??
    (filters.platform !== 'all' ? filters.platform : null) ??
    null
  const focusAccountId =
    activeCandidate?.accountId ??
    activeBatch?.accountId ??
    parsedSelectedJob?.accountId ??
    filterExplicitAccountId ??
    null
  const normFocusJob = focusJobTitle?.trim().replace(/\s+/g, ' ').toLowerCase() ?? ''
  const focusRealJobId = extractComparableRealJobId(activeCandidate?.jobKey, null)
  const scopedForCalibration = normFocusJob
    ? allUniqueCandidates.filter((c) => {
        if (!isCandidateJobTitleTrusted(c)) return false
        if ((c.jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase() !== normFocusJob) {
          return false
        }
        if (focusPlatform && c.platform !== focusPlatform) return false
        if (
          focusAccountId &&
          (!c.accountId?.trim() ||
            normalizeAccountId(c.accountId) !== normalizeAccountId(focusAccountId))
        ) {
          return false
        }
        if (
          focusRealJobId &&
          c.jobKey &&
          isComparableRealJobIdConflict({
            targetRealJobId: focusRealJobId,
            targetPlatform: focusPlatform,
            sampleJobKey: c.jobKey,
            samplePlatform: c.platform ?? null
          })
        ) {
          return false
        }
        return true
      })
    : allUniqueCandidates
  const calMetrics = computeCalibrationMetrics(scopedForCalibration)

  // Item #573 P0-2 & R4 P0-2: Strict account- AND real-jobId-preserving target matching!
  // Priority when real platform jobId (e.g. BK2) is known:
  // (1) exact (platform, accountId, realJobId) saved prompt ->
  // (2) exact (platform, accountId, realJobId) live/available option ->
  // (3) independent draft for (platform, accountId, realJobId) — NEVER fall back to same-account different real ID (BK3) or another account!
  const hasExplicitAccountFilter = Boolean(filterExplicitAccountId || parsedSelectedJob?.accountId)
  const focusNormAcc = focusAccountId ? normalizeAccountId(focusAccountId) : null
  const exactAccountSavedPrompt =
    normFocusJob && focusPlatform && focusNormAcc
      ? focusRealJobId
        ? jobPromptItems.find(
            (p) =>
              p.platform === focusPlatform &&
              normalizeAccountId(p.accountId) === focusNormAcc &&
              p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob &&
              (p.jobKey === activeCandidate?.jobKey ||
                extractComparableRealJobId(p.jobKey, p.jobId) === focusRealJobId)
          )
        : (() => {
            const titleAccPrompts = jobPromptItems.filter(
              (p) =>
                p.platform === focusPlatform &&
                normalizeAccountId(p.accountId) === focusNormAcc &&
                p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob
            )
            return titleAccPrompts.length === 1 ? titleAccPrompts[0] : undefined
          })()
      : undefined
  const exactAccountAvailableJob =
    !exactAccountSavedPrompt && normFocusJob && focusPlatform && focusNormAcc
      ? focusRealJobId
        ? availableJobs.find(
            (opt) =>
              opt.platform === focusPlatform &&
              normalizeAccountId(opt.accountId) === focusNormAcc &&
              opt.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob &&
              (opt.jobKey === activeCandidate?.jobKey ||
                extractComparableRealJobId(opt.jobKey, opt.jobId) === focusRealJobId)
          )
        : (() => {
            const titleAccOpts = availableJobs.filter(
              (opt) =>
                opt.platform === focusPlatform &&
                normalizeAccountId(opt.accountId) === focusNormAcc &&
                opt.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob
            )
            return titleAccOpts.length === 1 ? titleAccOpts[0] : undefined
          })()
      : undefined
  const hasExplicitScopedRealId = Boolean(focusRealJobId && focusPlatform && focusNormAcc)
  const focusPlatformObservedAccounts = new Set<string>()
  if (focusPlatform) {
    for (const p of jobPromptItems) {
      if (p.platform === focusPlatform) focusPlatformObservedAccounts.add(normalizeAccountId(p.accountId))
    }
    for (const opt of availableJobs) {
      if (opt.platform === focusPlatform) focusPlatformObservedAccounts.add(normalizeAccountId(opt.accountId))
    }
    for (const c of allUniqueCandidates) {
      if (c.platform === focusPlatform && c.accountId?.trim()) {
        focusPlatformObservedAccounts.add(normalizeAccountId(c.accountId))
      }
    }
  }
  const isFocusPlatformMultiAccount = Boolean(
    focusPlatform &&
      (isMultiAccountPlatform(focusPlatform, configuredAccounts, focusPlatformObservedAccounts) ||
        (focusNormAcc && focusNormAcc !== DEFAULT_ACCOUNT_SLOT_ID))
  )
  // Item #611: On single-account platforms, check whether same (platform, default, title) has >=2 distinct
  // NON-OFFLINE real job IDs (e.g. saved BK3 + live BK2, or 2 simultaneously active postings).
  // Historical `offline` jobs NEVER block convergence onto the single unified `all:title:*` master!
  const hasConflictingSingleAccountRealIds = (() => {
    if (!focusPlatform || !normFocusJob || isFocusPlatformMultiAccount) return false
    const nonOfflineRealIds = new Set<string>()
    if (focusRealJobId) nonOfflineRealIds.add(focusRealJobId)
    for (const p of jobPromptItems) {
      if (p.platform !== focusPlatform || p.jobStatus === 'offline') continue
      if (normalizeAccountId(p.accountId) !== DEFAULT_ACCOUNT_SLOT_ID) continue
      if (p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() !== normFocusJob) continue
      const rid = extractComparableRealJobId(p.jobKey, p.jobId)
      if (rid) nonOfflineRealIds.add(rid)
    }
    for (const opt of availableJobs) {
      if (opt.platform !== focusPlatform || opt.jobStatus === 'offline') continue
      if (normalizeAccountId(opt.accountId) !== DEFAULT_ACCOUNT_SLOT_ID) continue
      if (opt.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() !== normFocusJob) continue
      const rid = extractComparableRealJobId(opt.jobKey, opt.jobId)
      if (rid) nonOfflineRealIds.add(rid)
    }
    return nonOfflineRealIds.size > 1
  })()
  const canUseSingleAccountUnifiedMaster = Boolean(
    normFocusJob &&
      !hasExplicitAccountFilter &&
      !exactAccountSavedPrompt &&
      !isFocusPlatformMultiAccount &&
      !hasConflictingSingleAccountRealIds &&
      (!focusNormAcc || focusNormAcc === DEFAULT_ACCOUNT_SLOT_ID)
  )
  const unifiedAllPrompt = canUseSingleAccountUnifiedMaster
    ? jobPromptItems.find(
        (p) =>
          p.platform === 'all' &&
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob
      )
    : undefined
  const compatibleLegacyPrompt =
    normFocusJob &&
    !hasExplicitAccountFilter &&
    !hasExplicitScopedRealId &&
    !exactAccountSavedPrompt &&
    !exactAccountAvailableJob &&
    !unifiedAllPrompt
      ? jobPromptItems.find(
          (p) =>
            p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normFocusJob &&
            (!focusPlatform || p.platform === 'all' || p.platform === focusPlatform) &&
            (!focusNormAcc || p.platform === 'all' || normalizeAccountId(p.accountId) === focusNormAcc) &&
            (!focusRealJobId ||
              !extractComparableRealJobId(p.jobKey, p.jobId) ||
              extractComparableRealJobId(p.jobKey, p.jobId) === focusRealJobId)
        )
      : undefined
  const matchedPromptRecord =
    (normFocusJob
      ? (exactAccountSavedPrompt ??
        unifiedAllPrompt ??
        (exactAccountAvailableJob || hasExplicitScopedRealId
          ? null
          : (compatibleLegacyPrompt ?? null)))
      : (jobPromptItems.find((p) => p.platform === 'all') ?? jobPromptItems[0])) ?? null

  // Item #573 P0-2 & P0-4 & R4 P0-2 & Item #611: Canonical structured target identity shared across ALL review-workbench entries
  const isUnifiedMatchedPrompt = Boolean(matchedPromptRecord && matchedPromptRecord.platform === 'all')
  const focusTargetRef: CalibrationTargetRef = exactAccountSavedPrompt
    ? {
        jobTitle: focusJobTitle,
        jobKey: exactAccountSavedPrompt.jobKey,
        platform: exactAccountSavedPrompt.platform,
        accountId: exactAccountSavedPrompt.accountId ?? focusAccountId
      }
    : isUnifiedMatchedPrompt && canUseSingleAccountUnifiedMaster
      ? {
          jobTitle: focusJobTitle,
          jobKey: matchedPromptRecord!.jobKey,
          entryKey: normFocusJob || null,
          platform: filters.platform !== 'all' ? filters.platform : 'all',
          accountId: null
        }
      : exactAccountAvailableJob
        ? {
            jobTitle: focusJobTitle,
            jobKey: exactAccountAvailableJob.jobKey,
            platform: exactAccountAvailableJob.platform,
            accountId: exactAccountAvailableJob.accountId ?? focusAccountId
          }
        : isUnifiedMatchedPrompt && !hasExplicitAccountFilter && !hasExplicitScopedRealId
          ? {
              jobTitle: focusJobTitle,
              jobKey: matchedPromptRecord!.jobKey,
              entryKey: normFocusJob || null,
              platform: filters.platform !== 'all' ? filters.platform : 'all',
              accountId: null
            }
          : {
            jobTitle: focusJobTitle,
            jobKey:
              (matchedPromptRecord?.jobKey &&
              (!focusPlatform ||
                matchedPromptRecord.platform === 'all' ||
                matchedPromptRecord.platform === focusPlatform) &&
              (!focusNormAcc ||
                matchedPromptRecord.platform === 'all' ||
                normalizeAccountId(matchedPromptRecord.accountId) === focusNormAcc) &&
              (!focusRealJobId ||
                !extractComparableRealJobId(matchedPromptRecord.jobKey, matchedPromptRecord.jobId) ||
                extractComparableRealJobId(matchedPromptRecord.jobKey, matchedPromptRecord.jobId) ===
                  focusRealJobId)
                ? matchedPromptRecord.jobKey
                : null) ??
              activeCandidate?.jobKey ??
              null,
            platform: focusPlatform,
            accountId: focusAccountId
          }
  const focusPromptPlatformArg: PlatformId | undefined =
    focusTargetRef.platform && isSinglePlatformId(focusTargetRef.platform)
      ? focusTargetRef.platform
      : (focusPlatform ?? fallbackPlatform)
  const focusPromptAccountArg: string | null = focusTargetRef.accountId ?? null
  const calStatus =
    matchedPromptRecord?.calibrationStatus ??
    (matchedPromptRecord?.prompt?.trim() ? 'calibrating' : 'draft')
  const showCalibrationTopActions = Boolean(onOpenCalibrationDiff || onHandoffToBot)

  return (
    <div
      className="er-theme-scope flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden"
      data-er-theme={dataErTheme}
      data-er-paper={dataErPaper}
    >
      <div className="er-workbench" data-testid="editorial-review-workbench">
        {/* =================================================================
            1. Single Unified Calibration Studio Topbar (46px, zero double-bar clutter)
            ================================================================= */}
        <header data-window-drag="true" className="er-topbar">
          <div className="er-topbar-left">
            {effectiveBatches.length > 0 && (
              <button
                type="button"
                className="er-btn er-btn-outline er-rail-drawer-btn"
                onClick={() => {
                  lastFocusTriggerRef.current =
                    document.activeElement instanceof HTMLElement ? document.activeElement : null
                  setRailDrawerOpen((v) => !v)
                }}
                aria-expanded={railDrawerOpen}
                aria-label="打开候选人名单"
              >
                <span className="er-rail-drawer-label-wide inline-flex items-center gap-1">
                  <List className="h-3.5 w-3.5" />
                  <span>名单 ({filteredUniqueCandidates.length})</span>
                </span>
                <span className="er-rail-drawer-label-narrow inline-flex items-center gap-0.5">
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>名单</span>
                </span>
              </button>
            )}

            <div className="er-brand">
              <span className="er-brand-mark">知</span>
              <span className="er-brand-title">
                {showCalibrationTopActions ? 'JD 校准台' : '招聘审阅台'}
              </span>
              {showCalibrationTopActions ? (
                calStatus === 'calibrated' && onHandoffToBot ? (
                  <button
                    type="button"
                    data-testid="topbar-calibration-kpi"
                    onClick={() => onHandoffToBot(focusJobTitle, matchedPromptRecord)}
                    className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap transition-opacity hover:opacity-85 ${
                      matchedPromptRecord?.autoPushConfig?.enabled
                        ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-400'
                        : 'bg-emerald-500/15 text-emerald-400'
                    }`}
                    title={
                      matchedPromptRecord?.autoPushConfig?.enabled
                        ? `已定稿并开启自动推知遇（${matchedPromptRecord.autoPushConfig.reviewerIds.length} 位默认面试官）· 点击修改或一键关闭`
                        : `已定稿（已校准 ${calMetrics.calibratedCount}/${calMetrics.total}）· 点击配置自动推知遇`
                    }
                  >
                    {matchedPromptRecord?.autoPushConfig?.enabled
                      ? `已定稿 · 自动推知遇 (${matchedPromptRecord.autoPushConfig.reviewerIds.length})`
                      : `${calibrationStatusLabel(calStatus)}${
                          calMetrics.agreementRate !== null
                            ? ` · ${calMetrics.agreementRate}%`
                            : ` · ${calMetrics.calibratedCount}/${calMetrics.total}`
                        }`}
                  </button>
                ) : (
                  <span
                    data-testid="topbar-calibration-kpi"
                    className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap ${
                      calStatus === 'calibrated'
                        ? 'bg-emerald-500/15 text-emerald-400'
                        : calStatus === 'calibrating'
                          ? 'bg-amber-500/15 text-amber-400'
                          : 'bg-bg-inset text-text-muted'
                    }`}
                    title={`已校准 ${calMetrics.calibratedCount}/${calMetrics.total}${calMetrics.agreementRate !== null ? ` · 一致率 ${calMetrics.agreementRate}%` : ''}`}
                  >
                    {calibrationStatusLabel(calStatus)}
                    {calMetrics.agreementRate !== null
                      ? ` · ${calMetrics.agreementRate}%`
                      : ` · ${calMetrics.calibratedCount}/${calMetrics.total}`}
                  </span>
                )
              ) : (
                <span className="er-brand-count">
                  {isDemo ? '演练样例' : `${totalUniqueCandidateCount} 人`}
                </span>
              )}
            </div>

            {effectiveBatches.length > 0 && (
              <>
                {/* Job Filter Dropdown (primary axis: active jobs first + offline history optgroup, split per account in multi-account mode) */}
                <select
                  data-testid="job-title-filter"
                  aria-label="按岗位筛选"
                  value={filters.jobTitle ?? 'all'}
                  onChange={(e) => {
                    const val = e.target.value
                    const parsed = parseScopedJobFilterValue(val)
                    if (parsed) {
                      setFilters((f) => ({
                        ...f,
                        platform: parsed.platform,
                        accountId: parsed.accountId,
                        jobTitle: val
                      }))
                    } else {
                      setFilters((f) => ({ ...f, jobTitle: val }))
                    }
                  }}
                  className="er-select-pill"
                >
                  {offlineJobOptions.length > 0 ? (
                    <>
                      <option value="all">
                        全部在招岗位 ({activeScopedCandidateCount})
                      </option>
                      {activeJobOptions.length > 0 && (
                        <optgroup label={`当前在招岗位 (${activeJobOptions.length})`}>
                          {activeJobOptions.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label} ({opt.count})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      <optgroup label={`已下架岗位历史 (${offlineJobOptions.length})`}>
                        {offlineJobOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.isScoped && opt.platform && opt.accountDisplayName
                              ? `[已下架 · ${formatPlatformAccountCompact(opt.platform, opt.accountDisplayName)}] ${opt.jobTitle}`
                              : `[已下架] ${opt.jobTitle}`}{' '}
                            ({opt.count})
                          </option>
                        ))}
                      </optgroup>
                    </>
                  ) : (
                    <>
                      <option value="all">全部岗位 ({scopedUniqueCandidates.length})</option>
                      {scopedJobOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label} ({opt.count})
                        </option>
                      ))}
                    </>
                  )}
                </select>

                {offlineJobOptions.length > 0 && (
                  <button
                    type="button"
                    data-testid="toggle-include-offline-jobs"
                    aria-pressed={includeOfflineJobs}
                    onClick={() => setIncludeOfflineJobs((v) => !v)}
                    className={`er-btn er-btn-sm er-offline-toggle-btn ${includeOfflineJobs ? 'er-btn-ai-soft is-active' : 'er-btn-outline'}`}
                    title="展开或收起已下架岗位的历史候选人（全文搜索时默认自动穿透）"
                  >
                    <span
                      className={`er-offline-toggle-dot ${includeOfflineJobs ? 'is-active' : ''}`}
                      aria-hidden="true"
                    />
                    <span>含已下架</span>
                  </button>
                )}

                {/* Compact Capture Batch Timeline Scope Switcher */}
                <select
                  data-testid="round-scope-filter"
                  aria-label="按抓取批次筛选"
                  value={effectiveBatchScope}
                  onChange={(e) => handleBatchScopeChange(e.target.value)}
                  className="er-select-pill er-select-pill-compact"
                >
                  <option value="all">
                    全部批次 ({effectiveBatches.length}批·{totalUniqueCandidateCount}人)
                  </option>
                  {(() => {
                    const seenBatchOptionKeys = new Set<string>()
                    return effectiveBatches.map((batch, batchIdx) => {
                      const optKey = seenBatchOptionKeys.has(batch.batchId)
                        ? `${batch.batchId}__${batch.batchNumber}_${batchIdx}`
                        : batch.batchId
                      seenBatchOptionKeys.add(optKey)
                      return (
                        <option key={optKey} value={batch.batchId}>
                          {formatBatchOptionLabel(
                            batch,
                            undefined,
                            configuredAccounts,
                            isPlatformMultiAccount(batch.platform)
                          )}
                        </option>
                      )
                    })
                  })()}
                </select>
              </>
            )}
          </div>

          <div className="er-topbar-right">
            {/* Batch Push CTA (only visible when valid verified-attachment candidates are checked) */}
            {selectionSummary.validSelectedUids.length > 0 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="batch-push-btn"
                  onClick={() => onOpenPushPreview()}
                  title={
                    selectionSummary.hiddenSelectedCount > 0
                      ? `已选 ${selectionSummary.validSelectedUids.length} 人（含 ${selectionSummary.hiddenSelectedCount} 人在当前筛选外）`
                      : `批量推送 ${selectionSummary.validSelectedUids.length} 位已核验原件候选人至知遇`
                  }
                  className="er-btn er-btn-primary"
                >
                  <Send className="h-3 w-3" />
                  <span className="tabular-nums">
                    推知遇 ({selectionSummary.validSelectedUids.length})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={onClearSelection}
                  className="er-btn er-btn-ghost"
                  title="清空已勾选候选人"
                >
                  清空
                </button>
              </div>
            )}

            {/* Single Unified Master Prompt / Diff Calibration CTA */}
            {showCalibrationTopActions ? (
              <>
                {onOpenCalibrationDiff && (
                  <button
                    type="button"
                    data-testid="strip-open-diff-btn"
                    onClick={() =>
                      calMetrics.calibratedCount > 0
                        ? onOpenCalibrationDiff(focusJobTitle, focusTargetRef)
                        : openJobPromptsForTarget(
                            focusJobTitle,
                            focusPromptPlatformArg,
                            focusPromptAccountArg,
                            focusTargetRef
                          )
                    }
                    title={
                      calMetrics.mismatchCount > 0
                        ? `已有 ${calMetrics.mismatchCount} 条不合适/捞回纠偏样本，点击立即优化主 JD 画像 (快捷键 P)`
                        : '打开 JD 主画像与纠偏 Diff 修订面板 (快捷键 P)'
                    }
                    className={`er-btn er-btn-primary ${calMetrics.mismatchCount > 0 ? 'er-btn-has-mismatch' : ''}`}
                  >
                    <GitCompare className="h-3.5 w-3.5" />
                    <span>
                      优化画像{calMetrics.calibratedCount > 0 ? ` (${calMetrics.calibratedCount})` : ''}
                    </span>
                    {calMetrics.mismatchCount > 0 && (
                      <span
                        data-testid="topbar-mismatch-badge"
                        className="er-mismatch-pill tabular-nums"
                      >
                        {calMetrics.mismatchCount}条纠偏
                      </span>
                    )}
                  </button>
                )}
                {onHandoffToBot && (
                  <button
                    type="button"
                    data-testid="strip-handoff-bot-btn"
                    onClick={() => onHandoffToBot(focusJobTitle, matchedPromptRecord)}
                    title="将当前岗位标记为已定稿，并自动切回 @zp 聊天框预填常态寻聘指令"
                    className="er-btn er-btn-outline"
                  >
                    <Bot className="h-3.5 w-3.5 text-accent-ai" />
                    <span>定稿移交 @zp</span>
                  </button>
                )}
              </>
            ) : (
              (onOpenJobPrompts || onOpenJobPromptForJob) && (
                <button
                  type="button"
                  data-testid="open-job-prompts-btn"
                  onClick={() =>
                    openJobPromptsForTarget(
                      activeCandidate?.jobTitle ?? selectedJobFilterTitle ?? null,
                      focusPromptPlatformArg,
                      focusPromptAccountArg,
                      focusTargetRef
                    )
                  }
                  title="编辑岗位筛选提示词 (快捷键 P)"
                  className="er-btn er-btn-outline"
                >
                  <Sparkles className="h-3.5 w-3.5 text-accent-ai" />
                  <span>
                    岗位提示词{configuredPromptCount > 0 ? ` (${configuredPromptCount})` : ''}
                  </span>
                  <span className="er-kbd">P</span>
                </button>
              )
            )}

            {/* Shell Theme Toggle (Dark / Light — paper surface tone is toggled in the doc bar) */}
            <button
              type="button"
              data-testid="desk-theme-toggle"
              onClick={toggleShellTheme}
              title={`切换外观主题（当前：${shellThemeLabel(themeMode)}，点击切换${themeMode === 'light' ? '深色' : '浅色'}外观）`}
              aria-label={`切换外观主题（当前：${shellThemeLabel(themeMode)}）`}
              className="er-btn er-btn-ghost"
            >
              {themeMode === 'light' ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
              <span className="text-[11px]">{shellThemeLabel(themeMode)}</span>
            </button>

            {/* Sync / Refresh */}
            {onSyncTalentPool && (
              <button
                type="button"
                disabled={syncing}
                onClick={onSyncTalentPool}
                title="零网络同步本地账本 100% 原始简历并刷新审阅台"
                className="er-btn er-btn-ghost er-btn-icon"
                aria-label="同步刷新"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
              </button>
            )}

            {/* Diagnostics Trigger */}
            {onToggleDiag && (
              <button
                type="button"
                onClick={onToggleDiag}
                title="查看本机运行环境与通道诊断"
                className="er-btn er-btn-ghost"
              >
                <span
                  className={`er-diag-dot ${diagnostics && !diagnostics.allPassed ? 'is-warn' : ''}`}
                />
                <span className="tabular-nums text-[11.5px]">
                  {passedDiagCount}/{totalDiagCount}
                </span>
              </button>
            )}

            {headerAction}
          </div>
        </header>

        {/* Demo Mode Subtle Strip */}
        {isDemo && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-accent-ai-border bg-accent-ai-soft px-3.5 py-1 text-[11.5px] text-accent-ai">
            <span>
              当前为本地演练样例数据（仅内存态，绝不向生产知遇发起真实推送），用于验证阅卷、原件门禁与退出码 4 只读对账。
            </span>
            {onExitDemoMode && (
              <button
                type="button"
                onClick={onExitDemoMode}
                className="er-btn er-btn-sm er-btn-outline shrink-0"
              >
                退出演练
              </button>
            )}
          </div>
        )}

        {/* Non-blocking Sync Feedback Bar */}
        {syncMessage && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-accent-ai-soft/60 px-3.5 py-1 text-[11.5px] text-text-primary">
            <span>{syncMessage}</span>
            {onDismissSyncMessage && (
              <button
                type="button"
                onClick={onDismissSyncMessage}
                className="text-[11px] text-text-secondary underline hover:text-text-primary"
              >
                关闭
              </button>
            )}
          </div>
        )}

        {/* Compact (~38px) Job-Level Zhiyu Screening Conversion Strip */}
        {(() => {
          const rawServerSummary = normFocusJob
            ? zhiyuJobSummaries.find((s) => s.normJobTitle === normFocusJob) ?? null
            : null
          const stripPlatform =
            filters.platform !== 'all' && isSinglePlatformId(filters.platform)
              ? filters.platform
              : focusTargetRef.platform && isSinglePlatformId(focusTargetRef.platform)
                ? focusTargetRef.platform
                : null
          const stripAccountId =
            filterExplicitAccountId ??
            parsedSelectedJob?.accountId ??
            focusTargetRef.accountId ??
            null
          const effectiveSummary = scopeJobZhiyuConversionSummary(rawServerSummary, {
            jobTitle: normFocusJob ? focusJobTitle : null,
            platform: stripPlatform,
            accountId: stripAccountId,
            jobKey: focusTargetRef.jobKey,
            candidates: scopedUniqueCandidates
          })
          return (
            <ZhiyuAccuracyStrip
              jobTitle={normFocusJob ? focusJobTitle : null}
              summary={effectiveSummary}
              lastSyncAt={zhiyuLastSyncAt}
              syncing={zhiyuSyncing}
              degradedError={zhiyuDegradedError}
              onSyncNow={
                onSyncZhiyuResults
                  ? () => onSyncZhiyuResults({ jobTitle: normFocusJob ? focusJobTitle : null })
                  : undefined
              }
              onOpenZhiyuAuth={onOpenZhiyuAuth}
              onOptimizeWithBusinessRejects={
                onOpenBusinessFeedbackDiff
                  ? () => onOpenBusinessFeedbackDiff(focusJobTitle, focusTargetRef)
                  : undefined
              }
            />
          )
        })()}

        {/* Collapsible 4-Item Diagnostics Panel */}
        {diagOpen && (
          <div className="shrink-0 border-b border-border-default bg-bg-subtle px-4 py-2.5">
            <div className="mb-2 flex items-center justify-between text-[11px] text-text-muted">
              <span className="inline-flex items-center gap-1.5 font-semibold tracking-wide uppercase">
                <Activity className="h-3.5 w-3.5 text-accent-ai" />
                <span>4 项本机运行环境诊断（Node 24 / 协议 CLI / 知遇授权 / 渠道会话）</span>
              </span>
              <div className="flex items-center gap-2">
                {onRefreshDiag && (
                  <button
                    type="button"
                    disabled={diagLoading}
                    onClick={onRefreshDiag}
                    className="er-btn er-btn-sm er-btn-outline"
                  >
                    <RefreshCw className={`h-3 w-3 ${diagLoading ? 'animate-spin' : ''}`} />
                    <span>重新检查</span>
                  </button>
                )}
                {onToggleDiag && (
                  <button
                    type="button"
                    onClick={onToggleDiag}
                    aria-label="关闭诊断面板"
                    className="er-btn er-btn-sm er-btn-ghost"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {(diagnostics?.items ?? []).map((item) => (
                <div
                  key={item.id}
                  className="flex items-start gap-2 rounded-md border border-border-subtle bg-bg-canvas p-2 text-[11.5px]"
                >
                  {item.status === 'pass' ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-success" />
                  ) : item.status === 'warn' ? (
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-warning" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-danger" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-text-primary">{item.label}</div>
                    <div className="text-text-secondary">{item.summary}</div>
                    {item.remediation && (
                      <div className="mt-0.5 text-[10.5px] text-text-muted">{item.remediation}</div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Non-blocking refresh failure banner when existing candidates are already loaded */}
        {effectiveBatches.length > 0 && loadError && !loading && (
          <div
            role="alert"
            data-testid="workbench-refresh-error-banner"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-status-danger-border bg-status-danger-bg px-4 py-2 text-[12px] text-status-danger"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">刷新审阅台数据失败：{loadError}</span>
            </span>
            {onRetryLoad && (
              <button
                type="button"
                data-testid="workbench-retry-refresh-btn"
                onClick={onRetryLoad}
                className="er-btn er-btn-sm er-btn-outline shrink-0"
              >
                <RefreshCw className="h-3 w-3" />
                <span>重新加载</span>
              </button>
            )}
          </div>
        )}

        {/* =================================================================
            2. Empty State / Load Error State OR Master-Detail Editorial Reading Desk
            ================================================================= */}
        {effectiveBatches.length === 0 ? (
          <div className="er-empty-stage">
            {!loading && loadError ? (
              <div className="er-empty-card" role="alert" data-testid="workbench-load-error">
                <div
                  className="er-empty-icon"
                  style={{
                    color: 'var(--status-danger, #ef4444)',
                    borderColor: 'var(--status-danger-border, rgba(239, 68, 68, 0.35))',
                    background: 'var(--status-danger-bg, rgba(239, 68, 68, 0.1))'
                  }}
                >
                  <AlertCircle className="h-5 w-5" />
                </div>
                <h2 className="mb-2 text-[16px] font-semibold text-text-primary">
                  加载招聘审阅台数据失败
                </h2>
                <p
                  className="mb-4 text-[12.5px] leading-relaxed text-text-secondary"
                  data-testid="workbench-load-error-message"
                >
                  {loadError}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {onRetryLoad && (
                    <button
                      type="button"
                      data-testid="workbench-retry-load-btn"
                      onClick={onRetryLoad}
                      className="er-btn er-btn-primary"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>重新加载数据</span>
                    </button>
                  )}
                  {onToggleDiag && (
                    <button
                      type="button"
                      data-testid="workbench-error-diag-btn"
                      onClick={onToggleDiag}
                      className="er-btn er-btn-outline"
                    >
                      <Activity className="h-3.5 w-3.5" />
                      <span>查看系统诊断</span>
                    </button>
                  )}
                  {onLoadDemoRound && (
                    <button
                      type="button"
                      onClick={onLoadDemoRound}
                      className="er-btn er-btn-outline"
                    >
                      <span>加载本地演示轮次</span>
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="er-empty-card">
                <div className="er-empty-icon">
                  {loading ? (
                    <Loader2 className="h-5 w-5 animate-spin" />
                  ) : (
                    <Sparkles className="h-5 w-5" />
                  )}
                </div>
                <h2 className="mb-2 text-[16px] font-semibold text-text-primary">
                  {loading ? '正在加载招聘审阅台数据…' : '当前私有工作区暂无已评审候选人'}
                </h2>
                <p className="text-[12.5px] leading-relaxed text-text-secondary">
                  AI 寻聘助手在 DeepSeek Harness 主对话区完成跨平台读简历与初筛后，
                  所有候选人及 100% 原始简历留痕将汇聚于此，点击即可直接进入纸面阅卷。
                </p>
                <div className="er-starter-grid">
                  <button
                    type="button"
                    onClick={onStartQuickSourcing}
                    className="er-starter-btn"
                  >
                    <strong className="mb-0.5 block text-[12.5px] font-semibold text-text-primary">
                      前往 AI 对话区发起寻聘
                    </strong>
                    <span className="block text-[11.5px] leading-snug text-text-muted">
                      在主对话中指定岗位与平台，自动读简历全文并初筛打分
                    </span>
                  </button>
                  {(onOpenJobPrompts || onOpenJobPromptForJob) && (
                    <button
                      type="button"
                      onClick={() => openJobPromptsForTarget(null, fallbackPlatform)}
                      className="er-starter-btn"
                    >
                      <strong className="mb-0.5 block text-[12.5px] font-semibold text-text-primary">
                        先配置岗位筛选提示词
                      </strong>
                      <span className="block text-[11.5px] leading-snug text-text-muted">
                        同步四平台在招职位，用 AI 帮写或润色精准评分口径
                      </span>
                    </button>
                  )}
                  {onSyncTalentPool && (
                    <button
                      type="button"
                      onClick={onSyncTalentPool}
                      className="er-starter-btn"
                    >
                      <strong className="mb-0.5 block text-[12.5px] font-semibold text-text-primary">
                        同步本地账本原始简历
                      </strong>
                      <span className="block text-[11.5px] leading-snug text-text-muted">
                        零网络扫描本地留痕目录，立即汇总已有历史候选人
                      </span>
                    </button>
                  )}
                  {onLoadDemoRound && (
                    <button
                      type="button"
                      onClick={onLoadDemoRound}
                      className="er-starter-btn"
                    >
                      <strong className="mb-0.5 block text-[12.5px] font-semibold text-text-primary">
                        加载本地演示轮次（演练）
                      </strong>
                      <span className="block text-[11.5px] leading-snug text-text-muted">
                        预览 PDF 原件、在线简历纸面排版与策略 2 门禁交互
                      </span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="er-workspace">
            {/* Backdrop for narrow slide-over rail */}
            <div
              className={`er-rail-backdrop ${railDrawerOpen ? 'is-open' : ''}`}
              onClick={() => setRailDrawerOpen(false)}
              aria-hidden="true"
            />

            {/* ===============================================================
                Left Minimalist Candidate Rail (320px >=1280, 284px 1040-1279, drawer <=1039)
                =============================================================== */}
            <aside
              className={`er-rail ${railDrawerOpen ? 'is-open' : ''}`}
              aria-label="候选人筛选与名单"
            >
              <div className="er-rail-controls">
                {/* Row 1: Search Input (/ or ⌘K) + Single Compact Original Attachment Toggle */}
                <div className="er-search-row flex items-center gap-1.5" data-testid="search-and-att-row">
                  <div className="er-search-box flex-1 min-w-0">
                    <Search className="er-search-icon h-3.5 w-3.5" />
                    <input
                      ref={searchInputRef}
                      type="text"
                      value={filters.searchQuery}
                      onChange={(e) => {
                        const next = e.target.value
                        setFilters((f) => ({ ...f, searchQuery: next }))
                        onSearchQueryChange?.(next)
                      }}
                      placeholder="搜姓名、公司、技能或简历原文…"
                      aria-label="搜索候选人"
                      className="er-search-input"
                    />
                    {filters.searchQuery ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFilters((f) => ({ ...f, searchQuery: '' }))
                          onSearchQueryChange?.('')
                        }}
                        title="清空搜索"
                        aria-label="清空搜索"
                        className="er-search-clear"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    ) : (
                      <span className="er-kbd er-search-hint">/</span>
                    )}
                  </div>

                  <button
                    type="button"
                    data-testid="att-filter-has"
                    aria-pressed={
                      filters.attachmentFilter === 'has_attachment' || filters.onlyWithAttachment
                    }
                    onClick={() => setFilters(toggleOriginalAttachmentFilter)}
                    title="仅显示已核验本人附件原件的候选人"
                    className={`er-att-toggle shrink-0 whitespace-nowrap ${filters.attachmentFilter === 'has_attachment' || filters.onlyWithAttachment ? 'is-active' : ''}`}
                  >
                    <Paperclip className="h-3 w-3 shrink-0" />
                    <span>有原件</span>
                  </button>
                </div>

                {/* Row 2: Platform Light Segmented Strip */}
                <div className="er-platform-strip" role="group" aria-label="按渠道筛选">
                  {visiblePlatformFilterOptions.map(([pid, label]) => (
                    <button
                      key={pid}
                      type="button"
                      onClick={() => setFilters((f) => ({ ...f, platform: pid, accountId: 'all' }))}
                      className={`er-seg-btn whitespace-nowrap shrink-0 ${filters.platform === pid ? 'is-active' : ''}`}
                    >
                      <span>{label}</span>
                      {pid !== 'all' && isPlatformMultiAccount(pid) && (
                        <span
                          className="er-seg-multi-dot"
                          title={`${label}已配置多账号`}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  ))}
                </div>

                {/* Secondary Account Filter Strip (Config-driven: visible on BOTH 'all' and single-platform views when multi-account; 0px hidden when single-account) */}
                {workbenchAccountOptions.length > 0 && (
                  <div
                    className="er-account-filter-row"
                    role="group"
                    aria-label="按账号筛选候选人"
                    data-testid="review-account-filter"
                  >
                    <span className="er-source-filter-label whitespace-nowrap shrink-0">账号</span>
                    <button
                      type="button"
                      data-testid="review-account-filter-all"
                      onClick={() => setFilters((f) => ({ ...f, accountId: 'all' }))}
                      className={`er-acc-pill ${(filters.accountId ?? 'all') === 'all' ? 'is-active' : ''}`}
                    >
                      <span>全部</span>
                    </button>
                    {workbenchAccountOptions.map((acc) => {
                      const inAllView = filters.platform === 'all'
                      const isActivePill =
                        filters.accountId === acc.slotKey ||
                        (filters.platform === acc.platform && filters.accountId === acc.accountId)
                      const dotRoleClass = acc.isLoggedOut
                        ? 'is-unlogged'
                        : acc.isDefault
                          ? `is-primary plat-${acc.platform}`
                          : `is-secondary plat-${acc.platform}`
                      return (
                        <button
                          key={acc.slotKey}
                          type="button"
                          data-testid={`review-account-filter-${inAllView ? acc.slotKey : acc.accountId}`}
                          data-account-slot-key={acc.slotKey}
                          onClick={() =>
                            setFilters((f) => ({
                              ...f,
                              platform: acc.platform,
                              accountId: acc.accountId
                            }))
                          }
                          title={`${acc.fullLabel}${acc.isLoggedOut ? '（未登录）' : `（${acc.count} 人）`}`}
                          className={`er-acc-pill ${!acc.isDefault ? 'is-secondary' : ''} ${acc.isLoggedOut ? 'is-unlogged' : ''} ${isActivePill ? 'is-active' : ''}`}
                        >
                          <span className={`er-acc-pill-dot ${dotRoleClass}`} aria-hidden="true" />
                          <span>{inAllView ? acc.fullLabel : acc.displayName}</span>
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

                {/* Row 3: Compact Sourcing Channel Filter Row (推荐池 / 搜索 / 主动沟通) */}
                <div
                  className="er-source-filter-row"
                  role="group"
                  aria-label="按候选人来源筛选"
                  data-testid="source-channel-filter"
                >
                  <span className="er-source-filter-label whitespace-nowrap shrink-0">来源</span>
                  {(
                    [
                      ['all', '全部'],
                      ['recommend', '推荐池'],
                      ['search', '搜索'],
                      ['im', '主动沟通']
                    ] as const
                  ).map(([srcKey, label]) => (
                    <button
                      key={srcKey}
                      type="button"
                      data-testid={`source-filter-${srcKey}`}
                      onClick={() => setFilters((f) => ({ ...f, sourcingChannel: srcKey }))}
                      className={`er-source-filter-btn whitespace-nowrap shrink-0 ${(filters.sourcingChannel ?? 'all') === srcKey ? 'is-active' : ''}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Compact Human Judgment Filter Row (人工：全部 | 认同 | 不合适 | 未审) */}
                <div
                  className="er-source-filter-row"
                  role="group"
                  aria-label="按人工筛选"
                  data-testid="human-filter-row"
                >
                  <span className="er-source-filter-label whitespace-nowrap shrink-0">人工</span>
                  {(
                    [
                      ['all', '全部', humanFilterCounts.all],
                      ['suitable', '认同', humanFilterCounts.suitable],
                      ['unsuitable', '不合适', humanFilterCounts.unsuitable],
                      ['unreviewed', '未审', humanFilterCounts.unreviewed]
                    ] as const
                  ).map(([hKey, label, count]) => (
                    <button
                      key={hKey}
                      type="button"
                      data-testid={`human-filter-${hKey}`}
                      onClick={() => setFilters((f) => ({ ...f, humanFilter: hKey }))}
                      className={`er-source-filter-btn whitespace-nowrap shrink-0 ${(filters.humanFilter ?? 'all') === hKey ? 'is-active' : ''}`}
                    >
                      {label}
                      {hKey !== 'all' && count > 0 ? ` ${count}` : ''}
                    </button>
                  ))}
                </div>

                {/* Compact Zhiyu Screening Result Quick Filter Row */}
                {hasAnyZhiyuCandidates && (
                  <div
                    className="er-source-filter-row"
                    role="group"
                    aria-label="按知遇业务筛选结论筛选"
                    data-testid="zhiyu-filter-row"
                  >
                    <span className="er-source-filter-label whitespace-nowrap shrink-0">知遇</span>
                    {(
                      [
                        ['all', '全部', zhiyuFilterCounts.all],
                        ['interview', '约面', zhiyuFilterCounts.interview],
                        ['reject', '不合适', zhiyuFilterCounts.reject],
                        ['hold', '待定', zhiyuFilterCounts.hold],
                        ['pending', '待筛', zhiyuFilterCounts.pending]
                      ] as ReadonlyArray<readonly ['all' | ZhiyuScreeningStatus, string, number]>
                    ).map(([zKey, label, count]) => (
                      <button
                        key={zKey}
                        type="button"
                        data-testid={`zhiyu-filter-${zKey}`}
                        onClick={() => setFilters((f) => ({ ...f, zhiyuStatusFilter: zKey }))}
                        className={`er-source-filter-btn whitespace-nowrap shrink-0 ${(filters.zhiyuStatusFilter ?? 'all') === zKey ? 'is-active' : ''}`}
                      >
                        {label}
                        {zKey !== 'all' && count > 0 ? ` ${count}` : ''}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Rail Meta Row */}
              <div className="er-rail-meta">
                <span
                  className="tabular-nums"
                  title={
                    filteredEntries.length !== filteredUniqueCandidates.length
                      ? `当前共 ${filteredBatches.length} 批 · ${filteredUniqueCandidates.length} 位去重候选人（含跨批重复共 ${filteredEntries.length} 条记录）`
                      : `当前共 ${filteredBatches.length} 批 · ${filteredUniqueCandidates.length} 位候选人`
                  }
                >
                  {filteredBatches.length} 批 · {filteredUniqueCandidates.length} 人
                </span>
                <div className="flex items-center gap-2">
                  {hasActiveFilters && (
                    <button
                      type="button"
                      onClick={resetAllFilters}
                      className="text-[11px] text-accent-ai hover:underline"
                    >
                      重置
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRailDrawerOpen(false)}
                    className="er-btn er-btn-sm er-btn-ghost er-rail-close-btn"
                    aria-label="收起名单返回阅读"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* Show jump indicator ONLY when primaryRunningBatch isn't already at top of filteredBatches (e.g. hidden by 📎 有原件 / 未审 / 来源 / search / batchScope) — avoids duplicate blue boxes */}
              {primaryRunningBatch &&
                filteredBatches[0]?.batchId !== primaryRunningBatch.batchId && (
                <button
                  type="button"
                  data-testid="rail-running-batch-pill"
                  className="er-live-running-bar"
                  onClick={() => {
                    const isHiddenInFiltered = !filteredBatches.some(
                      (b) => b.batchId === primaryRunningBatch.batchId
                    )
                    if (isHiddenInFiltered) {
                      setFilters((prev) => clearNarrowingFiltersForRunningBatch(prev))
                      if (filters.searchQuery.trim()) {
                        onSearchQueryChange?.('')
                      }
                      if (effectiveBatchScope !== 'all') {
                        handleBatchScopeChange('all')
                      }
                    } else if (
                      effectiveBatchScope !== 'all' &&
                      effectiveBatchScope !== primaryRunningBatch.batchId
                    ) {
                      handleBatchScopeChange('all')
                    }
                    setBatchExpandOverrides((prev) => ({
                      ...prev,
                      [primaryRunningBatch.batchId]: true
                    }))
                    window.requestAnimationFrame(() => {
                      const el = railListRef.current?.querySelector<HTMLElement>(
                        `[data-batch-id="${CSS.escape(primaryRunningBatch.batchId)}"]`
                      )
                      el?.scrollIntoView({
                        block: 'start',
                        behavior: prefersReducedMotion() ? 'auto' : 'smooth'
                      })
                    })
                  }}
                  title={`当前第 ${primaryRunningBatch.batchNumber} 批正在运行（${platformShortLabel(primaryRunningBatch.platform)} · ${primaryRunningBatch.activityLabel || '正在抓取简历'}${extraRunningBatchCount > 0 ? `，另有 ${extraRunningBatchCount} 个进行中批次` : ''}），点击跳转并展开`}
                >
                  <Loader2 className="er-batch-spinner h-3 w-3 animate-spin" />
                  <span className="er-live-running-label">
                    {platformShortLabel(primaryRunningBatch.platform)} ·{' '}
                    {primaryRunningBatch.activityLabel || '正在抓取简历'} · #
                    {primaryRunningBatch.batchNumber}
                    {extraRunningBatchCount > 0 ? ` (+${extraRunningBatchCount})` : ''}
                  </span>
                  <span className="er-live-running-count tabular-nums">
                    已抓 {primaryRunningBatch.candidates.length} 人
                  </span>
                </button>
              )}

              {/* Timeline-Grouped Collapsible Batch Candidate Stream */}
              <div
                ref={railListRef}
                className={`er-candidate-list ${selectionSummary.validSelectedUids.length > 0 ? 'is-batch-active' : ''}`}
                role="listbox"
                aria-label="按抓取批次分组的候选人列表"
              >
                {primaryDisplayBatches.length === 0 && collapsedOfflineBatches.length === 0 ? (
                  selectedAccountOption ? (
                    <div
                      data-testid={
                        selectedAccountOption.isLoggedOut
                          ? 'account-empty-logged-out'
                          : 'account-empty-zero-candidates'
                      }
                      className={`er-acc-empty-card ${selectedAccountOption.isLoggedOut ? 'is-warning' : ''}`}
                    >
                      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-text-primary">
                        {selectedAccountOption.isLoggedOut && (
                          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-status-warning" />
                        )}
                        <span>
                          {selectedAccountOption.isLoggedOut
                            ? `${selectedAccountOption.fullLabel} 尚未登录`
                            : `${selectedAccountOption.fullLabel} 当前暂无抓取候选人`}
                        </span>
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-text-secondary">
                        {selectedAccountOption.isLoggedOut
                          ? `请在桌面端左侧 ${platformShortLabel(selectedAccountOption.platform)} 平台页签切换至「${selectedAccountOption.displayName}」扫码登录后，再同步在招岗位或抓取简历。`
                          : '该账号槽位已就绪，可先同步在招岗位或发起寻聘抓取。'}
                      </p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {selectedAccountOption.isLoggedOut ? (
                          onFocusChannelSlot && (
                            <button
                              type="button"
                              data-testid="empty-go-scan-login-btn"
                              onClick={() =>
                                onFocusChannelSlot(
                                  selectedAccountOption.platform,
                                  selectedAccountOption.accountId
                                )
                              }
                              className="er-btn er-btn-sm er-btn-primary"
                            >
                              前往 {selectedAccountOption.fullLabel} 扫码
                            </button>
                          )
                        ) : (
                          onOpenJobPrompts && (
                            <button
                              type="button"
                              data-testid="empty-sync-account-jobs-btn"
                              onClick={() =>
                                onOpenJobPrompts(
                                  null,
                                  selectedAccountOption.platform,
                                  selectedAccountOption.accountId
                                )
                              }
                              className="er-btn er-btn-sm er-btn-primary"
                            >
                              同步 {selectedAccountOption.fullLabel} 在招岗
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          data-testid="empty-reset-account-btn"
                          onClick={() => setFilters((f) => ({ ...f, accountId: 'all' }))}
                          className="er-btn er-btn-sm er-btn-outline"
                        >
                          返回全部账号
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="px-4 py-10 text-center text-[12px] leading-relaxed text-text-muted">
                      <div>当前筛选条件下暂无匹配候选人</div>
                      <button
                        type="button"
                        onClick={resetAllFilters}
                        className="er-btn er-btn-outline mt-3"
                      >
                        重置全部筛选
                      </button>
                    </div>
                  )
                ) : (
                  (() => {
                    const seenBatchRenderKeys = new Set<string>()
                    const renderBatchGroup = (
                      batch: CaptureBatchView,
                      batchIdx: number,
                      isOfflineBucketItem = false
                    ) => {
                      const batchRenderKey = seenBatchRenderKeys.has(batch.batchId)
                        ? `${batch.batchId}__${batch.batchNumber}_${batchIdx}`
                        : batch.batchId
                      seenBatchRenderKeys.add(batchRenderKey)
                      const expanded = isOfflineBucketItem ? true : isBatchExpanded(batch.batchId)
                      const isRunning = isRunningBatch(batch)
                      const runningLabel = batch.activityLabel?.trim() || '正在抓取简历'
                      const batchTimeLabel = formatBatchRelativeTime(
                        batch.updatedAt || batch.createdAt
                      )
                      const compactBatchTimeLabel = batchTimeLabel.startsWith('今天 ')
                        ? batchTimeLabel.slice(3)
                        : batchTimeLabel
                      const batchJobLabel = batch.jobTitle?.trim() || '在线简历抓取'
                      const isScopedToThisBatch = effectiveBatchScope === batch.batchId

                      return (
                        <section
                          key={batchRenderKey}
                          className={`er-batch-group ${expanded ? 'is-expanded' : 'is-collapsed'} ${isRunning ? 'is-running' : ''}`}
                        data-batch-id={batch.batchId}
                        data-batch-status={isRunning ? 'running' : 'completed'}
                        data-testid={`batch-group-${batch.batchNumber}`}
                      >
                        <div className={`er-batch-group-header ${isRunning ? 'is-running' : ''} ${isScopedToThisBatch ? 'is-scoped' : ''}`}>
                          <button
                            type="button"
                            className="er-batch-header-toggle"
                            aria-expanded={expanded}
                            onClick={() => toggleBatchExpanded(batch.batchId)}
                            title={
                              isRunning
                                ? `第 ${batch.batchNumber} 批 · ${runningLabel} · ${platformShortLabel(batch.platform)} · ${batchJobLabel} (已抓 ${batch.candidates.length} 人)`
                                : `第 ${batch.batchNumber} 批 · ${batchTimeLabel || '历史留痕'} · ${platformShortLabel(batch.platform)} · ${batchJobLabel} (${batch.candidates.length}人)`
                            }
                          >
                            <span className="er-batch-chevron" aria-hidden="true">
                              {expanded ? (
                                <ChevronDown className="h-3.5 w-3.5" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5" />
                              )}
                            </span>
                            <span className="er-batch-num tabular-nums">#{batch.batchNumber}</span>
                            {isRunning ? (
                              <span
                                className="er-batch-running-pill min-w-0"
                                data-testid={`batch-running-badge-${batch.batchNumber}`}
                              >
                                <Loader2 className="er-batch-spinner h-3 w-3 shrink-0 animate-spin" />
                                <span className="er-batch-running-label min-w-0 truncate">
                                  {runningLabel}
                                </span>
                              </span>
                            ) : (
                              <>
                                {batch.isLatest && <span className="er-batch-latest">最新</span>}
                                {compactBatchTimeLabel && (
                                  <span className="er-batch-time tabular-nums">
                                    {compactBatchTimeLabel}
                                  </span>
                                )}
                              </>
                            )}
                            {(filters.platform === 'all' || isPlatformMultiAccount(batch.platform)) && (
                              isPlatformMultiAccount(batch.platform) ? (
                                <AccountAttributionBadge
                                  platform={batch.platform}
                                  accountId={batch.accountId}
                                  accountLabel={batch.accountLabel}
                                  accountName={batch.accountName}
                                  accountDisplayName={batch.accountDisplayName}
                                  configuredAccounts={configuredAccounts}
                                  multiAccount
                                  size="xs"
                                  testId={`batch-header-account-badge-${batch.batchNumber}`}
                                />
                              ) : (
                                <span className="er-batch-platform">
                                  {platformShortLabel(batch.platform)}
                                </span>
                              )
                            )}
                            {!isRunning && <span className="er-batch-job">{batchJobLabel}</span>}
                            <span className="er-batch-count shrink-0 whitespace-nowrap tabular-nums">
                              {isRunning
                                ? `${batch.candidates.length}人`
                                : `(${batch.candidates.length})`}
                            </span>
                          </button>

                          <button
                            type="button"
                            className={`er-batch-scope-btn shrink-0 whitespace-nowrap ${isScopedToThisBatch ? 'is-scoped' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              handleBatchScopeChange(isScopedToThisBatch ? 'all' : batch.batchId)
                            }}
                            title={isScopedToThisBatch ? '返回查看全部抓取批次' : '只看此批候选人'}
                          >
                            {isScopedToThisBatch ? '返回全部' : '只看此批'}
                          </button>
                        </div>

                        {expanded && batch.candidates.length > 0 && (
                          <div className="er-batch-group-body">
                            {batch.candidates.map((c) => {
                              const candPlatform = c.platform ?? batch.platform ?? fallbackPlatform
                              const candAccountId = c.accountId ?? batch.accountId ?? null
                              const candSelectionKey = toCandidateAccountKey(
                                candPlatform,
                                c.uid,
                                candAccountId
                              )
                              const entryKey = toBatchEntryKey(batch.batchId, c.uid)
                              const isActive = activeEntryKey === entryKey
                              const canPush = canSelectCandidateForPush(c)
                              const isChecked =
                                canPush &&
                                (selectedUids.has(candSelectionKey) || selectedUids.has(c.uid))
                              const attKind = detectAttachmentFileKind(c)
                              const unrated = isUnratedCandidate(c)
                              const captureTimeLabel = formatCandidateCaptureTime(
                                c.capturedAt ?? c.originalResumeArchivedAt
                              )
                              const line2 =
                                [c.company, c.currentTitle, c.experienceYears, c.city]
                                  .filter(Boolean)
                                  .join(' · ') ||
                                c.education ||
                                c.summary

                              let docHint: ReactNode
                              const zyStatus = resolveCandidateZhiyuStatus(c)
                              if (c.pushState.status === 'unknown') {
                                docHint = (
                                  <span className="er-cand-doc-hint is-unknown">● 待对账</span>
                                )
                              } else if (c.zhiyuScreening) {
                                docHint = (
                                  <span
                                    className={`er-zy-pill is-${c.zhiyuScreening.aggregatedStatus}`}
                                    data-testid={`cand-zhiyu-badge-${c.zhiyuScreening.aggregatedStatus}`}
                                    title={
                                      c.zhiyuScreening.primaryReviewerName
                                        ? `${zhiyuStatusLabel(c.zhiyuScreening.aggregatedStatus)} · ${c.zhiyuScreening.primaryReviewerName}${c.zhiyuScreening.primaryNote ? `：${c.zhiyuScreening.primaryNote}` : ''}`
                                        : zhiyuStatusLabel(c.zhiyuScreening.aggregatedStatus)
                                    }
                                  >
                                    {zhiyuStatusLabel(c.zhiyuScreening.aggregatedStatus)}
                                  </span>
                                )
                              } else if (c.pushState.status === 'succeeded') {
                                docHint =
                                  c.pushState.pushMode === 'auto' ? (
                                    <span
                                      className="er-cand-doc-hint is-pushed"
                                      data-testid="cand-auto-pushed-badge"
                                      title={
                                        c.pushState.autoPushedAt
                                          ? `定稿岗位自动推知遇于 ${c.pushState.autoPushedAt}（${zhiyuStatusLabel(zyStatus ?? 'pending')}）`
                                          : '定稿岗位已自动推知遇（等待知遇业务筛选）'
                                      }
                                    >
                                      ✓ 已自动推知遇
                                    </span>
                                  ) : (
                                    <span
                                      className="er-zy-pill is-pending"
                                      data-testid="cand-zhiyu-badge-pending"
                                      title="已推送知遇，等待业务面试官筛选"
                                    >
                                      知遇·待筛
                                    </span>
                                  )
                              } else if (
                                c.pushState.status === 'failed' &&
                                c.pushState.pushMode === 'auto'
                              ) {
                                docHint = (
                                  <span
                                    className="er-cand-doc-hint is-unknown"
                                    data-testid="cand-auto-push-failed-badge"
                                    title={
                                      c.pushState.autoPushError ||
                                      c.pushState.lastError ||
                                      '自动推知遇失败，点开可一键手动重试'
                                    }
                                  >
                                    ⚠ 自动推失败
                                  </span>
                                )
                              } else if (attKind === 'pdf') {
                                docHint = (
                                  <span className="er-cand-doc-hint is-pdf">
                                    <FileText className="h-3 w-3" />
                                    <span>PDF 原件</span>
                                  </span>
                                )
                              } else if (attKind === 'word') {
                                docHint = (
                                  <span className="er-cand-doc-hint is-pdf">
                                    <FileText className="h-3 w-3" />
                                    <span>Word 原件</span>
                                  </span>
                                )
                              } else if (attKind === 'image') {
                                docHint = (
                                  <span className="er-cand-doc-hint is-pdf">
                                    <FileText className="h-3 w-3" />
                                    <span>图片原件</span>
                                  </span>
                                )
                              } else if (attKind === 'other') {
                                docHint = (
                                  <span className="er-cand-doc-hint is-pdf">
                                    <Paperclip className="h-3 w-3" />
                                    <span>本人原件</span>
                                  </span>
                                )
                              } else {
                                docHint = (
                                  <span className="er-cand-doc-hint is-online">在线简历</span>
                                )
                              }

                              return (
                                <div
                                  key={entryKey}
                                  data-cand-uid={c.uid}
                                  data-cand-entry-key={entryKey}
                                  role="option"
                                  aria-selected={isActive}
                                  tabIndex={0}
                                  onClick={() => selectCandidateEntry(batch.batchId, c)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      selectCandidateEntry(batch.batchId, c)
                                    }
                                  }}
                                  className={`er-cand-item ${isActive ? 'is-selected' : ''}`}
                                >
                                  {/* Line 1: Checkbox + Name + Platform + Repeat Tag (if >1) + AI Score & Decision */}
                                  <div className="er-cand-line1">
                                    <div className="er-cand-id-group">
                                      {canPush && (
                                        <button
                                          type="button"
                                          aria-label={`勾选 ${c.name} 加入知遇推送`}
                                          aria-pressed={isChecked}
                                          title={getCandidateCheckboxTooltip(c)}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            onToggleSelect(
                                              isPlatformMultiAccount(candPlatform)
                                                ? candSelectionKey
                                                : c.uid,
                                              !isChecked
                                            )
                                          }}
                                          className={`er-cand-check ${isChecked ? 'is-checked' : ''}`}
                                        >
                                          {isChecked && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                                        </button>
                                      )}
                                      <span className="er-cand-name">{c.name}</span>
                                      {(filters.platform === 'all' ||
                                        isPlatformMultiAccount(candPlatform) ||
                                        hasMultiAccountCandidates ||
                                        Boolean(c.accountLabel) ||
                                        Boolean(c.accountId && c.accountId !== 'default')) && (
                                        <AccountAttributionBadge
                                          platform={candPlatform}
                                          accountId={candAccountId}
                                          accountLabel={c.accountLabel ?? batch.accountLabel}
                                          accountName={c.accountName ?? batch.accountName}
                                          accountDisplayName={
                                            c.accountDisplayName ?? batch.accountDisplayName
                                          }
                                          configuredAccounts={configuredAccounts}
                                          multiAccount={isPlatformMultiAccount(candPlatform)}
                                          size="xs"
                                          testId="cand-platform-account-badge"
                                        />
                                      )}
                                      {sourcingChannelLabel(c.sourcingChannel) && (
                                        <span
                                          data-testid="cand-source-pill"
                                          className={`er-source-pill is-${c.sourcingChannel}`}
                                          title={`候选人来源：${sourcingChannelLabel(c.sourcingChannel)}`}
                                        >
                                          {sourcingChannelLabel(c.sourcingChannel)}
                                        </span>
                                      )}
                                      {isOfflineJobTitle(c.jobTitle ?? batch.jobTitle) && (
                                        <span
                                          className="er-offline-hit-badge"
                                          data-testid="offline-job-hit-badge"
                                          title="该候选人所属岗位已下架"
                                        >
                                          已下架岗位
                                        </span>
                                      )}
                                      {(c.occurrenceCount ?? 1) > 1 && (
                                        <span
                                          className="er-cand-repeat-pill tabular-nums"
                                          title={`该候选人共出现在 ${c.occurrenceCount} 个批次中（当前为最新第 ${c.occurrenceIndex ?? 1} 次快照）`}
                                        >
                                          第{c.occurrenceIndex ?? 1}/{c.occurrenceCount}批
                                        </span>
                                      )}
                                      {c.crossPlatformDuplicates &&
                                        c.crossPlatformDuplicates.length > 0 &&
                                        (() => {
                                          const primaryDup = c.crossPlatformDuplicates[0]!
                                          const peerPlatLabel = platformShortLabel(primaryDup.platform)
                                          const peerPushed =
                                            primaryDup.pushStatus === 'succeeded' ||
                                            primaryDup.pushStatus === 'pushing' ||
                                            primaryDup.pushStatus === 'unknown'
                                          const matchLabels = formatCrossPlatformMatchByLabels(
                                            primaryDup.matchBy
                                          ).join('/')
                                          if (primaryDup.confidence === 'confirmed') {
                                            return (
                                              <span
                                                data-testid="cand-cross-dup-pill"
                                                data-confidence="confirmed"
                                                className="shrink-0 rounded border border-status-warning-border bg-status-warning-bg px-1 py-0.5 text-[9.5px] font-medium text-status-warning"
                                                title={`跨平台重复候选人：与${peerPlatLabel}命中${matchLabels}${peerPushed ? '（对方已推知遇）' : ''}`}
                                              >
                                                {peerPushed
                                                  ? `已在${peerPlatLabel}推知遇`
                                                  : `跨平台重复 · ${peerPlatLabel}`}
                                              </span>
                                            )
                                          }
                                          return (
                                            <span
                                              data-testid="cand-cross-dup-pill"
                                              data-confidence="name_only"
                                              className="shrink-0 rounded border border-border-default bg-bg-inset px-1 py-0.5 text-[9.5px] font-medium text-text-secondary"
                                              title={`跨平台同名提醒：与${peerPlatLabel}候选人同名（尚未核验联系方式，请人工确认）`}
                                            >
                                              同名提醒 · {peerPlatLabel}
                                            </span>
                                          )
                                        })()}
                                    </div>

                                    {unrated ? (
                                      isRunning ? (
                                        <div
                                          className="er-cand-score-wrap is-capturing"
                                          title="当前批次正在抓取与初筛中"
                                        >
                                          <span className="er-verdict-dot is-capturing" />
                                          <span className="er-cand-capturing-label">
                                            {batch.activityStage === 'saving_review'
                                              ? '初筛中'
                                              : '抓取中'}
                                          </span>
                                        </div>
                                      ) : (
                                        <div
                                          className="er-cand-score-wrap"
                                          title="尚未经 AI 评分（历史留痕）"
                                        >
                                          <span className="er-verdict-dot is-unrated" />
                                          <span className="er-cand-unrated-label">未评</span>
                                        </div>
                                      )
                                    ) : (
                                      <div
                                        className="er-cand-score-wrap"
                                        title={`AI 评分 ${c.score} · ${decisionLabel(c.decision)}`}
                                      >
                                        <span className={`er-verdict-dot is-${c.decision}`} />
                                        <span className="er-cand-score">{c.score}</span>
                                        <span className="er-cand-dec-text">
                                          {decisionShortLabel(c.decision)}
                                        </span>
                                      </div>
                                    )}
                                  </div>

                                  {/* Line 2: Company · Title · Experience/City */}
                                  <div className="er-cand-line2" title={line2}>
                                    {line2}
                                  </div>

                                  {/* Line 3: Job Title + Verdict + Subtle Capture Time + Doc Indicator (offline badge moved to line 1 to preserve readable job title) */}
                                  <div className="er-cand-line3">
                                    <span className="er-cand-job min-w-0 flex-1" title={c.jobTitle || '未归属岗位'}>
                                      {c.jobTitle || '未归属岗位'}
                                    </span>
                                    {c.humanVerdict && c.humanVerdict !== 'unreviewed' && (
                                      <span
                                        data-testid="cand-verdict-chip"
                                        className={`ml-1 shrink-0 rounded px-1 py-0.5 text-[9.5px] font-medium ${
                                          c.humanVerdict === 'aligned'
                                            ? 'bg-emerald-500/15 text-emerald-400'
                                            : c.humanVerdict === 'false_positive'
                                              ? 'bg-rose-500/15 text-rose-400'
                                              : 'bg-amber-500/15 text-amber-400'
                                        }`}
                                      >
                                        {humanVerdictLabel(c.humanVerdict)}
                                      </span>
                                    )}
                                    <span className="er-cand-line3-right">
                                      {captureTimeLabel && (
                                        <span className="er-cand-time tabular-nums">
                                          {captureTimeLabel}
                                        </span>
                                      )}
                                      {!isOfflineJobTitle(c.jobTitle ?? batch.jobTitle) && docHint}
                                    </span>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )}
                      </section>
                    )
                    }
                    return (
                      <>
                        {primaryDisplayBatches.map((batch, idx) =>
                          renderBatchGroup(batch, idx, false)
                        )}
                        {collapsedOfflineBatches.length > 0 && (
                          <div
                            className="er-offline-history-group"
                            data-testid="offline-history-bucket"
                          >
                            <button
                              type="button"
                              className="er-offline-history-toggle"
                              data-testid="offline-history-toggle"
                              aria-expanded={offlineHistoryExpanded}
                              onClick={() => setOfflineHistoryExpanded((v) => !v)}
                            >
                              <span className="inline-flex items-center gap-1.5">
                                {offlineHistoryExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                                <span>
                                  已下架岗位历史（{offlineHistoryStats.jobCount} 岗 ·{' '}
                                  {offlineHistoryStats.candidateCount} 人）
                                </span>
                              </span>
                              <span className="text-[10.5px] text-text-muted">
                                {offlineHistoryExpanded ? '收起' : '展开'}
                              </span>
                            </button>
                            {offlineHistoryExpanded && (
                              <div className="mt-1.5 space-y-1">
                                {collapsedOfflineBatches.map((batch, idx) =>
                                  renderBatchGroup(batch, idx, true)
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )
                  })()
                )}
              </div>
            </aside>

            {/* ===============================================================
                Right Resume-First Reading Stage (1fr, >= 70% width at >= 1280px)
                =============================================================== */}
            <main className="er-stage" aria-label="简历阅读主舞台">
              {!activeCandidate ? (
                <div className="er-desk-mat justify-center text-[13px] text-text-muted">
                  {primaryRunningBatch ? (
                    <div className="inline-flex items-center gap-2 text-text-secondary">
                      <Loader2 className="er-batch-spinner h-4 w-4 animate-spin" />
                      <span>
                        {primaryRunningBatch.activityLabel || '正在抓取简历'}
                        ，抓到的候选人简历将实时出现在左侧批次中…
                      </span>
                    </div>
                  ) : (
                    '请从左侧选择一位候选人开始阅读原始简历'
                  )}
                </div>
              ) : (
                <>
                  {/* 1. Candidate Identity & Primary Action Bar (~52px) */}
                  {/* 1. Unified Compact Candidate & AI Header (Single ~42px Row) */}
                  <div className="er-stage-header">
                    <div className="er-stage-identity">
                      <span className="er-stage-name">{activeCandidate.name}</span>
                      {(isPlatformMultiAccount(activePlatform) ||
                        hasMultiAccountCandidates ||
                        Boolean(activeCandidate.accountLabel) ||
                        Boolean(
                          activeCandidate.accountId && activeCandidate.accountId !== 'default'
                        )) && (
                        <AccountAttributionBadge
                          platform={activePlatform}
                          accountId={activeCandidate.accountId ?? activeBatch?.accountId}
                          accountLabel={activeCandidate.accountLabel ?? activeBatch?.accountLabel}
                          accountName={activeCandidate.accountName ?? activeBatch?.accountName}
                          accountDisplayName={
                            activeCandidate.accountDisplayName ?? activeBatch?.accountDisplayName
                          }
                          configuredAccounts={configuredAccounts}
                          multiAccount={isPlatformMultiAccount(activePlatform)}
                          size="sm"
                          testId="stage-platform-account-badge"
                        />
                      )}
                      {(activeCandidate.batchNumber ?? activeBatch?.batchNumber) && (
                        <span
                          className={`er-stage-batch-chip tabular-nums ${isRunningBatch(activeBatch) ? 'is-running' : ''}`}
                          data-testid="stage-batch-provenance"
                          title={
                            isRunningBatch(activeBatch)
                              ? `第 ${activeCandidate.batchNumber ?? activeBatch?.batchNumber} 批正在运行（${activeBatch?.activityLabel || '正在抓取简历'}）`
                              : `第 ${activeCandidate.batchNumber ?? activeBatch?.batchNumber} 批 · ${platformShortLabel(activePlatform)}${activeCandidate.jobTitle ? ` · ${activeCandidate.jobTitle}` : ''}${(activeCandidate.occurrenceCount ?? 1) > 1 ? ` · 共出现在 ${activeCandidate.occurrenceCount} 个批次` : ''}`
                          }
                        >
                          {isRunningBatch(activeBatch) && (
                            <Loader2 className="er-batch-spinner h-2.5 w-2.5 animate-spin" />
                          )}
                          <span>#{activeCandidate.batchNumber ?? activeBatch?.batchNumber}</span>
                        </span>
                      )}
                      {sourcingChannelLabel(activeCandidate.sourcingChannel) && (
                        <span
                          data-testid="stage-source-pill"
                          className={`er-source-pill er-stage-source-pill is-${activeCandidate.sourcingChannel}`}
                          title={`候选人来源：${sourcingChannelLabel(activeCandidate.sourcingChannel)}`}
                        >
                          {sourcingChannelLabel(activeCandidate.sourcingChannel)}
                        </span>
                      )}
                      <span
                        className={`er-ai-score-badge ${
                          isUnratedCandidate(activeCandidate)
                            ? 'is-unrated'
                            : `is-${activeCandidate.decision}`
                        }`}
                      >
                        {isUnratedCandidate(activeCandidate)
                          ? '未评'
                          : `AI ${activeCandidate.score} · ${decisionShortLabel(activeCandidate.decision)}`}
                      </span>
                      <div
                        className="er-ai-takeaway"
                        title={
                          activeCandidate.gaps[0]
                            ? `${activeCandidate.summary} · 待核：${activeCandidate.gaps[0]}`
                            : activeCandidate.summary
                        }
                      >
                        <strong>{activeCandidate.summary}</strong>
                        {activeCandidate.gaps[0] && (
                          <span className="er-ai-gap-inline">· 待核：{activeCandidate.gaps[0]}</span>
                        )}
                      </div>
                    </div>

                    {/* Right Actions: Quick Calibration (认同/不合适→优化画像) + Evidence Drawer Toggle + Primary Push Gate */}
                    <div className="er-stage-actions">
                      {(() => {
                        const aiOrigin: CandidateDecision =
                          activeCandidate.aiDecision ?? activeCandidate.decision
                        const isAiRejected = aiOrigin === 'reject'
                        const mismatchVerdict: Exclude<HumanCalibrationVerdict, 'unreviewed'> =
                          isAiRejected ? 'false_negative' : 'false_positive'
                        const isAligned = activeCandidate.humanVerdict === 'aligned'
                        const isMismatchActive =
                          activeCandidate.humanVerdict === 'false_positive' ||
                          activeCandidate.humanVerdict === 'false_negative'
                        const activeBatchTarget =
                          activeBatch?.batchId ?? activeCandidate.batchId ?? null

                        const isUnratedActive = isUnratedCandidate(activeCandidate)
                        const effectiveAiOrigin: CandidateDecision = isUnratedActive
                          ? 'review'
                          : aiOrigin
                        const isAiRejectedEffective = !isUnratedActive && effectiveAiOrigin === 'reject'

                        const editableManualNote =
                          resolveCalibrationNoteOrigin(activeCandidate) === 'hr_manual'
                            ? (activeCandidate.calibrationNote ?? '')
                            : ''

                        const applyQuickVerdict = (
                          verdict: Exclude<HumanCalibrationVerdict, 'unreviewed'>,
                          noteOverride?: string,
                          isExplicitManualInput?: boolean
                        ) => {
                          const nextNote = (
                            noteOverride !== undefined ? noteOverride : editableManualNote
                          ).trim()
                          const nextDecision: CandidateDecision =
                            verdict === 'false_positive'
                              ? 'reject'
                              : verdict === 'false_negative'
                                ? 'recommend'
                                : isUnratedActive
                                  ? 'recommend'
                                  : effectiveAiOrigin
                          const noteSource: 'hr_manual' | null =
                            nextNote.length > 0 &&
                            (isExplicitManualInput ||
                              resolveCalibrationNoteOrigin(activeCandidate) === 'hr_manual')
                              ? 'hr_manual'
                              : null
                          onUpdateCandidate(
                            activeCandidate.uid,
                            {
                              aiDecision: effectiveAiOrigin,
                              humanVerdict: verdict,
                              decision: nextDecision,
                              calibrationNote: nextNote,
                              calibrationNoteSource: noteSource
                            },
                            activeBatchTarget
                          )
                        }

                        return (
                          <div className="er-quick-cal-wrap">
                            <div className="er-quick-cal-group" role="group" aria-label="快捷纠偏">
                              <button
                                type="button"
                                data-testid="quick-cal-aligned-btn"
                                onClick={() => {
                                  applyQuickVerdict('aligned')
                                  setQuickCalPopoverOpen(false)
                                }}
                                title={
                                  isUnratedActive
                                    ? '标记该候选人合适'
                                    : isAiRejectedEffective
                                      ? '认同 AI 的淘汰判断'
                                      : '认同 AI 筛选结果'
                                }
                                className={`er-quick-cal-btn ${isAligned ? 'is-aligned' : ''}`}
                              >
                                <ThumbsUp className="h-3 w-3" />
                                <span>
                                  {isUnratedActive ? '合适' : isAiRejectedEffective ? '认同淘汰' : '认同'}
                                </span>
                              </button>
                              <button
                                type="button"
                                data-testid="quick-cal-mismatch-btn"
                                aria-expanded={quickCalPopoverOpen}
                                onClick={() => {
                                  const existingNote = editableManualNote
                                  setQuickCalNote(existingNote)
                                  applyQuickVerdict(
                                    isAiRejectedEffective ? 'false_negative' : 'false_positive',
                                    existingNote
                                  )
                                  setQuickCalPopoverOpen((open) =>
                                    isMismatchActive ? !open : true
                                  )
                                }}
                                title={
                                  isUnratedActive
                                    ? '标记该候选人不合适'
                                    : isAiRejectedEffective
                                      ? '捞回被 AI 排除的候选人，并记入画像优化样本'
                                      : '标记该候选人不合适，并记入画像优化样本'
                                }
                                className={`er-quick-cal-btn ${
                                  isMismatchActive
                                    ? isAiRejectedEffective
                                      ? 'is-salvage'
                                      : 'is-unsuitable'
                                    : ''
                                }`}
                              >
                                {isAiRejectedEffective ? (
                                  <UserCheck className="h-3 w-3" />
                                ) : (
                                  <ThumbsDown className="h-3 w-3" />
                                )}
                                <span>{isAiRejectedEffective ? '捞回' : '不合适'}</span>
                              </button>
                            </div>

                            {quickCalPopoverOpen && (
                              <div
                                data-testid="quick-cal-popover"
                                className="er-quick-cal-popover"
                                role="dialog"
                                aria-label="标记不合适理由并优化画像"
                              >
                                <div className="er-quick-cal-pop-head">
                                  <span>
                                    {isAiRejected
                                      ? '已标记「捞回」，可补充理由反哺画像'
                                      : '已标记「不合适」，选一句理由反哺优化画像'}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => setQuickCalPopoverOpen(false)}
                                    aria-label="关闭快捷纠偏弹层"
                                    className="er-quick-cal-pop-close"
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                                <div className="er-quick-cal-chips">
                                  {QUICK_CALIBRATION_REASONS.map((reason) => (
                                    <button
                                      key={reason}
                                      type="button"
                                      onClick={() => {
                                        const cur = quickCalNote.trim()
                                        const next = cur.includes(reason)
                                          ? cur
                                          : cur
                                            ? `${cur}；${reason}`
                                            : reason
                                        setQuickCalNote(next)
                                        applyQuickVerdict(mismatchVerdict, next, true)
                                      }}
                                      className={`er-quick-cal-chip ${quickCalNote.includes(reason) ? 'is-selected' : ''}`}
                                    >
                                      + {reason}
                                    </button>
                                  ))}
                                </div>
                                <div className="er-quick-cal-input-row">
                                  <input
                                    type="text"
                                    value={quickCalNote}
                                    onChange={(e) => setQuickCalNote(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault()
                                        applyQuickVerdict(mismatchVerdict, quickCalNote, true)
                                        setQuickCalPopoverOpen(false)
                                      }
                                    }}
                                    placeholder="自定义一句话理由（回车保存）…"
                                    className="er-quick-cal-input"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      applyQuickVerdict(mismatchVerdict, quickCalNote, true)
                                      setQuickCalPopoverOpen(false)
                                    }}
                                    className="er-btn er-btn-sm er-btn-outline"
                                  >
                                    保存
                                  </button>
                                </div>
                                {onOpenCalibrationDiff && (
                                  <button
                                    type="button"
                                    data-testid="quick-cal-open-diff-btn"
                                    onClick={() => {
                                      applyQuickVerdict(
                                        mismatchVerdict,
                                        quickCalNote,
                                        quickCalNote.trim().length > 0
                                      )
                                      setQuickCalPopoverOpen(false)
                                      onOpenCalibrationDiff(focusJobTitle, focusTargetRef)
                                    }}
                                    className="er-btn er-btn-sm er-btn-primary w-full justify-center"
                                  >
                                    <GitCompare className="h-3 w-3" />
                                    <span>
                                      去优化「{focusJobTitle || '当前岗位'}」画像 (
                                      {Math.max(1, calMetrics.mismatchCount)}) →
                                    </span>
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        )
                      })()}

                      <button
                        type="button"
                        data-testid="toggle-ai-evidence-btn"
                        aria-expanded={aiExpanded}
                        onClick={() => setAiExpanded((v) => !v)}
                        className={`er-btn er-btn-sm ${aiExpanded ? 'er-btn-ai-soft' : 'er-btn-ghost'}`}
                        title="展开或收起 AI 原文依据溯源、风险缺项与人工改判 (快捷键 E)"
                      >
                        <span>{aiExpanded ? '收起依据' : `依据 (${activeCandidate.evidence.length})`}</span>
                        {aiExpanded ? (
                          <ChevronUp className="h-3 w-3" />
                        ) : (
                          <ChevronDown className="h-3 w-3" />
                        )}
                      </button>

                      {activePrimaryAction === 'unknown_reconcile' ? (
                        <button
                          type="button"
                          data-testid="stage-reconcile-btn"
                          onClick={() => onOpenUnknownReconcile(activeCandidate)}
                          title={`推送结果未知（退出码 4 · ${activeCandidate.pushState.requestId ?? '已锁定'}），禁止重发，仅允许只读对账`}
                          className="er-btn er-btn-sm er-btn-danger-lock"
                        >
                          <ShieldAlert className="h-3 w-3" />
                          <span>状态未知 · 只读对账</span>
                        </button>
                      ) : activePrimaryAction === 'view_zhiyu_batch' ? (
                        activeCandidate.pushState.batchId ? (
                          <button
                            type="button"
                            data-testid="stage-zhiyu-batch-btn"
                            onClick={() => onOpenZhiyuBatch(activeCandidate.pushState.batchId!)}
                            className="er-btn er-btn-sm er-btn-success-ghost"
                          >
                            <Check className="h-3 w-3" />
                            <span>
                              {activeCandidate.pushState.pushMode === 'auto'
                                ? '已自动推知遇'
                                : '已推知遇'}
                            </span>
                            <ExternalLink className="h-3 w-3" />
                          </button>
                        ) : (
                          <span className="er-btn er-btn-sm er-btn-success-ghost">
                            <Check className="h-3 w-3" />
                            <span>
                              {activeCandidate.pushState.pushMode === 'auto'
                                ? '已自动推知遇'
                                : '已推知遇'}
                            </span>
                          </span>
                        )
                      ) : activePrimaryAction === 'pushing' ? (
                        <button type="button" disabled className="er-btn er-btn-sm er-btn-ai-soft">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          <span>推送中…</span>
                        </button>
                      ) : activePrimaryAction === 'push_ready' ? (
                        <button
                          type="button"
                          data-testid="stage-push-btn"
                          data-auto-push-retry={
                            activeCandidate.pushState.status === 'failed' &&
                            activeCandidate.pushState.pushMode === 'auto'
                              ? 'true'
                              : undefined
                          }
                          data-push-source-kind={activeManualPushSourceKind ?? undefined}
                          onClick={() =>
                            onOpenPushPreview([
                              isPlatformMultiAccount(activePlatform)
                                ? toCandidateAccountKey(
                                    activePlatform,
                                    activeCandidate.uid,
                                    activeCandidate.accountId ?? activeBatch?.accountId
                                  )
                                : activeCandidate.uid
                            ])
                          }
                          title={
                            activeCandidate.pushState.status === 'failed' &&
                            activeCandidate.pushState.pushMode === 'auto'
                              ? activeCandidate.pushState.autoPushError ||
                                activeCandidate.pushState.lastError ||
                                '自动推知遇失败，点击一键预填重试'
                              : activeManualPushSourceKind === 'platform_online_export'
                                ? '将使用智联官方导出 PDF 手动推送知遇（非候选人本人上传附件；如后续收到本人附件将自动优先本人原件）'
                                : undefined
                          }
                          className={`er-btn er-btn-sm ${
                            activeCandidate.pushState.status === 'failed' &&
                            activeCandidate.pushState.pushMode === 'auto'
                              ? 'er-btn-danger-lock'
                              : 'er-btn-primary'
                          }`}
                        >
                          <Send className="h-3 w-3" />
                          <span>
                            {activeCandidate.pushState.status === 'failed' &&
                            activeCandidate.pushState.pushMode === 'auto'
                              ? '自动推失败 · 一键重试'
                              : activeManualPushSourceKind === 'platform_online_export'
                                ? '推知遇 · 官方PDF'
                                : '推知遇'}
                          </span>
                        </button>
                      ) : (
                        <div className="er-policy-gate-wrap">
                          <button
                            type="button"
                            data-testid="stage-push-locked-btn"
                            aria-disabled="true"
                            className="er-btn er-btn-sm er-btn-disabled-locked"
                          >
                            <Lock className="h-3 w-3" />
                            <span>推知遇</span>
                          </button>
                          <div className="er-policy-tooltip" role="tooltip">
                            <strong>
                              {activePrimaryAction === 'locked_readonly'
                                ? '尚未归属评审轮次，暂不可推送'
                                : '需本人附件原件方可推送（策略 2）'}
                            </strong>
                            {activePrimaryAction === 'locked_readonly'
                              ? '该候选人来自账本直录，尚未归属具体评审轮次；请先在 AI 对话区完成本轮评审落盘。'
                              : `当前仅留存${platformDisplayLabel(activePlatform)}在线简历，严禁将在线简历转印伪造成 PDF 上传。在原平台向候选人获取本人附件后，即可一键推送知遇并自动优先预览原件。`}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 1b. Auto-push failure inline banner (1-click retry + auth shortcut) */}
                  {activeCandidate.pushState.status === 'failed' &&
                    activeCandidate.pushState.pushMode === 'auto' && (
                      <div
                        data-testid="stage-auto-push-failed-banner"
                        className="flex flex-wrap items-center justify-between gap-2 border-b border-status-warning-border bg-status-warning-bg/80 px-4 py-1.5 text-[11.5px] text-status-warning"
                      >
                        <div className="min-w-0 truncate">
                          <strong>自动推知遇失败：</strong>
                          <span>
                            {activeCandidate.pushState.autoPushError ||
                              activeCandidate.pushState.lastError ||
                              '推送请求未成功，附件原件已安全保留在校准台'}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {activeCandidate.pushState.autoPushErrorCode === 'ZHIYU_AUTH_REQUIRED' && (
                            <button
                              type="button"
                              data-testid="stage-auto-push-auth-btn"
                              onClick={() => onOpenZhiyuBatch('')}
                              className="rounded border border-status-warning-border bg-bg-canvas px-2 py-0.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                            >
                              去「知遇」页授权
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid="stage-auto-push-retry-banner-btn"
                            onClick={() => onOpenPushPreview([activeCandidate.uid])}
                            className="rounded bg-action-primary-bg px-2 py-0.5 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover"
                          >
                            一键重试
                          </button>
                        </div>
                      </div>
                    )}

                  {/* 1c. Cross-platform duplicate reminder strip (Beisen-aligned: contact + unmasked full name; 0px when no match) */}
                  {activeCandidate.crossPlatformDuplicates &&
                    activeCandidate.crossPlatformDuplicates.length > 0 &&
                    (() => {
                      const hasConfirmed = activeCandidate.crossPlatformDuplicates.some(
                        (d) => d.confidence === 'confirmed'
                      )
                      return (
                        <div
                          data-testid="stage-cross-dup-banner"
                          data-confidence={hasConfirmed ? 'confirmed' : 'name_only'}
                          className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-[11.5px] ${
                            hasConfirmed
                              ? 'border-status-warning-border bg-status-warning-bg/80 text-status-warning'
                              : 'border-border-default bg-bg-subtle text-text-secondary'
                          }`}
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <strong className="shrink-0">
                              {hasConfirmed ? '跨平台重复提醒：' : '跨平台同名提醒：'}
                            </strong>
                            {activeCandidate.crossPlatformDuplicates.map((dup) => {
                              const platLabel = platformShortLabel(dup.platform)
                              const criteria = formatCrossPlatformMatchByLabels(dup.matchBy).join('/')
                              const pushLabel =
                                dup.pushStatus === 'succeeded'
                                  ? '已推知遇'
                                  : dup.pushStatus === 'pushing'
                                    ? '推送中'
                                    : dup.pushStatus === 'unknown'
                                      ? '推知遇待对账'
                                      : '未推送'
                              return (
                                <span
                                  key={`${dup.platform}:${dup.uid}`}
                                  className="inline-flex items-center gap-1.5"
                                >
                                  <span>
                                    {platLabel}（{criteria} · {pushLabel}
                                    {dup.batchNumber ? ` · #${dup.batchNumber}` : ''}）
                                  </span>
                                  <button
                                    type="button"
                                    data-testid="jump-cross-dup-btn"
                                    data-peer-platform={dup.platform}
                                    data-peer-uid={dup.uid}
                                    onClick={() =>
                                      jumpToCrossPlatformPeer(dup.platform, dup.uid, dup.batchId)
                                    }
                                    className="rounded border border-current/30 bg-bg-canvas/80 px-1.5 py-0.5 text-[10.5px] font-medium text-text-primary hover:bg-bg-hover"
                                  >
                                    查看{platLabel}简历
                                  </button>
                                </span>
                              )
                            })}
                          </div>
                        </div>
                      )
                    })()}

                  {/* 2. On-Demand Expandable AI Evidence & Override Drawer (0px when collapsed) */}
                  {aiExpanded && (
                    <AiCompanionStrip
                      candidate={activeCandidate}
                      platform={activePlatform}
                      readOnlyMode={activeReadOnly}
                      traceExpanded={traceExpanded}
                      highlightedCitation={highlightedCitation}
                      talentDetail={activeTalentDetail}
                      hasVerifiedAttachment={activeHasVerifiedAttachment}
                      attachmentFilename={activeAttachmentFilename}
                      onToggleTrace={() => setTraceExpanded((v) => !v)}
                      onUpdateCandidate={(patch) =>
                        onUpdateCandidate(
                          activeCandidate.uid,
                          patch,
                          activeBatch?.batchId ?? activeCandidate.batchId ?? null
                        )
                      }
                      onClickCitation={(citeIndex) =>
                        handleClickCitation(activeCandidate.uid, citeIndex)
                      }
                      onOpenJobPrompts={() =>
                        openJobPromptsForTarget(
                          activeCandidate.jobTitle ?? null,
                          activePlatform,
                          activeCandidate.accountId ?? activeBatch?.accountId ?? null,
                          focusTargetRef
                        )
                      }
                    />
                  )}

                  {/* 3. Slim Resume Utility Strip (~32px) */}
                  <div className="er-doc-bar">
                    <div className="er-doc-bar-left">
                      <div className="er-doc-seg" role="tablist" aria-label="简历文档视角切换">
                        {activeHasVerifiedAttachment && (
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeDocMode === 'pdf'}
                            data-testid="doc-mode-pdf"
                            onClick={() => handleSetDocMode('pdf')}
                            className={`er-doc-seg-btn ${activeDocMode === 'pdf' ? 'is-active' : ''}`}
                          >
                            <FileText className="h-3 w-3" />
                            <span>
                              {activeAttachmentKind === 'word'
                                ? '原件 Word'
                                : activeAttachmentKind === 'pdf'
                                  ? '原件 PDF'
                                  : activeAttachmentKind === 'image'
                                    ? '原件图片'
                                    : '原件'}
                            </span>
                          </button>
                        )}
                        {activeHasOnlinePdfExport && (
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeDocMode === 'online_pdf'}
                            data-testid="doc-mode-online-pdf"
                            onClick={() => handleSetDocMode('online_pdf')}
                            className={`er-doc-seg-btn ${activeDocMode === 'online_pdf' ? 'is-active' : ''}`}
                            title={
                              activePlatform === 'zhilian'
                                ? '查看智联官方导出的在线简历 PDF（含虚拟号/联系入口，非本人上传附件）'
                                : '查看平台官方导出的在线简历 PDF（非本人上传附件）'
                            }
                          >
                            <FileText className="h-3 w-3" />
                            <span>{activePlatform === 'zhilian' ? '智联官方 PDF' : '官方 PDF'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activeDocMode === 'resume'}
                          data-testid="doc-mode-resume"
                          onClick={() => handleSetDocMode('resume')}
                          className={`er-doc-seg-btn ${activeDocMode === 'resume' ? 'is-active' : ''}`}
                        >
                          <span>在线简历</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={activeDocMode === 'raw'}
                          data-testid="doc-mode-raw"
                          onClick={() => handleSetDocMode('raw')}
                          className={`er-doc-seg-btn ${activeDocMode === 'raw' ? 'is-active' : ''}`}
                        >
                          <span>纯文本</span>
                        </button>
                      </div>

                      {activeHasVerifiedAttachment && (
                        <span
                          className="er-doc-caption"
                          title={
                            activeAttachmentSha
                              ? `${activeAttachmentFilename} · SHA-256: ${activeAttachmentSha}`
                              : activeAttachmentFilename
                          }
                        >
                          {activeAttachmentFilename}
                          {activeAttachmentSize ? ` · ${activeAttachmentSize}` : ''}
                        </span>
                      )}

                      {activeUnlockedContact && (
                        <div
                          data-testid="stage-unlocked-contact-bar"
                          className="inline-flex min-w-0 flex-wrap items-center gap-1.5"
                        >
                          {activeUnlockedContact.phone && (
                            <button
                              type="button"
                              data-testid="contact-copy-phone-btn"
                              onClick={() =>
                                void handleCopyContact('phone', activeUnlockedContact.phone!)
                              }
                              title="点击复制已解锁手机号"
                              className="inline-flex h-[22px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-1.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                            >
                              <Phone className="h-3 w-3 shrink-0 text-accent-ai" />
                              <span className="font-mono">{activeUnlockedContact.phone}</span>
                              {copiedContactKey === 'phone' ? (
                                <Check className="h-3 w-3 text-status-success" />
                              ) : (
                                <Copy className="h-2.5 w-2.5 text-text-muted" />
                              )}
                            </button>
                          )}
                          {activeUnlockedContact.email && (
                            <button
                              type="button"
                              data-testid="contact-copy-email-btn"
                              onClick={() =>
                                void handleCopyContact('email', activeUnlockedContact.email!)
                              }
                              title={
                                activeUnlockedContact.emailVerified
                                  ? '点击复制已验证邮箱'
                                  : '点击复制邮箱'
                              }
                              className="inline-flex h-[22px] max-w-[220px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-1.5 text-[11px] text-text-primary hover:bg-bg-hover"
                            >
                              <Mail className="h-3 w-3 shrink-0 text-accent-ai" />
                              <span className="truncate font-mono">
                                {activeUnlockedContact.email}
                              </span>
                              {activeUnlockedContact.emailVerified && (
                                <CheckCircle2
                                  className="h-3 w-3 shrink-0 text-status-success"
                                  aria-label="已验证邮箱"
                                />
                              )}
                              {copiedContactKey === 'email' ? (
                                <Check className="h-3 w-3 shrink-0 text-status-success" />
                              ) : (
                                <Copy className="h-2.5 w-2.5 shrink-0 text-text-muted" />
                              )}
                            </button>
                          )}
                          {activeUnlockedContact.wechat && (
                            <button
                              type="button"
                              data-testid="contact-copy-wechat-btn"
                              onClick={() =>
                                void handleCopyContact('wechat', activeUnlockedContact.wechat!)
                              }
                              title="点击复制微信号"
                              className="inline-flex h-[22px] max-w-[160px] items-center gap-1 rounded border border-border-default bg-bg-canvas px-1.5 text-[11px] text-text-primary hover:bg-bg-hover"
                            >
                              <span className="truncate font-mono">
                                微信 {activeUnlockedContact.wechat}
                              </span>
                              {copiedContactKey === 'wechat' ? (
                                <Check className="h-3 w-3 shrink-0 text-status-success" />
                              ) : (
                                <Copy className="h-2.5 w-2.5 shrink-0 text-text-muted" />
                              )}
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="er-doc-bar-right">
                      {activeDocMode === 'pdf' && activeHasVerifiedAttachment ? (
                        <>
                          {(activeAttachmentKind === 'pdf' || activeAttachmentKind === 'image') && (
                            <>
                              <div className="er-zoom-group" aria-label="PDF 缩放控制">
                                <button
                                  type="button"
                                  className="er-zoom-btn"
                                  disabled={pdfZoom <= 75 && !fitWidth}
                                  onClick={() => {
                                    setFitWidth(false)
                                    setPdfZoom((z) => Math.max(75, z - 10))
                                  }}
                                  title="缩小"
                                  aria-label="缩小 PDF"
                                >
                                  −
                                </button>
                                <span className="er-zoom-label">
                                  {fitWidth ? '适应' : `${pdfZoom}%`}
                                </span>
                                <button
                                  type="button"
                                  className="er-zoom-btn"
                                  disabled={pdfZoom >= 140 && !fitWidth}
                                  onClick={() => {
                                    setFitWidth(false)
                                    setPdfZoom((z) => Math.min(140, z + 10))
                                  }}
                                  title="放大"
                                  aria-label="放大 PDF"
                                >
                                  +
                                </button>
                              </div>
                              <button
                                type="button"
                                onClick={() => setFitWidth((v) => !v)}
                                className={`er-btn er-btn-sm ${fitWidth ? 'er-btn-ai-soft' : 'er-btn-ghost'}`}
                              >
                                适应页宽
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            onClick={handleOpenPdfNewWindow}
                            className="er-btn er-btn-sm er-btn-ghost"
                          >
                            <Maximize2 className="h-3 w-3" />
                            <span>新窗口</span>
                          </button>
                          {attachmentDownloadUrl ? (
                            <button
                              type="button"
                              onClick={() =>
                                void handleDownloadAttachment(
                                  attachmentDownloadUrl,
                                  activeAttachmentFilename
                                )
                              }
                              className="er-btn er-btn-sm er-btn-outline"
                            >
                              <Download className="h-3 w-3" />
                              <span>下载原件</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onOpenAttachmentPreview(activeCandidate)}
                              className="er-btn er-btn-sm er-btn-outline"
                            >
                              <ExternalLink className="h-3 w-3" />
                              <span>大屏查看</span>
                            </button>
                          )}
                        </>
                      ) : activeDocMode === 'online_pdf' && activeHasOnlinePdfExport && activeOnlineResumeExport ? (
                        <>
                          <div className="er-zoom-group" aria-label="官方 PDF 缩放控制">
                            <button
                              type="button"
                              className="er-zoom-btn"
                              disabled={pdfZoom <= 75 && !fitWidth}
                              onClick={() => {
                                setFitWidth(false)
                                setPdfZoom((z) => Math.max(75, z - 10))
                              }}
                              title="缩小"
                              aria-label="缩小官方 PDF"
                            >
                              −
                            </button>
                            <span className="er-zoom-label">
                              {fitWidth ? '适应' : `${pdfZoom}%`}
                            </span>
                            <button
                              type="button"
                              className="er-zoom-btn"
                              disabled={pdfZoom >= 140 && !fitWidth}
                              onClick={() => {
                                setFitWidth(false)
                                setPdfZoom((z) => Math.min(140, z + 10))
                              }}
                              title="放大"
                              aria-label="放大官方 PDF"
                            >
                              +
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={() => setFitWidth((v) => !v)}
                            className={`er-btn er-btn-sm ${fitWidth ? 'er-btn-ai-soft' : 'er-btn-ghost'}`}
                          >
                            适应页宽
                          </button>
                        </>
                      ) : (
                        <>
                          {themeMode !== 'light' && (
                            <button
                              type="button"
                              onClick={() =>
                                setThemeMode(
                                  themeMode === 'dark-warm' ? 'dark-tinted' : 'dark-warm'
                                )
                              }
                              title="切换暗色外壳下的纸面阅读色调"
                              className="er-btn er-btn-sm er-btn-ghost"
                            >
                              {themeMode === 'dark-warm' ? '暖白纸面' : '暗色纸面'}
                            </button>
                          )}
                          {activeDocMode === 'resume' &&
                            activePlatform === 'liepin' &&
                            (activeOnlineResumeExport && onlineExportDownloadUrl ? (
                              <button
                                type="button"
                                data-testid="download-online-export-btn"
                                onClick={() =>
                                  void handleDownloadAttachment(
                                    onlineExportDownloadUrl,
                                    activeOnlineResumeExport.filename ||
                                      `online-resume.${activeOnlineResumeExport.format === 'word' ? 'docx' : 'pdf'}`
                                  )
                                }
                                title="下载猎聘官方导出的在线简历（仅用于内部审阅，不替代本人原件推送知遇）"
                                className="er-btn er-btn-sm er-btn-outline"
                              >
                                <Download className="h-3 w-3" />
                                <span>
                                  {`下载在线简历 (${activeOnlineResumeExport.format === 'word' ? 'Word' : 'PDF'})`}
                                </span>
                              </button>
                            ) : !isDemoMode && onExportOnlineResume ? (
                              <button
                                type="button"
                                data-testid="trigger-online-export-btn"
                                disabled={exportingOnlineResume}
                                onClick={() => void handleTriggerOnlineResumeExport()}
                                title={
                                  exportOnlineError ||
                                  '按需调用猎聘官方保存接口导出在线简历 PDF（零点数）'
                                }
                                className="er-btn er-btn-sm er-btn-outline"
                              >
                                {exportingOnlineResume ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <Download className="h-3 w-3" />
                                )}
                                <span>
                                  {exportingOnlineResume ? '导出中…' : '导出在线简历'}
                                </span>
                              </button>
                            ) : null)}
                          <button
                            type="button"
                            onClick={() => void handleCopyFullText()}
                            className="er-btn er-btn-sm er-btn-ghost"
                            title="复制完整简历纯文本"
                          >
                            {copiedFullText ? (
                              <>
                                <Check className="h-3 w-3 text-status-success" />
                                <span>已复制</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>复制</span>
                              </>
                            )}
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 4. Desk Mat & Resume Canvas */}
                  <div ref={deskMatRef} className="er-desk-mat">
                    {/* Compact (~82px) AI vs Zhiyu Business Screening Compare Card (pushed candidates only) */}
                    <ZhiyuCompareCard
                      candidate={activeCandidate}
                      zhiyuScreening={activeCandidate.zhiyuScreening}
                      onOpenZhiyuBatch={onOpenZhiyuBatch}
                      onRefreshBatch={
                        onSyncZhiyuResults
                          ? (batchId) => onSyncZhiyuResults({ batchIds: [batchId] })
                          : undefined
                      }
                      syncing={zhiyuSyncing}
                    />
                    {activeDocMode === 'pdf' && activeHasVerifiedAttachment ? (
                      <VerifiedAttachmentViewer
                        candidate={activeCandidate}
                        platform={activePlatform}
                        attachmentKind={activeAttachmentKind}
                        filename={activeAttachmentFilename}
                        sha256={activeAttachmentSha}
                        sizeLabel={activeAttachmentSize}
                        archivedAt={activeArchivedAttachment?.archivedAt ?? null}
                        downloadUrl={attachmentDownloadUrl ?? null}
                        zoom={pdfZoom}
                        fitWidth={fitWidth}
                        isDemo={isDemo}
                        onSwitchToOnline={() => handleSetDocMode('resume')}
                        onOpenFullscreen={handleOpenPdfNewWindow}
                        onDownloadAttachment={handleDownloadAttachment}
                      />
                    ) : activeDocMode === 'online_pdf' &&
                      activeHasOnlinePdfExport &&
                      activeOnlineResumeExport ? (
                      <div className="flex flex-col gap-2" data-testid="online-export-pdf-viewer">
                        {onlineExportInlineUrl ? (
                          <div className="er-pdf-frame-shell">
                            <iframe
                              data-testid="online-export-pdf-iframe"
                              src={onlineExportInlineUrl}
                              title={activeOnlineResumeExport.filename || '智联官方 PDF'}
                              className="er-pdf-iframe"
                              style={{
                                width: fitWidth ? '100%' : `${Math.round(816 * (pdfZoom / 100))}px`,
                                maxWidth: fitWidth ? '100%' : pdfZoom <= 100 ? '100%' : 'none',
                                height: `${Math.max(Math.round(980 * (pdfZoom / 100)), 680)}px`
                              }}
                            />
                          </div>
                        ) : (
                          <div className="er-attachment-card">
                            <p className="text-[12.5px] text-[var(--paper-ink-secondary)]">
                              官方 PDF 已归档（{activeOnlineResumeExport.filename || 'online-resume.pdf'}），当前预览地址暂不可用，请切换「在线简历」阅读。
                            </p>
                          </div>
                        )}
                      </div>
                    ) : activeDocMode === 'raw' ? (
                      <pre className={`er-raw-fulltext ${fitWidth ? 'is-fit-width' : ''}`}>
                        <CitedText
                          text={buildFallbackRawText(
                            activeCandidate,
                            activePlatform,
                            activeOriginalResume
                          )}
                          evidence={activeCandidate.evidence}
                          activeCitationIndex={
                            highlightedCitation?.uid === activeCandidate.uid
                              ? highlightedCitation.index
                              : null
                          }
                        />
                      </pre>
                    ) : (
                      <EditorialOnlineResumePaper
                        candidate={activeCandidate}
                        platform={activePlatform}
                        originalResume={activeOriginalResume}
                        loading={talentDetailLoading}
                        error={talentDetailError}
                        fitWidth={fitWidth}
                        activeCitationIndex={
                          highlightedCitation?.uid === activeCandidate.uid
                            ? highlightedCitation.index
                            : null
                        }
                        onRetry={onRetryTalentDetail}
                        onSwitchToRaw={() => handleSetDocMode('raw')}
                      />
                    )}
                  </div>

                  {/* 5. Slim Sticky Bottom Calibration Footer (HR decides AFTER reading resume; unlocked for all candidates) */}
                  <CandidateCalibrationBar
                    candidate={activeCandidate}
                    readOnly={false}
                    mismatchCount={calMetrics.mismatchCount}
                    onOpenCalibrationDiff={
                      onOpenCalibrationDiff
                        ? () => onOpenCalibrationDiff(focusJobTitle, focusTargetRef)
                        : undefined
                    }
                    onCalibrate={(patch) =>
                      onUpdateCandidate(
                        activeCandidate.uid,
                        patch,
                        activeBatch?.batchId ?? activeCandidate.batchId ?? null
                      )
                    }
                  />
                </>
              )}
            </main>
          </div>
        )}

        {/* In-App Fullscreen PDF Fallback Modal (when popup is blocked) */}
        {fullscreenPdfOpen && activeCandidate && attachmentDownloadUrl && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-bg-scrim p-5"
            onClick={() => {
              setFullscreenPdfOpen(false)
              lastFocusTriggerRef.current?.focus()
              lastFocusTriggerRef.current = null
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`原始附件全屏阅读：${activeAttachmentFilename}`}
              className="flex h-[90vh] w-[960px] max-w-full flex-col overflow-hidden rounded-[12px] border border-border-strong bg-bg-elevated shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-default px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-accent-ai" />
                  <strong className="truncate text-[13.5px] text-text-primary">
                    {activeAttachmentFilename}
                  </strong>
                  {activeAttachmentSha && (
                    <span className="font-mono shrink-0 rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] text-status-success">
                      SHA {activeAttachmentSha.slice(0, 12)}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      void handleDownloadAttachment(attachmentDownloadUrl, activeAttachmentFilename)
                    }
                    className="er-btn er-btn-sm er-btn-outline"
                  >
                    <Download className="h-3 w-3" />
                    <span>下载原件</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setFullscreenPdfOpen(false)
                      lastFocusTriggerRef.current?.focus()
                      lastFocusTriggerRef.current = null
                    }}
                    aria-label="关闭全屏预览"
                    className="er-btn er-btn-sm er-btn-ghost er-btn-icon"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto bg-bg-desk-mat p-4">
                {activeAttachmentKind === 'image' ? (
                  <img
                    src={attachmentDownloadUrl}
                    alt={activeAttachmentFilename}
                    className="mx-auto block max-h-full max-w-full rounded-md bg-white shadow"
                  />
                ) : (
                  <iframe
                    src={attachmentDownloadUrl}
                    title={activeAttachmentFilename}
                    className="h-full w-full rounded-md border border-border-default bg-white"
                  />
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/* ============================================================================
   Subcomponent 1: Live RAG Citation Text Highlighter
   ============================================================================ */
function CitedText({
  text,
  evidence,
  activeCitationIndex
}: {
  text: string
  evidence: readonly CandidateEvidence[]
  activeCitationIndex: number | null
}) {
  const segments = useMemo(
    () => splitTextWithCitations(text, evidence, activeCitationIndex),
    [text, evidence, activeCitationIndex]
  )
  return (
    <>
      {segments.map((seg, idx) =>
        seg.citationIndex !== null ? (
          <mark
            key={idx}
            data-cite-index={seg.citationIndex}
            className={`er-cite-anchor ${seg.isActive ? 'is-active' : ''}`}
          >
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </>
  )
}

/* ============================================================================
   Subcomponent 2: On-Demand Expandable AI Evidence & Override Drawer
   ============================================================================ */
interface AiCompanionStripProps {
  candidate: ReviewCandidate
  platform: PlatformId
  readOnlyMode: boolean
  traceExpanded: boolean
  highlightedCitation: { uid: string; index: number } | null
  talentDetail: TalentPoolCandidateDetail | null
  hasVerifiedAttachment: boolean
  attachmentFilename: string
  onToggleTrace: () => void
  onUpdateCandidate: (patch: {
    decision?: CandidateDecision
    draftReason?: string
    aiDecision?: CandidateDecision
    humanVerdict?: HumanCalibrationVerdict
    calibrationNote?: string
    calibrationNoteSource?: 'hr_manual' | null
  }) => void
  onClickCitation: (citeIndex: number) => void
  onOpenJobPrompts: () => void
}

function AiCompanionStrip({
  candidate: c,
  platform,
  readOnlyMode,
  traceExpanded,
  highlightedCitation,
  talentDetail,
  hasVerifiedAttachment,
  attachmentFilename,
  onToggleTrace,
  onUpdateCandidate,
  onClickCitation,
  onOpenJobPrompts
}: AiCompanionStripProps) {
  const evaluationHistory = talentDetail?.profile.evaluations ?? []
  const originalResume = talentDetail?.originalResume ?? null
  const communicationConfirmations = mergeCommunicationConfirmations(
    talentDetail?.profile.communicationConfirmations,
    c.communicationConfirmations,
    { defaultPlatform: platform }
  )

  return (
    <section className="er-ai-strip" aria-label="AI 原文依据与改判详情">
      <div className="er-ai-drawer" data-testid="ai-evidence-drawer">
          <div className="er-ai-drawer-grid">
            {/* Left Column: Chat-Confirmed Evidence (info blue) + Verbatim Citations + Trace/History Capsule */}
            <div>
              {communicationConfirmations.length > 0 && (
                <div
                  className="er-comm-section"
                  data-testid="ai-communication-confirmations"
                  aria-label="站内沟通补充确认（非简历原文）"
                >
                  <div className="er-comm-header">
                    <span>站内沟通补充确认（非简历原文）</span>
                    <span className="er-comm-pill">
                      共 {communicationConfirmations.length} 项 · 建议面试核实
                    </span>
                  </div>
                  <div className="er-comm-list">
                    {communicationConfirmations.map((item, idx) => {
                      const platLabel = formatCommunicationPlatformLabel(item.platform)
                      const dateLabel = formatShortVerifiedAt(item.verifiedAt)
                      const metaText = [platLabel, dateLabel].filter(Boolean).join(' · ')
                      return (
                        <div
                          key={`${c.uid}-comm-${item.topic}-${item.label}-${idx}`}
                          className="er-comm-card"
                        >
                          <div className="er-comm-card-head">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="er-comm-topic">
                                {formatCommunicationTopicLabel(item.topic)}
                              </span>
                              <span className="er-comm-label truncate">{item.label}</span>
                            </div>
                            {metaText && <span className="er-comm-meta">{metaText}</span>}
                          </div>
                          <div className="er-comm-conclusion">{item.conclusion}</div>
                          <div className="er-comm-quote">“{item.candidateQuote}”</div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              <div className="er-ai-col-title">
                <span>AI 逐字原文溯源（点击编号跳转高亮下方在线简历）</span>
              </div>

              {c.evidence.length === 0 ? (
                <div className="er-evidence-card text-text-muted">
                  暂无结构化原文摘录，可直接阅读下方完整简历核验。
                </div>
              ) : (
                <div className="er-evidence-list">
                  {c.evidence.map((ev, idx) => {
                    const citeIndex = idx + 1
                    const isHighlighted =
                      highlightedCitation?.uid === c.uid &&
                      highlightedCitation?.index === citeIndex
                    return (
                      <div
                        key={`${c.uid}-ev-${citeIndex}`}
                        className={`er-evidence-card ${isHighlighted ? 'is-highlighted' : ''}`}
                      >
                        <div className="er-evidence-claim">
                          <button
                            type="button"
                            data-testid={`cite-btn-${citeIndex}`}
                            onClick={() => onClickCitation(citeIndex)}
                            title="点击切换至在线简历并定位高亮该逐字原文"
                            className={`er-cite-badge ${isHighlighted ? 'is-active' : ''}`}
                          >
                            [{citeIndex}]
                          </button>
                          <span>{ev.claim}</span>
                        </div>
                        <div className="er-evidence-quote">“{ev.sourceQuote}”</div>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* Collapsible Trace & Cross-Round Evaluation History */}
              <div className="er-trace-capsule">
                <button
                  type="button"
                  onClick={onToggleTrace}
                  className="er-trace-head"
                  aria-expanded={traceExpanded}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <span className="text-status-success">●</span>
                    <span>
                      留痕校验 · {platformShortLabel(platform)}
                      {evaluationHistory.length > 0
                        ? ` · 跨 ${evaluationHistory.length} 轮评审`
                        : ''}
                    </span>
                  </span>
                  <span>{traceExpanded ? '收起 ▴' : '详情 ▾'}</span>
                </button>
                {traceExpanded && (
                  <div className="er-trace-body">
                    <div>round_id: {c.roundId ?? 'talent_pool_readonly'}</div>
                    <div>
                      original_resume_sha256:{' '}
                      {originalResume?.responseSha256 || c.originalResumeSha256 || '未归档'}
                    </div>
                    <div>
                      attachment_verified:{' '}
                      {hasVerifiedAttachment
                        ? `true (${attachmentFilename})`
                        : 'false (policy_2_locked)'}
                    </div>
                    {evaluationHistory.length > 0 && (
                      <div className="mt-2 space-y-1 border-t border-border-subtle pt-2 font-sans">
                        <div className="inline-flex items-center gap-1 text-[10.5px] font-semibold text-text-primary">
                          <History className="h-3 w-3 text-accent-ai" />
                          <span>历史评审留痕</span>
                        </div>
                        {evaluationHistory.map((ev) => (
                          <div
                            key={`${ev.roundId}-${ev.evaluatedAt}`}
                            className="flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="truncate text-text-primary">
                              {ev.jobTitle} · {ev.score}分 ({decisionShortLabel(ev.decision)})
                            </span>
                            <span className="shrink-0 font-mono text-[10px] text-text-muted">
                              {formatArchiveTimestamp(ev.evaluatedAt)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Right Column: Gaps + Editable Draft Reason + Prompt Tweak Link */}
            <div>
              <div className="er-ai-col-title">
                <span>风险缺项与改判</span>
                {!readOnlyMode ? (
                  <div className="er-override-seg" role="group" aria-label="人工改判">
                    {(
                      [
                        ['recommend', '推荐'],
                        ['review', '待核'],
                        ['reject', '排除']
                      ] as const
                    ).map(([dec, label]) => (
                      <button
                        key={dec}
                        type="button"
                        onClick={() => onUpdateCandidate({ decision: dec })}
                        className={`er-override-btn is-${dec} ${c.decision === dec ? 'is-active' : ''}`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <span className="font-normal normal-case text-status-success">留痕只读</span>
                )}
              </div>

              <div className="er-gap-list">
                {c.gaps.length > 0 ? (
                  c.gaps.map((gap, idx) => (
                    <div key={`${c.uid}-gap-${idx}`} className="er-gap-item">
                      <span className="text-status-warning">•</span>
                      <span>{gap}</span>
                    </div>
                  ))
                ) : (
                  <div className="er-gap-item text-status-success">
                    <span>✓</span>
                    <span>未发现硬性缺项，核心学历与履历均已匹配简历原文。</span>
                  </div>
                )}
              </div>

              <textarea
                value={c.draftReason}
                readOnly={readOnlyMode}
                onChange={(e) => onUpdateCandidate({ draftReason: e.target.value })}
                placeholder="补充人工审阅批注或推送知遇推荐理由…"
                aria-label="推荐理由草稿"
                className="er-note-area"
              />

              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="text-[11px] text-text-muted">
                  {readOnlyMode ? '当前为账本只读留痕' : '修改实时保存至本地轮次'}
                </span>
                <button
                  type="button"
                  onClick={onOpenJobPrompts}
                  className="er-stage-prompt-link"
                >
                  判偏了？微调「{c.jobTitle || '该岗位'}」提示词 →
                </button>
              </div>
            </div>
          </div>
        </div>
    </section>
  )
}

/* ============================================================================
   Subcomponent 3: Verified Original Attachment Viewer (PDF + Word + Fallback)
   ============================================================================ */
interface VerifiedAttachmentViewerProps {
  candidate: ReviewCandidate
  platform: PlatformId
  attachmentKind: AttachmentFileKind
  filename: string
  sha256: string | null
  sizeLabel: string | null
  archivedAt: string | null
  downloadUrl: string | null
  zoom: number
  fitWidth: boolean
  isDemo: boolean
  onSwitchToOnline: () => void
  onOpenFullscreen: () => void
  onDownloadAttachment?: (url: string, filename: string) => void
}

function VerifiedAttachmentViewer({
  candidate,
  platform,
  attachmentKind,
  filename,
  sha256,
  sizeLabel,
  archivedAt,
  downloadUrl,
  zoom,
  fitWidth,
  isDemo,
  onSwitchToOnline,
  onOpenFullscreen,
  onDownloadAttachment
}: VerifiedAttachmentViewerProps) {
  // Verified Original PDF with real verified attachment stream URL
  if (attachmentKind === 'pdf' && downloadUrl) {
    const scaledWidthPx = Math.round(816 * (zoom / 100))
    const scaledMinHeightPx = Math.round(980 * (zoom / 100))

    return (
      <div className="er-pdf-frame-shell">
        <iframe
          src={downloadUrl}
          title={filename}
          className="er-pdf-iframe"
          style={{
            width: fitWidth ? '100%' : `${scaledWidthPx}px`,
            maxWidth: fitWidth ? '100%' : zoom <= 100 ? '100%' : 'none',
            height: `${Math.max(scaledMinHeightPx, 680)}px`
          }}
        />
      </div>
    )
  }

  // Verified Original Image attachment (.png/.jpg/.webp) — render inline zoomable image
  if (attachmentKind === 'image' && downloadUrl) {
    const scaledWidthPx = Math.round(816 * (zoom / 100))
    return (
      <div className="er-pdf-frame-shell" data-testid="image-attachment-viewer">
        <img
          src={downloadUrl}
          alt={filename}
          className="mx-auto block rounded-md bg-white shadow-lg"
          style={{
            width: fitWidth ? '100%' : `${scaledWidthPx}px`,
            maxWidth: fitWidth ? '100%' : zoom <= 100 ? '100%' : 'none',
            height: 'auto'
          }}
        />
      </div>
    )
  }

  // Verified Original Word attachment (.doc/.docx) — clean Word original state, NEVER forge online resume into PDF
  if (attachmentKind === 'word') {
    return (
      <div className="er-attachment-card" data-testid="word-attachment-viewer">
        <div className="mb-4 flex items-start justify-between gap-4 border-b border-[var(--paper-rule)] pb-4">
          <div className="min-w-0">
            <div className="mb-1 inline-flex items-center gap-1.5 rounded bg-status-success-bg px-2 py-0.5 text-[11px] font-medium text-status-success">
              <FileText className="h-3.5 w-3.5" />
              <span>本人原始 Word 附件已核验</span>
            </div>
            <h2 className="mt-1.5 break-all text-[17px] font-bold text-[var(--paper-ink)]">
              {filename}
            </h2>
            <div className="mt-1 flex flex-wrap items-center gap-3 font-mono text-[11.5px] text-[var(--paper-ink-muted)]">
              {sizeLabel && <span>大小：{sizeLabel}</span>}
              {sha256 && <span>SHA-256：{sha256.slice(0, 16)}…</span>}
              {archivedAt && <span>归档于 {formatArchiveTimestamp(archivedAt)}</span>}
            </div>
          </div>
        </div>

        <p className="mb-5 text-[13px] leading-relaxed text-[var(--paper-ink-secondary)]">
          该候选人已归档本人原始 Word 简历文件（<span className="font-mono">{filename}</span>）。
          为遵循策略 2 原件真实性约定，系统完整保留原始 Word 字节供推送知遇与本机下载审阅，
          不会将在线简历伪造转印为 PDF。您可以直接下载原 Word 文件，或一键阅读完整在线简历排版。
        </p>

        <div className="flex flex-wrap items-center gap-2.5">
          {downloadUrl &&
            (onDownloadAttachment ? (
              <button
                type="button"
                onClick={() => onDownloadAttachment(downloadUrl, filename)}
                className="er-btn er-btn-primary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>下载原 Word 文件</span>
              </button>
            ) : (
              <a
                href={downloadUrl}
                download={filename}
                rel="noopener noreferrer"
                className="er-btn er-btn-primary"
              >
                <Download className="h-3.5 w-3.5" />
                <span>下载原 Word 文件</span>
              </a>
            ))}
          <button
            type="button"
            onClick={onSwitchToOnline}
            className="er-btn er-btn-outline"
          >
            <FileText className="h-3.5 w-3.5" />
            <span>阅读在线简历</span>
          </button>
        </div>
      </div>
    )
  }

  // Fallback for Demo Mode verified PDF or non-PDF verified attachment without inline iframe URL
  return (
    <div className="er-attachment-card" data-testid="attachment-fallback-viewer">
      <div className="mb-4 flex items-start justify-between gap-4 border-b border-[var(--paper-rule)] pb-4">
        <div className="min-w-0">
          <div className="mb-1 inline-flex items-center gap-1.5 rounded bg-status-success-bg px-2 py-0.5 text-[11px] font-medium text-status-success">
            <FileText className="h-3.5 w-3.5" />
            <span>
              {isDemo
                ? '演示样例 PDF 原件 · 非候选人真实原件'
                : '本人附件原件已通过 SHA-256 核验'}
            </span>
          </div>
          <h2 className="mt-1.5 break-all text-[17px] font-bold text-[var(--paper-ink)]">
            {filename}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-3 font-mono text-[11.5px] text-[var(--paper-ink-muted)]">
            <span>{platformDisplayLabel(platform)}</span>
            {sizeLabel && <span>{sizeLabel}</span>}
            {sha256 && <span>SHA {sha256.slice(0, 14)}…</span>}
            {archivedAt && <span>归档于 {formatArchiveTimestamp(archivedAt)}</span>}
          </div>
        </div>
      </div>

      <div className="mb-5 space-y-2 text-[13px] leading-relaxed text-[var(--paper-ink-secondary)]">
        <p className="font-medium text-[var(--paper-ink)]">
          {candidate.name}
          {candidate.currentTitle ? ` · ${candidate.currentTitle}` : ''}
          {candidate.company ? `（${candidate.company}）` : ''}
        </p>
        {candidate.summary && <p>{candidate.summary}</p>}
        {candidate.resumeBlocks && candidate.resumeBlocks.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-[var(--paper-rule)] pt-3">
            {candidate.resumeBlocks.map((b, idx) => (
              <div key={idx}>
                <div className="font-semibold text-[var(--paper-ink)]">
                  {b.org} <span className="font-mono text-[11px] font-normal text-[var(--paper-ink-muted)]">({b.period})</span>
                </div>
                <div className="mt-0.5 whitespace-pre-wrap">{b.detail}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        {downloadUrl ? (
          onDownloadAttachment ? (
            <button
              type="button"
              onClick={() => onDownloadAttachment(downloadUrl, filename)}
              className="er-btn er-btn-primary"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载原始附件</span>
            </button>
          ) : (
            <a
              href={downloadUrl}
              download={filename}
              rel="noopener noreferrer"
              className="er-btn er-btn-primary"
            >
              <Download className="h-3.5 w-3.5" />
              <span>下载原始附件</span>
            </a>
          )
        ) : (
          <button
            type="button"
            onClick={onOpenFullscreen}
            className="er-btn er-btn-primary"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>打开原件预览窗口</span>
          </button>
        )}
        <button type="button" onClick={onSwitchToOnline} className="er-btn er-btn-outline">
          切换至在线简历对照
        </button>
      </div>
    </div>
  )
}

/* ============================================================================
   Subcomponent 4: A4 Editorial Paper Online Resume (100% Untruncated)
   ============================================================================ */
interface EditorialOnlineResumePaperProps {
  candidate: ReviewCandidate
  platform: PlatformId
  originalResume: ArchivedOriginalResume | null
  loading: boolean
  error: string | null
  fitWidth: boolean
  activeCitationIndex: number | null
  onRetry?: () => void
  onSwitchToRaw: () => void
}

function EditorialOnlineResumePaper({
  candidate: c,
  platform,
  originalResume,
  loading,
  error,
  fitWidth,
  activeCitationIndex,
  onRetry,
  onSwitchToRaw
}: EditorialOnlineResumePaperProps) {
  if (loading && !originalResume) {
    return (
      <article
        className={`er-resume-paper ${fitWidth ? 'is-fit-width' : ''}`}
        aria-label="正在加载完整在线简历"
      >
        <div className="flex items-center justify-center gap-2.5 py-16 text-[13px] text-[var(--paper-ink-secondary)]">
          <Loader2 className="h-4 w-4 animate-spin text-accent-ai" />
          <span>正在加载 100% 原始在线简历留痕…</span>
        </div>
      </article>
    )
  }

  if (error && !originalResume) {
    return (
      <article
        className={`er-resume-paper ${fitWidth ? 'is-fit-width' : ''}`}
        aria-label="简历读取失败降级视图"
      >
        <div className="er-paper-header">
          <div>
            <h1 className="er-paper-name">{c.name}</h1>
            <div className="er-paper-meta-row">
              <span>{platformDisplayLabel(platform)}</span>
              {c.company && <span>{c.company}</span>}
              {c.currentTitle && <span>{c.currentTitle}</span>}
              {c.city && <span>{c.city}</span>}
            </div>
          </div>
        </div>
        <div className="mb-4 rounded-md border border-status-warning-border bg-status-warning-bg px-3.5 py-2.5 text-[12.5px] text-status-warning">
          完整在线简历详情读取失败：{error}。下方保留基础摘要，未提供字段不作补全。
        </div>
        {c.summary && <p className="er-paper-body mb-4">{c.summary}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {onRetry && (
            <button type="button" onClick={onRetry} className="er-btn er-btn-primary">
              <RefreshCw className="h-3.5 w-3.5" />
              <span>重新读取</span>
            </button>
          )}
          <button type="button" onClick={onSwitchToRaw} className="er-btn er-btn-outline">
            查看可用文本
          </button>
        </div>
      </article>
    )
  }

  if (!originalResume) {
    // Fallback Editorial Paper when 100% structured archive is not yet present (e.g. demo or summary-only round)
    return (
      <article
        className={`er-resume-paper ${fitWidth ? 'is-fit-width' : ''}`}
        aria-label="在线简历纸面视图"
      >
        <div className="er-paper-header">
          <div>
            <h1 className="er-paper-name">{c.name}</h1>
            <div className="er-paper-meta-row">
              {[c.experienceYears, c.education, c.city, c.salary]
                .filter(Boolean)
                .map((item, idx) => (
                  <span key={idx}>{item}</span>
                ))}
            </div>
            {(c.company || c.currentTitle) && (
              <div className="er-paper-meta-row mt-1 font-medium text-[var(--paper-ink)]">
                <span>{[c.company, c.currentTitle].filter(Boolean).join(' · ')}</span>
              </div>
            )}
          </div>
          <div className="er-paper-source-stamp">
            <span className="er-paper-source-badge">
              {platformDisplayLabel(platform)}在线简历摘要
            </span>
            <div>尚未归档完整结构化原文</div>
          </div>
        </div>

        {c.summary && (
          <section className="er-paper-section">
            <div className="er-paper-section-title">
              <span>核心履历摘要</span>
            </div>
            <div className="er-paper-body">
              <CitedText
                text={c.summary}
                evidence={c.evidence}
                activeCitationIndex={activeCitationIndex}
              />
            </div>
          </section>
        )}

        {c.resumeBlocks && c.resumeBlocks.length > 0 && (
          <section className="er-paper-section">
            <div className="er-paper-section-title">
              <span>已提取工作经历</span>
              <span className="er-paper-section-count">{c.resumeBlocks.length} 段</span>
            </div>
            {c.resumeBlocks.map((b, idx) => (
              <div key={`${c.uid}-blk-${idx}`} className="er-paper-entry">
                <div className="er-paper-entry-head">
                  <span className="er-paper-entry-org">{b.org}</span>
                  <span className="er-paper-entry-period">{b.period}</span>
                </div>
                <div className="er-paper-body">
                  <CitedText
                    text={b.detail}
                    evidence={c.evidence}
                    activeCitationIndex={activeCitationIndex}
                  />
                </div>
              </div>
            ))}
          </section>
        )}

        {c.rawResumeText && (
          <section className="er-paper-section">
            <div className="er-paper-section-title">
              <span>已留存简历原文</span>
            </div>
            <div className="er-paper-body">
              <CitedText
                text={c.rawResumeText}
                evidence={c.evidence}
                activeCitationIndex={activeCitationIndex}
              />
            </div>
          </section>
        )}
      </article>
    )
  }

  // Full 100% Untruncated Structured Original Online Resume on A4 Editorial Paper
  const s = originalResume.structured
  const b = s.baseInfo
  const firstWant = s.jobWants[0] ?? null
  const isBossWasmBodyInAdditionalInfo =
    platform === 'boss' &&
    Boolean(s.additionalInfo) &&
    s.workExperiences.every((w) => !w.duty)
  const hasOtherSkillsOrSelfInfo = Boolean(
    s.selfDescr ||
      s.tags.length > 0 ||
      s.languages.length > 0 ||
      s.credentialNames.length > 0 ||
      s.researchExperiences.length > 0 ||
      s.paperAchievements.length > 0
  )
  const hasAnyStructuredBodySection = Boolean(
    s.jobWants.length > 0 ||
      s.intentionSummary ||
      s.brights.length > 0 ||
      s.risks.length > 0 ||
      s.eduExperiences.length > 0 ||
      s.workExperiences.length > 0 ||
      s.projectExperiences.length > 0 ||
      hasOtherSkillsOrSelfInfo ||
      s.additionalInfo
  )
  const trimmedFullText = originalResume.fullText?.trim() ?? ''

  return (
    <article
      className={`er-resume-paper ${fitWidth ? 'is-fit-width' : ''}`}
      aria-label="完整原始在线简历"
    >
      {/* 1. 基本信息 */}
      <div className="er-paper-header">
        <div>
          <h1 className="er-paper-name">{b.name || c.name}</h1>
          <div className="er-paper-meta-row">
            {[
              b.sex,
              b.age ? `${b.age}岁` : null,
              b.workYears || c.experienceYears,
              b.city || c.city,
              b.workStatus
            ]
              .filter(Boolean)
              .map((item, idx) => (
                <span key={idx}>{item}</span>
              ))}
          </div>
          {(b.company || b.title || b.industry || b.salary) && (
            <div className="er-paper-meta-row mt-1.5 font-medium text-[var(--paper-ink)]">
              <span>{[b.company, b.title].filter(Boolean).join(' · ')}</span>
              {b.industry && (
                <span className="font-normal text-[var(--paper-ink-muted)]">{b.industry}</span>
              )}
              {b.salary && (
                <span className="font-normal text-[var(--paper-ink-muted)]">{b.salary}</span>
              )}
            </div>
          )}
          {(b.phone || b.email || b.wechat) && (
            <div
              data-testid="paper-unlocked-contact-row"
              className="er-paper-meta-row mt-1.5 text-[12px] text-[var(--paper-ink)]"
            >
              {b.phone && <span className="font-mono">手机：{b.phone}</span>}
              {b.email && (
                <span className="font-mono">
                  邮箱：{b.email}
                  {b.emailVerified ? ' ✓' : ''}
                </span>
              )}
              {b.wechat && <span className="font-mono">微信：{b.wechat}</span>}
            </div>
          )}
        </div>
        <div className="er-paper-source-stamp">
          <span className="er-paper-source-badge">
            {platformDisplayLabel(platform)}在线简历 · 100% 原始留痕
          </span>
          {originalResume.archivedAt && (
            <div>归档于 {formatArchiveTimestamp(originalResume.archivedAt)}</div>
          )}
          <div className="font-mono text-[10px]">
            SHA {originalResume.responseSha256.slice(0, 12)}
          </div>
        </div>
      </div>

      {/* 2. 求职意向 */}
      {(s.jobWants.length > 0 || s.intentionSummary) && (
        <div className="er-paper-intent-box">
          {firstWant && (
            <>
              <div className="er-intent-kv">
                <span>期望岗位</span>
                <strong>{firstWant.titles.join(' / ') || '未提供'}</strong>
              </div>
              <div className="er-intent-kv">
                <span>期望城市</span>
                <strong>{firstWant.cities.join('、') || '未提供'}</strong>
              </div>
              <div className="er-intent-kv">
                <span>期望薪资</span>
                <strong>{firstWant.salary || '未提供'}</strong>
              </div>
            </>
          )}
          {s.jobWants.slice(1).map((w, idx) => (
            <div key={idx} className="er-intent-kv col-span-full">
              <span>补充求职意向 {idx + 2}</span>
              <strong>
                {[
                  w.titles.join(' / '),
                  w.cities.join('、'),
                  w.industries.join('、'),
                  w.salary
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </strong>
            </div>
          ))}
          {s.intentionSummary && (
            <div className="er-intent-kv col-span-full">
              <span>平台求职状态</span>
              <strong>{s.intentionSummary}</strong>
            </div>
          )}
        </div>
      )}

      {/* 3. 平台亮点 / 风险 */}
      {(s.brights.length > 0 || s.risks.length > 0) && (
        <div className="er-paper-callouts">
          {s.brights.map((item, idx) => (
            <div key={`bright-${idx}`} className="er-paper-callout is-bright">
              <strong className="text-[var(--paper-ink)]">平台亮点：</strong>
              {item}
            </div>
          ))}
          {s.risks.map((item, idx) => (
            <div key={`risk-${idx}`} className="er-paper-callout is-risk">
              <strong className="text-[var(--paper-ink)]">核验提示：</strong>
              {item}
            </div>
          ))}
        </div>
      )}

      {/* 4. 教育经历 (ALL) */}
      {s.eduExperiences.length > 0 && (
        <section className="er-paper-section">
          <div className="er-paper-section-title">
            <span>教育经历</span>
            <span className="er-paper-section-count">{s.eduExperiences.length} 段</span>
          </div>
          {s.eduExperiences.map((edu, idx) => (
            <div key={`edu-${idx}`} className="er-paper-entry">
              <div className="er-paper-entry-head">
                <div>
                  <span className="er-paper-entry-org">
                    <CitedText
                      text={edu.school}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </span>
                  {(edu.major || edu.degree) && (
                    <span className="er-paper-entry-role">
                      <CitedText
                        text={[edu.major, edu.degree].filter(Boolean).join(' · ')}
                        evidence={c.evidence}
                        activeCitationIndex={activeCitationIndex}
                      />
                    </span>
                  )}
                </div>
                {edu.period && <span className="er-paper-entry-period">{edu.period}</span>}
              </div>
              {(edu.isFullTime || edu.tags.length > 0 || edu.tips) && (
                <div className="er-paper-entry-sub">
                  {edu.isFullTime && <span className="er-paper-chip">统招</span>}
                  {edu.tags.map((t, tIdx) => (
                    <span key={tIdx} className="er-paper-chip">
                      {t}
                    </span>
                  ))}
                  {edu.tips && <span>{edu.tips}</span>}
                </div>
              )}
            </div>
          ))}
        </section>
      )}

      {/* 5. 工作经历 (ALL — 100% Untruncated) */}
      {s.workExperiences.length > 0 && (
        <section className="er-paper-section">
          <div className="er-paper-section-title">
            <span>工作经历</span>
            <span className="er-paper-section-count">
              {s.workExperiences.length} 段 · 原文不截断
            </span>
          </div>
          {s.workExperiences.map((w, idx) => (
            <div key={`work-${idx}`} className="er-paper-entry">
              <div className="er-paper-entry-head">
                <div>
                  <span className="er-paper-entry-org">
                    <CitedText
                      text={w.company}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </span>
                  {w.title && (
                    <span className="er-paper-entry-role">
                      <CitedText
                        text={w.title}
                        evidence={c.evidence}
                        activeCitationIndex={activeCitationIndex}
                      />
                    </span>
                  )}
                </div>
                {w.period && (
                  <span className="er-paper-entry-period">
                    {w.period}
                    {w.duration ? ` (${w.duration})` : ''}
                  </span>
                )}
              </div>
              {(w.industry || w.companyScale || w.companyKind || w.subordinate) && (
                <div className="er-paper-entry-sub">
                  {[
                    w.industry,
                    w.companyScale,
                    w.companyKind,
                    w.subordinate ? `下属 ${w.subordinate}` : null
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </div>
              )}
              {w.duty && (
                <div className="er-paper-body">
                  <CitedText
                    text={w.duty}
                    evidence={c.evidence}
                    activeCitationIndex={activeCitationIndex}
                  />
                </div>
              )}
              {w.tips && (
                <div className="mt-1 text-[12px] text-[var(--paper-ink-muted)]">{w.tips}</div>
              )}
            </div>
          ))}
        </section>
      )}

      {/* 6. 项目经历 (ALL — 100% Untruncated) */}
      {s.projectExperiences.length > 0 && (
        <section className="er-paper-section">
          <div className="er-paper-section-title">
            <span>项目经历</span>
            <span className="er-paper-section-count">
              {s.projectExperiences.length} 项 · 原文不截断
            </span>
          </div>
          {s.projectExperiences.map((p, idx) => (
            <div key={`proj-${idx}`} className="er-paper-entry">
              <div className="er-paper-entry-head">
                <div>
                  <span className="er-paper-entry-org">
                    <CitedText
                      text={p.name}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </span>
                  {p.role && <span className="er-paper-entry-role">{p.role}</span>}
                </div>
                {p.period && (
                  <span className="er-paper-entry-period">
                    {p.period}
                    {p.duration ? ` (${p.duration})` : ''}
                  </span>
                )}
              </div>
              {p.company && <div className="er-paper-entry-sub">{p.company}</div>}
              <div className="er-paper-body space-y-1.5">
                {p.descr && (
                  <div>
                    <span className="er-paper-label">项目描述：</span>
                    <CitedText
                      text={p.descr}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </div>
                )}
                {p.duty && (
                  <div>
                    <span className="er-paper-label">个人职责：</span>
                    <CitedText
                      text={p.duty}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </div>
                )}
                {p.achievement && (
                  <div>
                    <span className="er-paper-label">项目业绩：</span>
                    <CitedText
                      text={p.achievement}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </div>
                )}
              </div>
            </div>
          ))}
        </section>
      )}

      {/* 7. 技能与自我评价（含语言、证书、科研、论文与附加信息） */}
      {(hasOtherSkillsOrSelfInfo ||
        (Boolean(s.additionalInfo) && !isBossWasmBodyInAdditionalInfo)) && (
        <section className="er-paper-section">
          <div className="er-paper-section-title">
            <span>专业技能与自我评价</span>
          </div>
          {s.tags.length > 0 && (
            <div className="er-paper-tags">
              {s.tags.map((tag, idx) => (
                <span key={`tag-${idx}`} className="er-paper-tag">
                  {tag}
                </span>
              ))}
            </div>
          )}
          {s.selfDescr && (
            <div className="er-paper-body mb-3">
              <CitedText
                text={s.selfDescr}
                evidence={c.evidence}
                activeCitationIndex={activeCitationIndex}
              />
            </div>
          )}
          <div className="er-paper-body space-y-1.5 text-[12.5px]">
            {s.languages.length > 0 && (
              <div>
                <span className="er-paper-label">语言能力：</span>
                {s.languages.join('、')}
              </div>
            )}
            {s.credentialNames.length > 0 && (
              <div>
                <span className="er-paper-label">资格证书：</span>
                {s.credentialNames.join('、')}
              </div>
            )}
            {s.researchExperiences.length > 0 && (
              <div>
                <div className="er-paper-label">科研经历：</div>
                {s.researchExperiences.map((item, idx) => (
                  <div key={`res-${idx}`}>
                    •{' '}
                    <CitedText
                      text={item}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </div>
                ))}
              </div>
            )}
            {s.paperAchievements.length > 0 && (
              <div>
                <div className="er-paper-label">论文与成果：</div>
                {s.paperAchievements.map((item, idx) => (
                  <div key={`pap-${idx}`}>
                    •{' '}
                    <CitedText
                      text={item}
                      evidence={c.evidence}
                      activeCitationIndex={activeCitationIndex}
                    />
                  </div>
                ))}
              </div>
            )}
            {s.additionalInfo && !isBossWasmBodyInAdditionalInfo && (
              <div className="whitespace-pre-wrap">
                <span className="er-paper-label">附加信息：</span>
                <CitedText
                  text={s.additionalInfo}
                  evidence={c.evidence}
                  activeCitationIndex={activeCitationIndex}
                />
              </div>
            )}
          </div>
        </section>
      )}

      {/* 8. BOSS 在线简历 WASM 完整正文 */}
      {isBossWasmBodyInAdditionalInfo && s.additionalInfo && (
        <section
          className="er-paper-section"
          data-testid="boss-wasm-online-resume-section"
        >
          <div className="er-paper-section-title">
            <span>在线简历完整正文（WASM 还原）</span>
            <span className="er-paper-section-count">原文不截断</span>
          </div>
          <div className="er-paper-body whitespace-pre-wrap">
            <CitedText
              text={s.additionalInfo}
              evidence={c.evidence}
              activeCitationIndex={activeCitationIndex}
            />
          </div>
        </section>
      )}

      {/* 9. 通用空卡片兜底：任何平台若结构化正文区块全空但 fullText 非空，必渲染完整正文 */}
      {!hasAnyStructuredBodySection && trimmedFullText.length > 0 && (
        <section
          className="er-paper-section"
          data-testid="online-resume-fulltext-fallback-section"
        >
          <div className="er-paper-section-title">
            <span>在线简历完整正文</span>
            <span className="er-paper-section-count">原文不截断</span>
          </div>
          <div className="er-paper-body whitespace-pre-wrap">
            <CitedText
              text={originalResume.fullText}
              evidence={c.evidence}
              activeCitationIndex={activeCitationIndex}
            />
          </div>
        </section>
      )}
    </article>
  )
}

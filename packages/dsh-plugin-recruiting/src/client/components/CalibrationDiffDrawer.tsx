import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCompare,
  History,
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
import type {
  AvailableJobOption,
  CalibrationFeedbackItem,
  JobCalibrationStatus,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptRecord,
  PlatformId,
  PlatformKeywordsMap
} from '../../shared/types.js'
import {
  CALIBRATION_PLATFORMS,
  aggregateUnifiedJobs,
  buildAccountScopedJobKey,
  calibrationStatusLabel,
  computeAccountFilterOptions,
  computeLineDiff,
  computePlatformFilterCounts,
  filterUnifiedJobsByAccount,
  filterUnifiedJobsByPlatform,
  formatJobAccountDisplayName,
  mergePlatformKeywords,
  normalizeCalibrationTitleKey,
  parseKeywordsInput,
  resolveSelectionAfterFilterChange,
  resolveSyncTargetForFilter,
  summarizeDiffStats,
  type CalibrationMetrics,
  type PlatformFilterValue,
  type UnifiedJobEntry
} from '../lib/calibration-utils.js'
import type { SaveJobPromptPayload } from '../types.js'

const MAX_PROMPT_LENGTH = 20_000

const PLATFORM_META_BY_ID = Object.fromEntries(
  CALIBRATION_PLATFORMS.map((p) => [p.id, p])
) as Record<PlatformId, (typeof CALIBRATION_PLATFORMS)[number]>

export interface CalibrationDiffDrawerProps {
  open: boolean
  disabledPlatforms?: readonly PlatformId[]
  initialTab?: 'master' | 'diff' | 'history'
  initialPlatformFilter?: PlatformFilterValue
  initialAccountId?: string | null
  isDemoMode: boolean
  items: JobPromptRecord[]
  availableJobs: AvailableJobOption[]
  initialJobTitle?: string | null
  feedbackItems: CalibrationFeedbackItem[]
  metrics: CalibrationMetrics
  syncingLive: boolean
  liveSyncError: string | null
  liveSyncSummary?: string | null
  onSyncLiveJobs: (
    platform?: PlatformId | 'all',
    accountId?: string
  ) => Promise<{ summary?: string | null; error?: string | null } | void>
  onSavePrompt: (jobKey: string, payload: SaveJobPromptPayload) => Promise<JobPromptRecord>
  onDeletePrompt: (jobKey: string) => Promise<void>
  onGeneratePrompt?: (payload: JobPromptGenerateRequest) => Promise<JobPromptGenerateResponse>
  onCalibratePrompt?: (payload: JobPromptCalibrateRequest) => Promise<JobPromptCalibrateResponse>
  onRollbackPrompt?: (jobKey: string, version: number) => Promise<JobPromptRecord>
  onHandoffToBot?: (jobTitle: string, record: JobPromptRecord | null) => Promise<void>
  onClose: () => void
}

function buildMasterJobKey(jobTitle: string): string {
  const norm = normalizeCalibrationTitleKey(jobTitle)
  const slug = norm
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  let hash = 0
  for (let i = 0; i < norm.length; i += 1) {
    hash = (hash * 31 + norm.charCodeAt(i)) >>> 0
  }
  return `all:title:${slug || 'job'}-${hash.toString(16).padStart(8, '0')}`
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
  initialTab = 'master',
  initialPlatformFilter = 'all',
  initialAccountId = null,
  isDemoMode,
  items,
  availableJobs,
  initialJobTitle = null,
  feedbackItems,
  metrics,
  syncingLive,
  liveSyncError,
  liveSyncSummary = null,
  onSyncLiveJobs,
  onSavePrompt,
  onDeletePrompt,
  onGeneratePrompt,
  onCalibratePrompt,
  onRollbackPrompt,
  onHandoffToBot,
  onClose
}: CalibrationDiffDrawerProps) {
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
  const [diffDraftPrompt, setDiffDraftPrompt] = useState('')
  const [editingDiffFinal, setEditingDiffFinal] = useState(false)
  const [applySuggestedKeywords, setApplySuggestedKeywords] = useState(true)

  // Save/rollback status
  const [saving, setSaving] = useState(false)
  const [rollingBackVersion, setRollingBackVersion] = useState<number | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [infoMsg, setInfoMsg] = useState<string | null>(null)

  // Deduplicate all jobs into unified job entries (1 master prompt per jobTitle)
  const unifiedJobs = useMemo<UnifiedJobEntry[]>(
    () => aggregateUnifiedJobs(items, availableJobs),
    [items, availableJobs]
  )

  const platformCounts = useMemo(
    () => computePlatformFilterCounts(unifiedJobs),
    [unifiedJobs]
  )

  const platformFilteredJobs = useMemo(
    () => filterUnifiedJobsByPlatform(unifiedJobs, platformFilter),
    [unifiedJobs, platformFilter]
  )

  const accountFilterOptions = useMemo(
    () => computeAccountFilterOptions(unifiedJobs, platformFilter),
    [unifiedJobs, platformFilter]
  )

  const filteredJobs = useMemo(
    () =>
      accountFilterOptions.length >= 2
        ? filterUnifiedJobsByAccount(platformFilteredJobs, accountFilter)
        : platformFilteredJobs,
    [platformFilteredJobs, accountFilterOptions.length, accountFilter]
  )

  // Look up selectedEntry across all unifiedJobs so switching platform filters NEVER drops unsaved edits
  const selectedEntry = useMemo(
    () =>
      unifiedJobs.find(
        (j) => j.entryKey === selectedNormTitle || j.normTitle === selectedNormTitle
      ) ??
      filteredJobs[0] ??
      unifiedJobs[0] ??
      null,
    [unifiedJobs, filteredJobs, selectedNormTitle]
  )

  const activeRecord = selectedEntry?.masterRecord ?? selectedEntry?.legacyRecord ?? null
  const activeJobTitle = addingManual
    ? manualTitle.trim()
    : selectedEntry?.jobTitle ?? initialJobTitle?.trim() ?? ''
  const activeJobKey =
    activeRecord?.jobKey ??
    (selectedEntry?.scopedPlatform
      ? buildAccountScopedJobKey(
          selectedEntry.scopedPlatform,
          selectedEntry.accountId,
          selectedEntry.jobId,
          activeJobTitle || 'job'
        )
      : buildMasterJobKey(activeJobTitle || 'job'))
  const prevOpenRef = useRef(false)
  const lastSyncedRecordRef = useRef<string | null>(null)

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

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    setActiveTab(initialTab)
    setPlatformFilter(initialPlatformFilter)
    setAccountFilter(initialAccountId?.trim() || 'all')
    setErrorMsg(null)
    setInfoMsg(null)
    setDiffResult(null)
    setEditingDiffFinal(false)
    lastSyncedRecordRef.current = null

    if (initialJobTitle?.trim()) {
      const norm = normalizeCalibrationTitleKey(initialJobTitle)
      const hit =
        (initialAccountId?.trim()
          ? unifiedJobs.find(
              (j) =>
                j.normTitle === norm &&
                (j.accountId ?? 'default') === initialAccountId.trim() &&
                (initialPlatformFilter === 'all' ||
                  initialPlatformFilter === 'manual' ||
                  j.scopedPlatform === initialPlatformFilter ||
                  j.platforms.includes(initialPlatformFilter))
            )
          : undefined) ??
        unifiedJobs.find((j) => j.normTitle === norm)
      if (hit) {
        setSelectedNormTitle(hit.entryKey)
        setAddingManual(false)
      } else {
        setManualTitle(initialJobTitle.trim())
        setAddingManual(true)
      }
    } else if (unifiedJobs.length > 0) {
      setSelectedNormTitle((prev) =>
        prev && unifiedJobs.some((j) => j.entryKey === prev || j.normTitle === prev)
          ? prev
          : unifiedJobs[0]!.entryKey
      )
      setAddingManual(false)
    } else {
      setAddingManual(true)
    }
  }, [open, initialTab, initialPlatformFilter, initialAccountId, initialJobTitle, unifiedJobs])

  // Sync editor fields when selected job changes
  useEffect(() => {
    if (!open || addingManual) return
    const syncStamp = activeRecord
      ? `${activeRecord.jobKey}@${activeRecord.updatedAt}`
      : `empty:${selectedEntry?.entryKey ?? ''}`
    if (lastSyncedRecordRef.current === syncStamp) return
    lastSyncedRecordRef.current = syncStamp
    setDraftPrompt(activeRecord?.prompt ?? '')
    setKeywordInputs({
      liepin: (activeRecord?.platformKeywords?.liepin ?? []).join('、'),
      boss: (activeRecord?.platformKeywords?.boss ?? []).join('、'),
      zhilian: (activeRecord?.platformKeywords?.zhilian ?? []).join('、'),
      '51job': (activeRecord?.platformKeywords?.['51job'] ?? []).join('、')
    })
    setDiffResult(null)
    setDiffDraftPrompt('')
    setEditingDiffFinal(false)
    setErrorMsg(null)
    setInfoMsg(null)
  }, [open, addingManual, activeRecord, selectedEntry?.entryKey])

  const currentPlatformKeywords = useMemo<PlatformKeywordsMap>(() => {
    const out: PlatformKeywordsMap = {}
    for (const { id } of CALIBRATION_PLATFORMS) {
      const parsed = parseKeywordsInput(keywordInputs[id] ?? '')
      if (parsed.length > 0) out[id] = parsed
    }
    return out
  }, [keywordInputs])

  const diffLines = useMemo(
    () => (diffResult ? computeLineDiff(draftPrompt, diffDraftPrompt) : []),
    [diffResult, draftPrompt, diffDraftPrompt]
  )
  const diffStats = useMemo(() => summarizeDiffStats(diffLines), [diffLines])

  const jobFeedbackItems = feedbackItems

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
    setSaving(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const isScopedAccountJob = Boolean(!addingManual && selectedEntry?.scopedPlatform)
      const targetKey = isScopedAccountJob
        ? activeRecord?.jobKey ??
          buildAccountScopedJobKey(
            selectedEntry!.scopedPlatform!,
            selectedEntry!.accountId,
            selectedEntry!.jobId,
            title
          )
        : buildMasterJobKey(title)
      const saved = await onSavePrompt(targetKey, {
        platform: isScopedAccountJob ? selectedEntry!.scopedPlatform! : 'all',
        ...(isScopedAccountJob
          ? {
              accountId: selectedEntry!.accountId ?? 'default',
              accountLabel: selectedEntry!.accountLabel ?? null,
              accountName: selectedEntry!.accountName ?? null,
              jobId: selectedEntry!.jobId ?? null
            }
          : { jobId: null }),
        jobTitle: title,
        prompt: nextPrompt,
        platformKeywords: overrides?.platformKeywords ?? currentPlatformKeywords,
        calibrationStatus: overrides?.calibrationStatus,
        revisionSummary: overrides?.revisionSummary,
        feedbackCount: overrides?.feedbackCount
      })
      const wasManualCreate = addingManual
      setAddingManual(false)
      setSelectedNormTitle(
        isScopedAccountJob && selectedEntry
          ? selectedEntry.entryKey
          : normalizeCalibrationTitleKey(saved.jobTitle)
      )
      if (wasManualCreate && platformFilter !== 'all' && platformFilter !== 'manual') {
        setPlatformFilter('all')
      }
      setDraftPrompt(saved.prompt)
      setDiffResult(null)
      setEditingDiffFinal(false)
      const accountSuffix = isScopedAccountJob && selectedEntry
        ? `（${PLATFORM_META_BY_ID[selectedEntry.scopedPlatform!].label}·${formatJobAccountDisplayName(selectedEntry)} 独立口径）`
        : '（四平台 Bot 自动装配生效）'
      setInfoMsg(
        `已保存「${saved.jobTitle}」岗位画像 v${saved.version ?? 1}${accountSuffix}`
      )
      return saved
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      setSaving(false)
    }
  }

  const handleAiGenerateOrPolish = async () => {
    if (!onGeneratePrompt) return
    const title = activeJobTitle.trim()
    if (!title) {
      setErrorMsg('请先输入岗位名称。')
      return
    }
    setGenerating(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const res = await onGeneratePrompt({
        jobTitle: title,
        platform: 'all',
        currentPrompt: draftPrompt,
        extraHint: extraHint.trim() || undefined
      })
      setDraftPrompt(res.prompt)
      setInfoMsg(
        `已由 ${res.model} ${res.mode === 'polish' ? '润色' : '起草'}主画像草稿，请核对后点击「保存主画像」。`
      )
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setGenerating(false)
    }
  }

  const handleRunCalibrationDiff = async () => {
    if (!onCalibratePrompt) return
    const title = activeJobTitle.trim()
    if (!title) {
      setErrorMsg('请先选择或输入岗位名称。')
      return
    }
    if (jobFeedbackItems.length === 0 && !extraHint.trim()) {
      setErrorMsg('请先在审阅台对至少 1 名候选人标注「误报/漏报/认同」，或填写一句补充纠偏说明。')
      return
    }
    setCalibrating(true)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const res = await onCalibratePrompt({
        jobKey: activeJobKey,
        jobTitle: title,
        currentPrompt: draftPrompt,
        currentPlatformKeywords: currentPlatformKeywords,
        feedbackItems: jobFeedbackItems,
        extraHint: extraHint.trim() || undefined
      })
      setDiffResult(res)
      setDiffDraftPrompt(res.revisedPrompt)
      setEditingDiffFinal(false)
      setApplySuggestedKeywords(true)
      setActiveTab('diff')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setCalibrating(false)
    }
  }

  const handleConfirmDiffApply = async () => {
    if (!diffResult) return
    const mergedKws =
      applySuggestedKeywords && diffResult.suggestedPlatformKeywords
        ? mergePlatformKeywords(currentPlatformKeywords, diffResult.suggestedPlatformKeywords)
        : currentPlatformKeywords
    const saved = await handleSaveMaster({
      prompt: diffDraftPrompt,
      platformKeywords: mergedKws,
      calibrationStatus: activeRecord?.calibrationStatus === 'calibrated' ? 'calibrated' : 'calibrating',
      revisionSummary: diffResult.changeSummary.slice(0, 2).join('；'),
      feedbackCount: diffResult.usedFeedbackCount
    })
    if (saved) {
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
    setRollingBackVersion(targetVersion)
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const restored = await onRollbackPrompt(activeRecord.jobKey, targetVersion)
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
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setRollingBackVersion(null)
    }
  }

  const handleMarkCalibratedAndHandoff = async () => {
    const saved = await handleSaveMaster({
      calibrationStatus: 'calibrated',
      revisionSummary: '定稿放行并移交 Bot 常态寻聘'
    })
    if (saved && onHandoffToBot) {
      await onHandoffToBot(saved.jobTitle, saved)
      onClose()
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
    const nextFiltered = filterUnifiedJobsByPlatform(unifiedJobs, nextFilter)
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

  const handleSelectAccountFilter = (nextAccountId: string) => {
    setAccountFilter(nextAccountId)
    const nextFiltered = filterUnifiedJobsByAccount(platformFilteredJobs, nextAccountId)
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

  const handleTriggerSyncLiveJobs = async (overrideTarget?: PlatformId | 'all') => {
    const target = overrideTarget ?? syncTarget
    setErrorMsg(null)
    setInfoMsg(null)
    try {
      const scopedAccount =
        target !== 'all' && accountFilter !== 'all' ? accountFilter : undefined
      const res = await onSyncLiveJobs(target, scopedAccount)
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

  const disabledPlatformSet = new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms))
  const enabledCalibrationPlatforms = CALIBRATION_PLATFORMS.filter(
    (p) => !disabledPlatformSet.has(p.id)
  )
  const visibleCalibrationPlatforms =
    enabledCalibrationPlatforms.length > 0 ? enabledCalibrationPlatforms : CALIBRATION_PLATFORMS

  const filterOptions: Array<{ id: PlatformFilterValue; label: string; count: number }> = [
    { id: 'all', label: '全部', count: platformCounts.all },
    ...visibleCalibrationPlatforms.map((p) => ({
      id: p.id as PlatformFilterValue,
      label: p.label,
      count: platformCounts[p.id]
    })),
    ...(platformCounts.manual > 0
      ? [{ id: 'manual' as PlatformFilterValue, label: '手动', count: platformCounts.manual }]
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
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border-subtle bg-bg-subtle px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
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
              disabled={syncingLive}
              data-testid="sync-live-jobs-btn"
              data-sync-target={syncTarget}
              onClick={() => void handleTriggerSyncLiveJobs()}
              className="er-btn er-btn-sm er-btn-outline"
              title={
                syncTargetMeta
                  ? `仅从 ${syncTargetMeta.fullLabel} 同步最新在招岗位清单`
                  : '同步全部当前在线平台的在招岗位清单（自动跳过离线平台）'
              }
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingLive ? 'animate-spin' : ''}`} />
              <span>{syncTargetMeta ? `同步 ${syncTargetMeta.label} 在招岗` : '同步在招岗'}</span>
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

        {/* Main 2-Pane Body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Unified Job List */}
          <aside className="flex min-h-0 w-[268px] shrink-0 flex-col overflow-hidden border-r border-border-subtle bg-bg-subtle/60">
            <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-3 py-2">
              <span className="text-[11px] font-semibold text-text-muted">
                岗位主画像（{filteredJobs.length}
                {platformFilter !== 'all' ? `/${unifiedJobs.length}` : ''}）
              </span>
              <button
                type="button"
                data-testid="add-manual-job-btn"
                onClick={() => {
                  setAddingManual(true)
                  setManualTitle('')
                  setDraftPrompt('')
                  setKeywordInputs({ liepin: '', boss: '', zhilian: '', '51job': '' })
                  setDiffResult(null)
                  setActiveTab('master')
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-accent-ai hover:bg-accent-ai-soft"
              >
                <Plus className="h-3 w-3" />
                <span>新建岗位</span>
              </button>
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

            {/* Compact Secondary Account Filter Strip (only shown when selected platform has >= 2 accounts) */}
            {accountFilterOptions.length >= 2 && syncTargetMeta && (
              <div
                className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle bg-bg-canvas/50 px-2.5 py-1.5"
                role="group"
                aria-label="按账号筛选岗位"
                data-testid="calibration-account-filter-strip"
              >
                <button
                  type="button"
                  aria-pressed={accountFilter === 'all'}
                  data-testid="calibration-account-filter-all"
                  onClick={() => handleSelectAccountFilter('all')}
                  className={`er-cal-filter-pill ${accountFilter === 'all' ? 'is-active' : ''}`}
                >
                  <span>全部 {syncTargetMeta.label}</span>
                  <span className="er-cal-filter-count">{platformFilteredJobs.length}</span>
                </button>
                {accountFilterOptions.map((acc) => {
                  const active = accountFilter === acc.accountId
                  return (
                    <button
                      key={acc.accountId}
                      type="button"
                      aria-pressed={active}
                      data-testid={`calibration-account-filter-${acc.accountId}`}
                      onClick={() => handleSelectAccountFilter(acc.accountId)}
                      className={`er-cal-filter-pill ${active ? 'is-active' : ''}`}
                    >
                      <span>{acc.label}</span>
                      <span className="er-cal-filter-count">{acc.count}</span>
                    </button>
                  )
                })}
              </div>
            )}

            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              {filteredJobs.length === 0 ? (
                <div
                  className="rounded-lg border border-dashed border-border-default px-3 py-6 text-center text-[11.5px] text-text-muted"
                  data-testid="calibration-filtered-empty"
                >
                  <p>
                    {platformFilter === 'manual'
                      ? '暂无纯手动新建岗位'
                      : syncTargetMeta
                        ? `${syncTargetMeta.fullLabel} 暂无已同步岗位`
                        : '暂无岗位，可同步在招岗或手动新建'}
                  </p>
                  <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5">
                    {syncTargetMeta && (
                      <button
                        type="button"
                        disabled={syncingLive}
                        onClick={() => void handleTriggerSyncLiveJobs(syncTargetMeta.id)}
                        className="er-btn er-btn-sm er-btn-outline"
                      >
                        <RefreshCw className={`h-3 w-3 ${syncingLive ? 'animate-spin' : ''}`} />
                        <span>同步 {syncTargetMeta.label}</span>
                      </button>
                    )}
                    {platformFilter !== 'all' && (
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
                  const scopedAccountDisplay = job.scopedPlatform
                    ? formatJobAccountDisplayName(job)
                    : null
                  return (
                    <button
                      key={job.entryKey}
                      type="button"
                      data-testid={`calibration-job-card-${job.entryKey}`}
                      onClick={() => {
                        setAddingManual(false)
                        setSelectedNormTitle(job.entryKey)
                      }}
                      className={`w-full rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        isSelected
                          ? 'border-accent-ai-border bg-accent-ai-soft/70 text-text-primary'
                          : 'border-transparent bg-transparent text-text-secondary hover:bg-bg-canvas'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="truncate text-[12.5px] font-medium text-text-primary">
                          {job.jobTitle}
                        </span>
                        {job.version > 0 && (
                          <span className="shrink-0 font-mono text-[10px] text-text-muted">
                            v{job.version}
                          </span>
                        )}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {job.platforms.length > 0 ? (
                          job.platforms.map((pid) => {
                            const meta = PLATFORM_META_BY_ID[pid]
                            const isActiveOnline = job.platformStatus[pid] === 'active'
                            const badgeText =
                              job.scopedPlatform === pid && scopedAccountDisplay
                                ? `${meta.label}·${scopedAccountDisplay}`
                                : meta.badge
                            return (
                              <span
                                key={pid}
                                data-testid={`job-platform-badge-${pid}`}
                                title={`${meta.fullLabel}${scopedAccountDisplay ? ` · ${scopedAccountDisplay}` : ''}${isActiveOnline ? '（已同步在招）' : job.platformStatus[pid] === 'offline' ? '（已下架）' : ''}`}
                                className={`er-plat-badge er-plat-badge-${pid}`}
                              >
                                {badgeText}
                              </span>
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
                <div className="flex items-center gap-2 text-[11px] text-text-muted">
                  <span>
                    本轮已校准 <strong className="text-text-primary">{metrics.calibratedCount}</strong> 人
                    {metrics.agreementRate !== null ? ` · 一致率 ${metrics.agreementRate}%` : ''}
                  </span>
                </div>
              )}
            </div>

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
                {errorMsg && (
                  <div className="flex items-center gap-1.5 text-status-danger" data-testid="calibration-error">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}
                {infoMsg && (
                  <div className="flex items-center gap-1.5 text-status-success" data-testid="calibration-info">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    <span>{infoMsg}</span>
                  </div>
                )}
              </div>
            )}

            {/* Tab Content */}
            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {activeTab === 'master' && (
                <div className="space-y-3">
                  {addingManual ? (
                    <div>
                      <label className="mb-1 block text-[11.5px] font-medium text-text-secondary">
                        新岗位名称（创建后全平台共享同一份主画像，默认标注为「手动」）
                      </label>
                      <input
                        type="text"
                        value={manualTitle}
                        onChange={(e) => setManualTitle(e.target.value)}
                        placeholder="例如：高级嵌入式软件工程师 / 量子测控硬件工程师"
                        className="w-full rounded-lg border border-border-default bg-bg-subtle px-3 py-2 text-[13px] text-text-primary focus:border-accent-ai focus:outline-none"
                      />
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
                                <span
                                  key={pid}
                                  className={`er-plat-badge er-plat-badge-${pid}`}
                                >
                                  {selectedEntry.scopedPlatform === pid
                                    ? `${PLATFORM_META_BY_ID[pid].label}·${formatJobAccountDisplayName(selectedEntry)}`
                                    : PLATFORM_META_BY_ID[pid].badge}
                                </span>
                              ))
                            ) : (
                              <span className="er-plat-badge er-plat-badge-manual">手动</span>
                            )}
                          </div>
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
                      <span className="text-[11px] text-text-muted">
                        已配置{' '}
                        {visibleCalibrationPlatforms.filter((p) => (currentPlatformKeywords[p.id]?.length ?? 0) > 0).length}
                        /{visibleCalibrationPlatforms.length} 平台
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
                                placeholder={`例如：FPGA、高速PCB、科学仪器`}
                                className="w-full rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] text-text-primary focus:border-accent-ai focus:outline-none"
                              />
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {activeTab === 'diff' && (
                <div className="space-y-3">
                  {/* Calibration Input Summary */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-subtle/60 p-3">
                    <div className="text-[12px] text-text-secondary">
                      本轮待反哺样本：<strong className="text-text-primary">{jobFeedbackItems.length}</strong> 条
                      （误报 <strong className="text-rose-400">{metrics.falsePositiveCount}</strong> · 漏报{' '}
                      <strong className="text-amber-400">{metrics.falseNegativeCount}</strong> · 认同{' '}
                      <strong className="text-emerald-400">{metrics.alignedCount}</strong>）
                    </div>
                    <button
                      type="button"
                      disabled={calibrating}
                      onClick={() => void handleRunCalibrationDiff()}
                      className="er-btn er-btn-sm er-btn-primary"
                    >
                      {calibrating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitCompare className="h-3.5 w-3.5" />
                      )}
                      <span>{diffResult ? '重新生成 Diff' : '立即生成修订建议与 Diff'}</span>
                    </button>
                  </div>

                  {!diffResult ? (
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
                          <span>AI 修订要点摘要（{diffResult.model}）</span>
                          <span className="font-mono text-[11px] font-normal text-text-muted">
                            <span className="text-emerald-400">+{diffStats.added}</span> /{' '}
                            <span className="text-rose-400">-{diffStats.removed}</span> 行
                          </span>
                        </div>
                        <ul className="list-disc space-y-1 pl-4 text-[12px] text-text-secondary">
                          {diffResult.changeSummary.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>

                      {/* Suggested Platform Keywords */}
                      {diffResult.suggestedPlatformKeywords &&
                        Object.keys(diffResult.suggestedPlatformKeywords).length > 0 && (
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
                                {Object.entries(diffResult.suggestedPlatformKeywords)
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
                          value={diffDraftPrompt}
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

                      {/* HITL Confirm / Discard */}
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setDiffResult(null)
                            setEditingDiffFinal(false)
                          }}
                          className="er-btn er-btn-sm er-btn-ghost"
                        >
                          放弃草稿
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
                          <span>确认生效（保存为 v{(activeRecord?.version ?? 0) + 1}）</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {activeTab === 'history' && (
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

            {/* Sticky Footer Actions */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border-subtle bg-bg-subtle px-4 py-2.5">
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
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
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
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

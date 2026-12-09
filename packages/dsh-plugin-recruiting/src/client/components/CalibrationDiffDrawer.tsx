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
  calibrationStatusLabel,
  computeLineDiff,
  mergePlatformKeywords,
  parseKeywordsInput,
  summarizeDiffStats,
  type CalibrationMetrics
} from '../lib/calibration-utils.js'
import type { SaveJobPromptPayload } from '../types.js'

const MAX_PROMPT_LENGTH = 20_000

export interface CalibrationDiffDrawerProps {
  open: boolean
  initialTab?: 'master' | 'diff' | 'history'
  isDemoMode: boolean
  items: JobPromptRecord[]
  availableJobs: AvailableJobOption[]
  initialJobTitle?: string | null
  feedbackItems: CalibrationFeedbackItem[]
  metrics: CalibrationMetrics
  syncingLive: boolean
  liveSyncError: string | null
  onSyncLiveJobs: (platform?: PlatformId) => Promise<void>
  onSavePrompt: (jobKey: string, payload: SaveJobPromptPayload) => Promise<JobPromptRecord>
  onDeletePrompt: (jobKey: string) => Promise<void>
  onGeneratePrompt?: (payload: JobPromptGenerateRequest) => Promise<JobPromptGenerateResponse>
  onCalibratePrompt?: (payload: JobPromptCalibrateRequest) => Promise<JobPromptCalibrateResponse>
  onRollbackPrompt?: (jobKey: string, version: number) => Promise<JobPromptRecord>
  onHandoffToBot?: (jobTitle: string, record: JobPromptRecord | null) => Promise<void>
  onClose: () => void
}

function normalizeTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function buildMasterJobKey(jobTitle: string): string {
  const norm = normalizeTitleKey(jobTitle)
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

interface UnifiedJobEntry {
  normTitle: string
  jobTitle: string
  masterRecord: JobPromptRecord | null
  legacyRecord: JobPromptRecord | null
  hasPrompt: boolean
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string | null
}

export function CalibrationDiffDrawer({
  open,
  initialTab = 'master',
  isDemoMode,
  items,
  availableJobs,
  initialJobTitle = null,
  feedbackItems,
  metrics,
  syncingLive,
  liveSyncError,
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
  const [selectedNormTitle, setSelectedNormTitle] = useState<string | null>(null)
  const [addingManual, setAddingManual] = useState(false)
  const [manualTitle, setManualTitle] = useState('')

  // Master prompt editor state
  const [draftPrompt, setDraftPrompt] = useState('')
  const [keywordsOpen, setKeywordsOpen] = useState(false)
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
  const unifiedJobs = useMemo<UnifiedJobEntry[]>(() => {
    const map = new Map<string, UnifiedJobEntry>()
    const ensure = (jobTitle: string): UnifiedJobEntry | null => {
      const clean = jobTitle.trim()
      if (!clean) return null
      const norm = normalizeTitleKey(clean)
      let entry = map.get(norm)
      if (!entry) {
        entry = {
          normTitle: norm,
          jobTitle: clean,
          masterRecord: null,
          legacyRecord: null,
          hasPrompt: false,
          calibrationStatus: 'draft',
          version: 0,
          updatedAt: null
        }
        map.set(norm, entry)
      }
      return entry
    }

    for (const item of items) {
      const entry = ensure(item.jobTitle)
      if (!entry) continue
      if (item.platform === 'all') {
        entry.masterRecord = item
      } else if (
        !entry.legacyRecord ||
        Date.parse(item.updatedAt) > Date.parse(entry.legacyRecord.updatedAt)
      ) {
        entry.legacyRecord = item
      }
    }
    for (const opt of availableJobs) {
      ensure(opt.jobTitle)
    }

    for (const entry of map.values()) {
      const primary = entry.masterRecord ?? entry.legacyRecord
      entry.hasPrompt = Boolean(primary && primary.prompt.trim().length > 0)
      entry.calibrationStatus =
        primary?.calibrationStatus ?? (entry.hasPrompt ? 'calibrating' : 'draft')
      entry.version = primary?.version ?? (entry.hasPrompt ? 1 : 0)
      entry.updatedAt = primary?.updatedAt ?? null
    }

    const rank = (s: JobCalibrationStatus) => (s === 'calibrating' ? 0 : s === 'calibrated' ? 1 : 2)
    return [...map.values()].sort((a, b) => {
      if (a.hasPrompt !== b.hasPrompt) return a.hasPrompt ? -1 : 1
      const rDiff = rank(a.calibrationStatus) - rank(b.calibrationStatus)
      if (rDiff !== 0) return rDiff
      return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
    })
  }, [items, availableJobs])

  const selectedEntry = useMemo(
    () => unifiedJobs.find((j) => j.normTitle === selectedNormTitle) ?? unifiedJobs[0] ?? null,
    [unifiedJobs, selectedNormTitle]
  )

  const activeRecord = selectedEntry?.masterRecord ?? selectedEntry?.legacyRecord ?? null
  const activeJobTitle = addingManual
    ? manualTitle.trim()
    : selectedEntry?.jobTitle ?? initialJobTitle?.trim() ?? ''
  const activeJobKey = selectedEntry?.masterRecord?.jobKey ?? buildMasterJobKey(activeJobTitle || 'job')
  const prevOpenRef = useRef(false)
  const lastSyncedRecordRef = useRef<string | null>(null)

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current
    prevOpenRef.current = open
    if (!justOpened) return
    setActiveTab(initialTab)
    setErrorMsg(null)
    setInfoMsg(null)
    setDiffResult(null)
    setEditingDiffFinal(false)
    lastSyncedRecordRef.current = null

    if (initialJobTitle?.trim()) {
      const norm = normalizeTitleKey(initialJobTitle)
      const hit = unifiedJobs.find((j) => j.normTitle === norm)
      if (hit) {
        setSelectedNormTitle(hit.normTitle)
        setAddingManual(false)
      } else {
        setManualTitle(initialJobTitle.trim())
        setAddingManual(true)
      }
    } else if (unifiedJobs.length > 0) {
      setSelectedNormTitle((prev) =>
        prev && unifiedJobs.some((j) => j.normTitle === prev) ? prev : unifiedJobs[0]!.normTitle
      )
      setAddingManual(false)
    } else {
      setAddingManual(true)
    }
  }, [open, initialTab, initialJobTitle, unifiedJobs])

  // Sync editor fields when selected job changes
  useEffect(() => {
    if (!open || addingManual) return
    const syncStamp = activeRecord ? `${activeRecord.jobKey}@${activeRecord.updatedAt}` : `empty:${selectedEntry?.normTitle ?? ''}`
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
  }, [open, addingManual, activeRecord, selectedEntry?.normTitle])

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
      const targetKey = buildMasterJobKey(title)
      const saved = await onSavePrompt(targetKey, {
        platform: 'all',
        jobId: null,
        jobTitle: title,
        prompt: nextPrompt,
        platformKeywords: overrides?.platformKeywords ?? currentPlatformKeywords,
        calibrationStatus: overrides?.calibrationStatus,
        revisionSummary: overrides?.revisionSummary,
        feedbackCount: overrides?.feedbackCount
      })
      setAddingManual(false)
      setSelectedNormTitle(normalizeTitleKey(saved.jobTitle))
      setDraftPrompt(saved.prompt)
      setDiffResult(null)
      setEditingDiffFinal(false)
      setInfoMsg(
        `已保存「${saved.jobTitle}」通用主画像 v${saved.version ?? 1}（四平台 Bot 自动装配生效）`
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
              onClick={() => void onSyncLiveJobs('liepin')}
              className="er-btn er-btn-sm er-btn-outline"
              title="从平台同步最新在招岗位清单"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingLive ? 'animate-spin' : ''}`} />
              <span>同步在招岗</span>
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
          <aside className="flex min-h-0 w-[248px] shrink-0 flex-col overflow-hidden border-r border-border-subtle bg-bg-subtle/60">
            <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-3 py-2">
              <span className="text-[11px] font-semibold text-text-muted">
                岗位主画像（{unifiedJobs.length}）
              </span>
              <button
                type="button"
                onClick={() => {
                  setAddingManual(true)
                  setManualTitle('')
                  setDraftPrompt('')
                  setDiffResult(null)
                  setActiveTab('master')
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-accent-ai hover:bg-accent-ai-soft"
              >
                <Plus className="h-3 w-3" />
                <span>新建岗位</span>
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
              {unifiedJobs.map((job) => {
                const isSelected = !addingManual && selectedEntry?.normTitle === job.normTitle
                return (
                  <button
                    key={job.normTitle}
                    type="button"
                    onClick={() => {
                      setAddingManual(false)
                      setSelectedNormTitle(job.normTitle)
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
                    <div className="mt-1 flex items-center justify-between gap-1 text-[10.5px]">
                      <span
                        className={`rounded px-1.5 py-0.5 font-medium ${
                          job.calibrationStatus === 'calibrated'
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : job.calibrationStatus === 'calibrating'
                              ? 'bg-amber-500/15 text-amber-400'
                              : 'bg-bg-inset text-text-muted'
                        }`}
                      >
                        {calibrationStatusLabel(job.calibrationStatus)}
                      </span>
                      <span className="text-text-muted">{formatDateTime(job.updatedAt)}</span>
                    </div>
                  </button>
                )
              })}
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
            {(liveSyncError || errorMsg || infoMsg) && (
              <div className="space-y-1 border-b border-border-subtle px-4 py-2 text-[12px]">
                {liveSyncError && (
                  <div className="flex items-center gap-1.5 text-amber-400">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{liveSyncError}</span>
                  </div>
                )}
                {errorMsg && (
                  <div className="flex items-center gap-1.5 text-rose-400" data-testid="calibration-error">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}
                {infoMsg && (
                  <div className="flex items-center gap-1.5 text-emerald-400" data-testid="calibration-info">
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
                        新岗位名称（创建后全平台共享同一份主画像）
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
                    selectedEntry?.legacyRecord &&
                    !selectedEntry.masterRecord && (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-300">
                        检测到该岗位为旧版单平台提示词，已自动载入正文；点击「保存主画像」将无损升级为四平台共享主画像。
                      </div>
                    )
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
                      rows={11}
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
                        <span>四平台极简检索关键词覆盖（可选，留空即继承主画像）</span>
                      </span>
                      <span className="text-[11px] text-text-muted">
                        已配置{' '}
                        {CALIBRATION_PLATFORMS.filter((p) => (currentPlatformKeywords[p.id]?.length ?? 0) > 0).length}
                        /4 平台
                      </span>
                    </button>
                    {keywordsOpen && (
                      <div className="grid grid-cols-1 gap-2.5 border-t border-border-subtle p-3 md:grid-cols-2">
                        {CALIBRATION_PLATFORMS.map(({ id, label }) => (
                          <div key={id}>
                            <label className="mb-1 block text-[11px] font-medium text-text-secondary">
                              {label} 补充检索词（顿号或逗号分隔）
                            </label>
                            <input
                              type="text"
                              value={keywordInputs[id]}
                              onChange={(e) =>
                                setKeywordInputs((prev) => ({ ...prev, [id]: e.target.value }))
                              }
                              placeholder={`例如：FPGA、高速PCB、科学仪器`}
                              className="w-full rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] text-text-primary focus:border-accent-ai focus:outline-none"
                            />
                          </div>
                        ))}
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

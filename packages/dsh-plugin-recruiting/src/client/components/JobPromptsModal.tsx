import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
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
  BindFromHistoryInput,
  BindFromHistoryResult,
  ConfiguredAccountsByPlatform,
  HistoricalStandardEntry,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptLifecycleStatus,
  JobPromptPlatform,
  JobPromptRecord,
  PlatformId
} from '../../shared/types.js'
import {
  formatPlatformAccountCompact,
  isMultiAccountPlatform,
  normalizeAccountId,
  resolveEffectiveAccountDisplayName
} from '../../shared/account-display.js'
import {
  buildAccountScopedJobKey,
  recommendHistoricalStandards
} from '../lib/calibration-utils.js'
import type { SaveJobPromptPayload } from '../types.js'
import { AccountAttributionBadge } from './AccountAttributionBadge.js'

const MAX_PROMPT_LENGTH = 20_000
const PLATFORM_TABS: readonly { id: PlatformId; label: string }[] = [
  { id: 'liepin', label: '猎聘' },
  { id: 'boss', label: 'BOSS' },
  { id: 'zhilian', label: '智联' },
  { id: '51job', label: '51job' }
]

export interface JobPromptsModalProps {
  open: boolean
  disabledPlatforms?: readonly PlatformId[]
  configuredAccounts?: ConfiguredAccountsByPlatform | null
  isDemoMode: boolean
  items: JobPromptRecord[]
  availableJobs: AvailableJobOption[]
  historicalStandards?: HistoricalStandardEntry[]
  initialJobTitle?: string | null
  initialPlatform?: PlatformId
  initialAccountId?: string | null
  syncingLive: boolean
  liveSyncError: string | null
  onSyncLiveJobs: (platform?: PlatformId, accountId?: string) => Promise<void>
  onSavePrompt: (jobKey: string, payload: SaveJobPromptPayload) => Promise<JobPromptRecord>
  onDeletePrompt: (jobKey: string) => Promise<void>
  onBindFromHistory?: (payload: BindFromHistoryInput) => Promise<BindFromHistoryResult>
  onGeneratePrompt?: (payload: JobPromptGenerateRequest) => Promise<JobPromptGenerateResponse>
  onClose: () => void
}

function normalizeTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function buildClientJobKey(
  platform: JobPromptPlatform,
  jobId: string | null | undefined,
  jobTitle: string
): string {
  const cleanId = (jobId ?? '').trim()
  if (cleanId) {
    return `${platform}:${cleanId}`
  }
  const norm = normalizeTitleKey(jobTitle)
  const slug = norm
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  let hash = 0
  for (let i = 0; i < norm.length; i += 1) {
    hash = (hash * 31 + norm.charCodeAt(i)) >>> 0
  }
  return `${platform}:title:${slug || 'job'}-${hash.toString(16).padStart(8, '0')}`
}

function platformBadgeLabel(platform: JobPromptPlatform): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS'
    case 'zhilian':
      return '智联'
    case '51job':
      return '前程无忧'
    case 'all':
      return '全平台'
  }
}

function formatDateTime(iso: string | null | undefined, fallback = '未保存'): string {
  if (!iso) return fallback
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm}`
}

function JobStatusBadge({ status }: { status?: JobPromptLifecycleStatus }) {
  if (status === 'active') {
    return (
      <span
        data-testid="job-status-active"
        className="inline-flex shrink-0 items-center rounded border border-sky-500/30 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-400"
      >
        在招
      </span>
    )
  }
  if (status === 'offline') {
    return (
      <span
        data-testid="job-status-offline"
        title="该岗位已在平台下架，历史提示词已永久保留"
        className="inline-flex shrink-0 items-center rounded border border-border-default bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-text-muted"
      >
        已下架
      </span>
    )
  }
  return null
}

export function JobPromptsModal({
  open,
  disabledPlatforms = [],
  configuredAccounts = null,
  isDemoMode,
  items,
  availableJobs,
  historicalStandards: historicalStandardsProp,
  initialJobTitle = null,
  initialPlatform,
  initialAccountId = null,
  syncingLive,
  liveSyncError,
  onSyncLiveJobs,
  onSavePrompt,
  onDeletePrompt,
  onBindFromHistory,
  onGeneratePrompt,
  onClose
}: JobPromptsModalProps) {
  const [modalSection, setModalSection] = useState<'active' | 'historical'>('active')
  const [bindingHistory, setBindingHistory] = useState(false)
  const disabledPlatformSet = useMemo(
    () => new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms)),
    [disabledPlatforms]
  )
  const visiblePlatformTabs = useMemo(() => {
    const enabled = PLATFORM_TABS.filter((tab) => !disabledPlatformSet.has(tab.id))
    return enabled.length > 0 ? enabled : PLATFORM_TABS
  }, [disabledPlatformSet])
  const effectiveInitialPlatform: PlatformId =
    initialPlatform && visiblePlatformTabs.some((t) => t.id === initialPlatform)
      ? initialPlatform
      : (visiblePlatformTabs[0]?.id ?? 'boss')
  const [activePlatform, setActivePlatform] = useState<PlatformId>(effectiveInitialPlatform)
  const [accountFilter, setAccountFilter] = useState<string>(initialAccountId?.trim() || 'all')
  const [newJobAccountId, setNewJobAccountId] = useState<string>(
    initialAccountId?.trim() || 'default'
  )
  const [localAddedJobs, setLocalAddedJobs] = useState<AvailableJobOption[]>([])
  const [selectedJobKey, setSelectedJobKey] = useState<string | null>(null)
  const [draftPrompt, setDraftPrompt] = useState('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  // AI drafting / polishing bar state
  const [aiHint, setAiHint] = useState('')
  const [generating, setGenerating] = useState(false)
  const [previousDraftBeforeAi, setPreviousDraftBeforeAi] = useState<string | null>(null)

  // Compact inline "+ 新增岗位" bar state
  const [addingJob, setAddingJob] = useState(false)
  const [newJobTitle, setNewJobTitle] = useState('')
  const [newJobId, setNewJobId] = useState('')

  const itemsByKey = useMemo(() => {
    const map = new Map<string, JobPromptRecord>()
    for (const item of items) {
      map.set(item.jobKey, item)
    }
    return map
  }, [items])

  const mergedJobs = useMemo<AvailableJobOption[]>(() => {
    const seenKeys = new Set<string>()
    const seenTitlePlatform = new Set<string>()
    const list: AvailableJobOption[] = []

    const pushIfNew = (opt: AvailableJobOption) => {
      if (seenKeys.has(opt.jobKey)) return
      const accScope = opt.platform === 'all' ? 'all' : normalizeAccountId(opt.accountId)
      const tpKey = `${opt.platform}@${accScope}:${normalizeTitleKey(opt.jobTitle)}`
      if (!opt.jobId && seenTitlePlatform.has(tpKey)) return
      seenKeys.add(opt.jobKey)
      seenTitlePlatform.add(tpKey)
      const savedRecord = itemsByKey.get(opt.jobKey)
      const effectiveStatus: JobPromptLifecycleStatus =
        opt.jobStatus && opt.jobStatus !== 'unknown'
          ? opt.jobStatus
          : savedRecord?.jobStatus ?? 'unknown'
      list.push({
        ...opt,
        hasPrompt: savedRecord ? savedRecord.prompt.trim().length > 0 : opt.hasPrompt,
        updatedAt: savedRecord ? savedRecord.updatedAt : opt.updatedAt,
        jobStatus: effectiveStatus,
        lastSeenOnlineAt: opt.lastSeenOnlineAt ?? savedRecord?.lastSeenOnlineAt ?? null
      })
    }

    for (const opt of availableJobs) {
      pushIfNew(opt)
    }
    for (const opt of localAddedJobs) {
      pushIfNew(opt)
    }
    return list
  }, [availableJobs, localAddedJobs, itemsByKey])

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

  const activeJobsSectionCount = useMemo(
    () => mergedJobs.filter((opt) => opt.jobStatus !== 'offline').length,
    [mergedJobs]
  )

  const activePlatformObservedAccountIds = useMemo(() => {
    const ids = new Set<string>()
    for (const j of mergedJobs) {
      if (j.platform === activePlatform) ids.add(normalizeAccountId(j.accountId))
    }
    for (const h of effectiveHistoricalStandards) {
      if (h.platform === activePlatform) ids.add(normalizeAccountId(h.accountId))
    }
    return ids
  }, [mergedJobs, effectiveHistoricalStandards, activePlatform])

  const isActivePlatformMultiAccount = useMemo(
    () =>
      isMultiAccountPlatform(
        activePlatform,
        configuredAccounts,
        activePlatformObservedAccountIds
      ),
    [activePlatform, configuredAccounts, activePlatformObservedAccountIds]
  )

  const modalAccountSlots = useMemo(() => {
    if (!isActivePlatformMultiAccount) return []
    const configured = configuredAccounts?.[activePlatform] ?? []
    const seen = new Set<string>()
    const slots: Array<{
      accountId: string
      displayName: string
      fullLabel: string
      isDefault: boolean
      isLoggedOut: boolean
      count: number
    }> = []
    const sectionItems = mergedJobs.filter((opt) => {
      if (opt.platform !== activePlatform) return false
      return modalSection === 'active'
        ? opt.jobStatus !== 'offline'
        : opt.jobStatus === 'offline' && opt.hasPrompt
    })
    const countFor = (accId: string) =>
      sectionItems.filter((o) => normalizeAccountId(o.accountId) === accId).length

    for (const slot of configured) {
      const accId = normalizeAccountId(slot.accountId)
      if (seen.has(accId)) continue
      seen.add(accId)
      const displayName =
        slot.displayName ||
        resolveEffectiveAccountDisplayName({
          platform: activePlatform,
          accountId: accId,
          accountName: slot.accountName,
          accountLabel: slot.accountLabel,
          configuredAccounts
        })
      slots.push({
        accountId: accId,
        displayName,
        fullLabel: formatPlatformAccountCompact(activePlatform, displayName),
        isDefault: slot.isDefault ?? accId === 'default',
        isLoggedOut: slot.state === 'logged_out',
        count: countFor(accId)
      })
    }
    for (const accId of activePlatformObservedAccountIds) {
      if (seen.has(accId)) continue
      seen.add(accId)
      const sample =
        sectionItems.find((o) => normalizeAccountId(o.accountId) === accId) ??
        mergedJobs.find(
          (o) => o.platform === activePlatform && normalizeAccountId(o.accountId) === accId
        )
      const displayName = resolveEffectiveAccountDisplayName({
        platform: activePlatform,
        accountId: accId,
        accountName: sample?.accountName,
        accountLabel: sample?.accountLabel,
        accountDisplayName: sample?.accountDisplayName,
        configuredAccounts
      })
      slots.push({
        accountId: accId,
        displayName,
        fullLabel: formatPlatformAccountCompact(activePlatform, displayName),
        isDefault: accId === 'default',
        isLoggedOut: false,
        count: countFor(accId)
      })
    }
    return slots
  }, [
    isActivePlatformMultiAccount,
    configuredAccounts,
    activePlatform,
    mergedJobs,
    modalSection,
    activePlatformObservedAccountIds
  ])

  const selectedModalAccountSlot = useMemo(
    () =>
      accountFilter === 'all'
        ? null
        : (modalAccountSlots.find((s) => s.accountId === accountFilter) ?? null),
    [accountFilter, modalAccountSlots]
  )

  const platformFilteredJobs = useMemo(
    () =>
      mergedJobs.filter((opt) => {
        if (opt.platform !== activePlatform && opt.platform !== 'all') return false
        if (modalSection === 'active') {
          if (opt.jobStatus === 'offline') return false
        } else {
          if (opt.jobStatus !== 'offline' || !opt.hasPrompt) return false
        }
        if (isActivePlatformMultiAccount && accountFilter !== 'all' && opt.platform !== 'all') {
          if (normalizeAccountId(opt.accountId) !== accountFilter) return false
        }
        return true
      }),
    [mergedJobs, activePlatform, modalSection, isActivePlatformMultiAccount, accountFilter]
  )

  // Select target job whenever modal opens
  useEffect(() => {
    if (!open) return
    setStatusMessage(null)
    setErrorMessage(null)
    setAddingJob(false)
    setNewJobTitle('')
    setNewJobId('')
    setAiHint('')
    setPreviousDraftBeforeAi(null)

    if (initialJobTitle && initialJobTitle.trim()) {
      const targetNorm = normalizeTitleKey(initialJobTitle)
      const matchedOpt =
        mergedJobs.find(
          (opt) =>
            normalizeTitleKey(opt.jobTitle) === targetNorm &&
            opt.platform === effectiveInitialPlatform
        ) ?? mergedJobs.find((opt) => normalizeTitleKey(opt.jobTitle) === targetNorm)
      if (matchedOpt) {
        if (matchedOpt.platform !== 'all') {
          setActivePlatform(matchedOpt.platform)
        }
        setSelectedJobKey(matchedOpt.jobKey)
        const saved = itemsByKey.get(matchedOpt.jobKey)
        setDraftPrompt(saved?.prompt ?? '')
        return
      }
      const cleanTitle = initialJobTitle.trim()
      const newKey = buildClientJobKey(effectiveInitialPlatform, null, cleanTitle)
      const tempOpt: AvailableJobOption = {
        jobKey: newKey,
        platform: effectiveInitialPlatform,
        jobId: null,
        jobTitle: cleanTitle,
        hasPrompt: false,
        source: 'talent_pool',
        updatedAt: null,
        jobStatus: 'unknown',
        lastSeenOnlineAt: null
      }
      setActivePlatform(effectiveInitialPlatform)
      setLocalAddedJobs((prev) =>
        prev.some((p) => p.jobKey === newKey) ? prev : [tempOpt, ...prev]
      )
      setSelectedJobKey(newKey)
      setDraftPrompt('')
      return
    }

    setActivePlatform(effectiveInitialPlatform)
    const initialList = mergedJobs.filter(
      (opt) => opt.platform === effectiveInitialPlatform || opt.platform === 'all'
    )
    if (initialList.length > 0) {
      const first = initialList[0]
      setSelectedJobKey(first.jobKey)
      setDraftPrompt(itemsByKey.get(first.jobKey)?.prompt ?? '')
    } else if (mergedJobs.length > 0) {
      const first = mergedJobs[0]
      if (first.platform !== 'all') setActivePlatform(first.platform)
      setSelectedJobKey(first.jobKey)
      setDraftPrompt(itemsByKey.get(first.jobKey)?.prompt ?? '')
    } else {
      setSelectedJobKey(null)
      setDraftPrompt('')
    }
    // Only re-initialize selection when the modal opens or initialJobTitle changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialJobTitle, effectiveInitialPlatform])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving && !deleting && !generating) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, saving, deleting, generating, onClose])

  if (!open) return null

  const selectedJob =
    mergedJobs.find((j) => j.jobKey === selectedJobKey) ??
    (initialJobTitle?.trim()
      ? platformFilteredJobs.find(
          (j) => normalizeTitleKey(j.jobTitle) === normalizeTitleKey(initialJobTitle)
        )
      : undefined) ??
    platformFilteredJobs[0] ??
    null
  const savedRecord = selectedJob ? itemsByKey.get(selectedJob.jobKey) ?? null : null
  const savedPromptText = savedRecord?.prompt ?? ''
  const isDirty = selectedJob !== null && draftPrompt !== savedPromptText
  const overLimit = draftPrompt.length > MAX_PROMPT_LENGTH
  const isBusy = saving || deleting || generating

  const handleSelectJob = (job: AvailableJobOption) => {
    setSelectedJobKey(job.jobKey)
    setDraftPrompt(itemsByKey.get(job.jobKey)?.prompt ?? '')
    setStatusMessage(null)
    setErrorMessage(null)
    setPreviousDraftBeforeAi(null)
    setAiHint('')
  }

  const handleSwitchPlatformTab = (platform: PlatformId) => {
    setActivePlatform(platform)
    setAccountFilter('all')
    setNewJobAccountId('default')
    setErrorMessage(null)
    setStatusMessage(null)
    setPreviousDraftBeforeAi(null)
    setAiHint('')
    const nextList = mergedJobs.filter(
      (opt) => opt.platform === platform || opt.platform === 'all'
    )
    if (nextList.length > 0) {
      setSelectedJobKey(nextList[0].jobKey)
      setDraftPrompt(itemsByKey.get(nextList[0].jobKey)?.prompt ?? '')
    } else {
      setSelectedJobKey(null)
      setDraftPrompt('')
    }
  }

  const handleAddJobSubmit = () => {
    const cleanTitle = newJobTitle.trim()
    if (!cleanTitle) {
      setErrorMessage('请先填写岗位名称')
      return
    }
    const cleanId = newJobId.trim() || null
    const targetAccId = isActivePlatformMultiAccount
      ? normalizeAccountId(newJobAccountId)
      : 'default'
    const targetSlot = modalAccountSlots.find((s) => s.accountId === targetAccId)
    const key = isActivePlatformMultiAccount
      ? buildAccountScopedJobKey(activePlatform, targetAccId, cleanId, cleanTitle)
      : buildClientJobKey(activePlatform, cleanId, cleanTitle)
    const existing = mergedJobs.find((j) => j.jobKey === key)
    if (existing) {
      handleSelectJob(existing)
    } else {
      const opt: AvailableJobOption = {
        jobKey: key,
        platform: activePlatform,
        accountId: targetAccId,
        ...(targetSlot ? { accountLabel: targetSlot.displayName } : {}),
        jobId: cleanId,
        jobTitle: cleanTitle,
        hasPrompt: false,
        source: 'saved',
        updatedAt: null,
        jobStatus: 'unknown',
        lastSeenOnlineAt: null
      }
      setLocalAddedJobs((prev) => [opt, ...prev])
      setSelectedJobKey(key)
      setDraftPrompt('')
      setPreviousDraftBeforeAi(null)
      setAiHint('')
    }
    setAddingJob(false)
    setNewJobTitle('')
    setNewJobId('')
    setErrorMessage(null)
    setStatusMessage(null)
  }

  const handleAiGenerate = async () => {
    if (!selectedJob || !onGeneratePrompt || generating || saving || deleting) return
    setGenerating(true)
    setErrorMessage(null)
    setStatusMessage(null)
    const beforeText = draftPrompt
    try {
      const res = await onGeneratePrompt({
        jobTitle: selectedJob.jobTitle,
        jobId: selectedJob.jobId,
        platform: selectedJob.platform,
        ...(selectedJob.accountId ? { accountId: selectedJob.accountId } : {}),
        currentPrompt: beforeText.trim() ? beforeText : undefined,
        extraHint: aiHint.trim() ? aiHint.trim() : undefined
      })
      setPreviousDraftBeforeAi(beforeText)
      setDraftPrompt(res.prompt)
      const actionVerb = res.mode === 'polish' ? '润色优化' : '撰写'
      setStatusMessage(
        res.jdSource?.applied
          ? `${res.jdSource.summaryZh}（由 ${res.model} ${actionVerb}，请审阅后点击保存。）`
          : `已由 ${res.model} ${actionVerb}，请审阅后点击保存。`
      )
    } catch (err) {
      setErrorMessage((err as Error)?.message || 'AI 撰写岗位提示词失败')
    } finally {
      setGenerating(false)
    }
  }

  const handleUndoAiDraft = () => {
    if (previousDraftBeforeAi === null) return
    setDraftPrompt(previousDraftBeforeAi)
    setPreviousDraftBeforeAi(null)
    setStatusMessage('已恢复 AI 撰写前的文本内容。')
    setErrorMessage(null)
  }

  const handleSave = async () => {
    if (!selectedJob || isBusy || overLimit) return
    setSaving(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      const saved = await onSavePrompt(selectedJob.jobKey, {
        platform: selectedJob.platform,
        ...(selectedJob.accountId ? { accountId: selectedJob.accountId } : {}),
        ...(selectedJob.accountLabel ? { accountLabel: selectedJob.accountLabel } : {}),
        ...(selectedJob.accountName ? { accountName: selectedJob.accountName } : {}),
        jobId: selectedJob.jobId,
        jobTitle: selectedJob.jobTitle,
        prompt: draftPrompt
      })
      setDraftPrompt(saved.prompt)
      setPreviousDraftBeforeAi(null)
      const savedAccPrefix =
        selectedJob.platform !== 'all' &&
        isMultiAccountPlatform(selectedJob.platform, configuredAccounts, [selectedJob.accountId])
          ? `${formatPlatformAccountCompact(
              selectedJob.platform,
              resolveEffectiveAccountDisplayName({
                platform: selectedJob.platform,
                accountId: selectedJob.accountId,
                accountName: selectedJob.accountName,
                accountLabel: selectedJob.accountLabel,
                accountDisplayName: selectedJob.accountDisplayName,
                configuredAccounts
              })
            )} · `
          : ''
      setStatusMessage(
        saved.prompt.trim().length > 0
          ? `已保存 ${savedAccPrefix}${selectedJob.jobTitle} 提示词，AI 寻人与初筛将自动读取。`
          : '已清空该岗位提示词。'
      )
    } catch (err) {
      setErrorMessage((err as Error)?.message || '保存岗位提示词失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!selectedJob || !savedRecord || isBusy) return
    setDeleting(true)
    setErrorMessage(null)
    setStatusMessage(null)
    try {
      await onDeletePrompt(selectedJob.jobKey)
      setDraftPrompt('')
      setPreviousDraftBeforeAi(null)
      setStatusMessage('已删除该岗位的提示词配置。')
    } catch (err) {
      setErrorMessage((err as Error)?.message || '删除岗位提示词失败')
    } finally {
      setDeleting(false)
    }
  }

  const configuredCount = items.filter((i) => i.prompt.trim().length > 0).length
  const hasDraftContent = draftPrompt.trim().length > 0

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      onClick={() => !isBusy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="岗位提示词管理"
        data-testid="job-prompts-modal"
        className="flex h-[650px] max-h-[86vh] w-[880px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-default px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent-ai" />
            <strong className="text-[14px] text-text-primary">岗位提示词</strong>
            <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10.5px] text-text-secondary">
              四平台通用 · 已配置 {configuredCount} 个
            </span>
            {isDemoMode && (
              <span className="rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-warning">
                演练模式（仅本地内存态）
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="关闭岗位提示词弹窗"
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Main Split Content */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Pane: Section Toggle + Platform Tabs + Job List + Sync Live + Add Job */}
          <div className="flex w-[280px] shrink-0 flex-col border-r border-border-default bg-bg-subtle">
            <div className="flex shrink-0 gap-1 border-b border-border-subtle bg-bg-inset/80 p-1.5">
              <button
                type="button"
                data-testid="modal-section-active"
                onClick={() => setModalSection('active')}
                className={`h-[24px] flex-1 rounded text-[11px] font-medium transition-colors ${
                  modalSection === 'active'
                    ? 'bg-bg-canvas text-text-primary shadow-2xs ring-1 ring-border-default'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                在招岗位 ({activeJobsSectionCount})
              </button>
              <button
                type="button"
                data-testid="modal-section-historical"
                onClick={() => setModalSection('historical')}
                className={`h-[24px] flex-1 rounded text-[11px] font-medium transition-colors ${
                  modalSection === 'historical'
                    ? 'bg-bg-canvas text-text-primary shadow-2xs ring-1 ring-border-default'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                过往标准库 ({effectiveHistoricalStandards.length})
              </button>
            </div>
            <div className="flex shrink-0 gap-1 border-b border-border-subtle bg-bg-inset/60 p-1.5">
              {visiblePlatformTabs.map((tab) => {
                const active = activePlatform === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    data-testid={`job-prompt-platform-${tab.id}`}
                    onClick={() => handleSwitchPlatformTab(tab.id)}
                    className={`h-[24px] flex-1 rounded text-[11px] font-medium transition-colors ${
                      active
                        ? 'bg-bg-canvas text-text-primary shadow-2xs ring-1 ring-border-default'
                        : 'text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                    }`}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>
            {/* Config-Driven Account Filter Strip (visible across Active & Historical dual sections when multi-account; 0px hidden when single-account) */}
            {modalAccountSlots.length > 0 && (
              <div
                className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border-subtle bg-bg-canvas/50 px-2 py-1.5"
                role="group"
                aria-label="按账号筛选岗位提示词"
                data-testid="modal-account-filter-strip"
              >
                <button
                  type="button"
                  data-testid="modal-account-filter-all"
                  onClick={() => setAccountFilter('all')}
                  className={`er-acc-pill ${accountFilter === 'all' ? 'is-active' : ''}`}
                >
                  <span>全部</span>
                </button>
                {modalAccountSlots.map((slot) => {
                  const active = accountFilter === slot.accountId
                  const dotRoleClass = slot.isLoggedOut
                    ? 'is-unlogged'
                    : slot.isDefault
                      ? `is-primary plat-${activePlatform}`
                      : `is-secondary plat-${activePlatform}`
                  return (
                    <button
                      key={slot.accountId}
                      type="button"
                      data-testid={`modal-account-filter-${slot.accountId}`}
                      onClick={() => {
                        setAccountFilter(slot.accountId)
                        setNewJobAccountId(slot.accountId)
                      }}
                      className={`er-acc-pill ${!slot.isDefault ? 'is-secondary' : ''} ${slot.isLoggedOut ? 'is-unlogged' : ''} ${active ? 'is-active' : ''}`}
                    >
                      <span className={`er-acc-pill-dot ${dotRoleClass}`} aria-hidden="true" />
                      <span>{slot.displayName}</span>
                      {slot.isLoggedOut ? (
                        <span className="er-acc-pill-warn">未登录</span>
                      ) : (
                        <span className="er-acc-pill-cnt tabular-nums">{slot.count}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
            <div className="flex shrink-0 items-center gap-1.5 border-b border-border-subtle p-2.5">
              <button
                type="button"
                disabled={syncingLive}
                onClick={() => {
                  if (selectedModalAccountSlot?.isLoggedOut) {
                    setErrorMessage(
                      `${selectedModalAccountSlot.fullLabel} 未登录，请先前往左侧平台页签扫码登录后再同步。`
                    )
                    return
                  }
                  setErrorMessage(null)
                  void onSyncLiveJobs(
                    activePlatform,
                    selectedModalAccountSlot ? selectedModalAccountSlot.accountId : undefined
                  )
                }}
                data-testid="sync-live-jobs-btn"
                title={`只读拉取${selectedModalAccountSlot ? selectedModalAccountSlot.fullLabel : platformBadgeLabel(activePlatform)}在招职位列表（不覆盖已保存提示词，已下架岗位永久保留）`}
                className="inline-flex h-[26px] flex-1 items-center justify-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium text-text-primary hover:bg-bg-hover disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${syncingLive ? 'animate-spin' : ''}`} />
                <span>
                  {syncingLive
                    ? '同步中…'
                    : selectedModalAccountSlot
                      ? `同步 ${selectedModalAccountSlot.fullLabel} 岗位`
                      : `同步${platformBadgeLabel(activePlatform)}岗位`}
                </span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAddingJob((v) => !v)
                  setNewJobAccountId(
                    accountFilter !== 'all' ? accountFilter : 'default'
                  )
                  setErrorMessage(null)
                }}
                data-testid="add-job-prompt-btn"
                className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                <Plus className="h-3 w-3" />
                <span>新增岗位</span>
              </button>
            </div>

            {liveSyncError && (
              <div
                data-testid="live-sync-error"
                className="flex shrink-0 items-start gap-1.5 border-b border-status-warning-border bg-status-warning-bg px-2.5 py-2 text-[11px] leading-snug text-status-warning"
              >
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{liveSyncError}</span>
              </div>
            )}

            {addingJob && (
              <div className="flex shrink-0 flex-col gap-1.5 border-b border-border-default bg-bg-canvas p-2.5">
                <input
                  type="text"
                  value={newJobTitle}
                  onChange={(e) => setNewJobTitle(e.target.value)}
                  placeholder="岗位名称（必填，如：高级硬件工程师）"
                  className="h-[26px] rounded border border-border-default bg-bg-subtle px-2 text-[11.5px] text-text-primary outline-none focus:border-text-secondary"
                />
                {modalAccountSlots.length > 0 && (
                  <select
                    aria-label="归属账号"
                    data-testid="modal-new-job-account-select"
                    value={newJobAccountId}
                    onChange={(e) => setNewJobAccountId(e.target.value)}
                    className="h-[26px] rounded border border-border-default bg-bg-subtle px-2 text-[11px] text-text-primary outline-none focus:border-text-secondary"
                  >
                    {modalAccountSlots.map((slot) => (
                      <option key={slot.accountId} value={slot.accountId}>
                        归属账号：{slot.fullLabel}
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  value={newJobId}
                  onChange={(e) => setNewJobId(e.target.value)}
                  placeholder={`${platformBadgeLabel(activePlatform)}职位 ID（可选）`}
                  className="h-[26px] rounded border border-border-default bg-bg-subtle px-2 font-mono text-[11px] text-text-primary outline-none focus:border-text-secondary"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setAddingJob(false)
                      setNewJobTitle('')
                      setNewJobId('')
                    }}
                    className="h-[22px] rounded px-2 text-[11px] text-text-secondary hover:bg-bg-hover"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={handleAddJobSubmit}
                    className="h-[22px] rounded bg-action-primary-bg px-2.5 text-[11px] font-medium text-action-primary-text hover:bg-action-primary-hover"
                  >
                    确定
                  </button>
                </div>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {platformFilteredJobs.length === 0 ? (
                <div className="px-3 py-8 text-center text-[11.5px] leading-relaxed text-text-muted">
                  当前平台暂无可用岗位。
                  <br />
                  点击上方「同步{platformBadgeLabel(activePlatform)}岗位」拉取在招职位，或点击「新增岗位」手动添加。
                </div>
              ) : (
                <div className="space-y-1">
                  {platformFilteredJobs.map((job) => {
                    const active = job.jobKey === selectedJobKey
                    const isOffline = job.jobStatus === 'offline'
                    return (
                      <button
                        key={job.jobKey}
                        type="button"
                        onClick={() => handleSelectJob(job)}
                        className={`flex w-full flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors ${
                          active
                            ? 'border-accent-ai-border bg-accent-ai-soft/60 text-text-primary'
                            : 'border-transparent bg-transparent text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        } ${isOffline && !active ? 'opacity-80' : ''}`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`truncate text-[12px] font-medium ${
                              isOffline ? 'text-text-secondary' : 'text-text-primary'
                            }`}
                          >
                            {job.jobTitle}
                          </span>
                          {job.hasPrompt && (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-status-success-bg px-1.5 py-0.5 text-[10px] font-medium text-status-success">
                              <span className="h-1.5 w-1.5 rounded-full bg-status-success" />
                              已配置
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-text-muted">
                          {job.platform !== 'all' ? (
                            <AccountAttributionBadge
                              platform={job.platform}
                              accountId={job.accountId}
                              accountLabel={job.accountLabel}
                              accountName={job.accountName}
                              accountDisplayName={job.accountDisplayName}
                              configuredAccounts={configuredAccounts}
                              multiAccount={isMultiAccountPlatform(
                                job.platform,
                                configuredAccounts,
                                [job.accountId]
                              )}
                              size="xs"
                              testId={`modal-job-card-account-badge-${job.jobKey}`}
                            />
                          ) : (
                            <span className="rounded bg-bg-inset px-1 py-0.5 text-[10px] text-text-secondary">
                              {platformBadgeLabel(job.platform)}
                            </span>
                          )}
                          <JobStatusBadge status={job.jobStatus} />
                          {job.jobId && (
                            <span className="truncate font-mono">ID: {job.jobId}</span>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right Pane: Single Plain-Text Prompt Editor + AI Assist Bar */}
          <div className="flex min-w-0 flex-1 flex-col bg-bg-canvas">
            {selectedJob ? (
              <>
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-[13px] font-semibold text-text-primary">
                        {selectedJob.jobTitle}
                      </h3>
                      {selectedJob.platform !== 'all' ? (
                        <AccountAttributionBadge
                          platform={selectedJob.platform}
                          accountId={selectedJob.accountId}
                          accountLabel={selectedJob.accountLabel}
                          accountName={selectedJob.accountName}
                          accountDisplayName={selectedJob.accountDisplayName}
                          configuredAccounts={configuredAccounts}
                          multiAccount={isMultiAccountPlatform(
                            selectedJob.platform,
                            configuredAccounts,
                            [selectedJob.accountId]
                          )}
                          size="sm"
                          testId="modal-header-account-badge"
                        />
                      ) : (
                        <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10.5px] text-text-secondary">
                          {platformBadgeLabel(selectedJob.platform)}
                        </span>
                      )}
                      <JobStatusBadge status={selectedJob.jobStatus} />
                      {selectedJob.jobId && (
                        <span className="font-mono text-[11px] text-text-muted">
                          jobId: {selectedJob.jobId}
                        </span>
                      )}
                      {isDirty && (
                        <span
                          data-testid="job-prompt-unsaved"
                          className="rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-warning"
                        >
                          未保存
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-3 text-[11px] text-text-muted">
                      <span>上次保存：{formatDateTime(savedRecord?.updatedAt)}</span>
                      {selectedJob.lastSeenOnlineAt && (
                        <span>
                          最近在招：{formatDateTime(selectedJob.lastSeenOnlineAt, '')}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3">
                  {modalSection === 'active' &&
                    !draftPrompt.trim() &&
                    effectiveHistoricalStandards.length > 0 &&
                    (() => {
                      const recs = recommendHistoricalStandards({
                        targetTitle: selectedJob.jobTitle,
                        historicalStandards: effectiveHistoricalStandards,
                        disabledPlatforms,
                        limit: 3
                      })
                      if (recs.length === 0) return null
                      return (
                        <div
                          className="rounded-md border border-accent-ai-border bg-accent-ai-soft/35 p-2 text-[11px]"
                          data-testid="modal-historical-recommend"
                        >
                          <div className="mb-1 font-medium text-text-primary">
                            从过往标准库一键复用（独立副本，不污染原件）
                          </div>
                          <div className="space-y-1">
                            {recs.map((r) => (
                              <div
                                key={r.entry.jobKey}
                                className="flex items-center justify-between gap-2 rounded bg-bg-canvas px-2 py-1"
                              >
                                <span className="truncate text-text-primary">
                                  {r.entry.jobTitle}（相似度 {r.similarity}% ·{' '}
                                  {r.entry.zhiyuStats
                                    ? `约面率 ${r.entry.zhiyuStats.interviewRate}%`
                                    : '知遇暂无数据'}
                                  ）
                                </span>
                                <button
                                  type="button"
                                  disabled={bindingHistory}
                                  onClick={async () => {
                                    setBindingHistory(true)
                                    try {
                                      if (onBindFromHistory) {
                                        const res = await onBindFromHistory({
                                          sourceJobKey: r.entry.jobKey,
                                          targetJobKey: selectedJob.jobKey,
                                          targetPlatform: selectedJob.platform,
                                          targetAccountId: selectedJob.accountId ?? 'default',
                                          targetJobId: selectedJob.jobId,
                                          targetJobTitle: selectedJob.jobTitle,
                                          confirmOverwrite: false
                                        })
                                        setDraftPrompt(res.item.prompt)
                                      } else {
                                        setDraftPrompt(r.entry.prompt)
                                      }
                                      setStatusMessage(
                                        `已从《${r.entry.jobTitle}》载入独立副本，核对后点击保存生效`
                                      )
                                    } catch (err) {
                                      setErrorMessage(
                                        err instanceof Error ? err.message : String(err)
                                      )
                                    } finally {
                                      setBindingHistory(false)
                                    }
                                  }}
                                  className="shrink-0 rounded bg-action-primary-bg px-2 py-0.5 text-[10.5px] font-medium text-action-primary-text"
                                >
                                  一键绑定
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )
                    })()}
                  <div className="flex items-center justify-between text-[11.5px]">
                    <label
                      htmlFor="job-prompt-textarea"
                      className="font-medium text-text-primary"
                    >
                      岗位提示词
                    </label>
                    <span
                      className={`font-mono tabular-nums text-[11px] ${
                        overLimit ? 'font-semibold text-status-danger' : 'text-text-muted'
                      }`}
                    >
                      {draftPrompt.length.toLocaleString()} / {MAX_PROMPT_LENGTH.toLocaleString()}
                    </span>
                  </div>

                  <textarea
                    id="job-prompt-textarea"
                    data-testid="job-prompt-textarea"
                    value={draftPrompt}
                    onChange={(e) => {
                      setDraftPrompt(e.target.value)
                      setStatusMessage(null)
                      setErrorMessage(null)
                    }}
                    disabled={generating}
                    maxLength={MAX_PROMPT_LENGTH}
                    placeholder={
                      '填写给 AI 的该岗位专属筛选提示词，例如：\n1. 核心聚焦方向与必备项目经验...\n2. 优先加分项（院校、行业、产品或研发经历）...\n3. 明确淘汰项与常见误判提醒...\n\n保存后，AI 在对应招聘平台寻人、条件检索与初筛时会自动读取并优先遵循。'
                    }
                    className="min-h-0 flex-1 resize-none rounded-md border border-border-default bg-bg-subtle p-3 font-mono text-[12px] leading-relaxed text-text-primary outline-none focus:border-text-secondary disabled:opacity-60"
                  />

                  {/* Compact AI Draft / Polish Bar directly beneath the textarea */}
                  {onGeneratePrompt && (
                    <div className="flex shrink-0 items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleAiGenerate()}
                        data-testid="ai-generate-job-prompt-btn"
                        title={
                          hasDraftContent
                            ? '调用当前 DSH 模型基于已有内容润色与补全岗位提示词'
                            : '调用当前 DSH 模型自动起草该岗位的筛选与审阅提示词'
                        }
                        className="inline-flex h-[28px] shrink-0 items-center gap-1.5 rounded-md border border-accent-ai-border bg-accent-ai-soft/80 px-2.5 text-[11.5px] font-medium text-accent-ai transition-colors hover:bg-accent-ai-soft disabled:opacity-50"
                      >
                        {generating ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {generating
                            ? 'AI 撰写中…'
                            : hasDraftContent
                              ? 'AI 润色优化'
                              : 'AI 帮写提示词'}
                        </span>
                      </button>
                      <input
                        type="text"
                        data-testid="ai-generate-hint-input"
                        value={aiHint}
                        disabled={isBusy}
                        onChange={(e) => setAiHint(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            void handleAiGenerate()
                          }
                        }}
                        placeholder="可选补充要求，如：偏稀释制冷、本科211、排除纯暖通…"
                        className="h-[28px] min-w-0 flex-1 rounded-md border border-border-default bg-bg-subtle px-2.5 text-[11.5px] text-text-primary placeholder:text-text-muted outline-none focus:border-text-secondary disabled:opacity-50"
                      />
                    </div>
                  )}

                  {errorMessage && (
                    <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-1.5 text-[11.5px] text-status-danger">
                      {errorMessage}
                    </div>
                  )}
                  {statusMessage && !errorMessage && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-success-border bg-status-success-bg px-3 py-1.5 text-[11.5px] text-status-success">
                      <div className="flex items-center gap-1.5">
                        <Check className="h-3.5 w-3.5 shrink-0" />
                        <span>{statusMessage}</span>
                      </div>
                      {previousDraftBeforeAi !== null && (
                        <button
                          type="button"
                          data-testid="undo-ai-prompt-btn"
                          onClick={handleUndoAiDraft}
                          className="inline-flex items-center gap-1 rounded border border-status-success-border bg-bg-canvas px-2 py-0.5 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>撤销恢复上一版</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-default bg-bg-subtle px-4 py-2.5">
                  <div>
                    {savedRecord && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleDelete()}
                        data-testid="delete-job-prompt-btn"
                        className="inline-flex h-[28px] items-center gap-1 rounded-md border border-status-danger-border bg-bg-canvas px-2.5 text-[11.5px] font-medium text-status-danger hover:bg-status-danger-bg disabled:opacity-50"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>{deleting ? '删除中…' : '删除配置'}</span>
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={onClose}
                      className="inline-flex h-[28px] items-center rounded-md border border-border-default bg-bg-canvas px-3 text-[11.5px] text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                    >
                      关闭
                    </button>
                    <button
                      type="button"
                      disabled={isBusy || overLimit}
                      onClick={() => void handleSave()}
                      data-testid="save-job-prompt-btn"
                      className="inline-flex h-[28px] items-center gap-1.5 rounded-md bg-action-primary-bg px-3.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-50"
                    >
                      <Save className="h-3.5 w-3.5" />
                      <span>{saving ? '保存中…' : '保存提示词'}</span>
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center p-6 text-center text-[12px] text-text-muted">
                <Sparkles className="mb-2 h-6 w-6 text-accent-ai/70" />
                <p>请在左侧选择一个岗位，或点击「同步在招岗位」/「新增岗位」开始配置岗位提示词。</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

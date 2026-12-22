import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { getEnabledPlatforms, normalizeDisabledPlatforms } from '../../shared/channels.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  BindFromHistoryInput,
  BindFromHistoryResult,
  CalibrationFeedbackItem,
  CalibrationTargetRef,
  CandidateDecision,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  DiagnosticReport,
  HistoricalStandardEntry,
  HumanCalibrationVerdict,
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptListResponse,
  JobPromptRecord,
  JobZhiyuConversionSummary,
  OpenAttachmentPreview,
  PlatformId,
  ReviewCandidate,
  ReviewRoundFile,
  RoundSummary,
  TalentPoolCandidateDetail,
  TalentPoolIndexEntry,
  ZhiyuReviewer,
  ZhiyuSyncDegradedError
} from '../../shared/types.js'
import {
  EMPTY_CALIBRATION_METRICS,
  buildBotHandoffCommand,
  collectCalibrationFeedbackItems,
  computeCalibrationMetrics,
  extractZhiyuRejectFeedbackSummary,
  filterCandidatesForCalibrationScope,
  isSinglePlatformId
} from '../lib/calibration-utils.js'
import { CalibrationDiffDrawer } from './CalibrationDiffDrawer.js'
import {
  createDemoBatches,
  createDemoDiagnostics,
  createDemoRound,
  DEMO_REVIEWERS,
  isDemoRoundId
} from '../lib/demo-data.js'
import {
  buildFallbackCaptureBatches,
  canSelectCandidateForPush,
  dedupeCandidatesByUid,
  groupCandidatesByRoundForPush,
  normalizeAccountId,
  platformDisplayLabel,
  toCandidateAccountKey,
  type DeskThemeMode
} from '../lib/review-utils.js'
import type { RecruitingApiClient, SaveJobPromptPayload } from '../types.js'
import {
  AttachmentPreviewModal,
  FinalizationHandoverModal,
  PushPreviewModal,
  UnknownReconcileModal,
  type FinalizationHandoverSavePayload,
  type PushPreviewConfirmOptions
} from './Modals.js'
import { ReviewWorkbench } from './ReviewWorkbench.js'

export interface RecruitingReviewTabProps {
  apiClient: RecruitingApiClient
  isActive?: boolean
  accountName?: string
  onOpenZhiyuBatch?: (batchId: string) => void
  onFocusAiChat?: (prefillText?: string) => void
  onFocusChannelSlot?: (platform: PlatformId, accountId?: string) => void
  onOpenExternalAttachment?: (localPath: string) => void
  headerAction?: ReactNode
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

function mapTalentEntryToUnifiedCandidate(entry: TalentPoolIndexEntry): ReviewCandidate {
  const pushState = entry.latestPushState ?? {
    status: entry.latestPushStatus ?? 'not_pushed',
    requestId: null,
    batchId: null
  }
  const sizeLabel =
    typeof entry.attachmentSizeBytes === 'number' && entry.attachmentSizeBytes > 0
      ? entry.attachmentSizeBytes < 1024 * 1024
        ? `${(entry.attachmentSizeBytes / 1024).toFixed(1)} KB`
        : `${(entry.attachmentSizeBytes / (1024 * 1024)).toFixed(2)} MB`
      : null

  return {
    uid: entry.uid,
    name: entry.name,
    decision: entry.latestDecision ?? 'review',
    score: entry.latestScore ?? 0,
    summary: entry.latestSummary ?? '已归档留痕候选人',
    evidence: entry.latestEvidence ? entry.latestEvidence.map((e) => ({ ...e })) : [],
    gaps: entry.latestGaps ? [...entry.latestGaps] : [],
    draftReason: entry.latestDraftReason ?? '',
    ...(entry.latestAiDecision ? { aiDecision: entry.latestAiDecision } : {}),
    ...(entry.latestHumanVerdict ? { humanVerdict: entry.latestHumanVerdict } : {}),
    ...(entry.latestCalibrationNote != null
      ? { calibrationNote: entry.latestCalibrationNote }
      : {}),
    ...(entry.latestCalibrationNoteSource != null
      ? { calibrationNoteSource: entry.latestCalibrationNoteSource }
      : {}),
    ...(entry.communicationConfirmations?.length
      ? {
          communicationConfirmations: entry.communicationConfirmations.map((item) => ({ ...item }))
        }
      : {}),
    ...(entry.handoffProfile
      ? {
          handoffProfile: {
            ...entry.handoffProfile,
            ...(entry.handoffProfile.tags ? { tags: [...entry.handoffProfile.tags] } : {})
          }
        }
      : {}),
    attachment: {
      kind: entry.attachmentVerified ? 'original_attachment' : 'none',
      verified: entry.attachmentVerified,
      localPath: entry.attachmentLocalPath ?? null,
      sha256: entry.attachmentSha256,
      filename: entry.attachmentFilename,
      sizeLabel,
      reason: entry.attachmentReason ?? null
    },
    pushState: { ...pushState },
    currentTitle: entry.currentTitle ?? undefined,
    company: entry.company ?? undefined,
    salary: entry.salary ?? undefined,
    experienceYears: entry.experienceYears ?? undefined,
    education: entry.education ?? undefined,
    city: entry.city ?? undefined,
    hasArchivedOriginalResume: entry.hasOriginalResume,
    originalResumeSha256: entry.originalResumeSha256,
    originalResumeCharCount: entry.originalResumeCharCount,
    originalResumeArchivedAt: entry.originalResumeArchivedAt,
    roundId: entry.latestRoundId ?? null,
    jobKey: entry.latestJobKey ?? null,
    jobTitle: entry.latestJobTitle ?? null,
    platform: entry.platform,
    ...(entry.accountId ? { accountId: entry.accountId } : {}),
    ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
    sourcingChannel: entry.sourcingChannel ?? null,
    evaluationCount: entry.evaluationCount,
    ...(entry.zhiyuScreening !== undefined ? { zhiyuScreening: entry.zhiyuScreening } : {})
  }
}

function mapRoundToUnifiedCandidates(round: ReviewRoundFile): ReviewCandidate[] {
  const isDemo = isDemoRoundId(round.roundId)
  return round.candidates.map((c) => {
    const ownTitle = typeof c.jobTitle === 'string' ? c.jobTitle.trim() : ''
    const ownKey = typeof c.jobKey === 'string' ? c.jobKey.trim() : ''
    if (ownTitle) {
      return {
        ...c,
        roundId: c.roundId ?? round.roundId,
        jobKey: ownKey || round.jobContext.key,
        jobTitle: ownTitle,
        jobTitleSource: 'candidate' as const,
        platform: c.platform ?? round.platform,
        evaluationCount: c.evaluationCount ?? 1
      }
    }
    if (isDemo) {
      return {
        ...c,
        roundId: c.roundId ?? round.roundId,
        jobKey: ownKey || round.jobContext.key,
        jobTitle: round.jobContext.title,
        jobTitleSource: 'candidate' as const,
        platform: c.platform ?? round.platform,
        evaluationCount: c.evaluationCount ?? 1
      }
    }
    // Item #573 P0-3 & P0-7: NEVER fabricate round-level jobTitle onto empty/null/missing-jobTitle records for calibration
    return {
      ...c,
      roundId: c.roundId ?? round.roundId,
      jobKey: null,
      jobTitle: null,
      jobTitleSource: 'unattributed' as const,
      batchDisplayJobTitle: round.jobContext.title,
      platform: c.platform ?? round.platform,
      evaluationCount: c.evaluationCount ?? 1
    }
  })
}

export function RecruitingReviewTab({
  apiClient,
  isActive = true,
  accountName,
  onOpenZhiyuBatch,
  onFocusAiChat,
  onFocusChannelSlot,
  onOpenExternalAttachment,
  headerAction
}: RecruitingReviewTabProps) {
  // Theme & paper mode shared across workbench and modals
  const [deskThemeMode, setDeskThemeMode] = useState<DeskThemeMode>(readStoredDeskTheme)
  const handleChangeDeskThemeMode = useCallback((mode: DeskThemeMode) => {
    setDeskThemeMode(mode)
    try {
      window.localStorage.setItem(DESK_THEME_STORAGE_KEY, mode)
    } catch {
      // Ignore storage errors
    }
  }, [])

  // Unified cross-round candidates + timeline capture batches + sourcing round switcher
  const [candidates, setCandidates] = useState<ReviewCandidate[]>([])
  const [batches, setBatches] = useState<CaptureBatchView[]>([])
  const [configuredAccounts, setConfiguredAccounts] = useState<ConfiguredAccountsByPlatform | null>(
    null
  )
  const [rounds, setRounds] = useState<RoundSummary[]>([])
  const [activeBatchScope, setActiveBatchScope] = useState<string>('all')
  const [activeRoundScope, setActiveRoundScope] = useState<string>('all')
  const [scopedRoundCandidates, setScopedRoundCandidates] = useState<ReviewCandidate[] | null>(null)
  const [demoRound, setDemoRound] = useState<ReviewRoundFile | null>(null)
  const [demoBatches, setDemoBatches] = useState<CaptureBatchView[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [syncing, setSyncing] = useState(false)
  const [syncMessage, setSyncMessage] = useState<string | null>(null)
  const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set())
  const lastRefreshAtRef = useRef<number>(0)
  const refreshSeqRef = useRef<number>(0)
  const hasLoadedCandidatesRef = useRef<boolean>(false)
  hasLoadedCandidatesRef.current = candidates.length > 0
  const mountedRef = useRef<boolean>(true)
  const refreshInFlightRef = useRef<Promise<void> | null>(null)
  const pendingSilentRefreshRef = useRef<boolean>(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      pendingSilentRefreshRef.current = false
    }
  }, [])

  // Full-text backend search match augmentation (hits deep keywords in 100% original-resume.json)
  const [searchQuery, setSearchQuery] = useState('')
  const [fullTextMatchedUids, setFullTextMatchedUids] = useState<Set<string> | null>(null)

  // Resume-First Reading Stage active selection & lossless detail cache
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [activeCandidateUid, setActiveCandidateUid] = useState<string | null>(null)
  const [activeCandidateBatchId, setActiveCandidateBatchId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'ai' | 'resume' | 'pdf'>('resume')
  const [highlightedCitation, setHighlightedCitation] = useState<{
    uid: string
    index: number
  } | null>(null)
  const [talentDetail, setTalentDetail] = useState<TalentPoolCandidateDetail | null>(null)
  const [talentDetailLoading, setTalentDetailLoading] = useState(false)
  const [talentDetailError, setTalentDetailError] = useState<string | null>(null)
  const [talentDetailRetryNonce, setTalentDetailRetryNonce] = useState(0)
  const detailCacheRef = useRef<Map<string, TalentPoolCandidateDetail>>(new Map())

  // Modals + focus restoration ref
  const lastModalTriggerRef = useRef<HTMLElement | null>(null)
  const captureFocusTrigger = () => {
    lastModalTriggerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  const restoreFocusTrigger = () => {
    const el = lastModalTriggerRef.current
    lastModalTriggerRef.current = null
    if (el && el.isConnected) {
      window.requestAnimationFrame(() => el.focus())
    }
  }

  const [pushModalOpen, setPushModalOpen] = useState(false)
  const [pushOverrideUids, setPushOverrideUids] = useState<string[] | null>(null)
  const [handoverModalTarget, setHandoverModalTarget] = useState<{
    jobTitle: string
    record: JobPromptRecord | null
  } | null>(null)
  const [zhiyuAuthReady, setZhiyuAuthReady] = useState<boolean | null>(null)
  const [reconcileCandidate, setReconcileCandidate] = useState<ReviewCandidate | null>(null)
  const [attachmentCandidate, setAttachmentCandidate] = useState<ReviewCandidate | null>(null)
  const [attachmentPreview, setAttachmentPreview] = useState<OpenAttachmentPreview | null>(null)
  const [attachmentLoading, setAttachmentLoading] = useState(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)

  // 4-Item Diagnostics Drawer
  const [diagOpen, setDiagOpen] = useState(false)
  const [diagnostics, setDiagnostics] = useState<DiagnosticReport | null>(null)
  const [disabledPlatforms, setDisabledPlatforms] = useState<PlatformId[]>([])
  const firstEnabledPlatform: PlatformId = getEnabledPlatforms(disabledPlatforms)[0] ?? 'boss'

  useEffect(() => {
    let active = true
    void apiClient
      .getPreferences?.()
      .then((prefs) => {
        if (!active) return
        setDisabledPlatforms(normalizeDisabledPlatforms(prefs?.disabledPlatforms))
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [apiClient])
  const [diagLoading, setDiagLoading] = useState(false)

  // Job Prompts (4-platform) & Historical Standard Library
  const [jobPromptItems, setJobPromptItems] = useState<JobPromptRecord[]>([])
  const [availablePromptJobs, setAvailablePromptJobs] = useState<AvailableJobOption[]>([])
  const [historicalStandards, setHistoricalStandards] = useState<HistoricalStandardEntry[]>([])
  const [archivedPromptJobs, setArchivedPromptJobs] = useState<ArchivedJobSnapshot[]>([])
  const [demoJobPrompts, setDemoJobPrompts] = useState<JobPromptRecord[]>([])
  const [jobPromptsModalOpen, setJobPromptsModalOpen] = useState(false)
  const [jobPromptsInitialTab, setJobPromptsInitialTab] = useState<'master' | 'diff' | 'history'>('master')
  const [jobPromptsInitialPlatform, setJobPromptsInitialPlatform] = useState<'all' | PlatformId>('all')
  const [jobPromptsInitialAccountId, setJobPromptsInitialAccountId] = useState<string | null>(null)
  const [jobPromptsInitialTitle, setJobPromptsInitialTitle] = useState<string | null>(null)
  const [jobPromptsInitialJobKey, setJobPromptsInitialJobKey] = useState<string | null>(null)
  const [jobPromptsInitialEntryKey, setJobPromptsInitialEntryKey] = useState<string | null>(null)
  const [jobPromptsFeedbackOverride, setJobPromptsFeedbackOverride] = useState<
    CalibrationFeedbackItem[] | null
  >(null)
  const [jobPromptsSyncingLive, setJobPromptsSyncingLive] = useState(false)
  const [jobPromptsLiveSyncError, setJobPromptsLiveSyncError] = useState<string | null>(null)
  const [jobPromptsLiveSyncSummary, setJobPromptsLiveSyncSummary] = useState<string | null>(null)

  // Zhiyu screening feedback sync state
  const [zhiyuJobSummaries, setZhiyuJobSummaries] = useState<JobZhiyuConversionSummary[]>([])
  const [zhiyuSyncing, setZhiyuSyncing] = useState(false)
  const [zhiyuLastSyncAt, setZhiyuLastSyncAt] = useState<string | null>(null)
  const [zhiyuDegradedError, setZhiyuDegradedError] = useState<ZhiyuSyncDegradedError | null>(null)

  const refreshUnifiedCandidates = useCallback(
    async (options?: { silent?: boolean }) => {
      const executeRefresh = (runOptions?: { silent?: boolean }): Promise<void> => {
        const silent = runOptions?.silent === true
        if (silent && refreshInFlightRef.current) {
          pendingSilentRefreshRef.current = true
          return refreshInFlightRef.current
        }
        if (!silent) {
          pendingSilentRefreshRef.current = false
        }
        const seq = refreshSeqRef.current + 1
        refreshSeqRef.current = seq
        if (!silent) {
          setLoading(true)
          setLoadError(null)
        }
        lastRefreshAtRef.current = Date.now()
        let runPromise: Promise<void> | null = null
        runPromise = (async () => {
          try {
            const batchesPromise = apiClient.listBatches
              ? apiClient.listBatches().catch(() => null)
              : Promise.resolve(null)
            if (apiClient.listTalentPool) {
              const roundsPromise = apiClient.listRounds().catch(() => [] as RoundSummary[])
              const [poolRes, roundList, batchRes] = await Promise.all([
                apiClient.listTalentPool(),
                roundsPromise,
                batchesPromise
              ])
              if (!mountedRef.current || seq !== refreshSeqRef.current) return
              const mapped = poolRes.items.map(mapTalentEntryToUnifiedCandidate)
              setCandidates(mapped)
              setRounds(roundList)
              setBatches(batchRes ? batchRes.batches : buildFallbackCaptureBatches(mapped))
              if (batchRes?.configuredAccounts) {
                setConfiguredAccounts(batchRes.configuredAccounts)
              }
              if (batchRes?.zhiyuLastSyncAt) setZhiyuLastSyncAt(batchRes.zhiyuLastSyncAt)
              if (batchRes?.zhiyuDegradedError !== undefined) {
                setZhiyuDegradedError(batchRes.zhiyuDegradedError ?? null)
              }
              setLoadError(null)
              return
            }
            // Graceful fallback for legacy mock clients without listTalentPool
            const [roundList, batchRes] = await Promise.all([apiClient.listRounds(), batchesPromise])
            if (!mountedRef.current || seq !== refreshSeqRef.current) return
            setRounds(roundList)
            if (roundList.length === 0) {
              setCandidates([])
              setBatches(batchRes ? batchRes.batches : [])
              setLoadError(null)
              return
            }
            const loadedRounds = await Promise.all(
              roundList.map((r) => apiClient.getRound(r.roundId).catch(() => null))
            )
            if (!mountedRef.current || seq !== refreshSeqRef.current) return
            const merged = new Map<string, ReviewCandidate>()
            for (const r of loadedRounds) {
              if (!r) continue
              for (const c of mapRoundToUnifiedCandidates(r)) {
                if (!merged.has(c.uid)) {
                  merged.set(c.uid, c)
                }
              }
            }
            const mergedList = [...merged.values()]
            setCandidates(mergedList)
            setBatches(batchRes ? batchRes.batches : buildFallbackCaptureBatches(mergedList))
            setLoadError(null)
          } catch (err) {
            if (!mountedRef.current || seq !== refreshSeqRef.current) return
            const message =
              err instanceof Error && err.message.trim()
                ? err.message.trim()
                : '加载招聘审阅台数据失败，请检查本地服务状态后重试。'
            if (!silent || !hasLoadedCandidatesRef.current) {
              setLoadError(message)
            }
          } finally {
            if (mountedRef.current && seq === refreshSeqRef.current) {
              setLoading(false)
            }
            if (refreshInFlightRef.current === runPromise) {
              refreshInFlightRef.current = null
              if (pendingSilentRefreshRef.current && mountedRef.current) {
                pendingSilentRefreshRef.current = false
                void executeRefresh({ silent: true })
              }
            }
          }
        })()
        refreshInFlightRef.current = runPromise
        return runPromise
      }
      return executeRefresh(options)
    },
    [apiClient]
  )

  const refreshDiagnostics = useCallback(async () => {
    setDiagLoading(true)
    try {
      const report = await apiClient.getHealth()
      setDiagnostics(report)
    } catch {
      setDiagnostics(createDemoDiagnostics())
    } finally {
      setDiagLoading(false)
    }
  }, [apiClient])

  const refreshJobPrompts = useCallback(
    async (syncLive = false, syncPlatform?: PlatformId | 'all', syncAccountId?: string) => {
      if (!apiClient.listJobPrompts) return
      const applyJobPromptPayload = (payload: JobPromptListResponse) => {
        setJobPromptItems(payload.items)
        setAvailablePromptJobs(payload.availableJobs)
        setHistoricalStandards(payload.historicalStandards ?? [])
        setArchivedPromptJobs(payload.archivedJobs ?? [])
        if (payload.configuredAccounts) {
          setConfiguredAccounts(payload.configuredAccounts)
        }
      }
      if (syncLive) {
        setJobPromptsSyncingLive(true)
        setJobPromptsLiveSyncSummary(null)
        setJobPromptsLiveSyncError(null)
      }
      try {
        if (syncLive && apiClient.syncJobPromptJobs) {
          const target = syncPlatform ?? 'all'
          const syncRes = await apiClient.syncJobPromptJobs(target, syncAccountId)
          const syncErr = syncRes.liveSyncError ?? null
          const syncSummary = syncRes.liveSyncSummary ?? null
          let listRes = syncRes
          if (target !== 'all' || Boolean(syncAccountId && syncAccountId.trim())) {
            try {
              listRes = await apiClient.listJobPrompts({})
            } catch {
              // Preserve synced jobs even if secondary full-list refresh fails
              listRes = syncRes
            }
          }
          applyJobPromptPayload(listRes)
          setJobPromptsLiveSyncError(syncErr)
          setJobPromptsLiveSyncSummary(syncSummary)
          return
        }
        const res = await apiClient.listJobPrompts(
          syncLive
            ? {
                syncLive: true,
                ...(syncPlatform ? { platform: syncPlatform } : {}),
                ...(syncAccountId ? { accountId: syncAccountId } : {})
              }
            : {}
        )
        let listRes = res
        if (
          syncLive &&
          ((syncPlatform && syncPlatform !== 'all') || Boolean(syncAccountId && syncAccountId.trim()))
        ) {
          try {
            listRes = await apiClient.listJobPrompts({})
          } catch {
            listRes = res
          }
        }
        applyJobPromptPayload(listRes)
        setJobPromptsLiveSyncError(res.liveSyncError ?? null)
        setJobPromptsLiveSyncSummary(res.liveSyncSummary ?? null)
      } catch (err) {
        if (syncLive) {
          // Best-effort local refresh: healthy platforms (e.g. Zhilian) may already have
          // persisted their reconciled jobs to job-prompts.json before the HTTP call failed/timed out.
          try {
            const localRes = await apiClient.listJobPrompts({})
            applyJobPromptPayload(localRes)
          } catch {
            // Keep existing local state if fallback read also fails
          }
          setJobPromptsLiveSyncError(
            (err as Error)?.message || '拉取平台在招职位失败，已保留本地岗位列表。'
          )
          setJobPromptsLiveSyncSummary(null)
        }
      } finally {
        if (syncLive) setJobPromptsSyncingLive(false)
      }
    },
    [apiClient]
  )

  const refreshZhiyuResultsSummary = useCallback(async () => {
    if (!apiClient.getZhiyuResultsSummary || demoRound) return
    try {
      const res = await apiClient.getZhiyuResultsSummary({})
      setZhiyuJobSummaries(res.jobs ?? [])
      setZhiyuLastSyncAt(res.lastSyncAt ?? null)
      setZhiyuDegradedError(res.degradedError ?? null)
    } catch {
      // Non-fatal: keep last cached summary
    }
  }, [apiClient, demoRound])

  const triggerZhiyuResultsSync = useCallback(
    async (options?: { force?: boolean; jobTitle?: string | null; batchIds?: string[] }) => {
      if (!apiClient.syncZhiyuResults || demoRound) return
      const force = options?.force === true
      if (force) setZhiyuSyncing(true)
      try {
        const res = await apiClient.syncZhiyuResults({
          force,
          ...(options?.jobTitle?.trim() ? { jobTitle: options.jobTitle.trim() } : {}),
          ...(options?.batchIds && options.batchIds.length > 0
            ? { batchIds: options.batchIds }
            : {})
        })
        setZhiyuJobSummaries(res.summariesByJob ?? [])
        setZhiyuLastSyncAt(res.lastSyncAt ?? null)
        setZhiyuDegradedError(res.degradedError ?? null)
        if (!res.skippedByTtl || force) {
          await refreshUnifiedCandidates({ silent: true })
          await refreshJobPrompts(false)
        }
      } catch {
        // Graceful degradation: preserve existing cache
      } finally {
        if (force) setZhiyuSyncing(false)
      }
    },
    [apiClient, demoRound, refreshUnifiedCandidates, refreshJobPrompts]
  )

  useEffect(() => {
    void refreshUnifiedCandidates()
    void refreshDiagnostics()
    void refreshJobPrompts(false)
    void refreshZhiyuResultsSummary()
    if (isActive) {
      void triggerZhiyuResultsSync({ force: false })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshUnifiedCandidates, refreshDiagnostics, refreshJobPrompts, refreshZhiyuResultsSummary])

  // Auto-refresh timeline batches when HR returns focus/visibility from left-side DSH chat (throttled >= 5s)
  useEffect(() => {
    if (demoRound) return
    const triggerRefreshIfStale = () => {
      if (document.visibilityState === 'hidden') return
      if (Date.now() - lastRefreshAtRef.current < 5000) return
      void refreshUnifiedCandidates({ silent: true })
    }
    window.addEventListener('focus', triggerRefreshIfStale)
    document.addEventListener('visibilitychange', triggerRefreshIfStale)
    return () => {
      window.removeEventListener('focus', triggerRefreshIfStale)
      document.removeEventListener('visibilitychange', triggerRefreshIfStale)
    }
  }, [demoRound, refreshUnifiedCandidates])

  // Immediate silent refresh whenever HR switches back into「校准台」from chat or another tab
  const prevIsActiveRef = useRef<boolean>(isActive)
  useEffect(() => {
    const wasActive = prevIsActiveRef.current
    prevIsActiveRef.current = isActive
    if (isActive && !wasActive && !demoRound) {
      void refreshUnifiedCandidates({ silent: true })
      void triggerZhiyuResultsSync({ force: false })
    }
  }, [isActive, demoRound, refreshUnifiedCandidates, triggerZhiyuResultsSync])

  // Real-time SSE subscription for live running batches, status transitions & incremental candidate landings
  useEffect(() => {
    if (demoRound) return
    if (typeof EventSource === 'undefined') return
    const eventsUrl = apiClient.getChannelEventsUrl?.()
    if (!eventsUrl) return

    let es: EventSource | null = null
    let debounceTimer: number | null = null

    const scheduleSilentRefresh = () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer)
      }
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        void refreshUnifiedCandidates({ silent: true })
      }, 150)
    }

    try {
      es = new EventSource(eventsUrl)
      es.addEventListener('batch_update', scheduleSilentRefresh)
      es.addEventListener('status', scheduleSilentRefresh)
      es.addEventListener('channel_status', scheduleSilentRefresh)
    } catch {
      // Gracefully degrade when SSE is unavailable in offline/test previews
    }

    return () => {
      if (debounceTimer !== null) {
        window.clearTimeout(debounceTimer)
      }
      es?.removeEventListener('batch_update', scheduleSilentRefresh)
      es?.removeEventListener('status', scheduleSilentRefresh)
      es?.removeEventListener('channel_status', scheduleSilentRefresh)
      es?.close()
    }
  }, [apiClient, demoRound, refreshUnifiedCandidates])

  // Lightweight 4s safety poll while any batch is running so UI never stalls even if an SSE frame drops
  const hasAnyRunningBatch = useMemo(
    () => batches.some((b) => b.status === 'running'),
    [batches]
  )
  useEffect(() => {
    if (demoRound || !isActive || !hasAnyRunningBatch) return
    const timer = window.setInterval(() => {
      void refreshUnifiedCandidates({ silent: true })
    }, 4000)
    return () => {
      window.clearInterval(timer)
    }
  }, [demoRound, isActive, hasAnyRunningBatch, refreshUnifiedCandidates])

  // Load specific round snapshot when user selects a sourcing round in the topbar switcher
  useEffect(() => {
    if (activeRoundScope === 'all' || demoRound) {
      setScopedRoundCandidates(null)
      return
    }
    let cancelled = false
    void apiClient
      .getRound(activeRoundScope)
      .then((roundFile) => {
        if (!cancelled) {
          setScopedRoundCandidates(mapRoundToUnifiedCandidates(roundFile))
        }
      })
      .catch(() => {
        if (!cancelled) {
          setScopedRoundCandidates(candidates.filter((c) => c.roundId === activeRoundScope))
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeRoundScope, apiClient, demoRound, candidates])

  // Debounced backend full-text search so deep keywords inside 100% original-resume.json match
  useEffect(() => {
    const trimmed = searchQuery.trim()
    if (!trimmed || !apiClient.listTalentPool || demoRound) {
      setFullTextMatchedUids(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void apiClient
        .listTalentPool?.({ q: trimmed })
        .then((res) => {
          if (!cancelled) {
            const matched = new Set<string>()
            for (const item of res.items) {
              if (item.uid) matched.add(item.uid)
              if (item.candidateRef) matched.add(item.candidateRef)
              if (item.candidateId) matched.add(item.candidateId)
              if (item.resumeId) matched.add(item.resumeId)
            }
            setFullTextMatchedUids(matched)
          }
        })
        .catch(() => {
          if (!cancelled) setFullTextMatchedUids(null)
        })
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [searchQuery, apiClient, demoRound])

  const effectiveBatches = useMemo(() => {
    if (demoBatches) return demoBatches
    return batches
  }, [demoBatches, batches])

  const displayedCandidates = useMemo(() => {
    if (demoRound) return mapRoundToUnifiedCandidates(demoRound)
    if (activeRoundScope !== 'all' && scopedRoundCandidates) return scopedRoundCandidates
    if (effectiveBatches.length > 0) {
      return dedupeCandidatesByUid(effectiveBatches.flatMap((b) => b.candidates))
    }
    return candidates
  }, [demoRound, activeRoundScope, scopedRoundCandidates, effectiveBatches, candidates])

  const activeCandidateRecord = useMemo(() => {
    if (!activeCandidateUid) return null
    if (activeCandidateBatchId) {
      const batch = effectiveBatches.find((b) => b.batchId === activeCandidateBatchId)
      const hit = batch?.candidates.find((c) => c.uid === activeCandidateUid)
      if (hit) return hit
    }
    return displayedCandidates.find((c) => c.uid === activeCandidateUid) ?? null
  }, [activeCandidateUid, activeCandidateBatchId, effectiveBatches, displayedCandidates])

  const activeCandidatePlatform = activeCandidateRecord?.platform
  const activeCandidateAccountId = activeCandidateRecord?.accountId ?? undefined
  const activeCandidateDetailCacheKey = activeCandidateUid
    ? activeCandidatePlatform
      ? toCandidateAccountKey(activeCandidatePlatform, activeCandidateUid, activeCandidateAccountId)
      : activeCandidateUid
    : null

  // Always load 100% lossless original resume & cross-round history for the active candidate
  useEffect(() => {
    if (!activeCandidateUid || !activeCandidateDetailCacheKey || !apiClient.getTalentPoolCandidate || demoRound) {
      setTalentDetail(null)
      setTalentDetailLoading(false)
      setTalentDetailError(null)
      return
    }

    const cached = detailCacheRef.current.get(activeCandidateDetailCacheKey)
    if (cached) {
      setTalentDetail(cached)
    }

    let cancelled = false
    setTalentDetailLoading(!cached)
    setTalentDetailError(null)
    void apiClient
      .getTalentPoolCandidate(activeCandidateUid, {
        platform: activeCandidatePlatform,
        accountId: activeCandidateAccountId
      })
      .then((detail) => {
        if (cancelled) return
        detailCacheRef.current.set(activeCandidateDetailCacheKey, detail)
        setTalentDetail(detail)
        setTalentDetailError(null)
      })
      .catch((err) => {
        if (cancelled) return
        if (!cached) {
          setTalentDetail(null)
          setTalentDetailError((err as Error)?.message || '读取候选人原始简历失败')
        }
      })
      .finally(() => {
        if (!cancelled) setTalentDetailLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [
    activeCandidateUid,
    activeCandidateDetailCacheKey,
    activeCandidatePlatform,
    activeCandidateAccountId,
    apiClient,
    demoRound,
    talentDetailRetryNonce
  ])

  const handleSyncAndRefresh = async () => {
    if (syncing) return
    setSyncing(true)
    setSyncMessage(null)
    try {
      if (apiClient.syncTalentPool && !demoRound) {
        const synced = await apiClient.syncTalentPool()
        detailCacheRef.current.clear()
        setSyncMessage(
          `已无损同步：账本原始简历 ${synced.ledgerResumesArchived} 份 · 扫描轮次 ${synced.roundsScanned} 个 · 审阅台共 ${synced.totalInPool} 人`
        )
      }
      await refreshUnifiedCandidates()
      if (activeCandidateUid && activeCandidateDetailCacheKey && apiClient.getTalentPoolCandidate && !demoRound) {
        const refreshedDetail = await apiClient
          .getTalentPoolCandidate(activeCandidateUid, {
            platform: activeCandidatePlatform,
            accountId: activeCandidateAccountId
          })
          .catch(() => null)
        if (refreshedDetail) {
          detailCacheRef.current.set(activeCandidateDetailCacheKey, refreshedDetail)
          setTalentDetail(refreshedDetail)
        }
      }
    } catch (err) {
      setSyncMessage((err as Error)?.message || '同步本地账本失败')
    } finally {
      setSyncing(false)
    }
  }

  const handleLoadDemoRound = () => {
    const demo = createDemoRound()
    const demoBatchList = createDemoBatches()
    setDemoRound(demo)
    setDemoBatches(demoBatchList)
    setActiveBatchScope('all')
    setActiveRoundScope('all')
    setSelectedUids(new Set())
    setInspectorOpen(true)
    const firstBatch = demoBatchList[0]
    setActiveCandidateBatchId(firstBatch?.batchId ?? null)
    setActiveCandidateUid(firstBatch?.candidates[0]?.uid ?? demo.candidates[0]?.uid ?? null)
  }

  const handleExitDemoMode = () => {
    setDemoRound(null)
    setDemoBatches(null)
    setActiveBatchScope('all')
    setActiveRoundScope('all')
    setSelectedUids(new Set())
    setActiveCandidateBatchId(null)
    setActiveCandidateUid(null)
  }

  const handleToggleSelect = (uid: string, checked: boolean) => {
    setSelectedUids((prev) => {
      const next = new Set(prev)
      if (checked) next.add(uid)
      else next.delete(uid)
      return next
    })
  }

  const handleToggleSelectAllVisible = (uids: string[], checked: boolean) => {
    setSelectedUids((prev) => {
      const next = new Set(prev)
      for (const uid of uids) {
        if (checked) next.add(uid)
        else next.delete(uid)
      }
      return next
    })
  }

  const handleOpenInspector = useCallback((uid: string, tab: 'ai' | 'resume' | 'pdf' = 'resume') => {
    setActiveCandidateUid(uid)
    setInspectorTab(tab)
    setInspectorOpen(true)
  }, [])

  const handleSelectCandidateEntry = useCallback(
    (batchId: string | null, uid: string, tab: 'ai' | 'resume' | 'pdf' = 'resume') => {
      setActiveCandidateBatchId(batchId)
      setActiveCandidateUid(uid)
      setInspectorTab(tab)
      setInspectorOpen(true)
    },
    []
  )

  const handleUpdateCandidate = async (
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
  ) => {
    const resolvedBatchId = batchId ?? activeCandidateBatchId
    if (demoRound) {
      setDemoRound((prev) =>
        prev
          ? {
              ...prev,
              candidates: prev.candidates.map((c) => (c.uid === uid ? { ...c, ...patch } : c))
            }
          : prev
      )
      setDemoBatches((prev) =>
        prev
          ? prev.map((b) =>
              !resolvedBatchId || b.batchId === resolvedBatchId
                ? {
                    ...b,
                    candidates: b.candidates.map((c) => (c.uid === uid ? { ...c, ...patch } : c))
                  }
                : b
            )
          : prev
      )
      return
    }
    const targetBatchObj = resolvedBatchId
      ? effectiveBatches.find((b) => b.batchId === resolvedBatchId)
      : undefined
    const targetFromBatch = targetBatchObj?.candidates.find((c) => c.uid === uid)
    const target = targetFromBatch ?? displayedCandidates.find((c) => c.uid === uid)
    const targetRoundId = target?.roundId
    const targetAccountId = target?.accountId ?? targetBatchObj?.accountId ?? undefined
    const matchesTargetCand = (c: ReviewCandidate): boolean => {
      if (c.uid !== uid) return false
      if (target?.platform && c.platform && c.platform !== target.platform) return false
      if (targetAccountId && normalizeAccountId(c.accountId) !== normalizeAccountId(targetAccountId)) {
        return false
      }
      return true
    }

    // Optimistic update for responsive editing (works for both round-bound and unassigned live candidates)
    setCandidates((prev) => prev.map((c) => (matchesTargetCand(c) ? { ...c, ...patch } : c)))
    setBatches((prev) =>
      prev.map((b) =>
        !resolvedBatchId || b.batchId === resolvedBatchId
          ? {
              ...b,
              candidates: b.candidates.map((c) => (matchesTargetCand(c) ? { ...c, ...patch } : c))
            }
          : b
      )
    )
    setScopedRoundCandidates((prev) =>
      prev ? prev.map((c) => (matchesTargetCand(c) ? { ...c, ...patch } : c)) : prev
    )

    if (targetRoundId) {
      await apiClient.updateCandidate(targetRoundId, uid, {
        ...patch,
        ...(resolvedBatchId ? { batchId: resolvedBatchId } : {}),
        ...(targetAccountId ? { accountId: targetAccountId } : {})
      })
    } else if (apiClient.calibrateTalentCandidate) {
      await apiClient.calibrateTalentCandidate(uid, {
        ...(target?.platform ? { platform: target.platform } : {}),
        ...(targetAccountId ? { accountId: targetAccountId } : {}),
        ...patch,
        ...(resolvedBatchId ? { batchId: resolvedBatchId } : {})
      })
    } else {
      return
    }
    detailCacheRef.current.delete(uid)
    if (target?.platform) {
      detailCacheRef.current.delete(toCandidateAccountKey(target.platform, uid, targetAccountId))
    }
    await refreshUnifiedCandidates({ silent: true })
  }

  const handleOpenAttachmentPreview = async (candidate: ReviewCandidate) => {
    captureFocusTrigger()
    setAttachmentCandidate(candidate)
    setAttachmentPreview(null)
    setAttachmentError(null)
    const roundId = candidate.roundId
    if (!apiClient.getAttachmentPreview || !roundId || isDemoRoundId(roundId)) {
      return
    }
    setAttachmentLoading(true)
    try {
      const preview = await apiClient.getAttachmentPreview(roundId, candidate.uid)
      setAttachmentPreview(preview)
    } catch (err) {
      setAttachmentError((err as Error).message || '读取本人附件原件预览失败')
    } finally {
      setAttachmentLoading(false)
    }
  }

  const pushCandidates = useMemo(() => {
    const keys = new Set(pushOverrideUids ?? [...selectedUids])
    const pool =
      effectiveBatches.length > 0
        ? effectiveBatches.flatMap((b) => b.candidates)
        : displayedCandidates
    const eligible = pool.filter((c) => {
      if (!canSelectCandidateForPush(c)) return false
      const accKey = toCandidateAccountKey(c.platform ?? '', c.uid, c.accountId)
      return keys.has(accKey) || keys.has(c.uid)
    })
    return dedupeCandidatesByUid(eligible)
  }, [effectiveBatches, displayedCandidates, pushOverrideUids, selectedUids])

  const pushRoundGroups = useMemo(
    () =>
      groupCandidatesByRoundForPush(
        pushCandidates,
        demoRound?.roundId ?? '',
        demoRound?.platform ?? 'liepin',
        demoRound?.jobContext.title ?? '招聘筛选'
      ),
    [pushCandidates, demoRound]
  )

  const handleSearchReviewers = useCallback(
    async (query: string): Promise<ZhiyuReviewer[]> => {
      if (demoRound) {
        const q = query.trim().toLowerCase()
        if (!q) return DEMO_REVIEWERS
        return DEMO_REVIEWERS.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            r.department.toLowerCase().includes(q) ||
            r.employeeNo.toLowerCase().includes(q)
        )
      }
      return apiClient.searchZhiyuReviewers(query)
    },
    [demoRound, apiClient]
  )

  const refreshZhiyuAuthReady = useCallback(() => {
    if (demoRound) return
    void apiClient
      .getZhiyuAuth(false)
      .then((st) => setZhiyuAuthReady(Boolean(st.authenticated)))
      .catch(() => setZhiyuAuthReady(null))
  }, [apiClient, demoRound])

  // Auto-recheck Zhiyu auth every 2.5s while PushPreviewModal or FinalizationHandoverModal is open & unauthorized
  // so background device-code approval unlocks reviewer search immediately!
  useEffect(() => {
    if ((!pushModalOpen && !handoverModalTarget) || demoRound || zhiyuAuthReady === true) return
    refreshZhiyuAuthReady()
    const timer = window.setInterval(refreshZhiyuAuthReady, 2500)
    return () => window.clearInterval(timer)
  }, [pushModalOpen, handoverModalTarget, demoRound, zhiyuAuthReady, refreshZhiyuAuthReady])

  const handleConfirmPush = async (
    reviewerIds: string[],
    title: string,
    options?: PushPreviewConfirmOptions
  ) => {
    if (pushCandidates.length === 0) return
    const uids = pushCandidates.map((c) => c.uid)
    if (demoRound) {
      const mockBatchId = `ZY-DEMO-${Math.floor(10 + Math.random() * 89)}`
      const nextPushState = {
        status: 'succeeded' as const,
        requestId: `demo-req-${Date.now()}`,
        batchId: mockBatchId
      }
      setDemoRound((prev) =>
        prev
          ? {
              ...prev,
              candidates: prev.candidates.map((c) =>
                uids.includes(c.uid) ? { ...c, pushState: { ...nextPushState } } : c
              )
            }
          : prev
      )
      // Canonical pushState shared across ALL batches so repeat candidates immediately lock
      setDemoBatches((prev) =>
        prev
          ? prev.map((b) => ({
              ...b,
              candidates: b.candidates.map((c) =>
                uids.includes(c.uid) ? { ...c, pushState: { ...nextPushState } } : c
              )
            }))
          : prev
      )
      setPushModalOpen(false)
      setPushOverrideUids(null)
      setSelectedUids(new Set())
      restoreFocusTrigger()
      return
    }

    const cleanRecommendedJobTitle = options?.recommendedJobTitle?.trim() || undefined
    const cleanRecommendedJobKey = options?.recommendedJobKey?.trim() || undefined
    const reviewerProfiles = options?.reviewerProfiles?.map((r) => ({
      userId: r.userId,
      name: r.name,
      department: r.department,
      title: r.title,
      employeeNo: r.employeeNo
    }))

    const selectedPairSet = options?.selectedCandidates
      ? new Set(
          options.selectedCandidates.map((item) =>
            item.accountId
              ? toCandidateAccountKey(item.platform, item.uid, item.accountId)
              : `${item.platform}:${item.uid}`
          )
        )
      : null
    const filteredRoundGroups = pushRoundGroups
      .map((group) => ({
        ...group,
        candidates: selectedPairSet
          ? group.candidates.filter((c) => {
              const plat = c.platform ?? group.platform
              return (
                selectedPairSet.has(toCandidateAccountKey(plat, c.uid, c.accountId)) ||
                selectedPairSet.has(`${plat}:${c.uid}`)
              )
            })
          : group.candidates
      }))
      .filter((group) => group.candidates.length > 0)
    if (filteredRoundGroups.length === 0) return

    // Group strictly by (roundId, platform, accountId) so cross-job / cross-account selections NEVER mix
    for (const group of filteredRoundGroups) {
      const groupTitle =
        filteredRoundGroups.length > 1
          ? cleanRecommendedJobTitle
            ? `${title} · 原${group.jobTitle}`
            : `${title} · ${group.jobTitle}`
          : title
      const candWithAccount = group.candidates.find(
        (c) =>
          Boolean(c.accountName?.trim()) ||
          Boolean(c.accountLabel?.trim()) ||
          (c.accountId && c.accountId !== 'default')
      )
      const resolvedGroupAccount =
        (candWithAccount
          ? `${platformDisplayLabel(group.platform)} · ${candWithAccount.accountDisplayName?.trim() || candWithAccount.accountName?.trim() || candWithAccount.accountLabel?.trim() || candWithAccount.accountId}`
          : undefined) ||
        accountName?.trim() ||
        undefined
      await apiClient.pushZhiyuBatch({
        roundId: group.roundId,
        platform: group.platform,
        ...(group.accountId ? { accountId: group.accountId } : {}),
        ...(group.accountLabel ? { accountLabel: group.accountLabel } : {}),
        candidateUids: group.candidates.map((c) => c.uid),
        reviewerIds,
        ...(reviewerProfiles?.length ? { reviewerProfiles } : {}),
        ...(resolvedGroupAccount ? { account: resolvedGroupAccount } : {}),
        title: groupTitle,
        jobTitle: group.jobTitle,
        ...(cleanRecommendedJobTitle ? { recommendedJobTitle: cleanRecommendedJobTitle } : {}),
        ...(cleanRecommendedJobTitle && cleanRecommendedJobKey
          ? { recommendedJobKey: cleanRecommendedJobKey }
          : {}),
        ...(options?.allowCrossPlatformDuplicatePush
          ? { allowCrossPlatformDuplicatePush: true }
          : {}),
        confirmedByUser: true
      })
    }

    detailCacheRef.current.clear()
    await refreshUnifiedCandidates()
    setPushModalOpen(false)
    setPushOverrideUids(null)
    setSelectedUids(new Set())
    restoreFocusTrigger()
  }

  const handleRunReconcile = async (
    requestId: string
  ): Promise<{ matched: boolean; batchId: string | null }> => {
    if (demoRound) {
      return { matched: false, batchId: null }
    }
    const res = await apiClient.reconcileZhiyuTransaction(requestId)
    detailCacheRef.current.clear()
    await refreshUnifiedCandidates()
    return {
      matched: res.matched,
      batchId: res.transaction.batchId
    }
  }

  const activeAttachmentDownloadUrl = useMemo(() => {
    if (!activeCandidateUid || !apiClient.getTalentPoolAttachmentUrl || demoRound) return null
    return apiClient.getTalentPoolAttachmentUrl(activeCandidateUid, {
      platform: activeCandidatePlatform,
      accountId: activeCandidateAccountId
    })
  }, [activeCandidateUid, activeCandidatePlatform, activeCandidateAccountId, apiClient, demoRound])

  const activeOnlineExportUrl = useMemo(() => {
    if (!activeCandidateUid || !apiClient.getTalentPoolOnlineExportUrl || demoRound) return null
    return apiClient.getTalentPoolOnlineExportUrl(activeCandidateUid, {
      platform: activeCandidatePlatform,
      accountId: activeCandidateAccountId
    })
  }, [activeCandidateUid, activeCandidatePlatform, activeCandidateAccountId, apiClient, demoRound])

  const handleExportOnlineResume = useCallback(
    async (uid: string, format?: 'pdf' | 'word') => {
      if (!apiClient.exportTalentPoolOnlineResume || demoRound) return null
      const res = await apiClient.exportTalentPoolOnlineResume(uid, { format })
      detailCacheRef.current.delete(uid)
      if (activeCandidateDetailCacheKey) {
        detailCacheRef.current.delete(activeCandidateDetailCacheKey)
      }
      setTalentDetail((prev) =>
        prev && prev.profile.uid === uid
          ? {
              ...prev,
              profile: {
                ...prev.profile,
                onlineResumeExport: res.onlineResumeExport
              },
              ...(res.onlineExportContactUrls
                ? { onlineExportContactUrls: res.onlineExportContactUrls }
                : {})
            }
          : prev
      )
      setTalentDetailRetryNonce((n) => n + 1)
      return res.onlineResumeExport
    },
    [apiClient, demoRound, activeCandidateDetailCacheKey]
  )

  const effectivePromptItems = useMemo(
    () => (demoRound ? demoJobPrompts : jobPromptItems),
    [demoRound, demoJobPrompts, jobPromptItems]
  )

  const effectiveAvailablePromptJobs = useMemo<AvailableJobOption[]>(() => {
    if (!demoRound) return availablePromptJobs
    const list: AvailableJobOption[] = []
    const seen = new Set<string>()
    for (const item of demoJobPrompts) {
      seen.add(item.jobKey)
      list.push({
        jobKey: item.jobKey,
        platform: item.platform,
        jobId: item.jobId,
        jobTitle: item.jobTitle,
        hasPrompt: item.prompt.trim().length > 0,
        source: 'saved',
        updatedAt: item.updatedAt
      })
    }
    const demoTitle = demoRound.jobContext.title
    const hasDemoTitle = list.some(
      (j) =>
        j.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() ===
        demoTitle.trim().replace(/\s+/g, ' ').toLowerCase()
    )
    if (!hasDemoTitle) {
      const demoKey = `liepin:${demoRound.jobContext.key || 'demo-job'}`
      if (!seen.has(demoKey)) {
        list.push({
          jobKey: demoKey,
          platform: demoRound.platform,
          jobId: demoRound.jobContext.key || null,
          jobTitle: demoTitle,
          hasPrompt: false,
          source: 'talent_pool',
          updatedAt: null
        })
      }
    }
    return list
  }, [demoRound, demoJobPrompts, availablePromptJobs])

  const configuredPromptCount = useMemo(
    () => effectivePromptItems.filter((item) => item.prompt.trim().length > 0).length,
    [effectivePromptItems]
  )

  const configuredJobTitles = useMemo(() => {
    const set = new Set<string>()
    for (const item of effectivePromptItems) {
      if (item.prompt.trim().length > 0) {
        set.add(item.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase())
      }
    }
    return set
  }, [effectivePromptItems])

  const handleOpenJobPromptsModal = useCallback(
    (
      jobTitle?: string | null,
      platform?: PlatformId | 'all',
      tab: 'master' | 'diff' | 'history' = 'master',
      accountId?: string | null,
      feedbackOverride?: CalibrationFeedbackItem[] | null,
      target?: CalibrationTargetRef | null
    ) => {
      captureFocusTrigger()
      const resolvedTitle = target?.jobTitle ?? jobTitle ?? null
      const resolvedPlatform: 'all' | PlatformId =
        target?.platform && (target.platform === 'all' || isSinglePlatformId(target.platform))
          ? target.platform
          : platform && (platform === 'all' || isSinglePlatformId(platform))
            ? platform
            : 'all'
      const resolvedAccountId =
        target && 'accountId' in target ? (target.accountId ?? null) : (accountId ?? null)
      setJobPromptsInitialTitle(resolvedTitle)
      setJobPromptsInitialPlatform(resolvedPlatform)
      setJobPromptsInitialAccountId(resolvedAccountId)
      setJobPromptsInitialJobKey(target?.jobKey ?? null)
      setJobPromptsInitialEntryKey(target?.entryKey ?? null)
      setJobPromptsInitialTab(tab)
      setJobPromptsFeedbackOverride(feedbackOverride ?? null)
      setJobPromptsLiveSyncError(null)
      setJobPromptsLiveSyncSummary(null)
      setJobPromptsModalOpen(true)
      if (!demoRound) {
        void refreshJobPrompts(false)
      }
    },
    [demoRound, refreshJobPrompts]
  )

  const handleBindFromHistory = useCallback(
    async (payload: BindFromHistoryInput): Promise<BindFromHistoryResult> => {
      if (demoRound || !apiClient.bindJobPromptFromHistory) {
        const src = historicalStandards.find((h) => h.jobKey === payload.sourceJobKey)
        if (!src) throw new Error('未找到对应的过往标准')
        const fallbackKey =
          payload.targetJobKey ||
          `${payload.targetPlatform}:title:${payload.targetJobTitle.trim().toLowerCase()}`
        const saved = await handleSaveJobPrompt(fallbackKey, {
          platform: payload.targetPlatform,
          accountId: payload.targetAccountId,
          accountLabel: payload.targetAccountLabel,
          accountName: payload.targetAccountName,
          jobId: payload.targetJobId,
          jobTitle: payload.targetJobTitle,
          prompt: src.prompt,
          platformKeywords: src.platformKeywords
            ? JSON.parse(JSON.stringify(src.platformKeywords))
            : undefined,
          calibrationStatus: 'calibrating',
          revisionSummary: `复用过往标准《${src.jobTitle}》(v${src.version})`,
          autoPushConfig: null
        })
        const boundFrom = {
          jobKey: src.jobKey,
          jobTitle: src.jobTitle,
          platform: src.platform,
          accountId: src.accountId ?? null,
          version: src.version,
          boundAt: new Date().toISOString()
        }
        return {
          item: { ...saved, boundFrom },
          overwroteExisting: false,
          previousRevisionVersion: null,
          boundFrom
        }
      }
      const res = await apiClient.bindJobPromptFromHistory(payload)
      await refreshJobPrompts(false)
      return res
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [demoRound, apiClient, historicalStandards, refreshJobPrompts]
  )

  const handleSyncLiveJobPrompts = async (
    platform: PlatformId | 'all' = 'all',
    accountId?: string
  ) => {
    if (demoRound) {
      setJobPromptsLiveSyncSummary(null)
      setJobPromptsLiveSyncError('演练模式不发起真实平台网络同步，仅支持本地内存态配置演示。')
      return
    }
    await refreshJobPrompts(true, platform, accountId)
  }

  const handleSaveJobPrompt = async (
    jobKey: string,
    payload: SaveJobPromptPayload
  ): Promise<JobPromptRecord> => {
    if (demoRound || !apiClient.saveJobPrompt) {
      const prevExisting = demoJobPrompts.find((p) => p.jobKey === jobKey)
      const nowIso = new Date().toISOString()
      const contentChanged =
        !prevExisting ||
        prevExisting.prompt !== payload.prompt ||
        JSON.stringify(prevExisting.platformKeywords ?? null) !==
          JSON.stringify(payload.platformKeywords ?? null)
      const nextVersion = prevExisting
        ? contentChanged
          ? (prevExisting.version ?? 1) + 1
          : Math.max(1, prevExisting.version ?? 1)
        : 1
      const nextAutoPushConfig =
        payload.autoPushConfig === undefined
          ? prevExisting?.autoPushConfig
          : payload.autoPushConfig === null
            ? null
            : {
                enabled: payload.autoPushConfig.enabled,
                enabledAt: payload.autoPushConfig.enabled
                  ? prevExisting?.autoPushConfig?.enabled && prevExisting.autoPushConfig.enabledAt
                    ? prevExisting.autoPushConfig.enabledAt
                    : nowIso
                  : null,
                recommendedJobTitle: payload.autoPushConfig.recommendedJobTitle ?? null,
                recommendedJobKey: payload.autoPushConfig.recommendedJobKey ?? null,
                reviewerIds: payload.autoPushConfig.reviewerIds,
                reviewerProfiles: payload.autoPushConfig.reviewerProfiles ?? [],
                updatedAt: nowIso
              }
      const record: JobPromptRecord = {
        jobKey,
        platform: payload.platform ?? prevExisting?.platform ?? 'all',
        jobId: payload.jobId !== undefined ? payload.jobId : prevExisting?.jobId ?? null,
        jobTitle: payload.jobTitle.trim(),
        prompt: payload.prompt,
        updatedAt: nowIso,
        ...(payload.platformKeywords ? { platformKeywords: payload.platformKeywords } : {}),
        calibrationStatus: payload.calibrationStatus ?? prevExisting?.calibrationStatus ?? 'calibrating',
        version: nextVersion,
        ...(payload.handedOverAt !== undefined
          ? { handedOverAt: payload.handedOverAt }
          : prevExisting?.handedOverAt !== undefined
            ? { handedOverAt: prevExisting.handedOverAt }
            : {}),
        ...(nextAutoPushConfig !== undefined ? { autoPushConfig: nextAutoPushConfig } : {}),
        ...(payload.accountId ?? prevExisting?.accountId
          ? { accountId: payload.accountId ?? prevExisting?.accountId }
          : {}),
        ...(payload.accountLabel ?? prevExisting?.accountLabel
          ? { accountLabel: payload.accountLabel ?? prevExisting?.accountLabel }
          : {}),
        ...(payload.accountName ?? prevExisting?.accountName
          ? { accountName: payload.accountName ?? prevExisting?.accountName }
          : {}),
        revisions: contentChanged
          ? [
              {
                version: nextVersion,
                prompt: payload.prompt,
                ...(payload.platformKeywords ? { platformKeywords: payload.platformKeywords } : {}),
                summary: payload.revisionSummary ?? `保存主画像 v${nextVersion}`,
                feedbackCount: payload.feedbackCount ?? 0,
                createdAt: nowIso
              },
              ...(prevExisting?.revisions ?? [])
            ].slice(0, 15)
          : prevExisting?.revisions
      }
      setDemoJobPrompts((prev) => [record, ...prev.filter((p) => p.jobKey !== jobKey)])
      return record
    }
    const res = await apiClient.saveJobPrompt(jobKey, payload)
    await refreshJobPrompts(false)
    return res.item
  }

  const handleDeleteJobPrompt = async (jobKey: string): Promise<void> => {
    if (demoRound || !apiClient.deleteJobPrompt) {
      setDemoJobPrompts((prev) => prev.filter((p) => p.jobKey !== jobKey))
      return
    }
    await apiClient.deleteJobPrompt(jobKey)
    await refreshJobPrompts(false)
  }

  const handleGenerateJobPrompt = async (
    payload: JobPromptGenerateRequest
  ): Promise<JobPromptGenerateResponse> => {
    if (demoRound || !apiClient.generateJobPrompt) {
      const mode: 'create' | 'polish' = payload.currentPrompt?.trim() ? 'polish' : 'create'
      const hintLine = payload.extraHint?.trim()
        ? `补充侧重：${payload.extraHint.trim()}`
        : '补充侧重：优先本人直接负责核心研发与量产/项目交付经历。'
      const baseLines = [
        `【${payload.jobTitle} · 演示岗位筛选提示词】`,
        `1. 核心聚焦方向与硬门槛：聚焦「${payload.jobTitle}」核心技术栈与本人独立项目交付经历；${hintLine}`,
        '2. 检索同义词 / 可迁移背景与卡片宽召回要点：列表卡片阶段请覆盖同类岗位别称与上下游科学仪器/工业设备背景，切勿仅凭字面头衔误杀高匹配候选人。',
        '3. 优先加分项：具备高端科学仪器、精密装备、核心模块从 0 到 1 研发及完整量产闭环经验者优先。',
        '4. 明确排除项与在线简历全文初筛核查重点：排除仅做纯运维/纯外包支持且无核心设计产出的经历；进入在线简历全文后逐项核验院校、起止年限与本人具体职责，未体现项写入 gaps 待核实。'
      ]
      if (mode === 'polish' && payload.currentPrompt?.trim()) {
        baseLines.push('', '（已保留原有提示词要求）：', payload.currentPrompt.trim())
      }
      return {
        prompt: baseLines.join('\n'),
        mode,
        provider: 'demo-local',
        model: 'demo-local-template',
        usedCandidateContextCount: 0
      }
    }
    return apiClient.generateJobPrompt(payload)
  }

  const handleCalibrateJobPrompt = async (
    payload: JobPromptCalibrateRequest
  ): Promise<JobPromptCalibrateResponse> => {
    if (demoRound || !apiClient.calibrateJobPrompt) {
      const fpNotes = payload.feedbackItems
        .filter((f) => f.humanVerdict === 'false_positive' && f.calibrationNote)
        .map((f) => f.calibrationNote)
      const fnNotes = payload.feedbackItems
        .filter((f) => f.humanVerdict === 'false_negative' && f.calibrationNote)
        .map((f) => f.calibrationNote)
      const lines = [
        payload.currentPrompt.trim() || `【${payload.jobTitle} · 通用核心 JD 画像】\n1. 核心聚焦方向与硬门槛：聚焦核心研发与独立项目交付经历。`,
        '',
        '【基于本轮人工纠偏补充规则】',
        ...(fpNotes.length > 0
          ? [`- 明确排除反例：${fpNotes.join('；')}`]
          : ['- 明确排除反例：排除仅做纯应用层或缺少核心交付深度的背景']),
        ...(fnNotes.length > 0 ? [`- 避免误杀（可迁移加分）：${fnNotes.join('；')}`] : []),
        ...(payload.extraHint?.trim() ? [`- HR 补充说明：${payload.extraHint.trim()}`] : [])
      ]
      return {
        revisedPrompt: lines.join('\n'),
        changeSummary: [
          fpNotes.length > 0
            ? `结合 ${fpNotes.length} 条 AI 误报反馈新增明确排除规则`
            : '细化岗位排除反例边界',
          ...(fnNotes.length > 0 ? [`结合 ${fnNotes.length} 条 AI 漏报反馈补充可迁移加分项`] : [])
        ],
        usedFeedbackCount: payload.feedbackItems.length,
        provider: 'demo-local',
        model: 'demo-calibration-preview'
      }
    }
    return apiClient.calibrateJobPrompt(payload)
  }

  const handleRollbackJobPrompt = async (
    jobKey: string,
    version: number
  ): Promise<JobPromptRecord> => {
    if (demoRound || !apiClient.rollbackJobPrompt) {
      const existing = demoJobPrompts.find((p) => p.jobKey === jobKey)
      const target = existing?.revisions?.find((r) => r.version === version)
      if (!existing || !target) throw new Error(`未找到历史版本 v${version}`)
      const nextVer = (existing.version ?? 1) + 1
      const nowIso = new Date().toISOString()
      const restored: JobPromptRecord = {
        ...existing,
        prompt: target.prompt,
        platformKeywords: target.platformKeywords,
        version: nextVer,
        updatedAt: nowIso,
        revisions: [
          {
            version: nextVer,
            prompt: target.prompt,
            platformKeywords: target.platformKeywords,
            summary: `回滚至 v${version}`,
            feedbackCount: 0,
            createdAt: nowIso
          },
          ...(existing.revisions ?? [])
        ].slice(0, 15)
      }
      setDemoJobPrompts((prev) => [restored, ...prev.filter((p) => p.jobKey !== jobKey)])
      return restored
    }
    const res = await apiClient.rollbackJobPrompt(jobKey, version)
    await refreshJobPrompts(false)
    return res.item
  }

  const activeCalibrationJobTitle = useMemo(
    () => jobPromptsInitialTitle ?? displayedCandidates.find((c) => c.uid === activeCandidateUid)?.jobTitle ?? null,
    [jobPromptsInitialTitle, displayedCandidates, activeCandidateUid]
  )

  const activeCalibrationMetrics = useMemo(() => {
    if (!activeCalibrationJobTitle?.trim()) return EMPTY_CALIBRATION_METRICS
    const scoped = filterCandidatesForCalibrationScope(displayedCandidates, activeCalibrationJobTitle)
    return computeCalibrationMetrics(scoped)
  }, [displayedCandidates, activeCalibrationJobTitle])

  const activeFeedbackItems = useMemo(
    () =>
      activeCalibrationJobTitle?.trim()
        ? collectCalibrationFeedbackItems(displayedCandidates, activeCalibrationJobTitle)
        : [],
    [displayedCandidates, activeCalibrationJobTitle]
  )

  const { activeOnlineJobTitles, offlineOnlyJobTitles } = useMemo(() => {
    const norm = (t: string) => t.trim().replace(/\s+/g, ' ').toLowerCase()
    const activeSet = new Set<string>()
    const offlineSet = new Set<string>()
    for (const opt of effectiveAvailablePromptJobs) {
      const k = norm(opt.jobTitle)
      if (!k) continue
      if (opt.jobStatus === 'offline') offlineSet.add(k)
      else activeSet.add(k)
    }
    for (const rec of effectivePromptItems) {
      const k = norm(rec.jobTitle)
      if (!k) continue
      if (rec.jobStatus === 'offline') offlineSet.add(k)
      else if (rec.jobStatus === 'active') activeSet.add(k)
    }
    for (const h of historicalStandards) {
      const k = norm(h.jobTitle)
      if (k) offlineSet.add(k)
    }
    for (const a of archivedPromptJobs) {
      const k = norm(a.jobTitle)
      if (k) offlineSet.add(k)
    }
    for (const k of activeSet) {
      offlineSet.delete(k)
    }
    return { activeOnlineJobTitles: activeSet, offlineOnlyJobTitles: offlineSet }
  }, [effectiveAvailablePromptJobs, effectivePromptItems, historicalStandards, archivedPromptJobs])

  const handleOpenBusinessFeedbackDiff = useCallback(
    (jobTitle: string | null, target?: CalibrationTargetRef | null) => {
      const effectiveTitle = target?.jobTitle ?? jobTitle
      const norm = effectiveTitle?.trim().replace(/\s+/g, ' ').toLowerCase() ?? ''
      const jobSummary =
        zhiyuJobSummaries.find((s) => s.normJobTitle === norm) ?? null
      const scopePlatform =
        target?.platform && (target.platform === 'all' || isSinglePlatformId(target.platform))
          ? target.platform
          : undefined
      const scopeAccountId = target?.accountId ?? null
      const scopeJobKey = target?.jobKey ?? null
      const hrFeedback = collectCalibrationFeedbackItems(displayedCandidates, effectiveTitle, {
        platform: scopePlatform,
        accountId: scopeAccountId,
        jobKey: scopeJobKey,
        maxItems: Number.MAX_SAFE_INTEGER
      })
      const mergedSummary = extractZhiyuRejectFeedbackSummary({
        candidates: displayedCandidates,
        jobTitle: effectiveTitle,
        platform: scopePlatform,
        accountId: scopeAccountId,
        jobKey: scopeJobKey,
        summarySamples: jobSummary?.rejectFeedbackSamples,
        existingHrFeedback: hrFeedback,
        maxItems: Number.MAX_SAFE_INTEGER
      })
      handleOpenJobPromptsModal(
        effectiveTitle,
        scopePlatform,
        'diff',
        scopeAccountId,
        mergedSummary.items,
        target
      )
    },
    [zhiyuJobSummaries, displayedCandidates, handleOpenJobPromptsModal]
  )

  const handleHandoffToBot = async (
    jobTitle?: string | null,
    record?: JobPromptRecord | null
  ) => {
    const title = (jobTitle ?? activeCalibrationJobTitle ?? '').trim() || '当前岗位'
    const resolvedRecord =
      record ??
      effectivePromptItems.find(
        (p) =>
          p.platform === 'all' &&
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() ===
            title.trim().replace(/\s+/g, ' ').toLowerCase()
      ) ??
      effectivePromptItems.find(
        (p) =>
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() ===
          title.trim().replace(/\s+/g, ' ').toLowerCase()
      ) ??
      null
    captureFocusTrigger()
    setHandoverModalTarget({ jobTitle: title, record: resolvedRecord })
    if (!demoRound) {
      void apiClient
        .getZhiyuAuth(false)
        .then((st) => setZhiyuAuthReady(Boolean(st.authenticated)))
        .catch(() => setZhiyuAuthReady(null))
      if (availablePromptJobs.length === 0) {
        void refreshJobPrompts(false)
      }
    }
  }

  const handleConfirmHandoverModal = async (payload: FinalizationHandoverSavePayload) => {
    if (!handoverModalTarget) return
    const title = handoverModalTarget.jobTitle
    let finalRecord = handoverModalTarget.record
    const nowIso = new Date().toISOString()

    if (finalRecord) {
      finalRecord = await handleSaveJobPrompt(finalRecord.jobKey, {
        platform: finalRecord.platform,
        jobId: finalRecord.jobId,
        accountId: finalRecord.accountId ?? null,
        accountLabel: finalRecord.accountLabel ?? null,
        accountName: finalRecord.accountName ?? null,
        jobTitle: finalRecord.jobTitle,
        prompt: finalRecord.prompt,
        platformKeywords: finalRecord.platformKeywords,
        calibrationStatus: 'calibrated',
        handedOverAt: nowIso,
        autoPushConfig: {
          enabled: payload.enabled,
          recommendedJobTitle: payload.recommendedJobTitle,
          recommendedJobKey: payload.recommendedJobKey,
          reviewerIds: payload.reviewerIds,
          reviewerProfiles: payload.reviewerProfiles
        },
        revisionSummary: payload.enabled
          ? '定稿放行并开启收到已验证附件原件自动推知遇'
          : '定稿放行（人工审阅模式）'
      })
    }

    setHandoverModalTarget(null)
    restoreFocusTrigger()

    if (!payload.notifyBot) {
      setSyncMessage(
        payload.enabled
          ? `已保存「${title}」自动推知遇设置（${payload.reviewerIds.length} 位默认面试官，仅对开启后新原件生效）。`
          : `已将「${title}」切回人工审阅模式（关闭自动推知遇）。`
      )
      return
    }

    const cmd = buildBotHandoffCommand({
      jobTitle: title,
      record: finalRecord,
      metrics: activeCalibrationMetrics
    })
    try {
      await navigator.clipboard?.writeText(cmd)
      setSyncMessage(
        payload.enabled
          ? `已定稿「${title}」并开启自动推知遇，已切换至 @zp 聊天框（口令已预填并复制）。`
          : `已定稿「${title}」并切换至 @zp 聊天框（口令已预填并复制）。`
      )
    } catch {
      setSyncMessage(`已定稿「${title}」：${cmd}`)
    }
    onFocusAiChat?.(cmd)
  }

  const primaryPushGroup = pushRoundGroups[0]
  const pushModalAutoPrefill = useMemo(() => {
    if (!primaryPushGroup) return null
    const normTitle = primaryPushGroup.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase()
    if (!normTitle) return null
    const matched =
      effectivePromptItems.find(
        (p) =>
          p.platform === primaryPushGroup.platform &&
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normTitle &&
          (p.autoPushConfig?.reviewerProfiles?.length ?? 0) > 0
      ) ??
      effectivePromptItems.find(
        (p) =>
          p.platform === 'all' &&
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normTitle &&
          (p.autoPushConfig?.reviewerProfiles?.length ?? 0) > 0
      ) ??
      effectivePromptItems.find(
        (p) =>
          p.jobTitle.trim().replace(/\s+/g, ' ').toLowerCase() === normTitle &&
          (p.autoPushConfig?.reviewerProfiles?.length ?? 0) > 0
      )
    if (!matched?.autoPushConfig) return null
    const isAutoPushRetry = pushCandidates.some(
      (c) => c.pushState.status === 'failed' && c.pushState.pushMode === 'auto'
    )
    if (!isAutoPushRetry) return null
    return {
      recommendedJobTitle: matched.autoPushConfig.recommendedJobTitle ?? null,
      recommendedJobKey: matched.autoPushConfig.recommendedJobKey ?? null,
      reviewers: matched.autoPushConfig.reviewerProfiles.map((r) => ({ ...r }))
    }
  }, [primaryPushGroup, effectivePromptItems, pushCandidates])
  const anyModalOpen = Boolean(
    pushModalOpen ||
      handoverModalTarget ||
      reconcileCandidate ||
      attachmentCandidate ||
      jobPromptsModalOpen
  )
  const dataErTheme = deskThemeMode === 'light' ? 'light' : 'dark'
  const dataErPaper = deskThemeMode === 'dark-tinted' ? 'tinted' : 'warm'

  return (
    <div
      className="er-theme-scope flex h-full min-h-0 flex-1 flex-col overflow-hidden"
      data-er-theme={dataErTheme}
      data-er-paper={dataErPaper}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <ReviewWorkbench
          candidates={displayedCandidates}
          batches={effectiveBatches}
          defaultPlatform={firstEnabledPlatform}
          disabledPlatforms={disabledPlatforms}
          configuredAccounts={configuredAccounts}
          onFocusChannelSlot={onFocusChannelSlot}
          activeBatchScope={activeBatchScope}
          onChangeBatchScope={setActiveBatchScope}
          activeCandidateBatchId={activeCandidateBatchId}
          onSelectCandidateEntry={handleSelectCandidateEntry}
          isDemoMode={Boolean(demoRound)}
          loading={loading}
          loadError={demoRound ? null : loadError}
          onRetryLoad={() => void refreshUnifiedCandidates()}
          fullTextMatchedUids={fullTextMatchedUids}
          onSearchQueryChange={setSearchQuery}
          selectedUids={selectedUids}
          onToggleSelect={handleToggleSelect}
          onToggleSelectAllVisible={handleToggleSelectAllVisible}
          onClearSelection={() => setSelectedUids(new Set())}
          inspectorOpen={inspectorOpen}
          activeCandidateUid={activeCandidateUid}
          inspectorTab={inspectorTab}
          highlightedCitation={highlightedCitation}
          talentDetail={talentDetail}
          talentDetailLoading={talentDetailLoading}
          talentDetailError={talentDetailError}
          onRetryTalentDetail={() => {
            if (activeCandidateUid) {
              detailCacheRef.current.delete(activeCandidateUid)
              if (activeCandidateDetailCacheKey) {
                detailCacheRef.current.delete(activeCandidateDetailCacheKey)
              }
              setTalentDetailRetryNonce((n) => n + 1)
            }
          }}
          attachmentDownloadUrl={activeAttachmentDownloadUrl}
          onlineExportDownloadUrl={activeOnlineExportUrl}
          onOpenExternalAttachment={onOpenExternalAttachment}
          onExportOnlineResume={
            apiClient.exportTalentPoolOnlineResume && !demoRound
              ? handleExportOnlineResume
              : undefined
          }
          onOpenInspector={handleOpenInspector}
          onCloseInspector={() => setInspectorOpen(false)}
          onChangeInspectorTab={setInspectorTab}
          onHighlightCitation={(uid, index) => setHighlightedCitation({ uid, index })}
          onUpdateCandidate={(uid, patch, batchId) => void handleUpdateCandidate(uid, patch, batchId)}
          onOpenPushPreview={(override) => {
            captureFocusTrigger()
            setPushOverrideUids(override ?? null)
            setPushModalOpen(true)
            if (!demoRound) {
              void apiClient
                .getZhiyuAuth(false)
                .then((st) => setZhiyuAuthReady(Boolean(st.authenticated)))
                .catch(() => setZhiyuAuthReady(null))
              if (availablePromptJobs.length === 0) {
                void refreshJobPrompts(false)
              }
            }
          }}
          onOpenUnknownReconcile={(cand) => {
            captureFocusTrigger()
            setReconcileCandidate(cand)
          }}
          onOpenAttachmentPreview={(cand) => void handleOpenAttachmentPreview(cand)}
          onOpenZhiyuBatch={(batchId) => onOpenZhiyuBatch?.(batchId)}
          onStartQuickSourcing={() => onFocusAiChat?.()}
          onLoadDemoRound={handleLoadDemoRound}
          onExitDemoMode={handleExitDemoMode}
          onSyncTalentPool={() => void handleSyncAndRefresh()}
          configuredJobTitles={configuredJobTitles}
          onOpenJobPromptForJob={(jobTitle, platform, accountId, target) =>
            handleOpenJobPromptsModal(jobTitle, platform, 'master', accountId, null, target)
          }
          rounds={demoRound ? [] : rounds}
          activeRoundScope={activeRoundScope}
          onChangeRoundScope={(scope) => setActiveRoundScope(scope)}
          configuredPromptCount={configuredPromptCount}
          onOpenJobPrompts={(jobTitle, platform, accountId, target) =>
            handleOpenJobPromptsModal(jobTitle, platform, 'master', accountId, null, target)
          }
          jobPromptItems={effectivePromptItems}
          availableJobs={effectiveAvailablePromptJobs}
          activeJobTitles={activeOnlineJobTitles}
          offlineJobTitles={offlineOnlyJobTitles}
          zhiyuJobSummaries={zhiyuJobSummaries}
          zhiyuSyncing={zhiyuSyncing}
          zhiyuLastSyncAt={zhiyuLastSyncAt}
          zhiyuDegradedError={zhiyuDegradedError}
          onSyncZhiyuResults={(opts) => void triggerZhiyuResultsSync({ force: true, ...opts })}
          onOpenZhiyuAuth={onOpenZhiyuBatch ? () => onOpenZhiyuBatch('') : undefined}
          onOpenBusinessFeedbackDiff={handleOpenBusinessFeedbackDiff}
          onOpenCalibrationDiff={(jobTitle, target) =>
            handleOpenJobPromptsModal(
              target?.jobTitle ?? jobTitle,
              target?.platform ?? undefined,
              'diff',
              target?.accountId ?? null,
              null,
              target
            )
          }
          onHandoffToBot={(jobTitle, rec) => void handleHandoffToBot(jobTitle, rec)}
          syncing={syncing}
          syncMessage={syncMessage}
          onDismissSyncMessage={() => setSyncMessage(null)}
          diagnostics={diagnostics}
          diagOpen={diagOpen}
          diagLoading={diagLoading}
          onToggleDiag={() => setDiagOpen((v) => !v)}
          onRefreshDiag={() => void refreshDiagnostics()}
          headerAction={headerAction}
          deskThemeMode={deskThemeMode}
          onChangeDeskThemeMode={handleChangeDeskThemeMode}
          anyModalOpen={anyModalOpen}
        />
      </div>

      {/* Modals */}
      {primaryPushGroup && (
        <PushPreviewModal
          open={pushModalOpen}
          isDemoMode={Boolean(demoRound)}
          platform={primaryPushGroup.platform}
          roundId={primaryPushGroup.roundId}
          jobTitle={primaryPushGroup.jobTitle}
          candidates={pushCandidates}
          roundGroups={pushRoundGroups}
          availableJobOptions={effectiveAvailablePromptJobs}
          initialRecommendedJobTitle={pushModalAutoPrefill?.recommendedJobTitle ?? null}
          initialRecommendedJobKey={pushModalAutoPrefill?.recommendedJobKey ?? null}
          initialReviewers={pushModalAutoPrefill?.reviewers}
          zhiyuAuthenticated={demoRound ? true : zhiyuAuthReady}
          onRefreshZhiyuAuth={refreshZhiyuAuthReady}
          onOpenZhiyuAuth={
            onOpenZhiyuBatch
              ? () => {
                  setPushModalOpen(false)
                  setPushOverrideUids(null)
                  onOpenZhiyuBatch('')
                }
              : undefined
          }
          onSearchReviewers={handleSearchReviewers}
          onConfirmPush={handleConfirmPush}
          onClose={() => {
            setPushModalOpen(false)
            setPushOverrideUids(null)
            restoreFocusTrigger()
          }}
        />
      )}

      <FinalizationHandoverModal
        open={Boolean(handoverModalTarget)}
        isDemoMode={Boolean(demoRound)}
        jobTitle={handoverModalTarget?.jobTitle ?? activeCalibrationJobTitle ?? '当前岗位'}
        record={handoverModalTarget?.record ?? null}
        availableJobOptions={effectiveAvailablePromptJobs}
        zhiyuAuthenticated={demoRound ? true : zhiyuAuthReady}
        onRefreshZhiyuAuth={refreshZhiyuAuthReady}
        onOpenZhiyuAuth={
          onOpenZhiyuBatch
            ? () => {
                setHandoverModalTarget(null)
                onOpenZhiyuBatch('')
              }
            : undefined
        }
        onSearchReviewers={handleSearchReviewers}
        onConfirmHandover={handleConfirmHandoverModal}
        onClose={() => {
          setHandoverModalTarget(null)
          restoreFocusTrigger()
        }}
      />

      <UnknownReconcileModal
        open={Boolean(reconcileCandidate)}
        candidate={reconcileCandidate}
        platform={reconcileCandidate?.platform ?? firstEnabledPlatform}
        onRunReconcile={handleRunReconcile}
        onOpenBatch={(batchId) => onOpenZhiyuBatch?.(batchId)}
        onClose={() => {
          setReconcileCandidate(null)
          restoreFocusTrigger()
        }}
      />

      <AttachmentPreviewModal
        open={Boolean(attachmentCandidate)}
        candidate={attachmentCandidate}
        preview={attachmentPreview}
        loading={attachmentLoading}
        error={attachmentError}
        onOpenExternal={
          attachmentCandidate?.attachment.localPath && onOpenExternalAttachment
            ? () => onOpenExternalAttachment(attachmentCandidate.attachment.localPath!)
            : undefined
        }
        onClose={() => {
          setAttachmentCandidate(null)
          setAttachmentPreview(null)
          setAttachmentError(null)
          restoreFocusTrigger()
        }}
      />

      <CalibrationDiffDrawer
        open={jobPromptsModalOpen}
        disabledPlatforms={disabledPlatforms}
        configuredAccounts={configuredAccounts}
        onFocusChannelSlot={onFocusChannelSlot}
        initialTab={jobPromptsInitialTab}
        initialPlatformFilter={jobPromptsInitialPlatform}
        initialAccountId={jobPromptsInitialAccountId}
        initialJobKey={jobPromptsInitialJobKey}
        initialEntryKey={jobPromptsInitialEntryKey}
        isDemoMode={Boolean(demoRound)}
        items={effectivePromptItems}
        availableJobs={effectiveAvailablePromptJobs}
        historicalStandards={historicalStandards}
        initialJobTitle={jobPromptsInitialTitle}
        candidates={displayedCandidates}
        zhiyuJobSummaries={zhiyuJobSummaries}
        feedbackItems={activeFeedbackItems}
        initialFeedbackOverride={jobPromptsFeedbackOverride}
        metrics={activeCalibrationMetrics}
        syncingLive={jobPromptsSyncingLive}
        liveSyncError={jobPromptsLiveSyncError}
        liveSyncSummary={jobPromptsLiveSyncSummary}
        onSyncLiveJobs={handleSyncLiveJobPrompts}
        onSavePrompt={handleSaveJobPrompt}
        onDeletePrompt={handleDeleteJobPrompt}
        onBindFromHistory={handleBindFromHistory}
        onGeneratePrompt={handleGenerateJobPrompt}
        onCalibratePrompt={handleCalibrateJobPrompt}
        onRollbackPrompt={handleRollbackJobPrompt}
        onHandoffToBot={handleHandoffToBot}
        onClose={() => {
          setJobPromptsModalOpen(false)
          setJobPromptsInitialTitle(null)
          setJobPromptsInitialPlatform('all')
          setJobPromptsInitialAccountId(null)
          setJobPromptsInitialJobKey(null)
          setJobPromptsInitialEntryKey(null)
          setJobPromptsFeedbackOverride(null)
          restoreFocusTrigger()
        }}
      />
    </div>
  )
}

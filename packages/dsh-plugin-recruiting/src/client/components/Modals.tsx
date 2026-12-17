import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, Briefcase, ChevronDown, ExternalLink, FileText, KeyRound, RotateCcw, Search, ShieldAlert, Users, X, Zap } from 'lucide-react'
import type {
  AvailableJobOption,
  JobAutoPushReviewerSnapshot,
  JobPromptRecord,
  OpenAttachmentPreview,
  PlatformId,
  ReviewCandidate,
  ZhiyuDeviceAuthStartResult,
  ZhiyuReviewer
} from '../../shared/types.js'
import {
  formatCrossPlatformMatchByLabels
} from '../../shared/dedup-semantics.js'
import {
  formatOneIdShort,
  platformDisplayLabel,
  platformShortLabel,
  resolveManualPushFileSourceKind,
  type PushRoundGroup
} from '../lib/review-utils.js'

const MAX_SELECTED_REVIEWERS = 20

export interface PushPreviewConfirmOptions {
  recommendedJobTitle?: string
  recommendedJobKey?: string
  reviewerProfiles?: ZhiyuReviewer[]
  selectedCandidates?: Array<{ platform: PlatformId; uid: string; accountId?: string | null }>
  allowCrossPlatformDuplicatePush?: boolean
}

export interface RecommendedJobSuggestionItem {
  jobTitle: string
  jobKey?: string | null
  jobStatus?: 'active' | 'offline' | 'unknown'
  hasPrompt?: boolean
}

export function normalizePushJobTitle(title: string | null | undefined): string {
  return (title ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

export function isCrossJobRecommendationTitle(
  sourceJobTitle: string,
  recommendedJobTitle: string,
  isMultiRound = false
): boolean {
  const cleanRec = recommendedJobTitle.trim()
  if (!cleanRec) return false
  if (isMultiRound) return true
  return normalizePushJobTitle(cleanRec) !== normalizePushJobTitle(sourceJobTitle)
}

export function buildDefaultPushBatchTitle(params: {
  platform: PlatformId
  sourceJobTitle: string
  roundId: string
  isMultiRound: boolean
  recommendedJobTitle?: string
}): string {
  const platLabel = platformDisplayLabel(params.platform)
  const cleanRec = (params.recommendedJobTitle ?? '').trim()
  if (params.isMultiRound) {
    return cleanRec ? `${platLabel}-${cleanRec}-跨岗批量推荐` : `${platLabel}-跨岗位批量推送`
  }
  const effectiveTitle = cleanRec || params.sourceJobTitle
  return `${platLabel}-${effectiveTitle}-${params.roundId}`
}

export function buildRecommendedJobSuggestions(
  options: readonly AvailableJobOption[] | undefined,
  extraTitles: readonly string[] = []
): RecommendedJobSuggestionItem[] {
  const byNorm = new Map<string, RecommendedJobSuggestionItem>()
  for (const opt of options ?? []) {
    const title = opt.jobTitle.trim()
    const norm = normalizePushJobTitle(title)
    if (!norm) continue
    const existing = byNorm.get(norm)
    if (!existing) {
      byNorm.set(norm, {
        jobTitle: title,
        jobKey: opt.jobKey ?? null,
        jobStatus: opt.jobStatus ?? 'unknown',
        hasPrompt: Boolean(opt.hasPrompt)
      })
    } else {
      if (existing.jobStatus !== 'active' && opt.jobStatus === 'active') {
        existing.jobStatus = 'active'
      }
      if (!existing.hasPrompt && opt.hasPrompt) {
        existing.hasPrompt = true
      }
      if (!existing.jobKey && opt.jobKey) {
        existing.jobKey = opt.jobKey
      }
    }
  }
  for (const raw of extraTitles) {
    const title = raw.trim()
    const norm = normalizePushJobTitle(title)
    if (!norm || byNorm.has(norm)) continue
    byNorm.set(norm, {
      jobTitle: title,
      jobKey: null,
      jobStatus: 'unknown',
      hasPrompt: false
    })
  }
  const statusRank = (s?: 'active' | 'offline' | 'unknown'): number =>
    s === 'active' ? 0 : s === 'offline' ? 2 : 1
  return [...byNorm.values()].sort((a, b) => {
    const sr = statusRank(a.jobStatus) - statusRank(b.jobStatus)
    if (sr !== 0) return sr
    if (Boolean(a.hasPrompt) !== Boolean(b.hasPrompt)) return a.hasPrompt ? -1 : 1
    return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
  })
}

/* =========================================================
   0. SHARED ZHIYU MULTI-REVIEWER PICKER (Item #193 + #230)
   ========================================================= */
export interface ZhiyuReviewerMultiPickerProps {
  open: boolean
  isDemoMode: boolean
  disabled?: boolean
  sectionTitle?: string
  zhiyuAuthenticated?: boolean | null
  selectedReviewers: Map<string, ZhiyuReviewer>
  onChangeSelectedReviewers: (next: Map<string, ZhiyuReviewer>) => void
  onSearchReviewers: (query: string) => Promise<ZhiyuReviewer[]>
  onOpenZhiyuAuth?: () => void
  onRefreshZhiyuAuth?: () => void
}

export function ZhiyuReviewerMultiPicker({
  open,
  isDemoMode,
  disabled = false,
  sectionTitle = '2. 检索并指定知遇业务面试官（支持多选联合筛选 · 同名强区分）',
  zhiyuAuthenticated = null,
  selectedReviewers,
  onChangeSelectedReviewers,
  onSearchReviewers,
  onOpenZhiyuAuth,
  onRefreshZhiyuAuth
}: ZhiyuReviewerMultiPickerProps) {
  const [reviewerQuery, setReviewerQuery] = useState('')
  const [reviewers, setReviewers] = useState<ZhiyuReviewer[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<{ code?: string; message: string } | null>(null)
  const searchSeqRef = useRef(0)

  const selectedReviewerList = useMemo(() => [...selectedReviewers.values()], [selectedReviewers])

  useEffect(() => {
    if (!open) return
    setReviewerQuery('')
    setSearchError(null)
  }, [open])

  useEffect(() => {
    if (!open) return
    if (!isDemoMode && zhiyuAuthenticated === false) {
      setReviewers([])
      setSearching(false)
      return
    }
    const q = reviewerQuery.trim()
    const seq = ++searchSeqRef.current
    setSearching(true)
    setSearchError(null)
    const delayMs = q ? 200 : 0
    const timer = setTimeout(() => {
      void onSearchReviewers(q)
        .then((list) => {
          if (searchSeqRef.current === seq) {
            setReviewers(list)
            setSearchError(null)
          }
        })
        .catch((err) => {
          if (searchSeqRef.current === seq) {
            const e = err as Error & { code?: string; status?: number }
            setReviewers([])
            setSearchError({
              code: e?.code || (e?.status === 401 ? 'ZHIYU_AUTH_REQUIRED' : undefined),
              message: e?.message || '检索知遇面试官失败，请稍后重试'
            })
          }
        })
        .finally(() => {
          if (searchSeqRef.current === seq) setSearching(false)
        })
    }, delayMs)
    return () => {
      clearTimeout(timer)
    }
  }, [open, reviewerQuery, isDemoMode, zhiyuAuthenticated, onSearchReviewers])

  const toggleReviewer = (reviewer: ZhiyuReviewer) => {
    const next = new Map(selectedReviewers)
    if (next.has(reviewer.userId)) {
      next.delete(reviewer.userId)
    } else {
      if (next.size >= MAX_SELECTED_REVIEWERS) return
      next.set(reviewer.userId, reviewer)
    }
    onChangeSelectedReviewers(next)
  }

  const removeReviewer = (userId: string) => {
    if (!selectedReviewers.has(userId)) return
    const next = new Map(selectedReviewers)
    next.delete(userId)
    onChangeSelectedReviewers(next)
  }

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold tracking-wide text-text-muted uppercase">
        <span className="inline-flex items-center gap-1.5">
          <Users className="h-3.5 w-3.5" />
          <span>{sectionTitle}</span>
        </span>
        <span className="font-normal text-status-warning normal-case">
          可连续搜索添加多位（最多 {MAX_SELECTED_REVIEWERS} 位）
        </span>
      </div>

      {/* Pinned Selected Reviewers Chip Bar */}
      <div
        data-testid="selected-reviewers-bar"
        className={`mb-2 rounded-md border px-2.5 py-2 ${
          selectedReviewerList.length > 0
            ? 'border-accent-ai-border bg-accent-ai-soft/50'
            : 'border-dashed border-border-default bg-bg-inset/70'
        }`}
      >
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <span className="font-semibold text-text-primary">
            已选面试官 ({selectedReviewerList.length})
          </span>
          {selectedReviewerList.length >= 2 && (
            <button
              type="button"
              data-testid="clear-all-reviewers-btn"
              disabled={disabled}
              onClick={() => onChangeSelectedReviewers(new Map())}
              className="text-[11px] text-text-secondary hover:text-status-danger hover:underline"
            >
              清空全部
            </button>
          )}
        </div>
        {selectedReviewerList.length === 0 ? (
          <div className="mt-1 text-[11px] text-text-muted">
            尚未选择面试官 — 支持点选下方常用推荐，或连续搜索多位姓名累加勾选（切词搜索不丢失已选）
          </div>
        ) : (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {selectedReviewerList.map((r) => {
              const meta = [r.department, r.employeeNo].filter(Boolean).join(' · ')
              return (
                <span
                  key={r.userId}
                  data-testid={`selected-reviewer-chip-${r.userId}`}
                  title={`${r.name}${r.title ? ` · ${r.title}` : ''} · OneID: ${formatOneIdShort(r.userId)}`}
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-accent-ai-border bg-bg-canvas py-0.5 pr-1 pl-2 text-[11.5px] text-text-primary"
                >
                  <strong className="shrink-0 font-semibold">{r.name}</strong>
                  {meta && (
                    <span className="truncate text-[10.5px] text-text-secondary">{meta}</span>
                  )}
                  <button
                    type="button"
                    data-testid={`remove-reviewer-${r.userId}`}
                    disabled={disabled}
                    aria-label={`移除面试官 ${r.name}`}
                    onClick={() => removeReviewer(r.userId)}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-hover hover:text-status-danger"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              )
            })}
          </div>
        )}
      </div>

      <div className="relative mb-1.5">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
        <input
          type="text"
          data-testid="reviewer-search-input"
          value={reviewerQuery}
          onChange={(e) => setReviewerQuery(e.target.value)}
          disabled={disabled}
          placeholder="输入姓名 / 部门 / 工号连续检索多位 OneID 面试官…"
          className="h-[30px] w-full rounded-md border border-border-default bg-bg-canvas pr-8 pl-8 text-[12px] text-text-primary outline-none focus:border-text-secondary"
        />
        {reviewerQuery.length > 0 && (
          <button
            type="button"
            data-testid="clear-reviewer-query-btn"
            disabled={disabled}
            aria-label="清空面试官搜索词"
            onClick={() => setReviewerQuery('')}
            className="absolute top-1/2 right-1.5 inline-flex h-[20px] w-[20px] -translate-y-1/2 items-center justify-center rounded text-text-muted hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {!isDemoMode &&
        (zhiyuAuthenticated === false || searchError?.code === 'ZHIYU_AUTH_REQUIRED') && (
          <div
            data-testid="zhiyu-auth-required-banner"
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
          >
            <div className="min-w-0">
              <div className="font-semibold">
                尚未完成知遇 OneID 设备码授权，暂无法检索面试官或推送
              </div>
              <div className="mt-0.5 opacity-90">
                请先前往左侧「知遇」页完成一次设备码授权（红点变绿后即可秒查面试官并一键推送）。
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {onRefreshZhiyuAuth && (
                <button
                  type="button"
                  onClick={onRefreshZhiyuAuth}
                  className="inline-flex h-[26px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2 text-[11.5px] text-text-primary hover:bg-bg-hover"
                >
                  <span>刷新状态</span>
                </button>
              )}
              {onOpenZhiyuAuth && (
                <button
                  type="button"
                  onClick={onOpenZhiyuAuth}
                  className="inline-flex h-[26px] items-center gap-1 rounded-md bg-action-primary-bg px-2.5 text-[11.5px] font-medium text-action-primary-text hover:bg-action-primary-hover"
                >
                  <KeyRound className="h-3 w-3" />
                  <span>前往「知遇」页授权</span>
                </button>
              )}
            </div>
          </div>
        )}

      <div className="max-h-[168px] overflow-y-auto rounded-md border border-border-default bg-bg-canvas">
        {searching ? (
          <div className="p-3 text-center text-[11.5px] text-text-muted">
            正在检索知遇 OneID 通讯录…
          </div>
        ) : searchError && searchError.code !== 'ZHIYU_AUTH_REQUIRED' ? (
          <div className="p-3 text-center text-[11.5px] text-status-danger">
            检索失败：{searchError.message}
          </div>
        ) : !isDemoMode &&
          (zhiyuAuthenticated === false || searchError?.code === 'ZHIYU_AUTH_REQUIRED') ? (
          <div className="p-3 text-center text-[11.5px] text-status-warning">
            完成上方知遇 OneID 授权后，即可按姓名或工号检索真实面试官
          </div>
        ) : reviewers.length === 0 ? (
          <div className="p-3 text-center text-[11.5px] text-text-muted">
            {reviewerQuery.trim()
              ? '未找到匹配面试官，请尝试其他姓名或工号'
              : '输入面试官姓名、部门或工号发起 OneID 检索（支持连续搜索累加多位面试官）'}
          </div>
        ) : (
          <>
            {!reviewerQuery.trim() && (
              <div className="border-b border-border-subtle bg-bg-subtle px-2.5 py-1 text-[10.5px] font-medium text-text-muted">
                {isDemoMode ? '常用演练面试官（可直接多选）' : '最近常用面试官（可直接点选或输入检索更多）'}
              </div>
            )}
            {reviewers.map((r) => {
              const picked = selectedReviewers.has(r.userId)
              return (
                <div
                  key={r.userId}
                  data-testid={`reviewer-option-${r.userId}`}
                  onClick={() => !disabled && toggleReviewer(r)}
                  className={`flex cursor-pointer items-center justify-between gap-2.5 border-b border-border-subtle px-2.5 py-2 last:border-b-0 ${
                    picked ? 'bg-bg-row-selected' : 'hover:bg-bg-hover'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      checked={picked}
                      disabled={disabled}
                      onChange={() => toggleReviewer(r)}
                      onClick={(e) => e.stopPropagation()}
                      className="h-3.5 w-3.5 accent-action-primary-bg"
                    />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-semibold text-text-primary">
                        <span>{r.name}</span>
                        <span className="rounded border border-border-default px-1.5 py-0 text-[10.5px] font-normal text-text-secondary">
                          {r.department || '未标注部门'}
                        </span>
                      </div>
                      <div className="text-[11px] text-text-secondary">
                        {r.title || '面试官'} · 工号{' '}
                        <span className="font-mono tabular-nums">{r.employeeNo || '—'}</span>
                      </div>
                    </div>
                  </div>
                  <span className="font-mono tabular-nums shrink-0 text-[10.5px] text-text-muted">
                    OneID: {formatOneIdShort(r.userId)}
                  </span>
                </div>
              )
            })}
          </>
        )}
      </div>
    </div>
  )
}

/* =========================================================
   1. PUSH PREVIEW MODAL (Cross-Job + Multi-Reviewer + Submit Lock)
   ========================================================= */
export interface PushPreviewModalProps {
  open: boolean
  isDemoMode: boolean
  platform: PlatformId
  roundId: string
  jobTitle: string
  candidates: ReviewCandidate[]
  roundGroups?: PushRoundGroup[]
  availableJobOptions?: AvailableJobOption[]
  initialRecommendedJobTitle?: string | null
  initialRecommendedJobKey?: string | null
  initialReviewers?: ZhiyuReviewer[]
  zhiyuAuthenticated?: boolean | null
  onOpenZhiyuAuth?: () => void
  onRefreshZhiyuAuth?: () => void
  onSearchReviewers: (query: string) => Promise<ZhiyuReviewer[]>
  onConfirmPush: (
    reviewerIds: string[],
    title: string,
    options?: PushPreviewConfirmOptions
  ) => Promise<void>
  onClose: () => void
}

export function PushPreviewModal({
  open,
  isDemoMode,
  platform,
  roundId,
  jobTitle,
  candidates,
  roundGroups,
  availableJobOptions,
  initialRecommendedJobTitle = null,
  initialRecommendedJobKey = null,
  initialReviewers,
  zhiyuAuthenticated = null,
  onOpenZhiyuAuth,
  onRefreshZhiyuAuth,
  onSearchReviewers,
  onConfirmPush,
  onClose
}: PushPreviewModalProps) {
  const isMultiRound = Boolean(roundGroups && roundGroups.length > 1)
  const initialRecommendedJob = initialRecommendedJobTitle?.trim() || (isMultiRound ? '' : jobTitle)
  const initialDefaultTitle = buildDefaultPushBatchTitle({
    platform,
    sourceJobTitle: jobTitle,
    roundId,
    isMultiRound,
    recommendedJobTitle: initialRecommendedJob
  })

  const [recommendedJobTitle, setRecommendedJobTitle] = useState(initialRecommendedJob)
  const [recommendedJobKey, setRecommendedJobKey] = useState<string | undefined>(
    initialRecommendedJobKey?.trim() || undefined
  )
  const [jobDropdownOpen, setJobDropdownOpen] = useState(false)
  const [titleManuallyEdited, setTitleManuallyEdited] = useState(false)
  const [batchTitle, setBatchTitle] = useState(initialDefaultTitle)

  const [selectedReviewers, setSelectedReviewers] = useState<Map<string, ZhiyuReviewer>>(() => {
    const map = new Map<string, ZhiyuReviewer>()
    for (const r of initialReviewers ?? []) {
      if (r.userId.trim()) map.set(r.userId.trim(), r)
    }
    return map
  })
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const jobComboRef = useRef<HTMLDivElement | null>(null)

  // Pre-push cross-platform duplicate analysis (Beisen-aligned: contact/attachment confirmed + unmasked full-name reminder)
  const prePushAnalysis = useMemo(() => {
    const keyOf = (c: ReviewCandidate) => `${c.platform ?? platform}:${c.uid}`
    const confirmedAlreadyPushedByKey = new Map<
      string,
      { peerPlatform: PlatformId; matchBy: string[]; peerPushStatus: string }
    >()
    const nameOnlyReminderByKey = new Map<string, { peerPlatform: PlatformId; inBatch: boolean }>()
    const inBatchAutoDedupByKey = new Map<
      string,
      { keptPlatform: PlatformId; keptUid: string; matchBy: string[] }
    >()

    const candByKey = new Map<string, ReviewCandidate>()
    for (const c of candidates) candByKey.set(keyOf(c), c)

    // 1. Detect cross-platform already-pushed peers & name-only reminders
    for (const c of candidates) {
      const k = keyOf(c)
      for (const dup of c.crossPlatformDuplicates ?? []) {
        const peerPushed =
          dup.pushStatus === 'succeeded' ||
          dup.pushStatus === 'pushing' ||
          dup.pushStatus === 'unknown'
        if (dup.confidence === 'confirmed' && peerPushed && !confirmedAlreadyPushedByKey.has(k)) {
          confirmedAlreadyPushedByKey.set(k, {
            peerPlatform: dup.platform,
            matchBy: formatCrossPlatformMatchByLabels(dup.matchBy),
            peerPushStatus: dup.pushStatus
          })
        } else if (dup.confidence === 'name_only' && !nameOnlyReminderByKey.has(k)) {
          nameOnlyReminderByKey.set(k, {
            peerPlatform: dup.platform,
            inBatch: candByKey.has(`${dup.platform}:${dup.uid}`)
          })
        }
      }
    }

    // 2. Detect intra-batch cross-platform duplicates (confirmed -> auto-deduplicate redundant copy; name_only -> reminder)
    const priorityRank = (c: ReviewCandidate, idx: number): number => {
      const srcRank = resolveManualPushFileSourceKind(c) === 'original_attachment' ? 2 : 1
      const ts = Date.parse(c.capturedAt ?? '') || 0
      return srcRank * 1e15 + ts - idx
    }
    const skippedKeys = new Set<string>()
    for (let i = 0; i < candidates.length; i += 1) {
      const a = candidates[i]!
      const ak = keyOf(a)
      const aPlat = a.platform ?? platform
      if (skippedKeys.has(ak)) continue
      for (let j = i + 1; j < candidates.length; j += 1) {
        const b = candidates[j]!
        const bk = keyOf(b)
        const bPlat = b.platform ?? platform
        if (aPlat === bPlat || skippedKeys.has(bk)) continue
        const linked = (a.crossPlatformDuplicates ?? []).find(
          (d) => d.platform === bPlat && d.uid === b.uid
        )
        const sameAttSha =
          a.attachment.kind === 'original_attachment' &&
          a.attachment.verified &&
          a.attachment.sha256 &&
          b.attachment.kind === 'original_attachment' &&
          b.attachment.verified &&
          b.attachment.sha256 &&
          a.attachment.sha256.toLowerCase() === b.attachment.sha256.toLowerCase()
        if (linked?.confidence === 'confirmed' || sameAttSha) {
          const keepA = priorityRank(a, i) >= priorityRank(b, j)
          const kept = keepA ? a : b
          const dup = keepA ? b : a
          const dupKey = keyOf(dup)
          skippedKeys.add(dupKey)
          inBatchAutoDedupByKey.set(dupKey, {
            keptPlatform: kept.platform ?? platform,
            keptUid: kept.uid,
            matchBy: linked
              ? formatCrossPlatformMatchByLabels(linked.matchBy)
              : ['同简历']
          })
          if (!keepA) break
        } else if (linked?.confidence === 'name_only') {
          if (!nameOnlyReminderByKey.has(ak)) {
            nameOnlyReminderByKey.set(ak, { peerPlatform: bPlat, inBatch: true })
          }
          if (!nameOnlyReminderByKey.has(bk)) {
            nameOnlyReminderByKey.set(bk, { peerPlatform: aPlat, inBatch: true })
          }
        }
      }
    }

    const defaultChecked = new Set<string>()
    for (const c of candidates) {
      const k = keyOf(c)
      if (confirmedAlreadyPushedByKey.has(k) || inBatchAutoDedupByKey.has(k)) continue
      defaultChecked.add(k)
    }

    return {
      keyOf,
      confirmedAlreadyPushedByKey,
      nameOnlyReminderByKey,
      inBatchAutoDedupByKey,
      defaultChecked
    }
  }, [candidates, platform])

  const [includedKeys, setIncludedKeys] = useState<Set<string>>(
    () => new Set(prePushAnalysis.defaultChecked)
  )

  useEffect(() => {
    setIncludedKeys(new Set(prePushAnalysis.defaultChecked))
  }, [prePushAnalysis.defaultChecked])

  const activeCandidates = useMemo(
    () => candidates.filter((c) => includedKeys.has(prePushAnalysis.keyOf(c))),
    [candidates, includedKeys, prePushAnalysis]
  )

  const hasOptedInConfirmedAlreadyPushed = useMemo(
    () =>
      activeCandidates.some((c) =>
        prePushAnalysis.confirmedAlreadyPushedByKey.has(prePushAnalysis.keyOf(c))
      ),
    [activeCandidates, prePushAnalysis]
  )

  const hasAnyDuplicateWarning =
    prePushAnalysis.confirmedAlreadyPushedByKey.size > 0 ||
    prePushAnalysis.inBatchAutoDedupByKey.size > 0 ||
    prePushAnalysis.nameOnlyReminderByKey.size > 0

  const allJobSuggestions = useMemo(() => {
    const extras = [
      jobTitle,
      ...(initialRecommendedJobTitle ? [initialRecommendedJobTitle] : []),
      ...(roundGroups?.map((g) => g.jobTitle) ?? []),
      ...candidates.map((c) => c.jobTitle ?? '')
    ]
    return buildRecommendedJobSuggestions(availableJobOptions, extras)
  }, [availableJobOptions, jobTitle, initialRecommendedJobTitle, roundGroups, candidates])

  const filteredJobSuggestions = useMemo(() => {
    const q = normalizePushJobTitle(recommendedJobTitle)
    if (!q) return allJobSuggestions.slice(0, 8)
    const exactOrContains = allJobSuggestions.filter((item) =>
      normalizePushJobTitle(item.jobTitle).includes(q)
    )
    // If input exactly matches source jobTitle on initial focus, still show all options so HR can pick another job quickly
    if (
      !isMultiRound &&
      q === normalizePushJobTitle(jobTitle) &&
      exactOrContains.length <= 1
    ) {
      return allJobSuggestions.slice(0, 8)
    }
    return exactOrContains.slice(0, 8)
  }, [allJobSuggestions, recommendedJobTitle, isMultiRound, jobTitle])

  const isCrossJob = isCrossJobRecommendationTitle(jobTitle, recommendedJobTitle, isMultiRound)
  const selectedReviewerList = useMemo(() => [...selectedReviewers.values()], [selectedReviewers])

  useEffect(() => {
    if (!open) return
    const nextRec = initialRecommendedJobTitle?.trim() || (isMultiRound ? '' : jobTitle)
    setRecommendedJobTitle(nextRec)
    setRecommendedJobKey(initialRecommendedJobKey?.trim() || undefined)
    setJobDropdownOpen(false)
    setTitleManuallyEdited(false)
    setBatchTitle(
      buildDefaultPushBatchTitle({
        platform,
        sourceJobTitle: jobTitle,
        roundId,
        isMultiRound,
        recommendedJobTitle: nextRec
      })
    )
    const initMap = new Map<string, ZhiyuReviewer>()
    for (const r of initialReviewers ?? []) {
      if (r.userId.trim()) initMap.set(r.userId.trim(), r)
    }
    setSelectedReviewers(initMap)
    setErrorMsg(null)
    setSubmitting(false)
  }, [
    open,
    platform,
    jobTitle,
    roundId,
    isMultiRound,
    initialRecommendedJobTitle,
    initialRecommendedJobKey,
    initialReviewers
  ])

  useEffect(() => {
    if (!open || !jobDropdownOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (jobComboRef.current && !jobComboRef.current.contains(e.target as Node)) {
        setJobDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open, jobDropdownOpen])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        if (jobDropdownOpen) {
          e.preventDefault()
          setJobDropdownOpen(false)
          return
        }
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, jobDropdownOpen, onClose])

  if (!open) return null

  const updateRecommendedJob = (nextTitle: string, nextKey?: string | null) => {
    setRecommendedJobTitle(nextTitle)
    setRecommendedJobKey(nextKey?.trim() || undefined)
    if (!titleManuallyEdited) {
      setBatchTitle(
        buildDefaultPushBatchTitle({
          platform,
          sourceJobTitle: jobTitle,
          roundId,
          isMultiRound,
          recommendedJobTitle: nextTitle
        })
      )
    }
  }

  const handleResetRecommendedJob = () => {
    const fallback = isMultiRound ? '' : jobTitle
    setRecommendedJobTitle(fallback)
    setRecommendedJobKey(undefined)
    setJobDropdownOpen(false)
    if (!titleManuallyEdited) {
      setBatchTitle(
        buildDefaultPushBatchTitle({
          platform,
          sourceJobTitle: jobTitle,
          roundId,
          isMultiRound,
          recommendedJobTitle: fallback
        })
      )
    }
  }

  const handleSubmit = async () => {
    if (submitting || activeCandidates.length === 0 || selectedReviewers.size === 0) return
    setSubmitting(true)
    setErrorMsg(null)
    try {
      const cleanRecTitle = recommendedJobTitle.trim()
      const matchedSuggestion = cleanRecTitle
        ? allJobSuggestions.find(
            (s) => normalizePushJobTitle(s.jobTitle) === normalizePushJobTitle(cleanRecTitle)
          )
        : undefined
      const effectiveKey = recommendedJobKey || matchedSuggestion?.jobKey || undefined
      await onConfirmPush(
        selectedReviewerList.map((r) => r.userId),
        batchTitle.trim(),
        {
          ...(isCrossJob ? { recommendedJobTitle: cleanRecTitle } : {}),
          ...(isCrossJob && effectiveKey ? { recommendedJobKey: effectiveKey } : {}),
          reviewerProfiles: selectedReviewerList,
          selectedCandidates: activeCandidates.map((c) => ({
            platform: c.platform ?? platform,
            uid: c.uid,
            ...(c.accountId ? { accountId: c.accountId } : {})
          })),
          ...(hasOptedInConfirmedAlreadyPushed ? { allowCrossPlatformDuplicatePush: true } : {})
        }
      )
    } catch (err) {
      setErrorMsg((err as Error).message || '推送知遇失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      onClick={() => !submitting && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[86vh] w-[680px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border-default px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[14px] text-text-primary">推送至知遇平台 · 人工预览确认</strong>
            {isDemoMode && (
              <span className="rounded bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-warning">
                演练模式（不写生产知遇）
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-3.5">
          {/* A1: Recommended Job Title Combobox + Linked Batch Title */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div ref={jobComboRef} className="relative flex flex-col gap-1 text-[11px] text-text-muted">
              <div className="flex items-center justify-between gap-1.5">
                <span className="inline-flex items-center gap-1 font-medium text-text-secondary">
                  <Briefcase className="h-3 w-3" />
                  <span>推荐目标岗位（支持跨岗推荐）</span>
                </span>
                {isCrossJob ? (
                  <button
                    type="button"
                    data-testid="reset-recommended-job-btn"
                    disabled={submitting}
                    onClick={handleResetRecommendedJob}
                    className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-accent-ai hover:underline"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>恢复原岗</span>
                  </button>
                ) : (
                  <span className="text-[10.5px] text-text-muted">
                    {isMultiRound ? '留空保各人原岗' : '默认原筛出岗位'}
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  type="text"
                  data-testid="recommended-job-input"
                  value={recommendedJobTitle}
                  onFocus={() => setJobDropdownOpen(true)}
                  onChange={(e) => {
                    updateRecommendedJob(e.target.value, undefined)
                    setJobDropdownOpen(true)
                  }}
                  disabled={submitting}
                  placeholder={
                    isMultiRound
                      ? '留空按原岗分批，或输入统一目标岗位跨岗推荐…'
                      : '输入或选择在招/已配置岗位…'
                  }
                  className={`h-[30px] w-full rounded-md border bg-bg-canvas pr-7 pl-2.5 text-[12px] text-text-primary outline-none focus:border-text-secondary ${
                    isCrossJob ? 'border-accent-ai-border' : 'border-border-default'
                  }`}
                />
                <button
                  type="button"
                  tabIndex={-1}
                  disabled={submitting}
                  aria-label="展开岗位联想列表"
                  onClick={() => setJobDropdownOpen((v) => !v)}
                  className="absolute top-1/2 right-1 inline-flex h-[22px] w-[22px] -translate-y-1/2 items-center justify-center rounded text-text-muted hover:bg-bg-hover hover:text-text-primary"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
              {jobDropdownOpen && filteredJobSuggestions.length > 0 && (
                <div
                  data-testid="recommended-job-suggestions"
                  className="absolute top-full right-0 left-0 z-20 mt-1 max-h-[180px] overflow-y-auto rounded-md border border-border-strong bg-bg-elevated py-1 shadow-lg"
                >
                  {filteredJobSuggestions.map((opt) => {
                    const selected =
                      normalizePushJobTitle(opt.jobTitle) ===
                      normalizePushJobTitle(recommendedJobTitle)
                    return (
                      <button
                        key={opt.jobKey || opt.jobTitle}
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          updateRecommendedJob(opt.jobTitle, opt.jobKey)
                          setJobDropdownOpen(false)
                        }}
                        className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[12px] ${
                          selected
                            ? 'bg-bg-row-selected font-medium text-text-primary'
                            : 'text-text-primary hover:bg-bg-hover'
                        }`}
                      >
                        <span className="truncate">{opt.jobTitle}</span>
                        <span className="flex shrink-0 items-center gap-1">
                          {opt.jobStatus === 'active' && (
                            <span className="rounded bg-status-success-bg px-1 py-0 text-[10px] text-status-success">
                              在招
                            </span>
                          )}
                          {opt.hasPrompt && (
                            <span className="rounded border border-border-default bg-bg-inset px-1 py-0 text-[10px] text-text-secondary">
                              已配画像
                            </span>
                          )}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            <label className="flex flex-col gap-1 text-[11px] text-text-muted">
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-medium text-text-secondary">知遇筛选批次标题</span>
                {titleManuallyEdited && (
                  <span className="text-[10.5px] text-text-muted">已保留手动修改</span>
                )}
              </div>
              <input
                type="text"
                data-testid="push-batch-title-input"
                value={batchTitle}
                onChange={(e) => {
                  setTitleManuallyEdited(true)
                  setBatchTitle(e.target.value)
                }}
                disabled={submitting}
                className="h-[30px] rounded-md border border-border-default bg-bg-canvas px-2.5 text-[12px] text-text-primary outline-none focus:border-text-secondary"
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border-subtle bg-bg-inset px-2.5 py-1.5 text-[11px] text-text-secondary">
            <span>
              原来源轮次：
              <strong className="font-mono font-medium text-text-primary">
                {isMultiRound ? `跨 ${roundGroups?.length ?? 0} 个轮次（自动分批）` : roundId}
              </strong>
            </span>
            {!isMultiRound && (
              <span>
                原筛出岗位：<strong className="font-medium text-text-primary">{jobTitle}</strong>
              </span>
            )}
          </div>

          {isCrossJob && (
            <div
              data-testid="cross-job-traceability-banner"
              className="rounded-md border border-accent-ai-border bg-accent-ai-soft/70 px-3 py-2 text-[11.5px] text-text-primary"
            >
              <strong>跨岗推荐模式</strong>：原「
              {isMultiRound ? '各候选人原岗' : jobTitle}」→ 推荐至「
              <strong>{recommendedJobTitle.trim()}</strong>
              」；将自动创建独立知遇批次并在推荐报告与理由中附原平台来源岗位溯源，不修改本地原轮次。
            </div>
          )}

          {isMultiRound && roundGroups && (
            <div className="rounded-md border border-accent-ai-border bg-accent-ai-soft/60 px-3 py-2 text-[11.5px] text-text-primary">
              已勾选跨 {roundGroups.length} 个岗位轮次的候选人，确认后将按各岗位所属轮次自动分{' '}
              {roundGroups.length} 批依次推送至知遇（严禁混传 roundId）：
              <div className="mt-1 flex flex-wrap gap-1.5 text-[11px] text-text-secondary">
                {roundGroups.map((g) => (
                  <span
                    key={g.roundId}
                    className="rounded border border-border-subtle bg-bg-canvas px-1.5 py-0.5"
                  >
                    {g.jobTitle} ({g.candidates.length}人)
                  </span>
                ))}
              </div>
            </div>
          )}

          {hasAnyDuplicateWarning && (
            <div
              data-testid="push-modal-dup-summary-banner"
              className="flex flex-col gap-1 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
            >
              <strong>推送前去重与跨平台重复提醒：</strong>
              {prePushAnalysis.confirmedAlreadyPushedByKey.size > 0 && (
                <div>
                  • <strong>{prePushAnalysis.confirmedAlreadyPushedByKey.size} 人</strong>
                  已在其他平台推过知遇（强匹配：同手机/同邮箱/同简历），<strong>默认已取消勾选</strong>
                  防重复上传；若确需重推请手动勾选对应行。
                </div>
              )}
              {prePushAnalysis.inBatchAutoDedupByKey.size > 0 && (
                <div>
                  • <strong>{prePushAnalysis.inBatchAutoDedupByKey.size} 份</strong>
                  本批内跨平台重复简历已自动去重（默认仅保留 1 份优先版本上传）。
                </div>
              )}
              {prePushAnalysis.nameOnlyReminderByKey.size > 0 && (
                <div>
                  • <strong>{prePushAnalysis.nameOnlyReminderByKey.size} 人</strong>
                  命中跨平台同名提醒（尚未核验联系方式，不阻断推送，请核对是否为同一人）。
                </div>
              )}
            </div>
          )}

          {(() => {
            const officialExportCount = activeCandidates.filter(
              (c) => resolveManualPushFileSourceKind(c) === 'platform_online_export'
            ).length
            return (
              <div>
                {officialExportCount > 0 && (
                  <div
                    data-testid="push-modal-official-export-disclosure"
                    className="mb-2 rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
                  >
                    <strong>文件来源明确声明：</strong>
                    本次推送包含 {officialExportCount}{' '}
                    位使用「<strong>智联官方 PDF（非候选人本人上传附件）</strong>」的候选人；系统将在知遇批次报告与候选人推荐理由中明确标明来源，绝不冒充本人附件原件。
                  </div>
                )}
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-wide text-text-muted uppercase">
                  <span>
                    {officialExportCount > 0
                      ? '1. 待推送候选人清单（本人原件 / 智联官方 PDF，均已核 SHA-256）'
                      : '1. 待推送候选人清单（均已通过本人原件 SHA-256 核验）'}
                  </span>
                  <span className="font-mono tabular-nums normal-case">
                    将推送 {activeCandidates.length} / {candidates.length} 人
                  </span>
                </div>
                <div className="overflow-hidden rounded-md border border-border-default">
                  <table className="w-full border-collapse text-left text-[12px]">
                    <thead className="bg-bg-subtle text-[11px] text-text-muted">
                      <tr>
                        {hasAnyDuplicateWarning && (
                          <th className="w-[34px] border-b border-border-subtle px-2 py-1.5 text-center">
                            推送
                          </th>
                        )}
                        <th className="border-b border-border-subtle px-2.5 py-1.5">候选人</th>
                        <th className="border-b border-border-subtle px-2.5 py-1.5">渠道</th>
                        <th className="border-b border-border-subtle px-2.5 py-1.5">
                          {officialExportCount > 0 ? '文件来源与核验' : '本人原件核验'}
                        </th>
                        <th className="border-b border-border-subtle px-2.5 py-1.5">推荐理由预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {candidates.map((c) => {
                        const rowKey = prePushAnalysis.keyOf(c)
                        const isIncluded = includedKeys.has(rowKey)
                        const alreadyPushedWarn =
                          prePushAnalysis.confirmedAlreadyPushedByKey.get(rowKey)
                        const inBatchDupWarn = prePushAnalysis.inBatchAutoDedupByKey.get(rowKey)
                        const nameOnlyWarn = prePushAnalysis.nameOnlyReminderByKey.get(rowKey)
                        const sourceKind = resolveManualPushFileSourceKind(c)
                        const isOfficialExport = sourceKind === 'platform_online_export'
                        const displaySha = isOfficialExport
                          ? c.onlineResumeExport?.sha256?.slice(0, 8)
                          : c.attachment.sha256?.slice(0, 8)
                        return (
                          <tr
                            key={rowKey}
                            className={`border-b border-border-subtle last:border-b-0 ${
                              !isIncluded ? 'bg-bg-subtle/60 opacity-65' : ''
                            }`}
                          >
                            {hasAnyDuplicateWarning && (
                              <td className="px-2 py-2 text-center">
                                <input
                                  type="checkbox"
                                  data-testid={`push-modal-include-checkbox-${c.uid}`}
                                  aria-label={`确认推送 ${c.name}`}
                                  checked={isIncluded}
                                  disabled={submitting}
                                  onChange={(e) => {
                                    const checked = e.target.checked
                                    setIncludedKeys((prev) => {
                                      const next = new Set(prev)
                                      if (checked) next.add(rowKey)
                                      else next.delete(rowKey)
                                      return next
                                    })
                                  }}
                                />
                              </td>
                            )}
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              <div className="flex flex-col gap-0.5">
                                <div>
                                  <strong>{c.name}</strong> ·{' '}
                                  {c.score <= 0 && c.evidence.length === 0 ? (
                                    <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10.5px] text-text-secondary">
                                      {isOfficialExport ? '官方PDF直推' : '原件直推'}
                                    </span>
                                  ) : (
                                    <span className="font-mono tabular-nums">{c.score}分</span>
                                  )}
                                </div>
                                {alreadyPushedWarn && (
                                  <span
                                    data-testid="push-modal-cross-pushed-badge"
                                    className="inline-block w-fit rounded border border-status-danger-border bg-status-danger-bg px-1.5 py-0.5 text-[10px] font-medium text-status-danger"
                                  >
                                    ⚠️ 已在 {platformShortLabel(alreadyPushedWarn.peerPlatform)}{' '}
                                    推过知遇（{alreadyPushedWarn.matchBy.join('/')}）
                                  </span>
                                )}
                                {inBatchDupWarn && (
                                  <span
                                    data-testid="push-modal-inbatch-dedup-badge"
                                    className="inline-block w-fit rounded border border-status-warning-border bg-status-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-status-warning"
                                  >
                                    已自动去重（保留{' '}
                                    {platformShortLabel(inBatchDupWarn.keptPlatform)} 版本 ·{' '}
                                    {inBatchDupWarn.matchBy.join('/')}）
                                  </span>
                                )}
                                {!alreadyPushedWarn && !inBatchDupWarn && nameOnlyWarn && (
                                  <span
                                    data-testid="push-modal-name-only-badge"
                                    className="inline-block w-fit rounded border border-border-default bg-bg-inset px-1.5 py-0.5 text-[10px] font-medium text-text-secondary"
                                  >
                                    同名提醒 · 与 {platformShortLabel(nameOnlyWarn.peerPlatform)}{' '}
                                    {nameOnlyWarn.inBatch ? '本批候选人' : '已推候选人'}同名（请核对）
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-2.5 py-2">
                              <span className="rounded border border-border-subtle bg-bg-inset px-1 py-0.5 text-[10px]">
                                {platformShortLabel(c.platform ?? platform)}
                              </span>
                            </td>
                            <td className="px-2.5 py-2">
                              {isOfficialExport ? (
                                <div className="flex flex-col items-start gap-0.5">
                                  <span
                                    data-testid="push-source-badge-official-export"
                                    className="font-mono rounded border border-status-warning-border bg-status-warning-bg px-1.5 py-0.5 text-[10.5px] text-status-warning"
                                  >
                                    智联官方 PDF · {displaySha || '已核'}
                                  </span>
                                  <span className="text-[10px] text-text-muted">非本人上传附件</span>
                                </div>
                              ) : (
                                <span
                                  data-testid="push-source-badge-original"
                                  className="font-mono rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] text-status-success"
                                >
                                  ✓ 本人原件 · {displaySha}
                                </span>
                              )}
                            </td>
                            <td className="max-w-[240px] truncate px-2.5 py-2 text-text-secondary">
                              {c.draftReason?.trim() ||
                                c.calibrationNote?.trim() ||
                                (isOfficialExport
                                  ? 'HR 已审阅智联官方导出 PDF 并确认手动直推知遇（非本人上传附件）'
                                  : 'HR 已审阅本人附件原件并确认直推知遇')}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          })()}

          {/* A2: Multi-Reviewer Selection with Pinned Selected Chips Bar */}
          <ZhiyuReviewerMultiPicker
            open={open}
            isDemoMode={isDemoMode}
            disabled={submitting}
            zhiyuAuthenticated={zhiyuAuthenticated}
            selectedReviewers={selectedReviewers}
            onChangeSelectedReviewers={setSelectedReviewers}
            onSearchReviewers={onSearchReviewers}
            onOpenZhiyuAuth={onOpenZhiyuAuth}
            onRefreshZhiyuAuth={onRefreshZhiyuAuth}
          />

          {errorMsg && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          <span className="min-w-0 flex-1 text-[11.5px] leading-snug text-text-muted">
            确认后将写入知遇平台并触发所选业务面试官筛选提醒（携带固定 Idempotency-Key 防重发）
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-primary hover:bg-bg-hover"
            >
              取消
            </button>
            <button
              type="button"
              data-testid="confirm-push-zhiyu-btn"
              disabled={submitting || activeCandidates.length === 0 || selectedReviewers.size === 0}
              onClick={() => void handleSubmit()}
              className="h-[28px] rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover"
            >
              {submitting
                ? '正在提交知遇…'
                : selectedReviewers.size > 0
                  ? `确认推送至知遇（${activeCandidates.length} 人 · ${selectedReviewers.size} 位面试官）`
                  : `确认推送至知遇（${activeCandidates.length} 人）`}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* =========================================================
   1b. FINALIZATION HANDOVER MODAL (Item #230 Auto-Push Config)
   ========================================================= */
export interface FinalizationHandoverSavePayload {
  enabled: boolean
  recommendedJobTitle: string | null
  recommendedJobKey: string | null
  reviewerIds: string[]
  reviewerProfiles: JobAutoPushReviewerSnapshot[]
  notifyBot: boolean
}

export interface FinalizationHandoverModalProps {
  open: boolean
  isDemoMode: boolean
  jobTitle: string
  record: JobPromptRecord | null
  availableJobOptions?: AvailableJobOption[]
  zhiyuAuthenticated?: boolean | null
  onOpenZhiyuAuth?: () => void
  onRefreshZhiyuAuth?: () => void
  onSearchReviewers: (query: string) => Promise<ZhiyuReviewer[]>
  onConfirmHandover: (payload: FinalizationHandoverSavePayload) => Promise<void>
  onClose: () => void
}

export function FinalizationHandoverModal({
  open,
  isDemoMode,
  jobTitle,
  record,
  availableJobOptions,
  zhiyuAuthenticated = null,
  onOpenZhiyuAuth,
  onRefreshZhiyuAuth,
  onSearchReviewers,
  onConfirmHandover,
  onClose
}: FinalizationHandoverModalProps) {
  const isAlreadyCalibrated = record?.calibrationStatus === 'calibrated'
  const existingCfg = record?.autoPushConfig ?? null

  const [autoPushEnabled, setAutoPushEnabled] = useState(Boolean(existingCfg?.enabled))
  const [recommendedJobTitle, setRecommendedJobTitle] = useState(
    existingCfg?.recommendedJobTitle?.trim() || jobTitle
  )
  const [recommendedJobKey, setRecommendedJobKey] = useState<string | null>(
    existingCfg?.recommendedJobKey ?? null
  )
  const [jobDropdownOpen, setJobDropdownOpen] = useState(false)
  const [selectedReviewers, setSelectedReviewers] = useState<Map<string, ZhiyuReviewer>>(() => {
    const map = new Map<string, ZhiyuReviewer>()
    for (const p of existingCfg?.reviewerProfiles ?? []) {
      if (p.userId.trim()) {
        map.set(p.userId.trim(), { ...p })
      }
    }
    return map
  })
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const jobComboRef = useRef<HTMLDivElement | null>(null)

  const allJobSuggestions = useMemo(() => {
    const extras = [jobTitle, ...(existingCfg?.recommendedJobTitle ? [existingCfg.recommendedJobTitle] : [])]
    return buildRecommendedJobSuggestions(availableJobOptions, extras)
  }, [availableJobOptions, jobTitle, existingCfg?.recommendedJobTitle])

  const filteredJobSuggestions = useMemo(() => {
    const q = normalizePushJobTitle(recommendedJobTitle)
    if (!q) return allJobSuggestions.slice(0, 8)
    const exactOrContains = allJobSuggestions.filter((item) =>
      normalizePushJobTitle(item.jobTitle).includes(q)
    )
    if (q === normalizePushJobTitle(jobTitle) && exactOrContains.length <= 1) {
      return allJobSuggestions.slice(0, 8)
    }
    return exactOrContains.slice(0, 8)
  }, [allJobSuggestions, recommendedJobTitle, jobTitle])

  useEffect(() => {
    if (!open) return
    const cfg = record?.autoPushConfig ?? null
    setAutoPushEnabled(Boolean(cfg?.enabled))
    setRecommendedJobTitle(cfg?.recommendedJobTitle?.trim() || jobTitle)
    setRecommendedJobKey(cfg?.recommendedJobKey ?? null)
    setJobDropdownOpen(false)
    const nextMap = new Map<string, ZhiyuReviewer>()
    for (const p of cfg?.reviewerProfiles ?? []) {
      if (p.userId.trim()) {
        nextMap.set(p.userId.trim(), { ...p })
      }
    }
    setSelectedReviewers(nextMap)
    setSubmitting(false)
    setErrorMsg(null)
  }, [open, jobTitle, record])

  useEffect(() => {
    if (!open || !jobDropdownOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (jobComboRef.current && !jobComboRef.current.contains(e.target as Node)) {
        setJobDropdownOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open, jobDropdownOpen])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        if (jobDropdownOpen) {
          e.preventDefault()
          setJobDropdownOpen(false)
          return
        }
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, jobDropdownOpen, onClose])

  if (!open) return null

  const selectedReviewerList = [...selectedReviewers.values()]
  const missingReviewersForAuto = autoPushEnabled && selectedReviewerList.length === 0
  const isCrossJob = isCrossJobRecommendationTitle(jobTitle, recommendedJobTitle, false)
  const hasSavedPrompt = Boolean(record?.prompt?.trim())

  const submitWith = async (notifyBot: boolean, overrideEnabled?: boolean) => {
    const nextEnabled = overrideEnabled !== undefined ? overrideEnabled : autoPushEnabled
    if (submitting) return
    if (nextEnabled && selectedReviewerList.length === 0) {
      setErrorMsg('开启自动推知遇至少需要绑定 1 位知遇业务面试官。')
      return
    }
    setSubmitting(true)
    setErrorMsg(null)
    try {
      const cleanRecTitle = recommendedJobTitle.trim()
      const matchedSuggestion = cleanRecTitle
        ? allJobSuggestions.find(
            (s) => normalizePushJobTitle(s.jobTitle) === normalizePushJobTitle(cleanRecTitle)
          )
        : undefined
      const effectiveRecTitle =
        cleanRecTitle && normalizePushJobTitle(cleanRecTitle) !== normalizePushJobTitle(jobTitle)
          ? cleanRecTitle
          : null
      const effectiveRecKey = effectiveRecTitle
        ? recommendedJobKey || matchedSuggestion?.jobKey || null
        : null
      await onConfirmHandover({
        enabled: nextEnabled,
        recommendedJobTitle: effectiveRecTitle,
        recommendedJobKey: effectiveRecKey,
        reviewerIds: selectedReviewerList.map((r) => r.userId),
        reviewerProfiles: selectedReviewerList.map((r) => ({
          userId: r.userId,
          name: r.name,
          department: r.department,
          title: r.title,
          employeeNo: r.employeeNo
        })),
        notifyBot
      })
    } catch (err) {
      setErrorMsg((err as Error).message || '保存定稿配置失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="finalization-handover-modal-title"
      data-testid="finalization-handover-modal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <div className="flex max-h-[86vh] w-full max-w-[600px] flex-col overflow-hidden rounded-xl border border-border-default bg-bg-canvas shadow-lg">
        <div className="flex items-center justify-between gap-3 border-b border-border-default px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Bot className="h-4 w-4 shrink-0 text-accent-ai" />
            <h2
              id="finalization-handover-modal-title"
              className="truncate text-[14px] font-semibold text-text-primary"
            >
              {isAlreadyCalibrated ? '已定稿岗位移交与自动推知遇设置' : '定稿移交 @zp · 自动化筛选配置'}
            </h2>
            {record?.version ? (
              <span className="rounded bg-bg-inset px-1.5 py-0.5 font-mono text-[10.5px] text-text-muted">
                v{record.version}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭弹窗"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-muted hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5">
          {/* Job Context Summary */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-subtle px-3 py-2 text-[12px]">
            <div className="min-w-0">
              <div className="font-semibold text-text-primary">{jobTitle}</div>
              <div className="mt-0.5 text-[11px] text-text-muted">
                {record?.accountLabel || record?.accountName
                  ? `归属账号：${record.accountName || record.accountLabel} · `
                  : ''}
                {isAlreadyCalibrated
                  ? existingCfg?.enabled
                    ? '当前状态：已定稿 · 已开启收到已验证附件原件自动推知遇'
                    : '当前状态：已定稿 · 人工审阅后手动推知遇'
                  : '确认后将标记为「已定稿」并预填常态寻聘口令交由 @zp 执行'}
              </div>
            </div>
            {isAlreadyCalibrated && existingCfg?.enabled && (
              <button
                type="button"
                data-testid="handover-quick-revoke-btn"
                disabled={submitting}
                onClick={() => void submitWith(false, false)}
                className="inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md border border-status-warning-border bg-status-warning-bg px-2.5 text-[11px] font-medium text-status-warning hover:opacity-90"
              >
                <RotateCcw className="h-3 w-3" />
                <span>一键退回人工审阅</span>
              </button>
            )}
          </div>

          {!hasSavedPrompt && (
            <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning">
              当前岗位尚未保存主 JD 画像；建议先在「优化画像」保存岗位主画像后再开启自动推知遇。
            </div>
          )}

          {/* Auto-Push Toggle */}
          <div
            className={`rounded-lg border px-3 py-2.5 transition-colors ${
              autoPushEnabled
                ? 'border-emerald-500/40 bg-emerald-500/5'
                : 'border-border-default bg-bg-subtle/60'
            }`}
          >
            <label className="flex cursor-pointer items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-text-primary">
                  <Zap
                    className={`h-3.5 w-3.5 ${autoPushEnabled ? 'text-emerald-400' : 'text-text-muted'}`}
                  />
                  <span>收到已验证附件原件自动发起知遇业务筛选</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-text-secondary">
                  开启后，仅对<strong>开启之后新归档</strong>的本人 PDF/Word 附件原件生效（绝不补推历史旧附件）。已打招呼或经 AI 初筛推荐的候选人自动推知遇，冷投递低分与全部记录仍 100% 保留在校准台留痕，随时可一键关闭撤回。
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="handover-auto-push-toggle"
                checked={autoPushEnabled}
                disabled={submitting || !hasSavedPrompt}
                onChange={(e) => {
                  setAutoPushEnabled(e.target.checked)
                  setErrorMsg(null)
                }}
                className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-500"
              />
            </label>
          </div>

          {/* Default Recommended Job + Default Business Interviewers */}
          <div className="space-y-3 rounded-lg border border-border-subtle bg-bg-subtle/40 p-3">
            <div ref={jobComboRef} className="relative">
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] font-semibold text-text-muted">
                <span className="inline-flex items-center gap-1">
                  <Briefcase className="h-3 w-3" />
                  <span>1. 默认知遇推荐岗位</span>
                </span>
                {isCrossJob ? (
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setRecommendedJobTitle(jobTitle)
                      setRecommendedJobKey(null)
                    }}
                    className="inline-flex items-center gap-0.5 font-normal text-accent-ai hover:underline"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>恢复原岗位</span>
                  </button>
                ) : (
                  <span className="font-normal text-text-muted">默认同当前 JD 岗位</span>
                )}
              </div>
              <div className="relative">
                <input
                  type="text"
                  data-testid="handover-recommended-job-input"
                  value={recommendedJobTitle}
                  disabled={submitting}
                  onFocus={() => setJobDropdownOpen(true)}
                  onChange={(e) => {
                    setRecommendedJobTitle(e.target.value)
                    setRecommendedJobKey(null)
                    setJobDropdownOpen(true)
                  }}
                  placeholder="输入或选择发往知遇的默认推荐岗位…"
                  className="h-[30px] w-full rounded-md border border-border-default bg-bg-canvas pr-7 pl-2.5 text-[12px] text-text-primary outline-none focus:border-text-secondary"
                />
                <button
                  type="button"
                  disabled={submitting}
                  aria-label="展开默认推荐岗位列表"
                  onClick={() => setJobDropdownOpen((v) => !v)}
                  className="absolute top-1/2 right-1.5 inline-flex h-[20px] w-[20px] -translate-y-1/2 items-center justify-center rounded text-text-muted hover:bg-bg-hover"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
              {jobDropdownOpen && filteredJobSuggestions.length > 0 && (
                <div className="absolute right-0 left-0 z-20 mt-1 max-h-[160px] overflow-y-auto rounded-md border border-border-default bg-bg-canvas shadow-lg">
                  {filteredJobSuggestions.map((opt) => (
                    <button
                      key={`${opt.jobTitle}::${opt.jobKey ?? ''}`}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault()
                        setRecommendedJobTitle(opt.jobTitle)
                        setRecommendedJobKey(opt.jobKey ?? null)
                        setJobDropdownOpen(false)
                      }}
                      className="flex w-full items-center justify-between gap-2 border-b border-border-subtle px-2.5 py-1.5 text-left text-[12px] last:border-b-0 hover:bg-bg-hover"
                    >
                      <span className="truncate font-medium text-text-primary">{opt.jobTitle}</span>
                      {opt.jobStatus === 'active' && (
                        <span className="rounded bg-status-success-bg px-1.5 py-0 text-[10px] text-status-success">
                          在招
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
              {isCrossJob && (
                <div className="mt-1 rounded border border-status-warning-border bg-status-warning-bg/70 px-2 py-1 text-[11px] text-status-warning">
                  跨岗推荐：原「{jobTitle}」→ 发往知遇「{recommendedJobTitle.trim()}」（自动附原岗位溯源备注，不修改本地原 JD）。
                </div>
              )}
            </div>

            <ZhiyuReviewerMultiPicker
              open={open}
              isDemoMode={isDemoMode}
              disabled={submitting}
              sectionTitle={`2. 默认知遇业务面试官${autoPushEnabled ? '（开启自动推必选 ≥ 1 位）' : '（可选预填）'}`}
              zhiyuAuthenticated={zhiyuAuthenticated}
              selectedReviewers={selectedReviewers}
              onChangeSelectedReviewers={(next) => {
                setSelectedReviewers(next)
                setErrorMsg(null)
              }}
              onSearchReviewers={onSearchReviewers}
              onOpenZhiyuAuth={onOpenZhiyuAuth}
              onRefreshZhiyuAuth={onRefreshZhiyuAuth}
            />
          </div>

          {missingReviewersForAuto && (
            <div
              data-testid="handover-reviewer-required-warning"
              className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-[11.5px] text-status-warning"
            >
              开启「收到已验证附件原件自动发起知遇业务筛选」前，请至少绑定 1 位知遇业务面试官。
            </div>
          )}

          {errorMsg && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          <span className="min-w-0 flex-1 text-[11px] text-text-muted">
            {autoPushEnabled
              ? `已选 ${selectedReviewerList.length} 位默认面试官 · 仅对开启后新原件生效`
              : '未开启自动推 · 附件原件入校准台后由人工确认推知遇'}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-primary hover:bg-bg-hover"
            >
              取消
            </button>
            {isAlreadyCalibrated && (
              <button
                type="button"
                data-testid="handover-save-only-btn"
                disabled={submitting || missingReviewersForAuto || !hasSavedPrompt}
                onClick={() => void submitWith(false)}
                className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] font-medium text-text-primary hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-45"
              >
                仅保存设置
              </button>
            )}
            <button
              type="button"
              data-testid="handover-confirm-btn"
              disabled={submitting || missingReviewersForAuto}
              onClick={() => void submitWith(true)}
              className="h-[28px] rounded-md bg-action-primary-bg px-3.5 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
            >
              {submitting
                ? '保存中…'
                : isAlreadyCalibrated
                  ? '保存并通知 @zp'
                  : '确认定稿并移交 @zp'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* =========================================================
   2. UNKNOWN-STATE LOCK & READ-ONLY RECONCILIATION MODAL (Exit Code 4)
   ========================================================= */
export interface UnknownReconcileModalProps {
  open: boolean
  candidate: ReviewCandidate | null
  platform: PlatformId
  onRunReconcile: (requestId: string) => Promise<{ matched: boolean; batchId: string | null }>
  onOpenBatch: (batchId: string) => void
  onClose: () => void
}

export function UnknownReconcileModal({
  open,
  candidate,
  platform,
  onRunReconcile,
  onOpenBatch,
  onClose
}: UnknownReconcileModalProps) {
  const [checking, setChecking] = useState(false)
  const [attempts, setAttempts] = useState(0)
  const [reconcileResult, setReconcileResult] = useState<
    | { state: 'idle' }
    | { state: 'unmatched_still_locked' }
    | { state: 'matched'; batchId: string }
    | { state: 'error'; message: string }
  >({ state: 'idle' })

  useEffect(() => {
    if (open) {
      setChecking(false)
      setAttempts(0)
      setReconcileResult({ state: 'idle' })
    }
  }, [open, candidate?.uid])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !checking) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, checking, onClose])

  if (!open || !candidate) return null

  const requestId = candidate.pushState.requestId || 'unknown-request-id'

  const handleReconcile = async () => {
    if (checking) return
    setChecking(true)
    try {
      const res = await onRunReconcile(requestId)
      setAttempts((n) => n + 1)
      if (res.matched && res.batchId) {
        setReconcileResult({ state: 'matched', batchId: res.batchId })
      } else {
        setReconcileResult({ state: 'unmatched_still_locked' })
      }
    } catch (err) {
      setAttempts((n) => n + 1)
      setReconcileResult({
        state: 'error',
        message: (err as Error).message || '只读对账请求失败，继续保持锁定'
      })
    } finally {
      setChecking(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      onClick={() => !checking && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex max-h-[86vh] w-[620px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border-default px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-status-danger" />
            <strong className="text-[14px] text-text-primary">
              推送状态未知（退出码 4）· 幂等锁死与只读对账
            </strong>
          </div>
          <button
            type="button"
            disabled={checking}
            onClick={onClose}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3 p-4 text-[12px]">
          <div className="rounded-md border border-status-danger-border bg-status-danger-bg p-3 text-status-danger">
            <strong>已永久锁定原请求 ID 与涉及候选人，严禁更换 ID 盲目重发</strong>
            <div className="mt-1 opacity-90">
              上次提交遇网络超时或 5xx 导致结果未知。在只读对账明确命中同 requestId 对应的远端批次前，系统保持锁死，仅开放只读对账查询。
            </div>
          </div>

          <div className="space-y-1.5 rounded-md border border-border-subtle bg-bg-subtle p-3">
            <div className="flex items-center justify-between">
              <span>
                锁定候选人：<strong>{candidate.name}</strong>（{platformDisplayLabel(platform)}）
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                  reconcileResult.state === 'matched'
                    ? 'bg-status-success-bg text-status-success'
                    : 'bg-status-danger-bg text-status-danger'
                }`}
              >
                {reconcileResult.state === 'matched' ? '已核实：已推知遇' : '锁定中：unknown'}
              </span>
            </div>
            <div className="font-mono tabular-nums text-[11.5px] text-text-secondary select-text">
              固定 Idempotency-Key / requestId：{requestId}
            </div>
            <div className="text-[11.5px] text-text-secondary">
              本地已核本人原件：{candidate.attachment.filename || '—'}
            </div>
          </div>

          {reconcileResult.state === 'unmatched_still_locked' && (
            <div className="rounded-md border border-status-warning-border bg-status-warning-bg p-3 text-status-warning">
              <strong>第 {attempts} 次只读对账：暂未查到匹配的远端批次 · 继续保持锁定</strong>
              <div className="mt-1 opacity-95">
                单次只读对账未查到批次不能排除远端仍在处理或延迟落库。系统已继续保留原请求 ID（
                <span className="font-mono">{requestId}</span>）与锁定状态，绝不解锁重发，请稍后再次执行只读对账。
              </div>
            </div>
          )}

          {reconcileResult.state === 'error' && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg p-3 text-status-danger">
              <strong>对账查询异常 · 继续保持锁定</strong>
              <div className="mt-1">{reconcileResult.message}</div>
            </div>
          )}

          {reconcileResult.state === 'matched' && (
            <div className="rounded-md border border-status-success-border bg-status-success-bg p-3 text-status-success">
              <strong>
                只读对账命中既有知遇批次：#{reconcileResult.batchId}（同 requestId 确认）
              </strong>
              <div className="mt-1">
                已核实该笔请求在知遇服务端已成功落库，候选人状态已转为「已推知遇」，彻底杜绝重复创建批次。
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          <button
            type="button"
            disabled
            title="未知态及对账未确认前严禁重发"
            className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-muted"
          >
            重新推送（已锁禁）
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={checking}
              onClick={onClose}
              className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-primary hover:bg-bg-hover"
            >
              关闭
            </button>
            {reconcileResult.state === 'matched' ? (
              <button
                type="button"
                onClick={() => {
                  const bid = reconcileResult.batchId
                  onClose()
                  onOpenBatch(bid)
                }}
                className="inline-flex h-[28px] items-center gap-1 rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover"
              >
                前往知遇查看既有批次 <ExternalLink className="h-3.5 w-3.5" />
              </button>
            ) : (
              <button
                type="button"
                disabled={checking}
                onClick={() => void handleReconcile()}
                className="h-[28px] rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover"
              >
                {checking ? '正在只读对账查询…' : '只读对账查询'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/* =========================================================
   3. ZHIYU DEVICE AUTH MODAL (pending / approved / expired / denied)
   ========================================================= */
export interface DeviceAuthModalProps {
  open: boolean
  session: ZhiyuDeviceAuthStartResult | null
  status: 'idle' | 'pending' | 'approved' | 'expired' | 'denied' | 'error'
  errorMessage: string | null
  approvedUserName: string | null
  onRetry: () => void
  onClose: () => void
}

export function DeviceAuthModal({
  open,
  session,
  status,
  errorMessage,
  approvedUserName,
  onRetry,
  onClose
}: DeviceAuthModalProps) {
  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex w-[480px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-border-default px-4 py-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-accent-ai" />
            <strong className="text-[14px] text-text-primary">知遇设备码授权（0600 私有存储）</strong>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3 p-4 text-[12px]">
          {status === 'pending' && session && (
            <>
              <div className="text-text-secondary">
                已在知遇平台内置页面打开 OneID 授权确认页。请核对以下设备确认码并点击「同意授权」：
              </div>
              <div className="font-mono tabular-nums rounded-lg border border-accent-ai-border bg-accent-ai-soft py-4 text-center text-[22px] font-bold tracking-[0.18em] text-accent-ai select-text">
                {session.userCode}
              </div>
              <div className="text-center text-[11px] text-text-muted">
                正在自动轮询授权状态…（授权成功后个人 Bearer Key 将写入本机 0600 私有凭证文件）
              </div>
            </>
          )}

          {status === 'approved' && (
            <div className="rounded-md border border-status-success-border bg-status-success-bg p-3 text-status-success">
              <strong>知遇授权成功</strong>
              <div className="mt-1">
                已绑定 OneID 身份（{approvedUserName || '已核验'}），个人{' '}
                <code className="font-mono">sk_screening_***</code> 凭据已安全保存至 Host 私有凭证。
              </div>
            </div>
          )}

          {status === 'expired' && (
            <div className="rounded-md border border-status-warning-border bg-status-warning-bg p-3 text-status-warning">
              <strong>设备授权码已过期</strong>
              <div className="mt-1">请点击下方「重新发起授权」获取新的设备确认码。</div>
            </div>
          )}

          {(status === 'denied' || status === 'error') && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg p-3 text-status-danger">
              <strong>{status === 'denied' ? '授权已取消或被拒绝' : '发起授权失败'}</strong>
              <div className="mt-1">{errorMessage || '请在知遇平台确认 OneID 登录态后重试。'}</div>
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          {(status === 'expired' || status === 'denied' || status === 'error') && (
            <button
              type="button"
              onClick={onRetry}
              className="h-[28px] rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text"
            >
              重新发起授权
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-primary hover:bg-bg-hover"
          >
            {status === 'approved' ? '完成' : '关闭'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* =========================================================
   4. ORIGINAL ATTACHMENT PDF PREVIEW MODAL
   ========================================================= */
export interface AttachmentPreviewModalProps {
  open: boolean
  candidate: ReviewCandidate | null
  preview: OpenAttachmentPreview | null
  loading: boolean
  error: string | null
  onOpenExternal?: () => void
  onClose: () => void
}

export function AttachmentPreviewModal({
  open,
  candidate,
  preview,
  loading,
  error,
  onOpenExternal,
  onClose
}: AttachmentPreviewModalProps) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open || !candidate) return null

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-bg-scrim p-5"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex h-[84vh] w-[760px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border-default px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FileText className="h-4 w-4 shrink-0 text-accent-ai" />
            <strong className="truncate text-[13.5px] text-text-primary">
              {candidate.attachment.filename || `${candidate.name}-本人原件.pdf`}
            </strong>
            <span className="font-mono shrink-0 rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] text-status-success">
              SHA-256: {(preview?.sha256 || candidate.attachment.sha256 || '').slice(0, 14)}…
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-[26px] w-[26px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-bg-inset p-4">
          {loading ? (
            <div className="flex h-full items-center justify-center text-[12px] text-text-muted">
              正在核验本人原件 SHA-256 并加载安全预览…
            </div>
          ) : error ? (
            <div className="rounded-md border border-status-warning-border bg-status-warning-bg p-4 text-[12px] text-status-warning">
              {error}
            </div>
          ) : preview?.dataUrl && preview.mimeType === 'application/pdf' ? (
            <iframe
              title={preview.filename}
              src={preview.dataUrl}
              className="h-full w-full rounded border border-border-default bg-white"
            />
          ) : preview?.dataUrl && preview.mimeType.startsWith('image/') ? (
            <img
              src={preview.dataUrl}
              alt={preview.filename}
              className="mx-auto max-w-full rounded border border-border-default bg-white"
            />
          ) : (
            <div className="mx-auto max-w-[660px] rounded-md border border-border-default bg-white p-6 text-[12px] leading-relaxed text-[#16181d] shadow-xs select-text">
              <div className="mb-3 flex justify-between border-b-2 border-[#15181f] pb-2.5">
                <div>
                  <div className="text-[18px] font-bold">{candidate.name}</div>
                  <div className="text-[12px] text-[#4e5564]">
                    {[candidate.currentTitle, candidate.company, candidate.experienceYears, candidate.city]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                </div>
                <div className="text-right text-[11px] text-[#4e5564]">
                  <div>{candidate.education}</div>
                  {candidate.salary && <div>期望薪资：{candidate.salary}</div>}
                </div>
              </div>
              <div className="mb-1 font-bold">个人简介</div>
              <p className="mb-3">{candidate.summary}</p>
              {candidate.resumeBlocks && candidate.resumeBlocks.length > 0 && (
                <>
                  <div className="mb-1.5 font-bold">核心工作经历</div>
                  {candidate.resumeBlocks.map((b, i) => (
                    <div key={i} className="mb-2.5">
                      <strong>{b.org}</strong>（{b.period}）
                      <div className="mt-0.5 text-[#333]">{b.detail}</div>
                    </div>
                  ))}
                </>
              )}
              {candidate.evidence.length > 0 && (
                <>
                  <div className="mb-1.5 font-bold">AI 原文命中摘录</div>
                  {candidate.evidence.map((e, i) => (
                    <div
                      key={i}
                      className="mb-1.5 border-l-3 border-[#3b5bdb] bg-[#f4f6fb] px-2.5 py-1.5"
                    >
                      “{e.sourceQuote}”
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          <span className="font-mono text-[11px] text-text-muted">
            {candidate.attachment.sourceUrl || candidate.attachment.localPath || '策略 2 · 本人附件原件'}
          </span>
          <div className="flex items-center gap-2">
            {candidate.attachment.localPath && onOpenExternal && (
              <button
                type="button"
                onClick={onOpenExternal}
                className="inline-flex h-[28px] items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] text-text-primary hover:bg-bg-hover"
              >
                用系统预览打开 <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="h-[28px] rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text"
            >
              关闭预览
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

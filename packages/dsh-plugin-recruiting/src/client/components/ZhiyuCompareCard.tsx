import { useState } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import type {
  CandidateZhiyuScreeningSnapshot,
  ReviewCandidate,
  ZhiyuScreeningStatus
} from '../../shared/types.js'

export interface ZhiyuCompareCardProps {
  candidate: ReviewCandidate
  zhiyuScreening?: CandidateZhiyuScreeningSnapshot | null
  onOpenZhiyuBatch?: (batchId: string) => void
  onRefreshBatch?: (batchId: string) => void
  syncing?: boolean
}

export function zhiyuStatusLabel(status: ZhiyuScreeningStatus): string {
  switch (status) {
    case 'interview':
      return '知遇·约面'
    case 'reject':
      return '知遇·不合适'
    case 'hold':
      return '知遇·待定'
    default:
      return '知遇·待筛'
  }
}

function aiDecisionLabel(decision: ReviewCandidate['decision']): string {
  switch (decision) {
    case 'recommend':
      return 'AI 推荐'
    case 'reject':
      return 'AI 淘汰'
    default:
      return 'AI 待复核'
  }
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return ''
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const mm = String(dt.getMonth() + 1).padStart(2, '0')
  const dd = String(dt.getDate()).padStart(2, '0')
  const hh = String(dt.getHours()).padStart(2, '0')
  const mi = String(dt.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

/**
 * Compact (~82px) side-by-side AI Initial Screen vs Zhiyu Business Screening card
 * rendered right above the resume paper ONLY for pushed candidates (preserving >=80% reading space).
 */
export function ZhiyuCompareCard({
  candidate,
  zhiyuScreening,
  onOpenZhiyuBatch,
  onRefreshBatch,
  syncing = false
}: ZhiyuCompareCardProps) {
  const [reviewersExpanded, setReviewersExpanded] = useState(false)

  const effectiveSnap = zhiyuScreening ?? candidate.zhiyuScreening ?? null
  const isPushed = candidate.pushState.status === 'succeeded' || Boolean(effectiveSnap)
  if (!isPushed) return null

  const batchId = effectiveSnap?.batchId ?? candidate.pushState.batchId ?? null
  const status: ZhiyuScreeningStatus = effectiveSnap?.aggregatedStatus ?? 'pending'
  const reviewers = effectiveSnap?.reviewers ?? []
  const reviewerCount = effectiveSnap?.reviewerCount ?? reviewers.length
  const primaryReviewer = effectiveSnap?.primaryReviewerName ?? reviewers[0]?.reviewerName ?? null
  const primaryNote = effectiveSnap?.primaryNote?.trim() || null
  const updatedTime = formatShortTime(effectiveSnap?.latestUpdatedAt ?? effectiveSnap?.syncedAt)
  const aiSummaryLine =
    candidate.evidence[0]?.claim?.trim() ||
    candidate.summary?.trim() ||
    '暂无 AI 初筛核心摘要'

  return (
    <section
      className="er-zy-compare-card"
      data-testid="zhiyu-compare-card"
      aria-label="AI 初筛与知遇业务筛选对照"
    >
      <div className="er-zy-compare-grid">
        {/* Left column (~38%): AI Initial Screen */}
        <div className="er-zy-compare-col">
          <div className="er-zy-compare-head">
            <span className="er-zy-compare-kicker">AI 初筛</span>
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-text-primary tabular-nums">
              {candidate.score > 0 ? <span>{candidate.score} 分</span> : null}
              <span className="text-text-secondary font-medium">
                {aiDecisionLabel(candidate.aiDecision ?? candidate.decision)}
              </span>
            </span>
          </div>
          <p className="er-zy-compare-note" title={aiSummaryLine}>
            {aiSummaryLine}
          </p>
        </div>

        {/* Right column (~62%): Zhiyu Business Screening */}
        <div className="er-zy-compare-col">
          <div className="er-zy-compare-head">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="er-zy-compare-kicker">知遇业务筛选</span>
              <span
                className={`er-zy-pill is-${status}`}
                data-testid="zhiyu-compare-status-pill"
              >
                {zhiyuStatusLabel(status)}
              </span>
              {primaryReviewer && (
                <span
                  className="truncate text-[11px] font-medium text-text-primary"
                  data-testid="zhiyu-compare-primary-reviewer"
                >
                  {primaryReviewer}
                </span>
              )}
              {updatedTime && (
                <span className="text-[10.5px] text-text-muted tabular-nums">
                  {updatedTime}
                </span>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {reviewerCount >= 2 && (
                <button
                  type="button"
                  data-testid="zhiyu-expand-reviewers-btn"
                  aria-expanded={reviewersExpanded}
                  onClick={() => setReviewersExpanded((v) => !v)}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-accent-ai hover:bg-accent-ai-soft"
                >
                  <span>{reviewerCount} 位面试官</span>
                  {reviewersExpanded ? (
                    <ChevronDown className="h-3 w-3" />
                  ) : (
                    <ChevronRight className="h-3 w-3" />
                  )}
                </button>
              )}
              {batchId && onRefreshBatch && (
                <button
                  type="button"
                  disabled={syncing}
                  data-testid="zhiyu-compare-refresh-btn"
                  onClick={() => onRefreshBatch(batchId)}
                  title="刷新该知遇批次最新筛选结果"
                  className="inline-flex h-5 w-5 items-center justify-center rounded text-text-muted hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
                </button>
              )}
              {batchId && onOpenZhiyuBatch && (
                <button
                  type="button"
                  data-testid="zhiyu-compare-open-batch-btn"
                  onClick={() => onOpenZhiyuBatch(batchId)}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                  title={`前往知遇查看原批次 (${batchId})`}
                >
                  <span>知遇批次</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </button>
              )}
            </div>
          </div>

          <p
            className={`er-zy-compare-note ${primaryNote ? '' : 'text-text-muted'}`}
            data-testid="zhiyu-compare-primary-note"
            title={primaryNote ?? undefined}
          >
            {primaryNote
              ? primaryNote
              : status === 'pending'
                ? '等待业务面试官在知遇端完成筛选'
                : '面试官未填写评语'}
          </p>
        </div>
      </div>

      {/* Expandable Multi-Reviewer Detail Table (default collapsed) */}
      {reviewersExpanded && reviewers.length > 0 && (
        <div
          className="er-zy-reviewers-drawer"
          data-testid="zhiyu-multi-reviewer-details"
        >
          {reviewers.map((rev, idx) => (
            <div
              key={`${rev.reviewerId ?? rev.reviewerName}-${idx}`}
              className="er-zy-reviewer-row"
              data-testid={`zhiyu-reviewer-row-${idx}`}
            >
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <span className="font-medium text-text-primary">{rev.reviewerName}</span>
                <span className={`er-zy-pill is-${rev.status}`}>
                  {zhiyuStatusLabel(rev.status)}
                </span>
                <span className={rev.note?.trim() ? 'text-text-secondary' : 'text-text-muted'}>
                  {rev.note?.trim() || '面试官未填写评语'}
                </span>
              </div>
              {rev.updatedAt && (
                <span className="shrink-0 text-[10.5px] text-text-muted tabular-nums">
                  {formatShortTime(rev.updatedAt)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

import { AlertTriangle, RefreshCw, Sparkles } from 'lucide-react'
import type {
  JobZhiyuConversionSummary,
  ZhiyuSyncDegradedError
} from '../../shared/types.js'

export interface ZhiyuAccuracyStripProps {
  jobTitle?: string | null
  summary: JobZhiyuConversionSummary | null
  lastSyncAt?: string | null
  syncing?: boolean
  degradedError?: ZhiyuSyncDegradedError | null
  onSyncNow?: () => void
  onOpenZhiyuAuth?: () => void
  onOptimizeWithBusinessRejects?: () => void
}

function formatSyncRelative(iso: string | null | undefined): string {
  if (!iso) return '未同步'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚同步'
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins} 分钟前`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs} 小时前`
  const dt = new Date(ts)
  return `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}

/**
 * Compact (~38px) job-level Zhiyu screening conversion strip.
 * Auto-hides cleanly when a job has 0 pushed candidates and no degraded error.
 */
export function ZhiyuAccuracyStrip({
  jobTitle,
  summary,
  lastSyncAt = null,
  syncing = false,
  degradedError = null,
  onSyncNow,
  onOpenZhiyuAuth,
  onOptimizeWithBusinessRejects
}: ZhiyuAccuracyStripProps) {
  const hasStats = Boolean(summary && summary.pushedCount > 0)
  if (!hasStats && !degradedError) return null

  const rejectCount = summary?.rejectCount ?? 0
  const rejectSampleCount = Math.max(rejectCount, summary?.rejectFeedbackSamples.length ?? 0)

  return (
    <div
      className="er-zy-accuracy-strip"
      data-testid="zhiyu-accuracy-strip"
      aria-label="知遇业务筛选转化概览"
    >
      <div className="er-zy-accuracy-left">
        {hasStats && summary ? (
          <>
            <span className="font-semibold text-text-primary whitespace-nowrap">
              {jobTitle ? `知遇转化 · ${jobTitle}` : '知遇转化'}
            </span>
            <span className="tabular-nums whitespace-nowrap">
              已推 <strong className="text-text-primary">{summary.pushedCount}</strong>
            </span>
            <span className="text-text-muted">→</span>
            <span
              className="er-zy-pill is-interview tabular-nums"
              data-testid="zhiyu-accuracy-interview-rate"
            >
              约面 {summary.interviewCount}
              {summary.interviewRate !== null ? `（约面率 ${summary.interviewRate}%）` : ''}
            </span>
            {summary.rejectCount > 0 && (
              <span className="er-zy-pill is-reject tabular-nums">
                不合适 {summary.rejectCount}
              </span>
            )}
            {summary.holdCount > 0 && (
              <span className="er-zy-pill is-hold tabular-nums">
                待定 {summary.holdCount}
              </span>
            )}
            {summary.pendingCount > 0 && (
              <span className="er-zy-pill is-pending tabular-nums">
                待筛 {summary.pendingCount}
              </span>
            )}
            {summary.topRejectReasons.length > 0 && (
              <div className="flex flex-wrap items-center gap-1" data-testid="zhiyu-top-reject-reasons">
                {summary.topRejectReasons.map((r) => (
                  <span key={r.reason} className="er-zy-reason-chip tabular-nums">
                    {r.reason}
                    {r.count > 1 ? ` ×${r.count}` : ''}
                  </span>
                ))}
              </div>
            )}
          </>
        ) : (
          <span className="font-medium text-text-secondary">知遇筛选回流</span>
        )}
      </div>

      <div className="er-zy-accuracy-right">
        {degradedError && (
          <div
            className="er-zy-degraded-inline"
            data-testid="zhiyu-degraded-banner"
            title={degradedError.remediation || degradedError.message}
          >
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span className="truncate max-w-[260px]">
              {degradedError.code === 'ZHIYU_AUTH_REQUIRED'
                ? '知遇登录态已过期，已保留上次缓存'
                : degradedError.code === 'ZHIYU_PERMISSION_DENIED'
                  ? '部分知遇批次无访问权限，已保留缓存'
                  : '知遇网络暂不可达，已展示上次缓存'}
            </span>
            {degradedError.code === 'ZHIYU_AUTH_REQUIRED' && onOpenZhiyuAuth && (
              <button
                type="button"
                data-testid="zhiyu-degraded-goto-auth-btn"
                onClick={onOpenZhiyuAuth}
                className="underline font-semibold hover:opacity-80 whitespace-nowrap"
              >
                去知遇页
              </button>
            )}
          </div>
        )}

        {lastSyncAt && (
          <span className="text-[10.5px] text-text-muted tabular-nums whitespace-nowrap">
            {formatSyncRelative(lastSyncAt)}
          </span>
        )}

        {onSyncNow && (
          <button
            type="button"
            disabled={syncing}
            data-testid="zhiyu-sync-now-btn"
            onClick={onSyncNow}
            className="er-btn er-btn-sm er-btn-outline"
            title="立即强制拉取知遇最新筛选结论（只读，不修改任何线上批次）"
          >
            <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
            <span>{syncing ? '同步中…' : '同步知遇结果'}</span>
          </button>
        )}

        {rejectSampleCount > 0 && onOptimizeWithBusinessRejects && (
          <button
            type="button"
            data-testid="zhiyu-optimize-jd-btn"
            onClick={onOptimizeWithBusinessRejects}
            className="er-btn er-btn-sm er-btn-ai-soft"
            title="将本岗位知遇业务「不合适」评语预填进 AI Diff 视图（必须经你审阅 Diff 后确认才生效）"
          >
            <Sparkles className="h-3 w-3" />
            <span className="tabular-nums">
              将业务不合适反馈带入优化画像 ({rejectSampleCount})
            </span>
          </button>
        )}
      </div>
    </div>
  )
}

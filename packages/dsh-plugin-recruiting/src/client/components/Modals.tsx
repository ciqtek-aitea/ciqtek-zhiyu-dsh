import { useEffect, useState } from 'react'
import { ExternalLink, FileText, KeyRound, Search, ShieldAlert, X } from 'lucide-react'
import type {
  OpenAttachmentPreview,
  PlatformId,
  ReviewCandidate,
  ZhiyuDeviceAuthStartResult,
  ZhiyuReviewer
} from '../../shared/types.js'
import {
  formatOneIdShort,
  platformDisplayLabel,
  platformShortLabel,
  type PushRoundGroup
} from '../lib/review-utils.js'

/* =========================================================
   1. PUSH PREVIEW MODAL (Same-Name OneID Disambiguation + Submit Lock)
   ========================================================= */
export interface PushPreviewModalProps {
  open: boolean
  isDemoMode: boolean
  platform: PlatformId
  roundId: string
  jobTitle: string
  candidates: ReviewCandidate[]
  roundGroups?: PushRoundGroup[]
  zhiyuAuthenticated?: boolean | null
  onOpenZhiyuAuth?: () => void
  onRefreshZhiyuAuth?: () => void
  onSearchReviewers: (query: string) => Promise<ZhiyuReviewer[]>
  onConfirmPush: (reviewerIds: string[], title: string) => Promise<void>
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
  zhiyuAuthenticated = null,
  onOpenZhiyuAuth,
  onRefreshZhiyuAuth,
  onSearchReviewers,
  onConfirmPush,
  onClose
}: PushPreviewModalProps) {
  const isMultiRound = Boolean(roundGroups && roundGroups.length > 1)
  const defaultTitle = isMultiRound
    ? `${platformDisplayLabel(platform)}-跨岗位批量推送`
    : `${platformDisplayLabel(platform)}-${jobTitle}-${roundId}`
  const [reviewerQuery, setReviewerQuery] = useState('')
  const [reviewers, setReviewers] = useState<ZhiyuReviewer[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<{ code?: string; message: string } | null>(null)
  const [selectedReviewerIds, setSelectedReviewerIds] = useState<Set<string>>(new Set())
  const [batchTitle, setBatchTitle] = useState(defaultTitle)
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setBatchTitle(defaultTitle)
    setErrorMsg(null)
    setSearchError(null)
    setSubmitting(false)
    if (isDemoMode) {
      setReviewerQuery('张伟')
      void onSearchReviewers('张伟').then(setReviewers)
    }
  }, [open, defaultTitle, isDemoMode, onSearchReviewers])

  useEffect(() => {
    if (!open) return
    const q = reviewerQuery.trim()
    if (!q) {
      setReviewers([])
      setSearchError(null)
      return
    }
    let cancelled = false
    setSearching(true)
    setSearchError(null)
    const timer = setTimeout(() => {
      void onSearchReviewers(q)
        .then((list) => {
          if (!cancelled) {
            setReviewers(list)
            setSearchError(null)
          }
        })
        .catch((err) => {
          if (!cancelled) {
            const e = err as Error & { code?: string; status?: number }
            setReviewers([])
            setSearchError({
              code: e?.code || (e?.status === 401 ? 'ZHIYU_AUTH_REQUIRED' : undefined),
              message: e?.message || '检索知遇面试官失败，请稍后重试'
            })
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false)
        })
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, reviewerQuery, onSearchReviewers])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, submitting, onClose])

  if (!open) return null

  const toggleReviewer = (userId: string) => {
    setSelectedReviewerIds((prev) => {
      const next = new Set(prev)
      if (next.has(userId)) next.delete(userId)
      else next.add(userId)
      return next
    })
  }

  const handleSubmit = async () => {
    if (submitting || candidates.length === 0 || selectedReviewerIds.size === 0) return
    setSubmitting(true)
    setErrorMsg(null)
    try {
      await onConfirmPush([...selectedReviewerIds], batchTitle.trim())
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
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="flex flex-col gap-1 text-[11px] text-text-muted sm:col-span-2">
              <span>知遇筛选批次标题</span>
              <input
                type="text"
                value={batchTitle}
                onChange={(e) => setBatchTitle(e.target.value)}
                disabled={submitting}
                className="h-[28px] rounded-md border border-border-default bg-bg-canvas px-2.5 text-[12px] text-text-primary outline-none focus:border-text-secondary"
              />
            </label>
            <div className="flex flex-col gap-1 text-[11px] text-text-muted">
              <span>岗位与轮次</span>
              <div className="font-mono flex h-[28px] items-center truncate rounded-md border border-border-subtle bg-bg-inset px-2 text-[11px] text-text-secondary">
                {isMultiRound ? `跨 ${roundGroups?.length ?? 0} 个轮次（自动分批）` : roundId}
              </div>
            </div>
          </div>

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

          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-wide text-text-muted uppercase">
              <span>1. 待推送候选人清单（均已通过本人原件 SHA-256 核验）</span>
              <span className="font-mono tabular-nums normal-case">{candidates.length} 人</span>
            </div>
            <div className="overflow-hidden rounded-md border border-border-default">
              <table className="w-full border-collapse text-left text-[12px]">
                <thead className="bg-bg-subtle text-[11px] text-text-muted">
                  <tr>
                    <th className="border-b border-border-subtle px-2.5 py-1.5">候选人</th>
                    <th className="border-b border-border-subtle px-2.5 py-1.5">渠道</th>
                    <th className="border-b border-border-subtle px-2.5 py-1.5">本人原件核验</th>
                    <th className="border-b border-border-subtle px-2.5 py-1.5">推荐理由预览</th>
                  </tr>
                </thead>
                <tbody>
                  {candidates.map((c) => (
                    <tr key={c.uid} className="border-b border-border-subtle last:border-b-0">
                      <td className="px-2.5 py-2 whitespace-nowrap">
                        <strong>{c.name}</strong> ·{' '}
                        {c.score <= 0 && c.evidence.length === 0 ? (
                          <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10.5px] text-text-secondary">
                            原件直推
                          </span>
                        ) : (
                          <span className="font-mono tabular-nums">{c.score}分</span>
                        )}
                      </td>
                      <td className="px-2.5 py-2">
                        <span className="rounded border border-border-subtle bg-bg-inset px-1 py-0.5 text-[10px]">
                          {platformShortLabel(c.platform ?? platform)}
                        </span>
                      </td>
                      <td className="px-2.5 py-2">
                        <span className="font-mono rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] text-status-success">
                          ✓ {c.attachment.sha256?.slice(0, 8)}
                        </span>
                      </td>
                      <td className="max-w-[240px] truncate px-2.5 py-2 text-text-secondary">
                        {c.draftReason?.trim() ||
                          c.calibrationNote?.trim() ||
                          'HR 已审阅本人附件原件并确认直推知遇'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold tracking-wide text-text-muted uppercase">
              <span>2. 检索并指定知遇业务面试官（严格绑定 OneID · 同名强区分）</span>
              <span className="font-normal text-status-warning normal-case">
                请核对部门、职位、工号与 OneID
              </span>
            </div>
            <div className="relative mb-1.5">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
              <input
                type="text"
                value={reviewerQuery}
                onChange={(e) => setReviewerQuery(e.target.value)}
                disabled={submitting}
                placeholder="输入姓名 / 部门 / 工号检索真实 OneID 面试官…"
                className="h-[30px] w-full rounded-md border border-border-default bg-bg-canvas pr-3 pl-8 text-[12px] text-text-primary outline-none focus:border-text-secondary"
              />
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
                    : '请输入面试官姓名（如“张伟”“陈帆”）发起 OneID 检索'}
                </div>
              ) : (
                reviewers.map((r) => {
                  const picked = selectedReviewerIds.has(r.userId)
                  return (
                    <div
                      key={r.userId}
                      onClick={() => !submitting && toggleReviewer(r.userId)}
                      className={`flex cursor-pointer items-center justify-between gap-2.5 border-b border-border-subtle px-2.5 py-2 last:border-b-0 ${
                        picked ? 'bg-bg-row-selected' : 'hover:bg-bg-hover'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={picked}
                          disabled={submitting}
                          onChange={() => toggleReviewer(r.userId)}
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
                })
              )}
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-border-default bg-bg-subtle px-4 py-2.5">
          <span className="min-w-0 flex-1 text-[11.5px] leading-snug text-text-muted">
            确认后将写入知遇平台并触发业务面试官筛选提醒（携带固定 Idempotency-Key 防重发）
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
              disabled={submitting || candidates.length === 0 || selectedReviewerIds.size === 0}
              onClick={() => void handleSubmit()}
              className="h-[28px] rounded-md bg-action-primary-bg px-3 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover"
            >
              {submitting ? '正在提交知遇…' : `确认推送至知遇（${candidates.length} 人）`}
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

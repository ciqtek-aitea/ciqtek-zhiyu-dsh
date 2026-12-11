import { useEffect, useState } from 'react'
import { CheckCircle2, LifeBuoy, X } from 'lucide-react'
import type { RecruitingApiClient } from '../types.js'

export const INCIDENT_QUICK_TAGS = [
  '卡顿或无响应',
  '登录/发不出消息',
  '其他异常'
] as const

export type IncidentQuickTag = (typeof INCIDENT_QUICK_TAGS)[number]

export interface IncidentReportModalProps {
  open: boolean
  onClose: () => void
  apiClient?: Pick<RecruitingApiClient, 'reportIncident'>
}

export function IncidentReportModal({
  open,
  onClose,
  apiClient
}: IncidentReportModalProps) {
  const [selectedTag, setSelectedTag] = useState<IncidentQuickTag>('卡顿或无响应')
  const [userNote, setUserNote] = useState('')
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [submittedMessage, setSubmittedMessage] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setSelectedTag('卡顿或无响应')
    setUserNote('')
    setIncludeDiagnostics(true)
    setSubmitting(false)
    setSubmittedMessage(null)
    setErrorMsg(null)
  }, [open])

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

  useEffect(() => {
    if (!open || !submittedMessage) return
    const timer = window.setTimeout(() => {
      onClose()
    }, 1_400)
    return () => window.clearTimeout(timer)
  }, [open, submittedMessage, onClose])

  if (!open) return null

  const handleSubmit = async () => {
    if (submitting || submittedMessage) return
    setSubmitting(true)
    setErrorMsg(null)
    try {
      const payload = {
        category: 'manual_feedback',
        tag: selectedTag,
        userNote: userNote.trim() || undefined,
        includeDiagnostics
      }
      let message = '已发送给技术支持排查，感谢反馈'
      if (apiClient?.reportIncident) {
        const res = await apiClient.reportIncident(payload)
        if (res?.message) message = res.message
      } else {
        const resp = await fetch('/api/recruiting/incidents/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        })
        const json = (await resp.json().catch(() => null)) as {
          ok?: boolean
          data?: { message?: string }
          message?: string
        } | null
        if (!resp.ok || json?.ok === false) {
          throw new Error('暂未能提交反馈，请稍后再试')
        }
        if (json?.data?.message || json?.message) {
          message = String(json.data?.message || json.message)
        }
      }
      setSubmittedMessage(message)
    } catch {
      setErrorMsg('提交遇到小插曲，请稍后再试或直接钉钉联系技术支持')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      data-e2e="incident-report-modal-scrim"
      className="fixed inset-0 z-50 flex items-center justify-center bg-bg-scrim p-4"
      onClick={() => !submitting && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="报障反馈"
        data-e2e="incident-report-modal"
        className="flex w-[420px] max-w-full flex-col overflow-hidden rounded-[10px] border border-border-strong bg-bg-elevated text-text-primary shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border-default px-4 py-3">
          <div className="flex items-center gap-2">
            <LifeBuoy className="h-4 w-4 text-accent-ai" />
            <strong className="text-[13.5px] font-semibold text-text-primary">报障反馈</strong>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex h-[24px] w-[24px] items-center justify-center rounded text-text-secondary hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-col gap-3 px-4 py-3.5">
          {submittedMessage ? (
            <div
              data-e2e="incident-report-success"
              className="flex items-center gap-2.5 rounded-lg border border-status-success-border bg-status-success-bg px-3.5 py-3 text-[12.5px] font-medium text-status-success"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{submittedMessage}</span>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="text-[11.5px] font-medium text-text-secondary">
                  遇到哪类问题？（点击速选）
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {INCIDENT_QUICK_TAGS.map((tag) => {
                    const active = selectedTag === tag
                    return (
                      <button
                        key={tag}
                        type="button"
                        data-e2e={`incident-tag-${tag}`}
                        aria-pressed={active}
                        disabled={submitting}
                        onClick={() => setSelectedTag(tag)}
                        className={`rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors ${
                          active
                            ? 'border-accent-ai-border bg-accent-ai-soft text-accent-ai'
                            : 'border-border-default bg-bg-canvas text-text-secondary hover:bg-bg-hover hover:text-text-primary'
                        }`}
                      >
                        {tag}
                      </button>
                    )
                  })}
                </div>
              </div>

              <label className="flex flex-col gap-1.5">
                <span className="text-[11.5px] font-medium text-text-secondary">补充说明</span>
                <textarea
                  rows={2}
                  maxLength={500}
                  value={userNote}
                  disabled={submitting}
                  onChange={(e) => setUserNote(e.target.value)}
                  placeholder="用大白话简单说下遇到什么问题（可不填，直接点提交）"
                  className="w-full resize-none rounded-md border border-border-default bg-bg-canvas px-2.5 py-2 text-[12px] leading-relaxed text-text-primary placeholder:text-text-muted outline-none focus:border-text-secondary"
                />
              </label>

              <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border-subtle bg-bg-subtle px-2.5 py-2 text-[11.5px] text-text-secondary select-none">
                <input
                  type="checkbox"
                  checked={includeDiagnostics}
                  disabled={submitting}
                  onChange={(e) => setIncludeDiagnostics(e.target.checked)}
                  className="mt-0.5 accent-accent-ai"
                />
                <span>附带脱敏运行诊断（仅错误码与状态，不含密码和简历）</span>
              </label>

              {errorMsg && (
                <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                  {errorMsg}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={onClose}
                  className="inline-flex h-[30px] items-center justify-center rounded-md border border-border-default bg-bg-canvas px-3 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-e2e="incident-report-submit"
                  disabled={submitting}
                  onClick={() => void handleSubmit()}
                  className="inline-flex h-[30px] items-center justify-center rounded-md bg-action-primary-bg px-3.5 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:opacity-60"
                >
                  {submitting ? '正在发送…' : '提交反馈'}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

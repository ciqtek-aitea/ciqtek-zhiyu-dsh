import { useEffect, useState } from 'react'
import { Bot, Check, GitCompare, ThumbsDown, ThumbsUp, UserCheck } from 'lucide-react'
import type {
  CandidateDecision,
  HumanCalibrationVerdict,
  JobPromptRecord,
  ReviewCandidate
} from '../../shared/types.js'
import {
  QUICK_CALIBRATION_REASONS,
  calibrationStatusLabel,
  resolveCalibrationNoteOrigin,
  type CalibrationMetrics
} from '../lib/calibration-utils.js'
import { isUnratedCandidate } from '../lib/review-utils.js'

export interface CalibrationTopStripProps {
  jobTitle: string | null
  activeRecord: JobPromptRecord | null
  metrics: CalibrationMetrics
  onOpenDiffStudio: () => void
  onOpenMasterPrompt: () => void
  onHandoffToBot: () => void
}

/**
 * Compact 1-line Calibration Studio KPI & action bar mounted right under the topbar.
 */
export function CalibrationTopStrip({
  jobTitle,
  activeRecord,
  metrics,
  onOpenDiffStudio,
  onOpenMasterPrompt,
  onHandoffToBot
}: CalibrationTopStripProps) {
  const status = activeRecord?.calibrationStatus ?? (activeRecord?.prompt?.trim() ? 'calibrating' : 'draft')
  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-bg-subtle/70 px-3.5 py-1.5 text-[11.5px]"
      data-testid="calibration-studio-strip"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-text-primary">JD 画像校准台</span>
        {jobTitle && (
          <button
            type="button"
            onClick={onOpenMasterPrompt}
            className="inline-flex items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 py-0.5 text-[11px] font-medium text-text-primary hover:border-accent-ai"
            title="查看或编辑该岗位的通用主 JD 画像与四平台检索词"
          >
            <span className="max-w-[180px] truncate">{jobTitle}</span>
            {activeRecord?.version ? (
              <span className="font-mono text-[10px] text-text-muted">v{activeRecord.version}</span>
            ) : null}
          </button>
        )}
        <span
          className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
            status === 'calibrated'
              ? 'bg-emerald-500/15 text-emerald-400'
              : status === 'calibrating'
                ? 'bg-amber-500/15 text-amber-400'
                : 'bg-bg-inset text-text-muted'
          }`}
        >
          {calibrationStatusLabel(status)}
        </span>
        <span className="tabular-nums text-text-muted">
          已校准 <strong className="text-text-primary">{metrics.calibratedCount}</strong>/{metrics.total}
          {metrics.agreementRate !== null && (
            <>
              {' · '}一致率{' '}
              <strong
                className={
                  metrics.agreementRate >= 80
                    ? 'text-emerald-400'
                    : metrics.agreementRate >= 60
                      ? 'text-amber-400'
                      : 'text-rose-400'
                }
              >
                {metrics.agreementRate}%
              </strong>
            </>
          )}
          {metrics.falsePositiveCount > 0 && (
            <>
              {' · '}误报 <strong className="text-rose-400">{metrics.falsePositiveCount}</strong>
            </>
          )}
          {metrics.falseNegativeCount > 0 && (
            <>
              {' · '}漏报 <strong className="text-amber-400">{metrics.falseNegativeCount}</strong>
            </>
          )}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="strip-open-diff-btn"
          onClick={onOpenDiffStudio}
          className="er-btn er-btn-sm er-btn-primary"
          title="基于本轮人工纠偏样本一键生成主画像修订版与 Diff 对比"
        >
          <GitCompare className="h-3.5 w-3.5" />
          <span>
            纠偏优化画像{metrics.calibratedCount > 0 ? ` (${metrics.calibratedCount})` : ''}
          </span>
        </button>
        <button
          type="button"
          data-testid="strip-handoff-bot-btn"
          onClick={onHandoffToBot}
          className="er-btn er-btn-sm er-btn-outline"
          title="将当前岗位标记为已定稿，并复制/发送常态寻聘口令给 @zp"
        >
          <Bot className="h-3.5 w-3.5 text-accent-ai" />
          <span>定稿移交 @zp</span>
        </button>
      </div>
    </div>
  )
}

export interface CandidateCalibrationBarProps {
  candidate: ReviewCandidate
  readOnly?: boolean
  mismatchCount?: number
  onOpenCalibrationDiff?: () => void
  onCalibrate: (patch: {
    decision?: CandidateDecision
    draftReason?: string
    aiDecision?: CandidateDecision
    humanVerdict?: HumanCalibrationVerdict
    calibrationNote?: string
    calibrationNoteSource?: 'hr_manual' | null
  }) => void
}

function getEditableManualNote(c: ReviewCandidate): string {
  return resolveCalibrationNoteOrigin(c) === 'hr_manual' ? (c.calibrationNote ?? '') : ''
}

/**
 * Fast inline calibration bar: HR marks AI judgment as 认同 AI / 不合适 (AI 误报) / 捞回 (AI 漏报) + 1-line note.
 */
export function CandidateCalibrationBar({
  candidate: c,
  readOnly = false,
  mismatchCount = 0,
  onOpenCalibrationDiff,
  onCalibrate
}: CandidateCalibrationBarProps) {
  const [note, setNote] = useState(() => getEditableManualNote(c))
  const [savedPulse, setSavedPulse] = useState(false)
  const [chipsOpen, setChipsOpen] = useState(false)

  useEffect(() => {
    setNote(getEditableManualNote(c))
    setSavedPulse(false)
    setChipsOpen(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.uid, c.calibrationNote, c.calibrationNoteSource, c.draftReason])

  if (readOnly) return null

  const unrated = isUnratedCandidate(c)
  const aiOrigin: CandidateDecision = unrated ? 'review' : (c.aiDecision ?? c.decision)
  const isAiRejected = !unrated && aiOrigin === 'reject'
  const currentVerdict: HumanCalibrationVerdict = c.humanVerdict ?? 'unreviewed'

  const applyVerdict = (
    verdict: Exclude<HumanCalibrationVerdict, 'unreviewed'>,
    customNote?: string,
    isExplicitManualInput?: boolean
  ) => {
    const nextNote = (customNote !== undefined ? customNote : note).trim()
    const nextDecision: CandidateDecision =
      verdict === 'false_positive'
        ? 'reject'
        : verdict === 'false_negative'
          ? 'recommend'
          : unrated
            ? 'recommend'
            : aiOrigin
    const noteSource: 'hr_manual' | null =
      nextNote.length > 0 && (isExplicitManualInput || resolveCalibrationNoteOrigin(c) === 'hr_manual')
        ? 'hr_manual'
        : null
    onCalibrate({
      aiDecision: aiOrigin,
      humanVerdict: verdict,
      decision: nextDecision,
      calibrationNote: nextNote,
      calibrationNoteSource: noteSource
    })
    setSavedPulse(true)
  }

  const handleSaveNote = () => {
    const clean = note.trim()
    const verdict: HumanCalibrationVerdict =
      currentVerdict === 'unreviewed' && clean ? 'false_positive' : currentVerdict
    const currentEditable = getEditableManualNote(c).trim()
    if (clean === currentEditable && verdict === currentVerdict) {
      return
    }
    onCalibrate({
      aiDecision: aiOrigin,
      humanVerdict: verdict,
      calibrationNote: clean,
      calibrationNoteSource: clean.length > 0 ? 'hr_manual' : null
    })
    setSavedPulse(true)
  }

  const handleQuickReason = (reason: string) => {
    const next = note.trim().includes(reason)
      ? note.trim()
      : note.trim()
        ? `${note.trim()}；${reason}`
        : reason
    setNote(next)
    const targetVerdict: Exclude<HumanCalibrationVerdict, 'unreviewed'> =
      currentVerdict !== 'unreviewed'
        ? currentVerdict
        : reason.includes('误杀') || reason.includes('匹配度高')
          ? 'false_negative'
          : 'false_positive'
    applyVerdict(targetVerdict, next, true)
  }

  return (
    <div
      className="er-cal-footer shrink-0 px-4 py-1.5"
      data-testid="candidate-calibration-bar"
    >
      {chipsOpen && (
        <div className="mb-1.5 flex flex-wrap items-center gap-1">
          {QUICK_CALIBRATION_REASONS.map((reason) => (
            <button
              key={reason}
              type="button"
              onClick={() => handleQuickReason(reason)}
              className="rounded-full border border-border-subtle bg-bg-canvas px-2 py-0.5 text-[10.5px] text-text-muted transition-colors hover:border-accent-ai-border hover:text-text-primary"
            >
              + {reason}
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <div className="inline-flex shrink-0 items-center gap-1" role="group" aria-label="AI 判定校准">
          <button
            type="button"
            data-testid="verdict-aligned-btn"
            onClick={() => applyVerdict('aligned')}
            title={
              unrated
                ? '标记该候选人合适'
                : isAiRejected
                  ? '认同 AI 的淘汰判断'
                  : '认同 AI 当前筛选判断'
            }
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-medium transition-colors ${
              currentVerdict === 'aligned'
                ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-400'
                : 'border-border-default bg-bg-canvas text-text-secondary hover:border-emerald-500/40'
            }`}
          >
            <ThumbsUp className="h-3 w-3" />
            <span>{unrated ? '合适' : isAiRejected ? '认同淘汰' : '认同 AI'}</span>
          </button>
          <button
            type="button"
            data-testid="verdict-fp-btn"
            onClick={() => applyVerdict('false_positive')}
            title={
              unrated
                ? '标记该候选人不合适'
                : '标记为不合适（AI 误报，记入画像纠偏样本）'
            }
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-medium transition-colors ${
              currentVerdict === 'false_positive'
                ? 'border-rose-500/50 bg-rose-500/15 text-rose-400'
                : 'border-border-default bg-bg-canvas text-text-secondary hover:border-rose-500/40'
            }`}
          >
            <ThumbsDown className="h-3 w-3" />
            <span>不合适</span>
          </button>
          {!unrated && (
            <button
              type="button"
              data-testid="verdict-fn-btn"
              onClick={() => applyVerdict('false_negative')}
              title="标记为捞回（AI 漏报，记入画像纠偏样本）"
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-medium transition-colors ${
                currentVerdict === 'false_negative'
                  ? 'border-amber-500/50 bg-amber-500/15 text-amber-400'
                  : 'border-border-default bg-bg-canvas text-text-secondary hover:border-amber-500/40'
              }`}
            >
              <UserCheck className="h-3 w-3" />
              <span>捞回</span>
            </button>
          )}
        </div>

        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <input
            type="text"
            value={note}
            onChange={(e) => {
              setNote(e.target.value)
              setSavedPulse(false)
            }}
            onBlur={handleSaveNote}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                handleSaveNote()
              }
            }}
            placeholder="补充一句话不合适/捞回理由（回车保存，反哺优化画像）…"
            aria-label="一句话纠偏理由"
            className="min-w-0 flex-1 rounded-md border border-border-default bg-bg-canvas px-2.5 py-1 text-[11.5px] text-text-primary focus:border-accent-ai focus:outline-none"
          />
          <button
            type="button"
            onClick={() => setChipsOpen((v) => !v)}
            className={`shrink-0 rounded-md border px-2 py-1 text-[11px] transition-colors ${
              chipsOpen
                ? 'border-accent-ai-border bg-accent-ai-soft text-accent-ai'
                : 'border-border-subtle bg-transparent text-text-muted hover:text-text-primary'
            }`}
            title="展开或收起常用纠偏快捷理由"
          >
            常用理由
          </button>
          {onOpenCalibrationDiff &&
            (mismatchCount > 0 ||
              currentVerdict === 'false_positive' ||
              currentVerdict === 'false_negative') && (
              <button
                type="button"
                data-testid="cal-bar-optimize-btn"
                onClick={onOpenCalibrationDiff}
                className="er-cal-optimize-link shrink-0"
                title="立即把已标记的不合适/捞回样本同步进岗位主画像 Diff 优化"
              >
                <GitCompare className="h-3 w-3" />
                <span>去优化画像 ({Math.max(1, mismatchCount)}) →</span>
              </button>
            )}
          {savedPulse && (
            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-emerald-400">
              <Check className="h-3 w-3" />
              <span>已记</span>
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

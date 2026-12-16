import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  Lock,
  PhoneCall,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  UserCheck,
  X
} from 'lucide-react'
import type {
  BeisenPhoneActiveCallRef,
  BeisenPhoneApplicantPreflightItem,
  BeisenPhoneCallActionResponse,
  BeisenPhonePreflightSlotOption,
  BeisenPhoneScenarioType,
  BeisenPhoneTemplateOption,
  BeisenPhoneTimeSlotDto,
  BeisenScreenerCandidate
} from '../../shared/types.js'
import type { RecruitingApiClient } from '../types.js'

const BARE_CN_MOBILE_RE = /^1[3-9]\d{9}$/
const MAX_RESERVABLE_SLOTS = 15

export function isBareCnMobileInput(raw: string): boolean {
  const compact = raw.trim().replace(/[\s-]/g, '')
  return BARE_CN_MOBILE_RE.test(compact)
}

export function formatCountdownMmSs(remainingMs: number): string {
  const clampedSec = Math.max(0, Math.ceil(remainingMs / 1_000))
  const min = Math.floor(clampedSec / 60)
  const sec = clampedSec % 60
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

export function generateStableOperationId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  return `ui_op_${rand}`
}

function shortApplyId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id
}

function slotKey(slot: BeisenPhoneTimeSlotDto): string {
  return `${slot.startTime}__${slot.endTime}`
}

export interface BeisenAiPhoneDrawerProps {
  open: boolean
  apiClient: RecruitingApiClient
  withinCallingWindow: boolean
  currentAsiaShanghaiTime?: string | null
  beisenOnline: boolean
  onClose: () => void
  onCallInitiated: (result: BeisenPhoneCallActionResponse) => void
  onJumpToExistingCall: (existing: { id: string; operationId?: string | null; taskId?: string | null }) => void
  /** Optional test/SSR initial state injection */
  initialStep?: 1 | 2
  initialPreview?: BeisenPhoneCallActionResponse | null
  initialMavensPrompt?: BeisenPhoneCallActionResponse | null
  initialApplicant?: BeisenPhoneApplicantPreflightItem | null
}

interface HttpErrorLike extends Error {
  code?: string
  status?: number
  remediation?: string | null
  details?: Record<string, unknown>
}

interface MavensQuestionItem {
  readonly header?: string
  readonly question: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
}

function parseMavensQuestions(raw: unknown): MavensQuestionItem[] {
  if (!Array.isArray(raw)) return []
  const out: MavensQuestionItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const question = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!question) continue
    const header = typeof rec.header === 'string' ? rec.header.trim() : undefined
    const rawOpts = Array.isArray(rec.options) ? rec.options : []
    const options = rawOpts
      .map((opt) => {
        if (typeof opt === 'string') return { label: opt }
        if (opt && typeof opt === 'object') {
          const o = opt as Record<string, unknown>
          const label = typeof o.label === 'string' ? o.label : typeof o.value === 'string' ? o.value : ''
          return label ? { label, description: typeof o.description === 'string' ? o.description : undefined } : null
        }
        return null
      })
      .filter((o): o is { label: string; description?: string } => o !== null)
    out.push({ header, question, options })
  }
  return out
}

function extractExistingCallFromError(err: unknown): BeisenPhoneActiveCallRef | null {
  const e = err as HttpErrorLike | null | undefined
  if (!e?.details || typeof e.details !== 'object') return null
  const existing = e.details.existingCall as Partial<BeisenPhoneActiveCallRef> | undefined
  if (existing && typeof existing.id === 'string') {
    return {
      id: existing.id,
      operationId: typeof existing.operationId === 'string' ? existing.operationId : existing.id,
      taskId: typeof existing.taskId === 'string' ? existing.taskId : null,
      asyncTaskId: typeof existing.asyncTaskId === 'string' ? existing.asyncTaskId : null,
      status: typeof existing.status === 'string' ? existing.status : 'initiated',
      calledAt: typeof existing.calledAt === 'string' ? existing.calledAt : ''
    }
  }
  const opId =
    typeof e.details.existingOperationId === 'string' ? e.details.existingOperationId : null
  const taskId = typeof e.details.existingTaskId === 'string' ? e.details.existingTaskId : null
  if (opId || taskId) {
    return {
      id: opId || (taskId ? `mavens:${taskId}` : ''),
      operationId: opId || '',
      taskId,
      asyncTaskId:
        typeof e.details.existingAsyncTaskId === 'string' ? e.details.existingAsyncTaskId : null,
      status: typeof e.details.existingStatus === 'string' ? e.details.existingStatus : 'initiated',
      calledAt: ''
    }
  }
  return null
}

export function BeisenAiPhoneDrawer({
  open,
  apiClient,
  withinCallingWindow,
  currentAsiaShanghaiTime,
  beisenOnline,
  onClose,
  onCallInitiated,
  onJumpToExistingCall,
  initialStep = 1,
  initialPreview = null,
  initialMavensPrompt = null,
  initialApplicant = null
}: BeisenAiPhoneDrawerProps) {
  const [step, setStep] = useState<1 | 2>(initialStep)
  const [scenario, setScenario] = useState<BeisenPhoneScenarioType>('self_reservation_call')

  // Applicant preflight
  const [applicantQuery, setApplicantQuery] = useState('')
  const [applicantSearching, setApplicantSearching] = useState(false)
  const [applicantResults, setApplicantResults] = useState<BeisenPhoneApplicantPreflightItem[]>([])
  const [applicantSourceNote, setApplicantSourceNote] = useState<string | null>(null)
  const [applicantError, setApplicantError] = useState<string | null>(null)
  const [selectedApplicant, setSelectedApplicant] =
    useState<BeisenPhoneApplicantPreflightItem | null>(initialApplicant)

  // Self-reservation preflight (interviewer + slots + way + duration)
  const [interviewerQuery, setInterviewerQuery] = useState('')
  const [interviewerSearching, setInterviewerSearching] = useState(false)
  const [interviewerResults, setInterviewerResults] = useState<BeisenScreenerCandidate[]>([])
  const [interviewerAmbiguous, setInterviewerAmbiguous] = useState(false)
  const [interviewerError, setInterviewerError] = useState<string | null>(null)
  const [selectedInterviewer, setSelectedInterviewer] = useState<BeisenScreenerCandidate | null>(
    null
  )
  const [interviewWayId, setInterviewWayId] = useState<number>(3) // 3=视频面试, 1=现场面试, 2=电话面试
  const [durationMinutes, setDurationMinutes] = useState<number>(60)

  const [slotsLoading, setSlotsLoading] = useState(false)
  const [slotOptions, setSlotOptions] = useState<BeisenPhonePreflightSlotOption[]>([])
  const [slotSource, setSlotSource] = useState<
    'beisen_calendar' | 'workday_template_fallback' | null
  >(null)
  const [slotFallbackNotice, setSlotFallbackNotice] = useState<string | null>(null)
  const [selectedSlots, setSelectedSlots] = useState<BeisenPhoneTimeSlotDto[]>([])
  const [customDate, setCustomDate] = useState('')
  const [customStart, setCustomStart] = useState('14:00')
  const [customEnd, setCustomEnd] = useState('15:00')
  const [customSlotError, setCustomSlotError] = useState<string | null>(null)

  // Intention-call preflight (templates)
  const [templatesLoading, setTemplatesLoading] = useState(false)
  const [templates, setTemplates] = useState<BeisenPhoneTemplateOption[]>([])
  const [templatesSource, setTemplatesSource] = useState<string | null>(null)
  const [templatesEmptyReason, setTemplatesEmptyReason] = useState<string | null>(null)
  const [templatesError, setTemplatesError] = useState<string | null>(null)
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>('')

  // Step 2: preview / execute / Mavens passthrough
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewResult, setPreviewResult] = useState<BeisenPhoneCallActionResponse | null>(
    initialPreview
  )
  const [operationId, setOperationId] = useState<string>(
    () => initialPreview?.suggestedOperationId || generateStableOperationId()
  )
  const [remainingMs, setRemainingMs] = useState<number>(() => {
    if (!initialPreview?.confirmExpiresAt) return 5 * 60 * 1_000
    return Math.max(0, Date.parse(initialPreview.confirmExpiresAt) - Date.now())
  })
  const [executing, setExecuting] = useState(false)
  const [mavensPrompt, setMavensPrompt] = useState<BeisenPhoneCallActionResponse | null>(
    initialMavensPrompt
  )
  const [mavensSelectedAnswers, setMavensSelectedAnswers] = useState<Record<string, string>>({})
  const [mavensReplyText, setMavensReplyText] = useState('')
  const [rawPreviewExpanded, setRawPreviewExpanded] = useState(false)
  const [stepError, setStepError] = useState<string | null>(null)
  const [conflictExistingCall, setConflictExistingCall] =
    useState<BeisenPhoneActiveCallRef | null>(null)
  const [outcomeUnknownResult, setOutcomeUnknownResult] =
    useState<BeisenPhoneCallActionResponse | null>(null)

  const executeInFlightRef = useRef(false)
  const barePhoneBlocked = useMemo(
    () => isBareCnMobileInput(applicantQuery),
    [applicantQuery]
  )

  // Reset form smoothly when closed and reopened
  useEffect(() => {
    if (!open) return
    if (initialStep === 1 && !initialPreview && !initialMavensPrompt) {
      setStep(1)
      setPreviewResult(null)
      setMavensPrompt(null)
      setRawPreviewExpanded(false)
      setStepError(null)
      setConflictExistingCall(null)
      setOutcomeUnknownResult(null)
    }
  }, [open, initialStep, initialPreview, initialMavensPrompt])

  // Debounced applicant search (read-only)
  useEffect(() => {
    if (!open) return
    const q = applicantQuery.trim()
    if (!q) {
      setApplicantResults([])
      setApplicantError(null)
      setApplicantSourceNote(null)
      return
    }
    if (barePhoneBlocked) {
      setApplicantResults([])
      setApplicantError(null)
      return
    }
    if (!apiClient.searchBeisenPhoneApplicants) return

    let cancelled = false
    const timer = setTimeout(() => {
      setApplicantSearching(true)
      setApplicantError(null)
      void apiClient
        .searchBeisenPhoneApplicants?.(q, 12)
        .then((res) => {
          if (cancelled) return
          setApplicantResults(res.items)
          setApplicantSourceNote(res.partialFieldNote)
        })
        .catch((err) => {
          if (cancelled) return
          setApplicantError((err as Error)?.message || '检索北森在档申请单失败')
          setApplicantResults([])
        })
        .finally(() => {
          if (!cancelled) setApplicantSearching(false)
        })
    }, 280)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, applicantQuery, barePhoneBlocked, apiClient])

  // Debounced interviewer search (read-only)
  useEffect(() => {
    if (!open || scenario !== 'self_reservation_call') return
    const q = interviewerQuery.trim()
    if (q.length < 2) {
      setInterviewerResults([])
      setInterviewerAmbiguous(false)
      setInterviewerError(null)
      return
    }
    if (!apiClient.searchBeisenPhoneInterviewers) return

    let cancelled = false
    const timer = setTimeout(() => {
      setInterviewerSearching(true)
      setInterviewerError(null)
      void apiClient
        .searchBeisenPhoneInterviewers?.(q)
        .then((res) => {
          if (cancelled) return
          setInterviewerResults(res.candidates)
          setInterviewerAmbiguous(res.ambiguous)
          if (res.uniqueInterviewer && !selectedInterviewer) {
            setSelectedInterviewer(res.uniqueInterviewer)
          }
        })
        .catch((err) => {
          if (cancelled) return
          setInterviewerError((err as Error)?.message || '检索面试官失败')
          setInterviewerResults([])
        })
        .finally(() => {
          if (!cancelled) setInterviewerSearching(false)
        })
    }, 300)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, scenario, interviewerQuery, apiClient, selectedInterviewer])

  // Auto-load future reservable slots when interviewer or duration changes
  useEffect(() => {
    if (!open || scenario !== 'self_reservation_call' || !selectedInterviewer) return
    if (!apiClient.listBeisenPhoneSlots) return

    let cancelled = false
    setSlotsLoading(true)
    void apiClient
      .listBeisenPhoneSlots({
        interviewerUserId: selectedInterviewer.userId,
        durationMinutes,
        daysAhead: 7
      })
      .then((res) => {
        if (cancelled) return
        setSlotOptions(res.slots)
        setSlotSource(res.source)
        setSlotFallbackNotice(res.fallbackNotice)
        // Auto-pick first 2 free slots if nothing selected yet
        const firstTwo = res.slots
          .slice(0, 2)
          .map((s) => ({ startTime: s.startTime, endTime: s.endTime }))
        setSelectedSlots((prev) => (prev.length > 0 ? prev : firstTwo))
      })
      .catch(() => {
        if (cancelled) return
        setSlotOptions([])
        setSlotSource('workday_template_fallback')
        setSlotFallbackNotice('获取面试官未来时段失败，可手动添加自定义未来时段（最多 15 个）。')
      })
      .finally(() => {
        if (!cancelled) setSlotsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [open, scenario, selectedInterviewer, durationMinutes, apiClient])

  // Load tenant intention templates when switching to intention_call
  const loadTemplates = useCallback(
    async (refresh = false) => {
      if (!apiClient.listBeisenPhoneTemplates) return
      setTemplatesLoading(true)
      setTemplatesError(null)
      try {
        const res = await apiClient.listBeisenPhoneTemplates({ refresh })
        setTemplates(res.templates)
        setTemplatesSource(res.source)
        setTemplatesEmptyReason(res.emptyReason)
        if (res.templates.length > 0) {
          setSelectedTemplateId((prev) =>
            prev && res.templates.some((t) => t.templateId === prev)
              ? prev
              : res.templates[0].templateId
          )
        }
      } catch (err) {
        setTemplatesError((err as Error)?.message || '读取外呼模板失败')
      } finally {
        setTemplatesLoading(false)
      }
    },
    [apiClient]
  )

  useEffect(() => {
    if (!open || scenario !== 'intention_call') return
    if (templates.length > 0 || templatesLoading) return
    void loadTemplates(false)
  }, [open, scenario, templates.length, templatesLoading, loadTemplates])

  // Live 5-minute confirmToken countdown ticker in Step 2
  useEffect(() => {
    if (!open || step !== 2 || !previewResult?.confirmExpiresAt) return
    const expiresMs = Date.parse(previewResult.confirmExpiresAt)
    if (!Number.isFinite(expiresMs)) return
    const update = () => {
      setRemainingMs(Math.max(0, expiresMs - Date.now()))
    }
    update()
    const timer = setInterval(update, 1_000)
    return () => clearInterval(timer)
  }, [open, step, previewResult?.confirmExpiresAt])

  const toggleSlot = (slot: BeisenPhoneTimeSlotDto) => {
    const key = slotKey(slot)
    setSelectedSlots((prev) => {
      const exists = prev.some((s) => slotKey(s) === key)
      if (exists) {
        return prev.filter((s) => slotKey(s) !== key)
      }
      if (prev.length >= MAX_RESERVABLE_SLOTS) return prev
      return [...prev, { startTime: slot.startTime, endTime: slot.endTime }]
    })
  }

  const handleAddCustomSlot = () => {
    setCustomSlotError(null)
    if (!customDate.trim() || !customStart.trim() || !customEnd.trim()) {
      setCustomSlotError('请填写完整日期与起止时间')
      return
    }
    if (selectedSlots.length >= MAX_RESERVABLE_SLOTS) {
      setCustomSlotError(`单次最多选择 ${MAX_RESERVABLE_SLOTS} 个可选时段`)
      return
    }
    const startTime = `${customDate.trim()} ${customStart.trim()}`
    const endTime = `${customDate.trim()} ${customEnd.trim()}`
    const startMs = Date.parse(`${customDate.trim()}T${customStart.trim()}:00+08:00`)
    const endMs = Date.parse(`${customDate.trim()}T${customEnd.trim()}:00+08:00`)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      setCustomSlotError('结束时间必须晚于开始时间')
      return
    }
    if (startMs <= Date.now()) {
      setCustomSlotError('仅允许添加未来面试时段')
      return
    }
    const nextSlot = { startTime, endTime }
    if (!selectedSlots.some((s) => slotKey(s) === slotKey(nextSlot))) {
      setSelectedSlots((prev) => [...prev, nextSlot])
    }
  }

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.templateId === selectedTemplateId) ?? null,
    [templates, selectedTemplateId]
  )

  const canGeneratePreview = useMemo(() => {
    if (!withinCallingWindow || !beisenOnline) return false
    if (!selectedApplicant || selectedApplicant.activeCall) return false
    if (scenario === 'self_reservation_call') {
      return Boolean(selectedInterviewer) && selectedSlots.length >= 1 && selectedSlots.length <= MAX_RESERVABLE_SLOTS
    }
    return Boolean(selectedTemplate)
  }, [
    withinCallingWindow,
    beisenOnline,
    selectedApplicant,
    scenario,
    selectedInterviewer,
    selectedSlots.length,
    selectedTemplate
  ])

  const buildCallPayload = useCallback((): Record<string, unknown> => {
    const base: Record<string, unknown> = {
      scenario,
      applyId: selectedApplicant?.applyId,
      candidateName: selectedApplicant?.candidateName,
      phoneMasked: selectedApplicant?.phoneMasked ?? undefined,
      jobId: selectedApplicant?.jobId ?? undefined,
      jobTitle: selectedApplicant?.jobTitle ?? undefined
    }
    if (scenario === 'self_reservation_call') {
      return {
        ...base,
        interviewerUserId: selectedInterviewer?.userId,
        interviewerName: selectedInterviewer?.name,
        interviewWayId,
        durationMinutes,
        reservableTimes: selectedSlots
      }
    }
    return {
      ...base,
      templateId: selectedTemplate?.templateId,
      templateName: selectedTemplate?.templateName
    }
  }, [
    scenario,
    selectedApplicant,
    selectedInterviewer,
    interviewWayId,
    durationMinutes,
    selectedSlots,
    selectedTemplate
  ])

  const handleGeneratePreview = async () => {
    if (!apiClient.previewBeisenPhoneCall || !canGeneratePreview || previewLoading) return
    setPreviewLoading(true)
    setStepError(null)
    setConflictExistingCall(null)
    setOutcomeUnknownResult(null)
    setMavensPrompt(null)
    try {
      const res = await apiClient.previewBeisenPhoneCall(buildCallPayload())
      setPreviewResult(res)
      setOperationId(res.suggestedOperationId || generateStableOperationId())
      if (res.confirmExpiresAt) {
        setRemainingMs(Math.max(0, Date.parse(res.confirmExpiresAt) - Date.now()))
      } else {
        setRemainingMs(5 * 60 * 1_000)
      }
      setStep(2)
    } catch (err) {
      const e = err as HttpErrorLike
      setStepError(e.message || '生成确认卡失败')
      const existing = extractExistingCallFromError(err)
      if (existing) setConflictExistingCall(existing)
    } finally {
      setPreviewLoading(false)
    }
  }

  const handleExecuteCall = async () => {
    if (
      !apiClient.executeBeisenPhoneCall ||
      !previewResult?.confirmToken ||
      remainingMs <= 0 ||
      executeInFlightRef.current
    ) {
      return
    }
    executeInFlightRef.current = true
    setExecuting(true)
    setStepError(null)
    setConflictExistingCall(null)
    setOutcomeUnknownResult(null)
    try {
      const res = await apiClient.executeBeisenPhoneCall({
        ...buildCallPayload(),
        operationId,
        confirmToken: previewResult.confirmToken,
        confirmedByUser: true
      })
      if (res.status === 'needs_confirmation') {
        setMavensPrompt(res)
        setMavensSelectedAnswers({})
        setMavensReplyText('')
        return
      }
      if (res.status === 'outcome_unknown') {
        setOutcomeUnknownResult(res)
        return
      }
      if (res.status === 'initiated') {
        onCallInitiated(res)
        onClose()
        return
      }
      setStepError(res.blockedReason || res.assistantMessage || `外呼未发起（状态：${res.status}）`)
    } catch (err) {
      const e = err as HttpErrorLike
      setStepError(e.message || '发起 AI 外呼失败')
      const existing = extractExistingCallFromError(err)
      if (existing) setConflictExistingCall(existing)
    } finally {
      executeInFlightRef.current = false
      setExecuting(false)
    }
  }

  const handleContinueMavens = async () => {
    if (!apiClient.continueBeisenPhoneCall || !mavensPrompt?.continueToken || executeInFlightRef.current) {
      return
    }
    executeInFlightRef.current = true
    setExecuting(true)
    setStepError(null)
    try {
      const parsedQuestions = parseMavensQuestions(mavensPrompt.questions)
      const isStructured = mavensPrompt.confirmationMode === 'ask_user_question' && parsedQuestions.length > 0
      const answers = isStructured
        ? parsedQuestions
            .map((q) => ({
              question: q.question,
              answer: mavensSelectedAnswers[q.question] ?? ''
            }))
            .filter((a) => a.answer.trim().length > 0)
        : undefined
      const continueOpId = `${operationId}_c1`
      const res = await apiClient.continueBeisenPhoneCall({
        operationId: continueOpId,
        taskId: mavensPrompt.taskId ?? undefined,
        conversationId: mavensPrompt.conversationId ?? undefined,
        continueToken: mavensPrompt.continueToken,
        confirmedByUser: true,
        ...(isStructured && answers?.length ? { answers } : {}),
        ...(!isStructured ? { replyText: mavensReplyText.trim() || '确认，继续发起本次外呼' } : {})
      })
      if (res.status === 'needs_confirmation') {
        setMavensPrompt(res)
        setMavensSelectedAnswers({})
        setMavensReplyText('')
        return
      }
      if (res.status === 'outcome_unknown') {
        setOutcomeUnknownResult(res)
        return
      }
      if (res.status === 'initiated') {
        onCallInitiated(res)
        onClose()
        return
      }
      setStepError(res.blockedReason || res.assistantMessage || `继续外呼返回状态：${res.status}`)
    } catch (err) {
      setStepError((err as Error)?.message || '提交二次确认失败')
    } finally {
      executeInFlightRef.current = false
      setExecuting(false)
    }
  }

  const handleCancelMavens = async () => {
    if (!mavensPrompt || executeInFlightRef.current) return
    executeInFlightRef.current = true
    setExecuting(true)
    setStepError(null)
    try {
      await apiClient.cancelBeisenPhoneCall?.({
        taskId: mavensPrompt.taskId ?? undefined,
        conversationId: mavensPrompt.conversationId ?? undefined,
        continueToken: mavensPrompt.continueToken ?? undefined
      })
      setMavensPrompt(null)
      onClose()
    } catch (err) {
      setStepError((err as Error)?.message || '取消北森外呼会话失败')
    } finally {
      executeInFlightRef.current = false
      setExecuting(false)
    }
  }

  const mavensQuestions = useMemo(
    () => parseMavensQuestions(mavensPrompt?.questions),
    [mavensPrompt?.questions]
  )

  if (!open) return null

  const tokenExpired = step === 2 && remainingMs <= 0
  const tokenExpiringSoon = step === 2 && remainingMs > 0 && remainingMs <= 60_000
  const isStructuredMavens =
    mavensPrompt?.confirmationMode === 'ask_user_question' && mavensQuestions.length > 0

  return (
    <div
      data-testid="beisen-phone-drawer-backdrop"
      className="fixed inset-0 z-50 flex justify-end bg-bg-scrim"
      onClick={(e) => {
        if (e.target === e.currentTarget && !executing) onClose()
      }}
    >
      <div
        data-testid="beisen-phone-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="发起北森 AI 外呼"
        className="flex h-full w-[480px] max-w-full flex-col border-l border-border-default bg-bg-canvas shadow-2xl"
      >
        {/* Drawer Header */}
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border-default px-4">
          <div className="flex items-center gap-2">
            <PhoneCall className="h-4 w-4 text-accent-ai" />
            <span className="text-[14px] font-semibold text-text-primary">发起北森 AI 外呼</span>
            <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[11px] font-medium text-text-secondary tabular-nums">
              Step {step} / 2
            </span>
          </div>
          <button
            type="button"
            data-testid="beisen-phone-drawer-close-btn"
            disabled={executing}
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
            aria-label="关闭抽屉"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Fixed Redline Banner */}
        <div
          data-testid="beisen-phone-drawer-redline"
          className="flex shrink-0 items-center gap-2 border-b border-border-subtle bg-bg-subtle px-4 py-2 text-[11.5px] text-text-secondary"
        >
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-status-success" />
          <span>单次严格 1 人 · 仅限北森在档 applyId · 禁止裸手机号与批量拨打</span>
        </div>

        {/* Calling Window Lock Banner */}
        {!withinCallingWindow && (
          <div
            data-testid="beisen-phone-drawer-window-lock"
            className="flex shrink-0 items-center gap-2 border-b border-status-warning-border bg-status-warning-bg px-4 py-2 text-[11.5px] text-status-warning"
          >
            <Lock className="h-3.5 w-3.5 shrink-0" />
            <span>
              当前为非外呼合规时段（仅 09:00–21:00 允许拨出
              {currentAsiaShanghaiTime ? `，当前 ${currentAsiaShanghaiTime}` : ''}），已锁定发起。
            </span>
          </div>
        )}

        {/* Drawer Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {step === 1 ? (
            <div data-testid="beisen-phone-drawer-step1" className="space-y-4">
              {/* 1. Scenario Toggle */}
              <div>
                <div className="mb-1.5 text-[11.5px] font-medium text-text-secondary">外呼场景</div>
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-bg-inset p-1">
                  <button
                    type="button"
                    data-testid="beisen-phone-scenario-self"
                    onClick={() => setScenario('self_reservation_call')}
                    className={`rounded-md px-3 py-1.5 text-[12px] font-medium transition ${
                      scenario === 'self_reservation_call'
                        ? 'bg-bg-elevated text-text-primary shadow-xs'
                        : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    自助约面外呼
                  </button>
                  <button
                    type="button"
                    data-testid="beisen-phone-scenario-intention"
                    onClick={() => setScenario('intention_call')}
                    className={`rounded-md px-3 py-1.5 text-[12px] font-medium transition ${
                      scenario === 'intention_call'
                        ? 'bg-bg-elevated text-text-primary shadow-xs'
                        : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    人才激活意向外呼
                  </button>
                </div>
              </div>

              {/* 2. Beisen Applicant Search (applyId lock, bare-phone hard block) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-medium text-text-secondary">
                    检索北森在档候选人（锁定唯一 applyId）
                  </span>
                  <span className="rounded bg-status-success-bg px-1.5 py-0.5 text-[10.5px] font-medium text-status-success">
                    0 写入只读预检
                  </span>
                </div>
                <div className="relative">
                  <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-text-muted" />
                  <input
                    type="text"
                    data-testid="beisen-phone-applicant-search"
                    value={applicantQuery}
                    onChange={(e) => setApplicantQuery(e.target.value)}
                    placeholder="输入候选人姓名、职位或北森应聘者编号（严禁输入 11 位裸手机号）"
                    className="w-full rounded-md border border-border-default bg-bg-inset py-1.5 pr-8 pl-8 text-[12.5px] text-text-primary placeholder:text-text-muted focus:border-accent-ai focus:outline-none"
                  />
                  {applicantSearching && (
                    <Loader2 className="absolute top-2.5 right-2.5 h-3.5 w-3.5 animate-spin text-text-muted" />
                  )}
                </div>

                {/* Instant Bare-Phone Redline Block */}
                {barePhoneBlocked && (
                  <div
                    data-testid="beisen-phone-bare-phone-alert"
                    className="flex items-start gap-2 rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger"
                  >
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <div className="font-semibold">已拦截裸手机号输入</div>
                      <div className="mt-0.5 opacity-95">
                        北森 AI 外呼禁止直接输入或拨打裸手机号，请改用候选人姓名、职位或应聘者编号检索北森在档申请单。
                      </div>
                    </div>
                  </div>
                )}

                {applicantError && (
                  <div className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger">
                    {applicantError}
                  </div>
                )}

                {applicantSourceNote && !applicantError && (
                  <div className="text-[11px] text-text-muted">{applicantSourceNote}</div>
                )}

                {/* Selected Applicant Pill */}
                {selectedApplicant && (
                  <div
                    data-testid="beisen-phone-selected-applicant"
                    className="rounded-lg border border-accent-ai-border bg-accent-ai-soft p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-[13px] font-semibold text-text-primary">
                            {selectedApplicant.candidateName}
                          </span>
                          {selectedApplicant.phoneMasked && (
                            <span className="font-mono text-[11px] text-text-muted tabular-nums">
                              {selectedApplicant.phoneMasked}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 truncate text-[11.5px] text-text-secondary">
                          {selectedApplicant.jobTitle || '北森在档申请'} · applyId{' '}
                          <span className="font-mono">{shortApplyId(selectedApplicant.applyId)}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedApplicant(null)}
                        className="shrink-0 text-[11px] text-text-secondary hover:text-text-primary"
                      >
                        重选
                      </button>
                    </div>
                    {selectedApplicant.activeCall && (
                      <div
                        data-testid="beisen-phone-active-call-block"
                        className="mt-2 flex items-center justify-between gap-2 rounded-md border border-status-warning-border bg-status-warning-bg px-2.5 py-1.5 text-[11.5px] text-status-warning"
                      >
                        <span>
                          该候选人已有进行中/待核实外呼，已锁定防重拨。
                        </span>
                        <button
                          type="button"
                          data-testid="beisen-phone-jump-active-call"
                          onClick={() => {
                            if (selectedApplicant.activeCall) {
                              onJumpToExistingCall(selectedApplicant.activeCall)
                              onClose()
                            }
                          }}
                          className="shrink-0 font-semibold underline"
                        >
                          查看原任务
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Applicant Search Results */}
                {!selectedApplicant && applicantResults.length > 0 && (
                  <div className="max-h-[176px] divide-y divide-border-subtle overflow-y-auto rounded-lg border border-border-default bg-bg-elevated">
                    {applicantResults.map((cand) => (
                      <div
                        key={cand.applyId}
                        className="flex items-center justify-between gap-2 px-3 py-2 text-[12px] hover:bg-bg-hover"
                      >
                        <button
                          type="button"
                          onClick={() => setSelectedApplicant(cand)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-text-primary">
                              {cand.candidateName}
                            </span>
                            {cand.phoneMasked && (
                              <span className="font-mono text-[11px] text-text-muted tabular-nums">
                                {cand.phoneMasked}
                              </span>
                            )}
                            {cand.activeCall && (
                              <span className="rounded bg-status-warning-bg px-1.5 py-0.5 text-[10px] font-medium text-status-warning">
                                已有活跃外呼
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-text-secondary">
                            {cand.jobTitle || '未标注职位'}
                            {cand.stageName ? ` · ${cand.stageName}` : ''} ·{' '}
                            <span className="font-mono">{shortApplyId(cand.applyId)}</span>
                          </div>
                        </button>
                        {cand.activeCall ? (
                          <button
                            type="button"
                            onClick={() => {
                              onJumpToExistingCall(cand.activeCall!)
                              onClose()
                            }}
                            className="shrink-0 rounded border border-status-warning-border px-2 py-1 text-[11px] font-medium text-status-warning hover:bg-status-warning-bg"
                          >
                            只读核实
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setSelectedApplicant(cand)}
                            className="shrink-0 rounded border border-border-default px-2 py-1 text-[11px] font-medium text-text-primary hover:bg-bg-active"
                          >
                            选择
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 3A. Self-Reservation Preflight: Interviewer + Future Slots */}
              {scenario === 'self_reservation_call' && (
                <div className="space-y-3 rounded-lg border border-border-default bg-bg-subtle p-3">
                  <div className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-[12px] font-semibold text-text-primary">
                      <UserCheck className="h-3.5 w-3.5 text-accent-ai" />
                      面试官与可选面试时段
                    </span>
                    <span className="text-[11px] text-text-muted tabular-nums">
                      已选 {selectedSlots.length} / {MAX_RESERVABLE_SLOTS}
                    </span>
                  </div>

                  {/* Interviewer lookup */}
                  <div className="space-y-1.5">
                    <div className="relative">
                      <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-text-muted" />
                      <input
                        type="text"
                        data-testid="beisen-phone-interviewer-search"
                        value={interviewerQuery}
                        onChange={(e) => {
                          setInterviewerQuery(e.target.value)
                          if (selectedInterviewer) setSelectedInterviewer(null)
                        }}
                        placeholder="搜索面试官姓名（重名时须明确点选部门/邮箱）"
                        className="w-full rounded-md border border-border-default bg-bg-canvas py-1.5 pr-8 pl-8 text-[12px] text-text-primary placeholder:text-text-muted focus:border-accent-ai focus:outline-none"
                      />
                      {interviewerSearching && (
                        <Loader2 className="absolute top-2 right-2.5 h-3.5 w-3.5 animate-spin text-text-muted" />
                      )}
                    </div>

                    {interviewerError && (
                      <div className="text-[11px] text-status-danger">{interviewerError}</div>
                    )}

                    {selectedInterviewer ? (
                      <div className="flex items-center justify-between rounded-md border border-status-success-border bg-status-success-bg px-2.5 py-1.5 text-[11.5px] text-status-success">
                        <span>
                          已锁定面试官：{selectedInterviewer.name}
                          {selectedInterviewer.department
                            ? `（${selectedInterviewer.department}）`
                            : ''}
                          {' · '}#{selectedInterviewer.userId}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedInterviewer(null)
                            setSlotOptions([])
                            setSelectedSlots([])
                          }}
                          className="underline"
                        >
                          更换
                        </button>
                      </div>
                    ) : (
                      interviewerResults.length > 0 && (
                        <div className="space-y-1">
                          {interviewerAmbiguous && (
                            <div className="text-[11px] text-status-warning">
                              命中多位重名面试官，请核对部门与邮箱后点选唯一面试官：
                            </div>
                          )}
                          <div className="max-h-[120px] divide-y divide-border-subtle overflow-y-auto rounded-md border border-border-default bg-bg-canvas">
                            {interviewerResults.map((cand) => (
                              <button
                                key={cand.userId}
                                type="button"
                                onClick={() => setSelectedInterviewer(cand)}
                                className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-[11.5px] hover:bg-bg-hover"
                              >
                                <span className="font-medium text-text-primary">{cand.name}</span>
                                <span className="truncate text-text-muted">
                                  {[cand.department, cand.accountHint].filter(Boolean).join(' · ') ||
                                    `#${cand.userId}`}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )
                    )}
                  </div>

                  {/* Interview Way + Duration */}
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1 text-[11px] text-text-secondary">
                      <span>面试形式</span>
                      <select
                        value={interviewWayId}
                        onChange={(e) => setInterviewWayId(Number(e.target.value))}
                        className="w-full rounded-md border border-border-default bg-bg-canvas px-2 py-1 text-[12px] text-text-primary"
                      >
                        <option value={3}>视频面试</option>
                        <option value={1}>现场面试</option>
                        <option value={2}>电话面试</option>
                      </select>
                    </label>
                    <label className="space-y-1 text-[11px] text-text-secondary">
                      <span>单场时长</span>
                      <select
                        value={durationMinutes}
                        onChange={(e) => setDurationMinutes(Number(e.target.value))}
                        className="w-full rounded-md border border-border-default bg-bg-canvas px-2 py-1 text-[12px] text-text-primary"
                      >
                        <option value={30}>30 分钟</option>
                        <option value={45}>45 分钟</option>
                        <option value={60}>60 分钟</option>
                        <option value={90}>90 分钟</option>
                      </select>
                    </label>
                  </div>

                  {/* Future Reservable Time Slots (1..15) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="flex items-center gap-1 text-[11px] text-text-secondary">
                        <Calendar className="h-3 w-3" />
                        候选人可选未来时段（1–15 个）
                      </span>
                      {slotSource && (
                        <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-muted">
                          {slotSource === 'beisen_calendar' ? '北森日历' : '工作日建议'}
                        </span>
                      )}
                    </div>

                    {slotFallbackNotice && (
                      <div className="rounded border border-status-warning-border bg-status-warning-bg px-2 py-1 text-[11px] text-status-warning">
                        {slotFallbackNotice}
                      </div>
                    )}

                    {slotsLoading ? (
                      <div className="flex items-center gap-1.5 py-3 text-[11.5px] text-text-muted">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        <span>正在读取未来可选面试时段…</span>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {slotOptions.map((opt) => {
                          const active = selectedSlots.some((s) => slotKey(s) === slotKey(opt))
                          return (
                            <button
                              key={slotKey(opt)}
                              type="button"
                              onClick={() => toggleSlot(opt)}
                              title={`${opt.startTime} ~ ${opt.endTime}`}
                              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] tabular-nums transition ${
                                active
                                  ? 'border-accent-ai bg-accent-ai-soft font-medium text-accent-ai'
                                  : 'border-border-default bg-bg-canvas text-text-secondary hover:border-border-strong hover:text-text-primary'
                              }`}
                            >
                              {active && <Check className="h-3 w-3" />}
                              <span>{opt.displayLabel}</span>
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {/* Custom Future Slot Adder */}
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 pt-1">
                      <input
                        type="date"
                        value={customDate}
                        onChange={(e) => setCustomDate(e.target.value)}
                        className="rounded border border-border-default bg-bg-canvas px-1.5 py-1 text-[11px] text-text-primary"
                      />
                      <input
                        type="time"
                        value={customStart}
                        onChange={(e) => setCustomStart(e.target.value)}
                        className="rounded border border-border-default bg-bg-canvas px-1.5 py-1 text-[11px] text-text-primary"
                      />
                      <span className="text-[11px] text-text-muted">–</span>
                      <input
                        type="time"
                        value={customEnd}
                        onChange={(e) => setCustomEnd(e.target.value)}
                        className="rounded border border-border-default bg-bg-canvas px-1.5 py-1 text-[11px] text-text-primary"
                      />
                      <button
                        type="button"
                        onClick={handleAddCustomSlot}
                        className="inline-flex items-center gap-0.5 rounded border border-border-default bg-bg-canvas px-2 py-1 text-[11px] font-medium text-text-primary hover:bg-bg-hover"
                      >
                        <Plus className="h-3 w-3" />
                        添加
                      </button>
                    </div>
                    {customSlotError && (
                      <div className="text-[11px] text-status-danger">{customSlotError}</div>
                    )}
                  </div>
                </div>
              )}

              {/* 3B. Intention-Call Preflight: Enabled Tenant Templates */}
              {scenario === 'intention_call' && (
                <div className="space-y-2.5 rounded-lg border border-border-default bg-bg-subtle p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-semibold text-text-primary">
                      租户已启用意向外呼模板
                    </span>
                    <button
                      type="button"
                      disabled={templatesLoading}
                      onClick={() => void loadTemplates(true)}
                      className="inline-flex items-center gap-1 rounded border border-border-default bg-bg-canvas px-2 py-0.5 text-[11px] text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${templatesLoading ? 'animate-spin' : ''}`} />
                      刷新模板（0 拨号）
                    </button>
                  </div>

                  {templatesSource && (
                    <div className="text-[10.5px] text-text-muted">
                      数据来源：
                      {templatesSource === 'local_cache'
                        ? '本地 0600 缓存（0 网络）'
                        : templatesSource === 'history_cache'
                          ? 'Mavens 历史只读提取'
                          : '只读模板探测（0 拨号）'}
                    </div>
                  )}

                  {templatesError && (
                    <div className="rounded border border-status-danger-border bg-status-danger-bg px-2.5 py-1.5 text-[11.5px] text-status-danger">
                      {templatesError}
                    </div>
                  )}

                  {templatesLoading ? (
                    <div className="flex items-center gap-1.5 py-3 text-[11.5px] text-text-muted">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>正在只读读取当前租户可用模板…</span>
                    </div>
                  ) : templates.length === 0 ? (
                    <div className="rounded border border-status-warning-border bg-status-warning-bg px-2.5 py-2 text-[11.5px] text-status-warning">
                      {templatesEmptyReason ||
                        '当前租户暂无已启用的信息收集外呼模板，请先在北森后台启用后再发起。'}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {templates.map((tpl) => {
                        const checked = selectedTemplateId === tpl.templateId
                        return (
                          <button
                            key={tpl.templateId}
                            type="button"
                            onClick={() => setSelectedTemplateId(tpl.templateId)}
                            className={`w-full rounded-md border p-2.5 text-left transition ${
                              checked
                                ? 'border-accent-ai bg-accent-ai-soft'
                                : 'border-border-default bg-bg-canvas hover:bg-bg-hover'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[12.5px] font-medium text-text-primary">
                                {tpl.templateName}
                              </span>
                              <span className="rounded bg-bg-inset px-1.5 py-0.5 text-[10px] text-text-secondary">
                                {tpl.categoryLabel || '已启用'}
                              </span>
                            </div>
                            {tpl.previewText && (
                              <div className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed text-text-secondary">
                                {tpl.previewText}
                              </div>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {stepError && (
                <div
                  data-testid="beisen-phone-drawer-error"
                  className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger"
                >
                  <div>{stepError}</div>
                  {conflictExistingCall && (
                    <button
                      type="button"
                      onClick={() => {
                        onJumpToExistingCall(conflictExistingCall)
                        onClose()
                      }}
                      className="mt-1 font-semibold underline"
                    >
                      跳转到原任务执行只读回读
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            /* Step 2: Structured Chinese Confirmation Card + 5-min Countdown + Mavens Passthrough */
            <div data-testid="beisen-phone-drawer-step2" className="space-y-3.5">
              {/* Confirm Card */}
              <div
                data-testid="beisen-phone-confirm-card"
                className="rounded-lg border border-border-default bg-bg-elevated p-3.5 shadow-xs"
              >
                <div className="flex items-center justify-between border-b border-border-subtle pb-2.5">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-text-primary">
                    <CheckCircle2 className="h-4 w-4 text-status-success" />
                    <span>外呼人工确认卡</span>
                  </div>
                  <span
                    data-testid="beisen-phone-confirm-countdown"
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums ${
                      tokenExpired
                        ? 'bg-status-danger-bg text-status-danger'
                        : tokenExpiringSoon
                          ? 'bg-status-warning-bg text-status-warning'
                          : 'bg-accent-ai-soft text-accent-ai'
                    }`}
                  >
                    <Clock className="h-3 w-3" />
                    <span>
                      {tokenExpired
                        ? '确认令牌已过期'
                        : `有效倒计时 ${formatCountdownMmSs(remainingMs)}`}
                    </span>
                  </span>
                </div>

                <dl className="mt-3 space-y-1.5 text-[12px]">
                  <div className="flex justify-between gap-3">
                    <dt className="text-text-muted">候选人</dt>
                    <dd className="font-medium text-text-primary">
                      {selectedApplicant?.candidateName || '北森在档候选人'}
                      {selectedApplicant?.phoneMasked ? (
                        <span className="ml-1.5 font-mono text-[11px] text-text-muted tabular-nums">
                          {selectedApplicant.phoneMasked}
                        </span>
                      ) : null}
                    </dd>
                  </div>
                  {selectedApplicant?.applyId && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-text-muted">应聘申请单</dt>
                      <dd className="font-mono text-[11.5px] text-text-secondary">
                        {shortApplyId(selectedApplicant.applyId)}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <dt className="text-text-muted">外呼场景</dt>
                    <dd className="text-text-primary">
                      {scenario === 'intention_call' ? '人才激活意向外呼' : '自助约面外呼'}
                    </dd>
                  </div>
                  {selectedApplicant?.jobTitle && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-text-muted">关联职位</dt>
                      <dd className="truncate text-text-primary">{selectedApplicant.jobTitle}</dd>
                    </div>
                  )}
                  {scenario === 'self_reservation_call' && selectedInterviewer && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-text-muted">面试官</dt>
                      <dd className="text-text-primary">
                        {selectedInterviewer.name} (#{selectedInterviewer.userId})
                      </dd>
                    </div>
                  )}
                  {scenario === 'self_reservation_call' && selectedSlots.length > 0 && (
                    <div className="flex justify-between gap-3">
                      <dt className="shrink-0 text-text-muted">提供时段</dt>
                      <dd className="text-right font-mono text-[11px] text-text-secondary tabular-nums">
                        {selectedSlots.slice(0, 3).map((s) => (
                          <div key={slotKey(s)}>
                            {s.startTime} ~ {s.endTime.slice(11)}
                          </div>
                        ))}
                        {selectedSlots.length > 3 && (
                          <div className="text-text-muted">等共 {selectedSlots.length} 个时段</div>
                        )}
                      </dd>
                    </div>
                  )}
                  {scenario === 'intention_call' && selectedTemplate && (
                    <div className="flex justify-between gap-3">
                      <dt className="text-text-muted">外呼模板</dt>
                      <dd className="text-text-primary">{selectedTemplate.templateName}</dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-3">
                    <dt className="text-text-muted">幂等防重锁</dt>
                    <dd className="font-mono text-[11px] text-text-muted">{operationId}</dd>
                  </div>
                </dl>

                {previewResult?.confirmationCard && (
                  <div className="mt-3 border-t border-border-subtle pt-2">
                    <button
                      type="button"
                      data-testid="beisen-phone-confirm-raw-toggle"
                      aria-expanded={rawPreviewExpanded}
                      onClick={() => setRawPreviewExpanded((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11px] font-medium text-text-secondary hover:text-text-primary"
                    >
                      {rawPreviewExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      <span>{rawPreviewExpanded ? '收起确认卡原文' : '查看确认卡原文'}</span>
                    </button>
                    {rawPreviewExpanded && (
                      <pre className="mt-2 max-h-[120px] overflow-y-auto rounded-md border border-border-subtle bg-bg-inset p-2.5 font-sans text-[11.5px] leading-relaxed whitespace-pre-wrap text-text-secondary">
                        {previewResult.confirmationCard}
                      </pre>
                    )}
                  </div>
                )}
              </div>

              {/* Mavens ask_user_question / plain_text Amber Passthrough Panel (ZERO auto-answer) */}
              {mavensPrompt && (
                <div
                  data-testid="beisen-phone-mavens-passthrough"
                  className="space-y-3 rounded-lg border border-status-warning-border bg-status-warning-bg p-3.5"
                >
                  <div className="flex items-start gap-2 text-status-warning">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-semibold">
                        来自北森 Mavens 服务端追问 · 系统严禁自动代答
                      </div>
                      <div className="mt-0.5 text-[11.5px] opacity-90">
                        请人工审阅下方服务端原样追问，明确选择后继续或取消本次外呼。
                      </div>
                    </div>
                  </div>

                  {mavensPrompt.assistantMessage && (
                    <div className="rounded-md border border-status-warning-border/60 bg-bg-canvas p-2.5 text-[12px] leading-relaxed whitespace-pre-wrap text-text-primary">
                      {mavensPrompt.assistantMessage}
                    </div>
                  )}

                  {isStructuredMavens ? (
                    <div className="space-y-2.5">
                      {mavensQuestions.map((q, idx) => (
                        <div key={`${q.question}-${idx}`} className="space-y-1.5">
                          <div className="text-[12px] font-medium text-text-primary">
                            {q.header ? `${q.header}：` : ''}
                            {q.question}
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {(q.options ?? []).map((opt) => {
                              const picked = mavensSelectedAnswers[q.question] === opt.label
                              return (
                                <button
                                  key={opt.label}
                                  type="button"
                                  onClick={() =>
                                    setMavensSelectedAnswers((prev) => ({
                                      ...prev,
                                      [q.question]: opt.label
                                    }))
                                  }
                                  className={`rounded-md border px-2.5 py-1 text-[11.5px] transition ${
                                    picked
                                      ? 'border-accent-ai bg-accent-ai-soft font-medium text-accent-ai'
                                      : 'border-border-default bg-bg-canvas text-text-primary hover:bg-bg-hover'
                                  }`}
                                >
                                  {opt.label}
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <input
                      type="text"
                      data-testid="beisen-phone-mavens-reply-input"
                      value={mavensReplyText}
                      onChange={(e) => setMavensReplyText(e.target.value)}
                      placeholder="输入人工确认回复（留空默认：确认，继续发起本次外呼）"
                      className="w-full rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] text-text-primary placeholder:text-text-muted focus:border-accent-ai focus:outline-none"
                    />
                  )}

                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      data-testid="beisen-phone-cancel-task-btn"
                      disabled={executing}
                      onClick={() => void handleCancelMavens()}
                      className="rounded-md border border-border-default bg-bg-canvas px-3 py-1.5 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-50"
                    >
                      取消本次外呼
                    </button>
                    <button
                      type="button"
                      data-testid="beisen-phone-continue-btn"
                      disabled={
                        executing ||
                        (isStructuredMavens &&
                          mavensQuestions.some(
                            (q) => !mavensSelectedAnswers[q.question]
                          ))
                      }
                      onClick={() => void handleContinueMavens()}
                      className="inline-flex items-center gap-1.5 rounded-md bg-action-primary-bg px-3 py-1.5 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {executing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      继续发起本次外呼
                    </button>
                  </div>
                </div>
              )}

              {/* outcome_unknown Lock Card */}
              {outcomeUnknownResult && (
                <div
                  data-testid="beisen-phone-outcome-unknown-lock"
                  className="space-y-2 rounded-lg border border-status-warning-border bg-status-warning-bg p-3 text-[12px] text-status-warning"
                >
                  <div className="font-semibold">
                    外呼提交遭遇网络/流中断（outcome_unknown）· 已锁死防重拨
                  </div>
                  <div className="text-[11.5px] opacity-95">
                    为防止重复拨打候选人，系统严禁自动或手动重试本次拨号。请前往台账点击「刷新回读」执行纯只读对账。
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onJumpToExistingCall({
                        id: outcomeUnknownResult.operationId || operationId,
                        operationId: outcomeUnknownResult.operationId || operationId,
                        taskId: outcomeUnknownResult.taskId
                      })
                      onClose()
                    }}
                    className="rounded-md border border-status-warning-border bg-bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-status-warning hover:bg-bg-hover"
                  >
                    前往台账只读对账
                  </button>
                </div>
              )}

              {stepError && (
                <div
                  data-testid="beisen-phone-drawer-error"
                  className="rounded-md border border-status-danger-border bg-status-danger-bg px-3 py-2 text-[11.5px] text-status-danger"
                >
                  <div>{stepError}</div>
                  {conflictExistingCall && (
                    <button
                      type="button"
                      onClick={() => {
                        onJumpToExistingCall(conflictExistingCall)
                        onClose()
                      }}
                      className="mt-1 font-semibold underline"
                    >
                      查看原任务（只读对账）
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Drawer Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border-default bg-bg-subtle px-4 py-3">
          {step === 1 ? (
            <>
              <button
                type="button"
                onClick={onClose}
                className="rounded-md border border-border-default bg-bg-canvas px-3 py-1.5 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="beisen-phone-generate-preview-btn"
                disabled={!canGeneratePreview || previewLoading}
                onClick={() => void handleGeneratePreview()}
                className="inline-flex items-center gap-1.5 rounded-md bg-action-primary-bg px-3.5 py-1.5 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
              >
                {previewLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                生成确认卡（0 写入）
              </button>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={executing || Boolean(mavensPrompt)}
                  onClick={() => {
                    setStep(1)
                    setStepError(null)
                    setOutcomeUnknownResult(null)
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  返回修改
                </button>
                <button
                  type="button"
                  disabled={executing}
                  onClick={onClose}
                  className="rounded-md border border-border-default bg-bg-canvas px-2.5 py-1.5 text-[12px] font-medium text-text-secondary hover:bg-bg-hover hover:text-text-primary disabled:opacity-40"
                >
                  取消
                </button>
              </div>
              {!mavensPrompt && !outcomeUnknownResult && (
                <button
                  type="button"
                  data-testid="beisen-phone-execute-btn"
                  disabled={executing || tokenExpired || !withinCallingWindow}
                  onClick={() => void handleExecuteCall()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-action-primary-bg px-3.5 py-1.5 text-[12px] font-medium text-action-primary-text hover:bg-action-primary-hover disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {executing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {tokenExpired ? '令牌已过期，请返回重生成' : '确认外呼（单次拨出）'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

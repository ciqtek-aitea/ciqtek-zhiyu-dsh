import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BeisenNormalizedCookie, BeisenWebSessionFileData } from '../../shared/types.js'
import {
  assertQuarkRuntimeHealthy,
  BeisenWebProtocolError,
  computeQuarkPolicyTtlMs,
  decodeQuarkPolicy,
  signQuarkRequest,
  type QuarkKeyResponse,
  type QuarkPolicyResponse,
  type QuarkTablePatch
} from './beisen-web-quark.js'
import {
  BEISEN_WEB_ORIGIN,
  computeHostFingerprint,
  defaultBeisenWebSessionPath,
  defaultBeisenWebStateDir,
  isAllowedBeisenDomain,
  readBeisenWebSessionFile,
  writeJsonFileAtomically0600
} from './beisen-web-session-bridge.js'
import { redactSecrets } from './secret-store.js'

const AIRUNNER_ROOT = '/mrest/AIIntelligent/AIRunner/100000'
const AIFAMILY_ROOT = '/mrest/AIIntelligent/aifamily/100000'
const ASYNCTASK_ROOT = '/mrest/AIIntelligent/asynctask/100000'
const RECRUITMENT_V6_ROOT = '/mrest/Recruitment/RecruitmentV6/100000'

export const BEISEN_MAVENS_ROUTES = Object.freeze({
  quarkKey: '/quark/s/k',
  quarkPolicy: '/quark/s/tp',
  agents: `${AIFAMILY_ROOT}/AIFamily/GetAccessibleAgentInfo`,
  settings: `${AIRUNNER_ROOT}/AgentInfo/GetBasicSettings`,
  skills: `${AIRUNNER_ROOT}/DataSource/GetSkillList`,
  userTasks: `${AIRUNNER_ROOT}/Chat/GetUserTasksByCursor`,
  createTask: `${AIRUNNER_ROOT}/Chat/CreateTask`,
  chat: `${AIRUNNER_ROOT}/Chat/Chat`,
  continue: `${AIRUNNER_ROOT}/Chat/Continue`,
  reconnect: `${AIRUNNER_ROOT}/Chat/Reconnect`,
  stopConversation: `${AIRUNNER_ROOT}/Chat/StopConversation`,
  history: `${AIRUNNER_ROOT}/Chat/GetTaskHistoryV2`,
  state: `${AIRUNNER_ROOT}/Chat/GetState`,
  asyncTasks: `${ASYNCTASK_ROOT}/AsyncTask/GetAsyncTaskListByCursor`,
  applyExtraDetail: `${RECRUITMENT_V6_ROOT}/ApplyDetail/GetApplyExtraDetail`
} as const)

export const BEISEN_MAVENS_ASYNC_STATUSES = Object.freeze([
  'Running',
  'Pending',
  'Error',
  'ErrorRead',
  'CompletedUnread',
  'CompletedRead'
] as const)

export const BEISEN_PHONE_MAX_RESERVABLE_SLOTS = 15 as const
export const BEISEN_PHONE_CALLING_WINDOW_START_HOUR = 9 as const
export const BEISEN_PHONE_CALLING_WINDOW_END_HOUR = 21 as const
export const BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS = 5 * 60 * 1_000

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OPERATION_ID_RE = /^[a-zA-Z0-9_-]{8,100}$/
const CN_MOBILE_RE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const RELOGIN_REMEDIATION =
  '请前往知遇左侧「北森」页面重新登录本人北森账号，待在线状态恢复后重试。'

export type BeisenPhoneScenario = 'self_reservation_call' | 'intention_call'

export interface BeisenPhoneTimeSlot {
  readonly startTime: string
  readonly endTime: string
}

export interface BeisenPhoneCallIntent {
  readonly scenario: BeisenPhoneScenario
  readonly applyId: string
  readonly candidateName?: string | null
  readonly jobId?: string | null
  readonly jobTitle?: string | null
  readonly interviewerUserId?: number | null
  readonly interviewerName?: string | null
  readonly interviewTypeName?: string | null
  readonly interviewWayId?: number | null
  readonly videoWay?: number | null
  readonly durationMinutes?: number | null
  readonly reservableTimes?: readonly BeisenPhoneTimeSlot[]
  readonly templateId?: string | null
  readonly templateName?: string | null
  readonly extraInstruction?: string | null
}

export interface BeisenPhonePreviewInput {
  readonly scenario?: string
  readonly applyId?: string
  readonly applyIds?: readonly string[]
  readonly mobile?: string
  readonly phone?: string
  readonly candidateName?: string
  readonly jobId?: string
  readonly jobTitle?: string
  readonly interviewerUserId?: number
  readonly interviewerName?: string
  readonly interviewTypeName?: string
  readonly interviewWayId?: number
  readonly videoWay?: number
  readonly durationMinutes?: number
  readonly reservableTimes?: readonly BeisenPhoneTimeSlot[]
  readonly templateId?: string
  readonly templateName?: string
  readonly extraInstruction?: string
  readonly skipLivePreflight?: boolean
}

export interface BeisenPhoneExecuteInput extends BeisenPhonePreviewInput {
  readonly operationId?: string
  readonly confirmToken?: string
  readonly confirmedByUser?: boolean
}

export interface BeisenPhoneContinueInput {
  readonly operationId?: string
  readonly taskId?: string
  readonly conversationId?: string
  readonly continueToken?: string
  readonly confirmedByUser?: boolean
  readonly answers?: readonly { question: string; answer: string }[]
  readonly replyText?: string
}

export interface BeisenPhoneCancelInput {
  readonly taskId?: string
  readonly conversationId?: string
  readonly continueToken?: string
}

export interface BeisenPhoneReadbackInput {
  readonly taskId: string
  readonly asyncTaskId?: string
  readonly operationId?: string
  readonly allowFetchResult?: boolean
}

export interface MavensAsyncTaskItem {
  readonly asyncTaskId: string
  readonly agentCode: string
  readonly taskId: string
  readonly conversationId?: string | null
  readonly userId?: number | null
  readonly label?: string | null
  readonly logicalStatus: string
  readonly isVisible?: boolean
  readonly isRetryable?: boolean
  readonly isCancellable?: boolean
  readonly startTime?: string | null
  readonly endTime?: string | null
  readonly errorMessage?: string | null
  readonly viewResultPrompt?: string | null
  readonly progressPercent?: number | null
  readonly completedCount?: number | null
  readonly totalCount?: number | null
  readonly estimatedEndTimeText?: string | null
  readonly customStatusText?: string | null
}

export interface MavensUserTaskSummary {
  readonly taskId: string
  readonly title: string
  readonly logicStatus: string
  readonly lastSessionTime: string | null
}

export interface MavensSseFrame {
  readonly id: string
  readonly event: string
  readonly data: string
}

export interface MavensInterpretedEvent {
  readonly type: string
  readonly completed: boolean
  readonly taskId?: string
  readonly conversationId?: string
  readonly state?: string
  readonly status?: string
  readonly reason?: string
  readonly sseId?: number
  readonly longTaskId?: string
  readonly questions?: unknown
  readonly text?: string
  readonly toolName?: string
  readonly toolId?: string
  readonly arguments?: unknown
  readonly result?: unknown
  readonly error?: unknown
}

export interface MavensChatStreamResult {
  readonly taskId: string
  readonly conversationId: string | null
  readonly text: string
  readonly status:
    | 'done'
    | 'input_required'
    | 'paused'
    | 'error'
    | 'outcome_unknown'
    | 'streaming'
  readonly completed: boolean
  readonly retryAllowed: boolean
  readonly reason?: string
  readonly questions?: unknown
  readonly reconnectInfo?: { conversationId: string; sseId?: number; longTaskId?: string } | null
  readonly toolCalls: Array<{
    readonly kind: string
    readonly toolName: string
    readonly arguments?: unknown
    readonly failed?: boolean
  }>
  readonly eventCount: number
  readonly lastEventId?: string
}

export interface BeisenPhoneLedgerEntry {
  readonly schemaVersion: 1
  readonly operationId: string
  readonly action: 'execute' | 'continue' | 'readback'
  readonly intentHash: string
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly status:
    | 'outcome_unknown'
    | 'initiated'
    | 'needs_confirmation'
    | 'completed'
    | 'failed'
    | 'cancelled'
  readonly retryAllowed: boolean
  readonly attemptedAt: string
  readonly updatedAt: string
  readonly errorCode: string | null
}

export interface BeisenPhoneStructuredCallSummary {
  readonly candidateName: string | null
  readonly callStatus: string | null
  readonly callTime: string | null
  readonly callDuration: string | null
  readonly selectedSlot: string | null
  readonly interviewWay: string | null
  readonly summary: string | null
  readonly rawAssistantText: string
}

export interface BeisenPhoneStatusResult {
  readonly ok: boolean
  readonly loggedIn: boolean
  readonly tenantId: number | null
  readonly operatorUserId: number | null
  readonly operatorName: string | null
  readonly aiRecruiterAccessible: boolean
  readonly runtimeVersion: string | null
  readonly skillCount: number
  readonly hasAutoInterviewSchedulerSkill: boolean
  readonly withinCallingWindow: boolean
  readonly currentAsiaShanghaiTime: string
  readonly recentTasks: Array<{
    readonly taskId: string
    readonly title: string
    readonly logicStatus: string
    readonly lastSessionTime: string | null
    readonly asyncTasks: MavensAsyncTaskItem[]
  }>
  readonly errorCode: string | null
  readonly remediation: string | null
}

export interface BeisenPhoneReadbackResult {
  readonly ok: boolean
  readonly taskId: string
  readonly asyncTaskId: string | null
  readonly source: 'history_cache' | 'view_result_prompt' | 'async_status_only'
  readonly writesPerformed: number
  readonly logicalStatus: string | null
  readonly customStatusText: string | null
  readonly label: string | null
  readonly startTime: string | null
  readonly endTime: string | null
  readonly callSummary: BeisenPhoneStructuredCallSummary | null
  readonly asyncTasks: MavensAsyncTaskItem[]
  readonly errorCode: string | null
  readonly remediation: string | null
}

export interface BeisenPhoneCallResult {
  readonly ok: boolean
  readonly action: 'preview' | 'execute' | 'continue' | 'cancel'
  readonly status:
    | 'preview_ready'
    | 'initiated'
    | 'needs_confirmation'
    | 'cancelled'
    | 'outcome_unknown'
    | 'blocked'
    | 'failed'
  readonly retryAllowed: boolean
  readonly operationId: string | null
  readonly confirmToken: string | null
  readonly confirmExpiresAt: string | null
  readonly continueToken: string | null
  readonly confirmationMode: 'ask_user_question' | 'plain_text' | null
  readonly confirmationCard: string | null
  readonly questions: unknown
  readonly taskId: string | null
  readonly conversationId: string | null
  readonly asyncTaskId: string | null
  readonly asyncTaskStatus: string | null
  readonly assistantMessage: string | null
  readonly preflightSummary: Record<string, unknown> | null
  readonly blockedCode: string | null
  readonly blockedReason: string | null
}

interface CachedQuarkPolicy {
  readonly app: 'AIIntelligent' | 'Recruitment'
  readonly tenantId: number
  readonly operatorUserId: number
  readonly tablePatch: QuarkTablePatch
  readonly expiresAt: number
}

interface IssuedConfirmToken {
  readonly token: string
  readonly intentHash: string
  readonly tenantId: number | null
  readonly operatorUserId: number | null
  readonly expiresAt: number
}

interface IssuedContinueToken {
  readonly token: string
  readonly taskId: string
  readonly conversationId: string
  readonly confirmationMode: 'ask_user_question' | 'plain_text'
  readonly questions: unknown
  readonly expiresAt: number
}

export interface BeisenMavensPhoneServiceOptions {
  readonly stateDir?: string
  readonly sessionFilePath?: string
  readonly ledgerDir?: string
  readonly fetchImpl?: typeof globalThis.fetch
  readonly nowFn?: () => number
  readonly hostFingerprint?: string
  readonly ignoreHostMismatch?: boolean
  readonly timeoutMs?: number
  readonly streamTimeoutMs?: number
}

export function defaultBeisenPhoneLedgerDir(stateDir = defaultBeisenWebStateDir()): string {
  return path.join(stateDir, 'phone-call-ledger')
}

export function sanitizeBeisenPhoneText(input: string | null | undefined): string {
  if (typeof input !== 'string') return ''
  return redactSecrets(input)
    .replace(CN_MOBILE_RE, '$1****$2')
    .replace(EMAIL_RE, '[EMAIL_MASKED]')
    .replace(/([?&](?:quark_s|sig|signature|token|access_token)=)[^&\s"'<>)]+/gi, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(set-cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
}

export function getAsiaShanghaiClock(nowMs: number): {
  readonly hour: number
  readonly minute: number
  readonly formatted: string
  readonly withinCallingWindow: boolean
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(new Date(nowMs))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00'
  const rawHour = Number(get('hour'))
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(get('minute'))
  const formatted = `${get('year')}-${get('month')}-${get('day')} ${String(hour).padStart(2, '0')}:${get('minute')}:${get('second')} CST`
  const withinCallingWindow =
    hour >= BEISEN_PHONE_CALLING_WINDOW_START_HOUR &&
    hour < BEISEN_PHONE_CALLING_WINDOW_END_HOUR
  return { hour, minute, formatted, withinCallingWindow }
}

export function assertWithinCallingWindow(nowMs: number): {
  readonly formatted: string
  readonly hour: number
} {
  const clock = getAsiaShanghaiClock(nowMs)
  if (!clock.withinCallingWindow) {
    throw new BeisenWebProtocolError(
      'BEISEN_PHONE_OUTSIDE_CALLING_WINDOW',
      `安全红线：当前北京时间（${clock.formatted}）不在允许的 AI 电话外呼时段（09:00–21:00）内，已拒绝发起外呼。`,
      '请在 Asia/Shanghai 09:00–21:00 工作时段内发起或确认外呼。'
    )
  }
  return { formatted: clock.formatted, hour: clock.hour }
}

export class MavensSseParser {
  private readonly onEvent: (frame: MavensSseFrame) => void
  private readonly decoder = new TextDecoder()
  private buffer = ''
  private id = ''
  private event = 'message'
  private data: string[] = []

  constructor(onEvent: (frame: MavensSseFrame) => void) {
    this.onEvent = onEvent
  }

  private reset(): void {
    this.event = 'message'
    this.data = []
  }

  private line(s: string): void {
    if (s === '') {
      if (this.data.length > 0) {
        this.onEvent({
          id: this.id,
          event: this.event,
          data: this.data.join('\n')
        })
      }
      this.reset()
      return
    }
    if (s.startsWith(':')) return
    const at = s.indexOf(':')
    const key = at < 0 ? s : s.slice(0, at)
    const value = at < 0 ? '' : s.slice(at + 1).replace(/^ /, '')
    if (key === 'data') this.data.push(value)
    else if (key === 'event') this.event = value
    else if (key === 'id' && !value.includes('\0')) this.id = value
  }

  push(bytes: Uint8Array): void {
    this.buffer += this.decoder.decode(bytes, { stream: true })
    this.drain()
  }

  private drain(): void {
    let match: RegExpExecArray | null
    while ((match = /\r\n|\r|\n/.exec(this.buffer)) !== null) {
      if (match[0] === '\r' && match.index === this.buffer.length - 1) break
      const s = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      this.line(s)
    }
  }

  finish(): void {
    this.buffer += this.decoder.decode()
    this.drain()
    if (this.buffer.length > 0) {
      this.line(this.buffer)
      this.buffer = ''
    }
    if (this.data.length > 0) {
      this.line('')
    }
  }
}

export function interpretMavensSseEvent(raw: Record<string, unknown>): MavensInterpretedEvent {
  const eventType = typeof raw.event_type === 'string' ? raw.event_type : 'unknown'
  const taskId = typeof raw.task_id === 'string' ? raw.task_id : undefined
  const conversationId = typeof raw.conversation_id === 'string' ? raw.conversation_id : undefined
  const base = {
    type: eventType,
    completed: false,
    taskId,
    conversationId
  }

  if (eventType === 'task_status_update') {
    const state = typeof raw.state === 'string' ? raw.state : ''
    const status = typeof raw.status === 'string' ? raw.status : ''
    const data =
      raw.data && typeof raw.data === 'object' ? (raw.data as Record<string, unknown>) : {}
    const reason = typeof data.reason === 'string' ? data.reason : undefined

    if (state === 'input_required' || state === 'input-required') {
      const meta =
        data.metadata && typeof data.metadata === 'object'
          ? (data.metadata as Record<string, unknown>)
          : {}
      const longTaskId =
        typeof meta.delegate_task_id === 'string' ? meta.delegate_task_id : undefined
      return {
        ...base,
        type: reason === 'input_required_delegate_task' ? 'long_task' : 'input_required',
        state,
        status,
        reason,
        questions: data.input,
        longTaskId
      }
    }
    if (state === 'completed') {
      if (status === 'paused') {
        const batchId = Number(data.conversation_batch_id ?? 0)
        return {
          ...base,
          type: 'paused',
          state,
          status,
          reason,
          sseId: Number.isFinite(batchId) ? batchId + 1 : 1
        }
      }
      if (status === 'completed' || status === '') {
        return {
          ...base,
          type: 'done',
          completed: true,
          state,
          status: status || 'completed',
          reason
        }
      }
      return { ...base, type: 'error', state, status, reason }
    }
    if (['failed', 'error', 'canceled', 'cancelled'].includes(state)) {
      return { ...base, type: 'error', state, status, reason }
    }
    return { ...base, type: 'task', state, status, reason }
  }

  if (eventType === 'conversation_end') {
    const status = typeof raw.status === 'string' ? raw.status : ''
    return {
      ...base,
      type: status === 'input_required' ? 'input_required' : 'conversation_end',
      status
    }
  }

  if (eventType === 'agent_message') {
    const meta =
      raw.metadata && typeof raw.metadata === 'object'
        ? (raw.metadata as Record<string, unknown>)
        : {}
    const kind = typeof meta.kind === 'string' ? meta.kind : ''
    const parts = Array.isArray(raw.parts) ? (raw.parts as Array<Record<string, unknown>>) : []

    if (!kind || kind === 'text' || kind === 'text_message') {
      const text = parts
        .filter((p) => typeof p?.text === 'string')
        .map((p) => String(p.text))
        .join('')
      return { ...base, type: 'text', text }
    }
    // 1.6.16 internal injected messages & thinking/round markers MUST NOT leak into assistant text
    if (
      kind === 'plugin_tool_inject_messages' ||
      kind === 'thinking' ||
      kind === 'thinking_round_start' ||
      kind === 'thinking_round_end' ||
      kind === 'round_start' ||
      kind === 'round_end'
    ) {
      return { ...base, type: kind }
    }
    const firstPart = parts[0]
    const data =
      firstPart?.data && typeof firstPart.data === 'object'
        ? (firstPart.data as Record<string, unknown>)
        : {}
    return {
      ...base,
      type: kind,
      toolName: typeof data.tool_name === 'string' ? data.tool_name : undefined,
      toolId: typeof data.tool_id === 'string' ? data.tool_id : undefined,
      arguments: data.arguments,
      result: data.result,
      error: data.error,
      text: typeof data.text === 'string' ? data.text : undefined
    }
  }

  return base
}

export function parseStructuredCallSummary(rawText: string): BeisenPhoneStructuredCallSummary {
  const cleaned = sanitizeBeisenPhoneText(rawText).trim()
  const extractRow = (labels: readonly string[]): string | null => {
    for (const label of labels) {
      const tableRe = new RegExp(`\\|\\s*${label}\\s*\\|\\s*([^|\\r\\n]+?)\\s*\\|`, 'i')
      const mTable = tableRe.exec(cleaned)
      if (mTable?.[1]) {
        const val = mTable[1].replace(/\*\*/g, '').trim()
        if (val && val !== '—' && val !== '-') return val
      }
      const kvRe = new RegExp(`${label}[：:]\\s*([^\\r\\n]+)`, 'i')
      const mKv = kvRe.exec(cleaned)
      if (mKv?.[1]) {
        const val = mKv[1].replace(/\*\*/g, '').trim()
        if (val && val !== '—' && val !== '-') return val
      }
    }
    return null
  }

  // Also support 4-column horizontal Markdown table observed in 1.6.16:
  // | 应聘者 | 外呼状态 | 通话时长 | 通话摘要 |
  // | --- | --- | --- | --- |
  // | 朱鹏 | 未接通 | — | — |
  let horizontalCandidate: string | null = null
  let horizontalStatus: string | null = null
  let horizontalDuration: string | null = null
  let horizontalSummary: string | null = null
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim())
  for (let i = 0; i + 2 < lines.length; i += 1) {
    if (
      lines[i].startsWith('|') &&
      lines[i].includes('应聘者') &&
      (lines[i].includes('外呼状态') || lines[i].includes('通话状态')) &&
      /^\|[\s:|-]+\|$/.test(lines[i + 1]) &&
      lines[i + 2].startsWith('|')
    ) {
      const headers = lines[i]
        .split('|')
        .slice(1, -1)
        .map((h) => h.trim())
      const cells = lines[i + 2]
        .split('|')
        .slice(1, -1)
        .map((c) => c.replace(/\*\*/g, '').trim())
      const pick = (name: string): string | null => {
        const idx = headers.findIndex((h) => h.includes(name))
        if (idx < 0 || idx >= cells.length) return null
        const v = cells[idx]
        return v && v !== '—' && v !== '-' ? v : null
      }
      horizontalCandidate = pick('应聘者') ?? pick('候选人')
      horizontalStatus = pick('外呼状态') ?? pick('通话状态')
      horizontalDuration = pick('通话时长')
      horizontalSummary = pick('通话摘要')
      break
    }
  }

  let summarySection: string | null = horizontalSummary
  if (!summarySection) {
    const secMatch = /\*\*[^\n]*通话摘要\*\*\s*\n+([\s\S]+?)(?:\n+\*\*|$)/.exec(cleaned)
    if (secMatch?.[1]?.trim()) {
      summarySection = secMatch[1].trim()
    }
  }

  return {
    candidateName: horizontalCandidate ?? extractRow(['候选人', '应聘者']),
    callStatus: horizontalStatus ?? extractRow(['通话状态', '外呼状态']),
    callTime: extractRow(['通话时间', '拨打时间']),
    callDuration: horizontalDuration ?? extractRow(['通话时长']),
    selectedSlot: extractRow(['最终选择', '选定时间', '预约时间']),
    interviewWay: extractRow(['面试方式']),
    summary: summarySection,
    rawAssistantText: cleaned
  }
}

function buildCookieHeader(
  cookies: readonly BeisenNormalizedCookie[],
  url: URL,
  nowMs: number
): string {
  const host = url.hostname.toLowerCase()
  return cookies
    .filter((c) => {
      if (c.expiresAt !== undefined && c.expiresAt <= nowMs) return false
      if (!url.pathname.startsWith(c.path || '/')) return false
      if (c.hostOnly) return host === c.domain
      return host === c.domain || host.endsWith(`.${c.domain}`)
    })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
}

function applyInMemorySetCookieDelta(
  existing: readonly BeisenNormalizedCookie[],
  response: Response,
  nowMs: number
): BeisenNormalizedCookie[] {
  const headersObj = response.headers as Headers & { getSetCookie?: () => string[] }
  const setCookies =
    typeof headersObj.getSetCookie === 'function' ? headersObj.getSetCookie() : []
  if (setCookies.length === 0) return [...existing]

  let next = [...existing]
  for (const line of setCookies) {
    const pieces = line.split(';')
    const pair = pieces.shift() ?? ''
    const eqIdx = pair.indexOf('=')
    if (eqIdx < 1) continue
    const name = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    if (!name) continue

    let domain = 'cloud.italent.cn'
    let hostOnly = true
    let cookiePath = '/'
    let secure = false
    let httpOnly = false
    let expiresAt: number | undefined
    let expiredNow = false

    for (const part of pieces) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const pEq = trimmed.indexOf('=')
      const attrKey = (pEq >= 0 ? trimmed.slice(0, pEq) : trimmed).trim().toLowerCase()
      const attrVal = pEq >= 0 ? trimmed.slice(pEq + 1).trim() : ''
      if (attrKey === 'domain') {
        domain = attrVal.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
        hostOnly = false
      } else if (attrKey === 'path') {
        cookiePath = attrVal.startsWith('/') ? attrVal : '/'
      } else if (attrKey === 'max-age' && /^-?\d+$/.test(attrVal)) {
        const sec = Number(attrVal)
        if (sec <= 0) expiredNow = true
        else expiresAt = nowMs + sec * 1_000
      } else if (attrKey === 'expires') {
        const parsed = Date.parse(attrVal)
        if (Number.isFinite(parsed)) {
          if (parsed <= nowMs) expiredNow = true
          else expiresAt = parsed
        }
      } else if (attrKey === 'secure') {
        secure = true
      } else if (attrKey === 'httponly') {
        httpOnly = true
      }
    }
    if (!isAllowedBeisenDomain(domain)) continue
    next = next.filter((c) => !(c.name === name && c.domain === domain && c.path === cookiePath))
    if (!expiredNow && value.length > 0) {
      next.push({
        name,
        value,
        domain,
        path: cookiePath,
        hostOnly,
        secure,
        httpOnly,
        ...(expiresAt !== undefined ? { expiresAt } : {})
      })
    }
  }
  return next
}

function normalizeAndValidateIntent(input: BeisenPhonePreviewInput): BeisenPhoneCallIntent {
  // Hard block batch calling
  if (Array.isArray(input.applyIds) && input.applyIds.length > 1) {
    throw new BeisenWebProtocolError(
      'BEISEN_PHONE_SINGLE_CANDIDATE_ONLY',
      '安全红线：AI 电话外呼严格仅支持单次针对 1 名候选人发起，禁止批量外呼。'
    )
  }
  const rawApplyId =
    (typeof input.applyId === 'string' ? input.applyId.trim() : '') ||
    (Array.isArray(input.applyIds) && input.applyIds.length === 1
      ? String(input.applyIds[0] ?? '').trim()
      : '')

  // Hard block bare-phone cold dialing without Beisen candidate applyId
  if (!rawApplyId || !GUID_RE.test(rawApplyId)) {
    const hasBarePhone =
      (typeof input.mobile === 'string' && input.mobile.trim().length > 0) ||
      (typeof input.phone === 'string' && input.phone.trim().length > 0)
    throw new BeisenWebProtocolError(
      'BEISEN_PHONE_CANDIDATE_RECORD_REQUIRED',
      hasBarePhone
        ? '安全红线：北森 AI 外呼禁止直接拨打裸手机号，必须先定位候选人在北森系统中的唯一申请单 GUID（applyId）。'
        : '外呼预检失败：必须提供合法的单一候选人北森申请单 GUID（applyId）。'
    )
  }

  const scenario: BeisenPhoneScenario =
    input.scenario === 'intention_call' ? 'intention_call' : 'self_reservation_call'

  if (scenario === 'self_reservation_call') {
    const hasInterviewer =
      (typeof input.interviewerUserId === 'number' &&
        Number.isSafeInteger(input.interviewerUserId) &&
        input.interviewerUserId > 0) ||
      (typeof input.interviewerName === 'string' && input.interviewerName.trim().length > 0)
    if (!hasInterviewer) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_PREFLIGHT_FAILED',
        '自助约面外呼预检失败：必须指定面试官（interviewerName 或 interviewerUserId）。'
      )
    }

    const slots = Array.isArray(input.reservableTimes) ? input.reservableTimes : []
    if (slots.length === 0) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_PREFLIGHT_FAILED',
        '自助约面外呼预检失败：必须提供 1–15 个可选面试时段（reservableTimes）。'
      )
    }
    if (slots.length > BEISEN_PHONE_MAX_RESERVABLE_SLOTS) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_SLOTS_LIMIT_EXCEEDED',
        `北森智能外呼自助约面最多支持 ${BEISEN_PHONE_MAX_RESERVABLE_SLOTS} 个可选时段（当前传入 ${slots.length} 个），请精简时段后重试。`
      )
    }
    const normalizedSlots: BeisenPhoneTimeSlot[] = slots.map((slot, idx) => {
      const startTime = typeof slot?.startTime === 'string' ? slot.startTime.trim() : ''
      const endTime = typeof slot?.endTime === 'string' ? slot.endTime.trim() : ''
      if (!startTime || !endTime || startTime >= endTime) {
        throw new BeisenWebProtocolError(
          'BEISEN_PHONE_PREFLIGHT_FAILED',
          `第 ${idx + 1} 个可选时段非法（startTime 必须早于 endTime）。`
        )
      }
      return { startTime, endTime }
    })

    const durationMinutes =
      typeof input.durationMinutes === 'number' && Number.isFinite(input.durationMinutes)
        ? Math.round(input.durationMinutes)
        : 60
    if (durationMinutes < 15 || durationMinutes > 240) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_PREFLIGHT_FAILED',
        '面试时长 durationMinutes 须在 15–240 分钟之间。'
      )
    }

    const interviewWayId =
      typeof input.interviewWayId === 'number' && Number.isInteger(input.interviewWayId)
        ? input.interviewWayId
        : 3
    const videoWay =
      interviewWayId === 3
        ? typeof input.videoWay === 'number' && Number.isInteger(input.videoWay)
          ? input.videoWay
          : 4
        : null

    return {
      scenario,
      applyId: rawApplyId.toLowerCase(),
      candidateName: input.candidateName?.trim() || null,
      jobId: input.jobId?.trim() || null,
      jobTitle: input.jobTitle?.trim() || null,
      interviewerUserId:
        typeof input.interviewerUserId === 'number' && Number.isSafeInteger(input.interviewerUserId)
          ? input.interviewerUserId
          : null,
      interviewerName: input.interviewerName?.trim() || null,
      interviewTypeName: input.interviewTypeName?.trim() || '初试',
      interviewWayId,
      videoWay,
      durationMinutes,
      reservableTimes: normalizedSlots,
      extraInstruction: input.extraInstruction?.trim() || null
    }
  }

  return {
    scenario: 'intention_call',
    applyId: rawApplyId.toLowerCase(),
    candidateName: input.candidateName?.trim() || null,
    jobId: input.jobId?.trim() || null,
    jobTitle: input.jobTitle?.trim() || null,
    templateId: input.templateId?.trim() || null,
    templateName: input.templateName?.trim() || null,
    extraInstruction: input.extraInstruction?.trim() || null
  }
}

export function computeBeisenPhoneIntentHash(intent: BeisenPhoneCallIntent): string {
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex')
}

function buildConfirmationCard(
  intent: BeisenPhoneCallIntent,
  preflightSummary: Record<string, unknown>,
  clockFormatted: string
): string {
  const lines: string[] = [
    '【北森 AI 电话外呼确认卡（未拨打，待 HR 确认）】',
    `- 外呼场景：${intent.scenario === 'self_reservation_call' ? '自助约面智能外呼（外呼(3)，与邮件/短信邀约互斥）' : '求职意向 / 信息收集智能外呼'}`,
    `- 候选人：${intent.candidateName ?? '（按 applyId 锁定）'}（applyId: ${intent.applyId}）`
  ]
  const jobLabel =
    intent.jobTitle ??
    (typeof preflightSummary.lockedJobName === 'string' ? preflightSummary.lockedJobName : null)
  if (jobLabel) lines.push(`- 应聘职位：${jobLabel}`)

  if (intent.scenario === 'self_reservation_call') {
    const interviewerLabel = [
      intent.interviewerName ?? '',
      intent.interviewerUserId ? `(userId: ${intent.interviewerUserId})` : ''
    ]
      .filter(Boolean)
      .join(' ')
    lines.push(`- 面试官：${interviewerLabel}`)
    lines.push(
      `- 面试安排：${intent.interviewTypeName ?? '初试'} / ${intent.interviewWayId === 3 ? '视频面试（腾讯会议）' : `方式#${intent.interviewWayId}`} / ${intent.durationMinutes ?? 60} 分钟`
    )
    lines.push(
      `- 可选时段（${intent.reservableTimes?.length ?? 0}/${BEISEN_PHONE_MAX_RESERVABLE_SLOTS}）：${(intent.reservableTimes ?? []).map((s) => `${s.startTime} ~ ${s.endTime}`).join('；')}`
    )
  } else {
    lines.push(
      `- 外呼模板：${intent.templateName ?? intent.templateId ?? '（执行前需确保租户已启用信息收集外呼模板）'}`
    )
  }
  lines.push(`- 拨打时段核验：已通过（当前 ${clockFormatted}，允许 09:00–21:00）`)
  lines.push('请 HR 确认无误后回复「确认发起」，我再以稳定 operationId 执行单次 AI 外呼。')
  return lines.join('\n')
}

function buildExecutionPrompt(intent: BeisenPhoneCallIntent): string {
  if (intent.scenario === 'self_reservation_call') {
    const parts = [
      `请为${intent.jobTitle ? `「${intent.jobTitle}」职位` : '目标职位'}${intent.jobId ? `（jobId: ${intent.jobId}）` : ''}下的候选人${intent.candidateName ? `「${intent.candidateName}」` : ''}（applyId: ${intent.applyId}）创建自助约面并发起智能外呼：`,
      `1. 面试官严格仅限：${intent.interviewerName ?? ''}${intent.interviewerUserId ? `（userId: ${intent.interviewerUserId}）` : ''}，绝对不要添加或替换为其他同事；`,
      `2. 面试类型：${intent.interviewTypeName ?? '初试'}，评价表使用默认；`,
      `3. 面试方式：${intent.interviewWayId === 3 ? '视频面试（腾讯会议）' : `方式代码 ${intent.interviewWayId}`}，时长 ${intent.durationMinutes ?? 60} 分钟；`,
      `4. 可选时间严格限定以下 ${intent.reservableTimes?.length ?? 0} 个时段：${(intent.reservableTimes ?? []).map((s) => `${s.startTime}至${s.endTime}`).join('、')}；`,
      `5. 应聘者预约通知方式选择：外呼(3)（预约成功后邮件+短信通知）。`
    ]
    if (intent.extraInstruction) parts.push(`补充说明：${intent.extraInstruction}`)
    return parts.join('\n')
  }

  const parts = [
    `请为${intent.jobTitle ? `「${intent.jobTitle}」职位` : '目标职位'}下的候选人${intent.candidateName ? `「${intent.candidateName}」` : ''}（applyId: ${intent.applyId}）发起求职意向/信息收集智能外呼：`
  ]
  if (intent.templateName || intent.templateId) {
    parts.push(
      `使用已启用的外呼模板：${intent.templateName ?? ''}${intent.templateId ? `（templateId: ${intent.templateId}）` : ''}。`
    )
  }
  if (intent.extraInstruction) parts.push(`补充说明：${intent.extraInstruction}`)
  return parts.join('\n')
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export class BeisenMavensPhoneService {
  private readonly stateDir: string
  private readonly sessionFilePath: string
  private readonly ledgerDir: string
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly nowFn: () => number
  private readonly hostFingerprint?: string
  private readonly ignoreHostMismatch: boolean
  private readonly timeoutMs: number
  private readonly streamTimeoutMs: number

  private readonly quarkPolicies = new Map<string, CachedQuarkPolicy>()
  private readonly confirmTokens = new Map<string, IssuedConfirmToken>()
  private readonly continueTokens = new Map<string, IssuedContinueToken>()

  constructor(options: BeisenMavensPhoneServiceOptions = {}) {
    this.stateDir = options.stateDir ?? defaultBeisenWebStateDir()
    this.sessionFilePath = options.sessionFilePath ?? defaultBeisenWebSessionPath(this.stateDir)
    this.ledgerDir = options.ledgerDir ?? defaultBeisenPhoneLedgerDir(this.stateDir)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.nowFn = options.nowFn ?? (() => Date.now())
    this.hostFingerprint = options.hostFingerprint
    this.ignoreHostMismatch = Boolean(options.ignoreHostMismatch)
    this.timeoutMs = Math.max(2_000, options.timeoutMs ?? 25_000)
    this.streamTimeoutMs = Math.max(5_000, options.streamTimeoutMs ?? 180_000)
  }

  getLedgerDir(): string {
    return this.ledgerDir
  }

  getSessionFilePath(): string {
    return this.sessionFilePath
  }

  /** Exposed strictly for unit test inspection of per-app Quark strategy isolation. */
  getCachedQuarkPolicyApps(): string[] {
    return [...this.quarkPolicies.values()].map((p) => p.app)
  }

  private async loadSessionReadOnly(): Promise<BeisenWebSessionFileData> {
    const loaded = await readBeisenWebSessionFile(this.sessionFilePath, {
      expectedHostFingerprint: this.hostFingerprint ?? computeHostFingerprint(),
      ignoreHostMismatch: this.ignoreHostMismatch
    })
    if (!loaded || loaded.cookies.length === 0) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '未检测到有效的北森个人登录态会话快照。',
        RELOGIN_REMEDIATION
      )
    }
    assertQuarkRuntimeHealthy(loaded.quarkRuntimeCheck)
    const tid = Number(loaded.identity.tenantId)
    const uid = Number(loaded.identity.operatorUserId)
    if (!Number.isSafeInteger(tid) || tid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森个人会话快照缺少有效 tenantId 或 operatorUserId。',
        RELOGIN_REMEDIATION
      )
    }
    // Deep clone so in-memory Set-Cookie deltas NEVER mutate caller or disk state
    return structuredClone(loaded)
  }

  private async rawRequest(
    session: BeisenWebSessionFileData,
    url: URL,
    options: { method?: 'GET' | 'POST'; body?: string; stream?: boolean } = {}
  ): Promise<{ status: number; response: Response; json?: Record<string, unknown> }> {
    if (url.origin !== BEISEN_WEB_ORIGIN) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `安全拦截：禁止向非 ${BEISEN_WEB_ORIGIN} 域发起北森 Mavens 请求。`
      )
    }
    const now = this.nowFn()
    const cookie = buildCookieHeader(session.cookies, url, now)
    if (!cookie) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '当前请求缺少可用的 italent.cn 登录 Cookie。',
        RELOGIN_REMEDIATION
      )
    }

    const method = options.method ?? 'GET'
    const stream = Boolean(options.stream)
    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), {
        method,
        headers: {
          accept: stream ? 'text/event-stream' : 'application/json, text/plain, */*',
          'x-sourced-by': 'ajax',
          origin: BEISEN_WEB_ORIGIN,
          referer: session.referer || `${BEISEN_WEB_ORIGIN}/`,
          'user-agent': session.userAgent,
          user_id: String(session.identity.operatorUserId),
          tenant_id: String(session.identity.tenantId),
          cookie,
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' })
        },
        body: options.body,
        redirect: 'error',
        signal: AbortSignal.timeout(stream ? this.streamTimeoutMs : this.timeoutMs)
      })
    } catch {
      throw new BeisenWebProtocolError(
        method === 'POST' ? 'BEISEN_WEB_OUTCOME_UNKNOWN' : 'BEISEN_WEB_TRANSPORT_ERROR',
        method === 'POST'
          ? '北森 Mavens 写请求超时或连接中断，已按 0 重试策略停止；请先只读回读历史与异步任务状态。'
          : '北森 Mavens 只读请求网络超时或连接中断。'
      )
    }

    // In-memory cookie delta only (NEVER writes back to session.json or Electron partition)
    ;(session as unknown as { cookies: BeisenNormalizedCookie[] }).cookies =
      applyInMemorySetCookieDelta(session.cookies, response, this.nowFn())

    if (response.status === 401 || response.status === 403 || response.status === 412) {
      this.quarkPolicies.clear()
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        `北森个人会话鉴权或 Quark 签名被拒（HTTP ${response.status}），已 0 重试秒停。`,
        RELOGIN_REMEDIATION
      )
    }
    if (!response.ok) {
      throw new BeisenWebProtocolError(
        'BEISEN_MAVENS_HTTP_ERROR',
        `北森 Mavens 接口返回 HTTP ${response.status}。`
      )
    }

    if (stream) {
      const ct = response.headers.get('content-type') ?? ''
      if (!ct.toLowerCase().includes('text/event-stream')) {
        throw new BeisenWebProtocolError(
          'BEISEN_WEB_AUTH_EXPIRED',
          '北森 Mavens 未返回 text/event-stream 流，个人会话可能已过期。',
          RELOGIN_REMEDIATION
        )
      }
      return { status: response.status, response }
    }

    const text = await response.text()
    const trimmed = text.trim()
    if (!trimmed || trimmed.startsWith('<')) {
      this.quarkPolicies.clear()
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '北森返回非 JSON 登录页响应，个人会话已过期。',
        RELOGIN_REMEDIATION
      )
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>
    } catch {
      throw new BeisenWebProtocolError(
        'BEISEN_MAVENS_NON_JSON',
        '北森 Mavens 返回无法解析的非 JSON 响应。'
      )
    }

    return { status: response.status, response, json: parsed }
  }

  async ensureQuarkPolicy(
    session: BeisenWebSessionFileData,
    app: 'AIIntelligent' | 'Recruitment'
  ): Promise<QuarkTablePatch> {
    assertQuarkRuntimeHealthy(session.quarkRuntimeCheck)
    const tenantId = Number(session.identity.tenantId)
    const operatorUserId = Number(session.identity.operatorUserId)
    const cacheKey = `${app}:${tenantId}:${operatorUserId}`
    const now = this.nowFn()
    const cached = this.quarkPolicies.get(cacheKey)
    if (cached && now + 5_000 < cached.expiresAt) {
      return cached.tablePatch
    }

    const keyUrl = new URL(BEISEN_MAVENS_ROUTES.quarkKey, BEISEN_WEB_ORIGIN)
    keyUrl.searchParams.set('tid', String(tenantId))
    keyUrl.searchParams.set('uid', String(operatorUserId))
    keyUrl.searchParams.set('_t', String(now))
    keyUrl.searchParams.set('a', app)
    keyUrl.searchParams.set('u', '1')

    const keyRes = await this.rawRequest(session, keyUrl, { method: 'GET' })
    const keyCode = keyRes.json?.code ?? keyRes.json?.Code
    if (keyCode !== 200 && keyCode !== '200') {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_QUARK_DRIFT',
        `北森 /quark/s/k (${app}) 返回异常业务码 ${String(keyCode ?? 'MISSING')}。`
      )
    }
    const keyData = (keyRes.json?.data ?? keyRes.json?.Data) as Partial<QuarkKeyResponse> | undefined
    if (
      !keyData ||
      String(keyData.tid) !== String(tenantId) ||
      String(keyData.uid) !== String(operatorUserId)
    ) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_IDENTITY_MISMATCH',
        '北森 Quark 策略返回身份（uid/tid）与当前登录会话不一致，已熔断停止。',
        RELOGIN_REMEDIATION
      )
    }

    const tpUrl = new URL(BEISEN_MAVENS_ROUTES.quarkPolicy, BEISEN_WEB_ORIGIN)
    tpUrl.searchParams.set('v', String(keyData.vt ?? ''))
    tpUrl.searchParams.set('tid', String(tenantId))
    tpUrl.searchParams.set('uid', String(operatorUserId))
    tpUrl.searchParams.set('_t', String(this.nowFn()))

    const tpRes = await this.rawRequest(session, tpUrl, { method: 'GET' })
    const tpCode = tpRes.json?.code ?? tpRes.json?.Code
    if (tpCode !== 200 && tpCode !== '200') {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_QUARK_DRIFT',
        `北森 /quark/s/tp (${app}) 返回异常业务码 ${String(tpCode ?? 'MISSING')}。`
      )
    }
    const tpData = (tpRes.json?.data ?? tpRes.json?.Data) as Partial<QuarkPolicyResponse> | undefined
    const tablePatch = decodeQuarkPolicy(keyData, tpData)
    const ttlMs = computeQuarkPolicyTtlMs({ tl: Number(keyData.tl) }, tablePatch)

    this.quarkPolicies.set(cacheKey, {
      app,
      tenantId,
      operatorUserId,
      tablePatch,
      expiresAt: this.nowFn() + ttlMs
    })
    return tablePatch
  }

  private async signedRequest<T = unknown>(
    session: BeisenWebSessionFileData,
    route: string,
    options: {
      app?: 'AIIntelligent' | 'Recruitment'
      agentCode?: 'AIRecruiter' | null
      query?: Record<string, string | number | undefined>
      body?: Record<string, unknown>
    } = {}
  ): Promise<T> {
    const app = options.app ?? 'AIIntelligent'
    const tablePatch = await this.ensureQuarkPolicy(session, app)
    const url = new URL(route, BEISEN_WEB_ORIGIN)
    const method: 'GET' | 'POST' = options.body === undefined ? 'GET' : 'POST'

    if (options.agentCode) {
      url.searchParams.set('agentCode', options.agentCode)
    }
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
    url.searchParams.set('_qsrcapp', app)
    if (method === 'GET') {
      url.searchParams.set('__t', String(this.nowFn()))
    }

    const serialized = options.body === undefined ? undefined : JSON.stringify(options.body)
    const sig = signQuarkRequest({
      userid: Number(session.identity.operatorUserId),
      tenantid: Number(session.identity.tenantId),
      tablePatch,
      uri: url.pathname,
      search: url.searchParams,
      body: serialized,
      rule: session.quarkRuntimeCheck.rule,
      hookOverride: session.quarkRuntimeCheck.hookOverride
    })
    url.searchParams.set('quark_s', sig)

    const res = await this.rawRequest(session, url, { method, body: serialized })
    const raw = res.json ?? {}
    const code = raw.code ?? raw.Code
    const okCodes = app === 'AIIntelligent' ? ['0', 0] : [200, '200', 1, '1', 0, '0']
    if (!okCodes.includes(code as string | number)) {
      const msg = sanitizeBeisenPhoneText(String(raw.message ?? raw.Message ?? ''))
      throw new BeisenWebProtocolError(
        `BEISEN_MAVENS_BIZ_${String(code ?? 'MISSING').replace(/[^a-zA-Z0-9_-]/g, '')}`,
        `北森接口返回业务错误（code=${String(code ?? 'MISSING')}${msg ? `: ${msg}` : ''}）。`
      )
    }
    return (raw.data ?? raw.Data) as T
  }

  private async signedStream(
    session: BeisenWebSessionFileData,
    route: string,
    body: Record<string, unknown>,
    query: Record<string, string | number | undefined> = {}
  ): Promise<MavensChatStreamResult> {
    const tablePatch = await this.ensureQuarkPolicy(session, 'AIIntelligent')
    const url = new URL(route, BEISEN_WEB_ORIGIN)
    url.searchParams.set('agentCode', 'AIRecruiter')
    url.searchParams.set('shadow_context', 'undefined')
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) url.searchParams.set(k, String(v))
    }
    url.searchParams.set('_qsrcapp', 'AIIntelligent')

    const serialized = JSON.stringify(body)
    const sig = signQuarkRequest({
      userid: Number(session.identity.operatorUserId),
      tenantid: Number(session.identity.tenantId),
      tablePatch,
      uri: url.pathname,
      search: url.searchParams,
      body: serialized,
      rule: session.quarkRuntimeCheck.rule,
      hookOverride: session.quarkRuntimeCheck.hookOverride
    })
    url.searchParams.set('quark_s', sig)

    const { response } = await this.rawRequest(session, url, {
      method: 'POST',
      body: serialized,
      stream: true
    })

    const reader = response.body?.getReader()
    if (!reader) {
      return {
        taskId: String(body.taskId ?? ''),
        conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
        text: '',
        status: 'outcome_unknown',
        completed: false,
        retryAllowed: false,
        toolCalls: [],
        eventCount: 0
      }
    }

    let text = ''
    let conversationId: string | null =
      typeof body.conversationId === 'string' ? body.conversationId : null
    let status: MavensChatStreamResult['status'] = 'streaming'
    let completed = false
    let reason: string | undefined
    let questions: unknown
    let reconnectInfo: MavensChatStreamResult['reconnectInfo'] = null
    let eventCount = 0
    let lastEventId: string | undefined
    let terminal = false
    const toolCalls: MavensChatStreamResult['toolCalls'] = []

    const parser = new MavensSseParser((frame) => {
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(frame.data) as Record<string, unknown>
      } catch {
        throw new BeisenWebProtocolError('BEISEN_MAVENS_INVALID_SSE_JSON', '北森 SSE 帧 JSON 非法。')
      }
      const ev = interpretMavensSseEvent(parsed)
      eventCount += 1
      if (frame.id) lastEventId = frame.id
      if (ev.conversationId) conversationId = ev.conversationId
      if (ev.type === 'text' && ev.text) {
        text += ev.text
      } else if (
        (ev.type === 'tool_call' || ev.type === 'tool_call_error') &&
        typeof ev.toolName === 'string'
      ) {
        toolCalls.push({
          kind: ev.type,
          toolName: ev.toolName,
          arguments: ev.arguments,
          failed: ev.type === 'tool_call_error'
        })
      } else if (ev.type === 'long_task' && ev.conversationId) {
        reconnectInfo = {
          conversationId: ev.conversationId,
          longTaskId: ev.longTaskId
        }
        terminal = true
        status = 'paused'
        reason = ev.reason
      } else if (ev.type === 'paused' && ev.conversationId) {
        reconnectInfo = {
          conversationId: ev.conversationId,
          sseId: ev.sseId
        }
        terminal = true
        status = 'paused'
        reason = ev.reason
      } else if (ev.type === 'input_required') {
        terminal = true
        status = 'input_required'
        reason = ev.reason
        questions = ev.questions
      } else if (ev.type === 'done') {
        terminal = true
        status = 'done'
        completed = ev.completed
        reason = ev.reason
      } else if (ev.type === 'error') {
        terminal = true
        status = 'error'
        reason = ev.reason ?? ev.state
      }
    })

    try {
      while (!terminal) {
        const { done, value } = await reader.read()
        if (done) {
          parser.finish()
          break
        }
        parser.push(value)
      }
    } catch {
      return {
        taskId: String(body.taskId ?? ''),
        conversationId,
        text: sanitizeBeisenPhoneText(text),
        status: 'outcome_unknown',
        completed: false,
        retryAllowed: false,
        reason: 'sse_stream_interrupted',
        reconnectInfo,
        toolCalls,
        eventCount,
        lastEventId
      }
    } finally {
      await reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }

    if (!terminal) {
      return {
        taskId: String(body.taskId ?? ''),
        conversationId,
        text: sanitizeBeisenPhoneText(text),
        status: 'outcome_unknown',
        completed: false,
        retryAllowed: false,
        reason: 'sse_ended_without_terminal_event',
        reconnectInfo,
        toolCalls,
        eventCount,
        lastEventId
      }
    }

    return {
      taskId: String(body.taskId ?? ''),
      conversationId,
      text: sanitizeBeisenPhoneText(text),
      status,
      completed,
      retryAllowed: false,
      reason,
      questions,
      reconnectInfo,
      toolCalls,
      eventCount,
      lastEventId
    }
  }

  /**
   * Executes an SSE stream and transparently handles bounded `Chat/Reconnect` when Mavens
   * pauses mid-generation due to `max_batch_duration`. Never retries on transport errors.
   */
  private async sendWithBoundedReconnect(
    session: BeisenWebSessionFileData,
    route: string,
    body: Record<string, unknown>,
    maxReconnects = 2
  ): Promise<MavensChatStreamResult> {
    let current = await this.signedStream(session, route, body)
    let accumText = current.text
    const allTools = [...current.toolCalls]
    let totalEvents = current.eventCount

    for (let attempt = 0; attempt < maxReconnects; attempt += 1) {
      if (
        current.status !== 'paused' ||
        current.reason !== 'max_batch_duration' ||
        !current.reconnectInfo?.conversationId
      ) {
        break
      }
      const next = await this.signedStream(session, BEISEN_MAVENS_ROUTES.reconnect, {
        agentCode: 'AIRecruiter',
        taskId: current.taskId,
        content: [],
        conversation_variables: {},
        task_variables: {},
        conversationId: current.reconnectInfo.conversationId,
        ...(current.reconnectInfo.sseId !== undefined
          ? { sseId: current.reconnectInfo.sseId }
          : {})
      })
      accumText = [accumText, next.text].filter(Boolean).join('')
      allTools.push(...next.toolCalls)
      totalEvents += next.eventCount
      current = {
        ...next,
        text: accumText,
        toolCalls: allTools,
        eventCount: totalEvents
      }
    }

    return current
  }

  private async reserveLedgerOperation(
    operationId: string,
    action: BeisenPhoneLedgerEntry['action'],
    intentHash: string,
    taskId: string | null = null,
    conversationId: string | null = null
  ): Promise<string> {
    if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId.trim())) {
      throw new BeisenWebProtocolError(
        'STABLE_OPERATION_ID_REQUIRED',
        '写操作必须提供稳定 operationId（8–100 位字母、数字、下划线或短横线），禁止失败后换 ID 重试。'
      )
    }
    const cleanOpId = operationId.trim()
    await fs.mkdir(this.ledgerDir, { recursive: true, mode: 0o700 })
    await fs.chmod(this.ledgerDir, 0o700).catch(() => undefined)

    const filePath = path.join(this.ledgerDir, `${cleanOpId}.json`)
    const nowIso = new Date(this.nowFn()).toISOString()
    const entry: BeisenPhoneLedgerEntry = {
      schemaVersion: 1,
      operationId: cleanOpId,
      action,
      intentHash,
      taskId,
      conversationId,
      asyncTaskId: null,
      status: 'outcome_unknown',
      retryAllowed: false,
      attemptedAt: nowIso,
      updatedAt: nowIso,
      errorCode: null
    }
    try {
      const handle = await fs.open(filePath, 'wx', 0o600)
      try {
        await handle.writeFile(`${JSON.stringify(entry, null, 2)}\n`, 'utf8')
        await handle.sync().catch(() => undefined)
      } finally {
        await handle.close()
      }
      await fs.chmod(filePath, 0o600).catch(() => undefined)
      return filePath
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new BeisenWebProtocolError(
          'OPERATION_ALREADY_ATTEMPTED_READ_HISTORY',
          `operationId「${cleanOpId}」已登记执行记录，按 0 重试防重红线拒绝重复发送；请先调用 recruit_beisen_phone_readback / status 回读真实状态。`
        )
      }
      throw err
    }
  }

  private async updateLedgerOperation(
    filePath: string,
    patch: Partial<Omit<BeisenPhoneLedgerEntry, 'schemaVersion' | 'operationId' | 'attemptedAt'>>
  ): Promise<void> {
    const raw = await fs.readFile(filePath, 'utf8')
    const current = JSON.parse(raw) as BeisenPhoneLedgerEntry
    const next: BeisenPhoneLedgerEntry = {
      ...current,
      ...patch,
      updatedAt: new Date(this.nowFn()).toISOString()
    }
    await writeJsonFileAtomically0600(filePath, next)
  }

  private async listAsyncTasksForTask(
    session: BeisenWebSessionFileData,
    taskId: string
  ): Promise<MavensAsyncTaskItem[]> {
    const data = await this.signedRequest<{ items?: MavensAsyncTaskItem[] }>(
      session,
      BEISEN_MAVENS_ROUTES.asyncTasks,
      {
        app: 'AIIntelligent',
        agentCode: 'AIRecruiter',
        body: {
          taskId,
          statusList: [...BEISEN_MAVENS_ASYNC_STATUSES],
          pageSize: 100,
          sortCursor: null
        }
      }
    )
    return Array.isArray(data?.items)
      ? data.items.map((item) => ({
          ...item,
          label: item.label ? sanitizeBeisenPhoneText(item.label) : null,
          errorMessage: item.errorMessage ? sanitizeBeisenPhoneText(item.errorMessage) : null,
          viewResultPrompt: item.viewResultPrompt
            ? sanitizeBeisenPhoneText(item.viewResultPrompt)
            : null,
          customStatusText: item.customStatusText
            ? sanitizeBeisenPhoneText(item.customStatusText)
            : null
        }))
      : []
  }

  private async fetchFullTaskHistory(
    session: BeisenWebSessionFileData,
    taskId: string
  ): Promise<Array<Record<string, unknown>>> {
    const allItems: Array<Record<string, unknown>> = []
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    for (let page = 0; page < 10; page += 1) {
      const data = await this.signedRequest<{
        items?: Array<Record<string, unknown>>
        isLastData?: boolean
        sortCursor?: string
      }>(session, BEISEN_MAVENS_ROUTES.history, {
        app: 'AIIntelligent',
        agentCode: 'AIRecruiter',
        query: { taskId, pageSize: 20, ...(cursor ? { cursor } : {}) }
      })
      if (Array.isArray(data?.items)) {
        allItems.push(...data.items)
      }
      if (data?.isLastData || !data?.sortCursor || seenCursors.has(data.sortCursor)) {
        break
      }
      cursor = data.sortCursor
      seenCursors.add(cursor)
    }
    return allItems
  }

  private extractCachedResultText(
    historyItems: readonly Record<string, unknown>[],
    viewResultPrompt: string | null | undefined
  ): string | null {
    const targetPrompt = (viewResultPrompt ?? '').trim()
    for (let i = historyItems.length - 1; i >= 0; i -= 1) {
      const turn = historyItems[i]
      if (!turn || turn.status !== 'completed') continue
      const messageParts = Array.isArray(turn.messageParts)
        ? (turn.messageParts as Array<Record<string, unknown>>)
        : []
      const userPrompt = messageParts
        .map((p) => (typeof p?.content === 'string' ? p.content.trim() : ''))
        .join('')
      const turnMessages = Array.isArray(turn.turnMessages)
        ? (turn.turnMessages as Array<Record<string, unknown>>)
        : []
      const assistantText = turnMessages
        .filter((m) => m?.role === 'assistant' && m?.messageKind === 'content')
        .flatMap((m) =>
          Array.isArray(m.content) ? (m.content as Array<Record<string, unknown>>) : []
        )
        .map((p) => (typeof p?.content === 'string' ? p.content : ''))
        .join('\n')
        .trim()

      if (!assistantText) continue
      if (targetPrompt && userPrompt === targetPrompt) {
        return assistantText
      }
      if (
        !targetPrompt &&
        (assistantText.includes('外呼状态') ||
          assistantText.includes('通话状态') ||
          assistantText.includes('通话摘要'))
      ) {
        return assistantText
      }
    }
    return null
  }

  /**
   * 100% READ-ONLY health check & recent outbound-call task status listing.
   */
  async getStatus(options: { maxTasks?: number } = {}): Promise<BeisenPhoneStatusResult> {
    const clock = getAsiaShanghaiClock(this.nowFn())
    try {
      const session = await this.loadSessionReadOnly()
      const agents = await this.signedRequest<Array<Record<string, unknown>>>(
        session,
        BEISEN_MAVENS_ROUTES.agents,
        { app: 'AIIntelligent', agentCode: null }
      )
      const aiRecruiter = Array.isArray(agents)
        ? agents.find((a) => a?.id === 'AIRecruiter' || a?.name === 'AIRecruiter')
        : null
      const agentRes =
        aiRecruiter?.agentResource && typeof aiRecruiter.agentResource === 'object'
          ? (aiRecruiter.agentResource as Record<string, unknown>)
          : null

      const skills = await this.signedRequest<Array<Record<string, unknown>>>(
        session,
        BEISEN_MAVENS_ROUTES.skills,
        { app: 'AIIntelligent', agentCode: 'AIRecruiter' }
      ).catch(() => [])

      const hasAutoInterviewSchedulerSkill =
        Array.isArray(skills) &&
        skills.some(
          (s) => s?.value === '/skill://auto-interview-scheduler' || s?.label === '自助约面'
        )

      const maxTasks = Math.max(1, Math.min(20, options.maxTasks ?? 8))
      const tasksData = await this.signedRequest<{ items?: MavensUserTaskSummary[] }>(
        session,
        BEISEN_MAVENS_ROUTES.userTasks,
        {
          app: 'AIIntelligent',
          agentCode: 'AIRecruiter',
          body: { pageSize: maxTasks }
        }
      )
      const rawItems = Array.isArray(tasksData?.items) ? tasksData.items.slice(0, maxTasks) : []
      const recentTasks: BeisenPhoneStatusResult['recentTasks'] = []
      for (const item of rawItems) {
        const sanitizedTitle = sanitizeBeisenPhoneText(String(item.title ?? ''))
        const looksPhoneRelated =
          /外呼|电话|约面|通话/.test(sanitizedTitle) || recentTasks.length < 3
        const asyncTasks = looksPhoneRelated
          ? await this.listAsyncTasksForTask(session, item.taskId).catch(() => [])
          : []
        recentTasks.push({
          taskId: item.taskId,
          title: sanitizedTitle.slice(0, 120),
          logicStatus: String(item.logicStatus ?? ''),
          lastSessionTime: item.lastSessionTime ?? null,
          asyncTasks
        })
      }

      return {
        ok: Boolean(aiRecruiter),
        loggedIn: true,
        tenantId: session.identity.tenantId,
        operatorUserId: session.identity.operatorUserId,
        operatorName: session.identity.operatorName,
        aiRecruiterAccessible: Boolean(aiRecruiter),
        runtimeVersion: typeof agentRes?.version === 'string' ? agentRes.version : null,
        skillCount: Array.isArray(skills) ? skills.length : 0,
        hasAutoInterviewSchedulerSkill,
        withinCallingWindow: clock.withinCallingWindow,
        currentAsiaShanghaiTime: clock.formatted,
        recentTasks,
        errorCode: aiRecruiter ? null : 'BEISEN_MAVENS_AGENT_UNAVAILABLE',
        remediation: aiRecruiter ? null : '当前北森账号无 AIRecruiter 智能体权限。'
      }
    } catch (err) {
      const protoErr = err instanceof BeisenWebProtocolError ? err : null
      return {
        ok: false,
        loggedIn: false,
        tenantId: null,
        operatorUserId: null,
        operatorName: null,
        aiRecruiterAccessible: false,
        runtimeVersion: null,
        skillCount: 0,
        hasAutoInterviewSchedulerSkill: false,
        withinCallingWindow: clock.withinCallingWindow,
        currentAsiaShanghaiTime: clock.formatted,
        recentTasks: [],
        errorCode: protoErr?.code ?? 'BEISEN_MAVENS_STATUS_FAILED',
        remediation: sanitizeBeisenPhoneText(
          protoErr?.remediation ?? (err instanceof Error ? err.message : String(err))
        )
      }
    }
  }

  /**
   * Read-only first call result readback:
   * 1) Always checks GetAsyncTaskListByCursor + GetTaskHistoryV2 purely read-only first.
   * 2) If history already has the viewResultPrompt turn, returns immediately with 0 writes!
   * 3) Only when CompletedUnread/CompletedRead & missing from history & allowFetchResult !== false,
   *    executes ONE idempotent viewResultPrompt Chat/Chat pull (NEVER redials).
   */
  async readback(input: BeisenPhoneReadbackInput): Promise<BeisenPhoneReadbackResult> {
    const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (!taskId || !GUID_RE.test(taskId)) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_PREFLIGHT_FAILED',
        '回读外呼结果失败：taskId 必须为合法的北森 Mavens 会话 GUID。'
      )
    }
    const session = await this.loadSessionReadOnly()
    const asyncTasks = await this.listAsyncTasksForTask(session, taskId)
    const targetTask = input.asyncTaskId
      ? asyncTasks.find((t) => t.asyncTaskId === input.asyncTaskId) ?? null
      : asyncTasks[0] ?? null

    const historyItems = await this.fetchFullTaskHistory(session, taskId)
    const cachedText = this.extractCachedResultText(historyItems, targetTask?.viewResultPrompt)
    if (cachedText) {
      return {
        ok: true,
        taskId,
        asyncTaskId: targetTask?.asyncTaskId ?? null,
        source: 'history_cache',
        writesPerformed: 0,
        logicalStatus: targetTask?.logicalStatus ?? null,
        customStatusText: targetTask?.customStatusText ?? null,
        label: targetTask?.label ?? null,
        startTime: targetTask?.startTime ?? null,
        endTime: targetTask?.endTime ?? null,
        callSummary: parseStructuredCallSummary(cachedText),
        asyncTasks,
        errorCode: null,
        remediation: null
      }
    }

    const isCompleted =
      targetTask !== null &&
      (targetTask.logicalStatus === 'CompletedUnread' ||
        targetTask.logicalStatus === 'CompletedRead')

    if (!isCompleted || !targetTask.viewResultPrompt || input.allowFetchResult === false) {
      return {
        ok: true,
        taskId,
        asyncTaskId: targetTask?.asyncTaskId ?? null,
        source: 'async_status_only',
        writesPerformed: 0,
        logicalStatus: targetTask?.logicalStatus ?? null,
        customStatusText: targetTask?.customStatusText ?? null,
        label: targetTask?.label ?? null,
        startTime: targetTask?.startTime ?? null,
        endTime: targetTask?.endTime ?? null,
        callSummary: null,
        asyncTasks,
        errorCode: targetTask?.errorMessage ? 'BEISEN_PHONE_ASYNC_ERROR' : null,
        remediation: targetTask?.errorMessage ?? null
      }
    }

    // Single idempotent viewResultPrompt pull (NEVER redials; strictly bound to asyncTaskId)
    const opId =
      input.operationId?.trim() ||
      `rb_${targetTask.asyncTaskId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 32)}`
    const intentHash = createHash('sha256')
      .update(JSON.stringify({ taskId, asyncTaskId: targetTask.asyncTaskId, prompt: targetTask.viewResultPrompt }))
      .digest('hex')
    const ledgerPath = await this.reserveLedgerOperation(opId, 'readback', intentHash, taskId)

    try {
      const streamResult = await this.sendWithBoundedReconnect(session, BEISEN_MAVENS_ROUTES.chat, {
        agentCode: 'AIRecruiter',
        taskId,
        asyncTaskId: targetTask.asyncTaskId,
        content: [{ text: targetTask.viewResultPrompt, type: 'text' }],
        conversation_variables: {},
        task_variables: {}
      })
      const ok = streamResult.status === 'done'
      await this.updateLedgerOperation(ledgerPath, {
        conversationId: streamResult.conversationId,
        asyncTaskId: targetTask.asyncTaskId,
        status: ok ? 'completed' : streamResult.status === 'outcome_unknown' ? 'outcome_unknown' : 'failed',
        errorCode: ok ? null : streamResult.reason ?? 'READBACK_FAILED'
      })
      return {
        ok,
        taskId,
        asyncTaskId: targetTask.asyncTaskId,
        source: 'view_result_prompt',
        writesPerformed: 1,
        logicalStatus: targetTask.logicalStatus,
        customStatusText: targetTask.customStatusText ?? null,
        label: targetTask.label ?? null,
        startTime: targetTask.startTime ?? null,
        endTime: targetTask.endTime ?? null,
        callSummary: streamResult.text ? parseStructuredCallSummary(streamResult.text) : null,
        asyncTasks,
        errorCode: ok ? null : streamResult.reason ?? 'READBACK_FAILED',
        remediation: ok ? null : '结果拉取未到达完成态，请先查历史记录，切勿重复提交。'
      }
    } catch (err) {
      const code = err instanceof BeisenWebProtocolError ? err.code : 'BEISEN_PHONE_READBACK_ERROR'
      await this.updateLedgerOperation(ledgerPath, {
        status: code === 'BEISEN_WEB_OUTCOME_UNKNOWN' ? 'outcome_unknown' : 'failed',
        errorCode: code
      }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Stage 1 (Preview): 0 Mavens writes, deterministic Hybrid-Preflight + calling window check +
   * 5-minute TTL confirmToken bound to exact intentHash.
   */
  async previewCall(input: BeisenPhonePreviewInput): Promise<BeisenPhoneCallResult> {
    const clock = assertWithinCallingWindow(this.nowFn())
    const intent = normalizeAndValidateIntent(input)

    let tenantId: number | null = null
    let operatorUserId: number | null = null
    const preflightSummary: Record<string, unknown> = {
      applyId: intent.applyId,
      scenario: intent.scenario,
      slotCount: intent.reservableTimes?.length ?? 0,
      callingWindowCheckedAt: clock.formatted
    }

    if (!input.skipLivePreflight) {
      const session = await this.loadSessionReadOnly()
      tenantId = session.identity.tenantId
      operatorUserId = session.identity.operatorUserId
      try {
        const extra = await this.signedRequest<unknown>(
          session,
          BEISEN_MAVENS_ROUTES.applyExtraDetail,
          {
            app: 'Recruitment',
            agentCode: null,
            query: { applyId: intent.applyId }
          }
        )
        const first = Array.isArray(extra)
          ? (extra[0] as Record<string, unknown> | undefined)
          : extra && typeof extra === 'object'
            ? (extra as Record<string, unknown>)
            : undefined
        if (first && typeof first.LockedJobName === 'string' && first.LockedJobName.trim()) {
          preflightSummary.lockedJobName = sanitizeBeisenPhoneText(first.LockedJobName.trim())
        }
        preflightSummary.applyVerifiedReadOnly = true
      } catch (err) {
        if (
          err instanceof BeisenWebProtocolError &&
          (err.code === 'BEISEN_WEB_AUTH_EXPIRED' || err.code === 'BEISEN_WEB_QUARK_DRIFT')
        ) {
          throw err
        }
        preflightSummary.applyVerifiedReadOnly = false
      }
    }

    const intentHash = computeBeisenPhoneIntentHash(intent)
    const token = `bpc_${randomBytes(18).toString('hex')}`
    const expiresAt = this.nowFn() + BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS
    this.confirmTokens.set(token, {
      token,
      intentHash,
      tenantId,
      operatorUserId,
      expiresAt
    })

    // Prune expired tokens opportunistically
    const now = this.nowFn()
    for (const [k, v] of this.confirmTokens) {
      if (v.expiresAt <= now) this.confirmTokens.delete(k)
    }

    const confirmationCard = buildConfirmationCard(intent, preflightSummary, clock.formatted)
    return {
      ok: true,
      action: 'preview',
      status: 'preview_ready',
      retryAllowed: false,
      operationId: null,
      confirmToken: token,
      confirmExpiresAt: new Date(expiresAt).toISOString(),
      continueToken: null,
      confirmationMode: null,
      confirmationCard,
      questions: null,
      taskId: null,
      conversationId: null,
      asyncTaskId: null,
      asyncTaskStatus: null,
      assistantMessage: null,
      preflightSummary,
      blockedCode: null,
      blockedReason: null
    }
  }

  /**
   * Stage 2 (Execute): requires confirmedByUser=true + valid unexpired confirmToken matching exact
   * intentHash + stable operationId. Writes 0600 wx ledger BEFORE network. Never auto-answers if
   * Mavens pauses for confirmation.
   */
  async executeCall(input: BeisenPhoneExecuteInput): Promise<BeisenPhoneCallResult> {
    assertWithinCallingWindow(this.nowFn())
    if (input.confirmedByUser !== true) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONFIRMATION_REQUIRED',
        '安全红线：发起 AI 电话外呼必须经 HR 明确确认（confirmedByUser: true），请先调用 preview 获取确认卡。'
      )
    }
    const intent = normalizeAndValidateIntent(input)
    const intentHash = computeBeisenPhoneIntentHash(intent)

    const token = typeof input.confirmToken === 'string' ? input.confirmToken.trim() : ''
    const issued = token ? this.confirmTokens.get(token) : undefined
    if (!issued || !safeTokenEquals(issued.token, token)) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONFIRM_TOKEN_INVALID',
        '安全红线：confirmToken 无效或不存在，请先重新调用 preview 生成确认卡。'
      )
    }
    if (this.nowFn() > issued.expiresAt) {
      this.confirmTokens.delete(token)
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONFIRM_TOKEN_EXPIRED',
        '安全红线：confirmToken 已超过 5 分钟有效期，请重新 preview 并获 HR 确认。'
      )
    }
    if (!safeTokenEquals(issued.intentHash, intentHash)) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONFIRM_TOKEN_MISMATCH',
        '安全红线：执行参数与 preview 确认卡哈希不一致（疑似篡改），已拦截，请重新 preview。'
      )
    }

    const opId = typeof input.operationId === 'string' ? input.operationId.trim() : ''
    const session = await this.loadSessionReadOnly()
    if (
      issued.tenantId !== null &&
      issued.operatorUserId !== null &&
      (issued.tenantId !== session.identity.tenantId ||
        issued.operatorUserId !== session.identity.operatorUserId)
    ) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_IDENTITY_MISMATCH',
        '当前北森登录身份与 preview 预览时不一致，已拦截执行。'
      )
    }

    // Consume confirmToken single-use AND reserve wx 0600 ledger BEFORE any Mavens network write
    this.confirmTokens.delete(token)
    const ledgerPath = await this.reserveLedgerOperation(opId, 'execute', intentHash)

    let taskId: string | null = null
    try {
      const created = await this.signedRequest<{ taskId?: string }>(
        session,
        BEISEN_MAVENS_ROUTES.createTask,
        {
          app: 'AIIntelligent',
          agentCode: 'AIRecruiter',
          body: {}
        }
      )
      taskId = typeof created?.taskId === 'string' ? created.taskId : null
      if (!taskId) {
        throw new BeisenWebProtocolError(
          'BEISEN_MAVENS_CREATE_TASK_FAILED',
          '北森 Mavens 创建会话失败（未返回 taskId）。'
        )
      }
      await this.updateLedgerOperation(ledgerPath, { taskId })

      const prompt = buildExecutionPrompt(intent)
      const streamRes = await this.sendWithBoundedReconnect(session, BEISEN_MAVENS_ROUTES.chat, {
        agentCode: 'AIRecruiter',
        taskId,
        content: [{ text: prompt, type: 'text' }],
        conversation_variables: {},
        task_variables: {}
      })

      return await this.finalizeExecutionStream({
        action: 'execute',
        operationId: opId,
        ledgerPath,
        session,
        taskId,
        streamRes
      })
    } catch (err) {
      const code = err instanceof BeisenWebProtocolError ? err.code : 'BEISEN_PHONE_EXECUTE_ERROR'
      await this.updateLedgerOperation(ledgerPath, {
        taskId,
        status: code === 'BEISEN_WEB_OUTCOME_UNKNOWN' ? 'outcome_unknown' : 'failed',
        errorCode: code
      }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Explicit HR-confirmed continuation when Mavens returned `needs_confirmation`
   * (`ask_user_question` -> Chat/Continue with behavior:"allow"; plain-text -> Chat/Chat).
   */
  async continueCall(input: BeisenPhoneContinueInput): Promise<BeisenPhoneCallResult> {
    assertWithinCallingWindow(this.nowFn())
    if (input.confirmedByUser !== true) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONFIRMATION_REQUIRED',
        '安全红线：继续待确认外呼必须经 HR 明确确认（confirmedByUser: true），严禁自动代答。'
      )
    }

    const continueToken = typeof input.continueToken === 'string' ? input.continueToken.trim() : ''
    const issued = continueToken ? this.continueTokens.get(continueToken) : undefined
    if (!issued || !safeTokenEquals(issued.token, continueToken)) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONTINUE_TOKEN_INVALID',
        'continueToken 无效或已失效，请先回读会话状态后再决定是否重新发起。'
      )
    }
    if (this.nowFn() > issued.expiresAt) {
      this.continueTokens.delete(continueToken)
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONTINUE_TOKEN_EXPIRED',
        'continueToken 已过期，请先回读会话状态。'
      )
    }
    if (
      (input.taskId && input.taskId.trim() !== issued.taskId) ||
      (input.conversationId && input.conversationId.trim() !== issued.conversationId)
    ) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_CONTINUE_TOKEN_MISMATCH',
        '传入的 taskId / conversationId 与 continueToken 绑定上下文不匹配。'
      )
    }

    const opId = typeof input.operationId === 'string' ? input.operationId.trim() : ''
    const session = await this.loadSessionReadOnly()
    const intentHash = createHash('sha256')
      .update(
        JSON.stringify({
          taskId: issued.taskId,
          conversationId: issued.conversationId,
          mode: issued.confirmationMode,
          answers: input.answers ?? null,
          replyText: input.replyText ?? null
        })
      )
      .digest('hex')

    this.continueTokens.delete(continueToken)
    const ledgerPath = await this.reserveLedgerOperation(
      opId,
      'continue',
      intentHash,
      issued.taskId,
      issued.conversationId
    )

    try {
      let streamRes: MavensChatStreamResult
      if (issued.confirmationMode === 'ask_user_question') {
        const answers = Array.isArray(input.answers) ? input.answers : []
        if (answers.length === 0) {
          throw new BeisenWebProtocolError(
            'BEISEN_PHONE_ANSWERS_REQUIRED',
            'ask_user_question 模式续传必须提供 HR 明确回答（answers 数组）。'
          )
        }
        const questionsObj =
          issued.questions && typeof issued.questions === 'object'
            ? (issued.questions as Record<string, unknown>)
            : {}
        const continuePayload = JSON.stringify({
          behavior: 'allow',
          updateInput: {
            questions: questionsObj.questions ?? issued.questions,
            answers: answers.map((a) => ({ [a.question]: a.answer }))
          }
        })
        streamRes = await this.sendWithBoundedReconnect(session, BEISEN_MAVENS_ROUTES.continue, {
          agentCode: 'AIRecruiter',
          taskId: issued.taskId,
          conversationId: issued.conversationId,
          content: [{ type: 'text', text: continuePayload }],
          conversation_variables: {},
          task_variables: {}
        })
      } else {
        const replyText =
          typeof input.replyText === 'string' && input.replyText.trim()
            ? input.replyText.trim()
            : '确认以上信息无误，请立即执行。'
        streamRes = await this.sendWithBoundedReconnect(session, BEISEN_MAVENS_ROUTES.chat, {
          agentCode: 'AIRecruiter',
          taskId: issued.taskId,
          content: [{ type: 'text', text: replyText }],
          conversation_variables: {},
          task_variables: {}
        })
      }

      return await this.finalizeExecutionStream({
        action: 'continue',
        operationId: opId,
        ledgerPath,
        session,
        taskId: issued.taskId,
        streamRes
      })
    } catch (err) {
      const code = err instanceof BeisenWebProtocolError ? err.code : 'BEISEN_PHONE_CONTINUE_ERROR'
      await this.updateLedgerOperation(ledgerPath, {
        status: code === 'BEISEN_WEB_OUTCOME_UNKNOWN' ? 'outcome_unknown' : 'failed',
        errorCode: code
      }).catch(() => undefined)
      throw err
    }
  }

  /**
   * Cancels a waiting confirmation turn via Chat/StopConversation (Mavens 1.5.4/1.6.16 has no
   * behavior:"deny" branch — rejection/cancel is explicitly Chat/StopConversation).
   */
  async cancelCall(input: BeisenPhoneCancelInput): Promise<BeisenPhoneCallResult> {
    let conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : ''
    let taskId = typeof input.taskId === 'string' ? input.taskId.trim() : ''
    if (typeof input.continueToken === 'string' && input.continueToken.trim()) {
      const issued = this.continueTokens.get(input.continueToken.trim())
      if (issued) {
        if (!conversationId) conversationId = issued.conversationId
        if (!taskId) taskId = issued.taskId
        this.continueTokens.delete(input.continueToken.trim())
      }
    }
    if (!conversationId) {
      throw new BeisenWebProtocolError(
        'BEISEN_PHONE_PREFLIGHT_FAILED',
        '取消待确认会话必须提供 conversationId 或有效的 continueToken。'
      )
    }

    const session = await this.loadSessionReadOnly()
    await this.signedRequest(session, BEISEN_MAVENS_ROUTES.stopConversation, {
      app: 'AIIntelligent',
      agentCode: 'AIRecruiter',
      body: { conversationId }
    })

    return {
      ok: true,
      action: 'cancel',
      status: 'cancelled',
      retryAllowed: false,
      operationId: null,
      confirmToken: null,
      confirmExpiresAt: null,
      continueToken: null,
      confirmationMode: null,
      confirmationCard: null,
      questions: null,
      taskId: taskId || null,
      conversationId,
      asyncTaskId: null,
      asyncTaskStatus: null,
      assistantMessage: '已调用 Chat/StopConversation 取消待确认会话。',
      preflightSummary: null,
      blockedCode: null,
      blockedReason: null
    }
  }

  private async finalizeExecutionStream(params: {
    action: 'execute' | 'continue'
    operationId: string
    ledgerPath: string
    session: BeisenWebSessionFileData
    taskId: string
    streamRes: MavensChatStreamResult
  }): Promise<BeisenPhoneCallResult> {
    const { action, operationId, ledgerPath, session, taskId, streamRes } = params

    if (streamRes.status === 'outcome_unknown') {
      await this.updateLedgerOperation(ledgerPath, {
        conversationId: streamRes.conversationId,
        status: 'outcome_unknown',
        retryAllowed: false,
        errorCode: 'BEISEN_WEB_OUTCOME_UNKNOWN'
      })
      return {
        ok: false,
        action,
        status: 'outcome_unknown',
        retryAllowed: false,
        operationId,
        confirmToken: null,
        confirmExpiresAt: null,
        continueToken: null,
        confirmationMode: null,
        confirmationCard: null,
        questions: null,
        taskId,
        conversationId: streamRes.conversationId,
        asyncTaskId: null,
        asyncTaskStatus: null,
        assistantMessage: streamRes.text || null,
        preflightSummary: null,
        blockedCode: 'BEISEN_WEB_OUTCOME_UNKNOWN',
        blockedReason: 'SSE 流中断或未返回终态，已按 0 重试红线停止；请先调用 recruit_beisen_phone_readback 回读真实状态。'
      }
    }

    if (streamRes.status === 'error') {
      await this.updateLedgerOperation(ledgerPath, {
        conversationId: streamRes.conversationId,
        status: 'failed',
        retryAllowed: false,
        errorCode: streamRes.reason ?? 'MAVENS_STREAM_ERROR'
      })
      return {
        ok: false,
        action,
        status: 'failed',
        retryAllowed: false,
        operationId,
        confirmToken: null,
        confirmExpiresAt: null,
        continueToken: null,
        confirmationMode: null,
        confirmationCard: null,
        questions: null,
        taskId,
        conversationId: streamRes.conversationId,
        asyncTaskId: null,
        asyncTaskStatus: null,
        assistantMessage: streamRes.text || null,
        preflightSummary: null,
        blockedCode: streamRes.reason ?? 'MAVENS_STREAM_ERROR',
        blockedReason: '北森 Mavens 返回错误终态，未自动重试。'
      }
    }

    // Check if Mavens paused with ask_user_question -> NEVER auto-answer!
    if (streamRes.status === 'input_required') {
      const continueToken = `bpcn_${randomBytes(18).toString('hex')}`
      const convId = streamRes.conversationId ?? randomUUID()
      this.continueTokens.set(continueToken, {
        token: continueToken,
        taskId,
        conversationId: convId,
        confirmationMode: 'ask_user_question',
        questions: streamRes.questions ?? null,
        expiresAt: this.nowFn() + BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS
      })
      await this.updateLedgerOperation(ledgerPath, {
        conversationId: convId,
        status: 'needs_confirmation',
        errorCode: null
      })
      return {
        ok: true,
        action,
        status: 'needs_confirmation',
        retryAllowed: false,
        operationId,
        confirmToken: null,
        confirmExpiresAt: null,
        continueToken,
        confirmationMode: 'ask_user_question',
        confirmationCard: null,
        questions: streamRes.questions ?? null,
        taskId,
        conversationId: convId,
        asyncTaskId: null,
        asyncTaskStatus: null,
        assistantMessage: streamRes.text || null,
        preflightSummary: null,
        blockedCode: null,
        blockedReason: null
      }
    }

    // Check whether an outbound call tool fired or an AsyncTask was spawned
    const asyncTasks = await this.listAsyncTasksForTask(session, taskId).catch(() => [])
    const latestAsync = asyncTasks[0] ?? null
    const outboundToolFired = streamRes.toolCalls.some(
      (tc) =>
        !tc.failed &&
        /(?:SendOutboundCall|IntentionCall|OutboundCall|CreateCallTask)/i.test(tc.toolName)
    )

    if (!latestAsync && !outboundToolFired) {
      // Plain-text confirmation prompt (observed in 1.6.16 Turn 1) -> NEVER auto-reply!
      const continueToken = `bpcn_${randomBytes(18).toString('hex')}`
      const convId = streamRes.conversationId ?? randomUUID()
      this.continueTokens.set(continueToken, {
        token: continueToken,
        taskId,
        conversationId: convId,
        confirmationMode: 'plain_text',
        questions: null,
        expiresAt: this.nowFn() + BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS
      })
      await this.updateLedgerOperation(ledgerPath, {
        conversationId: convId,
        status: 'needs_confirmation',
        errorCode: null
      })
      return {
        ok: true,
        action,
        status: 'needs_confirmation',
        retryAllowed: false,
        operationId,
        confirmToken: null,
        confirmExpiresAt: null,
        continueToken,
        confirmationMode: 'plain_text',
        confirmationCard: null,
        questions: null,
        taskId,
        conversationId: convId,
        asyncTaskId: null,
        asyncTaskStatus: null,
        assistantMessage: streamRes.text || null,
        preflightSummary: null,
        blockedCode: null,
        blockedReason: null
      }
    }

    await this.updateLedgerOperation(ledgerPath, {
      conversationId: streamRes.conversationId,
      asyncTaskId: latestAsync?.asyncTaskId ?? null,
      status: 'initiated',
      errorCode: null
    })

    return {
      ok: true,
      action,
      status: 'initiated',
      retryAllowed: false,
      operationId,
      confirmToken: null,
      confirmExpiresAt: null,
      continueToken: null,
      confirmationMode: null,
      confirmationCard: null,
      questions: null,
      taskId,
      conversationId: streamRes.conversationId,
      asyncTaskId: latestAsync?.asyncTaskId ?? null,
      asyncTaskStatus: latestAsync?.logicalStatus ?? null,
      assistantMessage: streamRes.text || null,
      preflightSummary: null,
      blockedCode: null,
      blockedReason: null
    }
  }
}

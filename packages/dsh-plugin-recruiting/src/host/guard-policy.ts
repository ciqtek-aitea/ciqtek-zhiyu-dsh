import { AsyncLocalStorage } from 'node:async_hooks'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISABLED_ON_DEVICE_CODE,
  PLATFORM_DISPLAY_LABELS,
  formatPlatformDisabledMessage,
  isKnownPlatformId,
  normalizeDisabledPlatforms,
  resolvePlatformFromBotHandle
} from '../shared/channels.js'
import type { ChannelSlotKey, PlatformId, PreExecuteGuardDecision } from '../shared/types.js'
import type { ChannelSessionCoordinator } from './services/channel-coordinator.js'
import type { CliExecutionResult } from './services/node-cli-runner.js'

export const BOT_JOB_WRITE_DISABLED_CODE = 'BOT_JOB_WRITE_DISABLED'
export const BOT_JOB_WRITE_DISABLED_REASON =
  '当前已禁止 AI Bot 在猎聘、BOSS 直聘、智联招聘、前程无忧（51job）执行任何岗位发布、上线、下架、修改或删除操作，请由您自行在对应招聘平台（或左侧内嵌平台页签）手动发布/操作。'

const ambientPreExecuteGuardOptions = new AsyncLocalStorage<EvaluatePreExecuteGuardOptions>()

export function runWithPreExecuteGuardOptions<T>(
  options: EvaluatePreExecuteGuardOptions | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!options || (!options.sessionId && !options.taskLabel)) {
    return fn()
  }
  const current = ambientPreExecuteGuardOptions.getStore()
  const merged: EvaluatePreExecuteGuardOptions = {
    ...(current ?? {}),
    ...options
  }
  return ambientPreExecuteGuardOptions.run(merged, fn)
}

export const CLEAR_DEAD_LOCK_TOOL_NAME = 'recruit_channel_clear_dead_lock' as const

export const CHANNEL_HANDOVER_CONTROL_TOOL_NAME = 'recruit_channel_handover_control' as const
export const OPS_CONTROL_TOOL_NAME = 'recruit_ops_control' as const
export const LOCAL_LEDGER_SUMMARY_TOOL_NAME = 'recruit_local_ledger_summary' as const
export const LOCAL_CANDIDATE_LOOKUP_TOOL_NAME = 'recruit_local_candidate_lookup' as const
export const CALIBRATION_MANAGE_TOOL_NAME = 'recruit_calibration_manage' as const
export const ZHIYU_QUERY_TOOL_NAME = 'recruit_zhiyu_query' as const
export const ACCOUNT_BOT_PROVISION_TOOL_NAME = 'recruit_account_bot_provision' as const
export const BOT_ACCOUNT_SCOPE_VIOLATION_CODE = 'BOT_ACCOUNT_SCOPE_VIOLATION' as const

export const CHIEF_OF_STAFF_TOOL_NAMES = new Set<string>([
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  CALIBRATION_MANAGE_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME
])

export const BEISEN_PHONE_STATUS_TOOL_NAME = 'recruit_beisen_phone_status' as const
export const BEISEN_PHONE_READBACK_TOOL_NAME = 'recruit_beisen_phone_readback' as const
export const BEISEN_PHONE_CALL_TOOL_NAME = 'recruit_beisen_phone_call' as const

export const BEISEN_PHONE_TOOL_NAMES = new Set<string>([
  BEISEN_PHONE_STATUS_TOOL_NAME,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_CALL_TOOL_NAME
])

export const LOCAL_READONLY_TOOLS = new Set([
  'recruit_job_prompt_get',
  'recruit_liepin_cursors',
  'recruit_channel_cursors',
  'recruit_channel_accounts',
  'recruit_workbench_import_resumes',
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME
])

/**
 * Controlled local offline write tools that perform ZERO platform network requests and
 * MUST NOT acquire the online browser/cookie mutex (instead enforcing their own dedicated
 * offline safety & role/schedule/PID/risk-hold hard gates).
 */
export const LOCAL_OFFLINE_CONTROLLED_TOOLS = new Set<string>([
  CLEAR_DEAD_LOCK_TOOL_NAME,
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  CALIBRATION_MANAGE_TOOL_NAME,
  ACCOUNT_BOT_PROVISION_TOOL_NAME
])

const AUTOMATED_TURN_TEXT_MARKERS: readonly RegExp[] = [
  /\[SCHEDULE\s+REMINDER\]/i,
  /\[SCHEDULED(?:_TASK|_TURN)?\]/i,
  /\[SCHEDULE_TRIGGER\]/i,
  /\[CRON_TRIGGER\]/i,
  /\[AUTO_TURN\]/i,
  /\[WATCHDOG\]/i,
  /\[BACKGROUND_TURN\]/i,
  /\[URGENT_BLOCKER_ESCALATION\]/i,
  /\bbots:report:recruiting-blocker-/i,
  /\[BEISEN_PHONE_READBACK_NOTIFY\]/i,
  /\bbots:report:beisen-phone-readback-/i,
  /^\[Status check\]\s+Task\s+t[a-z0-9]+/i,
  /^\[Retry(?:\s+\d+)?\]\s+The last step of task\s+t[a-z0-9]+/i,
  /^\[Recovery\]\s+DeepSeek Harness restarted while you were working on task\s+t[a-z0-9]+/i,
  /\bbots:(?:nudge|continue|recover|remind):/i
]

const AUTOMATED_TURN_FIELD_VALUE_RE =
  /^(?:schedule|scheduled|cron|timer|watchdog|background|auto|auto_turn|automation|system|agent-message|report|ticket[-_]?from[-_]?schedule|followup[-_]?watchdog)$/i

const AUTOMATED_TURN_TRIGGER_KEYS = new Set([
  'trigger',
  'turnTrigger',
  'source',
  'turnSource',
  'turnOrigin',
  'initiator',
  'via',
  'originVia',
  'deliveryKind',
  'runMode'
])

const AUTOMATED_TURN_BOOL_KEYS = new Set([
  'isScheduled',
  'isBackground',
  'isAutomatedTurn',
  'fromSchedule',
  'automated'
])

const AUTOMATED_TURN_SKIP_KEYS = new Set([
  'signal',
  'logger',
  'ctx',
  'arguments',
  'args',
  'input',
  'surfaceManager',
  'surface',
  'eventsSnapshot',
  'projections',
  'definition',
  'schema',
  'toolStep',
  'environment',
  'history',
  'messages'
])

/**
 * Exact non-delivery informational notice emitted by DSH `@deepseek-ai/dsh-schedule`
 * (`notify()`) when a schedule involving a session is edited outside the session.
 * DSH `@kadaliao/dsh-bots` explicitly reclassifies this as `schedule-notice` (not a
 * scheduled task delivery); it MUST NEVER taint a human turn as automated.
 */
const DSH_SCHEDULE_CHANGE_NOTICE_RE =
  /^\[SCHEDULE CHANGE\]\r?\nA scheduled task involving this session was changed outside this session\./

export const NON_TRIGGER_SESSION_EVENT_TYPES = new Set([
  'agent/inbox/spliced',
  'assistant/message',
  'tool/call',
  'tool/result',
  'system/message',
  'developer/message',
  'request/header',
  'request/context',
  'step/start',
  'step/end',
  'session/title',
  'session/end-seed',
  'deliverables/presented',
  'turn/end',
  'turn/abort',
  'turn/error'
])

export const INTERNAL_HARNESS_MESSAGE_SOURCE_KINDS = new Set([
  'agent-instructions',
  'runtime-context',
  'skill-catalog',
  'memory',
  'time-context',
  'model-selection',
  'context',
  'tool',
  'model'
])

const HUMAN_MESSAGE_SOURCE_KINDS = new Set(['user', 'user-question-reply'])

const EXPLICIT_TURN_AUTOMATION_KEYS = new Set([
  'turnTrigger',
  'turnSource',
  'turnOrigin',
  'isAutomatedTurn',
  'isScheduled',
  'fromSchedule'
])

function extractTextFromContentField(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
    } else if (item && typeof item === 'object') {
      const text = (item as Record<string, unknown>).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

function extractMessageTextFromObject(obj: Record<string, unknown>): string {
  const direct =
    extractTextFromContentField(obj.content) || (typeof obj.text === 'string' ? obj.text : '')
  if (direct) return direct
  const data = obj.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>
    return extractTextFromContentField(rec.content) || (typeof rec.text === 'string' ? rec.text : '')
  }
  return ''
}

function extractMessageSourceKind(obj: Record<string, unknown>): string | null {
  const readKind = (candidate: unknown): string | null => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
    const kind = (candidate as Record<string, unknown>).kind
    return typeof kind === 'string' && kind.trim().length > 0 ? kind.trim().toLowerCase() : null
  }
  const direct = readKind(obj.source)
  if (direct) return direct
  const data = obj.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return readKind((data as Record<string, unknown>).source)
  }
  return null
}

/**
 * Returns true if the payload is DSH's non-delivery `[SCHEDULE CHANGE]` metadata notice
 * injected via `dsh-schedule.notify()`.
 */
export function isDshScheduleChangeNotice(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  const text = extractMessageTextFromObject(obj).trimStart()
  return DSH_SCHEDULE_CHANGE_NOTICE_RE.test(text)
}

export function isInternalHarnessContextMessage(obj: Record<string, unknown>): boolean {
  const sourceKind = extractMessageSourceKind(obj)
  return sourceKind !== null && INTERNAL_HARNESS_MESSAGE_SOURCE_KINDS.has(sourceKind)
}

export function isSessionEventArray(arr: unknown): arr is Record<string, unknown>[] {
  if (!Array.isArray(arr) || arr.length === 0) return false
  // Check up to the first 5 and last 5 elements for DSH session event shape (`{ type: string }`)
  const sampleCount = Math.min(arr.length, 5)
  for (let i = 0; i < sampleCount; i++) {
    const item = arr[i]
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const t = (item as Record<string, unknown>).type
      if (
        typeof t === 'string' &&
        (t.includes('/') || t === 'turn/start' || t === 'user/message')
      ) {
        return true
      }
    }
  }
  for (let i = Math.max(sampleCount, arr.length - 5); i < arr.length; i++) {
    const item = arr[i]
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const t = (item as Record<string, unknown>).type
      if (
        typeof t === 'string' &&
        (t.includes('/') || t === 'turn/start' || t === 'user/message')
      ) {
        return true
      }
    }
  }
  return false
}

export function extractOwnSessionEventLog(obj: Record<string, unknown>): Record<string, unknown>[] | null {
  if (isSessionEventArray(obj.log)) return obj.log
  if (isSessionEventArray(obj.events)) return obj.events
  if (obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const dataObj = obj.data as Record<string, unknown>
    if (isSessionEventArray(dataObj.events)) return dataObj.events
  }
  return null
}

export function extractNestedSessionEventLog(obj: Record<string, unknown>): Record<string, unknown>[] | null {
  const own = extractOwnSessionEventLog(obj)
  if (own) return own
  const session = obj.session
  if (session && typeof session === 'object' && !Array.isArray(session)) {
    const fromSession = extractOwnSessionEventLog(session as Record<string, unknown>)
    if (fromSession) return fromSession
  }
  const agent = obj.agent
  if (agent && typeof agent === 'object' && !Array.isArray(agent)) {
    const agentObj = agent as Record<string, unknown>
    const fromAgent = extractOwnSessionEventLog(agentObj)
    if (fromAgent) return fromAgent
    if (agentObj.session && typeof agentObj.session === 'object' && !Array.isArray(agentObj.session)) {
      const fromAgentSession = extractOwnSessionEventLog(agentObj.session as Record<string, unknown>)
      if (fromAgentSession) return fromAgentSession
    }
  }
  return null
}

export interface SessionLogCurrentTurnInspection {
  readonly hasSessionLog: boolean
  readonly hasOpenTurn: boolean
  readonly hasExplicitHumanCurrentTurn: boolean
  readonly hasDirectHumanTicketReply: boolean
  readonly automatedSource: string | null
  /** Verbatim text of direct human user message(s) in the current open turn (null if none or automated). */
  readonly currentHumanTurnText: string | null
}

function extractPlainTextFromContent(content: unknown, depth = 0): string {
  if (depth > 4 || content == null) return ''
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const item of content) {
      if (typeof item === 'string') {
        const s = item.trim()
        if (s) parts.push(s)
        continue
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>
        const typ = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : ''
        if (typ && typ !== 'text' && typ !== 'input_text' && typ !== 'output_text') continue
        const s =
          typeof obj.text === 'string'
            ? obj.text.trim()
            : typeof obj.content === 'string'
              ? obj.content.trim()
              : ''
        if (s) parts.push(s)
      }
    }
    return parts.join('\n').trim()
  }
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>
    if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim()
    if (obj.content !== undefined) {
      const nested = extractPlainTextFromContent(obj.content, depth + 1)
      if (nested) return nested
    }
    if (obj.message !== undefined) {
      const nested = extractPlainTextFromContent(obj.message, depth + 1)
      if (nested) return nested
    }
    if (obj.data !== undefined) {
      const nested = extractPlainTextFromContent(obj.data, depth + 1)
      if (nested) return nested
    }
  }
  return ''
}

const BOTS_THREADS_HEADER_LINE_RE =
  /^\[Threads\] Since your last message here, the user replied to messages of this chat in threads[^\n]*$/
const BOTS_THREADS_CONTINUATION_LINE_RE = /^(?:- On [^\n]*| {2}[^\n]*)$/
const BOTS_THREAD_HEADER_LINE_RE = /^\[Thread\] From here on this is a thread:[^\n]*$/
const BOTS_THREAD_CONTINUATION_LINE_RE =
  /^What the main conversation said after that message is not visible here\.$/
const BOTS_PANEL_HEADER_LINE_RE = /^\[Panel\](?: \(thread [^\n]+\))?$/
const BOTS_PANEL_META_LINE_RE = /^(?:In reply to |Open tasks: |Open needs: |Cards named: )[^\n]*$/
const BOTS_STANDALONE_NEEDS_LINE_RE = /^(?:Open needs|Cards named): [^\n]*$/

/**
 * Strips ONLY leading `@kadaliao/dsh-bots` framework-injected system context headers
 * (`[Threads] ...`, `[Thread] From here on...`, `[Panel]` + standard metadata lines
 * `In reply to` / `Open tasks:` / `Open needs:` / `Cards named:`, and standalone leading
 * `Open needs:` / `Cards named:` lines) while strictly preserving all human body content verbatim.
 */
export function stripBotsSystemContextPrefix(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''
  const lines = normalized.split('\n')
  let idx = 0

  const skipBlankLines = () => {
    while (idx < lines.length && lines[idx]!.trim() === '') {
      idx += 1
    }
  }

  let strippedAny = true
  while (strippedAny && idx < lines.length) {
    strippedAny = false
    const line = lines[idx]!

    if (BOTS_THREADS_HEADER_LINE_RE.test(line)) {
      idx += 1
      while (idx < lines.length && BOTS_THREADS_CONTINUATION_LINE_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipBlankLines()
      strippedAny = true
      continue
    }

    if (BOTS_THREAD_HEADER_LINE_RE.test(line)) {
      idx += 1
      while (idx < lines.length && BOTS_THREAD_CONTINUATION_LINE_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipBlankLines()
      strippedAny = true
      continue
    }

    if (BOTS_PANEL_HEADER_LINE_RE.test(line)) {
      idx += 1
      while (idx < lines.length && BOTS_PANEL_META_LINE_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipBlankLines()
      strippedAny = true
      continue
    }

    if (BOTS_STANDALONE_NEEDS_LINE_RE.test(line)) {
      idx += 1
      while (idx < lines.length && BOTS_STANDALONE_NEEDS_LINE_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipBlankLines()
      strippedAny = true
    }
  }

  return lines.slice(idx).join('\n').trim()
}

/**
 * Extracts raw human text from a single DSH `user/message` or `turn/start` event payload.
 * Returns null for schedule-change notices, internal harness context injections, or empty events.
 */
export function extractDirectUserMessageTextFromEvent(ev: unknown): string | null {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null
  const obj = ev as Record<string, unknown>
  if (isDshScheduleChangeNotice(obj) || isInternalHarnessContextMessage(obj)) return null
  const dataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const msgObj =
    dataObj?.message && typeof dataObj.message === 'object' && !Array.isArray(dataObj.message)
      ? (dataObj.message as Record<string, unknown>)
      : obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null
  const role =
    typeof msgObj?.role === 'string'
      ? msgObj.role.trim().toLowerCase()
      : typeof obj.role === 'string'
        ? obj.role.trim().toLowerCase()
        : ''
  if (role && role !== 'user') return null
  const candidates: unknown[] = [
    msgObj?.content,
    msgObj?.text,
    dataObj?.content,
    dataObj?.text,
    dataObj?.input,
    obj.content,
    obj.text,
    obj.input
  ]
  for (const candidate of candidates) {
    const text = extractPlainTextFromContent(candidate)
    if (text) {
      const stripped = stripBotsSystemContextPrefix(text)
      // Preserve raw text when only a system header was present so downstream fail-closed guards still reject it
      return stripped || text
    }
  }
  return null
}

/**
 * Inspects ONLY the current open turn of a DSH `Session.log` / `SessionData.events` array
 * (everything after the most recent `turn/start` event). Historical closed turns, canceled or
 * queued `agent/inbox/spliced` mutations, `[SCHEDULE CHANGE]` metadata notices, internal harness
 * context injections (`time-context`, `agent-instructions`, `memory`, etc.), and assistant/tool
 * events are never allowed to poison the current human turn.
 */
// Verified against @kadaliao/dsh-bots 0.24.2: ONLY `bots:msg:<ticketId>:<uuid>` (panel task box)
// and `bots:panel:<msgId>:<ticketId>` (panel reply routed to ticket) can ever carry a genuine local
// HR reply into a ticket. All other `bots:*` keys (`assign`, `nudge`, `continue`, `recover`, `report`,
// `remind`, `followup`, `dm`, and external channel bridges like `telegram`/`feishu`/`dingtalk`) are rejected.
const ALLOWED_BOTS_HUMAN_TICKET_EVENT_ID_RE =
  /^bots:(?:msg:t[a-z0-9]+:[^:\s]+|panel:[^:\s]+:t[a-z0-9]+)$/i
const NON_HUMAN_TICKET_EVENT_ID_RE =
  /^(?:schedule:|cron:|watchdog:|recruiting-blocker-|beisen-phone-readback-)/i
const NON_HUMAN_TICKET_TEXT_PREFIX_RE =
  /^(?:New task\s+t[a-z0-9]+\s+from\b|Bot message from\b|Report from\s+@|\[Status check\]|\[Retry(?:\s+\d+)?\]|\[Recovery\]|\[Reminder\]|\[URGENT_BLOCKER_ESCALATION\]|\[SCHEDULE|\[DINGTALK_HM_SESSION\]|\[(?:Telegram|Feishu|Lark|Discord|Slack)\b)/i

function collectRawTextBlocksFromEvent(obj: Record<string, unknown>): string[] {
  const dataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const msgObj =
    dataObj?.message && typeof dataObj.message === 'object' && !Array.isArray(dataObj.message)
      ? (dataObj.message as Record<string, unknown>)
      : obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null
  const sources: unknown[] = [
    msgObj?.content,
    msgObj?.text,
    dataObj?.content,
    dataObj?.text,
    obj.content,
    obj.text
  ]
  const out: string[] = []
  for (const src of sources) {
    if (typeof src === 'string' && src.trim()) {
      out.push(src.trim())
    } else if (Array.isArray(src)) {
      for (const item of src) {
        if (typeof item === 'string' && item.trim()) {
          out.push(item.trim())
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>
          if (typeof rec.text === 'string' && rec.text.trim()) out.push(rec.text.trim())
          else if (typeof rec.content === 'string' && rec.content.trim()) out.push(rec.content.trim())
        }
      }
    }
  }
  return out
}

/**
 * Authoritatively proves whether a single DSH `user/message` event is a genuine direct human HR
 * message (e.g. HR personally typing into `@boss` ticket `t82at91w7` with `source.kind === 'user'`),
 * strictly rejecting `@zp` bot dispatches (`bots:assign:`, `source.kind === 'agent-message'`),
 * `dsh-bots` watchdog nudges/retries/recoveries (`bots:nudge:`, `bots:continue:`, `bots:recover:`),
 * external chat bridges (`[DINGTALK_HM_SESSION]`, Telegram/Feishu/etc.), reports, reminders,
 * schedules, and internal harness injections.
 */
export function isDirectHumanTicketReplyEvent(ev: unknown): boolean {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false
  const obj = ev as Record<string, unknown>
  const evType = typeof obj.type === 'string' ? obj.type.trim() : ''
  if (evType && evType !== 'user/message') return false
  if (isDshScheduleChangeNotice(obj) || isInternalHarnessContextMessage(obj)) return false
  if (detectAutomatedTurnSource(obj) !== null) return false
  const sourceKind = extractMessageSourceKind(obj)
  if (!sourceKind || !HUMAN_MESSAGE_SOURCE_KINDS.has(sourceKind)) return false
  const dataObj =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const msgObj =
    dataObj?.message && typeof dataObj.message === 'object' && !Array.isArray(dataObj.message)
      ? (dataObj.message as Record<string, unknown>)
      : obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null
  const rawId =
    (typeof msgObj?.id === 'string' && msgObj.id.trim()) ||
    (typeof dataObj?.id === 'string' && dataObj.id.trim()) ||
    (typeof obj.id === 'string' && obj.id.trim()) ||
    ''
  if (rawId) {
    if (rawId.toLowerCase().startsWith('bots:')) {
      if (!ALLOWED_BOTS_HUMAN_TICKET_EVENT_ID_RE.test(rawId)) return false
    } else if (NON_HUMAN_TICKET_EVENT_ID_RE.test(rawId)) {
      return false
    }
  }
  const rawBlocks = collectRawTextBlocksFromEvent(obj)
  if (rawBlocks.length === 0) return false
  for (const blk of rawBlocks) {
    if (NON_HUMAN_TICKET_TEXT_PREFIX_RE.test(blk)) return false
    if (/^\s*\[DINGTALK_HM_SESSION\]/im.test(blk)) return false
  }
  const directText = extractDirectUserMessageTextFromEvent(obj)
  if (!directText) return false
  if (NON_HUMAN_TICKET_TEXT_PREFIX_RE.test(directText.trimStart())) return false
  return true
}

export function inspectCurrentTurnFromSessionLog(
  events: readonly Record<string, unknown>[]
): SessionLogCurrentTurnInspection {
  let sawTurnBoundary = false
  let lastTurnStartIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
    if (evType === 'turn/end' || evType === 'turn/abort' || evType === 'turn/error') {
      // Last turn is already closed; no open turn is active.
      return {
        hasSessionLog: true,
        hasOpenTurn: false,
        hasExplicitHumanCurrentTurn: false,
        hasDirectHumanTicketReply: false,
        automatedSource: null,
        currentHumanTurnText: null
      }
    }
    if (evType === 'turn/start') {
      sawTurnBoundary = true
      lastTurnStartIdx = i
      break
    }
  }

  let currentTurnEvents: readonly Record<string, unknown>[]
  if (sawTurnBoundary && lastTurnStartIdx >= 0) {
    currentTurnEvents = events.slice(lastTurnStartIdx)
  } else {
    // Fallback for synthetic logs with no `turn/start` events: inspect only the latest triggering `user/message`.
    let lastTriggerMsg: Record<string, unknown> | null = null
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
      if (evType !== 'user/message') continue
      if (isDshScheduleChangeNotice(ev) || isInternalHarnessContextMessage(ev)) continue
      lastTriggerMsg = ev
      break
    }
    currentTurnEvents = lastTriggerMsg ? [lastTriggerMsg] : []
  }

  let hasExplicitHumanCurrentTurn = false
  let hasDirectHumanTicketReply = false
  const humanTurnTexts: string[] = []
  for (const ev of currentTurnEvents) {
    const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
    if (evType === 'turn/start') {
      const hit = detectAutomatedTurnSource(ev)
      if (hit) {
        return {
          hasSessionLog: true,
          hasOpenTurn: true,
          hasExplicitHumanCurrentTurn: false,
          hasDirectHumanTicketReply: false,
          automatedSource: hit,
          currentHumanTurnText: null
        }
      }
      continue
    }
    if (evType !== 'user/message') continue
    if (isDshScheduleChangeNotice(ev) || isInternalHarnessContextMessage(ev)) continue
    const hit = detectAutomatedTurnSource(ev)
    if (hit) {
      return {
        hasSessionLog: true,
        hasOpenTurn: true,
        hasExplicitHumanCurrentTurn: false,
        hasDirectHumanTicketReply: false,
        automatedSource: hit,
        currentHumanTurnText: null
      }
    }
    const sourceKind = extractMessageSourceKind(ev)
    if (sourceKind && HUMAN_MESSAGE_SOURCE_KINDS.has(sourceKind)) {
      hasExplicitHumanCurrentTurn = true
      if (isDirectHumanTicketReplyEvent(ev)) {
        hasDirectHumanTicketReply = true
      }
    }
    const directText = extractDirectUserMessageTextFromEvent(ev)
    if (directText) {
      humanTurnTexts.push(directText)
    }
  }

  return {
    hasSessionLog: true,
    hasOpenTurn: sawTurnBoundary || currentTurnEvents.length > 0,
    hasExplicitHumanCurrentTurn,
    hasDirectHumanTicketReply,
    automatedSource: null,
    currentHumanTurnText: humanTurnTexts.length > 0 ? humanTurnTexts.join('\n').trim() : null
  }
}

/**
 * Authoritatively checks whether an execution context's live current open turn is a direct human
 * HR reply suitable for in-ticket session-expiry recovery (strictly rejects bot dispatches,
 * schedules, reports, and empty/closed turns).
 */
export function hasDirectHumanTicketTurnInExec(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  const events = extractNestedSessionEventLog(obj)
  if (!events) return false
  const inspected = inspectCurrentTurnFromSessionLog(events)
  return (
    inspected.hasOpenTurn &&
    inspected.hasDirectHumanTicketReply &&
    inspected.automatedSource === null &&
    !hasDirectTurnLevelAutomationFlag(obj)
  )
}

/**
 * Extracts the current open human turn's raw user message text from an execution context
 * (`exec` / `session`), returning null if automated, closed, or absent.
 */
export function extractCurrentHumanTurnTextFromExec(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const nestedLog = extractNestedSessionEventLog(value as Record<string, unknown>)
  if (!nestedLog) return null
  const inspection = inspectCurrentTurnFromSessionLog(nestedLog)
  if (!inspection.hasOpenTurn || inspection.automatedSource !== null) return null
  return inspection.currentHumanTurnText
}

/**
 * Inspects an execution context (`exec` / `session`) to determine whether its live DSH
 * `Session.log` authoritatively proves the current open turn is a human-authored turn
 * (with zero automated triggers in the current turn).
 */
export function hasAuthoritativeHumanCurrentTurnInExec(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const obj = value as Record<string, unknown>
  const events = extractNestedSessionEventLog(obj)
  if (!events) return false
  const inspected = inspectCurrentTurnFromSessionLog(events)
  return inspected.hasExplicitHumanCurrentTurn && inspected.automatedSource === null
}

function hasDirectTurnLevelAutomationFlag(obj: Record<string, unknown>): boolean {
  for (const key of EXPLICIT_TURN_AUTOMATION_KEYS) {
    const val = obj[key]
    if (val === true) return true
    if (typeof val === 'string' && AUTOMATED_TURN_FIELD_VALUE_RE.test(val.trim())) return true
  }
  return false
}

/**
 * Bounded-depth runtime detector for scheduled / watchdog / background automated turn contexts.
 * Deliberately skips `arguments`/`args`/`input` so HR's natural-language reason cannot false-trigger,
 * ignores DSH non-delivery `[SCHEDULE CHANGE]` notices and non-trigger event types (`agent/inbox/spliced`,
 * `tool/result`, `assistant/message`, etc.), and scopes DSH `Session.log` / `SessionData.events`
 * strictly to the current open turn so historical scheduled turns or notices never poison human turns.
 */
export function detectAutomatedTurnSource(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): string | null {
  if (depth > 6 || value == null) return null
  if (typeof value === 'string') {
    if (DSH_SCHEDULE_CHANGE_NOTICE_RE.test(value.trimStart())) return null
    for (const re of AUTOMATED_TURN_TEXT_MARKERS) {
      if (re.test(value)) return value.match(re)?.[0] ?? 'automated_marker'
    }
    return null
  }
  if (typeof value !== 'object') return null
  if (seen.has(value)) return null
  seen.add(value)
  if (Array.isArray(value)) {
    if (isSessionEventArray(value)) {
      return inspectCurrentTurnFromSessionLog(value).automatedSource
    }
    for (const item of value) {
      const hit = detectAutomatedTurnSource(item, depth + 1, seen)
      if (hit) return hit
    }
    return null
  }
  const obj = value as Record<string, unknown>

  // 1. Skip non-trigger session event types & DSH `[SCHEDULE CHANGE]` metadata notices.
  const eventType = typeof obj.type === 'string' ? obj.type.trim() : ''
  if (eventType && NON_TRIGGER_SESSION_EVENT_TYPES.has(eventType)) {
    return null
  }
  if (isDshScheduleChangeNotice(obj)) {
    return null
  }
  if (eventType === 'user/message' && isInternalHarnessContextMessage(obj)) {
    return null
  }

  // 2. If this object carries a DSH session event log (Session, SessionData, Agent, or ToolExecution),
  // evaluate ONLY the current open turn in the log so historical turns / notices / stale creation
  // `source.kind: 'schedule'` never poison a genuine human turn.
  const nestedLog = extractNestedSessionEventLog(obj)
  if (nestedLog) {
    const inspected = inspectCurrentTurnFromSessionLog(nestedLog)
    if (inspected.automatedSource) {
      return inspected.automatedSource
    }
    if (inspected.hasExplicitHumanCurrentTurn && !hasDirectTurnLevelAutomationFlag(obj)) {
      return null
    }
  }

  const ownLog = extractOwnSessionEventLog(obj)

  for (const [key, val] of Object.entries(obj)) {
    if (AUTOMATED_TURN_SKIP_KEYS.has(key)) continue
    if (ownLog && (key === 'log' || key === 'events' || key === 'data')) continue
    if (AUTOMATED_TURN_BOOL_KEYS.has(key) && val === true) {
      return key
    }
    if (key === 'scheduleId' && typeof val === 'string' && val.trim().length > 0) {
      return `scheduleId:${val.trim()}`
    }
    if (
      key === 'messageId' &&
      typeof val === 'string' &&
      /^(?:bots:report:|schedule:|cron:|watchdog:)/i.test(val.trim())
    ) {
      return val.trim()
    }
    if (
      AUTOMATED_TURN_TRIGGER_KEYS.has(key) &&
      typeof val === 'string' &&
      AUTOMATED_TURN_FIELD_VALUE_RE.test(val.trim())
    ) {
      return `${key}:${val.trim()}`
    }
    if (key === 'source' && val && typeof val === 'object' && !Array.isArray(val)) {
      const sourceKind = (val as Record<string, unknown>).kind
      if (typeof sourceKind === 'string' && AUTOMATED_TURN_FIELD_VALUE_RE.test(sourceKind.trim())) {
        return `source.kind:${sourceKind.trim()}`
      }
    }
    const nested = detectAutomatedTurnSource(val, depth + 1, seen)
    if (nested) return nested
  }
  return null
}

export function hasAutomatedTurnMarker(value: unknown): boolean {
  return detectAutomatedTurnSource(value) !== null
}

export interface ClearDeadLockAccessGuardInput {
  toolName: string
  args?: Record<string, unknown> | null
  callerBotHandle?: string | null
  callerDomain?: 'commission' | 'recruiting' | 'unknown'
  isDispatcherSession?: boolean
  isDingTalkHmSession?: boolean
  isAutomatedTurn?: boolean
  automatedTurnSource?: string | null
  isTicketSession?: boolean
  isScheduleOriginatedTicket?: boolean
  validateArgs?: boolean
}

/**
 * Item #339 Code-Level Hard Gates 1 & 2 for `recruit_channel_clear_dead_lock`:
 * 1. External `[DINGTALK_HM_SESSION]` -> `EXTERNAL_SESSION_FORBIDDEN`
 * 2. `@xs` / commission bot -> `COMMISSION_RECRUITING_TOOL_FORBIDDEN`
 * 3. Scheduled / background / watchdog / ticket-from-schedule -> `SCHEDULE_CLEAR_LOCK_FORBIDDEN`
 * 4. Non-`@zp` caller (specialist bot, ticket session, or unverified non-dispatcher) -> `ZP_ONLY_TOOL_FORBIDDEN`
 * 5. Explicit `confirmedByUser: true` + `reason` (>=4 chars) required
 */
export function evaluateClearDeadLockAccessGuard(
  input: ClearDeadLockAccessGuardInput
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (input.toolName.trim() !== CLEAR_DEAD_LOCK_TOOL_NAME) {
    return { allowed: true }
  }
  if (input.isDingTalkHmSession === true) {
    return {
      allowed: false,
      code: 'EXTERNAL_SESSION_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用离线清锁工具；仅限 HR 在内部对话中直接向招聘总控 @zp 发出指令。'
    }
  }
  const cleanHandle = (input.callerBotHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (input.callerDomain === 'commission' || cleanHandle === 'xs' || cleanHandle === 'commission') {
    return {
      allowed: false,
      code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
      reason:
        '安全隔离红线：销售提成专员（@xs）禁止调用招聘离线清锁工具；该工具仅开放给招聘总控 @zp。'
    }
  }
  if (input.isAutomatedTurn === true || input.isScheduleOriginatedTicket === true) {
    const src = input.automatedTurnSource ? `（触发来源：${input.automatedTurnSource}）` : ''
    return {
      allowed: false,
      code: 'SCHEDULE_CLEAR_LOCK_FORBIDDEN',
      reason: `安全红线：定时任务、后台巡检或系统自动唤醒回合严禁自行清锁${src}；仅允许 HR 在本轮直接对话中明确回复指令后，由招聘总控 @zp 执行离线归档清锁。`
    }
  }
  if (input.isTicketSession === true) {
    return {
      allowed: false,
      code: 'ZP_ONLY_TOOL_FORBIDDEN',
      reason:
        '安全红线：离线清锁工具仅限招聘总控 @zp 在 HR 直接主会话中执行，严禁在子专员工单会话中调用。'
    }
  }
  const isZp = input.isDispatcherSession === true || cleanHandle === 'zp'
  if (!isZp) {
    const who = cleanHandle ? `@${cleanHandle}` : '非招聘总控会话'
    return {
      allowed: false,
      code: 'ZP_ONLY_TOOL_FORBIDDEN',
      reason: `安全红线：离线清锁工具仅开放给招聘总控 @zp（当前调用方：${who}），各平台子专员严禁自行清锁。`
    }
  }
  if (input.validateArgs !== false) {
    if (input.args?.confirmedByUser !== true) {
      return {
        allowed: false,
        code: 'USER_CONFIRMATION_REQUIRED',
        reason:
          '安全红线：调用离线清锁工具必须显式传入 confirmedByUser: true，确认已获 HR 本轮直接指令（不重发归档）。'
      }
    }
    const reasonText = typeof input.args?.reason === 'string' ? input.args.reason.trim() : ''
    if (reasonText.length < 4) {
      return {
        allowed: false,
        code: 'STALE_LOCK_REASON_REQUIRED',
        reason:
          '安全红线：调用离线清锁工具必须提供不少于 4 个字符的 reason 说明（记录 HR 明确指令与结案依据）。'
      }
    }
  }
  return { allowed: true }
}

/**
 * Determines whether a Chief-of-Staff tool invocation performs a write/mutation action
 * (as opposed to a pure read-only query allowed during `@zp` scheduled summary turns).
 */
export function isChiefOfStaffWriteCall(
  toolName: string,
  args?: Record<string, unknown> | null
): boolean {
  const clean = toolName.trim()
  const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (clean === CHANNEL_HANDOVER_CONTROL_TOOL_NAME) {
    return action !== '' && action !== 'status'
  }
  if (clean === OPS_CONTROL_TOOL_NAME) {
    return action !== '' && action !== 'overview'
  }
  if (clean === CALIBRATION_MANAGE_TOOL_NAME) {
    return action !== '' && action !== 'list_failed_pushes'
  }
  return false
}

export interface ChiefOfStaffAccessGuardInput {
  toolName: string
  args?: Record<string, unknown> | null
  callerBotHandle?: string | null
  callerDomain?: 'commission' | 'recruiting' | 'unknown'
  isDispatcherSession?: boolean
  isDingTalkHmSession?: boolean
  isAutomatedTurn?: boolean
  automatedTurnSource?: string | null
  isTicketSession?: boolean
  isScheduleOriginatedTicket?: boolean
  /** Actual raw text of the current human turn when captured at runtime (takes precedence against model-rewritten quotes). */
  currentUserTurnText?: string | null
  /** Authoritative proof from live DSH turn events that a ticket session turn was triggered directly by a human HR reply (source.kind === 'user'). */
  hasDirectHumanTicketTurn?: boolean
}

/**
 * Item #340 + #558 + #720 Unified Fail-Closed Security Guard for all 6 `@zp` Chief-of-Staff tools:
 * 1. `[DINGTALK_HM_SESSION]` -> `DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN` (all 6 tools, read & write)
 * 2. `@xs` / commission bot -> `COMMISSION_RECRUITING_TOOL_FORBIDDEN`
 * 3. Non-`@zp` (platform specialists, `@beisen`, ticket session, or unresolved non-dispatcher) -> `ZP_ONLY_TOOL_FORBIDDEN`
 *    (Exception strictly scoped to `verify_and_recover` on enabled BOSS/Zhilian specialist direct chats OR
 *     authoritatively verified direct human replies inside a non-scheduled BOSS/Zhilian ticket)
 * 4. Write actions during scheduled / watchdog / automated turns -> `SCHEDULED_TURN_MUTATION_FORBIDDEN`
 *    or bot-report (`agent-message` / `report`) turns -> `NON_HUMAN_TURN_MUTATION_FORBIDDEN`
 * 5. Read-only actions (`status`, `overview`, `list_failed_pushes`, ledger summary, candidate lookup, Zhiyu query)
 *    are permitted on `@zp` direct and scheduled turns.
 */
const EXPLICIT_HR_RECOVERY_ACTION_RE =
  /(?:恢复|解开|解除|解封|重新核验|核验恢复|核验一下|核验下|去核验|继续刚才|继续任务|继续跑|继续寻聘|继续盘点|继续执行|继续查|补跑|重跑|已经正常了?|已正常|正常了|已经好了|处理好了?|处理完了?|已处理|已经处理|处理了|验证好了?|验证完了?|验证过了?|已验证|过验证了|已过验证|登录好了?|登录完成了?|已经登录了?|登好了?|登上了|登进去了|重新登录了?|已重新登录|已重登|重登了|已登录|登录了|扫码好了?|重新扫码完成了?|重新扫好了?|扫完码了?|扫好了?|扫完了?|重新扫了?|已扫码|扫码了|弄好了|搞定了|办好了|可以继续)/i

// Natural short direct confirmations (e.g. "好了", "可以了", "行了", "继续吧", "已完成") accepted
// ONLY as a short standalone HR utterance OR alongside explicit platform/login/recovery context,
// preventing accidental matches in unrelated longer sentences like "岗位提示词配好了".
const SHORT_DIRECT_HR_RECOVERY_CONFIRM_RE =
  /^(?:(?:嗯|好|好的|ok)[，,\s]*)?(?:好了|好啦|可以了|行了|已完成|完成了|继续|继续吧|恢复吧|核验吧|改好了|切好了)[!！。~～\s]*$/i
const RECOVERY_CONTEXT_WITH_SHORT_CONFIRM_RE =
  /(?:\bboss\b|boss直聘|直聘|智联|\bzhilian\b|账号|主号|副号|登录|扫码|验证|滑块|暂停|风控|官方页|页面).*(?:好了|好啦|可以了|行了|已完成|完成了|继续吧?|改好了|切好了)|(?:好了|好啦|可以了|行了|已完成|完成了|改好了|切好了).*(?:\bboss\b|boss直聘|直聘|智联|\bzhilian\b|账号|主号|副号|登录|扫码|验证|滑块|暂停|继续|盘点|寻聘)/i

// Reject-first patterns: quotes, relays, candidate/third-party speech, questions, status checks, and negations
// ALWAYS take absolute precedence over any positive recovery keyword (e.g. "恢复" or "已处理" inside a quoted sentence).
const RECOVERY_QUOTE_OR_RELAY_RE =
  /(?:^|\n)\s*(?:Bot\s+message\s+from|New\s+task\s+\S+\s+from|Report\s+from)\s+@|(?:(?:候选人|求职者|应聘者|面试官|用人部门|对方|别人|他人|同事|客户|老板|系统|页面|弹窗|报错|日志|截图|消息|短信|邮件|聊天记录|他|她|有人|群里|微信里|钉钉里)[^\n。；;，,]{0,6}(?:说|说道|讲|提到|发来|发了|回复|回道|问|写|写着|显示|提示|称|表示|让我|叫我|要我|反馈|转发|转述))|(?:^|[\s，,。；;])(?:引用|转述|转发|原话|原文|摘录|复述|贴一下|附一下|复制自|来自|quoted?|relay(?:ed)?|forwarded?|candidate\s+said)|^\s*>|^\s*[「『"“'《【][\s\S]*[」』"”'》】]\s*$|[「『"“'][^」』"”']*(?:恢复|解开|解除|解封|重新核验|核验恢复|继续|已处理|已登录|已扫码|已验证|弄好|搞定|登好|扫好|处理好|处理完|验证好|可以了|好了)[^」』"”']*[」』"”']|^[\u4e00-\u9fa5A-Za-z0-9_@（）()]{1,12}\s*(?:说|说道|回|问|道)\s*[：:]/i

const RECOVERY_QUESTION_OR_STATUS_RE =
  /[?？]|(?:状态怎么样|看看状态|查一下状态|查下状态|查看状态|仅查看|只看状态|只查状态|查一下|查下.*(?:状态|是不是|是否|有没有|恢复)|看看.*(?:状态|是不是|是否|有没有|恢复)|是否(?:正常|恢复|已?登录|已?处理|已?验证|已?解封|已?解除|可用|可以|有效|失效|在线)|是不是(?:正常|恢复|已?登录|已?处理|已?验证|已?解封|可用|可以|失效)|有没有(?:暂停|恢复|登录|处理|验证|解封|失效)|能不能|可不可以|还能不能|现在什么状态|情况如何|恢复了吗|恢复了没|恢复了没有|恢复没|好了吗|好了没|好了没有|正常了吗|正常了没|正常了没有|解除没|解除了吗|解开了吗|处理了吗|处理了没|处理了没有|处理好没|处理完没|登录了吗|登录了没|登录了没有|登好没|扫码了吗|扫码了没|扫好没|验证了吗|验证了没|验证好没|弄好没|搞定没|可以了没|可以了吗|行了吗|行了没|完成了吗|完成了没|能恢复吗|可以恢复吗|要不要恢复|需不需要恢复|能不能恢复|怎么恢复|如何恢复|为什么暂停|为什么停了|如果恢复|要是恢复|假如恢复|假设)|(?:吗|么|呢)\s*[。!！]?$/i

const RECOVERY_NEGATION_OR_DEFERRAL_RE =
  /(?:不要|别|先别|不用|不必|无须|无需|暂不|先不|暂时不|千万别|切勿|禁止|拒绝|取消|暂缓|别急着|等会再|稍后再|过会再|以后再|晚点再|不要去|别去)[^\n。；;，,]{0,16}(?:恢复|解开|解除|解封|核验|继续|重试|跑|动|托管|启用|处理|补跑|重跑)|(?:还没|尚未|并未|没有|未|没)(?:有|能|来得及|去|完成)?\s*(?:恢复|正常|登录|登好|登上|重登|扫码|扫好|扫完|验证|过验证|解封|处理|处理完|处理好|搞定|弄好|办好|改好|完成|好)|(?:不|还没)(?:行|可以)/i

export function isExplicitHrRecoveryQuoteAllowed(quote?: string | null): boolean {
  const trimmed = typeof quote === 'string' ? quote.trim() : ''
  if (!trimmed) return false
  // 1. Absolute reject-first: quotes/relays/candidate speech, questions/status checks, and negations NEVER pass!
  if (RECOVERY_QUOTE_OR_RELAY_RE.test(trimmed)) return false
  if (RECOVERY_QUESTION_OR_STATUS_RE.test(trimmed)) return false
  if (RECOVERY_NEGATION_OR_DEFERRAL_RE.test(trimmed)) return false
  // 2. Only direct affirmative HR recovery instructions or natural completion confirmations pass
  return (
    EXPLICIT_HR_RECOVERY_ACTION_RE.test(trimmed) ||
    SHORT_DIRECT_HR_RECOVERY_CONFIRM_RE.test(trimmed) ||
    RECOVERY_CONTEXT_WITH_SHORT_CONFIRM_RE.test(trimmed)
  )
}

function compactRecoveryText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，,。；;！!？?：:、\-—_~·「」『』"“”'‘’（）()[\]【】<>《》]/g, '')
}

function isQuoteGroundedInTurnText(turnText: string, quoteText: string): boolean {
  const compactTurn = compactRecoveryText(turnText)
  const compactQuote = compactRecoveryText(quoteText)
  if (!compactTurn || !compactQuote) return false
  return compactTurn.includes(compactQuote)
}

/**
 * Verifies that an explicit platform or primary/secondary slot named in HR's authoritative text
 * does not contradict the requested `platform` / `account` tool arguments.
 */
export function isExplicitHrRecoveryTargetCompatible(
  text: string,
  platform?: string | null,
  account?: string | null
): boolean {
  const cleanText = text.trim()
  if (!cleanText) return false
  const normPlat = typeof platform === 'string' ? platform.trim().toLowerCase() : ''
  if (normPlat) {
    const mentionedPlatforms = new Set<string>()
    if (/(?:\bboss\b|boss直聘|直聘)/i.test(cleanText)) mentionedPlatforms.add('boss')
    if (/(?:智联|\bzhilian\b)/i.test(cleanText)) mentionedPlatforms.add('zhilian')
    if (/(?:猎聘|\bliepin\b)/i.test(cleanText)) mentionedPlatforms.add('liepin')
    if (/(?:51job|前程无忧)/i.test(cleanText)) mentionedPlatforms.add('51job')
    if (mentionedPlatforms.size > 0 && !mentionedPlatforms.has(normPlat)) {
      return false
    }
  }
  const cleanAccount = typeof account === 'string' ? account.trim() : ''
  if (cleanAccount) {
    const mentionsPrimary = /(?:主账号|主号|默认账号|默认槽)/i.test(cleanText)
    const mentionsSecondary = /(?:副账号|副号|二号|小号|备用号)/i.test(cleanText)
    const isExplicitPrimaryArg = /^(?:default|主号|主账号|默认|默认账号)$/i.test(cleanAccount)
    const isExplicitSecondaryArg = /^(?:slot[-_]?[2-9]\d*|副号|副账号|secondary|sub[-_]?\d+)$/i.test(
      cleanAccount
    )
    if (mentionsPrimary && !mentionsSecondary && isExplicitSecondaryArg) {
      return false
    }
    if (mentionsSecondary && !mentionsPrimary && isExplicitPrimaryArg) {
      return false
    }
  }
  return true
}

function isAuthorizedChatRecoverySpecialistHandle(
  cleanHandle: string,
  platform?: string | null
): boolean {
  const normPlat = typeof platform === 'string' ? platform.trim().toLowerCase() : ''
  if (normPlat !== 'boss' && normPlat !== 'zhilian') return false
  if (cleanHandle === normPlat) return true
  if (cleanHandle.startsWith(`${normPlat}-`) || cleanHandle.startsWith(`${normPlat}_`)) return true
  return false
}

export function evaluateChiefOfStaffToolGuard(
  input: ChiefOfStaffAccessGuardInput
): { allowed: true } | { allowed: false; code: string; reason: string } {
  const cleanName = input.toolName.trim()
  if (!CHIEF_OF_STAFF_TOOL_NAMES.has(cleanName)) {
    return { allowed: true }
  }
  const action = typeof input.args?.action === 'string' ? input.args.action.trim().toLowerCase() : ''
  const isChatPauseRecovery =
    cleanName === CHANNEL_HANDOVER_CONTROL_TOOL_NAME && action === 'verify_and_recover'
  if (input.isDingTalkHmSession === true) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用招聘大管家治理、本地总账、校准台配置与知遇查询工具；请由 HR 在桌面/手机端 @zp 内部对话中使用。'
    }
  }
  const cleanHandle = (input.callerBotHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (input.callerDomain === 'commission' || cleanHandle === 'xs' || cleanHandle === 'commission') {
    return {
      allowed: false,
      code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
      reason:
        '安全隔离红线：销售提成专员（@xs）禁止调用任何招聘与大管家工具；请切换到招聘总控 @zp。'
    }
  }
  const argPlatform =
    typeof input.args?.platform === 'string' ? input.args.platform.trim().toLowerCase() : null
  const isAllowedSpecialistRecovery =
    isChatPauseRecovery && isAuthorizedChatRecoverySpecialistHandle(cleanHandle, argPlatform)
  const isDirectHumanAuthorizedTicketRecovery =
    isAllowedSpecialistRecovery &&
    input.hasDirectHumanTicketTurn === true &&
    input.isScheduleOriginatedTicket !== true &&
    input.isAutomatedTurn !== true &&
    Boolean(typeof input.currentUserTurnText === 'string' && input.currentUserTurnText.trim())
  if (input.isTicketSession === true && !isDirectHumanAuthorizedTicketRecovery) {
    return {
      allowed: false,
      code: isChatPauseRecovery ? 'AUTOMATED_RECOVERY_FORBIDDEN' : 'ZP_ONLY_TOOL_FORBIDDEN',
      reason: isChatPauseRecovery
        ? '安全红线：内部派单/工单会话严禁在无 HR 本人直接回复时发起本地暂停恢复，仅允许 HR 直接明确下达恢复指令。'
        : '安全红线：招聘大管家工具仅限招聘总控 @zp 主会话调用，严禁在子专员工单会话中调用。'
    }
  }
  const isZp = input.isDispatcherSession === true || cleanHandle === 'zp'
  if (!isZp && !isAllowedSpecialistRecovery) {
    const who = cleanHandle ? `@${cleanHandle}` : '非招聘总控会话'
    return {
      allowed: false,
      code: 'ZP_ONLY_TOOL_FORBIDDEN',
      reason: isChatPauseRecovery
        ? `安全红线：本地暂停核验恢复仅允许 @zp 或对应已启用平台专员（BOSS / 智联）在 HR 直接对话中调用（当前调用方：${who}）。`
        : `安全红线：工具「${cleanName}」仅开放给招聘总控 @zp（当前调用方：${who}），各平台子专员与 @beisen 禁止调用。`
    }
  }
  if (isChiefOfStaffWriteCall(cleanName, input.args)) {
    if (input.isAutomatedTurn === true || input.isScheduleOriginatedTicket === true) {
      const src = input.automatedTurnSource ?? ''
      const isAgentReport = /(?:agent-message|\breport\b|bots:report:)/i.test(src)
      const srcLabel = src ? `（触发来源：${src}）` : ''
      if (isAgentReport) {
        return {
          allowed: false,
          code: 'NON_HUMAN_TURN_MUTATION_FORBIDDEN',
          reason: `安全红线：专员汇报或 Bot 内部消息唤醒回合严禁自动执行托管/恢复/定时/工单/校准台写操作${srcLabel}；请等 HR 在主对话中直接回复指令后再执行。`
        }
      }
      return {
        allowed: false,
        code: 'SCHEDULED_TURN_MUTATION_FORBIDDEN',
        reason: `安全红线：定时任务或后台巡检回合严禁自动执行托管/恢复/定时/工单/校准台写操作${srcLabel}；仅允许 HR 在主对话中直接回复指令后执行。`
      }
    }
  }
  if (isChatPauseRecovery) {
    if (input.args?.confirmedByUser !== true) {
      return {
        allowed: false,
        code: 'USER_EXPLICIT_RECOVERY_COMMAND_REQUIRED',
        reason:
          '安全红线：发起本地暂停核验恢复必须基于 HR 本轮直接明确的恢复指令，并显式传入 confirmedByUser: true（严禁模型自发、仅问状态或后台触发）。'
      }
    }
    const reasonText = typeof input.args?.reason === 'string' ? input.args.reason.trim() : ''
    if (reasonText.length < 4) {
      return {
        allowed: false,
        code: 'USER_EXPLICIT_RECOVERY_COMMAND_REQUIRED',
        reason: '安全红线：发起本地暂停核验恢复必须提供不少于 4 个字符的 HR 指令说明（reason）。'
      }
    }
    const quoteText =
      typeof input.args?.userCommandQuote === 'string' ? input.args.userCommandQuote.trim() : ''
    if (!quoteText) {
      return {
        allowed: false,
        code: 'USER_EXPLICIT_RECOVERY_COMMAND_REQUIRED',
        reason:
          '安全红线：发起本地暂停核验恢复必须原样传入非空的 HR 本轮直接指令 userCommandQuote（严禁省略或置空）。'
      }
    }
    if (!isExplicitHrRecoveryQuoteAllowed(quoteText)) {
      return {
        allowed: false,
        code: 'NON_RECOVERY_INTENT_FORBIDDEN',
        reason:
          '安全红线：引用/转述、候选人消息、问状态/疑问句或否定语句不构成恢复授权；仅允许 HR 本人直接发出明确肯定恢复指令后再执行核验恢复。'
      }
    }
    const argAccount = typeof input.args?.account === 'string' ? input.args.account.trim() : null
    const rawRuntimeTurnText =
      typeof input.currentUserTurnText === 'string' ? input.currentUserTurnText.trim() : ''
    if (rawRuntimeTurnText) {
      const runtimeTurnText = stripBotsSystemContextPrefix(rawRuntimeTurnText)
      if (!runtimeTurnText || !isExplicitHrRecoveryQuoteAllowed(runtimeTurnText)) {
        return {
          allowed: false,
          code: 'NON_RECOVERY_INTENT_FORBIDDEN',
          reason:
            '安全红线：当前回合用户原文属于引用/转述、候选人消息、问状态或否定语句，严禁通过改写参数触发本地暂停核验恢复。'
        }
      }
      if (!isQuoteGroundedInTurnText(runtimeTurnText, quoteText)) {
        return {
          allowed: false,
          code: 'NON_RECOVERY_INTENT_FORBIDDEN',
          reason:
            '安全红线：userCommandQuote 必须原样摘自当前回合 HR 实际指令原文，严禁模型自行编造或篡改恢复摘录。'
        }
      }
      if (!isExplicitHrRecoveryTargetCompatible(runtimeTurnText, argPlatform, argAccount)) {
        return {
          allowed: false,
          code: 'NON_RECOVERY_INTENT_FORBIDDEN',
          reason:
            '安全红线：当前回合 HR 指令指定的平台或主/副账号对象与调用参数不一致，已拒绝跨对象核验恢复。'
        }
      }
    }
    if (!isExplicitHrRecoveryTargetCompatible(quoteText, argPlatform, argAccount)) {
      return {
        allowed: false,
        code: 'NON_RECOVERY_INTENT_FORBIDDEN',
        reason:
          '安全红线：userCommandQuote 中指定的平台或主/副账号对象与调用参数不一致，已拒绝跨对象核验恢复。'
      }
    }
  }
  return { allowed: true }
}

const CHANNEL_SCOPED_TOOL_EXEMPTIONS = new Set<string>([
  'recruit_channel_accounts',
  CLEAR_DEAD_LOCK_TOOL_NAME
])

export function extractScopedChannelPlatformFromTool(
  toolName: string,
  args?: Record<string, unknown> | null
): PlatformId | null {
  const clean = toolName.trim()
  if (CHANNEL_SCOPED_TOOL_EXEMPTIONS.has(clean)) return null
  if (clean === CHANNEL_HANDOVER_CONTROL_TOOL_NAME) {
    const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
    if (action !== 'verify_and_recover') return null
    const rawPlat = typeof args?.platform === 'string' ? args.platform.trim().toLowerCase() : ''
    if (rawPlat === 'liepin' || rawPlat === 'boss' || rawPlat === 'zhilian' || rawPlat === '51job') {
      return rawPlat
    }
    return null
  }
  if (clean.startsWith('recruit_liepin_')) return 'liepin'
  if (clean.startsWith('recruit_channel_')) {
    const rawPlat = typeof args?.platform === 'string' ? args.platform.trim().toLowerCase() : ''
    if (rawPlat === 'liepin' || rawPlat === 'boss' || rawPlat === 'zhilian' || rawPlat === '51job') {
      return rawPlat
    }
  }
  return null
}

export interface BotAccountScopeGuardInput {
  toolName: string
  args?: Record<string, unknown> | null
  binding: {
    platform: PlatformId
    accountId: string
    handle: string
    scopeMode: 'strict' | 'primary_compat'
    accountDisplayName?: string | null
  } | null
  /** Optional resolver translating an explicit `account` string on `binding.platform` into a concrete `accountId`. */
  resolveExplicitAccountId?: (platform: PlatformId, rawAccount: string) => string | null
  /** Returns whether `targetAccountId` already owns an active dedicated Bot (blocks primary bot cross-access). */
  hasActiveDedicatedBotForSlot?: (platform: PlatformId, targetAccountId: string) => boolean
  /** Optional handle of the target slot's dedicated bot for actionable denial messaging. */
  getDedicatedBotHandleForSlot?: (platform: PlatformId, targetAccountId: string) => string | null
}

/**
 * Code-level Bot-Account hard scope isolation guard (`BOT_ACCOUNT_SCOPE_VIOLATION`):
 * - Dedicated secondary Bot (`scopeMode === 'strict'`): hard-locked exclusively to `(platform, accountId)`.
 *   Any cross-platform call or explicit `account` pointing elsewhere is rejected with 0 network calls.
 * - Primary canonical Bot (`scopeMode === 'primary_compat'`): hard-locked to `platform`;
 *   cross-account access to any secondary slot that ALREADY has its own dedicated Bot is rejected,
 *   while legacy unbound secondary slots remain accessible during smooth rollout.
 */
export function evaluateBotAccountScopeGuard(
  input: BotAccountScopeGuardInput
): { allowed: true } | { allowed: false; code: string; reason: string } {
  const { binding } = input
  if (!binding) return { allowed: true }

  const requestedPlatform = extractScopedChannelPlatformFromTool(input.toolName, input.args)
  if (!requestedPlatform) return { allowed: true }

  const boundPlatLabel = PLATFORM_DISPLAY_LABELS[binding.platform]
  const boundNamePart = binding.accountDisplayName
    ? `${boundPlatLabel} · ${binding.accountDisplayName} (${binding.platform}:${binding.accountId})`
    : `${boundPlatLabel} (${binding.platform}:${binding.accountId})`

  // 1. Cross-platform hard deny
  if (requestedPlatform !== binding.platform) {
    const reqPlatLabel = PLATFORM_DISPLAY_LABELS[requestedPlatform]
    return {
      allowed: false,
      code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE,
      reason: `账号隔离红线：当前专属 Bot @${binding.handle} 已代码级硬绑定到「${boundNamePart}」，严禁跨平台调用「${reqPlatLabel}」工具（${input.toolName}）。请切换到对应平台专属 Bot 或由 @zp 派单。`
    }
  }

  // 2. Same-platform explicit `account` / `accountId` check
  const rawAccount =
    typeof input.args?.account === 'string' && input.args.account.trim()
      ? input.args.account.trim()
      : typeof input.args?.accountId === 'string' && input.args.accountId.trim()
        ? input.args.accountId.trim()
        : ''

  if (!rawAccount) {
    return { allowed: true }
  }

  const resolvedTargetAccountId =
    input.resolveExplicitAccountId?.(binding.platform, rawAccount) ??
    (rawAccount === binding.accountId || rawAccount === `${binding.platform}:${binding.accountId}`
      ? binding.accountId
      : null)

  if (resolvedTargetAccountId === binding.accountId) {
    return { allowed: true }
  }

  if (binding.scopeMode === 'strict') {
    const targetDesc = resolvedTargetAccountId
      ? `${binding.platform}:${resolvedTargetAccountId}`
      : rawAccount
    const targetHandle = resolvedTargetAccountId
      ? input.getDedicatedBotHandleForSlot?.(binding.platform, resolvedTargetAccountId)
      : null
    const hint = targetHandle ? `请切换到 @${targetHandle} 或由 @zp 派单。` : '请切换到目标账号对应的专属 Bot 或由 @zp 派单。'
    return {
      allowed: false,
      code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE,
      reason: `账号隔离红线：当前专属 Bot @${binding.handle} 已代码级硬绑定到「${boundNamePart}」，严禁跨账号操作「${targetDesc}」。${hint}`
    }
  }

  // primary_compat: block if the target secondary slot already has its own dedicated Bot
  if (
    resolvedTargetAccountId &&
    resolvedTargetAccountId !== binding.accountId &&
    input.hasActiveDedicatedBotForSlot?.(binding.platform, resolvedTargetAccountId)
  ) {
    const targetHandle = input.getDedicatedBotHandleForSlot?.(
      binding.platform,
      resolvedTargetAccountId
    )
    return {
      allowed: false,
      code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE,
      reason: `账号隔离红线：${binding.platform}:${resolvedTargetAccountId} 已拥有独立专属 Bot${targetHandle ? ` @${targetHandle}` : ''}，主号专员 @${binding.handle} 禁止跨号代操作该槽位；请改派${targetHandle ? ` @${targetHandle}` : '对应专属 Bot'} 并行处理。`
    }
  }

  return { allowed: true }
}

/**
 * Fail-closed access guard for `recruit_account_bot_provision` (Item #380):
 * `@zp` direct HR turn ONLY; strictly denies `@xs`, `[DINGTALK_HM_SESSION]`,
 * platform specialists, ticket sessions, and automated/scheduled turns.
 */
export function evaluateAccountBotProvisionGuard(
  input: ChiefOfStaffAccessGuardInput
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (input.toolName.trim() !== ACCOUNT_BOT_PROVISION_TOOL_NAME) {
    return { allowed: true }
  }
  if (input.isDingTalkHmSession === true) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN',
      reason: '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止创建或管理招聘账号专属 Bot。'
    }
  }
  const cleanHandle = (input.callerBotHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (input.callerDomain === 'commission' || cleanHandle === 'xs' || cleanHandle === 'commission') {
    return {
      allowed: false,
      code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
      reason: '安全隔离红线：销售提成专员（@xs）禁止调用招聘账号专属 Bot 创建工具。'
    }
  }
  if (input.isTicketSession === true) {
    return {
      allowed: false,
      code: 'ZP_ONLY_TOOL_FORBIDDEN',
      reason: '安全红线：账号专属 Bot 一键补建仅限招聘总控 @zp 主会话调用，严禁在子专员工单会话中调用。'
    }
  }
  const isZp = input.isDispatcherSession === true || cleanHandle === 'zp'
  if (!isZp) {
    const who = cleanHandle ? `@${cleanHandle}` : '非招聘总控会话'
    return {
      allowed: false,
      code: 'ZP_ONLY_TOOL_FORBIDDEN',
      reason: `安全红线：工具「${ACCOUNT_BOT_PROVISION_TOOL_NAME}」仅开放给招聘总控 @zp（当前调用方：${who}），各平台子专员与 @beisen 禁止调用。`
    }
  }
  if (input.isAutomatedTurn === true || input.isScheduleOriginatedTicket === true) {
    return {
      allowed: false,
      code: 'SCHEDULED_TURN_MUTATION_FORBIDDEN',
      reason: '安全红线：定时任务或后台巡检回合严禁自动创建专属 Bot；仅允许 HR 在主对话直接指令后由 @zp 执行。'
    }
  }
  return { allowed: true }
}

export interface BeisenPhoneAccessGuardInput {
  readonly toolName: string
  readonly args?: Record<string, unknown>
  readonly callerBotHandle?: string | null
  readonly callerDomain?: 'recruiting' | 'commission' | 'unknown'
  readonly isDispatcherSession?: boolean
  readonly isDingTalkHmSession?: boolean
  readonly isAutomatedTurn?: boolean
  readonly automatedTurnSource?: string | null
  readonly isTicketSession?: boolean
  readonly isScheduleOriginatedTicket?: boolean
}

export function isBeisenPhoneCallWriteAction(
  toolName: string,
  args?: Record<string, unknown>
): boolean {
  if (toolName.trim() !== BEISEN_PHONE_CALL_TOOL_NAME) return false
  const rawAction = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : ''
  if (rawAction === 'execute' || rawAction === 'continue' || rawAction === 'cancel') {
    return true
  }
  if (args?.execute === true && rawAction !== 'preview') {
    return true
  }
  return false
}

/**
 * Item #342 monotonic hard guard for Beisen Mavens AI Phone tools (`recruit_beisen_phone_*`):
 * 1. `[DINGTALK_HM_SESSION]` external Hiring Manager sessions -> `DINGTALK_HM_BEISEN_FORBIDDEN`
 * 2. `@xs` / `commission` domain -> `COMMISSION_RECRUITING_TOOL_FORBIDDEN`
 * 3. Allowed bot handles ONLY `@beisen` and `@zp` (all other specialists hard-blocked -> `BEISEN_PHONE_BOT_ROLE_FORBIDDEN`)
 * 4. Automated / scheduled / watchdog / cron turns hard-blocked for `recruit_beisen_phone_call` mutations
 *    (`execute` / `continue` / `cancel`) -> `SCHEDULED_TURN_MUTATION_FORBIDDEN` / `NON_HUMAN_TURN_MUTATION_FORBIDDEN`
 */
export function evaluateBeisenPhoneToolGuard(
  input: BeisenPhoneAccessGuardInput
): { allowed: true } | { allowed: false; code: string; reason: string } {
  const cleanName = input.toolName.trim()
  if (!BEISEN_PHONE_TOOL_NAMES.has(cleanName)) {
    return { allowed: true }
  }
  if (input.isDingTalkHmSession === true) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止查询或发起北森 AI 电话外呼；请由 HR 在内部对话中通过 @beisen 或 @zp 操作。'
    }
  }
  const cleanHandle = (input.callerBotHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (input.callerDomain === 'commission' || cleanHandle === 'xs' || cleanHandle === 'commission') {
    return {
      allowed: false,
      code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
      reason:
        '安全隔离红线：销售提成专员（@xs）禁止调用任何北森 AI 电话外呼工具；请切换到 @beisen 或 @zp。'
    }
  }
  const isBeisen = cleanHandle === 'beisen'
  const isZp = cleanHandle === 'zp' || (input.isDispatcherSession === true && !input.isTicketSession)
  if (!isBeisen && !isZp) {
    const who = cleanHandle ? `@${cleanHandle}` : '非授权会话'
    return {
      allowed: false,
      code: 'BEISEN_PHONE_BOT_ROLE_FORBIDDEN',
      reason: `安全红线：工具「${cleanName}」仅开放给北森流程专员 @beisen 与招聘总控 @zp（当前调用方：${who}），其他寻聘专员禁止调用。`
    }
  }
  if (isBeisenPhoneCallWriteAction(cleanName, input.args)) {
    if (input.isAutomatedTurn === true || input.isScheduleOriginatedTicket === true) {
      const src = input.automatedTurnSource ?? ''
      const isAgentReport = /(?:agent-message|\breport\b|bots:report:)/i.test(src)
      const srcLabel = src ? `（触发来源：${src}）` : ''
      if (isAgentReport) {
        return {
          allowed: false,
          code: 'NON_HUMAN_TURN_MUTATION_FORBIDDEN',
          reason: `安全红线：专员汇报或 Bot 内部消息唤醒回合严禁自动发起或续传北森 AI 电话外呼${srcLabel}；必须由 HR 在对话中直接确认后执行。`
        }
      }
      return {
        allowed: false,
        code: 'SCHEDULED_TURN_MUTATION_FORBIDDEN',
        reason: `安全红线：定时任务、巡检或 Watchdog 自动回合严禁自动发起或续传北森 AI 电话外呼${srcLabel}；必须由 HR 人工确认后执行。`
      }
    }
  }
  return { allowed: true }
}

export const LIEPIN_READONLY_NETWORK_TOOLS = new Set([
  'recruit_liepin_whoami',
  'recruit_liepin_jobs',
  'recruit_liepin_quota',
  'recruit_liepin_recommend',
  'recruit_liepin_search',
  'recruit_liepin_resume',
  'recruit_liepin_attachments'
])

export const CHANNEL_READONLY_NETWORK_TOOLS = new Set([
  'recruit_channel_whoami',
  'recruit_channel_jobs',
  'recruit_channel_quota',
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_download'
])

const KNOWN_PLATFORM_SET = new Set<PlatformId>(['liepin', 'boss', 'zhilian', '51job'])

function platformLabel(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
  }
}

export function fullResumeRequiredErrorCode(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return 'LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET'
    case 'boss':
      return 'BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET'
    case 'zhilian':
      return 'ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET'
    case '51job':
      return '51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET'
  }
}

const LIEPIN_TOOL_ACTION_LABELS: Readonly<Record<string, string>> = {
  recruit_liepin_whoami: '正在核验猎聘登录账号身份',
  recruit_liepin_jobs: '正在拉取猎聘在招职位列表',
  recruit_liepin_quota: '正在查询猎聘商业权益额度',
  recruit_liepin_recommend: '正在拉取猎聘推荐候选人',
  recruit_liepin_search: '正在按条件检索猎聘候选人',
  recruit_liepin_resume: '正在读取猎聘候选人完整在线简历',
  recruit_liepin_attachments: '正在查询猎聘候选人附件原件信息'
}

export function describePlatformToolAction(platform: PlatformId, toolName: string): string {
  const clean = toolName.trim()
  if (platform === 'liepin' && LIEPIN_TOOL_ACTION_LABELS[clean]) {
    return LIEPIN_TOOL_ACTION_LABELS[clean]
  }
  const label = platformLabel(platform)
  if (/whoami/i.test(clean)) return `正在核验${label}登录账号身份`
  if (/jobs/i.test(clean)) return `正在拉取${label}在招职位列表`
  if (/quota/i.test(clean)) return `正在查询${label}商业权益额度`
  if (/recommend/i.test(clean)) return `正在拉取${label}推荐候选人`
  if (/inbox/i.test(clean)) return `正在查看${label}未读沟通名单`
  if (/conversations/i.test(clean)) return `正在查看${label}沟通会话列表`
  if (/history/i.test(clean)) return `正在读取${label}候选人聊天记录`
  if (
    /^(?:recruit[_-]?(?:channel|liepin|boss|zhilian|51job|job51)[_-]?)?download(?:[_-]?(?:attachment|resume))?$/i.test(
      clean
    )
  ) {
    return `正在下载${label}附件简历原件`
  }
  if (/accept[_-]?attachment/i.test(clean)) return `AI 正在执行${label}接受附件简历邀请操作`
  if (/request[_-]?attachment/i.test(clean)) return `AI 正在执行${label}索要附件原件操作`
  if (/mark[_-]?read/i.test(clean)) return `AI 正在执行${label}会话标记已读操作`
  if (/search/i.test(clean)) return `正在按条件检索${label}候选人`
  if (/resume/i.test(clean)) return `正在读取${label}候选人完整在线简历`
  if (/greet|contact-batch/i.test(clean)) return `AI 正在执行${label}打招呼操作`
  if (/send/i.test(clean)) return `AI 正在执行${label}沟通发消息操作`
  if (/attachment/i.test(clean)) return `AI 正在执行${label}附件原件操作`
  if (/job/i.test(clean)) return `AI 正在执行${label}职位管理操作`
  return `AI 正在执行${label}寻聘任务`
}

export function describeLiepinToolAction(toolName: string): string {
  return describePlatformToolAction('liepin', toolName)
}

const FORBIDDEN_DIRECT_TOOL_PATTERNS: ReadonlyArray<{ code: string; regex: RegExp; label: string }> =
  [
    {
      code: 'FORBIDDEN_ZHIYU_WRITE_TOOL',
      regex: /^screening[_-]?upload[_-]?(?:batch|material)$/i,
      label: '知遇远端写入工具（仅允许在审阅中台经 HR 预览确认触发）'
    },
    {
      code: 'FORBIDDEN_REVERSE_COOKIE_WRITE',
      regex: /(?:cookies?[_.-]?set|set[_-]?cookies?)/i,
      label: '反向写入浏览器 Cookie'
    },
    {
      code: 'FORBIDDEN_BOT_CLEAR_HOLD',
      regex: /(?:^|[_.-])clear[_-]?(?:hold|stop)(?:$|[_.-])/i,
      label: 'Bot 自行解除风控暂停锁（clear-hold / clear-stop）'
    }
  ]

const FORBIDDEN_COMMAND_PATTERNS: ReadonlyArray<{ code: string; regex: RegExp; label: string }> = [
  {
    code: 'FORBIDDEN_SHELL_ZHIYU_WRITE',
    regex: /\b(?:screening_upload_batch|screening_upload_material)\b/i,
    label: '知遇静默写入调用（必须由 HR 在审阅中台显式确认）'
  },
  {
    code: 'FORBIDDEN_REVERSE_COOKIE_WRITE',
    regex: /\bcookies\s*\.\s*set\b|\bsetCookies\s*\(/i,
    label: '反向注入浏览器 Cookie（严禁违反单向同步红线）'
  }
]

const BOT_CLEAR_HOLD_COMMAND_RE =
  /\bclear[-_]?hold\b|\bclear[-_]?stop\b|\bRECRUITING_HUMAN_VERIFIED_CLEAR_HOLD\b|\bRECRUITING_DISALLOW_BOT_CLEAR_HOLD\s*=\s*(?:0|false|""|'')/i

const BOT_JOB_WRITE_ENV_SPOOF_RE =
  /\bRECRUITING_DISALLOW_BOT_JOB_WRITE\s*=\s*(?:0|false|""|'')/i

const BOT_JOB_WRITE_DIRECT_TOOL_RE =
  /^recruit[_-]?(?:channel|liepin|boss|zhilian|51job|job51)[_-]?jobs?[_-]?(?:create(?:[_-]?draft)?|publish(?:[_-]?draft)?|republish|edit|update|modify|copy|clone|online|offline|reopen|end|close|pause|delete|remove)$/i

const BOT_JOB_WRITE_ACTION_VALUE_RE =
  /^(?:create|create[-_]?draft|publish|publish[-_]?draft|republish|edit|update|modify|copy|clone|online|offline|reopen|end|close|delete|remove)$/i

const BOT_JOB_WRITE_SCRIPT_FILE_RE =
  /(?:^|[\s"'`=/])jobs?[-_](?:create(?:[-_]draft)?|publish(?:[-_]draft)?|republish|edit|copy|online|offline|reopen|end|delete)\.(?:[cm]?js|ts|sh)(?:$|[\s"'`;&|])/i

const BOT_JOB_WRITE_CLI_SUBCOMMAND_RE =
  /(?:\bjobs?[-_](?:create(?:[-_]draft)?|publish(?:[-_]draft)?|republish|edit|copy|online|offline|reopen|end|delete)\b|\bjobs?\s+(?:create(?:[-_]draft)?|publish(?:[-_]draft)?|republish|edit|copy|online|offline|reopen|end|delete)\b)/i

const PLATFORM_STOP_FILE_RE = /\bplatform-stop(?:\.json|\*|\.[a-z0-9_-]+)?\b/i
const PLATFORM_STATE_FILE_RE =
  /(?:(?:liepin|boss|zhilian|51job|\*)-operations\/[^\s"'`]*account-sessions(?:\/[^\s"'`]*)?|account-sessions\/[^\s"'`]*\.state\.json\b|\blast-request(?:\.json|\*|\.[a-z0-9_-]+)?\b)/i
const PLATFORM_STOP_MUTATION_RE =
  /\b(?:rm|unlink|mv|cp|truncate|tee|sed|perl|awk|python\d*|node|bun|deno|ruby|dd|chmod|chown|find|xargs|echo|printf|jq|touch|install|writeFile|writeFileSync|unlinkSync|rmSync|renameSync)\b|>{1,2}|\bfs\.(?:rm|unlink|write|rename)|\bos\.(?:remove|unlink)|\bshutil\b|\bPath\s*\(/i

const XARGS_PARALLEL_RE =
  /\bxargs\b[^|;&\n]*(?:--max-procs(?:=|\s+)(?:0|[2-9]\d*)\b|-[A-Za-z]*P\s*(?:0|[2-9]\d*)\b)/i
const GNU_PARALLEL_RE =
  /(?:^|[|;&\n]\s*)(?:env\s+\S+\s+)?(?:\/[^\s]*\/)?parallel(?:\s|$)/i

const SQLITE_HOLDS_DML_RE =
  /\b(?:DELETE\s+FROM|UPDATE|INSERT\s+(?:OR\s+\w+\s+)?INTO|REPLACE\s+INTO|DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE(?:\s+TABLE)?)\s+(?:["'`[\]]?\w+["'`[\]]?\.)?["'`[\]]?(?:account_|workspace_|platform_)?holds["'`[\]]?\b/i
const SQLITE_ENGINE_RE = /\bsqlite\d*\b|better-sqlite3|node:sqlite|\bDatabaseSync\b/i
const SQLITE_HOLDS_TABLE_RE = /\b(?:account_|workspace_|platform_)?holds\b/i
const RECRUITING_LEDGER_SQLITE_RE = /\b(?:liepin|boss|zhilian|51job)-ledger\.sqlite\b/i
const RECRUITING_LEDGER_MUTATION_RE =
  /\b(?:sqlite\d*|DELETE|UPDATE|DROP|ALTER|INSERT|REPLACE|rm|unlink|mv|truncate)\b|>/i

const FILE_MUTATION_TOOL_NAME_RE =
  /(?:^|[_.-])(?:write|edit|patch|delete|remove|unlink|mv|move|rm|create|replace|truncate)(?:$|[_.-])/i

function hasUnquotedBackgroundOperator(command: string): boolean {
  let quote: '"' | "'" | null = null
  let escaping = false
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaping) {
      escaping = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '&') {
      const prev = i > 0 ? command[i - 1] : ''
      const next = i + 1 < command.length ? command[i + 1] : ''
      if (next === '&') {
        i += 1
        continue
      }
      if (prev === '>' || prev === '<' || next === '>') {
        continue
      }
      return true
    }
  }
  return false
}

function detectBotJobWriteViolation(
  cleanToolName: string,
  args: Record<string, unknown> | unknown,
  joinedArgsText: string,
  isShell: boolean
): PreExecuteGuardDecision | null {
  if (BOT_JOB_WRITE_DIRECT_TOOL_RE.test(cleanToolName)) {
    return {
      allowed: false,
      code: BOT_JOB_WRITE_DISABLED_CODE,
      reason: BOT_JOB_WRITE_DISABLED_REASON,
      remediation:
        '请引导用户自行在对应招聘平台官网或左侧内嵌平台页签手动发布、上线、下架或修改岗位；Bot 仅允许只读查询在招岗位列表与详情。',
      acquiredLock: false
    }
  }

  if (/^recruit[_-]?(?:channel|liepin|boss|zhilian|51job|job51)[_-]?jobs$/i.test(cleanToolName)) {
    const argObj =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : null
    const rawAction = String(
      argObj?.action ?? argObj?.operation ?? argObj?.subcommand ?? argObj?.mode ?? ''
    ).trim()
    if (rawAction && BOT_JOB_WRITE_ACTION_VALUE_RE.test(rawAction)) {
      return {
        allowed: false,
        code: BOT_JOB_WRITE_DISABLED_CODE,
        reason: BOT_JOB_WRITE_DISABLED_REASON,
        remediation:
          '请引导用户自行在对应招聘平台官网或左侧内嵌平台页签手动发布、上线、下架或修改岗位；Bot 仅允许只读查询在招岗位列表与详情。',
        acquiredLock: false
      }
    }
  }

  if (!isShell || !joinedArgsText) return null

  const spoofsEnv = BOT_JOB_WRITE_ENV_SPOOF_RE.test(joinedArgsText)
  const hitsJobWriteScript = BOT_JOB_WRITE_SCRIPT_FILE_RE.test(joinedArgsText)
  const hitsPlatformJobWriteSubcmd =
    matchPlatformCliInText(joinedArgsText) !== null &&
    BOT_JOB_WRITE_CLI_SUBCOMMAND_RE.test(joinedArgsText)

  if (spoofsEnv || hitsJobWriteScript || hitsPlatformJobWriteSubcmd) {
    return {
      allowed: false,
      code: BOT_JOB_WRITE_DISABLED_CODE,
      reason: BOT_JOB_WRITE_DISABLED_REASON,
      remediation:
        '请引导用户自行在对应招聘平台官网或左侧内嵌平台页签手动发布、上线、下架或修改岗位；Bot 仅允许只读查询在招岗位列表与详情。',
      acquiredLock: false
    }
  }

  return null
}

function detectShellPlatformConcurrencyViolation(
  cleanToolName: string,
  joinedArgsText: string,
  isShell: boolean
): PreExecuteGuardDecision | null {
  if (!isShell || !joinedArgsText) return null
  if (!matchPlatformCliInText(joinedArgsText)) return null

  const hasBgAmp = hasUnquotedBackgroundOperator(joinedArgsText)
  const hasXargsParallel = XARGS_PARALLEL_RE.test(joinedArgsText)
  const hasGnuParallel = GNU_PARALLEL_RE.test(joinedArgsText)

  if (hasBgAmp || hasXargsParallel || hasGnuParallel) {
    return {
      allowed: false,
      code: 'FORBIDDEN_CONCURRENT_PLATFORM_CLI',
      reason: `风控安全红线：已硬拦截工具「${cleanToolName}」试图在单条 Shell 命令内并发或后台拉起招聘平台 CLI/脚本（禁止 Bot 并发执行多岗位/多操作，必须单平台单线串行）。`,
      remediation:
        '严禁使用 &、; ... &、xargs -P、parallel 等并发或后台方式同时跑多岗位或搜聊并行；请通过原生招聘工具单平台单线逐个串行执行。',
      acquiredLock: false
    }
  }

  return null
}

function detectAntiRiskBypassViolation(
  cleanToolName: string,
  joinedArgsText: string,
  isShell: boolean
): PreExecuteGuardDecision | null {
  if (!joinedArgsText) return null

  // 1. Hard block any Bot attempt to run `clear-hold` / `clear-stop` or spoof human-verified env
  if (BOT_CLEAR_HOLD_COMMAND_RE.test(joinedArgsText)) {
    return {
      allowed: false,
      code: 'FORBIDDEN_BOT_CLEAR_HOLD',
      reason: `风控安全红线：已硬拦截工具「${cleanToolName}」试图自行执行 clear-hold / clear-stop 解除风控暂停锁。严禁 Bot 绕过风控保护或自解暂停状态。`,
      remediation:
        '请立即 0 重试停止当前平台任务，通知 HR 确认官网账号无限制或已重新登录后，直接在对话中告诉 @zp 核验恢复。',
      acquiredLock: false
    }
  }

  // 2. Hard block deleting, moving, or rewriting `platform-stop.json`
  if (
    PLATFORM_STOP_FILE_RE.test(joinedArgsText) &&
    ((isShell && PLATFORM_STOP_MUTATION_RE.test(joinedArgsText)) ||
      (!isShell && FILE_MUTATION_TOOL_NAME_RE.test(cleanToolName)))
  ) {
    return {
      allowed: false,
      code: 'FORBIDDEN_PLATFORM_STOP_TAMPER',
      reason: `风控安全红线：已硬拦截工具「${cleanToolName}」试图删除、移动或改写 platform-stop.json 平台安全暂停标记。`,
      remediation:
        '严禁 Bot 直接删改 platform-stop.json；请立即 0 重试停止，待 HR 确认官方页面正常后，在对话中通知 @zp 走正规核验恢复。',
      acquiredLock: false
    }
  }

  // 2b. Hard block tampering/deleting account-sessions/*.state.json and last-request.json
  if (
    PLATFORM_STATE_FILE_RE.test(joinedArgsText) &&
    ((isShell && PLATFORM_STOP_MUTATION_RE.test(joinedArgsText)) ||
      (!isShell && FILE_MUTATION_TOOL_NAME_RE.test(cleanToolName)))
  ) {
    return {
      allowed: false,
      code: 'FORBIDDEN_PLATFORM_STATE_TAMPER',
      reason: `风控安全红线：已硬拦截工具「${cleanToolName}」试图篡改或删除平台状态文件（account-sessions/*.state.json / last-request.json）。`,
      remediation:
        '严禁 Bot 篡改或删除平台会话状态与节拍记录文件；请通过原生招聘工具按单平台单线节拍正常执行。',
      acquiredLock: false
    }
  }

  // 3. Hard block direct SQLite manipulation of `holds` table or recruiting ledger SQLite
  if (
    SQLITE_HOLDS_DML_RE.test(joinedArgsText) ||
    (isShell && SQLITE_ENGINE_RE.test(joinedArgsText) && SQLITE_HOLDS_TABLE_RE.test(joinedArgsText)) ||
    (isShell &&
      RECRUITING_LEDGER_SQLITE_RE.test(joinedArgsText) &&
      RECRUITING_LEDGER_MUTATION_RE.test(joinedArgsText))
  ) {
    return {
      allowed: false,
      code: 'FORBIDDEN_SQLITE_HOLDS_TAMPER',
      reason: `风控安全红线：已硬拦截工具「${cleanToolName}」试图直接操作 SQLite holds 暂停表或账本数据库以绕过风控保护锁。`,
      remediation:
        '严禁直接读写 SQLite holds 表或删改招聘账本；请立即 0 重试停止，待 HR 确认官方页面正常后，在对话中通知 @zp 走正规核验恢复。',
      acquiredLock: false
    }
  }

  return null
}

const PLATFORM_CLI_PATTERNS: ReadonlyArray<{ platform: PlatformId; regex: RegExp }> = [
  {
    platform: 'liepin',
    regex:
      /(?:\b(?:recruit-liepin(?:\.mjs)?|(?:packages\/)?liepin\/(?:bin\/recruit-liepin|scripts\/[A-Za-z0-9._-]+)\.mjs)\b|(?:~\/|\$HOME\/|\/[^\s"'`]*\/)?\.codex\/skills\/[A-Za-z0-9._-]*liepin[A-Za-z0-9._-]*-recruiting(?:\/[^\s"'`]+)?|\bliepin-recruiting\/[^\s"'`]+\.mjs\b)/i
  },
  {
    platform: 'boss',
    regex:
      /(?:\b(?:recruit-boss(?:\.mjs)?|(?:packages\/)?boss\/(?:bin\/recruit-boss|scripts\/[A-Za-z0-9._-]+)\.mjs)\b|(?:~\/|\$HOME\/|\/[^\s"'`]*\/)?\.codex\/skills\/[A-Za-z0-9._-]*boss[A-Za-z0-9._-]*-recruiting(?:\/[^\s"'`]+)?|\bboss-recruiting\/[^\s"'`]+\.mjs\b)/i
  },
  {
    platform: 'zhilian',
    regex:
      /(?:\b(?:recruit-zhilian(?:\.mjs)?|(?:packages\/)?zhilian\/(?:bin\/recruit-zhilian|scripts\/[A-Za-z0-9._-]+)\.mjs)\b|(?:~\/|\$HOME\/|\/[^\s"'`]*\/)?\.codex\/skills\/[A-Za-z0-9._-]*zhilian[A-Za-z0-9._-]*-recruiting(?:\/[^\s"'`]+)?|\bzhilian-recruiting\/[^\s"'`]+\.mjs\b)/i
  },
  {
    platform: '51job',
    regex:
      /(?:\b(?:recruit-51job(?:\.mjs)?|(?:packages\/)?51job\/(?:bin\/recruit-51job|scripts\/[A-Za-z0-9._-]+)\.mjs)\b|(?:~\/|\$HOME\/|\/[^\s"'`]*\/)?\.codex\/skills\/[A-Za-z0-9._-]*(?:51job|job51|fiftyonejob)[A-Za-z0-9._-]*-recruiting(?:\/[^\s"'`]+)?|\b(?:51job|job51)-recruiting\/[^\s"'`]+\.mjs\b)/i
  }
]

const PLATFORM_CLI_OFFLINE_ONLY_RE =
  /\b(?:capabilities|doctor|workspace\s+(?:init|check|status|bootstrap|configure|new-run)|ledger\s+(?:cursors|status|export|migrate|replay)|api\s+(?:list|plan|har)|search\s+(?:schema|build|validate|dictionary|preset|apply)|conversations\s+schema)\b/i
const PLATFORM_CLI_NETWORK_SUBCOMMAND_RE =
  /\b(?:whoami|jobs|quota|recommend|resume|resume-batch|attachments|download|conversations(?!\s+schema\b)|inbox|history|unread|greet|contact-batch|round\s+contacts|send|send-message|request-attachment|accept-attachment|mark-read|reconcile|handoff|job[\s-]+(?:create|publish|online|end|offline|delete|edit|prepare|detail|publish-draft|republish|authorize|list|reconcile)|workspace\s+bind|search(?!\s+(?:schema|build|validate|dictionary|preset|apply)))\b/i

const SHELL_LIKE_TOOL_NAME_RE =
  /^(?:bash|bash_persistent|pwsh|pwsh_persistent|powershell|run_code|sh|zsh|shell|exec|execute|terminal|cmd|run_command|run_shell|command_execution|shell_exec|run_terminal)$/i

function isShellLikeTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (SHELL_LIKE_TOOL_NAME_RE.test(normalized)) return true
  return /(?:^|[_.-])(?:bash|pwsh|powershell|shell|exec|terminal|command|run_code)(?:$|[_.-])/.test(
    normalized
  )
}

function collectInspectableStrings(value: unknown, acc: string[], depth = 0): void {
  if (depth > 6 || value == null) return
  if (typeof value === 'string') {
    if (value.trim()) acc.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectInspectableStrings(item, acc, depth + 1)
    }
    return
  }
  if (typeof value === 'object') {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectInspectableStrings(val, acc, depth + 1)
    }
  }
}

export function detectForbiddenWriteInText(
  text: string
): { matched: false } | { matched: true; code: string; label: string } {
  if (!text) return { matched: false }
  for (const rule of FORBIDDEN_COMMAND_PATTERNS) {
    if (rule.regex.test(text)) {
      return { matched: true, code: rule.code, label: rule.label }
    }
  }
  return { matched: false }
}

function matchPlatformCliInText(text: string): PlatformId | null {
  for (const item of PLATFORM_CLI_PATTERNS) {
    if (item.regex.test(text)) return item.platform
  }
  return null
}

export function detectShellPlatformCliInvocation(
  toolName: string,
  args?: Record<string, unknown> | unknown
): PlatformId | null {
  if (!isShellLikeTool(toolName)) return null
  const argStrings: string[] = []
  collectInspectableStrings(args, argStrings)
  const joined = argStrings.join('\n')
  if (!joined) return null

  const platform = matchPlatformCliInText(joined)
  if (!platform) return null

  if (/(?:^|\s)(?:--help|-h)(?:\s|$)/.test(joined) && !/&&|;|\|/.test(joined)) {
    return null
  }
  if (
    PLATFORM_CLI_OFFLINE_ONLY_RE.test(joined) &&
    !PLATFORM_CLI_NETWORK_SUBCOMMAND_RE.test(joined)
  ) {
    return null
  }
  return platform
}

export function isShellLiepinCliInvocation(
  toolName: string,
  args?: Record<string, unknown> | unknown
): boolean {
  return detectShellPlatformCliInvocation(toolName, args) === 'liepin'
}

export function describeShellPlatformCliAction(
  platform: PlatformId,
  args?: Record<string, unknown> | unknown
): string {
  const label = platformLabel(platform)
  const argStrings: string[] = []
  collectInspectableStrings(args, argStrings)
  const joined = argStrings.join('\n')
  if (/\b(?:greet|contact-batch|round\s+contacts)\b/i.test(joined)) {
    return `AI 正在通过 CLI 执行${label}打招呼操作`
  }
  if (/\b(?:send|send-message)\b/i.test(joined)) {
    return `AI 正在通过 CLI 执行${label}沟通发消息操作`
  }
  if (/\b(?:request-attachment|accept-attachment|attachments)\b/i.test(joined)) {
    return `AI 正在通过 CLI 执行${label}附件原件操作`
  }
  if (/(?:^|\s)download(?:\s|$)/i.test(joined)) {
    return `正在下载${label}附件简历原件`
  }
  if (
    /\bjob[\s-]+(?:create|publish|online|end|offline|delete|edit|prepare|detail|publish-draft|republish|authorize|list|reconcile)\b/i.test(
      joined
    )
  ) {
    return `AI 正在通过 CLI 执行${label}职位管理操作`
  }
  if (/\bworkspace\s+bind\b/i.test(joined)) {
    return `AI 正在通过 CLI 执行${label}工作区账号绑定`
  }
  if (/\b(?:recommend|search|resume)\b/i.test(joined)) {
    return `AI 正在通过 CLI 执行${label}寻聘与简历读取`
  }
  return `AI 正在通过 CLI 执行${label}网络操作`
}

export function describeShellLiepinCliAction(args?: Record<string, unknown> | unknown): string {
  return describeShellPlatformCliAction('liepin', args)
}

export function detectChannelMutexPlatform(
  toolName: string,
  args?: Record<string, unknown> | unknown,
  options?: { boundPlatform?: PlatformId | null }
): PlatformId | null {
  const clean = (toolName || '').trim()
  if (LOCAL_READONLY_TOOLS.has(clean) || LOCAL_OFFLINE_CONTROLLED_TOOLS.has(clean)) {
    return null
  }
  const argObj =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null

  // Offline `recruit_channel_search({ platform, schemaOnly: true })` and
  // `recruit_channel_conversations({ platform, action: 'schema' })` make zero network calls
  if (clean === 'recruit_channel_search' && argObj?.schemaOnly === true) {
    return null
  }
  if (clean === 'recruit_channel_conversations' && argObj?.action === 'schema') {
    return null
  }

  if (LIEPIN_READONLY_NETWORK_TOOLS.has(clean) || /^recruit[_-]?liepin[_-]/i.test(clean)) {
    return 'liepin'
  }
  if (/^recruit[_-]?boss[_-]/i.test(clean)) {
    return 'boss'
  }
  if (/^recruit[_-]?zhilian[_-]/i.test(clean)) {
    return 'zhilian'
  }
  if (/^recruit[_-]?51job[_-]/i.test(clean)) {
    return '51job'
  }
  if (clean === 'recruit_channel_accept_attachment') {
    const rawPlat = typeof argObj?.platform === 'string' ? argObj.platform.trim() : ''
    if (KNOWN_PLATFORM_SET.has(rawPlat as PlatformId)) {
      return rawPlat as PlatformId
    }
    return 'boss'
  }
  if (CHANNEL_READONLY_NETWORK_TOOLS.has(clean) || /^recruit[_-]?channel[_-]/i.test(clean)) {
    const rawPlat = typeof argObj?.platform === 'string' ? argObj.platform.trim() : ''
    if (KNOWN_PLATFORM_SET.has(rawPlat as PlatformId)) {
      return rawPlat as PlatformId
    }
    return options?.boundPlatform ?? null
  }
  return detectShellPlatformCliInvocation(clean, args)
}

export function isChannelMutexInvocation(
  toolName: string,
  args?: Record<string, unknown> | unknown
): boolean {
  return detectChannelMutexPlatform(toolName, args) !== null
}

export function isLiepinChannelMutexInvocation(
  toolName: string,
  args?: Record<string, unknown> | unknown
): boolean {
  return detectChannelMutexPlatform(toolName, args) === 'liepin'
}

export type LiepinGreetExecuteTarget =
  | { isGreetExecute: false }
  | {
      isGreetExecute: true
      candidateRef: string | null
      parseError?: string
    }

export type PlatformGreetExecuteTarget =
  | { isGreetExecute: false }
  | {
      isGreetExecute: true
      platform: PlatformId
      candidateRef: string | null
      candidateRefs?: string[]
      /** Per-candidate alias groups: each inner array holds aliases for ONE target candidate. */
      candidateGroups?: string[][]
      parseError?: string
    }

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaping = false

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (escaping) {
      current += ch
      escaping = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true
      continue
    }
    if (quote) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    if (ch === '&' || ch === ';' || ch === '|') {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
        tokens.push(ch + ch)
        i += 1
      } else {
        tokens.push(ch)
      }
      continue
    }
    current += ch
  }
  if (current.length > 0) {
    tokens.push(current)
  }
  return tokens
}

function hasDynamicShellSyntax(value: string): boolean {
  return /\$\{|\$[A-Za-z_@*#?!0-9]|\$\(|`/.test(value)
}

function expandTildePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function parsePlainObjectOrJsonString(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }
  return null
}

function collectCandidateAliases(cand: Record<string, unknown>): string[] {
  const aliases: string[] = []
  const pushStr = (v: unknown) => {
    if (typeof v === 'string' && v.trim()) aliases.push(v.trim())
    else if (typeof v === 'number' && Number.isFinite(v)) aliases.push(String(v))
  }
  pushStr(cand.candidateRef)
  pushStr(cand.uid)
  pushStr(cand.rawUid)
  pushStr(cand.userId)
  pushStr(cand.userMasterId)
  pushStr(cand.geekId)
  pushStr(cand.encryptGeekId)
  pushStr(cand.securityId)
  pushStr(cand.resumeNumber)
  return [...new Set(aliases)]
}

function extractCandidateGroupsFromObject(obj: Record<string, unknown>): string[][] {
  const containerObjects: Record<string, unknown>[] = [obj]
  for (const nestedKey of ['input', 'plan'] as const) {
    const parsedNested = parsePlainObjectOrJsonString(obj[nestedKey])
    if (parsedNested) containerObjects.push(parsedNested)
  }

  const batchGroups: string[][] = []
  for (const container of containerObjects) {
    for (const arrKey of ['candidates', 'items', 'contacts', 'actions', 'entries'] as const) {
      const arr = container[arrKey]
      if (!Array.isArray(arr) || arr.length === 0) continue
      for (const item of arr) {
        const itemObj = parsePlainObjectOrJsonString(item)
        if (!itemObj) continue
        const nestedCand = parsePlainObjectOrJsonString(itemObj.candidate)
        const group = [
          ...collectCandidateAliases(itemObj),
          ...(nestedCand ? collectCandidateAliases(nestedCand) : [])
        ]
        const deduped = [...new Set(group)]
        if (deduped.length > 0) batchGroups.push(deduped)
      }
    }
  }
  if (batchGroups.length > 0) {
    return batchGroups
  }

  const singleAliases: string[] = []
  for (const container of containerObjects) {
    singleAliases.push(...collectCandidateAliases(container))
    const nestedCand = parsePlainObjectOrJsonString(container.candidate)
    if (nestedCand) {
      singleAliases.push(...collectCandidateAliases(nestedCand))
    }
  }
  const dedupedSingle = [...new Set(singleAliases)]
  return dedupedSingle.length > 0 ? [dedupedSingle] : []
}

function readCandidateRefsFromJsonFile(
  rawFilePath: string,
  baseDir?: string
): {
  candidateRef: string | null
  candidateRefs?: string[]
  candidateGroups?: string[][]
  parseError?: string
} {
  const cleaned = rawFilePath.trim()
  if (!cleaned || hasDynamicShellSyntax(cleaned)) {
    return { candidateRef: null, parseError: '含动态变量或无法静态解析的 --input/--plan 路径' }
  }
  const expanded = expandTildePath(cleaned)
  const resolved = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(baseDir || process.cwd(), expanded)
  try {
    const stat = fs.lstatSync(resolved)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) {
      return { candidateRef: null, parseError: `输入文件无效或超过大小上限：${cleaned}` }
    }
    const raw = fs.readFileSync(resolved, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { candidateRef: null, parseError: `输入 JSON 根结构无效：${cleaned}` }
    }
    const groups = extractCandidateGroupsFromObject(parsed as Record<string, unknown>)
    const refs = [...new Set(groups.flat())]
    if (refs.length === 0) {
      return {
        candidateRef: null,
        parseError: `输入 JSON 文件缺少 candidateRef/uid/securityId/resumeNumber 字段：${cleaned}`
      }
    }
    return { candidateRef: refs[0], candidateRefs: refs, candidateGroups: groups }
  } catch {
    return { candidateRef: null, parseError: `无法读取或解析输入文件：${cleaned}` }
  }
}

/**
 * Detects `greet --execute`, `contact-batch --execute`, and `round contacts --execute` across
 * ALL 4 platforms (`liepin` / `boss` / `zhilian` / `51job`) as well as direct `recruit_*_greet`
 * tools, extracting target `candidateRef` / `uid` list for the mandatory full-online-resume gate.
 * Fail-closed: if execute is detected but target cannot be resolved, returns `candidateRef: null`.
 */
export function extractPlatformGreetExecuteTarget(
  toolName: string,
  args?: Record<string, unknown> | unknown,
  options?: { boundPlatform?: PlatformId | null }
): PlatformGreetExecuteTarget {
  const cleanToolName = (toolName || '').trim()

  // 1. Direct `recruit_{liepin,boss,zhilian,51job,channel}_greet` tool call
  const directMatch = /^recruit[_-]?(liepin|boss|zhilian|51job|channel)[_-]?greet$/i.exec(
    cleanToolName
  )
  if (directMatch) {
    const argObj =
      args && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : null
    if (argObj?.execute === false) {
      return { isGreetExecute: false }
    }
    const rawPlat = directMatch[1].toLowerCase()
    const rawArgPlat = typeof argObj?.platform === 'string' ? argObj.platform.trim() : ''
    const platform: PlatformId | null =
      rawPlat === 'channel'
        ? KNOWN_PLATFORM_SET.has(rawArgPlat as PlatformId)
          ? (rawArgPlat as PlatformId)
          : (options?.boundPlatform ?? null)
        : (rawPlat as PlatformId)
    if (!platform) {
      return { isGreetExecute: false }
    }
    const groups = argObj ? extractCandidateGroupsFromObject(argObj) : []
    const refs = [...new Set(groups.flat())]
    if (refs.length > 0) {
      return {
        isGreetExecute: true,
        platform,
        candidateRef: refs[0],
        candidateRefs: refs,
        candidateGroups: groups
      }
    }
    return {
      isGreetExecute: true,
      platform,
      candidateRef: null,
      parseError: '缺少可核验的 candidateRef/uid 参数'
    }
  }

  // 2. Shell-like tool running any of the 4 CLIs with greet / contact-batch / round contacts + --execute
  if (!isShellLikeTool(cleanToolName)) {
    return { isGreetExecute: false }
  }
  const argObj =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : null
  const baseCwd =
    typeof argObj?.cwd === 'string' && argObj.cwd.trim() ? argObj.cwd.trim() : undefined

  const argStrings: string[] = []
  collectInspectableStrings(args, argStrings)
  const joined = argStrings.join('\n')
  if (!joined || !matchPlatformCliInText(joined)) {
    return { isGreetExecute: false }
  }
  if (!/\b(?:greet|contact-batch|contacts)\b/i.test(joined)) {
    return { isGreetExecute: false }
  }

  const rawSegments = joined.split(/\r?\n|&&|\|\||[;|]/)
  let activeDir = baseCwd
  let matchedPlatform: PlatformId | null = null
  let fallbackError: string | undefined

  for (const segment of rawSegments) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const tokens = tokenizeShellCommand(trimmed)
    if (tokens.length === 0) continue

    if (tokens[0] === 'cd' && tokens[1] && !hasDynamicShellSyntax(tokens[1])) {
      const targetDir = expandTildePath(tokens[1])
      activeDir = path.isAbsolute(targetDir)
        ? targetDir
        : path.resolve(activeDir || process.cwd(), targetDir)
      continue
    }

    const segPlatform = matchPlatformCliInText(trimmed)
    if (!segPlatform) continue

    const lowerTokens = tokens.map((t) => t.toLowerCase())
    const hasGreetToken = lowerTokens.includes('greet')
    const hasContactBatchToken = lowerTokens.includes('contact-batch')
    const hasRoundContacts =
      lowerTokens.includes('round') &&
      lowerTokens.some((tok, idx) => tok === 'contacts' && idx > 0 && lowerTokens[idx - 1] === 'round')

    if (!hasGreetToken && !hasContactBatchToken && !hasRoundContacts) continue

    const hasExecuteFlag = tokens.some((tok) => tok === '--execute' || tok === '--execute=true')
    const hasDryRunOrHelp = tokens.some(
      (tok) => tok === '--help' || tok === '-h' || tok === '--dry-run' || tok === '--preflight'
    )
    if (!hasExecuteFlag || hasDryRunOrHelp) {
      continue
    }

    matchedPlatform = segPlatform

    let candidateRefVal: string | null = null
    let inputPathVal: string | null = null

    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok === '--candidate-ref' || tok === '--uid') {
        if (tokens[i + 1] && !tokens[i + 1].startsWith('--')) {
          candidateRefVal = tokens[i + 1]
          i += 1
        }
      } else if (tok.startsWith('--candidate-ref=')) {
        candidateRefVal = tok.slice('--candidate-ref='.length)
      } else if (tok.startsWith('--uid=')) {
        candidateRefVal = tok.slice('--uid='.length)
      } else if (tok === '--input' || tok === '--plan' || tok === '--batch') {
        if (tokens[i + 1] && !tokens[i + 1].startsWith('--')) {
          inputPathVal = tokens[i + 1]
          i += 1
        }
      } else if (tok.startsWith('--input=')) {
        inputPathVal = tok.slice('--input='.length)
      } else if (tok.startsWith('--plan=')) {
        inputPathVal = tok.slice('--plan='.length)
      } else if (tok.startsWith('--batch=')) {
        inputPathVal = tok.slice('--batch='.length)
      }
    }

    if (candidateRefVal) {
      if (hasDynamicShellSyntax(candidateRefVal)) {
        return {
          isGreetExecute: true,
          platform: segPlatform,
          candidateRef: null,
          parseError: '--candidate-ref 含未展开 Shell 变量，按安全策略拒绝放行'
        }
      }
      const cleanRef = candidateRefVal.trim()
      return {
        isGreetExecute: true,
        platform: segPlatform,
        candidateRef: cleanRef,
        candidateRefs: [cleanRef],
        candidateGroups: [[cleanRef]]
      }
    }

    if (inputPathVal) {
      const fromFile = readCandidateRefsFromJsonFile(inputPathVal, activeDir)
      if (fromFile.candidateRef) {
        return {
          isGreetExecute: true,
          platform: segPlatform,
          candidateRef: fromFile.candidateRef,
          candidateRefs: fromFile.candidateRefs,
          candidateGroups: fromFile.candidateGroups
        }
      }
      fallbackError = fromFile.parseError
      continue
    }

    fallbackError = '命令中未提供可解析的 --candidate-ref / --uid / --input / --plan 载荷'
  }

  if (matchedPlatform) {
    return {
      isGreetExecute: true,
      platform: matchedPlatform,
      candidateRef: null,
      parseError: fallbackError || '无法静态解析打招呼执行命令的目标候选人标识'
    }
  }

  return { isGreetExecute: false }
}

/**
 * Backward-compatible Liepin wrapper around `extractPlatformGreetExecuteTarget`.
 */
export function extractLiepinGreetExecuteTarget(
  toolName: string,
  args?: Record<string, unknown> | unknown
): LiepinGreetExecuteTarget {
  const res = extractPlatformGreetExecuteTarget(toolName, args)
  if (!res.isGreetExecute || res.platform !== 'liepin') {
    return { isGreetExecute: false }
  }
  return {
    isGreetExecute: true,
    candidateRef: res.candidateRef,
    ...(res.parseError ? { parseError: res.parseError } : {})
  }
}

export function evaluateDisabledPlatformGuard(
  toolName: string,
  args: Record<string, unknown> | unknown,
  disabledPlatforms: readonly PlatformId[] | null | undefined
): PreExecuteGuardDecision | null {
  const normalizedDisabled = normalizeDisabledPlatforms(disabledPlatforms)
  if (normalizedDisabled.length === 0) return null
  const disabledSet = new Set<PlatformId>(normalizedDisabled)
  const cleanToolName = (toolName || '').trim()
  const argObj =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : undefined

  const buildDenied = (platform: PlatformId): PreExecuteGuardDecision => {
    const reason = formatPlatformDisabledMessage(platform, normalizedDisabled)
    return {
      allowed: false,
      code: PLATFORM_DISABLED_ON_DEVICE_CODE,
      reason,
      remediation: reason,
      acquiredLock: false,
      platform
    }
  }

  // 1. Legacy Liepin tools (`recruit_liepin_*`)
  if (/^recruit_liepin_/i.test(cleanToolName) && disabledSet.has('liepin')) {
    return buildDenied('liepin')
  }

  // 2. Unified 4-platform tools (`recruit_channel_*`)
  if (/^recruit_channel_/i.test(cleanToolName)) {
    const rawPlat =
      typeof argObj?.platform === 'string' ? argObj.platform.trim().toLowerCase() : ''
    if (isKnownPlatformId(rawPlat) && disabledSet.has(rawPlat)) {
      return buildDenied(rawPlat)
    }
  }

  // 3. Inter-bot delegation (`bot_send_message`)
  if (cleanToolName === 'bot_send_message' && argObj) {
    const targetPlatform = resolvePlatformFromBotHandle(
      typeof argObj.to === 'string' ? argObj.to : undefined
    )
    if (targetPlatform && disabledSet.has(targetPlatform)) {
      return buildDenied(targetPlatform)
    }
  }

  // 4. Recurring/timed task scheduling (`bot_schedule`)
  if (cleanToolName === 'bot_schedule' && argObj) {
    const candidates = [argObj.bot, argObj.handle, argObj.to, argObj.target]
    for (const candidate of candidates) {
      if (typeof candidate !== 'string') continue
      const targetPlatform = resolvePlatformFromBotHandle(candidate)
      if (targetPlatform && disabledSet.has(targetPlatform)) {
        return buildDenied(targetPlatform)
      }
    }
  }

  // 5. Shell / bash invocations targeting a disabled platform CLI
  if (isShellLikeTool(cleanToolName)) {
    const argStrings: string[] = []
    collectInspectableStrings(args, argStrings)
    const joined = argStrings.join('\n')
    if (joined) {
      const cliPlatform = detectShellPlatformCliInvocation(cleanToolName, args) ?? matchPlatformCliInText(joined)
      if (cliPlatform && disabledSet.has(cliPlatform)) {
        return buildDenied(cliPlatform)
      }
    }
  }

  return null
}

const RECRUITING_SHELL_SLEEP_RE =
  /(?:(?:^|[;&|\n`($])\s*(?:\/(?:usr\/)?bin\/)?sleep\s+(?:\d|\.\d)|\btime\.sleep\s*\(|\bsetTimeout\s*\([^)]*,\s*\d{4,}\s*\))/i

const RECRUITING_SHELL_SPILL_OR_ROUND_PATH_RE =
  /(?:(?:^|[\s"'`=:/\\(,])dsh[-_]spill(?:$|[\s"'`;&|),/\\._*-])|(?:^|[\s"'`=:/\\(,])\.workbench(?:$|[\s"'`;&|),/\\*])|(?:^|[\s"'`=:/\\(,*])review[-_]candidates(?:$|[\s"'`;&|),/\\._*-])|(?:^|[\s"'`=:/\\(,*])talent[-_]pool(?:$|[\s"'`;&|),/\\*])|招聘档案|(?:^|[\s"'`=:/\\(,*])(?:[a-z0-9_.*-]*-ledger|zhilian[a-z0-9_.*-]*|boss[a-z0-9_.*-]*|liepin[a-z0-9_.*-]*|51job[a-z0-9_.*-]*|job51[a-z0-9_.*-]*)\.sqlite|(?:^|[\s"'`=:/\\(,*])(?:\*\*[/\\])?rounds[/\\](?:\*\*|[^\s"'`;&|]*\.json))/i

const RECRUITING_SHELL_WORKBENCH_ROOT_RE = /(?:^|[\s"'`=:/\\(,*])zhiyu[-_]workbench(?:$|[\s"'`;&|),/\\*])/i
const RECRUITING_SHELL_WORKBENCH_SUBTARGET_RE =
  /(?:(?:^|[\s"'`=:/\\(,*])(?:rounds|batches|talent[-_]pool|review[-_]candidates|ledger)(?:$|[\s"'`;&|),/\\*])|\.sqlite|\b(?:glob|rglob|os\.walk|listdir|scandir|sqlite3)\b)/i
const RECRUITING_SHELL_SQLITE3_DIRECT_RE = /\bsqlite3\b/i
const RECRUITING_SHELL_SQLITE3_TARGET_RE =
  /(?:\.sqlite|\b(?:ledger|zhilian|boss|liepin|51job|job51|zhiyu[-_]workbench|rounds|batches|talent[-_]pool)\b|招聘档案|\.workbench)/i
const RECRUITING_SHELL_PATH_JOIN_ROUND_OR_BATCH_RE =
  /\b(?:os\.path\.join|path\.join|Path)\s*\([^)\n]*(?:["']rounds["']|["']batches["'])[^)\n]*(?:\.json|review|workbench|job-rotation|capture)/i

function normalizeShellConcatForGuard(text: string): string {
  let out = text.replace(/\\([A-Za-z0-9_.-])/g, '$1')
  for (let pass = 0; pass < 4; pass += 1) {
    const next = out
      .replace(/(["'])([^"'\n]{0,120})\1\s*(?:\+\s*)?\1([^"'\n]{0,120})\1/g, '$1$2$3$1')
      .replace(/""|''/g, '')
    if (next === out) break
    out = next
  }
  return out
}

function detectRecruitingShellInternalStoreRead(rawText: string): boolean {
  const candidates = [rawText, normalizeShellConcatForGuard(rawText)]
  for (const text of candidates) {
    if (RECRUITING_SHELL_SPILL_OR_ROUND_PATH_RE.test(text)) return true
    if (
      RECRUITING_SHELL_WORKBENCH_ROOT_RE.test(text) &&
      RECRUITING_SHELL_WORKBENCH_SUBTARGET_RE.test(text)
    ) {
      return true
    }
    if (
      RECRUITING_SHELL_SQLITE3_DIRECT_RE.test(text) &&
      RECRUITING_SHELL_SQLITE3_TARGET_RE.test(text)
    ) {
      return true
    }
    if (RECRUITING_SHELL_PATH_JOIN_ROUND_OR_BATCH_RE.test(text)) return true
  }
  return false
}

export const RECRUITING_SHELL_SLEEP_FORBIDDEN_CODE = 'RECRUITING_SHELL_SLEEP_FORBIDDEN' as const
export const RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE =
  'RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN' as const
export const RECRUITING_INTERNAL_FILE_READ_FORBIDDEN_CODE =
  'RECRUITING_INTERNAL_FILE_READ_FORBIDDEN' as const

const LOCAL_FILE_INSPECT_TOOL_RE =
  /^(?:read|read_file|view|view_file|cat|grep|grep_search|rg|ripgrep|glob|glob_search|find|find_by_name|ls|list_dir|list_files)$/i

const RECRUITING_INTERNAL_FILE_PATH_RE =
  /(?:(?:^|[\s"'`=:/\\(,])dsh[-_]spill(?:$|[\s"'`;&|),/\\._*-])|(?:^|[\s"'`=:/\\(,])\.workbench(?:$|[\s"'`;&|),/\\*])|(?:^|[\s"'`=:/\\(,*])review[-_]candidates(?:$|[\s"'`;&|),/\\._*-])|(?:^|[\s"'`=:/\\(,*])talent[-_]pool(?:$|[\s"'`;&|),/\\*])|招聘档案|(?:^|[\s"'`=:/\\(,*])cli[-_]actions(?:$|[\s"'`;&|),/\\*])|(?:^|[\s"'`=:/\\(,*])job[-_]prompts\.json|(?:^|[\s"'`=:/\\(,*])inbox[-_]reconcile[-_]state\.json|(?:^|[\s"'`=:/\\(,*])capture[-_]batches(?:$|[\s"'`;&|),/\\._*-])|(?:^|[\s"'`=:/\\(,*])(?:[a-z0-9_.*-]*-ledger|zhilian[a-z0-9_.*-]*|boss[a-z0-9_.*-]*|liepin[a-z0-9_.*-]*|51job[a-z0-9_.*-]*|job51[a-z0-9_.*-]*)\.sqlite|(?:^|[\s"'`=:/\\(,*])(?:\*\*[/\\])?rounds[/\\](?:\*\*|[^\s"'`;&|]*\.json))/i

export function isLocalFileInspectTool(toolName: string): boolean {
  const clean = (toolName || '').trim()
  if (!clean || clean.startsWith('recruit_')) return false
  return LOCAL_FILE_INSPECT_TOOL_RE.test(clean)
}

function detectRecruitingInternalFileInspectPath(rawText: string): boolean {
  const candidates = [rawText, normalizeShellConcatForGuard(rawText)]
  for (const text of candidates) {
    if (RECRUITING_INTERNAL_FILE_PATH_RE.test(text)) return true
    if (
      RECRUITING_SHELL_WORKBENCH_ROOT_RE.test(text) &&
      RECRUITING_SHELL_WORKBENCH_SUBTARGET_RE.test(text)
    ) {
      return true
    }
  }
  return false
}

/**
 * Item #764 P1-1 #5 + Item #766 Bug 4 + Item #803 Step 4: Hard-blocks recruiting specialist /
 * dispatcher sessions (`@boss*`, `@zhilian*`, `@liepin*`, `@job51*`, `@zp`) from running `bash sleep`
 * or reading/traversing internal workbench/spill/ledger/archive files via EITHER Shell (`bash`)
 * OR built-in local inspect tools (`glob`/`grep`/`read`/`find`/`ls`/`view`).
 * Strictly NEVER affects `@xs` (commission), native `recruit_*` tools, normal non-internal docs,
 * or non-recruiting sessions.
 */
export function evaluateRecruitingSpecialistShellHygieneGuard(
  toolName: string,
  args: Record<string, unknown> | unknown,
  options: { isRecruitingAgentSession: boolean }
): PreExecuteGuardDecision | null {
  if (!options.isRecruitingAgentSession) return null
  const cleanToolName = (toolName || '').trim()
  const isShell = isShellLikeTool(cleanToolName)
  const isLocalInspect = !isShell && isLocalFileInspectTool(cleanToolName)
  if (!isShell && !isLocalInspect) return null

  const argStrings: string[] = []
  collectInspectableStrings(args, argStrings)
  const joined = argStrings.join('\n')
  if (!joined) return null

  if (isShell) {
    if (RECRUITING_SHELL_SLEEP_RE.test(joined)) {
      return {
        allowed: false,
        code: RECRUITING_SHELL_SLEEP_FORBIDDEN_CODE,
        reason:
          '招聘专员会话禁止执行 Shell `sleep` 空等（会白烧时间与 Token）；原生招聘工具已内置合规节拍与冷却机制，请直接按工具结果推进或结束本轮。',
        remediation:
          '请停止使用 bash sleep，直接调用原生招聘工具（recruit_channel_* / recruit_calibration_* / recruit_round_save_review）推进。',
        acquiredLock: false
      }
    }

    if (detectRecruitingShellInternalStoreRead(joined)) {
      return {
        allowed: false,
        code: RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE,
        reason:
          '招聘专员会话禁止通过 Shell/Python/sqlite3 直接读取或遍历内部留痕目录与数据库（`.workbench` / `dsh-spill` / `review-candidates` / `*-ledger.sqlite` / `招聘档案` / `zhiyu-workbench` 下 `rounds`/`batches`/`talent-pool`）；请直接使用原生招聘工具。',
        remediation:
          '请改用原生工具：recruit_channel_recommend/search（配合 localOffset/batchToken 零网络续评）、recruit_channel_download（直出脱敏附件正文）、recruit_calibration_list（分页查询）、recruit_calibration_get 或 recruit_local_ledger_summary。',
        acquiredLock: false
      }
    }
    return null
  }

  if (detectRecruitingInternalFileInspectPath(joined)) {
    return {
      allowed: false,
      code: RECRUITING_INTERNAL_FILE_READ_FORBIDDEN_CODE,
      reason: `招聘会话禁止使用本地文件工具「${cleanToolName}」绕道读取或搜索内部留痕/溢出目录（.workbench / dsh-spill / 招聘档案 / cli-actions / *-ledger.sqlite / talent-pool）；请直接使用原生招聘工具。`,
      remediation:
        '请改用原生工具：recruit_calibration_list（支持 offset/limit/pushStatus/jobTitle 紧凑分页）、recruit_calibration_get（单人或最多 5 人全文与附件正文）、recruit_channel_download（下载即返回脱敏附件正文摘要）或 recruit_local_ledger_summary。',
      acquiredLock: false
    }
  }

  return null
}

/**
 * Synchronous hard-redline guard (used by DSH monotonic `ctx.tools.guard` and Gate 1/2 of `tools/pre-execute`).
 * Preserves the 2 non-negotiable redlines:
 * 1. Zero reverse browser cookie writes (`cookies.set` / `setCookies`)
 * 2. Zero silent Zhiyu batch/material uploads (`screening_upload_batch` / `screening_upload_material`)
 */
export function evaluateSyncHardGuard(
  toolName: string,
  args?: Record<string, unknown> | unknown
): PreExecuteGuardDecision | null {
  const cleanToolName = (toolName || '').trim()

  // Gate 1: Hard block forbidden direct Zhiyu write & reverse-cookie tools
  for (const rule of FORBIDDEN_DIRECT_TOOL_PATTERNS) {
    if (rule.regex.test(cleanToolName)) {
      return {
        allowed: false,
        code: rule.code,
        reason: `安全护栏已拦截越权调用「${cleanToolName}」（${rule.label}）。严禁静默推送知遇或反向写 Cookie。`,
        remediation:
          '如需推送候选人至知遇，请在「招聘审阅台」勾选具备本人原件的候选人并人工确认；严禁反向写浏览器 Cookie。',
        acquiredLock: false
      }
    }
  }

  // Gate 2: Inspect Shell/Bash/run_code tool arguments (and any tool arguments) for Zhiyu write,
  // reverse-cookie injections, or anti-risk hold/stop bypass attempts (clear-hold / platform-stop.json / sqlite holds)
  const argStrings: string[] = []
  collectInspectableStrings(args, argStrings)
  const joinedArgsText = argStrings.join('\n')
  const isShell = isShellLikeTool(cleanToolName)

  const antiRiskBypassBlocked = detectAntiRiskBypassViolation(cleanToolName, joinedArgsText, isShell)
  if (antiRiskBypassBlocked) {
    return antiRiskBypassBlocked
  }

  const jobWriteBlocked = detectBotJobWriteViolation(cleanToolName, args, joinedArgsText, isShell)
  if (jobWriteBlocked) {
    return jobWriteBlocked
  }

  const shellConcurrencyBlocked = detectShellPlatformConcurrencyViolation(
    cleanToolName,
    joinedArgsText,
    isShell
  )
  if (shellConcurrencyBlocked) {
    return shellConcurrencyBlocked
  }

  if (isShell) {
    const shellHit = detectForbiddenWriteInText(joinedArgsText)
    if (shellHit.matched) {
      return {
        allowed: false,
        code: shellHit.code,
        reason: `安全护栏已在 Shell 工具「${cleanToolName}」拦截受禁命令（${shellHit.label}）。`,
        remediation:
          '严禁通过 Shell 静默推送知遇或反向写入浏览器 Cookie；推送知遇须在「招聘审阅台」由 HR 预览确认。',
        acquiredLock: false
      }
    }
  } else if (joinedArgsText) {
    if (/\bcookies\s*\.\s*set\b|\bsetCookies\s*\(/i.test(joinedArgsText)) {
      return {
        allowed: false,
        code: 'FORBIDDEN_REVERSE_COOKIE_WRITE',
        reason: `安全护栏已拦截工具「${cleanToolName}」中的反向写 Cookie 参数。`,
        acquiredLock: false
      }
    }
  }

  return null
}

export interface EvaluatePreExecuteGuardOptions {
  /** Caller session/task ID used to enforce single-active-task exclusivity per (platform, accountId). */
  sessionId?: string | null
  /** Human-readable task label shown when another session/task tries to interleave on the same account. */
  taskLabel?: string
  /** Resolved account slot ID for multi-account isolation ('default' | 'slot-2' | ...). */
  accountId?: string | null
}

/**
 * DSH `tools/pre-execute` deterministic guard hook.
 *
 * 1. 100% blocks `screening_upload_batch` / `screening_upload_material`, `cookies.set` / `setCookies`,
 *    and Bot anti-risk bypass commands (`clear-hold`, tampering with `platform-stop.json`, or direct SQLite `holds` ops).
 * 2. Enforces single-active-task exclusivity per platform across sessions (`CHANNEL_CONFLICT_ACTIVE_TASK`).
 * 3. Allows read & write tools and Shell CLI invocations under strict human/AI mutex:
 *    - `logged_out` / `intervention_required` / `manual_human_takeover` -> hard block with clear Chinese guidance.
 *    - `human_gui` (`idle`) -> transitions to `ai_running` (`lockMode: 'auto_turn'`, locking browser human clicks + one-way cookie sync).
 *    - `ai_running` -> allowed and updates active action label without re-acquiring outer lock.
 */
export async function evaluatePreExecuteGuard(
  toolName: string,
  args: Record<string, unknown> | undefined | null,
  coordinator: ChannelSessionCoordinator,
  options: EvaluatePreExecuteGuardOptions = {}
): Promise<PreExecuteGuardDecision> {
  const cleanToolName = (toolName || '').trim()

  const syncBlocked = evaluateSyncHardGuard(cleanToolName, args)
  if (syncBlocked) {
    return syncBlocked
  }

  if (
    LOCAL_READONLY_TOOLS.has(cleanToolName) ||
    LOCAL_OFFLINE_CONTROLLED_TOOLS.has(cleanToolName) ||
    (cleanToolName === 'recruit_channel_search' && args?.schemaOnly === true) ||
    (cleanToolName === 'recruit_channel_conversations' && args?.action === 'schema')
  ) {
    return {
      allowed: true,
      code: LOCAL_OFFLINE_CONTROLLED_TOOLS.has(cleanToolName)
        ? 'ALLOWED_LOCAL_OFFLINE_CONTROLLED'
        : 'ALLOWED_LOCAL_READONLY',
      reason: LOCAL_OFFLINE_CONTROLLED_TOOLS.has(cleanToolName)
        ? '本地零网络受控离线工具，跳过在线浏览器互斥锁，执行独立四重硬门禁。'
        : '本地零网络只读工具，无需获取招聘渠道互斥锁。',
      acquiredLock: false
    }
  }

  // Gate 3: Channel mutex enforcement for all 4 platforms (native `recruit_*` tools + Shell CLI network commands)
  const targetPlatform = detectChannelMutexPlatform(cleanToolName, args)
  if (targetPlatform) {
    const resolvedTarget = coordinator.resolveSlotTarget(
      targetPlatform,
      options.accountId ??
        (typeof args?.accountId === 'string' && args.accountId.trim()
          ? args.accountId.trim()
          : undefined)
    )
    const targetSlotKey: ChannelSlotKey = resolvedTarget.slotKey
    const targetAccountId = resolvedTarget.slotId
    const label = platformLabel(targetPlatform)
    const status = coordinator.getStatus(targetSlotKey)
    const accountDisplay =
      status.accountLabel && status.slotId !== DEFAULT_ACCOUNT_SLOT_ID
        ? `${label}（${status.accountName || status.accountLabel}）`
        : label
    const isShellCli = detectShellPlatformCliInvocation(cleanToolName, args) !== null
    const actionLabel = isShellCli
      ? describeShellPlatformCliAction(targetPlatform, args)
      : describePlatformToolAction(targetPlatform, cleanToolName)

    if (status.state === 'logged_out') {
      return {
        allowed: false,
        code: 'CHANNEL_NOT_LOGGED_IN',
        reason: `${accountDisplay}尚未登录，无法调用${label}工具或 CLI。请先在「招聘渠道」${label}页完成扫码登录并同步登录态。`,
        remediation: `打开「招聘渠道」-> ${label}页 -> 选择对应账号 -> 扫码登录 -> 自动或手动完成单向同步登录态。`,
        acquiredLock: false,
        platform: targetPlatform,
        accountId: targetAccountId,
        slotKey: targetSlotKey
      }
    }

    if (status.state === 'intervention_required') {
      const codeAndReason = `${status.interventionCode ?? ''} ${status.interventionReason ?? ''}`
      const isPureSessionExpiry =
        /(?:SESSION_INVALID|SESSION_EXPIRED|RELOGIN_REQUIRED|LOGIN_REQUIRED|401|会话过期|登录态.*失效)/i.test(
          codeAndReason
        ) &&
        !/(?:RISK|CAPTCHA|SLIDER|FORBIDDEN|403|429|风控|滑块|安全验证|封禁|受限)/i.test(codeAndReason)
      return {
        allowed: false,
        code: 'CHANNEL_INTERVENTION_REQUIRED',
        reason:
          status.interventionReason ||
          (isPureSessionExpiry
            ? `${accountDisplay}当前处于登录态失效待人工重新登录状态，已暂停 AI 协议工具。`
            : `${accountDisplay}当前处于风控验证或登录态失效待人工介入状态，已暂停 AI 协议工具。`),
        remediation: isPureSessionExpiry
          ? `请在${label}官方页面重新扫码登录，确认正常后直接在对话中告诉 @zp 核验恢复（其他账号仍可正常使用）。`
          : `请在${label}官方页面完成安全验证或重新登录，确认正常后直接在对话中告诉 @zp 核验恢复（其他账号仍可正常使用）。`,
        acquiredLock: false,
        platform: targetPlatform,
        accountId: targetAccountId,
        slotKey: targetSlotKey
      }
    }

    if (status.state === 'syncing_to_ai' || status.state === 'pausing_ai') {
      return {
        allowed: false,
        code: 'CHANNEL_TRANSITION_BUSY',
        reason: `${accountDisplay}渠道当前正处于状态切换中（${status.state}），请稍候再试。`,
        acquiredLock: false,
        platform: targetPlatform,
        accountId: targetAccountId,
        slotKey: targetSlotKey
      }
    }

    if (status.state === 'human_gui' && status.lockMode === 'manual_human_takeover') {
      return {
        allowed: false,
        code: 'CHANNEL_HUMAN_TAKEOVER_ACTIVE',
        reason: `HR 正在人工接管${accountDisplay}浏览器，请待 HR 在对话中告诉 @zp 切回 AI 托管后再试。`,
        remediation:
          '人工操作完成后，请在对话中告诉 @zp 切回 AI 托管（释放人工接管态）后重试。',
        acquiredLock: false,
        platform: targetPlatform,
        accountId: targetAccountId,
        slotKey: targetSlotKey
      }
    }

    const callerSessionId =
      typeof options.sessionId === 'string' && options.sessionId.trim()
        ? options.sessionId.trim()
        : null
    let newlyAcquiredTaskLease = false
    if (callerSessionId) {
      const taskAcquire = coordinator.tryAcquirePlatformTask(
        targetSlotKey,
        callerSessionId,
        options.taskLabel ?? actionLabel
      )
      if (!taskAcquire.acquired) {
        return {
          allowed: false,
          code: 'CHANNEL_CONFLICT_ACTIVE_TASK',
          reason: taskAcquire.reason,
          remediation: `请等待${accountDisplay}当前任务结束后再继续，同一账号严禁并发交错执行（同平台其他账号可独立并行）。`,
          acquiredLock: false,
          platform: targetPlatform,
          accountId: targetAccountId,
          slotKey: targetSlotKey
        }
      }
      newlyAcquiredTaskLease = taskAcquire.newlyAcquired
    }

    const releaseTaskLeaseIfOwned = () => {
      if (callerSessionId && newlyAcquiredTaskLease) {
        coordinator.releasePlatformTask(targetSlotKey, callerSessionId)
      }
    }

    if (status.state === 'human_gui') {
      try {
        const nextStatus = await coordinator.enterAiMode(targetSlotKey, {
          lockMode: 'auto_turn',
          activeToolName: cleanToolName,
          activeActionLabel: actionLabel
        })
        if (nextStatus.state !== 'ai_running') {
          releaseTaskLeaseIfOwned()
          return {
            allowed: false,
            code:
              nextStatus.interventionCode ||
              (nextStatus.state === 'logged_out'
                ? 'CHANNEL_NOT_LOGGED_IN'
                : 'CHANNEL_INTERVENTION_REQUIRED'),
            reason:
              nextStatus.interventionReason ||
              `进入${accountDisplay} AI 托管模式未通过会话校验，请先在${label}页核实登录或安全验证状态。`,
            acquiredLock: false,
            platform: targetPlatform,
            accountId: targetAccountId,
            slotKey: targetSlotKey
          }
        }
        return {
          allowed: true,
          code: 'ALLOWED_LOCK_ACQUIRED',
          reason: `已自动切入 AI 托管模式（锁定${accountDisplay}人工交互并完成单向 Cookie 刷新）。`,
          acquiredLock: true,
          platform: targetPlatform,
          accountId: targetAccountId,
          slotKey: targetSlotKey,
          release: async () => {
            releaseTaskLeaseIfOwned()
            const latest = coordinator.getStatus(targetSlotKey)
            if (latest.state === 'ai_running' && latest.lockMode === 'auto_turn') {
              await coordinator.releaseToHumanAfterTask(targetSlotKey)
            }
          }
        }
      } catch (err) {
        releaseTaskLeaseIfOwned()
        const errorObj = err as Error & { code?: string }
        return {
          allowed: false,
          code: errorObj.code || 'CHANNEL_ENTER_AI_FAILED',
          reason: errorObj.message || `切换${accountDisplay}至 AI 托管模式失败，请检查工作区与登录状态。`,
          acquiredLock: false,
          platform: targetPlatform,
          accountId: targetAccountId,
          slotKey: targetSlotKey
        }
      }
    }

    // Already in `ai_running` -> update active tool label so live SSE reflects current action
    coordinator.updateAiActivity(targetSlotKey, {
      activeToolName: cleanToolName,
      activeActionLabel: actionLabel
    })
    return {
      allowed: true,
      code: 'ALLOWED_ALREADY_LOCKED',
      reason: `${accountDisplay}已处于 AI 托管互斥锁保护中，允许执行${label}操作。`,
      acquiredLock: false,
      platform: targetPlatform,
      accountId: targetAccountId,
      slotKey: targetSlotKey,
      release: async () => {
        releaseTaskLeaseIfOwned()
      }
    }
  }

  return {
    allowed: true,
    code: 'ALLOWED',
    reason: '护栏检查通过，允许执行。',
    acquiredLock: false
  }
}

export class PreExecuteGuardBlockedError extends Error {
  readonly code: string
  readonly remediation?: string
  readonly decision: PreExecuteGuardDecision

  constructor(decision: PreExecuteGuardDecision) {
    super(decision.reason)
    this.name = 'PreExecuteGuardBlockedError'
    this.code = decision.code
    this.remediation = decision.remediation
    this.decision = decision
  }
}

/**
 * Convenience wrapper that evaluates `pre-execute`, executes the tool under a per-platform
 * global FIFO async mutex (strictly serializing same-platform tool calls even if emitted in
 * parallel in a single LLM turn), inspects CLI signals for risk/auth auto-pause, and cleanly
 * releases the mutex lock if it was acquired for this call.
 */
export async function executeWithPreExecuteGuard<T>(
  toolName: string,
  args: Record<string, unknown> | undefined | null,
  coordinator: ChannelSessionCoordinator,
  run: () => Promise<T>,
  options: EvaluatePreExecuteGuardOptions = {}
): Promise<{ decision: PreExecuteGuardDecision; result: T }> {
  const ambient = ambientPreExecuteGuardOptions.getStore()
  const effectiveOptions: EvaluatePreExecuteGuardOptions = {
    ...(ambient ?? {}),
    ...options
  }
  const cleanToolName = (toolName || '').trim()

  const syncBlocked = evaluateSyncHardGuard(cleanToolName, args)
  if (syncBlocked) {
    throw new PreExecuteGuardBlockedError(syncBlocked)
  }

  const targetPlatform = detectChannelMutexPlatform(cleanToolName, args)
  const targetSlotKey: ChannelSlotKey | null = targetPlatform
    ? coordinator.resolveSlotTarget(
        targetPlatform,
        effectiveOptions.accountId ??
          (typeof args?.accountId === 'string' && args.accountId.trim()
            ? args.accountId.trim()
            : undefined)
      ).slotKey
    : null
  const callerSessionId =
    typeof effectiveOptions.sessionId === 'string' && effectiveOptions.sessionId.trim()
      ? effectiveOptions.sessionId.trim()
      : null

  // Fail fast on cross-session contention on the SAME (platform, accountId) slot;
  // different accounts on the same platform execute independently in parallel!
  if (targetPlatform && targetSlotKey && callerSessionId) {
    const existingTask = coordinator.getActiveTask(targetSlotKey)
    if (existingTask && existingTask.sessionId !== callerSessionId) {
      const label = platformLabel(targetPlatform)
      throw new PreExecuteGuardBlockedError({
        allowed: false,
        code: 'CHANNEL_CONFLICT_ACTIVE_TASK',
        reason: `当前该账号正在执行另一项任务（${label} · ${existingTask.taskLabel}），为模仿人类单线操作与防风控，同一账号严禁交错执行。请等待当前任务完成后再继续。`,
        remediation: `请等待${label}该账号当前任务结束后再继续（同平台其他账号可独立并行操作）。`,
        acquiredLock: false,
        platform: targetPlatform,
        accountId: effectiveOptions.accountId ?? DEFAULT_ACCOUNT_SLOT_ID,
        slotKey: targetSlotKey
      })
    }
  }

  const executeGuarded = async (): Promise<{ decision: PreExecuteGuardDecision; result: T }> => {
    const decision = await evaluatePreExecuteGuard(
      cleanToolName,
      args,
      coordinator,
      effectiveOptions
    )
    if (!decision.allowed) {
      throw new PreExecuteGuardBlockedError(decision)
    }

    try {
      const result = await run()
      const decisionTarget = decision.slotKey ?? decision.platform
      if (
        decisionTarget &&
        result &&
        typeof result === 'object' &&
        'signal' in (result as Record<string, unknown>)
      ) {
        const cliRes = result as unknown as CliExecutionResult
        if (cliRes.signal?.isRiskBlocked || cliRes.signal?.isAuthLost) {
          await coordinator.enterInterventionRequired(
            decisionTarget,
            cliRes.signal.code,
            cliRes.signal.chineseReason,
            'risk_or_auth'
          )
        }
      }
      return { decision, result }
    } catch (err) {
      const decisionTarget = decision.slotKey ?? decision.platform
      if (decisionTarget) {
        const text = err instanceof Error ? err.message : String(err)
        await coordinator.handleRuntimeSignal(decisionTarget, text, 1)
      }
      throw err
    } finally {
      if (decision.release) {
        await decision.release()
      }
    }
  }

  if (targetPlatform && targetSlotKey) {
    return coordinator.runWithPlatformMutex(targetSlotKey, executeGuarded, {
      label: cleanToolName,
      sessionId: callerSessionId
    })
  }
  return executeGuarded()
}

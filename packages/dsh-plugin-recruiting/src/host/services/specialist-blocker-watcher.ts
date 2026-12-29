import { createHash, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_ACCOUNT_SLOT_ID, isKnownPlatformId } from '../../shared/channels.js'
import type {
  BlockerAlertItem,
  BlockerSseEvent,
  BlockerTargetView,
  PlatformId
} from '../../shared/types.js'
import {
  BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX,
  BEISEN_PHONE_READBACK_NOTIFY_MARKER
} from './beisen-phone-poller.js'
import type { ConfigStore } from './config-store.js'
import type { DshAgentsServiceLike } from './job-prompt-generator.js'
import {
  CANDIDATE_PRIOR_ACTION_SKIP_CODES,
  NON_BLOCKING_DOCTOR_WARNING_CODES,
  autoHealZeroSideEffectSlotLocks,
  autoHealZhilianFreeGreetFalseAlarmStop,
  formatLockTelemetrySummary,
  inspectSlotLocksAndIntents,
  isActiveLiveLockError,
  isIdempotentReadStateOperation,
  isSelfHealingPacingLockReport,
  isWriteLockErrorCode,
  type InspectedLockRecord
} from './lock-inspector.js'
import type { CliErrorMeta, CliLockDetails } from './node-cli-runner.js'
import { BlockerAckStore, type PlatformMuteStore } from './platform-mute-store.js'

export const BLOCKER_MESSAGE_ID_PREFIX = 'bots:report:recruiting-blocker-'
export const BLOCKER_ESCALATION_MARKER = '[URGENT_BLOCKER_ESCALATION]'

const ALL_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']

const PLATFORM_LABELS: Record<PlatformId | 'beisen' | 'zhiyu', string> = {
  liepin: '猎聘',
  boss: 'BOSS直聘',
  zhilian: '智联招聘',
  '51job': '前程无忧',
  beisen: '北森',
  zhiyu: '知遇'
}

const PLATFORM_STATE_DIR_NAMES: Record<PlatformId, string> = {
  liepin: 'liepin-operations',
  boss: 'boss-operations',
  zhilian: 'zhilian-operations',
  '51job': '51job-operations'
}

const RECRUITING_SPECIALIST_HANDLES = new Set([
  'boss',
  'zhilian',
  'liepin',
  'job51',
  '51job',
  'beisen'
])

const COMMISSION_HANDLE_RE = /commission|ticheng|提成/i
const NO_REPLY_RE = /^[\s`*_"']*no[_ ]reply[\s`*_"'.!]*$/i

const DEFAULT_TICKET_POLL_MS = 2_000
const DEFAULT_PLATFORM_POLL_MS = 3_000
const DEFAULT_GRACE_WINDOW_MS = 3_000
const DEFAULT_HEALTHY_ROUTE_WATCH_MS = 10_000
const DEFAULT_COOLDOWN_MS = 5 * 60_000
const DEFAULT_CROSS_SOURCE_COALESCE_MS = 15 * 60_000
const DEFAULT_STALE_LOCK_THRESHOLD_MS = 15_000
const MAX_ACTIVE_ALERTS = 50

const TRANSIENT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET'
])

const NOT_TRANSIENT_TEXT_RE = /insufficient[_ ](?:quota|balance|funds)|billing|ENOTFOUND|\b401\b|\b403\b/i
const TRANSIENT_TEXT_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|EPIPE|EAI_AGAIN|ENETDOWN|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+)\b|connection (?:was )?(?:refused|reset|closed|aborted|timed out)|socket hang up|\btimed out\b|\btimeout\b|rate.?limit|too many requests|overloaded|service unavailable|bad gateway|gateway time-?out|internal server error|temporarily unavailable|fetch failed|network error|premature close|\b(?:408|429|500|502|503|504)\b/i

const BENIGN_NON_BLOCKER_CODE_RE =
  /^(?:CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP|JOB_PRIOR_ACTION_UNKNOWN_SKIP|CANDIDATE_UNRESOLVED_HISTORY_SKIPPED|CANDIDATE_UNRESOLVED_SKIPPED|STALE_LOCK_AUTO_ARCHIVABLE|CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE|PLATFORM_DISABLED_ON_DEVICE|BOT_JOB_WRITE_DISABLED|CHANNEL_CONFLICT_ACTIVE_TASK|GREETING_TOO_LONG|MESSAGE_TOO_LONG|OFF_PLATFORM_SOLICITATION_BLOCKED|ZHILIAN_SAFETY_BUDGET_REACHED|ZHILIAN_TRANSPORT_COOLDOWN|ZHILIAN_ERROR_CIRCUIT_OPEN|LIEPIN_SAFETY_BUDGET_REACHED|LIEPIN_TRANSPORT_COOLDOWN|BEISEN_OFFER_WRITE_HARD_BLOCKED|BEISEN_OFFER_TIER2_CONFIRM_REQUIRED|BEISEN_OFFER_CONFIRM_HASH_MISMATCH|BEISEN_OFFER_APPROVAL_NOT_PASSED|BEISEN_OFFER_SCHOOL_FK_INVALID|BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED|DISPATCHER_SUMMARY_ONLY_REQUIRES_REPORT_TO_ME|DISPATCHER_DIRECT_REPLY_FORBIDS_REPORT_TO_ME|ZP_RECEIPT_TICKET_FORBIDDEN|SPECIALIST_RECEIPT_MUST_USE_DONE|DINGTALK_HM_ZHIYU_FORBIDDEN|DINGTALK_HM_BEISEN_FORBIDDEN|COMMISSION_CROSS_DOMAIN_FORBIDDEN|ZP_ONLY_TOOL_FORBIDDEN|SCHEDULE_CLEAR_LOCK_FORBIDDEN|EXTERNAL_SESSION_FORBIDDEN|BOT_CLEAR_HOLD_FORBIDDEN|USER_CONFIRMATION_REQUIRED|STALE_PACING_LOCK_AUTO_RECLAIMABLE|.*_FULL_RESUME_REQUIRED_BEFORE_GREET)$/i

const RECEIPT_BLOCKED_TICKET_RE =
  /^(?:【[^】]{1,24}】\s*)?(?:已)?(?:收到|已知悉|批复|确认(?:收到|知悉)|维持(?:暂停|blocked|等待)|保持(?:暂停|blocked|等待))/i

const STOP_FILE_DERIVED_TOOL_BLOCKER_CODE_RE =
  /(?:PLATFORM_PAUSED|PLATFORM_STOPPED|SESSION_EXPIRED|SESSION_INVALID|LOGIN_REQUIRED|AUTH_REQUIRED)/i

const ACTIONABLE_TOOL_BLOCKER_RE =
  /\b(?:ACCOUNT_ON_HOLD|ACCOUNT_HOLD|ACCOUNT_ACTION_UNRESOLVED|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|EXTERNAL_ACTION_UNKNOWN|ACCOUNT_DISAMBIGUATION_REQUIRED|PLATFORM_STOPPED|PLATFORM_PAUSED|RISK_VERIFICATION_REQUIRED|CAPTCHA_REQUIRED|PLATFORM_LOGIN_REQUIRED|SESSION_EXPIRED|SESSION_INVALID|BEISEN_WEB_AUTH_EXPIRED|BEISEN_WEB_QUARK_DRIFT|ZHIYU_AUTH_REQUIRED|QUOTA_EXHAUSTED|[A-Z0-9_]+_RISK_BLOCKED|[A-Z0-9_]+_PLATFORM_PAUSED|[A-Z0-9_]+_ACCOUNT_RISK_PAUSED|[A-Z0-9_]+_SESSION_EXPIRED|[A-Z0-9_]+_SESSION_INVALID|[A-Z0-9_]+_PAID_REQUIRED|[A-Z0-9_]+_PERMISSION_REQUIRED|[A-Z0-9_]+_WRITE_UNKNOWN)\b/i

const SILENT_TEXT_BLOCKER_RE =
  /安全验证|验证码|滑块|风控|登录态(?:已)?失效|掉线|重新扫码|残留写锁|中断写操作|已自动暂停|暂停\s*AI|需要(?:你|您|主人|HR)(?:确认|拍板|扫码|过验证|处理|授权|解锁)|额度(?:不足|耗尽)|重名面试官|未完成知遇授权/

const PLATFORM_STOP_RISK_RE =
  /RISK|CAPTCHA|VERIFY|SLIDER|SECURITY|BLOCK|FORBIDDEN|403|429|100715|HOLD|RATE_LIMIT|ABNORMAL|LIMIT|PLATFORM_PAUSED|PLATFORM_STOPPED|风控|风险|验证|滑块|封禁|频繁|冻结|账号异常|禁止|受限|安全验证|24小时/i
const PLATFORM_STOP_SESSION_EXPIRY_RE =
  /\b401\b|\bZHILIAN_SESSION_EXPIRED\b|SESSION|LOGIN|AUTH|EXPIRED|UNAUTHENTICATED|COOKIE|TOKEN|LOGGED_OUT|掉线|登录|失效|扫码/i

export interface DshWakeableAgentLike {
  readonly status?: string
  readonly session?: { readonly id?: string }
  followup?: (message: unknown) => unknown
  steer?: (message: unknown) => unknown
}

export interface DshSessionControllerLike {
  cancel?: (request: { sessionId: string }) => { accepted: boolean }
  abortTurn?: (sessionId: string, turnId: string) => unknown
  abort?: (sessionId: string, turnId: string) => unknown
  resolveAgent?: (
    sessionId: string
  ) => Promise<{ agent?: DshWakeableAgentLike; error?: unknown } | null | undefined>
}

export interface DispatcherDeliveryInput {
  sessionId: string
  messageId: string
  text: string
  alert: BlockerAlertItem
}

export type BlockerEventListener = (event: BlockerSseEvent) => void

export type CalibrationGateBlockerCode =
  | 'JOB_PROMPT_DUPLICATE_CONFLICT'
  | 'JOB_PROMPT_REQUIRED_BEFORE_SOURCING'
  | 'JOB_PROMPT_INCOMPLETE_BLOCKED'

const CALIBRATION_GATE_BLOCKER_CODES = new Set<string>([
  'JOB_PROMPT_DUPLICATE_CONFLICT',
  'JOB_PROMPT_REQUIRED_BEFORE_SOURCING',
  'JOB_PROMPT_INCOMPLETE_BLOCKED'
])

export interface CalibrationGateBlockerEventInput {
  sessionId?: string | null
  platform: PlatformId
  accountSlotId?: string | null
  jobId?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  blockerCode: CalibrationGateBlockerCode
  promptRevision?: string | number | null
  action?: 'recommend' | 'search' | 'greet'
  actionCueZh?: string | null
  conflictingJobKeys?: readonly string[]
}

export interface SpecialistAccountBotBindingInfo {
  platform: PlatformId
  accountId: string
  handle: string
  label?: string | null
}

export interface SpecialistBlockerWatcherOptions {
  configStore: ConfigStore
  platformStateRoot?: string
  botsCacheDir?: string
  workbenchDir?: string
  platformMuteStore?: PlatformMuteStore
  blockerAckStore?: BlockerAckStore
  crossSourceCoalesceMs?: number
  getAgents?: () => DshAgentsServiceLike | null | undefined
  getSessionController?: () => DshSessionControllerLike | null | undefined
  isCommissionSession?: (sessionId: string) => boolean
  isDingTalkHmSession?: (sessionId: string) => boolean
  resolveAccountBot?: (bot: { id: string; handle: string }) => SpecialistAccountBotBindingInfo | null
  resolveBotHandleForSlot?: (platform: PlatformId, accountId: string) => string | null
  deliverToDispatcher?: (input: DispatcherDeliveryInput) => Promise<boolean>
  now?: () => number
  isPidAlive?: (pid: number) => boolean
  ticketPollIntervalMs?: number
  platformPollIntervalMs?: number
  graceWindowMs?: number
  healthyRouteWatchMs?: number
  cooldownMs?: number
  staleLockThresholdMs?: number
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
  }
}

interface RawBotRecord {
  id: string
  handle: string
  name: string
  role: string
  sessionId: string | null
}

interface RawTicketReport {
  at: number
  status: string
  text: string
}

interface RawTicketRecord {
  id: string
  title: string
  botId: string
  sessionId: string | null
  requester: {
    kind?: string
    sessionId?: string
    botId?: string
    ticketId?: string
  }
  origin: {
    threadKey?: string
    via?: string
    who?: string
  }
  reports: RawTicketReport[]
  ended?: {
    at?: number
    by?: string
    outcome?: string
  }
  error?: string
  retries: number
  stalledAt: number
  lastHumanAt: number
  lastRequesterAt: number
  archivedAt: number
  updatedAt: number
  createdAt: number
}

interface PendingHealthyWatch {
  alertId: string
  fingerprint: string
  zpSessionId: string
  ticketId: string
  timer: ReturnType<typeof setTimeout>
  retryAttempted: boolean
  escalationText: string
}

interface TicketTurnTracker {
  calledBotSendMessage: boolean
  lastAssistantText: string
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'EPERM'
  }
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed) && parsed > 0) return parsed
  }
  return 0
}

function clipText(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

export function isNoReplyText(text: string): boolean {
  return NO_REPLY_RE.test(String(text ?? ''))
}

export function isTransientBlockerError(error: unknown): boolean {
  if (error == null) return false
  if (typeof error === 'string') {
    if (NOT_TRANSIENT_TEXT_RE.test(error)) return false
    return TRANSIENT_TEXT_RE.test(error)
  }
  if (typeof error === 'object') {
    const obj = error as Record<string, unknown>
    const name = typeof obj.name === 'string' ? obj.name : ''
    if (name === 'AbortError') return false
    const code = typeof obj.code === 'string' ? obj.code.toUpperCase() : ''
    const msg = typeof obj.message === 'string' ? obj.message : ''
    const status = Number(obj.status ?? obj.statusCode)
    if (NOT_TRANSIENT_TEXT_RE.test(`${code} ${msg}`)) return false
    if (code && TRANSIENT_ERROR_CODES.has(code)) return true
    if (Number.isInteger(status) && (status === 408 || status === 429 || (status >= 500 && status <= 599))) {
      return true
    }
    if (msg && TRANSIENT_TEXT_RE.test(msg)) return true
    if (obj.failure && isTransientBlockerError(obj.failure)) return true
    if (obj.cause && isTransientBlockerError(obj.cause)) return true
    if (obj.error && isTransientBlockerError(obj.error)) return true
  }
  return false
}

export function isEmptyResponseError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false
  const obj = error as Record<string, unknown>
  if (obj.code === 'EMPTY_RESPONSE') return true
  return (
    isEmptyResponseError(obj.failure, depth + 1) ||
    isEmptyResponseError(obj.error, depth + 1) ||
    isEmptyResponseError(obj.cause, depth + 1)
  )
}

export function isTicketRouteHealthy(
  ticket: Pick<RawTicketRecord, 'requester' | 'origin'>,
  zpSessionId: string | null
): boolean {
  if (!zpSessionId) return false
  if (ticket.requester?.sessionId !== zpSessionId) return false
  const threadKey = (ticket.origin?.threadKey ?? '').trim()
  if (!threadKey) return true
  return threadKey === `panel:${zpSessionId}`
}

function handleToPlatform(handle: string | null | undefined): PlatformId | 'beisen' | null {
  const clean = (handle ?? '').replace(/^@+/, '').trim().toLowerCase()
  if (clean === 'boss') return 'boss'
  if (clean === 'zhilian') return 'zhilian'
  if (clean === 'liepin') return 'liepin'
  if (clean === 'job51' || clean === '51job') return '51job'
  if (clean === 'beisen') return 'beisen'
  return null
}

function platformToTargetView(
  platform: PlatformId | 'beisen' | 'zhiyu' | null
): BlockerTargetView | null {
  if (!platform) return null
  return platform
}

function platformLabel(platform: PlatformId | 'beisen' | 'zhiyu' | null): string {
  if (!platform) return '招聘专员'
  return PLATFORM_LABELS[platform] ?? platform
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object') {
      const rec = block as Record<string, unknown>
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text.trim())
      }
    }
  }
  return parts.join('\n').trim()
}

function extractToolCallNamesFromContent(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const names: string[] = []
  for (const block of content) {
    if (block && typeof block === 'object') {
      const rec = block as Record<string, unknown>
      if (rec.type === 'tool-call') {
        const name = String(rec.name ?? rec.toolName ?? '').trim()
        if (name) names.push(name)
      }
    }
  }
  return names
}

function parseRawBots(raw: unknown): RawBotRecord[] {
  if (!raw || typeof raw !== 'object') return []
  const bots = (raw as { bots?: unknown }).bots
  if (!Array.isArray(bots)) return []
  const out: RawBotRecord[] = []
  for (const item of bots) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const handle = typeof rec.handle === 'string' ? rec.handle.trim().toLowerCase() : ''
    if (!id) continue
    out.push({
      id,
      handle,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : handle || id,
      role: typeof rec.role === 'string' ? rec.role.trim().toLowerCase() : 'bot',
      sessionId: typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null
    })
  }
  return out
}

function parseRawTickets(raw: unknown): RawTicketRecord[] {
  if (!raw || typeof raw !== 'object') return []
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { tickets?: unknown }).tickets)
      ? ((raw as { tickets: unknown[] }).tickets)
      : []
  const out: RawTicketRecord[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const botId = typeof rec.botId === 'string' ? rec.botId.trim() : ''
    if (!id || !botId) continue
    const reqObj =
      rec.requester && typeof rec.requester === 'object'
        ? (rec.requester as Record<string, unknown>)
        : {}
    const origObj =
      rec.origin && typeof rec.origin === 'object' ? (rec.origin as Record<string, unknown>) : {}
    const endedObj =
      rec.ended && typeof rec.ended === 'object'
        ? (rec.ended as Record<string, unknown>)
        : rec.ended === true
          ? { at: parseTimestampMs(rec.updatedAt ?? rec.createdAt), outcome: 'done' }
          : null
    const reports: RawTicketReport[] = Array.isArray(rec.reports)
      ? rec.reports
          .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
          .map((r) => ({
            at: parseTimestampMs(r.at),
            status: typeof r.status === 'string' ? r.status.trim().toLowerCase() : '',
            text: typeof r.text === 'string' ? r.text.trim() : ''
          }))
          .filter((r) => Boolean(r.status))
      : []
    out.push({
      id,
      title: typeof rec.title === 'string' ? rec.title.trim() : '',
      botId,
      sessionId: typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null,
      requester: {
        kind: typeof reqObj.kind === 'string' ? reqObj.kind : undefined,
        sessionId: typeof reqObj.sessionId === 'string' ? reqObj.sessionId : undefined,
        botId: typeof reqObj.botId === 'string' ? reqObj.botId : undefined,
        ticketId: typeof reqObj.ticketId === 'string' ? reqObj.ticketId : undefined
      },
      origin: {
        threadKey: typeof origObj.threadKey === 'string' ? origObj.threadKey : undefined,
        via: typeof origObj.via === 'string' ? origObj.via : undefined,
        who: typeof origObj.who === 'string' ? origObj.who : undefined
      },
      reports,
      ...(endedObj
        ? {
            ended: {
              at: parseTimestampMs(endedObj.at),
              by: typeof endedObj.by === 'string' ? endedObj.by : undefined,
              outcome: typeof endedObj.outcome === 'string' ? endedObj.outcome.trim().toLowerCase() : undefined
            }
          }
        : {}),
      ...(typeof rec.error === 'string' && rec.error.trim() ? { error: rec.error.trim() } : {}),
      retries: typeof rec.retries === 'number' && Number.isInteger(rec.retries) ? rec.retries : 0,
      stalledAt: parseTimestampMs(rec.stalledAt),
      lastHumanAt: parseTimestampMs(rec.lastHumanAt),
      lastRequesterAt: parseTimestampMs(rec.lastRequesterAt),
      archivedAt: parseTimestampMs(rec.archivedAt),
      updatedAt: parseTimestampMs(rec.updatedAt),
      createdAt: parseTimestampMs(rec.createdAt)
    })
  }
  return out
}

function classifyStopReason(parsed: Record<string, unknown> | null): {
  code: string
  isSessionExpiryOnly: boolean
  title: string
  recommendedAction: string
} {
  const errObj =
    parsed?.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null
  const rawCode =
    (typeof parsed?.code === 'string' && parsed.code.trim()) ||
    (typeof parsed?.code === 'number' && Number.isFinite(parsed.code) ? String(parsed.code) : '') ||
    (typeof parsed?.signal === 'string' && parsed.signal.trim()) ||
    (typeof errObj?.code === 'string' && errObj.code.trim()) ||
    (typeof errObj?.code === 'number' && Number.isFinite(errObj.code) ? String(errObj.code) : '') ||
    'PLATFORM_STOPPED'
  const detailsObj =
    parsed?.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
      ? (parsed.details as Record<string, unknown>)
      : null
  const dataObj =
    parsed?.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : null
  const endpointRaw = String(parsed?.endpoint ?? errObj?.endpoint ?? '').trim().toLowerCase()
  const httpStatusNum = Number(parsed?.httpStatus ?? errObj?.httpStatus)
  const stopCategoryRaw = String(parsed?.stopCategory ?? detailsObj?.stopCategory ?? '')
    .trim()
    .toLowerCase()
  const reasonText = `${rawCode} ${endpointRaw} ${stopCategoryRaw} ${String(parsed?.reason ?? '')} ${String(parsed?.message ?? '')} ${String(parsed?.detail ?? '')} ${String(detailsObj?.message ?? '')}`
  const explicitNonSessionCategory =
    (stopCategoryRaw !== '' && stopCategoryRaw !== 'session_expired') ||
    parsed?.isChallenge === true ||
    dataObj?.isChallenge === true ||
    detailsObj?.isChallenge === true ||
    parsed?.isRiskHold === true ||
    detailsObj?.isRiskHold === true
  const isExplicitSession401 =
    !explicitNonSessionCategory &&
    (stopCategoryRaw === 'session_expired' ||
      rawCode.toUpperCase() === 'ZHILIAN_SESSION_EXPIRED' ||
      ((endpointRaw === 'session' || endpointRaw === '') &&
        (rawCode === '401' || httpStatusNum === 401)))
  // Risk ALWAYS takes priority over 401 / session wording!
  const hasRisk = explicitNonSessionCategory || PLATFORM_STOP_RISK_RE.test(reasonText)
  const hasExpiry = isExplicitSession401 || PLATFORM_STOP_SESSION_EXPIRY_RE.test(reasonText)
  const isSessionExpiryOnly = !hasRisk && hasExpiry
  return {
    code: rawCode.slice(0, 64),
    isSessionExpiryOnly,
    title: isSessionExpiryOnly ? '登录态失效已暂停' : '触发安全验证/风控暂停',
    recommendedAction: isSessionExpiryOnly
      ? '请在官方平台页重新扫码登录当前账号，完成后直接在对话中告诉 @zp 核验恢复。'
      : '请在官方平台页完成安全验证或核查页面状态，确认正常后直接在对话中告诉 @zp 核验恢复。'
  }
}

/**
 * Host-side ≤5s fallback watcher ensuring every specialist blocker (blocked/question/failed/
 * 2nd transient retry ~45s/platform-stop.json/account.lock/tool error/silent text leak) reaches
 * `@zp`'s CURRENT active main home session via `agent.followup` (Zero-Patch to `@kadaliao/dsh-bots`),
 * with deduplication, cooldown, anti-loop protection, auto-resolution, and SSE desktop alerts.
 *
 * Strictly decoupled from Item #182 `IncidentReporter` (which notifies ops/tech owner).
 */
export class SpecialistBlockerWatcher {
  private readonly configStore: ConfigStore
  private readonly explicitPlatformStateRoot?: string
  private readonly botsCacheDir: string
  private readonly getAgents?: () => DshAgentsServiceLike | null | undefined
  private readonly getSessionController?: () => DshSessionControllerLike | null | undefined
  private readonly isCommissionSession?: (sessionId: string) => boolean
  private readonly isDingTalkHmSession?: (sessionId: string) => boolean
  private resolveAccountBot?: (bot: { id: string; handle: string }) => SpecialistAccountBotBindingInfo | null
  private resolveBotHandleForSlot?: (platform: PlatformId, accountId: string) => string | null
  private readonly customDeliver?: (input: DispatcherDeliveryInput) => Promise<boolean>
  private readonly now: () => number
  private readonly isPidAlive: (pid: number) => boolean
  private readonly ticketPollIntervalMs: number
  private readonly platformPollIntervalMs: number
  private readonly graceWindowMs: number
  private readonly healthyRouteWatchMs: number
  private readonly cooldownMs: number
  private readonly crossSourceCoalesceMs: number
  private readonly staleLockThresholdMs: number
  private platformMuteStore?: PlatformMuteStore
  private blockerAckStore?: BlockerAckStore
  private readonly logger?: SpecialistBlockerWatcherOptions['logger']

  private readonly startedAtMs: number
  private readonly listeners = new Set<BlockerEventListener>()
  private readonly activeAlerts = new Map<string, BlockerAlertItem>()
  private readonly cooldownMap = new Map<string, number>()
  private readonly graceTimers = new Map<
    string,
    {
      timer: ReturnType<typeof setTimeout>
      slotKey: string
      category: string
      epochCategory: string
      capturedEpoch: number
      scheduledAtMs: number
      source?: 'platform_stop' | 'tool_or_cli' | 'write_lock'
      ticketId?: string | null
      errorCode?: string | null
      isIndependentToolBlocker?: boolean
      stopEventId?: string | null
      stopHash?: string | null
      supersededEventIds?: string[]
      supersededStopHashes?: string[]
    }
  >()
  /** A07: Binds active stop alerts to the exact `(eventId, stopHash)` (plus same-path superseded chain) so stale clears never wipe newer events while clearing a replacement cleanly resolves its superseded chain. */
  private readonly alertStopMeta = new Map<
    string,
    {
      eventId: string | null
      stopHash: string | null
      category: 'auth' | 'risk'
      supersededEventIds?: string[]
      supersededStopHashes?: string[]
    }
  >()
  private readonly slotCategoryEpoch = new Map<string, number>()
  private readonly slotStopCategory = new Map<string, 'auth' | 'risk'>()
  private readonly observedStopState = new Map<
    string,
    {
      present: boolean
      category: 'auth' | 'risk'
      eventId: string | null
      stopHash: string
      fileVersion: string
      stopEventAtMs: number
      observedAtMs: number
      supersededEventIds?: string[]
      supersededStopHashes?: string[]
    }
  >()
  /** Item #720 R2-P1-5: Per-slot bounded stop timeline so delayed older reports bind only to the stop active at their OWN timestamp and NEVER lazily borrow a newer platform-stop.json stopHash. */
  private readonly stopHistoryBySlot = new Map<
    string,
    Array<{
      stopHash: string
      category: 'auth' | 'risk'
      stopEventAtMs: number
      observedAtMs: number
      clearedAtMs: number | null
    }>
  >()
  private readonly handledRecoveryIncidentIds = new Map<string, number>()
  private suppressedStaleGraceCount = 0
  private readonly healthyWatches = new Map<string, PendingHealthyWatch>()
  private readonly seenTicketEventKeys = new Set<string>()
  private readonly platformStopPresent = new Map<string, boolean>()
  private readonly staleLockPresent = new Map<string, boolean>()
  private readonly ticketTransientErrorCount = new Map<string, number>()
  private readonly ticketTurnTrackers = new Map<string, TicketTurnTracker>()
  /** Item #720 P1-4 / R2-P1-5 / R3-P1-5: Per-slot specialist report records scoped by (ticketId, category, reportAtMs, stopHash, epoch) so an auth, older, or pre-recovery report NEVER swallows a new CAPTCHA/risk alert or fresh platform-stop.json! */
  private readonly recentSpecialistReportsBySlot = new Map<
    string,
    Array<{
      atMs: number
      reportAtMs: number
      ticketId: string
      category: string
      stopHash: string | null
      incidentEpoch: number
      toolEpoch: number
    }>
  >()
  /** Item #720 R3-P1-5: Exact millisecond recovery watermark per `(slotKey, category)` so ANY pre-recovery report (even 1ms / 500ms earlier) is strictly rejected from cancelling or deduplicating a post-recovery alert! */
  private readonly lastRecoveredAtBySlotCategory = new Map<string, number>()
  private readonly recentPlatformActivityAt = new Map<string, number>()
  private readonly selfInjectedMessageIds = new Set<string>()
  /** Item #720: Tracks native DSH Bots ticket reports (`bots:report:t<id>:<idx>:<at>`) observed on `@zp`'s active session so the fallback watcher never double-pushes an already-delivered native report. */
  private readonly nativeTicketReportsReceivedByZp = new Map<
    string,
    { sessionId: string; ticketId: string; reportAtMs: number; receivedAtMs: number; repliedVisibly: boolean }
  >()
  private readonly recentWatcherPushByTicketSlotCategory = new Map<
    string,
    { atMs: number; alertId: string; source: BlockerAlertItem['source']; stopHash: string | null }
  >()
  private readonly lastEscalatedStopHashBySlotCategory = new Map<string, string>()
  /** Knife 3: Tracks last delivered escalation timestamp per `(slotKey, category)` for 15-min cross-source coalescing & paused-slot schedule short-circuit. */
  private readonly lastEscalatedBySlotCategory = new Map<
    string,
    { atMs: number; stopHash: string | null; ticketId: string | null; source: BlockerAlertItem['source'] }
  >()
  /** Item #845: Deduplicates structured calibration gate blockers strictly by `(jobScope, blockerCode, promptRevision)`. */
  private readonly seenCalibrationGateBlockers = new Map<string, number>()

  private cachedBotsMtimeMs = -1
  private cachedBots: RawBotRecord[] = []
  private lastTicketsMtimeMs = -1
  private initializedBaseline = false
  private ticketPollTimer: ReturnType<typeof setInterval> | null = null
  private platformPollTimer: ReturnType<typeof setInterval> | null = null
  private seqCounter = 0
  private disposed = false

  constructor(options: SpecialistBlockerWatcherOptions) {
    this.configStore = options.configStore
    this.explicitPlatformStateRoot = options.platformStateRoot
    this.botsCacheDir =
      options.botsCacheDir ?? path.join(os.homedir(), '.dsh', 'cache', 'bots')
    this.getAgents = options.getAgents
    this.getSessionController = options.getSessionController
    this.isCommissionSession = options.isCommissionSession
    this.isDingTalkHmSession = options.isDingTalkHmSession
    this.resolveAccountBot = options.resolveAccountBot
    this.resolveBotHandleForSlot = options.resolveBotHandleForSlot
    this.customDeliver = options.deliverToDispatcher
    this.now = options.now ?? Date.now
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.ticketPollIntervalMs = options.ticketPollIntervalMs ?? DEFAULT_TICKET_POLL_MS
    this.platformPollIntervalMs = options.platformPollIntervalMs ?? DEFAULT_PLATFORM_POLL_MS
    this.graceWindowMs = options.graceWindowMs ?? DEFAULT_GRACE_WINDOW_MS
    this.healthyRouteWatchMs = options.healthyRouteWatchMs ?? DEFAULT_HEALTHY_ROUTE_WATCH_MS
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS
    this.crossSourceCoalesceMs =
      options.crossSourceCoalesceMs ?? DEFAULT_CROSS_SOURCE_COALESCE_MS
    this.staleLockThresholdMs = options.staleLockThresholdMs ?? DEFAULT_STALE_LOCK_THRESHOLD_MS
    this.platformMuteStore = options.platformMuteStore
    this.blockerAckStore =
      options.blockerAckStore ??
      (options.workbenchDir
        ? new BlockerAckStore({ workbenchDir: options.workbenchDir, now: this.now })
        : undefined)
    this.logger = options.logger
    this.startedAtMs = this.now()
  }

  setPlatformMuteStore(store?: PlatformMuteStore): void {
    this.platformMuteStore = store
  }

  /** Knife 3: Returns the latest alerted timestamp for a slot (memory OR persisted ack store) for paused-slot zero-wakeup short-circuit. */
  getLastAlertedAtForSlotSync(platform: PlatformId, accountId?: string | null): number | null {
    const cleanAcc =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : DEFAULT_ACCOUNT_SLOT_ID
    const slotKey = `${platform}:${cleanAcc}`
    let latest: number | null = null
    for (const [key, rec] of this.lastEscalatedBySlotCategory.entries()) {
      if (!key.startsWith(`${slotKey}::`)) continue
      if (latest === null || rec.atMs > latest) latest = rec.atMs
    }
    const persisted = this.blockerAckStore?.hasAnyActiveAckForSlotSync(slotKey, this.now()) ?? null
    if (persisted && (latest === null || persisted.ackedAtMs > latest)) {
      latest = persisted.ackedAtMs
    }
    return latest
  }

  private getPlatformStateRoot(): string {
    return this.explicitPlatformStateRoot ?? path.join(os.homedir(), '.local', 'state')
  }

  private getBotsFilePath(): string {
    return path.join(this.botsCacheDir, 'bots.json')
  }

  private getTicketsFilePath(): string {
    return path.join(this.botsCacheDir, 'tickets.json')
  }

  private readBotsCachedSync(): RawBotRecord[] {
    const filePath = this.getBotsFilePath()
    try {
      const stat = fsSync.statSync(filePath)
      if (stat.mtimeMs === this.cachedBotsMtimeMs) {
        return this.cachedBots
      }
      const raw = fsSync.readFileSync(filePath, 'utf8')
      this.cachedBots = parseRawBots(JSON.parse(raw) as unknown)
      this.cachedBotsMtimeMs = stat.mtimeMs
      return this.cachedBots
    } catch {
      return this.cachedBots
    }
  }

  resolveDispatcherBot(): RawBotRecord | null {
    const bots = this.readBotsCachedSync()
    const explicitZp = bots.find((b) => b.handle === 'zp')
    if (explicitZp) return explicitZp
    const primary = bots.find(
      (b) => b.role === 'primary' && !COMMISSION_HANDLE_RE.test(`${b.handle} ${b.name}`)
    )
    return primary ?? null
  }

  private resolveBotById(botId: string): RawBotRecord | null {
    const bots = this.readBotsCachedSync()
    return bots.find((b) => b.id === botId) ?? null
  }

  setAccountBotResolvers(resolvers: {
    resolveAccountBot?: (bot: { id: string; handle: string }) => SpecialistAccountBotBindingInfo | null
    resolveBotHandleForSlot?: (platform: PlatformId, accountId: string) => string | null
  }): void {
    this.resolveAccountBot = resolvers.resolveAccountBot
    this.resolveBotHandleForSlot = resolvers.resolveBotHandleForSlot
  }

  private resolveSpecialistBinding(bot: RawBotRecord | null): {
    platform: PlatformId | 'beisen' | null
    accountSlotId: string | null
    accountLabel: string | null
    specialistHandle: string | null
  } {
    if (!bot) {
      return { platform: null, accountSlotId: null, accountLabel: null, specialistHandle: null }
    }
    const bound = this.resolveAccountBot?.({ id: bot.id, handle: bot.handle }) ?? null
    if (bound) {
      return {
        platform: bound.platform,
        accountSlotId: bound.accountId,
        accountLabel: bound.label ?? null,
        specialistHandle: bot.handle || bound.handle
      }
    }
    const plat = handleToPlatform(bot.handle)
    return {
      platform: plat,
      accountSlotId: null,
      accountLabel: null,
      specialistHandle: bot.handle || null
    }
  }

  private isRecruitingSpecialistBot(bot: RawBotRecord | null): boolean {
    if (!bot) return false
    if (COMMISSION_HANDLE_RE.test(`${bot.handle} ${bot.name}`)) return false
    const bound = this.resolveAccountBot?.({ id: bot.id, handle: bot.handle }) ?? null
    if (bound) {
      return !this.configStore.isPlatformDisabledSync(bound.platform)
    }
    if (!RECRUITING_SPECIALIST_HANDLES.has(bot.handle)) return false
    const platform = handleToPlatform(bot.handle)
    if (platform && isKnownPlatformId(platform) && this.configStore.isPlatformDisabledSync(platform)) {
      return false
    }
    return true
  }

  subscribe(listener: BlockerEventListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: BlockerSseEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Never allow subscriber errors to disrupt watcher
      }
    }
  }

  listActiveAlerts(): BlockerAlertItem[] {
    return [...this.activeAlerts.values()]
      .filter((item) => !item.resolvedAt)
      .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))
  }

  listUnacknowledgedAlerts(): BlockerAlertItem[] {
    return this.listActiveAlerts().filter((item) => !item.acknowledgedAt)
  }

  ackAlert(alertId: string): boolean {
    const item = this.activeAlerts.get(alertId)
    if (!item) return false
    if (!item.acknowledgedAt) {
      item.acknowledgedAt = new Date(this.now()).toISOString()
    }
    return true
  }

  ackAllAlerts(): number {
    const at = new Date(this.now()).toISOString()
    let count = 0
    for (const item of this.activeAlerts.values()) {
      if (!item.resolvedAt && !item.acknowledgedAt) {
        item.acknowledgedAt = at
        count += 1
      }
    }
    return count
  }

  private resolveAlertsMatching(
    predicate: (item: BlockerAlertItem) => boolean,
    options?: { preservePlatformCooldown?: boolean }
  ): void {
    const resolvedAt = new Date(this.now()).toISOString()
    for (const [id, item] of this.activeAlerts.entries()) {
      if (item.resolvedAt) continue
      if (!predicate(item)) continue
      item.resolvedAt = resolvedAt
      const keepCooldown =
        options?.preservePlatformCooldown === true && item.fingerprint.startsWith('platform:')
      if (!keepCooldown) {
        this.cooldownMap.delete(item.fingerprint)
        if (item.ticketId) {
          this.cooldownMap.delete(`${item.fingerprint}:ticket:${item.ticketId}`)
        }
      }
      const watch = this.healthyWatches.get(id)
      if (watch) {
        clearTimeout(watch.timer)
        this.healthyWatches.delete(id)
      }
      this.emit({
        type: 'blocker_resolved',
        alertId: item.alertId,
        fingerprint: item.fingerprint,
        resolvedAt
      })
      this.activeAlerts.delete(id)
      this.alertStopMeta.delete(id)
    }
  }

  private upsertActiveAlert(alert: BlockerAlertItem): void {
    // Deduplicate existing unresolved alert with same fingerprint,
    // while preserving distinct per-ticket tool_blocker alerts on the same slot/category (Item #720 R2-P1-5).
    for (const [existingId, existing] of this.activeAlerts.entries()) {
      if (!existing.resolvedAt && existing.fingerprint === alert.fingerprint) {
        if (
          existing.source === 'tool_blocker' &&
          alert.source === 'tool_blocker' &&
          existing.ticketId &&
          alert.ticketId &&
          existing.ticketId !== alert.ticketId
        ) {
          continue
        }
        this.activeAlerts.delete(existingId)
        this.alertStopMeta.delete(existingId)
      }
    }
    this.activeAlerts.set(alert.alertId, alert)
    if (this.activeAlerts.size > MAX_ACTIVE_ALERTS) {
      const oldestKey = this.activeAlerts.keys().next().value
      if (oldestKey) {
        this.activeAlerts.delete(oldestKey)
        this.alertStopMeta.delete(oldestKey)
      }
    }
    this.emit({ type: 'blocker_alert', alert: { ...alert } })
  }

  private isInCooldown(fingerprint: string): boolean {
    const lastAt = this.cooldownMap.get(fingerprint)
    if (lastAt === undefined) return false
    return this.now() - lastAt < this.cooldownMs
  }

  private markCooldown(fingerprint: string): void {
    this.cooldownMap.set(fingerprint, this.now())
  }

  private buildEscalationPrompt(alert: BlockerAlertItem, extraNote?: string): string {
    const platName = platformLabel(alert.platform)
    const slotLabel =
      alert.accountSlotId && alert.accountSlotId !== 'default'
        ? ` · ${alert.accountLabel || alert.accountSlotId}`
        : alert.accountLabel
          ? ` · ${alert.accountLabel}`
          : ''
    const who = alert.specialistHandle ? `@${alert.specialistHandle}` : `${platName}专员`
    const ticketSuffix = alert.ticketId ? `（工单 ${alert.ticketId}）` : ''
    const isSessionOrPauseBlocker = Boolean(
      (alert.platform === 'boss' || alert.platform === 'zhilian') &&
        (this.inferBlockerCategoryFromAlert(alert) === 'auth' ||
          /SESSION_INVALID|SESSION_EXPIRED|LOGIN_REQUIRED|PLATFORM_PAUSED|PLATFORM_STOPPED|ACCOUNT_ON_HOLD|AUTH/i.test(
            alert.errorCode ?? ''
          ) ||
          /登录|掉线|失效|暂停|扫码/.test(`${alert.title} ${alert.summary}`))
    )
    const accArgSnippet =
      alert.accountSlotId && alert.accountSlotId !== DEFAULT_ACCOUNT_SLOT_ID
        ? ` account: "${alert.accountSlotId}",`
        : ''
    const step3Lines: string[] = []
    if (alert.source === 'calibration_gate_blocked') {
      return [
        BLOCKER_ESCALATION_MARKER,
        `来源专员：${who}${ticketSuffix}`,
        `涉及渠道：${platName}${slotLabel}`,
        `卡点摘要：${alert.summary}`,
        `建议指引：${alert.recommendedAction}`,
        ...(extraNote ? [`补充说明：${extraNote}`] : []),
        '',
        '【强制要求（校准台门禁卡点即时提醒）】',
        '1. 请立即用 1 句大白话提醒 HR 该岗位当前的校准台门禁原因与处理方式（禁止吐出工单ID、工具名或底层错误码），绝不忽略或编造「调度重心偏移」等借口。',
        '2. 该岗位解堵前切勿再向该岗派注定撞墙的加急单（其他未受阻岗位与收件箱不受影响）。'
      ].join('\n')
    }
    if (isSessionOrPauseBlocker && (alert.platform === 'boss' || alert.platform === 'zhilian')) {
      step3Lines.push(
        `3. 【先核验恢复再续跑铁律】后续用户回复「已登录/已处理/继续」时，必须先调用 recruit_channel_handover_control({ action: "verify_and_recover", platform: "${alert.platform}",${accArgSnippet} confirmedByUser: true, userCommandQuote: "<原样引用HR回复>", reason: "HR已重新登录申请核验恢复" }) 解除本地暂停并确认新会话有效；严禁跳过 verify_and_recover 直接向专员派单！仅待核验恢复成功后${
          alert.ticketId
            ? `，再通过 bot_send_message(ticket: "${alert.ticketId}") 续跑该任务。`
            : '，再派单继续执行。'
        }`
      )
    } else if (alert.ticketId) {
      step3Lines.push(
        `3. 后续用户回复「已处理/继续」时，直接通过 bot_send_message(ticket: "${alert.ticketId}") 续跑该任务。`
      )
    }
    const lines = [
      BLOCKER_ESCALATION_MARKER,
      `来源专员：${who}${ticketSuffix}`,
      `涉及渠道：${platName}${slotLabel}`,
      `卡点摘要：${alert.summary}`,
      `建议指引：${alert.recommendedAction}`,
      ...(extraNote ? [`补充说明：${extraNote}`] : []),
      '',
      '【强制要求（卡点熔断特权）】',
      '1. 若该平台未被 HR 静音且本卡点尚未汇报过，请立即打断并汇报（无需等其他并行专员跑完）；仅当该平台已被 HR 明确声明不用管/静音或刚报过相同卡点时，才允许静默输出 NO_REPLY 吸收。',
      '2. 立即用 3~5 行极简 HR 业务人话直接回复用户（禁止吐出工具名、工单ID、底层错误码或工程词），明确说清：① 哪平台/哪账号出了什么卡点；② 已完成进度是否保底；③ 需要 HR 做什么操作（同时告知其他并行平台不受影响）。',
      ...step3Lines
    ]
    return lines.join('\n')
  }

  private async deliverToDispatcherActiveSession(
    alert: BlockerAlertItem,
    escalationText: string
  ): Promise<boolean> {
    if (this.disposed) return false
    const zpBot = this.resolveDispatcherBot()
    const zpSessionId = zpBot?.sessionId ?? null
    if (!zpSessionId) {
      return false
    }
    this.seqCounter += 1
    const messageId = `${BLOCKER_MESSAGE_ID_PREFIX}${shortHash(alert.fingerprint)}-${this.seqCounter}`
    this.selfInjectedMessageIds.add(messageId)
    if (this.selfInjectedMessageIds.size > 300) {
      const oldest = this.selfInjectedMessageIds.values().next().value
      if (oldest) this.selfInjectedMessageIds.delete(oldest)
    }

    if (this.customDeliver) {
      try {
        return await this.customDeliver({
          sessionId: zpSessionId,
          messageId,
          text: escalationText,
          alert
        })
      } catch (err) {
        this.logger?.warn?.(
          `[blocker-watcher] custom dispatcher delivery failed: ${err instanceof Error ? err.message : String(err)}`
        )
        return false
      }
    }

    let agent: DshWakeableAgentLike | null = null
    try {
      const agentsSvc = this.getAgents?.() as
        | (DshAgentsServiceLike & { get?: (id: string) => DshWakeableAgentLike | undefined })
        | null
        | undefined
      agent = agentsSvc?.get?.(zpSessionId) ?? null
      if (!agent) {
        const controller = this.getSessionController?.()
        const resolved = await controller?.resolveAgent?.(zpSessionId)
        if (resolved && !('error' in resolved && resolved.error) && resolved.agent) {
          agent = resolved.agent
        }
      }
    } catch (err) {
      this.logger?.warn?.(
        `[blocker-watcher] failed to resolve @zp agent ${zpSessionId}: ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }

    if (!agent) {
      return false
    }

    const message = Object.freeze({
      id: messageId,
      role: 'user',
      content: Object.freeze([Object.freeze({ type: 'text', text: escalationText })]),
      source: Object.freeze({ kind: 'agent-message', form: 'relay' })
    })

    try {
      // Always prefer `followup` so this alert executes in its own clean turn without colliding with
      // any external chat thread currently active on `@zp` (guarantees `replyPlan.mode === 'panel'`).
      if (typeof agent.followup === 'function') {
        agent.followup(message)
        return true
      }
      if (typeof agent.steer === 'function') {
        agent.steer(message)
        return true
      }
      return false
    } catch (err) {
      this.logger?.warn?.(
        `[blocker-watcher] failed to inject followup into @zp (${zpSessionId}): ${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }
  }

  private getIncidentEpoch(slotKey: string, category: string): number {
    return this.slotCategoryEpoch.get(`${slotKey}:${category}`) ?? 0
  }

  private bumpIncidentEpoch(slotKey: string, category: string): number {
    const key = `${slotKey}:${category}`
    const next = (this.slotCategoryEpoch.get(key) ?? 0) + 1
    this.slotCategoryEpoch.set(key, next)
    return next
  }

  getDiagnosticsSummary(): {
    activeAlertsCount: number
    pendingGraceTimersCount: number
    suppressedStaleGraceCount: number
    authEpochBySlot: Record<string, number>
    riskEpochBySlot: Record<string, number>
  } {
    let activeAlertsCount = 0
    for (const item of this.activeAlerts.values()) {
      if (!item.resolvedAt) activeAlertsCount += 1
    }
    const authEpochBySlot: Record<string, number> = {}
    const riskEpochBySlot: Record<string, number> = {}
    for (const [k, epoch] of this.slotCategoryEpoch.entries()) {
      if (k.endsWith(':auth')) {
        authEpochBySlot[k.slice(0, -':auth'.length)] = epoch
      } else if (k.endsWith(':risk')) {
        riskEpochBySlot[k.slice(0, -':risk'.length)] = epoch
      }
    }
    return {
      activeAlertsCount,
      pendingGraceTimersCount: this.graceTimers.size,
      suppressedStaleGraceCount: this.suppressedStaleGraceCount,
      authEpochBySlot,
      riskEpochBySlot
    }
  }

  private async escalateAlert(
    alert: BlockerAlertItem,
    options: {
      healthyNativeRoute?: boolean
      extraNote?: string
      cooldownKey?: string
      epochGuard?: { slotKey: string; category: string; capturedEpoch: number }
    } = {}
  ): Promise<void> {
    if (this.disposed) return
    if (
      alert.platform &&
      isKnownPlatformId(alert.platform) &&
      this.platformMuteStore?.isMutedSync(alert.platform, alert.accountSlotId, this.now())
    ) {
      return
    }
    if (
      options.epochGuard &&
      this.getIncidentEpoch(options.epochGuard.slotKey, options.epochGuard.category) !==
        options.epochGuard.capturedEpoch
    ) {
      this.suppressedStaleGraceCount += 1
      return
    }
    const alertSlotKey = `${alert.platform ?? 'general'}:${alert.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID}`
    const alertCategory = this.inferBlockerCategoryFromAlert(alert)
    const alertStopMeta = this.alertStopMeta.get(alert.alertId)
    const isCoalesceableSource =
      alert.source === 'tool_blocker' ||
      alert.source === 'platform_stop' ||
      alert.source === 'ticket_blocked'
    if (isCoalesceableSource && this.crossSourceCoalesceMs > 0) {
      const coalesceKey = `${alertSlotKey}::${alertCategory}`
      const prevPush = this.lastEscalatedBySlotCategory.get(coalesceKey)
      if (prevPush && this.now() - prevPush.atMs < this.crossSourceCoalesceMs) {
        const observedStop =
          alert.source === 'platform_stop' ? this.observedStopState.get(alertSlotKey) : null
        const hasBrandNewStopHash = Boolean(
          alert.source === 'platform_stop' &&
            alertStopMeta?.stopHash &&
            (prevPush.stopHash
              ? alertStopMeta.stopHash !== prevPush.stopHash
              : Boolean(
                  observedStop?.stopEventAtMs
                    ? observedStop.stopEventAtMs >= prevPush.atMs
                    : true
                ))
        )
        const hasDistinctTickets = Boolean(
          alert.ticketId && prevPush.ticketId && alert.ticketId !== prevPush.ticketId
        )
        if (!hasBrandNewStopHash && !hasDistinctTickets) {
          return
        }
      }
    }
    const cooldownKey = options.cooldownKey ?? alert.fingerprint
    if (this.isInCooldown(cooldownKey)) {
      return
    }
    this.markCooldown(cooldownKey)

    const escalationText = this.buildEscalationPrompt(alert, options.extraNote)
    const zpBot = this.resolveDispatcherBot()
    const zpSessionId = zpBot?.sessionId ?? null

    if (options.healthyNativeRoute && zpSessionId && alert.ticketId) {
      alert.zpDeliveryMode = 'pending'
      this.upsertActiveAlert(alert)
      const timer = setTimeout(() => {
        void this.handleHealthyWatchTimeout(alert.alertId)
      }, this.healthyRouteWatchMs)
      timer.unref?.()
      this.healthyWatches.set(alert.alertId, {
        alertId: alert.alertId,
        fingerprint: alert.fingerprint,
        zpSessionId,
        ticketId: alert.ticketId,
        timer,
        retryAttempted: false,
        escalationText
      })
      return
    }

    if (
      options.epochGuard &&
      this.getIncidentEpoch(options.epochGuard.slotKey, options.epochGuard.category) !==
        options.epochGuard.capturedEpoch
    ) {
      this.suppressedStaleGraceCount += 1
      return
    }
    const delivered = await this.deliverToDispatcherActiveSession(alert, escalationText)
    if (
      options.epochGuard &&
      this.getIncidentEpoch(options.epochGuard.slotKey, options.epochGuard.category) !==
        options.epochGuard.capturedEpoch
    ) {
      this.suppressedStaleGraceCount += 1
      return
    }
    alert.zpDeliveryMode = delivered ? 'watcher_injected' : 'ui_fallback_only'
    if (delivered) {
      const notifiedMs = this.now()
      alert.zpNotifiedAt = new Date(notifiedMs).toISOString()
      const slotKey = `${alert.platform ?? 'general'}:${alert.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID}`
      const pushCat = this.inferBlockerCategoryFromAlert(alert)
      const stopMeta = this.alertStopMeta.get(alert.alertId)
      if (
        alert.source === 'tool_blocker' ||
        alert.source === 'platform_stop' ||
        alert.source === 'ticket_blocked'
      ) {
        this.lastEscalatedBySlotCategory.set(`${slotKey}::${pushCat}`, {
          atMs: notifiedMs,
          stopHash: stopMeta?.stopHash ?? null,
          ticketId: alert.ticketId ?? null,
          source: alert.source
        })
      }
      if (alert.source === 'platform_stop') {
        if (stopMeta?.stopHash) {
          this.lastEscalatedStopHashBySlotCategory.set(`${slotKey}:${stopMeta.category}`, stopMeta.stopHash)
        }
        const observed = this.observedStopState.get(slotKey)
        void this.blockerAckStore
          ?.recordAck({
            slotKey,
            category: stopMeta?.category ?? pushCat,
            stopHash: stopMeta?.stopHash ?? observed?.stopHash ?? null,
            holdAt: observed?.stopEventAtMs ? String(observed.stopEventAtMs) : alert.occurredAt
          })
          .catch(() => undefined)
      }
      if (alert.ticketId) {
        this.recentWatcherPushByTicketSlotCategory.set(`${alert.ticketId}::${slotKey}::${pushCat}`, {
          atMs: notifiedMs,
          alertId: alert.alertId,
          source: alert.source,
          stopHash: stopMeta?.stopHash ?? null
        })
      }
    }
    this.upsertActiveAlert(alert)
  }

  private async handleHealthyWatchTimeout(alertId: string): Promise<void> {
    const watch = this.healthyWatches.get(alertId)
    if (!watch || this.disposed) return
    clearTimeout(watch.timer)
    this.healthyWatches.delete(alertId)
    const alert = this.activeAlerts.get(alertId)
    if (!alert || alert.resolvedAt) return
    if (watch.retryAttempted) {
      alert.zpDeliveryMode = 'ui_fallback_only'
      this.upsertActiveAlert(alert)
      return
    }
    watch.retryAttempted = true
    const delivered = await this.deliverToDispatcherActiveSession(alert, watch.escalationText)
    alert.zpDeliveryMode = delivered ? 'watcher_injected' : 'ui_fallback_only'
    if (delivered) {
      alert.zpNotifiedAt = new Date(this.now()).toISOString()
    }
    this.upsertActiveAlert(alert)
  }

  private classifyBlockerCategoryFromText(text: string): 'auth' | 'risk' | 'lock' | 'quota' | 'general' {
    const cleaned = (text || '').replace(
      /[（(]请在[^）)]*官方页面完成安全验证或重新登录[^）)]*[）)]/g,
      ''
    )
    if (
      /RISK|CAPTCHA|VERIFY|SLIDER|FORBIDDEN|403|429|HOLD|RATE_LIMIT|ABNORMAL|LIMIT|风控|安全验证|验证码|滑块|封禁/i.test(
        cleaned
      )
    ) {
      return 'risk'
    }
    if (/LOGIN|AUTH|SESSION_EXPIRED|SESSION_INVALID|401|登录|掉线|失效|扫码|授权/i.test(cleaned)) {
      return 'auth'
    }
    if (/LOCK|UNRESOLVED|写锁|残留锁/i.test(cleaned)) {
      return 'lock'
    }
    if (/QUOTA|PAID_REQUIRED|额度|权益|付费/i.test(cleaned)) {
      return 'quota'
    }
    return 'general'
  }

  private inferBlockerCategoryFromAlert(alert: BlockerAlertItem): string {
    const fpMatch = /:incident:([a-z0-9_-]+)$/i.exec(alert.fingerprint)
    if (fpMatch?.[1]) return fpMatch[1].toLowerCase()
    const stopMatch = /:stop:(session|risk)$/i.exec(alert.fingerprint)
    if (stopMatch?.[1]) return stopMatch[1] === 'session' ? 'auth' : 'risk'
    return this.classifyBlockerCategoryFromText(
      `${alert.errorCode ?? ''} ${alert.title ?? ''} ${alert.summary ?? ''}`
    )
  }

  private parseStopTimestampMs(parsed: Record<string, unknown> | null): number | null {
    if (!parsed) return null
    for (const field of ['observedAt', 'recordedAt', 'updatedAt', 'createdAt', 'timestamp', 'at'] as const) {
      const val = parsed[field]
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.trunc(val)
      }
      if (typeof val === 'string' && val.trim()) {
        const parsedMs = Date.parse(val.trim())
        if (Number.isFinite(parsedMs) && parsedMs > 0) {
          return Math.trunc(parsedMs)
        }
      }
    }
    return null
  }

  private recordObservedStopHistory(
    slotKey: string,
    entry: {
      stopHash: string
      category: 'auth' | 'risk'
      stopEventAtMs: number
      observedAtMs: number
    }
  ): void {
    if (!entry.stopHash) return
    const list = this.stopHistoryBySlot.get(slotKey) ?? []
    const last = list.at(-1)
    if (last && last.stopHash === entry.stopHash && last.clearedAtMs === null) {
      return
    }
    for (const prev of list) {
      if (prev.clearedAtMs === null) {
        prev.clearedAtMs = Math.max(prev.stopEventAtMs, entry.stopEventAtMs)
      }
    }
    list.push({
      stopHash: entry.stopHash,
      category: entry.category,
      stopEventAtMs: entry.stopEventAtMs,
      observedAtMs: entry.observedAtMs,
      clearedAtMs: null
    })
    this.stopHistoryBySlot.set(slotKey, list.slice(-10))
  }

  private markStopHistoryCleared(slotKey: string, clearedAtMs: number): void {
    const list = this.stopHistoryBySlot.get(slotKey)
    if (!list) return
    for (const prev of list) {
      if (prev.clearedAtMs === null) {
        prev.clearedAtMs = clearedAtMs
      }
    }
  }

  private resolveStopHashForReportAt(
    slotKey: string,
    reportCategory: string,
    reportAtMs: number | null
  ): string | null {
    if (reportCategory !== 'auth' && reportCategory !== 'risk') return null
    if (typeof reportAtMs !== 'number' || !Number.isFinite(reportAtMs) || reportAtMs <= 0) {
      return null
    }
    const obsStop = this.observedStopState.get(slotKey)
    if (
      obsStop?.present &&
      obsStop.category === reportCategory &&
      obsStop.stopHash &&
      reportAtMs >= obsStop.stopEventAtMs
    ) {
      return obsStop.stopHash
    }
    const history = this.stopHistoryBySlot.get(slotKey)
    if (history && history.length > 0) {
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const h = history[i]!
        if (
          h.category === reportCategory &&
          reportAtMs >= h.stopEventAtMs &&
          (h.clearedAtMs === null || reportAtMs < h.clearedAtMs)
        ) {
          return h.stopHash
        }
      }
    }
    return null
  }

  private deleteCooldownsForPrefix(prefix: string): void {
    this.cooldownMap.delete(prefix)
    const ticketPrefix = `${prefix}:ticket:`
    for (const key of [...this.cooldownMap.keys()]) {
      if (key.startsWith(ticketPrefix)) {
        this.cooldownMap.delete(key)
      }
    }
  }

  private cancelGraceTimersByPrefix(
    prefix: string,
    shouldCancel?: (entry: {
      timer: ReturnType<typeof setTimeout>
      slotKey: string
      category: string
      epochCategory: string
      capturedEpoch: number
      scheduledAtMs: number
      source?: 'platform_stop' | 'tool_or_cli' | 'write_lock'
      ticketId?: string | null
      errorCode?: string | null
      isIndependentToolBlocker?: boolean
      stopEventId?: string | null
      stopHash?: string | null
      supersededEventIds?: string[]
      supersededStopHashes?: string[]
    }) => boolean
  ): void {
    const dottedPrefix = `${prefix}:`
    for (const [key, entry] of [...this.graceTimers.entries()]) {
      if (key !== prefix && !key.startsWith(dottedPrefix)) continue
      if (shouldCancel && !shouldCancel(entry)) continue
      clearTimeout(entry.timer)
      this.graceTimers.delete(key)
      this.suppressedStaleGraceCount += 1
    }
  }

  private recordRecoveryWatermark(slotKey: string, categories: readonly string[], atMs: number): void {
    const catSet = new Set(categories)
    for (const cat of categories) {
      const k = `${slotKey}:${cat}`
      const prev = this.lastRecoveredAtBySlotCategory.get(k) ?? 0
      if (atMs > prev) {
        this.lastRecoveredAtBySlotCategory.set(k, atMs)
      }
    }
    const existingReports = this.recentSpecialistReportsBySlot.get(slotKey)
    if (existingReports && existingReports.length > 0) {
      const remaining = existingReports.filter(
        (r) => !(catSet.has(r.category) && r.reportAtMs <= atMs)
      )
      if (remaining.length === 0) {
        this.recentSpecialistReportsBySlot.delete(slotKey)
      } else {
        this.recentSpecialistReportsBySlot.set(slotKey, remaining)
      }
    }
  }

  private recordSpecialistReportForSlot(
    slotKey: string,
    entry: {
      atMs: number
      reportAtMs: number
      ticketId: string
      category: string
      stopHash: string | null
    }
  ): void {
    const recoveredAt = this.lastRecoveredAtBySlotCategory.get(`${slotKey}:${entry.category}`)
    if (recoveredAt !== undefined && entry.reportAtMs <= recoveredAt) {
      return
    }
    const list = (this.recentSpecialistReportsBySlot.get(slotKey) ?? []).filter(
      (r) => entry.atMs - r.atMs <= 5 * 60_000
    )
    list.push({
      ...entry,
      incidentEpoch: this.getIncidentEpoch(slotKey, entry.category),
      toolEpoch: this.getIncidentEpoch(slotKey, `tool:${entry.category}`)
    })
    this.recentSpecialistReportsBySlot.set(slotKey, list.slice(-20))
  }

  private cancelMatchingToolGraceTimers(
    slotKey: string,
    ticketId: string,
    reportCategory: string,
    reportAtMs?: number | null
  ): void {
    // Item #720 R3-P1-5: Require exact millisecond timestamp >= timer's scheduledAtMs AND strictly after
    // any recovery watermark (ZERO 1000ms tolerance slop!) so pre-recovery reports even 1ms/500ms earlier
    // NEVER cancel a brand-new post-recovery CAPTCHA/risk alert!
    if (typeof reportAtMs !== 'number' || !Number.isFinite(reportAtMs) || reportAtMs <= 0) {
      return
    }
    const recoveredAt = this.lastRecoveredAtBySlotCategory.get(`${slotKey}:${reportCategory}`)
    if (recoveredAt !== undefined && reportAtMs <= recoveredAt) {
      return
    }
    for (const [gKey, gEntry] of [...this.graceTimers.entries()]) {
      if (gEntry.slotKey !== slotKey || gEntry.source !== 'tool_or_cli') continue
      // Item #720 P1-4 / R2-P1-5 / R3-P1-5: NEVER let an auth/session report, older/pre-recovery report, or other ticket cancel this timer!
      if (gEntry.category !== reportCategory) continue
      if (gEntry.ticketId && gEntry.ticketId !== ticketId) continue
      if (gEntry.isIndependentToolBlocker && gEntry.ticketId !== ticketId) continue
      if (reportAtMs < gEntry.scheduledAtMs) {
        continue
      }
      clearTimeout(gEntry.timer)
      this.graceTimers.delete(gKey)
    }
  }

  private scheduleGraceEscalation(
    graceKey: string,
    platformKey: string | null,
    buildAlert: () => BlockerAlertItem,
    meta?: {
      slotKey: string
      category: string
      epochCategory?: string
      cooldownKey?: string
      source?: 'platform_stop' | 'tool_or_cli' | 'write_lock'
      ticketId?: string | null
      errorCode?: string | null
      isIndependentToolBlocker?: boolean
      stopVerifySync?: () => boolean
      stopEventId?: string | null
      stopHash?: string | null
      stopEventAtMs?: number | null
      supersededEventIds?: string[]
      supersededStopHashes?: string[]
    }
  ): void {
    if (this.disposed) return
    const existing = this.graceTimers.get(graceKey)
    if (existing) return
    const scheduledAt = this.now()
    const slotKey = meta?.slotKey ?? `${platformKey ?? 'general'}:default`
    const category = meta?.category ?? 'general'
    const source = meta?.source ?? 'platform_stop'
    // A07 (P1): Independent tool/CLI blockers (e.g. CAPTCHA_REQUIRED) run on their OWN isolated
    // epoch bucket (`tool:${category}`) so bumping the stop-file epoch on `clear-stop` NEVER
    // silently suppresses a pending independent tool timer when its grace window expires!
    const epochCategory = meta?.epochCategory ?? category
    const capturedEpoch = this.getIncidentEpoch(slotKey, epochCategory)
    const timer = setTimeout(() => {
      this.graceTimers.delete(graceKey)
      if (this.disposed) return
      if (this.getIncidentEpoch(slotKey, epochCategory) !== capturedEpoch) {
        this.suppressedStaleGraceCount += 1
        return
      }
      if (meta?.stopVerifySync) {
        let stillPresent = false
        try {
          stillPresent = meta.stopVerifySync()
        } catch {
          stillPresent = false
        }
        if (!stillPresent || this.getIncidentEpoch(slotKey, epochCategory) !== capturedEpoch) {
          this.suppressedStaleGraceCount += 1
          return
        }
      }
      // Item #720 P1-4 / R2-P1-5 / R3-P1-5: Coalesce ONLY when a specialist report's OWN exact-ms timestamp,
      // epoch, and stop version strictly match this alert (ZERO 1000ms slop!). Any pre-recovery or older report
      // (even 1ms / 500ms earlier) MUST NEVER swallow a brand-new post-recovery CAPTCHA/risk alert!
      if (platformKey) {
        const recentReports = this.recentSpecialistReportsBySlot.get(slotKey) ?? []
        const recoveredAt = this.lastRecoveredAtBySlotCategory.get(`${slotKey}:${category}`)
        const suppressedByMatchingReport = recentReports.some((r) => {
          if (r.category !== category) return false
          if (recoveredAt !== undefined && r.reportAtMs <= recoveredAt) return false
          if (source === 'platform_stop') {
            if (r.incidentEpoch !== capturedEpoch) return false
            if (!meta?.stopHash || !r.stopHash || r.stopHash !== meta.stopHash) {
              return false
            }
            const stopFloorMs =
              typeof meta.stopEventAtMs === 'number' && Number.isFinite(meta.stopEventAtMs)
                ? meta.stopEventAtMs
                : scheduledAt
            return r.reportAtMs >= stopFloorMs
          }
          if (source === 'tool_or_cli') {
            const reportEpoch = meta?.isIndependentToolBlocker ? r.toolEpoch : r.incidentEpoch
            if (reportEpoch !== capturedEpoch) return false
            if (meta?.ticketId && r.ticketId !== meta.ticketId) return false
            if (meta?.isIndependentToolBlocker && (!meta.ticketId || r.ticketId !== meta.ticketId)) {
              return false
            }
            return r.reportAtMs >= scheduledAt
          }
          return false
        })
        if (suppressedByMatchingReport) {
          return
        }
      }
      const alert = buildAlert()
      if (
        (category === 'auth' || category === 'risk') &&
        (meta?.stopEventId || meta?.stopHash)
      ) {
        this.alertStopMeta.set(alert.alertId, {
          eventId: meta.stopEventId ?? null,
          stopHash: meta.stopHash ?? null,
          category,
          ...(meta.supersededEventIds && meta.supersededEventIds.length > 0
            ? { supersededEventIds: [...meta.supersededEventIds] }
            : {}),
          ...(meta.supersededStopHashes && meta.supersededStopHashes.length > 0
            ? { supersededStopHashes: [...meta.supersededStopHashes] }
            : {})
        })
      }
      void this.escalateAlert(alert, {
        healthyNativeRoute: false,
        cooldownKey: meta?.cooldownKey,
        epochGuard: { slotKey, category: epochCategory, capturedEpoch }
      })
    }, this.graceWindowMs)
    timer.unref?.()
    this.graceTimers.set(graceKey, {
      timer,
      slotKey,
      category,
      epochCategory,
      capturedEpoch,
      scheduledAtMs: scheduledAt,
      source: meta?.source ?? 'platform_stop',
      ticketId: meta?.ticketId ?? null,
      errorCode: meta?.errorCode ?? null,
      isIndependentToolBlocker: meta?.isIndependentToolBlocker === true,
      stopEventId: meta?.stopEventId ?? null,
      stopHash: meta?.stopHash ?? null,
      ...(meta?.supersededEventIds && meta.supersededEventIds.length > 0
        ? { supersededEventIds: [...meta.supersededEventIds] }
        : {}),
      ...(meta?.supersededStopHashes && meta.supersededStopHashes.length > 0
        ? { supersededStopHashes: [...meta.supersededStopHashes] }
        : {})
    })
  }

  private listMonitoredSlotDirs(): Array<{
    platform: PlatformId
    accountId: string
    label: string
    dir: string
    workspaceDir: string | null
  }> {
    const out: Array<{
      platform: PlatformId
      accountId: string
      label: string
      dir: string
      workspaceDir: string | null
    }> = []
    const seenDirs = new Set<string>()
    const root = this.getPlatformStateRoot()
    const defaultWorkspaceDir =
      typeof this.configStore.getHrWorkspace === 'function'
        ? this.configStore.getHrWorkspace()
        : null

    // 1. Always include primary default platform operation directories (skip disabled platforms)
    for (const platform of ALL_PLATFORMS) {
      if (this.configStore.isPlatformDisabledSync(platform)) continue
      const dir = path.join(root, PLATFORM_STATE_DIR_NAMES[platform])
      seenDirs.add(path.resolve(dir))
      out.push({ platform, accountId: 'default', label: '', dir, workspaceDir: defaultWorkspaceDir })
    }

    // 2. Include any multi-account secondary slot state directories configured in ConfigStore
    try {
      const allSlots = this.configStore.listAllAccountSlotsSync()
      for (const platform of ALL_PLATFORMS) {
        if (this.configStore.isPlatformDisabledSync(platform)) continue
        for (const slot of allSlots[platform] ?? []) {
          const slotDir = path.dirname(slot.sessionPath)
          const resolved = path.resolve(slotDir)
          // Never emit two entries with the same `platform:default` slotKey (especially when
          // `explicitPlatformStateRoot` overrides the default state directory): they would clobber
          // each other's `observedStopState` and cancel each other's grace timers on every scan!
          if (seenDirs.has(resolved) || slot.accountId === 'default') {
            if (slot.accountId === 'default') {
              const existing = out.find(
                (x) => x.platform === platform && x.accountId === 'default'
              )
              if (existing) {
                if (slot.label) existing.label = slot.label
                if (slot.workspaceDir) existing.workspaceDir = slot.workspaceDir
              }
            }
            continue
          }
          seenDirs.add(resolved)
          out.push({
            platform,
            accountId: slot.accountId,
            label: slot.label,
            dir: slotDir,
            workspaceDir: slot.workspaceDir ?? defaultWorkspaceDir
          })
        }
      }
    } catch {
      // Non-fatal; default directories remain monitored
    }

    return out
  }

  private async inspectStopFile(stopPath: string): Promise<{
    present: boolean
    parsed: Record<string, unknown> | null
    stopHash: string | null
    eventId: string | null
    fileVersion: string | null
    parsedStopAtMs: number | null
  }> {
    try {
      const stat = await fs.lstat(stopPath)
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return {
          present: false,
          parsed: null,
          stopHash: null,
          eventId: null,
          fileVersion: null,
          parsedStopAtMs: null
        }
      }
      const raw = await fs.readFile(stopPath, 'utf8')
      const stopHash = createHash('sha256').update(raw).digest('hex')
      const fileVersion = `${stat.ino}:${Math.trunc(stat.mtimeMs)}:${stopHash.slice(0, 16)}`
      let parsed: Record<string, unknown> | null = null
      try {
        const obj = JSON.parse(raw) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>
        }
      } catch {
        parsed = null
      }
      const eventId =
        typeof parsed?.eventId === 'string' && parsed.eventId.trim() ? parsed.eventId.trim() : null
      const parsedStopAtMs = this.parseStopTimestampMs(parsed)
      return { present: true, parsed, stopHash, eventId, fileVersion, parsedStopAtMs }
    } catch {
      return {
        present: false,
        parsed: null,
        stopHash: null,
        eventId: null,
        fileVersion: null,
        parsedStopAtMs: null
      }
    }
  }

  private verifyStopFileSyncMatches(
    stopPath: string,
    expectedCategory: 'auth' | 'risk',
    expectedStopHash: string | null
  ): boolean {
    try {
      const stat = fsSync.lstatSync(stopPath)
      if (stat.isSymbolicLink() || !stat.isFile()) return false
      const raw = fsSync.readFileSync(stopPath, 'utf8')
      let parsed: Record<string, unknown> | null = null
      try {
        const obj = JSON.parse(raw) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>
        }
      } catch {
        parsed = null
      }
      const currentCategory: 'auth' | 'risk' = classifyStopReason(parsed).isSessionExpiryOnly
        ? 'auth'
        : 'risk'
      if (currentCategory !== expectedCategory) return false
      if (expectedStopHash && expectedCategory === 'auth') {
        const currentHash = createHash('sha256').update(raw).digest('hex')
        if (currentHash !== expectedStopHash) return false
      }
      return true
    } catch {
      return false
    }
  }

  private async inspectStaleLock(
    dir: string,
    platform?: PlatformId,
    workspaceDir?: string | null
  ): Promise<{
    stuck: boolean
    lockFiles: string[]
    deadPid: boolean
    primaryLock: InspectedLockRecord | null
    suppressedMarkReadLocks: InspectedLockRecord[]
  }> {
    const inspected = platform
      ? (
          await autoHealZeroSideEffectSlotLocks(dir, {
            platform,
            workspaceDir,
            now: this.now,
            isPidAlive: this.isPidAlive,
            staleLockThresholdMs: this.staleLockThresholdMs,
            archivedBy: 'dsh-layer1-watcher-self-heal'
          })
        ).inspection
      : await inspectSlotLocksAndIntents(dir, {
          platform,
          workspaceDir,
          now: this.now,
          isPidAlive: this.isPidAlive,
          staleLockThresholdMs: this.staleLockThresholdMs
        })
    return {
      stuck: inspected.staleLocks.length > 0,
      lockFiles: inspected.staleLocks.map((l) => l.displayPath),
      deadPid: inspected.staleLocks.some((l) => l.pidAlive === false),
      primaryLock: inspected.staleLocks[0] ?? null,
      suppressedMarkReadLocks: inspected.suppressedMarkReadLocks
    }
  }

  async initializeBaseline(): Promise<void> {
    if (this.initializedBaseline || this.disposed) return
    this.initializedBaseline = true

    this.readBotsCachedSync()

    // 1. Baseline existing tickets so startup never replays pre-existing blockers/failures
    const ticketsPath = this.getTicketsFilePath()
    try {
      const stat = await fs.stat(ticketsPath)
      this.lastTicketsMtimeMs = stat.mtimeMs
      const raw = await fs.readFile(ticketsPath, 'utf8')
      const tickets = parseRawTickets(JSON.parse(raw) as unknown)
      for (const t of tickets) {
        const last = t.reports.at(-1)
        if (last && (last.status === 'blocked' || last.status === 'question')) {
          this.seenTicketEventKeys.add(`ticket:${t.id}:${last.status}:${last.at}`)
        }
        if (t.ended?.outcome === 'failed') {
          this.seenTicketEventKeys.add(`ticket:${t.id}:failed:${t.ended.at ?? t.updatedAt}`)
        }
        if (t.error) {
          this.seenTicketEventKeys.add(`ticket:${t.id}:error:${shortHash(t.error)}`)
        }
        if (t.retries >= 2) {
          this.seenTicketEventKeys.add(`ticket:${t.id}:retry2`)
        }
        if (t.stalledAt > 0) {
          this.seenTicketEventKeys.add(`ticket:${t.id}:stalled:${t.stalledAt}`)
        }
      }
    } catch {
      // Missing tickets.json on startup is normal
    }

    // 2. Baseline existing platform-stop.json and stale locks across all slots
    const slots = this.listMonitoredSlotDirs()
    await Promise.all(
      slots.map(async (slot) => {
        const key = `${slot.platform}:${slot.accountId}`
        if (slot.platform === 'zhilian') {
          await autoHealZhilianFreeGreetFalseAlarmStop(slot.dir, {
            platform: 'zhilian',
            workspaceDir: slot.workspaceDir,
            now: this.now
          }).catch(() => undefined)
        }
        const stop = await this.inspectStopFile(path.join(slot.dir, 'platform-stop.json'))
        this.platformStopPresent.set(key, stop.present)
        if (stop.present) {
          const classified = classifyStopReason(stop.parsed)
          const category: 'auth' | 'risk' = classified.isSessionExpiryOnly ? 'auth' : 'risk'
          const baselineNowMs = this.now()
          const stopEventAtMs = stop.parsedStopAtMs ?? baselineNowMs
          this.slotStopCategory.set(key, category)
          this.observedStopState.set(key, {
            present: true,
            category,
            eventId: stop.eventId,
            stopHash: stop.stopHash ?? '',
            fileVersion: stop.fileVersion ?? '',
            stopEventAtMs,
            observedAtMs: baselineNowMs
          })
          this.recordObservedStopHistory(key, {
            stopHash: stop.stopHash ?? '',
            category,
            stopEventAtMs,
            observedAtMs: baselineNowMs
          })
        } else {
          this.slotStopCategory.delete(key)
          this.observedStopState.delete(key)
        }
        const lock = await this.inspectStaleLock(slot.dir, slot.platform, slot.workspaceDir)
        this.staleLockPresent.set(key, lock.stuck)
      })
    )
  }

  /**
   * Scans `tickets.json` (mtime-gated) for recruiting specialist blockers:
   * - new unanswered `blocked` or `question` reports
   * - permanent errors (`ended.outcome === 'failed'` or non-transient error)
   * - 2nd transient retry (~45s early alert: `retries >= 2`)
   * - `stalledAt` transitions
   * Also auto-resolves active alerts whose ticket resumed working, was answered, or ended done/stopped.
   */
  async scanTicketsOnce(): Promise<void> {
    if (this.disposed) return
    if (!this.initializedBaseline) {
      await this.initializeBaseline()
    }
    const ticketsPath = this.getTicketsFilePath()
    let raw: string
    try {
      const stat = await fs.stat(ticketsPath)
      if (stat.mtimeMs === this.lastTicketsMtimeMs) return
      this.lastTicketsMtimeMs = stat.mtimeMs
      raw = await fs.readFile(ticketsPath, 'utf8')
    } catch {
      return
    }

    let tickets: RawTicketRecord[]
    try {
      tickets = parseRawTickets(JSON.parse(raw) as unknown)
    } catch {
      return
    }

    const zpBot = this.resolveDispatcherBot()
    const zpSessionId = zpBot?.sessionId ?? null
    const nowMs = this.now()

    for (const t of tickets) {
      const worker = this.resolveBotById(t.botId)
      if (!this.isRecruitingSpecialistBot(worker)) continue
      if (t.sessionId && this.isCommissionSession?.(t.sessionId)) continue

      const binding = this.resolveSpecialistBinding(worker)
      const plat = binding.platform
      const boundAccountSlotId = binding.accountSlotId
      const boundAccountLabel = binding.accountLabel
      const boundHandle = binding.specialistHandle ?? worker?.handle ?? null
      const boundAccountSuffix =
        boundAccountLabel && boundAccountSlotId && boundAccountSlotId !== 'default'
          ? `（${boundAccountLabel}）`
          : boundAccountLabel
            ? `（${boundAccountLabel}）`
            : ''
      const last = t.reports.at(-1)
      const answeredAt = Math.max(t.lastHumanAt, t.lastRequesterAt)
      const lastUnanswered = Boolean(last && answeredAt <= last.at)

      // Auto-resolve check: if ticket resumed, got answered, or ended cleanly (done/stopped/archived)
      const stillBlocked =
        !t.archivedAt &&
        (t.ended?.outcome === 'failed' ||
          (!t.ended && last && (last.status === 'blocked' || last.status === 'question') && lastUnanswered) ||
          (!t.ended && t.stalledAt > 0) ||
          (!t.ended && t.retries >= 2 && Boolean(t.error)))

      if (!stillBlocked) {
        this.ticketTransientErrorCount.delete(t.id)
        // Preserve `platform:<slot>:incident:*` cooldown while on-disk platform-stop.json is still present
        // so retrying a ticket seconds later does not immediately double-spam @zp on the same unchanged stop.
        this.resolveAlertsMatching((a) => a.ticketId === t.id, { preservePlatformCooldown: true })
        continue
      }

      const routeHealthy = isTicketRouteHealthy(t, zpSessionId)
      const isPlainPanelSessionRollover = Boolean(
        !routeHealthy &&
          zpBot?.id &&
          zpSessionId &&
          t.requester?.botId === zpBot.id &&
          typeof t.origin?.threadKey === 'string' &&
          /^panel:session-[^:]+$/.test(t.origin.threadKey.trim())
      )

      // 1. Unanswered `blocked` or `question` report
      if (!t.ended && last && (last.status === 'blocked' || last.status === 'question') && lastUnanswered) {
        const eventKey = `ticket:${t.id}:${last.status}:${last.at}`
        if (!this.seenTicketEventKeys.has(eventKey)) {
          this.seenTicketEventKeys.add(eventKey)
          if (last.at > 0 && last.at <= this.startedAtMs) continue
          const isQuestion = last.status === 'question'
          const hasSameSlotUnresolvedBlocker =
            !isQuestion &&
            plat !== null &&
            [...this.activeAlerts.values()].some(
              (a) =>
                !a.resolvedAt &&
                a.platform === plat &&
                (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) ===
                  (boundAccountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) &&
                (a.source === 'platform_stop' || a.source === 'ticket_blocked')
            )
          if (
            hasSameSlotUnresolvedBlocker &&
            (RECEIPT_BLOCKED_TICKET_RE.test((t.title || '').trim()) ||
              RECEIPT_BLOCKED_TICKET_RE.test((last.text || '').trim()))
          ) {
            continue
          }
          const reportSlotKey = `${plat ?? 'general'}:${boundAccountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID}`
          const reportCategory = this.classifyBlockerCategoryFromText(`${last.text || ''} ${t.title || ''}`)
          const reportOwnAtMs = last.at > 0 ? last.at : null
          const reportStopHash = this.resolveStopHashForReportAt(
            reportSlotKey,
            reportCategory,
            reportOwnAtMs
          )
          if (plat) {
            this.recordSpecialistReportForSlot(reportSlotKey, {
              atMs: nowMs,
              reportAtMs: reportOwnAtMs ?? nowMs,
              ticketId: t.id,
              category: reportCategory,
              stopHash: reportStopHash
            })
          }
          // Cancel ONLY matching (slotKey, category, ticketId) in-flight tool_blocker grace timers
          this.cancelMatchingToolGraceTimers(
            reportSlotKey,
            t.id,
            reportCategory,
            reportOwnAtMs
          )
          const alert: BlockerAlertItem = {
            alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            fingerprint: eventKey,
            source: isQuestion ? 'ticket_question' : 'ticket_blocked',
            severity: isQuestion ? 'action_required' : 'urgent',
            platform: plat,
            accountSlotId: boundAccountSlotId,
            accountLabel: boundAccountLabel,
            specialistHandle: boundHandle,
            ticketId: t.id,
            errorCode: isQuestion ? 'SPECIALIST_QUESTION' : 'SPECIALIST_BLOCKED',
            title: isQuestion
              ? `${platformLabel(plat)}${boundAccountSuffix}需要您确认后继续`
              : `${platformLabel(plat)}${boundAccountSuffix}遇到卡点已暂停`,
            summary: clipText(last.text || t.title || '专员上报需人工处理', 240),
            recommendedAction: isQuestion
              ? '请切回 @zp 对话确认决策，确认后专员将立即继续。'
              : `请切回 @zp 查看卡点详情${plat ? `（或前往左侧「${platformLabel(plat)}」页处理）` : ''}。`,
            targetView: platformToTargetView(plat),
            occurredAt: new Date(last.at || nowMs).toISOString(),
            acknowledgedAt: null,
            resolvedAt: null,
            zpNotifiedAt: null,
            zpDeliveryMode: 'pending'
          }
          const nativeReceipt = this.nativeTicketReportsReceivedByZp.get(`${t.id}:${last.at}`)
          if (nativeReceipt && nativeReceipt.sessionId === zpSessionId && nativeReceipt.repliedVisibly) {
            alert.zpDeliveryMode = 'native_healthy'
            alert.zpNotifiedAt = new Date(nativeReceipt.receivedAtMs).toISOString()
            this.upsertActiveAlert(alert)
            continue
          }
          const recentSameTicketSlotPush = this.recentWatcherPushByTicketSlotCategory.get(
            `${t.id}::${reportSlotKey}::${reportCategory}`
          )
          const sameStopOrNoStop =
            recentSameTicketSlotPush?.stopHash === reportStopHash
          if (
            !isQuestion &&
            recentSameTicketSlotPush &&
            recentSameTicketSlotPush.source === 'tool_blocker' &&
            sameStopOrNoStop &&
            nowMs - recentSameTicketSlotPush.atMs < 60_000
          ) {
            // Tool blocker already pushed an urgent escalation for this exact (ticket, slot, category, stopHash) seconds ago ->
            // record UI alert cleanly without pushing a duplicate [URGENT_BLOCKER_ESCALATION] to @zp.
            alert.zpDeliveryMode = 'watcher_injected'
            alert.zpNotifiedAt = new Date(recentSameTicketSlotPush.atMs).toISOString()
            this.upsertActiveAlert(alert)
            continue
          }
          const effectiveRouteHealthy =
            routeHealthy ||
            isPlainPanelSessionRollover ||
            Boolean(nativeReceipt && nativeReceipt.sessionId === zpSessionId)
          await this.escalateAlert(alert, {
            healthyNativeRoute: effectiveRouteHealthy,
            extraNote: effectiveRouteHealthy
              ? undefined
              : '该工单原属旧会话/旧子话题，已由系统自动切换至当前活跃主会话上报。'
          })
        }
        continue
      }

      // 2. Permanent failure (`ended.outcome === 'failed'`)
      if (t.ended?.outcome === 'failed') {
        const endedAt = t.ended.at || t.updatedAt
        const eventKey = `ticket:${t.id}:failed:${endedAt}`
        if (!this.seenTicketEventKeys.has(eventKey)) {
          this.seenTicketEventKeys.add(eventKey)
          if (endedAt > 0 && endedAt <= this.startedAtMs) continue
          if (t.error) {
            this.seenTicketEventKeys.add(`ticket:${t.id}:error:${shortHash(t.error)}`)
          }
          const detail = t.error || '专员任务执行失败（网络/模型通道异常或进程中断）'
          const alert: BlockerAlertItem = {
            alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            fingerprint: eventKey,
            source: 'ticket_failed',
            severity: 'urgent',
            platform: plat,
            accountSlotId: boundAccountSlotId,
            accountLabel: boundAccountLabel,
            specialistHandle: boundHandle,
            ticketId: t.id,
            errorCode: 'TICKET_FAILED',
            title: `${platformLabel(plat)}${boundAccountSuffix}任务异常中断`,
            summary: clipText(`${platformLabel(plat)}任务执行失败：${detail}`, 240),
            recommendedAction: '请切回 @zp 查看异常详情并决定重试或稍后继续。',
            targetView: platformToTargetView(plat),
            occurredAt: new Date(endedAt || nowMs).toISOString(),
            acknowledgedAt: null,
            resolvedAt: null,
            zpNotifiedAt: null,
            zpDeliveryMode: 'pending'
          }
          await this.escalateAlert(alert, {
            healthyNativeRoute: routeHealthy,
            extraNote: routeHealthy
              ? undefined
              : '该失败工单原属旧会话/旧子话题，已由系统自动切换至当前活跃主会话上报。'
          })
        }
        continue
      }

      // 3. Transient network retry 2nd failure (~45s early alert before 105s final fail)
      if (!t.ended && t.retries >= 2 && t.error) {
        const eventKey = `ticket:${t.id}:retry2`
        if (!this.seenTicketEventKeys.has(eventKey)) {
          this.seenTicketEventKeys.add(eventKey)
          if (t.updatedAt > 0 && t.updatedAt <= this.startedAtMs) continue
          const alert: BlockerAlertItem = {
            alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            fingerprint: eventKey,
            source: 'ticket_retry_warning',
            severity: 'urgent',
            platform: plat,
            accountSlotId: boundAccountSlotId,
            accountLabel: boundAccountLabel,
            specialistHandle: boundHandle,
            ticketId: t.id,
            errorCode: 'TRANSIENT_RETRY_FAILED_TWICE',
            title: `${platformLabel(plat)}${boundAccountSuffix}网络连续重试失败`,
            summary: clipText(
              `${platformLabel(plat)}专员因网络/模型通道异常已连续重试 2 次失败（约 45 秒）：${t.error}`,
              240
            ),
            recommendedAction: '系统正在做最后一次自动重试，您可先切回 @zp 了解情况或检查网络。',
            targetView: platformToTargetView(plat),
            occurredAt: new Date(t.updatedAt || nowMs).toISOString(),
            acknowledgedAt: null,
            resolvedAt: null,
            zpNotifiedAt: null,
            zpDeliveryMode: 'pending'
          }
          // Always inject directly into @zp current active main session (dsh-bots does NOT notify requester during retries!)
          await this.escalateAlert(alert, { healthyNativeRoute: false })
        }
        continue
      }

      // 4. Stalled ticket
      if (!t.ended && t.stalledAt > 0) {
        const eventKey = `ticket:${t.id}:stalled:${t.stalledAt}`
        if (!this.seenTicketEventKeys.has(eventKey)) {
          this.seenTicketEventKeys.add(eventKey)
          if (t.stalledAt <= this.startedAtMs) continue
          const alert: BlockerAlertItem = {
            alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
            fingerprint: eventKey,
            source: 'ticket_stalled',
            severity: 'action_required',
            platform: plat,
            accountSlotId: boundAccountSlotId,
            accountLabel: boundAccountLabel,
            specialistHandle: boundHandle,
            ticketId: t.id,
            errorCode: 'TICKET_STALLED',
            title: `${platformLabel(plat)}${boundAccountSuffix}任务长时间无响应`,
            summary: clipText(`${platformLabel(plat)}任务长时间未回传进展，可能已卡住。`, 240),
            recommendedAction: '请切回 @zp 确认是否重试或停止该任务。',
            targetView: platformToTargetView(plat),
            occurredAt: new Date(t.stalledAt).toISOString(),
            acknowledgedAt: null,
            resolvedAt: null,
            zpNotifiedAt: null,
            zpDeliveryMode: 'pending'
          }
          await this.escalateAlert(alert, { healthyNativeRoute: routeHealthy })
        }
      }
    }
  }

  /**
   * Scans all configured slots' `platform-stop.json` and `account.lock` / `.lock` files.
   * - Absent -> present triggers 3s grace fallback escalation to `@zp`
   * - Present -> absent immediately resolves active alerts and resets cooldown
   */
  async scanPlatformFilesOnce(): Promise<void> {
    if (this.disposed) return
    if (!this.initializedBaseline) {
      await this.initializeBaseline()
    }
    const slots = this.listMonitoredSlotDirs()
    const nowMs = this.now()

    for (const slot of slots) {
      const slotKey = `${slot.platform}:${slot.accountId}`

      // 1. platform-stop.json transition
      if (slot.platform === 'zhilian') {
        await autoHealZhilianFreeGreetFalseAlarmStop(slot.dir, {
          platform: 'zhilian',
          workspaceDir: slot.workspaceDir,
          now: this.now
        }).catch(() => undefined)
      }
      const stopPath = path.join(slot.dir, 'platform-stop.json')
      const stop = await this.inspectStopFile(stopPath)
      const prevObserved = this.observedStopState.get(slotKey) ?? null
      const wasStopPresent = prevObserved?.present ?? this.platformStopPresent.get(slotKey) ?? false
      this.platformStopPresent.set(slotKey, stop.present)

      if (stop.present) {
        const classified = classifyStopReason(stop.parsed)
        const stopCategory: 'auth' | 'risk' = classified.isSessionExpiryOnly ? 'auth' : 'risk'
        const categoryChanged = Boolean(
          wasStopPresent && prevObserved && prevObserved.category !== stopCategory
        )
        const contentChanged = Boolean(
          wasStopPresent &&
            prevObserved &&
            ((stop.stopHash && prevObserved.stopHash !== stop.stopHash) ||
              (stop.eventId && prevObserved.eventId !== stop.eventId) ||
              (stop.fileVersion && prevObserved.fileVersion !== stop.fileVersion))
        )

        // A02: When `platform-stop.json` escalates in-place (e.g. `401/auth` -> `100715/risk`),
        // cancel ONLY the superseded category's timers and IMMEDIATELY schedule the new category!
        if (categoryChanged && prevObserved) {
          const superseded = prevObserved.category
          this.bumpIncidentEpoch(slotKey, superseded)
          this.cancelGraceTimersByPrefix(`grace:stop:${slotKey}:${superseded}`)
          this.cancelGraceTimersByPrefix(`grace:tool:${slotKey}:${superseded}`)
          this.resolveAlertsMatching(
            (a) =>
              a.platform === slot.platform &&
              (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slot.accountId &&
              (a.source === 'platform_stop' || a.source === 'tool_blocker') &&
              a.fingerprint.endsWith(`:${superseded}`)
          )
          this.cooldownMap.delete(`platform:${slotKey}:incident:${superseded}`)
          this.cooldownMap.delete(
            superseded === 'auth'
              ? `platform:${slotKey}:stop:session`
              : `platform:${slotKey}:stop:risk`
          )
        }

        // A02 & A07: When the same-category stop file is replaced in-place (either during grace window
        // or after an older alert A already escalated and another instance archived A then wrote B),
        // cancel the superseded grace timer AND record the known same-path superseded version chain
        // (`supersededEventIds` / `supersededStopHashes`) onto the new stop B so clearing B cleanly
        // resolves A -> B without leaking orphan alerts or touching other slots / independent tools!
        const sameCategoryReplaced = Boolean(contentChanged && !categoryChanged)
        const nextSupersededEventIds = new Set<string>(
          sameCategoryReplaced ? (prevObserved?.supersededEventIds ?? []) : []
        )
        const nextSupersededStopHashes = new Set<string>(
          sameCategoryReplaced ? (prevObserved?.supersededStopHashes ?? []) : []
        )
        if (sameCategoryReplaced && prevObserved) {
          if (prevObserved.eventId && prevObserved.eventId !== stop.eventId) {
            nextSupersededEventIds.add(prevObserved.eventId)
          }
          if (prevObserved.stopHash && prevObserved.stopHash !== (stop.stopHash ?? '')) {
            nextSupersededStopHashes.add(prevObserved.stopHash)
          }
          for (const active of this.activeAlerts.values()) {
            if (active.resolvedAt) continue
            if (
              active.platform === slot.platform &&
              (active.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slot.accountId &&
              active.source === 'platform_stop' &&
              active.fingerprint.endsWith(`:${stopCategory}`)
            ) {
              const activeMeta = this.alertStopMeta.get(active.alertId)
              if (activeMeta?.eventId && activeMeta.eventId !== stop.eventId) {
                nextSupersededEventIds.add(activeMeta.eventId)
              }
              if (activeMeta?.stopHash && activeMeta.stopHash !== (stop.stopHash ?? '')) {
                nextSupersededStopHashes.add(activeMeta.stopHash)
              }
            }
          }
        }
        const supersededEventIdsList = [...nextSupersededEventIds]
        const supersededStopHashesList = [...nextSupersededStopHashes]

        const unchangedSameStop = Boolean(
          wasStopPresent &&
            prevObserved &&
            !categoryChanged &&
            !contentChanged &&
            prevObserved.stopHash === (stop.stopHash ?? '')
        )
        const observedAtMs = unchangedSameStop ? prevObserved!.observedAtMs : nowMs
        const stopEventAtMs = unchangedSameStop
          ? prevObserved!.stopEventAtMs
          : (stop.parsedStopAtMs ?? observedAtMs)

        this.slotStopCategory.set(slotKey, stopCategory)
        this.observedStopState.set(slotKey, {
          present: true,
          category: stopCategory,
          eventId: stop.eventId,
          stopHash: stop.stopHash ?? '',
          fileVersion: stop.fileVersion ?? '',
          stopEventAtMs,
          observedAtMs,
          ...(supersededEventIdsList.length > 0
            ? { supersededEventIds: supersededEventIdsList }
            : {}),
          ...(supersededStopHashesList.length > 0
            ? { supersededStopHashes: supersededStopHashesList }
            : {})
        })
        this.recordObservedStopHistory(slotKey, {
          stopHash: stop.stopHash ?? '',
          category: stopCategory,
          stopEventAtMs,
          observedAtMs
        })

        if (sameCategoryReplaced) {
          const existingKey = `grace:stop:${slotKey}:${stopCategory}`
          const existingEntry = this.graceTimers.get(existingKey)
          if (existingEntry) {
            clearTimeout(existingEntry.timer)
            this.graceTimers.delete(existingKey)
            this.suppressedStaleGraceCount += 1
          }
        }

        const isMutedSlot = Boolean(
          this.platformMuteStore?.isMutedSync(slot.platform, slot.accountId, nowMs)
        )
        const isAlreadyAckedAcrossRestart = Boolean(
          this.blockerAckStore?.hasAckSync(
            slotKey,
            stopCategory,
            stop.stopHash,
            stop.parsedStopAtMs ? String(stop.parsedStopAtMs) : null
          )
        )
        if (isAlreadyAckedAcrossRestart && stop.stopHash) {
          this.lastEscalatedStopHashBySlotCategory.set(`${slotKey}:${stopCategory}`, stop.stopHash)
        }
        const shouldSchedule =
          (!wasStopPresent || categoryChanged || sameCategoryReplaced) &&
          !isMutedSlot &&
          !isAlreadyAckedAcrossRestart

        if (shouldSchedule) {
          const isFreshUnescalatedStop = Boolean(
            !wasStopPresent &&
              stop.stopHash &&
              this.lastEscalatedStopHashBySlotCategory.get(`${slotKey}:${stopCategory}`) !==
                stop.stopHash
          )
          if (
            categoryChanged ||
            contentChanged ||
            isFreshUnescalatedStop ||
            (prevObserved && stop.fileVersion !== prevObserved.fileVersion)
          ) {
            this.cooldownMap.delete(`platform:${slotKey}:incident:${stopCategory}`)
            this.cooldownMap.delete(
              stopCategory === 'auth'
                ? `platform:${slotKey}:stop:session`
                : `platform:${slotKey}:stop:risk`
            )
          }
          const fingerprint = `platform:${slotKey}:incident:${stopCategory}`
          const expectedStopHash = stop.stopHash
          this.scheduleGraceEscalation(
            `grace:stop:${slotKey}:${stopCategory}`,
            slot.platform,
            () => ({
              alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              fingerprint,
              source: 'platform_stop',
              severity: 'urgent',
              platform: slot.platform,
              accountSlotId: slot.accountId,
              accountLabel: slot.label || null,
              specialistHandle:
                this.resolveBotHandleForSlot?.(slot.platform, slot.accountId) ??
                (slot.platform === '51job' ? 'job51' : slot.platform),
              ticketId: null,
              errorCode: classified.code,
              title: `${platformLabel(slot.platform)}${classified.title}`,
              summary: `${platformLabel(slot.platform)}${slot.label ? `（${slot.label}）` : ''}已自动暂停 AI 操作（${classified.title}），待人工确认恢复。`,
              recommendedAction: classified.recommendedAction,
              targetView: slot.platform,
              occurredAt: new Date(nowMs).toISOString(),
              acknowledgedAt: null,
              resolvedAt: null,
              zpNotifiedAt: null,
              zpDeliveryMode: 'pending'
            }),
            {
              slotKey,
              category: stopCategory,
              stopEventId: stop.eventId,
              stopHash: expectedStopHash,
              stopEventAtMs,
              ...(supersededEventIdsList.length > 0
                ? { supersededEventIds: supersededEventIdsList }
                : {}),
              ...(supersededStopHashesList.length > 0
                ? { supersededStopHashes: supersededStopHashesList }
                : {}),
              stopVerifySync: () =>
                this.verifyStopFileSyncMatches(stopPath, stopCategory, expectedStopHash)
            }
          )
        }
      } else if (wasStopPresent && !stop.present) {
        // File vanished -> ONLY clear the category that was actually stored in platform-stop.json,
        // NEVER clearing an independent concurrent `risk` timer/alert when an `auth` stop disappears!
        const clearedCategory: 'auth' | 'risk' =
          prevObserved?.category ?? this.slotStopCategory.get(slotKey) ?? 'auth'
        this.slotStopCategory.delete(slotKey)
        this.observedStopState.delete(slotKey)
        this.markStopHistoryCleared(slotKey, nowMs)
        this.recordRecoveryWatermark(slotKey, [clearedCategory], nowMs)
        this.bumpIncidentEpoch(slotKey, clearedCategory)
        this.cancelGraceTimersByPrefix(`grace:stop:${slotKey}:${clearedCategory}`)
        this.cancelGraceTimersByPrefix(
          `grace:tool:${slotKey}:${clearedCategory}`,
          (entry) => !(entry.source === 'tool_or_cli' && entry.isIndependentToolBlocker)
        )
        this.resolveAlertsMatching((a) => {
          if (a.platform !== slot.platform) return false
          if ((a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) !== slot.accountId) return false
          if (!a.fingerprint.endsWith(`:${clearedCategory}`)) return false
          if (a.source === 'platform_stop') return true
          if (a.source === 'tool_blocker') {
            return Boolean(
              !a.errorCode || STOP_FILE_DERIVED_TOOL_BLOCKER_CODE_RE.test(a.errorCode)
            )
          }
          return false
        })
        this.cooldownMap.delete(`platform:${slotKey}:incident:${clearedCategory}`)
        this.cooldownMap.delete(
          clearedCategory === 'auth'
            ? `platform:${slotKey}:stop:session`
            : `platform:${slotKey}:stop:risk`
        )
      }

      // 2. Historical dead write locks (`pidAlive !== true`) are handled per-candidate and NEVER
      //    escalated as account-wide urgent blockers (only real platform risk/ban/captcha/auth stops escalate).
      const wasLockStuck = this.staleLockPresent.get(slotKey) ?? false
      if (wasLockStuck) {
        this.staleLockPresent.set(slotKey, false)
        this.bumpIncidentEpoch(slotKey, 'lock')
        const entry = this.graceTimers.get(`grace:lock:${slotKey}`)
        if (entry) {
          clearTimeout(entry.timer)
          this.graceTimers.delete(`grace:lock:${slotKey}`)
        }
        this.resolveAlertsMatching(
          (a) =>
            a.platform === slot.platform &&
            a.source === 'write_lock_stuck' &&
            (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slot.accountId
        )
        this.cooldownMap.delete(`platform:${slotKey}:write_lock`)
      }
    }
  }

  /**
   * Real-time hook for `tools/result` or thrown tool/CLI errors.
   * Uses a 3s grace window so if the specialist calls `bot_send_message(status: "blocked")`
   * immediately, it coalesces cleanly instead of double-notifying `@zp`.
   */
  observeToolOrCliBlocker(params: {
    sessionId?: string | null
    toolName?: string
    platform?: PlatformId | 'beisen' | 'zhiyu' | null
    accountSlotId?: string | null
    errorCode?: string | null
    errorMessage?: string | null
    isAutoMarkRead?: boolean
    lockDetails?: CliLockDetails | null
    errorMeta?: CliErrorMeta | null
    calibrationGateDetails?: {
      jobId?: string | null
      jobKey?: string | null
      jobTitle?: string | null
      promptRevision?: string | number | null
      action?: 'recommend' | 'search' | 'greet'
      conflictingJobKeys?: readonly string[]
    } | null
  }): void {
    if (this.disposed) return
    if (params.isAutoMarkRead === true) return
    if (params.errorMeta?.skipCandidate === true && params.errorMeta?.accountBlocked === false) {
      return
    }
    const upperParamCode = (params.errorCode ?? '').trim().toUpperCase()
    // Item #845: Structured calibration gate blockers are strictly routed by exact `errorCode` +
    // structured metadata (NEVER blind substring scanning on arbitrary errorMessage text!).
    if (
      upperParamCode &&
      CALIBRATION_GATE_BLOCKER_CODES.has(upperParamCode) &&
      params.platform &&
      isKnownPlatformId(params.platform) &&
      params.calibrationGateDetails
    ) {
      this.observeCalibrationGateBlocker({
        sessionId: params.sessionId,
        platform: params.platform,
        accountSlotId: params.accountSlotId,
        jobId: params.calibrationGateDetails.jobId,
        jobKey: params.calibrationGateDetails.jobKey,
        jobTitle: params.calibrationGateDetails.jobTitle,
        blockerCode: upperParamCode as CalibrationGateBlockerCode,
        promptRevision: params.calibrationGateDetails.promptRevision,
        action: params.calibrationGateDetails.action,
        actionCueZh: params.errorMessage,
        conflictingJobKeys: params.calibrationGateDetails.conflictingJobKeys
      })
      return
    }
    if (
      upperParamCode &&
      (CANDIDATE_PRIOR_ACTION_SKIP_CODES.has(upperParamCode) ||
        NON_BLOCKING_DOCTOR_WARNING_CODES.has(upperParamCode))
    ) {
      return
    }
    if (
      params.platform &&
      isKnownPlatformId(params.platform) &&
      this.configStore.isPlatformDisabledSync(params.platform)
    ) {
      return
    }
    if (
      params.lockDetails &&
      isIdempotentReadStateOperation(params.lockDetails.operation) &&
      params.lockDetails.pidAlive === false
    ) {
      return
    }
    if (isSelfHealingPacingLockReport(params.errorCode, params.errorMessage, params.lockDetails)) {
      return
    }
    if (params.sessionId) {
      if (this.isCommissionSession?.(params.sessionId)) return
      if (this.isDingTalkHmSession?.(params.sessionId)) return
    }
    const rawCode = (params.errorCode ?? '').trim()
    const rawMessage = (params.errorMessage ?? '').trim()
    if (rawCode && BENIGN_NON_BLOCKER_CODE_RE.test(rawCode)) return

    const combined = `${rawCode} ${rawMessage}`
    const matched = ACTIONABLE_TOOL_BLOCKER_RE.exec(combined)
    if (!matched) return

    const detectedCode = (rawCode || matched[0]).toUpperCase()
    if (BENIGN_NON_BLOCKER_CODE_RE.test(detectedCode)) return
    // Pure historical unresolved/unknown single-candidate write results NEVER trigger urgent
    // account-wide blocker escalations (only active live-PID contention or real platform risk/auth/quota).
    if (
      /WRITE_UNKNOWN|UNKNOWN_WRITE_STATE|EXTERNAL_ACTION_UNKNOWN|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_ACTION_UNRESOLVED/i.test(
        detectedCode
      ) ||
      (isWriteLockErrorCode(detectedCode, rawMessage) &&
        !isActiveLiveLockError(detectedCode, rawMessage, params.lockDetails))
    ) {
      return
    }

    const inferredPlatform: PlatformId | 'beisen' | 'zhiyu' | null =
      params.platform ??
      (/ZHIYU_/i.test(detectedCode)
        ? 'zhiyu'
        : /BEISEN_/i.test(detectedCode)
          ? 'beisen'
          : /BOSS_/i.test(detectedCode)
            ? 'boss'
            : /ZHILIAN_/i.test(detectedCode)
              ? 'zhilian'
              : /LIEPIN_/i.test(detectedCode)
                ? 'liepin'
                : /FIFTYONEJOB_|51JOB_/i.test(detectedCode)
                  ? '51job'
                  : null)

    const nowMs = this.now()
    if (inferredPlatform) {
      this.recentPlatformActivityAt.set(inferredPlatform, nowMs)
    }

    const resolvedSlotId =
      typeof params.accountSlotId === 'string' && params.accountSlotId.trim()
        ? params.accountSlotId.trim()
        : DEFAULT_ACCOUNT_SLOT_ID
    if (
      inferredPlatform &&
      isKnownPlatformId(inferredPlatform) &&
      this.platformMuteStore?.isMutedSync(inferredPlatform, resolvedSlotId, nowMs)
    ) {
      return
    }
    const slotKey = `${inferredPlatform ?? 'general'}:${resolvedSlotId}`
    const isDecisionNeeded = /DISAMBIGUATION/i.test(detectedCode)
    const isLockIssue =
      /(?:^|_)LOCK(?:$|_)|UNRESOLVED|EXTERNAL_ACTION_UNKNOWN|WRITE_UNKNOWN/i.test(detectedCode)
    const isQuotaIssue = /QUOTA|PAID_REQUIRED/i.test(detectedCode)
    // Risk ALWAYS takes priority over 401 / auth wording!
    // Distinguish explicit risk/security signals from generic stop-present codes (`PLATFORM_PAUSED` /
    // `PLATFORM_STOPPED`), which inherit `'auth'` ONLY when the on-disk stop file is confirmed `'auth'`
    // and no explicit risk keywords appear in code or message.
    const isGenericStopCode = /(?:^|_)PLATFORM_(?:PAUSED|STOPPED)$/i.test(detectedCode)
    const explicitRiskTextRe =
      /RISK|CAPTCHA|VERIFY|SLIDER|FORBIDDEN|403|429|HOLD|RATE_LIMIT|ABNORMAL|LIMIT|风控|验证|滑块|封禁/i
    // Strip generic parenthetical remediation guidance ("请在...官方页面完成安全验证或重新登录...")
    // before testing risk keywords so pure session-expiry errors (e.g. BOSS_SESSION_INVALID) are never
    // misclassified as platform risk/captcha stops!
    const combinedWithoutGenericRemediation = combined.replace(
      /[（(]请在[^）)]*官方页面完成安全验证或重新登录[^）)]*[）)]/g,
      ''
    )
    const isExplicitRiskIssue =
      /RISK|CAPTCHA|VERIFY|SLIDER|ACCOUNT_RISK_PAUSED|ACCOUNT_ON_HOLD|ACCOUNT_HOLD|RATE_LIMIT|403|429/i.test(
        detectedCode
      ) || explicitRiskTextRe.test(combinedWithoutGenericRemediation)
    const isAuthStopInherited =
      isGenericStopCode && !isExplicitRiskIssue && this.slotStopCategory.get(slotKey) === 'auth'
    const isAuthIssue =
      !isExplicitRiskIssue &&
      (isAuthStopInherited ||
        /LOGIN|AUTH|SESSION_EXPIRED|SESSION_INVALID|ZHIYU_AUTH/i.test(detectedCode) ||
        (/\b401\b/.test(combinedWithoutGenericRemediation) &&
          /session|登录|失效|会话过期/i.test(combinedWithoutGenericRemediation)))

    const codeGroup = isDecisionNeeded
      ? 'disambiguation'
      : isLockIssue
        ? 'lock'
        : isQuotaIssue
          ? 'quota'
          : isExplicitRiskIssue
            ? 'risk'
            : isAuthIssue
              ? 'auth'
              : 'risk'

    const fingerprint = `platform:${slotKey}:incident:${codeGroup}`
    const platName = platformLabel(inferredPlatform)
    const title = isDecisionNeeded
      ? `${platName}多账号需您指定`
      : isAuthIssue
        ? `${platName}登录/授权失效`
        : isLockIssue
          ? `${platName}存在未决写锁`
          : isQuotaIssue
            ? `${platName}额度或付费受限`
            : `${platName}触发风控/安全验证`

    const recommendedAction = isDecisionNeeded
      ? '请切回 @zp 指定要使用的目标招聘账号后继续。'
      : isAuthIssue
        ? `请前往左侧「${platName}」页重新扫码登录或授权，完成后告诉 @zp 继续。`
        : isLockIssue
          ? '如果确认不要重发，可直接回复 @zp「清掉」，由 @zp 按不重发离线归档清锁，切勿换号重发。'
          : isQuotaIssue
            ? `请切回 @zp 确认额度状态或调整推进策略。`
            : `请在「${platName}」官方页完成安全验证或核查状态，确认正常后直接在对话中告诉 @zp 核验恢复。`

    const lockTelemetrySuffix =
      isLockIssue && params.lockDetails && Object.keys(params.lockDetails).length > 0
        ? `（${formatLockTelemetrySummary(params.lockDetails)}）`
        : ''
    const baseSummary =
      rawMessage || `${platName}执行受阻（${title}），已停止等待人工处理。`
    const summaryText =
      lockTelemetrySuffix && !baseSummary.includes('requestId=')
        ? `${baseSummary}${lockTelemetrySuffix}`
        : baseSummary

    const ticketIdMatch = params.sessionId ? /^ticket-(t[a-z0-9]{8})$/.exec(params.sessionId) : null

    const isStopFileDerivedTool = STOP_FILE_DERIVED_TOOL_BLOCKER_CODE_RE.test(detectedCode)
    const isIndependentToolBlocker = !isStopFileDerivedTool
    const observedForSlot = this.observedStopState.get(slotKey)
    const boundStopMatchesCategory = Boolean(
      isStopFileDerivedTool &&
        observedForSlot?.present &&
        (codeGroup === 'auth' || codeGroup === 'risk') &&
        observedForSlot.category === codeGroup
    )
    // A07 (P1) + Item #720 R2-P1-5: Separate timer keys between file-derived stop prompts (`grace:tool:...`)
    // and independent tool/CLI blockers (`grace:tool-independent:...`), AND strictly scope per `ticketId`
    // so two tickets hitting the same category on the same slot NEVER collide on a shared timer or cooldown!
    const ticketId = ticketIdMatch?.[1] ?? null
    const ticketSeg = ticketId ? `:${ticketId}` : ''
    const toolGraceKey = isIndependentToolBlocker
      ? `grace:tool-independent:${slotKey}:${codeGroup}${ticketSeg}`
      : `grace:tool:${slotKey}:${codeGroup}${ticketSeg}`
    const toolCooldownKey =
      isIndependentToolBlocker && ticketId ? `${fingerprint}:ticket:${ticketId}` : undefined
    this.scheduleGraceEscalation(
      toolGraceKey,
      inferredPlatform,
      () => ({
        alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        fingerprint,
        source: 'tool_blocker',
        severity: isDecisionNeeded ? 'action_required' : 'urgent',
        platform: inferredPlatform,
        accountSlotId: resolvedSlotId,
        accountLabel: null,
        specialistHandle:
          (inferredPlatform && isKnownPlatformId(inferredPlatform)
            ? this.resolveBotHandleForSlot?.(inferredPlatform, resolvedSlotId)
            : null) ??
          (inferredPlatform === '51job'
            ? 'job51'
            : inferredPlatform && inferredPlatform !== 'zhiyu'
              ? inferredPlatform
              : null),
        ticketId,
        errorCode: detectedCode,
        title,
        summary: clipText(summaryText, 240),
        recommendedAction,
        targetView: platformToTargetView(inferredPlatform),
        occurredAt: new Date(nowMs).toISOString(),
        acknowledgedAt: null,
        resolvedAt: null,
        zpNotifiedAt: null,
        zpDeliveryMode: 'pending'
      }),
      {
        slotKey,
        category: codeGroup,
        epochCategory: isIndependentToolBlocker ? `tool:${codeGroup}` : codeGroup,
        cooldownKey: toolCooldownKey,
        source: 'tool_or_cli',
        ticketId,
        errorCode: detectedCode,
        isIndependentToolBlocker,
        ...(boundStopMatchesCategory && observedForSlot
          ? {
              stopEventId: observedForSlot.eventId,
              stopHash: observedForSlot.stopHash
            }
          : {})
      }
    )
  }

  /**
   * Item #845: Structured host-side escalation for pre-sourcing Calibration Studio gate blockers
   * (`JOB_PROMPT_DUPLICATE_CONFLICT` / `JOB_PROMPT_REQUIRED_BEFORE_SOURCING` / `JOB_PROMPT_INCOMPLETE_BLOCKED`).
   *
   * - Strictly driven by structured gate results (zero blind text substring scanning).
   * - Deduplicated deterministically by `(jobScope, blockerCode, promptRevision)` so repeated turns
   *   never spam `@zp`, while a changed prompt revision re-notifies once if still blocked.
   * - Strictly isolated from `@xs` (commission) and external `[DINGTALK_HM_SESSION]`.
   */
  observeCalibrationGateBlocker(params: CalibrationGateBlockerEventInput): boolean {
    if (this.disposed) return false
    if (!CALIBRATION_GATE_BLOCKER_CODES.has(params.blockerCode)) return false
    if (this.configStore.isPlatformDisabledSync(params.platform)) return false
    if (params.sessionId) {
      if (this.isCommissionSession?.(params.sessionId)) return false
      if (this.isDingTalkHmSession?.(params.sessionId)) return false
      const zpBot = this.resolveDispatcherBot()
      if (zpBot?.sessionId && params.sessionId === zpBot.sessionId) return false
    }

    const nowMs = this.now()
    const resolvedSlotId =
      typeof params.accountSlotId === 'string' && params.accountSlotId.trim()
        ? params.accountSlotId.trim()
        : DEFAULT_ACCOUNT_SLOT_ID
    if (this.platformMuteStore?.isMutedSync(params.platform, resolvedSlotId, nowMs)) {
      return false
    }

    const cleanJobId = typeof params.jobId === 'string' && params.jobId.trim() ? params.jobId.trim() : null
    const cleanJobKey = typeof params.jobKey === 'string' && params.jobKey.trim() ? params.jobKey.trim() : null
    const cleanJobTitle =
      typeof params.jobTitle === 'string' && params.jobTitle.trim() ? params.jobTitle.trim() : null
    const normalizedJobIdentifier =
      cleanJobId ??
      cleanJobKey ??
      (cleanJobTitle ? cleanJobTitle.replace(/\s+/g, ' ').toLowerCase() : 'unknown')
    const jobScope = `${params.platform}:${resolvedSlotId}:${normalizedJobIdentifier}`
    const promptRevision =
      params.promptRevision !== undefined &&
      params.promptRevision !== null &&
      String(params.promptRevision).trim()
        ? String(params.promptRevision).trim()
        : 'rev0'

    const dedupKey = `cal_gate::${jobScope}::${params.blockerCode}::${promptRevision}`
    if (this.seenCalibrationGateBlockers.has(dedupKey)) {
      return false
    }
    this.seenCalibrationGateBlockers.set(dedupKey, nowMs)
    if (this.seenCalibrationGateBlockers.size > 500) {
      const oldest = this.seenCalibrationGateBlockers.keys().next().value
      if (oldest) this.seenCalibrationGateBlockers.delete(oldest)
    }

    const platName = platformLabel(params.platform)
    const jobDisplay = cleanJobTitle || cleanJobId || '目标岗位'
    const ticketIdMatch = params.sessionId ? /^ticket-(t[a-z0-9]{8})$/.exec(params.sessionId) : null
    const ticketId = ticketIdMatch?.[1] ?? null

    let title: string
    let summary: string
    let recommendedAction: string
    if (params.blockerCode === 'JOB_PROMPT_DUPLICATE_CONFLICT') {
      const countLabel =
        params.conflictingJobKeys && params.conflictingJobKeys.length >= 2
          ? `${params.conflictingJobKeys.length} 份`
          : '多份'
      title = `${platName}「${jobDisplay}」校准台重名画像冲突`
      summary = `${platName}「${jobDisplay}」在校准台存在 ${countLabel}内容冲突的重名完整画像，主动寻源与打招呼已被门禁暂停（收件箱不受影响）。`
      recommendedAction = '请通知 HR 在校准台合并保留唯一标准（或发最终口径由 @zp 整理入台），完成后即可恢复该岗寻源。'
    } else if (params.blockerCode === 'JOB_PROMPT_INCOMPLETE_BLOCKED') {
      title = `${platName}「${jobDisplay}」校准台画像残缺`
      summary = clipText(
        params.actionCueZh?.trim() ||
          `${platName}「${jobDisplay}」的校准台画像字数不足或缺少核心要求/排除红线，主动寻源与打招呼已被门禁暂停。`,
        220
      )
      recommendedAction = '请通知 HR 在校准台点「AI 润色」补齐核心门槛与排除项（或由 @zp 拉取在招 JD 补全初稿），保存后即可恢复寻源。'
    } else {
      title = `${platName}「${jobDisplay}」缺少校准台岗位标准`
      summary = `${platName}「${jobDisplay}」尚未在校准台配置筛选画像与排除红线，主动寻源与打招呼已被门禁暂停（收件箱不受影响）。`
      recommendedAction = '请通知 HR 在校准台点「AI 起草」或由 @zp 拉取该岗在招 JD 生成初稿确认后即可恢复寻源。'
    }

    const alert: BlockerAlertItem = {
      alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      fingerprint: dedupKey,
      source: 'calibration_gate_blocked',
      severity: 'action_required',
      platform: params.platform,
      accountSlotId: resolvedSlotId,
      accountLabel: null,
      specialistHandle:
        this.resolveBotHandleForSlot?.(params.platform, resolvedSlotId) ??
        (params.platform === '51job' ? 'job51' : params.platform),
      ticketId,
      errorCode: params.blockerCode,
      title,
      summary,
      recommendedAction,
      targetView: 'calibration',
      occurredAt: new Date(nowMs).toISOString(),
      acknowledgedAt: null,
      resolvedAt: null,
      zpNotifiedAt: null,
      zpDeliveryMode: 'pending'
    }

    void this.escalateAlert(alert, {
      healthyNativeRoute: false,
      cooldownKey: dedupKey
    })
    return true
  }

  /**
   * Resolves active calibration-gate blocker alerts (e.g. after HR updates or deletes a conflicting prompt).
   */
  resolveCalibrationGateBlockers(
    predicate?: (alert: BlockerAlertItem) => boolean
  ): void {
    this.resolveAlertsMatching(
      (a) => a.source === 'calibration_gate_blocked' && (!predicate || predicate(a))
    )
  }

  /**
   * Real-time hook for `agent/error` events.
   * - On recruiting specialist ticket sessions:
   *   - Permanent errors (ENOTFOUND, 401, billing, etc.) escalate immediately (≤3s).
   *   - Transient errors escalate early on the 2nd failure (~45s) instead of waiting 105s.
   * - On `@zp`'s own active main session:
   *   - Immediately falls back any pending healthy-route watches to `ui_fallback_only` so HR still sees the banner!
   */
  observeAgentError(sessionId: string | null, error: unknown): void {
    if (this.disposed || !sessionId) return
    if (this.isCommissionSession?.(sessionId) || this.isDingTalkHmSession?.(sessionId)) return
    if (isEmptyResponseError(error)) return
    if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError') {
      return
    }

    const zpBot = this.resolveDispatcherBot()
    if (zpBot?.sessionId && sessionId === zpBot.sessionId) {
      // @zp itself encountered an LLM/network error while a blocker watch was pending -> UI fallback immediately
      for (const [alertId, watch] of this.healthyWatches.entries()) {
        if (watch.zpSessionId !== sessionId) continue
        clearTimeout(watch.timer)
        this.healthyWatches.delete(alertId)
        const alert = this.activeAlerts.get(alertId)
        if (alert && !alert.resolvedAt) {
          alert.zpDeliveryMode = 'ui_fallback_only'
          this.upsertActiveAlert(alert)
        }
      }
      return
    }

    const ticketMatch = /^ticket-(t[a-z0-9]{8})$/.exec(sessionId)
    if (!ticketMatch) return
    const ticketId = ticketMatch[1]

    const errText =
      typeof error === 'string'
        ? error
        : error && typeof error === 'object'
          ? String(
              (error as { failure?: { message?: unknown }; message?: unknown; code?: unknown })
                .failure?.message ??
                (error as { message?: unknown }).message ??
                (error as { code?: unknown }).code ??
                '模型或网络调用失败'
            )
          : '模型或网络调用失败'

    const transient = isTransientBlockerError(error)
    if (transient) {
      const nextCount = (this.ticketTransientErrorCount.get(ticketId) ?? 0) + 1
      this.ticketTransientErrorCount.set(ticketId, nextCount)
      // Allow 1st transient retry (15s) to self-heal; alert early on 2nd failure (~45s)
      if (nextCount < 2) return
      const eventKey = `ticket:${ticketId}:retry2`
      if (this.seenTicketEventKeys.has(eventKey)) return
      this.seenTicketEventKeys.add(eventKey)
      const alert: BlockerAlertItem = {
        alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        fingerprint: eventKey,
        source: 'ticket_retry_warning',
        severity: 'urgent',
        platform: null,
        accountSlotId: null,
        accountLabel: null,
        specialistHandle: null,
        ticketId,
        errorCode: 'TRANSIENT_RETRY_FAILED_TWICE',
        title: '专员网络连续重试失败',
        summary: clipText(`子专员执行期间连续 2 次网络/模型调用失败（约 45 秒）：${errText}`, 240),
        recommendedAction: '系统正在做最后一次重试，请切回 @zp 关注或稍后确认网络。',
        targetView: null,
        occurredAt: new Date(this.now()).toISOString(),
        acknowledgedAt: null,
        resolvedAt: null,
        zpNotifiedAt: null,
        zpDeliveryMode: 'pending'
      }
      void this.escalateAlert(alert, { healthyNativeRoute: false })
      return
    }

    // Permanent / non-transient error -> escalate immediately without waiting
    const eventKey = `ticket:${ticketId}:agent_error:${shortHash(errText)}`
    if (this.seenTicketEventKeys.has(eventKey)) return
    this.seenTicketEventKeys.add(eventKey)
    const alert: BlockerAlertItem = {
      alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      fingerprint: eventKey,
      source: 'ticket_failed',
      severity: 'urgent',
      platform: null,
      accountSlotId: null,
      accountLabel: null,
      specialistHandle: null,
      ticketId,
      errorCode: 'SPECIALIST_AGENT_ERROR',
      title: '专员任务发生异常中断',
      summary: clipText(`子专员执行发生异常已中断：${errText}`, 240),
      recommendedAction: '请切回 @zp 查看详情，网络或通道恢复后可一键续跑。',
      targetView: null,
      occurredAt: new Date(this.now()).toISOString(),
      acknowledgedAt: null,
      resolvedAt: null,
      zpNotifiedAt: null,
      zpDeliveryMode: 'pending'
    }
    void this.escalateAlert(alert, { healthyNativeRoute: false })
  }

  /**
   * Real-time hook for `session/event` payloads.
   * 1. On `@zp` active main session: detects whether `@zp` properly replied to a healthy-route
   *    blocker or swallowed it with `NO_REPLY` (immediately firing max-1 fallback wakeup).
   * 2. On specialist ticket sessions: detects plain-text blocker leaks when the specialist ends
   *    its turn without calling `bot_send_message`.
   */
  observeSessionEvent(sessionId: string | null, event: Record<string, unknown> | null): void {
    if (this.disposed || !sessionId || !event) return
    if (this.isCommissionSession?.(sessionId) || this.isDingTalkHmSession?.(sessionId)) return

    const eventType = typeof event.type === 'string' ? event.type : ''
    const data =
      event.data && typeof event.data === 'object'
        ? (event.data as Record<string, unknown>)
        : null

    // Anti-loop: ignore our own injected wake-up `user/message` events & Beisen AI phone readback notices
    if (eventType === 'user/message') {
      const msgId = typeof data?.id === 'string' ? data.id : ''
      if (
        msgId.startsWith(BLOCKER_MESSAGE_ID_PREFIX) ||
        msgId.startsWith(BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX) ||
        this.selfInjectedMessageIds.has(msgId)
      ) {
        return
      }
      const text = extractTextFromMessageContent(data?.content)
      if (
        text.includes(BLOCKER_ESCALATION_MARKER) ||
        text.includes(BEISEN_PHONE_READBACK_NOTIFY_MARKER)
      ) {
        return
      }
    }

    const zpBot = this.resolveDispatcherBot()
    if (zpBot?.sessionId && sessionId === zpBot.sessionId) {
      if (eventType === 'user/message') {
        const msgObj =
          data?.message && typeof data.message === 'object'
            ? (data.message as Record<string, unknown>)
            : null
        const msgId =
          (typeof data?.id === 'string' && data.id) ||
          (typeof msgObj?.id === 'string' && msgObj.id) ||
          ''
        const nativeReportMatch = /^bots:report:(t[a-z0-9]{8}):\d+:(\d+)$/.exec(msgId)
        if (nativeReportMatch?.[1] && nativeReportMatch?.[2]) {
          const nativeTicketId = nativeReportMatch[1]
          const nativeReportAtMs = Number(nativeReportMatch[2])
          const nowMs = this.now()
          this.nativeTicketReportsReceivedByZp.set(`${nativeTicketId}:${nativeReportAtMs}`, {
            sessionId,
            ticketId: nativeTicketId,
            reportAtMs: nativeReportAtMs,
            receivedAtMs: nowMs,
            repliedVisibly: false
          })
          if (this.nativeTicketReportsReceivedByZp.size > 200) {
            const oldestKey = this.nativeTicketReportsReceivedByZp.keys().next().value
            if (oldestKey) this.nativeTicketReportsReceivedByZp.delete(oldestKey)
          }
          // Cancel any in-flight tool_blocker grace timer for this ticket's bound slot so it won't double-push
          const matchedTicketBot = (() => {
            try {
              const raw = fsSync.readFileSync(this.getTicketsFilePath(), 'utf8')
              const parsedTickets = parseRawTickets(JSON.parse(raw) as unknown)
              const tRec = parsedTickets.find((x) => x.id === nativeTicketId)
              return tRec ? this.resolveBotById(tRec.botId) : null
            } catch {
              return null
            }
          })()
          const matchedBinding = this.resolveSpecialistBinding(matchedTicketBot)
          if (matchedBinding.platform) {
            const slotKey = `${matchedBinding.platform}:${matchedBinding.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID}`
            const reportText = extractTextFromMessageContent(data?.content ?? msgObj?.content)
            const nativeReportCategory = this.classifyBlockerCategoryFromText(reportText)
            const nativeStopHash = this.resolveStopHashForReportAt(
              slotKey,
              nativeReportCategory,
              nativeReportAtMs
            )
            this.recordSpecialistReportForSlot(slotKey, {
              atMs: nowMs,
              reportAtMs: nativeReportAtMs,
              ticketId: nativeTicketId,
              category: nativeReportCategory,
              stopHash: nativeStopHash
            })
            this.cancelMatchingToolGraceTimers(
              slotKey,
              nativeTicketId,
              nativeReportCategory,
              nativeReportAtMs
            )
          }
        }
        return
      }
      if (eventType === 'assistant/message') {
        const msgObj =
          data?.message && typeof data.message === 'object'
            ? (data.message as Record<string, unknown>)
            : null
        const content = msgObj?.content
        const toolCalls = extractToolCallNamesFromContent(content)
        const text = extractTextFromMessageContent(content)
        if (toolCalls.length === 0 && text) {
          if (isNoReplyText(text)) {
            // @zp swallowed a healthy-route blocker with NO_REPLY -> immediate single retry!
            for (const [alertId, watch] of [...this.healthyWatches.entries()]) {
              if (watch.zpSessionId !== sessionId) continue
              void this.handleHealthyWatchTimeout(alertId)
            }
          } else {
            // @zp emitted a genuine visible reply to the user in main chat!
            for (const receipt of this.nativeTicketReportsReceivedByZp.values()) {
              if (receipt.sessionId === sessionId && !receipt.repliedVisibly) {
                receipt.repliedVisibly = true
              }
            }
            for (const [alertId, watch] of [...this.healthyWatches.entries()]) {
              if (watch.zpSessionId !== sessionId) continue
              clearTimeout(watch.timer)
              this.healthyWatches.delete(alertId)
              const alert = this.activeAlerts.get(alertId)
              if (alert && !alert.resolvedAt) {
                alert.zpDeliveryMode = 'native_healthy'
                alert.zpNotifiedAt = new Date(this.now()).toISOString()
              }
            }
          }
        }
      }
      return
    }

    // Track specialist ticket session turns for silent plain-text blocker leaks
    const ticketMatch = /^ticket-(t[a-z0-9]{8})$/.exec(sessionId)
    if (!ticketMatch) return
    const ticketId = ticketMatch[1]

    if (eventType === 'turn/start' || eventType === 'user/message') {
      this.ticketTurnTrackers.set(ticketId, {
        calledBotSendMessage: false,
        lastAssistantText: ''
      })
      return
    }

    if (eventType === 'assistant/message') {
      const tracker = this.ticketTurnTrackers.get(ticketId) ?? {
        calledBotSendMessage: false,
        lastAssistantText: ''
      }
      const msgObj =
        data?.message && typeof data.message === 'object'
          ? (data.message as Record<string, unknown>)
          : null
      const content = msgObj?.content
      const toolCalls = extractToolCallNamesFromContent(content)
      if (toolCalls.includes('bot_send_message')) {
        tracker.calledBotSendMessage = true
      }
      const text = extractTextFromMessageContent(content)
      if (text && !isNoReplyText(text)) {
        tracker.lastAssistantText = text
      }
      this.ticketTurnTrackers.set(ticketId, tracker)
      return
    }

    if (eventType === 'turn/end') {
      const tracker = this.ticketTurnTrackers.get(ticketId)
      this.ticketTurnTrackers.delete(ticketId)
      const reasonKind =
        data?.reason && typeof data.reason === 'object'
          ? String((data.reason as Record<string, unknown>).kind ?? '')
          : ''
      if (
        reasonKind === 'completed' &&
        tracker &&
        !tracker.calledBotSendMessage &&
        tracker.lastAssistantText &&
        SILENT_TEXT_BLOCKER_RE.test(tracker.lastAssistantText)
      ) {
        const fingerprint = `ticket:${ticketId}:silent_text:${shortHash(tracker.lastAssistantText.slice(0, 120))}`
        if (this.seenTicketEventKeys.has(fingerprint)) return
        this.seenTicketEventKeys.add(fingerprint)
        const alert: BlockerAlertItem = {
          alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          fingerprint,
          source: 'ticket_silent_text',
          severity: 'urgent',
          platform: null,
          accountSlotId: null,
          accountLabel: null,
          specialistHandle: null,
          ticketId,
          errorCode: 'SPECIALIST_SILENT_TEXT_BLOCKER',
          title: '专员疑似遇阻未正式回报',
          summary: clipText(tracker.lastAssistantText, 240),
          recommendedAction: '请切回 @zp 查看卡点并决定下一步处理。',
          targetView: null,
          occurredAt: new Date(this.now()).toISOString(),
          acknowledgedAt: null,
          resolvedAt: null,
          zpNotifiedAt: null,
          zpDeliveryMode: 'pending'
        }
        void this.escalateAlert(alert, {
          healthyNativeRoute: false,
          extraNote: '该专员在工单会话输出了卡点说明但遗漏调用 bot_send_message，已由系统兜底转达。'
        })
      }
    }
  }

  /**
   * Host-triggered auto-push failure escalation (Item #230, zero-silence):
   * immediately notifies `@zp` active main session + broadcasts `blocker_alert` SSE
   * (0s grace window, 5-min grouped cooldown, strict `@xs` / `[DINGTALK_HM_SESSION]` isolation).
   */
  reportAutoPushFailure(params: {
    sessionId?: string | null
    platform: PlatformId
    accountSlotId?: string | null
    accountLabel?: string | null
    candidateUid: string
    candidateName: string
    jobKey?: string | null
    jobTitle?: string | null
    targetJobTitle?: string | null
    errorCode?: string | null
    errorMessage?: string | null
    isUnknownLocked?: boolean
  }): void {
    if (this.disposed) return
    if (params.sessionId) {
      if (this.isCommissionSession?.(params.sessionId)) return
      if (this.isDingTalkHmSession?.(params.sessionId)) return
    }

    const code = (params.errorCode ?? '').trim().toUpperCase() || 'ZHIYU_AUTO_PUSH_FAILED'
    const isAuthError = code === 'ZHIYU_AUTH_REQUIRED'
    const isUnknown = Boolean(
      params.isUnknownLocked || code === 'ZHIYU_WRITE_UNKNOWN' || code === 'PUSH_LOCKED_UNKNOWN'
    )
    const jobLabel = (params.targetJobTitle || params.jobTitle || '定稿岗位').trim()
    const candLabel = (params.candidateName || params.candidateUid).trim()
    const platName = platformLabel(params.platform)
    const rawDetail = (params.errorMessage ?? '').trim()

    const fingerprint = isAuthError
      ? 'zhiyu:auto_push:auth'
      : isUnknown
        ? `zhiyu:auto_push:unknown:${shortHash(`${params.platform}:${params.candidateUid}`)}`
        : `zhiyu:auto_push:upstream:${shortHash(`${params.jobKey ?? jobLabel}:${code}`)}`

    const title = isAuthError
      ? '知遇未授权 · 自动推知遇暂停'
      : isUnknown
        ? `自动推知遇结果未知 · 需对账（${candLabel}）`
        : `自动推知遇失败（${candLabel}）`

    const summary = isAuthError
      ? `定稿岗位「${jobLabel}」收到 ${platName} 候选人「${candLabel}」的已核验附件原件，但知遇 OneID 未授权导致自动发起筛选失败；附件原件已安全保留在校准台。`
      : isUnknown
        ? `定稿岗位「${jobLabel}」自动推送「${candLabel}」至知遇时返回未知态（退出码 4），已锁定原请求防止重复提交；附件原件已安全留在校准台。`
        : clipText(
            `定稿岗位「${jobLabel}」收到「${candLabel}」的已核验附件原件后自动推知遇失败${rawDetail ? `（${rawDetail}）` : ''}；附件原件已安全保留在校准台。`,
            240
          )

    const recommendedAction = isAuthError
      ? '请前往左侧「知遇」页完成一次 OneID 设备码授权，随后在校准台点击「自动推失败 · 一键重试」即可补推。'
      : isUnknown
        ? '请前往「校准台」对该候选人点击「状态未知 · 只读对账」核实知遇批次，严禁换单重发。'
        : '附件原件已安全留痕，请前往「校准台」点击「自动推失败 · 一键重试」手动补推。'

    const alert: BlockerAlertItem = {
      alertId: `blk_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      fingerprint,
      source: 'auto_push_failed',
      severity: isAuthError || isUnknown ? 'urgent' : 'action_required',
      platform: 'zhiyu',
      accountSlotId: params.accountSlotId ?? null,
      accountLabel: params.accountLabel ?? null,
      specialistHandle: null,
      ticketId: null,
      errorCode: code,
      title,
      summary,
      recommendedAction,
      targetView: isAuthError ? 'zhiyu' : 'calibration',
      occurredAt: new Date(this.now()).toISOString(),
      acknowledgedAt: null,
      resolvedAt: null,
      zpNotifiedAt: null,
      zpDeliveryMode: 'pending'
    }
    void this.escalateAlert(alert, { healthyNativeRoute: false })
  }

  /**
   * Resolves active Zhiyu auto-push failure banners & clears cooldown once Zhiyu auth/push recovers.
   */
  markZhiyuAutoPushRecovered(): void {
    this.resolveAlertsMatching(
      (a) => a.source === 'auto_push_failed' && a.errorCode !== 'PUSH_LOCKED_UNKNOWN' && a.errorCode !== 'ZHIYU_WRITE_UNKNOWN'
    )
    this.cooldownMap.delete('zhiyu:auto_push:auth')
    for (const key of [...this.cooldownMap.keys()]) {
      if (key.startsWith('zhiyu:auto_push:upstream:')) {
        this.cooldownMap.delete(key)
      }
    }
  }

  /**
   * Resolves any active blocker alerts bound to a specific ticket ID (e.g. after `@zp` stops/closes stale blocked tickets).
   */
  resolveAlertsByTicketId(ticketId: string): number {
    const cleanId = ticketId.trim()
    if (!cleanId) return 0
    let before = 0
    for (const item of this.activeAlerts.values()) {
      if (!item.resolvedAt && item.ticketId === cleanId) before += 1
    }
    if (before === 0) return 0
    this.resolveAlertsMatching((a) => a.ticketId === cleanId)
    return before
  }

  /**
   * Notifies the watcher that a platform stop or lock was cleared by HR or self-healed on relogin.
   *
   * P0-02 strict isolation & idempotency contract:
   * - `scope === 'session_stop'`: ONLY bumps `auth` epoch and revokes `grace:stop:<slot>:auth` +
   *   `grace:tool:<slot>:auth` + active `:auth` alerts; NEVER touches `risk` or `lock` epochs/timers/alerts!
   * - `scope === 'lock_only'`: ONLY clears `lock` epoch/timers/alerts; NEVER touches `auth` or `risk`!
   * - `scope === 'stop_only' | 'manual_clear'`: clears `auth` and `risk` stops/tool-blockers; NEVER clears `lock`!
   * - When `incidentId` is supplied, duplicate recovery notifications (e.g., coordinator + HTTP double callback)
   *   are strictly idempotent no-ops so events arriving between callbacks are NEVER wiped.
   */
  private inspectSlotLiveStopSync(
    platform: PlatformId,
    slotId: string
  ): { present: boolean; readError?: boolean; eventId: string | null; stopHash: string | null } {
    const slots = this.listMonitoredSlotDirs().filter(
      (s) => s.platform === platform && s.accountId === slotId
    )
    for (const slot of slots) {
      const candidates = [path.join(slot.dir, 'platform-stop.json')]
      try {
        for (const name of fsSync.readdirSync(slot.dir)) {
          if (name.startsWith('platform-stop.claiming.') && name.endsWith('.json')) {
            candidates.push(path.join(slot.dir, name))
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          return { present: true, readError: true, eventId: null, stopHash: null }
        }
      }
      for (const filePath of candidates) {
        try {
          const rawBuf = fsSync.readFileSync(filePath)
          const stopHash = createHash('sha256').update(rawBuf).digest('hex')
          let eventId: string | null = null
          try {
            const parsed = JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>
            if (typeof parsed?.eventId === 'string' && parsed.eventId.trim()) {
              eventId = parsed.eventId.trim()
            }
          } catch {
            // Unparseable stop file is still an active stop!
          }
          return { present: true, eventId, stopHash }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            return { present: true, readError: true, eventId: null, stopHash: null }
          }
        }
      }
    }
    return { present: false, eventId: null, stopHash: null }
  }

  markPlatformRecovered(
    platform: PlatformId,
    accountSlotId?: string | null,
    options: {
      scope?: 'session_stop' | 'stop_only' | 'lock_only' | 'manual_clear' | 'all'
      incidentId?: string | null
      authEpoch?: number | null
      /** A07: Exact event ID(s) / stop hash(es) cleared by this clear-stop call; newer events are NEVER wiped. */
      clearedEventId?: string | null
      clearedStopHash?: string | null
      clearedEventIds?: readonly string[]
      clearedStopHashes?: readonly string[]
    } = {}
  ): void {
    const slotId =
      typeof accountSlotId === 'string' && accountSlotId.trim()
        ? accountSlotId.trim()
        : DEFAULT_ACCOUNT_SLOT_ID
    const slotKey = `${platform}:${slotId}`
    const scope = options.scope ?? 'all'

    if (typeof options.incidentId === 'string' && options.incidentId.trim()) {
      const dedupKey = `${slotKey}:${scope}:${options.incidentId.trim()}`
      if (this.handledRecoveryIncidentIds.has(dedupKey)) {
        return
      }
      this.handledRecoveryIncidentIds.set(dedupKey, this.now())
      if (this.handledRecoveryIncidentIds.size > 500) {
        const oldest = this.handledRecoveryIncidentIds.keys().next().value
        if (oldest) this.handledRecoveryIncidentIds.delete(oldest)
      }
    }

    const cancelTimer = (keyPrefix: string, maxEpoch?: number | null) => {
      this.cancelGraceTimersByPrefix(keyPrefix, (entry) => {
        if (typeof maxEpoch === 'number' && entry.capturedEpoch > maxEpoch) return false
        return true
      })
    }

    if (scope === 'session_stop') {
      const recoveryNowMs = this.now()
      const currentCategory =
        this.observedStopState.get(slotKey)?.category ?? this.slotStopCategory.get(slotKey)
      if (currentCategory !== 'risk') {
        this.platformStopPresent.set(slotKey, false)
        this.slotStopCategory.delete(slotKey)
        this.observedStopState.delete(slotKey)
        this.markStopHistoryCleared(slotKey, recoveryNowMs)
      }
      this.recordRecoveryWatermark(slotKey, ['auth'], recoveryNowMs)
      const targetAuthEpoch =
        typeof options.authEpoch === 'number' ? options.authEpoch : this.getIncidentEpoch(slotKey, 'auth')
      if (this.getIncidentEpoch(slotKey, 'auth') <= targetAuthEpoch) {
        this.bumpIncidentEpoch(slotKey, 'auth')
      }
      cancelTimer(`grace:stop:${slotKey}:auth`, options.authEpoch)
      cancelTimer(`grace:tool:${slotKey}:auth`, options.authEpoch)
      this.resolveAlertsMatching(
        (a) =>
          a.platform === platform &&
          (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slotId &&
          (a.source === 'platform_stop' || a.source === 'tool_blocker') &&
          a.fingerprint.endsWith(':auth')
      )
      this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:auth`)
      this.cooldownMap.delete(`platform:${slotKey}:stop:session`)
      this.lastEscalatedBySlotCategory.delete(`${slotKey}::auth`)
      void this.blockerAckStore?.clearForSlot(slotKey, 'auth').catch(() => undefined)
      return
    }

    if (scope === 'lock_only') {
      const recoveryNowMs = this.now()
      this.staleLockPresent.set(slotKey, false)
      this.recordRecoveryWatermark(slotKey, ['lock'], recoveryNowMs)
      this.bumpIncidentEpoch(slotKey, 'lock')
      this.bumpIncidentEpoch(slotKey, 'tool:lock')
      cancelTimer(`grace:lock:${slotKey}`)
      cancelTimer(`grace:tool:${slotKey}:lock`)
      cancelTimer(`grace:tool-independent:${slotKey}:lock`)
      this.resolveAlertsMatching(
        (a) =>
          a.platform === platform &&
          (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slotId &&
          (a.source === 'write_lock_stuck' ||
            (a.source === 'tool_blocker' && a.fingerprint.endsWith(':lock')))
      )
      this.cooldownMap.delete(`platform:${slotKey}:write_lock`)
      this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:lock`)
      return
    }

    if (scope === 'stop_only' || scope === 'manual_clear') {
      const clearedIdSet = new Set<string>()
      const clearedHashSet = new Set<string>()
      if (typeof options.clearedEventId === 'string' && options.clearedEventId.trim()) {
        clearedIdSet.add(options.clearedEventId.trim())
      }
      if (Array.isArray(options.clearedEventIds)) {
        for (const id of options.clearedEventIds) {
          if (typeof id === 'string' && id.trim()) clearedIdSet.add(id.trim())
        }
      }
      if (typeof options.clearedStopHash === 'string' && options.clearedStopHash.trim()) {
        clearedHashSet.add(options.clearedStopHash.trim())
      }
      if (Array.isArray(options.clearedStopHashes)) {
        for (const h of options.clearedStopHashes) {
          if (typeof h === 'string' && h.trim()) clearedHashSet.add(h.trim())
        }
      }
      const hasClearedVersionScope = clearedIdSet.size > 0 || clearedHashSet.size > 0
      const versionMatchesCleared = (
        evId?: string | null,
        hash?: string | null
      ): boolean => {
        if (!hasClearedVersionScope) return true
        if (evId && clearedIdSet.has(evId)) return true
        if (hash && clearedHashSet.has(hash)) return true
        return false
      }

      // A07: Check live on-disk stop file AND observed stop state BEFORE clearing alerts/timers!
      // If a newer/unmatched stop event is present on disk or in watcher state, preserve it completely!
      const liveDiskStop = this.inspectSlotLiveStopSync(platform, slotId)
      const currentObserved = this.observedStopState.get(slotKey)

      // A07 (P1): When clearing a replacement stop event B that matches `currentObserved`,
      // a pending `grace:stop` timer, or an active `platform_stop` alert on this slot,
      // expand the cleared version set with B's recorded same-path superseded chain (A -> B)
      // so already-escalated superseded alert A is resolved cleanly while preserving other slots,
      // independent tool alerts, and any later/unmatched event C!
      const clearedCategories = new Set<'auth' | 'risk'>()
      if (hasClearedVersionScope) {
        if (
          currentObserved?.present &&
          versionMatchesCleared(currentObserved.eventId, currentObserved.stopHash)
        ) {
          clearedCategories.add(currentObserved.category)
          for (const oldId of currentObserved.supersededEventIds ?? []) {
            if (oldId) clearedIdSet.add(oldId)
          }
          for (const oldHash of currentObserved.supersededStopHashes ?? []) {
            if (oldHash) clearedHashSet.add(oldHash)
          }
        }
        for (const key of [`grace:stop:${slotKey}:auth`, `grace:stop:${slotKey}:risk`]) {
          const entry = this.graceTimers.get(key)
          if (entry && versionMatchesCleared(entry.stopEventId, entry.stopHash)) {
            if (entry.category === 'auth' || entry.category === 'risk') {
              clearedCategories.add(entry.category)
            }
            for (const oldId of entry.supersededEventIds ?? []) {
              if (oldId) clearedIdSet.add(oldId)
            }
            for (const oldHash of entry.supersededStopHashes ?? []) {
              if (oldHash) clearedHashSet.add(oldHash)
            }
          }
        }
        for (const active of this.activeAlerts.values()) {
          if (active.resolvedAt) continue
          if (
            active.platform === platform &&
            (active.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slotId &&
            active.source === 'platform_stop'
          ) {
            const meta = this.alertStopMeta.get(active.alertId)
            if (meta && versionMatchesCleared(meta.eventId, meta.stopHash)) {
              clearedCategories.add(meta.category)
              for (const oldId of meta.supersededEventIds ?? []) {
                if (oldId) clearedIdSet.add(oldId)
              }
              for (const oldHash of meta.supersededStopHashes ?? []) {
                if (oldHash) clearedHashSet.add(oldHash)
              }
            }
          }
        }
      }

      const hasLiveUnmatchedDiskStop =
        liveDiskStop.present &&
        (liveDiskStop.readError === true ||
          !hasClearedVersionScope ||
          !versionMatchesCleared(liveDiskStop.eventId, liveDiskStop.stopHash))
      const hasUnmatchedObservedStop = Boolean(
        hasClearedVersionScope &&
          currentObserved?.present &&
          !versionMatchesCleared(currentObserved.eventId, currentObserved.stopHash)
      )
      const preserveNewerStopState = hasLiveUnmatchedDiskStop || hasUnmatchedObservedStop

      const cancelTimerIfCleared = (keyPrefix: string) => {
        this.cancelGraceTimersByPrefix(keyPrefix, (entry) => {
          // A07 (P1): Independent tool/CLI blockers (e.g. CAPTCHA_REQUIRED) have an isolated
          // `tool:${category}` epoch and MUST NEVER be cancelled by clearing a platform-stop file chain!
          if (entry.source === 'tool_or_cli' && entry.isIndependentToolBlocker) {
            return false
          }
          if (preserveNewerStopState) {
            if (!hasClearedVersionScope) return false
            if (!versionMatchesCleared(entry.stopEventId, entry.stopHash)) return false
          } else if (
            hasClearedVersionScope &&
            (entry.stopEventId || entry.stopHash) &&
            !versionMatchesCleared(entry.stopEventId, entry.stopHash)
          ) {
            return false
          }
          return true
        })
      }

      const categoriesToReset: ReadonlyArray<'auth' | 'risk'> =
        clearedCategories.size > 0 ? [...clearedCategories] : ['auth', 'risk']

      if (!preserveNewerStopState) {
        const recoveryNowMs = this.now()
        this.platformStopPresent.set(slotKey, false)
        this.slotStopCategory.delete(slotKey)
        this.observedStopState.delete(slotKey)
        for (const cat of categoriesToReset) {
          this.lastEscalatedBySlotCategory.delete(`${slotKey}::${cat}`)
          void this.blockerAckStore?.clearForSlot(slotKey, cat).catch(() => undefined)
        }
        this.markStopHistoryCleared(slotKey, recoveryNowMs)
        this.recordRecoveryWatermark(slotKey, categoriesToReset, recoveryNowMs)
        for (const cat of categoriesToReset) {
          this.bumpIncidentEpoch(slotKey, cat)
          this.cooldownMap.delete(`platform:${slotKey}:incident:${cat}`)
          this.cooldownMap.delete(
            cat === 'auth' ? `platform:${slotKey}:stop:session` : `platform:${slotKey}:stop:risk`
          )
        }
      }
      cancelTimerIfCleared(`grace:stop:${slotKey}:auth`)
      cancelTimerIfCleared(`grace:stop:${slotKey}:risk`)
      if (clearedCategories.size === 0 || clearedCategories.has('auth')) {
        cancelTimerIfCleared(`grace:tool:${slotKey}:auth`)
      }
      if (clearedCategories.size === 0 || clearedCategories.has('risk')) {
        cancelTimerIfCleared(`grace:tool:${slotKey}:risk`)
      }

      this.resolveAlertsMatching((a) => {
        if (a.platform !== platform) return false
        if ((a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) !== slotId) return false
        if (a.source === 'platform_stop') {
          const meta = this.alertStopMeta.get(a.alertId)
          if (meta && (meta.eventId || meta.stopHash)) {
            return versionMatchesCleared(meta.eventId, meta.stopHash)
          }
          return !preserveNewerStopState
        }
        if (
          a.source === 'tool_blocker' &&
          (a.fingerprint.endsWith(':auth') || a.fingerprint.endsWith(':risk'))
        ) {
          const alertCat: 'auth' | 'risk' = a.fingerprint.endsWith(':auth') ? 'auth' : 'risk'
          if (clearedCategories.size > 0 && !clearedCategories.has(alertCat)) {
            return false
          }
          // When clearing a specific file-bound stop version, preserve independent non-stop tool blockers!
          if (
            hasClearedVersionScope &&
            clearedCategories.size > 0 &&
            a.errorCode &&
            !STOP_FILE_DERIVED_TOOL_BLOCKER_CODE_RE.test(a.errorCode)
          ) {
            return false
          }
          return !preserveNewerStopState
        }
        return false
      })
      return
    }

    // scope === 'all' (explicit full slot reset only — still strictly scoped to exact `slotId`)
    const recoveryNowMs = this.now()
    this.platformStopPresent.set(slotKey, false)
    this.slotStopCategory.delete(slotKey)
    this.observedStopState.delete(slotKey)
    this.markStopHistoryCleared(slotKey, recoveryNowMs)
    this.recordRecoveryWatermark(
      slotKey,
      ['auth', 'risk', 'lock', 'quota', 'disambiguation', 'general'],
      recoveryNowMs
    )
    this.staleLockPresent.set(slotKey, false)
    this.bumpIncidentEpoch(slotKey, 'auth')
    this.bumpIncidentEpoch(slotKey, 'risk')
    this.bumpIncidentEpoch(slotKey, 'lock')
    this.bumpIncidentEpoch(slotKey, 'tool:auth')
    this.bumpIncidentEpoch(slotKey, 'tool:risk')
    this.bumpIncidentEpoch(slotKey, 'tool:lock')
    this.bumpIncidentEpoch(slotKey, 'tool:quota')
    this.bumpIncidentEpoch(slotKey, 'tool:disambiguation')
    for (const key of [
      `grace:stop:${slotKey}:auth`,
      `grace:stop:${slotKey}:risk`,
      `grace:tool:${slotKey}:auth`,
      `grace:tool:${slotKey}:risk`,
      `grace:lock:${slotKey}`,
      `grace:tool:${slotKey}:lock`,
      `grace:tool:${slotKey}:quota`,
      `grace:tool:${slotKey}:disambiguation`,
      `grace:tool-independent:${slotKey}:auth`,
      `grace:tool-independent:${slotKey}:risk`,
      `grace:tool-independent:${slotKey}:lock`,
      `grace:tool-independent:${slotKey}:quota`,
      `grace:tool-independent:${slotKey}:disambiguation`
    ]) {
      cancelTimer(key)
    }
    this.resolveAlertsMatching(
      (a) =>
        a.platform === platform &&
        (a.accountSlotId ?? DEFAULT_ACCOUNT_SLOT_ID) === slotId
    )
    this.cooldownMap.delete(`platform:${slotKey}:write_lock`)
    this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:lock`)
    this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:risk`)
    this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:auth`)
    this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:quota`)
    this.deleteCooldownsForPrefix(`platform:${slotKey}:incident:disambiguation`)
    this.cooldownMap.delete(`platform:${slotKey}:stop:risk`)
    this.cooldownMap.delete(`platform:${slotKey}:stop:session`)
  }

  async scanOnce(): Promise<void> {
    await Promise.all([this.scanTicketsOnce(), this.scanPlatformFilesOnce()])
  }

  private unsubConfigChange: (() => void) | null = null

  private resolveDisabledPlatformAlerts(disabledPlatforms: readonly PlatformId[]): void {
    if (disabledPlatforms.length === 0) return
    const disabledSet = new Set<PlatformId>(disabledPlatforms)
    for (const [graceKey, entry] of [...this.graceTimers.entries()]) {
      for (const plat of disabledSet) {
        if (graceKey.includes(`:${plat}:`)) {
          clearTimeout(entry.timer)
          this.graceTimers.delete(graceKey)
        }
      }
    }
    this.resolveAlertsMatching(
      (a) => Boolean(a.platform && isKnownPlatformId(a.platform) && disabledSet.has(a.platform))
    )
  }

  start(): void {
    if (this.disposed) return
    if (!this.unsubConfigChange) {
      this.unsubConfigChange = this.configStore.onConfigChange((nextCfg) => {
        if (Array.isArray(nextCfg.disabledPlatforms) && nextCfg.disabledPlatforms.length > 0) {
          this.resolveDisabledPlatformAlerts(nextCfg.disabledPlatforms)
        }
      })
    }
    void this.initializeBaseline().catch(() => undefined)
    if (!this.ticketPollTimer && this.ticketPollIntervalMs > 0) {
      this.ticketPollTimer = setInterval(() => {
        void this.scanTicketsOnce().catch((err) => {
          this.logger?.warn?.(
            `[blocker-watcher] ticket scan error: ${err instanceof Error ? err.message : String(err)}`
          )
        })
      }, this.ticketPollIntervalMs)
      this.ticketPollTimer.unref?.()
    }
    if (!this.platformPollTimer && this.platformPollIntervalMs > 0) {
      this.platformPollTimer = setInterval(() => {
        void this.scanPlatformFilesOnce().catch((err) => {
          this.logger?.warn?.(
            `[blocker-watcher] platform scan error: ${err instanceof Error ? err.message : String(err)}`
          )
        })
      }, this.platformPollIntervalMs)
      this.platformPollTimer.unref?.()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.unsubConfigChange) {
      this.unsubConfigChange()
      this.unsubConfigChange = null
    }
    if (this.ticketPollTimer) {
      clearInterval(this.ticketPollTimer)
      this.ticketPollTimer = null
    }
    if (this.platformPollTimer) {
      clearInterval(this.platformPollTimer)
      this.platformPollTimer = null
    }
    for (const entry of this.graceTimers.values()) {
      clearTimeout(entry.timer)
    }
    this.graceTimers.clear()
    for (const watch of this.healthyWatches.values()) {
      clearTimeout(watch.timer)
    }
    this.healthyWatches.clear()
    this.listeners.clear()
  }
}

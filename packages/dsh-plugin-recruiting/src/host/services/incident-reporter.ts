import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import {
  CANDIDATE_PRIOR_ACTION_SKIP_CODES,
  MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  NON_BLOCKING_DOCTOR_WARNING_CODES,
  autoHealZhilianFreeGreetFalseAlarmStop,
  computeBossAccountJournalHash,
  computePlatformAccountSessionHash,
  inspectZhilianHealthSignals,
  isPacingMutexLockFilename,
  isSelfHealingPacingLockReport,
  resolvePlatformExpectedUserIdFromWorkspace
} from './lock-inspector.js'
import { normalizeRelayPublicBaseUrl } from './mobile-relay-service.js'
import {
  sanitizeCliCauseCode,
  sanitizeCliEndpoint,
  sanitizeCliErrorName,
  sanitizeCliNonNegativeInt,
  sanitizeCliTransportCategory,
  type CliErrorMeta
} from './node-cli-runner.js'

export type IncidentSource = 'auto' | 'manual'
export type IncidentSeverity = 'p0' | 'p1' | 'info'
export type IncidentCategory =
  | 'bot_task_failed'
  | 'tool_contract_error'
  | 'write_lock_stuck'
  | 'platform_stop'
  | 'manual_feedback'

export interface PlatformStopDiagSummary {
  present: boolean
  code: string | null
  isSessionExpiryOnly: boolean
}

export interface SanitizedCliErrorContext {
  subcommand?: string
  endpoint?: string
  httpStatus?: number
  businessCode?: string | number
  scope?: string
  transportCategory?: string
  causeCode?: string
  errorName?: string
  elapsedMs?: number
  timeoutMs?: number
  stage?: string
}

export interface PlatformLockDiagSummary {
  activeCount: number
  deadPidCount: number
  staleCount: number
  oldestLockAgeSec: number | null
}

export interface ZhilianHealthDiagSummary {
  multiDeviceCollisionSuspected: boolean
  collision401Count24h: number
  errorCircuitOpen: boolean
  errorCircuitCooldownUntil: string | null
}

export interface SanitizedIncidentDiagnostics {
  appVersion: string | null
  pluginVersion: string
  platformStops: Record<PlatformId, PlatformStopDiagSummary>
  lockCounts: Record<PlatformId, number>
  lockPresence: Record<PlatformId, boolean>
  lockSummary?: Record<PlatformId, PlatformLockDiagSummary>
  zhilianHealth?: ZhilianHealthDiagSummary
  recentFailedTicketCodes: string[]
  relayConfigured: boolean
  cliErrorContext?: SanitizedCliErrorContext
}

export interface IncidentReportPayload {
  schemaVersion: 1
  source: IncidentSource
  severity: IncidentSeverity
  category: IncidentCategory
  platform?: PlatformId | null
  errorCode?: string | null
  summary: string
  userNote?: string | null
  occurredAt: string
  diagnostics?: SanitizedIncidentDiagnostics
}

export interface AutoIncidentInput {
  severity: IncidentSeverity
  category: Exclude<IncidentCategory, 'manual_feedback'>
  platform?: PlatformId | null
  errorCode?: string | null
  summary: string
  includeDiagnostics?: boolean
  cliErrorContext?: SanitizedCliErrorContext
  cooldownKeySuffix?: string | null
}

export interface ManualIncidentReportInput {
  category?: string
  tag?: string
  userNote?: string
  includeDiagnostics?: boolean
}

export interface ManualIncidentReportResult {
  delivered: boolean
  queuedLocally: boolean
  incidentId: string | null
  message: string
}

export interface AutoIncidentReportResult {
  sent: boolean
  deduplicated?: boolean
  reason?: string
}

export interface IncidentReporterOptions {
  configStore: ConfigStore
  workbenchDir?: string
  platformStateRoot?: string
  ticketsFilePath?: string
  pluginVersion?: string
  appVersion?: string | null
  fetchImpl?: typeof globalThis.fetch
  now?: () => number
  cooldownMs?: number
  requestTimeoutMs?: number
  pollIntervalMs?: number
  staleLockThresholdMs?: number
  isPidAlive?: (pid: number) => boolean
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
}

export const INCIDENT_MAX_PAYLOAD_BYTES = 32 * 1024
export const DEFAULT_INCIDENT_COOLDOWN_MS = 30 * 60_000
export const DEFAULT_INCIDENT_TIMEOUT_MS = 5_000
export const DEFAULT_INCIDENT_POLL_MS = 30_000
export const DEFAULT_STALE_LOCK_THRESHOLD_MS = 2 * 60_000

const ALL_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']

const PLATFORM_STATE_DIR_NAMES: Record<PlatformId, string> = {
  liepin: 'liepin-operations',
  boss: 'boss-operations',
  zhilian: 'zhilian-operations',
  '51job': '51job-operations'
}

const SENSITIVE_KEY_RE =
  /cookie|token|secret|password|authorization|wt2|bst|stoken|resumeText|resume_text|messages|phone|mobile|email|credential/i

const MAX_STRING_LEN = 500
const MAX_SANITIZE_DEPTH = 8
const MAX_COLLECTION_ITEMS = 60
const MAX_LOCAL_QUEUE_FILES = 50

const PLATFORM_STOP_RISK_RE =
  /CAPTCHA|VERIFY|SLIDER|RISK|FORBIDDEN|RATE_LIMIT|TOO_MANY|BAN|SUSPEND|BLOCK|RESTRICT|FROZEN|BUDGET|QUOTA|ACCOUNT_ABNORMAL|MANUAL_STOP|USER_STOP|LIEPIN_REJECTED|\b403\b|\b429\b|验证码|风控|限流|封禁|受限|异常/i

const PLATFORM_STOP_SESSION_EXPIRY_RE =
  /BOSS_SESSION_INVALID|ZHILIAN_SESSION_INVALID|SESSION_ROTATED_REIMPORT_REQUIRED|SESSION_INVALID|SESSION_EXPIRED|LOGIN_REQUIRED|AUTH_REQUIRED|AUTH_EXPIRED|UNAUTHORIZED|TOKEN_EXPIRED/i

/**
 * Expected business skips, dedup/opt-out blocks, quota/budget limits, and normal policy guards
 * across the 4 recruiting platforms (`zhilian`, `boss`, `liepin`, `51job`) and the recruiting
 * plugin itself. These represent normal business outcomes and MUST NOT trigger automatic P1
 * `tool_contract_error` incidents.
 *
 * Boundary codes intentionally NOT exempted (remain alerted):
 * - Platform/API rejections & protocol drift: `PLATFORM_REJECTED`, `ZHILIAN_BUSINESS_FAILURE`,
 *   `LIEPIN_REJECTED`, `FIFTYONEJOB_REJECTED`, `LIEPIN_PROTOCOL_UNVERIFIED`,
 *   `FIFTYONEJOB_PROTOCOL_UNVERIFIED`, `FIFTYONEJOB_PERMISSION_REQUIRED`,
 *   `BOSS_COMMUNICATION_BLOCKED`, `BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED`,
 *   `RESUME_REQUEST_PREFLIGHT_REJECTED`, `QUOTA_UNAVAILABLE`,
 *   `LIEPIN_RESUME_IDENTITY_MISMATCH`, `CONVERSATION_IDENTITY_MISMATCH`,
 *   `CONVERSATION_IDENTITY_AMBIGUOUS`, `JOB_IDENTITY_MISMATCH`,
 *   `CANDIDATE_IDENTITY_REQUIRED`, `CANDIDATE_HISTORY_IDENTITY_UNVERIFIED`,
 *   `FIFTYONEJOB_CHAT_IDENTITY_UNVERIFIED`, `LIEPIN_JOB_IDENTITY_FORBIDDEN`
 * - CLI/tool contract & runtime faults: `CAPABILITY_UNAVAILABLE`, `TOOL_ARGS_ERROR`,
 *   `CLI_NOT_FOUND`, `NODE_NOT_FOUND`, `CLI_EXECUTION_ERROR`, `NON_JSON_RESPONSE`, `INTERNAL_ERROR`
 * - Unknown writes & locks (`exitCode === 4` is never suppressed): `WRITE_OUTCOME_UNKNOWN`,
 *   `EXTERNAL_ACTION_UNKNOWN`, `UNRESOLVED_REQUESTS`, `ACCOUNT_ACTION_UNRESOLVED`, `PUSH_LOCKED_UNKNOWN`
 * - Anti-risk / security redline violations: `FORBIDDEN_BOT_CLEAR_HOLD`, `BOT_CLEAR_HOLD_FORBIDDEN`,
 *   `FORBIDDEN_PLATFORM_STOP_TAMPER`, `FORBIDDEN_PLATFORM_STATE_TAMPER`,
 *   `FORBIDDEN_SQLITE_HOLDS_TAMPER`, `FORBIDDEN_CONCURRENT_PLATFORM_CLI`,
 *   `FORBIDDEN_ZHIYU_WRITE_TOOL`, `FORBIDDEN_REVERSE_COOKIE_WRITE`
 */
export const EXPECTED_BUSINESS_SKIP_CODES: ReadonlySet<string> = new Set([
  // --- Cross-platform single-candidate / single-job non-blocking skip codes (recruiting-skills@611fc2d2+) ---
  'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
  'JOB_PRIOR_ACTION_UNKNOWN_SKIP',
  'CANDIDATE_UNRESOLVED_HISTORY_SKIPPED',
  'CANDIDATE_UNRESOLVED_SKIPPED',
  'STALE_LOCK_AUTO_ARCHIVABLE',
  'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE',
  // --- Zhilian (packages/zhilian) ---
  'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
  'ALREADY_CONTACTED_OR_DECLINED',
  'ATTACHMENT_ALREADY_REQUESTED',
  'MESSAGE_ALREADY_SENT',
  'NO_APPLICABLE_COMMUNICATION_RIGHTS',
  'OWNED_SEARCH_CARD_REQUIRED',
  'FIXED_PEOPLE_CAP',
  'ROUND_BUDGET_EXCEEDED',
  'ROUND_BUDGET_LIMIT',
  'ROUND_BUDGET_INSUFFICIENT_REMAINING',
  'ROLE_PAID_SEARCH_NOT_AUTHORIZED',
  'EXPLICIT_EXISTING_SEARCH_CARD_AUTHORIZATION_REQUIRED',
  'RECOMMENDATION_CONTACT_STOP',
  'CANDIDATE_REPLY_REQUIRES_REVIEW',
  'ATTACHMENT_UNAVAILABLE',
  'ZHILIAN_ONLINE_EXPORT_UNAVAILABLE',
  'ZHILIAN_ONLINE_EXPORT_TIMEOUT',
  'ZHILIAN_ONLINE_EXPORT_INVALID',
  'JOB_NOT_ONLINE',
  'EXISTING_SESSION_REQUIRED',
  'SESSION_HISTORY_UNAVAILABLE',
  'ROUND_ALREADY_COMPLETED',
  'ROLE_EDUCATION_NOT_MET',
  'ROLE_FORMAL_EXPERIENCE_REQUIRED',

  // --- BOSS (packages/boss; reasonToCode converts hyphenated reasons to UPPER_SNAKE_CASE) ---
  'CANDIDATE_ALREADY_CONTACTED_IN_PRIMARY_LEDGER',
  'QUOTA_EXHAUSTED',
  'QUOTA_INSUFFICIENT_FOR_CANDIDATE',
  'TASK_DAILY_TARGET_REACHED',
  'TASK_SEARCH_CHAT_BUDGET_EXCEEDED',
  'CANDIDATE_OUTSIDE_WORKSPACE_ROLES',
  'WORKSPACE_SEARCH_BUDGET_OR_ROLE_DISABLED',
  'BOSS_PAID_SEARCH_APPROVAL_REQUIRED',
  'BOSS_SEARCH_CHAT_CARDS_EMPTY',
  'CANDIDATE_ATTACHMENT_ALREADY_SENT',
  'RESUME_REQUEST_ALREADY_RECORDED',
  'PENDING_RESUME_OFFER_NOT_FOUND',
  'CANDIDATE_RESUME_OFFER_REQUIRES_ACCEPT',
  'BOSS_ONLY_OPERATION',

  // --- Zhilian protective cooldowns (Item #332) & Outbound Reserve (Item #404) ---
  'ZHILIAN_SAFETY_BUDGET_REACHED',
  'ZHILIAN_TRANSPORT_COOLDOWN',
  'ZHILIAN_ERROR_CIRCUIT_OPEN',
  'OUTBOUND_RESERVE_BUDGET_REACHED',
  'ZHILIAN_OUTBOUND_RESERVE_BUDGET_REACHED',
  'LIEPIN_OUTBOUND_RESERVE_BUDGET_REACHED',
  'INBOX_RECONCILE_REQUIRED_FIRST',
  'ZHILIAN_RESUME_COMPANY_ACCESS_DENIED',
  'ZHILIAN_SEARCH_KEYWORD_INVALID',
  'ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED',
  'CANDIDATE_HARD_REDLINE_VIOLATION',
  'REVIEW_DECISION_CONTRADICTION',
  'RECRUITING_SHELL_SLEEP_FORBIDDEN',
  'RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN',

  // --- Liepin (packages/liepin) ---
  'LIEPIN_PAID_GATE',
  'LIEPIN_PAID_REQUIRED',
  'LIEPIN_RESUME_QUOTA_EXHAUSTED',
  'LIEPIN_SAFETY_BUDGET_REACHED',
  'LIEPIN_TRANSPORT_COOLDOWN',
  'FREE_CHAT_PERMISSION_UNVERIFIED',
  'EXISTING_CONVERSATION_REQUIRED',
  'CONVERSATION_EVIDENCE_REQUIRED',
  'LIEPIN_ATTACHMENT_REQUEST_UNAVAILABLE',
  'LIEPIN_ONLINE_EXPORT_UNAVAILABLE',
  'LIEPIN_ONLINE_EXPORT_INVALID',
  'JOB_NOT_ACTIVE',
  'LOCAL_BUDGET_EXHAUSTED',
  'BUDGET_EXHAUSTED',
  'BUDGET_NOT_AUTHORIZED',
  'ACTION_AUTHORIZATION_REQUIRED',
  'SHORTLIST_DUPLICATE',

  // --- 51job (packages/51job; also shares EXISTING_CONVERSATION_REQUIRED / JOB_NOT_ACTIVE / LOCAL_BUDGET_EXHAUSTED / BUDGET_NOT_AUTHORIZED / ACTION_AUTHORIZATION_REQUIRED) ---
  'FIFTYONEJOB_PAID_REQUIRED',
  'FIFTYONEJOB_FREE_CHAT_UNVERIFIED',
  'FIFTYONEJOB_COLLEAGUE_CHAT_REVIEW_REQUIRED',
  'FIFTYONEJOB_EXISTING_CHAT_REQUIRED',
  'FIFTYONEJOB_CHAT_OPEN_NOT_REQUIRED',

  // --- Plugin-internal business/policy guards (packages/dsh-plugin-recruiting) ---
  'COMMISSION_CROSS_DOMAIN_BLOCKED',
  'DUPLICATE_PLATFORM_ACCOUNT',
  'ACCOUNT_AMBIGUOUS_MATCH',
  'CHANNEL_NOT_LOGGED_IN',
  'CHANNEL_TRANSITION_BUSY',
  'CHANNEL_HUMAN_TAKEOVER_ACTIVE',
  'CHANNEL_INTERVENTION_REQUIRED',
  'CHANNEL_NOT_ENABLED',
  'ALREADY_PUSHED',
  'CANDIDATE_ALREADY_PUSHED',
  'USER_CONFIRMATION_REQUIRED',
  'ORIGINAL_ATTACHMENT_REQUIRED',
  'BEISEN_HITL_CONFIRMATION_REQUIRED',
  'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED',
  'GREETING_TOO_LONG',
  'MESSAGE_TOO_LONG',
  'OFF_PLATFORM_SOLICITATION_BLOCKED'
])

/** Normal policy guards, busy waits, expected business skips, and expected auth/404 statuses that must NEVER spam alerts. */
export const BENIGN_NON_FAULT_CODES: ReadonlySet<string> = new Set([
  'CANDIDATE_UNRESOLVED_HISTORY_SKIPPED',
  'PLATFORM_DISABLED_ON_DEVICE',
  'BOT_JOB_WRITE_DISABLED',
  'CHANNEL_CONFLICT_ACTIVE_TASK',
  'DISPATCHER_SUMMARY_ONLY_REQUIRES_REPORT_TO_ME',
  'DISPATCHER_DIRECT_REPLY_FORBIDS_REPORT_TO_ME',
  'DINGTALK_HM_ZHIYU_FORBIDDEN',
  'DINGTALK_HM_BEISEN_FORBIDDEN',
  'COMMISSION_DOMAIN_ISOLATION',
  'ACCOUNT_DISAMBIGUATION_REQUIRED',
  'ZHIYU_AUTH_REQUIRED',
  'NOT_FOUND',
  'ROUTE_NOT_FOUND',
  'CANDIDATE_NOT_FOUND',
  'SESSION_HISTORY_UNAVAILABLE',
  'EXISTING_SESSION_REQUIRED',
  'ATTACHMENT_UNAVAILABLE',
  'CHAT_NOT_FOUND',
  'SESSION_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'RESUME_UNAVAILABLE',
  'CANDIDATE_UNAVAILABLE',
  'HTTP_404',
  '404',
  'ABORTED',
  'CANCELLED',
  'OPERATION_ABORTED',
  'CLI_ABORTED',
  'LIEPIN_LOGIN_REQUIRED',
  'LIEPIN_SESSION_EXPIRED',
  'BOSS_SESSION_INVALID',
  'ZHILIAN_SESSION_INVALID',
  'SESSION_ROTATED_REIMPORT_REQUIRED',
  'FIFTYONEJOB_SESSION_EXPIRED',
  'FIFTYONEJOB_LOGIN_EXPIRED',
  'BEISEN_WEB_AUTH_EXPIRED',
  'LOGIN_REQUIRED',
  'SESSION_EXPIRED',
  'AUTH_REQUIRED',
  'LOGIN_QR_PENDING',
  'LOGIN_QR_EXPIRED',
  'LOGIN_TIMEOUT',
  'LOGIN_CANCELLED',
  'LOGIN_NOT_CONFIRMED',
  'QR_LOGIN_PENDING',
  'QR_LOGIN_EXPIRED',
  'QR_LOGIN_TIMEOUT',
  'QR_LOGIN_NOT_CONFIRMED',
  'NO_DATA',
  ...EXPECTED_BUSINESS_SKIP_CODES
])

const BENIGN_NON_FAULT_RE =
  /CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP|JOB_PRIOR_ACTION_UNKNOWN_SKIP|CANDIDATE_UNRESOLVED_HISTORY_SKIPPED|CANDIDATE_UNRESOLVED_SKIPPED|STALE_LOCK_AUTO_ARCHIVABLE|CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE|FULL_RESUME_REQUIRED_BEFORE_GREET|BOT_JOB_WRITE_DISABLED|CHANNEL_CONFLICT_ACTIVE_TASK|ACCOUNT_DISAMBIGUATION_REQUIRED|GREETING_TOO_LONG|MESSAGE_TOO_LONG|OFF_PLATFORM_SOLICITATION_BLOCKED/i

const STRUCTURED_CODE_LEAF_KEYS = new Set([
  'code',
  'errorCode',
  'error_code',
  'reason',
  'blockReason',
  'stopSignal'
])

const STRUCTURED_CODE_CONTAINER_KEYS = new Set([
  'error',
  'details',
  'data',
  'cause',
  'preflight',
  'result'
])

const MAX_STRUCTURED_CODE_DEPTH = 4
const MAX_STRUCTURED_CODE_KEYS = 40

const WRITE_LOCK_CODES = new Set([
  'WRITE_LOCK_PRESENT',
  'UNRESOLVED_REQUESTS',
  'UNRESOLVED_REQUEST_INTENT',
  'ACCOUNT_LOCK_PRESENT',
  'ACCOUNT_LOCK_UNRESOLVED',
  'EXTERNAL_ACTION_UNKNOWN',
  'WRITE_LOCK_STUCK',
  'STALE_WRITE_LOCK',
  'ACCOUNT_BUSY',
  'ACCOUNT_LOCKED',
  'LOCK_BUSY',
  'STALE_ACCOUNT_LOCK'
])

const WRITE_LOCK_RE =
  /\b(?:WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|EXTERNAL_ACTION_UNKNOWN|WRITE_LOCK_STUCK|STALE_WRITE_LOCK|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|STALE_ACCOUNT_LOCK)\b/i

const HEX64_DIR_RE = /^[a-f0-9]{64}$/i
const HEX64_LOCK_PREFIX_RE = /^([a-f0-9]{12})[a-f0-9]{52}(\..+)$/i

function formatRedactedLockSegment(segment: string): string {
  if (HEX64_DIR_RE.test(segment)) {
    return segment.slice(0, 12)
  }
  const m = HEX64_LOCK_PREFIX_RE.exec(segment)
  if (m) {
    return `${m[1]}${m[2]}`
  }
  return segment
}

const BOUND_STATE_DIR_KEYS = new Set([
  'stateDir',
  'accountStateDir',
  'dir',
  'stateRoot',
  'rootDir',
  'baseDir',
  'path'
])

function expandHomeDirLocal(filePath: string): string {
  const trimmed = filePath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function isValidLockEntryName(name: string): boolean {
  if (!name.endsWith('.lock')) return false
  if (name.endsWith('.reclaim.lock')) return false
  if (isPacingMutexLockFilename(name)) return false
  return true
}

function extractPidFromLockContent(content: string): number | null {
  const trimmed = content.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    return Number.isInteger(num) && num > 0 ? num : null
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { pid?: unknown; ownerPid?: unknown }
      if (typeof parsed?.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        return parsed.pid
      }
      if (
        typeof parsed?.ownerPid === 'number' &&
        Number.isInteger(parsed.ownerPid) &&
        parsed.ownerPid > 0
      ) {
        return parsed.ownerPid
      }
    } catch {
      return null
    }
  }
  return null
}

function collectZhilianBoundStateDirs(
  value: unknown,
  baseOpDir: string,
  acc: string[],
  seen: Set<string>,
  depth = 0
): void {
  if (depth > 5 || value == null) return
  const registerRawPath = (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    const expanded = expandHomeDirLocal(trimmed)
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(baseOpDir, expanded)
    const dirPath =
      path.basename(resolved).toLowerCase() === 'platform-stop.json' ||
      resolved.endsWith('.lock') ||
      resolved.endsWith('.json')
        ? path.dirname(resolved)
        : resolved
    if (!seen.has(dirPath)) {
      seen.add(dirPath)
      acc.push(dirPath)
    }
  }

  if (typeof value === 'string') {
    if (
      value.includes('/') ||
      value.includes('\\') ||
      value.startsWith('~') ||
      value.startsWith('.')
    ) {
      registerRawPath(value)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectZhilianBoundStateDirs(item, baseOpDir, acc, seen, depth + 1)
    }
    return
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nested === 'string') {
        if (BOUND_STATE_DIR_KEYS.has(key)) {
          registerRawPath(nested)
        } else if (
          depth <= 2 &&
          (nested.includes('/') || nested.includes('\\') || nested.startsWith('~'))
        ) {
          registerRawPath(nested)
        }
      } else if (nested && typeof nested === 'object') {
        collectZhilianBoundStateDirs(nested, baseOpDir, acc, seen, depth + 1)
      }
    }
  }
}

const GENUINE_CLI_FAULT_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'CLI_TIMEOUT',
  'NETWORK_ERROR',
  'TIMEOUT_ERR',
  'LIEPIN_SSO_BOOTSTRAP_FAILED',
  'CLI_NOT_FOUND',
  'NODE_NOT_FOUND',
  'CLI_EXECUTION_ERROR',
  'CAPABILITY_UNAVAILABLE',
  'TOOL_ARGS_ERROR',
  'TOOL_EXECUTION_ERROR',
  'GUARD_BLOCKED',
  // Item-scoped identity mismatch / protocol drift codes: stay business_error (no platform_stop/hold),
  // but must ALWAYS surface as `tool_contract_error` telemetry alerts (never suppressed by candidate_item/job_item scope).
  'LIEPIN_RESUME_IDENTITY_MISMATCH',
  'CONVERSATION_IDENTITY_MISMATCH',
  'CONVERSATION_IDENTITY_AMBIGUOUS',
  'JOB_IDENTITY_MISMATCH',
  'CANDIDATE_IDENTITY_REQUIRED',
  'CANDIDATE_HISTORY_IDENTITY_UNVERIFIED',
  'FIFTYONEJOB_CHAT_IDENTITY_UNVERIFIED',
  'LIEPIN_JOB_IDENTITY_FORBIDDEN'
])

const TRANSPORT_CLI_FAULT_CODE_RE = /_(?:TRANSPORT|NETWORK|RESPONSE)_FAILED$/i

interface RelayHostCredentials {
  publicBaseUrl: string
  hostId: string
  hostSecret: string
}

function parseSimpleEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = normalized.indexOf('=')
    if (eq <= 0) continue
    const key = normalized.slice(0, eq).trim()
    let val = normalized.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // EPERM means process exists but owned by another user; ESRCH means dead
    return code === 'EPERM'
  }
}

export function sanitizeIncidentString(raw: unknown, maxLen = MAX_STRING_LEN): string {
  let text = String(raw ?? '')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    '[REDACTED_JWT]'
  )
  text = text.replace(
    /\b(?:sk_screening_[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9]{16,}|xox[a-z]-[A-Za-z0-9-]{10,})\b/gi,
    '[REDACTED_TOKEN]'
  )
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:wt2|bst|stoken|__zp_stoken__|JSESSIONID|sessionid|cookie|token|secret|password)\s*[=:]\s*[^\s;,，。]+/gi,
    '[REDACTED_CREDENTIAL]'
  )
  text = text.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '[REDACTED_EMAIL]'
  )
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
  text = text.replace(
    /(?<![A-Za-z0-9/_-])[A-Za-z0-9+/=_-]{80,}(?![A-Za-z0-9/_-])/g,
    '[REDACTED_BLOB]'
  )
  if (text.length > maxLen) {
    text = `${text.slice(0, Math.max(0, maxLen - 3))}...`
  }
  return text
}

function sanitizeNode(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return sanitizeIncidentString(value, MAX_STRING_LEN)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (depth >= MAX_SANITIZE_DEPTH) return '[TRUNCATED]'
  if (typeof value !== 'object') return null
  if (seen.has(value)) return '[CIRCULAR]'
  seen.add(value)

  if (Array.isArray(value)) {
    const out: unknown[] = []
    const limit = Math.min(value.length, MAX_COLLECTION_ITEMS)
    for (let i = 0; i < limit; i += 1) {
      out.push(sanitizeNode(value[i], depth + 1, seen))
    }
    return out
  }

  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_COLLECTION_ITEMS) break
    const normalizedKey = k.replace(/[-_]/g, '')
    if (SENSITIVE_KEY_RE.test(k) || SENSITIVE_KEY_RE.test(normalizedKey)) {
      continue
    }
    if (v === undefined) continue
    out[k] = sanitizeNode(v, depth + 1, seen)
    count += 1
  }
  return out
}

export function sanitizeIncidentPayload<T>(payload: T): T {
  const cleaned = sanitizeNode(payload, 0, new WeakSet())
  if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
    const obj = cleaned as Record<string, unknown>
    let serialized = JSON.stringify(obj)
    if (Buffer.byteLength(serialized, 'utf8') > INCIDENT_MAX_PAYLOAD_BYTES) {
      // Trim diagnostics first if payload somehow exceeds 32 KB
      if (obj.diagnostics && typeof obj.diagnostics === 'object') {
        obj.diagnostics = { truncated: true }
        serialized = JSON.stringify(obj)
      }
      if (Buffer.byteLength(serialized, 'utf8') > INCIDENT_MAX_PAYLOAD_BYTES) {
        if (typeof obj.userNote === 'string') {
          obj.userNote = sanitizeIncidentString(obj.userNote, 200)
        }
        if (typeof obj.summary === 'string') {
          obj.summary = sanitizeIncidentString(obj.summary, 200)
        }
      }
    }
  }
  return cleaned as T
}

function normalizeErrorCodeToken(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 120) return ''
  if (!/^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)*$/.test(trimmed)) return ''
  return trimmed.replace(/-/g, '_').toUpperCase()
}

function extractMultiSegmentCodesFromText(text: string): string[] {
  if (!text) return []
  const out = new Set<string>()
  // Strict uppercase UPPER_SNAKE_CASE error codes (at least 2 segments, bounded)
  const upperRe = /(?<![A-Za-z0-9_])([A-Z0-9]+(?:_[A-Z0-9]+)+)(?![A-Za-z0-9_])/g
  for (const match of text.matchAll(upperRe)) {
    if (match[1]) out.add(match[1])
  }
  // Hyphenated lowercase reason slugs (e.g. BOSS `candidate-already-contacted-in-primary-ledger`)
  const slugRe = /(?<![a-z0-9-])([a-z0-9]+(?:-[a-z0-9]+)+)(?![a-z0-9-])/g
  for (const match of text.matchAll(slugRe)) {
    if (match[1]) out.add(match[1].replace(/-/g, '_').toUpperCase())
  }
  return [...out]
}

function extractStructuredErrorCodes(details: unknown): string[] {
  const found = new Set<string>()
  const seen = new WeakSet<object>()
  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_STRUCTURED_CODE_DEPTH || !node) return
    if (typeof node === 'string') {
      const direct = normalizeErrorCodeToken(node)
      if (direct) found.add(direct)
      for (const token of extractMultiSegmentCodesFromText(node)) {
        found.add(token)
      }
      return
    }
    if (typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      const limit = Math.min(node.length, 10)
      for (let i = 0; i < limit; i += 1) {
        visit(node[i], depth + 1)
      }
      return
    }
    let inspected = 0
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (inspected >= MAX_STRUCTURED_CODE_KEYS) break
      inspected += 1
      if (STRUCTURED_CODE_LEAF_KEYS.has(k) && typeof v === 'string') {
        const direct = normalizeErrorCodeToken(v)
        if (direct) found.add(direct)
        for (const token of extractMultiSegmentCodesFromText(v)) {
          found.add(token)
        }
      } else if (STRUCTURED_CODE_CONTAINER_KEYS.has(k) && v && typeof v === 'object') {
        visit(v, depth + 1)
      }
    }
  }
  visit(details, 0)
  return [...found]
}

function isExplicitGenuineFaultOrLockCode(code: string): boolean {
  return (
    Boolean(code) &&
    (GENUINE_CLI_FAULT_CODES.has(code) ||
      WRITE_LOCK_CODES.has(code) ||
      TRANSPORT_CLI_FAULT_CODE_RE.test(code))
  )
}

function buildSanitizedCliErrorContext(params: {
  subcommand?: string | null
  errorMeta?: CliErrorMeta | null
}): SanitizedCliErrorContext | undefined {
  const ctx: SanitizedCliErrorContext = {}
  if (typeof params.subcommand === 'string' && params.subcommand.trim()) {
    const cleanSub = params.subcommand
      .trim()
      .replace(/[^A-Za-z0-9_\s-]/g, '')
      .replace(/\s+/g, ' ')
      .slice(0, 48)
    if (cleanSub) ctx.subcommand = cleanSub
  }
  const meta = params.errorMeta
  if (meta) {
    const endpoint = sanitizeCliEndpoint(meta.endpoint)
    if (endpoint) ctx.endpoint = endpoint
    if (typeof meta.httpStatus === 'number' && Number.isFinite(meta.httpStatus)) {
      ctx.httpStatus = Math.trunc(meta.httpStatus)
    }
    if (typeof meta.businessCode === 'number' && Number.isFinite(meta.businessCode)) {
      ctx.businessCode = meta.businessCode
    } else if (typeof meta.businessCode === 'string' && meta.businessCode.trim()) {
      const cleanBiz = sanitizeIncidentString(meta.businessCode.trim(), 32).replace(
        /[^A-Za-z0-9_.:-]/g,
        ''
      )
      if (cleanBiz) ctx.businessCode = cleanBiz
    }
    if (typeof meta.scope === 'string' && meta.scope.trim()) {
      const cleanScope = meta.scope
        .trim()
        .replace(/[^A-Za-z0-9_.-]/g, '')
        .slice(0, 32)
      if (cleanScope) ctx.scope = cleanScope
    }
    const transportCategory = sanitizeCliTransportCategory(meta.transportCategory)
    if (transportCategory) ctx.transportCategory = transportCategory
    const causeCode = sanitizeCliCauseCode(meta.causeCode)
    if (causeCode) ctx.causeCode = causeCode
    const errorName = sanitizeCliErrorName(meta.errorName)
    if (errorName) ctx.errorName = errorName
    const elapsedMs = sanitizeCliNonNegativeInt(meta.elapsedMs)
    if (elapsedMs !== null) ctx.elapsedMs = elapsedMs
    const timeoutMs = sanitizeCliNonNegativeInt(meta.timeoutMs)
    if (timeoutMs !== null) ctx.timeoutMs = timeoutMs
    if (typeof meta.stage === 'string' && meta.stage.trim()) {
      const cleanStage = meta.stage
        .trim()
        .replace(/[^A-Za-z0-9_.-]/g, '')
        .slice(0, 32)
      if (cleanStage) ctx.stage = cleanStage
    }
  }
  return Object.keys(ctx).length > 0 ? ctx : undefined
}

function hasCandidateSkipFlagInDetails(details: unknown): boolean {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return false
  const rec = details as Record<string, unknown>
  if (rec.skipCandidate === true && rec.accountBlocked === false) return true
  const nestedCandidates = [
    rec.details,
    rec.skipDetails,
    (rec.error as Record<string, unknown> | undefined)?.details
  ]
  for (const child of nestedCandidates) {
    if (
      child &&
      typeof child === 'object' &&
      !Array.isArray(child) &&
      (child as Record<string, unknown>).skipCandidate === true &&
      (child as Record<string, unknown>).accountBlocked === false
    ) {
      return true
    }
  }
  return false
}

function isCandidateScopedSkipOrDoctorWarning(
  normCode: string,
  errorMeta?: CliErrorMeta | null,
  details?: unknown
): boolean {
  if (
    normCode &&
    (CANDIDATE_PRIOR_ACTION_SKIP_CODES.has(normCode) ||
      NON_BLOCKING_DOCTOR_WARNING_CODES.has(normCode))
  ) {
    return true
  }
  if (errorMeta?.skipCandidate === true && errorMeta?.accountBlocked === false) {
    return true
  }
  return hasCandidateSkipFlagInDetails(details)
}

export function isBenignNonFaultError(
  code?: string | null,
  message?: string | null,
  details?: unknown,
  errorMeta?: CliErrorMeta | null
): boolean {
  const rawCode = String(code ?? '').trim()
  const normCode = normalizeErrorCodeToken(rawCode) || rawCode.toUpperCase()
  const msg = String(message ?? '')

  // Candidate-scoped unknown-history skips & read-only doctor warnings are NEVER faults
  if (isCandidateScopedSkipOrDoctorWarning(normCode, errorMeta, details)) {
    return true
  }

  // Explicit genuine fault / write-lock codes must never be swallowed by benign text in messages or details
  if (isExplicitGenuineFaultOrLockCode(normCode)) {
    return false
  }

  const normScope = String(errorMeta?.scope ?? '')
    .trim()
    .toLowerCase()
  if (normScope === 'candidate_session' || normScope === 'candidate_item') return true
  if (errorMeta?.isSafetyCooldown === true) return true
  if (
    details &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    (details as Record<string, unknown>).isSafetyCooldown === true
  ) {
    return true
  }
  if (normCode === 'STALE_PACING_LOCK_AUTO_RECLAIMABLE') return true
  if (
    normCode === 'OUTBOUND_RESERVE_BUDGET_REACHED' ||
    normCode === 'INBOX_RECONCILE_REQUIRED_FIRST'
  ) {
    return true
  }
  if (
    normCode &&
    /(?:_SAFETY_BUDGET_REACHED|_OUTBOUND_RESERVE_BUDGET_REACHED|_TRANSPORT_COOLDOWN|_ERROR_CIRCUIT_OPEN)$/i.test(
      normCode
    )
  ) {
    return true
  }

  if (normCode && BENIGN_NON_FAULT_CODES.has(normCode)) return true
  if (BENIGN_NON_FAULT_RE.test(normCode) || /\b404\b/.test(normCode)) return true

  // Rolling-upgrade defense-in-depth: suppress old-CLI ZHILIAN_BUSINESS_FAILURE for im/getSessionMsgs code 562
  if (normCode === 'ZHILIAN_BUSINESS_FAILURE' && errorMeta) {
    const endpoint = sanitizeCliEndpoint(errorMeta.endpoint)
    const bizCode =
      errorMeta.businessCode !== undefined && errorMeta.businessCode !== null
        ? String(errorMeta.businessCode).trim()
        : ''
    if (endpoint === 'im/getSessionMsgs' && bizCode === '562') {
      return true
    }
  }

  // Check structured details (e.g. `details.code`, `details.errorCode`, `details.reason`, nested `error.details`)
  if (details !== undefined && details !== null) {
    for (const structuredCode of extractStructuredErrorCodes(details)) {
      if (isExplicitGenuineFaultOrLockCode(structuredCode)) continue
      if (BENIGN_NON_FAULT_CODES.has(structuredCode) || BENIGN_NON_FAULT_RE.test(structuredCode)) {
        return true
      }
    }
  }

  if (BENIGN_NON_FAULT_RE.test(msg) || /HTTP\s+404\b/i.test(msg)) return true
  for (const token of extractMultiSegmentCodesFromText(msg)) {
    if (EXPECTED_BUSINESS_SKIP_CODES.has(token)) return true
  }

  return false
}

export function classifyToolOrCliFault(params: {
  toolName?: string
  subcommand?: string | null
  platform?: PlatformId | null
  errorCode?: string | null
  errorMessage?: string | null
  errorName?: string | null
  exitCode?: number | null
  details?: unknown
  errorMeta?: CliErrorMeta | null
}): {
  shouldReport: boolean
  category: Exclude<IncidentCategory, 'manual_feedback'>
  severity: IncidentSeverity
  errorCode: string
  summary: string
  cliErrorContext?: SanitizedCliErrorContext
  cooldownKeySuffix?: string | null
} | null {
  const rawCode = String(params.errorCode ?? '').trim()
  const upperCode = normalizeErrorCodeToken(rawCode) || rawCode.toUpperCase()
  const rawMsg = String(params.errorMessage ?? '')
  const errName = String(params.errorName ?? '')

  const cliErrorContext = buildSanitizedCliErrorContext({
    subcommand: params.subcommand,
    errorMeta: params.errorMeta
  })

  // ToolArgsError is always a genuine contract fault (never suppressed by message/details text)
  if (errName === 'ToolArgsError' || upperCode === 'TOOL_ARGS_ERROR') {
    return {
      shouldReport: true,
      category: 'tool_contract_error',
      severity: 'p1',
      errorCode: 'TOOL_ARGS_ERROR',
      summary: sanitizeIncidentString(
        `工具参数契约报错${params.toolName ? ` (${params.toolName})` : ''}: ${rawMsg || 'ToolArgsError'}`,
        300
      ),
      ...(cliErrorContext ? { cliErrorContext } : {})
    }
  }

  // Item #293 + recruiting-skills@611fc2d2: dead-PID self-healing pacing mutexes, non-blocking
  // doctor warnings, and single-candidate unknown-history skips (`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`,
  // `skipCandidate=true && accountBlocked=false`) must NEVER fire P0/P1 alerts or write_lock_stuck incidents.
  if (
    upperCode === 'STALE_PACING_LOCK_AUTO_RECLAIMABLE' ||
    isSelfHealingPacingLockReport(rawCode, rawMsg) ||
    isCandidateScopedSkipOrDoctorWarning(upperCode, params.errorMeta, params.details)
  ) {
    return null
  }

  if (
    upperCode === MULTI_DEVICE_COLLISION_SUSPECTED_CODE ||
    /\bMULTI_DEVICE_COLLISION_SUSPECTED\b/i.test(rawMsg)
  ) {
    return {
      shouldReport: true,
      category: 'platform_stop',
      severity: 'p1',
      errorCode: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
      summary: sanitizeIncidentString(
        `智联疑似多设备同号碰撞预警 (${params.platform ?? 'zhilian'} / ${MULTI_DEVICE_COLLISION_SUSPECTED_CODE}): ${rawMsg || '近 24 小时内检测到多次 401 强制踢线'}`,
        300
      ),
      ...(cliErrorContext ? { cliErrorContext } : {})
    }
  }

  if (
    upperCode === MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE ||
    /\bMULTI_ACCOUNT_STATE_DIR_COLLISION\b/i.test(rawMsg)
  ) {
    return {
      shouldReport: true,
      category: 'platform_stop',
      severity: 'p1',
      errorCode: MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE,
      summary: sanitizeIncidentString(
        `智联多账号状态目录混用碰撞预警 (${params.platform ?? 'zhilian'} / ${MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE}): ${rawMsg || '同一非隔离状态目录检测到多账号历史'}`,
        300
      ),
      ...(cliErrorContext ? { cliErrorContext } : {})
    }
  }

  // Write lock / unresolved request / account busy contention takes precedence over benign skip matching
  if (WRITE_LOCK_CODES.has(upperCode) || WRITE_LOCK_RE.test(rawMsg)) {
    const msgCodeMatch = WRITE_LOCK_RE.exec(rawMsg)?.[0]?.toUpperCase() ?? null
    const matchedCode = WRITE_LOCK_CODES.has(upperCode)
      ? upperCode
      : msgCodeMatch && WRITE_LOCK_CODES.has(msgCodeMatch)
        ? msgCodeMatch
        : 'ACCOUNT_LOCK_PRESENT'
    const severity: IncidentSeverity =
      matchedCode === 'UNRESOLVED_REQUESTS' || matchedCode === 'EXTERNAL_ACTION_UNKNOWN'
        ? 'p0'
        : 'p1'
    return {
      shouldReport: true,
      category: 'write_lock_stuck',
      severity,
      errorCode: matchedCode,
      summary: sanitizeIncidentString(
        `平台写锁或未决写入异常 (${params.platform ?? 'unknown'} / ${matchedCode}): ${rawMsg || matchedCode}`,
        300
      ),
      ...(cliErrorContext ? { cliErrorContext } : {})
    }
  }

  // JS runtime errors (TypeError / RangeError) are genuine faults; exitCode === 4 is universal
  // 4-platform unknown write state and must NEVER be suppressed as an expected business skip.
  const isJsRuntimeCrash = errName === 'TypeError' || errName === 'RangeError'
  const isUnknownWriteExit = params.exitCode === 4
  if (
    !isJsRuntimeCrash &&
    !isUnknownWriteExit &&
    isBenignNonFaultError(rawCode, rawMsg, params.details, params.errorMeta)
  ) {
    return null
  }

  // Network / DNS / CLI runtime / unexpected non-zero exit
  const isNetworkCode =
    GENUINE_CLI_FAULT_CODES.has(upperCode) ||
    TRANSPORT_CLI_FAULT_CODE_RE.test(upperCode) ||
    Boolean(cliErrorContext?.transportCategory) ||
    /\b(?:ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i.test(rawMsg)
  const isUnexpectedExit =
    typeof params.exitCode === 'number' &&
    params.exitCode !== 0 &&
    !/RISK_BLOCKED|PLATFORM_PAUSED|PLATFORM_STOPPED|ACCOUNT_ON_HOLD|RATE_LIMIT/i.test(
      `${upperCode} ${rawMsg}`
    )

  if (isNetworkCode || isUnexpectedExit || isJsRuntimeCrash) {
    const derivedCode =
      upperCode ||
      (/\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET)\b/i.exec(rawMsg)?.[1]?.toUpperCase() ??
        (typeof params.exitCode === 'number' ? `CLI_EXIT_${params.exitCode}` : 'TOOL_EXECUTION_ERROR'))
    const ctxParts: string[] = []
    const transportCause = cliErrorContext?.causeCode ?? cliErrorContext?.errorName
    if (cliErrorContext?.transportCategory && transportCause) {
      ctxParts.push(`${cliErrorContext.transportCategory}/${transportCause}`)
    } else if (cliErrorContext?.transportCategory) {
      ctxParts.push(cliErrorContext.transportCategory)
    } else if (transportCause) {
      ctxParts.push(transportCause)
    }
    if (cliErrorContext?.endpoint) ctxParts.push(`endpoint=${cliErrorContext.endpoint}`)
    if (typeof cliErrorContext?.httpStatus === 'number') ctxParts.push(`http=${cliErrorContext.httpStatus}`)
    if (cliErrorContext?.businessCode !== undefined) {
      ctxParts.push(`bizCode=${cliErrorContext.businessCode}`)
    }
    if (
      typeof cliErrorContext?.elapsedMs === 'number' &&
      typeof cliErrorContext?.timeoutMs === 'number'
    ) {
      ctxParts.push(`${cliErrorContext.elapsedMs}ms/${cliErrorContext.timeoutMs}ms`)
    } else if (typeof cliErrorContext?.elapsedMs === 'number') {
      ctxParts.push(`${cliErrorContext.elapsedMs}ms`)
    } else if (typeof cliErrorContext?.timeoutMs === 'number') {
      ctxParts.push(`timeout=${cliErrorContext.timeoutMs}ms`)
    }
    if (cliErrorContext?.stage) ctxParts.push(`stage=${cliErrorContext.stage}`)
    const ctxTag = ctxParts.length > 0 ? ` [${ctxParts.join(', ')}]` : ''
    const cleanBizMsg =
      typeof params.errorMeta?.businessMessage === 'string' && params.errorMeta.businessMessage.trim()
        ? sanitizeIncidentString(params.errorMeta.businessMessage.trim(), 120)
        : ''
    const bizMsgSuffix = cleanBizMsg && !rawMsg.includes(cleanBizMsg) ? ` (${cleanBizMsg})` : ''
    const labelPart = params.toolName
      ? ` (${params.toolName})`
      : cliErrorContext?.subcommand
        ? ` (${cliErrorContext.subcommand})`
        : ''
    const cooldownKeySuffix =
      derivedCode.endsWith('_BUSINESS_FAILURE') && cliErrorContext?.businessCode !== undefined
        ? `biz:${cliErrorContext.businessCode}${cliErrorContext.endpoint ? `:${cliErrorContext.endpoint}` : ''}`
        : null
    return {
      shouldReport: true,
      category: 'tool_contract_error',
      severity: 'p1',
      errorCode: derivedCode,
      summary: sanitizeIncidentString(
        `工具/CLI 执行异常${labelPart}${params.platform ? ` [${params.platform}]` : ''}${ctxTag}: ${derivedCode} ${rawMsg}${bizMsgSuffix}`,
        300
      ),
      ...(cliErrorContext ? { cliErrorContext } : {}),
      ...(cooldownKeySuffix ? { cooldownKeySuffix } : {})
    }
  }

  return null
}

function classifyPlatformStopJson(parsed: Record<string, unknown> | null): {
  code: string
  isSessionExpiryOnly: boolean
  severity: IncidentSeverity
} {
  const errObj =
    parsed?.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null
  const rawCode =
    (typeof parsed?.code === 'string' && parsed.code.trim()) ||
    (typeof parsed?.signal === 'string' && parsed.signal.trim()) ||
    (typeof errObj?.code === 'string' && errObj.code.trim()) ||
    'PLATFORM_STOPPED'
  const combined = `${rawCode} ${String(parsed?.reason ?? '')} ${String(parsed?.message ?? '')}`
  const hasRisk = PLATFORM_STOP_RISK_RE.test(combined)
  const hasSessionExpiry = PLATFORM_STOP_SESSION_EXPIRY_RE.test(combined)
  const isSessionExpiryOnly = !hasRisk && hasSessionExpiry
  return {
    code: sanitizeIncidentString(rawCode, 64),
    isSessionExpiryOnly,
    severity: isSessionExpiryOnly ? 'p1' : 'p0'
  }
}

interface NormalizedTicketRecord {
  id: string
  status: string
  failed: boolean
  errorCode: string | null
  errorSummary: string | null
  errorDetails?: unknown
  updatedAtMs: number
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return 0
}

function deriveTicketErrorCode(rawErrorText: string): string {
  const networkOrCode =
    /\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|EHOSTUNREACH|ToolArgsError|[A-Z][A-Z0-9_]{3,})\b/.exec(
      rawErrorText
    )
  if (networkOrCode?.[1]) {
    return sanitizeIncidentString(networkOrCode[1], 64)
  }
  return sanitizeIncidentString(rawErrorText, 64)
}

function extractTicketsFromJson(raw: unknown): NormalizedTicketRecord[] {
  const list: unknown[] = []
  if (Array.isArray(raw)) {
    list.push(...raw)
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (Array.isArray(obj.tickets)) list.push(...obj.tickets)
    else if (Array.isArray(obj.items)) list.push(...obj.items)
    else {
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          list.push({ id: k, ...(v as Record<string, unknown>) })
        }
      }
    }
  }
  const out: NormalizedTicketRecord[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const id = String(rec.id ?? rec.ticketId ?? rec.key ?? '').trim()
    if (!id) continue
    const endedObj =
      rec.ended && typeof rec.ended === 'object' && !Array.isArray(rec.ended)
        ? (rec.ended as Record<string, unknown>)
        : null
    const endedOutcome =
      typeof endedObj?.outcome === 'string' ? endedObj.outcome.trim().toLowerCase() : ''
    const status = String(rec.status ?? rec.state ?? endedOutcome ?? '')
      .trim()
      .toLowerCase()
    const errObj =
      rec.error && typeof rec.error === 'object' ? (rec.error as Record<string, unknown>) : null
    const stringError = typeof rec.error === 'string' ? rec.error.trim() : ''
    const failureReason = typeof rec.failureReason === 'string' ? rec.failureReason.trim() : ''
    const objErrorCode =
      (typeof errObj?.code === 'string' && errObj.code.trim()) ||
      (typeof errObj?.errorCode === 'string' && errObj.errorCode.trim()) ||
      ''
    const objErrorMessage = typeof errObj?.message === 'string' ? errObj.message.trim() : ''
    const explicitCode =
      (typeof rec.errorCode === 'string' && rec.errorCode.trim()) ||
      objErrorCode ||
      (typeof rec.code === 'string' && rec.code.trim()) ||
      (typeof rec.reason === 'string' && rec.reason.trim()) ||
      ''
    const rawDetail = stringError || failureReason || objErrorMessage
    const hasNonEmptyError = Boolean(stringError || failureReason || objErrorCode || objErrorMessage)
    const failed =
      status === 'failed' ||
      status === 'error' ||
      endedOutcome === 'failed' ||
      endedOutcome === 'error' ||
      hasNonEmptyError
    const rawErrCode = explicitCode || (rawDetail ? deriveTicketErrorCode(rawDetail) : null)
    const errorDetails = errObj?.details ?? rec.details ?? (errObj ?? undefined)
    const updatedAtMs = Math.max(
      parseTimestampMs(rec.failedAt),
      parseTimestampMs(rec.lastEventAt),
      parseTimestampMs(rec.updatedAt),
      parseTimestampMs(rec.finishedAt),
      parseTimestampMs(rec.createdAt)
    )
    out.push({
      id,
      status,
      failed,
      errorCode: rawErrCode ? sanitizeIncidentString(rawErrCode, 64) : null,
      errorSummary: rawDetail ? sanitizeIncidentString(rawDetail, 240) : null,
      ...(errorDetails !== undefined ? { errorDetails } : {}),
      updatedAtMs
    })
  }
  return out
}

export class IncidentReporter {
  private readonly configStore: ConfigStore
  private readonly explicitWorkbenchDir?: string
  private readonly explicitPlatformStateRoot?: string
  private readonly explicitTicketsFilePath?: string
  private readonly pluginVersion: string
  private readonly appVersion: string | null
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly now: () => number
  private readonly cooldownMs: number
  private readonly requestTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly staleLockThresholdMs: number
  private readonly isPidAlive: (pid: number) => boolean
  private readonly logger?: IncidentReporterOptions['logger']

  private readonly startedAtMs: number
  private readonly cooldownMap = new Map<string, number>()
  private readonly seenFailedTicketIds = new Set<string>()
  private readonly platformStopPresent = new Map<PlatformId, boolean>()
  private lastTicketsMtimeMs = -1
  private initializedBaseline = false
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private disposed = false

  constructor(options: IncidentReporterOptions) {
    this.configStore = options.configStore
    this.explicitWorkbenchDir = options.workbenchDir
    this.explicitPlatformStateRoot = options.platformStateRoot
    this.explicitTicketsFilePath = options.ticketsFilePath
    this.pluginVersion = options.pluginVersion ?? '0.1.0'
    this.appVersion = options.appVersion ?? process.env.DSH_APP_VERSION ?? null
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? Date.now
    this.cooldownMs = options.cooldownMs ?? DEFAULT_INCIDENT_COOLDOWN_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_INCIDENT_TIMEOUT_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_INCIDENT_POLL_MS
    this.staleLockThresholdMs = options.staleLockThresholdMs ?? DEFAULT_STALE_LOCK_THRESHOLD_MS
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.logger = options.logger
    this.startedAtMs = this.now()
  }

  private getWorkbenchDir(): string {
    return this.explicitWorkbenchDir ?? this.configStore.getWorkbenchDir()
  }

  private getPlatformStateRoot(): string {
    return this.explicitPlatformStateRoot ?? path.join(os.homedir(), '.local', 'state')
  }

  private getTicketsFilePath(): string {
    return this.explicitTicketsFilePath ?? path.join(os.homedir(), '.dsh', 'cache', 'bots', 'tickets.json')
  }

  private readRelayCredentials(): RelayHostCredentials | null {
    const envPath = path.join(this.getWorkbenchDir(), 'dshbots-relay.env')
    if (!fsSync.existsSync(envPath)) return null
    try {
      const parsed = parseSimpleEnvFile(fsSync.readFileSync(envPath, 'utf8'))
      const hostId = (parsed.TUNNEL_HOST_ID || parsed.RELAY_HOST_ID || '').trim().toLowerCase()
      const hostSecret = (parsed.TUNNEL_HOST_SECRET || parsed.RELAY_HOST_SECRET || '').trim()
      const publicBaseUrl = normalizeRelayPublicBaseUrl(parsed.TUNNEL_PUBLIC_BASE_URL ?? '', hostId)
      if (!hostId || !hostSecret || !publicBaseUrl) return null
      return { hostId, hostSecret, publicBaseUrl }
    } catch {
      return null
    }
  }

  private getPlatformStopPath(platform: PlatformId): string {
    return path.join(
      this.getPlatformStateRoot(),
      PLATFORM_STATE_DIR_NAMES[platform],
      'platform-stop.json'
    )
  }

  private async inspectPlatformStop(platform: PlatformId): Promise<{
    present: boolean
    code: string | null
    isSessionExpiryOnly: boolean
    severity: IncidentSeverity
  }> {
    const stopPath = this.getPlatformStopPath(platform)
    if (platform === 'zhilian') {
      const hrWorkspace =
        typeof this.configStore.getHrWorkspace === 'function'
          ? this.configStore.getHrWorkspace()
          : null
      const slotWorkspaces: string[] = []
      try {
        const allSlots = this.configStore.listAllAccountSlotsSync()
        for (const slot of allSlots.zhilian ?? []) {
          if (slot.workspaceDir) slotWorkspaces.push(slot.workspaceDir)
        }
      } catch {
        // Non-fatal
      }
      await autoHealZhilianFreeGreetFalseAlarmStop(path.dirname(stopPath), {
        platform: 'zhilian',
        workspaceDir: hrWorkspace,
        allowedReceiptRoots: slotWorkspaces,
        now: this.now
      }).catch(() => undefined)
    }
    try {
      const raw = await fs.readFile(stopPath, 'utf8')
      let parsed: Record<string, unknown> | null = null
      try {
        const obj = JSON.parse(raw) as unknown
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>
        }
      } catch {
        parsed = null
      }
      const classified = classifyPlatformStopJson(parsed)
      return {
        present: true,
        code: classified.code,
        isSessionExpiryOnly: classified.isSessionExpiryOnly,
        severity: classified.severity
      }
    } catch {
      return {
        present: false,
        code: null,
        isSessionExpiryOnly: false,
        severity: 'p1'
      }
    }
  }

  private async collectPlatformLockStateDirs(
    platform: PlatformId
  ): Promise<Array<{ dir: string; labelPrefix: string; workspaceDir: string | null }>> {
    const primaryOpDir = path.resolve(
      this.getPlatformStateRoot(),
      PLATFORM_STATE_DIR_NAMES[platform]
    )
    const dirs: Array<{ dir: string; labelPrefix: string; workspaceDir: string | null }> = []
    const seen = new Set<string>()
    const addDir = (rawDir: string, labelPrefix: string, workspaceDir: string | null) => {
      const resolved = path.resolve(expandHomeDirLocal(rawDir))
      if (seen.has(resolved)) return
      seen.add(resolved)
      dirs.push({ dir: resolved, labelPrefix, workspaceDir })
    }

    const fallbackHrWorkspace =
      typeof this.configStore.getHrWorkspace === 'function'
        ? this.configStore.getHrWorkspace()
        : null
    let platformSlots: Array<{ accountId: string; stateRoot?: string; workspaceDir?: string }> = []
    try {
      const allSlots = this.configStore.listAllAccountSlotsSync()
      platformSlots = allSlots[platform] ?? []
    } catch {
      // Non-fatal: fallback to default hrWorkspace & filesystem slots/ discovery below
    }
    const defaultSlot = platformSlots.find((slot) => slot.accountId === 'default')
    const primaryWorkspaceDir = defaultSlot?.workspaceDir ?? fallbackHrWorkspace

    addDir(primaryOpDir, '', primaryWorkspaceDir)

    // Secondary multi-account slots configured in ConfigStore
    for (const slot of platformSlots) {
      if (slot.stateRoot) {
        addDir(slot.stateRoot, `slots/${slot.accountId}`, slot.workspaceDir ?? primaryWorkspaceDir)
      }
    }

    // Fallback filesystem discovery under `<opDir>/slots/<slotId>/`
    try {
      const slotsParent = path.join(primaryOpDir, 'slots')
      const parentStat = await fs.lstat(slotsParent)
      if (!parentStat.isSymbolicLink() && parentStat.isDirectory()) {
        const slotEntries = await fs.readdir(slotsParent, { withFileTypes: true })
        for (const entry of slotEntries) {
          if (entry.isSymbolicLink() || !entry.isDirectory()) continue
          const matchedSlot = platformSlots.find((s) => s.accountId === entry.name)
          const slotWorkspaceDir =
            matchedSlot?.workspaceDir ??
            (fallbackHrWorkspace
              ? path.join(fallbackHrWorkspace, 'accounts', platform, entry.name)
              : null)
          addDir(path.join(slotsParent, entry.name), `slots/${entry.name}`, slotWorkspaceDir)
        }
      }
    } catch {
      // Missing slots/ dir is normal on single-account setups
    }

    // BOSS explicit env override (only when explicit test platformStateRoot is not overriding)
    if (
      platform === 'boss' &&
      !this.explicitPlatformStateRoot &&
      process.env.BOSS_OPERATIONS_STATE_DIR?.trim()
    ) {
      addDir(process.env.BOSS_OPERATIONS_STATE_DIR, 'env-boss-state', primaryWorkspaceDir)
    }

    // Zhilian per-account bound state directories from `account-state-bindings.json`
    if (platform === 'zhilian') {
      const baseDirsSnapshot = [...dirs]
      for (const base of baseDirsSnapshot) {
        const bindingsFile = path.join(base.dir, 'account-state-bindings.json')
        try {
          const bStat = await fs.lstat(bindingsFile)
          if (bStat.isSymbolicLink() || !bStat.isFile()) continue
          const raw = await fs.readFile(bindingsFile, 'utf8')
          const parsed = JSON.parse(raw) as unknown
          const boundDirs: string[] = []
          const boundSeen = new Set<string>()
          collectZhilianBoundStateDirs(parsed, base.dir, boundDirs, boundSeen)
          for (const boundDir of boundDirs) {
            const safeBaseName = path.basename(boundDir) || 'bound'
            const prefix = base.labelPrefix
              ? `${base.labelPrefix}/bound/${safeBaseName}`
              : `bound/${safeBaseName}`
            addDir(boundDir, prefix, base.workspaceDir)
          }
        } catch {
          // Missing or invalid account-state-bindings.json is normal
        }
      }
    }

    return dirs
  }

  private async inspectPlatformLocks(platform: PlatformId): Promise<{
    count: number
    deadPidCount: number
    staleLockFiles: string[]
    oldestLockAgeSec: number | null
  }> {
    const stateDirs = await this.collectPlatformLockStateDirs(platform)
    const lockTargets: Array<{ fullPath: string; redactedLabel: string }> = []
    const seenLockPaths = new Set<string>()
    const hex64FilePrefixRe = /^([a-f0-9]{64})\./i

    const registerLockTarget = (fullPath: string, redactedLabel: string) => {
      const resolved = path.resolve(fullPath)
      if (seenLockPaths.has(resolved)) return
      seenLockPaths.add(resolved)
      lockTargets.push({ fullPath: resolved, redactedLabel })
    }

    const scanDirForLocks = async (
      dirPath: string,
      relPrefix: string,
      options: {
        scanBossHexSubdirs?: boolean
        expectedBossJournalHash?: string | null
        expectedAccountSessionHash?: string | null
      } = {}
    ) => {
      let dirStat: fsSync.Stats
      try {
        dirStat = await fs.lstat(dirPath)
      } catch {
        return
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return

      let entries: fsSync.Dirent[]
      try {
        entries = await fs.readdir(dirPath, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const entryPath = path.join(dirPath, entry.name)
        if (isValidLockEntryName(entry.name)) {
          if (options.expectedAccountSessionHash) {
            const hexMatch = hex64FilePrefixRe.exec(entry.name)
            if (hexMatch && hexMatch[1]!.toLowerCase() !== options.expectedAccountSessionHash) {
              continue
            }
          }
          const shortName = formatRedactedLockSegment(entry.name)
          const label = relPrefix ? `${relPrefix}/${shortName}` : shortName
          registerLockTarget(entryPath, label)
          continue
        }
        if (options.scanBossHexSubdirs && entry.isDirectory() && HEX64_DIR_RE.test(entry.name)) {
          if (
            options.expectedBossJournalHash &&
            entry.name.toLowerCase() !== options.expectedBossJournalHash
          ) {
            continue
          }
          const bossAccountLock = path.join(entryPath, 'account.lock')
          try {
            const lockStat = await fs.lstat(bossAccountLock)
            if (!lockStat.isSymbolicLink()) {
              const shortDir = formatRedactedLockSegment(entry.name)
              const label = relPrefix
                ? `${relPrefix}/${shortDir}/account.lock`
                : `${shortDir}/account.lock`
              registerLockTarget(bossAccountLock, label)
            }
          } catch {
            // No account.lock in this hex subdir
          }
        }
      }
    }

    for (const candidate of stateDirs) {
      const expectedUserId = await resolvePlatformExpectedUserIdFromWorkspace(
        platform,
        candidate.workspaceDir
      )
      const expectedBossJournalHash =
        platform === 'boss' && expectedUserId
          ? computeBossAccountJournalHash(expectedUserId)
          : null
      const expectedAccountSessionHash = expectedUserId
        ? computePlatformAccountSessionHash(expectedUserId)
        : null

      await scanDirForLocks(candidate.dir, candidate.labelPrefix, {
        scanBossHexSubdirs: platform === 'boss',
        expectedBossJournalHash
      })
      const sessionsPrefix = candidate.labelPrefix
        ? `${candidate.labelPrefix}/account-sessions`
        : 'account-sessions'
      await scanDirForLocks(path.join(candidate.dir, 'account-sessions'), sessionsPrefix, {
        scanBossHexSubdirs: false,
        expectedAccountSessionHash
      })
    }

    const staleLockFiles: string[] = []
    const nowMs = this.now()
    let activeCount = 0
    let deadPidCount = 0
    let oldestAgeMs: number | null = null

    for (const target of lockTargets) {
      try {
        const stat = await fs.lstat(target.fullPath)
        if (stat.isSymbolicLink()) continue
        activeCount += 1
        const ageMs = Math.max(0, nowMs - stat.mtimeMs)
        if (oldestAgeMs === null || ageMs > oldestAgeMs) {
          oldestAgeMs = ageMs
        }

        let parsedPid: number | null = null
        if (stat.isDirectory()) {
          for (const metaName of ['owner.json', 'lock.json', 'pid']) {
            const metaPath = path.join(target.fullPath, metaName)
            try {
              const mStat = await fs.lstat(metaPath)
              if (mStat.isSymbolicLink() || !mStat.isFile()) continue
              const content = await fs.readFile(metaPath, 'utf8')
              const candidatePid = extractPidFromLockContent(content)
              if (candidatePid !== null) {
                parsedPid = candidatePid
                break
              }
            } catch {
              // Probe next candidate metadata file
            }
          }
        } else if (stat.isFile()) {
          try {
            const content = await fs.readFile(target.fullPath, 'utf8')
            parsedPid = extractPidFromLockContent(content)
          } catch {
            parsedPid = null
          }
        }

        let isDeadOrUnreadable = true
        if (parsedPid !== null) {
          if (this.isPidAlive(parsedPid)) {
            isDeadOrUnreadable = false
          } else {
            deadPidCount += 1
          }
        }

        if (isDeadOrUnreadable && ageMs >= this.staleLockThresholdMs) {
          staleLockFiles.push(target.redactedLabel)
        }
      } catch {
        // Lock disappeared concurrently
      }
    }

    return {
      count: activeCount,
      deadPidCount,
      staleLockFiles,
      oldestLockAgeSec: oldestAgeMs === null ? null : Math.floor(oldestAgeMs / 1000)
    }
  }

  private async readRecentFailedTickets(limit = 5): Promise<NormalizedTicketRecord[]> {
    const filePath = this.getTicketsFilePath()
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      return extractTicketsFromJson(parsed)
        .filter((t) => t.failed)
        .sort((a, b) => b.updatedAtMs - a.updatedAtMs)
        .slice(0, limit)
    } catch {
      return []
    }
  }

  /**
   * 100% local read-only sanitized diagnostics snapshot (zero Keychain, zero platform network calls).
   */
  async collectSanitizedDiagnostics(): Promise<SanitizedIncidentDiagnostics> {
    const platformStops = {} as Record<PlatformId, PlatformStopDiagSummary>
    const lockCounts = {} as Record<PlatformId, number>
    const lockPresence = {} as Record<PlatformId, boolean>
    const lockSummary = {} as Record<PlatformId, PlatformLockDiagSummary>

    await Promise.all(
      ALL_PLATFORMS.map(async (plat) => {
        if (this.configStore.isPlatformDisabledSync(plat)) {
          platformStops[plat] = {
            present: false,
            code: null,
            isSessionExpiryOnly: false
          }
          lockCounts[plat] = 0
          lockPresence[plat] = false
          lockSummary[plat] = {
            activeCount: 0,
            deadPidCount: 0,
            staleCount: 0,
            oldestLockAgeSec: null
          }
          return
        }
        const [stop, locks] = await Promise.all([
          this.inspectPlatformStop(plat),
          this.inspectPlatformLocks(plat)
        ])
        platformStops[plat] = {
          present: stop.present,
          code: stop.code,
          isSessionExpiryOnly: stop.isSessionExpiryOnly
        }
        lockCounts[plat] = locks.count
        lockPresence[plat] = locks.count > 0
        lockSummary[plat] = {
          activeCount: locks.count,
          deadPidCount: locks.deadPidCount,
          staleCount: locks.staleLockFiles.length,
          oldestLockAgeSec: locks.oldestLockAgeSec
        }
      })
    )

    const failedTickets = await this.readRecentFailedTickets(5)
    const recentFailedTicketCodes = failedTickets.map((t) => t.errorCode || 'BOT_TASK_FAILED')
    const relayConfigured = Boolean(this.readRelayCredentials())
    const zhilianSlotDir = path.join(this.getPlatformStateRoot(), PLATFORM_STATE_DIR_NAMES.zhilian)
    const zhilianSignals = this.configStore.isPlatformDisabledSync('zhilian')
      ? null
      : await inspectZhilianHealthSignals(zhilianSlotDir, { now: this.now }).catch(() => null)
    const zhilianHealth: ZhilianHealthDiagSummary | undefined = zhilianSignals
      ? {
          multiDeviceCollisionSuspected: Boolean(zhilianSignals.multiDeviceCollision),
          collision401Count24h: zhilianSignals.collision401Count24h,
          errorCircuitOpen: Boolean(zhilianSignals.errorCircuitOpen),
          errorCircuitCooldownUntil: zhilianSignals.errorCircuitOpen?.cooldownUntil ?? null
        }
      : undefined

    return sanitizeIncidentPayload({
      appVersion: this.appVersion,
      pluginVersion: this.pluginVersion,
      platformStops,
      lockCounts,
      lockPresence,
      lockSummary,
      ...(zhilianHealth ? { zhilianHealth } : {}),
      recentFailedTicketCodes,
      relayConfigured
    })
  }

  private async postToGateway(
    payload: IncidentReportPayload
  ): Promise<{ ok: boolean; incidentId: string | null; reason?: string }> {
    const creds = this.readRelayCredentials()
    if (!creds) {
      return { ok: false, incidentId: null, reason: 'relay_not_configured' }
    }
    const sanitized = sanitizeIncidentPayload(payload)
    const url = `${creds.publicBaseUrl}/incidents/report`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    timer.unref?.()
    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${creds.hostId}:${creds.hostSecret}`,
          'content-type': 'application/json; charset=utf-8'
        },
        body: JSON.stringify(sanitized),
        signal: controller.signal
      })
      if (!res.ok) {
        return { ok: false, incidentId: null, reason: `gateway_http_${res.status}` }
      }
      let body: Record<string, unknown> | null = null
      try {
        body = (await res.json()) as Record<string, unknown>
      } catch {
        body = null
      }
      const incidentId = typeof body?.incidentId === 'string' ? body.incidentId : null
      return { ok: true, incidentId }
    } catch {
      return { ok: false, incidentId: null, reason: 'gateway_unreachable' }
    } finally {
      clearTimeout(timer)
    }
  }

  private async enqueueOfflineFallback(payload: IncidentReportPayload): Promise<string> {
    const queueDir = path.join(this.getWorkbenchDir(), 'incident-queue')
    await fs.mkdir(queueDir, { recursive: true, mode: 0o700 })
    const localId = `local_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const filename = `${this.now()}-${localId}.json`
    const target = path.join(queueDir, filename)
    const sanitized = sanitizeIncidentPayload({ ...payload, localId })
    await fs.writeFile(target, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    await fs.chmod(target, 0o600).catch(() => undefined)
    // Trim oldest queue files if exceeding cap
    try {
      const files = (await fs.readdir(queueDir)).filter((f) => f.endsWith('.json')).sort()
      if (files.length > MAX_LOCAL_QUEUE_FILES) {
        const toDelete = files.slice(0, files.length - MAX_LOCAL_QUEUE_FILES)
        await Promise.all(
          toDelete.map((f) => fs.unlink(path.join(queueDir, f)).catch(() => undefined))
        )
      }
    } catch {
      // Ignore cleanup errors
    }
    return localId
  }

  /**
   * Non-blocking fire-and-forget automatic incident report with 30-min local cooldown dedup.
   * Never throws or disrupts recruiting execution.
   */
  async reportAuto(input: AutoIncidentInput): Promise<AutoIncidentReportResult> {
    if (this.disposed) return { sent: false, reason: 'disposed' }
    try {
      const nowMs = this.now()
      const fingerprint = `${input.category}:${input.platform ?? 'none'}:${input.errorCode ?? 'unknown'}${input.cooldownKeySuffix ? `:${input.cooldownKeySuffix}` : ''}`
      const lastAt = this.cooldownMap.get(fingerprint)
      if (lastAt !== undefined && nowMs - lastAt < this.cooldownMs) {
        return { sent: false, deduplicated: true, reason: 'cooldown' }
      }
      // Set cooldown eagerly to prevent concurrent bursts
      this.cooldownMap.set(fingerprint, nowMs)

      const baseDiagnostics =
        input.includeDiagnostics !== false ? await this.collectSanitizedDiagnostics() : undefined
      const diagnostics =
        baseDiagnostics && input.cliErrorContext
          ? { ...baseDiagnostics, cliErrorContext: input.cliErrorContext }
          : baseDiagnostics

      const payload: IncidentReportPayload = sanitizeIncidentPayload({
        schemaVersion: 1,
        source: 'auto',
        severity: input.severity,
        category: input.category,
        platform: input.platform ?? null,
        errorCode: input.errorCode ?? null,
        summary: sanitizeIncidentString(input.summary, 400),
        occurredAt: new Date(nowMs).toISOString(),
        ...(diagnostics ? { diagnostics } : {})
      })

      const res = await this.postToGateway(payload)
      if (!res.ok) {
        return { sent: false, reason: res.reason }
      }
      return { sent: true }
    } catch {
      return { sent: false, reason: 'unexpected_error' }
    }
  }

  notifyAuto(input: AutoIncidentInput): void {
    void this.reportAuto(input).catch(() => undefined)
  }

  /**
   * Passive hook for CLI execution results or thrown tool errors.
   * Filters out benign guards / expected business skips / busy waits / 404 checks.
   */
  reportToolOrCliFailure(params: {
    toolName?: string
    subcommand?: string | null
    platform?: PlatformId | null
    errorCode?: string | null
    errorMessage?: string | null
    errorName?: string | null
    exitCode?: number | null
    details?: unknown
    errorMeta?: CliErrorMeta | null
  }): void {
    if (params.platform && this.configStore.isPlatformDisabledSync(params.platform)) {
      return
    }
    const classified = classifyToolOrCliFault(params)
    if (!classified) return
    this.notifyAuto({
      severity: classified.severity,
      category: classified.category,
      platform: params.platform ?? null,
      errorCode: classified.errorCode,
      summary: classified.summary,
      ...(classified.cliErrorContext ? { cliErrorContext: classified.cliErrorContext } : {}),
      ...(classified.cooldownKeySuffix ? { cooldownKeySuffix: classified.cooldownKeySuffix } : {})
    })
  }

  /**
   * Manual one-click HR feedback report (0 cooldown; offline fallback queue on failure).
   */
  async reportManual(input: ManualIncidentReportInput = {}): Promise<ManualIncidentReportResult> {
    const nowMs = this.now()
    const tag = typeof input.tag === 'string' && input.tag.trim() ? sanitizeIncidentString(input.tag.trim(), 64) : ''
    const rawCategory =
      typeof input.category === 'string' && input.category.trim()
        ? sanitizeIncidentString(input.category.trim(), 64)
        : ''
    const userNote =
      typeof input.userNote === 'string' && input.userNote.trim()
        ? sanitizeIncidentString(input.userNote.trim(), 500)
        : null
    const summaryPrefix = tag || rawCategory || '一键报障'
    const summary = sanitizeIncidentString(
      userNote ? `HR 报障 [${summaryPrefix}]：${userNote}` : `HR 一键报障 [${summaryPrefix}]`,
      400
    )

    const diagnostics =
      input.includeDiagnostics !== false ? await this.collectSanitizedDiagnostics() : undefined

    const payload: IncidentReportPayload = sanitizeIncidentPayload({
      schemaVersion: 1,
      source: 'manual',
      severity: 'p1',
      category: 'manual_feedback',
      platform: null,
      errorCode: tag ? `MANUAL_${tag}` : 'MANUAL_FEEDBACK',
      summary,
      userNote,
      occurredAt: new Date(nowMs).toISOString(),
      ...(diagnostics ? { diagnostics } : {})
    })

    const res = await this.postToGateway(payload)
    if (res.ok) {
      return {
        delivered: true,
        queuedLocally: false,
        incidentId: res.incidentId,
        message: '已发送给技术支持排查，感谢反馈'
      }
    }

    let localId: string | null = null
    try {
      localId = await this.enqueueOfflineFallback(payload)
    } catch {
      localId = null
    }
    return {
      delivered: false,
      queuedLocally: Boolean(localId),
      incidentId: localId,
      message: '当前暂未连上公网中继，已在本地记录脱敏反馈，技术支持稍后可协助排查'
    }
  }

  /**
   * Captures initial baseline for platform-stop.json and tickets.json so startup never replays
   * pre-existing historical failures or pre-existing stop files.
   */
  async initializeBaseline(): Promise<void> {
    if (this.initializedBaseline || this.disposed) return
    this.initializedBaseline = true

    await Promise.all(
      ALL_PLATFORMS.map(async (plat) => {
        if (this.configStore.isPlatformDisabledSync(plat)) {
          this.platformStopPresent.set(plat, false)
          return
        }
        const stop = await this.inspectPlatformStop(plat)
        this.platformStopPresent.set(plat, stop.present)
      })
    )

    const ticketsPath = this.getTicketsFilePath()
    try {
      const stat = await fs.stat(ticketsPath)
      this.lastTicketsMtimeMs = stat.mtimeMs
      const raw = await fs.readFile(ticketsPath, 'utf8')
      const tickets = extractTicketsFromJson(JSON.parse(raw) as unknown)
      for (const t of tickets) {
        if (t.failed) {
          this.seenFailedTicketIds.add(t.id)
        }
      }
    } catch {
      // Missing tickets.json on startup is normal
    }
  }

  /**
   * Runs one passive scan cycle across:
   * - Trigger 2: new failed Bot tickets in tickets.json (created/updated after startup)
   * - Trigger 3: platform-stop.json absent -> present transitions across 4 platforms
   * - Trigger 4: stale dead-PID write locks (> 2 min) across 4 platforms
   */
  async scanOnce(): Promise<void> {
    if (this.disposed) return
    if (!this.initializedBaseline) {
      await this.initializeBaseline()
    }

    // Trigger 2: passive tickets.json check (mtime-gated)
    const ticketsPath = this.getTicketsFilePath()
    try {
      const stat = await fs.stat(ticketsPath)
      if (stat.mtimeMs !== this.lastTicketsMtimeMs) {
        this.lastTicketsMtimeMs = stat.mtimeMs
        const raw = await fs.readFile(ticketsPath, 'utf8')
        const tickets = extractTicketsFromJson(JSON.parse(raw) as unknown)
        for (const t of tickets) {
          if (!t.failed) continue
          if (this.seenFailedTicketIds.has(t.id)) continue
          this.seenFailedTicketIds.add(t.id)
          // Strictly skip historical failures whose timestamp is <= startup time
          if (t.updatedAtMs > 0 && t.updatedAtMs <= this.startedAtMs) {
            continue
          }
          const code = t.errorCode || 'BOT_TASK_FAILED'
          if (isBenignNonFaultError(code, t.errorSummary || code, t.errorDetails)) continue
          const detailSuffix =
            t.errorSummary && t.errorSummary !== code ? `: ${t.errorSummary}` : ''
          await this.reportAuto({
            severity: 'p1',
            category: 'bot_task_failed',
            platform: null,
            errorCode: code,
            summary: `Bot 任务执行失败 (${code})${detailSuffix}`
          })
        }
      }
    } catch {
      // Missing or invalid tickets.json is non-fatal
    }

    // Trigger 3 & Trigger 4: platform-stop transitions + stale dead-PID locks (skip disabled platforms)
    for (const plat of ALL_PLATFORMS) {
      if (this.configStore.isPlatformDisabledSync(plat)) {
        this.platformStopPresent.set(plat, false)
        continue
      }
      const stop = await this.inspectPlatformStop(plat)
      const wasPresent = this.platformStopPresent.get(plat) ?? false
      this.platformStopPresent.set(plat, stop.present)
      if (!wasPresent && stop.present) {
        await this.reportAuto({
          severity: stop.severity,
          category: 'platform_stop',
          platform: plat,
          errorCode: stop.code || 'PLATFORM_STOPPED',
          summary: stop.isSessionExpiryOnly
            ? `平台 ${plat} 因会话反复失效触发停止锁 (${stop.code || 'SESSION_INVALID'})`
            : `平台 ${plat} 触发风控暂停保护 (${stop.code || 'PLATFORM_STOPPED'})`
        })
      }

      const locks = await this.inspectPlatformLocks(plat)
      if (locks.staleLockFiles.length > 0) {
        const preview = locks.staleLockFiles.slice(0, 5).join(', ')
        const extra = locks.staleLockFiles.length > 5 ? ` 等 ${locks.staleLockFiles.length} 个` : ''
        await this.reportAuto({
          severity: 'p1',
          category: 'write_lock_stuck',
          platform: plat,
          errorCode: 'STALE_WRITE_LOCK',
          summary: `平台 ${plat} 检测到残留死锁文件 (${preview}${extra})`
        })
      }
    }
  }

  start(): void {
    if (this.disposed || this.pollTimer) return
    void this.initializeBaseline().catch(() => undefined)
    if (this.pollIntervalMs > 0) {
      this.pollTimer = setInterval(() => {
        void this.scanOnce().catch((err) => {
          this.logger?.warn?.(
            `[incident-reporter] passive scan error: ${err instanceof Error ? err.message : String(err)}`
          )
        })
      }, this.pollIntervalMs)
      this.pollTimer.unref?.()
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }
}

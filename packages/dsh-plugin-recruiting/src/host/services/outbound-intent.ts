import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import { RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE } from './cold-start-turn-guard.js'

export interface OutboundIntent {
  action: string
  input?: Record<string, unknown>
  requestId: string
  explicit: boolean
  aliasRequestIds?: string[]
}

export type OutboundIntentResolution =
  | 'confirmed'
  | 'dispatched_unverified'
  | 'released_zero_write'

export interface ObserveOutboundIntentInput {
  platform: PlatformId
  ok: boolean
  exitCode: number
  signalCategory?: string | null
  errorCode?: string | null
  payload?: Record<string, unknown> | null
  data: unknown
  workspaceDir?: string
}

export interface OutboundIntentClaim {
  abandon: () => Promise<void>
  markUnverified: () => Promise<'dispatched_unverified'>
  observe: (input: ObserveOutboundIntentInput) => Promise<OutboundIntentResolution>
}

const MAX_SAVED_RECEIPT_BYTES = 10 * 1024 * 1024
const MAX_NESTED_SCAN_DEPTH = 20
const VALID_OUTBOUND_REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,160}$/

const FAIL_CLOSED_OUTCOMES = new Set([
  'unknown',
  'unknown-do-not-resubmit',
  'unknown_until_reconciled',
  'submitted_or_unknown',
  'submitted',
  'dispatching',
  'dispatched',
  'pending',
  'confirmed',
  'success',
  'succeeded',
  'sent',
  'executed',
  'completed',
  'ok',
  'replayed',
  'rejected',
  'accepted',
  'request-accepted-awaiting-candidate',
  'platform-rejected',
  'partial',
  'uploaded'
])

const FAIL_CLOSED_STATUSES = new Set([
  'unknown',
  'submitted_or_unknown',
  'submitted',
  'dispatching',
  'dispatched',
  'pending',
  'confirmed',
  'success',
  'succeeded',
  'sent',
  'executed',
  'completed',
  'ok',
  'replayed',
  'rejected',
  'accepted',
  'partial',
  'uploaded'
])

const ALLOWED_ZERO_WRITE_OUTCOMES = new Set([
  'blocked-before-send',
  'failed-no-effect',
  'failed_no_effect',
  'rejected_no_change',
  'rejected-no-change',
  'blocked',
  'failed',
  'failure'
])

const ALLOWED_ZHILIAN_ZERO_WRITE_OUTCOMES = new Set([
  'blocked-before-send',
  'failed-no-effect',
  'failed_no_effect',
  'rejected_no_change',
  'rejected-no-change'
])

const ALLOWED_ZERO_WRITE_STATUSES = new Set([
  'blocked',
  'failed',
  'failure',
  'blocked-before-send',
  'failed-no-effect',
  'failed_no_effect',
  'rejected_no_change',
  'rejected-no-change'
])

const FAIL_CLOSED_ERROR_CODES = new Set([
  'CLI_TIMEOUT',
  'CLI_ABORTED',
  'CLI_EXECUTION_ERROR',
  'NODE_NOT_FOUND',
  'INTERNAL_ERROR',
  'WRITE_OUTCOME_UNKNOWN',
  'EXTERNAL_ACTION_UNKNOWN',
  'LIEPIN_WRITE_UNKNOWN',
  'FIFTYONEJOB_WRITE_UNKNOWN',
  'ZHIYU_WRITE_UNKNOWN',
  'ACTION_RESULT_UNCONFIRMED',
  'RECONCILIATION_REQUIRED',
  'PRIOR_CONTACT_RESULT_REQUIRES_RECONCILIATION',
  'PRIOR_NATIVE_REQUEST_REQUIRES_RECONCILIATION',
  'PRIOR_RESULT_REQUIRES_RECONCILIATION',
  'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
  'ACCOUNT_ACTION_UNRESOLVED',
  'LEDGER_REPLAY_REQUIRED',
  'LEDGER_COMMITTED_EXPORT_PENDING',
  'LEDGER_EXPORT_PENDING',
  'PLATFORM_REJECTED',
  'RETRY_DUPLICATE_OUTBOUND_BLOCKED'
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isValidOutboundRequestId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    VALID_OUTBOUND_REQUEST_ID_RE.test(value) &&
    !value.includes('..')
  )
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function businessKey(intent: OutboundIntent): string {
  const input = intent.input ?? {}
  const sources = [input, input.candidate, input.conversation].filter(
    (x): x is Record<string, unknown> => !!x && typeof x === 'object'
  )
  const read = (...keys: string[]): string => {
    for (const key of keys) {
      for (const source of sources) {
        const v = source[key]
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim()
      }
    }
    return ''
  }
  const peer = read(
    'uid',
    'userId',
    'geekId',
    'candidateId',
    'candidateRef',
    'resumeNumber',
    'conversationId',
    'securityId',
    'userMasterId',
    'resumeId',
    'sessionId',
    'friendId'
  )
  const job = read('jobId', 'jobNumber', 'encryptJobId', 'roleKey', 'jobName')
  const text = read('message', 'text', 'greetingText', 'template')
  const plan = read('plan')
  const reference = read('messageId', 'invitationId', 'sourceMessageId', 'roundId')
  if (!peer && !plan && !intent.explicit) {
    throw Object.assign(new Error('无法确定外发对象，请先核对原请求。'), { code: 'OUTBOUND_INTENT_UNRESOLVED' })
  }
  return digest([peer, job, text, reference, plan && path.resolve(plan), !peer && !plan ? intent.requestId : ''])
}

/**
 * Bounded recursive fail-closed scanner over receipt/data payloads: rejects ANY top-level or
 * nested non-empty (or non-array) `steps`, ANY purchase/checkout execution flag, ANY partial
 * flag, or ANY write/submission/confirmation evidence.
 */
function hasNestedFailClosedEvidence(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  inBeforeHistory = false
): boolean {
  if (value === null || value === undefined || typeof value !== 'object') return false
  if (depth > MAX_NESTED_SCAN_DEPTH) return true
  if (seen.has(value)) return false
  seen.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasNestedFailClosedEvidence(item, depth + 1, seen, inBeforeHistory)) return true
    }
    return false
  }

  const node = value as Record<string, unknown>
  if (node.effectConfirmed === true) return true
  if (node.platformAccepted === true) return true
  if (node.hasSubmission === true) return true
  if (node.messageSent === true) return true
  if (node.sent === true) return true
  if (node.executed === true) return true
  if (node.confirmed === true) return true
  if (node.replayed === true) return true
  if (node.notSent === false) return true
  if (node.do1Acknowledged === true) return true
  if (node.dispatched === true) return true
  if (!inBeforeHistory && node.partial === true) return true
  for (const checkoutKey of [
    'cashPurchaseExecuted',
    'checkoutFallbackExecuted',
    'existingSearchCardCheckoutExecuted',
    'paymentExecuted'
  ] as const) {
    if (
      Object.hasOwn(node, checkoutKey) &&
      node[checkoutKey] !== undefined &&
      node[checkoutKey] !== false
    ) {
      return true
    }
  }
  if (node.writeResponse !== undefined && node.writeResponse !== null) return true
  if (node.steps !== undefined && node.steps !== null) {
    if (!Array.isArray(node.steps) || node.steps.length > 0) return true
  }

  for (const [key, child] of Object.entries(node)) {
    const childInBeforeHistory = inBeforeHistory || (depth <= 1 && key === 'beforeHistory')
    if (
      child &&
      typeof child === 'object' &&
      hasNestedFailClosedEvidence(child, depth + 1, seen, childInBeforeHistory)
    ) {
      return true
    }
  }
  return false
}

function hasReceiptContainerFailClosedSignal(
  obj: Record<string, unknown> | null,
  options?: { allowMarkReadFailed?: boolean; strictZhilianOutcomes?: boolean }
): boolean {
  if (!obj) return false
  if (hasNestedFailClosedEvidence(obj)) return true
  const containers: Array<Record<string, unknown>> = [obj]
  for (const key of [
    'result',
    'details',
    'receipt',
    'data',
    'execution',
    'attempt',
    'meta',
    'error'
  ] as const) {
    const nested = obj[key]
    if (isPlainRecord(nested)) containers.push(nested)
  }
  for (const c of containers) {
    if (Object.hasOwn(c, 'effectConfirmed') && c.effectConfirmed !== undefined && c.effectConfirmed !== false) {
      return true
    }
    if (Object.hasOwn(c, 'outcome') && c.outcome !== undefined && c.outcome !== null) {
      if (typeof c.outcome !== 'string') return true
      const normalizedOutcome = c.outcome.trim().toLowerCase()
      if (FAIL_CLOSED_OUTCOMES.has(normalizedOutcome)) return true
      if (options?.allowMarkReadFailed === true && normalizedOutcome === 'mark-read-failed') {
        // Permitted only for idempotent mark-read retry out-path check
      } else if (options?.strictZhilianOutcomes === true) {
        if (!ALLOWED_ZHILIAN_ZERO_WRITE_OUTCOMES.has(normalizedOutcome)) return true
      } else if (!ALLOWED_ZERO_WRITE_OUTCOMES.has(normalizedOutcome)) {
        return true
      }
    }
    if (Object.hasOwn(c, 'status') && c.status !== undefined && c.status !== null) {
      if (typeof c.status !== 'string') return true
      const normalizedStatus = c.status.trim().toLowerCase()
      if (FAIL_CLOSED_STATUSES.has(normalizedStatus)) return true
      if (options?.allowMarkReadFailed === true && normalizedStatus === 'mark_read_failed') {
        // Permitted only for idempotent mark-read retry out-path check
      } else if (!ALLOWED_ZERO_WRITE_STATUSES.has(normalizedStatus)) {
        return true
      }
    }
    if (
      Object.hasOwn(c, 'reconciledOutcome') &&
      c.reconciledOutcome !== undefined &&
      c.reconciledOutcome !== null
    ) {
      if (
        typeof c.reconciledOutcome !== 'string' ||
        c.reconciledOutcome.trim().toLowerCase() !== 'confirmed_not_sent'
      ) {
        return true
      }
    }
  }
  return false
}

export function hasZhilianZeroWriteContradiction(obj: Record<string, unknown> | null): boolean {
  return hasReceiptContainerFailClosedSignal(obj, { strictZhilianOutcomes: true })
}

/**
 * Verifies a Zhilian CLI receipt object proves 100% pre-send zero-effect:
 * strictly bound to `expectedRequestId`, `outcome` is `"blocked-before-send"` or
 * `"failed-no-effect"`, `effectConfirmed === false`, `steps` is an empty array (and no
 * nested `steps`), and no write response / checkout / purchase / partial / acceptance occurred.
 */
export function isProvenZhilianZeroWriteReceipt(
  obj: Record<string, unknown> | null,
  expectedRequestId: string,
  options?: { allowMarkReadFailed?: boolean }
): boolean {
  if (!obj || !isValidOutboundRequestId(expectedRequestId)) return false
  if (
    hasReceiptContainerFailClosedSignal(obj, {
      allowMarkReadFailed: options?.allowMarkReadFailed === true,
      strictZhilianOutcomes: true
    })
  ) {
    return false
  }
  if (typeof obj.requestId !== 'string' || obj.requestId !== expectedRequestId) return false
  const outcome = typeof obj.outcome === 'string' ? obj.outcome.trim().toLowerCase() : ''
  if (
    options?.allowMarkReadFailed === true &&
    outcome === 'mark-read-failed' &&
    obj.effectConfirmed === false
  ) {
    return true
  }
  if (outcome !== 'blocked-before-send' && outcome !== 'failed-no-effect') return false
  if (obj.effectConfirmed !== false) return false
  if (!Array.isArray(obj.steps) || obj.steps.length !== 0) return false
  return true
}

/**
 * Safely reads a CLI-saved JSON receipt file ONLY when it is a regular non-symlink file inside
 * one of `allowedRoots`, within size bounds, valid JSON, and strictly matching `expectedRequestId`.
 */
export async function readVerifiedSavedReceipt(
  savedPath: unknown,
  allowedRoots: readonly string[],
  expectedRequestId: string
): Promise<Record<string, unknown> | null> {
  if (!isValidOutboundRequestId(expectedRequestId)) return null
  if (typeof savedPath !== 'string' || !savedPath.trim()) return null
  const cleanPath = savedPath.trim()
  const roots = allowedRoots.filter((r) => typeof r === 'string' && r.trim().length > 0)
  if (roots.length === 0) return null
  const candidatePath = path.isAbsolute(cleanPath) ? cleanPath : path.resolve(roots[0], cleanPath)
  try {
    const stat = await fs.lstat(candidatePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SAVED_RECEIPT_BYTES) {
      return null
    }
    const realFile = await fs.realpath(candidatePath)
    let insideAllowedRoot = false
    for (const rootDir of roots) {
      try {
        const realRoot = await fs.realpath(rootDir)
        const rel = path.relative(realRoot, realFile)
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          insideAllowedRoot = true
          break
        }
      } catch {
        // Ignore nonexistent root candidate
      }
    }
    if (!insideAllowedRoot) return null
    const parsed = JSON.parse(await fs.readFile(realFile, 'utf8')) as unknown
    if (!isPlainRecord(parsed)) return null
    if (typeof parsed.requestId !== 'string' || parsed.requestId !== expectedRequestId) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export async function isVerifiedZhilianZeroWriteReceiptFile(
  receiptPath: string,
  allowedRoots: readonly string[],
  expectedRequestId: string,
  options?: { allowMarkReadFailed?: boolean }
): Promise<boolean> {
  const parsed = await readVerifiedSavedReceipt(receiptPath, allowedRoots, expectedRequestId)
  if (!parsed) return false
  return isProvenZhilianZeroWriteReceipt(parsed, expectedRequestId, options)
}

/**
 * Verifies an existing Zhilian `zhilian-operations/.../requests/<requestId>.json` file is
 * strictly a non-symlink regular file proving terminal zero-write (`failed_no_effect` with
 * `notSent === true` and strict `requestId` binding, or `rejected_no_change` with zero writes),
 * including verifying any referenced `result` / `resultFile` receipt JSON.
 */
export async function isProvenZhilianZeroWriteRequestFile(
  requestFilePath: string,
  allowedRoots: readonly string[],
  expectedRequestId: string
): Promise<boolean> {
  if (!isValidOutboundRequestId(expectedRequestId)) return false
  try {
    const stat = await fs.lstat(requestFilePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SAVED_RECEIPT_BYTES) {
      return false
    }
    const parsed = JSON.parse(await fs.readFile(requestFilePath, 'utf8')) as unknown
    if (!isPlainRecord(parsed)) return false
    if (hasReceiptContainerFailClosedSignal(parsed, { strictZhilianOutcomes: true })) {
      return false
    }
    const status = typeof parsed.status === 'string' ? parsed.status.trim().toLowerCase() : ''
    if (status === 'failed_no_effect') {
      if (parsed.notSent !== true) return false
      if (typeof parsed.requestId !== 'string' || parsed.requestId !== expectedRequestId) {
        return false
      }
    } else if (status === 'rejected_no_change') {
      if (parsed.notSent === false) return false
      if (typeof parsed.requestId !== 'string' || parsed.requestId !== expectedRequestId) {
        return false
      }
    } else {
      return false
    }

    for (const refKey of ['result', 'resultFile'] as const) {
      if (Object.hasOwn(parsed, refKey) && parsed[refKey] !== undefined && parsed[refKey] !== null) {
        const refReceipt = await readVerifiedSavedReceipt(
          parsed[refKey],
          allowedRoots,
          expectedRequestId
        )
        if (!refReceipt) return false
        if (!isProvenZhilianZeroWriteReceipt(refReceipt, expectedRequestId)) return false
      }
    }
    return true
  } catch {
    return false
  }
}

export async function hasOutboundIntentIdRecord(
  root: string,
  slot: string,
  action: string,
  requestId: string
): Promise<boolean> {
  const dir = path.join(root, '.workbench', 'outbound-intents', digest([slot, action]))
  const byId = path.join(dir, 'id-' + digest(requestId))
  try {
    await fs.lstat(byId)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

function isProvenBossZeroWriteReceipt(
  obj: Record<string, unknown> | null,
  expectedRequestId: string
): boolean {
  if (!obj || !isValidOutboundRequestId(expectedRequestId)) return false
  if (hasReceiptContainerFailClosedSignal(obj)) return false
  if (typeof obj.requestId !== 'string' || obj.requestId !== expectedRequestId) return false
  if (isProvenZhilianZeroWriteReceipt(obj, expectedRequestId)) return true
  const outcome = typeof obj.outcome === 'string' ? obj.outcome.trim().toLowerCase() : ''
  // BOSS operations.mjs / journal.mjs definitive pre-send failure
  if (
    (outcome === 'failure' || outcome === 'failed-no-effect' || outcome === 'blocked-before-send') &&
    obj.definitiveNoEffect === true &&
    obj.notSent === true &&
    obj.platformAccepted === false
  ) {
    return true
  }
  // BOSS operations.mjs pre-journal preflight block (returns `preflight` object before journal/writeAction)
  if (
    obj.mode === 'execute' &&
    outcome === 'blocked' &&
    obj.ok === false &&
    obj.businessOk !== true &&
    isPlainRecord(obj.preflight)
  ) {
    return true
  }
  return false
}

function isProvenLiepinOr51jobZeroWriteReceipt(
  obj: Record<string, unknown> | null,
  expectedRequestId: string
): boolean {
  if (!obj || !isValidOutboundRequestId(expectedRequestId)) return false
  if (hasReceiptContainerFailClosedSignal(obj)) return false
  if (typeof obj.requestId !== 'string' || obj.requestId !== expectedRequestId) return false
  if (isProvenZhilianZeroWriteReceipt(obj, expectedRequestId)) return true
  const inner = isPlainRecord(obj.result) ? obj.result : null
  const status = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : ''
  const outcome = typeof obj.outcome === 'string' ? obj.outcome.trim().toLowerCase() : ''
  const isBlockedOrFailed =
    status === 'blocked' ||
    status === 'failed' ||
    outcome === 'blocked-before-send' ||
    outcome === 'failed-no-effect'
  if (!isBlockedOrFailed) return false
  return obj.notSent === true || inner?.notSent === true
}

function isConfirmedWriteReceipt(
  dataObj: Record<string, unknown> | null,
  expectedRequestId: string
): boolean {
  if (!dataObj || !isValidOutboundRequestId(expectedRequestId)) return false
  if (typeof dataObj.requestId !== 'string' || dataObj.requestId !== expectedRequestId) {
    return false
  }
  const status = typeof dataObj.status === 'string' ? dataObj.status.trim().toLowerCase() : ''
  const outcome = typeof dataObj.outcome === 'string' ? dataObj.outcome.trim().toLowerCase() : ''
  const reason = typeof dataObj.reason === 'string' ? dataObj.reason.trim().toLowerCase() : ''
  if (status === 'confirmed') return true
  if (
    outcome === 'confirmed' ||
    outcome === 'success' ||
    outcome === 'request-accepted-awaiting-candidate'
  ) {
    return true
  }
  if (outcome === 'accepted' && dataObj.platformAccepted === true) return true
  if (dataObj.effectConfirmed === true) return true
  if (
    dataObj.skipped === true &&
    (outcome === 'existing-session-skip' ||
      outcome === 'attachment-present-or-requested-skip' ||
      reason === 'existing-session' ||
      reason === 'attachment-present-or-requested-skip')
  ) {
    return true
  }
  return false
}

/**
 * Classifies a completed outbound CLI execution across all 4 platforms (`boss`, `zhilian`,
 * `liepin`, `51job`) into a strict fail-closed tombstone state (`confirmed` or
 * `dispatched_unverified`) OR `released_zero_write` ONLY when the CLI receipt proves 100%
 * pre-send zero-effect with positive strict `requestId` binding across BOTH the envelope
 * and any referenced `data.saved` receipt file.
 */
export async function classifyOutboundIntentObservation(
  input: ObserveOutboundIntentInput,
  expectedRequestId: string,
  allowedRoots: readonly string[]
): Promise<OutboundIntentResolution> {
  if (!isValidOutboundRequestId(expectedRequestId)) return 'dispatched_unverified'
  const dataObj = isPlainRecord(input.data) ? input.data : null
  if (input.ok) {
    return input.exitCode === 0 && isConfirmedWriteReceipt(dataObj, expectedRequestId)
      ? 'confirmed'
      : 'dispatched_unverified'
  }

  // Global fail-closed preconditions: NEVER release on partial/unknown/ambiguous/crash/timeout.
  if (input.exitCode !== 1 && input.exitCode !== 3) return 'dispatched_unverified'
  if (input.signalCategory === 'unknown_write_state' || input.signalCategory === 'success') {
    return 'dispatched_unverified'
  }
  const payload = isPlainRecord(input.payload) ? input.payload : null
  if (!payload || payload.ok !== false || payload.partial === true) {
    return 'dispatched_unverified'
  }
  if (hasReceiptContainerFailClosedSignal(payload)) {
    return 'dispatched_unverified'
  }
  const envelopeStatus =
    typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : ''
  if (envelopeStatus !== 'blocked' && envelopeStatus !== 'failed') {
    return 'dispatched_unverified'
  }
  if (
    Object.hasOwn(payload, 'requestId') &&
    payload.requestId !== undefined &&
    payload.requestId !== expectedRequestId
  ) {
    return 'dispatched_unverified'
  }
  if (
    Object.hasOwn(payload, 'steps') &&
    payload.steps !== undefined &&
    payload.steps !== null &&
    (!Array.isArray(payload.steps) || payload.steps.length > 0)
  ) {
    return 'dispatched_unverified'
  }
  const payloadMeta = isPlainRecord(payload.meta) ? payload.meta : null
  if (payloadMeta?.partial === true || hasNestedFailClosedEvidence(payloadMeta)) {
    return 'dispatched_unverified'
  }
  const retryPolicy =
    typeof payload.retryPolicy === 'string' ? payload.retryPolicy.trim().toLowerCase() : ''
  if (retryPolicy === 'reconcile-only') return 'dispatched_unverified'

  const normalizedErrCode =
    typeof input.errorCode === 'string' ? input.errorCode.trim().toUpperCase() : ''
  if (normalizedErrCode && FAIL_CLOSED_ERROR_CODES.has(normalizedErrCode)) {
    return 'dispatched_unverified'
  }

  const errorObj = isPlainRecord(payload.error) ? payload.error : null
  if (hasNestedFailClosedEvidence(errorObj)) return 'dispatched_unverified'
  if (
    errorObj &&
    Object.hasOwn(errorObj, 'requestId') &&
    errorObj.requestId !== undefined &&
    errorObj.requestId !== expectedRequestId
  ) {
    return 'dispatched_unverified'
  }

  if (!dataObj) return 'dispatched_unverified'
  if (hasReceiptContainerFailClosedSignal(dataObj)) return 'dispatched_unverified'
  if (typeof dataObj.requestId !== 'string' || dataObj.requestId !== expectedRequestId) {
    return 'dispatched_unverified'
  }
  const innerResult = isPlainRecord(dataObj.result) ? dataObj.result : null
  if (
    innerResult &&
    Object.hasOwn(innerResult, 'requestId') &&
    innerResult.requestId !== undefined &&
    innerResult.requestId !== expectedRequestId
  ) {
    return 'dispatched_unverified'
  }

  // Whenever `data.saved` is present, it MUST resolve safely to a verified regular file inside
  // `allowedRoots`, parse cleanly, strictly match `expectedRequestId`, and carry zero fail-closed evidence.
  let savedReceipt: Record<string, unknown> | null = null
  if (Object.hasOwn(dataObj, 'saved') && dataObj.saved !== undefined && dataObj.saved !== null) {
    if (typeof dataObj.saved !== 'string' || !dataObj.saved.trim()) {
      return 'dispatched_unverified'
    }
    savedReceipt = await readVerifiedSavedReceipt(dataObj.saved, allowedRoots, expectedRequestId)
    if (!savedReceipt || hasReceiptContainerFailClosedSignal(savedReceipt)) {
      return 'dispatched_unverified'
    }
  }

  // Platform-specific authoritative zero-write receipt proofs (strictly NO `meta.network === false` shortcut)
  if (input.platform === 'zhilian') {
    if (savedReceipt) {
      if (!isProvenZhilianZeroWriteReceipt(savedReceipt, expectedRequestId)) {
        return 'dispatched_unverified'
      }
      // If inline `dataObj` also reports an outcome, it must agree with zero-write proof too.
      if (
        Object.hasOwn(dataObj, 'outcome') &&
        dataObj.outcome !== undefined &&
        !isProvenZhilianZeroWriteReceipt(dataObj, expectedRequestId)
      ) {
        return 'dispatched_unverified'
      }
      // Require positive requestId binding on inline dataObj too when present (or via verified savedReceipt)
      if (
        Object.hasOwn(dataObj, 'requestId') &&
        dataObj.requestId !== expectedRequestId
      ) {
        return 'dispatched_unverified'
      }
      return 'released_zero_write'
    }
    if (isProvenZhilianZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'released_zero_write'
    }
    return 'dispatched_unverified'
  }

  if (input.platform === 'boss') {
    if (!isProvenBossZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'dispatched_unverified'
    }
    if (savedReceipt && !isProvenBossZeroWriteReceipt(savedReceipt, expectedRequestId)) {
      return 'dispatched_unverified'
    }
    return 'released_zero_write'
  }

  if (input.platform === 'liepin' || input.platform === '51job') {
    if (!isProvenLiepinOr51jobZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'dispatched_unverified'
    }
    if (savedReceipt && !isProvenLiepinOr51jobZeroWriteReceipt(savedReceipt, expectedRequestId)) {
      return 'dispatched_unverified'
    }
    return 'released_zero_write'
  }

  return 'dispatched_unverified'
}

// The initial exclusive create is the decision point, shared by processes. Even a torn or
// unreadable receipt remains a stop signal. No expiration, lock repair or automatic resend.
// Only the owning invocation may release its own claim when the CLI receipt proves 100%
// pre-send zero-effect.
export async function claimOutboundIntent(
  root: string,
  slot: string,
  intent: OutboundIntent
): Promise<OutboundIntentClaim> {
  const dir = path.join(root, '.workbench', 'outbound-intents', digest([slot, intent.action]))
  const file = path.join(dir, businessKey(intent) + '.json')
  const receipt = { version: 1, requestId: intent.requestId, createdAt: Date.now(), status: 'pending' }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const exclusive = async (target: string) => {
    try {
      await fs.writeFile(target, JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      throw Object.assign(new Error('已有相同外发意图，未重复执行。请核对原单结果。'), {
        code: RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE
      })
    }
  }
  await exclusive(file)
  const idTargets: string[] = []
  if (intent.explicit) {
    const seenIds = new Set<string>([intent.requestId])
    idTargets.push(path.join(dir, 'id-' + digest(intent.requestId)))
    if (Array.isArray(intent.aliasRequestIds)) {
      for (const aliasId of intent.aliasRequestIds) {
        if (isValidOutboundRequestId(aliasId) && !seenIds.has(aliasId)) {
          seenIds.add(aliasId)
          idTargets.push(path.join(dir, 'id-' + digest(aliasId)))
        }
      }
    }
  }
  const unlinkIgnoreMissing = async (target: string) => {
    try {
      await fs.unlink(target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  const createdIdTargets: string[] = []
  const abandon = async () => {
    for (const target of createdIdTargets) {
      await unlinkIgnoreMissing(target)
    }
    await unlinkIgnoreMissing(file)
  }
  if (intent.explicit) {
    for (const target of idTargets) {
      try {
        await exclusive(target)
        createdIdTargets.push(target)
      } catch (error) {
        // This invocation owns only the files it just created, never any pre-existing ID file.
        for (const created of createdIdTargets) {
          await unlinkIgnoreMissing(created)
        }
        await unlinkIgnoreMissing(file)
        throw error
      }
    }
  }
  const writeStatus = async (status: 'confirmed' | 'dispatched_unverified') => {
    const serialized = JSON.stringify({ ...receipt, status })
    const replaceAtomic = async (target: string) => {
      const tmp = target + '.' + randomUUID()
      await fs.writeFile(tmp, serialized, { flag: 'wx', mode: 0o600, flush: true })
      await fs.rename(tmp, target)
    }
    await replaceAtomic(file)
    for (const target of createdIdTargets) {
      await replaceAtomic(target)
    }
  }
  return {
    abandon,
    async markUnverified() {
      await writeStatus('dispatched_unverified')
      return 'dispatched_unverified'
    },
    async observe(input: ObserveOutboundIntentInput) {
      const allowedRoots = input.workspaceDir ? [input.workspaceDir, root] : [root]
      const resolution = await classifyOutboundIntentObservation(
        input,
        receipt.requestId,
        allowedRoots
      )
      if (resolution === 'released_zero_write') {
        await abandon()
        return 'released_zero_write'
      }
      await writeStatus(resolution)
      return resolution
    }
  }
}

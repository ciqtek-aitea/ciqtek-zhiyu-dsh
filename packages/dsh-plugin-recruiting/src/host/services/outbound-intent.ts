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

const FAIL_CLOSED_OUTCOMES = new Set([
  'unknown',
  'unknown-do-not-resubmit',
  'unknown_until_reconciled',
  'submitted_or_unknown',
  'submitted',
  'dispatching',
  'pending',
  'confirmed',
  'success',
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
  'pending',
  'confirmed',
  'success',
  'accepted',
  'partial',
  'uploaded',
  'succeeded'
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

function hasFailClosedSignal(obj: Record<string, unknown> | null): boolean {
  if (!obj) return false
  if (obj.effectConfirmed === true) return true
  if (obj.platformAccepted === true) return true
  if (obj.hasSubmission === true) return true
  if (obj.messageSent === true) return true
  if (obj.confirmed === true) return true
  if (obj.replayed === true) return true
  if (obj.notSent === false) return true
  if (obj.existingSearchCardCheckoutExecuted === true) return true
  if (obj.do1Acknowledged === true) return true
  if (obj.dispatched === true) return true
  if (obj.writeResponse !== undefined && obj.writeResponse !== null) return true
  if (typeof obj.outcome === 'string' && FAIL_CLOSED_OUTCOMES.has(obj.outcome.trim().toLowerCase())) {
    return true
  }
  if (typeof obj.status === 'string' && FAIL_CLOSED_STATUSES.has(obj.status.trim().toLowerCase())) {
    return true
  }
  return false
}

/**
 * Verifies a Zhilian CLI receipt object proves 100% pre-send zero-effect:
 * `outcome` is `"blocked-before-send"` or `"failed-no-effect"`, `effectConfirmed === false`,
 * `steps` is an empty array, and no write response / checkout / acceptance occurred.
 */
export function isProvenZhilianZeroWriteReceipt(
  obj: Record<string, unknown> | null,
  expectedRequestId?: string,
  options?: { allowMarkReadFailed?: boolean }
): boolean {
  if (!obj || hasFailClosedSignal(obj)) return false
  if (
    expectedRequestId &&
    typeof obj.requestId === 'string' &&
    obj.requestId.trim() !== expectedRequestId
  ) {
    return false
  }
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
    if (typeof parsed.requestId !== 'string' || parsed.requestId.trim() !== expectedRequestId) {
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

function isProvenBossZeroWriteReceipt(
  obj: Record<string, unknown> | null,
  expectedRequestId: string
): boolean {
  if (!obj || hasFailClosedSignal(obj)) return false
  if (typeof obj.requestId !== 'string' || obj.requestId.trim() !== expectedRequestId) return false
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
  if (!obj || hasFailClosedSignal(obj)) return false
  const inner = isPlainRecord(obj.result) ? obj.result : null
  if (hasFailClosedSignal(inner)) return false
  if (typeof obj.requestId !== 'string' || obj.requestId.trim() !== expectedRequestId) return false
  if (isProvenZhilianZeroWriteReceipt(obj, expectedRequestId)) return true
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
  if (!dataObj) return false
  if (typeof dataObj.requestId !== 'string' || dataObj.requestId.trim() !== expectedRequestId) {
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
 * pre-send zero-effect.
 */
export async function classifyOutboundIntentObservation(
  input: ObserveOutboundIntentInput,
  expectedRequestId: string,
  allowedRoots: readonly string[]
): Promise<OutboundIntentResolution> {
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
  if (!payload) return 'dispatched_unverified'
  const envelopeStatus =
    typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : ''
  if (envelopeStatus && envelopeStatus !== 'blocked' && envelopeStatus !== 'failed') {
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
  if (
    typeof errorObj?.requestId === 'string' &&
    errorObj.requestId.trim() &&
    errorObj.requestId.trim() !== expectedRequestId
  ) {
    return 'dispatched_unverified'
  }

  const innerResult = dataObj && isPlainRecord(dataObj.result) ? dataObj.result : null
  if (hasFailClosedSignal(dataObj) || hasFailClosedSignal(innerResult)) {
    return 'dispatched_unverified'
  }
  if (
    dataObj &&
    typeof dataObj.requestId === 'string' &&
    dataObj.requestId.trim() &&
    dataObj.requestId.trim() !== expectedRequestId
  ) {
    return 'dispatched_unverified'
  }

  // Platform-specific authoritative zero-write receipt proofs
  if (input.platform === 'zhilian') {
    if (isProvenZhilianZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'released_zero_write'
    }
    if (typeof dataObj?.saved === 'string' && dataObj.saved.trim()) {
      const savedReceipt = await readVerifiedSavedReceipt(
        dataObj.saved,
        allowedRoots,
        expectedRequestId
      )
      if (hasFailClosedSignal(savedReceipt)) return 'dispatched_unverified'
      if (isProvenZhilianZeroWriteReceipt(savedReceipt, expectedRequestId)) {
        return 'released_zero_write'
      }
    }
  } else if (input.platform === 'boss') {
    if (isProvenBossZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'released_zero_write'
    }
  } else if (input.platform === 'liepin' || input.platform === '51job') {
    if (isProvenLiepinOr51jobZeroWriteReceipt(dataObj, expectedRequestId)) {
      return 'released_zero_write'
    }
  }

  // Cross-platform explicit zero-network pre-dispatch CLI envelope proof
  // (e.g. 51job `!engineStarted || error.notSent`, BOSS/Liepin/Zhilian offline pre-dispatch reject)
  const payloadMeta = isPlainRecord(payload.meta) ? payload.meta : null
  if (
    payloadMeta?.network === false &&
    (envelopeStatus === 'blocked' || envelopeStatus === 'failed') &&
    normalizedErrCode.length > 0 &&
    !FAIL_CLOSED_ERROR_CODES.has(normalizedErrCode)
  ) {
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
  const byId = path.join(dir, 'id-' + digest(intent.requestId))
  const unlinkIgnoreMissing = async (target: string) => {
    try {
      await fs.unlink(target)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  const abandon = async () => {
    if (intent.explicit) await unlinkIgnoreMissing(byId)
    await unlinkIgnoreMissing(file)
  }
  if (intent.explicit) {
    try {
      await exclusive(byId)
    } catch (error) {
      // This invocation owns the just-created business file, but never the existing ID.
      await unlinkIgnoreMissing(file)
      throw error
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
    if (intent.explicit) {
      await replaceAtomic(byId)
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

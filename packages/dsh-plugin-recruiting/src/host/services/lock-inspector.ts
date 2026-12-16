import { createHash } from 'node:crypto'
import type fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PlatformId, UnresolvedRequestSummaryItem } from '../../shared/types.js'

export const HEX64_DIR_RE = /^[a-f0-9]{64}$/i
const HEX64_LOCK_PREFIX_RE = /^([a-f0-9]{12})[a-f0-9]{52}(\..+)$/i
const HEX64_FILE_PREFIX_RE = /^([a-f0-9]{64})\./i
const MAX_WORKSPACE_CONFIG_BYTES = 512 * 1024

export const IDEMPOTENT_READ_STATE_OPERATIONS = new Set([
  'mark-read',
  'communication-mark-read'
])

export const WRITE_LOCK_ERROR_CODES = new Set([
  'WRITE_LOCK_PRESENT',
  'UNRESOLVED_REQUESTS',
  'UNRESOLVED_REQUEST_INTENT',
  'ACCOUNT_LOCK_PRESENT',
  'ACCOUNT_LOCK_UNRESOLVED',
  'ACCOUNT_ACTION_UNRESOLVED',
  'STALE_WRITE_LOCK_DEAD_PID',
  'STALE_WRITE_LOCK',
  'WRITE_LOCK_STUCK',
  'EXTERNAL_ACTION_UNKNOWN',
  'ACCOUNT_BUSY',
  'ACCOUNT_LOCKED',
  'LOCK_BUSY',
  'STALE_ACCOUNT_LOCK'
])

export const WRITE_LOCK_ERROR_RE =
  /\b(?:WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|UNRESOLVED_REQUEST_INTENT|ACCOUNT_LOCK_PRESENT|ACCOUNT_LOCK_UNRESOLVED|ACCOUNT_ACTION_UNRESOLVED|STALE_WRITE_LOCK_DEAD_PID|STALE_WRITE_LOCK|WRITE_LOCK_STUCK|EXTERNAL_ACTION_UNKNOWN|ACCOUNT_BUSY|ACCOUNT_LOCKED|LOCK_BUSY|STALE_ACCOUNT_LOCK)\b/i

export type InspectedLockKind = 'write_journal' | 'session_mutex' | 'pacing_mutex'

export interface InspectedLockRecord {
  lockPath: string
  displayPath: string
  lockDir: string
  lockKind: InspectedLockKind
  requestId: string | null
  operation: string | null
  pid: number | null
  pidAlive: boolean | null
  hasSubmission: boolean
  receiptOutcome: string | null
  definitiveNoEffect: boolean
  intentStatus: string | null
  intentPresent: boolean
  receiptPresent: boolean
  receiptState: string | null
  unreadable: boolean
  provenPreSubmission: boolean
  startedAt: string | null
  ageMs: number
  stale: boolean
  suppressedIdempotentMarkRead: boolean
  suppressedSelfHealing: boolean
}

export interface InspectedUnresolvedIntent {
  sourcePath: string
  displayPath: string
  lockDir: string
  requestId: string
  operation: string | null
  status: string | null
  startedAt: string | null
  finishedAt: string | null
  hasSubmission: boolean
  definitiveNoEffect: boolean
  idempotentMarkRead: boolean
  receiptPresent: boolean
  receiptState: string | null
  unreadable: boolean
  provenPreSubmission: boolean
}

export interface SlotLockInspectionResult {
  locks: InspectedLockRecord[]
  /** Actionable stale locks (dead PID or aged PID-less), excluding dead-PID idempotent mark-read and self-healing pacing/session mutexes. */
  staleLocks: InspectedLockRecord[]
  /** Verified dead-PID idempotent mark-read locks suppressed from urgent blocker escalation. */
  suppressedMarkReadLocks: InspectedLockRecord[]
  /** Non-blocking self-healing pacing/session mutexes (e.g. `.last-request.json.lock` or dead `account-sessions/<hash>.lock` with 0 corroborating unresolved write intents). */
  selfHealingLocks: InspectedLockRecord[]
  /** Locks currently owned by a live PID (excluding non-blocking pacing mutexes). */
  activePidLocks: InspectedLockRecord[]
  /** Non-mark-read unresolved intents on disk. */
  unresolvedIntents: InspectedUnresolvedIntent[]
  /** All unresolved intents on disk (including legacy mark-read). */
  allUnresolvedIntents: InspectedUnresolvedIntent[]
  /** Number of foreign BOSS `<64-hex>` journal subdirs ignored because they belong to a different account than the active `expectedUserId`. */
  ignoredForeignJournalDirs: number
  /** Number of foreign `account-sessions/<64-hex>.*` or `requests/*.json` entries ignored because they belong to a different account than the active `expectedUserId`. */
  ignoredForeignAccountFiles: number
}

function expandHomeDirLocal(rawPath: string): string {
  if (rawPath === '~') return os.homedir()
  if (rawPath.startsWith('~/')) return path.join(os.homedir(), rawPath.slice(2))
  return rawPath
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizeExpectedUserId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null
    return String(value)
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128) return null
  if (hasControlOrWhitespace(trimmed)) return null
  return trimmed
}

/**
 * Computes the exact BOSS per-account write-journal subdirectory hash,
 * aligned 1:1 with `digest({ userId: String(expectedUserId) })` in
 * `recruiting-skills/packages/boss/scripts/journal.mjs` & `journal-reconcile.mjs`.
 */
export function computeBossAccountJournalHash(userId: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ userId: String(userId).trim() }))
    .digest('hex')
}

/**
 * Computes the exact per-account `account-sessions/<hash>.lock` / `<hash>.state.json`
 * filename stem hash used by BOSS (`account-session.mjs`), Zhilian (`doctor.mjs`),
 * Liepin and 51job (`@ciqtek/recruiting-core/operations.mjs#AccountOperations`).
 */
export function computePlatformAccountSessionHash(accountKey: string): string {
  return createHash('sha256').update(String(accountKey)).digest('hex')
}

/**
 * Safely reads `<workspaceDir>/招聘配置/<platform>/当前配置.json` with strict
 * symlink, regular-file, size (<= 512KB), and JSON parse guards, returning the
 * bound account `expectedUserId` (or `accountId` for Zhilian) or `null` if unbound/unreadable.
 */
export async function resolvePlatformExpectedUserIdFromWorkspace(
  platform: PlatformId,
  workspaceDir?: string | null
): Promise<string | null> {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) return null
  const resolvedInput = path.resolve(expandHomeDirLocal(workspaceDir.trim()))
  let rootStat: fsSync.Stats
  try {
    rootStat = await fs.lstat(resolvedInput)
  } catch {
    return null
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null

  let realRoot: string
  try {
    realRoot = await fs.realpath(resolvedInput)
  } catch {
    return null
  }

  const relSegments = ['招聘配置', platform, '当前配置.json'] as const
  let cursor = realRoot
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = path.join(cursor, relSegments[i]!)
    let segStat: fsSync.Stats
    try {
      segStat = await fs.lstat(cursor)
    } catch {
      return null
    }
    if (segStat.isSymbolicLink()) return null
    const isLeaf = i === relSegments.length - 1
    if (isLeaf) {
      if (!segStat.isFile() || segStat.size <= 0 || segStat.size > MAX_WORKSPACE_CONFIG_BYTES) {
        return null
      }
    } else if (!segStat.isDirectory()) {
      return null
    }
  }

  let parsed: unknown
  try {
    const raw = await fs.readFile(cursor, 'utf8')
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const cfg = parsed as Record<string, unknown>
  const accountObj =
    cfg.account && typeof cfg.account === 'object' && !Array.isArray(cfg.account)
      ? (cfg.account as Record<string, unknown>)
      : null

  if (platform === 'zhilian') {
    return normalizeExpectedUserId(cfg.accountId ?? accountObj?.expectedUserId)
  }
  return normalizeExpectedUserId(accountObj?.expectedUserId)
}

/**
 * Safely resolves BOSS `account.expectedUserId` from `<workspaceDir>/招聘配置/boss/当前配置.json`
 * with symlink, size, and JSON parse guards.
 */
export async function resolveBossExpectedUserIdFromWorkspace(
  workspaceDir?: string | null
): Promise<string | null> {
  return resolvePlatformExpectedUserIdFromWorkspace('boss', workspaceDir)
}

export function isIdempotentReadStateOperation(op?: string | null): boolean {
  if (!op) return false
  return IDEMPOTENT_READ_STATE_OPERATIONS.has(op.trim().toLowerCase().replace(/_/g, '-'))
}

export function isPacingMutexLockFilename(name: string): boolean {
  const base = path.basename(name).trim().toLowerCase()
  return base === 'last-request.json.lock' || base.endsWith('.last-request.json.lock')
}

export function isSelfHealingPacingLockOperation(op?: string | null): boolean {
  if (!op) return false
  const lower = op.trim().toLowerCase()
  return lower === 'request-pacing' || lower === 'request_pacing'
}

export function isSelfHealingPacingLockReport(
  code?: string | null,
  message?: string | null,
  lockDetails?: { operation?: string | null; pidAlive?: boolean | null } | null
): boolean {
  if (
    lockDetails &&
    isSelfHealingPacingLockOperation(lockDetails.operation) &&
    lockDetails.pidAlive === false
  ) {
    return true
  }
  if (!isWriteLockErrorCode(code, message)) return false
  const msg = message ?? ''
  if (/account\.lock|write-journal|write_journal/i.test(msg)) return false
  if (/\brequest[-_]pacing\b[^)\n]*\bpidAlive\s*=\s*false\b/i.test(msg)) {
    return true
  }
  if (/\.last-request\.json\.lock\b/i.test(msg) && /\bpidAlive\s*=\s*false\b/i.test(msg)) {
    return true
  }
  return false
}

export function isWriteLockErrorCode(code?: string | null, message?: string | null): boolean {
  const upper = (code ?? '').trim().toUpperCase()
  if (upper && WRITE_LOCK_ERROR_CODES.has(upper)) return true
  const combined = `${code ?? ''} ${message ?? ''}`
  return WRITE_LOCK_ERROR_RE.test(combined)
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function redactSegment(segment: string): string {
  if (HEX64_DIR_RE.test(segment)) {
    return segment.slice(0, 12)
  }
  const m = HEX64_LOCK_PREFIX_RE.exec(segment)
  if (m) {
    return `${m[1]}${m[2]}`
  }
  return segment
}

function isValidLockFilename(name: string): boolean {
  if (!name.endsWith('.lock')) return false
  if (name.endsWith('.reclaim.lock')) return false
  return true
}

function sanitizeSafeToken(value: unknown, maxLen = 120): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLen) return null
  // Restrict to safe identifier characters (no PII prose)
  if (!/^[a-zA-Z0-9._:@/-]+$/.test(trimmed)) return null
  return trimmed
}

function sanitizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 48) return null
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.+-Z]+$/.test(trimmed)) return null
  return trimmed
}

export interface BossReceiptFileStatus {
  present: boolean
  unreadable: boolean
  data: Record<string, unknown> | null
}

export interface BossJournalReceiptClassification {
  terminal: boolean
  unresolved: boolean
  state: string
}

/**
 * Single source of truth in DSH for classifying BOSS write-journal receipts,
 * aligned 1:1 with `classifyJournalReceipt` in `recruiting-skills/packages/boss/scripts/journal.mjs`.
 */
export function classifyBossJournalReceipt(
  receiptInfo: BossReceiptFileStatus | null | undefined,
  options: { operation?: string | null } = {}
): BossJournalReceiptClassification {
  const operation = typeof options.operation === 'string' ? options.operation.trim() : null
  if (isIdempotentReadStateOperation(operation)) {
    return { terminal: true, unresolved: false, state: 'idempotent-mark-read' }
  }
  if (!receiptInfo?.present) {
    return { terminal: false, unresolved: true, state: 'missing-receipt' }
  }
  const data = receiptInfo.data
  if (receiptInfo.unreadable || !data || typeof data !== 'object' || Array.isArray(data)) {
    return { terminal: false, unresolved: true, state: 'unreadable-receipt' }
  }
  const outcome = typeof data.outcome === 'string' ? data.outcome.trim() : ''
  if (outcome === 'blocked') {
    return { terminal: true, unresolved: false, state: 'blocked' }
  }
  if (outcome === 'accepted' && data.businessOk === true && data.platformAccepted === true) {
    return { terminal: true, unresolved: false, state: 'accepted-unverified' }
  }
  if (
    (outcome === 'failure' || outcome === 'failed') &&
    data.platformAccepted !== true &&
    (data.definitiveNoEffect === true ||
      data.reconciled === true ||
      data.platformAccepted === false)
  ) {
    return { terminal: true, unresolved: false, state: 'failure-no-effect' }
  }
  if (outcome === 'unknown') {
    // Legacy receipts poisoned by non-fatal session read failures after effect confirmation.
    if (
      data.effectConfirmed === true &&
      data.businessOk === true &&
      data.platformAccepted === true
    ) {
      return { terminal: true, unresolved: false, state: 'confirmed' }
    }
    // Legacy platform-accepted + business-ok receipts where only post-submit readback lagged
    // (keep submission-checkpoint-failed and send-message strictly guarded as unresolved).
    const effectEvidence =
      data.effectEvidence &&
      typeof data.effectEvidence === 'object' &&
      !Array.isArray(data.effectEvidence)
        ? (data.effectEvidence as Record<string, unknown>)
        : null
    const effectEvidenceKind =
      typeof effectEvidence?.kind === 'string' ? effectEvidence.kind.trim() : null
    if (
      data.businessOk === true &&
      data.platformAccepted === true &&
      effectEvidenceKind !== 'submission-checkpoint-failed' &&
      operation?.toLowerCase() !== 'send-message'
    ) {
      return { terminal: true, unresolved: false, state: 'accepted-unverified' }
    }
    return { terminal: false, unresolved: true, state: 'unknown' }
  }
  if (data.effectConfirmed === false) {
    return { terminal: false, unresolved: true, state: 'unknown' }
  }
  return { terminal: true, unresolved: false, state: outcome || 'confirmed' }
}

async function readReceiptFileStatus(filePath: string): Promise<BossReceiptFileStatus> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { present: true, unreadable: true, data: null }
    }
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { present: true, unreadable: false, data: parsed as Record<string, unknown> }
    }
    return { present: true, unreadable: true, data: null }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { present: false, unreadable: false, data: null }
    }
    return { present: true, unreadable: true, data: null }
  }
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

async function inspectSubmissionFile(
  filePath: string
): Promise<{ present: boolean; unreadable: boolean }> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { present: true, unreadable: true }
    }
    return { present: true, unreadable: false }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { present: false, unreadable: false }
    }
    return { present: true, unreadable: true }
  }
}

function parseLockContent(raw: string): {
  pid: number | null
  requestId: string | null
  operation: string | null
  startedAt: string | null
  unreadable: boolean
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { pid: null, requestId: null, operation: null, startedAt: null, unreadable: false }
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    return {
      pid: Number.isInteger(num) && num > 0 ? num : null,
      requestId: null,
      operation: null,
      startedAt: null,
      unreadable: false
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { pid: null, requestId: null, operation: null, startedAt: null, unreadable: true }
      }
      const rec = parsed as Record<string, unknown>
      const rawPid = rec.pid ?? rec.ownerPid
      const pid =
        typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null
      const requestId = sanitizeSafeToken(rec.requestId ?? rec.reqId)
      const operation = sanitizeSafeToken(
        rec.operation ?? rec.action ?? rec.kind ?? rec.mode
      )
      const startedAt = sanitizeIsoTimestamp(rec.startedAt ?? rec.at ?? rec.createdAt)
      return { pid, requestId, operation, startedAt, unreadable: false }
    } catch {
      return { pid: null, requestId: null, operation: null, startedAt: null, unreadable: true }
    }
  }
  return { pid: null, requestId: null, operation: null, startedAt: null, unreadable: true }
}

const UNRESOLVED_INTENT_STATUSES = new Set([
  'prepared',
  'dispatching',
  'pending',
  'unknown',
  'submitted',
  'submitted_or_unknown'
])

const ZHILIAN_AUXILIARY_REQUEST_SUFFIXES = [
  '.lock.reconciled.json',
  '.lock.failed.json',
  '.mark-read-intent.json'
] as const

export const SIDECAR_CACHE_SUFFIXES = Object.freeze([
  '.identity-ttl.json',
  '.wasm-challenge.json',
  '.inbox-watermark.json',
  '.job-detail-cache.json',
  '.quota-cache.json',
  '.assets-cache.json'
])

export const PLATFORM_STATE_AUXILIARY_FILENAMES = Object.freeze(
  new Set([
    'safety-state.json',
    'account-diagnostics.json',
    'account-state-bindings.json',
    'safety-budget.json',
    'zhilian-safety-budget.json',
    'error-circuit.json'
  ])
)

/**
 * Returns true for any Phase 2A / Item #332 0600 sidecar cache/state file or its atomic `.pending-<uuid>` temp file.
 * These are non-locking performance/diagnostics caches and MUST NEVER be treated as locks or unresolved intents.
 */
export function isSidecarCacheFilename(filename: string): boolean {
  const base = path.basename(filename).trim().toLowerCase()
  if (!base) return false
  if (base.includes('.pending-')) return true
  if (PLATFORM_STATE_AUXILIARY_FILENAMES.has(base)) return true
  return SIDECAR_CACHE_SUFFIXES.some((suffix) => base.endsWith(suffix))
}

function isZhilianAuxiliaryRequestFile(filename: string): boolean {
  if (isSidecarCacheFilename(filename)) return true
  if (!filename.endsWith('.json')) return true
  if (ZHILIAN_AUXILIARY_REQUEST_SUFFIXES.some((suffix) => filename.endsWith(suffix))) {
    return true
  }
  if (/\.search-card-/.test(filename)) return true
  return false
}

export async function inspectSlotLocksAndIntents(
  dir: string,
  options: {
    platform?: PlatformId
    expectedUserId?: string | null
    workspaceDir?: string | null
    now?: () => number
    isPidAlive?: (pid: number) => boolean
    staleLockThresholdMs?: number
  } = {}
): Promise<SlotLockInspectionResult> {
  const empty: SlotLockInspectionResult = {
    locks: [],
    staleLocks: [],
    suppressedMarkReadLocks: [],
    selfHealingLocks: [],
    activePidLocks: [],
    unresolvedIntents: [],
    allUnresolvedIntents: [],
    ignoredForeignJournalDirs: 0,
    ignoredForeignAccountFiles: 0
  }

  let rootStat: fsSync.Stats
  try {
    rootStat = await fs.lstat(dir)
  } catch {
    return empty
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return empty
  }

  const nowMs = (options.now ?? Date.now)()
  const checkPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const staleLockThresholdMs = options.staleLockThresholdMs ?? 15_000

  const explicitExpectedUserId = normalizeExpectedUserId(options.expectedUserId)
  const resolvedExpectedUserId =
    explicitExpectedUserId ??
    (options.platform && options.workspaceDir
      ? await resolvePlatformExpectedUserIdFromWorkspace(options.platform, options.workspaceDir)
      : null)

  const expectedBossJournalHash =
    options.platform === 'boss' && resolvedExpectedUserId
      ? computeBossAccountJournalHash(resolvedExpectedUserId)
      : null
  const expectedAccountSessionHash =
    options.platform && resolvedExpectedUserId
      ? computePlatformAccountSessionHash(resolvedExpectedUserId)
      : null

  let allowedSessionStateHashes: Set<string> | null = null
  if (
    (options.platform === 'liepin' || options.platform === '51job') &&
    expectedAccountSessionHash
  ) {
    allowedSessionStateHashes = new Set<string>([expectedAccountSessionHash])
    if (options.platform === '51job' && options.workspaceDir?.trim()) {
      try {
        const realWs = await fs.realpath(path.resolve(expandHomeDirLocal(options.workspaceDir.trim())))
        allowedSessionStateHashes.add(computePlatformAccountSessionHash(`unbound:${realWs}`))
      } catch {
        // Non-fatal: workspace path absent
      }
    }
  }

  let ignoredForeignJournalDirs = 0
  let ignoredForeignAccountFiles = 0

  const discoveredLocks: Array<{
    lockPath: string
    displayPath: string
    lockDir: string
    fileName: string
    sourceArea: 'root' | 'hex_journal' | 'account_sessions'
  }> = []
  const seenLockPaths = new Set<string>()
  const hexSubdirs: Array<{ fullPath: string; shortLabel: string }> = []

  const registerLock = (
    lockPath: string,
    displayPath: string,
    lockDir: string,
    fileName: string,
    sourceArea: 'root' | 'hex_journal' | 'account_sessions'
  ): void => {
    const resolved = path.resolve(lockPath)
    if (seenLockPaths.has(resolved)) return
    seenLockPaths.add(resolved)
    discoveredLocks.push({
      lockPath: resolved,
      displayPath,
      lockDir: path.resolve(lockDir),
      fileName,
      sourceArea
    })
  }

  let entries: fsSync.Dirent[]
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return empty
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const fullPath = path.join(dir, entry.name)
    if (isValidLockFilename(entry.name)) {
      registerLock(fullPath, redactSegment(entry.name), dir, entry.name, 'root')
      continue
    }
    // Scan BOSS per-account hashed journal subdirectories (<64-hex>/account.lock)
    if (entry.isDirectory() && HEX64_DIR_RE.test(entry.name)) {
      if (expectedBossJournalHash && entry.name.toLowerCase() !== expectedBossJournalHash) {
        ignoredForeignJournalDirs += 1
        continue
      }
      const shortDir = redactSegment(entry.name)
      hexSubdirs.push({ fullPath, shortLabel: shortDir })
      const subLockPath = path.join(fullPath, 'account.lock')
      try {
        const subStat = await fs.lstat(subLockPath)
        if (!subStat.isSymbolicLink()) {
          registerLock(
            subLockPath,
            `${shortDir}/account.lock`,
            fullPath,
            'account.lock',
            'hex_journal'
          )
        }
      } catch {
        // No account.lock in this hashed journal directory
      }
    }
  }

  // Also scan account-sessions/*.lock (Liepin / 51job / BOSS / Zhilian session & pacing mutexes)
  const sessionsDir = path.join(dir, 'account-sessions')
  try {
    const sStat = await fs.lstat(sessionsDir)
    if (!sStat.isSymbolicLink() && sStat.isDirectory()) {
      const sEntries = await fs.readdir(sessionsDir, { withFileTypes: true })
      for (const entry of sEntries) {
        if (entry.isSymbolicLink()) continue
        if (isValidLockFilename(entry.name)) {
          const hexPrefixMatch = HEX64_FILE_PREFIX_RE.exec(entry.name)
          if (
            expectedAccountSessionHash &&
            hexPrefixMatch &&
            hexPrefixMatch[1]!.toLowerCase() !== expectedAccountSessionHash
          ) {
            ignoredForeignAccountFiles += 1
            continue
          }
          registerLock(
            path.join(sessionsDir, entry.name),
            `account-sessions/${redactSegment(entry.name)}`,
            sessionsDir,
            entry.name,
            'account_sessions'
          )
        }
      }
    }
  } catch {
    // account-sessions directory absent
  }

  const locks: InspectedLockRecord[] = []

  for (const target of discoveredLocks) {
    try {
      const stat = await fs.lstat(target.lockPath)
      if (stat.isSymbolicLink()) continue
      const ageMs = Math.max(0, nowMs - stat.mtimeMs)

      let rawContent = ''
      let lockReadFailed = false
      if (stat.isDirectory()) {
        for (const metaName of ['owner.json', 'lock.json', 'pid']) {
          const metaPath = path.join(target.lockPath, metaName)
          try {
            const mStat = await fs.lstat(metaPath)
            if (mStat.isSymbolicLink() || !mStat.isFile()) continue
            rawContent = await fs.readFile(metaPath, 'utf8')
            if (rawContent.trim()) break
          } catch {
            // Try next metadata file
          }
        }
      } else if (stat.isFile()) {
        try {
          rawContent = await fs.readFile(target.lockPath, 'utf8')
        } catch {
          lockReadFailed = true
        }
      }

      const parsedLock = parseLockContent(rawContent)
      const pid = parsedLock.pid
      const pidAlive = pid !== null ? checkPidAlive(pid) : null
      const requestId = parsedLock.requestId
      let operation = parsedLock.operation
      let hasSubmission = false
      let receiptOutcome: string | null = null
      let definitiveNoEffect = false
      let intentStatus: string | null = null
      let intentPresent = false
      let receiptPresent = false
      let receiptState: string | null = null
      let unreadable = lockReadFailed || parsedLock.unreadable

      if (requestId) {
        // 1. Inspect BOSS-style sibling <requestId>.intent.json / .submission.json / .receipt.json
        const intentInfo = await readReceiptFileStatus(
          path.join(target.lockDir, `${requestId}.intent.json`)
        )
        const intentObj = intentInfo.data
        if (intentInfo.present) {
          intentPresent = true
          if (intentInfo.unreadable) {
            unreadable = true
          } else if (intentObj) {
            operation =
              operation ??
              sanitizeSafeToken(intentObj.operation ?? intentObj.action ?? intentObj.kind)
            intentStatus = sanitizeSafeToken(intentObj.status)
            if (intentObj.definitiveNoEffect === true) definitiveNoEffect = true
          }
        }

        const subInfo = await inspectSubmissionFile(
          path.join(target.lockDir, `${requestId}.submission.json`)
        )
        if (subInfo.present) {
          hasSubmission = true
          if (subInfo.unreadable) unreadable = true
        }

        const receiptInfo = await readReceiptFileStatus(
          path.join(target.lockDir, `${requestId}.receipt.json`)
        )
        const receiptObj = receiptInfo.data
        if (receiptInfo.present) {
          receiptPresent = true
          if (receiptInfo.unreadable || !receiptObj) {
            unreadable = true
            receiptState = 'unreadable-receipt'
          } else {
            operation =
              operation ??
              sanitizeSafeToken(receiptObj.operation ?? receiptObj.action ?? receiptObj.kind)
            receiptOutcome = sanitizeSafeToken(receiptObj.outcome ?? receiptObj.status)
            if (receiptObj.definitiveNoEffect === true) definitiveNoEffect = true
            if (receiptObj.hasSubmission === true || receiptObj.submissionRecorded === true) {
              hasSubmission = true
            }
            receiptState = classifyBossJournalReceipt(receiptInfo, { operation }).state
          }
        } else if (target.sourceArea === 'hex_journal' || options.platform === 'boss') {
          receiptState = 'missing-receipt'
        }

        // 2. Inspect Zhilian-style requests/<requestId>.json
        const zhilianIntentInfo = await readReceiptFileStatus(
          path.join(target.lockDir, 'requests', `${requestId}.json`)
        )
        const zhilianIntentObj = zhilianIntentInfo.data
        if (zhilianIntentInfo.present) {
          intentPresent = true
          if (zhilianIntentInfo.unreadable || !zhilianIntentObj) {
            unreadable = true
            receiptState = 'unreadable-receipt'
          } else {
            operation =
              operation ??
              sanitizeSafeToken(
                zhilianIntentObj.action ?? zhilianIntentObj.operation ?? zhilianIntentObj.kind
              )
            intentStatus = intentStatus ?? sanitizeSafeToken(zhilianIntentObj.status)
            if (zhilianIntentObj.definitiveNoEffect === true) definitiveNoEffect = true
            const lowerZhilianStatus = intentStatus?.toLowerCase() ?? ''
            if (
              zhilianIntentObj.hasSubmission === true ||
              (lowerZhilianStatus !== '' &&
                lowerZhilianStatus !== 'prepared' &&
                !isIdempotentReadStateOperation(operation) &&
                zhilianIntentObj.definitiveNoEffect !== true)
            ) {
              hasSubmission = true
            }
            if (lowerZhilianStatus === 'prepared') {
              receiptPresent = false
              receiptState = 'missing-receipt'
            } else if (lowerZhilianStatus) {
              receiptPresent = true
              receiptState = lowerZhilianStatus
            }
          }
        } else if (options.platform === 'zhilian' && target.sourceArea === 'root') {
          receiptPresent = false
          receiptState = 'missing-receipt'
        }
      }

      const isPacingMutex =
        isPacingMutexLockFilename(target.fileName) || isSelfHealingPacingLockOperation(operation)
      const lockKind: InspectedLockKind = isPacingMutex
        ? 'pacing_mutex'
        : target.sourceArea === 'account_sessions'
          ? 'session_mutex'
          : 'write_journal'

      const stale = pidAlive === false || (pid === null && ageMs >= staleLockThresholdMs)
      const suppressedIdempotentMarkRead =
        !isPacingMutex &&
        !unreadable &&
        stale &&
        pidAlive === false &&
        isIdempotentReadStateOperation(operation)

      const lowerIntentStatus = intentStatus?.toLowerCase() ?? ''
      const provenPreSubmission = Boolean(
        !isPacingMutex &&
          !unreadable &&
          pidAlive === false &&
          hasSubmission === false &&
          !receiptPresent &&
          (definitiveNoEffect === true ||
            lowerIntentStatus === 'prepared' ||
            (target.sourceArea === 'hex_journal' &&
              intentPresent &&
              receiptState === 'missing-receipt') ||
            (options.platform === 'zhilian' &&
              target.sourceArea === 'root' &&
              Boolean(requestId) &&
              receiptState === 'missing-receipt'))
      )

      locks.push({
        lockPath: target.lockPath,
        displayPath: target.displayPath,
        lockDir: target.lockDir,
        lockKind,
        requestId,
        operation,
        pid,
        pidAlive,
        hasSubmission,
        receiptOutcome,
        definitiveNoEffect,
        intentStatus,
        intentPresent,
        receiptPresent,
        receiptState,
        unreadable,
        provenPreSubmission,
        startedAt: parsedLock.startedAt,
        ageMs,
        stale,
        suppressedIdempotentMarkRead,
        suppressedSelfHealing: isPacingMutex
      })
    } catch {
      // Lock file removed concurrently
    }
  }

  const allUnresolvedIntents: InspectedUnresolvedIntent[] = []
  const seenIntentIds = new Set<string>()

  // 1. Liepin / 51job account-sessions/*.state.json intents
  try {
    const sStat = await fs.lstat(sessionsDir)
    if (!sStat.isSymbolicLink() && sStat.isDirectory()) {
      const sEntries = await fs.readdir(sessionsDir, { withFileTypes: true })
      for (const entry of sEntries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.state.json')) {
          continue
        }
        const hexPrefixMatch = HEX64_FILE_PREFIX_RE.exec(entry.name)
        if (
          allowedSessionStateHashes &&
          hexPrefixMatch &&
          !allowedSessionStateHashes.has(hexPrefixMatch[1]!.toLowerCase())
        ) {
          ignoredForeignAccountFiles += 1
          continue
        }
        const statePath = path.join(sessionsDir, entry.name)
        const stateObj = await readJsonSafe(statePath)
        const intentsObj =
          stateObj?.intents &&
          typeof stateObj.intents === 'object' &&
          !Array.isArray(stateObj.intents)
            ? (stateObj.intents as Record<string, unknown>)
            : null
        if (!intentsObj) continue
        for (const [reqKey, rawIntent] of Object.entries(intentsObj)) {
          if (!rawIntent || typeof rawIntent !== 'object' || Array.isArray(rawIntent)) continue
          const intent = rawIntent as Record<string, unknown>
          const status = sanitizeSafeToken(intent.status)
          if (!status || !UNRESOLVED_INTENT_STATUSES.has(status.toLowerCase())) continue
          const requestId = sanitizeSafeToken(intent.requestId ?? reqKey)
          if (!requestId || seenIntentIds.has(requestId)) continue
          seenIntentIds.add(requestId)
          const operation = sanitizeSafeToken(intent.kind ?? intent.operation ?? intent.action)
          const idempotentMarkRead = isIdempotentReadStateOperation(operation)
          const lowerStatus = status.toLowerCase()
          const hasSubmission = lowerStatus !== 'prepared' && !idempotentMarkRead
          const definitiveNoEffect = intent.definitiveNoEffect === true
          const receiptPresent = lowerStatus !== 'prepared'
          const receiptState = lowerStatus === 'prepared' ? 'missing-receipt' : lowerStatus
          allUnresolvedIntents.push({
            sourcePath: statePath,
            displayPath: `account-sessions/${redactSegment(entry.name)}`,
            lockDir: sessionsDir,
            requestId,
            operation,
            status,
            startedAt: sanitizeIsoTimestamp(intent.startedAt ?? intent.createdAt ?? intent.at),
            finishedAt: sanitizeIsoTimestamp(intent.finishedAt ?? intent.updatedAt),
            hasSubmission,
            definitiveNoEffect,
            idempotentMarkRead,
            receiptPresent,
            receiptState,
            unreadable: false,
            provenPreSubmission:
              !hasSubmission && (lowerStatus === 'prepared' || definitiveNoEffect)
          })
        }
      }
    }
  } catch {
    // Non-fatal
  }

  // 2. Zhilian requests/<id>.json unresolved intents
  const requestsDir = path.join(dir, 'requests')
  try {
    const rStat = await fs.lstat(requestsDir)
    if (!rStat.isSymbolicLink() && rStat.isDirectory()) {
      const rEntries = await fs.readdir(requestsDir, { withFileTypes: true })
      for (const entry of rEntries) {
        if (
          entry.isSymbolicLink() ||
          !entry.isFile() ||
          isZhilianAuxiliaryRequestFile(entry.name)
        ) {
          continue
        }
        const reqPath = path.join(requestsDir, entry.name)
        const intent = await readJsonSafe(reqPath)
        if (!intent) continue
        const intentAccount = normalizeExpectedUserId(intent.accountId ?? intent.account)
        if (
          options.platform === 'zhilian' &&
          resolvedExpectedUserId &&
          intentAccount &&
          intentAccount !== resolvedExpectedUserId
        ) {
          ignoredForeignAccountFiles += 1
          continue
        }
        const status = sanitizeSafeToken(intent.status)
        if (!status || !UNRESOLVED_INTENT_STATUSES.has(status.toLowerCase())) continue
        const fallbackId = entry.name.replace(/\.json$/i, '')
        const requestId = sanitizeSafeToken(intent.requestId ?? fallbackId)
        if (!requestId || seenIntentIds.has(requestId)) continue
        seenIntentIds.add(requestId)
        const operation = sanitizeSafeToken(intent.action ?? intent.operation ?? intent.kind)
        const idempotentMarkRead = isIdempotentReadStateOperation(operation)
        const lowerStatus = status.toLowerCase()
        const definitiveNoEffect = intent.definitiveNoEffect === true
        const hasSubmission =
          intent.hasSubmission === true ||
          (lowerStatus !== 'prepared' && !idempotentMarkRead && !definitiveNoEffect)
        const receiptPresent = lowerStatus !== 'prepared'
        const receiptState = lowerStatus === 'prepared' ? 'missing-receipt' : lowerStatus
        allUnresolvedIntents.push({
          sourcePath: reqPath,
          displayPath: `requests/${entry.name}`,
          lockDir: dir,
          requestId,
          operation,
          status,
          startedAt: sanitizeIsoTimestamp(intent.startedAt ?? intent.createdAt ?? intent.at),
          finishedAt: sanitizeIsoTimestamp(intent.finishedAt ?? intent.updatedAt),
          hasSubmission,
          definitiveNoEffect,
          idempotentMarkRead,
          receiptPresent,
          receiptState,
          unreadable: false,
          provenPreSubmission:
            !hasSubmission && (lowerStatus === 'prepared' || definitiveNoEffect)
        })
      }
    }
  } catch {
    // Non-fatal
  }

  // 3. BOSS <64-hex>/*.intent.json unresolved journal entries (even if lock file was absent),
  //    classified 1:1 with `recruiting-skills/packages/boss/scripts/journal.mjs#classifyJournalReceipt`.
  for (const subdir of hexSubdirs) {
    try {
      const subEntries = await fs.readdir(subdir.fullPath, { withFileTypes: true })
      for (const entry of subEntries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.intent.json')) {
          continue
        }
        const requestId = sanitizeSafeToken(entry.name.replace(/\.intent\.json$/i, ''))
        if (!requestId || seenIntentIds.has(requestId)) continue
        const intentPath = path.join(subdir.fullPath, entry.name)
        const intentInfo = await readReceiptFileStatus(intentPath)
        const intent = intentInfo.data ?? {}
        const receiptInfo = await readReceiptFileStatus(
          path.join(subdir.fullPath, `${requestId}.receipt.json`)
        )
        const receipt = receiptInfo.data
        const operation = sanitizeSafeToken(
          intent.operation ?? intent.action ?? receipt?.operation
        )
        const classification = classifyBossJournalReceipt(receiptInfo, { operation })
        if (!classification.unresolved) {
          continue
        }
        const idempotentMarkRead = isIdempotentReadStateOperation(operation)
        const receiptOutcome = sanitizeSafeToken(receipt?.outcome ?? receipt?.status)
        const definitiveNoEffect =
          receipt?.definitiveNoEffect === true || intent.definitiveNoEffect === true
        const subInfo = await inspectSubmissionFile(
          path.join(subdir.fullPath, `${requestId}.submission.json`)
        )
        const hasSubmission =
          subInfo.present ||
          receipt?.hasSubmission === true ||
          receipt?.submissionRecorded === true
        const unreadable = intentInfo.unreadable || receiptInfo.unreadable || subInfo.unreadable
        const status = !receiptInfo.present
          ? (sanitizeSafeToken(intent.status) ?? 'prepared')
          : receiptInfo.unreadable || !receipt
            ? 'unreadable-receipt'
            : (sanitizeSafeToken(receiptOutcome ?? classification.state) ?? 'unknown')
        seenIntentIds.add(requestId)
        allUnresolvedIntents.push({
          sourcePath: intentPath,
          displayPath: `${subdir.shortLabel}/${entry.name}`,
          lockDir: subdir.fullPath,
          requestId,
          operation,
          status,
          startedAt: sanitizeIsoTimestamp(intent.startedAt ?? intent.createdAt ?? intent.at),
          finishedAt: sanitizeIsoTimestamp(
            receipt?.finishedAt ?? receipt?.updatedAt ?? intent.finishedAt
          ),
          hasSubmission,
          definitiveNoEffect,
          idempotentMarkRead,
          receiptPresent: receiptInfo.present,
          receiptState: classification.state,
          unreadable,
          provenPreSubmission: Boolean(
            !unreadable &&
              !hasSubmission &&
              ((!receiptInfo.present && classification.state === 'missing-receipt') ||
                definitiveNoEffect)
          )
        })
      }
    } catch {
      // Non-fatal
    }
  }

  allUnresolvedIntents.sort((a, b) => {
    const ta = a.startedAt ?? a.finishedAt ?? ''
    const tb = b.startedAt ?? b.finishedAt ?? ''
    if (ta !== tb) {
      if (!ta) return 1
      if (!tb) return -1
      return ta.localeCompare(tb)
    }
    return a.requestId.localeCompare(b.requestId)
  })

  const unresolvedIntents = allUnresolvedIntents.filter((i) => !i.idempotentMarkRead)

  // Item #293 P0: 4-Platform Intent-Corroborated Session Mutex Rule.
  // - `.last-request.json.lock` (`pacing_mutex`) is ALWAYS self-healing and excluded from `staleLocks` / `activePidLocks`.
  // - On BOSS, Liepin, and 51job, `account-sessions/<hash>.lock` (`session_mutex`) with `pidAlive === false`
  //   is self-healing when there are 0 corroborating unresolved write intents (`unresolvedIntents.length === 0`
  //   in matching `.state.json` / journal). Only classify it as a blocking stale write lock when a corroborating
  //   unresolved write intent exists!
  for (const lock of locks) {
    if (lock.lockKind !== 'session_mutex') continue
    const fileName = path.basename(lock.lockPath)
    const stem = fileName.replace(/\.lock$/i, '')
    const siblingStatePath = path.resolve(lock.lockDir, `${stem}.state.json`)
    const siblingStateInfo = await readReceiptFileStatus(siblingStatePath)
    const siblingStateExists = siblingStateInfo.present && !siblingStateInfo.unreadable

    if (siblingStateInfo.present && siblingStateInfo.unreadable) {
      lock.unreadable = true
      lock.provenPreSubmission = false
      continue
    }

    const matchingIntents = lock.requestId
      ? unresolvedIntents.filter((i) => i.requestId === lock.requestId)
      : siblingStateExists
        ? unresolvedIntents.filter((i) => path.resolve(i.sourcePath) === siblingStatePath)
        : unresolvedIntents

    if (matchingIntents.length > 0) {
      const primaryIntent = matchingIntents[0]!
      if (!lock.requestId) {
        lock.requestId = primaryIntent.requestId
      }
      lock.operation = lock.operation ?? primaryIntent.operation
      lock.intentPresent = true
      lock.intentStatus = lock.intentStatus ?? primaryIntent.status
      lock.hasSubmission = lock.hasSubmission || primaryIntent.hasSubmission
      lock.definitiveNoEffect = lock.definitiveNoEffect || primaryIntent.definitiveNoEffect
      lock.receiptPresent = lock.receiptPresent || primaryIntent.receiptPresent
      lock.receiptState = lock.receiptState ?? primaryIntent.receiptState
      lock.unreadable = lock.unreadable || primaryIntent.unreadable
      lock.provenPreSubmission = Boolean(
        !lock.unreadable &&
          lock.pidAlive === false &&
          !lock.hasSubmission &&
          primaryIntent.provenPreSubmission
      )
    } else if (lock.pidAlive === false && !lock.unreadable) {
      lock.suppressedSelfHealing = true
    }
  }

  const selfHealingLocks = locks.filter((l) => l.suppressedSelfHealing)
  const staleLocks = locks.filter(
    (l) => l.stale && !l.suppressedIdempotentMarkRead && !l.suppressedSelfHealing
  )
  const suppressedMarkReadLocks = locks.filter(
    (l) => l.suppressedIdempotentMarkRead && !l.suppressedSelfHealing
  )
  const activePidLocks = locks.filter(
    (l) => l.pidAlive === true && l.lockKind !== 'pacing_mutex'
  )

  return {
    locks,
    staleLocks,
    suppressedMarkReadLocks,
    selfHealingLocks,
    activePidLocks,
    unresolvedIntents,
    allUnresolvedIntents,
    ignoredForeignJournalDirs,
    ignoredForeignAccountFiles
  }
}

export function summarizeUnresolvedIntents(
  intents: ReadonlyArray<InspectedUnresolvedIntent>,
  maxItems = 50
): {
  unresolvedCount: number
  oldestUnresolvedAt: string | null
  newestUnresolvedAt: string | null
  unresolvedSummary: UnresolvedRequestSummaryItem[]
} {
  if (!intents || intents.length === 0) {
    return {
      unresolvedCount: 0,
      oldestUnresolvedAt: null,
      newestUnresolvedAt: null,
      unresolvedSummary: []
    }
  }
  const timestamps = intents
    .map((item) => item.startedAt ?? item.finishedAt)
    .filter((ts): ts is string => Boolean(ts))
    .sort()
  const oldestUnresolvedAt = timestamps[0] ?? null
  const newestUnresolvedAt = timestamps[timestamps.length - 1] ?? null
  const unresolvedSummary: UnresolvedRequestSummaryItem[] = intents
    .slice(0, Math.max(1, maxItems))
    .map((item) => ({
      requestId: item.requestId,
      operation: item.operation,
      startedAt: item.startedAt,
      ...(item.finishedAt ? { finishedAt: item.finishedAt } : {}),
      hasSubmission: item.hasSubmission,
      status: item.status
    }))
  return {
    unresolvedCount: intents.length,
    oldestUnresolvedAt,
    newestUnresolvedAt,
    unresolvedSummary
  }
}

export function formatLockTelemetrySummary(lock: {
  operation?: string | null
  requestId?: string | null
  pid?: number | null
  pidAlive?: boolean | null
  hasSubmission?: boolean | null
  receiptOutcome?: string | null
}): string {
  const parts: string[] = []
  parts.push(`操作=${lock.operation || '未知'}`)
  if (lock.requestId) {
    parts.push(`requestId=${lock.requestId}`)
  }
  if (lock.pidAlive === false) {
    parts.push(`进程存活=否${lock.pid ? `(PID ${lock.pid})` : ''}`)
  } else if (lock.pidAlive === true) {
    parts.push(`进程存活=是${lock.pid ? `(PID ${lock.pid})` : ''}`)
  } else if (lock.pid) {
    parts.push(`PID=${lock.pid}`)
  }
  if (typeof lock.hasSubmission === 'boolean') {
    parts.push(`提交证据=${lock.hasSubmission ? '有' : '无'}(hasSubmission=${lock.hasSubmission})`)
  }
  if (lock.receiptOutcome) {
    parts.push(`receipt=${lock.receiptOutcome}`)
  }
  return parts.join('，')
}

export async function archiveLockFileToResolved(
  lockPath: string,
  metadata: {
    requestId?: string | null
    operation?: string | null
    pid?: number | null
    pidAlive?: boolean | null
    hasSubmission?: boolean
    reason: string
    archivedBy: string
  }
): Promise<string | null> {
  try {
    const stat = await fs.lstat(lockPath)
    if (stat.isSymbolicLink()) return null
    const lockDir = path.dirname(lockPath)
    const resolvedDir = path.join(lockDir, 'resolved')
    await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })

    let originalContent: unknown = null
    if (stat.isFile()) {
      const raw = await fs.readFile(lockPath, 'utf8').catch(() => '')
      try {
        originalContent = raw.trim().startsWith('{') ? JSON.parse(raw) : raw.trim()
      } catch {
        originalContent = raw.trim()
      }
    }

    const safeReq = (metadata.requestId || 'lock').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const archivePath = path.join(resolvedDir, `${safeReq}.dsh-lock-archived-${stamp}.json`)
    const archivePayload = {
      archivedAt: new Date().toISOString(),
      archivedBy: metadata.archivedBy,
      reason: metadata.reason,
      requestId: metadata.requestId ?? null,
      operation: metadata.operation ?? null,
      pid: metadata.pid ?? null,
      pidAlive: metadata.pidAlive ?? null,
      hasSubmission: metadata.hasSubmission ?? false,
      lockFileName: path.basename(lockPath),
      originalLock: originalContent
    }
    await fs.writeFile(archivePath, `${JSON.stringify(archivePayload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })

    if (stat.isDirectory()) {
      await fs.rm(lockPath, { recursive: true, force: true })
    } else {
      await fs.unlink(lockPath)
    }
    return archivePath
  } catch {
    return null
  }
}

/**
 * Item #336: Safely settles a proven pre-submission (`status === 'prepared'`, `hasSubmission === false`,
 * `unreadable === false`) intent on disk for non-BOSS platforms (`zhilian`, `liepin`, `51job`) with
 * zero network calls and zero resend, preserving full audit fields in mode 0600 JSON.
 * STRICTLY refuses if `provenPreSubmission !== true` OR `hasSubmission === true` OR `unreadable === true`.
 */
export async function settlePreSubmissionIntentOfflineOnDisk(
  platform: PlatformId,
  intent: InspectedUnresolvedIntent,
  metadata: {
    reason: string
    archivedBy: string
    now?: () => number
  }
): Promise<boolean> {
  if (platform === 'boss') return false
  if (!intent.provenPreSubmission || intent.hasSubmission || intent.unreadable) {
    return false
  }
  const sourcePath = intent.sourcePath
  try {
    const stat = await fs.lstat(sourcePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return false
    const raw = await fs.readFile(sourcePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const doc = parsed as Record<string, unknown>
    const settledAt = new Date((metadata.now ?? Date.now)()).toISOString()

    if (platform === 'zhilian') {
      const currentStatus = typeof doc.status === 'string' ? doc.status.trim().toLowerCase() : ''
      if (currentStatus !== 'prepared' && doc.definitiveNoEffect !== true) return false
      if (doc.hasSubmission === true) return false
      const updated: Record<string, unknown> = {
        ...doc,
        status: 'confirmed-not-sent',
        hasSubmission: false,
        definitiveNoEffect: true,
        reconciled: true,
        reconciledDisposition: 'confirmed-not-sent',
        reconciledAt: settledAt,
        reconcileReason: metadata.reason,
        archivedBy: metadata.archivedBy,
        noRetryConfirmed: true
      }
      const tmpPath = `${sourcePath}.tmp-${process.pid}-${Date.now()}`
      await fs.writeFile(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
      await fs.rename(tmpPath, sourcePath)
      return true
    }

    // Liepin / 51job `account-sessions/<hash>.state.json`
    const intentsObj =
      doc.intents && typeof doc.intents === 'object' && !Array.isArray(doc.intents)
        ? (doc.intents as Record<string, unknown>)
        : null
    if (!intentsObj) return false
    let matchedKey: string | null = null
    for (const [k, v] of Object.entries(intentsObj)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as Record<string, unknown>
      if (k === intent.requestId || rec.requestId === intent.requestId) {
        matchedKey = k
        break
      }
    }
    if (!matchedKey) return false
    const targetRec = intentsObj[matchedKey] as Record<string, unknown>
    const currentStatus =
      typeof targetRec.status === 'string' ? targetRec.status.trim().toLowerCase() : ''
    if (currentStatus !== 'prepared' && targetRec.definitiveNoEffect !== true) return false
    const updatedIntents: Record<string, unknown> = {
      ...intentsObj,
      [matchedKey]: {
        ...targetRec,
        status: 'confirmed-not-sent',
        hasSubmission: false,
        definitiveNoEffect: true,
        reconciled: true,
        reconciledDisposition: 'confirmed-not-sent',
        reconciledAt: settledAt,
        reconcileReason: metadata.reason,
        archivedBy: metadata.archivedBy,
        noRetryConfirmed: true
      }
    }
    const updatedDoc: Record<string, unknown> = {
      ...doc,
      intents: updatedIntents
    }
    const tmpPath = `${sourcePath}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(tmpPath, `${JSON.stringify(updatedDoc, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    await fs.rename(tmpPath, sourcePath)
    return true
  } catch {
    return false
  }
}

export const MULTI_DEVICE_COLLISION_SUSPECTED_CODE = 'MULTI_DEVICE_COLLISION_SUSPECTED' as const
export const MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE = 'MULTI_ACCOUNT_STATE_DIR_COLLISION' as const
export const ZHILIAN_ERROR_CIRCUIT_OPEN_CODE = 'ZHILIAN_ERROR_CIRCUIT_OPEN' as const
export const DEFAULT_ZHILIAN_401_COLLISION_THRESHOLD_24H = 3 as const
const MS_24H = 24 * 60 * 60 * 1000

export interface ZhilianMultiDeviceCollisionSignal {
  readonly code: typeof MULTI_DEVICE_COLLISION_SUSPECTED_CODE
  readonly count24h: number
  readonly threshold: number
  readonly latestAt: string | null
  readonly message: string
  readonly remediation: string
}

export interface ZhilianMultiAccountCollisionSignal {
  readonly code: typeof MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE
  readonly knownAccountIds: ReadonlyArray<string>
  readonly message: string
  readonly remediation: string
}

export interface ZhilianErrorCircuitSignal {
  readonly code: typeof ZHILIAN_ERROR_CIRCUIT_OPEN_CODE
  readonly cooldownUntil: string | null
  readonly consecutiveErrors: number | null
  readonly reason: string | null
  readonly message: string
  readonly remediation: string
}

export interface ZhilianHealthSignals {
  readonly collision401Count24h: number
  readonly multiDeviceCollision: ZhilianMultiDeviceCollisionSignal | null
  readonly multiAccountCollision: ZhilianMultiAccountCollisionSignal | null
  readonly errorCircuitOpen: ZhilianErrorCircuitSignal | null
}

function is401KickRecord(obj: Record<string, unknown>): boolean {
  const httpStatus = Number(obj.httpStatus ?? obj.status ?? obj.statusCode ?? NaN)
  if (httpStatus === 401) return true
  const rawBiz = obj.businessCode ?? obj.bizCode ?? obj.errorCode ?? obj.code
  if (rawBiz === 401 || String(rawBiz ?? '').trim() === '401') return true
  const combined = [
    obj.code,
    obj.errorCode,
    obj.reason,
    obj.message,
    obj.archiveReason,
    obj.businessMsg,
    obj.businessMsgSnippet
  ]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
  if (!combined) return false
  if (/MULTI_DEVICE_COLLISION_SUSPECTED/i.test(combined)) return true
  if (/\b401\b/.test(combined)) return true
  return /(?:ZHILIAN_SESSION_INVALID|SESSION_EXPIRED|SESSION_INVALID|LOGIN_REQUIRED|UNAUTHORIZED).*(?:401|踢|失效|过期)/i.test(
    combined
  )
}

function parseTimestampMsFromStopRecord(
  obj: Record<string, unknown>,
  fallbackMtimeMs?: number
): number | null {
  const candidates = [
    obj.occurredAt,
    obj.stoppedAt,
    obj.createdAt,
    obj.at,
    obj.timestamp,
    obj.updatedAt,
    obj.archivedAt
  ]
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 1_000_000_000_000) {
      return raw
    }
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return typeof fallbackMtimeMs === 'number' && Number.isFinite(fallbackMtimeMs)
    ? fallbackMtimeMs
    : null
}

function parseFutureIsoMs(raw: unknown, nowMs: number): { iso: string; ms: number } | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > nowMs) {
    return { iso: new Date(raw).toISOString(), ms: raw }
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    if (Number.isFinite(ms) && ms > nowMs) {
      return { iso: new Date(ms).toISOString(), ms }
    }
  }
  return null
}

/**
 * Item #332: Zero-network read-only inspection of Zhilian slot health signals on disk:
 *  1. `MULTI_DEVICE_COLLISION_SUSPECTED`: `>=3` `code=401` session kicks within rolling 24h
 *     across `resolved-stops/*.json` + active `platform-stop.json`.
 *  2. `ZHILIAN_ERROR_CIRCUIT_OPEN`: active consecutive-error circuit-breaker cooldown window
 *     persisted in `safety-budget.json` / `zhilian-safety-budget.json` / `error-circuit.json` / `platform-stop.json`.
 */
export async function inspectZhilianHealthSignals(
  slotDir: string,
  options: {
    now?: () => number
    collisionThreshold401In24h?: number
    windowMs?: number
  } = {}
): Promise<ZhilianHealthSignals> {
  const nowMs = (options.now ?? Date.now)()
  const threshold = Math.max(
    1,
    options.collisionThreshold401In24h ?? DEFAULT_ZHILIAN_401_COLLISION_THRESHOLD_24H
  )
  const windowMs = Math.max(60_000, options.windowMs ?? MS_24H)
  const cutoffMs = nowMs - windowMs

  let collision401Count24h = 0
  let latest401Ms: number | null = null
  let explicitCollisionDetected = false

  const inspectStopCandidate = async (filePath: string) => {
    try {
      const stat = await fs.lstat(filePath)
      if (stat.isSymbolicLink() || !stat.isFile()) return
      const obj = await readJsonSafe(filePath)
      if (!obj) return
      const tsMs = parseTimestampMsFromStopRecord(obj, stat.mtimeMs)
      if (tsMs === null || tsMs < cutoffMs || tsMs > nowMs + 5 * 60_000) return
      if (String(obj.code ?? '').trim().toUpperCase() === MULTI_DEVICE_COLLISION_SUSPECTED_CODE) {
        explicitCollisionDetected = true
      }
      if (is401KickRecord(obj)) {
        collision401Count24h += 1
        if (latest401Ms === null || tsMs > latest401Ms) {
          latest401Ms = tsMs
        }
      }
    } catch {
      // Non-fatal
    }
  }

  await inspectStopCandidate(path.join(slotDir, 'platform-stop.json'))
  const resolvedStopsDir = path.join(slotDir, 'resolved-stops')
  try {
    const rStat = await fs.lstat(resolvedStopsDir)
    if (!rStat.isSymbolicLink() && rStat.isDirectory()) {
      const entries = await fs.readdir(resolvedStopsDir, { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue
        await inspectStopCandidate(path.join(resolvedStopsDir, entry.name))
      }
    }
  } catch {
    // Missing resolved-stops dir is normal
  }

  // Also inspect Track 1's `account-diagnostics.json` (rolling 24h `kicks401` + `accountHistory`)
  let diagnosticsKicks24h = 0
  let multiAccountCollision: ZhilianMultiAccountCollisionSignal | null = null
  const diagnosticsFile = path.join(slotDir, 'account-diagnostics.json')
  try {
    const dStat = await fs.lstat(diagnosticsFile)
    if (!dStat.isSymbolicLink() && dStat.isFile()) {
      const diagObj = await readJsonSafe(diagnosticsFile)
      if (diagObj) {
        if (Array.isArray(diagObj.kicks401)) {
          for (const rawKick of diagObj.kicks401) {
            if (!rawKick || typeof rawKick !== 'object' || Array.isArray(rawKick)) continue
            const tsMs = parseTimestampMsFromStopRecord(rawKick as Record<string, unknown>)
            if (tsMs === null || tsMs < cutoffMs || tsMs > nowMs + 5 * 60_000) continue
            diagnosticsKicks24h += 1
            if (latest401Ms === null || tsMs > latest401Ms) {
              latest401Ms = tsMs
            }
          }
        }
        const rawHistory =
          diagObj.accountHistory &&
          typeof diagObj.accountHistory === 'object' &&
          !Array.isArray(diagObj.accountHistory)
            ? (diagObj.accountHistory as Record<string, unknown>)
            : null
        if (rawHistory) {
          const knownAccountIds = Object.keys(rawHistory)
            .map((k) => k.trim())
            .filter(Boolean)
          if (knownAccountIds.length > 1) {
            multiAccountCollision = {
              code: MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE,
              knownAccountIds,
              message: `同一非隔离智联状态目录检测到多账号混用历史（共 ${knownAccountIds.length} 个账号：${knownAccountIds.slice(0, 4).join(', ')}），极易触发账号异常风控。`,
              remediation:
                '请保持一机一号专用，或在渠道设置中为不同智联账号启用独立槽位隔离目录后再恢复自动寻聘。'
            }
          }
        }
      }
    }
  } catch {
    // Missing account-diagnostics.json is normal
  }

  collision401Count24h = Math.max(collision401Count24h, diagnosticsKicks24h)

  const multiDeviceCollision: ZhilianMultiDeviceCollisionSignal | null =
    explicitCollisionDetected || collision401Count24h >= threshold
      ? {
          code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
          count24h: Math.max(collision401Count24h, explicitCollisionDetected ? threshold : 0),
          threshold,
          latestAt: latest401Ms !== null ? new Date(latest401Ms).toISOString() : null,
          message: `近 24 小时内检测到 ${Math.max(collision401Count24h, explicitCollisionDetected ? threshold : 0)} 次智联 401 强制踢线（阈值 ${threshold} 次），疑似存在多设备/多端同时登录同一账号碰撞，极易触发账号异常风控（100715）。`,
          remediation:
            '请立即排查是否在其他电脑、手机或旧自动化脚本登录了同一智联账号，保持一机一号专用并稳定后再恢复自动寻聘。'
        }
      : null

  // Inspect active ZHILIAN_ERROR_CIRCUIT_OPEN state across known local safety-state / safety-budget / circuit files
  let errorCircuitOpen: ZhilianErrorCircuitSignal | null = null
  const circuitFiles = [
    path.join(slotDir, 'safety-state.json'),
    path.join(slotDir, 'safety-budget.json'),
    path.join(slotDir, 'zhilian-safety-budget.json'),
    path.join(slotDir, 'error-circuit.json'),
    path.join(slotDir, 'platform-stop.json')
  ]
  for (const filePath of circuitFiles) {
    try {
      const stat = await fs.lstat(filePath)
      if (stat.isSymbolicLink() || !stat.isFile()) continue
      const obj = await readJsonSafe(filePath)
      if (!obj) continue
      const safetyBudgetObj =
        obj.safetyBudget && typeof obj.safetyBudget === 'object' && !Array.isArray(obj.safetyBudget)
          ? (obj.safetyBudget as Record<string, unknown>)
          : null
      const circuitObj =
        obj.errorCircuit && typeof obj.errorCircuit === 'object' && !Array.isArray(obj.errorCircuit)
          ? (obj.errorCircuit as Record<string, unknown>)
          : safetyBudgetObj ?? obj
      const codeStr = String(circuitObj.code ?? obj.code ?? '')
        .trim()
        .toUpperCase()
      const futureUntil =
        parseFutureIsoMs(circuitObj.endpointErrorCooldownUntil, nowMs) ??
        parseFutureIsoMs(circuitObj.openUntil, nowMs) ??
        parseFutureIsoMs(circuitObj.circuitOpenUntil, nowMs) ??
        parseFutureIsoMs(circuitObj.errorCircuitOpenUntil, nowMs) ??
        parseFutureIsoMs(circuitObj.cooldownUntil, nowMs) ??
        parseFutureIsoMs(obj.endpointErrorCooldownUntil, nowMs) ??
        parseFutureIsoMs(obj.errorCircuitOpenUntil, nowMs) ??
        parseFutureIsoMs(obj.circuitOpenUntil, nowMs)
      const isCircuitCode = codeStr === ZHILIAN_ERROR_CIRCUIT_OPEN_CODE
      const hasEndpointCooldown = Boolean(
        parseFutureIsoMs(circuitObj.endpointErrorCooldownUntil, nowMs) ??
          parseFutureIsoMs(obj.endpointErrorCooldownUntil, nowMs)
      )
      const isOpenFlag =
        circuitObj.open === true ||
        circuitObj.errorCircuitOpen === true ||
        circuitObj.endpointErrorCircuitOpen === true ||
        hasEndpointCooldown ||
        (Boolean(futureUntil) && (circuitObj !== obj || /error[-_]?circuit/i.test(filePath)))
      if (isCircuitCode || (isOpenFlag && futureUntil)) {
        const streaksObj =
          circuitObj.endpointErrorStreaks &&
          typeof circuitObj.endpointErrorStreaks === 'object' &&
          !Array.isArray(circuitObj.endpointErrorStreaks)
            ? (circuitObj.endpointErrorStreaks as Record<string, unknown>)
            : null
        const lastKey =
          typeof circuitObj.lastEndpointErrorKey === 'string' && circuitObj.lastEndpointErrorKey.trim()
            ? circuitObj.lastEndpointErrorKey.trim()
            : null
        const streakVal =
          lastKey && streaksObj && typeof streaksObj[lastKey] === 'number'
            ? streaksObj[lastKey]
            : streaksObj
              ? Math.max(
                  0,
                  ...Object.values(streaksObj).filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
                )
              : NaN
        const rawErrCount = Number(
          circuitObj.consecutiveErrors ??
            circuitObj.consecutiveFailures ??
            obj.consecutiveErrors ??
            (Number.isFinite(streakVal) && streakVal > 0 ? streakVal : NaN)
        )
        const consecutiveErrors = Number.isFinite(rawErrCount) ? Math.max(0, Math.trunc(rawErrCount)) : null
        const reasonStr =
          typeof (circuitObj.reason ?? circuitObj.lastEndpointErrorKey ?? obj.reason ?? obj.message) === 'string'
            ? String(circuitObj.reason ?? circuitObj.lastEndpointErrorKey ?? obj.reason ?? obj.message)
                .trim()
                .slice(0, 180)
            : null
        const untilIso = futureUntil?.iso ?? null
        errorCircuitOpen = {
          code: ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
          cooldownUntil: untilIso,
          consecutiveErrors,
          reason: reasonStr,
          message: `智联连续错误保护熔断已开启（${ZHILIAN_ERROR_CIRCUIT_OPEN_CODE}${consecutiveErrors ? `，连续错误 ${consecutiveErrors} 次` : ''}）${untilIso ? `，自动冷却至 ${untilIso}` : '，已自动暂停本窗口请求'}（防封保护机制，到期自动恢复）。`,
          remediation: untilIso
            ? `当前为防封连续错误保护熔断，无需人工解封；请等待至 ${untilIso} 后自动恢复，切勿反复重试。`
            : '当前为防封连续错误保护熔断，无需人工解封；请等待冷却窗口结束后自动恢复。'
        }
        break
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    collision401Count24h,
    multiDeviceCollision,
    multiAccountCollision,
    errorCircuitOpen
  }
}

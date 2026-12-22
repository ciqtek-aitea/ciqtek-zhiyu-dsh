import { createHash, randomUUID } from 'node:crypto'
import type fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ClearDeadLockResolvedDisposition,
  LocalRequestAuditProof,
  PlatformId,
  UnresolvedRequestSummaryItem
} from '../../shared/types.js'

export const HEX64_DIR_RE = /^[a-f0-9]{64}$/i
const HEX64_LOCK_PREFIX_RE = /^([a-f0-9]{12})[a-f0-9]{52}(\..+)$/i
const HEX64_FILE_PREFIX_RE = /^([a-f0-9]{64})\./i
const MAX_WORKSPACE_CONFIG_BYTES = 512 * 1024

export const IDEMPOTENT_READ_STATE_OPERATIONS = new Set([
  'mark-read',
  'communication-mark-read'
])

const SETTLED_TERMINAL_REQUEST_STATUSES = new Set([
  'confirmed',
  'failed',
  'definitive_no_effect',
  'cancelled',
  'aborted',
  'completed',
  'succeeded',
  'rejected',
  'rejected_no_change',
  'failed_no_effect',
  'abandoned_no_retry',
  'not-sent-user-confirmed-no-retry',
  'superseded',
  'resolved'
])

const ZHILIAN_CONTACT_ACTIONS = new Set(['send-message', 'request-attachment', 'greet'])

const ZHILIAN_PENDING_ACTION_STATUSES = new Set([
  'unknown',
  'submitted_or_unknown',
  'submitted',
  'pending',
  'dispatching'
])

function isDownloadOnlyRetryOperation(
  operation: string | null | undefined,
  kind: string | null | undefined
): boolean {
  const k = (kind ?? '').trim().toUpperCase()
  if (k === 'ATTACHMENT_DOWNLOAD_FAILED' || k === 'ONLINE_RESUME_EXPORT_FAILED') return true
  const op = (operation ?? '').trim().toLowerCase()
  return (
    op === 'download' ||
    op === 'download-attachment' ||
    op === 'attachment-download' ||
    op === 'attachment_download_failed' ||
    op === 'online-resume-export'
  )
}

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

export type InspectedLockKind = 'write_journal' | 'session_mutex' | 'pacing_mutex' | 'reconcile_mutex'

export interface InspectedLockRecord {
  lockPath: string
  displayPath: string
  lockDir: string
  lockKind: InspectedLockKind
  requestId: string | null
  operation: string | null
  /** Candidate primary UID (if attributable from lock/intent/receipt). */
  uid?: string | null
  /** All normalized candidate identity tokens attributable to this lock (uid/securityId/resumeNumber/candidateRef). */
  candidateIds?: string[]
  /** Item #558 P1-4: Upstream doctor write/read lock phase (`phase === 'write'` blocks even when `requestId` is lost). */
  phase: 'write' | 'read' | null
  /** Item #558 P1-4: True when a dead non-idempotent write lock (with or without requestId) requires manual review. */
  requiresManualReview: boolean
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

export type UnresolvedIntentArtifactKind =
  | 'zhilian_request_json'
  | 'boss_journal_intent_json'
  | 'account_session_state'
  | 'sqlite_action_event'
  | 'sqlite_actions_row'
  | 'sqlite_actions_unowned'
  | 'sqlite_contact_ledger'
  | 'intent_observation_json'
  | 'unfinished_contact_json'
  | 'candidate_skip_marker'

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
  /** Item #558 P0: Explicit storage class distinguishing read-only DB/collection evidence from mutable single-request JSON artifacts. */
  artifactKind?: UnresolvedIntentArtifactKind
  /** Item #558 P0: When true, `sourcePath` is strictly read-only evidence (e.g. SQLite ledger or multi-record collection) and MUST NEVER be overwritten, deleted, replaced, or moved as JSON. */
  readOnlyEvidence?: boolean
  /** Item #558 Round 2: Original unresolved request identity (NEVER mutated or substituted). */
  accountId?: string | null
  uid?: string | null
  /** All normalized candidate identity tokens attributable to this unresolved record (uid/securityId/resumeNumber/candidateRef). */
  candidateIds?: string[]
  jobNumber?: string | null
  roleKey?: string | null
}

export interface CandidateUnresolvedMatch {
  requestId: string | null
  operation: string | null
  status: string | null
  hasSubmission: boolean
  matchedCandidateId: string
  sourcePath: string
  displayPath: string
  sourceKind: 'unresolved_intent' | 'dead_write_lock'
}

export interface AuditCorruptHistoryResult {
  auditedCount: number
  auditedPaths: string[]
  archivedDeadLockPaths: string[]
  quarantinedCorruptPaths: string[]
  preservedCandidateSkipMarkers: string[]
}

export function isReadOnlyUnresolvedEvidence(
  intent: Pick<InspectedUnresolvedIntent, 'artifactKind' | 'readOnlyEvidence' | 'receiptState'> | null | undefined
): boolean {
  if (!intent) return false
  if (intent.readOnlyEvidence === true) return true
  if (
    intent.artifactKind === 'sqlite_action_event' ||
    intent.artifactKind === 'sqlite_actions_row' ||
    intent.artifactKind === 'sqlite_actions_unowned' ||
    intent.artifactKind === 'sqlite_contact_ledger' ||
    intent.artifactKind === 'intent_observation_json' ||
    intent.artifactKind === 'unfinished_contact_json' ||
    intent.artifactKind === 'candidate_skip_marker'
  ) {
    return true
  }
  return (
    intent.receiptState === 'sqlite-action-event-unknown' ||
    intent.receiptState === 'sqlite-actions-unknown' ||
    intent.receiptState === 'sqlite-actions-unowned' ||
    intent.receiptState === 'sqlite-contact-ledger-unknown' ||
    intent.receiptState === 'intent-observation-unresolved' ||
    intent.receiptState === 'unfinished-contact-unresolved' ||
    intent.receiptState === 'unfinished-contact-incomplete' ||
    intent.receiptState === 'untrusted-hold' ||
    intent.receiptState === 'hold-evidence-missing-or-changed' ||
    intent.receiptState === 'request-scope-conflict' ||
    intent.receiptState === 'request-unowned-terminal' ||
    intent.receiptState === 'candidate-skip-marker'
  )
}

export interface SlotSqliteInspectionError {
  code:
    | 'SQLITE_WAL_UNREADABLE'
    | 'SQLITE_READ_ERROR'
    | 'SQLITE_LEDGER_MISSING'
    | 'CORRUPT_INTENT_JSON'
    | 'INVALID_ACCOUNT_STATE_BINDING'
  path: string
  message: string
}

export interface InspectedDownloadFailure {
  sourcePath: string
  requestId: string | null
  operation: string | null
  kind: string | null
  accountId?: string | null
  uid?: string | null
  jobNumber?: string | null
  recordedAt: string | null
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
  /** Item #558 Pillar 4: SQLite unresolved requestIds proven settled by exact matching requests/*.json or resolved/*.zp-dead-lock-settled-*.json (without modifying SQLite). */
  reconciledSqliteRequestIds: string[]
  /** Item #558 Round 2 Sec 3: Read-only download failures (e.g. ATTACHMENT_DOWNLOAD_FAILED) separated strictly from non-repeatable outbound writes. */
  pendingDownloadFailures: InspectedDownloadFailure[]
  /** Item #558 Pillar 4: Fail-closed error when active WAL or SQLite ledger cannot be safely read (NEVER mistaken for 0 unresolved rows!). */
  sqliteInspectionError: SlotSqliteInspectionError | null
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

const SQLITE_DB_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii')
const SQLITE_JOURNAL_HEADER_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7])
const SQLITE_WAL_MAGIC_LE = 0x377f0682
const SQLITE_WAL_MAGIC_BE = 0x377f0683

const DATABASE_OR_SIDECAR_FILENAME_RE =
  /(?:\.(?:sqlite|sqlite3|db|db3|sdb|s3db|sl3)(?:-(?:wal|shm|journal))?|-(?:wal|shm|journal)|(?:^|[-_.])ledger(?:[-_.]|$))/i

const PROTECTED_NON_INTENT_BASENAMES = new Set([
  'platform-stop.json',
  'session.json',
  '当前配置.json',
  'chat-coexistence-verification.json',
  'account-diagnostics.json',
  'unfinished-contacts.json',
  'unfinished-contacts',
  'intent-observations',
  '.session-reviews',
  'skipped-candidates.json',
  'account-state-bindings.json'
])

/**
 * Upstream recruiting-skills (`611fc2d2+`) single-candidate / single-job non-blocking skip codes
 * plus host-side legacy alias. Never escalate to whole-account pause, urgent alert, or P1 incident.
 */
export const CANDIDATE_PRIOR_ACTION_SKIP_CODES: ReadonlySet<string> = new Set([
  'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
  'JOB_PRIOR_ACTION_UNKNOWN_SKIP',
  'CANDIDATE_UNRESOLVED_HISTORY_SKIPPED'
])

/**
 * Upstream recruiting-skills (`611fc2d2+`) read-only non-blocking `doctor` warning codes.
 * Must NEVER mark an account unschedulable, `write_blocked`, or trigger diagnostics/incident failures.
 */
export const NON_BLOCKING_DOCTOR_WARNING_CODES: ReadonlySet<string> = new Set([
  'STALE_PACING_LOCK_AUTO_RECLAIMABLE',
  'CANDIDATE_UNRESOLVED_SKIPPED',
  'STALE_LOCK_AUTO_ARCHIVABLE',
  'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE'
])

const PROTECTED_READONLY_DIR_SEGMENTS = new Set([
  'intent-observations',
  'unfinished-contacts',
  '.session-reviews'
])

export function isDatabaseOrProtectedArtifactPath(filePath: string): boolean {
  const expanded = path.resolve(expandHomeDirLocal(filePath))
  const base = path.basename(expanded).trim().toLowerCase()
  if (!base) return true
  if (PROTECTED_NON_INTENT_BASENAMES.has(base)) return true
  if (DATABASE_OR_SIDECAR_FILENAME_RE.test(base)) return true
  const segments = expanded.split(path.sep).map((s) => s.trim().toLowerCase())
  if (segments.some((seg) => PROTECTED_READONLY_DIR_SEGMENTS.has(seg))) return true
  return false
}

function bufferLooksLikeDatabaseOrBinary(buf: Buffer): string | null {
  if (buf.length >= SQLITE_DB_HEADER_MAGIC.length) {
    if (buf.subarray(0, SQLITE_DB_HEADER_MAGIC.length).equals(SQLITE_DB_HEADER_MAGIC)) {
      return 'sqlite3_magic'
    }
  }
  if (buf.length >= 4) {
    const u32 = buf.readUInt32BE(0)
    if (u32 === SQLITE_WAL_MAGIC_LE || u32 === SQLITE_WAL_MAGIC_BE) {
      return 'sqlite_wal_magic'
    }
  }
  if (buf.length >= SQLITE_JOURNAL_HEADER_MAGIC.length) {
    if (buf.subarray(0, SQLITE_JOURNAL_HEADER_MAGIC.length).equals(SQLITE_JOURNAL_HEADER_MAGIC)) {
      return 'sqlite_journal_magic'
    }
  }
  // Valid UTF-8 JSON never contains NUL bytes (catches SQLite -shm and arbitrary binary DBs regardless of extension)
  if (buf.includes(0x00)) {
    return 'binary_nul_bytes'
  }
  return null
}

/**
 * Item #558 P0: Hard filesystem guardrail preventing ANY database or sidecar file (identified by
 * content magic, binary NUL bytes, sibling `-wal`/`-shm`/`-journal` files, symlink status, OR name —
 * NEVER trusting filename extension alone!) from EVER being overwritten, deleted, replaced, or moved
 * via JSON/lock archival utilities.
 */
export async function assertNotDatabaseOrSidecarOnDisk(filePath: string): Promise<void> {
  const resolved = path.resolve(expandHomeDirLocal(filePath))
  if (isDatabaseOrProtectedArtifactPath(resolved)) {
    const err = new Error(
      `DATABASE_ARTIFACT_MUTATION_FORBIDDEN: 拒绝将数据库或受保护文件（${path.basename(resolved)}）作为 JSON/锁文件写入、替换、删除或移动。`
    ) as Error & { code?: string }
    err.code = 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
    throw err
  }
  for (const suffix of ['-wal', '-shm', '-journal'] as const) {
    try {
      await fs.lstat(`${resolved}${suffix}`)
      const err = new Error(
        `DATABASE_ARTIFACT_MUTATION_FORBIDDEN: 检测到目标存在 SQLite 附属文件（${path.basename(resolved)}${suffix}），拒绝按 JSON/锁文件处置。`
      ) as Error & { code?: string }
      err.code = 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
      throw err
    } catch (statErr) {
      if ((statErr as NodeJS.ErrnoException)?.code === 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN') {
        throw statErr
      }
    }
  }
  let stat: fsSync.Stats
  try {
    stat = await fs.lstat(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return
    }
    throw err
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    const err = new Error(
      `DATABASE_ARTIFACT_MUTATION_FORBIDDEN: 目标路径为软链或非常规文件（${path.basename(resolved)}），拒绝处置。`
    ) as Error & { code?: string }
    err.code = 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
    throw err
  }
  if (stat.size > 0) {
    const sampleSize = Math.min(stat.size, 256)
    const fh = await fs.open(resolved, 'r')
    try {
      const buf = Buffer.alloc(sampleSize)
      const { bytesRead } = await fh.read(buf, 0, sampleSize, 0)
      const magicReason = bufferLooksLikeDatabaseOrBinary(buf.subarray(0, bytesRead))
      if (magicReason) {
        const err = new Error(
          `DATABASE_ARTIFACT_MUTATION_FORBIDDEN: 文件内容命中数据库/二进制魔数（${magicReason}，${path.basename(resolved)}），严禁走 JSON 写入、替换、删除或移动。`
        ) as Error & { code?: string }
        err.code = 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
        throw err
      }
    } finally {
      await fh.close()
    }
  }
}

async function assertSafeContainedMutablePath(
  filePath: string,
  options: {
    allowedDir: string
    allowNestedSubdir?: boolean
    expectedSuffix?: string
  }
): Promise<string> {
  const resolved = path.resolve(expandHomeDirLocal(filePath))
  const resolvedAllowed = path.resolve(expandHomeDirLocal(options.allowedDir))
  const rel = path.relative(resolvedAllowed, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标路径越出允许目录范围（${path.basename(resolved)}）。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  if (!options.allowNestedSubdir && path.dirname(resolved) !== resolvedAllowed) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标文件未直接位于允许目录（${path.basename(resolved)}）。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  if (options.expectedSuffix && !resolved.toLowerCase().endsWith(options.expectedSuffix.toLowerCase())) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标文件后缀不符合预期（${path.basename(resolved)}）。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  const parentStat = await fs.lstat(path.dirname(resolved))
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标父目录为软链或无效目录。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  const realAllowed = await fs.realpath(resolvedAllowed)
  const realParent = await fs.realpath(path.dirname(resolved))
  const realRel = path.relative(realAllowed, realParent)
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标目录真实路径越界。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  if (!options.allowNestedSubdir && realParent !== realAllowed) {
    const err = new Error(
      `UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT: 目标父目录真实路径与允许目录不一致。`
    ) as Error & { code?: string }
    err.code = 'UNSAFE_ARTIFACT_PATH_OUTSIDE_SLOT'
    throw err
  }
  await assertNotDatabaseOrSidecarOnDisk(resolved)
  return resolved
}

/** Read-only SQLite `PRAGMA integrity_check` helper respecting active `-wal` without modifying the DB. */
export async function verifySqliteIntegrityReadOnly(
  dbPath: string
): Promise<{ ok: boolean; error: string | null }> {
  const resolved = path.resolve(expandHomeDirLocal(dbPath))
  let dbStat: fsSync.Stats
  try {
    dbStat = await fs.lstat(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, error: null }
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    return { ok: false, error: 'SQLITE_NOT_REGULAR_FILE' }
  }
  let hasActiveWal = false
  try {
    const walStat = await fs.lstat(`${resolved}-wal`)
    hasActiveWal = Boolean(!walStat.isSymbolicLink() && walStat.isFile() && walStat.size > 0)
  } catch {
    hasActiveWal = false
  }
  const encodedPath = resolved.split(path.sep).map(encodeURIComponent).join('/')
  let db: DatabaseSync | null = null
  try {
    try {
      db = new DatabaseSync(`file:${encodedPath}?mode=ro`, { readOnly: true })
    } catch (roErr) {
      if (hasActiveWal) {
        return { ok: false, error: roErr instanceof Error ? roErr.message : String(roErr) }
      }
      db = new DatabaseSync(`file:${encodedPath}?mode=ro&immutable=1`, { readOnly: true })
    }
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>
    const ok =
      rows.length === 1 && String(rows[0]?.integrity_check ?? '').trim().toLowerCase() === 'ok'
    return { ok, error: ok ? null : String(rows[0]?.integrity_check ?? 'integrity_check failed') }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    try {
      db?.close()
    } catch {
      // ignore close failure
    }
  }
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

export function isReconcileMutexLockFilename(name: string): boolean {
  const base = path.basename(name).trim().toLowerCase()
  return base === 'reconcile.lock' || base.endsWith('.reconcile.lock')
}

export function isReconcileMutexLockOperation(op?: string | null): boolean {
  if (!op) return false
  const lower = op.trim().toLowerCase().replace(/_/g, '-')
  return lower === 'reconcile' || lower === 'journal-reconcile'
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
    (isSelfHealingPacingLockOperation(lockDetails.operation) ||
      isReconcileMutexLockOperation(lockDetails.operation)) &&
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
  if (/\breconcile\.lock\b/i.test(msg) && !/\bpidAlive\s*=\s*true\b/i.test(msg)) {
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

const LIVE_ACTIVE_LOCK_ERROR_CODES = new Set([
  'ACCOUNT_LOCK_ACTIVE_PID',
  'ACCOUNT_LOCKED',
  'ACCOUNT_BUSY',
  'LOCK_BUSY'
])

/**
 * Returns true ONLY when a lock record represents a live running concurrent process (`pidAlive === true`).
 * Historical dead locks (`pidAlive === false` or missing PID) are NEVER account-wide concurrent locks.
 */
export function isLiveConcurrentLock(
  lock: Pick<InspectedLockRecord, 'pidAlive' | 'lockKind'> | null | undefined
): boolean {
  return Boolean(lock && lock.pidAlive === true && lock.lockKind !== 'pacing_mutex')
}

/**
 * Distinguishes live concurrent-process lock contention from historical unresolved write records.
 * Only live PID contention blocks scheduling at the account level.
 */
export function isActiveLiveLockError(
  code?: string | null,
  message?: string | null,
  lockDetails?: { pidAlive?: boolean | null } | null
): boolean {
  if (lockDetails?.pidAlive === true) return true
  if (lockDetails?.pidAlive === false) return false
  const upper = (code ?? '').trim().toUpperCase()
  if (upper === 'ACCOUNT_LOCK_ACTIVE_PID') return true
  const combined = `${code ?? ''} ${message ?? ''}`
  if (/\bpidAlive\s*=\s*true\b|进程存活\s*=\s*是|活跃进程持有账号|活跃写进程锁/i.test(combined)) {
    return true
  }
  if (/\bpidAlive\s*=\s*false\b|进程存活\s*=\s*否|历史未决|历史结果不明/i.test(combined)) {
    return false
  }
  return Boolean(upper && LIVE_ACTIVE_LOCK_ERROR_CODES.has(upper) && /活跃|运行中|并发|alive/i.test(combined))
}

const CANDIDATE_ID_FIELD_KEYS = [
  'uid',
  'userId',
  'userMasterId',
  'geekId',
  'friendId',
  'rawUid',
  'encryptGeekId',
  'candidateId',
  'candidateRef',
  'resumeNumber',
  'resumeId',
  'securityId',
  'conversationId',
  'imUserId',
  'targetUid',
  'targetCandidateId',
  'targetRef'
] as const

const CANDIDATE_NESTED_CONTAINER_KEYS = [
  'candidate',
  'conversation',
  'target',
  'input',
  'payload',
  'params',
  'meta'
] as const

export function sanitizeCandidateIdToken(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null
    return String(value)
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 1024) return null
  if (/[\s"'`{}[\]<>\\]/.test(trimmed)) return null
  return trimmed
}

/**
 * Extracts all normalized candidate identity tokens (uid, userId, geekId, securityId, resumeNumber,
 * candidateRef, etc.) from a lock/intent/tool input object while excluding account-owner IDs.
 */
export function extractCandidateIdsFromObject(
  value: unknown,
  options?: { excludeIds?: ReadonlySet<string>; maxDepth?: number }
): string[] {
  const found = new Set<string>()
  const excludeIds = options?.excludeIds
  const maxDepth = options?.maxDepth ?? 2

  const visit = (node: unknown, depth: number, inheritedExclude?: ReadonlySet<string>): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    const rec = node as Record<string, unknown>
    let effectiveExclude = inheritedExclude ?? excludeIds
    const localOwnerIds: string[] = []
    for (const ownerKey of ['accountId', 'expectedUserId', 'accountUserId', 'ownerUserId'] as const) {
      const tok = sanitizeCandidateIdToken(rec[ownerKey])
      if (tok) localOwnerIds.push(tok)
    }
    if (rec.account && typeof rec.account === 'object' && !Array.isArray(rec.account)) {
      const acctObj = rec.account as Record<string, unknown>
      for (const ownerKey of ['accountId', 'expectedUserId', 'userId', 'id'] as const) {
        const tok = sanitizeCandidateIdToken(acctObj[ownerKey])
        if (tok) localOwnerIds.push(tok)
      }
    }
    if (localOwnerIds.length > 0) {
      const merged = new Set<string>(effectiveExclude ?? [])
      for (const oid of localOwnerIds) merged.add(oid)
      effectiveExclude = merged
    }
    for (const key of CANDIDATE_ID_FIELD_KEYS) {
      const token = sanitizeCandidateIdToken(rec[key])
      if (token && !effectiveExclude?.has(token)) {
        found.add(token)
      }
    }
    if (Array.isArray(rec.candidateIds)) {
      for (const item of rec.candidateIds) {
        const token = sanitizeCandidateIdToken(item)
        if (token && !effectiveExclude?.has(token)) {
          found.add(token)
        }
      }
    }
    if (depth >= maxDepth) return
    for (const nestedKey of CANDIDATE_NESTED_CONTAINER_KEYS) {
      const child = rec[nestedKey]
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        visit(child, depth + 1, effectiveExclude)
      }
    }
    for (const arrayKey of ['candidates', 'targets', 'items'] as const) {
      const arr = rec[arrayKey]
      if (Array.isArray(arr)) {
        for (const elem of arr.slice(0, 50)) {
          if (elem && typeof elem === 'object' && !Array.isArray(elem)) {
            visit(elem, depth + 1, effectiveExclude)
          }
        }
      }
    }
  }

  visit(value, 0, excludeIds)
  return [...found]
}

export function getRecordCandidateIds(
  record: Pick<InspectedUnresolvedIntent | InspectedLockRecord, 'uid' | 'candidateIds'> | null | undefined
): string[] {
  if (!record) return []
  const out = new Set<string>()
  const uidTok = sanitizeCandidateIdToken(record.uid)
  if (uidTok) out.add(uidTok)
  if (Array.isArray(record.candidateIds)) {
    for (const c of record.candidateIds) {
      const tok = sanitizeCandidateIdToken(c)
      if (tok) out.add(tok)
    }
  }
  return [...out]
}

const CORRUPT_OR_UNATTRIBUTABLE_RECEIPT_STATES = new Set([
  'unreadable-json',
  'unreadable-receipt',
  'untrusted-hold',
  'unfinished-contact-incomplete',
  'request-scope-conflict',
  'request-unowned-terminal',
  'sqlite-actions-unowned'
])

/**
 * Returns true when an unresolved record is corrupt or cannot be attributed to any specific candidate.
 * Such records MUST be audit-archived & skipped rather than locking the entire account.
 */
export function isCorruptOrUnattributableHistoricalIntent(
  intent: InspectedUnresolvedIntent | null | undefined
): boolean {
  if (!intent) return false
  const cids = getRecordCandidateIds(intent)
  if (cids.length > 0) return false
  return Boolean(
    intent.unreadable === true ||
      (intent.receiptState && CORRUPT_OR_UNATTRIBUTABLE_RECEIPT_STATES.has(intent.receiptState))
  )
}

/**
 * Candidate-level pre-write matcher: returns a match ONLY when the incoming target candidate
 * (same account slot + matching candidate identifier) hits a historical unresolved write record.
 * All other candidates return `null` (zero interception).
 */
export function matchCandidateHistoricalUnresolved(
  inspection: SlotLockInspectionResult | null | undefined,
  candidateHints: ReadonlyArray<string | null | undefined>
): CandidateUnresolvedMatch | null {
  if (!inspection) return null
  const normalizedHints = new Set<string>()
  for (const h of candidateHints) {
    const tok = sanitizeCandidateIdToken(h)
    if (tok) normalizedHints.add(tok)
  }
  if (normalizedHints.size === 0) return null

  for (const intent of inspection.unresolvedIntents) {
    if (intent.idempotentMarkRead) continue
    const intentIds = getRecordCandidateIds(intent)
    const hit = intentIds.find((id) => normalizedHints.has(id))
    if (hit) {
      return {
        requestId: intent.requestId || null,
        operation: intent.operation,
        status: intent.status,
        hasSubmission: intent.hasSubmission,
        matchedCandidateId: hit,
        sourcePath: intent.sourcePath,
        displayPath: intent.displayPath,
        sourceKind: 'unresolved_intent'
      }
    }
  }

  for (const lock of inspection.staleLocks) {
    if (lock.suppressedIdempotentMarkRead || lock.suppressedSelfHealing || lock.pidAlive === true) {
      continue
    }
    const lockIds = getRecordCandidateIds(lock)
    const hit = lockIds.find((id) => normalizedHints.has(id))
    if (hit) {
      return {
        requestId: lock.requestId,
        operation: lock.operation,
        status: lock.intentStatus ?? lock.receiptState ?? 'unknown',
        hasSubmission: lock.hasSubmission,
        matchedCandidateId: hit,
        sourcePath: lock.lockPath,
        displayPath: lock.displayPath,
        sourceKind: 'dead_write_lock'
      }
    }
  }

  return null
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
  if (name === 'account-diagnostics.lock') return false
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
  if (outcome === 'abandoned_no_retry' || data.status === 'abandoned_no_retry') {
    return { terminal: true, unresolved: false, state: 'abandoned_no_retry' }
  }
  if (
    outcome === 'not-sent-user-confirmed-no-retry' ||
    data.status === 'not-sent-user-confirmed-no-retry'
  ) {
    return { terminal: true, unresolved: false, state: 'not-sent-user-confirmed-no-retry' }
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
  phase: 'write' | 'read' | null
  startedAt: string | null
  candidateIds: string[]
  unreadable: boolean
} {
  const trimmed = raw.trim()
  if (!trimmed) {
    return {
      pid: null,
      requestId: null,
      operation: null,
      phase: null,
      startedAt: null,
      candidateIds: [],
      unreadable: false
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    return {
      pid: Number.isInteger(num) && num > 0 ? num : null,
      requestId: null,
      operation: null,
      phase: null,
      startedAt: null,
      candidateIds: [],
      unreadable: false
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          pid: null,
          requestId: null,
          operation: null,
          phase: null,
          startedAt: null,
          candidateIds: [],
          unreadable: true
        }
      }
      const rec = parsed as Record<string, unknown>
      const rawPid = rec.pid ?? rec.ownerPid
      const pid =
        typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null
      const requestId = sanitizeSafeToken(rec.requestId ?? rec.reqId)
      const operation = sanitizeSafeToken(
        rec.operation ?? rec.action ?? rec.kind ?? rec.mode
      )
      const rawPhase = typeof rec.phase === 'string' ? rec.phase.trim().toLowerCase() : ''
      const rawMode = typeof rec.mode === 'string' ? rec.mode.trim().toLowerCase() : ''
      const phase: 'write' | 'read' | null =
        rawPhase === 'write' || rawPhase === 'read'
          ? rawPhase
          : rawMode === 'write'
            ? 'write'
            : null
      const startedAt = sanitizeIsoTimestamp(rec.startedAt ?? rec.at ?? rec.createdAt)
      const candidateIds = extractCandidateIdsFromObject(rec)
      return { pid, requestId, operation, phase, startedAt, candidateIds, unreadable: false }
    } catch {
      return {
        pid: null,
        requestId: null,
        operation: null,
        phase: null,
        startedAt: null,
        candidateIds: [],
        unreadable: true
      }
    }
  }
  return {
    pid: null,
    requestId: null,
    operation: null,
    phase: null,
    startedAt: null,
    candidateIds: [],
    unreadable: true
  }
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
    'account-diagnostics.lock',
    'account-state-bindings.json',
    'post-clear-cooldown.json',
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
  let stateDirAccessible = false
  try {
    const rootStat = await fs.lstat(dir)
    if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
      stateDirAccessible = true
    }
  } catch {
    stateDirAccessible = false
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

  let entries: fsSync.Dirent[] = []
  if (stateDirAccessible) {
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      entries = []
    }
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
  const settledOriginalRequests: Array<{
    requestId: string
    numericAccountId: string | null
    operation: string | null
    uid: string | null
    jobNumber: string | null
    roleKey: string | null
    recordedAt: string | null
    completionTimestampsMs?: number[]
    timestampInvalid?: boolean
    fileMtimeMs?: number | null
    status: string
    source: string
    fromRequestJson?: boolean
  }> = []
  const conflictedRequestIds = new Set<string>()
  const reconciledSqliteRequestIds: string[] = []
  const pendingDownloadFailures: InspectedDownloadFailure[] = []
  let sqliteInspectionError: SlotSqliteInspectionError | null = null

  const excludeAccountOwnerIds = resolvedExpectedUserId
    ? new Set<string>([resolvedExpectedUserId])
    : undefined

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
      const lockCandidateIdSet = new Set<string>(
        parsedLock.candidateIds.filter((id) => !excludeAccountOwnerIds?.has(id))
      )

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
            for (const cid of extractCandidateIdsFromObject(intentObj, { excludeIds: excludeAccountOwnerIds })) {
              lockCandidateIdSet.add(cid)
            }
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
            for (const cid of extractCandidateIdsFromObject(receiptObj, { excludeIds: excludeAccountOwnerIds })) {
              lockCandidateIdSet.add(cid)
            }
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
            for (const cid of extractCandidateIdsFromObject(zhilianIntentObj, { excludeIds: excludeAccountOwnerIds })) {
              lockCandidateIdSet.add(cid)
            }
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

      const isEmptyLockFile = !stat.isDirectory() && !lockReadFailed && rawContent.trim().length === 0
      const isPacingMutex =
        isPacingMutexLockFilename(target.fileName) || isSelfHealingPacingLockOperation(operation)
      const isReconcileMutex =
        !isPacingMutex &&
        (isReconcileMutexLockFilename(target.fileName) || isReconcileMutexLockOperation(operation))
      const lockKind: InspectedLockKind = isPacingMutex
        ? 'pacing_mutex'
        : isReconcileMutex
          ? 'reconcile_mutex'
          : target.sourceArea === 'account_sessions'
            ? 'session_mutex'
            : 'write_journal'

      const stale = pidAlive === false || (pid === null && ageMs >= staleLockThresholdMs)
      const suppressedSelfHealingReconcile =
        isReconcileMutex &&
        pidAlive !== true &&
        (pidAlive === false || isEmptyLockFile || ageMs >= staleLockThresholdMs)
      const suppressedIdempotentMarkRead =
        !isPacingMutex &&
        !isReconcileMutex &&
        !unreadable &&
        stale &&
        pidAlive === false &&
        parsedLock.phase !== 'write' &&
        isIdempotentReadStateOperation(operation)
      // Item #558 P1-4 + R1 Sec 4: Mirror upstream zhilian doctor.mjs — a promoted write lock (`phase === 'write'`)
      // MUST require manual review even when `requestId` is lost OR when PID is missing (fresh PID-less write lock)!
      const requiresManualReview = Boolean(
        !isPacingMutex &&
          !isReconcileMutex &&
          !suppressedIdempotentMarkRead &&
          ((stale && (parsedLock.phase === 'write' || Boolean(requestId) || unreadable)) ||
            (pid === null && (parsedLock.phase === 'write' || unreadable)))
      )

      const lowerIntentStatus = intentStatus?.toLowerCase() ?? ''
      // Item #558 R1 Sec 4: A missing request JSON file (`!intentPresent`) for a write lock with `requestId`
      // NEVER proves pre-submission! Only an explicit readable intent file proving `prepared` / `definitiveNoEffect`
      // with `hasSubmission === false` and `!receiptPresent` qualifies as `provenPreSubmission`.
      const provenPreSubmission = Boolean(
        !isPacingMutex &&
          !isReconcileMutex &&
          !unreadable &&
          pidAlive === false &&
          hasSubmission === false &&
          !receiptPresent &&
          intentPresent &&
          (definitiveNoEffect === true ||
            lowerIntentStatus === 'prepared' ||
            (target.sourceArea === 'hex_journal' && receiptState === 'missing-receipt'))
      )

      const lockCandidateIds = [...lockCandidateIdSet]
      locks.push({
        lockPath: target.lockPath,
        displayPath: target.displayPath,
        lockDir: target.lockDir,
        lockKind,
        requestId,
        operation,
        ...(lockCandidateIds.length > 0
          ? { uid: lockCandidateIds[0]!, candidateIds: lockCandidateIds }
          : {}),
        phase: parsedLock.phase,
        requiresManualReview,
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
        suppressedSelfHealing: isPacingMutex || suppressedSelfHealingReconcile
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
          const stateIntentCandidateIds = extractCandidateIdsFromObject(intent, {
            excludeIds: excludeAccountOwnerIds
          })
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
              !hasSubmission && (lowerStatus === 'prepared' || definitiveNoEffect),
            artifactKind: 'account_session_state',
            readOnlyEvidence: false,
            ...(stateIntentCandidateIds.length > 0
              ? { uid: stateIntentCandidateIds[0]!, candidateIds: stateIntentCandidateIds }
              : {})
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
        let reqFileMtimeMs: number | null = null
        try {
          const reqStat = await fs.lstat(reqPath)
          if (!reqStat.isSymbolicLink() && reqStat.isFile() && Number.isFinite(reqStat.mtimeMs)) {
            reqFileMtimeMs = reqStat.mtimeMs
          }
        } catch {
          reqFileMtimeMs = null
        }
        const intent = await readJsonSafe(reqPath)
        if (!intent) {
          // Item #558 R1 Sec 4: Corrupt or unreadable request JSON MUST fail closed (NEVER silently ignored as healthy!)
          sqliteInspectionError ??= {
            code: 'CORRUPT_INTENT_JSON',
            path: reqPath,
            message: `请求意图文件（requests/${entry.name}）损坏或无法解析，保守阻断外发写操作。`
          }
          const corruptReqId = sanitizeSafeToken(entry.name.replace(/\.json$/i, '')) ?? entry.name
          if (!seenIntentIds.has(corruptReqId)) {
            seenIntentIds.add(corruptReqId)
            allUnresolvedIntents.push({
              sourcePath: reqPath,
              displayPath: `requests/${entry.name}`,
              lockDir: dir,
              requestId: corruptReqId,
              operation: null,
              status: 'unreadable_json',
              startedAt: null,
              finishedAt: null,
              hasSubmission: true,
              definitiveNoEffect: false,
              idempotentMarkRead: false,
              receiptPresent: false,
              receiptState: 'unreadable-json',
              unreadable: true,
              provenPreSubmission: false,
              artifactKind: 'zhilian_request_json',
              readOnlyEvidence: false
            })
          }
          continue
        }
        const rawOwners = [intent.accountId, intent.account]
          .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
          .map((v) => normalizeExpectedUserId(v) ?? String(v).trim())
        const intentAccount = rawOwners.find(Boolean) ?? null
        if (
          options.platform === 'zhilian' &&
          resolvedExpectedUserId &&
          intentAccount &&
          !rawOwners.includes(resolvedExpectedUserId)
        ) {
          ignoredForeignAccountFiles += 1
          continue
        }
        const status = sanitizeSafeToken(intent.status)
        const fileReqId = entry.name.replace(/\.json$/i, '')
        const canonicalFileReqId = sanitizeSafeToken(fileReqId) ?? fileReqId
        const rawAction = sanitizeSafeToken(intent.action)
        const rawOperation = sanitizeSafeToken(intent.operation)
        const rawKindToken = sanitizeSafeToken(intent.kind)
        const actionKind =
          rawKindToken &&
          (ZHILIAN_CONTACT_ACTIONS.has(rawKindToken) || isIdempotentReadStateOperation(rawKindToken))
            ? rawKindToken
            : null
        const primaryActionForConflict = rawAction ?? rawOperation ?? actionKind ?? 'write'
        const operation = rawAction ?? rawOperation ?? actionKind ?? rawKindToken
        const declaredReqIds = [intent.requestId, intent.originalRequestId]
          .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
          .map((v) => String(v).trim())
        const hasOwnerConflict = Boolean(
          intentAccount && rawOwners.some((id) => id !== intentAccount)
        )
        const hasRequestIdConflict = declaredReqIds.some((id) => id !== fileReqId)
        const hasActionConflict = [rawAction, rawOperation, actionKind].some(
          (a) => a !== null && a !== primaryActionForConflict
        )
        if (
          options.platform === 'zhilian' &&
          (hasOwnerConflict || hasRequestIdConflict || hasActionConflict)
        ) {
          // Item #558 / 1f996939 parity: Contradictory attribution (accountId vs account,
          // filename vs requestId/originalRequestId, action vs operation/kind) MUST emit a
          // blocking scope conflict and block ALL referenced request IDs from terminal clearing!
          conflictedRequestIds.add(fileReqId)
          conflictedRequestIds.add(canonicalFileReqId)
          for (const declId of declaredReqIds) {
            conflictedRequestIds.add(declId)
            const sanitizedDecl = sanitizeSafeToken(declId)
            if (sanitizedDecl) conflictedRequestIds.add(sanitizedDecl)
          }
          const conflictKey = `request-scope-conflict:${fileReqId}`
          if (!seenIntentIds.has(conflictKey)) {
            seenIntentIds.add(conflictKey)
            const conflictCids = extractCandidateIdsFromObject(intent, {
              excludeIds: excludeAccountOwnerIds
            })
            allUnresolvedIntents.push({
              sourcePath: reqPath,
              displayPath: `requests/${entry.name}`,
              lockDir: dir,
              requestId: canonicalFileReqId,
              operation: 'write',
              status: 'unknown',
              startedAt: sanitizeIsoTimestamp(intent.startedAt ?? intent.createdAt ?? intent.at),
              finishedAt: null,
              hasSubmission: true,
              definitiveNoEffect: false,
              idempotentMarkRead: false,
              receiptPresent: true,
              receiptState: 'request-scope-conflict',
              unreadable: false,
              provenPreSubmission: false,
              artifactKind: 'zhilian_request_json',
              readOnlyEvidence: true,
              ...(resolvedExpectedUserId || intentAccount
                ? { accountId: resolvedExpectedUserId ?? intentAccount }
                : {}),
              ...(conflictCids.length > 0
                ? { uid: conflictCids[0]!, candidateIds: conflictCids }
                : {})
            })
          }
          continue
        }
        const requestId = canonicalFileReqId
        const intentUid = sanitizeSafeToken(intent.uid)
        const intentJobNumber = sanitizeSafeToken(intent.jobNumber ?? intent.jobId)
        const intentRoleKey = sanitizeSafeToken(intent.roleKey)
        const parseRawTsField = (rawVal: unknown): { present: boolean; ms: number | null; iso: string | null } => {
          if (rawVal === undefined || rawVal === null) return { present: false, ms: null, iso: null }
          if (typeof rawVal === 'string' && !rawVal.trim()) return { present: false, ms: null, iso: null }
          const iso = sanitizeIsoTimestamp(rawVal)
          if (!iso) return { present: true, ms: null, iso: null }
          const ms = Date.parse(iso)
          return Number.isFinite(ms) ? { present: true, ms, iso } : { present: true, ms: null, iso: null }
        }
        const tsReconciled = parseRawTsField(intent.reconciledAt)
        const tsFinished = parseRawTsField(intent.finishedAt)
        const tsUpdated = parseRawTsField(intent.updatedAt)
        const tsStarted = parseRawTsField(intent.startedAt ?? intent.createdAt)
        const tsAt = parseRawTsField(intent.at)
        const anyRawTsInvalid = [tsReconciled, tsFinished, tsUpdated, tsStarted, tsAt].some(
          (t) => t.present && t.ms === null
        )
        const tsContradiction = Boolean(
          (tsStarted.ms !== null && tsFinished.ms !== null && tsFinished.ms < tsStarted.ms) ||
            (tsStarted.ms !== null && tsReconciled.ms !== null && tsReconciled.ms < tsStarted.ms) ||
            (tsStarted.ms !== null && tsUpdated.ms !== null && tsUpdated.ms < tsStarted.ms)
        )
        const completionTimestampsMs = [tsReconciled.ms, tsFinished.ms, tsUpdated.ms, tsAt.ms].filter(
          (v): v is number => v !== null
        )
        const intentRecordedAt = tsReconciled.iso ?? tsFinished.iso ?? tsUpdated.iso ?? tsAt.iso ?? null
        const lowerStatus = (status ?? '').toLowerCase()
        if (requestId && lowerStatus && SETTLED_TERMINAL_REQUEST_STATUSES.has(lowerStatus)) {
          if (options.platform === 'zhilian' && !intentAccount && !isIdempotentReadStateOperation(operation)) {
            // Item #558 / 1f996939 parity: Unowned terminal file cannot settle and MUST preserve a blocking hold!
            conflictedRequestIds.add(fileReqId)
            conflictedRequestIds.add(requestId)
            const unownedKey = `request-unowned-terminal:${fileReqId}`
            if (!seenIntentIds.has(unownedKey)) {
              seenIntentIds.add(unownedKey)
              const unownedCids = extractCandidateIdsFromObject(intent, {
                excludeIds: excludeAccountOwnerIds
              })
              allUnresolvedIntents.push({
                sourcePath: reqPath,
                displayPath: `requests/${entry.name}`,
                lockDir: dir,
                requestId,
                operation: 'write',
                status: 'unknown',
                startedAt: sanitizeIsoTimestamp(intent.startedAt ?? intent.createdAt ?? intent.at),
                finishedAt: null,
                hasSubmission: true,
                definitiveNoEffect: false,
                idempotentMarkRead: false,
                receiptPresent: true,
                receiptState: 'request-unowned-terminal',
                unreadable: true,
                provenPreSubmission: false,
                artifactKind: 'zhilian_request_json',
                readOnlyEvidence: true,
                ...(resolvedExpectedUserId ? { accountId: resolvedExpectedUserId } : {}),
                ...(unownedCids.length > 0
                  ? { uid: unownedCids[0]!, candidateIds: unownedCids }
                  : {})
              })
            }
            continue
          }
          if (
            intentAccount &&
            (intent.reconciled === true ||
              intent.noRetryConfirmed === true ||
              Boolean(intentAccount) ||
              lowerStatus === 'confirmed' ||
              lowerStatus === 'definitive_no_effect')
          ) {
            settledOriginalRequests.push({
              requestId,
              numericAccountId: intentAccount,
              operation,
              uid: intentUid,
              jobNumber: intentJobNumber,
              roleKey: intentRoleKey,
              recordedAt: intentRecordedAt,
              completionTimestampsMs,
              timestampInvalid: anyRawTsInvalid || tsContradiction,
              fileMtimeMs: reqFileMtimeMs,
              status: lowerStatus,
              source: `requests/${entry.name}`,
              fromRequestJson: true
            })
          }
        }
        if (!status || !UNRESOLVED_INTENT_STATUSES.has(lowerStatus)) continue
        if (isDownloadOnlyRetryOperation(operation, sanitizeSafeToken(intent.kind))) {
          pendingDownloadFailures.push({
            sourcePath: reqPath,
            requestId,
            operation,
            kind: sanitizeSafeToken(intent.kind),
            ...(intentAccount ? { accountId: intentAccount } : {}),
            recordedAt: sanitizeIsoTimestamp(intent.updatedAt ?? intent.startedAt ?? intent.at)
          })
          continue
        }
        if (!requestId || seenIntentIds.has(requestId)) continue
        seenIntentIds.add(requestId)
        const idempotentMarkRead = isIdempotentReadStateOperation(operation)
        const definitiveNoEffect = intent.definitiveNoEffect === true
        const hasSubmission =
          intent.hasSubmission === true ||
          (lowerStatus !== 'prepared' && !idempotentMarkRead && !definitiveNoEffect)
        const receiptPresent = lowerStatus !== 'prepared'
        const receiptState = lowerStatus === 'prepared' ? 'missing-receipt' : lowerStatus
        const reqCandidateIds = extractCandidateIdsFromObject(intent, {
          excludeIds: excludeAccountOwnerIds
        })
        if (intentUid && !reqCandidateIds.includes(intentUid)) {
          reqCandidateIds.unshift(intentUid)
        }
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
            !hasSubmission && (lowerStatus === 'prepared' || definitiveNoEffect),
          artifactKind: 'zhilian_request_json',
          readOnlyEvidence: false,
          ...(intentAccount ? { accountId: intentAccount } : {}),
          ...(intentUid || reqCandidateIds[0] ? { uid: intentUid ?? reqCandidateIds[0]! } : {}),
          ...(reqCandidateIds.length > 0 ? { candidateIds: reqCandidateIds } : {}),
          ...(intentJobNumber ? { jobNumber: intentJobNumber } : {}),
          ...(intentRoleKey ? { roleKey: intentRoleKey } : {})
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
        const bossCandidateIds = [
          ...new Set([
            ...extractCandidateIdsFromObject(intent, { excludeIds: excludeAccountOwnerIds }),
            ...extractCandidateIdsFromObject(receipt, { excludeIds: excludeAccountOwnerIds })
          ])
        ]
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
          ),
          artifactKind: 'boss_journal_intent_json',
          readOnlyEvidence: false,
          ...(bossCandidateIds.length > 0
            ? { uid: bossCandidateIds[0]!, candidateIds: bossCandidateIds }
            : {})
        })
      }
    } catch {
      // Non-fatal
    }
  }

  // 3a. BOSS upstream `skipped-candidates.json` skip ledger (`recruiting-skills@611fc2d2+`):
  //     Read-only ingestion so host pre-write gate skips already-recorded candidates at 0-CLI-spawn.
  if (options.platform === 'boss') {
    const skippedLedgerDirs = [...hexSubdirs.map((s) => s.fullPath), dir]
    for (const ledgerDir of skippedLedgerDirs) {
      const ledgerPath = path.join(ledgerDir, 'skipped-candidates.json')
      const ledgerRec = await readJsonSafe(ledgerPath)
      if (!ledgerRec) continue
      const records = Array.isArray(ledgerRec.records) ? ledgerRec.records : []
      for (const rawItem of records) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
        const rec = rawItem as Record<string, unknown>
        const cids = extractCandidateIdsFromObject(rec, { excludeIds: excludeAccountOwnerIds })
        if (cids.length === 0) continue
        const reqId =
          sanitizeSafeToken(rec.requestId ?? rec.originalRequestId) ??
          `boss-skip:${cids[0]}`
        const dedupKey = `boss-skipped-candidates:${reqId}:${cids[0]}`
        if (seenIntentIds.has(dedupKey)) continue
        seenIntentIds.add(dedupKey)
        const op = sanitizeSafeToken(rec.operation ?? rec.originalOperation ?? rec.action)
        allUnresolvedIntents.push({
          sourcePath: ledgerPath,
          displayPath: path.relative(dir, ledgerPath) || 'skipped-candidates.json',
          lockDir: ledgerDir,
          requestId: reqId,
          operation: op,
          status: sanitizeSafeToken(rec.status ?? rec.originalStatus) ?? 'unknown',
          startedAt: sanitizeIsoTimestamp(rec.startedAt ?? rec.skippedAt ?? rec.recordedAt ?? rec.updatedAt),
          finishedAt: sanitizeIsoTimestamp(rec.finishedAt),
          hasSubmission: rec.hasSubmission !== false,
          definitiveNoEffect: false,
          idempotentMarkRead: isIdempotentReadStateOperation(op),
          receiptPresent: false,
          receiptState: 'boss-skipped-candidate',
          unreadable: false,
          provenPreSubmission: false,
          artifactKind: 'candidate_skip_marker',
          readOnlyEvidence: true,
          uid: cids[0]!,
          candidateIds: cids
        })
      }
    }
  }

  // 3b. Item #558 Pillar 4: Collect canonical offline dead-lock settlement records from
  // `<slotDir>/resolved/*.zp-dead-lock-settled-*.json` so read-only SQLite aggregation recognizes
  // exact already-confirmed original requests WITHOUT modifying production SQLite!
  if (options.platform === 'zhilian') {
    const resolvedDir = path.join(dir, 'resolved')
    try {
      const resolvedEntries = await fs.readdir(resolvedDir, { withFileTypes: true })
      for (const entry of resolvedEntries) {
        if (
          entry.isSymbolicLink() ||
          !entry.isFile() ||
          !entry.name.endsWith('.json') ||
          !entry.name.includes('.zp-dead-lock-settled-')
        ) {
          continue
        }
        const auditPath = path.join(resolvedDir, entry.name)
        const audit = await readJsonSafe(auditPath)
        if (!audit) continue
        const disp = sanitizeSafeToken(audit.disposition)?.toLowerCase()
        if (disp !== 'confirmed' && disp !== 'definitive_no_effect') continue
        if (audit.noRetryConfirmed !== true) continue
        const reqId = sanitizeSafeToken(audit.requestId)
        if (!reqId) continue
        const rawAcc = sanitizeSafeToken(audit.accountId)
        const numericAcc = rawAcc && /^\d+$/.test(rawAcc) ? rawAcc : null
        if (resolvedExpectedUserId && numericAcc && numericAcc !== resolvedExpectedUserId) {
          continue
        }
        const op = sanitizeSafeToken(audit.operation ?? audit.action)
        settledOriginalRequests.push({
          requestId: reqId,
          numericAccountId: numericAcc,
          operation: op,
          uid: sanitizeSafeToken(audit.uid),
          jobNumber: sanitizeSafeToken(audit.jobNumber ?? audit.jobId),
          roleKey: sanitizeSafeToken(audit.roleKey),
          recordedAt: sanitizeIsoTimestamp(audit.settledAt ?? audit.archivedAt),
          status: disp,
          source: `resolved/${entry.name}`,
          fromRequestJson: false
        })
      }
    } catch {
      // Absent resolved/ directory is normal
    }
  }

  // 4. Item #558 P1-4, Pillar 4 & R1 Sec 4: Merge per-account unresolved writes from Zhilian SQLite `action_events`
  // strictly read-only, WITHOUT modifying SQLite or forcing checkpoints:
  // - Honors `paths.dataRoot` from `当前配置.json` via `resolvePlatformLedgerSqlitePath`.
  // - Opens with `?mode=ro` FIRST so live uncheckpointed `-wal` transactions ARE read accurately!
  // - Falls back to `?mode=ro&immutable=1` ONLY when `-wal` is absent/empty (`walSize === 0`).
  // - Fails closed (`sqliteInspectionError`) if an active `-wal` is unreadable, DB is corrupt, OR a
  //   bound Zhilian workspace is missing its ledger DB (`SQLITE_LEDGER_MISSING`).
  // - Matches terminal rows and `requests/*.json` strictly by `(accountId, requestId, action, uid, jobNumber, timestamp)`
  //   with NO arbitrary `LIMIT 100` truncation!
  const matchesOriginalWriteEvidence = (
    unknownRec: {
      accountId?: string | null
      requestId: string
      operation?: string | null
      uid?: string | null
      jobNumber?: string | null
      roleKey?: string | null
      recordedAt?: string | null
    },
    terminalRec: {
      numericAccountId?: string | null
      accountId?: string | null
      requestId: string
      operation?: string | null
      uid?: string | null
      jobNumber?: string | null
      roleKey?: string | null
      roleKeyColumnAbsent?: boolean
      recordedAt?: string | null
      completionTimestampsMs?: number[]
      timestampInvalid?: boolean
      fileMtimeMs?: number | null
      fromRequestJson?: boolean
    },
    optionsMatch: { requireTimestampOrder?: boolean; allowRoleKeyCorroboratedByPeer?: boolean } = {}
  ): boolean => {
    if (terminalRec.requestId !== unknownRec.requestId) return false
    // Strict account ownership: missing terminal accountId NEVER clears a known-account unresolved record!
    const uAcc = unknownRec.accountId ?? null
    const tAcc = terminalRec.numericAccountId ?? terminalRec.accountId ?? null
    if (uAcc && (!tAcc || uAcc !== tAcc)) return false
    if (!uAcc && !tAcc) return false
    // Action MUST be present and match exactly (a `send-message` confirmed row NEVER resolves a `request-attachment` unknown!)
    const uOp = unknownRec.operation?.trim().toLowerCase() ?? null
    const tOp = terminalRec.operation?.trim().toLowerCase() ?? null
    if (uOp && (!tOp || uOp !== tOp)) return false
    // Candidate uid, jobNumber, and roleKey MUST be present and match whenever known on the original unresolved record!
    if (unknownRec.uid && (!terminalRec.uid || unknownRec.uid !== terminalRec.uid)) return false
    if (unknownRec.jobNumber && (!terminalRec.jobNumber || unknownRec.jobNumber !== terminalRec.jobNumber)) {
      return false
    }
    if (unknownRec.roleKey) {
      if (terminalRec.roleKey) {
        if (unknownRec.roleKey !== terminalRec.roleKey) return false
      } else {
        // Distinguish schema lacking `role_key` column (standard 8-col / legacy 7-col `action_events`)
        // from a row-level NULL or missing JSON field: ONLY allow when schema physically lacks the
        // `role_key` column AND a reliable peer source (`requests/<reqId>.json`) uniquely corroborated
        // the exact same `roleKey` with zero conflicts!
        const schemaLacksColWithPeerProof = Boolean(
          terminalRec.roleKeyColumnAbsent === true && optionsMatch.allowRoleKeyCorroboratedByPeer === true
        )
        if (!schemaLacksColWithPeerProof) return false
      }
    }
    // Reject contradictory or unparseable terminal timestamps unconditionally
    if (terminalRec.timestampInvalid === true) return false
    // Enforce chronological ordering against the original unresolved timestamp across ALL sources (SQLite + JSON + audit)!
    if (unknownRec.recordedAt) {
      const uMs = Date.parse(unknownRec.recordedAt)
      if (!Number.isFinite(uMs)) return false
      if (terminalRec.completionTimestampsMs && terminalRec.completionTimestampsMs.length > 0) {
        if (terminalRec.completionTimestampsMs.some((tMs) => !Number.isFinite(tMs) || tMs < uMs)) {
          return false
        }
      } else if (terminalRec.recordedAt) {
        const tMs = Date.parse(terminalRec.recordedAt)
        if (!Number.isFinite(tMs) || tMs < uMs) return false
      } else if (
        terminalRec.fromRequestJson === true &&
        typeof terminalRec.fileMtimeMs === 'number' &&
        Number.isFinite(terminalRec.fileMtimeMs)
      ) {
        if (terminalRec.fileMtimeMs < uMs) return false
      } else {
        return false
      }
    }
    return true
  }

  const sqliteTerminalEvents: Array<{
    accountId: string
    requestId: string
    operation: string | null
    uid: string | null
    jobNumber: string | null
    roleKey: string | null
    roleKeyColumnAbsent: boolean
    recordedAt: string | null
    status: string
    fromContactLedger?: boolean
  }> = []
  const sqliteLedgerRoleKeysByRequest = new Map<string, Set<string>>()

  // Item #558 / 1f996939 parity: Unanimous multi-source terminal settlement check across
  // `requests/*.json`, `resolved/*.zp-dead-lock-settled-*.json`, SQLite `action_events`, and
  // SQLite `ledger_documents(contactLedger)`. Rejects ANY scope/role/status conflict!
  const isSettledByUnanimousTerminals = (
    probeRec: {
      accountId?: string | null
      requestId: string
      operation?: string | null
      uid?: string | null
      jobNumber?: string | null
      roleKey?: string | null
      recordedAt?: string | null
    },
    opts: { allowSqliteOnlyWhenActionEventsAbsent?: boolean } = {}
  ): { settled: boolean; viaAuditOrJson: boolean } => {
    if (!probeRec.requestId || conflictedRequestIds.has(probeRec.requestId) || sqliteInspectionError) {
      return { settled: false, viaAuditOrJson: false }
    }
    const matchingJsonTerminals = settledOriginalRequests.filter(
      (s) => s.requestId === probeRec.requestId
    )
    const matchingSqliteTerminals = sqliteTerminalEvents.filter(
      (t) => t.requestId === probeRec.requestId
    )
    const allTerminals = [...matchingJsonTerminals, ...matchingSqliteTerminals]
    if (allTerminals.length === 0) {
      return { settled: false, viaAuditOrJson: false }
    }
    const ledgerRolesForReq = sqliteLedgerRoleKeysByRequest.get(probeRec.requestId)
    if (
      probeRec.roleKey &&
      ledgerRolesForReq &&
      [...ledgerRolesForReq].some((rk) => rk !== probeRec.roleKey)
    ) {
      return { settled: false, viaAuditOrJson: false }
    }
    if (
      probeRec.roleKey &&
      matchingJsonTerminals.some((s) => s.roleKey && s.roleKey !== probeRec.roleKey)
    ) {
      return { settled: false, viaAuditOrJson: false }
    }
    // Peer roleKey corroboration is ONLY granted when a peer source with explicit roleKey
    // (requests/*.json, resolved audit, or contactLedger) matches the exact original record!
    const peerCorroboratedRole = Boolean(
      !probeRec.roleKey ||
        matchingJsonTerminals.some(
          (s) => s.roleKey === probeRec.roleKey && matchesOriginalWriteEvidence(probeRec, s)
        ) ||
        matchingSqliteTerminals.some(
          (t) =>
            !t.roleKeyColumnAbsent &&
            t.roleKey === probeRec.roleKey &&
            matchesOriginalWriteEvidence(probeRec, t)
        )
    )
    if (
      !allTerminals.every((t) =>
        matchesOriginalWriteEvidence(probeRec, t, {
          requireTimestampOrder: true,
          allowRoleKeyCorroboratedByPeer: peerCorroboratedRole
        })
      )
    ) {
      return { settled: false, viaAuditOrJson: false }
    }
    const distinctStatuses = new Set(allTerminals.map((t) => t.status))
    if (distinctStatuses.size !== 1) {
      return { settled: false, viaAuditOrJson: false }
    }
    if (opts.allowSqliteOnlyWhenActionEventsAbsent === false && matchingJsonTerminals.length === 0) {
      return { settled: false, viaAuditOrJson: false }
    }
    return {
      settled: true,
      viaAuditOrJson: matchingJsonTerminals.length > 0 && matchingSqliteTerminals.length === 0
    }
  }

  if (options.platform === 'zhilian' && options.workspaceDir?.trim() && resolvedExpectedUserId) {
    const resolvedLedgerPath = await resolvePlatformLedgerSqlitePath('zhilian', options.workspaceDir)
    const wsExpanded = path.resolve(expandHomeDirLocal(options.workspaceDir.trim()))
    const dbCandidates = [
      ...(resolvedLedgerPath ? [resolvedLedgerPath] : []),
      path.resolve(wsExpanded, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite'),
      path.resolve(wsExpanded, 'zhilian-ledger.sqlite')
    ].filter((p, idx, arr) => arr.indexOf(p) === idx)

    let foundLedgerFile = false
    for (const dbPath of dbCandidates) {
      let dbStat: fsSync.Stats | null = null
      try {
        dbStat = await fs.lstat(dbPath)
      } catch {
        continue
      }
      if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) continue
      foundLedgerFile = true

      let hasActiveWal = false
      try {
        const walStat = await fs.lstat(`${dbPath}-wal`)
        hasActiveWal = Boolean(!walStat.isSymbolicLink() && walStat.isFile() && walStat.size > 0)
      } catch {
        hasActiveWal = false
      }

      const encodedPath = dbPath.split(path.sep).map(encodeURIComponent).join('/')
      const roUri = `file:${encodedPath}?mode=ro`
      const immUri = `file:${encodedPath}?mode=ro&immutable=1`

      let db: DatabaseSync | null = null
      try {
        try {
          db = new DatabaseSync(roUri, { readOnly: true })
        } catch (roErr) {
          if (hasActiveWal) {
            sqliteInspectionError = {
              code: 'SQLITE_WAL_UNREADABLE',
              path: dbPath,
              message: `智联账本存在活跃 WAL 日志但只读打开失败（${roErr instanceof Error ? roErr.message : String(roErr)}），拒绝降级 immutable 忽略未落盘写入；须人工核查后方可调度。`
            }
            break
          }
          db = new DatabaseSync(immUri, { readOnly: true })
        }

        const hasLedgerMetaTable = Boolean(
          db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_meta' LIMIT 1`)
            .get()
        )
        if (hasLedgerMetaTable) {
          const metaRow = db
            .prepare(`SELECT account_id FROM ledger_meta WHERE id = 1`)
            .get() as { account_id?: unknown } | undefined
          const metaAccountId = normalizeExpectedUserId(metaRow?.account_id)
          if (metaAccountId && metaAccountId !== resolvedExpectedUserId) {
            sqliteInspectionError = {
              code: 'INVALID_ACCOUNT_STATE_BINDING',
              path: dbPath,
              message: '智联账本 ledger_meta 账号归属与当前槽位绑定不一致，保守阻断外发写操作。'
            }
            break
          }
        }

        // Read any `role_key` recorded in `ledger_records` (present in standard 8-col Zhilian ledger)
        // so cross-table role conflicts are ALWAYS caught even when `action_events` has no `role_key` column!
        const hasLedgerRecordsTable = Boolean(
          db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_records' LIMIT 1`)
            .get()
        )
        if (hasLedgerRecordsTable) {
          const lrCols = new Set(
            (db.prepare('PRAGMA table_info(ledger_records)').all() as Array<{ name?: string }>).map((c) =>
              String(c.name ?? '').toLowerCase()
            )
          )
          if (lrCols.has('account_id') && lrCols.has('request_id') && lrCols.has('role_key')) {
            const lrRows = db
              .prepare(
                `SELECT request_id, role_key FROM ledger_records WHERE account_id = ? AND request_id IS NOT NULL AND role_key IS NOT NULL`
              )
              .all(resolvedExpectedUserId) as Array<{ request_id?: unknown; role_key?: unknown }>
            for (const lr of lrRows) {
              const rId = sanitizeSafeToken(lr.request_id)
              const rKey = sanitizeSafeToken(lr.role_key)
              if (!rId || !rKey) continue
              let set = sqliteLedgerRoleKeysByRequest.get(rId)
              if (!set) {
                set = new Set<string>()
                sqliteLedgerRoleKeysByRequest.set(rId, set)
              }
              set.add(rKey)
            }
          }
        }

        const actionEventUnknownRows: Array<{
          requestId: string
          status: string
          operation: string | null
          recordedAt: string | null
          uid: string | null
          jobNumber: string | null
          roleKey: string | null
        }> = []

        const hasActionEventsTable = Boolean(
          db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'action_events' LIMIT 1`)
            .get()
        )
        if (hasActionEventsTable) {
          const colRows = db.prepare('PRAGMA table_info(action_events)').all() as Array<{ name?: string }>
          const colNames = new Set(colRows.map((c) => String(c.name ?? '').toLowerCase()))
          const hasRoleKeyCol = colNames.has('role_key')
          const selectFields = [
            'request_id',
            'status',
            'action',
            'recorded_at',
            colNames.has('uid') ? 'uid' : 'NULL AS uid',
            colNames.has('job_number')
              ? 'job_number'
              : colNames.has('job_id')
                ? 'job_id AS job_number'
                : 'NULL AS job_number',
            hasRoleKeyCol ? 'role_key' : 'NULL AS role_key'
          ].join(', ')

          // Read ALL rows for this account without arbitrary LIMIT 100 truncation!
          const allAccountRows = db
            .prepare(
              `SELECT ${selectFields}
               FROM action_events
               WHERE account_id = ?
               ORDER BY recorded_at DESC`
            )
            .all(resolvedExpectedUserId) as Array<{
            request_id?: unknown
            status?: unknown
            action?: unknown
            recorded_at?: unknown
            uid?: unknown
            job_number?: unknown
            role_key?: unknown
          }>

          for (const row of allAccountRows) {
            const reqId = sanitizeSafeToken(row.request_id)
            const rawStatus = sanitizeSafeToken(row.status)
            if (!reqId || !rawStatus) continue
            const lowerSt = rawStatus.toLowerCase()
            const parsedRow = {
              requestId: reqId,
              status: rawStatus,
              operation: sanitizeSafeToken(row.action),
              recordedAt: sanitizeIsoTimestamp(row.recorded_at),
              uid: sanitizeSafeToken(row.uid),
              jobNumber: sanitizeSafeToken(row.job_number),
              roleKey: sanitizeSafeToken(row.role_key)
            }
            if (ZHILIAN_PENDING_ACTION_STATUSES.has(lowerSt)) {
              actionEventUnknownRows.push(parsedRow)
            } else if (SETTLED_TERMINAL_REQUEST_STATUSES.has(lowerSt)) {
              const ledgerRoles = sqliteLedgerRoleKeysByRequest.get(reqId)
              const singleLedgerRole =
                !hasRoleKeyCol && ledgerRoles && ledgerRoles.size === 1
                  ? [...ledgerRoles][0]!
                  : null
              sqliteTerminalEvents.push({
                accountId: resolvedExpectedUserId,
                requestId: reqId,
                operation: parsedRow.operation,
                uid: parsedRow.uid,
                jobNumber: parsedRow.jobNumber,
                roleKey: hasRoleKeyCol ? parsedRow.roleKey : singleLedgerRole,
                roleKeyColumnAbsent: !hasRoleKeyCol && !singleLedgerRole,
                recordedAt: parsedRow.recordedAt,
                status: lowerSt
              })
            }
          }
        }

        // Item #558 / 1f996939 parity: Also read `ledger_documents` (`kind = 'contactLedger'`) strictly read-only!
        const contactLedgerUnknownRows: Array<{
          requestId: string | null
          status: string
          operation: string | null
          recordedAt: string | null
          uid: string | null
          jobNumber: string | null
          roleKey: string | null
          scopeConflict: boolean
        }> = []

        const hasLedgerDocsTable = Boolean(
          db
            .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_documents' LIMIT 1`)
            .get()
        )
        if (hasLedgerDocsTable) {
          const docRows = db
            .prepare(`SELECT payload, updated_at FROM ledger_documents WHERE kind = 'contactLedger'`)
            .all() as Array<{ payload?: unknown; updated_at?: unknown }>
          for (const docRow of docRows) {
            let parsedDoc: unknown
            try {
              parsedDoc = JSON.parse(String(docRow.payload ?? ''))
            } catch {
              sqliteInspectionError ??= {
                code: 'CORRUPT_INTENT_JSON',
                path: dbPath,
                message: '智联账本 ledger_documents(contactLedger) JSON 损坏或无法解析，已保守阻断外发写操作。'
              }
              continue
            }
            const records =
              parsedDoc &&
              typeof parsedDoc === 'object' &&
              !Array.isArray(parsedDoc) &&
              Array.isArray((parsedDoc as Record<string, unknown>).records)
                ? ((parsedDoc as Record<string, unknown>).records as unknown[])
                : null
            if (!records) {
              sqliteInspectionError ??= {
                code: 'CORRUPT_INTENT_JSON',
                path: dbPath,
                message: '智联账本 ledger_documents(contactLedger) 缺少有效的 records 数组，已保守阻断外发写操作。'
              }
              continue
            }
            const docUpdatedAt = sanitizeIsoTimestamp(docRow.updated_at)
            for (const rawItem of records) {
              if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
              const rec = rawItem as Record<string, unknown>
              const rawAction = sanitizeSafeToken(rec.action)
              const rawOp = sanitizeSafeToken(rec.operation)
              const effectiveAction = rawAction ?? rawOp
              if (!effectiveAction || !ZHILIAN_CONTACT_ACTIONS.has(effectiveAction)) continue
              const owners = [rec.accountId, rec.account]
                .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
                .map((v) => normalizeExpectedUserId(v) ?? String(v).trim())
              const primaryOwner = owners.find(Boolean) ?? null
              if (primaryOwner && !owners.includes(resolvedExpectedUserId)) {
                continue
              }
              const ownerConflict = Boolean(primaryOwner && owners.some((o) => o !== primaryOwner))
              const opConflict = Boolean(rawAction && rawOp && rawAction !== rawOp)
              const declaredIds = [rec.requestId, rec.originalRequestId]
                .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
                .map((v) => String(v).trim())
              const idConflict =
                declaredIds.length > 1 && new Set(declaredIds).size > 1
              const reqId = sanitizeSafeToken(rec.requestId ?? rec.originalRequestId)
              const rawSt = sanitizeSafeToken(rec.status)
              if (!rawSt) continue
              const lowerSt = rawSt.toLowerCase()
              const recUid = sanitizeSafeToken(rec.uid)
              const recJob = sanitizeSafeToken(rec.jobNumber ?? rec.jobId)
              const recRoleKey = sanitizeSafeToken(rec.roleKey)
              const recAt = sanitizeIsoTimestamp(
                rec.recordedAt ?? rec.startedAt ?? rec.finishedAt ?? rec.updatedAt ?? rec.at ?? docUpdatedAt
              )
              if (ownerConflict || opConflict || idConflict) {
                for (const dId of declaredIds) {
                  conflictedRequestIds.add(dId)
                  const sId = sanitizeSafeToken(dId)
                  if (sId) conflictedRequestIds.add(sId)
                }
                contactLedgerUnknownRows.push({
                  requestId: reqId,
                  status: 'unknown',
                  operation: 'write',
                  recordedAt: recAt,
                  uid: recUid,
                  jobNumber: recJob,
                  roleKey: recRoleKey,
                  scopeConflict: true
                })
                continue
              }
              if (ZHILIAN_PENDING_ACTION_STATUSES.has(lowerSt)) {
                contactLedgerUnknownRows.push({
                  requestId: reqId,
                  status: rawSt,
                  operation: effectiveAction,
                  recordedAt: recAt,
                  uid: recUid,
                  jobNumber: recJob,
                  roleKey: recRoleKey,
                  scopeConflict: false
                })
              } else if (SETTLED_TERMINAL_REQUEST_STATUSES.has(lowerSt) && reqId && primaryOwner) {
                sqliteTerminalEvents.push({
                  accountId: primaryOwner,
                  requestId: reqId,
                  operation: effectiveAction,
                  uid: recUid,
                  jobNumber: recJob,
                  roleKey: recRoleKey,
                  roleKeyColumnAbsent: false,
                  recordedAt: recAt,
                  status: lowerSt,
                  fromContactLedger: true
                })
              }
            }
          }
        }

        for (const row of actionEventUnknownRows) {
          if (isDownloadOnlyRetryOperation(row.operation, null)) {
            pendingDownloadFailures.push({
              sourcePath: dbPath,
              requestId: row.requestId,
              operation: row.operation,
              kind: 'ATTACHMENT_DOWNLOAD_FAILED',
              accountId: resolvedExpectedUserId,
              ...(row.uid ? { uid: row.uid } : {}),
              ...(row.jobNumber ? { jobNumber: row.jobNumber } : {}),
              recordedAt: row.recordedAt
            })
            continue
          }
          const settlement = isSettledByUnanimousTerminals({
            accountId: resolvedExpectedUserId,
            ...row
          })
          if (settlement.settled) {
            if (settlement.viaAuditOrJson && !reconciledSqliteRequestIds.includes(row.requestId)) {
              reconciledSqliteRequestIds.push(row.requestId)
            }
            continue
          }
          if (seenIntentIds.has(row.requestId)) continue
          const idempotentMarkRead = isIdempotentReadStateOperation(row.operation)
          seenIntentIds.add(row.requestId)
          allUnresolvedIntents.push({
            sourcePath: dbPath,
            displayPath: 'zhilian-ledger.sqlite#action_events',
            lockDir: dir,
            requestId: row.requestId,
            operation: row.operation,
            status: row.status,
            startedAt: row.recordedAt,
            finishedAt: null,
            hasSubmission: true,
            definitiveNoEffect: false,
            idempotentMarkRead,
            receiptPresent: false,
            receiptState: 'sqlite-action-event-unknown',
            unreadable: false,
            provenPreSubmission: false,
            artifactKind: 'sqlite_action_event',
            readOnlyEvidence: true,
            accountId: resolvedExpectedUserId,
            ...(row.uid ? { uid: row.uid } : {}),
            ...(row.jobNumber ? { jobNumber: row.jobNumber } : {}),
            ...(row.roleKey ? { roleKey: row.roleKey } : {})
          })
        }

        let contactLedgerNoidIdx = 0
        for (const row of contactLedgerUnknownRows) {
          if (
            !row.scopeConflict &&
            row.requestId &&
            isSettledByUnanimousTerminals({
              accountId: resolvedExpectedUserId,
              requestId: row.requestId,
              operation: row.operation,
              uid: row.uid,
              jobNumber: row.jobNumber,
              roleKey: row.roleKey,
              recordedAt: row.recordedAt
            }).settled
          ) {
            continue
          }
          const effectiveReqId =
            row.requestId ?? `contact-ledger-noid:${++contactLedgerNoidIdx}`
          const dedupKey = row.scopeConflict
            ? `contact-ledger-conflict:${effectiveReqId}:${++contactLedgerNoidIdx}`
            : effectiveReqId
          if (seenIntentIds.has(dedupKey)) continue
          seenIntentIds.add(dedupKey)
          allUnresolvedIntents.push({
            sourcePath: dbPath,
            displayPath: 'zhilian-ledger.sqlite#ledger_documents(contactLedger)',
            lockDir: dir,
            requestId: effectiveReqId,
            operation: row.operation,
            status: row.status,
            startedAt: row.recordedAt,
            finishedAt: null,
            hasSubmission: true,
            definitiveNoEffect: false,
            idempotentMarkRead: false,
            receiptPresent: false,
            receiptState: row.scopeConflict
              ? 'request-scope-conflict'
              : 'sqlite-contact-ledger-unknown',
            unreadable: false,
            provenPreSubmission: false,
            artifactKind: 'sqlite_contact_ledger',
            readOnlyEvidence: true,
            accountId: resolvedExpectedUserId,
            ...(row.uid ? { uid: row.uid } : {}),
            ...(row.jobNumber ? { jobNumber: row.jobNumber } : {}),
            ...(row.roleKey ? { roleKey: row.roleKey } : {})
          })
        }
        break
      } catch (err) {
        sqliteInspectionError = {
          code: hasActiveWal ? 'SQLITE_WAL_UNREADABLE' : 'SQLITE_READ_ERROR',
          path: dbPath,
          message: `只读核查智联账本失败（${err instanceof Error ? err.message : String(err)}），不能按无未决写入放行，请人工核验本地账本状态。`
        }
        break
      } finally {
        try {
          db?.close()
        } catch {
          // ignore close failure
        }
      }
    }

    if (!foundLedgerFile) {
      sqliteInspectionError ??= {
        code: 'SQLITE_LEDGER_MISSING',
        path: dbCandidates[0]!,
        message: '已绑定智联账号工作区缺少本地账本（zhilian-ledger.sqlite），无法核验历史未决写入，已保守阻断外发写操作。'
      }
    }
  }

  // 4b. Item #558 P0 Followup (Fix ②): Merge unresolved & unowned SQLite `actions` rows into the
  // unified lock/intent inspection so Bridge, `recruit_channel_send`, `recruit_channel_request_attachment`,
  // and `recruit_channel_clear_dead_lock` share ONE consistent source of truth!
  if (options.platform && options.workspaceDir?.trim()) {
    const actionsInfo = await inspectPlatformSqliteUnresolvedActions(
      options.platform,
      options.workspaceDir,
      { expectedUserId: resolvedExpectedUserId }
    ).catch((err) => ({
      ledgerPath: null,
      exists: false,
      hasActionsTable: false,
      unresolvedActions: [] as InspectedSqliteUnresolvedAction[],
      ambiguousUnownedActions: [] as InspectedSqliteUnresolvedAction[],
      inspectionError: {
        code: 'SQLITE_READ_ERROR' as const,
        path: options.workspaceDir!.trim(),
        message: `只读核查 SQLite actions 失败（${err instanceof Error ? err.message : String(err)}），保守阻断。`
      }
    }))
    if (actionsInfo.inspectionError) {
      sqliteInspectionError ??= actionsInfo.inspectionError
    }
    for (const row of actionsInfo.unresolvedActions) {
      if (isDownloadOnlyRetryOperation(row.budget, null)) {
        pendingDownloadFailures.push({
          sourcePath: row.ledgerPath,
          requestId: row.requestId,
          operation: row.budget,
          kind: 'ATTACHMENT_DOWNLOAD_FAILED',
          ...(row.account ? { accountId: row.account } : {}),
          ...(row.uid ? { uid: row.uid } : {}),
          ...(row.jobNumber ? { jobNumber: row.jobNumber } : {}),
          recordedAt: row.updatedAt ?? row.createdAt
        })
        continue
      }
      if (seenIntentIds.has(row.requestId)) continue
      const idempotentMarkRead = isIdempotentReadStateOperation(row.budget)
      seenIntentIds.add(row.requestId)
      allUnresolvedIntents.push({
        sourcePath: row.ledgerPath,
        displayPath: `${path.basename(row.ledgerPath)}#actions`,
        lockDir: dir,
        requestId: row.requestId,
        operation: row.budget,
        status: row.status,
        startedAt: row.createdAt,
        finishedAt: row.updatedAt,
        hasSubmission: row.hasSubmission,
        definitiveNoEffect: false,
        idempotentMarkRead,
        receiptPresent: false,
        receiptState: 'sqlite-actions-unknown',
        unreadable: false,
        provenPreSubmission: row.provenPreSubmission,
        artifactKind: 'sqlite_actions_row',
        readOnlyEvidence: true,
        ...(row.account ? { accountId: row.account } : {}),
        ...(row.uid ? { uid: row.uid } : {}),
        ...(row.jobNumber ? { jobNumber: row.jobNumber } : {})
      })
    }
    for (const row of actionsInfo.ambiguousUnownedActions) {
      const unownedKey = `unowned:${row.requestId}:${row.rowid ?? 'na'}`
      if (seenIntentIds.has(row.requestId) || seenIntentIds.has(unownedKey)) continue
      seenIntentIds.add(unownedKey)
      allUnresolvedIntents.push({
        sourcePath: row.ledgerPath,
        displayPath: `${path.basename(row.ledgerPath)}#actions(unowned)`,
        lockDir: dir,
        requestId: row.requestId,
        operation: row.budget,
        status: row.status,
        startedAt: row.createdAt,
        finishedAt: row.updatedAt,
        hasSubmission: true,
        definitiveNoEffect: false,
        idempotentMarkRead: false,
        receiptPresent: false,
        receiptState: 'sqlite-actions-unowned',
        unreadable: false,
        provenPreSubmission: false,
        artifactKind: 'sqlite_actions_unowned',
        readOnlyEvidence: true,
        ...(row.uid ? { uid: row.uid } : {}),
        ...(row.jobNumber ? { jobNumber: row.jobNumber } : {})
      })
    }
  }

  // 5. Item #558 Round 2, R1 Sec 4 & 1f996939 parity: Read-only inspection of BOTH:
  // (a) Dual hierarchical content-addressed holds written by upstream `rememberUnfinished`:
  //     `<stateDir>/intent-observations/<sha256(String(accountId))>/<sha256(JSON.stringify(row))>.json`
  //     `<stateDir>/unfinished-contacts/<sha256(String(accountId))>/<sha256(JSON.stringify(row))>.json`
  //     (un-sorted JSON.stringify digest check, filename union, journal-first fallback, UNTRUSTED_HOLD,
  //     HOLD_EVIDENCE_MISSING_OR_CHANGED, null requestId preserved as blocking read-only evidence!)
  // (b) Backward-compatible flat `unfinished-contacts/*.json` / `unfinished-contacts.json` records.
  if (options.platform === 'zhilian') {
    const TERMINAL_UNFINISHED_STATES = new Set([
      ...SETTLED_TERMINAL_REQUEST_STATUSES
    ])
    const BOUND_REQUEST_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/

    // 5a. Dual hierarchical `intent-observations/<accountHash>/` & `unfinished-contacts/<accountHash>/`
    if (stateDirAccessible) {
      const inspectHierarchicalDirSafe = async (
        parentDir: string,
        subDir: string,
        folderLabel: 'intent-observations' | 'unfinished-contacts'
      ): Promise<{ files: string[]; unsafe: boolean }> => {
        try {
          const pStat = await fs.lstat(parentDir)
          if (pStat.isSymbolicLink() || !pStat.isDirectory()) {
            sqliteInspectionError ??= {
              code: 'INVALID_ACCOUNT_STATE_BINDING',
              path: parentDir,
              message: `智联未决证据目录（${folderLabel}）类型非法或为符号链接，已保守阻断外发写操作。`
            }
            return { files: [], unsafe: true }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { files: [], unsafe: false }
          }
          sqliteInspectionError ??= {
            code: 'CORRUPT_INTENT_JSON',
            path: parentDir,
            message: `智联未决证据目录（${folderLabel}）不可读取，已保守阻断外发写操作。`
          }
          return { files: [], unsafe: true }
        }
        try {
          const sStat = await fs.lstat(subDir)
          if (sStat.isSymbolicLink() || !sStat.isDirectory()) {
            sqliteInspectionError ??= {
              code: 'INVALID_ACCOUNT_STATE_BINDING',
              path: subDir,
              message: `智联账号未决证据子目录（${folderLabel}）类型非法或为符号链接，已保守阻断外发写操作。`
            }
            return { files: [], unsafe: true }
          }
          const entriesInSub = await fs.readdir(subDir)
          return { files: entriesInSub.filter((f) => f.endsWith('.json')), unsafe: false }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return { files: [], unsafe: false }
          }
          sqliteInspectionError ??= {
            code: 'CORRUPT_INTENT_JSON',
            path: subDir,
            message: `智联账号未决证据子目录（${folderLabel}）不可读取，已保守阻断外发写操作。`
          }
          return { files: [], unsafe: true }
        }
      }

      if (resolvedExpectedUserId) {
        const accountDirHash = createHash('sha256')
          .update(String(resolvedExpectedUserId))
          .digest('hex')
        const journalParent = path.join(dir, 'intent-observations')
        const inputParent = path.join(dir, 'unfinished-contacts')
        const journalDir = path.join(journalParent, accountDirHash)
        const inputDir = path.join(inputParent, accountDirHash)
        const [journalScan, inputScan] = await Promise.all([
          inspectHierarchicalDirSafe(journalParent, journalDir, 'intent-observations'),
          inspectHierarchicalDirSafe(inputParent, inputDir, 'unfinished-contacts')
        ])

        type ParsedBoundHold =
          | {
              isDownloadTask: true
              requestId: string | null
              operation: string | null
              kind: string | null
              uid: string | null
              jobNumber: string | null
              startedAt: string | null
            }
          | {
              isDownloadTask: false
              requestId: string | null
              operation: string
              uid: string | null
              jobNumber: string | null
              roleKey: string | null
              startedAt: string | null
              incomplete: boolean
            }

        const readBoundHoldAsync = async (
          folderDir: string,
          fname: string,
          expectedAccountId: string
        ): Promise<ParsedBoundHold | null> => {
          const fp = path.join(folderDir, fname)
          try {
            const fst = await fs.lstat(fp)
            if (fst.isSymbolicLink() || !fst.isFile()) return null
            const raw = JSON.parse(await fs.readFile(fp, 'utf8')) as unknown
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
            const rec = raw as Record<string, unknown>
            // Exact 1f996939 parity: digest(JSON.stringify(raw)) with NO key sorting + exact accountId string match!
            const actualDigest = createHash('sha256').update(JSON.stringify(raw)).digest('hex')
            if (`${actualDigest}.json` !== fname || rec.accountId !== String(expectedAccountId)) {
              return null
            }
            const expectedKey = [
              expectedAccountId,
              rec.uid,
              rec.roleKey,
              rec.jobNumber
            ].join(':')
            if (
              (rec.originalRequestId &&
                rec.requestId &&
                rec.originalRequestId !== rec.requestId) ||
              (rec.account != null && String(rec.account) !== String(expectedAccountId)) ||
              (rec.key != null && rec.key !== expectedKey)
            ) {
              return null
            }
            const rawAction = sanitizeSafeToken(rec.action)
            const rawKind = sanitizeSafeToken(rec.kind)
            const isDlTask =
              rawKind === 'ATTACHMENT_DOWNLOAD_FAILED' &&
              !(rawAction && ZHILIAN_CONTACT_ACTIONS.has(rawAction))
            const rawReqId = rec.requestId ?? rec.originalRequestId
            const validReqId =
              typeof rawReqId === 'string' && BOUND_REQUEST_ID_RE.test(rawReqId)
                ? rawReqId
                : null
            const recUid = sanitizeSafeToken(rec.uid)
            const recJob = sanitizeSafeToken(rec.jobNumber ?? rec.jobId)
            const recRoleKey = sanitizeSafeToken(rec.roleKey)
            const recStartedAt = sanitizeIsoTimestamp(
              rec.startedAt ?? rec.recordedAt ?? rec.updatedAt ?? rec.at
            )
            if (isDlTask) {
              return {
                isDownloadTask: true,
                requestId: validReqId,
                operation: rawAction,
                kind: rawKind,
                uid: recUid,
                jobNumber: recJob,
                startedAt: recStartedAt
              }
            }
            const incomplete = Boolean(
              !validReqId ||
                !recUid ||
                !recJob ||
                !rawAction ||
                rec.evidenceError
            )
            return {
              isDownloadTask: false,
              requestId: validReqId,
              operation: rawAction ?? rawKind ?? 'write',
              uid: recUid,
              jobNumber: recJob,
              roleKey: recRoleKey,
              startedAt: recStartedAt,
              incomplete
            }
          } catch {
            return null
          }
        }

        const unionNames = new Set<string>([...journalScan.files, ...inputScan.files])
        for (const fname of unionNames) {
          const original = await readBoundHoldAsync(journalDir, fname, resolvedExpectedUserId)
          const reported = await readBoundHoldAsync(inputDir, fname, resolvedExpectedUserId)
          const chosen = original ?? reported
          const chosenPath = original ? path.join(journalDir, fname) : path.join(inputDir, fname)
          const chosenDisplay = `${original ? 'intent-observations' : 'unfinished-contacts'}/${accountDirHash.slice(0, 12)}/${fname.slice(0, 12)}.json`
          if (!chosen) {
            // Item #558 / 1f996939 parity: Both copies invalid/tampered -> UNTRUSTED_HOLD (NEVER clearable!)
            const untrustedId = `untrusted-hold:${fname.slice(0, 16)}`
            if (!seenIntentIds.has(untrustedId)) {
              seenIntentIds.add(untrustedId)
              const rawUntrustedObj =
                (await readJsonSafe(path.join(journalDir, fname))) ??
                (await readJsonSafe(path.join(inputDir, fname)))
              const untrustedCids = rawUntrustedObj
                ? extractCandidateIdsFromObject(rawUntrustedObj, {
                    excludeIds: excludeAccountOwnerIds
                  })
                : []
              allUnresolvedIntents.push({
                sourcePath: chosenPath,
                displayPath: chosenDisplay,
                lockDir: dir,
                requestId: untrustedId,
                operation: 'write',
                status: 'unknown',
                startedAt: null,
                finishedAt: null,
                hasSubmission: true,
                definitiveNoEffect: false,
                idempotentMarkRead: false,
                receiptPresent: false,
                receiptState: 'untrusted-hold',
                unreadable: true,
                provenPreSubmission: false,
                artifactKind: 'intent_observation_json',
                readOnlyEvidence: true,
                accountId: resolvedExpectedUserId,
                ...(untrustedCids.length > 0
                  ? { uid: untrustedCids[0]!, candidateIds: untrustedCids }
                  : {})
              })
            }
            continue
          }
          if (chosen.isDownloadTask) {
            pendingDownloadFailures.push({
              sourcePath: chosenPath,
              requestId: chosen.requestId,
              operation: chosen.operation,
              kind: chosen.kind,
              accountId: resolvedExpectedUserId,
              ...(chosen.uid ? { uid: chosen.uid } : {}),
              ...(chosen.jobNumber ? { jobNumber: chosen.jobNumber } : {}),
              recordedAt: chosen.startedAt
            })
            continue
          }
          const missingOrChangedInput = Boolean(original && !reported)
          if (chosen.requestId && !chosen.incomplete) {
            const alreadyUnresolved = allUnresolvedIntents.find(
              (i) => i.requestId === chosen.requestId
            )
            if (alreadyUnresolved) {
              if (chosen.uid && !alreadyUnresolved.uid) alreadyUnresolved.uid = chosen.uid
              if (chosen.jobNumber && !alreadyUnresolved.jobNumber) {
                alreadyUnresolved.jobNumber = chosen.jobNumber
              }
              if (chosen.roleKey && !alreadyUnresolved.roleKey) {
                alreadyUnresolved.roleKey = chosen.roleKey
              }
              continue
            }
            const settledCheck = isSettledByUnanimousTerminals({
              accountId: resolvedExpectedUserId,
              requestId: chosen.requestId,
              operation: chosen.operation,
              uid: chosen.uid,
              jobNumber: chosen.jobNumber,
              roleKey: chosen.roleKey,
              recordedAt: chosen.startedAt
            })
            if (settledCheck.settled) {
              continue
            }
          }
          const effectiveReqId =
            chosen.requestId ?? `unfinished-noid:${fname.slice(0, 16)}`
          const dedupKey = chosen.incomplete
            ? `unfinished-incomplete:${fname.slice(0, 24)}`
            : effectiveReqId
          if (seenIntentIds.has(dedupKey)) continue
          seenIntentIds.add(dedupKey)
          allUnresolvedIntents.push({
            sourcePath: chosenPath,
            displayPath: chosenDisplay,
            lockDir: dir,
            requestId: effectiveReqId,
            operation: chosen.operation,
            status: 'unknown',
            startedAt: chosen.startedAt,
            finishedAt: null,
            hasSubmission: true,
            definitiveNoEffect: false,
            idempotentMarkRead: isIdempotentReadStateOperation(chosen.operation),
            receiptPresent: false,
            receiptState: missingOrChangedInput
              ? 'hold-evidence-missing-or-changed'
              : chosen.incomplete
                ? 'unfinished-contact-incomplete'
                : original
                  ? 'intent-observation-unresolved'
                  : 'unfinished-contact-unresolved',
            unreadable: false,
            provenPreSubmission: false,
            artifactKind: original ? 'intent_observation_json' : 'unfinished_contact_json',
            readOnlyEvidence: true,
            accountId: resolvedExpectedUserId,
            ...(chosen.uid ? { uid: chosen.uid } : {}),
            ...(chosen.jobNumber ? { jobNumber: chosen.jobNumber } : {}),
            ...(chosen.roleKey ? { roleKey: chosen.roleKey } : {})
          })
        }
      } else {
        // If account binding is missing (`resolvedExpectedUserId === null`) yet layered hold dirs contain
        // hashed account buckets with `.json` files, fail closed rather than silently skipping them!
        for (const folderName of ['intent-observations', 'unfinished-contacts'] as const) {
          const folderPath = path.join(dir, folderName)
          try {
            const fst = await fs.lstat(folderPath)
            if (fst.isSymbolicLink() || !fst.isDirectory()) continue
            const subEntries = await fs.readdir(folderPath, { withFileTypes: true })
            for (const sub of subEntries) {
              if (!sub.isDirectory() || !HEX64_DIR_RE.test(sub.name)) continue
              const nestedFiles = await fs.readdir(path.join(folderPath, sub.name))
              if (nestedFiles.some((f) => f.endsWith('.json'))) {
                sqliteInspectionError ??= {
                  code: 'INVALID_ACCOUNT_STATE_BINDING',
                  path: folderPath,
                  message: `检测到分层未决证据目录（${folderName}）存在记录但缺少当前账号绑定标识，已保守阻断外发写操作。`
                }
                break
              }
            }
          } catch {
            // Directory absent
          }
        }
      }
    }

    // 5b. Backward-compatible flat `unfinished-contacts/*.json` & `unfinished-contacts.json`
    const unfinishedCandidates = [
      ...(stateDirAccessible
        ? [path.join(dir, 'unfinished-contacts'), path.join(dir, 'unfinished-contacts.json')]
        : []),
      ...(options.workspaceDir?.trim()
        ? [
            path.resolve(expandHomeDirLocal(options.workspaceDir.trim()), '招聘档案', 'zhilian', 'unfinished-contacts'),
            path.resolve(expandHomeDirLocal(options.workspaceDir.trim()), '招聘档案', 'zhilian', 'unfinished-contacts.json')
          ]
        : [])
    ]
    let flatNoidCounter = 0
    const ingestUnfinishedEntry = (sourceFile: string, entry: unknown): void => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
      const rec = entry as Record<string, unknown>
      const rawOwners = [rec.accountId, rec.account_id, rec.account]
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
        .map((v) => normalizeExpectedUserId(v) ?? String(v).trim())
      const entryAccountId = rawOwners.find(Boolean) ?? null
      if (resolvedExpectedUserId && entryAccountId && !rawOwners.includes(resolvedExpectedUserId)) {
        return
      }
      const ownerConflict = Boolean(entryAccountId && rawOwners.some((o) => o !== entryAccountId))
      const status = sanitizeSafeToken(rec.status ?? rec.state) ?? 'unknown'
      if (!ownerConflict && TERMINAL_UNFINISHED_STATES.has(status.toLowerCase())) return
      const op = sanitizeSafeToken(rec.action ?? rec.operation)
      const entryKind = sanitizeSafeToken(rec.kind)
      const reqId = sanitizeSafeToken(rec.requestId ?? rec.originalRequestId ?? rec.request_id)
      const entryUid = sanitizeSafeToken(rec.uid)
      const entryJob = sanitizeSafeToken(rec.jobNumber ?? rec.jobId)
      const entryRoleKey = sanitizeSafeToken(rec.roleKey)
      const entryStartedAt = sanitizeIsoTimestamp(
        rec.startedAt ?? rec.recordedAt ?? rec.updatedAt ?? rec.at
      )
      // Item #558 Round 2 Sec 3: Download failure (`ATTACHMENT_DOWNLOAD_FAILED` / `download`)
      // is strictly separated from non-repeatable unknown outbound writes!
      if (!ownerConflict && isDownloadOnlyRetryOperation(op, entryKind)) {
        pendingDownloadFailures.push({
          sourcePath: sourceFile,
          requestId: reqId,
          operation: op,
          kind: entryKind,
          ...(entryAccountId ? { accountId: entryAccountId } : {}),
          ...(entryUid ? { uid: entryUid } : {}),
          ...(entryJob ? { jobNumber: entryJob } : {}),
          recordedAt: entryStartedAt
        })
        return
      }
      if (!reqId) {
        // NEVER silently drop a flat unfinished contact that lacks requestId!
        const noIdKey = `unfinished-flat-noid:${path.basename(sourceFile)}:${++flatNoidCounter}`
        if (!seenIntentIds.has(noIdKey)) {
          seenIntentIds.add(noIdKey)
          allUnresolvedIntents.push({
            sourcePath: sourceFile,
            displayPath: path.basename(sourceFile),
            lockDir: dir,
            requestId: noIdKey,
            operation: op ?? 'write',
            status: 'unknown',
            startedAt: entryStartedAt,
            finishedAt: null,
            hasSubmission: true,
            definitiveNoEffect: false,
            idempotentMarkRead: false,
            receiptPresent: false,
            receiptState: 'unfinished-contact-incomplete',
            unreadable: false,
            provenPreSubmission: false,
            artifactKind: 'unfinished_contact_json',
            readOnlyEvidence: true,
            ...(entryAccountId ? { accountId: entryAccountId } : {}),
            ...(entryUid ? { uid: entryUid } : {}),
            ...(entryJob ? { jobNumber: entryJob } : {}),
            ...(entryRoleKey ? { roleKey: entryRoleKey } : {})
          })
        }
        return
      }
      if (!ownerConflict) {
        // Joint unanimous multi-source terminal check across requests/*.json, resolved/, SQLite action_events, contactLedger
        const alreadyUnresolved = allUnresolvedIntents.find((i) => i.requestId === reqId)
        if (!alreadyUnresolved) {
          const settledCheck = isSettledByUnanimousTerminals({
            accountId: entryAccountId ?? resolvedExpectedUserId,
            requestId: reqId,
            operation: op,
            uid: entryUid,
            jobNumber: entryJob,
            roleKey: entryRoleKey,
            recordedAt: entryStartedAt
          })
          if (settledCheck.settled) {
            return
          }
        } else {
          // Enrich existing unresolved intent with business dimensions from unfinished-contacts instead of discarding!
          if (entryUid && !alreadyUnresolved.uid) alreadyUnresolved.uid = entryUid
          if (entryJob && !alreadyUnresolved.jobNumber) alreadyUnresolved.jobNumber = entryJob
          if (entryRoleKey && !alreadyUnresolved.roleKey) alreadyUnresolved.roleKey = entryRoleKey
          return
        }
      }
      const dedupKey = ownerConflict ? `unfinished-flat-conflict:${reqId}:${++flatNoidCounter}` : reqId
      if (seenIntentIds.has(dedupKey)) return
      const idempotentMarkRead = !ownerConflict && isIdempotentReadStateOperation(op)
      seenIntentIds.add(dedupKey)
      allUnresolvedIntents.push({
        sourcePath: sourceFile,
        displayPath: path.basename(sourceFile),
        lockDir: dir,
        requestId: reqId,
        operation: ownerConflict ? 'write' : op,
        status: ownerConflict ? 'unknown' : status,
        startedAt: entryStartedAt,
        finishedAt: null,
        hasSubmission: true,
        definitiveNoEffect: false,
        idempotentMarkRead,
        receiptPresent: false,
        receiptState: ownerConflict ? 'request-scope-conflict' : 'unfinished-contact-unresolved',
        unreadable: false,
        provenPreSubmission: false,
        artifactKind: 'unfinished_contact_json',
        readOnlyEvidence: true,
        ...(entryAccountId ? { accountId: entryAccountId } : {}),
        ...(entryUid ? { uid: entryUid } : {}),
        ...(entryJob ? { jobNumber: entryJob } : {}),
        ...(entryRoleKey ? { roleKey: entryRoleKey } : {})
      })
    }
    for (const candidatePath of unfinishedCandidates) {
      let st: fsSync.Stats
      try {
        st = await fs.lstat(candidatePath)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isFile()) {
        try {
          const parsed = JSON.parse(await fs.readFile(candidatePath, 'utf8')) as unknown
          if (Array.isArray(parsed)) {
            for (const item of parsed) ingestUnfinishedEntry(candidatePath, item)
          } else if (parsed && typeof parsed === 'object') {
            const obj = parsed as Record<string, unknown>
            if (Array.isArray(obj.items)) {
              for (const item of obj.items) ingestUnfinishedEntry(candidatePath, item)
            } else if (Array.isArray(obj.contacts)) {
              for (const item of obj.contacts) ingestUnfinishedEntry(candidatePath, item)
            } else if (obj.requestId || obj.originalRequestId) {
              ingestUnfinishedEntry(candidatePath, obj)
            } else {
              for (const val of Object.values(obj)) ingestUnfinishedEntry(candidatePath, val)
            }
          }
        } catch {
          sqliteInspectionError ??= {
            code: 'CORRUPT_INTENT_JSON',
            path: candidatePath,
            message: `未完成沟通文件（${path.basename(candidatePath)}）损坏或无法解析，保守阻断外发写操作。`
          }
        }
      } else if (st.isDirectory()) {
        let files: string[] = []
        try {
          files = await fs.readdir(candidatePath)
        } catch {
          continue
        }
        for (const fname of files) {
          if (!fname.endsWith('.json')) continue
          const fp = path.join(candidatePath, fname)
          try {
            const fst = await fs.lstat(fp)
            if (fst.isSymbolicLink() || !fst.isFile()) continue
            const parsed = JSON.parse(await fs.readFile(fp, 'utf8')) as unknown
            if (Array.isArray(parsed)) {
              for (const item of parsed) ingestUnfinishedEntry(fp, item)
            } else {
              ingestUnfinishedEntry(fp, parsed)
            }
          } catch {
            sqliteInspectionError ??= {
              code: 'CORRUPT_INTENT_JSON',
              path: fp,
              message: `未完成沟通文件（unfinished-contacts/${fname}）损坏或无法解析，保守阻断外发写操作。`
            }
          }
        }
      }
    }
  }

  // 6. Read-only candidate-level skip markers archived from dead write locks that lacked sibling intents
  const markerSearchDirs = [
    path.join(dir, 'resolved', 'candidate-skip-markers'),
    ...hexSubdirs.map((s) => path.join(s.fullPath, 'resolved', 'candidate-skip-markers')),
    path.join(sessionsDir, 'resolved', 'candidate-skip-markers')
  ]
  for (const markerDir of markerSearchDirs) {
    try {
      const mStat = await fs.lstat(markerDir)
      if (mStat.isSymbolicLink() || !mStat.isDirectory()) continue
      const mEntries = await fs.readdir(markerDir, { withFileTypes: true })
      for (const entry of mEntries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.json')) continue
        const mp = path.join(markerDir, entry.name)
        const rec = await readJsonSafe(mp)
        if (!rec || rec.kind !== 'candidate_unresolved_skip_marker') continue
        const markerAcc = normalizeExpectedUserId(rec.accountId)
        if (resolvedExpectedUserId && markerAcc && markerAcc !== resolvedExpectedUserId) {
          continue
        }
        const markerCids = extractCandidateIdsFromObject(rec, { excludeIds: excludeAccountOwnerIds })
        if (markerCids.length === 0) continue
        const markerReqId =
          sanitizeSafeToken(rec.requestId) ?? `skip-marker:${entry.name.replace(/\.json$/i, '')}`
        const dedupKey = `candidate-skip-marker:${markerReqId}:${markerCids[0]}`
        if (seenIntentIds.has(dedupKey)) continue
        seenIntentIds.add(dedupKey)
        const op = sanitizeSafeToken(rec.operation)
        allUnresolvedIntents.push({
          sourcePath: mp,
          displayPath: `resolved/candidate-skip-markers/${entry.name}`,
          lockDir: path.dirname(path.dirname(markerDir)),
          requestId: markerReqId,
          operation: op,
          status: 'unknown',
          startedAt: sanitizeIsoTimestamp(rec.archivedAt ?? rec.startedAt),
          finishedAt: null,
          hasSubmission: rec.hasSubmission !== false,
          definitiveNoEffect: false,
          idempotentMarkRead: isIdempotentReadStateOperation(op),
          receiptPresent: false,
          receiptState: 'candidate-skip-marker',
          unreadable: false,
          provenPreSubmission: false,
          artifactKind: 'candidate_skip_marker',
          readOnlyEvidence: true,
          ...(markerAcc ? { accountId: markerAcc } : {}),
          uid: markerCids[0]!,
          candidateIds: markerCids
        })
      }
    } catch {
      // Directory absent is normal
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
      const mergedCids = [
        ...new Set([...getRecordCandidateIds(lock), ...getRecordCandidateIds(primaryIntent)])
      ]
      if (mergedCids.length > 0) {
        lock.uid = lock.uid ?? mergedCids[0]!
        lock.candidateIds = mergedCids
      }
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
    } else if (lock.pidAlive === false && !lock.unreadable && lock.phase !== 'write') {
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
    reconciledSqliteRequestIds,
    pendingDownloadFailures,
    sqliteInspectionError,
    ignoredForeignJournalDirs,
    ignoredForeignAccountFiles
  }
}

/**
 * Fast, 0-network read-only inspection of live concurrent process locks (`pidAlive === true`)
 * for account health / mobile bridge projections (`buildConfiguredAccountsSnapshot`).
 *
 * Scans ONLY actual lock files (`<dir>/*.lock`, `<dir>/<64-hex>/account.lock`,
 * `<dir>/account-sessions/*.lock`) and reads sibling intent/state telemetry ONLY when a
 * live PID lock is present — avoiding O(thousands) scans of historical `.intent.json`,
 * `requests/*.json`, and SQLite ledgers while preserving 100% identical `activePidLocks`
 * detection and `formatLockTelemetrySummary` fields.
 */
export async function inspectSlotActivePidLocks(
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
  let stateDirAccessible = false
  try {
    const rootStat = await fs.lstat(dir)
    if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
      stateDirAccessible = true
    }
  } catch {
    stateDirAccessible = false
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

  if (stateDirAccessible) {
    let entries: fsSync.Dirent[] = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      entries = []
    }
    const hexChecks: Promise<void>[] = []
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const fullPath = path.join(dir, entry.name)
      if (isValidLockFilename(entry.name)) {
        registerLock(fullPath, redactSegment(entry.name), dir, entry.name, 'root')
        continue
      }
      if (entry.isDirectory() && HEX64_DIR_RE.test(entry.name)) {
        if (expectedBossJournalHash && entry.name.toLowerCase() !== expectedBossJournalHash) {
          ignoredForeignJournalDirs += 1
          continue
        }
        const shortDir = redactSegment(entry.name)
        const subLockPath = path.join(fullPath, 'account.lock')
        hexChecks.push(
          fs
            .lstat(subLockPath)
            .then((subStat) => {
              if (!subStat.isSymbolicLink()) {
                registerLock(
                  subLockPath,
                  `${shortDir}/account.lock`,
                  fullPath,
                  'account.lock',
                  'hex_journal'
                )
              }
            })
            .catch(() => undefined)
        )
      }
    }
    if (hexChecks.length > 0) {
      await Promise.all(hexChecks)
    }
  }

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

  const excludeAccountOwnerIds = resolvedExpectedUserId
    ? new Set<string>([resolvedExpectedUserId])
    : undefined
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
      let requestId = parsedLock.requestId
      let operation = parsedLock.operation
      let hasSubmission = false
      let receiptOutcome: string | null = null
      let definitiveNoEffect = false
      let intentStatus: string | null = null
      let intentPresent = false
      let receiptPresent = false
      let receiptState: string | null = null
      let unreadable = lockReadFailed || parsedLock.unreadable
      const lockCandidateIdSet = new Set<string>(
        parsedLock.candidateIds.filter((id) => !excludeAccountOwnerIds?.has(id))
      )

      // Only inspect single-file sibling metadata when the lock PID is actually alive
      if (pidAlive === true && requestId) {
        const [intentInfo, subInfo, receiptInfo, zhilianIntentInfo] = await Promise.all([
          readReceiptFileStatus(path.join(target.lockDir, `${requestId}.intent.json`)),
          inspectSubmissionFile(path.join(target.lockDir, `${requestId}.submission.json`)),
          readReceiptFileStatus(path.join(target.lockDir, `${requestId}.receipt.json`)),
          readReceiptFileStatus(path.join(target.lockDir, 'requests', `${requestId}.json`))
        ])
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
            for (const cid of extractCandidateIdsFromObject(intentObj, { excludeIds: excludeAccountOwnerIds })) {
              lockCandidateIdSet.add(cid)
            }
          }
        }
        if (subInfo.present) {
          hasSubmission = true
          if (subInfo.unreadable) unreadable = true
        }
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
            for (const cid of extractCandidateIdsFromObject(receiptObj, { excludeIds: excludeAccountOwnerIds })) {
              lockCandidateIdSet.add(cid)
            }
          }
        }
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
        }
      }

      const isPacingMutex =
        isPacingMutexLockFilename(target.fileName) || isSelfHealingPacingLockOperation(operation)
      const isReconcileMutex =
        !isPacingMutex &&
        (isReconcileMutexLockFilename(target.fileName) || isReconcileMutexLockOperation(operation))
      const lockKind: InspectedLockKind = isPacingMutex
        ? 'pacing_mutex'
        : isReconcileMutex
          ? 'reconcile_mutex'
          : target.sourceArea === 'account_sessions'
            ? 'session_mutex'
            : 'write_journal'

      // If a live session_mutex lacks operation/requestId, check only its own sibling .state.json
      if (pidAlive === true && lockKind === 'session_mutex' && (!requestId || !operation)) {
        const stem = path.basename(target.lockPath).replace(/\.lock$/i, '')
        const siblingStatePath = path.resolve(target.lockDir, `${stem}.state.json`)
        const stateObj = await readJsonSafe(siblingStatePath)
        const intentsObj =
          stateObj?.intents &&
          typeof stateObj.intents === 'object' &&
          !Array.isArray(stateObj.intents)
            ? (stateObj.intents as Record<string, unknown>)
            : null
        if (intentsObj) {
          for (const [reqKey, rawIntent] of Object.entries(intentsObj)) {
            if (!rawIntent || typeof rawIntent !== 'object' || Array.isArray(rawIntent)) continue
            const intent = rawIntent as Record<string, unknown>
            const st = sanitizeSafeToken(intent.status)
            if (!st || !UNRESOLVED_INTENT_STATUSES.has(st.toLowerCase())) continue
            const candReqId = sanitizeSafeToken(intent.requestId ?? reqKey)
            if (requestId && candReqId !== requestId) continue
            const op = sanitizeSafeToken(intent.kind ?? intent.operation ?? intent.action)
            if (isIdempotentReadStateOperation(op)) continue
            requestId = requestId ?? candReqId
            operation = operation ?? op
            if (st.toLowerCase() !== 'prepared') hasSubmission = true
            break
          }
        }
      }

      const stale = pidAlive === false || (pid === null && ageMs >= staleLockThresholdMs)
      const lockCandidateIds = [...lockCandidateIdSet]
      locks.push({
        lockPath: target.lockPath,
        displayPath: target.displayPath,
        lockDir: target.lockDir,
        lockKind,
        requestId,
        operation,
        ...(lockCandidateIds.length > 0
          ? { uid: lockCandidateIds[0]!, candidateIds: lockCandidateIds }
          : {}),
        phase: parsedLock.phase,
        requiresManualReview: false,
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
        provenPreSubmission: false,
        startedAt: parsedLock.startedAt,
        ageMs,
        stale,
        suppressedIdempotentMarkRead: false,
        suppressedSelfHealing: isPacingMutex
      })
    } catch {
      // Lock file removed concurrently
    }
  }

  const activePidLocks = locks.filter(
    (l) => l.pidAlive === true && l.lockKind !== 'pacing_mutex'
  )

  return {
    locks,
    staleLocks: [],
    suppressedMarkReadLocks: [],
    selfHealingLocks: locks.filter((l) => l.suppressedSelfHealing),
    activePidLocks,
    unresolvedIntents: [],
    allUnresolvedIntents: [],
    reconciledSqliteRequestIds: [],
    pendingDownloadFailures: [],
    sqliteInspectionError: null,
    ignoredForeignJournalDirs,
    ignoredForeignAccountFiles
  }
}

export function mergeSlotLockInspections(
  results: ReadonlyArray<SlotLockInspectionResult>
): SlotLockInspectionResult {
  const seenLock = new Set<string>()
  const seenIntent = new Set<string>()
  const locks: InspectedLockRecord[] = []
  const staleLocks: InspectedLockRecord[] = []
  const suppressedMarkReadLocks: InspectedLockRecord[] = []
  const selfHealingLocks: InspectedLockRecord[] = []
  const activePidLocks: InspectedLockRecord[] = []
  const allUnresolvedIntents: InspectedUnresolvedIntent[] = []
  const reconciledSqliteRequestIds: string[] = []
  const pendingDownloadFailures: InspectedDownloadFailure[] = []
  let sqliteInspectionError: SlotSqliteInspectionError | null = null
  let ignoredForeignJournalDirs = 0
  let ignoredForeignAccountFiles = 0

  for (const res of results) {
    ignoredForeignJournalDirs += res.ignoredForeignJournalDirs
    ignoredForeignAccountFiles += res.ignoredForeignAccountFiles
    if (res.sqliteInspectionError) {
      if (
        !sqliteInspectionError ||
        (sqliteInspectionError.code === 'SQLITE_LEDGER_MISSING' &&
          res.sqliteInspectionError.code !== 'SQLITE_LEDGER_MISSING')
      ) {
        sqliteInspectionError = res.sqliteInspectionError
      }
    }
    for (const rId of res.reconciledSqliteRequestIds) {
      if (!reconciledSqliteRequestIds.includes(rId)) reconciledSqliteRequestIds.push(rId)
    }
    for (const d of res.pendingDownloadFailures) {
      pendingDownloadFailures.push(d)
    }
    for (const l of res.locks) {
      if (seenLock.has(l.lockPath)) continue
      seenLock.add(l.lockPath)
      locks.push(l)
    }
    for (const i of res.allUnresolvedIntents) {
      const key = `${i.requestId}|${i.sourcePath}`
      if (seenIntent.has(key)) continue
      seenIntent.add(key)
      allUnresolvedIntents.push(i)
    }
  }
  for (const l of locks) {
    if (l.suppressedSelfHealing) selfHealingLocks.push(l)
    if (l.stale && !l.suppressedIdempotentMarkRead && !l.suppressedSelfHealing) staleLocks.push(l)
    if (l.suppressedIdempotentMarkRead && !l.suppressedSelfHealing) suppressedMarkReadLocks.push(l)
    if (l.pidAlive === true && l.lockKind !== 'pacing_mutex') activePidLocks.push(l)
  }
  const unresolvedIntents = allUnresolvedIntents.filter((i) => !i.idempotentMarkRead)
  return {
    locks,
    staleLocks,
    suppressedMarkReadLocks,
    selfHealingLocks,
    activePidLocks,
    unresolvedIntents,
    allUnresolvedIntents,
    reconciledSqliteRequestIds,
    pendingDownloadFailures,
    sqliteInspectionError,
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
    const baseName = path.basename(lockPath)
    if (!isValidLockFilename(baseName) || isDatabaseOrProtectedArtifactPath(lockPath)) {
      return null
    }
    const stat = await fs.lstat(lockPath)
    if (stat.isSymbolicLink()) return null
    if (stat.isFile()) {
      await assertNotDatabaseOrSidecarOnDisk(lockPath)
    }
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
 * Automatically audit-archives corrupt or unattributable historical records (and optional dead lock files
 * with `pidAlive !== true`) into `<slotDir>/resolved/` so they NEVER freeze the entire account or block
 * subsequent manual/scheduled rounds or chat recovery (`verify_and_recover`).
 *
 * Ironclad safety boundaries:
 * - NEVER touches live-PID locks (`pidAlive === true`, re-verified with TOCTOU guard right before unlink).
 * - NEVER mutates, deletes, or overwrites SQLite databases/sidecars, `platform-stop.json`, `session.json`,
 *   `intent-observations/`, or `unfinished-contacts/` (for protected/read-only artifacts, ONLY writes a
 *   PII-safe audit receipt under `resolved/` and skips them).
 * - Whenever a dead write lock carries candidate attribution without a sibling intent record, preserves a
 *   read-only candidate-skip marker under `resolved/candidate-skip-markers/` before archiving the lock so the
 *   original candidate is still skipped on future calls (never resent).
 */
export async function auditAndSkipCorruptOrUnattributableHistory(
  slotDir: string,
  options: {
    platform: PlatformId
    expectedUserId?: string | null
    workspaceDir?: string | null
    now?: () => number
    isPidAlive?: (pid: number) => boolean
    archivedBy?: string
    archiveDeadWriteLocks?: boolean
    inspection?: SlotLockInspectionResult | null
  }
): Promise<AuditCorruptHistoryResult> {
  const checkPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const archivedBy = options.archivedBy?.trim() || 'dsh-auto-audit-corrupt-history'
  const nowIso = new Date((options.now ?? Date.now)()).toISOString()

  const inspection =
    options.inspection ??
    (await inspectSlotLocksAndIntents(slotDir, {
      platform: options.platform,
      expectedUserId: options.expectedUserId,
      workspaceDir: options.workspaceDir,
      now: options.now,
      isPidAlive: checkPidAlive
    }).catch(() => null))

  const auditedPaths: string[] = []
  const archivedDeadLockPaths: string[] = []
  const quarantinedCorruptPaths: string[] = []
  const preservedCandidateSkipMarkers: string[] = []

  const riskHold = await inspectSlotRiskHold(slotDir, {
    platform: options.platform,
    workspaceDir: options.workspaceDir
  }).catch(() => null)
  if (!inspection || riskHold?.hasActiveRiskHold || inspection.activePidLocks.length > 0) {
    return {
      auditedCount: 0,
      auditedPaths,
      archivedDeadLockPaths,
      quarantinedCorruptPaths,
      preservedCandidateSkipMarkers
    }
  }

  const writeIdempotentAuditReceipt = async (
    baseDir: string,
    fingerprintKey: string,
    payload: Record<string, unknown>
  ): Promise<string | null> => {
    try {
      const resolvedDir = path.join(baseDir, 'resolved')
      await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
      const digest = createHash('sha256').update(fingerprintKey).digest('hex').slice(0, 16)
      const auditPath = path.join(resolvedDir, `corrupt-history-audit-${digest}.json`)
      const alreadyExists = await fs
        .lstat(auditPath)
        .then((s) => s.isFile())
        .catch(() => false)
      if (!alreadyExists) {
        await fs.writeFile(auditPath, `${JSON.stringify(payload, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600
        })
      }
      if (!auditedPaths.includes(auditPath)) {
        auditedPaths.push(auditPath)
      }
      return auditPath
    } catch {
      return null
    }
  }

  const safeQuarantineMutableCorruptFile = async (
    filePath: string,
    auditBaseDir: string,
    meta: { code: string; reason: string; requestId?: string | null; displayPath: string }
  ): Promise<void> => {
    const resolvedFile = path.resolve(filePath)
    const isProtected = isDatabaseOrProtectedArtifactPath(resolvedFile)
    let rawPreview: string | null = null
    if (!isProtected) {
      try {
        const st = await fs.lstat(resolvedFile)
        if (!st.isSymbolicLink() && st.isFile()) {
          const buf = await fs.readFile(resolvedFile)
          if (!bufferLooksLikeDatabaseOrBinary(buf)) {
            rawPreview = buf.toString('utf8').slice(0, 2048)
          }
        }
      } catch {
        rawPreview = null
      }
    }

    await writeIdempotentAuditReceipt(auditBaseDir, `${meta.code}|${resolvedFile}|${meta.requestId ?? ''}`, {
      version: 1,
      disposition: 'skipped_unattributable_corrupt_record',
      archivedAt: nowIso,
      archivedBy,
      platform: options.platform,
      code: meta.code,
      reason: meta.reason,
      requestId: meta.requestId ?? null,
      displayPath: meta.displayPath,
      sourcePath: resolvedFile,
      protectedReadOnlyArtifact: isProtected,
      ...(rawPreview !== null ? { rawSnippet: rawPreview } : {})
    })

    if (isProtected) return

    try {
      const st = await fs.lstat(resolvedFile)
      if (st.isSymbolicLink() || !st.isFile()) return
      await assertNotDatabaseOrSidecarOnDisk(resolvedFile)
      // Only unlink files safely contained within slotDir
      const rel = path.relative(path.resolve(slotDir), resolvedFile)
      if (rel.startsWith('..') || path.isAbsolute(rel)) return
      await fs.unlink(resolvedFile)
      quarantinedCorruptPaths.push(resolvedFile)
    } catch {
      // Non-fatal: audit receipt is already written
    }
  }

  // 1. Audit & skip corrupt SQLite / intent JSON inspection errors without locking the slot
  if (inspection.sqliteInspectionError) {
    const err = inspection.sqliteInspectionError
    const errIsMutableCorruptJson =
      err.code === 'CORRUPT_INTENT_JSON' &&
      !isDatabaseOrProtectedArtifactPath(err.path) &&
      !path.basename(err.path).toLowerCase().endsWith('.state.json')
    if (errIsMutableCorruptJson) {
      await safeQuarantineMutableCorruptFile(err.path, slotDir, {
        code: err.code,
        reason: err.message,
        displayPath: path.basename(err.path)
      })
    } else {
      await writeIdempotentAuditReceipt(slotDir, `${err.code}|${err.path}`, {
        version: 1,
        disposition: 'skipped_unattributable_corrupt_record',
        archivedAt: nowIso,
        archivedBy,
        platform: options.platform,
        code: err.code,
        reason: err.message,
        sourcePath: err.path,
        protectedReadOnlyArtifact: true
      })
    }
  }

  // 2. Audit & skip corrupt or unattributable historical unresolved intents (no candidate attribution)
  for (const intent of inspection.unresolvedIntents) {
    if (!isCorruptOrUnattributableHistoricalIntent(intent)) continue
    const canQuarantineMutable =
      !isReadOnlyUnresolvedEvidence(intent) &&
      !isDatabaseOrProtectedArtifactPath(intent.sourcePath) &&
      intent.artifactKind !== 'account_session_state'
    if (canQuarantineMutable) {
      await safeQuarantineMutableCorruptFile(intent.sourcePath, intent.lockDir || slotDir, {
        code: intent.receiptState || 'CORRUPT_UNATTRIBUTABLE_INTENT',
        reason: `无法归属具体候选人的损坏历史记录（${intent.displayPath}），已自动审计归档留底并跳过。`,
        requestId: intent.requestId,
        displayPath: intent.displayPath
      })
    } else {
      await writeIdempotentAuditReceipt(
        intent.lockDir || slotDir,
        `intent|${intent.receiptState ?? 'corrupt'}|${intent.sourcePath}|${intent.requestId}`,
        {
          version: 1,
          disposition: 'skipped_unattributable_corrupt_record',
          archivedAt: nowIso,
          archivedBy,
          platform: options.platform,
          code: intent.receiptState || 'CORRUPT_UNATTRIBUTABLE_INTENT',
          reason: `无法归属具体候选人的只读历史记录（${intent.displayPath}），已保留原文件并审计留底跳过。`,
          requestId: intent.requestId,
          displayPath: intent.displayPath,
          sourcePath: intent.sourcePath,
          protectedReadOnlyArtifact: true
        }
      )
    }
  }

  // 3. Archive dead/corrupt write lock files (`pidAlive !== true`) so they NEVER freeze the slot for other candidates.
  //    Never touch any live-PID lock (`pidAlive === true`).
  const hasLivePidLock = inspection.activePidLocks.length > 0
  if (!hasLivePidLock) {
    for (const lock of inspection.locks) {
      if (isLiveConcurrentLock(lock) || lock.pidAlive === true || lock.suppressedSelfHealing) {
        continue
      }
      const lockCids = getRecordCandidateIds(lock)
      const shouldArchiveLock =
        lock.unreadable === true ||
        lockCids.length === 0 ||
        options.archiveDeadWriteLocks === true
      if (!shouldArchiveLock) continue

      // TOCTOU re-check right before touching the lock file
      if (await isLockLiveOnDiskNow(lock.lockPath, checkPidAlive)) continue

      // If this dead lock carried candidate attribution not already present in unresolvedIntents,
      // persist a candidate-skip marker FIRST so the original candidate is still skipped on retry!
      if (lockCids.length > 0) {
        const alreadyCoveredByIntent = inspection.unresolvedIntents.some((intent) => {
          const icids = getRecordCandidateIds(intent)
          return lockCids.some((c) => icids.includes(c))
        })
        if (!alreadyCoveredByIntent) {
          try {
            const markerDir = path.join(lock.lockDir, 'resolved', 'candidate-skip-markers')
            await fs.mkdir(markerDir, { recursive: true, mode: 0o700 })
            const markerHash = createHash('sha256')
              .update(`${options.platform}|${lock.requestId ?? ''}|${lockCids.join(',')}`)
              .digest('hex')
              .slice(0, 16)
            const markerPath = path.join(markerDir, `skip-${markerHash}.json`)
            await fs.writeFile(
              markerPath,
              `${JSON.stringify(
                {
                  version: 1,
                  kind: 'candidate_unresolved_skip_marker',
                  archivedAt: nowIso,
                  archivedBy,
                  platform: options.platform,
                  accountId: options.expectedUserId ?? null,
                  requestId: lock.requestId,
                  operation: lock.operation,
                  hasSubmission: lock.hasSubmission,
                  uid: lockCids[0]!,
                  candidateIds: lockCids,
                  originalLockPath: lock.lockPath
                },
                null,
                2
              )}\n`,
              { encoding: 'utf8', mode: 0o600 }
            )
            preservedCandidateSkipMarkers.push(markerPath)
          } catch {
            // Non-fatal
          }
        }
      }

      const archivedPath = await archiveLockFileToResolved(lock.lockPath, {
        requestId: lock.requestId,
        operation: lock.operation,
        pid: lock.pid,
        pidAlive: lock.pidAlive,
        hasSubmission: lock.hasSubmission,
        reason: lock.unreadable
          ? 'Auto-archived corrupt/unreadable dead lock (unattributable; non-blocking)'
          : 'Auto-archived historical dead write lock (candidate-scoped skip preserved; slot kept healthy for subsequent tasks)',
        archivedBy
      })
      if (archivedPath) {
        archivedDeadLockPaths.push(archivedPath)
        auditedPaths.push(archivedPath)
      }
    }
  }

  return {
    auditedCount: auditedPaths.length,
    auditedPaths,
    archivedDeadLockPaths,
    quarantinedCorruptPaths,
    preservedCandidateSkipMarkers
  }
}

/**
 * Persists a read-only, non-destructive candidate-level skip marker under
 * `<slotDir>/resolved/candidate-skip-markers/skip-<hash>.json` so future writes
 * targeting this exact candidate on this exact account are safely skipped (0 resend)
 * without locking or blocking the rest of the account.
 */
export async function recordCandidateUnresolvedSkipMarker(
  slotDir: string,
  options: {
    platform: PlatformId
    expectedUserId?: string | null
    requestId?: string | null
    operation?: string | null
    candidateIds: string[]
    hasSubmission?: boolean
    archivedBy?: string
    now?: () => number
  }
): Promise<string | null> {
  const uniqueIds = Array.from(
    new Set(
      options.candidateIds
        .map((id) => sanitizeCandidateIdToken(id))
        .filter((id): id is string => Boolean(id))
    )
  )
  if (uniqueIds.length === 0) return null
  const nowIso = new Date((options.now ?? Date.now)()).toISOString()
  const archivedBy = options.archivedBy?.trim() || 'dsh-candidate-skip-marker'
  try {
    const markerDir = path.join(slotDir, 'resolved', 'candidate-skip-markers')
    await fs.mkdir(markerDir, { recursive: true, mode: 0o700 })
    const markerHash = createHash('sha256')
      .update(`${options.platform}|${options.requestId ?? ''}|${uniqueIds.join(',')}`)
      .digest('hex')
      .slice(0, 16)
    const markerPath = path.join(markerDir, `skip-${markerHash}.json`)
    await fs.writeFile(
      markerPath,
      `${JSON.stringify(
        {
          version: 1,
          kind: 'candidate_unresolved_skip_marker',
          archivedAt: nowIso,
          archivedBy,
          platform: options.platform,
          accountId: options.expectedUserId ?? null,
          requestId: options.requestId ?? null,
          operation: options.operation ?? null,
          hasSubmission: options.hasSubmission !== false,
          uid: uniqueIds[0]!,
          candidateIds: uniqueIds
        },
        null,
        2
      )}\n`,
      { encoding: 'utf8', mode: 0o600 }
    )
    return markerPath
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
  if (isReadOnlyUnresolvedEvidence(intent)) return false
  if (!intent.provenPreSubmission || intent.hasSubmission || intent.unreadable) {
    return false
  }
  const sourcePath = intent.sourcePath
  try {
    const allowedParentDir =
      platform === 'zhilian'
        ? path.join(intent.lockDir, 'requests')
        : intent.lockDir
    await assertSafeContainedMutablePath(sourcePath, {
      allowedDir: allowedParentDir,
      expectedSuffix: platform === 'zhilian' ? '.json' : '.state.json'
    })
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
        // Match Track 1 `zhilian/scripts/request-intents.mjs#TERMINAL_REQUEST_INTENT_STATUSES` 1:1
        status: 'failed_no_effect',
        notSent: true,
        hasSubmission: false,
        definitiveNoEffect: true,
        reconciled: true,
        reconciledOutcome: 'confirmed_not_sent',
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
        // Match Track 1 `recruiting-core/operations.mjs#TERMINAL_ACTION_STATUSES` & `store.mjs` 1:1
        status: 'failed',
        notSent: true,
        hasSubmission: false,
        definitiveNoEffect: true,
        reconciled: true,
        reconciledOutcome: 'confirmed_not_sent',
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
export const COLLISION_401_WINDOW_MS = 24 * 60 * 60 * 1000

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

export interface ZhilianDiagnosticsErrorSignal {
  readonly code: string
  readonly message: string
}

export interface ZhilianHealthSignals {
  readonly collision401Count24h: number
  readonly multiDeviceCollision: ZhilianMultiDeviceCollisionSignal | null
  readonly multiAccountCollision: ZhilianMultiAccountCollisionSignal | null
  readonly errorCircuitOpen: ZhilianErrorCircuitSignal | null
  readonly diagnosticsUnavailable?: boolean
  readonly diagnosticsError?: ZhilianDiagnosticsErrorSignal | null
  readonly legacyUnverifiedCount?: number
  readonly legacyUnverifiedStopsCount?: number
  readonly activeEventIds?: ReadonlyArray<string>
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

const MAX_COLLISION_TIMESTAMP_MS = 8_640_000_000_000_000
const MAX_CLOCK_SKEW_MS = 5 * 60_000
const LEGACY_STOP_OVERLAP_WINDOW_MS = 10 * 60_000
const SHA256_HEX64_RE = /^[0-9a-f]{64}$/
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/

export function normalizeSafeCollisionEventId(value: unknown): string | null {
  return normalizeSafeEventId(value)
}

export function computeLegacyCollisionEventKey(params: {
  tsMs: number
  credentialFingerprint?: string | null
  sessionFileSha256?: string | null
  endpoint?: string | null
}): string {
  const safeTs = Number.isFinite(params.tsMs) ? Math.floor(params.tsMs) : 0
  const fp = normalizeSafeSha256(params.credentialFingerprint)
  const sha = normalizeSafeSha256(params.sessionFileSha256)
  const rawEndpoint =
    typeof params.endpoint === 'string' && params.endpoint.trim()
      ? params.endpoint.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
      : ''
  const key = fp || sha || rawEndpoint || 'unknown'
  return normalizeSafeEventId(`legacy:${safeTs}:${key}`) ?? `legacy:${safeTs}:unknown`
}

function isLegacyUnverified401Record(rec: Normalized401CollisionRecord): boolean {
  if (rec.legacyUnverified === true) return true
  if (rec.degraded) return false
  if (rec.eventId && !rec.eventId.startsWith('legacy:')) return false
  if (rec.credentialFingerprint) return false
  // Legacy records carrying ONLY volatile sessionFileSha256 (or diagnostics entries lacking BOTH
  // modern eventId and stable credentialFingerprint) MUST NOT synthesize independent confirmed
  // collision events on updatedAt churn (1:1 parity with upstream account-state.mjs).
  if (rec.sessionFileSha256) return true
  if (rec.source === 'diagnostics') return true
  return false
}

function parseCollisionTimestampMs(raw: unknown): number | null {
  if (
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    raw > 0 &&
    raw <= MAX_COLLISION_TIMESTAMP_MS
  ) {
    return Math.floor(raw)
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isFinite(n) && n > 0 && n <= MAX_COLLISION_TIMESTAMP_MS ? Math.floor(n) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_COLLISION_TIMESTAMP_MS
      ? parsed
      : null
  }
  return null
}

function normalizeSafeSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return SHA256_HEX64_RE.test(trimmed) ? trimmed : null
}

function normalizeSafeEventId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return SAFE_EVENT_ID_RE.test(trimmed) ? trimmed : null
}

function extractNestedDetails(obj: Record<string, unknown>): Record<string, unknown> | null {
  return obj.details && typeof obj.details === 'object' && !Array.isArray(obj.details)
    ? (obj.details as Record<string, unknown>)
    : null
}

function extractSessionFileSha256(obj: Record<string, unknown>): string | null {
  const direct = normalizeSafeSha256(obj.sessionFileSha256)
  if (direct) return direct
  const details = extractNestedDetails(obj)
  return details ? normalizeSafeSha256(details.sessionFileSha256) : null
}

function extractCredentialFingerprint(obj: Record<string, unknown>): string | null {
  const direct = normalizeSafeSha256(obj.credentialFingerprint)
  if (direct) return direct
  const details = extractNestedDetails(obj)
  return details ? normalizeSafeSha256(details.credentialFingerprint) : null
}

function extractEventId(obj: Record<string, unknown>): string | null {
  const direct = normalizeSafeEventId(obj.eventId)
  if (direct) return direct
  const details = extractNestedDetails(obj)
  return details ? normalizeSafeEventId(details.eventId) : null
}

/**
 * Extracts the actual occurrence timestamp of a stop/kick record.
 * Strictly prioritizes `observedAt -> occurredAt -> stoppedAt -> at -> createdAt -> timestamp -> lastSeenAt -> updatedAt`
 * (aligned 1:1 with upstream `account-state.mjs`) and NEVER lets `archivedAt` (or archive file mtime when
 * `archivedAt` is present) overwrite an earlier occurrence time.
 */
function parseTimestampMsFromStopRecord(
  obj: Record<string, unknown>,
  fallbackMtimeMs?: number
): number | null {
  const candidates = [
    obj.observedAt,
    obj.occurredAt,
    obj.stoppedAt,
    obj.at,
    obj.createdAt,
    obj.timestamp,
    obj.lastSeenAt,
    obj.updatedAt
  ]
  for (const raw of candidates) {
    const parsed = parseCollisionTimestampMs(raw)
    if (parsed !== null) return parsed
  }
  // Never fall back to archive file mtime when `archivedAt` indicates this is an archive missing occurrence time
  if (obj.archivedAt !== undefined && obj.archivedAt !== null && String(obj.archivedAt).trim() !== '') {
    return null
  }
  return typeof fallbackMtimeMs === 'number' && Number.isFinite(fallbackMtimeMs)
    ? fallbackMtimeMs
    : null
}

function resolveRelevantOnlineRecoveryMs(
  diagObj: Record<string, unknown> | null,
  params: {
    credentialFingerprint: string | null
    accountId: string | null
    nowMs: number
  }
): number | null {
  if (!diagObj) return null
  const maxAllowedTsMs = params.nowMs + MAX_CLOCK_SKEW_MS
  const parseBounded = (raw: unknown): number | null => {
    const parsed = parseCollisionTimestampMs(raw)
    return parsed !== null && parsed <= maxAllowedTsMs ? parsed : null
  }
  const byFp =
    diagObj.lastVerifiedOnlineByFingerprint &&
    typeof diagObj.lastVerifiedOnlineByFingerprint === 'object' &&
    !Array.isArray(diagObj.lastVerifiedOnlineByFingerprint)
      ? (diagObj.lastVerifiedOnlineByFingerprint as Record<string, unknown>)
      : null
  const byAcct =
    diagObj.lastVerifiedOnlineByAccount &&
    typeof diagObj.lastVerifiedOnlineByAccount === 'object' &&
    !Array.isArray(diagObj.lastVerifiedOnlineByAccount)
      ? (diagObj.lastVerifiedOnlineByAccount as Record<string, unknown>)
      : null
  const hasScopedMaps = Boolean(
    (byFp && Object.keys(byFp).length > 0) || (byAcct && Object.keys(byAcct).length > 0)
  )

  let bestMs = 0
  if (params.credentialFingerprint && byFp && byFp[params.credentialFingerprint] !== undefined) {
    const rawEntry = byFp[params.credentialFingerprint]
    if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
      const rec = rawEntry as Record<string, unknown>
      const recAcc =
        rec.accountId !== undefined && rec.accountId !== null ? String(rec.accountId).trim() : ''
      const accountsConflict = Boolean(params.accountId && recAcc && recAcc !== params.accountId)
      if (!accountsConflict) {
        const fpMs = parseBounded(rec.at)
        if (fpMs !== null && fpMs > bestMs) bestMs = fpMs
      }
    } else {
      const fpMs = parseBounded(rawEntry)
      if (fpMs !== null && fpMs > bestMs) bestMs = fpMs
    }
  }
  if (params.accountId && byAcct && byAcct[params.accountId] !== undefined) {
    const rawEntry = byAcct[params.accountId]
    const acctMs =
      rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)
        ? parseBounded((rawEntry as Record<string, unknown>).at)
        : parseBounded(rawEntry)
    if (acctMs !== null && acctMs > bestMs) bestMs = acctMs
  }
  if (!hasScopedMaps && diagObj.lastVerifiedOnlineAt !== undefined) {
    const legacyMs = parseBounded(diagObj.lastVerifiedOnlineAt)
    if (legacyMs !== null && legacyMs > bestMs) bestMs = legacyMs
  }
  return bestMs > 0 ? bestMs : null
}

interface Normalized401CollisionRecord {
  source: 'diagnostics' | 'stop'
  tsMs: number
  lastSeenAtMs: number
  eventId: string | null
  legacyKey: string
  accountId: string | null
  credentialFingerprint: string | null
  sessionFileSha256: string | null
  degraded?: boolean
  legacyUnverified?: boolean
}

interface Merged401CollisionEvent {
  firstMs: number
  lastMs: number
  eventIds: Set<string>
  idlessLegacyKeys: Set<string>
  credentialKeys: Set<string>
  sessionKeys: Set<string>
  fromDiagnostics: boolean
  hasConfirmedEvidence: boolean
}

function mergeCollision401Records(
  records: readonly Normalized401CollisionRecord[],
  resolveOnlineMs: (rec: Normalized401CollisionRecord) => number | null,
  options: { separateUnkeyedStops?: boolean } = {}
): { events: Merged401CollisionEvent[]; legacyUnverifiedStopsCount: number } {
  const events: Merged401CollisionEvent[] = []
  let legacyUnverifiedStopsCount = 0

  // Process diagnostics records before stop archives so keyed & legacy stop archives
  // fold cleanly into overlapping modern diagnostics events.
  const ordered = [
    ...records.filter((r) => r.source === 'diagnostics'),
    ...records.filter((r) => r.source === 'stop')
  ]

  for (const rec of ordered) {
    const relevantOnlineMs = resolveOnlineMs(rec)
    const bucket =
      relevantOnlineMs !== null
        ? rec.tsMs <= relevantOnlineMs
          ? 'pre'
          : 'post'
        : 'default'
    const credentialKey = rec.credentialFingerprint ? `${rec.credentialFingerprint}@${bucket}` : null
    const sessionKey = rec.sessionFileSha256 ? `${rec.sessionFileSha256}@${bucket}` : null

    const isUnkeyedStop = rec.source === 'stop' && !rec.eventId && !credentialKey && !sessionKey
    if (isUnkeyedStop && options.separateUnkeyedStops) {
      legacyUnverifiedStopsCount += 1
      continue
    }
    if (isUnkeyedStop) {
      legacyUnverifiedStopsCount += 1
    }

    const matchingIndices: number[] = []
    if (isUnkeyedStop) {
      // Pure legacy mode (no diagnostics file & no modern keyed events):
      // unkeyed stop archives stay independent unless they overlap an existing diagnostics event.
      let bestIdx = -1
      let bestDist = Infinity
      for (let i = 0; i < events.length; i += 1) {
        const ev = events[i]
        if (
          ev.fromDiagnostics &&
          rec.tsMs >= ev.firstMs - LEGACY_STOP_OVERLAP_WINDOW_MS &&
          rec.tsMs <= ev.lastMs + LEGACY_STOP_OVERLAP_WINDOW_MS
        ) {
          const dist = Math.min(Math.abs(rec.tsMs - ev.firstMs), Math.abs(rec.tsMs - ev.lastMs))
          if (dist < bestDist) {
            bestDist = dist
            bestIdx = i
          }
        }
      }
      if (bestIdx >= 0) {
        matchingIndices.push(bestIdx)
      }
    } else {
      for (let i = 0; i < events.length; i += 1) {
        const ev = events[i]
        let matched = false

        if (rec.eventId && ev.eventIds.size > 0) {
          // When both sides carry trusted explicit eventIds, NEVER merge distinct eventIds
          matched = ev.eventIds.has(rec.eventId)
        } else if (rec.eventId && ev.eventIds.size === 0) {
          if (credentialKey && ev.credentialKeys.has(credentialKey)) {
            matched = true
          } else if (
            sessionKey &&
            ev.sessionKeys.has(sessionKey) &&
            (!credentialKey || ev.credentialKeys.size === 0)
          ) {
            matched = true
          }
        } else if (!rec.eventId) {
          if (credentialKey && ev.credentialKeys.has(credentialKey)) {
            matched = true
          } else if (
            sessionKey &&
            ev.sessionKeys.has(sessionKey) &&
            (!credentialKey || ev.credentialKeys.size === 0)
          ) {
            matched = true
          }
        }

        if (matched) {
          matchingIndices.push(i)
        }
      }
    }

    if (matchingIndices.length === 0) {
      const created: Merged401CollisionEvent = {
        firstMs: rec.tsMs,
        lastMs: Math.max(rec.tsMs, rec.lastSeenAtMs),
        eventIds: new Set(rec.eventId ? [rec.eventId] : []),
        idlessLegacyKeys: new Set(rec.eventId ? [] : [rec.legacyKey]),
        credentialKeys: new Set(credentialKey ? [credentialKey] : []),
        sessionKeys: new Set(sessionKey ? [sessionKey] : []),
        fromDiagnostics: rec.source === 'diagnostics',
        hasConfirmedEvidence: !rec.degraded
      }
      events.push(created)
    } else {
      const primary = events[matchingIndices[0]]
      primary.firstMs = Math.min(primary.firstMs, rec.tsMs)
      primary.lastMs = Math.max(primary.lastMs, rec.lastSeenAtMs, rec.tsMs)
      if (rec.eventId) primary.eventIds.add(rec.eventId)
      else primary.idlessLegacyKeys.add(rec.legacyKey)
      if (credentialKey) primary.credentialKeys.add(credentialKey)
      if (sessionKey) primary.sessionKeys.add(sessionKey)
      if (rec.source === 'diagnostics') primary.fromDiagnostics = true
      if (!rec.degraded) primary.hasConfirmedEvidence = true

      // Fold any additional transitively matched events in reverse index order
      for (let k = matchingIndices.length - 1; k >= 1; k -= 1) {
        const secondary = events[matchingIndices[k]]
        // Never transitively merge two events carrying different explicit eventIds
        if (primary.eventIds.size > 0 && secondary.eventIds.size > 0) {
          const sharesEventId = [...secondary.eventIds].some((id) => primary.eventIds.has(id))
          if (!sharesEventId) continue
        }
        primary.firstMs = Math.min(primary.firstMs, secondary.firstMs)
        primary.lastMs = Math.max(primary.lastMs, secondary.lastMs)
        for (const id of secondary.eventIds) primary.eventIds.add(id)
        for (const lk of secondary.idlessLegacyKeys) primary.idlessLegacyKeys.add(lk)
        for (const ck of secondary.credentialKeys) primary.credentialKeys.add(ck)
        for (const sk of secondary.sessionKeys) primary.sessionKeys.add(sk)
        if (secondary.fromDiagnostics) primary.fromDiagnostics = true
        if (secondary.hasConfirmedEvidence) primary.hasConfirmedEvidence = true
        events.splice(matchingIndices[k], 1)
      }
    }
  }

  return { events, legacyUnverifiedStopsCount }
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
    overrideAckMs?: number
  } = {}
): Promise<ZhilianHealthSignals> {
  const nowMs = (options.now ?? Date.now)()
  const threshold = Math.max(
    1,
    options.collisionThreshold401In24h ?? DEFAULT_ZHILIAN_401_COLLISION_THRESHOLD_24H
  )
  const windowMs = Math.max(60_000, options.windowMs ?? COLLISION_401_WINDOW_MS)

  const maxAllowedTsMs = nowMs + MAX_CLOCK_SKEW_MS

  // Read `account-diagnostics.json` FIRST so `collisionAcknowledgedAt`, `acknowledgedEventIds`,
  // and corrupt-file status are established before scanning `platform-stop.json` & `resolved-stops/*.json`.
  let diagObj: Record<string, unknown> | null = null
  let diagFileCorrupt = false
  let diagnosticsUnavailable = false
  let diagnosticsError: ZhilianDiagnosticsErrorSignal | null = null
  let ackMs = 0
  const acknowledgedEventIdSet = new Set<string>()
  const diagnosticsFile = path.join(slotDir, 'account-diagnostics.json')
  try {
    const dStat = await fs.lstat(diagnosticsFile)
    if (dStat.isSymbolicLink() || !dStat.isFile()) {
      diagFileCorrupt = true
      diagnosticsUnavailable = true
      diagnosticsError = {
        code: 'ACCOUNT_DIAGNOSTICS_UNSAFE_PATH',
        message: '碰撞诊断文件路径为符号链接或非普通文件，已暂停自动碰撞计次以防误报。'
      }
    } else {
      let rawText: string | null = null
      try {
        rawText = await fs.readFile(diagnosticsFile, 'utf8')
      } catch {
        diagFileCorrupt = true
        diagnosticsUnavailable = true
        diagnosticsError = {
          code: 'ACCOUNT_DIAGNOSTICS_READ_FAILED',
          message: '无法读取碰撞诊断文件 account-diagnostics.json，已暂停自动碰撞计次以防误报。'
        }
      }
      if (rawText !== null) {
        let parsed: unknown = null
        let parseFailed = false
        try {
          parsed = JSON.parse(rawText)
        } catch {
          parseFailed = true
        }
        if (parseFailed || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          diagFileCorrupt = true
          diagnosticsUnavailable = true
          diagnosticsError = {
            code: 'ACCOUNT_DIAGNOSTICS_CORRUPT',
            message: '碰撞诊断文件 account-diagnostics.json 已损坏或非 JSON 对象，已暂停自动碰撞计次以防误报。'
          }
        } else {
          const obj = parsed as Record<string, unknown>
          const badVersion =
            typeof obj.version !== 'number' || !Number.isSafeInteger(obj.version) || obj.version < 1
          const badKicks = obj.kicks401 !== undefined && !Array.isArray(obj.kicks401)
          const badHistory =
            obj.accountHistory !== undefined &&
            (!obj.accountHistory ||
              typeof obj.accountHistory !== 'object' ||
              Array.isArray(obj.accountHistory))
          const badAckIds =
            obj.acknowledgedEventIds !== undefined && !Array.isArray(obj.acknowledgedEventIds)
          const badOnlineByFp =
            obj.lastVerifiedOnlineByFingerprint !== undefined &&
            (!obj.lastVerifiedOnlineByFingerprint ||
              typeof obj.lastVerifiedOnlineByFingerprint !== 'object' ||
              Array.isArray(obj.lastVerifiedOnlineByFingerprint))
          const badOnlineByAcct =
            obj.lastVerifiedOnlineByAccount !== undefined &&
            (!obj.lastVerifiedOnlineByAccount ||
              typeof obj.lastVerifiedOnlineByAccount !== 'object' ||
              Array.isArray(obj.lastVerifiedOnlineByAccount))
          if (
            badVersion ||
            badKicks ||
            badHistory ||
            badAckIds ||
            badOnlineByFp ||
            badOnlineByAcct
          ) {
            diagFileCorrupt = true
            diagnosticsUnavailable = true
            diagnosticsError = {
              code: 'ACCOUNT_DIAGNOSTICS_CORRUPT',
              message:
                '碰撞诊断文件 account-diagnostics.json 字段结构异常（version/kicks401/accountHistory/acknowledgedEventIds/lastVerifiedOnlineBy*），已暂停自动碰撞计次以防误报。'
            }
          } else {
            diagObj = obj
            if (diagObj.collisionAcknowledgedAt !== undefined) {
              const parsedAck = parseCollisionTimestampMs(diagObj.collisionAcknowledgedAt)
              // B13: NEVER allow a future `collisionAcknowledgedAt` (> nowMs) to act as a blanket
              // cutoff that swallows fresh events arriving after clock rollback or future skew.
              // Future-skewed already-seen events are handled via `acknowledgedEventIds`.
              if (parsedAck !== null && parsedAck <= nowMs) {
                ackMs = parsedAck
              }
            }
            if (Array.isArray(diagObj.acknowledgedEventIds)) {
              for (const rawId of diagObj.acknowledgedEventIds) {
                const safeId = normalizeSafeEventId(rawId)
                if (safeId) acknowledgedEventIdSet.add(safeId)
              }
            }
          }
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      diagFileCorrupt = true
      diagnosticsUnavailable = true
      diagnosticsError = {
        code: 'ACCOUNT_DIAGNOSTICS_READ_FAILED',
        message: '检查碰撞诊断文件失败，已暂停自动碰撞计次以防误报。'
      }
    }
  }

  const effectiveAckMs =
    typeof options.overrideAckMs === 'number' && Number.isFinite(options.overrideAckMs)
      ? Math.max(0, Math.min(options.overrideAckMs, nowMs))
      : ackMs || 0
  const effectiveWindowStart = Math.max(nowMs - windowMs, effectiveAckMs)

  const collectedRecords: Normalized401CollisionRecord[] = []
  const explicitCollisionEventIds = new Set<string>()
  let latest401Ms: number | null = null
  let explicitCollisionDetected = false

  const inspectStopCandidate = async (filePath: string) => {
    try {
      const stat = await fs.lstat(filePath)
      if (stat.isSymbolicLink() || !stat.isFile()) return
      const obj = await readJsonSafe(filePath)
      if (!obj) return
      const tsMs = parseTimestampMsFromStopRecord(obj, stat.mtimeMs)
      if (tsMs === null || tsMs <= effectiveWindowStart || tsMs > maxAllowedTsMs) return
      const rawEventId = extractEventId(obj)
      const detailsObj = extractNestedDetails(obj)
      const credentialFingerprint = extractCredentialFingerprint(obj)
      const sessionFileSha256 = extractSessionFileSha256(obj)
      const rawEndpoint =
        typeof obj.endpoint === 'string'
          ? obj.endpoint
          : typeof detailsObj?.endpoint === 'string'
            ? detailsObj.endpoint
            : null
      const legacyKey = computeLegacyCollisionEventKey({
        tsMs,
        credentialFingerprint,
        sessionFileSha256,
        endpoint: rawEndpoint
      })
      if (
        (rawEventId && acknowledgedEventIdSet.has(rawEventId)) ||
        acknowledgedEventIdSet.has(legacyKey)
      ) {
        return
      }
      const stopDiagnosticsUnavailable =
        obj.diagnosticsUnavailable === true || detailsObj?.diagnosticsUnavailable === true
      if (stopDiagnosticsUnavailable) {
        diagnosticsUnavailable = true
        if (!diagnosticsError) {
          const rawDiagErr =
            obj.diagnosticsError &&
            typeof obj.diagnosticsError === 'object' &&
            !Array.isArray(obj.diagnosticsError)
              ? (obj.diagnosticsError as Record<string, unknown>)
              : detailsObj?.diagnosticsError &&
                  typeof detailsObj.diagnosticsError === 'object' &&
                  !Array.isArray(detailsObj.diagnosticsError)
                ? (detailsObj.diagnosticsError as Record<string, unknown>)
                : null
          const errCode =
            typeof rawDiagErr?.code === 'string' && rawDiagErr.code.trim()
              ? rawDiagErr.code.trim()
              : 'ACCOUNT_DIAGNOSTICS_UNAVAILABLE'
          const errMessage =
            typeof rawDiagErr?.message === 'string' && rawDiagErr.message.trim()
              ? rawDiagErr.message.trim()
              : '检测到诊断文件不可用降级停机记录（diagnosticsUnavailable），已按凭据指纹去重并暂停基于降级停机触发多端碰撞误报。'
          diagnosticsError = { code: errCode, message: errMessage }
        }
      }
      if (
        !stopDiagnosticsUnavailable &&
        !diagFileCorrupt &&
        String(obj.code ?? '').trim().toUpperCase() === MULTI_DEVICE_COLLISION_SUSPECTED_CODE
      ) {
        explicitCollisionDetected = true
        explicitCollisionEventIds.add(rawEventId ?? legacyKey)
      }
      if (is401KickRecord(obj)) {
        const parsedLastSeen = parseCollisionTimestampMs(obj.lastSeenAt)
        const lastSeenAtMs =
          parsedLastSeen !== null && parsedLastSeen <= maxAllowedTsMs
            ? Math.max(tsMs, parsedLastSeen)
            : tsMs
        const isDegradedStop = stopDiagnosticsUnavailable || diagFileCorrupt
        // When diagnostics are corrupt/unavailable, per-retry fallback stop eventIds MUST NOT
        // split retries sharing the same credentialFingerprint/sessionFileSha256 into separate events.
        const effectiveEventId =
          isDegradedStop && (credentialFingerprint || sessionFileSha256) ? null : rawEventId
        const rawStopAcc = obj.accountId ?? detailsObj?.accountId
        const stopAccountId =
          (typeof rawStopAcc === 'string' || typeof rawStopAcc === 'number') &&
          String(rawStopAcc).trim()
            ? String(rawStopAcc).trim()
            : null
        collectedRecords.push({
          source: 'stop',
          tsMs,
          lastSeenAtMs,
          eventId: effectiveEventId,
          legacyKey,
          accountId: stopAccountId,
          credentialFingerprint,
          sessionFileSha256,
          degraded: isDegradedStop,
          legacyUnverified:
            obj.legacyUnverified === true || detailsObj?.legacyUnverified === true
        })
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

  // Inspect Track 1's `account-diagnostics.json` (`kicks401` + `accountHistory`)
  let multiAccountCollision: ZhilianMultiAccountCollisionSignal | null = null
  if (diagObj) {
    if (Array.isArray(diagObj.kicks401)) {
      for (const rawKick of diagObj.kicks401) {
        if (!rawKick || typeof rawKick !== 'object' || Array.isArray(rawKick)) continue
        const kickRec = rawKick as Record<string, unknown>
        const tsMs = parseTimestampMsFromStopRecord(kickRec)
        if (tsMs === null || tsMs <= effectiveWindowStart || tsMs > maxAllowedTsMs) continue
        const eventId = extractEventId(kickRec)
        const credentialFingerprint = extractCredentialFingerprint(kickRec)
        const sessionFileSha256 = extractSessionFileSha256(kickRec)
        const legacyKey = computeLegacyCollisionEventKey({
          tsMs,
          credentialFingerprint,
          sessionFileSha256,
          endpoint: typeof kickRec.endpoint === 'string' ? kickRec.endpoint : null
        })
        if (
          (eventId && acknowledgedEventIdSet.has(eventId)) ||
          acknowledgedEventIdSet.has(legacyKey)
        ) {
          continue
        }
        const parsedLastSeen = parseCollisionTimestampMs(kickRec.lastSeenAt)
        const lastSeenAtMs =
          parsedLastSeen !== null && parsedLastSeen <= maxAllowedTsMs
            ? Math.max(tsMs, parsedLastSeen)
            : tsMs
        const rawKickAcc = kickRec.accountId
        const kickAccountId =
          (typeof rawKickAcc === 'string' || typeof rawKickAcc === 'number') &&
          String(rawKickAcc).trim()
            ? String(rawKickAcc).trim()
            : null
        collectedRecords.push({
          source: 'diagnostics',
          tsMs,
          lastSeenAtMs,
          eventId,
          legacyKey,
          accountId: kickAccountId,
          credentialFingerprint,
          sessionFileSha256,
          legacyUnverified: kickRec.legacyUnverified === true
        })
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

  // Item #540 Round 4 P0-1: Separate legacy unverified records (lacking both modern `eventId`
  // and stable `credentialFingerprint`, e.g. Round 1 volatile `sessionFileSha256`-only entries)
  // into `legacyUnverifiedCount` so upgrading while rewriting `session.json` (`updatedAt` churn)
  // NEVER synthesizes multiple confirmed collision events.
  const confirmedCandidates: Normalized401CollisionRecord[] = []
  const legacyUnverifiedRecords: Normalized401CollisionRecord[] = []
  const activeEventIdSet = new Set<string>(explicitCollisionEventIds)
  for (const rec of collectedRecords) {
    if (isLegacyUnverified401Record(rec)) {
      legacyUnverifiedRecords.push(rec)
      activeEventIdSet.add(rec.eventId ?? rec.legacyKey)
    } else {
      confirmedCandidates.push(rec)
    }
  }

  const resolveOnlineForRecord = (rec: Normalized401CollisionRecord) =>
    resolveRelevantOnlineRecoveryMs(diagObj, {
      credentialFingerprint: rec.credentialFingerprint,
      accountId: rec.accountId,
      nowMs
    })
  const mergedLegacyUnverified =
    legacyUnverifiedRecords.length > 0
      ? mergeCollision401Records(legacyUnverifiedRecords, resolveOnlineForRecord, {
          separateUnkeyedStops: false
        }).events.length
      : 0

  const hasModernKeyedRecords = confirmedCandidates.some((r) =>
    Boolean(r.eventId || r.credentialFingerprint)
  )
  // Item #540 P0-B: Whenever modern diagnostics or keyed records exist, legacy stop archives lacking
  // ALL identifying evidence (`eventId`, `credentialFingerprint`, `sessionFileSha256`) are tracked
  // separately in `legacyUnverifiedStopsCount` instead of inflating confirmed collision counts.
  const separateUnkeyedStops = hasModernKeyedRecords || diagObj !== null || diagFileCorrupt
  const { events: mergedEvents, legacyUnverifiedStopsCount } = mergeCollision401Records(
    confirmedCandidates,
    resolveOnlineForRecord,
    { separateUnkeyedStops }
  )
  const legacyUnverifiedCount = mergedLegacyUnverified + legacyUnverifiedStopsCount
  const collision401Count24h = mergedEvents.length
  const confirmedCollisionCount24h = mergedEvents.filter((ev) => ev.hasConfirmedEvidence).length
  for (const ev of mergedEvents) {
    for (const id of ev.eventIds) {
      activeEventIdSet.add(id)
    }
    for (const lk of ev.idlessLegacyKeys) {
      activeEventIdSet.add(lk)
    }
  }

  const multiDeviceCollision: ZhilianMultiDeviceCollisionSignal | null =
    !diagFileCorrupt && (explicitCollisionDetected || confirmedCollisionCount24h >= threshold)
      ? {
          code: MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
          count24h: Math.max(
            confirmedCollisionCount24h,
            explicitCollisionDetected ? threshold : 0
          ),
          threshold,
          latestAt: latest401Ms !== null ? new Date(latest401Ms).toISOString() : null,
          message: `近 24 小时内检测到 ${Math.max(confirmedCollisionCount24h, explicitCollisionDetected ? threshold : 0)} 次智联 401 强制踢线（阈值 ${threshold} 次），疑似存在多设备/多端同时登录同一账号碰撞，极易触发账号异常风控（100715）。`,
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
    errorCircuitOpen,
    ...(diagnosticsUnavailable ? { diagnosticsUnavailable, diagnosticsError } : {}),
    ...(legacyUnverifiedCount > 0 ? { legacyUnverifiedCount } : {}),
    ...(legacyUnverifiedStopsCount > 0 ? { legacyUnverifiedStopsCount } : {}),
    ...(activeEventIdSet.size > 0 ? { activeEventIds: [...activeEventIdSet] } : {})
  }
}

export interface SlotRiskHoldInspectionResult {
  hasActiveRiskHold: boolean
  stopFilePresent: boolean
  stopFilePath: string | null
  stopCode: string | null
  accountStateHoldPresent: boolean
  accountStateHoldCode: string | null
  summary: string | null
}

/**
 * Strictly read-only, zero-network check for active platform risk/stop holds
 * (`platform-stop.json` or Liepin/51job `account-sessions/<hash>.state.json` `hold`).
 * NEVER modifies or deletes any risk-hold file.
 */
export async function inspectSlotRiskHold(
  slotDir: string,
  options: {
    platform: PlatformId
    expectedUserId?: string | null
    workspaceDir?: string | null
  }
): Promise<SlotRiskHoldInspectionResult> {
  const stopFilePath = path.join(slotDir, 'platform-stop.json')
  let stopFilePresent = false
  let stopCode: string | null = null
  try {
    const stat = await fs.lstat(stopFilePath)
    if (!stat.isSymbolicLink() && stat.isFile()) {
      stopFilePresent = true
      const stopObj = await readJsonSafe(stopFilePath)
      stopCode =
        sanitizeSafeToken(stopObj?.code ?? stopObj?.reason) ??
        (typeof stopObj?.httpStatus === 'number' ? `HTTP_${stopObj.httpStatus}` : 'PLATFORM_STOP_PRESENT')
    }
  } catch {
    // platform-stop.json absent
  }

  let accountStateHoldPresent = false
  let accountStateHoldCode: string | null = null
  if (options.platform === 'liepin' || options.platform === '51job') {
    const explicitExpected = normalizeExpectedUserId(options.expectedUserId)
    const resolvedExpected =
      explicitExpected ??
      (options.workspaceDir
        ? await resolvePlatformExpectedUserIdFromWorkspace(options.platform, options.workspaceDir)
        : null)
    const allowedHashes = resolvedExpected
      ? new Set<string>([computePlatformAccountSessionHash(resolvedExpected)])
      : null
    const sessionsDir = path.join(slotDir, 'account-sessions')
    try {
      const sStat = await fs.lstat(sessionsDir)
      if (!sStat.isSymbolicLink() && sStat.isDirectory()) {
        const sEntries = await fs.readdir(sessionsDir, { withFileTypes: true })
        for (const entry of sEntries) {
          if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith('.state.json')) {
            continue
          }
          const hexPrefixMatch = HEX64_FILE_PREFIX_RE.exec(entry.name)
          if (allowedHashes && hexPrefixMatch && !allowedHashes.has(hexPrefixMatch[1]!.toLowerCase())) {
            continue
          }
          const stateObj = await readJsonSafe(path.join(sessionsDir, entry.name))
          const holdObj =
            stateObj?.hold && typeof stateObj.hold === 'object' && !Array.isArray(stateObj.hold)
              ? (stateObj.hold as Record<string, unknown>)
              : null
          if (holdObj) {
            accountStateHoldPresent = true
            accountStateHoldCode = sanitizeSafeToken(holdObj.code) ?? 'ACCOUNT_ON_HOLD'
            break
          }
        }
      }
    } catch {
      // account-sessions absent
    }
  }

  const hasActiveRiskHold = stopFilePresent || accountStateHoldPresent
  const parts: string[] = []
  if (stopFilePresent) {
    parts.push(`platform-stop.json（${stopCode ?? 'PLATFORM_STOP_PRESENT'}）`)
  }
  if (accountStateHoldPresent) {
    parts.push(`account-sessions hold（${accountStateHoldCode ?? 'ACCOUNT_ON_HOLD'}）`)
  }
  return {
    hasActiveRiskHold,
    stopFilePresent,
    stopFilePath: stopFilePresent ? stopFilePath : null,
    stopCode,
    accountStateHoldPresent,
    accountStateHoldCode,
    summary: parts.length > 0 ? parts.join(' + ') : null
  }
}

const ZHILIAN_OPERATION_WRITE_ENDPOINTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'send-message': ['im/sendText'],
  send: ['im/sendText'],
  greet: ['im/sendText', 'assets/order/fastPay'],
  'request-attachment': ['im/aks/annex'],
  'mark-read': ['im/session/read', 'im/lastMsgRead']
})

function isWriteAuditSuccessEntry(entry: Record<string, unknown>): boolean {
  const phase = typeof entry.phase === 'string' ? entry.phase.trim().toLowerCase() : ''
  if (phase && phase !== 'complete' && phase !== 'completed' && phase !== 'done') {
    return false
  }
  const httpStatus = Number(entry.httpStatus ?? entry.status ?? entry.statusCode ?? NaN)
  const rawBiz = entry.businessCode ?? entry.bizCode ?? entry.code
  const bizNum = Number(rawBiz ?? NaN)
  const outcome = typeof entry.outcome === 'string' ? entry.outcome.trim().toLowerCase() : ''
  const isOkOutcome = outcome === 'success' || outcome === 'ok' || outcome === 'succeeded'
  if (httpStatus !== 200) return false
  if (rawBiz !== undefined && rawBiz !== null && rawBiz !== '') {
    return bizNum === 200 || (isOkOutcome && String(rawBiz).trim() === '200')
  }
  return isOkOutcome
}

/**
 * Item #339: Zero-network inspection of local audit logs (`request-audit.jsonl`) and local journal
 * receipts/submissions to determine whether an interrupted write actually received HTTP 200 / business 200.
 */
export async function inspectLocalRequestAuditProof(
  slotDir: string,
  options: {
    platform: PlatformId
    requestId: string | null
    operation: string | null
    lockDir?: string | null
    startedAt?: string | null
    lockMtimeMs?: number | null
  }
): Promise<LocalRequestAuditProof> {
  const empty: LocalRequestAuditProof = {
    provenSent: false,
    source: 'none',
    matchedBy: 'none',
    endpoint: null,
    httpStatus: null,
    businessCode: null,
    outcome: null,
    auditRequestId: null,
    at: null,
    auditFile: null
  }

  // 1. BOSS local journal receipt / submission proof (zero network)
  if (options.platform === 'boss' && options.requestId && options.lockDir) {
    const subInfo = await readReceiptFileStatus(
      path.join(options.lockDir, `${options.requestId}.submission.json`)
    )
    const recInfo = await readReceiptFileStatus(
      path.join(options.lockDir, `${options.requestId}.receipt.json`)
    )
    if (subInfo.present && !subInfo.unreadable && subInfo.data?.platformAccepted === true) {
      return {
        provenSent: true,
        source: 'boss_journal',
        matchedBy: 'journal_receipt',
        endpoint: sanitizeSafeToken(subInfo.data.endpoint ?? options.operation),
        httpStatus: typeof subInfo.data.httpStatus === 'number' ? subInfo.data.httpStatus : 200,
        businessCode:
          typeof subInfo.data.businessCode === 'number' || typeof subInfo.data.businessCode === 'string'
            ? subInfo.data.businessCode
            : 0,
        outcome: 'success',
        auditRequestId: options.requestId,
        at: sanitizeIsoTimestamp(subInfo.data.submittedAt ?? subInfo.data.at),
        auditFile: path.join(options.lockDir, `${options.requestId}.submission.json`)
      }
    }
    if (
      recInfo.present &&
      !recInfo.unreadable &&
      recInfo.data?.platformAccepted === true &&
      recInfo.data?.businessOk === true
    ) {
      return {
        provenSent: true,
        source: 'boss_journal',
        matchedBy: 'journal_receipt',
        endpoint: sanitizeSafeToken(recInfo.data.operation ?? options.operation),
        httpStatus: 200,
        businessCode: 0,
        outcome: sanitizeSafeToken(recInfo.data.outcome) ?? 'success',
        auditRequestId: options.requestId,
        at: sanitizeIsoTimestamp(recInfo.data.finishedAt ?? recInfo.data.at),
        auditFile: path.join(options.lockDir, `${options.requestId}.receipt.json`)
      }
    }
  }

  // 2. Local `request-audit.jsonl` inspection (Zhilian primary, also supported if present on other platforms)
  const auditFile = path.join(slotDir, 'request-audit.jsonl')
  try {
    const stat = await fs.lstat(auditFile)
    if (!stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= 32 * 1024 * 1024) {
      const raw = await fs.readFile(auditFile, 'utf8')
      const lines = raw.split(/\r?\n/)
      const opKey = (options.operation ?? '').trim().toLowerCase().replace(/_/g, '-')
      const expectedEndpoints =
        options.platform === 'zhilian'
          ? (ZHILIAN_OPERATION_WRITE_ENDPOINTS[opKey] ?? ['im/sendText', 'im/aks/annex', 'assets/order/fastPay'])
          : null

      const startedMs = options.startedAt ? Date.parse(options.startedAt) : Number.NaN
      const windowStartMs = Number.isFinite(startedMs)
        ? startedMs - 10_000
        : typeof options.lockMtimeMs === 'number' && Number.isFinite(options.lockMtimeMs)
          ? options.lockMtimeMs - 180_000
          : null
      const windowEndMs =
        typeof options.lockMtimeMs === 'number' && Number.isFinite(options.lockMtimeMs)
          ? Math.max(options.lockMtimeMs + 60_000, Number.isFinite(startedMs) ? startedMs + 240_000 : 0)
          : Number.isFinite(startedMs)
            ? startedMs + 240_000
            : null

      let exactMatch: LocalRequestAuditProof | null = null
      let windowMatch: LocalRequestAuditProof | null = null

      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || !trimmed.startsWith('{')) continue
        let entry: Record<string, unknown>
        try {
          const parsed = JSON.parse(trimmed) as unknown
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
          entry = parsed as Record<string, unknown>
        } catch {
          continue
        }
        if (!isWriteAuditSuccessEntry(entry)) continue

        const endpoint =
          typeof entry.endpoint === 'string' && entry.endpoint.trim() ? entry.endpoint.trim() : null
        const entryReqIds = [
          entry.requestId,
          entry.writeRequestId,
          entry.intentRequestId,
          entry.reqId
        ]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
        const entryAt = sanitizeIsoTimestamp(entry.at ?? entry.completedAt ?? entry.timestamp)
        const httpStatus = Number(entry.httpStatus ?? entry.status ?? 200)
        const rawBiz = entry.businessCode ?? entry.bizCode ?? entry.code
        const businessCode =
          typeof rawBiz === 'number' || typeof rawBiz === 'string' ? rawBiz : null
        const outcome = sanitizeSafeToken(entry.outcome) ?? 'success'

        // Priority A: Exact requestId match in request-audit.jsonl
        if (options.requestId && entryReqIds.includes(options.requestId)) {
          exactMatch = {
            provenSent: true,
            source: 'request_audit_jsonl',
            matchedBy: 'request_id',
            endpoint,
            httpStatus,
            businessCode,
            outcome,
            auditRequestId: options.requestId,
            at: entryAt,
            auditFile
          }
          continue
        }

        // Priority B: Zhilian HTTP-UUID audit entry matching the exact write endpoint within lock/intent time window
        if (
          endpoint &&
          expectedEndpoints &&
          expectedEndpoints.includes(endpoint) &&
          entryAt &&
          windowStartMs !== null &&
          windowEndMs !== null
        ) {
          const entryMs = Date.parse(entryAt)
          if (Number.isFinite(entryMs) && entryMs >= windowStartMs && entryMs <= windowEndMs) {
            windowMatch = {
              provenSent: true,
              source: 'request_audit_jsonl',
              matchedBy: 'endpoint_timestamp_window',
              endpoint,
              httpStatus,
              businessCode,
              outcome,
              auditRequestId: entryReqIds[0] ?? null,
              at: entryAt,
              auditFile
            }
          }
        }
      }

      if (exactMatch) return exactMatch
      if (windowMatch) return windowMatch
    }
  } catch {
    // Missing or unreadable request-audit.jsonl -> non-fatal
  }

  return empty
}

/**
 * Item #339: Mandatory `chmod 700` backup snapshot of lock + intent/receipt/state files BEFORE
 * performing any offline dead-lock archival/settlement. Strictly skips symlinks and never modifies
 * `platform-stop.json`.
 */
export async function backupDeadLockArtifacts(
  slotDir: string,
  params: {
    platform: PlatformId
    accountId: string
    requestId: string | null
    operation: string | null
    disposition: ClearDeadLockResolvedDisposition
    reason: string
    caller: string
    filePaths: ReadonlyArray<string | null | undefined>
    auditProof: LocalRequestAuditProof | null
    now?: () => number
  }
): Promise<{ backupDir: string; backedUpFiles: string[] }> {
  const nowIso = new Date((params.now ?? Date.now)()).toISOString()
  const stamp = nowIso.replace(/[:.]/g, '-')
  const safeReq = (params.requestId || 'deadlock').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
  const resolvedDir = path.join(slotDir, 'resolved')
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
  await fs.chmod(resolvedDir, 0o700).catch(() => undefined)

  const backupDir = path.join(resolvedDir, `zp-dead-lock-backup-${safeReq}-${stamp}-${randomUUID().slice(0, 6)}`)
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 })
  await fs.chmod(backupDir, 0o700)

  const uniquePaths = [
    ...new Set(
      params.filePaths
        .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        .map((p) => path.resolve(p))
    )
  ]

  const backedUpFiles: string[] = []
  const fileManifest: Array<{ source: string; backupName: string; sha256: string; bytes: number }> = []
  const usedNames = new Set<string>()

  for (const srcPath of uniquePaths) {
    // Hard redline: NEVER copy or touch platform-stop.json as a lock artifact
    if (path.basename(srcPath).toLowerCase() === 'platform-stop.json') continue
    try {
      const stat = await fs.lstat(srcPath)
      if (stat.isSymbolicLink() || !stat.isFile()) continue
      const content = await fs.readFile(srcPath)
      let destName = path.basename(srcPath)
      let suffix = 1
      while (usedNames.has(destName)) {
        destName = `${suffix}-${path.basename(srcPath)}`
        suffix += 1
      }
      usedNames.add(destName)
      const destPath = path.join(backupDir, destName)
      await fs.writeFile(destPath, content, { mode: 0o600 })
      await fs.chmod(destPath, 0o600).catch(() => undefined)
      backedUpFiles.push(destName)
      fileManifest.push({
        source: path.relative(slotDir, srcPath),
        backupName: destName,
        sha256: createHash('sha256').update(content).digest('hex'),
        bytes: content.byteLength
      })
    } catch {
      // File absent or removed concurrently
    }
  }

  const manifestPath = path.join(backupDir, 'backup-manifest.json')
  const manifest = {
    schemaVersion: 1,
    createdAt: nowIso,
    caller: params.caller,
    platform: params.platform,
    accountId: params.accountId,
    requestId: params.requestId,
    operation: params.operation,
    disposition: params.disposition,
    reason: params.reason,
    noRetryConfirmed: true,
    auditProof: params.auditProof,
    files: fileManifest
  }
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(manifestPath, 0o600).catch(() => undefined)

  return { backupDir, backedUpFiles }
}

async function atomicWritePrivateJson(filePath: string, payload: Record<string, unknown>): Promise<void> {
  await assertNotDatabaseOrSidecarOnDisk(filePath)
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(tmpPath, 0o600).catch(() => undefined)
  await fs.rename(tmpPath, filePath)
}

/**
 * Item #339: Atomic 0600 offline dead-lock + intent settlement matching each platform's canonical
 * `recruiting-skills` journal schema 1:1 (ZERO network calls, NEVER resends, NEVER touches
 * `platform-stop.json` or `state.hold`).
 */
export async function settleDeadWriteLockOfflineOnDisk(params: {
  platform: PlatformId
  slotDir: string
  accountId: string
  disposition: ClearDeadLockResolvedDisposition
  reason: string
  archivedBy: string
  backupDir: string
  auditProof: LocalRequestAuditProof | null
  targetLock: InspectedLockRecord | null
  targetIntent: InspectedUnresolvedIntent | null
  requestId: string | null
  operation: string | null
  isPidAlive?: (pid: number) => boolean
  now?: () => number
}): Promise<{
  settled: boolean
  archivedLockPath: string | null
  auditRecordPath: string | null
}> {
  const checkPidAlive = params.isPidAlive ?? defaultIsPidAlive
  const nowIso = new Date((params.now ?? Date.now)()).toISOString()
  const stamp = nowIso.replace(/[:.]/g, '-')

  // Item #558 P0: NEVER allow read-only database/collection evidence (`zhilian-ledger.sqlite#action_events`,
  // `unfinished-contacts`) to be settled via JSON overwrite, rename, delete, or move!
  if (params.targetIntent && isReadOnlyUnresolvedEvidence(params.targetIntent)) {
    const err = new Error(
      `READONLY_DATABASE_EVIDENCE_NOT_SETTLABLE_AS_JSON: 目标未决记录（${params.targetIntent.displayPath}）属于只读数据库/聚合证据，严禁按 JSON 文件覆写或归档。`
    ) as Error & { code?: string }
    err.code = 'READONLY_DATABASE_EVIDENCE_NOT_SETTLABLE_AS_JSON'
    throw err
  }

  // Re-verify lock PID liveness right before mutating disk (TOCTOU guard)
  if (params.targetLock) {
    try {
      const latestStat = await fs.lstat(params.targetLock.lockPath)
      if (!latestStat.isSymbolicLink() && latestStat.isFile()) {
        const latestRaw = await fs.readFile(params.targetLock.lockPath, 'utf8')
        const latestParsed = parseLockContent(latestRaw)
        if (latestParsed.pid !== null && checkPidAlive(latestParsed.pid)) {
          const err = new Error(
            `写锁进程 PID ${latestParsed.pid} 仍在运行，已中止离线清锁。`
          ) as Error & { code?: string }
          err.code = 'ACCOUNT_LOCK_ACTIVE_PID'
          throw err
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ACCOUNT_LOCK_ACTIVE_PID') throw err
      // ENOENT is acceptable
    }
  }

  let archivedLockPath: string | null = null

  if (params.platform === 'zhilian') {
    const reqDir = path.join(params.slotDir, 'requests')
    await fs.mkdir(reqDir, { recursive: true, mode: 0o700 })

    // Map disposition 1:1 to Zhilian `TERMINAL_REQUEST_INTENT_STATUSES` in `request-intents.mjs`:
    //   confirmed_sent     -> 'confirmed'
    //   confirmed_not_sent -> 'failed_no_effect'
    //   abandoned_no_retry -> 'not-sent-user-confirmed-no-retry'
    const zhilianStatus =
      params.disposition === 'confirmed_sent'
        ? 'confirmed'
        : params.disposition === 'confirmed_not_sent'
          ? 'failed_no_effect'
          : 'not-sent-user-confirmed-no-retry'

    if (params.requestId) {
      const safeReqSegment = params.requestId.trim()
      if (
        !safeReqSegment ||
        safeReqSegment.includes('/') ||
        safeReqSegment.includes('\\') ||
        safeReqSegment.includes('..')
      ) {
        const err = new Error(
          `INVALID_REQUEST_ID_FOR_JSON_SETTLE: 非法 requestId，拒绝写入本地 JSON。`
        ) as Error & { code?: string }
        err.code = 'INVALID_REQUEST_ID_FOR_JSON_SETTLE'
        throw err
      }
      const canonicalIntentPath = path.join(reqDir, `${safeReqSegment}.json`)
      const intentPath = params.targetIntent?.sourcePath
        ? await assertSafeContainedMutablePath(params.targetIntent.sourcePath, {
            allowedDir: reqDir,
            expectedSuffix: '.json'
          })
        : await assertSafeContainedMutablePath(canonicalIntentPath, {
            allowedDir: reqDir,
            expectedSuffix: '.json'
          })
      const existingStat = await fs.lstat(intentPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null
        throw err
      })
      let existing: Record<string, unknown> = {}
      if (existingStat) {
        const parsedExisting = await readJsonSafe(intentPath)
        if (!parsedExisting) {
          const err = new Error(
            `INTENT_FILE_UNREADABLE_OR_NOT_JSON: 既有请求文件（${path.basename(intentPath)}）不是有效 JSON 对象，拒绝按空对象覆写。`
          ) as Error & { code?: string }
          err.code = 'INTENT_FILE_UNREADABLE_OR_NOT_JSON'
          throw err
        }
        existing = parsedExisting
      }
      const updatedIntent: Record<string, unknown> = {
        ...existing,
        requestId: params.requestId,
        action: existing.action ?? params.operation ?? 'write',
        status: zhilianStatus,
        ...(params.disposition === 'confirmed_not_sent'
          ? { notSent: true, definitiveNoEffect: true, hasSubmission: false }
          : {}),
        reconciled: true,
        reconciledOutcome: params.disposition,
        reconciledAt: nowIso,
        reconcileReason: params.reason,
        reconcileEvidence: {
          source: params.archivedBy,
          backupDir: params.backupDir,
          noRetryConfirmed: true,
          ...(params.auditProof?.provenSent ? { auditProof: params.auditProof } : {})
        },
        noRetryConfirmed: true,
        archivedBy: params.archivedBy
      }
      await atomicWritePrivateJson(intentPath, updatedIntent)
    }

    if (params.targetLock) {
      try {
        const lockStat = await fs.lstat(params.targetLock.lockPath)
        if (!lockStat.isSymbolicLink() && lockStat.isFile()) {
          const rawLock = await fs.readFile(params.targetLock.lockPath, 'utf8')
          const suffix =
            params.disposition === 'confirmed_not_sent' ? '.lock.failed.json' : '.lock.reconciled.json'
          const safeReq = (params.requestId || 'lock').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
          const zhilianLockArchive = path.join(reqDir, `${safeReq}${suffix}`)
          await fs.writeFile(zhilianLockArchive, rawLock, { encoding: 'utf8', mode: 0o600 })
          await fs.chmod(zhilianLockArchive, 0o600).catch(() => undefined)
          await fs.unlink(params.targetLock.lockPath).catch((e: NodeJS.ErrnoException) => {
            if (e?.code !== 'ENOENT') throw e
          })
          archivedLockPath = zhilianLockArchive
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
    }
  } else if (params.platform === 'liepin' || params.platform === '51job') {
    const terminalStatus =
      params.disposition === 'confirmed_sent'
        ? 'confirmed'
        : params.disposition === 'confirmed_not_sent'
          ? 'failed'
          : 'abandoned_no_retry'

    if (params.targetIntent && params.requestId) {
      const statePath = await assertSafeContainedMutablePath(params.targetIntent.sourcePath, {
        allowedDir: path.join(params.slotDir, 'account-sessions'),
        expectedSuffix: '.state.json'
      })
      const stat = await fs.lstat(statePath)
      if (!stat.isSymbolicLink() && stat.isFile()) {
        const doc = await readJsonSafe(statePath)
        if (doc) {
          const intentsObj =
            doc.intents && typeof doc.intents === 'object' && !Array.isArray(doc.intents)
              ? (doc.intents as Record<string, unknown>)
              : null
          if (intentsObj) {
            let matchedKey: string | null = null
            for (const [k, v] of Object.entries(intentsObj)) {
              if (!v || typeof v !== 'object' || Array.isArray(v)) continue
              const rec = v as Record<string, unknown>
              if (k === params.requestId || rec.requestId === params.requestId) {
                matchedKey = k
                break
              }
            }
            if (matchedKey) {
              const prevRec = intentsObj[matchedKey] as Record<string, unknown>
              // Preserve `doc.hold` and ALL other state fields 100% untouched!
              const updatedDoc: Record<string, unknown> = {
                ...doc,
                intents: {
                  ...intentsObj,
                  [matchedKey]: {
                    ...prevRec,
                    status: terminalStatus,
                    ...(params.disposition === 'confirmed_not_sent'
                      ? { notSent: true, definitiveNoEffect: true, hasSubmission: false }
                      : {}),
                    reconciled: true,
                    reconciledOutcome: params.disposition,
                    reconciledAt: nowIso,
                    reconcileReason: params.reason,
                    noRetryConfirmed: true,
                    archivedBy: params.archivedBy,
                    updatedAt: nowIso
                  }
                }
              }
              await atomicWritePrivateJson(statePath, updatedDoc)
            }
          }
        }
      }
    }

    if (params.targetLock) {
      archivedLockPath = await archiveLockFileToResolved(params.targetLock.lockPath, {
        requestId: params.requestId,
        operation: params.operation,
        pid: params.targetLock.pid,
        pidAlive: false,
        hasSubmission: params.targetLock.hasSubmission,
        reason: `${params.reason} [${params.disposition}:backup=${path.basename(params.backupDir)}]`,
        archivedBy: params.archivedBy
      })
    }
  } else {
    // BOSS host-side fallback matching `recruiting-skills/packages/boss/scripts/journal-reconcile.mjs` 1:1
    const lockDir = params.targetLock?.lockDir ?? params.targetIntent?.lockDir ?? params.slotDir
    if (params.requestId && (params.targetIntent || params.targetLock?.intentPresent)) {
      const safeReqSegment = params.requestId.trim()
      if (
        !safeReqSegment ||
        safeReqSegment.includes('/') ||
        safeReqSegment.includes('\\') ||
        safeReqSegment.includes('..')
      ) {
        const err = new Error(
          `INVALID_REQUEST_ID_FOR_JSON_SETTLE: 非法 requestId，拒绝写入 BOSS 回执文件。`
        ) as Error & { code?: string }
        err.code = 'INVALID_REQUEST_ID_FOR_JSON_SETTLE'
        throw err
      }
      const receiptPath = await assertSafeContainedMutablePath(
        path.join(lockDir, `${safeReqSegment}.receipt.json`),
        {
          allowedDir: params.slotDir,
          allowNestedSubdir: true,
          expectedSuffix: '.receipt.json'
        }
      )
      const prevStat = await fs.lstat(receiptPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return null
        throw err
      })
      let prevReceipt: Record<string, unknown> = { requestId: params.requestId }
      if (prevStat) {
        const parsedReceipt = await readJsonSafe(receiptPath)
        if (!parsedReceipt) {
          const err = new Error(
            `INTENT_FILE_UNREADABLE_OR_NOT_JSON: 既有 BOSS 回执文件（${path.basename(receiptPath)}）损坏或非 JSON，拒绝覆写。`
          ) as Error & { code?: string }
          err.code = 'INTENT_FILE_UNREADABLE_OR_NOT_JSON'
          throw err
        }
        prevReceipt = parsedReceipt
      }
      const settledFields =
        params.disposition === 'confirmed_sent'
          ? {
              ok: true,
              outcome: 'success',
              effectConfirmed: true,
              businessOk: true,
              platformAccepted: true,
              reconciledOutcome: 'confirmed_sent'
            }
          : params.disposition === 'confirmed_not_sent'
            ? {
                ok: false,
                outcome: 'failure',
                effectConfirmed: false,
                businessOk: false,
                platformAccepted: false,
                definitiveNoEffect: true,
                reconciledOutcome: 'confirmed_not_sent'
              }
            : {
                ok: false,
                outcome: 'failure',
                effectConfirmed: false,
                platformAccepted: false,
                definitiveNoEffect: true,
                noRetry: true,
                reconciledOutcome: 'abandoned_no_retry'
              }
      const nextReceipt: Record<string, unknown> = {
        ...prevReceipt,
        requestId: params.requestId,
        ...settledFields,
        finishedAt: (typeof prevReceipt.finishedAt === 'string' && prevReceipt.finishedAt) || nowIso,
        reconciled: true,
        reconciledAt: nowIso,
        reconcileReason: params.reason,
        reconcileEvidence: {
          source: params.archivedBy,
          backupDir: params.backupDir,
          noRetryConfirmed: true,
          ...(params.auditProof?.provenSent ? { auditProof: params.auditProof } : {})
        },
        noRetryConfirmed: true,
        archivedBy: params.archivedBy
      }
      await atomicWritePrivateJson(receiptPath, nextReceipt)
    }

    if (params.targetLock) {
      archivedLockPath = await archiveLockFileToResolved(params.targetLock.lockPath, {
        requestId: params.requestId,
        operation: params.operation,
        pid: params.targetLock.pid,
        pidAlive: false,
        hasSubmission: params.targetLock.hasSubmission,
        reason: `${params.reason} [${params.disposition}:backup=${path.basename(params.backupDir)}]`,
        archivedBy: params.archivedBy
      })
    }
  }

  // Always write an immutable audit log entry inside resolved/
  const resolvedDir = path.join(params.slotDir, 'resolved')
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
  await fs.chmod(resolvedDir, 0o700).catch(() => undefined)
  const safeReq = (params.requestId || 'deadlock').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
  const auditRecordPath = path.join(resolvedDir, `${safeReq}.zp-dead-lock-settled-${stamp}.json`)
  const auditRecord = {
    schemaVersion: 1,
    settledAt: nowIso,
    archivedBy: params.archivedBy,
    platform: params.platform,
    accountId: params.accountId,
    requestId: params.requestId,
    operation: params.operation,
    disposition: params.disposition,
    reason: params.reason,
    noRetryConfirmed: true,
    networkCalls: 0,
    backupDir: params.backupDir,
    archivedLockPath,
    auditProof: params.auditProof
  }
  await fs.writeFile(auditRecordPath, `${JSON.stringify(auditRecord, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(auditRecordPath, 0o600).catch(() => undefined)

  return {
    settled: true,
    archivedLockPath,
    auditRecordPath
  }
}

export const SQLITE_UNRESOLVED_ACTION_STATUSES = Object.freeze([
  'prepared',
  'dispatching',
  'submitted',
  'pending',
  'unknown',
  'submitted_or_unknown'
] as const)

const SQLITE_UNRESOLVED_STATUS_SET = new Set<string>(SQLITE_UNRESOLVED_ACTION_STATUSES)

export interface InspectedSqliteUnresolvedAction {
  rowid: number | null
  ledgerPath: string
  requestId: string
  account: string | null
  budget: string | null
  uid?: string | null
  jobNumber?: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
  hasSubmission: boolean
  provenPreSubmission: boolean
}

export interface SlotSqliteActionsInspectionResult {
  ledgerPath: string | null
  exists: boolean
  hasActionsTable: boolean
  unresolvedActions: InspectedSqliteUnresolvedAction[]
  /** Item #558 P0 Followup (Fix ①): Unresolved `actions` rows with NULL/empty `account` — NEVER treated as owned by current account or settled by `request_id` alone! */
  ambiguousUnownedActions: InspectedSqliteUnresolvedAction[]
  /** Item #558 P0/Pillar 4: Fail-closed error when active WAL or SQLite DB cannot be safely inspected. */
  inspectionError: SlotSqliteInspectionError | null
}

/**
 * Resolves `<workspaceDir>/招聘档案/<platform>/<platform>-ledger.sqlite` (respecting safe
 * `paths.dataRoot` in `当前配置.json` when present) with symlink and regular-file guards.
 */
export async function resolvePlatformLedgerSqlitePath(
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

  let dataRootRel = path.join('招聘档案', platform)
  try {
    const cfgPath = path.join(realRoot, '招聘配置', platform, '当前配置.json')
    const cfgObj = await readJsonSafe(cfgPath)
    const pathsObj =
      cfgObj?.paths && typeof cfgObj.paths === 'object' && !Array.isArray(cfgObj.paths)
        ? (cfgObj.paths as Record<string, unknown>)
        : null
    if (typeof pathsObj?.dataRoot === 'string' && pathsObj.dataRoot.trim()) {
      const candidateRoot = path.resolve(realRoot, pathsObj.dataRoot.trim())
      const relCheck = path.relative(realRoot, candidateRoot)
      if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
        dataRootRel = relCheck || dataRootRel
      }
    }
  } catch {
    // Non-fatal: fall back to canonical 招聘档案/<platform>
  }

  const dbPath = path.resolve(realRoot, dataRootRel, `${platform}-ledger.sqlite`)
  try {
    const stat = await fs.lstat(dbPath)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    return dbPath
  } catch {
    return null
  }
}

/**
 * Zero-network, read-only inspection of unresolved rows in `<platform>-ledger.sqlite`'s
 * `actions` table (`status IN ('prepared','dispatching','submitted','pending','unknown','submitted_or_unknown')`).
 */
export async function inspectPlatformSqliteUnresolvedActions(
  platform: PlatformId,
  workspaceDir?: string | null,
  options: {
    expectedUserId?: string | null
    requestId?: string | null
  } = {}
): Promise<SlotSqliteActionsInspectionResult> {
  const empty: SlotSqliteActionsInspectionResult = {
    ledgerPath: null,
    exists: false,
    hasActionsTable: false,
    unresolvedActions: [],
    ambiguousUnownedActions: [],
    inspectionError: null
  }
  const ledgerPath = await resolvePlatformLedgerSqlitePath(platform, workspaceDir)
  if (!ledgerPath) return empty

  const explicitExpected = normalizeExpectedUserId(options.expectedUserId)
  const resolvedExpected =
    explicitExpected ??
    (workspaceDir ? await resolvePlatformExpectedUserIdFromWorkspace(platform, workspaceDir) : null)
  let resolvedAccountLabel: string | null = null
  if (workspaceDir?.trim()) {
    const cfg = await readJsonSafe(
      path.join(path.resolve(expandHomeDirLocal(workspaceDir.trim())), '招聘配置', platform, '当前配置.json')
    )
    const acc =
      cfg?.account && typeof cfg.account === 'object' && !Array.isArray(cfg.account)
        ? (cfg.account as Record<string, unknown>)
        : null
    if (typeof acc?.label === 'string' && acc.label.trim()) {
      resolvedAccountLabel = acc.label.trim()
    }
  }
  const requestedId = options.requestId?.trim() || null

  let hasActiveWal = false
  try {
    const walStat = await fs.lstat(`${ledgerPath}-wal`)
    hasActiveWal = Boolean(!walStat.isSymbolicLink() && walStat.isFile() && walStat.size > 0)
  } catch {
    hasActiveWal = false
  }
  const encodedPath = ledgerPath.split(path.sep).map(encodeURIComponent).join('/')
  const roUri = `file:${encodedPath}?mode=ro`
  const immUri = `file:${encodedPath}?mode=ro&immutable=1`

  let db: DatabaseSync | null = null
  try {
    try {
      db = new DatabaseSync(roUri, { readOnly: true })
    } catch (roErr) {
      if (hasActiveWal) {
        return {
          ledgerPath,
          exists: true,
          hasActionsTable: false,
          unresolvedActions: [],
          ambiguousUnownedActions: [],
          inspectionError: {
            code: 'SQLITE_WAL_UNREADABLE',
            path: ledgerPath,
            message: `SQLite 账本存在活跃 WAL 但只读打开失败（${roErr instanceof Error ? roErr.message : String(roErr)}），拒绝按无未决行放行。`
          }
        }
      }
      db = new DatabaseSync(immUri, { readOnly: true })
    }
    const tableRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'actions'")
      .get() as { name?: string } | undefined
    if (!tableRow?.name) {
      return {
        ledgerPath,
        exists: true,
        hasActionsTable: false,
        unresolvedActions: [],
        ambiguousUnownedActions: [],
        inspectionError: null
      }
    }

    const colRows = db.prepare('PRAGMA table_info(actions)').all() as Array<{ name?: string }>
    const cols = new Set(colRows.map((c) => String(c.name ?? '').toLowerCase()))
    if (!cols.has('request_id') || !cols.has('status')) {
      return {
        ledgerPath,
        exists: true,
        hasActionsTable: true,
        unresolvedActions: [],
        ambiguousUnownedActions: [],
        inspectionError: null
      }
    }

    const selectCols = [
      'rowid AS _rowid',
      'request_id',
      cols.has('account') ? 'account' : 'NULL AS account',
      cols.has('budget') ? 'budget' : cols.has('action') ? 'action AS budget' : 'NULL AS budget',
      cols.has('uid') ? 'uid' : 'NULL AS uid',
      cols.has('job_number') ? 'job_number' : cols.has('job_id') ? 'job_id AS job_number' : 'NULL AS job_number',
      'status',
      cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
      cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at'
    ].join(', ')

    const rawRows = db
      .prepare(
        `SELECT ${selectCols} FROM actions WHERE lower(status) IN ('prepared','dispatching','submitted','pending','unknown','submitted_or_unknown')`
      )
      .all() as Array<{
      _rowid?: unknown
      request_id?: unknown
      account?: unknown
      budget?: unknown
      uid?: unknown
      job_number?: unknown
      status?: unknown
      created_at?: unknown
      updated_at?: unknown
    }>

    const mapped: InspectedSqliteUnresolvedAction[] = []
    for (const row of rawRows) {
      const requestId = sanitizeSafeToken(row.request_id)
      const status = sanitizeSafeToken(row.status)
      if (!requestId || !status || !SQLITE_UNRESOLVED_STATUS_SET.has(status.toLowerCase())) {
        continue
      }
      if (requestedId && requestId !== requestedId) continue
      const lowerStatus = status.toLowerCase()
      const budget = sanitizeSafeToken(row.budget)
      const account =
        typeof row.account === 'string' && row.account.trim()
          ? row.account.trim()
          : typeof row.account === 'number' && Number.isSafeInteger(row.account)
            ? String(row.account)
            : null
      const rowidNum =
        typeof row._rowid === 'number' && Number.isSafeInteger(row._rowid)
          ? row._rowid
          : typeof row._rowid === 'bigint'
            ? Number(row._rowid)
            : null
      const hasSubmission = lowerStatus !== 'prepared' && !isIdempotentReadStateOperation(budget)
      mapped.push({
        rowid: rowidNum,
        ledgerPath,
        requestId,
        account,
        budget,
        uid: sanitizeSafeToken(row.uid),
        jobNumber: sanitizeSafeToken(row.job_number),
        status,
        createdAt: sanitizeIsoTimestamp(row.created_at),
        updatedAt: sanitizeIsoTimestamp(row.updated_at),
        hasSubmission,
        provenPreSubmission: !hasSubmission && lowerStatus === 'prepared'
      })
    }

    // Strict multi-account ownership scoping (Fix ①):
    // NEVER treat `account IS NULL` (or empty) as belonging to the current account!
    // Unowned rows go exclusively into `ambiguousUnownedActions` so offline settlement blocks without
    // modifying ANY row (and NEVER touches foreign accounts!).
    const ambiguousUnownedActions = mapped.filter((r) => !r.account)
    const ownedCandidates = mapped.filter((r) => Boolean(r.account))
    let scoped = ownedCandidates
    if (resolvedExpected && ownedCandidates.length > 0) {
      const allowedAccounts = new Set<string>([resolvedExpected])
      if (resolvedAccountLabel) allowedAccounts.add(resolvedAccountLabel)
      scoped = ownedCandidates.filter((r) => Boolean(r.account && allowedAccounts.has(r.account)))
    }

    return {
      ledgerPath,
      exists: true,
      hasActionsTable: true,
      unresolvedActions: scoped,
      ambiguousUnownedActions,
      inspectionError: null
    }
  } catch (err) {
    return {
      ledgerPath,
      exists: true,
      hasActionsTable: false,
      unresolvedActions: [],
      ambiguousUnownedActions: [],
      inspectionError: {
        code: hasActiveWal ? 'SQLITE_WAL_UNREADABLE' : 'SQLITE_READ_ERROR',
        path: ledgerPath,
        message: `只读核查 SQLite actions 失败（${err instanceof Error ? err.message : String(err)}），保守阻断。`
      }
    }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error
    }
  }
}

function mapDispositionToSqliteActionStatus(disposition: ClearDeadLockResolvedDisposition): string {
  if (disposition === 'confirmed_sent') return 'confirmed'
  if (disposition === 'confirmed_not_sent') return 'failed'
  return 'abandoned_no_retry'
}

/**
 * Item #372 Layer 2: Atomically settles unresolved rows in `<platform>-ledger.sqlite`'s `actions`
 * table (`status IN ('prepared','dispatching','submitted','pending','unknown','submitted_or_unknown')`)
 * with mandatory `0600` backup inside `chmod 700` `backupDir` and post-update `PRAGMA integrity_check = ok`.
 */
export async function settlePlatformSqliteUnresolvedActionsOffline(params: {
  platform: PlatformId
  workspaceDir?: string | null
  expectedUserId?: string | null
  disposition: ClearDeadLockResolvedDisposition
  requestIds?: readonly string[] | null
  dispositionByRequestId?: ReadonlyMap<string, ClearDeadLockResolvedDisposition>
  backupDir?: string | null
  onlyPrepared?: boolean
  now?: () => number
}): Promise<{
  ledgerPath: string | null
  settledCount: number
  settledRequestIds: string[]
  backedUpFiles: string[]
  integrityOk: boolean
}> {
  const inspected = await inspectPlatformSqliteUnresolvedActions(
    params.platform,
    params.workspaceDir,
    { expectedUserId: params.expectedUserId }
  )
  if (inspected.inspectionError) {
    const err = new Error(inspected.inspectionError.message) as Error & { code?: string }
    err.code = inspected.inspectionError.code
    throw err
  }
  if (!inspected.ledgerPath || !inspected.hasActionsTable) {
    return {
      ledgerPath: inspected.ledgerPath,
      settledCount: 0,
      settledRequestIds: [],
      backedUpFiles: [],
      integrityOk: true
    }
  }

  const filterSet =
    params.requestIds && params.requestIds.length > 0
      ? new Set(params.requestIds.map((id) => id.trim()).filter(Boolean))
      : null
  const matchingUnowned = inspected.ambiguousUnownedActions.filter((row) => {
    if (filterSet && !filterSet.has(row.requestId)) return false
    if (params.onlyPrepared === true && row.status.toLowerCase() !== 'prepared') return false
    return true
  })
  if (matchingUnowned.length > 0) {
    const err = new Error(
      `SQLite actions 存在 ${matchingUnowned.length} 条归属账号为空（NULL）的未决记录（如 ${matchingUnowned[0]!.requestId}），严禁按 request_id 单独更新或视作本账号结案，已零写入阻断。`
    ) as Error & { code?: string }
    err.code = 'AMBIGUOUS_UNOWNED_SQLITE_ACTION'
    throw err
  }
  const targets = inspected.unresolvedActions.filter((row) => {
    if (filterSet && !filterSet.has(row.requestId)) return false
    if (params.onlyPrepared === true && row.status.toLowerCase() !== 'prepared') return false
    return true
  })

  if (targets.length === 0) {
    return {
      ledgerPath: inspected.ledgerPath,
      settledCount: 0,
      settledRequestIds: [],
      backedUpFiles: [],
      integrityOk: true
    }
  }

  // Mandatory 0600 backup copy BEFORE mutating SQLite
  const backedUpFiles: string[] = []
  if (params.backupDir) {
    await fs.mkdir(params.backupDir, { recursive: true, mode: 0o700 })
    await fs.chmod(params.backupDir, 0o700).catch(() => undefined)
    for (const suffix of ['', '-wal', '-shm'] as const) {
      const srcPath = `${inspected.ledgerPath}${suffix}`
      try {
        const st = await fs.lstat(srcPath)
        if (st.isSymbolicLink() || !st.isFile()) continue
        const destName = path.basename(srcPath)
        const destPath = path.join(params.backupDir, destName)
        const alreadyBackedUp = await fs
          .lstat(destPath)
          .then((s) => s.isFile())
          .catch(() => false)
        if (!alreadyBackedUp) {
          const buf = await fs.readFile(srcPath)
          await fs.writeFile(destPath, buf, { mode: 0o600 })
          await fs.chmod(destPath, 0o600).catch(() => undefined)
        }
        backedUpFiles.push(destName)
      } catch {
        // Optional sidecar (-wal/-shm) absent
      }
    }
  }

  const nowIso = new Date((params.now ?? Date.now)()).toISOString()
  const settledRequestIds: string[] = []
  let db: DatabaseSync | null = null
  let integrityOk = false
  try {
    db = new DatabaseSync(inspected.ledgerPath)
    db.exec('PRAGMA busy_timeout = 5000')
    const colRows = db.prepare('PRAGMA table_info(actions)').all() as Array<{ name?: string }>
    const cols = new Set(colRows.map((c) => String(c.name ?? '').toLowerCase()))
    const hasUpdatedAt = cols.has('updated_at')
    const hasAccountCol = cols.has('account')
    const hasBudgetCol = cols.has('budget')
    const hasUidCol = cols.has('uid')
    const hasJobNumCol = cols.has('job_number')
    if (!hasAccountCol) {
      const err = new Error(
        'SQLite actions 表缺少 account 归属列，严禁仅按 request_id 单独更新，已零写入阻断。'
      ) as Error & { code?: string }
      err.code = 'SQLITE_ACTIONS_ACCOUNT_SCOPE_MISSING'
      throw err
    }

    const statusFilterSql =
      params.onlyPrepared === true
        ? "lower(status) = 'prepared'"
        : "lower(status) IN ('prepared','dispatching','submitted','pending','unknown','submitted_or_unknown')"

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of targets) {
        if (!row.account || row.rowid === null) {
          const err = new Error(
            `SQLite actions 未决记录（${row.requestId}）缺少明确账号归属或行定位，已回滚拒绝更新。`
          ) as Error & { code?: string }
          err.code = 'AMBIGUOUS_UNOWNED_SQLITE_ACTION'
          throw err
        }
        const rowDisp = params.dispositionByRequestId?.get(row.requestId) ?? params.disposition
        const targetStatus = mapDispositionToSqliteActionStatus(rowDisp)
        const whereClauses: string[] = ['request_id = ?', 'account = ?', statusFilterSql]
        const whereParams: Array<string | number> = [row.requestId, row.account]
        if (hasBudgetCol && row.budget) {
          whereClauses.push('budget = ?')
          whereParams.push(row.budget)
        }
        if (hasUidCol && row.uid) {
          whereClauses.push('uid = ?')
          whereParams.push(row.uid)
        }
        if (hasJobNumCol && row.jobNumber) {
          whereClauses.push('job_number = ?')
          whereParams.push(row.jobNumber)
        }
        const matchedRows = db
          .prepare(`SELECT rowid AS _rowid FROM actions WHERE ${whereClauses.join(' AND ')}`)
          .all(...whereParams) as Array<{ _rowid?: number | bigint }>
        if (
          matchedRows.length !== 1 ||
          Number(matchedRows[0]?._rowid) !== row.rowid
        ) {
          const err = new Error(
            `SQLite actions 事务内行核对失败（requestId=${row.requestId}，account=${row.account}，命中 ${matchedRows.length} 行），存在歧义或并发变动，已整事务回滚。`
          ) as Error & { code?: string }
          err.code = 'SQLITE_ACTIONS_AMBIGUOUS_MATCH'
          throw err
        }
        const updateSql = hasUpdatedAt
          ? `UPDATE actions SET status = ?, updated_at = ? WHERE rowid = ? AND ${whereClauses.join(' AND ')}`
          : `UPDATE actions SET status = ? WHERE rowid = ? AND ${whereClauses.join(' AND ')}`
        const updateParams: Array<string | number> = hasUpdatedAt
          ? [targetStatus, nowIso, row.rowid, ...whereParams]
          : [targetStatus, row.rowid, ...whereParams]
        const changeRes = db.prepare(updateSql).run(...updateParams)
        if (Number(changeRes?.changes ?? 0) !== 1) {
          const err = new Error(
            `SQLite actions 事务更新影响行数异常（requestId=${row.requestId}，changes=${String(changeRes?.changes ?? 0)}），已整事务回滚。`
          ) as Error & { code?: string }
          err.code = 'SQLITE_ACTIONS_ROW_COUNT_MISMATCH'
          throw err
        }
        settledRequestIds.push(row.requestId)
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure
      }
      throw err
    }

    const integrityRows = db.prepare('PRAGMA integrity_check').all() as Array<{
      integrity_check?: string
    }>
    integrityOk =
      integrityRows.length === 1 &&
      String(integrityRows[0]?.integrity_check ?? '').trim().toLowerCase() === 'ok'
    if (!integrityOk) {
      const err = new Error(
        `SQLite PRAGMA integrity_check failed for ${path.basename(inspected.ledgerPath)}`
      ) as Error & { code?: string }
      err.code = 'SQLITE_INTEGRITY_CHECK_FAILED'
      throw err
    }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error
    }
  }

  return {
    ledgerPath: inspected.ledgerPath,
    settledCount: settledRequestIds.length,
    settledRequestIds,
    backedUpFiles,
    integrityOk
  }
}

async function isLockLiveOnDiskNow(
  lockPath: string,
  checkPidAlive: (pid: number) => boolean
): Promise<boolean> {
  try {
    const stat = await fs.lstat(lockPath)
    if (stat.isSymbolicLink()) return true
    let raw = ''
    if (stat.isDirectory()) {
      for (const metaName of ['owner.json', 'lock.json', 'pid']) {
        const metaPath = path.join(lockPath, metaName)
        try {
          const mStat = await fs.lstat(metaPath)
          if (mStat.isSymbolicLink() || !mStat.isFile()) continue
          raw = await fs.readFile(metaPath, 'utf8')
          if (raw.trim()) break
        } catch {
          // Try next metadata file
        }
      }
    } else if (stat.isFile()) {
      raw = await fs.readFile(lockPath, 'utf8')
    }
    const parsed = parseLockContent(raw)
    return parsed.pid !== null && checkPidAlive(parsed.pid)
  } catch {
    return false
  }
}

async function settleBossPreSubmissionReceiptOffline(
  lockDir: string,
  requestId: string,
  operation: string | null,
  metadata: { reason: string; archivedBy: string; now?: () => number }
): Promise<boolean> {
  try {
    const receiptPath = path.join(lockDir, `${requestId}.receipt.json`)
    const existing = await readReceiptFileStatus(receiptPath)
    if (existing.present) return false
    const subInfo = await inspectSubmissionFile(path.join(lockDir, `${requestId}.submission.json`))
    if (subInfo.present) return false
    const nowIso = new Date((metadata.now ?? Date.now)()).toISOString()
    await atomicWritePrivateJson(receiptPath, {
      ok: false,
      outcome: 'failure',
      requestId,
      operation: operation ?? 'write',
      effectConfirmed: false,
      businessOk: false,
      platformAccepted: false,
      definitiveNoEffect: true,
      reconciled: true,
      reconciledOutcome: 'confirmed_not_sent',
      reconciledAt: nowIso,
      reconcileReason: metadata.reason,
      noRetryConfirmed: true,
      archivedBy: metadata.archivedBy,
      finishedAt: nowIso
    })
    return true
  } catch {
    return false
  }
}

export const ZHILIAN_COMMUNICATION_SCENES = Object.freeze([
  'talent',
  'chat',
  'registrationShareReward',
  'freeTalentWhite',
  'freelyChat',
  'aiProxyChat',
  'searchChat'
] as const)

const ZHILIAN_COMMUNICATION_SCENE_SET: ReadonlySet<string> = new Set(ZHILIAN_COMMUNICATION_SCENES)

export const ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE = 'communication-budget-reconciliation' as const
export const ZHILIAN_FREE_GREET_FALSE_ALARM_CODE =
  'COMMUNICATION_CONSUMPTION_REQUIRES_REVIEW' as const
export const ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE =
  'SEARCH_CARD_CONSUMPTION_REQUIRES_REVIEW' as const
export const ZHILIAN_FREE_GREET_FALSE_ALARM_CODES: ReadonlySet<string> = new Set([
  ZHILIAN_FREE_GREET_FALSE_ALARM_CODE,
  ZHILIAN_SEARCH_CARD_FALSE_ALARM_CODE
])

const SAFE_ZHILIAN_REQUEST_ID_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_STOP_OR_INTENT_JSON_BYTES = 512 * 1024
const MAX_RECEIPT_JSON_BYTES = 4 * 1024 * 1024

export interface AutoHealZhilianFreeGreetStopResult {
  healed: boolean
  archivedPath: string | null
  stopFilePath: string
  requestId: string | null
  accountId: string | null
  reason: string
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

async function readBoundedNonSymlinkJsonObject(
  filePath: string,
  maxBytes: number
): Promise<Record<string, unknown> | null> {
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return null
    }
    const raw = await fs.readFile(filePath, 'utf8')
    return asPlainObject(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

async function resolveSafeContainedReceiptFile(
  candidatePath: string,
  allowedRoots: ReadonlyArray<{ raw: string; real: string }>,
  maxBytes: number
): Promise<string | null> {
  if (!candidatePath || candidatePath.includes('\0')) return null
  const resolvedCandidate = path.resolve(candidatePath)
  for (const root of allowedRoots) {
    let rel: string | null = null
    for (const base of [root.real, root.raw]) {
      const r = path.relative(base, resolvedCandidate)
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) {
        rel = r
        break
      }
    }
    if (!rel) continue

    const segments = rel.split(path.sep).filter(Boolean)
    if (segments.length === 0) continue

    let cursor = root.real
    let invalid = false
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!
      if (seg === '.' || seg === '..') {
        invalid = true
        break
      }
      cursor = path.join(cursor, seg)
      let segStat: fsSync.Stats
      try {
        segStat = await fs.lstat(cursor)
      } catch {
        invalid = true
        break
      }
      if (segStat.isSymbolicLink()) {
        invalid = true
        break
      }
      const isLeaf = i === segments.length - 1
      if (isLeaf) {
        if (!segStat.isFile() || segStat.size <= 0 || segStat.size > maxBytes) {
          invalid = true
          break
        }
      } else if (!segStat.isDirectory()) {
        invalid = true
        break
      }
    }
    if (invalid) continue

    try {
      const finalReal = await fs.realpath(cursor)
      const finalRel = path.relative(root.real, finalReal)
      if (finalRel && !finalRel.startsWith('..') && !path.isAbsolute(finalRel)) {
        return finalReal
      }
    } catch {
      return null
    }
  }
  return null
}

function buildZhilianCommunicationSceneMap(
  rawQuota: unknown
): Map<string, { total: number; used: number; unused: number }> | null {
  if (!Array.isArray(rawQuota)) return null
  const map = new Map<string, { total: number; used: number; unused: number }>()
  for (const rawItem of rawQuota) {
    const item = asPlainObject(rawItem)
    if (!item || typeof item.scene !== 'string') continue
    if (!ZHILIAN_COMMUNICATION_SCENE_SET.has(item.scene)) continue
    // Reject duplicate entries for the same communication scene
    if (map.has(item.scene)) return null
    const { total, used, unused } = item
    if (
      typeof total !== 'number' ||
      typeof used !== 'number' ||
      typeof unused !== 'number' ||
      !Number.isFinite(total) ||
      !Number.isFinite(used) ||
      !Number.isFinite(unused) ||
      total < 0 ||
      used < 0 ||
      unused < 0 ||
      total - used !== unused
    ) {
      return null
    }
    map.set(item.scene, { total, used, unused })
  }
  return map.size === ZHILIAN_COMMUNICATION_SCENES.length ? map : null
}

function extractZhilianCoinBalance(rawAssets: unknown): number | null {
  const assets = asPlainObject(rawAssets)
  const response = asPlainObject(assets?.response)
  const data = asPlainObject(response?.data)
  if (!Array.isArray(data?.list)) return null

  const balances: number[] = []
  for (const rawGroup of data.list) {
    const group = asPlainObject(rawGroup)
    if (!group || !Array.isArray(group.list)) continue
    for (const rawItem of group.list) {
      const item = asPlainObject(rawItem)
      if (!item || item.assetName !== '智联币') continue
      if (
        typeof item.balance !== 'number' ||
        !Number.isFinite(item.balance) ||
        item.balance < 0
      ) {
        return null
      }
      balances.push(item.balance)
    }
  }
  if (balances.length === 0) return null
  const first = balances[0]!
  if (balances.some((b) => b !== first)) return null
  return first
}

/**
 * Item #397 Track 2 — Layer-1 Zero-Side-Effect Silent Auto-Heal for Proven Zhilian Official
 * Free-Greet False-Alarm `platform-stop.json` (`source: "communication-budget-reconciliation"`,
 * `code: "COMMUNICATION_CONSUMPTION_REQUIRES_REVIEW"` or `"SEARCH_CARD_CONSUMPTION_REQUIRES_REVIEW"`).
 *
 * Strictly 0 network calls, purely local disk proof verification. Fail-closed on ANY missing,
 * malformed, symlink, path-traversal, non-free, coin-drop, quota-delta, or mismatched artifact.
 * NEVER touches real risk/captcha/401/session-invalid stops or Liepin/51job `state.hold`.
 */
export async function autoHealZhilianFreeGreetFalseAlarmStop(
  slotDir: string,
  options: {
    platform: PlatformId
    workspaceDir?: string | null
    expectedUserId?: string | null
    allowedReceiptRoots?: ReadonlyArray<string | null | undefined>
    now?: () => number
  }
): Promise<AutoHealZhilianFreeGreetStopResult> {
  const resolvedSlotDir = path.resolve(expandHomeDirLocal(slotDir))
  const stopFilePath = path.join(resolvedSlotDir, 'platform-stop.json')
  const fail = (
    reason: string,
    requestId: string | null = null,
    accountId: string | null = null
  ): AutoHealZhilianFreeGreetStopResult => ({
    healed: false,
    archivedPath: null,
    stopFilePath,
    requestId,
    accountId,
    reason
  })

  if (options.platform !== 'zhilian') {
    return fail('NON_ZHILIAN_PLATFORM')
  }

  let slotDirStat: fsSync.Stats
  let realSlotDir: string
  try {
    slotDirStat = await fs.lstat(resolvedSlotDir)
    if (slotDirStat.isSymbolicLink() || !slotDirStat.isDirectory()) {
      return fail('SLOT_DIR_INVALID_OR_SYMLINK')
    }
    realSlotDir = await fs.realpath(resolvedSlotDir)
  } catch {
    return fail('SLOT_DIR_ABSENT')
  }

  // 1) Inspect platform-stop.json (must be regular file, not symlink, exact false-alarm signature)
  let stopStat: fsSync.Stats
  try {
    stopStat = await fs.lstat(stopFilePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return fail('STOP_FILE_ABSENT')
    }
    return fail('STOP_FILE_UNREADABLE')
  }
  if (
    stopStat.isSymbolicLink() ||
    !stopStat.isFile() ||
    stopStat.size <= 0 ||
    stopStat.size > MAX_STOP_OR_INTENT_JSON_BYTES
  ) {
    return fail('STOP_FILE_INVALID_OR_SYMLINK')
  }

  const stopObj = await readBoundedNonSymlinkJsonObject(stopFilePath, MAX_STOP_OR_INTENT_JSON_BYTES)
  if (!stopObj) {
    return fail('STOP_FILE_MALFORMED')
  }

  const stopCode = typeof stopObj.code === 'string' ? stopObj.code : ''
  if (
    stopObj.source !== ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE ||
    !ZHILIAN_FREE_GREET_FALSE_ALARM_CODES.has(stopCode)
  ) {
    return fail('STOP_SIGNATURE_MISMATCH')
  }

  const stopRequestId = typeof stopObj.requestId === 'string' ? stopObj.requestId : ''
  if (
    !stopRequestId ||
    stopRequestId.includes('..') ||
    !SAFE_ZHILIAN_REQUEST_ID_SEGMENT_RE.test(stopRequestId)
  ) {
    return fail('STOP_REQUEST_ID_INVALID')
  }

  const stopAccountId = normalizeExpectedUserId(stopObj.accountId)
  if (!stopAccountId) {
    return fail('STOP_ACCOUNT_ID_INVALID', stopRequestId)
  }

  // 2) Inspect local intent file <opDir>/requests/<requestId>.json (regular file, not symlink)
  const requestsDir = path.join(realSlotDir, 'requests')
  try {
    const reqDirStat = await fs.lstat(requestsDir)
    if (reqDirStat.isSymbolicLink() || !reqDirStat.isDirectory()) {
      return fail('REQUESTS_DIR_INVALID_OR_SYMLINK', stopRequestId, stopAccountId)
    }
  } catch {
    return fail('REQUESTS_DIR_ABSENT', stopRequestId, stopAccountId)
  }

  const intentPath = path.join(requestsDir, `${stopRequestId}.json`)
  if (path.dirname(path.resolve(intentPath)) !== path.resolve(requestsDir)) {
    return fail('INTENT_PATH_TRAVERSAL_REJECTED', stopRequestId, stopAccountId)
  }
  const intentObj = await readBoundedNonSymlinkJsonObject(intentPath, MAX_STOP_OR_INTENT_JSON_BYTES)
  if (!intentObj) {
    return fail('INTENT_MISSING_OR_INVALID', stopRequestId, stopAccountId)
  }

  if (intentObj.status !== 'confirmed' || intentObj.action !== 'greet') {
    return fail('INTENT_STATUS_OR_ACTION_MISMATCH', stopRequestId, stopAccountId)
  }
  const intentAccountId = normalizeExpectedUserId(intentObj.accountId)
  if (!intentAccountId || intentAccountId !== stopAccountId) {
    return fail('INTENT_ACCOUNT_ID_MISMATCH', stopRequestId, stopAccountId)
  }
  if (intentObj.requestId !== undefined && intentObj.requestId !== stopRequestId) {
    return fail('INTENT_REQUEST_ID_MISMATCH', stopRequestId, stopAccountId)
  }
  const rawResultPath = typeof intentObj.result === 'string' ? intentObj.result.trim() : ''
  if (!rawResultPath || rawResultPath.includes('\0')) {
    return fail('INTENT_RESULT_PATH_MISSING', stopRequestId, stopAccountId)
  }

  // 3) Validate receipt file stays under host workspace / safe local state root (no symlinks)
  const allowedRoots: Array<{ raw: string; real: string }> = [
    { raw: resolvedSlotDir, real: realSlotDir }
  ]
  const seenRealRoots = new Set<string>([realSlotDir])
  const candidateRoots = [options.workspaceDir, ...(options.allowedReceiptRoots ?? [])]
  for (const rawRoot of candidateRoots) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue
    const resolvedRoot = path.resolve(expandHomeDirLocal(rawRoot.trim()))
    try {
      const st = await fs.lstat(resolvedRoot)
      if (st.isSymbolicLink() || !st.isDirectory()) continue
      const realRoot = await fs.realpath(resolvedRoot)
      if (seenRealRoots.has(realRoot)) continue
      seenRealRoots.add(realRoot)
      allowedRoots.push({ raw: resolvedRoot, real: realRoot })
    } catch {
      // Ignore absent optional roots
    }
  }

  const expandedResultPath = expandHomeDirLocal(rawResultPath)
  const candidateReceiptPath = path.isAbsolute(expandedResultPath)
    ? path.resolve(expandedResultPath)
    : path.resolve(
        options.workspaceDir?.trim()
          ? path.resolve(expandHomeDirLocal(options.workspaceDir.trim()))
          : resolvedSlotDir,
        expandedResultPath
      )

  const safeReceiptPath = await resolveSafeContainedReceiptFile(
    candidateReceiptPath,
    allowedRoots,
    MAX_RECEIPT_JSON_BYTES
  )
  if (!safeReceiptPath) {
    return fail('RECEIPT_OUTSIDE_ALLOWED_ROOT_OR_SYMLINK', stopRequestId, stopAccountId)
  }

  const receiptObj = await readBoundedNonSymlinkJsonObject(safeReceiptPath, MAX_RECEIPT_JSON_BYTES)
  if (!receiptObj) {
    return fail('RECEIPT_MALFORMED_OR_UNREADABLE', stopRequestId, stopAccountId)
  }

  // Proof (a): action, effectConfirmed, outcome, requestId
  if (
    receiptObj.action !== 'greet' ||
    receiptObj.effectConfirmed !== true ||
    receiptObj.outcome !== 'confirmed' ||
    receiptObj.requestId !== stopRequestId
  ) {
    return fail('RECEIPT_PROOF_A_FAILED', stopRequestId, stopAccountId)
  }
  if (receiptObj.accountId !== undefined) {
    const receiptAccountId = normalizeExpectedUserId(receiptObj.accountId)
    if (!receiptAccountId || receiptAccountId !== stopAccountId) {
      return fail('RECEIPT_ACCOUNT_ID_MISMATCH', stopRequestId, stopAccountId)
    }
  }

  // Proof (b): zero cash purchase & zero checkout fallback
  if (
    receiptObj.cashPurchaseExecuted !== false ||
    receiptObj.checkoutFallbackExecuted !== false
  ) {
    return fail('RECEIPT_PROOF_B_FAILED', stopRequestId, stopAccountId)
  }

  // Proof (c): HTTP/business code 200 and official paymentInfo.free === true
  const writeResponse = asPlainObject(receiptObj.writeResponse)
  const innerResponse = asPlainObject(writeResponse?.response)
  const innerData = asPlainObject(innerResponse?.data)
  const paymentInfo = asPlainObject(innerData?.paymentInfo)
  if (innerResponse?.code !== 200 || paymentInfo?.free !== true) {
    return fail('RECEIPT_PROOF_C_FAILED', stopRequestId, stopAccountId)
  }

  // Proof (d): all 7 communication scenes present in before & after, finite, total-used===unused, spent===0
  const beforeScenes = buildZhilianCommunicationSceneMap(receiptObj.quotaBefore)
  const afterScenes = buildZhilianCommunicationSceneMap(receiptObj.quotaAfter)
  if (!beforeScenes || !afterScenes) {
    return fail('RECEIPT_PROOF_D_SCENES_INCOMPLETE', stopRequestId, stopAccountId)
  }
  for (const scene of ZHILIAN_COMMUNICATION_SCENES) {
    const before = beforeScenes.get(scene)!
    const after = afterScenes.get(scene)!
    if (
      after.total !== before.total ||
      after.used !== before.used ||
      after.unused !== before.unused
    ) {
      return fail('RECEIPT_PROOF_D_QUOTA_CHANGED', stopRequestId, stopAccountId)
    }
  }

  // Proof (e): 智联币 balance exists in both assetsBefore and assetsAfter, finite, strictly unchanged (0 coin spent)
  const coinBefore = extractZhilianCoinBalance(receiptObj.assetsBefore)
  const coinAfter = extractZhilianCoinBalance(receiptObj.assetsAfter)
  if (coinBefore === null || coinAfter === null || coinBefore !== coinAfter) {
    return fail('RECEIPT_PROOF_E_COIN_MISMATCH', stopRequestId, stopAccountId)
  }

  // Proof (f): receipt budgetStop strictly matches stop.code
  // (`COMMUNICATION_CONSUMPTION_REQUIRES_REVIEW` or `SEARCH_CARD_CONSUMPTION_REQUIRES_REVIEW`)
  if (receiptObj.budgetStop !== stopCode) {
    return fail('RECEIPT_PROOF_F_FAILED', stopRequestId, stopAccountId)
  }

  // TOCTOU re-verify platform-stop.json right before archiving & unlinking
  const recheckedStop = await readBoundedNonSymlinkJsonObject(
    stopFilePath,
    MAX_STOP_OR_INTENT_JSON_BYTES
  )
  if (
    !recheckedStop ||
    recheckedStop.source !== ZHILIAN_FREE_GREET_FALSE_ALARM_SOURCE ||
    recheckedStop.code !== stopCode ||
    recheckedStop.requestId !== stopRequestId ||
    normalizeExpectedUserId(recheckedStop.accountId) !== stopAccountId
  ) {
    return fail('STOP_FILE_CHANGED_CONCURRENTLY', stopRequestId, stopAccountId)
  }

  // Archive atomically to <opDir>/resolved-stops/platform-stop-<stamp>-auto-heal-free-greet.json (0600)
  const archiveDir = path.join(realSlotDir, 'resolved-stops')
  try {
    const existingArchiveStat = await fs.lstat(archiveDir)
    if (existingArchiveStat.isSymbolicLink() || !existingArchiveStat.isDirectory()) {
      return fail('ARCHIVE_DIR_INVALID_OR_SYMLINK', stopRequestId, stopAccountId)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      return fail('ARCHIVE_DIR_UNREADABLE', stopRequestId, stopAccountId)
    }
    await fs.mkdir(archiveDir, { recursive: true, mode: 0o700 })
  }
  await fs.chmod(archiveDir, 0o700).catch(() => undefined)

  const nowIso = new Date((options.now ?? Date.now)()).toISOString()
  const stamp = nowIso.replace(/[:.]/g, '-')
  const archivedPath = path.join(archiveDir, `platform-stop-${stamp}-auto-heal-free-greet.json`)

  await atomicWritePrivateJson(archivedPath, {
    ...recheckedStop,
    archivedAt: nowIso,
    archivedBy: 'auto-heal-free-greet',
    archiveReason:
      'Layer-1 silent auto-heal: verified Zhilian official free greet (paymentInfo.free=true, quota delta=0, coin delta=0) against local intent and receipt',
    autoHealProof: {
      stopCode,
      requestId: stopRequestId,
      accountId: stopAccountId,
      receiptFileName: path.basename(safeReceiptPath),
      coinBefore,
      coinAfter,
      totalCommunicationSpent: 0,
      paymentFree: true
    }
  })
  await fs.chmod(archivedPath, 0o600).catch(() => undefined)

  try {
    await fs.unlink(stopFilePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      await fs.unlink(archivedPath).catch(() => undefined)
      return fail('STOP_FILE_ALREADY_REMOVED', stopRequestId, stopAccountId)
    }
    throw err
  }

  return {
    healed: true,
    archivedPath,
    stopFilePath,
    requestId: stopRequestId,
    accountId: stopAccountId,
    reason: 'AUTO_HEALED_ZHILIAN_FREE_GREET_FALSE_ALARM'
  }
}

export interface AutoHealSlotLocksResult {
  healedCount: number
  healedLocks: Array<{
    lockPath: string
    displayPath: string
    lockKind: InspectedLockKind
    requestId: string | null
    operation: string | null
    reason: string
    archivedPath: string | null
  }>
  settledIntents: string[]
  skippedDueToRiskHold: boolean
  healedFalseAlarmStop?: AutoHealZhilianFreeGreetStopResult | null
  inspection: SlotLockInspectionResult
}

/**
 * Item #372 Layer 1: 0-second silent self-heal for proven zero-side-effect junk locks:
 * - `reconcile.lock` (`reconcile_mutex`) with dead PID, 0-byte, or aged unreadable (NEVER live PID!)
 * - Dead-PID `pacing_mutex` / uncorroborated dead `session_mutex`
 * - Dead-PID idempotent `mark-read` locks
 * - Dead-PID proven pre-submission locks (`provenPreSubmission === true && hasSubmission === false && !receiptPresent`)
 *   with 0 corroborating submitted write intents
 *
 * HARD REDLINES — NEVER touches:
 * (a) any live-PID lock (`pidAlive === true`, re-verified with TOCTOU guard right before unlink),
 * (b) any real interrupted write where `hasSubmission === true` or `!provenPreSubmission` / `unreadable`,
 * (c) any slot with an active platform risk/captcha hold (`platform-stop.json` or `state.hold`).
 */
export async function autoHealZeroSideEffectSlotLocks(
  slotDir: string,
  options: {
    platform: PlatformId
    expectedUserId?: string | null
    workspaceDir?: string | null
    now?: () => number
    isPidAlive?: (pid: number) => boolean
    staleLockThresholdMs?: number
    archivedBy?: string
    /** When true, only heals read-only/non-write junk locks (`reconcile_mutex`, `pacing_mutex`, uncorroborated dead `session_mutex`, dead `mark-read`) and preserves `provenPreSubmission` write locks. */
    nonWriteJunkOnly?: boolean
    /** When true, only heals stale/0-byte read-only `reconcile.lock` (`reconcile_mutex`) without touching write/session locks. */
    reconcileMutexOnly?: boolean
  }
): Promise<AutoHealSlotLocksResult> {
  const checkPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const archivedBy = options.archivedBy?.trim() || 'dsh-layer1-silent-self-heal'

  const inspection = await inspectSlotLocksAndIntents(slotDir, {
    platform: options.platform,
    expectedUserId: options.expectedUserId,
    workspaceDir: options.workspaceDir,
    now: options.now,
    isPidAlive: checkPidAlive,
    staleLockThresholdMs: options.staleLockThresholdMs
  })

  // Item #397 Layer 1: Strictly proof-gated silent auto-heal for proven Zhilian official free-greet
  // false-alarm `platform-stop.json` BEFORE checking risk holds (0 network calls, fail-closed).
  const falseAlarmStopHeal =
    options.platform === 'zhilian'
      ? await autoHealZhilianFreeGreetFalseAlarmStop(slotDir, {
          platform: options.platform,
          workspaceDir: options.workspaceDir,
          expectedUserId: options.expectedUserId,
          now: options.now
        }).catch(() => null)
      : null
  const healedFalseAlarmStop = falseAlarmStopHeal?.healed ? falseAlarmStopHeal : null

  // Hard Redline (c): NEVER auto-heal anything when a platform risk/captcha hold is active
  const riskHold = await inspectSlotRiskHold(slotDir, {
    platform: options.platform,
    expectedUserId: options.expectedUserId,
    workspaceDir: options.workspaceDir
  }).catch(() => ({ hasActiveRiskHold: false }))
  if (riskHold.hasActiveRiskHold) {
    return {
      healedCount: 0,
      healedLocks: [],
      settledIntents: [],
      skippedDueToRiskHold: true,
      healedFalseAlarmStop,
      inspection
    }
  }

  const submittedOrUnknownIntents = inspection.unresolvedIntents.filter(
    (i) => i.hasSubmission || i.receiptPresent || i.unreadable || !i.provenPreSubmission
  )

  const healedLocks: AutoHealSlotLocksResult['healedLocks'] = []
  const settledIntents: string[] = []

  for (const lock of inspection.locks) {
    // Hard Redline (a): NEVER touch any live-PID lock
    if (lock.pidAlive === true) continue

    let healReason: string | null = null
    let isPreSubmissionWrite = false
    let isDeadMarkRead = false

    if (lock.lockKind === 'reconcile_mutex' && lock.suppressedSelfHealing) {
      healReason =
        'Layer-1 silent self-heal: 0-byte or dead-PID read-only reconcile.lock (no live reconcile PID)'
    } else if (options.reconcileMutexOnly) {
      continue
    } else if (
      (lock.lockKind === 'pacing_mutex' && lock.pidAlive === false) ||
      (lock.lockKind === 'session_mutex' &&
        lock.suppressedSelfHealing &&
        lock.pidAlive === false &&
        !lock.unreadable)
    ) {
      healReason =
        'Layer-1 silent self-heal: dead-PID non-blocking pacing/session mutex with 0 corroborating write intents'
    } else if (
      lock.pidAlive === false &&
      !lock.unreadable &&
      lock.hasSubmission === false &&
      lock.phase !== 'write' &&
      !lock.requiresManualReview &&
      isIdempotentReadStateOperation(lock.operation)
    ) {
      healReason = 'Layer-1 silent self-heal: dead-PID idempotent mark-read lock (0 side effects)'
      isDeadMarkRead = true
    } else if (
      !options.nonWriteJunkOnly &&
      lock.pidAlive === false &&
      !lock.unreadable &&
      lock.intentPresent === true &&
      lock.provenPreSubmission === true &&
      lock.hasSubmission === false &&
      !lock.receiptPresent &&
      submittedOrUnknownIntents.length === 0
    ) {
      const matchingIntent = lock.requestId
        ? inspection.allUnresolvedIntents.find((i) => i.requestId === lock.requestId) ?? null
        : null
      if (
        !matchingIntent ||
        (matchingIntent.provenPreSubmission &&
          !matchingIntent.hasSubmission &&
          !matchingIntent.receiptPresent &&
          !matchingIntent.unreadable)
      ) {
        healReason =
          'Layer-1 silent self-heal: dead-PID proven pre-submission lock (hasSubmission=false, !receiptPresent, 0 submitted intents)'
        isPreSubmissionWrite = true
      }
    }

    if (!healReason) continue

    // TOCTOU re-check right before archiving/unlinking
    if (await isLockLiveOnDiskNow(lock.lockPath, checkPidAlive)) continue

    const archivedPath = await archiveLockFileToResolved(lock.lockPath, {
      requestId: lock.requestId,
      operation: lock.operation,
      pid: lock.pid,
      pidAlive: lock.pidAlive,
      hasSubmission: false,
      reason: healReason,
      archivedBy
    })
    if (!archivedPath) continue

    healedLocks.push({
      lockPath: lock.lockPath,
      displayPath: lock.displayPath,
      lockKind: lock.lockKind,
      requestId: lock.requestId,
      operation: lock.operation,
      reason: healReason,
      archivedPath
    })

    if ((isPreSubmissionWrite || isDeadMarkRead) && lock.requestId) {
      const matchingIntent =
        inspection.allUnresolvedIntents.find((i) => i.requestId === lock.requestId) ?? null
      if (isPreSubmissionWrite) {
        if (options.platform === 'boss') {
          const wroteReceipt = await settleBossPreSubmissionReceiptOffline(
            lock.lockDir,
            lock.requestId,
            lock.operation,
            { reason: healReason, archivedBy, now: options.now }
          )
          if (wroteReceipt) settledIntents.push(lock.requestId)
        } else if (matchingIntent) {
          const settled = await settlePreSubmissionIntentOfflineOnDisk(
            options.platform,
            matchingIntent,
            { reason: healReason, archivedBy, now: options.now }
          )
          if (settled) settledIntents.push(lock.requestId)
        }
        // Keep SQLite `actions` synchronized ONLY for proven `prepared` rows if present
        if (options.workspaceDir && (options.platform === 'liepin' || options.platform === '51job')) {
          const stamp = new Date((options.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-')
          await settlePlatformSqliteUnresolvedActionsOffline({
            platform: options.platform,
            workspaceDir: options.workspaceDir,
            expectedUserId: options.expectedUserId,
            disposition: 'confirmed_not_sent',
            requestIds: [lock.requestId],
            onlyPrepared: true,
            backupDir: path.join(slotDir, 'resolved', `self-heal-sqlite-${stamp}-${randomUUID().slice(0, 6)}`),
            now: options.now
          }).catch(() => undefined)
        }
      } else if (isDeadMarkRead && matchingIntent && options.platform !== 'boss') {
        // Also settle dead mark-read intent if it is marked prepared/definitiveNoEffect
        if (matchingIntent.provenPreSubmission) {
          const settled = await settlePreSubmissionIntentOfflineOnDisk(
            options.platform,
            matchingIntent,
            { reason: healReason, archivedBy, now: options.now }
          )
          if (settled) settledIntents.push(lock.requestId)
        }
      }
    }
  }

  if (healedLocks.length === 0) {
    return {
      healedCount: 0,
      healedLocks: [],
      settledIntents: [],
      skippedDueToRiskHold: false,
      healedFalseAlarmStop,
      inspection
    }
  }

  const refreshedInspection = await inspectSlotLocksAndIntents(slotDir, {
    platform: options.platform,
    expectedUserId: options.expectedUserId,
    workspaceDir: options.workspaceDir,
    now: options.now,
    isPidAlive: checkPidAlive,
    staleLockThresholdMs: options.staleLockThresholdMs
  })

  return {
    healedCount: healedLocks.length,
    healedLocks,
    settledIntents,
    skippedDueToRiskHold: false,
    healedFalseAlarmStop,
    inspection: refreshedInspection
  }
}

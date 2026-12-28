import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { OfflineJobArchiveState, PlatformId } from '../../shared/types.js'
import {
  UNAVAILABLE_DEDUP_WINDOW_MS,
  evaluateGhostAttachmentSettlement
} from './inbox-stale-settler.js'

export type { OfflineJobArchiveState }

export type InboxAttachmentEvidence = 'card' | 'accept' | 'history' | 'text_hint'

export type InboxAttachmentState =
  | 'none'
  | 'pending_accept'
  | 'pending_download'
  | 'downloaded_verified'
  | 'stale_unrecoverable'

export type InboxReplyTriageState =
  | 'none'
  | 'needs_download'
  | 'needs_reply'
  | 'needs_hr_decision'
  | 'handled'
  | 'declined'
  | 'stale_archived'

export interface InboxThreadReconcileRecord {
  platform: PlatformId
  accountId: string
  uid: string
  candidateRef?: string | null
  sessionId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  origin?: 'recruiterInitiated' | 'candidateInitiated' | 'unknown'
  lastSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  lastSeenMsgTimeMs: number | null
  lastSeenMsgId: string | null
  lastHandledMsgTimeMs: number | null
  lastHandledMsgId: string | null
  attachmentState: InboxAttachmentState
  attachmentEvidence?: InboxAttachmentEvidence | null
  verifiedAttachmentSha256?: string | null
  replyTriageState: InboxReplyTriageState
  lastCheckedAtMs: number
  lastCheckedMsgTimeMs?: number | null
  historyVerifiedNoAttachmentMsgTimeMs?: number | null
  historyVerifiedNoAttachmentMsgId?: string | null
  historyVerifiedNoAttachmentMsgIds?: string[]
  /** Item #558 P1-3: Unabridged message fingerprint + type + verification metadata persisted across restarts. */
  lastMessageFingerprint?: string | null
  lastMessageType?: number | null
  verifiedNoAttachmentFingerprint?: string | null
  attachmentVerificationRequired?: boolean
  lastVerifiedFingerprint?: string | null
  downloadedAttachmentIds?: string[]
  downloadedAttachmentFingerprints?: string[]
  /** Item #720 P1-3: Current unarchived pending attachment version tracking so older A never clears newer B. */
  pendingAttachmentIds?: string[]
  pendingAttachmentMsgTimeMs?: number | null
  pendingAttachmentMsgId?: string | null
  pendingAttachmentFingerprint?: string | null
  ownPlatformAccountId?: string | null
  /** Step 2: Consecutive cross-round unrecoverable history/accept failures for ghost settlement. */
  historyUnavailableCount?: number
  lastHistoryUnavailableAtMs?: number | null
  lastHistoryUnavailableCode?: string | null
  staleUnrecoverableReason?: string | null
  /** Step 2: Watermark when historical unanswered thread was silently settled (`stale_archived`). */
  staleArchivedAtMs?: number | null
  staleArchiveWatermarkMs?: number | null
  recordVersion?: number
  updatedAtMs: number
}

export interface OfflineJobArchiveRecord {
  platform: PlatformId
  accountId: string
  jobId: string
  jobTitle?: string | null
  archiveState: OfflineJobArchiveState
  updatedAtMs: number
  confirmedByUser?: boolean
  reason?: string | null
}

export interface InboxSlotMetaRecord {
  platform: PlatformId
  accountId: string
  lastReconcileAtMs: number | null
  lastAllTabSweepAtMs: number | null
}

export interface InboxAliasRecord {
  uid: string
  updatedAtMs: number
}

export interface InboxReconcileStateFile {
  schemaVersion: 1
  updatedAt: string
  slots: Record<string, InboxSlotMetaRecord>
  threads: Record<string, InboxThreadReconcileRecord>
  aliases: Record<string, InboxAliasRecord>
  offlineJobs?: Record<string, OfflineJobArchiveRecord>
}

export interface ObservedInboxThreadInput {
  uid?: string | null
  candidateRef?: string | null
  resumeNumber?: string | null
  sessionId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  origin?: string | null
  lastMsgTimeMs?: number | null
  lastMsgId?: string | null
  unreadCount?: number | null
  hasAttachmentHint?: boolean
  hasExplicitAttachmentCard?: boolean
  hasAttachmentTextHint?: boolean
  attachmentVerificationRequired?: boolean
  isConfirmedNonAttachmentMessage?: boolean
  lastMessageType?: number | null
  lastMessageFingerprint?: string | null
  attachmentIdText?: string | null
  pendingResumeAccept?: boolean
  lastSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  needsHrDecision?: boolean
  /** Item #558 Round 2: Per-candidate anomaly guards — NEVER clear pending attachments for flagged or partial items. */
  sessionConflict?: boolean
  verifyAttachment?: boolean
  hasPendingEvidence?: boolean
  partialResult?: boolean
  ownPlatformAccountId?: string | null
}

export interface PositiveNonAttachmentMessageEvidence {
  msgId?: string | null
  msgTimeMs?: number | null
  sessionId?: string | null
  messageType?: number | null
  senderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM'
  fingerprint?: string | null
}

export interface HistoryInspectionSummary {
  candidateRef?: string | null
  resumeNumber?: string | null
  sessionId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  ownAccountId?: string | null
  latestMsgTimeMs?: number | null
  latestMsgId?: string | null
  inspectedMsgIds?: readonly string[]
  hasPendingAttachment?: boolean
  attachmentVerificationRequired?: boolean
  validAttachmentIds?: readonly string[]
  positiveNonAttachmentEvidence?: readonly PositiveNonAttachmentMessageEvidence[]
  expectedRecordVersion?: number
  expectedLastMsgId?: string | null
  expectedLastMessageFingerprint?: string | null
  /** Item #558 Round 2: Per-session anomaly isolation — never clear pending_download on conflicted/partial results. */
  sessionConflict?: boolean
  verifyAttachment?: boolean
  hasPendingEvidence?: boolean
  partialResult?: boolean
  pendingResumeAccept?: boolean
  pendingResumeAcceptState?: 'valid' | 'invalid' | 'insufficient_evidence'
  historyComplete?: boolean
  negativeSelfHealAllowed?: boolean
  hasUnansweredQuestion?: boolean
  needsHrDecision?: boolean
  candidateDeclined?: boolean
  historyInspectedMessagesCount?: number
  lastMessageSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  aliases?: readonly string[]
}

export interface InboxReconcileStoreOptions {
  workbenchDir: string
  filePath?: string
  now?: () => number
  maxThreadsPerAccount?: number
  maxTotalThreads?: number
  maxAliasesPerAccount?: number
  handledTtlMs?: number
  pendingTtlMs?: number
}

export interface VerifiedLedgerAttachmentReconcileInput {
  canonicalUid: string
  aliases?: readonly string[]
  archivedAtMs?: number | null
  sha256?: string | null
  attachmentIds?: readonly string[]
}

export const INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE = 'INBOX_RECONCILE_STORE_UNSAFE_PATH'
export const DEFAULT_HANDLED_TTL_MS = 30 * 86_400_000
export const DEFAULT_PENDING_TTL_MS = 90 * 86_400_000
export const DEFAULT_MAX_THREADS_PER_ACCOUNT = 1_000
export const DEFAULT_MAX_TOTAL_THREADS = 4_000
export const DEFAULT_MAX_ALIASES_PER_ACCOUNT = 2_000

const VALID_PLATFORMS = new Set<PlatformId>(['liepin', 'boss', 'zhilian', '51job'])
const VALID_ATTACHMENT_STATES = new Set<InboxAttachmentState>([
  'none',
  'pending_accept',
  'pending_download',
  'downloaded_verified',
  'stale_unrecoverable'
])
const VALID_TRIAGE_STATES = new Set<InboxReplyTriageState>([
  'none',
  'needs_download',
  'needs_reply',
  'needs_hr_decision',
  'handled',
  'declined',
  'stale_archived'
])
const VALID_ATTACHMENT_EVIDENCES = new Set<InboxAttachmentEvidence>([
  'card',
  'accept',
  'history',
  'text_hint'
])
const VALID_SENDER_TYPES = new Set<'CANDIDATE' | 'STAFF' | 'SYSTEM'>([
  'CANDIDATE',
  'STAFF',
  'SYSTEM'
])
const VALID_OFFLINE_JOB_STATES = new Set<OfflineJobArchiveState>([
  'unasked',
  'asked_once',
  'archived_muted',
  'keep_following'
])

function normalizeJobTitleToken(value?: string | null): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length <= 60 ? clean : clean.slice(0, 60)
}

function normalizeShortReason(value?: string | null): string | null {
  if (typeof value !== 'string') return null
  const clean = value.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return null
  return clean.length <= 120 ? clean : clean.slice(0, 120)
}

export function buildOfflineJobKey(
  platform: PlatformId,
  accountId: string | null | undefined,
  jobId: string
): string {
  return `${platform}:${normalizeAccountId(accountId)}:${jobId.trim()}`
}

function normalizeAccountId(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || 'default'
}

function normalizeIdToken(value?: string | null): string | null {
  if (typeof value !== 'string') return null
  const clean = value.trim()
  if (!clean || clean.length > 160) return null
  // Strictly strip control chars / newlines; never store free-form paragraphs
  if (/[\r\n\0]/.test(clean)) return null
  return clean
}

function normalizeOrigin(origin?: string | null): 'recruiterInitiated' | 'candidateInitiated' | 'unknown' {
  if (origin === 'recruiterInitiated' || origin === 'candidateInitiated') return origin
  return 'unknown'
}

export function buildInboxSlotKey(platform: PlatformId, accountId?: string | null): string {
  return `${platform}:${normalizeAccountId(accountId)}`
}

export function buildInboxThreadKey(
  platform: PlatformId,
  accountId: string | null | undefined,
  uid: string
): string {
  return `${platform}:${normalizeAccountId(accountId)}:${uid.trim()}`
}

export function buildInboxAliasKey(
  platform: PlatformId,
  accountId: string | null | undefined,
  alias: string
): string {
  return `${platform}:${normalizeAccountId(accountId)}:${alias.trim()}`
}

function isPendingRecord(rec: InboxThreadReconcileRecord): boolean {
  if (rec.attachmentState === 'pending_accept' || rec.attachmentState === 'pending_download') {
    return true
  }
  return (
    rec.replyTriageState === 'needs_download' ||
    rec.replyTriageState === 'needs_reply' ||
    rec.replyTriageState === 'needs_hr_decision'
  )
}

function createUnsafePathError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE
  return err
}

function isInsideDir(candidatePath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, candidatePath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isValidSha256(val?: string | null): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim().toLowerCase()
  return /^[a-f0-9]{64}$/.test(trimmed) ? trimmed : null
}

function emptyState(nowMs: number): InboxReconcileStateFile {
  return {
    schemaVersion: 1,
    updatedAt: new Date(nowMs).toISOString(),
    slots: {},
    threads: {},
    aliases: {}
  }
}

/**
 * Local persistent zero-PII cursor & alias store for 4-platform inbox/attachment reconciliation.
 * - Strictly isolated per `(platform, accountId, uid)` (Item #369 / #380 multi-account invariant).
 * - Atomic `0600` writes with `lstat` symlink & path-traversal refusal.
 * - Bounded per-account/global size and TTL pruning so disk usage stays predictable (< 256 KB).
 */
export class InboxReconcileStore {
  private readonly workbenchDir: string
  private readonly filePath: string
  private readonly now: () => number
  private readonly maxThreadsPerAccount: number
  private readonly maxTotalThreads: number
  private readonly maxAliasesPerAccount: number
  private readonly handledTtlMs: number
  private readonly pendingTtlMs: number
  private cachedState: InboxReconcileStateFile | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: InboxReconcileStoreOptions) {
    this.workbenchDir = path.resolve(options.workbenchDir)
    this.filePath = options.filePath
      ? path.resolve(options.filePath)
      : path.join(this.workbenchDir, 'inbox-reconcile-state.json')
    this.now = options.now ?? (() => Date.now())
    this.maxThreadsPerAccount = Math.max(
      10,
      options.maxThreadsPerAccount ?? DEFAULT_MAX_THREADS_PER_ACCOUNT
    )
    this.maxTotalThreads = Math.max(20, options.maxTotalThreads ?? DEFAULT_MAX_TOTAL_THREADS)
    this.maxAliasesPerAccount = Math.max(
      20,
      options.maxAliasesPerAccount ?? DEFAULT_MAX_ALIASES_PER_ACCOUNT
    )
    this.handledTtlMs = Math.max(60_000, options.handledTtlMs ?? DEFAULT_HANDLED_TTL_MS)
    this.pendingTtlMs = Math.max(60_000, options.pendingTtlMs ?? DEFAULT_PENDING_TTL_MS)
  }

  getFilePath(): string {
    return this.filePath
  }

  private assertSafePathBoundaries(): void {
    const parentDir = path.dirname(this.filePath)
    if (!isInsideDir(this.filePath, this.workbenchDir)) {
      throw createUnsafePathError(
        `InboxReconcileStore 路径越界：${path.basename(this.filePath)} 必须位于工作台目录内`
      )
    }
    // Vitest guard: never touch live ~/.local/share/zhiyu-workbench during unit tests
    if (process.env.VITEST === 'true') {
      const liveWorkbench = path.resolve(os.homedir(), '.local', 'share', 'zhiyu-workbench')
      if (isInsideDir(this.filePath, liveWorkbench) || isInsideDir(parentDir, liveWorkbench)) {
        throw createUnsafePathError('VITEST 模式下禁止读写真实 ~/.local/share/zhiyu-workbench 状态文件')
      }
    }
  }

  private async assertNoSymlinkOnTargetAndParent(): Promise<void> {
    this.assertSafePathBoundaries()
    const parentDir = path.dirname(this.filePath)
    // Check workbenchDir and parentDir (if present) for symlinks
    const dirsToCheck = parentDir === this.workbenchDir ? [this.workbenchDir] : [this.workbenchDir, parentDir]
    for (const dir of dirsToCheck) {
      try {
        const st = await fs.lstat(dir)
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw createUnsafePathError(`InboxReconcileStore 拒绝符号链接或非目录路径: ${path.basename(dir)}`)
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue
        throw err
      }
    }
    try {
      const st = await fs.lstat(this.filePath)
      if (st.isSymbolicLink() || !st.isFile()) {
        throw createUnsafePathError(
          `InboxReconcileStore 拒绝读取或写入符号链接/非常规文件: ${path.basename(this.filePath)}`
        )
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err
      }
    }
  }

  private sanitizeLoadedState(raw: unknown): InboxReconcileStateFile {
    const base = emptyState(this.now())
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
    const obj = raw as Record<string, unknown>

    const rawSlots = obj.slots && typeof obj.slots === 'object' && !Array.isArray(obj.slots)
      ? (obj.slots as Record<string, unknown>)
      : {}
    for (const [k, v] of Object.entries(rawSlots)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as Record<string, unknown>
      const platform = rec.platform as PlatformId
      if (!VALID_PLATFORMS.has(platform)) continue
      const accountId = normalizeAccountId(rec.accountId as string | undefined)
      const canonicalKey = buildInboxSlotKey(platform, accountId)
      if (k !== canonicalKey && !base.slots[canonicalKey]) {
        // Normalize key cleanly
      }
      base.slots[canonicalKey] = {
        platform,
        accountId,
        lastReconcileAtMs:
          typeof rec.lastReconcileAtMs === 'number' && Number.isFinite(rec.lastReconcileAtMs)
            ? rec.lastReconcileAtMs
            : null,
        lastAllTabSweepAtMs:
          typeof rec.lastAllTabSweepAtMs === 'number' && Number.isFinite(rec.lastAllTabSweepAtMs)
            ? rec.lastAllTabSweepAtMs
            : null
      }
    }

    const rawThreads = obj.threads && typeof obj.threads === 'object' && !Array.isArray(obj.threads)
      ? (obj.threads as Record<string, unknown>)
      : {}
    for (const v of Object.values(rawThreads)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as Record<string, unknown>
      const platform = rec.platform as PlatformId
      const uid = normalizeIdToken(rec.uid as string | undefined)
      if (!VALID_PLATFORMS.has(platform) || !uid) continue
      const accountId = normalizeAccountId(rec.accountId as string | undefined)
      const attachmentState = VALID_ATTACHMENT_STATES.has(rec.attachmentState as InboxAttachmentState)
        ? (rec.attachmentState as InboxAttachmentState)
        : 'none'
      const replyTriageState = VALID_TRIAGE_STATES.has(rec.replyTriageState as InboxReplyTriageState)
        ? (rec.replyTriageState as InboxReplyTriageState)
        : 'none'
      const key = buildInboxThreadKey(platform, accountId, uid)
      const jobTitle = normalizeJobTitleToken(rec.jobTitle as string | undefined)
      const lastSenderType = VALID_SENDER_TYPES.has(
        rec.lastSenderType as 'CANDIDATE' | 'STAFF' | 'SYSTEM'
      )
        ? (rec.lastSenderType as 'CANDIDATE' | 'STAFF' | 'SYSTEM')
        : null
      const attachmentEvidence = VALID_ATTACHMENT_EVIDENCES.has(
        rec.attachmentEvidence as InboxAttachmentEvidence
      )
        ? (rec.attachmentEvidence as InboxAttachmentEvidence)
        : null
      base.threads[key] = {
        platform,
        accountId,
        uid,
        ...(normalizeIdToken(rec.candidateRef as string | undefined)
          ? { candidateRef: normalizeIdToken(rec.candidateRef as string | undefined) }
          : {}),
        ...(normalizeIdToken(rec.sessionId as string | undefined)
          ? { sessionId: normalizeIdToken(rec.sessionId as string | undefined) }
          : {}),
        ...(normalizeIdToken(rec.jobId as string | undefined)
          ? { jobId: normalizeIdToken(rec.jobId as string | undefined) }
          : {}),
        ...(jobTitle ? { jobTitle } : {}),
        origin: normalizeOrigin(rec.origin as string | undefined),
        ...(lastSenderType ? { lastSenderType } : {}),
        lastSeenMsgTimeMs:
          typeof rec.lastSeenMsgTimeMs === 'number' && Number.isFinite(rec.lastSeenMsgTimeMs)
            ? rec.lastSeenMsgTimeMs
            : null,
        lastSeenMsgId: normalizeIdToken(rec.lastSeenMsgId as string | undefined),
        lastHandledMsgTimeMs:
          typeof rec.lastHandledMsgTimeMs === 'number' && Number.isFinite(rec.lastHandledMsgTimeMs)
            ? rec.lastHandledMsgTimeMs
            : null,
        lastHandledMsgId: normalizeIdToken(rec.lastHandledMsgId as string | undefined),
        attachmentState,
        ...(attachmentEvidence ? { attachmentEvidence } : {}),
        ...(isValidSha256(rec.verifiedAttachmentSha256 as string | undefined)
          ? { verifiedAttachmentSha256: isValidSha256(rec.verifiedAttachmentSha256 as string | undefined) }
          : {}),
        replyTriageState,
        lastCheckedAtMs:
          typeof rec.lastCheckedAtMs === 'number' && Number.isFinite(rec.lastCheckedAtMs)
            ? rec.lastCheckedAtMs
            : 0,
        ...(typeof rec.lastCheckedMsgTimeMs === 'number' &&
        Number.isFinite(rec.lastCheckedMsgTimeMs) &&
        rec.lastCheckedMsgTimeMs > 0
          ? { lastCheckedMsgTimeMs: rec.lastCheckedMsgTimeMs }
          : {}),
        ...(typeof rec.historyVerifiedNoAttachmentMsgTimeMs === 'number' &&
        Number.isFinite(rec.historyVerifiedNoAttachmentMsgTimeMs) &&
        rec.historyVerifiedNoAttachmentMsgTimeMs > 0
          ? { historyVerifiedNoAttachmentMsgTimeMs: rec.historyVerifiedNoAttachmentMsgTimeMs }
          : {}),
        ...(normalizeIdToken(rec.historyVerifiedNoAttachmentMsgId as string | undefined)
          ? {
              historyVerifiedNoAttachmentMsgId: normalizeIdToken(
                rec.historyVerifiedNoAttachmentMsgId as string | undefined
              )
            }
          : {}),
        ...(Array.isArray(rec.historyVerifiedNoAttachmentMsgIds)
          ? (() => {
              const ids = (rec.historyVerifiedNoAttachmentMsgIds as unknown[])
                .map((x) => normalizeIdToken(typeof x === 'string' ? x : null))
                .filter((x): x is string => Boolean(x))
                .slice(-20)
              return ids.length > 0 ? { historyVerifiedNoAttachmentMsgIds: ids } : {}
            })()
          : {}),
        ...(normalizeIdToken(rec.lastMessageFingerprint as string | undefined)
          ? { lastMessageFingerprint: normalizeIdToken(rec.lastMessageFingerprint as string | undefined) }
          : {}),
        ...(typeof rec.lastMessageType === 'number' && Number.isFinite(rec.lastMessageType)
          ? { lastMessageType: rec.lastMessageType }
          : {}),
        ...(normalizeIdToken(rec.verifiedNoAttachmentFingerprint as string | undefined)
          ? {
              verifiedNoAttachmentFingerprint: normalizeIdToken(
                rec.verifiedNoAttachmentFingerprint as string | undefined
              )
            }
          : {}),
        ...(normalizeIdToken(rec.ownPlatformAccountId as string | undefined)
          ? {
              ownPlatformAccountId: normalizeIdToken(rec.ownPlatformAccountId as string | undefined)
            }
          : {}),
        ...(rec.attachmentVerificationRequired === true ? { attachmentVerificationRequired: true } : {}),
        ...(normalizeIdToken(rec.lastVerifiedFingerprint as string | undefined)
          ? { lastVerifiedFingerprint: normalizeIdToken(rec.lastVerifiedFingerprint as string | undefined) }
          : {}),
        ...(Array.isArray(rec.downloadedAttachmentIds)
          ? (() => {
              const ids = (rec.downloadedAttachmentIds as unknown[])
                .map((x) => normalizeIdToken(typeof x === 'string' ? x : null))
                .filter((x): x is string => Boolean(x))
                .slice(-30)
              return ids.length > 0 ? { downloadedAttachmentIds: ids } : {}
            })()
          : {}),
        ...(Array.isArray(rec.downloadedAttachmentFingerprints)
          ? (() => {
              const fps = (rec.downloadedAttachmentFingerprints as unknown[])
                .map((x) => normalizeIdToken(typeof x === 'string' ? x : null))
                .filter((x): x is string => Boolean(x))
                .slice(-30)
              return fps.length > 0 ? { downloadedAttachmentFingerprints: fps } : {}
            })()
          : {}),
        ...(Array.isArray(rec.pendingAttachmentIds)
          ? (() => {
              const ids = (rec.pendingAttachmentIds as unknown[])
                .map((x) => normalizeIdToken(typeof x === 'string' ? x : null))
                .filter((x): x is string => Boolean(x))
                .slice(-30)
              return ids.length > 0 ? { pendingAttachmentIds: ids } : {}
            })()
          : {}),
        ...(typeof rec.pendingAttachmentMsgTimeMs === 'number' &&
        Number.isFinite(rec.pendingAttachmentMsgTimeMs) &&
        rec.pendingAttachmentMsgTimeMs > 0
          ? { pendingAttachmentMsgTimeMs: rec.pendingAttachmentMsgTimeMs }
          : {}),
        ...(normalizeIdToken(rec.pendingAttachmentMsgId as string | undefined)
          ? { pendingAttachmentMsgId: normalizeIdToken(rec.pendingAttachmentMsgId as string | undefined) }
          : {}),
        ...(normalizeIdToken(rec.pendingAttachmentFingerprint as string | undefined)
          ? {
              pendingAttachmentFingerprint: normalizeIdToken(
                rec.pendingAttachmentFingerprint as string | undefined
              )
            }
          : {}),
        ...(typeof rec.historyUnavailableCount === 'number' &&
        Number.isInteger(rec.historyUnavailableCount) &&
        rec.historyUnavailableCount > 0
          ? { historyUnavailableCount: rec.historyUnavailableCount }
          : {}),
        ...(typeof rec.lastHistoryUnavailableAtMs === 'number' &&
        Number.isFinite(rec.lastHistoryUnavailableAtMs) &&
        rec.lastHistoryUnavailableAtMs > 0
          ? { lastHistoryUnavailableAtMs: rec.lastHistoryUnavailableAtMs }
          : {}),
        ...(normalizeIdToken(rec.lastHistoryUnavailableCode as string | undefined)
          ? {
              lastHistoryUnavailableCode: normalizeIdToken(
                rec.lastHistoryUnavailableCode as string | undefined
              )
            }
          : {}),
        ...(normalizeShortReason(rec.staleUnrecoverableReason as string | undefined)
          ? {
              staleUnrecoverableReason: normalizeShortReason(
                rec.staleUnrecoverableReason as string | undefined
              )
            }
          : {}),
        ...(typeof rec.staleArchivedAtMs === 'number' &&
        Number.isFinite(rec.staleArchivedAtMs) &&
        rec.staleArchivedAtMs > 0
          ? { staleArchivedAtMs: rec.staleArchivedAtMs }
          : {}),
        ...(typeof rec.staleArchiveWatermarkMs === 'number' &&
        Number.isFinite(rec.staleArchiveWatermarkMs) &&
        rec.staleArchiveWatermarkMs > 0
          ? { staleArchiveWatermarkMs: rec.staleArchiveWatermarkMs }
          : {}),
        ...(typeof rec.recordVersion === 'number' && Number.isInteger(rec.recordVersion) && rec.recordVersion > 0
          ? { recordVersion: rec.recordVersion }
          : {}),
        updatedAtMs:
          typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
            ? rec.updatedAtMs
            : 0
      }
    }

    const rawAliases = obj.aliases && typeof obj.aliases === 'object' && !Array.isArray(obj.aliases)
      ? (obj.aliases as Record<string, unknown>)
      : {}
    for (const [k, v] of Object.entries(rawAliases)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as Record<string, unknown>
      const uid = normalizeIdToken(rec.uid as string | undefined)
      if (!uid || k.length > 260 || /[\r\n\0]/.test(k)) continue
      base.aliases[k] = {
        uid,
        updatedAtMs:
          typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
            ? rec.updatedAtMs
            : 0
      }
    }
    const rawOfflineJobs =
      obj.offlineJobs && typeof obj.offlineJobs === 'object' && !Array.isArray(obj.offlineJobs)
        ? (obj.offlineJobs as Record<string, unknown>)
        : {}
    const sanitizedOfflineJobs: Record<string, OfflineJobArchiveRecord> = {}
    for (const v of Object.values(rawOfflineJobs)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue
      const rec = v as Record<string, unknown>
      const platform = rec.platform as PlatformId
      const jobId = normalizeIdToken(rec.jobId as string | undefined)
      const archiveState = rec.archiveState as OfflineJobArchiveState
      if (!VALID_PLATFORMS.has(platform) || !jobId || !VALID_OFFLINE_JOB_STATES.has(archiveState)) {
        continue
      }
      const accountId = normalizeAccountId(rec.accountId as string | undefined)
      const jobTitle = normalizeJobTitleToken(rec.jobTitle as string | undefined)
      const reason = normalizeShortReason(rec.reason as string | undefined)
      sanitizedOfflineJobs[buildOfflineJobKey(platform, accountId, jobId)] = {
        platform,
        accountId,
        jobId,
        ...(jobTitle ? { jobTitle } : {}),
        archiveState,
        updatedAtMs:
          typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
            ? rec.updatedAtMs
            : 0,
        ...(typeof rec.confirmedByUser === 'boolean' ? { confirmedByUser: rec.confirmedByUser } : {}),
        ...(reason ? { reason } : {})
      }
    }
    if (Object.keys(sanitizedOfflineJobs).length > 0) {
      base.offlineJobs = sanitizedOfflineJobs
    }
    return base
  }

  private pruneState(state: InboxReconcileStateFile, nowMs: number): void {
    // 1. TTL expiry
    for (const [key, rec] of Object.entries(state.threads)) {
      const age = Math.max(0, nowMs - (rec.updatedAtMs || rec.lastCheckedAtMs || 0))
      const ttl = isPendingRecord(rec) ? this.pendingTtlMs : this.handledTtlMs
      if (age > ttl) {
        delete state.threads[key]
      }
    }

    // 2. Per-account cap (preserve pending records first, then newest updatedAtMs)
    const bySlot = new Map<string, Array<[string, InboxThreadReconcileRecord]>>()
    for (const entry of Object.entries(state.threads)) {
      const slot = buildInboxSlotKey(entry[1].platform, entry[1].accountId)
      const list = bySlot.get(slot)
      if (list) list.push(entry)
      else bySlot.set(slot, [entry])
    }
    const comparePriorityDesc = (
      a: [string, InboxThreadReconcileRecord],
      b: [string, InboxThreadReconcileRecord]
    ): number => {
      const pDelta = Number(isPendingRecord(b[1])) - Number(isPendingRecord(a[1]))
      if (pDelta !== 0) return pDelta
      return (b[1].updatedAtMs || 0) - (a[1].updatedAtMs || 0)
    }

    for (const entries of bySlot.values()) {
      if (entries.length <= this.maxThreadsPerAccount) continue
      entries.sort(comparePriorityDesc)
      for (const [dropKey] of entries.slice(this.maxThreadsPerAccount)) {
        delete state.threads[dropKey]
      }
    }

    // 3. Global cap across all slots
    const allEntries = Object.entries(state.threads)
    if (allEntries.length > this.maxTotalThreads) {
      allEntries.sort(comparePriorityDesc)
      for (const [dropKey] of allEntries.slice(this.maxTotalThreads)) {
        delete state.threads[dropKey]
      }
    }

    // 4. Per-account alias cap (LRU by updatedAtMs)
    const aliasesBySlot = new Map<string, Array<[string, InboxAliasRecord]>>()
    for (const entry of Object.entries(state.aliases)) {
      const parts = entry[0].split(':')
      const slot = parts.length >= 2 ? `${parts[0]}:${parts[1]}` : 'unknown:default'
      const list = aliasesBySlot.get(slot)
      if (list) list.push(entry)
      else aliasesBySlot.set(slot, [entry])
    }
    for (const entries of aliasesBySlot.values()) {
      if (entries.length <= this.maxAliasesPerAccount) continue
      entries.sort((a, b) => (b[1].updatedAtMs || 0) - (a[1].updatedAtMs || 0))
      for (const [dropKey] of entries.slice(this.maxAliasesPerAccount)) {
        delete state.aliases[dropKey]
      }
    }
  }

  async load(forceReload = false): Promise<InboxReconcileStateFile> {
    await this.assertNoSymlinkOnTargetAndParent()
    if (this.cachedState && !forceReload) {
      return this.cachedState
    }
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      this.cachedState = this.sanitizeLoadedState(parsed)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE) throw err
      this.cachedState = emptyState(this.now())
    }
    return this.cachedState
  }

  private async runSerializedMutation<T>(fn: (state: InboxReconcileStateFile, nowMs: number) => T): Promise<T> {
    let result!: T
    const next = this.writeQueue.then(async () => {
      const state = await this.load(true)
      const nowMs = this.now()
      result = fn(state, nowMs)
      await this.persistState(state, nowMs)
    })
    this.writeQueue = next.catch(() => undefined)
    await next
    return result
  }

  private async persistState(state: InboxReconcileStateFile, nowMs: number): Promise<void> {
    await this.assertNoSymlinkOnTargetAndParent()
    this.pruneState(state, nowMs)
    state.updatedAt = new Date(nowMs).toISOString()

    const parentDir = path.dirname(this.filePath)
    await fs.mkdir(parentDir, { recursive: true, mode: 0o700 })
    // Re-check after mkdir to prevent TOCTOU symlink substitution
    await this.assertNoSymlinkOnTargetAndParent()

    const tmpPath = path.join(parentDir, `.inbox-reconcile-${randomUUID()}.tmp`)
    const payload = `${JSON.stringify(state, null, 2)}\n`
    const handle = await fs.open(tmpPath, 'wx', 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      // Final target symlink guard before rename
      await this.assertNoSymlinkOnTargetAndParent()
      await fs.rename(tmpPath, this.filePath)
      await fs.chmod(this.filePath, 0o600).catch(() => undefined)
      this.cachedState = state
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined)
      throw err
    }
  }

  async getSlotMeta(platform: PlatformId, accountId?: string | null): Promise<InboxSlotMetaRecord> {
    const state = await this.load()
    const cleanAccount = normalizeAccountId(accountId)
    const key = buildInboxSlotKey(platform, cleanAccount)
    return (
      state.slots[key] ?? {
        platform,
        accountId: cleanAccount,
        lastReconcileAtMs: null,
        lastAllTabSweepAtMs: null
      }
    )
  }

  async recordReconcileRun(
    platform: PlatformId,
    accountId: string | null | undefined,
    opts: { didAllTabSweep?: boolean; nowMs?: number } = {}
  ): Promise<InboxSlotMetaRecord> {
    return this.runSerializedMutation((state, defaultNowMs) => {
      const nowMs = opts.nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const key = buildInboxSlotKey(platform, cleanAccount)
      const prev = state.slots[key] ?? {
        platform,
        accountId: cleanAccount,
        lastReconcileAtMs: null,
        lastAllTabSweepAtMs: null
      }
      const nextMeta: InboxSlotMetaRecord = {
        platform,
        accountId: cleanAccount,
        lastReconcileAtMs: nowMs,
        lastAllTabSweepAtMs: opts.didAllTabSweep ? nowMs : prev.lastAllTabSweepAtMs
      }
      state.slots[key] = nextMeta
      return nextMeta
    })
  }

  async getThread(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string
  ): Promise<InboxThreadReconcileRecord | null> {
    const state = await this.load()
    const cleanAccount = normalizeAccountId(accountId)
    const cleanToken = normalizeIdToken(uidOrAlias)
    if (!cleanToken) return null
    const direct = state.threads[buildInboxThreadKey(platform, cleanAccount, cleanToken)]
    if (direct) return direct
    const mapped = state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanToken)]?.uid
    if (mapped) {
      return state.threads[buildInboxThreadKey(platform, cleanAccount, mapped)] ?? null
    }
    return null
  }

  async listThreadsForSlot(
    platform: PlatformId,
    accountId?: string | null
  ): Promise<InboxThreadReconcileRecord[]> {
    const state = await this.load()
    const cleanAccount = normalizeAccountId(accountId)
    const prefix = `${platform}:${cleanAccount}:`
    const out: InboxThreadReconcileRecord[] = []
    for (const [key, rec] of Object.entries(state.threads)) {
      if (key.startsWith(prefix)) out.push(rec)
    }
    return out
  }

  async getAliasesForSlot(
    platform: PlatformId,
    accountId?: string | null
  ): Promise<Map<string, string>> {
    const state = await this.load()
    const cleanAccount = normalizeAccountId(accountId)
    const prefix = `${platform}:${cleanAccount}:`
    const map = new Map<string, string>()
    for (const [key, rec] of Object.entries(state.aliases)) {
      if (key.startsWith(prefix)) {
        const alias = key.slice(prefix.length)
        if (alias) map.set(alias, rec.uid)
      }
    }
    return map
  }

  async resolveAlias(
    platform: PlatformId,
    accountId: string | null | undefined,
    alias: string
  ): Promise<string | null> {
    const cleanAlias = normalizeIdToken(alias)
    if (!cleanAlias) return null
    const state = await this.load()
    const hit = state.aliases[buildInboxAliasKey(platform, accountId, cleanAlias)]
    return hit?.uid ?? null
  }

  /**
   * Item #720 R4-P1-1: Unified alias ownership guard across ALL InboxReconcileStore write paths
   * (registerAlias, recordObservedThreads, recordHistoryInspection, markAttachmentVerified,
   * reconcileVerifiedAttachmentsFromLedger). Never lets a conflicting call reassign an alias
   * that already belongs to another candidate or hijack another candidate's thread UID!
   */
  private canBindAliasToUid(
    state: {
      aliases: Record<string, InboxAliasRecord>
      threads: Record<string, InboxThreadReconcileRecord>
    },
    platform: PlatformId,
    cleanAccount: string,
    alias: string,
    targetUid: string,
    allowedOrphanUids?: ReadonlySet<string>
  ): boolean {
    if (!alias || alias === targetUid) return false
    const aliasKey = buildInboxAliasKey(platform, cleanAccount, alias)
    const existingAliasOwner = state.aliases[aliasKey]?.uid ?? null
    if (
      existingAliasOwner &&
      existingAliasOwner !== targetUid &&
      !allowedOrphanUids?.has(existingAliasOwner)
    ) {
      return false
    }
    const existingThreadForAlias: InboxThreadReconcileRecord | undefined =
      state.threads[buildInboxThreadKey(platform, cleanAccount, alias)]
    if (
      existingThreadForAlias &&
      existingThreadForAlias.uid !== targetUid &&
      !allowedOrphanUids?.has(existingThreadForAlias.uid)
    ) {
      return false
    }
    return true
  }

  async registerAlias(
    platform: PlatformId,
    accountId: string | null | undefined,
    alias: string,
    uid: string,
    nowMs?: number
  ): Promise<void> {
    const cleanAlias = normalizeIdToken(alias)
    const cleanUid = normalizeIdToken(uid)
    if (!cleanAlias || !cleanUid || cleanAlias === cleanUid) return
    await this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      if (!this.canBindAliasToUid(state, platform, cleanAccount, cleanAlias, cleanUid)) return
      state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanAlias)] = {
        uid: cleanUid,
        updatedAtMs: ts
      }
    })
  }

  async recordObservedThreads(
    platform: PlatformId,
    accountId: string | null | undefined,
    items: readonly ObservedInboxThreadInput[],
    nowMs?: number,
    options?: {
      isAliasAllowed?: (alias: string, targetUid: string) => boolean
    }
  ): Promise<Map<string, InboxThreadReconcileRecord>> {
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const updated = new Map<string, InboxThreadReconcileRecord>()

      // Item #720 R6-P1-1: Pre-scan the entire batch for ambiguous refs/aliases appearing on >1 distinct
      // candidate UID so shared refs are NEVER written onto ANY thread or alias map (and any pre-existing
      // alias/thread binding for an ambiguous ref is actively pruned!).
      const batchRefOwners = new Map<string, Set<string>>()
      const preResolvedItems = items.map((item) => {
        const rawUid = normalizeIdToken(item.uid)
        const rawRef = normalizeIdToken(item.candidateRef)
        const rawResume = normalizeIdToken(item.resumeNumber)
        const rawSession = normalizeIdToken(item.sessionId)
        const resolvedUid =
          rawUid ??
          (rawRef ? state.aliases[buildInboxAliasKey(platform, cleanAccount, rawRef)]?.uid : null) ??
          (rawResume ? state.aliases[buildInboxAliasKey(platform, cleanAccount, rawResume)]?.uid : null) ??
          rawRef ??
          rawResume
        if (resolvedUid) {
          for (const refTok of [rawRef, rawResume, rawSession]) {
            if (!refTok || refTok === resolvedUid) continue
            let owners = batchRefOwners.get(refTok)
            if (!owners) {
              owners = new Set<string>()
              batchRefOwners.set(refTok, owners)
            }
            owners.add(resolvedUid)
          }
        }
        return { item, rawUid, rawRef, rawResume, rawSession, resolvedUid }
      })
      const ambiguousBatchRefs = new Set<string>()
      for (const [refTok, owners] of batchRefOwners.entries()) {
        if (owners.size > 1) ambiguousBatchRefs.add(refTok)
      }
      if (ambiguousBatchRefs.size > 0) {
        for (const amb of ambiguousBatchRefs) {
          delete state.aliases[buildInboxAliasKey(platform, cleanAccount, amb)]
        }
        for (const [tKey, tRec] of Object.entries(state.threads)) {
          if (tRec.platform !== platform || tRec.accountId !== cleanAccount) continue
          if (tRec.candidateRef && ambiguousBatchRefs.has(tRec.candidateRef)) {
            state.threads[tKey] = { ...tRec, candidateRef: null }
          }
        }
      }

      for (const { item, rawRef, rawResume, rawSession, resolvedUid } of preResolvedItems) {
        if (!resolvedUid) continue

        const isSafeAliasForUid = (tok: string | null): tok is string =>
          Boolean(
            tok &&
              !ambiguousBatchRefs.has(tok) &&
              (!options?.isAliasAllowed || options.isAliasAllowed(tok, resolvedUid)) &&
              (tok === resolvedUid ||
                this.canBindAliasToUid(state, platform, cleanAccount, tok, resolvedUid))
          )
        const safeRef = isSafeAliasForUid(rawRef) ? rawRef : null
        const safeResume = isSafeAliasForUid(rawResume) ? rawResume : null
        const safeSession = isSafeAliasForUid(rawSession) ? rawSession : null

        for (const alias of [safeRef, safeResume, safeSession]) {
          if (!alias || alias === resolvedUid) continue
          state.aliases[buildInboxAliasKey(platform, cleanAccount, alias)] = {
            uid: resolvedUid,
            updatedAtMs: ts
          }
        }

        const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
        const prev = state.threads[key]
        const incomingMsgTimeMs =
          typeof item.lastMsgTimeMs === 'number' && Number.isFinite(item.lastMsgTimeMs) && item.lastMsgTimeMs > 0
            ? item.lastMsgTimeMs
            : null
        const incomingMsgId = normalizeIdToken(item.lastMsgId)
        const incomingFingerprint = normalizeIdToken(item.lastMessageFingerprint)
        const incomingAttachmentId = normalizeIdToken(item.attachmentIdText)
        const nextSeenTime =
          incomingMsgTimeMs !== null
            ? Math.max(prev?.lastSeenMsgTimeMs ?? 0, incomingMsgTimeMs)
            : (prev?.lastSeenMsgTimeMs ?? null)
        const nextSeenMsgId = incomingMsgId ?? prev?.lastSeenMsgId ?? null
        const nextFingerprint = incomingFingerprint ?? prev?.lastMessageFingerprint ?? null
        const nextMessageType =
          typeof item.lastMessageType === 'number' && Number.isFinite(item.lastMessageType)
            ? item.lastMessageType
            : (prev?.lastMessageType ?? null)

        let attachmentState: InboxAttachmentState = prev?.attachmentState ?? 'none'
        let attachmentEvidence: InboxAttachmentEvidence | null = prev?.attachmentEvidence ?? null
        let historyVerifiedNoAttachmentMsgTimeMs: number | null =
          prev?.historyVerifiedNoAttachmentMsgTimeMs ?? null
        let historyVerifiedNoAttachmentMsgId: string | null =
          prev?.historyVerifiedNoAttachmentMsgId ?? null
        let historyVerifiedNoAttachmentMsgIds: string[] | undefined =
          prev?.historyVerifiedNoAttachmentMsgIds
        let verifiedNoAttachmentFingerprint: string | null =
          prev?.verifiedNoAttachmentFingerprint ?? null
        let attachmentVerificationRequired: boolean = prev?.attachmentVerificationRequired === true
        let healedFalsePositive = false

        const verifiedIdSet = new Set<string>([
          ...(historyVerifiedNoAttachmentMsgId ? [historyVerifiedNoAttachmentMsgId] : []),
          ...(historyVerifiedNoAttachmentMsgIds ?? [])
        ])
        const verifiedFpMismatch = Boolean(
          incomingFingerprint &&
            verifiedNoAttachmentFingerprint &&
            incomingFingerprint !== verifiedNoAttachmentFingerprint
        )
        // Never suppress an observation that carries a strong explicit attachment card / verification requirement,
        // lacks a timestamp, carries a new msgId at the same timestamp, OR carries a DIFFERENT lastMessageFingerprint!
        const isAlreadyVerifiedNoAttachment = Boolean(
          item.hasExplicitAttachmentCard !== true &&
            item.attachmentVerificationRequired !== true &&
            !verifiedFpMismatch &&
            historyVerifiedNoAttachmentMsgTimeMs !== null &&
            incomingMsgTimeMs !== null &&
            (incomingMsgTimeMs < historyVerifiedNoAttachmentMsgTimeMs ||
              (incomingMsgTimeMs === historyVerifiedNoAttachmentMsgTimeMs &&
                (!incomingMsgId || verifiedIdSet.size === 0 || verifiedIdSet.has(incomingMsgId))))
        )

        // Item #558 P1-3 + #720: Downloading one attachment settles ONLY that attachment ID / fingerprint.
        // If a new unseen attachmentId, a changed fingerprint with explicit card, OR a strictly newer
        // explicit attachment card (>60s after prev lastSeenMsgTimeMs, not matching known IDs/fps) arrives,
        // re-open pending_download so a candidate's new/updated PDF is NEVER missed!
        const downloadedIds = prev?.downloadedAttachmentIds ?? []
        const downloadedFps = prev?.downloadedAttachmentFingerprints ?? []
        const isKnownDownloadedAttachment = Boolean(
          (incomingAttachmentId && downloadedIds.includes(incomingAttachmentId)) ||
            (incomingFingerprint && downloadedFps.includes(incomingFingerprint))
        )
        // Step 2 Wake-up Guard: if a `stale_unrecoverable` ghost thread receives a strictly newer
        // message (>60s after prev lastSeenMsgTimeMs) or a new unseen attachmentId/card, wake it back up!
        const prevBaselineTimeMs = prev?.lastSeenMsgTimeMs ?? prev?.lastHandledMsgTimeMs ?? null
        const hasNewActivityForGhost = Boolean(
          attachmentState === 'stale_unrecoverable' &&
            ((incomingMsgTimeMs !== null &&
              prevBaselineTimeMs !== null &&
              incomingMsgTimeMs > prevBaselineTimeMs + 60_000) ||
              (incomingAttachmentId &&
                !(prev?.downloadedAttachmentIds ?? []).includes(incomingAttachmentId) &&
                !(prev?.pendingAttachmentIds ?? []).includes(incomingAttachmentId)))
        )
        let resetGhostCounters = false
        if (hasNewActivityForGhost) {
          attachmentState = item.pendingResumeAccept === true ? 'pending_accept' : 'pending_download'
          attachmentEvidence = item.hasExplicitAttachmentCard ? 'card' : 'text_hint'
          resetGhostCounters = true
        }

        const hasNewAttachmentAfterVerified = Boolean(
          attachmentState === 'downloaded_verified' &&
            item.hasExplicitAttachmentCard === true &&
            !isKnownDownloadedAttachment &&
            ((incomingAttachmentId && downloadedIds.length > 0 && !downloadedIds.includes(incomingAttachmentId)) ||
              (incomingFingerprint && downloadedFps.length > 0 && !downloadedFps.includes(incomingFingerprint)) ||
              (incomingMsgTimeMs !== null &&
                prevBaselineTimeMs !== null &&
                incomingMsgTimeMs > prevBaselineTimeMs + 60_000))
        )
        if (hasNewAttachmentAfterVerified) {
          attachmentState = 'pending_download'
          attachmentEvidence = 'card'
          attachmentVerificationRequired = item.attachmentVerificationRequired === true
          historyVerifiedNoAttachmentMsgTimeMs = null
          historyVerifiedNoAttachmentMsgId = null
          historyVerifiedNoAttachmentMsgIds = undefined
          verifiedNoAttachmentFingerprint = null
        }

        const isWeakOrLegacyPendingEvidence =
          attachmentEvidence !== 'card' &&
          attachmentEvidence !== 'history' &&
          attachmentEvidence !== 'accept'
        const sameSessionScope = !prev?.sessionId || (Boolean(rawSession) && prev.sessionId === rawSession)
        const sameMessageVersionForPositiveHeal = Boolean(
          prev &&
            sameSessionScope &&
            prev.lastSeenMsgId &&
            incomingMsgId &&
            prev.lastSeenMsgId === incomingMsgId &&
            (prev.lastSeenMsgTimeMs === null ||
              (incomingMsgTimeMs !== null && incomingMsgTimeMs === prev.lastSeenMsgTimeMs)) &&
            (!prev.lastMessageFingerprint ||
              (Boolean(incomingFingerprint) && prev.lastMessageFingerprint === incomingFingerprint))
        )

        if (attachmentState !== 'downloaded_verified' && attachmentState !== 'stale_unrecoverable') {
          if (item.pendingResumeAccept === true && !isAlreadyVerifiedNoAttachment) {
            attachmentState = 'pending_accept'
            attachmentEvidence = 'accept'
            attachmentVerificationRequired = false
            historyVerifiedNoAttachmentMsgTimeMs = null
            historyVerifiedNoAttachmentMsgId = null
            historyVerifiedNoAttachmentMsgIds = undefined
            verifiedNoAttachmentFingerprint = null
          } else if (item.hasExplicitAttachmentCard === true) {
            attachmentState =
              attachmentState === 'pending_accept' ? 'pending_accept' : 'pending_download'
            attachmentEvidence = attachmentEvidence === 'history' ? 'history' : 'card'
            attachmentVerificationRequired = item.attachmentVerificationRequired === true
            historyVerifiedNoAttachmentMsgTimeMs = null
            historyVerifiedNoAttachmentMsgId = null
            historyVerifiedNoAttachmentMsgIds = undefined
            verifiedNoAttachmentFingerprint = null
          } else if (item.attachmentVerificationRequired === true) {
            attachmentState =
              attachmentState === 'pending_accept' ? 'pending_accept' : 'pending_download'
            attachmentVerificationRequired = true
            historyVerifiedNoAttachmentMsgTimeMs = null
            historyVerifiedNoAttachmentMsgId = null
            historyVerifiedNoAttachmentMsgIds = undefined
            verifiedNoAttachmentFingerprint = null
          } else if (
            (item.hasAttachmentHint === true || item.hasAttachmentTextHint === true) &&
            item.lastSenderType !== 'STAFF' &&
            item.lastSenderType !== 'SYSTEM' &&
            !isAlreadyVerifiedNoAttachment
          ) {
            attachmentState =
              attachmentState === 'pending_accept' ? 'pending_accept' : 'pending_download'
            if (isWeakOrLegacyPendingEvidence) {
              attachmentEvidence = 'text_hint'
            }
            historyVerifiedNoAttachmentMsgTimeMs = null
            historyVerifiedNoAttachmentMsgId = null
            historyVerifiedNoAttachmentMsgIds = undefined
            verifiedNoAttachmentFingerprint = null
          } else if (
            attachmentState === 'pending_download' &&
            isWeakOrLegacyPendingEvidence &&
            !item.sessionConflict &&
            !item.verifyAttachment &&
            !item.hasPendingEvidence &&
            !item.partialResult &&
            !item.hasAttachmentHint &&
            !item.hasAttachmentTextHint &&
            !item.pendingResumeAccept &&
            !item.hasExplicitAttachmentCard &&
            !item.attachmentVerificationRequired &&
            ((item.lastSenderType === 'STAFF' || item.lastSenderType === 'SYSTEM') ||
              (item.isConfirmedNonAttachmentMessage === true && sameMessageVersionForPositiveHeal))
          ) {
            attachmentState = 'none'
            attachmentEvidence = null
            attachmentVerificationRequired = false
            healedFalsePositive = true
            if (incomingMsgTimeMs !== null) {
              historyVerifiedNoAttachmentMsgTimeMs = Math.max(
                historyVerifiedNoAttachmentMsgTimeMs ?? 0,
                incomingMsgTimeMs
              )
            }
            if (incomingMsgId) {
              historyVerifiedNoAttachmentMsgId = incomingMsgId
              historyVerifiedNoAttachmentMsgIds = [
                ...new Set([...(historyVerifiedNoAttachmentMsgIds ?? []), incomingMsgId])
              ].slice(-20)
            }
            if (incomingFingerprint) {
              verifiedNoAttachmentFingerprint = incomingFingerprint
            }
          } else if (
            (attachmentState === 'pending_download' || attachmentState === 'pending_accept') &&
            isAlreadyVerifiedNoAttachment
          ) {
            attachmentState = 'none'
            attachmentEvidence = null
            attachmentVerificationRequired = false
            healedFalsePositive = true
          }
        }

        const lastHandledTime = prev?.lastHandledMsgTimeMs ?? null
        const lastHandledId = prev?.lastHandledMsgId ?? null
        const hasNewerMsgAfterHandled = Boolean(
          (nextSeenTime !== null && lastHandledTime !== null && nextSeenTime > lastHandledTime) ||
          (nextSeenMsgId !== null && lastHandledId !== null && nextSeenMsgId !== lastHandledId)
        )
        const hasUnread = typeof item.unreadCount === 'number' && item.unreadCount > 0
        const fromCandidate = item.lastSenderType !== 'STAFF' && item.lastSenderType !== 'SYSTEM'

        let replyTriageState: InboxReplyTriageState = prev?.replyTriageState ?? 'none'
        const staleWatermarkMs = prev?.staleArchiveWatermarkMs ?? prev?.lastSeenMsgTimeMs ?? null
        const hasNewerMsgAfterStaleArchive = Boolean(
          replyTriageState === 'stale_archived' &&
            fromCandidate &&
            ((incomingMsgTimeMs !== null &&
              staleWatermarkMs !== null &&
              incomingMsgTimeMs > staleWatermarkMs) ||
              (incomingMsgId !== null &&
                prev?.lastSeenMsgId !== null &&
                incomingMsgId !== prev?.lastSeenMsgId))
        )
        if (healedFalsePositive && replyTriageState === 'needs_download') {
          replyTriageState = 'none'
        }
        if (attachmentState === 'pending_accept' || attachmentState === 'pending_download') {
          replyTriageState = 'needs_download'
        } else if (replyTriageState === 'stale_archived' && !hasNewerMsgAfterStaleArchive) {
          // Keep silently settled historical thread quiet until candidate sends a strictly newer message
          replyTriageState = 'stale_archived'
        } else if (hasNewerMsgAfterStaleArchive) {
          replyTriageState = 'needs_reply'
        } else if (item.needsHrDecision === true) {
          replyTriageState = 'needs_hr_decision'
        } else if (
          (hasNewerMsgAfterHandled && fromCandidate) ||
          (hasUnread && fromCandidate && replyTriageState !== 'declined' && (replyTriageState === 'none' || hasNewerMsgAfterHandled))
        ) {
          replyTriageState = 'needs_reply'
        } else if (replyTriageState === 'none' && hasUnread && fromCandidate) {
          replyTriageState = 'needs_reply'
        }

        const nextJobTitle = normalizeJobTitleToken(item.jobTitle) ?? prev?.jobTitle ?? null
        const nextSenderType = item.lastSenderType ?? prev?.lastSenderType ?? null
        const isPendingAttachmentNow =
          attachmentState === 'pending_download' || attachmentState === 'pending_accept'
        const prevPendingAttIds = (prev?.pendingAttachmentIds ?? []).filter(
          (id) => !downloadedIds.includes(id)
        )
        const nextPendingAttIds = isPendingAttachmentNow
          ? [
              ...new Set([
                ...prevPendingAttIds,
                ...(incomingAttachmentId && !downloadedIds.includes(incomingAttachmentId)
                  ? [incomingAttachmentId]
                  : [])
              ])
            ].slice(-30)
          : []
        const isStaffOrSystemSender =
          nextSenderType === 'STAFF' || nextSenderType === 'SYSTEM'
        const observedNewPendingCard = Boolean(
          isPendingAttachmentNow &&
            !isStaffOrSystemSender &&
            (hasNewAttachmentAfterVerified ||
              item.hasExplicitAttachmentCard === true ||
              item.pendingResumeAccept === true ||
              item.attachmentVerificationRequired === true ||
              (incomingAttachmentId && !downloadedIds.includes(incomingAttachmentId)))
        )
        const nextPendingAttMsgTimeMs = isPendingAttachmentNow
          ? observedNewPendingCard && incomingMsgTimeMs !== null
            ? Math.max(prev?.pendingAttachmentMsgTimeMs ?? 0, incomingMsgTimeMs)
            : (prev?.pendingAttachmentMsgTimeMs ?? (observedNewPendingCard ? nextSeenTime : null))
          : null
        const nextPendingAttMsgId = isPendingAttachmentNow
          ? observedNewPendingCard && incomingMsgId
            ? incomingMsgId
            : (prev?.pendingAttachmentMsgId ?? null)
          : null
        const nextPendingAttFp = isPendingAttachmentNow
          ? observedNewPendingCard && incomingFingerprint
            ? incomingFingerprint
            : (prev?.pendingAttachmentFingerprint ?? null)
          : null

        const prevRefAllowed = Boolean(
          prev?.candidateRef &&
            !ambiguousBatchRefs.has(prev.candidateRef) &&
            (!options?.isAliasAllowed || options.isAliasAllowed(prev.candidateRef, resolvedUid)) &&
            !(rawRef && !safeRef && prev.candidateRef === rawRef)
        )
        if (prev?.candidateRef && !prevRefAllowed) {
          const staleAliasKey = buildInboxAliasKey(platform, cleanAccount, prev.candidateRef)
          if (state.aliases[staleAliasKey]?.uid === resolvedUid) {
            delete state.aliases[staleAliasKey]
          }
        }
        const nextCandidateRef = safeRef ?? (prevRefAllowed ? (prev?.candidateRef ?? null) : null)
        const prevSessionAllowed = Boolean(
          prev?.sessionId &&
            !ambiguousBatchRefs.has(prev.sessionId) &&
            (!options?.isAliasAllowed || options.isAliasAllowed(prev.sessionId, resolvedUid))
        )
        const nextSessionId = safeSession ?? (prevSessionAllowed ? (prev?.sessionId ?? null) : null)

        const nextRec: InboxThreadReconcileRecord = {
          platform,
          accountId: cleanAccount,
          uid: resolvedUid,
          ...(nextCandidateRef ? { candidateRef: nextCandidateRef } : {}),
          ...(nextSessionId ? { sessionId: nextSessionId } : {}),
          ...(normalizeIdToken(item.jobId) || prev?.jobId
            ? { jobId: normalizeIdToken(item.jobId) ?? prev?.jobId ?? null }
            : {}),
          ...(nextJobTitle ? { jobTitle: nextJobTitle } : {}),
          origin: item.origin ? normalizeOrigin(item.origin) : (prev?.origin ?? 'unknown'),
          ...(nextSenderType ? { lastSenderType: nextSenderType } : {}),
          lastSeenMsgTimeMs: nextSeenTime,
          lastSeenMsgId: nextSeenMsgId,
          lastHandledMsgTimeMs: lastHandledTime,
          lastHandledMsgId: lastHandledId,
          attachmentState,
          ...(attachmentEvidence ? { attachmentEvidence } : {}),
          ...(prev?.verifiedAttachmentSha256
            ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
            : {}),
          replyTriageState,
          lastCheckedAtMs: prev?.lastCheckedAtMs ?? 0,
          ...(prev?.lastCheckedMsgTimeMs != null
            ? { lastCheckedMsgTimeMs: prev.lastCheckedMsgTimeMs }
            : {}),
          ...(historyVerifiedNoAttachmentMsgTimeMs != null
            ? { historyVerifiedNoAttachmentMsgTimeMs }
            : {}),
          ...(historyVerifiedNoAttachmentMsgId
            ? { historyVerifiedNoAttachmentMsgId }
            : {}),
          ...(historyVerifiedNoAttachmentMsgIds && historyVerifiedNoAttachmentMsgIds.length > 0
            ? { historyVerifiedNoAttachmentMsgIds }
            : {}),
          ...(nextFingerprint ? { lastMessageFingerprint: nextFingerprint } : {}),
          ...(nextMessageType !== null ? { lastMessageType: nextMessageType } : {}),
          ...(verifiedNoAttachmentFingerprint ? { verifiedNoAttachmentFingerprint } : {}),
          ...(attachmentVerificationRequired ? { attachmentVerificationRequired: true } : {}),
          ...(prev?.lastVerifiedFingerprint ? { lastVerifiedFingerprint: prev.lastVerifiedFingerprint } : {}),
          ...(prev?.downloadedAttachmentIds && prev.downloadedAttachmentIds.length > 0
            ? { downloadedAttachmentIds: prev.downloadedAttachmentIds }
            : {}),
          ...(prev?.downloadedAttachmentFingerprints && prev.downloadedAttachmentFingerprints.length > 0
            ? { downloadedAttachmentFingerprints: prev.downloadedAttachmentFingerprints }
            : {}),
          ...(nextPendingAttIds.length > 0 ? { pendingAttachmentIds: nextPendingAttIds } : {}),
          ...(nextPendingAttMsgTimeMs != null
            ? { pendingAttachmentMsgTimeMs: nextPendingAttMsgTimeMs }
            : {}),
          ...(nextPendingAttMsgId ? { pendingAttachmentMsgId: nextPendingAttMsgId } : {}),
          ...(nextPendingAttFp ? { pendingAttachmentFingerprint: nextPendingAttFp } : {}),
          ...(normalizeIdToken(item.ownPlatformAccountId) || prev?.ownPlatformAccountId
            ? {
                ownPlatformAccountId:
                  normalizeIdToken(item.ownPlatformAccountId) ?? prev?.ownPlatformAccountId ?? null
              }
            : {}),
          ...(!resetGhostCounters && (prev?.historyUnavailableCount ?? 0) > 0
            ? { historyUnavailableCount: prev!.historyUnavailableCount }
            : {}),
          ...(!resetGhostCounters && prev?.lastHistoryUnavailableAtMs != null
            ? { lastHistoryUnavailableAtMs: prev.lastHistoryUnavailableAtMs }
            : {}),
          ...(!resetGhostCounters && prev?.lastHistoryUnavailableCode
            ? { lastHistoryUnavailableCode: prev.lastHistoryUnavailableCode }
            : {}),
          ...(!resetGhostCounters &&
          attachmentState === 'stale_unrecoverable' &&
          prev?.staleUnrecoverableReason
            ? { staleUnrecoverableReason: prev.staleUnrecoverableReason }
            : {}),
          ...(replyTriageState === 'stale_archived' && prev?.staleArchivedAtMs != null
            ? { staleArchivedAtMs: prev.staleArchivedAtMs }
            : {}),
          ...(replyTriageState === 'stale_archived' && prev?.staleArchiveWatermarkMs != null
            ? { staleArchiveWatermarkMs: prev.staleArchiveWatermarkMs }
            : {}),
          recordVersion: (prev?.recordVersion ?? 0) + 1,
          updatedAtMs: ts
        }
        state.threads[key] = nextRec
        updated.set(resolvedUid, nextRec)
      }
      return updated
    })
  }

  async recordHistoryInspection(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    summary: HistoryInspectionSummary,
    nowMs?: number
  ): Promise<InboxThreadReconcileRecord | null> {
    const rawToken = normalizeIdToken(uidOrAlias)
    if (!rawToken) return null
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const resolvedUid =
        state.aliases[buildInboxAliasKey(platform, cleanAccount, rawToken)]?.uid ?? rawToken

      const allAliases = [
        summary.candidateRef,
        summary.resumeNumber,
        summary.sessionId,
        ...(summary.aliases ?? [])
      ]
      for (const a of allAliases) {
        const cleanAlias = normalizeIdToken(a)
        if (
          cleanAlias &&
          this.canBindAliasToUid(state, platform, cleanAccount, cleanAlias, resolvedUid)
        ) {
          state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanAlias)] = {
            uid: resolvedUid,
            updatedAtMs: ts
          }
        }
      }

      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      const incomingLatestTime =
        typeof summary.latestMsgTimeMs === 'number' &&
        Number.isFinite(summary.latestMsgTimeMs) &&
        summary.latestMsgTimeMs > 0
          ? summary.latestMsgTimeMs
          : null
      const incomingLatestId = normalizeIdToken(summary.latestMsgId)
      const incomingIds = new Set<string>()
      if (incomingLatestId) incomingIds.add(incomingLatestId)
      for (const id of summary.inspectedMsgIds ?? []) {
        const cleanId = normalizeIdToken(id)
        if (cleanId) incomingIds.add(cleanId)
      }

      // Transactional version/coverage verification BEFORE computing Math.max(prev, incoming):
      // Negative self-heal (clearing pending_accept / pending_download) requires ALL 6 conditions:
      // 1. Explicitly complete (`historyComplete === true`) and `negativeSelfHealAllowed !== false`
      // 2. Non-empty inspected history (`historyInspectedMessagesCount > 0`)
      // 3. Covers current pending evidence (timestamp >= prev.lastSeenMsgTimeMs AND if prev.lastSeenMsgId
      //    exists, either present in inspected IDs or strictly newer timestamp)
      // 4. For BOSS / pending_accept, 3-state verdict strictly equals 'invalid'
      // 5. No pending attachment evidence (`hasPendingAttachment === false`)
      // 6. Not partial/incomplete
      const prevSeenTime = prev?.lastSeenMsgTimeMs ?? null
      const prevSeenId = prev?.lastSeenMsgId ?? null
      const hasVerifiedHistoryMessages =
        typeof summary.historyInspectedMessagesCount === 'number' &&
        summary.historyInspectedMessagesCount > 0
      const isCompleteVerifiedHistory =
        summary.historyComplete === true &&
        summary.negativeSelfHealAllowed !== false &&
        hasVerifiedHistoryMessages
      const coversPrevTimestamp =
        prevSeenTime === null || (incomingLatestTime !== null && incomingLatestTime >= prevSeenTime)
      const coversPrevMessage =
        !prevSeenId ||
        incomingIds.has(prevSeenId) ||
        (incomingLatestTime !== null && prevSeenTime !== null && incomingLatestTime > prevSeenTime)
      const coversCurrentThreadVersion = coversPrevTimestamp && coversPrevMessage

      const nextSeenTime =
        incomingLatestTime !== null
          ? Math.max(prevSeenTime ?? 0, incomingLatestTime)
          : prevSeenTime
      const nextSeenId =
        incomingLatestId &&
        (prevSeenTime === null || incomingLatestTime === null || incomingLatestTime >= prevSeenTime)
          ? incomingLatestId
          : (prevSeenId ?? incomingLatestId ?? null)

      let attachmentState: InboxAttachmentState = prev?.attachmentState ?? 'none'
      let attachmentEvidence: InboxAttachmentEvidence | null = prev?.attachmentEvidence ?? null
      let historyVerifiedNoAttachmentMsgTimeMs: number | null =
        prev?.historyVerifiedNoAttachmentMsgTimeMs ?? null
      let historyVerifiedNoAttachmentMsgId: string | null =
        prev?.historyVerifiedNoAttachmentMsgId ?? null
      let historyVerifiedNoAttachmentMsgIds: string[] | undefined =
        prev?.historyVerifiedNoAttachmentMsgIds
      let verifiedNoAttachmentFingerprint: string | null =
        prev?.verifiedNoAttachmentFingerprint ?? null
      let attachmentVerificationRequired: boolean = prev?.attachmentVerificationRequired === true
      let healedFromHistory = false

      // Item #558 P1-3: Re-check record version / message version BEFORE committing any negative clearing
      // so concurrent new messages or same-ID content updates NEVER get overwritten!
      const recordVersionMatches =
        (summary.expectedRecordVersion === undefined ||
          (prev?.recordVersion ?? 0) === summary.expectedRecordVersion) &&
        (summary.expectedLastMsgId === undefined ||
          (prev?.lastSeenMsgId ?? null) === summary.expectedLastMsgId) &&
        (summary.expectedLastMessageFingerprint === undefined ||
          (prev?.lastMessageFingerprint ?? null) === summary.expectedLastMessageFingerprint)

      const summaryOwnAcct = normalizeIdToken(summary.ownAccountId)
      const ownAccountMismatch = Boolean(
        prev?.ownPlatformAccountId &&
          summaryOwnAcct &&
          prev.ownPlatformAccountId !== summaryOwnAcct
      )

      const validAttIds = (summary.validAttachmentIds ?? [])
        .map((x) => normalizeIdToken(x))
        .filter((x): x is string => Boolean(x))
      const downloadedIds = prev?.downloadedAttachmentIds ?? []
      const unarchivedValidAttIds = validAttIds.filter((id) => !downloadedIds.includes(id))
      const prevUnarchivedPendingIds = (prev?.pendingAttachmentIds ?? []).filter(
        (id) => !downloadedIds.includes(id)
      )
      const coversPendingAttTime =
        prev?.pendingAttachmentMsgTimeMs == null ||
        (incomingLatestTime !== null && incomingLatestTime >= prev.pendingAttachmentMsgTimeMs)
      const coversPendingAttMsg =
        !prev?.pendingAttachmentMsgId ||
        incomingIds.has(prev.pendingAttachmentMsgId) ||
        (incomingLatestTime !== null &&
          prev?.pendingAttachmentMsgTimeMs != null &&
          incomingLatestTime > prev.pendingAttachmentMsgTimeMs)
      const historyCoversCurrentPending = Boolean(
        coversCurrentThreadVersion &&
          coversPendingAttTime &&
          coversPendingAttMsg &&
          recordVersionMatches &&
          !ownAccountMismatch &&
          summary.partialResult !== true &&
          summary.hasPendingEvidence !== true &&
          summary.sessionConflict !== true &&
          summary.verifyAttachment !== true &&
          summary.attachmentVerificationRequired !== true &&
          prevUnarchivedPendingIds.length === 0
      )
      const allValidAttIdsAlreadyDownloaded = Boolean(
        historyCoversCurrentPending &&
          validAttIds.length > 0 &&
          downloadedIds.length > 0 &&
          unarchivedValidAttIds.length === 0
      )
      const hasNewUnverifiedAttInHistory = Boolean(
        attachmentState === 'downloaded_verified' &&
          (unarchivedValidAttIds.length > 0 ||
            (validAttIds.length > 0 &&
              downloadedIds.length === 0 &&
              incomingLatestTime !== null &&
              prev?.lastHandledMsgTimeMs != null &&
              incomingLatestTime > prev.lastHandledMsgTimeMs))
      )
      // If a concurrent thread update landed while read-only history was in flight, NEVER let a stale
      // non-attachment history result mutate or clear the newer thread state!
      if (
        !recordVersionMatches &&
        !hasNewUnverifiedAttInHistory &&
        summary.hasPendingAttachment !== true &&
        summary.pendingResumeAccept !== true &&
        summary.pendingResumeAcceptState !== 'valid' &&
        summary.attachmentVerificationRequired !== true
      ) {
        return prev ?? null
      }
      if (hasNewUnverifiedAttInHistory) {
        attachmentState = 'pending_download'
        attachmentEvidence = 'history'
        attachmentVerificationRequired = summary.attachmentVerificationRequired === true
        historyVerifiedNoAttachmentMsgTimeMs = null
        historyVerifiedNoAttachmentMsgId = null
        historyVerifiedNoAttachmentMsgIds = undefined
        verifiedNoAttachmentFingerprint = null
      }

      // Item #558 P1-3: Positive-evidence weak-clue correction for Zhilian (works honestly when
      // upstream `history` returns `historyComplete: false` & `negativeSelfHealAllowed: false`).
      // NEVER clears on empty/incomplete window, NEVER clears timestamp-only legacy records without msgId,
      // NEVER clears real card/history/accept evidence, NEVER clears when account/session/version drifted!
      const prevIsWeakOrLegacyPending =
        attachmentState === 'pending_download' &&
        attachmentEvidence !== 'card' &&
        attachmentEvidence !== 'history' &&
        attachmentEvidence !== 'accept'
      const summarySessionId = normalizeIdToken(summary.sessionId)
      const matchingPositiveNonAtt =
        platform === 'zhilian' &&
        prevIsWeakOrLegacyPending &&
        recordVersionMatches &&
        !ownAccountMismatch &&
        summary.sessionConflict !== true &&
        summary.verifyAttachment !== true &&
        summary.hasPendingEvidence !== true &&
        summary.partialResult !== true &&
        summary.hasPendingAttachment === false &&
        summary.attachmentVerificationRequired !== true &&
        validAttIds.length === 0 &&
        hasVerifiedHistoryMessages &&
        Array.isArray(summary.positiveNonAttachmentEvidence)
          ? summary.positiveNonAttachmentEvidence.find((ev) => {
              const evSession = normalizeIdToken(ev.sessionId) ?? summarySessionId
              if (prev?.sessionId && evSession !== prev.sessionId) return false
              const evMsgId = normalizeIdToken(ev.msgId)
              const evTs =
                typeof ev.msgTimeMs === 'number' && Number.isFinite(ev.msgTimeMs)
                  ? ev.msgTimeMs
                  : null
              const evFp = normalizeIdToken(ev.fingerprint)
              // Legacy records with only timestamp (no lastSeenMsgId) MUST remain pending!
              if (!prev?.lastSeenMsgId) return false
              if (evMsgId !== prev.lastSeenMsgId) return false
              if (prev.lastSeenMsgTimeMs !== null && (evTs === null || evTs !== prev.lastSeenMsgTimeMs)) {
                return false
              }
              if (prev.lastMessageFingerprint) {
                if (!evFp || prev.lastMessageFingerprint !== evFp) return false
              }
              return true
            }) ?? null
          : null

      if (attachmentState !== 'downloaded_verified') {
        if (
          summary.pendingResumeAccept === true ||
          summary.pendingResumeAcceptState === 'valid'
        ) {
          attachmentState = 'pending_accept'
          attachmentEvidence = 'accept'
          attachmentVerificationRequired = false
          historyVerifiedNoAttachmentMsgTimeMs = null
          historyVerifiedNoAttachmentMsgId = null
          historyVerifiedNoAttachmentMsgIds = undefined
          verifiedNoAttachmentFingerprint = null
        } else if (
          allValidAttIdsAlreadyDownloaded &&
          summary.attachmentVerificationRequired !== true &&
          summary.sessionConflict !== true &&
          summary.verifyAttachment !== true
        ) {
          attachmentState = 'downloaded_verified'
          attachmentVerificationRequired = false
          healedFromHistory = true
        } else if (summary.hasPendingAttachment === true) {
          attachmentState = 'pending_download'
          attachmentEvidence = 'history'
          attachmentVerificationRequired = summary.attachmentVerificationRequired === true
          historyVerifiedNoAttachmentMsgTimeMs = null
          historyVerifiedNoAttachmentMsgId = null
          historyVerifiedNoAttachmentMsgIds = undefined
          verifiedNoAttachmentFingerprint = null
        } else if (summary.attachmentVerificationRequired === true) {
          attachmentState =
            attachmentState === 'pending_accept' ? 'pending_accept' : 'pending_download'
          attachmentVerificationRequired = true
        } else if (matchingPositiveNonAtt) {
          attachmentState = 'none'
          attachmentEvidence = null
          attachmentVerificationRequired = false
          healedFromHistory = true
          const proofTs =
            typeof matchingPositiveNonAtt.msgTimeMs === 'number' &&
            Number.isFinite(matchingPositiveNonAtt.msgTimeMs)
              ? matchingPositiveNonAtt.msgTimeMs
              : incomingLatestTime
          if (proofTs !== null) {
            historyVerifiedNoAttachmentMsgTimeMs = Math.max(
              historyVerifiedNoAttachmentMsgTimeMs ?? 0,
              proofTs
            )
          }
          const proofId = normalizeIdToken(matchingPositiveNonAtt.msgId) ?? incomingLatestId
          if (proofId) {
            historyVerifiedNoAttachmentMsgId = proofId
            historyVerifiedNoAttachmentMsgIds = [
              ...new Set([...(historyVerifiedNoAttachmentMsgIds ?? []), proofId, ...incomingIds])
            ].slice(-20)
          }
          const proofFp =
            normalizeIdToken(matchingPositiveNonAtt.fingerprint) ?? prev?.lastMessageFingerprint ?? null
          if (proofFp) {
            verifiedNoAttachmentFingerprint = proofFp
          }
        } else if (
          platform === 'zhilian' &&
          attachmentState === 'pending_download' &&
          hasVerifiedHistoryMessages &&
          !ownAccountMismatch &&
          summary.sessionConflict !== true &&
          summary.verifyAttachment !== true &&
          summary.hasPendingEvidence !== true &&
          summary.partialResult !== true &&
          summary.hasPendingAttachment === false &&
          validAttIds.length === 0 &&
          (prev?.pendingAttachmentIds?.length ?? 0) === 0 &&
          (attachmentEvidence === 'text_hint' ||
            (ts - (prev?.lastSeenMsgTimeMs ?? prev?.updatedAtMs ?? ts) > 72 * 3_600_000 &&
              (attachmentEvidence === 'card' || attachmentEvidence === null)) ||
            (isCompleteVerifiedHistory &&
              summary.lastMessageSenderType !== 'CANDIDATE' &&
              (attachmentEvidence === 'card' || attachmentEvidence === null)))
        ) {
          // Item #817 Knife 2 Fix 3: Successful Zhilian history pull with 0 type 177 cards and 0 candidate
          // attachment claims clears `text_hint` AND >72h legacy empty-pendingAttachmentIds `card`/null records
          // without getting permanently trapped by missing `complete: true` or missing `lastMessageFingerprint`.
          attachmentState = 'none'
          attachmentEvidence = null
          attachmentVerificationRequired = false
          healedFromHistory = true
          const verifiedTs = incomingLatestTime ?? prev?.lastSeenMsgTimeMs ?? ts
          historyVerifiedNoAttachmentMsgTimeMs = Math.max(
            historyVerifiedNoAttachmentMsgTimeMs ?? 0,
            verifiedTs
          )
          if (incomingLatestId) {
            historyVerifiedNoAttachmentMsgId = incomingLatestId
            historyVerifiedNoAttachmentMsgIds = [
              ...new Set([...(historyVerifiedNoAttachmentMsgIds ?? []), incomingLatestId, ...incomingIds])
            ].slice(-20)
          }
          if (prev?.lastMessageFingerprint) {
            verifiedNoAttachmentFingerprint = prev.lastMessageFingerprint
          }
        } else if (
          summary.hasPendingAttachment === false &&
          isCompleteVerifiedHistory &&
          coversCurrentThreadVersion &&
          recordVersionMatches &&
          !ownAccountMismatch &&
          summary.sessionConflict !== true &&
          summary.verifyAttachment !== true &&
          summary.hasPendingEvidence !== true &&
          summary.partialResult !== true
        ) {
          const bossAllowsNegativeHeal =
            platform !== 'boss' || summary.pendingResumeAcceptState === 'invalid'
          // For Zhilian, complete history MUST enforce the exact same real-attachment protection
          // as incomplete windows: NEVER wipe strong `card` / `history` type 177 attachments on later text,
          // and require exact message ID coverage when prevSeenId exists!
          const zhilianAllowsNegativeHeal =
            platform !== 'zhilian' ||
            (prevIsWeakOrLegacyPending &&
              (!prevSeenId || incomingIds.has(prevSeenId)) &&
              (!prev?.sessionId || summarySessionId === prev.sessionId))
          if (attachmentState === 'pending_download' && bossAllowsNegativeHeal && zhilianAllowsNegativeHeal) {
            attachmentState = 'none'
            attachmentEvidence = null
            attachmentVerificationRequired = false
            healedFromHistory = true
          } else if (
            attachmentState === 'pending_accept' &&
            summary.pendingResumeAcceptState === 'invalid'
          ) {
            // Auto-heal stale legacy `pending_accept` once fresh complete history covering current
            // version disproves any valid `type=2 && aid=41 && resumeId` resume offer.
            attachmentState = 'none'
            attachmentEvidence = null
            attachmentVerificationRequired = false
            healedFromHistory = true
          }
          if (
            attachmentState === 'none' &&
            bossAllowsNegativeHeal &&
            zhilianAllowsNegativeHeal &&
            incomingLatestTime !== null
          ) {
            historyVerifiedNoAttachmentMsgTimeMs = Math.max(
              historyVerifiedNoAttachmentMsgTimeMs ?? 0,
              incomingLatestTime
            )
            historyVerifiedNoAttachmentMsgId = incomingLatestId ?? historyVerifiedNoAttachmentMsgId
            const mergedVerifiedIds = [
              ...new Set([
                ...(historyVerifiedNoAttachmentMsgIds ?? []),
                ...incomingIds
              ])
            ].slice(-20)
            historyVerifiedNoAttachmentMsgIds =
              mergedVerifiedIds.length > 0 ? mergedVerifiedIds : undefined
            if (prev?.lastMessageFingerprint) {
              verifiedNoAttachmentFingerprint = prev.lastMessageFingerprint
            }
          }
        }
      }

      let replyTriageState: InboxReplyTriageState = prev?.replyTriageState ?? 'none'
      if (healedFromHistory && replyTriageState === 'needs_download') {
        replyTriageState = 'none'
      }
      if (summary.candidateDeclined === true) {
        replyTriageState = 'declined'
      } else if (attachmentState === 'pending_accept' || attachmentState === 'pending_download') {
        replyTriageState = 'needs_download'
      } else if (summary.needsHrDecision === true) {
        replyTriageState = 'needs_hr_decision'
      } else if (summary.hasUnansweredQuestion === true) {
        replyTriageState = 'needs_reply'
      } else if (
        hasVerifiedHistoryMessages &&
        replyTriageState === 'needs_reply' &&
        (summary.lastMessageSenderType === 'STAFF' || summary.lastMessageSenderType === 'SYSTEM')
      ) {
        replyTriageState = 'none'
      }

      const nextJobTitle = normalizeJobTitleToken(summary.jobTitle) ?? prev?.jobTitle ?? null
      const nextSenderType = summary.lastMessageSenderType ?? prev?.lastSenderType ?? null
      const nextCheckedMsgTimeMs = nextSeenTime ?? prev?.lastCheckedMsgTimeMs ?? null

      const nextRec: InboxThreadReconcileRecord = {
        platform,
        accountId: cleanAccount,
        uid: resolvedUid,
        ...(normalizeIdToken(summary.candidateRef) || prev?.candidateRef
          ? { candidateRef: normalizeIdToken(summary.candidateRef) ?? prev?.candidateRef ?? null }
          : {}),
        ...(normalizeIdToken(summary.sessionId) || prev?.sessionId
          ? { sessionId: normalizeIdToken(summary.sessionId) ?? prev?.sessionId ?? null }
          : {}),
        ...(normalizeIdToken(summary.jobId) || prev?.jobId
          ? { jobId: normalizeIdToken(summary.jobId) ?? prev?.jobId ?? null }
          : {}),
        ...(nextJobTitle ? { jobTitle: nextJobTitle } : {}),
        origin: prev?.origin ?? 'unknown',
        ...(nextSenderType ? { lastSenderType: nextSenderType } : {}),
        lastSeenMsgTimeMs: nextSeenTime,
        lastSeenMsgId: nextSeenId,
        lastHandledMsgTimeMs: prev?.lastHandledMsgTimeMs ?? null,
        lastHandledMsgId: prev?.lastHandledMsgId ?? null,
        attachmentState,
        ...(attachmentEvidence ? { attachmentEvidence } : {}),
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState,
        lastCheckedAtMs: ts,
        ...(nextCheckedMsgTimeMs != null ? { lastCheckedMsgTimeMs: nextCheckedMsgTimeMs } : {}),
        ...(historyVerifiedNoAttachmentMsgTimeMs != null
          ? { historyVerifiedNoAttachmentMsgTimeMs }
          : {}),
        ...(historyVerifiedNoAttachmentMsgId
          ? { historyVerifiedNoAttachmentMsgId }
          : {}),
        ...(historyVerifiedNoAttachmentMsgIds && historyVerifiedNoAttachmentMsgIds.length > 0
          ? { historyVerifiedNoAttachmentMsgIds }
          : {}),
        ...(prev?.lastMessageFingerprint ? { lastMessageFingerprint: prev.lastMessageFingerprint } : {}),
        ...(prev?.lastMessageType !== undefined ? { lastMessageType: prev.lastMessageType } : {}),
        ...(verifiedNoAttachmentFingerprint ? { verifiedNoAttachmentFingerprint } : {}),
        ...(attachmentVerificationRequired ? { attachmentVerificationRequired: true } : {}),
        ...(prev?.lastMessageFingerprint ? { lastVerifiedFingerprint: prev.lastMessageFingerprint } : {}),
        ...(prev?.downloadedAttachmentIds && prev.downloadedAttachmentIds.length > 0
          ? { downloadedAttachmentIds: prev.downloadedAttachmentIds }
          : {}),
        ...(prev?.downloadedAttachmentFingerprints && prev.downloadedAttachmentFingerprints.length > 0
          ? { downloadedAttachmentFingerprints: prev.downloadedAttachmentFingerprints }
          : {}),
        ...(() => {
          const isStillPending =
            attachmentState === 'pending_download' || attachmentState === 'pending_accept'
          if (!isStillPending) return {}
          const mergedPendingIds = [
            ...new Set([...prevUnarchivedPendingIds, ...unarchivedValidAttIds])
          ].slice(-30)
          const pendingTime =
            unarchivedValidAttIds.length > 0 && incomingLatestTime !== null
              ? Math.max(prev?.pendingAttachmentMsgTimeMs ?? 0, incomingLatestTime)
              : (prev?.pendingAttachmentMsgTimeMs ?? null)
          const pendingId =
            unarchivedValidAttIds.length > 0 && incomingLatestId
              ? incomingLatestId
              : (prev?.pendingAttachmentMsgId ?? null)
          return {
            ...(mergedPendingIds.length > 0 ? { pendingAttachmentIds: mergedPendingIds } : {}),
            ...(pendingTime != null ? { pendingAttachmentMsgTimeMs: pendingTime } : {}),
            ...(pendingId ? { pendingAttachmentMsgId: pendingId } : {}),
            ...(prev?.pendingAttachmentFingerprint
              ? { pendingAttachmentFingerprint: prev.pendingAttachmentFingerprint }
              : {})
          }
        })(),
        ...(prev?.ownPlatformAccountId || (!ownAccountMismatch && summaryOwnAcct)
          ? { ownPlatformAccountId: prev?.ownPlatformAccountId ?? summaryOwnAcct ?? null }
          : {}),
        recordVersion: (prev?.recordVersion ?? 0) + 1,
        updatedAtMs: ts
      }
      state.threads[key] = nextRec
      return nextRec
    })
  }

  async markAttachmentPendingDownload(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    nowMs?: number
  ): Promise<InboxThreadReconcileRecord | null> {
    const rawToken = normalizeIdToken(uidOrAlias)
    if (!rawToken) return null
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const resolvedUid =
        state.aliases[buildInboxAliasKey(platform, cleanAccount, rawToken)]?.uid ?? rawToken
      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      const nextRec: InboxThreadReconcileRecord = {
        platform,
        accountId: cleanAccount,
        uid: resolvedUid,
        ...(prev?.candidateRef ? { candidateRef: prev.candidateRef } : {}),
        ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
        ...(prev?.jobId ? { jobId: prev.jobId } : {}),
        ...(prev?.jobTitle ? { jobTitle: prev.jobTitle } : {}),
        origin: prev?.origin ?? 'unknown',
        ...(prev?.lastSenderType ? { lastSenderType: prev.lastSenderType } : {}),
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? null,
        lastSeenMsgId: prev?.lastSeenMsgId ?? null,
        lastHandledMsgTimeMs: prev?.lastHandledMsgTimeMs ?? null,
        lastHandledMsgId: prev?.lastHandledMsgId ?? null,
        attachmentState: 'pending_download',
        attachmentEvidence: prev?.attachmentEvidence ?? 'accept',
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState: 'needs_download',
        lastCheckedAtMs: ts,
        ...(prev?.lastCheckedMsgTimeMs != null
          ? { lastCheckedMsgTimeMs: prev.lastCheckedMsgTimeMs }
          : {}),
        updatedAtMs: ts
      }
      state.threads[key] = nextRec
      return nextRec
    })
  }

  async markAttachmentVerified(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    sha256?: string | null,
    nowMs?: number,
    meta?: {
      attachmentId?: string | null
      messageFingerprint?: string | null
      aliases?: readonly (string | null | undefined)[]
      archivedAtMs?: number | null
      isHistoricalReplay?: boolean
    }
  ): Promise<InboxThreadReconcileRecord | null> {
    const rawToken = normalizeIdToken(uidOrAlias)
    const extraAliases = (meta?.aliases ?? [])
      .map((a) => normalizeIdToken(a))
      .filter((a): a is string => Boolean(a))
    const allTokens = [...new Set([...(rawToken ? [rawToken] : []), ...extraAliases])]
    if (allTokens.length === 0) return null
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)

      const candidateThreads: Array<{ uid: string; key: string; rec: InboxThreadReconcileRecord }> = []
      const seenUids = new Set<string>()
      const considerUid = (candUid: string | null) => {
        if (!candUid || seenUids.has(candUid)) return
        seenUids.add(candUid)
        const key = buildInboxThreadKey(platform, cleanAccount, candUid)
        const rec = state.threads[key]
        if (rec) candidateThreads.push({ uid: candUid, key, rec })
      }
      for (const tok of allTokens) {
        const aliased = state.aliases[buildInboxAliasKey(platform, cleanAccount, tok)]?.uid ?? null
        considerUid(aliased)
        considerUid(tok)
      }

      const isRealImThread = (rec: InboxThreadReconcileRecord): boolean =>
        rec.lastSeenMsgTimeMs != null || Boolean(rec.sessionId) || rec.origin !== 'unknown'
      candidateThreads.sort((a, b) => {
        const aReal = isRealImThread(a.rec) ? 1 : 0
        const bReal = isRealImThread(b.rec) ? 1 : 0
        if (bReal !== aReal) return bReal - aReal
        const aSeen = a.rec.lastSeenMsgTimeMs ?? 0
        const bSeen = b.rec.lastSeenMsgTimeMs ?? 0
        if (bSeen !== aSeen) return bSeen - aSeen
        return (b.rec.recordVersion ?? 0) - (a.rec.recordVersion ?? 0)
      })

      const primaryMatch = candidateThreads[0] ?? null
      const resolvedUid =
        primaryMatch?.uid ??
        (rawToken ? (state.aliases[buildInboxAliasKey(platform, cleanAccount, rawToken)]?.uid ?? rawToken) : allTokens[0]!)
      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]

      const orphanShells = candidateThreads.filter(
        (c) =>
          c.uid !== resolvedUid &&
          !isRealImThread(c.rec) &&
          c.rec.attachmentState === 'downloaded_verified'
      )
      const orphanUidSet = new Set<string>(orphanShells.map((o) => o.uid))
      for (const orphan of orphanShells) {
        delete state.threads[orphan.key]
      }
      for (const tok of allTokens) {
        if (
          this.canBindAliasToUid(state, platform, cleanAccount, tok, resolvedUid, orphanUidSet)
        ) {
          state.aliases[buildInboxAliasKey(platform, cleanAccount, tok)] = {
            uid: resolvedUid,
            updatedAtMs: ts
          }
        }
      }

      const validSha =
        isValidSha256(sha256) ??
        orphanShells.map((o) => o.rec.verifiedAttachmentSha256).find(Boolean) ??
        prev?.verifiedAttachmentSha256 ??
        null
      const stillNeedsReply =
        prev?.replyTriageState === 'needs_reply' || prev?.replyTriageState === 'needs_hr_decision'
      const attId = normalizeIdToken(meta?.attachmentId)
      const downloadedAttachmentIds = [
        ...new Set([
          ...(prev?.downloadedAttachmentIds ?? []),
          ...orphanShells.flatMap((o) => o.rec.downloadedAttachmentIds ?? []),
          ...(attId ? [attId] : [])
        ])
      ].slice(-30)
      const remainingPendingIds = (prev?.pendingAttachmentIds ?? []).filter(
        (id) => !downloadedAttachmentIds.includes(id)
      )
      const prevWasPending =
        prev?.attachmentState === 'pending_download' || prev?.attachmentState === 'pending_accept'
      const prevPendingTimeMs = prev?.pendingAttachmentMsgTimeMs ?? prev?.lastSeenMsgTimeMs ?? null
      const metaArchivedAtMs =
        typeof meta?.archivedAtMs === 'number' &&
        Number.isFinite(meta.archivedAtMs) &&
        meta.archivedAtMs > 0
          ? meta.archivedAtMs
          : null
      const explicitlySatisfiedSolePendingId = Boolean(
        attId &&
          (prev?.pendingAttachmentIds ?? []).includes(attId) &&
          remainingPendingIds.length === 0
      )
      const hasNewerUnresolvedPending = Boolean(
        prevWasPending &&
          (remainingPendingIds.length > 0 ||
            (meta?.isHistoricalReplay === true &&
              !explicitlySatisfiedSolePendingId &&
              (prev?.attachmentState === 'pending_accept' ||
                prevPendingTimeMs === null ||
                metaArchivedAtMs === null ||
                prevPendingTimeMs > metaArchivedAtMs)) ||
            (!explicitlySatisfiedSolePendingId &&
              metaArchivedAtMs !== null &&
              prevPendingTimeMs !== null &&
              prevPendingTimeMs > metaArchivedAtMs + 60_000))
      )
      // Item #720 P1-3: Never stamp newer pending attachment B's fingerprint into downloadedAttachmentFingerprints
      // when only re-reading/verifying older archived attachment A!
      const msgFp = hasNewerUnresolvedPending
        ? normalizeIdToken(meta?.messageFingerprint)
        : (normalizeIdToken(meta?.messageFingerprint) ?? prev?.lastMessageFingerprint ?? null)
      const downloadedAttachmentFingerprints = [
        ...new Set([
          ...(prev?.downloadedAttachmentFingerprints ?? []),
          ...orphanShells.flatMap((o) => o.rec.downloadedAttachmentFingerprints ?? []),
          ...(msgFp ? [msgFp] : [])
        ])
      ].slice(-30)
      const nextAttachmentState: InboxAttachmentState = hasNewerUnresolvedPending
        ? prev!.attachmentState
        : 'downloaded_verified'
      const nextReplyTriageState: InboxReplyTriageState = hasNewerUnresolvedPending
        ? prev!.replyTriageState
        : stillNeedsReply
          ? prev!.replyTriageState
          : 'handled'
      const nextRec: InboxThreadReconcileRecord = {
        platform,
        accountId: cleanAccount,
        uid: resolvedUid,
        ...(prev?.candidateRef ? { candidateRef: prev.candidateRef } : {}),
        ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
        ...(prev?.jobId ? { jobId: prev.jobId } : {}),
        ...(prev?.jobTitle ? { jobTitle: prev.jobTitle } : {}),
        origin: prev?.origin ?? 'unknown',
        ...(prev?.lastSenderType ? { lastSenderType: prev.lastSenderType } : {}),
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? null,
        lastSeenMsgId: prev?.lastSeenMsgId ?? null,
        lastHandledMsgTimeMs:
          hasNewerUnresolvedPending || stillNeedsReply
            ? (prev?.lastHandledMsgTimeMs ?? null)
            : Math.max(prev?.lastHandledMsgTimeMs ?? 0, prev?.lastSeenMsgTimeMs ?? ts),
        lastHandledMsgId:
          hasNewerUnresolvedPending || stillNeedsReply
            ? (prev?.lastHandledMsgId ?? null)
            : (prev?.lastSeenMsgId ?? prev?.lastHandledMsgId ?? null),
        attachmentState: nextAttachmentState,
        ...(prev?.attachmentEvidence ? { attachmentEvidence: prev.attachmentEvidence } : {}),
        ...(hasNewerUnresolvedPending && prev?.attachmentVerificationRequired
          ? { attachmentVerificationRequired: true }
          : {}),
        ...(validSha ? { verifiedAttachmentSha256: validSha } : {}),
        replyTriageState: nextReplyTriageState,
        lastCheckedAtMs: ts,
        ...(prev?.lastCheckedMsgTimeMs != null
          ? { lastCheckedMsgTimeMs: prev.lastCheckedMsgTimeMs }
          : {}),
        ...(prev?.historyVerifiedNoAttachmentMsgTimeMs != null
          ? { historyVerifiedNoAttachmentMsgTimeMs: prev.historyVerifiedNoAttachmentMsgTimeMs }
          : {}),
        ...(prev?.historyVerifiedNoAttachmentMsgId
          ? { historyVerifiedNoAttachmentMsgId: prev.historyVerifiedNoAttachmentMsgId }
          : {}),
        ...(prev?.historyVerifiedNoAttachmentMsgIds && prev.historyVerifiedNoAttachmentMsgIds.length > 0
          ? { historyVerifiedNoAttachmentMsgIds: prev.historyVerifiedNoAttachmentMsgIds }
          : {}),
        ...(prev?.lastMessageFingerprint ? { lastMessageFingerprint: prev.lastMessageFingerprint } : {}),
        ...(prev?.lastMessageType !== undefined ? { lastMessageType: prev.lastMessageType } : {}),
        ...(prev?.verifiedNoAttachmentFingerprint
          ? { verifiedNoAttachmentFingerprint: prev.verifiedNoAttachmentFingerprint }
          : {}),
        ...(downloadedAttachmentIds.length > 0 ? { downloadedAttachmentIds } : {}),
        ...(downloadedAttachmentFingerprints.length > 0 ? { downloadedAttachmentFingerprints } : {}),
        ...(hasNewerUnresolvedPending && remainingPendingIds.length > 0
          ? { pendingAttachmentIds: remainingPendingIds }
          : {}),
        ...(hasNewerUnresolvedPending && prev?.pendingAttachmentMsgTimeMs != null
          ? { pendingAttachmentMsgTimeMs: prev.pendingAttachmentMsgTimeMs }
          : {}),
        ...(hasNewerUnresolvedPending && prev?.pendingAttachmentMsgId
          ? { pendingAttachmentMsgId: prev.pendingAttachmentMsgId }
          : {}),
        ...(hasNewerUnresolvedPending && prev?.pendingAttachmentFingerprint
          ? { pendingAttachmentFingerprint: prev.pendingAttachmentFingerprint }
          : {}),
        ...(prev?.ownPlatformAccountId ? { ownPlatformAccountId: prev.ownPlatformAccountId } : {}),
        recordVersion: (prev?.recordVersion ?? 0) + 1,
        updatedAtMs: ts
      }
      state.threads[key] = nextRec
      return nextRec
    })
  }

  /**
   * Reconciles already-verified talent-pool attachments and any historical phantom orphan verified
   * shells back into canonical IM threads (all 4 platforms). Strictly preserves `pending_download`
   * when a candidate has a newer message after `archivedAtMs` so new/updated PDFs are NEVER missed.
   */
  async reconcileVerifiedAttachmentsFromLedger(
    platform: PlatformId,
    accountId: string | null | undefined,
    verifiedEntries: readonly VerifiedLedgerAttachmentReconcileInput[],
    nowMs?: number,
    options?: {
      /** Item #720 R6-P1-3: Authoritative persistent ownership validator (e.g. from TalentPoolStore) so stale persisted aliases pointing to a DIFFERENT candidate Y are pruned and NEVER followed onto Y's thread! */
      isAliasAllowed?: (alias: string, targetUid: string) => boolean
    }
  ): Promise<{ healedThreads: number; mergedOrphans: number }> {
    if (verifiedEntries.length === 0) return { healedThreads: 0, mergedOrphans: 0 }
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const isRealImThread = (rec: InboxThreadReconcileRecord): boolean =>
        rec.lastSeenMsgTimeMs != null || Boolean(rec.sessionId) || rec.origin !== 'unknown'

      let healedThreads = 0
      let mergedOrphans = 0

      // Pre-index all authoritative canonical owners across this reconciliation batch
      const batchCanonicalByToken = new Map<string, string>()
      for (const entry of verifiedEntries) {
        const canon = normalizeIdToken(entry.canonicalUid)
        if (!canon) continue
        batchCanonicalByToken.set(canon, canon)
        for (const a of entry.aliases ?? []) {
          const cleanA = normalizeIdToken(a)
          if (cleanA && !batchCanonicalByToken.has(cleanA)) {
            batchCanonicalByToken.set(cleanA, canon)
          }
        }
      }

      for (const entry of verifiedEntries) {
        const allTokens = [
          ...new Set(
            [entry.canonicalUid, ...(entry.aliases ?? [])]
              .map((t) => normalizeIdToken(t))
              .filter((t): t is string => Boolean(t))
          )
        ]
        if (allTokens.length === 0) continue
        const authoritativeTokenSet = new Set<string>(allTokens)
        const entryCanon = normalizeIdToken(entry.canonicalUid) ?? allTokens[0]!

        const matchedThreads: Array<{ uid: string; key: string; rec: InboxThreadReconcileRecord }> = []
        const seenUids = new Set<string>()
        const considerUid = (candUid: string | null) => {
          if (!candUid || seenUids.has(candUid)) return
          seenUids.add(candUid)
          const tKey = buildInboxThreadKey(platform, cleanAccount, candUid)
          const rec = state.threads[tKey]
          if (rec) matchedThreads.push({ uid: candUid, key: tKey, rec })
        }
        for (const tok of allTokens) {
          const aliasKey = buildInboxAliasKey(platform, cleanAccount, tok)
          const aliased = state.aliases[aliasKey]?.uid ?? null
          if (aliased) {
            const rejectedByAuthoritativeOwner = Boolean(
              (options?.isAliasAllowed && !options.isAliasAllowed(tok, aliased)) ||
                (batchCanonicalByToken.get(aliased) &&
                  batchCanonicalByToken.get(aliased) !== entryCanon) ||
                (!authoritativeTokenSet.has(aliased) &&
                  /^\d{5,}$/.test(entryCanon) &&
                  /^\d{5,}$/.test(aliased) &&
                  aliased !== entryCanon)
            )
            if (rejectedByAuthoritativeOwner) {
              // Actively prune stale alias that conflicts with authoritative TalentPool ownership!
              delete state.aliases[aliasKey]
              const staleThread = state.threads[buildInboxThreadKey(platform, cleanAccount, aliased)]
              if (staleThread && staleThread.candidateRef === tok) {
                state.threads[buildInboxThreadKey(platform, cleanAccount, aliased)] = {
                  ...staleThread,
                  candidateRef: null
                }
              }
            } else {
              considerUid(aliased)
            }
          }
          considerUid(tok)
        }
        if (matchedThreads.length === 0) continue

        matchedThreads.sort((a, b) => {
          const aReal = isRealImThread(a.rec) ? 1 : 0
          const bReal = isRealImThread(b.rec) ? 1 : 0
          if (bReal !== aReal) return bReal - aReal
          const aSeen = a.rec.lastSeenMsgTimeMs ?? 0
          const bSeen = b.rec.lastSeenMsgTimeMs ?? 0
          if (bSeen !== aSeen) return bSeen - aSeen
          return (b.rec.recordVersion ?? 0) - (a.rec.recordVersion ?? 0)
        })

        const primary = matchedThreads[0]!
        if (!isRealImThread(primary.rec)) continue

        const orphans = matchedThreads.filter(
          (m) =>
            m.uid !== primary.uid &&
            !isRealImThread(m.rec) &&
            m.rec.attachmentState === 'downloaded_verified'
        )
        const target = primary.rec
        const entryAttIds = (entry.attachmentIds ?? [])
          .map((id) => normalizeIdToken(id))
          .filter((id): id is string => Boolean(id))
        const mergedAttIds = [
          ...new Set([
            ...(target.downloadedAttachmentIds ?? []),
            ...orphans.flatMap((o) => o.rec.downloadedAttachmentIds ?? []),
            ...entryAttIds
          ])
        ].slice(-30)
        const mergedFps = [
          ...new Set([
            ...(target.downloadedAttachmentFingerprints ?? []),
            ...orphans.flatMap((o) => o.rec.downloadedAttachmentFingerprints ?? [])
          ])
        ].slice(-30)
        const validSha =
          isValidSha256(entry.sha256) ??
          orphans.map((o) => o.rec.verifiedAttachmentSha256).find(Boolean) ??
          target.verifiedAttachmentSha256 ??
          null

        const archMs =
          typeof entry.archivedAtMs === 'number' &&
          Number.isFinite(entry.archivedAtMs) &&
          entry.archivedAtMs > 0
            ? entry.archivedAtMs
            : null
        const seenMs = target.lastSeenMsgTimeMs
        const unarchivedTargetPendingIds = (target.pendingAttachmentIds ?? []).filter(
          (id) => !mergedAttIds.includes(id)
        )
        const isStaffOrSystemTail =
          target.lastSenderType === 'STAFF' || target.lastSenderType === 'SYSTEM'
        const pendingAttTimeBlocked =
          !isStaffOrSystemTail &&
          target.pendingAttachmentMsgTimeMs != null &&
          (archMs === null || target.pendingAttachmentMsgTimeMs > archMs)
        const canSettlePending =
          target.attachmentState === 'pending_download' &&
          unarchivedTargetPendingIds.length === 0 &&
          !pendingAttTimeBlocked &&
          ((seenMs !== null && archMs !== null && seenMs <= archMs) ||
            (seenMs === null && orphans.length > 0) ||
            (archMs !== null &&
              (target.lastSenderType === 'STAFF' || target.lastSenderType === 'SYSTEM')))

        const hadNewAliases = allTokens.some(
          (tok) =>
            tok !== primary.uid &&
            state.aliases[buildInboxAliasKey(platform, cleanAccount, tok)]?.uid !== primary.uid
        )
        const attIdsChanged = mergedAttIds.length !== (target.downloadedAttachmentIds?.length ?? 0)
        const fpsChanged = mergedFps.length !== (target.downloadedAttachmentFingerprints?.length ?? 0)
        const shaChanged = Boolean(validSha && validSha !== target.verifiedAttachmentSha256)

        if (!canSettlePending && orphans.length === 0 && !hadNewAliases && !attIdsChanged && !fpsChanged && !shaChanged) {
          continue
        }

        const orphanUidSet = new Set<string>(orphans.map((o) => o.uid))
        for (const orphan of orphans) {
          delete state.threads[orphan.key]
          mergedOrphans += 1
        }
        for (const tok of allTokens) {
          if (
            this.canBindAliasToUid(state, platform, cleanAccount, tok, primary.uid, orphanUidSet)
          ) {
            state.aliases[buildInboxAliasKey(platform, cleanAccount, tok)] = {
              uid: primary.uid,
              updatedAtMs: ts
            }
          }
        }

        const stillNeedsReply =
          target.replyTriageState === 'needs_reply' || target.replyTriageState === 'needs_hr_decision'
        const settledFps =
          canSettlePending && target.lastMessageFingerprint
            ? [...new Set([...mergedFps, target.lastMessageFingerprint])].slice(-30)
            : mergedFps

        state.threads[primary.key] = {
          ...target,
          ...(validSha ? { verifiedAttachmentSha256: validSha } : {}),
          ...(mergedAttIds.length > 0 ? { downloadedAttachmentIds: mergedAttIds } : {}),
          ...(settledFps.length > 0 ? { downloadedAttachmentFingerprints: settledFps } : {}),
          ...(canSettlePending
            ? {
                attachmentState: 'downloaded_verified',
                attachmentVerificationRequired: undefined,
                replyTriageState: stillNeedsReply ? target.replyTriageState : 'handled',
                lastHandledMsgTimeMs: stillNeedsReply
                  ? target.lastHandledMsgTimeMs
                  : Math.max(target.lastHandledMsgTimeMs ?? 0, seenMs ?? archMs ?? ts),
                lastHandledMsgId: stillNeedsReply
                  ? target.lastHandledMsgId
                  : (target.lastSeenMsgId ?? target.lastHandledMsgId ?? null)
              }
            : {}),
          recordVersion: (target.recordVersion ?? 0) + 1,
          updatedAtMs: ts
        }
        if (canSettlePending) healedThreads += 1
      }

      return { healedThreads, mergedOrphans }
    })
  }

  /**
   * Item #817 Knife 2 Fix 2: Settles `pending_download -> none` when a real (non-guard-skipped)
   * `recruit_channel_attachments` call explicitly confirms `ok: true, complete: true, attachments: []`
   * with zero attachment evidence.
   */
  async recordAttachmentsInspectionEmpty(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    nowMs?: number
  ): Promise<InboxThreadReconcileRecord | null> {
    const cleanAccount = normalizeAccountId(accountId)
    const token = normalizeIdToken(uidOrAlias)
    if (!token) return null
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const resolvedUid =
        state.aliases[buildInboxAliasKey(platform, cleanAccount, token)]?.uid ?? token
      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      if (!prev || prev.attachmentState !== 'pending_download') {
        return prev ? { ...prev } : null
      }
      const next: InboxThreadReconcileRecord = {
        ...prev,
        attachmentState: 'none',
        attachmentEvidence: null,
        attachmentVerificationRequired: false,
        pendingAttachmentIds: undefined,
        pendingAttachmentMsgTimeMs: null,
        historyVerifiedNoAttachmentMsgTimeMs: Math.max(
          prev.historyVerifiedNoAttachmentMsgTimeMs ?? 0,
          prev.lastSeenMsgTimeMs ?? ts
        ),
        replyTriageState: prev.replyTriageState === 'needs_download' ? 'none' : prev.replyTriageState,
        lastCheckedAtMs: ts,
        recordVersion: (prev.recordVersion ?? 0) + 1,
        updatedAtMs: ts
      }
      state.threads[key] = next
      return { ...next }
    })
  }

  /**
   * Item #817 Knife 2 Fix 4: Silently settles eligible >7d historical ghost `pending_download`
   * threads to `stale_unrecoverable`. Any future new candidate message automatically re-wakes them.
   */
  async markThreadsStaleUnrecoverable(
    platform: PlatformId,
    accountId: string | null | undefined,
    uids: readonly string[],
    opts: { nowMs?: number; reason?: string } = {}
  ): Promise<number> {
    const cleanAccount = normalizeAccountId(accountId)
    const cleanUids = [...new Set(uids.map((u) => u.trim()).filter(Boolean))]
    if (cleanUids.length === 0) return 0
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = opts.nowMs ?? defaultNowMs
      let settled = 0
      for (const token of cleanUids) {
        const resolvedUid =
          state.aliases[buildInboxAliasKey(platform, cleanAccount, token)]?.uid ?? token
        const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
        const prev = state.threads[key]
        if (!prev || prev.attachmentState !== 'pending_download') continue
        state.threads[key] = {
          ...prev,
          attachmentState: 'stale_unrecoverable',
          attachmentVerificationRequired: false,
          replyTriageState: prev.replyTriageState === 'needs_download' ? 'stale_archived' : prev.replyTriageState,
          staleArchivedAtMs: ts,
          recordVersion: (prev.recordVersion ?? 0) + 1,
          updatedAtMs: ts
        }
        settled += 1
      }
      return settled
    })
  }

  async markHandled(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    opts: {
      throughMsgId?: string | null
      throughMsgTimeMs?: number | null
      replyTriageState?: 'handled' | 'declined'
      nowMs?: number
    } = {}
  ): Promise<InboxThreadReconcileRecord | null> {
    const rawToken = normalizeIdToken(uidOrAlias)
    if (!rawToken) return null
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = opts.nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const resolvedUid =
        state.aliases[buildInboxAliasKey(platform, cleanAccount, rawToken)]?.uid ?? rawToken
      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      const throughTime =
        typeof opts.throughMsgTimeMs === 'number' && Number.isFinite(opts.throughMsgTimeMs) && opts.throughMsgTimeMs > 0
          ? opts.throughMsgTimeMs
          : (prev?.lastSeenMsgTimeMs ?? ts)
      const throughId = normalizeIdToken(opts.throughMsgId) ?? prev?.lastSeenMsgId ?? prev?.lastHandledMsgId ?? null
      const nextRec: InboxThreadReconcileRecord = {
        platform,
        accountId: cleanAccount,
        uid: resolvedUid,
        ...(prev?.candidateRef ? { candidateRef: prev.candidateRef } : {}),
        ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
        ...(prev?.jobId ? { jobId: prev.jobId } : {}),
        ...(prev?.jobTitle ? { jobTitle: prev.jobTitle } : {}),
        origin: prev?.origin ?? 'unknown',
        ...(prev?.lastSenderType ? { lastSenderType: prev.lastSenderType } : {}),
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? throughTime,
        lastSeenMsgId: prev?.lastSeenMsgId ?? throughId,
        lastHandledMsgTimeMs: Math.max(prev?.lastHandledMsgTimeMs ?? 0, throughTime),
        lastHandledMsgId: throughId,
        attachmentState: prev?.attachmentState ?? 'none',
        ...(prev?.attachmentEvidence ? { attachmentEvidence: prev.attachmentEvidence } : {}),
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState: opts.replyTriageState ?? 'handled',
        lastCheckedAtMs: ts,
        ...(prev?.lastCheckedMsgTimeMs != null
          ? { lastCheckedMsgTimeMs: prev.lastCheckedMsgTimeMs }
          : {}),
        ...(prev?.historyVerifiedNoAttachmentMsgTimeMs != null
          ? { historyVerifiedNoAttachmentMsgTimeMs: prev.historyVerifiedNoAttachmentMsgTimeMs }
          : {}),
        updatedAtMs: ts
      }
      state.threads[key] = nextRec
      return nextRec
    })
  }

  async hasUnresolvedItems(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string
  ): Promise<{
    unresolved: boolean
    reason?: 'pending_attachment' | 'needs_reply' | 'needs_hr_decision'
  }> {
    const rec = await this.getThread(platform, accountId, uidOrAlias)
    if (!rec) return { unresolved: false }
    if (rec.attachmentState === 'pending_accept' || rec.attachmentState === 'pending_download') {
      return { unresolved: true, reason: 'pending_attachment' }
    }
    if (rec.replyTriageState === 'needs_hr_decision') {
      return { unresolved: true, reason: 'needs_hr_decision' }
    }
    if (rec.replyTriageState === 'needs_reply') {
      return { unresolved: true, reason: 'needs_reply' }
    }
    return { unresolved: false }
  }

  async getOfflineJobState(
    platform: PlatformId,
    accountId: string | null | undefined,
    jobId: string
  ): Promise<OfflineJobArchiveRecord | null> {
    const cleanJobId = normalizeIdToken(jobId)
    if (!cleanJobId) return null
    const state = await this.load()
    const key = buildOfflineJobKey(platform, accountId, cleanJobId)
    return state.offlineJobs?.[key] ?? null
  }

  async listOfflineJobStatesForSlot(
    platform: PlatformId,
    accountId?: string | null
  ): Promise<Map<string, OfflineJobArchiveRecord>> {
    const state = await this.load()
    const cleanAccount = normalizeAccountId(accountId)
    const prefix = `${platform}:${cleanAccount}:`
    const out = new Map<string, OfflineJobArchiveRecord>()
    if (!state.offlineJobs) return out
    for (const [key, rec] of Object.entries(state.offlineJobs)) {
      if (key.startsWith(prefix)) {
        out.set(rec.jobId, rec)
      }
    }
    return out
  }

  async setOfflineJobArchiveStates(
    platform: PlatformId,
    accountId: string | null | undefined,
    entries: ReadonlyArray<{
      jobId: string
      jobTitle?: string | null
      archiveState: OfflineJobArchiveState
      confirmedByUser?: boolean
      reason?: string | null
    }>,
    nowMs?: number
  ): Promise<OfflineJobArchiveRecord[]> {
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      if (!state.offlineJobs) state.offlineJobs = {}
      const updated: OfflineJobArchiveRecord[] = []
      for (const entry of entries) {
        const cleanJobId = normalizeIdToken(entry.jobId)
        if (!cleanJobId || !VALID_OFFLINE_JOB_STATES.has(entry.archiveState)) continue
        const key = buildOfflineJobKey(platform, cleanAccount, cleanJobId)
        const prev = state.offlineJobs[key]
        const nextTitle = normalizeJobTitleToken(entry.jobTitle) ?? prev?.jobTitle ?? null
        const nextReason = normalizeShortReason(entry.reason) ?? prev?.reason ?? null
        const rec: OfflineJobArchiveRecord = {
          platform,
          accountId: cleanAccount,
          jobId: cleanJobId,
          ...(nextTitle ? { jobTitle: nextTitle } : {}),
          archiveState: entry.archiveState,
          updatedAtMs: ts,
          ...(entry.confirmedByUser !== undefined
            ? { confirmedByUser: entry.confirmedByUser }
            : prev?.confirmedByUser !== undefined
              ? { confirmedByUser: prev.confirmedByUser }
              : {}),
          ...(nextReason ? { reason: nextReason } : {})
        }
        state.offlineJobs[key] = rec
        updated.push(rec)
      }
      return updated
    })
  }

  /**
   * Step 2: Marks historical unanswered threads `stale_archived` with a watermark so future
   * reconcile sweeps skip them cleanly while automatically waking up if the candidate replies again.
   */
  async markThreadsStaleArchived(
    platform: PlatformId,
    accountId: string | null | undefined,
    uids: readonly string[],
    opts: { nowMs?: number; reason?: string } = {}
  ): Promise<number> {
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = opts.nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      let settled = 0
      for (const rawUid of uids) {
        const cleanUid = normalizeIdToken(rawUid)
        if (!cleanUid) continue
        const resolvedUid =
          state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanUid)]?.uid ?? cleanUid
        const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
        const prev = state.threads[key]
        if (!prev) continue
        const watermark = Math.max(prev.lastSeenMsgTimeMs ?? 0, prev.updatedAtMs ?? 0, ts)
        state.threads[key] = {
          ...prev,
          replyTriageState: 'stale_archived',
          lastHandledMsgTimeMs: Math.max(prev.lastHandledMsgTimeMs ?? 0, watermark),
          lastHandledMsgId: prev.lastSeenMsgId ?? prev.lastHandledMsgId ?? null,
          staleArchivedAtMs: ts,
          staleArchiveWatermarkMs: watermark,
          recordVersion: (prev.recordVersion ?? 0) + 1,
          updatedAtMs: ts
        }
        settled += 1
      }
      return settled
    })
  }

  /**
   * Step 2: Records a cross-round unrecoverable history/accept error (deduped within 5 minutes).
   * Automatically settles stale ghost pending attachments (>14d + >=2 failures, or BOSS pending_accept
   * >7d + >=3 failures) into `stale_unrecoverable` so they never loop again unless a new message arrives.
   */
  async recordHistoryUnavailable(
    platform: PlatformId,
    accountId: string | null | undefined,
    uidOrAlias: string,
    errorCode: string,
    nowMs?: number
  ): Promise<{
    thread: InboxThreadReconcileRecord | null
    settledAsStaleUnrecoverable: boolean
    reason: string | null
  }> {
    const cleanToken = normalizeIdToken(uidOrAlias)
    const cleanCode = normalizeIdToken(errorCode)
    if (!cleanToken || !cleanCode) {
      return { thread: null, settledAsStaleUnrecoverable: false, reason: null }
    }
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const resolvedUid =
        state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanToken)]?.uid ?? cleanToken
      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      if (!prev) {
        return { thread: null, settledAsStaleUnrecoverable: false, reason: null }
      }
      if (prev.attachmentState === 'stale_unrecoverable') {
        return {
          thread: prev,
          settledAsStaleUnrecoverable: false,
          reason: prev.staleUnrecoverableReason ?? null
        }
      }
      const lastFailMs = prev.lastHistoryUnavailableAtMs ?? 0
      const withinDedupWindow = lastFailMs > 0 && ts - lastFailMs < UNAVAILABLE_DEDUP_WINDOW_MS
      const nextCount = withinDedupWindow
        ? Math.max(1, prev.historyUnavailableCount ?? 1)
        : (prev.historyUnavailableCount ?? 0) + 1

      const candidateRec: InboxThreadReconcileRecord = {
        ...prev,
        historyUnavailableCount: nextCount,
        lastHistoryUnavailableAtMs: ts,
        lastHistoryUnavailableCode: cleanCode,
        lastCheckedAtMs: ts,
        recordVersion: (prev.recordVersion ?? 0) + 1,
        updatedAtMs: ts
      }

      const evalRes = evaluateGhostAttachmentSettlement(candidateRec, ts)
      if (evalRes.shouldSettle) {
        const settledRec: InboxThreadReconcileRecord = {
          ...candidateRec,
          attachmentState: 'stale_unrecoverable',
          replyTriageState: 'handled',
          pendingAttachmentIds: undefined,
          pendingAttachmentMsgTimeMs: null,
          pendingAttachmentMsgId: null,
          pendingAttachmentFingerprint: null,
          staleUnrecoverableReason: normalizeShortReason(evalRes.reason) ?? 'stale_unrecoverable'
        }
        state.threads[key] = settledRec
        return {
          thread: settledRec,
          settledAsStaleUnrecoverable: true,
          reason: evalRes.reason
        }
      }

      state.threads[key] = candidateRec
      return {
        thread: candidateRec,
        settledAsStaleUnrecoverable: false,
        reason: null
      }
    })
  }
}

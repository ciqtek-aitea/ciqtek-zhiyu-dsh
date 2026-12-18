import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'

export type InboxAttachmentState =
  | 'none'
  | 'pending_accept'
  | 'pending_download'
  | 'downloaded_verified'

export type InboxReplyTriageState =
  | 'none'
  | 'needs_download'
  | 'needs_reply'
  | 'needs_hr_decision'
  | 'handled'
  | 'declined'

export interface InboxThreadReconcileRecord {
  platform: PlatformId
  accountId: string
  uid: string
  candidateRef?: string | null
  sessionId?: string | null
  jobId?: string | null
  origin?: 'recruiterInitiated' | 'candidateInitiated' | 'unknown'
  lastSeenMsgTimeMs: number | null
  lastSeenMsgId: string | null
  lastHandledMsgTimeMs: number | null
  lastHandledMsgId: string | null
  attachmentState: InboxAttachmentState
  verifiedAttachmentSha256?: string | null
  replyTriageState: InboxReplyTriageState
  lastCheckedAtMs: number
  updatedAtMs: number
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
}

export interface ObservedInboxThreadInput {
  uid?: string | null
  candidateRef?: string | null
  resumeNumber?: string | null
  sessionId?: string | null
  jobId?: string | null
  origin?: string | null
  lastMsgTimeMs?: number | null
  lastMsgId?: string | null
  unreadCount?: number | null
  hasAttachmentHint?: boolean
  pendingResumeAccept?: boolean
  lastSenderType?: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null
  needsHrDecision?: boolean
}

export interface HistoryInspectionSummary {
  candidateRef?: string | null
  resumeNumber?: string | null
  sessionId?: string | null
  jobId?: string | null
  latestMsgTimeMs?: number | null
  latestMsgId?: string | null
  hasPendingAttachment?: boolean
  pendingResumeAccept?: boolean
  hasUnansweredQuestion?: boolean
  needsHrDecision?: boolean
  candidateDeclined?: boolean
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
  'downloaded_verified'
])
const VALID_TRIAGE_STATES = new Set<InboxReplyTriageState>([
  'none',
  'needs_download',
  'needs_reply',
  'needs_hr_decision',
  'handled',
  'declined'
])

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
        origin: normalizeOrigin(rec.origin as string | undefined),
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
        ...(isValidSha256(rec.verifiedAttachmentSha256 as string | undefined)
          ? { verifiedAttachmentSha256: isValidSha256(rec.verifiedAttachmentSha256 as string | undefined) }
          : {}),
        replyTriageState,
        lastCheckedAtMs:
          typeof rec.lastCheckedAtMs === 'number' && Number.isFinite(rec.lastCheckedAtMs)
            ? rec.lastCheckedAtMs
            : 0,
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
    nowMs?: number
  ): Promise<Map<string, InboxThreadReconcileRecord>> {
    return this.runSerializedMutation((state, defaultNowMs) => {
      const ts = nowMs ?? defaultNowMs
      const cleanAccount = normalizeAccountId(accountId)
      const updated = new Map<string, InboxThreadReconcileRecord>()

      for (const item of items) {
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
        if (!resolvedUid) continue

        for (const alias of [rawRef, rawResume, rawSession]) {
          if (alias && alias !== resolvedUid) {
            state.aliases[buildInboxAliasKey(platform, cleanAccount, alias)] = {
              uid: resolvedUid,
              updatedAtMs: ts
            }
          }
        }

        const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
        const prev = state.threads[key]
        const nextSeenTime =
          typeof item.lastMsgTimeMs === 'number' && Number.isFinite(item.lastMsgTimeMs) && item.lastMsgTimeMs > 0
            ? Math.max(prev?.lastSeenMsgTimeMs ?? 0, item.lastMsgTimeMs)
            : (prev?.lastSeenMsgTimeMs ?? null)
        const nextSeenMsgId = normalizeIdToken(item.lastMsgId) ?? prev?.lastSeenMsgId ?? null

        let attachmentState: InboxAttachmentState = prev?.attachmentState ?? 'none'
        if (attachmentState !== 'downloaded_verified') {
          if (item.pendingResumeAccept === true) {
            attachmentState = 'pending_accept'
          } else if (item.hasAttachmentHint === true) {
            attachmentState = attachmentState === 'pending_accept' ? 'pending_accept' : 'pending_download'
          }
        }

        const lastHandledTime = prev?.lastHandledMsgTimeMs ?? null
        const lastHandledId = prev?.lastHandledMsgId ?? null
        const hasNewerMsgAfterHandled = Boolean(
          (nextSeenTime !== null && lastHandledTime !== null && nextSeenTime > lastHandledTime) ||
          (nextSeenMsgId !== null && lastHandledId !== null && nextSeenMsgId !== lastHandledId)
        )
        const hasUnread = typeof item.unreadCount === 'number' && item.unreadCount > 0
        const fromCandidate = item.lastSenderType !== 'STAFF'

        let replyTriageState: InboxReplyTriageState = prev?.replyTriageState ?? 'none'
        if (attachmentState === 'pending_accept' || attachmentState === 'pending_download') {
          replyTriageState = 'needs_download'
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

        const nextRec: InboxThreadReconcileRecord = {
          platform,
          accountId: cleanAccount,
          uid: resolvedUid,
          ...(rawRef || prev?.candidateRef ? { candidateRef: rawRef ?? prev?.candidateRef ?? null } : {}),
          ...(rawSession || prev?.sessionId ? { sessionId: rawSession ?? prev?.sessionId ?? null } : {}),
          ...(normalizeIdToken(item.jobId) || prev?.jobId
            ? { jobId: normalizeIdToken(item.jobId) ?? prev?.jobId ?? null }
            : {}),
          origin: item.origin ? normalizeOrigin(item.origin) : (prev?.origin ?? 'unknown'),
          lastSeenMsgTimeMs: nextSeenTime,
          lastSeenMsgId: nextSeenMsgId,
          lastHandledMsgTimeMs: lastHandledTime,
          lastHandledMsgId: lastHandledId,
          attachmentState,
          ...(prev?.verifiedAttachmentSha256
            ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
            : {}),
          replyTriageState,
          lastCheckedAtMs: prev?.lastCheckedAtMs ?? 0,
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
        if (cleanAlias && cleanAlias !== resolvedUid) {
          state.aliases[buildInboxAliasKey(platform, cleanAccount, cleanAlias)] = {
            uid: resolvedUid,
            updatedAtMs: ts
          }
        }
      }

      const key = buildInboxThreadKey(platform, cleanAccount, resolvedUid)
      const prev = state.threads[key]
      const nextSeenTime =
        typeof summary.latestMsgTimeMs === 'number' && Number.isFinite(summary.latestMsgTimeMs) && summary.latestMsgTimeMs > 0
          ? Math.max(prev?.lastSeenMsgTimeMs ?? 0, summary.latestMsgTimeMs)
          : (prev?.lastSeenMsgTimeMs ?? null)
      const nextSeenId = normalizeIdToken(summary.latestMsgId) ?? prev?.lastSeenMsgId ?? null

      let attachmentState: InboxAttachmentState = prev?.attachmentState ?? 'none'
      if (attachmentState !== 'downloaded_verified') {
        if (summary.pendingResumeAccept === true) {
          attachmentState = 'pending_accept'
        } else if (summary.hasPendingAttachment === true) {
          attachmentState = 'pending_download'
        }
      }

      let replyTriageState: InboxReplyTriageState = prev?.replyTriageState ?? 'none'
      if (summary.candidateDeclined === true) {
        replyTriageState = 'declined'
      } else if (attachmentState === 'pending_accept' || attachmentState === 'pending_download') {
        replyTriageState = 'needs_download'
      } else if (summary.needsHrDecision === true) {
        replyTriageState = 'needs_hr_decision'
      } else if (summary.hasUnansweredQuestion === true) {
        replyTriageState = 'needs_reply'
      }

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
        origin: prev?.origin ?? 'unknown',
        lastSeenMsgTimeMs: nextSeenTime,
        lastSeenMsgId: nextSeenId,
        lastHandledMsgTimeMs: prev?.lastHandledMsgTimeMs ?? null,
        lastHandledMsgId: prev?.lastHandledMsgId ?? null,
        attachmentState,
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState,
        lastCheckedAtMs: ts,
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
        origin: prev?.origin ?? 'unknown',
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? null,
        lastSeenMsgId: prev?.lastSeenMsgId ?? null,
        lastHandledMsgTimeMs: prev?.lastHandledMsgTimeMs ?? null,
        lastHandledMsgId: prev?.lastHandledMsgId ?? null,
        attachmentState: 'pending_download',
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState: 'needs_download',
        lastCheckedAtMs: ts,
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
      const validSha = isValidSha256(sha256) ?? prev?.verifiedAttachmentSha256 ?? null
      const stillNeedsReply =
        prev?.replyTriageState === 'needs_reply' || prev?.replyTriageState === 'needs_hr_decision'
      const nextRec: InboxThreadReconcileRecord = {
        platform,
        accountId: cleanAccount,
        uid: resolvedUid,
        ...(prev?.candidateRef ? { candidateRef: prev.candidateRef } : {}),
        ...(prev?.sessionId ? { sessionId: prev.sessionId } : {}),
        ...(prev?.jobId ? { jobId: prev.jobId } : {}),
        origin: prev?.origin ?? 'unknown',
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? null,
        lastSeenMsgId: prev?.lastSeenMsgId ?? null,
        lastHandledMsgTimeMs: stillNeedsReply
          ? (prev?.lastHandledMsgTimeMs ?? null)
          : Math.max(prev?.lastHandledMsgTimeMs ?? 0, prev?.lastSeenMsgTimeMs ?? ts),
        lastHandledMsgId: stillNeedsReply
          ? (prev?.lastHandledMsgId ?? null)
          : (prev?.lastSeenMsgId ?? prev?.lastHandledMsgId ?? null),
        attachmentState: 'downloaded_verified',
        ...(validSha ? { verifiedAttachmentSha256: validSha } : {}),
        replyTriageState: stillNeedsReply ? prev!.replyTriageState : 'handled',
        lastCheckedAtMs: ts,
        updatedAtMs: ts
      }
      state.threads[key] = nextRec
      return nextRec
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
        origin: prev?.origin ?? 'unknown',
        lastSeenMsgTimeMs: prev?.lastSeenMsgTimeMs ?? throughTime,
        lastSeenMsgId: prev?.lastSeenMsgId ?? throughId,
        lastHandledMsgTimeMs: Math.max(prev?.lastHandledMsgTimeMs ?? 0, throughTime),
        lastHandledMsgId: throughId,
        attachmentState: prev?.attachmentState ?? 'none',
        ...(prev?.verifiedAttachmentSha256
          ? { verifiedAttachmentSha256: prev.verifiedAttachmentSha256 }
          : {}),
        replyTriageState: opts.replyTriageState ?? 'handled',
        lastCheckedAtMs: ts,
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
}

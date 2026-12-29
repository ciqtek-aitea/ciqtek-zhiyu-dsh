import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  CandidateDecision,
  CandidateZhiyuScreeningSnapshot,
  CaptureBatchListResponse,
  CaptureBatchView,
  HistoricalStandardZhiyuStats,
  JobZhiyuConversionSummary,
  PlatformId,
  PushTransaction,
  ReviewCandidate,
  ScopedZhiyuConversionBreakdown,
  TalentPoolCandidateDetail,
  TalentPoolCandidateProfile,
  TalentPoolIndexEntry,
  TalentPoolListResponse,
  ZhiyuCandidateMatchMethod,
  ZhiyuRejectFeedbackSample,
  ZhiyuResultsSummaryResponse,
  ZhiyuReviewerFeedbackItem,
  ZhiyuScreeningStatus,
  ZhiyuSyncDegradedError,
  ZhiyuSyncResultsRequest,
  ZhiyuSyncResultsResponse
} from '../../shared/types.js'
import {
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeOptionalAccountId,
  parseCalibrationJobKey
} from '../../shared/calibration-scope.js'
import { isPushStateCompatibleWithJob } from '../../shared/push-timestamp.js'
import type { ConfigStore } from './config-store.js'
import { normalizeJobTitleForMatch } from './job-prompt-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import { ZhiyuClientError, type ZhiyuClient } from './zhiyu-client.js'

export const DEFAULT_ZHIYU_SYNC_TTL_MS = 5 * 60_000
export const DEFAULT_MAX_BATCHES_PER_SYNC = 25
export const DEFAULT_SYNC_CONCURRENCY = 3
const RECENT_BATCH_WINDOW_MS = 30 * 24 * 60 * 60_000
const STALE_TERMINAL_BATCH_MS = 14 * 24 * 60 * 60_000

const STATUS_PRIORITY: Record<ZhiyuScreeningStatus, number> = {
  interview: 4,
  hold: 3,
  reject: 2,
  pending: 1
}

const GENERIC_REJECT_FILLER_RE =
  /^(?:不合适|淘汰|pass|reject|rejected|否|不通过|待定|一般|暂不考虑|不需要|不符合|不匹配)$/i

interface CachedBatchRecord {
  batchId: string
  title: string | null
  platform: PlatformId | null
  businessDate: string | null
  fetchedAt: string
  candidateCount: number
  hasFeedback: boolean
  allTerminal: boolean
  ambiguousSkippedCount: number
}

interface ZhiyuScreeningCacheFile {
  version: 1
  updatedAt: string
  lastSyncAt: string | null
  lastAttemptAt: string | null
  lastError: ZhiyuSyncDegradedError | null
  batches: Record<string, CachedBatchRecord>
  /** Keyed by scoped `${platform}@${accountId}:${canonicalUid}#${batchId}` (legacy bare `${platform}:${uid}` read-compat) */
  byCandidateKey: Record<string, CandidateZhiyuScreeningSnapshot>
}

interface ParsedZhiyuCacheKey {
  platform: PlatformId | null
  accountId: string | null
  uid: string
  batchId: string | null
  isLegacyBare: boolean
}

function buildScopedZhiyuCacheKey(
  platform: PlatformId,
  accountId: string | null | undefined,
  uid: string,
  batchId: string
): string {
  return `${platform}@${normalizeAccountScopeId(accountId)}:${uid}#${batchId}`
}

function parseZhiyuCacheKey(rawKey: string): ParsedZhiyuCacheKey {
  const scopedWithBatch = /^(liepin|boss|zhilian|51job)@([^:]+):(.+)#([^#]+)$/.exec(rawKey)
  if (scopedWithBatch) {
    return {
      platform: scopedWithBatch[1] as PlatformId,
      accountId: scopedWithBatch[2]!.trim() || null,
      uid: scopedWithBatch[3]!.trim(),
      batchId: scopedWithBatch[4]!.trim() || null,
      isLegacyBare: false
    }
  }
  const scopedNoBatch = /^(liepin|boss|zhilian|51job)@([^:]+):(.+)$/.exec(rawKey)
  if (scopedNoBatch) {
    return {
      platform: scopedNoBatch[1] as PlatformId,
      accountId: scopedNoBatch[2]!.trim() || null,
      uid: scopedNoBatch[3]!.trim(),
      batchId: null,
      isLegacyBare: false
    }
  }
  const bare = /^(liepin|boss|zhilian|51job):(.+)$/.exec(rawKey)
  if (bare) {
    return {
      platform: bare[1] as PlatformId,
      accountId: null,
      uid: bare[2]!.trim(),
      batchId: null,
      isLegacyBare: true
    }
  }
  return {
    platform: null,
    accountId: null,
    uid: rawKey.trim(),
    batchId: null,
    isLegacyBare: true
  }
}

interface DiscoveredLocalCandidate {
  key: string
  platform: PlatformId
  accountId: string
  uid: string
  batchId: string
  aliases: Set<string>
  name: string
  normName: string
  jobKey: string | null
  jobTitle: string | null
  attributionStrength: 'tx' | 'push_origin' | 'cache' | 'pool_unique' | 'unattributed'
  recommendedJobTitle: string | null
  materialId: string | null
  currentTitle?: string
  company?: string
  experienceYears?: string
  aiDecision: CandidateDecision
  summarySnippet?: string
}

interface ResolvedCachedSnapshot {
  cacheKey: string
  platform: PlatformId
  accountId: string
  uid: string
  aliases: Set<string>
  batchId: string
  jobKey: string | null
  jobTitle: string | null
  poolEntry: TalentPoolIndexEntry | null
  snapshot: CandidateZhiyuScreeningSnapshot
}

interface DiscoveredPushedBatch {
  batchId: string
  platform: PlatformId | null
  jobTitles: Set<string>
  latestPushedAtMs: number
  candidates: DiscoveredLocalCandidate[]
}

export interface ZhiyuFeedbackSyncServiceOptions {
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  zhiyuClient: ZhiyuClient
  ttlMs?: number
  maxBatchesPerSync?: number
  concurrency?: number
  now?: () => number
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function cleanStr(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

/**
 * Strips raw mobile phone numbers and email addresses from business notes before caching or exposing.
 */
export function sanitizeZhiyuFeedbackNote(raw: unknown, maxLen = 500): string | null {
  if (typeof raw !== 'string') return null
  const sanitized = raw
    .replace(/(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g, '[已脱敏号码]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已脱敏邮箱]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!sanitized) return null
  return sanitized.length > maxLen ? `${sanitized.slice(0, maxLen)}…` : sanitized
}

export function normalizeZhiyuScreeningStatus(raw: unknown): ZhiyuScreeningStatus {
  const val = String(raw ?? '').trim().toLowerCase()
  if (val === 'interview' || val === 'pass' || val === 'approved' || val === '约面' || val === '面试') {
    return 'interview'
  }
  if (val === 'hold' || val === 'maybe' || val === '待定' || val === '暂定') {
    return 'hold'
  }
  if (val === 'reject' || val === 'rejected' || val === 'eliminated' || val === '不合适' || val === '淘汰') {
    return 'reject'
  }
  return 'pending'
}

export function aggregateZhiyuReviewerStatuses(
  reviewers: readonly ZhiyuReviewerFeedbackItem[]
): ZhiyuScreeningStatus {
  let best: ZhiyuScreeningStatus = 'pending'
  let bestPriority = 0
  for (const r of reviewers) {
    const p = STATUS_PRIORITY[r.status] ?? 1
    if (p > bestPriority) {
      bestPriority = p
      best = r.status
    }
  }
  return best
}

function normalizeNameForMatch(name: string | null | undefined): string {
  return String(name ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .trim()
    .toLowerCase()
}

function stripPlatformPrefix(rawUid: string, platform: PlatformId): string {
  const trimmed = rawUid.trim()
  const prefix = `${platform}:`
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, 0o700).catch(() => undefined)
  }
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  await ensureDir0700(path.dirname(filePath))
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  const body = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

function emptyCache(): ZhiyuScreeningCacheFile {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    lastSyncAt: null,
    lastAttemptAt: null,
    lastError: null,
    batches: {},
    byCandidateKey: {}
  }
}

/**
 * Deterministic 0-Token extractor for top business rejection reasons from Zhiyu reviewer notes.
 */
export function extractTopBusinessRejectReasons(
  notes: readonly string[],
  limit = 3
): Array<{ reason: string; count: number }> {
  const counts = new Map<string, { display: string; count: number }>()
  for (const rawNote of notes) {
    const clean = sanitizeZhiyuFeedbackNote(rawNote, 300)
    if (!clean) continue
    const clauses = clean
      .split(/[；;。！？!?\n]+|(?:\s*[,，]\s*)/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 3 && s.length <= 42 && !GENERIC_REJECT_FILLER_RE.test(s))
    const seenInNote = new Set<string>()
    for (const clause of clauses) {
      const key = clause.toLowerCase().replace(/\s+/g, '')
      if (!key || seenInNote.has(key)) continue
      seenInNote.add(key)
      const prev = counts.get(key)
      if (prev) {
        prev.count += 1
      } else {
        counts.set(key, { display: clause, count: 1 })
      }
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.display.length - b.display.length || a.display.localeCompare(b.display, 'zh-CN'))
    .slice(0, Math.max(0, limit))
    .map((entry) => ({ reason: entry.display, count: entry.count }))
}

export class ZhiyuFeedbackSyncService {
  private readonly configStore: ConfigStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly zhiyuClient: ZhiyuClient
  private readonly ttlMs: number
  private readonly maxBatchesPerSync: number
  private readonly concurrency: number
  private readonly now: () => number

  private cacheLoaded = false
  private cache: ZhiyuScreeningCacheFile = emptyCache()
  private writeQueue: Promise<void> = Promise.resolve()
  private inFlightSync: Promise<ZhiyuSyncResultsResponse> | null = null
  private inFlightWasForce = false
  private readonly fallbackProfileHistoryCache = new Map<
    string,
    {
      evaluatedJobTitles: string[]
      pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
    } | null
  >()

  constructor(options: ZhiyuFeedbackSyncServiceOptions) {
    this.configStore = options.configStore
    this.talentPoolStore = options.talentPoolStore
    this.zhiyuClient = options.zhiyuClient
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_ZHIYU_SYNC_TTL_MS)
    this.maxBatchesPerSync = Math.max(1, Math.min(50, options.maxBatchesPerSync ?? DEFAULT_MAX_BATCHES_PER_SYNC))
    this.concurrency = Math.max(1, Math.min(6, options.concurrency ?? DEFAULT_SYNC_CONCURRENCY))
    this.now = options.now ?? (() => Date.now())
  }

  getCachePath(): string {
    return path.join(this.configStore.getWorkbenchDir(), 'zhiyu-screening-cache.json')
  }

  getCacheUpdatedAt(): string | null {
    return this.cacheLoaded ? this.cache.updatedAt : null
  }

  private async ensureCacheLoaded(): Promise<ZhiyuScreeningCacheFile> {
    if (this.cacheLoaded) return this.cache
    try {
      const raw = await fs.readFile(this.getCachePath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<ZhiyuScreeningCacheFile> | null
      if (parsed && parsed.version === 1 && parsed.byCandidateKey && typeof parsed.byCandidateKey === 'object') {
        this.cache = {
          version: 1,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
          lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : null,
          lastAttemptAt: typeof parsed.lastAttemptAt === 'string' ? parsed.lastAttemptAt : null,
          lastError: parsed.lastError ?? null,
          batches: parsed.batches && typeof parsed.batches === 'object' ? parsed.batches : {},
          byCandidateKey: parsed.byCandidateKey
        }
      }
    } catch {
      this.cache = emptyCache()
    }
    this.cacheLoaded = true
    return this.cache
  }

  private persistCache(snapshot: ZhiyuScreeningCacheFile): Promise<void> {
    const payload = structuredClone(snapshot)
    const next = this.writeQueue.then(
      () => atomicWriteJson0600(this.getCachePath(), payload),
      () => atomicWriteJson0600(this.getCachePath(), payload)
    )
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async safeListPushTransactions(): Promise<PushTransaction[]> {
    if (typeof this.configStore?.listPushTransactions !== 'function') {
      return []
    }
    return this.configStore.listPushTransactions().catch(() => [] as PushTransaction[])
  }

  private async safeListTalentPool(): Promise<TalentPoolIndexEntry[]> {
    if (typeof this.talentPoolStore?.listTalentPool !== 'function') {
      return []
    }
    const res = await this.talentPoolStore
      .listTalentPool({ foregroundOnly: false })
      .catch(() => ({ items: [] as TalentPoolIndexEntry[] }))
    return res.items ?? []
  }

  private collectPoolAliases(item: TalentPoolIndexEntry): string[] {
    const out = new Set<string>()
    for (const raw of [
      item.uid,
      stripPlatformPrefix(item.uid, item.platform),
      item.candidateRef,
      item.candidateId,
      item.resumeId,
      ...(item.aliases ?? [])
    ]) {
      const clean = raw?.trim()
      if (clean) out.add(clean)
    }
    return [...out]
  }

  private getDistinctPoolJobTitles(item: TalentPoolIndexEntry | null | undefined): string[] {
    if (!item) return []
    const seen = new Set<string>()
    const out: string[] = []
    const add = (raw: string | null | undefined) => {
      const clean = cleanStr(raw)
      if (!clean) return
      const norm = normalizeJobTitleForMatch(clean)
      if (!norm || seen.has(norm)) return
      seen.add(norm)
      out.push(clean)
    }
    for (const jt of item.evaluatedJobTitles ?? []) {
      add(jt)
    }
    const latestUntrusted =
      item.latestJobTitleSource === 'unattributed' || item.latestJobTitleSource === 'batch_inferred'
    if (!latestUntrusted) {
      add(item.latestJobTitle)
    }
    add(item.latestPushState?.pushedJobTitle)
    for (const h of item.pushedJobHistory ?? []) {
      add(h.jobTitle)
    }
    return out
  }

  private findPushOriginForBatch(
    item: TalentPoolIndexEntry | null | undefined,
    batchId: string
  ): { jobTitle: string | null; jobKey: string | null } | null {
    if (!item || !batchId.trim()) return null
    const cleanBatchId = batchId.trim()
    const histHit = (item.pushedJobHistory ?? []).find(
      (h) => h.batchId.trim() === cleanBatchId && Boolean(cleanStr(h.jobTitle))
    )
    if (histHit && cleanStr(histHit.jobTitle)) {
      return {
        jobTitle: cleanStr(histHit.jobTitle),
        jobKey: cleanStr(histHit.jobKey)
      }
    }
    const ps = item.latestPushState
    if (ps && ps.batchId?.trim() === cleanBatchId && cleanStr(ps.pushedJobTitle)) {
      return {
        jobTitle: cleanStr(ps.pushedJobTitle),
        jobKey: cleanStr(ps.pushedJobKey)
      }
    }
    return null
  }

  private collectPushedPlatformAliases(
    cache?: ZhiyuScreeningCacheFile,
    transactions?: readonly PushTransaction[]
  ): Set<string> {
    const pushedAliases = new Set<string>()
    for (const tx of transactions ?? []) {
      if (tx.status !== 'succeeded') continue
      for (const rawUid of tx.candidateUids) {
        const clean = rawUid.trim()
        if (!clean) continue
        pushedAliases.add(`${tx.platform}:${clean}`)
        pushedAliases.add(`${tx.platform}:${stripPlatformPrefix(clean, tx.platform)}`)
      }
    }
    for (const [cacheKey, snap] of Object.entries(cache?.byCandidateKey ?? {})) {
      if (!snap) continue
      const parsed = parseZhiyuCacheKey(cacheKey)
      const platform = snap.platform ?? parsed.platform
      if (!platform) continue
      for (const rawUid of [cleanStr(snap.candidateUid), parsed.uid]) {
        if (!rawUid) continue
        pushedAliases.add(`${platform}:${rawUid}`)
        pushedAliases.add(`${platform}:${stripPlatformPrefix(rawUid, platform)}`)
      }
    }
    return pushedAliases
  }

  private extractJobHistoryFromProfile(
    profile: Pick<TalentPoolCandidateProfile, 'evaluations' | 'latestPushState'> & {
      accountId?: string | null
    }
  ): {
    evaluatedJobTitles: string[]
    pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
  } {
    const seenTitles = new Set<string>()
    const evaluatedJobTitles: string[] = []
    const pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']> = []
    const seenBatches = new Set<string>()
    for (const ev of profile.evaluations ?? []) {
      const trusted =
        ev.jobTitleSource !== 'unattributed' &&
        ev.jobTitleSource !== 'batch_inferred' &&
        Boolean(cleanStr(ev.jobTitle))
      if (trusted) {
        const t = cleanStr(ev.jobTitle)!
        const norm = normalizeJobTitleForMatch(t)
        if (norm && !seenTitles.has(norm)) {
          seenTitles.add(norm)
          evaluatedJobTitles.push(t)
        }
      }
      if (ev.pushState?.status === 'succeeded' && cleanStr(ev.pushState.batchId)) {
        const bid = cleanStr(ev.pushState.batchId)!
        if (!seenBatches.has(bid)) {
          seenBatches.add(bid)
          pushedJobHistory.push({
            batchId: bid,
            jobTitle: cleanStr(ev.pushState.pushedJobTitle) ?? (trusted ? cleanStr(ev.jobTitle) : null),
            jobKey: cleanStr(ev.pushState.pushedJobKey) ?? (trusted ? cleanStr(ev.jobKey) : null),
            accountId: cleanStr(ev.pushState.pushedAccountId) ?? profile.accountId ?? null,
            roundId: cleanStr(ev.pushState.pushedRoundId) ?? ev.roundId,
            pushedAt: ev.pushState.pushedAt ?? ev.pushState.autoPushedAt ?? null
          })
        }
      }
    }
    if (
      profile.latestPushState?.status === 'succeeded' &&
      cleanStr(profile.latestPushState.batchId)
    ) {
      const bid = cleanStr(profile.latestPushState.batchId)!
      if (!seenBatches.has(bid)) {
        seenBatches.add(bid)
        pushedJobHistory.push({
          batchId: bid,
          jobTitle: cleanStr(profile.latestPushState.pushedJobTitle),
          jobKey: cleanStr(profile.latestPushState.pushedJobKey),
          accountId: cleanStr(profile.latestPushState.pushedAccountId) ?? profile.accountId ?? null,
          roundId: cleanStr(profile.latestPushState.pushedRoundId),
          pushedAt:
            profile.latestPushState.pushedAt ??
            profile.latestPushState.autoPushedAt ??
            profile.latestPushState.reconciledAt ??
            null
        })
      }
    }
    return { evaluatedJobTitles, pushedJobHistory }
  }

  private findMatchingCacheEntries(
    cache: ZhiyuScreeningCacheFile,
    platform: PlatformId,
    targetUidSet: ReadonlySet<string>
  ): Array<[string, CandidateZhiyuScreeningSnapshot]> {
    const matched: Array<[string, CandidateZhiyuScreeningSnapshot]> = []
    for (const [cacheKey, snap] of Object.entries(cache.byCandidateKey)) {
      if (!snap) continue
      const parsed = parseZhiyuCacheKey(cacheKey)
      const entryPlatform = snap.platform ?? parsed.platform
      if (entryPlatform !== platform) continue
      const candidates = [
        cleanStr(snap.candidateUid),
        parsed.uid
      ].filter((u): u is string => Boolean(u))
      const hit = candidates.some(
        (u) => targetUidSet.has(u) || targetUidSet.has(stripPlatformPrefix(u, platform))
      )
      if (hit) {
        matched.push([cacheKey, snap])
      }
    }
    return matched
  }

  private buildSyntheticPoolEntryFromProfile(
    profile: TalentPoolCandidateProfile
  ): TalentPoolIndexEntry {
    const { evaluatedJobTitles, pushedJobHistory } = this.extractJobHistoryFromProfile(profile)
    return {
      uid: profile.uid,
      dirName: '',
      platform: profile.platform,
      ...(profile.accountId !== undefined ? { accountId: profile.accountId } : {}),
      ...(profile.accountLabel !== undefined ? { accountLabel: profile.accountLabel } : {}),
      candidateRef: profile.candidateRef,
      candidateId: profile.candidateId,
      resumeId: profile.resumeId,
      aliases: [...(profile.aliases ?? [])],
      name: profile.name,
      city: profile.city,
      education: profile.education,
      experienceYears: profile.experienceYears,
      currentTitle: profile.currentTitle,
      company: profile.company,
      latestDecision: profile.latestDecision,
      latestScore: profile.latestScore,
      latestJobKey: profile.latestJobKey ?? null,
      latestJobTitle: profile.latestJobTitle,
      ...(profile.latestJobTitleSource !== undefined
        ? { latestJobTitleSource: profile.latestJobTitleSource }
        : {}),
      latestRoundId: profile.latestRoundId,
      latestSummary: profile.latestSummary,
      latestPushState: profile.latestPushState ?? null,
      ...(evaluatedJobTitles.length > 0 ? { evaluatedJobTitles } : {}),
      ...(pushedJobHistory.length > 0 ? { pushedJobHistory } : {}),
      evaluationCount: profile.evaluationCount,
      hasOriginalResume: profile.hasOriginalResume,
      originalResumeSha256: profile.originalResumeSha256,
      originalResumeCharCount: profile.originalResumeCharCount,
      originalResumeArchivedAt: profile.originalResumeArchivedAt,
      attachmentVerified:
        profile.attachment.kind === 'original_attachment' && profile.attachment.verified,
      attachmentFilename: profile.attachment.filename,
      attachmentSha256: profile.attachment.sha256,
      attachmentLocalPath: profile.attachment.localPath,
      attachmentSizeBytes: profile.attachment.sizeBytes,
      attachmentReason: profile.attachment.reason ?? null,
      attachmentArchivedAt: profile.attachment.archivedAt ?? null,
      latestPushStatus: profile.latestPushState?.status ?? null,
      firstSeenAt: profile.firstSeenAt,
      lastEvaluatedAt: profile.lastEvaluatedAt,
      updatedAt: profile.updatedAt
    }
  }

  private async hydrateLegacyPoolJobHistoryIfMissing(
    poolItems: readonly TalentPoolIndexEntry[],
    context?: {
      cache?: ZhiyuScreeningCacheFile
      transactions?: readonly PushTransaction[]
    }
  ): Promise<TalentPoolIndexEntry[]> {
    const hasDirectProfileHistoryReader =
      typeof this.talentPoolStore?.readProfileJobHistoryByDir === 'function'
    const hasLegacyDetailReader =
      typeof this.talentPoolStore?.getTalentPoolCandidate === 'function'
    if (!hasDirectProfileHistoryReader && !hasLegacyDetailReader) {
      return [...poolItems]
    }
    const pushedPlatformAliases = this.collectPushedPlatformAliases(
      context?.cache,
      context?.transactions
    )
    const out: TalentPoolIndexEntry[] = []
    for (const item of poolItems) {
      const missingEvalTitles =
        (item.evaluationCount ?? 0) > 1 && item.evaluatedJobTitles === undefined
      const hasPushSignal =
        item.latestPushState?.status === 'succeeded' ||
        item.latestPushStatus === 'succeeded' ||
        Boolean(cleanStr(item.latestPushState?.batchId)) ||
        Boolean(cleanStr(item.latestPushState?.pushedOrderNo)) ||
        Boolean(cleanStr(item.latestPushState?.requestId)) ||
        this.collectPoolAliases(item).some((alias) =>
          pushedPlatformAliases.has(`${item.platform}:${alias}`)
        )
      const missingPushedHistory = item.pushedJobHistory === undefined && hasPushSignal

      // Unpushed candidates that already have evaluatedJobTitles skip disk I/O completely (Item #604 P0-1)
      if (!missingEvalTitles && !missingPushedHistory) {
        out.push(item)
        continue
      }

      let history: {
        evaluatedJobTitles: string[]
        pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
      } | null = null

      if (hasDirectProfileHistoryReader && cleanStr(item.dirName)) {
        history = await this.talentPoolStore
          .readProfileJobHistoryByDir(item.dirName!)
          .catch(() => null)
      } else if (hasLegacyDetailReader) {
        const cacheKey = `${item.platform}@${normalizeAccountScopeId(item.accountId)}:${item.uid}|${item.dirName ?? ''}|${item.updatedAt ?? ''}|${item.evaluationCount ?? 0}`
        if (this.fallbackProfileHistoryCache.has(cacheKey)) {
          history = this.fallbackProfileHistoryCache.get(cacheKey) ?? null
        } else {
          const detail = await this.talentPoolStore
            .getTalentPoolCandidate(item.uid, item.platform, item.accountId ?? undefined)
            .catch(() => null)
          history = detail?.profile?.evaluations?.length
            ? this.extractJobHistoryFromProfile(detail.profile)
            : null
          if (this.fallbackProfileHistoryCache.size >= 2000) {
            const oldestKey = this.fallbackProfileHistoryCache.keys().next().value
            if (oldestKey !== undefined) this.fallbackProfileHistoryCache.delete(oldestKey)
          }
          this.fallbackProfileHistoryCache.set(cacheKey, history)
        }
      }

      if (!history) {
        out.push(item)
        continue
      }
      out.push({
        ...item,
        ...(item.evaluatedJobTitles === undefined && history.evaluatedJobTitles.length > 0
          ? { evaluatedJobTitles: history.evaluatedJobTitles }
          : {}),
        ...(item.pushedJobHistory === undefined && history.pushedJobHistory.length > 0
          ? { pushedJobHistory: history.pushedJobHistory }
          : {})
      })
    }
    return out
  }

  private async discoverPushedBatches(cache?: ZhiyuScreeningCacheFile): Promise<{
    batches: DiscoveredPushedBatch[]
    candidateByKey: Map<string, DiscoveredLocalCandidate>
    poolItems: TalentPoolIndexEntry[]
    transactions: PushTransaction[]
  }> {
    const [transactions, rawPoolItems] = await Promise.all([
      this.safeListPushTransactions(),
      this.safeListTalentPool()
    ])
    const poolItems = await this.hydrateLegacyPoolJobHistoryIfMissing(rawPoolItems, {
      cache,
      transactions
    })

    // Account-isolated pool indexes so identical UIDs across accounts NEVER overwrite each other
    const poolByAccountUid = new Map<string, TalentPoolIndexEntry>()
    const poolByAccountAlias = new Map<string, TalentPoolIndexEntry>()
    const poolListByPlatformAlias = new Map<string, TalentPoolIndexEntry[]>()

    for (const item of poolItems) {
      const accScope = normalizeAccountScopeId(item.accountId)
      poolByAccountUid.set(`${item.platform}@${accScope}:${item.uid}`, item)
      for (const alias of this.collectPoolAliases(item)) {
        poolByAccountAlias.set(`${item.platform}@${accScope}:${alias}`, item)
        const platAliasKey = `${item.platform}:${alias}`
        const list = poolListByPlatformAlias.get(platAliasKey)
        if (list) {
          if (!list.includes(item)) list.push(item)
        } else {
          poolListByPlatformAlias.set(platAliasKey, [item])
        }
      }
    }

    const batchMap = new Map<string, DiscoveredPushedBatch>()
    const candidateByKey = new Map<string, DiscoveredLocalCandidate>()

    const ensureBatch = (batchId: string, platform: PlatformId | null, pushedAtMs: number): DiscoveredPushedBatch => {
      let b = batchMap.get(batchId)
      if (!b) {
        b = {
          batchId,
          platform,
          jobTitles: new Set<string>(),
          latestPushedAtMs: pushedAtMs,
          candidates: []
        }
        batchMap.set(batchId, b)
      } else {
        if (!b.platform && platform) b.platform = platform
        if (pushedAtMs > b.latestPushedAtMs) b.latestPushedAtMs = pushedAtMs
      }
      return b
    }

    const buildLocalCandidate = (
      platform: PlatformId,
      accountId: string,
      batchId: string,
      rawUid: string,
      poolEntry: TalentPoolIndexEntry | undefined,
      meta: {
        txJobKey?: string | null
        txJobTitle?: string | null
        pushOriginJobKey?: string | null
        pushOriginJobTitle?: string | null
        recommendedJobTitle?: string | null
        materialId?: string | null
      }
    ): DiscoveredLocalCandidate => {
      const accScope = normalizeAccountScopeId(accountId)
      const canonicalUid = poolEntry?.uid ?? rawUid
      const key = buildScopedZhiyuCacheKey(platform, accScope, canonicalUid, batchId)
      const aliases = new Set<string>([
        rawUid,
        stripPlatformPrefix(rawUid, platform),
        canonicalUid,
        stripPlatformPrefix(canonicalUid, platform)
      ])
      if (poolEntry) {
        for (const a of this.collectPoolAliases(poolEntry)) {
          aliases.add(a)
        }
      }
      const displayName = poolEntry?.name?.trim() || canonicalUid

      // Item #573 R4 P0-1: Strict push-origin attribution priority:
      // (1) PushTransaction explicit job > (2) Push-time evaluation / pushedJobHistory / pushedJobTitle >
      // (3) Already-attributed scoped cache snapshot > (4) Single-job pool history ONLY (REFUSE on multi-job history!).
      const txTitle = cleanStr(meta.txJobTitle)
      const txKey = cleanStr(meta.txJobKey)
      const poolPushOrigin = this.findPushOriginForBatch(poolEntry, batchId)
      const pushOriginTitle = cleanStr(meta.pushOriginJobTitle) ?? poolPushOrigin?.jobTitle ?? null
      const pushOriginKey = cleanStr(meta.pushOriginJobKey) ?? poolPushOrigin?.jobKey ?? null
      const existingCachedSnap = cache?.byCandidateKey?.[key] ?? null
      const cachedTitle = cleanStr(existingCachedSnap?.sourceJobTitle)
      const cachedKey = cleanStr(existingCachedSnap?.sourceJobKey)

      const poolUntrusted =
        poolEntry?.latestJobTitleSource === 'unattributed' ||
        poolEntry?.latestJobTitleSource === 'batch_inferred'
      const poolLatestTitle = poolUntrusted ? null : cleanStr(poolEntry?.latestJobTitle)
      const poolLatestKey = poolLatestTitle ? cleanStr(poolEntry?.latestJobKey) : null
      const distinctPoolJobs = this.getDistinctPoolJobTitles(poolEntry)

      let resolvedJobTitle: string | null = null
      let resolvedJobKey: string | null = null
      let attributionStrength: DiscoveredLocalCandidate['attributionStrength'] = 'unattributed'

      if (txTitle) {
        resolvedJobTitle = txTitle
        const poolKeyCompatible =
          Boolean(poolLatestKey && poolLatestTitle) &&
          normalizeJobTitleForMatch(poolLatestTitle) === normalizeJobTitleForMatch(txTitle)
        const pushOriginKeyCompatible =
          Boolean(pushOriginKey && pushOriginTitle) &&
          normalizeJobTitleForMatch(pushOriginTitle) === normalizeJobTitleForMatch(txTitle)
        const cachedKeyCompatible =
          Boolean(cachedKey && cachedTitle) &&
          normalizeJobTitleForMatch(cachedTitle) === normalizeJobTitleForMatch(txTitle)
        resolvedJobKey =
          txKey ??
          (pushOriginKeyCompatible ? pushOriginKey : null) ??
          (cachedKeyCompatible ? cachedKey : null) ??
          (poolKeyCompatible ? poolLatestKey : null)
        attributionStrength = 'tx'
      } else if (pushOriginTitle) {
        resolvedJobTitle = pushOriginTitle
        const cachedKeyCompatible =
          Boolean(cachedKey && cachedTitle) &&
          normalizeJobTitleForMatch(cachedTitle) === normalizeJobTitleForMatch(pushOriginTitle)
        resolvedJobKey = pushOriginKey ?? (cachedKeyCompatible ? cachedKey : null) ?? txKey
        attributionStrength = 'push_origin'
      } else if (cachedTitle) {
        resolvedJobTitle = cachedTitle
        resolvedJobKey = cachedKey ?? txKey
        attributionStrength = 'cache'
      } else if (poolLatestTitle && distinctPoolJobs.length <= 1) {
        resolvedJobTitle = poolLatestTitle
        resolvedJobKey = poolLatestKey ?? txKey
        attributionStrength = 'pool_unique'
      } else {
        // Multi-job history without push-origin / tx / cached job attribution -> REFUSE auto-attribution!
        resolvedJobTitle = null
        resolvedJobKey = null
        attributionStrength = 'unattributed'
      }

      const cand: DiscoveredLocalCandidate = {
        key,
        platform,
        accountId: accScope,
        uid: canonicalUid,
        batchId,
        aliases,
        name: displayName,
        normName: normalizeNameForMatch(displayName),
        jobKey: resolvedJobKey,
        jobTitle: resolvedJobTitle,
        attributionStrength,
        recommendedJobTitle: cleanStr(meta.recommendedJobTitle),
        materialId: cleanStr(meta.materialId),
        currentTitle: poolEntry?.currentTitle ?? undefined,
        company: poolEntry?.company ?? undefined,
        experienceYears: poolEntry?.experienceYears ?? undefined,
        aiDecision: poolEntry?.latestAiDecision ?? poolEntry?.latestDecision ?? 'recommend',
        summarySnippet: poolEntry?.latestSummary ? poolEntry.latestSummary.slice(0, 240) : undefined
      }
      candidateByKey.set(key, cand)
      return cand
    }

    // Source 1: ConfigStore succeeded PushTransactions (authoritative original account, jobTitle, jobKey, materialIds)
    for (const tx of transactions) {
      if (tx.status !== 'succeeded' || !tx.batchId?.trim()) continue
      const batchId = tx.batchId.trim()
      const pushedMs = parseIsoMs(tx.pushedAt || tx.updatedAt || tx.createdAt)
      const batch = ensureBatch(batchId, tx.platform, pushedMs)
      const txExplicitAccount = normalizeOptionalAccountId(tx.accountId)
      const txSourceJobTitle =
        cleanStr(tx.sourceJobTitle) ?? cleanStr(tx.batchContextSnapshot?.title) ?? null
      const txSourceJobKey =
        cleanStr(tx.effectiveJobContextKey) ??
        cleanStr(tx.batchContextSnapshot?.key) ??
        cleanStr(tx.autoPushJobKey) ??
        null
      if (txSourceJobTitle) batch.jobTitles.add(txSourceJobTitle)
      if (tx.recommendedJobTitle?.trim()) batch.jobTitles.add(tx.recommendedJobTitle.trim())

      for (const rawUid of tx.candidateUids) {
        const cleanUid = rawUid.trim()
        if (!cleanUid) continue
        const bareUid = stripPlatformPrefix(cleanUid, tx.platform)

        let poolEntry: TalentPoolIndexEntry | undefined
        if (txExplicitAccount) {
          const accScope = normalizeAccountScopeId(txExplicitAccount)
          poolEntry =
            poolByAccountUid.get(`${tx.platform}@${accScope}:${cleanUid}`) ??
            poolByAccountAlias.get(`${tx.platform}@${accScope}:${cleanUid}`) ??
            poolByAccountAlias.get(`${tx.platform}@${accScope}:${bareUid}`)
        } else {
          const poolMatches = [
            ...(poolListByPlatformAlias.get(`${tx.platform}:${cleanUid}`) ?? []),
            ...(poolListByPlatformAlias.get(`${tx.platform}:${bareUid}`) ?? [])
          ].filter((item, idx, arr) => arr.indexOf(item) === idx)
          const byBatch = poolMatches.filter(
            (item) =>
              item.latestPushState?.batchId?.trim() === batchId ||
              (item.pushedJobHistory ?? []).some((h) => h.batchId.trim() === batchId)
          )
          if (byBatch.length === 1) {
            poolEntry = byBatch[0]
          } else if (poolMatches.length === 1) {
            poolEntry = poolMatches[0]
          }
        }

        const resolvedAccountId =
          txExplicitAccount ?? (poolEntry ? normalizeAccountScopeId(poolEntry.accountId) : 'default')

        const cand = buildLocalCandidate(tx.platform, resolvedAccountId, batchId, cleanUid, poolEntry, {
          txJobKey: txSourceJobKey,
          txJobTitle: txSourceJobTitle ?? cleanStr(tx.recommendedJobTitle),
          recommendedJobTitle: tx.recommendedJobTitle ?? null,
          materialId: tx.materialIds?.[cleanUid] ?? null
        })
        if (cand.jobTitle) batch.jobTitles.add(cand.jobTitle)
        const existing = batch.candidates.find((c) => c.key === cand.key)
        if (!existing) {
          batch.candidates.push(cand)
        } else {
          if (!existing.materialId && cand.materialId) existing.materialId = cand.materialId
          if (!existing.jobKey && cand.jobKey) existing.jobKey = cand.jobKey
          if (!existing.jobTitle && cand.jobTitle) existing.jobTitle = cand.jobTitle
          for (const a of cand.aliases) existing.aliases.add(a)
        }
      }
    }

    // Source 2: TalentPoolStore succeeded pushes (covers legacy/reconciled batches without local tx)
    // Strictly uses push-origin attribution (pushedJobHistory / pushedJobTitle / authoritative cache) — NEVER latestJobTitle on multi-job candidates!
    for (const item of poolItems) {
      const accScope = normalizeAccountScopeId(item.accountId)
      const pushRecords: Array<{
        batchId: string
        jobTitle: string | null
        jobKey: string | null
        pushedAtMs: number
      }> = []
      const seenBatchIds = new Set<string>()
      for (const h of item.pushedJobHistory ?? []) {
        const bid = cleanStr(h.batchId)
        if (!bid || seenBatchIds.has(bid)) continue
        seenBatchIds.add(bid)
        pushRecords.push({
          batchId: bid,
          jobTitle: cleanStr(h.jobTitle),
          jobKey: cleanStr(h.jobKey),
          pushedAtMs: parseIsoMs(h.pushedAt || item.updatedAt)
        })
      }
      const ps = item.latestPushState
      if (ps && ps.status === 'succeeded' && ps.batchId?.trim()) {
        const bid = ps.batchId.trim()
        if (!seenBatchIds.has(bid)) {
          seenBatchIds.add(bid)
          pushRecords.push({
            batchId: bid,
            jobTitle: cleanStr(ps.pushedJobTitle),
            jobKey: cleanStr(ps.pushedJobKey),
            pushedAtMs: parseIsoMs(ps.pushedAt || ps.autoPushedAt || ps.reconciledAt || item.updatedAt)
          })
        }
      }

      for (const rec of pushRecords) {
        const batch = ensureBatch(rec.batchId, item.platform, rec.pushedAtMs)
        const scopedKey = buildScopedZhiyuCacheKey(item.platform, accScope, item.uid, rec.batchId)
        const existing = batch.candidates.find((c) => c.key === scopedKey)
        if (existing) {
          for (const a of this.collectPoolAliases(item)) existing.aliases.add(a)
          continue
        }
        const cand = buildLocalCandidate(item.platform, accScope, rec.batchId, item.uid, item, {
          pushOriginJobKey: rec.jobKey,
          pushOriginJobTitle: rec.jobTitle
        })
        if (cand.jobTitle) batch.jobTitles.add(cand.jobTitle)
        batch.candidates.push(cand)
      }
    }

    const batches = [...batchMap.values()].sort((a, b) => b.latestPushedAtMs - a.latestPushedAtMs)
    return { batches, candidateByKey, poolItems, transactions }
  }

  private parseRemoteCandidateReviews(rawCandidate: Record<string, unknown>): ZhiyuReviewerFeedbackItem[] {
    const rawReviews = asArray(rawCandidate.reviews)
    const byReviewer = new Map<string, ZhiyuReviewerFeedbackItem>()

    for (const rRaw of rawReviews) {
      const r = asRecord(rRaw)
      if (!r) continue
      const reviewerId = cleanStr(r.reviewerId ?? r.userId)
      const reviewerName = cleanStr(r.reviewerName ?? r.reviewer ?? r.userName) ?? reviewerId ?? '业务面试官'
      const status = normalizeZhiyuScreeningStatus(r.status ?? r.decision)
      const note = sanitizeZhiyuFeedbackNote(r.note ?? r.comment ?? r.reason ?? r.feedback)
      const updatedAt = cleanStr(r.updatedAt ?? r.reviewedAt ?? r.createdAt)
      const contextObj = asRecord(r.context)
      const role = cleanStr(contextObj?.title ?? r.role ?? r.jobTitle)
      const reviewId = cleanStr(r.id ?? r.reviewId)

      const dedupKey = (reviewerId || reviewerName).toLowerCase()
      const nextItem: ZhiyuReviewerFeedbackItem = {
        reviewId,
        reviewerId,
        reviewerName,
        status,
        role,
        note,
        updatedAt
      }
      const prev = byReviewer.get(dedupKey)
      if (!prev || parseIsoMs(nextItem.updatedAt) >= parseIsoMs(prev.updatedAt)) {
        byReviewer.set(dedupKey, nextItem)
      }
    }

    return [...byReviewer.values()].sort((a, b) => {
      const pDiff = (STATUS_PRIORITY[b.status] ?? 1) - (STATUS_PRIORITY[a.status] ?? 1)
      if (pDiff !== 0) return pDiff
      const tDiff = parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt)
      if (tDiff !== 0) return tDiff
      return a.reviewerName.localeCompare(b.reviewerName, 'zh-CN')
    })
  }

  private matchBatchCandidates(
    batch: DiscoveredPushedBatch,
    remoteCandidatesRaw: readonly Record<string, unknown>[],
    batchTitle: string | null,
    syncedAt: string
  ): {
    matched: Array<{ key: string; snapshot: CandidateZhiyuScreeningSnapshot }>
    ambiguousSkippedCount: number
    allTerminal: boolean
  } {
    const origin = this.zhiyuClient.getOrigin()
    const batchUrl = `${origin}/batches/${encodeURIComponent(batch.batchId)}`

    interface ParsedRemote {
      index: number
      rawUids: Set<string>
      materialId: string | null
      name: string
      normName: string
      roles: Set<string>
      reviewers: ZhiyuReviewerFeedbackItem[]
    }

    const remotes: ParsedRemote[] = remoteCandidatesRaw.map((rc, index) => {
      const rawUids = new Set<string>()
      for (const k of ['uid', 'externalUid', 'sourceUid', 'candidateUid', 'externalId'] as const) {
        const val = cleanStr(rc[k])
        if (val) {
          rawUids.add(val)
          if (batch.platform && val.startsWith(`${batch.platform}:`)) {
            rawUids.add(val.slice(batch.platform.length + 1))
          }
        }
      }
      const matObj = asRecord(rc.material)
      const materialId = cleanStr(rc.materialId ?? matObj?.id ?? rc.resumeMaterialId)
      const name = cleanStr(rc.name ?? rc.candidateName) ?? ''
      const reviewers = this.parseRemoteCandidateReviews(rc)
      const roles = new Set<string>()
      const topCtx = asRecord(rc.context)
      if (cleanStr(topCtx?.title)) roles.add(normalizeJobTitleForMatch(cleanStr(topCtx?.title)))
      for (const rev of reviewers) {
        if (rev.role) roles.add(normalizeJobTitleForMatch(rev.role))
      }
      return {
        index,
        rawUids,
        materialId,
        name,
        normName: normalizeNameForMatch(name),
        roles,
        reviewers
      }
    })

    const matchedLocal = new Set<string>()
    const matchedRemote = new Set<number>()
    const matched: Array<{ key: string; snapshot: CandidateZhiyuScreeningSnapshot }> = []
    let ambiguousSkippedCount = 0

    const recordMatch = (
      local: DiscoveredLocalCandidate,
      remote: ParsedRemote,
      matchMethod: ZhiyuCandidateMatchMethod
    ) => {
      matchedLocal.add(local.key)
      matchedRemote.add(remote.index)
      const reviewers = remote.reviewers
      const aggregatedStatus = aggregateZhiyuReviewerStatuses(reviewers)
      const primaryReviewer = reviewers[0] ?? null
      const topPriority = STATUS_PRIORITY[aggregatedStatus]
      const primaryNote =
        reviewers.find((r) => STATUS_PRIORITY[r.status] === topPriority && r.note)?.note ??
        reviewers.find((r) => r.note)?.note ??
        null
      let latestUpdatedAt: string | null = null
      let latestMs = 0
      for (const r of reviewers) {
        const ms = parseIsoMs(r.updatedAt)
        if (ms > latestMs) {
          latestMs = ms
          latestUpdatedAt = r.updatedAt
        }
      }

      matched.push({
        key: local.key,
        snapshot: {
          batchId: batch.batchId,
          batchTitle,
          batchUrl,
          platform: local.platform,
          accountId: local.accountId,
          sourceJobKey: local.jobKey,
          sourceJobTitle: local.jobTitle,
          recommendedJobTitle: local.recommendedJobTitle,
          candidateUid: local.uid,
          candidateName: local.name,
          aggregatedStatus,
          reviewerCount: reviewers.length,
          primaryReviewerName: primaryReviewer?.reviewerName ?? null,
          primaryNote,
          latestUpdatedAt,
          reviewers,
          syncedAt,
          matchMethod
        }
      })
    }

    // Tier 1: Exact UID / alias match within the same batch
    for (const local of batch.candidates) {
      if (matchedLocal.has(local.key)) continue
      const hit = remotes.find(
        (r) => !matchedRemote.has(r.index) && [...r.rawUids].some((u) => local.aliases.has(u))
      )
      if (hit) recordMatch(local, hit, 'uid_exact')
    }

    // Tier 2: Exact materialId match within the same batch
    for (const local of batch.candidates) {
      if (matchedLocal.has(local.key) || !local.materialId) continue
      const hit = remotes.find(
        (r) => !matchedRemote.has(r.index) && r.materialId && r.materialId === local.materialId
      )
      if (hit) recordMatch(local, hit, 'material_id')
    }

    // Tier 3: Unique intra-batch normalized name (+ job context disambiguation; refuse ambiguous!)
    const remainingLocalsByName = new Map<string, DiscoveredLocalCandidate[]>()
    for (const local of batch.candidates) {
      if (matchedLocal.has(local.key) || !local.normName) continue
      const list = remainingLocalsByName.get(local.normName) ?? []
      list.push(local)
      remainingLocalsByName.set(local.normName, list)
    }

    for (const [normName, localGroup] of remainingLocalsByName.entries()) {
      const remoteGroup = remotes.filter(
        (r) => !matchedRemote.has(r.index) && r.normName === normName
      )
      if (remoteGroup.length === 0) continue

      if (localGroup.length === 1 && remoteGroup.length === 1) {
        recordMatch(localGroup[0]!, remoteGroup[0]!, 'batch_unique_name')
        continue
      }

      // Same-name collision inside the same batch: ONLY match when job context uniquely disambiguates!
      for (const local of localGroup) {
        if (matchedLocal.has(local.key)) continue
        const localRoleSet = new Set<string>(
          [local.recommendedJobTitle, local.jobTitle]
            .map((t) => normalizeJobTitleForMatch(t))
            .filter(Boolean)
        )
        const roleHits = remoteGroup.filter(
          (r) =>
            !matchedRemote.has(r.index) &&
            localRoleSet.size > 0 &&
            [...r.roles].some((role) => localRoleSet.has(role))
        )
        if (roleHits.length === 1) {
          // Ensure no other unmatched same-name local candidate shares that exact role
          const sameRolePeers = localGroup.filter(
            (peer) =>
              peer.key !== local.key &&
              !matchedLocal.has(peer.key) &&
              [peer.recommendedJobTitle, peer.jobTitle]
                .map((t) => normalizeJobTitleForMatch(t))
                .some((t) => t && roleHits[0]!.roles.has(t))
          )
          if (sameRolePeers.length === 0) {
            recordMatch(local, roleHits[0]!, 'batch_unique_name')
          } else {
            ambiguousSkippedCount += 1
          }
        } else {
          ambiguousSkippedCount += 1
        }
      }
    }

    // Tier 4: Singleton batch fallback (1 remaining local, 1 remaining remote, same surname/prefix)
    const remLocals = batch.candidates.filter((c) => !matchedLocal.has(c.key))
    const remRemotes = remotes.filter((r) => !matchedRemote.has(r.index))
    if (
      batch.candidates.length === 1 &&
      remotes.length === 1 &&
      remLocals.length === 1 &&
      remRemotes.length === 1
    ) {
      const l = remLocals[0]!
      const r = remRemotes[0]!
      if (l.normName && r.normName && l.normName[0] === r.normName[0]) {
        recordMatch(l, r, 'singleton_batch')
      }
    }

    const allTerminal =
      remotes.length > 0 &&
      remotes.every(
        (r) =>
          r.reviewers.length > 0 &&
          r.reviewers.every((rev) => rev.status === 'interview' || rev.status === 'reject')
      )

    return { matched, ambiguousSkippedCount, allTerminal }
  }

  private classifyError(err: unknown, atIso: string): ZhiyuSyncDegradedError {
    if (err instanceof ZhiyuClientError) {
      if (err.code === 'ZHIYU_AUTH_REQUIRED' || err.status === 401) {
        return {
          code: 'ZHIYU_AUTH_REQUIRED',
          status: 401,
          message: '知遇登录态已过期或尚未授权',
          remediation: '请前往左侧「知遇」页完成一次扫码授权后，再点击「同步知遇结果」拉取最新筛选结论。',
          at: atIso
        }
      }
      if (err.code === 'ZHIYU_PERMISSION_DENIED' || err.status === 403) {
        return {
          code: 'ZHIYU_PERMISSION_DENIED',
          status: 403,
          message: '当前知遇账号无权访问部分批次',
          remediation: '照常展示您有权限的本地缓存结果；如需查看他人批次请联系知遇管理员。',
          at: atIso
        }
      }
      if (
        err.code === 'ZHIYU_NETWORK_ERROR' ||
        err.code === 'ZHIYU_TIMEOUT' ||
        (!err.status && /ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network|网络|超时/i.test(err.message))
      ) {
        return {
          code: 'ZHIYU_NETWORK_ERROR',
          status: null,
          message: '网络连接异常，暂时无法连接知遇服务',
          remediation: '当前照常展示上次本地持久化缓存结果，网络恢复后点击刷新即可。',
          at: atIso
        }
      }
      return {
        code: 'ZHIYU_SYNC_FAILED',
        status: err.status ?? null,
        message: err.message || '知遇结果同步失败',
        remediation: '当前照常展示上次本地缓存结果，请稍后重试。',
        at: atIso
      }
    }
    return {
      code: 'ZHIYU_NETWORK_ERROR',
      status: null,
      message: '网络连接异常，暂时无法连接知遇服务',
      remediation: '当前照常展示上次本地持久化缓存结果，网络恢复后点击刷新即可。',
      at: atIso
    }
  }

  async syncResults(rawInput: ZhiyuSyncResultsRequest = {}): Promise<ZhiyuSyncResultsResponse> {
    const force = Boolean(rawInput.force)
    const hasExplicitBatchIds = Boolean(rawInput.batchIds && rawInput.batchIds.length > 0)

    if (this.inFlightSync && (!force || this.inFlightWasForce) && !hasExplicitBatchIds) {
      return this.inFlightSync
    }

    const runPromise = this.executeSyncResults(rawInput)
    if (!hasExplicitBatchIds) {
      this.inFlightSync = runPromise
      this.inFlightWasForce = force
      runPromise.finally(() => {
        if (this.inFlightSync === runPromise) {
          this.inFlightSync = null
          this.inFlightWasForce = false
        }
      })
    }
    return runPromise
  }

  private async executeSyncResults(input: ZhiyuSyncResultsRequest): Promise<ZhiyuSyncResultsResponse> {
    const cache = await this.ensureCacheLoaded()
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const force = Boolean(input.force)
    const explicitBatchIds = [
      ...new Set((input.batchIds ?? []).map((id) => id.trim()).filter(Boolean))
    ]
    const focusNormJob = normalizeJobTitleForMatch(input.jobTitle)

    const { batches: discoveredBatches, candidateByKey } = await this.discoverPushedBatches(cache)
    const totalTrackedBatches = discoveredBatches.length
    const hasCachedData = Object.keys(cache.byCandidateKey).length > 0

    // 5-minute TTL quiet auto-refresh throttle (0 network calls!)
    if (
      !force &&
      explicitBatchIds.length === 0 &&
      cache.lastSyncAt &&
      nowMs - parseIsoMs(cache.lastSyncAt) < this.ttlMs
    ) {
      const summariesByJob = await this.buildJobConversionSummaries()
      return {
        synced: false,
        skippedByTtl: true,
        degraded: Boolean(cache.lastError),
        degradedError: cache.lastError,
        cachedSnapshotAvailable: hasCachedData,
        lastSyncAt: cache.lastSyncAt,
        fetchedBatches: 0,
        updatedCandidates: 0,
        totalTrackedBatches,
        summariesByJob
      }
    }

    if (totalTrackedBatches === 0 && explicitBatchIds.length === 0) {
      cache.lastAttemptAt = nowIso
      cache.lastSyncAt = nowIso
      cache.lastError = null
      cache.updatedAt = nowIso
      await this.persistCache(cache)
      return {
        synced: true,
        skippedByTtl: false,
        degraded: false,
        degradedError: null,
        cachedSnapshotAvailable: hasCachedData,
        lastSyncAt: nowIso,
        fetchedBatches: 0,
        updatedCandidates: 0,
        totalTrackedBatches: 0,
        summariesByJob: []
      }
    }

    // Prioritize batches: P0 explicit batchIds -> P1 focused jobTitle -> P2 recent 30d or non-terminal -> P3 remainder
    const cap = Math.max(1, Math.min(50, input.maxBatches ?? this.maxBatchesPerSync))
    const byId = new Map<string, DiscoveredPushedBatch>(
      discoveredBatches.map((b) => [b.batchId, b])
    )
    const selected: DiscoveredPushedBatch[] = []
    const seenBatchIds = new Set<string>()
    const addBatch = (b: DiscoveredPushedBatch | undefined) => {
      if (!b || seenBatchIds.has(b.batchId) || selected.length >= cap) return
      seenBatchIds.add(b.batchId)
      selected.push(b)
    }

    for (const bid of explicitBatchIds) {
      addBatch(byId.get(bid))
    }
    if (focusNormJob) {
      for (const b of discoveredBatches) {
        const matchesJob = [...b.jobTitles].some((t) => normalizeJobTitleForMatch(t) === focusNormJob)
        if (matchesJob) addBatch(b)
      }
    }
    for (const b of discoveredBatches) {
      const prevMeta = cache.batches[b.batchId]
      const isRecent = nowMs - b.latestPushedAtMs <= RECENT_BATCH_WINDOW_MS
      const isStaleTerminal =
        !force &&
        Boolean(prevMeta?.allTerminal) &&
        nowMs - parseIsoMs(prevMeta?.fetchedAt) < STALE_TERMINAL_BATCH_MS &&
        !isRecent
      if (!isStaleTerminal) {
        addBatch(b)
      }
    }
    if (force) {
      for (const b of discoveredBatches) {
        addBatch(b)
      }
    }

    let fetchedBatches = 0
    let updatedCandidates = 0
    let ambiguousSkippedCount = 0
    const forbiddenBatchIds: string[] = []
    let fatalError: ZhiyuSyncDegradedError | null = null
    let abortedAuth = false

    const nextBatches = { ...cache.batches }
    const nextByCandidateKey = { ...cache.byCandidateKey }

    // Bounded worker pool (concurrency = 3)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < selected.length && !abortedAuth) {
        const idx = cursor
        cursor += 1
        const batch = selected[idx]
        if (!batch) break
        try {
          const detailRaw = await this.zhiyuClient.callReadOnlySkillTool('screening_get_batch', {
            batchId: batch.batchId
          })
          const fbRaw = await this.zhiyuClient
            .callReadOnlySkillTool('screening_batch_feedback', { batchId: batch.batchId })
            .catch(() => ({ hasFeedback: false }))

          const batchObj = asRecord(detailRaw.batch)
          const batchTitle = cleanStr(batchObj?.title)
          const remoteCandidates = asArray(detailRaw.candidates)
            .map((c) => asRecord(c))
            .filter((c): c is Record<string, unknown> => Boolean(c))

          const matchOut = this.matchBatchCandidates(batch, remoteCandidates, batchTitle, nowIso)
          for (const entry of matchOut.matched) {
            const prevSnap = cache.byCandidateKey[entry.key]
            const matchedLocalCand = candidateByKey.get(entry.key)
            // Item #573 R4 P0-1: NEVER let a re-sync overwrite an already-attributed cache snapshot's
            // original job source (`sourceJobTitle` / `sourceJobKey`) unless an authoritative PushTransaction overrides it!
            const prevSourceTitle = cleanStr(prevSnap?.sourceJobTitle)
            const prevSourceKey = cleanStr(prevSnap?.sourceJobKey)
            const keepPrevAttribution =
              Boolean(prevSourceTitle) &&
              (matchedLocalCand?.attributionStrength !== 'tx' || !cleanStr(entry.snapshot.sourceJobTitle))
            const nextSnapshot: CandidateZhiyuScreeningSnapshot = keepPrevAttribution
              ? {
                  ...entry.snapshot,
                  sourceJobTitle: prevSourceTitle,
                  sourceJobKey: prevSourceKey ?? entry.snapshot.sourceJobKey ?? null
                }
              : entry.snapshot
            nextByCandidateKey[entry.key] = nextSnapshot
            // Clean up any obsolete legacy bare `${platform}:${uid}` entry for this same batchId ONLY when attributed
            if (
              cleanStr(nextSnapshot.sourceJobTitle) &&
              nextSnapshot.platform &&
              nextSnapshot.candidateUid
            ) {
              const bareKey1 = `${nextSnapshot.platform}:${nextSnapshot.candidateUid}`
              const bareKey2 = `${nextSnapshot.platform}:${stripPlatformPrefix(nextSnapshot.candidateUid, nextSnapshot.platform)}`
              for (const legacyKey of [bareKey1, bareKey2]) {
                if (
                  legacyKey !== entry.key &&
                  nextByCandidateKey[legacyKey]?.batchId === batch.batchId
                ) {
                  delete nextByCandidateKey[legacyKey]
                }
              }
            }
            updatedCandidates += 1
          }
          ambiguousSkippedCount += matchOut.ambiguousSkippedCount
          nextBatches[batch.batchId] = {
            batchId: batch.batchId,
            title: batchTitle,
            platform: batch.platform,
            businessDate: cleanStr(batchObj?.businessDate),
            fetchedAt: nowIso,
            candidateCount: remoteCandidates.length,
            hasFeedback: Boolean(fbRaw.hasFeedback),
            allTerminal: matchOut.allTerminal,
            ambiguousSkippedCount: matchOut.ambiguousSkippedCount
          }
          fetchedBatches += 1
        } catch (err) {
          const classified = this.classifyError(err, nowIso)
          if (classified.code === 'ZHIYU_AUTH_REQUIRED') {
            abortedAuth = true
            fatalError = classified
            break
          }
          if (classified.code === 'ZHIYU_PERMISSION_DENIED') {
            forbiddenBatchIds.push(batch.batchId)
            continue
          }
          if (!fatalError) {
            fatalError = classified
          }
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, Math.max(1, selected.length)) }, () => worker())
    )

    let effectiveError: ZhiyuSyncDegradedError | null = fatalError
    if (!effectiveError && forbiddenBatchIds.length > 0 && fetchedBatches === 0) {
      effectiveError = {
        code: 'ZHIYU_PERMISSION_DENIED',
        status: 403,
        message: '当前知遇账号无权访问已推送批次',
        remediation: '照常展示您有权限的本地缓存结果；如需查看他人批次请联系知遇管理员。',
        at: nowIso
      }
    }

    cache.lastAttemptAt = nowIso
    cache.updatedAt = nowIso
    cache.batches = nextBatches
    cache.byCandidateKey = nextByCandidateKey
    cache.lastError = effectiveError
    if (fetchedBatches > 0 || (!effectiveError && selected.length === 0)) {
      cache.lastSyncAt = nowIso
    }
    await this.persistCache(cache)

    const summariesByJob = await this.buildJobConversionSummaries()
    return {
      synced: fetchedBatches > 0 && !abortedAuth,
      skippedByTtl: false,
      degraded: Boolean(effectiveError),
      degradedError: effectiveError,
      cachedSnapshotAvailable: Object.keys(cache.byCandidateKey).length > 0,
      lastSyncAt: cache.lastSyncAt,
      fetchedBatches,
      updatedCandidates,
      totalTrackedBatches,
      ...(forbiddenBatchIds.length > 0 ? { forbiddenBatchIds } : {}),
      ...(ambiguousSkippedCount > 0 ? { ambiguousSkippedCount } : {}),
      summariesByJob
    }
  }

  /**
   * Resolves every cached snapshot to a strictly attributed `(platform, accountId, uid, batchId, jobTitle, jobKey)`.
   * Legacy bare `${platform}:${uid}` entries without embedded attribution are recovered ONLY when push history
   * or local TalentPool uniquely identifies a single `(accountId, job)` — ambiguous entries are REFUSED (`null`)
   * to guarantee zero cross-account or cross-job leakage.
   */
  private resolveCachedSnapshots(
    cache: ZhiyuScreeningCacheFile,
    poolItems: readonly TalentPoolIndexEntry[],
    transactions: readonly PushTransaction[]
  ): ResolvedCachedSnapshot[] {
    const poolByAccountAlias = new Map<string, TalentPoolIndexEntry>()
    const poolByPlatformAlias = new Map<string, TalentPoolIndexEntry[]>()
    for (const item of poolItems) {
      const accScope = normalizeAccountScopeId(item.accountId)
      for (const alias of this.collectPoolAliases(item)) {
        poolByAccountAlias.set(`${item.platform}@${accScope}:${alias}`, item)
        const pKey = `${item.platform}:${alias}`
        const list = poolByPlatformAlias.get(pKey)
        if (list) {
          if (!list.includes(item)) list.push(item)
        } else {
          poolByPlatformAlias.set(pKey, [item])
        }
      }
    }

    const txByBatch = new Map<string, PushTransaction[]>()
    for (const tx of transactions) {
      if (tx.status !== 'succeeded' || !tx.batchId?.trim()) continue
      const bid = tx.batchId.trim()
      const list = txByBatch.get(bid)
      if (list) list.push(tx)
      else txByBatch.set(bid, [tx])
    }

    const out: ResolvedCachedSnapshot[] = []
    for (const [cacheKey, snap] of Object.entries(cache.byCandidateKey)) {
      if (!snap) continue
      const parsed = parseZhiyuCacheKey(cacheKey)
      const platform = snap.platform ?? parsed.platform
      const rawUid = cleanStr(snap.candidateUid) ?? parsed.uid
      if (!platform || !rawUid) continue
      const bareUid = stripPlatformPrefix(rawUid, platform)
      const batchId = cleanStr(snap.batchId) ?? parsed.batchId ?? ''

      const explicitAcc = normalizeOptionalAccountId(snap.accountId) ?? normalizeOptionalAccountId(parsed.accountId)

      if (!parsed.isLegacyBare || explicitAcc !== null) {
        const accScope = normalizeAccountScopeId(explicitAcc)
        const poolEntry =
          poolByAccountAlias.get(`${platform}@${accScope}:${rawUid}`) ??
          poolByAccountAlias.get(`${platform}@${accScope}:${bareUid}`) ??
          null

        let jobTitle = cleanStr(snap.sourceJobTitle)
        let jobKey = cleanStr(snap.sourceJobKey)
        if (!jobTitle && batchId) {
          const batchTxs = (txByBatch.get(batchId) ?? []).filter(
            (tx) =>
              tx.platform === platform &&
              (!normalizeOptionalAccountId(tx.accountId) ||
                normalizeAccountScopeId(tx.accountId) === accScope) &&
              tx.candidateUids.some((u) => u.trim() === rawUid || stripPlatformPrefix(u, platform) === bareUid)
          )
          const txTitles = [
            ...new Set(
              batchTxs
                .map((tx) => cleanStr(tx.sourceJobTitle) ?? cleanStr(tx.batchContextSnapshot?.title))
                .filter((t): t is string => Boolean(t))
            )
          ]
          if (txTitles.length === 1) {
            jobTitle = txTitles[0]!
            jobKey =
              jobKey ??
              cleanStr(batchTxs[0]?.effectiveJobContextKey) ??
              cleanStr(batchTxs[0]?.batchContextSnapshot?.key) ??
              null
          }
        }
        if (!jobTitle && poolEntry && batchId) {
          const pushOrigin = this.findPushOriginForBatch(poolEntry, batchId)
          if (pushOrigin?.jobTitle) {
            jobTitle = pushOrigin.jobTitle
            jobKey = jobKey ?? pushOrigin.jobKey
          }
        }
        if (!jobTitle && poolEntry) {
          const poolUntrusted =
            poolEntry.latestJobTitleSource === 'unattributed' ||
            poolEntry.latestJobTitleSource === 'batch_inferred'
          const distinctPoolJobs = this.getDistinctPoolJobTitles(poolEntry)
          if (!poolUntrusted && distinctPoolJobs.length <= 1 && cleanStr(poolEntry.latestJobTitle)) {
            jobTitle = cleanStr(poolEntry.latestJobTitle)
            jobKey = jobKey ?? cleanStr(poolEntry.latestJobKey)
          }
        }

        const aliases = new Set<string>([rawUid, bareUid])
        if (poolEntry) {
          for (const a of this.collectPoolAliases(poolEntry)) aliases.add(a)
        }
        out.push({
          cacheKey,
          platform,
          accountId: accScope,
          uid: poolEntry?.uid ?? rawUid,
          aliases,
          batchId,
          jobKey,
          jobTitle,
          poolEntry,
          snapshot: snap
        })
        continue
      }

      // Legacy bare `${platform}:${uid}` entry without embedded account/job attribution:
      // Recover ONLY if push history or TalentPool uniquely identifies a single `(accountId, job)`; otherwise REFUSE!
      const matchingTxs = batchId
        ? (txByBatch.get(batchId) ?? []).filter(
            (tx) =>
              tx.platform === platform &&
              tx.candidateUids.some((u) => u.trim() === rawUid || stripPlatformPrefix(u, platform) === bareUid)
          )
        : []

      const matchingPool = [
        ...(poolByPlatformAlias.get(`${platform}:${rawUid}`) ?? []),
        ...(poolByPlatformAlias.get(`${platform}:${bareUid}`) ?? [])
      ].filter((item, idx, arr) => arr.indexOf(item) === idx)

      if (matchingTxs.length > 0) {
        const distinctTxAccounts = new Set<string>()
        const distinctTxJobs = new Set<string>()
        for (const tx of matchingTxs) {
          const acc = normalizeOptionalAccountId(tx.accountId)
          if (acc) distinctTxAccounts.add(normalizeAccountScopeId(acc))
          const jt = cleanStr(tx.sourceJobTitle) ?? cleanStr(tx.batchContextSnapshot?.title)
          if (jt) distinctTxJobs.add(normalizeJobTitleForMatch(jt))
        }
        if (distinctTxAccounts.size > 1 || distinctTxJobs.size > 1) {
          continue
        }
        let resolvedAcc: string | null =
          distinctTxAccounts.size === 1 ? [...distinctTxAccounts][0]! : null
        let poolEntry: TalentPoolIndexEntry | null = null
        if (resolvedAcc) {
          poolEntry =
            poolByAccountAlias.get(`${platform}@${resolvedAcc}:${rawUid}`) ??
            poolByAccountAlias.get(`${platform}@${resolvedAcc}:${bareUid}`) ??
            null
        } else {
          const byBatchPool = matchingPool.filter((p) => p.latestPushState?.batchId?.trim() === batchId)
          const distinctPoolAccs = new Set(matchingPool.map((p) => normalizeAccountScopeId(p.accountId)))
          if (byBatchPool.length === 1) {
            poolEntry = byBatchPool[0]!
            resolvedAcc = normalizeAccountScopeId(poolEntry.accountId)
          } else if (distinctPoolAccs.size === 1 && matchingPool.length >= 1) {
            poolEntry = matchingPool[0]!
            resolvedAcc = [...distinctPoolAccs][0]!
          } else if (matchingPool.length === 0) {
            resolvedAcc = 'default'
          } else {
            // Multiple accounts in pool and tx didn't record accountId -> refuse ambiguous auto-attribution
            continue
          }
        }
        let txJobTitle =
          cleanStr(matchingTxs[0]!.sourceJobTitle) ??
          cleanStr(matchingTxs[0]!.batchContextSnapshot?.title) ??
          cleanStr(matchingTxs[0]!.recommendedJobTitle)
        let txJobKey =
          cleanStr(matchingTxs[0]!.effectiveJobContextKey) ??
          cleanStr(matchingTxs[0]!.batchContextSnapshot?.key) ??
          null
        if (!txJobTitle) {
          // Incomplete PushTransaction (has accountId but no jobTitle): NEVER auto-attribute across multi-job history!
          const distinctPoolJobs = this.getDistinctPoolJobTitles(poolEntry)
          if (distinctPoolJobs.length > 1) {
            continue
          }
          const pushOrigin = this.findPushOriginForBatch(poolEntry, batchId)
          if (pushOrigin?.jobTitle) {
            txJobTitle = pushOrigin.jobTitle
            txJobKey = txJobKey ?? pushOrigin.jobKey
          } else if (
            poolEntry &&
            distinctPoolJobs.length === 1 &&
            poolEntry.latestJobTitleSource !== 'unattributed' &&
            poolEntry.latestJobTitleSource !== 'batch_inferred' &&
            cleanStr(poolEntry.latestJobTitle)
          ) {
            txJobTitle = cleanStr(poolEntry.latestJobTitle)
            txJobKey = txJobKey ?? cleanStr(poolEntry.latestJobKey)
          } else {
            continue
          }
        }
        const aliases = new Set<string>([rawUid, bareUid])
        if (poolEntry) {
          for (const a of this.collectPoolAliases(poolEntry)) aliases.add(a)
        }
        out.push({
          cacheKey,
          platform,
          accountId: resolvedAcc,
          uid: poolEntry?.uid ?? rawUid,
          aliases,
          batchId,
          jobKey: txJobKey,
          jobTitle: txJobTitle,
          poolEntry,
          snapshot: snap
        })
        continue
      }

      // Legacy bare `${platform}:${uid}` entry without matching PushTransaction:
      // Refuse auto-attribution whenever candidate spans multiple accounts OR multiple distinct jobs in history!
      const byBatchPool = batchId
        ? matchingPool.filter(
            (p) =>
              (p.latestPushState?.status === 'succeeded' &&
                p.latestPushState?.batchId?.trim() === batchId) ||
              (p.pushedJobHistory ?? []).some((h) => h.batchId.trim() === batchId)
          )
        : []
      let uniquePool: TalentPoolIndexEntry | null = null
      if (byBatchPool.length === 1) {
        uniquePool = byBatchPool[0]!
      } else if (byBatchPool.length > 1) {
        continue
      } else if (matchingPool.length === 1) {
        uniquePool = matchingPool[0]!
      } else {
        // 0 or >=2 pool records across accounts/jobs without push history -> refuse auto-attribution!
        continue
      }

      const distinctPoolJobs = this.getDistinctPoolJobTitles(uniquePool)
      if (distinctPoolJobs.length > 1) {
        // Item #573 R4 P0-1: Legacy version:1 bare cache + multi-job history -> REFUSE auto-attribution!
        continue
      }

      const accScope = normalizeAccountScopeId(uniquePool.accountId)
      const poolUntrusted =
        uniquePool.latestJobTitleSource === 'unattributed' ||
        uniquePool.latestJobTitleSource === 'batch_inferred'
      const jobTitle = poolUntrusted ? null : cleanStr(uniquePool.latestJobTitle)
      if (!jobTitle) {
        continue
      }
      const jobKey = cleanStr(uniquePool.latestJobKey)
      const aliases = new Set<string>([rawUid, bareUid, ...this.collectPoolAliases(uniquePool)])
      out.push({
        cacheKey,
        platform,
        accountId: accScope,
        uid: uniquePool.uid,
        aliases,
        batchId,
        jobKey,
        jobTitle,
        poolEntry: uniquePool,
        snapshot: snap
      })
    }
    return out
  }

  private findBestSnapshotForTarget(
    resolvedSnapshots: readonly ResolvedCachedSnapshot[],
    target: {
      platform: PlatformId
      uid: string
      aliases?: readonly (string | null | undefined)[]
      accountId?: string | null
      requireAccountMatch: boolean
      jobTitle?: string | null
      requireJobMatchWhenNull?: boolean
      jobKey?: string | null
      pushBatchId?: string | null
    }
  ): CandidateZhiyuScreeningSnapshot | null {
    const uidSet = new Set<string>([target.uid.trim(), stripPlatformPrefix(target.uid, target.platform)])
    for (const a of target.aliases ?? []) {
      const clean = a?.trim()
      if (clean) {
        uidSet.add(clean)
        uidSet.add(stripPlatformPrefix(clean, target.platform))
      }
    }
    const targetAccScope =
      target.accountId !== undefined && target.accountId !== null && target.accountId.trim()
        ? normalizeAccountScopeId(target.accountId)
        : target.requireAccountMatch
          ? normalizeAccountScopeId(target.accountId)
          : null
    const targetNormJob = normalizeJobTitleForMatch(target.jobTitle)
    const targetPushBatchId = cleanStr(target.pushBatchId)

    const candidates: ResolvedCachedSnapshot[] = []
    for (const r of resolvedSnapshots) {
      if (r.platform !== target.platform) continue
      const uidMatched = [...uidSet].some((u) => u && (r.uid === u || r.aliases.has(u)))
      if (!uidMatched) continue
      if (targetAccScope !== null && r.accountId !== targetAccScope) continue

      const snapNormJob = normalizeJobTitleForMatch(r.jobTitle)
      if (!snapNormJob) {
        // Never attach an unattributed snapshot (e.g. incomplete tx + multi-job history) to a named job!
        if (targetNormJob) continue
        if (target.requireJobMatchWhenNull && (!targetPushBatchId || targetPushBatchId !== r.batchId)) {
          continue
        }
      }
      if (snapNormJob && targetNormJob && snapNormJob !== targetNormJob) {
        continue
      }
      if (
        snapNormJob &&
        !targetNormJob &&
        target.requireJobMatchWhenNull &&
        (!targetPushBatchId || targetPushBatchId !== r.batchId)
      ) {
        continue
      }
      const snapRealJobId = parseCalibrationJobKey(r.jobKey)?.comparableRealJobId ?? null
      if (
        snapRealJobId &&
        target.jobKey &&
        isComparableRealJobIdConflict({
          targetRealJobId: snapRealJobId,
          targetPlatform: r.platform,
          sampleJobKey: target.jobKey,
          samplePlatform: target.platform
        })
      ) {
        continue
      }
      candidates.push(r)
    }

    if (candidates.length === 0) return null
    if (targetAccScope === null) {
      const distinctAccounts = new Set(candidates.map((c) => c.accountId))
      if (distinctAccounts.size > 1) {
        return null
      }
    }
    if (targetPushBatchId) {
      const exactBatch = candidates.find((c) => c.batchId === targetPushBatchId)
      if (exactBatch) return exactBatch.snapshot
    }
    candidates.sort((a, b) => {
      const syncDiff = parseIsoMs(b.snapshot.syncedAt) - parseIsoMs(a.snapshot.syncedAt)
      if (syncDiff !== 0) return syncDiff
      return parseIsoMs(b.snapshot.latestUpdatedAt) - parseIsoMs(a.snapshot.latestUpdatedAt)
    })
    return candidates[0]!.snapshot
  }

  async getCandidateScreeningSnapshot(
    platform: PlatformId,
    uid: string,
    aliases?: readonly (string | null | undefined)[],
    options?: {
      accountId?: string | null
      jobTitle?: string | null
      jobKey?: string | null
      pushBatchId?: string | null
    }
  ): Promise<CandidateZhiyuScreeningSnapshot | null> {
    const cache = await this.ensureCacheLoaded()
    const targetUidSet = new Set<string>([uid.trim(), stripPlatformPrefix(uid, platform)])
    for (const a of aliases ?? []) {
      const clean = a?.trim()
      if (clean) {
        targetUidSet.add(clean)
        targetUidSet.add(stripPlatformPrefix(clean, platform))
      }
    }
    const matchingCacheEntries = this.findMatchingCacheEntries(cache, platform, targetUidSet)
    if (matchingCacheEntries.length === 0) {
      return null
    }
    const scopedCache: ZhiyuScreeningCacheFile = {
      ...cache,
      byCandidateKey: Object.fromEntries(matchingCacheEntries)
    }
    const [rawPoolItems, transactions] = await Promise.all([
      this.safeListTalentPool(),
      this.safeListPushTransactions()
    ])
    const matchingPoolItems = rawPoolItems.filter(
      (item) =>
        item.platform === platform &&
        this.collectPoolAliases(item).some((alias) => targetUidSet.has(alias))
    )
    const poolItems = await this.hydrateLegacyPoolJobHistoryIfMissing(matchingPoolItems, {
      cache: scopedCache,
      transactions
    })
    const resolved = this.resolveCachedSnapshots(scopedCache, poolItems, transactions)
    return this.findBestSnapshotForTarget(resolved, {
      platform,
      uid,
      aliases,
      accountId: options?.accountId,
      requireAccountMatch: options?.accountId !== undefined,
      jobTitle: options?.jobTitle,
      requireJobMatchWhenNull: options?.jobTitle === null,
      jobKey: options?.jobKey,
      pushBatchId: options?.pushBatchId
    })
  }

  async getCacheMeta(): Promise<{
    lastSyncAt: string | null
    degradedError: ZhiyuSyncDegradedError | null
  }> {
    const cache = await this.ensureCacheLoaded()
    return {
      lastSyncAt: cache.lastSyncAt,
      degradedError: cache.lastError
    }
  }

  /**
   * In-memory read-only enrichment of CaptureBatchListResponse (0 disk writes to batch files).
   * Enforces full `(platform, accountId, uid, job)` attribution isolation.
   */
  async enrichCaptureBatches(list: CaptureBatchListResponse): Promise<CaptureBatchListResponse> {
    const cache = await this.ensureCacheLoaded()
    if (Object.keys(cache.byCandidateKey).length === 0) {
      return {
        ...list,
        ...(cache.lastSyncAt ? { zhiyuLastSyncAt: cache.lastSyncAt } : {}),
        ...(cache.lastError ? { zhiyuDegradedError: cache.lastError } : {})
      }
    }
    const [rawPoolItems, transactions] = await Promise.all([
      this.safeListTalentPool(),
      this.safeListPushTransactions()
    ])
    const poolItems = await this.hydrateLegacyPoolJobHistoryIfMissing(rawPoolItems, {
      cache,
      transactions
    })
    const resolved = this.resolveCachedSnapshots(cache, poolItems, transactions)
    const enrichedBatches: CaptureBatchView[] = list.batches.map((batch) => ({
      ...batch,
      candidates: batch.candidates.map((cand) => {
        const plat = cand.platform ?? batch.platform
        const untrustedJob =
          cand.jobTitleSource === 'batch_inferred' || cand.jobTitleSource === 'unattributed'
        const pushCompatible = isPushStateCompatibleWithJob(cand.pushState, {
          platform: plat,
          accountId: cand.accountId ?? batch.accountId ?? null,
          jobTitle: untrustedJob ? null : (cand.jobTitle ?? null),
          jobKey: untrustedJob ? null : (cand.jobKey ?? null),
          roundId: cand.roundId ?? batch.roundId ?? null
        })
        const snap = this.findBestSnapshotForTarget(resolved, {
          platform: plat,
          uid: cand.uid,
          accountId: cand.accountId ?? batch.accountId ?? null,
          requireAccountMatch: true,
          jobTitle: untrustedJob ? null : (cand.jobTitle ?? null),
          requireJobMatchWhenNull: true,
          jobKey: untrustedJob ? null : (cand.jobKey ?? null),
          pushBatchId: pushCompatible ? (cand.pushState?.batchId ?? null) : null
        })
        return snap ? { ...cand, zhiyuScreening: snap } : cand
      })
    }))
    return {
      ...list,
      batches: enrichedBatches,
      ...(cache.lastSyncAt ? { zhiyuLastSyncAt: cache.lastSyncAt } : {}),
      ...(cache.lastError ? { zhiyuDegradedError: cache.lastError } : {})
    }
  }

  /**
   * In-memory read-only enrichment of TalentPoolListResponse (0 disk writes to talent pool).
   * Enforces full `(platform, accountId, uid, job)` attribution isolation.
   */
  async enrichTalentPoolList(list: TalentPoolListResponse): Promise<TalentPoolListResponse> {
    const cache = await this.ensureCacheLoaded()
    if (Object.keys(cache.byCandidateKey).length === 0) {
      return list
    }
    const [rawPoolItems, transactions] = await Promise.all([
      this.safeListTalentPool(),
      this.safeListPushTransactions()
    ])
    const effectiveRawPool = rawPoolItems.length > 0 ? rawPoolItems : list.items
    const effectivePool = await this.hydrateLegacyPoolJobHistoryIfMissing(effectiveRawPool, {
      cache,
      transactions
    })
    const resolved = this.resolveCachedSnapshots(cache, effectivePool, transactions)
    return {
      ...list,
      items: list.items.map((item) => {
        const untrustedJob =
          item.latestJobTitleSource === 'batch_inferred' ||
          item.latestJobTitleSource === 'unattributed'
        const pushCompatible = isPushStateCompatibleWithJob(item.latestPushState, {
          platform: item.platform,
          accountId: item.accountId ?? null,
          jobTitle: untrustedJob ? null : (item.latestJobTitle ?? null),
          jobKey: untrustedJob ? null : (item.latestJobKey ?? null),
          roundId: item.latestRoundId ?? null,
          evaluatedJobTitles: item.evaluatedJobTitles
        })
        const snap = this.findBestSnapshotForTarget(resolved, {
          platform: item.platform,
          uid: item.uid,
          aliases: this.collectPoolAliases(item),
          accountId: item.accountId ?? null,
          requireAccountMatch: true,
          jobTitle: untrustedJob ? null : (item.latestJobTitle ?? null),
          requireJobMatchWhenNull: true,
          jobKey: untrustedJob ? null : (item.latestJobKey ?? null),
          pushBatchId: pushCompatible ? (item.latestPushState?.batchId ?? null) : null
        })
        return snap ? { ...item, zhiyuScreening: snap } : item
      })
    }
  }

  /**
   * In-memory read-only enrichment of TalentPoolCandidateDetail (0 disk writes to profile).
   * Item #604 P0-1: O(1) fast path when the candidate has no cached screening snapshot, and
   * reuses in-memory `detail.profile.evaluations` without scanning unrelated pool profiles.
   */
  async enrichTalentPoolDetail(detail: TalentPoolCandidateDetail): Promise<TalentPoolCandidateDetail> {
    const cache = await this.ensureCacheLoaded()
    const profile = detail.profile
    const rawAliases = [
      profile.candidateRef,
      profile.candidateId,
      profile.resumeId,
      ...(profile.aliases ?? [])
    ]
    const targetUidSet = new Set<string>([
      profile.uid.trim(),
      stripPlatformPrefix(profile.uid, profile.platform)
    ])
    for (const a of rawAliases) {
      const clean = a?.trim()
      if (clean) {
        targetUidSet.add(clean)
        targetUidSet.add(stripPlatformPrefix(clean, profile.platform))
      }
    }

    const matchingCacheEntries = this.findMatchingCacheEntries(
      cache,
      profile.platform,
      targetUidSet
    )
    if (matchingCacheEntries.length === 0) {
      return detail
    }

    const untrustedJob =
      profile.latestJobTitleSource === 'batch_inferred' ||
      profile.latestJobTitleSource === 'unattributed'
    const distinctTitles = [
      ...new Set(
        profile.evaluations
          .filter(
            (ev) =>
              ev.jobTitleSource !== 'unattributed' &&
              ev.jobTitleSource !== 'batch_inferred' &&
              Boolean(cleanStr(ev.jobTitle))
          )
          .map((ev) => cleanStr(ev.jobTitle)!)
      )
    ]
    const pushCompatible = isPushStateCompatibleWithJob(profile.latestPushState, {
      platform: profile.platform,
      accountId: profile.accountId ?? null,
      jobTitle: untrustedJob ? null : (profile.latestJobTitle ?? null),
      jobKey: untrustedJob ? null : (profile.latestJobKey ?? null),
      roundId: profile.latestRoundId ?? null,
      evaluatedJobTitles: distinctTitles
    })

    const scopedCache: ZhiyuScreeningCacheFile = {
      ...cache,
      byCandidateKey: Object.fromEntries(matchingCacheEntries)
    }
    const selfPoolEntry = this.buildSyntheticPoolEntryFromProfile(profile)
    const selfAccountScope = normalizeAccountScopeId(profile.accountId)

    let hasLegacyBareEntry = false
    let needsTransactions = false
    for (const [cacheKey, snap] of matchingCacheEntries) {
      const parsed = parseZhiyuCacheKey(cacheKey)
      const explicitAcc =
        normalizeOptionalAccountId(snap.accountId) ?? normalizeOptionalAccountId(parsed.accountId)
      if (parsed.isLegacyBare && explicitAcc === null) {
        hasLegacyBareEntry = true
        needsTransactions = true
      } else if (!cleanStr(snap.sourceJobTitle)) {
        needsTransactions = true
      }
    }

    const transactions = needsTransactions ? await this.safeListPushTransactions() : []
    let candidatePoolItems: TalentPoolIndexEntry[] = [selfPoolEntry]
    if (hasLegacyBareEntry) {
      const rawPoolItems = await this.safeListTalentPool()
      const sameUidOtherAccountItems = rawPoolItems.filter(
        (item) =>
          item.platform === profile.platform &&
          normalizeAccountScopeId(item.accountId) !== selfAccountScope &&
          this.collectPoolAliases(item).some((alias) => targetUidSet.has(alias))
      )
      if (sameUidOtherAccountItems.length > 0) {
        const hydratedPeers = await this.hydrateLegacyPoolJobHistoryIfMissing(
          sameUidOtherAccountItems,
          { cache: scopedCache, transactions }
        )
        candidatePoolItems = [selfPoolEntry, ...hydratedPeers]
      }
    }

    const resolved = this.resolveCachedSnapshots(scopedCache, candidatePoolItems, transactions)
    const snap = this.findBestSnapshotForTarget(resolved, {
      platform: profile.platform,
      uid: profile.uid,
      aliases: rawAliases,
      accountId: profile.accountId ?? null,
      requireAccountMatch: true,
      jobTitle: untrustedJob ? null : (profile.latestJobTitle ?? null),
      requireJobMatchWhenNull: (untrustedJob ? null : (profile.latestJobTitle ?? null)) === null,
      jobKey: untrustedJob ? null : (profile.latestJobKey ?? null),
      pushBatchId: pushCompatible ? (profile.latestPushState?.batchId ?? null) : null
    })
    if (!snap) return detail
    return {
      ...detail,
      zhiyuScreening: snap,
      profile: {
        ...profile,
        zhiyuScreening: snap
      }
    }
  }

  async buildJobConversionSummaries(filters: {
    jobTitle?: string
    platform?: PlatformId
    accountId?: string
  } = {}): Promise<JobZhiyuConversionSummary[]> {
    const cache = await this.ensureCacheLoaded()
    const { batches: discoveredBatches, poolItems, transactions } =
      await this.discoverPushedBatches(cache)
    const resolvedSnapshots = this.resolveCachedSnapshots(cache, poolItems, transactions)

    const snapshotByScopedKey = new Map<string, ResolvedCachedSnapshot>()
    for (const r of resolvedSnapshots) {
      if (r.batchId) {
        snapshotByScopedKey.set(buildScopedZhiyuCacheKey(r.platform, r.accountId, r.uid, r.batchId), r)
      }
    }

    const filterNormJob = normalizeJobTitleForMatch(filters.jobTitle)
    const filterAccount = filters.accountId?.trim()
      ? normalizeAccountScopeId(filters.accountId)
      : null

    interface PushedRecordEntry {
      platform: PlatformId
      accountId: string
      uid: string
      batchId: string
      jobTitle: string | null
      jobKey: string | null
      name: string
      currentTitle?: string
      company?: string
      experienceYears?: string
      aiDecision: CandidateDecision
      summarySnippet?: string
      snapshot: CandidateZhiyuScreeningSnapshot | null
    }

    const pushedRecords: PushedRecordEntry[] = []
    const coveredScopedKeys = new Set<string>()
    const coveredPoolKeys = new Set<string>()

    // Source 1: Discovered pushed candidates (preserves exact push-time accountId, jobTitle, jobKey, batchId!)
    // Authoritative cached snapshot job attribution MUST NEVER be overwritten by a candidate's later job switch!
    for (const batch of discoveredBatches) {
      for (const local of batch.candidates) {
        const scopedKey = buildScopedZhiyuCacheKey(local.platform, local.accountId, local.uid, batch.batchId)
        coveredScopedKeys.add(scopedKey)
        coveredPoolKeys.add(`${local.platform}@${local.accountId}:${local.uid}`)
        const directResolved = snapshotByScopedKey.get(scopedKey) ?? null
        const preferCachedJob =
          Boolean(directResolved?.jobTitle) &&
          (local.attributionStrength !== 'tx' || !local.jobTitle)
        const effectiveJobTitle = preferCachedJob
          ? directResolved!.jobTitle
          : local.jobTitle
        const effectiveJobKey = preferCachedJob
          ? (directResolved!.jobKey ?? local.jobKey)
          : local.jobKey
        if (!effectiveJobTitle) {
          // Ambiguous / unattributed push (e.g. incomplete tx + multi-job history) -> NEVER fabricate job bucket!
          continue
        }
        const matchedSnap =
          directResolved?.snapshot ??
          this.findBestSnapshotForTarget(resolvedSnapshots, {
            platform: local.platform,
            uid: local.uid,
            aliases: [...local.aliases],
            accountId: local.accountId,
            requireAccountMatch: true,
            jobTitle: effectiveJobTitle,
            jobKey: effectiveJobKey,
            pushBatchId: batch.batchId
          })
        pushedRecords.push({
          platform: local.platform,
          accountId: local.accountId,
          uid: local.uid,
          batchId: batch.batchId,
          jobTitle: effectiveJobTitle,
          jobKey: effectiveJobKey,
          name: local.name,
          currentTitle: local.currentTitle,
          company: local.company,
          experienceYears: local.experienceYears,
          aiDecision: local.aiDecision,
          summarySnippet: local.summarySnippet,
          snapshot: matchedSnap
        })
      }
    }

    // Source 2: Remaining unambiguously attributed cached snapshots not covered by Source 1
    // (e.g. pre-populated cache files without latestPushState.status === 'succeeded')
    for (const r of resolvedSnapshots) {
      if (!r.jobTitle) continue
      const scopedKey = r.batchId
        ? buildScopedZhiyuCacheKey(r.platform, r.accountId, r.uid, r.batchId)
        : ''
      const poolKey = `${r.platform}@${r.accountId}:${r.uid}`
      if ((scopedKey && coveredScopedKeys.has(scopedKey)) || (!scopedKey && coveredPoolKeys.has(poolKey))) {
        continue
      }
      if (scopedKey) coveredScopedKeys.add(scopedKey)
      coveredPoolKeys.add(poolKey)
      pushedRecords.push({
        platform: r.platform,
        accountId: r.accountId,
        uid: r.uid,
        batchId: r.batchId,
        jobTitle: r.jobTitle,
        jobKey: r.jobKey,
        name: r.poolEntry?.name ?? r.snapshot.candidateName ?? r.uid,
        currentTitle: r.poolEntry?.currentTitle ?? undefined,
        company: r.poolEntry?.company ?? undefined,
        experienceYears: r.poolEntry?.experienceYears ?? undefined,
        aiDecision: r.poolEntry?.latestAiDecision ?? r.poolEntry?.latestDecision ?? 'recommend',
        summarySnippet: r.poolEntry?.latestSummary ? r.poolEntry.latestSummary.slice(0, 240) : undefined,
        snapshot: r.snapshot
      })
    }

    interface ScopedAccumulator {
      platform: PlatformId
      accountId: string
      pushedCount: number
      interviewCount: number
      rejectCount: number
      holdCount: number
      pendingCount: number
      rejectNotes: string[]
    }

    interface JobBucket {
      jobTitle: string
      normJobTitle: string
      /** Deduplicated best pushed record per `${platform}:${accountId}:${uid}` inside this job bucket */
      entriesByCandidate: Map<string, PushedRecordEntry>
    }

    const buckets = new Map<string, JobBucket>()

    for (const rec of pushedRecords) {
      if (filters.platform && rec.platform !== filters.platform) continue
      if (filterAccount && rec.accountId !== filterAccount) continue

      const rawJobTitle = rec.jobTitle?.trim() || ''
      const jobTitle = rawJobTitle || '未分类岗位'
      const normJobTitle = normalizeJobTitleForMatch(jobTitle)
      if (filterNormJob && normJobTitle !== filterNormJob) continue

      let bucket = buckets.get(normJobTitle)
      if (!bucket) {
        bucket = {
          jobTitle,
          normJobTitle,
          entriesByCandidate: new Map<string, PushedRecordEntry>()
        }
        buckets.set(normJobTitle, bucket)
      }

      const dedupeKey = `${rec.platform}:${rec.accountId}:${rec.uid}`
      const prev = bucket.entriesByCandidate.get(dedupeKey)
      if (!prev) {
        bucket.entriesByCandidate.set(dedupeKey, rec)
      } else {
        const prevPriority = STATUS_PRIORITY[prev.snapshot?.aggregatedStatus ?? 'pending'] ?? 1
        const nextPriority = STATUS_PRIORITY[rec.snapshot?.aggregatedStatus ?? 'pending'] ?? 1
        const prevMs = parseIsoMs(prev.snapshot?.latestUpdatedAt ?? prev.snapshot?.syncedAt)
        const nextMs = parseIsoMs(rec.snapshot?.latestUpdatedAt ?? rec.snapshot?.syncedAt)
        if (nextPriority > prevPriority || (nextPriority === prevPriority && nextMs >= prevMs)) {
          bucket.entriesByCandidate.set(dedupeKey, rec)
        }
      }
    }

    return [...buckets.values()]
      .map((b): JobZhiyuConversionSummary => {
        let interviewCount = 0
        let rejectCount = 0
        let holdCount = 0
        let pendingCount = 0
        const rejectNotes: string[] = []
        const rejectFeedbackSamples: ZhiyuRejectFeedbackSample[] = []
        const scopedMap = new Map<string, ScopedAccumulator>()

        for (const rec of b.entriesByCandidate.values()) {
          const snap = rec.snapshot
          const status: ZhiyuScreeningStatus = snap?.aggregatedStatus ?? 'pending'
          if (status === 'interview') interviewCount += 1
          else if (status === 'reject') rejectCount += 1
          else if (status === 'hold') holdCount += 1
          else pendingCount += 1

          const scopeKey = `${rec.platform}:${rec.accountId}`
          let acc = scopedMap.get(scopeKey)
          if (!acc) {
            acc = {
              platform: rec.platform,
              accountId: rec.accountId,
              pushedCount: 0,
              interviewCount: 0,
              rejectCount: 0,
              holdCount: 0,
              pendingCount: 0,
              rejectNotes: []
            }
            scopedMap.set(scopeKey, acc)
          }
          acc.pushedCount += 1
          if (status === 'interview') acc.interviewCount += 1
          else if (status === 'reject') acc.rejectCount += 1
          else if (status === 'hold') acc.holdCount += 1
          else acc.pendingCount += 1

          if (status === 'reject' && snap) {
            const rejectReviewers = snap.reviewers.filter((r) => r.status === 'reject')
            const primaryRej =
              rejectReviewers.find((r) => r.note) ?? rejectReviewers[0] ?? snap.reviewers[0]
            const noteText = primaryRej?.note ?? snap.primaryNote ?? ''
            if (noteText) {
              rejectNotes.push(noteText)
              acc.rejectNotes.push(noteText)
            }
            const rawJobTitle = rec.jobTitle?.trim() || ''
            rejectFeedbackSamples.push({
              uid: rec.uid,
              platform: rec.platform,
              accountId: rec.accountId,
              jobKey: rec.jobKey ?? null,
              ...(rawJobTitle ? { jobTitle: rawJobTitle } : {}),
              name: rec.name,
              currentTitle: rec.currentTitle,
              company: rec.company,
              experienceYears: rec.experienceYears,
              aiDecision: rec.aiDecision,
              reviewerName: primaryRej?.reviewerName ?? snap.primaryReviewerName ?? '业务面试官',
              note: noteText || '知遇业务筛选标记不合适',
              batchId: snap.batchId,
              updatedAt: primaryRej?.updatedAt ?? snap.latestUpdatedAt,
              summarySnippet: rec.summarySnippet
            })
          }
        }

        const pushedCount = b.entriesByCandidate.size
        const scopedBreakdowns: ScopedZhiyuConversionBreakdown[] = [...scopedMap.values()].map(
          (acc) => ({
            platform: acc.platform,
            accountId: acc.accountId,
            pushedCount: acc.pushedCount,
            interviewCount: acc.interviewCount,
            rejectCount: acc.rejectCount,
            holdCount: acc.holdCount,
            pendingCount: acc.pendingCount,
            interviewRate:
              acc.pushedCount > 0 ? Math.round((acc.interviewCount / acc.pushedCount) * 100) : null,
            topRejectReasons: extractTopBusinessRejectReasons(acc.rejectNotes, 3)
          })
        )

        // Item #573 P1-7: Return FULL deduplicated rejectFeedbackSamples (NO early 20-item slice!)
        // so frontend accurately computes merged deduped totals (e.g., 25 business + 1 HR = 26) before slicing top 20.
        const sortedRejectSamples = rejectFeedbackSamples.sort((a, bSample) => {
          const aHasNote = a.note !== '知遇业务筛选标记不合适' ? 1 : 0
          const bHasNote = bSample.note !== '知遇业务筛选标记不合适' ? 1 : 0
          if (bHasNote !== aHasNote) return bHasNote - aHasNote
          return parseIsoMs(bSample.updatedAt) - parseIsoMs(a.updatedAt)
        })

        return {
          jobTitle: b.jobTitle,
          normJobTitle: b.normJobTitle,
          pushedCount,
          interviewCount,
          rejectCount,
          holdCount,
          pendingCount,
          interviewRate:
            pushedCount > 0 ? Math.round((interviewCount / pushedCount) * 100) : null,
          topRejectReasons: extractTopBusinessRejectReasons(rejectNotes, 3),
          rejectFeedbackSamples: sortedRejectSamples,
          scopedBreakdowns
        }
      })
      .sort((a, b) => b.pushedCount - a.pushedCount || a.jobTitle.localeCompare(b.jobTitle, 'zh-CN'))
  }

  /**
   * Builds honest job-level Zhiyu stats keyed by normalized job title for Module A's Historical Standard Library.
   * Only populates entries with real `pushedCount > 0`; never fabricates percentages.
   */
  async buildJobZhiyuStatsMap(): Promise<Map<string, HistoricalStandardZhiyuStats>> {
    const summaries = await this.buildJobConversionSummaries()
    const map = new Map<string, HistoricalStandardZhiyuStats>()
    for (const s of summaries) {
      if (s.pushedCount <= 0 || s.interviewRate === null) continue
      map.set(s.normJobTitle, {
        pushedCount: s.pushedCount,
        interviewCount: s.interviewCount,
        rejectCount: s.rejectCount,
        holdCount: s.holdCount,
        pendingCount: s.pendingCount,
        interviewRate: s.interviewRate
      })
    }
    return map
  }

  async getResultsSummary(filters: {
    jobTitle?: string
    platform?: PlatformId
    accountId?: string
  } = {}): Promise<ZhiyuResultsSummaryResponse> {
    const cache = await this.ensureCacheLoaded()
    const jobs = await this.buildJobConversionSummaries(filters)
    const totals = {
      pushed: 0,
      interview: 0,
      reject: 0,
      hold: 0,
      pending: 0,
      interviewRate: null as number | null
    }
    for (const j of jobs) {
      totals.pushed += j.pushedCount
      totals.interview += j.interviewCount
      totals.reject += j.rejectCount
      totals.hold += j.holdCount
      totals.pending += j.pendingCount
    }
    if (totals.pushed > 0) {
      totals.interviewRate = Math.round((totals.interview / totals.pushed) * 100)
    }
    return {
      lastSyncAt: cache.lastSyncAt,
      degradedError: cache.lastError,
      totals,
      jobs
    }
  }
}

export function attachScreeningToCandidate(
  candidate: ReviewCandidate,
  snapshot: CandidateZhiyuScreeningSnapshot | null
): ReviewCandidate {
  if (!snapshot) return candidate
  return {
    ...candidate,
    zhiyuScreening: snapshot
  }
}

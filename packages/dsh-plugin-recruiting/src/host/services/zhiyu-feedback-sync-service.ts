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
  TalentPoolCandidateDetail,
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
import { normalizeAccountScopeId } from '../../shared/calibration-scope.js'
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
  /** Keyed by `${platform}:${canonicalUid}` */
  byCandidateKey: Record<string, CandidateZhiyuScreeningSnapshot>
}

interface DiscoveredLocalCandidate {
  key: string
  platform: PlatformId
  uid: string
  aliases: Set<string>
  name: string
  normName: string
  jobTitle: string | null
  recommendedJobTitle: string | null
  materialId: string | null
  currentTitle?: string
  company?: string
  experienceYears?: string
  aiDecision: CandidateDecision
  summarySnippet?: string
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

  private async discoverPushedBatches(): Promise<{
    batches: DiscoveredPushedBatch[]
    candidateByKey: Map<string, DiscoveredLocalCandidate>
  }> {
    const [transactions, poolRes] = await Promise.all([
      this.configStore.listPushTransactions().catch(() => [] as PushTransaction[]),
      this.talentPoolStore.listTalentPool({ foregroundOnly: false }).catch(() => ({ items: [] as TalentPoolIndexEntry[] }))
    ])

    const poolByKey = new Map<string, TalentPoolIndexEntry>()
    const poolByAlias = new Map<string, TalentPoolIndexEntry>()
    for (const item of poolRes.items) {
      const key = `${item.platform}:${item.uid}`
      poolByKey.set(key, item)
      for (const alias of [
        item.uid,
        stripPlatformPrefix(item.uid, item.platform),
        item.candidateRef,
        item.candidateId,
        item.resumeId,
        ...(item.aliases ?? [])
      ]) {
        if (alias && alias.trim()) {
          poolByAlias.set(`${item.platform}:${alias.trim()}`, item)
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
      rawUid: string,
      poolEntry: TalentPoolIndexEntry | undefined,
      meta: {
        jobTitle?: string | null
        recommendedJobTitle?: string | null
        materialId?: string | null
      }
    ): DiscoveredLocalCandidate => {
      const canonicalUid = poolEntry?.uid ?? rawUid
      const key = `${platform}:${canonicalUid}`
      const aliases = new Set<string>([rawUid, stripPlatformPrefix(rawUid, platform), canonicalUid, stripPlatformPrefix(canonicalUid, platform)])
      if (poolEntry) {
        for (const a of [poolEntry.candidateRef, poolEntry.candidateId, poolEntry.resumeId, ...(poolEntry.aliases ?? [])]) {
          if (a && a.trim()) aliases.add(a.trim())
        }
      }
      const displayName = poolEntry?.name?.trim() || canonicalUid
      const cand: DiscoveredLocalCandidate = {
        key,
        platform,
        uid: canonicalUid,
        aliases,
        name: displayName,
        normName: normalizeNameForMatch(displayName),
        jobTitle: poolEntry?.latestJobTitle?.trim() || meta.jobTitle?.trim() || null,
        recommendedJobTitle: meta.recommendedJobTitle?.trim() || null,
        materialId: meta.materialId?.trim() || null,
        currentTitle: poolEntry?.currentTitle ?? undefined,
        company: poolEntry?.company ?? undefined,
        experienceYears: poolEntry?.experienceYears ?? undefined,
        aiDecision: poolEntry?.latestAiDecision ?? poolEntry?.latestDecision ?? 'recommend',
        summarySnippet: poolEntry?.latestSummary ? poolEntry.latestSummary.slice(0, 240) : undefined
      }
      candidateByKey.set(key, cand)
      return cand
    }

    // Source 1: ConfigStore succeeded PushTransactions (richest metadata: materialIds, recommendedJobTitle, timestamps)
    for (const tx of transactions) {
      if (tx.status !== 'succeeded' || !tx.batchId?.trim()) continue
      const batchId = tx.batchId.trim()
      const pushedMs = parseIsoMs(tx.pushedAt || tx.updatedAt || tx.createdAt)
      const batch = ensureBatch(batchId, tx.platform, pushedMs)
      if (tx.sourceJobTitle?.trim()) batch.jobTitles.add(tx.sourceJobTitle.trim())
      if (tx.recommendedJobTitle?.trim()) batch.jobTitles.add(tx.recommendedJobTitle.trim())

      for (const rawUid of tx.candidateUids) {
        const cleanUid = rawUid.trim()
        if (!cleanUid) continue
        const poolEntry =
          poolByKey.get(`${tx.platform}:${cleanUid}`) ??
          poolByAlias.get(`${tx.platform}:${cleanUid}`) ??
          poolByAlias.get(`${tx.platform}:${stripPlatformPrefix(cleanUid, tx.platform)}`)
        const cand = buildLocalCandidate(tx.platform, cleanUid, poolEntry, {
          jobTitle: tx.sourceJobTitle ?? null,
          recommendedJobTitle: tx.recommendedJobTitle ?? null,
          materialId: tx.materialIds?.[cleanUid] ?? null
        })
        if (cand.jobTitle) batch.jobTitles.add(cand.jobTitle)
        if (!batch.candidates.some((c) => c.key === cand.key)) {
          batch.candidates.push(cand)
        } else {
          // Merge materialId if a later append tx added it
          const existing = batch.candidates.find((c) => c.key === cand.key)!
          if (!existing.materialId && cand.materialId) existing.materialId = cand.materialId
          for (const a of cand.aliases) existing.aliases.add(a)
        }
      }
    }

    // Source 2: TalentPoolStore succeeded pushes (covers legacy/reconciled batches without local tx)
    for (const item of poolRes.items) {
      const ps = item.latestPushState
      if (!ps || ps.status !== 'succeeded' || !ps.batchId?.trim()) continue
      const batchId = ps.batchId.trim()
      const pushedMs = parseIsoMs(ps.pushedAt || ps.autoPushedAt || ps.reconciledAt || item.updatedAt)
      const batch = ensureBatch(batchId, item.platform, pushedMs)
      const cand = buildLocalCandidate(item.platform, item.uid, item, {
        jobTitle: item.latestJobTitle ?? null
      })
      if (cand.jobTitle) batch.jobTitles.add(cand.jobTitle)
      if (!batch.candidates.some((c) => c.key === cand.key)) {
        batch.candidates.push(cand)
      }
    }

    const batches = [...batchMap.values()].sort((a, b) => b.latestPushedAtMs - a.latestPushedAtMs)
    return { batches, candidateByKey }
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

    const { batches: discoveredBatches } = await this.discoverPushedBatches()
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
            nextByCandidateKey[entry.key] = entry.snapshot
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

  async getCandidateScreeningSnapshot(
    platform: PlatformId,
    uid: string,
    aliases?: readonly (string | null | undefined)[]
  ): Promise<CandidateZhiyuScreeningSnapshot | null> {
    const cache = await this.ensureCacheLoaded()
    const direct = cache.byCandidateKey[`${platform}:${uid}`]
    if (direct) return direct
    const bare = stripPlatformPrefix(uid, platform)
    if (bare !== uid && cache.byCandidateKey[`${platform}:${bare}`]) {
      return cache.byCandidateKey[`${platform}:${bare}`]!
    }
    if (aliases) {
      for (const alias of aliases) {
        const clean = alias?.trim()
        if (!clean) continue
        const hit = cache.byCandidateKey[`${platform}:${clean}`]
        if (hit) return hit
      }
    }
    return null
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
   */
  async enrichCaptureBatches(list: CaptureBatchListResponse): Promise<CaptureBatchListResponse> {
    const cache = await this.ensureCacheLoaded()
    const enrichedBatches: CaptureBatchView[] = list.batches.map((batch) => ({
      ...batch,
      candidates: batch.candidates.map((cand) => {
        const plat = cand.platform ?? batch.platform
        const snap =
          cache.byCandidateKey[`${plat}:${cand.uid}`] ??
          cache.byCandidateKey[`${plat}:${stripPlatformPrefix(cand.uid, plat)}`] ??
          null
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
   */
  async enrichTalentPoolList(list: TalentPoolListResponse): Promise<TalentPoolListResponse> {
    const cache = await this.ensureCacheLoaded()
    return {
      ...list,
      items: list.items.map((item) => {
        const snap =
          cache.byCandidateKey[`${item.platform}:${item.uid}`] ??
          cache.byCandidateKey[`${item.platform}:${stripPlatformPrefix(item.uid, item.platform)}`] ??
          null
        return snap ? { ...item, zhiyuScreening: snap } : item
      })
    }
  }

  /**
   * In-memory read-only enrichment of TalentPoolCandidateDetail (0 disk writes to profile).
   */
  async enrichTalentPoolDetail(detail: TalentPoolCandidateDetail): Promise<TalentPoolCandidateDetail> {
    const snap = await this.getCandidateScreeningSnapshot(detail.profile.platform, detail.profile.uid, [
      detail.profile.candidateRef,
      detail.profile.candidateId,
      detail.profile.resumeId,
      ...(detail.profile.aliases ?? [])
    ])
    if (!snap) return detail
    return {
      ...detail,
      zhiyuScreening: snap,
      profile: {
        ...detail.profile,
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
    const poolRes = await this.talentPoolStore
      .listTalentPool({ foregroundOnly: false })
      .catch(() => ({ items: [] as TalentPoolIndexEntry[] }))

    const filterNormJob = normalizeJobTitleForMatch(filters.jobTitle)
    const filterAccount = filters.accountId?.trim() || null

    interface JobBucket {
      jobTitle: string
      normJobTitle: string
      seenKeys: Set<string>
      interviewCount: number
      rejectCount: number
      holdCount: number
      pendingCount: number
      rejectNotes: string[]
      rejectFeedbackSamples: ZhiyuRejectFeedbackSample[]
    }

    const buckets = new Map<string, JobBucket>()

    for (const item of poolRes.items) {
      if (filters.platform && item.platform !== filters.platform) continue
      if (filterAccount && (item.accountId ?? 'default') !== filterAccount) continue

      const ps = item.latestPushState
      const cacheKey = `${item.platform}:${item.uid}`
      const accountScope = normalizeAccountScopeId(item.accountId)
      const dedupeKey = `${item.platform}:${accountScope}:${item.uid}`
      const snap =
        cache.byCandidateKey[cacheKey] ??
        cache.byCandidateKey[`${item.platform}:${stripPlatformPrefix(item.uid, item.platform)}`] ??
        null
      const isPushed = ps?.status === 'succeeded' || Boolean(snap)
      if (!isPushed) continue

      const rawJobTitle = item.latestJobTitle?.trim() || ''
      const jobTitle = rawJobTitle || '未分类岗位'
      const normJobTitle = normalizeJobTitleForMatch(jobTitle)
      if (filterNormJob && normJobTitle !== filterNormJob) continue

      let bucket = buckets.get(normJobTitle)
      if (!bucket) {
        bucket = {
          jobTitle,
          normJobTitle,
          seenKeys: new Set<string>(),
          interviewCount: 0,
          rejectCount: 0,
          holdCount: 0,
          pendingCount: 0,
          rejectNotes: [],
          rejectFeedbackSamples: []
        }
        buckets.set(normJobTitle, bucket)
      }
      if (bucket.seenKeys.has(dedupeKey)) continue
      bucket.seenKeys.add(dedupeKey)

      const status: ZhiyuScreeningStatus = snap?.aggregatedStatus ?? 'pending'
      if (status === 'interview') bucket.interviewCount += 1
      else if (status === 'reject') bucket.rejectCount += 1
      else if (status === 'hold') bucket.holdCount += 1
      else bucket.pendingCount += 1

      if (status === 'reject' && snap) {
        const rejectReviewers = snap.reviewers.filter((r) => r.status === 'reject')
        const primaryRej =
          rejectReviewers.find((r) => r.note) ?? rejectReviewers[0] ?? snap.reviewers[0]
        const noteText = primaryRej?.note ?? snap.primaryNote ?? ''
        if (noteText) {
          bucket.rejectNotes.push(noteText)
        }
        bucket.rejectFeedbackSamples.push({
          uid: item.uid,
          platform: item.platform,
          accountId: accountScope,
          jobKey: item.latestJobKey ?? null,
          ...(rawJobTitle ? { jobTitle: rawJobTitle } : {}),
          name: item.name,
          currentTitle: item.currentTitle ?? undefined,
          company: item.company ?? undefined,
          experienceYears: item.experienceYears ?? undefined,
          aiDecision: item.latestAiDecision ?? item.latestDecision ?? 'recommend',
          reviewerName: primaryRej?.reviewerName ?? snap.primaryReviewerName ?? '业务面试官',
          note: noteText || '知遇业务筛选标记不合适',
          batchId: snap.batchId,
          updatedAt: primaryRej?.updatedAt ?? snap.latestUpdatedAt,
          summarySnippet: item.latestSummary ? item.latestSummary.slice(0, 240) : undefined
        })
      }
    }

    return [...buckets.values()]
      .map((b): JobZhiyuConversionSummary => {
        const pushedCount = b.seenKeys.size
        return {
          jobTitle: b.jobTitle,
          normJobTitle: b.normJobTitle,
          pushedCount,
          interviewCount: b.interviewCount,
          rejectCount: b.rejectCount,
          holdCount: b.holdCount,
          pendingCount: b.pendingCount,
          interviewRate:
            pushedCount > 0 ? Math.round((b.interviewCount / pushedCount) * 100) : null,
          topRejectReasons: extractTopBusinessRejectReasons(b.rejectNotes, 3),
          rejectFeedbackSamples: b.rejectFeedbackSamples
            .sort((a, bSample) => {
              const aHasNote = a.note !== '知遇业务筛选标记不合适' ? 1 : 0
              const bHasNote = bSample.note !== '知遇业务筛选标记不合适' ? 1 : 0
              if (bHasNote !== aHasNote) return bHasNote - aHasNote
              return parseIsoMs(bSample.updatedAt) - parseIsoMs(a.updatedAt)
            })
            .slice(0, 20)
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

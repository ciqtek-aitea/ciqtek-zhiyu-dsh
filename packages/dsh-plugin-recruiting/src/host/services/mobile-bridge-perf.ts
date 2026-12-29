import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'
import { toCandidateAccountKey } from '../../shared/account-display.js'
import {
  classifyHumanJudgment,
  isVisibleInCalibrationWorkbench,
  type HumanFilterValue
} from '../../shared/calibration-semantics.js'
import type {
  CaptureBatchListResponse,
  CaptureBatchView,
  ConfiguredAccountsByPlatform,
  PlatformId,
  RecommendedJobOption,
  ReviewCandidate,
  SourcingChannel,
  ZhiyuScreeningStatus
} from '../../shared/types.js'
import type { HttpResponseLike } from '../http-api.js'

const gzipAsync = promisify(gzip)

export const MOBILE_BRIDGE_GZIP_THRESHOLD_BYTES = 1024
const MOBILE_BRIDGE_GZIP_LEVEL = 6
const DEFAULT_CACHE_MAX_ENTRIES = 48
const DEFAULT_CACHE_SAFETY_TTL_MS = 15_000

export interface CachedHttpPayload {
  readonly status: number
  readonly headers: Record<string, string>
  readonly rawBody: Buffer
  readonly gzipBody: Buffer | null
}

export interface MobileBatchesPagination {
  readonly limit: number | null
  readonly offset: number
  readonly totalBatches: number
  readonly returnedBatches: number
  readonly hasMore: boolean
}

export interface MobileProjectedBatchesData {
  readonly batches: CaptureBatchView[]
  readonly totalUniqueCandidates: number
  readonly totalBatchEntries: number
  readonly unreviewedCount: number
  readonly totalUnreviewedCount: number
  readonly humanCounts: { suitable: number; unsuitable: number; unreviewed: number }
  readonly jobs: string[]
  readonly observedAccountIdsByPlatform: Record<string, string[]>
  readonly accountSlotCounts: Record<string, number>
  readonly pagination: MobileBatchesPagination
  readonly configuredAccounts: ConfiguredAccountsByPlatform
  readonly recommendedJobOptions: RecommendedJobOption[]
  readonly zhiyuLastSyncAt?: string | null
  readonly zhiyuDegradedError?: CaptureBatchListResponse['zhiyuDegradedError']
}

/**
 * Checks whether the client accepts gzip encoding (honoring `gzip;q=0` opt-outs).
 */
export function acceptsGzip(req: IncomingMessage): boolean {
  const raw = req.headers['accept-encoding']
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '')
  if (!header) return false
  for (const part of header.split(',')) {
    const segments = part.trim().toLowerCase().split(';')
    const encoding = segments[0]?.trim()
    if (encoding !== 'gzip' && encoding !== 'x-gzip') continue
    let q = 1
    for (let i = 1; i < segments.length; i += 1) {
      const seg = segments[i]?.trim() ?? ''
      if (seg.startsWith('q=')) {
        const parsed = Number(seg.slice(2))
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    if (q > 0) return true
  }
  return false
}

/**
 * Encodes an HttpResponseLike into cached raw UTF-8 + optional async gzip Buffers.
 */
export async function encodeHttpResponsePayload(
  response: HttpResponseLike,
  options?: { precompressGzip?: boolean }
): Promise<CachedHttpPayload> {
  const rawBody = Buffer.from(JSON.stringify(response.body), 'utf8')
  const shouldCompress =
    options?.precompressGzip !== false && rawBody.byteLength > MOBILE_BRIDGE_GZIP_THRESHOLD_BYTES
  const gzipBody = shouldCompress
    ? await gzipAsync(rawBody, { level: MOBILE_BRIDGE_GZIP_LEVEL })
    : null
  return {
    status: response.status,
    headers: { ...response.headers },
    rawBody,
    gzipBody
  }
}

function isCachedHttpPayload(
  value: HttpResponseLike | CachedHttpPayload
): value is CachedHttpPayload {
  return 'rawBody' in value && Buffer.isBuffer(value.rawBody)
}

/**
 * Writes an HttpResponseLike or pre-encoded CachedHttpPayload with transparent gzip support
 * whenever the caller sends `Accept-Encoding: gzip` and body exceeds 1024 bytes.
 */
export async function writeCompressedHttpResponse(
  req: IncomingMessage,
  res: ServerResponse,
  responseOrPayload: HttpResponseLike | CachedHttpPayload
): Promise<void> {
  if (res.headersSent) return
  const wantGzip = acceptsGzip(req)
  let payload: CachedHttpPayload
  if (isCachedHttpPayload(responseOrPayload)) {
    payload = responseOrPayload
    if (
      wantGzip &&
      !payload.gzipBody &&
      payload.rawBody.byteLength > MOBILE_BRIDGE_GZIP_THRESHOLD_BYTES
    ) {
      const gz = await gzipAsync(payload.rawBody, { level: MOBILE_BRIDGE_GZIP_LEVEL })
      payload = { ...payload, gzipBody: gz }
    }
  } else {
    payload = await encodeHttpResponsePayload(responseOrPayload, { precompressGzip: wantGzip })
  }

  if (res.headersSent) return
  const headers: Record<string, string> = { ...payload.headers }
  if (wantGzip && payload.gzipBody) {
    headers['content-encoding'] = 'gzip'
    headers['vary'] = mergeVaryHeader(headers['vary'], 'Accept-Encoding')
    headers['content-length'] = String(payload.gzipBody.byteLength)
    res.writeHead(payload.status, headers)
    res.end(payload.gzipBody)
    return
  }

  if (payload.rawBody.byteLength > MOBILE_BRIDGE_GZIP_THRESHOLD_BYTES) {
    headers['vary'] = mergeVaryHeader(headers['vary'], 'Accept-Encoding')
  }
  headers['content-length'] = String(payload.rawBody.byteLength)
  res.writeHead(payload.status, headers)
  res.end(payload.rawBody)
}

function mergeVaryHeader(existing: string | undefined, token: string): string {
  if (!existing || !existing.trim()) return token
  const parts = existing.split(',').map((s) => s.trim())
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) return existing
  return `${existing}, ${token}`
}

/**
 * Computes a cheap stat-based fingerprint for a list of files/directories in parallel (< 0.5 ms).
 */
export async function computePathsStatFingerprint(paths: readonly string[]): Promise<string> {
  const parts = await Promise.all(
    paths.map(async (p) => {
      try {
        const st = await fs.stat(p, { bigint: true })
        return `${st.mtimeNs}:${st.ctimeNs}:${st.size}:${st.ino}`
      } catch {
        return 'missing'
      }
    })
  )
  return parts.join('|')
}

interface CacheEntry {
  readonly fingerprint: string
  readonly createdAtMs: number
  readonly payload: CachedHttpPayload
}

/**
 * Bounded response snapshot cache for read-only mobile bridge list routes.
 * Invalidates instantaneously on any fingerprint change (mutation epoch or file mtime/size/ino)
 * and enforces a short safety TTL for out-of-band filesystem signals.
 */
export class MobileBridgeResponseCache {
  private readonly maxEntries: number
  private readonly safetyTtlMs: number
  private readonly entries = new Map<string, CacheEntry>()

  constructor(options?: { maxEntries?: number; safetyTtlMs?: number }) {
    this.maxEntries = Math.max(8, options?.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES)
    this.safetyTtlMs = Math.max(1_000, options?.safetyTtlMs ?? DEFAULT_CACHE_SAFETY_TTL_MS)
  }

  get(cacheKey: string, fingerprint: string, nowMs = Date.now()): CachedHttpPayload | null {
    const entry = this.entries.get(cacheKey)
    if (!entry) return null
    if (entry.fingerprint !== fingerprint || nowMs - entry.createdAtMs > this.safetyTtlMs) {
      this.entries.delete(cacheKey)
      return null
    }
    return entry.payload
  }

  set(cacheKey: string, fingerprint: string, payload: CachedHttpPayload, nowMs = Date.now()): void {
    if (this.entries.has(cacheKey)) {
      this.entries.delete(cacheKey)
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey !== undefined) this.entries.delete(oldestKey)
    }
    this.entries.set(cacheKey, { fingerprint, createdAtMs: nowMs, payload })
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

/**
 * Lossless Screen-1 card projection for mobile `/recruiting-mobile/batches`:
 * Strips heavy detail-only fields (evidence text, draftReason, gaps, handoffProfile,
 * onlineResumeExport, communicationConfirmations, redundant originalResumeSha256/ArchivedAt)
 * while preserving 100% compatibility with legacy mobile clients (including `isUnrated` check
 * `(score == null || score <= 0) && evidence.isEmpty` and `crossPlatformDuplicates`).
 */
export function slimMobileBatchCandidate(candidate: ReviewCandidate): ReviewCandidate {
  const hasScore = typeof candidate.score === 'number' && Number.isFinite(candidate.score) && candidate.score > 0
  const needsUnratedSentinel = !hasScore && Array.isArray(candidate.evidence) && candidate.evidence.length > 0
  const slimAttachment: ReviewCandidate['attachment'] = {
    kind: candidate.attachment.kind,
    verified: candidate.attachment.verified,
    localPath: null,
    sha256: candidate.attachment.sha256 ?? null,
    filename: candidate.attachment.filename ?? null,
    ...(candidate.attachment.sizeLabel ? { sizeLabel: candidate.attachment.sizeLabel } : {}),
    ...(candidate.attachment.reason ? { reason: candidate.attachment.reason } : {})
  }

  const slim: ReviewCandidate = {
    uid: candidate.uid,
    ...(candidate.platform ? { platform: candidate.platform } : {}),
    ...(candidate.accountId !== undefined ? { accountId: candidate.accountId } : {}),
    ...(candidate.accountLabel !== undefined ? { accountLabel: candidate.accountLabel } : {}),
    ...(candidate.accountName !== undefined ? { accountName: candidate.accountName } : {}),
    ...(candidate.accountDisplayName !== undefined
      ? { accountDisplayName: candidate.accountDisplayName }
      : {}),
    name: candidate.name,
    ...(candidate.currentTitle ? { currentTitle: candidate.currentTitle } : {}),
    ...(candidate.company ? { company: candidate.company } : {}),
    ...(candidate.salary ? { salary: candidate.salary } : {}),
    ...(candidate.experienceYears ? { experienceYears: candidate.experienceYears } : {}),
    ...(candidate.education ? { education: candidate.education } : {}),
    ...(candidate.city ? { city: candidate.city } : {}),
    ...(candidate.jobKey !== undefined ? { jobKey: candidate.jobKey } : {}),
    ...(candidate.jobTitle !== undefined ? { jobTitle: candidate.jobTitle } : {}),
    ...(candidate.jobTitleSource !== undefined ? { jobTitleSource: candidate.jobTitleSource } : {}),
    ...(candidate.roundId !== undefined ? { roundId: candidate.roundId } : {}),
    ...(candidate.batchId !== undefined ? { batchId: candidate.batchId } : {}),
    ...(candidate.batchNumber !== undefined ? { batchNumber: candidate.batchNumber } : {}),
    ...(candidate.capturedAt ? { capturedAt: candidate.capturedAt } : {}),
    decision: candidate.decision,
    score: candidate.score,
    summary: candidate.summary,
    evidence: needsUnratedSentinel ? [{ claim: '已评估', sourceQuote: '' }] : [],
    gaps: [],
    draftReason: '',
    ...(candidate.aiDecision !== undefined ? { aiDecision: candidate.aiDecision } : {}),
    ...(candidate.humanVerdict !== undefined ? { humanVerdict: candidate.humanVerdict } : {}),
    ...(candidate.humanJudgment !== undefined ? { humanJudgment: candidate.humanJudgment } : {}),
    ...(candidate.calibrationNote ? { calibrationNote: candidate.calibrationNote } : {}),
    ...(candidate.sourcingChannel !== undefined ? { sourcingChannel: candidate.sourcingChannel } : {}),
    ...(candidate.greeted ? { greeted: candidate.greeted } : {}),
    ...(candidate.greetedAt ? { greetedAt: candidate.greetedAt } : {}),
    ...(candidate.sourceEvidence ? { sourceEvidence: candidate.sourceEvidence } : {}),
    ...(candidate.hasArchivedOriginalResume
      ? { hasArchivedOriginalResume: candidate.hasArchivedOriginalResume }
      : {}),
    ...(candidate.evaluationCount !== undefined
      ? { evaluationCount: candidate.evaluationCount }
      : {}),
    attachment: slimAttachment,
    pushState: candidate.pushState,
    ...(candidate.zhiyuScreening ? { zhiyuScreening: candidate.zhiyuScreening } : {}),
    ...(candidate.crossPlatformDuplicates?.length
      ? { crossPlatformDuplicates: candidate.crossPlatformDuplicates }
      : {})
  }
  return slim
}

function normalizeHumanFilterAlias(raw: string | undefined): Exclude<HumanFilterValue, 'all'> | null {
  const val = (raw ?? '').trim().toLowerCase()
  if (val === 'suitable' || val === 'agreed') return 'suitable'
  if (val === 'unsuitable' || val === 'rejected' || val === 'mismatch') return 'unsuitable'
  if (val === 'unreviewed' || val === 'pending') return 'unreviewed'
  return null
}

/**
 * Full-history filter, global aggregation, Screen-1 slimming, and real server-side pagination
 * for `GET /recruiting-mobile/batches`.
 *
 * - Searches/filters over ALL batches (including full `evidence`/`draftReason`/`gaps`) BEFORE slimming and slicing.
 * - Always computes full-corpus `unreviewedCount`/`totalUnreviewedCount`, `humanCounts`, `jobs`,
 *   `observedAccountIdsByPlatform`, and `accountSlotCounts` so paginated Screen-1 badges and rails stay 100% exact.
 * - When `limit` is omitted (legacy mobile app), returns all matching batches with slimmed cards + gzip compatibility.
 */
export function projectMobileBatchesResponse(
  list: CaptureBatchListResponse,
  query: Record<string, string | undefined>,
  extra: {
    configuredAccounts: ConfiguredAccountsByPlatform
    recommendedJobOptions: RecommendedJobOption[]
  }
): MobileProjectedBatchesData {
  // 1. Global full-corpus aggregates across all foreground-visible batches
  const jobCounts = new Map<string, number>()
  const unreviewedKeys = new Set<string>()
  const humanJudgmentByKey = new Map<string, 'suitable' | 'unsuitable' | 'unreviewed'>()
  const observedSets = new Map<string, Set<string>>()

  const trackObserved = (platRaw: string | undefined, accRaw: string | null | undefined) => {
    const plat = (platRaw ?? '').trim().toLowerCase()
    if (!plat) return
    const acc = (accRaw ?? '').trim() || DEFAULT_ACCOUNT_SLOT_ID
    let set = observedSets.get(plat)
    if (!set) {
      set = new Set<string>()
      observedSets.set(plat, set)
    }
    set.add(acc)
  }

  for (const batch of list.batches) {
    trackObserved(batch.platform, batch.accountId)
    const batchJob = batch.jobTitle?.trim()
    if (batchJob && batch.candidates.length === 0 && batch.status === 'running') {
      jobCounts.set(batchJob, jobCounts.get(batchJob) ?? 0)
    }
    for (const c of batch.candidates) {
      if (!isVisibleInCalibrationWorkbench(c)) continue
      const plat = c.platform ?? batch.platform
      const accId = c.accountId ?? batch.accountId
      trackObserved(plat, accId)
      const jt =
        c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed'
          ? ''
          : (c.jobTitle ?? '').trim()
      if (jt) {
        jobCounts.set(jt, (jobCounts.get(jt) ?? 0) + 1)
      }
      const key = toCandidateAccountKey(plat, c.uid, accId)
      const judgment = classifyHumanJudgment(c)
      if (!humanJudgmentByKey.has(key)) {
        humanJudgmentByKey.set(key, judgment)
      }
      if (judgment === 'unreviewed') {
        unreviewedKeys.add(key)
      }
    }
  }

  const humanCounts = { suitable: 0, unsuitable: 0, unreviewed: 0 }
  for (const j of humanJudgmentByKey.values()) {
    humanCounts[j] += 1
  }
  const jobs = [...jobCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([title]) => title)
  const unreviewedCount = unreviewedKeys.size

  const observedAccountIdsByPlatform: Record<string, string[]> = {}
  for (const [plat, set] of observedSets.entries()) {
    observedAccountIdsByPlatform[plat] = [...set].sort((a, b) => {
      if (a === DEFAULT_ACCOUNT_SLOT_ID) return -1
      if (b === DEFAULT_ACCOUNT_SLOT_ID) return 1
      return a.localeCompare(b)
    })
  }

  // 2. Parse query filters (supports both legacy and Item #856 aliases)
  const platformParam = (query.platform ?? '').trim().toLowerCase()
  let platformFilter: PlatformId | null =
    platformParam === 'liepin' ||
    platformParam === 'boss' ||
    platformParam === 'zhilian' ||
    platformParam === '51job'
      ? platformParam
      : null

  const accountIdRaw = (query.accountId ?? '').trim()
  let accountIdFilter: string | null = null
  if (accountIdRaw && accountIdRaw.toLowerCase() !== 'all') {
    const colonIdx = accountIdRaw.indexOf(':')
    if (colonIdx > 0) {
      const scopePlat = accountIdRaw.slice(0, colonIdx).trim().toLowerCase()
      const scopeAcc = accountIdRaw.slice(colonIdx + 1).trim()
      if (
        !platformFilter &&
        (scopePlat === 'liepin' ||
          scopePlat === 'boss' ||
          scopePlat === 'zhilian' ||
          scopePlat === '51job')
      ) {
        platformFilter = scopePlat
      }
      accountIdFilter = scopeAcc || DEFAULT_ACCOUNT_SLOT_ID
    } else {
      accountIdFilter = accountIdRaw
    }
  }

  const jobTitleRaw = (query.jobTitle ?? '').trim()
  const jobTitleFilter = jobTitleRaw && jobTitleRaw.toLowerCase() !== 'all' ? jobTitleRaw : null

  const sourceRaw = (query.sourceChannel ?? query.sourcingChannel ?? '').trim().toLowerCase()
  const sourceFilter: SourcingChannel | null =
    sourceRaw === 'recommend' || sourceRaw === 'search' || sourceRaw === 'im' ? sourceRaw : null

  const hasOriginalRaw = (query.hasOriginal ?? '').trim().toLowerCase()
  const hasOriginalFilter: boolean | null =
    hasOriginalRaw === '1' || hasOriginalRaw === 'true'
      ? true
      : hasOriginalRaw === '0' || hasOriginalRaw === 'false'
        ? false
        : null

  const unreviewedOnlyRaw = (query.unreviewedOnly ?? '').trim().toLowerCase()
  const humanFilter: Exclude<HumanFilterValue, 'all'> | null =
    unreviewedOnlyRaw === '1' || unreviewedOnlyRaw === 'true'
      ? 'unreviewed'
      : normalizeHumanFilterAlias(query.humanFilter ?? query.verdict)

  const calibrationRaw = (query.calibration ?? '').trim().toLowerCase()
  const calibrationFilter =
    calibrationRaw && calibrationRaw !== 'all' ? calibrationRaw : null

  const zhiyuStatusRaw = (query.zhiyuStatus ?? '').trim().toLowerCase()
  const zhiyuStatusFilter: ZhiyuScreeningStatus | null =
    zhiyuStatusRaw === 'interview' ||
    zhiyuStatusRaw === 'reject' ||
    zhiyuStatusRaw === 'hold' ||
    zhiyuStatusRaw === 'pending'
      ? zhiyuStatusRaw
      : null

  const searchQ = (query.q ?? query.search ?? '').trim().toLowerCase()

  const limitNum = query.limit ? Number(query.limit) : NaN
  const limitFilter =
    Number.isFinite(limitNum) && limitNum > 0 ? Math.min(200, Math.trunc(limitNum)) : null

  const offsetNum = query.offset ? Number(query.offset) : NaN
  const offsetFilter =
    Number.isFinite(offsetNum) && offsetNum > 0 ? Math.trunc(offsetNum) : 0

  const hasNarrowingFilter = Boolean(
    accountIdFilter ||
      jobTitleFilter ||
      sourceFilter ||
      hasOriginalFilter !== null ||
      humanFilter ||
      calibrationFilter ||
      zhiyuStatusFilter ||
      searchQ
  )

  const matchesNonAccountFilters = (
    batch: CaptureBatchView,
    c: ReviewCandidate,
    judgment: 'suitable' | 'unsuitable' | 'unreviewed'
  ): boolean => {
    const candPlatform = c.platform ?? batch.platform
    if (platformFilter && candPlatform !== platformFilter) return false

    if (jobTitleFilter) {
      const candJob =
        c.jobTitleSource === 'batch_inferred' || c.jobTitleSource === 'unattributed'
          ? ''
          : (c.jobTitle ?? '').trim()
      if (candJob !== jobTitleFilter) return false
    }

    if (sourceFilter && c.sourcingChannel !== sourceFilter) return false

    if (hasOriginalFilter !== null) {
      const hasVerifiedOriginal =
        c.attachment.kind === 'original_attachment' && c.attachment.verified === true
      if (hasVerifiedOriginal !== hasOriginalFilter) return false
    }

    if (humanFilter && judgment !== humanFilter) return false

    if (calibrationFilter) {
      const verdict = c.humanVerdict ?? 'unreviewed'
      if (calibrationFilter === 'unreviewed' || calibrationFilter === 'pending') {
        if (judgment !== 'unreviewed') return false
      } else if (calibrationFilter === 'reviewed') {
        if (judgment === 'unreviewed') return false
      } else if (calibrationFilter === 'suitable' || calibrationFilter === 'agreed') {
        if (judgment !== 'suitable') return false
      } else if (
        calibrationFilter === 'unsuitable' ||
        calibrationFilter === 'rejected' ||
        calibrationFilter === 'mismatch'
      ) {
        if (judgment !== 'unsuitable') return false
      } else if (verdict !== calibrationFilter) {
        return false
      }
    }

    if (zhiyuStatusFilter) {
      const effectiveZhiyuStatus: ZhiyuScreeningStatus | null =
        c.zhiyuScreening?.aggregatedStatus ??
        (c.pushState?.status === 'succeeded' ? 'pending' : null)
      if (effectiveZhiyuStatus !== zhiyuStatusFilter) return false
    }

    if (searchQ) {
      const haystack = [
        c.name,
        c.jobTitle,
        batch.jobTitle,
        c.currentTitle,
        c.company,
        c.education,
        c.city,
        c.summary,
        c.draftReason,
        c.calibrationNote,
        c.accountLabel,
        c.accountName,
        c.accountDisplayName,
        ...c.evidence.map((e) => `${e.claim} ${e.sourceQuote}`),
        ...c.gaps
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(searchQ)) return false
    }

    return true
  }

  // 3. Filter full corpus and compute per-account counts (ignoring accountIdFilter)
  const allMatchedBatches: CaptureBatchView[] = []
  const uniqueFilteredKeys = new Set<string>()
  const slotCandidateKeys = new Map<string, Set<string>>()
  let totalBatchEntries = 0

  for (const batch of list.batches) {
    if (platformFilter && batch.platform !== platformFilter) {
      continue
    }

    const matchedCandidates: ReviewCandidate[] = []
    for (const c of batch.candidates) {
      if (!isVisibleInCalibrationWorkbench(c)) continue
      const candPlatform = c.platform ?? batch.platform
      const candAccountId =
        (c.accountId ?? batch.accountId ?? DEFAULT_ACCOUNT_SLOT_ID).trim() ||
        DEFAULT_ACCOUNT_SLOT_ID
      const judgment = classifyHumanJudgment(c)
      if (!matchesNonAccountFilters(batch, c, judgment)) continue

      const slotKey = `${candPlatform}:${candAccountId}`
      let slotSet = slotCandidateKeys.get(slotKey)
      if (!slotSet) {
        slotSet = new Set<string>()
        slotCandidateKeys.set(slotKey, slotSet)
      }
      const candKey = toCandidateAccountKey(candPlatform, c.uid, candAccountId)
      slotSet.add(candKey)

      if (accountIdFilter && candAccountId !== accountIdFilter) {
        continue
      }

      const slimmed = slimMobileBatchCandidate({ ...c, humanJudgment: judgment })
      matchedCandidates.push(slimmed)
      uniqueFilteredKeys.add(candKey)
    }

    if (matchedCandidates.length === 0) {
      if (hasNarrowingFilter || batch.status !== 'running') {
        continue
      }
    }

    totalBatchEntries += matchedCandidates.length
    allMatchedBatches.push({
      ...batch,
      candidateCount: matchedCandidates.length,
      candidates: matchedCandidates
    })
  }

  const accountSlotCounts: Record<string, number> = {}
  for (const [slotKey, set] of slotCandidateKeys.entries()) {
    accountSlotCounts[slotKey] = set.size
  }

  // 4. Slice page window cleanly
  const totalBatches = allMatchedBatches.length
  const pagedBatches =
    limitFilter !== null
      ? allMatchedBatches.slice(offsetFilter, offsetFilter + limitFilter)
      : offsetFilter > 0
        ? allMatchedBatches.slice(offsetFilter)
        : allMatchedBatches

  const pagination: MobileBatchesPagination = {
    limit: limitFilter,
    offset: offsetFilter,
    totalBatches,
    returnedBatches: pagedBatches.length,
    hasMore: offsetFilter + pagedBatches.length < totalBatches
  }

  return {
    batches: pagedBatches,
    totalUniqueCandidates: uniqueFilteredKeys.size,
    totalBatchEntries,
    unreviewedCount,
    totalUnreviewedCount: unreviewedCount,
    humanCounts,
    jobs,
    observedAccountIdsByPlatform,
    accountSlotCounts,
    pagination,
    configuredAccounts: extra.configuredAccounts,
    recommendedJobOptions: extra.recommendedJobOptions,
    ...(list.zhiyuLastSyncAt !== undefined ? { zhiyuLastSyncAt: list.zhiyuLastSyncAt } : {}),
    ...(list.zhiyuDegradedError !== undefined
      ? { zhiyuDegradedError: list.zhiyuDegradedError }
      : {})
  }
}

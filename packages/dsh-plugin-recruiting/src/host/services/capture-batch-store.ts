import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { makeChannelSlotKey } from '../../shared/channels.js'
import {
  classifyHumanJudgment,
  isVisibleInCalibrationWorkbench
} from '../../shared/calibration-semantics.js'
import {
  mergeCandidateHandoffProfile,
  mergeCommunicationConfirmations
} from '../../shared/communication-confirmations.js'
import {
  evaluateCrossPlatformPair,
  normalizeCandidateNameForDedup
} from '../../shared/dedup-semantics.js'
import {
  extractGenuineTransactionPushTimestamp,
  isPushStateCompatibleWithJob,
  mergeSameRankPushStates
} from '../../shared/push-timestamp.js'
import {
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey
} from '../../shared/calibration-scope.js'
import {
  inferSourcingChannelFromIdentifier,
  normalizeSourcingChannel
} from '../../shared/schemas.js'
import type {
  CalibrationNoteSource,
  CandidateAttachment,
  CandidateDecision,
  CandidateHandoffProfile,
  CandidatePushState,
  CandidatePushStatus,
  CaptureBatchActivityStage,
  CaptureBatchChangeEvent,
  CaptureBatchListResponse,
  CaptureBatchMember,
  CaptureBatchRecord,
  CaptureBatchView,
  ChannelSlotKey,
  CommunicationConfirmation,
  CrossPlatformDuplicateMatch,
  HumanCalibrationVerdict,
  PlatformId,
  PushTransaction,
  ReviewCandidate,
  ReviewCandidateOnlineResumeExport,
  ReviewRoundFile,
  SourcingChannel,
  TalentPoolIndexEntry
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import { toPoolEntryKey, type TalentPoolStore } from './talent-pool-store.js'

const SLIDING_WINDOW_MS = 15 * 60 * 1000
const DEFAULT_LIVE_BATCH_IDLE_TTL_MS = 3 * 60 * 1000

export interface CaptureBatchExecutionContext {
  sessionId?: string | null
  turnId?: string | null
  platform?: PlatformId | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface CaptureBatchStoreOptions {
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  windowMs?: number
  liveBatchIdleTtlMs?: number
}

export interface ActiveTurnContext {
  sessionId: string
  turnId: string
  startedAt: string
}

export interface RecordResumeCaptureInput {
  platform: PlatformId
  uid: string
  capturedAt?: string | null
  roundId?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  sourcingChannel?: SourcingChannel | null
  preserveExistingSourcingChannel?: boolean
  greeted?: boolean
  greetedAt?: string | null
  hasArchivedOriginalResume?: boolean
  attachmentVerified?: boolean
  /** When true, ensures newly arrived attachments surface in a fresh top-of-list IM batch instead of coalescing into an older non-IM/review batch. */
  surfaceInFreshImBatch?: boolean
  sessionId?: string | null
  turnId?: string | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface RecordReviewBatchInput {
  platform: PlatformId
  roundId: string
  jobKey: string | null
  jobTitle: string | null
  candidates: readonly ReviewCandidate[]
  capturedAt?: string | null
  sessionId?: string | null
  turnId?: string | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface UpdateBatchMemberReviewInput {
  roundId?: string | null
  platform?: PlatformId
  accountId?: string | null
  uid: string
  aliasUids?: readonly string[]
  batchId?: string | null
  decision?: CandidateDecision
  draftReason?: string
  aiDecision?: CandidateDecision
  humanVerdict?: HumanCalibrationVerdict
  calibrationNote?: string
  calibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
}

export interface BeginSourcingActivityInput {
  platform: PlatformId
  stage: CaptureBatchActivityStage
  label: string
  jobKey?: string | null
  jobTitle?: string | null
  roundId?: string | null
  sourcingChannel?: SourcingChannel | null
  sessionId?: string | null
  turnId?: string | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface SourcingActivityHandle {
  batchId: string
  finishIfEphemeral: () => void
}

export type CaptureBatchChangeListener = (event: CaptureBatchChangeEvent) => void

interface LiveBatchState {
  liveKey: string
  batchId: string
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  sessionId: string
  turnId: string
  ephemeral: boolean
  jobKey: string | null
  jobTitle: string | null
  roundId: string | null
  activityStage: CaptureBatchActivityStage
  activityLabel: string
  createdAt: string
  updatedAt: string
}

interface CaptureBatchIndexFile {
  schemaVersion: 1
  updatedAt: string | null
  batches: CaptureBatchRecord[]
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, 0o700).catch(() => undefined)
  }
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await ensureDir0700(dir)
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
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
    await fs.chmod(filePath, 0o600)
  }
}

async function readJsonFileIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw err
  }
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

function formatSizeLabel(sizeBytes: number | null | undefined): string | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
}

function pushStatusRank(status: CandidatePushStatus): number {
  switch (status) {
    case 'succeeded':
      return 5
    case 'unknown':
      return 4
    case 'pushing':
      return 3
    case 'failed':
      return 2
    case 'not_pushed':
      return 1
  }
}

function mergeCanonicalPushState(
  current: CandidatePushState | undefined,
  incoming: CandidatePushState | null | undefined
): CandidatePushState {
  if (!incoming) {
    return current ?? { status: 'not_pushed', requestId: null, batchId: null }
  }
  if (!current) {
    return { ...incoming }
  }
  const curRank = pushStatusRank(current.status)
  const incRank = pushStatusRank(incoming.status)
  if (incRank > curRank) {
    return { ...incoming }
  }
  if (incRank < curRank) {
    return current
  }
  return mergeSameRankPushStates(current, incoming)
}

function buildCanonicalOnlineResumeExportFromPool(
  entry: TalentPoolIndexEntry
): ReviewCandidateOnlineResumeExport | null {
  if (!entry.hasOnlineResumeExport || !entry.onlineResumeExportFormat) return null
  return {
    kind: 'platform_online_export',
    format: entry.onlineResumeExportFormat,
    verified: true,
    sha256: entry.onlineResumeExportSha256 ?? null,
    filename: entry.onlineResumeExportFilename ?? null,
    sizeBytes: entry.onlineResumeExportSizeBytes ?? null,
    source: entry.onlineResumeExportSource ?? null,
    archivedAt: entry.onlineResumeExportArchivedAt ?? null
  }
}

function mergeCanonicalOnlineResumeExport(
  current: ReviewCandidateOnlineResumeExport | null | undefined,
  incoming: ReviewCandidateOnlineResumeExport | null | undefined
): ReviewCandidateOnlineResumeExport | null {
  if (!incoming || !incoming.verified) return current ?? null
  if (!current || !current.verified) return { ...incoming }
  const curAt = parseTimestampMs(current.archivedAt)
  const incAt = parseTimestampMs(incoming.archivedAt)
  return incAt > curAt ? { ...incoming } : { ...current }
}

function buildCanonicalAttachmentFromPool(entry: TalentPoolIndexEntry): CandidateAttachment {
  return {
    kind: entry.attachmentVerified ? 'original_attachment' : 'none',
    verified: entry.attachmentVerified,
    localPath: entry.attachmentLocalPath ?? null,
    sha256: entry.attachmentSha256 ?? null,
    filename: entry.attachmentFilename ?? null,
    sizeLabel: formatSizeLabel(entry.attachmentSizeBytes),
    reason: entry.attachmentReason ?? null,
    ...(entry.attachmentArchivedAt ? { archivedAt: entry.attachmentArchivedAt } : {})
  }
}

function mergeCanonicalAttachment(
  current: CandidateAttachment | undefined,
  incoming: CandidateAttachment | null | undefined
): CandidateAttachment {
  if (!incoming) {
    return (
      current ?? {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    )
  }
  if (!current) return { ...incoming }
  const curVerified = current.kind === 'original_attachment' && current.verified
  const incVerified = incoming.kind === 'original_attachment' && incoming.verified
  if (incVerified && !curVerified) return { ...incoming }
  if (curVerified && !incVerified) return current
  if (curVerified && incVerified) {
    return {
      ...current,
      localPath: current.localPath ?? incoming.localPath,
      sha256: current.sha256 ?? incoming.sha256,
      filename: current.filename ?? incoming.filename,
      sizeLabel: current.sizeLabel ?? incoming.sizeLabel,
      sourceUrl: current.sourceUrl ?? incoming.sourceUrl,
      reason: current.reason ?? incoming.reason,
      ...(current.archivedAt ?? incoming.archivedAt
        ? { archivedAt: current.archivedAt ?? incoming.archivedAt ?? null }
        : {})
    }
  }
  return {
    ...current,
    reason: current.reason ?? incoming.reason
  }
}

function buildDeterministicLegacyBatchId(
  platform: PlatformId,
  roundKey: string,
  bucketStartMs: number
): string {
  const safeRoundSlug =
    roundKey === '__unassigned__'
      ? 'unassigned'
      : roundKey.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)
  const hash = createHash('sha256')
    .update(`${platform}|${roundKey}|${bucketStartMs}`)
    .digest('hex')
    .slice(0, 8)
  return `legacy_${platform}_${safeRoundSlug}_${bucketStartMs}_${hash}`
}

function createRealBatchId(platform: PlatformId, capturedAt: string): string {
  const ts = parseTimestampMs(capturedAt) || Date.now()
  return `batch_${platform}_${ts}_${randomUUID().slice(0, 8)}`
}

function cloneMember(member: CaptureBatchMember): CaptureBatchMember {
  return {
    ...member,
    evidence: member.evidence.map((e) => ({ ...e })),
    gaps: [...member.gaps],
    ...(member.communicationConfirmations?.length
      ? {
          communicationConfirmations: member.communicationConfirmations.map((item) => ({ ...item }))
        }
      : {}),
    ...(member.handoffProfile
      ? {
          handoffProfile: {
            ...member.handoffProfile,
            ...(member.handoffProfile.tags ? { tags: [...member.handoffProfile.tags] } : {})
          }
        }
      : {})
  }
}

function cloneBatchRecord(batch: CaptureBatchRecord): CaptureBatchRecord {
  return {
    ...batch,
    members: batch.members.map(cloneMember)
  }
}

export function allocateUniqueBatchId(
  index: CaptureBatchIndexFile,
  platform: PlatformId,
  capturedAt: string,
  preferredBatchId?: string | null
): string {
  const existingIds = new Set(index.batches.map((b) => b.batchId))
  const preferred = normalizeOptionalString(preferredBatchId)
  if (preferred && !existingIds.has(preferred)) {
    return preferred
  }
  let candidate = createRealBatchId(platform, capturedAt)
  while (existingIds.has(candidate)) {
    candidate = createRealBatchId(platform, capturedAt)
  }
  return candidate
}

export function deduplicateBatchIds(index: CaptureBatchIndexFile): {
  repaired: boolean
  index: CaptureBatchIndexFile
} {
  const reservedIds = new Set<string>(
    index.batches
      .map((b) => normalizeOptionalString(b.batchId))
      .filter((id): id is string => id !== null)
  )
  const seenIds = new Set<string>()
  const dupCounters = new Map<string, number>()
  let repaired = false

  const batches = index.batches.map((rawBatch) => {
    const batch = cloneBatchRecord(rawBatch)
    const baseId = normalizeOptionalString(batch.batchId)
    if (!baseId) {
      repaired = true
      let generated = createRealBatchId(batch.platform, batch.createdAt || batch.updatedAt)
      while (reservedIds.has(generated) || seenIds.has(generated)) {
        generated = createRealBatchId(batch.platform, batch.createdAt || batch.updatedAt)
      }
      batch.batchId = generated
      reservedIds.add(generated)
      seenIds.add(generated)
      return batch
    }

    if (!seenIds.has(baseId)) {
      batch.batchId = baseId
      seenIds.add(baseId)
      return batch
    }

    repaired = true
    let suffix = (dupCounters.get(baseId) ?? 1) + 1
    let nextId = `${baseId}__dup_${suffix}`
    while (reservedIds.has(nextId) || seenIds.has(nextId)) {
      suffix += 1
      nextId = `${baseId}__dup_${suffix}`
    }
    dupCounters.set(baseId, suffix)
    batch.batchId = nextId
    reservedIds.add(nextId)
    seenIds.add(nextId)
    return batch
  })

  return {
    repaired,
    index: {
      schemaVersion: 1,
      updatedAt: index.updatedAt ?? null,
      batches
    }
  }
}

interface CanonicalCandidateData {
  uid: string
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  name: string
  currentTitle?: string
  company?: string
  salary?: string
  experienceYears?: string
  education?: string
  city?: string
  hasArchivedOriginalResume: boolean
  originalResumeSha256: string | null
  originalResumeCharCount: number | null
  originalResumeArchivedAt: string | null
  attachment: CandidateAttachment
  onlineResumeExport?: ReviewCandidateOnlineResumeExport | null
  pushState: CandidatePushState
  evaluatedJobTitles?: string[]
  pushedJobHistory?: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
  evaluationCount: number
  latestRoundId: string | null
  latestJobKey: string | null
  latestJobTitle: string | null
  latestJobTitleSource?: 'candidate' | 'batch_inferred' | 'unattributed' | null
  latestDecision: CandidateDecision | null
  latestScore: number | null
  latestSummary: string | null
  latestEvidence: CaptureBatchMember['evidence']
  latestGaps: string[]
  latestDraftReason: string | null
  latestAiDecision?: CandidateDecision | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  latestCalibrationNote?: string | null
  latestCalibrationNoteSource?: CalibrationNoteSource | null
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  sourcingChannel?: SourcingChannel | null
  greeted?: boolean
  greetedAt?: string | null
  greetedAccountId?: string | null
  greetedAccountLabel?: string | null
  phoneHash?: string | null
  emailHash?: string | null
  fallbackCapturedAt: string
}

interface RememberedCandidateContext {
  sourcingChannel?: SourcingChannel
  jobKey?: string
  jobTitle?: string
}

function mergeSourcingChannel(
  existing: SourcingChannel | null | undefined,
  incoming: SourcingChannel | null | undefined,
  preserveExisting = false
): SourcingChannel | null {
  const cur = normalizeSourcingChannel(existing)
  const next = normalizeSourcingChannel(incoming)
  if (!next) return cur
  if (!cur) return next
  if (preserveExisting) return cur
  // Downloading an attachment in IM for a candidate originally discovered via recommend/search keeps their original discovery channel
  if (next === 'im' && (cur === 'recommend' || cur === 'search')) {
    return cur
  }
  return next
}

function isTaskTicketSession(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith('ticket-')
}

export class CaptureBatchStore {
  private readonly configStore: ConfigStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly windowMs: number
  private readonly liveBatchIdleTtlMs: number
  private writeQueue: Promise<unknown> = Promise.resolve()

  private readonly executionContextStorage = new AsyncLocalStorage<CaptureBatchExecutionContext>()
  private readonly activeTurnsBySession = new Map<string, ActiveTurnContext>()
  private readonly activeSessionByPlatform = new Map<ChannelSlotKey, string>()
  private readonly ticketBatchIdByPlatform = new Map<string, string>()
  private lastActiveSessionId: string | null = null
  private readonly liveBatches = new Map<string, LiveBatchState>()
  private readonly jobTitleCache = new Map<string, string>()
  private readonly candidateContextCache = new Map<string, RememberedCandidateContext>()
  private readonly listeners = new Set<CaptureBatchChangeListener>()
  private indexCache: {
    filePath: string
    mtimeNs: bigint
    ctimeNs: bigint
    size: bigint
    ino: bigint
    index: CaptureBatchIndexFile
  } | null = null

  constructor(options: CaptureBatchStoreOptions) {
    this.configStore = options.configStore
    this.talentPoolStore = options.talentPoolStore
    this.windowMs = Math.max(1000, options.windowMs ?? SLIDING_WINDOW_MS)
    this.liveBatchIdleTtlMs = Math.max(
      1000,
      options.liveBatchIdleTtlMs ?? DEFAULT_LIVE_BATCH_IDLE_TTL_MS
    )
  }

  runWithExecutionContext<T>(ctx: CaptureBatchExecutionContext, fn: () => T): T {
    const parent = this.executionContextStorage.getStore()
    const merged: CaptureBatchExecutionContext = {
      sessionId: normalizeOptionalString(ctx.sessionId) ?? parent?.sessionId ?? null,
      turnId: normalizeOptionalString(ctx.turnId) ?? parent?.turnId ?? null,
      platform: ctx.platform ?? parent?.platform ?? null,
      accountId: normalizeOptionalString(ctx.accountId) ?? parent?.accountId ?? null,
      accountLabel: normalizeOptionalString(ctx.accountLabel) ?? parent?.accountLabel ?? null
    }
    return this.executionContextStorage.run(merged, fn)
  }

  bindPlatformSession(
    platform: PlatformId,
    sessionId: string | null | undefined,
    accountId?: string | null
  ): void {
    const sid = normalizeOptionalString(sessionId)
    if (!sid) return
    this.activeSessionByPlatform.set(makeChannelSlotKey(platform, accountId), sid)
  }

  rememberCandidateContext(
    platform: PlatformId,
    idOrAlias: string | null | undefined,
    context: {
      accountId?: string | null
      sourcingChannel?: SourcingChannel | null
      jobKey?: string | null
      jobTitle?: string | null
      preserveExistingChannel?: boolean
    }
  ): void {
    const cleanId = normalizeOptionalString(idOrAlias)
    if (!cleanId) return
    const cleanAccountId = normalizeOptionalString(context.accountId)
    const keysToUpdate = cleanAccountId
      ? [
          `${platform}:${cleanAccountId}:${cleanId}`,
          ...(cleanAccountId === 'default' ? [`${platform}:${cleanId}`] : [])
        ]
      : [`${platform}:${cleanId}`]
    for (const cacheKey of keysToUpdate) {
      const prev = this.candidateContextCache.get(cacheKey) ?? {}
      const nextChannel = mergeSourcingChannel(
        prev.sourcingChannel,
        context.sourcingChannel,
        Boolean(context.preserveExistingChannel)
      )
      const nextJobKey = normalizeOptionalString(context.jobKey) ?? prev.jobKey
      const nextJobTitle =
        normalizeOptionalString(context.jobTitle) ??
        this.lookupRememberedJobTitle(platform, nextJobKey) ??
        prev.jobTitle
      const next: RememberedCandidateContext = {
        ...(nextChannel ? { sourcingChannel: nextChannel } : {}),
        ...(nextJobKey ? { jobKey: nextJobKey } : {}),
        ...(nextJobTitle ? { jobTitle: nextJobTitle } : {})
      }
      if (next.sourcingChannel || next.jobKey || next.jobTitle) {
        this.candidateContextCache.set(cacheKey, next)
      }
    }
  }

  rememberSourcingChannelsFromPayload(
    platform: PlatformId,
    rawData: unknown,
    channel: SourcingChannel,
    options: {
      accountId?: string | null
      preserveExistingChannel?: boolean
      jobKey?: string | null
      jobTitle?: string | null
    } = {}
  ): void {
    if (!rawData || typeof rawData !== 'object') return
    const defaultJobKey = normalizeOptionalString(options.jobKey)
    const defaultJobTitle =
      normalizeOptionalString(options.jobTitle) ??
      this.lookupRememberedJobTitle(platform, defaultJobKey)

    const extractIdsAndJob = (entry: unknown) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return
      const rec = entry as Record<string, unknown>
      const nestedCand =
        rec.candidate && typeof rec.candidate === 'object' && !Array.isArray(rec.candidate)
          ? (rec.candidate as Record<string, unknown>)
          : rec.user && typeof rec.user === 'object' && !Array.isArray(rec.user)
            ? (rec.user as Record<string, unknown>)
            : rec.geekCard && typeof rec.geekCard === 'object' && !Array.isArray(rec.geekCard)
              ? (rec.geekCard as Record<string, unknown>)
              : null
      const jobObj =
        rec.job && typeof rec.job === 'object' && !Array.isArray(rec.job)
          ? (rec.job as Record<string, unknown>)
          : null

      const readStr = (obj: Record<string, unknown> | null, keys: readonly string[]): string | null => {
        if (!obj) return null
        for (const k of keys) {
          const v = obj[k]
          if (typeof v === 'string' && v.trim()) return v.trim()
          if (typeof v === 'number' && Number.isFinite(v)) return String(v)
        }
        return null
      }

      const itemJobKey =
        readStr(rec, ['jobKey', 'jobId', 'jobNumber']) ??
        readStr(jobObj, ['jobId', 'jobNumber', 'id']) ??
        defaultJobKey
      const itemJobTitle =
        readStr(rec, ['jobTitle', 'jobName', 'positionName']) ??
        readStr(jobObj, ['jobTitle', 'title', 'name']) ??
        defaultJobTitle

      const idKeys = [
        'uid',
        'rawUid',
        'userId',
        'userMasterId',
        'geekId',
        'candidateId',
        'candidateRef',
        'securityId',
        'resumeNumber',
        'resumeId',
        'resId',
        'encodeUsercId'
      ] as const
      const ids = new Set<string>()
      for (const key of idKeys) {
        const direct = readStr(rec, [key])
        if (direct) {
          ids.add(direct)
          if (key === 'encodeUsercId' && !direct.startsWith('user:')) {
            ids.add(`user:${direct}`)
          }
        }
        const nested = readStr(nestedCand, [key])
        if (nested) {
          ids.add(nested)
          if (key === 'encodeUsercId' && !nested.startsWith('user:')) {
            ids.add(`user:${nested}`)
          }
        }
      }
      for (const id of ids) {
        this.rememberCandidateContext(platform, id, {
          accountId: options.accountId,
          sourcingChannel: channel,
          jobKey: itemJobKey,
          jobTitle: itemJobTitle,
          preserveExistingChannel: options.preserveExistingChannel
        })
      }
    }

    const scanContainer = (container: Record<string, unknown>) => {
      extractIdsAndJob(container)
      for (const listKey of [
        'items',
        'cards',
        'candidates',
        'list',
        'conversations',
        'attachments',
        'sessionList'
      ] as const) {
        if (Array.isArray(container[listKey])) {
          for (const item of container[listKey] as unknown[]) {
            extractIdsAndJob(item)
          }
        }
      }
    }

    if (Array.isArray(rawData)) {
      for (const item of rawData) extractIdsAndJob(item)
      return
    }
    const root = rawData as Record<string, unknown>
    scanContainer(root)
    if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
      scanContainer(root.data as Record<string, unknown>)
    }
    if (root.response && typeof root.response === 'object' && !Array.isArray(root.response)) {
      const resp = root.response as Record<string, unknown>
      if (Array.isArray(resp.data)) {
        for (const item of resp.data) extractIdsAndJob(item)
      } else if (resp.data && typeof resp.data === 'object') {
        scanContainer(resp.data as Record<string, unknown>)
      }
    }
  }

  lookupSourcingChannelForSlot(
    platform: PlatformId,
    accountId: string | null | undefined,
    ...ids: Array<string | null | undefined>
  ): SourcingChannel | null {
    const cleanAcc = normalizeOptionalString(accountId) ?? 'default'
    for (const rawId of ids) {
      const cleanId = normalizeOptionalString(rawId)
      if (!cleanId) continue
      const scopedHit = this.candidateContextCache.get(`${platform}:${cleanAcc}:${cleanId}`)?.sourcingChannel
      if (scopedHit) return scopedHit
      if (cleanAcc === 'default') {
        const legacyHit = this.candidateContextCache.get(`${platform}:${cleanId}`)?.sourcingChannel
        if (legacyHit) return legacyHit
      }
    }
    return null
  }

  lookupSourcingChannel(
    platform: PlatformId,
    ...ids: Array<string | null | undefined>
  ): SourcingChannel | null {
    return this.lookupSourcingChannelForSlot(platform, 'default', ...ids)
  }

  lookupCandidateJobContextForSlot(
    platform: PlatformId,
    accountId: string | null | undefined,
    ...ids: Array<string | null | undefined>
  ): { jobKey: string | null; jobTitle: string | null } {
    const cleanAcc = normalizeOptionalString(accountId) ?? 'default'
    for (const rawId of ids) {
      const cleanId = normalizeOptionalString(rawId)
      if (!cleanId) continue
      const hit =
        this.candidateContextCache.get(`${platform}:${cleanAcc}:${cleanId}`) ??
        (cleanAcc === 'default' ? this.candidateContextCache.get(`${platform}:${cleanId}`) : undefined)
      if (hit && (hit.jobKey || hit.jobTitle)) {
        return {
          jobKey: hit.jobKey ?? null,
          jobTitle: hit.jobTitle ?? null
        }
      }
    }
    return { jobKey: null, jobTitle: null }
  }

  lookupCandidateJobContext(
    platform: PlatformId,
    ...ids: Array<string | null | undefined>
  ): { jobKey: string | null; jobTitle: string | null } {
    return this.lookupCandidateJobContextForSlot(platform, 'default', ...ids)
  }

  pruneStaleLiveBatches(nowMs = Date.now()): number {
    let removed = 0
    for (const [key, live] of [...this.liveBatches.entries()]) {
      const updatedMs = parseTimestampMs(live.updatedAt) || parseTimestampMs(live.createdAt)
      if (updatedMs > 0 && nowMs - updatedMs > this.liveBatchIdleTtlMs) {
        this.liveBatches.delete(key)
        removed += 1
      }
    }
    if (removed > 0) {
      this.emitChange({ activityStage: null })
    }
    return removed
  }

  subscribe(listener: CaptureBatchChangeListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange(meta?: {
    batchId?: string | null
    platform?: PlatformId
    accountId?: string | null
    activityStage?: CaptureBatchActivityStage | null
  }): void {
    if (this.listeners.size === 0) return
    const event: CaptureBatchChangeEvent = {
      type: 'batch_update',
      updatedAt: new Date().toISOString(),
      runningCount: this.liveBatches.size,
      ...(meta?.batchId !== undefined ? { batchId: meta.batchId } : {}),
      ...(meta?.platform !== undefined ? { platform: meta.platform } : {}),
      ...(meta?.accountId !== undefined ? { accountId: meta.accountId } : {}),
      ...(meta?.activityStage !== undefined ? { activityStage: meta.activityStage } : {})
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Never allow listener errors to break host capture lifecycle
      }
    }
  }

  notifyExternalChange(platform?: PlatformId): void {
    this.emitChange(platform ? { platform } : undefined)
  }

  rememberJobTitle(
    platform: PlatformId,
    jobId: string | null | undefined,
    jobTitle: string | null | undefined
  ): void {
    const cleanId = normalizeOptionalString(jobId)
    const cleanTitle = normalizeOptionalString(jobTitle)
    if (!cleanId || !cleanTitle) return
    this.jobTitleCache.set(`${platform}:${cleanId}`, cleanTitle)
  }

  lookupJobTitle(
    platform: PlatformId,
    ...jobKeys: Array<string | null | undefined>
  ): string | null {
    for (const rawKey of jobKeys) {
      const cleanKey = normalizeOptionalString(rawKey)
      if (!cleanKey) continue
      const hit = this.jobTitleCache.get(`${platform}:${cleanKey}`)
      if (hit) return hit
    }
    return null
  }

  private lookupRememberedJobTitle(
    platform: PlatformId,
    jobKey: string | null | undefined
  ): string | null {
    return this.lookupJobTitle(platform, jobKey)
  }

  private toLiveKey(
    sessionId: string,
    turnId: string,
    platform: PlatformId,
    accountId?: string | null
  ): string {
    const slotKey = makeChannelSlotKey(platform, accountId)
    if (isTaskTicketSession(sessionId)) {
      return `${sessionId}::ticket::${slotKey}`
    }
    return `${sessionId}::${turnId}::${slotKey}`
  }

  /**
   * Starts or updates an in-memory live `'running'` batch ONLY for real sourcing/capture tools.
   * Non-sourcing tools (`whoami`/`jobs`/`quota`/`cursors`/plain chat) must NEVER call this.
   */
  beginSourcingActivity(input: BeginSourcingActivityInput): SourcingActivityHandle {
    this.pruneStaleLiveBatches()
    const nowIso = new Date().toISOString()
    const platform = input.platform
    const jobKey = normalizeOptionalString(input.jobKey)
    const jobTitle =
      normalizeOptionalString(input.jobTitle) ?? this.lookupRememberedJobTitle(platform, jobKey)
    const roundId = normalizeOptionalString(input.roundId)
    if (jobKey && jobTitle) {
      this.rememberJobTitle(platform, jobKey, jobTitle)
    }

    const storeCtx = this.executionContextStorage.getStore()
    const accountId = normalizeOptionalString(input.accountId) ?? storeCtx?.accountId ?? null
    const accountLabel =
      normalizeOptionalString(input.accountLabel) ?? storeCtx?.accountLabel ?? null
    const slotKey = makeChannelSlotKey(platform, accountId)
    const resolvedTurn = this.resolveEffectiveTurn(input.sessionId, input.turnId, platform, accountId)
    const ephemeral = !resolvedTurn.turnId
    const sessionId = resolvedTurn.sessionId ?? '__ad_hoc__'
    const turnId = resolvedTurn.turnId ?? `adhoc_${Date.now()}_${randomUUID().slice(0, 8)}`
    if (resolvedTurn.sessionId && resolvedTurn.sessionId !== '__default__') {
      this.activeSessionByPlatform.set(slotKey, resolvedTurn.sessionId)
    }
    const liveKey = this.toLiveKey(sessionId, turnId, platform, accountId)

    const existing = this.liveBatches.get(liveKey)
    if (existing) {
      existing.turnId = turnId
      existing.ephemeral = existing.ephemeral && ephemeral
      existing.activityStage = input.stage
      existing.activityLabel = input.label
      if (jobKey) existing.jobKey = jobKey
      if (jobTitle) existing.jobTitle = jobTitle
      if (roundId) existing.roundId = roundId
      if (accountId && !existing.accountId) existing.accountId = accountId
      if (accountLabel && !existing.accountLabel) existing.accountLabel = accountLabel
      existing.updatedAt = nowIso
      this.emitChange({
        batchId: existing.batchId,
        platform,
        ...(accountId ? { accountId } : {}),
        activityStage: existing.activityStage
      })
      return {
        batchId: existing.batchId,
        finishIfEphemeral: () => {
          if (existing.ephemeral && this.liveBatches.delete(liveKey)) {
            this.emitChange({
              batchId: existing.batchId,
              platform,
              ...(accountId ? { accountId } : {}),
              activityStage: null
            })
          }
        }
      }
    }

    const reusedTicketBatchId = isTaskTicketSession(sessionId)
      ? this.ticketBatchIdByPlatform.get(`${sessionId}::${slotKey}`) ?? null
      : null
    const batchId = reusedTicketBatchId ?? createRealBatchId(platform, nowIso)
    if (isTaskTicketSession(sessionId)) {
      this.ticketBatchIdByPlatform.set(`${sessionId}::${slotKey}`, batchId)
    }

    const created: LiveBatchState = {
      liveKey,
      batchId,
      platform,
      ...(accountId ? { accountId } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      sessionId,
      turnId,
      ephemeral,
      jobKey,
      jobTitle,
      roundId,
      activityStage: input.stage,
      activityLabel: input.label,
      createdAt: nowIso,
      updatedAt: nowIso
    }
    this.liveBatches.set(liveKey, created)
    this.emitChange({
      batchId: created.batchId,
      platform,
      activityStage: created.activityStage
    })

    return {
      batchId: created.batchId,
      finishIfEphemeral: () => {
        if (created.ephemeral && this.liveBatches.delete(liveKey)) {
          this.emitChange({ batchId: created.batchId, platform, activityStage: null })
        }
      }
    }
  }

  /**
   * Dynamically enriches an already-running live batch's `jobKey`/`jobTitle`/`roundId`
   * when learned from tool results mid-turn (never creates a new live batch).
   */
  updateSourcingActivityMetadata(input: {
    platform: PlatformId
    jobKey?: string | null
    jobTitle?: string | null
    roundId?: string | null
    sessionId?: string | null
    turnId?: string | null
  }): void {
    const jobKey = normalizeOptionalString(input.jobKey)
    const jobTitle = normalizeOptionalString(input.jobTitle)
    const roundId = normalizeOptionalString(input.roundId)
    if (jobKey && jobTitle) {
      this.rememberJobTitle(input.platform, jobKey, jobTitle)
    }
    const { sessionId, turnId } = this.resolveEffectiveTurn(
      input.sessionId,
      input.turnId,
      input.platform
    )
    if (!turnId && !isTaskTicketSession(sessionId)) return
    const liveKey = this.toLiveKey(sessionId ?? '__default__', turnId ?? 'ticket', input.platform)
    const live = this.liveBatches.get(liveKey)
    if (!live) return
    let changed = false
    if (jobKey && live.jobKey !== jobKey) {
      live.jobKey = jobKey
      changed = true
    }
    if (jobTitle && live.jobTitle !== jobTitle) {
      live.jobTitle = jobTitle
      changed = true
    }
    if (roundId && live.roundId !== roundId) {
      live.roundId = roundId
      changed = true
    }
    if (changed) {
      live.updatedAt = new Date().toISOString()
      this.emitChange({
        batchId: live.batchId,
        platform: live.platform,
        activityStage: live.activityStage
      })
    }
  }

  getRunningBatchCount(): number {
    this.pruneStaleLiveBatches()
    return this.liveBatches.size
  }

  getRootDir(): string {
    return path.join(this.configStore.getWorkbenchDir(), 'batches')
  }

  getIndexPath(): string {
    return path.join(this.getRootDir(), 'index.json')
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  beginTurn(sessionId: string | null | undefined, turnId?: string | null): ActiveTurnContext {
    const sid = normalizeOptionalString(sessionId) ?? '__default__'
    const tid =
      normalizeOptionalString(turnId) ?? `turn_${Date.now()}_${randomUUID().slice(0, 8)}`
    const ctx: ActiveTurnContext = {
      sessionId: sid,
      turnId: tid,
      startedAt: new Date().toISOString()
    }
    this.activeTurnsBySession.set(sid, ctx)
    this.lastActiveSessionId = sid
    return ctx
  }

  touchActiveSession(sessionId: string | null | undefined): void {
    const sid = normalizeOptionalString(sessionId)
    if (!sid) return
    if (this.activeTurnsBySession.has(sid)) {
      this.lastActiveSessionId = sid
    }
  }

  endTurn(sessionId?: string | null): void {
    const sid = normalizeOptionalString(sessionId)
    if (sid) {
      const exactTurn = this.activeTurnsBySession.get(sid)
      const deletedExact = this.activeTurnsBySession.delete(sid)
      const fallbackTurn = !deletedExact ? this.activeTurnsBySession.get('__default__') : undefined
      if (!deletedExact) {
        this.activeTurnsBySession.delete('__default__')
      }
      for (const [plat, boundSid] of [...this.activeSessionByPlatform.entries()]) {
        if (boundSid === sid) {
          this.activeSessionByPlatform.delete(plat)
        }
      }
      if (this.lastActiveSessionId === sid) {
        const remaining = [...this.activeTurnsBySession.keys()]
        this.lastActiveSessionId = remaining.length > 0 ? remaining[remaining.length - 1]! : null
      }
      const endedSession = exactTurn?.sessionId ?? fallbackTurn?.sessionId ?? sid
      const endedTurnId = exactTurn?.turnId ?? fallbackTurn?.turnId ?? null
      let clearedAny = false
      for (const [key, live] of [...this.liveBatches.entries()]) {
        if (
          live.sessionId === endedSession &&
          (isTaskTicketSession(endedSession) || endedTurnId === null || live.turnId === endedTurnId)
        ) {
          this.liveBatches.delete(key)
          clearedAny = true
        }
      }
      if (clearedAny) {
        this.emitChange({ activityStage: null })
      }
      return
    }
    this.clearAllTurns()
  }

  clearAllTurns(): void {
    this.activeTurnsBySession.clear()
    this.activeSessionByPlatform.clear()
    this.lastActiveSessionId = null
    if (this.liveBatches.size > 0) {
      this.liveBatches.clear()
      this.emitChange({ activityStage: null })
    }
  }

  getActiveTurnContext(sessionId?: string | null): ActiveTurnContext | null {
    const sid = normalizeOptionalString(sessionId)
    if (sid && this.activeTurnsBySession.has(sid)) {
      return this.activeTurnsBySession.get(sid) ?? null
    }
    if (this.lastActiveSessionId && this.activeTurnsBySession.has(this.lastActiveSessionId)) {
      return this.activeTurnsBySession.get(this.lastActiveSessionId) ?? null
    }
    if (this.activeTurnsBySession.size > 0) {
      const values = [...this.activeTurnsBySession.values()]
      return values[values.length - 1] ?? null
    }
    return null
  }

  private async readIndex(): Promise<CaptureBatchIndexFile> {
    const filePath = this.getIndexPath()
    let stBefore: BigIntStats | null = null
    try {
      stBefore = await fs.stat(filePath, { bigint: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.indexCache = null
        return {
          schemaVersion: 1,
          updatedAt: null,
          batches: []
        }
      }
      stBefore = null
    }
    if (
      stBefore &&
      this.indexCache &&
      this.indexCache.filePath === filePath &&
      this.indexCache.mtimeNs === stBefore.mtimeNs &&
      this.indexCache.ctimeNs === stBefore.ctimeNs &&
      this.indexCache.size === stBefore.size &&
      this.indexCache.ino === stBefore.ino
    ) {
      return {
        ...this.indexCache.index,
        batches: this.indexCache.index.batches.map(cloneBatchRecord)
      }
    }

    const existing = await readJsonFileIfExists<CaptureBatchIndexFile>(filePath)
    if (existing && existing.schemaVersion === 1 && Array.isArray(existing.batches)) {
      const { repaired, index } = deduplicateBatchIds(existing)
      if (repaired) {
        const healed: CaptureBatchIndexFile = {
          ...index,
          updatedAt: new Date().toISOString()
        }
        this.indexCache = null
        await atomicWriteJson0600(filePath, healed).catch(() => undefined)
        const stHealed = await fs.stat(filePath, { bigint: true }).catch(() => null)
        if (stHealed) {
          this.indexCache = {
            filePath,
            mtimeNs: stHealed.mtimeNs,
            ctimeNs: stHealed.ctimeNs,
            size: stHealed.size,
            ino: stHealed.ino,
            index: {
              ...healed,
              batches: healed.batches.map(cloneBatchRecord)
            }
          }
        }
        return healed
      }
      if (stBefore) {
        const stAfter = await fs.stat(filePath, { bigint: true }).catch(() => null)
        if (
          stAfter &&
          stAfter.mtimeNs === stBefore.mtimeNs &&
          stAfter.ctimeNs === stBefore.ctimeNs &&
          stAfter.size === stBefore.size &&
          stAfter.ino === stBefore.ino
        ) {
          this.indexCache = {
            filePath,
            mtimeNs: stAfter.mtimeNs,
            ctimeNs: stAfter.ctimeNs,
            size: stAfter.size,
            ino: stAfter.ino,
            index: {
              ...index,
              batches: index.batches.map(cloneBatchRecord)
            }
          }
        } else {
          this.indexCache = null
        }
      }
      return index
    }
    this.indexCache = null
    return {
      schemaVersion: 1,
      updatedAt: null,
      batches: []
    }
  }

  private async writeIndex(index: CaptureBatchIndexFile): Promise<void> {
    const filePath = this.getIndexPath()
    this.indexCache = null
    const { index: deduped } = deduplicateBatchIds(index)
    deduped.updatedAt = new Date().toISOString()
    index.batches = deduped.batches
    index.updatedAt = deduped.updatedAt
    await atomicWriteJson0600(filePath, deduped)
    const st = await fs.stat(filePath, { bigint: true }).catch(() => null)
    if (st) {
      this.indexCache = {
        filePath,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        index: {
          ...deduped,
          batches: deduped.batches.map(cloneBatchRecord)
        }
      }
    }
  }

  private resolveEffectiveTurn(
    explicitSessionId?: string | null,
    explicitTurnId?: string | null,
    platform?: PlatformId | null,
    accountId?: string | null
  ): { sessionId: string | null; turnId: string | null } {
    const storeCtx = this.executionContextStorage.getStore()
    const explicitTid = normalizeOptionalString(explicitTurnId) ?? normalizeOptionalString(storeCtx?.turnId)
    const explicitSid =
      normalizeOptionalString(explicitSessionId) ?? normalizeOptionalString(storeCtx?.sessionId)
    if (explicitTid) {
      return {
        sessionId: explicitSid ?? '__default__',
        turnId: explicitTid
      }
    }
    // When we know the exact executing session (from AsyncLocalStorage / exec.agent.id),
    // NEVER steal another concurrent bot's turn from global `lastActiveSessionId`!
    if (explicitSid) {
      const exactActive = this.activeTurnsBySession.get(explicitSid)
      if (exactActive) {
        return {
          sessionId: exactActive.sessionId,
          turnId: exactActive.turnId
        }
      }
      return { sessionId: explicitSid, turnId: null }
    }
    // Next, prefer the session explicitly bound to this (platform, accountId) slot before global fallback
    const effectivePlatform = platform ?? storeCtx?.platform ?? null
    const effectiveAccountId = accountId ?? storeCtx?.accountId ?? null
    if (effectivePlatform) {
      const platSid =
        this.activeSessionByPlatform.get(makeChannelSlotKey(effectivePlatform, effectiveAccountId)) ??
        this.activeSessionByPlatform.get(makeChannelSlotKey(effectivePlatform))
      if (platSid) {
        const platTurn = this.activeTurnsBySession.get(platSid)
        if (platTurn) {
          return {
            sessionId: platTurn.sessionId,
            turnId: platTurn.turnId
          }
        }
        return { sessionId: platSid, turnId: null }
      }
    }
    const active = this.getActiveTurnContext(null)
    if (active) {
      return {
        sessionId: active.sessionId,
        turnId: active.turnId
      }
    }
    return { sessionId: null, turnId: null }
  }

  /**
   * Records a candidate whose full online resume was archived via `recruit_channel_resume` or `recruit_liepin_resume`.
   * - Inside a delegated bot task ticket (`ticket-*`): keeps the entire ticket in ONE batch per platform.
   * - Inside an active non-ticket DSH turn: binds to `(sessionId, turnId, platform)`.
   * - Outside a DSH turn: groups into a 15-minute sliding window per `(platform, jobTitle)`.
   */
  async recordResumeCapture(input: RecordResumeCaptureInput): Promise<CaptureBatchRecord> {
    const storeCtx = this.executionContextStorage.getStore()
    const accountId = normalizeOptionalString(input.accountId) ?? storeCtx?.accountId ?? null
    const accountLabel =
      normalizeOptionalString(input.accountLabel) ?? storeCtx?.accountLabel ?? null
    const slotKey = makeChannelSlotKey(input.platform, accountId)
    const resolvedCtx = this.resolveEffectiveTurn(
      input.sessionId,
      input.turnId,
      input.platform,
      accountId
    )
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const capturedAt = normalizeOptionalString(input.capturedAt) ?? new Date().toISOString()
      const capturedMs = parseTimestampMs(capturedAt) || Date.now()
      const uid = input.uid.trim()
      const platform = input.platform
      const cachedJob = this.lookupCandidateJobContext(platform, uid)
      const jobKey = normalizeOptionalString(input.jobKey) ?? cachedJob.jobKey
      const jobTitle =
        normalizeOptionalString(input.jobTitle) ??
        this.lookupRememberedJobTitle(platform, jobKey) ??
        cachedJob.jobTitle
      const roundId = normalizeOptionalString(input.roundId)
      const resolvedChannel = mergeSourcingChannel(
        this.lookupSourcingChannel(platform, uid),
        input.sourcingChannel,
        Boolean(input.preserveExistingSourcingChannel)
      )
      const { sessionId, turnId } = resolvedCtx
      const activeLive =
        turnId || isTaskTicketSession(sessionId)
          ? this.liveBatches.get(
              this.toLiveKey(sessionId ?? '__default__', turnId ?? 'ticket', platform, accountId)
            )
          : undefined

      const sameAccount = (bAcc?: string | null) =>
        (normalizeOptionalString(bAcc) ?? 'default') === (accountId ?? 'default')

      let targetBatch: CaptureBatchRecord | undefined

      if (isTaskTicketSession(sessionId)) {
        const ticketMatches = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.sessionId !== sessionId) return false
            if (!sameAccount(b.accountId)) return false
            if (roundId && b.roundId && b.roundId !== roundId) return false
            if (jobTitle && b.jobTitle && b.jobTitle !== jobTitle) return false
            return true
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = ticketMatches[0]
      }
      if (!targetBatch && turnId) {
        targetBatch = index.batches.find(
          (b) =>
            b.platform === platform &&
            sameAccount(b.accountId) &&
            b.turnId === turnId &&
            (b.sessionId ?? '__default__') === (sessionId ?? '__default__')
        )
      }
      if (!targetBatch && !turnId) {
        const candidates = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.turnId !== null) return false
            if (!sameAccount(b.accountId)) return false
            if (input.surfaceInFreshImBatch) {
              // Newly returned attachments must NOT coalesce back into an older review/recommend batch;
              // only coalesce into an active roundless IM attachment-arrival batch within the window.
              if (b.roundId !== null) return false
              if (
                b.members.length === 0 ||
                !b.members.every((m) => m.attachmentVerified === true && m.sourcingChannel === 'im')
              ) {
                return false
              }
            }
            const batchJob = normalizeOptionalString(b.jobTitle)
            if (jobTitle && batchJob && jobTitle !== batchJob) return false
            if (jobTitle !== batchJob && !(jobTitle === null || batchJob === null)) return false
            const batchUpdatedMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
            return Math.abs(capturedMs - batchUpdatedMs) <= this.windowMs
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = candidates[0]
      }

      const createdNewBatch = !targetBatch
      if (!targetBatch) {
        targetBatch = {
          batchId: allocateUniqueBatchId(index, platform, capturedAt, activeLive?.batchId),
          platform,
          ...(accountId ? { accountId } : {}),
          ...(accountLabel ? { accountLabel } : {}),
          jobKey: jobKey ?? activeLive?.jobKey ?? null,
          jobTitle: jobTitle ?? activeLive?.jobTitle ?? null,
          roundId: roundId ?? activeLive?.roundId ?? null,
          sessionId,
          turnId,
          source: 'ai_turn',
          createdAt: activeLive?.createdAt ?? capturedAt,
          updatedAt: capturedAt,
          members: []
        }
        index.batches.push(targetBatch)
      } else {
        if (!targetBatch.accountId && accountId) targetBatch.accountId = accountId
        if (!targetBatch.accountLabel && accountLabel) targetBatch.accountLabel = accountLabel
        if (!targetBatch.jobKey && (jobKey ?? activeLive?.jobKey)) {
          targetBatch.jobKey = jobKey ?? activeLive?.jobKey ?? null
        }
        if (!targetBatch.jobTitle && (jobTitle ?? activeLive?.jobTitle)) {
          targetBatch.jobTitle = jobTitle ?? activeLive?.jobTitle ?? null
        }
        if (!targetBatch.roundId && (roundId ?? activeLive?.roundId)) {
          targetBatch.roundId = roundId ?? activeLive?.roundId ?? null
        }
        if (capturedMs >= parseTimestampMs(targetBatch.updatedAt)) {
          targetBatch.updatedAt = capturedAt
        }
      }

      if (isTaskTicketSession(sessionId)) {
        this.ticketBatchIdByPlatform.set(`${sessionId}::${slotKey}`, targetBatch.batchId)
      }

      if (activeLive) {
        // Keep live batchId synchronized with the persisted batch so listCaptureBatches merges cleanly
        activeLive.batchId = targetBatch.batchId
        if (!activeLive.jobKey && targetBatch.jobKey) activeLive.jobKey = targetBatch.jobKey
        if (!activeLive.jobTitle && targetBatch.jobTitle) activeLive.jobTitle = targetBatch.jobTitle
        if (!activeLive.roundId && targetBatch.roundId) activeLive.roundId = targetBatch.roundId
        if (capturedMs >= parseTimestampMs(activeLive.updatedAt)) {
          activeLive.updatedAt = capturedAt
        }
      }

      const existingIdx = targetBatch.members.findIndex((m) => m.uid === uid)
      const effectiveMemberChannel: SourcingChannel | null =
        createdNewBatch && input.surfaceInFreshImBatch && input.sourcingChannel === 'im'
          ? 'im'
          : resolvedChannel
      if (existingIdx >= 0) {
        const prev = targetBatch.members[existingIdx]!
        const mergedChannel = mergeSourcingChannel(
          prev.sourcingChannel,
          resolvedChannel,
          Boolean(input.preserveExistingSourcingChannel)
        )
        targetBatch.members[existingIdx] = {
          ...prev,
          capturedAt:
            capturedMs >= parseTimestampMs(prev.capturedAt) ? capturedAt : prev.capturedAt,
          roundId: prev.roundId ?? roundId,
          jobKey: prev.jobKey ?? jobKey,
          jobTitle: prev.jobTitle ?? jobTitle,
          ...(mergedChannel ? { sourcingChannel: mergedChannel } : {}),
          ...(prev.greeted || input.greeted ? { greeted: true } : {}),
          ...(prev.greetedAt ?? input.greetedAt
            ? { greetedAt: prev.greetedAt ?? input.greetedAt ?? null }
            : {}),
          hasArchivedOriginalResume:
            prev.hasArchivedOriginalResume || (input.hasArchivedOriginalResume ?? true),
          attachmentVerified: prev.attachmentVerified || (input.attachmentVerified ?? false)
        }
      } else {
        targetBatch.members.push({
          uid,
          capturedAt,
          roundId,
          jobKey,
          jobTitle,
          decision: null,
          score: null,
          summary: null,
          evidence: [],
          gaps: [],
          draftReason: null,
          ...(effectiveMemberChannel ? { sourcingChannel: effectiveMemberChannel } : {}),
          ...(input.greeted ? { greeted: true } : {}),
          ...(input.greetedAt ? { greetedAt: input.greetedAt } : {}),
          hasArchivedOriginalResume: input.hasArchivedOriginalResume ?? true,
          attachmentVerified: input.attachmentVerified ?? false
        })
      }

      await this.writeIndex(index)
      this.emitChange({
        batchId: targetBatch.batchId,
        platform,
        activityStage: activeLive?.activityStage ?? null
      })
      return cloneBatchRecord(targetBatch)
    })
  }

  /**
   * Records a candidate whose verified original attachment (PDF/Word) was downloaded/archived
   * into the current turn's `CaptureBatch` (even when no online resume was captured first)
   * and emits an immediate SSE `batch_update`.
   */
  async recordAttachmentCapture(input: RecordResumeCaptureInput): Promise<CaptureBatchRecord> {
    return this.recordResumeCapture({
      ...input,
      sourcingChannel: input.sourcingChannel ?? 'im',
      preserveExistingSourcingChannel: input.preserveExistingSourcingChannel ?? false,
      surfaceInFreshImBatch: input.surfaceInFreshImBatch ?? true,
      hasArchivedOriginalResume: input.hasArchivedOriginalResume ?? false,
      attachmentVerified: true
    })
  }

  /**
   * Enriches/upserts reviewed candidates from `recruit_round_save_review` into the active task/turn batch
   * (for the same `platform`), upgrading any recent unassigned capture batch in-place and merging
   * chunked `save_review` continuations within window so interjections never fragment one task into many batches.
   */
  async recordReviewBatch(input: RecordReviewBatchInput): Promise<CaptureBatchRecord> {
    const storeCtx = this.executionContextStorage.getStore()
    const explicitBatchAccountId =
      normalizeOptionalString(input.accountId) ??
      normalizeOptionalString(storeCtx?.accountId) ??
      null
    const explicitBatchAccountLabel =
      normalizeOptionalString(input.accountLabel) ??
      normalizeOptionalString(storeCtx?.accountLabel) ??
      null
    const resolvedCtx = this.resolveEffectiveTurn(
      input.sessionId,
      input.turnId,
      input.platform,
      explicitBatchAccountId
    )
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const capturedAt = normalizeOptionalString(input.capturedAt) ?? new Date().toISOString()
      const capturedMs = parseTimestampMs(capturedAt) || Date.now()
      const platform = input.platform
      const roundId = normalizeOptionalString(input.roundId)
      const jobKey = normalizeOptionalString(input.jobKey)
      const jobTitle = normalizeOptionalString(input.jobTitle)
      const { sessionId, turnId } = resolvedCtx
      const incomingUidSet = new Set(input.candidates.map((c) => c.uid.trim()))
      const activeLive =
        turnId || isTaskTicketSession(sessionId)
          ? (this.liveBatches.get(
              this.toLiveKey(
                sessionId ?? '__default__',
                turnId ?? 'ticket',
                platform,
                explicitBatchAccountId
              )
            ) ??
            this.liveBatches.get(
              this.toLiveKey(sessionId ?? '__default__', turnId ?? 'ticket', platform)
            ))
          : undefined
      const batchAccountId =
        explicitBatchAccountId ?? normalizeOptionalString(activeLive?.accountId) ?? null
      const batchAccountLabel =
        explicitBatchAccountLabel ?? normalizeOptionalString(activeLive?.accountLabel) ?? null
      const matchesBatchAccount = (bAcc?: string | null): boolean => {
        if (!batchAccountId) return true
        return (normalizeOptionalString(bAcc) ?? 'default') === batchAccountId
      }

      let targetBatch: CaptureBatchRecord | undefined

      // Priority 1: Same delegated task ticket (`ticket-*`) on this platform with non-conflicting roundId
      if (isTaskTicketSession(sessionId)) {
        const ticketMatches = index.batches
          .filter(
            (b) =>
              b.platform === platform &&
              matchesBatchAccount(b.accountId) &&
              b.sessionId === sessionId &&
              (!b.roundId || b.roundId === roundId)
          )
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = ticketMatches[0]
      }

      // Priority 2: Exact active (platform, sessionId, turnId)
      if (!targetBatch && turnId) {
        targetBatch = index.batches.find(
          (b) =>
            b.platform === platform &&
            matchesBatchAccount(b.accountId) &&
            b.turnId === turnId &&
            (b.sessionId ?? '__default__') === (sessionId ?? '__default__')
        )
      }

      // Priority 3: Upgrade recent unassigned (`roundId === null`) `ai_turn` capture batch that already
      // captured at least one of these exact UIDs (prevents stale unrated #23 alongside #24/#25!)
      if (!targetBatch) {
        const recentUnassignedOverlap = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.source !== 'ai_turn') return false
            if (!matchesBatchAccount(b.accountId)) return false
            if (b.roundId !== null) return false
            const batchUpdatedMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
            if (Math.abs(capturedMs - batchUpdatedMs) > this.windowMs) return false
            return b.members.some((m) => incomingUidSet.has(m.uid))
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = recentUnassignedOverlap[0]
      }

      // Priority 4: Merge chunked `save_review` continuation on the EXACT SAME `(platform, roundId)`
      // within `windowMs` when incoming candidates are new (disjoint from already-scored members),
      // so mid-task interjections or 3-5 candidate chunking never split one task into multiple batches!
      if (!targetBatch && roundId) {
        const recentSameRoundChunk = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.roundId !== roundId) return false
            if (!matchesBatchAccount(b.accountId)) return false
            const batchUpdatedMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
            if (Math.abs(capturedMs - batchUpdatedMs) > this.windowMs) return false
            const hasAlreadyScoredOverlap = b.members.some(
              (m) => incomingUidSet.has(m.uid) && m.score !== null
            )
            return !hasAlreadyScoredOverlap
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = recentSameRoundChunk[0]
      }

      if (!targetBatch) {
        targetBatch = {
          batchId: allocateUniqueBatchId(index, platform, capturedAt, activeLive?.batchId),
          platform,
          ...(batchAccountId ? { accountId: batchAccountId } : {}),
          ...(batchAccountLabel ? { accountLabel: batchAccountLabel } : {}),
          jobKey: jobKey ?? activeLive?.jobKey ?? null,
          jobTitle: jobTitle ?? activeLive?.jobTitle ?? null,
          roundId,
          sessionId,
          turnId,
          source: activeLive ? 'ai_turn' : 'review_round',
          createdAt: activeLive?.createdAt ?? capturedAt,
          updatedAt: capturedAt,
          members: []
        }
        index.batches.push(targetBatch)
      } else {
        if (batchAccountId && !targetBatch.accountId) targetBatch.accountId = batchAccountId
        if (batchAccountLabel && !targetBatch.accountLabel) targetBatch.accountLabel = batchAccountLabel
        if (jobKey) targetBatch.jobKey = jobKey
        if (jobTitle) targetBatch.jobTitle = jobTitle
        if (roundId) targetBatch.roundId = roundId
        if (capturedMs >= parseTimestampMs(targetBatch.updatedAt)) {
          targetBatch.updatedAt = capturedAt
        }
      }

      if (isTaskTicketSession(sessionId)) {
        this.ticketBatchIdByPlatform.set(`${sessionId}::${platform}`, targetBatch.batchId)
      }

      if (activeLive) {
        activeLive.batchId = targetBatch.batchId
        if (jobKey) activeLive.jobKey = jobKey
        if (jobTitle) activeLive.jobTitle = jobTitle
        if (roundId) activeLive.roundId = roundId
        if (capturedMs >= parseTimestampMs(activeLive.updatedAt)) {
          activeLive.updatedAt = capturedAt
        }
      }

      for (const cand of input.candidates) {
        const uid = cand.uid.trim()
        const candRoundId = normalizeOptionalString(cand.roundId) ?? roundId
        // Item #573 P0-3: Treat undefined (omitted), null, empty, and whitespace-only jobTitle identically
        // as unattributed (NEVER backfill batch display jobTitle onto individual members!).
        const isUntrustedSource =
          cand.jobTitleSource === 'batch_inferred' || cand.jobTitleSource === 'unattributed'
        const candJobTitle = isUntrustedSource ? null : normalizeOptionalString(cand.jobTitle)
        const candJobKey =
          isUntrustedSource || !candJobTitle ? null : normalizeOptionalString(cand.jobKey)
        const verifiedAtt =
          cand.attachment.kind === 'original_attachment' && cand.attachment.verified === true
        const hasResume = Boolean(cand.hasArchivedOriginalResume)

        const existingIdx = targetBatch.members.findIndex((m) => m.uid === uid)
        const existingMember = existingIdx >= 0 ? targetBatch.members[existingIdx]! : undefined
        const candAccountId =
          normalizeOptionalString(cand.accountId) ??
          normalizeOptionalString(existingMember?.accountId) ??
          normalizeOptionalString(targetBatch.accountId) ??
          batchAccountId
        const candAccountLabel =
          normalizeOptionalString(cand.accountLabel) ??
          normalizeOptionalString(existingMember?.accountLabel) ??
          normalizeOptionalString(targetBatch.accountLabel) ??
          batchAccountLabel
        const resolvedChannel =
          normalizeSourcingChannel(cand.sourcingChannel) ??
          normalizeSourcingChannel(existingMember?.sourcingChannel) ??
          this.lookupSourcingChannel(platform, uid) ??
          inferSourcingChannelFromIdentifier(candRoundId) ??
          null

        const mergedMemberConfirmations = mergeCommunicationConfirmations(
          existingMember?.communicationConfirmations,
          cand.communicationConfirmations,
          { defaultPlatform: platform }
        )
        const mergedMemberHandoff = mergeCandidateHandoffProfile(
          existingMember?.handoffProfile,
          cand.handoffProfile
        )

        const nextMember: CaptureBatchMember = {
          uid,
          capturedAt: existingMember ? existingMember.capturedAt : capturedAt,
          ...(candAccountId ? { accountId: candAccountId } : {}),
          ...(candAccountLabel ? { accountLabel: candAccountLabel } : {}),
          roundId: candRoundId,
          jobKey: candJobKey,
          jobTitle: candJobTitle,
          decision: cand.decision,
          score: cand.score,
          summary: cand.summary,
          evidence: cand.evidence.map((e) => ({ ...e })),
          gaps: [...cand.gaps],
          draftReason: cand.draftReason,
          ...(cand.aiDecision ? { aiDecision: cand.aiDecision } : {}),
          ...(cand.humanVerdict ? { humanVerdict: cand.humanVerdict } : {}),
          ...(cand.calibrationNote !== undefined ? { calibrationNote: cand.calibrationNote } : {}),
          ...(cand.calibrationNoteSource !== undefined
            ? { calibrationNoteSource: cand.calibrationNoteSource }
            : {}),
          ...(mergedMemberConfirmations.length > 0
            ? { communicationConfirmations: mergedMemberConfirmations }
            : {}),
          ...(mergedMemberHandoff ? { handoffProfile: mergedMemberHandoff } : {}),
          ...(resolvedChannel ? { sourcingChannel: resolvedChannel } : {}),
          hasArchivedOriginalResume: existingMember
            ? existingMember.hasArchivedOriginalResume || hasResume
            : hasResume,
          attachmentVerified: existingMember
            ? existingMember.attachmentVerified || verifiedAtt
            : verifiedAtt
        }

        if (existingIdx >= 0) {
          targetBatch.members[existingIdx] = nextMember
        } else {
          targetBatch.members.push(nextMember)
        }
      }

      await this.writeIndex(index)
      this.emitChange({
        batchId: targetBatch.batchId,
        platform,
        activityStage: activeLive?.activityStage ?? null
      })
      return cloneBatchRecord(targetBatch)
    })
  }

  /**
   * Updates HR-edited `decision` / `draftReason` / calibration fields on the matching persisted batch member
   * without touching canonical pushState. Supports `roundId === null` candidates too!
   */
  async updateMemberReview(input: UpdateBatchMemberReviewInput): Promise<boolean> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const uid = input.uid.trim()
      const uidCandidates = new Set(
        [uid, ...(input.aliasUids ?? []).map((u) => u.trim())].filter((u) => u.length > 0)
      )
      if (uidCandidates.size === 0) return false
      const roundId = normalizeOptionalString(input.roundId)
      const targetBatchId = normalizeOptionalString(input.batchId)
      const targetAccountScope =
        input.accountId !== undefined
          ? (normalizeOptionalString(input.accountId) ?? 'default')
          : null
      const matchesAccountScope = (batch: CaptureBatchRecord, member?: CaptureBatchMember): boolean => {
        if (targetAccountScope === null) return true
        const effectiveAcc =
          normalizeOptionalString(member?.accountId) ??
          normalizeOptionalString(batch.accountId) ??
          'default'
        return effectiveAcc === targetAccountScope
      }

      let targetBatch: CaptureBatchRecord | undefined
      if (targetBatchId) {
        targetBatch = index.batches.find(
          (b) => b.batchId === targetBatchId && b.members.some((m) => uidCandidates.has(m.uid))
        )
      }
      if (!targetBatch && roundId) {
        const matching = index.batches
          .filter(
            (b) =>
              (!input.platform || b.platform === input.platform) &&
              b.members.some(
                (m) =>
                  uidCandidates.has(m.uid) &&
                  matchesAccountScope(b, m) &&
                  (m.roundId === roundId || (!m.roundId && b.roundId === roundId))
              )
          )
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = matching[0]
      }
      if (!targetBatch) {
        const fallbackMatching = index.batches
          .filter(
            (b) =>
              (!input.platform || b.platform === input.platform) &&
              b.members.some((m) => uidCandidates.has(m.uid) && matchesAccountScope(b, m))
          )
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = fallbackMatching[0]
      }
      if (!targetBatch) return false

      const member =
        targetBatch.members.find(
          (m) => uidCandidates.has(m.uid) && matchesAccountScope(targetBatch!, m)
        ) ?? targetBatch.members.find((m) => uidCandidates.has(m.uid))
      if (!member) return false

      if (input.aiDecision !== undefined && !member.aiDecision) {
        member.aiDecision = input.aiDecision
      } else if (
        !member.aiDecision &&
        member.decision &&
        (input.humanVerdict !== undefined || input.decision !== undefined)
      ) {
        member.aiDecision = member.decision
      }
      if (input.decision !== undefined) {
        member.decision = input.decision
      }
      if (input.draftReason !== undefined) {
        member.draftReason = input.draftReason
      }
      if (input.humanVerdict !== undefined) {
        member.humanVerdict = input.humanVerdict
      }
      if (input.calibrationNote !== undefined) {
        member.calibrationNote = input.calibrationNote
        if (input.calibrationNoteSource === undefined) {
          member.calibrationNoteSource = null
        }
      }
      if (input.calibrationNoteSource !== undefined) {
        member.calibrationNoteSource = input.calibrationNoteSource
      }
      if (input.communicationConfirmations !== undefined) {
        const mergedConfirmations = mergeCommunicationConfirmations(
          member.communicationConfirmations,
          input.communicationConfirmations,
          { defaultPlatform: targetBatch.platform }
        )
        if (mergedConfirmations.length > 0) {
          member.communicationConfirmations = mergedConfirmations
        }
      }
      if (input.handoffProfile !== undefined) {
        const mergedHandoff = mergeCandidateHandoffProfile(
          member.handoffProfile,
          input.handoffProfile
        )
        if (mergedHandoff) {
          member.handoffProfile = mergedHandoff
        }
      }

      await this.writeIndex(index)
      this.emitChange({ batchId: targetBatch.batchId, platform: targetBatch.platform })
      return true
    })
  }

  /**
   * Builds the full timeline-grouped CaptureBatchListResponse:
   * 1. Reads persisted real (`ai_turn` / `review_round`) batches.
   * 2. Deterministically infers idempotent `legacy_inferred` batches for any TalentPool / RoundStore
   *    candidate not yet present in any real batch (grouped by platform + roundId/__unassigned__,
   *    split whenever consecutive capture timestamps have a gap > 15 minutes).
   * 3. Hydrates every member with canonical profile, canonical original resume metadata, canonical
   *    verified attachment, and canonical Strategy 2 pushState (including exit-code-4 `unknown` lock).
   * 4. Assigns chronological `batchNumber` (1..N, oldest=1, newest=N), `isLatest`, and per-candidate
   *    `occurrenceCount` / `occurrenceIndex`, returning batches sorted newest-first.
   */
  async listCaptureBatches(
    options: {
      includeAllArchived?: boolean
      dedupeMode?: 'latest_wins' | 'all_occurrences'
    } = {}
  ): Promise<CaptureBatchListResponse> {
    const includeAllArchived = options.includeAllArchived ?? false
    const dedupeMode = options.dedupeMode ?? 'latest_wins'
    this.pruneStaleLiveBatches()
    await this.talentPoolStore.ensureHydratedOnce()
    // Drain any in-flight serialized batch writes before taking a consistent snapshot
    await this.writeQueue.catch(() => undefined)

    const loadRounds = async (): Promise<ReviewRoundFile[]> => {
      const roundSummaries = await this.configStore.listRounds().catch(() => [])
      const loaded: ReviewRoundFile[] = []
      for (const summary of roundSummaries) {
        const round = await this.configStore.readRoundIfExists(summary.roundId).catch(() => null)
        if (round) loaded.push(round)
      }
      return loaded
    }

    const [persistedIndex, poolResponse, rounds, pushTransactions] = await Promise.all([
      this.readIndex(),
      this.talentPoolStore.listTalentPool({ foregroundOnly: false }),
      loadRounds(),
      this.configStore.listPushTransactions().catch(() => [] as PushTransaction[])
    ])

    // 1. Build canonical candidate lookup map keyed by `${platform}:${uid}` plus alias resolution
    //    (e.g. Liepin `lp_*` `candidateRef` / `candidateId` / `resumeId` -> canonical `user:*` key)
    const canonicalMap = new Map<string, CanonicalCandidateData>()
    const aliasToCanonicalKey = new Map<string, string>()
    const roundTitleMap = new Map<string, { title: string; key: string }>()

    const registerPoolAlias = (
      platform: PlatformId,
      alias: string | null | undefined,
      canonicalKey: string,
      accountId?: string | null
    ) => {
      const trimmed = alias?.trim()
      if (!trimmed) return
      const aliasKey = toPoolEntryKey(platform, trimmed, accountId)
      if (aliasKey !== canonicalKey && !aliasToCanonicalKey.has(aliasKey)) {
        aliasToCanonicalKey.set(aliasKey, canonicalKey)
      }
    }

    const resolveCanonicalKey = (
      platform: PlatformId,
      uid: string,
      accountId?: string | null
    ): string => {
      const rawKey = toPoolEntryKey(platform, uid, accountId)
      return aliasToCanonicalKey.get(rawKey) ?? rawKey
    }

    // Prioritize entries with full original resumes when registering aliases
    const sortedPoolItems = [...poolResponse.items].sort(
      (a, b) => Number(b.hasOriginalResume) - Number(a.hasOriginalResume)
    )

    for (const entry of sortedPoolItems) {
      const key = toPoolEntryKey(entry.platform, entry.uid, entry.accountId)
      registerPoolAlias(entry.platform, entry.candidateRef, key, entry.accountId)
      registerPoolAlias(entry.platform, entry.candidateId, key, entry.accountId)
      registerPoolAlias(entry.platform, entry.resumeId, key, entry.accountId)
      for (const alias of entry.aliases ?? []) {
        registerPoolAlias(entry.platform, alias, key, entry.accountId)
      }
      const fallbackTs =
        entry.originalResumeArchivedAt ??
        entry.lastEvaluatedAt ??
        entry.updatedAt ??
        entry.firstSeenAt
      const entryPushState: CandidatePushState = entry.latestPushState
        ? { ...entry.latestPushState }
        : {
            status: entry.latestPushStatus ?? 'not_pushed',
            requestId: null,
            batchId: null
          }

      canonicalMap.set(key, {
        uid: entry.uid,
        platform: entry.platform,
        ...(entry.accountId ? { accountId: entry.accountId } : {}),
        ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {}),
        name: entry.name,
        currentTitle: entry.currentTitle ?? undefined,
        company: entry.company ?? undefined,
        salary: entry.salary ?? undefined,
        experienceYears: entry.experienceYears ?? undefined,
        education: entry.education ?? undefined,
        city: entry.city ?? undefined,
        hasArchivedOriginalResume: entry.hasOriginalResume,
        originalResumeSha256: entry.originalResumeSha256 ?? null,
        originalResumeCharCount: entry.originalResumeCharCount ?? null,
        originalResumeArchivedAt: entry.originalResumeArchivedAt ?? null,
        attachment: buildCanonicalAttachmentFromPool(entry),
        onlineResumeExport: buildCanonicalOnlineResumeExportFromPool(entry),
        pushState: entryPushState,
        ...(entry.evaluatedJobTitles?.length
          ? { evaluatedJobTitles: [...entry.evaluatedJobTitles] }
          : {}),
        ...(entry.pushedJobHistory?.length
          ? { pushedJobHistory: entry.pushedJobHistory.map((h) => ({ ...h })) }
          : {}),
        evaluationCount: entry.evaluationCount,
        latestRoundId: entry.latestRoundId ?? null,
        latestJobKey:
          entry.latestJobTitleSource === 'unattributed' ||
          entry.latestJobTitleSource === 'batch_inferred'
            ? null
            : (entry.latestJobKey ?? null),
        latestJobTitle:
          entry.latestJobTitleSource === 'unattributed' ||
          entry.latestJobTitleSource === 'batch_inferred'
            ? null
            : (entry.latestJobTitle ?? null),
        ...(entry.latestJobTitleSource !== undefined
          ? { latestJobTitleSource: entry.latestJobTitleSource }
          : {}),
        latestDecision: entry.latestDecision ?? null,
        latestScore: entry.latestScore ?? null,
        latestSummary: entry.latestSummary ?? null,
        latestEvidence: entry.latestEvidence ? entry.latestEvidence.map((e) => ({ ...e })) : [],
        latestGaps: entry.latestGaps ? [...entry.latestGaps] : [],
        latestDraftReason: entry.latestDraftReason ?? null,
        latestAiDecision: entry.latestAiDecision ?? null,
        latestHumanVerdict: entry.latestHumanVerdict ?? null,
        latestCalibrationNote: entry.latestCalibrationNote ?? null,
        latestCalibrationNoteSource: entry.latestCalibrationNoteSource ?? null,
        ...(entry.communicationConfirmations?.length
          ? {
              communicationConfirmations: entry.communicationConfirmations.map((c) => ({ ...c }))
            }
          : {}),
        ...(entry.handoffProfile ? { handoffProfile: { ...entry.handoffProfile } } : {}),
        sourcingChannel:
          normalizeSourcingChannel(entry.sourcingChannel) ??
          inferSourcingChannelFromIdentifier(entry.latestRoundId) ??
          null,
        ...(entry.greeted ? { greeted: true } : {}),
        ...(entry.greetedAt ? { greetedAt: entry.greetedAt } : {}),
        ...(entry.greetedAccountId ? { greetedAccountId: entry.greetedAccountId } : {}),
        ...(entry.greetedAccountLabel ? { greetedAccountLabel: entry.greetedAccountLabel } : {}),
        ...(entry.phoneHash ? { phoneHash: entry.phoneHash } : {}),
        ...(entry.emailHash ? { emailHash: entry.emailHash } : {}),
        fallbackCapturedAt: fallbackTs
      })
    }

    // Merge all RoundStore candidates (ensures canonical pushState + attachment + any round-only candidates)
    const sortedRoundsOldestFirst = [...rounds].sort(
      (a, b) => parseTimestampMs(a.updatedAt) - parseTimestampMs(b.updatedAt)
    )
    for (const round of sortedRoundsOldestFirst) {
      roundTitleMap.set(round.roundId, {
        title: round.jobContext.title,
        key: round.jobContext.key
      })
      const roundHasExplicitCandJob = round.candidates.some(
        (c) =>
          Object.prototype.hasOwnProperty.call(c, 'jobTitle') ||
          Object.prototype.hasOwnProperty.call(c, 'jobKey') ||
          Object.prototype.hasOwnProperty.call(c, 'jobTitleSource')
      )
      for (const cand of round.candidates) {
        const platform = cand.platform ?? round.platform
        const candAccountId = normalizeOptionalString(cand.accountId) ?? null
        const key = resolveCanonicalKey(platform, cand.uid, candAccountId)
        const existing = canonicalMap.get(key)
        const hasOwnJobTitle = Object.prototype.hasOwnProperty.call(cand, 'jobTitle')
        const hasOwnJobKey = Object.prototype.hasOwnProperty.call(cand, 'jobKey')
        const isExplicitUntrusted =
          cand.jobTitleSource === 'batch_inferred' || cand.jobTitleSource === 'unattributed'
        const cleanCandTitle = isExplicitUntrusted ? null : normalizeOptionalString(cand.jobTitle)
        const cleanCandKey =
          isExplicitUntrusted || !cleanCandTitle ? null : normalizeOptionalString(cand.jobKey)
        let resolvedRoundCandJobTitle: string | null
        let resolvedRoundCandJobKey: string | null
        let resolvedRoundCandJobSource: 'candidate' | 'unattributed'
        if (cleanCandTitle) {
          resolvedRoundCandJobTitle = cleanCandTitle
          resolvedRoundCandJobKey =
            cleanCandKey ??
            (hasOwnJobKey && cand.jobKey === null ? null : normalizeOptionalString(round.jobContext.key))
          resolvedRoundCandJobSource = 'candidate'
        } else if (
          isExplicitUntrusted ||
          hasOwnJobTitle ||
          (hasOwnJobKey && cand.jobKey === null) ||
          roundHasExplicitCandJob
        ) {
          resolvedRoundCandJobTitle = null
          resolvedRoundCandJobKey = null
          resolvedRoundCandJobSource = 'unattributed'
        } else {
          resolvedRoundCandJobTitle = normalizeOptionalString(round.jobContext.title)
          resolvedRoundCandJobKey = resolvedRoundCandJobTitle
            ? normalizeOptionalString(round.jobContext.key)
            : null
          resolvedRoundCandJobSource = resolvedRoundCandJobTitle ? 'candidate' : 'unattributed'
        }

        if (existing) {
          existing.pushState = mergeCanonicalPushState(existing.pushState, cand.pushState)
          existing.attachment = mergeCanonicalAttachment(existing.attachment, cand.attachment)
          existing.onlineResumeExport = mergeCanonicalOnlineResumeExport(
            existing.onlineResumeExport,
            cand.onlineResumeExport
          )
          existing.name = existing.name || cand.name
          existing.currentTitle = existing.currentTitle ?? cand.currentTitle
          existing.company = existing.company ?? cand.company
          existing.salary = existing.salary ?? cand.salary
          existing.experienceYears = existing.experienceYears ?? cand.experienceYears
          existing.education = existing.education ?? cand.education
          existing.city = existing.city ?? cand.city
          existing.hasArchivedOriginalResume =
            existing.hasArchivedOriginalResume || Boolean(cand.hasArchivedOriginalResume)
          existing.originalResumeSha256 =
            existing.originalResumeSha256 ?? cand.originalResumeSha256 ?? null
          existing.originalResumeCharCount =
            existing.originalResumeCharCount ?? cand.originalResumeCharCount ?? null
          existing.originalResumeArchivedAt =
            existing.originalResumeArchivedAt ?? cand.originalResumeArchivedAt ?? null
          const isSameRound = existing.latestRoundId === round.roundId
          if (!existing.latestRoundId) {
            existing.latestRoundId = round.roundId
            existing.latestJobKey = resolvedRoundCandJobKey
            existing.latestJobTitle = resolvedRoundCandJobTitle
            existing.latestJobTitleSource = resolvedRoundCandJobSource
            existing.latestDecision = cand.decision
            existing.latestScore = cand.score
            existing.latestSummary = cand.summary
            existing.latestEvidence = cand.evidence.map((e) => ({ ...e }))
            existing.latestGaps = [...cand.gaps]
            existing.latestDraftReason = cand.draftReason
            existing.latestAiDecision = cand.aiDecision ?? null
            existing.latestHumanVerdict = cand.humanVerdict ?? null
            existing.latestCalibrationNote = cand.calibrationNote ?? null
            existing.latestCalibrationNoteSource =
              cand.calibrationNote !== undefined ? (cand.calibrationNoteSource ?? null) : null
          } else if (isSameRound) {
            if (cand.aiDecision) existing.latestAiDecision = cand.aiDecision
            if (cand.humanVerdict) existing.latestHumanVerdict = cand.humanVerdict
            if (cand.calibrationNote !== undefined) {
              existing.latestCalibrationNote = cand.calibrationNote
              existing.latestCalibrationNoteSource = cand.calibrationNoteSource ?? null
            }
          }
          if (cand.communicationConfirmations?.length) {
            const merged = mergeCommunicationConfirmations(
              existing.communicationConfirmations,
              cand.communicationConfirmations,
              { defaultPlatform: platform }
            )
            if (merged.length > 0) existing.communicationConfirmations = merged
          }
          if (cand.handoffProfile) {
            const mergedHandoff = mergeCandidateHandoffProfile(
              existing.handoffProfile,
              cand.handoffProfile
            )
            if (mergedHandoff) existing.handoffProfile = mergedHandoff
          }
          if (!existing.sourcingChannel) {
            existing.sourcingChannel =
              normalizeSourcingChannel(cand.sourcingChannel) ??
              inferSourcingChannelFromIdentifier(round.roundId) ??
              null
          }
        } else {
          canonicalMap.set(key, {
            uid: cand.uid,
            platform,
            ...(candAccountId ? { accountId: candAccountId } : {}),
            ...(cand.accountLabel ? { accountLabel: cand.accountLabel } : {}),
            name: cand.name,
            currentTitle: cand.currentTitle,
            company: cand.company,
            salary: cand.salary,
            experienceYears: cand.experienceYears,
            education: cand.education,
            city: cand.city,
            hasArchivedOriginalResume: Boolean(cand.hasArchivedOriginalResume),
            originalResumeSha256: cand.originalResumeSha256 ?? null,
            originalResumeCharCount: cand.originalResumeCharCount ?? null,
            originalResumeArchivedAt: cand.originalResumeArchivedAt ?? null,
            attachment: { ...cand.attachment },
            ...(cand.onlineResumeExport ? { onlineResumeExport: { ...cand.onlineResumeExport } } : {}),
            pushState: { ...cand.pushState },
            evaluationCount: cand.evaluationCount ?? 1,
            latestRoundId: cand.roundId ?? round.roundId,
            latestJobKey: resolvedRoundCandJobKey,
            latestJobTitle: resolvedRoundCandJobTitle,
            latestJobTitleSource: resolvedRoundCandJobSource,
            latestDecision: cand.decision,
            latestScore: cand.score,
            latestSummary: cand.summary,
            latestEvidence: cand.evidence.map((e) => ({ ...e })),
            latestGaps: [...cand.gaps],
            latestDraftReason: cand.draftReason,
            latestAiDecision: cand.aiDecision ?? null,
            latestHumanVerdict: cand.humanVerdict ?? null,
            latestCalibrationNote: cand.calibrationNote ?? null,
            latestCalibrationNoteSource:
              cand.calibrationNote !== undefined ? (cand.calibrationNoteSource ?? null) : null,
            ...(cand.communicationConfirmations?.length
              ? {
                  communicationConfirmations: mergeCommunicationConfirmations(
                    undefined,
                    cand.communicationConfirmations,
                    { defaultPlatform: platform }
                  )
                }
              : {}),
            ...(cand.handoffProfile
              ? { handoffProfile: mergeCandidateHandoffProfile(undefined, cand.handoffProfile) }
              : {}),
            sourcingChannel:
              normalizeSourcingChannel(cand.sourcingChannel) ??
              inferSourcingChannelFromIdentifier(round.roundId) ??
              null,
            fallbackCapturedAt: cand.originalResumeArchivedAt ?? round.updatedAt
          })
        }
      }
    }

    // Merge authoritative PushTransactions so exit-code-4 `unknown` and `succeeded` NEVER drift,
    // while strictly preserving push-time `(jobTitle, jobKey, accountId, roundId)` attribution!
    for (const tx of pushTransactions) {
      const txStatus: CandidatePushStatus =
        tx.status === 'pending' ? 'pushing' : tx.status
      const txPushedAt = extractGenuineTransactionPushTimestamp(tx)
      const txSourceJobTitle =
        normalizeOptionalString(tx.sourceJobTitle) ??
        normalizeOptionalString(tx.batchContextSnapshot?.title) ??
        normalizeOptionalString(tx.recommendedJobTitle)
      const txSourceJobKey =
        normalizeOptionalString(tx.effectiveJobContextKey) ??
        normalizeOptionalString(tx.batchContextSnapshot?.key) ??
        normalizeOptionalString(tx.autoPushJobKey)
      const txAccountId = normalizeOptionalString(tx.accountId)
      const txRoundId = normalizeOptionalString(tx.roundId)
      const txPushState: CandidatePushState = {
        status: txStatus,
        requestId: tx.requestId,
        batchId: tx.batchId,
        ...(txPushedAt ? { pushedAt: txPushedAt } : {}),
        reconciledAt: tx.reconciledAt,
        lastError: tx.lastError,
        ...(tx.pushMode ? { pushMode: tx.pushMode } : {}),
        ...(tx.pushMode === 'auto' && txStatus === 'succeeded'
          ? { autoPushedAt: txPushedAt ?? tx.updatedAt }
          : {}),
        ...(tx.pushMode === 'auto' && txStatus === 'failed'
          ? {
              autoPushAttemptedAt: tx.updatedAt,
              autoPushError: tx.lastError
            }
          : {}),
        ...(txSourceJobTitle ? { pushedJobTitle: txSourceJobTitle } : {}),
        ...(txSourceJobKey ? { pushedJobKey: txSourceJobKey } : {}),
        ...(txAccountId ? { pushedAccountId: txAccountId } : {}),
        ...(txRoundId ? { pushedRoundId: txRoundId } : {})
      }
      const applyTxToCanonicalEntry = (entry: CanonicalCandidateData) => {
        entry.pushState = mergeCanonicalPushState(entry.pushState, txPushState)
        if (txStatus === 'succeeded' && tx.batchId?.trim()) {
          const hist = entry.pushedJobHistory ?? []
          if (!hist.some((h) => h.batchId === tx.batchId!.trim())) {
            hist.push({
              batchId: tx.batchId.trim(),
              jobTitle: txSourceJobTitle,
              jobKey: txSourceJobKey,
              accountId: txAccountId ?? entry.accountId ?? null,
              roundId: txRoundId,
              pushedAt: txPushedAt
            })
            entry.pushedJobHistory = hist
          }
        }
      }
      for (const uid of tx.candidateUids) {
        const exactRoundMatches: CanonicalCandidateData[] = []
        for (const entry of canonicalMap.values()) {
          if (entry.platform !== tx.platform) continue
          if (entry.latestRoundId !== tx.roundId) continue
          if (
            txAccountId &&
            entry.accountId?.trim() &&
            normalizeAccountScopeId(entry.accountId) !== normalizeAccountScopeId(txAccountId)
          ) {
            continue
          }
          const entryKey = resolveCanonicalKey(entry.platform, entry.uid, entry.accountId)
          const txKeyForEntry = resolveCanonicalKey(tx.platform, uid, entry.accountId)
          if (entry.uid === uid || entryKey === txKeyForEntry) {
            exactRoundMatches.push(entry)
          }
        }
        if (exactRoundMatches.length > 0) {
          for (const entry of exactRoundMatches) {
            applyTxToCanonicalEntry(entry)
          }
          continue
        }
        const key = resolveCanonicalKey(tx.platform, uid, txAccountId)
        const existing = canonicalMap.get(key)
        if (existing) {
          applyTxToCanonicalEntry(existing)
        }
      }
    }

    // 2. Collect real persisted batches, merge live running batches (including 0-candidate live batches),
    //    and track which canonical candidates are covered
    const realBatches: CaptureBatchRecord[] = persistedIndex.batches
      .filter((b) => b.members.length > 0)
      .map(cloneBatchRecord)
    const liveByBatchId = new Map<string, LiveBatchState>()
    const sameAccountScope = (a?: string | null, b?: string | null): boolean =>
      (normalizeOptionalString(a) ?? 'default') === (normalizeOptionalString(b) ?? 'default')
    for (const live of this.liveBatches.values()) {
      const existingReal = realBatches.find(
        (b) =>
          b.batchId === live.batchId ||
          (isTaskTicketSession(live.sessionId) &&
            b.platform === live.platform &&
            sameAccountScope(b.accountId, live.accountId) &&
            b.sessionId === live.sessionId &&
            (!live.roundId || !b.roundId || b.roundId === live.roundId)) ||
          (b.platform === live.platform &&
            sameAccountScope(b.accountId, live.accountId) &&
            b.turnId === live.turnId &&
            (b.sessionId ?? '__default__') === live.sessionId)
      )
      if (existingReal) {
        liveByBatchId.set(existingReal.batchId, live)
        if (!existingReal.accountId && live.accountId) existingReal.accountId = live.accountId
        if (!existingReal.accountLabel && live.accountLabel) existingReal.accountLabel = live.accountLabel
        if (!existingReal.jobKey && live.jobKey) existingReal.jobKey = live.jobKey
        if (!existingReal.jobTitle && live.jobTitle) existingReal.jobTitle = live.jobTitle
        if (!existingReal.roundId && live.roundId) existingReal.roundId = live.roundId
        if (parseTimestampMs(live.updatedAt) > parseTimestampMs(existingReal.updatedAt)) {
          existingReal.updatedAt = live.updatedAt
        }
      } else {
        liveByBatchId.set(live.batchId, live)
        realBatches.push({
          batchId: live.batchId,
          platform: live.platform,
          ...(live.accountId ? { accountId: live.accountId } : {}),
          ...(live.accountLabel ? { accountLabel: live.accountLabel } : {}),
          jobKey: live.jobKey,
          jobTitle: live.jobTitle,
          roundId: live.roundId,
          sessionId: live.sessionId,
          turnId: live.turnId,
          source: 'ai_turn',
          createdAt: live.createdAt,
          updatedAt: live.updatedAt,
          members: []
        })
      }
    }

    const coveredCanonicalKeys = new Set<string>()
    for (const batch of realBatches) {
      for (const member of batch.members) {
        coveredCanonicalKeys.add(
          resolveCanonicalKey(batch.platform, member.uid, member.accountId ?? batch.accountId)
        )
      }
    }

    // 3. Deterministically backfill `legacy_inferred` batches for uncovered canonical candidates
    const uncoveredGroups = new Map<
      string,
      {
        platform: PlatformId
        accountId: string | null
        accountLabel: string | null
        roundKey: string
        items: CanonicalCandidateData[]
      }
    >()
    for (const [key, canonical] of canonicalMap.entries()) {
      if (coveredCanonicalKeys.has(key)) continue
      if (
        !includeAllArchived &&
        !isVisibleInCalibrationWorkbench({
          greeted: canonical.greeted,
          greetedAt: canonical.greetedAt,
          sourcingChannel: canonical.sourcingChannel,
          attachment: canonical.attachment,
          humanVerdict: canonical.latestHumanVerdict,
          pushState: canonical.pushState
        })
      ) {
        continue
      }
      const roundKey = normalizeOptionalString(canonical.latestRoundId) ?? '__unassigned__'
      const canonicalAccScope = normalizeOptionalString(canonical.accountId) ?? 'default'
      const groupKey = `${canonical.platform}::${canonicalAccScope}::${roundKey}`
      const group = uncoveredGroups.get(groupKey)
      if (group) {
        group.items.push(canonical)
        if (!group.accountLabel && canonical.accountLabel) {
          group.accountLabel = canonical.accountLabel
        }
      } else {
        uncoveredGroups.set(groupKey, {
          platform: canonical.platform,
          accountId: normalizeOptionalString(canonical.accountId) ?? null,
          accountLabel: normalizeOptionalString(canonical.accountLabel) ?? null,
          roundKey,
          items: [canonical]
        })
      }
    }

    const legacyBatches: CaptureBatchRecord[] = []
    for (const group of uncoveredGroups.values()) {
      const sortedItems = [...group.items].sort((a, b) => {
        const diff = parseTimestampMs(a.fallbackCapturedAt) - parseTimestampMs(b.fallbackCapturedAt)
        if (diff !== 0) return diff
        return a.uid.localeCompare(b.uid)
      })

      const buckets: CanonicalCandidateData[][] = []
      let currentBucket: CanonicalCandidateData[] = []
      let prevMs: number | null = null

      for (const item of sortedItems) {
        const itemMs = parseTimestampMs(item.fallbackCapturedAt)
        if (
          currentBucket.length > 0 &&
          prevMs !== null &&
          itemMs - prevMs > this.windowMs
        ) {
          buckets.push(currentBucket)
          currentBucket = [item]
        } else {
          currentBucket.push(item)
        }
        prevMs = itemMs
      }
      if (currentBucket.length > 0) {
        buckets.push(currentBucket)
      }

      for (const bucket of buckets) {
        const firstTs = bucket[0]!.fallbackCapturedAt
        const lastTs = bucket[bucket.length - 1]!.fallbackCapturedAt
        const bucketStartMs = parseTimestampMs(firstTs)
        const roundId = group.roundKey === '__unassigned__' ? null : group.roundKey
        const roundMeta = roundId ? roundTitleMap.get(roundId) : undefined

        // Determine representative jobTitle for the bucket
        const jobCounts = new Map<string, number>()
        for (const item of bucket) {
          const jt = normalizeOptionalString(item.latestJobTitle)
          if (jt) jobCounts.set(jt, (jobCounts.get(jt) ?? 0) + 1)
        }
        const topJobTitle =
          roundMeta?.title ??
          [...jobCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ??
          null
        const topJobKey =
          roundMeta?.key ??
          bucket.find((item) => normalizeOptionalString(item.latestJobKey))?.latestJobKey ??
          null

        const members: CaptureBatchMember[] = bucket.map((item) => ({
          uid: item.uid,
          capturedAt: item.fallbackCapturedAt,
          roundId: roundId,
          // Item #573 P0-7: NEVER backfill bucket-majority topJobTitle/topJobKey onto members missing own attribution
          jobKey: normalizeOptionalString(item.latestJobKey),
          jobTitle: normalizeOptionalString(item.latestJobTitle),
          decision: item.latestDecision,
          score: item.latestScore,
          summary: item.latestSummary,
          evidence: item.latestEvidence.map((e) => ({ ...e })),
          gaps: [...item.latestGaps],
          draftReason: item.latestDraftReason,
          ...(item.latestAiDecision ? { aiDecision: item.latestAiDecision } : {}),
          ...(item.latestHumanVerdict ? { humanVerdict: item.latestHumanVerdict } : {}),
          ...(item.latestCalibrationNote != null
            ? { calibrationNote: item.latestCalibrationNote }
            : {}),
          ...(item.latestCalibrationNoteSource != null
            ? { calibrationNoteSource: item.latestCalibrationNoteSource }
            : {}),
          ...(item.communicationConfirmations?.length
            ? {
                communicationConfirmations: item.communicationConfirmations.map((c) => ({ ...c }))
              }
            : {}),
          ...(item.handoffProfile ? { handoffProfile: { ...item.handoffProfile } } : {}),
          ...(item.sourcingChannel ? { sourcingChannel: item.sourcingChannel } : {}),
          ...(item.greeted ? { greeted: true } : {}),
          ...(item.greetedAt ? { greetedAt: item.greetedAt } : {}),
          ...(item.accountId ? { accountId: item.accountId } : {}),
          ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
          hasArchivedOriginalResume: item.hasArchivedOriginalResume,
          attachmentVerified: item.attachment.kind === 'original_attachment' && item.attachment.verified
        }))

        const legacyScopeKey =
          group.accountId && group.accountId !== 'default'
            ? `${group.accountId}:${group.roundKey}`
            : group.roundKey
        legacyBatches.push({
          batchId: buildDeterministicLegacyBatchId(group.platform, legacyScopeKey, bucketStartMs),
          platform: group.platform,
          ...(group.accountId ? { accountId: group.accountId } : {}),
          ...(group.accountLabel ? { accountLabel: group.accountLabel } : {}),
          jobKey: topJobKey,
          jobTitle: topJobTitle,
          roundId,
          sessionId: null,
          turnId: null,
          source: 'legacy_inferred',
          createdAt: firstTs,
          updatedAt: lastTs,
          members
        })
      }
    }

    // 4. Combine & sort oldest-first to compute chronological `batchNumber` (1..N) and occurrence counts
    // Keep active `'running'` batches at the end of chronological order so reversing places them at the TOP
    // with the highest `batchNumber === N` and `isLatest === true`.
    const { index: dedupedCombinedIndex } = deduplicateBatchIds({
      schemaVersion: 1,
      updatedAt: persistedIndex.updatedAt,
      batches: [...realBatches, ...legacyBatches]
    })
    const allBatchesChronological = dedupedCombinedIndex.batches.sort((a, b) => {
      const aRunning = liveByBatchId.has(a.batchId) ? 1 : 0
      const bRunning = liveByBatchId.has(b.batchId) ? 1 : 0
      if (aRunning !== bRunning) return aRunning - bRunning
      const updatedDiff = parseTimestampMs(a.updatedAt) - parseTimestampMs(b.updatedAt)
      if (updatedDiff !== 0) return updatedDiff
      const createdDiff = parseTimestampMs(a.createdAt) - parseTimestampMs(b.createdAt)
      if (createdDiff !== 0) return createdDiff
      return a.batchId.localeCompare(b.batchId)
    })

    const totalOccurrences = new Map<string, number>()
    const occurrenceBatchIndices = new Map<string, number[]>()
    const mergedProvenanceByKey = new Map<
      string,
      {
        greeted: boolean
        greetedAt: string | null
        hasArchivedOriginalResume: boolean
        attachmentVerified: boolean
        sourcingChannel: SourcingChannel | null
        humanVerdict: HumanCalibrationVerdict | undefined
        calibrationNote: string | null | undefined
        calibrationNoteSource: CalibrationNoteSource | null | undefined
        calibrationRoundId: string | null
        calibrationJobTitle: string | null
        communicationConfirmations?: CommunicationConfirmation[]
        handoffProfile?: CandidateHandoffProfile
      }
    >()

    // Pre-collapse intra-batch alias duplicates and track chronological occurrences per canonical key
    const collapsedBatches = allBatchesChronological.map((batch, idx) => {
      const mergedMembersByKey = new Map<string, CaptureBatchMember>()
      const memberOrder: string[] = []
      for (const member of batch.members) {
        const key = resolveCanonicalKey(
          batch.platform,
          member.uid,
          member.accountId ?? batch.accountId
        )
        const prev = mergedMembersByKey.get(key)
        if (!prev) {
          memberOrder.push(key)
          mergedMembersByKey.set(key, member)
        } else {
          const prevRated = prev.score !== null || prev.evidence.length > 0
          const curRated = member.score !== null || member.evidence.length > 0
          const primary = curRated && !prevRated ? member : prev
          const secondary = primary === member ? prev : member
          const mergedDupConfirmations = mergeCommunicationConfirmations(
            secondary.communicationConfirmations,
            primary.communicationConfirmations,
            { defaultPlatform: batch.platform }
          )
          const mergedDupHandoff = mergeCandidateHandoffProfile(
            secondary.handoffProfile,
            primary.handoffProfile
          )
          mergedMembersByKey.set(key, {
            ...secondary,
            ...primary,
            capturedAt:
              parseTimestampMs(member.capturedAt) >= parseTimestampMs(prev.capturedAt)
                ? member.capturedAt
                : prev.capturedAt,
            roundId: primary.roundId ?? secondary.roundId,
            jobKey: primary.jobKey ?? secondary.jobKey,
            jobTitle: primary.jobTitle ?? secondary.jobTitle,
            evidence: primary.evidence.length > 0 ? primary.evidence : secondary.evidence,
            gaps: primary.gaps.length > 0 ? primary.gaps : secondary.gaps,
            ...(mergedDupConfirmations.length > 0
              ? { communicationConfirmations: mergedDupConfirmations }
              : {}),
            ...(mergedDupHandoff ? { handoffProfile: mergedDupHandoff } : {}),
            sourcingChannel: primary.sourcingChannel ?? secondary.sourcingChannel,
            ...(prev.greeted || member.greeted ? { greeted: true } : {}),
            ...(prev.greetedAt ?? member.greetedAt
              ? { greetedAt: prev.greetedAt ?? member.greetedAt ?? null }
              : {}),
            hasArchivedOriginalResume:
              prev.hasArchivedOriginalResume || member.hasArchivedOriginalResume,
            attachmentVerified: prev.attachmentVerified || member.attachmentVerified
          })
        }
      }

      for (const key of memberOrder) {
        const member = mergedMembersByKey.get(key)!
        totalOccurrences.set(key, (totalOccurrences.get(key) ?? 0) + 1)
        const idxList = occurrenceBatchIndices.get(key)
        if (idxList) idxList.push(idx)
        else occurrenceBatchIndices.set(key, [idx])

        const prevProv = mergedProvenanceByKey.get(key)
        const memberChannel = normalizeSourcingChannel(member.sourcingChannel)
        const memberVerdict =
          member.humanVerdict && member.humanVerdict !== 'unreviewed'
            ? member.humanVerdict
            : undefined
        if (!prevProv) {
          mergedProvenanceByKey.set(key, {
            greeted: Boolean(member.greeted || member.greetedAt),
            greetedAt: member.greetedAt ?? null,
            hasArchivedOriginalResume: Boolean(member.hasArchivedOriginalResume),
            attachmentVerified: Boolean(member.attachmentVerified),
            sourcingChannel: memberChannel,
            humanVerdict: memberVerdict,
            calibrationNote: member.calibrationNote,
            calibrationNoteSource:
              member.calibrationNote !== undefined ? (member.calibrationNoteSource ?? null) : undefined,
            calibrationRoundId: normalizeOptionalString(member.roundId) ?? normalizeOptionalString(batch.roundId),
            calibrationJobTitle: normalizeOptionalString(member.jobTitle),
            ...(member.communicationConfirmations?.length
              ? {
                  communicationConfirmations: member.communicationConfirmations.map((c) => ({
                    ...c
                  }))
                }
              : {}),
            ...(member.handoffProfile ? { handoffProfile: { ...member.handoffProfile } } : {})
          })
        } else {
          prevProv.greeted = prevProv.greeted || Boolean(member.greeted || member.greetedAt)
          prevProv.greetedAt = prevProv.greetedAt ?? member.greetedAt ?? null
          prevProv.hasArchivedOriginalResume =
            prevProv.hasArchivedOriginalResume || Boolean(member.hasArchivedOriginalResume)
          prevProv.attachmentVerified =
            prevProv.attachmentVerified || Boolean(member.attachmentVerified)
          if (memberChannel) {
            prevProv.sourcingChannel = mergeSourcingChannel(prevProv.sourcingChannel, memberChannel, false)
          }
          if (memberVerdict || member.calibrationNote !== undefined) {
            prevProv.humanVerdict = memberVerdict ?? prevProv.humanVerdict
            if (member.calibrationNote !== undefined) {
              prevProv.calibrationNote = member.calibrationNote
              prevProv.calibrationNoteSource = member.calibrationNoteSource ?? null
            }
            prevProv.calibrationRoundId =
              normalizeOptionalString(member.roundId) ?? normalizeOptionalString(batch.roundId)
            prevProv.calibrationJobTitle = normalizeOptionalString(member.jobTitle)
          }
          if (member.communicationConfirmations?.length) {
            prevProv.communicationConfirmations = mergeCommunicationConfirmations(
              prevProv.communicationConfirmations,
              member.communicationConfirmations,
              { defaultPlatform: batch.platform }
            )
          }
          if (member.handoffProfile) {
            prevProv.handoffProfile = mergeCandidateHandoffProfile(
              prevProv.handoffProfile,
              member.handoffProfile
            )
          }
        }
      }

      return { batch, memberOrder, mergedMembersByKey }
    })

    const runningOccurrenceIndex = new Map<string, number>()
    const rawHydratedViews: CaptureBatchView[] = []

    for (let idx = 0; idx < collapsedBatches.length; idx += 1) {
      const { batch, memberOrder, mergedMembersByKey } = collapsedBatches[idx]!
      const isRunning = liveByBatchId.has(batch.batchId)
      const visibleKeys =
        dedupeMode === 'latest_wins'
          ? memberOrder.filter((key) => {
              const occs = occurrenceBatchIndices.get(key)
              return !occs || occs[occs.length - 1] === idx
            })
          : memberOrder

      if (dedupeMode === 'latest_wins' && visibleKeys.length === 0 && !isRunning) {
        continue
      }

      const rawBatchNumber = idx + 1
      const candidates: ReviewCandidate[] = visibleKeys.map((key) => {
        const member = mergedMembersByKey.get(key)!
        const canonical = canonicalMap.get(key)
        const prov = dedupeMode === 'latest_wins' ? mergedProvenanceByKey.get(key) : undefined
        const occIndices = occurrenceBatchIndices.get(key) ?? [idx]
        const occCount = totalOccurrences.get(key) ?? 1
        const nextOccIdx =
          dedupeMode === 'latest_wins'
            ? occCount
            : (runningOccurrenceIndex.get(key) ?? 0) + 1
        if (dedupeMode !== 'latest_wins') {
          runningOccurrenceIndex.set(key, nextOccIdx)
        }
        const priorBatchNumbers =
          occIndices.length > 1 ? occIndices.slice(0, -1).map((i) => i + 1) : undefined

        const resolvedUid = canonical?.uid ?? member.uid
        const hasOriginalResume =
          (canonical?.hasArchivedOriginalResume ?? false) ||
          member.hasArchivedOriginalResume ||
          Boolean(prov?.hasArchivedOriginalResume)
        const attachmentVerifiedFlag =
          member.attachmentVerified || Boolean(prov?.attachmentVerified)
        const attachment: CandidateAttachment = canonical?.attachment
          ? { ...canonical.attachment }
          : {
              kind: attachmentVerifiedFlag ? 'original_attachment' : 'none',
              verified: attachmentVerifiedFlag,
              localPath: null,
              sha256: null,
              filename: null
            }
        const memberUnscored = member.score === null && member.evidence.length === 0
        const memberHasOwnCalibration = Boolean(
          (member.humanVerdict && member.humanVerdict !== 'unreviewed') ||
            member.calibrationNote !== undefined
        )
        const inheritCanonicalReview =
          memberUnscored &&
          !memberHasOwnCalibration &&
          Boolean(
            canonical &&
              (canonical.latestScore !== null || canonical.latestEvidence.length > 0)
          )
        const isUnscored = memberUnscored && !inheritCanonicalReview
        const defaultSummary =
          attachment.verified && !hasOriginalResume
            ? '已归档本人附件原件（待 AI 评分）'
            : hasOriginalResume
              ? '已归档在线简历（待 AI 评分）'
              : '已归档留痕候选人'

        // Item #573 P0-3 & P1-5: ATOMIC SAME-RECORD ATTRIBUTION!
        // Never stitch canonical's newer-round jobTitle/jobKey/calibrationNoteSource onto an older/separate member's
        // calibrationNote, and never inherit provenance calibration across different rounds or jobs.
        const memberJobTitle = normalizeOptionalString(member.jobTitle)
        const memberJobKey = memberJobTitle ? normalizeOptionalString(member.jobKey) : null
        const memberRoundId =
          normalizeOptionalString(member.roundId) ?? normalizeOptionalString(batch.roundId)
        const canonicalHasTrustedJob = Boolean(
          canonical &&
            canonical.latestJobTitleSource !== 'unattributed' &&
            canonical.latestJobTitleSource !== 'batch_inferred' &&
            normalizeOptionalString(canonical.latestJobTitle)
        )
        const canonicalJobTitle = canonicalHasTrustedJob
          ? normalizeOptionalString(canonical?.latestJobTitle)
          : null
        const canonicalJobKey = canonicalJobTitle
          ? normalizeOptionalString(canonical?.latestJobKey)
          : null

        const provMatchesMemberContext = Boolean(
          prov &&
            (!prov.calibrationRoundId || !memberRoundId || prov.calibrationRoundId === memberRoundId) &&
            (!prov.calibrationJobTitle ||
              !memberJobTitle ||
              prov.calibrationJobTitle.trim().toLowerCase() === memberJobTitle.trim().toLowerCase()) &&
            Boolean(memberJobTitle) === Boolean(prov.calibrationJobTitle)
        )

        const sameRoundAsCanonical = Boolean(
          canonical &&
            memberRoundId &&
            canonical.latestRoundId &&
            canonical.latestRoundId === memberRoundId
        )

        let ownMemberJobTitle: string | null
        let ownMemberJobKey: string | null
        let resolvedAiDecision: CandidateDecision | undefined
        let resolvedHumanVerdict: HumanCalibrationVerdict | undefined
        let resolvedCalibrationNote: string | null | undefined
        let resolvedCalibrationNoteSource: CalibrationNoteSource | null

        if (inheritCanonicalReview && canonical) {
          ownMemberJobTitle = canonicalJobTitle
          ownMemberJobKey = canonicalJobKey
          resolvedAiDecision = canonical.latestAiDecision ?? undefined
          resolvedHumanVerdict = canonical.latestHumanVerdict ?? undefined
          resolvedCalibrationNote = canonical.latestCalibrationNote
          resolvedCalibrationNoteSource =
            canonical.latestCalibrationNote !== undefined
              ? (canonical.latestCalibrationNoteSource ?? null)
              : null
        } else {
          // Member owns its own evaluation/calibration record — NEVER backfill canonical's newer-round jobTitle
          // or noteSource! Only allow reading the exact same round's trusted canonical job attribution (for legacy
          // callers that recorded a ReviewRoundFile without per-candidate jobTitle before calling recordReviewBatch).
          ownMemberJobTitle = memberJobTitle ?? (sameRoundAsCanonical ? canonicalJobTitle : null)
          ownMemberJobKey = memberJobTitle
            ? memberJobKey
            : sameRoundAsCanonical
              ? canonicalJobKey
              : null
          resolvedAiDecision = member.aiDecision ?? undefined
          if (memberHasOwnCalibration) {
            resolvedHumanVerdict = member.humanVerdict ?? undefined
            resolvedCalibrationNote = member.calibrationNote
            resolvedCalibrationNoteSource =
              member.calibrationNote !== undefined ? (member.calibrationNoteSource ?? null) : null
          } else if (provMatchesMemberContext && prov) {
            resolvedHumanVerdict = prov.humanVerdict ?? member.humanVerdict ?? undefined
            resolvedCalibrationNote = prov.calibrationNote
            resolvedCalibrationNoteSource =
              prov.calibrationNote !== undefined ? (prov.calibrationNoteSource ?? null) : null
          } else {
            resolvedHumanVerdict = member.humanVerdict ?? undefined
            resolvedCalibrationNote = undefined
            resolvedCalibrationNoteSource = null
          }
        }

        // Item #573 R4 P1-6 & P0-1: Attach pushState ONLY when push origin is compatible with THIS member's job!
        const resolvedMemberAccountId = member.accountId ?? canonical?.accountId ?? batch.accountId ?? null
        let pushState: CandidatePushState = {
          status: 'not_pushed',
          requestId: null,
          batchId: null
        }
        if (
          canonical?.pushState &&
          isPushStateCompatibleWithJob(canonical.pushState, {
            platform: batch.platform,
            accountId: resolvedMemberAccountId,
            jobTitle: ownMemberJobTitle,
            jobKey: ownMemberJobKey,
            roundId: memberRoundId,
            evaluatedJobTitles: canonical.evaluatedJobTitles
          })
        ) {
          pushState = { ...canonical.pushState }
        } else if (canonical?.pushedJobHistory?.length) {
          const normMemberTitle = normalizeCalibrationTitle(ownMemberJobTitle)
          const matchedHist = canonical.pushedJobHistory.find((h) => {
            const hAcc = normalizeOptionalAccountId(h.accountId)
            const mAcc = normalizeOptionalAccountId(resolvedMemberAccountId)
            if (hAcc && mAcc && normalizeAccountScopeId(hAcc) !== normalizeAccountScopeId(mAcc)) {
              return false
            }
            const normHistTitle = normalizeCalibrationTitle(h.jobTitle)
            if (normHistTitle) {
              if (!normMemberTitle || normHistTitle !== normMemberTitle) return false
            } else if (!(h.roundId && memberRoundId && h.roundId === memberRoundId)) {
              return false
            }
            const hRealId = parseCalibrationJobKey(h.jobKey)?.comparableRealJobId ?? null
            if (
              hRealId &&
              ownMemberJobKey &&
              isComparableRealJobIdConflict({
                targetRealJobId: hRealId,
                targetPlatform: batch.platform,
                sampleJobKey: ownMemberJobKey,
                samplePlatform: batch.platform
              })
            ) {
              return false
            }
            return true
          })
          if (matchedHist) {
            pushState = {
              status: 'succeeded',
              requestId: null,
              batchId: matchedHist.batchId,
              ...(matchedHist.pushedAt ? { pushedAt: matchedHist.pushedAt } : {}),
              ...(matchedHist.jobTitle ? { pushedJobTitle: matchedHist.jobTitle } : {}),
              ...(matchedHist.jobKey ? { pushedJobKey: matchedHist.jobKey } : {}),
              ...(matchedHist.accountId ? { pushedAccountId: matchedHist.accountId } : {}),
              ...(matchedHist.roundId ? { pushedRoundId: matchedHist.roundId } : {})
            }
          }
        }

        const resolvedDecision =
          member.decision ?? (inheritCanonicalReview ? canonical?.latestDecision : null) ?? 'review'
        const resolvedScore =
          member.score ?? (inheritCanonicalReview ? canonical?.latestScore : null) ?? 0
        const resolvedEvidence =
          member.evidence.length > 0
            ? member.evidence.map((e) => ({ ...e }))
            : inheritCanonicalReview && canonical
              ? canonical.latestEvidence.map((e) => ({ ...e }))
              : []
        const resolvedGaps =
          member.gaps.length > 0
            ? [...member.gaps]
            : inheritCanonicalReview && canonical
              ? [...canonical.latestGaps]
              : []
        const resolvedSummary =
          member.summary ??
          (inheritCanonicalReview ? canonical?.latestSummary : null) ??
          (isUnscored ? defaultSummary : '已归档留痕候选人')
        const resolvedDraftReason =
          member.draftReason ?? (inheritCanonicalReview ? canonical?.latestDraftReason : null) ?? ''
        const resolvedGreeted = Boolean(
          member.greeted ||
            prov?.greeted ||
            canonical?.greeted ||
            member.greetedAt ||
            prov?.greetedAt ||
            canonical?.greetedAt
        )
        const resolvedGreetedAt =
          member.greetedAt ?? prov?.greetedAt ?? canonical?.greetedAt ?? null
        const batchDisplayJobTitle = normalizeOptionalString(batch.jobTitle)
        const resolvedConfirmations = mergeCommunicationConfirmations(
          mergeCommunicationConfirmations(
            canonical?.communicationConfirmations,
            prov?.communicationConfirmations,
            { defaultPlatform: batch.platform }
          ),
          member.communicationConfirmations,
          { defaultPlatform: batch.platform }
        )
        const resolvedHandoffProfile = mergeCandidateHandoffProfile(
          mergeCandidateHandoffProfile(canonical?.handoffProfile, prov?.handoffProfile),
          member.handoffProfile
        )

        return {
          uid: member.uid === '0' && resolvedUid !== '0' ? resolvedUid : member.uid,
          name: canonical?.name || resolvedUid,
          decision: resolvedDecision,
          score: resolvedScore,
          summary: resolvedSummary,
          evidence: resolvedEvidence,
          gaps: resolvedGaps,
          draftReason: resolvedDraftReason,
          ...(resolvedAiDecision ? { aiDecision: resolvedAiDecision } : {}),
          ...(resolvedHumanVerdict ? { humanVerdict: resolvedHumanVerdict } : {}),
          humanJudgment: classifyHumanJudgment({
            humanVerdict: resolvedHumanVerdict,
            aiDecision: resolvedAiDecision,
            decision: resolvedDecision,
            score: resolvedScore,
            evidence: resolvedEvidence
          }),
          ...(resolvedCalibrationNote != null
            ? { calibrationNote: resolvedCalibrationNote ?? '' }
            : {}),
          ...(resolvedCalibrationNoteSource != null
            ? { calibrationNoteSource: resolvedCalibrationNoteSource }
            : {}),
          ...(resolvedConfirmations.length > 0
            ? { communicationConfirmations: resolvedConfirmations }
            : {}),
          ...(resolvedHandoffProfile ? { handoffProfile: resolvedHandoffProfile } : {}),
          sourcingChannel:
            normalizeSourcingChannel(member.sourcingChannel) ??
            prov?.sourcingChannel ??
            normalizeSourcingChannel(canonical?.sourcingChannel) ??
            inferSourcingChannelFromIdentifier(member.roundId ?? batch.roundId) ??
            null,
          ...(resolvedGreeted ? { greeted: true } : {}),
          ...(resolvedGreetedAt ? { greetedAt: resolvedGreetedAt } : {}),
          ...(canonical?.greetedAccountId ? { greetedAccountId: canonical.greetedAccountId } : {}),
          ...(canonical?.greetedAccountLabel ? { greetedAccountLabel: canonical.greetedAccountLabel } : {}),
          attachment,
          ...(canonical?.onlineResumeExport
            ? { onlineResumeExport: { ...canonical.onlineResumeExport } }
            : {}),
          pushState,
          currentTitle: canonical?.currentTitle,
          company: canonical?.company,
          salary: canonical?.salary,
          experienceYears: canonical?.experienceYears,
          education: canonical?.education,
          city: canonical?.city,
          hasArchivedOriginalResume: hasOriginalResume,
          originalResumeSha256: canonical?.originalResumeSha256 ?? null,
          originalResumeCharCount: canonical?.originalResumeCharCount ?? null,
          originalResumeArchivedAt: canonical?.originalResumeArchivedAt ?? null,
          roundId:
            member.roundId ??
            batch.roundId ??
            (inheritCanonicalReview ? canonical?.latestRoundId ?? null : null),
          jobKey: ownMemberJobTitle ? ownMemberJobKey : null,
          jobTitle: ownMemberJobTitle,
          ...(ownMemberJobTitle
            ? { jobTitleSource: 'candidate' as const }
            : {
                jobTitleSource: 'unattributed' as const,
                ...(batchDisplayJobTitle ? { batchDisplayJobTitle } : {})
              }),
          platform: batch.platform,
          ...((member.accountId ?? canonical?.accountId ?? batch.accountId)
            ? { accountId: member.accountId ?? canonical?.accountId ?? batch.accountId ?? null }
            : {}),
          ...((member.accountLabel ?? canonical?.accountLabel ?? batch.accountLabel)
            ? {
                accountLabel:
                  member.accountLabel ?? canonical?.accountLabel ?? batch.accountLabel ?? null
              }
            : {}),
          evaluationCount: Math.max(canonical?.evaluationCount ?? 0, occCount),
          batchId: batch.batchId,
          batchNumber: rawBatchNumber,
          capturedAt: member.capturedAt,
          occurrenceCount: occCount,
          occurrenceIndex: nextOccIdx,
          ...(priorBatchNumbers && priorBatchNumbers.length > 0 ? { priorBatchNumbers } : {})
        }
      })

      // Sort members inside each batch: rated by score DESC, then latest capturedAt DESC
      candidates.sort((a, b) => {
        const aRated = a.score > 0 || a.evidence.length > 0 ? 1 : 0
        const bRated = b.score > 0 || b.evidence.length > 0 ? 1 : 0
        if (aRated !== bRated) return bRated - aRated
        if (a.score !== b.score) return b.score - a.score
        return parseTimestampMs(b.capturedAt) - parseTimestampMs(a.capturedAt)
      })

      const liveMeta = liveByBatchId.get(batch.batchId)
      rawHydratedViews.push({
        batchId: batch.batchId,
        batchNumber: rawBatchNumber,
        platform: batch.platform,
        ...(batch.accountId ? { accountId: batch.accountId } : {}),
        ...(batch.accountLabel ? { accountLabel: batch.accountLabel } : {}),
        jobTitle: batch.jobTitle,
        roundId: batch.roundId,
        source: batch.source,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
        candidateCount: candidates.length,
        isLatest: false,
        status: liveMeta ? 'running' : 'completed',
        activityStage: liveMeta ? liveMeta.activityStage : null,
        activityLabel: liveMeta ? liveMeta.activityLabel : null,
        candidates
      })
    }

    // Re-number surviving visible batches sequentially (1..M) so auto-hidden empty superseded batches leave no #N gaps
    const hydratedViews: CaptureBatchView[] = rawHydratedViews.map((view, idx) => {
      const seqNum = idx + 1
      for (const c of view.candidates) {
        c.batchNumber = seqNum
      }
      return { ...view, batchNumber: seqNum }
    })

    // 4b. Category C: Beisen-aligned cross-platform duplicate reminder (NEVER merges across platforms!)
    //     Detects confirmed contact/attachment hash matches & unmasked full-name matches across distinct platforms.
    interface CrossPlatformRowRef {
      key: string
      platform: PlatformId
      uid: string
      name: string
      phoneHash: string | null
      emailHash: string | null
      attachmentSha256: string | null
      batchId: string
      batchNumber: number
      jobTitle: string | null
      pushStatus: CandidatePushStatus
      candidates: ReviewCandidate[]
    }
    const visibleByCanonicalKey = new Map<string, CrossPlatformRowRef>()
    for (const view of hydratedViews) {
      for (const cand of view.candidates) {
        const plat = cand.platform ?? view.platform
        const ck = resolveCanonicalKey(plat, cand.uid, cand.accountId ?? view.accountId)
        const existing = visibleByCanonicalKey.get(ck)
        if (existing) {
          existing.candidates.push(cand)
          existing.batchId = view.batchId
          existing.batchNumber = view.batchNumber
        } else {
          const canon = canonicalMap.get(ck)
          visibleByCanonicalKey.set(ck, {
            key: ck,
            platform: plat,
            uid: cand.uid,
            name: cand.name,
            phoneHash: canon?.phoneHash ?? null,
            emailHash: canon?.emailHash ?? null,
            attachmentSha256:
              cand.attachment.kind === 'original_attachment' && cand.attachment.verified
                ? cand.attachment.sha256
                : null,
            batchId: view.batchId,
            batchNumber: view.batchNumber,
            jobTitle: cand.jobTitle ?? view.jobTitle ?? null,
            pushStatus: cand.pushState.status,
            candidates: [cand]
          })
        }
      }
    }
    const visibleList = [...visibleByCanonicalKey.values()]
    const crossMatchesByKey = new Map<string, CrossPlatformDuplicateMatch[]>()
    const addCrossMatch = (targetKey: string, match: CrossPlatformDuplicateMatch) => {
      const list = crossMatchesByKey.get(targetKey)
      if (list) list.push(match)
      else crossMatchesByKey.set(targetKey, [match])
    }
    // Index visible rows by the exact 4 keys that `evaluateCrossPlatformPair` can ever match
    // (phoneHash, emailHash, attachmentSha256, normalized unmasked full name) -> O(N) instead of O(N²).
    const byPhone = new Map<string, number[]>()
    const byEmail = new Map<string, number[]>()
    const byAttachment = new Map<string, number[]>()
    const byNormName = new Map<string, number[]>()
    const pushBucket = (map: Map<string, number[]>, bucketKey: string | null | undefined, idx: number) => {
      if (!bucketKey) return
      const arr = map.get(bucketKey)
      if (arr) arr.push(idx)
      else map.set(bucketKey, [idx])
    }
    const rowKeys = visibleList.map((row, idx) => {
      const p = row.phoneHash?.trim().toLowerCase() || null
      const e = row.emailHash?.trim().toLowerCase() || null
      const att = row.attachmentSha256?.trim().toLowerCase() || null
      const nm = normalizeCandidateNameForDedup(row.name)
      pushBucket(byPhone, p, idx)
      pushBucket(byEmail, e, idx)
      pushBucket(byAttachment, att, idx)
      pushBucket(byNormName, nm, idx)
      return { p, e, att, nm }
    })
    for (let i = 0; i < visibleList.length; i += 1) {
      const a = visibleList[i]!
      const keys = rowKeys[i]!
      const peerIndices = new Set<number>()
      const collectPeers = (bucket?: number[]) => {
        if (!bucket || bucket.length < 2) return
        for (const j of bucket) {
          if (j > i) peerIndices.add(j)
        }
      }
      if (keys.p) collectPeers(byPhone.get(keys.p))
      if (keys.e) collectPeers(byEmail.get(keys.e))
      if (keys.att) collectPeers(byAttachment.get(keys.att))
      if (keys.nm) collectPeers(byNormName.get(keys.nm))
      for (const j of peerIndices) {
        const b = visibleList[j]!
        if (a.platform === b.platform) continue
        const evalRes = evaluateCrossPlatformPair(a, b)
        if (!evalRes) continue
        addCrossMatch(a.key, {
          platform: b.platform,
          uid: b.uid,
          name: b.name,
          batchId: b.batchId,
          batchNumber: b.batchNumber,
          jobTitle: b.jobTitle,
          pushStatus: b.pushStatus,
          confidence: evalRes.confidence,
          matchBy: evalRes.matchBy
        })
        addCrossMatch(b.key, {
          platform: a.platform,
          uid: a.uid,
          name: a.name,
          batchId: a.batchId,
          batchNumber: a.batchNumber,
          jobTitle: a.jobTitle,
          pushStatus: a.pushStatus,
          confidence: evalRes.confidence,
          matchBy: evalRes.matchBy
        })
      }
    }
    const rankCrossMatch = (m: CrossPlatformDuplicateMatch): number => {
      const confRank = m.confidence === 'confirmed' ? 10 : 0
      const pushRank =
        m.pushStatus === 'succeeded' || m.pushStatus === 'unknown' || m.pushStatus === 'pushing'
          ? 5
          : 0
      return confRank + pushRank
    }
    for (const [ck, matches] of crossMatchesByKey.entries()) {
      matches.sort((x, y) => rankCrossMatch(y) - rankCrossMatch(x))
      const rowRef = visibleByCanonicalKey.get(ck)
      if (!rowRef) continue
      for (const cand of rowRef.candidates) {
        cand.crossPlatformDuplicates = matches
      }
    }

    // 5. Reverse chronological order -> newest-first (updatedAt DESC, createdAt DESC, batchNumber DESC)
    hydratedViews.reverse()

    if (hydratedViews.length > 0) {
      hydratedViews[0]!.isLatest = true
    }

    const totalBatchEntries = hydratedViews.reduce((acc, b) => acc + b.candidateCount, 0)

    return {
      batches: hydratedViews,
      totalUniqueCandidates: totalOccurrences.size,
      totalBatchEntries
    }
  }
}

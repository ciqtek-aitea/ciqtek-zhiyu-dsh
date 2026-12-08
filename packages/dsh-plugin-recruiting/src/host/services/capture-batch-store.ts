import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  CandidateAttachment,
  CandidateDecision,
  CandidatePushState,
  CandidatePushStatus,
  CaptureBatchActivityStage,
  CaptureBatchChangeEvent,
  CaptureBatchListResponse,
  CaptureBatchMember,
  CaptureBatchRecord,
  CaptureBatchView,
  HumanCalibrationVerdict,
  PlatformId,
  PushTransaction,
  ReviewCandidate,
  ReviewRoundFile,
  TalentPoolIndexEntry
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import { toPoolEntryKey, type TalentPoolStore } from './talent-pool-store.js'

const SLIDING_WINDOW_MS = 15 * 60 * 1000

export interface CaptureBatchStoreOptions {
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  windowMs?: number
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
  hasArchivedOriginalResume?: boolean
  attachmentVerified?: boolean
  sessionId?: string | null
  turnId?: string | null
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
}

export interface UpdateBatchMemberReviewInput {
  roundId: string
  uid: string
  batchId?: string | null
  decision?: CandidateDecision
  draftReason?: string
  aiDecision?: CandidateDecision
  humanVerdict?: HumanCalibrationVerdict
  calibrationNote?: string
}

export interface BeginSourcingActivityInput {
  platform: PlatformId
  stage: CaptureBatchActivityStage
  label: string
  jobKey?: string | null
  jobTitle?: string | null
  roundId?: string | null
  sessionId?: string | null
  turnId?: string | null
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
  // Same rank: prefer state with batchId or requestId or reconciledAt
  const curScore =
    (current.batchId ? 4 : 0) + (current.requestId ? 2 : 0) + (current.reconciledAt ? 1 : 0)
  const incScore =
    (incoming.batchId ? 4 : 0) + (incoming.requestId ? 2 : 0) + (incoming.reconciledAt ? 1 : 0)
  return incScore > curScore ? { ...incoming } : current
}

function buildCanonicalAttachmentFromPool(entry: TalentPoolIndexEntry): CandidateAttachment {
  return {
    kind: entry.attachmentVerified ? 'original_attachment' : 'none',
    verified: entry.attachmentVerified,
    localPath: entry.attachmentLocalPath ?? null,
    sha256: entry.attachmentSha256 ?? null,
    filename: entry.attachmentFilename ?? null,
    sizeLabel: formatSizeLabel(entry.attachmentSizeBytes),
    reason: entry.attachmentReason ?? null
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
      reason: current.reason ?? incoming.reason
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
    gaps: [...member.gaps]
  }
}

function cloneBatchRecord(batch: CaptureBatchRecord): CaptureBatchRecord {
  return {
    ...batch,
    members: batch.members.map(cloneMember)
  }
}

interface CanonicalCandidateData {
  uid: string
  platform: PlatformId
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
  pushState: CandidatePushState
  evaluationCount: number
  latestRoundId: string | null
  latestJobKey: string | null
  latestJobTitle: string | null
  latestDecision: CandidateDecision | null
  latestScore: number | null
  latestSummary: string | null
  latestEvidence: CaptureBatchMember['evidence']
  latestGaps: string[]
  latestDraftReason: string | null
  latestAiDecision?: CandidateDecision | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  latestCalibrationNote?: string | null
  fallbackCapturedAt: string
}

export class CaptureBatchStore {
  private readonly configStore: ConfigStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly windowMs: number
  private writeQueue: Promise<unknown> = Promise.resolve()

  private readonly activeTurnsBySession = new Map<string, ActiveTurnContext>()
  private lastActiveSessionId: string | null = null
  private readonly liveBatches = new Map<string, LiveBatchState>()
  private readonly jobTitleCache = new Map<string, string>()
  private readonly listeners = new Set<CaptureBatchChangeListener>()

  constructor(options: CaptureBatchStoreOptions) {
    this.configStore = options.configStore
    this.talentPoolStore = options.talentPoolStore
    this.windowMs = Math.max(1000, options.windowMs ?? SLIDING_WINDOW_MS)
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
    activityStage?: CaptureBatchActivityStage | null
  }): void {
    if (this.listeners.size === 0) return
    const event: CaptureBatchChangeEvent = {
      type: 'batch_update',
      updatedAt: new Date().toISOString(),
      runningCount: this.liveBatches.size,
      ...(meta?.batchId !== undefined ? { batchId: meta.batchId } : {}),
      ...(meta?.platform !== undefined ? { platform: meta.platform } : {}),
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

  private lookupRememberedJobTitle(
    platform: PlatformId,
    jobKey: string | null | undefined
  ): string | null {
    const cleanKey = normalizeOptionalString(jobKey)
    if (!cleanKey) return null
    return this.jobTitleCache.get(`${platform}:${cleanKey}`) ?? null
  }

  private toLiveKey(sessionId: string, turnId: string, platform: PlatformId): string {
    return `${sessionId}::${turnId}::${platform}`
  }

  /**
   * Starts or updates an in-memory live `'running'` batch ONLY for real sourcing/capture tools.
   * Non-sourcing tools (`whoami`/`jobs`/`quota`/`cursors`/plain chat) must NEVER call this.
   */
  beginSourcingActivity(input: BeginSourcingActivityInput): SourcingActivityHandle {
    const nowIso = new Date().toISOString()
    const platform = input.platform
    const jobKey = normalizeOptionalString(input.jobKey)
    const jobTitle =
      normalizeOptionalString(input.jobTitle) ?? this.lookupRememberedJobTitle(platform, jobKey)
    const roundId = normalizeOptionalString(input.roundId)
    if (jobKey && jobTitle) {
      this.rememberJobTitle(platform, jobKey, jobTitle)
    }

    const resolvedTurn = this.resolveEffectiveTurn(input.sessionId, input.turnId)
    const ephemeral = !resolvedTurn.turnId
    const sessionId = resolvedTurn.sessionId ?? '__ad_hoc__'
    const turnId = resolvedTurn.turnId ?? `adhoc_${Date.now()}_${randomUUID().slice(0, 8)}`
    const liveKey = this.toLiveKey(sessionId, turnId, platform)

    const existing = this.liveBatches.get(liveKey)
    if (existing) {
      existing.activityStage = input.stage
      existing.activityLabel = input.label
      if (jobKey) existing.jobKey = jobKey
      if (jobTitle) existing.jobTitle = jobTitle
      if (roundId) existing.roundId = roundId
      existing.updatedAt = nowIso
      this.emitChange({
        batchId: existing.batchId,
        platform,
        activityStage: existing.activityStage
      })
      return {
        batchId: existing.batchId,
        finishIfEphemeral: () => {
          if (existing.ephemeral && this.liveBatches.delete(liveKey)) {
            this.emitChange({ batchId: existing.batchId, platform, activityStage: null })
          }
        }
      }
    }

    const created: LiveBatchState = {
      liveKey,
      batchId: createRealBatchId(platform, nowIso),
      platform,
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
    const { sessionId, turnId } = this.resolveEffectiveTurn(input.sessionId, input.turnId)
    if (!turnId) return
    const liveKey = this.toLiveKey(sessionId ?? '__default__', turnId, input.platform)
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
          (endedTurnId === null || live.turnId === endedTurnId)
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
    const existing = await readJsonFileIfExists<CaptureBatchIndexFile>(this.getIndexPath())
    if (existing && existing.schemaVersion === 1 && Array.isArray(existing.batches)) {
      return {
        schemaVersion: 1,
        updatedAt: existing.updatedAt ?? null,
        batches: existing.batches.map(cloneBatchRecord)
      }
    }
    return {
      schemaVersion: 1,
      updatedAt: null,
      batches: []
    }
  }

  private async writeIndex(index: CaptureBatchIndexFile): Promise<void> {
    index.updatedAt = new Date().toISOString()
    await atomicWriteJson0600(this.getIndexPath(), index)
  }

  private resolveEffectiveTurn(
    explicitSessionId?: string | null,
    explicitTurnId?: string | null
  ): { sessionId: string | null; turnId: string | null } {
    const explicitTid = normalizeOptionalString(explicitTurnId)
    const explicitSid = normalizeOptionalString(explicitSessionId)
    if (explicitTid) {
      return {
        sessionId: explicitSid ?? '__default__',
        turnId: explicitTid
      }
    }
    const active = this.getActiveTurnContext(explicitSid)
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
   * - Inside an active DSH turn: binds to `(sessionId, turnId, platform)`.
   * - Outside a DSH turn: groups into a 15-minute sliding window per `(platform, jobTitle)`.
   */
  async recordResumeCapture(input: RecordResumeCaptureInput): Promise<CaptureBatchRecord> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const capturedAt = normalizeOptionalString(input.capturedAt) ?? new Date().toISOString()
      const capturedMs = parseTimestampMs(capturedAt) || Date.now()
      const uid = input.uid.trim()
      const platform = input.platform
      const jobKey = normalizeOptionalString(input.jobKey)
      const jobTitle =
        normalizeOptionalString(input.jobTitle) ?? this.lookupRememberedJobTitle(platform, jobKey)
      const roundId = normalizeOptionalString(input.roundId)
      const { sessionId, turnId } = this.resolveEffectiveTurn(input.sessionId, input.turnId)
      const activeLive = turnId
        ? this.liveBatches.get(this.toLiveKey(sessionId ?? '__default__', turnId, platform))
        : undefined

      let targetBatch: CaptureBatchRecord | undefined

      if (turnId) {
        targetBatch = index.batches.find(
          (b) =>
            b.platform === platform &&
            b.turnId === turnId &&
            (b.sessionId ?? '__default__') === (sessionId ?? '__default__')
        )
      } else {
        // Outside DSH turn: group into sliding window per (platform + jobTitle)
        const candidates = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.turnId !== null) return false
            const batchJob = normalizeOptionalString(b.jobTitle)
            if (jobTitle !== batchJob) return false
            const batchUpdatedMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
            return Math.abs(capturedMs - batchUpdatedMs) <= this.windowMs
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = candidates[0]
      }

      if (!targetBatch) {
        targetBatch = {
          batchId: activeLive?.batchId ?? createRealBatchId(platform, capturedAt),
          platform,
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
      if (existingIdx >= 0) {
        const prev = targetBatch.members[existingIdx]!
        targetBatch.members[existingIdx] = {
          ...prev,
          capturedAt:
            capturedMs >= parseTimestampMs(prev.capturedAt) ? capturedAt : prev.capturedAt,
          roundId: prev.roundId ?? roundId,
          jobKey: prev.jobKey ?? jobKey,
          jobTitle: prev.jobTitle ?? jobTitle,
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
      hasArchivedOriginalResume: input.hasArchivedOriginalResume ?? false,
      attachmentVerified: true
    })
  }

  /**
   * Enriches/upserts reviewed candidates from `recruit_round_save_review` into the active turn's batch
   * (for the same `platform`), or creates a new batch (`source: 'review_round'`) if none existed yet.
   * Crucially: ONLY pass the newly saved `dedupedBatch` candidates here — never re-inject older turns'
   * candidates when AI reuses the same `roundId` across turns!
   */
  async recordReviewBatch(input: RecordReviewBatchInput): Promise<CaptureBatchRecord> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const capturedAt = normalizeOptionalString(input.capturedAt) ?? new Date().toISOString()
      const capturedMs = parseTimestampMs(capturedAt) || Date.now()
      const platform = input.platform
      const roundId = normalizeOptionalString(input.roundId)
      const jobKey = normalizeOptionalString(input.jobKey)
      const jobTitle = normalizeOptionalString(input.jobTitle)
      const { sessionId, turnId } = this.resolveEffectiveTurn(input.sessionId, input.turnId)
      const incomingUidSet = new Set(input.candidates.map((c) => c.uid.trim()))
      const activeLive = turnId
        ? this.liveBatches.get(this.toLiveKey(sessionId ?? '__default__', turnId, platform))
        : undefined

      let targetBatch: CaptureBatchRecord | undefined

      if (turnId) {
        targetBatch = index.batches.find(
          (b) =>
            b.platform === platform &&
            b.turnId === turnId &&
            (b.sessionId ?? '__default__') === (sessionId ?? '__default__')
        )
      } else {
        // Outside DSH turn: if there is a recent `ai_turn` resume-capture batch within window
        // that already captured at least one of these candidates (and wasn't bound to another round), enrich it.
        const recentOverlap = index.batches
          .filter((b) => {
            if (b.platform !== platform || b.turnId !== null) return false
            if (b.source !== 'ai_turn') return false
            const batchUpdatedMs = parseTimestampMs(b.updatedAt) || parseTimestampMs(b.createdAt)
            if (Math.abs(capturedMs - batchUpdatedMs) > this.windowMs) return false
            const overlapsUid = b.members.some((m) => incomingUidSet.has(m.uid))
            if (!overlapsUid) return false
            return !b.roundId || b.roundId === roundId
          })
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = recentOverlap[0]
      }

      if (!targetBatch) {
        targetBatch = {
          batchId: activeLive?.batchId ?? createRealBatchId(platform, capturedAt),
          platform,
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
        if (jobKey) targetBatch.jobKey = jobKey
        if (jobTitle) targetBatch.jobTitle = jobTitle
        if (roundId) targetBatch.roundId = roundId
        if (capturedMs >= parseTimestampMs(targetBatch.updatedAt)) {
          targetBatch.updatedAt = capturedAt
        }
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
        const candJobKey = normalizeOptionalString(cand.jobKey) ?? jobKey
        const candJobTitle = normalizeOptionalString(cand.jobTitle) ?? jobTitle
        const verifiedAtt =
          cand.attachment.kind === 'original_attachment' && cand.attachment.verified === true
        const hasResume = Boolean(cand.hasArchivedOriginalResume)

        const existingIdx = targetBatch.members.findIndex((m) => m.uid === uid)
        const nextMember: CaptureBatchMember = {
          uid,
          capturedAt:
            existingIdx >= 0
              ? targetBatch.members[existingIdx]!.capturedAt
              : capturedAt,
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
          hasArchivedOriginalResume:
            existingIdx >= 0
              ? targetBatch.members[existingIdx]!.hasArchivedOriginalResume || hasResume
              : hasResume,
          attachmentVerified:
            existingIdx >= 0
              ? targetBatch.members[existingIdx]!.attachmentVerified || verifiedAtt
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
   * Updates HR-edited `decision` / `draftReason` on the matching persisted batch member
   * without touching canonical pushState.
   */
  async updateMemberReview(input: UpdateBatchMemberReviewInput): Promise<boolean> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const uid = input.uid.trim()
      const roundId = input.roundId.trim()
      const targetBatchId = normalizeOptionalString(input.batchId)

      let targetBatch: CaptureBatchRecord | undefined
      if (targetBatchId) {
        targetBatch = index.batches.find(
          (b) => b.batchId === targetBatchId && b.members.some((m) => m.uid === uid)
        )
      }
      if (!targetBatch) {
        const matching = index.batches
          .filter((b) =>
            b.members.some(
              (m) =>
                m.uid === uid && (m.roundId === roundId || (!m.roundId && b.roundId === roundId))
            )
          )
          .sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt))
        targetBatch = matching[0]
      }
      if (!targetBatch) return false

      const member = targetBatch.members.find((m) => m.uid === uid)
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
  async listCaptureBatches(): Promise<CaptureBatchListResponse> {
    await this.talentPoolStore.ensureHydratedOnce()
    // Drain any in-flight serialized batch writes before taking a consistent snapshot
    await this.writeQueue.catch(() => undefined)

    const [persistedIndex, poolResponse, roundSummaries, pushTransactions] = await Promise.all([
      this.readIndex(),
      this.talentPoolStore.listTalentPool({}),
      this.configStore.listRounds().catch(() => []),
      this.configStore.listPushTransactions().catch(() => [] as PushTransaction[])
    ])

    const rounds: ReviewRoundFile[] = []
    for (const summary of roundSummaries) {
      const round = await this.configStore.readRoundIfExists(summary.roundId).catch(() => null)
      if (round) rounds.push(round)
    }

    // 1. Build canonical candidate lookup map keyed by `${platform}:${uid}`
    const canonicalMap = new Map<string, CanonicalCandidateData>()
    const roundTitleMap = new Map<string, { title: string; key: string }>()

    for (const entry of poolResponse.items) {
      const key = toPoolEntryKey(entry.platform, entry.uid)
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
        pushState: entryPushState,
        evaluationCount: entry.evaluationCount,
        latestRoundId: entry.latestRoundId ?? null,
        latestJobKey: entry.latestJobKey ?? null,
        latestJobTitle: entry.latestJobTitle ?? null,
        latestDecision: entry.latestDecision ?? null,
        latestScore: entry.latestScore ?? null,
        latestSummary: entry.latestSummary ?? null,
        latestEvidence: entry.latestEvidence ? entry.latestEvidence.map((e) => ({ ...e })) : [],
        latestGaps: entry.latestGaps ? [...entry.latestGaps] : [],
        latestDraftReason: entry.latestDraftReason ?? null,
        latestAiDecision: entry.latestAiDecision ?? null,
        latestHumanVerdict: entry.latestHumanVerdict ?? null,
        latestCalibrationNote: entry.latestCalibrationNote ?? null,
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
      for (const cand of round.candidates) {
        const platform = cand.platform ?? round.platform
        const key = toPoolEntryKey(platform, cand.uid)
        const existing = canonicalMap.get(key)
        if (existing) {
          existing.pushState = mergeCanonicalPushState(existing.pushState, cand.pushState)
          existing.attachment = mergeCanonicalAttachment(existing.attachment, cand.attachment)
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
          if (!existing.latestRoundId) {
            existing.latestRoundId = round.roundId
            existing.latestJobKey = round.jobContext.key
            existing.latestJobTitle = round.jobContext.title
            existing.latestDecision = cand.decision
            existing.latestScore = cand.score
            existing.latestSummary = cand.summary
            existing.latestEvidence = cand.evidence.map((e) => ({ ...e }))
            existing.latestGaps = [...cand.gaps]
            existing.latestDraftReason = cand.draftReason
          }
          if (cand.aiDecision) existing.latestAiDecision = cand.aiDecision
          if (cand.humanVerdict) existing.latestHumanVerdict = cand.humanVerdict
          if (cand.calibrationNote !== undefined) existing.latestCalibrationNote = cand.calibrationNote
        } else {
          canonicalMap.set(key, {
            uid: cand.uid,
            platform,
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
            pushState: { ...cand.pushState },
            evaluationCount: cand.evaluationCount ?? 1,
            latestRoundId: cand.roundId ?? round.roundId,
            latestJobKey: cand.jobKey ?? round.jobContext.key,
            latestJobTitle: cand.jobTitle ?? round.jobContext.title,
            latestDecision: cand.decision,
            latestScore: cand.score,
            latestSummary: cand.summary,
            latestEvidence: cand.evidence.map((e) => ({ ...e })),
            latestGaps: [...cand.gaps],
            latestDraftReason: cand.draftReason,
            latestAiDecision: cand.aiDecision ?? null,
            latestHumanVerdict: cand.humanVerdict ?? null,
            latestCalibrationNote: cand.calibrationNote ?? null,
            fallbackCapturedAt: cand.originalResumeArchivedAt ?? round.updatedAt
          })
        }
      }
    }

    // Merge authoritative PushTransactions so exit-code-4 `unknown` and `succeeded` NEVER drift
    for (const tx of pushTransactions) {
      const txStatus: CandidatePushStatus =
        tx.status === 'pending' ? 'pushing' : tx.status
      const txPushState: CandidatePushState = {
        status: txStatus,
        requestId: tx.requestId,
        batchId: tx.batchId,
        reconciledAt: tx.reconciledAt,
        lastError: tx.lastError
      }
      for (const uid of tx.candidateUids) {
        const key = toPoolEntryKey(tx.platform, uid)
        const existing = canonicalMap.get(key)
        if (existing) {
          existing.pushState = mergeCanonicalPushState(existing.pushState, txPushState)
        }
      }
    }

    // 2. Collect real persisted batches, merge live running batches (including 0-candidate live batches),
    //    and track which canonical candidates are covered
    const realBatches: CaptureBatchRecord[] = persistedIndex.batches
      .filter((b) => b.members.length > 0)
      .map(cloneBatchRecord)
    const liveByBatchId = new Map<string, LiveBatchState>()
    for (const live of this.liveBatches.values()) {
      const existingReal = realBatches.find(
        (b) =>
          b.batchId === live.batchId ||
          (b.platform === live.platform &&
            b.turnId === live.turnId &&
            (b.sessionId ?? '__default__') === live.sessionId)
      )
      if (existingReal) {
        liveByBatchId.set(existingReal.batchId, live)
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
        coveredCanonicalKeys.add(toPoolEntryKey(batch.platform, member.uid))
      }
    }

    // 3. Deterministically backfill `legacy_inferred` batches for uncovered canonical candidates
    const uncoveredGroups = new Map<
      string,
      { platform: PlatformId; roundKey: string; items: CanonicalCandidateData[] }
    >()
    for (const [key, canonical] of canonicalMap.entries()) {
      if (coveredCanonicalKeys.has(key)) continue
      const roundKey = normalizeOptionalString(canonical.latestRoundId) ?? '__unassigned__'
      const groupKey = `${canonical.platform}::${roundKey}`
      const group = uncoveredGroups.get(groupKey)
      if (group) {
        group.items.push(canonical)
      } else {
        uncoveredGroups.set(groupKey, {
          platform: canonical.platform,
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
          jobKey: item.latestJobKey ?? topJobKey,
          jobTitle: item.latestJobTitle ?? topJobTitle,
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
          hasArchivedOriginalResume: item.hasArchivedOriginalResume,
          attachmentVerified: item.attachment.kind === 'original_attachment' && item.attachment.verified
        }))

        legacyBatches.push({
          batchId: buildDeterministicLegacyBatchId(group.platform, group.roundKey, bucketStartMs),
          platform: group.platform,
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
    const allBatchesChronological = [...realBatches, ...legacyBatches].sort((a, b) => {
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
    for (const batch of allBatchesChronological) {
      const seenInBatch = new Set<string>()
      for (const member of batch.members) {
        const key = toPoolEntryKey(batch.platform, member.uid)
        if (!seenInBatch.has(key)) {
          seenInBatch.add(key)
          totalOccurrences.set(key, (totalOccurrences.get(key) ?? 0) + 1)
        }
      }
    }

    const runningOccurrenceIndex = new Map<string, number>()
    const hydratedViews: CaptureBatchView[] = allBatchesChronological.map((batch, idx) => {
      const batchNumber = idx + 1
      const candidates: ReviewCandidate[] = batch.members.map((member) => {
        const key = toPoolEntryKey(batch.platform, member.uid)
        const canonical = canonicalMap.get(key)
        const nextOccIdx = (runningOccurrenceIndex.get(key) ?? 0) + 1
        runningOccurrenceIndex.set(key, nextOccIdx)
        const occCount = totalOccurrences.get(key) ?? 1

        const hasOriginalResume =
          (canonical?.hasArchivedOriginalResume ?? false) || member.hasArchivedOriginalResume
        const attachment: CandidateAttachment = canonical?.attachment
          ? { ...canonical.attachment }
          : {
              kind: member.attachmentVerified ? 'original_attachment' : 'none',
              verified: member.attachmentVerified,
              localPath: null,
              sha256: null,
              filename: null
            }
        const pushState: CandidatePushState = canonical?.pushState
          ? { ...canonical.pushState }
          : { status: 'not_pushed', requestId: null, batchId: null }

        const isUnscored = member.score === null && member.evidence.length === 0
        const defaultSummary =
          attachment.verified && !hasOriginalResume
            ? '已归档本人附件原件（待 AI 评分）'
            : hasOriginalResume
              ? '已归档在线简历（待 AI 评分）'
              : '已归档留痕候选人'

        return {
          uid: member.uid,
          name: canonical?.name || member.uid,
          decision: member.decision ?? 'review',
          score: member.score ?? 0,
          summary: member.summary ?? (isUnscored ? defaultSummary : '已归档留痕候选人'),
          evidence: member.evidence.map((e) => ({ ...e })),
          gaps: [...member.gaps],
          draftReason: member.draftReason ?? '',
          ...((member.aiDecision ?? canonical?.latestAiDecision)
            ? { aiDecision: (member.aiDecision ?? canonical?.latestAiDecision) ?? undefined }
            : {}),
          ...((member.humanVerdict ?? canonical?.latestHumanVerdict)
            ? {
                humanVerdict:
                  (member.humanVerdict ?? canonical?.latestHumanVerdict) ?? undefined
              }
            : {}),
          ...((member.calibrationNote ?? canonical?.latestCalibrationNote) != null
            ? {
                calibrationNote:
                  (member.calibrationNote ?? canonical?.latestCalibrationNote) ?? ''
              }
            : {}),
          attachment,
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
          roundId: member.roundId ?? batch.roundId ?? null,
          jobKey: member.jobKey ?? batch.jobKey ?? null,
          jobTitle: member.jobTitle ?? batch.jobTitle ?? null,
          platform: batch.platform,
          evaluationCount: Math.max(canonical?.evaluationCount ?? 0, occCount),
          batchId: batch.batchId,
          batchNumber,
          capturedAt: member.capturedAt,
          occurrenceCount: occCount,
          occurrenceIndex: nextOccIdx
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
      return {
        batchId: batch.batchId,
        batchNumber,
        platform: batch.platform,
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
      }
    })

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

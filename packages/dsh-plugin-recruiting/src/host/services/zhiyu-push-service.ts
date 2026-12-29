import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  CandidatePushState,
  CandidatePushStatus,
  CandidateResumeBlock,
  CrossPlatformAlreadyPushedWarning,
  CrossPlatformPushDuplicateSummary,
  InBatchDuplicateWarning,
  JobAutoPushReviewerSnapshot,
  OriginalResumeWorkItem,
  PlatformId,
  PushMaterialSourceKind,
  ReviewCandidate,
  ReviewCandidateOnlineResumeExport,
  ReviewRoundFile,
  ZhiyuReviewer
} from '../../shared/types.js'
import {
  mergeCandidateHandoffProfile,
  mergeCommunicationConfirmations,
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations
} from '../../shared/communication-confirmations.js'
import {
  evaluateCrossPlatformPair,
  formatCrossPlatformMatchByLabels
} from '../../shared/dedup-semantics.js'
import {
  extractGenuineTransactionPushTimestamp,
  mergeSameRankPushStates
} from '../../shared/push-timestamp.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import type { ConfigStore } from './config-store.js'
import type { SpecialistBlockerWatcher } from './specialist-blocker-watcher.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import {
  normalizeJobTitleForComparison,
  validateAndReadPushMaterial,
  ZhiyuClientError,
  type PushBatchResult,
  type ZhiyuClient
} from './zhiyu-client.js'

export const ZHIYU_AUTH_REQUIRED_BOT_MESSAGE =
  '电脑端尚未完成知遇 OneID 设备码授权，请先在左侧「知遇」页完成一次授权。'

export interface ZhiyuPushServiceDependencies {
  configStore: ConfigStore
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  zhiyuClient: ZhiyuClient
  coordinator?: ChannelSessionCoordinator
  blockerWatcher?: SpecialistBlockerWatcher
}

export interface AutoPushExecuteInput {
  platform: PlatformId
  candidateUid: string
  accountId?: string | null
  accountLabel?: string | null
  roundId?: string | null
  jobKey: string
  jobTitle: string
  enabledAt: string
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds: string[]
  reviewerProfiles?: readonly JobAutoPushReviewerSnapshot[]
  attachmentSha256: string
}

export interface ZhiyuReviewerSummary {
  id: string
  name: string
  department: string
  title: string
  employeeNo: string
}

export interface BotListReviewersInput {
  query: string
  limit?: number
  page?: number
}

export interface BotListReviewersResult {
  ok: boolean
  code: string | null
  message: string | null
  query: string
  total: number
  uniqueMatch: boolean
  ambiguous: boolean
  reviewers: ZhiyuReviewerSummary[]
}

export interface HttpPushBatchInput {
  roundId?: string | null
  platform: PlatformId
  accountId?: string | null
  accountLabel?: string | null
  candidateUids: string[]
  reviewerIds: string[]
  reviewerProfiles?: ReadonlyArray<
    Pick<ZhiyuReviewer, 'userId' | 'name' | 'department' | 'title' | 'employeeNo'>
  >
  account?: string
  title?: string
  jobTitle?: string
  recommendedJobTitle?: string
  recommendedJobKey?: string
  reportMarkdown?: string
  confirmedByUser: boolean
  requestId?: string
  appendTo?: string
  revisionReason?: string
  allowCrossPlatformDuplicatePush?: boolean
}

export interface BotPushBatchInput {
  platform: PlatformId
  accountId?: string | null
  candidateUids: string[]
  reviewerIds: string[]
  roundId?: string
  jobTitle?: string
  recommendedJobTitle?: string
  recommendedJobKey?: string
  title?: string
  account?: string
  reportMarkdown?: string
  requestId?: string
  appendTo?: string
  revisionReason?: string
  execute?: boolean
  confirmedByUser?: boolean
  allowCrossPlatformDuplicatePush?: boolean
}

export interface BotPushReadyCandidate {
  uid: string
  requestedUid: string
  name: string
  filename: string
  sha256: string
  sizeBytes: number
  pushStatus: CandidatePushStatus
  fileSourceKind: PushMaterialSourceKind
}

export interface BotPushMissingOriginalCandidate {
  uid: string
  requestedUid: string
  name: string
  reason: string
  detailCode: string
}

export interface BotPushLockedUnknownCandidate {
  uid: string
  requestedUid: string
  name: string
  requestId: string | null
  reason: string
}

export interface BotPushInProgressCandidate {
  uid: string
  requestedUid: string
  name: string
  requestId: string | null
}

export interface BotPushAlreadyPushedCandidate {
  uid: string
  requestedUid: string
  name: string
  batchId: string | null
  batchUrl: string | null
  requestId: string | null
}

export interface BotPushBatchResult {
  ok: boolean
  mode: 'preview' | 'pushed' | 'idempotent_replay' | 'blocked' | 'unknown'
  code: string | null
  message: string
  exitCode: number | null
  idempotent: boolean
  platform: PlatformId
  roundId: string
  jobTitle: string
  title: string
  account: string
  requestId: string
  reviewerIds: string[]
  zhiyuAuthenticated: boolean
  canExecute: boolean
  batchId: string | null
  batchUrl: string | null
  readyCandidates: BotPushReadyCandidate[]
  missingOriginalCandidates: BotPushMissingOriginalCandidate[]
  lockedUnknownCandidates: BotPushLockedUnknownCandidate[]
  inProgressCandidates: BotPushInProgressCandidate[]
  alreadyPushedCandidates: BotPushAlreadyPushedCandidate[]
  crossPlatformDuplicateWarnings?: CrossPlatformPushDuplicateSummary
  nextStep: string
}

interface ResolvedCandidateInspection {
  requestedUid: string
  bareUid: string
  canonicalUid: string
  aliasSet: Set<string>
  name: string
  jobTitle: string | null
  existingRoundCandidate: ReviewCandidate | null
  profileDetail: Awaited<ReturnType<TalentPoolStore['getTalentPoolCandidate']>>
  resolvedAttachment: Awaited<ReturnType<TalentPoolStore['resolveArchivedAttachment']>>
  resolvedOnlineExport: Awaited<ReturnType<TalentPoolStore['resolveArchivedOnlineResumeExport']>>
  verifiedOriginal: {
    filename: string
    sha256: string
    sizeBytes: number
    localPath: string
    fileSourceKind: PushMaterialSourceKind
  } | null
  missingReason: string | null
  missingCode: string | null
  pushState: CandidatePushState
}

function stableShortHashHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * Deterministic, filesystem-safe (`^[A-Za-z0-9._-]+$`) synthetic roundId matching
 * Calibration Studio's `buildDirectPushRoundId` for IM / ledger direct-push candidates.
 */
export function buildDirectPushRoundId(
  platform: PlatformId,
  jobTitle?: string | null,
  accountId?: string | null
): string {
  const normalizedJob = (jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const suffix = normalizedJob ? stableShortHashHex(normalizedJob) : 'general'
  const cleanAcc = typeof accountId === 'string' ? accountId.trim() : ''
  if (cleanAcc && cleanAcc !== 'default') {
    const safeAcc = cleanAcc.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 24) || 'slot'
    return `direct-push-${platform}-${safeAcc}-${suffix}`
  }
  return `direct-push-${platform}-${suffix}`
}

/**
 * Deterministic idempotency key for Bot-initiated Zhiyu pushes when caller omits `requestId`.
 * Guarantees identical retries share the exact same key and exit-code-4 `unknown` locks cannot be bypassed.
 */
export function buildDeterministicPushRequestId(params: {
  platform: PlatformId
  roundId: string
  candidateUids: readonly string[]
  reviewerIds: readonly string[]
}): string {
  const normalizedCands = [
    ...new Set(params.candidateUids.map((u) => u.trim()).filter(Boolean))
  ].sort()
  const normalizedRevs = [
    ...new Set(params.reviewerIds.map((r) => r.trim()).filter(Boolean))
  ].sort()
  const payload = JSON.stringify({
    platform: params.platform,
    roundId: params.roundId.trim(),
    candidateUids: normalizedCands,
    reviewerIds: normalizedRevs
  })
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  return `dsh-bot-push-${params.platform}-${hash}`
}

export function buildDeterministicAutoPushRequestId(params: {
  platform: PlatformId
  canonicalUid: string
  attachmentSha256: string
  jobKey: string
  targetJobTitle: string
  reviewerIds: readonly string[]
}): string {
  const normalizedRevs = [
    ...new Set(params.reviewerIds.map((r) => r.trim()).filter(Boolean))
  ].sort()
  const payload = JSON.stringify({
    platform: params.platform,
    canonicalUid: params.canonicalUid.trim(),
    attachmentSha256: params.attachmentSha256.trim().toLowerCase(),
    jobKey: params.jobKey.trim(),
    targetJobNorm: normalizeJobTitleForComparison(params.targetJobTitle),
    reviewerIds: normalizedRevs
  })
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  return `dsh-auto-push-${params.platform}-${hash}`
}

function platformDisplayLabel(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
  }
}

function stripPlatformPrefix(
  rawUid: string,
  platform: PlatformId
): { bareUid: string; embeddedAccountId: string | null } {
  const trimmed = rawUid.trim()
  const prefix = `${platform}:`
  if (trimmed.startsWith(prefix)) {
    const rest = trimmed.slice(prefix.length).trim()
    const colonIdx = rest.indexOf(':')
    if (colonIdx > 0) {
      const maybeSlot = rest.slice(0, colonIdx).trim()
      const afterSlot = rest.slice(colonIdx + 1).trim()
      if (
        maybeSlot &&
        afterSlot &&
        maybeSlot !== 'user' &&
        /^(?:slot[-_]?\d+|acc[-_]?[a-z0-9_-]+|[a-z]+_acc_[a-z0-9_-]+|default)$/i.test(maybeSlot)
      ) {
        return { bareUid: afterSlot, embeddedAccountId: maybeSlot }
      }
    }
    return { bareUid: rest, embeddedAccountId: null }
  }
  return { bareUid: trimmed, embeddedAccountId: null }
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

function mergePushStates(states: ReadonlyArray<CandidatePushState | null | undefined>): CandidatePushState {
  let best: CandidatePushState = { status: 'not_pushed', requestId: null, batchId: null }
  for (const state of states) {
    if (!state) continue
    const curRank = pushStatusRank(best.status)
    const incRank = pushStatusRank(state.status)
    if (incRank > curRank) {
      best = { ...state }
      continue
    }
    if (incRank === curRank) {
      best = mergeSameRankPushStates(best, state)
    }
  }
  return best
}

function asNonEmptyStr(value: unknown): string | null {
  if (typeof value === 'string') {
    const t = value.trim()
    return t.length > 0 ? t : null
  }
  return null
}

function readAccountFromWorkspaceConfigJson(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const bound =
    obj.boundAccount && typeof obj.boundAccount === 'object' && !Array.isArray(obj.boundAccount)
      ? (obj.boundAccount as Record<string, unknown>)
      : null
  const identity =
    obj.identity && typeof obj.identity === 'object' && !Array.isArray(obj.identity)
      ? (obj.identity as Record<string, unknown>)
      : null
  return (
    asNonEmptyStr(obj.accountName) ??
    asNonEmptyStr(obj.account) ??
    asNonEmptyStr(obj.userName) ??
    asNonEmptyStr(obj.hrName) ??
    asNonEmptyStr(bound?.accountName) ??
    asNonEmptyStr(bound?.name) ??
    asNonEmptyStr(identity?.name) ??
    asNonEmptyStr(identity?.accountName) ??
    asNonEmptyStr(obj.accountId) ??
    asNonEmptyStr(identity?.accountId) ??
    null
  )
}

function mapZhiyuReviewerToSummary(r: ZhiyuReviewer): ZhiyuReviewerSummary {
  return {
    id: r.userId,
    name: r.name,
    department: r.department,
    title: r.title,
    employeeNo: r.employeeNo
  }
}

/**
 * Unified Strategy 2 Zhiyu Push & Reviewer Orchestration Service.
 * Single source of truth shared by HTTP endpoints (`/api/recruiting/zhiyu/*`) and
 * controlled Bot native tools (`recruit_zhiyu_reviewers`, `recruit_zhiyu_push`).
 */
export class ZhiyuPushService {
  private readonly configStore: ConfigStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly captureBatchStore: CaptureBatchStore
  private readonly zhiyuClient: ZhiyuClient
  private readonly coordinator?: ChannelSessionCoordinator
  private readonly blockerWatcher?: SpecialistBlockerWatcher
  /** Per-canonical-UID single-flight lock queue preventing concurrent download/auto/manual/Bot push races. */
  private readonly uidLockQueues = new Map<string, Promise<void>>()
  private readonly activeUidLocks = new Set<string>()

  constructor(deps: ZhiyuPushServiceDependencies) {
    this.configStore = deps.configStore
    this.talentPoolStore = deps.talentPoolStore
    this.captureBatchStore = deps.captureBatchStore
    this.zhiyuClient = deps.zhiyuClient
    this.coordinator = deps.coordinator
    this.blockerWatcher = deps.blockerWatcher
  }

  private resolveScopedSlotAccountId(
    platform: PlatformId,
    explicitAccountId?: string | null,
    accountHint?: string | null
  ): string | null {
    const cleanExplicit = typeof explicitAccountId === 'string' && explicitAccountId.trim()
      ? explicitAccountId.trim()
      : null
    if (cleanExplicit) return cleanExplicit
    const cleanHint = typeof accountHint === 'string' && accountHint.trim() ? accountHint.trim() : null
    if (!cleanHint) return null
    const lowerHint = cleanHint.toLowerCase()
    try {
      const slots = this.configStore.listAllAccountSlotsSync()[platform] ?? []
      for (const slot of slots) {
        if (slot.accountId.toLowerCase() === lowerHint) return slot.accountId
        if (slot.label && slot.label.trim().toLowerCase() === lowerHint) return slot.accountId
        const status = this.coordinator?.getStatus(platform, slot.accountId)
        if (status?.accountName && status.accountName.trim().toLowerCase() === lowerHint) {
          return slot.accountId
        }
      }
    } catch {
      // Non-fatal slot lookup
    }
    if (/^(?:slot[-_]?\d+|default)$/i.test(cleanHint)) {
      return cleanHint
    }
    return null
  }

  private async resolveLockKeys(
    platform: PlatformId,
    rawUids: readonly string[],
    accountId?: string | null
  ): Promise<string[]> {
    const cleanAccountId = this.resolveScopedSlotAccountId(platform, accountId)
    const keys = new Set<string>()
    for (const rawUid of rawUids) {
      const trimmed = rawUid.trim()
      if (!trimmed) continue
      const { bareUid, embeddedAccountId } = stripPlatformPrefix(trimmed, platform)
      const targetAcc = cleanAccountId ?? embeddedAccountId
      const detail = await this.talentPoolStore
        .getTalentPoolCandidate(bareUid, platform, targetAcc)
        .catch(() => null)
      const canonicalUid = detail?.profile.uid?.trim() || bareUid
      const scopedAccount = targetAcc || detail?.profile.accountId?.trim() || 'default'
      keys.add(`${platform}:${scopedAccount}:${canonicalUid}`)
    }
    return [...keys].sort()
  }

  isUidPushInFlight(
    platform: PlatformId,
    canonicalUid: string,
    accountId?: string | null
  ): boolean {
    const cleanUid = canonicalUid.trim()
    const cleanAcc = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    if (cleanAcc) {
      return this.activeUidLocks.has(`${platform}:${cleanAcc}:${cleanUid}`)
    }
    if (this.activeUidLocks.has(`${platform}:default:${cleanUid}`)) return true
    const suffix = `:${cleanUid}`
    const prefix = `${platform}:`
    for (const key of this.activeUidLocks) {
      if (key.startsWith(prefix) && key.endsWith(suffix)) return true
    }
    return false
  }

  private async withUidLocks<T>(lockKeys: readonly string[], task: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(lockKeys.filter(Boolean))].sort()
    if (uniqueSorted.length === 0) {
      return task()
    }
    const releases: Array<() => void> = []
    for (const key of uniqueSorted) {
      const prev = this.uidLockQueues.get(key) ?? Promise.resolve()
      let release!: () => void
      const next = new Promise<void>((resolve) => {
        release = resolve
      })
      const chained = prev.then(() => next)
      this.uidLockQueues.set(key, chained)
      await prev
      this.activeUidLocks.add(key)
      releases.push(() => {
        this.activeUidLocks.delete(key)
        if (this.uidLockQueues.get(key) === chained) {
          this.uidLockQueues.delete(key)
        }
        release()
      })
    }
    try {
      return await task()
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        releases[i]!()
      }
    }
  }

  /**
   * Resolves the channel account name without hardcoding `'liepin-account'`:
   * explicit account -> candidate slot `平台 · 账号` (when multi-account / non-default slot) ->
   * live verified coordinator accountName/accountId -> workspace channel config -> `${platform}-account`.
   */
  async resolveChannelAccount(
    platform: PlatformId,
    explicitAccount?: string | null,
    slotHint?: { accountId?: string | null; accountLabel?: string | null }
  ): Promise<string> {
    const explicit = asNonEmptyStr(explicitAccount)
    if (explicit) return explicit

    const hintAccountId = asNonEmptyStr(slotHint?.accountId)
    const hintAccountLabel = asNonEmptyStr(slotHint?.accountLabel)
    const isSecondaryHint = Boolean(hintAccountId && hintAccountId !== 'default')

    if (this.coordinator) {
      const slotStatuses = this.coordinator.getPlatformSlotStatuses(platform)
      const isMultiAccount = slotStatuses.length > 1 || isSecondaryHint
      const status = hintAccountId
        ? this.coordinator.getStatus(platform, hintAccountId)
        : this.coordinator.getStatus(platform)
      const slotDisplayName =
        asNonEmptyStr(status.accountName) ??
        hintAccountLabel ??
        asNonEmptyStr(status.accountLabel) ??
        asNonEmptyStr(status.accountId)
      if (isMultiAccount && slotDisplayName) {
        return `${platformDisplayLabel(platform)} · ${slotDisplayName}`
      }
      const fromCoord = asNonEmptyStr(status.accountName) ?? asNonEmptyStr(status.accountId)
      if (fromCoord) return fromCoord
    } else if (isSecondaryHint && hintAccountLabel) {
      return `${platformDisplayLabel(platform)} · ${hintAccountLabel}`
    }

    try {
      const configPath = path.join(
        this.configStore.getHrWorkspace(),
        '招聘配置',
        platform,
        '当前配置.json'
      )
      const rawText = await fs.readFile(configPath, 'utf8')
      const parsed = JSON.parse(rawText) as unknown
      const fromCfg = readAccountFromWorkspaceConfigJson(parsed)
      if (fromCfg) return fromCfg
    } catch {
      // Fall through cleanly when channel config does not exist
    }

    return `${platform}-account`
  }

  /**
   * Read-only reviewer lookup for HTTP API (preserves legacy `ZhiyuReviewer[]` response and error propagation).
   */
  async searchReviewersForHttp(query: string, page = 1): Promise<ZhiyuReviewer[]> {
    const res = await this.searchReviewersWithSourceForHttp(query, page)
    return res.reviewers
  }

  /**
   * Read-only reviewer lookup for HTTP / Mobile Bridge:
   * - Non-empty query -> live Zhiyu OneID directory search (`source: 'search'`)
   * - Empty query -> local recent reviewers shared by desktop & mobile (`source: 'recent'`)
   */
  async searchReviewersWithSourceForHttp(
    query: string,
    page = 1
  ): Promise<{ reviewers: ZhiyuReviewer[]; source: 'search' | 'recent' }> {
    const trimmed = query.trim()
    if (!trimmed) {
      const recent = await this.configStore.readRecentReviewers(12).catch(() => [])
      return { reviewers: recent, source: 'recent' }
    }
    const reviewers = await this.zhiyuClient.listReviewers({ query: trimmed, page })
    return { reviewers, source: 'search' }
  }

  /**
   * Read-only reviewer lookup for Bot tool `recruit_zhiyu_reviewers`:
   * distinguishes `uniqueMatch` vs `ambiguous`, and surfaces `ZHIYU_AUTH_REQUIRED` structurally
   * instead of disguising auth failure as an empty list.
   */
  async listReviewersForBot(input: BotListReviewersInput): Promise<BotListReviewersResult> {
    const query = input.query.trim()
    const limit = input.limit !== undefined ? Math.max(1, Math.min(50, Math.trunc(input.limit))) : undefined
    try {
      const allReviewers = await this.zhiyuClient.listReviewers({
        query,
        page: input.page ?? 1
      })
      const sliced = limit !== undefined ? allReviewers.slice(0, limit) : allReviewers
      return {
        ok: true,
        code: null,
        message: null,
        query,
        total: allReviewers.length,
        uniqueMatch: allReviewers.length === 1,
        ambiguous: allReviewers.length > 1,
        reviewers: sliced.map(mapZhiyuReviewerToSummary)
      }
    } catch (err) {
      if (err instanceof ZhiyuClientError && err.code === 'ZHIYU_AUTH_REQUIRED') {
        return {
          ok: false,
          code: 'ZHIYU_AUTH_REQUIRED',
          message: ZHIYU_AUTH_REQUIRED_BOT_MESSAGE,
          query,
          total: 0,
          uniqueMatch: false,
          ambiguous: false,
          reviewers: []
        }
      }
      const code = err instanceof ZhiyuClientError ? err.code : 'ZHIYU_REVIEWERS_FAILED'
      const message = err instanceof Error ? err.message : '检索知遇面试官失败'
      return {
        ok: false,
        code,
        message,
        query,
        total: 0,
        uniqueMatch: false,
        ambiguous: false,
        reviewers: []
      }
    }
  }

  /**
   * Resolves candidate aliases (`lp_*` <-> `user:*`), checks canonical pushState across rounds/pool/transactions,
   * and executes real Strategy 2 SHA-256 original attachment validation with 0 network calls.
   */
  private async inspectCandidates(
    platform: PlatformId,
    rawCandidateUids: readonly string[],
    existingRound: ReviewRoundFile | null,
    options: { allowZhilianOfficialExport?: boolean; accountId?: string | null } = {}
  ): Promise<ResolvedCandidateInspection[]> {
    const allowZhilianOfficialExport =
      options.allowZhilianOfficialExport === true && platform === 'zhilian'
    const targetAccountId =
      typeof options.accountId === 'string' && options.accountId.trim()
        ? options.accountId.trim()
        : undefined
    const allTransactions = await this.configStore.listPushTransactions().catch(() => [])
    const results: ResolvedCandidateInspection[] = []
    const seenCanonical = new Set<string>()

    for (const rawUid of rawCandidateUids) {
      const trimmed = rawUid.trim()
      if (!trimmed) continue
      const { bareUid, embeddedAccountId } = stripPlatformPrefix(trimmed, platform)
      const effectiveTargetAccountId = targetAccountId ?? embeddedAccountId ?? undefined

      const detail = await this.talentPoolStore
        .getTalentPoolCandidate(bareUid, platform, effectiveTargetAccountId)
        .catch(() => null)

      const aliasSet = new Set<string>([trimmed, bareUid])
      if (detail?.profile) {
        const p = detail.profile
        for (const alias of [p.uid, p.candidateRef, p.candidateId, p.resumeId]) {
          if (alias && alias.trim()) aliasSet.add(alias.trim())
        }
        if (p.encodeUsercId && p.encodeUsercId.trim()) {
          aliasSet.add(`user:${p.encodeUsercId.trim()}`)
        }
      }

      const existingRoundCandidate =
        existingRound?.candidates.find((c) => {
          if (!aliasSet.has(c.uid)) return false
          if (effectiveTargetAccountId) {
            const cAcc = c.accountId?.trim() || 'default'
            if (cAcc !== effectiveTargetAccountId) return false
          }
          return true
        }) ?? null

      const canonicalUid =
        existingRoundCandidate?.uid ??
        detail?.profile.uid ??
        bareUid

      aliasSet.add(canonicalUid)
      if (seenCanonical.has(canonicalUid)) {
        continue
      }
      seenCanonical.add(canonicalUid)

      const resolvedAccountForFiles =
        effectiveTargetAccountId ?? detail?.profile.accountId?.trim() ?? undefined

      const resolvedAttachment =
        (await this.talentPoolStore
          .resolveArchivedAttachment(canonicalUid, platform, resolvedAccountForFiles)
          .catch(() => null)) ??
        (bareUid !== canonicalUid
          ? await this.talentPoolStore
              .resolveArchivedAttachment(bareUid, platform, resolvedAccountForFiles)
              .catch(() => null)
          : null)

      const resolvedOnlineExport =
        (await this.talentPoolStore
          .resolveArchivedOnlineResumeExport(canonicalUid, platform, resolvedAccountForFiles)
          .catch(() => null)) ??
        (bareUid !== canonicalUid
          ? await this.talentPoolStore
              .resolveArchivedOnlineResumeExport(bareUid, platform, resolvedAccountForFiles)
              .catch(() => null)
          : null)

      // Merge canonical pushState across round, TalentPoolStore, and all PushTransactions
      const txPushStates: CandidatePushState[] = []
      for (const tx of allTransactions) {
        if (tx.platform !== platform) continue
        if (!tx.candidateUids.some((u) => aliasSet.has(u))) continue
        const txStatus: CandidatePushStatus = tx.status === 'pending' ? 'pushing' : tx.status
        const txPushedAt = extractGenuineTransactionPushTimestamp(tx)
        txPushStates.push({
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
            ? { autoPushAttemptedAt: tx.updatedAt, autoPushError: tx.lastError }
            : {})
        })
      }

      const pushState = mergePushStates([
        existingRoundCandidate?.pushState,
        detail?.profile.latestPushState,
        ...txPushStates
      ])

      const displayName = existingRoundCandidate?.name || detail?.profile.name || canonicalUid
      const jobTitle =
        existingRoundCandidate?.jobTitle?.trim() ||
        detail?.profile.latestJobTitle?.trim() ||
        null

      // Build effective candidate material for real Strategy 2 + controlled Zhilian official PDF validation
      const zhilianOfficialExportMirror: ReviewCandidateOnlineResumeExport | null =
        platform === 'zhilian' &&
        resolvedOnlineExport &&
        resolvedOnlineExport.format === 'pdf' &&
        detail?.profile.onlineResumeExport?.kind === 'platform_online_export' &&
        detail.profile.onlineResumeExport.verified === true &&
        detail.profile.onlineResumeExport.source === 'zhilian_official_save_local'
          ? {
              kind: 'platform_online_export',
              format: 'pdf',
              verified: true,
              localPath: resolvedOnlineExport.filePath,
              sha256: resolvedOnlineExport.sha256 || detail.profile.onlineResumeExport.sha256,
              filename: resolvedOnlineExport.filename || detail.profile.onlineResumeExport.filename,
              sizeBytes: resolvedOnlineExport.sizeBytes,
              source: 'zhilian_official_save_local',
              archivedAt: detail.profile.onlineResumeExport.archivedAt
            }
          : existingRoundCandidate?.onlineResumeExport?.kind === 'platform_online_export' &&
              existingRoundCandidate.onlineResumeExport.verified === true &&
              existingRoundCandidate.onlineResumeExport.format === 'pdf' &&
              existingRoundCandidate.onlineResumeExport.source === 'zhilian_official_save_local' &&
              platform === 'zhilian'
            ? { ...existingRoundCandidate.onlineResumeExport }
            : null

      let candidateForValidation: ReviewCandidate | null = null
      if (
        existingRoundCandidate &&
        existingRoundCandidate.attachment.kind === 'original_attachment' &&
        existingRoundCandidate.attachment.verified === true
      ) {
        candidateForValidation = {
          ...existingRoundCandidate,
          platform
        }
      } else if (resolvedAttachment) {
        candidateForValidation = {
          uid: canonicalUid,
          name: displayName,
          platform,
          decision: existingRoundCandidate?.decision ?? detail?.profile.latestDecision ?? 'recommend',
          score: existingRoundCandidate?.score ?? detail?.profile.latestScore ?? 0,
          summary: existingRoundCandidate?.summary ?? detail?.profile.latestSummary ?? '',
          evidence: existingRoundCandidate?.evidence ?? [],
          gaps: existingRoundCandidate?.gaps ?? [],
          draftReason: existingRoundCandidate?.draftReason ?? detail?.profile.latestDraftReason ?? '',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: resolvedAttachment.filePath,
            sha256: resolvedAttachment.sha256,
            filename: resolvedAttachment.filename
          },
          ...(zhilianOfficialExportMirror ? { onlineResumeExport: zhilianOfficialExportMirror } : {}),
          pushState
        }
      } else if (
        detail?.profile.attachment.kind === 'original_attachment' &&
        detail.profile.attachment.verified === true
      ) {
        candidateForValidation = {
          uid: canonicalUid,
          name: displayName,
          platform,
          decision: detail.profile.latestDecision ?? 'recommend',
          score: detail.profile.latestScore ?? 0,
          summary: detail.profile.latestSummary ?? '',
          evidence: [],
          gaps: [],
          draftReason: detail.profile.latestDraftReason ?? '',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: detail.profile.attachment.archivedPath ?? detail.profile.attachment.localPath,
            sha256: detail.profile.attachment.sha256,
            filename: detail.profile.attachment.filename
          },
          ...(zhilianOfficialExportMirror ? { onlineResumeExport: zhilianOfficialExportMirror } : {}),
          pushState
        }
      } else if (allowZhilianOfficialExport && zhilianOfficialExportMirror) {
        // Priority 2 (manual push ONLY, Zhilian ONLY): keep `attachment` strictly `none`, pass verified official PDF separately
        candidateForValidation = {
          uid: canonicalUid,
          name: displayName,
          platform: 'zhilian',
          decision: existingRoundCandidate?.decision ?? detail?.profile.latestDecision ?? 'recommend',
          score: existingRoundCandidate?.score ?? detail?.profile.latestScore ?? 0,
          summary: existingRoundCandidate?.summary ?? detail?.profile.latestSummary ?? '',
          evidence: existingRoundCandidate?.evidence ?? [],
          gaps: existingRoundCandidate?.gaps ?? [],
          draftReason: existingRoundCandidate?.draftReason ?? detail?.profile.latestDraftReason ?? '',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          onlineResumeExport: zhilianOfficialExportMirror,
          pushState
        }
      }

      let verifiedOriginal: ResolvedCandidateInspection['verifiedOriginal'] = null
      let missingReason: string | null = null
      let missingCode: string | null = null

      if (!existingRoundCandidate && !detail) {
        missingCode = 'CANDIDATE_NOT_FOUND'
        missingReason = `候选人（${trimmed}）尚未在当前工作台留痕入库，缺少已核验的本人附件原件。`
      } else if (!candidateForValidation) {
        missingCode = 'ORIGINAL_ATTACHMENT_REQUIRED'
        const hasOnlineOnly = Boolean(
          detail?.profile.hasOriginalResume || existingRoundCandidate?.hasArchivedOriginalResume
        )
        missingReason = hasOnlineOnly
          ? `候选人「${displayName}」目前仅有平台在线简历，缺少已核验的本人 PDF/Word 附件原件（策略 2 禁止用在线简历替代原件推知遇）。`
          : `候选人「${displayName}」缺少已核验的本人附件原件，需先向候选人索要并下载归档原件。`
      } else {
        try {
          const validated = await validateAndReadPushMaterial(candidateForValidation, {
            allowZhilianOfficialExport
          })
          const materialPath =
            validated.fileSourceKind === 'original_attachment'
              ? candidateForValidation.attachment.localPath!
              : candidateForValidation.onlineResumeExport!.localPath!
          verifiedOriginal = {
            filename: validated.filename,
            sha256: validated.sha256,
            sizeBytes: validated.bytes.byteLength,
            localPath: materialPath,
            fileSourceKind: validated.fileSourceKind
          }
        } catch (err) {
          if (err instanceof ZhiyuClientError) {
            missingCode = err.code
            missingReason = err.message
          } else {
            missingCode = 'ORIGINAL_ATTACHMENT_REQUIRED'
            missingReason =
              err instanceof Error ? err.message : `候选人「${displayName}」原件校验未通过`
          }
        }
      }

      results.push({
        requestedUid: trimmed,
        bareUid,
        canonicalUid,
        aliasSet,
        name: displayName,
        jobTitle,
        existingRoundCandidate,
        profileDetail: detail,
        resolvedAttachment,
        resolvedOnlineExport,
        verifiedOriginal,
        missingReason,
        missingCode,
        pushState
      })
    }

    return results
  }

  /**
   * Ensures every target candidate is materialized into `roundId` (preserving Strategy 2 metadata &
   * canonical pushState, and refreshing verified attachment if downloaded after round creation).
   */
  private async materializeRoundForPush(params: {
    roundId: string
    platform: PlatformId
    jobTitle?: string
    inspections: readonly ResolvedCandidateInspection[]
    existingRound: ReviewRoundFile | null
  }): Promise<void> {
    const { roundId, platform, inspections, existingRound } = params
    let inferredJobTitle = params.jobTitle?.trim() || existingRound?.jobContext.title || ''
    for (const item of inspections) {
      if (!inferredJobTitle && item.jobTitle) {
        inferredJobTitle = item.jobTitle
      }
    }

    const updatedExistingCandidates = (existingRound?.candidates ?? []).map((c) => ({ ...c }))
    let mutatedExisting = false
    const materializedNewCandidates: ReviewRoundFile['candidates'] = []

    const mapWorkExperiencesToResumeBlocks = (
      workExperiences: readonly OriginalResumeWorkItem[] | undefined
    ): CandidateResumeBlock[] => {
      if (!workExperiences || workExperiences.length === 0) return []
      const blocks: CandidateResumeBlock[] = []
      for (const w of workExperiences) {
        const period = w.period || w.duration || ''
        const org = [w.company, w.title].filter(Boolean).join(' · ')
        const detail = w.duty || [w.industry, w.companyScale].filter(Boolean).join(' · ')
        if (!period && !org && !detail) continue
        blocks.push({ period, org, detail })
      }
      return blocks
    }

    const mergeUniqueStrings = (
      base: readonly string[],
      extra: readonly string[] | undefined
    ): string[] => {
      if (!extra || extra.length === 0) return [...base]
      const seen = new Set(base.map((s) => s.trim()).filter(Boolean))
      const out = [...base]
      for (const raw of extra) {
        const clean = raw.trim()
        if (!clean || seen.has(clean)) continue
        seen.add(clean)
        out.push(raw)
      }
      return out
    }

    for (const item of inspections) {
      const existingIdx = updatedExistingCandidates.findIndex((c) => c.uid === item.canonicalUid)
      const detailProfile = item.profileDetail?.profile
      const detailLatestEval = detailProfile?.evaluations[0] ?? null
      const detailResumeBlocks = mapWorkExperiencesToResumeBlocks(
        item.profileDetail?.originalResume?.structured?.workExperiences
      )

      if (existingIdx >= 0) {
        const current = updatedExistingCandidates[existingIdx]!
        let nextCandidate = current
        // Refresh attachment if the round didn't have a verified original yet, but TalentPool now does
        if (
          (current.attachment.kind !== 'original_attachment' || !current.attachment.verified) &&
          item.resolvedAttachment
        ) {
          nextCandidate = {
            ...nextCandidate,
            attachment: {
              kind: 'original_attachment',
              verified: true,
              localPath: item.resolvedAttachment.filePath,
              sha256: item.resolvedAttachment.sha256,
              filename: item.resolvedAttachment.filename
            }
          }
          mutatedExisting = true
        }
        // Refresh isolated onlineResumeExport mirror without EVER mutating `attachment`
        const profileExp = detailProfile?.onlineResumeExport
        if (
          item.resolvedOnlineExport &&
          profileExp?.kind === 'platform_online_export' &&
          profileExp.verified === true &&
          (nextCandidate.onlineResumeExport?.sha256 !== item.resolvedOnlineExport.sha256 ||
            nextCandidate.onlineResumeExport?.localPath !== item.resolvedOnlineExport.filePath)
        ) {
          nextCandidate = {
            ...nextCandidate,
            onlineResumeExport: {
              kind: 'platform_online_export',
              format: item.resolvedOnlineExport.format,
              verified: true,
              localPath: item.resolvedOnlineExport.filePath,
              sha256: item.resolvedOnlineExport.sha256 || profileExp.sha256,
              filename: item.resolvedOnlineExport.filename || profileExp.filename,
              sizeBytes: item.resolvedOnlineExport.sizeBytes,
              source: profileExp.source,
              archivedAt: profileExp.archivedAt
            }
          }
          mutatedExisting = true
        }
        // Preserve authoritative succeeded / unknown / pushing locks from TalentPool / PushTransactions
        if (
          (item.pushState.status === 'succeeded' ||
            item.pushState.status === 'unknown' ||
            item.pushState.status === 'pushing') &&
          pushStatusRank(item.pushState.status) > pushStatusRank(nextCandidate.pushState.status)
        ) {
          nextCandidate = {
            ...nextCandidate,
            pushState: { ...item.pushState }
          }
          mutatedExisting = true
        }
        // Merge TalentPool communicationConfirmations, handoffProfile, metadata, gaps, evidence & resumeBlocks
        if (detailProfile) {
          const mergedConfirmations = mergeCommunicationConfirmations(
            nextCandidate.communicationConfirmations,
            detailProfile.communicationConfirmations,
            { defaultPlatform: platform }
          )
          const mergedHandoff = mergeCandidateHandoffProfile(
            nextCandidate.handoffProfile,
            detailProfile.handoffProfile
          )
          const mergedGaps = mergeUniqueStrings(nextCandidate.gaps, detailLatestEval?.gaps)
          const mergedEvidence =
            nextCandidate.evidence.length > 0
              ? nextCandidate.evidence
              : (detailLatestEval?.evidence ?? []).map((e) => ({ ...e }))
          const mergedResumeBlocks =
            nextCandidate.resumeBlocks && nextCandidate.resumeBlocks.length > 0
              ? nextCandidate.resumeBlocks
              : detailResumeBlocks.length > 0
                ? detailResumeBlocks
                : undefined
          const nextSalary = nextCandidate.salary ?? detailProfile.salary ?? undefined
          const nextEducation = nextCandidate.education ?? detailProfile.education ?? undefined
          const nextCity = nextCandidate.city ?? detailProfile.city ?? undefined
          const nextExperienceYears =
            nextCandidate.experienceYears ?? detailProfile.experienceYears ?? undefined
          const nextCurrentTitle =
            nextCandidate.currentTitle ?? detailProfile.currentTitle ?? undefined
          const nextCompany = nextCandidate.company ?? detailProfile.company ?? undefined

          const enrichedCandidate: ReviewCandidate = {
            ...nextCandidate,
            evidence: mergedEvidence,
            gaps: mergedGaps,
            ...(nextSalary !== undefined ? { salary: nextSalary } : {}),
            ...(nextEducation !== undefined ? { education: nextEducation } : {}),
            ...(nextCity !== undefined ? { city: nextCity } : {}),
            ...(nextExperienceYears !== undefined
              ? { experienceYears: nextExperienceYears }
              : {}),
            ...(nextCurrentTitle !== undefined ? { currentTitle: nextCurrentTitle } : {}),
            ...(nextCompany !== undefined ? { company: nextCompany } : {}),
            ...(mergedResumeBlocks ? { resumeBlocks: mergedResumeBlocks } : {}),
            ...(mergedConfirmations.length > 0
              ? { communicationConfirmations: mergedConfirmations }
              : {}),
            ...(mergedHandoff ? { handoffProfile: mergedHandoff } : {})
          }
          if (JSON.stringify(enrichedCandidate) !== JSON.stringify(nextCandidate)) {
            nextCandidate = enrichedCandidate
            mutatedExisting = true
          }
        }
        updatedExistingCandidates[existingIdx] = nextCandidate
        continue
      }

      const profile = detailProfile
      if (!profile) continue

      const attachment = item.resolvedAttachment
        ? {
            kind: 'original_attachment' as const,
            verified: true,
            localPath: item.resolvedAttachment.filePath,
            sha256: item.resolvedAttachment.sha256,
            filename: item.resolvedAttachment.filename
          }
        : {
            kind: 'none' as const,
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          }

      const profileExp = profile.onlineResumeExport
      const materializedOnlineExport: ReviewCandidateOnlineResumeExport | undefined =
        item.resolvedOnlineExport &&
        profileExp?.kind === 'platform_online_export' &&
        profileExp.verified === true
          ? {
              kind: 'platform_online_export',
              format: item.resolvedOnlineExport.format,
              verified: true,
              localPath: item.resolvedOnlineExport.filePath,
              sha256: item.resolvedOnlineExport.sha256 || profileExp.sha256,
              filename: item.resolvedOnlineExport.filename || profileExp.filename,
              sizeBytes: item.resolvedOnlineExport.sizeBytes,
              source: profileExp.source,
              archivedAt: profileExp.archivedAt
            }
          : undefined

      const preservedPushState =
        item.pushState.status !== 'not_pushed'
          ? { ...item.pushState }
          : profile.latestPushState
            ? { ...profile.latestPushState }
            : { status: 'not_pushed' as const, requestId: null, batchId: null }

      const isZhilianOfficialExportOnly =
        !item.resolvedAttachment &&
        platform === 'zhilian' &&
        materializedOnlineExport?.format === 'pdf' &&
        materializedOnlineExport.source === 'zhilian_official_save_local'

      const materializedConfirmations = sanitizeCommunicationConfirmations(
        profile.communicationConfirmations,
        { defaultPlatform: platform }
      )
      const materializedHandoff = sanitizeCandidateHandoffProfile(profile.handoffProfile)

      materializedNewCandidates.push({
        uid: item.canonicalUid,
        name: profile.name || item.canonicalUid,
        platform,
        ...(profile.accountId ? { accountId: profile.accountId } : {}),
        ...(profile.accountLabel ? { accountLabel: profile.accountLabel } : {}),
        decision: profile.latestDecision ?? 'recommend',
        score: profile.latestScore ?? 0,
        summary:
          profile.latestSummary ||
          (isZhilianOfficialExportOnly
            ? '已归档智联官方导出 PDF（HR 审阅后手动直推知遇，非候选人本人上传附件）'
            : '已归档本人附件原件（HR 审阅原件确认直推知遇）'),
        evidence: detailLatestEval?.evidence ? detailLatestEval.evidence.map((e) => ({ ...e })) : [],
        gaps: detailLatestEval?.gaps ? [...detailLatestEval.gaps] : [],
        draftReason:
          profile.latestCalibrationNote ||
          profile.latestDraftReason ||
          (isZhilianOfficialExportOnly
            ? 'HR 已审阅智联官方导出 PDF 并确认手动推送知遇（非候选人本人上传附件）'
            : 'HR 已审阅本人原始附件并确认推荐推送知遇'),
        ...(profile.latestAiDecision ? { aiDecision: profile.latestAiDecision } : {}),
        ...(profile.latestHumanVerdict ? { humanVerdict: profile.latestHumanVerdict } : {}),
        ...(profile.latestCalibrationNote != null
          ? { calibrationNote: profile.latestCalibrationNote }
          : {}),
        ...(materializedConfirmations.length > 0
          ? { communicationConfirmations: materializedConfirmations }
          : {}),
        ...(materializedHandoff ? { handoffProfile: materializedHandoff } : {}),
        sourcingChannel: profile.sourcingChannel ?? 'im',
        attachment,
        ...(materializedOnlineExport ? { onlineResumeExport: materializedOnlineExport } : {}),
        pushState: preservedPushState,
        ...(profile.currentTitle ? { currentTitle: profile.currentTitle } : {}),
        ...(profile.company ? { company: profile.company } : {}),
        ...(profile.salary ? { salary: profile.salary } : {}),
        ...(profile.experienceYears ? { experienceYears: profile.experienceYears } : {}),
        ...(profile.education ? { education: profile.education } : {}),
        ...(profile.city ? { city: profile.city } : {}),
        ...(detailResumeBlocks.length > 0 ? { resumeBlocks: detailResumeBlocks } : {}),
        hasArchivedOriginalResume: profile.hasOriginalResume,
        originalResumeSha256: profile.originalResumeSha256,
        originalResumeCharCount: profile.originalResumeCharCount,
        originalResumeArchivedAt: profile.originalResumeArchivedAt,
        roundId,
        jobTitle: profile.latestJobTitle ?? (inferredJobTitle || '招聘筛选')
      })
    }

    if (materializedNewCandidates.length > 0 || mutatedExisting) {
      const effectiveJobTitle = inferredJobTitle || '招聘筛选'
      const nextRound: ReviewRoundFile = existingRound
        ? {
            ...existingRound,
            updatedAt: new Date().toISOString(),
            candidates: [...updatedExistingCandidates, ...materializedNewCandidates]
          }
        : {
            schemaVersion: 1,
            platform,
            roundId,
            jobContext: {
              key: roundId,
              title: effectiveJobTitle
            },
            updatedAt: new Date().toISOString(),
            candidates: materializedNewCandidates
          }
      await this.configStore.writeRound(nextRound)
    }
  }

  /**
   * Synchronizes latest round push states back into TalentPoolStore and broadcasts SSE `batch_update`.
   */
  private async syncPostPushStores(roundId: string, platform: PlatformId): Promise<void> {
    const latestRound = await this.configStore.readRoundIfExists(roundId).catch(() => null)
    if (latestRound) {
      await this.talentPoolStore.recordRoundEvaluations(latestRound).catch(() => undefined)
    }
    this.captureBatchStore.notifyExternalChange(platform)
  }

  /**
   * Inspects a batch of push candidates (single-platform or multi-platform) against:
   * (a) cross-platform peers already pushed/pushing/unknown on Zhiyu (`alreadyPushedOnPlatforms` for confirmed,
   *     `nameOnlyWarnings` for unmasked same-name without contact conflict);
   * (b) intra-batch cross-platform duplicates (`inBatchDuplicates`, marking confirmed duplicates with
   *     `autoDeduplicated: true, skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH'` while keeping
   *     Priority-1 original_attachment / newer copy).
   */
  async inspectCrossPlatformPushDuplicates(
    items: ReadonlyArray<{
      platform: PlatformId
      uid: string
      name: string
      phoneHash?: string | null
      emailHash?: string | null
      attachmentSha256?: string | null
      fileSourceKind?: PushMaterialSourceKind | null
      capturedAtMs?: number
    }>
  ): Promise<{
    summary: CrossPlatformPushDuplicateSummary
    skippedDuplicateKeys: Set<string>
  }> {
    const alreadyPushedOnPlatforms: CrossPlatformAlreadyPushedWarning[] = []
    const inBatchDuplicates: InBatchDuplicateWarning[] = []
    const nameOnlyWarnings: CrossPlatformAlreadyPushedWarning[] = []
    const skippedDuplicateKeys = new Set<string>()

    const poolAll = await this.talentPoolStore
      .listTalentPool({ foregroundOnly: false })
      .catch(() => null)
    const poolItems = poolAll?.items ?? []

    // (a) Check each item against already-pushed / pushing / unknown peers on OTHER platforms
    for (const item of items) {
      for (const peer of poolItems) {
        if (peer.platform === item.platform) continue
        const peerPushStatus = peer.latestPushState?.status ?? peer.latestPushStatus ?? 'not_pushed'
        if (
          peerPushStatus !== 'succeeded' &&
          peerPushStatus !== 'pushing' &&
          peerPushStatus !== 'unknown'
        ) {
          continue
        }
        const pairEval = evaluateCrossPlatformPair(
          {
            platform: item.platform,
            uid: item.uid,
            name: item.name,
            phoneHash: item.phoneHash ?? null,
            emailHash: item.emailHash ?? null,
            attachmentSha256: item.attachmentSha256 ?? null
          },
          {
            platform: peer.platform,
            uid: peer.uid,
            name: peer.name,
            phoneHash: peer.phoneHash ?? null,
            emailHash: peer.emailHash ?? null,
            attachmentSha256: peer.attachmentVerified ? peer.attachmentSha256 : null
          }
        )
        if (!pairEval) continue
        const warning: CrossPlatformAlreadyPushedWarning = {
          uid: item.uid,
          name: item.name,
          platform: item.platform,
          peerPlatform: peer.platform,
          peerUid: peer.uid,
          peerName: peer.name,
          peerPushStatus,
          peerBatchId: peer.latestPushState?.batchId ?? null,
          confidence: pairEval.confidence,
          matchBy: pairEval.matchBy
        }
        if (pairEval.confidence === 'confirmed') {
          alreadyPushedOnPlatforms.push(warning)
        } else {
          nameOnlyWarnings.push(warning)
        }
      }
    }

    // (b) Check intra-batch cross-platform duplicates (and auto-deduplicate confirmed pairs)
    const priorityRank = (it: (typeof items)[number], idx: number): number => {
      const sourceRank = it.fileSourceKind === 'original_attachment' ? 2 : 1
      return sourceRank * 1e15 + (it.capturedAtMs ?? 0) - idx
    }
    for (let i = 0; i < items.length; i += 1) {
      const a = items[i]!
      const aKey = `${a.platform}:${a.uid}`
      if (skippedDuplicateKeys.has(aKey)) continue
      for (let j = i + 1; j < items.length; j += 1) {
        const b = items[j]!
        const bKey = `${b.platform}:${b.uid}`
        if (a.platform === b.platform || skippedDuplicateKeys.has(bKey)) continue
        const pairEval = evaluateCrossPlatformPair(
          {
            platform: a.platform,
            uid: a.uid,
            name: a.name,
            phoneHash: a.phoneHash ?? null,
            emailHash: a.emailHash ?? null,
            attachmentSha256: a.attachmentSha256 ?? null
          },
          {
            platform: b.platform,
            uid: b.uid,
            name: b.name,
            phoneHash: b.phoneHash ?? null,
            emailHash: b.emailHash ?? null,
            attachmentSha256: b.attachmentSha256 ?? null
          }
        )
        if (!pairEval) continue
        if (pairEval.confidence === 'confirmed') {
          const keepA = priorityRank(a, i) >= priorityRank(b, j)
          const kept = keepA ? a : b
          const dup = keepA ? b : a
          skippedDuplicateKeys.add(`${dup.platform}:${dup.uid}`)
          inBatchDuplicates.push({
            keptUid: kept.uid,
            keptPlatform: kept.platform,
            keptName: kept.name,
            duplicateUid: dup.uid,
            duplicatePlatform: dup.platform,
            duplicateName: dup.name,
            confidence: 'confirmed',
            matchBy: pairEval.matchBy,
            autoDeduplicated: true,
            skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH'
          })
          if (!keepA) break
        } else {
          inBatchDuplicates.push({
            keptUid: a.uid,
            keptPlatform: a.platform,
            keptName: a.name,
            duplicateUid: b.uid,
            duplicatePlatform: b.platform,
            duplicateName: b.name,
            confidence: 'name_only',
            matchBy: pairEval.matchBy,
            autoDeduplicated: false,
            skippedReason: null
          })
          nameOnlyWarnings.push({
            uid: a.uid,
            name: a.name,
            platform: a.platform,
            peerPlatform: b.platform,
            peerUid: b.uid,
            peerName: b.name,
            peerPushStatus: 'not_pushed',
            peerBatchId: null,
            confidence: 'name_only',
            matchBy: pairEval.matchBy
          })
        }
      }
    }

    return {
      summary: {
        alreadyPushedOnPlatforms,
        inBatchDuplicates,
        nameOnlyWarnings
      },
      skippedDuplicateKeys
    }
  }

  /**
   * Executes a multi-platform batch push with automatic pre-push deduplication of confirmed
   * cross-platform duplicates within the same selection (uploading only the kept Priority-1 copy).
   */
  async executeMultiPlatformPushForHttp(
    groups: ReadonlyArray<HttpPushBatchInput>
  ): Promise<{
    results: PushBatchResult[]
    duplicateSummary: CrossPlatformPushDuplicateSummary
    skippedCandidates: Array<{ platform: PlatformId; uid: string; skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH' }>
  }> {
    const inspectedGroups: Array<{
      group: HttpPushBatchInput
      inspections: ResolvedCandidateInspection[]
    }> = []
    const flatItems: Array<{
      platform: PlatformId
      uid: string
      name: string
      phoneHash?: string | null
      emailHash?: string | null
      attachmentSha256?: string | null
      fileSourceKind?: PushMaterialSourceKind | null
      capturedAtMs?: number
    }> = []

    for (const group of groups) {
      const explicitRoundId = group.roundId?.trim() || ''
      const existingExplicitRound = explicitRoundId
        ? await this.configStore.readRoundIfExists(explicitRoundId).catch(() => null)
        : null
      const inspections = await this.inspectCandidates(
        group.platform,
        group.candidateUids,
        existingExplicitRound,
        { allowZhilianOfficialExport: group.platform === 'zhilian', accountId: group.accountId }
      )
      inspectedGroups.push({ group, inspections })
      for (const insp of inspections) {
        flatItems.push({
          platform: group.platform,
          uid: insp.canonicalUid,
          name: insp.name,
          phoneHash: insp.profileDetail?.profile.phoneHash ?? null,
          emailHash: insp.profileDetail?.profile.emailHash ?? null,
          attachmentSha256:
            insp.verifiedOriginal?.fileSourceKind === 'original_attachment'
              ? insp.verifiedOriginal.sha256
              : insp.profileDetail?.profile.attachment?.verified
                ? insp.profileDetail.profile.attachment.sha256
                : null,
          fileSourceKind: insp.verifiedOriginal?.fileSourceKind ?? null,
          capturedAtMs: Date.parse(insp.profileDetail?.profile.updatedAt ?? '') || 0
        })
      }
    }

    const { summary, skippedDuplicateKeys } =
      await this.inspectCrossPlatformPushDuplicates(flatItems)
    const skippedCandidates: Array<{
      platform: PlatformId
      uid: string
      skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH'
    }> = []
    const results: PushBatchResult[] = []

    for (const { group, inspections } of inspectedGroups) {
      const keptUids: string[] = []
      for (const insp of inspections) {
        const key = `${group.platform}:${insp.canonicalUid}`
        if (skippedDuplicateKeys.has(key)) {
          skippedCandidates.push({
            platform: group.platform,
            uid: insp.canonicalUid,
            skippedReason: 'CROSS_PLATFORM_DUPLICATE_IN_BATCH'
          })
          continue
        }
        keptUids.push(insp.canonicalUid)
      }
      if (keptUids.length === 0) continue
      const res = await this.executePushForHttp({
        ...group,
        candidateUids: keptUids
      })
      results.push(res)
    }

    return { results, duplicateSummary: summary, skippedCandidates }
  }

  /**
   * Core HTTP endpoint orchestration (`POST /api/recruiting/zhiyu/push`):
   * preserves exact HTTP error semantics (`ZhiyuClientError`) while sharing alias normalization,
   * direct-push round materialization, dynamic platform account resolution, and post-push store sync.
   */
  async executePushForHttp(input: HttpPushBatchInput): Promise<PushBatchResult> {
    const lockKeys = await this.resolveLockKeys(input.platform, input.candidateUids, input.accountId)
    return this.withUidLocks(lockKeys, () => this.executePushForHttpUnlocked(input))
  }

  private async executePushForHttpUnlocked(input: HttpPushBatchInput): Promise<PushBatchResult> {
    const explicitRoundId = input.roundId?.trim() || ''
    const existingExplicitRound = explicitRoundId
      ? await this.configStore.readRoundIfExists(explicitRoundId).catch(() => null)
      : null
    const allowZhilianOfficialExport = input.platform === 'zhilian'
    const initialInspections = await this.inspectCandidates(
      input.platform,
      input.candidateUids,
      existingExplicitRound,
      { allowZhilianOfficialExport, accountId: input.accountId }
    )
    const inferredJobTitle =
      input.jobTitle?.trim() ||
      existingExplicitRound?.jobContext?.title?.trim() ||
      initialInspections.find((i) => i.jobTitle)?.jobTitle?.trim() ||
      '招聘筛选'
    const effectivePushAccountId =
      input.accountId?.trim() ||
      initialInspections.find((i) => i.profileDetail?.profile.accountId)?.profileDetail?.profile
        .accountId ||
      null
    const resolvedRoundId =
      explicitRoundId ||
      buildDirectPushRoundId(input.platform, inferredJobTitle, effectivePushAccountId)
    const existingRound =
      resolvedRoundId === explicitRoundId
        ? existingExplicitRound
        : await this.configStore.readRoundIfExists(resolvedRoundId).catch(() => null)
    const inspections =
      resolvedRoundId === explicitRoundId
        ? initialInspections
        : await this.inspectCandidates(input.platform, input.candidateUids, existingRound, {
            allowZhilianOfficialExport,
            accountId: input.accountId
          })

    // Pre-push cross-platform duplicate guard (block confirmed already-pushed unless explicitly acknowledged)
    const crossCheck = await this.inspectCrossPlatformPushDuplicates(
      inspections.map((insp) => ({
        platform: input.platform,
        uid: insp.canonicalUid,
        name: insp.name,
        phoneHash: insp.profileDetail?.profile.phoneHash ?? null,
        emailHash: insp.profileDetail?.profile.emailHash ?? null,
        attachmentSha256:
          insp.verifiedOriginal?.fileSourceKind === 'original_attachment'
            ? insp.verifiedOriginal.sha256
            : insp.profileDetail?.profile.attachment?.verified
              ? insp.profileDetail.profile.attachment.sha256
              : null,
        fileSourceKind: insp.verifiedOriginal?.fileSourceKind ?? null,
        capturedAtMs: Date.parse(insp.profileDetail?.profile.updatedAt ?? '') || 0
      }))
    )
    if (
      crossCheck.summary.alreadyPushedOnPlatforms.length > 0 &&
      input.allowCrossPlatformDuplicatePush !== true
    ) {
      const desc = crossCheck.summary.alreadyPushedOnPlatforms
        .map(
          (w) =>
            `${w.name}（已在 ${w.peerPlatform} 推送知遇，命中：${formatCrossPlatformMatchByLabels(w.matchBy).join('/')}）`
        )
        .join('；')
      throw new ZhiyuClientError(
        'CROSS_PLATFORM_ALREADY_PUSHED',
        `检测到跨平台重复候选人已推送过知遇，已自动阻断防重复上传：${desc}。如确需重复推送，请显式确认 allowCrossPlatformDuplicatePush=true。`
      )
    }

    await this.materializeRoundForPush({
      roundId: resolvedRoundId,
      platform: input.platform,
      jobTitle: inferredJobTitle,
      inspections,
      existingRound
    })
    const firstCandidateAccount =
      (input.accountId || input.accountLabel
        ? {
            accountId: input.accountId ?? null,
            accountLabel: input.accountLabel ?? null
          }
        : undefined) ??
      inspections
        .map((i) => ({
          accountId: i.profileDetail?.profile.accountId ?? i.existingRoundCandidate?.accountId ?? null,
          accountLabel:
            i.profileDetail?.profile.accountLabel ?? i.existingRoundCandidate?.accountLabel ?? null
        }))
        .find((a) => Boolean(a.accountId || a.accountLabel))
    const account = await this.resolveChannelAccount(
      input.platform,
      input.account,
      firstCandidateAccount
    )
    const canonicalUids = inspections.map((i) => i.canonicalUid)

    try {
      const result = await this.zhiyuClient.pushBatch({
        roundId: resolvedRoundId,
        platform: input.platform,
        candidateUids: canonicalUids.length > 0 ? canonicalUids : input.candidateUids,
        reviewerIds: input.reviewerIds,
        account,
        accountId: firstCandidateAccount?.accountId ?? effectivePushAccountId ?? null,
        title: input.title,
        reportMarkdown: input.reportMarkdown,
        confirmedByUser: input.confirmedByUser,
        requestId: input.requestId,
        appendTo: input.appendTo,
        revisionReason: input.revisionReason,
        recommendedJobTitle: input.recommendedJobTitle,
        recommendedJobKey: input.recommendedJobKey,
        allowZhilianOfficialExport
      })
      if (result.transaction.status === 'succeeded') {
        this.blockerWatcher?.markZhiyuAutoPushRecovered()
        if (input.reviewerProfiles?.length) {
          const selectedIdSet = new Set(input.reviewerIds.map((id) => id.trim()).filter(Boolean))
          const matchedProfiles = input.reviewerProfiles.filter((r) =>
            selectedIdSet.has(r.userId.trim())
          )
          if (matchedProfiles.length > 0) {
            await this.configStore.recordRecentReviewers(matchedProfiles).catch(() => undefined)
          }
        }
      }
      return result
    } finally {
      await this.syncPostPushStores(resolvedRoundId, input.platform)
    }
  }

  /**
   * Host-only deterministic automatic push execution for Finalized-JD auto-push (Item #230).
   * Acquires per-canonical-UID single-flight lock (non-blocking fast-fail if already pushing),
   * enforces Strategy 2 SHA-256 original attachment & idempotency gates, invokes `ZhiyuClient.pushBatch`
   * with `pushMode: 'auto'` and Beijing same-day smart auto-append, and syncs TalentPool + CaptureBatch + SSE.
   */
  async executeAutoPush(input: AutoPushExecuteInput): Promise<{
    result: PushBatchResult
    canonicalUid: string
    requestId: string
    roundId: string
    account: string
  }> {
    const lockKeys = await this.resolveLockKeys(input.platform, [input.candidateUid], input.accountId)
    if (lockKeys.some((k) => this.activeUidLocks.has(k))) {
      throw new ZhiyuClientError(
        'PUSH_IN_PROGRESS',
        '该候选人正在推送知遇中，已跳过并发重复触发。'
      )
    }

    return this.withUidLocks(lockKeys, async () => {
      const uniqueReviewerIds = [
        ...new Set(input.reviewerIds.map((r) => r.trim()).filter(Boolean))
      ]
      if (uniqueReviewerIds.length === 0) {
        throw new ZhiyuClientError('NO_REVIEWERS_SELECTED', '未绑定默认知遇业务面试官')
      }

      const explicitRoundId = input.roundId?.trim() || ''
      const existingExplicitRound = explicitRoundId
        ? await this.configStore.readRoundIfExists(explicitRoundId).catch(() => null)
        : null
      // Layer 2 Defense: executeAutoPush strictly rejects `platform_online_export` for ALL platforms.
      const initialInspections = await this.inspectCandidates(
        input.platform,
        [input.candidateUid],
        existingExplicitRound,
        { allowZhilianOfficialExport: false, accountId: input.accountId }
      )
      const firstInsp = initialInspections[0]
      if (!firstInsp) {
        throw new ZhiyuClientError('CANDIDATE_NOT_FOUND', `未找到候选人：${input.candidateUid}`)
      }
      if (firstInsp.pushState.status === 'succeeded') {
        throw new ZhiyuClientError(
          'CANDIDATE_ALREADY_PUSHED',
          `候选人「${firstInsp.name}」已推送至知遇（批次 ${firstInsp.pushState.batchId ?? '已记录'}）。`,
          { requestId: firstInsp.pushState.requestId ?? undefined }
        )
      }
      if (firstInsp.pushState.status === 'unknown') {
        throw new ZhiyuClientError(
          'PUSH_LOCKED_UNKNOWN',
          firstInsp.pushState.lastError ||
            `候选人「${firstInsp.name}」处于推送未知态（退出码 4），已锁定禁止重发。`,
          { exitCode: 4, requestId: firstInsp.pushState.requestId ?? undefined }
        )
      }
      if (firstInsp.pushState.status === 'pushing') {
        throw new ZhiyuClientError(
          'PUSH_IN_PROGRESS',
          `候选人「${firstInsp.name}」正在推送知遇中。`,
          { requestId: firstInsp.pushState.requestId ?? undefined }
        )
      }
      if (!firstInsp.verifiedOriginal) {
        throw new ZhiyuClientError(
          firstInsp.missingCode || 'ORIGINAL_ATTACHMENT_REQUIRED',
          firstInsp.missingReason || `候选人「${firstInsp.name}」缺少已核验的本人附件原件。`
        )
      }

      const authStatus = await this.zhiyuClient.getAuthStatus(false)
      if (!authStatus.authenticated) {
        throw new ZhiyuClientError(
          'ZHIYU_AUTH_REQUIRED',
          authStatus.error || ZHIYU_AUTH_REQUIRED_BOT_MESSAGE,
          { status: 401 }
        )
      }

      const sourceJobTitle =
        input.jobTitle.trim() ||
        existingExplicitRound?.jobContext.title?.trim() ||
        firstInsp.jobTitle?.trim() ||
        '招聘筛选'
      const effectiveTargetJobTitle =
        input.recommendedJobTitle?.trim() || sourceJobTitle
      const effectiveAutoAccountId =
        input.accountId?.trim() ||
        firstInsp.profileDetail?.profile.accountId?.trim() ||
        firstInsp.existingRoundCandidate?.accountId?.trim() ||
        null
      const resolvedRoundId =
        explicitRoundId ||
        buildDirectPushRoundId(input.platform, sourceJobTitle, effectiveAutoAccountId)
      const existingRound =
        resolvedRoundId === explicitRoundId
          ? existingExplicitRound
          : await this.configStore.readRoundIfExists(resolvedRoundId).catch(() => null)
      const inspections =
        resolvedRoundId === explicitRoundId
          ? initialInspections
          : await this.inspectCandidates(input.platform, [firstInsp.canonicalUid], existingRound, {
              allowZhilianOfficialExport: false,
              accountId: input.accountId
            })

      await this.materializeRoundForPush({
        roundId: resolvedRoundId,
        platform: input.platform,
        jobTitle: sourceJobTitle,
        inspections,
        existingRound
      })

      const slotHint = {
        accountId:
          input.accountId ??
          firstInsp.profileDetail?.profile.accountId ??
          firstInsp.existingRoundCandidate?.accountId ??
          null,
        accountLabel:
          input.accountLabel ??
          firstInsp.profileDetail?.profile.accountLabel ??
          firstInsp.existingRoundCandidate?.accountLabel ??
          null
      }
      const account = await this.resolveChannelAccount(input.platform, null, slotHint)
      const requestId = buildDeterministicAutoPushRequestId({
        platform: input.platform,
        canonicalUid: firstInsp.canonicalUid,
        attachmentSha256: input.attachmentSha256 || firstInsp.verifiedOriginal.sha256,
        jobKey: input.jobKey,
        targetJobTitle: effectiveTargetJobTitle,
        reviewerIds: uniqueReviewerIds
      })

      try {
        const result = await this.zhiyuClient.pushBatch({
          roundId: resolvedRoundId,
          platform: input.platform,
          candidateUids: [firstInsp.canonicalUid],
          reviewerIds: uniqueReviewerIds,
          account,
          accountId: slotHint.accountId ?? effectiveAutoAccountId,
          confirmedByUser: true,
          requestId,
          recommendedJobTitle: input.recommendedJobTitle?.trim() || undefined,
          recommendedJobKey: input.recommendedJobKey?.trim() || undefined,
          pushMode: 'auto',
          allowZhilianOfficialExport: false,
          autoPushAuthorization: {
            jobKey: input.jobKey,
            enabledAt: input.enabledAt
          }
        })
        if (result.transaction.status === 'succeeded') {
          this.blockerWatcher?.markZhiyuAutoPushRecovered()
          if (input.reviewerProfiles?.length) {
            const selectedIdSet = new Set(uniqueReviewerIds)
            const matchedProfiles = input.reviewerProfiles.filter((r) =>
              selectedIdSet.has(r.userId.trim())
            )
            if (matchedProfiles.length > 0) {
              await this.configStore.recordRecentReviewers(matchedProfiles).catch(() => undefined)
            }
          }
        }
        return {
          result,
          canonicalUid: firstInsp.canonicalUid,
          requestId,
          roundId: resolvedRoundId,
          account
        }
      } finally {
        await this.syncPostPushStores(resolvedRoundId, input.platform)
      }
    })
  }

  /**
   * Controlled Bot tool orchestration (`recruit_zhiyu_push`, Mode B):
   * - `execute: false` (default): 0 network writes, 0 disk writes; returns per-candidate Strategy 2 preview.
   * - `execute: true`: enforces `confirmedByUser: true`, exit-code-4 `unknown`/in-progress/already-pushed locks,
   *   Strategy 2 SHA-256 original attachment gate (all-or-nothing 0-network block), and Zhiyu OneID auth check
   *   before executing the unified Strategy 2 push and syncing `TalentPoolStore` + `CaptureBatchStore` + SSE.
   */
  async previewOrExecuteBotPush(input: BotPushBatchInput): Promise<BotPushBatchResult> {
    if (input.execute === true) {
      const scopedAcc = this.resolveScopedSlotAccountId(
        input.platform,
        input.accountId,
        input.account
      )
      const lockKeys = await this.resolveLockKeys(
        input.platform,
        input.candidateUids,
        scopedAcc
      )
      return this.withUidLocks(lockKeys, () => this.previewOrExecuteBotPushUnlocked(input))
    }
    return this.previewOrExecuteBotPushUnlocked(input)
  }

  private async previewOrExecuteBotPushUnlocked(
    input: BotPushBatchInput
  ): Promise<BotPushBatchResult> {
    const uniqueReviewerIds = [
      ...new Set(input.reviewerIds.map((r) => r.trim()).filter(Boolean))
    ]
    const explicitRoundId = input.roundId?.trim() || ''
    const existingExplicitRound = explicitRoundId
      ? await this.configStore.readRoundIfExists(explicitRoundId).catch(() => null)
      : null

    const allowZhilianOfficialExport = input.platform === 'zhilian'
    const scopedBotAccountId =
      this.resolveScopedSlotAccountId(input.platform, input.accountId, input.account) ?? undefined
    const initialInspections = await this.inspectCandidates(
      input.platform,
      input.candidateUids,
      existingExplicitRound,
      { allowZhilianOfficialExport, accountId: scopedBotAccountId }
    )

    const inferredJobTitle =
      input.jobTitle?.trim() ||
      existingExplicitRound?.jobContext.title ||
      initialInspections.find((i) => i.jobTitle)?.jobTitle ||
      '招聘筛选'

    const effectiveBotAccountId =
      scopedBotAccountId ||
      initialInspections.find((i) => i.profileDetail?.profile.accountId)?.profileDetail?.profile
        .accountId?.trim() ||
      initialInspections.find((i) => i.existingRoundCandidate?.accountId)?.existingRoundCandidate
        ?.accountId?.trim() ||
      null
    const effectiveRoundId =
      explicitRoundId ||
      buildDirectPushRoundId(input.platform, inferredJobTitle, effectiveBotAccountId)

    const existingRound =
      existingExplicitRound ??
      (await this.configStore.readRoundIfExists(effectiveRoundId).catch(() => null))

    const inspections =
      existingRound && !existingExplicitRound
        ? await this.inspectCandidates(input.platform, input.candidateUids, existingRound, {
            allowZhilianOfficialExport,
            accountId: scopedBotAccountId
          })
        : initialInspections

    const canonicalUids = inspections.map((i) => i.canonicalUid)
    const firstBotCandidateAccount = inspections
      .map((i) => ({
        accountId: i.profileDetail?.profile.accountId ?? i.existingRoundCandidate?.accountId ?? null,
        accountLabel:
          i.profileDetail?.profile.accountLabel ?? i.existingRoundCandidate?.accountLabel ?? null
      }))
      .find((a) => Boolean(a.accountId || a.accountLabel))
    const effectiveAccount = await this.resolveChannelAccount(
      input.platform,
      input.account,
      firstBotCandidateAccount
    )
    const effectiveTargetJobTitle = input.recommendedJobTitle?.trim() || inferredJobTitle
    const effectiveTitle =
      input.title?.trim() ||
      `${platformDisplayLabel(input.platform)}-${effectiveTargetJobTitle}-${effectiveRoundId}`
    const effectiveRequestId =
      input.requestId?.trim() ||
      buildDeterministicPushRequestId({
        platform: input.platform,
        roundId: effectiveRoundId,
        candidateUids: canonicalUids,
        reviewerIds: uniqueReviewerIds
      })

    const authStatus = await this.zhiyuClient.getAuthStatus(false)
    const zhiyuOrigin = this.zhiyuClient.getOrigin()

    const readyCandidates: BotPushReadyCandidate[] = []
    const missingOriginalCandidates: BotPushMissingOriginalCandidate[] = []
    const lockedUnknownCandidates: BotPushLockedUnknownCandidate[] = []
    const inProgressCandidates: BotPushInProgressCandidate[] = []
    const alreadyPushedCandidates: BotPushAlreadyPushedCandidate[] = []

    for (const item of inspections) {
      if (item.pushState.status === 'unknown') {
        lockedUnknownCandidates.push({
          uid: item.canonicalUid,
          requestedUid: item.requestedUid,
          name: item.name,
          requestId: item.pushState.requestId ?? null,
          reason:
            item.pushState.lastError ||
            `候选人「${item.name}」处于推送未知态（退出码 4），已锁定原 requestId，禁止换键重发。`
        })
      } else if (item.pushState.status === 'pushing') {
        inProgressCandidates.push({
          uid: item.canonicalUid,
          requestedUid: item.requestedUid,
          name: item.name,
          requestId: item.pushState.requestId ?? null
        })
      } else if (item.pushState.status === 'succeeded') {
        const batchId = item.pushState.batchId ?? null
        alreadyPushedCandidates.push({
          uid: item.canonicalUid,
          requestedUid: item.requestedUid,
          name: item.name,
          batchId,
          batchUrl: batchId ? `${zhiyuOrigin}/batches/${encodeURIComponent(batchId)}` : null,
          requestId: item.pushState.requestId ?? null
        })
      }

      if (item.verifiedOriginal) {
        if (item.pushState.status === 'not_pushed' || item.pushState.status === 'failed') {
          readyCandidates.push({
            uid: item.canonicalUid,
            requestedUid: item.requestedUid,
            name: item.name,
            filename: item.verifiedOriginal.filename,
            sha256: item.verifiedOriginal.sha256,
            sizeBytes: item.verifiedOriginal.sizeBytes,
            pushStatus: item.pushState.status,
            fileSourceKind: item.verifiedOriginal.fileSourceKind
          })
        }
      } else {
        missingOriginalCandidates.push({
          uid: item.canonicalUid,
          requestedUid: item.requestedUid,
          name: item.name,
          reason:
            item.missingReason || `候选人「${item.name}」缺少已核验的本人附件原件，禁止推送知遇。`,
          detailCode: item.missingCode || 'ORIGINAL_ATTACHMENT_REQUIRED'
        })
      }
    }

    const crossCheck = await this.inspectCrossPlatformPushDuplicates(
      inspections.map((insp) => ({
        platform: input.platform,
        uid: insp.canonicalUid,
        name: insp.name,
        phoneHash: insp.profileDetail?.profile.phoneHash ?? null,
        emailHash: insp.profileDetail?.profile.emailHash ?? null,
        attachmentSha256:
          insp.verifiedOriginal?.fileSourceKind === 'original_attachment'
            ? insp.verifiedOriginal.sha256
            : insp.profileDetail?.profile.attachment?.verified
              ? insp.profileDetail.profile.attachment.sha256
              : null,
        fileSourceKind: insp.verifiedOriginal?.fileSourceKind ?? null,
        capturedAtMs: Date.parse(insp.profileDetail?.profile.updatedAt ?? '') || 0
      }))
    )
    const crossPlatformDuplicateWarnings = crossCheck.summary
    const hasConfirmedCrossPlatformAlreadyPushed =
      crossPlatformDuplicateWarnings.alreadyPushedOnPlatforms.length > 0

    const canExecute =
      authStatus.authenticated &&
      missingOriginalCandidates.length === 0 &&
      lockedUnknownCandidates.length === 0 &&
      inProgressCandidates.length === 0 &&
      alreadyPushedCandidates.length === 0 &&
      (!hasConfirmedCrossPlatformAlreadyPushed || input.allowCrossPlatformDuplicatePush === true) &&
      readyCandidates.length > 0

    const basePayload = {
      platform: input.platform,
      roundId: effectiveRoundId,
      jobTitle: inferredJobTitle,
      title: effectiveTitle,
      account: effectiveAccount,
      requestId: effectiveRequestId,
      reviewerIds: uniqueReviewerIds,
      zhiyuAuthenticated: authStatus.authenticated,
      canExecute,
      readyCandidates,
      missingOriginalCandidates,
      lockedUnknownCandidates,
      inProgressCandidates,
      alreadyPushedCandidates,
      crossPlatformDuplicateWarnings
    }

    // 1. Preview mode (default execute: false -> 0 network writes, 0 disk writes)
    const officialExportReadyCount = readyCandidates.filter(
      (c) => c.fileSourceKind === 'platform_online_export'
    ).length
    if (input.execute !== true) {
      let nextStep =
        officialExportReadyCount > 0
          ? `待推名单包含 ${officialExportReadyCount} 位使用「智联官方导出 PDF（非候选人本人上传附件）」的候选人；请向 HR 明确说明文件来源，获确认后传 execute: true 且 confirmedByUser: true 即可推送知遇。`
          : '所有候选人均具备已核验本人原件，确认后传 execute: true 且 confirmedByUser: true 即可推送知遇。'
      if (!authStatus.authenticated) {
        nextStep = ZHIYU_AUTH_REQUIRED_BOT_MESSAGE
      } else if (lockedUnknownCandidates.length > 0) {
        nextStep = '存在推送未知态（退出码 4）锁定候选人，严禁更换 requestId 重发，请先执行只读对账。'
      } else if (missingOriginalCandidates.length > 0) {
        nextStep =
          readyCandidates.length > 0
            ? '存在缺少已核验本人原件的候选人：请先向缺原件候选人索要并下载附件原件，或请示 HR 是否仅推送已就绪人选。'
            : '全部待推候选人均缺少已核验的本人附件原件，请先向候选人索要并下载归档原件后再推知遇。'
      } else if (alreadyPushedCandidates.length > 0) {
        nextStep = '部分或全部候选人已推送至知遇，请勿重复提交；可直接复用既有批次链接。'
      } else if (hasConfirmedCrossPlatformAlreadyPushed) {
        const dupDesc = crossPlatformDuplicateWarnings.alreadyPushedOnPlatforms
          .map(
            (w) =>
              `${w.name}（已在 ${w.peerPlatform} 推过知遇，命中：${formatCrossPlatformMatchByLabels(w.matchBy).join('/')}）`
          )
          .join('；')
        nextStep = `检测到跨平台重复已推知遇：${dupDesc}。请先提醒 HR 核实；如确实需要跨平台重复推送，请获 HR 明确确认后传 allowCrossPlatformDuplicatePush: true。`
      } else if (crossPlatformDuplicateWarnings.nameOnlyWarnings.length > 0) {
        const nameDesc = crossPlatformDuplicateWarnings.nameOnlyWarnings
          .map((w) => `${w.name}（与 ${w.peerPlatform} 候选人同名）`)
          .join('、')
        nextStep = `跨平台同名提醒（不阻断）：${nameDesc}，请提示 HR 核对是否为同一人后再确认推送。`
      }
      const sourceNote =
        officialExportReadyCount > 0
          ? `（其中 ${officialExportReadyCount} 人使用智联官方导出 PDF，非本人上传附件）`
          : ''
      const crossNote = hasConfirmedCrossPlatformAlreadyPushed
        ? `，跨平台已推警告 ${crossPlatformDuplicateWarnings.alreadyPushedOnPlatforms.length} 人`
        : crossPlatformDuplicateWarnings.nameOnlyWarnings.length > 0
          ? `，跨平台同名提醒 ${crossPlatformDuplicateWarnings.nameOnlyWarnings.length} 人`
          : ''
      return {
        ...basePayload,
        ok: true,
        mode: 'preview',
        code: null,
        message: `推送预览完成：就绪 ${readyCandidates.length} 人${sourceNote}，缺原件 ${missingOriginalCandidates.length} 人，已推送 ${alreadyPushedCandidates.length} 人，未知态锁定 ${lockedUnknownCandidates.length} 人${crossNote}。`,
        exitCode: null,
        idempotent: false,
        batchId: alreadyPushedCandidates[0]?.batchId ?? null,
        batchUrl: alreadyPushedCandidates[0]?.batchUrl ?? null,
        nextStep
      }
    }

    // 2. Execute mode Hard Gate A: explicit user confirmation required
    if (input.confirmedByUser !== true) {
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'USER_CONFIRMATION_REQUIRED',
        message:
          '真实推送知遇前必须确认用户已在对话中明确指示上传知遇，并显式传入 confirmedByUser: true。',
        exitCode: null,
        idempotent: false,
        batchId: null,
        batchUrl: null,
        nextStep: '请先向 HR 确认推送名单与面试官，获得明确指令后再传 confirmedByUser: true 执行。'
      }
    }

    // 3. Execute mode Hard Gate B: transaction-level & candidate-level exit-code-4 unknown / pushing / idempotent replay
    const existingTx = await this.configStore.readPushTransaction(effectiveRequestId).catch(() => null)
    if (
      (existingTx && existingTx.status === 'unknown' && existingTx.locked) ||
      lockedUnknownCandidates.length > 0
    ) {
      const lockedReqId =
        existingTx?.requestId ??
        lockedUnknownCandidates[0]?.requestId ??
        effectiveRequestId
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'PUSH_LOCKED_UNKNOWN',
        message: `请求 ${lockedReqId} 或目标候选人处于推送未知态（退出码 4），已锁定禁止更换 requestId 重发，请执行只读对账。`,
        exitCode: 4,
        idempotent: false,
        requestId: lockedReqId,
        batchId: null,
        batchUrl: null,
        nextStep: '禁止更换 requestId 重发；请在知遇平台或校准台核实批次并执行只读对账。'
      }
    }

    if (
      (existingTx && existingTx.status === 'pushing') ||
      inProgressCandidates.length > 0
    ) {
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'PUSH_IN_PROGRESS',
        message: '目标请求或候选人正在推送知遇中，请勿重复提交。',
        exitCode: null,
        idempotent: false,
        batchId: null,
        batchUrl: null,
        nextStep: '请稍候片刻查看校准台或知遇批次状态，避免重复提交。'
      }
    }

    // Exact same requestId already succeeded -> idempotent replay (0 duplicate network writes)
    if (
      existingTx &&
      existingTx.status === 'succeeded' &&
      existingTx.batchId &&
      existingTx.platform === input.platform
    ) {
      const existingTxUidSet = new Set(existingTx.candidateUids)
      const allCovered = inspections.every((item) =>
        [...item.aliasSet].some((alias) => existingTxUidSet.has(alias))
      )
      if (allCovered) {
        const batchUrl = `${zhiyuOrigin}/batches/${encodeURIComponent(existingTx.batchId)}`
        return {
          ...basePayload,
          ok: true,
          mode: 'idempotent_replay',
          code: 'ALREADY_PUSHED',
          message: `该请求已成功推送至知遇（批次 ${existingTx.batchId}），按同 requestId 幂等返回既有批次链接，未重复上传。`,
          exitCode: 0,
          idempotent: true,
          requestId: existingTx.requestId,
          batchId: existingTx.batchId,
          batchUrl,
          nextStep: `可直接将知遇批次链接（${batchUrl}）发给 HR 或面试官审阅。`
        }
      }
    }

    if (alreadyPushedCandidates.length > 0) {
      const summary = alreadyPushedCandidates
        .map((c) => `${c.name}（批次 ${c.batchId ?? '已记录'}）`)
        .join('、')
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'CANDIDATE_ALREADY_PUSHED',
        message: `候选人已推送至知遇，已阻断防重复提交：${summary}。`,
        exitCode: null,
        idempotent: false,
        batchId: alreadyPushedCandidates[0]?.batchId ?? null,
        batchUrl: alreadyPushedCandidates[0]?.batchUrl ?? null,
        nextStep: '请告知 HR 上述候选人已推送及既有批次编号；如仅需推送其余未推人选，请剔除已推候选人后重试。'
      }
    }

    if (
      hasConfirmedCrossPlatformAlreadyPushed &&
      input.allowCrossPlatformDuplicatePush !== true
    ) {
      const summary = crossPlatformDuplicateWarnings.alreadyPushedOnPlatforms
        .map(
          (w) =>
            `${w.name}（已在 ${w.peerPlatform} 推送知遇${w.peerBatchId ? `，批次 ${w.peerBatchId}` : ''}，命中：${formatCrossPlatformMatchByLabels(w.matchBy).join('/')}）`
        )
        .join('；')
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'CROSS_PLATFORM_ALREADY_PUSHED',
        message: `检测到跨平台重复候选人已在其他平台推过知遇，已自动阻断防重复提交：${summary}。`,
        exitCode: null,
        idempotent: false,
        batchId: crossPlatformDuplicateWarnings.alreadyPushedOnPlatforms[0]?.peerBatchId ?? null,
        batchUrl: null,
        nextStep:
          '请先向 HR 提醒上述跨平台重复已推记录；若 HR 核实后明确要求重复推送，可传 allowCrossPlatformDuplicatePush: true 后重试。'
      }
    }

    // 4. Execute mode Hard Gate C: Strategy 2 strict SHA-256 original attachment check (all-or-nothing, 0 network calls)
    if (missingOriginalCandidates.length > 0) {
      const missingNames = missingOriginalCandidates.map((c) => c.name).join('、')
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'ORIGINAL_ATTACHMENT_REQUIRED',
        message: `策略 2（严格原件模式）已阻断本次推送：${missingOriginalCandidates.length} 位候选人（${missingNames}）缺少已核验的本人附件原件或 SHA-256 校验未通过（0 网络写入）。`,
        exitCode: null,
        idempotent: false,
        batchId: null,
        batchUrl: null,
        nextStep:
          readyCandidates.length > 0
            ? `已就绪 ${readyCandidates.length} 人、缺原件 ${missingOriginalCandidates.length} 人：请先向缺原件人选索要/下载原件，或请示 HR 是否先仅推已核原件的 ${readyCandidates.length} 位候选人。`
            : '请先向上述候选人索要并下载归档本人 PDF/Word 附件原件后再发起知遇推送。'
      }
    }

    // 5. Execute mode Hard Gate D: Zhiyu OneID auth check (0 network writes when unauthenticated)
    if (!authStatus.authenticated) {
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'ZHIYU_AUTH_REQUIRED',
        message: ZHIYU_AUTH_REQUIRED_BOT_MESSAGE,
        exitCode: null,
        idempotent: false,
        batchId: null,
        batchUrl: null,
        nextStep: '请引导 HR 在桌面端左侧「知遇」页完成一次 OneID 设备码授权后再重试推送。'
      }
    }

    // 6. All gates passed -> materialize direct-push round if needed & execute unified Strategy 2 push
    await this.materializeRoundForPush({
      roundId: effectiveRoundId,
      platform: input.platform,
      jobTitle: inferredJobTitle,
      inspections,
      existingRound
    })

    try {
      const pushed = await this.zhiyuClient.pushBatch({
        roundId: effectiveRoundId,
        platform: input.platform,
        candidateUids: canonicalUids,
        reviewerIds: uniqueReviewerIds,
        account: effectiveAccount,
        accountId: firstBotCandidateAccount?.accountId ?? effectiveBotAccountId,
        title: effectiveTitle,
        reportMarkdown: input.reportMarkdown,
        confirmedByUser: true,
        requestId: effectiveRequestId,
        appendTo: input.appendTo,
        revisionReason: input.revisionReason,
        recommendedJobTitle: input.recommendedJobTitle,
        recommendedJobKey: input.recommendedJobKey,
        allowZhilianOfficialExport
      })
      if (pushed.transaction.status === 'succeeded') {
        this.blockerWatcher?.markZhiyuAutoPushRecovered()
      }
      return {
        ...basePayload,
        title: pushed.transaction.title,
        ok: true,
        mode: 'pushed',
        code: null,
        message: `已成功将 ${readyCandidates.length} 位候选人推送至知遇平台发起业务筛选（批次 ${pushed.transaction.batchId}）。`,
        exitCode: 0,
        idempotent: false,
        requestId: pushed.transaction.requestId,
        batchId: pushed.transaction.batchId,
        batchUrl: pushed.batchUrl,
        nextStep: pushed.batchUrl
          ? `已同步更新校准台状态为「已推知遇」，可将批次链接（${pushed.batchUrl}）交付 HR。`
          : '已同步更新校准台状态为「已推知遇」。'
      }
    } catch (err) {
      if (err instanceof ZhiyuClientError) {
        if (err.code === 'ZHIYU_AUTH_REQUIRED') {
          return {
            ...basePayload,
            ok: false,
            mode: 'blocked',
            code: 'ZHIYU_AUTH_REQUIRED',
            message: ZHIYU_AUTH_REQUIRED_BOT_MESSAGE,
            exitCode: null,
            idempotent: false,
            zhiyuAuthenticated: false,
            canExecute: false,
            batchId: null,
            batchUrl: null,
            nextStep: '请引导 HR 在左侧「知遇」页重新完成一次设备码授权后再试。'
          }
        }
        if (err.exitCode === 4 || err.code === 'ZHIYU_WRITE_UNKNOWN' || err.code === 'PUSH_TRANSACTION_LOCKED_UNKNOWN' || err.code === 'CANDIDATE_PUSH_LOCKED_UNKNOWN') {
          return {
            ...basePayload,
            ok: false,
            mode: 'unknown',
            code: 'PUSH_LOCKED_UNKNOWN',
            message: err.message,
            exitCode: 4,
            idempotent: false,
            requestId: err.requestId ?? effectiveRequestId,
            batchId: null,
            batchUrl: null,
            nextStep: '本次写入结果未知（退出码 4），已锁定原 requestId，严禁更换 requestId 重发；请稍后在知遇或校准台执行只读对账。'
          }
        }
        return {
          ...basePayload,
          ok: false,
          mode: 'blocked',
          code: err.code,
          message: err.message,
          exitCode:
            typeof err.exitCode === 'number' && Number.isFinite(err.exitCode)
              ? Math.trunc(err.exitCode)
              : null,
          idempotent: false,
          batchId: null,
          batchUrl: null,
          nextStep: '请根据错误信息核实后重试，或引导 HR 在校准台确认。'
        }
      }
      return {
        ...basePayload,
        ok: false,
        mode: 'blocked',
        code: 'ZHIYU_PUSH_FAILED',
        message: err instanceof Error ? err.message : '推送知遇失败',
        exitCode: null,
        idempotent: false,
        batchId: null,
        batchUrl: null,
        nextStep: '请稍后重试或引导 HR 在校准台核查。'
      }
    } finally {
      await this.syncPostPushStores(effectiveRoundId, input.platform)
    }
  }
}

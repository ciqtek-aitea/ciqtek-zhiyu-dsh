import type { CandidatePushState, PlatformId, PushTransaction } from './types.js'
import {
  isComparableRealJobIdConflict,
  normalizeAccountScopeId,
  normalizeCalibrationTitle,
  normalizeOptionalAccountId,
  parseCalibrationJobKey
} from './calibration-scope.js'

export function isValidIsoTimestamp(ts: string | null | undefined): ts is string {
  if (typeof ts !== 'string') return false
  const trimmed = ts.trim()
  return trimmed.length > 0 && Number.isFinite(Date.parse(trimmed))
}

export function pickEarlierValidIso(
  a: string | null | undefined,
  b: string | null | undefined
): string | null {
  const validA = isValidIsoTimestamp(a) ? a.trim() : null
  const validB = isValidIsoTimestamp(b) ? b.trim() : null
  if (validA && validB) {
    return Date.parse(validA) <= Date.parse(validB) ? validA : validB
  }
  return validA ?? validB ?? null
}

export function pickLaterValidIso(
  a: string | null | undefined,
  b: string | null | undefined
): string | null {
  const validA = isValidIsoTimestamp(a) ? a.trim() : null
  const validB = isValidIsoTimestamp(b) ? b.trim() : null
  if (validA && validB) {
    return Date.parse(validA) >= Date.parse(validB) ? validA : validB
  }
  return validA ?? validB ?? null
}

export function extractGenuineTransactionPushTimestamp(
  tx: Pick<PushTransaction, 'status' | 'pushedAt' | 'reconciledAt' | 'updatedAt' | 'createdAt'>
): string | null {
  if (tx.status !== 'succeeded') return null
  for (const candidate of [tx.pushedAt, tx.reconciledAt, tx.updatedAt, tx.createdAt]) {
    if (isValidIsoTimestamp(candidate)) {
      return candidate.trim()
    }
  }
  return null
}

export function extractGenuinePushStateTimestamp(
  pushState: CandidatePushState | null | undefined
): string | null {
  if (!pushState || pushState.status !== 'succeeded') return null
  for (const candidate of [pushState.pushedAt, pushState.autoPushedAt, pushState.reconciledAt]) {
    if (isValidIsoTimestamp(candidate)) {
      return candidate.trim()
    }
  }
  return null
}

export function scorePushStateMetadata(state: CandidatePushState): number {
  return (
    (state.batchId ? 8 : 0) +
    (state.requestId ? 4 : 0) +
    (state.pushedJobTitle?.trim() ? 2 : 0) +
    (state.pushedJobKey?.trim() ? 1 : 0) +
    (isValidIsoTimestamp(state.pushedAt) ? 2 : 0) +
    (state.pushMode ? 2 : 0) +
    (state.reconciledAt || state.autoPushedAt || state.autoPushAttemptedAt ? 1 : 0)
  )
}

/**
 * Merges two same-rank `CandidatePushState` values without losing `pushedAt`,
 * `autoPushedAt`, `reconciledAt`, `batchId`, `requestId`, `pushMode`, `fileSourceKind`,
 * or original push-time job attribution (`pushedJobTitle`/`pushedJobKey`/`pushedAccountId`/`pushedRoundId`/`pushedOrderNo`).
 * Never overwrites an existing genuine `pushedAt` or original push-time job attribution with a newer job switch or null.
 */
export function mergeSameRankPushStates(
  current: CandidatePushState,
  incoming: CandidatePushState
): CandidatePushState {
  const curScore = scorePushStateMetadata(current)
  const incScore = scorePushStateMetadata(incoming)
  const preferred = incScore > curScore ? incoming : current
  const fallback = incScore > curScore ? current : incoming

  const mergedPushedAt = pickEarlierValidIso(current.pushedAt, incoming.pushedAt)
  const mergedAutoPushedAt = pickEarlierValidIso(current.autoPushedAt, incoming.autoPushedAt)
  const mergedReconciledAt = isValidIsoTimestamp(preferred.reconciledAt)
    ? preferred.reconciledAt.trim()
    : isValidIsoTimestamp(fallback.reconciledAt)
      ? fallback.reconciledAt.trim()
      : preferred.reconciledAt !== undefined
        ? preferred.reconciledAt
        : fallback.reconciledAt

  // Preserve original push-time job attribution whenever the same batchId is merged (never overwrite with newer job)
  const sameBatch = Boolean(
    current.batchId?.trim() &&
      incoming.batchId?.trim() &&
      current.batchId.trim() === incoming.batchId.trim()
  )
  const pickPushAttr = (
    curVal: string | null | undefined,
    incVal: string | null | undefined,
    prefVal: string | null | undefined,
    fallVal: string | null | undefined
  ): string | null | undefined => {
    if (sameBatch) {
      if (curVal?.trim()) return curVal.trim()
      if (incVal?.trim()) return incVal.trim()
    }
    if (prefVal?.trim()) return prefVal.trim()
    if (fallVal?.trim()) return fallVal.trim()
    return prefVal !== undefined ? prefVal : fallVal
  }
  const mergedPushedJobTitle = pickPushAttr(
    current.pushedJobTitle,
    incoming.pushedJobTitle,
    preferred.pushedJobTitle,
    fallback.pushedJobTitle
  )
  const mergedPushedJobKey = pickPushAttr(
    current.pushedJobKey,
    incoming.pushedJobKey,
    preferred.pushedJobKey,
    fallback.pushedJobKey
  )
  const mergedPushedAccountId = pickPushAttr(
    current.pushedAccountId,
    incoming.pushedAccountId,
    preferred.pushedAccountId,
    fallback.pushedAccountId
  )
  const mergedPushedRoundId = pickPushAttr(
    current.pushedRoundId,
    incoming.pushedRoundId,
    preferred.pushedRoundId,
    fallback.pushedRoundId
  )
  const mergedPushedOrderNo = pickPushAttr(
    current.pushedOrderNo,
    incoming.pushedOrderNo,
    preferred.pushedOrderNo,
    fallback.pushedOrderNo
  )

  const merged: CandidatePushState = {
    ...preferred,
    requestId: preferred.requestId ?? fallback.requestId ?? null,
    batchId: preferred.batchId ?? fallback.batchId ?? null,
    ...(mergedPushedAt
      ? { pushedAt: mergedPushedAt }
      : preferred.pushedAt !== undefined
        ? { pushedAt: preferred.pushedAt }
        : fallback.pushedAt !== undefined
          ? { pushedAt: fallback.pushedAt }
          : {}),
    ...(mergedReconciledAt !== undefined ? { reconciledAt: mergedReconciledAt } : {}),
    ...(preferred.pushMode || fallback.pushMode
      ? { pushMode: preferred.pushMode ?? fallback.pushMode }
      : {}),
    ...(preferred.fileSourceKind || fallback.fileSourceKind
      ? { fileSourceKind: preferred.fileSourceKind ?? fallback.fileSourceKind }
      : {}),
    ...(mergedAutoPushedAt
      ? { autoPushedAt: mergedAutoPushedAt }
      : preferred.autoPushedAt !== undefined
        ? { autoPushedAt: preferred.autoPushedAt }
        : fallback.autoPushedAt !== undefined
          ? { autoPushedAt: fallback.autoPushedAt }
          : {}),
    ...(preferred.autoPushAttemptedAt !== undefined
      ? { autoPushAttemptedAt: preferred.autoPushAttemptedAt }
      : fallback.autoPushAttemptedAt !== undefined
        ? { autoPushAttemptedAt: fallback.autoPushAttemptedAt }
        : {}),
    ...(mergedPushedJobTitle !== undefined ? { pushedJobTitle: mergedPushedJobTitle } : {}),
    ...(mergedPushedJobKey !== undefined ? { pushedJobKey: mergedPushedJobKey } : {}),
    ...(mergedPushedAccountId !== undefined ? { pushedAccountId: mergedPushedAccountId } : {}),
    ...(mergedPushedRoundId !== undefined ? { pushedRoundId: mergedPushedRoundId } : {}),
    ...(mergedPushedOrderNo !== undefined ? { pushedOrderNo: mergedPushedOrderNo } : {})
  }
  return merged
}

/**
 * Stamps original push-time job attribution onto a non-`not_pushed` `CandidatePushState`
 * ONLY for fields that are currently absent. Never overwrites existing push-time attribution
 * when a candidate later switches to a new job.
 */
export function stampPushStateJobAttribution(
  state: CandidatePushState,
  ctx: {
    jobKey?: string | null
    jobTitle?: string | null
    accountId?: string | null
    roundId?: string | null
    orderNo?: string | null
  }
): CandidatePushState {
  if (state.status === 'not_pushed') {
    return { ...state }
  }
  const existingTitle = state.pushedJobTitle?.trim() || null
  const existingKey = state.pushedJobKey?.trim() || null
  const existingAccount = normalizeOptionalAccountId(state.pushedAccountId)
  const existingRound = state.pushedRoundId?.trim() || null
  const existingOrderNo = state.pushedOrderNo?.trim() || null

  const incomingTitle = ctx.jobTitle?.trim() || null
  const incomingKey = ctx.jobKey?.trim() || null
  const incomingAccount = normalizeOptionalAccountId(ctx.accountId)
  const incomingRound = ctx.roundId?.trim() || null
  const incomingOrderNo = ctx.orderNo?.trim() || null

  const resolvedTitle = existingTitle ?? incomingTitle
  const titlesCompatibleForKey =
    !existingTitle ||
    !incomingTitle ||
    normalizeCalibrationTitle(existingTitle) === normalizeCalibrationTitle(incomingTitle)
  const resolvedKey = existingKey ?? (titlesCompatibleForKey ? incomingKey : null)
  const resolvedAccount = existingAccount ?? incomingAccount
  const resolvedRound = existingRound ?? incomingRound
  const resolvedOrderNo = existingOrderNo ?? incomingOrderNo

  return {
    ...state,
    ...(resolvedTitle ? { pushedJobTitle: resolvedTitle } : {}),
    ...(resolvedKey ? { pushedJobKey: resolvedKey } : {}),
    ...(resolvedAccount ? { pushedAccountId: resolvedAccount } : {}),
    ...(resolvedRound ? { pushedRoundId: resolvedRound } : {}),
    ...(resolvedOrderNo ? { pushedOrderNo: resolvedOrderNo } : {})
  }
}

/**
 * Verifies whether a candidate's pushState can be attributed to a specific job context
 * (used across TalentPoolStore, CaptureBatchStore, ZhiyuFeedbackSyncService, and local overview metrics).
 * Prevents a historical push on Job B from leaking onto a newly evaluated Job A after a same-account job switch.
 */
export function isPushStateCompatibleWithJob(
  state: CandidatePushState | null | undefined,
  target: {
    platform?: PlatformId | null
    accountId?: string | null
    jobTitle?: string | null
    jobKey?: string | null
    roundId?: string | null
    evaluatedJobTitles?: readonly string[] | null
  }
): boolean {
  if (!state || state.status === 'not_pushed') {
    return true
  }
  const pAcc = normalizeOptionalAccountId(state.pushedAccountId)
  const tAcc = normalizeOptionalAccountId(target.accountId)
  if (pAcc && tAcc && normalizeAccountScopeId(pAcc) !== normalizeAccountScopeId(tAcc)) {
    return false
  }

  const pTitle = normalizeCalibrationTitle(state.pushedJobTitle)
  const tTitle = normalizeCalibrationTitle(target.jobTitle)
  const pRound = state.pushedRoundId?.trim() || null
  const tRound = target.roundId?.trim() || null

  if (pTitle) {
    if (tTitle) {
      if (pTitle !== tTitle) return false
    } else if (!(pRound && tRound && pRound === tRound)) {
      return false
    }
  }

  const pRealId = parseCalibrationJobKey(state.pushedJobKey)?.comparableRealJobId ?? null
  if (pRealId && target.jobKey) {
    if (
      isComparableRealJobIdConflict({
        targetRealJobId: pRealId,
        targetPlatform: target.platform ?? null,
        sampleJobKey: target.jobKey,
        samplePlatform: target.platform ?? null
      })
    ) {
      return false
    }
  }

  // If pushState carries neither pushedJobTitle nor pushedJobKey real ID, reject auto-attribution
  // when candidate has multi-job history unless roundId explicitly proves same-round origin.
  if (!pTitle && !pRealId) {
    if (pRound && tRound && pRound !== tRound && target.evaluatedJobTitles) {
      const distinctJobs = new Set(
        target.evaluatedJobTitles.map((t) => normalizeCalibrationTitle(t)).filter(Boolean)
      )
      if (distinctJobs.size > 1) return false
    }
    if (target.evaluatedJobTitles) {
      const distinctJobs = new Set(
        target.evaluatedJobTitles.map((t) => normalizeCalibrationTitle(t)).filter(Boolean)
      )
      if (distinctJobs.size > 1 && !(pRound && tRound && pRound === tRound)) {
        return false
      }
    }
  }

  return true
}

function stripPlatformPrefixToken(rawUid: string, platform: PlatformId): string {
  const trimmed = rawUid.trim()
  const prefix = `${platform}:`
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : trimmed
}

export interface SucceededPushTransactionIndex {
  readonly byRequestId: ReadonlyMap<string, PushTransaction>
  readonly byPlatformBatchId: ReadonlyMap<string, readonly PushTransaction[]>
  readonly byPlatformUid: ReadonlyMap<string, readonly PushTransaction[]>
}

export function buildSucceededPushTransactionIndex(
  transactions: readonly PushTransaction[]
): SucceededPushTransactionIndex {
  const byRequestId = new Map<string, PushTransaction>()
  const byPlatformBatchId = new Map<string, PushTransaction[]>()
  const byPlatformUid = new Map<string, PushTransaction[]>()

  for (const tx of transactions) {
    if (tx.status !== 'succeeded') continue
    const reqId = tx.requestId?.trim()
    if (reqId && !byRequestId.has(reqId)) {
      byRequestId.set(reqId, tx)
    }
    const batchId = tx.batchId?.trim()
    if (batchId) {
      const key = `${tx.platform}:${batchId}`
      const bucket = byPlatformBatchId.get(key) ?? []
      bucket.push(tx)
      byPlatformBatchId.set(key, bucket)
    }
    for (const rawUid of tx.candidateUids) {
      const trimmed = rawUid.trim()
      if (!trimmed) continue
      const bare = stripPlatformPrefixToken(trimmed, tx.platform)
      for (const token of new Set([trimmed, bare])) {
        if (!token) continue
        const key = `${tx.platform}:${token}`
        const bucket = byPlatformUid.get(key) ?? []
        if (!bucket.includes(tx)) {
          bucket.push(tx)
          byPlatformUid.set(key, bucket)
        }
      }
    }
  }

  return { byRequestId, byPlatformBatchId, byPlatformUid }
}

export interface PushTransactionLookupCandidate {
  platform: PlatformId
  uid: string
  candidateRef?: string | null
  candidateId?: string | null
  resumeId?: string | null
  aliases?: readonly string[]
  latestPushState?: CandidatePushState | null
}

function collectCandidateLookupTokens(candidate: PushTransactionLookupCandidate): Set<string> {
  const tokens = new Set<string>()
  const rawValues: Array<string | null | undefined> = [
    candidate.uid,
    candidate.candidateRef,
    candidate.candidateId,
    candidate.resumeId,
    ...(candidate.aliases ?? [])
  ]
  for (const raw of rawValues) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    tokens.add(trimmed)
    const bare = stripPlatformPrefixToken(trimmed, candidate.platform)
    if (bare) tokens.add(bare)
  }
  return tokens
}

function txCoversAnyToken(tx: PushTransaction, tokens: ReadonlySet<string>): boolean {
  for (const rawUid of tx.candidateUids) {
    const trimmed = rawUid.trim()
    if (!trimmed) continue
    if (tokens.has(trimmed)) return true
    const bare = stripPlatformPrefixToken(trimmed, tx.platform)
    if (bare && tokens.has(bare)) return true
  }
  return false
}

export interface MatchedPushTransactionEvidence {
  transaction: PushTransaction
  pushedAt: string
}

/**
 * Matches a succeeded pool candidate against local `.workbench/push-transactions/*.json`
 * records to recover a genuine historical push timestamp without EVER fabricating `now`
 * or falling back to `item.updatedAt`.
 */
export function matchSucceededPushTransaction(
  candidate: PushTransactionLookupCandidate,
  txIndex: SucceededPushTransactionIndex
): MatchedPushTransactionEvidence | null {
  const pushState = candidate.latestPushState
  const reqId = pushState?.requestId?.trim()
  if (reqId) {
    const byReq = txIndex.byRequestId.get(reqId)
    if (byReq) {
      const ts = extractGenuineTransactionPushTimestamp(byReq)
      if (ts) return { transaction: byReq, pushedAt: ts }
    }
  }

  const tokens = collectCandidateLookupTokens(candidate)
  const batchId = pushState?.batchId?.trim()
  if (batchId) {
    const byBatch = txIndex.byPlatformBatchId.get(`${candidate.platform}:${batchId}`) ?? []
    const uidMatchedInBatch = byBatch.filter((tx) => txCoversAnyToken(tx, tokens))
    const chosen =
      uidMatchedInBatch.length > 0
        ? uidMatchedInBatch
        : byBatch.length === 1
          ? byBatch
          : []
    let earliest: MatchedPushTransactionEvidence | null = null
    for (const tx of chosen) {
      const ts = extractGenuineTransactionPushTimestamp(tx)
      if (!ts) continue
      if (!earliest || Date.parse(ts) < Date.parse(earliest.pushedAt)) {
        earliest = { transaction: tx, pushedAt: ts }
      }
    }
    if (earliest) return earliest
  }

  const candidateTxs = new Set<PushTransaction>()
  for (const token of tokens) {
    const bucket = txIndex.byPlatformUid.get(`${candidate.platform}:${token}`)
    if (!bucket) continue
    for (const tx of bucket) candidateTxs.add(tx)
  }
  if (candidateTxs.size === 0) return null

  const pool = [...candidateTxs]
  const batchScoped = batchId ? pool.filter((tx) => tx.batchId?.trim() === batchId) : []
  const effectivePool = batchScoped.length > 0 ? batchScoped : pool
  let earliest: MatchedPushTransactionEvidence | null = null
  for (const tx of effectivePool) {
    const ts = extractGenuineTransactionPushTimestamp(tx)
    if (!ts) continue
    if (!earliest || Date.parse(ts) < Date.parse(earliest.pushedAt)) {
      earliest = { transaction: tx, pushedAt: ts }
    }
  }
  return earliest
}

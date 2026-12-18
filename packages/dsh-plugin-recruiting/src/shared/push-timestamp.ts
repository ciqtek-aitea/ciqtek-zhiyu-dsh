import type { CandidatePushState, PlatformId, PushTransaction } from './types.js'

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
    (isValidIsoTimestamp(state.pushedAt) ? 2 : 0) +
    (state.pushMode ? 2 : 0) +
    (state.reconciledAt || state.autoPushedAt || state.autoPushAttemptedAt ? 1 : 0)
  )
}

/**
 * Merges two same-rank `CandidatePushState` values without losing `pushedAt`,
 * `autoPushedAt`, `reconciledAt`, `batchId`, `requestId`, `pushMode`, or `fileSourceKind`.
 * Never overwrites an existing genuine `pushedAt` with a newer timestamp or null.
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
        : {})
  }
  return merged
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

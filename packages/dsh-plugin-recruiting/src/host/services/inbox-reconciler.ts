import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  CrossJobBacklogJobItem,
  CrossJobBacklogNotice,
  PlatformId
} from '../../shared/types.js'
import { evaluateBossPendingResumeAccept } from '../../shared/boss-pending-resume-accept.js'
import {
  classifyZhilianCardPayload,
  extractRawInboxRowIdentity,
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed,
  stripConflictingRefsFromRawInboxRow,
  type CandidateLedgerLookup,
  type CompactInboxItem,
  type CompactInboxProjectionResult,
  type InboxReconcileSummary,
  type LedgerBackstopCandidate
} from './compact-card-projector.js'
import type {
  HistoryInspectionSummary,
  InboxReconcileStore,
  InboxThreadReconcileRecord,
  ObservedInboxThreadInput,
  OfflineJobArchiveRecord,
  PositiveNonAttachmentMessageEvidence
} from './inbox-reconcile-store.js'
import type { JobPromptStore, SlotOnlineJobsSnapshot } from './job-prompt-store.js'
import type { CliExecutionResult, NodeCliRunner } from './node-cli-runner.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import { selectHistoricalGhostPendingThreads } from './inbox-stale-settler.js'

export type InboxReconcileMode = 'reconcile' | 'incremental' | 'full'

export interface SafetyBudgetHeadroom {
  http10mUsed: number
  http10mLimit: number | null
  http1hUsed: number
  http1hLimit: number | null
  backstopAllowed: boolean
  skipReason?: string | null
}

const ONE_HOUR_MS = 60 * 60_000
const TEN_MIN_MS = 10 * 60_000
const BACKSTOP_WINDOW_MS = 72 * 60 * 60_000
const BACKSTOP_RECHECK_GAP_MS = 4 * 60 * 60_000
const ZHILIAN_ALL_TAB_INTERVAL_MS = 60 * 60_000
const FIFTYONEJOB_MAX_HISTORY_CHECKS = 3
const BOSS_MAX_HISTORY_CHECKS = 5
const BOSS_FALLBACK_NO_TS_COOLDOWN_MS = 4 * 60 * 60_000

const ZHILIAN_BACKSTOP_MAX_1H = 110
const ZHILIAN_BACKSTOP_MAX_10M = 28
const LIEPIN_BACKSTOP_MAX_1H = 56
const LIEPIN_BACKSTOP_MAX_10M = 16

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readStr(obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!obj) return null
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  }
  return null
}

function parseTimeMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null
    return raw < 1e11 ? Math.trunc(raw * 1000) : Math.trunc(raw)
  }
  const s = String(raw).trim()
  if (!s) return null
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s)
    if (!Number.isFinite(n) || n <= 0) return null
    return n < 1e11 ? Math.trunc(n * 1000) : Math.trunc(n)
  }
  const parsed = Date.parse(s.includes(' ') && !s.includes('T') ? s.replace(' ', 'T') : s)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/**
 * Zero-HTTP read of local platform rolling safety budget state to determine whether
 * optional extra sweeps (Liepin page 2 / 72h ledger backstop) have safe headroom.
 */
export async function inspectPlatformSafetyHeadroom(
  platform: PlatformId,
  stateDir?: string | null,
  nowMs = Date.now()
): Promise<SafetyBudgetHeadroom> {
  if (platform === 'boss' || platform === '51job' || !stateDir?.trim()) {
    return {
      http10mUsed: 0,
      http10mLimit: null,
      http1hUsed: 0,
      http1hLimit: null,
      backstopAllowed: true
    }
  }
  const candidateFiles =
    platform === 'zhilian'
      ? [path.join(stateDir, 'safety-state.json'), path.join(stateDir, 'state.json')]
      : [path.join(stateDir, 'state.json'), path.join(stateDir, 'safety-state.json')]

  let timestamps: number[] = []
  for (const file of candidateFiles) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>
      const sb = asRecord(raw.safetyBudget)
      if (Array.isArray(sb?.httpTimestamps)) {
        timestamps = sb.httpTimestamps
          .map((t) => Number(t))
          .filter((t) => Number.isFinite(t) && t > nowMs - ONE_HOUR_MS && t <= nowMs + 60_000)
        break
      }
    } catch {
      // ignore missing/unreadable state file
    }
  }
  const http1hUsed = timestamps.length
  const http10mUsed = timestamps.filter((t) => t > nowMs - TEN_MIN_MS).length
  if (platform === 'zhilian') {
    const allowed = http1hUsed < ZHILIAN_BACKSTOP_MAX_1H && http10mUsed < ZHILIAN_BACKSTOP_MAX_10M
    return {
      http10mUsed,
      http10mLimit: 40,
      http1hUsed,
      http1hLimit: 150,
      backstopAllowed: allowed,
      ...(allowed ? {} : { skipReason: `budget_headroom_low(${http1hUsed}/150,10m:${http10mUsed}/40)` })
    }
  }
  const allowed = http1hUsed < LIEPIN_BACKSTOP_MAX_1H && http10mUsed < LIEPIN_BACKSTOP_MAX_10M
  return {
    http10mUsed,
    http10mLimit: 25,
    http1hUsed,
    http1hLimit: 80,
    backstopAllowed: allowed,
    ...(allowed ? {} : { skipReason: `budget_headroom_low(${http1hUsed}/80,10m:${http10mUsed}/25)` })
  }
}

/**
 * 0ms deterministic 72h greeted-without-verified-attachment ledger backstop selector.
 * Rotates by `lastCheckedAtMs ASC` (never checked first), capped at K=3 (Zhilian/BOSS) or K=2 (Liepin/51job).
 */
export function select72hBackstopCandidates(params: {
  platform: PlatformId
  ledgerIndex: CandidateLedgerLookup
  threadStates: ReadonlyMap<string, InboxThreadReconcileRecord>
  coveredKeys: ReadonlySet<string>
  headroom: SafetyBudgetHeadroom
  mutedJobIds?: ReadonlySet<string>
  nowMs?: number
}): { candidates: LedgerBackstopCandidate[]; skippedReason: string | null } {
  const { platform, ledgerIndex, threadStates, coveredKeys, headroom, mutedJobIds } = params
  const nowMs = params.nowMs ?? Date.now()
  if (!headroom.backstopAllowed) {
    return { candidates: [], skippedReason: headroom.skipReason ?? 'budget_headroom_low' }
  }

  const maxK = platform === 'zhilian' || platform === 'boss' ? 3 : 2
  const eligible: Array<{
    uid: string
    candidateRef: string | null
    jobId: string | null
    greetedAtMs: number
    lastCheckedAtMs: number
  }> = []

  for (const [uid, greetedAtMs] of ledgerIndex.greetedAtMs.entries()) {
    if (!uid || !Number.isFinite(greetedAtMs)) continue
    const ageMs = nowMs - greetedAtMs
    if (ageMs < 0 || ageMs > BACKSTOP_WINDOW_MS) continue
    if (ledgerIndex.verifiedAttachmentUids.has(uid)) continue
    if (ledgerIndex.rejectedUids.has(uid)) continue

    const pool = ledgerIndex.poolUids.get(uid)
    if (pool?.hasOriginalAttachment === true) continue

    const thread = threadStates.get(uid)
    if (thread?.attachmentState === 'downloaded_verified') continue
    if (thread?.replyTriageState === 'declined') continue
    if (thread?.jobId && mutedJobIds?.has(thread.jobId)) continue

    // Check if already covered in current fast sweep (by uid or any known alias)
    let isCovered = coveredKeys.has(uid)
    if (!isCovered) {
      const aliases = ledgerIndex.uidToAliases.get(uid)
      if (aliases) {
        for (const a of aliases) {
          if (coveredKeys.has(a)) {
            isCovered = true
            break
          }
        }
      }
    }
    if (isCovered) continue

    const lastCheckedAtMs = thread?.lastCheckedAtMs ?? 0
    if (lastCheckedAtMs > 0 && nowMs - lastCheckedAtMs <= BACKSTOP_RECHECK_GAP_MS) {
      continue
    }

    const revAliases = ledgerIndex.uidToAliases.get(uid)
    const candidateRef =
      thread?.candidateRef ?? (revAliases && revAliases.size > 0 ? [...revAliases][0]! : null)
    eligible.push({
      uid,
      candidateRef,
      jobId: thread?.jobId ?? null,
      greetedAtMs,
      lastCheckedAtMs
    })
  }

  eligible.sort((a, b) => {
    if (a.lastCheckedAtMs !== b.lastCheckedAtMs) return a.lastCheckedAtMs - b.lastCheckedAtMs
    return b.greetedAtMs - a.greetedAtMs
  })

  const candidates: LedgerBackstopCandidate[] = eligible.slice(0, maxK).map((e) => ({
    platform,
    uid: e.uid,
    candidateRef: e.candidateRef,
    ...(e.jobId ? { jobId: e.jobId } : {}),
    greetedAt: new Date(e.greetedAtMs).toISOString(),
    lastCheckedAt: e.lastCheckedAtMs > 0 ? new Date(e.lastCheckedAtMs).toISOString() : null,
    reason: 'greeted_within_72h_no_verified_attachment'
  }))

  return { candidates, skippedReason: null }
}

/**
 * Extracts the real numeric platform userId (e.g. Zhilian/BOSS staff UID) from CLI payloads so
 * sender comparison never compares numeric platform UIDs against DSH slot IDs like `"default"` or `"slot-2"`.
 */
export function extractPlatformOwnUserId(
  data: Record<string, unknown> | null | undefined
): string | null {
  if (!data) return null
  const idObj = asRecord(data.identity)
  const nestedIdObj = asRecord(idObj?.identity)
  const respObj = asRecord(data.response)
  const respIdObj = asRecord(respObj?.identity)
  const candidates = [
    readStr(idObj, ['userId', 'uid', 'staffId']),
    readStr(nestedIdObj, ['userId', 'uid', 'staffId']),
    readStr(respIdObj, ['userId', 'uid', 'staffId']),
    readStr(data, ['expectedUserId', 'staffId', 'ownUid']),
    readStr(data, ['accountId'])
  ]
  for (const cand of candidates) {
    if (cand && /^\d+$/.test(cand)) return cand
  }
  return null
}

/**
 * Inspects a single conversation history payload across all 4 platforms to extract
 * zero-PII reconcile signals (pending attachments, unanswered questions, decline intent, aliases).
 */
export function analyzeHistoryMessagesForReconcile(
  platform: PlatformId,
  data: Record<string, unknown> | null | undefined,
  ownAccountId?: string | null,
  options: {
    isPartialResult?: boolean
    negativeSelfHealAllowed?: boolean
    expectedTargetUid?: string | null
  } = {}
): HistoryInspectionSummary {
  if (!data) return {}
  const nestedData = asRecord(data.data)
  const respData = asRecord(asRecord(data.response)?.data)
  const rawMessages =
    (Array.isArray(data.messages) && data.messages) ||
    (Array.isArray(data.items) && data.items) ||
    (Array.isArray(nestedData?.messages) && nestedData.messages) ||
    (Array.isArray(nestedData?.items) && nestedData.items) ||
    (Array.isArray(respData?.messages) && respData.messages) ||
    (Array.isArray(respData?.list) && respData.list) ||
    []

  const explicitNumericOwn =
    ownAccountId && /^\d+$/.test(ownAccountId.trim()) ? ownAccountId.trim() : null
  const effectiveOwnUid =
    explicitNumericOwn ??
    extractPlatformOwnUserId(data) ??
    (ownAccountId && ownAccountId.trim() !== 'default' && !/^slot-\d+$/i.test(ownAccountId.trim())
      ? ownAccountId.trim()
      : null)

  const upstreamStateObj = asRecord(data.pendingResumeAcceptState)
  const upstreamInsufficient = upstreamStateObj?.status === 'insufficient_evidence'
  const hasTopLevelPendingEvidence =
    Array.isArray(data.pendingEvidence) && data.pendingEvidence.length > 0
  const explicitIncomplete =
    data.complete === false ||
    data.historyComplete === false ||
    data.partial === true ||
    data.truncated === true ||
    data.stoppedEarly === true ||
    Boolean(data.failure) ||
    hasTopLevelPendingEvidence ||
    options.isPartialResult === true ||
    options.negativeSelfHealAllowed === false ||
    upstreamInsufficient
  const explicitComplete =
    data.complete === true || data.historyComplete === true
  const historyComplete = !explicitIncomplete && explicitComplete && rawMessages.length > 0
  const negativeSelfHealAllowed =
    historyComplete &&
    data.negativeSelfHealAllowed !== false &&
    options.negativeSelfHealAllowed !== false
  let pendingResumeAcceptState: 'valid' | 'invalid' | 'insufficient_evidence' | undefined

  const aliases = new Set<string>()
  const inspectedMsgIds: string[] = []
  const validAttachmentIds = new Set<string>()
  const positiveNonAttachmentEvidence: PositiveNonAttachmentMessageEvidence[] = []
  let attachmentVerificationRequired = data.attachmentVerificationRequired === true
  let latestMsgTimeMs: number | null = parseTimeMs(data.latestMessageTs)
  let latestMsgId: string | null = readStr(data, ['latestMessageId'])
  let lastMessageSenderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM' | null = null
  let lastMsgSenderRankTs = -1
  const upstreamAttachments =
    (Array.isArray(data.attachments) && data.attachments) ||
    (Array.isArray(respData?.attachments) && respData.attachments) ||
    []
  let hasPendingAttachment =
    upstreamAttachments.length > 0 ||
    data.hasAttachmentEvidence === true ||
    data.hasPendingAttachment === true ||
    upstreamStateObj?.hasAttachmentEvidence === true ||
    upstreamStateObj?.hasPendingAttachment === true
  let pendingResumeAccept = false
  let hasUnansweredQuestion = false
  let needsHrDecision = false
  let candidateDeclined = false
  let lastCandidateText = ''
  let lastCandidateTimeMs = 0
  let lastStaffTimeMs = 0

  for (const rawMsg of rawMessages) {
    const rec = asRecord(rawMsg)
    if (!rec) continue
    const msgId = readStr(rec, ['id', 'mid', 'msgId', 'messageId', 'idServer'])
    if (msgId) inspectedMsgIds.push(msgId)
    const msgTs = parseTimeMs(rec.time ?? rec.sendTime ?? rec.createTime ?? rec.timestamp ?? rec.sentAt)
    if (msgTs !== null && (latestMsgTimeMs === null || msgTs >= latestMsgTimeMs)) {
      latestMsgTimeMs = msgTs
      if (msgId) latestMsgId = msgId
    }

    // Determine sender direction
    let isStaff = false
    let isSystem = false
    if (rec.isSelf === true || rec.fromSelf === true || rec.isMe === true) {
      isStaff = true
    } else {
      const dir = readStr(rec, ['direction'])?.toLowerCase() ?? ''
      const role = readStr(rec, ['senderRole', 'senderType', 'sender'])?.toLowerCase() ?? ''
      const fromObj = asRecord(rec.from)
      const fromUid = readStr(fromObj, ['uid']) ?? readStr(rec, ['from', 'senderId', 'sender'])
      if (
        dir === 'outbound' ||
        dir === 'out' ||
        dir === 'sent' ||
        role === 'staff' ||
        role === 'hr' ||
        role === 'recruiter' ||
        role === 'self' ||
        role === 'me'
      ) {
        isStaff = true
      } else if (role === 'system' || role === 'sys' || fromUid === '0' || fromUid?.toLowerCase() === 'system') {
        isSystem = true
      } else if (effectiveOwnUid && fromUid && fromUid === effectiveOwnUid) {
        isStaff = true
      }
    }

    // Extract text & structured card signals
    const bodyObj = asRecord(rec.body)
    const dialogObj = asRecord(bodyObj?.dialog)
    const fileObj = asRecord(bodyObj?.file) ?? asRecord(rec.attachment)
    const hyperObj = asRecord(bodyObj?.hyperLink) ?? asRecord(bodyObj?.hyperlink)
    const isHyperLinkAttachment = Boolean(
      hyperObj && Number(hyperObj.hyperLinkType ?? hyperObj.hyperlinkType) === 1
    )
    let msgText =
      readStr(rec, ['text', 'message', 'msgText']) ??
      (typeof rec.content === 'string' && !rec.content.trim().startsWith('{') ? rec.content.trim() : null) ??
      readStr(bodyObj, ['text']) ??
      readStr(dialogObj, ['text']) ??
      readStr(hyperObj, ['text', 'title']) ??
      ''

    let isNonAttachmentCustomCard = false
    let parsedMsgTypeNum: number | null = null
    let isOnlineExportCard = false
    let isMessageReal177 = false
    // Zhilian structured card classification — unified across stringified JSON AND native object `content` / `type: 177`
    if (platform === 'zhilian') {
      let parsedObj: Record<string, unknown> | null = null
      if (typeof rec.content === 'string' && rec.content.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rec.content) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedObj = parsed as Record<string, unknown>
          }
        } catch {
          // ignore non-JSON content
        }
      } else if (rec.content && typeof rec.content === 'object' && !Array.isArray(rec.content)) {
        parsedObj = rec.content as Record<string, unknown>
      }
      const innerObj = asRecord(parsedObj?.content) ?? parsedObj
      const rn = readStr(innerObj, ['resumeNumber']) ?? readStr(parsedObj, ['resumeNumber'])
      if (rn) aliases.add(rn)

      const zlCard = classifyZhilianCardPayload(rec)
      parsedMsgTypeNum = zlCard.messageType
      isOnlineExportCard = zlCard.isOnlineResumeExport
      if (zlCard.attachmentVerificationRequired && !isStaff && !isSystem) {
        attachmentVerificationRequired = true
      }
      if (zlCard.isSystemCard) {
        isSystem = true
        isNonAttachmentCustomCard = true
      } else if (zlCard.isStaffRequestCard) {
        isStaff = true
        isNonAttachmentCustomCard = true
      } else if (zlCard.isNonAttachmentCard) {
        isNonAttachmentCustomCard = true
      }
      const attId =
        zlCard.attachmentIdText ??
        readStr(innerObj, ['attachmentIdText', 'attachmentId', 'resumeAttachmentId'])
      const isRealAttachmentCard =
        zlCard.isExplicitType177Attachment &&
        !isStaff &&
        !isSystem &&
        !isNonAttachmentCustomCard &&
        !isOnlineExportCard
      if (isRealAttachmentCard) {
        isMessageReal177 = true
        hasPendingAttachment = true
        if (attId) validAttachmentIds.add(attId)
      }
      if (!msgText && !isSystem && innerObj) {
        msgText = readStr(innerObj, ['text', 'title', 'fileName', 'filename']) ?? ''
      }
    } else if (typeof rec.content === 'string' && rec.content.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(rec.content) as Record<string, unknown>
        const inner = asRecord(parsed.content) ?? parsed
        const rn = readStr(inner, ['resumeNumber']) ?? readStr(parsed, ['resumeNumber'])
        if (rn) aliases.add(rn)
        const attId = readStr(inner, ['attachmentIdText', 'attachmentId', 'resumeAttachmentId'])
        if (attId && !isStaff && !isSystem) {
          isMessageReal177 = true
          hasPendingAttachment = true
          validAttachmentIds.add(attId)
        }
        if (!msgText && !isSystem) {
          msgText = readStr(inner, ['text', 'title', 'fileName', 'filename']) ?? ''
        }
      } catch {
        // ignore non-JSON content
      }
    }

    if (platform === 'zhilian' && /^当前沟通职位[：:]/.test(msgText.trim())) {
      isSystem = true
      isNonAttachmentCustomCard = true
    }

    const msgSenderType: 'CANDIDATE' | 'STAFF' | 'SYSTEM' = isSystem
      ? 'SYSTEM'
      : isStaff
        ? 'STAFF'
        : 'CANDIDATE'
    const senderRankTs = msgTs ?? lastMsgSenderRankTs + 1
    if (senderRankTs >= lastMsgSenderRankTs) {
      lastMsgSenderRankTs = senderRankTs
      lastMessageSenderType = msgSenderType
    }

    const msgTypeNum = Number(rec.type ?? rec.msgType)
    if (!isStaff && !isSystem) {
      if (
        !isNonAttachmentCustomCard &&
        !isOnlineExportCard &&
        ((platform !== 'zhilian' && msgTypeNum === 177) ||
          (platform === 'zhilian' && isMessageReal177) ||
          fileObj ||
          isHyperLinkAttachment ||
          rec.hasAttachment === true)
      ) {
        hasPendingAttachment = true
      }
      if (platform !== 'boss' && rec.pendingResumeAccept === true) {
        pendingResumeAccept = true
        hasPendingAttachment = true
      }
      if (msgText && !isNonAttachmentCustomCard) {
        const tsVal = msgTs ?? lastCandidateTimeMs + 1
        if (tsVal >= lastCandidateTimeMs) {
          lastCandidateTimeMs = tsVal
          lastCandidateText = msgText
        }
      }
    } else if (isStaff && msgTs !== null) {
      lastStaffTimeMs = Math.max(lastStaffTimeMs, msgTs)
    }

    // Item #558 P1-3: Record positive per-message non-attachment evidence for Zhilian weak-clue clearing
    // (strictly requires msgId + valid timestamp + explicit direction + matching participant identity +
    // non-failed status + substantive text or recognized non-attachment card; excludes real/failed/incomplete 177
    // cards and explicit candidate attachment claims).
    if (platform === 'zhilian' && !isMessageReal177 && !fileObj && rec.hasAttachment !== true) {
      const explicitTextClaim =
        msgSenderType === 'CANDIDATE' &&
        !isNonAttachmentCustomCard &&
        /(?:已发(?:送)?了?.{0,8}附件简历|附件简历.{0,6}(?:已发送|请查收)|这是我的附件简历)/.test(msgText)
      const isIncomplete177 =
        parsedMsgTypeNum === 177 || (Number.isFinite(msgTypeNum) && msgTypeNum === 177)
      const msgStatus = readStr(rec, ['status', 'sendStatus', 'state'])?.toLowerCase() ?? ''
      const isFailedOrUnsettledStatus =
        msgStatus === 'failed' ||
        msgStatus === 'error' ||
        msgStatus === 'cancelled' ||
        msgStatus === 'canceled' ||
        msgStatus === 'unknown' ||
        msgStatus === 'pending' ||
        msgStatus === 'sending' ||
        msgStatus === 'recalled'
      const fromObjCheck = asRecord(rec.from)
      const toObjCheck = asRecord(rec.to)
      const fromUidCheck =
        readStr(fromObjCheck, ['uid']) ?? readStr(rec, ['from', 'senderId', 'sender'])
      const toUidCheck =
        readStr(toObjCheck, ['uid']) ?? readStr(rec, ['to', 'receiverId', 'targetId'])
      const hasExplicitDirection = Boolean(
        rec.isSelf === true ||
          rec.fromSelf === true ||
          rec.isMe === true ||
          readStr(rec, ['direction', 'senderRole', 'senderType']) ||
          fromUidCheck ||
          isStaff ||
          isSystem
      )
      const hasSubstantivePayload = Boolean(
        isNonAttachmentCustomCard || isOnlineExportCard || msgText.trim().length > 0
      )
      const expectedUidClean = options.expectedTargetUid?.trim() || null
      const participantIdentityMatches = (() => {
        if (isSystem) return true
        if (isStaff) {
          if (effectiveOwnUid && fromUidCheck && fromUidCheck !== effectiveOwnUid) return false
          if (expectedUidClean && toUidCheck && toUidCheck !== expectedUidClean && !aliases.has(toUidCheck)) {
            return false
          }
          return true
        }
        if (expectedUidClean && fromUidCheck && fromUidCheck !== expectedUidClean && !aliases.has(fromUidCheck)) {
          return false
        }
        if (effectiveOwnUid && toUidCheck && toUidCheck !== effectiveOwnUid) {
          return false
        }
        return true
      })()
      if (
        Boolean(msgId) &&
        msgTs !== null &&
        msgTs > 0 &&
        !isFailedOrUnsettledStatus &&
        hasExplicitDirection &&
        hasSubstantivePayload &&
        participantIdentityMatches &&
        !explicitTextClaim &&
        !isIncomplete177 &&
        !data.failure
      ) {
        const msgSessionId =
          readStr(rec, ['sessionId', 'conversationId']) ??
          readStr(data, ['sessionId', 'conversationId'])
        const msgFingerprint = readStr(rec, ['lastMessageFingerprint', 'messageFingerprint'])
        positiveNonAttachmentEvidence.push({
          ...(msgId ? { msgId } : {}),
          ...(msgTs !== null ? { msgTimeMs: msgTs } : {}),
          ...(msgSessionId ? { sessionId: msgSessionId } : {}),
          ...(parsedMsgTypeNum !== null
            ? { messageType: parsedMsgTypeNum }
            : Number.isFinite(msgTypeNum)
              ? { messageType: msgTypeNum }
              : {}),
          senderType: msgSenderType,
          ...(msgFingerprint ? { fingerprint: msgFingerprint } : {})
        })
      }
    }
  }

  if (platform === 'boss') {
    const bossPendingEval = evaluateBossPendingResumeAccept(rawMessages, {
      ownUid: effectiveOwnUid,
      historyComplete: explicitIncomplete ? false : explicitComplete ? true : undefined,
      rawPayload: data
    })
    pendingResumeAcceptState = bossPendingEval.status
    if (bossPendingEval.status === 'valid') {
      pendingResumeAccept = true
      hasPendingAttachment = true
    } else {
      pendingResumeAccept = false
      if (bossPendingEval.hasPendingAttachment) {
        hasPendingAttachment = true
      }
      if (bossPendingEval.nonResumeExchangeKind && lastCandidateTimeMs >= lastStaffTimeMs) {
        needsHrDecision = true
      }
    }
  }

  if (lastCandidateText && lastCandidateTimeMs >= lastStaffTimeMs) {
    if (/不考虑|不合适|不感兴趣|不再联系|不需要|不换工作|暂不考虑|不去/.test(lastCandidateText)) {
      candidateDeclined = true
    } else if (/微信|加个?v|vx|wx|电话联系|方便.*电话|交换联系方式|联系方式/.test(lastCandidateText.toLowerCase())) {
      needsHrDecision = true
    } else if (/[？?]|请问|多少|薪资|待遇|地点|位置|班次|双休|五险|职责|具体/.test(lastCandidateText)) {
      hasUnansweredQuestion = true
    }
  }

  const candidateRef = readStr(data, ['candidateRef', 'resumeNumber', 'securityId'])
  const resumeNumber = readStr(data, ['resumeNumber'])
  const sessionId = readStr(data, ['sessionId', 'conversationId'])
  if (candidateRef) aliases.add(candidateRef)
  if (resumeNumber) aliases.add(resumeNumber)

  const reviewAction = readStr(data, ['reviewAction', 'nextAction', 'actionRequired', 'code'])
  const sessionConflict =
    reviewAction === 'VERIFY_SESSION' || data.verifySession === true || data.sessionConflict === true
  const verifyAttachment =
    reviewAction === 'VERIFY_ATTACHMENT' || data.verifyAttachment === true
  const hasPendingEvidence = Array.isArray(data.pendingEvidence) && data.pendingEvidence.length > 0
  const partialResult =
    options.isPartialResult === true ||
    data.partial === true ||
    reviewAction === 'COMMUNICATION_REVIEW_REQUIRED'

  return {
    ...(candidateRef ? { candidateRef } : {}),
    ...(resumeNumber ? { resumeNumber } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(effectiveOwnUid ? { ownAccountId: effectiveOwnUid } : {}),
    latestMsgTimeMs,
    latestMsgId,
    ...(inspectedMsgIds.length > 0 ? { inspectedMsgIds } : {}),
    hasPendingAttachment,
    ...(attachmentVerificationRequired || verifyAttachment ? { attachmentVerificationRequired: true } : {}),
    ...(validAttachmentIds.size > 0 ? { validAttachmentIds: [...validAttachmentIds] } : {}),
    ...(positiveNonAttachmentEvidence.length > 0 ? { positiveNonAttachmentEvidence } : {}),
    ...(sessionConflict ? { sessionConflict: true } : {}),
    ...(verifyAttachment ? { verifyAttachment: true } : {}),
    ...(hasPendingEvidence ? { hasPendingEvidence: true } : {}),
    ...(partialResult ? { partialResult: true } : {}),
    pendingResumeAccept,
    ...(pendingResumeAcceptState ? { pendingResumeAcceptState } : {}),
    historyComplete,
    negativeSelfHealAllowed:
      sessionConflict || verifyAttachment || hasPendingEvidence || partialResult
        ? false
        : negativeSelfHealAllowed,
    hasUnansweredQuestion,
    needsHrDecision,
    candidateDeclined,
    historyInspectedMessagesCount: rawMessages.length,
    lastMessageSenderType,
    aliases: [...aliases]
  }
}

function extractRawConversationArray(data: Record<string, unknown> | null | undefined): unknown[] {
  if (!data) return []
  const respData = asRecord(asRecord(data.response)?.data)
  const respRaw = asRecord(data.response)?.data
  if (Array.isArray(data.conversationSummaries)) return data.conversationSummaries
  if (Array.isArray(data.items)) return data.items
  if (Array.isArray(data.conversations)) return data.conversations
  if (Array.isArray(data.list)) return data.list
  if (Array.isArray(respData?.items)) return respData.items
  if (Array.isArray(respData?.list)) return respData.list
  if (Array.isArray(respData?.sessionList)) return respData.sessionList
  if (Array.isArray(respRaw)) return respRaw
  return []
}

function mergeZhilianConversationRows(unreadRows: unknown[], allRows: unknown[]): unknown[] {
  const byKey = new Map<string, Record<string, unknown>>()
  const orderedKeys: string[] = []
  const keyOf = (r: Record<string, unknown>): string | null =>
    readStr(r, ['sessionId', 'conversationId', 'uid', 'userId'])

  for (const raw of unreadRows) {
    const rec = asRecord(raw)
    if (!rec) continue
    const k = keyOf(rec)
    if (!k) continue
    byKey.set(k, rec)
    orderedKeys.push(k)
  }
  for (const raw of allRows) {
    const rec = asRecord(raw)
    if (!rec) continue
    const k = keyOf(rec)
    if (!k) continue
    if (!byKey.has(k)) {
      byKey.set(k, rec)
      orderedKeys.push(k)
    }
  }
  return orderedKeys.map((k) => byKey.get(k)!).filter(Boolean)
}

const RECENT_REPLY_THRESHOLD_MS = 48 * 60 * 60_000
const UNASSIGNED_JOB_BUCKET_ID = '__unassigned__'

export interface ComputeCrossJobBacklogNoticeParams {
  platform: PlatformId
  accountId: string
  accountLabel?: string | null
  threads: readonly InboxThreadReconcileRecord[]
  onlineSnapshot?: SlotOnlineJobsSnapshot | null
  offlineJobStates?: ReadonlyMap<string, OfflineJobArchiveRecord>
  excludeJobIds?: ReadonlySet<string>
  verifiedAttachmentUids?: ReadonlySet<string>
  verifiedAttachmentMetaByUid?: ReadonlyMap<string, { archivedAtMs: number | null }>
  nowMs?: number
}

/**
 * Deterministic engine-level cross-job backlog & closed/offline job notice builder.
 * Strictly scoped to `'boss'` and `'zhilian'` (100% zero-touch on `'liepin'` and `'51job'`).
 * Never classifies a job as offline unless `onlineSnapshot` confirms it is offline or provides a
 * fresh complete online jobs snapshot that omits it.
 */
export function computeCrossJobBacklogNotice(
  params: ComputeCrossJobBacklogNoticeParams
): CrossJobBacklogNotice | null {
  if (params.platform !== 'boss' && params.platform !== 'zhilian') {
    return null
  }
  const nowMs = params.nowMs ?? Date.now()
  const accountId = (params.accountId ?? '').trim() || 'default'
  const accountLabel = (params.accountLabel ?? '').trim() || (accountId === 'default' ? '主账号' : accountId)
  const onlineSnapshot = params.onlineSnapshot ?? null
  const offlineJobStates = params.offlineJobStates
  const excludeJobIds = params.excludeJobIds
  const verifiedAttachmentUids = params.verifiedAttachmentUids
  const verifiedAttachmentMetaByUid = params.verifiedAttachmentMetaByUid

  let mutedOfflineJobCount = 0
  if (offlineJobStates) {
    for (const rec of offlineJobStates.values()) {
      if (rec.archiveState === 'archived_muted') {
        mutedOfflineJobCount += 1
      }
    }
  }

  interface JobBucket {
    jobId: string
    jobTitle: string
    pendingDownloadCount: number
    pendingAcceptCount: number
    pendingReplyCount: number
    hasRecentReplyWithin48h: boolean
    isConfirmedOffline: boolean
    jobStatusUnknown: boolean
  }

  const buckets = new Map<string, JobBucket>()

  for (const t of params.threads) {
    const verifiedMeta =
      verifiedAttachmentMetaByUid?.get(t.uid) ??
      (t.candidateRef ? verifiedAttachmentMetaByUid?.get(t.candidateRef) : undefined)
    const unarchivedPendingIds = (t.pendingAttachmentIds ?? []).filter(
      (id) => !(t.downloadedAttachmentIds ?? []).includes(id)
    )
    const isCandidateLatest = t.lastSenderType === 'CANDIDATE'
    const hasNewerActivityAfterArchive = Boolean(
      isCandidateLatest &&
        (t.attachmentState === 'pending_download' || t.attachmentState === 'pending_accept') &&
        t.lastSeenMsgTimeMs != null &&
        verifiedMeta?.archivedAtMs != null &&
        t.lastSeenMsgTimeMs > verifiedMeta.archivedAtMs + 60_000 &&
        (unarchivedPendingIds.length > 0 ||
          t.attachmentEvidence === 'card' ||
          t.attachmentState === 'pending_accept')
    )
    const isVerifiedInLedger =
      !hasNewerActivityAfterArchive &&
      Boolean(
        verifiedAttachmentUids?.has(t.uid) ||
          (t.candidateRef && verifiedAttachmentUids?.has(t.candidateRef))
      )
    const isPendingAccept = !isVerifiedInLedger && t.attachmentState === 'pending_accept'
    const isPendingDownload = !isVerifiedInLedger && t.attachmentState === 'pending_download'
    const isPendingReply =
      (t.replyTriageState === 'needs_reply' || t.replyTriageState === 'needs_hr_decision') &&
      t.lastSenderType !== 'STAFF' &&
      t.lastSenderType !== 'SYSTEM'

    if (!isPendingAccept && !isPendingDownload && !isPendingReply) continue

    const rawJobId = (t.jobId ?? '').trim() || UNASSIGNED_JOB_BUCKET_ID
    const archiveRecord =
      rawJobId !== UNASSIGNED_JOB_BUCKET_ID ? offlineJobStates?.get(rawJobId) : undefined
    if (archiveRecord?.archiveState === 'archived_muted') continue

    const isInActiveSet =
      rawJobId !== UNASSIGNED_JOB_BUCKET_ID && Boolean(onlineSnapshot?.activeJobIds.has(rawJobId))
    const isExplicitOffline =
      rawJobId !== UNASSIGNED_JOB_BUCKET_ID && Boolean(onlineSnapshot?.offlineJobIds.has(rawJobId))
    const isConfirmedOffline =
      !isInActiveSet &&
      (isExplicitOffline ||
        Boolean(rawJobId !== UNASSIGNED_JOB_BUCKET_ID && onlineSnapshot?.hasFreshCompleteSnapshot === true))
    const jobStatusUnknown = !isInActiveSet && !isConfirmedOffline

    const resolvedTitle =
      (rawJobId !== UNASSIGNED_JOB_BUCKET_ID ? onlineSnapshot?.jobTitlesById.get(rawJobId) : undefined) ??
      archiveRecord?.jobTitle ??
      t.jobTitle ??
      (rawJobId === UNASSIGNED_JOB_BUCKET_ID ? '未归类岗位' : rawJobId)

    let bucket = buckets.get(rawJobId)
    if (!bucket) {
      bucket = {
        jobId: rawJobId,
        jobTitle: resolvedTitle,
        pendingDownloadCount: 0,
        pendingAcceptCount: 0,
        pendingReplyCount: 0,
        hasRecentReplyWithin48h: false,
        isConfirmedOffline,
        jobStatusUnknown
      }
      buckets.set(rawJobId, bucket)
    } else if (bucket.jobTitle === rawJobId && resolvedTitle !== rawJobId) {
      bucket.jobTitle = resolvedTitle
    }

    if (isPendingDownload) bucket.pendingDownloadCount += 1
    if (isPendingAccept) bucket.pendingAcceptCount += 1
    if (isPendingReply) {
      bucket.pendingReplyCount += 1
      if (
        typeof t.lastSeenMsgTimeMs === 'number' &&
        Number.isFinite(t.lastSeenMsgTimeMs) &&
        nowMs - t.lastSeenMsgTimeMs <= RECENT_REPLY_THRESHOLD_MS
      ) {
        bucket.hasRecentReplyWithin48h = true
      }
    }
  }

  const activeItems: CrossJobBacklogJobItem[] = []
  const offlineUnaskedItems: CrossJobBacklogJobItem[] = []

  for (const b of buckets.values()) {
    const totalUnresolved = b.pendingDownloadCount + b.pendingAcceptCount + b.pendingReplyCount
    if (totalUnresolved <= 0) continue

    const archiveState =
      b.jobId !== UNASSIGNED_JOB_BUCKET_ID
        ? (offlineJobStates?.get(b.jobId)?.archiveState ?? 'unasked')
        : 'unasked'

    if (b.isConfirmedOffline) {
      if (archiveState === 'archived_muted' || archiveState === 'asked_once') {
        continue
      }
      if (archiveState === 'keep_following') {
        if (excludeJobIds?.has(b.jobId)) continue
        const qualifiesActive =
          b.pendingDownloadCount >= 1 ||
          b.pendingAcceptCount >= 1 ||
          b.pendingReplyCount >= 3 ||
          (b.pendingReplyCount >= 1 && b.hasRecentReplyWithin48h)
        if (qualifiesActive) {
          activeItems.push({
            jobId: b.jobId,
            jobTitle: b.jobTitle,
            pendingDownloadCount: b.pendingDownloadCount,
            pendingAcceptCount: b.pendingAcceptCount,
            pendingReplyCount: b.pendingReplyCount,
            totalUnresolved,
            archiveState: 'keep_following'
          })
        }
        continue
      }
      // archiveState === 'unasked'
      offlineUnaskedItems.push({
        jobId: b.jobId,
        jobTitle: b.jobTitle,
        pendingDownloadCount: b.pendingDownloadCount,
        pendingAcceptCount: b.pendingAcceptCount,
        pendingReplyCount: b.pendingReplyCount,
        totalUnresolved,
        archiveState: 'unasked'
      })
      continue
    }

    if (excludeJobIds?.has(b.jobId)) continue
    const qualifiesActive =
      b.pendingDownloadCount >= 1 ||
      b.pendingAcceptCount >= 1 ||
      b.pendingReplyCount >= 3 ||
      (b.pendingReplyCount >= 1 && b.hasRecentReplyWithin48h)
    if (qualifiesActive) {
      activeItems.push({
        jobId: b.jobId,
        jobTitle: b.jobTitle,
        pendingDownloadCount: b.pendingDownloadCount,
        pendingAcceptCount: b.pendingAcceptCount,
        pendingReplyCount: b.pendingReplyCount,
        totalUnresolved,
        ...(b.jobStatusUnknown ? { jobStatusUnknown: true } : {})
      })
    }
  }

  const sortJobItems = (a: CrossJobBacklogJobItem, b: CrossJobBacklogJobItem): number => {
    const scoreA = (a.pendingDownloadCount + a.pendingAcceptCount) * 3 + a.pendingReplyCount
    const scoreB = (b.pendingDownloadCount + b.pendingAcceptCount) * 3 + b.pendingReplyCount
    if (scoreB !== scoreA) return scoreB - scoreA
    return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
  }
  activeItems.sort(sortJobItems)
  offlineUnaskedItems.sort(sortJobItems)

  const activeLiveJobsBacklog = {
    totalJobs: activeItems.length,
    pendingDownloadCount: activeItems.reduce((sum, x) => sum + x.pendingDownloadCount, 0),
    pendingAcceptCount: activeItems.reduce((sum, x) => sum + x.pendingAcceptCount, 0),
    pendingReplyCount: activeItems.reduce((sum, x) => sum + x.pendingReplyCount, 0),
    topJobs: activeItems.slice(0, 5)
  }
  const offlineJobsBacklog = {
    totalUnaskedJobs: offlineUnaskedItems.length,
    pendingDownloadCount: offlineUnaskedItems.reduce((sum, x) => sum + x.pendingDownloadCount, 0),
    pendingAcceptCount: offlineUnaskedItems.reduce((sum, x) => sum + x.pendingAcceptCount, 0),
    pendingReplyCount: offlineUnaskedItems.reduce((sum, x) => sum + x.pendingReplyCount, 0),
    topUnaskedJobs: offlineUnaskedItems.slice(0, 5)
  }

  const hasNotice = activeLiveJobsBacklog.totalJobs > 0 || offlineJobsBacklog.totalUnaskedJobs > 0

  const formatCounts = (dl: number, acc: number, rep: number): string => {
    const segs: string[] = []
    if (dl > 0) segs.push(`${dl} 份候选人附件待下载`)
    if (acc > 0) segs.push(`${acc} 份附件邀请待接收`)
    if (rep > 0) segs.push(`${rep} 条待回复`)
    return segs.join('、')
  }

  let proactiveReminderZh: string | null = null
  if (hasNotice) {
    const parts: string[] = []
    if (activeLiveJobsBacklog.totalJobs > 0) {
      const firstTitle = activeLiveJobsBacklog.topJobs[0]?.jobTitle ?? '相关岗位'
      const scopeDesc =
        activeLiveJobsBacklog.totalJobs > 1
          ? `『${firstTitle}』等 ${activeLiveJobsBacklog.totalJobs} 个岗位`
          : `『${firstTitle}』`
      const countsDesc = formatCounts(
        activeLiveJobsBacklog.pendingDownloadCount,
        activeLiveJobsBacklog.pendingAcceptCount,
        activeLiveJobsBacklog.pendingReplyCount
      )
      parts.push(
        `其他在招岗（${scopeDesc}）还有 ${countsDesc}（引擎将自动清收并归档，汇报已收与余量即可，严禁反问 HR 是否清理）`
      )
    }
    if (offlineJobsBacklog.totalUnaskedJobs > 0) {
      const firstOfflineTitle = offlineJobsBacklog.topUnaskedJobs[0]?.jobTitle ?? '历史岗位'
      const offlineDesc =
        offlineJobsBacklog.totalUnaskedJobs > 1
          ? `『${firstOfflineTitle}』等 ${offlineJobsBacklog.totalUnaskedJobs} 个已下线老岗位`
          : `『${firstOfflineTitle}』`
      const offlineCounts = formatCounts(
        offlineJobsBacklog.pendingDownloadCount,
        offlineJobsBacklog.pendingAcceptCount,
        offlineJobsBacklog.pendingReplyCount
      )
      parts.push(
        `另查到已下线老岗位${offlineDesc}下还有 ${offlineCounts}，请一次性询问 HR 是否全部忽略归档（以后不再重复提醒）`
      )
    }
    proactiveReminderZh = `【跨岗存量提醒】${parts.join('；')}。`
  }

  return {
    platform: params.platform,
    accountId,
    accountLabel,
    hasNotice,
    activeLiveJobsBacklog,
    offlineJobsBacklog,
    mutedOfflineJobCount,
    proactiveReminderZh
  }
}

export interface RunUnifiedInboxReconcileParams {
  platform: PlatformId
  accountId: string
  accountLabel?: string | null
  workspaceDir: string
  stateDir?: string
  cliRunner: NodeCliRunner
  talentPoolStore?: TalentPoolStore
  reconcileStore: InboxReconcileStore
  jobPromptStore?: JobPromptStore
  mode?: InboxReconcileMode
  tab?: string
  tag?: string
  tags?: string[]
  customLabel?: string
  jobId?: string
  targetJobIds?: string[]
  includeBackstop?: boolean
  contact?: string
  contacts?: string[]
  messageTime?: string
  chatStatus?: string[]
  before?: string
  input?: Record<string, unknown>
  resume?: boolean
  incremental?: boolean
  full?: boolean
  maxHydrate?: number
  pendingUserIds?: string[]
  maxPages?: number
  nowMs?: number
}

export interface UnifiedInboxReconcileResult {
  cliResult: CliExecutionResult<Record<string, unknown>>
  projected?: CompactInboxProjectionResult
  allItems: CompactInboxItem[]
  pendingAttachmentsCount: number
  pendingRepliesCount: number
}

/**
 * Executes the unified 4-platform `recruit_channel_inbox` workflow (reconcile / incremental / full),
 * combining fast unread/conversation sweeps, `InboxReconcileStore` cursor tracking,
 * 0ms 72h greeted-without-verified-attachment backstop, and cross-job zero-drop reporting.
 */
export async function runUnifiedInboxReconcile(
  params: RunUnifiedInboxReconcileParams
): Promise<UnifiedInboxReconcileResult> {
  const {
    platform,
    accountId,
    workspaceDir,
    stateDir,
    cliRunner,
    talentPoolStore,
    reconcileStore
  } = params
  const nowMs = params.nowMs ?? Date.now()
  const hasExplicitInboxCliFilters = Boolean(
    params.tag ||
      (params.tags && params.tags.length > 0) ||
      params.customLabel ||
      params.contact ||
      (params.contacts && params.contacts.length > 0) ||
      params.messageTime ||
      (params.chatStatus && params.chatStatus.length > 0) ||
      params.before ||
      params.input ||
      params.resume !== undefined ||
      (params.pendingUserIds && params.pendingUserIds.length > 0) ||
      params.maxPages !== undefined
  )
  const effectiveMode: InboxReconcileMode =
    params.mode ??
    (params.full === true
      ? 'full'
      : params.incremental === true || hasExplicitInboxCliFilters
        ? 'incremental'
        : 'reconcile')

  const slotMeta = await reconcileStore.getSlotMeta(platform, accountId)
  const headroom = await inspectPlatformSafetyHeadroom(platform, stateDir, nowMs)

  let primaryResult: CliExecutionResult<Record<string, unknown>>
  let rawDataForProjection: Record<string, unknown> | null = null
  let didAllTabSweep = false

  if (effectiveMode === 'reconcile') {
    if (platform === 'zhilian') {
      // Primary: 1 HTTP req unified unread sweep across ALL jobs & BOTH origins
      primaryResult = await cliRunner.channelConversations('zhilian', {
        tab: params.tab ?? '全部',
        tag: params.tag,
        tags: params.tags,
        customLabel: params.customLabel,
        unread: true,
        contact: params.contact,
        contacts: params.contacts,
        messageTime: params.messageTime,
        chatStatus: params.chatStatus,
        page: 1,
        pageSize: 50,
        workspaceDir
      })
      if (primaryResult.ok && primaryResult.data) {
        const unreadRows = extractRawConversationArray(primaryResult.data)
        let mergedRows = unreadRows
        let allTabData: Record<string, unknown> | null = null
        let allTabFailedOrPartial = false
        // Item #766: Distinguish benign pagination truncation (e.g. Zhilian `tab:"全部"` >30 historical chats
        // returning `ok: true`, `PARTIAL_OK` / `hasMore: true` / `paginated_truncation`, with verified unreadState
        // and zero network/auth/review errors) from genuine reconcile failures or degraded/review states!
        const hasZhilianItemReviewIssue = (d: Record<string, unknown>): boolean => {
          for (const rawRow of extractRawConversationArray(d)) {
            const rec = asRecord(rawRow)
            if (
              rec &&
              (rec.unreadCount === null ||
                (typeof rec.unreadCount === 'number' && rec.unreadCount < 0) ||
                rec.sessionConflict === true ||
                rec.reviewAction === 'VERIFY_SESSION' ||
                rec.verifyAttachment === true ||
                rec.reviewAction === 'VERIFY_ATTACHMENT' ||
                rec.reviewAction === 'VERIFY_ORIGINAL_REQUEST' ||
                (Array.isArray(rec.pendingEvidence) && rec.pendingEvidence.length > 0))
            ) {
              return true
            }
          }
          return false
        }
        const isZhilianRespGenuineFailureOrReview = (
          res: CliExecutionResult<Record<string, unknown>>,
          d: Record<string, unknown> | null | undefined
        ): boolean => {
          if (!res.ok || !d) return true
          const cat = String(d.truncationCategory ?? d.category ?? '').trim().toLowerCase()
          const code = String(d.code ?? d.reviewCode ?? '').trim()
          const respObj = asRecord(d.response)
          const hasBadHttpOrBizCode =
            respObj !== null &&
            typeof respObj.code === 'number' &&
            Number.isFinite(respObj.code) &&
            respObj.code !== 200
          return Boolean(
            d.ok === false ||
              d.nonAuthFailure === true ||
              hasBadHttpOrBizCode ||
              res.signal?.isAuthLost ||
              res.signal?.isRiskBlocked ||
              res.errorCode === 'READ_INCOMPLETE' ||
              res.signal?.code === 'READ_INCOMPLETE' ||
              code === 'READ_INCOMPLETE' ||
              code === 'COMMUNICATION_REVIEW_REQUIRED' ||
              d.requiresOriginalRequestReview === true ||
              d.reviewAction === 'VERIFY_ORIGINAL_REQUEST' ||
              d.nextAction === 'VERIFY_ORIGINAL_REQUEST' ||
              (Array.isArray(d.pendingEvidence) && d.pendingEvidence.length > 0) ||
              (typeof d.unknownUnreadSessions === 'number' && d.unknownUnreadSessions > 0) ||
              d.partialUnread === true ||
              d.unreadState === 'unverified_fallback' ||
              d.unreadState === 'partial_unread' ||
              (typeof d.nativeUnreadFallbackReason === 'string' &&
                d.nativeUnreadFallbackReason.trim().length > 0) ||
              cat === 'partial_read_incomplete' ||
              hasZhilianItemReviewIssue(d)
          )
        }
        const isZhilianBenignPaginationTruncation = (
          res: CliExecutionResult<Record<string, unknown>>,
          d: Record<string, unknown> | null | undefined
        ): boolean => {
          if (!d || isZhilianRespGenuineFailureOrReview(res, d)) return false
          const cat = String(d.truncationCategory ?? d.category ?? '').trim().toLowerCase()
          const hasNextPageByOrigin = Boolean(
            d.nextPageByOrigin &&
              typeof d.nextPageByOrigin === 'object' &&
              !Array.isArray(d.nextPageByOrigin) &&
              Object.keys(d.nextPageByOrigin as Record<string, unknown>).length > 0
          )
          const hasPositivePagesFetched =
            typeof d.pagesFetched === 'number' &&
            Number.isFinite(d.pagesFetched) &&
            d.pagesFetched > 0
          if (typeof d.pagesFetched === 'number' && d.pagesFetched === 0) return false
          const respObj = asRecord(d.response)
          const hasValidConversationListShape = Boolean(
            d.api === 'conversations' ||
              Array.isArray(d.conversationSummaries) ||
              Array.isArray(d.items) ||
              Array.isArray(respObj?.data)
          )
          const rows = extractRawConversationArray(d)
          // Item #771 P1:
          // 1) Upstream `recruit-zhilian conversations` (`api.mjs:127`) ALWAYS sets `complete: false`
          //    on every single-page response with `exitCode: 0, ok: true` and NO `hasMore`/`PARTIAL_OK`.
          // 2) Upstream `recruit-zhilian inbox` (`dispatch.mjs:1424-1447`) returns `status: 'partial'`
          //    + `error.code: 'INBOX_INCOMPLETE'` on normal page/watermark cap without setting
          //    `paginatedTruncation: true`.
          // Accept BOTH as benign pagination ONLY when zero genuine failure/review/degraded signals exist
          // and a valid list/pagination payload was actually read.
          const isNormalSinglePageConversations = Boolean(
            res.exitCode === 0 &&
              d.complete === false &&
              d.partial !== true &&
              d.partialInbox !== true &&
              hasValidConversationListShape
          )
          const isBenignInboxIncompletePagination = Boolean(
            (res.signal?.code === 'PARTIAL_OK' ||
              res.errorCode === 'INBOX_INCOMPLETE' ||
              String(d.code ?? '').trim() === 'INBOX_INCOMPLETE') &&
              (hasPositivePagesFetched ||
                hasNextPageByOrigin ||
                d.stoppedAtWatermark === true ||
                d.hasMore === true ||
                rows.length > 0)
          )
          return Boolean(
            cat === 'paginated_truncation' ||
              d.paginatedTruncation === true ||
              d.hasMore === true ||
              hasNextPageByOrigin ||
              d.stoppedAtWatermark === true ||
              res.signal?.partialCategory === 'paginated_truncation' ||
              isNormalSinglePageConversations ||
              isBenignInboxIncompletePagination
          )
        }
        const isZhilianRespIncomplete = (
          res: CliExecutionResult<Record<string, unknown>>,
          d: Record<string, unknown> | null | undefined
        ): boolean => {
          if (isZhilianRespGenuineFailureOrReview(res, d)) return true
          if (!d) return true
          const hasPartialFlag = d.complete === false || d.partial === true || d.partialInbox === true
          if (!hasPartialFlag) return false
          return !isZhilianBenignPaginationTruncation(res, d)
        }
        let sawBenignPaginatedTruncation = isZhilianBenignPaginationTruncation(
          primaryResult,
          primaryResult.data
        )
        const shouldAllTabSweep =
          !slotMeta.lastAllTabSweepAtMs ||
          nowMs - slotMeta.lastAllTabSweepAtMs >= ZHILIAN_ALL_TAB_INTERVAL_MS
        if (shouldAllTabSweep && headroom.backstopAllowed) {
          const allTabRes = await cliRunner.channelConversations('zhilian', {
            tab: params.tab ?? '全部',
            page: 1,
            pageSize: 30,
            workspaceDir
          })
          if (allTabRes.ok && allTabRes.data) {
            allTabData = allTabRes.data
            allTabFailedOrPartial = isZhilianRespIncomplete(allTabRes, allTabRes.data)
            if (isZhilianBenignPaginationTruncation(allTabRes, allTabRes.data)) {
              sawBenignPaginatedTruncation = true
            }
            didAllTabSweep = !allTabFailedOrPartial
            mergedRows = mergeZhilianConversationRows(
              unreadRows,
              extractRawConversationArray(allTabRes.data)
            )
          } else {
            allTabFailedOrPartial = true
          }
        }
        const primaryIncomplete = isZhilianRespIncomplete(primaryResult, primaryResult.data)
        const combinedIncomplete = primaryIncomplete || allTabFailedOrPartial
        const combinedPendingEvidence = [
          ...(Array.isArray(primaryResult.data.pendingEvidence)
            ? (primaryResult.data.pendingEvidence as unknown[])
            : []),
          ...(Array.isArray(allTabData?.pendingEvidence)
            ? (allTabData.pendingEvidence as unknown[])
            : [])
        ]
        const basePrimaryData = { ...primaryResult.data }
        if (!combinedIncomplete) {
          delete basePrimaryData.partial
          delete basePrimaryData.partialInbox
        }
        rawDataForProjection = {
          ...basePrimaryData,
          items: mergedRows,
          complete: !combinedIncomplete,
          ...(combinedIncomplete ? { partial: true } : {}),
          ...(!combinedIncomplete && sawBenignPaginatedTruncation
            ? { paginatedTruncation: true, truncationCategory: 'paginated_truncation' }
            : {}),
          ...(primaryIncomplete && primaryResult.data.hasMore === true
            ? { hasMore: true }
            : {}),
          ...(combinedPendingEvidence.length > 0
            ? { pendingEvidence: combinedPendingEvidence }
            : {})
        }
      }
    } else if (platform === 'boss') {
      // Omit `jobId` in `reconcile` mode (aligned with Zhilian) so cross-job candidate replies/attachments are never hidden
      primaryResult = await cliRunner.channelInbox('boss', {
        before: params.before,
        incremental: true,
        maxHydrate: params.maxHydrate,
        workspaceDir,
        stateDir
      })
      if (primaryResult.ok && primaryResult.data) {
        rawDataForProjection = primaryResult.data
      }
    } else if (platform === 'liepin') {
      primaryResult = await cliRunner.channelConversations('liepin', {
        pageSize: 50,
        workspaceDir
      })
      if (primaryResult.ok && primaryResult.data) {
        let rows = extractRawConversationArray(primaryResult.data)
        const sortValue = readStr(primaryResult.data, ['sortValue', 'cursor'])
        if (rows.length >= 50 && sortValue && headroom.backstopAllowed) {
          const lastRec = asRecord(rows[rows.length - 1])
          const lastSummary = asRecord(lastRec?.conversationSummary)
          const lastTs = parseTimeMs(
            lastSummary?.latestMsgTime ?? lastRec?.latestMsgTime ?? lastRec?.lastSendTime
          )
          const shouldFetchPage2 =
            !slotMeta.lastReconcileAtMs ||
            (lastTs !== null && lastTs > slotMeta.lastReconcileAtMs)
          if (shouldFetchPage2) {
            const page2 = await cliRunner.channelConversations('liepin', {
              input: { page: 2, sortValue },
              workspaceDir
            })
            if (page2.ok && page2.data) {
              rows = [...rows, ...extractRawConversationArray(page2.data)]
            }
          }
        }
        rawDataForProjection = {
          ...primaryResult.data,
          items: rows,
          complete: true
        }
      }
    } else {
      // 51job: 1 HTTP req conversations(pageSize: 50) without jobId drop
      primaryResult = await cliRunner.channelConversations('51job', {
        pageSize: 50,
        workspaceDir
      })
      if (primaryResult.ok && primaryResult.data) {
        const rows = extractRawConversationArray(primaryResult.data)
        rawDataForProjection = {
          ...primaryResult.data,
          items: rows,
          complete: true
        }
      }
    }
  } else {
    // Explicit incremental / full compatibility path
    primaryResult = await cliRunner.channelInbox(platform, {
      tab: params.tab,
      tag: params.tag,
      tags: params.tags,
      customLabel: params.customLabel,
      jobId: params.jobId,
      contact: params.contact,
      contacts: params.contacts,
      messageTime: params.messageTime,
      chatStatus: params.chatStatus,
      before: params.before,
      input: params.input,
      resume: params.resume,
      incremental: effectiveMode === 'full' ? false : params.incremental,
      full: effectiveMode === 'full',
      maxHydrate: params.maxHydrate,
      pendingUserIds: params.pendingUserIds,
      maxPages: params.maxPages,
      workspaceDir,
      stateDir
    })
    if (primaryResult.ok && primaryResult.data) {
      rawDataForProjection = primaryResult.data
    }
  }

  if (!primaryResult.ok || !rawDataForProjection) {
    return {
      cliResult: primaryResult,
      allItems: [],
      pendingAttachmentsCount: 0,
      pendingRepliesCount: 0
    }
  }

  // Item #720 R5-P1-1: Build persistent candidate ownership graph from TalentPoolStore + base ledger
  // BEFORE merging volatile runner aliases or projecting inbox rows! This guarantees that a conflicting
  // transient alias (e.g. inbox row uid=Y carrying X's resumeNumber=kxvQ_linked_001) is stripped &
  // evicted BEFORE archive index expansion, projection, and reconcileVerifiedAttachmentsFromLedger!
  const persistentBaseLedger = await inspectLocalCandidateLedger(
    platform,
    workspaceDir,
    talentPoolStore,
    accountId
  )
  const poolListedForOwnership = talentPoolStore
    ? await talentPoolStore.listTalentPool({ platform, accountId }).catch(() => ({ items: [] }))
    : { items: [] }
  const ufParent = new Map<string, string>()
  const persistentKnownTokens = new Set<string>()
  const ufFind = (x: string): string => {
    if (!ufParent.has(x)) {
      ufParent.set(x, x)
      return x
    }
    let root = x
    while (ufParent.get(root) !== root) root = ufParent.get(root)!
    let curr = x
    while (curr !== root) {
      const next = ufParent.get(curr)!
      ufParent.set(curr, root)
      curr = next
    }
    return root
  }
  const poolRootByToken = new Map<string, string>()
  const poolOwnerForUfRoot = new Map<string, string>()
  const ufUnionSafe = (canonical: string, member: string): boolean => {
    if (!canonical || !member) return false
    persistentKnownTokens.add(canonical)
    persistentKnownTokens.add(member)
    const rCanon = ufFind(canonical)
    const rMem = ufFind(member)
    if (rCanon === rMem) return true
    const poolCanon = poolOwnerForUfRoot.get(rCanon) ?? null
    const poolMem = poolOwnerForUfRoot.get(rMem) ?? null
    if (poolCanon && poolMem && poolCanon !== poolMem) return false
    ufParent.set(rMem, rCanon)
    const mergedPool = poolCanon ?? poolMem
    if (mergedPool) poolOwnerForUfRoot.set(rCanon, mergedPool)
    return true
  }
  for (const item of poolListedForOwnership.items ?? []) {
    const uid = String(item.uid ?? '').trim()
    if (!uid) continue
    const itemAcc = (typeof item.accountId === 'string' && item.accountId.trim()) || 'default'
    if (itemAcc !== accountId) continue
    const rec = item as unknown as Record<string, unknown>
    persistentKnownTokens.add(uid)
    const root = ufFind(uid)
    poolRootByToken.set(uid, root)
    poolOwnerForUfRoot.set(root, uid)
    const linked = [
      typeof item.candidateRef === 'string' ? item.candidateRef : null,
      typeof item.candidateId === 'string' ? item.candidateId : null,
      typeof item.resumeId === 'string' ? item.resumeId : null,
      typeof rec.encodeUsercId === 'string' ? rec.encodeUsercId : null,
      ...(Array.isArray(item.aliases) ? item.aliases : [])
    ]
    for (const rawTok of linked) {
      const tok = typeof rawTok === 'string' ? rawTok.trim() : ''
      if (!tok || tok === uid) continue
      const existingPoolOwner = poolRootByToken.get(tok)
      if (existingPoolOwner && ufFind(existingPoolOwner) !== ufFind(uid)) continue
      if (ufUnionSafe(uid, tok)) {
        poolRootByToken.set(tok, ufFind(uid))
      }
    }
  }
  for (const [alias, uid] of persistentBaseLedger.aliasToUid.entries()) {
    if (!alias || !uid) continue
    persistentKnownTokens.add(uid)
    ufFind(uid)
    if (alias === uid) continue
    const poolA = poolRootByToken.get(alias)
    const poolU = poolRootByToken.get(uid)
    if (poolA && (!poolU || ufFind(poolA) !== ufFind(poolU))) continue
    ufUnionSafe(uid, alias)
  }
  for (const uid of [
    ...persistentBaseLedger.verifiedAttachmentUids,
    ...persistentBaseLedger.greetedUids.keys(),
    ...persistentBaseLedger.inboundUids,
    ...persistentBaseLedger.poolUids.keys()
  ]) {
    if (uid) {
      persistentKnownTokens.add(uid)
      ufFind(uid)
    }
  }

  const resolvePersistentOwner = (tok: string | null | undefined): string | null => {
    const clean = typeof tok === 'string' ? tok.trim() : ''
    if (!clean) return null
    const poolRoot = poolRootByToken.get(clean)
    if (poolRoot) return ufFind(poolRoot)
    if (persistentKnownTokens.has(clean)) return ufFind(clean)
    return null
  }
  const isAliasConflictingWithPersistentOwner = (
    aliasTok: string | null | undefined,
    targetTok: string | null | undefined
  ): boolean => {
    const cleanAlias = typeof aliasTok === 'string' ? aliasTok.trim() : ''
    const cleanTarget = typeof targetTok === 'string' ? targetTok.trim() : ''
    if (!cleanAlias || !cleanTarget || cleanAlias === cleanTarget) return false
    const aliasOwner = resolvePersistentOwner(cleanAlias)
    if (!aliasOwner) return false
    const targetOwner = resolvePersistentOwner(cleanTarget)
    if (targetOwner) return aliasOwner !== targetOwner
    return aliasOwner !== cleanTarget
  }

  // Filter persisted & volatile aliases against persistent ownership BEFORE ledger expansion!
  const rawStoredAliases = await reconcileStore.getAliasesForSlot(platform, accountId)
  const storedAliases = new Map<string, string>()
  for (const [alias, uid] of rawStoredAliases.entries()) {
    if (!isAliasConflictingWithPersistentOwner(alias, uid)) {
      storedAliases.set(alias, uid)
    }
  }
  if (platform === 'zhilian' && typeof cliRunner.exportZhilianSlotAliases === 'function') {
    const runtimeAliases = cliRunner.exportZhilianSlotAliases()
    for (const [alias, uid] of runtimeAliases.entries()) {
      if (isAliasConflictingWithPersistentOwner(alias, uid)) {
        if (typeof cliRunner.evictZhilianSlotAlias === 'function') {
          cliRunner.evictZhilianSlotAlias(alias, uid)
        }
        continue
      }
      if (!storedAliases.has(alias)) storedAliases.set(alias, uid)
    }
  }

  // Item #720 R6-P1-1 & R6-P1-3: Collect same-batch ambiguous refs across ALL top-level and nested
  // `user`/`candidate` fields using the shared `extractRawInboxRowIdentity` helper, then strip BOTH
  // ownership-conflicting refs AND same-batch ambiguous refs BEFORE projection & archive reconciliation!
  const collectBatchAmbiguousRefs = (rawPayload: Record<string, unknown>): Set<string> => {
    const refOwners = new Map<string, Set<string>>()
    const scanArr = (arr: unknown[]) => {
      for (const rawRow of arr) {
        if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) continue
        const { uid, allSecondaryRefs } = extractRawInboxRowIdentity(rawRow as Record<string, unknown>)
        if (!uid) continue
        for (const refTok of allSecondaryRefs) {
          let owners = refOwners.get(refTok)
          if (!owners) {
            owners = new Set<string>()
            refOwners.set(refTok, owners)
          }
          owners.add(uid)
        }
      }
    }
    for (const key of ['items', 'conversations', 'conversationSummaries', 'list', 'sessions', 'rows'] as const) {
      if (Array.isArray(rawPayload[key])) scanArr(rawPayload[key] as unknown[])
    }
    const resp =
      rawPayload.response && typeof rawPayload.response === 'object' && !Array.isArray(rawPayload.response)
        ? (rawPayload.response as Record<string, unknown>)
        : null
    const respData =
      resp?.data && typeof resp.data === 'object' && !Array.isArray(resp.data)
        ? (resp.data as Record<string, unknown>)
        : null
    if (respData) {
      for (const key of ['items', 'conversations', 'list', 'sessions', 'rows'] as const) {
        if (Array.isArray(respData[key])) scanArr(respData[key] as unknown[])
      }
    }
    const ambiguous = new Set<string>()
    for (const [refTok, owners] of refOwners.entries()) {
      if (owners.size > 1) ambiguous.add(refTok)
    }
    return ambiguous
  }
  const batchAmbiguousInboxRefs = collectBatchAmbiguousRefs(rawDataForProjection)
  for (const amb of batchAmbiguousInboxRefs) {
    storedAliases.delete(amb)
    if (platform === 'zhilian' && typeof cliRunner.evictZhilianSlotAlias === 'function') {
      cliRunner.evictZhilianSlotAlias(amb)
    }
  }

  // Strip conflicting & batch-ambiguous alias fields from raw inbox rows (top-level + nested user/candidate)
  // BEFORE projection & ledger reconciliation using the shared helper from compact-card-projector!
  const sanitizeRawInboxRowArray = (rows: unknown[]): unknown[] =>
    rows.map((rawRow) =>
      stripConflictingRefsFromRawInboxRow(rawRow, (rowUid, val) => {
        const shouldStrip =
          batchAmbiguousInboxRefs.has(val) || isAliasConflictingWithPersistentOwner(val, rowUid)
        if (shouldStrip && platform === 'zhilian' && typeof cliRunner.evictZhilianSlotAlias === 'function') {
          cliRunner.evictZhilianSlotAlias(val, batchAmbiguousInboxRefs.has(val) ? undefined : rowUid)
        }
        return shouldStrip
      })
    )

  const sanitizeRawProjectionPayload = (
    rawPayload: Record<string, unknown>
  ): Record<string, unknown> => {
    const next: Record<string, unknown> = { ...rawPayload }
    for (const key of ['items', 'conversations', 'conversationSummaries', 'list', 'sessions', 'rows'] as const) {
      if (Array.isArray(next[key])) {
        next[key] = sanitizeRawInboxRowArray(next[key] as unknown[])
      }
    }
    const resp =
      next.response && typeof next.response === 'object' && !Array.isArray(next.response)
        ? ({ ...(next.response as Record<string, unknown>) } as Record<string, unknown>)
        : null
    if (resp && resp.data && typeof resp.data === 'object' && !Array.isArray(resp.data)) {
      const respData = { ...(resp.data as Record<string, unknown>) }
      for (const key of ['items', 'conversations', 'list', 'sessions', 'rows'] as const) {
        if (Array.isArray(respData[key])) {
          respData[key] = sanitizeRawInboxRowArray(respData[key] as unknown[])
        }
      }
      resp.data = respData
      next.response = resp
    }
    return next
  }
  rawDataForProjection = sanitizeRawProjectionPayload(rawDataForProjection)

  const ledgerIndex = await inspectLocalCandidateLedger(
    platform,
    workspaceDir,
    talentPoolStore,
    accountId,
    storedAliases
  )

  // Self-heal historical phantom orphan verified shells & alias mismatches across all 4 platforms
  // BEFORE loading thread states (strictly preserves pending_download when a newer message arrived after archive).
  if (ledgerIndex.verifiedAttachmentMetaByUid && ledgerIndex.verifiedAttachmentMetaByUid.size > 0) {
    const uniqueEntriesByCanonical = new Map<
      string,
      {
        canonicalUid: string
        aliases: string[]
        archivedAtMs: number | null
        sha256: string | null
        attachmentIds: string[]
      }
    >()
    for (const meta of ledgerIndex.verifiedAttachmentMetaByUid.values()) {
      if (uniqueEntriesByCanonical.has(meta.canonicalUid)) continue
      uniqueEntriesByCanonical.set(meta.canonicalUid, {
        canonicalUid: meta.canonicalUid,
        aliases: [...meta.aliases],
        archivedAtMs: meta.archivedAtMs,
        sha256: meta.sha256,
        attachmentIds: [...meta.attachmentIds]
      })
    }
    await reconcileStore
      .reconcileVerifiedAttachmentsFromLedger(
        platform,
        accountId,
        [...uniqueEntriesByCanonical.values()],
        nowMs,
        {
          isAliasAllowed: (alias, targetUid) =>
            !batchAmbiguousInboxRefs.has(alias) &&
            !isAliasConflictingWithPersistentOwner(alias, targetUid)
        }
      )
      .catch(() => undefined)
  }

  const existingThreadsList = await reconcileStore.listThreadsForSlot(platform, accountId)
  const existingThreadMap = new Map<string, InboxThreadReconcileRecord>()
  for (const t of existingThreadsList) {
    existingThreadMap.set(t.uid, t)
    if (
      t.candidateRef &&
      !batchAmbiguousInboxRefs.has(t.candidateRef) &&
      !isAliasConflictingWithPersistentOwner(t.candidateRef, t.uid)
    ) {
      existingThreadMap.set(t.candidateRef, t)
    }
  }

  const effectiveTargetJobIds =
    params.targetJobIds && params.targetJobIds.length > 0
      ? params.targetJobIds
      : params.jobId
        ? [params.jobId]
        : undefined

  // Extract real platform numeric userId (e.g. Zhilian/BOSS staff UID) for accurate STAFF vs CANDIDATE classification,
  // while keeping InboxReconcileStore keys strictly isolated by slot `accountId`.
  const ownPlatformUserId = extractPlatformOwnUserId(rawDataForProjection)

  // First projection pass to extract normalized allItems for store observation
  const initialPass = await projectCompactInboxOutputDetailed({
    platform,
    rawData: rawDataForProjection,
    workspaceDir,
    ledgerIndex,
    accountId: ownPlatformUserId ?? accountId,
    mode: effectiveMode,
    targetJobIds: effectiveTargetJobIds,
    threadStates: existingThreadMap
  })

  const isPartialRawData = Boolean(
    rawDataForProjection.partial === true ||
      rawDataForProjection.partialInbox === true ||
      rawDataForProjection.complete === false
  )
  const isBenignPaginatedRawData = Boolean(
    primaryResult.ok &&
      initialPass.projected.unreadState === 'verified' &&
      rawDataForProjection.nonAuthFailure !== true &&
      rawDataForProjection.ok !== false &&
      initialPass.projected.reviewCode !== 'COMMUNICATION_REVIEW_REQUIRED' &&
      initialPass.projected.requiresOriginalRequestReview !== true &&
      (initialPass.projected.verifySessionUids?.length ?? 0) === 0 &&
      (initialPass.projected.verifyAttachmentUids?.length ?? 0) === 0 &&
      (initialPass.projected.paginatedTruncation === true ||
        initialPass.projected.truncationCategory === 'paginated_truncation' ||
        primaryResult.signal?.partialCategory === 'paginated_truncation' ||
        (platform === 'zhilian' &&
          initialPass.projected.pagesFetched !== 0 &&
          (initialPass.projected.hasMore === true ||
            Boolean(
              initialPass.projected.nextPageByOrigin &&
                Object.keys(initialPass.projected.nextPageByOrigin).length > 0
            ) ||
            initialPass.projected.stoppedAtWatermark === true ||
            (typeof initialPass.projected.pagesFetched === 'number' &&
              initialPass.projected.pagesFetched > 0))))
  )
  const hasTopPendingEvidence =
    Array.isArray(rawDataForProjection.pendingEvidence) &&
    rawDataForProjection.pendingEvidence.length > 0

  // Persist observed threads & aliases to InboxReconcileStore (zero PII, 0600 atomic).
  // Item #720 R4-P1-1 / R5-P1-1: Strip any candidateRef/resumeNumber/sessionId already owned by a
  // DIFFERENT persistent candidate before recordObservedThreads!
  const stripConflictingRef = (
    rowUid: string | null | undefined,
    refToken: string | null | undefined
  ): string | null | undefined => {
    const cleanUid = typeof rowUid === 'string' ? rowUid.trim() : ''
    const cleanRef = typeof refToken === 'string' ? refToken.trim() : ''
    if (!cleanUid || !cleanRef || cleanRef === cleanUid) return refToken
    if (isAliasConflictingWithPersistentOwner(cleanRef, cleanUid)) {
      if (platform === 'zhilian' && typeof cliRunner.evictZhilianSlotAlias === 'function') {
        cliRunner.evictZhilianSlotAlias(cleanRef, cleanUid)
      }
      return null
    }
    const owner =
      ledgerIndex.verifiedAttachmentMetaByUid?.get(cleanRef)?.canonicalUid ??
      ledgerIndex.aliasToUid.get(cleanRef) ??
      (ledgerIndex.poolUids.has(cleanRef) ? cleanRef : null)
    if (!owner || owner === cleanUid) return refToken
    const ownerAliases = ledgerIndex.uidToAliases.get(owner)
    const ownerMeta = ledgerIndex.verifiedAttachmentMetaByUid?.get(owner)
    if (
      ownerAliases?.has(cleanUid) ||
      ownerMeta?.aliases.includes(cleanUid) ||
      ledgerIndex.aliasToUid.get(cleanUid) === owner
    ) {
      return refToken
    }
    return null
  }
  const observedInputs: ObservedInboxThreadInput[] = initialPass.allItems.map((item) => ({
    uid: item.uid,
    candidateRef: stripConflictingRef(item.uid, item.candidateRef),
    resumeNumber: stripConflictingRef(item.uid, item.resumeNumber),
    sessionId: stripConflictingRef(item.uid, item.conversationId),
    jobId: item.jobNumber ?? item.jobId ?? item.encryptJobId,
    jobTitle: item.jobTitle,
    origin: item.origin,
    lastMsgTimeMs: parseTimeMs(item.lastMsgTime),
    lastMsgId: item.latestMessageId ?? null,
    unreadCount: item.unreadCount,
    hasAttachmentHint: item.hasAttachmentHint,
    hasExplicitAttachmentCard: item.hasExplicitAttachmentCard,
    hasAttachmentTextHint: item.hasAttachmentTextHint,
    attachmentVerificationRequired: item.attachmentVerificationRequired,
    isConfirmedNonAttachmentMessage: item.isConfirmedNonAttachmentMessage,
    lastMessageType: item.lastMessageType ?? null,
    lastMessageFingerprint: item.lastMessageFingerprint ?? null,
    attachmentIdText: item.attachmentIdText ?? null,
    pendingResumeAccept: item.pendingResumeAccept,
    lastSenderType: item.lastSenderType,
    sessionConflict: item.sessionConflict === true || item.reviewAction === 'VERIFY_SESSION',
    verifyAttachment: item.verifyAttachment === true || item.reviewAction === 'VERIFY_ATTACHMENT',
    hasPendingEvidence: Boolean(
      (Array.isArray(item.pendingEvidence) && item.pendingEvidence.length > 0) ||
        hasTopPendingEvidence
    ),
    partialResult: isPartialRawData,
    ownPlatformAccountId: ownPlatformUserId ?? null
  }))
  const updatedThreadMap = await reconcileStore.recordObservedThreads(
    platform,
    accountId,
    observedInputs,
    nowMs,
    {
      isAliasAllowed: (alias, targetUid) =>
        !batchAmbiguousInboxRefs.has(alias) &&
        !isAliasConflictingWithPersistentOwner(alias, targetUid)
    }
  )
  if ((!isPartialRawData || isBenignPaginatedRawData) && !hasTopPendingEvidence) {
    await reconcileStore.recordReconcileRun(platform, accountId, { didAllTabSweep, nowMs })
  }

  // Item #817 Knife 2 Fix 4: Automatically settle >7d ghost pending_download threads with zero
  // concrete pendingAttachmentIds (non-candidate tail / rejected in pool / text_hint only).
  if (platform === 'boss' || platform === 'zhilian') {
    const preSettleThreads = await reconcileStore.listThreadsForSlot(platform, accountId).catch(() => [])
    let rejectedUids: Set<string> | undefined
    if (preSettleThreads.some((t) => t.attachmentState === 'pending_download' && (t.pendingAttachmentIds?.length ?? 0) === 0)) {
      const poolList = talentPoolStore
        ? await talentPoolStore.listTalentPool({ foregroundOnly: false }).catch(() => ({ items: [] }))
        : { items: [] }
      rejectedUids = new Set<string>()
      for (const p of poolList.items ?? []) {
        if (p.platform !== platform) continue
        const hv = String(p.latestHumanVerdict ?? '')
        if (p.latestDecision === 'reject' || hv === 'disagree' || hv === 'rejected' || hv === 'unsuitable') {
          if (p.uid) rejectedUids.add(p.uid)
          if (p.candidateRef) rejectedUids.add(p.candidateRef)
        }
      }
      const onlineSnapForGhost = params.jobPromptStore
        ? await params.jobPromptStore
            .getSlotOnlineJobsSnapshot(platform, accountId, undefined, nowMs)
            .catch(() => null)
        : null
      const confirmedOfflineJobIds = new Set<string>(onlineSnapForGhost?.offlineJobIds ?? [])
      if (onlineSnapForGhost?.hasFreshCompleteSnapshot && onlineSnapForGhost.activeJobIds.size > 0) {
        for (const t of preSettleThreads) {
          if (t.jobId && !onlineSnapForGhost.activeJobIds.has(t.jobId)) {
            confirmedOfflineJobIds.add(t.jobId)
          }
        }
      }
      const activeUnreadCandidateUids = new Set<string>()
      for (const it of initialPass.allItems) {
        if (
          it.uid &&
          (it.unreadCount ?? 0) > 0 &&
          it.lastSenderType !== 'STAFF' &&
          it.lastSenderType !== 'SYSTEM'
        ) {
          activeUnreadCandidateUids.add(it.uid)
        }
      }
      const ghosts = selectHistoricalGhostPendingThreads(preSettleThreads, {
        nowMs,
        rejectedUids,
        excludeJobIds: confirmedOfflineJobIds,
        excludeUids: activeUnreadCandidateUids
      })
      if (ghosts.length > 0) {
        const settledGhostUids = ghosts.map((g) => g.uid)
        await reconcileStore
          .markThreadsStaleUnrecoverable(platform, accountId, settledGhostUids, { nowMs })
          .catch(() => undefined)
        const settledSet = new Set(settledGhostUids)
        for (const t of existingThreadsList) {
          if (settledSet.has(t.uid)) {
            t.attachmentState = 'stale_unrecoverable'
            if (t.replyTriageState === 'needs_download') t.replyTriageState = 'stale_archived'
          }
        }
        for (const uidKey of settledGhostUids) {
          const cur = updatedThreadMap.get(uidKey) ?? existingThreadMap.get(uidKey)
          if (cur) {
            const nextRec: InboxThreadReconcileRecord = {
              ...cur,
              attachmentState: 'stale_unrecoverable',
              replyTriageState:
                cur.replyTriageState === 'needs_download' ? 'stale_archived' : cur.replyTriageState
            }
            updatedThreadMap.set(uidKey, nextRec)
            existingThreadMap.set(uidKey, nextRec)
          }
        }
      }
    }
  }

  // Load muted offline jobs (ONLY for 'boss' and 'zhilian' — zero-touch on Liepin & 51job)
  const offlineJobStates =
    platform === 'boss' || platform === 'zhilian'
      ? await reconcileStore.listOfflineJobStatesForSlot(platform, accountId)
      : new Map<string, OfflineJobArchiveRecord>()
  const mutedOfflineJobIds = new Set<string>()
  for (const rec of offlineJobStates.values()) {
    if (rec.archiveState === 'archived_muted') {
      mutedOfflineJobIds.add(rec.jobId)
    }
  }

  // Merge updated thread states for final projection
  const mergedThreadStates = new Map<string, InboxThreadReconcileRecord>(existingThreadMap)
  for (const [uid, rec] of updatedThreadMap.entries()) {
    mergedThreadStates.set(uid, rec)
    if (
      rec.candidateRef &&
      !batchAmbiguousInboxRefs.has(rec.candidateRef) &&
      !isAliasConflictingWithPersistentOwner(rec.candidateRef, rec.uid)
    ) {
      mergedThreadStates.set(rec.candidateRef, rec)
    }
  }

  // Re-surface any HR-read-cleared pending threads from InboxReconcileStore that weren't returned by unread-only sweep
  const coveredKeys = new Set<string>()
  for (const item of initialPass.allItems) {
    if (item.uid) coveredKeys.add(item.uid)
    if (item.candidateRef) coveredKeys.add(item.candidateRef)
    if (item.resumeNumber) coveredKeys.add(item.resumeNumber)
  }
  const missingStorePendingRows: Record<string, unknown>[] = []
  for (const t of existingThreadsList) {
    if (coveredKeys.has(t.uid) || (t.candidateRef && coveredKeys.has(t.candidateRef))) continue
    if (t.jobId && mutedOfflineJobIds.has(t.jobId)) continue
    const isPendingAtt =
      t.attachmentState === 'pending_accept' || t.attachmentState === 'pending_download'
    const isPendingReply =
      (t.replyTriageState === 'needs_download' ||
        t.replyTriageState === 'needs_reply' ||
        t.replyTriageState === 'needs_hr_decision') &&
      !(t.replyTriageState !== 'needs_download' && t.lastSenderType === 'STAFF')
    if (isPendingAtt || isPendingReply) {
      const firstUnarchivedPendingId = (t.pendingAttachmentIds ?? []).find(
        (id) => !(t.downloadedAttachmentIds ?? []).includes(id)
      )
      const hasStrongPendingAtt =
        t.attachmentState === 'pending_download' &&
        (t.attachmentEvidence === 'card' ||
          t.attachmentEvidence === 'history' ||
          Boolean(firstUnarchivedPendingId))
      missingStorePendingRows.push({
        uid: t.uid,
        candidateRef: t.candidateRef ?? t.uid,
        sessionId: t.sessionId ?? undefined,
        jobId: t.jobId ?? undefined,
        ...(t.jobTitle ? { jobTitle: t.jobTitle } : {}),
        origin: t.origin ?? 'unknown',
        ...(t.lastSenderType ? { lastSenderType: t.lastSenderType } : {}),
        unreadCount: 0,
        hasAttachmentHint: isPendingAtt,
        ...(hasStrongPendingAtt ? { hasExplicitAttachmentCard: true } : {}),
        ...(t.attachmentVerificationRequired ? { attachmentVerificationRequired: true } : {}),
        ...(firstUnarchivedPendingId ? { attachmentIdText: firstUnarchivedPendingId } : {}),
        ...(t.lastMessageFingerprint ? { lastMessageFingerprint: t.lastMessageFingerprint } : {}),
        pendingResumeAccept: t.attachmentState === 'pending_accept',
        lastMsgTime: t.lastSeenMsgTimeMs ? new Date(t.lastSeenMsgTimeMs).toISOString() : undefined,
        isNewOrChanged: true
      })
      coveredKeys.add(t.uid)
    }
  }

  const finalRawData =
    missingStorePendingRows.length > 0
      ? {
          ...rawDataForProjection,
          items: [...extractRawConversationArray(rawDataForProjection), ...missingStorePendingRows]
        }
      : rawDataForProjection

  const finalPass = await projectCompactInboxOutputDetailed({
    platform,
    rawData: finalRawData,
    workspaceDir,
    ledgerIndex,
    accountId: ownPlatformUserId ?? accountId,
    mode: effectiveMode,
    targetJobIds: effectiveTargetJobIds,
    threadStates: mergedThreadStates
  })

  // 0ms 72h greeted-without-verified-attachment backstop
  const includeBackstop = params.includeBackstop !== false
  const backstopResult = includeBackstop
    ? select72hBackstopCandidates({
        platform,
        ledgerIndex,
        threadStates: mergedThreadStates,
        coveredKeys,
        headroom,
        mutedJobIds: mutedOfflineJobIds.size > 0 ? mutedOfflineJobIds : undefined,
        nowMs
      })
    : { candidates: [], skippedReason: 'disabled_by_caller' }

  const isItemMutedOfflineJob = (item: CompactInboxItem): boolean => {
    if (mutedOfflineJobIds.size === 0) return false
    const jKey = item.jobNumber ?? item.jobId ?? item.encryptJobId
    return Boolean(jKey && mutedOfflineJobIds.has(jKey))
  }

  // Bounded recommendedHistoryChecks: 51job (max 3) + BOSS degraded/partial/backstop (max 5 with cooldown)
  let recommendedHistoryChecks: InboxReconcileSummary['recommendedHistoryChecks']
  if (platform === '51job') {
    const queue: Array<{ uid: string; candidateRef: string | null; reason: string }> = []
    for (const item of finalPass.allItems) {
      if (queue.length >= FIFTYONEJOB_MAX_HISTORY_CHECKS) break
      const uidKey = item.uid ?? item.candidateRef
      if (!uidKey) continue
      const th = mergedThreadStates.get(uidKey)
      const isAlreadyHandled =
        th?.replyTriageState === 'handled' &&
        (item.unreadCount ?? 0) === 0 &&
        !item.hasAttachmentHint &&
        item.isNewOrChanged !== true
      if (isAlreadyHandled) continue
      if (item.hasAttachmentHint || (item.unreadCount ?? 0) > 0 || item.isNewOrChanged) {
        queue.push({
          uid: uidKey,
          candidateRef: item.candidateRef,
          reason: item.hasAttachmentHint
            ? 'pending_attachment_hint'
            : (item.unreadCount ?? 0) > 0
              ? 'unread_conversation'
              : 'cursor_changed'
        })
      }
    }
    for (const bs of backstopResult.candidates) {
      if (queue.length >= FIFTYONEJOB_MAX_HISTORY_CHECKS) break
      if (!queue.some((q) => q.uid === bs.uid)) {
        queue.push({
          uid: bs.uid,
          candidateRef: bs.candidateRef,
          reason: bs.reason
        })
      }
    }
    recommendedHistoryChecks = queue
  } else if (
    platform === 'boss' &&
    (finalPass.projected.unreadState === 'unverified_fallback' ||
      finalPass.projected.unreadState === 'partial_unread' ||
      backstopResult.candidates.length > 0)
  ) {
    const isBossThreadCooledDown = (
      item: CompactInboxItem,
      th?: InboxThreadReconcileRecord
    ): boolean => {
      if (
        item.hasAttachmentHint ||
        item.pendingResumeAccept ||
        item.attachmentState === 'pending_accept' ||
        item.attachmentState === 'pending_download' ||
        (item.unreadCount ?? 0) > 0 ||
        item.tsChanged === true
      ) {
        return false
      }
      if (!th || th.lastCheckedAtMs <= 0) return false
      if (th.replyTriageState === 'stale_archived' || th.attachmentState === 'stale_unrecoverable') {
        return true
      }
      if (
        th.attachmentState === 'pending_accept' ||
        th.attachmentState === 'pending_download' ||
        th.replyTriageState === 'needs_reply' ||
        th.replyTriageState === 'needs_hr_decision'
      ) {
        return false
      }
      const itemTs = parseTimeMs(item.lastMsgTime)
      if (itemTs !== null && th.lastCheckedMsgTimeMs != null) {
        return itemTs <= th.lastCheckedMsgTimeMs
      }
      if (itemTs === null) {
        return nowMs - th.lastCheckedAtMs < BOSS_FALLBACK_NO_TS_COOLDOWN_MS
      }
      return false
    }

    const compareBossCheckPriority = (a: CompactInboxItem, b: CompactInboxItem): number => {
      const aChanged = a.tsChanged === true ? 1 : 0
      const bChanged = b.tsChanged === true ? 1 : 0
      if (bChanged !== aChanged) return bChanged - aChanged
      const aUnread = (a.unreadCount ?? 0) > 0 ? 1 : 0
      const bUnread = (b.unreadCount ?? 0) > 0 ? 1 : 0
      if (bUnread !== aUnread) return bUnread - aUnread
      const aKey = a.uid ?? a.candidateRef ?? ''
      const bKey = b.uid ?? b.candidateRef ?? ''
      const aChecked = mergedThreadStates.get(aKey)?.lastCheckedAtMs ?? 0
      const bChecked = mergedThreadStates.get(bKey)?.lastCheckedAtMs ?? 0
      if ((aChecked === 0) !== (bChecked === 0)) return aChecked === 0 ? -1 : 1
      const aTs = parseTimeMs(a.lastMsgTime) ?? 0
      const bTs = parseTimeMs(b.lastMsgTime) ?? 0
      return bTs - aTs
    }

    const bossReasonOf = (item: CompactInboxItem): string => {
      if (item.pendingResumeAccept || item.attachmentState === 'pending_accept') {
        return 'pending_resume_accept'
      }
      if (item.hasAttachmentHint || item.attachmentState === 'pending_download') {
        return 'pending_attachment_hint'
      }
      if ((item.unreadCount ?? 0) > 0) return 'verified_unread_in_partial_replay'
      if (item.tsChanged === true) {
        return item.origin === 'candidateInitiated'
          ? 'candidate_initiated_ts_changed'
          : 'recruiter_initiated_ts_changed'
      }
      return item.origin === 'candidateInitiated'
        ? 'unverified_candidate_initiated'
        : 'unverified_recruiter_initiated'
    }

    const candPool: CompactInboxItem[] = []
    const recPool: CompactInboxItem[] = []
    for (const item of finalPass.allItems) {
      if (isItemMutedOfflineJob(item)) continue
      const uidKey = item.uid ?? item.candidateRef
      if (!uidKey) continue
      const th = mergedThreadStates.get(uidKey)
      if (isBossThreadCooledDown(item, th)) continue
      if (item.origin === 'candidateInitiated') candPool.push(item)
      else if (item.origin === 'recruiterInitiated') recPool.push(item)
    }
    candPool.sort(compareBossCheckPriority)
    recPool.sort(compareBossCheckPriority)

    const queue: Array<{
      uid: string
      candidateRef: string | null
      origin?: string
      reason: string
    }> = []
    const queuedUids = new Set<string>()
    const tryAddItem = (item: CompactInboxItem): boolean => {
      if (queue.length >= BOSS_MAX_HISTORY_CHECKS) return false
      const uidKey = item.uid ?? item.candidateRef
      if (!uidKey || queuedUids.has(uidKey)) return false
      queuedUids.add(uidKey)
      queue.push({
        uid: uidKey,
        candidateRef: item.candidateRef,
        ...(item.origin ? { origin: item.origin } : {}),
        reason: bossReasonOf(item)
      })
      return true
    }
    const tryAddBackstop = (bs: LedgerBackstopCandidate): boolean => {
      if (queue.length >= BOSS_MAX_HISTORY_CHECKS) return false
      if (!bs.uid || queuedUids.has(bs.uid)) return false
      queuedUids.add(bs.uid)
      queue.push({
        uid: bs.uid,
        candidateRef: bs.candidateRef,
        origin: 'recruiterInitiated',
        reason: bs.reason
      })
      return true
    }

    // Reserved fair quota: 2 candidateInitiated + 2 recruiterInitiated + 1 ledgerBackstop, then rollover up to 5
    let candPicked = 0
    for (const item of candPool) {
      if (candPicked >= 2) break
      if (tryAddItem(item)) candPicked += 1
    }
    let recPicked = 0
    for (const item of recPool) {
      if (recPicked >= 2) break
      if (tryAddItem(item)) recPicked += 1
    }
    let bsPicked = 0
    for (const bs of backstopResult.candidates) {
      if (bsPicked >= 1) break
      if (tryAddBackstop(bs)) bsPicked += 1
    }
    // Rollover remaining capacity up to BOSS_MAX_HISTORY_CHECKS
    let ci = 0
    let ri = 0
    let bi = 0
    while (
      queue.length < BOSS_MAX_HISTORY_CHECKS &&
      (ci < candPool.length || ri < recPool.length || bi < backstopResult.candidates.length)
    ) {
      if (ci < candPool.length) tryAddItem(candPool[ci++]!)
      if (queue.length < BOSS_MAX_HISTORY_CHECKS && ri < recPool.length) tryAddItem(recPool[ri++]!)
      if (queue.length < BOSS_MAX_HISTORY_CHECKS && bi < backstopResult.candidates.length) {
        tryAddBackstop(backstopResult.candidates[bi++]!)
      }
    }
    if (queue.length > 0) {
      recommendedHistoryChecks = queue
    }
  }

  const unmutedOtherJobPendingAttachments = finalPass.projected.otherJobPendingAttachments?.filter(
    (item) => !isItemMutedOfflineJob(item)
  )

  const pendingAttachmentsCount = finalPass.allItems.filter(
    (item) =>
      !isItemMutedOfflineJob(item) &&
      (item.hasAttachmentHint ||
        item.pendingResumeAccept ||
        item.attachmentState === 'pending_download' ||
        item.attachmentState === 'pending_accept') &&
      item.attachmentState !== 'downloaded_verified' &&
      item.attachmentState !== 'stale_unrecoverable'
  ).length
  const pendingRepliesCount = finalPass.allItems.filter(
    (item) =>
      !isItemMutedOfflineJob(item) &&
      ((item.unreadCount ?? 0) > 0 ||
        item.replyTriageState === 'needs_reply' ||
        item.replyTriageState === 'needs_hr_decision') &&
      item.lastSenderType !== 'STAFF' &&
      item.lastSenderType !== 'SYSTEM' &&
      item.replyTriageState !== 'handled' &&
      item.replyTriageState !== 'declined' &&
      item.replyTriageState !== 'stale_archived'
  ).length

  let crossJobBacklogNotice: CrossJobBacklogNotice | null = null
  if (platform === 'boss' || platform === 'zhilian') {
    const [slotThreadsAfterSave, onlineSnapshot] = await Promise.all([
      reconcileStore.listThreadsForSlot(platform, accountId),
      params.jobPromptStore
        ? params.jobPromptStore.getSlotOnlineJobsSnapshot(platform, accountId, undefined, nowMs)
        : Promise.resolve(null)
    ])
    const excludeSet =
      effectiveTargetJobIds && effectiveTargetJobIds.length > 0
        ? new Set(effectiveTargetJobIds.map((id) => id.trim()).filter(Boolean))
        : undefined
    crossJobBacklogNotice = computeCrossJobBacklogNotice({
      platform,
      accountId,
      accountLabel: params.accountLabel,
      threads: slotThreadsAfterSave,
      onlineSnapshot,
      offlineJobStates,
      excludeJobIds: excludeSet,
      verifiedAttachmentUids: ledgerIndex.verifiedAttachmentUids,
      verifiedAttachmentMetaByUid: ledgerIndex.verifiedAttachmentMetaByUid,
      nowMs
    })
  }

  const reconcileSummary: InboxReconcileSummary = {
    pendingAttachmentCount: pendingAttachmentsCount,
    pendingReplyCount: pendingRepliesCount,
    otherJobPendingAttachmentCount: unmutedOtherJobPendingAttachments?.length ?? 0,
    backstopCount: backstopResult.candidates.length,
    ...(backstopResult.skippedReason ? { backstopSkippedReason: backstopResult.skippedReason } : {}),
    ...(didAllTabSweep ? { didAllTabSweep: true } : {}),
    ...(recommendedHistoryChecks ? { recommendedHistoryChecks } : {})
  }

  const projectedBase: CompactInboxProjectionResult = {
    ...finalPass.projected,
    ...(unmutedOtherJobPendingAttachments && unmutedOtherJobPendingAttachments.length > 0
      ? { otherJobPendingAttachments: unmutedOtherJobPendingAttachments }
      : {}),
    ...(crossJobBacklogNotice ? { crossJobBacklogNotice } : {}),
    ...(backstopResult.candidates.length > 0
      ? { ledgerBackstopCandidates: backstopResult.candidates }
      : {}),
    reconcileSummary
  }
  if (!unmutedOtherJobPendingAttachments || unmutedOtherJobPendingAttachments.length === 0) {
    delete projectedBase.otherJobPendingAttachments
  }

  return {
    cliResult: primaryResult,
    projected: projectedBase,
    allItems: finalPass.allItems,
    pendingAttachmentsCount,
    pendingRepliesCount
  }
}

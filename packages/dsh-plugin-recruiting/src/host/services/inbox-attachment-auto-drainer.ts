import type { AutoPushAttemptResult, CrossJobBacklogNotice, PlatformId } from '../../shared/types.js'
import type { AutoZhiyuPushService } from './auto-zhiyu-push-service.js'
import type { CompactInboxItem } from './compact-card-projector.js'
import type { InboxReconcileStore } from './inbox-reconcile-store.js'
import { analyzeHistoryMessagesForReconcile, extractPlatformOwnUserId } from './inbox-reconciler.js'
import type { CliExecutionResult, NodeCliRunner } from './node-cli-runner.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import {
  resolveZhilianAutoExportDailyCap,
  type ZhilianExportQuotaStore
} from './zhilian-export-quota.js'

export const DEFAULT_AUTO_DRAIN_MAX_PER_ROUND = 8

export interface AutoDrainedCandidateSummary {
  readonly uid: string
  readonly candidateRef: string | null
  readonly jobTitle: string | null
  readonly platform: PlatformId
  readonly filename: string | null
  readonly sha256Prefix: string | null
  readonly autoPushed: boolean
  readonly autoPushStatus: string | null
}

export interface InboxAttachmentAutoDrainSummary {
  readonly attempted: number
  readonly downloadedCount: number
  readonly acceptedAndDownloadedCount: number
  readonly clearedNoAttachmentCount: number
  readonly skippedCount: number
  readonly remainingPendingCount: number
  readonly stoppedEarlyReason: string | null
  readonly newlyDownloadedAwaitingReview: AutoDrainedCandidateSummary[]
}

export interface AutoDrainInboxAttachmentsParams {
  platform: PlatformId
  accountId: string
  accountLabel?: string | null
  workspaceDir: string
  stateDir?: string
  items: readonly CompactInboxItem[]
  cliRunner: NodeCliRunner
  talentPoolStore: TalentPoolStore
  reconcileStore: InboxReconcileStore
  zhilianExportQuotaStore?: ZhilianExportQuotaStore | null
  autoZhiyuPushService?: AutoZhiyuPushService | null
  crossJobBacklogNotice?: CrossJobBacklogNotice | null
  maxDrainPerRound?: number
  nowMs?: number
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null
}

function pickStr(obj: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!obj) return null
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

function isHardStopResult(res: CliExecutionResult<unknown> | null | undefined): string | null {
  if (!res || res.ok) return null
  if (res.signal?.isRiskBlocked || res.signal?.isAuthLost) {
    return res.errorCode || res.signal.code || 'RISK_OR_AUTH_STOP'
  }
  const code = String(res.errorCode ?? res.signal?.code ?? '').toUpperCase()
  if (
    /RISK|CAPTCHA|VERIFY|SLIDER|401|AUTH|SESSION_INVALID|SESSION_EXPIRED|PLATFORM_STOPPED|ACCOUNT_HOLD|RATE_LIMIT|QUOTA/.test(
      code
    )
  ) {
    return code
  }
  return null
}

function isCandidateEligibleForAutoDrain(
  platform: PlatformId,
  item: CompactInboxItem
): boolean {
  if (item.attachmentState === 'downloaded_verified' || item.attachmentState === 'stale_unrecoverable') {
    return false
  }
  if (platform === 'boss') {
    return (
      item.pendingResumeAccept === true ||
      item.attachmentState === 'pending_accept' ||
      item.attachmentState === 'pending_download' ||
      item.hasExplicitAttachmentCard === true
    )
  }
  if (platform === 'zhilian') {
    return (
      item.attachmentState === 'pending_download' ||
      item.hasExplicitAttachmentCard === true ||
      item.hasAttachmentHint === true
    )
  }
  return false
}

/**
 * Knife 2: Deterministic zero-LLM post-reconcile attachment auto-drainer.
 *
 * Strictly enforces all anti-ban & safety redlines:
 * 1. Single-account serial execution (caller holds the slot mutex via `runForResolvedAccount`).
 * 2. Hard cap `<= 8` candidates per round (`maxDrainPerRound`).
 * 3. Respects `ZhilianExportQuotaStore` daily cap headroom.
 * 4. Stops immediately with 0 retries on ANY risk/captcha/401/auth/stop signal.
 * 5. BOSS `pending_accept` -> `accept_attachment(execute: true)` -> `download(execute: true)` -> SHA-256 verify & archive.
 * 6. Zhilian `pending_download` -> `history` -> if 0 real `type 177` cards, settles `pending_download -> none`;
 *    if real `attachmentIdText` exists, `download(execute: true)` -> SHA-256 verify & archive.
 * 7. Returns sanitized compact `newlyDownloadedAwaitingReview[]` (no PII/raw paths) for 1-step specialist review.
 */
export async function autoDrainInboxAttachments(
  params: AutoDrainInboxAttachmentsParams
): Promise<InboxAttachmentAutoDrainSummary> {
  const { platform, accountId, cliRunner, talentPoolStore, reconcileStore } = params
  const nowMs = params.nowMs ?? Date.now()
  const maxDrain = Math.max(
    1,
    Math.min(DEFAULT_AUTO_DRAIN_MAX_PER_ROUND, Math.trunc(params.maxDrainPerRound ?? DEFAULT_AUTO_DRAIN_MAX_PER_ROUND))
  )

  const offlineJobIds = new Set<string>(
    (params.crossJobBacklogNotice?.offlineJobsBacklog.topUnaskedJobs ?? [])
      .map((j) => j.jobId)
      .filter((id): id is string => Boolean(id))
  )
  const candidates = params.items.filter(
    (item) =>
      (!item.jobId || !offlineJobIds.has(item.jobId)) &&
      isCandidateEligibleForAutoDrain(platform, item)
  )
  if (candidates.length === 0) {
    return {
      attempted: 0,
      downloadedCount: 0,
      acceptedAndDownloadedCount: 0,
      clearedNoAttachmentCount: 0,
      skippedCount: 0,
      remainingPendingCount: 0,
      stoppedEarlyReason: null,
      newlyDownloadedAwaitingReview: []
    }
  }

  let attempted = 0
  let downloadedCount = 0
  let acceptedAndDownloadedCount = 0
  let clearedNoAttachmentCount = 0
  let skippedCount = 0
  let stoppedEarlyReason: string | null = null
  const newlyDownloadedAwaitingReview: AutoDrainedCandidateSummary[] = []
  const seenUids = new Set<string>()
  const slotKey = `${platform}:${accountId}`

  const checkZhilianQuotaRemaining = async (): Promise<boolean> => {
    if (platform !== 'zhilian' || !params.zhilianExportQuotaStore) return true
    const cap = resolveZhilianAutoExportDailyCap()
    const used = await params.zhilianExportQuotaStore
      .getCount(slotKey, new Date(nowMs))
      .catch(() => 0)
    return used < cap
  }

  for (const item of candidates) {
    if (attempted >= maxDrain) break
    const uid = (item.uid ?? item.candidateRef ?? '').trim()
    if (!uid || seenUids.has(uid)) continue
    seenUids.add(uid)

    if (platform === 'zhilian') {
      const hasHeadroom = await checkZhilianQuotaRemaining()
      if (!hasHeadroom) {
        stoppedEarlyReason = 'ZHILIAN_EXPORT_QUOTA_CAP_REACHED'
        break
      }
    }

    attempted += 1

    if (platform === 'boss') {
      const needsAccept =
        item.pendingResumeAccept === true || item.attachmentState === 'pending_accept'
      const securityId = item.securityId ?? item.candidateRef ?? undefined
      let acceptedNow = false

      if (needsAccept) {
        if (!securityId && !item.encryptUid && !uid) {
          skippedCount += 1
          continue
        }
        const acceptRes = await cliRunner
          .channelAcceptAttachment('boss', {
            execute: true,
            input: {
              uid,
              ...(securityId ? { securityId } : {}),
              ...(item.encryptUid ? { encryptUid: item.encryptUid } : {}),
              friendSource: typeof item.friendSource === 'number' ? item.friendSource : 0
            }
          })
          .catch(() => null)
        const stopCode = isHardStopResult(acceptRes)
        if (stopCode) {
          stoppedEarlyReason = stopCode
          break
        }
        if (!acceptRes?.ok) {
          skippedCount += 1
          continue
        }
        acceptedNow = true
      }

      const dlRes = await cliRunner
        .channelDownload('boss', {
          execute: true,
          uid,
          candidateRef: securityId ?? item.candidateRef ?? uid,
          input: {
            uid,
            ...(securityId ? { securityId } : {}),
            ...(item.encryptUid ? { encryptUid: item.encryptUid } : {}),
            ...(item.jobId ? { jobId: item.jobId } : {}),
            ...(item.encryptJobId ? { encryptJobId: item.encryptJobId } : {})
          }
        })
        .catch(() => null)
      const dlStop = isHardStopResult(dlRes)
      if (dlStop) {
        stoppedEarlyReason = dlStop
        break
      }
      if (!dlRes?.ok || !dlRes.data) {
        skippedCount += 1
        continue
      }

      const dlOuter = asObj(dlRes.data)
      const dlNested = asObj(dlOuter?.data)
      const savedPath =
        pickStr(dlNested, ['savedPath', 'saved', 'filePath', 'localPath', 'path']) ??
        pickStr(dlOuter, ['savedPath', 'saved', 'filePath', 'localPath', 'path'])
      const filename =
        pickStr(dlNested, ['filename', 'fileName']) ?? pickStr(dlOuter, ['filename', 'fileName'])
      const attachmentId =
        pickStr(dlNested, ['attachmentIdText', 'attachmentId', 'resumeId']) ??
        pickStr(dlOuter, ['attachmentIdText', 'attachmentId', 'resumeId'])
      if (!savedPath) {
        skippedCount += 1
        continue
      }

      try {
        const archived = await talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'boss',
          uid,
          accountId,
          accountLabel: params.accountLabel ?? undefined,
          name: item.name ?? undefined,
          jobKey: item.jobId ?? item.encryptJobId ?? undefined,
          jobTitle: item.jobTitle ?? undefined,
          localPath: savedPath,
          filename: filename ?? undefined,
          attachmentId: attachmentId ?? undefined
        })
        const sha256 = archived.attachment.sha256 ?? null
        await reconcileStore
          .markAttachmentVerified('boss', accountId, uid, sha256, nowMs, {
            attachmentId: attachmentId ?? undefined,
            aliases: [item.candidateRef, item.securityId, item.encryptUid].filter(
              (v): v is string => Boolean(v)
            )
          })
          .catch(() => undefined)
        let autoPushResult: AutoPushAttemptResult | null = null
        if (params.autoZhiyuPushService) {
          autoPushResult = await params.autoZhiyuPushService
            .maybeAutoPushCandidate({
              platform: 'boss',
              uid: archived.uid,
              accountId,
              trigger: 'attachment_archived'
            })
            .catch(() => null)
        }
        downloadedCount += 1
        if (acceptedNow) acceptedAndDownloadedCount += 1
        newlyDownloadedAwaitingReview.push({
          uid: archived.uid,
          candidateRef: item.candidateRef ?? null,
          jobTitle: item.jobTitle ?? null,
          platform: 'boss',
          filename: archived.attachment.filename ?? filename ?? null,
          sha256Prefix: sha256 ? sha256.slice(0, 12) : null,
          autoPushed: autoPushResult?.status === 'succeeded',
          autoPushStatus: autoPushResult?.status ?? null
        })
      } catch {
        skippedCount += 1
      }
      continue
    }

    if (platform === 'zhilian') {
      // Step 1: Verify real type 177 attachment card via `history`
      const histRes = await cliRunner
        .channelHistory('zhilian', {
          uid,
          candidateRef: item.candidateRef ?? item.resumeNumber ?? uid,
          sessionId: item.conversationId ?? undefined,
          input: {
            userId: uid,
            ...(item.resumeNumber ? { resumeNumber: item.resumeNumber } : {}),
            ...(item.conversationId ? { sessionId: item.conversationId } : {}),
            ...(item.jobNumber ? { jobNumber: item.jobNumber } : {})
          }
        })
        .catch(() => null)
      const histStop = isHardStopResult(histRes)
      if (histStop) {
        stoppedEarlyReason = histStop
        break
      }
      if (!histRes?.ok || !histRes.data) {
        skippedCount += 1
        continue
      }

      const ownUid = extractPlatformOwnUserId(histRes.data) ?? accountId
      const isPartial = Boolean(
        (histRes as unknown as { partial?: boolean }).partial === true ||
          histRes.signal?.code === 'READ_INCOMPLETE' ||
          histRes.errorCode === 'READ_INCOMPLETE'
      )
      const histSummary = analyzeHistoryMessagesForReconcile('zhilian', histRes.data, ownUid, {
        isPartialResult: isPartial,
        negativeSelfHealAllowed: !isPartial,
        expectedTargetUid: uid
      })
      const existingThread = await reconcileStore.getThread('zhilian', accountId, uid).catch(() => null)
      const updated = await reconcileStore
        .recordHistoryInspection('zhilian', accountId, uid, {
          ...histSummary,
          candidateRef: histSummary.candidateRef ?? item.candidateRef,
          sessionId: histSummary.sessionId ?? item.conversationId,
          expectedRecordVersion: existingThread?.recordVersion,
          expectedLastMsgId: existingThread?.lastSeenMsgId ?? undefined,
          expectedLastMessageFingerprint: existingThread?.lastMessageFingerprint ?? undefined
        })
        .catch(() => null)

      const validAttIds = histSummary.validAttachmentIds ?? []
      if (validAttIds.length === 0) {
        if (updated?.attachmentState === 'none' || updated?.attachmentState === 'downloaded_verified') {
          clearedNoAttachmentCount += 1
        } else {
          skippedCount += 1
        }
        continue
      }

      const alreadyDownloaded = new Set(updated?.downloadedAttachmentIds ?? existingThread?.downloadedAttachmentIds ?? [])
      const targetAttId = validAttIds.find((id) => !alreadyDownloaded.has(id))
      if (!targetAttId) {
        clearedNoAttachmentCount += 1
        continue
      }

      const dlRes = await cliRunner
        .channelDownload('zhilian', {
          execute: true,
          uid,
          candidateRef: item.candidateRef ?? item.resumeNumber ?? uid,
          input: {
            uid,
            userId: uid,
            attachmentId: targetAttId,
            attachmentIdText: targetAttId,
            ...(item.resumeNumber ? { resumeNumber: item.resumeNumber } : {}),
            ...(item.jobNumber ? { jobNumber: item.jobNumber } : {}),
            ...(item.resumeLanguage ? { language: item.resumeLanguage } : {})
          }
        })
        .catch(() => null)
      const dlStop = isHardStopResult(dlRes)
      if (dlStop) {
        stoppedEarlyReason = dlStop
        break
      }
      if (!dlRes?.ok || !dlRes.data) {
        skippedCount += 1
        continue
      }

      const dlOuter = asObj(dlRes.data)
      const dlNested = asObj(dlOuter?.data)
      const savedPath =
        pickStr(dlNested, ['savedPath', 'saved', 'filePath', 'localPath', 'path']) ??
        pickStr(dlOuter, ['savedPath', 'saved', 'filePath', 'localPath', 'path'])
      const filename =
        pickStr(dlNested, ['filename', 'fileName']) ?? pickStr(dlOuter, ['filename', 'fileName'])
      if (!savedPath) {
        skippedCount += 1
        continue
      }

      try {
        const archived = await talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'zhilian',
          uid,
          accountId,
          accountLabel: params.accountLabel ?? undefined,
          name: item.name ?? undefined,
          jobKey: item.jobNumber ?? item.jobId ?? undefined,
          jobTitle: item.jobTitle ?? undefined,
          localPath: savedPath,
          filename: filename ?? undefined,
          attachmentId: targetAttId
        })
        const sha256 = archived.attachment.sha256 ?? null
        await reconcileStore
          .markAttachmentVerified('zhilian', accountId, uid, sha256, nowMs, {
            attachmentId: targetAttId,
            aliases: [item.candidateRef, item.resumeNumber].filter((v): v is string => Boolean(v))
          })
          .catch(() => undefined)
        let autoPushResult: AutoPushAttemptResult | null = null
        if (params.autoZhiyuPushService) {
          autoPushResult = await params.autoZhiyuPushService
            .maybeAutoPushCandidate({
              platform: 'zhilian',
              uid: archived.uid,
              accountId,
              trigger: 'attachment_archived'
            })
            .catch(() => null)
        }
        downloadedCount += 1
        newlyDownloadedAwaitingReview.push({
          uid: archived.uid,
          candidateRef: item.candidateRef ?? null,
          jobTitle: item.jobTitle ?? null,
          platform: 'zhilian',
          filename: archived.attachment.filename ?? filename ?? null,
          sha256Prefix: sha256 ? sha256.slice(0, 12) : null,
          autoPushed: autoPushResult?.status === 'succeeded',
          autoPushStatus: autoPushResult?.status ?? null
        })
      } catch {
        skippedCount += 1
      }
    }
  }

  const resolvedThisRound = downloadedCount + clearedNoAttachmentCount
  const remainingPendingCount = Math.max(0, candidates.length - resolvedThisRound)

  return {
    attempted,
    downloadedCount,
    acceptedAndDownloadedCount,
    clearedNoAttachmentCount,
    skippedCount,
    remainingPendingCount,
    stoppedEarlyReason,
    newlyDownloadedAwaitingReview
  }
}

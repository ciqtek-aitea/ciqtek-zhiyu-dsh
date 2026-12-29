import {
  classifyHumanJudgment,
  isUnratedCandidateLike
} from '../../shared/calibration-semantics.js'
import { evaluateCrossPlatformPair } from '../../shared/dedup-semantics.js'
import type {
  AutoPushAttemptResult,
  AutoPushSkippedReason,
  CandidatePushState,
  PlatformId
} from '../../shared/types.js'
import { extractLocalAttachmentText } from './attachment-text-extractor.js'
import {
  CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
  evaluateCandidateGreetHardRedlines,
  type CandidateRedlineResumeInput
} from './candidate-hard-redline.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { SpecialistBlockerWatcher } from './specialist-blocker-watcher.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import { ZhiyuClientError } from './zhiyu-client.js'
import type { ZhiyuPushService } from './zhiyu-push-service.js'

export type AutoPushTriggerKind =
  | 'attachment_archived'
  | 'review_saved'
  | 'candidate_greeted'

export interface AutoPushTriggerInput {
  platform: PlatformId
  uid: string
  accountId?: string | null
  accountLabel?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  roundId?: string | null
  trigger: AutoPushTriggerKind
  /** Optional hint from `archiveVerifiedOriginalAttachment`: false when re-archiving an already archived identical SHA-256. */
  isNewAttachment?: boolean
  /** Optional caller sessionId to enforce strict domain/external-HM isolation. */
  sessionId?: string | null
  /** Explicit caller flag when invoked inside `[DINGTALK_HM_SESSION]` or commission context. */
  forbiddenSession?: boolean
}

export interface AutoZhiyuPushServiceDependencies {
  jobPromptStore: JobPromptStore
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  zhiyuPushService: ZhiyuPushService
  blockerWatcher?: SpecialistBlockerWatcher
  isCommissionSession?: (sessionId: string) => boolean
  isDingTalkHmSession?: (sessionId: string) => boolean
}

function buildSkippedResult(
  input: Pick<AutoPushTriggerInput, 'platform' | 'uid'>,
  skippedReason: AutoPushSkippedReason,
  extras: Partial<AutoPushAttemptResult> = {}
): AutoPushAttemptResult {
  return {
    attempted: false,
    status: 'skipped',
    uid: extras.uid ?? input.uid,
    platform: input.platform,
    skippedReason,
    doNotCallZhiyuPushAgain: Boolean(extras.doNotCallZhiyuPushAgain),
    ...extras
  }
}

/**
 * Deterministic Host Auto-Push Service for Finalized JDs (Item #230).
 *
 * Enforces all 7 hard gates without relying on LLM memory:
 *  G0: Session isolation (blocks `@xs` commission & `[DINGTALK_HM_SESSION]` external HM)
 *  G1: Plan A account-scoped JD resolution -> `calibrationStatus === 'calibrated'` & `autoPushConfig.enabled === true` & `reviewerIds.length >= 1`
 *  G2: Strategy 2 verified original attachment present (NEVER online-only)
 *  G3: Historical backlog watermark (`attachment.archivedAt >= autoPushConfig.enabledAt`)
 *  G4: Human veto hard guard (`classifyHumanJudgment(profile) !== 'unsuitable'`)
 *  G5: AI screening eligibility (`greeted || aiRecommend || humanSuitable` & not unrescued AI reject; cold unrated inbound IM -> `UNRATED_INBOUND_NEEDS_AI_SCREEN`)
 *  G6: Single-flight + idempotency (`succeeded` / `pushing` / `unknown` blocked; no infinite retry on non-attachment triggers)
 */
export class AutoZhiyuPushService {
  private readonly jobPromptStore: JobPromptStore
  private readonly talentPoolStore: TalentPoolStore
  private readonly captureBatchStore: CaptureBatchStore
  private readonly zhiyuPushService: ZhiyuPushService
  private readonly blockerWatcher?: SpecialistBlockerWatcher
  private readonly isCommissionSession?: (sessionId: string) => boolean
  private readonly isDingTalkHmSession?: (sessionId: string) => boolean

  constructor(deps: AutoZhiyuPushServiceDependencies) {
    this.jobPromptStore = deps.jobPromptStore
    this.talentPoolStore = deps.talentPoolStore
    this.captureBatchStore = deps.captureBatchStore
    this.zhiyuPushService = deps.zhiyuPushService
    this.blockerWatcher = deps.blockerWatcher
    this.isCommissionSession = deps.isCommissionSession
    this.isDingTalkHmSession = deps.isDingTalkHmSession
  }

  async maybeAutoPushCandidate(input: AutoPushTriggerInput): Promise<AutoPushAttemptResult> {
    // G0: Hard session isolation
    if (
      input.forbiddenSession ||
      (input.sessionId &&
        (this.isCommissionSession?.(input.sessionId) ||
          this.isDingTalkHmSession?.(input.sessionId)))
    ) {
      return buildSkippedResult(input, 'FORBIDDEN_SESSION_CONTEXT')
    }

    const detail = await this.talentPoolStore
      .getTalentPoolCandidate(input.uid, input.platform, input.accountId)
      .catch(() => null)
    const profile = detail?.profile ?? null
    if (!profile) {
      return buildSkippedResult(input, 'MISSING_VERIFIED_ATTACHMENT')
    }

    const canonicalUid = profile.uid
    const effectiveAccountId = input.accountId?.trim() || profile.accountId?.trim() || null
    const effectiveAccountLabel = input.accountLabel?.trim() || profile.accountLabel?.trim() || null
    const effectiveJobKeyHint =
      input.jobKey?.trim() ||
      profile.latestJobKey?.trim() ||
      profile.contactMeta?.jobId?.trim() ||
      null
    const effectiveJobTitleHint =
      input.jobTitle?.trim() || profile.latestJobTitle?.trim() || null

    // G1: Plan A account-scoped JobPrompt resolution -> calibrated + autoPushConfig.enabled + >=1 reviewer
    const resolvedPrompt = await this.jobPromptStore
      .resolveForJob({
        platform: input.platform,
        accountId: effectiveAccountId,
        jobId: effectiveJobKeyHint,
        jobTitle: effectiveJobTitleHint
      })
      .catch(() => ({ hasPrompt: false, matched: null }))

    const matchedJob = resolvedPrompt.matched
    if (!matchedJob) {
      return buildSkippedResult(input, 'JOB_NOT_FOUND', {
        uid: canonicalUid,
        jobTitle: effectiveJobTitleHint
      })
    }
    if (matchedJob.calibrationStatus !== 'calibrated') {
      return buildSkippedResult(input, 'JOB_NOT_FINALIZED', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle
      })
    }
    const autoCfg = matchedJob.autoPushConfig
    if (!autoCfg || !autoCfg.enabled || !autoCfg.enabledAt) {
      return buildSkippedResult(input, 'AUTO_PUSH_DISABLED', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle
      })
    }
    const reviewerIds = [...new Set(autoCfg.reviewerIds.map((id) => id.trim()).filter(Boolean))]
    if (reviewerIds.length === 0) {
      return buildSkippedResult(input, 'NO_DEFAULT_REVIEWERS', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle
      })
    }

    const reviewerNames = reviewerIds.map((id) => {
      const prof = autoCfg.reviewerProfiles.find((p) => p.userId === id)
      return prof?.name?.trim() || id
    })
    const targetJobTitle = autoCfg.recommendedJobTitle?.trim() || matchedJob.jobTitle

    // G2: Strategy 2 verified original attachment hard gate (NEVER online-only or platform_online_export for ANY platform, incl. Zhilian)
    const hasVerifiedOriginal = Boolean(
      profile.attachment?.kind === 'original_attachment' &&
        profile.attachment.verified === true &&
        profile.attachment.sha256 &&
        (profile.attachment.archivedPath || profile.attachment.localPath)
    )
    if (!hasVerifiedOriginal) {
      return buildSkippedResult(input, 'MISSING_VERIFIED_ATTACHMENT', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames
      })
    }

    // G3: Historical backlog protection watermark (`attachment.archivedAt >= autoPushConfig.enabledAt`)
    const enabledAtMs = Date.parse(autoCfg.enabledAt)
    const archivedAtMs = profile.attachment.archivedAt
      ? Date.parse(profile.attachment.archivedAt)
      : Number.NaN
    if (!Number.isFinite(enabledAtMs) || !Number.isFinite(archivedAtMs) || archivedAtMs < enabledAtMs) {
      return buildSkippedResult(input, 'HISTORICAL_ATTACHMENT_BEFORE_WATERMARK', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames
      })
    }

    // G4: HR veto hard guard (NEVER override human unsuitable judgment)
    const latestEval = profile.evaluations[0] ?? null
    const humanJudgment = classifyHumanJudgment({
      humanVerdict: latestEval?.humanVerdict ?? profile.latestHumanVerdict,
      aiDecision: latestEval?.aiDecision ?? profile.latestAiDecision,
      decision: latestEval?.decision ?? profile.latestDecision,
      score: latestEval?.score ?? profile.latestScore,
      evidence: latestEval?.evidence ?? []
    })
    if (humanJudgment === 'unsuitable') {
      return buildSkippedResult(input, 'HUMAN_VETOED_UNSUITABLE', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames
      })
    }

    // G5: AI screening eligibility (prevents cold unrated spam from reaching business interviewers;
    // cold inbound IM attachments stay 100% visible in Calibration Workbench and auto-push via Trigger 2 once AI rates `recommend`)
    const isHumanSuitable = humanJudgment === 'suitable'
    const isGreeted = Boolean(profile.greeted || profile.greetedAt)
    const unrated = isUnratedCandidateLike({
      score: latestEval?.score ?? profile.latestScore,
      evidence: latestEval?.evidence ?? []
    })
    const latestAiDecision =
      latestEval?.aiDecision ?? profile.latestAiDecision ?? latestEval?.decision ?? profile.latestDecision ?? null

    if (!unrated && latestAiDecision === 'reject' && !isHumanSuitable) {
      return buildSkippedResult(input, 'AI_REJECTED', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames
      })
    }

    const isAiRecommend = !unrated && latestAiDecision === 'recommend'
    const eligibleByScreen = isGreeted || isAiRecommend || isHumanSuitable
    if (!eligibleByScreen) {
      return buildSkippedResult(input, 'UNRATED_INBOUND_NEEDS_AI_SCREEN', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        nextAction:
          '该候选人为主动沟通/未评级冷投递附件原件，已完整入库校准台。请先调用 recruit_calibration_get 研读附件正文并对照定稿 JD 评分，然后调用 recruit_round_save_review 落盘（无论分高分低均须入校准台留痕；评定 recommend 后宿主机将自动发起知遇业务筛选，低分/reject 则留在校准台供 HR 审阅）。'
      })
    }

    // G5b: Deterministic hard-redline guard (age cap, excluded company, education floor, etc.)
    // Applies whenever HR has NOT explicitly overridden via manual `suitable` verdict.
    if (!isHumanSuitable) {
      const attPath = profile.attachment.archivedPath ?? profile.attachment.localPath ?? null
      const extractedAtt = attPath
        ? await extractLocalAttachmentText({
            filePath: attPath,
            filename: profile.attachment.filename,
            mimeType: profile.attachment.mimeType,
            maxChars: 6_000
          }).catch(() => null)
        : null
      const baseResume: CandidateRedlineResumeInput | null =
        detail?.originalResume
          ? extractedAtt?.text
            ? {
                ...detail.originalResume,
                fullText: `${detail.originalResume.fullText}\n${extractedAtt.text}`,
                charCount: detail.originalResume.fullText.length + extractedAtt.text.length + 1
              }
            : detail.originalResume
          : extractedAtt?.text
            ? {
                fullText: extractedAtt.text,
                charCount: extractedAtt.text.length
              }
            : null
      if (baseResume) {
        const redlineEval = evaluateCandidateGreetHardRedlines({
          resume: baseResume,
          jobPromptText: matchedJob.prompt,
          jobTitle: matchedJob.jobTitle,
          excludedCompanies: matchedJob.excludedCompanies ?? null,
          hasVerifiedOriginalAttachment: true
        })
        if (!redlineEval.allowed) {
          return buildSkippedResult(input, 'HARD_REDLINE_VIOLATION', {
            uid: canonicalUid,
            jobKey: matchedJob.jobKey,
            jobTitle: matchedJob.jobTitle,
            recommendedJobTitle: targetJobTitle,
            reviewerIds,
            reviewerNames,
            errorCode: CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
            errorMessage: redlineEval.message ?? null,
            nextAction: `${redlineEval.message ?? '命中校准台硬红线拦截。'} 宿主机已拦截自动推知遇，严禁再调用 recruit_zhiyu_push；如 HR 确需破格特批，请在校准台人工标记「合适」后手动推送。`,
            doNotCallZhiyuPushAgain: true
          })
        }
      }
    }

    // G6: Idempotency & single-flight lock check (account-scoped)
    if (this.zhiyuPushService.isUidPushInFlight(input.platform, canonicalUid, effectiveAccountId)) {
      return buildSkippedResult(input, 'PUSH_IN_PROGRESS', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        doNotCallZhiyuPushAgain: true
      })
    }

    const currentPushState = profile.latestPushState
    if (currentPushState?.status === 'succeeded') {
      return buildSkippedResult(input, 'ALREADY_PUSHED', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        requestId: currentPushState.requestId ?? null,
        batchId: currentPushState.batchId ?? null,
        doNotCallZhiyuPushAgain: true
      })
    }
    if (currentPushState?.status === 'unknown') {
      return buildSkippedResult(input, 'PUSH_LOCKED_UNKNOWN', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        requestId: currentPushState.requestId ?? null,
        doNotCallZhiyuPushAgain: true
      })
    }
    if (currentPushState?.status === 'pushing') {
      return buildSkippedResult(input, 'PUSH_IN_PROGRESS', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        requestId: currentPushState.requestId ?? null,
        doNotCallZhiyuPushAgain: true
      })
    }
    // G6b: Cross-platform confirmed already-pushed hard block (0 override — never double-push same person across platforms!)
    const poolAll = await this.talentPoolStore
      .listTalentPool({ foregroundOnly: false })
      .catch(() => null)
    if (poolAll) {
      const curFingerprint = {
        platform: input.platform,
        uid: canonicalUid,
        name: profile.name,
        phoneHash: profile.phoneHash ?? null,
        emailHash: profile.emailHash ?? null,
        attachmentSha256:
          profile.attachment.kind === 'original_attachment' && profile.attachment.verified
            ? profile.attachment.sha256
            : null
      }
      for (const peer of poolAll.items) {
        if (peer.platform === input.platform) continue
        const peerPushStatus = peer.latestPushState?.status ?? peer.latestPushStatus ?? 'not_pushed'
        if (
          peerPushStatus !== 'succeeded' &&
          peerPushStatus !== 'pushing' &&
          peerPushStatus !== 'unknown'
        ) {
          continue
        }
        const pairEval = evaluateCrossPlatformPair(curFingerprint, {
          platform: peer.platform,
          uid: peer.uid,
          name: peer.name,
          phoneHash: peer.phoneHash ?? null,
          emailHash: peer.emailHash ?? null,
          attachmentSha256: peer.attachmentVerified ? peer.attachmentSha256 : null
        })
        if (pairEval?.confidence === 'confirmed') {
          return buildSkippedResult(input, 'CROSS_PLATFORM_ALREADY_PUSHED', {
            uid: canonicalUid,
            jobKey: matchedJob.jobKey,
            jobTitle: matchedJob.jobTitle,
            recommendedJobTitle: targetJobTitle,
            reviewerIds,
            reviewerNames,
            requestId: peer.latestPushState?.requestId ?? null,
            batchId: peer.latestPushState?.batchId ?? null,
            doNotCallZhiyuPushAgain: true
          })
        }
      }
    }

    // Avoid infinite retry loops on non-attachment triggers if an auto-push already failed for this candidate
    if (
      currentPushState?.status === 'failed' &&
      currentPushState.pushMode === 'auto' &&
      input.trigger !== 'attachment_archived'
    ) {
      return buildSkippedResult(input, 'RECENT_AUTO_PUSH_FAILED', {
        uid: canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        errorCode: currentPushState.autoPushErrorCode ?? null,
        errorMessage: currentPushState.autoPushError ?? currentPushState.lastError ?? null,
        doNotCallZhiyuPushAgain: true
      })
    }

    // All 7 gates passed -> execute unified Strategy 2 auto-push
    try {
      const executed = await this.zhiyuPushService.executeAutoPush({
        platform: input.platform,
        candidateUid: canonicalUid,
        accountId: effectiveAccountId,
        accountLabel: effectiveAccountLabel,
        roundId: input.roundId ?? profile.latestRoundId ?? null,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        enabledAt: autoCfg.enabledAt,
        recommendedJobTitle: autoCfg.recommendedJobTitle ?? null,
        recommendedJobKey: autoCfg.recommendedJobKey ?? null,
        reviewerIds,
        reviewerProfiles: autoCfg.reviewerProfiles,
        attachmentSha256: profile.attachment.sha256!
      })
      const batchId = executed.result.transaction.batchId
      const batchUrl = executed.result.batchUrl
      const autoPushedAt =
        executed.result.transaction.pushedAt ?? executed.result.transaction.updatedAt
      return {
        attempted: true,
        status: 'succeeded',
        uid: executed.canonicalUid,
        platform: input.platform,
        skippedReason: null,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        requestId: executed.requestId,
        batchId,
        batchUrl,
        autoPushedAt,
        errorCode: null,
        errorMessage: null,
        nextAction: batchUrl
          ? `宿主机已自动为定稿岗位「${targetJobTitle}」发起知遇业务筛选（面试官：${reviewerNames.join('、')}，批次链接：${batchUrl}），严禁重复调用 recruit_zhiyu_push。`
          : `宿主机已自动为定稿岗位「${targetJobTitle}」发起知遇业务筛选（面试官：${reviewerNames.join('、')}），严禁重复调用 recruit_zhiyu_push。`,
        doNotCallZhiyuPushAgain: true
      }
    } catch (err) {
      const code =
        err instanceof ZhiyuClientError ? err.code : 'ZHIYU_AUTO_PUSH_FAILED'
      const message =
        err instanceof Error ? err.message : '自动推送知遇失败'
      const isUnknownLocked =
        err instanceof ZhiyuClientError &&
        (err.exitCode === 4 ||
          err.code === 'ZHIYU_WRITE_UNKNOWN' ||
          err.code === 'PUSH_LOCKED_UNKNOWN' ||
          err.code === 'PUSH_TRANSACTION_LOCKED_UNKNOWN' ||
          err.code === 'CANDIDATE_PUSH_LOCKED_UNKNOWN')

      // Concurrent race resolved cleanly -> return skipped without false failure alert
      if (code === 'PUSH_IN_PROGRESS' || code === 'CANDIDATE_ALREADY_PUSHED') {
        return buildSkippedResult(
          input,
          code === 'PUSH_IN_PROGRESS' ? 'PUSH_IN_PROGRESS' : 'ALREADY_PUSHED',
          {
            uid: canonicalUid,
            jobKey: matchedJob.jobKey,
            jobTitle: matchedJob.jobTitle,
            recommendedJobTitle: targetJobTitle,
            reviewerIds,
            reviewerNames,
            doNotCallZhiyuPushAgain: true
          }
        )
      }

      // Persist failure state even when blocked pre-push (e.g. ZHIYU_AUTH_REQUIRED) so Calibration Workbench shows `⚠ 自动推失败`!
      const attemptedAt = new Date().toISOString()
      const failurePushState: CandidatePushState = {
        status: isUnknownLocked ? 'unknown' : 'failed',
        requestId: err instanceof ZhiyuClientError ? err.requestId ?? null : null,
        batchId: null,
        lastError: message,
        pushMode: 'auto',
        autoPushAttemptedAt: attemptedAt,
        autoPushError: message,
        autoPushErrorCode: code
      }
      await this.talentPoolStore
        .recordCandidatePushState({
          platform: input.platform,
          uid: canonicalUid,
          accountId: effectiveAccountId,
          pushState: failurePushState
        })
        .catch(() => undefined)
      this.captureBatchStore.notifyExternalChange(input.platform)

      // Zero-silence failure escalation via Item #192 SpecialistBlockerWatcher
      this.blockerWatcher?.reportAutoPushFailure({
        sessionId: input.sessionId ?? null,
        platform: input.platform,
        accountSlotId: effectiveAccountId,
        accountLabel: effectiveAccountLabel,
        candidateUid: canonicalUid,
        candidateName: profile.name || canonicalUid,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        targetJobTitle,
        errorCode: code,
        errorMessage: message,
        isUnknownLocked
      })

      return {
        attempted: true,
        status: isUnknownLocked ? 'unknown' : 'failed',
        uid: canonicalUid,
        platform: input.platform,
        skippedReason: null,
        jobKey: matchedJob.jobKey,
        jobTitle: matchedJob.jobTitle,
        recommendedJobTitle: targetJobTitle,
        reviewerIds,
        reviewerNames,
        requestId: failurePushState.requestId,
        batchId: null,
        batchUrl: null,
        autoPushedAt: null,
        errorCode: code,
        errorMessage: message,
        nextAction: isUnknownLocked
          ? '自动推知遇返回未知态（退出码 4），已锁定原请求，严禁重复调用 recruit_zhiyu_push，请引导 HR 在校准台执行只读对账。'
          : code === 'ZHIYU_AUTH_REQUIRED'
            ? '电脑端尚未完成知遇 OneID 设备码授权，附件原件已安全保留在校准台；请引导 HR 在左侧「知遇」页授权后，在校准台一键重试推送。'
            : `自动推知遇失败（${message}），附件原件已安全保留在校准台，请告知 HR 可在校准台一键手动重试。`,
        doNotCallZhiyuPushAgain: true
      }
    }
  }
}

import {
  classifyHumanJudgment,
  isUnratedCandidateLike,
  isVisibleInCalibrationWorkbench,
  type HumanJudgmentCandidateLike
} from '../../shared/calibration-semantics.js'
import {
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations
} from '../../shared/communication-confirmations.js'
import type {
  CandidateHandoffProfile,
  CommunicationConfirmation,
  HumanCalibrationVerdict,
  JobAutoPushReviewerSnapshot,
  JobCalibrationStatus,
  JobPromptPlatform,
  JobPromptRecord,
  PlatformId
} from '../../shared/types.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'
import type { ZhiyuPushService } from './zhiyu-push-service.js'

export type HrSimpleVerdict = 'approved' | 'rejected' | 'pending'

export interface SetVerdictItemInput {
  uid?: string
  name?: string
  platform?: PlatformId
  verdict?: HrSimpleVerdict
  note?: string
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
}

export interface CalibrationManageInput {
  action:
    | 'set_verdict'
    | 'record_communication_confirmations'
    | 'configure_job_auto_push'
    | 'list_failed_pushes'
    | 'retry_failed_push'
    | 'cleanup_job_drafts'
  uid?: string
  name?: string
  items?: SetVerdictItemInput[]
  communicationConfirmations?: CommunicationConfirmation[]
  handoffProfile?: CandidateHandoffProfile
  jobKey?: string
  jobTitle?: string
  platform?: JobPromptPlatform
  account?: string
  calibrationStatus?: Exclude<JobCalibrationStatus, 'draft'>
  autoPushEnabled?: boolean
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds?: string[]
  reviewerProfiles?: Array<{
    userId: string
    name: string
    department?: string
    title?: string
    employeeNo?: string
  }>
  reviewerQueries?: string[]
  candidateUids?: string[]
  jobKeys?: string[]
  confirmedByUser?: boolean
}

export interface CalibrationManageServiceDeps {
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  jobPromptStore: JobPromptStore
  zhiyuPushService?: ZhiyuPushService
}

/**
 * Pure canonical mapping from natural HR verdict (`approved` | `rejected` | `pending`)
 * onto `HumanCalibrationVerdict` (`aligned` | `false_positive` | `false_negative` | `unreviewed`),
 * guaranteed to round-trip accurately through `classifyHumanJudgment()`.
 */
export function mapHrVerdictToCanonical(
  verdict: HrSimpleVerdict,
  candidate: HumanJudgmentCandidateLike
): HumanCalibrationVerdict {
  if (verdict === 'pending') return 'unreviewed'
  const unrated = isUnratedCandidateLike(candidate)
  const aiOrigin =
    candidate.aiDecision ??
    candidate.latestAiDecision ??
    candidate.decision ??
    candidate.latestDecision ??
    null
  const aiIsReject = !unrated && aiOrigin === 'reject'
  if (verdict === 'approved') {
    return aiIsReject ? 'false_negative' : 'aligned'
  }
  // verdict === 'rejected'
  return aiIsReject ? 'aligned' : 'false_positive'
}

export class CalibrationManageService {
  private readonly talentPoolStore: TalentPoolStore
  private readonly captureBatchStore: CaptureBatchStore
  private readonly jobPromptStore: JobPromptStore
  private readonly zhiyuPushService?: ZhiyuPushService

  constructor(deps: CalibrationManageServiceDeps) {
    this.talentPoolStore = deps.talentPoolStore
    this.captureBatchStore = deps.captureBatchStore
    this.jobPromptStore = deps.jobPromptStore
    this.zhiyuPushService = deps.zhiyuPushService
  }

  async execute(input: CalibrationManageInput): Promise<Record<string, unknown>> {
    switch (input.action) {
      case 'set_verdict':
        return this.handleSetVerdict(input)
      case 'record_communication_confirmations':
        return this.handleRecordCommunicationConfirmations(input)
      case 'configure_job_auto_push':
        return this.handleConfigureJobAutoPush(input)
      case 'list_failed_pushes':
        return this.handleListFailedPushes()
      case 'retry_failed_push':
        return this.handleRetryFailedPush(input)
      case 'cleanup_job_drafts':
        return this.handleCleanupJobDrafts(input)
    }
  }

  private async handleSetVerdict(input: CalibrationManageInput): Promise<Record<string, unknown>> {
    const items = (input.items ?? []).slice(0, 20)
    if (items.length === 0) {
      return {
        ok: false,
        action: 'set_verdict',
        code: 'ITEMS_REQUIRED',
        message: '请至少指定 1 位要标记人工判定的候选人（提供 uid 或姓名）。'
      }
    }

    const poolRes = await this.talentPoolStore.listTalentPool({ foregroundOnly: false })
    const allPool = poolRes.items ?? []
    const visiblePool = allPool.filter((c) => isVisibleInCalibrationWorkbench(c))

    // Phase 1: Resolve all targets first (fail cleanly before mutating if any name is ambiguous)
    const resolvedTargets: Array<{
      input: SetVerdictItemInput
      poolItem: (typeof allPool)[number]
    }> = []

    for (const item of items) {
      if (!item.verdict) {
        return {
          ok: false,
          action: 'set_verdict',
          code: 'VERDICT_REQUIRED',
          message: 'set_verdict 每条判定必须指定 verdict（approved / rejected / pending）。'
        }
      }
      const cleanUid = (item.uid ?? '').trim()
      const cleanName = (item.name ?? '').trim()
      if (!cleanUid && !cleanName) {
        return {
          ok: false,
          action: 'set_verdict',
          code: 'CANDIDATE_IDENTIFIER_REQUIRED',
          message: '每条判定必须提供 uid 或姓名。'
        }
      }

      if (cleanUid) {
        const hit = allPool.find(
          (c) =>
            (c.uid === cleanUid || c.candidateRef === cleanUid) &&
            (!item.platform || c.platform === item.platform)
        )
        if (!hit) {
          return {
            ok: false,
            action: 'set_verdict',
            code: 'TALENT_NOT_FOUND',
            message: `校准台与留痕人才库中未找到候选人（UID：${cleanUid}）。`
          }
        }
        resolvedTargets.push({ input: item, poolItem: hit })
      } else {
        const nameLower = cleanName.toLowerCase()
        const matches = visiblePool.filter(
          (c) =>
            c.name.trim().toLowerCase() === nameLower &&
            (!item.platform || c.platform === item.platform)
        )
        if (matches.length === 0) {
          return {
            ok: false,
            action: 'set_verdict',
            code: 'TALENT_NOT_FOUND',
            message: `前台校准台中未找到名为「${cleanName}」的候选人。`
          }
        }
        if (matches.length > 1) {
          return {
            ok: false,
            action: 'set_verdict',
            code: 'CANDIDATE_DISAMBIGUATION_REQUIRED',
            message: `前台校准台存在 ${matches.length} 位同名候选人「${cleanName}」，请指定具体平台或 UID 后再标记。`,
            candidates: matches.map((m) => ({
              uid: m.uid,
              name: m.name,
              company: m.company ?? null,
              platform: m.platform,
              accountId: m.accountId ?? 'default',
              accountLabel: m.accountLabel ?? null,
              jobTitle: m.latestJobTitle ?? null
            }))
          }
        }
        resolvedTargets.push({ input: item, poolItem: matches[0]! })
      }
    }

    // Phase 2: Persist to BOTH TalentPoolStore and CaptureBatchStore + notify SSE
    const updated: Array<Record<string, unknown>> = []
    const touchedPlatforms = new Set<PlatformId>()

    for (const { input: reqItem, poolItem } of resolvedTargets) {
      const detail = await this.talentPoolStore.getTalentPoolCandidate(
        poolItem.uid,
        poolItem.platform
      )
      const latestEval = detail?.profile.evaluations[0] ?? null
      const canonicalVerdict = mapHrVerdictToCanonical(reqItem.verdict!, {
        aiDecision: latestEval?.aiDecision ?? poolItem.latestAiDecision,
        decision: latestEval?.decision ?? poolItem.latestDecision,
        score: latestEval?.score ?? poolItem.latestScore,
        evidence: latestEval?.evidence ?? []
      })
      const cleanNote =
        reqItem.note !== undefined ? reqItem.note.trim().slice(0, 1000) : undefined
      const rawConfirmations =
        reqItem.communicationConfirmations ??
        (resolvedTargets.length === 1 ? input.communicationConfirmations : undefined)
      const rawHandoff =
        reqItem.handoffProfile ??
        (resolvedTargets.length === 1 ? input.handoffProfile : undefined)
      const cleanConfirmations = rawConfirmations
        ? sanitizeCommunicationConfirmations(rawConfirmations, {
            defaultPlatform: poolItem.platform
          })
        : []
      const cleanHandoff = sanitizeCandidateHandoffProfile(rawHandoff)

      const saved = await this.talentPoolStore.updateCandidateCalibration(poolItem.uid, {
        platform: poolItem.platform,
        accountId: poolItem.accountId ?? undefined,
        humanVerdict: canonicalVerdict,
        ...(cleanNote !== undefined ? { calibrationNote: cleanNote } : {}),
        ...(cleanConfirmations.length > 0
          ? { communicationConfirmations: cleanConfirmations }
          : {}),
        ...(cleanHandoff ? { handoffProfile: cleanHandoff } : {})
      })
      if (!saved) continue

      await this.captureBatchStore
        .updateMemberReview({
          platform: saved.platform,
          accountId: saved.accountId ?? undefined,
          roundId: saved.latestRoundId ?? null,
          uid: saved.uid,
          aliasUids: [
            saved.uid,
            saved.candidateRef ?? '',
            saved.candidateId ?? '',
            saved.resumeId ?? ''
          ].filter((v) => v.length > 0),
          humanVerdict: canonicalVerdict,
          ...(cleanNote !== undefined ? { calibrationNote: cleanNote } : {}),
          ...(saved.communicationConfirmations?.length
            ? { communicationConfirmations: saved.communicationConfirmations }
            : {}),
          ...(saved.handoffProfile ? { handoffProfile: saved.handoffProfile } : {})
        })
        .catch(() => undefined)

      touchedPlatforms.add(saved.platform)
      updated.push({
        uid: saved.uid,
        name: saved.name,
        platform: saved.platform,
        jobTitle: saved.latestJobTitle ?? null,
        requestedVerdict: reqItem.verdict,
        humanVerdict: canonicalVerdict,
        humanJudgment: classifyHumanJudgment({
          humanVerdict: canonicalVerdict,
          aiDecision: latestEval?.aiDecision ?? saved.latestAiDecision,
          decision: latestEval?.decision ?? saved.latestDecision,
          score: latestEval?.score ?? saved.latestScore,
          evidence: latestEval?.evidence ?? []
        }),
        calibrationNote: saved.latestCalibrationNote ?? cleanNote ?? null,
        ...(saved.communicationConfirmations?.length
          ? {
              communicationConfirmationCount: saved.communicationConfirmations.length,
              communicationConfirmations: saved.communicationConfirmations
            }
          : {}),
        ...(saved.handoffProfile ? { handoffProfile: saved.handoffProfile } : {})
      })
    }

    for (const plat of touchedPlatforms) {
      this.captureBatchStore.notifyExternalChange(plat)
    }

    return {
      ok: true,
      action: 'set_verdict',
      updatedCount: updated.length,
      items: updated,
      message: `已完成 ${updated.length} 位候选人的人工校准标记，校准台桌面端与手机端已同步刷新。`
    }
  }

  private async handleRecordCommunicationConfirmations(
    input: CalibrationManageInput
  ): Promise<Record<string, unknown>> {
    const fallbackPlatform: PlatformId | undefined =
      input.platform && input.platform !== 'all' ? input.platform : undefined
    const rawItems: SetVerdictItemInput[] =
      input.items && input.items.length > 0
        ? input.items.slice(0, 20)
        : input.uid || input.name
          ? [
              {
                uid: input.uid,
                name: input.name,
                platform: fallbackPlatform,
                communicationConfirmations: input.communicationConfirmations,
                handoffProfile: input.handoffProfile
              }
            ]
          : []

    if (rawItems.length === 0) {
      return {
        ok: false,
        action: 'record_communication_confirmations',
        code: 'ITEMS_REQUIRED',
        message: '请至少指定 1 位要记录站内沟通补充确认信息的候选人（提供 uid 或姓名）。'
      }
    }

    const poolRes = await this.talentPoolStore.listTalentPool({ foregroundOnly: false })
    const allPool = poolRes.items ?? []
    const visiblePool = allPool.filter((c) => isVisibleInCalibrationWorkbench(c))

    const resolvedTargets: Array<{
      poolItem: (typeof allPool)[number]
      confirmations: CommunicationConfirmation[]
      handoffProfile: CandidateHandoffProfile | undefined
    }> = []

    for (const reqItem of rawItems) {
      const cleanUid = (reqItem.uid ?? '').trim()
      const cleanName = (reqItem.name ?? '').trim()
      const targetPlatform = reqItem.platform ?? fallbackPlatform
      if (!cleanUid && !cleanName) {
        return {
          ok: false,
          action: 'record_communication_confirmations',
          code: 'CANDIDATE_IDENTIFIER_REQUIRED',
          message: '每条站内沟通补证记录必须提供候选人 uid 或姓名。'
        }
      }

      let poolItem: (typeof allPool)[number] | undefined
      if (cleanUid) {
        poolItem = allPool.find(
          (c) =>
            (c.uid === cleanUid ||
              c.candidateRef === cleanUid ||
              (c.aliases ?? []).includes(cleanUid)) &&
            (!targetPlatform || c.platform === targetPlatform)
        )
        if (!poolItem) {
          return {
            ok: false,
            action: 'record_communication_confirmations',
            code: 'TALENT_NOT_FOUND',
            message: `校准台与留痕人才库中未找到候选人（UID：${cleanUid}）。`
          }
        }
      } else {
        const nameLower = cleanName.toLowerCase()
        const visibleMatches = visiblePool.filter(
          (c) =>
            c.name.trim().toLowerCase() === nameLower &&
            (!targetPlatform || c.platform === targetPlatform)
        )
        const matches =
          visibleMatches.length > 0
            ? visibleMatches
            : allPool.filter(
                (c) =>
                  c.name.trim().toLowerCase() === nameLower &&
                  (!targetPlatform || c.platform === targetPlatform)
              )
        if (matches.length === 0) {
          return {
            ok: false,
            action: 'record_communication_confirmations',
            code: 'TALENT_NOT_FOUND',
            message: `校准台与留痕人才库中未找到名为「${cleanName}」的候选人。`
          }
        }
        if (matches.length > 1) {
          return {
            ok: false,
            action: 'record_communication_confirmations',
            code: 'CANDIDATE_DISAMBIGUATION_REQUIRED',
            message: `存在 ${matches.length} 位同名候选人「${cleanName}」，请指定具体平台或 UID 后再记录沟通补证。`,
            candidates: matches.map((m) => ({
              uid: m.uid,
              name: m.name,
              company: m.company ?? null,
              platform: m.platform,
              accountId: m.accountId ?? 'default',
              accountLabel: m.accountLabel ?? null,
              jobTitle: m.latestJobTitle ?? null
            }))
          }
        }
        poolItem = matches[0]!
      }

      const rawConfirmations =
        reqItem.communicationConfirmations ??
        (rawItems.length === 1 ? input.communicationConfirmations : undefined)
      const rawHandoff =
        reqItem.handoffProfile ?? (rawItems.length === 1 ? input.handoffProfile : undefined)
      const cleanConfirmations = sanitizeCommunicationConfirmations(rawConfirmations, {
        defaultPlatform: poolItem.platform
      })
      const cleanHandoff = sanitizeCandidateHandoffProfile(rawHandoff)

      if (cleanConfirmations.length === 0 && !cleanHandoff) {
        return {
          ok: false,
          action: 'record_communication_confirmations',
          code: 'VALID_CONFIRMATION_REQUIRED',
          message:
            '请至少提供 1 条包含候选人原话摘录的有效沟通补证（脱敏后结论与原话均须不少于 2 字）或有效交接画像字段。'
        }
      }

      resolvedTargets.push({
        poolItem,
        confirmations: cleanConfirmations,
        handoffProfile: cleanHandoff
      })
    }

    const updated: Array<Record<string, unknown>> = []
    const touchedPlatforms = new Set<PlatformId>()

    for (const { poolItem, confirmations, handoffProfile } of resolvedTargets) {
      const saved = await this.talentPoolStore.updateCandidateCalibration(poolItem.uid, {
        platform: poolItem.platform,
        accountId: poolItem.accountId ?? undefined,
        ...(confirmations.length > 0 ? { communicationConfirmations: confirmations } : {}),
        ...(handoffProfile ? { handoffProfile } : {})
      })
      if (!saved) continue

      await this.captureBatchStore
        .updateMemberReview({
          platform: saved.platform,
          accountId: saved.accountId ?? undefined,
          roundId: saved.latestRoundId ?? null,
          uid: saved.uid,
          aliasUids: [
            saved.uid,
            saved.candidateRef ?? '',
            saved.candidateId ?? '',
            saved.resumeId ?? ''
          ].filter((v) => v.length > 0),
          ...(saved.communicationConfirmations?.length
            ? { communicationConfirmations: saved.communicationConfirmations }
            : {}),
          ...(saved.handoffProfile ? { handoffProfile: saved.handoffProfile } : {})
        })
        .catch(() => undefined)

      touchedPlatforms.add(saved.platform)
      updated.push({
        uid: saved.uid,
        name: saved.name,
        platform: saved.platform,
        jobTitle: saved.latestJobTitle ?? null,
        communicationConfirmationCount: saved.communicationConfirmations?.length ?? 0,
        communicationConfirmations: saved.communicationConfirmations ?? [],
        handoffProfile: saved.handoffProfile ?? null
      })
    }

    for (const plat of touchedPlatforms) {
      this.captureBatchStore.notifyExternalChange(plat)
    }

    return {
      ok: true,
      action: 'record_communication_confirmations',
      updatedCount: updated.length,
      items: updated,
      message: `已为 ${updated.length} 位候选人单调合并落盘站内沟通补充确认信息，校准台与后续知遇推送将自动携带。`
    }
  }

  private async handleConfigureJobAutoPush(
    input: CalibrationManageInput
  ): Promise<Record<string, unknown>> {
    const allJobs = await this.jobPromptStore.list()
    let targetJob: JobPromptRecord | null = null

    if (input.jobKey?.trim()) {
      const key = input.jobKey.trim()
      targetJob = allJobs.find((j) => j.jobKey === key) ?? null
      if (!targetJob) {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'JOB_NOT_FOUND',
          message: `未在 JD 画像校准台找到指定岗位（${key}）。`
        }
      }
    } else if (input.jobTitle?.trim()) {
      const needle = input.jobTitle.trim().toLowerCase()
      const matches = allJobs.filter((j) => {
        if (input.platform && input.platform !== 'all' && j.platform !== input.platform && j.platform !== 'all') {
          return false
        }
        if (input.account?.trim()) {
          const acc = input.account.trim().toLowerCase()
          const idHit = (j.accountId ?? 'default').toLowerCase() === acc
          const labelHit = (j.accountLabel ?? '').toLowerCase().includes(acc)
          if (!idHit && !labelHit) return false
        }
        return j.jobTitle.trim().toLowerCase() === needle || j.jobTitle.trim().toLowerCase().includes(needle)
      })
      const exactMatches = matches.filter((j) => j.jobTitle.trim().toLowerCase() === needle)
      const effective = exactMatches.length > 0 ? exactMatches : matches
      if (effective.length === 0) {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'JOB_NOT_FOUND',
          message: `未在 JD 画像校准台找到名为「${input.jobTitle.trim()}」的岗位。`
        }
      }
      if (effective.length > 1) {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'JOB_DISAMBIGUATION_REQUIRED',
          message: `找到 ${effective.length} 个匹配岗位，请指明具体平台/账号或 jobKey 后再配置。`,
          jobs: effective.map((j) => ({
            jobKey: j.jobKey,
            jobTitle: j.jobTitle,
            platform: j.platform,
            accountId: j.accountId ?? null,
            accountLabel: j.accountLabel ?? null,
            calibrationStatus: j.calibrationStatus ?? 'draft',
            autoPushEnabled: j.autoPushConfig?.enabled === true
          }))
        }
      }
      targetJob = effective[0]!
    } else {
      return {
        ok: false,
        action: 'configure_job_auto_push',
        code: 'JOB_IDENTIFIER_REQUIRED',
        message: '请提供目标岗位的 jobKey 或 jobTitle。'
      }
    }

    // Resolve reviewerQueries via Zhiyu directory (MUST be uniqueMatch: true!)
    const resolvedReviewerIds: string[] = [
      ...(input.reviewerIds ?? []).map((id) => id.trim()).filter(Boolean)
    ]
    const resolvedReviewerProfiles: JobAutoPushReviewerSnapshot[] = [
      ...(input.reviewerProfiles ?? []).map((p) => ({
        userId: p.userId.trim(),
        name: p.name.trim() || p.userId.trim(),
        department: (p.department ?? '').trim(),
        title: (p.title ?? '').trim(),
        employeeNo: (p.employeeNo ?? '').trim()
      }))
    ]

    if (input.reviewerQueries && input.reviewerQueries.length > 0) {
      if (!this.zhiyuPushService) {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'ZHIYU_CLIENT_NOT_CONFIGURED',
          message: '知遇客户端尚未初始化，无法检索面试官。'
        }
      }
      for (const q of input.reviewerQueries.map((s) => s.trim()).filter(Boolean)) {
        const found = await this.zhiyuPushService.listReviewersForBot({ query: q, limit: 10 })
        if (!found.ok) {
          return {
            ok: false,
            action: 'configure_job_auto_push',
            code: found.code ?? 'ZHIYU_AUTH_REQUIRED',
            message: found.message ?? `检索面试官「${q}」失败，请先在左侧「知遇」页完成授权。`
          }
        }
        if (!found.uniqueMatch || found.reviewers.length !== 1) {
          return {
            ok: false,
            action: 'configure_job_auto_push',
            code: 'REVIEWER_DISAMBIGUATION_REQUIRED',
            message:
              found.reviewers.length === 0
                ? `知遇通讯录中未找到面试官「${q}」，请核对姓名或工号。`
                : `知遇通讯录中「${q}」命中 ${found.reviewers.length} 位重名人员，请 HR 指定具体面试官后再绑定。`,
            query: q,
            reviewers: found.reviewers
          }
        }
        const rev = found.reviewers[0]!
        if (!resolvedReviewerIds.includes(rev.id)) {
          resolvedReviewerIds.push(rev.id)
        }
        if (!resolvedReviewerProfiles.some((p) => p.userId === rev.id)) {
          resolvedReviewerProfiles.push({
            userId: rev.id,
            name: rev.name,
            department: rev.department ?? '',
            title: rev.title ?? '',
            employeeNo: rev.employeeNo ?? ''
          })
        }
      }
    }

    const existingAuto = targetJob.autoPushConfig
    const effectiveReviewerIds =
      resolvedReviewerIds.length > 0
        ? [...new Set(resolvedReviewerIds)]
        : [...(existingAuto?.reviewerIds ?? [])]
    const effectiveReviewerProfiles =
      resolvedReviewerProfiles.length > 0
        ? resolvedReviewerProfiles
        : [...(existingAuto?.reviewerProfiles ?? [])]

    const nextCalibrationStatus: JobCalibrationStatus =
      input.calibrationStatus ??
      (input.autoPushEnabled === true ? 'calibrated' : targetJob.calibrationStatus ?? 'calibrating')

    const nextAutoPushEnabled =
      input.autoPushEnabled !== undefined
        ? input.autoPushEnabled
        : existingAuto?.enabled ?? false

    const nextRecommendedJobTitle =
      input.recommendedJobTitle !== undefined
        ? input.recommendedJobTitle
        : existingAuto?.recommendedJobTitle ?? null
    const nextRecommendedJobKey =
      input.recommendedJobKey !== undefined
        ? input.recommendedJobKey
        : existingAuto?.recommendedJobKey ?? null

    if (nextAutoPushEnabled) {
      if (nextCalibrationStatus !== 'calibrated') {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'AUTO_PUSH_REQUIRES_CALIBRATED_JOB',
          message: '仅已完成校准定稿（calibrated）的岗位可开启自动推知遇。'
        }
      }
      if (effectiveReviewerIds.length === 0) {
        return {
          ok: false,
          action: 'configure_job_auto_push',
          code: 'AUTO_PUSH_REVIEWER_REQUIRED',
          message: '开启自动推知遇至少需要绑定 1 位知遇业务面试官，请告知面试官姓名或 ID。'
        }
      }
    }

    // Preview-before-enable gate: require explicit confirmedByUser: true when enabling or updating enabled auto-push
    const needsConfirmation =
      nextAutoPushEnabled &&
      (input.autoPushEnabled === true ||
        resolvedReviewerIds.length > 0 ||
        input.recommendedJobTitle !== undefined)
    if (needsConfirmation && input.confirmedByUser !== true) {
      return {
        ok: true,
        action: 'configure_job_auto_push',
        mode: 'preview',
        code: 'CONFIRMATION_REQUIRED',
        jobKey: targetJob.jobKey,
        jobTitle: targetJob.jobTitle,
        targetCalibrationStatus: nextCalibrationStatus,
        autoPushEnabled: nextAutoPushEnabled,
        recommendedJobTitle: nextRecommendedJobTitle || targetJob.jobTitle,
        resolvedReviewers: effectiveReviewerIds.map((id) => {
          const p = effectiveReviewerProfiles.find((x) => x.userId === id)
          return {
            userId: id,
            name: p?.name || id,
            department: p?.department || '',
            employeeNo: p?.employeeNo || ''
          }
        }),
        watermarkPolicy:
          '开启后仅对开启时间之后新收到的「已核验本人附件原件」且通过初筛的人选生效；绝不补推开启前的历史旧附件，绝不推送纯在线简历，绝不覆盖 HR 标过的不合适人选。',
        message: '已生成定稿自动推知遇配置预览，请向 HR 核对岗位与面试官并获明确确认后再传 confirmedByUser: true 保存生效。'
      }
    }

    const saved = await this.jobPromptStore.upsert({
      jobKey: targetJob.jobKey,
      platform: targetJob.platform,
      accountId: targetJob.accountId ?? undefined,
      accountLabel: targetJob.accountLabel ?? undefined,
      accountName: targetJob.accountName ?? undefined,
      jobId: targetJob.jobId,
      jobTitle: targetJob.jobTitle,
      prompt: targetJob.prompt,
      platformKeywords: targetJob.platformKeywords,
      calibrationStatus: nextCalibrationStatus,
      handedOverAt:
        nextCalibrationStatus === 'calibrated'
          ? targetJob.handedOverAt ?? new Date().toISOString()
          : targetJob.handedOverAt ?? null,
      revisionSummary: nextAutoPushEnabled
        ? '通过 @zp 定稿并开启收到本人原件自动推知遇'
        : input.autoPushEnabled === false
          ? '通过 @zp 关闭自动推知遇（切回人工审阅）'
          : `通过 @zp 更新岗位校准状态为 ${nextCalibrationStatus}`,
      autoPushConfig: {
        enabled: nextAutoPushEnabled,
        recommendedJobTitle: nextRecommendedJobTitle,
        recommendedJobKey: nextRecommendedJobKey,
        reviewerIds: effectiveReviewerIds,
        reviewerProfiles: effectiveReviewerProfiles
      }
    })

    return {
      ok: true,
      action: 'configure_job_auto_push',
      mode: 'executed',
      jobKey: saved.jobKey,
      jobTitle: saved.jobTitle,
      calibrationStatus: saved.calibrationStatus ?? nextCalibrationStatus,
      autoPushEnabled: saved.autoPushConfig?.enabled === true,
      enabledAt: saved.autoPushConfig?.enabledAt ?? null,
      recommendedJobTitle: saved.autoPushConfig?.recommendedJobTitle ?? saved.jobTitle,
      reviewerIds: saved.autoPushConfig?.reviewerIds ?? [],
      reviewerNames: (saved.autoPushConfig?.reviewerProfiles ?? []).map((p) => p.name),
      message: saved.autoPushConfig?.enabled
        ? `已将「${saved.jobTitle}」定稿并开启自动推知遇（仅对开启后新收到的已核验本人原件生效，不补推历史旧附件）。`
        : `已更新「${saved.jobTitle}」配置（自动推知遇当前为关闭状态，保持人工审阅）。`
    }
  }

  private async handleListFailedPushes(): Promise<Record<string, unknown>> {
    const poolRes = await this.talentPoolStore.listTalentPool({ foregroundOnly: false })
    const failedItems: Array<Record<string, unknown>> = []
    for (const item of poolRes.items ?? []) {
      const status = item.latestPushState?.status ?? item.latestPushStatus ?? 'not_pushed'
      if (status !== 'failed' && status !== 'unknown') continue
      const hasVerifiedOriginal = Boolean(item.attachmentVerified === true && item.attachmentSha256)
      const humanJudgment = classifyHumanJudgment(item)
      const isUnknown = status === 'unknown'
      failedItems.push({
        uid: item.uid,
        name: item.name,
        platform: item.platform,
        accountId: item.accountId ?? 'default',
        accountLabel: item.accountLabel ?? null,
        jobTitle: item.latestJobTitle ?? null,
        pushStatus: status,
        pushMode: item.latestPushState?.pushMode ?? null,
        errorCode: item.latestPushState?.autoPushErrorCode ?? null,
        errorMessage:
          item.latestPushState?.autoPushError ?? item.latestPushState?.lastError ?? null,
        requestId: item.latestPushState?.requestId ?? null,
        hasVerifiedOriginal,
        humanJudgment,
        retryable: !isUnknown && hasVerifiedOriginal && humanJudgment !== 'unsuitable',
        reconcileOnly: isUnknown
      })
    }
    return {
      ok: true,
      action: 'list_failed_pushes',
      total: failedItems.length,
      retryableCount: failedItems.filter((x) => x.retryable === true).length,
      unknownLockedCount: failedItems.filter((x) => x.reconcileOnly === true).length,
      items: failedItems
    }
  }

  private async handleRetryFailedPush(
    input: CalibrationManageInput
  ): Promise<Record<string, unknown>> {
    if (!this.zhiyuPushService) {
      return {
        ok: false,
        action: 'retry_failed_push',
        code: 'ZHIYU_CLIENT_NOT_CONFIGURED',
        message: '知遇客户端尚未初始化，无法重试推送。'
      }
    }

    const poolRes = await this.talentPoolStore.listTalentPool({ foregroundOnly: false })
    const requestedUids = new Set(
      (input.candidateUids ?? []).map((u) => u.trim()).filter(Boolean)
    )
    const candidates = (poolRes.items ?? []).filter((item) => {
      const status = item.latestPushState?.status ?? item.latestPushStatus ?? 'not_pushed'
      if (requestedUids.size > 0) {
        return requestedUids.has(item.uid) && (!input.platform || input.platform === 'all' || item.platform === input.platform)
      }
      return (
        (status === 'failed' || status === 'unknown') &&
        (!input.platform || input.platform === 'all' || item.platform === input.platform)
      )
    }).slice(0, 20)

    if (candidates.length === 0) {
      return {
        ok: true,
        action: 'retry_failed_push',
        mode: 'executed',
        retriedCount: 0,
        blocked: [],
        results: [],
        message: '当前没有符合条件的失败推送项需要重试。'
      }
    }

    const ready: Array<{
      item: (typeof candidates)[number]
      reviewerIds: string[]
      targetJobTitle: string
      recommendedJobTitle: string | null
      recommendedJobKey: string | null
    }> = []
    const blocked: Array<{ uid: string; name: string; code: string; reason: string }> = []

    for (const item of candidates) {
      const status = item.latestPushState?.status ?? item.latestPushStatus ?? 'not_pushed'
      if (status === 'unknown') {
        blocked.push({
          uid: item.uid,
          name: item.name,
          code: 'PUSH_LOCKED_UNKNOWN',
          reason: '该候选人上次推送返回未知态（退出码 4），严禁重复发送；请在校准台执行只读对账。'
        })
        continue
      }
      if (status === 'succeeded') {
        blocked.push({
          uid: item.uid,
          name: item.name,
          code: 'ALREADY_PUSHED',
          reason: '该候选人已成功推送知遇，无需重复推送。'
        })
        continue
      }
      const humanJudgment = classifyHumanJudgment(item)
      if (humanJudgment === 'unsuitable') {
        blocked.push({
          uid: item.uid,
          name: item.name,
          code: 'HUMAN_VETOED_UNSUITABLE',
          reason: 'HR 已标记该候选人不合适，自动/重试推送硬拦截，绝不覆盖人工否决。'
        })
        continue
      }
      const hasVerifiedOriginal = Boolean(item.attachmentVerified === true && item.attachmentSha256)
      if (!hasVerifiedOriginal) {
        blocked.push({
          uid: item.uid,
          name: item.name,
          code: 'MISSING_VERIFIED_ATTACHMENT',
          reason: '该候选人缺少已核验本人附件原件，严禁推送纯在线简历。'
        })
        continue
      }

      const resolvedJd = await this.jobPromptStore
        .resolveForJob({
          platform: item.platform,
          accountId: item.accountId ?? undefined,
          jobId: item.latestJobKey ?? undefined,
          jobTitle: item.latestJobTitle ?? undefined
        })
        .catch(() => ({ hasPrompt: false, matched: null }))

      const reviewerIds =
        input.reviewerIds && input.reviewerIds.length > 0
          ? [...new Set(input.reviewerIds.map((r) => r.trim()).filter(Boolean))]
          : [...new Set((resolvedJd.matched?.autoPushConfig?.reviewerIds ?? []).filter(Boolean))]

      if (reviewerIds.length === 0) {
        blocked.push({
          uid: item.uid,
          name: item.name,
          code: 'NO_DEFAULT_REVIEWERS',
          reason: '该岗位未绑定默认知遇面试官，且本次未指定 reviewerIds，请指定面试官后重试。'
        })
        continue
      }

      const targetJobTitle =
        input.recommendedJobTitle?.trim() ||
        resolvedJd.matched?.autoPushConfig?.recommendedJobTitle?.trim() ||
        item.latestJobTitle ||
        resolvedJd.matched?.jobTitle ||
        '招聘筛选'

      ready.push({
        item,
        reviewerIds,
        targetJobTitle,
        recommendedJobTitle:
          input.recommendedJobTitle?.trim() ||
          resolvedJd.matched?.autoPushConfig?.recommendedJobTitle?.trim() ||
          null,
        recommendedJobKey:
          input.recommendedJobKey?.trim() ||
          resolvedJd.matched?.autoPushConfig?.recommendedJobKey?.trim() ||
          null
      })
    }

    if (ready.length === 0) {
      return {
        ok: false,
        action: 'retry_failed_push',
        mode: 'blocked',
        code: blocked[0]?.code ?? 'NO_RETRYABLE_CANDIDATES',
        message: blocked[0]?.reason ?? '没有可安全重试的候选人。',
        readyCount: 0,
        blocked,
        results: []
      }
    }

    if (input.confirmedByUser !== true) {
      return {
        ok: true,
        action: 'retry_failed_push',
        mode: 'preview',
        code: 'CONFIRMATION_REQUIRED',
        readyCount: ready.length,
        ready: ready.map((r) => ({
          uid: r.item.uid,
          name: r.item.name,
          platform: r.item.platform,
          targetJobTitle: r.targetJobTitle,
          reviewerIds: r.reviewerIds
        })),
        blocked,
        message: `共 ${ready.length} 位失败原件可安全重试推送知遇${blocked.length > 0 ? `（另有 ${blocked.length} 位被硬拦截保护跳过）` : ''}；请向 HR 确认后传 confirmedByUser: true 执行。`
      }
    }

    const results: Array<Record<string, unknown>> = []
    for (const entry of ready) {
      const pushed = await this.zhiyuPushService.previewOrExecuteBotPush({
        platform: entry.item.platform,
        candidateUids: [entry.item.uid],
        reviewerIds: entry.reviewerIds,
        roundId: entry.item.latestRoundId ?? undefined,
        jobTitle: entry.item.latestJobTitle ?? entry.targetJobTitle,
        recommendedJobTitle: entry.recommendedJobTitle ?? undefined,
        recommendedJobKey: entry.recommendedJobKey ?? undefined,
        account: entry.item.accountId ?? undefined,
        execute: true,
        confirmedByUser: true
      })
      results.push({
        uid: entry.item.uid,
        name: entry.item.name,
        platform: entry.item.platform,
        ok: pushed.ok,
        code: pushed.code ?? null,
        batchId: pushed.batchId,
        batchUrl: pushed.batchUrl,
        message: pushed.message
      })
    }

    const okCount = results.filter((r) => r.ok === true).length
    return {
      ok: okCount > 0 && okCount === results.length,
      action: 'retry_failed_push',
      mode: 'executed',
      retriedCount: results.length,
      succeededCount: okCount,
      blocked,
      results,
      message: `已完成重试推送：成功 ${okCount}/${results.length} 位${blocked.length > 0 ? `，另有 ${blocked.length} 位被安全护栏保护跳过` : ''}。`
    }
  }

  private async handleCleanupJobDrafts(
    input: CalibrationManageInput
  ): Promise<Record<string, unknown>> {
    const allJobs = await this.jobPromptStore.list()
    const explicitKeys = new Set(
      (input.jobKeys ?? []).map((k) => k.trim()).filter(Boolean)
    )

    let targets: JobPromptRecord[]
    if (explicitKeys.size > 0) {
      targets = allJobs.filter((j) => explicitKeys.has(j.jobKey))
      for (const t of targets) {
        if (t.calibrationStatus !== 'draft' || t.autoPushConfig?.enabled === true) {
          return {
            ok: false,
            action: 'cleanup_job_drafts',
            code: 'CANNOT_DELETE_ACTIVE_JOB',
            message: `安全保护：岗位「${t.jobTitle}」当前状态为 ${t.calibrationStatus ?? 'calibrating'}${t.autoPushConfig?.enabled ? '（且已开启自动推知遇）' : ''}，仅允许清理 draft 草稿。`
          }
        }
      }
    } else {
      targets = allJobs.filter(
        (j) =>
          (j.calibrationStatus === 'draft' || !j.calibrationStatus) &&
          j.autoPushConfig?.enabled !== true
      )
    }

    if (targets.length === 0) {
      return {
        ok: true,
        action: 'cleanup_job_drafts',
        mode: 'executed',
        deletedCount: 0,
        items: [],
        message: '当前没有待清理的草稿岗位画像。'
      }
    }

    if (input.confirmedByUser !== true) {
      return {
        ok: true,
        action: 'cleanup_job_drafts',
        mode: 'preview',
        code: 'CONFIRMATION_REQUIRED',
        draftCount: targets.length,
        items: targets.map((t) => ({
          jobKey: t.jobKey,
          jobTitle: t.jobTitle,
          platform: t.platform,
          updatedAt: t.updatedAt,
          promptChars: t.prompt.trim().length
        })),
        message: `共发现 ${targets.length} 个 draft 岗位草稿可清理，请向 HR 确认后传 confirmedByUser: true 执行删除。`
      }
    }

    let deletedCount = 0
    const deletedKeys: string[] = []
    for (const t of targets) {
      const res = await this.jobPromptStore.remove(t.jobKey)
      if (res.deleted) {
        deletedCount += 1
        deletedKeys.push(t.jobKey)
      }
    }

    return {
      ok: true,
      action: 'cleanup_job_drafts',
      mode: 'executed',
      deletedCount,
      deletedKeys,
      message: `已清理 ${deletedCount} 个岗位草稿。`
    }
  }
}

import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISPLAY_LABELS,
  getEnabledPlatforms,
  normalizeDisabledPlatforms
} from '../../shared/channels.js'
import type { JobPromptPlatform, JobPromptRecord, PlatformId } from '../../shared/types.js'
import {
  JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
  JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
  JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
  assessJobPromptQuality,
  compareJobPromptCandidatesForRead,
  inspectDuplicateJobPrompts
} from './calibration-truth-gate.js'
import {
  normalizeJobAccountScope,
  normalizeJobTitleForMatch,
  type JobPromptStore
} from './job-prompt-store.js'

export const PLATFORM_HALT_LOCKED_CODE = 'PLATFORM_HALT_LOCKED' as const

export interface PlatformSlotHaltInput {
  readonly platform: PlatformId
  readonly slotId?: string | null
  readonly accountId?: string | null
  readonly label?: string | null
  readonly accountLabel?: string | null
  readonly accountName?: string | null
  readonly state?: string | null
  readonly aiCanExecute?: boolean
  readonly hasHold?: boolean
  readonly blockedReason?: string | null
  readonly interventionReason?: string | null
  readonly interventionCode?: string | null
  readonly lastError?: string | null
}

export interface BlockedJobGateItem {
  readonly kind: 'missing_prompt' | 'incomplete_prompt' | 'duplicate_conflict' | 'platform_halt'
  readonly code: string
  readonly platform: JobPromptPlatform
  readonly accountId: string | null
  readonly jobId: string | null
  readonly jobKey: string | null
  readonly jobTitle: string
  readonly reasonZh: string
}

export interface ZpBlockedJobsSnapshot {
  readonly blockedJobs: BlockedJobGateItem[]
  /** Compact 1–2 line summary for `@zp` runtime context & ops overview; strictly `""` (0 bytes) when 0 blocked. */
  readonly summaryLine: string
  readonly counts: {
    readonly total: number
    readonly missingPrompt: number
    readonly incompletePrompt: number
    readonly duplicateConflict: number
    readonly platformHalt: number
  }
}

export interface BuildZpBlockedJobsSnapshotOptions {
  readonly jobPromptStore?: JobPromptStore | null
  readonly disabledPlatforms?: readonly PlatformId[]
  readonly platformFilter?: PlatformId | null
  readonly platformSlots?: readonly PlatformSlotHaltInput[]
  readonly isPlatformMuted?: (platform: PlatformId, accountId?: string | null) => boolean
  readonly maxDisplayItems?: number
}

function formatPlatformShortLabel(platform: JobPromptPlatform): string {
  if (platform === 'all') return '通用'
  return PLATFORM_DISPLAY_LABELS[platform] ?? platform
}

function formatSlotSuffix(accountId?: string | null, label?: string | null): string {
  const cleanAcc = normalizeJobAccountScope(accountId)
  if (cleanAcc === DEFAULT_ACCOUNT_SLOT_ID) return ''
  const name = label?.trim() || cleanAcc
  return `·${name}`
}

function resolveMatchedPromptSync(
  records: readonly JobPromptRecord[],
  platform: PlatformId,
  accountId: string,
  jobId: string | null,
  normTitle: string
): JobPromptRecord | null {
  const sorted = [...records]
    .filter((item) => item.prompt.trim().length > 0 && item.jobStatus !== 'offline')
    .sort(compareJobPromptCandidatesForRead)

  if (jobId) {
    const exact = sorted.find(
      (i) =>
        i.platform === platform &&
        normalizeJobAccountScope(i.accountId) === accountId &&
        i.jobId === jobId
    )
    if (exact) return exact
    const allId = sorted.find((i) => i.platform === 'all' && i.jobId === jobId)
    if (allId) return allId
  }

  if (normTitle) {
    const platTitleOnly = sorted.find(
      (i) =>
        i.platform === platform &&
        normalizeJobAccountScope(i.accountId) === accountId &&
        !i.jobId &&
        normalizeJobTitleForMatch(i.jobTitle) === normTitle
    )
    if (platTitleOnly) return platTitleOnly

    if (!jobId) {
      const platAny = sorted.find(
        (i) =>
          i.platform === platform &&
          normalizeJobAccountScope(i.accountId) === accountId &&
          normalizeJobTitleForMatch(i.jobTitle) === normTitle
      )
      if (platAny) return platAny
    }

    const allTitle = sorted.find(
      (i) =>
        i.platform === 'all' &&
        !i.jobId &&
        normalizeJobTitleForMatch(i.jobTitle) === normTitle
    )
    if (allTitle) return allTitle
  }

  return null
}

/**
 * Deterministically aggregates all currently blocked active jobs (missing standard, incomplete <200 chars,
 * genuine duplicate conflict, or active platform halt/intervention lock) at 0 network cost.
 *
 * Strictly returns `summaryLine: ""` (0 extra tokens) when zero jobs/platforms are blocked.
 */
export function buildZpBlockedJobsSnapshotSync(
  options: BuildZpBlockedJobsSnapshotOptions
): ZpBlockedJobsSnapshot {
  const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(options.disabledPlatforms))
  const enabledPlatforms = getEnabledPlatforms([...disabledSet]).filter(
    (p) => !options.platformFilter || options.platformFilter === p
  )
  const enabledSet = new Set<PlatformId>(enabledPlatforms)
  const isMuted = (platform: PlatformId, accountId?: string | null): boolean =>
    Boolean(options.isPlatformMuted?.(platform, accountId ?? DEFAULT_ACCOUNT_SLOT_ID))

  const blocked: BlockedJobGateItem[] = []
  const seenKeys = new Set<string>()
  const pushUnique = (dedupKey: string, item: BlockedJobGateItem) => {
    if (seenKeys.has(dedupKey)) return
    seenKeys.add(dedupKey)
    blocked.push(item)
  }

  const snapshot = options.jobPromptStore?.getSnapshotSync() ?? {
    version: 1 as const,
    updatedAt: '',
    items: [],
    archivedJobs: []
  }

  // 1. Platform halt / intervention locks (strictly ignore idle unconfigured logged_out slots)
  for (const slot of options.platformSlots ?? []) {
    if (!enabledSet.has(slot.platform)) continue
    const accId = normalizeJobAccountScope(slot.slotId ?? slot.accountId)
    if (isMuted(slot.platform, accId)) continue
    const state = String(slot.state ?? '').trim()
    const explicitReason =
      slot.blockedReason?.trim() ||
      slot.interventionReason?.trim() ||
      slot.lastError?.trim() ||
      slot.interventionCode?.trim() ||
      ''
    const hasExplicitError = Boolean(explicitReason)
    const isInterventionOrHold =
      state === 'intervention_required' ||
      slot.hasHold === true ||
      (state === 'logged_out' && hasExplicitError)
    if (!isInterventionOrHold) continue

    const reasonRaw =
      explicitReason ||
      (state === 'logged_out' ? '登录态失效停机' : '账号停机/待安全验证')
    const reasonCompact = reasonRaw.replace(/\s+/g, ' ').slice(0, 36)
    const slotSuffix = formatSlotSuffix(accId, slot.accountName || slot.accountLabel || slot.label)
    pushUnique(`halt:${slot.platform}:${accId}`, {
      kind: 'platform_halt',
      code: PLATFORM_HALT_LOCKED_CODE,
      platform: slot.platform,
      accountId: accId,
      jobId: null,
      jobKey: null,
      jobTitle: `${formatPlatformShortLabel(slot.platform)}${slotSuffix}账号`,
      reasonZh: reasonCompact
    })
  }

  // Helper: check distinct recruitment tracks for `(platform, normTitle)` synchronously
  const hasDistinctTracksSync = (platform: PlatformId, normTitle: string): boolean => {
    const tracks = new Set<string>()
    for (const arch of snapshot.archivedJobs) {
      if (arch.platform !== platform) continue
      if (normalizeJobAccountScope(arch.accountId) !== DEFAULT_ACCOUNT_SLOT_ID) continue
      if (normalizeJobTitleForMatch(arch.jobTitle) !== normTitle) continue
      if (arch.recruitmentType && arch.recruitmentType !== 'unknown') {
        tracks.add(arch.recruitmentType)
      }
    }
    return tracks.size >= 2
  }

  // 2. Active jobs from `archivedJobs` (`jobStatus === 'active'`)
  const evaluatedConcreteKeys = new Set<string>()
  const activeTitlesCovered = new Set<string>()

  const inspectActiveJob = (params: {
    platform: PlatformId
    accountId: string
    jobId: string | null
    jobKey: string | null
    jobTitle: string
  }) => {
    if (!enabledSet.has(params.platform)) return
    if (isMuted(params.platform, params.accountId)) return
    const normTitle = normalizeJobTitleForMatch(params.jobTitle)
    if (!normTitle) return
    const concreteKey = `${params.platform}:${params.accountId}:${params.jobId ?? normTitle}`
    if (evaluatedConcreteKeys.has(concreteKey)) return
    evaluatedConcreteKeys.add(concreteKey)
    activeTitlesCovered.add(normTitle)

    const slotRecords = snapshot.items.filter(
      (item) =>
        item.platform === 'all' ||
        (item.platform === params.platform &&
          normalizeJobAccountScope(item.accountId) === params.accountId)
    )
    const dupCheck = inspectDuplicateJobPrompts({
      records: slotRecords,
      platform: params.platform,
      accountId: params.accountId,
      jobId: params.jobId,
      jobTitle: params.jobTitle,
      hasDistinctRecruitmentTracks: hasDistinctTracksSync(params.platform, normTitle)
    })

    if (dupCheck.hasBlockingConflict) {
      pushUnique(`conflict:${concreteKey}`, {
        kind: 'duplicate_conflict',
        code: JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
        platform: params.platform,
        accountId: params.accountId,
        jobId: params.jobId,
        jobKey: params.jobKey,
        jobTitle: params.jobTitle,
        reasonZh: `重名画像冲突(${dupCheck.conflictingRecords.length}份)`
      })
      return
    }

    const effective =
      dupCheck.preferredRecord ??
      resolveMatchedPromptSync(
        slotRecords,
        params.platform,
        params.accountId,
        params.jobId,
        normTitle
      )

    if (!effective || effective.prompt.trim().length === 0) {
      pushUnique(`missing:${concreteKey}`, {
        kind: 'missing_prompt',
        code: JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
        platform: params.platform,
        accountId: params.accountId,
        jobId: params.jobId,
        jobKey: params.jobKey,
        jobTitle: params.jobTitle,
        reasonZh: '缺校准台标准'
      })
      return
    }

    const quality = assessJobPromptQuality(effective.prompt, effective.excludedCompanies)
    if (!quality.isComplete) {
      const shortTag =
        quality.effectiveCharCount < 200
          ? `画像残缺(${quality.effectiveCharCount}字<200字)`
          : !quality.hasExclusionCriteria
            ? '画像缺排除红线'
            : '画像缺核心要求'
      pushUnique(`incomplete:${concreteKey}`, {
        kind: 'incomplete_prompt',
        code: JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
        platform: params.platform,
        accountId: params.accountId,
        jobId: params.jobId ?? effective.jobId,
        jobKey: effective.jobKey,
        jobTitle: params.jobTitle,
        reasonZh: shortTag
      })
    }
  }

  for (const arch of snapshot.archivedJobs) {
    if (arch.jobStatus !== 'active' || arch.platform === 'all') continue
    inspectActiveJob({
      platform: arch.platform,
      accountId: normalizeJobAccountScope(arch.accountId),
      jobId: arch.jobId ?? null,
      jobKey: arch.jobKey,
      jobTitle: arch.jobTitle
    })
  }

  // 3. Active concrete saved items not present in `archivedJobs`
  for (const item of snapshot.items) {
    if (item.platform === 'all' || item.jobStatus === 'offline') continue
    inspectActiveJob({
      platform: item.platform,
      accountId: normalizeJobAccountScope(item.accountId),
      jobId: item.jobId ?? null,
      jobKey: item.jobKey,
      jobTitle: item.jobTitle
    })
  }

  // 4. Unbound `all:title:*` active/unknown items not already covered by concrete jobs:
  //    check competing `all:title:*` duplicates or incomplete unbound standards.
  const allItemsByNormTitle = new Map<string, JobPromptRecord[]>()
  for (const item of snapshot.items) {
    if (item.platform !== 'all' || item.jobStatus === 'offline') continue
    if (item.prompt.trim().length === 0) continue
    const norm = normalizeJobTitleForMatch(item.jobTitle)
    if (!norm) continue
    const list = allItemsByNormTitle.get(norm) ?? []
    list.push(item)
    allItemsByNormTitle.set(norm, list)
  }

  for (const [normTitle, list] of allItemsByNormTitle.entries()) {
    if (options.platformFilter) continue
    // Check if there are >=2 materially distinct complete `all` items for this title
    const distinctBodies = new Set<string>()
    const completeAll: JobPromptRecord[] = []
    for (const rec of list) {
      if (!assessJobPromptQuality(rec.prompt, rec.excludedCompanies).isComplete) continue
      const bodyKey = rec.prompt.replace(/\s+/g, '').toLowerCase()
      if (distinctBodies.has(bodyKey)) continue
      distinctBodies.add(bodyKey)
      completeAll.push(rec)
    }
    if (completeAll.length >= 2) {
      pushUnique(`conflict:all:${normTitle}`, {
        kind: 'duplicate_conflict',
        code: JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
        platform: 'all',
        accountId: null,
        jobId: null,
        jobKey: completeAll[0]!.jobKey,
        jobTitle: completeAll[0]!.jobTitle,
        reasonZh: `重名通用画像冲突(${completeAll.length}份)`
      })
      continue
    }
    if (activeTitlesCovered.has(normTitle)) continue
    // Skip if every platform for this title is explicitly offline in archivedJobs
    const archivedForTitle = snapshot.archivedJobs.filter(
      (a) => normalizeJobTitleForMatch(a.jobTitle) === normTitle
    )
    if (
      archivedForTitle.length > 0 &&
      archivedForTitle.every((a) => a.jobStatus === 'offline')
    ) {
      continue
    }
    const best = [...list].sort(compareJobPromptCandidatesForRead)[0]!
    const q = assessJobPromptQuality(best.prompt, best.excludedCompanies)
    if (!q.isComplete) {
      const shortTag =
        q.effectiveCharCount < 200
          ? `画像残缺(${q.effectiveCharCount}字<200字)`
          : !q.hasExclusionCriteria
            ? '画像缺排除红线'
            : '画像缺核心要求'
      pushUnique(`incomplete:all:${normTitle}`, {
        kind: 'incomplete_prompt',
        code: JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
        platform: 'all',
        accountId: null,
        jobId: null,
        jobKey: best.jobKey,
        jobTitle: best.jobTitle,
        reasonZh: shortTag
      })
    }
  }

  const counts = {
    total: blocked.length,
    missingPrompt: blocked.filter((b) => b.kind === 'missing_prompt').length,
    incompletePrompt: blocked.filter((b) => b.kind === 'incomplete_prompt').length,
    duplicateConflict: blocked.filter((b) => b.kind === 'duplicate_conflict').length,
    platformHalt: blocked.filter((b) => b.kind === 'platform_halt').length
  }

  if (blocked.length === 0) {
    return {
      blockedJobs: [],
      summaryLine: '',
      counts
    }
  }

  const maxItems = Math.max(1, Math.min(8, options.maxDisplayItems ?? 5))
  const rendered = blocked.slice(0, maxItems).map((b) => {
    if (b.kind === 'platform_halt') {
      return `${b.jobTitle}（${b.reasonZh}）`
    }
    const platTag = formatPlatformShortLabel(b.platform)
    const slotSuffix = b.platform !== 'all' ? formatSlotSuffix(b.accountId) : ''
    return `${platTag}${slotSuffix}「${b.jobTitle}」：${b.reasonZh}`
  })
  const overflowSuffix = blocked.length > maxItems ? ` 等共${blocked.length}项` : ''

  const summaryLine = [
    `【当前实时门禁拦截（共${blocked.length}项）】${rendered.join('；')}${overflowSuffix}。`,
    '铁律：HR 追问未打招呼原因须据实回报上述拦截（禁编造“调度重心偏移”）；派单前先告知 HR 解决或仅派未受阻岗位。'
  ].join('\n')

  return {
    blockedJobs: blocked,
    summaryLine,
    counts
  }
}

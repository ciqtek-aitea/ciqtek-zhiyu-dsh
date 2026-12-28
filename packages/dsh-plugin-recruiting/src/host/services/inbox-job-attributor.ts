import type { CandidateFollowUpHandle, PlatformId } from '../../shared/types.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { InboxReconcileStore } from './inbox-reconcile-store.js'
import type { JobPromptStore } from './job-prompt-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'

/**
 * Matches non-job placeholder keys frequently emitted during inbox-cleanup rounds
 * (e.g. `unassigned-inbox`, `__unassigned__`, `boss-inbox-cleanup-20261228`, `unknown`).
 */
const PLACEHOLDER_JOB_KEY_RE =
  /^(?:unassigned(?:[-_].*)?|__unassigned__|inbox[-_]?cleanup(?:[-_].*)?|(?:boss|zhilian|liepin|51job)[-_]inbox(?:[-_].*)?|general(?:[-_]inbox)?|unknown|none|null|n\/a|default[-_]inbox)$/i

const PLACEHOLDER_JOB_TITLE_RE =
  /^(?:未归类岗位|未分配岗位|收件箱未归属|未归属岗位|未归属|待归属|收件箱清理|收件箱|历史收件箱|未知岗位|默认岗位|unassigned|inbox|unknown|none|n\/a)$/i

export function isPlaceholderJobKey(jobKey?: string | null): boolean {
  const clean = typeof jobKey === 'string' ? jobKey.trim() : ''
  if (!clean) return true
  return PLACEHOLDER_JOB_KEY_RE.test(clean)
}

export function isPlaceholderJobTitle(jobTitle?: string | null): boolean {
  const clean = typeof jobTitle === 'string' ? jobTitle.trim() : ''
  if (!clean) return true
  return PLACEHOLDER_JOB_TITLE_RE.test(clean)
}

export interface InboxJobAttributionResult {
  attributed: boolean
  jobKey: string | null
  jobTitle: string | null
  matchedPromptKey: string | null
  source:
    | 'explicit'
    | 'inbox_thread'
    | 'capture_batch'
    | 'talent_pool'
    | 'unattributed'
  reason?: string
}

export interface ResolveInboxCandidateRealJobParams {
  platform: PlatformId
  accountId?: string | null
  uid: string
  uidAliases?: readonly (string | null | undefined)[]
  explicitJobKey?: string | null
  explicitJobTitle?: string | null
  inboxReconcileStore?: InboxReconcileStore | null
  captureBatchStore?: CaptureBatchStore | null
  talentPoolStore?: TalentPoolStore | null
  jobPromptStore?: JobPromptStore | null
}

/**
 * Step 4 deterministic job-key rebinding for inbox/attachment candidates.
 * Eliminates `unassigned-inbox` placeholders that silently break `AutoZhiyuPushService`,
 * while strictly refusing to guess across unrelated jobs when no genuine job metadata exists.
 */
export async function resolveInboxCandidateRealJob(
  params: ResolveInboxCandidateRealJobParams
): Promise<InboxJobAttributionResult> {
  const cleanExplicitKey = !isPlaceholderJobKey(params.explicitJobKey)
    ? params.explicitJobKey!.trim()
    : null
  const cleanExplicitTitle = !isPlaceholderJobTitle(params.explicitJobTitle)
    ? params.explicitJobTitle!.trim()
    : null

  const candidateHints = [
    params.uid,
    ...(params.uidAliases ?? [])
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

  const validateAgainstPromptStore = async (
    candidateJobKey: string | null,
    candidateJobTitle: string | null
  ): Promise<{ jobKey: string | null; jobTitle: string | null; matchedPromptKey: string | null }> => {
    if (!candidateJobKey && !candidateJobTitle) {
      return { jobKey: null, jobTitle: null, matchedPromptKey: null }
    }
    if (!params.jobPromptStore) {
      return {
        jobKey: candidateJobKey,
        jobTitle: candidateJobTitle,
        matchedPromptKey: null
      }
    }
    const resolved = await params.jobPromptStore
      .resolveForJob({
        platform: params.platform,
        accountId: params.accountId,
        jobId: candidateJobKey,
        jobTitle: candidateJobTitle
      })
      .catch(() => ({ hasPrompt: false, matched: null }))
    if (resolved.hasPrompt && resolved.matched) {
      return {
        jobKey: candidateJobKey ?? resolved.matched.jobId ?? resolved.matched.jobKey,
        jobTitle: candidateJobTitle ?? resolved.matched.jobTitle,
        matchedPromptKey: resolved.matched.jobKey
      }
    }
    return {
      jobKey: candidateJobKey,
      jobTitle: candidateJobTitle,
      matchedPromptKey: null
    }
  }

  // Layer 1: Explicit non-placeholder jobKey / jobTitle
  if (cleanExplicitKey || cleanExplicitTitle) {
    const validated = await validateAgainstPromptStore(cleanExplicitKey, cleanExplicitTitle)
    if (validated.jobKey || validated.jobTitle) {
      return {
        attributed: true,
        jobKey: validated.jobKey,
        jobTitle: validated.jobTitle,
        matchedPromptKey: validated.matchedPromptKey,
        source: 'explicit'
      }
    }
  }

  // Layer 2: InboxReconcileStore real thread jobId/jobTitle for this exact (platform, accountId, uid)
  if (params.inboxReconcileStore) {
    for (const token of candidateHints) {
      const thread = await params.inboxReconcileStore
        .getThread(params.platform, params.accountId, token)
        .catch(() => null)
      if (!thread) continue
      const threadKey = !isPlaceholderJobKey(thread.jobId) ? thread.jobId!.trim() : null
      const threadTitle = !isPlaceholderJobTitle(thread.jobTitle) ? thread.jobTitle!.trim() : null
      if (threadKey || threadTitle) {
        const validated = await validateAgainstPromptStore(threadKey, threadTitle)
        return {
          attributed: true,
          jobKey: validated.jobKey,
          jobTitle: validated.jobTitle,
          matchedPromptKey: validated.matchedPromptKey,
          source: 'inbox_thread'
        }
      }
    }
  }

  // Layer 3: CaptureBatchStore remembered per-slot candidate job context
  if (params.captureBatchStore && candidateHints.length > 0) {
    const cached = params.captureBatchStore.lookupCandidateJobContextForSlot(
      params.platform,
      params.accountId ?? 'default',
      ...candidateHints
    )
    const cachedKey = !isPlaceholderJobKey(cached.jobKey) ? cached.jobKey!.trim() : null
    const cachedTitle = !isPlaceholderJobTitle(cached.jobTitle) ? cached.jobTitle!.trim() : null
    if (cachedKey || cachedTitle) {
      const validated = await validateAgainstPromptStore(cachedKey, cachedTitle)
      return {
        attributed: true,
        jobKey: validated.jobKey,
        jobTitle: validated.jobTitle,
        matchedPromptKey: validated.matchedPromptKey,
        source: 'capture_batch'
      }
    }
  }

  // Layer 4: TalentPoolStore historical trusted job metadata for this exact candidate
  if (params.talentPoolStore) {
    for (const token of candidateHints) {
      const detail = await params.talentPoolStore
        .getTalentPoolCandidate(token, params.platform, params.accountId)
        .catch(() => null)
      if (!detail) continue
      const trustedProfileJob = detail.profile.latestJobTitleSource !== 'unattributed'
      const poolKeyCandidates = [
        trustedProfileJob ? detail.profile.latestJobKey : null,
        detail.profile.contactMeta?.jobId,
        detail.originalResume?.jobId
      ]
      const poolTitleCandidates = [
        trustedProfileJob ? detail.profile.latestJobTitle : null
      ]
      const poolKey =
        poolKeyCandidates.find((k) => !isPlaceholderJobKey(k))?.trim() ?? null
      const poolTitle =
        poolTitleCandidates.find((t) => !isPlaceholderJobTitle(t))?.trim() ?? null
      if (poolKey || poolTitle) {
        const validated = await validateAgainstPromptStore(poolKey, poolTitle)
        return {
          attributed: true,
          jobKey: validated.jobKey,
          jobTitle: validated.jobTitle,
          matchedPromptKey: validated.matchedPromptKey,
          source: 'talent_pool'
        }
      }
    }
  }

  // Strict no-guessing guarantee: unattributed inbox messages NEVER borrow an unrelated jobKey!
  return {
    attributed: false,
    jobKey: null,
    jobTitle: null,
    matchedPromptKey: null,
    source: 'unattributed',
    reason: 'JOB_UNATTRIBUTED_NEEDS_BINDING'
  }
}

/** Compactly projects `followUpHandle` for list views by omitting >64-char BOSS `securityId` tokens. */
export function compactCalibrationFollowUpHandle(
  handle: CandidateFollowUpHandle,
  includeFull = false
): CandidateFollowUpHandle {
  if (includeFull) return handle
  return {
    candidateRef: handle.candidateRef && handle.candidateRef.length <= 64 ? handle.candidateRef : null,
    jobId: handle.jobId,
    ...(handle.boss
      ? {
          boss: {
            numericUid: handle.boss.numericUid,
            securityId:
              handle.boss.securityId && handle.boss.securityId.length <= 64
                ? handle.boss.securityId
                : null,
            friendSource: handle.boss.friendSource
          }
        }
      : {}),
    ...(handle.zhilian ? { zhilian: handle.zhilian } : {})
  }
}

export function truncateCalibrationListText(raw?: string | null, maxLen = 120): string | null {
  const s = raw?.trim() || ''
  if (!s) return null
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s
}

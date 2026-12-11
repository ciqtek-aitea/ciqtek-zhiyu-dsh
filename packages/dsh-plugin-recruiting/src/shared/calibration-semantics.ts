import type {
  CandidateAttachment,
  CandidateDecision,
  CandidatePushState,
  CandidatePushStatus,
  HumanCalibrationVerdict,
  SourcingChannel
} from './types.js'

export type HumanFilterValue = 'all' | 'suitable' | 'unsuitable' | 'unreviewed'
export type HumanJudgmentCategory = 'suitable' | 'unsuitable' | 'unreviewed'

export interface HumanJudgmentCandidateLike {
  humanVerdict?: HumanCalibrationVerdict | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  aiDecision?: CandidateDecision | null
  latestAiDecision?: CandidateDecision | null
  decision?: CandidateDecision | null
  latestDecision?: CandidateDecision | null
  score?: number | null
  latestScore?: number | null
  evidence?: readonly unknown[] | null
  latestEvidence?: readonly unknown[] | null
}

/**
 * Returns true when a candidate has not been scored by AI yet (no positive score and no grounded evidence).
 */
export function isUnratedCandidateLike(c: HumanJudgmentCandidateLike): boolean {
  const score = c.score ?? c.latestScore ?? null
  const evidence = c.evidence ?? c.latestEvidence ?? null
  const hasScore = typeof score === 'number' && Number.isFinite(score) && score > 0
  const hasEvidence = Array.isArray(evidence) && evidence.length > 0
  return !hasScore && !hasEvidence
}

/**
 * Single source of truth mapping `(aiDecision/unrated × humanVerdict)` into the 3 human judgment buckets:
 * - `suitable` (认同/合适): `false_negative` OR (`aligned` when unrated OR AI origin !== 'reject')
 * - `unsuitable` (不合适): `false_positive` OR (`aligned` when AI-rated AND AI origin === 'reject')
 * - `unreviewed` (未审): `unreviewed` or unset
 */
export function classifyHumanJudgment(c: HumanJudgmentCandidateLike): HumanJudgmentCategory {
  const verdict = c.humanVerdict ?? c.latestHumanVerdict ?? 'unreviewed'
  if (!verdict || verdict === 'unreviewed') return 'unreviewed'
  if (verdict === 'false_negative') return 'suitable'
  if (verdict === 'false_positive') return 'unsuitable'
  // verdict === 'aligned':
  if (isUnratedCandidateLike(c)) return 'suitable'
  const aiOrigin = c.aiDecision ?? c.latestAiDecision ?? c.decision ?? c.latestDecision ?? null
  return aiOrigin === 'reject' ? 'unsuitable' : 'suitable'
}

export interface CalibrationVisibilityCandidateLike {
  greeted?: boolean | null
  greetedAt?: string | null
  sourcingChannel?: SourcingChannel | null
  hasVerifiedOriginalAttachment?: boolean | null
  attachmentVerified?: boolean | null
  attachment?: Pick<CandidateAttachment, 'kind' | 'verified'> | null
  humanVerdict?: HumanCalibrationVerdict | null
  latestHumanVerdict?: HumanCalibrationVerdict | null
  pushState?: Pick<CandidatePushState, 'status'> | null
  latestPushState?: Pick<CandidatePushState, 'status'> | null
  pushStatus?: CandidatePushStatus | 'pending' | null
  latestPushStatus?: CandidatePushStatus | 'pending' | null
}

/**
 * Strict Foreground Calibration Workbench Entry Gate (North-Star Pillar 1):
 * A candidate appears in the foreground Calibration Workbench ONLY if at least ONE holds:
 * 1. Explicitly greeted (`greeted === true` or non-empty `greetedAt`), OR
 * 2. Active inbound/IM conversation (`sourcingChannel === 'im'`), OR
 * 3. Verified original attachment archived, OR
 * 4. Already manually calibrated by HR (`humanVerdict !== 'unreviewed'`), OR
 * 5. Push already succeeded, in-flight (`pushing`/`pending`), or reconcile-locked (`unknown`).
 */
export function isVisibleInCalibrationWorkbench(c: CalibrationVisibilityCandidateLike): boolean {
  if (c.greeted === true) return true
  if (typeof c.greetedAt === 'string' && c.greetedAt.trim().length > 0) return true
  if (c.sourcingChannel === 'im') return true
  if (c.hasVerifiedOriginalAttachment === true || c.attachmentVerified === true) return true
  if (c.attachment?.kind === 'original_attachment' && c.attachment.verified === true) return true
  const verdict = c.humanVerdict ?? c.latestHumanVerdict ?? 'unreviewed'
  if (verdict && verdict !== 'unreviewed') return true
  const pushStatus =
    c.pushState?.status ?? c.latestPushState?.status ?? c.pushStatus ?? c.latestPushStatus ?? null
  if (
    pushStatus === 'succeeded' ||
    pushStatus === 'pushing' ||
    pushStatus === 'pending' ||
    pushStatus === 'unknown'
  ) {
    return true
  }
  return false
}

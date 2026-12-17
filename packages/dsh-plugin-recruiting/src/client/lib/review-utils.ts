import {
  classifyHumanJudgment,
  type HumanFilterValue
} from '../../shared/calibration-semantics.js'
import type {
  CandidateDecision,
  CandidateEvidence,
  CaptureBatchView,
  ChannelControlState,
  ChannelDescriptor,
  PlatformId,
  PushMaterialSourceKind,
  ReviewCandidate,
  ReviewCandidateOnlineResumeExport,
  RoundSummary,
  SourcingChannel,
  TalentPoolArchivedAttachment,
  TalentPoolCandidateDetail,
  TalentPoolOnlineResumeExport,
  ZhiyuScreeningStatus
} from '../../shared/types.js'

export type AttachmentFileKind = 'pdf' | 'word' | 'image' | 'other' | 'none'
export type WorkbenchDocMode = 'pdf' | 'online_pdf' | 'resume' | 'raw'
export type DeskThemeMode = 'dark-warm' | 'dark-tinted' | 'light'

export type PrimaryPushActionKind =
  | 'unknown_reconcile'
  | 'view_zhiyu_batch'
  | 'pushing'
  | 'push_ready'
  | 'locked_no_attachment'
  | 'locked_readonly'

export interface CitationTextSegment {
  text: string
  citationIndex: number | null
  isActive: boolean
}

export interface RoundFilterOption {
  roundId: string
  label: string
  count: number
}

export type AttachmentFilterValue = 'all' | 'has_attachment' | 'online_only'

export interface ReviewFilterState {
  platform: 'all' | PlatformId
  accountId?: string
  sourcingChannel?: 'all' | SourcingChannel
  jobTitle?: string
  decision: 'all' | CandidateDecision
  humanFilter?: HumanFilterValue
  zhiyuStatusFilter?: 'all' | ZhiyuScreeningStatus
  attachmentFilter?: AttachmentFilterValue
  onlyWithAttachment: boolean
  onlyWithOriginalResume?: boolean
  searchQuery: string
}

export interface ZhiyuFilterCounts {
  all: number
  interview: number
  reject: number
  hold: number
  pending: number
}

export function resolveCandidateZhiyuStatus(
  candidate: ReviewCandidate
): ZhiyuScreeningStatus | null {
  if (candidate.zhiyuScreening) {
    return candidate.zhiyuScreening.aggregatedStatus
  }
  if (candidate.pushState.status === 'succeeded') {
    return 'pending'
  }
  return null
}

export function computeZhiyuFilterCounts(
  candidates: readonly ReviewCandidate[]
): ZhiyuFilterCounts {
  const counts: ZhiyuFilterCounts = {
    all: candidates.length,
    interview: 0,
    reject: 0,
    hold: 0,
    pending: 0
  }
  for (const c of candidates) {
    const st = resolveCandidateZhiyuStatus(c)
    if (!st) continue
    counts[st] += 1
  }
  return counts
}

export interface HumanFilterCounts {
  all: number
  suitable: number
  unsuitable: number
  unreviewed: number
}

export function computeHumanFilterCounts(
  candidates: readonly ReviewCandidate[]
): HumanFilterCounts {
  const counts: HumanFilterCounts = {
    all: candidates.length,
    suitable: 0,
    unsuitable: 0,
    unreviewed: 0
  }
  for (const c of candidates) {
    const j = classifyHumanJudgment(c)
    counts[j] += 1
  }
  return counts
}

export function formatCandidatePlatformAccountLabel(
  platform: PlatformId,
  accountLabel?: string | null,
  accountId?: string | null
): string {
  const short = platformShortLabel(platform)
  const label = typeof accountLabel === 'string' ? accountLabel.trim() : ''
  if (label) return `${short} · ${label}`
  const cleanId = typeof accountId === 'string' ? accountId.trim() : ''
  if (cleanId && cleanId !== 'default') return `${short} · ${cleanId}`
  return short
}

export interface ReviewRoundStats {
  all: number
  recommend: number
  review: number
  reject: number
  verifiedAttachment: number
  withOriginalResume: number
  pushed: number
  unknown: number
}

export interface JobTitleFilterOption {
  jobTitle: string
  count: number
}

export interface PushRoundGroup {
  roundId: string
  platform: PlatformId
  jobTitle: string
  candidates: ReviewCandidate[]
}

export interface SelectionSummary {
  validSelectedUids: string[]
  visibleSelectedCount: number
  hiddenSelectedCount: number
}

export function platformDisplayLabel(platform: PlatformId): string {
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

export function platformShortLabel(platform: PlatformId): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS'
    case 'zhilian':
      return '智联'
    case '51job':
      return '51job'
  }
}

export function sourcingChannelLabel(channel?: SourcingChannel | null): string | null {
  switch (channel) {
    case 'recommend':
      return '推荐池'
    case 'search':
      return '搜索'
    case 'im':
      return '主动沟通'
    default:
      return null
  }
}

export function decisionLabel(decision: CandidateDecision): string {
  switch (decision) {
    case 'recommend':
      return '推荐'
    case 'review':
      return '待核'
    case 'reject':
      return '不推荐'
  }
}

export function controlStateLabel(state: ChannelControlState): string {
  switch (state) {
    case 'logged_out':
      return '未登录'
    case 'human_gui':
      return '人工模式'
    case 'syncing_to_ai':
      return '单向同步中'
    case 'ai_running':
      return 'AI 托管中'
    case 'pausing_ai':
      return '正在接管'
    case 'intervention_required':
      return '待人工介入'
  }
}

export function controlStateRailBadge(state: ChannelControlState): string {
  switch (state) {
    case 'logged_out':
      return '未登录'
    case 'human_gui':
      return '人工'
    case 'syncing_to_ai':
    case 'ai_running':
    case 'pausing_ai':
      return 'AI托管'
    case 'intervention_required':
      return '需介入'
  }
}

type OnlineExportLike =
  | TalentPoolOnlineResumeExport
  | ReviewCandidateOnlineResumeExport
  | null
  | undefined

/**
 * Checks whether a Zhilian candidate has a verified Zhilian official exported PDF eligible for
 * controlled manual 1-click Zhiyu push (Item #251). Strictly false for Liepin, BOSS, and 51job.
 */
export function isZhilianOfficialExportPushable(
  candidate: ReviewCandidate,
  onlineExport?: OnlineExportLike
): boolean {
  if (candidate.platform !== 'zhilian') return false
  const exp = onlineExport ?? candidate.onlineResumeExport
  if (!exp || exp.kind !== 'platform_online_export' || exp.verified !== true) return false
  if (exp.format !== 'pdf') return false
  if (exp.source && exp.source !== 'zhilian_official_save_local') return false
  return true
}

/**
 * Resolves the manual Zhiyu push material source kind for a candidate:
 * - Priority 1 (all platforms): verified candidate-uploaded original attachment (`original_attachment`)
 * - Priority 2 (Zhilian manual push ONLY): verified Zhilian official exported PDF (`platform_online_export`)
 * - Otherwise `null` (blocked; Liepin / BOSS / 51job never allow `platform_online_export`).
 */
export function resolveManualPushFileSourceKind(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): PushMaterialSourceKind | null {
  if (hasVerifiedOriginalAttachment(candidate, archivedAttachment)) {
    return 'original_attachment'
  }
  if (isZhilianOfficialExportPushable(candidate, onlineExport)) {
    return 'platform_online_export'
  }
  return null
}

/**
 * Policy 2 Hard Gate + Item #251 Controlled Manual Zhilian Official PDF Push:
 * - All platforms: verified original attachment (`original_attachment`) -> selectable
 * - Zhilian ONLY: when no original attachment exists, verified Zhilian official exported PDF -> selectable for manual push
 * - Liepin / BOSS / 51job: strictly original attachment only
 * - `unknown` (exit code 4), `pushing`, and `succeeded` are strictly locked.
 */
export function canSelectCandidateForPush(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): boolean {
  const sourceKind = resolveManualPushFileSourceKind(candidate, archivedAttachment, onlineExport)
  if (!sourceKind) return false
  return candidate.pushState.status === 'not_pushed' || candidate.pushState.status === 'failed'
}

export function getCandidateCheckboxTooltip(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): string {
  const sourceKind = resolveManualPushFileSourceKind(candidate, archivedAttachment, onlineExport)
  if (!sourceKind) {
    return candidate.platform === 'zhilian'
      ? '缺少本人附件原件或智联官方 PDF，暂不可推送知遇（可先导出智联官方 PDF 或索要本人附件）'
      : '缺少本人附件原件，暂不可推送知遇（策略 2）'
  }
  if (candidate.pushState.status === 'unknown') {
    return '推送状态未知（退出码 4），已锁定原请求 ID，仅允许只读对账'
  }
  if (candidate.pushState.status === 'succeeded') {
    return '已成功推送至知遇，防重复提交'
  }
  if (candidate.pushState.status === 'pushing') {
    return '正在推送知遇中'
  }
  if (sourceKind === 'platform_online_export') {
    return '勾选加入知遇手动推送清单（将使用智联官方导出 PDF，非本人上传附件）'
  }
  return '勾选加入知遇推送清单'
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
 * Builds a deterministic, filesystem-safe (`^[A-Za-z0-9._-]+$`) synthetic roundId for verified
 * original-attachment candidates captured directly via IM / ledger (`roundId === null`).
 */
export function buildDirectPushRoundId(
  platform: PlatformId,
  jobTitle?: string | null
): string {
  const normalizedJob = (jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
  const suffix = normalizedJob ? stableShortHashHex(normalizedJob) : 'general'
  return `direct-push-${platform}-${suffix}`
}

export function computeJobTitleOptions(
  candidates: readonly ReviewCandidate[]
): JobTitleFilterOption[] {
  const counts = new Map<string, number>()
  for (const c of candidates) {
    const title = c.jobTitle?.trim()
    if (!title) continue
    counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([jobTitle, count]) => ({ jobTitle, count }))
    .sort((a, b) => b.count - a.count || a.jobTitle.localeCompare(b.jobTitle, 'zh-CN'))
}

export function groupCandidatesByRoundForPush(
  candidates: readonly ReviewCandidate[],
  fallbackRoundId = '',
  fallbackPlatform: PlatformId = 'liepin',
  fallbackJobTitle = '招聘筛选'
): PushRoundGroup[] {
  const groups = new Map<string, PushRoundGroup>()
  for (const c of candidates) {
    const plat = c.platform ?? fallbackPlatform
    const resolvedJobTitle = c.jobTitle?.trim() || fallbackJobTitle
    const explicitRoundId = (c.roundId ?? fallbackRoundId).trim()
    const roundId = explicitRoundId || buildDirectPushRoundId(plat, c.jobTitle)
    const existing = groups.get(roundId)
    if (existing) {
      existing.candidates.push(c)
    } else {
      groups.set(roundId, {
        roundId,
        platform: plat,
        jobTitle: resolvedJobTitle,
        candidates: [c]
      })
    }
  }
  return [...groups.values()]
}

export function filterReviewCandidates(
  candidates: readonly ReviewCandidate[],
  roundPlatform: PlatformId,
  filters: ReviewFilterState,
  fullTextMatchedUids?: ReadonlySet<string> | null
): ReviewCandidate[] {
  const q = filters.searchQuery.trim().toLowerCase()
  const jobFilter = filters.jobTitle?.trim() || 'all'
  return candidates.filter((c) => {
    const candPlatform = c.platform ?? roundPlatform
    if (filters.platform !== 'all' && candPlatform !== filters.platform) {
      return false
    }
    if (filters.accountId && filters.accountId !== 'all') {
      const candAccId = (c.accountId ?? '').trim() || 'default'
      if (candAccId !== filters.accountId) {
        return false
      }
    }
    if (
      filters.sourcingChannel &&
      filters.sourcingChannel !== 'all' &&
      c.sourcingChannel !== filters.sourcingChannel
    ) {
      return false
    }
    if (jobFilter !== 'all' && (c.jobTitle?.trim() || '') !== jobFilter) {
      return false
    }
    if (filters.decision !== 'all' && c.decision !== filters.decision) {
      return false
    }
    if (
      filters.humanFilter &&
      filters.humanFilter !== 'all' &&
      classifyHumanJudgment(c) !== filters.humanFilter
    ) {
      return false
    }
    if (filters.zhiyuStatusFilter && filters.zhiyuStatusFilter !== 'all') {
      const zyStatus = resolveCandidateZhiyuStatus(c)
      if (zyStatus !== filters.zhiyuStatusFilter) {
        return false
      }
    }
    const hasVerifiedAttachment =
      c.attachment.kind === 'original_attachment' && c.attachment.verified
    const effectiveAttFilter: AttachmentFilterValue =
      filters.attachmentFilter ?? (filters.onlyWithAttachment ? 'has_attachment' : 'all')
    if (effectiveAttFilter === 'has_attachment' && !hasVerifiedAttachment) {
      return false
    }
    if (effectiveAttFilter === 'online_only' && hasVerifiedAttachment) {
      return false
    }
    if (filters.onlyWithOriginalResume && !c.hasArchivedOriginalResume) {
      return false
    }
    if (q) {
      if (fullTextMatchedUids?.has(c.uid)) {
        return true
      }
      const haystack = [
        c.name,
        c.jobTitle,
        c.currentTitle,
        c.company,
        c.education,
        c.city,
        c.summary,
        c.rawResumeText,
        ...c.evidence.map((e) => `${e.claim} ${e.sourceQuote}`),
        ...c.gaps
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
}

export function computeRoundStats(candidates: readonly ReviewCandidate[]): ReviewRoundStats {
  let recommend = 0
  let review = 0
  let reject = 0
  let verifiedAttachment = 0
  let withOriginalResume = 0
  let pushed = 0
  let unknown = 0

  for (const c of candidates) {
    if (c.decision === 'recommend') recommend += 1
    else if (c.decision === 'review') review += 1
    else reject += 1

    if (c.attachment.kind === 'original_attachment' && c.attachment.verified) {
      verifiedAttachment += 1
    }
    if (c.hasArchivedOriginalResume) {
      withOriginalResume += 1
    }
    if (c.pushState.status === 'succeeded') pushed += 1
    if (c.pushState.status === 'unknown') unknown += 1
  }

  return {
    all: candidates.length,
    recommend,
    review,
    reject,
    verifiedAttachment,
    withOriginalResume,
    pushed,
    unknown
  }
}

export function computeSelectionSummary(
  allCandidates: readonly ReviewCandidate[],
  filteredCandidates: readonly ReviewCandidate[],
  selectedUids: ReadonlySet<string>
): SelectionSummary {
  const candidateMap = new Map<string, ReviewCandidate>()
  for (const c of allCandidates) {
    candidateMap.set(c.uid, c)
  }
  const filteredUidSet = new Set(filteredCandidates.map((c) => c.uid))

  const validSelectedUids: string[] = []
  let visibleSelectedCount = 0
  let hiddenSelectedCount = 0

  for (const uid of selectedUids) {
    const candidate = candidateMap.get(uid)
    if (!candidate || !canSelectCandidateForPush(candidate)) continue
    validSelectedUids.push(uid)
    if (filteredUidSet.has(uid)) {
      visibleSelectedCount += 1
    } else {
      hiddenSelectedCount += 1
    }
  }

  return {
    validSelectedUids,
    visibleSelectedCount,
    hiddenSelectedCount
  }
}

export function formatElapsedTimer(isoStart: string | null, nowMs = Date.now()): string {
  if (!isoStart) return '00:00'
  const startMs = Date.parse(isoStart)
  if (!Number.isFinite(startMs)) return '00:00'
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatOneIdShort(userId: string): string {
  const clean = userId.replace(/^oneid-/i, '').trim()
  return clean.slice(0, 8)
}

export function resolveEnabledPlatform(
  activeChannel: PlatformId,
  activeRoundPlatform: PlatformId | null | undefined,
  channels: readonly ChannelDescriptor[]
): PlatformId {
  const isEnabled = (platform: PlatformId | null | undefined): platform is PlatformId =>
    Boolean(
      platform && channels.some((ch) => ch.platform === platform && ch.availability === 'enabled')
    )

  if (isEnabled(activeChannel)) return activeChannel
  if (isEnabled(activeRoundPlatform)) return activeRoundPlatform
  return channels.find((ch) => ch.availability === 'enabled')?.platform ?? 'liepin'
}

export function decisionShortLabel(decision: CandidateDecision): string {
  switch (decision) {
    case 'recommend':
      return '推荐'
    case 'review':
      return '待核'
    case 'reject':
      return '排除'
  }
}

/**
 * Legacy ledger-only candidates without an AI score or grounded evidence are treated as unrated
 * so they display a calm neutral `未评` indicator rather than bright amber `0 待核`.
 */
export function isUnratedCandidate(candidate: ReviewCandidate): boolean {
  return candidate.score <= 0 && candidate.evidence.length === 0
}

export function hasVerifiedOriginalAttachment(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null
): boolean {
  const candVerified =
    candidate.attachment.kind === 'original_attachment' && candidate.attachment.verified === true
  const archivedVerified =
    archivedAttachment?.kind === 'original_attachment' && archivedAttachment.verified === true
  return candVerified || archivedVerified
}

export function detectAttachmentFileKind(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null
): AttachmentFileKind {
  if (!hasVerifiedOriginalAttachment(candidate, archivedAttachment)) {
    return 'none'
  }
  const mime = (archivedAttachment?.mimeType ?? '').toLowerCase()
  const filename = (archivedAttachment?.filename || candidate.attachment.filename || '').trim()

  if (mime === 'application/pdf' || /\.pdf$/i.test(filename)) {
    return 'pdf'
  }
  if (
    mime === 'application/msword' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    /\.docx?$/i.test(filename)
  ) {
    return 'word'
  }
  if (mime.startsWith('image/') || /\.(?:png|jpe?g|webp)$/i.test(filename)) {
    return 'image'
  }
  return 'other'
}

export function hasVerifiedOnlinePdfExport(
  candidate: ReviewCandidate,
  onlineExport?: OnlineExportLike
): boolean {
  const exp = onlineExport ?? candidate.onlineResumeExport
  return Boolean(exp && exp.kind === 'platform_online_export' && exp.verified === true && exp.format === 'pdf')
}

/**
 * Resume-First smart default document view:
 * - Priority 1: Verified original attachment (PDF / Word / image / other) -> 'pdf'
 * - Priority 2 (Zhilian only): Verified Zhilian official exported PDF -> 'online_pdf'
 * - Default: Online resume -> 'resume' (A4 Editorial Paper Online Resume)
 */
export function resolveSmartDefaultDocMode(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): 'pdf' | 'online_pdf' | 'resume' {
  if (hasVerifiedOriginalAttachment(candidate, archivedAttachment)) return 'pdf'
  if (isZhilianOfficialExportPushable(candidate, onlineExport)) return 'online_pdf'
  return 'resume'
}

export function resolveEffectiveDocMode(
  candidate: ReviewCandidate,
  requestedMode: WorkbenchDocMode | null | undefined,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): WorkbenchDocMode {
  if (requestedMode === 'raw') return 'raw'
  if (requestedMode === 'resume') return 'resume'
  if (requestedMode === 'pdf') {
    return hasVerifiedOriginalAttachment(candidate, archivedAttachment)
      ? 'pdf'
      : resolveSmartDefaultDocMode(candidate, archivedAttachment, onlineExport)
  }
  if (requestedMode === 'online_pdf') {
    return hasVerifiedOnlinePdfExport(candidate, onlineExport) ? 'online_pdf' : 'resume'
  }
  return resolveSmartDefaultDocMode(candidate, archivedAttachment, onlineExport)
}

/**
 * Resolves the primary CTA state in the Stage Header:
 * - Exit-code-4 `unknown` ALWAYS locks to `unknown_reconcile` (NEVER allows resend)
 * - `succeeded` links to existing Zhiyu batch
 * - Verified original attachment (all platforms) OR verified Zhilian official PDF (manual push only) enables `push_ready`
 * - Missing eligible file stays softly locked (`locked_no_attachment`)
 */
export function resolvePrimaryPushAction(
  candidate: ReviewCandidate,
  archivedAttachment?: TalentPoolArchivedAttachment | null,
  onlineExport?: OnlineExportLike
): PrimaryPushActionKind {
  if (candidate.pushState.status === 'unknown') {
    return 'unknown_reconcile'
  }
  if (candidate.pushState.status === 'succeeded') {
    return 'view_zhiyu_batch'
  }
  if (candidate.pushState.status === 'pushing') {
    return 'pushing'
  }
  if (resolveManualPushFileSourceKind(candidate, archivedAttachment, onlineExport) !== null) {
    return 'push_ready'
  }
  return 'locked_no_attachment'
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface CitationMatchRange {
  start: number
  end: number
  citationIndex: number
  isActive: boolean
}

/**
 * Matches verbatim `sourceQuote` entries inside a resume text block and returns
 * non-overlapping React-safe text segments for smooth RAG citation highlighting.
 */
export function splitTextWithCitations(
  text: string,
  evidence: readonly CandidateEvidence[],
  activeCitationIndex: number | null
): CitationTextSegment[] {
  if (!text || evidence.length === 0) {
    return text ? [{ text, citationIndex: null, isActive: false }] : []
  }

  const candidates: CitationMatchRange[] = []

  evidence.forEach((ev, idx) => {
    const quote = ev.sourceQuote.trim()
    if (quote.length < 2) return
    const citationIndex = idx + 1
    const isActive = activeCitationIndex === citationIndex

    const exactIdx = text.indexOf(quote)
    if (exactIdx !== -1) {
      candidates.push({
        start: exactIdx,
        end: exactIdx + quote.length,
        citationIndex,
        isActive
      })
      return
    }

    // Fallback: whitespace-tolerant verbatim match (e.g. newline vs space differences)
    const tokens = quote.split(/\s+/).filter(Boolean)
    if (tokens.length > 1) {
      const pattern = new RegExp(tokens.map(escapeRegExp).join('\\s+'))
      const match = pattern.exec(text)
      if (match && match.index !== undefined) {
        candidates.push({
          start: match.index,
          end: match.index + match[0].length,
          citationIndex,
          isActive
        })
      }
    }
  })

  if (candidates.length === 0) {
    return [{ text, citationIndex: null, isActive: false }]
  }

  // Prioritize active citation, then earlier start, then longer verbatim quote
  candidates.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    if (a.start !== b.start) return a.start - b.start
    return b.end - b.start - (a.end - a.start)
  })

  const accepted: CitationMatchRange[] = []
  for (const cand of candidates) {
    const overlaps = accepted.some((r) => cand.start < r.end && cand.end > r.start)
    if (!overlaps) {
      accepted.push(cand)
    }
  }

  accepted.sort((a, b) => a.start - b.start)

  const segments: CitationTextSegment[] = []
  let cursor = 0
  for (const range of accepted) {
    if (range.start > cursor) {
      segments.push({
        text: text.slice(cursor, range.start),
        citationIndex: null,
        isActive: false
      })
    }
    segments.push({
      text: text.slice(range.start, range.end),
      citationIndex: range.citationIndex,
      isActive: range.isActive
    })
    cursor = range.end
  }
  if (cursor < text.length) {
    segments.push({
      text: text.slice(cursor),
      citationIndex: null,
      isActive: false
    })
  }

  return segments
}

export function computeRoundFilterOptions(
  candidates: readonly ReviewCandidate[],
  rounds?: readonly RoundSummary[]
): RoundFilterOption[] {
  const byRoundId = new Map<string, RoundFilterOption>()

  if (rounds && rounds.length > 0) {
    for (const r of rounds) {
      const shortDate = r.updatedAt ? r.updatedAt.slice(5, 10) : ''
      const prefix = shortDate ? `轮次 ${shortDate}` : '轮次'
      byRoundId.set(r.roundId, {
        roundId: r.roundId,
        label: `${prefix} · ${platformShortLabel(r.platform)} ${r.jobTitle}`,
        count: r.candidateCount
      })
    }
  }

  const candCounts = new Map<string, { count: number; platform: PlatformId; jobTitle: string }>()
  for (const c of candidates) {
    const rid = c.roundId?.trim()
    if (!rid) continue
    const prev = candCounts.get(rid)
    if (prev) {
      prev.count += 1
    } else {
      candCounts.set(rid, {
        count: 1,
        platform: c.platform ?? 'liepin',
        jobTitle: c.jobTitle?.trim() || rid
      })
    }
  }

  for (const [rid, info] of candCounts.entries()) {
    if (!byRoundId.has(rid)) {
      byRoundId.set(rid, {
        roundId: rid,
        label: `轮次 · ${platformShortLabel(info.platform)} ${info.jobTitle}`,
        count: info.count
      })
    }
  }

  return [...byRoundId.values()]
}

export function toBatchEntryKey(batchId: string | null | undefined, uid: string): string {
  const cleanBatch = batchId?.trim() || '__default__'
  return `${cleanBatch}::${uid}`
}

export function formatBatchRelativeTime(
  iso: string | null | undefined,
  nowMs = Date.now()
): string {
  if (!iso) return ''
  const target = new Date(iso)
  if (Number.isNaN(target.getTime())) return ''
  const now = new Date(nowMs)

  const hh = String(target.getHours()).padStart(2, '0')
  const mi = String(target.getMinutes()).padStart(2, '0')
  const timePart = `${hh}:${mi}`

  const targetDay = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime()
  const todayDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const dayDiff = Math.round((todayDay - targetDay) / (24 * 60 * 60 * 1000))

  if (dayDiff === 0) return `今天 ${timePart}`
  if (dayDiff === 1) return `昨天 ${timePart}`

  const mm = String(target.getMonth() + 1).padStart(2, '0')
  const dd = String(target.getDate()).padStart(2, '0')
  return `${mm}-${dd} ${timePart}`
}

export function formatCandidateCaptureTime(
  iso: string | null | undefined,
  nowMs = Date.now()
): string {
  if (!iso) return ''
  const target = new Date(iso)
  if (Number.isNaN(target.getTime())) return ''
  const now = new Date(nowMs)

  const hh = String(target.getHours()).padStart(2, '0')
  const mi = String(target.getMinutes()).padStart(2, '0')
  const timePart = `${hh}:${mi}`

  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate()
  if (sameDay) return timePart

  const mm = String(target.getMonth() + 1).padStart(2, '0')
  const dd = String(target.getDate()).padStart(2, '0')
  return `${mm}-${dd} ${timePart}`
}

export function isRunningBatch(batch: CaptureBatchView | null | undefined): boolean {
  return batch?.status === 'running'
}

export function formatBatchOptionLabel(
  batch: CaptureBatchView,
  nowMs = Date.now()
): string {
  if (batch.status === 'running') {
    const activity = batch.activityLabel?.trim() || '正在抓取简历'
    const job = batch.jobTitle?.trim() || '在线简历抓取'
    const countLabel = batch.candidateCount > 0 ? `${batch.candidateCount}人` : '抓取中'
    return `#${batch.batchNumber} · 进行中 · ${activity} · ${platformShortLabel(batch.platform)} · ${job} (${countLabel})`
  }
  const timeLabel = formatBatchRelativeTime(batch.updatedAt || batch.createdAt, nowMs)
  const parts = [`#${batch.batchNumber}`]
  if (batch.isLatest) parts.push('最新')
  if (timeLabel) parts.push(timeLabel)
  parts.push(platformShortLabel(batch.platform))
  parts.push(batch.jobTitle?.trim() || '在线简历抓取')
  return `${parts.join(' · ')} (${batch.candidateCount}人)`
}

export function dedupeCandidatesByUid(
  candidates: readonly ReviewCandidate[]
): ReviewCandidate[] {
  const seen = new Set<string>()
  const unique: ReviewCandidate[] = []
  for (const c of candidates) {
    if (seen.has(c.uid)) continue
    seen.add(c.uid)
    unique.push(c)
  }
  return unique
}

export function countUniqueCandidatesInBatches(batches: readonly CaptureBatchView[]): number {
  const seen = new Set<string>()
  for (const batch of batches) {
    for (const c of batch.candidates) {
      const platform = c.platform ?? batch.platform
      seen.add(`${platform}:${c.uid}`)
    }
  }
  return seen.size
}

export function computeDefaultExpandedBatchIds(
  batches: readonly CaptureBatchView[],
  defaultCount = 2
): Set<string> {
  const expanded = new Set(batches.slice(0, Math.max(0, defaultCount)).map((b) => b.batchId))
  for (const batch of batches) {
    if (batch.status === 'running') {
      expanded.add(batch.batchId)
    }
  }
  return expanded
}

export function filterCaptureBatches(
  batches: readonly CaptureBatchView[],
  filters: ReviewFilterState,
  fullTextMatchedUids?: ReadonlySet<string> | null
): CaptureBatchView[] {
  const result: CaptureBatchView[] = []
  const jobFilter = filters.jobTitle?.trim() || 'all'
  const hasNarrowingCandidateFilter =
    Boolean(filters.searchQuery.trim()) ||
    Boolean(filters.accountId && filters.accountId !== 'all') ||
    Boolean(filters.sourcingChannel && filters.sourcingChannel !== 'all') ||
    filters.decision !== 'all' ||
    Boolean(filters.humanFilter && filters.humanFilter !== 'all') ||
    Boolean(filters.zhiyuStatusFilter && filters.zhiyuStatusFilter !== 'all') ||
    filters.onlyWithAttachment ||
    Boolean(filters.onlyWithOriginalResume)

  for (const batch of batches) {
    if (batch.status === 'running') {
      if (filters.platform !== 'all' && batch.platform !== filters.platform) {
        continue
      }
      if (jobFilter !== 'all' && batch.jobTitle?.trim() && batch.jobTitle.trim() !== jobFilter) {
        continue
      }
    }

    const filteredCandidates = filterReviewCandidates(
      batch.candidates,
      batch.platform,
      filters,
      fullTextMatchedUids
    )
    if (filteredCandidates.length === 0) {
      // Keep active `'running'` batch visible even while it has 0 candidates (unless narrowed out by candidate filters)
      if (batch.status === 'running' && batch.candidates.length === 0 && !hasNarrowingCandidateFilter) {
        result.push({
          ...batch,
          candidateCount: 0,
          candidates: []
        })
      }
      continue
    }
    result.push({
      ...batch,
      candidateCount: filteredCandidates.length,
      candidates: filteredCandidates
    })
  }
  return result
}

/**
 * Deterministic client-side fallback when the host API or mock client does not supply `/api/recruiting/batches`.
 * Groups candidates by `(platform, roundId || '__unassigned__')` split by >15-minute timestamp gaps,
 * assigns 1-based chronological `batchNumber` (oldest=1, newest=N), `isLatest`, and occurrence counts.
 */
export function buildFallbackCaptureBatches(
  candidates: readonly ReviewCandidate[],
  fallbackPlatform: PlatformId = 'liepin',
  windowMs = 15 * 60 * 1000
): CaptureBatchView[] {
  if (candidates.length === 0) return []

  const parseMs = (iso: string | null | undefined): number => {
    if (!iso) return 0
    const ms = Date.parse(iso)
    return Number.isFinite(ms) ? ms : 0
  }

  const groups = new Map<
    string,
    { platform: PlatformId; roundKey: string; items: ReviewCandidate[] }
  >()
  for (const cand of candidates) {
    const platform = cand.platform ?? fallbackPlatform
    const roundKey = cand.roundId?.trim() || '__unassigned__'
    const key = `${platform}::${roundKey}`
    const existing = groups.get(key)
    if (existing) {
      existing.items.push(cand)
    } else {
      groups.set(key, { platform, roundKey, items: [cand] })
    }
  }

  interface RawFallbackBatch {
    batchId: string
    platform: PlatformId
    roundId: string | null
    jobTitle: string | null
    createdAt: string
    updatedAt: string
    items: ReviewCandidate[]
  }

  const rawBatches: RawFallbackBatch[] = []
  for (const group of groups.values()) {
    const sorted = [...group.items].sort((a, b) => {
      const aTs = parseMs(a.capturedAt ?? a.originalResumeArchivedAt)
      const bTs = parseMs(b.capturedAt ?? b.originalResumeArchivedAt)
      if (aTs !== bTs) return aTs - bTs
      return a.uid.localeCompare(b.uid)
    })

    const buckets: ReviewCandidate[][] = []
    let current: ReviewCandidate[] = []
    let prevMs: number | null = null
    for (const item of sorted) {
      const ts = parseMs(item.capturedAt ?? item.originalResumeArchivedAt)
      if (current.length > 0 && prevMs !== null && ts > 0 && prevMs > 0 && ts - prevMs > windowMs) {
        buckets.push(current)
        current = [item]
      } else {
        current.push(item)
      }
      prevMs = ts
    }
    if (current.length > 0) buckets.push(current)

    buckets.forEach((bucket, bucketIdx) => {
      const firstIso =
        bucket[0]?.capturedAt ?? bucket[0]?.originalResumeArchivedAt ?? ''
      const lastIso =
        bucket[bucket.length - 1]?.capturedAt ??
        bucket[bucket.length - 1]?.originalResumeArchivedAt ??
        firstIso
      const roundId = group.roundKey === '__unassigned__' ? null : group.roundKey
      const jobTitle = bucket.find((c) => c.jobTitle?.trim())?.jobTitle?.trim() ?? null
      const safeRound = roundId ?? 'unassigned'
      const startMs = parseMs(firstIso)
      rawBatches.push({
        batchId: `fallback_${group.platform}_${safeRound}_${startMs}_${bucketIdx}`,
        platform: group.platform,
        roundId,
        jobTitle,
        createdAt: firstIso,
        updatedAt: lastIso,
        items: bucket
      })
    })
  }

  // Chronological oldest-first so batchNumber = 1..N
  rawBatches.sort((a, b) => {
    const uDiff = parseMs(a.updatedAt) - parseMs(b.updatedAt)
    if (uDiff !== 0) return uDiff
    const cDiff = parseMs(a.createdAt) - parseMs(b.createdAt)
    if (cDiff !== 0) return cDiff
    return a.batchId.localeCompare(b.batchId)
  })

  const totalOcc = new Map<string, number>()
  for (const batch of rawBatches) {
    const seen = new Set<string>()
    for (const c of batch.items) {
      const k = `${c.platform ?? batch.platform}:${c.uid}`
      if (!seen.has(k)) {
        seen.add(k)
        totalOcc.set(k, (totalOcc.get(k) ?? 0) + 1)
      }
    }
  }

  const runningOcc = new Map<string, number>()
  const views: CaptureBatchView[] = rawBatches.map((batch, idx) => {
    const batchNumber = idx + 1
    const hydrated = batch.items.map((c) => {
      const k = `${c.platform ?? batch.platform}:${c.uid}`
      const occIdx = (runningOcc.get(k) ?? 0) + 1
      runningOcc.set(k, occIdx)
      return {
        ...c,
        platform: c.platform ?? batch.platform,
        batchId: c.batchId ?? batch.batchId,
        batchNumber: c.batchNumber ?? batchNumber,
        capturedAt: c.capturedAt ?? c.originalResumeArchivedAt ?? (batch.updatedAt || null),
        occurrenceCount: c.occurrenceCount ?? totalOcc.get(k) ?? 1,
        occurrenceIndex: c.occurrenceIndex ?? occIdx
      }
    })
    return {
      batchId: batch.batchId,
      batchNumber,
      platform: batch.platform,
      jobTitle: batch.jobTitle,
      roundId: batch.roundId,
      source: 'legacy_inferred',
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      candidateCount: hydrated.length,
      isLatest: false,
      candidates: hydrated
    }
  })

  views.reverse()
  if (views.length > 0) {
    views[0]!.isLatest = true
  }
  return views
}

/**
 * Alias-aware matcher between a workbench `ReviewCandidate` (which may carry a Liepin `lp_*`
 * `candidateRef` in historical rounds) and a `TalentPoolCandidateDetail` (which is stored under
 * canonical `user:<encodeUsercId>` while retaining `candidateRef` / `candidateId` / `resumeId`).
 */
export function matchesTalentDetail(
  candidate: Pick<ReviewCandidate, 'uid' | 'platform'> | null | undefined,
  detail: TalentPoolCandidateDetail | null | undefined
): boolean {
  if (!candidate || !detail) return false
  const rawUid = candidate.uid?.trim()
  if (!rawUid) return false
  if (candidate.platform && detail.profile.platform && candidate.platform !== detail.profile.platform) {
    return false
  }
  const bareUid = rawUid.replace(/^(?:liepin|boss|zhilian|51job):/, '')
  const p = detail.profile
  const r = detail.originalResume
  const aliases = [
    p.uid,
    p.candidateRef,
    p.candidateId,
    p.resumeId,
    p.encodeUsercId ? `user:${p.encodeUsercId}` : null,
    r?.uid,
    r?.candidateRef,
    r?.candidateId,
    r?.resumeId
  ]
  for (const alias of aliases) {
    if (!alias) continue
    const trimmed = alias.trim()
    if (!trimmed) continue
    if (trimmed === rawUid || trimmed === bareUid) return true
  }
  return false
}

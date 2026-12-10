import type {
  AvailableJobOption,
  CalibrationFeedbackItem,
  HumanCalibrationVerdict,
  JobCalibrationStatus,
  JobPromptPlatform,
  JobPromptRecord,
  PlatformId,
  PlatformKeywordsMap,
  ReviewCandidate
} from '../../shared/types.js'

export interface DiffLine {
  type: 'same' | 'add' | 'remove'
  text: string
  oldLineNo: number | null
  newLineNo: number | null
}

export interface DiffStats {
  added: number
  removed: number
  unchanged: number
}

export interface CalibrationMetrics {
  total: number
  calibratedCount: number
  alignedCount: number
  falsePositiveCount: number
  falseNegativeCount: number
  mismatchCount: number
  agreementRate: number | null
}

export const QUICK_CALIBRATION_REASONS: readonly string[] = [
  '缺核心硬件/仪器背景',
  '偏纯软件/纯应用层',
  '经验年限或项目深度不足',
  '学历/基础条件不达标',
  '背景可迁移·AI误杀',
  '核心交付匹配度高'
]

export const CALIBRATION_PLATFORMS: readonly {
  id: PlatformId
  label: string
  badge: string
  fullLabel: string
}[] = [
  { id: 'liepin', label: '猎聘', badge: '猎', fullLabel: '猎聘' },
  { id: 'boss', label: 'BOSS', badge: 'BOSS', fullLabel: 'BOSS直聘' },
  { id: 'zhilian', label: '智联', badge: '智', fullLabel: '智联招聘' },
  { id: '51job', label: '51job', badge: '51', fullLabel: '前程无忧' }
]

export type PlatformFilterValue = 'all' | PlatformId | 'manual'

export type UnifiedJobPlatformState = 'active' | 'offline' | 'linked'

export interface UnifiedJobEntry {
  normTitle: string
  jobTitle: string
  masterRecord: JobPromptRecord | null
  legacyRecord: JobPromptRecord | null
  /** Deduplicated platforms in fixed order: liepin -> boss -> zhilian -> 51job */
  platforms: PlatformId[]
  /** Platforms where this job is currently synced as active */
  syncedActivePlatforms: PlatformId[]
  /** Per-platform provenance state for synced/archived/linked badges */
  platformStatus: Partial<Record<PlatformId, UnifiedJobPlatformState>>
  /** True when the job was only created locally without any platform association */
  isManualOnly: boolean
  hasPrompt: boolean
  calibrationStatus: JobCalibrationStatus
  version: number
  updatedAt: string | null
}

export interface PlatformFilterCounts {
  all: number
  liepin: number
  boss: number
  zhilian: number
  '51job': number
  manual: number
}

const SINGLE_PLATFORM_SET = new Set<string>(['liepin', 'boss', 'zhilian', '51job'])

export function isSinglePlatformId(platform: JobPromptPlatform | string | null | undefined): platform is PlatformId {
  return typeof platform === 'string' && SINGLE_PLATFORM_SET.has(platform)
}

export function normalizeCalibrationTitleKey(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

function mergePlatformState(
  prev: UnifiedJobPlatformState | undefined,
  next: UnifiedJobPlatformState
): UnifiedJobPlatformState {
  if (prev === 'active' || next === 'active') return 'active'
  if (prev === 'offline' || next === 'offline') return 'offline'
  return 'linked'
}

/**
 * Deduplicates and aggregates job prompts & availableJobs into unified job entries
 * (1 master prompt per normalized jobTitle), preserving deduplicated platforms in fixed
 * liepin/boss/zhilian/51job order and identifying purely manual local jobs.
 */
export function aggregateUnifiedJobs(
  items: readonly JobPromptRecord[],
  availableJobs: readonly AvailableJobOption[]
): UnifiedJobEntry[] {
  const map = new Map<string, UnifiedJobEntry>()
  const platformSets = new Map<string, Set<PlatformId>>()

  const ensure = (jobTitle: string): UnifiedJobEntry | null => {
    const clean = jobTitle.trim()
    if (!clean) return null
    const norm = normalizeCalibrationTitleKey(clean)
    let entry = map.get(norm)
    if (!entry) {
      entry = {
        normTitle: norm,
        jobTitle: clean,
        masterRecord: null,
        legacyRecord: null,
        platforms: [],
        syncedActivePlatforms: [],
        platformStatus: {},
        isManualOnly: true,
        hasPrompt: false,
        calibrationStatus: 'draft',
        version: 0,
        updatedAt: null
      }
      map.set(norm, entry)
      platformSets.set(norm, new Set<PlatformId>())
    }
    return entry
  }

  for (const item of items) {
    const entry = ensure(item.jobTitle)
    if (!entry) continue
    if (item.platform === 'all') {
      if (
        !entry.masterRecord ||
        Date.parse(item.updatedAt) >= Date.parse(entry.masterRecord.updatedAt)
      ) {
        entry.masterRecord = item
      }
    } else if (isSinglePlatformId(item.platform)) {
      if (
        !entry.legacyRecord ||
        Date.parse(item.updatedAt) > Date.parse(entry.legacyRecord.updatedAt)
      ) {
        entry.legacyRecord = item
      }
      platformSets.get(entry.normTitle)!.add(item.platform)
      const state: UnifiedJobPlatformState =
        item.jobStatus === 'active'
          ? 'active'
          : item.jobStatus === 'offline'
            ? 'offline'
            : 'linked'
      entry.platformStatus[item.platform] = mergePlatformState(
        entry.platformStatus[item.platform],
        state
      )
    }
  }

  for (const opt of availableJobs) {
    const entry = ensure(opt.jobTitle)
    if (!entry) continue
    if (isSinglePlatformId(opt.platform)) {
      platformSets.get(entry.normTitle)!.add(opt.platform)
      const state: UnifiedJobPlatformState =
        opt.jobStatus === 'active' ||
        opt.source === 'live_liepin' ||
        opt.source === 'live_platform'
          ? 'active'
          : opt.jobStatus === 'offline'
            ? 'offline'
            : 'linked'
      entry.platformStatus[opt.platform] = mergePlatformState(
        entry.platformStatus[opt.platform],
        state
      )
    }
  }

  for (const entry of map.values()) {
    const pSet = platformSets.get(entry.normTitle)!
    entry.platforms = CALIBRATION_PLATFORMS.map((p) => p.id).filter((id) => pSet.has(id))
    entry.syncedActivePlatforms = entry.platforms.filter(
      (id) => entry.platformStatus[id] === 'active'
    )
    entry.isManualOnly = entry.platforms.length === 0

    const primary = entry.masterRecord ?? entry.legacyRecord
    entry.hasPrompt = Boolean(primary && primary.prompt.trim().length > 0)
    entry.calibrationStatus =
      primary?.calibrationStatus ?? (entry.hasPrompt ? 'calibrating' : 'draft')
    entry.version = primary?.version ?? (entry.hasPrompt ? 1 : 0)
    entry.updatedAt = primary?.updatedAt ?? null
  }

  const rank = (s: JobCalibrationStatus) => (s === 'calibrating' ? 0 : s === 'calibrated' ? 1 : 2)
  return [...map.values()].sort((a, b) => {
    if (a.hasPrompt !== b.hasPrompt) return a.hasPrompt ? -1 : 1
    const rDiff = rank(a.calibrationStatus) - rank(b.calibrationStatus)
    if (rDiff !== 0) return rDiff
    return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
  })
}

export function computePlatformFilterCounts(
  jobs: readonly UnifiedJobEntry[]
): PlatformFilterCounts {
  const counts: PlatformFilterCounts = {
    all: jobs.length,
    liepin: 0,
    boss: 0,
    zhilian: 0,
    '51job': 0,
    manual: 0
  }
  for (const job of jobs) {
    if (job.isManualOnly) {
      counts.manual += 1
      continue
    }
    for (const p of job.platforms) {
      counts[p] += 1
    }
  }
  return counts
}

export function filterUnifiedJobsByPlatform(
  jobs: readonly UnifiedJobEntry[],
  filter: PlatformFilterValue
): UnifiedJobEntry[] {
  if (filter === 'all') return [...jobs]
  if (filter === 'manual') return jobs.filter((j) => j.isManualOnly)
  return jobs.filter((j) => j.platforms.includes(filter))
}

/**
 * Computes the selected job normTitle after switching platform filter.
 * Preserves current selection whenever there are unsaved edits or manual creation in progress.
 */
export function resolveSelectionAfterFilterChange(params: {
  filteredJobs: readonly UnifiedJobEntry[]
  currentSelectedNormTitle: string | null
  hasUnsavedEdits: boolean
  addingManual: boolean
}): string | null {
  const { filteredJobs, currentSelectedNormTitle, hasUnsavedEdits, addingManual } = params
  if (hasUnsavedEdits || addingManual) {
    return currentSelectedNormTitle
  }
  if (
    currentSelectedNormTitle &&
    filteredJobs.some((j) => j.normTitle === currentSelectedNormTitle)
  ) {
    return currentSelectedNormTitle
  }
  return filteredJobs[0]?.normTitle ?? currentSelectedNormTitle
}

export function resolveSyncTargetForFilter(filter: PlatformFilterValue): PlatformId | 'all' {
  if (filter === 'all' || filter === 'manual') return 'all'
  return filter
}

export function calibrationStatusLabel(status?: JobCalibrationStatus): string {
  switch (status) {
    case 'calibrated':
      return '已定稿·交由Bot'
    case 'calibrating':
      return '校准中'
    default:
      return '待校准'
  }
}

export function humanVerdictLabel(verdict?: HumanCalibrationVerdict | null): string {
  switch (verdict) {
    case 'aligned':
      return '认同AI'
    case 'false_positive':
      return '不合适'
    case 'false_negative':
      return '捞回'
    default:
      return '未校准'
  }
}

/**
 * Pure Myers/LCS line-based diff (zero external deps).
 */
export function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const beforeLines = beforeText === '' ? [] : beforeText.replace(/\r\n/g, '\n').split('\n')
  const afterLines = afterText === '' ? [] : afterText.replace(/\r\n/g, '\n').split('\n')

  const n = beforeLines.length
  const m = afterLines.length

  if (n === 0 && m === 0) return []
  if (n === 0) {
    return afterLines.map((text, idx) => ({
      type: 'add',
      text,
      oldLineNo: null,
      newLineNo: idx + 1
    }))
  }
  if (m === 0) {
    return beforeLines.map((text, idx) => ({
      type: 'remove',
      text,
      oldLineNo: idx + 1,
      newLineNo: null
    }))
  }

  // Guard extreme line counts gracefully (fallback to simple replace diff beyond 600x600)
  if (n * m > 360_000) {
    return [
      ...beforeLines.map((text, idx) => ({
        type: 'remove' as const,
        text,
        oldLineNo: idx + 1,
        newLineNo: null
      })),
      ...afterLines.map((text, idx) => ({
        type: 'add' as const,
        text,
        oldLineNo: null,
        newLineNo: idx + 1
      }))
    ]
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    const aLine = beforeLines[i]!
    for (let j = m - 1; j >= 0; j -= 1) {
      if (aLine === afterLines[j]) {
        row[j] = nextRow[j + 1]! + 1
      } else {
        const down = nextRow[j]!
        const right = row[j + 1]!
        row[j] = down >= right ? down : right
      }
    }
  }

  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      out.push({
        type: 'same',
        text: beforeLines[i]!,
        oldLineNo: i + 1,
        newLineNo: j + 1
      })
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({
        type: 'remove',
        text: beforeLines[i]!,
        oldLineNo: i + 1,
        newLineNo: null
      })
      i += 1
    } else {
      out.push({
        type: 'add',
        text: afterLines[j]!,
        oldLineNo: null,
        newLineNo: j + 1
      })
      j += 1
    }
  }
  while (i < n) {
    out.push({ type: 'remove', text: beforeLines[i]!, oldLineNo: i + 1, newLineNo: null })
    i += 1
  }
  while (j < m) {
    out.push({ type: 'add', text: afterLines[j]!, oldLineNo: null, newLineNo: j + 1 })
    j += 1
  }
  return out
}

export function summarizeDiffStats(lines: readonly DiffLine[]): DiffStats {
  let added = 0
  let removed = 0
  let unchanged = 0
  for (const line of lines) {
    if (line.type === 'add') added += 1
    else if (line.type === 'remove') removed += 1
    else unchanged += 1
  }
  return { added, removed, unchanged }
}

/**
 * Computes live AI-vs-HR calibration KPIs over unique candidates.
 */
export function computeCalibrationMetrics(
  candidates: readonly ReviewCandidate[]
): CalibrationMetrics {
  const unique = new Map<string, ReviewCandidate>()
  for (const cand of candidates) {
    if (!unique.has(cand.uid)) {
      unique.set(cand.uid, cand)
    }
  }

  let alignedCount = 0
  let falsePositiveCount = 0
  let falseNegativeCount = 0

  for (const c of unique.values()) {
    if (c.humanVerdict === 'aligned') alignedCount += 1
    else if (c.humanVerdict === 'false_positive') falsePositiveCount += 1
    else if (c.humanVerdict === 'false_negative') falseNegativeCount += 1
  }

  const calibratedCount = alignedCount + falsePositiveCount + falseNegativeCount
  const mismatchCount = falsePositiveCount + falseNegativeCount
  const agreementRate =
    calibratedCount > 0 ? Math.round((alignedCount / calibratedCount) * 100) : null

  return {
    total: unique.size,
    calibratedCount,
    alignedCount,
    falsePositiveCount,
    falseNegativeCount,
    mismatchCount,
    agreementRate
  }
}

/**
 * Extracts up to 20 deduplicated, PII-safe candidate calibration feedback items (mismatches first).
 */
export function collectCalibrationFeedbackItems(
  candidates: readonly ReviewCandidate[],
  jobTitle?: string | null
): CalibrationFeedbackItem[] {
  const normJob = jobTitle?.trim().replace(/\s+/g, ' ').toLowerCase() ?? ''
  const deduped = new Map<string, ReviewCandidate>()
  for (const c of candidates) {
    if (!c.humanVerdict || c.humanVerdict === 'unreviewed') continue
    if (normJob) {
      const cJob = (c.jobTitle ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
      if (cJob && cJob !== normJob) continue
    }
    if (!deduped.has(c.uid)) deduped.set(c.uid, c)
  }

  const priority = (v: ReviewCandidate['humanVerdict']) =>
    v === 'false_positive' ? 0 : v === 'false_negative' ? 1 : 2

  return [...deduped.values()]
    .sort((a, b) => priority(a.humanVerdict) - priority(b.humanVerdict))
    .slice(0, 20)
    .map((c) => ({
      uid: c.uid,
      name: c.name,
      currentTitle: c.currentTitle,
      company: c.company,
      experienceYears: c.experienceYears,
      aiDecision: c.aiDecision ?? c.decision,
      humanVerdict: c.humanVerdict as Exclude<HumanCalibrationVerdict, 'unreviewed'>,
      calibrationNote: (c.calibrationNote ?? c.draftReason ?? '').trim(),
      summarySnippet: c.summary ? c.summary.slice(0, 240) : undefined
    }))
}

export function parseKeywordsInput(raw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(/[,，、\n;；]+/)) {
    const clean = part.trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean.slice(0, 60))
    if (out.length >= 30) break
  }
  return out
}

export function mergePlatformKeywords(
  base?: PlatformKeywordsMap,
  suggested?: PlatformKeywordsMap
): PlatformKeywordsMap {
  const out: PlatformKeywordsMap = {}
  for (const { id } of CALIBRATION_PLATFORMS) {
    const merged = parseKeywordsInput(
      [...(base?.[id] ?? []), ...(suggested?.[id] ?? [])].join(',')
    )
    if (merged.length > 0) out[id] = merged
  }
  return out
}

/**
 * Generates a ready-to-send command handing off a calibrated job profile to `@zp`.
 */
export function buildBotHandoffCommand(params: {
  jobTitle: string
  record?: JobPromptRecord | null
  metrics?: CalibrationMetrics | null
}): string {
  const title = params.jobTitle.trim() || '当前岗位'
  const versionTag = params.record?.version ? `v${params.record.version}` : '最新版'
  const ratePart =
    params.metrics && params.metrics.agreementRate !== null
      ? `（本轮校准 ${params.metrics.calibratedCount} 人，AI-HR 一致率 ${params.metrics.agreementRate}%）`
      : ''
  return `@zp 岗位「${title}」的通用主 JD 画像已完成校准定稿（${versionTag}）${ratePart}。请先调用 recruit_job_prompt_get 读取该岗位最新定稿主画像与各平台补充检索关键词，随后协调四平台寻聘专员按定稿口径开展常态寻聘，优先筛选高匹配候选人并把汇总与推荐理由发给我。`
}

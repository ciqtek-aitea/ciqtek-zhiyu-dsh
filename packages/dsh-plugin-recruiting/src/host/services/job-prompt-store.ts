import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'
import { jobPromptFileSchema, upsertJobPromptInputSchema } from '../../shared/schemas.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  JobAutoPushConfig,
  JobAutoPushReviewerSnapshot,
  JobCalibrationStatus,
  JobPromptLifecycleStatus,
  JobPromptPlatform,
  JobPromptRecord,
  JobPromptResolveResult,
  JobPromptRevision,
  LiveJobRecruitmentType,
  PlatformId,
  PlatformKeywordsMap
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export interface JobPromptStoreOptions {
  configStore: ConfigStore
}

export interface UpsertJobAutoPushConfigInput {
  enabled: boolean
  recommendedJobTitle?: string | null
  recommendedJobKey?: string | null
  reviewerIds: string[]
  reviewerProfiles?: JobAutoPushReviewerSnapshot[]
}

export interface UpsertJobPromptParams {
  jobKey?: string | null
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle: string
  prompt: string
  platformKeywords?: PlatformKeywordsMap
  calibrationStatus?: JobCalibrationStatus
  revisionSummary?: string
  feedbackCount?: number
  handedOverAt?: string | null
  autoPushConfig?: UpsertJobAutoPushConfigInput | null
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
}

const MAX_REVISIONS_PER_JOB = 15

export function normalizePlatformKeywords(
  raw?: PlatformKeywordsMap | null
): PlatformKeywordsMap | undefined {
  if (!raw) return undefined
  const platforms: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
  const out: PlatformKeywordsMap = {}
  let hasAny = false
  for (const p of platforms) {
    const list = raw[p]
    if (!Array.isArray(list)) continue
    const deduped: string[] = []
    const seen = new Set<string>()
    for (const item of list) {
      const clean = String(item ?? '').trim()
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      deduped.push(clean.slice(0, 60))
      if (deduped.length >= 30) break
    }
    if (deduped.length > 0) {
      out[p] = deduped
      hasAny = true
    }
  }
  return hasAny ? out : undefined
}

function platformDisplayLabelCn(platform: PlatformId): string {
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

export function assembleJobPromptForPlatform(
  record: JobPromptRecord,
  targetPlatform?: JobPromptPlatform
): JobPromptRecord {
  const master = record.prompt
  if (!targetPlatform || targetPlatform === 'all') {
    return {
      ...record,
      masterPrompt: master,
      assembledPrompt: master
    }
  }
  const kws = record.platformKeywords?.[targetPlatform]
  if (!kws || kws.length === 0) {
    return {
      ...record,
      masterPrompt: master,
      assembledPrompt: master
    }
  }
  const assembled = `${master.trimEnd()}\n\n【${platformDisplayLabelCn(targetPlatform)}平台补充检索关键词】\n${kws.join('、')}`
  return {
    ...record,
    prompt: assembled,
    masterPrompt: master,
    assembledPrompt: assembled
  }
}

export interface ResolveJobPromptQuery {
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle?: string | null
  accountId?: string | null
}

export interface LiveJobDiscoveryItem {
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle: string
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
  recruitmentType?: LiveJobRecruitmentType
  jobTypeCode?: string | null
  roleKey?: string | null
}

export interface ReconcileLiveJobsOptions {
  accountId?: string | null
  accountLabel?: string | null
  accountName?: string | null
}

export function normalizeJobAccountScope(accountId?: string | null): string {
  const trimmed = typeof accountId === 'string' ? accountId.trim() : ''
  return trimmed.length > 0 ? trimmed : DEFAULT_ACCOUNT_SLOT_ID
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function pickNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim()
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val)
    }
  }
  return null
}

export interface ExtractedLiveJobMetadata {
  recruitmentType: LiveJobRecruitmentType
  jobTypeCode: string | null
  roleKey: string | null
}

function parseExplicitRecruitmentTypeValue(raw: unknown): LiveJobRecruitmentType | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return null
  if (
    normalized === 'social' ||
    normalized === '社招' ||
    normalized === '社会招聘'
  ) {
    return 'social'
  }
  if (
    normalized === 'campus' ||
    normalized === 'school' ||
    normalized === 'graduate' ||
    normalized === '校招' ||
    normalized === '校园招聘' ||
    normalized === '校园' ||
    normalized === '应届' ||
    normalized === '应届生'
  ) {
    return 'campus'
  }
  if (
    normalized === 'internship' ||
    normalized === 'intern' ||
    normalized === '实习' ||
    normalized === '实习生'
  ) {
    return 'internship'
  }
  if (normalized === 'any' || normalized === 'all' || normalized === '不限') {
    return 'any'
  }
  return null
}

function classifyRecruitmentTextHint(text: string): LiveJobRecruitmentType | null {
  const clean = text.trim()
  if (!clean) return null
  if (/实习生?|intern(?:ship)?\b/i.test(clean)) return 'internship'
  if (/校招|校园招聘|应届(?:生|毕业生)?|202\d届|\bcampus\b|\bgraduate\b/i.test(clean)) {
    return 'campus'
  }
  if (/社招|社会招聘|\bsocial\b/i.test(clean)) return 'social'
  return null
}

/**
 * Dynamically derives normalized `recruitmentType`, `jobTypeCode`, and optional `roleKey`
 * directly from a live platform job object across all 4 platforms (Zhilian / Liepin / BOSS / 51job),
 * with zero reliance on stale static job registration files.
 */
export function extractLiveJobMetadata(
  platform: JobPromptPlatform | string | null | undefined,
  rawObj: Record<string, unknown>,
  titleHint?: string | null
): ExtractedLiveJobMetadata {
  const sources: Record<string, unknown>[] = [rawObj]
  for (const nestedKey of ['job', 'position', 'jobInfo', 'raw'] as const) {
    const nested = asRecord(rawObj[nestedKey])
    if (nested) sources.push(nested)
  }

  const pickAcrossSources = (keys: readonly string[]): string | null => {
    for (const src of sources) {
      const hit = pickNonEmptyString(src, keys)
      if (hit !== null) return hit
    }
    return null
  }

  const normalizedPlatform = typeof platform === 'string' ? platform.trim().toLowerCase() : ''

  const jobTypeCodeKeys: readonly string[] =
    normalizedPlatform === 'liepin'
      ? ['jobTypeCode', 'ejobType', 'jobType', 'jobKind', 'positionType']
      : normalizedPlatform === 'boss'
        ? ['jobTypeCode', 'jobTypeId', 'jobType', 'positionType']
        : normalizedPlatform === 'zhilian'
          ? ['jobTypeCode', 'jobNatureCode', 'jobNature', 'positionType', 'jobType']
          : normalizedPlatform === '51job'
            ? ['jobTypeCode', 'jobType', 'workTermCode', 'jobNature']
            : ['jobTypeCode', 'ejobType', 'jobTypeId', 'jobType', 'jobNature']

  const jobTypeCode = pickAcrossSources(jobTypeCodeKeys)
  const roleKey = pickAcrossSources(['roleKey']) ?? null

  const title =
    (typeof titleHint === 'string' && titleHint.trim() ? titleHint.trim() : null) ??
    pickAcrossSources(['jobTitle', 'jobName', 'title', 'positionName', 'name', 'cjobname']) ??
    ''

  // 1. Explicit structured recruitmentType / recruitType field from live platform payload
  let recruitmentType: LiveJobRecruitmentType | null = null
  for (const src of sources) {
    for (const key of [
      'recruitmentType',
      'recruitType',
      'recruitmentCategory',
      'recruitChannel'
    ] as const) {
      const parsed = parseExplicitRecruitmentTypeValue(src[key])
      if (parsed) {
        recruitmentType = parsed
        break
      }
    }
    if (recruitmentType) break
  }

  // 2. Explicit boolean flags
  if (!recruitmentType) {
    for (const src of sources) {
      if (src.isInternship === true || src.isIntern === true) {
        recruitmentType = 'internship'
        break
      }
      if (src.isCampus === true || src.isSchoolJob === true || src.campus === true) {
        recruitmentType = 'campus'
        break
      }
    }
  }

  // 3. Platform-specific live nature / type labels & unambiguous platform codes
  if (!recruitmentType) {
    const labelFields = [
      'jobNatureLabel',
      'jobNatureName',
      'jobNature',
      'jobTypeName',
      'jobTypeLabel',
      'ejobTypeName',
      'ejobType',
      'recruitTypeName',
      'workNature',
      'employmentType',
      'jobType',
      'jobTypeCode',
      'jobTypeId'
    ] as const
    for (const src of sources) {
      for (const key of labelFields) {
        const rawVal = pickNonEmptyString(src, [key])
        if (!rawVal) continue
        const hinted = classifyRecruitmentTextHint(rawVal)
        if (hinted) {
          recruitmentType = hinted
          break
        }
      }
      if (recruitmentType) break
    }
  }

  // 3b. Platform-specific unambiguous numeric codes (BOSS jobTypeId/jobType: 4=internship, 5=campus; Zhilian jobNature: 4=internship)
  if (!recruitmentType && jobTypeCode) {
    if (normalizedPlatform === 'boss') {
      if (jobTypeCode === '4') recruitmentType = 'internship'
      else if (jobTypeCode === '5') recruitmentType = 'campus'
    } else if (normalizedPlatform === 'zhilian') {
      if (jobTypeCode === '4') recruitmentType = 'internship'
    }
  }

  // 4. Title hints (checked BEFORE generic '全职' / BOSS '0' so campus full-time roles like '2026届xxx' classify as campus!)
  if (!recruitmentType && title) {
    recruitmentType = classifyRecruitmentTextHint(title)
  }

  // 5. Generic full-time social fallback when live jobNature/jobType indicates regular full-time without campus/intern signals
  if (!recruitmentType) {
    const natureText =
      pickAcrossSources([
        'jobNatureLabel',
        'jobNatureName',
        'jobNature',
        'jobTypeName',
        'employmentType',
        'workNature'
      ]) ?? ''
    if (/^(?:全职|full[\s-]?time)$/i.test(natureText)) {
      recruitmentType = 'social'
    } else if (normalizedPlatform === 'boss' && jobTypeCode === '0') {
      recruitmentType = 'social'
    } else if (normalizedPlatform === 'zhilian' && jobTypeCode === '2') {
      recruitmentType = 'social'
    }
  }

  return {
    recruitmentType: recruitmentType ?? 'unknown',
    jobTypeCode,
    roleKey
  }
}

/**
 * Extracts live active job entries from arbitrary `recruit-{liepin,boss,zhilian,51job} jobs` CLI payloads.
 */
export function extractLivePlatformJobs(
  platform: JobPromptPlatform,
  payload: unknown
): LiveJobDiscoveryItem[] {
  const candidates: unknown[] = []
  if (Array.isArray(payload)) {
    candidates.push(...payload)
  } else {
    const root = asRecord(payload)
    if (root) {
      const nestedData = asRecord(root.data)
      const nestedResponse = asRecord(root.response)
      const nestedDataResponse = asRecord(nestedData?.response)
      const listSources = [
        root.items,
        root.jobs,
        root.activeJobs,
        root.onlineJobs,
        root.list,
        root.data,
        nestedData?.items,
        nestedData?.jobs,
        nestedData?.activeJobs,
        nestedData?.onlineJobs,
        nestedData?.list,
        nestedResponse?.data,
        nestedResponse?.items,
        nestedResponse?.list,
        nestedDataResponse?.data,
        nestedDataResponse?.items
      ]
      for (const src of listSources) {
        if (Array.isArray(src)) {
          candidates.push(...src)
        }
      }
    }
  }

  const out: LiveJobDiscoveryItem[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    const obj = asRecord(raw)
    if (!obj) continue
    const jobId = pickNonEmptyString(obj, [
      'jobId',
      'encryptJobId',
      'jobNumber',
      'id',
      'ejobId',
      'job_id',
      'positionId'
    ])
    const jobTitle = pickNonEmptyString(obj, [
      'jobTitle',
      'jobName',
      'title',
      'name',
      'positionName'
    ])
    if (!jobTitle) continue
    const dedupKey = jobId ? `id:${jobId}` : `title:${normalizeJobTitleForMatch(jobTitle)}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    const meta = extractLiveJobMetadata(platform, obj, jobTitle)
    out.push({
      platform,
      jobId: jobId ?? null,
      jobTitle,
      recruitmentType: meta.recruitmentType,
      jobTypeCode: meta.jobTypeCode,
      roleKey: meta.roleKey
    })
  }
  return out
}

/**
 * Extracts live Liepin active job entries from arbitrary `recruit-liepin jobs` CLI payloads.
 */
export function extractLiveLiepinJobs(payload: unknown): LiveJobDiscoveryItem[] {
  return extractLivePlatformJobs('liepin', payload)
}

interface JobPromptFileData {
  version: 1
  updatedAt: string
  items: JobPromptRecord[]
  archivedJobs: ArchivedJobSnapshot[]
}

export interface ReconcileLiveJobsResult {
  activeCount: number
  offlineCount: number
  archivedCount: number
}

export function normalizeJobTitleForMatch(title: string | null | undefined): string {
  if (!title) return ''
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function buildJobPromptKey(
  platform: JobPromptPlatform,
  jobId: string | null | undefined,
  jobTitle: string,
  accountId?: string | null
): string {
  const cleanId = (jobId ?? '').trim()
  const accScope = normalizeJobAccountScope(accountId)
  const scopedPrefix =
    platform !== 'all' && accScope !== DEFAULT_ACCOUNT_SLOT_ID
      ? `${platform}@${accScope}`
      : platform
  if (cleanId) {
    return `${scopedPrefix}:${cleanId}`
  }
  const normalized = normalizeJobTitleForMatch(jobTitle)
  const slug = normalized
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  const hash = createHash('sha256').update(normalized || jobTitle).digest('hex').slice(0, 8)
  return `${scopedPrefix}:title:${slug || 'job'}-${hash}`
}

function sanitizeExplicitJobKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\0') || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new Error(`INVALID_JOB_KEY: ${rawKey}`)
  }
  return trimmed
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, 0o700).catch(() => undefined)
  }
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  await ensureDir0700(path.dirname(filePath))
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const body = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

function platformMatches(
  recordPlatform: JobPromptPlatform,
  queryPlatform?: JobPromptPlatform
): boolean {
  if (!queryPlatform || queryPlatform === 'all') return true
  return recordPlatform === queryPlatform || recordPlatform === 'all'
}

export class JobPromptStore {
  private readonly configStore: ConfigStore
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: JobPromptStoreOptions) {
    this.configStore = options.configStore
  }

  getFilePath(): string {
    return path.join(this.configStore.getWorkbenchDir(), 'job-prompts.json')
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async readFile(): Promise<JobPromptFileData> {
    const filePath = this.getFilePath()
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = jobPromptFileSchema.safeParse(JSON.parse(raw))
      if (parsed.success) {
        return parsed.data
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Graceful fallback on corrupted file
      }
    }
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [],
      archivedJobs: []
    }
  }

  private async writeFile(data: JobPromptFileData): Promise<void> {
    const payload: JobPromptFileData = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [...data.items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      archivedJobs: [...data.archivedJobs].sort(
        (a, b) => Date.parse(b.lastSeenOnlineAt) - Date.parse(a.lastSeenOnlineAt)
      )
    }
    await atomicWriteJson0600(this.getFilePath(), payload)
  }

  async list(platform?: JobPromptPlatform, accountId?: string): Promise<JobPromptRecord[]> {
    const data = await this.readFile()
    let items = platform
      ? data.items.filter((item) => platformMatches(item.platform, platform))
      : data.items
    if (accountId && accountId.trim()) {
      const targetScope = normalizeJobAccountScope(accountId)
      items = items.filter(
        (item) =>
          item.platform === 'all' || normalizeJobAccountScope(item.accountId) === targetScope
      )
    }
    return [...items].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  }

  async listArchivedJobs(platform?: JobPromptPlatform): Promise<ArchivedJobSnapshot[]> {
    const data = await this.readFile()
    const archived = platform
      ? data.archivedJobs.filter((item) => platformMatches(item.platform, platform))
      : data.archivedJobs
    return [...archived].sort(
      (a, b) => Date.parse(b.lastSeenOnlineAt) - Date.parse(a.lastSeenOnlineAt)
    )
  }

  async upsert(params: UpsertJobPromptParams): Promise<JobPromptRecord> {
    const validated = upsertJobPromptInputSchema.parse({
      platform: params.platform ?? 'liepin',
      jobId: params.jobId ?? null,
      jobTitle: params.jobTitle,
      prompt: params.prompt,
      ...(params.platformKeywords !== undefined ? { platformKeywords: params.platformKeywords } : {}),
      ...(params.calibrationStatus !== undefined ? { calibrationStatus: params.calibrationStatus } : {}),
      ...(params.revisionSummary !== undefined ? { revisionSummary: params.revisionSummary } : {}),
      ...(params.feedbackCount !== undefined ? { feedbackCount: params.feedbackCount } : {}),
      ...(params.handedOverAt !== undefined ? { handedOverAt: params.handedOverAt } : {}),
      ...(params.autoPushConfig !== undefined ? { autoPushConfig: params.autoPushConfig } : {}),
      ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
      ...(params.accountLabel !== undefined ? { accountLabel: params.accountLabel } : {}),
      ...(params.accountName !== undefined ? { accountName: params.accountName } : {})
    })

    const effectiveAccountId =
      validated.platform === 'all' ? null : (validated.accountId ?? null)
    const effectiveAccountScope = normalizeJobAccountScope(effectiveAccountId)

    const jobKey = params.jobKey?.trim()
      ? sanitizeExplicitJobKey(params.jobKey)
      : buildJobPromptKey(validated.platform, validated.jobId, validated.jobTitle, effectiveAccountId)

    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()
      const existingItem = file.items.find((item) => item.jobKey === jobKey)
      const normTitle = normalizeJobTitleForMatch(validated.jobTitle)
      const matchingArchived = file.archivedJobs.find(
        (arch) =>
          arch.jobKey === jobKey ||
          (arch.platform === validated.platform &&
            normalizeJobAccountScope(arch.accountId) === effectiveAccountScope &&
            ((validated.jobId && arch.jobId === validated.jobId) ||
              (!validated.jobId && normalizeJobTitleForMatch(arch.jobTitle) === normTitle)))
      )

      const inheritedStatus: JobPromptLifecycleStatus =
        existingItem?.jobStatus && existingItem.jobStatus !== 'unknown'
          ? existingItem.jobStatus
          : matchingArchived?.jobStatus ?? 'unknown'
      const inheritedLastSeen =
        existingItem?.lastSeenOnlineAt ?? matchingArchived?.lastSeenOnlineAt ?? null
      const resolvedAccountId =
        validated.platform === 'all'
          ? null
          : (effectiveAccountId ?? existingItem?.accountId ?? matchingArchived?.accountId ?? null)
      const resolvedAccountLabel =
        validated.platform === 'all'
          ? null
          : (validated.accountLabel ??
            existingItem?.accountLabel ??
            matchingArchived?.accountLabel ??
            null)
      const resolvedAccountName =
        validated.platform === 'all'
          ? null
          : (validated.accountName ??
            existingItem?.accountName ??
            matchingArchived?.accountName ??
            null)

      const nextKeywords =
        params.platformKeywords !== undefined
          ? normalizePlatformKeywords(validated.platformKeywords)
          : existingItem?.platformKeywords

      const prevVersion = existingItem?.version ?? (existingItem ? 1 : 0)
      const promptChanged = !existingItem || existingItem.prompt !== validated.prompt
      const keywordsChanged =
        JSON.stringify(existingItem?.platformKeywords ?? null) !==
        JSON.stringify(nextKeywords ?? null)
      const contentChanged = promptChanged || keywordsChanged

      const nextVersion = existingItem
        ? contentChanged
          ? prevVersion + 1
          : Math.max(1, prevVersion)
        : 1

      const prevRevisions: JobPromptRevision[] = existingItem?.revisions
        ? [...existingItem.revisions]
        : existingItem && existingItem.prompt.trim().length > 0
          ? [
              {
                version: Math.max(1, prevVersion),
                prompt: existingItem.prompt,
                ...(existingItem.platformKeywords
                  ? { platformKeywords: existingItem.platformKeywords }
                  : {}),
                summary: '历史初始版本',
                feedbackCount: 0,
                createdAt: existingItem.updatedAt
              }
            ]
          : []

      let nextRevisions = prevRevisions
      if (contentChanged && validated.prompt.trim().length > 0) {
        const snapshot: JobPromptRevision = {
          version: nextVersion,
          prompt: validated.prompt,
          ...(nextKeywords ? { platformKeywords: nextKeywords } : {}),
          summary:
            validated.revisionSummary ||
            (existingItem ? `更新主画像 v${nextVersion}` : '初始版本 v1'),
          feedbackCount: validated.feedbackCount ?? 0,
          createdAt: nowIso
        }
        nextRevisions = [snapshot, ...prevRevisions.filter((r) => r.version !== nextVersion)].slice(
          0,
          MAX_REVISIONS_PER_JOB
        )
      }

      const nextCalibrationStatus: JobCalibrationStatus =
        validated.calibrationStatus ??
        existingItem?.calibrationStatus ??
        (validated.prompt.trim().length > 0 ? 'calibrating' : 'draft')

      const nextCalibratedAt =
        nextCalibrationStatus === 'calibrated'
          ? existingItem?.calibrationStatus === 'calibrated' && existingItem.calibratedAt
            ? existingItem.calibratedAt
            : nowIso
          : existingItem?.calibratedAt ?? null

      const nextHandedOverAt =
        validated.handedOverAt !== undefined
          ? validated.handedOverAt
          : existingItem?.handedOverAt ?? null

      let nextAutoPushConfig: JobAutoPushConfig | null | undefined = existingItem?.autoPushConfig
      if (params.autoPushConfig === null) {
        nextAutoPushConfig = null
      } else if (validated.autoPushConfig) {
        const incomingCfg = validated.autoPushConfig
        const dedupReviewerIds = [
          ...new Set(incomingCfg.reviewerIds.map((id) => id.trim()).filter(Boolean))
        ].slice(0, 20)
        const profileById = new Map<string, JobAutoPushReviewerSnapshot>()
        for (const prevProfile of existingItem?.autoPushConfig?.reviewerProfiles ?? []) {
          if (prevProfile.userId.trim()) {
            profileById.set(prevProfile.userId.trim(), prevProfile)
          }
        }
        for (const incomingProfile of incomingCfg.reviewerProfiles ?? []) {
          const uid = incomingProfile.userId.trim()
          if (uid) {
            profileById.set(uid, {
              userId: uid,
              name: incomingProfile.name.trim() || uid,
              department: incomingProfile.department.trim(),
              title: incomingProfile.title.trim(),
              employeeNo: incomingProfile.employeeNo.trim()
            })
          }
        }
        const alignedProfiles: JobAutoPushReviewerSnapshot[] = dedupReviewerIds.map(
          (id) =>
            profileById.get(id) ?? {
              userId: id,
              name: id,
              department: '',
              title: '',
              employeeNo: ''
            }
        )

        if (incomingCfg.enabled) {
          if (nextCalibrationStatus !== 'calibrated') {
            const err = new Error(
              'AUTO_PUSH_REQUIRES_CALIBRATED_JOB: 仅已完成校准定稿的岗位可开启自动推知遇'
            ) as Error & { code?: string }
            err.code = 'AUTO_PUSH_REQUIRES_CALIBRATED_JOB'
            throw err
          }
          if (dedupReviewerIds.length < 1) {
            const err = new Error(
              'AUTO_PUSH_REVIEWER_REQUIRED: 开启自动推知遇至少需要绑定 1 位知遇业务面试官'
            ) as Error & { code?: string }
            err.code = 'AUTO_PUSH_REVIEWER_REQUIRED'
            throw err
          }
        }

        const wasEnabled = Boolean(
          existingItem?.autoPushConfig?.enabled && existingItem.autoPushConfig.enabledAt
        )
        // Server-stamped watermark: NEVER allow client to backdate `enabledAt`!
        const nextEnabledAt = incomingCfg.enabled
          ? wasEnabled
            ? existingItem!.autoPushConfig!.enabledAt
            : nowIso
          : null

        nextAutoPushConfig = {
          enabled: incomingCfg.enabled,
          enabledAt: nextEnabledAt,
          recommendedJobTitle: incomingCfg.recommendedJobTitle ?? null,
          recommendedJobKey: incomingCfg.recommendedJobKey ?? null,
          reviewerIds: dedupReviewerIds,
          reviewerProfiles: alignedProfiles,
          updatedAt: nowIso
        }
      } else if (nextAutoPushConfig?.enabled && nextCalibrationStatus !== 'calibrated') {
        // Downgrading out of calibrated auto-disables auto-push while preserving bound reviewers/target job
        nextAutoPushConfig = {
          ...nextAutoPushConfig,
          enabled: false,
          enabledAt: null,
          updatedAt: nowIso
        }
      }

      const record: JobPromptRecord = {
        jobKey,
        platform: validated.platform,
        jobId: validated.jobId,
        jobTitle: validated.jobTitle,
        prompt: validated.prompt,
        updatedAt: nowIso,
        jobStatus: inheritedStatus,
        lastSeenOnlineAt: inheritedLastSeen,
        ...(nextKeywords ? { platformKeywords: nextKeywords } : {}),
        calibrationStatus: nextCalibrationStatus,
        version: nextVersion,
        ...(nextRevisions.length > 0 ? { revisions: nextRevisions } : {}),
        calibratedAt: nextCalibratedAt,
        ...(nextHandedOverAt !== null ? { handedOverAt: nextHandedOverAt } : {}),
        ...(nextAutoPushConfig !== undefined ? { autoPushConfig: nextAutoPushConfig } : {}),
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
        ...(resolvedAccountName ? { accountName: resolvedAccountName } : {})
      }

      const nextItems = file.items.filter((item) => item.jobKey !== jobKey)
      nextItems.unshift(record)
      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: file.archivedJobs
      })
      return record
    })
  }

  async rollback(jobKey: string, targetVersion: number): Promise<JobPromptRecord> {
    const cleanKey = sanitizeExplicitJobKey(jobKey)
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const existingItem = file.items.find((item) => item.jobKey === cleanKey)
      if (!existingItem) {
        throw new Error(`JOB_PROMPT_NOT_FOUND: ${cleanKey}`)
      }
      const targetRev = (existingItem.revisions ?? []).find((r) => r.version === targetVersion)
      if (!targetRev) {
        throw new Error(`JOB_PROMPT_REVISION_NOT_FOUND: v${targetVersion}`)
      }
      const nowIso = new Date().toISOString()
      const nextVersion = Math.max(1, existingItem.version ?? 1) + 1
      const rollbackSnap: JobPromptRevision = {
        version: nextVersion,
        prompt: targetRev.prompt,
        ...(targetRev.platformKeywords ? { platformKeywords: targetRev.platformKeywords } : {}),
        summary: `回滚至 v${targetVersion}`,
        feedbackCount: 0,
        createdAt: nowIso
      }
      const nextRevisions = [rollbackSnap, ...(existingItem.revisions ?? [])].slice(
        0,
        MAX_REVISIONS_PER_JOB
      )
      const updated: JobPromptRecord = {
        ...existingItem,
        prompt: targetRev.prompt,
        platformKeywords: targetRev.platformKeywords,
        version: nextVersion,
        revisions: nextRevisions,
        updatedAt: nowIso
      }
      const nextItems = file.items.filter((item) => item.jobKey !== cleanKey)
      nextItems.unshift(updated)
      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: file.archivedJobs
      })
      return updated
    })
  }

  async remove(jobKey: string): Promise<{ deleted: boolean }> {
    const cleanKey = sanitizeExplicitJobKey(jobKey)
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const before = file.items.length
      const nextItems = file.items.filter((item) => item.jobKey !== cleanKey)
      if (nextItems.length === before) {
        return { deleted: false }
      }
      await this.writeFile({
        version: 1,
        updatedAt: new Date().toISOString(),
        items: nextItems,
        archivedJobs: file.archivedJobs
      })
      return { deleted: true }
    })
  }

  /**
   * Reconciles a freshly pulled live active job list strictly scoped by `(platform, accountId)`
   * against persisted `archivedJobs` and saved `items`.
   * - Syncing `boss:default` ONLY marks missing `boss:default` jobs offline; it NEVER marks
   *   `boss:slot-2` jobs offline!
   * - Persists `accountId`, `accountLabel`, `accountName` on every reconciled record.
   */
  async reconcileLiveJobs(
    platform: JobPromptPlatform,
    liveJobs: readonly LiveJobDiscoveryItem[],
    options: ReconcileLiveJobsOptions = {}
  ): Promise<ReconcileLiveJobsResult> {
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()

      const hasExplicitOptionAccount =
        typeof options.accountId === 'string' && options.accountId.trim().length > 0
      const defaultTargetScope = normalizeJobAccountScope(options.accountId)

      interface ScopedLiveBucket {
        accountScope: string
        accountLabel: string | null
        accountName: string | null
        jobs: Array<{
          jobId: string | null
          jobTitle: string
          normTitle: string
          accountLabel: string | null
          accountName: string | null
          recruitmentType?: LiveJobRecruitmentType
          jobTypeCode?: string | null
          roleKey?: string | null
        }>
        liveIds: Set<string>
        liveNormTitles: Set<string>
      }

      const buckets = new Map<string, ScopedLiveBucket>()
      const getOrCreateBucket = (
        scope: string,
        accountLabel?: string | null,
        accountName?: string | null
      ): ScopedLiveBucket => {
        let bucket = buckets.get(scope)
        if (!bucket) {
          bucket = {
            accountScope: scope,
            accountLabel: accountLabel ?? null,
            accountName: accountName ?? null,
            jobs: [],
            liveIds: new Set<string>(),
            liveNormTitles: new Set<string>()
          }
          buckets.set(scope, bucket)
        } else {
          if (!bucket.accountLabel && accountLabel) bucket.accountLabel = accountLabel
          if (!bucket.accountName && accountName) bucket.accountName = accountName
        }
        return bucket
      }

      if (hasExplicitOptionAccount || liveJobs.length === 0) {
        getOrCreateBucket(defaultTargetScope, options.accountLabel ?? null, options.accountName ?? null)
      }

      for (const live of liveJobs) {
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue
        const normTitle = normalizeJobTitleForMatch(cleanTitle)
        const itemScope = hasExplicitOptionAccount
          ? defaultTargetScope
          : normalizeJobAccountScope(live.accountId)
        const itemLabel = live.accountLabel ?? options.accountLabel ?? null
        const itemName = live.accountName ?? options.accountName ?? null
        const bucket = getOrCreateBucket(itemScope, itemLabel, itemName)
        bucket.jobs.push({
          jobId: cleanId,
          jobTitle: cleanTitle,
          normTitle,
          accountLabel: itemLabel,
          accountName: itemName,
          ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
          ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
          ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
        })
        if (cleanId) bucket.liveIds.add(cleanId)
        if (normTitle) bucket.liveNormTitles.add(normTitle)
      }

      const nextArchived: ArchivedJobSnapshot[] = file.archivedJobs.map((entry) => ({ ...entry }))
      const nextItems: JobPromptRecord[] = file.items.map((entry) => ({ ...entry }))

      for (const bucket of buckets.values()) {
        const accScope = bucket.accountScope
        // 1. Mark all live jobs active in archivedJobs and matching saved items strictly within (platform, accScope)
        for (const live of bucket.jobs) {
          const liveKey = buildJobPromptKey(platform, live.jobId, live.jobTitle, accScope)

          const archIdx = nextArchived.findIndex(
            (a) =>
              a.platform === platform &&
              normalizeJobAccountScope(a.accountId) === accScope &&
              ((live.jobId && a.jobId === live.jobId) ||
                (!a.jobId && normalizeJobTitleForMatch(a.jobTitle) === live.normTitle) ||
                a.jobKey === liveKey)
          )
          if (archIdx >= 0) {
            const prev = nextArchived[archIdx]
            nextArchived[archIdx] = {
              ...prev,
              jobKey: live.jobId
                ? buildJobPromptKey(platform, live.jobId, live.jobTitle, accScope)
                : prev.jobKey,
              jobId: live.jobId ?? prev.jobId,
              jobTitle: live.jobTitle,
              jobStatus: 'active',
              lastSeenOnlineAt: nowIso,
              accountId: accScope,
              ...(live.accountLabel ?? prev.accountLabel
                ? { accountLabel: live.accountLabel ?? prev.accountLabel }
                : {}),
              ...(live.accountName ?? prev.accountName
                ? { accountName: live.accountName ?? prev.accountName }
                : {}),
              ...(live.recruitmentType ?? prev.recruitmentType
                ? { recruitmentType: live.recruitmentType ?? prev.recruitmentType }
                : {}),
              ...(live.jobTypeCode !== undefined
                ? { jobTypeCode: live.jobTypeCode }
                : prev.jobTypeCode !== undefined
                  ? { jobTypeCode: prev.jobTypeCode }
                  : {}),
              ...(live.roleKey !== undefined
                ? { roleKey: live.roleKey }
                : prev.roleKey !== undefined
                  ? { roleKey: prev.roleKey }
                  : {})
            }
          } else {
            nextArchived.push({
              jobKey: liveKey,
              platform,
              jobId: live.jobId,
              jobTitle: live.jobTitle,
              jobStatus: 'active',
              firstSeenAt: nowIso,
              lastSeenOnlineAt: nowIso,
              accountId: accScope,
              ...(live.accountLabel ? { accountLabel: live.accountLabel } : {}),
              ...(live.accountName ? { accountName: live.accountName } : {}),
              ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
              ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
              ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
            })
          }

          for (let i = 0; i < nextItems.length; i += 1) {
            const item = nextItems[i]
            if (item.platform !== platform) continue
            if (normalizeJobAccountScope(item.accountId) !== accScope) continue
            const matchedById = Boolean(live.jobId && item.jobId === live.jobId)
            const matchedByTitleOnly =
              !item.jobId && normalizeJobTitleForMatch(item.jobTitle) === live.normTitle
            if (matchedById || matchedByTitleOnly) {
              nextItems[i] = {
                ...item,
                jobId: item.jobId ?? live.jobId,
                jobTitle: live.jobTitle,
                jobStatus: 'active',
                lastSeenOnlineAt: nowIso,
                accountId: accScope,
                ...(live.accountLabel ?? item.accountLabel
                  ? { accountLabel: live.accountLabel ?? item.accountLabel }
                  : {}),
                ...(live.accountName ?? item.accountName
                  ? { accountName: live.accountName ?? item.accountName }
                  : {})
              }
            }
          }
        }

        // 2. Mark archivedJobs of THIS (platform, accScope) missing from liveJobs as 'offline' (NEVER touch other accounts!)
        for (let i = 0; i < nextArchived.length; i += 1) {
          const entry = nextArchived[i]
          if (entry.platform !== platform) continue
          if (normalizeJobAccountScope(entry.accountId) !== accScope) continue
          const stillLive = entry.jobId
            ? bucket.liveIds.has(entry.jobId)
            : bucket.liveNormTitles.has(normalizeJobTitleForMatch(entry.jobTitle))
          if (!stillLive) {
            nextArchived[i] = {
              ...entry,
              jobStatus: 'offline'
            }
          }
        }

        // 3. Mark saved items of THIS (platform, accScope) missing from liveJobs as 'offline' (NEVER touch other accounts!)
        for (let i = 0; i < nextItems.length; i += 1) {
          const item = nextItems[i]
          if (item.platform !== platform) continue
          if (normalizeJobAccountScope(item.accountId) !== accScope) continue
          if (item.jobId) {
            if (!bucket.liveIds.has(item.jobId)) {
              nextItems[i] = {
                ...item,
                jobStatus: 'offline'
              }
            }
          } else if (item.jobStatus === 'active') {
            if (!bucket.liveNormTitles.has(normalizeJobTitleForMatch(item.jobTitle))) {
              nextItems[i] = {
                ...item,
                jobStatus: 'offline'
              }
            }
          }
        }
      }

      await this.writeFile({
        version: 1,
        updatedAt: nowIso,
        items: nextItems,
        archivedJobs: nextArchived
      })

      const reconciledScopes = new Set(buckets.keys())
      const activeCount = nextArchived.filter(
        (a) =>
          a.platform === platform &&
          reconciledScopes.has(normalizeJobAccountScope(a.accountId)) &&
          a.jobStatus === 'active'
      ).length
      const offlineCount = nextArchived.filter(
        (a) =>
          a.platform === platform &&
          reconciledScopes.has(normalizeJobAccountScope(a.accountId)) &&
          a.jobStatus === 'offline'
      ).length

      return {
        activeCount,
        offlineCount,
        archivedCount: nextArchived.length
      }
    })
  }

  /**
   * Resolves the best matching saved job prompt with strict per-account isolation (Plan A):
   * 1. Exact `(platform, accountId, jobId)` -> fallback `('all', jobId)`
   * 2. Exact `(platform, accountId, normalizedJobTitle)` -> fallback `('all', normalizedJobTitle)`
   * NEVER cross-reads another concrete account's JD on the same platform!
   */
  async resolveForJob(query: ResolveJobPromptQuery): Promise<JobPromptResolveResult> {
    const cleanId = (query.jobId ?? '').trim()
    const normTitle = normalizeJobTitleForMatch(query.jobTitle)
    if (!cleanId && !normTitle) {
      return { hasPrompt: false, matched: null }
    }

    const platform = query.platform
    const targetAccScope = normalizeJobAccountScope(query.accountId)
    const items = await this.list()

    const pickValid = (candidate: JobPromptRecord | undefined): JobPromptResolveResult | null => {
      if (!candidate) return null
      if (candidate.prompt.trim().length === 0) {
        return { hasPrompt: false, matched: null }
      }
      return { hasPrompt: true, matched: assembleJobPromptForPlatform(candidate, platform) }
    }

    const matchesPlatformAccount = (item: JobPromptRecord): boolean =>
      item.platform === platform && normalizeJobAccountScope(item.accountId) === targetAccScope

    // Priority 1: jobId exact match (platform + accountId first, then shared 'all')
    if (cleanId) {
      if (platform && platform !== 'all') {
        const exactPlatformId = items.find((i) => matchesPlatformAccount(i) && i.jobId === cleanId)
        const picked = pickValid(exactPlatformId)
        if (picked) return picked

        const allPlatformId = items.find((i) => i.platform === 'all' && i.jobId === cleanId)
        const pickedAll = pickValid(allPlatformId)
        if (pickedAll) return pickedAll
      } else {
        const anyId = items.find(
          (i) =>
            i.jobId === cleanId &&
            (query.accountId ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all' : true)
        )
        const picked = pickValid(anyId)
        if (picked) return picked
      }
    }

    // Priority 2: normalized jobTitle exact match (platform + accountId first, then shared 'all')
    // When caller provided an explicit jobId, ONLY fall back to legacy title-only prompts (`!i.jobId`)
    // so same-title social vs campus jobs with distinct jobIds NEVER cross-match each other's prompts!
    if (normTitle) {
      if (platform && platform !== 'all') {
        const exactPlatformTitleOnly = items.find(
          (i) =>
            matchesPlatformAccount(i) &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedTitleOnly = pickValid(exactPlatformTitleOnly)
        if (pickedTitleOnly) return pickedTitleOnly

        if (!cleanId) {
          const exactPlatformTitle = items.find(
            (i) => matchesPlatformAccount(i) && normalizeJobTitleForMatch(i.jobTitle) === normTitle
          )
          const picked = pickValid(exactPlatformTitle)
          if (picked) return picked
        }

        const allPlatformTitleOnly = items.find(
          (i) =>
            i.platform === 'all' &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedAllTitleOnly = pickValid(allPlatformTitleOnly)
        if (pickedAllTitleOnly) return pickedAllTitleOnly

        if (!cleanId) {
          const allPlatformTitle = items.find(
            (i) => i.platform === 'all' && normalizeJobTitleForMatch(i.jobTitle) === normTitle
          )
          const pickedAll = pickValid(allPlatformTitle)
          if (pickedAll) return pickedAll
        }
      } else {
        const anyTitleOnly = items.find(
          (i) =>
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === normTitle &&
            (query.accountId ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all' : true)
        )
        const pickedTitleOnly = pickValid(anyTitleOnly)
        if (pickedTitleOnly) return pickedTitleOnly

        if (!cleanId) {
          const anyTitle = items.find(
            (i) =>
              normalizeJobTitleForMatch(i.jobTitle) === normTitle &&
              (query.accountId ? normalizeJobAccountScope(i.accountId) === targetAccScope || i.platform === 'all' : true)
          )
          const picked = pickValid(anyTitle)
          if (picked) return picked
        }
      }
    }

    return { hasPrompt: false, matched: null }
  }

  /**
   * Aggregates unique discoverable jobs across saved prompts, live platform jobs, archived jobs,
   * and local TalentPoolStore jobs — preserving strict per-account separation (Plan A).
   */
  async listAvailableJobs(
    options: {
      talentPoolStore?: TalentPoolStore
      liveJobs?: readonly LiveJobDiscoveryItem[]
      platform?: JobPromptPlatform
      accountId?: string
    } = {}
  ): Promise<AvailableJobOption[]> {
    const file = await this.readFile()
    const filterAccountScope =
      options.accountId && options.accountId.trim()
        ? normalizeJobAccountScope(options.accountId)
        : null
    const savedItems = file.items.filter((item) => {
      if (options.platform && !platformMatches(item.platform, options.platform)) return false
      if (filterAccountScope && item.platform !== 'all') {
        return normalizeJobAccountScope(item.accountId) === filterAccountScope
      }
      return true
    })
    const archivedItems = file.archivedJobs.filter((item) => {
      if (options.platform && !platformMatches(item.platform, options.platform)) return false
      if (filterAccountScope && item.platform !== 'all') {
        return normalizeJobAccountScope(item.accountId) === filterAccountScope
      }
      return true
    })

    const result: AvailableJobOption[] = []
    const byScopedId = new Map<string, AvailableJobOption>()
    const byScopedTitleOnly = new Map<string, AvailableJobOption>()
    const byScopedTitleAny = new Map<string, AvailableJobOption>()

    const scopeOf = (platform: JobPromptPlatform, accountId?: string | null): string =>
      platform === 'all' ? 'all' : `${platform}@${normalizeJobAccountScope(accountId)}`

    const registerKeys = (opt: AvailableJobOption) => {
      const sc = scopeOf(opt.platform, opt.accountId)
      if (opt.jobId) {
        byScopedId.set(`${sc}:${opt.jobId}`, opt)
      }
      const normTitle = normalizeJobTitleForMatch(opt.jobTitle)
      if (normTitle) {
        if (!opt.jobId && !byScopedTitleOnly.has(`${sc}:${normTitle}`)) {
          byScopedTitleOnly.set(`${sc}:${normTitle}`, opt)
        }
        if (!byScopedTitleAny.has(`${sc}:${normTitle}`)) {
          byScopedTitleAny.set(`${sc}:${normTitle}`, opt)
        }
      }
    }

    const findExisting = (
      platform: JobPromptPlatform,
      accountId: string | null | undefined,
      jobId: string | null,
      jobTitle: string
    ): AvailableJobOption | undefined => {
      const sc = scopeOf(platform, accountId)
      const normTitle = normalizeJobTitleForMatch(jobTitle)
      if (jobId) {
        const exact = byScopedId.get(`${sc}:${jobId}`)
        if (exact) return exact
        // Only merge into a legacy title-only entry (`!existing.jobId`), NEVER collapse two
        // same-title jobs with distinct jobIds (e.g. social vs campus on the same platform).
        if (normTitle) {
          const titleOnly = byScopedTitleOnly.get(`${sc}:${normTitle}`)
          if (titleOnly && !titleOnly.jobId) return titleOnly
        }
        return undefined
      }
      if (normTitle) {
        return byScopedTitleOnly.get(`${sc}:${normTitle}`) ?? byScopedTitleAny.get(`${sc}:${normTitle}`)
      }
      return undefined
    }

    // 1. Saved prompts first (authoritative keys & hasPrompt flags)
    for (const item of savedItems) {
      const opt: AvailableJobOption = {
        jobKey: item.jobKey,
        platform: item.platform,
        jobId: item.jobId,
        jobTitle: item.jobTitle,
        hasPrompt: item.prompt.trim().length > 0,
        source: 'saved',
        updatedAt: item.updatedAt,
        jobStatus: item.jobStatus ?? 'unknown',
        lastSeenOnlineAt: item.lastSeenOnlineAt ?? null,
        ...(item.calibrationStatus ? { calibrationStatus: item.calibrationStatus } : {}),
        ...(item.version ? { version: item.version } : {}),
        ...(item.calibrationStatus === 'calibrated' &&
        item.autoPushConfig?.enabled &&
        item.autoPushConfig.reviewerIds.length > 0
          ? { autoPushEnabled: true }
          : {}),
        ...(item.accountId ? { accountId: item.accountId } : {}),
        ...(item.accountLabel ? { accountLabel: item.accountLabel } : {}),
        ...(item.accountName ? { accountName: item.accountName } : {})
      }
      result.push(opt)
      registerKeys(opt)
    }

    // 2. Live platform jobs (always active; merge jobId/status into same-account saved entries without overwriting prompts)
    if (options.liveJobs?.length) {
      const nowIso = new Date().toISOString()
      for (const live of options.liveJobs) {
        const platform: JobPromptPlatform = live.platform ?? 'liepin'
        if (!platformMatches(platform, options.platform)) continue
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue

        const existing = findExisting(platform, live.accountId, cleanId, cleanTitle)
        if (existing) {
          if (!existing.jobId && cleanId) {
            existing.jobId = cleanId
            byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${cleanId}`, existing)
          }
          existing.jobStatus = 'active'
          existing.lastSeenOnlineAt = existing.lastSeenOnlineAt ?? nowIso
          if (!existing.accountId && live.accountId) existing.accountId = live.accountId
          if (!existing.accountLabel && live.accountLabel) existing.accountLabel = live.accountLabel
          if (!existing.accountName && live.accountName) existing.accountName = live.accountName
          if (live.recruitmentType && (!existing.recruitmentType || existing.recruitmentType === 'unknown')) {
            existing.recruitmentType = live.recruitmentType
          }
          if (existing.jobTypeCode === undefined && live.jobTypeCode !== undefined) {
            existing.jobTypeCode = live.jobTypeCode
          }
          if (existing.roleKey === undefined && live.roleKey !== undefined) {
            existing.roleKey = live.roleKey
          }
          continue
        }
        const opt: AvailableJobOption = {
          jobKey: buildJobPromptKey(platform, cleanId, cleanTitle, live.accountId),
          platform,
          jobId: cleanId,
          jobTitle: cleanTitle,
          hasPrompt: false,
          source: platform === 'liepin' ? 'live_liepin' : 'live_platform',
          updatedAt: null,
          jobStatus: 'active',
          lastSeenOnlineAt: nowIso,
          ...(live.accountId ? { accountId: live.accountId } : {}),
          ...(live.accountLabel ? { accountLabel: live.accountLabel } : {}),
          ...(live.accountName ? { accountName: live.accountName } : {}),
          ...(live.recruitmentType ? { recruitmentType: live.recruitmentType } : {}),
          ...(live.jobTypeCode !== undefined ? { jobTypeCode: live.jobTypeCode } : {}),
          ...(live.roleKey !== undefined ? { roleKey: live.roleKey } : {})
        }
        result.push(opt)
        registerKeys(opt)
      }
    }

    // 3. Archived historical synced jobs (retains offline jobs even when no prompt was ever saved)
    for (const arch of archivedItems) {
      const existing = findExisting(arch.platform, arch.accountId, arch.jobId, arch.jobTitle)
      if (existing) {
        if (!existing.jobId && arch.jobId) {
          existing.jobId = arch.jobId
          byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${arch.jobId}`, existing)
        }
        if (!existing.jobStatus || existing.jobStatus === 'unknown') {
          existing.jobStatus = arch.jobStatus
        }
        if (!existing.lastSeenOnlineAt && arch.lastSeenOnlineAt) {
          existing.lastSeenOnlineAt = arch.lastSeenOnlineAt
        }
        if (!existing.accountId && arch.accountId) existing.accountId = arch.accountId
        if (!existing.accountLabel && arch.accountLabel) existing.accountLabel = arch.accountLabel
        if (!existing.accountName && arch.accountName) existing.accountName = arch.accountName
        if (arch.recruitmentType && (!existing.recruitmentType || existing.recruitmentType === 'unknown')) {
          existing.recruitmentType = arch.recruitmentType
        }
        if (existing.jobTypeCode === undefined && arch.jobTypeCode !== undefined) {
          existing.jobTypeCode = arch.jobTypeCode
        }
        if (existing.roleKey === undefined && arch.roleKey !== undefined) {
          existing.roleKey = arch.roleKey
        }
        continue
      }
      const opt: AvailableJobOption = {
        jobKey: arch.jobKey,
        platform: arch.platform,
        jobId: arch.jobId,
        jobTitle: arch.jobTitle,
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: arch.jobStatus,
        lastSeenOnlineAt: arch.lastSeenOnlineAt,
        ...(arch.accountId ? { accountId: arch.accountId } : {}),
        ...(arch.accountLabel ? { accountLabel: arch.accountLabel } : {}),
        ...(arch.accountName ? { accountName: arch.accountName } : {}),
        ...(arch.recruitmentType ? { recruitmentType: arch.recruitmentType } : {}),
        ...(arch.jobTypeCode !== undefined ? { jobTypeCode: arch.jobTypeCode } : {}),
        ...(arch.roleKey !== undefined ? { roleKey: arch.roleKey } : {})
      }
      result.push(opt)
      registerKeys(opt)
    }

    // 4. Local TalentPoolStore jobs
    if (options.talentPoolStore) {
      const pool = await options.talentPoolStore.listTalentPool().catch(() => null)
      if (pool?.items.length) {
        for (const entry of pool.items) {
          const platform: JobPromptPlatform = entry.platform
          if (!platformMatches(platform, options.platform)) continue
          const cleanTitle = entry.latestJobTitle?.trim() || ''
          const cleanId =
            entry.latestJobKey && /^\d+$/.test(entry.latestJobKey.trim())
              ? entry.latestJobKey.trim()
              : null
          if (!cleanTitle) continue

          const existing = findExisting(platform, entry.accountId, cleanId, cleanTitle)
          if (existing) {
            if (!existing.jobId && cleanId) {
              existing.jobId = cleanId
              byScopedId.set(`${scopeOf(existing.platform, existing.accountId)}:${cleanId}`, existing)
            }
            continue
          }

          const opt: AvailableJobOption = {
            jobKey: buildJobPromptKey(platform, cleanId, cleanTitle, entry.accountId),
            platform,
            jobId: cleanId,
            jobTitle: cleanTitle,
            hasPrompt: false,
            source: 'talent_pool',
            updatedAt: null,
            jobStatus: 'unknown',
            lastSeenOnlineAt: null,
            ...(entry.accountId ? { accountId: entry.accountId } : {}),
            ...(entry.accountLabel ? { accountLabel: entry.accountLabel } : {})
          }
          result.push(opt)
          registerKeys(opt)
        }
      }
    }

    const statusRank = (status?: JobPromptLifecycleStatus): number =>
      status === 'active' ? 0 : status === 'offline' ? 2 : 1

    const sourceRank = (s: AvailableJobOption['source']): number =>
      s === 'saved' ? 0 : s === 'live_liepin' || s === 'live_platform' ? 1 : s === 'archived' ? 2 : 3

    return result.sort((a, b) => {
      const srDiff = statusRank(a.jobStatus) - statusRank(b.jobStatus)
      if (srDiff !== 0) return srDiff
      if (a.hasPrompt !== b.hasPrompt) return a.hasPrompt ? -1 : 1
      if (a.hasPrompt && b.hasPrompt && a.updatedAt && b.updatedAt) {
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
      }
      if (sourceRank(a.source) !== sourceRank(b.source)) {
        return sourceRank(a.source) - sourceRank(b.source)
      }
      return a.jobTitle.localeCompare(b.jobTitle, 'zh-CN')
    })
  }
}

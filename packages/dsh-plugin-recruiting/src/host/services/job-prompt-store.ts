import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { jobPromptFileSchema, upsertJobPromptInputSchema } from '../../shared/schemas.js'
import type {
  ArchivedJobSnapshot,
  AvailableJobOption,
  JobPromptLifecycleStatus,
  JobPromptPlatform,
  JobPromptRecord,
  JobPromptResolveResult
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export interface JobPromptStoreOptions {
  configStore: ConfigStore
}

export interface UpsertJobPromptParams {
  jobKey?: string | null
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle: string
  prompt: string
}

export interface ResolveJobPromptQuery {
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle?: string | null
}

export interface LiveJobDiscoveryItem {
  platform?: JobPromptPlatform
  jobId?: string | null
  jobTitle: string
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
    out.push({
      platform,
      jobId: jobId ?? null,
      jobTitle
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
  jobTitle: string
): string {
  const cleanId = (jobId ?? '').trim()
  if (cleanId) {
    return `${platform}:${cleanId}`
  }
  const normalized = normalizeJobTitleForMatch(jobTitle)
  const slug = normalized
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  const hash = createHash('sha256').update(normalized || jobTitle).digest('hex').slice(0, 8)
  return `${platform}:title:${slug || 'job'}-${hash}`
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

  async list(platform?: JobPromptPlatform): Promise<JobPromptRecord[]> {
    const data = await this.readFile()
    const items = platform
      ? data.items.filter((item) => platformMatches(item.platform, platform))
      : data.items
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
      prompt: params.prompt
    })

    const jobKey = params.jobKey?.trim()
      ? sanitizeExplicitJobKey(params.jobKey)
      : buildJobPromptKey(validated.platform, validated.jobId, validated.jobTitle)

    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()
      const existingItem = file.items.find((item) => item.jobKey === jobKey)
      const normTitle = normalizeJobTitleForMatch(validated.jobTitle)
      const matchingArchived = file.archivedJobs.find(
        (arch) =>
          arch.jobKey === jobKey ||
          (arch.platform === validated.platform &&
            ((validated.jobId && arch.jobId === validated.jobId) ||
              (!validated.jobId && normalizeJobTitleForMatch(arch.jobTitle) === normTitle)))
      )

      const inheritedStatus: JobPromptLifecycleStatus =
        existingItem?.jobStatus && existingItem.jobStatus !== 'unknown'
          ? existingItem.jobStatus
          : matchingArchived?.jobStatus ?? 'unknown'
      const inheritedLastSeen =
        existingItem?.lastSeenOnlineAt ?? matchingArchived?.lastSeenOnlineAt ?? null

      const record: JobPromptRecord = {
        jobKey,
        platform: validated.platform,
        jobId: validated.jobId,
        jobTitle: validated.jobTitle,
        prompt: validated.prompt,
        updatedAt: nowIso,
        jobStatus: inheritedStatus,
        lastSeenOnlineAt: inheritedLastSeen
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
   * Reconciles a freshly pulled live active job list for a platform against persisted `archivedJobs`
   * and saved `items`.
   * - Jobs present in `liveJobs` are marked `active` with `lastSeenOnlineAt = now` (NEVER overwriting `prompt`).
   * - Previously known jobs of that platform absent from `liveJobs` are NEVER deleted; they are marked `offline`.
   * - Previously `offline` jobs that reappear in `liveJobs` automatically transition back to `active`.
   */
  async reconcileLiveJobs(
    platform: JobPromptPlatform,
    liveJobs: readonly LiveJobDiscoveryItem[]
  ): Promise<ReconcileLiveJobsResult> {
    return this.runSerialized(async () => {
      const file = await this.readFile()
      const nowIso = new Date().toISOString()

      const cleanLive: Array<{ jobId: string | null; jobTitle: string; normTitle: string }> = []
      const liveIds = new Set<string>()
      const liveNormTitles = new Set<string>()

      for (const live of liveJobs) {
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue
        const normTitle = normalizeJobTitleForMatch(cleanTitle)
        cleanLive.push({ jobId: cleanId, jobTitle: cleanTitle, normTitle })
        if (cleanId) liveIds.add(cleanId)
        if (normTitle) liveNormTitles.add(normTitle)
      }

      const nextArchived: ArchivedJobSnapshot[] = file.archivedJobs.map((entry) => ({ ...entry }))
      const nextItems: JobPromptRecord[] = file.items.map((entry) => ({ ...entry }))

      // 1. Mark all live jobs active in archivedJobs and update matching saved items without touching prompts
      for (const live of cleanLive) {
        const liveKey = buildJobPromptKey(platform, live.jobId, live.jobTitle)

        // Match in archivedJobs
        const archIdx = nextArchived.findIndex(
          (a) =>
            a.platform === platform &&
            ((live.jobId && a.jobId === live.jobId) ||
              (!a.jobId && normalizeJobTitleForMatch(a.jobTitle) === live.normTitle) ||
              a.jobKey === liveKey)
        )
        if (archIdx >= 0) {
          const prev = nextArchived[archIdx]
          nextArchived[archIdx] = {
            ...prev,
            jobKey: live.jobId ? buildJobPromptKey(platform, live.jobId, live.jobTitle) : prev.jobKey,
            jobId: live.jobId ?? prev.jobId,
            jobTitle: live.jobTitle,
            jobStatus: 'active',
            lastSeenOnlineAt: nowIso
          }
        } else {
          nextArchived.push({
            jobKey: liveKey,
            platform,
            jobId: live.jobId,
            jobTitle: live.jobTitle,
            jobStatus: 'active',
            firstSeenAt: nowIso,
            lastSeenOnlineAt: nowIso
          })
        }

        // Match in saved items (preserve prompt & jobKey)
        for (let i = 0; i < nextItems.length; i += 1) {
          const item = nextItems[i]
          if (item.platform !== platform) continue
          const matchedById = Boolean(live.jobId && item.jobId === live.jobId)
          const matchedByTitleOnly =
            !item.jobId && normalizeJobTitleForMatch(item.jobTitle) === live.normTitle
          if (matchedById || matchedByTitleOnly) {
            nextItems[i] = {
              ...item,
              jobId: item.jobId ?? live.jobId,
              jobTitle: live.jobTitle,
              jobStatus: 'active',
              lastSeenOnlineAt: nowIso
            }
          }
        }
      }

      // 2. Mark archivedJobs of this platform missing from liveJobs as 'offline' (NEVER delete)
      for (let i = 0; i < nextArchived.length; i += 1) {
        const entry = nextArchived[i]
        if (entry.platform !== platform) continue
        const stillLive = entry.jobId
          ? liveIds.has(entry.jobId)
          : liveNormTitles.has(normalizeJobTitleForMatch(entry.jobTitle))
        if (!stillLive) {
          nextArchived[i] = {
            ...entry,
            jobStatus: 'offline'
          }
        }
      }

      // 3. Mark saved items of this platform with jobId (or previously active) missing from liveJobs as 'offline' (NEVER delete)
      for (let i = 0; i < nextItems.length; i += 1) {
        const item = nextItems[i]
        if (item.platform !== platform) continue
        if (item.jobId) {
          if (!liveIds.has(item.jobId)) {
            nextItems[i] = {
              ...item,
              jobStatus: 'offline'
            }
          }
        } else if (item.jobStatus === 'active') {
          if (!liveNormTitles.has(normalizeJobTitleForMatch(item.jobTitle))) {
            nextItems[i] = {
              ...item,
              jobStatus: 'offline'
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

      const activeCount = nextArchived.filter(
        (a) => a.platform === platform && a.jobStatus === 'active'
      ).length
      const offlineCount = nextArchived.filter(
        (a) => a.platform === platform && a.jobStatus === 'offline'
      ).length

      return {
        activeCount,
        offlineCount,
        archivedCount: nextArchived.length
      }
    })
  }

  /**
   * Resolves the best matching saved job prompt with strict priority:
   * 1. Exact `(platform, jobId)` -> fallback `('all', jobId)`
   * 2. Exact `(platform, normalizedJobTitle)` -> fallback `('all', normalizedJobTitle)`
   * A record whose `prompt.trim() === ''` is treated as unconfigured (`hasPrompt: false`).
   */
  async resolveForJob(query: ResolveJobPromptQuery): Promise<JobPromptResolveResult> {
    const cleanId = (query.jobId ?? '').trim()
    const normTitle = normalizeJobTitleForMatch(query.jobTitle)
    if (!cleanId && !normTitle) {
      return { hasPrompt: false, matched: null }
    }

    const platform = query.platform
    const items = await this.list()

    const pickValid = (candidate: JobPromptRecord | undefined): JobPromptResolveResult | null => {
      if (!candidate) return null
      if (candidate.prompt.trim().length === 0) {
        return { hasPrompt: false, matched: null }
      }
      return { hasPrompt: true, matched: candidate }
    }

    // Priority 1: jobId exact match (platform-specific first, then 'all')
    if (cleanId) {
      if (platform && platform !== 'all') {
        const exactPlatformId = items.find(
          (i) => i.platform === platform && i.jobId === cleanId
        )
        const picked = pickValid(exactPlatformId)
        if (picked) return picked

        const allPlatformId = items.find((i) => i.platform === 'all' && i.jobId === cleanId)
        const pickedAll = pickValid(allPlatformId)
        if (pickedAll) return pickedAll
      } else {
        const anyId = items.find((i) => i.jobId === cleanId)
        const picked = pickValid(anyId)
        if (picked) return picked
      }
    }

    // Priority 2: normalized jobTitle exact match (platform-specific first, then 'all'; prefer title-only records when jobId differs)
    if (normTitle) {
      if (platform && platform !== 'all') {
        const exactPlatformTitleOnly = items.find(
          (i) =>
            i.platform === platform &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedTitleOnly = pickValid(exactPlatformTitleOnly)
        if (pickedTitleOnly) return pickedTitleOnly

        const exactPlatformTitle = items.find(
          (i) => i.platform === platform && normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const picked = pickValid(exactPlatformTitle)
        if (picked) return picked

        const allPlatformTitleOnly = items.find(
          (i) =>
            i.platform === 'all' &&
            !i.jobId &&
            normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedAllTitleOnly = pickValid(allPlatformTitleOnly)
        if (pickedAllTitleOnly) return pickedAllTitleOnly

        const allPlatformTitle = items.find(
          (i) => i.platform === 'all' && normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedAll = pickValid(allPlatformTitle)
        if (pickedAll) return pickedAll
      } else {
        const anyTitleOnly = items.find(
          (i) => !i.jobId && normalizeJobTitleForMatch(i.jobTitle) === normTitle
        )
        const pickedTitleOnly = pickValid(anyTitleOnly)
        if (pickedTitleOnly) return pickedTitleOnly

        const anyTitle = items.find((i) => normalizeJobTitleForMatch(i.jobTitle) === normTitle)
        const picked = pickValid(anyTitle)
        if (picked) return picked
      }
    }

    return { hasPrompt: false, matched: null }
  }

  /**
   * Aggregates unique discoverable jobs across:
   * 1. Saved job prompts (`source: 'saved'`)
   * 2. Optional live Liepin active jobs (`source: 'live_liepin'`)
   * 3. Archived historical synced jobs (`source: 'archived'`, retains offline jobs even without prompts)
   * 4. Local TalentPoolStore evaluated jobs (`source: 'talent_pool'`)
   *
   * Ordering: `active` (configured prompts first) -> `unknown` -> `offline` (retained permanently).
   */
  async listAvailableJobs(
    options: {
      talentPoolStore?: TalentPoolStore
      liveJobs?: readonly LiveJobDiscoveryItem[]
      platform?: JobPromptPlatform
    } = {}
  ): Promise<AvailableJobOption[]> {
    const file = await this.readFile()
    const savedItems = options.platform
      ? file.items.filter((item) => platformMatches(item.platform, options.platform))
      : file.items
    const archivedItems = options.platform
      ? file.archivedJobs.filter((item) => platformMatches(item.platform, options.platform))
      : file.archivedJobs

    const result: AvailableJobOption[] = []
    const byPlatformId = new Map<string, AvailableJobOption>()
    const byPlatformTitle = new Map<string, AvailableJobOption>()

    const registerKeys = (opt: AvailableJobOption) => {
      if (opt.jobId) {
        byPlatformId.set(`${opt.platform}:${opt.jobId}`, opt)
      }
      const normTitle = normalizeJobTitleForMatch(opt.jobTitle)
      if (normTitle) {
        byPlatformTitle.set(`${opt.platform}:${normTitle}`, opt)
      }
    }

    const findExisting = (
      platform: JobPromptPlatform,
      jobId: string | null,
      jobTitle: string
    ): AvailableJobOption | undefined => {
      if (jobId) {
        const exact = byPlatformId.get(`${platform}:${jobId}`) ?? byPlatformId.get(`all:${jobId}`)
        if (exact) return exact
      }
      const normTitle = normalizeJobTitleForMatch(jobTitle)
      if (normTitle) {
        return (
          byPlatformTitle.get(`${platform}:${normTitle}`) ??
          byPlatformTitle.get(`all:${normTitle}`)
        )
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
        lastSeenOnlineAt: item.lastSeenOnlineAt ?? null
      }
      result.push(opt)
      registerKeys(opt)
    }

    // 2. Live Liepin jobs (always active; merge jobId/status into saved entries without overwriting prompts)
    if (options.liveJobs?.length) {
      const nowIso = new Date().toISOString()
      for (const live of options.liveJobs) {
        const platform: JobPromptPlatform = live.platform ?? 'liepin'
        if (!platformMatches(platform, options.platform)) continue
        const cleanTitle = live.jobTitle.trim()
        const cleanId = (live.jobId ?? '').trim() || null
        if (!cleanTitle) continue

        const existing = findExisting(platform, cleanId, cleanTitle)
        if (existing) {
          if (!existing.jobId && cleanId) {
            existing.jobId = cleanId
            byPlatformId.set(`${existing.platform}:${cleanId}`, existing)
          }
          existing.jobStatus = 'active'
          existing.lastSeenOnlineAt = existing.lastSeenOnlineAt ?? nowIso
          continue
        }
        const opt: AvailableJobOption = {
          jobKey: buildJobPromptKey(platform, cleanId, cleanTitle),
          platform,
          jobId: cleanId,
          jobTitle: cleanTitle,
          hasPrompt: false,
          source: 'live_liepin',
          updatedAt: null,
          jobStatus: 'active',
          lastSeenOnlineAt: nowIso
        }
        result.push(opt)
        registerKeys(opt)
      }
    }

    // 3. Archived historical synced jobs (retains offline jobs even when no prompt was ever saved)
    for (const arch of archivedItems) {
      const existing = findExisting(arch.platform, arch.jobId, arch.jobTitle)
      if (existing) {
        if (!existing.jobId && arch.jobId) {
          existing.jobId = arch.jobId
          byPlatformId.set(`${existing.platform}:${arch.jobId}`, existing)
        }
        if (!existing.jobStatus || existing.jobStatus === 'unknown') {
          existing.jobStatus = arch.jobStatus
        }
        if (!existing.lastSeenOnlineAt && arch.lastSeenOnlineAt) {
          existing.lastSeenOnlineAt = arch.lastSeenOnlineAt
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
        lastSeenOnlineAt: arch.lastSeenOnlineAt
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

          const existing = findExisting(platform, cleanId, cleanTitle)
          if (existing) {
            if (!existing.jobId && cleanId) {
              existing.jobId = cleanId
              byPlatformId.set(`${existing.platform}:${cleanId}`, existing)
            }
            continue
          }

          const opt: AvailableJobOption = {
            jobKey: buildJobPromptKey(platform, cleanId, cleanTitle),
            platform,
            jobId: cleanId,
            jobTitle: cleanTitle,
            hasPrompt: false,
            source: 'talent_pool',
            updatedAt: null,
            jobStatus: 'unknown',
            lastSeenOnlineAt: null
          }
          result.push(opt)
          registerKeys(opt)
        }
      }
    }

    const statusRank = (status?: JobPromptLifecycleStatus): number =>
      status === 'active' ? 0 : status === 'offline' ? 2 : 1

    const sourceRank = (s: AvailableJobOption['source']): number =>
      s === 'saved' ? 0 : s === 'live_liepin' ? 1 : s === 'archived' ? 2 : 3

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

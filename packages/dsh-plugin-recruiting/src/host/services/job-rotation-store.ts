import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'
import type { PlatformId } from '../../shared/types.js'

export interface JobRotationEntry {
  jobId: string
  jobTitle?: string
  lastRunAtMs: number
  lastGreetAtMs?: number
  runCount: number
  totalGreets: number
}

export interface JobRotationQueueItem {
  jobId: string
  jobTitle: string
  lastRunAtMs: number
  runCount: number
  totalGreets: number
  neverRun: boolean
}

interface PersistedJobRotationFile {
  schemaVersion: 1
  updatedAt: string
  /** Keyed by `${platform}::${accountId}` -> jobId -> JobRotationEntry */
  slots: Record<string, Record<string, JobRotationEntry>>
}

const MAX_JOBS_PER_SLOT = 120

function makeSlotKey(platform: PlatformId, accountId?: string | null): string {
  const cleanAcc = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : DEFAULT_ACCOUNT_SLOT_ID
  return `${platform}::${cleanAcc}`
}

/**
 * Zero-PII persistent multi-job LRU rotation cursor scoped by `(platform, accountId)`.
 * Ensures serial multi-job rounds rotate fairly through all active jobs (never-run first,
 * then oldest `lastRunAtMs ASC`) so back-of-the-queue jobs never starve.
 */
export class JobRotationStore {
  private readonly filePath: string
  private readonly now: () => number
  private cache: PersistedJobRotationFile | null = null
  private loadedFromDisk = false

  constructor(options: { workbenchDir: string; now?: () => number }) {
    this.filePath = path.join(options.workbenchDir, 'rounds', 'job-rotation-state.json')
    this.now = options.now ?? (() => Date.now())
  }

  getFilePath(): string {
    return this.filePath
  }

  private emptyState(): PersistedJobRotationFile {
    return {
      schemaVersion: 1,
      updatedAt: new Date(this.now()).toISOString(),
      slots: {}
    }
  }

  private ensureLoadedSync(): PersistedJobRotationFile {
    if (this.loadedFromDisk && this.cache) return this.cache
    try {
      const raw = fsSync.readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedJobRotationFile>
      if (parsed && typeof parsed === 'object' && parsed.slots && typeof parsed.slots === 'object') {
        this.cache = {
          schemaVersion: 1,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(this.now()).toISOString(),
          slots: parsed.slots
        }
        this.loadedFromDisk = true
        return this.cache
      }
    } catch {
      // File not yet created or corrupt -> initialize clean state
    }
    this.cache = this.emptyState()
    this.loadedFromDisk = true
    return this.cache
  }

  private async persist(state: PersistedJobRotationFile): Promise<void> {
    const dir = path.dirname(this.filePath)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    const body = `${JSON.stringify(state, null, 2)}\n`
    await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmp, this.filePath)
  }

  async recordJobActivity(params: {
    platform: PlatformId
    accountId?: string | null
    jobId?: string | null
    jobTitle?: string | null
    kind: 'sourcing' | 'greet'
  }): Promise<void> {
    const cleanJobId = typeof params.jobId === 'string' ? params.jobId.trim() : ''
    if (!cleanJobId) return
    const state = this.ensureLoadedSync()
    const slotKey = makeSlotKey(params.platform, params.accountId)
    let slotMap = state.slots[slotKey]
    if (!slotMap) {
      slotMap = {}
      state.slots[slotKey] = slotMap
    }
    const nowMs = this.now()
    const existing = slotMap[cleanJobId]
    const cleanTitle =
      typeof params.jobTitle === 'string' && params.jobTitle.trim()
        ? params.jobTitle.trim()
        : existing?.jobTitle
    const next: JobRotationEntry = {
      jobId: cleanJobId,
      ...(cleanTitle ? { jobTitle: cleanTitle } : {}),
      lastRunAtMs: nowMs,
      ...(params.kind === 'greet'
        ? { lastGreetAtMs: nowMs }
        : existing?.lastGreetAtMs
          ? { lastGreetAtMs: existing.lastGreetAtMs }
          : {}),
      runCount: (existing?.runCount ?? 0) + (params.kind === 'sourcing' ? 1 : 0),
      totalGreets: (existing?.totalGreets ?? 0) + (params.kind === 'greet' ? 1 : 0)
    }
    slotMap[cleanJobId] = next

    // Bound slot map size by dropping oldest entries beyond MAX_JOBS_PER_SLOT
    const keys = Object.keys(slotMap)
    if (keys.length > MAX_JOBS_PER_SLOT) {
      keys.sort((a, b) => (slotMap[a]?.lastRunAtMs ?? 0) - (slotMap[b]?.lastRunAtMs ?? 0))
      for (const dropKey of keys.slice(0, keys.length - MAX_JOBS_PER_SLOT)) {
        delete slotMap[dropKey]
      }
    }
    state.updatedAt = new Date(nowMs).toISOString()
    this.cache = state
    await this.persist(state).catch(() => undefined)
  }

  /**
   * Computes deterministic next-in-line rotation order for a `(platform, accountId)` slot:
   * never-run jobs first (`lastRunAtMs === 0`), then least-recently-run (`lastRunAtMs ASC`).
   */
  getRotationQueueSync(
    platform: PlatformId,
    accountId: string | null | undefined,
    activeJobs: ReadonlyArray<{ jobId: string; jobTitle?: string | null }>
  ): JobRotationQueueItem[] {
    if (!activeJobs || activeJobs.length === 0) return []
    const state = this.ensureLoadedSync()
    const slotMap = state.slots[makeSlotKey(platform, accountId)] ?? {}
    const seen = new Set<string>()
    const items: JobRotationQueueItem[] = []
    for (let idx = 0; idx < activeJobs.length; idx += 1) {
      const raw = activeJobs[idx]!
      const jobId = raw.jobId.trim()
      if (!jobId || seen.has(jobId)) continue
      seen.add(jobId)
      const hist = slotMap[jobId]
      const lastRunAtMs = hist?.lastRunAtMs ?? 0
      items.push({
        jobId,
        jobTitle: raw.jobTitle?.trim() || hist?.jobTitle || jobId,
        lastRunAtMs,
        runCount: hist?.runCount ?? 0,
        totalGreets: hist?.totalGreets ?? 0,
        neverRun: lastRunAtMs === 0
      })
    }
    // Preserve input order as deterministic tiebreaker among never-run jobs
    const orderIdx = new Map<string, number>()
    items.forEach((it, i) => orderIdx.set(it.jobId, i))
    items.sort((a, b) => {
      if (a.neverRun !== b.neverRun) return a.neverRun ? -1 : 1
      if (a.lastRunAtMs !== b.lastRunAtMs) return a.lastRunAtMs - b.lastRunAtMs
      return (orderIdx.get(a.jobId) ?? 0) - (orderIdx.get(b.jobId) ?? 0)
    })
    return items
  }
}

export function formatJobRotationHintLine(
  queue: readonly JobRotationQueueItem[],
  maxItems = 8
): string | null {
  if (!queue || queue.length <= 1) return null
  const slice = queue.slice(0, Math.max(2, maxItems))
  const formatted = slice
    .map((item, idx) => {
      const statusTag = item.neverRun ? '待首跑' : `已跑${item.runCount}次`
      return `${idx + 1}.${item.jobTitle}(${item.jobId}·${statusTag})`
    })
    .join(' → ')
  const more = queue.length > slice.length ? ` 等共${queue.length}岗` : ''
  return `【多岗轮转优先顺位（按未跑/最久未跑排序，防后排岗位饿死）】：${formatted}${more}。请优先按此顺位依次推进，勿重复只打第 1 个岗。`
}

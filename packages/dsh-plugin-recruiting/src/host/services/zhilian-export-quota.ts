import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

/** Item #332: Lowered default daily Zhilian online PDF export cap (persisted across DSH restarts). */
export const DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP = 15 as const

/** File inside `<hrWorkspace>/.workbench` storing daily Zhilian PDF export counts (0600 atomic JSON). */
export const ZHILIAN_EXPORT_DAILY_COUNTS_FILENAME = 'zhilian-export-daily-counts.json' as const

const MAX_RETAINED_DAYS = 7

const BEIJING_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
})

export interface ZhilianExportDailyCountsFile {
  schemaVersion: 1
  updatedAt: string
  /** Keyed by `${YYYY-MM-DD}::${accountId}` (Asia/Shanghai date). */
  counts: Record<string, number>
}

export function formatZhilianBeijingDay(date: Date = new Date()): string {
  return BEIJING_DAY_FORMATTER.format(date)
}

export function buildZhilianDailyExportKey(accountId?: string | null, date: Date = new Date()): string {
  const cleanAccount = String(accountId ?? '').trim() || 'default'
  return `${formatZhilianBeijingDay(date)}::${cleanAccount}`
}

export function resolveZhilianAutoExportDailyCap(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.DSH_ZHILIAN_AUTO_EXPORT_DAILY_CAP
  if (raw === undefined || raw.trim() === '') return DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP
  const parsed = Number.parseInt(raw.trim(), 10)
  if (!Number.isFinite(parsed)) return DEFAULT_ZHILIAN_AUTO_EXPORT_DAILY_CAP
  return Math.max(0, parsed)
}

function pruneOldDailyEntries(
  counts: Record<string, number>,
  nowDate: Date
): Record<string, number> {
  const cutoffMs = nowDate.getTime() - MAX_RETAINED_DAYS * 24 * 60 * 60 * 1000
  const cutoffDay = formatZhilianBeijingDay(new Date(cutoffMs))
  const pruned: Record<string, number> = {}
  for (const [key, rawVal] of Object.entries(counts)) {
    const val = typeof rawVal === 'number' && Number.isFinite(rawVal) ? Math.max(0, Math.trunc(rawVal)) : 0
    if (val <= 0) continue
    const dayPrefix = key.slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(dayPrefix) && dayPrefix < cutoffDay) {
      continue
    }
    pruned[key] = val
  }
  return pruned
}

async function writeJsonAtomic0600(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const body = `${JSON.stringify(payload, null, 2)}\n`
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

/**
 * Disk-persisted daily counter for Zhilian official online PDF exports (`0600` atomic JSON in
 * `<hrWorkspace>/.workbench/zhilian-export-daily-counts.json`), keyed by `YYYY-MM-DD::accountId`,
 * so DSH restarts never reset the daily export cap.
 */
export class ZhilianExportQuotaStore {
  private readonly filePath: string
  private readonly now: () => Date
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(options: { workbenchDir: string; now?: () => Date }) {
    this.filePath = path.join(options.workbenchDir, ZHILIAN_EXPORT_DAILY_COUNTS_FILENAME)
    this.now = options.now ?? (() => new Date())
  }

  getFilePath(): string {
    return this.filePath
  }

  private async readAllCounts(): Promise<Record<string, number>> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<ZhilianExportDailyCountsFile> | null
      if (!parsed || typeof parsed !== 'object' || !parsed.counts || typeof parsed.counts !== 'object') {
        return {}
      }
      const out: Record<string, number> = {}
      for (const [key, val] of Object.entries(parsed.counts)) {
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
          out[key] = Math.trunc(val)
        }
      }
      return out
    } catch {
      return {}
    }
  }

  async getCount(accountId?: string | null, date?: Date): Promise<number> {
    const key = buildZhilianDailyExportKey(accountId, date ?? this.now())
    const counts = await this.readAllCounts()
    return counts[key] ?? 0
  }

  async increment(accountId?: string | null, delta = 1, date?: Date): Promise<number> {
    const task = this.writeQueue
      .catch(() => undefined)
      .then(async () => {
        const nowDate = date ?? this.now()
        const key = buildZhilianDailyExportKey(accountId, nowDate)
        const existing = await this.readAllCounts()
        const nextCount = Math.max(0, (existing[key] ?? 0) + Math.max(1, Math.trunc(delta)))
        const pruned = pruneOldDailyEntries({ ...existing, [key]: nextCount }, nowDate)
        const payload: ZhilianExportDailyCountsFile = {
          schemaVersion: 1,
          updatedAt: nowDate.toISOString(),
          counts: pruned
        }
        await writeJsonAtomic0600(this.filePath, payload)
        return nextCount
      })
    this.writeQueue = task
    return task
  }
}

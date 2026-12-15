import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ALL_RECRUITING_PLATFORMS,
  PLATFORM_TO_BOT_HANDLE,
  normalizeDisabledPlatforms,
  resolvePlatformFromBotHandle
} from '../../shared/channels.js'
import type { PlatformId } from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'

export interface ParkedBotEntry {
  readonly platform: PlatformId
  readonly parkedAt: string
  readonly reason: 'disabledPlatforms'
  readonly record: Record<string, unknown>
}

export interface ParkedBotsFile {
  readonly schemaVersion: 1
  readonly updatedAt: string
  readonly bots: Record<string, ParkedBotEntry>
}

export interface BotVisibilityReconcileResult {
  readonly skipped: boolean
  readonly skipReason?: 'bots_file_missing' | 'vitest_non_tmp_guard'
  readonly changed: boolean
  readonly parkedHandles: string[]
  readonly restoredHandles: string[]
  readonly disabledPlatforms: PlatformId[]
  readonly botsJsonPath: string
  readonly parkedBotsPath: string
}

export interface ReconcileBotVisibilityOptions {
  readonly botsJsonPath: string
  readonly parkedBotsPath: string
  readonly disabledPlatforms: readonly PlatformId[]
  readonly now?: () => string
}

export interface BotVisibilityReconcilerOptions {
  readonly configStore: ConfigStore
  readonly botsJsonPath?: string
  readonly parkedBotsPath?: string
  readonly dshHome?: string
  readonly now?: () => string
  readonly logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
  }
}

function resolveRealpathSync(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    return fsSync.realpathSync(resolved)
  } catch {
    const suffix: string[] = []
    let current = resolved
    while (true) {
      const parent = path.dirname(current)
      if (parent === current) return resolved
      suffix.unshift(path.basename(current))
      current = parent
      try {
        const realAncestor = fsSync.realpathSync(current)
        return path.join(realAncestor, ...suffix)
      } catch {
        // Keep walking up
      }
    }
  }
}

function isInsideDirSync(candidatePath: string, parentDir: string): boolean {
  const realParent = resolveRealpathSync(parentDir)
  const realCandidate = resolveRealpathSync(candidatePath)
  return realCandidate === realParent || realCandidate.startsWith(`${realParent}${path.sep}`)
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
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

export function resolveDefaultBotsJsonPath(dshHome?: string): string {
  const base = dshHome?.trim()
    ? path.resolve(dshHome.trim())
    : process.env.DSH_HOME?.trim()
      ? path.resolve(process.env.DSH_HOME.trim())
      : path.join(os.homedir(), '.dsh')
  return path.join(base, 'cache', 'bots', 'bots.json')
}

export async function readParkedBotsFile(filePath: string): Promise<ParkedBotsFile> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ParkedBotsFile> | null
    const bots: Record<string, ParkedBotEntry> = {}
    if (parsed && typeof parsed === 'object' && parsed.bots && typeof parsed.bots === 'object') {
      for (const [key, value] of Object.entries(parsed.bots)) {
        if (!value || typeof value !== 'object') continue
        const rec = value as Partial<ParkedBotEntry>
        const platform = resolvePlatformFromBotHandle(rec.platform ?? key)
        if (!platform || !rec.record || typeof rec.record !== 'object') continue
        const handle = PLATFORM_TO_BOT_HANDLE[platform]
        bots[handle] = {
          platform,
          parkedAt:
            typeof rec.parkedAt === 'string' && rec.parkedAt.trim()
              ? rec.parkedAt
              : new Date(0).toISOString(),
          reason: 'disabledPlatforms',
          record: { ...(rec.record as Record<string, unknown>) }
        }
      }
    }
    return {
      schemaVersion: 1,
      updatedAt:
        typeof parsed?.updatedAt === 'string' && parsed.updatedAt.trim()
          ? parsed.updatedAt
          : new Date(0).toISOString(),
      bots
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        schemaVersion: 1,
        updatedAt: new Date(0).toISOString(),
        bots: {}
      }
    }
    throw err
  }
}

function normalizeHandle(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : ''
}

function isParkableSpecialistRecord(
  bot: unknown,
  disabledPlatformSet: ReadonlySet<PlatformId>
): { platform: PlatformId; handle: string; record: Record<string, unknown> } | null {
  if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return null
  const record = bot as Record<string, unknown>
  // Never park primary dispatcher (@zp), @beisen, @xs/@commission, or custom bots
  if (record.role === 'primary') return null
  const handle = normalizeHandle(record.handle)
  const platform = resolvePlatformFromBotHandle(handle)
  if (!platform || !disabledPlatformSet.has(platform)) return null
  // Strict canonical specialist handle match (liepin / job51 / boss / zhilian)
  const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
  if (handle !== canonicalHandle) return null
  return { platform, handle: canonicalHandle, record }
}

/**
 * Atomically and reversibly parks/restores disabled recruiting specialist bots between
 * `~/.dsh/cache/bots/bots.json` and `<workbenchDir>/parked-bots.json` (`0600`).
 *
 * Crash-safety & idempotency invariants:
 * - Parking writes `parked-bots.json` FIRST, then `bots.json` (`version += 1`).
 * - Restoring writes `bots.json` FIRST (`version += 1`), then `parked-bots.json`.
 * - No-op calls perform ZERO file writes and NEVER bump `bots.json` `version`.
 * - NEVER deletes bot memory, topics, DSH sessions, browser partitions, or local session files.
 */
export async function reconcileBotVisibilityFiles(
  options: ReconcileBotVisibilityOptions
): Promise<BotVisibilityReconcileResult> {
  const disabledPlatforms = normalizeDisabledPlatforms(options.disabledPlatforms)
  const disabledSet = new Set<PlatformId>(disabledPlatforms)
  const botsJsonPath = path.resolve(options.botsJsonPath)
  const parkedBotsPath = path.resolve(options.parkedBotsPath)
  const nowIso = (options.now ?? (() => new Date().toISOString()))()

  if (process.env.VITEST === 'true' && !isInsideDirSync(botsJsonPath, os.tmpdir())) {
    return {
      skipped: true,
      skipReason: 'vitest_non_tmp_guard',
      changed: false,
      parkedHandles: [],
      restoredHandles: [],
      disabledPlatforms,
      botsJsonPath,
      parkedBotsPath
    }
  }

  let botsRaw: string
  try {
    botsRaw = await fs.readFile(botsJsonPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        skipped: true,
        skipReason: 'bots_file_missing',
        changed: false,
        parkedHandles: [],
        restoredHandles: [],
        disabledPlatforms,
        botsJsonPath,
        parkedBotsPath
      }
    }
    throw err
  }

  const botsDoc = JSON.parse(botsRaw) as { version?: unknown; bots?: unknown[]; [key: string]: unknown }
  const existingBots = Array.isArray(botsDoc?.bots) ? botsDoc.bots : []
  const parkedDoc = await readParkedBotsFile(parkedBotsPath)
  const nextParkedBots: Record<string, ParkedBotEntry> = { ...parkedDoc.bots }

  const nextBots: unknown[] = []
  const parkedHandles: string[] = []
  const liveHandles = new Set<string>()

  // 1. Park any live specialist bots whose platform is disabled
  for (const bot of existingBots) {
    const parkable = isParkableSpecialistRecord(bot, disabledSet)
    if (parkable) {
      nextParkedBots[parkable.handle] = {
        platform: parkable.platform,
        parkedAt: nowIso,
        reason: 'disabledPlatforms',
        record: { ...parkable.record }
      }
      parkedHandles.push(parkable.handle)
      continue
    }
    nextBots.push(bot)
    if (bot && typeof bot === 'object' && !Array.isArray(bot)) {
      const h = normalizeHandle((bot as Record<string, unknown>).handle)
      if (h) liveHandles.add(h)
    }
  }

  // 2. Restore any parked specialist bots whose platform is now enabled
  const restoredHandles: string[] = []
  let parkedMapDirty = parkedHandles.length > 0

  for (const platform of ALL_RECRUITING_PLATFORMS) {
    if (disabledSet.has(platform)) continue
    const handle = PLATFORM_TO_BOT_HANDLE[platform]
    const entry = nextParkedBots[handle]
    if (!entry) continue
    if (!liveHandles.has(handle)) {
      nextBots.push({ ...entry.record })
      liveHandles.add(handle)
      restoredHandles.push(handle)
    }
    delete nextParkedBots[handle]
    parkedMapDirty = true
  }

  const botsFileChanged = parkedHandles.length > 0 || restoredHandles.length > 0
  if (!botsFileChanged && !parkedMapDirty) {
    return {
      skipped: false,
      changed: false,
      parkedHandles: [],
      restoredHandles: [],
      disabledPlatforms,
      botsJsonPath,
      parkedBotsPath
    }
  }

  const nextParkedDoc: ParkedBotsFile = {
    schemaVersion: 1,
    updatedAt: nowIso,
    bots: nextParkedBots
  }

  const nextBotsDoc = {
    ...botsDoc,
    version: (Number(botsDoc?.version) || 0) + 1,
    bots: nextBots
  }

  // Crash-safe ordering:
  // - If parking any bot, persist parked-bots.json BEFORE removing from bots.json.
  // - If only restoring, persist bots.json BEFORE pruning parked-bots.json.
  if (parkedHandles.length > 0) {
    await atomicWriteJson0600(parkedBotsPath, nextParkedDoc)
    await atomicWriteJson0600(botsJsonPath, nextBotsDoc)
  } else {
    if (botsFileChanged) {
      await atomicWriteJson0600(botsJsonPath, nextBotsDoc)
    }
    if (parkedMapDirty) {
      await atomicWriteJson0600(parkedBotsPath, nextParkedDoc)
    }
  }

  return {
    skipped: false,
    changed: botsFileChanged || parkedMapDirty,
    parkedHandles,
    restoredHandles,
    disabledPlatforms,
    botsJsonPath,
    parkedBotsPath
  }
}

export class BotVisibilityReconciler {
  private readonly configStore: ConfigStore
  private readonly botsJsonPath: string
  private readonly parkedBotsPath: string
  private readonly now: () => string
  private readonly logger?: BotVisibilityReconcilerOptions['logger']
  private queue: Promise<BotVisibilityReconcileResult> | null = null

  constructor(options: BotVisibilityReconcilerOptions) {
    this.configStore = options.configStore
    this.botsJsonPath = options.botsJsonPath
      ? path.resolve(options.botsJsonPath)
      : resolveDefaultBotsJsonPath(options.dshHome)
    this.parkedBotsPath = options.parkedBotsPath
      ? path.resolve(options.parkedBotsPath)
      : path.join(this.configStore.getWorkbenchDir(), 'parked-bots.json')
    this.now = options.now ?? (() => new Date().toISOString())
    this.logger = options.logger
  }

  getBotsJsonPath(): string {
    return this.botsJsonPath
  }

  getParkedBotsPath(): string {
    return this.parkedBotsPath
  }

  async reconcile(
    explicitDisabledPlatforms?: readonly PlatformId[]
  ): Promise<BotVisibilityReconcileResult> {
    const disabledPlatforms =
      explicitDisabledPlatforms !== undefined
        ? normalizeDisabledPlatforms(explicitDisabledPlatforms)
        : this.configStore.getDisabledPlatformsSync()

    const run = async (): Promise<BotVisibilityReconcileResult> => {
      const result = await reconcileBotVisibilityFiles({
        botsJsonPath: this.botsJsonPath,
        parkedBotsPath: this.parkedBotsPath,
        disabledPlatforms,
        now: this.now
      })
      if (result.changed) {
        this.logger?.info?.(
          `[recruiting] reconciled bot visibility (disabled=${result.disabledPlatforms.join(',') || 'none'}, parked=${result.parkedHandles.join(',') || 'none'}, restored=${result.restoredHandles.join(',') || 'none'})`
        )
      }
      return result
    }

    const prev = this.queue
    const next = prev ? prev.then(run, run) : run()
    this.queue = next
    try {
      return await next
    } finally {
      if (this.queue === next) {
        this.queue = null
      }
    }
  }
}

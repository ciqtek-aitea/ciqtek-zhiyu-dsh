import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_TO_BOT_HANDLE,
  isKnownPlatformId,
  makeChannelSlotKey,
  normalizeDisabledPlatforms,
  resolvePlatformFromBotHandle
} from '../../shared/channels.js'
import type {
  AccountBotBindingsFile,
  ChannelSlotKey,
  PlatformId
} from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'

export type ParkedBotReason = 'disabledPlatforms' | 'account_removed' | 'beisen_disabled'

export interface ParkedBotEntry {
  readonly platform: PlatformId | 'beisen'
  readonly accountId: string
  readonly slotKey: ChannelSlotKey | 'beisen:default'
  readonly handle: string
  readonly parkedAt: string
  readonly reason: ParkedBotReason
  readonly reasons: readonly ParkedBotReason[]
  readonly record: Record<string, unknown>
}

export interface ParkedBotsFile {
  readonly schemaVersion: 1 | 2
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
  readonly bindingsPath?: string
  readonly disabledPlatforms: readonly PlatformId[]
  readonly enableBeisen?: boolean
  readonly now?: () => string
}

export interface BotVisibilityReconcilerOptions {
  readonly configStore: ConfigStore
  readonly botsJsonPath?: string
  readonly parkedBotsPath?: string
  readonly bindingsPath?: string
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

export function isInsideDirSync(candidatePath: string, parentDir: string): boolean {
  const realParent = resolveRealpathSync(parentDir)
  const realCandidate = resolveRealpathSync(candidatePath)
  return realCandidate === realParent || realCandidate.startsWith(`${realParent}${path.sep}`)
}

export async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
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

function normalizeHandle(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : ''
}

function normalizeReasons(rawReason: unknown, rawReasons: unknown): ParkedBotReason[] {
  const set = new Set<ParkedBotReason>()
  if (Array.isArray(rawReasons)) {
    for (const r of rawReasons) {
      if (r === 'disabledPlatforms' || r === 'account_removed' || r === 'beisen_disabled') {
        set.add(r)
      }
    }
  }
  if (
    rawReason === 'disabledPlatforms' ||
    rawReason === 'account_removed' ||
    rawReason === 'beisen_disabled'
  ) {
    set.add(rawReason)
  }
  if (set.size === 0) {
    set.add('disabledPlatforms')
  }
  return [...set]
}

function pickPrimaryReason(reasons: readonly ParkedBotReason[]): ParkedBotReason {
  if (reasons.includes('account_removed')) return 'account_removed'
  if (reasons.includes('beisen_disabled')) return 'beisen_disabled'
  return 'disabledPlatforms'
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
        const recordObj =
          rec.record && typeof rec.record === 'object' && !Array.isArray(rec.record)
            ? ({ ...(rec.record as Record<string, unknown>) } as Record<string, unknown>)
            : null
        if (!recordObj) continue

        const isBeisenEntry =
          rec.platform === 'beisen' ||
          normalizeHandle(rec.handle) === 'beisen' ||
          normalizeHandle(recordObj.handle) === 'beisen' ||
          normalizeHandle(key) === 'beisen'
        const platform: PlatformId | 'beisen' | null = isBeisenEntry
          ? 'beisen'
          : isKnownPlatformId(rec.platform)
            ? rec.platform
            : resolvePlatformFromBotHandle(rec.handle ?? key ?? String(recordObj.handle ?? ''))
        if (!platform) continue

        const handle =
          normalizeHandle(rec.handle) ||
          normalizeHandle(recordObj.handle) ||
          normalizeHandle(key) ||
          (platform === 'beisen' ? 'beisen' : PLATFORM_TO_BOT_HANDLE[platform])
        const accountId =
          typeof rec.accountId === 'string' && rec.accountId.trim()
            ? rec.accountId.trim()
            : DEFAULT_ACCOUNT_SLOT_ID
        const slotKey: ChannelSlotKey | 'beisen:default' =
          platform === 'beisen'
            ? 'beisen:default'
            : typeof rec.slotKey === 'string' && rec.slotKey.includes(':')
              ? (rec.slotKey as ChannelSlotKey)
              : makeChannelSlotKey(platform, accountId)
        const reasons = normalizeReasons(rec.reason, rec.reasons)

        bots[handle] = {
          platform,
          accountId,
          slotKey,
          handle,
          parkedAt:
            typeof rec.parkedAt === 'string' && rec.parkedAt.trim()
              ? rec.parkedAt
              : new Date(0).toISOString(),
          reason: pickPrimaryReason(reasons),
          reasons,
          record: recordObj
        }
      }
    }
    return {
      schemaVersion: parsed?.schemaVersion === 2 ? 2 : 1,
      updatedAt:
        typeof parsed?.updatedAt === 'string' && parsed.updatedAt.trim()
          ? parsed.updatedAt
          : new Date(0).toISOString(),
      bots
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        schemaVersion: 2,
        updatedAt: new Date(0).toISOString(),
        bots: {}
      }
    }
    throw err
  }
}

interface BindingLookupEntry {
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  handle: string
  botId: string
}

async function readActiveBindingsLookup(bindingsPath?: string): Promise<{
  byHandle: Map<string, BindingLookupEntry>
  byBotId: Map<string, BindingLookupEntry>
}> {
  const byHandle = new Map<string, BindingLookupEntry>()
  const byBotId = new Map<string, BindingLookupEntry>()
  if (!bindingsPath) return { byHandle, byBotId }
  try {
    const raw = await fs.readFile(bindingsPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<AccountBotBindingsFile> | null
    if (!parsed || typeof parsed !== 'object' || !parsed.bindings || typeof parsed.bindings !== 'object') {
      return { byHandle, byBotId }
    }
    for (const item of Object.values(parsed.bindings)) {
      if (!item || typeof item !== 'object') continue
      if (item.state !== 'active') continue
      if (!isKnownPlatformId(item.platform)) continue
      const handle = normalizeHandle(item.handle)
      const botId = typeof item.botId === 'string' ? item.botId.trim() : ''
      const accountId =
        typeof item.accountId === 'string' && item.accountId.trim()
          ? item.accountId.trim()
          : DEFAULT_ACCOUNT_SLOT_ID
      if (!handle && !botId) continue
      const entry: BindingLookupEntry = {
        platform: item.platform,
        accountId,
        slotKey: makeChannelSlotKey(item.platform, accountId),
        handle,
        botId
      }
      if (handle) byHandle.set(handle, entry)
      if (botId) byBotId.set(botId, entry)
    }
  } catch {
    // Missing or unreadable bindings file falls back to canonical handles
  }
  return { byHandle, byBotId }
}

function isParkableSpecialistRecord(
  bot: unknown,
  disabledPlatformSet: ReadonlySet<PlatformId>,
  bindingsLookup: {
    byHandle: Map<string, BindingLookupEntry>
    byBotId: Map<string, BindingLookupEntry>
  }
): {
  platform: PlatformId
  accountId: string
  slotKey: ChannelSlotKey
  handle: string
  record: Record<string, unknown>
} | null {
  if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return null
  const record = bot as Record<string, unknown>
  // Never park primary dispatcher (@zp), @beisen, @xs/@commission, or custom bots
  if (record.role === 'primary') return null
  const handle = normalizeHandle(record.handle)
  const botId = typeof record.id === 'string' ? record.id.trim() : ''

  // 1. Registry-backed bound account bot (supports all primary + secondary handles like @boss-limin)
  const bound = (botId ? bindingsLookup.byBotId.get(botId) : undefined) ?? (handle ? bindingsLookup.byHandle.get(handle) : undefined)
  if (bound) {
    if (!disabledPlatformSet.has(bound.platform)) return null
    const effectiveHandle = handle || bound.handle
    if (!effectiveHandle) return null
    return {
      platform: bound.platform,
      accountId: bound.accountId,
      slotKey: bound.slotKey,
      handle: effectiveHandle,
      record
    }
  }

  // 2. Canonical specialist handle fallback (liepin / job51 / boss / zhilian)
  const platform = resolvePlatformFromBotHandle(handle)
  if (!platform || !disabledPlatformSet.has(platform)) return null
  const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
  if (handle !== canonicalHandle) return null
  return {
    platform,
    accountId: DEFAULT_ACCOUNT_SLOT_ID,
    slotKey: makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID),
    handle: canonicalHandle,
    record
  }
}

/**
 * Crash-safely parks a single bot record (e.g. when a secondary account slot is removed with `botAction='park'`):
 * writes `parked-bots.json` FIRST, then removes the record from `bots.json` (`version += 1`).
 * Never touches topics, sessions, schedules, or talent pool archives.
 */
export async function parkSingleBotRecord(options: {
  botsJsonPath: string
  parkedBotsPath: string
  platform: PlatformId
  accountId: string
  handle: string
  botId?: string | null
  reason: ParkedBotReason
  fallbackRecord?: Record<string, unknown> | null
  now?: () => string
}): Promise<{ parked: boolean; record: Record<string, unknown> | null }> {
  const botsJsonPath = path.resolve(options.botsJsonPath)
  const parkedBotsPath = path.resolve(options.parkedBotsPath)
  const cleanHandle = normalizeHandle(options.handle)
  const nowIso = (options.now ?? (() => new Date().toISOString()))()

  if (process.env.VITEST === 'true' && !isInsideDirSync(botsJsonPath, os.tmpdir())) {
    return { parked: false, record: null }
  }

  let botsDoc: { version?: unknown; bots?: unknown[]; [key: string]: unknown } | null = null
  let existingBots: unknown[] = []
  try {
    const raw = await fs.readFile(botsJsonPath, 'utf8')
    botsDoc = JSON.parse(raw) as { version?: unknown; bots?: unknown[]; [key: string]: unknown }
    existingBots = Array.isArray(botsDoc?.bots) ? botsDoc.bots : []
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  let matchedRecord: Record<string, unknown> | null = null
  const remainingBots: unknown[] = []
  for (const bot of existingBots) {
    if (bot && typeof bot === 'object' && !Array.isArray(bot)) {
      const rec = bot as Record<string, unknown>
      const h = normalizeHandle(rec.handle)
      const id = typeof rec.id === 'string' ? rec.id.trim() : ''
      if (
        rec.role !== 'primary' &&
        ((options.botId && id === options.botId) || (cleanHandle && h === cleanHandle))
      ) {
        matchedRecord = { ...rec }
        continue
      }
    }
    remainingBots.push(bot)
  }

  const recordToPark = matchedRecord ?? (options.fallbackRecord ? { ...options.fallbackRecord } : null)
  if (!recordToPark) {
    return { parked: false, record: null }
  }

  const effectiveHandle = cleanHandle || normalizeHandle(recordToPark.handle)
  if (!effectiveHandle) {
    return { parked: false, record: null }
  }

  const parkedDoc = await readParkedBotsFile(parkedBotsPath)
  const prevEntry = parkedDoc.bots[effectiveHandle]
  const reasons = normalizeReasons(options.reason, [
    ...(prevEntry?.reasons ?? []),
    options.reason
  ])
  const nextParkedBots: Record<string, ParkedBotEntry> = {
    ...parkedDoc.bots,
    [effectiveHandle]: {
      platform: options.platform,
      accountId: options.accountId,
      slotKey: makeChannelSlotKey(options.platform, options.accountId),
      handle: effectiveHandle,
      parkedAt: nowIso,
      reason: pickPrimaryReason(reasons),
      reasons,
      record: recordToPark
    }
  }

  // Crash-safe order: write parked-bots.json FIRST, then remove from bots.json
  await atomicWriteJson0600(parkedBotsPath, {
    schemaVersion: 2,
    updatedAt: nowIso,
    bots: nextParkedBots
  } satisfies ParkedBotsFile)

  if (botsDoc && matchedRecord) {
    await atomicWriteJson0600(botsJsonPath, {
      ...botsDoc,
      version: (Number(botsDoc.version) || 0) + 1,
      bots: remainingBots
    })
  }

  return { parked: true, record: recordToPark }
}

export async function removeParkedBotEntry(options: {
  parkedBotsPath: string
  handle: string
  now?: () => string
}): Promise<boolean> {
  const parkedBotsPath = path.resolve(options.parkedBotsPath)
  const cleanHandle = normalizeHandle(options.handle)
  if (!cleanHandle) return false
  const parkedDoc = await readParkedBotsFile(parkedBotsPath)
  if (!parkedDoc.bots[cleanHandle]) return false
  const nextBots = { ...parkedDoc.bots }
  delete nextBots[cleanHandle]
  await atomicWriteJson0600(parkedBotsPath, {
    schemaVersion: 2,
    updatedAt: (options.now ?? (() => new Date().toISOString()))(),
    bots: nextBots
  } satisfies ParkedBotsFile)
  return true
}

/**
 * Atomically and reversibly parks/restores disabled recruiting specialist bots between
 * `<dshHome>/cache/bots/bots.json` and `<workbenchDir>/parked-bots.json` (`0600`).
 *
 * Crash-safety & idempotency invariants:
 * - Parking writes `parked-bots.json` FIRST, then `bots.json` (`version += 1`).
 * - Restoring writes `bots.json` FIRST (`version += 1`), then `parked-bots.json`.
 * - Multi-reason safety: bots parked for `account_removed` are NEVER resurrected when a
 *   platform is re-enabled in `disabledPlatforms`.
 * - No-op calls perform ZERO file writes and NEVER bump `bots.json` `version`.
 * - NEVER deletes bot memory, topics, DSH sessions, browser partitions, or local session files.
 */
export async function reconcileBotVisibilityFiles(
  options: ReconcileBotVisibilityOptions
): Promise<BotVisibilityReconcileResult> {
  const disabledPlatforms = normalizeDisabledPlatforms(options.disabledPlatforms)
  const disabledSet = new Set<PlatformId>(disabledPlatforms)
  const enableBeisen = options.enableBeisen !== false
  const botsJsonPath = path.resolve(options.botsJsonPath)
  const parkedBotsPath = path.resolve(options.parkedBotsPath)
  const bindingsPath = options.bindingsPath
    ? path.resolve(options.bindingsPath)
    : path.join(path.dirname(parkedBotsPath), 'account-bot-bindings.json')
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
  const bindingsLookup = await readActiveBindingsLookup(bindingsPath)
  const nextParkedBots: Record<string, ParkedBotEntry> = { ...parkedDoc.bots }

  const nextBots: unknown[] = []
  const parkedHandles: string[] = []
  const liveHandles = new Set<string>()

  // 1. Park any live specialist bots (primary + bound secondary) whose platform is disabled,
  //    and park `@beisen` when `enableBeisen === false` (external tenant zero-Beisen mode).
  for (const bot of existingBots) {
    if (!enableBeisen && bot && typeof bot === 'object' && !Array.isArray(bot)) {
      const rec = bot as Record<string, unknown>
      if (rec.role !== 'primary' && normalizeHandle(rec.handle) === 'beisen') {
        const prevEntry = nextParkedBots.beisen
        const reasons = normalizeReasons('beisen_disabled', [
          ...(prevEntry?.reasons ?? []),
          'beisen_disabled'
        ])
        nextParkedBots.beisen = {
          platform: 'beisen',
          accountId: DEFAULT_ACCOUNT_SLOT_ID,
          slotKey: 'beisen:default',
          handle: 'beisen',
          parkedAt: nowIso,
          reason: pickPrimaryReason(reasons),
          reasons,
          record: { ...rec }
        }
        parkedHandles.push('beisen')
        continue
      }
    }
    const parkable = isParkableSpecialistRecord(bot, disabledSet, bindingsLookup)
    if (parkable) {
      const prevEntry = nextParkedBots[parkable.handle]
      const reasons = normalizeReasons('disabledPlatforms', [
        ...(prevEntry?.reasons ?? []),
        'disabledPlatforms'
      ])
      nextParkedBots[parkable.handle] = {
        platform: parkable.platform,
        accountId: parkable.accountId,
        slotKey: parkable.slotKey,
        handle: parkable.handle,
        parkedAt: nowIso,
        reason: pickPrimaryReason(reasons),
        reasons,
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

  // 2. Restore any parked specialist bots whose platform is now enabled AND not parked for `account_removed`
  const restoredHandles: string[] = []
  let parkedMapDirty = parkedHandles.length > 0

  for (const [handleKey, entry] of Object.entries(nextParkedBots)) {
    if (entry.platform === 'beisen') {
      if (!enableBeisen) continue
      if (!entry.reasons.includes('beisen_disabled')) continue
      const remainingReasons = entry.reasons.filter((r) => r !== 'beisen_disabled')
      if (remainingReasons.length > 0) {
        nextParkedBots[handleKey] = {
          ...entry,
          reason: pickPrimaryReason(remainingReasons),
          reasons: remainingReasons
        }
        parkedMapDirty = true
        continue
      }
      const restoreHandle = normalizeHandle(entry.handle) || normalizeHandle(handleKey) || 'beisen'
      if (!liveHandles.has(restoreHandle)) {
        nextBots.push({ ...entry.record })
        liveHandles.add(restoreHandle)
        restoredHandles.push(restoreHandle)
      }
      delete nextParkedBots[handleKey]
      parkedMapDirty = true
      continue
    }
    if (disabledSet.has(entry.platform)) continue
    if (!entry.reasons.includes('disabledPlatforms')) continue

    const remainingReasons = entry.reasons.filter((r) => r !== 'disabledPlatforms')
    if (remainingReasons.length > 0) {
      // Still parked for another reason (e.g. `account_removed`): keep parked, just clear `disabledPlatforms`
      nextParkedBots[handleKey] = {
        ...entry,
        reason: pickPrimaryReason(remainingReasons),
        reasons: remainingReasons
      }
      parkedMapDirty = true
      continue
    }

    const restoreHandle = normalizeHandle(entry.handle) || normalizeHandle(handleKey)
    if (restoreHandle && !liveHandles.has(restoreHandle)) {
      nextBots.push({ ...entry.record })
      liveHandles.add(restoreHandle)
      restoredHandles.push(restoreHandle)
    }
    delete nextParkedBots[handleKey]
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
    schemaVersion: 2,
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
  private readonly bindingsPath: string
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
    this.bindingsPath = options.bindingsPath
      ? path.resolve(options.bindingsPath)
      : path.join(this.configStore.getWorkbenchDir(), 'account-bot-bindings.json')
    this.now = options.now ?? (() => new Date().toISOString())
    this.logger = options.logger
  }

  getBotsJsonPath(): string {
    return this.botsJsonPath
  }

  getParkedBotsPath(): string {
    return this.parkedBotsPath
  }

  getBindingsPath(): string {
    return this.bindingsPath
  }

  async reconcile(
    explicitDisabledPlatforms?: readonly PlatformId[],
    explicitEnableBeisen?: boolean
  ): Promise<BotVisibilityReconcileResult> {
    const disabledPlatforms =
      explicitDisabledPlatforms !== undefined
        ? normalizeDisabledPlatforms(explicitDisabledPlatforms)
        : this.configStore.getDisabledPlatformsSync()
    const enableBeisen =
      explicitEnableBeisen !== undefined
        ? explicitEnableBeisen
        : this.configStore.getEnableBeisenSync()

    const run = async (): Promise<BotVisibilityReconcileResult> => {
      const result = await reconcileBotVisibilityFiles({
        botsJsonPath: this.botsJsonPath,
        parkedBotsPath: this.parkedBotsPath,
        bindingsPath: this.bindingsPath,
        disabledPlatforms,
        enableBeisen,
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

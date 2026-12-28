import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'

export type PlatformMuteMode = 'until_user_resumes' | 'until_ts'

export interface PlatformMuteRecord {
  platform: PlatformId
  accountId: string
  slotKey: string
  muted: boolean
  mode: PlatformMuteMode
  mutedAt: string
  mutedAtMs: number
  mutedUntilMs: number | null
  reason: string
  mutedStopHash: string | null
  updatedAt: string
}

interface PlatformMuteFileSchema {
  version: 1
  updatedAt: string
  slots: Record<string, PlatformMuteRecord>
}

export interface BlockerAckRecord {
  key: string
  slotKey: string
  category: string
  stopHash: string | null
  holdAt: string | null
  ackedAtMs: number
  expiresAtMs: number
}

interface BlockerAckFileSchema {
  version: 1
  updatedAt: string
  acks: Record<string, BlockerAckRecord>
}

export const PLATFORM_MUTE_FILENAME = 'platform-mute-state.json'
export const BLOCKER_ACK_FILENAME = 'blocker-ack-state.json'
export const DEFAULT_BLOCKER_ACK_TTL_MS = 7 * 86_400_000

function normalizeSlotAccountId(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

function makeMuteKey(platform: PlatformId, accountId?: string | null): string {
  return `${platform}:${normalizeSlotAccountId(accountId)}`
}

async function atomicWriteJson0600(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  try {
    const st = await fs.lstat(filePath)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write symlink state file: ${path.basename(filePath)}`)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  const content = `${JSON.stringify(payload, null, 2)}\n`
  await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    await fs.chmod(tmpPath, 0o600).catch(() => undefined)
  }
  await fs.rename(tmpPath, filePath)
}

function readJsonFileSafeSync<T>(filePath: string): T | null {
  try {
    const st = fsSync.lstatSync(filePath)
    if (st.isSymbolicLink() || !st.isFile()) return null
    const raw = fsSync.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as T
  } catch {
    return null
  }
}

export interface PlatformMuteStoreOptions {
  workbenchDir: string
  now?: () => number
}

/**
 * Persistent per-`(platform, accountId)` alert mute store (`.workbench/platform-mute-state.json`).
 * Once HR explicitly declares a platform/account muted (e.g. "该平台不用管"), blocker alerts and
 * scheduled redundant wakeups stay silent across DSH restarts until HR unmutes or `verify_and_recover` succeeds.
 */
export class PlatformMuteStore {
  private readonly filePath: string
  private readonly now: () => number
  private cache: Map<string, PlatformMuteRecord> = new Map()
  private loaded = false

  constructor(options: PlatformMuteStoreOptions) {
    this.filePath = path.join(options.workbenchDir, PLATFORM_MUTE_FILENAME)
    this.now = options.now ?? (() => Date.now())
  }

  getFilePath(): string {
    return this.filePath
  }

  private ensureLoadedSync(): void {
    if (this.loaded) return
    this.loaded = true
    const doc = readJsonFileSafeSync<PlatformMuteFileSchema>(this.filePath)
    this.cache.clear()
    if (!doc || !doc.slots || typeof doc.slots !== 'object') return
    for (const [key, rec] of Object.entries(doc.slots)) {
      if (!rec || typeof rec !== 'object' || !rec.platform) continue
      this.cache.set(key, rec)
    }
  }

  reloadSync(): void {
    this.loaded = false
    this.ensureLoadedSync()
  }

  getMuteRecordSync(
    platform: PlatformId,
    accountId?: string | null,
    nowMs = this.now()
  ): PlatformMuteRecord | null {
    this.ensureLoadedSync()
    const key = makeMuteKey(platform, accountId)
    const rec = this.cache.get(key) ?? null
    if (!rec || !rec.muted) return null
    if (rec.mode === 'until_ts' && typeof rec.mutedUntilMs === 'number' && nowMs >= rec.mutedUntilMs) {
      return null
    }
    return { ...rec }
  }

  isMutedSync(platform: PlatformId, accountId?: string | null, nowMs = this.now()): boolean {
    const exact = this.getMuteRecordSync(platform, accountId, nowMs)
    if (exact) return true
    // When default slot is muted and caller passes an unspecified/default slot, match it cleanly
    const cleanAcc = normalizeSlotAccountId(accountId)
    if (cleanAcc !== DEFAULT_ACCOUNT_SLOT_ID) {
      const wildcard = this.cache.get(`${platform}:*`)
      if (wildcard?.muted) {
        if (
          wildcard.mode !== 'until_ts' ||
          typeof wildcard.mutedUntilMs !== 'number' ||
          nowMs < wildcard.mutedUntilMs
        ) {
          return true
        }
      }
    }
    return false
  }

  listMutedSlotsSync(nowMs = this.now()): PlatformMuteRecord[] {
    this.ensureLoadedSync()
    const out: PlatformMuteRecord[] = []
    for (const rec of this.cache.values()) {
      if (!rec.muted) continue
      if (rec.mode === 'until_ts' && typeof rec.mutedUntilMs === 'number' && nowMs >= rec.mutedUntilMs) {
        continue
      }
      out.push({ ...rec })
    }
    return out.sort((a, b) => a.slotKey.localeCompare(b.slotKey))
  }

  async mutePlatform(params: {
    platform: PlatformId
    accountId?: string | null
    mode?: PlatformMuteMode
    untilMs?: number | null
    reason?: string | null
    mutedStopHash?: string | null
  }): Promise<PlatformMuteRecord> {
    this.ensureLoadedSync()
    const nowMs = this.now()
    const cleanAcc = normalizeSlotAccountId(params.accountId)
    const key = makeMuteKey(params.platform, cleanAcc)
    const mode: PlatformMuteMode =
      params.mode === 'until_ts' && typeof params.untilMs === 'number' && Number.isFinite(params.untilMs)
        ? 'until_ts'
        : 'until_user_resumes'
    const iso = new Date(nowMs).toISOString()
    const rec: PlatformMuteRecord = {
      platform: params.platform,
      accountId: cleanAcc,
      slotKey: key,
      muted: true,
      mode,
      mutedAt: iso,
      mutedAtMs: nowMs,
      mutedUntilMs: mode === 'until_ts' ? Math.trunc(params.untilMs!) : null,
      reason: params.reason?.trim() || 'HR 指令静音该平台告警',
      mutedStopHash: params.mutedStopHash?.trim() || null,
      updatedAt: iso
    }
    this.cache.set(key, rec)
    await this.persist()
    return { ...rec }
  }

  async unmutePlatform(
    platform: PlatformId,
    accountId?: string | null
  ): Promise<{ existed: boolean; slotKey: string }> {
    this.ensureLoadedSync()
    const cleanAcc = normalizeSlotAccountId(accountId)
    const key = makeMuteKey(platform, cleanAcc)
    const existed = this.cache.delete(key)
    const wildcardDeleted = cleanAcc === DEFAULT_ACCOUNT_SLOT_ID ? this.cache.delete(`${platform}:*`) : false
    if (existed || wildcardDeleted) {
      await this.persist()
    }
    return { existed: existed || wildcardDeleted, slotKey: key }
  }

  private async persist(): Promise<void> {
    const slotsObj: Record<string, PlatformMuteRecord> = {}
    for (const [k, v] of this.cache.entries()) {
      slotsObj[k] = v
    }
    const doc: PlatformMuteFileSchema = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      slots: slotsObj
    }
    await atomicWriteJson0600(this.filePath, doc)
  }
}

export interface BlockerAckStoreOptions {
  workbenchDir: string
  ttlMs?: number
  now?: () => number
}

/**
 * Persistent delivered-blocker acknowledgment ledger (`.workbench/blocker-ack-state.json`, 7-day TTL).
 * Guarantees that DSH restarts silently absorb previously delivered identical `(slotKey, category, stopHash/holdAt)`
 * stops instead of re-escalating stale blockers to `@zp`.
 */
export class BlockerAckStore {
  private readonly filePath: string
  private readonly ttlMs: number
  private readonly now: () => number
  private cache: Map<string, BlockerAckRecord> = new Map()
  private loaded = false

  constructor(options: BlockerAckStoreOptions) {
    this.filePath = path.join(options.workbenchDir, BLOCKER_ACK_FILENAME)
    this.ttlMs = Math.max(60_000, options.ttlMs ?? DEFAULT_BLOCKER_ACK_TTL_MS)
    this.now = options.now ?? (() => Date.now())
  }

  getFilePath(): string {
    return this.filePath
  }

  private ensureLoadedSync(): void {
    if (this.loaded) return
    this.loaded = true
    const doc = readJsonFileSafeSync<BlockerAckFileSchema>(this.filePath)
    this.cache.clear()
    if (!doc || !doc.acks || typeof doc.acks !== 'object') return
    const nowMs = this.now()
    for (const [key, rec] of Object.entries(doc.acks)) {
      if (!rec || typeof rec !== 'object' || typeof rec.expiresAtMs !== 'number') continue
      if (rec.expiresAtMs <= nowMs) continue
      this.cache.set(key, rec)
    }
  }

  reloadSync(): void {
    this.loaded = false
    this.ensureLoadedSync()
  }

  static makeAckKey(slotKey: string, category: string, stopHash?: string | null, holdAt?: string | null): string {
    const cleanHash = typeof stopHash === 'string' && stopHash.trim() ? stopHash.trim().toLowerCase() : ''
    const cleanHold = typeof holdAt === 'string' && holdAt.trim() ? holdAt.trim() : ''
    const token = cleanHash || cleanHold || 'none'
    return `${slotKey}::${category}::${token}`
  }

  hasAckSync(slotKey: string, category: string, stopHash?: string | null, holdAt?: string | null): boolean {
    this.ensureLoadedSync()
    const nowMs = this.now()
    const key = BlockerAckStore.makeAckKey(slotKey, category, stopHash, holdAt)
    const rec = this.cache.get(key)
    if (!rec) return false
    if (rec.expiresAtMs <= nowMs) {
      this.cache.delete(key)
      return false
    }
    return true
  }

  hasAnyActiveAckForSlotSync(slotKey: string, nowMs = this.now()): BlockerAckRecord | null {
    this.ensureLoadedSync()
    let latest: BlockerAckRecord | null = null
    for (const rec of this.cache.values()) {
      if (rec.slotKey !== slotKey) continue
      if (rec.expiresAtMs <= nowMs) continue
      if (!latest || rec.ackedAtMs > latest.ackedAtMs) {
        latest = rec
      }
    }
    return latest ? { ...latest } : null
  }

  async recordAck(params: {
    slotKey: string
    category: string
    stopHash?: string | null
    holdAt?: string | null
  }): Promise<BlockerAckRecord> {
    this.ensureLoadedSync()
    const nowMs = this.now()
    const key = BlockerAckStore.makeAckKey(
      params.slotKey,
      params.category,
      params.stopHash,
      params.holdAt
    )
    const rec: BlockerAckRecord = {
      key,
      slotKey: params.slotKey,
      category: params.category,
      stopHash: params.stopHash?.trim() || null,
      holdAt: params.holdAt?.trim() || null,
      ackedAtMs: nowMs,
      expiresAtMs: nowMs + this.ttlMs
    }
    this.cache.set(key, rec)
    this.pruneExpiredInMemory(nowMs)
    await this.persist()
    return { ...rec }
  }

  async clearForSlot(slotKey: string, category?: string | null): Promise<number> {
    this.ensureLoadedSync()
    let removed = 0
    for (const [k, rec] of [...this.cache.entries()]) {
      if (rec.slotKey !== slotKey) continue
      if (category && rec.category !== category) continue
      this.cache.delete(k)
      removed += 1
    }
    if (removed > 0) {
      await this.persist()
    }
    return removed
  }

  private pruneExpiredInMemory(nowMs: number): void {
    for (const [k, rec] of [...this.cache.entries()]) {
      if (rec.expiresAtMs <= nowMs) {
        this.cache.delete(k)
      }
    }
  }

  private async persist(): Promise<void> {
    const acksObj: Record<string, BlockerAckRecord> = {}
    for (const [k, v] of this.cache.entries()) {
      acksObj[k] = v
    }
    const doc: BlockerAckFileSchema = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      acks: acksObj
    }
    await atomicWriteJson0600(this.filePath, doc)
  }
}

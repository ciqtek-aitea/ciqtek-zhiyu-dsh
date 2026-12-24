import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_RECRUITING_PLATFORMS,
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISPLAY_LABELS,
  PLATFORM_TO_BOT_HANDLE,
  isKnownPlatformId,
  makeChannelSlotKey,
  resolvePlatformFromBotHandle
} from '../../shared/channels.js'
import {
  extractSlotOrdinal,
  formatDedicatedBotDisplayName,
  generateDedicatedBotHandle
} from '../../shared/pinyin-slug.js'
import { neutralizeExternalTenantText } from '../../shared/tenant.js'
import type {
  AccountBotBindingRecord,
  AccountBotBindingsFile,
  AccountSlotBotSummary,
  ChannelSlotKey,
  PlatformId,
  RemoveAccountBotAction,
  ResolvedChannelAccountSlot
} from '../../shared/types.js'
import {
  atomicWriteJson0600,
  isInsideDirSync,
  parkSingleBotRecord,
  readParkedBotsFile,
  removeParkedBotEntry,
  resolveDefaultBotsJsonPath,
  type ParkedBotEntry
} from './bot-visibility-reconciler.js'
import type { ChannelSessionCoordinator } from './channel-coordinator.js'
import type { BotsDomainResolver, DshBotStoreRecord } from './commission-isolation.js'
import type { ConfigStore } from './config-store.js'

export const ACCOUNT_BOT_SCOPE_START = '<!-- RECRUITING_ACCOUNT_SCOPE:START -->'
export const ACCOUNT_BOT_SCOPE_END = '<!-- RECRUITING_ACCOUNT_SCOPE:END -->'

export const DEFAULT_DEDICATED_BOT_MODEL = Object.freeze({
  provider: 'cas',
  model: 'glm-5.3-flash',
  reasoningEffort: 'high'
})

const PLATFORM_DEFAULT_AVATAR_COLOR: Readonly<Record<PlatformId, string>> = Object.freeze({
  boss: '#06b6d4',
  zhilian: '#8b5cf6',
  liepin: '#f97316',
  '51job': '#10b981'
})

const PLATFORM_DEFAULT_SKILL_DIR: Readonly<Record<PlatformId, string>> = Object.freeze({
  boss: 'boss-cli-manual',
  zhilian: 'zhilian-cli-manual',
  liepin: 'liepin-cli-manual',
  '51job': '51job-cli-manual'
})

export interface AccountBotServiceOptions {
  readonly configStore: ConfigStore
  readonly coordinator: ChannelSessionCoordinator
  readonly domainResolver: BotsDomainResolver
  readonly dshHome?: string
  readonly profile?: string
  readonly botsJsonPath?: string
  readonly parkedBotsPath?: string
  readonly bindingsPath?: string
  readonly repoRoot?: string
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
  }
}

export interface ProvisionAccountBotResult {
  readonly ok: true
  readonly action: 'created' | 'restored' | 'existing'
  readonly platform: PlatformId
  readonly accountId: string
  readonly slotKey: ChannelSlotKey
  readonly bot: AccountSlotBotSummary
  readonly liveRefreshed: boolean
}

export interface BatchProvisionAccountBotsResult {
  readonly ok: boolean
  readonly created: ProvisionAccountBotResult[]
  readonly restored: ProvisionAccountBotResult[]
  readonly existing: ProvisionAccountBotResult[]
  readonly failed: Array<{
    platform: PlatformId
    accountId: string
    slotKey: ChannelSlotKey
    errorCode: string
    errorMessage: string
  }>
}

export interface RemoveAccountBotResult {
  readonly action: RemoveAccountBotAction | 'none'
  readonly botId?: string
  readonly handle?: string
  readonly liveDeleted?: boolean
}

export interface RealNameSyncResult {
  readonly updated: boolean
  readonly customNameLocked: boolean
  readonly previousName?: string
  readonly nextName?: string
  readonly handle?: string
}

interface PresetBotTemplate {
  name: string
  handle: string
  color: string
  bio: string
  persona: string
  skills: NonNullable<DshBotStoreRecord['skills']>
}

function normalizeHandle(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : ''
}

function resolveDefaultRepoRoot(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    // packages/dsh-plugin-recruiting/{src|dist}/host/services -> repo root (5 levels up)
    return path.resolve(here, '..', '..', '..', '..', '..')
  } catch {
    return process.cwd()
  }
}

function parseSkillMarkdown(rawText: string, fallbackName: string): {
  name: string
  description: string
  content: string
} {
  const src = String(rawText ?? '').replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src)
  const meta: Record<string, string> = {}
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line)
      if (!kv) continue
      meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2')
    }
  }
  const body = (match ? src.slice(match[0].length) : src).trim()
  return {
    name: meta.name || fallbackName,
    description: meta.description || '',
    content: body
  }
}

export function buildAccountScopePersonaBlock(input: {
  platform: PlatformId
  accountId: string
  displayName: string
  handle: string
}): string {
  const platformLabel = PLATFORM_DISPLAY_LABELS[input.platform]
  return [
    ACCOUNT_BOT_SCOPE_START,
    '【账号级硬绑定专属身份（代码级强制隔离，严禁越权）】',
    `- 你是「${platformLabel} · ${input.displayName}」的唯一专属寻聘专员（@${input.handle}），代码级永久硬锁定到唯一账号槽位：\`platform="${input.platform}"\`、\`accountId="${input.accountId}"\`。`,
    '- 调用任意 `recruit_channel_*` 工具时无需猜测账号（省略 `account` 自动路由本账号）；严禁传入其他平台或其他账号参数（宿主机直接硬拒 `BOT_ACCOUNT_SCOPE_VIOLATION`）。',
    '- 同平台不同账号在本机共享出口 IP，仍须严格遵守本账号单线串行与平台仿人类节拍；遇风控/验证码/掉登录立即 0 重试硬停并上报 `@zp`，绝不连坐同平台其他兄弟账号。',
    ACCOUNT_BOT_SCOPE_END
  ].join('\n')
}

export function injectAccountScopeIntoPersona(
  basePersona: string,
  scopeBlock: string
): string {
  const startIdx = basePersona.indexOf(ACCOUNT_BOT_SCOPE_START)
  const endIdx = basePersona.indexOf(ACCOUNT_BOT_SCOPE_END)
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = basePersona.slice(0, startIdx).trimEnd()
    const after = basePersona.slice(endIdx + ACCOUNT_BOT_SCOPE_END.length).trimStart()
    return [before, scopeBlock, after].filter(Boolean).join('\n\n')
  }
  const cleanBase = basePersona.trim()
  return cleanBase ? `${scopeBlock}\n\n${cleanBase}` : scopeBlock
}

export class AccountBotService {
  private readonly configStore: ConfigStore
  private readonly coordinator: ChannelSessionCoordinator
  private readonly domainResolver: BotsDomainResolver
  private readonly dshHome: string
  private readonly profile: string
  private readonly botsJsonPath: string
  private readonly parkedBotsPath: string
  private readonly bindingsPath: string
  private readonly repoRoot: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly logger?: AccountBotServiceOptions['logger']

  private readonly inFlightProvision = new Map<ChannelSlotKey, Promise<ProvisionAccountBotResult>>()
  private writeQueue: Promise<unknown> = Promise.resolve()
  private bindingsCache: { mtimeMs: number; data: AccountBotBindingsFile } | null = null
  private readonly lastObservedAccountName = new Map<ChannelSlotKey, string>()
  private coordinatorUnsubscribe: (() => void) | null = null

  constructor(options: AccountBotServiceOptions) {
    this.configStore = options.configStore
    this.coordinator = options.coordinator
    this.domainResolver = options.domainResolver
    this.dshHome = options.dshHome
      ? path.resolve(options.dshHome)
      : process.env.DSH_HOME?.trim()
        ? path.resolve(process.env.DSH_HOME.trim())
        : path.join(os.homedir(), '.dsh')
    this.profile = options.profile?.trim() || 'desktop'
    this.botsJsonPath = options.botsJsonPath
      ? path.resolve(options.botsJsonPath)
      : resolveDefaultBotsJsonPath(this.dshHome)
    this.parkedBotsPath = options.parkedBotsPath
      ? path.resolve(options.parkedBotsPath)
      : path.join(this.configStore.getWorkbenchDir(), 'parked-bots.json')
    this.bindingsPath = options.bindingsPath
      ? path.resolve(options.bindingsPath)
      : path.join(this.configStore.getWorkbenchDir(), 'account-bot-bindings.json')
    this.repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : resolveDefaultRepoRoot()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger

    this.attachCoordinatorRealNameSync()
  }

  getBindingsPath(): string {
    return this.bindingsPath
  }

  getBotsJsonPath(): string {
    return this.botsJsonPath
  }

  getParkedBotsPath(): string {
    return this.parkedBotsPath
  }

  dispose(): void {
    this.coordinatorUnsubscribe?.()
    this.coordinatorUnsubscribe = null
  }

  invalidateCache(): void {
    this.bindingsCache = null
    this.domainResolver.invalidate()
  }

  private attachCoordinatorRealNameSync(): void {
    this.coordinatorUnsubscribe = this.coordinator.subscribe((status) => {
      const cleanName = status.accountName?.trim() || ''
      if (!cleanName) return
      const slotKey =
        status.slotKey ?? makeChannelSlotKey(status.platform, status.slotId ?? DEFAULT_ACCOUNT_SLOT_ID)
      const prev = this.lastObservedAccountName.get(slotKey)
      if (prev === cleanName) return
      this.lastObservedAccountName.set(slotKey, cleanName)
      // Fire-and-forget serialized sync; never block coordinator state broadcast
      void this.syncAccountRealName(
        status.platform,
        status.slotId ?? DEFAULT_ACCOUNT_SLOT_ID,
        cleanName
      ).catch((err) => {
        this.logger?.warn?.(
          `[recruiting:account-bot] real-name sync failed for ${slotKey}: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    })
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task)
    this.writeQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  readBindingsSync(): AccountBotBindingsFile {
    try {
      const stat = fsSync.statSync(this.bindingsPath)
      if (this.bindingsCache && this.bindingsCache.mtimeMs === stat.mtimeMs) {
        return this.bindingsCache.data
      }
      const raw = fsSync.readFileSync(this.bindingsPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<AccountBotBindingsFile> | null
      const data: AccountBotBindingsFile = {
        schemaVersion: 1,
        updatedAt:
          typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
        bindings:
          parsed?.bindings && typeof parsed.bindings === 'object' && !Array.isArray(parsed.bindings)
            ? { ...parsed.bindings }
            : {},
        retiredHandles:
          parsed?.retiredHandles &&
          typeof parsed.retiredHandles === 'object' &&
          !Array.isArray(parsed.retiredHandles)
            ? { ...parsed.retiredHandles }
            : {}
      }
      this.bindingsCache = { mtimeMs: stat.mtimeMs, data }
      return data
    } catch {
      this.bindingsCache = null
      return {
        schemaVersion: 1,
        updatedAt: new Date(0).toISOString(),
        bindings: {},
        retiredHandles: {}
      }
    }
  }

  private async saveBindings(doc: AccountBotBindingsFile): Promise<void> {
    const next: AccountBotBindingsFile = {
      schemaVersion: 1,
      updatedAt: new Date(this.now()).toISOString(),
      bindings: doc.bindings,
      retiredHandles: doc.retiredHandles
    }
    await atomicWriteJson0600(this.bindingsPath, next)
    this.bindingsCache = null
    this.domainResolver.invalidate()
  }

  /**
   * Synchronous lookup for active binding by slotKey (explicit binding, with canonical primary fallback).
   */
  getBindingBySlotSync(
    platform: PlatformId,
    accountId: string
  ): AccountBotBindingRecord | null {
    const slotKey = makeChannelSlotKey(platform, accountId)
    const doc = this.readBindingsSync()
    const explicit = doc.bindings[slotKey]
    if (explicit && explicit.state === 'active') {
      return explicit
    }
    if (accountId === DEFAULT_ACCOUNT_SLOT_ID) {
      const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
      const liveBot = this.domainResolver
        .listBots()
        .find((b) => normalizeHandle(b.handle) === canonicalHandle)
      if (liveBot) {
        return {
          slotKey,
          platform,
          accountId: DEFAULT_ACCOUNT_SLOT_ID,
          botId: liveBot.id,
          handle: canonicalHandle,
          lastSyncedBotName: liveBot.name ?? null,
          lastKnownAccountName: null,
          customNameLocked: false,
          scopeMode: 'primary_compat',
          state: 'active',
          boundAt: new Date(liveBot.createdAt ?? 0).toISOString(),
          updatedAt: new Date(liveBot.updatedAt ?? 0).toISOString()
        }
      }
    }
    return null
  }

  /**
   * Synchronous lookup for active binding by DSH bot record (`botId` first, then `handle`).
   * Used on the hot path in `ctx.tools.guard`, `tools/pre-execute`, `domainResolver`,
   * `SpecialistBlockerWatcher`, and `RoundHygieneSupervisor`.
   */
  getBindingByBotSync(
    bot: Pick<DshBotStoreRecord, 'id' | 'handle' | 'name'> | null | undefined
  ): AccountBotBindingRecord | null {
    if (!bot) return null
    const doc = this.readBindingsSync()
    const cleanId = typeof bot.id === 'string' ? bot.id.trim() : ''
    const cleanHandle = normalizeHandle(bot.handle)

    for (const rec of Object.values(doc.bindings)) {
      if (rec.state !== 'active') continue
      if (cleanId && rec.botId === cleanId) return rec
      if (cleanHandle && normalizeHandle(rec.handle) === cleanHandle) return rec
    }

    // Canonical primary specialist bot fallback (e.g. `@boss`, `@zhilian`, `@liepin`, `@job51`)
    const canonicalPlat = resolvePlatformFromBotHandle(cleanHandle)
    if (canonicalPlat && cleanHandle === PLATFORM_TO_BOT_HANDLE[canonicalPlat]) {
      return {
        slotKey: makeChannelSlotKey(canonicalPlat, DEFAULT_ACCOUNT_SLOT_ID),
        platform: canonicalPlat,
        accountId: DEFAULT_ACCOUNT_SLOT_ID,
        botId: cleanId || `canonical-${canonicalPlat}`,
        handle: cleanHandle,
        lastSyncedBotName: bot.name ?? null,
        lastKnownAccountName: null,
        customNameLocked: false,
        scopeMode: 'primary_compat',
        state: 'active',
        boundAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString()
      }
    }

    return null
  }

  getBindingByHandleSync(handle: string | null | undefined): AccountBotBindingRecord | null {
    const clean = normalizeHandle(handle)
    if (!clean) return null
    return this.getBindingByBotSync({ id: '', handle: clean })
  }

  /**
   * Returns true if `bot` is a known bound account specialist bot (even if HR renamed it manually!).
   */
  isKnownDedicatedRecruitingBotSync(
    bot: Pick<DshBotStoreRecord, 'id' | 'handle'> | null | undefined
  ): boolean {
    if (!bot) return false
    const doc = this.readBindingsSync()
    const cleanId = typeof bot.id === 'string' ? bot.id.trim() : ''
    const cleanHandle = normalizeHandle(bot.handle)
    for (const rec of Object.values(doc.bindings)) {
      if (cleanId && rec.botId === cleanId) return true
      if (cleanHandle && normalizeHandle(rec.handle) === cleanHandle) return true
    }
    return false
  }

  hasActiveDedicatedBotForSlotSync(platform: PlatformId, accountId: string): boolean {
    if (accountId === DEFAULT_ACCOUNT_SLOT_ID) {
      return this.getBindingBySlotSync(platform, DEFAULT_ACCOUNT_SLOT_ID) !== null
    }
    const slotKey = makeChannelSlotKey(platform, accountId)
    const doc = this.readBindingsSync()
    const rec = doc.bindings[slotKey]
    return Boolean(rec && rec.state === 'active')
  }

  async listSlotBotSummaries(
    platformFilter?: PlatformId
  ): Promise<Map<ChannelSlotKey, AccountSlotBotSummary>> {
    const result = new Map<ChannelSlotKey, AccountSlotBotSummary>()
    const doc = this.readBindingsSync()
    const liveBots = this.readLiveBotsFromDisk()
    const liveById = new Map(liveBots.map((b) => [b.id, b]))
    const liveByHandle = new Map(liveBots.map((b) => [normalizeHandle(b.handle), b]))
    const parkedDoc = await readParkedBotsFile(this.parkedBotsPath).catch(() => ({
      schemaVersion: 2 as const,
      updatedAt: new Date(0).toISOString(),
      bots: {} as Record<string, ParkedBotEntry>
    }))

    const allSlots = platformFilter
      ? { [platformFilter]: await this.configStore.listPlatformAccountSlots(platformFilter) }
      : await this.configStore.listAllAccountSlots()

    for (const [platKey, slots] of Object.entries(allSlots)) {
      if (!isKnownPlatformId(platKey) || !Array.isArray(slots)) continue
      const platform = platKey
      for (const slot of slots) {
        const liveStatus = this.coordinator.getStatus(platform, slot.accountId)
        const explicit = doc.bindings[slot.slotKey]
        // P1-08: Strictly separate LIVE `activeAccountName` from historical `lastKnownAccountName`!
        // When live account is unconfirmed/offline, `activeAccountName` MUST remain `null` (never spoofed by history).
        const activeAccountName = liveStatus.accountName?.trim() || null
        const lastKnownAccountName = explicit?.lastKnownAccountName?.trim() || null
        const activeAccountId = liveStatus.accountId?.trim() || null
        const buildAccountSeparation = (botDisplayName: string) => ({
          botDisplayName,
          activeAccountName,
          lastKnownAccountName,
          activeAccountId,
          displayNameMatchesActiveAccount:
            activeAccountName && botDisplayName
              ? botDisplayName.includes(activeAccountName) ||
                activeAccountName.includes(botDisplayName)
              : null
        })
        if (explicit && explicit.state === 'active') {
          const live = liveById.get(explicit.botId) ?? liveByHandle.get(normalizeHandle(explicit.handle))
          if (live) {
            const drifted =
              explicit.lastSyncedBotName !== null &&
              Boolean(live.name?.trim()) &&
              live.name!.trim() !== explicit.lastSyncedBotName.trim()
            const botDisplayName =
              live.name?.trim() || explicit.lastSyncedBotName || `@${explicit.handle}`
            result.set(slot.slotKey, {
              botId: live.id,
              handle: normalizeHandle(live.handle) || explicit.handle,
              name: botDisplayName,
              status: 'bound',
              customNameLocked: explicit.customNameLocked || drifted,
              scopeMode: explicit.scopeMode,
              ...buildAccountSeparation(botDisplayName)
            })
            continue
          }
          const parked = parkedDoc.bots[normalizeHandle(explicit.handle)]
          if (parked) {
            const botDisplayName = String(
              parked.record.name ?? explicit.lastSyncedBotName ?? `@${explicit.handle}`
            )
            result.set(slot.slotKey, {
              botId: explicit.botId,
              handle: explicit.handle,
              name: botDisplayName,
              status: 'parked',
              customNameLocked: explicit.customNameLocked,
              scopeMode: explicit.scopeMode,
              ...buildAccountSeparation(botDisplayName)
            })
            continue
          }
        } else if (explicit && explicit.state === 'parked') {
          const parked = parkedDoc.bots[normalizeHandle(explicit.handle)]
          const botDisplayName = String(
            parked?.record.name ?? explicit.lastSyncedBotName ?? `@${explicit.handle}`
          )
          result.set(slot.slotKey, {
            botId: explicit.botId,
            handle: explicit.handle,
            name: botDisplayName,
            status: 'parked',
            customNameLocked: explicit.customNameLocked,
            scopeMode: explicit.scopeMode,
            ...buildAccountSeparation(botDisplayName)
          })
          continue
        }

        // Default primary slot fallback via canonical handle (`@boss`, `@zhilian`, `@liepin`, `@job51`)
        if (slot.accountId === DEFAULT_ACCOUNT_SLOT_ID) {
          const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
          const live = liveByHandle.get(canonicalHandle)
          if (live) {
            const botDisplayName =
              live.name?.trim() || `${PLATFORM_DISPLAY_LABELS[platform]}寻聘专员`
            result.set(slot.slotKey, {
              botId: live.id,
              handle: canonicalHandle,
              name: botDisplayName,
              status: 'bound',
              customNameLocked: false,
              scopeMode: 'primary_compat',
              ...buildAccountSeparation(botDisplayName)
            })
            continue
          }
          const parked = parkedDoc.bots[canonicalHandle]
          if (parked) {
            const botDisplayName = String(
              parked.record.name ?? `${PLATFORM_DISPLAY_LABELS[platform]}寻聘专员`
            )
            result.set(slot.slotKey, {
              botId: String(parked.record.id ?? `parked-${canonicalHandle}`),
              handle: canonicalHandle,
              name: botDisplayName,
              status: 'parked',
              customNameLocked: false,
              scopeMode: 'primary_compat',
              ...buildAccountSeparation(botDisplayName)
            })
            continue
          }
        }
      }
    }

    return result
  }

  /**
   * Idempotently provisions (or restores) the dedicated Bot for `(platform, accountId)`.
   * Concurrent calls for the same `slotKey` coalesce on a single in-flight Promise.
   */
  async provisionBotForAccount(input: {
    platform: PlatformId
    accountId: string
    forceRestore?: boolean
  }): Promise<ProvisionAccountBotResult> {
    const slotKey = makeChannelSlotKey(input.platform, input.accountId)
    const inflight = this.inFlightProvision.get(slotKey)
    if (inflight) {
      return inflight
    }
    const promise = this.enqueueWrite(() => this.provisionBotForAccountInternal(input))
    this.inFlightProvision.set(slotKey, promise)
    try {
      return await promise
    } finally {
      if (this.inFlightProvision.get(slotKey) === promise) {
        this.inFlightProvision.delete(slotKey)
      }
    }
  }

  async provisionAllUnboundSecondaryBots(
    platformFilter?: PlatformId
  ): Promise<BatchProvisionAccountBotsResult> {
    const targetPlatforms: readonly PlatformId[] = platformFilter
      ? [platformFilter]
      : ALL_RECRUITING_PLATFORMS.filter((p) => !this.configStore.isPlatformDisabledSync(p))

    const created: ProvisionAccountBotResult[] = []
    const restored: ProvisionAccountBotResult[] = []
    const existing: ProvisionAccountBotResult[] = []
    const failed: BatchProvisionAccountBotsResult['failed'] = []

    for (const platform of targetPlatforms) {
      if (this.configStore.isPlatformDisabledSync(platform)) continue
      const slots = await this.configStore.listPlatformAccountSlots(platform)
      const secondarySlots = slots.filter((s) => s.accountId !== DEFAULT_ACCOUNT_SLOT_ID)
      for (const slot of secondarySlots) {
        try {
          const res = await this.provisionBotForAccount({
            platform,
            accountId: slot.accountId
          })
          if (res.action === 'created') created.push(res)
          else if (res.action === 'restored') restored.push(res)
          else existing.push(res)
        } catch (err) {
          const errObj = err as Error & { code?: string }
          failed.push({
            platform,
            accountId: slot.accountId,
            slotKey: slot.slotKey,
            errorCode: errObj.code || 'BOT_PROVISION_FAILED',
            errorMessage: errObj.message || '创建专属 Bot 失败'
          })
        }
      }
    }

    return {
      ok: failed.length === 0,
      created,
      restored,
      existing,
      failed
    }
  }

  async handleAccountRemoved(
    platform: PlatformId,
    accountId: string,
    botAction: RemoveAccountBotAction = 'park'
  ): Promise<RemoveAccountBotResult> {
    return this.enqueueWrite(async () => {
      const slotKey = makeChannelSlotKey(platform, accountId)
      const doc = this.readBindingsSync()
      const binding = doc.bindings[slotKey]
      if (!binding || binding.state === 'deleted') {
        return { action: 'none' }
      }

      const nowIso = new Date(this.now()).toISOString()

      if (botAction === 'delete') {
        const liveDeleted = await this.deleteBotLiveOrOffline(binding.botId, binding.handle)
        await removeParkedBotEntry({
          parkedBotsPath: this.parkedBotsPath,
          handle: binding.handle,
          now: () => nowIso
        }).catch(() => undefined)

        doc.retiredHandles[normalizeHandle(binding.handle)] = {
          slotKey,
          platform,
          accountId,
          botId: binding.botId,
          retiredAt: nowIso
        }
        doc.bindings[slotKey] = {
          ...binding,
          state: 'deleted',
          deletedAt: nowIso,
          updatedAt: nowIso
        }
        await this.saveBindings(doc)
        return {
          action: 'delete',
          botId: binding.botId,
          handle: binding.handle,
          liveDeleted
        }
      }

      // Default: soft park (`park`) — NEVER call destructive `/__dsh_bots/delete`!
      // Write parked-bots.json FIRST, then remove from bots.json (version += 1)
      await parkSingleBotRecord({
        botsJsonPath: this.botsJsonPath,
        parkedBotsPath: this.parkedBotsPath,
        platform,
        accountId,
        handle: binding.handle,
        botId: binding.botId,
        reason: 'account_removed',
        now: () => nowIso
      })

      doc.bindings[slotKey] = {
        ...binding,
        state: 'parked',
        parkedAt: nowIso,
        updatedAt: nowIso
      }
      await this.saveBindings(doc)
      return {
        action: 'park',
        botId: binding.botId,
        handle: binding.handle
      }
    })
  }

  /**
   * Synchronizes display name when QR login reveals a real `accountName` (or when a secondary slot
   * label changes before login). Respects manual HR renames via `lastSyncedBotName` drift detection.
   */
  async syncAccountRealName(
    platform: PlatformId,
    accountId: string,
    accountName: string | null,
    options: { labelOverride?: string | null } = {}
  ): Promise<RealNameSyncResult> {
    return this.enqueueWrite(async () => {
      const slotKey = makeChannelSlotKey(platform, accountId)
      const slots = await this.configStore.listPlatformAccountSlots(platform)
      const slot = slots.find((s) => s.accountId === accountId)
      if (!slot) {
        return { updated: false, customNameLocked: false }
      }

      const doc = this.readBindingsSync()
      let binding = doc.bindings[slotKey]

      // For primary slot in multi-account mode, auto-adopt canonical bot into bindings
      // P1-08: Unknown-origin existing primary Bot names are locked by default so first auto-sync
      // NEVER overwrites a human custom name (only standard placeholder names may auto-sync).
      if (!binding && accountId === DEFAULT_ACCOUNT_SLOT_ID && slots.length >= 2) {
        const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
        const livePrimary = this.readLiveBotsFromDisk().find(
          (b) => normalizeHandle(b.handle) === canonicalHandle
        )
        if (livePrimary) {
          const nowIso = new Date(this.now()).toISOString()
          const existingPrimaryName = (livePrimary.name ?? '').trim()
          const platformLabel = PLATFORM_DISPLAY_LABELS[platform]
          const shortPrefix =
            platform === 'boss'
              ? 'BOSS'
              : platform === 'zhilian'
                ? '智联'
                : platform === 'liepin'
                  ? '猎聘'
                  : '51job'
          const knownAutoPlaceholders = new Set<string>([
            '',
            `${shortPrefix}专员`,
            `${shortPrefix}寻聘专员`,
            `${platformLabel}专员`,
            `${platformLabel}寻聘专员`,
            `${shortPrefix}·主号`,
            `@${canonicalHandle}`
          ])
          const isUnknownOriginCustomName =
            existingPrimaryName.length > 0 && !knownAutoPlaceholders.has(existingPrimaryName)
          binding = {
            slotKey,
            platform,
            accountId: DEFAULT_ACCOUNT_SLOT_ID,
            botId: livePrimary.id,
            handle: canonicalHandle,
            lastSyncedBotName: existingPrimaryName || null,
            lastKnownAccountName: (accountName ?? '').trim() || null,
            customNameLocked: isUnknownOriginCustomName,
            scopeMode: 'primary_compat',
            state: 'active',
            boundAt: nowIso,
            updatedAt: nowIso
          }
          doc.bindings[slotKey] = binding
          await this.saveBindings(doc)
        }
      }

      if (!binding || binding.state !== 'active') {
        return { updated: false, customNameLocked: false }
      }

      const liveBots = this.readLiveBotsFromDisk()
      const liveBot = liveBots.find(
        (b) => b.id === binding!.botId || normalizeHandle(b.handle) === normalizeHandle(binding!.handle)
      )
      if (!liveBot) {
        return { updated: false, customNameLocked: binding.customNameLocked, handle: binding.handle }
      }

      // Detect HR manual rename in DSH UI via `lastSyncedBotName` drift (or locked custom name)
      const liveName = (liveBot.name ?? '').trim()
      const cleanAccountNameForLock = (accountName ?? '').trim() || null
      if (
        binding.customNameLocked ||
        (binding.lastSyncedBotName !== null &&
          liveName.length > 0 &&
          liveName !== binding.lastSyncedBotName.trim())
      ) {
        const shouldSaveBinding =
          !binding.customNameLocked ||
          (cleanAccountNameForLock !== null &&
            cleanAccountNameForLock !== binding.lastKnownAccountName)
        if (shouldSaveBinding) {
          doc.bindings[slotKey] = {
            ...binding,
            customNameLocked: true,
            ...(cleanAccountNameForLock !== null
              ? { lastKnownAccountName: cleanAccountNameForLock }
              : {}),
            updatedAt: new Date(this.now()).toISOString()
          }
          await this.saveBindings(doc)
        }
        return {
          updated: false,
          customNameLocked: true,
          previousName: liveName,
          nextName: liveName,
          handle: binding.handle
        }
      }

      const cleanAccountName = (accountName ?? '').trim() || null
      const effectiveLabel = (options.labelOverride ?? slot.label ?? '').trim()

      // Collect sibling active display names on the same platform for `#2` disambiguation
      const siblingNames = this.collectPlatformSiblingDisplayNames(
        platform,
        slotKey,
        doc,
        liveBots
      )

      const nextDisplayName = formatDedicatedBotDisplayName({
        platform,
        accountId,
        accountName: cleanAccountName,
        label: effectiveLabel,
        labelCustomized: slot.labelCustomized,
        ordinal: extractSlotOrdinal(accountId, slots.findIndex((s) => s.accountId === accountId) + 1),
        totalSlotsOnPlatform: slots.length,
        existingDisplayNames: siblingNames,
        existingPrimaryName: accountId === DEFAULT_ACCOUNT_SLOT_ID ? liveName : undefined
      })

      if (nextDisplayName === liveName && cleanAccountName === binding.lastKnownAccountName) {
        return {
          updated: false,
          customNameLocked: false,
          previousName: liveName,
          nextName: liveName,
          handle: binding.handle
        }
      }

      const nextPersona =
        accountId !== DEFAULT_ACCOUNT_SLOT_ID
          ? injectAccountScopeIntoPersona(
              String(liveBot.persona ?? ''),
              buildAccountScopePersonaBlock({
                platform,
                accountId,
                displayName: cleanAccountName || effectiveLabel || accountId,
                handle: binding.handle
              })
            )
          : liveBot.persona

      const saved = await this.saveBotLiveOrOffline({
        ...liveBot,
        id: liveBot.id,
        name: nextDisplayName,
        handle: binding.handle, // Handle is strictly IMMUTABLE after creation!
        ...(nextPersona !== undefined ? { persona: nextPersona } : {})
      })

      doc.bindings[slotKey] = {
        ...binding,
        botId: saved.id,
        lastSyncedBotName: saved.name || nextDisplayName,
        lastKnownAccountName: cleanAccountName ?? binding.lastKnownAccountName,
        updatedAt: new Date(this.now()).toISOString()
      }
      await this.saveBindings(doc)

      return {
        updated: saved.name !== liveName,
        customNameLocked: false,
        previousName: liveName,
        nextName: saved.name || nextDisplayName,
        handle: binding.handle
      }
    })
  }

  private async provisionBotForAccountInternal(input: {
    platform: PlatformId
    accountId: string
    forceRestore?: boolean
  }): Promise<ProvisionAccountBotResult> {
    const { platform, accountId } = input
    const slotKey = makeChannelSlotKey(platform, accountId)

    const slots = await this.configStore.listPlatformAccountSlots(platform)
    const slotIdx = slots.findIndex((s) => s.accountId === accountId)
    const slot: ResolvedChannelAccountSlot | undefined = slots[slotIdx]
    if (!slot) {
      const err = new Error(`ACCOUNT_NOT_FOUND: 未找到账号槽位 ${slotKey}`) as Error & { code?: string }
      err.code = 'ACCOUNT_NOT_FOUND'
      throw err
    }

    const doc = this.readBindingsSync()
    const liveBots = this.readLiveBotsFromDisk()
    const existingBinding = doc.bindings[slotKey]
    const status = this.coordinator.getStatus(platform, accountId)
    const realAccountName = status.accountName?.trim() || null
    const nowIso = new Date(this.now()).toISOString()

    // 1. Idempotent fast path: already active & present in bots.json
    if (existingBinding && existingBinding.state === 'active') {
      const liveMatch = liveBots.find(
        (b) =>
          b.id === existingBinding.botId ||
          normalizeHandle(b.handle) === normalizeHandle(existingBinding.handle)
      )
      if (liveMatch) {
        return {
          ok: true,
          action: 'existing',
          platform,
          accountId,
          slotKey,
          bot: {
            botId: liveMatch.id,
            handle: normalizeHandle(liveMatch.handle) || existingBinding.handle,
            name: liveMatch.name?.trim() || existingBinding.lastSyncedBotName || `@${existingBinding.handle}`,
            status: 'bound',
            customNameLocked: existingBinding.customNameLocked,
            scopeMode: existingBinding.scopeMode
          },
          liveRefreshed: false
        }
      }
    }

    // 2. Restore path: same slotKey was previously soft-parked -> restore losslessly!
    if (existingBinding && existingBinding.state === 'parked') {
      const parkedDoc = await readParkedBotsFile(this.parkedBotsPath)
      const parkedEntry = parkedDoc.bots[normalizeHandle(existingBinding.handle)]
      if (parkedEntry?.record) {
        const siblingNames = this.collectPlatformSiblingDisplayNames(platform, slotKey, doc, liveBots)
        const desiredName = existingBinding.customNameLocked
          ? String(parkedEntry.record.name ?? existingBinding.lastSyncedBotName ?? `@${existingBinding.handle}`)
          : formatDedicatedBotDisplayName({
              platform,
              accountId,
              accountName: realAccountName,
              label: slot.label,
              labelCustomized: slot.labelCustomized,
              ordinal: extractSlotOrdinal(accountId, slotIdx + 1),
              totalSlotsOnPlatform: slots.length,
              existingDisplayNames: siblingNames
            })
        const restoredPayload: DshBotStoreRecord = {
          ...(parkedEntry.record as unknown as DshBotStoreRecord),
          id: existingBinding.botId,
          handle: existingBinding.handle,
          name: desiredName,
          role: 'bot',
          autoApprove: true
        }
        const saved = await this.saveBotLiveOrOffline(restoredPayload)
        await removeParkedBotEntry({
          parkedBotsPath: this.parkedBotsPath,
          handle: existingBinding.handle,
          now: () => nowIso
        }).catch(() => undefined)

        doc.bindings[slotKey] = {
          ...existingBinding,
          botId: saved.id,
          lastSyncedBotName: existingBinding.customNameLocked ? existingBinding.lastSyncedBotName : saved.name,
          lastKnownAccountName: realAccountName ?? existingBinding.lastKnownAccountName,
          state: 'active',
          parkedAt: null,
          updatedAt: nowIso
        }
        await this.saveBindings(doc)
        return {
          ok: true,
          action: 'restored',
          platform,
          accountId,
          slotKey,
          bot: {
            botId: saved.id,
            handle: existingBinding.handle,
            name: saved.name,
            status: 'bound',
            customNameLocked: existingBinding.customNameLocked,
            scopeMode: existingBinding.scopeMode
          },
          liveRefreshed: saved.liveRefreshed
        }
      }
    }

    // 3. Create new dedicated Bot (cloning primary specialist template + model inheritance)
    const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
    const primaryBot = liveBots.find((b) => normalizeHandle(b.handle) === canonicalHandle) ?? null

    // If provisioning `default` itself and primaryBot already exists, adopt it cleanly
    if (accountId === DEFAULT_ACCOUNT_SLOT_ID && primaryBot) {
      const siblingNames = this.collectPlatformSiblingDisplayNames(platform, slotKey, doc, liveBots)
      const displayName = formatDedicatedBotDisplayName({
        platform,
        accountId,
        accountName: realAccountName,
        label: slot.label,
        labelCustomized: slot.labelCustomized,
        ordinal: 1,
        totalSlotsOnPlatform: slots.length,
        existingDisplayNames: siblingNames,
        existingPrimaryName: primaryBot.name
      })
      doc.bindings[slotKey] = {
        slotKey,
        platform,
        accountId,
        botId: primaryBot.id,
        handle: canonicalHandle,
        lastSyncedBotName: primaryBot.name ?? displayName,
        lastKnownAccountName: realAccountName,
        customNameLocked: false,
        scopeMode: 'primary_compat',
        state: 'active',
        boundAt: nowIso,
        updatedAt: nowIso
      }
      await this.saveBindings(doc)
      return {
        ok: true,
        action: 'existing',
        platform,
        accountId,
        slotKey,
        bot: {
          botId: primaryBot.id,
          handle: canonicalHandle,
          name: primaryBot.name?.trim() || displayName,
          status: 'bound',
          customNameLocked: false,
          scopeMode: 'primary_compat'
        },
        liveRefreshed: false
      }
    }

    const parkedDoc = await readParkedBotsFile(this.parkedBotsPath)
    const occupiedHandles = this.collectOccupiedHandles(liveBots, parkedDoc.bots, doc)
    const ordinal = extractSlotOrdinal(accountId, slotIdx + 1)

    const generatedHandle = generateDedicatedBotHandle({
      platform,
      accountId,
      accountName: realAccountName,
      label: slot.label,
      ordinal,
      occupiedHandles
    })

    const siblingNames = this.collectPlatformSiblingDisplayNames(platform, slotKey, doc, liveBots)
    const displayName = formatDedicatedBotDisplayName({
      platform,
      accountId,
      accountName: realAccountName,
      label: slot.label,
      labelCustomized: slot.labelCustomized,
      ordinal,
      totalSlotsOnPlatform: slots.length,
      existingDisplayNames: siblingNames
    })

    const template = this.loadPlatformSpecialistTemplate(platform, primaryBot)
    const scopeBlock = buildAccountScopePersonaBlock({
      platform,
      accountId,
      displayName: realAccountName || slot.label || accountId,
      handle: generatedHandle
    })
    const persona =
      accountId === DEFAULT_ACCOUNT_SLOT_ID
        ? template.persona
        : injectAccountScopeIntoPersona(template.persona, scopeBlock)

    const inheritedModel =
      primaryBot?.model !== undefined && primaryBot.model !== null
        ? primaryBot.model
        : this.configStore.isExternalTenantSync()
          ? null
          : { ...DEFAULT_DEDICATED_BOT_MODEL }
    const inheritedTeam =
      typeof primaryBot?.team === 'string' && primaryBot.team.trim().length > 0
        ? primaryBot.team.trim()
        : 'team'
    const inheritedAvatar = primaryBot?.avatar
      ? { ...primaryBot.avatar }
      : { kind: 'initials', color: template.color }

    const newBotPayload: DshBotStoreRecord = {
      id: '',
      name: displayName,
      handle: generatedHandle,
      role: 'bot',
      team: inheritedTeam,
      avatar: inheritedAvatar,
      bio: `${PLATFORM_DISPLAY_LABELS[platform]}（${realAccountName || slot.label || accountId}）专属寻聘专员，代码级硬锁定 ${slotKey}。`,
      persona,
      skills: template.skills.map((s) => ({ ...s })),
      connections: [],
      apps: [],
      tools: primaryBot?.tools ? structuredClone(primaryBot.tools) : [],
      model: inheritedModel,
      autoApprove: true
    }

    const saved = await this.saveBotLiveOrOffline(newBotPayload)

    const scopeMode = accountId === DEFAULT_ACCOUNT_SLOT_ID ? 'primary_compat' : 'strict'
    doc.bindings[slotKey] = {
      slotKey,
      platform,
      accountId,
      botId: saved.id,
      handle: saved.handle || generatedHandle,
      lastSyncedBotName: saved.name || displayName,
      lastKnownAccountName: realAccountName,
      customNameLocked: false,
      scopeMode,
      state: 'active',
      boundAt: nowIso,
      updatedAt: nowIso
    }

    // When entering multi-account mode (>=2 slots), also adopt primary bot & sync its display name if real name known
    if (accountId !== DEFAULT_ACCOUNT_SLOT_ID && slots.length >= 2 && primaryBot) {
      const primaryKey = makeChannelSlotKey(platform, DEFAULT_ACCOUNT_SLOT_ID)
      const primaryStatus = this.coordinator.getStatus(platform, DEFAULT_ACCOUNT_SLOT_ID)
      const primaryRealName = primaryStatus.accountName?.trim() || null
      if (!doc.bindings[primaryKey]) {
        doc.bindings[primaryKey] = {
          slotKey: primaryKey,
          platform,
          accountId: DEFAULT_ACCOUNT_SLOT_ID,
          botId: primaryBot.id,
          handle: canonicalHandle,
          lastSyncedBotName: primaryBot.name ?? null,
          lastKnownAccountName: primaryRealName,
          customNameLocked: false,
          scopeMode: 'primary_compat',
          state: 'active',
          boundAt: nowIso,
          updatedAt: nowIso
        }
      }
      const primaryBinding = doc.bindings[primaryKey]
      if (primaryRealName && primaryBinding && !primaryBinding.customNameLocked) {
        const primaryNextName = formatDedicatedBotDisplayName({
          platform,
          accountId: DEFAULT_ACCOUNT_SLOT_ID,
          accountName: primaryRealName,
          label: slots.find((s) => s.accountId === DEFAULT_ACCOUNT_SLOT_ID)?.label,
          ordinal: 1,
          totalSlotsOnPlatform: slots.length,
          existingDisplayNames: new Set([saved.name || displayName])
        })
        if (primaryNextName && primaryNextName !== (primaryBot.name ?? '').trim()) {
          const updatedPrimary = await this.saveBotLiveOrOffline({
            ...primaryBot,
            id: primaryBot.id,
            name: primaryNextName,
            handle: canonicalHandle
          }).catch(() => null)
          if (updatedPrimary) {
            doc.bindings[primaryKey] = {
              ...primaryBinding,
              lastSyncedBotName: updatedPrimary.name,
              lastKnownAccountName: primaryRealName,
              updatedAt: nowIso
            }
          }
        }
      }
    }

    await this.saveBindings(doc)

    return {
      ok: true,
      action: 'created',
      platform,
      accountId,
      slotKey,
      bot: {
        botId: saved.id,
        handle: saved.handle || generatedHandle,
        name: saved.name || displayName,
        status: 'bound',
        customNameLocked: false,
        scopeMode
      },
      liveRefreshed: saved.liveRefreshed
    }
  }

  private collectOccupiedHandles(
    liveBots: readonly DshBotStoreRecord[],
    parkedBots: Record<string, { handle?: string }>,
    bindingsDoc: AccountBotBindingsFile
  ): Set<string> {
    const occupied = new Set<string>(['zp', 'beisen', 'xs', 'commission', 'boss', 'zhilian', 'liepin', 'job51'])
    for (const bot of liveBots) {
      const h = normalizeHandle(bot.handle)
      if (h) occupied.add(h)
    }
    for (const [k, entry] of Object.entries(parkedBots)) {
      const h = normalizeHandle(entry?.handle ?? k)
      if (h) occupied.add(h)
    }
    for (const rec of Object.values(bindingsDoc.bindings)) {
      const h = normalizeHandle(rec.handle)
      if (h) occupied.add(h)
    }
    for (const retired of Object.keys(bindingsDoc.retiredHandles)) {
      const h = normalizeHandle(retired)
      if (h) occupied.add(h)
    }
    return occupied
  }

  private collectPlatformSiblingDisplayNames(
    platform: PlatformId,
    excludeSlotKey: ChannelSlotKey,
    doc: AccountBotBindingsFile,
    liveBots: readonly DshBotStoreRecord[]
  ): Set<string> {
    const names = new Set<string>()
    const liveById = new Map(liveBots.map((b) => [b.id, b]))
    for (const rec of Object.values(doc.bindings)) {
      if (rec.platform !== platform || rec.slotKey === excludeSlotKey || rec.state !== 'active') continue
      const live = liveById.get(rec.botId)
      const n = (live?.name ?? rec.lastSyncedBotName ?? '').trim()
      if (n) names.add(n)
    }
    return names
  }

  private loadPlatformSpecialistTemplate(
    platform: PlatformId,
    primaryBot: DshBotStoreRecord | null
  ): PresetBotTemplate {
    const canonicalHandle = PLATFORM_TO_BOT_HANDLE[platform]
    const fallbackColor = PLATFORM_DEFAULT_AVATAR_COLOR[platform]

    // Try loading presets/bots-team.json + SKILL.md for canonical rules & skills
    const isExternalTenant = this.configStore.isExternalTenantSync()
    const enableCommission = this.configStore.getEnableCommissionSync()
    const enableBeisen = this.configStore.getEnableBeisenSync()
    const tenantBrandName = this.configStore.getTenantBrandNameSync()
    const needsNeutralize = isExternalTenant || !enableCommission || !enableBeisen
    const fallbackBrand = isExternalTenant ? tenantBrandName : '国仪量子'
    let presetBio = `${PLATFORM_DISPLAY_LABELS[platform]}专职寻聘专员`
    let presetPersona = `你是${fallbackBrand}「${PLATFORM_DISPLAY_LABELS[platform]}寻聘专员」，只负责 ${platform} 平台寻聘任务，向 @zp 汇报。`
    let presetColor = fallbackColor
    const presetSkills: NonNullable<DshBotStoreRecord['skills']> = []

    const presetPath = path.join(this.repoRoot, 'presets', 'bots-team.json')
    try {
      if (fsSync.existsSync(presetPath)) {
        const parsed = JSON.parse(fsSync.readFileSync(presetPath, 'utf8')) as {
          commonRules?: string
          specialists?: Array<{
            handle?: string
            name?: string
            color?: string
            bio?: string
            specificRules?: string
            skipCommonRules?: boolean
            skillDirs?: string[]
          }>
        }
        const sp = (parsed.specialists ?? []).find(
          (item) => normalizeHandle(item.handle) === canonicalHandle
        )
        if (sp) {
          presetColor = sp.color || fallbackColor
          presetBio = sp.bio || presetBio
          presetPersona = sp.skipCommonRules
            ? String(sp.specificRules ?? presetPersona)
            : [sp.specificRules, parsed.commonRules].filter(Boolean).join('\n\n')
          const skillDirs = Array.isArray(sp.skillDirs) ? sp.skillDirs : [PLATFORM_DEFAULT_SKILL_DIR[platform]]
          for (const dirName of skillDirs) {
            const skillPath = path.join(this.repoRoot, 'presets', 'skills', dirName, 'SKILL.md')
            if (!fsSync.existsSync(skillPath)) continue
            const sk = parseSkillMarkdown(fsSync.readFileSync(skillPath, 'utf8'), dirName)
            presetSkills.push({
              id: `preset-${sk.name}`,
              name: sk.name,
              source: 'own',
              description: sk.description,
              content: sk.content,
              enabled: true
            })
          }
        }
      }
    } catch {
      // Non-fatal fallback
    }

    const sanitize = (raw: string): string =>
      needsNeutralize
        ? neutralizeExternalTenantText(raw, {
            brandName: tenantBrandName,
            enableCommission,
            enableBeisen
          })
        : raw

    const effectiveSkills = (
      Array.isArray(primaryBot?.skills) && primaryBot.skills.length > 0
        ? primaryBot.skills.map((s) => ({ ...s }))
        : presetSkills
    ).map((s) =>
      needsNeutralize
        ? {
            ...s,
            ...(typeof s.description === 'string' ? { description: sanitize(s.description) } : {}),
            ...(typeof s.content === 'string' ? { content: sanitize(s.content) } : {})
          }
        : s
    )
    const effectivePersona = sanitize(
      typeof primaryBot?.persona === 'string' && primaryBot.persona.trim().length > 0
        ? primaryBot.persona
        : presetPersona
    )

    return {
      name: primaryBot?.name || `${PLATFORM_DISPLAY_LABELS[platform]}寻聘专员`,
      handle: canonicalHandle,
      color: presetColor,
      bio: sanitize(primaryBot?.bio || presetBio),
      persona: effectivePersona,
      skills: effectiveSkills
    }
  }

  private readLiveBotsFromDisk(): DshBotStoreRecord[] {
    try {
      const raw = fsSync.readFileSync(this.botsJsonPath, 'utf8')
      const parsed = JSON.parse(raw) as { bots?: DshBotStoreRecord[] }
      return Array.isArray(parsed?.bots) ? parsed.bots : []
    } catch {
      return []
    }
  }

  private readBotsLoopbackAuth(): { baseUrl: string; token: string } | null {
    const candidates = [
      path.join(path.dirname(this.botsJsonPath), 'mobile.json'),
      path.join(this.dshHome, 'cache', 'bots', 'mobile.json'),
      path.join(this.dshHome, 'profiles', this.profile, 'cache', 'bots', 'mobile.json')
    ]
    const seen = new Set<string>()
    for (const p of candidates) {
      const abs = path.resolve(p)
      if (seen.has(abs)) continue
      seen.add(abs)
      if (!fsSync.existsSync(abs)) continue
      try {
        const cfg = JSON.parse(fsSync.readFileSync(abs, 'utf8')) as {
          off?: boolean
          port?: number
          token?: string
        }
        if (!cfg.off && cfg.port && cfg.token) {
          return {
            baseUrl: `http://127.0.0.1:${cfg.port}/__dsh_bots`,
            token: cfg.token
          }
        }
      } catch {
        // continue
      }
    }
    return null
  }

  private async botsLoopbackPost(
    apiPath: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> {
    const auth = this.readBotsLoopbackAuth()
    if (!auth) return null
    try {
      const res = await this.fetchImpl(`${auth.baseUrl}${apiPath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${auth.token}`,
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      })
      if (!res.ok) return null
      const parsed = (await res.json()) as Record<string, unknown>
      if (parsed?.ok === false) return null
      return parsed
    } catch {
      return null
    }
  }

  private async saveBotLiveOrOffline(
    payload: DshBotStoreRecord
  ): Promise<{ id: string; handle: string; name: string; liveRefreshed: boolean }> {
    const reqBot: Record<string, unknown> = {
      ...(payload.id ? { id: payload.id } : {}),
      name: payload.name,
      handle: payload.handle,
      role: payload.role || 'bot',
      team: payload.team ?? 'team',
      ...(payload.avatar ? { avatar: payload.avatar } : {}),
      ...(payload.bio !== undefined ? { bio: payload.bio } : {}),
      ...(payload.persona !== undefined ? { persona: payload.persona } : {}),
      ...(Array.isArray(payload.skills) ? { skills: payload.skills } : {}),
      ...(Array.isArray(payload.connections) ? { connections: payload.connections } : {}),
      ...(Array.isArray(payload.apps) ? { apps: payload.apps } : {}),
      ...(payload.tools !== undefined ? { tools: payload.tools } : {}),
      ...(payload.model !== undefined ? { model: payload.model } : {}),
      autoApprove: payload.autoApprove ?? true
    }

    const liveRes = await this.botsLoopbackPost('/save', { bot: reqBot })
    if (liveRes?.ok && liveRes.bot && typeof liveRes.bot === 'object') {
      const savedBot = liveRes.bot as Record<string, unknown>
      const savedId = typeof savedBot.id === 'string' && savedBot.id ? savedBot.id : payload.id || `bot-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      const savedHandle = normalizeHandle(savedBot.handle) || normalizeHandle(payload.handle)
      const savedName = typeof savedBot.name === 'string' && savedBot.name ? savedBot.name : String(payload.name ?? '')
      this.domainResolver.invalidate()
      return { id: savedId, handle: savedHandle, name: savedName, liveRefreshed: true }
    }

    // Offline / unit-test fallback: atomic 0600 update to bots.json (`version += 1`)
    if (process.env.VITEST === 'true' && !isInsideDirSync(this.botsJsonPath, os.tmpdir())) {
      const err = new Error('BOTS_JSON_VITEST_NON_TMP_GUARD: 拒绝在测试环境下写入非临时目录 bots.json') as Error & {
        code?: string
      }
      err.code = 'BOTS_JSON_VITEST_NON_TMP_GUARD'
      throw err
    }

    let doc: { version: number; bots: DshBotStoreRecord[]; [key: string]: unknown } = {
      version: 0,
      bots: []
    }
    if (fsSync.existsSync(this.botsJsonPath)) {
      try {
        const parsed = JSON.parse(await fs.readFile(this.botsJsonPath, 'utf8')) as {
          version?: number
          bots?: DshBotStoreRecord[]
          [key: string]: unknown
        }
        doc = {
          ...parsed,
          version: Number(parsed?.version) || 0,
          bots: Array.isArray(parsed?.bots) ? parsed.bots : []
        }
      } catch {
        doc = { version: 0, bots: [] }
      }
    }

    const nowMs = this.now()
    const cleanHandle = normalizeHandle(payload.handle)
    const existingIdx = doc.bots.findIndex(
      (b) => (payload.id && b.id === payload.id) || (cleanHandle && normalizeHandle(b.handle) === cleanHandle)
    )
    let savedId = payload.id
    if (existingIdx >= 0) {
      const prev = doc.bots[existingIdx]!
      savedId = prev.id
      doc.bots[existingIdx] = {
        ...prev,
        ...payload,
        id: prev.id,
        handle: cleanHandle || prev.handle,
        updatedAt: nowMs
      }
    } else {
      savedId = payload.id || `bot-${randomUUID().replace(/-/g, '').slice(0, 12)}`
      doc.bots.push({
        ...payload,
        id: savedId,
        handle: cleanHandle,
        role: payload.role || 'bot',
        team: payload.team ?? 'team',
        connections: payload.connections ?? [],
        apps: payload.apps ?? [],
        tools: payload.tools ?? [],
        model:
          payload.model !== undefined
            ? payload.model
            : this.configStore.isExternalTenantSync()
              ? null
              : { ...DEFAULT_DEDICATED_BOT_MODEL },
        sessionId: payload.sessionId ?? null,
        autoApprove: payload.autoApprove ?? true,
        createdAt: payload.createdAt ?? nowMs,
        updatedAt: nowMs,
        createdBy: payload.createdBy ?? 'system'
      })
    }

    doc.version += 1
    await atomicWriteJson0600(this.botsJsonPath, doc)
    this.domainResolver.invalidate()
    return {
      id: savedId,
      handle: cleanHandle,
      name: String(payload.name ?? ''),
      liveRefreshed: false
    }
  }

  private async deleteBotLiveOrOffline(botId: string, handle: string): Promise<boolean> {
    if (botId) {
      const liveRes = await this.botsLoopbackPost('/delete', { id: botId })
      if (liveRes?.ok) {
        this.domainResolver.invalidate()
        return true
      }
    }

    if (process.env.VITEST === 'true' && !isInsideDirSync(this.botsJsonPath, os.tmpdir())) {
      return false
    }
    if (!fsSync.existsSync(this.botsJsonPath)) return false

    try {
      const parsed = JSON.parse(await fs.readFile(this.botsJsonPath, 'utf8')) as {
        version?: number
        bots?: DshBotStoreRecord[]
        [key: string]: unknown
      }
      const list = Array.isArray(parsed?.bots) ? parsed.bots : []
      const cleanHandle = normalizeHandle(handle)
      const filtered = list.filter((b) => {
        if (b.role === 'primary') return true
        if (botId && b.id === botId) return false
        if (cleanHandle && normalizeHandle(b.handle) === cleanHandle) return false
        return true
      })
      if (filtered.length !== list.length) {
        await atomicWriteJson0600(this.botsJsonPath, {
          ...parsed,
          version: (Number(parsed?.version) || 0) + 1,
          bots: filtered
        })
        this.domainResolver.invalidate()
      }
    } catch {
      // Non-fatal
    }
    return false
  }
}

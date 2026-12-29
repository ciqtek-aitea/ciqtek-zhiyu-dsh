import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  MAX_CHANNEL_ACCOUNT_SLOTS,
  buildChannelSlotPartition,
  getEnabledPlatforms,
  isValidSecondaryAccountSlotId,
  makeChannelSlotKey,
  nextSecondaryAccountSlotId,
  normalizeChannelAccountSlots,
  normalizeDisabledPlatforms
} from '../../shared/channels.js'
import {
  channelAccountsConfigMapSchema,
  pushTransactionSchema,
  recentReviewersFileSchema,
  recruitingPluginConfigSchema,
  reviewRoundFileSchema
} from '../../shared/schemas.js'
import type {
  BeisenOpenApiMode,
  ChannelAccountSlotConfig,
  ChannelAccountsConfigMap,
  PlatformId,
  PushTransaction,
  RecentReviewerRecord,
  RecruitingPluginConfig,
  ResolvedChannelAccountSlot,
  ReviewCandidate,
  ReviewRoundFile,
  RoundSummary,
  ZhiyuReviewer
} from '../../shared/types.js'
import {
  DEFAULT_CIQTEK_ZHIYU_ORIGIN,
  isExternalTenantOrigin,
  resolveEnableBeisen,
  resolveEnableCommission,
  resolveTenantBrandName
} from '../../shared/tenant.js'
import {
  resolveActiveRecruitingSkillsPathSync,
  resolveBundledRecruitingSkillsPath
} from './cli-runtime-manager.js'
import { defaultPlatformSessionPath } from './node-cli-runner.js'
import { assertSafePlatformStatePathInVitest } from './safe-temp-dir.js'

export { resolveBundledRecruitingSkillsPath }

export type RoundChangeListener = (round: ReviewRoundFile) => void
export type ConfigChangeListener = (config: RecruitingPluginConfig) => void

export interface ConfigStoreOptions {
  hrWorkspace?: string
  defaultRecruitingSkillsPath?: string
  defaultLiepinSessionPath?: string
  /** Optional override for ~/.local/state (used in tests/evals to isolate slot state roots). */
  platformStateRoot?: string
  /** Optional overrides for primary default-slot session paths (used in tests/evals). */
  platformSessionPaths?: Partial<Record<PlatformId, string>>
}

const ALL_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']

const PLATFORM_STATE_DIR_NAMES: Record<PlatformId, string> = {
  liepin: 'liepin-operations',
  boss: 'boss-operations',
  zhilian: 'zhilian-operations',
  '51job': '51job-operations'
}

const DEFAULT_ZHIYU_ORIGIN = process.env.ZHIYU_ORIGIN || DEFAULT_CIQTEK_ZHIYU_ORIGIN

function sanitizeSegment(segment: string, label: string): string {
  if (!segment || !/^[A-Za-z0-9._-]+$/.test(segment) || segment.includes('..')) {
    throw new Error(`INVALID_${label.toUpperCase()}: ${segment}`)
  }
  return segment
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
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
    await fs.chmod(filePath, 0o600)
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

export class ConfigStore {
  private hrWorkspace: string
  private readonly defaultRecruitingSkillsPath: string
  private readonly defaultLiepinSessionPath: string
  private readonly platformStateRoot?: string
  private readonly platformSessionPaths?: Partial<Record<PlatformId, string>>
  private readonly watchers = new Map<string, fsSync.FSWatcher>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly roundListeners = new Set<RoundChangeListener>()
  private readonly configListeners = new Set<ConfigChangeListener>()
  private cachedDispatcherSummaryOnly = true
  private cachedDisabledPlatforms: PlatformId[] = []
  private cachedAutoOpenBotsOnStartup = true
  private cachedBeisenOpenApiMode: BeisenOpenApiMode = 'proxy'
  private cachedBeisenOpenApiModeExplicit = false
  private cachedZhiyuOrigin: string = process.env.ZHIYU_ORIGIN || DEFAULT_ZHIYU_ORIGIN
  private cachedTenantBrandName?: string
  private cachedEnableCommissionExplicit?: boolean
  private cachedEnableBeisenExplicit?: boolean
  private readonly roundFileCache = new Map<
    string,
    {
      mtimeNs: bigint
      ctimeNs: bigint
      size: bigint
      ino: bigint
      round: ReviewRoundFile
    }
  >()
  private readonly pushTransactionFileCache = new Map<
    string,
    {
      mtimeNs: bigint
      ctimeNs: bigint
      size: bigint
      ino: bigint
      tx: PushTransaction
    }
  >()
  private mutationVersion = 0

  getMutationVersion(): number {
    return this.mutationVersion
  }

  constructor(options: ConfigStoreOptions = {}) {
    if (
      options !== undefined &&
      (typeof options !== 'object' || options === null || Array.isArray(options))
    ) {
      throw new TypeError('ConfigStore requires an options object ({ hrWorkspace, ... })')
    }
    this.hrWorkspace =
      options.hrWorkspace ?? path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench')
    if (process.env.VITEST === 'true' && !isInsideDirSync(this.hrWorkspace, os.tmpdir())) {
      throw new Error(
        `[ConfigStore] Refusing to access non-tmp hrWorkspace inside VITEST: ${this.hrWorkspace}`
      )
    }
    this.defaultRecruitingSkillsPath = resolveActiveRecruitingSkillsPathSync({
      explicitPath: options.defaultRecruitingSkillsPath,
      hrWorkspace: this.hrWorkspace
    }).path
    this.defaultLiepinSessionPath =
      options.defaultLiepinSessionPath ??
      path.join(os.homedir(), '.local', 'share', 'recruiting-skills', 'sessions', 'liepin.json')
    assertSafePlatformStatePathInVitest(this.defaultLiepinSessionPath, 'ConfigStore')
    this.platformStateRoot = options.platformStateRoot
      ? path.resolve(options.platformStateRoot)
      : undefined
    if (this.platformStateRoot) {
      assertSafePlatformStatePathInVitest(this.platformStateRoot, 'ConfigStore')
    }
    this.platformSessionPaths = options.platformSessionPaths
      ? { ...options.platformSessionPaths }
      : undefined
    if (this.platformSessionPaths) {
      for (const sessionPath of Object.values(this.platformSessionPaths)) {
        if (sessionPath) assertSafePlatformStatePathInVitest(sessionPath, 'ConfigStore')
      }
    }
    this.hydrateCachedPreferencesSync()
  }

  private hydrateCachedPreferencesSync(): void {
    try {
      const raw = fsSync.readFileSync(this.getConfigPath(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.dispatcherSummaryOnly === 'boolean') {
        this.cachedDispatcherSummaryOnly = parsed.dispatcherSummaryOnly
      }
      if (Array.isArray(parsed.disabledPlatforms)) {
        this.cachedDisabledPlatforms = normalizeDisabledPlatforms(parsed.disabledPlatforms)
      }
      if (typeof parsed.autoOpenBotsOnStartup === 'boolean') {
        this.cachedAutoOpenBotsOnStartup = parsed.autoOpenBotsOnStartup
      }
      if (parsed.beisenOpenApiMode === 'proxy' || parsed.beisenOpenApiMode === 'direct') {
        this.cachedBeisenOpenApiMode = parsed.beisenOpenApiMode
        this.cachedBeisenOpenApiModeExplicit = true
      }
      if (typeof parsed.zhiyuOrigin === 'string' && parsed.zhiyuOrigin.trim()) {
        this.cachedZhiyuOrigin = parsed.zhiyuOrigin.trim()
      }
      if (typeof parsed.tenantBrandName === 'string' && parsed.tenantBrandName.trim()) {
        this.cachedTenantBrandName = parsed.tenantBrandName.trim()
      }
      if (typeof parsed.enableCommission === 'boolean') {
        this.cachedEnableCommissionExplicit = parsed.enableCommission
      }
      if (typeof parsed.enableBeisen === 'boolean') {
        this.cachedEnableBeisenExplicit = parsed.enableBeisen
      }
    } catch {
      // Keep defaults (`true` / `[]` / `true` / `'proxy'`) when config file does not exist yet
    }
  }

  getDispatcherSummaryOnlySync(): boolean {
    return this.cachedDispatcherSummaryOnly
  }

  getDisabledPlatformsSync(): PlatformId[] {
    return [...this.cachedDisabledPlatforms]
  }

  getEnabledPlatformsSync(): PlatformId[] {
    return getEnabledPlatforms(this.cachedDisabledPlatforms)
  }

  isPlatformDisabledSync(platform: PlatformId): boolean {
    return this.cachedDisabledPlatforms.includes(platform)
  }

  getAutoOpenBotsOnStartupSync(): boolean {
    return this.cachedAutoOpenBotsOnStartup
  }

  getBeisenOpenApiModeSync(): BeisenOpenApiMode {
    return this.cachedBeisenOpenApiMode
  }

  hasExplicitBeisenOpenApiModeSync(): boolean {
    return this.cachedBeisenOpenApiModeExplicit
  }

  getZhiyuOriginSync(): string {
    return this.cachedZhiyuOrigin
  }

  isExternalTenantSync(): boolean {
    return isExternalTenantOrigin(this.cachedZhiyuOrigin)
  }

  getEnableCommissionSync(): boolean {
    return resolveEnableCommission(this.cachedZhiyuOrigin, this.cachedEnableCommissionExplicit)
  }

  getEnableBeisenSync(): boolean {
    return resolveEnableBeisen(this.cachedZhiyuOrigin, this.cachedEnableBeisenExplicit)
  }

  getTenantBrandNameSync(): string {
    return resolveTenantBrandName(this.cachedZhiyuOrigin, this.cachedTenantBrandName)
  }

  onConfigChange(listener: ConfigChangeListener): () => void {
    this.configListeners.add(listener)
    return () => {
      this.configListeners.delete(listener)
    }
  }

  private emitConfigChange(config: RecruitingPluginConfig): void {
    for (const listener of this.configListeners) {
      try {
        listener(config)
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  getHrWorkspace(): string {
    return this.hrWorkspace
  }

  getWorkbenchDir(): string {
    return path.join(this.hrWorkspace, '.workbench')
  }

  getConfigPath(): string {
    return path.join(this.getWorkbenchDir(), 'config.json')
  }

  getRoundsDir(): string {
    return path.join(this.getWorkbenchDir(), 'rounds')
  }

  getRoundFilePath(roundId: string): string {
    const safeRoundId = sanitizeSegment(roundId, 'round_id')
    return path.join(this.getRoundsDir(), safeRoundId, 'review-candidates.json')
  }

  getPushTransactionsDir(): string {
    return path.join(this.getWorkbenchDir(), 'push-transactions')
  }

  getPushTransactionPath(requestId: string): string {
    const safeRequestId = sanitizeSegment(requestId, 'request_id')
    return path.join(this.getPushTransactionsDir(), `${safeRequestId}.json`)
  }

  getRecentReviewersPath(): string {
    return path.join(this.getWorkbenchDir(), 'recent-reviewers.json')
  }

  createDefaultConfig(): RecruitingPluginConfig {
    const hostname = os.hostname() || 'mac-dsh-workbench'
    return {
      zhiyuOrigin: process.env.ZHIYU_ORIGIN || DEFAULT_ZHIYU_ORIGIN,
      hrWorkspace: this.hrWorkspace,
      recruitingSkillsPath: this.defaultRecruitingSkillsPath,
      nodeBinaryPath: process.env.NODE_BINARY_PATH || '',
      attachmentPolicy: 'original-attachment-only',
      theme: 'system',
      defaultCandidateLimit: 10,
      deviceId: `dsh-wb-${randomUUID()}`,
      deviceName: hostname,
      liepinSessionPath: this.defaultLiepinSessionPath,
      dispatcherSummaryOnly: true,
      blockerDesktopNotify: true,
      disabledPlatforms: [],
      autoOpenBotsOnStartup: true,
      beisenOpenApiMode: 'proxy'
    }
  }

  async getConfig(): Promise<RecruitingPluginConfig> {
    const filePath = this.getConfigPath()
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const defaults = this.createDefaultConfig()
      // Tolerate legacy config files migrated from standalone workbench while stripping Codex-only keys
      const merged: RecruitingPluginConfig = {
        zhiyuOrigin:
          typeof parsed.zhiyuOrigin === 'string' ? parsed.zhiyuOrigin : defaults.zhiyuOrigin,
        hrWorkspace:
          typeof parsed.hrWorkspace === 'string' ? parsed.hrWorkspace : defaults.hrWorkspace,
        recruitingSkillsPath:
          typeof parsed.recruitingSkillsPath === 'string'
            ? parsed.recruitingSkillsPath
            : defaults.recruitingSkillsPath,
        nodeBinaryPath:
          typeof parsed.nodeBinaryPath === 'string'
            ? parsed.nodeBinaryPath
            : defaults.nodeBinaryPath,
        attachmentPolicy: 'original-attachment-only',
        theme:
          parsed.theme === 'light' || parsed.theme === 'dark' || parsed.theme === 'system'
            ? parsed.theme
            : defaults.theme,
        defaultCandidateLimit:
          typeof parsed.defaultCandidateLimit === 'number'
            ? parsed.defaultCandidateLimit
            : defaults.defaultCandidateLimit,
        deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : defaults.deviceId,
        deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : defaults.deviceName,
        liepinSessionPath:
          typeof parsed.liepinSessionPath === 'string'
            ? parsed.liepinSessionPath
            : defaults.liepinSessionPath,
        dispatcherSummaryOnly:
          typeof parsed.dispatcherSummaryOnly === 'boolean'
            ? parsed.dispatcherSummaryOnly
            : defaults.dispatcherSummaryOnly,
        blockerDesktopNotify:
          typeof parsed.blockerDesktopNotify === 'boolean'
            ? parsed.blockerDesktopNotify
            : defaults.blockerDesktopNotify,
        disabledPlatforms: Array.isArray(parsed.disabledPlatforms)
          ? normalizeDisabledPlatforms(parsed.disabledPlatforms)
          : [],
        autoOpenBotsOnStartup:
          typeof parsed.autoOpenBotsOnStartup === 'boolean'
            ? parsed.autoOpenBotsOnStartup
            : defaults.autoOpenBotsOnStartup,
        beisenOpenApiMode:
          parsed.beisenOpenApiMode === 'proxy' || parsed.beisenOpenApiMode === 'direct'
            ? parsed.beisenOpenApiMode
            : defaults.beisenOpenApiMode,
        ...(typeof parsed.tenantBrandName === 'string' && parsed.tenantBrandName.trim()
          ? { tenantBrandName: parsed.tenantBrandName.trim() }
          : {}),
        ...(typeof parsed.enableCommission === 'boolean'
          ? { enableCommission: parsed.enableCommission }
          : {}),
        ...(typeof parsed.enableBeisen === 'boolean' ? { enableBeisen: parsed.enableBeisen } : {}),
        ...(parsed.channelAccounts !== undefined
          ? {
              channelAccounts: channelAccountsConfigMapSchema.safeParse(parsed.channelAccounts)
                .success
                ? (channelAccountsConfigMapSchema.parse(
                    parsed.channelAccounts
                  ) as ChannelAccountsConfigMap)
                : undefined
            }
          : {})
      }
      const validated = recruitingPluginConfigSchema.parse(merged)
      this.cachedDispatcherSummaryOnly = validated.dispatcherSummaryOnly
      this.cachedDisabledPlatforms = normalizeDisabledPlatforms(validated.disabledPlatforms)
      this.cachedAutoOpenBotsOnStartup = validated.autoOpenBotsOnStartup
      this.cachedBeisenOpenApiMode = validated.beisenOpenApiMode
      this.cachedZhiyuOrigin = validated.zhiyuOrigin
      this.cachedTenantBrandName = validated.tenantBrandName
      this.cachedEnableCommissionExplicit = validated.enableCommission
      this.cachedEnableBeisenExplicit = validated.enableBeisen
      if (parsed.beisenOpenApiMode === 'proxy' || parsed.beisenOpenApiMode === 'direct') {
        this.cachedBeisenOpenApiModeExplicit = true
      }
      return validated
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const defaults = this.createDefaultConfig()
        await this.saveConfig(defaults, { markExplicitBeisenMode: false })
        return defaults
      }
      throw error
    }
  }

  async saveConfig(
    config: RecruitingPluginConfig,
    options?: { markExplicitBeisenMode?: boolean }
  ): Promise<RecruitingPluginConfig> {
    const validated = recruitingPluginConfigSchema.parse({
      ...config,
      disabledPlatforms: normalizeDisabledPlatforms(config.disabledPlatforms),
      autoOpenBotsOnStartup: config.autoOpenBotsOnStartup !== false,
      beisenOpenApiMode:
        config.beisenOpenApiMode === 'direct' || config.beisenOpenApiMode === 'proxy'
          ? config.beisenOpenApiMode
          : 'proxy',
      attachmentPolicy: 'original-attachment-only'
    })
    await atomicWriteJson0600(this.getConfigPath(), validated)
    this.mutationVersion += 1
    this.cachedDispatcherSummaryOnly = validated.dispatcherSummaryOnly
    this.cachedDisabledPlatforms = normalizeDisabledPlatforms(validated.disabledPlatforms)
    this.cachedAutoOpenBotsOnStartup = validated.autoOpenBotsOnStartup
    this.cachedBeisenOpenApiMode = validated.beisenOpenApiMode
    this.cachedZhiyuOrigin = validated.zhiyuOrigin
    this.cachedTenantBrandName = validated.tenantBrandName
    this.cachedEnableCommissionExplicit = validated.enableCommission
    this.cachedEnableBeisenExplicit = validated.enableBeisen
    if (
      options?.markExplicitBeisenMode !== false &&
      (config.beisenOpenApiMode === 'proxy' || config.beisenOpenApiMode === 'direct')
    ) {
      this.cachedBeisenOpenApiModeExplicit = true
    }
    this.emitConfigChange(validated)
    return validated
  }

  async updateConfig(patch: Partial<RecruitingPluginConfig>): Promise<RecruitingPluginConfig> {
    const current = await this.getConfig()
    const next: RecruitingPluginConfig = {
      ...current,
      ...patch,
      // Policy 2 is locked in MVP and cannot be weakened
      attachmentPolicy: 'original-attachment-only'
    }
    const saved = await this.saveConfig(next, {
      markExplicitBeisenMode:
        patch.beisenOpenApiMode === 'proxy' || patch.beisenOpenApiMode === 'direct'
    })
    if (patch.hrWorkspace && patch.hrWorkspace !== this.hrWorkspace) {
      this.hrWorkspace = patch.hrWorkspace
      await atomicWriteJson0600(this.getConfigPath(), saved)
    }
    return saved
  }

  resolveAccountSlotPaths(
    platform: PlatformId,
    slot: ChannelAccountSlotConfig,
    config: Pick<RecruitingPluginConfig, 'hrWorkspace' | 'liepinSessionPath'>
  ): ResolvedChannelAccountSlot {
    const accountId = slot.accountId.trim() || DEFAULT_ACCOUNT_SLOT_ID
    const isPrimary = accountId === DEFAULT_ACCOUNT_SLOT_ID
    const partition = buildChannelSlotPartition(platform, accountId)
    const slotKey = makeChannelSlotKey(platform, accountId)
    if (isPrimary) {
      const explicitSessionPath = this.platformSessionPaths?.[platform]
      return {
        platform,
        accountId: DEFAULT_ACCOUNT_SLOT_ID,
        slotKey,
        label: slot.label,
        ...(slot.labelCustomized !== undefined ? { labelCustomized: slot.labelCustomized } : {}),
        isDefault: Boolean(slot.isDefault),
        createdAt: slot.createdAt,
        partition,
        workspaceDir: config.hrWorkspace,
        sessionPath: explicitSessionPath
          ? path.resolve(explicitSessionPath)
          : platform === 'liepin'
            ? config.liepinSessionPath
            : defaultPlatformSessionPath(
                platform,
                this.platformStateRoot ? { stateBaseDir: this.platformStateRoot } : undefined
              ),
        stateRoot: undefined
      }
    }
    const baseStateRoot = this.platformStateRoot ?? path.join(os.homedir(), '.local', 'state')
    const stateRoot = path.join(baseStateRoot, PLATFORM_STATE_DIR_NAMES[platform], 'slots', accountId)
    return {
      platform,
      accountId,
      slotKey,
      label: slot.label,
      ...(slot.labelCustomized !== undefined ? { labelCustomized: slot.labelCustomized } : {}),
      isDefault: Boolean(slot.isDefault),
      createdAt: slot.createdAt,
      partition,
      workspaceDir: path.join(config.hrWorkspace, 'accounts', platform, accountId),
      sessionPath: path.join(stateRoot, 'session.json'),
      stateRoot
    }
  }

  async listPlatformAccountSlots(platform: PlatformId): Promise<ResolvedChannelAccountSlot[]> {
    const config = await this.getConfig()
    const normalized = normalizeChannelAccountSlots(config.channelAccounts?.[platform])
    return normalized.map((slot) => this.resolveAccountSlotPaths(platform, slot, config))
  }

  async listAllAccountSlots(): Promise<Record<PlatformId, ResolvedChannelAccountSlot[]>> {
    const config = await this.getConfig()
    const result = {} as Record<PlatformId, ResolvedChannelAccountSlot[]>
    for (const platform of ALL_PLATFORMS) {
      const normalized = normalizeChannelAccountSlots(config.channelAccounts?.[platform])
      result[platform] = normalized.map((slot) =>
        this.resolveAccountSlotPaths(platform, slot, config)
      )
    }
    return result
  }

  listAllAccountSlotsSync(): Record<PlatformId, ResolvedChannelAccountSlot[]> {
    const defaults = this.createDefaultConfig()
    let channelAccounts: ChannelAccountsConfigMap | undefined
    let hrWorkspace = defaults.hrWorkspace
    let liepinSessionPath = defaults.liepinSessionPath
    try {
      const raw = fsSync.readFileSync(this.getConfigPath(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.hrWorkspace === 'string' && parsed.hrWorkspace.trim()) {
        hrWorkspace = parsed.hrWorkspace
      }
      if (typeof parsed.liepinSessionPath === 'string' && parsed.liepinSessionPath.trim()) {
        liepinSessionPath = parsed.liepinSessionPath
      }
      if (parsed.channelAccounts !== undefined) {
        const res = channelAccountsConfigMapSchema.safeParse(parsed.channelAccounts)
        if (res.success) {
          channelAccounts = res.data as ChannelAccountsConfigMap
        }
      }
    } catch {
      // Missing/unreadable config falls back to default single slots
    }
    const result = {} as Record<PlatformId, ResolvedChannelAccountSlot[]>
    for (const platform of ALL_PLATFORMS) {
      const normalized = normalizeChannelAccountSlots(channelAccounts?.[platform])
      result[platform] = normalized.map((slot) =>
        this.resolveAccountSlotPaths(platform, slot, { hrWorkspace, liepinSessionPath })
      )
    }
    return result
  }

  async addChannelAccountSlot(
    platform: PlatformId,
    input: { label?: string; accountId?: string } = {}
  ): Promise<ResolvedChannelAccountSlot> {
    const config = await this.getConfig()
    const currentSlots = normalizeChannelAccountSlots(config.channelAccounts?.[platform])
    if (currentSlots.length >= MAX_CHANNEL_ACCOUNT_SLOTS) {
      const err = new Error(
        `ACCOUNT_SLOT_LIMIT_EXCEEDED: 单平台最多支持 ${MAX_CHANNEL_ACCOUNT_SLOTS} 个账号槽位`
      ) as Error & { code?: string }
      err.code = 'ACCOUNT_SLOT_LIMIT_EXCEEDED'
      throw err
    }

    let accountId: string
    if (typeof input.accountId === 'string' && input.accountId.trim()) {
      accountId = input.accountId.trim()
      if (!isValidSecondaryAccountSlotId(accountId)) {
        const err = new Error(
          `INVALID_ACCOUNT_SLOT_ID: 槽位 ID「${accountId}」不合法或为系统保留词`
        ) as Error & { code?: string }
        err.code = 'INVALID_ACCOUNT_SLOT_ID'
        throw err
      }
      if (currentSlots.some((s) => s.accountId === accountId)) {
        const err = new Error(
          `ACCOUNT_SLOT_ALREADY_EXISTS: 槽位「${accountId}」已存在`
        ) as Error & { code?: string }
        err.code = 'ACCOUNT_SLOT_ALREADY_EXISTS'
        throw err
      }
    } else {
      accountId = nextSecondaryAccountSlotId(currentSlots)
    }

    const nextIndex = currentSlots.length + 1
    const hasCustomLabel = typeof input.label === 'string' && input.label.trim().length > 0
    const label = hasCustomLabel ? input.label!.trim().slice(0, 40) : `账号 ${nextIndex}`

    const newSlot: ChannelAccountSlotConfig = {
      accountId,
      label,
      labelCustomized: hasCustomLabel,
      isDefault: false,
      createdAt: new Date().toISOString()
    }
    const nextPlatformSlots = normalizeChannelAccountSlots([...currentSlots, newSlot])
    const nextChannelAccounts: ChannelAccountsConfigMap = {
      ...(config.channelAccounts ?? {}),
      [platform]: nextPlatformSlots
    }
    const saved = await this.saveConfig({
      ...config,
      channelAccounts: nextChannelAccounts
    })
    const resolved = this.resolveAccountSlotPaths(platform, newSlot, saved)
    await fs.mkdir(resolved.workspaceDir, { recursive: true, mode: 0o700 })
    if (resolved.stateRoot) {
      await fs.mkdir(resolved.stateRoot, { recursive: true, mode: 0o700 })
    }
    return resolved
  }

  async updateChannelAccountSlot(
    platform: PlatformId,
    accountId: string,
    patch: { label?: string; isDefault?: boolean }
  ): Promise<ResolvedChannelAccountSlot> {
    const config = await this.getConfig()
    const currentSlots = normalizeChannelAccountSlots(config.channelAccounts?.[platform])
    const targetIdx = currentSlots.findIndex((s) => s.accountId === accountId)
    if (targetIdx < 0) {
      const err = new Error(`ACCOUNT_SLOT_NOT_FOUND: ${platform}:${accountId}`) as Error & {
        code?: string
      }
      err.code = 'ACCOUNT_SLOT_NOT_FOUND'
      throw err
    }

    const updatedSlots = currentSlots.map((slot, idx) => {
      if (idx === targetIdx) {
        return {
          ...slot,
          ...(typeof patch.label === 'string' && patch.label.trim()
            ? { label: patch.label.trim().slice(0, 40), labelCustomized: true }
            : {}),
          ...(patch.isDefault === true ? { isDefault: true } : {})
        }
      }
      return patch.isDefault === true ? { ...slot, isDefault: false } : slot
    })

    const normalized = normalizeChannelAccountSlots(updatedSlots)
    const nextChannelAccounts: ChannelAccountsConfigMap = {
      ...(config.channelAccounts ?? {}),
      [platform]: normalized
    }
    const saved = await this.saveConfig({
      ...config,
      channelAccounts: nextChannelAccounts
    })
    const finalSlot = normalized.find((s) => s.accountId === accountId)!
    return this.resolveAccountSlotPaths(platform, finalSlot, saved)
  }

  async removeChannelAccountSlot(
    platform: PlatformId,
    accountId: string
  ): Promise<{ removed: ResolvedChannelAccountSlot; remaining: ResolvedChannelAccountSlot[] }> {
    if (accountId === DEFAULT_ACCOUNT_SLOT_ID) {
      const err = new Error('CANNOT_REMOVE_DEFAULT_ACCOUNT_SLOT: 不允许移除主账号默认槽位') as Error & {
        code?: string
      }
      err.code = 'CANNOT_REMOVE_DEFAULT_ACCOUNT_SLOT'
      throw err
    }
    const config = await this.getConfig()
    const currentSlots = normalizeChannelAccountSlots(config.channelAccounts?.[platform])
    const target = currentSlots.find((s) => s.accountId === accountId)
    if (!target) {
      const err = new Error(`ACCOUNT_SLOT_NOT_FOUND: ${platform}:${accountId}`) as Error & {
        code?: string
      }
      err.code = 'ACCOUNT_SLOT_NOT_FOUND'
      throw err
    }

    const removed = this.resolveAccountSlotPaths(platform, target, config)
    const filtered = currentSlots.filter((s) => s.accountId !== accountId)
    const normalized = normalizeChannelAccountSlots(filtered)
    const nextChannelAccounts: ChannelAccountsConfigMap = {
      ...(config.channelAccounts ?? {}),
      [platform]: normalized
    }
    const saved = await this.saveConfig({
      ...config,
      channelAccounts: nextChannelAccounts
    })
    const remaining = normalized.map((slot) =>
      this.resolveAccountSlotPaths(platform, slot, saved)
    )
    return { removed, remaining }
  }

  private cloneReviewRoundShallow(round: ReviewRoundFile): ReviewRoundFile {
    return {
      ...round,
      jobContext: { ...round.jobContext },
      candidates: round.candidates.map((c) => ({
        ...c,
        evidence: c.evidence.map((e) => ({ ...e })),
        gaps: [...c.gaps],
        pushState: { ...c.pushState },
        attachment: { ...c.attachment }
      }))
    }
  }

  async readRound(roundId: string): Promise<ReviewRoundFile> {
    const filePath = this.getRoundFilePath(roundId)
    let stBefore: fsSync.BigIntStats
    try {
      stBefore = await fs.stat(filePath, { bigint: true })
    } catch (err) {
      this.roundFileCache.delete(filePath)
      throw err
    }
    const cached = this.roundFileCache.get(filePath)
    if (
      cached &&
      cached.mtimeNs === stBefore.mtimeNs &&
      cached.ctimeNs === stBefore.ctimeNs &&
      cached.size === stBefore.size &&
      cached.ino === stBefore.ino
    ) {
      return this.cloneReviewRoundShallow(cached.round)
    }
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const validated = reviewRoundFileSchema.parse(parsed)
    const stAfter = await fs.stat(filePath, { bigint: true }).catch(() => null)
    if (
      stAfter &&
      stAfter.mtimeNs === stBefore.mtimeNs &&
      stAfter.ctimeNs === stBefore.ctimeNs &&
      stAfter.size === stBefore.size &&
      stAfter.ino === stBefore.ino
    ) {
      if (this.roundFileCache.size >= 2000 && !this.roundFileCache.has(filePath)) {
        const oldestKey = this.roundFileCache.keys().next().value
        if (oldestKey !== undefined) this.roundFileCache.delete(oldestKey)
      }
      this.roundFileCache.set(filePath, {
        mtimeNs: stAfter.mtimeNs,
        ctimeNs: stAfter.ctimeNs,
        size: stAfter.size,
        ino: stAfter.ino,
        round: this.cloneReviewRoundShallow(validated)
      })
    }
    return validated
  }

  async readRoundIfExists(roundId: string): Promise<ReviewRoundFile | null> {
    try {
      return await this.readRound(roundId)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw err
    }
  }

  async writeRound(round: ReviewRoundFile): Promise<ReviewRoundFile> {
    const validated = reviewRoundFileSchema.parse(round)
    const filePath = this.getRoundFilePath(validated.roundId)
    this.roundFileCache.delete(filePath)
    await atomicWriteJson0600(filePath, validated)
    this.mutationVersion += 1
    const st = await fs.stat(filePath, { bigint: true }).catch(() => null)
    if (st) {
      this.roundFileCache.set(filePath, {
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        round: this.cloneReviewRoundShallow(validated)
      })
    }
    this.emitRoundChange(validated)
    return validated
  }

  async updateCandidate(
    roundId: string,
    uid: string,
    patch: Partial<
      Pick<
        ReviewCandidate,
        | 'decision'
        | 'draftReason'
        | 'pushState'
        | 'aiDecision'
        | 'humanVerdict'
        | 'calibrationNote'
        | 'calibrationNoteSource'
      >
    >
  ): Promise<ReviewRoundFile> {
    const round = await this.readRound(roundId)
    const index = round.candidates.findIndex((c) => c.uid === uid)
    if (index < 0) {
      throw new Error(`CANDIDATE_NOT_FOUND: ${uid}`)
    }
    const current = round.candidates[index]
    const frozenAiDecision =
      current.aiDecision ??
      patch.aiDecision ??
      (patch.humanVerdict !== undefined || patch.decision !== undefined
        ? current.decision
        : undefined)
    const updatedCandidate: ReviewCandidate = {
      ...current,
      ...(frozenAiDecision !== undefined ? { aiDecision: frozenAiDecision } : {}),
      ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
      ...(patch.draftReason !== undefined ? { draftReason: patch.draftReason } : {}),
      ...(patch.humanVerdict !== undefined ? { humanVerdict: patch.humanVerdict } : {}),
      ...(patch.calibrationNote !== undefined ? { calibrationNote: patch.calibrationNote } : {}),
      ...(patch.calibrationNoteSource !== undefined
        ? { calibrationNoteSource: patch.calibrationNoteSource }
        : patch.calibrationNote !== undefined
          ? { calibrationNoteSource: null }
          : {}),
      ...(patch.pushState !== undefined ? { pushState: patch.pushState } : {})
    }
    const nextRound: ReviewRoundFile = {
      ...round,
      updatedAt: new Date().toISOString(),
      candidates: round.candidates.map((c, i) => (i === index ? updatedCandidate : c))
    }
    return this.writeRound(nextRound)
  }

  async readAllRounds(): Promise<ReviewRoundFile[]> {
    const roundsDir = this.getRoundsDir()
    let entries: fsSync.Dirent[]
    try {
      entries = await fs.readdir(roundsDir, { withFileTypes: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw err
    }

    const rounds: ReviewRoundFile[] = []
    const activeRoundPaths = new Set<string>()
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      activeRoundPaths.add(this.getRoundFilePath(entry.name))
      try {
        rounds.push(await this.readRound(entry.name))
      } catch {
        // Skip invalid/incomplete round directories safely
      }
    }
    const roundsPrefix = `${roundsDir}${path.sep}`
    for (const cachedPath of this.roundFileCache.keys()) {
      if (cachedPath.startsWith(roundsPrefix) && !activeRoundPaths.has(cachedPath)) {
        this.roundFileCache.delete(cachedPath)
      }
    }
    rounds.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return rounds
  }

  async listRounds(): Promise<RoundSummary[]> {
    const rounds = await this.readAllRounds()
    return rounds.map((round) => ({
      roundId: round.roundId,
      platform: round.platform,
      jobTitle: round.jobContext.title,
      jobKey: round.jobContext.key,
      updatedAt: round.updatedAt,
      candidateCount: round.candidates.length,
      recommendCount: round.candidates.filter((c) => c.decision === 'recommend').length,
      verifiedAttachmentCount: round.candidates.filter(
        (c) => c.attachment.kind === 'original_attachment' && c.attachment.verified
      ).length,
      pushedCount: round.candidates.filter((c) => c.pushState.status === 'succeeded').length,
      unknownCount: round.candidates.filter((c) => c.pushState.status === 'unknown').length
    }))
  }

  onRoundChanged(listener: RoundChangeListener): () => void {
    this.roundListeners.add(listener)
    return () => {
      this.roundListeners.delete(listener)
    }
  }

  async watchRound(roundId: string): Promise<void> {
    const safeRoundId = sanitizeSegment(roundId, 'round_id')
    if (this.watchers.has(safeRoundId)) return
    const roundDir = path.dirname(this.getRoundFilePath(safeRoundId))
    await fs.mkdir(roundDir, { recursive: true, mode: 0o700 })

    const watcher = fsSync.watch(roundDir, (_eventType, filename) => {
      if (filename && filename !== 'review-candidates.json') return
      const existingTimer = this.debounceTimers.get(safeRoundId)
      if (existingTimer) clearTimeout(existingTimer)
      const timer = setTimeout(() => {
        this.debounceTimers.delete(safeRoundId)
        void this.readRound(safeRoundId)
          .then((round) => this.emitRoundChange(round))
          .catch(() => {
            // Ignore transient partial writes or invalid schema during edit
          })
      }, 60)
      this.debounceTimers.set(safeRoundId, timer)
    })

    this.watchers.set(safeRoundId, watcher)
  }

  unwatchRound(roundId: string): void {
    const watcher = this.watchers.get(roundId)
    if (watcher) {
      watcher.close()
      this.watchers.delete(roundId)
    }
    const timer = this.debounceTimers.get(roundId)
    if (timer) {
      clearTimeout(timer)
      this.debounceTimers.delete(roundId)
    }
  }

  closeWatchers(): void {
    for (const roundId of [...this.watchers.keys()]) {
      this.unwatchRound(roundId)
    }
  }

  async savePushTransaction(tx: PushTransaction): Promise<PushTransaction> {
    const validated = pushTransactionSchema.parse(tx)
    const filePath = this.getPushTransactionPath(validated.requestId)
    this.pushTransactionFileCache.delete(filePath)
    await atomicWriteJson0600(filePath, validated)
    this.mutationVersion += 1
    const st = await fs.stat(filePath, { bigint: true }).catch(() => null)
    if (st) {
      this.pushTransactionFileCache.set(filePath, {
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        tx: structuredClone(validated)
      })
    }
    return validated
  }

  async readPushTransaction(requestId: string): Promise<PushTransaction | null> {
    const filePath = this.getPushTransactionPath(requestId)
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      return pushTransactionSchema.parse(JSON.parse(raw))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return null
      }
      throw err
    }
  }

  async listPushTransactions(): Promise<PushTransaction[]> {
    const dir = this.getPushTransactionsDir()
    let files: string[]
    try {
      files = await fs.readdir(dir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.pushTransactionFileCache.clear()
        return []
      }
      throw err
    }

    const activePaths = new Set<string>()
    const jsonFiles = files.filter((file) => file.endsWith('.json'))
    const loaded = await Promise.all(
      jsonFiles.map(async (file): Promise<PushTransaction | null> => {
        const filePath = path.join(dir, file)
        activePaths.add(filePath)
        try {
          const stBefore = await fs.stat(filePath, { bigint: true })
          const cached = this.pushTransactionFileCache.get(filePath)
          if (
            cached &&
            cached.mtimeNs === stBefore.mtimeNs &&
            cached.ctimeNs === stBefore.ctimeNs &&
            cached.size === stBefore.size &&
            cached.ino === stBefore.ino
          ) {
            return { ...cached.tx, candidateUids: [...cached.tx.candidateUids] }
          }
          const raw = await fs.readFile(filePath, 'utf8')
          const parsed = pushTransactionSchema.parse(JSON.parse(raw))
          const stAfter = await fs.stat(filePath, { bigint: true }).catch(() => null)
          if (
            stAfter &&
            stAfter.mtimeNs === stBefore.mtimeNs &&
            stAfter.ctimeNs === stBefore.ctimeNs &&
            stAfter.size === stBefore.size &&
            stAfter.ino === stBefore.ino
          ) {
            if (this.pushTransactionFileCache.size >= 2000 && !this.pushTransactionFileCache.has(filePath)) {
              const oldest = this.pushTransactionFileCache.keys().next().value
              if (oldest !== undefined) this.pushTransactionFileCache.delete(oldest)
            }
            this.pushTransactionFileCache.set(filePath, {
              mtimeNs: stAfter.mtimeNs,
              ctimeNs: stAfter.ctimeNs,
              size: stAfter.size,
              ino: stAfter.ino,
              tx: structuredClone(parsed)
            })
          }
          return parsed
        } catch {
          this.pushTransactionFileCache.delete(filePath)
          return null
        }
      })
    )

    const dirPrefix = `${dir}${path.sep}`
    for (const cachedPath of this.pushTransactionFileCache.keys()) {
      if (cachedPath.startsWith(dirPrefix) && !activePaths.has(cachedPath)) {
        this.pushTransactionFileCache.delete(cachedPath)
      }
    }

    const transactions = loaded.filter((t): t is PushTransaction => t !== null)
    transactions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return transactions
  }

  async readRecentReviewers(limit = 12): Promise<ZhiyuReviewer[]> {
    const filePath = this.getRecentReviewersPath()
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = recentReviewersFileSchema.parse(JSON.parse(raw))
      const sorted = [...parsed.items].sort(
        (a, b) => b.useCount - a.useCount || Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt)
      )
      const cap = Math.max(1, Math.min(30, Math.trunc(limit)))
      return sorted.slice(0, cap).map((r) => ({
        userId: r.userId,
        name: r.name,
        department: r.department,
        title: r.title,
        employeeNo: r.employeeNo
      }))
    } catch {
      return []
    }
  }

  async recordRecentReviewers(
    reviewers: ReadonlyArray<Pick<ZhiyuReviewer, 'userId' | 'name' | 'department' | 'title' | 'employeeNo'>>
  ): Promise<RecentReviewerRecord[]> {
    const valid = reviewers.filter((r) => r.userId.trim().length > 0 && r.name.trim().length > 0)
    if (valid.length === 0) return []
    const filePath = this.getRecentReviewersPath()
    let existingItems: RecentReviewerRecord[] = []
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const parsed = recentReviewersFileSchema.parse(JSON.parse(raw))
      existingItems = parsed.items
    } catch {
      existingItems = []
    }

    const byId = new Map<string, RecentReviewerRecord>()
    for (const item of existingItems) {
      byId.set(item.userId, { ...item })
    }
    const nowIso = new Date().toISOString()
    for (const r of valid) {
      const uid = r.userId.trim().slice(0, 120)
      const name = r.name.trim().slice(0, 120)
      const prev = byId.get(uid)
      byId.set(uid, {
        userId: uid,
        name,
        department: (r.department ?? '').trim().slice(0, 160) || prev?.department || '',
        title: (r.title ?? '').trim().slice(0, 160) || prev?.title || '',
        employeeNo: (r.employeeNo ?? '').trim().slice(0, 64) || prev?.employeeNo || '',
        lastUsedAt: nowIso,
        useCount: (prev?.useCount ?? 0) + 1
      })
    }

    const merged = [...byId.values()]
      .sort((a, b) => Date.parse(b.lastUsedAt) - Date.parse(a.lastUsedAt))
      .slice(0, 30)
    const validated = recentReviewersFileSchema.parse({
      version: 1,
      updatedAt: nowIso,
      items: merged
    })
    await atomicWriteJson0600(filePath, validated)
    return validated.items
  }

  private emitRoundChange(round: ReviewRoundFile): void {
    for (const listener of this.roundListeners) {
      listener(round)
    }
  }
}

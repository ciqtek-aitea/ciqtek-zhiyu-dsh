import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  pushTransactionSchema,
  recruitingPluginConfigSchema,
  reviewRoundFileSchema
} from '../../shared/schemas.js'
import type {
  PushTransaction,
  RecruitingPluginConfig,
  ReviewCandidate,
  ReviewRoundFile,
  RoundSummary
} from '../../shared/types.js'
import {
  resolveActiveRecruitingSkillsPathSync,
  resolveBundledRecruitingSkillsPath
} from './cli-runtime-manager.js'

export { resolveBundledRecruitingSkillsPath }

export type RoundChangeListener = (round: ReviewRoundFile) => void
export type ConfigChangeListener = (config: RecruitingPluginConfig) => void

export interface ConfigStoreOptions {
  hrWorkspace?: string
  defaultRecruitingSkillsPath?: string
  defaultLiepinSessionPath?: string
}

const DEFAULT_ZHIYU_ORIGIN = process.env.ZHIYU_ORIGIN || 'https://zhiyu.ciqtek.com'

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

export class ConfigStore {
  private hrWorkspace: string
  private readonly defaultRecruitingSkillsPath: string
  private readonly defaultLiepinSessionPath: string
  private readonly watchers = new Map<string, fsSync.FSWatcher>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  private readonly roundListeners = new Set<RoundChangeListener>()
  private readonly configListeners = new Set<ConfigChangeListener>()
  private cachedDispatcherSummaryOnly = true

  constructor(options: ConfigStoreOptions = {}) {
    this.hrWorkspace =
      options.hrWorkspace ?? path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench')
    this.defaultRecruitingSkillsPath = resolveActiveRecruitingSkillsPathSync({
      explicitPath: options.defaultRecruitingSkillsPath,
      hrWorkspace: this.hrWorkspace
    }).path
    this.defaultLiepinSessionPath =
      options.defaultLiepinSessionPath ??
      path.join(os.homedir(), '.local', 'share', 'recruiting-skills', 'sessions', 'liepin.json')
    this.hydrateCachedPreferencesSync()
  }

  private hydrateCachedPreferencesSync(): void {
    try {
      const raw = fsSync.readFileSync(this.getConfigPath(), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.dispatcherSummaryOnly === 'boolean') {
        this.cachedDispatcherSummaryOnly = parsed.dispatcherSummaryOnly
      }
    } catch {
      // Keep default `true` when config file does not exist yet
    }
  }

  getDispatcherSummaryOnlySync(): boolean {
    return this.cachedDispatcherSummaryOnly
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
      dispatcherSummaryOnly: true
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
            : defaults.dispatcherSummaryOnly
      }
      const validated = recruitingPluginConfigSchema.parse(merged)
      this.cachedDispatcherSummaryOnly = validated.dispatcherSummaryOnly
      return validated
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        const defaults = this.createDefaultConfig()
        await this.saveConfig(defaults)
        return defaults
      }
      throw error
    }
  }

  async saveConfig(config: RecruitingPluginConfig): Promise<RecruitingPluginConfig> {
    const validated = recruitingPluginConfigSchema.parse({
      ...config,
      attachmentPolicy: 'original-attachment-only'
    })
    await atomicWriteJson0600(this.getConfigPath(), validated)
    this.cachedDispatcherSummaryOnly = validated.dispatcherSummaryOnly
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
    const saved = await this.saveConfig(next)
    if (patch.hrWorkspace && patch.hrWorkspace !== this.hrWorkspace) {
      this.hrWorkspace = patch.hrWorkspace
      await atomicWriteJson0600(this.getConfigPath(), saved)
    }
    return saved
  }

  async readRound(roundId: string): Promise<ReviewRoundFile> {
    const filePath = this.getRoundFilePath(roundId)
    const raw = await fs.readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return reviewRoundFileSchema.parse(parsed)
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
    await atomicWriteJson0600(filePath, validated)
    this.emitRoundChange(validated)
    return validated
  }

  async updateCandidate(
    roundId: string,
    uid: string,
    patch: Partial<
      Pick<
        ReviewCandidate,
        'decision' | 'draftReason' | 'pushState' | 'aiDecision' | 'humanVerdict' | 'calibrationNote'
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
      ...(patch.pushState !== undefined ? { pushState: patch.pushState } : {})
    }
    const nextRound: ReviewRoundFile = {
      ...round,
      updatedAt: new Date().toISOString(),
      candidates: round.candidates.map((c, i) => (i === index ? updatedCandidate : c))
    }
    return this.writeRound(nextRound)
  }

  async listRounds(): Promise<RoundSummary[]> {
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

    const summaries: RoundSummary[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const round = await this.readRound(entry.name)
        summaries.push({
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
        })
      } catch {
        // Skip invalid/incomplete round directories safely
      }
    }

    summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return summaries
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
    await atomicWriteJson0600(filePath, validated)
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
        return []
      }
      throw err
    }

    const transactions: PushTransaction[] = []
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        const raw = await fs.readFile(path.join(dir, file), 'utf8')
        transactions.push(pushTransactionSchema.parse(JSON.parse(raw)))
      } catch {
        // Ignore malformed files
      }
    }
    transactions.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    return transactions
  }

  private emitRoundChange(round: ReviewRoundFile): void {
    for (const listener of this.roundListeners) {
      listener(round)
    }
  }
}

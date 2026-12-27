import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_ACCOUNT_SLOT_ID } from '../../shared/channels.js'
import type { PlatformId } from '../../shared/types.js'

export interface JobAliasGroupInput {
  jobId?: string | null
  encryptJobId?: string | null
  aliasJobIds?: ReadonlyArray<string | null | undefined>
  linkedPlatformJobIds?: ReadonlyArray<string | null | undefined>
  jobTitle?: string | null
}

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
  /** Optional slot-scoped alias map (`${platform}::${accountId}` -> aliasJobId -> canonicalJobId). */
  aliases?: Record<string, Record<string, string>>
  /** Optional slot-scoped canonical job title catalog (`${platform}::${accountId}` -> canonicalJobId -> jobTitle). */
  titles?: Record<string, Record<string, string>>
  /** Optional slot-scoped normalized titles known to belong to >=2 distinct active jobs. */
  ambiguousTitles?: Record<string, string[]>
}

const MAX_JOBS_PER_SLOT = 120

export function normalizeCanonicalJobTitle(title?: string | null): string {
  if (typeof title !== 'string') return ''
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function isPureNumericJobId(id: string): boolean {
  return /^\d+$/.test(id.trim())
}

export function isNumericEncryptedJobIdPair(a: string, b: string): boolean {
  const ca = a.trim()
  const cb = b.trim()
  if (!ca || !cb || ca === cb) return false
  return isPureNumericJobId(ca) !== isPureNumericJobId(cb)
}

export function collectDistinctJobIds(
  primary?: string | null,
  ...extras: Array<string | null | undefined | ReadonlyArray<string | null | undefined>>
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (val: string | null | undefined): void => {
    if (typeof val !== 'string') return
    const clean = val.trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  push(primary)
  for (const item of extras) {
    if (Array.isArray(item)) {
      for (const v of item) push(v)
    } else {
      push(item as string | null | undefined)
    }
  }
  return out
}

export function computeAmbiguousTitlesFromGroups(
  groups: ReadonlyArray<JobAliasGroupInput>
): Set<string> {
  // Collapse overlapping alias groups first so duplicate mentions of the same job never look ambiguous.
  const collapsed: Array<{ ids: Set<string>; normTitle: string }> = []
  for (const g of groups) {
    const ids = collectDistinctJobIds(
      g.jobId,
      g.encryptJobId,
      g.aliasJobIds,
      g.linkedPlatformJobIds
    )
    const normTitle = normalizeCanonicalJobTitle(g.jobTitle)
    if (ids.length === 0 || !normTitle) continue
    const matchingIndices: number[] = []
    for (let i = 0; i < collapsed.length; i += 1) {
      const existing = collapsed[i]!
      if (ids.some((id) => existing.ids.has(id))) {
        matchingIndices.push(i)
      }
    }
    if (matchingIndices.length === 0) {
      collapsed.push({ ids: new Set(ids), normTitle })
    } else {
      const primary = collapsed[matchingIndices[0]!]!
      for (const id of ids) primary.ids.add(id)
      for (let k = matchingIndices.length - 1; k >= 1; k -= 1) {
        const extra = collapsed[matchingIndices[k]!]!
        for (const id of extra.ids) primary.ids.add(id)
        collapsed.splice(matchingIndices[k]!, 1)
      }
    }
  }
  const countsByTitle = new Map<string, number>()
  for (const item of collapsed) {
    countsByTitle.set(item.normTitle, (countsByTitle.get(item.normTitle) ?? 0) + 1)
  }
  const ambiguous = new Set<string>()
  for (const [normTitle, count] of countsByTitle.entries()) {
    if (count >= 2) ambiguous.add(normTitle)
  }
  return ambiguous
}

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
      slots: {},
      aliases: {},
      titles: {},
      ambiguousTitles: {}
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
          slots: parsed.slots,
          aliases: parsed.aliases && typeof parsed.aliases === 'object' ? parsed.aliases : {},
          titles: parsed.titles && typeof parsed.titles === 'object' ? parsed.titles : {},
          ambiguousTitles:
            parsed.ambiguousTitles && typeof parsed.ambiguousTitles === 'object'
              ? parsed.ambiguousTitles
              : {}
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

  private resolveAliasRoot(aliasMap: Record<string, string>, rawId: string): string {
    let cur = rawId.trim()
    const visited = new Set<string>()
    while (cur && aliasMap[cur] && !visited.has(cur)) {
      visited.add(cur)
      cur = aliasMap[cur]!
    }
    return cur
  }

  private linkAliasesInSlot(
    state: PersistedJobRotationFile,
    slotKey: string,
    canonicalId: string,
    aliasIds: readonly string[]
  ): boolean {
    if (!state.aliases) state.aliases = {}
    let aliasMap = state.aliases[slotKey]
    if (!aliasMap) {
      aliasMap = {}
      state.aliases[slotKey] = aliasMap
    }
    let changed = false
    for (const rawAlias of aliasIds) {
      const alias = rawAlias.trim()
      if (!alias || alias === canonicalId) continue
      const prevRoot = this.resolveAliasRoot(aliasMap, alias)
      if (prevRoot !== canonicalId) {
        aliasMap[alias] = canonicalId
        changed = true
      }
      if (prevRoot && prevRoot !== canonicalId && prevRoot !== alias) {
        aliasMap[prevRoot] = canonicalId
        changed = true
      }
    }
    // Flatten pointers that pointed to merged aliases
    for (const [k, v] of Object.entries(aliasMap)) {
      if (k === canonicalId) {
        delete aliasMap[k]
        changed = true
        continue
      }
      const root = this.resolveAliasRoot(aliasMap, v)
      if (root !== v) {
        aliasMap[k] = root
        changed = true
      }
    }
    return changed
  }

  private rememberTitleInSlot(
    state: PersistedJobRotationFile,
    slotKey: string,
    canonicalId: string,
    jobTitle?: string | null
  ): boolean {
    const cleanId = canonicalId.trim()
    const cleanTitle = typeof jobTitle === 'string' && jobTitle.trim() ? jobTitle.trim() : ''
    if (!cleanId || !cleanTitle) return false
    if (!state.titles) state.titles = {}
    const titleMap = (state.titles[slotKey] ??= {})
    const aliasMap = state.aliases?.[slotKey] ?? {}
    const root = this.resolveAliasRoot(aliasMap, cleanId)
    let changed = false
    if (titleMap[root] !== cleanTitle) {
      titleMap[root] = cleanTitle
      changed = true
    }
    if (root !== cleanId && titleMap[cleanId] !== undefined) {
      delete titleMap[cleanId]
      changed = true
    }
    return changed
  }

  private lookupTitleInSlot(
    state: PersistedJobRotationFile,
    slotKey: string,
    ids: readonly string[]
  ): string | undefined {
    const slotMap = state.slots[slotKey] ?? {}
    const aliasMap = state.aliases?.[slotKey] ?? {}
    const titleMap = state.titles?.[slotKey] ?? {}
    for (const rawId of ids) {
      const cleanId = rawId.trim()
      if (!cleanId) continue
      const root = this.resolveAliasRoot(aliasMap, cleanId)
      const hit =
        slotMap[root]?.jobTitle ??
        slotMap[cleanId]?.jobTitle ??
        titleMap[root] ??
        titleMap[cleanId]
      if (hit && hit.trim()) return hit.trim()
    }
    return undefined
  }

  /**
   * Synchronously looks up persisted canonical job metadata (`jobTitle` + all known companion
   * `aliasJobIds`, e.g. BOSS numeric <-> encryptJobId) for a `(platform, accountId)` slot.
   */
  lookupKnownJobMetaSync(
    platform: PlatformId,
    accountId: string | null | undefined,
    ...ids: Array<string | null | undefined>
  ): { canonicalJobId: string; aliasJobIds: string[]; jobTitle: string | null } | null {
    const cleanIds = collectDistinctJobIds(ids[0], ids.slice(1))
    if (cleanIds.length === 0) return null
    const state = this.ensureLoadedSync()
    const slotKey = makeSlotKey(platform, accountId)
    const slotMap = state.slots[slotKey] ?? {}
    const aliasMap = state.aliases?.[slotKey] ?? {}
    const titleMap = state.titles?.[slotKey] ?? {}
    const roots = cleanIds.map((id) => this.resolveAliasRoot(aliasMap, id))
    const canonicalJobId =
      roots.find((r) => Boolean(slotMap[r] || titleMap[r])) ??
      cleanIds.find((id) => Boolean(slotMap[id] || titleMap[id])) ??
      roots[0] ??
      cleanIds[0]!
    const aliasSet = new Set<string>([canonicalJobId, ...cleanIds, ...roots])
    for (const [alias, target] of Object.entries(aliasMap)) {
      if (this.resolveAliasRoot(aliasMap, target) === canonicalJobId) {
        aliasSet.add(alias)
      }
    }
    const jobTitle = this.lookupTitleInSlot(state, slotKey, [...aliasSet]) ?? null
    if (!jobTitle && aliasSet.size <= cleanIds.length && !slotMap[canonicalJobId]) {
      return null
    }
    return {
      canonicalJobId,
      aliasJobIds: [...aliasSet],
      jobTitle
    }
  }

  private mergeSlotEntries(
    state: PersistedJobRotationFile,
    slotKey: string,
    targetKey: string,
    sourceKey: string
  ): boolean {
    if (!targetKey || !sourceKey || targetKey === sourceKey) return false
    const slotMap = state.slots[slotKey]
    if (!slotMap) return false
    const target = slotMap[targetKey]
    const source = slotMap[sourceKey]
    if (!source) {
      this.linkAliasesInSlot(state, slotKey, targetKey, [sourceKey])
      return false
    }
    if (!target) {
      slotMap[targetKey] = { ...source, jobId: targetKey }
      delete slotMap[sourceKey]
      this.linkAliasesInSlot(state, slotKey, targetKey, [sourceKey])
      if (source.jobTitle) {
        this.rememberTitleInSlot(state, slotKey, targetKey, source.jobTitle)
      }
      return true
    }
    const mergedTitle =
      target.jobTitle ||
      source.jobTitle ||
      this.lookupTitleInSlot(state, slotKey, [targetKey, sourceKey])
    const mergedLastGreetAtMs =
      target.lastGreetAtMs !== undefined && source.lastGreetAtMs !== undefined
        ? Math.max(target.lastGreetAtMs, source.lastGreetAtMs)
        : target.lastGreetAtMs ?? source.lastGreetAtMs
    slotMap[targetKey] = {
      jobId: targetKey,
      ...(mergedTitle ? { jobTitle: mergedTitle } : {}),
      lastRunAtMs: Math.max(target.lastRunAtMs, source.lastRunAtMs),
      ...(mergedLastGreetAtMs !== undefined ? { lastGreetAtMs: mergedLastGreetAtMs } : {}),
      runCount: target.runCount + source.runCount,
      totalGreets: target.totalGreets + source.totalGreets
    }
    delete slotMap[sourceKey]
    this.linkAliasesInSlot(state, slotKey, targetKey, [sourceKey])
    if (mergedTitle) {
      this.rememberTitleInSlot(state, slotKey, targetKey, mergedTitle)
    }
    return true
  }

  private getSlotAmbiguousTitleSet(
    state: PersistedJobRotationFile,
    slotKey: string,
    extraAmbiguous?: ReadonlySet<string>
  ): Set<string> {
    const out = new Set<string>(state.ambiguousTitles?.[slotKey] ?? [])
    if (extraAmbiguous) {
      for (const t of extraAmbiguous) out.add(t)
    }
    const slotMap = state.slots[slotKey] ?? {}
    const numericCountByTitle = new Map<string, number>()
    const nonNumericCountByTitle = new Map<string, number>()
    for (const [k, entry] of Object.entries(slotMap)) {
      const nt = normalizeCanonicalJobTitle(entry.jobTitle)
      if (!nt) continue
      if (isPureNumericJobId(k)) {
        numericCountByTitle.set(nt, (numericCountByTitle.get(nt) ?? 0) + 1)
      } else {
        nonNumericCountByTitle.set(nt, (nonNumericCountByTitle.get(nt) ?? 0) + 1)
      }
    }
    for (const [nt, cnt] of numericCountByTitle.entries()) {
      if (cnt >= 2) out.add(nt)
    }
    for (const [nt, cnt] of nonNumericCountByTitle.entries()) {
      if (cnt >= 2) out.add(nt)
    }
    return out
  }

  private coalesceSlotEntries(
    state: PersistedJobRotationFile,
    slotKey: string,
    extraAmbiguous?: ReadonlySet<string>
  ): boolean {
    const slotMap = state.slots[slotKey]
    if (!slotMap) return false
    const aliasMap = state.aliases?.[slotKey] ?? {}
    let changed = false

    // Pass 1: Merge any entries whose keys map to another canonical key via explicit aliasMap
    for (const key of Object.keys(slotMap)) {
      const root = this.resolveAliasRoot(aliasMap, key)
      if (root && root !== key) {
        if (this.mergeSlotEntries(state, slotKey, root, key)) {
          changed = true
        }
      }
    }

    // Pass 2: Merge unique pure-numeric vs non-numeric pairs sharing the exact same non-ambiguous normalized title
    const ambiguous = this.getSlotAmbiguousTitleSet(state, slotKey, extraAmbiguous)
    const keysByTitle = new Map<string, string[]>()
    for (const [key, entry] of Object.entries(slotMap)) {
      const nt = normalizeCanonicalJobTitle(entry.jobTitle)
      if (!nt || ambiguous.has(nt)) continue
      const list = keysByTitle.get(nt) ?? []
      list.push(key)
      keysByTitle.set(nt, list)
    }
    for (const keys of keysByTitle.values()) {
      if (keys.length !== 2) continue
      const [first, second] = keys
      if (first && second && isNumericEncryptedJobIdPair(first, second)) {
        if (this.mergeSlotEntries(state, slotKey, first, second)) {
          changed = true
        }
      }
    }
    return changed
  }

  registerJobAliasesSync(
    platform: PlatformId,
    accountId: string | null | undefined,
    groups: ReadonlyArray<JobAliasGroupInput>,
    options?: { replaceSlotSnapshot?: boolean }
  ): boolean {
    if (!groups || groups.length === 0) return false
    const state = this.ensureLoadedSync()
    const slotKey = makeSlotKey(platform, accountId)
    if (!state.aliases) state.aliases = {}
    if (!state.ambiguousTitles) state.ambiguousTitles = {}
    const slotMap = state.slots[slotKey] ?? {}
    const aliasMap = (state.aliases[slotKey] ??= {})
    let changed = false

    const newlyAmbiguous = computeAmbiguousTitlesFromGroups(groups)
    const existingAmbiguous = new Set<string>(
      options?.replaceSlotSnapshot ? [] : state.ambiguousTitles[slotKey] ?? []
    )
    for (const t of newlyAmbiguous) existingAmbiguous.add(t)
    const nextAmbiguousList = [...existingAmbiguous].sort()
    const prevAmbiguousList = state.ambiguousTitles[slotKey] ?? []
    if (
      nextAmbiguousList.length !== prevAmbiguousList.length ||
      nextAmbiguousList.some((v, i) => v !== prevAmbiguousList[i])
    ) {
      state.ambiguousTitles[slotKey] = nextAmbiguousList
      changed = true
    }

    for (const g of groups) {
      const ids = collectDistinctJobIds(
        g.jobId,
        g.encryptJobId,
        g.aliasJobIds,
        g.linkedPlatformJobIds
      )
      if (ids.length === 0) continue
      const roots = ids.map((id) => this.resolveAliasRoot(aliasMap, id))
      const existingRoot =
        roots.find((r) => Boolean(slotMap[r])) ??
        ids.find((id) => Boolean(slotMap[id])) ??
        roots[0] ??
        ids[0]!
      if (this.linkAliasesInSlot(state, slotKey, existingRoot, [...ids, ...roots])) {
        changed = true
      }
      for (const candidate of new Set([...ids, ...roots])) {
        if (candidate !== existingRoot && slotMap[candidate]) {
          if (this.mergeSlotEntries(state, slotKey, existingRoot, candidate)) {
            changed = true
          }
        }
      }
      const cleanTitle = typeof g.jobTitle === 'string' && g.jobTitle.trim() ? g.jobTitle.trim() : ''
      if (cleanTitle) {
        if (this.rememberTitleInSlot(state, slotKey, existingRoot, cleanTitle)) {
          changed = true
        }
        if (slotMap[existingRoot] && !slotMap[existingRoot]!.jobTitle) {
          slotMap[existingRoot]!.jobTitle = cleanTitle
          changed = true
        }
      }
    }

    if (this.coalesceSlotEntries(state, slotKey, existingAmbiguous)) {
      changed = true
    }
    if (changed) {
      state.updatedAt = new Date(this.now()).toISOString()
      this.cache = state
    }
    return changed
  }

  async registerJobAliases(
    platform: PlatformId,
    accountId: string | null | undefined,
    groups: ReadonlyArray<JobAliasGroupInput>,
    options?: { replaceSlotSnapshot?: boolean }
  ): Promise<void> {
    const changed = this.registerJobAliasesSync(platform, accountId, groups, options)
    if (changed && this.cache) {
      await this.persist(this.cache).catch(() => undefined)
    }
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
    encryptJobId?: string | null
    aliasJobIds?: ReadonlyArray<string | null | undefined>
    jobTitle?: string | null
    kind: 'sourcing' | 'greet'
  }): Promise<void> {
    const allIds = collectDistinctJobIds(params.jobId, params.encryptJobId, params.aliasJobIds)
    const cleanJobId = allIds[0] ?? ''
    if (!cleanJobId) return
    const state = this.ensureLoadedSync()
    const slotKey = makeSlotKey(params.platform, params.accountId)
    let slotMap = state.slots[slotKey]
    if (!slotMap) {
      slotMap = {}
      state.slots[slotKey] = slotMap
    }
    if (!state.aliases) state.aliases = {}
    const aliasMap = (state.aliases[slotKey] ??= {})
    const cleanTitle =
      typeof params.jobTitle === 'string' && params.jobTitle.trim() ? params.jobTitle.trim() : undefined
    const normTitle = normalizeCanonicalJobTitle(cleanTitle)

    // Priority 1: Explicit alias mapping
    const resolvedRoots = allIds.map((id) => this.resolveAliasRoot(aliasMap, id))
    let canonicalKey =
      resolvedRoots.find((r) => Boolean(slotMap[r])) ??
      allIds.find((id) => Boolean(slotMap[id])) ??
      resolvedRoots[0] ??
      cleanJobId

    // Priority 2: Numeric-vs-encrypted ID pair with identical non-ambiguous normalized title
    if (!slotMap[canonicalKey] && normTitle) {
      const ambiguous = this.getSlotAmbiguousTitleSet(state, slotKey)
      if (!ambiguous.has(normTitle)) {
        const matches = Object.entries(slotMap)
          .filter(
            ([existingKey, entry]) =>
              normalizeCanonicalJobTitle(entry.jobTitle) === normTitle &&
              allIds.some((id) => isNumericEncryptedJobIdPair(existingKey, id))
          )
          .map(([existingKey]) => existingKey)
        if (matches.length === 1) {
          canonicalKey = matches[0]!
        }
      }
    }

    // Link all companion IDs and merge any pre-existing duplicate entries among them
    this.linkAliasesInSlot(state, slotKey, canonicalKey, [...allIds, ...resolvedRoots])
    for (const id of new Set([...allIds, ...resolvedRoots])) {
      if (id !== canonicalKey && slotMap[id]) {
        this.mergeSlotEntries(state, slotKey, canonicalKey, id)
      }
    }

    const nowMs = this.now()
    const existing = slotMap[canonicalKey]
    const finalTitle =
      cleanTitle ?? existing?.jobTitle ?? this.lookupTitleInSlot(state, slotKey, [canonicalKey, ...allIds])
    if (finalTitle) {
      this.rememberTitleInSlot(state, slotKey, canonicalKey, finalTitle)
    }
    const next: JobRotationEntry = {
      jobId: canonicalKey,
      ...(finalTitle ? { jobTitle: finalTitle } : {}),
      lastRunAtMs: nowMs,
      ...(params.kind === 'greet'
        ? { lastGreetAtMs: nowMs }
        : existing?.lastGreetAtMs
          ? { lastGreetAtMs: existing.lastGreetAtMs }
          : {}),
      runCount: (existing?.runCount ?? 0) + (params.kind === 'sourcing' ? 1 : 0),
      totalGreets: (existing?.totalGreets ?? 0) + (params.kind === 'greet' ? 1 : 0)
    }
    slotMap[canonicalKey] = next
    this.coalesceSlotEntries(state, slotKey)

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
    activeJobs: ReadonlyArray<{
      jobId: string
      encryptJobId?: string | null
      aliasJobIds?: ReadonlyArray<string | null | undefined>
      linkedPlatformJobIds?: ReadonlyArray<string | null | undefined>
      jobTitle?: string | null
    }>
  ): JobRotationQueueItem[] {
    if (!activeJobs || activeJobs.length === 0) return []
    const state = this.ensureLoadedSync()
    const slotKey = makeSlotKey(platform, accountId)
    const activeAmbiguous = computeAmbiguousTitlesFromGroups(activeJobs)
    this.coalesceSlotEntries(state, slotKey, activeAmbiguous)
    const slotMap = state.slots[slotKey] ?? {}
    const aliasMap = state.aliases?.[slotKey] ?? {}
    const combinedAmbiguous = this.getSlotAmbiguousTitleSet(state, slotKey, activeAmbiguous)

    const seenCanonical = new Set<string>()
    const seenNonAmbiguousTitleToKey = new Map<string, string>()
    const items: JobRotationQueueItem[] = []
    for (let idx = 0; idx < activeJobs.length; idx += 1) {
      const raw = activeJobs[idx]!
      const allIds = collectDistinctJobIds(
        raw.jobId,
        raw.encryptJobId,
        raw.aliasJobIds,
        raw.linkedPlatformJobIds
      )
      const primaryId = allIds[0]
      if (!primaryId) continue
      const normTitle = normalizeCanonicalJobTitle(raw.jobTitle)

      // Determine canonical key across explicit aliases & non-ambiguous numeric-vs-encrypted title pairs
      const roots = allIds.map((id) => this.resolveAliasRoot(aliasMap, id))
      let canonicalId =
        roots.find((r) => seenCanonical.has(r) || Boolean(slotMap[r])) ??
        allIds.find((id) => seenCanonical.has(id) || Boolean(slotMap[id])) ??
        roots[0] ??
        primaryId

      if (normTitle && !combinedAmbiguous.has(normTitle)) {
        const priorSeenKey = seenNonAmbiguousTitleToKey.get(normTitle)
        if (priorSeenKey && allIds.some((id) => isNumericEncryptedJobIdPair(priorSeenKey, id))) {
          canonicalId = priorSeenKey
        } else if (!slotMap[canonicalId]) {
          const histMatch = Object.entries(slotMap)
            .filter(
              ([k, e]) =>
                normalizeCanonicalJobTitle(e.jobTitle) === normTitle &&
                allIds.some((id) => isNumericEncryptedJobIdPair(k, id))
            )
            .map(([k]) => k)
          if (histMatch.length === 1) {
            canonicalId = histMatch[0]!
          }
        }
      }

      if (seenCanonical.has(canonicalId)) continue
      seenCanonical.add(canonicalId)
      if (normTitle && !combinedAmbiguous.has(normTitle)) {
        seenNonAmbiguousTitleToKey.set(normTitle, canonicalId)
      }

      // Aggregate historical stats across canonicalId + all companion aliases if any remained split
      const histKeys = new Set<string>([canonicalId, ...allIds, ...roots])
      let lastRunAtMs = 0
      let runCount = 0
      let totalGreets = 0
      let histTitle: string | undefined
      for (const hk of histKeys) {
        const h = slotMap[hk]
        if (!h) continue
        if (h.lastRunAtMs > lastRunAtMs) lastRunAtMs = h.lastRunAtMs
        runCount += h.runCount
        totalGreets += h.totalGreets
        if (!histTitle && h.jobTitle) histTitle = h.jobTitle
      }
      items.push({
        jobId: primaryId,
        jobTitle: raw.jobTitle?.trim() || histTitle || primaryId,
        lastRunAtMs,
        runCount,
        totalGreets,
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

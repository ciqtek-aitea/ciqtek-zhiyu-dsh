import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { assertSafePlatformStatePathInVitest } from './safe-temp-dir.js'
import type {
  BossSessionFileData,
  BrowserCookieSnapshot,
  BrowserSessionSnapshot,
  FiftyOneJobNormalizedCookie,
  FiftyOneJobSessionFileData,
  LiepinSessionFileData,
  NormalizedCookie,
  PlatformId,
  ZhilianSessionFileData
} from '../../shared/types.js'

/**
 * STRICT INVARIANT (Browser -> Protocol ONLY):
 * This module ONLY reads cookies from DSH Desktop's readSessionSnapshot bridge and projects
 * them atomically to the private 0600 liepin.json session file.
 * It NEVER implements or calls any reverse cookie injection back into a browser partition.
 */

export type ElectronCookieLike = BrowserCookieSnapshot

export interface LiepinAuthCookieValidation {
  valid: boolean
  hasAuthCookie: boolean
  matchedAuthCookieNames: string[]
  hasReadableXsrfToken: boolean
  missingReasons: string[]
}

export interface WriteLiepinSessionOptions {
  filePath: string
  cookies: readonly ElectronCookieLike[]
  userAgent: string
  forbiddenRoots?: readonly string[]
  nowMs?: number
  /** A09: Optional slot identifier and monotonic sync epoch guard verified before lock & before final rename. */
  accountSlotId?: string
  syncEpoch?: number
  isCurrentEpoch?: () => boolean
}

export const SYNC_EPOCH_SUPERSEDED_CODE = 'SYNC_EPOCH_SUPERSEDED'

function createSyncEpochSupersededError(slotId?: string, syncEpoch?: number): Error & { code: string } {
  const detail = slotId ? ` (${slotId}${syncEpoch !== undefined ? `#${syncEpoch}` : ''})` : ''
  const err = new Error(`会话同步已被更新代次取代，已丢弃过期写入${detail}。`) as Error & {
    code: string
  }
  err.code = SYNC_EPOCH_SUPERSEDED_CODE
  return err
}

function assertEpochCurrentOrThrow(
  isCurrentEpoch?: () => boolean,
  slotId?: string,
  syncEpoch?: number
): void {
  if (isCurrentEpoch && !isCurrentEpoch()) {
    throw createSyncEpochSupersededError(slotId, syncEpoch)
  }
}

async function acquireSessionFileLock(params: {
  lockFile: string
  lockBusyCode: string
  isCurrentEpoch?: () => boolean
  accountSlotId?: string
  syncEpoch?: number
  maxWaitMs?: number
}): Promise<fs.FileHandle> {
  const deadline = Date.now() + (params.maxWaitMs ?? (params.isCurrentEpoch ? 500 : 0))
  for (;;) {
    assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
    try {
      return await fs.open(params.lockFile, 'wx', 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
        if (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15))
          continue
        }
        const busy = new Error(params.lockBusyCode) as Error & { code?: string }
        busy.code = params.lockBusyCode
        throw busy
      }
      throw err
    }
  }
}

export interface WriteLiepinSessionResult {
  sessionPath: string
  cookieCount: number
  updatedAt: string
  sha256: string
  session: LiepinSessionFileData
}

export interface ReadOnlyBrowserSessionSource {
  getCookies: () => Promise<readonly ElectronCookieLike[]>
  getUserAgent: () => string
}

const ALLOWED_LIEPIN_DOMAIN_RE = /^([a-z0-9-]+\.)*liepin\.com$/i
const VALID_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FIRST_PARTY_TOP_LEVEL_SITE = 'https://liepin.com'
const AUTH_COOKIE_NAMES = ['UniqueKey', 'liepin_login_valid', 'user_kind'] as const
const DEFAULT_MAC_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

export function isAllowedLiepinDomain(domain: string | undefined): boolean {
  if (!domain) return false
  const bare = domain.trim().toLowerCase().replace(/^\./, '')
  return ALLOWED_LIEPIN_DOMAIN_RE.test(bare)
}

export function normalizeChromeUserAgent(rawUa: string, appNames: readonly string[] = []): string {
  const input = (rawUa || '').trim()
  if (!input) return DEFAULT_MAC_CHROME_UA

  let cleaned = input
    // Strip Electron/<ver>
    .replace(/\s*Electron\/[^\s]+/gi, '')
    // Strip known desktop wrapper app tokens (DSH / workbench)
    .replace(/\s*deepseek-harness\/[^\s]+/gi, '')
    .replace(/\s*dsh-desktop\/[^\s]+/gi, '')
    .replace(/\s*zhiyu-recruiting-workbench\/[^\s]+/gi, '')
    .replace(/\s*知遇招聘工作台\/[^\s]+/gi, '')

  for (const appName of appNames) {
    const trimmed = appName.trim()
    if (!trimmed) continue
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    cleaned = cleaned.replace(new RegExp(`\\s*${escaped}\\/[^\\s]+`, 'gi'), '')
  }

  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim()
  if (!cleaned || !/Chrome\//i.test(cleaned)) {
    return DEFAULT_MAC_CHROME_UA
  }
  return cleaned
}

function isAllowedChipsPartition(cookie: ElectronCookieLike): 'none' | 'first_party' | 'reject' {
  if (cookie.partitionKeyOpaque || cookie.firstPartyDomain) {
    return 'reject'
  }
  const key = cookie.partitionKey
  if (key == null) {
    return cookie.partitioned ? 'reject' : 'none'
  }
  if (typeof key === 'string') {
    const trimmed = key.trim()
    if (!trimmed) {
      return cookie.partitioned ? 'reject' : 'none'
    }
    if (
      cookie.secure === true &&
      cookie.partitioned !== false &&
      trimmed === FIRST_PARTY_TOP_LEVEL_SITE
    ) {
      return 'first_party'
    }
    return 'reject'
  }
  if (typeof key !== 'object' || Array.isArray(key)) {
    return 'reject'
  }
  const keys = Object.keys(key)
  if (keys.length === 0 && !cookie.partitioned) {
    return 'none'
  }
  const onlyAllowedFields = keys.every(
    (field) => field === 'topLevelSite' || field === 'hasCrossSiteAncestor'
  )
  if (
    cookie.secure === true &&
    cookie.partitioned !== false &&
    onlyAllowedFields &&
    key.topLevelSite === FIRST_PARTY_TOP_LEVEL_SITE &&
    key.hasCrossSiteAncestor === false
  ) {
    return 'first_party'
  }
  return 'reject'
}

function cookieScopeKey(cookie: NormalizedCookie): string {
  return JSON.stringify([
    cookie.name,
    cookie.domain,
    cookie.hostOnly,
    cookie.path,
    cookie.partitionKey?.topLevelSite ?? null
  ])
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function filterAndNormalizeLiepinCookies(
  rawCookies: readonly ElectronCookieLike[],
  nowMs = Date.now()
): NormalizedCookie[] {
  const deduped = new Map<string, NormalizedCookie>()

  for (const raw of rawCookies) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (hasControlChar(raw.value) || raw.value.includes(';')) continue

    const rawDomain = (raw.domain ?? '').trim()
    if (!isAllowedLiepinDomain(rawDomain)) continue

    const bareDomain = rawDomain.toLowerCase().replace(/^\./, '')
    const hostOnly = raw.hostOnly !== undefined ? Boolean(raw.hostOnly) : !rawDomain.startsWith('.')
    const cookiePath = raw.path && raw.path.startsWith('/') ? raw.path : '/'
    if (hasControlChar(cookiePath)) continue

    const secure = Boolean(raw.secure)
    const httpOnly = Boolean(raw.httpOnly)

    const lowerName = raw.name.toLowerCase()
    if ((lowerName.startsWith('__secure-') || lowerName.startsWith('__host-')) && !secure) {
      continue
    }
    if (lowerName.startsWith('__host-') && (!hostOnly || cookiePath !== '/')) {
      continue
    }

    const partitionDecision = isAllowedChipsPartition(raw)
    if (partitionDecision === 'reject') {
      continue
    }

    let expiresAt: number | undefined
    if (
      !raw.session &&
      typeof raw.expirationDate === 'number' &&
      Number.isFinite(raw.expirationDate) &&
      raw.expirationDate > 0
    ) {
      const candidateMs = Math.round(raw.expirationDate * 1000)
      if (candidateMs <= nowMs) {
        continue
      }
      expiresAt = candidateMs
    }

    const normalized: NormalizedCookie = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath,
      hostOnly,
      secure,
      httpOnly,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(partitionDecision === 'first_party'
        ? {
            partitionKey: {
              topLevelSite: FIRST_PARTY_TOP_LEVEL_SITE,
              hasCrossSiteAncestor: false
            }
          }
        : {})
    }

    deduped.set(cookieScopeKey(normalized), normalized)
  }

  return [...deduped.values()]
}

export function validateLiepinAuthCookies(
  cookies: readonly NormalizedCookie[]
): LiepinAuthCookieValidation {
  const matchedAuthCookieNames = AUTH_COOKIE_NAMES.filter((authName) =>
    cookies.some((c) => c.name === authName && c.value.trim().length > 0)
  )
  const hasAuthCookie = matchedAuthCookieNames.length > 0
  const hasReadableXsrfToken = cookies.some(
    (c) => c.name === 'XSRF-TOKEN' && c.httpOnly === false && c.value.trim().length > 0
  )

  const missingReasons: string[] = []
  if (!hasAuthCookie) {
    missingReasons.push('缺少猎聘登录态核心 Cookie（UniqueKey / liepin_login_valid / user_kind）')
  }
  if (!hasReadableXsrfToken) {
    missingReasons.push('缺少非 HttpOnly 的 XSRF-TOKEN')
  }

  return {
    valid: hasAuthCookie && hasReadableXsrfToken,
    hasAuthCookie,
    matchedAuthCookieNames: [...matchedAuthCookieNames],
    hasReadableXsrfToken,
    missingReasons
  }
}

async function canonicalizeTarget(filePath: string): Promise<string> {
  let cursor = path.resolve(filePath)
  const trailing: string[] = []
  while (true) {
    try {
      const real = await fs.realpath(cursor)
      return path.join(real, ...trailing)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
      const parent = path.dirname(cursor)
      if (parent === cursor) return path.resolve(filePath)
      trailing.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

export async function assertSafeSessionFilePath(
  filePath: string,
  forbiddenRoots: readonly string[] = []
): Promise<string> {
  if (!filePath || !path.isAbsolute(filePath) || filePath.includes('\0')) {
    throw new Error('LIEPIN_SESSION_PATH_MUST_BE_ABSOLUTE')
  }

  const resolved = path.resolve(filePath)

  // Reject symlink on target file itself
  try {
    const targetStat = await fs.lstat(resolved)
    if (targetStat.isSymbolicLink()) {
      throw new Error('LIEPIN_SESSION_PATH_SYMLINK_FORBIDDEN')
    }
    if (!targetStat.isFile()) {
      throw new Error('LIEPIN_SESSION_PATH_NOT_FILE')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }
  }

  // Reject symlink on immediate parent directory (if it exists)
  const parentDir = path.dirname(resolved)
  try {
    const parentStat = await fs.lstat(parentDir)
    if (parentStat.isSymbolicLink()) {
      throw new Error('LIEPIN_SESSION_PATH_SYMLINK_FORBIDDEN')
    }
    if (!parentStat.isDirectory()) {
      throw new Error('LIEPIN_SESSION_PARENT_NOT_DIRECTORY')
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }
  }

  // Canonicalize (resolves OS root aliases like /var -> /private/var on macOS) and check repository boundaries
  const canonical = await canonicalizeTarget(resolved)
  for (const root of forbiddenRoots) {
    if (!root) continue
    const canonicalRoot = await canonicalizeTarget(root)
    if (canonical === canonicalRoot || canonical.startsWith(canonicalRoot + path.sep)) {
      throw new Error('LIEPIN_SESSION_PATH_INSIDE_REPOSITORY')
    }
  }

  // Also reject any ancestor directory containing a .git marker
  let gitCursor = path.dirname(canonical)
  while (true) {
    try {
      await fs.lstat(path.join(gitCursor, '.git'))
      throw new Error('LIEPIN_SESSION_PATH_INSIDE_REPOSITORY')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err
      }
    }
    const parent = path.dirname(gitCursor)
    if (parent === gitCursor) break
    gitCursor = parent
  }

  assertSafePlatformStatePathInVitest(canonical, 'SessionFileWriter')
  return canonical
}

export async function writeLiepinSessionAtomically(
  options: WriteLiepinSessionOptions
): Promise<WriteLiepinSessionResult> {
  const target = await assertSafeSessionFilePath(options.filePath, options.forbiddenRoots)
  const normalizedCookies = filterAndNormalizeLiepinCookies(options.cookies, options.nowMs)
  const validation = validateLiepinAuthCookies(normalizedCookies)

  if (!validation.valid) {
    const err = new Error(validation.missingReasons.join('；')) as Error & { code?: string }
    err.code = 'LIEPIN_COOKIES_INCOMPLETE'
    throw err
  }

  const cleanUa = normalizeChromeUserAgent(options.userAgent)
  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString()
  const sessionData: LiepinSessionFileData = {
    schemaVersion: 1,
    platform: 'liepin',
    source: 'desktop-browser-oneway',
    updatedAt,
    userAgent: cleanUa,
    cookieJar: normalizedCookies
  }

  const bytes = `${JSON.stringify(sessionData, null, 2)}\n`
  const sha256 = createHash('sha256').update(bytes).digest('hex')

  assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
  const parentDir = path.dirname(target)
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(parentDir, 0o700)
  }
  assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
  await assertSafeSessionFilePath(target, options.forbiddenRoots)

  const lockFile = `${target}.lock`
  const lockHandle = await acquireSessionFileLock({
    lockFile,
    lockBusyCode: 'LIEPIN_SESSION_LOCKED',
    isCurrentEpoch: options.isCurrentEpoch,
    accountSlotId: options.accountSlotId,
    syncEpoch: options.syncEpoch
  })

  const tempFile = `${target}.pending-${randomUUID()}`
  let ownLockStat: Awaited<ReturnType<fs.FileHandle['stat']>> | null = null
  let staged = false

  try {
    ownLockStat = await lockHandle.stat()
    // A09: Re-verify epoch AFTER acquiring the per-file lock BEFORE staging temp file!
    assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
    await lockHandle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8'
    )

    const tmpHandle = await fs.open(tempFile, 'wx', 0o600)
    staged = true
    try {
      await tmpHandle.writeFile(bytes, 'utf8')
      await tmpHandle.sync()
    } finally {
      await tmpHandle.close()
    }

    await assertSafeSessionFilePath(target, options.forbiddenRoots)
    // A09: Final commit-zone epoch check IMMEDIATELY before atomic rename; finally deletes staged tempFile!
    assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
    await fs.rename(tempFile, target)
    staged = false
    if (process.platform !== 'win32') {
      await fs.chmod(target, 0o600)
    }

    return {
      sessionPath: target,
      cookieCount: normalizedCookies.length,
      updatedAt,
      sha256,
      session: sessionData
    }
  } finally {
    try {
      if (staged) {
        await fs.rm(tempFile, { force: true })
      }
    } finally {
      try {
        const current = await fs.lstat(lockFile).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null
          throw err
        })
        if (
          current &&
          ownLockStat &&
          current.dev === ownLockStat.dev &&
          current.ino === ownLockStat.ino
        ) {
          await fs.unlink(lockFile)
        }
      } finally {
        await lockHandle.close()
      }
    }
  }
}

export async function syncBrowserSessionToLiepinFile(params: {
  source: ReadOnlyBrowserSessionSource
  filePath: string
  forbiddenRoots?: readonly string[]
  nowMs?: number
}): Promise<WriteLiepinSessionResult> {
  const cookies = await params.source.getCookies()
  const userAgent = params.source.getUserAgent()
  return writeLiepinSessionAtomically({
    filePath: params.filePath,
    cookies,
    userAgent,
    forbiddenRoots: params.forbiddenRoots,
    nowMs: params.nowMs
  })
}

export async function syncBrowserSnapshotToLiepinFile(params: {
  snapshot: BrowserSessionSnapshot
  filePath: string
  forbiddenRoots?: readonly string[]
  nowMs?: number
}): Promise<WriteLiepinSessionResult> {
  return writeLiepinSessionAtomically({
    filePath: params.filePath,
    cookies: params.snapshot.cookies,
    userAgent: params.snapshot.userAgent,
    forbiddenRoots: params.forbiddenRoots,
    nowMs: params.nowMs
  })
}

/* ============================================================================
 * Multi-Platform One-Way Read-Only Session Bridges (BOSS / Zhilian / 51job)
 * Strictly Browser -> 0600 Private Session File ONLY. Never mutates browser state.
 * ============================================================================ */

const ALLOWED_BOSS_DOMAIN_RE = /^([a-z0-9-]+\.)*zhipin\.com$/i
const ALLOWED_ZHILIAN_DOMAIN_RE = /^([a-z0-9-]+\.)*zhaopin\.com$/i
const FIFTYONEJOB_ALLOWED_HOSTS = new Set([
  'ehire.51job.com',
  'ehirej.51job.com',
  'mall.51job.com',
  'mallapi.51job.com',
  'cupid.51job.com',
  'open.51job.com'
])

export function isAllowedBossDomain(domain: string | undefined): boolean {
  if (!domain) return false
  const bare = domain.trim().toLowerCase().replace(/^\./, '')
  return ALLOWED_BOSS_DOMAIN_RE.test(bare)
}

export function isAllowedZhilianDomain(domain: string | undefined): boolean {
  if (!domain) return false
  const bare = domain.trim().toLowerCase().replace(/^\./, '')
  return ALLOWED_ZHILIAN_DOMAIN_RE.test(bare)
}

export function isAllowed51jobDomain(domain: string | undefined): boolean {
  if (!domain) return false
  const bare = domain.trim().toLowerCase().replace(/^\./, '')
  return bare === '51job.com' || FIFTYONEJOB_ALLOWED_HOSTS.has(bare)
}

function isCookieExpired(raw: ElectronCookieLike, nowMs: number): boolean {
  if (
    !raw.session &&
    typeof raw.expirationDate === 'number' &&
    Number.isFinite(raw.expirationDate) &&
    raw.expirationDate > 0
  ) {
    return Math.round(raw.expirationDate * 1000) <= nowMs
  }
  return false
}

export function formatCookieHeader(cookies: ReadonlyArray<{ name: string; value: string }>): string {
  const map = new Map<string, string>()
  for (const c of cookies) {
    if (!c.name || typeof c.value !== 'string') continue
    map.set(c.name, c.value)
  }
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
}

async function writePrivateSessionBytesAtomically(params: {
  filePath: string
  bytes: string
  forbiddenRoots?: readonly string[]
  lockBusyCode: string
  accountSlotId?: string
  syncEpoch?: number
  isCurrentEpoch?: () => boolean
}): Promise<{ sessionPath: string; sha256: string }> {
  assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
  const target = await assertSafeSessionFilePath(params.filePath, params.forbiddenRoots)
  const sha256 = createHash('sha256').update(params.bytes).digest('hex')

  assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
  const parentDir = path.dirname(target)
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(parentDir, 0o700)
  }
  assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
  await assertSafeSessionFilePath(target, params.forbiddenRoots)

  const lockFile = `${target}.lock`
  const lockHandle = await acquireSessionFileLock({
    lockFile,
    lockBusyCode: params.lockBusyCode,
    isCurrentEpoch: params.isCurrentEpoch,
    accountSlotId: params.accountSlotId,
    syncEpoch: params.syncEpoch
  })

  const tempFile = `${target}.pending-${randomUUID()}`
  let ownLockStat: Awaited<ReturnType<fs.FileHandle['stat']>> | null = null
  let staged = false

  try {
    ownLockStat = await lockHandle.stat()
    // A09: Re-verify epoch AFTER acquiring the per-file lock BEFORE staging temp file!
    assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
    await lockHandle.writeFile(
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      'utf8'
    )

    const tmpHandle = await fs.open(tempFile, 'wx', 0o600)
    staged = true
    try {
      await tmpHandle.writeFile(params.bytes, 'utf8')
      await tmpHandle.sync()
    } finally {
      await tmpHandle.close()
    }

    await assertSafeSessionFilePath(target, params.forbiddenRoots)
    // A09: Final commit-zone epoch check IMMEDIATELY before atomic rename; finally discards tempFile!
    assertEpochCurrentOrThrow(params.isCurrentEpoch, params.accountSlotId, params.syncEpoch)
    await fs.rename(tempFile, target)
    staged = false
    if (process.platform !== 'win32') {
      await fs.chmod(target, 0o600)
    }

    return { sessionPath: target, sha256 }
  } finally {
    try {
      if (staged) {
        await fs.rm(tempFile, { force: true })
      }
    } finally {
      try {
        const current = await fs.lstat(lockFile).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null
          throw err
        })
        if (
          current &&
          ownLockStat &&
          current.dev === ownLockStat.dev &&
          current.ino === ownLockStat.ino
        ) {
          await fs.unlink(lockFile)
        }
      } finally {
        await lockHandle.close()
      }
    }
  }
}

export interface BossAuthCookieValidation {
  valid: boolean
  hasWt2: boolean
  hasBst: boolean
  missingReasons: string[]
}

function bossCookieDomainPriority(bareDomain: string): number {
  if (bareDomain === 'www.zhipin.com') return 3
  if (bareDomain === 'zhipin.com') return 2
  return 1
}

function zhilianCookieDomainPriority(bareDomain: string): number {
  if (bareDomain === 'rd6.zhaopin.com') return 3
  if (bareDomain === 'zhaopin.com') return 2
  return 1
}

function shouldReplaceDedupedCookie(
  existing: { domain: string; path: string } | undefined,
  candidate: { domain: string; path: string },
  domainPriority: (bareDomain: string) => number
): boolean {
  if (!existing) return true
  const existingPrio = domainPriority(existing.domain)
  const candidatePrio = domainPriority(candidate.domain)
  if (candidatePrio !== existingPrio) {
    return candidatePrio > existingPrio
  }
  const existingIsRoot = existing.path === '/'
  const candidateIsRoot = candidate.path === '/'
  if (candidateIsRoot !== existingIsRoot) {
    return candidateIsRoot
  }
  return candidate.path.length <= existing.path.length
}

export function filterAndNormalizeBossCookies(
  rawCookies: readonly ElectronCookieLike[],
  nowMs = Date.now()
): Array<{ name: string; value: string; domain: string; path: string }> {
  const deduped = new Map<string, { name: string; value: string; domain: string; path: string }>()
  for (const raw of rawCookies) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (hasControlChar(raw.value) || raw.value.includes(';')) continue
    if (!isAllowedBossDomain(raw.domain)) continue
    if (isCookieExpired(raw, nowMs)) continue

    const bareDomain = (raw.domain ?? '').trim().toLowerCase().replace(/^\./, '')
    const cookiePath = raw.path && raw.path.startsWith('/') ? raw.path : '/'
    if (hasControlChar(cookiePath)) continue

    const candidate = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath
    }
    if (shouldReplaceDedupedCookie(deduped.get(raw.name), candidate, bossCookieDomainPriority)) {
      deduped.set(raw.name, candidate)
    }
  }
  return [...deduped.values()]
}

export function validateBossAuthCookies(
  cookies: ReadonlyArray<{ name: string; value: string }>
): BossAuthCookieValidation {
  const hasWt2 = cookies.some((c) => c.name === 'wt2' && c.value.trim().length > 0)
  const hasBst = cookies.some((c) => c.name === 'bst' && c.value.trim().length > 0)
  const missingReasons: string[] = []
  if (!hasWt2) {
    missingReasons.push('缺少 BOSS直聘 登录态核心 Cookie（wt2），请先在 BOSS直聘 页扫码登录')
  }
  return {
    valid: hasWt2,
    hasWt2,
    hasBst,
    missingReasons
  }
}

export interface WriteBossSessionResult {
  sessionPath: string
  cookieCount: number
  updatedAt: string
  sha256: string
  session: BossSessionFileData
}

export async function writeBossSessionAtomically(
  options: WriteLiepinSessionOptions
): Promise<WriteBossSessionResult> {
  const normalized = filterAndNormalizeBossCookies(options.cookies, options.nowMs)
  const validation = validateBossAuthCookies(normalized)
  if (!validation.valid) {
    const err = new Error(validation.missingReasons.join('；')) as Error & { code?: string }
    err.code = 'BOSS_COOKIES_INCOMPLETE'
    throw err
  }

  const cleanUa = normalizeChromeUserAgent(options.userAgent)
  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString()
  const sessionData: BossSessionFileData = {
    source: 'dsh-browser-oneway-sync',
    updatedAt,
    cookie: formatCookieHeader(normalized),
    userAgent: cleanUa,
    hasBst: validation.hasBst
  }

  const bytes = `${JSON.stringify(sessionData, null, 2)}\n`
  const { sessionPath, sha256 } = await writePrivateSessionBytesAtomically({
    filePath: options.filePath,
    bytes,
    forbiddenRoots: options.forbiddenRoots,
    lockBusyCode: 'BOSS_SESSION_LOCKED',
    accountSlotId: options.accountSlotId,
    syncEpoch: options.syncEpoch,
    isCurrentEpoch: options.isCurrentEpoch
  })

  return {
    sessionPath,
    cookieCount: normalized.length,
    updatedAt,
    sha256,
    session: sessionData
  }
}

export interface ZhilianAuthCookieValidation {
  valid: boolean
  hasAt: boolean
  hasRt: boolean
  deviceId: string | null
  deviceSn: string | null
  clientId: string | null
  missingReasons: string[]
}

export function filterAndNormalizeZhilianCookies(
  rawCookies: readonly ElectronCookieLike[],
  nowMs = Date.now()
): Array<{ name: string; value: string; domain: string; path: string }> {
  const deduped = new Map<string, { name: string; value: string; domain: string; path: string }>()
  for (const raw of rawCookies) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (hasControlChar(raw.value) || raw.value.includes(';')) continue
    if (!isAllowedZhilianDomain(raw.domain)) continue
    if (isCookieExpired(raw, nowMs)) continue

    const bareDomain = (raw.domain ?? '').trim().toLowerCase().replace(/^\./, '')
    const cookiePath = raw.path && raw.path.startsWith('/') ? raw.path : '/'
    if (hasControlChar(cookiePath)) continue

    const candidate = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath
    }
    if (shouldReplaceDedupedCookie(deduped.get(raw.name), candidate, zhilianCookieDomainPriority)) {
      deduped.set(raw.name, candidate)
    }
  }
  return [...deduped.values()]
}

export function validateZhilianAuthCookies(
  cookies: ReadonlyArray<{ name: string; value: string }>
): ZhilianAuthCookieValidation {
  const byName = new Map(cookies.map((c) => [c.name, c.value.trim()]))
  const at = byName.get('at') || ''
  const rt = byName.get('rt') || ''
  const clientId = byName.get('x-zp-client-id') || null
  const deviceId = byName.get('x-zp-device-id') || clientId || null
  const deviceSn = byName.get('x-zp-device-sn') || deviceId || null

  const missingReasons: string[] = []
  if (!at) missingReasons.push('缺少智联招聘核心 Cookie（at）')
  if (!rt) missingReasons.push('缺少智联招聘核心 Cookie（rt）')

  return {
    valid: Boolean(at && rt),
    hasAt: Boolean(at),
    hasRt: Boolean(rt),
    deviceId,
    deviceSn,
    clientId,
    missingReasons
  }
}

export interface WriteZhilianSessionResult {
  sessionPath: string
  cookieCount: number
  updatedAt: string
  sha256: string
  session: ZhilianSessionFileData
}

export async function writeZhilianSessionAtomically(
  options: WriteLiepinSessionOptions
): Promise<WriteZhilianSessionResult> {
  const normalized = filterAndNormalizeZhilianCookies(options.cookies, options.nowMs)
  const validation = validateZhilianAuthCookies(normalized)
  if (!validation.valid) {
    const err = new Error(validation.missingReasons.join('；')) as Error & { code?: string }
    err.code = 'ZHILIAN_COOKIES_INCOMPLETE'
    throw err
  }

  const byName = new Map(normalized.map((c) => [c.name, c.value.trim()]))
  const at = byName.get('at') ?? ''
  const rt = byName.get('rt') ?? ''
  const deviceId = validation.deviceId || 'dsh-browser-device'
  const deviceSn = validation.deviceSn || deviceId
  const cleanUa = normalizeChromeUserAgent(options.userAgent)
  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString()

  const sessionData: ZhilianSessionFileData = {
    source: 'dsh-browser-oneway-sync',
    updatedAt,
    userAgent: cleanUa,
    cookies: {
      at,
      rt,
      'x-zp-device-id': deviceId,
      'x-zp-device-sn': deviceSn,
      ...(validation.clientId ? { 'x-zp-client-id': validation.clientId } : {}),
      cookieHeader: formatCookieHeader(normalized)
    }
  }

  const bytes = `${JSON.stringify(sessionData, null, 2)}\n`
  const { sessionPath, sha256 } = await writePrivateSessionBytesAtomically({
    filePath: options.filePath,
    bytes,
    forbiddenRoots: options.forbiddenRoots,
    lockBusyCode: 'ZHILIAN_SESSION_LOCKED',
    accountSlotId: options.accountSlotId,
    syncEpoch: options.syncEpoch,
    isCurrentEpoch: options.isCurrentEpoch
  })

  return {
    sessionPath,
    cookieCount: normalized.length,
    updatedAt,
    sha256,
    session: sessionData
  }
}

export interface FiftyOneJobAuthCookieValidation {
  valid: boolean
  accessToken: string | null
  matchedTokenCookieName: 'FormalT' | 'kagi' | null
  missingReasons: string[]
}

function isValid51jobCookieValue(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f || value[i] === ';') return false
  }
  return true
}

export function filterAndNormalize51jobCookies(
  rawCookies: readonly ElectronCookieLike[],
  nowMs = Date.now()
): FiftyOneJobNormalizedCookie[] {
  const deduped = new Map<string, FiftyOneJobNormalizedCookie>()
  for (const raw of rawCookies) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (!isValid51jobCookieValue(raw.value)) continue

    const rawDomain = (raw.domain ?? '').trim()
    if (!isAllowed51jobDomain(rawDomain)) continue

    const bareDomain = rawDomain.toLowerCase().replace(/^\./, '')
    const hostOnly = raw.hostOnly !== undefined ? Boolean(raw.hostOnly) : !rawDomain.startsWith('.')
    const cookiePath = raw.path && raw.path.startsWith('/') ? raw.path : '/'
    if (hasControlChar(cookiePath)) continue

    const secure = raw.secure !== false
    const httpOnly = raw.httpOnly === true
    if (raw.name.startsWith('__Host-') && (!hostOnly || cookiePath !== '/' || !secure)) continue
    if (raw.name.startsWith('__Secure-') && !secure) continue

    let expiresAt: number | undefined
    if (
      !raw.session &&
      typeof raw.expirationDate === 'number' &&
      Number.isFinite(raw.expirationDate) &&
      raw.expirationDate > 0
    ) {
      const candidateMs = Math.round(raw.expirationDate * 1000)
      if (candidateMs <= nowMs) continue
      expiresAt = candidateMs
    }

    const item: FiftyOneJobNormalizedCookie = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath,
      hostOnly,
      secure,
      httpOnly,
      ...(expiresAt !== undefined ? { expiresAt } : {})
    }
    const key = `${item.name}|${item.domain}|${item.path}`
    deduped.set(key, item)
  }
  return [...deduped.values()]
}

export function validate51jobAuthCookies(
  cookies: readonly FiftyOneJobNormalizedCookie[]
): FiftyOneJobAuthCookieValidation {
  const formalT = cookies.find((c) => c.name === 'FormalT' && c.value.trim().length > 0)
  const kagi = cookies.find((c) => c.name === 'kagi' && c.value.trim().length > 0)
  const matched = formalT ?? kagi ?? null
  const missingReasons: string[] = []
  if (!matched) {
    missingReasons.push('缺少前程无忧登录态核心 Cookie（FormalT 或 kagi），请先在前程无忧页扫码登录')
  }
  return {
    valid: Boolean(matched),
    accessToken: matched ? matched.value.trim() : null,
    matchedTokenCookieName: formalT ? 'FormalT' : kagi ? 'kagi' : null,
    missingReasons
  }
}

export interface Exchange51jobTokenResult {
  ehireToken: string
  jwtToken: string
  hruid: string
  ctmid: string
  hruser: string | null
  identity: {
    accountId: string
    companyId: string
    name: string | null
  }
  extraFields: Record<string, string>
  expiresAt?: number
}

export async function exchange51jobSessionTokens(params: {
  accessToken: string
  cookies: readonly FiftyOneJobNormalizedCookie[]
  userAgent: string
  nowMs?: number
  fetchImpl?: typeof globalThis.fetch
}): Promise<Exchange51jobTokenResult> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch
  const nowMs = params.nowMs ?? Date.now()
  const ts = String(Math.floor(nowMs / 1000))
  const url = `https://mallapi.51job.com/mall-portal/auth/getToken?accesstoken=${encodeURIComponent(
    params.accessToken
  )}&_t=${ts}`

  const cookieHeader = formatCookieHeader(params.cookies)
  const response = await fetchFn(url, {
    method: 'GET',
    headers: {
      'user-agent': params.userAgent,
      accept: 'application/json, text/plain, */*',
      origin: 'https://mall.51job.com',
      referer: 'https://ehire.51job.com/',
      ...(cookieHeader ? { cookie: cookieHeader } : {})
    }
  })

  if (!response.ok) {
    const err = new Error(`前程无忧只读换取令牌失败（HTTP ${response.status}）`) as Error & {
      code?: string
    }
    err.code = response.status === 401 || response.status === 403 ? 'FIFTYONEJOB_LOGIN_REQUIRED' : 'FIFTYONEJOB_AUTH_HTTP_FAILED'
    throw err
  }

  const payload = (await response.json()) as Record<string, unknown>
  const statusOk =
    (payload.status !== undefined ? String(payload.status) === '1' : true) &&
    (payload.result !== undefined ? String(payload.result) === '1' : true) &&
    (payload.code !== undefined ? ['0', '200'].includes(String(payload.code)) : true) &&
    (payload.success !== undefined ? payload.success === true : true)

  const data =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? (payload.data as Record<string, unknown>)
      : null

  const hruid = data?.hruid !== undefined && data?.hruid !== null ? String(data.hruid).trim() : ''
  const ctmid = data?.ctmid !== undefined && data?.ctmid !== null ? String(data.ctmid).trim() : ''
  const ehireToken =
    typeof data?.ehireToken === 'string' && data.ehireToken.trim() ? data.ehireToken.trim() : ''
  const jwtToken =
    typeof data?.jwtToken === 'string' && data.jwtToken.trim() ? data.jwtToken.trim() : ''
  const hruser =
    typeof data?.hruser === 'string' && data.hruser.trim() ? data.hruser.trim() : null

  if (!statusOk || !data || !hruid || !ctmid || !ehireToken || !jwtToken) {
    const err = new Error('前程无忧会话身份换取未通过校验，请重新登录前程无忧后再同步') as Error & {
      code?: string
    }
    err.code = 'FIFTYONEJOB_LOGIN_IDENTITY_UNVERIFIED'
    throw err
  }

  const extraFields: Record<string, string> = {}
  for (const key of [
    'userType',
    'onlineType',
    'expireTime',
    'channelcode',
    'memberType',
    'accessKey'
  ]) {
    if (data[key] !== undefined && data[key] !== null) {
      extraFields[key] = String(data[key])
    }
  }

  let expiresAt: number | undefined
  if (data.expireTime !== undefined && data.expireTime !== null) {
    const valStr = String(data.expireTime).trim()
    const num = /^\d+(?:\.\d+)?$/.test(valStr) ? Number(valStr) : Date.parse(valStr)
    if (Number.isFinite(num)) {
      expiresAt = num < 1e12 ? num * 1000 : num
    }
  }

  return {
    ehireToken,
    jwtToken,
    hruid,
    ctmid,
    hruser,
    identity: {
      accountId: hruid,
      companyId: ctmid,
      name: hruser
    },
    extraFields,
    ...(expiresAt !== undefined ? { expiresAt } : {})
  }
}

export interface Write51jobSessionOptions extends WriteLiepinSessionOptions {
  fetchImpl?: typeof globalThis.fetch
  skipTokenExchange?: boolean
}

export interface Write51jobSessionResult {
  sessionPath: string
  cookieCount: number
  updatedAt: string
  sha256: string
  session: FiftyOneJobSessionFileData
}

export async function write51jobSessionAtomically(
  options: Write51jobSessionOptions
): Promise<Write51jobSessionResult> {
  const nowMs = options.nowMs ?? Date.now()
  const normalized = filterAndNormalize51jobCookies(options.cookies, nowMs)
  const validation = validate51jobAuthCookies(normalized)
  if (!validation.valid || !validation.accessToken) {
    const err = new Error(validation.missingReasons.join('；')) as Error & { code?: string }
    err.code = '51JOB_COOKIES_INCOMPLETE'
    throw err
  }

  const cleanUa = normalizeChromeUserAgent(options.userAgent)
  const updatedAt = new Date(nowMs).toISOString()

  assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
  let exchanged: Exchange51jobTokenResult | null = null
  if (!options.skipTokenExchange) {
    exchanged = await exchange51jobSessionTokens({
      accessToken: validation.accessToken,
      cookies: normalized,
      userAgent: cleanUa,
      nowMs,
      fetchImpl: options.fetchImpl
    })
    assertEpochCurrentOrThrow(options.isCurrentEpoch, options.accountSlotId, options.syncEpoch)
  }

  const sessionData: FiftyOneJobSessionFileData = {
    schemaVersion: 1,
    platform: '51job',
    source: 'dsh-browser-oneway-sync',
    updatedAt,
    ...(exchanged ? { verifiedAt: updatedAt } : {}),
    userAgent: cleanUa,
    cookies: normalized,
    ...(exchanged
      ? {
          ehireToken: exchanged.ehireToken,
          jwtToken: exchanged.jwtToken,
          hruid: exchanged.hruid,
          ctmid: exchanged.ctmid,
          ...(exchanged.hruser ? { hruser: exchanged.hruser } : {}),
          identity: exchanged.identity,
          ...exchanged.extraFields,
          ...(exchanged.expiresAt !== undefined ? { expiresAt: exchanged.expiresAt } : {})
        }
      : {})
  }

  const bytes = `${JSON.stringify(sessionData, null, 2)}\n`
  const { sessionPath, sha256 } = await writePrivateSessionBytesAtomically({
    filePath: options.filePath,
    bytes,
    forbiddenRoots: options.forbiddenRoots,
    lockBusyCode: '51JOB_SESSION_LOCKED',
    accountSlotId: options.accountSlotId,
    syncEpoch: options.syncEpoch,
    isCurrentEpoch: options.isCurrentEpoch
  })

  return {
    sessionPath,
    cookieCount: normalized.length,
    updatedAt,
    sha256,
    session: sessionData
  }
}

export type WritePlatformSessionResult =
  | WriteLiepinSessionResult
  | WriteBossSessionResult
  | WriteZhilianSessionResult
  | Write51jobSessionResult

export async function syncBrowserSnapshotToPlatformFile(params: {
  platform: PlatformId
  snapshot: BrowserSessionSnapshot
  filePath: string
  forbiddenRoots?: readonly string[]
  nowMs?: number
  fetchImpl?: typeof globalThis.fetch
  skip51jobTokenExchange?: boolean
  accountSlotId?: string
  syncEpoch?: number
  isCurrentEpoch?: () => boolean
}): Promise<WritePlatformSessionResult> {
  const baseOpts: WriteLiepinSessionOptions = {
    filePath: params.filePath,
    cookies: params.snapshot.cookies,
    userAgent: params.snapshot.userAgent,
    forbiddenRoots: params.forbiddenRoots,
    nowMs: params.nowMs,
    accountSlotId: params.accountSlotId,
    syncEpoch: params.syncEpoch,
    isCurrentEpoch: params.isCurrentEpoch
  }
  switch (params.platform) {
    case 'liepin':
      return writeLiepinSessionAtomically(baseOpts)
    case 'boss':
      return writeBossSessionAtomically(baseOpts)
    case 'zhilian':
      return writeZhilianSessionAtomically(baseOpts)
    case '51job':
      return write51jobSessionAtomically({
        ...baseOpts,
        fetchImpl: params.fetchImpl,
        skipTokenExchange: params.skip51jobTokenExchange
      })
  }
}

export async function syncBrowserSessionToPlatformFile(params: {
  platform: PlatformId
  source: ReadOnlyBrowserSessionSource
  filePath: string
  forbiddenRoots?: readonly string[]
  nowMs?: number
  fetchImpl?: typeof globalThis.fetch
  skip51jobTokenExchange?: boolean
}): Promise<WritePlatformSessionResult> {
  const cookies = await params.source.getCookies()
  const userAgent = params.source.getUserAgent()
  return syncBrowserSnapshotToPlatformFile({
    platform: params.platform,
    snapshot: { cookies, userAgent, url: '' },
    filePath: params.filePath,
    forbiddenRoots: params.forbiddenRoots,
    nowMs: params.nowMs,
    fetchImpl: params.fetchImpl,
    skip51jobTokenExchange: params.skip51jobTokenExchange
  })
}

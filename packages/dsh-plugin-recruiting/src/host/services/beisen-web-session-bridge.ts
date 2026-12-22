import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  BeisenNormalizedCookie,
  BeisenWebSessionFileData,
  BrowserCookieSnapshot,
  BrowserSessionSnapshot,
  DesktopBrowserBeisenIdentity
} from '../../shared/types.js'
import { BeisenWebProtocolError } from './beisen-web-quark.js'
import { normalizeChromeUserAgent } from './liepin-cookie-bridge.js'

/**
 * STRICT INVARIANT (Browser -> Protocol ONLY):
 * This module ONLY reads snapshots from DSH Desktop's read-only `readSessionSnapshot` bridge
 * and projects `italent.cn` cookies atomically into the local 0600 Beisen web session file.
 * It NEVER implements or invokes any reverse cookie write back into an Electron browser partition.
 */

export const BEISEN_WEB_ORIGIN = 'https://cloud.italent.cn' as const
const ALLOWED_BEISEN_DOMAIN_RE = /^([a-z0-9-]+\.)*italent\.cn$/i
const VALID_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FIRST_PARTY_SITES = new Set(['https://italent.cn', 'https://cloud.italent.cn'])

export function defaultBeisenWebStateDir(): string {
  const override = process.env.DSH_BEISEN_WEB_STATE_DIR?.trim()
  if (override) {
    return path.resolve(override.replace(/^~(?=$|\/|\\)/, os.homedir()))
  }
  return path.join(os.homedir(), '.local', 'state', 'beisen-web')
}

export function defaultBeisenWebSessionPath(stateDir = defaultBeisenWebStateDir()): string {
  return path.join(stateDir, 'session.json')
}

export function defaultBeisenScreeningLedgerDir(stateDir = defaultBeisenWebStateDir()): string {
  return path.join(stateDir, 'screening-ledger')
}

export function defaultLegacyBeisenScreeningLedgerDir(): string {
  return path.join(os.homedir(), '.local', 'state', 'beisen-screening-protocol')
}

export function computeHostFingerprint(): string {
  let username = ''
  try {
    username = os.userInfo().username
  } catch {
    username = process.env.USER || process.env.USERNAME || ''
  }
  return createHash('sha256')
    .update(`${os.hostname()}\0${os.platform()}\0${os.arch()}\0${username}`)
    .digest('hex')
}

export function isAllowedBeisenDomain(domain: string | undefined): boolean {
  if (!domain) return false
  const bare = domain.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  return ALLOWED_BEISEN_DOMAIN_RE.test(bare)
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function inspectBeisenChipsPartition(
  cookie: BrowserCookieSnapshot
): { decision: 'none' | 'reject' } | { decision: 'first_party'; topLevelSite: 'https://italent.cn' | 'https://cloud.italent.cn' } {
  if (cookie.partitionKeyOpaque || cookie.firstPartyDomain) {
    return { decision: 'reject' }
  }
  const key = cookie.partitionKey
  if (key == null) {
    return { decision: cookie.partitioned ? 'reject' : 'none' }
  }
  if (typeof key === 'string') {
    const trimmed = key.trim()
    if (!trimmed) {
      return { decision: cookie.partitioned ? 'reject' : 'none' }
    }
    if (cookie.secure === true && cookie.partitioned !== false && FIRST_PARTY_SITES.has(trimmed)) {
      return {
        decision: 'first_party',
        topLevelSite: trimmed as 'https://italent.cn' | 'https://cloud.italent.cn'
      }
    }
    return { decision: 'reject' }
  }
  if (typeof key !== 'object' || Array.isArray(key)) {
    return { decision: 'reject' }
  }
  const keys = Object.keys(key)
  if (keys.length === 0 && !cookie.partitioned) {
    return { decision: 'none' }
  }
  const onlyAllowed = keys.every(
    (field) => field === 'topLevelSite' || field === 'hasCrossSiteAncestor'
  )
  const site = typeof key.topLevelSite === 'string' ? key.topLevelSite.trim() : ''
  if (
    cookie.secure === true &&
    cookie.partitioned !== false &&
    onlyAllowed &&
    FIRST_PARTY_SITES.has(site) &&
    key.hasCrossSiteAncestor === false
  ) {
    return {
      decision: 'first_party',
      topLevelSite: site as 'https://italent.cn' | 'https://cloud.italent.cn'
    }
  }
  return { decision: 'reject' }
}

function cookieScopeKey(cookie: BeisenNormalizedCookie): string {
  return JSON.stringify([
    cookie.name,
    cookie.domain,
    cookie.hostOnly,
    cookie.path,
    cookie.partitionKey?.topLevelSite ?? null
  ])
}

export function filterAndNormalizeBeisenCookies(
  rawCookies: readonly BrowserCookieSnapshot[],
  nowMs = Date.now()
): BeisenNormalizedCookie[] {
  const deduped = new Map<string, BeisenNormalizedCookie>()

  for (const raw of rawCookies) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (hasControlChar(raw.value) || raw.value.includes(';')) continue

    const rawDomain = (raw.domain ?? '').trim()
    if (!isAllowedBeisenDomain(rawDomain)) continue

    const bareDomain = rawDomain.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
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

    const partitionRes = inspectBeisenChipsPartition(raw)
    if (partitionRes.decision === 'reject') {
      continue
    }

    let expiresAt: number | undefined
    if (
      !raw.session &&
      typeof raw.expirationDate === 'number' &&
      Number.isFinite(raw.expirationDate) &&
      raw.expirationDate > 0
    ) {
      const candidateMs = Math.round(raw.expirationDate * 1_000)
      if (candidateMs <= nowMs) {
        continue
      }
      expiresAt = candidateMs
    }

    const normalized: BeisenNormalizedCookie = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath,
      hostOnly,
      secure,
      httpOnly,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(partitionRes.decision === 'first_party'
        ? {
            partitionKey: {
              topLevelSite: partitionRes.topLevelSite,
              hasCrossSiteAncestor: false
            }
          }
        : {})
    }

    deduped.set(cookieScopeKey(normalized), normalized)
  }

  return [...deduped.values()]
}

export interface BeisenAuthCookieValidation {
  readonly valid: boolean
  readonly cookieCount: number
  readonly missingReasons: string[]
}

export function validateBeisenAuthCookies(
  cookies: readonly BeisenNormalizedCookie[]
): BeisenAuthCookieValidation {
  const nonEmpty = cookies.filter((c) => c.value.trim().length > 0)
  const missingReasons: string[] = []
  if (nonEmpty.length === 0) {
    missingReasons.push('未检测到有效的 italent.cn 北森登录 Cookie')
  }
  return {
    valid: missingReasons.length === 0,
    cookieCount: nonEmpty.length,
    missingReasons
  }
}

function sanitizeBeisenReferer(rawUrl: string | undefined): string {
  if (!rawUrl || !rawUrl.trim()) return `${BEISEN_WEB_ORIGIN}/`
  try {
    const u = new URL(rawUrl)
    if (u.origin === BEISEN_WEB_ORIGIN && !/^\/errors\//i.test(u.pathname || '')) {
      return `${BEISEN_WEB_ORIGIN}${u.pathname || '/'}`
    }
  } catch {
    // Fallback below
  }
  return `${BEISEN_WEB_ORIGIN}/`
}

function assertNotForbiddenPath(filePath: string, forbiddenRoots: readonly string[] = []): void {
  const resolved = path.resolve(filePath)
  for (const root of forbiddenRoots) {
    const resolvedRoot = path.resolve(root)
    if (resolved === resolvedRoot || resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`BEISEN_SESSION_FORBIDDEN_PATH: 禁止将会话快照写入受保护目录`)
    }
  }
}

export async function writeJsonFileAtomically0600(filePath: string, data: unknown): Promise<void> {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.chmod(dir, 0o700).catch(() => undefined)

  const tempPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${randomUUID()}.tmp`)
  const content = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync().catch(() => undefined)
  } finally {
    await handle.close()
  }
  await fs.chmod(tempPath, 0o600).catch(() => undefined)
  await fs.rename(tempPath, resolved)
  await fs.chmod(resolved, 0o600).catch(() => undefined)
}

export interface SyncBeisenSnapshotOptions {
  filePath: string
  snapshot: BrowserSessionSnapshot
  beisenIdentity?: DesktopBrowserBeisenIdentity
  forbiddenRoots?: readonly string[]
  hostFingerprint?: string
  nowMs?: number
}

export function computeBeisenCookieFingerprint(
  cookies: readonly BeisenNormalizedCookie[]
): string {
  const canonical = [...cookies]
    .map((c) => [
      c.name,
      c.domain,
      c.hostOnly,
      c.path,
      c.partitionKey?.topLevelSite ?? null,
      c.value
    ])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

export interface SyncBeisenSnapshotResult {
  readonly sessionPath: string
  readonly cookieCount: number
  readonly updatedAt: string
  readonly sha256: string
  readonly cookiesChanged: boolean
  readonly session: BeisenWebSessionFileData
}

export async function syncBrowserSnapshotToBeisenFile(
  options: SyncBeisenSnapshotOptions
): Promise<SyncBeisenSnapshotResult> {
  assertNotForbiddenPath(options.filePath, options.forbiddenRoots)

  const nowMs = options.nowMs ?? Date.now()
  const cookies = filterAndNormalizeBeisenCookies(options.snapshot.cookies ?? [], nowMs)
  const validation = validateBeisenAuthCookies(cookies)
  if (!validation.valid) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_AUTH_EXPIRED',
      validation.missingReasons.join('；'),
      '请前往知遇左侧「北森」页面登录本人北森账号后重试。'
    )
  }

  const targetHostFingerprint = options.hostFingerprint ?? computeHostFingerprint()
  const existing = await readBeisenWebSessionFile(options.filePath, {
    expectedHostFingerprint: targetHostFingerprint,
    ignoreHostMismatch: true
  }).catch(() => null)

  const existingHostMatches = Boolean(
    existing &&
      (!existing.hostFingerprint?.trim() || existing.hostFingerprint === targetHostFingerprint)
  )
  const cookiesChanged =
    !existing ||
    !existingHostMatches ||
    computeBeisenCookieFingerprint(existing.cookies) !== computeBeisenCookieFingerprint(cookies)

  const userAgent = normalizeChromeUserAgent(options.snapshot.userAgent)
  const incomingIdentity = options.beisenIdentity ?? options.snapshot.beisenIdentity
  const incomingTenantId =
    incomingIdentity?.tenantId &&
    Number.isSafeInteger(incomingIdentity.tenantId) &&
    incomingIdentity.tenantId > 0
      ? incomingIdentity.tenantId
      : null
  const incomingOperatorUserId =
    incomingIdentity?.operatorUserId &&
    Number.isSafeInteger(incomingIdentity.operatorUserId) &&
    incomingIdentity.operatorUserId > 0
      ? incomingIdentity.operatorUserId
      : null
  const incomingOperatorName =
    typeof incomingIdentity?.operatorName === 'string' && incomingIdentity.operatorName.trim()
      ? incomingIdentity.operatorName.trim()
      : null

  // NEVER glue a previous operator's cached identity onto changed cookies when the browser snapshot
  // omitted `beisenIdentity` (e.g. HR relogged or switched accounts); clear identity so live verify
  // resolves the true operator from iTalentHome.
  const canInheritExistingIdentity = !cookiesChanged && existingHostMatches
  const tenantId =
    incomingTenantId ?? (canInheritExistingIdentity ? (existing?.identity.tenantId ?? null) : null)
  const operatorUserId =
    incomingOperatorUserId ??
    (canInheritExistingIdentity ? (existing?.identity.operatorUserId ?? null) : null)
  const sameExistingOperator =
    existingHostMatches &&
    operatorUserId !== null &&
    existing?.identity.operatorUserId === operatorUserId
  // NEVER pair an old operator's cached name with a different operatorUserId.
  const operatorName =
    incomingOperatorName ?? (sameExistingOperator ? (existing?.identity.operatorName ?? null) : null)

  const rule =
    incomingIdentity?.rule !== undefined
      ? incomingIdentity.rule
      : (existing?.quarkRuntimeCheck.rule ?? null)
  const hookOverride =
    incomingIdentity?.hookOverride !== undefined
      ? Boolean(incomingIdentity.hookOverride)
      : (existing?.quarkRuntimeCheck.hookOverride ?? false)

  const updatedAt = new Date(nowMs).toISOString()
  const sha256 = createHash('sha256')
    .update(JSON.stringify({ cookies, userAgent, tenantId, operatorUserId }))
    .digest('hex')

  const session: BeisenWebSessionFileData = {
    schemaVersion: 1,
    source: 'dsh_desktop_webview',
    hostFingerprint: targetHostFingerprint,
    updatedAt,
    origin: BEISEN_WEB_ORIGIN,
    userAgent,
    referer: sanitizeBeisenReferer(options.snapshot.url),
    identity: {
      tenantId,
      operatorUserId,
      operatorName
    },
    quarkRuntimeCheck: {
      rule,
      hookOverride
    },
    cookies,
    sha256
  }

  await writeJsonFileAtomically0600(options.filePath, session)

  return {
    sessionPath: path.resolve(options.filePath),
    cookieCount: cookies.length,
    updatedAt,
    sha256,
    cookiesChanged,
    session
  }
}

export async function readBeisenWebSessionFile(
  filePath: string,
  options?: { expectedHostFingerprint?: string; ignoreHostMismatch?: boolean }
): Promise<BeisenWebSessionFileData | null> {
  const resolved = path.resolve(filePath)
  let stat
  try {
    stat = await fs.lstat(resolved)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_AUTH_EXPIRED',
      '北森本机会话文件类型非法（禁止软链接或目录），已拒绝加载。'
    )
  }

  const raw = await fs.readFile(resolved, 'utf8')
  const parsed = JSON.parse(raw) as Partial<BeisenWebSessionFileData>
  if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.cookies)) {
    return null
  }

  const expectedHost = options?.expectedHostFingerprint ?? computeHostFingerprint()
  if (
    !options?.ignoreHostMismatch &&
    typeof parsed.hostFingerprint === 'string' &&
    parsed.hostFingerprint.trim() &&
    parsed.hostFingerprint !== expectedHost
  ) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_IDENTITY_MISMATCH',
      '北森个人会话快照与当前主机指纹不匹配（禁止跨机复用），已拒绝加载。',
      '请在当前电脑知遇左侧「北森」页面重新登录。'
    )
  }

  return parsed as BeisenWebSessionFileData
}

export async function updateBeisenWebSessionFileDelta(
  filePath: string,
  delta: {
    cookies?: readonly BeisenNormalizedCookie[]
    identity?: Partial<BeisenWebSessionFileData['identity']>
  },
  options?: { expectedHostFingerprint?: string }
): Promise<BeisenWebSessionFileData | null> {
  const current = await readBeisenWebSessionFile(filePath, {
    expectedHostFingerprint: options?.expectedHostFingerprint
  })
  if (!current) return null

  const nextCookies = delta.cookies ?? current.cookies
  const nextIdentity = {
    tenantId:
      delta.identity?.tenantId !== undefined ? delta.identity.tenantId : current.identity.tenantId,
    operatorUserId:
      delta.identity?.operatorUserId !== undefined
        ? delta.identity.operatorUserId
        : current.identity.operatorUserId,
    operatorName:
      delta.identity?.operatorName !== undefined
        ? delta.identity.operatorName
        : current.identity.operatorName
  }

  const sha256 = createHash('sha256')
    .update(
      JSON.stringify({
        cookies: nextCookies,
        userAgent: current.userAgent,
        tenantId: nextIdentity.tenantId,
        operatorUserId: nextIdentity.operatorUserId
      })
    )
    .digest('hex')

  const next: BeisenWebSessionFileData = {
    ...current,
    updatedAt: new Date().toISOString(),
    identity: nextIdentity,
    cookies: nextCookies,
    sha256
  }
  await writeJsonFileAtomically0600(filePath, next)
  return next
}

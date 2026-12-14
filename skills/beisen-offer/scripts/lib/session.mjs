import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BEISEN_WEB_ORIGIN, BeisenOfferError } from './quark.mjs'

const ALLOWED_BEISEN_DOMAIN_RE = /^([a-z0-9-]+\.)*italent\.cn$/i
const VALID_COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const DEFAULT_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export function defaultBeisenStateDir() {
  const override = process.env.DSH_BEISEN_WEB_STATE_DIR?.trim() || process.env.BEISEN_OFFER_STATE_DIR?.trim()
  if (override) {
    return path.resolve(override.replace(/^~(?=$|\/|\\)/, os.homedir()))
  }
  return path.join(os.homedir(), '.local', 'state', 'beisen-web')
}

export function defaultBeisenSessionPath(stateDir = defaultBeisenStateDir()) {
  return path.join(stateDir, 'session.json')
}

export function defaultOfferLedgerDir(stateDir = defaultBeisenStateDir()) {
  return path.join(stateDir, 'offer-ledger')
}

export function computeHostFingerprint() {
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

export function isAllowedBeisenDomain(domain) {
  if (!domain || typeof domain !== 'string') return false
  const bare = domain.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
  return ALLOWED_BEISEN_DOMAIN_RE.test(bare)
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function filterAndNormalizeBeisenCookies(rawCookies, nowMs = Date.now()) {
  const deduped = new Map()
  for (const raw of rawCookies || []) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.value !== 'string') continue
    if (!VALID_COOKIE_NAME_RE.test(raw.name)) continue
    if (hasControlChar(raw.value) || raw.value.includes(';')) continue
    const rawDomain = String(raw.domain ?? '').trim()
    if (!isAllowedBeisenDomain(rawDomain)) continue
    const bareDomain = rawDomain.toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
    const hostOnly = raw.hostOnly !== undefined ? Boolean(raw.hostOnly) : !rawDomain.startsWith('.')
    const cookiePath = raw.path && String(raw.path).startsWith('/') ? String(raw.path) : '/'
    if (hasControlChar(cookiePath)) continue

    let expiresAt
    if (typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0) {
      if (raw.expiresAt <= nowMs) continue
      expiresAt = raw.expiresAt
    } else if (!raw.session && typeof raw.expirationDate === 'number' && Number.isFinite(raw.expirationDate) && raw.expirationDate > 0) {
      const ms = Math.round(raw.expirationDate * 1_000)
      if (ms <= nowMs) continue
      expiresAt = ms
    }

    const normalized = {
      name: raw.name,
      value: raw.value,
      domain: bareDomain,
      path: cookiePath,
      hostOnly,
      secure: Boolean(raw.secure),
      httpOnly: Boolean(raw.httpOnly),
      ...(expiresAt !== undefined ? { expiresAt } : {})
    }
    deduped.set(JSON.stringify([normalized.name, normalized.domain, normalized.hostOnly, normalized.path]), normalized)
  }
  return [...deduped.values()]
}

export async function writeJsonFileAtomically0600(filePath, data) {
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

/**
 * Strictly READ-ONLY loader for host-bound 0600 Beisen personal-web session files.
 * Never writes back to browser partitions or mutates DSH's synced session.json during reads.
 */
export async function readBeisenSessionFileReadOnly(filePath = defaultBeisenSessionPath(), options = {}) {
  const resolved = path.resolve(filePath)
  let stat
  try {
    stat = await fs.lstat(resolved)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new BeisenOfferError(
        'BEISEN_WEB_AUTH_EXPIRED',
        '未检测到本机北森个人会话快照文件。',
        { remediation: '请先在知遇左侧「北森」页登录本人北森账号，或使用 beisen-offer auth import-cookies 导入。' }
      )
    }
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new BeisenOfferError(
      'BEISEN_WEB_AUTH_EXPIRED',
      '北森会话文件类型非法（禁止软链接或目录），已拒绝加载。'
    )
  }

  const raw = await fs.readFile(resolved, 'utf8')
  const parsed = JSON.parse(raw)
  if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.cookies) || parsed.cookies.length === 0) {
    throw new BeisenOfferError(
      'BEISEN_WEB_AUTH_EXPIRED',
      '北森会话文件格式非法或不含有效 italent.cn Cookie。'
    )
  }

  const expectedHost = options.expectedHostFingerprint ?? computeHostFingerprint()
  if (
    !options.ignoreHostMismatch &&
    typeof parsed.hostFingerprint === 'string' &&
    parsed.hostFingerprint.trim() &&
    parsed.hostFingerprint !== expectedHost
  ) {
    throw new BeisenOfferError(
      'BEISEN_WEB_IDENTITY_MISMATCH',
      '北森个人会话快照与当前主机指纹不匹配（禁止跨机复用），已拒绝加载。',
      { remediation: '请在当前主机重新登录北森或重新导入本人会话。' }
    )
  }

  return parsed
}

/**
 * One-way import of browser-exported italent.cn cookies into a dedicated 0600 host-bound file.
 * Never touches any browser cookie store.
 */
export async function importBeisenCookiesToFile({
  filePath,
  rawCookies,
  userAgent = DEFAULT_CHROME_UA,
  identity = {},
  hostFingerprint = computeHostFingerprint(),
  nowMs = Date.now()
}) {
  const cookies = filterAndNormalizeBeisenCookies(rawCookies, nowMs)
  if (cookies.length === 0) {
    throw new BeisenOfferError(
      'BEISEN_WEB_AUTH_EXPIRED',
      '导入数据中未包含任何有效的 italent.cn 会话 Cookie。'
    )
  }
  const tenantId = Number.isSafeInteger(Number(identity.tenantId)) && Number(identity.tenantId) > 0
    ? Number(identity.tenantId)
    : null
  const operatorUserId = Number.isSafeInteger(Number(identity.operatorUserId)) && Number(identity.operatorUserId) > 0
    ? Number(identity.operatorUserId)
    : null
  const operatorName = typeof identity.operatorName === 'string' && identity.operatorName.trim()
    ? identity.operatorName.trim()
    : null

  const updatedAt = new Date(nowMs).toISOString()
  const sha256 = createHash('sha256')
    .update(JSON.stringify({ cookies, userAgent, tenantId, operatorUserId }))
    .digest('hex')

  const session = {
    schemaVersion: 1,
    source: 'beisen_offer_cli_import',
    hostFingerprint,
    updatedAt,
    origin: BEISEN_WEB_ORIGIN,
    userAgent,
    referer: `${BEISEN_WEB_ORIGIN}/`,
    identity: { tenantId, operatorUserId, operatorName },
    quarkRuntimeCheck: { rule: null, hookOverride: false },
    cookies,
    sha256
  }
  await writeJsonFileAtomically0600(filePath, session)
  return {
    sessionPath: path.resolve(filePath),
    cookieCount: cookies.length,
    updatedAt,
    sha256
  }
}

export function buildCookieHeader(cookies, url, nowMs = Date.now()) {
  const host = url.hostname.toLowerCase()
  return (cookies || [])
    .filter((c) => {
      if (c.expiresAt !== undefined && c.expiresAt <= nowMs) return false
      if (!url.pathname.startsWith(c.path || '/')) return false
      if (c.hostOnly) return host === c.domain
      return host === c.domain || host.endsWith(`.${c.domain}`)
    })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
}

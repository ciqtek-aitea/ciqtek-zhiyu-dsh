import type { PlatformId } from '../../shared/types.js'
import { DEFAULT_CIQTEK_ZHIYU_ORIGIN } from '../../shared/tenant.js'
import type { WebviewNavigationEventLike } from './channel-auto-sync.js'

export type BrowserTabMemoryChannel = PlatformId | 'beisen' | 'zhiyu' | 'commission'

export const BROWSER_TAB_URL_MEMORY_PREFIX = 'zhiyu.recruiting.lastUrl.'
export const MAX_PERSISTABLE_URL_LENGTH = 2048

let configuredZhiyuOrigin: string | null = null

export function setConfiguredZhiyuOrigin(origin?: string | null): void {
  if (typeof origin === 'string' && origin.trim()) {
    try {
      configuredZhiyuOrigin = new URL(origin.trim()).origin
      return
    } catch {
      // Ignore malformed origin
    }
  }
  configuredZhiyuOrigin = null
}

export function getConfiguredZhiyuOrigin(): string {
  return configuredZhiyuOrigin ?? DEFAULT_CIQTEK_ZHIYU_ORIGIN
}

const DEFAULT_CHANNEL_ALLOWED_DOMAINS: Readonly<Record<BrowserTabMemoryChannel, readonly string[]>> = {
  beisen: ['italent.cn'],
  zhiyu: ['zhiyu.ciqtek.com'],
  commission: ['commission.ciqtek.com'],
  liepin: ['liepin.com'],
  boss: ['zhipin.com'],
  zhilian: ['zhaopin.com'],
  '51job': ['51job.com']
}

const GENERIC_EXCLUDED_HOST_PREFIX_RE =
  /^(?:login|signin|passport|sso|oauth|oauth2|oidc|auth|account|accounts|oneid|id|verify|captcha|sec|security|risk)\./i

const CHANNEL_EXCLUDED_HOST_RES: Readonly<Partial<Record<BrowserTabMemoryChannel, RegExp>>> = {
  zhilian: /^i\.zhaopin\.com$/i
}

/**
 * Path or hash route segments that indicate login/SSO/OAuth/captcha/risk/error pages
 * and must NEVER be persisted as a resumable business page.
 * Supports optional file extensions such as `.aspx`, `.html`, `.htm`, `.jsp`, `.php`.
 */
const GENERIC_EXCLUDED_SEGMENT_RE =
  /(?:^|\/)(?:login|signin|sign-in|sign_in|logout|signout|passport|sso|oauth|oauth2|oidc|auth|authorize|callback|cas|ticket|qrcode|qr-login|device|device-auth|activate|mainlogin|verify|verification|captcha|slider|verify-slider|geetest|security|safe|safecheck|risk|challenge|anti-spam|antispam|human-verify|check-human|block|blocked|forbidden|error|errors|400|401|403|404|500|502|503|504|not-found|notfound|unavailable|maintenance|expired)(?:\.[a-z0-9]+)?(?:\/|$)/i

/**
 * Explicit SSO/OAuth/CAS callback path patterns that carry ephemeral tickets/codes
 * and must NEVER be persisted or restored across cold starts.
 */
const EPHEMERAL_AUTH_CALLBACK_PATH_RE =
  /(?:^|\/)(?:sso|oauth|oauth2|oidc|callback|auth\/callback|login\/callback|passport\/login|cas\/login|ticket)(?:\.[a-z0-9]+)?(?:\/|$)/i

const CHANNEL_EXCLUDED_SEGMENT_RES: Readonly<Partial<Record<BrowserTabMemoryChannel, RegExp>>> = {
  liepin: /(?:^|\/)account(?:\.[a-z0-9]+)?(?:\/|$)/i,
  boss: /(?:^|\/)web\/user(?:\/|$)/i
}

/**
 * Query parameter names (substring or exact normalized) that carry one-time auth codes,
 * SSO tickets, session identifiers, tokens, or credentials and must NEVER be persisted.
 */
const SENSITIVE_PARAM_SUBSTRING_RE =
  /(?:ticket|token|password|passwd|secret|credential|cookie|authorization)/i

const SENSITIVE_PARAM_EXACT_SET = new Set<string>([
  'code',
  'authcode',
  'oauthcode',
  'authorizationcode',
  'verifycode',
  'verificationcode',
  'smscode',
  'vcode',
  'devicecode',
  'usercode',
  'captchacode',
  'captcha',
  'state',
  'oauthstate',
  'ssostate',
  'authstate',
  'session',
  'sessionid',
  'sessionkey',
  'ssosession',
  'sid',
  'jsessionid',
  'phpsessid',
  'pwd',
  'pass',
  'jwt',
  'bearer',
  'nonce',
  'codeverifier',
  'codechallenge',
  'apikey',
  'accesskey',
  'privatekey',
  'secretkey',
  'authkey',
  'signature',
  'sig',
  'sign',
  'auth',
  'st',
  'lt',
  'tgt'
])

const JWT_VALUE_RE = /^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/
const SCREENING_KEY_VALUE_RE = /sk_screening_[A-Za-z0-9_-]{8,}/i

export interface StorageLike {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export interface BrowserUrlMemoryOptions {
  allowedDomains?: readonly string[]
  origin?: string
  storage?: StorageLike | null
  accountId?: string | null
}

export interface BrowserUrlMemoryWebviewTarget {
  getURL?: () => string
  addEventListener: (
    type: string,
    listener: (event: Event & WebviewNavigationEventLike) => void
  ) => void
  removeEventListener: (
    type: string,
    listener: (event: Event & WebviewNavigationEventLike) => void
  ) => void
}

export interface AttachBrowserTabUrlMemoryOptions extends BrowserUrlMemoryOptions {
  channel: BrowserTabMemoryChannel
  webview: BrowserUrlMemoryWebviewTarget
  onPersistedUrl?: (url: string) => void
}

export interface BrowserTabUrlMemoryHandle {
  dispose: () => void
}

export function getBrowserTabUrlStorageKey(
  channel: BrowserTabMemoryChannel,
  accountId?: string | null
): string {
  const cleanAccount = typeof accountId === 'string' ? accountId.trim() : ''
  if (!cleanAccount || cleanAccount === 'default') {
    return `${BROWSER_TAB_URL_MEMORY_PREFIX}${channel}`
  }
  return `${BROWSER_TAB_URL_MEMORY_PREFIX}${channel}.${cleanAccount}`
}

function resolveDefaultStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    return null
  }
  return null
}

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '')
}

function isSensitiveParamEntry(rawKey: string, rawValue: string): boolean {
  const key = rawKey.trim()
  if (!key) return false
  if (SENSITIVE_PARAM_SUBSTRING_RE.test(key)) return true
  const compact = key.toLowerCase().replace(/[-_]/g, '')
  if (SENSITIVE_PARAM_EXACT_SET.has(compact)) return true

  const val = rawValue.trim()
  if (val && (JWT_VALUE_RE.test(val) || SCREENING_KEY_VALUE_RE.test(val))) {
    return true
  }
  return false
}

/**
 * Returns true if the URL's query string or hash-route query string contains any sensitive
 * authentication/SSO/session parameter or token-shaped value.
 */
export function hasSensitiveQueryParams(rawUrlOrParsed: string | URL): boolean {
  let parsed: URL
  if (typeof rawUrlOrParsed === 'string') {
    try {
      parsed = new URL(rawUrlOrParsed)
    } catch {
      return false
    }
  } else {
    parsed = rawUrlOrParsed
  }

  for (const [key, value] of parsed.searchParams.entries()) {
    if (isSensitiveParamEntry(key, value)) return true
  }

  const hashQueryIdx = parsed.hash.indexOf('?')
  if (hashQueryIdx >= 0) {
    const hashParams = new URLSearchParams(parsed.hash.slice(hashQueryIdx + 1))
    for (const [key, value] of hashParams.entries()) {
      if (isSensitiveParamEntry(key, value)) return true
    }
  } else if (parsed.hash.includes('=')) {
    const rawHashParams = parsed.hash.replace(/^#!?\/?/, '')
    const hashParams = new URLSearchParams(rawHashParams)
    for (const [key, value] of hashParams.entries()) {
      if (isSensitiveParamEntry(key, value)) return true
    }
  }

  return false
}

/**
 * Pure validator that detects ephemeral / one-time SSO, CAS, OAuth, or ticket callback URLs
 * (e.g., Liepin `?ticket=...` that triggers `ticket无效` on next cold start).
 *
 * Returns `true` when the URL contains ephemeral auth query/hash parameters
 * (`ticket`, `st`, `code`, `token`, `access_token`, `id_token`, `auth_token`, `sso_token`,
 * `nonce`, `state`, `sig`, `signature`, `lt`, `cas_ticket`, etc.) or SSO/OAuth callback paths
 * (`/sso`, `/oauth`, `/callback`, `/auth/callback`, `/login/callback`, `/passport/login`,
 * `/cas/login`, `/ticket`).
 */
export function isEphemeralAuthCallbackUrl(
  rawUrlOrParsed: string | URL | null | undefined
): boolean {
  if (!rawUrlOrParsed) return false
  let parsed: URL
  if (typeof rawUrlOrParsed === 'string') {
    const trimmed = rawUrlOrParsed.trim()
    if (!trimmed) return false
    try {
      parsed = new URL(trimmed)
    } catch {
      return false
    }
  } else {
    parsed = rawUrlOrParsed
  }

  if (hasSensitiveQueryParams(parsed)) return true
  if (EPHEMERAL_AUTH_CALLBACK_PATH_RE.test(parsed.pathname)) return true

  const hashPath = parsed.hash.replace(/^#!?/, '').split('?')[0] || ''
  if (hashPath && EPHEMERAL_AUTH_CALLBACK_PATH_RE.test(hashPath)) return true

  return false
}

function matchesChannelDomain(
  channel: BrowserTabMemoryChannel,
  parsed: URL,
  options?: BrowserUrlMemoryOptions
): boolean {
  const host = parsed.hostname.toLowerCase()
  if (!host) return false

  if ((channel === 'zhiyu' || channel === 'commission') && !options?.allowedDomains?.length) {
    let expectedOrigin: URL | null = null
    const rawOrigin = options?.origin || (channel === 'zhiyu' ? configuredZhiyuOrigin : null)
    if (rawOrigin) {
      try {
        expectedOrigin = new URL(rawOrigin)
      } catch {
        expectedOrigin = null
      }
    }
    if (expectedOrigin) {
      if (parsed.protocol !== expectedOrigin.protocol) return false
      return parsed.host.toLowerCase() === expectedOrigin.host.toLowerCase()
    }
    const defaultHost = channel === 'commission' ? 'commission.ciqtek.com' : 'zhiyu.ciqtek.com'
    return parsed.protocol === 'https:' && host === defaultHost
  }

  // Allow http: only when an explicit http:// origin matches host; otherwise require https:
  let allowHttpForHost = false
  if (options?.origin) {
    try {
      const originUrl = new URL(options.origin)
      if (originUrl.protocol === 'http:' && originUrl.hostname.toLowerCase() === host) {
        allowHttpForHost = true
      }
    } catch {
      // Ignore malformed origin option
    }
  }
  if (parsed.protocol !== 'https:' && !(allowHttpForHost && parsed.protocol === 'http:')) {
    return false
  }

  const allowedDomains = (options?.allowedDomains?.length
    ? options.allowedDomains
    : DEFAULT_CHANNEL_ALLOWED_DOMAINS[channel]
  )
    .map(normalizeDomain)
    .filter(Boolean)

  if (allowedDomains.length === 0) return false
  return allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))
}

/**
 * Validates whether a URL is safe and eligible to be remembered for the given browser channel.
 * Returns the canonical URL string when eligible, or `null` if it must be ignored/filtered out.
 */
export function sanitizePersistableBrowserUrl(
  channel: BrowserTabMemoryChannel,
  rawUrl: string | null | undefined,
  options?: BrowserUrlMemoryOptions
): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > MAX_PERSISTABLE_URL_LENGTH) return null

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }

  if (parsed.username || parsed.password) return null
  if (!matchesChannelDomain(channel, parsed, options)) return null

  const host = parsed.hostname.toLowerCase()
  if (GENERIC_EXCLUDED_HOST_PREFIX_RE.test(host)) return null
  const channelHostRe = CHANNEL_EXCLUDED_HOST_RES[channel]
  if (channelHostRe?.test(host)) return null

  const channelSegRe = CHANNEL_EXCLUDED_SEGMENT_RES[channel]
  if (GENERIC_EXCLUDED_SEGMENT_RE.test(parsed.pathname)) return null
  if (channelSegRe?.test(parsed.pathname)) return null

  const hashPath = parsed.hash.replace(/^#!?/, '').split('?')[0] || ''
  if (hashPath) {
    if (GENERIC_EXCLUDED_SEGMENT_RE.test(hashPath)) return null
    if (channelSegRe?.test(hashPath)) return null
  }

  if (isEphemeralAuthCallbackUrl(parsed)) return null

  return parsed.toString()
}

export function isPersistableBrowserUrl(
  channel: BrowserTabMemoryChannel,
  rawUrl: string | null | undefined,
  options?: BrowserUrlMemoryOptions
): boolean {
  return sanitizePersistableBrowserUrl(channel, rawUrl, options) !== null
}

export function saveRememberedBrowserUrl(
  channel: BrowserTabMemoryChannel,
  rawUrl: string | null | undefined,
  options?: BrowserUrlMemoryOptions
): string | null {
  const safeUrl = sanitizePersistableBrowserUrl(channel, rawUrl, options)
  if (!safeUrl) return null
  const storage = resolveDefaultStorage(options?.storage)
  if (!storage) return safeUrl
  try {
    const key = getBrowserTabUrlStorageKey(channel, options?.accountId)
    if (storage.getItem(key) !== safeUrl) {
      storage.setItem(key, safeUrl)
    }
  } catch {
    // Ignore quota or storage security errors
  }
  return safeUrl
}

export function loadRememberedBrowserUrl(
  channel: BrowserTabMemoryChannel,
  options?: BrowserUrlMemoryOptions
): string | null {
  const storage = resolveDefaultStorage(options?.storage)
  if (!storage) return null
  const key = getBrowserTabUrlStorageKey(channel, options?.accountId)
  let raw: string | null = null
  try {
    raw = storage.getItem(key)
  } catch {
    return null
  }
  if (!raw) return null
  const safeUrl = sanitizePersistableBrowserUrl(channel, raw, options)
  if (!safeUrl) {
    try {
      storage.removeItem(key)
    } catch {
      // Ignore cleanup errors
    }
    return null
  }
  return safeUrl
}

export function clearRememberedBrowserUrl(
  channel: BrowserTabMemoryChannel,
  options?: BrowserUrlMemoryOptions
): void {
  const storage = resolveDefaultStorage(options?.storage)
  if (!storage) return
  try {
    storage.removeItem(getBrowserTabUrlStorageKey(channel, options?.accountId))
  } catch {
    // Ignore storage errors
  }
}

function readEventOrWebviewUrl(
  webview: BrowserUrlMemoryWebviewTarget,
  event?: WebviewNavigationEventLike
): string {
  if (typeof event?.url === 'string' && event.url.trim().length > 0) {
    return event.url.trim()
  }
  if (typeof webview.getURL === 'function') {
    try {
      const live = webview.getURL()
      return typeof live === 'string' ? live.trim() : ''
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Listens to `did-navigate`, `did-navigate-in-page`, and `did-finish-load` on an Electron
 * `<webview>` and safely persists eligible main-frame URLs to `zhiyu.recruiting.lastUrl.<channel>`.
 */
export function attachBrowserTabUrlMemory(
  options: AttachBrowserTabUrlMemoryOptions
): BrowserTabUrlMemoryHandle {
  const { channel, webview, allowedDomains, origin, storage, accountId, onPersistedUrl } = options
  let disposed = false

  const handleNavigation = (event: Event & WebviewNavigationEventLike) => {
    if (disposed) return
    if (event && event.isMainFrame === false) return
    const url = readEventOrWebviewUrl(webview, event)
    if (!url) return
    const saved = saveRememberedBrowserUrl(channel, url, {
      allowedDomains,
      origin,
      storage,
      accountId
    })
    if (saved) {
      onPersistedUrl?.(saved)
    }
  }

  webview.addEventListener('did-navigate', handleNavigation)
  webview.addEventListener('did-navigate-in-page', handleNavigation)
  webview.addEventListener('did-finish-load', handleNavigation)

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      webview.removeEventListener('did-navigate', handleNavigation)
      webview.removeEventListener('did-navigate-in-page', handleNavigation)
      webview.removeEventListener('did-finish-load', handleNavigation)
    }
  }
}

import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type CalibrationNoteOrigin,
  type CalibrationNoteSource,
  type JobPromptPlatform,
  type PlatformId
} from './types.js'

const SINGLE_PLATFORM_SET = new Set<string>(['liepin', 'boss', 'zhilian', '51job'])

export function isSinglePlatformIdShared(
  platform: JobPromptPlatform | string | null | undefined
): platform is PlatformId {
  return typeof platform === 'string' && SINGLE_PLATFORM_SET.has(platform)
}

export function normalizeCalibrationTitle(title: string | null | undefined): string {
  return typeof title === 'string' ? title.trim().replace(/\s+/g, ' ').toLowerCase() : ''
}

export function normalizeAccountScopeId(accountId?: string | null): string {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  return clean || DEFAULT_ACCOUNT_SLOT_ID
}

export function normalizeOptionalAccountId(accountId?: string | null): string | null {
  const clean = typeof accountId === 'string' ? accountId.trim() : ''
  if (!clean || clean === 'all') return null
  return clean
}

export function formatCalibrationPlatformLabel(platform: JobPromptPlatform): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
    case 'all':
      return '全平台通用'
  }
}

// Pure-TS FIPS 180-4 SHA-256 (UTF-8) so browser frontend & Node backend JobPromptStore share byte-identical keys
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
])

function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input)
  }
  const bytes: number[] = []
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i += 1
      }
    }
    if (code < 0x80) {
      bytes.push(code)
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      )
    }
  }
  return new Uint8Array(bytes)
}

export function sha256HexUtf8(input: string): string {
  const src = encodeUtf8Bytes(input)
  const bitLen = src.length * 8
  const paddedLen = Math.ceil((src.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(src)
  buf[src.length] = 0x80
  const view = new DataView(buf.buffer)
  const highBits = Math.floor(bitLen / 0x100000000)
  const lowBits = bitLen >>> 0
  view.setUint32(paddedLen - 8, highBits, false)
  view.setUint32(paddedLen - 4, lowBits, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19

  const w = new Uint32Array(64)
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false)
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3)
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }

    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0

      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }

    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('')
}

export function buildJobTitleSlug(jobTitle: string, maxLen = 64): string {
  const normalized = normalizeCalibrationTitle(jobTitle)
  return normalized
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
}

/**
 * Canonical job prompt key builder shared byte-for-byte between frontend (`CalibrationDiffDrawer`,
 * `calibration-utils`) and backend (`JobPromptStore.buildJobPromptKey`).
 */
export function buildJobPromptKeyShared(
  platform: JobPromptPlatform,
  jobId: string | null | undefined,
  jobTitle: string,
  accountId?: string | null
): string {
  const cleanId = (jobId ?? '').trim()
  const accScope = normalizeAccountScopeId(accountId)
  const scopedPrefix =
    platform !== 'all' && accScope !== DEFAULT_ACCOUNT_SLOT_ID
      ? `${platform}@${accScope}`
      : platform
  if (cleanId) {
    return `${scopedPrefix}:${cleanId}`
  }
  const normalized = normalizeCalibrationTitle(jobTitle)
  const slug = buildJobTitleSlug(jobTitle, 64)
  const hash = sha256HexUtf8(normalized || jobTitle).slice(0, 8)
  return `${scopedPrefix}:title:${slug || 'job'}-${hash}`
}

function extractSyntheticTitleSlug(rawAfterTitlePrefix: string): {
  slug: string | null
  hasHash: boolean
} {
  const clean = rawAfterTitlePrefix.trim().toLowerCase()
  if (!clean) return { slug: null, hasHash: false }
  const hasHash = /-[0-9a-f]{8}$/i.test(clean)
  const stripped = hasHash ? clean.replace(/-[0-9a-f]{8}$/i, '') : clean
  return { slug: stripped || clean, hasHash }
}

export interface ParsedCalibrationJobKey {
  raw: string
  isUnifiedAll: boolean
  platform: PlatformId | null
  accountId: string | null
  isSyntheticTitleKey: boolean
  /** True when the synthetic title key carries an 8-hex-char hash suffix (`*:title:<slug>-<8hex>`). */
  hasSyntheticHash: boolean
  /** Embedded normalized slug inside `*:title:<slug>[-<hash>]` keys, or null if not synthetic. */
  syntheticTitleSlug: string | null
  /** Real platform job ID stripped of `platform:` / `platform@account:` prefix, or null if unified/synthetic/empty. */
  comparableRealJobId: string | null
}

/**
 * Parses a jobKey across unified (`all:title:...`), account-scoped (`boss@boss_acc_1:BK1`),
 * legacy single-platform (`zhilian:CC...`), synthetic title (`boss:title:...`), and raw ID (`BK1`) forms.
 */
export function parseCalibrationJobKey(jobKey?: string | null): ParsedCalibrationJobKey | null {
  const raw = typeof jobKey === 'string' ? jobKey.trim() : ''
  if (!raw) return null

  if (raw.startsWith('all:')) {
    const rest = raw.slice('all:'.length).trim()
    const isSyntheticTitleKey = rest.startsWith('title:')
    const synth = isSyntheticTitleKey
      ? extractSyntheticTitleSlug(rest.slice('title:'.length))
      : { slug: null, hasHash: false }
    return {
      raw,
      isUnifiedAll: true,
      platform: null,
      accountId: null,
      isSyntheticTitleKey,
      hasSyntheticHash: synth.hasHash,
      syntheticTitleSlug: synth.slug,
      comparableRealJobId: null
    }
  }

  const prefixed = /^(liepin|boss|zhilian|51job)(?:@([^:]+))?:(.*)$/.exec(raw)
  if (prefixed) {
    const platform = prefixed[1] as PlatformId
    const accountId = prefixed[2]?.trim() || null
    const rest = (prefixed[3] ?? '').trim()
    const isSyntheticTitleKey = !rest || rest.startsWith('title:')
    const synth = rest.startsWith('title:')
      ? extractSyntheticTitleSlug(rest.slice('title:'.length))
      : { slug: null, hasHash: false }
    return {
      raw,
      isUnifiedAll: false,
      platform,
      accountId,
      isSyntheticTitleKey,
      hasSyntheticHash: synth.hasHash,
      syntheticTitleSlug: synth.slug,
      comparableRealJobId: isSyntheticTitleKey ? null : rest
    }
  }

  if (raw.startsWith('title:')) {
    const synth = extractSyntheticTitleSlug(raw.slice('title:'.length))
    return {
      raw,
      isUnifiedAll: false,
      platform: null,
      accountId: null,
      isSyntheticTitleKey: true,
      hasSyntheticHash: synth.hasHash,
      syntheticTitleSlug: synth.slug,
      comparableRealJobId: null
    }
  }

  return {
    raw,
    isUnifiedAll: false,
    platform: null,
    accountId: null,
    isSyntheticTitleKey: false,
    hasSyntheticHash: false,
    syntheticTitleSlug: null,
    comparableRealJobId: raw
  }
}

/**
 * Verifies that a synthetic `*:title:<slug>[-<hash>]` key matches the given job title.
 * Strictly enforces exact slug match on all hashed keys (`*:title:<slug>-<8hex>`), all CJK title slugs,
 * and Latin-vs-Latin slugs, while remaining backward-compatible with legacy unhashed opaque ASCII shorthand
 * keys (e.g. `all:title:emb` paired with a pure-CJK title `嵌入式软件工程师`).
 */
export function doesSyntheticTitleKeyMatchTitle(
  parsed: ParsedCalibrationJobKey | null | undefined,
  jobTitle: string
): boolean {
  if (!parsed || !parsed.isSyntheticTitleKey) return true
  const embedded = parsed.syntheticTitleSlug
  const norm = normalizeCalibrationTitle(jobTitle)
  if (!embedded || !norm) return false
  const slug64 = buildJobTitleSlug(jobTitle, 64) || 'job'
  const slug48 = buildJobTitleSlug(jobTitle, 48) || 'job'
  if (embedded === slug64 || embedded === slug48 || embedded === norm) {
    return true
  }
  // Hashed keys generated by buildJobPromptKey/buildMasterJobKey MUST strictly match their embedded title slug
  if (parsed.hasSyntheticHash) return false
  // Unhashed keys embedding CJK text MUST strictly match their embedded title
  if (/[\u4e00-\u9fa5]/.test(embedded)) return false
  // Pure-Latin/non-CJK titles paired with an unhashed ASCII slug MUST strictly match
  if (!/[\u4e00-\u9fa5]/.test(norm)) return false
  // Legacy unhashed opaque ASCII shorthand (e.g. `all:title:emb`, `all:title:hw`) for a CJK title
  return /^[a-z0-9._-]+$/i.test(embedded)
}

export interface ResolvedTargetCalibrationScope {
  jobTitle: string
  normJobTitle: string
  /** True when target is an explicit unified cross-platform prompt (`all:title:...` without single-platform lock or raw real job ID). */
  isUnifiedAll: boolean
  /** Single platform lock if target is single-platform; null when cross-platform unified. */
  platform: PlatformId | null
  /** Explicit accountId lock if bound to a specific account; null when account is not explicitly bound. */
  accountId: string | null
  /** Comparable real platform jobId when target carries a real non-synthetic job ID. */
  comparableRealJobId: string | null
  parsedJobKey: ParsedCalibrationJobKey | null
}

export type ResolveTargetCalibrationScopeResult =
  | { ok: true; scope: ResolvedTargetCalibrationScope }
  | { ok: false; code: 'FEEDBACK_JOB_MISMATCH' | 'VALIDATION_ERROR'; message: string }

/**
 * Single source of truth for resolving calibration target scope shared by frontend & backend.
 * Detects conflicting `(jobKey, jobTitle, platform, accountId)` combinations fail-closed.
 */
export function resolveTargetCalibrationScope(input: {
  jobKey?: string | null
  jobTitle: string
  platform?: JobPromptPlatform | null
  accountId?: string | null
  jobId?: string | null
}): ResolveTargetCalibrationScopeResult {
  const jobTitle = input.jobTitle.trim()
  const normJobTitle = normalizeCalibrationTitle(jobTitle)
  if (!normJobTitle) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: '目标岗位名称不能为空。'
    }
  }

  const parsedJobKey = parseCalibrationJobKey(input.jobKey)
  const explicitPlatform: PlatformId | null = isSinglePlatformIdShared(input.platform)
    ? input.platform
    : null
  const explicitAccountId = normalizeOptionalAccountId(input.accountId)

  if (parsedJobKey?.isSyntheticTitleKey && !doesSyntheticTitleKeyMatchTitle(parsedJobKey, jobTitle)) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `目标岗位标识冲突：岗位键「${parsedJobKey.raw}」内嵌岗位名与目标岗位「${jobTitle}」不一致，已拦截以防跨岗污染。`
    }
  }

  if (parsedJobKey?.platform && explicitPlatform && parsedJobKey.platform !== explicitPlatform) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `目标岗位标识冲突：岗位键属于「${formatCalibrationPlatformLabel(parsedJobKey.platform)}」，但请求指定平台为「${formatCalibrationPlatformLabel(explicitPlatform)}」，已拦截以防跨平台污染。`
    }
  }

  if (
    parsedJobKey?.accountId &&
    explicitAccountId &&
    normalizeAccountScopeId(parsedJobKey.accountId) !== normalizeAccountScopeId(explicitAccountId)
  ) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `目标账号标识冲突：岗位键绑定账号「${parsedJobKey.accountId}」，但请求指定账号为「${explicitAccountId}」，已拦截以防跨账号污染。`
    }
  }

  const resolvedPlatform: PlatformId | null = explicitPlatform ?? parsedJobKey?.platform ?? null
  const resolvedAccountId: string | null =
    explicitAccountId !== null
      ? normalizeAccountScopeId(explicitAccountId)
      : parsedJobKey?.accountId
        ? normalizeAccountScopeId(parsedJobKey.accountId)
        : null

  const cleanJobId = typeof input.jobId === 'string' ? input.jobId.trim() : ''
  const explicitRealJobId = cleanJobId && !cleanJobId.startsWith('title:') ? cleanJobId : null
  // `platform: "all"` ONLY applies to genuine unified `all:title:...` (or absent jobKey); NEVER bypasses real platform jobId comparability!
  const targetRealJobId: string | null = parsedJobKey?.isUnifiedAll
    ? null
    : (parsedJobKey?.comparableRealJobId ?? explicitRealJobId)
  const isUnifiedAll =
    !resolvedPlatform &&
    !targetRealJobId &&
    (Boolean(parsedJobKey?.isUnifiedAll) || input.platform === 'all' || !parsedJobKey)
  const comparableRealJobId: string | null = isUnifiedAll ? null : targetRealJobId

  return {
    ok: true,
    scope: {
      jobTitle,
      normJobTitle,
      isUnifiedAll,
      platform: resolvedPlatform,
      accountId: resolvedAccountId,
      comparableRealJobId,
      parsedJobKey
    }
  }
}

/**
 * Checks whether a sample's jobKey conflicts with the target's comparable real platform job ID.
 * Preserves legal mappings between:
 * - unified `all:title:...` target and any platform jobKey
 * - raw ID (`BK1`), legacy (`boss:BK1`), and account-scoped (`boss@boss_acc_1:BK1`)
 * - synthetic `*:title:...` keys
 */
export function isComparableRealJobIdConflict(params: {
  targetRealJobId: string | null
  targetPlatform: PlatformId | null
  sampleJobKey?: string | null
  samplePlatform?: PlatformId | null
}): boolean {
  const { targetRealJobId, targetPlatform, sampleJobKey, samplePlatform } = params
  if (!targetRealJobId) return false
  const parsedSample = parseCalibrationJobKey(sampleJobKey)
  if (!parsedSample || parsedSample.isUnifiedAll || !parsedSample.comparableRealJobId) {
    return false
  }
  const effectiveSamplePlatform = samplePlatform ?? parsedSample.platform
  if (targetPlatform && effectiveSamplePlatform && targetPlatform !== effectiveSamplePlatform) {
    return true
  }
  return parsedSample.comparableRealJobId !== targetRealJobId
}

export interface CalibrationSampleScopeInput {
  jobTitle?: string | null
  jobKey?: string | null
  platform?: PlatformId | null
  accountId?: string | null
}

export type CalibrationSampleScopeValidationResult =
  | { ok: true }
  | { ok: false; code: 'FEEDBACK_JOB_MISMATCH'; message: string }

/**
 * Single fail-closed per-sample scope validator shared by backend HTTP (`JobPromptGenerator`)
 * and frontend collection (`calibration-utils`).
 */
export function validateCalibrationSampleAgainstScope(
  sample: CalibrationSampleScopeInput,
  targetScope: ResolvedTargetCalibrationScope,
  rawTargetJobKey?: string | null
): CalibrationSampleScopeValidationResult {
  const itemTitle = typeof sample.jobTitle === 'string' ? sample.jobTitle.trim() : ''
  const parsedItemKey = parseCalibrationJobKey(sample.jobKey)
  const explicitItemAccount = normalizeOptionalAccountId(sample.accountId)

  if (!itemTitle) {
    const missingAllAttribution = !parsedItemKey && !sample.platform && !explicitItemAccount
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: missingAllAttribution
        ? '检测到缺少岗位归属信息的旧版校准样本，为防止跨岗污染已拦截，请刷新页面或升级客户端后重新打开校准台。'
        : '检测到缺少岗位名称的反哺样本，为防止跨岗污染已拦截，请刷新页面或重新选择岗位后重试。'
    }
  }

  if (normalizeCalibrationTitle(itemTitle) !== targetScope.normJobTitle) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `检测到跨岗位反哺样本（样本岗位「${itemTitle}」与当前目标岗位「${targetScope.jobTitle}」不一致），已拦截以防污染主画像。`
    }
  }

  if (
    parsedItemKey?.isSyntheticTitleKey &&
    !doesSyntheticTitleKeyMatchTitle(parsedItemKey, targetScope.jobTitle)
  ) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `检测到反哺样本职位键与目标岗位冲突（样本职位键「${parsedItemKey.raw}」内嵌岗位名与目标岗位「${targetScope.jobTitle}」不一致），已拦截以防污染主画像。`
    }
  }

  if (sample.platform && parsedItemKey?.platform && sample.platform !== parsedItemKey.platform) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `检测到反哺样本平台与职位键冲突（平台「${formatCalibrationPlatformLabel(sample.platform)}」与职位键「${sample.jobKey}」不一致），已拦截以防污染主画像。`
    }
  }

  if (
    explicitItemAccount &&
    parsedItemKey?.accountId &&
    normalizeAccountScopeId(explicitItemAccount) !== normalizeAccountScopeId(parsedItemKey.accountId)
  ) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `检测到反哺样本账号与职位键冲突（账号「${explicitItemAccount}」与职位键「${sample.jobKey}」不一致），已拦截以防污染主画像。`
    }
  }

  if (targetScope.platform) {
    const effectiveItemPlatform = sample.platform ?? parsedItemKey?.platform ?? null
    if (!effectiveItemPlatform) {
      return {
        ok: false,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `检测到缺少平台归属的反哺样本，无法确认是否属于「${formatCalibrationPlatformLabel(targetScope.platform)}」，已拦截以防跨平台污染。`
      }
    }
    if (effectiveItemPlatform !== targetScope.platform) {
      return {
        ok: false,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `检测到跨平台反哺样本（样本平台「${formatCalibrationPlatformLabel(effectiveItemPlatform)}」与目标岗位平台「${formatCalibrationPlatformLabel(targetScope.platform)}」不一致），已拦截以防污染主画像。`
      }
    }
  }

  if (targetScope.accountId) {
    if (!explicitItemAccount) {
      return {
        ok: false,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `检测到缺少账号归属的反哺样本（目标账号「${targetScope.accountId}」），已拦截以防跨账号污染。`
      }
    }
    if (normalizeAccountScopeId(explicitItemAccount) !== targetScope.accountId) {
      return {
        ok: false,
        code: 'FEEDBACK_JOB_MISMATCH',
        message: `检测到跨账号反哺样本（样本账号「${explicitItemAccount}」与目标账号「${targetScope.accountId}」不一致），已拦截以防污染主画像。`
      }
    }
  }

  if (
    isComparableRealJobIdConflict({
      targetRealJobId: targetScope.comparableRealJobId,
      targetPlatform: targetScope.platform,
      sampleJobKey: sample.jobKey,
      samplePlatform: sample.platform ?? parsedItemKey?.platform ?? null
    })
  ) {
    return {
      ok: false,
      code: 'FEEDBACK_JOB_MISMATCH',
      message: `检测到跨职位ID反哺样本（样本职位键「${sample.jobKey}」与目标职位键「${rawTargetJobKey ?? targetScope.parsedJobKey?.raw ?? targetScope.comparableRealJobId}」不一致），已拦截以防污染主画像。`
    }
  }

  return { ok: true }
}

export type AccountlessSinglePlatformAmbiguityResult =
  | { ambiguous: false }
  | {
      ambiguous: true
      reason:
        | 'multiple_accounts'
        | 'mixed_attributed_and_unattributed'
        | 'multiple_platforms'
        | 'mixed_platform_attributed_and_unattributed'
        | 'missing_platform_for_real_job_id'
        | 'missing_account_for_real_job_id'
      message: string
    }

/**
 * Shared fail-closed single-platform & single-account consistency check for:
 * 1) Legacy single-platform keys without explicit account lock (e.g. `boss:BK1` or `zhilian:CC...`), AND
 * 2) Raw real platform job IDs (`BK1`) even when target `platform` is `'all'` or omitted (Item #573 R4 P0-5).
 * First recovers missing `platform` / `accountId` from sample's own `jobKey` (`platform@acc:id`) when available;
 * rejects cross-platform mixes, cross-account mixes, and mixed attributed + unattributed batches.
 * Genuine unified `all:title:...` targets (`platform === null && comparableRealJobId === null`) remain allowed to merge cross-platform samples.
 */
export function checkAccountlessSinglePlatformAmbiguity(
  samples: readonly {
    platform?: PlatformId | null
    accountId?: string | null
    jobKey?: string | null
  }[],
  scope: {
    platform: PlatformId | null
    accountId: string | null
    comparableRealJobId?: string | null
  }
): AccountlessSinglePlatformAmbiguityResult {
  const hasRealJobIdWithoutPlatform = Boolean(!scope.platform && scope.comparableRealJobId)
  if (!scope.platform && !hasRealJobIdWithoutPlatform) {
    return { ambiguous: false }
  }

  // Raw real platform job ID without explicit target platform (e.g. `{ jobKey: 'BK1', platform: 'all' }`):
  // MUST resolve all samples to ONE single concrete platform AND ONE single concrete account!
  if (hasRealJobIdWithoutPlatform && samples.length > 0) {
    const seenPlatforms = new Set<PlatformId>()
    let hasUnattributedPlatform = false
    for (const s of samples) {
      const recoveredPlatform = s.platform ?? parseCalibrationJobKey(s.jobKey)?.platform ?? null
      if (recoveredPlatform) {
        seenPlatforms.add(recoveredPlatform)
        if (seenPlatforms.size > 1) {
          return {
            ambiguous: true,
            reason: 'multiple_platforms',
            message:
              '检测到带有真实职位 ID 的校准目标同时混入多个平台的反哺样本，无法确认是否属于同一平台，请先选择单一平台后重试。'
          }
        }
      } else {
        hasUnattributedPlatform = true
      }
    }
    if (seenPlatforms.size >= 1 && hasUnattributedPlatform) {
      return {
        ambiguous: true,
        reason: 'mixed_platform_attributed_and_unattributed',
        message:
          '检测到带有真实职位 ID 的校准目标同时混入明确平台与缺少平台归属的反哺样本，无法确认是否属于同一平台，已拦截。'
      }
    }
    if (seenPlatforms.size === 0) {
      return {
        ambiguous: true,
        reason: 'missing_platform_for_real_job_id',
        message:
          '检测到带有真实职位 ID 的校准目标缺少明确平台归属，无法确认样本来源，请先指定单一平台后重试。'
      }
    }
  }

  if (scope.accountId) {
    return { ambiguous: false }
  }

  const seenAccounts = new Set<string>()
  let hasUnattributed = false
  for (const s of samples) {
    const explicitAcc = normalizeOptionalAccountId(s.accountId)
    const keyAcc = explicitAcc ? null : parseCalibrationJobKey(s.jobKey)?.accountId ?? null
    const recovered = explicitAcc ?? keyAcc
    if (recovered) {
      seenAccounts.add(normalizeAccountScopeId(recovered))
      if (seenAccounts.size > 1) {
        return {
          ambiguous: true,
          reason: 'multiple_accounts',
          message: hasRealJobIdWithoutPlatform
            ? '检测到带有真实职位 ID 的校准目标同时混入多个账号的反哺样本，请先在左侧筛选单一账号后重新生成 Diff。'
            : '检测到单平台旧画像同时混入多个账号的反哺样本，请先在左侧筛选单一账号后重新生成 Diff。'
        }
      }
    } else {
      hasUnattributed = true
    }
  }
  if (seenAccounts.size >= 1 && hasUnattributed) {
    return {
      ambiguous: true,
      reason: 'mixed_attributed_and_unattributed',
      message: hasRealJobIdWithoutPlatform
        ? '检测到带有真实职位 ID 的校准目标同时混入明确账号与缺少账号归属的反哺样本，无法确认是否属于同一账号，已拦截。'
        : '检测到单平台旧画像同时混入明确账号与缺少账号归属的反哺样本，无法确认是否属于同一账号，请先在左侧筛选单一账号后重新生成 Diff。'
    }
  }
  if (hasRealJobIdWithoutPlatform && samples.length > 0 && seenAccounts.size === 0) {
    return {
      ambiguous: true,
      reason: 'missing_account_for_real_job_id',
      message:
        '检测到带有真实职位 ID 的校准目标缺少明确账号归属，无法确认样本属于单一账号，请先指定具体账号后重试。'
    }
  }
  return { ambiguous: false }
}

/**
 * Read-only classifier distinguishing:
 * - `'hr_manual'`: confirmed HR manual note (typed or selected quick-reason chip, or non-matching text)
 * - `'legacy_copied_ai'`: historical bug where clicking a quick button copied AI `draftReason` verbatim into `calibrationNote` without an explicit HR write marker
 * - `'none'`: no calibration note provided
 */
export function resolveCalibrationNoteOrigin(input: {
  calibrationNote?: string | null
  draftReason?: string | null
  aiReason?: string | null
  calibrationNoteSource?: CalibrationNoteSource | null
  noteOrigin?: CalibrationNoteOrigin | null
  source?: 'hr_calibration' | 'zhiyu_business_reject'
}): CalibrationNoteOrigin {
  if (input.source === 'zhiyu_business_reject') {
    return (input.calibrationNote ?? '').trim() ? 'hr_manual' : 'none'
  }
  if (
    input.noteOrigin === 'hr_manual' ||
    input.noteOrigin === 'legacy_copied_ai' ||
    input.noteOrigin === 'none'
  ) {
    return input.noteOrigin
  }
  const cleanNote = (input.calibrationNote ?? '').trim()
  if (!cleanNote) return 'none'
  if (input.calibrationNoteSource === 'hr_manual') return 'hr_manual'
  const cleanAi = (input.draftReason ?? input.aiReason ?? '').trim()
  if (cleanAi && cleanNote === cleanAi) {
    return 'legacy_copied_ai'
  }
  return 'hr_manual'
}

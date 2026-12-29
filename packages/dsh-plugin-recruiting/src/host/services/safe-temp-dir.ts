import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Matches foreign/ephemeral sandbox temp directories (e.g. `/tmp/oacp-501/...` or `/private/tmp/oacp-...`)
 * that disappear when the parent agent/sandbox terminates and cause `ENOENT: mkdtemp` crashes in DSH
 * and child `recruit-*` CLIs.
 */
const UNSAFE_EPHEMERAL_TEMP_PATH_RE = /(?:^|\/)(?:private\/)?tmp\/oacp-[^/]*(?:\/|$)/i

export function isUnsafeEphemeralTempPath(candidatePath?: string | null): boolean {
  const clean = String(candidatePath ?? '').trim()
  if (!clean) return true
  const normalized = clean.replace(/\\/g, '/')
  return UNSAFE_EPHEMERAL_TEMP_PATH_RE.test(normalized)
}

function isWritableDirectorySync(dirPath: string): boolean {
  try {
    const stat = fsSync.statSync(dirPath)
    if (!stat.isDirectory()) return false
    fsSync.accessSync(dirPath, fsSync.constants.R_OK | fsSync.constants.W_OK | fsSync.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export interface ResolveSafeTempDirOptions {
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly fallbackDir?: string
  readonly homeDir?: string
}

/**
 * Item #332 Root-Cause Fix for `ENOENT: mkdtemp '/tmp/oacp-...'`:
 * Validates candidate `TMPDIR` / `TEMP` / `TMP` env vars, rejecting missing, non-existent,
 * non-writable, or foreign ephemeral sandbox directories (`/tmp/oacp-*`).
 * Falls back to verified writable `~/.local/share/zhiyu-workbench/.workbench/tmp` (`0700`)
 * or verified writable `/tmp`.
 */
export function resolveSafeTempDir(options: ResolveSafeTempDirOptions = {}): string {
  const env = options.baseEnv ?? process.env
  const candidates = [env.TMPDIR, env.TEMP, env.TMP]

  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed || !path.isAbsolute(trimmed)) continue
    if (isUnsafeEphemeralTempPath(trimmed)) continue
    if (isWritableDirectorySync(trimmed)) {
      return trimmed
    }
  }

  const homeDir = options.homeDir ?? os.homedir()
  const privateFallback =
    options.fallbackDir ?? path.join(homeDir, '.local', 'share', 'zhiyu-workbench', '.workbench', 'tmp')
  const explicitFallbackRequested = Boolean(options.fallbackDir || options.homeDir)
  if (explicitFallbackRequested || !isUnsafeEphemeralTempPath(privateFallback)) {
    try {
      fsSync.mkdirSync(privateFallback, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') {
        try {
          fsSync.chmodSync(privateFallback, 0o700)
        } catch {
          // Non-fatal on restricted filesystems
        }
      }
      if (isWritableDirectorySync(privateFallback)) {
        return privateFallback
      }
    } catch {
      // Fall through to system /tmp
    }
  }

  if (process.platform !== 'win32' && isWritableDirectorySync('/tmp')) {
    return '/tmp'
  }

  const osTmp = os.tmpdir()
  if (osTmp && !isUnsafeEphemeralTempPath(osTmp) && isWritableDirectorySync(osTmp)) {
    return osTmp
  }

  return privateFallback
}

export interface SanitizeProcessTempEnvOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly homeDir?: string
  readonly fallbackDir?: string
  readonly platform?: NodeJS.Platform
}

export interface SanitizeProcessTempEnvResult {
  readonly repaired: boolean
  readonly safeTempDir: string
  readonly previous: {
    readonly TMPDIR?: string
    readonly TEMP?: string
    readonly TMP?: string
  }
  readonly repairedKeys: readonly ('TMPDIR' | 'TEMP' | 'TMP')[]
}

function isValidTempDirValue(raw?: string): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return false
  if (isUnsafeEphemeralTempPath(trimmed)) return false
  return isWritableDirectorySync(trimmed)
}

/**
 * Item #699 Host/Plugin process boundary self-healing:
 * Sanitizes `TMPDIR` / `TEMP` / `TMP` in-place whenever any points to an ephemeral sandbox
 * (`/tmp/oacp-*`) or a missing/unwritable directory, while leaving healthy persistent
 * temp environments (e.g. macOS `/var/folders/.../T/`) untouched.
 *
 * Deliberately prefers existing persistent OS temp dirs (`DARWIN_USER_TEMP_DIR`, `/tmp`)
 * before creating any workspace fallback so calling this before `inspectStartup()` never
 * touches user workspace paths.
 */
export function sanitizeProcessTempEnv(
  options: SanitizeProcessTempEnvOptions = {}
): SanitizeProcessTempEnvResult {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const previous = {
    ...(env.TMPDIR !== undefined ? { TMPDIR: env.TMPDIR } : {}),
    ...(env.TEMP !== undefined ? { TEMP: env.TEMP } : {}),
    ...(env.TMP !== undefined ? { TMP: env.TMP } : {})
  }

  const tmpdirHealthy = isValidTempDirValue(env.TMPDIR)
  const tempHealthy = env.TEMP === undefined || isValidTempDirValue(env.TEMP)
  const tmpHealthy = env.TMP === undefined || isValidTempDirValue(env.TMP)

  if (tmpdirHealthy && tempHealthy && tmpHealthy) {
    return {
      repaired: false,
      safeTempDir: env.TMPDIR!.trim(),
      previous,
      repairedKeys: []
    }
  }

  let safeTempDir: string | null = null
  const orderedCandidates =
    platform === 'darwin'
      ? [env.TMPDIR, env.DARWIN_USER_TEMP_DIR, env.TEMP, env.TMP]
      : [env.TMPDIR, env.TEMP, env.TMP]

  for (const candidate of orderedCandidates) {
    if (isValidTempDirValue(candidate)) {
      safeTempDir = candidate.trim()
      break
    }
  }

  if (!safeTempDir && !options.fallbackDir && platform !== 'win32' && isWritableDirectorySync('/tmp')) {
    safeTempDir = '/tmp'
  }

  if (!safeTempDir) {
    safeTempDir = resolveSafeTempDir({
      baseEnv: env,
      homeDir: options.homeDir,
      fallbackDir: options.fallbackDir
    })
  }

  const repairedKeys: ('TMPDIR' | 'TEMP' | 'TMP')[] = []
  if (!tmpdirHealthy) {
    env.TMPDIR = safeTempDir
    repairedKeys.push('TMPDIR')
  }
  if (!tempHealthy) {
    if (platform === 'win32') env.TEMP = safeTempDir
    else delete env.TEMP
    repairedKeys.push('TEMP')
  }
  if (!tmpHealthy) {
    if (platform === 'win32') env.TMP = safeTempDir
    else delete env.TMP
    repairedKeys.push('TMP')
  }

  return {
    repaired: repairedKeys.length > 0,
    safeTempDir,
    previous,
    repairedKeys
  }
}

export const VITEST_NON_TMP_PLATFORM_STATE_FORBIDDEN_CODE =
  'VITEST_NON_TMP_PLATFORM_STATE_FORBIDDEN'

const MODULE_LOAD_OS_TMPDIR = os.tmpdir()

export function isVitestRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.VITEST ?? '').trim().toLowerCase()
  return raw === 'true' || raw === '1'
}

function expandLeadingTilde(targetPath: string): string {
  const trimmed = targetPath.trim()
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

function resolveRealpathBestEffortSync(targetPath: string): string {
  const resolved = path.resolve(expandLeadingTilde(targetPath))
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
        // Keep walking up to the nearest existing ancestor
      }
    }
  }
}

export function isPathInsideDirSync(candidatePath: string, parentDir: string): boolean {
  const realParent = resolveRealpathBestEffortSync(parentDir)
  const realCandidate = resolveRealpathBestEffortSync(candidatePath)
  const normalizedParent = realParent.endsWith(path.sep) ? realParent : `${realParent}${path.sep}`
  return realCandidate === realParent || realCandidate.startsWith(normalizedParent)
}

/**
 * Item #845 permanent host-protection guard (same contract as `ConfigStore`):
 * Whenever Vitest is active (`process.env.VITEST` is truthy), refuse any platform state root,
 * session.json, or platform-stop.json path outside `os.tmpdir()` so a mis-invoked test runner
 * can NEVER touch real host `$HOME/.local/state/*-operations` files.
 */
export function assertSafePlatformStatePathInVitest(
  targetPath: string,
  contextLabel = 'PlatformState'
): string {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return ''
  }
  const resolved = path.resolve(expandLeadingTilde(targetPath))
  if (!isVitestRuntime()) {
    return resolved
  }
  const tmpRoot = os.tmpdir()
  const allowedTmpRoots = [
    tmpRoot,
    MODULE_LOAD_OS_TMPDIR,
    process.env.DSH_VITEST_SANDBOX_ROOT,
    ...(process.platform !== 'win32' ? ['/tmp'] : [])
  ].filter((root): root is string => typeof root === 'string' && root.trim().length > 0)
  for (const allowedRoot of allowedTmpRoots) {
    if (isPathInsideDirSync(resolved, allowedRoot)) {
      return resolved
    }
  }
  const err = new Error(
    `[${contextLabel}] Refusing to access non-tmp platform state path inside VITEST: ${resolved} (tmpdir=${tmpRoot})`
  ) as Error & { code: string }
  err.code = VITEST_NON_TMP_PLATFORM_STATE_FORBIDDEN_CODE
  throw err
}

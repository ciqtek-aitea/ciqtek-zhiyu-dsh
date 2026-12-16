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

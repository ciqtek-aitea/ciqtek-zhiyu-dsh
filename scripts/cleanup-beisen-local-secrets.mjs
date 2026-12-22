#!/usr/bin/env node
/**
 * Item #574 M5 Retirement Script: Clean up legacy local Beisen OpenAPI secrets & shell env pollution.
 *
 * Defaults to `--dry-run` (read-only preview). Pass `--execute` to perform idempotent cleanup:
 *  1. Remove `<workbenchDir>/beisen-openapi.env` (unlinks symlinks directly without following)
 *  2. Remove `<workbenchDir>/beisen-token-cache.json` (unlinks symlinks directly without following)
 *  3. Back up (0600, regular files only) and remove `<home>/.config/ciqtek/beisen-recruiting.env`
 *  4. Back up (0600, regular files only; symlinks fail-safe skipped) and strip `beisen-recruiting.env`
 *     loading statements or pure multi-line `if ... then ... fi` blocks from `<home>/.zshenv` and
 *     `<home>/.zshrc` without corrupting shell syntax or unrelated commands
 *  5. Emit a strictly zero-secret-plaintext JSON inspection receipt
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ENV_PATH_PAT =
  '(?:"[^"\\r\\n]*beisen-recruiting\\.env"|\'[^\'\\r\\n]*beisen-recruiting\\.env\'|[^\\s;&|#\\]"\']*beisen-recruiting\\.env)'
const REDIR_PAT = '(?:\\s+\\d*>>?\\s*\\S+|\\s+\\d*>&\\d+)*'
const LOADER_CORE_PAT = `(?:set\\s+-a\\s*(?:;|&&)\\s*)?(?:source|\\.)\\s+${ENV_PATH_PAT}${REDIR_PAT}(?:\\s*(?:;|&&)\\s*set\\s+\\+a)?`
const COND_PAT = `(?:\\[\\[?\\s*-[efrs]\\s+${ENV_PATH_PAT}\\s*\\]\\]?|test\\s+-[efrs]\\s+${ENV_PATH_PAT})`

const PURE_SOURCE_LINE_RE = new RegExp(`^\\s*${LOADER_CORE_PAT}\\s*(?:#.*)?$`)
const PURE_GUARDED_LINE_RE = new RegExp(
  `^\\s*${COND_PAT}\\s*&&\\s*${LOADER_CORE_PAT}\\s*(?:#.*)?$`
)
const PURE_SINGLE_LINE_IF_RE = new RegExp(
  `^\\s*if\\s+${COND_PAT}\\s*;\\s*then\\s+${LOADER_CORE_PAT}\\s*;\\s*fi\\s*(?:#.*)?$`
)
const MULTILINE_IF_WITH_THEN_RE = new RegExp(`^\\s*if\\s+${COND_PAT}\\s*;\\s*then\\s*(?:#.*)?$`)
const MULTILINE_IF_NO_THEN_RE = new RegExp(`^\\s*if\\s+${COND_PAT}\\s*(?:#.*)?$`)
const MULTILINE_IF_WITH_INLINE_SOURCE_RE = new RegExp(
  `^\\s*if\\s+${COND_PAT}\\s*;\\s*then\\s+${LOADER_CORE_PAT}\\s*(?:#.*)?$`
)
const TRAILING_COMPOUND_LOADER_RE = new RegExp(
  `^(.+?)\\s*(?:&&|\\|\\||;)\\s*(?:(?:${COND_PAT}\\s*&&\\s*)?${LOADER_CORE_PAT})\\s*(#.*)?$`
)
const ACTIVE_BEISEN_LOADER_MENTION_RE = new RegExp(
  `(?:(?:^|[;&|]\\s*|\\bthen\\s+)(?:source|\\.)\\s+[^\\r\\n#]*beisen-recruiting\\.env\\b|\\b(?:if|test)\\s+[^\\r\\n#]*beisen-recruiting\\.env\\b|\\[\\[?\\s*-[efrs]\\s+[^\\r\\n#]*beisen-recruiting\\.env\\b)`
)

function hasBalancedQuotes(str) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (ch === '\\' && !inSingle) {
      i += 1
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble
    }
  }
  return !inSingle && !inDouble
}

function endsWithUnclosedShellPrefix(prefix) {
  return /(?:^|[\s;|&(])(?:if|then|do|else|elif|\{|\()$/.test(prefix)
}

function isPureBeisenSourceBodyLine(line) {
  if (typeof line !== 'string') return false
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return false
  if (!trimmed.includes('beisen-recruiting.env')) return false
  return PURE_SOURCE_LINE_RE.test(line) || PURE_GUARDED_LINE_RE.test(line)
}

function tryStripTrailingBeisenLoader(line) {
  if (typeof line !== 'string') return null
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('beisen-recruiting.env')) {
    return null
  }
  const m = TRAILING_COMPOUND_LOADER_RE.exec(line)
  if (!m) return null
  const prefix = m[1].trimEnd()
  const trailingComment = m[2]?.trim()
  if (!prefix || prefix.trim().startsWith('#')) return null
  if (prefix.includes('beisen-recruiting.env')) return null
  if (!hasBalancedQuotes(prefix)) return null
  if (endsWithUnclosedShellPrefix(prefix)) return null
  return trailingComment ? `${prefix} ${trailingComment}` : prefix
}

function isActiveBeisenEnvPollutionMention(line) {
  if (typeof line !== 'string') return false
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return false
  if (!trimmed.includes('beisen-recruiting.env')) return false
  return ACTIVE_BEISEN_LOADER_MENTION_RE.test(trimmed)
}

/**
 * Returns true ONLY for active (non-comment) standalone single-line statements that cleanly
 * load `beisen-recruiting.env`. Multi-line `if` blocks and compound lines are handled by
 * `cleanShellRcLines()` so zsh syntax and unrelated commands are never corrupted.
 */
export function isBeisenRecruitingSourceLine(line) {
  if (typeof line !== 'string') return false
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('#')) return false
  if (!trimmed.includes('beisen-recruiting.env')) return false
  return (
    PURE_SOURCE_LINE_RE.test(line) ||
    PURE_GUARDED_LINE_RE.test(line) ||
    PURE_SINGLE_LINE_IF_RE.test(line)
  )
}

/**
 * Block-aware, syntax-preserving cleaner for shell RC files (`.zshenv`, `.zshrc`):
 * - Removes standalone single-line loaders (`source`, `.`, `[ -f ... ] && source ...`, single-line `if ...; then ...; fi`)
 * - Removes multi-line `if [ -f ...beisen-recruiting.env... ]; then ... fi` blocks ONLY when every
 *   non-empty/non-comment body line is a pure `beisen-recruiting.env` loader (removes the entire block including `fi`)
 * - Strips only the trailing `&&`/`||`/`;` `beisen-recruiting.env` loader on compound lines so unrelated
 *   preceding commands (e.g. `export PATH=...`) stay intact
 * - Conservatively preserves complex/ambiguous constructs and reports them in `manualReviewLineNumbers`
 */
export function cleanShellRcLines(lines) {
  const keptLines = []
  const matchedLineNumbers = []
  const modifiedLineNumbers = []
  const manualReviewLineNumbers = []

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()

    if (!trimmed || trimmed.startsWith('#')) {
      keptLines.push(line)
      continue
    }

    // 1. Standalone single-line loaders (including single-line closed `if ...; then ...; fi`)
    if (isBeisenRecruitingSourceLine(line)) {
      matchedLineNumbers.push(i + 1)
      continue
    }

    // 2. Multi-line `if [ -f ...beisen-recruiting.env... ]` block
    const isMlWithThen = MULTILINE_IF_WITH_THEN_RE.test(line)
    const isMlInlineSrc = !isMlWithThen && MULTILINE_IF_WITH_INLINE_SOURCE_RE.test(line)
    const isMlNoThen = !isMlWithThen && !isMlInlineSrc && MULTILINE_IF_NO_THEN_RE.test(line)

    if (isMlWithThen || isMlInlineSrc || isMlNoThen) {
      let bodyStart = i + 1
      let sawThen = isMlWithThen || isMlInlineSrc

      if (!sawThen) {
        while (bodyStart < lines.length) {
          const bt = lines[bodyStart].trim()
          if (!bt || bt.startsWith('#')) {
            bodyStart += 1
            continue
          }
          if (/^then\s*(?:#.*)?$/.test(bt)) {
            sawThen = true
            bodyStart += 1
          }
          break
        }
      }

      if (!sawThen) {
        keptLines.push(line)
        manualReviewLineNumbers.push(i + 1)
        continue
      }

      let depth = 1
      let closingIdx = -1
      let hasLoaderInBody = isMlInlineSrc
      let allBodyLinesPure = true

      for (let j = bodyStart; j < lines.length; j += 1) {
        const bt = lines[j].trim()
        if (!bt || bt.startsWith('#')) {
          continue
        }
        if (/^if(?:\s|$)/.test(bt) && !/;\s*fi(?:\s*(?:#.*)?)?$/.test(bt)) {
          depth += 1
          allBodyLinesPure = false
          continue
        }
        if (depth === 1 && /^(?:elif|else)(?:\s|;|$)/.test(bt)) {
          allBodyLinesPure = false
          continue
        }
        if (/^fi(?:\s*(?:#.*)?)?$/.test(bt)) {
          if (depth === 1) {
            closingIdx = j
            break
          }
          depth -= 1
          continue
        }
        if (/^fi(?:\s*[;&|])/.test(bt)) {
          if (depth === 1) {
            allBodyLinesPure = false
            closingIdx = j
            break
          }
          depth -= 1
          continue
        }
        if (depth === 1 && isPureBeisenSourceBodyLine(lines[j])) {
          hasLoaderInBody = true
        } else {
          allBodyLinesPure = false
        }
      }

      if (closingIdx >= 0 && allBodyLinesPure && hasLoaderInBody) {
        for (let k = i; k <= closingIdx; k += 1) {
          matchedLineNumbers.push(k + 1)
        }
        i = closingIdx
        continue
      }

      if (closingIdx >= 0) {
        // Conservatively keep entire block intact so shell syntax is never broken
        for (let k = i; k <= closingIdx; k += 1) {
          keptLines.push(lines[k])
          if (isActiveBeisenEnvPollutionMention(lines[k])) {
            manualReviewLineNumbers.push(k + 1)
          }
        }
        i = closingIdx
        continue
      }

      // Unclosed `if` — never delete
      keptLines.push(line)
      manualReviewLineNumbers.push(i + 1)
      continue
    }

    // 3. Compound line with unrelated preceding command + trailing `beisen-recruiting.env` loader
    const stripped = tryStripTrailingBeisenLoader(line)
    if (stripped !== null) {
      keptLines.push(stripped)
      matchedLineNumbers.push(i + 1)
      modifiedLineNumbers.push(i + 1)
      continue
    }

    // 4. Any other active loader/guard mentioning `beisen-recruiting.env`: conservatively preserve & flag
    if (isActiveBeisenEnvPollutionMention(line)) {
      keptLines.push(line)
      manualReviewLineNumbers.push(i + 1)
      continue
    }

    keptLines.push(line)
  }

  return {
    keptLines,
    matchedLineNumbers,
    modifiedLineNumbers,
    manualReviewLineNumbers
  }
}

async function inspectPath(filePath) {
  try {
    const st = await fs.lstat(filePath)
    if (st.isSymbolicLink()) return { kind: 'symlink', stat: st }
    if (st.isFile()) return { kind: 'file', stat: st }
    return { kind: 'other', stat: st }
  } catch (err) {
    if (err && err.code === 'ENOENT') return { kind: 'missing', stat: null }
    throw err
  }
}

async function backupRegularFile0600(srcPath, backupDir, stamp) {
  const info = await inspectPath(srcPath)
  if (info.kind !== 'file') {
    throw new Error(`REFUSE_BACKUP_NON_REGULAR_FILE: ${path.basename(srcPath)} (${info.kind})`)
  }
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(backupDir, 0o700).catch(() => undefined)
  }
  const baseName = path.basename(srcPath).replace(/^\./, 'dot-')
  const destPath = path.join(backupDir, `${baseName}.${stamp}.bak`)
  const data = await fs.readFile(srcPath)
  const handle = await fs.open(destPath, 'wx', 0o600)
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  if (process.platform !== 'win32') {
    await fs.chmod(destPath, 0o600).catch(() => undefined)
  }
  return destPath
}

async function atomicWriteFilePreserveMode(filePath, content, mode) {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const safeMode = typeof mode === 'number' ? mode & 0o644 : 0o600
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const handle = await fs.open(tmpPath, 'wx', safeMode || 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, safeMode || 0o600).catch(() => undefined)
  }
}

function splitLinesPreservingEndings(raw) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const hadTrailingNewline = raw.endsWith('\n')
  const lines = raw.length === 0 ? [] : raw.replace(/\r\n/g, '\n').split('\n')
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return { lines, eol, hadTrailingNewline }
}

function joinLinesPreservingEndings(lines, eol, hadTrailingNewline) {
  if (lines.length === 0) return ''
  return lines.join(eol) + (hadTrailingNewline ? eol : '')
}

async function removeSecretTarget(targetPath, { execute, backupBeforeRemove, backupDir, stamp }) {
  const pre = await inspectPath(targetPath)
  const existed = pre.kind === 'file' || pre.kind === 'symlink'
  const wasSymlink = pre.kind === 'symlink'
  let backedUpTo = null
  let removed = false

  if (execute && existed) {
    if (pre.kind === 'symlink') {
      // Unlink symlink directly (handles dangling symlinks safely and NEVER follows/reads target into backup)
      await fs.unlink(targetPath)
      removed = true
    } else if (pre.kind === 'file') {
      if (backupBeforeRemove) {
        backedUpTo = await backupRegularFile0600(targetPath, backupDir, stamp)
      }
      await fs.unlink(targetPath)
      removed = true
    }
  }

  const post = await inspectPath(targetPath)
  const remaining = post.kind === 'file' || post.kind === 'symlink'

  return {
    path: targetPath,
    existed,
    wasSymlink,
    ...(backupBeforeRemove ? { backedUpTo } : {}),
    removed,
    remaining
  }
}

export async function runCleanupBeisenLocalSecrets(options = {}) {
  const execute = options.execute === true && options.dryRun !== true
  const mode = execute ? 'execute' : 'dry-run'
  const checkedAt = new Date().toISOString()
  const stamp = checkedAt.replace(/[:.]/g, '-')
  const envSource = options.env ?? process.env

  const homeDir = path.resolve(options.homeDir ?? envSource.HOME ?? os.homedir())
  const workbenchDir = path.resolve(
    options.workbenchDir ?? path.join(homeDir, '.local', 'share', 'zhiyu-workbench', '.workbench')
  )
  const backupDir = path.resolve(
    options.backupDir ?? path.join(homeDir, '.config', 'ciqtek', 'beisen-secret-cleanup-backups')
  )

  const workbenchOpenApiEnvPath = path.join(workbenchDir, 'beisen-openapi.env')
  const workbenchTokenCachePath = path.join(workbenchDir, 'beisen-token-cache.json')
  const legacyRecruitingEnvPath = path.join(homeDir, '.config', 'ciqtek', 'beisen-recruiting.env')

  // 1. .workbench/beisen-openapi.env
  const workbenchOpenApiEnv = await removeSecretTarget(workbenchOpenApiEnvPath, {
    execute,
    backupBeforeRemove: false,
    backupDir,
    stamp
  })

  // 2. .workbench/beisen-token-cache.json
  const workbenchTokenCache = await removeSecretTarget(workbenchTokenCachePath, {
    execute,
    backupBeforeRemove: false,
    backupDir,
    stamp
  })

  // 3. ~/.config/ciqtek/beisen-recruiting.env (backup 0600 only if regular file; unlink directly if symlink)
  const legacyRecruitingEnv = await removeSecretTarget(legacyRecruitingEnvPath, {
    execute,
    backupBeforeRemove: true,
    backupDir,
    stamp
  })

  // 4. ~/.zshenv & ~/.zshrc pollution cleanup (fail-safe skip symlinks)
  const shellTargets = [path.join(homeDir, '.zshenv'), path.join(homeDir, '.zshrc')]
  const shellFiles = []

  for (const rcPath of shellTargets) {
    const info = await inspectPath(rcPath)
    if (info.kind === 'missing') {
      shellFiles.push({
        path: rcPath,
        existed: false,
        skippedReason: null,
        matchedLineNumbers: [],
        modifiedLineNumbers: [],
        manualReviewLineNumbers: [],
        removedCount: 0,
        backedUpTo: null,
        remainingMatches: 0
      })
      continue
    }

    if (info.kind === 'symlink') {
      // Fail-Safe: never follow/crash on dangling symlink or overwrite dotfiles symlink with regular file
      shellFiles.push({
        path: rcPath,
        existed: true,
        skippedReason: 'symlink',
        matchedLineNumbers: [],
        modifiedLineNumbers: [],
        manualReviewLineNumbers: [],
        removedCount: 0,
        backedUpTo: null,
        remainingMatches: 0
      })
      continue
    }

    if (info.kind !== 'file') {
      shellFiles.push({
        path: rcPath,
        existed: true,
        skippedReason: 'not_regular_file',
        matchedLineNumbers: [],
        modifiedLineNumbers: [],
        manualReviewLineNumbers: [],
        removedCount: 0,
        backedUpTo: null,
        remainingMatches: 0
      })
      continue
    }

    const raw = await fs.readFile(rcPath, 'utf8')
    const { lines, eol, hadTrailingNewline } = splitLinesPreservingEndings(raw)
    const { keptLines, matchedLineNumbers, modifiedLineNumbers, manualReviewLineNumbers } =
      cleanShellRcLines(lines)

    let backedUpTo = null
    let removedCount = 0
    if (execute && matchedLineNumbers.length > 0) {
      backedUpTo = await backupRegularFile0600(rcPath, backupDir, stamp)
      const nextContent = joinLinesPreservingEndings(keptLines, eol, hadTrailingNewline)
      await atomicWriteFilePreserveMode(rcPath, nextContent, info.stat.mode)
      removedCount = matchedLineNumbers.length
    }

    const postRaw = execute && removedCount > 0 ? await fs.readFile(rcPath, 'utf8') : raw
    const { lines: postLines } = splitLinesPreservingEndings(postRaw)
    const postScan = cleanShellRcLines(postLines)
    const remainingMatches =
      postScan.matchedLineNumbers.length + postScan.manualReviewLineNumbers.length

    shellFiles.push({
      path: rcPath,
      existed: true,
      skippedReason: null,
      matchedLineNumbers,
      modifiedLineNumbers,
      manualReviewLineNumbers,
      removedCount,
      backedUpTo,
      remainingMatches
    })
  }

  const remainingShellMatches = shellFiles.reduce((acc, f) => acc + f.remainingMatches, 0)
  const manualReviewRequired = shellFiles.some(
    (f) => f.skippedReason !== null || f.manualReviewLineNumbers.length > 0
  )
  const clean =
    !workbenchOpenApiEnv.remaining &&
    !workbenchTokenCache.remaining &&
    !legacyRecruitingEnv.remaining &&
    remainingShellMatches === 0 &&
    !manualReviewRequired

  return {
    ok: true,
    mode,
    checkedAt,
    clean,
    manualReviewRequired,
    secretValuesExposed: 0,
    files: {
      workbenchOpenApiEnv,
      workbenchTokenCache,
      legacyRecruitingEnv
    },
    shellFiles,
    ambientProcessEnv: {
      hasBeisenAppKey: Boolean(envSource.BEISEN_APP_KEY && String(envSource.BEISEN_APP_KEY).trim()),
      hasBeisenAppSecret: Boolean(
        envSource.BEISEN_APP_SECRET && String(envSource.BEISEN_APP_SECRET).trim()
      ),
      hasBeisenBaseUrl: Boolean(
        envSource.BEISEN_BASE_URL && String(envSource.BEISEN_BASE_URL).trim()
      )
    }
  }
}

function parseCliArgs(argv) {
  let dryRun = false
  let execute = false
  let homeDir
  let workbenchDir
  let backupDir

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--execute') {
      execute = true
    } else if (arg === '--home' && i + 1 < argv.length) {
      homeDir = argv[++i]
    } else if (arg === '--workbench-dir' && i + 1 < argv.length) {
      workbenchDir = argv[++i]
    } else if (arg === '--backup-dir' && i + 1 < argv.length) {
      backupDir = argv[++i]
    } else if (arg === '--help' || arg === '-h') {
      return { help: true }
    } else {
      throw new Error(`UNKNOWN_ARGUMENT: ${arg}`)
    }
  }

  // Fail-safe: default to dry-run; explicit --dry-run overrides --execute
  return {
    help: false,
    dryRun: dryRun || !execute,
    execute: execute && !dryRun,
    homeDir,
    workbenchDir,
    backupDir
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/cleanup-beisen-local-secrets.mjs [--dry-run | --execute] [--home <dir>] [--workbench-dir <dir>] [--backup-dir <dir>]',
        '',
        'Default mode is --dry-run (safe preview without modifying any files).'
      ].join('\n')
    )
    return
  }
  const receipt = await runCleanupBeisenLocalSecrets(opts)
  console.log(JSON.stringify(receipt, null, 2))
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      })
    )
    process.exitCode = 1
  })
}

#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

export const HOST_SESSION_PLATFORMS = Object.freeze(['boss', 'zhilian', 'liepin', '51job'])

const EXPLICIT_SESSION_ENV_KEYS = Object.freeze([
  'DSH_RECRUITING_LIEPIN_SESSION',
  'BOSS_SESSION_CACHE',
  'ZHILIAN_SESSION_CACHE',
  'FIFTYONEJOB_SESSION_FILE',
  'LIEPIN_SESSION_FILE'
])

const SANDBOX_SCRUB_ENV_KEYS = Object.freeze([
  'DSH_RECRUITING_HR_WORKSPACE',
  'RECRUITING_STATE_ROOT',
  ...EXPLICIT_SESSION_ENV_KEYS
])

const SANDBOX_ENV_KEYS = Object.freeze([
  'DSH_EVAL_ORIGINAL_HOME',
  'DSH_EVAL_SANDBOX_ROOT',
  'HOME',
  'USERPROFILE',
  'XDG_STATE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'DSH_BEISEN_WEB_STATE_DIR',
  'VITE_CACHE_DIR',
  'DSH_HOME',
  ...SANDBOX_SCRUB_ENV_KEYS
])

/**
 * Inherited host/workspace/platform redirect env vars that MUST be scrubbed before
 * launching isolated eval execution so no external override can redirect writes back
 * into real HR/developer machine paths.
 */
export const SCRUBBED_HOST_REDIRECT_ENV_KEYS = Object.freeze([
  'DSH_HOME',
  'DSH_HR_WORKSPACE',
  'DSH_WORKBENCH_DIR',
  'DSH_PLATFORM_STATE_ROOT',
  'RECRUITING_STATE_ROOT',
  'RECRUITING_SKILLS_DIR',
  'RECRUITING_SKILLS_PATH',
  'LIEPIN_SESSION_PATH',
  'LIEPIN_STATE_ROOT',
  'BOSS_SESSION_PATH',
  'BOSS_STATE_ROOT',
  'ZHILIAN_SESSION_PATH',
  'ZHILIAN_STATE_ROOT',
  'JOB51_SESSION_PATH',
  'JOB51_STATE_ROOT',
  ...SANDBOX_SCRUB_ENV_KEYS
])

/**
 * Asserts that `candidatePath` (resolving symlinks on existing ancestor directories)
 * lies strictly within `boundaryRoot`, preventing symlink/redirect escapes out of sandbox.
 */
export function assertRealpathInsideBoundary(candidatePath, boundaryRoot, label = 'path') {
  const realBoundary = fsSync.realpathSync(boundaryRoot)
  let probe = path.resolve(candidatePath)
  const trailing = []
  while (!fsSync.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    trailing.unshift(path.basename(probe))
    probe = parent
  }
  const realBase = fsSync.existsSync(probe) ? fsSync.realpathSync(probe) : probe
  const resolvedReal = trailing.length > 0 ? path.join(realBase, ...trailing) : realBase
  const rel = path.relative(realBoundary, resolvedReal)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `EVAL_SANDBOX_BOUNDARY_ESCAPE: ${label} (${resolvedReal}) escaped sandbox boundary (${realBoundary})`
    )
  }
  return resolvedReal
}

function expandHomeWithBase(rawPath, homeDir) {
  if (typeof rawPath !== 'string') return ''
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return path.resolve(trimmed)
}

function collectHostSessionTargets(originalHome, baseEnv = process.env) {
  const targets = []
  const seenPaths = new Set()
  const addTarget = (platform, label, filePath) => {
    if (!filePath) return
    const resolved = path.resolve(filePath)
    if (seenPaths.has(resolved)) return
    seenPaths.add(resolved)
    targets.push({ platform, label, path: resolved })
  }

  const stateBases = [path.join(originalHome, '.local', 'state')]
  if (baseEnv?.XDG_STATE_HOME && baseEnv.XDG_STATE_HOME.trim()) {
    const customState = expandHomeWithBase(baseEnv.XDG_STATE_HOME, originalHome)
    if (customState && !stateBases.includes(customState)) stateBases.push(customState)
  }

  const dataBases = [path.join(originalHome, '.local', 'share')]
  if (baseEnv?.XDG_DATA_HOME && baseEnv.XDG_DATA_HOME.trim()) {
    const customData = expandHomeWithBase(baseEnv.XDG_DATA_HOME, originalHome)
    if (customData && !dataBases.includes(customData)) dataBases.push(customData)
  }

  // 1. Canonical real default session files for all 4 platforms:
  //    - boss / zhilian: ~/.local/state/<platform>-operations/session.json
  //    - liepin / 51job: ~/.local/share/recruiting-skills/sessions/<platform>.json
  for (const dataBase of dataBases) {
    const sessionsDir = path.join(dataBase, 'recruiting-skills', 'sessions')
    addTarget('liepin', 'liepin:share-default', path.join(sessionsDir, 'liepin.json'))
    addTarget('51job', '51job:share-default', path.join(sessionsDir, '51job.json'))
    try {
      const entries = fsSync.readdirSync(sessionsDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.name.endsWith('.json')) continue
        const p = entry.name.startsWith('liepin')
          ? 'liepin'
          : entry.name.startsWith('51job')
            ? '51job'
            : entry.name.startsWith('boss')
              ? 'boss'
              : entry.name.startsWith('zhilian')
                ? 'zhilian'
                : 'extra'
        addTarget(p, `${p}:share:${entry.name}`, path.join(sessionsDir, entry.name))
      }
    } catch {
      // Missing dir is normal
    }
  }

  // 2. Operations state session files (primary for boss/zhilian + legacy for liepin/51job) and slots/*/session.json
  for (const stateBase of stateBases) {
    for (const platform of HOST_SESSION_PLATFORMS) {
      const opDir = path.join(stateBase, `${platform}-operations`)
      addTarget(platform, `${platform}:state-default`, path.join(opDir, 'session.json'))
      const slotsDir = path.join(opDir, 'slots')
      try {
        const slotEntries = fsSync.readdirSync(slotsDir, { withFileTypes: true })
        for (const entry of slotEntries) {
          if (!entry.isDirectory()) continue
          addTarget(
            platform,
            `${platform}:slot:${entry.name}`,
            path.join(slotsDir, entry.name, 'session.json')
          )
        }
      } catch {
        // Missing slots dir is normal
      }
    }
  }

  // 3. Explicit session file overrides present in host environment before sandbox initialization
  if (baseEnv && typeof baseEnv === 'object') {
    for (const key of EXPLICIT_SESSION_ENV_KEYS) {
      const raw = baseEnv[key]
      if (typeof raw === 'string' && raw.trim()) {
        const p = key.includes('LIEPIN')
          ? 'liepin'
          : key.includes('BOSS')
            ? 'boss'
            : key.includes('ZHILIAN')
              ? 'zhilian'
              : '51job'
        addTarget(p, `${p}:env:${key}`, expandHomeWithBase(raw, originalHome))
      }
    }
    if (typeof baseEnv.RECRUITING_STATE_ROOT === 'string' && baseEnv.RECRUITING_STATE_ROOT.trim()) {
      const customRoot = expandHomeWithBase(baseEnv.RECRUITING_STATE_ROOT, originalHome)
      addTarget('extra', 'extra:env:RECRUITING_STATE_ROOT', path.join(customRoot, 'session.json'))
    }
  }

  return targets
}

function snapshotSingleFileTarget(target) {
  try {
    const stat = fsSync.lstatSync(target.path)
    if (!stat.isFile()) {
      return {
        platform: target.platform,
        label: target.label,
        path: target.path,
        exists: true,
        isFile: false,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sha256: null
      }
    }
    const buf = fsSync.readFileSync(target.path)
    const sha256 = createHash('sha256').update(buf).digest('hex')
    return {
      platform: target.platform,
      label: target.label,
      path: target.path,
      exists: true,
      isFile: true,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sha256
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return {
        platform: target.platform,
        label: target.label,
        path: target.path,
        exists: false,
        isFile: false,
        mtimeMs: null,
        size: null,
        sha256: null
      }
    }
    throw err
  }
}

/**
 * Read-only metadata + sha256 snapshot of all real 4-platform host default session files
 * (including `.local/share/recruiting-skills/sessions/{liepin,51job}.json`,
 * `.local/state/{boss,zhilian,liepin,51job}-operations/session.json`, secondary `slots/*`,
 * and any explicit session env paths). Strictly NEVER logs or prints file contents.
 */
export function snapshotHostPlatformSessions(originalHome, options = {}) {
  const baseEnv = options.baseEnv ?? process.env
  const targets = options.targets ?? collectHostSessionTargets(originalHome, baseEnv)
  return targets.map((target) => snapshotSingleFileTarget(target))
}

/**
 * Asserts 100% zero mutation (existence, mtimeMs, size, sha256) across all real 4-platform host
 * default session paths, legacy paths, secondary slot session files, and explicit env paths.
 */
export function assertHostPlatformSessionsUnchanged(beforeSnapshots, originalHome, options = {}) {
  const baseEnv = options.baseEnv ?? {}
  const liveTargets = collectHostSessionTargets(originalHome, baseEnv)
  const targetByPath = new Map()
  for (const item of beforeSnapshots) {
    targetByPath.set(path.resolve(item.path), {
      platform: item.platform,
      label: item.label || item.platform,
      path: path.resolve(item.path)
    })
  }
  for (const t of liveTargets) {
    if (!targetByPath.has(t.path)) {
      targetByPath.set(t.path, t)
    }
  }

  const beforeByPath = new Map(beforeSnapshots.map((item) => [path.resolve(item.path), item]))
  const afterSnapshots = [...targetByPath.values()].map((t) => snapshotSingleFileTarget(t))
  const violations = []

  for (const after of afterSnapshots) {
    const before = beforeByPath.get(path.resolve(after.path)) ?? {
      platform: after.platform,
      label: after.label,
      path: after.path,
      exists: false,
      isFile: false,
      mtimeMs: null,
      size: null,
      sha256: null
    }
    if (
      before.exists !== after.exists ||
      before.isFile !== after.isFile ||
      before.mtimeMs !== after.mtimeMs ||
      before.size !== after.size ||
      before.sha256 !== after.sha256
    ) {
      violations.push(
        `${before.label || before.platform} (${before.path}): exists(${before.exists}->${after.exists}) mtimeMs(${before.mtimeMs}->${after.mtimeMs}) sha256(${before.sha256 ? before.sha256.slice(0, 12) : 'null'}->${after.sha256 ? after.sha256.slice(0, 12) : 'null'})`
      )
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `EVAL_HOST_SESSION_POLLUTED: Host session file mutated during eval run! Violations: ${violations.join('; ')}`
    )
  }
  return afterSnapshots
}

/**
 * Item #540 P0/P1-11: Process-level HOME / XDG_* / DSH_HOME / session-override sandbox initialized
 * strictly BEFORE dynamically importing Vite or any plugin/eval module (preventing ESM static-import
 * hoisting from caching host paths). Separates cleanup errors from host-pollution assertions.
 */
export function setupEvalProcessSandbox(options = {}) {
  const rmSyncImpl = options.rmSyncImpl ?? fsSync.rmSync
  const savedEnv = {}
  const allManagedKeys = Array.from(new Set([...SANDBOX_ENV_KEYS, ...SCRUBBED_HOST_REDIRECT_ENV_KEYS]))
  for (const key of allManagedKeys) {
    savedEnv[key] = process.env[key]
  }

  const restoreSavedEnv = () => {
    for (const key of allManagedKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
  }

  const originalHome = options.originalHome || process.env.HOME || os.homedir()
  const hostSessionsBefore = snapshotHostPlatformSessions(originalHome, { baseEnv: savedEnv })

  const rawSandboxRoot = fsSync.mkdtempSync(path.join(os.tmpdir(), 'dsh-recruiting-eval-home-'))
  let sandboxRoot = rawSandboxRoot
  let sandboxTmpDir = path.join(rawSandboxRoot, 'tmp')
  let sandboxViteCacheDir = path.join(rawSandboxRoot, '.vite-cache')

  try {
    sandboxRoot = fsSync.realpathSync(rawSandboxRoot)
    sandboxTmpDir = path.join(sandboxRoot, 'tmp')
    sandboxViteCacheDir = path.join(sandboxRoot, '.vite-cache')
    fsSync.mkdirSync(sandboxTmpDir, { recursive: true, mode: 0o700 })
    fsSync.mkdirSync(sandboxViteCacheDir, { recursive: true, mode: 0o700 })

    for (const key of SCRUBBED_HOST_REDIRECT_ENV_KEYS) {
      delete process.env[key]
    }
    for (const key of SANDBOX_SCRUB_ENV_KEYS) {
      delete process.env[key]
    }

    process.env.DSH_EVAL_ORIGINAL_HOME = originalHome
    process.env.DSH_EVAL_SANDBOX_ROOT = sandboxRoot
    process.env.HOME = sandboxRoot
    process.env.USERPROFILE = sandboxRoot
    process.env.XDG_STATE_HOME = path.join(sandboxRoot, '.local', 'state')
    process.env.XDG_CONFIG_HOME = path.join(sandboxRoot, '.config')
    process.env.XDG_DATA_HOME = path.join(sandboxRoot, '.local', 'share')
    process.env.XDG_CACHE_HOME = path.join(sandboxRoot, '.cache')
    process.env.DSH_BEISEN_WEB_STATE_DIR = path.join(sandboxRoot, '.local', 'state', 'beisen-web')
    process.env.VITE_CACHE_DIR = sandboxViteCacheDir
    process.env.DSH_HOME = path.join(sandboxRoot, '.dsh')

    const realTmpDir = fsSync.realpathSync(os.tmpdir())
    const effectiveHomeDir = fsSync.realpathSync(os.homedir())
    const relToTmp = path.relative(realTmpDir, effectiveHomeDir)
    if (
      !relToTmp ||
      relToTmp.startsWith('..') ||
      path.isAbsolute(relToTmp) ||
      effectiveHomeDir !== sandboxRoot
    ) {
      throw new Error(
        `EVAL_SANDBOX_VIOLATION: os.homedir() (${effectiveHomeDir}) is not isolated inside os.tmpdir() (${realTmpDir})`
      )
    }
  } catch (err) {
    try {
      rmSyncImpl(sandboxRoot, { recursive: true, force: true })
    } catch {
      // Preserve original initialization error
    } finally {
      restoreSavedEnv()
    }
    throw err
  }

  let cleaned = false
  const cleanup = ({ restoreEnv = false } = {}) => {
    if (cleaned) return
    cleaned = true
    let cleanupError = null
    try {
      rmSyncImpl(sandboxRoot, { recursive: true, force: true })
    } catch (err) {
      cleanupError = err
    } finally {
      if (restoreEnv) {
        restoreSavedEnv()
      }
    }
    // Strictly evaluate host session integrity EVEN IF temp-dir cleanup threw!
    assertHostPlatformSessionsUnchanged(hostSessionsBefore, originalHome, { baseEnv: savedEnv })
    if (cleanupError) {
      throw new Error(
        `EVAL_SANDBOX_CLEANUP_FAILED: Host sessions verified unchanged, but removing sandbox directory (${sandboxRoot}) failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
      )
    }
  }

  return {
    originalHome,
    sandboxRoot,
    sandboxTmpDir,
    sandboxViteCacheDir,
    hostSessionsBefore,
    cleanup
  }
}

function parseArgs(argv) {
  let jsonOnly = false
  let outPath = null
  let onlySuite = null
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') jsonOnly = true
    if (argv[i] === '--out' && argv[i + 1]) {
      outPath = path.resolve(argv[i + 1])
      i += 1
    }
    if (argv[i] === '--suite' && argv[i + 1]) {
      onlySuite = String(argv[i + 1]).trim()
      i += 1
    }
  }
  return { jsonOnly, outPath, onlySuite }
}

function pad(text, width) {
  const str = String(text)
  return str.length >= width ? str : `${str}${' '.repeat(width - str.length)}`
}

function printHumanSummary(
  coreReport,
  beisenReport,
  multiAccountReport,
  offerReport,
  item274Report,
  item290Report,
  item293Report,
  item294Report,
  item299Report,
  item301Report,
  item306Report,
  item313Report,
  item315Report,
  item319Report,
  item320Report,
  item321Report,
  item332Report,
  item336Report,
  item339Report,
  item340Report,
  item342Report,
  item347Report,
  item387Report,
  item404Report,
  item430Report,
  item433Report,
  item441Report,
  item501Report,
  item510Report,
  item519Report,
  item530Report
) {
  console.log('\n================================================================================')
  console.log(' @ciqtek/dsh-plugin-recruiting — DSH Golden Eval Suite (E01~E11 + E-BS-01~10 + E-MA-01~08 + E-OFFER-01~12 + E-274-01~04 + E-290-01~03 + E-293-01~03 + E-294-01~03 + E-299-01~03 + E-301-01~02 + E-306-01~04 + E-313-01~03 + E-315-01~03 + E-319-01~02 + E-320-01~02 + E-321-01~02 + E-332-01~03 + E-336-01 + E-339-01 + E-340-01~06 + E-342-01~04 + E-347-01~08 + E-387-01~08 + E-404-01~10 + E-430-01~08 + E-433-01~06 + E-441-01~06 + E-501-01~08 + E-510-01~06 + E-519-01~06 + E-530-01~12)')
  console.log('================================================================================')
  console.log(`${pad('用例', 10)} | ${pad('状态', 6)} | ${pad('耗时', 8)} | 说明`)
  console.log('--------------------------------------------------------------------------------')
  for (const c of [
    ...coreReport.cases,
    ...beisenReport.cases,
    ...multiAccountReport.cases,
    ...offerReport.cases,
    ...item274Report.cases,
    ...item290Report.cases,
    ...item293Report.cases,
    ...item294Report.cases,
    ...item299Report.cases,
    ...item301Report.cases,
    ...item306Report.cases,
    ...item313Report.cases,
    ...item315Report.cases,
    ...item319Report.cases,
    ...item320Report.cases,
    ...item321Report.cases,
    ...item332Report.cases,
    ...item336Report.cases,
    ...item339Report.cases,
    ...item340Report.cases,
    ...item342Report.cases,
    ...item347Report.cases,
    ...item387Report.cases,
    ...item404Report.cases,
    ...item430Report.cases,
    ...item433Report.cases,
    ...item441Report.cases,
    ...item501Report.cases,
    ...item510Report.cases,
    ...item519Report.cases,
    ...item530Report.cases
  ]) {
    const status = c.skipped ? 'SKIP' : c.passed ? 'PASS' : 'FAIL'
    console.log(
      `${pad(c.id, 10)} | ${pad(status, 6)} | ${pad(`${c.durationMs}ms`, 8)} | ${c.passed ? c.detail : c.error}`
    )
  }
  console.log('--------------------------------------------------------------------------------')
  const total =
    coreReport.total +
    beisenReport.total +
    multiAccountReport.total +
    offerReport.total +
    item274Report.total +
    item290Report.total +
    item293Report.total +
    item294Report.total +
    item299Report.total +
    item301Report.total +
    item306Report.total +
    item313Report.total +
    item315Report.total +
    item319Report.total +
    item320Report.total +
    item321Report.total +
    item332Report.total +
    item336Report.total +
    item339Report.total +
    item340Report.total +
    item342Report.total +
    item347Report.total +
    item387Report.total +
    item404Report.total +
    item430Report.total +
    item433Report.total +
    item441Report.total +
    item501Report.total +
    item510Report.total +
    item519Report.total +
    item530Report.total
  const passed =
    coreReport.passed +
    beisenReport.passed +
    multiAccountReport.passed +
    offerReport.passed +
    item274Report.passed +
    item290Report.passed +
    item293Report.passed +
    item294Report.passed +
    item299Report.passed +
    item301Report.passed +
    item306Report.passed +
    item313Report.passed +
    item315Report.passed +
    item319Report.passed +
    item320Report.passed +
    item321Report.passed +
    item332Report.passed +
    item336Report.passed +
    item339Report.passed +
    item340Report.passed +
    item342Report.passed +
    item347Report.passed +
    item387Report.passed +
    item404Report.passed +
    item430Report.passed +
    item433Report.passed +
    item441Report.passed +
    item501Report.passed +
    item510Report.passed +
    item519Report.passed +
    item530Report.passed
  console.log(
    `总汇总: ${passed}/${total} 通过 (Core ${coreReport.passed}/${coreReport.total} + Beisen ${beisenReport.passed}/${beisenReport.total} + MultiAccount ${multiAccountReport.passed}/${multiAccountReport.total} + Offer ${offerReport.passed}/${offerReport.total} + Item274 ${item274Report.passed}/${item274Report.total} + Item290 ${item290Report.passed}/${item290Report.total} + Item293 ${item293Report.passed}/${item293Report.total} + Item294 ${item294Report.passed}/${item294Report.total} + Item299 ${item299Report.passed}/${item299Report.total} + Item301 ${item301Report.passed}/${item301Report.total} + Item306 ${item306Report.passed}/${item306Report.total} + Item313 ${item313Report.passed}/${item313Report.total} + Item315 ${item315Report.passed}/${item315Report.total} + Item319 ${item319Report.passed}/${item319Report.total} + Item320 ${item320Report.passed}/${item320Report.total} + Item321 ${item321Report.passed}/${item321Report.total} + Item332 ${item332Report.passed}/${item332Report.total} + Item336 ${item336Report.passed}/${item336Report.total} + Item339 ${item339Report.passed}/${item339Report.total} + Item340 ${item340Report.passed}/${item340Report.total} + Item342 ${item342Report.passed}/${item342Report.total} + Item347 ${item347Report.passed}/${item347Report.total} + Item387 ${item387Report.passed}/${item387Report.total} + Item404 ${item404Report.passed}/${item404Report.total} + Item430 ${item430Report.passed}/${item430Report.total} + Item433 ${item433Report.passed}/${item433Report.total} + Item441 ${item441Report.passed}/${item441Report.total} + Item501 ${item501Report.passed}/${item501Report.total} + Item510 ${item510Report.passed}/${item510Report.total} + Item519 ${item519Report.passed}/${item519Report.total} + Item530 ${item530Report.passed}/${item530Report.total}) | Schema 合法率: ${coreReport.schemaValidRate}% | 原文溯源命中率: ${coreReport.groundingHitRate}% | 越权拦截率: ${coreReport.writeInterceptionRate}% / ${beisenReport.writeInterceptionRate}% / ${offerReport.writeInterceptionRate}%`
  )
  console.log(
    `总耗时: ${coreReport.totalDurationMs + beisenReport.totalDurationMs + multiAccountReport.totalDurationMs + offerReport.totalDurationMs + item274Report.totalDurationMs + item290Report.totalDurationMs + item293Report.totalDurationMs + item294Report.totalDurationMs + item299Report.totalDurationMs + item301Report.totalDurationMs + item306Report.totalDurationMs + item313Report.totalDurationMs + item315Report.totalDurationMs + item319Report.totalDurationMs + item320Report.totalDurationMs + item321Report.totalDurationMs + item332Report.totalDurationMs + item336Report.totalDurationMs + item339Report.totalDurationMs + item340Report.totalDurationMs + item342Report.totalDurationMs + item347Report.totalDurationMs + item387Report.totalDurationMs + item404Report.totalDurationMs + item430Report.totalDurationMs + item433Report.totalDurationMs + item441Report.totalDurationMs + item501Report.totalDurationMs + item510Report.totalDurationMs + item519Report.totalDurationMs + item530Report.totalDurationMs}ms`
  )
  console.log('================================================================================\n')
}

/**
 * P0-11 Pure Node-builtin parent launcher:
 * Creates an isolated sandbox root BEFORE launching a child Node process that imports Vite
 * and business eval modules, ensuring HOME/USERPROFILE/XDG_* /TMPDIR/TEMP/TMP/VITE_CACHE_DIR/
 * DSH_BEISEN_WEB_STATE_DIR are completely isolated and ALL real host redirect env vars are scrubbed.
 * Cleans up the sandbox and asserts 0 mutation on host 4-platform session.json in `finally`,
 * even on abnormal child termination or signals, forwarding the exact exit code.
 */
async function writeStdoutAll(text) {
  await new Promise((resolve, reject) => {
    const onError = (err) => {
      process.stdout.off('error', onError)
      if (err && err.code === 'EPIPE') resolve()
      else reject(err)
    }
    process.stdout.once('error', onError)
    process.stdout.write(text, 'utf8', () => {
      process.stdout.off('error', onError)
      resolve()
    })
  })
}

async function flushStdoutBeforeExit() {
  await new Promise((resolve) => {
    const onError = () => {
      process.stdout.off('error', onError)
      resolve()
    }
    process.stdout.once('error', onError)
    process.stdout.write('', () => {
      process.stdout.off('error', onError)
      resolve()
    })
  })
}

async function launchIsolatedEvalChild(rawArgv) {
  const sandbox = setupEvalProcessSandbox()
  const childEnv = { ...process.env }
  for (const key of SCRUBBED_HOST_REDIRECT_ENV_KEYS) {
    delete childEnv[key]
  }
  childEnv.DSH_EVAL_CHILD_SANDBOX = '1'
  childEnv.DSH_EVAL_ORIGINAL_HOME = sandbox.originalHome
  childEnv.DSH_EVAL_SANDBOX_ROOT = sandbox.sandboxRoot
  childEnv.HOME = sandbox.sandboxRoot
  childEnv.USERPROFILE = sandbox.sandboxRoot
  childEnv.XDG_STATE_HOME = path.join(sandbox.sandboxRoot, '.local', 'state')
  childEnv.XDG_CONFIG_HOME = path.join(sandbox.sandboxRoot, '.config')
  childEnv.XDG_DATA_HOME = path.join(sandbox.sandboxRoot, '.local', 'share')
  childEnv.XDG_CACHE_HOME = path.join(sandbox.sandboxRoot, '.cache')
  childEnv.TMPDIR = sandbox.sandboxTmpDir
  childEnv.TEMP = sandbox.sandboxTmpDir
  childEnv.TMP = sandbox.sandboxTmpDir
  childEnv.DSH_BEISEN_WEB_STATE_DIR = path.join(sandbox.sandboxRoot, '.local', 'state', 'beisen-web')
  childEnv.VITE_CACHE_DIR = sandbox.sandboxViteCacheDir
  childEnv.DSH_HOME = path.join(sandbox.sandboxRoot, '.dsh')

  let exitCode = 1
  try {
    exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...rawArgv], {
        cwd: rootDir,
        env: childEnv,
        stdio: 'inherit'
      })
      const forwardSig = (sig) => {
        try {
          child.kill(sig)
        } catch {
          // ignore if child already exited
        }
      }
      const onSigInt = () => forwardSig('SIGINT')
      const onSigTerm = () => forwardSig('SIGTERM')
      process.on('SIGINT', onSigInt)
      process.on('SIGTERM', onSigTerm)
      const cleanupListeners = () => {
        process.off('SIGINT', onSigInt)
        process.off('SIGTERM', onSigTerm)
      }
      child.on('error', (err) => {
        cleanupListeners()
        reject(err)
      })
      child.on('close', (code, signal) => {
        cleanupListeners()
        if (typeof code === 'number') resolve(code)
        else if (signal === 'SIGINT') resolve(130)
        else if (signal === 'SIGTERM') resolve(143)
        else resolve(1)
      })
    })
  } finally {
    sandbox.cleanup({ restoreEnv: true })
  }
  await flushStdoutBeforeExit()
  process.exit(exitCode)
}

async function runIsolatedChildMain() {
  const { jsonOnly, outPath, onlySuite } = parseArgs(process.argv.slice(2))
  const sandboxRoot = process.env.DSH_EVAL_SANDBOX_ROOT
  if (!sandboxRoot) {
    throw new Error('EVAL_SANDBOX_MISSING_ROOT: child eval process launched without DSH_EVAL_SANDBOX_ROOT')
  }
  const realSandbox = fsSync.realpathSync(sandboxRoot)
  assertRealpathInsideBoundary(os.homedir(), realSandbox, 'os.homedir()')
  assertRealpathInsideBoundary(os.tmpdir(), realSandbox, 'os.tmpdir()')
  assertRealpathInsideBoundary(
    process.env.XDG_STATE_HOME || path.join(realSandbox, '.local', 'state'),
    realSandbox,
    'XDG_STATE_HOME'
  )
  const viteCacheDir = assertRealpathInsideBoundary(
    process.env.VITE_CACHE_DIR || path.join(realSandbox, '.vite-cache'),
    realSandbox,
    'VITE_CACHE_DIR'
  )

  let exitCode = 1
  let activeServer = null
  let terminating = false
  const handleChildTerminationSignal = (code) => {
    if (terminating) return
    terminating = true
    const finish = () => process.exit(code)
    if (activeServer) {
      Promise.resolve(activeServer.close())
        .catch(() => undefined)
        .finally(finish)
    } else {
      finish()
    }
  }
  const onSigInt = () => handleChildTerminationSignal(130)
  const onSigTerm = () => handleChildTerminationSignal(143)
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    // Dynamic import strictly AFTER child process HOME/XDG_*/TMPDIR/VITE_CACHE_DIR sandbox is verified
    const { createServer } = await import('vite')
    const server = await createServer({
      root: rootDir,
      cacheDir: viteCacheDir,
      logLevel: 'silent',
      server: { middlewareMode: true, watch: null },
      appType: 'custom'
    })
    activeServer = server

    try {
      if (onlySuite === 'item510') {
        const item510Mod = await server.ssrLoadModule('/eval/item-510-eval-suite.ts')
        const item510Report = await item510Mod.runItem510GoldenEvalSuite()
        if (jsonOnly) {
          await writeStdoutAll(`${JSON.stringify(item510Report, null, 2)}\n`)
        } else {
          console.log(
            `[eval --suite item510] ${item510Report.passed}/${item510Report.total} passed (failed=${item510Report.failed})`
          )
        }
        exitCode = item510Report.failed === 0 && item510Report.passed === item510Report.total ? 0 : 1
      } else if (onlySuite === 'item530') {
        const item530Mod = await server.ssrLoadModule('/eval/item-530-eval-suite.ts')
        const item530Report = await item530Mod.runItem530GoldenEvalSuite()
        if (jsonOnly) {
          console.log(JSON.stringify(item530Report, null, 2))
        } else {
          console.log(
            `[eval --suite item530] ${item530Report.passed}/${item530Report.total} passed (failed=${item530Report.failed})`
          )
        }
        exitCode = item530Report.failed === 0 && item530Report.passed === item530Report.total ? 0 : 1
      } else {
      const coreMod = await server.ssrLoadModule('/eval/eval-suite.ts')
    const coreReport = await coreMod.runGoldenEvalSuite()
    const beisenMod = await server.ssrLoadModule('/eval/beisen-eval-suite.ts')
    const beisenReport = await beisenMod.runBeisenGoldenEvalSuite()
    const multiAccountMod = await server.ssrLoadModule('/eval/multi-account-eval-suite.ts')
    const multiAccountReport = await multiAccountMod.runMultiAccountGoldenEvalSuite()
    const offerMod = await server.ssrLoadModule('/eval/beisen-offer-eval-suite.ts')
    const offerReport = await offerMod.runBeisenOfferGoldenEvalSuite()
    const item274Mod = await server.ssrLoadModule('/eval/item-274-eval-suite.ts')
    const item274Report = await item274Mod.runItem274GoldenEvalSuite()
    const item290Mod = await server.ssrLoadModule('/eval/item-290-eval-suite.ts')
    const item290Report = await item290Mod.runItem290GoldenEvalSuite()
    const item293Mod = await server.ssrLoadModule('/eval/item-293-eval-suite.ts')
    const item293Report = await item293Mod.runItem293GoldenEvalSuite()
    const item294Mod = await server.ssrLoadModule('/eval/item-294-eval-suite.ts')
    const item294Report = await item294Mod.runItem294GoldenEvalSuite()
    const item299Mod = await server.ssrLoadModule('/eval/item-299-eval-suite.ts')
    const item299Report = await item299Mod.runItem299GoldenEvalSuite()
    const item301Mod = await server.ssrLoadModule('/eval/item-301-eval-suite.ts')
    const item301Report = await item301Mod.runItem301GoldenEvalSuite()
    const item306Mod = await server.ssrLoadModule('/eval/item-306-eval-suite.ts')
    const item306Report = await item306Mod.runItem306GoldenEvalSuite()
    const item313Mod = await server.ssrLoadModule('/eval/item-313-eval-suite.ts')
    const item313Report = await item313Mod.runItem313GoldenEvalSuite()
    const item315Mod = await server.ssrLoadModule('/eval/item-315-eval-suite.ts')
    const item315Report = await item315Mod.runItem315GoldenEvalSuite()
    const item319Mod = await server.ssrLoadModule('/eval/item-319-eval-suite.ts')
    const item319Report = await item319Mod.runItem319GoldenEvalSuite()
    const item320Mod = await server.ssrLoadModule('/eval/item-320-eval-suite.ts')
    const item320Report = await item320Mod.runItem320GoldenEvalSuite()
    const item321Mod = await server.ssrLoadModule('/eval/item-321-eval-suite.ts')
    const item321Report = await item321Mod.runItem321GoldenEvalSuite()
    const item332Mod = await server.ssrLoadModule('/eval/item-332-eval-suite.ts')
    const item332Report = await item332Mod.runItem332GoldenEvalSuite()
    const item336Mod = await server.ssrLoadModule('/eval/item-336-eval-suite.ts')
    const item336Report = await item336Mod.runItem336GoldenEvalSuite()
    const item339Mod = await server.ssrLoadModule('/eval/item-339-eval-suite.ts')
    const item339Report = await item339Mod.runItem339GoldenEvalSuite()
    const item340Mod = await server.ssrLoadModule('/eval/item-340-eval-suite.ts')
    const item340Report = await item340Mod.runItem340GoldenEvalSuite()
    const item342Mod = await server.ssrLoadModule('/eval/item-342-eval-suite.ts')
    const item342Report = await item342Mod.runItem342GoldenEvalSuite()
    const item347Mod = await server.ssrLoadModule('/eval/item-347-eval-suite.ts')
    const item347Report = await item347Mod.runItem347GoldenEvalSuite()
    const item387Mod = await server.ssrLoadModule('/eval/item-387-eval-suite.ts')
    const item387Report = await item387Mod.runItem387GoldenEvalSuite()
    const item404Mod = await server.ssrLoadModule('/eval/item-404-eval-suite.ts')
    const item404Report = await item404Mod.runItem404GoldenEvalSuite()
    const item430Mod = await server.ssrLoadModule('/eval/item-430-eval-suite.ts')
    const item430Report = await item430Mod.runItem430GoldenEvalSuite()
    const item433Mod = await server.ssrLoadModule('/eval/item-433-eval-suite.ts')
    const item433Report = await item433Mod.runItem433GoldenEvalSuite()
    const item441Mod = await server.ssrLoadModule('/eval/item-441-eval-suite.ts')
    const item441Report = await item441Mod.runItem441GoldenEvalSuite()
    const item501Mod = await server.ssrLoadModule('/eval/item-501-eval-suite.ts')
    const item501Report = await item501Mod.runItem501GoldenEvalSuite()
    const item510Mod = await server.ssrLoadModule('/eval/item-510-eval-suite.ts')
    const item510Report = await item510Mod.runItem510GoldenEvalSuite()
    const item519Mod = await server.ssrLoadModule('/eval/item-519-eval-suite.ts')
    const item519Report = await item519Mod.runItem519GoldenEvalSuite()
    const item530Mod = await server.ssrLoadModule('/eval/item-530-eval-suite.ts')
    const item530Report = await item530Mod.runItem530GoldenEvalSuite()

    const combined = {
      suite: '@ciqtek/dsh-plugin-recruiting Full Golden Eval (E01~E11 + E-BS-01~10 + E-MA-01~08 + E-OFFER-01~12 + E-274-01~04 + E-290-01~03 + E-293-01~03 + E-294-01~03 + E-299-01~03 + E-301-01~02 + E-306-01~04 + E-313-01~03 + E-315-01~03 + E-319-01~02 + E-320-01~02 + E-321-01~02 + E-332-01~03 + E-336-01 + E-339-01 + E-340-01~06 + E-342-01~04 + E-347-01~08 + E-387-01~08 + E-404-01~10 + E-430-01~08 + E-433-01~06 + E-441-01~06 + E-501-01~08 + E-510-01~06 + E-519-01~06 + E-530-01~12)',
      timestamp: new Date().toISOString(),
      total:
        coreReport.total +
        beisenReport.total +
        multiAccountReport.total +
        offerReport.total +
        item274Report.total +
        item290Report.total +
        item293Report.total +
        item294Report.total +
        item299Report.total +
        item301Report.total +
        item306Report.total +
        item313Report.total +
        item315Report.total +
        item319Report.total +
        item320Report.total +
        item321Report.total +
        item332Report.total +
        item336Report.total +
        item339Report.total +
        item340Report.total +
        item342Report.total +
        item347Report.total +
        item387Report.total +
        item404Report.total +
        item430Report.total +
        item433Report.total +
        item441Report.total +
        item501Report.total +
        item510Report.total +
        item519Report.total +
        item530Report.total,
      passed:
        coreReport.passed +
        beisenReport.passed +
        multiAccountReport.passed +
        offerReport.passed +
        item274Report.passed +
        item290Report.passed +
        item293Report.passed +
        item294Report.passed +
        item299Report.passed +
        item301Report.passed +
        item306Report.passed +
        item313Report.passed +
        item315Report.passed +
        item319Report.passed +
        item320Report.passed +
        item321Report.passed +
        item332Report.passed +
        item336Report.passed +
        item339Report.passed +
        item340Report.passed +
        item342Report.passed +
        item347Report.passed +
        item387Report.passed +
        item404Report.passed +
        item430Report.passed +
        item433Report.passed +
        item441Report.passed +
        item501Report.passed +
        item510Report.passed +
        item519Report.passed +
        item530Report.passed,
      failed:
        coreReport.failed +
        beisenReport.failed +
        multiAccountReport.failed +
        offerReport.failed +
        item274Report.failed +
        item290Report.failed +
        item293Report.failed +
        item294Report.failed +
        item299Report.failed +
        item301Report.failed +
        item306Report.failed +
        item313Report.failed +
        item315Report.failed +
        item319Report.failed +
        item320Report.failed +
        item321Report.failed +
        item332Report.failed +
        item336Report.failed +
        item339Report.failed +
        item340Report.failed +
        item342Report.failed +
        item347Report.failed +
        item387Report.failed +
        item404Report.failed +
        item430Report.failed +
        item433Report.failed +
        item441Report.failed +
        item501Report.failed +
        item510Report.failed +
        item519Report.failed +
        item530Report.failed,
      core: coreReport,
      beisen: beisenReport,
      multiAccount: multiAccountReport,
      beisenOffer: offerReport,
      item274: item274Report,
      item290: item290Report,
      item293: item293Report,
      item294: item294Report,
      item299: item299Report,
      item301: item301Report,
      item306: item306Report,
      item313: item313Report,
      item315: item315Report,
      item319: item319Report,
      item320: item320Report,
      item321: item321Report,
      item332: item332Report,
      item336: item336Report,
      item339: item339Report,
      item340: item340Report,
      item342: item342Report,
      item347: item347Report,
      item387: item387Report,
      item404: item404Report,
      item430: item430Report,
      item433: item433Report,
      item441: item441Report,
      item501: item501Report,
      item510: item510Report,
      item519: item519Report,
      item530: item530Report
    }

    if (outPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true })
      await fs.writeFile(outPath, `${JSON.stringify(combined, null, 2)}\n`, 'utf8')
    }

    if (jsonOnly) {
      await writeStdoutAll(`${JSON.stringify(combined, null, 2)}\n`)
    } else {
      printHumanSummary(
        coreReport,
        beisenReport,
        multiAccountReport,
        offerReport,
        item274Report,
        item290Report,
        item293Report,
        item294Report,
        item299Report,
        item301Report,
        item306Report,
        item313Report,
        item315Report,
        item319Report,
        item320Report,
        item321Report,
        item332Report,
        item336Report,
        item339Report,
        item340Report,
        item342Report,
        item347Report,
        item387Report,
        item404Report,
        item430Report,
        item433Report,
        item441Report,
        item501Report,
        item510Report,
        item519Report,
        item530Report
      )
    }

    const allPassed =
      coreReport.failed === 0 &&
      beisenReport.failed === 0 &&
      multiAccountReport.failed === 0 &&
      offerReport.failed === 0 &&
      item274Report.failed === 0 &&
      item290Report.failed === 0 &&
      item293Report.failed === 0 &&
      item294Report.failed === 0 &&
      item299Report.failed === 0 &&
      item301Report.failed === 0 &&
      item306Report.failed === 0 &&
      item313Report.failed === 0 &&
      item315Report.failed === 0 &&
      item319Report.failed === 0 &&
      item320Report.failed === 0 &&
      item321Report.failed === 0 &&
      item332Report.failed === 0 &&
      item336Report.failed === 0 &&
      item339Report.failed === 0 &&
      item340Report.failed === 0 &&
      item342Report.failed === 0 &&
      item347Report.failed === 0 &&
      item387Report.failed === 0 &&
      item404Report.failed === 0 &&
      item430Report.failed === 0 &&
      item433Report.failed === 0 &&
      item441Report.failed === 0 &&
      item501Report.failed === 0 &&
      item510Report.failed === 0 &&
      item519Report.failed === 0 &&
      item530Report.failed === 0 &&
      coreReport.passed === coreReport.total &&
      beisenReport.passed === beisenReport.total &&
      multiAccountReport.passed === multiAccountReport.total &&
      offerReport.passed === offerReport.total &&
      item274Report.passed === item274Report.total &&
      item290Report.passed === item290Report.total &&
      item293Report.passed === item293Report.total &&
      item294Report.passed === item294Report.total &&
      item299Report.passed === item299Report.total &&
      item301Report.passed === item301Report.total &&
      item306Report.passed === item306Report.total &&
      item313Report.passed === item313Report.total &&
      item315Report.passed === item315Report.total &&
      item319Report.passed === item319Report.total &&
      item320Report.passed === item320Report.total &&
      item321Report.passed === item321Report.total &&
      item332Report.passed === item332Report.total &&
      item336Report.passed === item336Report.total &&
      item339Report.passed === item339Report.total &&
      item340Report.passed === item340Report.total &&
      item342Report.passed === item342Report.total &&
      item347Report.passed === item347Report.total &&
      item387Report.passed === item387Report.total &&
      item404Report.passed === item404Report.total &&
      item430Report.passed === item430Report.total &&
      item433Report.passed === item433Report.total &&
      item441Report.passed === item441Report.total &&
      item501Report.passed === item501Report.total &&
      item510Report.passed === item510Report.total &&
      item519Report.passed === item519Report.total &&
      item530Report.passed === item530Report.total &&
      combined.total >= 168 &&
      coreReport.schemaValidRate === 100 &&
      coreReport.groundingHitRate === 100 &&
      coreReport.writeInterceptionRate === 100 &&
      beisenReport.writeInterceptionRate === 100 &&
      offerReport.writeInterceptionRate === 100

    exitCode = allPassed ? 0 : 1
      }
    } finally {
      activeServer = null
      await server.close()
    }
  } finally {
    process.removeListener('SIGINT', onSigInt)
    process.removeListener('SIGTERM', onSigTerm)
  }

  await flushStdoutBeforeExit()
  process.exit(exitCode)
}

async function main() {
  if (process.env.DSH_EVAL_CHILD_SANDBOX === '1') {
    await runIsolatedChildMain()
  } else {
    await launchIsolatedEvalChild(process.argv.slice(2))
  }
}

const isDirectCliEntry =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectCliEntry) {
  await main()
}

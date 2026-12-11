import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach } from 'vitest'

/**
 * Per-worker Vitest sandbox isolation (Item #179):
 * Guarantees every test file executes inside its own isolated temporary HOME
 * under os.tmpdir() BEFORE any test module resolves default session/state paths.
 * Works both alongside tests/vitest-global-setup.ts and standalone if a runner
 * executes a single test file directly.
 */
function resolveRealpathSafe(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

function isInsideTmpDir(candidatePath: string): boolean {
  const realTmp = resolveRealpathSafe(os.tmpdir())
  const realCandidate = resolveRealpathSafe(candidatePath)
  return realCandidate === realTmp || realCandidate.startsWith(`${realTmp}${path.sep}`)
}

const inheritedSandboxRoot = process.env.DSH_VITEST_SANDBOX_ROOT?.trim()
const hasValidInheritedSandbox = Boolean(
  inheritedSandboxRoot && fs.existsSync(inheritedSandboxRoot) && isInsideTmpDir(inheritedSandboxRoot)
)

const ownsSandboxRoot = !hasValidInheritedSandbox
const sandboxRoot = resolveRealpathSafe(
  hasValidInheritedSandbox
    ? inheritedSandboxRoot!
    : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recruiting-vitest-worker-'))
)

if (!process.env.DSH_VITEST_ORIGINAL_HOME) {
  process.env.DSH_VITEST_ORIGINAL_HOME = process.env.HOME || os.homedir()
}
process.env.DSH_VITEST_SANDBOX_ROOT = sandboxRoot

const rawWorkerHome = path.join(sandboxRoot, `worker-${process.pid}-${randomUUID().slice(0, 8)}`)
fs.mkdirSync(rawWorkerHome, { recursive: true, mode: 0o700 })
const workerHome = resolveRealpathSafe(rawWorkerHome)

function applyWorkerSandboxEnv(): void {
  process.env.HOME = workerHome
  process.env.USERPROFILE = workerHome
  process.env.XDG_STATE_HOME = path.join(workerHome, '.local', 'state')
  process.env.XDG_CONFIG_HOME = path.join(workerHome, '.config')
  process.env.XDG_DATA_HOME = path.join(workerHome, '.local', 'share')
  process.env.XDG_CACHE_HOME = path.join(workerHome, '.cache')
  process.env.DSH_BEISEN_WEB_STATE_DIR = path.join(workerHome, '.local', 'state', 'beisen-web')
}

applyWorkerSandboxEnv()

const effectiveHome = os.homedir()
if (
  resolveRealpathSafe(effectiveHome) !== resolveRealpathSafe(workerHome) ||
  !isInsideTmpDir(effectiveHome)
) {
  throw new Error(
    `[vitest-sandbox] Refusing to run tests without isolated HOME: os.homedir()=${effectiveHome}, expected=${workerHome}`
  )
}

afterEach(() => {
  applyWorkerSandboxEnv()
})

afterAll(() => {
  fs.rmSync(workerHome, { recursive: true, force: true })
  if (ownsSandboxRoot) {
    fs.rmSync(sandboxRoot, { recursive: true, force: true })
  }
})

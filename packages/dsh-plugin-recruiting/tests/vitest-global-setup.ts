import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Global Vitest sandbox isolation (Item #179):
 * Forces HOME / USERPROFILE / XDG_* / DSH_BEISEN_WEB_STATE_DIR into a dedicated
 * temporary directory BEFORE any test worker spawns or resolves default paths,
 * ensuring tests can NEVER read or overwrite real developer/HR machine state
 * under ~/.local/state, ~/.local/share, or ~/.config.
 */
export default function globalSetup(): () => void {
  const originalHome = process.env.HOME || os.homedir()
  const rawSandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-recruiting-vitest-home-'))
  const sandboxRoot = fs.realpathSync(rawSandboxRoot)

  process.env.DSH_VITEST_ORIGINAL_HOME = originalHome
  process.env.DSH_VITEST_SANDBOX_ROOT = sandboxRoot
  process.env.HOME = sandboxRoot
  process.env.USERPROFILE = sandboxRoot
  process.env.XDG_STATE_HOME = path.join(sandboxRoot, '.local', 'state')
  process.env.XDG_CONFIG_HOME = path.join(sandboxRoot, '.config')
  process.env.XDG_DATA_HOME = path.join(sandboxRoot, '.local', 'share')
  process.env.XDG_CACHE_HOME = path.join(sandboxRoot, '.cache')
  process.env.DSH_BEISEN_WEB_STATE_DIR = path.join(sandboxRoot, '.local', 'state', 'beisen-web')

  return () => {
    fs.rmSync(sandboxRoot, { recursive: true, force: true })
  }
}

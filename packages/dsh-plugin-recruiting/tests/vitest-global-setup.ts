import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type HostSentinelKind = 'session' | 'workbench'

export interface HostSentinelEntry {
  readonly kind: HostSentinelKind
  readonly label: string
  readonly path: string
  readonly exists: boolean
  readonly size: number | null
  readonly mtimeMs: number | null
  readonly sha256: string | null
}

export interface HostSentinelEvaluation {
  readonly fatalViolations: string[]
  readonly warnings: string[]
}

export interface HostSentinelAssertOptions {
  readonly strictWorkbench?: boolean
  readonly warn?: (message: string) => void
}

const HOST_SENTINEL_PLATFORMS = ['boss', 'zhilian', 'liepin', '51job'] as const

export function listHostSentinelTargets(
  baseHome: string
): Array<{ kind: HostSentinelKind; label: string; path: string }> {
  const resolvedHome = path.resolve(baseHome)
  return [
    ...HOST_SENTINEL_PLATFORMS.map((platform) => ({
      kind: 'session' as const,
      label: `${platform}:session.json`,
      path: path.join(resolvedHome, '.local', 'state', `${platform}-operations`, 'session.json')
    })),
    {
      kind: 'workbench' as const,
      label: 'workbench:talent-pool/index.json',
      path: path.join(
        resolvedHome,
        '.local',
        'share',
        'zhiyu-workbench',
        '.workbench',
        'talent-pool',
        'index.json'
      )
    }
  ]
}

function statSentinelTarget(target: {
  kind: HostSentinelKind
  label: string
  path: string
}): HostSentinelEntry {
  try {
    const st = fs.statSync(target.path)
    const content = fs.readFileSync(target.path)
    const sha256 = createHash('sha256').update(content).digest('hex')
    return {
      kind: target.kind,
      label: target.label,
      path: target.path,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        kind: target.kind,
        label: target.label,
        path: target.path,
        exists: false,
        size: null,
        mtimeMs: null,
        sha256: null
      }
    }
    throw err
  }
}

export function captureHostSentinelSnapshot(baseHome: string): HostSentinelEntry[] {
  return listHostSentinelTargets(baseHome).map(statSentinelTarget)
}

export function evaluateHostSentinelSnapshots(
  before: readonly HostSentinelEntry[],
  after: readonly HostSentinelEntry[],
  options?: { strictWorkbench?: boolean }
): HostSentinelEvaluation {
  const strictWorkbench =
    options?.strictWorkbench ?? process.env.DSH_VITEST_STRICT_WORKBENCH === '1'
  const afterByPath = new Map(after.map((entry) => [entry.path, entry]))
  const fatalViolations: string[] = []
  const warnings: string[] = []

  for (const prev of before) {
    const next = afterByPath.get(prev.path)
    if (!next) {
      fatalViolations.push(`${prev.label} (${prev.path}): missing from post-run snapshot`)
      continue
    }
    if (prev.exists !== next.exists) {
      fatalViolations.push(
        `${prev.label} (${prev.path}): existence changed (${String(prev.exists)} -> ${String(next.exists)})`
      )
      continue
    }
    if (prev.exists && next.exists) {
      const diffs: string[] = []
      if (prev.size !== next.size) diffs.push(`size ${prev.size} -> ${next.size}`)
      if (prev.mtimeMs !== next.mtimeMs) diffs.push(`mtimeMs ${prev.mtimeMs} -> ${next.mtimeMs}`)
      if (prev.sha256 !== next.sha256) {
        diffs.push(
          `sha256 ${(prev.sha256 ?? '').slice(0, 12)} -> ${(next.sha256 ?? '').slice(0, 12)}`
        )
      }
      if (diffs.length > 0) {
        const message = `${prev.label} (${prev.path}): mutated (${diffs.join(', ')})`
        if (prev.kind === 'workbench' && !strictWorkbench) {
          warnings.push(message)
        } else {
          fatalViolations.push(message)
        }
      }
    }
  }
  return { fatalViolations, warnings }
}

export function diffHostSentinelSnapshots(
  before: readonly HostSentinelEntry[],
  after: readonly HostSentinelEntry[]
): string[] {
  const { fatalViolations, warnings } = evaluateHostSentinelSnapshots(before, after, {
    strictWorkbench: true
  })
  return [...fatalViolations, ...warnings]
}

export function assertHostSentinelUnchanged(
  before: readonly HostSentinelEntry[],
  baseHome: string,
  options?: HostSentinelAssertOptions
): { warnings: string[] } {
  const after = captureHostSentinelSnapshot(baseHome)
  const { fatalViolations, warnings } = evaluateHostSentinelSnapshots(before, after, options)
  if (warnings.length > 0) {
    const warn = options?.warn ?? ((msg: string) => console.warn(msg))
    warn(
      [
        '[vitest-host-sentinel] WARN: Existing real host workbench file changed during Vitest run (expected if live DeepSeek Harness.app flushed concurrently; set DSH_VITEST_STRICT_WORKBENCH=1 to hard-fail):',
        ...warnings.map((w) => `  - ${w}`)
      ].join('\n')
    )
  }
  if (fatalViolations.length > 0) {
    throw new Error(
      [
        '[vitest-host-sentinel] FATAL: Real host state files changed during Vitest run!',
        ...fatalViolations.map((v) => `  - ${v}`)
      ].join('\n')
    )
  }
  return { warnings }
}

/**
 * Global Vitest sandbox isolation (Item #179) + real-host zero-change sentinel (Item #788):
 * 1. Captures (exists, size, mtimeMs, sha256) for real host 4-platform session.json files
 *    and ~/.local/share/zhiyu-workbench/.workbench/talent-pool/index.json under originalHome.
 * 2. Forces HOME / USERPROFILE / XDG_* / DSH_BEISEN_WEB_STATE_DIR into a dedicated
 *    temporary directory BEFORE any test worker spawns or resolves default paths.
 * 3. On teardown, hard-fails on any create/modify/delete of the 4 platform session.json files
 *    or existence change of talent-pool/index.json (or any mutation when DSH_VITEST_STRICT_WORKBENCH=1);
 *    emits a clear WARN if pre-existing talent-pool/index.json was flushed by live DSH.
 */
export default function globalSetup(): () => void {
  const originalHome = process.env.HOME || os.homedir()
  const hostBaseline = captureHostSentinelSnapshot(originalHome)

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
    try {
      assertHostSentinelUnchanged(hostBaseline, originalHome)
    } finally {
      fs.rmSync(sandboxRoot, { recursive: true, force: true })
    }
  }
}

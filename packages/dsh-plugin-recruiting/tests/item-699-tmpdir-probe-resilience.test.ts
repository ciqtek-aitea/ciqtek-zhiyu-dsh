import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectStartup, resolveSafeProbeCwd } from '../bin/desktop-startup.mjs'
import { apply, createFallbackDshToolsModule } from '../src/host/dsh-plugin.js'
import type { RecruitingHostPlugin } from '../src/host/index.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import { sanitizeProcessTempEnv } from '../src/host/services/safe-temp-dir.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const tmpDirs: string[] = []
const cleanupFns: Array<() => void> = []

const savedEnv = {
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  DARWIN_USER_TEMP_DIR: process.env.DARWIN_USER_TEMP_DIR
}

function makeTmpDir(prefix: string): string {
  const base = fs.existsSync('/tmp') ? '/tmp' : os.tmpdir()
  const dir = fs.mkdtempSync(path.join(base, prefix))
  tmpDirs.push(dir)
  return dir
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8')
}

afterEach(() => {
  while (cleanupFns.length > 0) cleanupFns.pop()?.()
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key]
    else process.env[key] = val
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Item #699: desktop-startup probe resilience, temp env self-healing, and schedule observability', () => {
  it('1. resolveSafeProbeCwd rejects /tmp/oacp-*, dead dirs, files, and TCC folders, falling back deterministically', () => {
    const root = makeTmpDir('item-699-cwd-')
    const fakeHome = path.join(root, 'home')
    const docsDir = path.join(fakeHome, 'Documents')
    const darwinTmp = path.join(root, 'darwin-tmp')
    const regularFile = path.join(root, 'not-a-dir')
    fs.mkdirSync(docsDir, { recursive: true })
    fs.mkdirSync(darwinTmp, { recursive: true })
    fs.writeFileSync(regularFile, 'x', 'utf8')

    // Rejects dead /tmp/oacp-* and picks valid DARWIN_USER_TEMP_DIR on darwin
    expect(
      resolveSafeProbeCwd({
        platform: 'darwin',
        home: fakeHome,
        env: {
          TMPDIR: '/tmp/oacp-501/152e7f0f/run-dead',
          DARWIN_USER_TEMP_DIR: darwinTmp,
          TEMP: '/private/tmp/oacp-501/dead',
          TMP: '/nonexistent/path'
        }
      })
    ).toBe(darwinTmp)

    // Rejects macOS TCC-protected ~/Documents and regular files; falls back to /tmp
    const fallback = resolveSafeProbeCwd({
      platform: 'darwin',
      home: fakeHome,
      env: {
        TMPDIR: docsDir,
        DARWIN_USER_TEMP_DIR: regularFile,
        TEMP: '/tmp/oacp-501/dead',
        TMP: ''
      }
    })
    expect(fallback).toBe('/tmp')
    expect(fs.statSync(fallback).isDirectory()).toBe(true)
  })

  it('2. inspectStartup succeeds when TMPDIR/TEMP/TMP point to deleted /tmp/oacp-* or nonexistent dirs', async () => {
    const root = makeTmpDir('item-699-probe-')
    const fakeHome = path.join(root, 'home')
    const profileDir = path.join(fakeHome, '.dsh', 'profiles', 'desktop')
    const workdir = path.join(fakeHome, '.local', 'share', 'zhiyu-workbench', 'agent-workdir')
    fs.mkdirSync(profileDir, { recursive: true })
    fs.mkdirSync(workdir, { recursive: true })
    fs.writeFileSync(
      path.join(profileDir, 'cordis.patch.yml'),
      `- id: bots\n  name: '@kadaliao/dsh-bots'\n  config:\n    enabled: true\n    workdir: ${workdir}\n`,
      'utf8'
    )

    // Case A: Exact incident shape — deleted /tmp/oacp-* in TMPDIR/TEMP/TMP
    process.env.TMPDIR = '/tmp/oacp-501/152e7f0f/run-deleted-699'
    process.env.TEMP = '/tmp/oacp-501/152e7f0f/run-deleted-699'
    process.env.TMP = '/tmp/oacp-501/152e7f0f/run-deleted-699'
    delete process.env.DARWIN_USER_TEMP_DIR

    const resA = await inspectStartup({
      home: fakeHome,
      directory: workdir,
      handle: 'zp',
      profileDir
    })
    expect(resA).toEqual({ configured: true, directory: fs.realpathSync(workdir) === workdir ? workdir : path.resolve(workdir) })

    // Case B: Completely nonexistent TMPDIR + dead TEMP/TMP
    process.env.TMPDIR = '/nonexistent/path/item-699-missing'
    process.env.TEMP = '/private/tmp/oacp-999/dead'
    process.env.TMP = '/nonexistent/other'

    const resB = await inspectStartup({
      home: fakeHome,
      directory: workdir,
      handle: 'zp',
      profileDir
    })
    expect(resB.configured).toBe(true)
    expect(resB.directory).toBe(path.resolve(workdir))
  })

  it('3. inspectStartup preserves structured diagnostic error details on actual spawn failure', async () => {
    const root = makeTmpDir('item-699-spawn-err-')
    let caught: (Error & { code?: string; spawnCode?: string; probeCwd?: string; cause?: unknown }) | null = null
    try {
      await inspectStartup({
        directory: root,
        execPath: '/nonexistent/item-699-missing-node-binary'
      })
    } catch (err) {
      caught = err as Error & { code?: string; spawnCode?: string; probeCwd?: string; cause?: unknown }
    }

    expect(caught).toBeInstanceOf(Error)
    expect(caught?.message).toContain('WORKSPACE_PROBE_FAILED')
    expect(caught?.message).toContain('code=ENOENT')
    expect(caught?.message).toContain('cwd=')
    expect(caught?.code).toBe('WORKSPACE_PROBE_FAILED')
    expect(caught?.spawnCode).toBe('ENOENT')
    expect(caught?.probeCwd).toBeTruthy()
    expect(caught?.cause).toBeTruthy()
  })

  it('4. sanitizeProcessTempEnv repairs dirty/deleted Orca temp dirs while leaving valid persistent TMPDIR untouched', () => {
    const root = makeTmpDir('item-699-sanitize-')
    const validDarwinTmp = path.join(root, 'var-folders-T')
    fs.mkdirSync(validDarwinTmp, { recursive: true })

    // Healthy persistent TMPDIR with no TEMP/TMP -> zero mutation
    const healthyEnv: NodeJS.ProcessEnv = { TMPDIR: validDarwinTmp }
    const healthyRes = sanitizeProcessTempEnv({ env: healthyEnv, platform: 'darwin' })
    expect(healthyRes.repaired).toBe(false)
    expect(healthyRes.repairedKeys).toEqual([])
    expect(healthyRes.safeTempDir).toBe(validDarwinTmp)
    expect(healthyEnv.TMPDIR).toBe(validDarwinTmp)
    expect(healthyEnv.TEMP).toBeUndefined()
    expect(healthyEnv.TMP).toBeUndefined()

    // Exact Item #699 incident env -> prefers DARWIN_USER_TEMP_DIR, removes dirty TEMP/TMP
    const dirtyWithDarwin: NodeJS.ProcessEnv = {
      TMPDIR: '/tmp/oacp-501/152e7f0f/run-Qjtv3f',
      TEMP: '/tmp/oacp-501/152e7f0f/run-Qjtv3f',
      TMP: '/tmp/oacp-501/152e7f0f/run-Qjtv3f',
      DARWIN_USER_TEMP_DIR: validDarwinTmp
    }
    const repairA = sanitizeProcessTempEnv({ env: dirtyWithDarwin, platform: 'darwin' })
    expect(repairA.repaired).toBe(true)
    expect(repairA.repairedKeys).toEqual(['TMPDIR', 'TEMP', 'TMP'])
    expect(repairA.safeTempDir).toBe(validDarwinTmp)
    expect(dirtyWithDarwin.TMPDIR).toBe(validDarwinTmp)
    expect(dirtyWithDarwin.TEMP).toBeUndefined()
    expect(dirtyWithDarwin.TMP).toBeUndefined()

    // Dirty env without DARWIN_USER_TEMP_DIR -> falls back cleanly to /tmp (never touching hrWorkspace)
    const dirtyNoDarwin: NodeJS.ProcessEnv = {
      TMPDIR: '/nonexistent/item-699-dead-tmp',
      TEMP: '/tmp/oacp-501/dead'
    }
    const repairB = sanitizeProcessTempEnv({ env: dirtyNoDarwin, platform: 'darwin' })
    expect(repairB.repaired).toBe(true)
    expect(repairB.repairedKeys).toEqual(['TMPDIR', 'TEMP'])
    expect(repairB.safeTempDir).toBe('/tmp')
    expect(dirtyNoDarwin.TMPDIR).toBe('/tmp')
    expect(dirtyNoDarwin.TEMP).toBeUndefined()
  })

  it('5. dsh-plugin apply() sanitizes dirty process temp env at earliest entry and logs a warning', async () => {
    const root = makeTmpDir('item-699-apply-')
    const darwinTmp = path.join(root, 'darwin-T')
    const hrWorkspace = path.join(darwinTmp, 'workbench')
    fs.mkdirSync(hrWorkspace, { recursive: true })

    process.env.TMPDIR = '/tmp/oacp-501/dead-apply-test'
    process.env.TEMP = '/tmp/oacp-501/dead-apply-test'
    process.env.TMP = '/tmp/oacp-501/dead-apply-test'
    process.env.DARWIN_USER_TEMP_DIR = darwinTmp

    const warn = vi.fn()
    let host: RecruitingHostPlugin | undefined
    await apply(
      {
        logger: { warn },
        effect: (f: () => (() => void) | void) => {
          const fn = f()
          if (fn) cleanupFns.push(fn)
        },
        on: () => () => {},
        inject: () => {},
        tools: { register: () => () => {}, guard: () => () => {} }
      } as never,
      {
        hrWorkspace,
        platformStateRoot: path.join(root, 'state'),
        commissionOptions: { homeDir: root },
        recruitingSkillsPath: path.join(root, 'dummy-skills'),
        secretStoreOptions: { mode: 'memory' },
        skipMobileBridge: true,
        sleep: async () => {},
        dshToolsModule: createFallbackDshToolsModule(),
        cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' }),
        onHostReady: (h) => {
          host = h
        }
      }
    )

    expect(host).toBeDefined()
    expect(process.env.TMPDIR).toBe(darwinTmp)
    expect(process.env.TEMP).toBeUndefined()
    expect(process.env.TMP).toBeUndefined()
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0]?.[0] ?? '')).toContain('repaired unsafe/missing process temp env')
  })

  it('6. RoundHygieneSupervisor.beforeScheduleActivation logs structured failure context and audit record when startup probe fails', async () => {
    const root = makeTmpDir('item-699-schedule-log-')
    const botsCacheDir = path.join(root, 'cache', 'bots')
    const workbenchDir = path.join(root, 'workbench', '.workbench')
    const sessionId = 'session-boss-active-699'

    writeJson(path.join(botsCacheDir, 'bots.json'), {
      version: 1,
      bots: [{ id: 'bot-boss-1', handle: 'boss', sessionId }]
    })
    writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: { 'bot-boss-1': { current: { sessionId } } }
    })

    const warn = vi.fn()
    const probeErr = Object.assign(new Error('WORKSPACE_PROBE_FAILED (code=ENOENT errno=-2 cwd=/tmp)'), {
      code: 'WORKSPACE_PROBE_FAILED',
      spawnCode: 'ENOENT',
      probeCwd: '/tmp'
    })
    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      workbenchDir,
      logger: { warn },
      inspectStartupFn: async () => {
        throw probeErr
      },
      listProcesses: async () => ''
    })

    await expect(supervisor.beforeScheduleActivation(sessionId)).rejects.toThrow('WORKSPACE_PROBE_FAILED')

    expect(warn).toHaveBeenCalledTimes(1)
    const [msg, meta] = warn.mock.calls[0] ?? []
    expect(String(msg)).toContain('schedule activation blocked by startup probe')
    expect(String(msg)).toContain('bot=@boss')
    expect(String(msg)).toContain('WORKSPACE_PROBE_FAILED')
    expect(meta).toMatchObject({
      event: 'schedule_activation_blocked',
      sessionId,
      botId: 'bot-boss-1',
      botHandle: 'boss',
      errorCode: 'WORKSPACE_PROBE_FAILED',
      spawnCode: 'ENOENT',
      probeCwd: '/tmp'
    })

    const audits = supervisor.getRecentAuditEntries(5)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({
      action: 'schedule_activation_blocked',
      targetId: sessionId,
      botHandle: 'boss',
      platform: 'boss',
      reason: 'startup_probe_failed:WORKSPACE_PROBE_FAILED',
      ok: false
    })

    const auditFile = path.join(workbenchDir, 'rounds', 'hygiene-audit.jsonl')
    expect(fs.existsSync(auditFile)).toBe(true)
    expect(fs.readFileSync(auditFile, 'utf8')).toContain('schedule_activation_blocked')
  })

  it('7. scripts/launch-dsh-clean.sh exposes --verify-only and rejects dirty /tmp/oacp-* in --dry-run', () => {
    const helpOut = execFileSync('bash', [path.join(REPO_ROOT, 'scripts/launch-dsh-clean.sh'), '--help'], {
      encoding: 'utf8'
    })
    expect(helpOut).toContain('--verify-only')
    expect(helpOut).toContain('--no-verify')

    const dryRunOut = execFileSync('bash', [path.join(REPO_ROOT, 'scripts/launch-dsh-clean.sh'), '--dry-run'], {
      env: {
        ...process.env,
        TMPDIR: '/tmp/oacp-501/dead-dir',
        TEMP: '/tmp/oacp-501/dead-dir',
        TMP: '/tmp/oacp-501/dead-dir'
      },
      encoding: 'utf8'
    })
    expect(dryRunOut).toContain('DRY_RUN TMPDIR=')
    expect(dryRunOut).not.toContain('/tmp/oacp-501')
  })
})

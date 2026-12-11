import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WHOAMI_TIMEOUT_MS,
  NodeCliRunner,
  parseLastJsonObject,
  parsePacingProgressLine,
  WHOAMI_MAX_TIMEOUT_MS,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakePlatformCli(
  rootDir: string,
  platform: 'liepin' | 'boss' | 'zhilian' | '51job',
  scriptBody: string
): Promise<string> {
  const cliPath = path.join(rootDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
  await fs.mkdir(path.dirname(cliPath), { recursive: true })
  await fs.writeFile(cliPath, scriptBody, { encoding: 'utf8', mode: 0o755 })
  return cliPath
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('NodeCliRunner pacing-aware timeout, graceful termination & signal propagation', () => {
  it('parses structured stderr pacing progress lines and ignores progress lines in parseLastJsonObject', () => {
    const progressLine = JSON.stringify({
      event: 'progress',
      kind: 'human_break',
      platform: 'liepin',
      action: 'mark-read',
      waitMs: 142310,
      plannedMs: 142310,
      phase: 'before_http',
      at: '2026-12-11T07:35:07.100Z'
    })
    expect(parsePacingProgressLine(progressLine)).toEqual({
      kind: 'human_break',
      waitMs: 142310,
      plannedMs: 142310,
      platform: 'liepin',
      action: 'mark-read',
      phase: 'before_http'
    })
    expect(parsePacingProgressLine('{"event":"progress","kind":"unknown","waitMs":1000}')).toBeNull()
    expect(parsePacingProgressLine('{"event":"progress","kind":"human_break","waitMs":0}')).toBeNull()

    // Progress-only stderr must NOT be mistaken for a CLI result/error envelope
    expect(parseLastJsonObject(progressLine)).toBeNull()

    // When a real JSON error appears before a progress line, parseLastJsonObject skips the progress line
    const realErr = JSON.stringify({
      ok: false,
      error: { code: 'ACCOUNT_BUSY', message: '账号锁被占用' }
    })
    expect(parseLastJsonObject(`${realErr}\n${progressLine}`)).toEqual({
      ok: false,
      error: { code: 'ACCOUNT_BUSY', message: '账号锁被占用' }
    })
  })

  it('dynamically extends deadline when real child emits stderr human_break progress and succeeds past base timeout', async () => {
    const dir = await makeTempDir('dsh-pacing-extend-')
    await createFakePlatformCli(
      dir,
      'liepin',
      `
const progress = {
  event: 'progress',
  kind: 'human_break',
  platform: 'liepin',
  action: 'mark-read',
  waitMs: 650,
  plannedMs: 650,
  phase: 'before_http',
  at: new Date().toISOString()
};
process.stderr.write(JSON.stringify(progress) + '\\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: true, data: { marked: true, extended: true } }) + '\\n');
  process.exit(0);
}, 420);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 200,
      maxTimeoutMs: 3_000,
      gracefulKillMs: 500
    })

    const res = await runner.channelMarkRead('liepin', {
      execute: true,
      input: { candidateRef: 'lp_cand_1' }
    })

    expect(res.ok).toBe(true)
    expect(res.data).toMatchObject({ marked: true, extended: true })
  })

  it('ignores stderr progress lines when stdout is empty and child exits non-zero', async () => {
    const dir = await makeTempDir('dsh-progress-stderr-fallback-')
    await createFakePlatformCli(
      dir,
      'liepin',
      `
process.stderr.write(JSON.stringify({
  event: 'progress',
  kind: 'action_pacing',
  platform: 'liepin',
  action: 'mark-read',
  waitMs: 100,
  plannedMs: 100,
  phase: 'before_http',
  at: new Date().toISOString()
}) + '\\n');
process.exit(1);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 3_000
    })

    const res = await runner.channelMarkRead('liepin', {
      execute: true,
      input: { candidateRef: 'lp_cand_2' }
    })

    expect(res.ok).toBe(false)
    expect(res.data).toBeNull()
    expect(res.errorCode).toBe('LIEPIN_CLI_ERROR')
  })

  it('waits for graceful SIGTERM lock cleanup before rejecting CLI_TIMEOUT and releasing per-slot mutex', async () => {
    const dir = await makeTempDir('dsh-graceful-sigterm-')
    const lockFile = path.join(dir, 'fake-account.lock')
    await createFakePlatformCli(
      dir,
      'liepin',
      `
import fs from 'node:fs';
const lockPath = process.env.TEST_LOCK_FILE;
const isSecond = process.argv.includes('whoami');
if (isSecond) {
  if (fs.existsSync(lockPath)) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'ACCOUNT_BUSY', message: 'lock still present' } }) + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ ok: true, data: { accountName: 'CleanAfterGrace' } }) + '\\n');
  process.exit(0);
}
fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), 'utf8');
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { fs.unlinkSync(lockPath); } catch {}
    process.exit(0);
  }, 140);
});
setInterval(() => {}, 1000);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 150,
      maxTimeoutMs: 250,
      gracefulKillMs: 2_000
    })

    // Fire first (will time out) and immediately queue second on the same liepin:default slot
    const firstPromise = runner.runChannelCommand('liepin', ['mark-read', '--execute'], {
      allowControlledChatWrite: true,
      extraEnv: { TEST_LOCK_FILE: lockFile }
    })
    const secondPromise = runner.runChannelCommand('liepin', ['whoami'], {
      extraEnv: { TEST_LOCK_FILE: lockFile }
    })

    const firstRes = await firstPromise
    expect(firstRes.ok).toBe(false)
    expect(firstRes.errorCode).toBe('CLI_TIMEOUT')
    // By the time CLI_TIMEOUT resolves, the child MUST have already deleted the lock file!
    expect(fsSync.existsSync(lockFile)).toBe(false)

    // The queued second command MUST succeed with zero ACCOUNT_BUSY collision
    const secondRes = await secondPromise
    expect(secondRes.ok).toBe(true)
    expect(secondRes.data).toMatchObject({ accountName: 'CleanAfterGrace' })
  })

  it('escalates to SIGKILL when a child traps and ignores SIGTERM past gracefulKillMs', async () => {
    const dir = await makeTempDir('dsh-sigkill-escalation-')
    const pidFile = path.join(dir, 'stubborn.pid')
    await createFakePlatformCli(
      dir,
      'liepin',
      `
import fs from 'node:fs';
fs.writeFileSync(process.env.TEST_PID_FILE, String(process.pid), 'utf8');
process.on('SIGTERM', () => {
  // Intentionally ignore SIGTERM to test SIGKILL escalation
});
setInterval(() => {}, 1000);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 140,
      maxTimeoutMs: 140,
      gracefulKillMs: 220
    })

    const res = await runner.runChannelCommand('liepin', ['whoami'], {
      extraEnv: { TEST_PID_FILE: pidFile }
    })

    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('CLI_TIMEOUT')

    const pid = Number((await fs.readFile(pidFile, 'utf8')).trim())
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    // Verify child process is genuinely dead
    let alive = true
    try {
      process.kill(pid, 0)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') alive = false
    }
    expect(alive).toBe(false)
  })

  it('propagates outer AbortSignal via runWithAbortSignal and gracefully terminates child before rejecting CLI_ABORTED', async () => {
    const dir = await makeTempDir('dsh-abort-signal-')
    const lockFile = path.join(dir, 'abort-test.lock')
    await createFakePlatformCli(
      dir,
      'liepin',
      `
import fs from 'node:fs';
const lockPath = process.env.TEST_LOCK_FILE;
fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), 'utf8');
process.stderr.write('READY\\n');
process.on('SIGTERM', () => {
  setTimeout(() => {
    try { fs.unlinkSync(lockPath); } catch {}
    process.exit(0);
  }, 100);
});
setInterval(() => {}, 1000);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 10_000,
      gracefulKillMs: 2_000
    })

    const ac = new AbortController()
    const runPromise = runner.runWithAbortSignal(ac.signal, () =>
      runner.runChannelCommand('liepin', ['whoami'], {
        extraEnv: { TEST_LOCK_FILE: lockFile }
      })
    )

    // Wait until lock file appears before aborting
    const deadline = Date.now() + 2_000
    while (!fsSync.existsSync(lockFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(fsSync.existsSync(lockFile)).toBe(true)

    ac.abort(new Error('USER_CANCELLED'))
    const res = await runPromise
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('CLI_ABORTED')
    expect(fsSync.existsSync(lockFile)).toBe(false)
  })

  it('applies per-platform static fallback floors and maxTimeoutMs ceilings while still honoring explicit custom defaultTimeoutMs', async () => {
    const dir = await makeTempDir('dsh-platform-budgets-')
    const observed: Array<{
      cmd: string
      timeoutMs: number
      maxTimeoutMs?: number
      gracefulKillMs?: number
    }> = []
    const recordingExecutor: CommandExecutor = async ({
      args,
      timeoutMs,
      maxTimeoutMs,
      gracefulKillMs
    }) => {
      observed.push({
        cmd: `${path.basename(args[0] ?? '')}:${args[1] ?? ''}`,
        timeoutMs,
        maxTimeoutMs,
        gracefulKillMs
      })
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: recordingExecutor
    })

    await runner.channelMarkRead('liepin', { execute: true, input: { candidateRef: 'c1' } })
    await runner.channelSend('51job', { execute: true, input: { candidateRef: 'c2', message: 'hi' } })
    await runner.channelJobs('boss')
    await runner.channelSend('boss', { execute: true, input: { uid: '123', message: 'hi' } })
    await runner.channelJobs('zhilian')
    await runner.channelMarkRead('zhilian', { execute: false, input: { uid: 'u1' } })

    const find = (cmd: string) => observed.find((o) => o.cmd === cmd)

    expect(find('recruit-liepin.mjs:mark-read')).toMatchObject({
      timeoutMs: 300_000,
      maxTimeoutMs: 480_000,
      gracefulKillMs: 5_000
    })
    expect(find('recruit-51job.mjs:send')).toMatchObject({
      timeoutMs: 360_000,
      maxTimeoutMs: 720_000,
      gracefulKillMs: 5_000
    })
    expect(find('recruit-boss.mjs:jobs')).toMatchObject({
      timeoutMs: 300_000,
      maxTimeoutMs: 600_000,
      gracefulKillMs: 5_000
    })
    expect(find('recruit-boss.mjs:send')).toMatchObject({
      timeoutMs: 180_000,
      maxTimeoutMs: 600_000,
      gracefulKillMs: 5_000
    })
    expect(find('recruit-zhilian.mjs:jobs')).toMatchObject({
      timeoutMs: 120_000,
      maxTimeoutMs: 480_000,
      gracefulKillMs: 5_000
    })
    expect(find('recruit-zhilian.mjs:communication')).toMatchObject({
      timeoutMs: 180_000,
      maxTimeoutMs: 480_000,
      gracefulKillMs: 5_000
    })

    // Custom defaultTimeoutMs must still be honored for fast unit tests
    observed.length = 0
    const customRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 250,
      executor: recordingExecutor
    })
    await customRunner.channelMarkRead('liepin', { execute: true, input: { candidateRef: 'c1' } })
    expect(observed[0]?.timeoutMs).toBe(250)
  })

  it('exempts whoami from 300s/360s static platform floors (45s idle baseline, 240s pacing ceiling) across all 4 platforms', async () => {
    const dir = await makeTempDir('dsh-whoami-budget-exempt-')
    const observed: Array<{
      cmd: string
      timeoutMs: number
      maxTimeoutMs?: number
    }> = []
    const recordingExecutor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
      observed.push({
        cmd: `${path.basename(args[0] ?? '')}:${args[1] ?? ''}`,
        timeoutMs,
        maxTimeoutMs
      })
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { loggedIn: true } }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: recordingExecutor
    })

    await runner.whoami()
    await runner.channelWhoami('liepin')
    await runner.channelWhoami('51job')
    await runner.channelWhoami('boss')
    await runner.channelWhoami('zhilian')
    // Direct runChannelCommand without explicit timeoutMs must ALSO exempt whoami from 300s/360s floor
    await runner.runChannelCommand('liepin', ['whoami'])
    await runner.runChannelCommand('51job', ['whoami'])

    expect(DEFAULT_WHOAMI_TIMEOUT_MS).toBe(45_000)
    expect(WHOAMI_MAX_TIMEOUT_MS).toBe(240_000)
    expect(observed.length).toBe(7)
    for (const entry of observed) {
      expect(entry.timeoutMs, `${entry.cmd} idle timeoutMs`).toBe(45_000)
      expect(entry.maxTimeoutMs, `${entry.cmd} maxTimeoutMs`).toBe(240_000)
    }
  })

  it('times out a silently hung whoami at its idle baseline while dynamically renewing whoami on stderr human_break progress', async () => {
    const dir = await makeTempDir('dsh-whoami-silent-vs-paced-')

    // (a) Silent hung whoami must time out cleanly at idle baseline (NOT hang for 300s)
    await createFakePlatformCli(
      dir,
      'liepin',
      `
setInterval(() => {}, 1000);
`
    )
    const hungRunner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 180,
      maxTimeoutMs: 2_000,
      gracefulKillMs: 200
    })

    const hungStarted = Date.now()
    const hungRes = await hungRunner.whoami()
    const hungElapsed = Date.now() - hungStarted
    expect(hungRes.ok).toBe(false)
    expect(hungRes.errorCode).toBe('CLI_TIMEOUT')
    expect(hungRes.errorMeta).toMatchObject({
      transportCategory: 'timeout',
      causeCode: 'CLI_TIMEOUT',
      timeoutMs: 180,
      stage: 'subprocess'
    })
    expect(hungElapsed).toBeLessThan(1_500)

    // (b) whoami emitting stderr human_break progress must dynamically renew past idle baseline and succeed
    await createFakePlatformCli(
      dir,
      'liepin',
      `
process.stderr.write(JSON.stringify({
  event: 'progress',
  kind: 'human_break',
  platform: 'liepin',
  action: 'whoami',
  waitMs: 600,
  plannedMs: 600,
  phase: 'before_http',
  at: new Date().toISOString()
}) + '\\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: true, data: { accountName: 'PacedWhoamiOk', loggedIn: true } }) + '\\n');
  process.exit(0);
}, 380);
`
    )

    const pacedRes = await hungRunner.whoami()
    expect(pacedRes.ok).toBe(true)
    expect(pacedRes.data).toMatchObject({ accountName: 'PacedWhoamiOk', loggedIn: true })
  })
})

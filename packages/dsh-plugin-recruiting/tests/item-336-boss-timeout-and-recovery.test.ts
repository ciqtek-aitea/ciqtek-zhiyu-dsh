import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveOneClickSafeRecoveryFollowup } from '../src/client/components/ChannelBrowserTab.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { mapErrorToResponse } from '../src/host/http-api.js'
import { classifyToolOrCliFault } from '../src/host/services/incident-reporter.js'
import {
  MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE,
  MULTI_DEVICE_COLLISION_SUSPECTED_CODE,
  ZHILIAN_ERROR_CIRCUIT_OPEN_CODE,
  inspectSlotLocksAndIntents,
  inspectZhilianHealthSignals,
  isSidecarCacheFilename
} from '../src/host/services/lock-inspector.js'
import { validateOffPlatformSolicitation } from '../src/shared/greeting-policy.js'
import {
  DEFAULT_PACED_WRITE_TIMEOUT_MS,
  DEFAULT_WHOAMI_TIMEOUT_MS,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import type { ChannelReconcileStaleLockResult, PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function createFakeSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
    const cliPath = path.join(skillsDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '#!/usr/bin/env node\nconsole.log("{}")\n', {
      encoding: 'utf8',
      mode: 0o755
    })
  }
  return skillsDir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #336: Paced write timeouts, Tier-1 offline missing-receipt auto-heal & <24h manual recovery', () => {
  const CHUANGAN_NOW = Date.parse('2026-12-16T02:06:00.000Z') // 10:06 CST
  const CHUANGAN_STARTED_AT = new Date(CHUANGAN_NOW - 18 * 60_000).toISOString() // ageHours = 0.3
  const CHUANGAN_REQ_ID = 'boss-greet-545383059-20261216'

  it('1. Grants >= 240s safe headroom to paced writes (greet/send/request-attachment/accept-attachment) across all 4 platforms while keeping read/doctor/whoami fast', async () => {
    const dir = await makeTempDir('dsh-336-timeouts-')
    const skillsDir = await createFakeSkillsDir(dir)
    const observed: Array<{
      platform: PlatformId
      subcommand: string
      timeoutMs: number
      maxTimeoutMs?: number
    }> = []

    const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
      const bin = path.basename(args[0] ?? '')
      const platform = bin.replace(/^recruit-/, '').replace(/\.mjs$/, '') as PlatformId
      observed.push({
        platform,
        subcommand: args[1] ?? '',
        timeoutMs,
        maxTimeoutMs
      })
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: path.join(dir, 'ws'),
      executor
    })

    // Typed write helpers across all 4 platforms
    await runner.channelGreet('boss', {
      execute: true,
      input: { candidate: { uid: '545383059' }, template: '您好，请问方便聊聊吗？' }
    })
    await runner.channelSend('boss', {
      execute: true,
      input: { uid: '545383059', message: '您好，请问方便发份简历吗？' }
    })
    await runner.channelRequestAttachment('boss', {
      execute: true,
      input: { uid: '545383059' }
    })
    await runner.channelAcceptAttachment('boss', {
      execute: true,
      input: { uid: '545383059' }
    })
    await runner.channelGreet('zhilian', {
      execute: true,
      input: { plan: '/tmp/zhilian-plan.json', greetingText: '您好，方便沟通吗？' }
    })
    await runner.channelSend('zhilian', {
      execute: true,
      input: { plan: '/tmp/zhilian-send.json', message: '您好，方便发简历吗？' }
    })
    await runner.channelRequestAttachment('zhilian', {
      execute: true,
      input: { plan: '/tmp/zhilian-att.json' }
    })
    await runner.channelGreet('liepin', {
      execute: true,
      input: { candidateRef: 'lp_1', greetingText: '您好，方便沟通吗？' }
    })
    await runner.channelSend('51job', {
      execute: true,
      input: { candidateRef: 'j51_1', message: '您好，方便发简历吗？' }
    })

    // Direct runChannelCommand for BOSS/Zhilian paced writes MUST also receive >= 240_000ms (never 120_000ms!)
    await runner.runChannelCommand('boss', ['greet', '--execute'], {
      allowControlledChatWrite: true
    })
    await runner.runChannelCommand('zhilian', ['greet', '--execute'], {
      allowControlledChatWrite: true
    })

    expect(DEFAULT_PACED_WRITE_TIMEOUT_MS).toBeGreaterThanOrEqual(240_000)
    const pacedWrites = observed.filter((o) =>
      ['greet', 'send', 'request-attachment', 'accept-attachment'].includes(o.subcommand)
    )
    expect(pacedWrites.length).toBeGreaterThanOrEqual(11)
    for (const w of pacedWrites) {
      expect(w.timeoutMs, `${w.platform}:${w.subcommand} timeoutMs`).toBeGreaterThanOrEqual(240_000)
    }

    // Fast read/doctor/whoami timeouts remain sensible
    observed.length = 0
    await runner.channelWhoami('boss')
    await runner.channelWhoami('zhilian')
    await runner.channelDoctor('boss')
    await runner.channelDoctor('zhilian')
    await runner.channelJobs('zhilian')
    expect(observed.find((o) => o.platform === 'boss' && o.subcommand === 'whoami')?.timeoutMs).toBe(
      DEFAULT_WHOAMI_TIMEOUT_MS
    )
    expect(observed.find((o) => o.platform === 'zhilian' && o.subcommand === 'whoami')?.timeoutMs).toBe(
      DEFAULT_WHOAMI_TIMEOUT_MS
    )
    expect(observed.find((o) => o.platform === 'boss' && o.subcommand === 'doctor')?.timeoutMs).toBe(
      120_000
    )
    expect(observed.find((o) => o.platform === 'zhilian' && o.subcommand === 'doctor')?.timeoutMs).toBe(
      120_000
    )
    expect(observed.find((o) => o.platform === 'zhilian' && o.subcommand === 'jobs')?.timeoutMs).toBe(
      120_000
    )
  })

  it('2. Tier-1 safe auto-reconcile auto-heals the exact Chuangan Neo missing-receipt dead lock offline (0 network history calls, 0 resend) on both CLI_TIMEOUT and WRITE_LOCK_PRESENT', async () => {
    const dir = await makeTempDir('dsh-336-tier1-boss-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const hex64 = 'a'.repeat(64)
    const bossLockDir = path.join(stateRoot, 'boss-operations', hex64)
    const lockPath = path.join(bossLockDir, 'account.lock')

    const seedChuanganLock = async () => {
      await fs.rm(path.join(bossLockDir, `${CHUANGAN_REQ_ID}.receipt.json`), { force: true })
      await fs.rm(path.join(bossLockDir, `${CHUANGAN_REQ_ID}.submission.json`), { force: true })
      await writeJson(lockPath, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })
      // Real BOSS .intent.json has NO `status` field and NO .submission.json / .receipt.json -> state='missing-receipt'
      await writeJson(path.join(bossLockDir, `${CHUANGAN_REQ_ID}.intent.json`), {
        requestId: CHUANGAN_REQ_ID,
        operation: 'greet',
        startedAt: CHUANGAN_STARTED_AT
      })
    }

    // Verify lock-inspector classifies exact Chuangan Neo state as provenPreSubmission + missing-receipt
    await seedChuanganLock()
    const inspected = await inspectSlotLocksAndIntents(path.join(stateRoot, 'boss-operations'), {
      platform: 'boss',
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false
    })
    expect(inspected.staleLocks).toHaveLength(1)
    expect(inspected.staleLocks[0]).toMatchObject({
      requestId: CHUANGAN_REQ_ID,
      pidAlive: false,
      hasSubmission: false,
      intentPresent: true,
      receiptPresent: false,
      receiptState: 'missing-receipt',
      unreadable: false,
      provenPreSubmission: true
    })

    // Case A: CLI_TIMEOUT kills greet after writing account.lock + .intent.json (no submission/receipt)
    let greetCalls = 0
    let historyCalls = 0
    const settleCalls: Array<{ args: string[]; evidence: Record<string, unknown> | null }> = []

    const timeoutExec: CommandExecutor = async ({ args }) => {
      const sub = args[1]
      if (sub === 'greet') {
        greetCalls += 1
        await seedChuanganLock()
        throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
      }
      if (sub === 'history') {
        historyCalls += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
      if (sub === 'reconcile') {
        const evIdx = args.indexOf('--evidence')
        const ev =
          evIdx >= 0 && args[evIdx + 1]
            ? (JSON.parse(await fs.readFile(args[evIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        settleCalls.push({ args: [...args], evidence: ev })
        await writeJson(path.join(bossLockDir, `${CHUANGAN_REQ_ID}.receipt.json`), {
          requestId: CHUANGAN_REQ_ID,
          outcome: 'failure',
          platformAccepted: false,
          definitiveNoEffect: true,
          reconciled: true
        })
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { settled: true, lockArchived: true } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: stateRoot,
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false,
      executor: timeoutExec
    })

    const timeoutRes = await runner.channelGreet('boss', {
      execute: true,
      requestId: CHUANGAN_REQ_ID,
      input: {
        source: 'recommend',
        candidate: {
          uid: '545383059',
          securityId: 'sec_545383059',
          encryptJobId: 'enc_job_1',
          expectId: 'exp_1'
        },
        jobName: '研发工程师',
        template: '您好，看到您的简历很匹配，方便聊聊吗？'
      }
    })

    expect(greetCalls).toBe(1) // NEVER retried / resent!
    expect(historyCalls).toBe(0) // ZERO network history calls!
    expect(settleCalls).toHaveLength(1)
    expect(settleCalls[0]!.args).toEqual(
      expect.arrayContaining([
        'reconcile',
        '--request-id',
        CHUANGAN_REQ_ID,
        '--settle',
        'confirmed-not-sent',
        '--execute'
      ])
    )
    expect(settleCalls[0]!.evidence).toMatchObject({
      disposition: 'confirmed-not-sent',
      requestId: CHUANGAN_REQ_ID,
      pidAlive: false,
      hasSubmission: false,
      receiptState: 'missing-receipt',
      offlinePreSubmissionHeal: true,
      noRetryConfirmed: true
    })
    expect(timeoutRes.errorCode).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
    expect(timeoutRes.data).toMatchObject({
      autoReconciledNotSent: true,
      autoReconciledRequestId: CHUANGAN_REQ_ID,
      offlinePreSubmissionHeal: true,
      retryExecuted: false,
      channelUnlockedForSubsequentCandidates: true
    })
    await expect(fs.access(lockPath)).rejects.toThrow()

    // Case B: Pre-existing missing-receipt dead lock encountered on next write (WRITE_LOCK_PRESENT) -> heals offline with 0 history calls
    await seedChuanganLock()
    settleCalls.length = 0
    historyCalls = 0
    const lockCollisionRunner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: stateRoot,
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'greet') {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'WRITE_LOCK_PRESENT', message: '存在残留写锁' }
            }),
            stderr: ''
          }
        }
        if (sub === 'history') {
          historyCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
        if (sub === 'reconcile') {
          settleCalls.push({ args: [...args], evidence: null })
          await writeJson(path.join(bossLockDir, `${CHUANGAN_REQ_ID}.receipt.json`), {
            requestId: CHUANGAN_REQ_ID,
            outcome: 'failure',
            platformAccepted: false,
            definitiveNoEffect: true,
            reconciled: true
          })
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { settled: true } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const lockRes = await lockCollisionRunner.channelGreet('boss', {
      execute: true,
      requestId: 'boss-greet-999999999-20261216',
      input: {
        source: 'recommend',
        candidate: { uid: '999999999', securityId: 'sec_999', encryptJobId: 'enc_job_1', expectId: 'exp_2' },
        jobName: '研发工程师',
        template: '您好，看到您的简历很匹配，方便聊聊吗？'
      }
    })
    expect(historyCalls).toBe(0)
    expect(settleCalls).toHaveLength(1)
    expect(lockRes.errorCode).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
    expect(lockRes.data?.retryExecuted).toBe(false)
    await expect(fs.access(lockPath)).rejects.toThrow()
  })

  it('3. Tier-1 safe auto-reconcile heals proven pre-submission dead locks offline on Zhilian, Liepin & 51job (zero resend) and strictly refuses fail-closed cases (pidAlive=true, hasSubmission=true, unreadable=true)', async () => {
    const dir = await makeTempDir('dsh-336-tier1-4plat-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')

    // (a) Zhilian proven pre-submission dead lock (`prepared`, pidAlive=false, hasSubmission=false)
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    const zlLockPath = path.join(zlDir, 'account.lock')
    const zlReqPath = path.join(zlDir, 'requests', 'zl-greet-336.json')
    await writeJson(zlLockPath, {
      pid: 21001,
      operation: 'greet',
      requestId: 'zl-greet-336',
      startedAt: CHUANGAN_STARTED_AT
    })
    await writeJson(zlReqPath, {
      requestId: 'zl-greet-336',
      action: 'greet',
      status: 'prepared',
      startedAt: CHUANGAN_STARTED_AT
    })
    const zlReconcileCalls: string[][] = []
    const zlRunner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: stateRoot,
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false,
      executor: async ({ args }) => {
        if (args[1] === 'reconcile') {
          zlReconcileCalls.push([...args])
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { settled: true } }), stderr: '' }
        }
        throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
      }
    })
    const zlRes = await zlRunner.channelGreet('zhilian', {
      execute: true,
      requestId: 'zl-greet-336',
      input: { plan: '/tmp/zl-plan.json', greetingText: '您好，方便沟通吗？' }
    })
    expect(zlRes.errorCode).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
    expect(zlRes.data?.offlinePreSubmissionHeal).toBe(true)
    expect(zlRes.data?.retryExecuted).toBe(false)
    expect(zlReconcileCalls).toHaveLength(1)
    expect(zlReconcileCalls[0]).toEqual(
      expect.arrayContaining([
        'reconcile',
        '--request-id',
        'zl-greet-336',
        '--settle',
        'confirmed-not-sent',
        '--reason',
        '--execute'
      ])
    )
    await expect(fs.access(zlLockPath)).rejects.toThrow()
    const zlInspectedAfter = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false
    })
    expect(zlInspectedAfter.staleLocks).toHaveLength(0)
    expect(zlInspectedAfter.unresolvedIntents).toHaveLength(0)

    // (b) Liepin & 51job proven pre-submission dead locks (`account-sessions/<hash>.lock` + `status: 'prepared'`)
    for (const plat of ['liepin', '51job'] as const) {
      const platDir = path.join(stateRoot, `${plat}-operations`)
      const hash = 'c'.repeat(64)
      const lockFile = path.join(platDir, 'account-sessions', `${hash}.lock`)
      const stateFile = path.join(platDir, 'account-sessions', `${hash}.state.json`)
      const reqId = `${plat}-greet-336`
      await writeJson(lockFile, { pid: 22001, operation: 'greet', requestId: reqId, startedAt: CHUANGAN_STARTED_AT })
      await writeJson(stateFile, {
        intents: {
          [reqId]: { requestId: reqId, kind: 'greet', status: 'prepared', startedAt: CHUANGAN_STARTED_AT }
        }
      })
      const pRunner = new NodeCliRunner({
        recruitingSkillsPath: skillsDir,
        hrWorkspace: path.join(dir, 'ws'),
        platformStateRoot: stateRoot,
        now: () => CHUANGAN_NOW,
        isPidAlive: () => false,
        executor: async () => {
          throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
        }
      })
      const pRes = await pRunner.channelGreet(plat, {
        execute: true,
        requestId: reqId,
        input: { candidateRef: `${plat}_cand_1`, greetingText: '您好，方便沟通吗？' }
      })
      expect(pRes.errorCode, `${plat} must auto-heal offline`).toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
      expect(pRes.data?.retryExecuted).toBe(false)
      await expect(fs.access(lockFile)).rejects.toThrow()
      const after = await inspectSlotLocksAndIntents(platDir, {
        platform: plat,
        now: () => CHUANGAN_NOW,
        isPidAlive: () => false
      })
      expect(after.staleLocks).toHaveLength(0)
      expect(after.unresolvedIntents).toHaveLength(0)
    }

    // (c) FAIL-CLOSED RED LINES: pidAlive=true, hasSubmission=true, unreadable receipt/intent/lock MUST NOT auto-heal!
    const failClosedCases = [
      { name: 'pidAlive=true', pidAlive: true, hasSubmission: false, corruptReceipt: false, corruptIntent: false },
      { name: 'hasSubmission=true', pidAlive: false, hasSubmission: true, corruptReceipt: false, corruptIntent: false },
      { name: 'unreadable receipt', pidAlive: false, hasSubmission: false, corruptReceipt: true, corruptIntent: false },
      { name: 'unreadable intent', pidAlive: false, hasSubmission: false, corruptReceipt: false, corruptIntent: true }
    ] as const

    for (const fc of failClosedCases) {
      const subDir = await makeTempDir('dsh-336-failclosed-')
      const subState = path.join(subDir, 'state')
      const hexDir = path.join(subState, 'boss-operations', 'd'.repeat(64))
      const lockFile = path.join(hexDir, 'account.lock')
      await writeJson(lockFile, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })
      if (fc.corruptIntent) {
        await fs.writeFile(path.join(hexDir, `${CHUANGAN_REQ_ID}.intent.json`), '{CORRUPT_JSON', 'utf8')
      } else {
        await writeJson(path.join(hexDir, `${CHUANGAN_REQ_ID}.intent.json`), {
          requestId: CHUANGAN_REQ_ID,
          operation: 'greet',
          startedAt: CHUANGAN_STARTED_AT
        })
      }
      if (fc.hasSubmission) {
        await writeJson(path.join(hexDir, `${CHUANGAN_REQ_ID}.submission.json`), {
          requestId: CHUANGAN_REQ_ID,
          submittedAt: CHUANGAN_STARTED_AT
        })
      }
      if (fc.corruptReceipt) {
        await fs.writeFile(path.join(hexDir, `${CHUANGAN_REQ_ID}.receipt.json`), '{CORRUPT_RECEIPT', 'utf8')
      }

      let reconcileCalled = 0
      const fcRunner = new NodeCliRunner({
        recruitingSkillsPath: skillsDir,
        hrWorkspace: path.join(subDir, 'ws'),
        platformStateRoot: subState,
        now: () => CHUANGAN_NOW,
        isPidAlive: () => fc.pidAlive,
        executor: async ({ args }) => {
          if (args[1] === 'reconcile') {
            reconcileCalled += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
          throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
        }
      })

      const res = await fcRunner.channelGreet('boss', {
        execute: true,
        requestId: CHUANGAN_REQ_ID,
        input: {
          source: 'recommend',
          candidate: { uid: '545383059', securityId: 'sec_fc', encryptJobId: 'job_1', expectId: 'exp_1' },
          jobName: '研发工程师',
          template: '您好，方便聊聊吗？'
        }
      })

      expect(reconcileCalled, `${fc.name} MUST NOT call reconcile --settle`).toBe(0)
      expect(res.errorCode, `${fc.name} MUST NOT auto-heal`).not.toBe('TIER1_AUTO_RECONCILED_NOT_SENT')
      await expect(fs.access(lockFile)).resolves.toBeUndefined()
    }
  })

  it('4. Manual "确认恢复（不重发）" HTTP API & UI router succeed on <24h missing-receipt dead lock across all 4 platforms (never hitting 24h abandoned-no-retry dead-end) and stay fail-closed on hasSubmission=true / pidAlive=true / unreadable=true', async () => {
    const dir = await makeTempDir('dsh-336-manual-recovery-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const bossHexDir = path.join(stateRoot, 'boss-operations', 'e'.repeat(64))
    const bossLockPath = path.join(bossHexDir, 'account.lock')

    const cliCalls: Array<{ platform: string; args: string[] }> = []
    let fakePidAlive = false

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => fakePidAlive,
      cliExecutor: async ({ args }) => {
        const bin = path.basename(args[0] ?? '')
        const platform = bin.replace(/^recruit-/, '').replace(/\.mjs$/, '')
        const subArgs = args.slice(1)
        cliCalls.push({ platform, args: subArgs })
        if (subArgs.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountId: 'chuangan-neo', accountName: 'Chuangan HR' }
            }),
            stderr: ''
          }
        }
        if (platform === 'boss' && subArgs.includes('reconcile')) {
          const reqId = subArgs[subArgs.indexOf('--request-id') + 1]
          const settleIdx = subArgs.indexOf('--settle')
          const settleMode = settleIdx >= 0 ? subArgs[settleIdx + 1] : null
          if (settleMode && subArgs.includes('--execute') && reqId) {
            await writeJson(path.join(bossHexDir, `${reqId}.receipt.json`), {
              requestId: reqId,
              outcome: 'failure',
              platformAccepted: false,
              definitiveNoEffect: true,
              reconciled: true
            })
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { settled: true, disposition: settleMode, lockArchived: true, unresolvedCount: 0 }
              }),
              stderr: ''
            }
          }
          // Simulate local-journal missing-receipt preview (no live confirmed boolean)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                mode: 'local-journal',
                requestId: reqId,
                classification: { unresolved: true, state: 'missing-receipt' }
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { reconciled: true } }), stderr: '' }
      }
    })
    Object.defineProperty(plugin.coordinator, 'now', { value: () => CHUANGAN_NOW })

    try {
      // Seed exact Chuangan Neo state: ageHours = 0.3, missing-receipt, hasSubmission=false, pidAlive=false
      await writeJson(bossLockPath, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })
      await writeJson(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.intent.json`), {
        requestId: CHUANGAN_REQ_ID,
        operation: 'greet',
        startedAt: CHUANGAN_STARTED_AT
      })

      await plugin.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/boss/index',
        userAgent: 'Chrome/134',
        cookies: [{ name: 'wt2', value: 'synth-wt2', domain: '.zhipin.com', path: '/' }]
      })
      // Item #372 Layer 1: proven pre-submission dead-PID lock silently self-heals during sync (0 false banner!)
      expect(plugin.coordinator.getStatus('boss').workspaceWarning).toBeNull()

      // Re-seed post-sync missing-receipt dead lock to verify manual Step 1 "确认恢复（不重发）" HTTP API directly
      await fs.rm(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.receipt.json`), { force: true })
      await writeJson(bossLockPath, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })

      // (a) Step 1 click of "确认恢复（不重发）" (POST /reconcile-stale-lock with {}) settles immediately via confirmed-not-sent!
      cliCalls.length = 0
      const step1Res = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(step1Res.status).toBe(200)
      const step1Data = (step1Res.body as { data: ChannelReconcileStaleLockResult }).data
      expect(step1Data.action).toBe('settled_offline')
      expect(step1Data.cleared).toBe(true)
      expect(step1Data.remainingUnresolvedCount).toBe(0)
      expect(step1Data.status.workspaceWarning).toBeNull()
      const reconcileCalls = cliCalls.filter((c) => c.args.includes('reconcile'))
      expect(reconcileCalls).toHaveLength(1)
      expect(reconcileCalls[0]!.args).toEqual(
        expect.arrayContaining(['reconcile', '--request-id', CHUANGAN_REQ_ID, '--settle', 'confirmed-not-sent', '--execute'])
      )
      expect(reconcileCalls[0]!.args).not.toContain('abandoned-no-retry')
      await expect(fs.access(bossLockPath)).rejects.toThrow()

      // (b) Explicit confirmDisposition='confirmed-not-sent' on <24h missing-receipt ALSO succeeds cleanly!
      await fs.rm(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.receipt.json`), { force: true })
      await writeJson(bossLockPath, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })
      cliCalls.length = 0
      const explicitRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {
          requestId: CHUANGAN_REQ_ID,
          confirmDisposition: 'confirmed-not-sent',
          reason: 'HR 确认未提交预提交死锁，离线恢复不重发'
        }
      })
      expect(explicitRes.status).toBe(200)
      const explicitData = (explicitRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(explicitData.cleared).toBe(true)
      expect(explicitData.action).toBe('settled_offline')
      expect(explicitData.remainingUnresolvedCount).toBe(0)

      // (c) UI router resolveOneClickSafeRecoveryFollowup NEVER routes proven-unsubmitted dead lock to abandoned-no-retry!
      const followup = resolveOneClickSafeRecoveryFollowup({
        ...explicitData,
        cleared: false,
        canConfirmSettle: false,
        recommendedDisposition: null,
        canAbandonHistorical: true,
        lock: {
          requestId: CHUANGAN_REQ_ID,
          operation: 'greet',
          pid: 16465,
          pidAlive: false,
          hasSubmission: false,
          receiptOutcome: null,
          intentStatus: null,
          receiptState: 'missing-receipt',
          unreadable: false,
          provenPreSubmission: true
        }
      })
      expect(followup).not.toBeNull()
      expect(followup?.confirmDisposition).toBe('confirmed-not-sent')
      expect(followup?.requestId).toBe(CHUANGAN_REQ_ID)

      // (d) Horizontal 4-platform check: Zhilian, Liepin, 51job <24h proven-unsubmitted dead locks ALSO settle cleanly!
      const zlDir = path.join(stateRoot, 'zhilian-operations')
      await writeJson(path.join(zlDir, 'account.lock'), {
        pid: 30001,
        operation: 'greet',
        requestId: 'zl-recent-prep-1',
        startedAt: CHUANGAN_STARTED_AT
      })
      await writeJson(path.join(zlDir, 'requests', 'zl-recent-prep-1.json'), {
        requestId: 'zl-recent-prep-1',
        action: 'greet',
        status: 'prepared',
        startedAt: CHUANGAN_STARTED_AT
      })
      const zlApiRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/reconcile-stale-lock',
        body: {}
      })
      expect(zlApiRes.status).toBe(200)
      expect((zlApiRes.body as { data: ChannelReconcileStaleLockResult }).data).toMatchObject({
        action: 'settled_offline',
        cleared: true,
        remainingUnresolvedCount: 0
      })

      for (const plat of ['liepin', '51job'] as const) {
        const pDir = path.join(stateRoot, `${plat}-operations`, 'account-sessions')
        const h = 'f'.repeat(64)
        const id = `${plat}-recent-prep-1`
        await writeJson(path.join(pDir, `${h}.lock`), {
          pid: 30002,
          operation: 'greet',
          requestId: id,
          startedAt: CHUANGAN_STARTED_AT
        })
        await writeJson(path.join(pDir, `${h}.state.json`), {
          intents: {
            [id]: { requestId: id, kind: 'greet', status: 'prepared', startedAt: CHUANGAN_STARTED_AT }
          }
        })
        const pApiRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: `/api/recruiting/channels/${plat}/reconcile-stale-lock`,
          body: {}
        })
        expect(pApiRes.status, `${plat} <24h prepared recovery status`).toBe(200)
        expect((pApiRes.body as { data: ChannelReconcileStaleLockResult }).data).toMatchObject({
          action: 'settled_offline',
          cleared: true,
          remainingUnresolvedCount: 0
        })
      }

      // (e) FAIL-CLOSED NEGATIVE 1: <24h with hasSubmission=true -> strictly rejected on BOTH confirmed-not-sent AND abandoned-no-retry!
      await fs.rm(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.receipt.json`), { force: true })
      await writeJson(bossLockPath, {
        pid: 16465,
        operation: 'greet',
        requestId: CHUANGAN_REQ_ID,
        startedAt: CHUANGAN_STARTED_AT
      })
      await writeJson(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.submission.json`), {
        requestId: CHUANGAN_REQ_ID,
        submittedAt: CHUANGAN_STARTED_AT
      })

      const subBlind = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(subBlind.status).toBe(200)
      const subBlindData = (subBlind.body as { data: ChannelReconcileStaleLockResult }).data
      expect(subBlindData.cleared).toBe(false)
      expect(subBlindData.refusedAutoClear).toBe(true)
      expect(subBlindData.canAbandonHistorical).toBe(false)
      expect(resolveOneClickSafeRecoveryFollowup(subBlindData)).toBeNull()

      const subNotSent = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'try settle submitted <24h' }
      })
      expect(subNotSent.status).toBe(409)
      expect((subNotSent.body as { error: { code: string } }).error.code).toBe(
        'STALE_LOCK_HAS_SUBMISSION'
      )

      const subAbandon = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {
          confirmDisposition: 'abandoned-no-retry',
          settleAllHistorical: true,
          reason: 'try abandon recent submitted <24h'
        }
      })
      expect(subAbandon.status).toBe(409)
      expect((subAbandon.body as { error: { code: string } }).error.code).toBe(
        'STALE_LOCK_ABANDON_RECENT_REFUSED'
      )

      // (f) FAIL-CLOSED NEGATIVE 2: <24h with pidAlive=true -> strictly rejected with HTTP 409 ACCOUNT_LOCK_ACTIVE_PID!
      await fs.rm(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.submission.json`), { force: true })
      fakePidAlive = true
      const livePidRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'try settle live pid' }
      })
      expect(livePidRes.status).toBe(409)
      expect((livePidRes.body as { error: { code: string } }).error.code).toBe(
        'ACCOUNT_LOCK_ACTIVE_PID'
      )
      fakePidAlive = false

      // (g) FAIL-CLOSED NEGATIVE 3: <24h with unreadable corrupt .receipt.json -> NEVER offline-settled!
      await fs.writeFile(path.join(bossHexDir, `${CHUANGAN_REQ_ID}.receipt.json`), '{CORRUPT_JSON', 'utf8')
      const unreadableRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(unreadableRes.status).toBe(200)
      const unreadableData = (unreadableRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(unreadableData.cleared).toBe(false)
      expect(unreadableData.refusedAutoClear).toBe(true)
      expect(unreadableData.lock?.unreadable).toBe(true)
      expect(resolveOneClickSafeRecoveryFollowup(unreadableData)).toBeNull()
    } finally {
      plugin.dispose()
    }
  })

  it('5. Phase 2C Cross-Repo Contract Parity (#332 + #336): Track 1 sidecar files never cause false locks, Track 1 safety-state/account-diagnostics signals surface cleanly, and refusal/compliance codes align 100%', async () => {
    const dir = await makeTempDir('dsh-336-phase2c-parity-')
    const zlDir = path.join(dir, 'zhilian-operations')
    await fs.mkdir(path.join(zlDir, 'requests'), { recursive: true })

    // 1. All Track 1 #332 0600 sidecar/state files MUST be ignored by lock-inspector (zero false locks / unresolved intents)
    const sidecarNames = [
      'safety-state.json',
      'account-diagnostics.json',
      'account-state-bindings.json',
      `${'a'.repeat(64)}.quota-cache.json`,
      `${'b'.repeat(64)}.assets-cache.json`,
      `${'c'.repeat(64)}.identity-ttl.json`
    ]
    for (const name of sidecarNames) {
      expect(isSidecarCacheFilename(name), `${name} must be recognized as non-locking sidecar`).toBe(true)
    }

    // Write Track 1 exact `safety-state.json`, `account-diagnostics.json`, `.quota-cache.json`, `.assets-cache.json`,
    // plus a settled `failed_no_effect` request + `.lock.failed.json` archive from `recruit-zhilian reconcile --settle confirmed-not-sent --execute`
    const cooldownUntilMs = CHUANGAN_NOW + 12 * 60_000
    await writeJson(path.join(zlDir, 'safety-state.json'), {
      version: 1,
      safetyBudget: {
        dailyKey: '2026-12-16',
        dailyCounts: { resume: 2, greet: 1, send: 0, requestAttachment: 0 },
        endpointErrorStreaks: { resumeDetail400: 3 },
        endpointErrorCooldownUntil: cooldownUntilMs,
        lastEndpointErrorKey: 'resumeDetail400'
      }
    })
    await writeJson(path.join(zlDir, 'account-diagnostics.json'), {
      version: 1,
      kicks401: [
        { eventId: 'zh401_336_1', at: CHUANGAN_NOW - 3_600_000, accountId: 'acc1', endpoint: 'resume/detail' },
        { eventId: 'zh401_336_2', at: CHUANGAN_NOW - 1_800_000, accountId: 'acc1', endpoint: 'resume/detail' },
        { eventId: 'zh401_336_3', at: CHUANGAN_NOW - 600_000, accountId: 'acc1', endpoint: 'resume/detail' }
      ],
      accountHistory: {
        acc1: { firstSeenAt: CHUANGAN_STARTED_AT, lastSeenAt: CHUANGAN_STARTED_AT, deviceHashes: ['d1'] },
        acc2: { firstSeenAt: CHUANGAN_STARTED_AT, lastSeenAt: CHUANGAN_STARTED_AT, deviceHashes: ['d2'] }
      }
    })
    await writeJson(path.join(zlDir, `${'a'.repeat(64)}.quota-cache.json`), { cachedAt: CHUANGAN_NOW })
    await writeJson(path.join(zlDir, `${'b'.repeat(64)}.assets-cache.json`), { cachedAt: CHUANGAN_NOW })
    await writeJson(path.join(zlDir, 'requests', 'zl-settled-336.json'), {
      requestId: 'zl-settled-336',
      action: 'greet',
      status: 'failed_no_effect',
      notSent: true,
      definitiveNoEffect: true,
      reconciled: true,
      reconciledOutcome: 'confirmed_not_sent'
    })
    await writeJson(path.join(zlDir, 'requests', 'zl-settled-336.lock.failed.json'), { pid: 12345 })

    const inspected = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      now: () => CHUANGAN_NOW,
      isPidAlive: () => false
    })
    expect(inspected.locks).toHaveLength(0)
    expect(inspected.staleLocks).toHaveLength(0)
    expect(inspected.unresolvedIntents).toHaveLength(0)

    // 2. inspectZhilianHealthSignals reads Track 1's exact `safety-state.json` & `account-diagnostics.json`
    const health = await inspectZhilianHealthSignals(zlDir, { now: () => CHUANGAN_NOW })
    expect(health.collision401Count24h).toBe(3)
    expect(health.multiDeviceCollision?.code).toBe(MULTI_DEVICE_COLLISION_SUSPECTED_CODE)
    expect(health.multiAccountCollision?.code).toBe(MULTI_ACCOUNT_STATE_DIR_COLLISION_CODE)
    expect(health.multiAccountCollision?.knownAccountIds).toEqual(['acc1', 'acc2'])
    expect(health.errorCircuitOpen?.code).toBe(ZHILIAN_ERROR_CIRCUIT_OPEN_CODE)
    expect(health.errorCircuitOpen?.consecutiveErrors).toBe(3)
    expect(health.errorCircuitOpen?.reason).toBe('resumeDetail400')
    expect(health.errorCircuitOpen?.cooldownUntil).toBe(new Date(cooldownUntilMs).toISOString())

    // 3. Refusal codes map to HTTP 409; protective cooldowns stay silent in incident-reporter; collision codes alert P1
    for (const conflictCode of [
      'ACCOUNT_LOCK_ACTIVE_PID',
      'RECONCILE_SUBMISSION_EXISTS',
      'RECONCILE_CONFLICT_PLATFORM_ACCEPTED'
    ]) {
      const err = Object.assign(new Error(conflictCode), { code: conflictCode })
      expect(mapErrorToResponse(err).status, `${conflictCode} must map to HTTP 409`).toBe(409)
    }
    expect(
      classifyToolOrCliFault({ platform: 'zhilian', errorCode: 'ZHILIAN_SAFETY_BUDGET_REACHED' })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({ platform: 'zhilian', errorCode: 'ZHILIAN_TRANSPORT_COOLDOWN' })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({ platform: 'zhilian', errorCode: 'ZHILIAN_ERROR_CIRCUIT_OPEN' })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({ platform: 'zhilian', errorCode: 'MULTI_ACCOUNT_STATE_DIR_COLLISION' })
    ).toMatchObject({
      shouldReport: true,
      category: 'platform_stop',
      severity: 'p1',
      errorCode: 'MULTI_ACCOUNT_STATE_DIR_COLLISION'
    })

    // 4. IM compliance parity with Track 1's `packages/recruiting-core/im-compliance.mjs`
    for (const blocked of [
      '方便加微信详聊吗',
      '请保存成 PDF 发给我',
      '可以用 WPS 打开手机文档',
      '方便电话沟通一下吗',
      '私下联系我 +86 13800138000'
    ]) {
      expect(validateOffPlatformSolicitation(blocked).ok, `must block: ${blocked}`).toBe(false)
    }
    for (const allowed of [
      '我们岗位主要做微信小程序和微信 SDK 研发',
      '招聘手机 App 开发工程师与电话销售岗位主管'
    ]) {
      expect(validateOffPlatformSolicitation(allowed).ok, `must allow: ${allowed}`).toBe(true)
    }
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveOneClickSafeRecoveryFollowup } from '../src/client/components/ChannelBrowserTab.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  DEFAULT_PACED_WRITE_TIMEOUT_MS,
  NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import type { ChannelReconcileStaleLockResult, PlatformId } from '../src/shared/types.js'

export interface Item336EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item336EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item336EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item336EvalCaseResult> {
  const startedAt = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - startedAt, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-336-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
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

export async function runItem336GoldenEvalSuite(): Promise<Item336EvalReport> {
  const cases: Item336EvalCaseResult[] = []

  // E-336-01: Chuangan Neo BOSS timeout headroom + Tier-1 offline missing-receipt auto-heal + <24h manual recovery + fail-closed red lines
  cases.push(
    await runCase(
      'E-336-01',
      '四平台节拍写超时>=240s + Tier-1 离线自愈 missing-receipt 预提交死锁 + <24h 一键恢复直走 confirmed-not-sent（严守 hasSubmission/pidAlive 红线）',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const stateRoot = path.join(dir, 'state')
          const hex64 = 'b'.repeat(64)
          const bossLockDir = path.join(stateRoot, 'boss-operations', hex64)
          const fixedNow = Date.parse('2026-12-16T02:06:00.000Z')
          const startedAt = new Date(fixedNow - 18 * 60_000).toISOString() // ageHours = 0.3
          const reqId = 'boss-greet-545383059-20261216'

          // 1. Paced write timeout headroom across all 4 platforms (>= 240_000ms)
          const observedTimeouts: Array<{ platform: PlatformId; cmd: string; timeoutMs: number }> = []
          const timeoutRunner = new NodeCliRunner({
            recruitingSkillsPath: skillsDir,
            hrWorkspace: path.join(dir, 'ws-timeout'),
            executor: async ({ args, timeoutMs }) => {
              const bin = path.basename(args[0] ?? '')
              const plat = bin.replace(/^recruit-/, '').replace(/\.mjs$/, '') as PlatformId
              observedTimeouts.push({ platform: plat, cmd: args[1] ?? '', timeoutMs })
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
            }
          })
          await timeoutRunner.channelGreet('boss', {
            execute: true,
            input: { candidate: { uid: '545383059' }, template: '您好，请问方便聊聊岗位吗？' }
          })
          await timeoutRunner.channelSend('boss', {
            execute: true,
            input: { uid: '545383059', message: '您好，请问有简历吗？' }
          })
          await timeoutRunner.channelGreet('zhilian', {
            execute: true,
            input: { plan: '/tmp/plan.json', greetingText: '您好，请问方便聊聊岗位吗？' }
          })
          await timeoutRunner.channelGreet('liepin', {
            execute: true,
            input: { candidateRef: 'lp_1', greetingText: '您好，请问方便聊聊岗位吗？' }
          })
          await timeoutRunner.channelSend('51job', {
            execute: true,
            input: { candidateRef: 'j51_1', message: '您好，请问方便聊聊吗？' }
          })
          assert(DEFAULT_PACED_WRITE_TIMEOUT_MS >= 240_000, 'DEFAULT_PACED_WRITE_TIMEOUT_MS must be >= 240_000')
          for (const obs of observedTimeouts) {
            assert(
              obs.timeoutMs >= 240_000,
              `expected ${obs.platform}:${obs.cmd} timeoutMs >= 240_000, got ${obs.timeoutMs}`
            )
          }

          // 2. Tier-1 safe auto-reconcile heals exact Chuangan Neo missing-receipt dead lock offline (0 history calls, 0 resend)
          await writeJson(path.join(bossLockDir, 'account.lock'), {
            pid: 16465,
            operation: 'greet',
            requestId: reqId,
            startedAt
          })
          await writeJson(path.join(bossLockDir, `${reqId}.intent.json`), {
            requestId: reqId,
            operation: 'greet',
            startedAt
          })
          let historyCalls = 0
          let greetCalls = 0
          const tier1SettleArgs: string[][] = []
          const tier1Runner = new NodeCliRunner({
            recruitingSkillsPath: skillsDir,
            hrWorkspace: path.join(dir, 'ws-tier1'),
            platformStateRoot: stateRoot,
            isPidAlive: () => false,
            now: () => fixedNow,
            executor: async ({ args }) => {
              const sub = args[1]
              if (sub === 'greet') {
                greetCalls += 1
                throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
              }
              if (sub === 'history') {
                historyCalls += 1
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
              }
              if (sub === 'reconcile') {
                tier1SettleArgs.push([...args])
                await writeJson(path.join(bossLockDir, `${reqId}.receipt.json`), {
                  requestId: reqId,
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
          const tier1Res = await tier1Runner.channelGreet('boss', {
            execute: true,
            requestId: reqId,
            input: {
              source: 'recommend',
              candidate: { uid: '545383059', securityId: 'sec_1', encryptJobId: 'job_1', expectId: 'exp_1' },
              jobName: '研发工程师',
              template: '您好，看到您的简历很契合，方便聊聊吗？'
            }
          })
          assert(greetCalls === 1, 'Tier-1 MUST NEVER retry/resend greet')
          assert(historyCalls === 0, `Tier-1 missing-receipt heal MUST be zero-network (historyCalls=${historyCalls})`)
          assert(tier1Res.errorCode === 'TIER1_AUTO_RECONCILED_NOT_SENT', `expected TIER1_AUTO_RECONCILED_NOT_SENT, got ${tier1Res.errorCode}`)
          assert(tier1SettleArgs.length === 1 && tier1SettleArgs[0]!.includes('confirmed-not-sent'), 'Tier-1 must invoke --settle confirmed-not-sent --execute')

          // 3. Manual "确认恢复（不重发）" HTTP API + UI router on <24h missing-receipt dead lock succeeds via confirmed-not-sent
          await fs.rm(path.join(bossLockDir, `${reqId}.receipt.json`), { force: true })
          await writeJson(path.join(bossLockDir, 'account.lock'), {
            pid: 16465,
            operation: 'greet',
            requestId: reqId,
            startedAt
          })
          const apiSettleCalls: string[][] = []
          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws-api'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            isPidAlive: () => false,
            cliExecutor: async ({ args }) => {
              const subArgs = args.slice(1)
              if (subArgs.includes('reconcile') && subArgs.includes('--settle')) {
                apiSettleCalls.push(subArgs)
                await writeJson(path.join(bossLockDir, `${reqId}.receipt.json`), {
                  requestId: reqId,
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
          Object.defineProperty(host.coordinator, 'now', { value: () => fixedNow })
          const recHttp = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/reconcile-stale-lock',
            body: {}
          })
          assert(recHttp.status === 200, `expected 200, got ${recHttp.status}`)
          const recData = (recHttp.body as { data: ChannelReconcileStaleLockResult }).data
          assert(recData.cleared === true && recData.action === 'settled_offline', 'expected settled_offline cleared=true')
          assert(apiSettleCalls.length === 1 && apiSettleCalls[0]!.includes('confirmed-not-sent'), 'must settle via confirmed-not-sent, NEVER abandoned-no-retry')

          // UI router check on non-cleared missing-receipt response -> routes to confirmed-not-sent, NEVER abandoned-no-retry
          const uiFollowup = resolveOneClickSafeRecoveryFollowup({
            ...recData,
            cleared: false,
            canAbandonHistorical: true,
            lock: {
              requestId: reqId,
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
          assert(uiFollowup?.confirmDisposition === 'confirmed-not-sent', 'UI followup must route to confirmed-not-sent')

          // 4. Fail-closed negative check: <24h with hasSubmission=true MUST still be rejected with 409
          await fs.rm(path.join(bossLockDir, `${reqId}.receipt.json`), { force: true })
          await writeJson(path.join(bossLockDir, 'account.lock'), {
            pid: 16465,
            operation: 'greet',
            requestId: reqId,
            startedAt
          })
          await writeJson(path.join(bossLockDir, `${reqId}.submission.json`), {
            requestId: reqId,
            submittedAt: startedAt
          })
          const subRefuse = await host.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/reconcile-stale-lock',
            body: { confirmDisposition: 'confirmed-not-sent', reason: 'attempt settle submitted' }
          })
          assert(subRefuse.status === 409, `hasSubmission=true must return 409, got ${subRefuse.status}`)
          host.dispose()

          return '四平台节拍写超时 300~360s、Tier-1 零网络自愈 missing-receipt、UI/API <24h 直走 confirmed-not-sent 且 hasSubmission=true 严格 409 拒绝全部通过'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #336 Golden Eval (E-336-01)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0),
    cases
  }
}

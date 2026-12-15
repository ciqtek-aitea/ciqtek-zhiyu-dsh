import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolvePlatformDotTone } from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { inspectSlotLocksAndIntents } from '../src/host/services/lock-inspector.js'
import type { ChannelReconcileStaleLockResult } from '../src/shared/types.js'

export type Item299EvalId = 'E-299-01' | 'E-299-02' | 'E-299-03'

export interface Item299EvalCaseResult {
  id: Item299EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item299GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item299EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item299EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item299EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-299-'))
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

export async function runItem299GoldenEvalSuite(): Promise<Item299GoldenEvalReport> {
  const cases: Item299EvalCaseResult[] = []

  // E-299-01: Multi-record historical unknown receipts surface accurately even when account.lock is absent
  cases.push(
    await runCase('E-299-01', '无写锁时多条历史未决记录准确透出并点亮侧栏黄点', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const skillsDir = await createFakeSkillsDir(dir)
        const bossHex = path.join(stateRoot, 'boss-operations', 'a'.repeat(64))
        for (const [id, day] of [
          ['eval-20261110-01', '10'],
          ['eval-20261112-02', '12'],
          ['eval-20261127-03', '27']
        ] as const) {
          await writeJson(path.join(bossHex, `${id}.intent.json`), {
            requestId: id,
            operation: 'greet',
            startedAt: `2026-11-${day}T09:00:00.000Z`
          })
          await writeJson(path.join(bossHex, `${id}.receipt.json`), {
            ok: false,
            outcome: 'unknown',
            requestId: id,
            finishedAt: `2026-11-${day}T09:01:00.000Z`
          })
        }

        const inspected = await inspectSlotLocksAndIntents(path.join(stateRoot, 'boss-operations'), {
          platform: 'boss',
          now: () => Date.parse('2026-12-15T02:00:00.000Z'),
          isPidAlive: () => false
        })
        assert(inspected.locks.length === 0, 'locks must be empty')
        assert(inspected.unresolvedIntents.length === 3, 'must detect all 3 historical intents')

        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'ws'),
          recruitingSkillsPath: skillsDir,
          platformStateRoot: stateRoot,
          secretStoreOptions: { mode: 'memory' },
          cliExecutor: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { accountId: 'eval-acct-299', accountName: 'Eval HR' }
            }),
            stderr: ''
          })
        })
        Object.defineProperty(plugin.coordinator, 'now', {
          value: () => Date.parse('2026-12-15T02:00:00.000Z')
        })
        const status = await plugin.coordinator.syncFromBrowserSnapshot('boss', {
          platform: 'boss',
          capturedAt: '2026-12-15T02:00:00.000Z',
          url: 'https://www.zhipin.com/web/boss/index',
          cookies: [{ name: 'wt2', value: 'eval-cookie', domain: '.zhipin.com', path: '/' }]
        })
        assert(status.workspaceWarning?.unresolvedCount === 3, 'workspaceWarning unresolvedCount must be 3')
        assert(status.workspaceWarning?.hasActiveLockFile === false, 'hasActiveLockFile must be false')
        assert(resolvePlatformDotTone(status) === 'paused_risk', 'sidebar dot must be amber paused_risk')
        plugin.dispose()
        return '无 account.lock 时准确识别 3 条历史 unknown 回执、透出时间范围与清单并点亮侧栏黄点'
      })
    })
  )

  // E-299-02: Batch abandoned_no_retry enforces live PID 409, reason guard, and clears warning when all settled
  cases.push(
    await runCase('E-299-02', '历史旧账批量 abandoned_no_retry 守住活PID 409/理由红线并结案清黄点', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const skillsDir = await createFakeSkillsDir(dir)
        const bossHex = path.join(stateRoot, 'boss-operations', 'b'.repeat(64))
        const ids = ['eval-old-1', 'eval-old-2', 'eval-old-3']
        for (const id of ids) {
          await writeJson(path.join(bossHex, `${id}.intent.json`), {
            requestId: id,
            operation: 'greet',
            startedAt: '2026-11-12T08:00:00.000Z'
          })
          await writeJson(path.join(bossHex, `${id}.receipt.json`), {
            ok: false,
            outcome: 'unknown',
            requestId: id,
            finishedAt: '2026-11-12T08:01:00.000Z'
          })
        }

        let livePid = true
        const settleCalls: string[] = []
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'ws'),
          recruitingSkillsPath: skillsDir,
          platformStateRoot: stateRoot,
          secretStoreOptions: { mode: 'memory' },
          cliExecutor: async ({ args }) => {
            const subArgs = args.slice(1)
            if (subArgs.includes('whoami')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  status: 'succeeded',
                  data: { accountId: 'eval-acct-299b', accountName: 'Eval HR B' }
                }),
                stderr: ''
              }
            }
            const reqId = subArgs[subArgs.indexOf('--request-id') + 1]
            if (subArgs.includes('--settle') && subArgs.includes('--execute') && reqId) {
              settleCalls.push(reqId)
              await writeJson(path.join(bossHex, `${reqId}.receipt.json`), {
                ok: false,
                outcome: 'failure',
                requestId: reqId,
                definitiveNoEffect: true,
                reconciled: true
              })
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { settled: true } }),
              stderr: ''
            }
          }
        })
        Object.defineProperty(plugin.coordinator, 'now', {
          value: () => Date.parse('2026-12-15T02:00:00.000Z')
        })
        Object.defineProperty(plugin.coordinator, 'isPidAlive', {
          value: () => livePid
        })

        await plugin.coordinator.syncFromBrowserSnapshot('boss', {
          platform: 'boss',
          capturedAt: '2026-12-15T02:00:00.000Z',
          url: 'https://www.zhipin.com/web/boss/index',
          cookies: [{ name: 'wt2', value: 'eval-cookie', domain: '.zhipin.com', path: '/' }]
        })

        // 1. Live PID lock refuses 409 even on batch abandoned_no_retry
        await writeJson(path.join(bossHex, 'account.lock'), {
          pid: 55555,
          requestId: 'live-1',
          operation: 'greet'
        })
        const liveRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: {
            confirmDisposition: 'abandoned_no_retry',
            settleAllHistorical: true,
            reason: 'batch attempt'
          }
        })
        assert(liveRes.status === 409, `live PID must return 409, got ${liveRes.status}`)
        await fs.unlink(path.join(bossHex, 'account.lock'))
        livePid = false

        // 2. Short reason rejected 400
        const badReason = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: { confirmDisposition: 'abandoned_no_retry', settleAllHistorical: true, reason: 'no' }
        })
        assert(badReason.status === 400, `short reason must return 400, got ${badReason.status}`)

        // 3. Batch settle clears all 3 and turns sidebar dot green
        const okRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: {
            confirmDisposition: 'abandoned_no_retry',
            settleAllHistorical: true,
            reason: 'Confirmed legacy 2026-11 receipts abandoned without retry'
          }
        })
        assert(okRes.status === 200, `batch settle must succeed, got ${okRes.status}`)
        const data = (okRes.body as { data: ChannelReconcileStaleLockResult }).data
        assert(data.cleared === true && data.remainingUnresolvedCount === 0, 'all 3 must be cleared')
        assert(settleCalls.length === 3, `expected 3 CLI settle calls, got ${settleCalls.length}`)
        assert(data.status.workspaceWarning === null, 'workspaceWarning must clear to null')
        assert(resolvePlatformDotTone(data.status) === 'online', 'sidebar dot must return to online')
        plugin.dispose()
        return '活 PID 409 + 短理由 400 全拦截；批量结案 3/3 后自动清零 workspaceWarning 并恢复绿点'
      })
    })
  )

  // E-299-03: Non-BOSS sibling platforms degrade gracefully without calling unsupported --settle flags
  cases.push(
    await runCase('E-299-03', '非 BOSS 兄弟平台优雅降级 settle_unsupported 且零非法参数调用', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const skillsDir = await createFakeSkillsDir(dir)
        await writeJson(path.join(stateRoot, 'zhilian-operations', 'requests', 'zl-eval-1.json'), {
          requestId: 'zl-eval-1',
          action: 'greet',
          status: 'unknown',
          startedAt: '2026-11-10T08:00:00.000Z'
        })
        const calls: string[][] = []
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'ws'),
          recruitingSkillsPath: skillsDir,
          platformStateRoot: stateRoot,
          secretStoreOptions: { mode: 'memory' },
          cliExecutor: async ({ args }) => {
            calls.push(args.slice(1))
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
              stderr: ''
            }
          }
        })
        Object.defineProperty(plugin.coordinator, 'now', {
          value: () => Date.parse('2026-12-15T02:00:00.000Z')
        })
        Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })
        const res = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/reconcile-stale-lock',
          body: {
            confirmDisposition: 'abandoned_no_retry',
            settleAllHistorical: true,
            reason: 'verify sibling graceful fallback'
          }
        })
        assert(res.status === 200, 'must return structured 200 fallback')
        const data = (res.body as { data: ChannelReconcileStaleLockResult }).data
        assert(data.action === 'settle_unsupported', `expected settle_unsupported, got ${data.action}`)
        assert(data.cleared === false, 'must not claim cleared')
        assert(!calls.some((c) => c.includes('--settle')), 'must never call unsupported --settle on zhilian')
        plugin.dispose()
        return '智联/猎聘/51job 不支持 --settle 时稳定返回 settle_unsupported，绝不越权删文件或传非法参数'
      })
    })
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #299 Multi-Unresolved History Surface & Auditable Settlement Golden Eval (E-299-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

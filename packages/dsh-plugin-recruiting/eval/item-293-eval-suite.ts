import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  formatAggregatedPlatformTooltip,
  resolveAggregatedPlatformDotTone,
  resolvePlatformDotTone,
  type PlatformDotStatusInput
} from '../src/client/lib/bots-panel-bridge.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { inspectSlotLocksAndIntents } from '../src/host/services/lock-inspector.js'
import {
  AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS,
  DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BlockerAlertItem } from '../src/shared/types.js'

export type Item293EvalId = 'E-293-01' | 'E-293-02' | 'E-293-03'

export interface Item293EvalCaseResult {
  id: Item293EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item293GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item293EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item293EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item293EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-293-'))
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

export async function runItem293GoldenEvalSuite(): Promise<Item293GoldenEvalReport> {
  const cases: Item293EvalCaseResult[] = []

  // E-293-01: P0 self-healing pacing/session mutex exclusion vs real write-journal lock preservation
  cases.push(
    await runCase('E-293-01', '自愈节流/会话互斥锁零误报 + 四平台真实写锁完整保留', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const hash = 'a'.repeat(64)

        // 1. Dead .last-request.json.lock + dead account-sessions/<hash>.lock (0 intents) across BOSS/Liepin/51job
        await writeJson(path.join(stateRoot, 'boss-operations', 'account-sessions', `${hash}.last-request.json.lock`), {
          pid: 92001,
          startedAt: '2026-12-14T05:31:51.000Z'
        })
        await writeJson(path.join(stateRoot, 'boss-operations', 'account-sessions', `${hash}.lock`), {
          pid: 92002,
          startedAt: '2026-12-14T05:31:52.000Z'
        })
        await writeJson(path.join(stateRoot, 'liepin-operations', 'account-sessions', `${hash}.lock`), {
          pid: 92003,
          startedAt: '2026-12-14T05:31:53.000Z'
        })
        await writeJson(path.join(stateRoot, '51job-operations', 'account-sessions', `${hash}.lock`), {
          pid: 92004,
          startedAt: '2026-12-14T05:31:54.000Z'
        })

        for (const [plat, sub] of [
          ['boss', 'boss-operations'],
          ['liepin', 'liepin-operations'],
          ['51job', '51job-operations']
        ] as const) {
          const res = await inspectSlotLocksAndIntents(path.join(stateRoot, sub), {
            platform: plat,
            isPidAlive: () => false
          })
          assert(res.staleLocks.length === 0, `${plat} self-healing dead mutex must yield 0 staleLocks`)
          assert(res.selfHealingLocks.length >= 1, `${plat} must classify self-healing lock`)
        }

        // 2. Real BOSS <64-hex>/account.lock + Zhilian root account.lock + Liepin corroborated intent -> MUST detect
        await fs.unlink(path.join(stateRoot, 'boss-operations', 'account-sessions', `${hash}.lock`))
        const bossHex = path.join(stateRoot, 'boss-operations', 'b'.repeat(64))
        await writeJson(path.join(bossHex, 'account.lock'), { requestId: 'req_boss_g1', pid: 92005 })
        await writeJson(path.join(bossHex, 'req_boss_g1.intent.json'), { requestId: 'req_boss_g1', operation: 'greet' })

        const zlDir = path.join(stateRoot, 'zhilian-operations')
        await writeJson(path.join(zlDir, 'account.lock'), { requestId: 'req_zl_g1', pid: 92006 })
        await writeJson(path.join(zlDir, 'requests', 'req_zl_g1.json'), {
          requestId: 'req_zl_g1',
          action: 'greet',
          status: 'submitted'
        })

        await writeJson(path.join(stateRoot, 'liepin-operations', 'account-sessions', `${hash}.state.json`), {
          intents: { req_lp_g1: { kind: 'greet', status: 'unknown', requestId: 'req_lp_g1' } }
        })

        const bossReal = await inspectSlotLocksAndIntents(path.join(stateRoot, 'boss-operations'), {
          platform: 'boss',
          isPidAlive: () => false
        })
        const zlReal = await inspectSlotLocksAndIntents(zlDir, {
          platform: 'zhilian',
          isPidAlive: () => false
        })
        const lpReal = await inspectSlotLocksAndIntents(path.join(stateRoot, 'liepin-operations'), {
          platform: 'liepin',
          isPidAlive: () => false
        })
        assert(bossReal.staleLocks.length === 1 && bossReal.staleLocks[0]?.lockKind === 'write_journal', 'BOSS real account.lock must be detected')
        assert(zlReal.staleLocks.length === 1 && zlReal.staleLocks[0]?.lockKind === 'write_journal', 'Zhilian root account.lock must be detected')
        assert(lpReal.staleLocks.length === 1 && lpReal.staleLocks[0]?.requestId === 'req_lp_g1', 'Liepin corroborated session lock must be detected')

        // 3. Watcher suppresses legacy request-pacing pidAlive=false reports
        const alerts: BlockerAlertItem[] = []
        const watcher = new SpecialistBlockerWatcher({
          configStore: new ConfigStore({ hrWorkspace: path.join(dir, 'ws'), platformStateRoot: stateRoot }),
          platformStateRoot: stateRoot,
          isPidAlive: () => false,
          graceWindowMs: 1,
          deliverToDispatcher: async ({ alert }) => {
            alerts.push(alert)
            return true
          }
        })
        watcher.observeToolOrCliBlocker({
          platform: 'boss',
          errorCode: 'ACCOUNT_LOCK_PRESENT',
          errorMessage: '存在 1 个活动或未清理的锁（request-pacing, pidAlive=false）'
        })
        await new Promise((r) => setTimeout(r, 20))
        assert(alerts.length === 0, 'request-pacing pidAlive=false must raise 0 escalations')
        watcher.dispose()
        return 'pacing/空意图会话锁 0 误报 + BOSS/智联/猎聘真实写锁 100% 检出'
      })
    })
  )

  // E-293-02: P1 BOSS & Zhilian autoMarkRead 90s pacing-progress timeout ceiling + 25s stall baseline
  cases.push(
    await runCase('E-293-02', 'BOSS/智联 autoMarkRead 90s 节流进度延寿 + 25s 静默卡死兜底', async () => {
      const seen: Array<{ platform: string; timeoutMs: number; maxTimeoutMs?: number }> = []
      const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
        const plat = path.basename(args[0] ?? '').replace(/^recruit-/, '').replace(/\.mjs$/, '')
        const isMark = args.includes('mark-read')
        if (isMark) {
          seen.push({ platform: plat, timeoutMs, maxTimeoutMs })
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { marked: true } }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { messages: [{ id: 'm1', direction: 'inbound', unread: true }] }
          }),
          stderr: ''
        }
      }
      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: '/tmp/mock-ws',
        autoMarkRead: true,
        autoMarkReadDedupMs: 0,
        executor
      })
      await runner.channelDownload('boss', { uid: 'u_eval_boss', execute: true })
      await runner.channelDownload('zhilian', { uid: '1199293001', execute: true })
      assert(seen.length >= 2, `expected BOSS + Zhilian mark-read calls, got ${seen.length}`)
      for (const item of seen) {
        assert(
          item.timeoutMs === DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
          `${item.platform} stall baseline must stay ${DEFAULT_AUTO_MARK_READ_TIMEOUT_MS}`
        )
        assert(
          item.maxTimeoutMs === AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS,
          `${item.platform} pacing ceiling must be ${AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS}`
        )
      }
      return `BOSS/智联 autoMarkRead 基线=${DEFAULT_AUTO_MARK_READ_TIMEOUT_MS}ms / 进度上限=${AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS}ms`
    })
  )

  // E-293-03: P1 Left sidebar dot reflects write-lock / stop / active blockers as amber paused_risk and recovers to green
  cases.push(
    await runCase('E-293-03', '左侧平台状态灯准确响应写锁/急停/告警（琥珀色 paused_risk 与恢复绿灯）', async () => {
      const base: PlatformDotStatusInput & { accountLabel?: string } = {
        platform: 'boss',
        slotId: 'default',
        accountLabel: '主号',
        state: 'human_gui',
        lastSyncedAt: '2026-12-14T12:00:00Z',
        protocolAllowed: true,
        accountId: 'acc-eval',
        accountName: '主号HR',
        workspaceWarning: null
      }
      const lockStatus: PlatformDotStatusInput & { accountLabel?: string } = {
        ...base,
        workspaceWarning: {
          code: 'WRITE_LOCK_PRESENT',
          message: 'BOSS 存在残留写锁',
          canReconcileStaleLock: true
        }
      }
      const stopStatus: PlatformDotStatusInput & { accountLabel?: string } = {
        ...base,
        workspaceWarning: {
          code: 'BOSS_PLATFORM_PAUSED',
          message: '安全暂停',
          canClearStop: true
        }
      }
      assert(resolvePlatformDotTone(lockStatus) === 'paused_risk', 'write-lock must render paused_risk')
      assert(formatAggregatedPlatformTooltip([lockStatus]) === '存在残留写锁，待核对清理', 'write-lock tooltip mismatch')
      assert(resolvePlatformDotTone(stopStatus) === 'paused_risk', 'stop must render paused_risk')
      assert(formatAggregatedPlatformTooltip([stopStatus]) === '安全暂停保护，待处理', 'stop tooltip mismatch')
      assert(
        resolveAggregatedPlatformDotTone([base], [{ source: 'write_lock_stuck', platform: 'boss', resolvedAt: null }]) ===
          'paused_risk',
        'unresolved write_lock_stuck blocker must render paused_risk'
      )
      assert(
        resolveAggregatedPlatformDotTone(
          [{ ...base, state: 'ai_running' }],
          [{ source: 'write_lock_stuck', platform: 'boss', resolvedAt: null }]
        ) === 'running',
        'running must keep top precedence'
      )
      assert(
        resolveAggregatedPlatformDotTone([base], [
          { source: 'write_lock_stuck', platform: 'boss', resolvedAt: '2026-12-14T13:00:00Z' }
        ]) === 'online',
        'clearing warning/blocker must recover green online'
      )
      return '写锁/急停/未决告警琥珀灯 + 精准中文提示 + running/offline 优先级与清锁复绿通过'
    })
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: 'Item #293 BOSS Lock & Sidebar Dot Golden Eval (E-293-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0),
    cases
  }
}

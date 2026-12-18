import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
  NodeCliRunner,
  classifyPlatformSignal,
  type AutoMarkReadOutcome,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BlockerAlertItem, ChannelReconcileStaleLockResult } from '../src/shared/types.js'

export type Item274EvalId = 'E-274-01' | 'E-274-02' | 'E-274-03' | 'E-274-04'

export interface Item274EvalCaseResult {
  id: Item274EvalId
  category: string
  passed: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item274EvalSuiteReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item274EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-274-'))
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

async function runCase(
  id: Item274EvalId,
  category: string,
  fn: () => Promise<string>
): Promise<Item274EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, category, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function runItem274GoldenEvalSuite(): Promise<Item274EvalSuiteReport> {
  const startedAt = Date.now()
  const cases: Item274EvalCaseResult[] = []

  // E-274-01: autoMarkRead 25s timeout cap + 3-failure 10-min backoff + zero blocker alert escalation
  cases.push(
    await runCase('E-274-01', 'autoMarkRead 故障隔离 / 25s 超时 / 10min 退避', async () => {
      return withTempDir(async (dir) => {
        const clockMs = 1_700_000_000_000
        const timeouts: number[] = []
        const executor: CommandExecutor = async ({ args, timeoutMs }) => {
          const sub = args[1] === 'communication' ? `${args[1]} ${args[2]}` : (args[1] ?? '')
          if (sub === 'mark-read' || sub === 'communication mark-read') {
            timeouts.push(timeoutMs)
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                status: 'failed',
                retryPolicy: 'retry-safe',
                error: { code: 'MARK_READ_FAILED', message: 'MQTT timeout' }
              }),
              stderr: ''
            }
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
        const configStore = new ConfigStore({
          hrWorkspace: path.join(dir, 'ws'),
          platformStateRoot: path.join(dir, 'state')
        })
        const watcher = new SpecialistBlockerWatcher({
          configStore,
          platformStateRoot: path.join(dir, 'state'),
          graceWindowMs: 1,
          now: () => clockMs
        })
        const runner = new NodeCliRunner({
          recruitingSkillsPath: '/tmp/mock-skills',
          hrWorkspace: path.join(dir, 'ws'),
          autoMarkRead: true,
          autoMarkReadDedupMs: 0,
          now: () => clockMs,
          executor
        })
        runner.setExecutionObserver((ev) => {
          watcher.observeToolOrCliBlocker({
            platform: ev.platform,
            errorCode: ev.result.errorCode,
            errorMessage: ev.result.errorMessage,
            isAutoMarkRead: ev.isAutoMarkRead
          })
        })
        for (const uid of ['e1', 'e2', 'e3']) {
          const res = await runner.channelDownload('boss', { uid, execute: true })
          assert(res.ok === true, 'primary download must succeed despite mark-read failure')
        }
        assert(timeouts.length === 3, `expected 3 mark-read attempts, got ${timeouts.length}`)
        assert(
          timeouts.every((t) => t === DEFAULT_AUTO_MARK_READ_TIMEOUT_MS),
          `expected 25000ms timeout cap, got ${timeouts.join(',')}`
        )
        const pausedRes = await runner.channelDownload('boss', { uid: 'e4', execute: true })
        assert(pausedRes.ok === true, '4th primary download must succeed under backoff')
        assert(
          (pausedRes.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason === 'backoff_paused',
          '4th autoMarkRead must be backoff_paused'
        )
        assert(watcher.listActiveAlerts().length === 0, 'autoMarkRead failures must raise 0 blocker alerts')
        watcher.dispose()
        return '3 次失败后 25s 超时封顶 + 10min 槽位退避 + 0 渠道告警'
      })
    })
  )

  // E-274-02: BOSS <64-hex>/account.lock scanning + dead mark-read suppression + zero misattribution
  cases.push(
    await runCase('E-274-02', 'BOSS 哈希子目录锁扫描与精准遥测（零误报/零假建议）', async () => {
      return withTempDir(async (dir) => {
        const bossHexDir = path.join(dir, 'state', 'boss-operations', 'e'.repeat(64))
        await fs.mkdir(bossHexDir, { recursive: true })
        await writeJson(path.join(dir, 'bots', 'bots.json'), {
          version: 1,
          bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', sessionId: 'sess-zp-eval' }]
        })
        const alerts: BlockerAlertItem[] = []
        const configStore = new ConfigStore({
          hrWorkspace: path.join(dir, 'ws'),
          platformStateRoot: path.join(dir, 'state')
        })
        const watcher = new SpecialistBlockerWatcher({
          configStore,
          platformStateRoot: path.join(dir, 'state'),
          botsCacheDir: path.join(dir, 'bots'),
          isPidAlive: () => false,
          graceWindowMs: 1,
          deliverToDispatcher: async ({ alert }) => {
            alerts.push(alert)
            return true
          }
        })
        await watcher.initializeBaseline()

        // 1. Dead mark-read -> suppressed
        await writeJson(path.join(bossHexDir, 'account.lock'), {
          requestId: 'req_eval_mr',
          pid: 91001,
          startedAt: '2026-12-14T03:36:03.483Z'
        })
        await writeJson(path.join(bossHexDir, 'req_eval_mr.intent.json'), {
          requestId: 'req_eval_mr',
          operation: 'mark-read'
        })
        await watcher.scanPlatformFilesOnce()
        await new Promise((r) => setTimeout(r, 20))
        assert(alerts.length === 0, 'dead-PID mark-read lock must be suppressed')

        // 2. Dead accept-attachment -> escalated with exact telemetry
        await writeJson(path.join(bossHexDir, 'account.lock'), {
          requestId: 'req_eval_accept',
          pid: 91002,
          startedAt: '2026-12-14T03:37:00.000Z'
        })
        await writeJson(path.join(bossHexDir, 'req_eval_accept.intent.json'), {
          requestId: 'req_eval_accept',
          operation: 'accept-attachment'
        })
        await writeJson(path.join(bossHexDir, 'req_eval_accept.receipt.json'), {
          requestId: 'req_eval_accept',
          operation: 'accept-attachment',
          ok: false,
          outcome: 'unknown'
        })
        await watcher.scanPlatformFilesOnce()
        await new Promise((r) => setTimeout(r, 30))
        assert(alerts.length === 1, `expected 1 alert, got ${alerts.length}`)
        assert(alerts[0]!.summary.includes('accept-attachment'), 'must name real operation')
        assert(alerts[0]!.summary.includes('req_eval_accept'), 'must name requestId')
        assert(!alerts[0]!.summary.includes('打招呼'), 'must not blame greet')
        assert(!alerts[0]!.recommendedAction.includes('运行一次本机诊断'), 'must not claim diagnostics clears locks')

        const bossSig = classifyPlatformSignal('boss', 'WRITE_LOCK_PRESENT', 3, {
          ok: false,
          error: { code: 'WRITE_LOCK_PRESENT', details: { operation: 'accept-attachment', requestId: 'req_eval_accept', pidAlive: false, hasSubmission: false } }
        })
        assert(!bossSig.chineseReason.includes('猎聘') && !bossSig.remediation?.includes('猎聘'), 'must never blame 猎聘 for BOSS')

        watcher.dispose()
        return 'BOSS 64位哈希锁识别 + 死进程 mark-read 静默 + accept-attachment 精准遥测'
      })
    })
  )

  // E-274-03: Safe reconcile-stale-lock positive (dead-PID mark-read -> native CLI settle + resolved/ archive)
  cases.push(
    await runCase('E-274-03', 'reconcile-stale-lock 安全结案死进程 mark-read 锁', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const skillsDir = path.join(dir, 'skills')
        await fs.mkdir(path.join(skillsDir, 'packages', 'liepin', 'bin'), { recursive: true })
        await fs.writeFile(path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'), '// mock\n')
        const cliArgs: string[][] = []
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'ws'),
          recruitingSkillsPath: skillsDir,
          platformStateRoot: stateRoot,
          liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
          secretStoreOptions: { mode: 'memory' },
          cliExecutor: async ({ args }) => {
            cliArgs.push(args.slice(1))
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { settled: true } }), stderr: '' }
          }
        })
        Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })
        const hexDir = path.join(stateRoot, 'boss-operations', 'f'.repeat(64))
        const lockPath = path.join(hexDir, 'account.lock')
        await writeJson(lockPath, { requestId: 'req_eval_settle_1', pid: 91003 })
        await writeJson(path.join(hexDir, 'req_eval_settle_1.intent.json'), {
          requestId: 'req_eval_settle_1',
          operation: 'mark-read'
        })
        const res = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: {}
        })
        assert(res.status === 200, `expected 200, got ${res.status}`)
        const data = (res.body as { data: ChannelReconcileStaleLockResult }).data
        assert(data.action === 'settled_offline' && data.cleared === true, 'expected settled_offline')
        assert(cliArgs[0]?.includes('--settle') && cliArgs[0]?.includes('--execute'), 'must invoke native CLI auditable settle')
        assert(Boolean(data.archivedPath), 'must archive lock into resolved/')
        return '原生 CLI --settle confirmed-not-sent --execute + resolved/ 审计归档通过'
      })
    })
  )

  // E-274-04: Safe reconcile-stale-lock redline enforcement (live PID 409 + post-submission greet refused auto-clear)
  cases.push(
    await runCase('E-274-04', 'reconcile-stale-lock 严格防重发红线（活PID 409 / 提交后拒清锁）', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const skillsDir = path.join(dir, 'skills')
        await fs.mkdir(path.join(skillsDir, 'packages', 'liepin', 'bin'), { recursive: true })
        await fs.writeFile(path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'), '// mock\n')
        const cliArgs: string[][] = []
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'ws'),
          recruitingSkillsPath: skillsDir,
          platformStateRoot: stateRoot,
          liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
          secretStoreOptions: { mode: 'memory' },
          cliExecutor: async ({ args }) => {
            cliArgs.push(args.slice(1))
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { readOnlyChecked: true } }), stderr: '' }
          }
        })
        Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: (pid: number) => pid === 777771 })
        const hexDir = path.join(stateRoot, 'boss-operations', '1'.repeat(64))
        const lockPath = path.join(hexDir, 'account.lock')

        // Live PID -> HTTP 409
        await writeJson(lockPath, { requestId: 'req_live', operation: 'mark-read', pid: 777771 })
        const liveRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: {}
        })
        assert(liveRes.status === 409, `live PID must return 409, got ${liveRes.status}`)
        assert((liveRes.body as { error: { code: string } }).error.code === 'ACCOUNT_LOCK_ACTIVE_PID', 'expected ACCOUNT_LOCK_ACTIVE_PID')

        // Post-submission greet -> refuse auto-clear, read-only reconcile only
        await writeJson(lockPath, { requestId: 'req_greet_live_sub', pid: 777772 })
        await writeJson(path.join(hexDir, 'req_greet_live_sub.intent.json'), {
          requestId: 'req_greet_live_sub',
          operation: 'greet'
        })
        await writeJson(path.join(hexDir, 'req_greet_live_sub.submission.json'), { submittedAt: '2026-12-14T04:00:00Z' })
        const subRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/boss/reconcile-stale-lock',
          body: {}
        })
        assert(subRes.status === 200, `expected 200, got ${subRes.status}`)
        const subData = (subRes.body as { data: ChannelReconcileStaleLockResult }).data
        assert(subData.refusedAutoClear === true && subData.cleared === false, 'post-submission greet must refuse auto-clear')
        assert(cliArgs.length === 1 && !cliArgs[0]!.includes('--settle') && !cliArgs[0]!.includes('--execute'), 'must run read-only reconcile only')
        await fs.access(lockPath)
        return '活 PID 返回 409 + hasSubmission=true 严拒自动清锁（仅只读 reconcile）'
      })
    })
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: 'Item #274 Lock & autoMarkRead Hardening Golden Eval (E-274-01~04)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: Date.now() - startedAt,
    cases
  }
}

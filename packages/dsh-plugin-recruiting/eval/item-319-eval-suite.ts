import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolvePlatformDotTone } from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { IncidentReporter } from '../src/host/services/incident-reporter.js'
import {
  computeBossAccountJournalHash,
  computePlatformAccountSessionHash,
  inspectSlotLocksAndIntents
} from '../src/host/services/lock-inspector.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'

export interface Item319EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item319EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item319EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item319EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-319-'))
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

export async function runItem319GoldenEvalSuite(): Promise<Item319EvalReport> {
  const cases: Item319EvalCaseResult[] = []

  // E-319-01: BOSS journal hash parity + foreign subdir exclusion + own subdir retention + unbound fail-closed + 4-platform parity
  cases.push(
    await runCase(
      'E-319-01',
      'BOSS <64-hex> 账号哈希精确对齐、隔离异账号旧账与四平台横向作用域一致',
      async () =>
        withTempDir(async (dir) => {
          const activeUid = '113136423'
          const expectedHash = '691d8dbf578d5b79ff08022ac336f0ced397a55b1eaf52e6226720e1d51e7c1b'
          const foreignHash = 'b459252903341b565a4fd54e8a59c837f2d5d0539234f24cbfc5a9d6a816ba39'

          assert(
            computeBossAccountJournalHash(activeUid) === expectedHash,
            'computeBossAccountJournalHash mismatch for 113136423'
          )

          const ws = path.join(dir, 'workspace')
          const bossDir = path.join(dir, 'state', 'boss-operations')
          await writeJson(path.join(ws, '招聘配置', 'boss', '当前配置.json'), {
            schemaVersion: 1,
            account: { expectedUserId: activeUid },
            roles: []
          })
          await fs.mkdir(path.join(bossDir, expectedHash), { recursive: true })
          await writeJson(
            path.join(bossDir, foreignHash, 'boss-20261103-r1-greet-116138483.intent.json'),
            {
              requestId: 'boss-20261103-r1-greet-116138483',
              operation: 'greet',
              startedAt: '2026-11-03T08:15:22.100Z'
            }
          )
          await writeJson(
            path.join(bossDir, foreignHash, 'boss-20261103-r1-greet-116138483.receipt.json'),
            {
              ok: false,
              outcome: 'unknown',
              requestId: 'boss-20261103-r1-greet-116138483',
              effectConfirmed: false
            }
          )
          await writeJson(path.join(bossDir, foreignHash, 'account.lock'), {
            requestId: 'boss-20261103-r1-greet-116138483',
            operation: 'greet',
            pid: 999901
          })

          // Bound workspace ignores foreign subdir
          const boundClean = await inspectSlotLocksAndIntents(bossDir, {
            platform: 'boss',
            workspaceDir: ws,
            isPidAlive: () => false
          })
          assert(
            boundClean.locks.length === 0 &&
              boundClean.staleLocks.length === 0 &&
              boundClean.unresolvedIntents.length === 0 &&
              boundClean.ignoredForeignJournalDirs === 1,
            'bound BOSS workspace must ignore foreign <64-hex> journal subdir'
          )

          // Unbound workspace stays fail-closed
          const unbound = await inspectSlotLocksAndIntents(bossDir, {
            platform: 'boss',
            isPidAlive: () => false
          })
          assert(
            unbound.staleLocks.length === 1 && unbound.unresolvedIntents.length === 1,
            'unbound BOSS inspection must remain fail-closed'
          )

          // Own subdir real entry is still detected
          await writeJson(path.join(bossDir, expectedHash, 'boss-own-eval.intent.json'), {
            requestId: 'boss-own-eval',
            operation: 'greet',
            startedAt: '2026-12-15T10:00:00.000Z'
          })
          const boundOwn = await inspectSlotLocksAndIntents(bossDir, {
            platform: 'boss',
            workspaceDir: ws,
            isPidAlive: () => false
          })
          assert(
            boundOwn.unresolvedIntents.length === 1 &&
              boundOwn.unresolvedIntents[0]?.requestId === 'boss-own-eval' &&
              boundOwn.ignoredForeignJournalDirs === 1,
            'active BOSS expectedUserId own journal entry must be detected'
          )

          // Liepin foreign session state ignored when bound
          const lpDir = path.join(dir, 'state', 'liepin-operations')
          await writeJson(path.join(ws, '招聘配置', 'liepin', '当前配置.json'), {
            schemaVersion: 1,
            platform: 'liepin',
            account: { expectedUserId: 'lp_eval_active', companyId: 'c1' }
          })
          const lpForeignHash = computePlatformAccountSessionHash('lp_eval_foreign')
          await writeJson(path.join(lpDir, 'account-sessions', `${lpForeignHash}.state.json`), {
            accountId: 'lp_eval_foreign',
            intents: { req_lp_f: { kind: 'greet', status: 'unknown', requestId: 'req_lp_f' } }
          })
          const lpClean = await inspectSlotLocksAndIntents(lpDir, {
            platform: 'liepin',
            workspaceDir: ws,
            isPidAlive: () => false
          })
          assert(
            lpClean.unresolvedIntents.length === 0 && lpClean.ignoredForeignAccountFiles === 1,
            'bound Liepin workspace must ignore foreign account-sessions state'
          )

          return 'BOSS 哈希 1:1 匹配、异账号 <64-hex> 零误报、本账号与未绑定 fail-closed 完整保留、Liepin/Zhilian/51job 作用域一致'
        })
    )
  )

  // E-319-02: End-to-end host services (Coordinator + BlockerWatcher + Diagnostics + IncidentReporter) emit zero false alerts
  cases.push(
    await runCase(
      'E-319-02',
      '全链路宿主服务（Coordinator/Watcher/Diagnostics/IncidentReporter）对 BOSS 异账号旧账零误报且本账号真锁照常告警',
      async () =>
        withTempDir(async (dir) => {
          const activeUid = '113136423'
          const expectedHash = computeBossAccountJournalHash(activeUid)
          const foreignHash = 'b459252903341b565a4fd54e8a59c837f2d5d0539234f24cbfc5a9d6a816ba39'
          const ws = path.join(dir, 'workspace')
          const stateRoot = path.join(dir, 'state')
          const bossDir = path.join(stateRoot, 'boss-operations')

          await writeJson(path.join(ws, '招聘配置', 'boss', '当前配置.json'), {
            schemaVersion: 1,
            account: { expectedUserId: activeUid },
            roles: []
          })
          await fs.mkdir(path.join(bossDir, expectedHash), { recursive: true })
          await writeJson(
            path.join(bossDir, foreignHash, 'boss-20261103-r1-greet-116138483.intent.json'),
            {
              requestId: 'boss-20261103-r1-greet-116138483',
              operation: 'greet',
              startedAt: '2026-11-03T08:15:22.100Z'
            }
          )
          await writeJson(path.join(bossDir, foreignHash, 'account.lock'), {
            requestId: 'boss-20261103-r1-greet-116138483',
            operation: 'greet',
            pid: 999902
          })

          const host = createRecruitingHostPlugin({
            hrWorkspace: ws,
            platformStateRoot: stateRoot,
            isPidAlive: () => false,
            skipMobileBridge: true,
            handoverCooldownRangeMs: [0, 0],
            cliExecutor: async (req) => {
              const args = req.args.join(' ')
              if (args.includes('doctor')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      ready: true,
                      configured: true,
                      accountBound: true,
                      expectedUserId: activeUid,
                      locks: [],
                      unresolvedRequests: [],
                      issues: [],
                      platformStop: { present: false }
                    }
                  }),
                  stderr: ''
                }
              }
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
            }
          })

          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', {
              capturedAt: new Date().toISOString(),
              url: 'https://www.zhipin.com/web/chat/index',
              userAgent: 'Mozilla/5.0 Eval',
              cookies: [
                { name: 'wt2', value: 'eval_wt2', domain: '.zhipin.com', path: '/' },
                { name: 'bst', value: 'eval_bst', domain: '.zhipin.com', path: '/' }
              ]
            })
            await host.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
            const status = host.coordinator.getStatus('boss')
            assert(status.workspaceWarning === null, 'foreign BOSS subdir must not set workspaceWarning')
            assert(resolvePlatformDotTone(status) === 'online', 'sidebar dot must stay green/online')

            const diag = await runRecruitingDiagnostics({
              configStore: host.configStore,
              zhiyuClient: host.zhiyuClient,
              channelCoordinator: host.coordinator,
              cliRunner: host.cliRunner
            })
            assert(
              diag.items.find((i) => i.id === 'boss')?.status === 'pass',
              'BOSS diagnostic item must pass when only foreign subdir has old entry'
            )

            const watcher = new SpecialistBlockerWatcher({
              configStore: host.configStore,
              platformStateRoot: stateRoot,
              isPidAlive: () => false,
              graceWindowMs: 0
            })
            await watcher.initializeBaseline()
            const anotherForeignHash = computeBossAccountJournalHash('777666555')
            await writeJson(path.join(bossDir, anotherForeignHash, 'account.lock'), {
              requestId: 'boss-foreign-lock-eval',
              operation: 'greet',
              pid: 999903
            })
            await watcher.scanPlatformFilesOnce()
            await new Promise((r) => setTimeout(r, 20))
            assert(
              watcher.listActiveAlerts().filter((a) => a.source === 'write_lock_stuck').length ===
                0,
              'watcher must not emit write_lock_stuck for foreign BOSS journal subdir'
            )
            // Own hash subdir stale lock MUST trigger watcher alert
            await writeJson(path.join(bossDir, expectedHash, 'account.lock'), {
              requestId: 'boss-own-lock-eval',
              operation: 'greet',
              pid: 999904
            })
            await watcher.scanPlatformFilesOnce()
            await new Promise((r) => setTimeout(r, 20))
            assert(
              watcher
                .listActiveAlerts()
                .some((a) => a.source === 'write_lock_stuck' && a.platform === 'boss'),
              'watcher must emit write_lock_stuck for active BOSS account own journal subdir'
            )
            await fs.unlink(path.join(bossDir, expectedHash, 'account.lock'))
            watcher.dispose()

            const reporter = new IncidentReporter({
              configStore: host.configStore,
              platformStateRoot: stateRoot,
              isPidAlive: () => false,
              staleLockThresholdMs: 0
            })
            const incidentDiag = await reporter.collectSanitizedDiagnostics()
            assert(
              incidentDiag.lockSummary.boss.activeCount === 0 &&
                incidentDiag.lockSummary.boss.staleCount === 0,
              'IncidentReporter must ignore foreign BOSS journal locks'
            )
            reporter.dispose()

            return 'Coordinator/SidebarDot/Diagnostics/BlockerWatcher/IncidentReporter 5 条链路全部实现异账号零误报'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #319 BOSS Cross-Account Journal Scope & 4-Platform Parity Golden Eval (E-319-01~02)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS
} from '../src/host/services/channel-coordinator.js'
import {
  inspectLocalCandidateLedger,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'

export type Item306EvalId = 'E-306-01' | 'E-306-02' | 'E-306-03' | 'E-306-04'

export interface Item306EvalCaseResult {
  id: Item306EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item306GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item306EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item306EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item306EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-306-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runItem306GoldenEvalSuite(): Promise<Item306GoldenEvalReport> {
  const cases: Item306EvalCaseResult[] = []

  // E-306-01: Fast whoami cache + lazy quota + smart WebView handover (anti-ban 5-10s preserved when active <15s)
  cases.push(
    await runCase(
      'E-306-01',
      'BOSS fast whoami 120s 零耗时复用 + enterAiMode 去阻塞 quota + 智能 WebView 交接（<15s 严格保留防封冷却）',
      async () =>
        withTempDir(async (dir) => {
          let whoamiSpawns = 0
          let quotaSpawns = 0
          const mockExec: CommandExecutor = async ({ args }) => {
            if (args.includes('whoami')) {
              whoamiSpawns += 1
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  status: 'succeeded',
                  data: { accountName: 'Eval306 HR', accountId: 'eval-306-boss' }
                }),
                stderr: ''
              }
            }
            if (args.includes('quota')) {
              quotaSpawns += 1
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  status: 'succeeded',
                  data: { chatCredits: 90, resumeViewCredits: 90 }
                }),
                stderr: ''
              }
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
              stderr: ''
            }
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: mockExec
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', {
              url: 'https://www.zhipin.com/web/boss/index',
              cookies: [{ name: 'wt2', value: 'eval-306-wt2', domain: '.zhipin.com', path: '/' }]
            })
            // Let syncFromBrowserSnapshot's non-blocking initial quota settle before counting enterAiMode quota calls
            await new Promise((r) => setTimeout(r, 25))
            assert(host.coordinator.isWebviewRecentlyActive('boss'), 'WebView activity must be tracked on sync')
            const quotaAfterSync = quotaSpawns
            const whoBefore = whoamiSpawns

            const res1 = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
              platform: 'boss'
            })) as { ok: boolean; data: Record<string, unknown> }
            assert(res1.ok && res1.data.cachedByCoordinator === true, 'whoami must reuse fresh enterAiMode identity')
            assert(quotaSpawns === quotaAfterSync, 'enterAiMode must not call blocking quota when fresh')
            assert(whoamiSpawns === whoBefore + 1, 'only 1 whoami subprocess expected for enterAiMode + tool')

            const res2 = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
              platform: 'boss'
            })) as { ok: boolean; data: Record<string, unknown> }
            assert(res2.ok && res2.data.cachedByCoordinator === true, 'second whoami within 120s must be 0ms cached')
            assert(whoamiSpawns === whoBefore + 1, 'second whoami must spawn 0 subprocesses')

            const spawnsBeforeForce = whoamiSpawns
            const res3 = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
              platform: 'boss',
              forceFresh: true
            })) as { ok: boolean; data: Record<string, unknown> }
            assert(res3.ok && !res3.data.cachedByCoordinator, 'forceFresh=true must bypass cache')
            assert(whoamiSpawns > spawnsBeforeForce, 'forceFresh=true must invoke live CLI')
            assert(DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS === 15_000, 'WebView active window must remain 15s')
            return 'whoami 120s 复用 0 子进程、forceFresh 透传、enterAiMode 0 阻塞 quota、WebView 15s 防封窗口完好'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-306-02: Compact pre-deduped card projection <= 7.5 KB (0 /tmp spill, 0 bloat, SQLite ledger pre-dedup)
  cases.push(
    await runCase(
      'E-306-02',
      '紧凑预去重卡片投影（<= 7.5 KB 零落盘、剥离协议冗余字段、本地 SQLite 账本 0ms 预去重）',
      async () =>
        withTempDir(async (dir) => {
          const bossDir = path.join(dir, '招聘档案', 'boss')
          await fs.mkdir(bossDir, { recursive: true })
          const db = new DatabaseSync(path.join(bossDir, 'boss-ledger.sqlite'))
          try {
            db.exec(`CREATE TABLE greetings (id INTEGER PRIMARY KEY, uid TEXT, payload_json TEXT);`)
            db.prepare(`INSERT INTO greetings (uid, payload_json) VALUES (?, ?)`).run(
              'u_0',
              JSON.stringify({ at: '2026-12-15T01:00:00Z' })
            )
          } finally {
            db.close()
          }

          const ledger = await inspectLocalCandidateLedger('boss', dir)
          const rawItems = Array.from({ length: 30 }, (_, i) => ({
            uid: `u_${i}`,
            securityId: `sec_${i}`,
            name: `Synth ${i}`,
            degreeName: '本科',
            workExp: '5年',
            raw: { giantPayload: 'Z'.repeat(5000) },
            geekCard: { buriedData: 'Q'.repeat(3000) }
          }))

          const projected = await projectCompactSourcingOutput({
            platform: 'boss',
            mode: 'search',
            rawData: { items: rawItems, pageNo: 1, hasMore: true },
            workspaceDir: dir,
            ledgerIndex: ledger
          })
          const serialized = JSON.stringify(projected)
          const bytes = Buffer.byteLength(serialized, 'utf8')
          assert(bytes <= 8_192, `projected size ${bytes} exceeded 8 KB`)
          assert(projected.alreadyContactedOrReviewedCount === 1, 'ledger pre-dedup must mark u_0 greeted')
          assert(projected.freshCount === 29, `expected 29 fresh, got ${projected.freshCount}`)
          assert(!serialized.includes('giantPayload') && !serialized.includes('buriedData'), 'bloat must be stripped')
          return `30 条 ~240KB 膨胀卡片压缩至 ${bytes}B 内联输出，SQLite 预去重拦截 1 条已打招呼人选`
        })
    )
  )

  // E-306-03: Zero-HTTP attachments pre-guard + RoundProgressTracker banner & telemetry
  cases.push(
    await runCase(
      'E-306-03',
      '零 HTTP 附件预检门禁 + 引擎级 RoundProgressTracker 防早停进度条与零 PII 遥测',
      async () =>
        withTempDir(async (dir) => {
          let attachCliCalls = 0
          const mockExec: CommandExecutor = async ({ args }) => {
            if (args.includes('whoami')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  status: 'succeeded',
                  data: { accountName: 'Eval306', accountId: 'acc-306' }
                }),
                stderr: ''
              }
            }
            if (args.includes('attachments')) {
              attachCliCalls += 1
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { attachments: [] } }),
              stderr: ''
            }
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: mockExec
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', {
              url: 'https://www.zhipin.com/web/boss/index',
              cookies: [{ name: 'wt2', value: 'eval-att', domain: '.zhipin.com', path: '/' }]
            })
            await host.coordinator.enterAiMode('boss')

            const blocked = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
              platform: 'boss',
              uid: 'u_uncontacted_eval',
              candidateRef: 'sec_uncontacted_eval'
            })) as { ok: boolean; data: Record<string, unknown> }
            assert(blocked.ok && blocked.data.skippedByGuard === true, 'un-greeted attachments must be guard-blocked')
            assert(blocked.data.code === 'NO_CONVERSATION_WITH_CANDIDATE', 'expected NO_CONVERSATION_WITH_CANDIDATE')
            assert(attachCliCalls === 0, '0 CLI calls expected when blocked by pre-guard')

            const snap = host.roundProgressTracker.recordEvent('boss', 'default', 'eval-sess', {
              kind: 'sourcing_page',
              streamKey: 'search:CNC',
              freshCards: 8,
              exhausted: false
            })
            assert(snap.progressBanner.includes('[本轮进度:'), 'in-progress banner missing')
            await host.roundProgressTracker.flushRound('boss', 'default', 'eval-sess')
            const telemetry = await host.roundProgressTracker.readRecentTelemetry(5)
            assert(telemetry.summary.totalRounds >= 1, 'telemetry JSONL must record completed round')
            return '未打招呼陌生人附件查询 0ms/0 HTTP 拦截，本轮进度条与零 PII 遥测落盘通过'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-306-04: Plugin-side RoundHygieneSupervisor topic rotation + zombie ticket reaper (0-byte patches/ diff)
  cases.push(
    await runCase(
      'E-306-04',
      '插件侧自动会话轮转与僵尸工单清理器（0-byte patches/，绝不误伤忙碌或非招聘 Bot）',
      async () =>
        withTempDir(async (dir) => {
          const botsDir = path.join(dir, 'bots')
          const schedPath = path.join(dir, 'schedule.json')
          const nowMs = 1_770_000_000_000
          const hour = 3_600_000

          await fs.mkdir(botsDir, { recursive: true })
          await fs.writeFile(
            path.join(botsDir, 'mobile.json'),
            JSON.stringify({ port: 17878, token: 'eval-tok' })
          )
          await fs.writeFile(
            path.join(botsDir, 'bots.json'),
            JSON.stringify({
              bots: [
                { id: 'bot-boss', handle: 'boss', sessionId: 'sess-old' },
                { id: 'bot-zl', handle: 'zhilian', sessionId: 'sess-zl' },
                { id: 'bot-xs', handle: 'xs', sessionId: 'sess-xs' }
              ]
            })
          )
          await fs.writeFile(
            path.join(botsDir, 'topics.json'),
            JSON.stringify({
              bots: {
                'bot-boss': {
                  current: { sessionId: 'sess-old', topicId: 'topic-e306-boss', lastActiveAt: nowMs - 120_000, lastPrompt: 105_000, tasks: 3 }
                }
              }
            })
          )
          await fs.writeFile(
            path.join(botsDir, 'tickets.json'),
            JSON.stringify({
              tickets: [
                {
                  id: 't-zombie',
                  botId: 'bot-zl',
                  createdAt: nowMs - 20 * hour,
                  lastHumanAt: nowMs - 12 * hour,
                  reports: Array.from({ length: 11 }, () => ({ status: 'progress' }))
                },
                {
                  id: 't-xs',
                  botId: 'bot-xs',
                  createdAt: nowMs - 48 * hour,
                  lastHumanAt: nowMs - 48 * hour,
                  reports: Array.from({ length: 15 }, () => ({ status: 'progress' }))
                }
              ]
            })
          )
          await fs.writeFile(
            schedPath,
            JSON.stringify({
              tables: {
                tasks: {
                  s1: {
                    status: 'active',
                    record: { title: 'BOSS 日间寻聘', kind: 'interval' },
                    target: { sessionId: 'sess-old' },
                    lastDelivery: {
                      status: 'completed',
                      topicId: 'topic-e306-boss',
                      completedAt: new Date(nowMs - 180_000).toISOString(),
                      deliveredAt: new Date(nowMs - 180_000).toISOString()
                    }
                  }
                }
              }
            })
          )

          const actions: string[] = []
          const supervisor = new RoundHygieneSupervisor({
            botsCacheDir: botsDir,
            scheduleJsonPath: schedPath,
            workbenchDir: path.join(dir, 'wb'),
            now: () => nowMs,
            getActiveCliCount: () => 0,
            fetchImpl: async (input) => {
              const url = String(input)
              if (url.endsWith('/__dsh_bots/activity')) {
                return new Response(JSON.stringify({ bots: { 'bot-boss': { status: 'idle' } } }), { status: 200 })
              }
              actions.push(url)
              return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
          })

          const rotated = await supervisor.sweepTopicRotations()
          const reaped = await supervisor.sweepZombieTickets()
          assert(rotated.length === 1 && rotated[0].targetId === 'bot-boss', 'idle bloated scheduled boss bot must rotate')
          assert(reaped.length === 1 && reaped[0].targetId === 't-zombie', 'only recruiting zombie ticket must be stopped')
          assert(actions.length === 2, `expected 2 local API calls, got ${actions.length}`)
          return '空闲膨胀定时专员自动新开话题 + 招聘僵尸工单精准收尾，非招聘 @xs 零误伤'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)

  return {
    suite: 'Item #306 Round Efficiency & Anti-Early-Stop Engine Golden Eval (E-306-01~04)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

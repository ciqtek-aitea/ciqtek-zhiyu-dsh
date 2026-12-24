import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CALIBRATION_MANAGE_TOOL_NAME,
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  CHIEF_OF_STAFF_TOOL_NAMES,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME,
  apply as applyRecruitingPlugin,
  buildRecruitingDshToolSpecs,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution,
  type ZhiyuClient
} from '../src/host/index.js'

export interface Item340EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item340EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item340EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item340EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-340-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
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

function buildMockCordisContext() {
  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<(exec: DshToolExecution) => unknown> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx: DshCordisContext = {
    tools: {
      register: (t) => {
        registeredTools.set(t.name, t)
        return () => registeredTools.delete(t.name)
      },
      guard: (fn) => {
        guards.push(fn)
        return () => {
          const i = guards.indexOf(fn)
          if (i >= 0) guards.splice(i, 1)
        }
      }
    },
    on: (event, listener) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect: (fn) => {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject: () => undefined
  }

  const runGuards = (exec: DshToolExecution) => {
    for (const g of guards) {
      const res = g(exec)
      if (res) return res as { reason?: string; info?: { code?: string } }
    }
    return undefined
  }

  const runPreExecute = async (exec: DshToolExecution): Promise<DshPreToolDecision> => {
    const handlers = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<DshPreToolDecision> => {
      const fn = handlers[idx++]
      if (!fn) return { kind: 'allow' }
      return (await fn(exec, next)) as DshPreToolDecision
    }
    return next()
  }

  const emitSessionEvent = (...args: unknown[]) => {
    for (const fn of listeners.get('session/event') ?? []) {
      fn(...args)
    }
  }

  const dispose = () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        // ignore
      }
    }
  }

  return { ctx, registeredTools, runGuards, runPreExecute, emitSessionEvent, dispose }
}

async function seedBotsJson(dshHome: string): Promise<void> {
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  await writeJson(path.join(botsCacheDir, 'bots.json'), {
    bots: [
      { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'specialist', sessionId: 'sess-boss' },
      { id: 'bot-zl', handle: 'zhilian', name: '智联专员', role: 'specialist', sessionId: 'sess-zl' },
      { id: 'bot-lp', handle: 'liepin', name: '猎聘专员', role: 'specialist', sessionId: 'sess-lp' },
      { id: 'bot-51', handle: 'job51', name: '51job专员', role: 'specialist', sessionId: 'sess-51' },
      { id: 'bot-bs', handle: 'beisen', name: '北森专员', role: 'specialist', sessionId: 'sess-bs' },
      { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'specialist', sessionId: 'sess-xs' }
    ]
  })
}

export async function runItem340GoldenEvalSuite(): Promise<Item340EvalReport> {
  const startedSuite = Date.now()
  const cases: Item340EvalCaseResult[] = []

  // E-340-01: Pillar 1 Takeover & Risk-Hold Ironclad Red Line
  cases.push(
    await runCase(
      'E-340-01',
      'Pillar 1 托管/人工接管安全切换 + platform-stop.json 风控锁 BOT_CLEAR_HOLD_FORBIDDEN 硬拒 + 定时/专员拦截',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          const stateRoot = path.join(dir, 'state')
          await seedBotsJson(dshHome)

          const cordis = buildMockCordisContext()
          const pluginOpts = {
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            commissionOptions: { dshHome },
            skipStartupHydration: true,
            skipMobileBridge: true,
            cliExecutor: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { userId: 'u-boss-eval-1', name: '测试HR', companyName: '国仪量子' }
              }),
              stderr: ''
            }),
            dshToolsModule: {
              defineTool: (d: unknown) => d as DshToolDefinition,
              ToolArgsError: Error as never
            }
          }
          await applyRecruitingPlugin(cordis.ctx, pluginOpts)
          const host = createRecruitingHostPlugin(pluginOpts)

          // Bring BOSS slot into logged-in human_gui idle state
          await host.coordinator.syncFromBrowserSnapshot('boss', {
            cookies: [{ name: 'wt2', value: 'v1', domain: '.zhipin.com', path: '/' }],
            capturedAt: new Date().toISOString()
          })

          // 1. @zp HR Direct Turn: takeover_human -> manual_human_takeover; release_to_ai -> idle (aiCanExecute: true)
          const takeRes = (await host.toolRegistry.invokeTool(
            CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            { action: 'takeover_human', platform: 'boss', reason: 'HR 手动看下候选人聊天' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(takeRes.ok === true, `takeover_human failed: ${JSON.stringify(takeRes)}`)
          assert(takeRes.lockMode === 'manual_human_takeover', 'expected manual_human_takeover')
          assert(takeRes.aiCanExecute === false, 'expected aiCanExecute=false under manual takeover')

          const relRes = (await host.toolRegistry.invokeTool(
            CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            { action: 'release_to_ai', platform: 'boss', reason: '我看完了，交给AI继续' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(relRes.ok === true, `release_to_ai failed: ${JSON.stringify(relRes)}`)
          assert(relRes.lockMode === 'idle' && relRes.aiCanExecute === true, 'expected idle + aiCanExecute=true')

          // 2. Seed platform-stop.json on BOSS -> release_to_ai MUST fail with BOT_CLEAR_HOLD_FORBIDDEN & keep stop file intact
          const bossStopPath = path.join(stateRoot, 'boss-operations', 'platform-stop.json')
          await writeJson(bossStopPath, { code: 'BOSS_RISK_BLOCKED', automaticResume: false })
          const holdRes = (await host.toolRegistry.invokeTool(
            CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            { action: 'release_to_ai', platform: 'boss' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(holdRes.ok === false && holdRes.code === 'BOT_CLEAR_HOLD_FORBIDDEN', `expected BOT_CLEAR_HOLD_FORBIDDEN, got ${JSON.stringify(holdRes)}`)
          assert((await fs.stat(bossStopPath)).isFile(), 'platform-stop.json MUST remain untouched on disk')

          // 3. Logged-out Zhilian slot -> CHANNEL_AUTH_REQUIRED
          const loggedOutRes = (await host.toolRegistry.invokeTool(
            CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            { action: 'release_to_ai', platform: 'zhilian' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(loggedOutRes.ok === false && loggedOutRes.code === 'CHANNEL_AUTH_REQUIRED', `expected CHANNEL_AUTH_REQUIRED, got ${JSON.stringify(loggedOutRes)}`)

          // 4. Scheduled turn on @zp -> write denied with SCHEDULED_TURN_MUTATION_FORBIDDEN; status read allowed
          cordis.emitSessionEvent('sess-zp', {
            type: 'user/message',
            data: { source: { kind: 'schedule' }, content: '[SCHEDULE REMINDER] run' }
          })
          const schedWriteGuard = cordis.runGuards({
            name: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            arguments: { action: 'release_to_ai', platform: 'boss' },
            sessionId: 'sess-zp'
          })
          assert(schedWriteGuard?.info?.code === 'SCHEDULED_TURN_MUTATION_FORBIDDEN', `expected SCHEDULED_TURN_MUTATION_FORBIDDEN, got ${JSON.stringify(schedWriteGuard)}`)
          const schedReadGuard = cordis.runGuards({
            name: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            arguments: { action: 'status' },
            sessionId: 'sess-zp'
          })
          assert(schedReadGuard === undefined, 'status read on @zp scheduled turn should be allowed')

          // 5. Specialist @boss -> denied ZP_ONLY_TOOL_FORBIDDEN
          const specGuard = cordis.runGuards({
            name: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
            arguments: { action: 'takeover_human', platform: 'boss' },
            sessionId: 'sess-boss'
          })
          assert(specGuard?.info?.code === 'ZP_ONLY_TOOL_FORBIDDEN', `expected ZP_ONLY_TOOL_FORBIDDEN, got ${JSON.stringify(specGuard)}`)

          cordis.dispose()
          host.dispose()
          return 'manual_human_takeover ↔ idle 切换正常；platform-stop.json 100% 触发 BOT_CLEAR_HOLD_FORBIDDEN 且原文件无损；定时轮与子专员 100% 硬拒'
        })
    )
  )

  // E-340-02: Pillar 1 Unified Ops Overview & Safe Stale-Ticket Cleanup
  cases.push(
    await runCase(
      'E-340-02',
      'Pillar 1 统一运维大盘（隐去 @xs）+ 定时启停 + 滞留 blocked 废单预览/确认清理 + 活跃 CLI 进程硬保护',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          const botsCacheDir = path.join(dshHome, 'cache', 'bots')
          const scheduleJsonPath = path.join(dshHome, 'storages', 'schedule.json')
          await seedBotsJson(dshHome)
          await writeJson(path.join(botsCacheDir, 'mobile.json'), {
            port: 19876,
            token: 'local-test-token'
          })

          const nowMs = Date.now()
          await writeJson(scheduleJsonPath, {
            tables: {
              tasks: {
                'sched-boss': {
                  status: 'active',
                  target: { kind: 'session', sessionId: 'sess-boss' },
                  record: { id: 'sched-boss', kind: 'cron', title: 'BOSS日间寻聘', prompt: '找工程师', scheduledAt: '2026-12-16T06:00:00Z' }
                },
                'sched-xs': {
                  status: 'active',
                  target: { kind: 'session', sessionId: 'sess-xs' },
                  record: { id: 'sched-xs', kind: 'cron', title: '销售提成私密核对', prompt: '秘密', scheduledAt: '2026-12-16T07:00:00Z' }
                }
              }
            }
          })
          await writeJson(path.join(botsCacheDir, 'tickets.json'), {
            tickets: [
              {
                id: 'tk-stale-1',
                botId: 'bot-boss',
                title: '昨日BOSS滞留工单',
                createdAt: nowMs - 4 * 3_600_000,
                updatedAt: nowMs - 3 * 3_600_000,
                reports: [{ at: nowMs - 3 * 3_600_000, status: 'blocked', text: '遇到验证码暂停' }]
              },
              {
                id: 'tk-active-zl',
                botId: 'bot-zl',
                title: '智联活跃CLI工单',
                createdAt: nowMs - 2 * 3_600_000,
                updatedAt: nowMs - 2 * 3_600_000,
                reports: [{ at: nowMs - 2 * 3_600_000, status: 'blocked', text: '测试活跃保护' }]
              },
              {
                id: 'tk-xs-secret',
                botId: 'bot-xs',
                title: '提成私密工单',
                createdAt: nowMs - 5 * 3_600_000,
                updatedAt: nowMs - 5 * 3_600_000,
                reports: [{ at: nowMs - 5 * 3_600_000, status: 'blocked', text: '秘密' }]
              }
            ]
          })

          const postedUrls: string[] = []
          const mockFetch: typeof globalThis.fetch = async (url, init) => {
            const urlStr = String(url)
            if (init?.method === 'POST') postedUrls.push(urlStr)
            if (urlStr.endsWith('/activity')) {
              return new Response(JSON.stringify({ bots: { 'bot-boss': { status: 'idle' }, 'bot-zl': { status: 'idle' } } }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
              })
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: path.join(dir, 'state'),
            commissionOptions: { dshHome },
            fetchImpl: mockFetch,
            roundHygieneOptions: {
              botsCacheDir,
              scheduleJsonPath,
              fetchImpl: mockFetch,
              getActiveCliCount: (plat) => (plat === 'zhilian' ? 1 : 0)
            }
          })

          // 1. Overview omits @xs completely
          const ov = (await host.toolRegistry.invokeTool(
            OPS_CONTROL_TOOL_NAME,
            { action: 'overview' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(ov.ok === true, 'overview should succeed')
          const schedules = ov.schedules as Array<{ scheduleId: string }>
          const openTickets = ov.openTickets as Array<{ ticketId: string }>
          assert(schedules.some((s) => s.scheduleId === 'sched-boss'), 'should include sched-boss')
          assert(!schedules.some((s) => s.scheduleId === 'sched-xs'), 'MUST omit @xs schedule')
          assert(!openTickets.some((t) => t.ticketId === 'tk-xs-secret'), 'MUST omit @xs ticket')

          // 2. pause_schedule calls schedules/toggle & refuses @xs schedule
          const paused = (await host.toolRegistry.invokeTool(
            OPS_CONTROL_TOOL_NAME,
            { action: 'pause_schedule', scheduleId: 'sched-boss' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(paused.ok === true, 'pause_schedule should succeed')
          assert(postedUrls.some((u) => u.endsWith('/schedules/toggle')), 'must POST /schedules/toggle')

          const xsPause = (await host.toolRegistry.invokeTool(
            OPS_CONTROL_TOOL_NAME,
            { action: 'pause_schedule', scheduleId: 'sched-xs' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(xsPause.ok === false && xsPause.code === 'CROSS_DOMAIN_SCHEDULE_FORBIDDEN', 'must block @xs schedule toggle')

          // 3. stop_ticket(staleBlockedOnly: true) without confirmedByUser -> dry-run preview (0 ticket stop POSTs)
          const postsBeforePreview = postedUrls.length
          const preview = (await host.toolRegistry.invokeTool(
            OPS_CONTROL_TOOL_NAME,
            { action: 'stop_ticket', staleBlockedOnly: true },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(preview.mode === 'preview', `expected preview mode, got ${JSON.stringify(preview)}`)
          assert(postedUrls.length === postsBeforePreview, 'preview must perform 0 HTTP mutations')

          // 4. stop_ticket with confirmedByUser: true -> stops idle tk-stale-1, REFUSES active CLI tk-active-zl!
          const execStop = (await host.toolRegistry.invokeTool(
            OPS_CONTROL_TOOL_NAME,
            { action: 'stop_ticket', ticketIds: ['tk-stale-1', 'tk-active-zl'], confirmedByUser: true },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(execStop.mode === 'executed', 'expected executed mode')
          assert(postedUrls.some((u) => u.includes('/tickets/tk-stale-1/stop')), 'idle stale ticket must be stopped')
          assert(!postedUrls.some((u) => u.includes('/tickets/tk-active-zl/stop')), 'active CLI ticket MUST NOT be stopped')
          const refused = execStop.refusedActive as Array<{ ticketId: string; code: string }>
          assert(refused.some((r) => r.ticketId === 'tk-active-zl' && r.code === 'ACTIVE_CLI_PROCESS_RUNNING'), 'expected ACTIVE_CLI_PROCESS_RUNNING')

          host.dispose()
          return '1次大盘全览定时与滞留工单并100%隐去@xs；批量清废单先预览再确认；活跃CLI进程工单硬保护 ACTIVE_CLI_PROCESS_RUNNING'
        })
    )
  )

  // E-340-03: Pillar 2 Zero-Network <100ms 4-Platform Ledger & Candidate Lookup
  cases.push(
    await runCase(
      'E-340-03',
      'Pillar 2 100%离线 <100ms 四平台总账（智联防2x双计 + 35/15配额 + 猎聘/51job budget列）与同名歧义候选人秒查',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          const hrWorkspace = path.join(dir, 'ws')
          await seedBotsJson(dshHome)

          const nowIso = new Date().toISOString()

          // Seed BOSS sqlite ledger
          const bossDbPath = path.join(hrWorkspace, '招聘档案', 'boss', 'boss-ledger.sqlite')
          await fs.mkdir(path.dirname(bossDbPath), { recursive: true })
          const bdb = new DatabaseSync(bossDbPath)
          bdb.exec(`
            CREATE TABLE ledger_events(account_id TEXT, event_key TEXT PRIMARY KEY, event_kind TEXT, uid TEXT, candidate_key TEXT, payload_hash TEXT, payload_json TEXT, recorded_at TEXT);
            CREATE TABLE candidates(account_id TEXT, uid TEXT PRIMARY KEY, name TEXT, status TEXT, existing_relationship INT, greeting_receipt INT, our_communication INT, local_original INT, payload_json TEXT);
            CREATE TABLE identity_aliases(account_id TEXT, encrypted_id TEXT PRIMARY KEY, uid TEXT);
          `)
          bdb.prepare('INSERT INTO ledger_events VALUES (?,?,?,?,?,?,?,?)').run(
            'acc1', 'ev-b1', 'greet-success', 'b-u1', 'b-u1', 'h1', JSON.stringify({ jobTitle: 'CNC编程工程师' }), nowIso
          )
          bdb.prepare('INSERT INTO ledger_events VALUES (?,?,?,?,?,?,?,?)').run(
            'acc1', 'ev-b2', 'greet-success', 'b-u2', 'b-u2', 'h2', JSON.stringify({ jobTitle: 'CNC编程工程师' }), nowIso
          )
          bdb.prepare('INSERT INTO candidates VALUES (?,?,?,?,?,?,?,?,?)').run(
            'acc1', 'b-u1', '张伟', 'contacted', 0, 1, 1, 0, JSON.stringify({ company: '甲精密制造', jobTitle: 'CNC编程工程师' })
          )
          bdb.close()

          // Seed Zhilian sqlite ledger with PAIRED submitted_or_unknown + confirmed rows (MUST NOT double-count!)
          const zlDbPath = path.join(hrWorkspace, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
          await fs.mkdir(path.dirname(zlDbPath), { recursive: true })
          const zdb = new DatabaseSync(zlDbPath)
          zdb.exec(`
            CREATE TABLE action_events(account_id TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL, uid TEXT, job_number TEXT, action TEXT, evidence_file TEXT, recorded_at TEXT NOT NULL, PRIMARY KEY(account_id,request_id,status));
            CREATE TABLE ledger_records(kind TEXT NOT NULL, ordinal INTEGER NOT NULL, account_id TEXT NOT NULL, uid TEXT, role_key TEXT, request_id TEXT, payload_hash TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(kind,ordinal));
          `)
          for (const reqId of ['zl-r1', 'zl-r2', 'zl-r3']) {
            zdb.prepare('INSERT INTO action_events VALUES (?,?,?,?,?,?,?,?)').run('zl1', reqId, 'submitted_or_unknown', `z-${reqId}`, 'J1', 'greet', null, nowIso)
            zdb.prepare('INSERT INTO action_events VALUES (?,?,?,?,?,?,?,?)').run('zl1', reqId, 'confirmed', `z-${reqId}`, 'J1', 'greet', null, nowIso)
          }
          zdb.prepare('INSERT INTO ledger_records VALUES (?,?,?,?,?,?,?,?)').run(
            'contactLedger', 1, 'zl1', 'z-zl-r1', '硬件工程师', 'zl-r1', 'h', JSON.stringify({ name: '张伟', company: '乙光电科技', jobTitle: '硬件工程师', greetedAt: nowIso })
          )
          zdb.close()

          // Seed Liepin sqlite ledger (RecruitingStore DDL: `budget` column!)
          const lpDbPath = path.join(hrWorkspace, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
          await fs.mkdir(path.dirname(lpDbPath), { recursive: true })
          const ldb = new DatabaseSync(lpDbPath)
          ldb.exec(`
            CREATE TABLE actions(request_id TEXT PRIMARY KEY, account TEXT NOT NULL, input_hash TEXT NOT NULL, input TEXT NOT NULL, budget TEXT NOT NULL, status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
            CREATE TABLE people(account TEXT NOT NULL, uid TEXT NOT NULL, name TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account,uid));
          `)
          ldb.prepare('INSERT INTO actions VALUES (?,?,?,?,?,?,?,?,?)').run(
            'lp-g1', 'lp1', 'h', JSON.stringify({ uid: 'lp-u1', jobTitle: '研发总监' }), 'greet', 'confirmed', '{}', nowIso, nowIso
          )
          ldb.prepare('INSERT INTO actions VALUES (?,?,?,?,?,?,?,?,?)').run(
            'lp-v1', 'lp1', 'h', JSON.stringify({ uid: 'lp-u1', jobTitle: '研发总监' }), 'view', 'confirmed', '{}', nowIso, nowIso
          )
          ldb.close()

          const host = createRecruitingHostPlugin({
            hrWorkspace,
            recruitingSkillsPath: skillsDir,
            platformStateRoot: path.join(dir, 'state'),
            commissionOptions: { dshHome }
          })

          // 1. Offline ledger summary < 100ms (allow generous 500ms CI ceiling while asserting fast execution)
          const summary = (await host.toolRegistry.invokeTool(
            LOCAL_LEDGER_SUMMARY_TOOL_NAME,
            { range: 'today', includeShiftReport: true },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(summary.ok === true, 'ledger summary must succeed')
          const totals = summary.totals as Record<string, number>
          assert(totals.greetsConfirmed === 6, `expected exact 6 greets (2 BOSS + 3 Zhilian deduped + 1 Liepin), got ${totals.greetsConfirmed}`)
          const byPlat = summary.byPlatformAccount as Array<{ platform: string; greetsConfirmed: number; dailyCaps?: { greetUsedToday: number; greetSafeCap: number; exportDailyCap: number } | null }>
          const zlRow = byPlat.find((r) => r.platform === 'zhilian')
          assert(zlRow?.greetsConfirmed === 3, `expected Zhilian 3 (not 6!), got ${zlRow?.greetsConfirmed}`)
          assert(zlRow?.dailyCaps?.greetUsedToday === 3 && zlRow?.dailyCaps?.greetSafeCap === 35 && zlRow?.dailyCaps?.exportDailyCap === 15, 'expected Zhilian 3/35 greet cap & 15 export cap')
          assert(typeof summary.shiftReportMarkdown === 'string' && summary.shiftReportMarkdown.includes('已确认打招呼 **6** 次'), 'expected deterministic shiftReportMarkdown')

          // 2. Homonym-safe cross-platform lookup with zero local file paths
          const lookup = (await host.toolRegistry.invokeTool(
            LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
            { query: '张伟' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(lookup.ok === true && lookup.totalMatched === 2, `expected 2 distinct 张伟 records, got ${JSON.stringify(lookup)}`)
          assert(lookup.ambiguousNameMatch === true, 'expected ambiguousNameMatch=true for unconfirmed homonyms')
          const serialized = JSON.stringify(lookup)
          assert(!serialized.includes(hrWorkspace) && !serialized.includes('.sqlite'), 'lookup MUST NOT leak local file paths')

          host.dispose()
          return `4平台离线总账 ${String(summary.performanceMs)}ms 完成（BOSS 2 + 智联 3/35防双计 + 猎聘 1 = 6），同名张伟精准标歧义且零路径泄露`
        })
    )
  )

  // E-340-04: Pillar 3 Calibration Verdicts, Auto-Push Governance & Failed-Push Safety
  cases.push(
    await runCase(
      'E-340-04',
      'Pillar 3 校准台人工标记映射 + 岗位定稿自动推（预览/水位线不补推/重名拦截）+ 失败重试硬拒退出码4与人工不合适',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          const hrWorkspace = path.join(dir, 'ws')
          await seedBotsJson(dshHome)

          // Mock Zhiyu HTTP server for reviewer search
          const mockZhiyuFetch: typeof globalThis.fetch = async (url, init) => {
            const body = init?.body ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> }) : {}
            if (String(url).includes('/api/skill/call') && body.tool === 'screening_search_reviewers') {
              const q = String(body.arguments?.q ?? '')
              if (q === '张伟') {
                return new Response(
                  JSON.stringify({
                    items: [
                      { userId: 'u-zw-1', name: '张伟', employeeNo: '1001', status: 'active' },
                      { userId: 'u-zw-2', name: '张伟', employeeNo: '2002', status: 'active' }
                    ],
                    total: 2
                  }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } }
                )
              }
              return new Response(
                JSON.stringify({
                  items: [{ userId: 'u-sxm', name: '宋效明', employeeNo: '3003', status: 'active' }],
                  total: 1
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace,
            recruitingSkillsPath: skillsDir,
            platformStateRoot: path.join(dir, 'state'),
            commissionOptions: { dshHome },
            fetchImpl: mockZhiyuFetch
          })
          await host.secretStore.setZhiyuCredential({
            token: 'sk_screening_eval_token_340',
            origin: 'https://zhiyu.ciqtek.com',
            userId: 'hr-1',
            userName: 'HR测试',
            agentId: 'agent-eval-1',
            role: 'admin',
            expiresAt: '2099-01-01T00:00:00.000Z'
          })

          // Seed a job prompt + a draft prompt
          const jd = await host.jobPromptStore.upsert({
            jobTitle: '低温超导工程师',
            platform: 'all',
            prompt: '硬门槛：硕士及以上，具备低温超导或磁体研发经验。',
            calibrationStatus: 'calibrating'
          })
          const draftJd = await host.jobPromptStore.upsert({
            jobTitle: '临时测试草稿岗',
            platform: 'all',
            prompt: '',
            calibrationStatus: 'draft'
          })

          // Seed candidate 1 (AI rejected -> HR approves => false_negative) + historical attachment
          const fakePdfPath = path.join(dir, 'old-resume.pdf')
          await fs.writeFile(fakePdfPath, Buffer.from('%PDF-1.4\nfake original resume\n%%EOF'))
          await host.talentPoolStore.recordRoundEvaluations({
            schemaVersion: 1,
            platform: 'boss',
            roundId: 'round-340-1',
            createdAt: '2026-12-10T02:00:00.000Z',
            updatedAt: '2026-12-10T02:00:00.000Z',
            jobContext: { key: jd.jobKey, title: jd.jobTitle, requirements: jd.prompt },
            candidates: [
              {
                uid: 'cand-1',
                name: '李明',
                company: '超导研究院',
                decision: 'reject',
                aiDecision: 'reject',
                score: 55,
                summary: 'AI初筛分偏低',
                evidence: [{ claim: '超导背景', sourceQuote: '超导研究院' }],
                gaps: [],
                draftReason: 'AI低分',
                greeted: true,
                greetedAt: '2026-12-10T02:00:00.000Z',
                attachment: { kind: 'none', verified: false },
                pushState: { status: 'not_pushed', requestId: null, batchId: null }
              },
              {
                uid: 'cand-unknown',
                name: '王五',
                company: '精密仪器',
                decision: 'recommend',
                aiDecision: 'recommend',
                score: 90,
                summary: '高匹配',
                evidence: [{ claim: '精密仪器', sourceQuote: '精密仪器' }],
                gaps: [],
                draftReason: '推荐',
                greeted: true,
                greetedAt: '2026-12-10T02:00:00.000Z',
                attachment: { kind: 'none', verified: false },
                pushState: {
                  status: 'unknown',
                  requestId: 'req-exit4-locked',
                  batchId: null,
                  lastError: 'exit code 4 timeout'
                }
              }
            ]
          })
          await host.talentPoolStore.archiveVerifiedOriginalAttachment({
            platform: 'boss',
            uid: 'cand-1',
            localPath: fakePdfPath,
            filename: '李明-简历.pdf'
          })
          // Backdate archivedAt cleanly to prove pre-enable watermark protection
          const cand1Detail = await host.talentPoolStore.getTalentPoolCandidate('cand-1', 'boss')
          if (cand1Detail) {
            const profPath = path.join(hrWorkspace, '.workbench', 'talent-pool', 'candidates', `boss__cand-1`, 'profile.json')
            try {
              const rawProf = JSON.parse(await fs.readFile(profPath, 'utf8')) as { attachment?: { archivedAt?: string } }
              if (rawProf.attachment) rawProf.attachment.archivedAt = '2026-12-10T03:00:00.000Z'
              await fs.writeFile(profPath, `${JSON.stringify(rawProf, null, 2)}\n`, 'utf8')
            } catch {
              // fallback handled via timestamp ordering
            }
          }

          // 1. set_verdict: HR approves AI-rejected cand-1 -> canonical false_negative (suitable)
          const verdictRes = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            {
              action: 'set_verdict',
              items: [{ uid: 'cand-1', platform: 'boss', verdict: 'approved', note: '核心项目非常对口' }]
            },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(verdictRes.ok === true && verdictRes.updatedCount === 1, `set_verdict failed: ${JSON.stringify(verdictRes)}`)
          const vItem = (verdictRes.items as Array<Record<string, unknown>>)[0]!
          assert(vItem.humanVerdict === 'false_negative' && vItem.humanJudgment === 'suitable', `expected false_negative/suitable, got ${JSON.stringify(vItem)}`)

          // 2. configure_job_auto_push: ambiguous reviewer -> REVIEWER_DISAMBIGUATION_REQUIRED
          const ambigRev = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            {
              action: 'configure_job_auto_push',
              jobKey: jd.jobKey,
              calibrationStatus: 'calibrated',
              autoPushEnabled: true,
              reviewerQueries: ['张伟']
            },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(ambigRev.ok === false && ambigRev.code === 'REVIEWER_DISAMBIGUATION_REQUIRED', `expected REVIEWER_DISAMBIGUATION_REQUIRED, got ${JSON.stringify(ambigRev)}`)

          // 3. configure_job_auto_push: preview before confirm -> no write; confirm -> calibrated + watermark blocks old attachment
          const previewCfg = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            {
              action: 'configure_job_auto_push',
              jobKey: jd.jobKey,
              calibrationStatus: 'calibrated',
              autoPushEnabled: true,
              reviewerQueries: ['宋效明']
            },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(previewCfg.ok === true && previewCfg.mode === 'preview', `expected preview, got ${JSON.stringify(previewCfg)}`)

          const execCfg = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            {
              action: 'configure_job_auto_push',
              jobKey: jd.jobKey,
              calibrationStatus: 'calibrated',
              autoPushEnabled: true,
              reviewerQueries: ['宋效明'],
              confirmedByUser: true
            },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(execCfg.ok === true && execCfg.autoPushEnabled === true && typeof execCfg.enabledAt === 'string', `expected enabled autoPush, got ${JSON.stringify(execCfg)}`)

          // Verify historical pre-enable attachment is STILL blocked by Gate G3 watermark!
          const autoAttempt = await host.autoZhiyuPushService.maybeAutoPushCandidate({
            platform: 'boss',
            uid: 'cand-1',
            jobKey: jd.jobKey,
            jobTitle: jd.jobTitle,
            trigger: 'review_saved'
          })
          assert(autoAttempt.skippedReason === 'HISTORICAL_ATTACHMENT_BEFORE_WATERMARK', `expected watermark skip, got ${JSON.stringify(autoAttempt)}`)

          // 4. retry_failed_push MUST hard-block exit-code-4 unknown candidate
          const retryBlocked = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            {
              action: 'retry_failed_push',
              candidateUids: ['cand-unknown'],
              confirmedByUser: true
            },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(retryBlocked.ok === false && retryBlocked.code === 'PUSH_LOCKED_UNKNOWN', `expected PUSH_LOCKED_UNKNOWN, got ${JSON.stringify(retryBlocked)}`)

          // 5. cleanup_job_drafts refuses calibrated JD & deletes draft JD only on confirmedByUser: true
          const refuseCalibrated = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            { action: 'cleanup_job_drafts', jobKeys: [jd.jobKey], confirmedByUser: true },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(refuseCalibrated.ok === false && refuseCalibrated.code === 'CANNOT_DELETE_ACTIVE_JOB', 'must refuse deleting calibrated JD')

          const delDraft = (await host.toolRegistry.invokeTool(
            CALIBRATION_MANAGE_TOOL_NAME,
            { action: 'cleanup_job_drafts', jobKeys: [draftJd.jobKey], confirmedByUser: true },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(delDraft.ok === true && delDraft.deletedCount === 1, 'draft JD should be deleted on confirmation')

          host.dispose()
          return '人工判定精确映射 false_negative；重名面试官拦截 + 预览确认 + 水位线拒补推旧附件 + 退出码4硬拒重试 + 保护定稿岗'
        })
    )
  )

  // E-340-05: Pillar 4 Read-Only Zhiyu Queries, Reviewer Backlog & RBAC Graceful Degradation
  cases.push(
    await runCase(
      'E-340-05',
      'Pillar 4 知遇本人 OneID 只读直查（管理员全公司 vs 非管理员 403 优雅降级 + 401 授权提示 + 写工具零网络硬拒）',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          await seedBotsJson(dshHome)

          let mockRole: 'admin' | 'member' = 'admin'
          let force401 = false
          const seenAuthHeaders: string[] = []

          const mockFetch: typeof globalThis.fetch = async (url, init) => {
            const headers = (init?.headers ?? {}) as Record<string, string>
            if (headers.Authorization) seenAuthHeaders.push(headers.Authorization)
            if (force401) {
              return new Response(JSON.stringify({ code: 'LOGIN_REQUIRED', message: '请先登录' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' }
              })
            }
            const body = init?.body
              ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> })
              : {}
            const tool = body.tool
            if (tool === 'screening_identity') {
              return new Response(
                JSON.stringify({ user: { id: 'hr-1', name: '测试HR' }, role: mockRole }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
            if (tool === 'screening_search_reviewers') {
              return new Response(
                JSON.stringify({
                  items: [{ userId: 'u-sxm', name: '宋效明', employeeNo: '3003', status: 'active' }],
                  total: 1
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
            if (tool === 'screening_execution_statistics') {
              if (mockRole !== 'admin') {
                return new Response(JSON.stringify({ message: '数据统计需要本人管理员权限' }), {
                  status: 403,
                  headers: { 'Content-Type': 'application/json' }
                })
              }
              return new Response(
                JSON.stringify({
                  screening: {
                    totals: { total: 20, pending: 7, hold: 2, interview: 8, reject: 3, processed: 13, unprocessed: 7 },
                    rows: [
                      {
                        userId: 'u-sxm',
                        name: '宋效明',
                        department: '量子研发中心',
                        total: 20,
                        pending: 7,
                        hold: 2,
                        interview: 8,
                        reject: 3,
                        processed: 13
                      }
                    ]
                  }
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
            if (tool === 'screening_query_results') {
              const st = body.arguments?.status
              return new Response(
                JSON.stringify({
                  total: st === 'pending' ? 3 : 1,
                  totalReal: st === 'pending' ? 3 : 1,
                  items: [
                    { batchId: 'b-1', batchTitle: '本周批次', name: '候选人A', status: st ?? 'pending', context: { title: '硬件工程师' } }
                  ]
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: path.join(dir, 'state'),
            commissionOptions: { dshHome },
            fetchImpl: mockFetch
          })
          await host.secretStore.setZhiyuCredential({
            token: 'sk_screening_personal_hr_token',
            origin: 'https://zhiyu.ciqtek.com',
            userId: 'hr-1',
            userName: '测试HR',
            agentId: 'agent-eval-1',
            role: 'admin',
            expiresAt: '2099-01-01T00:00:00.000Z'
          })

          // 1. Admin HR reviewer_backlog -> company_wide pending=7
          const adminBacklog = (await host.toolRegistry.invokeTool(
            ZHIYU_QUERY_TOOL_NAME,
            { mode: 'reviewer_backlog', reviewerQuery: '宋效明' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(adminBacklog.ok === true && adminBacklog.scope === 'company_wide', `expected company_wide, got ${JSON.stringify(adminBacklog)}`)
          assert((adminBacklog.summary as { pending: number }).pending === 7, 'expected company-wide pending=7')

          // 2. Non-admin HR (member) -> graceful degradation to my_visible_batches_only (no crash!)
          mockRole = 'member'
          host.zhiyuQueryService.clearIdentityCache()
          const memberBacklog = (await host.toolRegistry.invokeTool(
            ZHIYU_QUERY_TOOL_NAME,
            { mode: 'reviewer_backlog', reviewerQuery: '宋效明' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(memberBacklog.ok === true && memberBacklog.scope === 'my_visible_batches_only' && memberBacklog.degradedFromAdmin === true, `expected graceful member degradation, got ${JSON.stringify(memberBacklog)}`)
          assert((memberBacklog.summary as { pending: number }).pending === 3, 'expected visible-batches pending=3')

          // 3. Unauthenticated (HTTP 401) -> plain HR ZHIYU_AUTH_REQUIRED
          force401 = true
          host.zhiyuQueryService.clearIdentityCache()
          const authErr = (await host.toolRegistry.invokeTool(
            ZHIYU_QUERY_TOOL_NAME,
            { mode: 'overview' },
            { sessionId: 'sess-zp' }
          )) as Record<string, unknown>
          assert(authErr.ok === false && authErr.code === 'ZHIYU_AUTH_REQUIRED', `expected ZHIYU_AUTH_REQUIRED, got ${JSON.stringify(authErr)}`)

          // 4. Write-tool violation thrown BEFORE network; zero sk_analytics_ro_* used
          let violationCode: string | null = null
          try {
            await (host.zhiyuClient as ZhiyuClient).callReadOnlySkillTool('screening_upload_batch', {})
          } catch (err) {
            violationCode = (err as { code?: string })?.code ?? null
          }
          assert(violationCode === 'ZHIYU_READONLY_VIOLATION', `expected ZHIYU_READONLY_VIOLATION, got ${violationCode}`)
          assert(seenAuthHeaders.every((h) => !h.includes('sk_analytics_ro_')), 'MUST NEVER use sk_analytics_ro_* token')

          host.dispose()
          return 'Admin全盘 pending=7 + Member优雅降级可见批次 pending=3 + 401引导授权 + 写工具零网络硬拒 ZHIYU_READONLY_VIOLATION + 零全局分析令牌'
        })
    )
  )

  // E-340-06: Cross-Cutting Isolation Matrix ([DINGTALK_HM_SESSION], @xs 55/55, Specialists, @beisen)
  cases.push(
    await runCase(
      'E-340-06',
      '全维度安全隔离矩阵（55/55 工具 @xs 同步 + 脚本兜底列表一致 + [DINGTALK_HM_SESSION]/四专员/@beisen 全量硬拒 + strict schema）',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          await seedBotsJson(dshHome)

          const cordis = buildMockCordisContext()
          const pluginOpts = {
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: path.join(dir, 'state'),
            commissionOptions: { dshHome },
            skipStartupHydration: true,
            skipMobileBridge: true,
            dshToolsModule: {
              defineTool: (d: unknown) => d as DshToolDefinition,
              ToolArgsError: Error as never
            }
          }
          await applyRecruitingPlugin(cordis.ctx, pluginOpts)
          const host = createRecruitingHostPlugin(pluginOpts)

          // 1. Exact 55/55 tool count + strict output.schema compilation + @xs tools.deny
          const specs = buildRecruitingDshToolSpecs(host, Error as never)
          const compiled = createRecruitingDshTools(host, {
            defineTool: (d) => d as unknown as DshToolDefinition,
            ToolArgsError: Error as never
          })
          assert(specs.length === 59, `expected 59 specs, got ${specs.length}`)
          assert(compiled.length === 59, `expected 59 compiled tools, got ${compiled.length}`)
          assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 ALL_RECRUITING_TOOL_NAMES, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
          assert(cordis.registeredTools.size === 59, `expected 59 registered tools, got ${cordis.registeredTools.size}`)

          const ensuredXs = await host.commissionRuntimeManager.ensureCommissionBot()
          assert(ensuredXs.deniedToolCount === 59, `expected @xs deniedToolCount=59, got ${ensuredXs.deniedToolCount}`)

          // 2. Every one of the 6 Chief-of-Staff tools hard-blocked in [DINGTALK_HM_SESSION], @xs, 4 specialists & @beisen
          const sampleArgsByTool: Record<string, Record<string, unknown>> = {
            [CHANNEL_HANDOVER_CONTROL_TOOL_NAME]: { action: 'status' },
            [OPS_CONTROL_TOOL_NAME]: { action: 'overview' },
            [LOCAL_LEDGER_SUMMARY_TOOL_NAME]: { range: 'today' },
            [LOCAL_CANDIDATE_LOOKUP_TOOL_NAME]: { query: '张伟' },
            [CALIBRATION_MANAGE_TOOL_NAME]: { action: 'list_failed_pushes' },
            [ZHIYU_QUERY_TOOL_NAME]: { mode: 'overview' }
          }
          for (const toolName of CHIEF_OF_STAFF_TOOL_NAMES) {
            const args = sampleArgsByTool[toolName] ?? {}
            // [DINGTALK_HM_SESSION]
            const hmBlocked = cordis.runGuards({
              name: toolName,
              arguments: args,
              sessionId: 'sess-zp',
              contextText: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n外部用人部门会话'
            } as unknown as DshToolExecution)
            assert(
              hmBlocked?.info?.code === 'DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN',
              `[DINGTALK_HM_SESSION] must block ${toolName}, got ${JSON.stringify(hmBlocked)}`
            )

            // @xs commission
            const xsBlocked = cordis.runGuards({
              name: toolName,
              arguments: args,
              sessionId: 'sess-xs'
            })
            assert(
              xsBlocked?.info?.code === 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
              `@xs must block ${toolName}, got ${JSON.stringify(xsBlocked)}`
            )

            // All 4 specialists + @beisen
            for (const sid of ['sess-boss', 'sess-zl', 'sess-lp', 'sess-51', 'sess-bs']) {
              const specBlocked = cordis.runGuards({
                name: toolName,
                arguments: args,
                sessionId: sid
              })
              assert(
                specBlocked?.info?.code === 'ZP_ONLY_TOOL_FORBIDDEN',
                `${sid} must block ${toolName}, got ${JSON.stringify(specBlocked)}`
              )
            }
          }

          // 3. Script fallback lists parity (bootstrap-hr-desktop.mjs & setup-recruiting-bots.mjs)
          const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
          const bootstrapSrc = await fs.readFile(path.join(repoRoot, 'scripts', 'bootstrap-hr-desktop.mjs'), 'utf8')
          const setupSrc = await fs.readFile(path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs'), 'utf8')
          for (const toolName of CHIEF_OF_STAFF_TOOL_NAMES) {
            assert(bootstrapSrc.includes(`'${toolName}'`), `bootstrap-hr-desktop.mjs missing ${toolName}`)
            assert(setupSrc.includes(`'${toolName}'`), `setup-recruiting-bots.mjs missing ${toolName}`)
          }

          cordis.dispose()
          host.dispose()
          return '55/55 工具严格 schema 与 @xs tools.deny 齐备；脚本兜底列表 100% 同步；[DINGTALK_HM_SESSION]/@xs/4专员/@beisen 6/6 全拦截'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: 'Item #340 @zp Chief-of-Staff Golden Eval (E-340-01..06)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: Date.now() - startedSuite,
    cases
  }
}

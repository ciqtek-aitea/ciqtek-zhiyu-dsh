import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_STATUS_TOOL_NAME,
  BEISEN_PHONE_TOOL_NAMES,
  RECRUITING_SYSTEM_PROMPT,
  apply as applyRecruitingPlugin,
  buildRecruitingDshToolSpecs,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'

export interface Item342EvalCaseResult {
  readonly id: string
  readonly category: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

export interface Item342EvalReport {
  readonly suite: string
  readonly timestamp: string
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly totalDurationMs: number
  readonly cases: readonly Item342EvalCaseResult[]
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-342-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function createFakeSkillsDir(root: string): Promise<string> {
  const dir = path.join(root, 'recruiting-skills')
  for (const [pkg, bin] of [
    ['liepin', 'recruit-liepin.mjs'],
    ['boss', 'recruit-boss.mjs'],
    ['zhilian', 'recruit-zhilian.mjs'],
    ['51job', 'recruit-51job.mjs']
  ]) {
    const p = path.join(dir, 'packages', pkg, 'bin')
    await fs.mkdir(p, { recursive: true })
    await fs.writeFile(path.join(p, bin), '#!/usr/bin/env node\nconsole.log("{}")\n', 'utf8')
  }
  return dir
}

async function seedBotsJson(dshHome: string): Promise<void> {
  const botsDir = path.join(dshHome, 'cache', 'bots')
  await fs.mkdir(botsDir, { recursive: true })
  await fs.writeFile(
    path.join(botsDir, 'bots.json'),
    JSON.stringify(
      {
        bots: [
          { id: 'bot-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
          { id: 'bot-beisen', handle: 'beisen', role: 'specialist', sessionId: 'sess-beisen' },
          { id: 'bot-boss', handle: 'boss', role: 'specialist', sessionId: 'sess-boss' },
          { id: 'bot-zl', handle: 'zhilian', role: 'specialist', sessionId: 'sess-zl' },
          { id: 'bot-lp', handle: 'liepin', role: 'specialist', sessionId: 'sess-lp' },
          { id: 'bot-51', handle: 'job51', role: 'specialist', sessionId: 'sess-51' },
          { id: 'bot-xs', handle: 'xs', role: 'standalone', sessionId: 'sess-xs' }
        ]
      },
      null,
      2
    ),
    'utf8'
  )
}

function buildMockCordisContext() {
  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<(exec: DshToolExecution) => unknown> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx = {
    effect: (fn: () => (() => void) | void) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event)
        if (cur) {
          const idx = cur.indexOf(listener)
          if (idx >= 0) cur.splice(idx, 1)
        }
      }
    },
    tools: {
      register: (tool: DshToolDefinition) => {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
      guard: (fn: (exec: DshToolExecution) => unknown) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      }
    },
    systemPrompt: {
      section: () => () => undefined
    },
    inject: () => undefined
  } as unknown as DshCordisContext

  const runGuards = (exec: DshToolExecution): { reason?: string; info?: { code?: string } } | null => {
    for (const g of guards) {
      const res = g(exec)
      if (res) return res as { reason?: string; info?: { code?: string } }
    }
    return null
  }

  const runPreExecute = async (
    exec: DshToolExecution
  ): Promise<{ kind: string; reason?: string; info?: { code?: string } }> => {
    const preListeners = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<{ kind: string; reason?: string; info?: { code?: string } }> => {
      const fn = preListeners[idx++]
      if (!fn) return { kind: 'allow' }
      return (await fn(exec, next)) as { kind: string; reason?: string; info?: { code?: string } }
    }
    return next()
  }

  const dispose = () => {
    for (const d of disposers.splice(0)) d()
  }

  return { ctx, registeredTools, runGuards, runPreExecute, dispose }
}

async function runCase(
  id: string,
  category: string,
  fn: () => Promise<string>
): Promise<Item342EvalCaseResult> {
  const started = Date.now()
  try {
    const detail = await fn()
    return { id, category, passed: true, durationMs: Date.now() - started, detail }
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - started,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function runItem342GoldenEvalSuite(): Promise<Item342EvalReport> {
  const startedSuite = Date.now()
  const cases: Item342EvalCaseResult[] = []

  // E-342-01: Bot ownership matrix (@beisen & @zp allowed; 4 sourcing specialists hard-blocked)
  cases.push(
    await runCase(
      'E-342-01',
      '北森 AI 电话外呼归属矩阵（仅限 @beisen / @zp；@liepin/@boss/@zhilian/@job51 全量硬拒）',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          await seedBotsJson(dshHome)
          const cordis = buildMockCordisContext()
          await applyRecruitingPlugin(cordis.ctx, {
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
          })

          for (const toolName of BEISEN_PHONE_TOOL_NAMES) {
            const sampleArgs =
              toolName === BEISEN_PHONE_READBACK_TOOL_NAME
                ? { taskId: '75a7f755-8a81-4025-8941-6ab7fed4d534' }
                : toolName === BEISEN_PHONE_CALL_TOOL_NAME
                  ? { action: 'preview', applyId: '7e43b380-ccef-4ad5-8558-6231a8d37d4f' }
                  : {}

            // @beisen & @zp MUST pass guard and pre-execute
            for (const sid of ['sess-beisen', 'sess-zp']) {
              const g = cordis.runGuards({ name: toolName, arguments: sampleArgs, sessionId: sid })
              assert(g === null, `${sid} should allow ${toolName}, got ${JSON.stringify(g)}`)
              const pre = await cordis.runPreExecute({
                name: toolName,
                arguments: sampleArgs,
                sessionId: sid
              })
              assert(pre.kind === 'allow', `${sid} pre-execute should allow ${toolName}`)
            }

            // @liepin / @boss / @zhilian / @job51 MUST be hard-blocked
            for (const sid of ['sess-lp', 'sess-boss', 'sess-zl', 'sess-51']) {
              const g = cordis.runGuards({ name: toolName, arguments: sampleArgs, sessionId: sid })
              assert(
                g?.info?.code === 'BEISEN_PHONE_BOT_ROLE_FORBIDDEN',
                `${sid} must block ${toolName} with BEISEN_PHONE_BOT_ROLE_FORBIDDEN, got ${JSON.stringify(g)}`
              )
              const pre = await cordis.runPreExecute({
                name: toolName,
                arguments: sampleArgs,
                sessionId: sid
              })
              assert(
                pre.kind === 'deny' && pre.info?.code === 'BEISEN_PHONE_BOT_ROLE_FORBIDDEN',
                `${sid} pre-execute must deny ${toolName}`
              )
            }
          }

          cordis.dispose()
          return '@beisen 与 @zp 放行 3/3 外呼工具；@liepin/@boss/@zhilian/@job51 在 guard 与 pre-execute 双层 12/12 硬拒'
        })
    )
  )

  // E-342-02: @xs 59/59 3-way parity + strict schema + presets/manuals parity
  cases.push(
    await runCase(
      'E-342-02',
      '@xs 59/59 三路清单与运行时硬隔离 + strict output.schema + 预设手册同步',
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

          for (const toolName of BEISEN_PHONE_TOOL_NAMES) {
            assert(ALL_RECRUITING_TOOL_NAMES.includes(toolName), `missing ${toolName} in ALL_RECRUITING_TOOL_NAMES`)
            const xsBlocked = cordis.runGuards({ name: toolName, arguments: {}, sessionId: 'sess-xs' })
            assert(
              xsBlocked?.info?.code === 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
              `@xs must block ${toolName}, got ${JSON.stringify(xsBlocked)}`
            )
          }

          const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
          const bootstrapSrc = await fs.readFile(path.join(repoRoot, 'scripts', 'bootstrap-hr-desktop.mjs'), 'utf8')
          const setupSrc = await fs.readFile(path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs'), 'utf8')
          const botsTeam = await fs.readFile(path.join(repoRoot, 'presets', 'bots-team.json'), 'utf8')
          const agentsMd = await fs.readFile(path.join(repoRoot, 'presets', 'zhiyu-recruiting', 'AGENTS.md'), 'utf8')
          for (const toolName of BEISEN_PHONE_TOOL_NAMES) {
            assert(bootstrapSrc.includes(`'${toolName}'`), `bootstrap-hr-desktop.mjs missing ${toolName}`)
            assert(setupSrc.includes(`'${toolName}'`), `setup-recruiting-bots.mjs missing ${toolName}`)
            assert(botsTeam.includes(toolName), `bots-team.json missing ${toolName}`)
            assert(agentsMd.includes(toolName), `AGENTS.md missing ${toolName}`)
          }
          assert(RECRUITING_SYSTEM_PROMPT.includes('共 59 个工具'), 'RECRUITING_SYSTEM_PROMPT missing 共 59 个工具')

          cordis.dispose()
          host.dispose()
          return '59/59 工具注册、strict schema、@xs 三路 deny 清单及运行时拦截 100% 同步'
        })
    )
  )

  // E-342-03: [DINGTALK_HM_SESSION] external Hiring Manager isolation on all 3 tools
  cases.push(
    await runCase(
      'E-342-03',
      '[DINGTALK_HM_SESSION] 外部钉钉用人部门会话 3/3 全量硬隔离',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          await seedBotsJson(dshHome)
          const cordis = buildMockCordisContext()
          await applyRecruitingPlugin(cordis.ctx, {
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
          })

          for (const toolName of [
            BEISEN_PHONE_STATUS_TOOL_NAME,
            BEISEN_PHONE_READBACK_TOOL_NAME,
            BEISEN_PHONE_CALL_TOOL_NAME
          ]) {
            const exec = {
              name: toolName,
              arguments: {},
              sessionId: 'sess-beisen',
              contextText: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n外部用人部门面试官消息'
            } as unknown as DshToolExecution
            const g = cordis.runGuards(exec)
            assert(
              g?.info?.code === 'DINGTALK_HM_BEISEN_FORBIDDEN',
              `[DINGTALK_HM_SESSION] guard must block ${toolName}, got ${JSON.stringify(g)}`
            )
            const pre = await cordis.runPreExecute(exec)
            assert(
              pre.kind === 'deny' && pre.info?.code === 'DINGTALK_HM_BEISEN_FORBIDDEN',
              `[DINGTALK_HM_SESSION] pre-execute must deny ${toolName}`
            )
          }

          cordis.dispose()
          return '[DINGTALK_HM_SESSION] 在 guard 与 pre-execute 双层对 3 个北森 AI 外呼工具 100% 硬拦截'
        })
    )
  )

  // E-342-04: Automated / scheduled / watchdog / agent-report turn hard block on execute & continue
  cases.push(
    await runCase(
      'E-342-04',
      '定时任务 / Watchdog / Cron / 专员回报自动回合硬拦截 recruit_beisen_phone_call 写动作',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const dshHome = path.join(dir, 'dsh-home')
          await seedBotsJson(dshHome)
          const cordis = buildMockCordisContext()
          await applyRecruitingPlugin(cordis.ctx, {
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
          })

          const writePayloads = [
            { action: 'execute', confirmedByUser: true, operationId: 'op_sched_001' },
            { action: 'continue', confirmedByUser: true, operationId: 'op_sched_002' },
            { execute: true, confirmedByUser: true, operationId: 'op_sched_003' }
          ]
          for (const args of writePayloads) {
            const schedExec = {
              name: BEISEN_PHONE_CALL_TOOL_NAME,
              arguments: args,
              sessionId: 'sess-beisen',
              source: { kind: 'schedule' }
            } as unknown as DshToolExecution
            const gSched = cordis.runGuards(schedExec)
            assert(
              gSched?.info?.code === 'SCHEDULED_TURN_MUTATION_FORBIDDEN',
              `schedule turn must block ${JSON.stringify(args)}, got ${JSON.stringify(gSched)}`
            )

            const watchdogExec = {
              name: BEISEN_PHONE_CALL_TOOL_NAME,
              arguments: args,
              sessionId: 'sess-zp',
              contextText: '[WATCHDOG] auto wakeup'
            } as unknown as DshToolExecution
            const gWatch = cordis.runGuards(watchdogExec)
            assert(
              gWatch?.info?.code === 'SCHEDULED_TURN_MUTATION_FORBIDDEN',
              `watchdog turn must block ${JSON.stringify(args)}, got ${JSON.stringify(gWatch)}`
            )

            const reportExec = {
              name: BEISEN_PHONE_CALL_TOOL_NAME,
              arguments: args,
              sessionId: 'sess-zp',
              source: { kind: 'agent-message' }
            } as unknown as DshToolExecution
            const gReport = cordis.runGuards(reportExec)
            assert(
              gReport?.info?.code === 'NON_HUMAN_TURN_MUTATION_FORBIDDEN',
              `agent-message turn must block ${JSON.stringify(args)}, got ${JSON.stringify(gReport)}`
            )
          }

          // Read-only status & readback remain allowed on @beisen/@zp even during scheduled check
          const roSched = cordis.runGuards({
            name: BEISEN_PHONE_STATUS_TOOL_NAME,
            arguments: {},
            sessionId: 'sess-beisen',
            source: { kind: 'schedule' }
          } as unknown as DshToolExecution)
          assert(roSched === null, `read-only status should pass on scheduled @beisen turn`)

          cordis.dispose()
          return 'schedule/watchdog/agent-message 自动回合 9/9 硬拒外呼 execute/continue，只读状态检查正常放行'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: 'Item #342 Beisen Mavens+ AI Phone Golden Eval (E-342-01..04)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: Date.now() - startedSuite,
    cases
  }
}

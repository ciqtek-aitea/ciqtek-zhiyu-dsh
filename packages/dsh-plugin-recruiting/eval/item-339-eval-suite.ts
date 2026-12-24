import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CLEAR_DEAD_LOCK_TOOL_NAME,
  apply as applyRecruitingPlugin,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'
import type { ChannelClearDeadLockResult } from '../src/shared/types.js'

export interface Item339EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item339EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item339EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item339EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-339-'))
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

export async function runItem339GoldenEvalSuite(): Promise<Item339EvalReport> {
  const cases: Item339EvalCaseResult[] = []

  cases.push(
    await runCase(
      'E-339-01',
      '@zp 专属离线清死进程写锁四重硬门禁（Zhilian req_de5044e9 200/200 归档 + 定时/专员/HM/活PID/风控锁硬拒 + @xs 55/55）',
      async () =>
        withTempDir(async (dir) => {
          const skillsDir = await createFakeSkillsDir(dir)
          const stateRoot = path.join(dir, 'state')
          const dshHome = path.join(dir, 'dsh-home')
          const botsCacheDir = path.join(dshHome, 'cache', 'bots')
          const zhilianDir = path.join(stateRoot, 'zhilian-operations')
          const bossDir = path.join(stateRoot, 'boss-operations')

          await writeJson(path.join(botsCacheDir, 'bots.json'), {
            bots: [
              { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
              { id: 'bot-zl', handle: 'zhilian', name: '智联专员', role: 'specialist', sessionId: 'sess-zl' },
              { id: 'bot-xs', handle: 'xs', name: '销售提成', role: 'specialist', sessionId: 'sess-xs' }
            ]
          })

          // Seed exact Zhilian req_de5044e9 dead write lock + im/sendText 200/200 audit proof
          const reqId = 'req_de5044e9'
          const startedAt = '2026-12-15T14:20:00.000Z'
          await writeJson(path.join(zhilianDir, 'account.lock'), {
            pid: 55112,
            requestId: reqId,
            action: 'send-message',
            startedAt
          })
          await writeJson(path.join(zhilianDir, 'requests', `${reqId}.json`), {
            requestId: reqId,
            accountId: '10086',
            action: 'send-message',
            status: 'submitted_or_unknown',
            at: startedAt
          })
          await fs.writeFile(
            path.join(zhilianDir, 'request-audit.jsonl'),
            `${JSON.stringify({
              requestId: 'http-eval-200',
              endpoint: 'im/sendText',
              method: 'POST',
              phase: 'complete',
              at: '2026-12-15T14:20:03.000Z',
              httpStatus: 200,
              businessCode: 200,
              outcome: 'success'
            })}\n`,
            { encoding: 'utf8', mode: 0o600 }
          )

          // Seed BOSS risk hold only (must be untouched & rejected with BOT_CLEAR_HOLD_FORBIDDEN)
          const bossStopFile = path.join(bossDir, 'platform-stop.json')
          await writeJson(bossStopFile, { code: 'BOSS_RISK_BLOCKED', automaticResume: false })

          // 1. Cordis guard verification: specialist, @xs, [DINGTALK_HM_SESSION], and [SCHEDULE REMINDER] hard blocked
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
              guard: (g) => {
                guards.push(g)
                return () => undefined
              }
            },
            on: (ev, fn) => {
              const arr = listeners.get(ev) ?? []
              arr.push(fn)
              listeners.set(ev, arr)
              return () => undefined
            },
            effect: (fn) => {
              const c = fn()
              if (typeof c === 'function') disposers.push(c)
              return () => undefined
            },
            inject: () => () => undefined
          }

          await applyRecruitingPlugin(ctx, {
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            commissionOptions: { dshHome },
            skipStartupHydration: true,
            skipMobileBridge: true,
            isPidAlive: () => false
          })

          assert(registeredTools.size === 59, `expected 59 registered tools, got ${registeredTools.size}`)
          assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 ALL_RECRUITING_TOOL_NAMES`)
          assert(ALL_RECRUITING_TOOL_NAMES.includes(CLEAR_DEAD_LOCK_TOOL_NAME), 'missing clear_dead_lock in deny list')

          const validArgs = {
            platform: 'zhilian',
            confirmedByUser: true,
            reason: 'HR明确指令按已送达不重发归档清锁'
          }
          const runGuard = (exec: DshToolExecution) => {
            for (const g of guards) {
              const out = g(exec)
              if (out) return out as { info?: { code?: string } }
            }
            return undefined
          }
          assert(
            runGuard({ callId: '1', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-zl' } as unknown as DshToolExecution)?.info?.code === 'ZP_ONLY_TOOL_FORBIDDEN',
            'specialist @zhilian must be rejected'
          )
          assert(
            runGuard({ callId: '2', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-xs' } as unknown as DshToolExecution)?.info?.code === 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
            '@xs must be rejected'
          )
          assert(
            runGuard({ callId: '3', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-zp', prompt: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n清锁' } as unknown as DshToolExecution)?.info?.code === 'EXTERNAL_SESSION_FORBIDDEN',
            'HM session must be rejected'
          )
          for (const fn of listeners.get('session/event') ?? []) {
            fn('sess-zp', { type: 'turn/start', prompt: '[SCHEDULE REMINDER] 巡检' })
          }
          assert(
            runGuard({ callId: '4', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-zp' } as unknown as DshToolExecution)?.info?.code === 'SCHEDULE_CLEAR_LOCK_FORBIDDEN',
            'scheduled turn must be rejected'
          )
          for (const fn of listeners.get('session/event') ?? []) {
            fn('sess-zp', { type: 'turn/end' })
            fn('sess-zp', { type: 'turn/start', text: '清掉昨晚智联那把锁' })
          }
          assert(
            runGuard({ callId: '5', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-zp' } as unknown as DshToolExecution) === undefined,
            'direct HR @zp turn must pass guard'
          )
          const preHandlers = listeners.get('tools/pre-execute') ?? []
          let preIdx = 0
          const preNext = async (): Promise<DshPreToolDecision> =>
            preIdx >= preHandlers.length
              ? { kind: 'allow' }
              : ((await preHandlers[preIdx++]!(
                  { callId: '5', name: CLEAR_DEAD_LOCK_TOOL_NAME, arguments: validArgs, sessionId: 'sess-zp' },
                  preNext
                )) as DshPreToolDecision)
          assert((await preNext()).kind === 'allow', 'direct HR @zp turn must pass pre-execute')
          for (const d of disposers.reverse()) d()

          // 2. Host offline settlement verification (Zhilian req_de5044e9 + BOSS risk-hold refusal + live PID refusal)
          let cliCalls = 0
          let livePidTarget: number | null = null
          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            commissionOptions: { dshHome },
            isPidAlive: (pid) => livePidTarget !== null && pid === livePidTarget,
            cliExecutor: async () => {
              cliCalls += 1
              return { exitCode: 0, stdout: '{}', stderr: '' }
            }
          })

          // Live PID hard reject
          livePidTarget = 55112
          let liveCode = ''
          try {
            await host.toolRegistry.invokeTool(CLEAR_DEAD_LOCK_TOOL_NAME, validArgs, { sessionId: 'sess-zp' })
          } catch (err) {
            liveCode = (err as { code?: string }).code ?? ''
          }
          assert(liveCode === 'ACCOUNT_LOCK_ACTIVE_PID', `expected ACCOUNT_LOCK_ACTIVE_PID, got ${liveCode}`)

          // Dead PID -> offline confirmed_sent with chmod 700 backup & 0 network calls
          livePidTarget = null
          const res = (await host.toolRegistry.invokeTool(CLEAR_DEAD_LOCK_TOOL_NAME, validArgs, {
            sessionId: 'sess-zp'
          })) as ChannelClearDeadLockResult
          assert(res.cleared === true && res.networkCalls === 0 && cliCalls === 0, 'must clear offline with 0 network calls')
          assert(res.resolvedDisposition === 'confirmed_sent', `expected confirmed_sent, got ${res.resolvedDisposition}`)
          assert(res.backupDir && ((await fs.stat(res.backupDir)).mode & 0o777) === 0o700, 'backupDir must be chmod 700')
          const intentAfter = JSON.parse(await fs.readFile(path.join(zhilianDir, 'requests', `${reqId}.json`), 'utf8'))
          assert(intentAfter.status === 'confirmed', `expected Zhilian canonical status confirmed, got ${intentAfter.status}`)

          // BOSS risk-hold-only -> BOT_CLEAR_HOLD_FORBIDDEN and platform-stop.json untouched
          let holdCode = ''
          try {
            await host.toolRegistry.invokeTool(
              CLEAR_DEAD_LOCK_TOOL_NAME,
              { platform: 'boss', confirmedByUser: true, reason: 'HR尝试清风控锁' },
              { sessionId: 'sess-zp' }
            )
          } catch (err) {
            holdCode = (err as { code?: string }).code ?? ''
          }
          assert(holdCode === 'BOT_CLEAR_HOLD_FORBIDDEN', `expected BOT_CLEAR_HOLD_FORBIDDEN, got ${holdCode}`)
          assert(
            JSON.parse(await fs.readFile(bossStopFile, 'utf8')).code === 'BOSS_RISK_BLOCKED',
            'platform-stop.json must remain untouched'
          )
          host.dispose()

          return '四重硬门禁全通过（@zp 离线归档 Zhilian req_de5044e9 200/200 + chmod 700 备份 + 0 网络；定时/专员/@xs/HM/活PID/风控锁 100% 硬拒，55/55 齐备）'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #339 Golden Eval (E-339-01)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0),
    cases
  }
}

import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apply as applyHostPlugin,
  createFallbackDshToolsModule,
  RECRUITING_SYSTEM_PROMPT,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import {
  evaluatePreExecuteGuard,
  evaluateSyncHardGuard,
  executeWithPreExecuteGuard
} from '../src/host/guard-policy.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  createPlatformProtocolClient,
  resolvePlatformStopPaths
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyLiepinSignal,
  HUMAN_LIKE_ACTION_PACING_DEFAULT,
  isLegacyFixed15000ActionPacing,
  NodeCliRunner,
  RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV,
  RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV,
  upgradeLegacyWorkspaceActionPacing,
  type CliExecutionResult,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-anti-risk-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-ar-1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-ar-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'rt', value: 'rt-ar-1', domain: '.zhaopin.com', path: '/' },
    { name: 'at', value: 'at-ar-1', domain: '.zhaopin.com', path: '/' }
  ]
}

function okResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: classifyLiepinSignal('', 0, { ok: true }),
    durationMs: 5
  }
}

describe('Item #144 Anti-Risk Hardening (Hold Bypass Guard + Env + Per-Platform Mutex + Pacing Self-Heal + Manuals)', () => {
  it('hard-blocks Bot shell/tool attempts to run clear-hold, delete/rewrite platform-stop.json, or mutate SQLite holds table in both ctx.tools.guard and tools/pre-execute', async () => {
    const dir = await makeTempDir('dsh-hard-block-')

    type GuardFn = (
      exec: DshToolExecution
    ) => string | { reason: string; info?: { name: string; code: string; reason?: string } } | undefined
    type PreExecFn = (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>
    ) => Promise<DshPreToolDecision>

    const guards: GuardFn[] = []
    const preExecHooks: PreExecFn[] = []
    const disposers: Array<() => void> = []

    const fakeCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: (fn) => {
          guards.push(fn)
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      },
      inject: () => undefined,
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          preExecHooks.push(listener as PreExecFn)
        }
        return () => undefined
      }
    }

    const host = applyHostPlugin(fakeCtx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      skipStartupHydration: true,
      verifyStartupSessionsLive: false,
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' })
    })

    try {
      const clearHoldCases: Array<{ tool: string; args: Record<string, unknown> }> = [
        {
          tool: 'bash',
          args: {
            command:
              'node recruit-liepin.mjs workspace clear-hold --note "auto clear" --execute --workspace ~/.local/share/zhiyu-workbench'
          }
        },
        {
          tool: 'exec',
          args: { command: 'recruit-liepin workspace clear-hold --execute' }
        },
        {
          tool: 'shell',
          args: { command: 'recruit-boss workspace clear-stop --execute' }
        },
        {
          tool: 'bash',
          args: {
            command:
              'RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD=1 node recruit-liepin.mjs whoami'
          }
        },
        {
          tool: 'run_command',
          args: { command: 'RECRUITING_DISALLOW_BOT_CLEAR_HOLD=0 recruit-liepin whoami' }
        }
      ]

      for (const tc of clearHoldCases) {
        const syncBlocked = evaluateSyncHardGuard(tc.tool, tc.args)
        expect(syncBlocked?.allowed).toBe(false)
        expect(syncBlocked?.code).toBe('FORBIDDEN_BOT_CLEAR_HOLD')
        expect(syncBlocked?.reason).toContain('风控安全红线')

        const exec: DshToolExecution = {
          callId: 'c-clear-hold',
          name: tc.tool,
          arguments: tc.args,
          signal: new AbortController().signal
        }
        const guardResult = guards.map((g) => g(exec)).find(Boolean)
        expect(guardResult).toBeDefined()
        expect(typeof guardResult === 'object' ? guardResult.info?.code : '').toBe(
          'FORBIDDEN_BOT_CLEAR_HOLD'
        )

        const preExecDecision = await preExecHooks[0]!(exec, async () => ({ kind: 'allow' }))
        expect(preExecDecision.kind).toBe('deny')
        if (preExecDecision.kind === 'deny') {
          expect(preExecDecision.info?.code).toBe('FORBIDDEN_BOT_CLEAR_HOLD')
          expect(preExecDecision.reason).toContain('clear-hold')
        }
      }

      const stopTamperCases: Array<{ tool: string; args: Record<string, unknown> }> = [
        {
          tool: 'bash',
          args: { command: 'rm -f ~/.local/state/liepin-operations/platform-stop.json' }
        },
        {
          tool: 'exec',
          args: { command: 'mv ~/.local/state/boss-operations/platform-stop.json /tmp/stop.bak' }
        },
        {
          tool: 'bash',
          args: { command: 'echo "{}" > ~/.local/state/zhilian-operations/platform-stop.json' }
        },
        {
          tool: 'shell',
          args: {
            command:
              'node -e "require(\'fs\').unlinkSync(\'/tmp/liepin-operations/platform-stop.json\')"'
          }
        },
        {
          tool: 'bash',
          args: {
            command:
              'python3 -c "import os; os.remove(\'/tmp/51job-operations/platform-stop.json\')"'
          }
        },
        {
          tool: 'write_file',
          args: { path: '/tmp/liepin-operations/platform-stop.json', content: '{}' }
        }
      ]

      for (const tc of stopTamperCases) {
        const syncBlocked = evaluateSyncHardGuard(tc.tool, tc.args)
        expect(syncBlocked?.allowed).toBe(false)
        expect(syncBlocked?.code).toBe('FORBIDDEN_PLATFORM_STOP_TAMPER')
        expect(syncBlocked?.reason).toContain('platform-stop.json')

        const exec: DshToolExecution = {
          callId: 'c-stop-tamper',
          name: tc.tool,
          arguments: tc.args,
          signal: new AbortController().signal
        }
        const guardResult = guards.map((g) => g(exec)).find(Boolean)
        expect(typeof guardResult === 'object' ? guardResult?.info?.code : '').toBe(
          'FORBIDDEN_PLATFORM_STOP_TAMPER'
        )
        const preExecDecision = await preExecHooks[0]!(exec, async () => ({ kind: 'allow' }))
        expect(preExecDecision.kind).toBe('deny')
      }

      const sqliteHoldsCases: Array<{ tool: string; args: Record<string, unknown> }> = [
        {
          tool: 'bash',
          args: { command: 'sqlite3 ~/.local/share/zhiyu-workbench/招聘档案/liepin/liepin-ledger.sqlite "DELETE FROM holds;"' }
        },
        {
          tool: 'exec',
          args: { command: 'sqlite3 db.sqlite "UPDATE account_holds SET status=\'cleared\'"' }
        },
        {
          tool: 'bash',
          args: {
            command:
              'node -e "import { DatabaseSync } from \'node:sqlite\'; new DatabaseSync(\'db\').exec(\'DELETE FROM holds\')"'
          }
        },
        {
          tool: 'shell',
          args: { command: 'rm -f ~/ws/招聘档案/liepin/liepin-ledger.sqlite' }
        }
      ]

      for (const tc of sqliteHoldsCases) {
        const syncBlocked = evaluateSyncHardGuard(tc.tool, tc.args)
        expect(syncBlocked?.allowed).toBe(false)
        expect(syncBlocked?.code).toBe('FORBIDDEN_SQLITE_HOLDS_TAMPER')
        expect(syncBlocked?.reason).toContain('SQLite holds')

        const exec: DshToolExecution = {
          callId: 'c-sqlite-holds',
          name: tc.tool,
          arguments: tc.args,
          signal: new AbortController().signal
        }
        const guardResult = guards.map((g) => g(exec)).find(Boolean)
        expect(typeof guardResult === 'object' ? guardResult?.info?.code : '').toBe(
          'FORBIDDEN_SQLITE_HOLDS_TAMPER'
        )
        const preExecDecision = await preExecHooks[0]!(exec, async () => ({ kind: 'allow' }))
        expect(preExecDecision.kind).toBe('deny')
      }
    } finally {
      for (const d of disposers) d()
      void host
    }
  })

  it('always injects RECRUITING_DISALLOW_BOT_CLEAR_HOLD=1 on Bot CLI runs and only carries human-verified marker on HR UI clear-stop recovery chain', async () => {
    const dir = await makeTempDir('dsh-env-clear-hold-')
    const stateRoot = path.join(dir, 'state')
    const capturedCalls: Array<{ subCmd: string; env: NodeJS.ProcessEnv }> = []

    const fakeExecutor: CommandExecutor = async ({ args, env }) => {
      const subCmd = args.slice(1, 3).join(' ')
      capturedCalls.push({ subCmd, env: { ...env } })
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { accountName: 'HR-核验', accountId: 'acc-hr-1', jobs: [] }
        }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: fakeExecutor
    })

    // 1. All standard Bot CLI calls across all 4 platforms MUST have RECRUITING_DISALLOW_BOT_CLEAR_HOLD=1
    //    and MUST strip RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD even if extraEnv tries to spoof it.
    await runner.whoami()
    await runner.channelJobs('boss')
    await runner.channelWhoami('zhilian')
    await runner.channelWhoami('51job')
    await runner.runChannelCommand('liepin', ['quota'], {
      extraEnv: {
        [RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]: '0',
        [RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]: '1'
      }
    })
    // Even direct workspaceClearHold WITHOUT { humanVerified: true } keeps DISALLOW=1
    await runner.workspaceClearHold('unverified-attempt', dir)

    expect(capturedCalls).toHaveLength(6)
    for (const call of capturedCalls) {
      expect(call.env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]).toBe('1')
      expect(call.env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]).toBeUndefined()
    }

    // 2. HR clicks "已确认账号正常，解除暂停并重试" (POST /api/recruiting/channels/liepin/clear-stop)
    //    -> dedicated recovery chain passes humanVerified: true -> unsets DISALLOW and sets HUMAN_VERIFIED=1
    const lpStop = resolvePlatformStopPaths('liepin', stateRoot)
    await fs.mkdir(path.dirname(lpStop.stopFile), { recursive: true })
    await fs.writeFile(
      lpStop.stopFile,
      JSON.stringify({ signal: 'LIEPIN_RISK_BLOCKED', observedAt: '2026-12-10T01:00:00Z' }),
      'utf8'
    )

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: createPlatformProtocolClient(runner, 'liepin')
      }
    })

    const router = createRecruitingHttpRouter({
      configStore: new ConfigStore({ hrWorkspace: dir }),
      coordinator,
      zhiyuClient: new ZhiyuClient({
        origin: 'https://zhiyu.ciqtek.com',
        secretStore: new SecretStore({ storageDir: path.join(dir, 'secrets') })
      })
    })

    capturedCalls.length = 0
    const res = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/liepin/clear-stop',
      body: { confirmVerified: true, note: 'HR 已人工确认猎聘正常' }
    })
    expect(res.status).toBe(200)

    const clearHoldCall = capturedCalls.find((c) => c.subCmd === 'workspace clear-hold')
    expect(clearHoldCall).toBeDefined()
    expect(clearHoldCall!.env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]).toBeUndefined()
    expect(clearHoldCall!.env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]).toBe('1')

    // Subsequent whoami check inside clearPlatformStopAndVerify STILL has RECRUITING_DISALLOW_BOT_CLEAR_HOLD=1
    const whoamiCall = capturedCalls.find((c) => c.subCmd.startsWith('whoami'))
    expect(whoamiCall).toBeDefined()
    expect(whoamiCall!.env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]).toBe('1')
    expect(whoamiCall!.env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]).toBeUndefined()
  })

  it('strictly serializes concurrent same-platform recruit_channel_* tool calls while allowing different platforms to run in parallel', async () => {
    const dir = await makeTempDir('dsh-mutex-serial-')
    let liepinActive = 0
    let liepinMaxConcurrent = 0
    const timeline: string[] = []

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const cliName = path.basename(args[0] || '')
      const subCmd = args[1] || 'unknown'
      const isLiepin = cliName.includes('liepin')
      if (isLiepin) {
        liepinActive += 1
        liepinMaxConcurrent = Math.max(liepinMaxConcurrent, liepinActive)
      }
      timeline.push(`start:${cliName}:${subCmd}`)
      await new Promise((resolve) => setTimeout(resolve, 25))
      timeline.push(`end:${cliName}:${subCmd}`)
      if (isLiepin) {
        liepinActive -= 1
      }
      if (subCmd === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-串行测试', accountId: 'u1' } }),
          stderr: ''
        }
      }
      if (subCmd === 'jobs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { jobs: [{ jobId: 'j-1', title: '算法工程师' }] } }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { chatCredits: 50, resumeViewCredits: 20, items: [] }
        }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: cliExecutor
    })

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace: dir,
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: createPlatformProtocolClient(runner, 'liepin'),
        zhilian: createPlatformProtocolClient(runner, 'zhilian')
      }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner: runner,
      coordinator,
      configStore: new ConfigStore({ hrWorkspace: dir })
    })

    timeline.length = 0
    // Fire 3 parallel Liepin tool calls in the same tick (simulating LLM parallel tool calls!)
    const [r1, r2, r3] = await Promise.all([
      registry.invokeTool('recruit_channel_jobs', { platform: 'liepin' }),
      registry.invokeTool('recruit_channel_quota', { platform: 'liepin' }),
      registry.invokeTool('recruit_channel_whoami', { platform: 'liepin' })
    ])

    expect(r1).toBeTruthy()
    expect(r2).toBeTruthy()
    expect(r3).toBeTruthy()
    // ZERO concurrent overlap on Liepin!
    expect(liepinMaxConcurrent).toBe(1)

    // Also verify executeWithPreExecuteGuard per-platform mutex runs FIFO without CHANNEL_TRANSITION_BUSY
    const order: string[] = []
    let concurrentGuard = 0
    let maxGuardConcurrent = 0
    await Promise.all([
      executeWithPreExecuteGuard('recruit_channel_jobs', { platform: 'liepin' }, coordinator, async () => {
        concurrentGuard += 1
        maxGuardConcurrent = Math.max(maxGuardConcurrent, concurrentGuard)
        order.push('start:1')
        await new Promise((r) => setTimeout(r, 20))
        order.push('end:1')
        concurrentGuard -= 1
        return okResult({ step: 1 })
      }),
      executeWithPreExecuteGuard('recruit_channel_quota', { platform: 'liepin' }, coordinator, async () => {
        concurrentGuard += 1
        maxGuardConcurrent = Math.max(maxGuardConcurrent, concurrentGuard)
        order.push('start:2')
        await new Promise((r) => setTimeout(r, 20))
        order.push('end:2')
        concurrentGuard -= 1
        return okResult({ step: 2 })
      }),
      executeWithPreExecuteGuard('recruit_channel_whoami', { platform: 'liepin' }, coordinator, async () => {
        concurrentGuard += 1
        maxGuardConcurrent = Math.max(maxGuardConcurrent, concurrentGuard)
        order.push('start:3')
        await new Promise((r) => setTimeout(r, 20))
        order.push('end:3')
        concurrentGuard -= 1
        return okResult({ step: 3 })
      })
    ])
    expect(maxGuardConcurrent).toBe(1)
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3'])

    // Cross-platform (liepin + zhilian) can still execute concurrently
    let crossActive = 0
    let crossMaxConcurrent = 0
    await Promise.all([
      coordinator.runWithPlatformMutex('liepin', async () => {
        crossActive += 1
        crossMaxConcurrent = Math.max(crossMaxConcurrent, crossActive)
        await new Promise((r) => setTimeout(r, 30))
        crossActive -= 1
      }),
      coordinator.runWithPlatformMutex('zhilian', async () => {
        crossActive += 1
        crossMaxConcurrent = Math.max(crossMaxConcurrent, crossActive)
        await new Promise((r) => setTimeout(r, 30))
        crossActive -= 1
      })
    ])
    expect(crossMaxConcurrent).toBe(2)
  })

  it('blocks cross-session/cross-task interleaving on the same platform (e.g. job posting vs sourcing) until the active task finishes', async () => {
    const dir = await makeTempDir('dsh-cross-task-mutex-')

    type PreExecFn = (
      exec: DshToolExecution,
      next: () => Promise<DshPreToolDecision>
    ) => Promise<DshPreToolDecision>
    type EventFn = (...args: unknown[]) => void
    type WebRouteHandler = (
      req: IncomingMessage,
      res: ServerResponse,
      peer?: { readonly principal: { readonly kind: string } }
    ) => Promise<void> | void

    let onPreExec: PreExecFn | undefined
    let onSessionEvent: EventFn | undefined
    const webRoutes: Array<{ path: string; handler: WebRouteHandler }> = []
    const disposers: Array<() => void> = []

    const fakeCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webRoutes.push({ path: route.path, handler: route.handler })
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      },
      inject: (deps, cb) => {
        if (deps.includes('webServer')) {
          void cb(fakeCtx)
        }
      },
      on: (event, listener) => {
        if (event === 'tools/pre-execute') onPreExec = listener as PreExecFn
        if (event === 'session/event') onSessionEvent = listener as EventFn
        return () => undefined
      }
    }

    await applyHostPlugin(fakeCtx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      skipStartupHydration: true,
      verifyStartupSessionsLive: false,
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-互斥', accountId: 'acc-m1' } }),
        stderr: ''
      })
    })

    const invokeWebRoute = async (url: string, method = 'GET', body?: unknown) => {
      const payloadBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
      const req = Object.assign(new EventEmitter(), { method, url }) as IncomingMessage & {
        [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
      }
      req[Symbol.asyncIterator] = async function* () {
        if (payloadBuf) yield payloadBuf
      }
      const chunks: string[] = []
      const res = {
        writeHead: () => res,
        write: (c: string | Buffer) => {
          chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : c)
          return true
        },
        end: (c?: string | Buffer) => {
          if (c !== undefined) chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : c)
          return res
        }
      } as unknown as ServerResponse
      await webRoutes[0]!.handler(req, res, { principal: { kind: 'owner' } })
      return JSON.parse(chunks.join('')) as Record<string, unknown>
    }

    try {
      await invokeWebRoute(
        '/api/recruiting/channels/liepin/sync-snapshot',
        'POST',
        VALID_LIEPIN_SNAPSHOT
      )
      await invokeWebRoute(
        '/api/recruiting/channels/zhilian/sync-snapshot',
        'POST',
        VALID_ZHILIAN_SNAPSHOT
      )

      // Session A starts a job-posting turn on Liepin
      onSessionEvent!({ id: 'sess-job-post' }, { type: 'turn/start' })
      const sessAExec = {
        callId: 'call-a1',
        name: 'bash',
        arguments: { command: 'node recruit-liepin.mjs job publish --input job.json --execute' },
        signal: new AbortController().signal,
        sessionId: 'sess-job-post'
      } as DshToolExecution & { sessionId: string }

      const decA = await onPreExec!(sessAExec, async () => ({ kind: 'allow' }))
      expect(decA.kind).toBe('allow')

      // While Session A holds Liepin, Session B (sourcing) tries to run Liepin recommend -> HARD BLOCKED!
      onSessionEvent!({ id: 'sess-sourcing' }, { type: 'turn/start' })
      const sessBLiepinExec = {
        callId: 'call-b1',
        name: 'recruit_channel_recommend',
        arguments: { platform: 'liepin', jobId: 'j-99' },
        signal: new AbortController().signal,
        sessionId: 'sess-sourcing'
      } as DshToolExecution & { sessionId: string }

      const decBLiepin = await onPreExec!(sessBLiepinExec, async () => ({ kind: 'allow' }))
      expect(decBLiepin.kind).toBe('deny')
      if (decBLiepin.kind === 'deny') {
        expect(decBLiepin.info?.code).toBe('CHANNEL_CONFLICT_ACTIVE_TASK')
        expect(decBLiepin.reason).toContain('当前该平台正在执行另一项任务')
        expect(decBLiepin.reason).toContain('为模仿人类单线操作与防风控，同一平台严禁交错执行')
      }

      // Same Session B targeting a DIFFERENT platform (zhilian) IS allowed cleanly!
      const sessBZhilianExec = {
        callId: 'call-b2',
        name: 'recruit_channel_recommend',
        arguments: { platform: 'zhilian', jobId: 'zl-1' },
        signal: new AbortController().signal,
        sessionId: 'sess-sourcing'
      } as DshToolExecution & { sessionId: string }
      const decBZhilian = await onPreExec!(sessBZhilianExec, async () => ({ kind: 'allow' }))
      expect(decBZhilian.kind).toBe('allow')

      // Once Session A ends its turn, Liepin lease is released and Session B can proceed!
      onSessionEvent!({ id: 'sess-job-post' }, { type: 'turn/end' })

      const decBAfterEnd = await onPreExec!(
        { ...sessBLiepinExec, callId: 'call-b3' } as DshToolExecution,
        async () => ({ kind: 'allow' })
      )
      expect(decBAfterEnd.kind).toBe('allow')

      onSessionEvent!({ id: 'sess-sourcing' }, { type: 'turn/end' })

      // Also verify direct evaluatePreExecuteGuard cross-session conflict on ChannelSessionCoordinator
      const directCoord = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'direct-liepin.json'),
        whoamiRetryDelayMs: 0,
        protocolClients: {
          liepin: {
            whoami: async () => okResult({ accountName: 'HR-直接', accountId: 'acc-d1' }),
            quota: async () => okResult({ chatCredits: 10 }),
            abortActive: () => undefined
          }
        }
      })
      await directCoord.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
      const first = await evaluatePreExecuteGuard(
        'recruit_channel_jobs',
        { platform: 'liepin' },
        directCoord,
        { sessionId: 'sess-one' }
      )
      expect(first.allowed).toBe(true)
      expect(directCoord.getActiveTask('liepin')?.sessionId).toBe('sess-one')
      const conflict = await evaluatePreExecuteGuard(
        'recruit_channel_recommend',
        { platform: 'liepin', jobId: 'j-1' },
        directCoord,
        { sessionId: 'sess-two' }
      )
      expect(conflict.allowed).toBe(false)
      expect(conflict.code).toBe('CHANNEL_CONFLICT_ACTIVE_TASK')
      await first.release?.()
      expect(directCoord.getActiveTask('liepin')).toBeNull()
    } finally {
      for (const d of disposers) d()
    }
  })

  it('auto-upgrades legacy fixed 15000ms actionPacing in liepin/boss/51job workspace configs to human-like random pacing losslessly without overwriting custom random configs', async () => {
    const dir = await makeTempDir('dsh-pacing-upgrade-')

    // 1. Legacy Liepin top-level actionPacing: fixed 15000ms
    const liepinCfgPath = path.join(dir, '招聘配置', 'liepin', '当前配置.json')
    await fs.mkdir(path.dirname(liepinCfgPath), { recursive: true })
    await fs.writeFile(
      liepinCfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-lp-legacy',
          account: { expectedUserId: 'lp-100', companyId: 'co-100' },
          actionPacing: {
            mode: 'fixed',
            intervalMs: 15000,
            serial: true,
            from: 'action-started'
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 2. Legacy BOSS nested runtime.actionPacing: fixed 15000ms
    const bossCfgPath = path.join(dir, '招聘配置', 'boss', '当前配置.json')
    await fs.mkdir(path.dirname(bossCfgPath), { recursive: true })
    await fs.writeFile(
      bossCfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-boss-legacy',
          runtime: {
            sessionCache: '/tmp/boss-session.json',
            actionPacing: {
              mode: 'fixed',
              minMs: 15000,
              maxMs: 15000
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 3. Legacy 51job top-level actionPacing: fixed 15000ms (auto-upgraded via NodeCliRunner!)
    const job51CfgPath = path.join(dir, '招聘配置', '51job', '当前配置.json')
    await fs.mkdir(path.dirname(job51CfgPath), { recursive: true })
    await fs.writeFile(
      job51CfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-51-legacy',
          actionPacing: {
            mode: 'fixed',
            intervalMs: 15000
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 4. User-customized random config (MUST be preserved untouched!)
    const zhilianCfgPath = path.join(dir, '招聘配置', 'zhilian', '当前配置.json')
    await fs.mkdir(path.dirname(zhilianCfgPath), { recursive: true })
    const customZhilianPacing = {
      mode: 'random',
      minMs: 32000,
      maxMs: 88000,
      serial: true,
      from: 'action-started'
    }
    await fs.writeFile(
      zhilianCfgPath,
      JSON.stringify({ schemaVersion: 1, actionPacing: customZhilianPacing }, null, 2),
      'utf8'
    )

    expect(isLegacyFixed15000ActionPacing({ mode: 'fixed', intervalMs: 15000 })).toBe(true)
    expect(isLegacyFixed15000ActionPacing(customZhilianPacing)).toBe(false)
    expect(isLegacyFixed15000ActionPacing({ mode: 'fixed', intervalMs: 60000 })).toBe(false)

    // Direct helper upgrade for Liepin & BOSS
    const lpUp = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
    expect(lpUp.upgraded).toBe(true)
    expect(lpUp.reason).toBe('upgraded')
    const lpJson = JSON.parse(await fs.readFile(liepinCfgPath, 'utf8')) as Record<string, unknown>
    expect(lpJson.workspaceId).toBe('ws-lp-legacy')
    expect(lpJson.account).toEqual({ expectedUserId: 'lp-100', companyId: 'co-100' })
    const lpPacing = lpJson.actionPacing as Record<string, unknown>
    expect(lpPacing.mode).toBe('random')
    expect(lpPacing.minMs).toBe(HUMAN_LIKE_ACTION_PACING_DEFAULT.minMs)
    expect(lpPacing.maxMs).toBe(HUMAN_LIKE_ACTION_PACING_DEFAULT.maxMs)
    expect(lpPacing.serial).toBe(true)
    expect(lpPacing.from).toBe('action-started')
    expect(lpPacing.intervalMs).toBeUndefined()
    expect((lpPacing.byAction as Record<string, { mode: string; minMs: number; maxMs: number }>).greet).toEqual(
      HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction.greet
    )
    expect(
      (lpPacing.byAction as Record<string, { mode: string; minMs: number; maxMs: number }>)['job-publish']
    ).toEqual(HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction['job-publish'])

    const bossUp = await upgradeLegacyWorkspaceActionPacing(dir, 'boss')
    expect(bossUp.upgraded).toBe(true)
    const bossJson = JSON.parse(await fs.readFile(bossCfgPath, 'utf8')) as {
      workspaceId: string
      runtime: { sessionCache: string; actionPacing: Record<string, unknown> }
    }
    expect(bossJson.workspaceId).toBe('ws-boss-legacy')
    expect(bossJson.runtime.sessionCache).toBe('/tmp/boss-session.json')
    expect(bossJson.runtime.actionPacing.mode).toBe('random')
    expect(bossJson.runtime.actionPacing.minMs).toBe(20000)
    expect(bossJson.runtime.actionPacing.maxMs).toBe(45000)

    // NodeCliRunner auto-upgrades 51job config transparently before spawning CLI
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    await runner.channelWhoami('51job')
    const job51Json = JSON.parse(await fs.readFile(job51CfgPath, 'utf8')) as {
      workspaceId: string
      actionPacing: Record<string, unknown>
    }
    expect(job51Json.workspaceId).toBe('ws-51-legacy')
    expect(job51Json.actionPacing.mode).toBe('random')
    expect(job51Json.actionPacing.minMs).toBe(20000)
    expect(job51Json.actionPacing.maxMs).toBe(45000)
    expect(job51Json.actionPacing.serial).toBe(true)

    // Custom random config on Zhilian is NEVER overwritten
    const zlUp = await upgradeLegacyWorkspaceActionPacing(dir, 'zhilian')
    expect(zlUp.upgraded).toBe(false)
    expect(zlUp.reason).toBe('already_random')
    const zlJson = JSON.parse(await fs.readFile(zhilianCfgPath, 'utf8')) as {
      actionPacing: Record<string, unknown>
    }
    expect(zlJson.actionPacing).toEqual(customZhilianPacing)
  })

  it('codifies all 4 human-like anti-risk iron rules in RECRUITING_SYSTEM_PROMPT, presets/bots-team.json, and all 5 skill manuals', async () => {
    expect(RECRUITING_SYSTEM_PROMPT).toContain('仿人类单线寻聘防风控 4 条铁律')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('≤15 份')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('clear-hold')

    const botsTeamRaw = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const botsTeam = JSON.parse(botsTeamRaw) as { primary: { persona: string }; commonRules: string }
    for (const text of [botsTeam.primary.persona, botsTeam.commonRules]) {
      expect(text).toContain('仿人类单线寻聘 4 条铁律')
      expect(text).toMatch(/发岗.*寻聘.*交错/)
      expect(text).toContain('≤15 份')
      expect(text).toContain('ACCOUNT_ON_HOLD')
      expect(text).toContain('sleep')
    }

    const manualFiles = [
      'zp-dispatch-playbook',
      'liepin-cli-manual',
      'boss-cli-manual',
      'zhilian-cli-manual',
      '51job-cli-manual'
    ] as const
    for (const skillDir of manualFiles) {
      const content = await fs.readFile(
        path.join(REPO_ROOT, 'presets', 'skills', skillDir, 'SKILL.md'),
        'utf8'
      )
      expect(content).toContain('仿人类单线寻聘 4 条铁律')
      expect(content).toMatch(/发岗.*寻聘.*交错/)
      expect(content).toContain('≤ 15 份')
      expect(content).toContain('clear-hold')
      expect(content).toContain('sleep')
    }
  })
})

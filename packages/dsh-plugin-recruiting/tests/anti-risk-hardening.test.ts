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
  BOT_JOB_WRITE_DISABLED_CODE,
  BOT_JOB_WRITE_DISABLED_REASON,
  detectChannelMutexPlatform,
  detectShellPlatformCliInvocation,
  evaluatePreExecuteGuard,
  evaluateSyncHardGuard,
  executeWithPreExecuteGuard,
  PreExecuteGuardBlockedError
} from '../src/host/guard-policy.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  createPlatformProtocolClient,
  inspectPlatformStopFile,
  isRiskBlockingHoldCode,
  resolvePlatformStopPaths,
  type PlatformMutexQueuedEvent
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyLiepinSignal,
  classifyPlatformSignal,
  HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT,
  HUMAN_LIKE_ACTION_PACING_DEFAULT,
  isLegacyFixed15000ActionPacing,
  LIEPIN_PACING_ACTIONS,
  NodeCliRunner,
  RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV,
  RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV,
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

const VALID_BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://www.zhipin.com/web/chat/index',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36',
  cookies: [{ name: 'wt2', value: 'wt2-ar-1', domain: '.zhipin.com', path: '/' }]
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
      expect(call.env[RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV]).toBe('1')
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

    let clockMs = 1_700_000_000_000
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      now: () => clockMs,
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

    // Item #290: Clearing a risk stop (LIEPIN_RISK_BLOCKED) MUST NOT immediately auto-fire whoami 386ms later!
    expect(capturedCalls.find((c) => c.subCmd.startsWith('whoami'))).toBeUndefined()
    expect(coordinator.getPostClearCooldownRemainingMs('liepin')).toBeGreaterThanOrEqual(15_000)

    // Once the 15~30s cooldown finishes, a normal whoami check STILL carries RECRUITING_DISALLOW_BOT_CLEAR_HOLD=1
    clockMs += 31_000
    await runner.whoami()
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
      platformStateRoot: path.join(dir, 'state'),
      hrWorkspace: dir,
      whoamiRetryDelayMs: 0,
      sleep: async () => undefined,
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
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: {
        boss: path.join(dir, 'boss.json'),
        zhilian: path.join(dir, 'zhilian.json'),
        '51job': path.join(dir, '51job.json')
      },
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

      // Session A starts a sourcing/chat turn on Liepin
      onSessionEvent!({ id: 'sess-chat-turn' }, { type: 'turn/start' })
      const sessAExec = {
        callId: 'call-a1',
        name: 'bash',
        arguments: { command: 'node recruit-liepin.mjs conversations --limit 20' },
        signal: new AbortController().signal,
        sessionId: 'sess-chat-turn'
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
        expect(decBLiepin.reason).toContain('当前该账号正在执行另一项任务')
        expect(decBLiepin.reason).toContain('同一账号严禁交错执行')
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
      onSessionEvent!({ id: 'sess-chat-turn' }, { type: 'turn/end' })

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
        sleep: async () => undefined,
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

  it('preserves boss/zhilian pacing untouched (zero slowdown), upgrades liepin pacing.actionPacing strictly within LIEPIN_PACING_ACTIONS, and upgrades 51job pacing.requestPacing', async () => {
    const dir = await makeTempDir('dsh-pacing-upgrade-')

    // 1. Real Liepin path `pacing.actionPacing` (fixed <= 15000ms + legacy illegal keys in byAction)
    const liepinCfgPath = path.join(dir, '招聘配置', 'liepin', '当前配置.json')
    await fs.mkdir(path.dirname(liepinCfgPath), { recursive: true })
    await fs.writeFile(
      liepinCfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-lp-real',
          account: { expectedUserId: 'lp-100', companyId: 'co-100' },
          pacing: {
            actionPacing: {
              mode: 'fixed',
              intervalMs: 15000,
              serial: true,
              from: 'action-started',
              byAction: {
                'job-online': { mode: 'random', minMs: 30000, maxMs: 65000 },
                'job-offline': { mode: 'random', minMs: 30000, maxMs: 65000 },
                'job-create': { mode: 'random', minMs: 35000, maxMs: 75000 },
                greet: { mode: 'random', minMs: 40000, maxMs: 80000 }
              }
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 2. BOSS config with fast fixed pacing -> MUST be 100% preserved untouched (zero slowdown!)
    const bossCfgPath = path.join(dir, '招聘配置', 'boss', '当前配置.json')
    await fs.mkdir(path.dirname(bossCfgPath), { recursive: true })
    const originalBossRaw = JSON.stringify(
      {
        schemaVersion: 1,
        workspaceId: 'ws-boss-fast',
        runtime: {
          sessionCache: '/tmp/boss-session.json',
          actionPacing: {
            mode: 'fixed',
            minMs: 5000,
            maxMs: 15000
          }
        },
        pacing: {
          actionPacing: { mode: 'fixed', intervalMs: 5000 }
        }
      },
      null,
      2
    )
    await fs.writeFile(bossCfgPath, originalBossRaw, 'utf8')

    // 3. Zhilian config with fast fixed pacing -> MUST be 100% preserved untouched (zero slowdown!)
    const zhilianCfgPath = path.join(dir, '招聘配置', 'zhilian', '当前配置.json')
    await fs.mkdir(path.dirname(zhilianCfgPath), { recursive: true })
    const originalZhilianRaw = JSON.stringify(
      {
        schemaVersion: 1,
        workspaceId: 'ws-zl-fast',
        pacing: {
          minIntervalMs: 1500,
          actionPacing: { mode: 'fixed', intervalMs: 2000 }
        }
      },
      null,
      2
    )
    await fs.writeFile(zhilianCfgPath, originalZhilianRaw, 'utf8')

    // 4. Real 51job path `pacing.requestPacing` + `pacing.minIntervalMs` (auto-upgraded via NodeCliRunner!)
    const job51CfgPath = path.join(dir, '招聘配置', '51job', '当前配置.json')
    await fs.mkdir(path.dirname(job51CfgPath), { recursive: true })
    await fs.writeFile(
      job51CfgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-51-real',
          pacing: {
            minIntervalMs: 15000,
            requestPacing: {
              mode: 'fixed',
              intervalMs: 15000
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    expect(isLegacyFixed15000ActionPacing({ mode: 'fixed', intervalMs: 15000 })).toBe(true)
    expect(isLegacyFixed15000ActionPacing({ mode: 'random', minMs: 32000, maxMs: 88000 })).toBe(
      false
    )
    expect(isLegacyFixed15000ActionPacing({ mode: 'fixed', intervalMs: 60000 })).toBe(false)

    // Liepin real path upgrade + strict LIEPIN_PACING_ACTIONS whitelist
    const lpUp = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
    expect(lpUp.upgraded).toBe(true)
    expect(lpUp.reason).toBe('upgraded')
    const lpJson = JSON.parse(await fs.readFile(liepinCfgPath, 'utf8')) as {
      workspaceId: string
      account: { expectedUserId: string; companyId: string }
      pacing: {
        actionPacing: Record<string, unknown>
        byAction: Record<string, { mode: string; minMs: number; maxMs: number }>
      }
    }
    expect(lpJson.workspaceId).toBe('ws-lp-real')
    expect(lpJson.account).toEqual({ expectedUserId: 'lp-100', companyId: 'co-100' })
    const lpPacing = lpJson.pacing.actionPacing
    expect(lpPacing.mode).toBe('random')
    expect(lpPacing.minMs).toBe(HUMAN_LIKE_ACTION_PACING_DEFAULT.minMs)
    expect(lpPacing.maxMs).toBe(HUMAN_LIKE_ACTION_PACING_DEFAULT.maxMs)
    expect(lpPacing.serial).toBe(true)
    expect(lpPacing.from).toBe('action-started')
    expect(lpPacing.intervalMs).toBeUndefined()
    // Item #290: `byAction` MUST be written at top-level `pacing.byAction` (NEVER nested under `pacing.actionPacing.byAction`!)
    expect(lpPacing.byAction).toBeUndefined()
    const lpByAction = lpJson.pacing.byAction
    // Every single key must be inside LIEPIN_PACING_ACTIONS; illegal keys must be stripped
    for (const key of Object.keys(lpByAction)) {
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has(key)).toBe(true)
    }
    expect(lpByAction['job-online']).toBeUndefined()
    expect(lpByAction['job-offline']).toBeUndefined()
    expect(lpByAction['job-create']).toBeUndefined()
    expect(lpByAction['job-publish']).toBeUndefined()
    expect(lpByAction['job-create-draft']).toEqual(
      HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction['job-create-draft']
    )
    expect(lpByAction['job-publish-draft']).toEqual(
      HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction['job-publish-draft']
    )
    expect(lpByAction.resume).toEqual(HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction.resume)
    // User's custom random greet rule was preserved and normalized with schema-required `serial: true`
    expect(lpByAction.greet).toEqual({ mode: 'random', minMs: 40000, maxMs: 80000, serial: true })

    // Re-running on upgraded Liepin returns already_random and does not modify
    const lpSecond = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
    expect(lpSecond.upgraded).toBe(false)
    expect(lpSecond.reason).toBe('already_random')

    // Backward-compat Liepin top-level actionPacing also works and writes canonical `pacing.byAction`
    const legacyTopDir = await makeTempDir('dsh-lp-top-compat-')
    const legacyTopPath = path.join(legacyTopDir, '招聘配置', 'liepin', '当前配置.json')
    await fs.mkdir(path.dirname(legacyTopPath), { recursive: true })
    await fs.writeFile(
      legacyTopPath,
      JSON.stringify({ schemaVersion: 1, actionPacing: { mode: 'fixed', intervalMs: 15000 } }),
      'utf8'
    )
    const lpCompatUp = await upgradeLegacyWorkspaceActionPacing(legacyTopDir, 'liepin')
    expect(lpCompatUp.upgraded).toBe(true)
    const lpCompatJson = JSON.parse(await fs.readFile(legacyTopPath, 'utf8')) as {
      actionPacing: { mode: string; byAction?: Record<string, unknown> }
      pacing: { byAction: Record<string, unknown> }
    }
    expect(lpCompatJson.actionPacing.mode).toBe('random')
    expect(lpCompatJson.actionPacing.byAction).toBeUndefined()
    for (const k of Object.keys(lpCompatJson.pacing.byAction)) {
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has(k)).toBe(true)
    }

    // BOSS & Zhilian MUST NEVER be slowed down or rewritten
    const bossUp = await upgradeLegacyWorkspaceActionPacing(dir, 'boss')
    expect(bossUp.upgraded).toBe(false)
    expect(bossUp.reason).toBe('platform_preserved')
    expect(await fs.readFile(bossCfgPath, 'utf8')).toBe(originalBossRaw)

    const zlUp = await upgradeLegacyWorkspaceActionPacing(dir, 'zhilian')
    expect(zlUp.upgraded).toBe(false)
    expect(zlUp.reason).toBe('platform_preserved')
    expect(await fs.readFile(zhilianCfgPath, 'utf8')).toBe(originalZhilianRaw)

    // NodeCliRunner transparently upgrades 51job `pacing.requestPacing` and leaves boss/zhilian untouched
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    await runner.channelWhoami('boss')
    await runner.channelWhoami('zhilian')
    await runner.channelWhoami('51job')
    expect(await fs.readFile(bossCfgPath, 'utf8')).toBe(originalBossRaw)
    expect(await fs.readFile(zhilianCfgPath, 'utf8')).toBe(originalZhilianRaw)

    const job51Json = JSON.parse(await fs.readFile(job51CfgPath, 'utf8')) as {
      workspaceId: string
      pacing: { minIntervalMs: number; requestPacing: Record<string, unknown> }
    }
    expect(job51Json.workspaceId).toBe('ws-51-real')
    expect(job51Json.pacing.minIntervalMs).toBe(HUMAN_LIKE_51JOB_REQUEST_PACING_DEFAULT.minMs)
    expect(job51Json.pacing.requestPacing).toEqual({
      mode: 'random',
      minMs: 20_000,
      maxMs: 45_000,
      from: 'request-completed'
    })
  })

  it('classifies all 4-platform risk/pause/auth signals and supports Zhilian account-state-bindings.json + HR clear-stop human-verified env on BOSS & Zhilian', async () => {
    // 1. RISK_PATTERNS coverage across BOSS & Zhilian
    for (const code of [
      'BOSS_PLATFORM_PAUSED',
      'ZHILIAN_PLATFORM_PAUSED',
      'BOSS_ACCOUNT_RISK_PAUSED',
      'ZHILIAN_RISK_BLOCKED',
      'ZHILIAN_RATE_LIMITED'
    ]) {
      const plat = code.startsWith('BOSS') ? 'boss' : 'zhilian'
      const sig = classifyPlatformSignal(plat, JSON.stringify({ error: { code } }), 3, {
        error: { code }
      })
      expect(sig.isRiskBlocked).toBe(true)
      expect(sig.category).toBe('risk_blocked')
      expect(sig.code).toBe(code)
      expect(isRiskBlockingHoldCode(code)).toBe(true)
    }

    // 2. AUTH_LOST_PATTERNS coverage
    for (const authCode of ['SESSION_ROTATED_REIMPORT_REQUIRED', 'ZHILIAN_SESSION_INVALID']) {
      const sig = classifyPlatformSignal('zhilian', authCode, 1, { error: { code: authCode } })
      expect(sig.isAuthLost).toBe(true)
      expect(sig.category).toBe('auth_required')
    }

    // 3. Zhilian account-state-bindings.json bound directory platform-stop.json inspection & HR recovery
    const dir = await makeTempDir('dsh-zl-bindings-')
    const stateRoot = path.join(dir, 'state')
    const zlOpDir = path.join(stateRoot, 'zhilian-operations')
    const boundAccountDir = path.join(zlOpDir, 'accounts', 'acc-zl-888')
    await fs.mkdir(boundAccountDir, { recursive: true })
    await fs.writeFile(
      path.join(zlOpDir, 'account-state-bindings.json'),
      JSON.stringify({
        bindings: {
          'acc-zl-888': { stateDir: boundAccountDir }
        }
      }),
      'utf8'
    )
    const boundStopFile = path.join(boundAccountDir, 'platform-stop.json')
    await fs.writeFile(
      boundStopFile,
      JSON.stringify({
        signal: 'ZHILIAN_RISK_BLOCKED',
        code: 'ZHILIAN_PLATFORM_PAUSED',
        observedAt: '2026-12-10T02:00:00Z'
      }),
      'utf8'
    )

    const inspected = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(inspected).not.toBeNull()
    expect(inspected!.filePath).toBe(boundStopFile)
    expect(inspected!.isSessionExpiryOnly).toBe(false)

    // 4. HR UI clearPlatformStopAndVerify injects RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD=1 on BOSS & Zhilian too
    const capturedEnvByPlatform: Array<{ platform: string; subCmd: string; env: NodeJS.ProcessEnv }> =
      []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async ({ args, env }) => {
        const cli = path.basename(args[0] || '')
        const subCmd = args.slice(1, 3).join(' ')
        capturedEnvByPlatform.push({ platform: cli, subCmd, env: { ...env } })
        // Simulate old BOSS CLI not supporting clear-hold, only clear-stop (or ignoring unknown)
        if (cli.includes('boss') && subCmd === 'workspace clear-hold') {
          return { exitCode: 1, stdout: '', stderr: 'Unknown subcommand: clear-hold' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-恢复', accountId: 'u-rec' } }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: {
        boss: path.join(dir, 'boss.json'),
        zhilian: path.join(dir, 'zhilian.json')
      },
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: {
        boss: createPlatformProtocolClient(runner, 'boss'),
        zhilian: createPlatformProtocolClient(runner, 'zhilian')
      }
    })

    const zlClear = await coordinator.clearPlatformStopAndVerify('zhilian')
    expect(zlClear.archived).toBe(true)
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).toBeNull()
    const zlClearCall = capturedEnvByPlatform.find(
      (c) => c.platform.includes('zhilian') && c.subCmd === 'workspace clear-hold'
    )
    expect(zlClearCall).toBeDefined()
    expect(zlClearCall!.env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]).toBe('1')
    expect(zlClearCall!.env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]).toBeUndefined()
    expect(zlClearCall!.env[RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV]).toBe('1')

    await coordinator.clearPlatformStopAndVerify('boss')
    const bossClearStopFallback = capturedEnvByPlatform.find(
      (c) => c.platform.includes('boss') && c.subCmd === 'workspace clear-stop'
    )
    expect(bossClearStopFallback).toBeDefined()
    expect(bossClearStopFallback!.env[RECRUITING_HUMAN_VERIFIED_CLEAR_HOLD_ENV]).toBe('1')
    expect(bossClearStopFallback!.env[RECRUITING_DISALLOW_BOT_CLEAR_HOLD_ENV]).toBeUndefined()
    expect(bossClearStopFallback!.env[RECRUITING_DISALLOW_BOT_JOB_WRITE_ENV]).toBe('1')
  })

  it('hard-blocks direct script bypasses, Shell concurrency (& / xargs -P / parallel), and state-file tampering in guard-policy', () => {
    // 1. Direct script entrypoints & ~/.codex/skills/*-recruiting map to platform mutex
    expect(
      detectShellPlatformCliInvocation('bash', {
        command: 'node packages/boss/scripts/search.mjs --job-id j1'
      })
    ).toBe('boss')
    expect(
      detectShellPlatformCliInvocation('bash', {
        command: 'node packages/zhilian/scripts/recommend.mjs --job-number z1'
      })
    ).toBe('zhilian')
    expect(
      detectShellPlatformCliInvocation('bash', {
        command: 'node packages/liepin/scripts/cli.mjs whoami'
      })
    ).toBe('liepin')
    expect(
      detectShellPlatformCliInvocation('bash', {
        command: 'node packages/51job/scripts/resume.mjs --candidate-ref c1'
      })
    ).toBe('51job')
    expect(
      detectShellPlatformCliInvocation('bash', {
        command: 'node ~/.codex/skills/boss-recruiting/scripts/cli.mjs inbox'
      })
    ).toBe('boss')
    expect(
      detectChannelMutexPlatform('bash', {
        command: 'node ~/.codex/skills/zhilian-recruiting/scripts/recommend.mjs'
      })
    ).toBe('zhilian')

    // 2. Shell concurrent platform CLI launches are HARD BLOCKED
    const concurrentCommands = [
      'node recruit-boss.mjs search --job-id A & node recruit-boss.mjs search --job-id B & wait',
      'node packages/zhilian/scripts/search.mjs; node packages/zhilian/scripts/inbox.mjs &',
      'printf "j1\\nj2\\n" | xargs -P 2 -I {} node recruit-liepin.mjs recommend --job-id {}',
      'printf "j1\\nj2\\n" | xargs --max-procs=4 -I {} node packages/51job/scripts/search.mjs --job-id {}',
      'parallel node recruit-boss.mjs search --job-id {} ::: j1 j2'
    ]
    for (const cmd of concurrentCommands) {
      const blocked = evaluateSyncHardGuard('bash', { command: cmd })
      expect(blocked?.allowed).toBe(false)
      expect(blocked?.code).toBe('FORBIDDEN_CONCURRENT_PLATFORM_CLI')
      expect(blocked?.reason).toContain('单平台单线串行')
    }

    // Benign non-concurrent shell syntax (&&, 2>&1, quoted &) MUST NOT false-block
    expect(
      evaluateSyncHardGuard('bash', {
        command: 'node recruit-boss.mjs whoami 2>&1 && node recruit-boss.mjs jobs'
      })
    ).toBeNull()
    expect(
      evaluateSyncHardGuard('bash', {
        command: 'node recruit-zhilian.mjs search --keyword "C&C++" --job-number j1'
      })
    ).toBeNull()

    // 3. State file tampering (account-sessions/*.state.json & last-request.json) HARD BLOCKED
    const stateTamperCases: Array<{ tool: string; args: Record<string, unknown> }> = [
      {
        tool: 'bash',
        args: { command: 'rm -f ~/.local/state/boss-operations/account-sessions/acc1.state.json' }
      },
      {
        tool: 'bash',
        args: { command: 'echo "{}" > ~/.local/state/zhilian-operations/last-request.json' }
      },
      {
        tool: 'shell',
        args: { command: 'rm -f ~/.local/state/liepin-operations/last-request.json' }
      },
      {
        tool: 'write_file',
        args: { path: '/tmp/boss-operations/account-sessions/u1.state.json', content: '{}' }
      }
    ]
    for (const tc of stateTamperCases) {
      const blocked = evaluateSyncHardGuard(tc.tool, tc.args)
      expect(blocked?.allowed).toBe(false)
      expect(blocked?.code).toBe('FORBIDDEN_PLATFORM_STATE_TAMPER')
    }
  })

  it('strictly serializes 4 simultaneous same-session operations (search A, search B, chat, greet) with zero overlap while rejecting cross-session concurrency immediately with CHANNEL_CONFLICT_ACTIVE_TASK', async () => {
    const dir = await makeTempDir('dsh-4op-serial-')
    const queuedEvents: PlatformMutexQueuedEvent[] = []
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { boss: path.join(dir, 'boss.json') },
      platformStateRoot: path.join(dir, 'state'),
      whoamiRetryDelayMs: 0,
      onPlatformMutexQueued: (evt) => queuedEvents.push(evt),
      sleep: async () => undefined,
      protocolClients: {
        boss: {
          whoami: async () => okResult({ accountName: 'HR-BOSS', accountId: 'b-1' }),
          quota: async () => okResult({ chatCredits: 100 }),
          abortActive: () => undefined
        }
      }
    })
    await coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    let activeCount = 0
    let maxConcurrent = 0
    const timeline: string[] = []
    let crossSessionResult: { rejected: boolean; code?: string; elapsedMs: number } | null = null

    const runTimedOp = (opName: string, toolName: string, args: Record<string, unknown>) =>
      executeWithPreExecuteGuard(
        toolName,
        args,
        coordinator,
        async () => {
          activeCount += 1
          maxConcurrent = Math.max(maxConcurrent, activeCount)
          timeline.push(`start:${opName}`)
          // While Session A is executing op 1, Session B fires concurrently -> MUST fail IMMEDIATELY!
          if (opName === 'search-A') {
            const t0 = Date.now()
            try {
              await executeWithPreExecuteGuard(
                'recruit_channel_inbox',
                { platform: 'boss' },
                coordinator,
                async () => okResult({ items: [] }),
                { sessionId: 'sess-other-bot' }
              )
              crossSessionResult = { rejected: false, elapsedMs: Date.now() - t0 }
            } catch (err) {
              crossSessionResult = {
                rejected: true,
                code: err instanceof PreExecuteGuardBlockedError ? err.code : undefined,
                elapsedMs: Date.now() - t0
              }
            }
          }
          await new Promise((r) => setTimeout(r, 25))
          timeline.push(`end:${opName}`)
          activeCount -= 1
          return okResult({ op: opName })
        },
        { sessionId: 'sess-same-bot' }
      )

    // Same session emits 4 parallel operations in the exact same tick!
    await Promise.all([
      runTimedOp('search-A', 'recruit_channel_search', { platform: 'boss', jobId: 'job-A' }),
      runTimedOp('search-B', 'recruit_channel_search', { platform: 'boss', jobId: 'job-B' }),
      runTimedOp('chat-inbox', 'recruit_channel_inbox', { platform: 'boss' }),
      runTimedOp('greet', 'recruit_channel_greet', { platform: 'boss', execute: false })
    ])

    expect(maxConcurrent).toBe(1)
    expect(timeline).toEqual([
      'start:search-A',
      'end:search-A',
      'start:search-B',
      'end:search-B',
      'start:chat-inbox',
      'end:chat-inbox',
      'start:greet',
      'end:greet'
    ])
    expect(queuedEvents.length).toBeGreaterThanOrEqual(3)
    expect(coordinator.getPlatformMutexDiagnostics('boss').totalQueuedWaits).toBeGreaterThanOrEqual(3)
    expect(crossSessionResult).not.toBeNull()
    expect(crossSessionResult!.rejected).toBe(true)
    expect(crossSessionResult!.code).toBe('CHANNEL_CONFLICT_ACTIVE_TASK')
    expect(crossSessionResult!.elapsedMs).toBeLessThan(20)
  })

  it('hard-disables all 4-platform Bot job write operations (e1992) with BOT_JOB_WRITE_DISABLED while keeping read-only jobs list and job detail allowed', async () => {
    const dir = await makeTempDir('dsh-e1992-job-ban-')

    // 1. Native tool job writes across all 4 platforms -> BOT_JOB_WRITE_DISABLED
    const forbiddenNativeCalls: Array<{ tool: string; args: Record<string, unknown> }> = [
      { tool: 'recruit_channel_job_publish', args: { platform: 'liepin', jobId: 'j1' } },
      { tool: 'recruit_boss_job_online', args: { jobId: 'b1' } },
      { tool: 'recruit_zhilian_job_offline', args: { jobId: 'z1' } },
      { tool: 'recruit_51job_job_edit', args: { jobId: 'f1' } },
      { tool: 'recruit_liepin_job_create_draft', args: { title: '工程师' } },
      { tool: 'recruit_channel_jobs', args: { platform: 'boss', action: 'publish' } },
      { tool: 'recruit_channel_jobs', args: { platform: 'zhilian', action: 'offline' } },
      { tool: 'recruit_channel_jobs', args: { platform: '51job', action: 'delete' } }
    ]
    for (const tc of forbiddenNativeCalls) {
      const blocked = evaluateSyncHardGuard(tc.tool, tc.args)
      expect(blocked?.allowed).toBe(false)
      expect(blocked?.code).toBe(BOT_JOB_WRITE_DISABLED_CODE)
      expect(blocked?.reason).toBe(BOT_JOB_WRITE_DISABLED_REASON)
    }

    // 2. Shell CLI & direct script job writes across all 4 platforms -> BOT_JOB_WRITE_DISABLED
    const forbiddenShellCommands = [
      'node recruit-liepin.mjs job create-draft --input j.json --execute',
      'recruit-liepin job publish-draft --job-id 123 --execute',
      'recruit-liepin job-edit --job-id 123 --execute',
      'recruit-liepin job end --job-id 123 --execute',
      'node recruit-boss.mjs job-online --job-id b1 --execute',
      'recruit-boss jobs offline --job-id b1 --execute',
      'node packages/boss/scripts/job-online.mjs --job-id b1',
      'node packages/zhilian/scripts/job-edit.mjs --job-number z1',
      'recruit-zhilian jobs create --input j.json --execute',
      'recruit-zhilian job reopen --job-number z1 --execute',
      'recruit-51job job copy --job-id f1 --execute',
      'recruit-51job jobs delete --job-id f1 --execute',
      'node job-create.mjs --input j.json',
      'RECRUITING_DISALLOW_BOT_JOB_WRITE=0 node recruit-boss.mjs jobs'
    ]
    for (const cmd of forbiddenShellCommands) {
      const blocked = evaluateSyncHardGuard('bash', { command: cmd })
      expect(blocked?.allowed).toBe(false)
      expect(blocked?.code).toBe(BOT_JOB_WRITE_DISABLED_CODE)
      expect(blocked?.reason).toBe(BOT_JOB_WRITE_DISABLED_REASON)
    }

    // 3. NodeCliRunner rejects direct job-write subcommands across all 4 platforms
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{"jobs":[]}}', stderr: '' })
    })
    for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      await expect(runner.runChannelCommand(plat, ['job', 'publish'])).rejects.toThrow(
        BOT_JOB_WRITE_DISABLED_CODE
      )
      await expect(runner.runChannelCommand(plat, ['job-offline'])).rejects.toThrow(
        BOT_JOB_WRITE_DISABLED_CODE
      )
      await expect(runner.runChannelCommand(plat, ['jobs', 'edit'])).rejects.toThrow(
        BOT_JOB_WRITE_DISABLED_CODE
      )
      // Read-only jobs list MUST work normally!
      const okJobs = await runner.channelJobs(plat)
      expect(okJobs.ok).toBe(true)
    }

    // 4. Read-only jobs list / job detail MUST NOT be blocked by evaluateSyncHardGuard!
    for (const allowedNative of [
      { tool: 'recruit_channel_jobs', args: { platform: 'liepin' } },
      { tool: 'recruit_channel_jobs', args: { platform: 'boss', action: 'list' } },
      { tool: 'recruit_channel_jobs', args: { platform: 'zhilian', states: 'RELEASED' } },
      { tool: 'recruit_channel_jobs', args: { platform: '51job' } },
      { tool: 'recruit_liepin_jobs', args: {} },
      { tool: 'recruit_job_prompt_get', args: { jobTitle: '算法工程师' } },
      { tool: 'recruit_job_prompt_save', args: { jobTitle: '算法工程师', prompt: 'test' } }
    ]) {
      expect(evaluateSyncHardGuard(allowedNative.tool, allowedNative.args)).toBeNull()
    }
    for (const allowedShell of [
      'node recruit-liepin.mjs jobs',
      'recruit-liepin jobs list',
      'recruit-liepin job detail --job-id 123',
      'recruit-boss jobs',
      'recruit-zhilian jobs --states RELEASED',
      'recruit-51job jobs list'
    ]) {
      expect(evaluateSyncHardGuard('bash', { command: allowedShell })).toBeNull()
    }
  })

  it('codifies single-account strict serial multi-job rules, uncapped online resume reads, clear-stop/clear-hold ban, Zhilian cross-turn exhaustion, and e1992 job-write ban in RECRUITING_SYSTEM_PROMPT, presets/bots-team.json, AGENTS.md, and all 5 skill manuals', async () => {
    const forbiddenLegacyCapRegex = /≤\s*15\s*份|<=15|读(?:完整)?(?:在线)?简历\s*(?:≤|<=)\s*15/
    const forbiddenSingleJobRegex = /一次只推进\s*(?:\*\*)?1\s*个岗位|单岗单轮/

    expect(RECRUITING_SYSTEM_PROMPT).toContain('同一账号单线串行')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('严禁对同一账号并行调用多个工具')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('clear-hold')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('clear-stop')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('全面禁止四平台岗位写操作')
    expect(RECRUITING_SYSTEM_PROMPT).not.toContain('批量发岗')
    // Item #278: no artificial 15-resume cap; single account may advance multiple jobs serially in the same round
    expect(RECRUITING_SYSTEM_PROMPT).not.toMatch(forbiddenLegacyCapRegex)
    expect(RECRUITING_SYSTEM_PROMPT).not.toMatch(forbiddenSingleJobRegex)
    expect(RECRUITING_SYSTEM_PROMPT).toContain('在线简历读取无固定份数人为上限')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('受限维度是打招呼/触达次数')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('绝非一轮读取在线简历总数的上限')

    const botsTeamRaw = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const botsTeam = JSON.parse(botsTeamRaw) as {
      primary: { persona: string }
      commonRules: string
      specialists: Array<{ handle: string; specificRules: string }>
    }
    for (const text of [botsTeam.primary.persona, botsTeam.commonRules]) {
      expect(text).toMatch(/同(?:一)?账号单线/)
      expect(text).toContain('严禁一轮内对同一账号并行调用多个工具')
      expect(text).toContain('严禁同时跑搜索+聊天')
      expect(text).toContain('clear-hold')
      expect(text).toContain('clear-stop')
      expect(text).not.toMatch(forbiddenLegacyCapRegex)
      expect(text).not.toMatch(forbiddenSingleJobRegex)
      expect(text).toContain('在线简历读取无固定份数人为上限')
      expect(text).toContain('受限维度是打招呼/触达次数')
      expect(text).toMatch(/同一轮任务内.*串行推进多个不同岗位/)
      expect(text).toContain('并非读简历总数上限')
      expect(text).toContain('ACCOUNT_ON_HOLD')
      expect(text).toContain('sleep')
      expect(text).toMatch(/(?:全面禁止四平台岗位|四平台全面禁止岗位)/)
      expect(text).not.toContain('批量发岗')
    }
    for (const sp of botsTeam.specialists) {
      expect(sp.specificRules).not.toMatch(forbiddenLegacyCapRegex)
      expect(sp.specificRules).not.toMatch(forbiddenSingleJobRegex)
    }
    const zhilianSpec = botsTeam.specialists.find((s) => s.handle === 'zhilian')
    expect(zhilianSpec?.specificRules).toContain('跨轮断点续翻')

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
      expect(content).toContain('同一账号单线串行')
      expect(content).toContain('严禁一轮内对同一账号并行调用多个工具')
      expect(content).toContain('严禁同时跑搜索+聊天')
      expect(content).not.toMatch(forbiddenLegacyCapRegex)
      expect(content).not.toMatch(forbiddenSingleJobRegex)
      expect(content).toContain('在线简历读取无固定份数人为上限')
      expect(content).toContain('同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位')
      expect(content).toContain('并非读简历总数上限')
      expect(content).toContain('clear-hold')
      expect(content).toContain('clear-stop')
      expect(content).toContain('sleep')
      expect(content).toMatch(/全面禁[用止].*岗位/)
      expect(content).not.toContain('批量发岗')
      if (skillDir === 'boss-cli-manual' || skillDir === 'zhilian-cli-manual') {
        expect(content).toContain('在线简历免费读取')
        expect(content).toContain('持续串行读简历直至打满本轮打招呼/触达目标或候选人池见底')
      }
      if (skillDir === 'liepin-cli-manual' || skillDir === '51job-cli-manual') {
        expect(content).toContain('不设单轮在线简历读取的固定份数人为上限')
        expect(content).toMatch(/账号真实平台(?:查看)?额度/)
      }
      if (skillDir === 'zhilian-cli-manual' || skillDir === 'zp-dispatch-playbook') {
        expect(content).toContain('跨轮断点续翻')
      }
    }

    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    expect(agentsMd).not.toMatch(forbiddenLegacyCapRegex)
    expect(agentsMd).not.toMatch(forbiddenSingleJobRegex)
    expect(agentsMd).not.toContain('一次只推进 1 条操作线')
    expect(agentsMd).toContain('在线简历读取无固定份数人为上限')
    expect(agentsMd).toContain('同一轮任务内可按顺序串行推进多个不同岗位')
    expect(agentsMd).toContain('绝非一轮读取在线简历总数的上限')
  })
})

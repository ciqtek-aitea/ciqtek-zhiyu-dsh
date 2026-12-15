import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyRecruitingDshPlugin,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  type DshCordisContext,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { evaluateDisabledPlatformGuard } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  BotVisibilityReconciler,
  readParkedBotsFile,
  reconcileBotVisibilityFiles
} from '../src/host/services/bot-visibility-reconciler.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { IncidentReporter } from '../src/host/services/incident-reporter.js'
import { PLATFORM_DISABLED_ON_DEVICE_CODE } from '../src/shared/channels.js'
import type { PlatformId } from '../src/shared/types.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..', '..', '..')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-294-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

function makeSampleBotsDoc() {
  return {
    version: 10,
    bots: [
      {
        id: 'bot-zp',
        handle: 'zp',
        name: '招聘总控',
        role: 'primary',
        sessionId: 'sess-zp',
        skills: [{ id: 's-zp', name: 'zp-dispatch-playbook', enabled: true }],
        connections: [],
        tools: [],
        model: { provider: 'openai', model: 'gpt-5' },
        autoApprove: true
      },
      {
        id: 'bot-zhilian',
        handle: 'zhilian',
        name: '智联招聘寻聘专员',
        role: 'bot',
        team: 'team',
        sessionId: 'sess-zhilian',
        skills: [],
        connections: [],
        tools: [],
        model: null,
        autoApprove: true
      },
      {
        id: 'bot-liepin',
        handle: 'liepin',
        name: '猎聘寻聘专员',
        role: 'bot',
        team: 'team',
        sessionId: 'sess-liepin-orig',
        skills: [{ id: 's-lp', name: 'liepin-cli-manual', enabled: true }],
        connections: [{ app: 'app-1' }],
        tools: { deny: ['foo'] },
        model: { provider: 'deepseek', model: 'deepseek-chat' },
        createdAt: 1700000001,
        autoApprove: true
      },
      {
        id: 'bot-boss',
        handle: 'boss',
        name: 'BOSS直聘寻聘专员',
        role: 'bot',
        team: 'team',
        sessionId: 'sess-boss',
        skills: [],
        connections: [],
        tools: [],
        model: null,
        autoApprove: true
      },
      {
        id: 'bot-job51',
        handle: 'job51',
        name: '前程无忧寻聘专员',
        role: 'bot',
        team: 'team',
        sessionId: 'sess-job51-orig',
        skills: [{ id: 's-51', name: '51job-cli-manual', enabled: true }],
        connections: [],
        tools: [],
        model: null,
        createdAt: 1700000002,
        autoApprove: true
      },
      {
        id: 'bot-beisen',
        handle: 'beisen',
        name: '北森流程专员',
        role: 'bot',
        team: 'team',
        sessionId: 'sess-beisen',
        skills: [],
        connections: [],
        tools: [],
        model: null,
        autoApprove: true
      },
      {
        id: 'bot-xs',
        handle: 'xs',
        name: '销售提成专员',
        role: 'bot',
        sessionId: 'sess-xs',
        skills: [],
        connections: [],
        tools: { deny: ['recruit_channel_search'] },
        model: null,
        autoApprove: true
      }
    ]
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #294: ConfigStore defaults & disabledPlatforms normalization', () => {
  it('defaults disabledPlatforms=[] and autoOpenBotsOnStartup=true and strips unknown values resiliently', async () => {
    const dir = await makeTempDir()
    const store = new ConfigStore({ hrWorkspace: dir })
    const initial = await store.getConfig()
    expect(initial.disabledPlatforms).toEqual([])
    expect(initial.autoOpenBotsOnStartup).toBe(true)
    expect(store.getDisabledPlatformsSync()).toEqual([])
    expect(store.getEnabledPlatformsSync()).toEqual(['liepin', 'boss', 'zhilian', '51job'])
    expect(store.getAutoOpenBotsOnStartupSync()).toBe(true)

    // Hand-edited config with duplicates, casing, and unknown platform string
    const raw = JSON.parse(await fs.readFile(store.getConfigPath(), 'utf8')) as Record<string, unknown>
    raw.disabledPlatforms = ['51job', 'LIEPIN', 'unknown_plat', '51job']
    raw.autoOpenBotsOnStartup = false
    await fs.writeFile(store.getConfigPath(), JSON.stringify(raw, null, 2), 'utf8')

    const store2 = new ConfigStore({ hrWorkspace: dir })
    expect(store2.getDisabledPlatformsSync()).toEqual(['liepin', '51job'])
    expect(store2.getEnabledPlatformsSync()).toEqual(['boss', 'zhilian'])
    expect(store2.isPlatformDisabledSync('liepin')).toBe(true)
    expect(store2.isPlatformDisabledSync('51job')).toBe(true)
    expect(store2.isPlatformDisabledSync('boss')).toBe(false)
    expect(store2.getAutoOpenBotsOnStartupSync()).toBe(false)

    const loaded = await store2.getConfig()
    expect(loaded.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(loaded.autoOpenBotsOnStartup).toBe(false)
  })
})

describe('Item #294: BotVisibilityReconciler reversible parking & safety', () => {
  it('parks @liepin & @job51 losslessly with 0600 perms, is idempotent, protects non-specialists, and restores exact records', async () => {
    const dir = await makeTempDir()
    const botsJsonPath = path.join(dir, 'bots.json')
    const parkedBotsPath = path.join(dir, 'parked-bots.json')
    await writeJson(botsJsonPath, makeSampleBotsDoc())

    // 1. Park liepin & 51job
    const res1 = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath,
      disabledPlatforms: ['liepin', '51job']
    })
    expect(res1.skipped).toBe(false)
    expect(res1.changed).toBe(true)
    expect(res1.parkedHandles).toEqual(['liepin', 'job51'])
    expect(res1.restoredHandles).toEqual([])

    const afterPark = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      version: number
      bots: Array<{ handle: string; id: string }>
    }
    expect(afterPark.version).toBe(11)
    expect(afterPark.bots.map((b) => b.handle)).toEqual(['zp', 'zhilian', 'boss', 'beisen', 'xs'])

    const parked = await readParkedBotsFile(parkedBotsPath)
    expect(Object.keys(parked.bots).sort()).toEqual(['job51', 'liepin'])
    expect(parked.bots.liepin.record.id).toBe('bot-liepin')
    expect(parked.bots.liepin.record.sessionId).toBe('sess-liepin-orig')
    expect(parked.bots.liepin.record.model).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(parked.bots.job51.record.id).toBe('bot-job51')
    expect(parked.bots.job51.record.sessionId).toBe('sess-job51-orig')

    if (process.platform !== 'win32') {
      const parkedMode = (await fs.stat(parkedBotsPath)).mode & 0o777
      const botsMode = (await fs.stat(botsJsonPath)).mode & 0o777
      expect(parkedMode).toBe(0o600)
      expect(botsMode).toBe(0o600)
    }

    // 2. Idempotent repeat: ZERO version bump, changed=false
    const res2 = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath,
      disabledPlatforms: ['liepin', '51job']
    })
    expect(res2.changed).toBe(false)
    const afterIdempotent = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as { version: number }
    expect(afterIdempotent.version).toBe(11)

    // 3. Re-enable all -> exact records restored
    const res3 = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath,
      disabledPlatforms: []
    })
    expect(res3.changed).toBe(true)
    expect(res3.restoredHandles).toEqual(['liepin', 'job51'])

    const afterRestore = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      version: number
      bots: Array<Record<string, unknown>>
    }
    expect(afterRestore.version).toBe(12)
    const restoredLiepin = afterRestore.bots.find((b) => b.handle === 'liepin')
    const restoredJob51 = afterRestore.bots.find((b) => b.handle === 'job51')
    expect(restoredLiepin?.id).toBe('bot-liepin')
    expect(restoredLiepin?.sessionId).toBe('sess-liepin-orig')
    expect(restoredLiepin?.model).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(restoredLiepin?.connections).toEqual([{ app: 'app-1' }])
    expect(restoredJob51?.id).toBe('bot-job51')
    expect(restoredJob51?.sessionId).toBe('sess-job51-orig')

    const parkedAfterRestore = await readParkedBotsFile(parkedBotsPath)
    expect(Object.keys(parkedAfterRestore.bots)).toEqual([])
  })

  it('never parks role=primary even if handle collides', async () => {
    const dir = await makeTempDir()
    const botsJsonPath = path.join(dir, 'bots.json')
    const parkedBotsPath = path.join(dir, 'parked-bots.json')
    await writeJson(botsJsonPath, {
      version: 1,
      bots: [{ id: 'p1', handle: 'liepin', name: 'Primary', role: 'primary' }]
    })
    const res = await reconcileBotVisibilityFiles({
      botsJsonPath,
      parkedBotsPath,
      disabledPlatforms: ['liepin']
    })
    expect(res.changed).toBe(false)
    expect(res.parkedHandles).toEqual([])
  })
})

describe('Item #294: Host services zero-probe, zero-noise, guards, prompt & HTTP API', () => {
  it('skips disabled platforms in coordinator hydration/whoami, blocker watcher, diagnostics, incident reporter, tools, and HTTP API', async () => {
    const dir = await makeTempDir()
    const stateRoot = path.join(dir, 'state')
    const botsDir = path.join(dir, 'bots')
    const botsJsonPath = path.join(botsDir, 'bots.json')
    const fakeCliDir = path.join(dir, 'fake-cli')
    for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      const bin = path.join(fakeCliDir, 'packages', p, 'bin', `recruit-${p}.mjs`)
      await fs.mkdir(path.dirname(bin), { recursive: true })
      await fs.writeFile(bin, '// stub\n', 'utf8')
    }
    await writeJson(botsJsonPath, makeSampleBotsDoc())
    // Seed session files + platform-stop.json on liepin & 51job to prove ZERO hydration/probe/noise
    const liepinSessionPath = path.join(dir, 'sessions', 'liepin.json')
    await writeJson(liepinSessionPath, {
      schemaVersion: 1,
      platform: 'liepin',
      source: 'desktop-browser-oneway',
      updatedAt: new Date().toISOString(),
      userAgent: 'UA',
      cookieJar: [{ name: 'lt_auth', value: 'x', domain: '.liepin.com', path: '/', hostOnly: false, secure: true, httpOnly: true }]
    })
    await writeJson(path.join(stateRoot, '51job-operations', 'session.json'), {
      cookies: [{ name: 'c', value: 'v' }]
    })
    await writeJson(path.join(stateRoot, 'liepin-operations', 'platform-stop.json'), {
      code: 'LIEPIN_RISK_BLOCKED',
      observedAt: new Date().toISOString()
    })
    await writeJson(path.join(stateRoot, '51job-operations', 'account.lock'), {
      pid: 999999,
      operation: 'greet',
      requestId: 'req-51-old',
      startedAt: '2026-01-01T00:00:00.000Z'
    })

    const cliInvocations: string[] = []
    const cliExecutor = vi.fn(async (cmd: string, args: readonly string[]) => {
      cliInvocations.push(`${cmd} ${args.join(' ')}`)
      if (args.includes('-v')) {
        return { exitCode: 0, stdout: 'v24.14.1\n', stderr: '', durationMs: 2 }
      }
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ ok: true, data: { issues: [], accountName: 'Tester' } })}\n`,
        stderr: '',
        durationMs: 5
      }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: fakeCliDir,
      liepinSessionPath,
      platformStateRoot: stateRoot,
      cliExecutor,
      blockerWatcherOptions: { botsCacheDir: botsDir, ticketPollIntervalMs: 0, platformPollIntervalMs: 0 },
      botVisibilityOptions: { botsJsonPath },
      incidentReporterOptions: { pollIntervalMs: 0 }
    })

    await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })

    // 1. Coordinator hydration + live probe skips liepin & 51job (0 CLI spawns!)
    const hydrated = await host.coordinator.hydrateExistingSessionsFromDisk()
    expect(hydrated).toEqual([])
    const verified = await host.coordinator.verifyHydratedSessionsLive()
    expect(verified).toEqual([])
    expect(cliInvocations).toEqual([])
    expect(host.coordinator.listChannels().map((c) => c.platform)).toEqual(['boss', 'zhilian'])
    expect(host.coordinator.getAllStatuses().map((s) => s.platform)).toEqual(['boss', 'zhilian'])

    // 2. NodeCliRunner defense-in-depth blocks liepin/51job with 0 child processes
    const cliBlocked = await host.cliRunner.whoami()
    expect(cliBlocked.ok).toBe(false)
    expect(cliBlocked.errorCode).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(cliInvocations).toEqual([])

    // 3. Tools guard & recruit_channel_accounts filtering
    const accountsRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {})) as {
      slots: Array<{ platform: PlatformId }>
    }
    expect(accountsRes.slots.map((s) => s.platform)).toEqual(['boss', 'zhilian'])
    await expect(
      host.toolRegistry.invokeTool('recruit_channel_accounts', { platform: 'liepin' })
    ).rejects.toThrow(/暂未开放|PLATFORM_DISABLED_ON_DEVICE/)
    await expect(
      host.toolRegistry.invokeTool('recruit_channel_whoami', { platform: '51job' })
    ).rejects.toThrow(/暂未开放|PLATFORM_DISABLED_ON_DEVICE/)

    // 4. Blocker watcher emits ZERO alerts for liepin/51job files or disabled tool denials
    const emittedBlockers: unknown[] = []
    host.blockerWatcher.subscribe((ev) => emittedBlockers.push(ev))
    await host.blockerWatcher.scanOnce()
    host.blockerWatcher.observeToolOrCliBlocker({
      platform: 'liepin',
      errorCode: PLATFORM_DISABLED_ON_DEVICE_CODE,
      errorMessage: 'disabled'
    })
    expect(host.blockerWatcher.listActiveAlerts()).toEqual([])
    expect(emittedBlockers).toEqual([])

    // 5. Diagnostics omits liepin & 51job and probes boss CLI instead of liepin
    const diag = await runRecruitingDiagnostics({
      configStore: host.configStore,
      zhiyuClient: host.zhiyuClient,
      channelCoordinator: host.coordinator,
      cliRunner: host.cliRunner,
      executor: cliExecutor
    })
    const diagIds = diag.items.map((i) => i.id)
    expect(diagIds).not.toContain('liepin')
    expect(diagIds).not.toContain('51job')
    expect(diagIds).toContain('boss')
    expect(diagIds).toContain('zhilian')
    const cliDiag = diag.items.find((i) => i.id === 'liepin_cli')
    expect(cliDiag?.status).toBe('pass')
    expect(cliDiag?.label).toContain('recruit-boss')

    // 6. IncidentReporter ignores disabled platforms
    const reporter = new IncidentReporter({
      configStore: host.configStore,
      platformStateRoot: stateRoot,
      pollIntervalMs: 0
    })
    const diagSnap = await reporter.collectSanitizedDiagnostics()
    expect(diagSnap.platformStops.liepin.present).toBe(false)
    expect(diagSnap.lockCounts['51job']).toBe(0)

    // 7. HTTP API routes: preferences, channels, accounts, and 403 rejection on disabled platforms
    const prefsGet = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/preferences'
    })
    expect(prefsGet.status).toBe(200)
    expect((prefsGet.body as { data: { disabledPlatforms: string[]; autoOpenBotsOnStartup: boolean } }).data.disabledPlatforms).toEqual(['liepin', '51job'])
    expect((prefsGet.body as { data: { autoOpenBotsOnStartup: boolean } }).data.autoOpenBotsOnStartup).toBe(true)

    const chGet = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/channels'
    })
    expect(chGet.status).toBe(200)
    const chData = (chGet.body as { data: { descriptors: Array<{ platform: string }>; disabledPlatforms: string[] } }).data
    expect(chData.descriptors.map((d) => d.platform)).toEqual(['boss', 'zhilian'])
    expect(chData.disabledPlatforms).toEqual(['liepin', '51job'])

    const modeBlocked = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/liepin/mode',
      body: { mode: 'human_gui' }
    })
    expect(modeBlocked.status).toBe(403)
    expect((modeBlocked.body as { error: { code: string } }).error.code).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)

    // PATCH /preferences triggers BotVisibilityReconciler
    const prefsPatch = await host.httpRouter.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/preferences',
      body: { disabledPlatforms: ['liepin', '51job'], autoOpenBotsOnStartup: false }
    })
    expect(prefsPatch.status).toBe(200)
    const liveBotsAfterPatch = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      bots: Array<{ handle: string }>
    }
    expect(liveBotsAfterPatch.bots.map((b) => b.handle)).not.toContain('liepin')
    expect(liveBotsAfterPatch.bots.map((b) => b.handle)).not.toContain('job51')

    // Mobile bridge /health exposes additive disabledPlatforms & enabledPlatforms
    const bridgeInfo = await host.mobileBridge.start()
    const healthRes = await fetch(`http://127.0.0.1:${bridgeInfo.port}/recruiting-mobile/health`, {
      headers: { 'x-recruiting-internal-token': bridgeInfo.token }
    })
    const healthJson = (await healthRes.json()) as {
      disabledPlatforms: string[]
      enabledPlatforms: string[]
    }
    expect(healthJson.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(healthJson.enabledPlatforms).toEqual(['boss', 'zhilian'])

    host.dispose()
  })

  it('enforces evaluateDisabledPlatformGuard across tools, bot_send_message, bot_schedule, and shell + injects dynamic @zp prompt', async () => {
    const disabled: PlatformId[] = ['liepin', '51job']
    expect(evaluateDisabledPlatformGuard('recruit_liepin_whoami', {}, disabled)?.code).toBe(
      PLATFORM_DISABLED_ON_DEVICE_CODE
    )
    expect(
      evaluateDisabledPlatformGuard('recruit_channel_search', { platform: '51job' }, disabled)?.code
    ).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(
      evaluateDisabledPlatformGuard('recruit_channel_search', { platform: 'boss' }, disabled)
    ).toBeNull()
    expect(
      evaluateDisabledPlatformGuard('bot_send_message', { to: '@liepin', text: 'hi' }, disabled)?.code
    ).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(
      evaluateDisabledPlatformGuard('bot_send_message', { to: 'job51', text: 'hi' }, disabled)?.code
    ).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(
      evaluateDisabledPlatformGuard('bot_send_message', { to: '@boss', text: 'hi' }, disabled)
    ).toBeNull()
    expect(
      evaluateDisabledPlatformGuard('bot_schedule', { bot: 'liepin', prompt: 'run' }, disabled)?.code
    ).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(
      evaluateDisabledPlatformGuard('bash', { command: 'node recruit-51job.mjs whoami' }, disabled)?.code
    ).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)
    expect(
      evaluateDisabledPlatformGuard('bash', { command: 'node recruit-boss.mjs whoami' }, disabled)
    ).toBeNull()

    // Prompt checks: default [] has no section 13; restricted includes section 13
    const defaultPrompt = buildRecruitingSystemPrompt(true, { disabledPlatforms: [] })
    expect(defaultPrompt).not.toContain('本机招聘平台与专员开放范围')
    const restrictedPrompt = buildRecruitingSystemPrompt(true, { disabledPlatforms: disabled })
    expect(restrictedPrompt).toContain('本机招聘平台与专员开放范围')
    expect(restrictedPrompt).toContain('BOSS直聘（@boss）')
    expect(restrictedPrompt).toContain('智联招聘（@zhilian）')
    expect(restrictedPrompt).toContain('猎聘（@liepin）')
    expect(restrictedPrompt).toContain('前程无忧（@job51）')

    // Cordis dsh-plugin live guard + dynamic prompt refresh via PATCH /api/recruiting/preferences
    const dir = await makeTempDir()
    const botsJsonPath = path.join(dir, 'bots.json')
    await writeJson(botsJsonPath, makeSampleBotsDoc())
    let guardFn: ((exec: DshToolExecution) => unknown) | null = null
    let promptText = ''
    let webHandler:
      | ((
          req: IncomingMessage,
          res: ServerResponse,
          peer?: { principal: { kind: string } }
        ) => Promise<void>)
      | null = null
    const disposers: Array<() => void> = []
    const fakeCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: (fn) => {
          guardFn = fn
          return () => undefined
        }
      },
      webServer: {
        register: (route) => {
          webHandler = route.handler as typeof webHandler
          return () => undefined
        }
      },
      systemPrompt: {
        section: (sec) => {
          promptText = sec.text
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => undefined
      },
      inject: (deps, cb) => {
        if (deps.includes('systemPrompt') || deps.includes('webServer')) {
          void cb(fakeCtx)
        }
      },
      on: () => () => undefined
    }

    await applyRecruitingDshPlugin(fakeCtx, {
      hrWorkspace: dir,
      skipStartupHydration: true,
      skipMobileBridge: true,
      botVisibilityOptions: { botsJsonPath },
      dshToolsModule: createFallbackDshToolsModule()
    })

    expect(promptText).not.toContain('本机招聘平台与专员开放范围')
    expect(webHandler).not.toBeNull()

    // Trigger PATCH /api/recruiting/preferences through the mounted Cordis webServer route
    const patchBody = JSON.stringify({ disabledPlatforms: ['liepin', '51job'] })
    const fakeReq = {
      method: 'PATCH',
      url: '/api/recruiting/preferences',
      headers: { 'content-type': 'application/json' },
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(patchBody, 'utf8')
      }
    } as unknown as IncomingMessage
    let statusCode = 0
    let resText = ''
    const fakeRes = {
      writeHead: (code: number) => {
        statusCode = code
      },
      end: (chunk?: string | Buffer) => {
        if (chunk) resText += String(chunk)
      }
    } as unknown as ServerResponse

    const invokeWebHandler = webHandler as unknown as (
      req: IncomingMessage,
      res: ServerResponse,
      peer?: { principal: { kind: string } }
    ) => Promise<void>
    await invokeWebHandler(fakeReq, fakeRes, { principal: { kind: 'owner' } })
    expect(statusCode).toBe(200)
    expect(resText).toContain('"disabledPlatforms":["liepin","51job"]')
    expect(promptText).toContain('本机招聘平台与专员开放范围')

    const denied = guardFn?.({
      callId: 'c1',
      name: 'bot_send_message',
      arguments: { to: '@job51', text: 'search' },
      signal: new AbortController().signal
    }) as { info?: { code?: string } } | undefined
    expect(denied?.info?.code).toBe(PLATFORM_DISABLED_ON_DEVICE_CODE)

    // Verify bots.json was reconciled by PATCH /preferences (preserving original order of remaining bots)
    const liveBotsAfterPatch = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
      bots: Array<{ handle: string }>
    }
    expect(liveBotsAfterPatch.bots.map((b) => b.handle)).toEqual(['zp', 'zhilian', 'boss', 'beisen', 'xs'])

    for (const d of disposers) d()
  })
})

describe('Item #294: Ops scripts (set-device-platforms.mjs & setup-recruiting-bots.mjs --dry-run)', () => {
  it('runs set-device-platforms.mjs dry-run -> disable -> idempotent -> enable-all round-trip and setup-recruiting-bots --dry-run', async () => {
    const dir = await makeTempDir()
    const workspace = path.join(dir, 'workspace')
    const botsFile = path.join(dir, 'bots.json')
    await writeJson(botsFile, makeSampleBotsDoc())
    const scriptPath = path.join(repoRoot, 'scripts', 'set-device-platforms.mjs')

    // 1. Dry-run does not modify files
    const dryRes = await execFileAsync(process.execPath, [
      scriptPath,
      '--disable',
      'liepin,51job',
      '--workspace',
      workspace,
      '--bots-file',
      botsFile,
      '--dry-run'
    ])
    const dryJson = JSON.parse(dryRes.stdout) as { dryRun: boolean; parkedHandles: string[] }
    expect(dryJson.dryRun).toBe(true)
    expect(dryJson.parkedHandles).toEqual(['liepin', 'job51'])
    const stillSeven = JSON.parse(await fs.readFile(botsFile, 'utf8')) as { bots: unknown[] }
    expect(stillSeven.bots.length).toBe(7)

    // 2. Real disable
    const disRes = await execFileAsync(process.execPath, [
      scriptPath,
      '--disable',
      'liepin,51job',
      '--workspace',
      workspace,
      '--bots-file',
      botsFile
    ])
    const disJson = JSON.parse(disRes.stdout) as {
      disabledPlatforms: string[]
      parkedHandles: string[]
    }
    expect(disJson.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(disJson.parkedHandles).toEqual(['liepin', 'job51'])

    // 3. setup-recruiting-bots.mjs --dry-run respects config.json disabledPlatforms
    const setupScript = path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs')
    const setupDry = await execFileAsync(process.execPath, [
      setupScript,
      '--dry-run',
      '--workspace',
      workspace
    ])
    expect(setupDry.stdout).toContain('disabledPlatforms=[liepin, 51job]')
    expect(setupDry.stdout).toContain('@liepin (role=bot, defaultTeam=team) [PARKED -> parked-bots.json]')
    expect(setupDry.stdout).toContain('@job51 (role=bot, defaultTeam=team) [PARKED -> parked-bots.json]')

    // 4. Re-enable all restores exact original records
    const enRes = await execFileAsync(process.execPath, [
      scriptPath,
      '--enable-all',
      '--workspace',
      workspace,
      '--bots-file',
      botsFile
    ])
    const enJson = JSON.parse(enRes.stdout) as {
      disabledPlatforms: string[]
      restoredHandles: string[]
    }
    expect(enJson.disabledPlatforms).toEqual([])
    expect(enJson.restoredHandles).toEqual(['liepin', 'job51'])

    const finalBots = JSON.parse(await fs.readFile(botsFile, 'utf8')) as {
      bots: Array<{ handle: string; sessionId: string }>
    }
    expect(finalBots.bots.find((b) => b.handle === 'liepin')?.sessionId).toBe('sess-liepin-orig')
    expect(finalBots.bots.find((b) => b.handle === 'job51')?.sessionId).toBe('sess-job51-orig')

    // Keep unused import check satisfied
    expect(BotVisibilityReconciler).toBeDefined()
  })
})

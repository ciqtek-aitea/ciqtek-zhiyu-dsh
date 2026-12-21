import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DSH_BOTS_PANEL_ID,
  installColdStartAutoOpenBots,
  type DshLayoutWithPanelInfoLike
} from '../src/client/lib/cold-start-bots-panel.js'
import { buildRecruitingSystemPrompt } from '../src/host/dsh-plugin.js'
import { evaluateDisabledPlatformGuard } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { readParkedBotsFile } from '../src/host/services/bot-visibility-reconciler.js'
import { PLATFORM_DISABLED_ON_DEVICE_CODE } from '../src/shared/channels.js'

export type Item294EvalId = 'E-294-01' | 'E-294-02' | 'E-294-03'

export interface Item294EvalCaseResult {
  id: Item294EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item294GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item294EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item294EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item294EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-294-'))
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

function makeFleetBotsDoc() {
  return {
    version: 35,
    bots: [
      { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-zhilian', handle: 'zhilian', name: '智联寻聘专员', role: 'bot', team: 'team', sessionId: 'sess-zl' },
      { id: 'bot-liepin', handle: 'liepin', name: '猎聘寻聘专员', role: 'bot', team: 'team', sessionId: 'sess-lp-keep' },
      { id: 'bot-boss', handle: 'boss', name: 'BOSS寻聘专员', role: 'bot', team: 'team', sessionId: 'sess-bs' },
      { id: 'bot-job51', handle: 'job51', name: '前程寻聘专员', role: 'bot', team: 'team', sessionId: 'sess-51-keep' },
      { id: 'bot-beisen', handle: 'beisen', name: '北森流程专员', role: 'bot', team: 'team', sessionId: null },
      { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'bot', sessionId: null }
    ]
  }
}

export async function runItem294GoldenEvalSuite(): Promise<Item294GoldenEvalReport> {
  const cases: Item294EvalCaseResult[] = []

  // E-294-01: Default device keeps all 4 platforms + 6 recruiting bots + @xs active (Gravity Wave / Sensor / Owner Mac parity)
  cases.push(
    await runCase('E-294-01', '默认全开放（disabledPlatforms=[]）保护本机/传感/引力波零回归', async () => {
      return withTempDir(async (dir) => {
        const botsJsonPath = path.join(dir, 'bots.json')
        await writeJson(botsJsonPath, makeFleetBotsDoc())
        const host = createRecruitingHostPlugin({
          hrWorkspace: dir,
          platformStateRoot: path.join(dir, 'state'),
          botVisibilityOptions: { botsJsonPath },
          blockerWatcherOptions: { ticketPollIntervalMs: 0, platformPollIntervalMs: 0 },
          incidentReporterOptions: { pollIntervalMs: 0 }
        })
        const cfg = await host.configStore.getConfig()
        assert(cfg.disabledPlatforms?.length === 0, 'default disabledPlatforms must be []')
        assert(cfg.autoOpenBotsOnStartup === true, 'default autoOpenBotsOnStartup must be true')
        assert(host.coordinator.listChannels().length === 4, 'all 4 channels must remain visible by default')
        const rec = await host.botVisibilityReconciler.reconcile()
        assert(rec.changed === false, 'default reconcile must not modify bots.json')
        const prompt = buildRecruitingSystemPrompt(true, { disabledPlatforms: cfg.disabledPlatforms })
        assert(!prompt.includes('本机招聘平台与专员开放范围'), 'default prompt must not inject restriction rule')
        host.dispose()
        return 'default disabledPlatforms=[] + autoOpenBotsOnStartup=true + 4/4 channels & 7/7 bots untouched'
      })
    })
  )

  // E-294-02: Restricted device (["liepin","51job"]) parks bots, skips probes/blockers, enforces hard guards & dynamic @zp prompt
  cases.push(
    await runCase('E-294-02', '受限设备隐藏猎聘/51job平台与专员：零探测/零噪音/代码级硬拦截/动态总控提示词', async () => {
      return withTempDir(async (dir) => {
        const stateRoot = path.join(dir, 'state')
        const botsDir = path.join(dir, 'bots')
        const botsJsonPath = path.join(botsDir, 'bots.json')
        await writeJson(botsJsonPath, makeFleetBotsDoc())
        await writeJson(path.join(stateRoot, 'liepin-operations', 'platform-stop.json'), {
          code: 'LIEPIN_RISK_BLOCKED',
          observedAt: new Date().toISOString()
        })
        let cliCalls = 0
        const host = createRecruitingHostPlugin({
          hrWorkspace: dir,
          platformStateRoot: stateRoot,
          botVisibilityOptions: { botsJsonPath },
          blockerWatcherOptions: { botsCacheDir: botsDir, ticketPollIntervalMs: 0, platformPollIntervalMs: 0 },
          incidentReporterOptions: { pollIntervalMs: 0 },
          cliExecutor: async () => {
            cliCalls += 1
            return { exitCode: 0, stdout: '{"ok":true}\n', stderr: '', durationMs: 1 }
          }
        })
        await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        const rec = await host.botVisibilityReconciler.reconcile()
        assert(rec.parkedHandles.join(',') === 'liepin,job51', 'must park liepin & job51')

        const botsLive = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
          bots: Array<{ handle: string }>
        }
        assert(!botsLive.bots.some((b) => b.handle === 'liepin' || b.handle === 'job51'), 'hidden bots must leave bots.json')
        assert(botsLive.bots.some((b) => b.handle === 'boss') && botsLive.bots.some((b) => b.handle === 'zhilian'), 'boss/zhilian must stay')

        await host.coordinator.hydrateExistingSessionsFromDisk()
        await host.coordinator.verifyHydratedSessionsLive()
        assert(cliCalls === 0, 'disabled platforms must trigger 0 startup CLI probes')

        await host.blockerWatcher.scanOnce()
        assert(host.blockerWatcher.listActiveAlerts().length === 0, 'disabled platform stop file must emit 0 blocker alerts')

        const g1 = evaluateDisabledPlatformGuard('bot_send_message', { to: '@liepin' }, ['liepin', '51job'])
        const g2 = evaluateDisabledPlatformGuard('recruit_channel_search', { platform: '51job' }, ['liepin', '51job'])
        const g3 = evaluateDisabledPlatformGuard('bash', { command: 'node recruit-liepin.mjs whoami' }, ['liepin', '51job'])
        assert(g1?.code === PLATFORM_DISABLED_ON_DEVICE_CODE, 'bot_send_message @liepin must be blocked')
        assert(g2?.code === PLATFORM_DISABLED_ON_DEVICE_CODE, 'recruit_channel_search 51job must be blocked')
        assert(g3?.code === PLATFORM_DISABLED_ON_DEVICE_CODE, 'shell recruit-liepin must be blocked')

        const prompt = buildRecruitingSystemPrompt(true, { disabledPlatforms: ['liepin', '51job'] })
        assert(prompt.includes('BOSS直聘（@boss）') && prompt.includes('猎聘（@liepin）'), 'dynamic prompt must list enabled vs disabled')

        host.dispose()
        return 'parked=[liepin,job51], 0 probes, 0 blocker noise, 3/3 hard guards PLATFORM_DISABLED_ON_DEVICE'
      })
    })
  )

  // E-294-03: Reversible restore + one-shot Cold-Start Auto-Open Bots Panel invariants
  cases.push(
    await runCase('E-294-03', '可逆无损恢复 parked-bots + 冷启动自动打开 Bots 面板一次且不抢用户焦点', async () => {
      return withTempDir(async (dir) => {
        const botsJsonPath = path.join(dir, 'bots.json')
        await writeJson(botsJsonPath, makeFleetBotsDoc())
        const host = createRecruitingHostPlugin({
          hrWorkspace: dir,
          platformStateRoot: path.join(dir, 'state'),
          botVisibilityOptions: { botsJsonPath },
          blockerWatcherOptions: { ticketPollIntervalMs: 0, platformPollIntervalMs: 0 },
          incidentReporterOptions: { pollIntervalMs: 0 }
        })

        // Park then restore
        await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
        await host.botVisibilityReconciler.reconcile()
        const parkedBefore = await readParkedBotsFile(host.botVisibilityReconciler.getParkedBotsPath())
        assert(parkedBefore.bots.liepin?.record.sessionId === 'sess-lp-keep', 'parked record must preserve sessionId')

        await host.configStore.updateConfig({ disabledPlatforms: [] })
        const restored = await host.botVisibilityReconciler.reconcile()
        assert(restored.restoredHandles.join(',') === 'liepin,job51', 're-enable must restore both bots')
        const liveAfter = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
          bots: Array<{ handle: string; id: string; sessionId: string | null }>
        }
        assert(liveAfter.bots.find((b) => b.handle === 'liepin')?.sessionId === 'sess-lp-keep', 'liepin sessionId restored')
        assert(liveAfter.bots.find((b) => b.handle === 'job51')?.sessionId === 'sess-51-keep', 'job51 sessionId restored')

        // Cold-start auto-open controller: opens once on activePanelId===null, skips when disabled
        let active: string | null = null
        let mounted = false
        const calls: Array<string | null> = []
        const layout: DshLayoutWithPanelInfoLike = {
          selectPanel: (id) => {
            calls.push(id)
            active = id
            if (id === DSH_BOTS_PANEL_ID) mounted = true
          },
          panelInfo: { getSnapshot: () => ({ activePanelId: active }) }
        }
        const dispose = installColdStartAutoOpenBots({
          layout,
          getPreferences: async () => ({ autoOpenBotsOnStartup: true }),
          fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
          rootNode: {
            querySelector: () => (mounted ? ({} as Element) : null)
          } as unknown as ParentNode,
          guardKey: null
        })
        await new Promise((r) => setTimeout(r, 25))
        assert(calls.length === 1 && calls[0] === DSH_BOTS_PANEL_ID, 'cold start must open bots panel once')
        dispose()

        const callsOff: Array<string | null> = []
        const disposeOff = installColdStartAutoOpenBots({
          layout: {
            selectPanel: (id) => callsOff.push(id),
            panelInfo: { getSnapshot: () => ({ activePanelId: null }) }
          },
          getPreferences: async () => ({ autoOpenBotsOnStartup: false }),
          fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
          rootNode: null,
          guardKey: null
        })
        await new Promise((r) => setTimeout(r, 25))
        assert(callsOff.length === 0, 'autoOpenBotsOnStartup=false must not call selectPanel')
        disposeOff()

        host.dispose()
        return 'lossless restore verified (sessionIds preserved) + cold-start selectPanel("bots") one-shot verified'
      })
    })
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)

  return {
    suite: 'Item #294 Per-Device Platform/Bot Visibility & Cold-Start Bots Panel Golden Eval (E-294-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

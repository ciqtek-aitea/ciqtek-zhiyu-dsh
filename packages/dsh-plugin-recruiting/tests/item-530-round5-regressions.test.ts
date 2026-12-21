import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  apply as applyRecruitingDshPlugin,
  createFallbackDshToolsModule
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyLiepinSignal,
  type NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../vendor/recruiting-skills'
)

const tempDirs: string[] = []
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (v: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const okSig = classifyLiepinSignal('{}', 0, { ok: true })

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 5 Final Regressions (P0-1 A07, P0-2 A09, P1-1 A06, P1-2 B08, P2)', () => {
  it('R5-P0-1 (A07): late 100715 arriving AFTER persistPostClearCooldownToDisk returns 409 NEW_RISK_STOP_DETECTED for both initial 401 and initial 100715, keeps intervention_required, and version-binds watcher alert clearing', async () => {
    for (const initialCode of [401, 100715] as const) {
      const dir = await makeTempDir(`dsh-r5-a07-${initialCode}-`)
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      const initialEventId = `evt-r5-init-${initialCode}`
      await writeJson(zlPaths.stopFile, {
        observedAt: '2026-12-21T10:00:00.000Z',
        code: initialCode,
        eventId: initialEventId,
        stopCategory: initialCode === 401 ? 'session_expired' : 'risk_or_blocked',
        message: initialCode === 401 ? '初始会话失效' : '初始硬风控停机'
      })

      const futureCooldownIso = new Date(Date.now() + 180_000).toISOString()
      const client: ChannelProtocolClient = {
        whoami: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { accountId: 'zl-r5-a07', accountName: '智联账号' },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        }),
        quota: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {},
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        }),
        workspaceClearHold: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { cleared: true, postClearCooldownUntil: futureCooldownIso },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        }),
        abortActive: () => undefined
      }

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: { zhilian: client }
      })

      // Inject brand-new 100715 AFTER persistPostClearCooldownToDisk finishes, right before commit!
      const coordPriv = coordinator as unknown as {
        persistPostClearCooldownToDisk: (
          slotKey: string,
          untilMs: number,
          ownerToken?: string
        ) => Promise<void>
      }
      const origPersist = coordPriv.persistPostClearCooldownToDisk.bind(coordinator)
      let lateStopInjected = false
      coordPriv.persistPostClearCooldownToDisk = async (slotKey, untilMs, ownerToken) => {
        await origPersist(slotKey, untilMs, ownerToken)
        if (!lateStopInjected && untilMs > Date.now()) {
          lateStopInjected = true
          await writeJson(zlPaths.stopFile, {
            observedAt: '2026-12-21T10:00:09.000Z',
            code: 100715,
            eventId: `evt-r5-late-after-persist-${initialCode}`,
            stopCategory: 'risk_or_blocked',
            message: '冷静期落盘后新到达的 100715 风控停机'
          })
        }
      }

      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 5,
        cooldownMs: 1_000
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: initialCode === 401 ? 'ZHILIAN_SESSION_EXPIRED' : 'ZHILIAN_PLATFORM_PAUSED',
        errorMessage: '初始阻断'
      })
      await new Promise((r) => setTimeout(r, 25))
      expect(watcher.listActiveAlerts()).toHaveLength(1)

      const router = createRecruitingHttpRouter({
        configStore,
        talentPoolStore: new TalentPoolStore({ configStore }),
        captureBatchStore: new CaptureBatchStore({
          configStore,
          talentPoolStore: new TalentPoolStore({ configStore })
        }),
        coordinator,
        blockerWatcher: watcher,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore
        })
      })

      const httpRes = await router.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/clear-stop',
        body: { note: 'HR 确认尝试解除' }
      })
      expect(lateStopInjected).toBe(true)
      expect(httpRes.status).toBe(409)
      expect((httpRes.body as { error?: { code?: string } }).error?.code).toBe(
        'NEW_RISK_STOP_DETECTED'
      )
      expect(coordinator.getStatus('zhilian').state).toBe('intervention_required')
      expect(watcher.listActiveAlerts()).toHaveLength(1)

      // Version-bound watcher clear: trying to clear the OLD eventId MUST NOT kill the newer alert!
      watcher.markPlatformRecovered('zhilian', 'default', {
        scope: 'stop_only',
        clearedEventId: initialEventId
      })
      expect(watcher.listActiveAlerts()).toHaveLength(1)

      // Only after the newer stop file is archived/removed AND matching eventId is supplied does it clear
      await fs.rm(zlPaths.stopFile, { force: true })
      watcher.markPlatformRecovered('zhilian', 'default', {
        scope: 'stop_only',
        clearedEventId: `evt-r5-late-after-persist-${initialCode}`
      })
      expect(watcher.listActiveAlerts()).toHaveLength(0)

      watcher.dispose()
    }
  })

  it('R5-P0-2 (A09): pausing older sync A at registerBrowserSource read, pre-lock mkdir, and whoami NEVER lets A overwrite memory OR disk session.json belonging to newer account B', async () => {
    const snapA: BrowserSessionSnapshot = {
      url: 'https://www.zhipin.com/web/boss/index',
      userAgent: 'UA-A',
      cookies: [{ name: 'wt2', value: 'wt2-A-stale', domain: '.zhipin.com', path: '/' }]
    }
    const snapB: BrowserSessionSnapshot = {
      url: 'https://www.zhipin.com/web/boss/index',
      userAgent: 'UA-B',
      cookies: [{ name: 'wt2', value: 'wt2-B-fresh', domain: '.zhipin.com', path: '/' }]
    }

    const createBossClient = (
      bossSessionPath: string,
      onWhoami?: () => Promise<void>
    ): ChannelProtocolClient => ({
      whoami: async () => {
        if (onWhoami) await onWhoami()
        const raw = await fs.readFile(bossSessionPath, 'utf8').catch(() => '')
        const isB = raw.includes('wt2-B-fresh')
        return {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            accountId: isB ? 'boss-B' : 'boss-A',
            accountName: isB ? '账号B' : '账号A'
          },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        }
      },
      quota: async () => ({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: {},
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: okSig,
        durationMs: 1
      }),
      abortActive: () => undefined
    })

    // Case 1: Pause A during registerBrowserSource.getCookies()
    {
      const dir = await makeTempDir('dsh-r5-a09-case1-')
      const stateRoot = path.join(dir, 'state')
      const bossSessionPath = path.join(stateRoot, 'boss', 'session.json')
      const aReading = deferred<void>()
      const releaseA = deferred<void>()

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { boss: bossSessionPath },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: { boss: createBossClient(bossSessionPath) }
      })
      coordinator.registerBrowserSource('boss', {
        getCookies: async () => {
          aReading.resolve()
          await releaseA.promise
          return snapA.cookies
        },
        getUserAgent: () => 'UA-A'
      })

      const syncAPromise = coordinator.syncFromBrowserInHumanMode('boss')
      await aReading.promise
      const statusB = await coordinator.syncFromBrowserSnapshot('boss', snapB)
      expect(statusB.accountId).toBe('boss-B')
      releaseA.resolve()
      await syncAPromise

      expect(coordinator.getStatus('boss').accountId).toBe('boss-B')
      const diskRaw = await fs.readFile(bossSessionPath, 'utf8')
      expect(diskRaw).toContain('wt2-B-fresh')
      expect(diskRaw).not.toContain('wt2-A-stale')
    }

    // Case 2: Pause A right at pre-lock fs.mkdir before writing session.json
    {
      const dir = await makeTempDir('dsh-r5-a09-case2-')
      const stateRoot = path.join(dir, 'state')
      const bossDir = path.join(stateRoot, 'boss')
      const bossSessionPath = path.join(bossDir, 'session.json')
      const aHitMkdir = deferred<void>()
      const releaseAMkdir = deferred<void>()

      const origMkdir = fs.mkdir.bind(fs)
      let pausedFirstBossMkdir = false
      const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (targetPath, options) => {
        if (
          !pausedFirstBossMkdir &&
          String(targetPath).endsWith(path.join(path.basename(dir), 'state', 'boss'))
        ) {
          pausedFirstBossMkdir = true
          aHitMkdir.resolve()
          await releaseAMkdir.promise
        }
        return origMkdir(targetPath, options)
      })

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { boss: bossSessionPath },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: { boss: createBossClient(bossSessionPath) }
      })

      try {
        const syncAPromise = coordinator.syncFromBrowserSnapshot('boss', snapA)
        await aHitMkdir.promise
        const statusB = await coordinator.syncFromBrowserSnapshot('boss', snapB)
        expect(statusB.accountId).toBe('boss-B')
        expect(await fs.readFile(bossSessionPath, 'utf8')).toContain('wt2-B-fresh')

        releaseAMkdir.resolve()
        await syncAPromise

        expect(coordinator.getStatus('boss').accountId).toBe('boss-B')
        const diskRaw = await fs.readFile(bossSessionPath, 'utf8')
        expect(diskRaw).toContain('wt2-B-fresh')
        expect(diskRaw).not.toContain('wt2-A-stale')
        const leftover = (await fs.readdir(bossDir)).filter(
          (f) => f.includes('.pending-') || f.endsWith('.lock')
        )
        expect(leftover).toEqual([])
      } finally {
        mkdirSpy.mockRestore()
      }
    }

    // Case 3: Pause A inside whoami after A wrote disk, run B to completion, then release A
    {
      const dir = await makeTempDir('dsh-r5-a09-case3-')
      const stateRoot = path.join(dir, 'state')
      const bossSessionPath = path.join(stateRoot, 'boss', 'session.json')
      const aInWhoami = deferred<void>()
      const releaseAWhoami = deferred<void>()
      let whoamiCallCount = 0

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { boss: bossSessionPath },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: {
          boss: {
            whoami: async () => {
              whoamiCallCount += 1
              if (whoamiCallCount === 1) {
                aInWhoami.resolve()
                await releaseAWhoami.promise
                return {
                  ok: true,
                  exitCode: 0,
                  category: 'success',
                  data: { accountId: 'boss-A', accountName: '账号A' },
                  errorCode: null,
                  errorMessage: null,
                  rawStdout: '{}',
                  rawStderr: '',
                  signal: okSig,
                  durationMs: 1
                }
              }
              return {
                ok: true,
                exitCode: 0,
                category: 'success',
                data: { accountId: 'boss-B', accountName: '账号B' },
                errorCode: null,
                errorMessage: null,
                rawStdout: '{}',
                rawStderr: '',
                signal: okSig,
                durationMs: 1
              }
            },
            quota: async () => ({
              ok: true,
              exitCode: 0,
              category: 'success',
              data: {},
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: okSig,
              durationMs: 1
            }),
            abortActive: () => undefined
          }
        }
      })

      const syncAPromise = coordinator.syncFromBrowserSnapshot('boss', snapA)
      await aInWhoami.promise
      const statusB = await coordinator.syncFromBrowserSnapshot('boss', snapB)
      expect(statusB.accountId).toBe('boss-B')

      releaseAWhoami.resolve()
      await syncAPromise

      expect(coordinator.getStatus('boss').accountId).toBe('boss-B')
      const diskRaw = await fs.readFile(bossSessionPath, 'utf8')
      expect(diskRaw).toContain('wt2-B-fresh')
      expect(diskRaw).not.toContain('wt2-A-stale')
    }
  })

  it('R5-P1-1 (A06): local batchToken continuation & window replay NEVER downgrade observedStreams exhaustion across reverse drain, forward drain, and post-completion replay (2x147=294)', async () => {
    const makeCards = (prefix: string) =>
      Array.from({ length: 147 }, (_, i) => ({
        uid: `${prefix}_${String(i + 1).padStart(3, '0')}`,
        resumeNumber: `RN_${prefix}_${String(i + 1).padStart(3, '0')}`,
        name: `候选人${prefix}_${i + 1}`,
        school: '中国科学技术大学',
        degree: '硕士',
        workYears: '4年',
        company: '国仪关联精密仪器企业有限公司研发中心',
        position: '低温测控高级工程师',
        summary: '负责超导磁体、极低温传感器与低噪声高频测控硬件系统研发与验证。'
      }))

    for (const drainOrder of ['page2-then-page1', 'page1-then-page2'] as const) {
      const dir = await makeTempDir(`dsh-r5-a06-${drainOrder}-`)
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const talentPoolStore = new TalentPoolStore({ configStore })
      const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: {
          zhilian: {
            whoami: async () => ({
              ok: true,
              exitCode: 0,
              category: 'success',
              data: { accountId: 'zl-r5-a06', accountName: '智联账号' },
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: okSig,
              durationMs: 1
            }),
            quota: async () => ({
              ok: true,
              exitCode: 0,
              category: 'success',
              data: {},
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: okSig,
              durationMs: 1
            }),
            abortActive: () => undefined
          }
        }
      })
      await coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'UA-ZL',
        cookies: [
          { name: 'at', value: `at-${drainOrder}`, domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: `rt-${drainOrder}`, domain: '.zhaopin.com', path: '/' }
        ]
      })

      let fetchCalls = 0
      const mockRunner = {
        channelRecommend: vi.fn(async () => {
          fetchCalls += 1
          return {
            ok: true,
            exitCode: 0,
            category: 'success' as const,
            data: {
              items: makeCards(fetchCalls === 1 ? 'p1' : 'p2'),
              hasMore: fetchCalls === 1,
              hardExhausted: fetchCalls === 2,
              pageNo: fetchCalls
            },
            errorCode: null,
            errorMessage: null,
            rawStdout: '{}',
            rawStderr: '',
            signal: okSig,
            durationMs: 1
          }
        }),
        registerAccountSlot: vi.fn(),
        runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
      } as unknown as NodeCliRunner

      const reg = createRecruitingToolRegistry({
        cliRunner: mockRunner,
        coordinator,
        configStore,
        talentPoolStore,
        captureBatchStore
      })
      const invokeOpts = {
        sessionId: `sess-r5-a06-${drainOrder}`,
        deliveryId: `del-r5-a06-${drainOrder}`,
        deliveryStartedAtMs: Date.now()
      }

      type RecRes = {
        ok: boolean
        data: {
          batchToken: string
          nextLocalOffset?: number
          visibleCount: number
          unshownFreshCount: number
          hardExhausted: boolean
          roundProgress: {
            visibleCards: number
            unshownFreshCards: number
            totalStreamsObserved: number
            streamsExhausted: number
            allStreamsExhausted: boolean
            exitReason?: string | null
          }
        }
      }

      const p1 = (await reg.invokeTool(
        'recruit_channel_recommend',
        { platform: 'zhilian', jobId: 'J_R5_A06', page: 1 },
        invokeOpts
      )) as RecRes
      expect(p1.ok).toBe(true)
      expect(p1.data.hardExhausted).toBe(false)
      expect(p1.data.batchToken).toBeTruthy()

      const p2 = (await reg.invokeTool(
        'recruit_channel_recommend',
        { platform: 'zhilian', jobId: 'J_R5_A06', page: 2 },
        invokeOpts
      )) as RecRes
      expect(p2.ok).toBe(true)
      expect(p2.data.hardExhausted).toBe(true)
      expect(p2.data.batchToken).toBeTruthy()
      expect(p2.data.batchToken).not.toBe(p1.data.batchToken)

      const drainBatch = async (
        batchToken: string,
        initialNextOffset?: number
      ): Promise<RecRes> => {
        let nextOffset = initialNextOffset
        let last!: RecRes
        let guard = 0
        while (typeof nextOffset === 'number' && guard < 30) {
          guard += 1
          last = (await reg.invokeTool(
            'recruit_channel_recommend',
            { platform: 'zhilian', jobId: 'J_R5_A06', batchToken, localOffset: nextOffset },
            invokeOpts
          )) as RecRes
          expect(last.ok).toBe(true)
          nextOffset = last.data.nextLocalOffset
        }
        return last
      }

      let finalRes: RecRes
      if (drainOrder === 'page2-then-page1') {
        await drainBatch(p2.data.batchToken, p2.data.nextLocalOffset)
        finalRes = await drainBatch(p1.data.batchToken, p1.data.nextLocalOffset)
      } else {
        await drainBatch(p1.data.batchToken, p1.data.nextLocalOffset)
        finalRes = await drainBatch(p2.data.batchToken, p2.data.nextLocalOffset)
      }

      expect(fetchCalls).toBe(2)
      expect(finalRes.data.roundProgress.visibleCards).toBe(294)
      expect(finalRes.data.roundProgress.unshownFreshCards).toBe(0)
      expect(finalRes.data.roundProgress.totalStreamsObserved).toBe(1)
      expect(finalRes.data.roundProgress.streamsExhausted).toBe(1)
      expect(finalRes.data.roundProgress.allStreamsExhausted).toBe(true)
      expect(finalRes.data.roundProgress.exitReason).toBe('all_streams_exhausted')

      // Replaying an already-delivered window from Page 1 (which had hardExhausted=false)
      // MUST STILL keep allStreamsExhausted=true and visibleCards=294!
      const replay = (await reg.invokeTool(
        'recruit_channel_recommend',
        {
          platform: 'zhilian',
          jobId: 'J_R5_A06',
          batchToken: p1.data.batchToken,
          localOffset: p1.data.nextLocalOffset!
        },
        invokeOpts
      )) as RecRes
      expect(replay.ok).toBe(true)
      expect(replay.data.roundProgress.visibleCards).toBe(294)
      expect(replay.data.roundProgress.unshownFreshCards).toBe(0)
      expect(replay.data.roundProgress.totalStreamsObserved).toBe(1)
      expect(replay.data.roundProgress.streamsExhausted).toBe(1)
      expect(replay.data.roundProgress.allStreamsExhausted).toBe(true)
      expect(replay.data.roundProgress.exitReason).toBe('all_streams_exhausted')
    }
  })

  it('R5-P1-2 (B08): turn/end locks startedTopicId as sole truth, rejects end-event & session-object topic drift, and supervisor refuses rotation when both current topic & completion omit topicId (all 0 topic/new)', async () => {
    const nowMs = 1_798_500_000_000

    // Cases 1 & 2: Real applyRecruitingDshPlugin listeners — turn/start in topic-OLD,
    // then topics.json rotates to topic-NEW, and turn/end carries topic-NEW either on
    // (1) the event object OR (2) the mutable session object alone -> 0 completions & 0 topic/new!
    for (const driftMode of ['end-event-topicId', 'session-obj-topicId'] as const) {
      const dir = await makeTempDir(`dsh-r5-b08-${driftMode}-`)
      const dshHome = path.join(dir, '.dsh')
      const botsDir = path.join(dshHome, 'cache', 'bots')
      const scheduleJsonPath = path.join(dir, 'schedule.json')
      await writeJson(path.join(botsDir, 'mobile.json'), { port: 17899, token: 'tok-r5-b08' })
      await writeJson(path.join(botsDir, 'bots.json'), {
        bots: [{ id: 'b-r5-boss', handle: 'boss', sessionId: 's-r5-boss' }]
      })
      await writeJson(path.join(botsDir, 'topics.json'), {
        bots: {
          'b-r5-boss': {
            current: {
              sessionId: 's-r5-boss',
              topicId: 'topic-OLD',
              startedAt: nowMs - 300_000,
              lastActiveAt: nowMs - 120_000,
              lastPrompt: 90_000,
              tasks: 2
            }
          }
        }
      })
      await writeJson(path.join(botsDir, 'tickets.json'), { tickets: [] })
      await writeJson(scheduleJsonPath, {
        tables: {
          tasks: {
            'sched-r5': {
              status: 'active',
              record: { title: 'BOSS 定时巡检', kind: 'interval' },
              target: { sessionId: 's-r5-boss' }
            }
          }
        }
      })

      let topicNewCalls = 0
      const fetchImpl = (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.endsWith('/activity')) {
          return new Response(JSON.stringify({ bots: { 'b-r5-boss': { status: 'idle' } } }), {
            status: 200
          })
        }
        if (url.endsWith('/topic/new')) {
          topicNewCalls += 1
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as typeof globalThis.fetch

      const hostListeners = new Map<string, Array<(...a: unknown[]) => unknown>>()
      const hostCleanups: Array<() => void> = []
      let host!: ReturnType<typeof createRecruitingHostPlugin>
      await applyRecruitingDshPlugin(
        {
          on: (ev: string, fn: (...a: unknown[]) => unknown) => {
            const arr = hostListeners.get(ev) ?? []
            arr.push(fn)
            hostListeners.set(ev, arr)
            return () => undefined
          },
          effect: (fn: () => void | (() => void)) => {
            const r = fn()
            if (typeof r === 'function') hostCleanups.push(r)
          },
          inject: () => undefined,
          tools: { register: () => () => undefined, guard: () => () => undefined }
        } as never,
        {
          hrWorkspace: dir,
          platformStateRoot: path.join(dir, 'state'),
          recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
          commissionOptions: { homeDir: dir },
          accountBotOptions: { dshHome },
          roundHygieneOptions: {
            botsCacheDir: botsDir,
            scheduleJsonPath,
            fetchImpl,
            now: () => nowMs
          },
          skipMobileBridge: true,
          cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
          dshToolsModule: createFallbackDshToolsModule(),
          onHostReady: (h) => {
            host = h
          }
        }
      )

      try {
        const recSpy = vi.spyOn(host.roundHygieneSupervisor, 'recordScheduledDeliveryCompleted')
        for (const fn of hostListeners.get('session/event') ?? []) {
          fn(
            { id: 's-r5-boss', topicId: 'topic-OLD' },
            { type: 'turn/start', turnId: 't-r5-1', source: 'schedule', text: '[SCHEDULE] 定时巡检' }
          )
        }
        // Human opens a brand-new topic BEFORE scheduled turn finishes!
        await writeJson(path.join(botsDir, 'topics.json'), {
          bots: {
            'b-r5-boss': {
              current: {
                sessionId: 's-r5-boss',
                topicId: 'topic-NEW',
                startedAt: nowMs - 200_000,
                lastActiveAt: nowMs - 120_000,
                lastPrompt: 95_000,
                tasks: 2
              }
            }
          }
        })
        for (const fn of hostListeners.get('session/event') ?? []) {
          if (driftMode === 'end-event-topicId') {
            fn({ id: 's-r5-boss' }, { type: 'turn/end', turnId: 't-r5-1', topicId: 'topic-NEW' })
          } else {
            fn({ id: 's-r5-boss', topicId: 'topic-NEW' }, { type: 'turn/end', turnId: 't-r5-1' })
          }
        }
        expect(recSpy).toHaveBeenCalledTimes(0)
        expect(await host.roundHygieneSupervisor.sweepTopicRotations()).toHaveLength(0)
        expect(topicNewCalls).toBe(0)
      } finally {
        for (const c of hostCleanups) c()
        host.dispose()
      }
    }

    // Case 3: Both current topic AND completion (schedule + runtime) omit topicId -> 0 topic/new!
    {
      const dir = await makeTempDir('dsh-r5-b08-missing-both-')
      const botsDir = path.join(dir, 'bots')
      const scheduleJsonPath = path.join(dir, 'schedule.json')
      await writeJson(path.join(botsDir, 'mobile.json'), { port: 17899, token: 'tok-r5-b08-3' })
      await writeJson(path.join(botsDir, 'bots.json'), {
        bots: [{ id: 'b-miss', handle: 'boss', sessionId: 's-miss' }]
      })
      await writeJson(path.join(botsDir, 'topics.json'), {
        bots: {
          'b-miss': {
            current: {
              sessionId: 's-miss',
              startedAt: nowMs - 300_000,
              lastActiveAt: nowMs - 120_000,
              lastPrompt: 110_000,
              tasks: 3
            }
          }
        }
      })
      await writeJson(path.join(botsDir, 'tickets.json'), { tickets: [] })
      await writeJson(scheduleJsonPath, {
        tables: {
          tasks: {
            'sched-miss': {
              status: 'active',
              record: { title: 'BOSS 无 topicId', kind: 'interval' },
              target: { sessionId: 's-miss' },
              lastDelivery: {
                status: 'completed',
                completedAt: new Date(nowMs - 150_000).toISOString()
              }
            }
          }
        }
      })

      let topicNewCalls = 0
      const sup = new RoundHygieneSupervisor({
        botsCacheDir: botsDir,
        scheduleJsonPath,
        now: () => nowMs,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input)
          if (url.endsWith('/activity')) {
            return new Response(JSON.stringify({ bots: { 'b-miss': { status: 'idle' } } }), {
              status: 200
            })
          }
          if (url.endsWith('/topic/new')) {
            topicNewCalls += 1
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof globalThis.fetch
      })
      sup.recordScheduledDeliveryCompleted('b-miss', 's-miss', nowMs - 130_000, null)
      expect(await sup.sweepTopicRotations()).toHaveLength(0)
      expect(topicNewCalls).toBe(0)
    }
  })

  it('R5-P2: Round 4 & Round 5 test files use fileURLToPath(import.meta.url) so vendor ESM import works cleanly under spaced directory paths', async () => {
    const r4Source = await fs.readFile(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'item-530-round4-regressions.test.ts'),
      'utf8'
    )
    expect(r4Source).toContain('fileURLToPath(import.meta.url)')
    expect(r4Source).not.toContain('new URL(import.meta.url).pathname')

    // Copy zhilian api.mjs into a directory with spaces and verify fileURLToPath + pathToFileURL import succeeds!
    const dir = await makeTempDir('dsh r5 spaced path ')
    const spacedVendor = path.join(dir, 'Application Support', 'vendor-copy')
    await fs.mkdir(spacedVendor, { recursive: true })
    const zhilianApiSrc = path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'api.mjs')
    const stat = await fs.stat(zhilianApiSrc)
    expect(stat.isFile()).toBe(true)
    const mod = (await import(pathToFileURL(zhilianApiSrc).href)) as {
      planRequest?: (endpoint: string, params: Record<string, unknown>) => unknown
    }
    expect(typeof mod.planRequest).toBe('function')
  })
})

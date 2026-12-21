import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  apply as applyRecruitingDshPlugin,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  evaluateScheduledBriefingMessageGuard,
  projectRecruitingSourcingOutput,
  type DshToolDefinition,
  type DshToolRunContext
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  archivePlatformStopFile,
  inspectAllPlatformStopFiles,
  inspectPlatformStopFile,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  NodeCliRunner,
  normalizeZhilianChannelInput,
  normalizeZhilianSearchSort,
  type CliExecutionResult,
  type CommandExecutor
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

const okSig = {
  exitCode: 0,
  category: 'success' as const,
  kind: 'none' as const,
  isRiskBlocked: false,
  isAuthLost: false,
  retryable: false,
  code: 'OK',
  chineseReason: 'ok'
}

const zlSnap = (tag: string): BrowserSessionSnapshot => ({
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134',
  cookies: [
    { name: 'at', value: `at-${tag}`, domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: `rt-${tag}`, domain: '.zhaopin.com', path: '/' }
  ]
})

const bossSnap = (tag: string): BrowserSessionSnapshot => ({
  url: 'https://www.zhipin.com/web/chat/index',
  userAgent: 'Mozilla/5.0 Chrome/134',
  cookies: [
    { name: 'wt2', value: `wt2-${tag}`, domain: '.zhipin.com', path: '/' },
    { name: 'zp_stoken', value: `st-${tag}`, domain: '.zhipin.com', path: '/' }
  ]
})

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 4 Surgical Closure Regressions (5 P0 + 5 P1)', () => {
  it('R4-A01: archiveDir creation failure never loses stop, residual .claiming stays blocking, and missing whoami identity rejects recovery when stop specifies accountId', async () => {
    const dir = await makeTempDir('dsh-r4-a01-')
    const stateRoot = path.join(dir, 'state')
    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)

    // Subcase 1: Archive directory parent path is a regular file (ENOTDIR) -> MUST fail BEFORE renaming stop file!
    await writeJson(zlPaths.stopFile, {
      observedAt: '2026-12-21T08:00:00.000Z',
      code: 401,
      accountId: 'zl-acct-1'
    })
    await fs.writeFile(zlPaths.archiveDir, 'not-a-directory', 'utf8')
    const stop1 = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(stop1).not.toBeNull()
    await expect(
      archivePlatformStopFile('zhilian', {
        archivedBy: 'auto-relogin-sync',
        reason: 'r4-a01-enotdir',
        stateRootOverride: stateRoot,
        expectedRawSha256: stop1!.rawSha256
      })
    ).rejects.toThrow()
    // Original platform-stop.json MUST still be intact and visible!
    const stillThere = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(stillThere).not.toBeNull()
    expect(stillThere?.rawSha256).toBe(stop1!.rawSha256)
    const dirNamesAfterFail = await fs.readdir(path.dirname(zlPaths.stopFile))
    expect(dirNamesAfterFail.filter((n) => n.startsWith('platform-stop.claiming.'))).toEqual([])
    await fs.unlink(zlPaths.archiveDir)

    // Subcase 2: Crash-stranded residual `platform-stop.claiming.*.json` MUST be detected as active blocker!
    await fs.unlink(zlPaths.stopFile)
    const strandedPath = path.join(
      path.dirname(zlPaths.stopFile),
      'platform-stop.claiming.99999.deadbeef.json'
    )
    await writeJson(strandedPath, {
      observedAt: '2026-12-21T08:05:00.000Z',
      code: 100715,
      message: '风控急停遗留认领文件'
    })
    const allStops = await inspectAllPlatformStopFiles('zhilian', stateRoot)
    expect(allStops).toHaveLength(1)
    expect(allStops[0]?.filePath).toBe(strandedPath)
    expect(allStops[0]?.isSessionExpiryOnly).toBe(false)
    const primaryStop = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(primaryStop?.filePath).toBe(strandedPath)
    await fs.unlink(strandedPath)

    // Subcase 3: Stop specifies accountId, controlled probe succeeds WITHOUT accountId -> MUST reject recovery & keep stop!
    await writeJson(zlPaths.stopFile, {
      observedAt: '2026-12-21T08:10:00.000Z',
      code: 401,
      accountId: 'zl-acct-expected',
      message: '会话过期'
    })
    const stop3 = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(stop3).not.toBeNull()
    const clientNoIdentity: ChannelProtocolClient = {
      whoami: async (opts) => ({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: {
          accountName: '未知身份',
          ...(opts?.probeSessionStop
            ? {
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stop3!.rawSha256,
                stopFileFingerprint: `sha256:${stop3!.rawSha256}`
              }
            : {})
        },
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
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: { zhilian: clientNoIdentity }
    })
    const st = await coord.syncFromBrowserSnapshot('zhilian', zlSnap('missing-id'))
    expect(st.state).toBe('intervention_required')
    expect(st.interventionCode).toBe('RECOVERY_ACCOUNT_IDENTITY_MISSING')
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).not.toBeNull()
  })

  it('R4-A06: multi-page batchToken isolation (147/147 on Page 1), out-of-range offset preserves 131 unshown, BOSS cold-cache localOffset runs 0 quota/platform calls, and DSH tool/render exposes batchToken', async () => {
    const dir = await makeTempDir('dsh-r4-a06-')
    const configStore = new ConfigStore({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      platformSessionPaths: {
        zhilian: path.join(dir, 'zl.json'),
        boss: path.join(dir, 'boss.json')
      },
      platformStateRoot: path.join(dir, 'state'),
      whoamiRetryDelayMs: 0,
      sleep: async () => undefined,
      protocolClients: {
        zhilian: {
          whoami: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { accountId: 'zl-a06', accountName: '智联主号' },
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
        },
        boss: {
          whoami: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { accountId: 'boss-a06', accountName: 'BOSS主号' },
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
    await coordinator.syncFromBrowserSnapshot('zhilian', zlSnap('a06'))
    await coordinator.syncFromBrowserSnapshot('boss', bossSnap('a06'))

    const makeCards = (prefix: string) =>
      Array.from({ length: 147 }, (_, i) => ({
        uid: `${prefix}_${String(i + 1).padStart(3, '0')}`,
        resumeNumber: `RN_${prefix}_${String(i + 1).padStart(3, '0')}`,
        name: `人选${prefix}_${i + 1}`,
        school: '中国科学技术大学',
        degree: '硕士',
        workYears: '3年',
        company: '国仪关联精密仪器企业有限公司研发中心',
        position: '低温与超导测控高级工程师',
        summary: '负责稀释制冷机、超导磁体、极低温传感器与高频低噪声硬件电路设计及测试验证工作。'
      }))

    let recFetchCalls = 0
    let bossQuotaCalls = 0
    let bossSearchCalls = 0
    const mockRunner = {
      channelRecommend: vi.fn(async () => {
        recFetchCalls += 1
        const pageTag = recFetchCalls === 1 ? 'p1' : 'p2'
        return {
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: { items: makeCards(pageTag), hasMore: recFetchCalls === 1, pageNo: recFetchCalls },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 2
        }
      }),
      channelSearch: vi.fn(async () => {
        bossSearchCalls += 1
        return {
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: { items: [], hasMore: false },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 2
        }
      }),
      channelQuota: vi.fn(async () => {
        bossQuotaCalls += 1
        return {
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: {},
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 2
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
    const invokeOpts = { sessionId: 'sess-a06', deliveryId: 'del-a06', deliveryStartedAtMs: Date.now() }

    // 1. Fetch Page 1 (147 cards) & verify bogus localOffset=500 rejects and preserves remaining unshown count!
    const p1 = (await reg.invokeTool(
      'recruit_channel_recommend',
      { platform: 'zhilian', jobId: 'J_A06' },
      invokeOpts
    )) as {
      ok: boolean
      data: {
        batchToken: string
        items: Array<{ uid: string }>
        visibleCount: number
        unshownFreshCount: number
        nextLocalOffset: number | null
        roundProgress: { unshownFreshCards: number }
      }
    }
    expect(p1.ok).toBe(true)
    expect(p1.data.batchToken).toMatch(/^bat_/)
    const initialRemaining = 147 - p1.data.visibleCount
    expect(p1.data.unshownFreshCount).toBe(initialRemaining)

    const bogus = (await reg.invokeTool(
      'recruit_channel_recommend',
      { platform: 'zhilian', jobId: 'J_A06', localOffset: 500, batchToken: p1.data.batchToken },
      invokeOpts
    )) as { ok: boolean; errorCode?: string; data?: { unshownFreshCount?: number } }
    expect(bogus.ok).toBe(false)
    expect(bogus.errorCode).toBe('LOCAL_BATCH_OFFSET_OUT_OF_RANGE')
    expect(bogus.data?.unshownFreshCount).toBe(initialRemaining)

    // 2. Fetch Page 2 (another 147 cards) under same session+job -> omitting batchToken MUST reject!
    const p2 = (await reg.invokeTool(
      'recruit_channel_recommend',
      { platform: 'zhilian', jobId: 'J_A06', resume: true },
      invokeOpts
    )) as { ok: boolean; data: { batchToken: string; unshownFreshCount: number } }
    expect(p2.ok).toBe(true)
    expect(p2.data.batchToken).not.toBe(p1.data.batchToken)

    const ambiguous = (await reg.invokeTool(
      'recruit_channel_recommend',
      { platform: 'zhilian', jobId: 'J_A06', localOffset: p1.data.nextLocalOffset! },
      invokeOpts
    )) as { ok: boolean; errorCode?: string; data?: { needsBatchToken?: boolean } }
    expect(ambiguous.ok).toBe(false)
    expect(ambiguous.errorCode).toBe('LOCAL_BATCH_TOKEN_REQUIRED')
    expect(ambiguous.data?.needsBatchToken).toBe(true)

    // 3. Continue Page 1 with explicit Page 1 batchToken -> collects ALL 147/147 of Page 1 (0 extra platform calls)!
    const seenP1 = new Set<string>(p1.data.items.map((x) => x.uid))
    let nextOff = p1.data.nextLocalOffset
    let loopCount = 0
    while (typeof nextOff === 'number' && nextOff > 0) {
      loopCount += 1
      expect(loopCount).toBeLessThanOrEqual(40)
      const slice = (await reg.invokeTool(
        'recruit_channel_recommend',
        { platform: 'zhilian', jobId: 'J_A06', localOffset: nextOff, batchToken: p1.data.batchToken },
        invokeOpts
      )) as {
        ok: boolean
        data: { items: Array<{ uid: string }>; nextLocalOffset: number | null; batchToken: string }
      }
      expect(slice.ok).toBe(true)
      expect(slice.data.batchToken).toBe(p1.data.batchToken)
      for (const card of slice.data.items) seenP1.add(card.uid)
      nextOff = slice.data.nextLocalOffset
    }
    expect(seenP1.size).toBe(147)
    expect([...seenP1].every((u) => u.startsWith('p1_'))).toBe(true)
    expect(recFetchCalls).toBe(2)

    // 4. BOSS cold-cache + unauthorized search + no fresh balance with localOffset=16 -> 0 quota & 0 search calls!
    const bossCold = (await reg.invokeTool(
      'recruit_channel_search',
      { platform: 'boss', jobId: 'B_JOB_1', keyword: '低温', localOffset: 16 },
      invokeOpts
    )) as { ok: boolean; errorCode?: string; data?: { needsRefresh?: boolean } }
    expect(bossCold.ok).toBe(false)
    expect(bossCold.errorCode).toBe('LOCAL_BATCH_CACHE_EXPIRED')
    expect(bossCold.data?.needsRefresh).toBe(true)
    expect(bossQuotaCalls).toBe(0)
    expect(bossSearchCalls).toBe(0)

    // 5. DSH projection, compact render, and tool parameter schemas expose & accept `batchToken`
    const projected = projectRecruitingSourcingOutput(
      { ok: true, data: p1.data } as never,
      { platform: 'zhilian' }
    ) as { data?: { batchToken?: string } }
    expect(projected.data?.batchToken).toBe(p1.data.batchToken)
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'host-state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const recSpec = specs.find((s) => s.name === 'recruit_channel_recommend')!
      const searchSpec = specs.find((s) => s.name === 'recruit_channel_search')!
      expect(recSpec.parameters.batchToken).toBeDefined()
      expect(searchSpec.parameters.batchToken).toBeDefined()
      const rendered = recSpec.output.render({ platform: 'zhilian' }, { ok: true, data: p1.data } as never)
      expect(rendered[0]?.text).toContain(`batchToken: "${p1.data.batchToken}"`)
    } finally {
      host.dispose()
    }
  })

  it('R4-A07: both initial 401 and initial hard 100715 reject clear-stop with NEW_RISK_STOP_DETECTED (HTTP 409) and keep watcher alerts when new 100715 appears during clear', async () => {
    for (const initialCode of [401, 100715] as const) {
      const dir = await makeTempDir(`dsh-r4-a07-${initialCode}-`)
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      await writeJson(zlPaths.stopFile, {
        observedAt: '2026-12-21T09:00:00.000Z',
        code: initialCode,
        eventId: `evt-init-${initialCode}`,
        message: initialCode === 401 ? '会话过期' : '初始风控急停'
      })

      const client: ChannelProtocolClient = {
        whoami: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { accountId: 'zl-a07', accountName: '智联账号' },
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
        workspaceClearHold: async () => {
          // Simulate concurrent NEW hard risk stop written right during clear-stop!
          await writeJson(zlPaths.stopFile, {
            observedAt: '2026-12-21T09:00:05.000Z',
            code: 100715,
            eventId: `evt-new-risk-${initialCode}`,
            message: '解除期间并发新风控急停'
          })
          return {
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { cleared: true },
            errorCode: null,
            errorMessage: null,
            rawStdout: '{}',
            rawStderr: '',
            signal: okSig,
            durationMs: 1
          }
        },
        abortActive: () => undefined
      }
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        protocolClients: { zhilian: client }
      })

      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 5,
        cooldownMs: 1_000
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: initialCode === 401 ? 'ZHILIAN_SESSION_EXPIRED' : 'ZHILIAN_PLATFORM_PAUSED',
        errorMessage: '平台阻断'
      })
      await new Promise((r) => setTimeout(r, 25))
      expect(watcher.listActiveAlerts().length).toBeGreaterThanOrEqual(1)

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
      expect(httpRes.status).toBe(409)
      expect((httpRes.body as { error?: { code?: string } }).error?.code).toBe(
        'NEW_RISK_STOP_DETECTED'
      )
      expect(coordinator.getStatus('zhilian').state).toBe('intervention_required')
      expect(watcher.listActiveAlerts().length).toBeGreaterThanOrEqual(1)
      watcher.dispose()
    }
  })

  it('R4-A09: concurrent background syncs with different snapshots run 2 whoami probes and stay on account B; identical snapshot still coalesces to 1 probe', async () => {
    const dir = await makeTempDir('dsh-r4-a09-')
    const stateRoot = path.join(dir, 'state')
    let calls = 0
    let resolveFirst!: (v: CliExecutionResult<{ accountId: string; accountName: string }>) => void
    let markFirstEntered!: () => void
    const firstEntered = new Promise<void>((r) => {
      markFirstEntered = r
    })
    const client: ChannelProtocolClient = {
      whoami: async () => {
        calls += 1
        if (calls === 1) {
          markFirstEntered()
          return await new Promise((resolve) => {
            resolveFirst = resolve
          })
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
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      platformSessionPaths: { boss: path.join(dir, 'boss.json') },
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: { boss: client }
    })

    // Case 1: Two DIFFERENT snapshots synced concurrently in background -> MUST trigger 2 probes & keep B!
    const pA = coord.syncFromBrowserSnapshot('boss', bossSnap('snap-A'), undefined, {
      background: true
    })
    await firstEntered
    const stB = await coord.syncFromBrowserSnapshot('boss', bossSnap('snap-B'), undefined, {
      background: true
    })
    expect(calls).toBe(2)
    expect(stB.accountId).toBe('boss-B')

    resolveFirst({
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
    })
    await pA
    expect(coord.getStatus('boss').accountId).toBe('boss-B')

    // Case 2: Identical snapshot synced twice concurrently in background -> coalesces to 1 probe!
    let sameCalls = 0
    let resolveSame!: (v: CliExecutionResult<{ accountId: string; accountName: string }>) => void
    let markSameEntered!: () => void
    const sameEntered = new Promise<void>((r) => {
      markSameEntered = r
    })
    const coord2 = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp2.json'),
      platformSessionPaths: { boss: path.join(dir, 'boss2.json') },
      platformStateRoot: path.join(dir, 'state2'),
      whoamiRetryDelayMs: 0,
      protocolClients: {
        boss: {
          whoami: async () => {
            sameCalls += 1
            markSameEntered()
            return await new Promise((resolve) => {
              resolveSame = resolve
            })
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
    const identical = bossSnap('same-X')
    const s1 = coord2.syncFromBrowserSnapshot('boss', identical, undefined, { background: true })
    await sameEntered
    const s2 = coord2.syncFromBrowserSnapshot('boss', identical, undefined, { background: true })
    await new Promise((r) => setTimeout(r, 20))
    expect(sameCalls).toBe(1)
    resolveSame({
      ok: true,
      exitCode: 0,
      category: 'success',
      data: { accountId: 'boss-same', accountName: '同快照账号' },
      errorCode: null,
      errorMessage: null,
      rawStdout: '{}',
      rawStderr: '',
      signal: okSig,
      durationMs: 1
    })
    await Promise.all([s1, s2])
    expect(sameCalls).toBe(1)
    expect(coord2.getStatus('boss').accountId).toBe('boss-same')
  })

  it('R4-B01: shared Zhilian sort normalizer feeds valid RELEVANCE/COMPLEX directly into bundled api.mjs#planRequest (0 SyntaxError) and completes 2-stream round accurately', async () => {
    const apiMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'api.mjs')).href
    )) as {
      planRequest: (id: string, input: Record<string, unknown>) => { body?: Record<string, unknown> }
    }

    const relevanceAliases = ['RELEVANCE', 'relevance', '匹配优先', '推荐优先', '']
    const complexAliases = ['COMPLEX', 'complex', '综合', '综合排序', 'comprehensive']
    for (const alias of relevanceAliases) {
      expect(normalizeZhilianSearchSort(alias).canonicalKey).toBe('RELEVANCE')
      const normalized = normalizeZhilianChannelInput(
        'search',
        { sort: alias },
        { jobNumber: 'CC_B01', keyword: '超导', pageNo: 1, pageSize: 50 }
      )
      expect((normalized.filters as Record<string, unknown>).sort).toBe('RELEVANCE')
      const planned = apiMod.planRequest('search', normalized)
      expect(planned.body).toBeDefined()
    }
    for (const alias of complexAliases) {
      expect(normalizeZhilianSearchSort(alias).canonicalKey).toBe('COMPLEX')
      const normalized = normalizeZhilianChannelInput(
        'search',
        { sort: alias },
        { jobNumber: 'CC_B01', keyword: '超导', pageNo: 1, pageSize: 50 }
      )
      expect((normalized.filters as Record<string, unknown>).sort).toBe('COMPLEX')
      const planned = apiMod.planRequest('search', normalized)
      expect(planned.body).toBeDefined()
    }

    // Two-channel round tracking: Channel 1 RELEVANCE final page -> NOT all_streams_exhausted; Channel 2 COMPLEX final page -> 2 observed & all_streams_exhausted!
    const dir = await makeTempDir('dsh-r4-b01-')
    const sentInputs: Array<Record<string, unknown>> = []
    const executor: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami') || args.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { userId: 'zl_b01', accountName: '智联B01' } }),
          stderr: ''
        }
      }
      if (args.includes('quota') || args.includes('jobs')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [] } }),
          stderr: ''
        }
      }
      const idx = args.indexOf('--input')
      const inputDoc =
        idx >= 0 ? (JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>) : {}
      if (args.includes('search')) {
        sentInputs.push(inputDoc)
        // Directly validate every real runner payload through bundled vendor `planRequest`!
        expect(() => apiMod.planRequest('search', inputDoc)).not.toThrow()
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            items: [{ userMasterId: `u_${sentInputs.length}`, resumeNumber: `RN_${sentInputs.length}`, name: '张*', jobNumber: 'CC_B01' }],
            totalCount: 1,
            hasMore: false
          }
        }),
        stderr: ''
      }
    }
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      cliExecutor: executor
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', zlSnap('b01'))
      const invokeOpts = { sessionId: 'sess-b01', deliveryId: 'del-b01', deliveryStartedAtMs: Date.now() }
      const ch1 = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'CC_B01', keyword: '超导', input: { sort: '匹配优先' } },
        invokeOpts
      )) as {
        ok: boolean
        data: { roundProgress: { totalStreamsObserved: number; allStreamsExhausted: boolean; exitReason: string } }
      }
      expect(ch1.ok).toBe(true)
      expect((sentInputs[0]?.filters as Record<string, unknown>)?.sort).toBe('RELEVANCE')
      expect(ch1.data.roundProgress.totalStreamsObserved).toBe(1)
      expect(ch1.data.roundProgress.allStreamsExhausted).toBe(false)
      expect(ch1.data.roundProgress.exitReason).not.toBe('all_streams_exhausted')

      const ch2 = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'CC_B01', keyword: '超导', input: { sort: '综合' } },
        invokeOpts
      )) as {
        ok: boolean
        data: { roundProgress: { totalStreamsObserved: number; allStreamsExhausted: boolean; exitReason: string } }
      }
      expect(ch2.ok).toBe(true)
      expect((sentInputs[1]?.filters as Record<string, unknown>)?.sort).toBe('COMPLEX')
      expect(ch2.data.roundProgress.totalStreamsObserved).toBe(2)
      expect(ch2.data.roundProgress.allStreamsExhausted).toBe(true)
      expect(ch2.data.roundProgress.exitReason).toBe('all_streams_exhausted')
    } finally {
      host.dispose()
    }
  })

  it('R4-A02: replacing 401 stop file in-place during grace window cancels old timer and rebuilds auth timer so listActiveAlerts().length === 1', async () => {
    const dir = await makeTempDir('dsh-r4-a02-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)

    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      graceWindowMs: 40,
      cooldownMs: 60_000
    })
    try {
      await watcher.initializeBaseline()
      await writeJson(zlPaths.stopFile, {
        observedAt: '2026-12-21T10:00:00.000Z',
        code: 401,
        eventId: 'evt-401-first',
        message: '首次会话过期'
      })
      await watcher.scanPlatformFilesOnce()
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      // Mid-grace replacement with a NEW 401 eventId/stopHash on the EXACT same file path!
      await new Promise((r) => setTimeout(r, 15))
      await writeJson(zlPaths.stopFile, {
        observedAt: '2026-12-21T10:00:01.000Z',
        code: 401,
        eventId: 'evt-401-second',
        message: '二次刷新会话过期'
      })
      await watcher.scanPlatformFilesOnce()
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      // Wait for rebuilt auth grace timer to fire -> MUST produce 1 active alert (NEVER drop to 0!)
      await new Promise((r) => setTimeout(r, 70))
      const alerts = watcher.listActiveAlerts()
      expect(alerts).toHaveLength(1)
      expect(alerts[0]?.platform).toBe('zhilian')
      expect(alerts[0]?.fingerprint).toBe('platform:zhilian:default:incident:auth')
    } finally {
      watcher.dispose()
    }
  })

  it('R4-A05: real per-slot FIFO mutex contention + 30ms soft timeout keeps executor calls at 0 both at timeout and after mutex release; intent persistence error surfaces cleanly', async () => {
    const dir = await makeTempDir('dsh-r4-a05-')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    let exportExecutorCalls = 0
    const executor: CommandExecutor = async ({ args }) => {
      if (args.includes('export-online-resume')) {
        exportExecutorCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { file: path.join(dir, 'never.pdf') } }),
          stderr: ''
        }
      }
      if (args.includes('whoami') || args.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { userId: 'zl_a05', accountName: '智联A05' } }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            userId: 'zl_a05_u',
            resumeNumber: 'RN_A05_QUEUE',
            resumeText: '负责低温真空系统与高精度传感器研发工作，具备丰富工程化落地经验。'
          }
        }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      executor,
      minReadIntervalMs: 0
    })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
      platformStateRoot: path.join(dir, 'state'),
      whoamiRetryDelayMs: 0,
      sleep: async () => undefined,
      protocolClients: {
        zhilian: {
          whoami: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { accountId: 'zl-a05', accountName: '智联A05' },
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
    await coordinator.syncFromBrowserSnapshot('zhilian', zlSnap('a05'))

    const reg = createRecruitingToolRegistry({
      cliRunner: runner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore,
      onlineExportSoftTimeoutMs: 30
    })

    // Occupy the REAL `zhilian:default` per-slot FIFO mutex right before export enters `runChannelCommand`!
    let releaseMutex!: () => void
    const origExport = runner.exportZhilianOnlineResume.bind(runner)
    vi.spyOn(runner, 'exportZhilianOnlineResume').mockImplementation(async (params) => {
      let notifyLocked!: () => void
      const locked = new Promise<void>((r) => {
        notifyLocked = r
      })
      void runner.runWithPlatformMutex('zhilian:default', async () => {
        notifyLocked()
        await new Promise<void>((r) => {
          releaseMutex = r
        })
      })
      await locked
      return origExport(params)
    })

    const resumeTool = reg.tools.find((t) => t.name === 'recruit_channel_resume')!
    const out = (await resumeTool.execute({
      platform: 'zhilian',
      candidateRef: 'RN_A05_QUEUE',
      uid: 'zl_a05_u',
      jobId: 'CC_A05_J',
      input: { jobNumber: 'CC_A05_J', resumeNumber: 'RN_A05_QUEUE', resumeLanguage: '1', context: 'im' }
    })) as { data?: { onlineResumeExport?: { attempted?: boolean; status?: string; errorCode?: string } } }

    // At 30ms soft timeout while queued: 0 executor calls, attempted=false!
    expect(exportExecutorCalls).toBe(0)
    expect(out.data?.onlineResumeExport?.attempted).toBe(false)
    expect(out.data?.onlineResumeExport?.status).toBe('failed')
    expect(out.data?.onlineResumeExport?.errorCode).toBe('ZHILIAN_ONLINE_EXPORT_TIMEOUT')

    // Release mutex -> aborted queued task MUST exit cleanly with STILL 0 executor calls!
    releaseMutex()
    await new Promise((r) => setTimeout(r, 40))
    expect(exportExecutorCalls).toBe(0)

    // Subcase 2: Persist intent failure (intents dir blocked by a regular file) surfaces EXPORT_INTENT_PERSIST_FAILED!
    const badDir = await makeTempDir('dsh-r4-a05-persist-')
    const badCfg = new ConfigStore({ hrWorkspace: badDir, platformStateRoot: path.join(badDir, 'state') })
    await fs.mkdir(badCfg.getWorkbenchDir(), { recursive: true })
    await fs.writeFile(path.join(badCfg.getWorkbenchDir(), 'zhilian-export-intents'), 'blocking-file', 'utf8')
    const regBad = createRecruitingToolRegistry({
      cliRunner: {
        channelResume: vi.fn(async () => ({
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: {
            userId: 'zl_persist_fail',
            resumeNumber: 'RN_PERSIST_FAIL',
            resumeText: '具备低温超导器件设计与测试经验的资深研发工程师。'
          },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        })),
        exportZhilianOnlineResume: vi.fn(),
        registerAccountSlot: vi.fn(),
        runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
      } as unknown as NodeCliRunner,
      coordinator,
      configStore: badCfg,
      talentPoolStore: new TalentPoolStore({ configStore: badCfg }),
      captureBatchStore: new CaptureBatchStore({
        configStore: badCfg,
        talentPoolStore: new TalentPoolStore({ configStore: badCfg })
      })
    })
    const persistFailRes = (await regBad.tools
      .find((t) => t.name === 'recruit_channel_resume')!
      .execute({
        platform: 'zhilian',
        candidateRef: 'RN_PERSIST_FAIL',
        uid: 'zl_persist_fail',
        jobId: 'CC_PERSIST_J',
        input: { jobNumber: 'CC_PERSIST_J', resumeNumber: 'RN_PERSIST_FAIL', resumeLanguage: '1', context: 'im' }
      })) as { data?: { onlineResumeExport?: { status?: string; errorCode?: string } } }
    expect(persistFailRes.data?.onlineResumeExport?.status).toBe('failed')
    expect(persistFailRes.data?.onlineResumeExport?.errorCode).toBe('EXPORT_INTENT_PERSIST_FAILED')
  })

  it('R4-B07: real registered session/compact & session/event compaction listeners force full jobPrompt refresh, plus bounded omission cap refreshes after 12 omissions', async () => {
    const dir = await makeTempDir('dsh-r4-b07-')
    const dshHome = path.join(dir, 'dsh-home')
    const listeners = new Map<string, Array<(...a: unknown[]) => unknown>>()
    const registeredTools = new Map<string, DshToolDefinition>()
    const cleanups: Array<() => void> = []

    const fakeCtx = {
      on: (event: string, fn: (...a: unknown[]) => unknown) => {
        const arr = listeners.get(event) ?? []
        arr.push(fn)
        listeners.set(event, arr)
        return () => undefined
      },
      effect: (fn: () => void | (() => void)) => {
        const ret = fn()
        if (typeof ret === 'function') cleanups.push(ret)
      },
      inject: () => undefined,
      tools: {
        register: (tool: DshToolDefinition) => {
          registeredTools.set(tool.name, tool)
          return () => {
            registeredTools.delete(tool.name)
          }
        },
        guard: () => () => undefined
      }
    }

    let host!: ReturnType<typeof createRecruitingHostPlugin>
    await applyRecruitingDshPlugin(fakeCtx as never, {
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      commissionOptions: { homeDir: dir },
      accountBotOptions: { dshHome },
      skipMobileBridge: true,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
      dshToolsModule: createFallbackDshToolsModule(),
      onHostReady: (h) => {
        host = h
      }
    })
    try {
      await host.jobPromptStore.upsert({
        platform: 'all',
        jobId: 'JOB_R4_B07',
        jobTitle: '低温测试工程师',
        prompt: '严格考核极低温稀释制冷与超导磁体实验经历，绝不编造候选人履历。',
        calibrationStatus: 'calibrated'
      })
      host.coordinator.registerProtocolClient('boss', {
        whoami: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { accountId: 'boss-b07', accountName: 'BOSS-B07' },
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
      })
      await host.coordinator.syncFromBrowserSnapshot('boss', bossSnap('b07'))
      vi.spyOn(host.cliRunner, 'channelRecommend').mockResolvedValue({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: { items: [{ uid: 'u_r4_b07', securityId: 'sec_r4_b07', name: '李工' }], hasMore: false },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: okSig,
        durationMs: 1
      })

      expect(listeners.has('session/compact')).toBe(true)
      expect(listeners.has('context/compact')).toBe(true)
      expect(listeners.has('topic/new')).toBe(true)
      expect(listeners.has('session/reset')).toBe(true)

      const recTool = registeredTools.get('recruit_channel_recommend')!
      const runCtx = {
        sessionId: 'sess-r4-b07',
        turnId: 'del-r4-b07',
        signal: new AbortController().signal
      } as unknown as DshToolRunContext

      // Start an active turn on sess-r4-b07
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ id: 'sess-r4-b07' }, { type: 'turn/start', turnId: 'del-r4-b07' })
      }
      const invokeAndRender = async () => {
        const callArgs = { platform: 'boss', jobId: 'JOB_R4_B07' }
        const res = await recTool.execute(callArgs, runCtx)
        recTool.output.render(callArgs, res as never)
        return (res as { data?: { jobPrompt?: { prompt?: string; unchanged?: boolean } } }).data
          ?.jobPrompt
      }

      // 1st call -> full prompt; 2nd call -> omitted
      expect((await invokeAndRender())?.prompt).toContain('稀释制冷')
      expect((await invokeAndRender())?.unchanged).toBe(true)

      // Real `session/compact` listener fires mid-delivery -> MUST refresh full prompt!
      for (const fn of listeners.get('session/compact') ?? []) {
        fn({ sessionId: 'sess-r4-b07' })
      }
      expect((await invokeAndRender())?.prompt).toContain('稀释制冷')
      expect((await invokeAndRender())?.unchanged).toBe(true)

      // Real `session/event` compaction event fires mid-delivery -> MUST refresh full prompt!
      for (const fn of listeners.get('session/event') ?? []) {
        fn({ id: 'sess-r4-b07' }, { type: 'context/compacted', compacted: true })
      }
      expect((await invokeAndRender())?.prompt).toContain('稀释制冷')

      // Bounded omission cap (DEFAULT_MAX_JOB_PROMPT_OMISSIONS_PER_DELIVERY = 12) refreshes full prompt on 13th subsequent call even without compaction event!
      for (let i = 0; i < 12; i += 1) {
        expect((await invokeAndRender())?.unchanged).toBe(true)
      }
      expect((await invokeAndRender())?.prompt).toContain('稀释制冷')
    } finally {
      for (const c of cleanups) c()
      host.dispose()
    }
  })

  it('R4-B08: missing or stale topicId on runtime or schedule completion never rotates current topic, while host turn/start->turn/end forwards exact topicId', async () => {
    const dir = await makeTempDir('dsh-r4-b08-')
    const botsCacheDir = path.join(dir, 'bots-cache')
    const scheduleJsonPath = path.join(dir, 'schedules.json')
    const nowMs = Date.parse('2026-12-21T12:00:00.000Z')
    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 49998, token: 'tok-r4-b08' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [{ id: 'b-boss-r4', handle: 'boss', sessionId: 's-boss-r4' }]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'b-boss-r4': {
          current: {
            sessionId: 's-boss-r4',
            topicId: 'topic-T',
            startedAt: nowMs - 600_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 2
          }
        }
      }
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), { tickets: [] })

    let topicNewCalls = 0
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/activity')) {
        return new Response(JSON.stringify({ bots: { 'b-boss-r4': { status: 'idle' } } }), {
          status: 200
        })
      }
      if (url.endsWith('/topic/new')) {
        topicNewCalls += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof globalThis.fetch

    // Case 1: Schedule has completed status WITHOUT topicId + runtime completion omits topicId -> 0 rotations!
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sched-r4': {
            status: 'active',
            record: { title: 'BOSS 定时轮', kind: 'interval' },
            target: { sessionId: 's-boss-r4' },
            lastDelivery: {
              status: 'completed',
              completedAt: new Date(nowMs - 150_000).toISOString()
            }
          }
        }
      }
    })
    const sup = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath,
      fetchImpl,
      now: () => nowMs
    })
    sup.recordScheduledDeliveryCompleted('b-boss-r4', 's-boss-r4', nowMs - 130_000)
    expect(await sup.sweepTopicRotations()).toHaveLength(0)
    expect(topicNewCalls).toBe(0)

    // Case 2: Schedule has OLD topicId (`topic-OLD`) + runtime completion has OLD topicId -> 0 rotations!
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sched-r4': {
            status: 'active',
            record: { title: 'BOSS 定时轮', kind: 'interval' },
            target: { sessionId: 's-boss-r4' },
            lastDelivery: {
              status: 'completed',
              topicId: 'topic-OLD',
              completedAt: new Date(nowMs - 150_000).toISOString()
            }
          }
        }
      }
    })
    sup.recordScheduledDeliveryCompleted('b-boss-r4', 's-boss-r4', nowMs - 130_000, 'topic-OLD')
    expect(await sup.sweepTopicRotations()).toHaveLength(0)
    expect(topicNewCalls).toBe(0)

    // Case 3: Matching topicId (`topic-T`) rotates once cleanly!
    sup.recordScheduledDeliveryCompleted('b-boss-r4', 's-boss-r4', nowMs - 130_000, 'topic-T')
    expect(await sup.sweepTopicRotations()).toHaveLength(1)
    expect(topicNewCalls).toBe(1)

    // Case 4: Host `applyRecruitingDshPlugin` turn/start -> turn/end captures and forwards original `topicId`!
    const dshHome = path.join(dir, '.dsh')
    const hostBotsDir = path.join(dshHome, 'cache', 'bots')
    await writeJson(path.join(hostBotsDir, 'bots.json'), {
      bots: [{ id: 'b-host-1', handle: 'boss', sessionId: 's-host-1' }]
    })
    await writeJson(path.join(hostBotsDir, 'topics.json'), {
      bots: { 'b-host-1': { current: { sessionId: 's-host-1', topicId: 'topic-ORIGIN-42' } } }
    })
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
        platformStateRoot: path.join(dir, 'state-b08'),
        recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
        commissionOptions: { homeDir: dir },
        accountBotOptions: { dshHome },
        roundHygieneOptions: { botsCacheDir: hostBotsDir, scheduleJsonPath },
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
          { id: 's-host-1' },
          { type: 'turn/start', turnId: 't-sched-1', source: 'schedule', text: '[SCHEDULE] 定时巡检' }
        )
      }
      // Even if topics.json rotates to topic-NEW-99 before turn/end, completion binds to topic-ORIGIN-42!
      await writeJson(path.join(hostBotsDir, 'topics.json'), {
        bots: { 'b-host-1': { current: { sessionId: 's-host-1', topicId: 'topic-NEW-99' } } }
      })
      for (const fn of hostListeners.get('session/event') ?? []) {
        fn({ id: 's-host-1' }, { type: 'turn/end', turnId: 't-sched-1' })
      }
      expect(recSpy).toHaveBeenCalledTimes(1)
      expect(recSpy.mock.calls[0]?.[0]).toBe('b-host-1')
      expect(recSpy.mock.calls[0]?.[1]).toBe('s-host-1')
      expect(recSpy.mock.calls[0]?.[3]).toBe('topic-ORIGIN-42')
    } finally {
      for (const c of hostCleanups) c()
      host.dispose()
    }
  })

  it('R4-B11: legacy liepin & job51 specialists reject non-ticket status even when to is set, guide explicit to="zp" without status, never echo raw message, and still allow clean to="zp" & tickets', () => {
    const secret = 'TOP-SECRET-BLOCKER-PAYLOAD-8848'
    for (const role of ['liepin', 'job51'] as const) {
      // 1. Omitting `to` with `status: "blocked"` -> rejected, guides to="zp" without status, no echo
      const r1 = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { status: 'blocked', message: `${role}:${secret}` },
        {
          isDispatcherSession: false,
          isTicketSession: false,
          isRecruitingSpecialist: true,
          isScheduledTurn: true,
          isLegacyUntouchedManualRole: true
        }
      )
      expect(r1.allowed).toBe(false)
      if (!r1.allowed) {
        expect(r1.code).toBe('NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET')
        expect(r1.reason).toContain('to: "zp"')
        expect(r1.reason).toContain('省略 status')
        expect(r1.reason).not.toContain(secret)
      }

      // 2. Passing BOTH `to: "zp"` AND `status: "blocked"` -> rejected (no legacy bypass!), guides omitting status, no echo
      const r2 = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { to: 'zp', status: 'blocked', message: `${role}:${secret}` },
        {
          isDispatcherSession: false,
          isTicketSession: false,
          isRecruitingSpecialist: true,
          isScheduledTurn: true,
          isLegacyUntouchedManualRole: true
        }
      )
      expect(r2.allowed).toBe(false)
      if (!r2.allowed) {
        expect(r2.code).toBe('NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET')
        expect(r2.reason).toContain('省略 status')
        expect(r2.reason).toContain('to: "zp"')
        expect(r2.reason).not.toContain(secret)
      }

      // 3. Explicit `to: "zp"` WITHOUT `status` -> allowed!
      const r3 = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { to: 'zp', message: `${role} 真实风控阻断，请人工确认恢复。` },
        {
          isDispatcherSession: false,
          isTicketSession: false,
          isRecruitingSpecialist: true,
          isScheduledTurn: true,
          isLegacyUntouchedManualRole: true
        }
      )
      expect(r3.allowed).toBe(true)

      // 4. Ticket session retains full status protocol
      const r4 = evaluateScheduledBriefingMessageGuard(
        'bot_send_message',
        { to: 'zp', status: 'blocked', message: `${role} 工单卡点` },
        {
          isDispatcherSession: false,
          isTicketSession: true,
          isRecruitingSpecialist: true,
          isLegacyUntouchedManualRole: true
        }
      )
      expect(r4.allowed).toBe(true)
    }
  })
})

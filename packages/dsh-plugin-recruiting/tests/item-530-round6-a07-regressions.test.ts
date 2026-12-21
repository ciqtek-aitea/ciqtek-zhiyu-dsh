import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { classifyLiepinSignal } from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'

const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../vendor/recruiting-skills'
)

type WriteOrEscalateFn = (args: {
  root: string
  record: Record<string, unknown>
}) => Promise<{
  written: boolean
  escalated: boolean
  previousStopHash: string | null
  stopHash: string
  eventId: string | null
}>

async function loadBundledWriteOrEscalate(): Promise<WriteOrEscalateFn> {
  const zhilianMod = (await import(
    pathToFileURL(
      path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')
    ).href
  )) as { writeOrEscalatePlatformStop: WriteOrEscalateFn }
  return zhilianMod.writeOrEscalatePlatformStop
}

const okSig = classifyLiepinSignal('{}', 0, { ok: true })
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 6 Final A07 Closure Regressions (P0 + P1)', () => {
  it('R6-P0-A07: escalating 401 -> 100715 via bundled writeOrEscalatePlatformStop during persistPostClearClearingMarkerToDisk OR persistPostClearCooldownToDisk returns HTTP 409 NEW_RISK_STOP_DETECTED, preserves new 100715, keeps intervention_required, and retains watcher alert', async () => {
    const writeOrEscalatePlatformStop = await loadBundledWriteOrEscalate()

    // Write point 1: persistPostClearClearingMarkerToDisk (tested BOTH without protocol client AND with offline success client)
    for (const withClient of [false, true] as const) {
      const dir = await makeTempDir(`dsh-r6-p0-clearing-${withClient ? 'cli' : 'nocli'}-`)
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      const zlRoot = path.dirname(zlPaths.stopFile)

      const init401 = await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T12:00:00.000Z',
          endpoint: 'session',
          code: 401,
          httpStatus: 401,
          stopCategory: 'session_expired',
          eventId: `evt-r6-init-401-${withClient ? 'cli' : 'nocli'}`,
          message: '初始 401 会话过期'
        }
      })
      expect(init401.written).toBe(true)

      let whoamiCalls = 0
      const offlineClient: ChannelProtocolClient = {
        whoami: async () => {
          whoamiCalls += 1
          return {
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { accountId: 'zl-r6-p0', accountName: '智联账号' },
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
        workspaceClearHold: async () => ({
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
        }),
        abortActive: () => undefined
      }

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        ...(withClient ? { protocolClients: { zhilian: offlineClient } } : {})
      })

      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 15,
        cooldownMs: 1_000
      })
      await watcher.initializeBaseline()
      // Make watcher observe initial 401 and escalate it
      await watcher.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 35))

      const coordPriv = coordinator as unknown as {
        persistPostClearClearingMarkerToDisk: (
          slotKey: string,
          ownerToken: string,
          preserveCooldownUntilMs?: number
        ) => Promise<void>
      }
      const origClearingPersist = coordPriv.persistPostClearClearingMarkerToDisk.bind(coordinator)
      let upgradedEventId: string | null = null
      coordPriv.persistPostClearClearingMarkerToDisk = async (
        slotKey,
        ownerToken,
        preserveCooldownUntilMs
      ) => {
        await origClearingPersist(slotKey, ownerToken, preserveCooldownUntilMs)
        // Escalate 401 -> 100715 using the REAL bundled lock-protected writer right before returning!
        const upgraded = await writeOrEscalatePlatformStop({
          root: zlRoot,
          record: {
            observedAt: '2026-12-21T12:00:05.000Z',
            code: 100715,
            httpStatus: 200,
            stopCategory: 'risk_or_blocked',
            message: '解除中标记落盘窗口内升级为 100715 硬风控'
          }
        })
        expect(upgraded.written).toBe(true)
        expect(upgraded.escalated).toBe(true)
        upgradedEventId = upgraded.eventId
        await watcher.scanPlatformFilesOnce()
        await new Promise((r) => setTimeout(r, 40))
        expect(watcher.listActiveAlerts()).toHaveLength(1)
      }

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
        body: { note: 'HR 确认解除旧 401' }
      })
      expect(upgradedEventId).toBeTruthy()
      expect(httpRes.status).toBe(409)
      expect((httpRes.body as { error?: { code?: string } }).error?.code).toBe(
        'NEW_RISK_STOP_DETECTED'
      )
      expect(coordinator.getStatus('zhilian').state).toBe('intervention_required')
      expect(whoamiCalls).toBe(0)
      expect(watcher.listActiveAlerts()).toHaveLength(1)

      // Upgraded 100715 file MUST remain completely untouched on disk!
      const diskAfter = JSON.parse(await fs.readFile(zlPaths.stopFile, 'utf8')) as Record<
        string,
        unknown
      >
      expect(diskAfter.code).toBe(100715)
      expect(diskAfter.stopCategory).toBe('risk_or_blocked')
      expect(diskAfter.eventId).toBe(upgradedEventId)

      watcher.dispose()
    }

    // Write point 2: persistPostClearCooldownToDisk (real bundled writeOrEscalatePlatformStop injects new 100715)
    {
      const dir = await makeTempDir('dsh-r6-p0-cooldown-')
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      const zlRoot = path.dirname(zlPaths.stopFile)

      await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T12:10:00.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '初始 100715 风控'
        }
      })

      const futureIso = new Date(Date.now() + 180_000).toISOString()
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
              data: { accountId: 'zl-r6-cd', accountName: '智联账号' },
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
              data: { cleared: true, postClearCooldownUntil: futureIso },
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

      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 15,
        cooldownMs: 1_000
      })
      await watcher.initializeBaseline()
      await watcher.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 35))

      const coordPriv = coordinator as unknown as {
        persistPostClearCooldownToDisk: (
          slotKey: string,
          untilMs: number,
          ownerToken?: string
        ) => Promise<void>
      }
      const origCooldownPersist = coordPriv.persistPostClearCooldownToDisk.bind(coordinator)
      let lateEventId: string | null = null
      coordPriv.persistPostClearCooldownToDisk = async (slotKey, untilMs, ownerToken) => {
        await origCooldownPersist(slotKey, untilMs, ownerToken)
        if (!lateEventId && untilMs > Date.now()) {
          const late = await writeOrEscalatePlatformStop({
            root: zlRoot,
            record: {
              observedAt: '2026-12-21T12:10:08.000Z',
              code: 100715,
              stopCategory: 'risk_or_blocked',
              message: '冷静期落盘后新 100715'
            }
          })
          expect(late.written).toBe(true)
          lateEventId = late.eventId
          await watcher.scanPlatformFilesOnce()
          await new Promise((r) => setTimeout(r, 40))
        }
      }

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
        body: { note: 'HR 确认解除初始 100715' }
      })
      expect(lateEventId).toBeTruthy()
      expect(httpRes.status).toBe(409)
      expect((httpRes.body as { error?: { code?: string } }).error?.code).toBe(
        'NEW_RISK_STOP_DETECTED'
      )
      expect(coordinator.getStatus('zhilian').state).toBe('intervention_required')
      expect(watcher.listActiveAlerts()).toHaveLength(1)
      const diskAfter = JSON.parse(await fs.readFile(zlPaths.stopFile, 'utf8')) as Record<
        string,
        unknown
      >
      expect(diskAfter.eventId).toBe(lateEventId)
      expect(diskAfter.code).toBe(100715)

      watcher.dispose()
    }
  })

  it('R6-P1-A07: dual-instance shared-slot same-category replacement (A escalated -> inst2 archives A -> B written before next scan -> HTTP clears B within grace window) cleanly resolves A->B to 0 alerts & 0 timers while preserving other slots and independent tool alerts', async () => {
    const writeOrEscalatePlatformStop = await loadBundledWriteOrEscalate()

    // Pass 1: Exact dual-instance 200ms grace-window repro -> strictly 0 active alerts & 0 timers!
    {
      const dir = await makeTempDir('dsh-r6-p1-dual-')
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      const zlRoot = path.dirname(zlPaths.stopFile)

      const watcher1 = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 200,
        cooldownMs: 1_000
      })
      await watcher1.initializeBaseline()

      const coordinator1 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp1.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl1.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        postClearCooldownRangeMs: [0, 0],
        sleep: async () => undefined
      })
      const coordinator2 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp2.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl2.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        postClearCooldownRangeMs: [0, 0],
        sleep: async () => undefined
      })

      const router1 = createRecruitingHttpRouter({
        configStore,
        talentPoolStore: new TalentPoolStore({ configStore }),
        captureBatchStore: new CaptureBatchStore({
          configStore,
          talentPoolStore: new TalentPoolStore({ configStore })
        }),
        coordinator: coordinator1,
        blockerWatcher: watcher1,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore
        })
      })

      // 1. Write 100715 A and let it escalate past the 200ms grace window
      const stopA = await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T13:00:00.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '100715 告警甲'
        }
      })
      expect(stopA.written).toBe(true)
      await watcher1.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 240))
      expect(watcher1.listActiveAlerts()).toHaveLength(1)
      expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(0)

      // 2. Instance 2 archives A cleanly
      const clearA = await coordinator2.clearPlatformStopAndVerify('zhilian', {
        note: '实例2归档甲'
      })
      expect(clearA.archived).toBe(true)
      expect(await fs.lstat(zlPaths.stopFile).then(() => true, () => false)).toBe(false)

      // 3. Before watcher1 scans again, write new 100715 B to the same path
      const stopB = await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T13:00:05.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '100715 告警乙（同类替换）'
        }
      })
      expect(stopB.written).toBe(true)
      expect(stopB.eventId).not.toBe(stopA.eventId)

      // 4. watcher1 scans -> recognizes same-category replacement (1 active alert A + 1 pending grace timer B)
      await watcher1.scanPlatformFilesOnce()
      expect(watcher1.listActiveAlerts()).toHaveLength(1)
      expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      // 5. Within B's 200ms grace window, HTTP on Instance 1 clears B
      const httpRes = await router1.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/clear-stop',
        body: { note: '实例1在宽限期内解除乙' }
      })
      expect(httpRes.status).toBe(200)
      expect(await fs.lstat(zlPaths.stopFile).then(() => true, () => false)).toBe(false)

      // 6. Wait past 200ms grace window and rescan TWICE -> strictly 0 active alerts & 0 timers!
      await new Promise((r) => setTimeout(r, 260))
      await watcher1.scanPlatformFilesOnce()
      await watcher1.scanPlatformFilesOnce()
      expect(watcher1.listActiveAlerts()).toHaveLength(0)
      expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(0)

      watcher1.dispose()
    }

    // Pass 2: Unrelated slot-2 alert + independent same-slot tool alerts (:quota & :auth) stay intact when clearing default risk chain A->B
    {
      const dir = await makeTempDir('dsh-r6-p1-preserve-')
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      const zlRoot = path.dirname(zlPaths.stopFile)

      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 40,
        cooldownMs: 1_000
      })
      await watcher.initializeBaseline()

      // Seed independent alerts: another slot (`slot-2`), same-slot `:quota` tool blocker, and same-slot `:auth` tool blocker
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'slot-2',
        errorCode: 'ZHILIAN_PLATFORM_PAUSED',
        errorMessage: '副号阻断'
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'default',
        errorCode: 'QUOTA_EXHAUSTED',
        errorMessage: '主号额度不足'
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        accountSlotId: 'default',
        errorCode: 'ZHILIAN_SESSION_EXPIRED',
        errorMessage: '独立登录态工具提示'
      })

      const stopA = await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T13:10:00.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '主号 100715 甲'
        }
      })
      expect(stopA.written).toBe(true)
      await watcher.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 70))
      expect(watcher.listActiveAlerts()).toHaveLength(4)

      const coord1 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp1.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl1.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        postClearCooldownRangeMs: [0, 0],
        sleep: async () => undefined
      })
      const coord2 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp2.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl2.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        postClearCooldownRangeMs: [0, 0],
        sleep: async () => undefined
      })
      await coord2.clearPlatformStopAndVerify('zhilian', { note: '实例2归档甲' })
      await writeOrEscalatePlatformStop({
        root: zlRoot,
        record: {
          observedAt: '2026-12-21T13:10:05.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '主号 100715 乙'
        }
      })
      await watcher.scanPlatformFilesOnce()

      const router = createRecruitingHttpRouter({
        configStore,
        talentPoolStore: new TalentPoolStore({ configStore }),
        captureBatchStore: new CaptureBatchStore({
          configStore,
          talentPoolStore: new TalentPoolStore({ configStore })
        }),
        coordinator: coord1,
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
        body: { note: '主号宽限期内解除乙' }
      })
      expect(httpRes.status).toBe(200)

      await new Promise((r) => setTimeout(r, 70))
      await watcher.scanPlatformFilesOnce()
      await watcher.scanPlatformFilesOnce()

      const remaining = watcher.listActiveAlerts()
      expect(remaining).toHaveLength(3)
      expect(remaining.some((a) => a.source === 'platform_stop')).toBe(false)
      expect(remaining.some((a) => a.accountSlotId === 'slot-2')).toBe(true)
      expect(remaining.some((a) => a.fingerprint.endsWith(':quota'))).toBe(true)
      expect(remaining.some((a) => a.fingerprint.endsWith(':auth'))).toBe(true)
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(0)

      watcher.dispose()
    }
  })
})

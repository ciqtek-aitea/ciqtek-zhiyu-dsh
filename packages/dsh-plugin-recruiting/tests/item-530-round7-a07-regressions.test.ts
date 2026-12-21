import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  resolvePlatformStopPaths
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
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const resolved = fsSync.realpathSync(raw)
  tempDirs.push(resolved)
  return resolved
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fs.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 7 Final A07 Closure Regressions (Real Bundled CLI + Independent Tool Epoch)', () => {
  it('R7-P0-A07: real NodeCliRunner + bundled Zhilian CLI passes --disallow-risk-upgrade even after initial hard 100715, preserves late 100715 B with HTTP 409 & 1 active alert (control without B returns 200 & 0 alerts), and validates observedStopHash / stopFileFingerprint', async () => {
    const writeOrEscalatePlatformStop = await loadBundledWriteOrEscalate()

    for (const injectLateStopB of [true, false] as const) {
      const fakeHome = await makeTempDir(`dsh-r7-p0-cli-${injectLateStopB ? 'race' : 'ctrl'}-`)
      const stateRoot = path.join(fakeHome, '.local', 'state')
      const commonDir = path.join(stateRoot, 'zhilian-operations')
      const wsDir = path.join(fakeHome, 'ws')
      await fs.mkdir(commonDir, { recursive: true, mode: 0o700 })
      await writeJson(path.join(wsDir, '招聘配置', 'zhilian', '当前配置.json'), {
        version: 2,
        platform: 'zhilian',
        accountId: 'r7-54001',
        workspaceId: 'ws-r7-54001'
      })

      const stopA = await writeOrEscalatePlatformStop({
        root: commonDir,
        record: {
          observedAt: '2026-12-21T14:00:00.000Z',
          code: 100715,
          accountId: 'r7-54001',
          stopCategory: 'risk_or_blocked',
          message: '初始 100715 风控甲'
        }
      })
      expect(stopA.written).toBe(true)

      const seenCliArgs: string[][] = []
      const realBundledExecutor = async (req: {
        binary: string
        args: string[]
        cwd: string
        env: NodeJS.ProcessEnv
      }) => {
        seenCliArgs.push([...req.args])
        if (req.args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountId: 'r7-54001' } }),
            stderr: ''
          }
        }
        const proc = spawnSync(process.execPath, req.args, {
          cwd: req.cwd,
          env: {
            ...req.env,
            HOME: fakeHome,
            XDG_STATE_HOME: stateRoot
          },
          encoding: 'utf8',
          timeout: 20_000
        })
        return {
          exitCode: proc.status ?? 1,
          stdout: proc.stdout ?? '',
          stderr: proc.stderr ?? ''
        }
      }

      const host = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: stateRoot,
        platformSessionPaths: { zhilian: path.join(commonDir, 'session.json') },
        recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
        secretStoreOptions: { mode: 'memory' },
        postClearCooldownRangeMs: [20_000, 20_000],
        sleep: async () => undefined,
        cliExecutor: realBundledExecutor
      })
      const watcher = new SpecialistBlockerWatcher({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        graceWindowMs: 25,
        cooldownMs: 1_000
      })

      try {
        await watcher.initializeBaseline()
        // Wait for watcher baseline; trigger alert on stop A via scan after removing baseline state or observing
        await watcher.scanPlatformFilesOnce()
        await new Promise((r) => setTimeout(r, 40))

        const stopFile = path.join(commonDir, 'platform-stop.json')
        let stopBEventId: string | null = null
        if (injectLateStopB) {
          const origClearHold = host.cliRunner.channelWorkspaceClearHold.bind(host.cliRunner)
          vi.spyOn(host.cliRunner, 'channelWorkspaceClearHold').mockImplementation(
            async (platform, note, workspaceDir, options) => {
              // Confirm host ALREADY archived stop A before invoking real bundled Zhilian CLI!
              expect(await fs.lstat(stopFile).then(() => true, () => false)).toBe(false)
              // Inject brand-new 100715 B using the real bundled writer & scan watcher
              const stopB = await writeOrEscalatePlatformStop({
                root: commonDir,
                record: {
                  observedAt: '2026-12-21T14:00:05.000Z',
                  code: 100715,
                  accountId: 'r7-54001',
                  stopCategory: 'risk_or_blocked',
                  message: '宿主归档甲后新到 100715 乙'
                }
              })
              expect(stopB.written).toBe(true)
              stopBEventId = stopB.eventId
              await watcher.scanPlatformFilesOnce()
              await new Promise((r) => setTimeout(r, 45))
              return origClearHold(platform, note, workspaceDir, options)
            }
          )
        }

        const router = createRecruitingHttpRouter({
          configStore: host.configStore,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          jobPromptStore: host.jobPromptStore,
          coordinator: host.coordinator,
          blockerWatcher: watcher,
          zhiyuClient: host.zhiyuClient
        })

        const httpRes = await router.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { note: 'HR 确认解除初始 100715 甲' }
        })

        expect(
          seenCliArgs.some((args) => args.includes('--disallow-risk-upgrade'))
        ).toBe(true)

        if (injectLateStopB) {
          expect(stopBEventId).toBeTruthy()
          expect(httpRes.status).toBe(409)
          expect((httpRes.body as { error?: { code?: string } }).error?.code).toBe(
            'NEW_RISK_STOP_DETECTED'
          )
          expect(host.coordinator.getStatus('zhilian').state).toBe('intervention_required')
          const diskB = JSON.parse(await fs.readFile(stopFile, 'utf8')) as Record<string, unknown>
          expect(diskB.code).toBe(100715)
          expect(diskB.eventId).toBe(stopBEventId)
          await watcher.scanPlatformFilesOnce()
          expect(watcher.listActiveAlerts()).toHaveLength(1)
        } else {
          expect(httpRes.status).toBe(200)
          expect(host.coordinator.getStatus('zhilian').state).toBe('human_gui')
          expect(await fs.lstat(stopFile).then(() => true, () => false)).toBe(false)
          await watcher.scanPlatformFilesOnce()
          expect(watcher.listActiveAlerts()).toHaveLength(0)
        }
      } finally {
        watcher.dispose()
        host.dispose()
      }
    }

    // Defense-in-depth: even if a legacy CLI ignored --disallow-risk-upgrade and returned
    // an observedStopHash / stopFileFingerprint not matching preflight, coordinator rejects with 409!
    {
      const dir = await makeTempDir('dsh-r7-p0-fpcheck-')
      const stateRoot = path.join(dir, 'state')
      const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
      const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
      await writeOrEscalatePlatformStop({
        root: path.dirname(zlPaths.stopFile),
        record: {
          observedAt: '2026-12-21T14:10:00.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '预检 100715'
        }
      })
      const wrongHash = 'a'.repeat(64)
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
              data: { accountId: 'zl-fp' },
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
              data: {
                cleared: true,
                archived: [
                  {
                    originalFile: zlPaths.stopFile,
                    path: zlPaths.stopFile,
                    code: 100715,
                    stopCategory: 'risk_or_blocked',
                    observedStopHash: wrongHash,
                    stopFileFingerprint: `sha256:${wrongHash}`,
                    isRiskHold: true
                  }
                ]
              },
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
      const router = createRecruitingHttpRouter({
        configStore,
        talentPoolStore: new TalentPoolStore({ configStore }),
        captureBatchStore: new CaptureBatchStore({
          configStore,
          talentPoolStore: new TalentPoolStore({ configStore })
        }),
        coordinator,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore
        })
      })
      const res = await router.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/clear-stop',
        body: { note: '核验 observedStopHash 不匹配拒清' }
      })
      expect(res.status).toBe(409)
      expect((res.body as { error?: { code?: string } }).error?.code).toBe('NEW_RISK_STOP_DETECTED')
      expect(coordinator.getStatus('zhilian').state).toBe('intervention_required')

      // Also verify conflicting observedStopHash vs stopFileFingerprint (even when observedStopHash matches preflight) rejects with 409!
      const dir2 = await makeTempDir('dsh-r7-p0-fpconflict-')
      const stateRoot2 = path.join(dir2, 'state')
      const configStore2 = new ConfigStore({ hrWorkspace: dir2, platformStateRoot: stateRoot2 })
      const zlPaths2 = resolvePlatformStopPaths('zhilian', stateRoot2)
      const seeded2 = await writeOrEscalatePlatformStop({
        root: path.dirname(zlPaths2.stopFile),
        record: {
          observedAt: '2026-12-21T14:12:00.000Z',
          code: 100715,
          stopCategory: 'risk_or_blocked',
          message: '预检 100715（自洽校验）'
        }
      })
      const coord2 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir2, 'lp.json'),
        platformSessionPaths: { zhilian: path.join(dir2, 'zl.json') },
        platformStateRoot: stateRoot2,
        whoamiRetryDelayMs: 0,
        sleep: async () => undefined,
        protocolClients: {
          zhilian: {
            whoami: async () => ({
              ok: true,
              exitCode: 0,
              category: 'success',
              data: { accountId: 'zl-fp2' },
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
              data: {
                cleared: true,
                archived: [
                  {
                    originalFile: zlPaths2.stopFile,
                    path: zlPaths2.stopFile,
                    code: 100715,
                    stopCategory: 'risk_or_blocked',
                    observedStopHash: seeded2.stopHash,
                    stopFileFingerprint: `sha256:${'b'.repeat(64)}`,
                    isRiskHold: true
                  }
                ]
              },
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
      const router2 = createRecruitingHttpRouter({
        configStore: configStore2,
        talentPoolStore: new TalentPoolStore({ configStore: configStore2 }),
        captureBatchStore: new CaptureBatchStore({
          configStore: configStore2,
          talentPoolStore: new TalentPoolStore({ configStore: configStore2 })
        }),
        coordinator: coord2,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore: configStore2
        })
      })
      const res2 = await router2.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/zhilian/clear-stop',
        body: { note: '核验主摘要与指纹冲突拒清' }
      })
      expect(res2.status).toBe(409)
      expect((res2.body as { error?: { code?: string } }).error?.code).toBe('NEW_RISK_STOP_DETECTED')
      expect(coord2.getStatus('zhilian').state).toBe('intervention_required')
    }
  })

  it('R7-P1-A07: in dual-instance A->B replacement, independent CAPTCHA_REQUIRED tool blocker reported AFTER ZHILIAN_PLATFORM_PAUSED (before clear, during cooldown persist before return, or after clear return) keeps separate grace key (3->1->0) and survives cleanly as 1 CAPTCHA_REQUIRED alert while A->B file chain clears', async () => {
    const writeOrEscalatePlatformStop = await loadBundledWriteOrEscalate()

    for (const order of [
      'paused-then-captcha-before-clear',
      'paused-then-captcha-after-cooldown-persist',
      'after-clear-return'
    ] as const) {
      const dir = await makeTempDir(`dsh-r7-p1-${order}-`)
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

      const coord1 = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'lp1.json'),
        platformSessionPaths: { zhilian: path.join(dir, 'zl1.json') },
        platformStateRoot: stateRoot,
        whoamiRetryDelayMs: 0,
        postClearCooldownRangeMs:
          order === 'paused-then-captcha-after-cooldown-persist' ? [20_000, 20_000] : [0, 0],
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

      const router1 = createRecruitingHttpRouter({
        configStore,
        talentPoolStore: new TalentPoolStore({ configStore }),
        captureBatchStore: new CaptureBatchStore({
          configStore,
          talentPoolStore: new TalentPoolStore({ configStore })
        }),
        coordinator: coord1,
        blockerWatcher: watcher1,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: {} as never,
          configStore
        })
      })

      try {
        // 1. Create 100715 A and let it escalate
        const stopA = await writeOrEscalatePlatformStop({
          root: zlRoot,
          record: {
            observedAt: '2026-12-21T15:00:00.000Z',
            code: 100715,
            stopCategory: 'risk_or_blocked',
            message: '100715 甲'
          }
        })
        expect(stopA.written).toBe(true)
        await watcher1.scanPlatformFilesOnce()
        await new Promise((r) => setTimeout(r, 240))
        expect(watcher1.listActiveAlerts()).toHaveLength(1)
        expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(0)

        // 2. Instance 2 archives A, then write 100715 B before watcher1 scans again
        await coord2.clearPlatformStopAndVerify('zhilian', { note: '实例2归档甲' })
        const stopB = await writeOrEscalatePlatformStop({
          root: zlRoot,
          record: {
            observedAt: '2026-12-21T15:00:05.000Z',
            code: 100715,
            stopCategory: 'risk_or_blocked',
            message: '100715 乙'
          }
        })
        expect(stopB.written).toBe(true)
        await watcher1.scanPlatformFilesOnce()
        expect(watcher1.listActiveAlerts()).toHaveLength(1)
        expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

        if (order === 'paused-then-captcha-before-clear') {
          // First report file-derived ZHILIAN_PLATFORM_PAUSED (timer 1 -> 2), then independent CAPTCHA_REQUIRED (timer 2 -> 3)!
          watcher1.observeToolOrCliBlocker({
            platform: 'zhilian',
            errorCode: 'ZHILIAN_PLATFORM_PAUSED',
            errorMessage: '平台暂停提示（先到）'
          })
          expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(2)
          watcher1.observeToolOrCliBlocker({
            platform: 'zhilian',
            errorCode: 'CAPTCHA_REQUIRED',
            errorMessage: '解除乙前报入独立验证码拦截（后到）'
          })
          expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(3)
        } else if (order === 'paused-then-captcha-after-cooldown-persist') {
          // First report ZHILIAN_PLATFORM_PAUSED before clear (timer 1 -> 2), then inject CAPTCHA_REQUIRED
          // right AFTER persistPostClearCooldownToDisk completes and BEFORE HTTP returns (timer 2 -> 3)!
          watcher1.observeToolOrCliBlocker({
            platform: 'zhilian',
            errorCode: 'ZHILIAN_PLATFORM_PAUSED',
            errorMessage: '平台暂停提示（先到）'
          })
          expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(2)
          const coordPriv = coord1 as unknown as {
            persistPostClearCooldownToDisk: (
              slotKey: string,
              untilMs: number,
              ownerToken?: string
            ) => Promise<void>
          }
          const origPersist = coordPriv.persistPostClearCooldownToDisk.bind(coord1)
          let injectedCaptcha = false
          coordPriv.persistPostClearCooldownToDisk = async (slotKey, untilMs, ownerToken) => {
            await origPersist(slotKey, untilMs, ownerToken)
            if (!injectedCaptcha && untilMs > Date.now()) {
              injectedCaptcha = true
              watcher1.observeToolOrCliBlocker({
                platform: 'zhilian',
                errorCode: 'CAPTCHA_REQUIRED',
                errorMessage: '冷静期落盘后返回前报入独立验证码拦截'
              })
              expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(3)
            }
          }
        }

        // 3. HTTP clears B inside B's grace window
        const httpRes = await router1.handleRequest({
          method: 'POST',
          path: '/api/recruiting/channels/zhilian/clear-stop',
          body: { note: `解除乙 (${order})` }
        })
        expect(httpRes.status).toBe(200)
        expect(await fs.lstat(zlPaths.stopFile).then(() => true, () => false)).toBe(false)

        if (order === 'after-clear-return') {
          watcher1.observeToolOrCliBlocker({
            platform: 'zhilian',
            errorCode: 'CAPTCHA_REQUIRED',
            errorMessage: '解除乙后报入独立验证码拦截'
          })
          expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)
        } else {
          // Both file B timer and file-derived ZHILIAN_PLATFORM_PAUSED timer cancelled (3 -> 1);
          // independent CAPTCHA_REQUIRED timer MUST survive!
          expect(watcher1.listActiveAlerts()).toHaveLength(0)
          expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)
        }

        // 4. Advance past 200ms grace window and rescan TWICE -> strictly 1 CAPTCHA_REQUIRED alert & 0 timers (3 -> 1 -> 0)!
        await new Promise((r) => setTimeout(r, 260))
        await watcher1.scanPlatformFilesOnce()
        await watcher1.scanPlatformFilesOnce()

        const active = watcher1.listActiveAlerts()
        expect(active).toHaveLength(1)
        expect(active[0]?.source).toBe('tool_blocker')
        expect(active[0]?.errorCode).toBe('CAPTCHA_REQUIRED')
        expect(watcher1.getDiagnosticsSummary().pendingGraceTimersCount).toBe(0)
      } finally {
        watcher1.dispose()
      }
    }
  })
})

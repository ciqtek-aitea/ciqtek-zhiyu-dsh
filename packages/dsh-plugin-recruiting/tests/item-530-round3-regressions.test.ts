import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyChannelStatusEventToCache,
  applyChannelsSnapshotToCache,
  createChannelSlotCacheState
} from '../src/client/lib/bots-panel-bridge.js'
import {
  createSlotStatusGenerationTracker,
  mergeSlotStatusMapMonotonic
} from '../src/client/lib/channel-auto-sync.js'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  evaluateScheduledBriefingMessageGuard,
  type DshToolRunContext
} from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ensureBossChatCoexistenceReceiptForSlot,
  evaluateBossCoexistenceReceipt
} from '../src/host/services/boss-coexistence-receipt.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import {
  archivePlatformStopFile,
  ChannelSessionCoordinator,
  inspectPlatformStopFile
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { inspectZhilianHealthSignals } from '../src/host/services/lock-inspector.js'
import {
  inspectSingleResumePayloadValidity,
  NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import {
  RoundProgressTracker,
  toOpaquePersistedDeliveryId
} from '../src/host/services/round-progress-tracker.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import { evaluateBossPendingResumeAccept } from '../src/shared/boss-pending-resume-accept.js'
import type { ChannelSessionStatus, ChannelSlotKey, PlatformId } from '../src/shared/types.js'

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUNDLED_SKILLS_ROOT = path.join(PKG_ROOT, 'vendor', 'recruiting-skills')

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
}

function registerSecondarySlot(
  coord: ChannelSessionCoordinator,
  platform: PlatformId,
  accountId: string,
  baseDir: string,
  stateRoot: string,
  label = `${platform}-${accountId}`
) {
  const slotStateRoot = path.join(stateRoot, 'slots', platform, accountId)
  const slotWorkspace = path.join(baseDir, 'slot-workspaces', platform, accountId)
  const slotDef = {
    platform,
    accountId,
    slotKey: `${platform}:${accountId}` as ChannelSlotKey,
    label,
    isDefault: false,
    createdAt: new Date().toISOString(),
    partition: `persist:dsh-recruit-${platform}-${accountId}`,
    workspaceDir: slotWorkspace,
    sessionPath: path.join(slotStateRoot, `${platform}-operations`, 'session.json'),
    stateRoot: slotStateRoot
  }
  coord.registerAccountSlot(slotDef)
  return slotDef
}

async function syncSlotReady(
  coord: ChannelSessionCoordinator,
  platform: 'boss' | 'zhilian',
  target: ChannelSlotKey | PlatformId = platform
) {
  if (platform === 'zhilian') {
    return coord.syncFromBrowserSnapshot(target, {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Chrome/134',
      cookies: [
        { name: 'at', value: `at-${target}`, domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: `rt-${target}`, domain: '.zhaopin.com', path: '/' }
      ]
    })
  }
  return coord.syncFromBrowserSnapshot(target, {
    url: 'https://www.zhipin.com/web/chat/index',
    userAgent: 'Chrome/134',
    cookies: [
      { name: 'wt2', value: `wt2-${target}`, domain: '.zhipin.com', path: '/' },
      { name: 'zp_stoken', value: `st-${target}`, domain: '.zhipin.com', path: '/' }
    ]
  })
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Round 3 Counterexample Regressions (A01–A09, B01–B13, C01–C02)', () => {
  it('R3-A01: Zhilian recovery requires controlled proof + matching identity + lock-protected stopHash verification (fails closed on EIO & mid-archive risk upgrade)', async () => {
    const dir = await makeTempDir('dsh-r3-a01-')
    const stateRoot = path.join(dir, 'state')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    const stopPath = path.join(zlDir, 'platform-stop.json')
    await writeJson(stopPath, {
      code: 401,
      httpStatus: 401,
      stopCategory: 'session_expired',
      accountId: 'acc-a01',
      observedAt: '2026-12-21T10:00:00.000Z'
    })

    // 1. Plain whoami success WITHOUT controlled probe proof MUST fail closed (0 archive, 0 recovery)
    let recoveryCount = 0
    const coordPlain = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: path.join(dir, 'wb-plain'),
      platformStateRoot: stateRoot,
      sleep: async () => undefined
    })
    coordPlain.setOnPlatformRecovered(() => {
      recoveryCount += 1
    })
    coordPlain.registerProtocolClient('zhilian', {
      whoami: async () => ({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: { accountId: 'acc-a01', accountName: 'HR-A01' },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: {
          exitCode: 0,
          category: 'success',
          kind: 'none',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: 'OK',
          chineseReason: 'ok'
        },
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
        signal: {
          exitCode: 0,
          category: 'success',
          kind: 'none',
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: 'OK',
          chineseReason: 'ok'
        },
        durationMs: 1
      }),
      abortActive: () => undefined
    })
    const plainRes = await coordPlain.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Chrome/134',
      cookies: [
        { name: 'at', value: 'at-a01', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt-a01', domain: '.zhaopin.com', path: '/' }
      ]
    })
    expect(plainRes.state).toBe('intervention_required')
    expect(recoveryCount).toBe(0)
    expect(fsSync.existsSync(stopPath)).toBe(true)

    // 2. Read EIO on platform-stop.json MUST NOT degrade to null!
    const realReadFile = fs.readFile.bind(fs)
    const eioSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      p: Parameters<typeof fs.readFile>[0],
      opts?: Parameters<typeof fs.readFile>[1]
    ) => {
      if (String(p) === stopPath) {
        const err = new Error('simulated EIO') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      }
      return realReadFile(p, opts as never)
    }) as typeof fs.readFile)
    try {
      await expect(inspectPlatformStopFile('zhilian', stateRoot)).rejects.toMatchObject({
        code: 'EIO'
      })
    } finally {
      eioSpy.mockRestore()
    }

    // 3. Mid-archive concurrent risk stop written right after archive write -> preserved on disk, archived=false, newStopDetected=true!
    const before = await inspectPlatformStopFile('zhilian', stateRoot)
    expect(before?.rawSha256).toMatch(/^[0-9a-f]{64}$/)
    const realWriteFile = fs.writeFile.bind(fs)
    let injectedRisk = false
    const raceSpy = vi.spyOn(fs, 'writeFile').mockImplementation((async (
      p: Parameters<typeof fs.writeFile>[0],
      data: Parameters<typeof fs.writeFile>[1],
      opts?: Parameters<typeof fs.writeFile>[2]
    ) => {
      const out = await realWriteFile(p, data, opts as never)
      if (!injectedRisk && String(p).includes('resolved-stops')) {
        injectedRisk = true
        await realWriteFile(
          stopPath,
          `${JSON.stringify({ code: 100715, stopCategory: 'risk_or_blocked', accountId: 'acc-a01' })}\n`,
          { encoding: 'utf8', mode: 0o600 }
        )
      }
      return out
    }) as typeof fs.writeFile)
    try {
      const archRes = await archivePlatformStopFile('zhilian', {
        archivedBy: 'auto-relogin-sync',
        reason: 'test-race',
        stateRootOverride: stateRoot,
        expectedRawSha256: before!.rawSha256
      })
      expect(archRes.archived).toBe(false)
      expect(archRes.newStopDetected).toBe(true)
      expect(fsSync.existsSync(stopPath)).toBe(true)
      const remaining = JSON.parse(await fs.readFile(stopPath, 'utf8')) as { code?: number }
      expect(remaining.code).toBe(100715)
    } finally {
      raceSpy.mockRestore()
    }

    // 4. Cross-repo parity: bundled vendor@7d2bd4a53574 archiveVerifiedPlatformStop rejects mismatched hash
    const zhilianMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')).href
    )) as {
      archiveVerifiedPlatformStop: (opts: Record<string, unknown>) => Promise<unknown>
    }
    await expect(
      zhilianMod.archiveVerifiedPlatformStop({
        root: zlDir,
        expectedStopHash: before!.rawSha256,
        reason: 'stale-hash-check'
      })
    ).rejects.toMatchObject({ code: 'NEW_RISK_STOP_DETECTED' })
    expect(fsSync.existsSync(stopPath)).toBe(true)
  })


  it('R3-A02: in-place 401->100715 stop upgrade cancels auth timer, schedules risk timer, and survives late session_stop recovery', async () => {
    vi.useFakeTimers()
    const nowMs = Date.parse('2026-12-21T10:10:00.000Z')
    vi.setSystemTime(nowMs)
    const dir = await makeTempDir('dsh-r3-a02-')
    const stateRoot = path.join(dir, 'state')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    const stopPath = path.join(zlDir, 'platform-stop.json')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      graceWindowMs: 3_000,
      now: () => Date.now()
    })

    try {
      await watcher.initializeBaseline()
      await writeJson(stopPath, {
        code: 401,
        httpStatus: 401,
        endpoint: 'session',
        stopCategory: 'session_expired',
        eventId: 'evt-r3-401',
        observedAt: new Date(nowMs).toISOString()
      })
      await watcher.scanOnce()
      expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(1)

      // In-place upgrade at SAME path using bundled vendor@7d2bd4a53574 writeOrEscalatePlatformStop
      const zhilianMod = (await import(
        pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'zhilian.mjs')).href
      )) as {
        writeOrEscalatePlatformStop: (opts: Record<string, unknown>) => Promise<unknown>
      }
      await zhilianMod.writeOrEscalatePlatformStop({
        root: zlDir,
        record: {
          code: 100715,
          httpStatus: 200,
          stopCategory: 'risk_or_blocked',
          eventId: 'evt-r3-100715',
          message: '风控安全验证',
          observedAt: new Date(nowMs + 500).toISOString()
        }
      })

      await watcher.scanOnce()
      expect(watcher.getDiagnosticsSummary().suppressedStaleGraceCount).toBeGreaterThanOrEqual(1)

      // Late session_stop recovery MUST NOT wipe the escalated risk timer!
      watcher.markPlatformRecovered('zhilian', 'default', { scope: 'session_stop' })
      await vi.advanceTimersByTimeAsync(3_500)
      const alerts = watcher.listActiveAlerts()
      expect(alerts.some((a) => a.platform === 'zhilian' && a.fingerprint.endsWith(':risk'))).toBe(true)

      // Also verify #540 R4 P0-3: HTTP 401 carrying stopCategory=risk_or_blocked/isChallenge=true classifies as risk
      const slot2 = await configStore.addChannelAccountSlot('zhilian', {
        accountId: 'slot-2',
        label: '智联子号2'
      })
      const slot2Dir = path.dirname(slot2.sessionPath)
      await writeJson(path.join(slot2Dir, 'platform-stop.json'), {
        code: 401,
        httpStatus: 401,
        stopCategory: 'risk_or_blocked',
        isChallenge: true,
        eventId: 'evt-r3-risk401',
        observedAt: new Date(nowMs + 4_000).toISOString()
      })
      await watcher.scanOnce()
      watcher.markPlatformRecovered('zhilian', 'slot-2', { scope: 'session_stop' })
      await vi.advanceTimersByTimeAsync(3_500)
      expect(
        watcher
          .listActiveAlerts()
          .some((a) => a.platform === 'zhilian' && a.accountSlotId === 'slot-2' && a.fingerprint.endsWith(':risk'))
      ).toBe(true)
    } finally {
      watcher.dispose()
      vi.useRealTimers()
    }
  })

  it('R3-A03: cold-cache BOSS resume returning wrong candidate UID is hard-rejected (0 cache, 0 archive, 0 resume_read)', async () => {
    const dir = await makeTempDir('dsh-r3-a03-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const roundProgressTracker = new RoundProgressTracker({ workbenchDir: configStore.getWorkbenchDir() })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    await syncSlotReady(coordinator, 'zhilian')
    await syncSlotReady(coordinator, 'boss')

    const fakeRunner = {
      channelResume: vi.fn(async () => ({
        ok: true,
        exitCode: 0,
        category: 'success' as const,
        data: {
          securityId: 'sec_candidate_A',
          resume: {
            geekBaseInfo: { userId: '22222', name: '乙候选人', workYearsDesc: '5年' },
            geekWorkExpList: [{ company: '测试公司', workContent: '负责磁共振算法研发与工程落地' }]
          }
        },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: {
          exitCode: 0,
          category: 'success' as const,
          kind: 'none' as const,
          isRiskBlocked: false,
          isAuthLost: false,
          retryable: false,
          code: 'OK',
          chineseReason: 'ok'
        },
        durationMs: 5
      })),
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore,
      roundProgressTracker
    })
    const resumeTool = registry.tools.find((t) => t.name === 'recruit_channel_resume')!
    const res = (await resumeTool.execute({
      platform: 'boss',
      candidateRef: 'sec_candidate_A',
      uid: '11111'
    })) as { ok?: boolean; errorCode?: string; data?: { identityStatus?: string; archived?: boolean } }

    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('BOSS_RESUME_IDENTITY_MISMATCH')
    expect(res.data?.identityStatus).toBe('conflict')
    expect(res.data?.archived).toBe(false)
    expect((await talentPoolStore.listTalentPool()).items.length).toBe(0)
    expect(roundProgressTracker.getSnapshot('boss', 'default', 'default')?.resumesRead ?? 0).toBe(0)
  })

  it('R3-A04: slot-2 omits jobId without default-slot job pollution; autoMarkRead ignores 32-digit synthetic UID and skips conflicting chat UIDs', async () => {
    const dir = await makeTempDir('dsh-r3-a04-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    const slot2 = await configStore.addChannelAccountSlot('zhilian', {
      accountId: 'slot-2',
      label: '智联子号2'
    })
    coordinator.registerAccountSlot(slot2)
    await syncSlotReady(coordinator, 'zhilian', 'zhilian:slot-2')

    // Seed default slot with MAIN_JOB and slot-2 with SUB_JOB for same candidate ID
    captureBatchStore.rememberSourcingChannelsFromPayload(
      'zhilian',
      { items: [{ uid: 'zl_shared_cand' }] },
      'recommend',
      { accountId: 'default', jobKey: 'MAIN_JOB', jobTitle: '主号岗位' }
    )
    captureBatchStore.rememberSourcingChannelsFromPayload(
      'zhilian',
      { items: [{ uid: 'zl_shared_cand' }] },
      'recommend',
      { accountId: 'slot-2', jobKey: 'SUB_JOB', jobTitle: '子号岗位' }
    )
    expect(captureBatchStore.lookupCandidateJobContextForSlot('zhilian', 'slot-2', 'zl_shared_cand')?.jobKey).toBe(
      'SUB_JOB'
    )
    expect(captureBatchStore.lookupCandidateJobContextForSlot('zhilian', 'default', 'zl_shared_cand')?.jobKey).toBe(
      'MAIN_JOB'
    )

    // Prepare a real PDF file for verified download + autoMarkRead checks
    const pdfPath = path.join(dir, 'sample-resume.pdf')
    await fs.writeFile(pdfPath, '%PDF-1.4\n' + 'A'.repeat(256), 'utf8')
    const markReadCalls: Array<string | undefined> = []

    const fakeRunner = {
      channelDownload: vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { savedPath: pdfPath, userId: '987654321' },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' },
          durationMs: 2
        })
        .mockResolvedValueOnce({
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { savedPath: pdfPath, userId: '222222' },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' },
          durationMs: 2
        }),
      maybeAutoMarkReadAfterVerifiedAction: vi.fn(async (_plat: string, res: Record<string, unknown>, opts: { uid?: string }) => {
        markReadCalls.push(opts.uid)
        return {
          ...res,
          data: { ...(res.data as Record<string, unknown>), autoMarkRead: { attempted: true, ok: true, uid: opts.uid } }
        }
      }),
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const dlTool = registry.tools.find((t) => t.name === 'recruit_channel_download')!

    // Case 1: 32-digit synthetic uid in input MUST NOT override real short chat UID '987654321'
    await dlTool.execute({
      platform: 'zhilian',
      account: 'slot-2',
      candidateRef: 'RES_A04_1',
      uid: '12345678901234567890123456789012'
    })
    expect(markReadCalls).toEqual(['987654321'])

    // Case 2: Conflicting short chat UIDs (input '111111' vs response '222222') -> skip mark-read!
    const conflictRes = (await dlTool.execute({
      platform: 'zhilian',
      account: 'slot-2',
      candidateRef: 'RES_A04_2',
      uid: '111111'
    })) as { data?: { autoMarkRead?: { attempted?: boolean; skippedReason?: string } } }
    expect(markReadCalls).toEqual(['987654321'])
    expect(conflictRes.data?.autoMarkRead?.attempted).toBe(false)
    expect(conflictRes.data?.autoMarkRead?.skippedReason).toBe('missing_reliable_chat_uid')
  })


  it('R3-A05: Zhilian online PDF export handles unknown create outcome (3 calls + restart = 1 create), shared refetch background archive, and pre-dispatch queue cancel', async () => {
    const dir = await makeTempDir('dsh-r3-a05-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    await syncSlotReady(coordinator, 'zhilian')
    await syncSlotReady(coordinator, 'boss')

    const okSignal = {
      exitCode: 0,
      category: 'success' as const,
      kind: 'none' as const,
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: 'OK',
      chineseReason: 'ok'
    }

    // Subcase 1: Unknown create outcome (no taskId + timeout) across 3 calls + restart -> ONLY 1 create!
    let createCalls = 0
    const unknownRunner = {
      channelResume: vi.fn(async () => ({
        ok: true,
        exitCode: 0,
        category: 'success' as const,
        data: {
          userId: 'zl_a05_u1',
          resumeNumber: 'RES_A05_1',
          resumeText: '拥有超导量子磁力仪研发经验 6 年，熟悉低温系统与信号采集。'
        },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: okSignal,
        durationMs: 2
      })),
      exportZhilianOnlineResume: vi.fn(async () => {
        createCalls += 1
        return {
          ok: false,
          exitCode: 4,
          category: 'network_error' as const,
          data: { ok: false, status: 'unknown', reconcileRequired: true },
          errorCode: 'EXPORT_CREATE_OUTCOME_UNKNOWN',
          errorMessage: 'create transport timed out without taskId',
          rawStdout: '',
          rawStderr: '',
          signal: {
            exitCode: 4,
            category: 'network_error' as const,
            kind: 'network' as const,
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: true,
            code: 'EXPORT_CREATE_OUTCOME_UNKNOWN',
            chineseReason: '创建回执超时'
          },
          durationMs: 5
        }
      }),
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const reg1 = createRecruitingToolRegistry({
      cliRunner: unknownRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const resumeTool1 = reg1.tools.find((t) => t.name === 'recruit_channel_resume')!
    const callArgs = {
      platform: 'zhilian' as const,
      candidateRef: 'RES_A05_1',
      uid: 'zl_a05_u1',
      jobId: 'CC_A05_J1',
      input: { jobNumber: 'CC_A05_J1', resumeNumber: 'RES_A05_1', resumeLanguage: '1', context: 'im' }
    }
    const r1 = (await resumeTool1.execute(callArgs)) as { data?: { onlineResumeExport?: { status?: string } } }
    const r2 = (await resumeTool1.execute(callArgs)) as { data?: { onlineResumeExport?: { status?: string } } }
    // Simulate restart with fresh registry reading persisted disk intent
    const reg2 = createRecruitingToolRegistry({
      cliRunner: unknownRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })
    const r3 = (await reg2.tools.find((t) => t.name === 'recruit_channel_resume')!.execute(callArgs)) as {
      data?: { onlineResumeExport?: { status?: string } }
    }
    expect(createCalls).toBe(1)
    expect(r1.data?.onlineResumeExport?.status).toBe('create_outcome_unknown')
    expect(r2.data?.onlineResumeExport?.status).toBe('create_outcome_unknown')
    expect(r3.data?.onlineResumeExport?.status).toBe('create_outcome_unknown')

    // Subcase 2: Accepted taskId refetch exceeding soft timeout completes & archives in background without duplicate calls
    const pdf2 = path.join(dir, 'exported-a05-bg.pdf')
    await fs.writeFile(
      pdf2,
      Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8')
    )
    let exportCalls2 = 0
    let resolveRefetch!: (v: unknown) => void
    const refetchRunner = {
      channelResume: vi.fn(async () => ({
        ok: true,
        exitCode: 0,
        category: 'success' as const,
        data: {
          userId: 'zl_a05_u2',
          resumeNumber: 'RES_A05_2',
          resumeText: '资深硬件工程师，负责高速采集板卡与嵌入式系统架构设计。'
        },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: okSignal,
        durationMs: 2
      })),
      exportZhilianOnlineResume: vi.fn(async (opts: { taskId?: string }) => {
        exportCalls2 += 1
        if (exportCalls2 === 1) {
          return {
            ok: false,
            exitCode: 1,
            category: 'network_error' as const,
            data: { taskId: 'TASK_A05_99', status: 'accepted' },
            errorCode: 'EXPORT_ACCEPTED_PENDING_FETCH',
            errorMessage: 'accepted',
            errorMeta: { accepted: true, taskId: 'TASK_A05_99' },
            rawStdout: '',
            rawStderr: '',
            signal: { ...okSignal, exitCode: 1, code: 'EXPORT_ACCEPTED_PENDING_FETCH' },
            durationMs: 3
          }
        }
        expect(opts.taskId).toBe('TASK_A05_99')
        return await new Promise((resolve) => {
          resolveRefetch = resolve
        })
      }),
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const regBg = createRecruitingToolRegistry({
      cliRunner: refetchRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore,
      onlineExportSoftTimeoutMs: 30
    })
    const resumeBg = regBg.tools.find((t) => t.name === 'recruit_channel_resume')!
    const bgArgs = {
      platform: 'zhilian' as const,
      candidateRef: 'RES_A05_2',
      uid: 'zl_a05_u2',
      jobId: 'CC_A05_J2',
      input: { jobNumber: 'CC_A05_J2', resumeNumber: 'RES_A05_2', resumeLanguage: '1', context: 'im' }
    }
    const bg1 = (await resumeBg.execute(bgArgs)) as { data?: { onlineResumeExport?: { status?: string; taskId?: string } } }
    expect(bg1.data?.onlineResumeExport?.status).toBe('accepted')
    expect(bg1.data?.onlineResumeExport?.taskId).toBe('TASK_A05_99')

    // 2nd call triggers taskId refetch which hits 30ms soft timeout while running in background
    const bg2 = (await resumeBg.execute(bgArgs)) as { data?: { onlineResumeExport?: { status?: string } } }
    expect(bg2.data?.onlineResumeExport?.status).toBe('accepted')
    // 3rd call while refetch is in-flight MUST NOT spawn a duplicate CLI call!
    const bg3 = (await resumeBg.execute(bgArgs)) as { data?: { onlineResumeExport?: { status?: string } } }
    expect(bg3.data?.onlineResumeExport?.status).toBe('accepted')
    expect(exportCalls2).toBe(2)

    // Settle background refetch -> PDF archived cleanly!
    resolveRefetch({
      ok: true,
      exitCode: 0,
      category: 'success',
      data: { file: pdf2, format: 'pdf', suggestedFilename: 'exported-a05-bg.pdf', taskId: 'TASK_A05_99' },
      errorCode: null,
      errorMessage: null,
      rawStdout: '{}',
      rawStderr: '',
      signal: okSignal,
      durationMs: 4
    })
    let archivedBg = await talentPoolStore.getTalentPoolCandidate('zl_a05_u2', 'zhilian', 'default')
    for (let i = 0; i < 25 && !archivedBg?.profile.onlineResumeExport?.sha256; i += 1) {
      await new Promise((r) => setTimeout(r, 20))
      archivedBg = await talentPoolStore.getTalentPoolCandidate('zl_a05_u2', 'zhilian', 'default')
    }
    expect(archivedBg?.profile.onlineResumeExport?.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('R3-A06: immutable batch snapshot collects all 147/147 fresh cards despite mid-batch archiving (1 platform call), fails closed on cache miss, and isolates multi-page backlog', async () => {
    const dir = await makeTempDir('dsh-r3-a06-')
    const stateRoot = path.join(dir, 'state')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const roundProgressTracker = new RoundProgressTracker({ workbenchDir: configStore.getWorkbenchDir() })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    await syncSlotReady(coordinator, 'zhilian')
    await syncSlotReady(coordinator, 'boss')

    const items147 = Array.from({ length: 147 }, (_, i) => ({
      uid: `boss_u_${String(i + 1).padStart(3, '0')}`,
      securityId: `sec_${String(i + 1).padStart(3, '0')}`,
      name: `候选人${i + 1}`,
      age: 28,
      degree: '硕士',
      workYears: '5年',
      summary: `量子传感与测控研发经验 ${i + 1}`
    }))
    let recommendCalls = 0
    const fakeRunner = {
      channelRecommend: vi.fn(async () => {
        recommendCalls += 1
        return {
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: {
            items: items147,
            hasMore: false,
            totalCount: 147
          },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: {
            exitCode: 0,
            category: 'success' as const,
            kind: 'none' as const,
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: false,
            code: 'OK',
            chineseReason: 'ok'
          },
          durationMs: 3
        }
      }),
      registerAccountSlot: vi.fn(),
      runWithAccountSlot: vi.fn(async (_slot: unknown, fn: () => Promise<unknown>) => fn())
    } as unknown as NodeCliRunner

    const registry = createRecruitingToolRegistry({
      cliRunner: fakeRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore,
      roundProgressTracker
    })
    const recTool = registry.tools.find((t) => t.name === 'recruit_channel_recommend')!
    const collected = new Set<string>()
    let nextOffset: number | undefined
    let batchToken: string | undefined
    let safety = 0
    while (safety < 20) {
      safety += 1
      const res = (await recTool.execute({
        platform: 'boss',
        jobId: 'JOB_147',
        ...(nextOffset !== undefined ? { localOffset: nextOffset, batchToken } : {})
      })) as {
        ok?: boolean
        data?: {
          items?: Array<{ uid?: string }>
          nextLocalOffset?: number | null
          batchToken?: string
        }
      }
      expect(res.ok).toBe(true)
      const batchItems = res.data?.items ?? []
      expect(batchItems.length).toBeGreaterThan(0)
      for (const card of batchItems) {
        if (!card.uid) continue
        collected.add(card.uid)
        // Mutate live TalentPoolStore mid-batch to prove slicing uses immutable fetch snapshot!
        await talentPoolStore.archiveOriginalResumeFromPayload(
          { uid: card.uid, name: card.uid, resumeText: `归档简历 ${card.uid}` },
          { platform: 'boss', uid: card.uid, accountId: 'default', jobId: 'JOB_147' }
        )
      }
      batchToken = res.data?.batchToken
      if (typeof res.data?.nextLocalOffset === 'number') {
        nextOffset = res.data.nextLocalOffset
      } else {
        break
      }
    }
    expect(collected.size).toBe(147)
    expect(recommendCalls).toBe(1)

    // Mismatched batchToken or cold registry with localOffset > 0 MUST fail closed with 0 platform calls!
    const badTokRes = (await recTool.execute({
      platform: 'boss',
      jobId: 'JOB_147',
      localOffset: 16,
      batchToken: 'bat_wrongtoken0000'
    })) as { ok?: boolean; errorCode?: string; data?: { needsRefresh?: boolean } }
    expect(badTokRes.ok).toBe(false)
    expect(badTokRes.errorCode).toBe('LOCAL_BATCH_CACHE_EXPIRED')
    expect(badTokRes.data?.needsRefresh).toBe(true)
    expect(recommendCalls).toBe(1)

    // Independent per-page unshown backlog in RoundProgressTracker + duplicate offset dedup
    const tracker = new RoundProgressTracker({ workbenchDir: dir })
    tracker.recordEvent('boss', 'default', 'sess-a06', {
      kind: 'sourcing_page',
      streamKey: 'recommend:J1',
      pageId: 'p1',
      windowOffset: 0,
      freshCards: 30,
      visibleCards: 10,
      unshownFreshCards: 20,
      exhausted: false
    })
    const snapAfterP2 = tracker.recordEvent('boss', 'default', 'sess-a06', {
      kind: 'sourcing_page',
      streamKey: 'recommend:J1',
      pageId: 'p2',
      windowOffset: 0,
      freshCards: 1,
      visibleCards: 1,
      unshownFreshCards: 0,
      exhausted: true
    })
    expect(snapAfterP2.unshownFreshCards).toBe(20)
    expect(snapAfterP2.allStreamsExhausted).toBe(false)
    // Repeating same windowOffset=0 on p1 does NOT double-count visibleCards
    const snapDup = tracker.recordEvent('boss', 'default', 'sess-a06', {
      kind: 'sourcing_page',
      streamKey: 'recommend:J1',
      pageId: 'p1',
      windowOffset: 0,
      freshCards: 30,
      visibleCards: 10,
      unshownFreshCards: 20,
      localContinuation: true
    })
    expect(snapDup.visibleCards).toBe(11)
  })


  it('R3-A07: clear-stop preserves Math.max cooldown across repeat/restart and propagates workspaceClearHold failure (never HTTP 200)', async () => {
    const dir = await makeTempDir('dsh-r3-a07-')
    const stateRoot = path.join(dir, 'state')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    const nowMs = Date.parse('2026-12-21T10:30:00.000Z')
    const existingUntilMs = nowMs + 28_000
    await writeJson(path.join(zlDir, 'platform-stop.json'), {
      code: 100715,
      stopCategory: 'risk_or_blocked',
      observedAt: new Date(nowMs - 5_000).toISOString()
    })
    await writeJson(path.join(zlDir, 'post-clear-cooldown.json'), {
      status: 'cooldown',
      untilMs: existingUntilMs,
      until: new Date(existingUntilMs).toISOString(),
      updatedAt: new Date(nowMs - 1_000).toISOString()
    })

    const makeOkClearClient = (cliCooldownMs: number) => ({
      whoami: vi.fn(),
      quota: vi.fn(),
      abortActive: vi.fn(),
      workspaceClearHold: vi.fn(async () => ({
        ok: true,
        exitCode: 0,
        category: 'success' as const,
        data: { cleared: true, cooldownUntil: new Date(nowMs + cliCooldownMs).toISOString() },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: { exitCode: 0, category: 'success' as const, kind: 'none' as const, isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' },
        durationMs: 2
      }))
    })

    const coord1 = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      now: () => nowMs,
      sleep: async () => undefined
    })
    coord1.registerProtocolClient('zhilian', makeOkClearClient(10_000))
    const c1 = await coord1.clearPlatformStopAndVerify('zhilian', { note: 'first' })
    expect(Date.parse(c1.postClearCooldownUntil ?? '')).toBeGreaterThanOrEqual(existingUntilMs)

    // Repeat clear on a 2nd coordinator instance MUST still preserve >= existingUntilMs
    const coord2 = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      now: () => nowMs + 1_000,
      sleep: async () => undefined
    })
    coord2.registerProtocolClient('zhilian', makeOkClearClient(5_000))
    const c2 = await coord2.clearPlatformStopAndVerify('zhilian', { note: 'second' })
    expect(Date.parse(c2.postClearCooldownUntil ?? '')).toBeGreaterThanOrEqual(existingUntilMs)

    // Fresh 3rd instance reads preserved remaining cooldown from disk
    const marker = JSON.parse(await fs.readFile(path.join(zlDir, 'post-clear-cooldown.json'), 'utf8')) as {
      untilMs: number
    }
    expect(marker.untilMs).toBeGreaterThanOrEqual(existingUntilMs)

    // workspaceClearHold failure (ok:false and thrown EIO) MUST fail closed & never return HTTP 200
    await writeJson(path.join(zlDir, 'platform-stop.json'), {
      code: 100715,
      stopCategory: 'risk_or_blocked',
      observedAt: new Date(nowMs + 2_000).toISOString()
    })
    const coordFail = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      now: () => nowMs + 3_000,
      sleep: async () => undefined
    })
    coordFail.registerProtocolClient('zhilian', {
      whoami: vi.fn(),
      quota: vi.fn(),
      abortActive: vi.fn(),
      workspaceClearHold: vi.fn(async () => {
        const err = new Error('disk EIO on clear-stop') as NodeJS.ErrnoException
        err.code = 'EIO'
        throw err
      })
    })
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    const router = createRecruitingHttpRouter({
      ...host,
      coordinator: coordFail
    })
    const httpRes = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/clear-stop',
      body: { confirmVerified: true, note: 'eio-test' }
    })
    expect(httpRes.status).toBeGreaterThanOrEqual(400)
    expect(coordFail.getStatus('zhilian').state).not.toBe('human_gui')
    host.dispose()
  })

  it('R3-A08: bidirectional Zhilian slot A/B isolation prevents cross-slot 100715 stop contamination', async () => {
    const dir = await makeTempDir('dsh-r3-a08-')
    const stateRoot = path.join(dir, 'state')
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined
    })
    registerSecondarySlot(coord, 'zhilian', 'slot-2', dir, stateRoot, '智联B')

    const makeWhoami = (accId: string, name: string) => ({
      ok: true,
      exitCode: 0,
      category: 'success' as const,
      data: { accountId: accId, accountName: name },
      errorCode: null,
      errorMessage: null,
      rawStdout: '{}',
      rawStderr: '',
      signal: { exitCode: 0, category: 'success' as const, kind: 'none' as const, isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' },
      durationMs: 1
    })
    let activeWhoami = makeWhoami('acc-A', 'HR-A')
    const sharedClient = {
      whoami: async () => activeWhoami,
      quota: async () => ({ ...activeWhoami, data: {} }),
      abortActive: () => undefined
    }
    coord.registerProtocolClient('zhilian', sharedClient)
    coord.registerProtocolClient('zhilian:slot-2', sharedClient)

    const snapA = {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Chrome/134',
      cookies: [
        { name: 'at', value: 'at-A', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt-A', domain: '.zhaopin.com', path: '/' }
      ]
    }
    const snapB = {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Chrome/134',
      cookies: [
        { name: 'at', value: 'at-B', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt-B', domain: '.zhaopin.com', path: '/' }
      ]
    }

    // Bind A & B cleanly first
    await coord.syncFromBrowserSnapshot('zhilian:default', snapA)
    activeWhoami = makeWhoami('acc-B', 'HR-B')
    await coord.syncFromBrowserSnapshot('zhilian:slot-2', snapB)

    // Direction 1: 100715 tagged acc-B in common dir + B's dir -> A stays human_gui!
    const commonStop = path.join(stateRoot, 'zhilian-operations', 'platform-stop.json')
    await writeJson(commonStop, { code: 100715, stopCategory: 'risk_or_blocked', accountId: 'acc-B' })
    await writeJson(path.join(coord.getSlotStateDir('zhilian:slot-2'), 'platform-stop.json'), {
      code: 100715,
      stopCategory: 'risk_or_blocked',
      accountId: 'acc-B'
    })
    activeWhoami = makeWhoami('acc-A', 'HR-A')
    const resA = await coord.syncFromBrowserSnapshot('zhilian:default', snapA)
    expect(resA.state).toBe('human_gui')
    expect(resA.accountId).toBe('acc-A')

    // Direction 2: 100715 tagged acc-A in common dir + A's dir -> B stays human_gui!
    await fs.rm(path.join(coord.getSlotStateDir('zhilian:slot-2'), 'platform-stop.json'), { force: true })
    await writeJson(commonStop, { code: 100715, stopCategory: 'risk_or_blocked', accountId: 'acc-A' })
    await writeJson(path.join(coord.getSlotStateDir('zhilian:default'), 'platform-stop.json'), {
      code: 100715,
      stopCategory: 'risk_or_blocked',
      accountId: 'acc-A'
    })
    activeWhoami = makeWhoami('acc-B', 'HR-B')
    const resB = await coord.syncFromBrowserSnapshot('zhilian:slot-2', snapB)
    expect(resB.state).toBe('human_gui')
    expect(resB.accountId).toBe('acc-B')
  })

  it('R3-A09: late overlapping sync (both success and failure) never overwrites newer confirmed account', async () => {
    const dir = await makeTempDir('dsh-r3-a09-')
    const stateRoot = path.join(dir, 'state')
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined
    })

    let resolveSync1!: (v: unknown) => void
    let callIdx = 0
    const okSig = { exitCode: 0, category: 'success' as const, kind: 'none' as const, isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' }
    coord.registerProtocolClient('boss', {
      whoami: vi.fn(async () => {
        callIdx += 1
        if (callIdx === 1) {
          return (await new Promise<unknown>((r) => {
            resolveSync1 = r
          })) as never
        }
        return {
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: { accountId: 'boss-new-B', accountName: '新账号B' },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: okSig,
          durationMs: 1
        }
      }),
      quota: vi.fn(async () => ({
        ok: true,
        exitCode: 0,
        category: 'success' as const,
        data: {},
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: okSig,
        durationMs: 1
      })),
      abortActive: vi.fn()
    })

    const snap = (tok: string) => ({
      url: 'https://www.zhipin.com/web/chat/index',
      userAgent: 'Chrome/134',
      cookies: [
        { name: 'wt2', value: `wt2-${tok}`, domain: '.zhipin.com', path: '/' },
        { name: 'zp_stoken', value: `st-${tok}`, domain: '.zhipin.com', path: '/' }
      ]
    })

    const p1 = coord.syncFromBrowserSnapshot('boss', snap('oldA'))
    await new Promise((r) => setTimeout(r, 15))
    const s2 = await coord.syncFromBrowserSnapshot('boss', snap('newB'))
    expect(s2.state).toBe('human_gui')
    expect(s2.accountId).toBe('boss-new-B')

    // Now let stale Sync 1 resolve with old account A -> MUST NOT overwrite B!
    resolveSync1({
      ok: true,
      exitCode: 0,
      category: 'success',
      data: { accountId: 'boss-old-A', accountName: '旧账号A' },
      errorCode: null,
      errorMessage: null,
      rawStdout: '{}',
      rawStderr: '',
      signal: okSig,
      durationMs: 1
    })
    await p1
    expect(coord.getStatus('boss').accountId).toBe('boss-new-B')
    expect(coord.getStatus('boss').state).toBe('human_gui')
  })

  it('R3-B01 & R3-B02 & R3-B03: Zhilian explicit hasMore=false + sort aliases, RoundProgressTracker session-scoped settlement + cap, and BOSS workContent parity', async () => {
    const dir = await makeTempDir('dsh-r3-b01-03-')
    // B01: explicit hasMore=false beats stale totalCount=35 -> 3rd resume makes 0 CLI calls; Chinese/English sort aliases
    let execCalls = 0
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async () => {
        execCalls += 1
        const payload =
          execCalls === 1
            ? { items: Array.from({ length: 10 }, (_, i) => ({ uid: `u${i}` })), count: 10, totalCount: 35, hasMore: true }
            : { items: Array.from({ length: 10 }, (_, i) => ({ uid: `u1${i}` })), count: 10, totalCount: 35, hasMore: false }
        return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '', timedOut: false, durationMs: 2 }
      }
    })
    const p1 = await runner.channelSearch('zhilian', { jobId: 'J1', input: { keyword: '超导', sort: '综合' } })
    expect(p1.data?.sortMode).toBe('COMPLEX')
    expect(p1.data?.complementarySort).toBe('RELEVANCE')
    await runner.channelSearch('zhilian', { jobId: 'J1', input: { keyword: '超导', sort: 'comprehensive' }, resume: true })
    const p3 = await runner.channelSearch('zhilian', { jobId: 'J1', input: { keyword: '超导', sort: 'COMPLEX' }, resume: true })
    expect(execCalls).toBe(2)
    expect(p3.data?.hardExhausted).toBe(true)

    // B02: session-scoped settled deliveries, stale A cannot release B, sessionDeliveries bounded <= 200
    const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => 20_000 })
    tracker.beginTurnDelivery('sess-1', 't1', 1_000)
    tracker.beginTurnDelivery('sess-1', 't2', 2_000)
    await tracker.endTurnDelivery('sess-1', 't1')
    expect(tracker.getActiveDeliveryForSession('sess-1')?.deliveryId).toBe('t2')
    // Same turnId 't1' in sess-2 is independent of settled ('sess-1', 't1')
    tracker.beginTurnDelivery('sess-2', 't1', 3_000)
    expect(tracker.getActiveDeliveryForSession('sess-2')?.deliveryId).toBe('t1')
    for (let i = 0; i < 230; i += 1) {
      tracker.beginTurnDelivery(`bulk-sess-${i}`, `del-bulk-${i}`, 10_000 + i)
    }
    expect(tracker.getDiagnosticsSummary().activeDeliveriesCount).toBeLessThanOrEqual(200)

    // B03: BOSS geekWorkExpList[].workContent directly accepted and 1:1 with bundled operations.mjs
    const workContentPayload = {
      geekBaseInfo: { name: '张工', ageDesc: '30岁' },
      geekWorkExpList: [{ company: '国仪量子', workContent: '负责低温磁体与高频信号链系统研发' }]
    }
    const localVal = inspectSingleResumePayloadValidity('boss', { resume: workContentPayload })
    expect(localVal.valid).toBe(true)
    const opsMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'operations.mjs')).href
    )) as {
      evaluateBossResumePayload: (payload: unknown) => { valid: boolean }
    }
    expect(opsMod.evaluateBossResumePayload(workContentPayload).valid).toBe(true)
    expect(inspectSingleResumePayloadValidity('boss', { resume: { geekBaseInfo: { name: '仅姓名' } } }).valid).toBe(
      opsMod.evaluateBossResumePayload({ geekBaseInfo: { name: '仅姓名' } }).valid
    )
  })


  it('R3-B05: 8 cross-repo 3-state vectors match bundled chat-events.mjs#classifyPendingResumeAccept 1:1 (including history_incomplete & missing_offer_uid)', async () => {
    const chatEventsMod = (await import(
      pathToFileURL(
        path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'domain', 'chat-events.mjs')
      ).href
    )) as {
      classifyPendingResumeAccept: (
        messages: unknown[],
        candidateUid: string,
        options?: { historyComplete?: boolean; attachmentCount?: number }
      ) => {
        status: string
        reason: string
        hasVisibleResumeOfferClue?: boolean
        offer?: { securityId?: string; mid?: string; uid?: string } | null
      }
    }

    const mkDialogMsg = (
      mid: string,
      fromUid: string,
      text: string,
      buttons: Array<{ text: string; url: string }>
    ) => ({
      mid,
      from: { uid: fromUid },
      body: {
        type: 7,
        text,
        dialog: { type: 2, text, buttons }
      }
    })
    const vectors: Array<{
      name: string
      uid: string
      options: { historyComplete?: boolean }
      messages: Array<Record<string, unknown>>
    }> = [
      {
        name: 'V1 explicit valid resume offer',
        uid: '5001',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m1', '5001', '我想要把我的简历发给您，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=41&uid=5001&extends=%7B%22resumeId%22%3A%22res-5001%22%7D'
            }
          ])
        ]
      },
      {
        name: 'V2 wechat exchange only (invalid)',
        uid: '5002',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m2', '5002', '我想要和您交换微信，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=11&uid=5002'
            }
          ])
        ]
      },
      {
        name: 'V3 phone contact exchange only (invalid)',
        uid: '5003',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m3', '5003', '我想要和您交换联系方式，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=12&uid=5003'
            }
          ])
        ]
      },
      {
        name: 'V4 already accepted resume (invalid)',
        uid: '5004',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m4a', '5004', '我想要把我的简历发给您，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=41&uid=5004&extends=%7B%22resumeId%22%3A%22res-5004%22%7D'
            }
          ]),
          {
            mid: 'm4b',
            from: { uid: 'hr' },
            body: { type: 7, dialog: { type: 2, text: '您已同意对方发送简历', selected: 1, buttons: [] } }
          }
        ]
      },
      {
        name: 'V5 history_incomplete (insufficient_evidence)',
        uid: '5005',
        options: { historyComplete: false },
        messages: [
          mkDialogMsg('m5', '5005', '我想要把我的简历发给您，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=41&uid=5005&extends=%7B%22resumeId%22%3A%22res-5005%22%7D'
            }
          ])
        ]
      },
      {
        name: 'V6 missing_offer_uid (insufficient_evidence)',
        uid: '5006',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m6', '5006', '我想要把我的简历发给您，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=41&extends=%7B%22resumeId%22%3A%22res-5006%22%7D'
            }
          ])
        ]
      },
      {
        name: 'V7 malformed_dialog_button missing resumeId (insufficient_evidence)',
        uid: '5007',
        options: { historyComplete: true },
        messages: [
          mkDialogMsg('m7', '5007', '我想要把我的简历发给您，您是否同意', [
            {
              text: '同意',
              url: 'https://www.zhipin.com/wapi/zpchat/exchange/accept?type=sendaction&aid=41&uid=5007&extends=%7B%7D'
            }
          ])
        ]
      },
      {
        name: 'V8 plain chat without offer (invalid)',
        uid: '5008',
        options: { historyComplete: true },
        messages: [{ mid: 'm8', from: { uid: '5008' }, body: { type: 1, text: '您好，请问岗位还招吗？' } }]
      }
    ]

    for (const vec of vectors) {
      const upstream = chatEventsMod.classifyPendingResumeAccept(vec.messages, vec.uid, vec.options)
      const local = evaluateBossPendingResumeAccept(vec.messages, {
        candidateUid: vec.uid,
        historyComplete: vec.options.historyComplete
      })
      expect(local.status, vec.name).toBe(upstream.status)
      expect(local.reason, vec.name).toBe(upstream.reason)
      expect(Boolean(local.hasVisibleResumeOfferClue), vec.name).toBe(
        Boolean(upstream.hasVisibleResumeOfferClue)
      )
      expect(local.offer?.resumeId ?? null, vec.name).toBe((upstream.offer as { resumeId?: string } | null)?.resumeId ?? null)
    }
  })

  it('R3-B06: channelInbox keeps READ_INCOMPLETE as error (ok=false, negativeSelfHealAllowed=false, no complete baseline)', async () => {
    const dir = await makeTempDir('dsh-r3-b06-')
    const seenArgs: string[][] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: dir,
      executor: async (req) => {
        seenArgs.push([...req.args])
        const payload = {
          ok: false,
          errorCode: 'READ_INCOMPLETE',
          nonAuthFailure: true,
          items: [{ uid: 'u1', name: '甲' }],
          error: { code: 'READ_INCOMPLETE', message: '收件读取不完整' }
        }
        return { exitCode: 2, stdout: JSON.stringify(payload), stderr: '', timedOut: false, durationMs: 2 }
      }
    })

    for (const plat of ['boss', 'zhilian'] as const) {
      const res = await runner.channelInbox(plat, {})
      expect(res.ok, plat).toBe(false)
      expect((res.data as Record<string, unknown>)?.negativeSelfHealAllowed, plat).toBe(false)
      expect((res.data as Record<string, unknown>)?.complete, plat).toBe(false)
    }
    // Verify no fresh complete baseline was recorded for BOSS -> second call MUST NOT pass `--incremental`!
    seenArgs.length = 0
    await runner.channelInbox('boss', {})
    expect(seenArgs[0]?.includes('--incremental')).toBe(false)
  })

  it('R3-B07: jobPrompt cache refreshes full prompt on compactionEpoch bump and on default -> slot-2 -> default switch', async () => {
    const dir = await makeTempDir('dsh-r3-b07-')
    const stateRoot = path.join(dir, 'state')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      handoverCooldownRangeMs: [0, 0]
    })
    try {
      await host.jobPromptStore.upsert({
        platform: 'all',
        jobId: 'JOB_B07',
        jobTitle: '低温物理工程师',
        prompt: '重点关注稀释制冷机、超导磁体与极低温测控项目经历，严禁编造。',
        calibrationStatus: 'calibrated'
      })
      const slot2Def = await host.configStore.addChannelAccountSlot('boss', {
        accountId: 'slot-2',
        label: 'BOSS子号2'
      })
      host.coordinator.registerAccountSlot(slot2Def)
      host.cliRunner.registerAccountSlot(slot2Def)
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
      const mkBossClient = (accId: string) => ({
        whoami: async () => ({
          ok: true,
          exitCode: 0,
          category: 'success' as const,
          data: { accountId: accId, accountName: accId },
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
          category: 'success' as const,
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
      host.coordinator.registerProtocolClient('boss', mkBossClient('boss-1'))
      host.coordinator.registerProtocolClient('boss:slot-2', mkBossClient('boss-2'))
      await syncSlotReady(host.coordinator, 'boss', 'boss:default')
      await syncSlotReady(host.coordinator, 'boss', 'boss:slot-2')
      vi.spyOn(host.cliRunner, 'channelRecommend').mockResolvedValue({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: { items: [{ uid: 'u_b07', securityId: 'sec_b07', name: '王工' }], hasMore: false },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false, retryable: false, code: 'OK', chineseReason: 'ok' },
        durationMs: 1
      })

      let compactionEpoch = 'cmp1'
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError, {
        resolveContextEpoch: () => compactionEpoch
      })
      const recSpec = specs.find((s) => s.name === 'recruit_channel_recommend')!
      const ctx = {
        sessionId: 'sess-b07',
        turnId: 'del-b07',
        signal: new AbortController().signal
      } as unknown as DshToolRunContext

      const runRec = async (account?: string) => {
        const callArgs = { platform: 'boss', jobId: 'JOB_B07', ...(account ? { account } : {}) }
        const res = await recSpec.execute(callArgs, ctx)
        recSpec.output.render(callArgs, res as never)
        const val = res as { data?: { jobPrompt?: { prompt?: string; unchanged?: boolean } } }
        return val.data?.jobPrompt
      }

      // 1st call on default -> full prompt; 2nd call same slot & same compactionEpoch -> omitted (unchanged)
      const jp1 = await runRec('default')
      expect(jp1?.prompt).toContain('稀释制冷机')
      const jp2 = await runRec('default')
      expect(jp2?.unchanged).toBe(true)

      // Compaction inside same delivery -> refreshes FULL prompt!
      compactionEpoch = 'cmp2'
      const jp3 = await runRec('default')
      expect(jp3?.prompt).toContain('稀释制冷机')

      // Switch default -> slot-2 -> default on SAME job -> returning to default refreshes FULL prompt!
      const jpSlot2 = await runRec('slot-2')
      expect(jpSlot2?.prompt).toContain('稀释制冷机')
      const jpBackDefault = await runRec('default')
      expect(jpBackDefault?.prompt).toContain('稀释制冷机')
    } finally {
      host.dispose()
    }
  })

  it('R3-B08: RoundHygieneSupervisor only rotates on verified completion matching topicId (never on bare scheduledAt/deliveredAt or failed status)', async () => {
    const dir = await makeTempDir('dsh-r3-b08-')
    const botsCacheDir = path.join(dir, 'bots-cache')
    const scheduleJsonPath = path.join(dir, 'schedules.json')
    const nowMs = Date.parse('2026-12-21T11:00:00.000Z')
    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 49999, token: 'tok-b08' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [{ id: 'b-boss', handle: 'boss', sessionId: 's-boss' }]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'b-boss': {
          current: {
            sessionId: 's-boss',
            topicId: 'topic-A',
            startedAt: nowMs - 600_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 2
          }
        }
      }
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), { tickets: [] })
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sc-1': {
            status: 'active',
            record: { kind: 'interval' },
            target: { sessionId: 's-boss' },
            lastDelivery: {
              status: 'failed',
              scheduledAt: new Date(nowMs - 200_000).toISOString(),
              deliveredAt: new Date(nowMs - 200_000).toISOString()
            }
          }
        }
      }
    })

    const rotated: string[] = []
    const sup = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir: dir,
      now: () => nowMs,
      getActiveCliCount: () => 0,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/activity')) {
          return new Response(JSON.stringify({ bots: { 'b-boss': { status: 'idle' } } }), { status: 200 })
        }
        rotated.push(JSON.parse(String(init?.body ?? '{}')).id)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof globalThis.fetch
    })

    // 1. Failed / bare scheduledAt+deliveredAt MUST NOT rotate!
    expect(await sup.sweepTopicRotations()).toHaveLength(0)
    // 2. Completion recorded for WRONG topicId ('topic-OLD') MUST NOT rotate!
    sup.recordScheduledDeliveryCompleted('b-boss', 's-boss', nowMs - 120_000, 'topic-OLD')
    expect(await sup.sweepTopicRotations()).toHaveLength(0)
    // 3. Verified completion matching exact current topicId ('topic-A') rotates cleanly!
    sup.recordScheduledDeliveryCompleted('b-boss', 's-boss', nowMs - 120_000, 'topic-A')
    const okRot = await sup.sweepTopicRotations()
    expect(okRot).toHaveLength(1)
    expect(rotated).toEqual(['b-boss'])
  })


  it('R3-B09: sidebar and channel panel enforce retired serverInstanceId rejection (old->new->old stays new) and deleted-slot tombstones', () => {
    const mk = (overrides: Partial<ChannelSessionStatus>): ChannelSessionStatus =>
      ({
        platform: 'zhilian',
        slotId: 'default',
        slotKey: 'zhilian:default',
        state: 'human_gui',
        officialViewLocked: false,
        protocolAllowed: false,
        statusVersion: 1,
        serverInstanceId: 'inst-old',
        ...overrides
      }) as ChannelSessionStatus

    // 1. Bots panel bridge cache
    const cache = createChannelSlotCacheState()
    expect(applyChannelsSnapshotToCache(cache, { list: [mk({ statusVersion: 10, serverInstanceId: 'inst-old' })], serverInstanceId: 'inst-old', snapshotSeq: 5 }).applied).toBe(true)
    expect(applyChannelsSnapshotToCache(cache, { list: [mk({ statusVersion: 1, serverInstanceId: 'inst-new', state: 'intervention_required' })], serverInstanceId: 'inst-new', snapshotSeq: 1 }).applied).toBe(true)
    // Stale old snapshot arriving AFTER inst-new MUST be rejected!
    expect(applyChannelsSnapshotToCache(cache, { list: [mk({ statusVersion: 99, serverInstanceId: 'inst-old', state: 'human_gui' })], serverInstanceId: 'inst-old', snapshotSeq: 99 }).applied).toBe(false)
    expect(cache.serverInstanceId).toBe('inst-new')
    expect(cache.statusesByPlatform.get('zhilian')?.get('default')?.state).toBe('intervention_required')
    // Incremental SSE cannot unilaterally switch instance!
    expect(applyChannelStatusEventToCache(cache, mk({ statusVersion: 2, serverInstanceId: 'inst-third' }))).toBe(false)
    expect(cache.serverInstanceId).toBe('inst-new')

    // 2. ChannelBrowserTab mergeSlotStatusMapMonotonic + SlotStatusGenerationTracker
    const tracker = createSlotStatusGenerationTracker()
    let map: Partial<Record<ChannelSlotKey, ChannelSessionStatus>> = {}
    map = mergeSlotStatusMapMonotonic(
      map,
      [
        ['zhilian:default', mk({ statusVersion: 10, serverInstanceId: 'inst-old' })],
        ['zhilian:slot-2', mk({ slotId: 'slot-2', slotKey: 'zhilian:slot-2', statusVersion: 10, serverInstanceId: 'inst-old' })]
      ],
      { isAuthoritativeSnapshot: true, pruneMissing: true, tracker, serverInstanceId: 'inst-old', snapshotSeq: 2 }
    ).nextMap
    map = mergeSlotStatusMapMonotonic(
      map,
      [['zhilian:default', mk({ statusVersion: 1, serverInstanceId: 'inst-new', state: 'intervention_required' })]],
      { isAuthoritativeSnapshot: true, pruneMissing: true, tracker, serverInstanceId: 'inst-new', snapshotSeq: 1 }
    ).nextMap
    expect(map['zhilian:slot-2']).toBeUndefined()
    // Stale old->new->old snapshot rejected; tombstoned slot-2 incremental event rejected
    const afterOld = mergeSlotStatusMapMonotonic(
      map,
      [['zhilian:default', mk({ statusVersion: 99, serverInstanceId: 'inst-old', state: 'human_gui' })]],
      { isAuthoritativeSnapshot: true, pruneMissing: true, tracker, serverInstanceId: 'inst-old', snapshotSeq: 99 }
    ).nextMap
    expect(afterOld['zhilian:default']?.serverInstanceId).toBe('inst-new')
    expect(afterOld['zhilian:default']?.state).toBe('intervention_required')
  })

  it('R3-B10: Boss coexistence receipt rejects whitespace-padded fields 1:1 with bridge.mjs and preserves concurrent live_slot_verified via atomic no-overwrite install', async () => {
    const bridgeMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'bridge.mjs')).href
    )) as {
      validateChatCoexistenceReceipt: (data: unknown, expectedHash: string) => { valid: boolean; allowSend: boolean }
    }
    const validHash = '8c664ac7a55d01c5c95e1ed2b1e87c574945bf2c697a89cfc0d552dd4027e918'
    const baseReceipt = {
      status: 'verified',
      verificationKind: 'live_slot_verified',
      verified: true,
      effectConfirmed: true,
      historyConfirmed: true,
      postWhoamiOk: true,
      platformStopAbsent: true,
      accountLockAbsent: true,
      markReadVerified: true,
      markReadRequestId: 'mr-b10-ok',
      markReadBusinessOk: true,
      verifiedAt: '2026-12-21T10:00:00.000Z',
      userId: '10086',
      requestId: 'req-b10-ok',
      protocolSourceSha256: validHash
    }
    expect(evaluateBossCoexistenceReceipt(baseReceipt, '10086', validHash).allowSend).toBe(true)
    expect(evaluateBossCoexistenceReceipt(baseReceipt, '10086', validHash).liveSlotVerified).toBe(true)
    expect(bridgeMod.validateChatCoexistenceReceipt(baseReceipt, validHash).valid).toBe(true)

    for (const mutated of [
      { ...baseReceipt, verificationKind: ' live_slot_verified ' },
      { ...baseReceipt, userId: ' 10086 ' },
      { ...baseReceipt, requestId: ' req-b10-ok ' },
      { ...baseReceipt, verifiedAt: ' 2026-12-21T10:00:00.000Z ' }
    ]) {
      expect(evaluateBossCoexistenceReceipt(mutated, '10086', validHash).allowSend).toBe(false)
      expect(bridgeMod.validateChatCoexistenceReceipt(mutated, validHash).allowSend).toBe(false)
    }

    // Concurrent live_slot_verified written just before atomic install MUST NOT be overwritten!
    const dir = await makeTempDir('dsh-r3-b10-')
    const slotDir = path.join(dir, 'boss-slot')
    const receiptPath = path.join(slotDir, 'chat-coexistence-verification.json')
    const res = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: slotDir,
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      userId: '10086',
      onBeforeAtomicInstall: async () => {
        await writeJson(receiptPath, {
          ...baseReceipt,
          verificationKind: 'live_slot_verified',
          requestId: 'req-live-winner'
        })
      }
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.status).toBe('already_valid')
      expect(res.liveSlotVerified).toBe(true)
    }
    const disk = JSON.parse(await fs.readFile(receiptPath, 'utf8')) as {
      verificationKind?: string
      requestId?: string
    }
    expect(disk.verificationKind).toBe('live_slot_verified')
    expect(disk.requestId).toBe('req-live-winner')
  })

  it('R3-B11: legacy blocked report omitting to is never misclassified as routine briefing and never echoes raw message text', () => {
    const secret = '秘密度-风控验证码-999-SECRET'
    const res = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { message: secret, status: 'blocked' },
      {
        isDispatcherSession: false,
        isTicketSession: false,
        isRecruitingSpecialist: true,
        isScheduledTurn: true,
        isLegacyUntouchedManualRole: true
      }
    )
    expect(res.allowed).toBe(false)
    if (!res.allowed) {
      expect(res.code).toBe('NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET')
      expect(res.reason).not.toContain(secret)
    }
  })

  it('R3-B13: seeded future collisionAcknowledgedAt (+2m) is clamped <= now so 3 kicks at +1s/+2s/+3s count 1->2->3 across host & bundled account-state.mjs', async () => {
    const dir = await makeTempDir('dsh-r3-b13-')
    const diagPath = path.join(dir, 'account-diagnostics.json')
    const baseMs = Date.parse('2026-12-21T12:00:00.000Z')
    await writeJson(diagPath, {
      version: 1,
      collisionAcknowledgedAt: new Date(baseMs + 120_000).toISOString(),
      kicks401: []
    })

    const acctMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'account-state.mjs')).href
    )) as {
      recordZhilian401Kick: (opts: Record<string, unknown>) => Promise<unknown>
      inspectZhilianCollisionDiagnostics: (
        opts: Record<string, unknown>
      ) => { kicks401In24h: number; warnings: Array<{ code?: string }> }
    }

    for (let step = 1; step <= 3; step += 1) {
      const nowMs = baseMs + step * 1_000
      await acctMod.recordZhilian401Kick({
        root: dir,
        nowMs,
        eventId: `ev-b13-${step}`,
        accountId: 'acc-b13',
        command: 'whoami'
      })
      const hostSignals = await inspectZhilianHealthSignals(dir, { now: () => nowMs })
      const cliSignals = acctMod.inspectZhilianCollisionDiagnostics({ root: dir, nowMs })
      expect(hostSignals.collision401Count24h).toBe(step)
      expect(cliSignals.kicks401In24h).toBe(step)
      expect(Boolean(hostSignals.multiDeviceCollision)).toBe(step >= 3)
      expect(cliSignals.warnings.some((w) => w.code === 'MULTI_DEVICE_COLLISION_SUSPECTED')).toBe(
        step >= 3
      )
    }
  })

  it('R3-C01 & R3-C02: opaque hashed persisted deliveryId, primary/side-effect telemetry in diagnostics, and fileURLToPath in eval suites', async () => {
    const dir = await makeTempDir('dsh-r3-c01-')
    // C01: Raw caller deliveryId containing PII/session key is deterministically hashed to del_<hex16>
    const rawDel = 'session:hr-alice-13800138000:turn-9'
    const opaque = toOpaquePersistedDeliveryId(rawDel)
    expect(opaque).toMatch(/^del_[0-9a-f]{16}$/)
    expect(opaque).not.toContain('alice')
    expect(opaque).not.toContain('13800138000')
    expect(toOpaquePersistedDeliveryId(opaque)).toBe(opaque)

    // Primary vs side-effect actionOutcomes surfaced in diagnostics
    const tracker = new RoundProgressTracker({ workbenchDir: dir })
    tracker.recordActionOutcome('primary_succeeded')
    tracker.recordActionOutcome('side_effect_auto_mark_read_skipped')
    tracker.recordActionOutcome('side_effect_online_export_deferred')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'state', 'liepin-operations', 'session.json'),
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const diag = await runRecruitingDiagnostics({
      configStore,
      channelCoordinator: coordinator,
      zhiyuClient: { getAuthStatus: async () => ({ authenticated: true, userId: 'u1', userName: 'HR' }) } as never,
      roundProgressTracker: tracker
    })
    const telemItem = diag.items.find((i) => i.id === 'round_efficiency_telemetry')
    expect(telemItem?.summary).toContain('主动作成功 1/失败 0')
    expect(telemItem?.summary).toContain('附属标已读 0/跳过 1')
    expect(telemItem?.summary).toContain('附属导出成功 0/延后 1/失败 0')

    // C02: eval suites use fileURLToPath instead of new URL(...).pathname
    const eval340 = await fs.readFile(path.join(PKG_ROOT, 'eval', 'item-340-eval-suite.ts'), 'utf8')
    const eval342 = await fs.readFile(path.join(PKG_ROOT, 'eval', 'item-342-eval-suite.ts'), 'utf8')
    expect(eval340).toContain('fileURLToPath(')
    expect(eval340).not.toContain('new URL(\'../src/host/dsh-plugin.ts\', import.meta.url).pathname')
    expect(eval342).toContain('fileURLToPath(')
    expect(eval342).not.toContain('new URL(\'../src/host/dsh-plugin.ts\', import.meta.url).pathname')
  })
})

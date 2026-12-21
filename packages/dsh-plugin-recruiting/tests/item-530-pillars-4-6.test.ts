import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { shouldAcceptSlotStatus } from '../src/client/lib/bots-panel-bridge.js'
import {
  buildRecruitingDshToolSpecs,
  evaluateScheduledBriefingMessageGuard,
  JOB_PROMPT_GET_OUTPUT_SCHEMA
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { AccountBotService } from '../src/host/services/account-bot-service.js'
import {
  ensureBossChatCoexistenceReceiptForSlot
} from '../src/host/services/boss-coexistence-receipt.js'
import {
  ChannelSessionCoordinator,
  inspectPlatformStopFile,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyPlatformSignal,
  NodeCliRunner,
  normalizeZhilianChannelInput
} from '../src/host/services/node-cli-runner.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BrowserSessionSnapshot, ChannelSessionStatus } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const BUNDLED_SKILLS_ROOT = path.join(PLUGIN_ROOT, 'vendor', 'recruiting-skills')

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

class TestToolArgsError extends Error {
  readonly violations: readonly string[]
  constructor(violations: readonly string[]) {
    super(violations.join('; '))
    this.violations = violations
  }
}

function makeZhilianSnapshot(): BrowserSessionSnapshot {
  return {
    userAgent: 'Mozilla/5.0 Test',
    url: 'https://rd6.zhaopin.com/app/index',
    cookies: [
      { name: 'rt', value: 'fresh-rt', domain: '.zhaopin.com', path: '/' },
      { name: 'at', value: 'fresh-at', domain: '.zhaopin.com', path: '/' }
    ]
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #530 Pillars 4–6 Regression Suite (T-530-14 .. T-530-24)', () => {
  // =========================================================================
  // Pillar 4: Zhilian 401 atomic recovery, single fingerprint, monotonic epoch, UI version guard
  // =========================================================================

  it('T-530-14: atomic sync-verify-archive keeps platform-stop on failed probe, suppresses internal probes, and yields 0 ghost alerts at +3s after recovery', async () => {
    vi.useFakeTimers()
    const root = await makeTempDir('dsh-530-t14-')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const sessionDir = path.join(root, 'sessions')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', sessionId: 'sess-zp-home' }]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
    await writeJson(zlPaths.stopFile, {
      observedAt: '2026-12-20T09:10:00.000Z',
      source: 'api',
      endpoint: 'session',
      httpStatus: 200,
      code: 401,
      stopCategory: 'session_expired'
    })

    const delivered: Array<{ source: string; fingerprint: string; errorCode: string | null }> = []
    const configStore = new ConfigStore({ hrWorkspace: root, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      graceWindowMs: 3_000,
      cooldownMs: 300_000,
      deliverToDispatcher: async (input) => {
        delivered.push({
          source: input.alert.source,
          fingerprint: input.alert.fingerprint,
          errorCode: input.alert.errorCode ?? null
        })
        return true
      }
    })
    await watcher.initializeBaseline()

    // Simulate 401 stop transition + tool blocker arriving together (before HR relogin)
    await fs.unlink(zlPaths.stopFile)
    await watcher.scanPlatformFilesOnce()
    await writeJson(zlPaths.stopFile, {
      observedAt: '2026-12-20T14:21:20.000Z',
      source: 'api',
      endpoint: 'session',
      httpStatus: 200,
      code: 401
    })
    await watcher.scanPlatformFilesOnce()
    watcher.observeToolOrCliBlocker({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_PLATFORM_PAUSED',
      errorMessage: '检测到平台急停记录'
    })
    expect(watcher.getDiagnosticsSummary().pendingGraceTimersCount).toBe(2)

    // Case A: probe still returns 401 -> platform-stop.json MUST remain intact on disk!
    let probeShouldSucceed = false
    const observedProbeFlags: Array<{ op: string; internal?: boolean; probeStop?: boolean }> = []
    const client: ChannelProtocolClient = {
      doctor: async (_ws, opts) => {
        observedProbeFlags.push({ op: 'doctor', internal: opts?.internalRecoveryProbe })
        return {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: { configured: true, issues: [] } as never,
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
          durationMs: 1
        }
      },
      whoami: async (opts) => {
        observedProbeFlags.push({
          op: 'whoami',
          internal: opts?.internalRecoveryProbe,
          probeStop: opts?.probeSessionStop
        })
        if (!probeShouldSucceed) {
          return {
            ok: false,
            exitCode: 2,
            category: 'auth_required',
            data: null,
            errorCode: 'ZHILIAN_SESSION_EXPIRED',
            errorMessage: '登录已失效',
            rawStdout: '{}',
            rawStderr: '',
            signal: classifyPlatformSignal('zhilian', 'ZHILIAN_SESSION_EXPIRED', 2, { ok: false }),
            durationMs: 1
          }
        }
        // Verify platform-stop.json is STILL on disk while probe runs!
        const liveStop = await inspectPlatformStopFile('zhilian', stateRoot)
        expect(liveStop).not.toBeNull()
        return {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            accountName: '张*',
            accountId: '10086',
            companyName: '国仪量子',
            ...(opts?.probeSessionStop && liveStop
              ? {
                  probedSessionStop: true,
                  platformStopPreserved: true,
                  stopCategory: 'session_expired',
                  observedStopHash: liveStop.rawSha256,
                  stopFileFingerprint: `sha256:${liveStop.rawSha256}`
                }
              : {})
          },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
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
        signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
        durationMs: 1
      }),
      abortActive: () => undefined
    }

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(sessionDir, 'lp.json'),
      platformSessionPaths: { zhilian: path.join(sessionDir, 'zl.json') },
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: { zhilian: client },
      onPlatformRecovered: ({ platform, accountId, scope }) => {
        watcher.markPlatformRecovered(platform, accountId, { scope })
      }
    })

    const failedSync = await coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot())
    expect(failedSync.state).toBe('intervention_required')
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).not.toBeNull()

    // Case B: HR finishes QR login -> probe succeeds -> archives stop -> cancels BOTH grace:stop and grace:tool!
    probeShouldSucceed = true
    const okSync = await coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot())
    expect(okSync.state).toBe('human_gui')
    expect(okSync.statusVersion).toBeGreaterThan(failedSync.statusVersion ?? 0)
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).toBeNull()
    expect(observedProbeFlags.every((f) => f.internal === true)).toBe(true)
    expect(observedProbeFlags.some((f) => f.op === 'whoami' && f.probeStop === true)).toBe(true)

    // Advance past 3s grace window -> ZERO ghost alerts!
    await vi.advanceTimersByTimeAsync(5_000)
    expect(delivered).toHaveLength(0)
    expect(watcher.getDiagnosticsSummary().suppressedStaleGraceCount).toBeGreaterThanOrEqual(2)
    watcher.dispose()
  })

  it('T-530-15: converges numeric 401 stop and ZHILIAN_SESSION_EXPIRED tool error to a single unified auth incident fingerprint', async () => {
    vi.useFakeTimers()
    const root = await makeTempDir('dsh-530-t15-')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', sessionId: 'sess-zp-home' }]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const delivered: Array<{ fingerprint: string; title: string }> = []
    const configStore = new ConfigStore({ hrWorkspace: root, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      graceWindowMs: 3_000,
      cooldownMs: 300_000,
      deliverToDispatcher: async (input) => {
        delivered.push({ fingerprint: input.alert.fingerprint, title: input.alert.title })
        return true
      }
    })
    await watcher.initializeBaseline()

    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
    await writeJson(zlPaths.stopFile, { endpoint: 'session', code: 401, httpStatus: 200 })
    await watcher.scanPlatformFilesOnce()
    watcher.observeToolOrCliBlocker({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_SESSION_EXPIRED',
      errorMessage: '智联登录态 401 失效'
    })

    await vi.advanceTimersByTimeAsync(3_500)
    // Shared fingerprint platform:zhilian:default:incident:auth -> deduplicated by cooldown to AT MOST 1 delivery!
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.fingerprint).toBe('platform:zhilian:default:incident:auth')
    expect(delivered[0]!.title).toContain('登录')
    watcher.dispose()
  })

  it('T-530-16: session_stop recovery NEVER clears unrelated concurrent write_lock or post-recovery higher-epoch risk alerts', async () => {
    vi.useFakeTimers()
    const root = await makeTempDir('dsh-530-t16-')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [{ id: 'b-zp', handle: 'zp', sessionId: 'sess-zp-home' }]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const delivered: Array<{ fingerprint: string; errorCode: string | null }> = []
    const configStore = new ConfigStore({ hrWorkspace: root, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      graceWindowMs: 3_000,
      cooldownMs: 300_000,
      isPidAlive: () => false,
      deliverToDispatcher: async (input) => {
        delivered.push({ fingerprint: input.alert.fingerprint, errorCode: input.alert.errorCode ?? null })
        return true
      }
    })
    await watcher.initializeBaseline()

    // Trigger stale session error AND concurrent real write lock
    watcher.observeToolOrCliBlocker({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_SESSION_EXPIRED',
      errorMessage: '401 session expired'
    })
    watcher.observeToolOrCliBlocker({
      platform: 'zhilian',
      errorCode: 'WRITE_LOCK_PRESENT',
      errorMessage: 'dead pid account.lock present'
    })

    // Session recovers -> cancels auth timer, keeps lock timer!
    watcher.markPlatformRecovered('zhilian', 'default', { scope: 'session_stop' })

    // A brand-new real risk block happens AFTER recovery (new higher epoch) -> MUST still fire!
    watcher.observeToolOrCliBlocker({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_RISK_BLOCKED',
      errorMessage: '403 captcha verification required'
    })

    await vi.advanceTimersByTimeAsync(3_500)
    expect(delivered.map((d) => d.fingerprint).sort()).toEqual([
      'platform:zhilian:default:incident:lock',
      'platform:zhilian:default:incident:risk'
    ])
    watcher.dispose()
  })

  it('T-530-17: bots-panel-bridge shouldAcceptSlotStatus rejects stale lower statusVersion poll so green light never reverts to red', () => {
    const newerGreen: ChannelSessionStatus = {
      platform: 'zhilian',
      slotId: 'default',
      slotKey: 'zhilian:default',
      state: 'human_gui',
      accountName: '张*',
      accountId: '10086',
      companyName: '国仪量子',
      quotaSummary: null,
      lastSyncedAt: '2026-12-20T14:21:25.000Z',
      aiStartedAt: null,
      interventionKind: null,
      interventionReason: null,
      interventionCode: null,
      workspaceWarning: null,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false,
      statusVersion: 12,
      updatedAt: '2026-12-20T14:21:25.000Z'
    }
    const staleRed: ChannelSessionStatus = {
      ...newerGreen,
      state: 'intervention_required',
      interventionKind: 'risk_or_auth',
      interventionCode: 'ZHILIAN_SESSION_EXPIRED',
      statusVersion: 11,
      updatedAt: '2026-12-20T14:21:20.000Z'
    }
    const nextGreen: ChannelSessionStatus = {
      ...newerGreen,
      statusVersion: 13,
      updatedAt: '2026-12-20T14:21:30.000Z'
    }

    expect(shouldAcceptSlotStatus(undefined, staleRed)).toBe(true)
    expect(shouldAcceptSlotStatus(staleRed, newerGreen)).toBe(true)
    expect(shouldAcceptSlotStatus(newerGreen, staleRed)).toBe(false)
    expect(shouldAcceptSlotStatus(newerGreen, nextGreen)).toBe(true)
  })

  // =========================================================================
  // Pillar 5: Token slimming, single-job prompt, calibration dedup, role pruning, hygiene
  // =========================================================================

  it('T-530-18: eliminates double jobPrompt output and sends full prompt once per session, compacting repeat pages until version changes', async () => {
    const dir = await makeTempDir('dsh-530-t18-')
    const longPrompt = '【精密仪器算法工程师核心画像】熟悉低温超导/磁共振/信号处理。'.repeat(120)
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills'),
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami') || args.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { userId: 'boss_acc_18', accountName: '测试账号' } }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ uid: '701', securityId: `sec_s701_${'a'.repeat(87)}`, name: '林*' }],
              hasMore: true
            }
          }),
          stderr: ''
        }
      }
    })
    try {
      await host.coordinator.syncFromBrowserSnapshot(
        'boss',
        {
          cookies: [{ name: 'wt2', value: 'tok-boss', domain: '.zhipin.com', path: '/' }],
          userAgent: 'Mozilla/5.0 Synthetic',
          url: 'https://www.zhipin.com/web/chat/index'
        },
        'default'
      )
      await host.jobPromptStore.upsert({
        platform: 'boss',
        jobId: 'job-opt-1',
        jobTitle: '算法工程师',
        prompt: longPrompt
      })
      const cache = new Map<string, string>()
      const specs = buildRecruitingDshToolSpecs(host, TestToolArgsError, {
        sessionJobPromptDigestCache: cache
      })
      const recSpec = specs.find((s) => s.name === 'recruit_channel_recommend')!
      const signal = new AbortController().signal

      // Page 1 in session A -> full prompt ONCE in JSON, NEVER duplicated in prose prefix!
      const p1Raw = (await recSpec.execute(
        { platform: 'boss', jobId: 'job-opt-1', startPage: 1 },
        { callId: 'c1', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 'sess-A' } as never
      )) as Record<string, unknown>
      expect(p1Raw.ok, JSON.stringify(p1Raw)).toBe(true)
      const p1Text = recSpec.output.render({ platform: 'boss', jobId: 'job-opt-1' }, p1Raw as never)[0]!.text
      const occurrencesInP1 = p1Text.split('【精密仪器算法工程师核心画像】').length - 1
      expect(occurrencesInP1, p1Text.slice(0, 600)).toBe(120) // exactly 1 copy of the 120-repeat prompt, NOT 240!

      // Page 2 in same session A -> jobPrompt compacted to unchanged: true!
      const p2Raw = await recSpec.execute(
        { platform: 'boss', jobId: 'job-opt-1', startPage: 2 },
        { callId: 'c2', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 'sess-A' } as never
      )
      const p2Obj = p2Raw as { data: { jobPrompt: Record<string, unknown> } }
      expect(p2Obj.data.jobPrompt.unchanged).toBe(true)
      expect(p2Obj.data.jobPrompt.prompt).toBeUndefined()
      const p2Text = recSpec.output.render({ platform: 'boss', jobId: 'job-opt-1' }, p2Raw)[0]!.text
      expect(Buffer.byteLength(p2Text, 'utf8')).toBeLessThan(Buffer.byteLength(p1Text, 'utf8') * 0.25)

      // Updating job prompt version invalidates digest -> next page re-delivers full updated prompt!
      await host.jobPromptStore.upsert({
        platform: 'boss',
        jobId: 'job-opt-1',
        jobTitle: '算法工程师',
        prompt: `${longPrompt}【v2 新增量子测控】`
      })
      const p3Raw = await recSpec.execute(
        { platform: 'boss', jobId: 'job-opt-1', startPage: 3 },
        { callId: 'c3', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 'sess-A' } as never
      )
      const p3Obj = p3Raw as { data: { jobPrompt: Record<string, unknown> } }
      expect(p3Obj.data.jobPrompt.unchanged).toBeUndefined()
      expect(String(p3Obj.data.jobPrompt.prompt ?? '')).toContain('v2 新增量子测控')
    } finally {
      host.dispose()
    }
  })

  it('T-530-19: slims single-job recruit_job_prompt_get (no 12-job bloat) and single-candidate recruit_calibration_get (no top-level duplication)', async () => {
    const dir = await makeTempDir('dsh-530-t19-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills')
    })
    try {
      // Seed 12 large job prompts (~9 KB each -> >108 KB total)
      for (let i = 1; i <= 12; i += 1) {
        await host.jobPromptStore.upsert({
          platform: 'all',
          jobId: `job-${i}`,
          jobTitle: `岗位${i}`,
          prompt: `岗位${i}详细筛选标准与加分项排除项`.repeat(180)
        })
      }

      const fullRes = (await host.toolRegistry.invokeTool('recruit_job_prompt_get', {})) as {
        items: unknown[]
        count: number
        totalConfiguredCount: number
      }
      const singleRes = (await host.toolRegistry.invokeTool('recruit_job_prompt_get', {
        jobTitle: '岗位3'
      })) as {
        matched: { jobTitle: string } | null
        items: unknown[]
        count: number
        totalConfiguredCount: number
      }
      expect(fullRes.count).toBe(12)
      expect(singleRes.matched?.jobTitle).toBe('岗位3')
      expect(singleRes.count).toBe(1)
      expect(singleRes.items).toHaveLength(0)
      expect(singleRes.totalConfiguredCount).toBe(12)
      expect(Buffer.byteLength(JSON.stringify(singleRes), 'utf8')).toBeLessThan(
        Buffer.byteLength(JSON.stringify(fullRes), 'utf8') * 0.15
      )
      expect((JOB_PROMPT_GET_OUTPUT_SCHEMA as { additionalProperties?: boolean }).additionalProperties).toBe(false)

      // Seed 1 large candidate (~25 KB resume) and verify calibration_get omits duplicated top-level candidate/resumeText
      const bigResume = '量子精密测量仪器硬件与嵌入式研发项目经历详情。'.repeat(500)
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: 'u-cal-1', name: '赵*', resumeText: bigResume },
        { platform: 'boss', uid: 'u-cal-1', jobId: 'job-3' }
      )
      const calCompact = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'u-cal-1',
        platform: 'boss'
      })) as Record<string, unknown>
      const calLegacy = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
        uid: 'u-cal-1',
        platform: 'boss',
        includeLegacyTopLevel: true
      })) as Record<string, unknown>

      expect(calCompact.ok).toBe(true)
      expect(calCompact.candidate).toBeUndefined()
      expect(calCompact.resumeText).toBeUndefined()
      expect(calCompact.uid).toBe('u-cal-1')
      expect((calCompact.items as Array<{ resumeText: string }>)[0]!.resumeText).toContain('量子精密测量')
      expect(Buffer.byteLength(JSON.stringify(calCompact), 'utf8')).toBeLessThan(
        Buffer.byteLength(JSON.stringify(calLegacy), 'utf8') * 0.65
      )
    } finally {
      host.dispose()
    }
  })

  it('T-530-20: role-tool-profile prunes specialist tools while keeping @xs 59/59 and @liepin compat intact, and RoundHygieneSupervisor rotates after 1 scheduled task across multi-account slots', async () => {
    // 1. Role tool pruning invariants
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    const xsProfile = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true })
    expect(xsProfile.allowedRecruitingTools).toHaveLength(0)
    expect(xsProfile.deniedRecruitingTools).toHaveLength(59)
    expect(xsProfile.denyList).toEqual([...ALL_RECRUITING_TOOL_NAMES])

    const bossProfile = resolveRoleToolProfile({
      botHandle: 'boss-slot2',
      boundPlatform: 'boss',
      pruneNonRecruitingDevTools: true
    })
    expect(bossProfile.allowedRecruitingTools.length).toBeLessThanOrEqual(25)
    expect(bossProfile.deniedRecruitingTools.length).toBeGreaterThanOrEqual(34)
    expect(bossProfile.deniedRecruitingTools).toContain('recruit_beisen_call')
    expect(bossProfile.deniedRecruitingTools).toContain('recruit_liepin_recommend')
    expect(bossProfile.deniedNativeDevTools).toContain('edit')

    const liepinProfile = resolveRoleToolProfile({
      botHandle: 'liepin',
      boundPlatform: 'liepin',
      pruneNonRecruitingDevTools: true
    })
    expect(liepinProfile.allowedRecruitingTools).toContain('recruit_liepin_recommend')
    expect(liepinProfile.allowedRecruitingTools).toContain('recruit_liepin_search')
    expect(liepinProfile.allowedRecruitingTools).toContain('recruit_liepin_cursors')

    const zpProfile = resolveRoleToolProfile({ botHandle: 'zp', isDispatcher: true })
    expect(zpProfile.allowedRecruitingTools).toContain('recruit_ops_control')
    expect(zpProfile.allowedRecruitingTools).toContain('recruit_channel_clear_dead_lock')
    expect(zpProfile.deniedNativeDevTools).toHaveLength(0)

    // 2. RoundHygieneSupervisor rotates scheduled multi-account bot after 1 task + settle grace without touching schedule.json
    const dir = await makeTempDir('dsh-530-t20-')
    const botsCacheDir = path.join(dir, 'bots')
    const scheduleJsonPath = path.join(dir, 'schedule.json')
    const nowMs = 1_797_800_000_000
    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17879, token: 'tok-local' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [{ id: 'bot-boss-s2', handle: 'boss-slot2', sessionId: 'sess-s2' }]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'bot-boss-s2': {
          current: { sessionId: 'sess-s2', topicId: 'topic-boss-s2', lastActiveAt: nowMs - 120_000, lastPrompt: 52_000, tasks: 1 }
        }
      }
    })
    const schedPayload = {
      tables: {
        tasks: {
          'sched-s2': {
            status: 'active',
            record: { title: 'BOSS 副号寻聘', kind: 'interval' },
            target: { sessionId: 'sess-s2' },
            lastDelivery: {
              status: 'completed',
              topicId: 'topic-boss-s2',
              completedAt: new Date(nowMs - 180_000).toISOString(),
              deliveredAt: new Date(nowMs - 180_000).toISOString()
            }
          }
        }
      }
    }
    await writeJson(scheduleJsonPath, schedPayload)
    const schedBefore = await fs.readFile(scheduleJsonPath, 'utf8')

    const rotatedIds: string[] = []
    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir: dir,
      now: () => nowMs,
      getActiveCliCount: () => 0,
      resolveAccountBot: (b) =>
        b.handle === 'boss-slot2'
          ? { platform: 'boss', accountId: 'slot-2', handle: 'boss-slot2' }
          : null,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url)
        if (u.endsWith('/activity')) {
          return new Response(JSON.stringify({ bots: { 'bot-boss-s2': { status: 'idle' } } }), { status: 200 })
        }
        const body = init?.body ? (JSON.parse(String(init.body)) as { id: string }) : { id: '' }
        rotatedIds.push(body.id)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }) as unknown as typeof globalThis.fetch
    })
    const entries = await supervisor.sweepTopicRotations()
    expect(entries).toHaveLength(1)
    expect(rotatedIds).toEqual(['bot-boss-s2'])
    expect(await fs.readFile(scheduleJsonPath, 'utf8')).toBe(schedBefore)
  })

  // =========================================================================
  // Pillar 6: Zhilian contract, BOSS conversations guard, briefing guard, D2 honesty, display name
  // =========================================================================

  it('T-530-21: promotes nested Zhilian limit -> pageSize, returns all missing attachment fields at once, and blocks BOSS conversations.search', async () => {
    // 8 samples of nested limit in input or filters
    for (const sample of [
      { limit: 30, education: '本科及以上' },
      { filters: { limit: 25, schoolTypes: ['985'] } },
      { limit: '40' },
      { filters: { limit: '15' } },
      { limit: 80 }, // clamps to 50
      { limit: 20, filters: { activeTime: '不限' } },
      { filters: { limit: 50, sort: '综合排序' } },
      { limit: 12 }
    ]) {
      const norm = normalizeZhilianChannelInput('search', sample, {
        jobNumber: 'CC01',
        pageNo: 1,
        pageSize: 50,
        keyword: '低温'
      })
      expect((norm.filters as Record<string, unknown> | undefined)?.limit).toBeUndefined()
      expect(typeof norm.pageSize).toBe('number')
      expect(Number(norm.pageSize)).toBeGreaterThanOrEqual(1)
      expect(Number(norm.pageSize)).toBeLessThanOrEqual(50)
    }

    const dir = await makeTempDir('dsh-530-t21-')
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
    })

    // Zhilian attachments missing all 4 fields -> returns all 4 missingFields at once!
    const attErr = await runner.channelAttachments('zhilian', { input: {} })
    expect(attErr.ok).toBe(false)
    expect(attErr.errorCode).toBe('INVALID_ARGUMENT')
    expect((attErr.data?.details as { missingFields: string[] }).missingFields).toEqual([
      'jobNumber',
      'resumeNumber',
      'language',
      'attachmentId'
    ])

    // BOSS conversations.search -> clear CAPABILITY_UNAVAILABLE
    const bossConvSearch = await runner.channelConversations('boss', { action: 'search' })
    expect(bossConvSearch.ok).toBe(false)
    expect(bossConvSearch.errorCode).toBe('CAPABILITY_UNAVAILABLE')
    expect(bossConvSearch.errorMessage).toContain('action="list"')
  })

  it('T-530-22: separates non-ticket scheduled round briefings from ticket bot_send_message while preserving real blocker escalations', () => {
    // Non-ticket scheduled session omitting `to` -> clear redirect to direct text output
    const omitTo = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { message: '本轮寻聘简报完成', status: 'done' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(omitTo.allowed).toBe(false)
    if (!omitTo.allowed) expect(omitTo.code).toBe('NON_TICKET_BRIEFING_DIRECT_OUTPUT')

    // Non-ticket session with `to: "zp"` AND `status: "done"` -> blocks status field
    const withStatus = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { to: 'zp', status: 'done', message: '完成' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(withStatus.allowed).toBe(false)
    if (!withStatus.allowed) expect(withStatus.code).toBe('NON_TICKET_STATUS_FIELD_FORBIDDEN')

    // Non-ticket session with explicit `to: "zp"` and NO status (genuine blocker escalation) -> ALLOWED!
    const realBlocker = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { to: 'zp', message: '智联触发安全验证墙，已暂停等待人工处理' },
      { isDispatcherSession: false, isTicketSession: false }
    )
    expect(realBlocker.allowed).toBe(true)

    // Genuine ticket session with `status: "blocked"` and omitted `to` -> ALLOWED!
    const ticketBlocked = evaluateScheduledBriefingMessageGuard(
      'bot_send_message',
      { status: 'blocked', message: 'BOSS 触发滑块验证' },
      { isDispatcherSession: false, isTicketSession: true }
    )
    expect(ticketBlocked.allowed).toBe(true)
  })

  it('T-530-23: BOSS coexistence receipt writes honest dsh_protocol_baseline_allowlist metadata and NEVER overwrites an existing live_slot_verified receipt', async () => {
    const dir = await makeTempDir('dsh-530-t23-')
    const stateRoot = path.join(dir, 'boss-state')

    // 1. Pure baseline_allowlist mode writes honest non-shimmed receipt (liveSlotSelfTested: false, no fake effectConfirmed)
    const res = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot,
      userId: '768215852',
      expectedUserId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      slotKey: 'boss:slot-2',
      receiptMode: 'baseline_allowlist'
    })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.allowSend).toBe(true)
      expect(res.allowMarkRead).toBe(true)
      expect(res.liveSlotVerified).toBe(false)
      const parsed = JSON.parse(await fs.readFile(res.filePath, 'utf8')) as Record<string, unknown>
      expect(parsed.verificationKind).toBe('dsh_protocol_baseline_allowlist')
      expect(parsed.protocolBaselineAllowed).toBe(true)
      expect(parsed.dshSingleLaneIsolated).toBe(true)
      expect(parsed.liveSlotSelfTested).toBe(false)
      expect(parsed.effectConfirmed).toBeUndefined()
      expect(parsed.markReadVerified).toBeUndefined()
    }

    // 2. Existing genuine live_slot_verified receipt MUST NEVER be overwritten
    const liveRoot = path.join(dir, 'boss-live')
    await fs.mkdir(liveRoot, { recursive: true, mode: 0o700 })
    const liveFile = path.join(liveRoot, 'chat-coexistence-verification.json')
    const hashRes = res.ok ? res.protocolSourceSha256 : ''
    const genuineReceipt = {
      userId: '768215852',
      protocolSourceSha256: hashRes,
      verificationKind: 'live_slot_verified',
      verified: true,
      requestId: 'real-live-req-999',
      effectConfirmed: true,
      historyConfirmed: true,
      postWhoamiOk: true,
      platformStopAbsent: true,
      accountLockAbsent: true,
      verifiedAt: '2026-12-19T00:00:00.000Z',
      markReadVerified: true,
      markReadRequestId: 'real-live-mr-999',
      markReadBusinessOk: true
    }
    await fs.writeFile(liveFile, `${JSON.stringify(genuineReceipt, null, 2)}\n`, { mode: 0o600 })
    const before = await fs.readFile(liveFile, 'utf8')
    const keepRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: liveRoot,
      userId: '768215852',
      expectedUserId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      receiptMode: 'baseline_allowlist'
    })
    expect(keepRes.ok).toBe(true)
    if (keepRes.ok) {
      expect(keepRes.status).toBe('already_valid')
      expect(keepRes.allowSend).toBe(true)
      expect(keepRes.allowMarkRead).toBe(true)
      expect(keepRes.liveSlotVerified).toBe(true)
    }
    expect(await fs.readFile(liveFile, 'utf8')).toBe(before)
  })

  it('T-530-24: AccountBotService preserves human custom Bot displayName while exposing separate activeAccountName & mismatch flag', async () => {
    const dir = await makeTempDir('dsh-530-t24-')
    const dshHome = path.join(dir, '.dsh')
    const botsDir = path.join(dshHome, 'cache', 'bots')
    await writeJson(path.join(botsDir, 'bots.json'), {
      bots: [
        { id: 'bot-boss-primary', handle: 'boss', name: 'BOSS·陈*', sessionId: 'sess-boss-1' }
      ]
    })

    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp.json'),
      platformStateRoot: path.join(dir, 'state'),
      whoamiRetryDelayMs: 0,
      protocolClients: {
        boss: {
          whoami: async () => ({
            ok: true,
            exitCode: 0,
            category: 'success',
            data: { accountName: '马*', accountId: '50019999', companyName: '国仪量子' },
            errorCode: null,
            errorMessage: null,
            rawStdout: '{}',
            rawStderr: '',
            signal: classifyPlatformSignal('boss', '{}', 0, { ok: true }),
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
            signal: classifyPlatformSignal('boss', '{}', 0, { ok: true }),
            durationMs: 1
          }),
          abortActive: () => undefined
        }
      }
    })

    // Sync BOSS primary slot under real account 马* while Bot name remains custom BOSS·陈*
    await coordinator.syncFromBrowserSnapshot('boss', {
      userAgent: 'Mozilla/5.0 Test',
      url: 'https://www.zhipin.com/web/chat/index',
      cookies: [{ name: 'wt2', value: 'wt2-test', domain: '.zhipin.com', path: '/' }]
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: path.join(dir, 'skills')
    })
    try {
      const service = new AccountBotService({
        configStore,
        coordinator,
        domainResolver: host.commissionRuntimeManager.getDomainResolver(),
        dshHome
      })
      const summaries = await service.listSlotBotSummaries('boss')
      const primary = summaries.get('boss:default')
      expect(primary).toBeDefined()
      // Human custom Bot name preserved untouched!
      expect(primary?.name).toBe('BOSS·陈*')
      expect(primary?.botDisplayName).toBe('BOSS·陈*')
      // Real active account separated explicitly with mismatch flag!
      expect(primary?.activeAccountName).toBe('马*')
      expect(primary?.activeAccountId).toBe('50019999')
      expect(primary?.displayNameMatchesActiveAccount).toBe(false)
      service.dispose()
    } finally {
      host.dispose()
    }
  })
})

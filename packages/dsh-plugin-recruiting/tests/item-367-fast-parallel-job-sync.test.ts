import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS,
  NodeCliRunner,
  createRecruitingHostPlugin,
  isUnsupportedOnlineOnlyOptionError,
  type CommandExecutor
} from '../src/host/index.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import {
  LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS,
  createFetchRecruitingApiClient
} from '../src/client/types.js'
import type { AvailableJobOption, BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-367-'))
  tempDirs.push(dir)
  return dir
}

const BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://www.zhipin.com/web/chat/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'wt2', value: 'wt2-367', domain: '.zhipin.com', httpOnly: true, secure: true },
    { name: '__zp_stoken__', value: 'stoken-367', domain: '.zhipin.com', httpOnly: false, secure: true },
    { name: 'bst', value: 'bst-367', domain: '.zhipin.com', httpOnly: false, secure: true }
  ]
}

const ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'rt', value: 'rt-367', domain: '.zhaopin.com', httpOnly: true, secure: true },
    { name: 'at', value: 'at-367', domain: '.zhaopin.com', httpOnly: false, secure: true }
  ]
}

const LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-367', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-367', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('Item #367: Fast --online-only job sync & parallel cross-platform sync', () => {
  it('1. channelJobsAllOnline passes --online-only by default for BOSS & Liepin with bounded 120s timeout while keeping Zhilian/51job intact', async () => {
    const dir = await makeTempDir()
    const observed: Array<{
      bin: string
      args: string[]
      timeoutMs: number
      maxTimeoutMs?: number
    }> = []

    const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
      const bin = path.basename(args[0] ?? '')
      observed.push({ bin, args: args.slice(1), timeoutMs, maxTimeoutMs })
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { items: [], jobs: [] } }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor
    })

    const bossRes = await runner.channelJobsAllOnline('boss')
    const liepinRes = await runner.channelJobsAllOnline('liepin')
    const zhilianRes = await runner.channelJobsAllOnline('zhilian')
    const job51Res = await runner.channelJobsAllOnline('51job')
    const liepinDirectOnline = await runner.jobs({ onlineOnly: true })

    expect(bossRes.ok).toBe(true)
    expect(liepinRes.ok).toBe(true)
    expect(zhilianRes.ok).toBe(true)
    expect(job51Res.ok).toBe(true)
    expect(liepinDirectOnline.ok).toBe(true)

    const bossCall = observed.find((c) => c.bin === 'recruit-boss.mjs')!
    expect(bossCall.args).toContain('jobs')
    expect(bossCall.args).toContain('--online-only')
    expect(bossCall.timeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)
    expect(bossCall.maxTimeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)

    const liepinCalls = observed.filter((c) => c.bin === 'recruit-liepin.mjs')
    expect(liepinCalls).toHaveLength(2)
    for (const lp of liepinCalls) {
      expect(lp.args).toContain('jobs')
      expect(lp.args).toContain('--online-only')
      expect(lp.timeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)
      expect(lp.maxTimeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)
    }

    const zhilianCall = observed.find((c) => c.bin === 'recruit-zhilian.mjs')!
    expect(zhilianCall.args).toContain('--states')
    expect(zhilianCall.args).toContain('RELEASED')
    expect(zhilianCall.args).toContain('--page')
    expect(zhilianCall.args).toContain('1')
    expect(zhilianCall.args).not.toContain('--online-only')
    expect(zhilianCall.timeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)

    const job51Call = observed.find((c) => c.bin === 'recruit-51job.mjs')!
    expect(job51Call.args).toContain('jobs')
    expect(job51Call.args).not.toContain('--online-only')
    expect(job51Call.timeoutMs).toBe(DEFAULT_ONLINE_JOBS_SYNC_TIMEOUT_MS)
  })

  it('2. Gracefully falls back ONCE without --online-only when older CLI rejects --online-only with INVALID_ARGUMENT / 未知参数 / unknown option, and never retries on auth errors', async () => {
    const dir = await makeTempDir()
    const bossCalls: string[][] = []
    const liepinCalls: string[][] = []

    const executor: CommandExecutor = async ({ args }) => {
      const bin = path.basename(args[0] ?? '')
      const subArgs = args.slice(1)
      if (bin === 'recruit-boss.mjs') {
        bossCalls.push(subArgs)
        if (subArgs.includes('--online-only')) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              error: {
                code: 'INVALID_ARGUMENT',
                message: '未知参数：--online-only'
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { jobs: [{ encryptJobId: 'boss-fallback-1', jobName: '高级嵌入式工程师' }] }
          }),
          stderr: ''
        }
      }
      if (bin === 'recruit-liepin.mjs') {
        liepinCalls.push(subArgs)
        if (subArgs.includes('--online-only')) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: "Error: unknown option '--online-only'"
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ id: 'lp-fallback-1', title: '光学研发工程师' }] }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor
    })

    const bossRes = await runner.channelJobsAllOnline('boss')
    expect(bossRes.ok).toBe(true)
    expect(bossCalls).toHaveLength(2)
    expect(bossCalls[0]).toContain('--online-only')
    expect(bossCalls[1]).not.toContain('--online-only')

    const liepinRes = await runner.channelJobsAllOnline('liepin')
    expect(liepinRes.ok).toBe(true)
    expect(liepinCalls).toHaveLength(2)
    expect(liepinCalls[0]).toContain('--online-only')
    expect(liepinCalls[1]).not.toContain('--online-only')

    // Non-option error (e.g. AUTH_REQUIRED) MUST NOT retry
    const authCalls: string[][] = []
    const authRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        authCalls.push(args.slice(1))
        return {
          exitCode: 2,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'AUTH_REQUIRED', message: '登录态已失效' }
          }),
          stderr: ''
        }
      }
    })
    const authRes = await authRunner.channelJobsAllOnline('boss')
    expect(authRes.ok).toBe(false)
    expect(authCalls).toHaveLength(1)
    expect(isUnsupportedOnlineOnlyOptionError(authRes)).toBe(false)

    // Parity with real BOSS `args.mjs` (`jobs 不支持 --online-only`) & legacy recruiting-core bare `INVALID_ARGUMENT`
    const bossPlainCalls: string[][] = []
    const bossPlainRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const subArgs = args.slice(1)
        bossPlainCalls.push(subArgs)
        if (subArgs.includes('--online-only')) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'jobs 不支持 --online-only；运行 jobs --help 查看参数'
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { jobs: [] } }),
          stderr: ''
        }
      }
    })
    expect((await bossPlainRunner.channelJobsAllOnline('boss')).ok).toBe(true)
    expect(bossPlainCalls).toHaveLength(2)

    const bareInvalidArgCalls: string[][] = []
    const bareInvalidArgRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const subArgs = args.slice(1)
        bareInvalidArgCalls.push(subArgs)
        if (subArgs.includes('--online-only')) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'INVALID_ARGUMENT', message: 'INVALID_ARGUMENT' }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [] } }),
          stderr: ''
        }
      }
    })
    expect((await bareInvalidArgRunner.channelJobsAllOnline('liepin')).ok).toBe(true)
    expect(bareInvalidArgCalls).toHaveLength(2)
  })

  it('3. POST /api/recruiting/job-prompts/sync-jobs (platform=all) runs BOSS and Zhilian in parallel: slow/failing BOSS NEVER blocks Zhilian from completing immediately and persisting to job-prompts.json', async () => {
    const dir = await makeTempDir()
    const sessionsDir = path.join(dir, 'sessions')

    let releaseBoss!: () => void
    const bossGate = new Promise<void>((resolve) => {
      releaseBoss = resolve
    })
    let markBossStarted!: () => void
    const bossStartedPromise = new Promise<void>((resolve) => {
      markBossStarted = resolve
    })
    let zhilianFinishedBeforeBossReleased = false
    let diskContainsZhilianBeforeBossReleased = false

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const bin = path.basename(args[0] ?? '')
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              accountName: bin.includes('boss') ? 'HR-Boss' : 'HR-Zhilian',
              accountId: bin.includes('boss') ? 'boss-acc-1' : 'zl-acc-1'
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('jobs')) {
        if (bin.includes('boss')) {
          markBossStarted()
          // Hold BOSS in-flight until we verify Zhilian already finished & persisted to disk!
          await bossGate
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'NETWORK_TIMEOUT', message: 'BOSS 接口超时' }
            }),
            stderr: ''
          }
        }
        if (bin.includes('zhilian')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                request: { states: ['RELEASED'] },
                response: {
                  data: [
                    { jobNumber: 'ZL-367-1', jobTitle: '量子计算软件工程师', state: 'RELEASED' },
                    { jobNumber: 'ZL-367-2', jobTitle: 'FPGA 高级工程师', state: 'RELEASED' }
                  ]
                }
              }
            }),
            stderr: ''
          }
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformSessionPaths: {
        boss: path.join(sessionsDir, 'boss.json'),
        zhilian: path.join(sessionsDir, 'zhilian.json'),
        '51job': path.join(sessionsDir, '51job.json')
      },
      cliExecutor
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', BOSS_SNAPSHOT)
      await host.coordinator.syncFromBrowserSnapshot('zhilian', ZHILIAN_SNAPSHOT)

      const syncPromise = host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/sync-jobs',
        body: { platform: 'all' }
      })

      // Ensure BOSS has actually entered in-flight execution and is still blocked
      await bossStartedPromise

      // Poll briefly while BOSS is STILL blocked: Zhilian MUST already have finished and written job-prompts.json!
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const persisted = await host.jobPromptStore.listArchivedJobs('zhilian')
        if (persisted.length >= 2) {
          zhilianFinishedBeforeBossReleased = true
          const rawDisk = await fs.readFile(host.jobPromptStore.getFilePath(), 'utf8')
          diskContainsZhilianBeforeBossReleased =
            rawDisk.includes('ZL-367-1') && rawDisk.includes('ZL-367-2')
          break
        }
        await new Promise((r) => setTimeout(r, 20))
      }

      expect(zhilianFinishedBeforeBossReleased).toBe(true)
      expect(diskContainsZhilianBeforeBossReleased).toBe(true)

      // Now let BOSS fail with timeout
      releaseBoss()

      const resp = await syncPromise
      expect(resp.status).toBe(200)
      const data = (
        resp.body as {
          data: {
            availableJobs: Array<{ platform: string; jobId: string | null; jobTitle: string }>
            liveSyncSummary: string | null
            liveSyncError: string | null
            syncResults: Array<{ platform: string; status: string; jobCount?: number; reason?: string }>
          }
        }
      ).data

      // Partial success: Zhilian's 2 jobs are immediately returned & persisted; BOSS failure reported cleanly
      expect(data.availableJobs.map((j) => j.jobId)).toEqual(
        expect.arrayContaining(['ZL-367-1', 'ZL-367-2'])
      )
      expect(data.liveSyncSummary).toContain('智联(2)')
      expect(data.liveSyncSummary).toContain('共 2 个在招岗')
      expect(data.liveSyncError).toContain('BOSS')
      expect(data.liveSyncError).toContain('BOSS 接口超时')

      // Deterministic ordering matches ALL_SYNC_PLATFORMS: liepin -> boss -> zhilian -> 51job
      expect(data.syncResults.map((r) => `${r.platform}:${r.status}`)).toEqual([
        'liepin:skipped',
        'boss:failed',
        'zhilian:synced',
        '51job:skipped'
      ])
    } finally {
      host.dispose()
    }
  })

  it('4. Multi-account slots on the SAME platform (boss:default & boss:slot-2) execute strictly sequentially with ZERO overlap while running in parallel with Zhilian', async () => {
    const dir = await makeTempDir()
    const sessionsDir = path.join(dir, 'sessions')

    const bossEvents: Array<{ slot: string; phase: 'start' | 'end'; ts: number }> = []
    let activeBossSlots = 0
    let maxConcurrentBossSlots = 0
    let markZhilianDone!: () => void
    const zhilianDonePromise = new Promise<void>((resolve) => {
      markZhilianDone = resolve
    })
    let zhilianFinishedWhileBossDefaultInFlight = false

    const cliExecutor: CommandExecutor = async ({ args, env }) => {
      const bin = path.basename(args[0] ?? '')
      const stateRoot = env?.RECRUITING_STATE_ROOT ?? ''
      const isSlot2 = stateRoot.includes('slot-2')
      const slotTag = isSlot2 ? 'boss:slot-2' : 'boss:default'

      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              accountName: bin.includes('boss')
                ? isSlot2
                  ? 'BOSS副号B'
                  : 'BOSS主号A'
                : bin.includes('liepin')
                  ? 'HR-Liepin'
                  : 'HR-Zhilian',
              accountId: bin.includes('boss') ? (isSlot2 ? 'b2' : 'b1') : 'zl1'
            }
          }),
          stderr: ''
        }
      }

      if (args.includes('jobs')) {
        if (bin.includes('boss')) {
          activeBossSlots += 1
          maxConcurrentBossSlots = Math.max(maxConcurrentBossSlots, activeBossSlots)
          bossEvents.push({ slot: slotTag, phase: 'start', ts: Date.now() })
          if (!isSlot2) {
            // Deterministic concurrency barrier: boss:default waits for Zhilian to complete.
            // This can ONLY succeed before timeout if boss and zhilian execute concurrently!
            const outcome = await Promise.race([
              zhilianDonePromise.then(() => 'concurrent' as const),
              new Promise<'timed_out'>((r) => setTimeout(() => r('timed_out'), 2_000))
            ])
            zhilianFinishedWhileBossDefaultInFlight = outcome === 'concurrent'
          } else {
            await new Promise((r) => setTimeout(r, 20))
          }
          bossEvents.push({ slot: slotTag, phase: 'end', ts: Date.now() })
          activeBossSlots -= 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                jobs: [
                  {
                    encryptJobId: isSlot2 ? 'boss-s2-1' : 'boss-s1-1',
                    jobName: isSlot2 ? '副号招聘专员' : '主号系统架构师'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (bin.includes('zhilian')) {
          markZhilianDone()
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                request: { states: ['RELEASED'] },
                response: {
                  data: [{ jobNumber: 'ZL-M1', jobTitle: '智联光学工程师', state: 'RELEASED' }]
                }
              }
            }),
            stderr: ''
          }
        }
        if (bin.includes('liepin')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ id: 'LP-M1', title: '猎聘算法工程师' }] }
            }),
            stderr: ''
          }
        }
      }

      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformSessionPaths: {
        boss: path.join(sessionsDir, 'boss.json'),
        zhilian: path.join(sessionsDir, 'zhilian.json'),
        '51job': path.join(sessionsDir, '51job.json')
      },
      cliExecutor
    })

    try {
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { accountId: 'slot-2', label: 'BOSS副号B' }
      })
      await host.coordinator.syncFromBrowserSnapshot('liepin', LIEPIN_SNAPSHOT, 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', BOSS_SNAPSHOT, 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', BOSS_SNAPSHOT, 'slot-2')
      await host.coordinator.syncFromBrowserSnapshot('zhilian', ZHILIAN_SNAPSHOT, 'default')

      const resp = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/sync-jobs',
        body: { platform: 'all' }
      })
      expect(resp.status).toBe(200)

      // Prove ZERO concurrency overlap between boss:default and boss:slot-2
      expect(maxConcurrentBossSlots).toBe(1)
      expect(bossEvents.map((e) => `${e.slot}:${e.phase}`)).toEqual([
        'boss:default:start',
        'boss:default:end',
        'boss:slot-2:start',
        'boss:slot-2:end'
      ])
      expect(bossEvents[2]!.ts).toBeGreaterThanOrEqual(bossEvents[1]!.ts)

      // Prove Zhilian ran concurrently with BOSS (barrier resolved while boss:default was in flight)
      expect(zhilianFinishedWhileBossDefaultInFlight).toBe(true)

      const data = (
        resp.body as {
          data: {
            liveSyncError: string | null
            liveSyncSummary: string | null
            syncResults: Array<{ platform: string; accountId?: string; status: string; jobCount?: number }>
          }
        }
      ).data
      expect(data.liveSyncError).toBeNull()
      expect(data.syncResults.map((r) => `${r.platform}:${r.accountId ?? 'default'}:${r.status}`)).toEqual([
        'liepin:default:synced',
        'boss:default:synced',
        'boss:slot-2:synced',
        'zhilian:default:synced',
        '51job:default:skipped'
      ])
      expect(data.liveSyncSummary).toContain('共 4 个在招岗')
    } finally {
      host.dispose()
    }
  })

  it('5. Frontend API client enforces bounded timeout on syncJobPromptJobs & listJobPrompts(syncLive=1) and surfaces LIVE_SYNC_TIMEOUT cleanly', async () => {
    expect(LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000)

    const stallingFetch: typeof globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (signal) {
            signal.addEventListener(
              'abort',
              () => {
                const abortErr = new Error('The operation was aborted')
                abortErr.name = 'AbortError'
                reject(abortErr)
              },
              { once: true }
            )
          }
        })
    )

    const client = createFetchRecruitingApiClient('http://127.0.0.1:4100', stallingFetch, {
      liveSyncTimeoutMs: 40
    })

    await expect(client.syncJobPromptJobs!('all')).rejects.toMatchObject({
      code: 'LIVE_SYNC_TIMEOUT',
      message: expect.stringContaining('超时')
    })

    await expect(client.listJobPrompts!({ syncLive: true, platform: 'all' })).rejects.toMatchObject({
      code: 'LIVE_SYNC_TIMEOUT',
      message: expect.stringContaining('超时')
    })
  })

  it('6. CalibrationDiffDrawer displays both partial-success liveSyncSummary and liveSyncError alongside synced Zhilian jobs without swallowing them', () => {
    const zhilianJobs: AvailableJobOption[] = [
      {
        jobKey: 'zhilian::ZL-367-1',
        platform: 'zhilian',
        jobId: 'ZL-367-1',
        jobTitle: '量子计算软件工程师',
        hasPrompt: false,
        promptVersion: 0,
        source: 'live',
        jobStatus: 'active'
      }
    ]
    const html = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        items: [],
        availableJobs: zhilianJobs,
        historicalStandards: [],
        feedbackItems: [],
        metrics: {
          totalReviewed: 0,
          calibratedCount: 0,
          agreementCount: 0,
          agreementRate: null,
          readyToHandoff: false
        },
        syncingLive: false,
        liveSyncSummary: '已同步 智联(1) 共 1 个在招岗；已跳过离线平台：猎聘、51job',
        liveSyncError: '部分账号同步失败：BOSS（BOSS 接口超时）',
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => {
          throw new Error('unused')
        },
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )

    expect(html).toContain('量子计算软件工程师')
    expect(html).toContain('data-testid="calibration-live-sync-summary"')
    expect(html).toContain('已同步 智联(1) 共 1 个在招岗')
    expect(html).toContain('data-testid="calibration-live-sync-error"')
    expect(html).toContain('部分账号同步失败：BOSS（BOSS 接口超时）')
  })
})

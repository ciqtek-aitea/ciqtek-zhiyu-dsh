import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BeisenCallOptions, BeisenCallResult, BeisenWorkflowService } from '../src/host/services/beisen-service.js'
import type { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  BOSS_ZHILIAN_JD_CACHE_TTL_MS,
  buildCompactSingleJobDescriptionPayload,
  LIEPIN_JD_CACHE_TTL_MS,
  LiveJobDescriptionService,
  MAX_JD_DESCRIPTION_CHARS,
  MAX_SINGLE_JOB_TOOL_BYTES,
  NEGATIVE_JD_CACHE_TTL_MS,
  parseBossJobDescriptionPayload,
  parseLiepinJobDescriptionPayload,
  parseZhilianJobDescriptionPayload,
  PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE,
  REFRESH_COOLDOWN_MS,
  sanitizeLiveJdText
} from '../src/host/services/live-job-description-service.js'
import type { CliExecutionResult, NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeOkCliResult(data: Record<string, unknown>): CliExecutionResult<Record<string, unknown>> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify(data),
    rawStderr: '',
    signal: {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      retryable: false,
      code: 'OK',
      chineseReason: ''
    },
    durationMs: 18
  }
}

function makeFailedCliResult(
  errorCode: string,
  errorMessage: string,
  category: CliExecutionResult['category'] = 'business_error'
): CliExecutionResult<Record<string, unknown>> {
  return {
    ok: false,
    exitCode: 3,
    category,
    data: null,
    errorCode,
    errorMessage,
    rawStdout: '',
    rawStderr: errorMessage,
    signal: {
      exitCode: 3,
      category,
      kind: category === 'risk_blocked' || category === 'auth_required' ? 'risk_or_auth' : 'business_error',
      isRiskBlocked: category === 'risk_blocked',
      isAuthLost: category === 'auth_required',
      retryable: false,
      code: errorCode,
      chineseReason: errorMessage
    },
    durationMs: 12
  }
}

function makeStubCliRunner(
  handler: (platform: PlatformId, jobId: string) => Promise<CliExecutionResult<Record<string, unknown>>>,
  options: { activeCount?: number } = {}
): NodeCliRunner {
  return {
    channelJobDescription: vi.fn(async (platform: PlatformId, opts: { jobId: string }) =>
      handler(platform, opts.jobId)
    ),
    runWithAccountSlot: vi.fn(async (_slot, fn) => fn()),
    getActiveCliCount: vi.fn(() => options.activeCount ?? 0)
  } as unknown as NodeCliRunner
}

function makeStubCoordinator(
  slotState: {
    state?: string
    lockMode?: string | null
    interventionCode?: string | null
    interventionReason?: string | null
    queueDepth?: number
  } = {}
): {
  coordinator: ChannelSessionCoordinator
  runWithPlatformMutex: ReturnType<typeof vi.fn>
} {
  const runWithPlatformMutex = vi.fn(async (_target, task: () => Promise<unknown>) => task())
  const coordinator = {
    getStatus: vi.fn(() => ({
      state: slotState.state ?? 'human_gui',
      lockMode: slotState.lockMode ?? null,
      interventionCode: slotState.interventionCode ?? null,
      interventionReason: slotState.interventionReason ?? null,
      workspaceWarning: null
    })),
    getPlatformMutexQueueDepth: vi.fn(() => slotState.queueDepth ?? 0),
    runWithPlatformMutex
  } as unknown as ChannelSessionCoordinator
  return { coordinator, runWithPlatformMutex }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('LiveJobDescriptionService: 4-platform parsing, caching, health guard, single-job isolation & tenant Beisen fallback', () => {
  it('parses BOSS, Zhilian, and Liepin JD payloads with dictionary translation, HTML cleanup, and PII redaction', () => {
    const fetchedAt = '2026-12-28T10:00:00.000Z'

    const boss = parseBossJobDescriptionPayload(
      {
        ok: true,
        jobId: 'enc-boss-1',
        description: {
          title: '低温制冷研发工程师',
          description:
            '1. 负责极低温制冷机结构与热力学设计。\n2. 联系 13812345678 或 hr@example.com 查看 https://internal.example.com/jd',
          lowSalary: 25,
          highSalary: 40,
          salaryMonth: 14,
          degree: '204',
          experience: '105'
        }
      },
      { accountId: 'default', jobId: 'enc-boss-1', fallbackCity: '合肥', fetchedAt }
    )
    expect(boss.descriptionAvailable).toBe(true)
    expect(boss.educationText).toBe('硕士')
    expect(boss.experienceText).toBe('3-5年')
    expect(boss.salaryText).toBe('25K-40K·14薪')
    expect(boss.city).toBe('合肥')
    expect(boss.descriptionText).toContain('[已脱敏号码]')
    expect(boss.descriptionText).toContain('[已脱敏邮箱]')
    expect(boss.descriptionText).toContain('[已脱敏链接]')
    expect(boss.descriptionText).not.toContain('13812345678')

    const zhilian = parseZhilianJobDescriptionPayload(
      {
        response: {
          data: {
            detail: '<p>岗位职责：<br/>1. 负责高速 FPGA 信号采集模块开发；</p><p>2. 熟悉 Verilog 与时序收敛。</p>',
            compoundJob: {
              jobNumber: 'ZL-001',
              jobTitle: 'FPGA工程师',
              minSalary: 18000,
              maxSalary: 30000,
              salaryMonths: 13,
              education: 4,
              minYears: 305
            },
            addressList: [{ cityName: '合肥' }]
          }
        }
      },
      { accountId: 'default', jobId: 'ZL-001', fetchedAt }
    )
    expect(zhilian.descriptionAvailable).toBe(true)
    expect(zhilian.title).toBe('FPGA工程师')
    expect(zhilian.educationText).toBe('本科')
    expect(zhilian.experienceText).toBe('3-5年')
    expect(zhilian.salaryText).toBe('18K-30K·13薪')
    expect(zhilian.city).toBe('合肥')
    expect(zhilian.descriptionText).not.toContain('<p>')
    expect(zhilian.descriptionText).toContain('高速 FPGA 信号采集模块开发')

    const liepin = parseLiepinJobDescriptionPayload(
      {
        sourceForm: {
          ejobTitle: '射频微波工程师',
          detailDutyQualify: '负责微波低噪声放大器与混频电路设计，要求硕士及以上，具备 ADS/HFSS 仿真与量产调试经验。',
          ejobMonthlysalary: [22, 38, 15],
          detailEdulevel: '030',
          detailEdulevelTz: true,
          workYearLow: 3,
          workYearHigh: 8,
          detailDept: '硬件研发部',
          detailTags: ['射频', '微波'],
          jobAddresses: [{ dqName: '合肥-高新区', ejobAddress: '创新大道' }]
        },
        choices: {
          educationLevels: [{ value: '030', label: '硕士' }]
        }
      },
      { accountId: 'default', jobId: 'LP-001', fetchedAt }
    )
    expect(liepin.descriptionAvailable).toBe(true)
    expect(liepin.educationText).toBe('硕士（统招）')
    expect(liepin.experienceText).toBe('3-8年')
    expect(liepin.salaryText).toBe('22K-38K·15薪')
    expect(liepin.department).toBe('硬件研发部')
    expect(liepin.tags).toEqual(['射频', '微波'])

    const truncated = sanitizeLiveJdText('高精尖精密仪器设计经验。'.repeat(500))
    expect(truncated!.length).toBeLessThanOrEqual(MAX_JD_DESCRIPTION_CHARS)
  })

  it('persists 0600 cache with 12h/24h TTL, enforces 5min refresh cooldown, and deduplicates concurrent Single-Flight calls', async () => {
    const dir = await makeTempDir('live-jd-cache-')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    let nowMs = 1_800_000_000_000
    let cliCalls = 0
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const cliRunner = makeStubCliRunner(async (platform, jobId) => {
      cliCalls += 1
      if (cliCalls === 1) {
        await firstGate
      }
      if (platform === 'liepin') {
        return makeOkCliResult({
          sourceForm: {
            ejobTitle: '光学工程师',
            detailDutyQualify: '负责激光光学系统与显微光路设计，要求光学工程相关硕士及以上学历。'
          }
        })
      }
      return makeOkCliResult({
        description: {
          title: `在招岗位-${jobId}`,
          description: '负责核心精密测量仪器硬件电路与嵌入式固件研发，要求具备完整的量产交付经验。',
          degree: '203',
          experience: '105'
        }
      })
    })
    const { coordinator } = makeStubCoordinator()
    const svc = new LiveJobDescriptionService({
      configStore,
      cliRunner,
      coordinator,
      now: () => nowMs
    })

    // Single-Flight: two concurrent calls trigger only 1 CLI call
    const p1 = svc.getSingleJobDescription({ platform: 'boss', accountId: 'default', jobId: 'B1' })
    const p2 = svc.getSingleJobDescription({ platform: 'boss', accountId: 'default', jobId: 'B1' })
    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(cliCalls).toBe(1)
    expect(r1.descriptionAvailable).toBe(true)
    expect(r2.descriptionText).toBe(r1.descriptionText)

    // Verify 0600 persisted file exists and new service instance hits cache with 0 CLI calls
    const stat = await fs.stat(svc.getCacheFilePath())
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o077).toBe(0)
    }
    const svcReloaded = new LiveJobDescriptionService({
      configStore,
      cliRunner,
      coordinator,
      now: () => nowMs
    })
    const cachedHit = await svcReloaded.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B1'
    })
    expect(cachedHit.cached).toBe(true)
    expect(cliCalls).toBe(1)

    // Refresh within 5min cooldown returns cached with remaining cooldown seconds (0 CLI calls)
    nowMs += 60_000
    const cooled = await svcReloaded.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B1',
      refresh: true
    })
    expect(cooled.cached).toBe(true)
    expect(cooled.refreshCooldownRemainingSec).toBeGreaterThan(0)
    expect(cliCalls).toBe(1)

    // Refresh after 5min cooldown invokes fresh CLI call
    nowMs += REFRESH_COOLDOWN_MS
    const refreshed = await svcReloaded.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B1',
      refresh: true
    })
    expect(refreshed.cached).toBe(false)
    expect(cliCalls).toBe(2)

    // BOSS expires after 12h, Liepin persists for 24h
    await svcReloaded.getSingleJobDescription({ platform: 'liepin', accountId: 'default', jobId: 'L1' })
    expect(cliCalls).toBe(3)
    nowMs += BOSS_ZHILIAN_JD_CACHE_TTL_MS + 1_000
    const bossAfter12h = await svcReloaded.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B1'
    })
    expect(bossAfter12h.cached).toBe(false)
    expect(cliCalls).toBe(4)

    const liepinAfter12h = await svcReloaded.getSingleJobDescription({
      platform: 'liepin',
      accountId: 'default',
      jobId: 'L1'
    })
    expect(liepinAfter12h.cached).toBe(true)
    expect(cliCalls).toBe(4)

    nowMs += LIEPIN_JD_CACHE_TTL_MS
    const liepinAfter24h = await svcReloaded.getSingleJobDescription({
      platform: 'liepin',
      accountId: 'default',
      jobId: 'L1'
    })
    expect(liepinAfter24h.cached).toBe(false)
    expect(cliCalls).toBe(5)
  })

  it('degrades deterministically for 51job (0 CLI calls) and isolates Liepin shared-job errors with 10min negative cache without locking account', async () => {
    const dir = await makeTempDir('live-jd-neg-')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    let nowMs = 1_800_000_000_000
    let cliCalls = 0
    const cliRunner = makeStubCliRunner(async (platform) => {
      cliCalls += 1
      if (platform === 'liepin') {
        return makeFailedCliResult('JOB_OWNERSHIP_UNVERIFIED', '同事共享岗位无法读取模板')
      }
      return makeOkCliResult({})
    })
    const { coordinator } = makeStubCoordinator()
    const svc = new LiveJobDescriptionService({
      configStore,
      cliRunner,
      coordinator,
      now: () => nowMs
    })

    // 51job: immediate deterministic negative result with 0 network calls
    const res51 = await svc.getSingleJobDescription({ platform: '51job', accountId: 'default', jobId: 'J51' })
    expect(res51.descriptionAvailable).toBe(false)
    expect(res51.unavailableCode).toBe(PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE)
    expect(cliCalls).toBe(0)

    // Liepin shared job: 1st call fails deterministically, 2nd call within 10min hits negative cache (0 extra CLI calls)
    const lp1 = await svc.getSingleJobDescription({ platform: 'liepin', accountId: 'default', jobId: 'LP-SHARED' })
    expect(lp1.descriptionAvailable).toBe(false)
    expect(lp1.unavailableCode).toBe('JOB_OWNERSHIP_UNVERIFIED')
    expect(lp1.unavailableReason).toContain('同事共享岗位')
    expect(cliCalls).toBe(1)

    const lp2 = await svc.getSingleJobDescription({ platform: 'liepin', accountId: 'default', jobId: 'LP-SHARED' })
    expect(lp2.cached).toBe(true)
    expect(cliCalls).toBe(1)

    // After 10min negative cache expires
    nowMs += NEGATIVE_JD_CACHE_TTL_MS + 1_000
    await svc.getSingleJobDescription({ platform: 'liepin', accountId: 'default', jobId: 'LP-SHARED' })
    expect(cliCalls).toBe(2)

    // Coordinator slot status was never mutated to blocked/paused
    expect(coordinator.getStatus('liepin', 'default').state).toBe('human_gui')
  })

  it('skips network calls when slot is logged_out, paused_risk, manual_human_takeover, disabled, or busy in interactiveSoftWait mode', async () => {
    const dir = await makeTempDir('live-jd-health-')
    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
    let cliCalls = 0
    const cliRunner = makeStubCliRunner(async () => {
      cliCalls += 1
      return makeOkCliResult({ description: { title: 'x', description: 'should not run'.repeat(5) } })
    })

    for (const badState of [
      { state: 'logged_out' },
      { state: 'intervention_required', interventionCode: 'RISK_BLOCKED' },
      { state: 'human_gui', lockMode: 'manual_human_takeover' }
    ]) {
      const { coordinator } = makeStubCoordinator(badState)
      const svc = new LiveJobDescriptionService({ configStore, cliRunner, coordinator })
      const out = await svc.getSingleJobDescription({ platform: 'boss', accountId: 'default', jobId: 'B-SKIP' })
      expect(out.descriptionAvailable).toBe(false)
      expect(cliCalls).toBe(0)
    }

    // Disabled platform -> 0 CLI calls
    await configStore.updateConfig({ disabledPlatforms: ['boss'] })
    const { coordinator: healthyCoord } = makeStubCoordinator()
    const disabledSvc = new LiveJobDescriptionService({ configStore, cliRunner, coordinator: healthyCoord })
    const disabledRes = await disabledSvc.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B-DIS'
    })
    expect(disabledRes.descriptionAvailable).toBe(false)
    expect(disabledRes.unavailableCode).toBe('PLATFORM_DISABLED_ON_DEVICE')
    expect(cliCalls).toBe(0)

    // Busy slot in interactiveSoftWait mode -> degrades smoothly without ever spawning late CLI
    await configStore.updateConfig({ disabledPlatforms: [] })
    let releaseMutex!: () => void
    const busyGate = new Promise<void>((resolve) => {
      releaseMutex = resolve
    })
    const busyCoordinator = {
      getStatus: vi.fn(() => ({ state: 'ai_running', lockMode: null, workspaceWarning: null })),
      getPlatformMutexQueueDepth: vi.fn(() => 2),
      runWithPlatformMutex: vi.fn(async (_target, task: () => Promise<unknown>) => {
        await busyGate
        return task()
      })
    } as unknown as ChannelSessionCoordinator
    const busyRunner = makeStubCliRunner(
      async () => {
        cliCalls += 1
        return makeOkCliResult({ description: { title: 'late', description: 'should not spawn'.repeat(5) } })
      },
      { activeCount: 1 }
    )
    const busySvc = new LiveJobDescriptionService({
      configStore,
      cliRunner: busyRunner,
      coordinator: busyCoordinator,
      interactiveQueueGraceMs: 40
    })
    const busyOut = await busySvc.getSingleJobDescription({
      platform: 'boss',
      accountId: 'default',
      jobId: 'B-BUSY',
      interactiveSoftWait: true
    })
    expect(busyOut.descriptionAvailable).toBe(false)
    expect(busyOut.unavailableCode).toBe('SLOT_MUTEX_BUSY')
    releaseMutex()
    await new Promise((r) => setTimeout(r, 20))
    expect(cliCalls).toBe(0)
  })

  it('uses Beisen unique exact-title fallback ONLY for internal tenants and makes 0 Beisen calls for external tenants', async () => {
    const dir = await makeTempDir('live-jd-tenant-')

    // 1. External tenant: Beisen disabled -> 0 calls
    const extConfig = new ConfigStore({ hrWorkspace: path.join(dir, 'ext'), platformStateRoot: path.join(dir, 'ext-state') })
    await extConfig.updateConfig({ zhiyuOrigin: 'https://hr.external-tenant.example' })
    expect(extConfig.getEnableBeisenSync()).toBe(false)
    const extBeisenCall = vi.fn(async (_opts: BeisenCallOptions): Promise<BeisenCallResult> => ({
      ok: true,
      mode: 'read',
      action: 'GetJobList',
      name: '获取职位列表',
      workflow: 'demand',
      method: 'POST',
      url: 'https://openapi.italent.cn/RecruitV6/api/v1/Job/GetJobList',
      status: 200,
      checkedAt: new Date().toISOString(),
      data: [{ jobId: 'bs-1', jobName: '模拟IC工程师', duty: '负责模拟前端设计', require: '硕士及以上' }]
    }))
    const extPromptStore = new JobPromptStore({ configStore: extConfig })
    const extSvc = new LiveJobDescriptionService({
      configStore: extConfig,
      jobPromptStore: extPromptStore,
      beisenService: { callAction: extBeisenCall } as unknown as BeisenWorkflowService
    })
    const extResolved = await extSvc.resolveForJobPromptGenerate({
      jobTitle: '模拟IC工程师',
      platform: 'all'
    })
    expect(extResolved.jdSource.applied).toBe(false)
    expect(extBeisenCall).toHaveBeenCalledTimes(0)

    // 2. Internal tenant: unique exact-title match succeeds; ambiguous duplicate title refuses to guess
    const intConfig = new ConfigStore({ hrWorkspace: path.join(dir, 'int'), platformStateRoot: path.join(dir, 'int-state') })
    await intConfig.updateConfig({ enableBeisenSync: true })
    expect(intConfig.getEnableBeisenSync()).toBe(true)
    const intBeisenCall = vi.fn(async (): Promise<BeisenCallResult> => ({
      ok: true,
      mode: 'read',
      action: 'GetJobList',
      name: '获取职位列表',
      workflow: 'demand',
      method: 'POST',
      url: 'https://openapi.italent.cn/RecruitV6/api/v1/Job/GetJobList',
      status: 200,
      checkedAt: new Date().toISOString(),
      data: [
        {
          jobId: 'bs-unique-1',
          jobName: '模拟IC工程师',
          duty: '负责高精度低噪声模拟前端芯片架构设计与流片验证。',
          require: '微电子或集成电路相关专业硕士及以上，3年以上模拟电路设计经验。',
          workPlace: '合肥',
          salary: '30-50K'
        },
        { jobId: 'bs-dup-1', jobName: '硬件工程师', duty: '电源方向', require: '本科' },
        { jobId: 'bs-dup-2', jobName: '硬件工程师', duty: '射频方向', require: '硕士' }
      ]
    }))
    const intPromptStore = new JobPromptStore({ configStore: intConfig })
    const intSvc = new LiveJobDescriptionService({
      configStore: intConfig,
      jobPromptStore: intPromptStore,
      beisenService: { callAction: intBeisenCall } as unknown as BeisenWorkflowService
    })
    const uniqueRes = await intSvc.resolveForJobPromptGenerate({
      jobTitle: '模拟IC工程师',
      platform: 'all'
    })
    expect(uniqueRes.jdSource.applied).toBe(true)
    expect(uniqueRes.jdSource.source).toBe('beisen_fallback')
    expect(uniqueRes.jd?.descriptionText).toContain('模拟前端芯片架构设计')

    const dupRes = await intSvc.resolveForJobPromptGenerate({
      jobTitle: '硬件工程师',
      platform: 'all'
    })
    expect(dupRes.jdSource.applied).toBe(false)
    expect(dupRes.jd).toBeNull()
  })

  it('caps compact single-job tool payload strictly <= 4KB even for oversized JD descriptions', () => {
    const hugeJd = parseBossJobDescriptionPayload(
      {
        description: {
          title: '超长岗位描述测试',
          description: '岗位职责与任职要求详细条款：需要掌握精密测控、FPGA、高速ADC及嵌入式驱动。'.repeat(120),
          lowSalary: 20,
          highSalary: 35,
          degree: '204',
          experience: '105'
        }
      },
      { accountId: 'default', jobId: 'B-HUGE', fetchedAt: '2026-12-28T10:00:00.000Z' }
    )
    const compact = buildCompactSingleJobDescriptionPayload(hugeJd, {
      hasPrompt: true,
      jobKey: 'boss:id:B-HUGE',
      calibrationStatus: 'draft',
      version: 1,
      promptCharCount: 420
    })
    expect(Buffer.byteLength(JSON.stringify(compact), 'utf8')).toBeLessThanOrEqual(
      MAX_SINGLE_JOB_TOOL_BYTES
    )
    expect(compact.mode).toBe('single_job_description')
    expect(compact.descriptionAvailable).toBe(true)
    expect(compact.descriptionTruncated).toBe(true)
  })
})

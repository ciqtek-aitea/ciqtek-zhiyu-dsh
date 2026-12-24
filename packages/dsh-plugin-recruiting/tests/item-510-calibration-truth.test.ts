import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import {
  CALIBRATION_TRUTH_MAX_CHARS,
  JOB_PROMPT_GET_OUTPUT_SCHEMA,
  RECRUITING_CALIBRATION_TRUTH_SECTION_NAME,
  RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER,
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  apply as applyHostPlugin,
  assertExplicitAdditionalProperties,
  buildCalibrationTruthSection,
  buildRecruitingSystemPrompt,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  type DshCordisContext,
  type DshSystemPromptServiceLike
} from '../src/host/dsh-plugin.js'
import { BOT_ACCOUNT_SCOPE_VIOLATION_CODE } from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { reviewRoundFileSchema } from '../src/shared/schemas.js'
import type { JobPromptRecord } from '../src/shared/types.js'
import {
  expandZhilianKeywordsForRead,
  inspectZhilianKeywords
} from '../src/shared/zhilian-keywords.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item-510-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

async function seedBotsJson(
  tmpRoot: string,
  bots: Array<Record<string, unknown>>
): Promise<{ dshHome: string; botsJsonPath: string }> {
  const dshHome = path.join(tmpRoot, '.dsh')
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  await fs.mkdir(botsCacheDir, { recursive: true })
  const botsJsonPath = path.join(botsCacheDir, 'bots.json')
  await fs.writeFile(botsJsonPath, `${JSON.stringify({ version: 1, bots }, null, 2)}\n`, 'utf8')
  return { dshHome, botsJsonPath }
}

describe('Item #510 — Calibration Studio Single Source of Truth (P0)', () => {
  it('T-510-01: single-account master upsert retires shadowing legacy platform:jobId losslessly, preserves autoPushConfig, bridges archivedJobs, and resolves existing dual records by recency', async () => {
    const dir = await makeTempDir('t510-01-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    // 1. Seed legacy single-account boss:job-101 (v1, calibrated, autoPushConfig enabled with watermark)
    const legacy = await store.upsert({
      jobKey: 'boss:job-101',
      platform: 'boss',
      jobId: 'job-101',
      jobTitle: '数控车床技术员',
      prompt: '旧版 v1：基础数控车床操作。',
      platformKeywords: { boss: ['数控车床', '斜导轨'], zhilian: ['斜轨 编程'] },
      calibrationStatus: 'calibrated',
      handedOverAt: '2026-12-11T08:00:00.000Z',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '数控车床技术员',
        reviewerIds: ['rev-song'],
        reviewerProfiles: [
          {
            userId: 'rev-song',
            name: '宋工',
            department: '制造部',
            title: '主管',
            employeeNo: 'E001'
          }
        ]
      }
    })
    const originalEnabledAt = legacy.autoPushConfig?.enabledAt
    expect(originalEnabledAt).toBeTruthy()

    // 2. Single-account CalibrationDiffDrawer saves master `all:title:*`
    const savedMaster = await store.upsert({
      jobKey: 'all:title:cnc-lathe-101',
      platform: 'all',
      jobId: null,
      jobTitle: '数控车床技术员',
      prompt: '新版 v2：必须精通发那科/马扎克斜导轨车削中心独立编程与精密非标打样。',
      platformKeywords: {
        boss: ['发那科车削中心', '马扎克数控车'],
        zhilian: ['车削中心', '发那科', '马扎克']
      }
    })

    // Version bumps cleanly, revisions preserve v1, autoPushConfig + watermark preserved losslessly
    expect(savedMaster.version).toBe(2)
    expect(savedMaster.calibrationStatus).toBe('calibrated')
    expect(savedMaster.autoPushConfig?.enabled).toBe(true)
    expect(savedMaster.autoPushConfig?.enabledAt).toBe(originalEnabledAt)
    expect(savedMaster.autoPushConfig?.reviewerIds).toEqual(['rev-song'])
    expect(savedMaster.revisions?.length).toBeGreaterThanOrEqual(2)

    // Legacy boss:job-101 retired from items, bridged in archivedJobs
    const remainingItems = await store.list()
    expect(remainingItems.some((i) => i.jobKey === 'boss:job-101')).toBe(false)
    const archived = await store.listArchivedJobs('boss')
    expect(archived.some((a) => a.jobId === 'job-101' && a.jobTitle === '数控车床技术员')).toBe(
      true
    )

    // 3. resolveForJob with ONLY jobId (omitting jobTitle!) bridges via archivedJobs -> hits master v2!
    const byIdOnly = await store.resolveForJob({
      platform: 'boss',
      jobId: 'job-101'
    })
    expect(byIdOnly.hasPrompt).toBe(true)
    expect(byIdOnly.matched?.jobKey).toBe('all:title:cnc-lathe-101')
    expect(byIdOnly.matched?.version).toBe(2)
    expect(byIdOnly.matched?.prompt).toContain('新版 v2')
    expect(byIdOnly.matched?.prompt).toContain('发那科车削中心')
    expect(byIdOnly.matched?.autoPushConfig?.enabledAt).toBe(originalEnabledAt)

    // 4. Pre-existing dual-record file on HR machines (old zhilian:Z1 + strictly newer all:title:*)
    const dualDir = await makeTempDir('t510-01-dual-')
    const dualCfg = new ConfigStore({ hrWorkspace: dualDir })
    const dualStore = new JobPromptStore({ configStore: dualCfg })
    await fs.mkdir(dualCfg.getWorkbenchDir(), { recursive: true, mode: 0o700 })
    await fs.writeFile(
      dualStore.getFilePath(),
      JSON.stringify(
        {
          version: 1,
          updatedAt: '2026-12-21T02:00:00.000Z',
          items: [
            {
              jobKey: 'zhilian:Z1',
              platform: 'zhilian',
              jobId: 'Z1',
              jobTitle: 'CNC立加技术员',
              prompt: '12-11 旧口径 v1',
              updatedAt: '2026-12-11T02:00:00.000Z',
              jobStatus: 'active',
              calibrationStatus: 'calibrated',
              version: 1,
              autoPushConfig: {
                enabled: true,
                enabledAt: '2026-12-12T00:00:00.000Z',
                recommendedJobTitle: 'CNC立加技术员',
                recommendedJobKey: null,
                reviewerIds: ['rev-1'],
                reviewerProfiles: [
                  { userId: 'rev-1', name: '李工', department: '制造', title: '主管', employeeNo: 'E02' }
                ],
                updatedAt: '2026-12-12T00:00:00.000Z'
              }
            },
            {
              jobKey: 'all:title:cnc-vmc',
              platform: 'all',
              jobId: null,
              jobTitle: 'CNC立加技术员',
              prompt: '12-21 新校准台口径 v2：要求五轴立加 UG 编程',
              platformKeywords: { zhilian: ['UG编程', '五轴', '海德汉'] },
              updatedAt: '2026-12-21T02:00:00.000Z',
              jobStatus: 'active',
              calibrationStatus: 'calibrated',
              version: 2
            }
          ],
          archivedJobs: []
        },
        null,
        2
      ),
      'utf8'
    )

    const dualResolved = await dualStore.resolveForJob({
      platform: 'zhilian',
      jobId: 'Z1'
    })
    expect(dualResolved.hasPrompt).toBe(true)
    expect(dualResolved.matched?.jobKey).toBe('all:title:cnc-vmc')
    expect(dualResolved.matched?.prompt).toContain('12-21 新校准台口径 v2')
    expect(dualResolved.matched?.prompt).toContain('UG编程')
    // Inherited legacy autoPushConfig when master lacked explicit autoPushConfig
    expect(dualResolved.matched?.autoPushConfig?.enabled).toBe(true)
    expect(dualResolved.matched?.autoPushConfig?.enabledAt).toBe('2026-12-12T00:00:00.000Z')
  })

  it('T-510-02: multi-account boss:default vs boss:slot-2 stay strictly isolated and NEVER retired by master upserts', async () => {
    const dir = await makeTempDir('t510-02-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    await configStore.addChannelAccountSlot('boss', { accountId: 'slot-2', label: '副号B' })
    const store = new JobPromptStore({ configStore })

    await store.upsert({
      jobKey: 'boss:job-main-1',
      platform: 'boss',
      accountId: 'default',
      jobId: 'job-main-1',
      jobTitle: '采购工程师',
      prompt: '主号口径：负责光学器件采购。',
      platformKeywords: { boss: ['光学采购'] }
    })
    await store.upsert({
      jobKey: 'boss@slot-2:job-sub-2',
      platform: 'boss',
      accountId: 'slot-2',
      jobId: 'job-sub-2',
      jobTitle: '采购工程师',
      prompt: '副号 slot-2 口径：负责机加工外协与钣金供应链采购。',
      platformKeywords: { boss: ['机加外协', '钣金采购'] }
    })

    // Saving a shared `all:title:*` on a multi-account platform MUST NOT retire slot records
    await store.upsert({
      jobKey: 'all:title:buyer',
      platform: 'all',
      jobId: null,
      jobTitle: '采购工程师',
      prompt: '通用采购参考口径'
    })

    const allItems = await store.list()
    expect(allItems.some((i) => i.jobKey === 'boss:job-main-1')).toBe(true)
    expect(allItems.some((i) => i.jobKey === 'boss@slot-2:job-sub-2')).toBe(true)

    const rDefault = await store.resolveForJob({
      platform: 'boss',
      accountId: 'default',
      jobId: 'job-main-1',
      jobTitle: '采购工程师'
    })
    const rSlot2 = await store.resolveForJob({
      platform: 'boss',
      accountId: 'slot-2',
      jobId: 'job-sub-2',
      jobTitle: '采购工程师'
    })
    expect(rDefault.matched?.prompt).toContain('主号口径')
    expect(rDefault.matched?.prompt).not.toContain('副号 slot-2')
    expect(rSlot2.matched?.prompt).toContain('副号 slot-2')
    expect(rSlot2.matched?.prompt).not.toContain('主号口径')
  })

  it('T-510-03: recruit_job_prompt_get exposes structured platformKeywords in single, list, and all modes + jobs/search attach version/calibrationStatus/platformKeywords', async () => {
    expect(() =>
      assertExplicitAdditionalProperties(JOB_PROMPT_GET_OUTPUT_SCHEMA, 'recruit_job_prompt_get')
    ).not.toThrow()

    const dir = await makeTempDir('t510-03-')
    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      const sub = args[1]
      if (sub === 'jobs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ id: 'B-88', jobTitle: '低温制冷工程师' }] }
          }),
          stderr: ''
        }
      }
      if (sub === 'recommend' || sub === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ uid: 'u-1', candidateRef: 'ref-1', name: '候选人甲' }]
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor,
      sleep: async () => undefined
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/chat/index',
        userAgent: 'Chrome/134',
        cookies: [{ name: 'wt2', value: 'boss-ck', domain: '.zhipin.com', path: '/' }]
      })

      await host.jobPromptStore.upsert({
        jobKey: 'all:title:cryo',
        platform: 'all',
        jobId: null,
        jobTitle: '低温制冷工程师',
        prompt: '要求精通稀释制冷机与 GM 制冷机热力学设计。',
        platformKeywords: {
          boss: ['稀释制冷', '极低温'],
          zhilian: ['稀释制冷', 'GM制冷机']
        },
        calibrationStatus: 'calibrated'
      })

      const fallback = createFallbackDshToolsModule()
      const tools = createRecruitingDshTools(host, fallback)
      const promptTool = tools.find((t) => t.name === 'recruit_job_prompt_get')!
      const signal = new AbortController().signal

      // 1. Single query (platform='boss')
      const singleOut = (await promptTool.execute(
        { platform: 'boss', jobTitle: '低温制冷工程师' },
        { callId: 'c1', name: 'recruit_job_prompt_get', arguments: {}, signal }
      )) as {
        matched: { platformKeywords?: Record<string, string[]>; version?: number; calibrationStatus?: string }
        items: Array<{ platformKeywords?: Record<string, string[]>; prompt: string }>
      }
      expect(singleOut.matched.platformKeywords).toEqual({ boss: ['稀释制冷', '极低温'] })
      expect(singleOut.matched.version).toBe(1)
      expect(singleOut.matched.calibrationStatus).toBe('calibrated')

      // 2. List mode with platform='boss' (NO jobId / jobTitle!) -> STILL retains platformKeywords & assembled prompt!
      const listBossOut = (await promptTool.execute(
        { platform: 'boss' },
        { callId: 'c2', name: 'recruit_job_prompt_get', arguments: {}, signal }
      )) as {
        items: Array<{ platformKeywords?: Record<string, string[]>; prompt: string }>
      }
      expect(listBossOut.items).toHaveLength(1)
      expect(listBossOut.items[0]?.platformKeywords).toEqual({ boss: ['稀释制冷', '极低温'] })
      expect(listBossOut.items[0]?.prompt).toContain('稀释制冷')

      // 3. platform='all' mode -> retains complete multi-platform platformKeywords map & renders it!
      const listAllOut = (await promptTool.execute(
        { platform: 'all' },
        { callId: 'c3', name: 'recruit_job_prompt_get', arguments: {}, signal }
      )) as {
        items: Array<{ platformKeywords?: Record<string, string[]> }>
      }
      expect(listAllOut.items[0]?.platformKeywords).toEqual({
        boss: ['稀释制冷', '极低温'],
        zhilian: ['稀释制冷', 'GM制冷机']
      })
      const renderedAll = promptTool.output.render({ platform: 'all' }, listAllOut)[0]?.text ?? ''
      expect(renderedAll).toContain('平台检索关键词')
      expect(renderedAll).toContain('GM制冷机')

      // 4. recruit_channel_jobs projects version, calibrationStatus, and platformKeywords
      const jobsTool = tools.find((t) => t.name === 'recruit_channel_jobs')!
      const jobsRaw = await jobsTool.execute(
        { platform: 'boss' },
        { callId: 'c4', name: 'recruit_channel_jobs', arguments: {}, signal }
      )
      const jobsRendered = jobsTool.output.render({ platform: 'boss' }, jobsRaw)[0]?.text ?? ''
      expect(jobsRendered).toContain('"jobPromptVersion":1')
      expect(jobsRendered).toContain('"jobPromptCalibrationStatus":"calibrated"')
      expect(jobsRendered).toContain('稀释制冷')

      // 5. recruit_channel_recommend attaches version, calibrationStatus, platformKeywords on jobPrompt
      const recTool = tools.find((t) => t.name === 'recruit_channel_recommend')!
      const recRaw = (await recTool.execute(
        { platform: 'boss', jobId: 'B-88', extraInput: { jobTitle: '低温制冷工程师' } },
        { callId: 'c5', name: 'recruit_channel_recommend', arguments: {}, signal }
      )) as {
        data: {
          jobPrompt: {
            version?: number
            calibrationStatus?: string
            platformKeywords?: Record<string, string[]>
          }
        }
      }
      expect(recRaw.data.jobPrompt.version).toBe(1)
      expect(recRaw.data.jobPrompt.calibrationStatus).toBe('calibrated')
      expect(recRaw.data.jobPrompt.platformKeywords).toEqual({ boss: ['稀释制冷', '极低温'] })
    } finally {
      host.dispose()
    }
  })

  it('T-510-04: slot-2 dedicated Bot calling recruit_job_prompt_get without account auto-locks to slot-2 via sessionId and denies cross-account/cross-platform', async () => {
    const tmp = await makeTempDir('t510-04-')
    const hrWorkspace = path.join(tmp, 'workspace')
    const stateRoot = path.join(tmp, 'state')
    const { dshHome, botsJsonPath } = await seedBotsJson(tmp, [
      { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-boss', name: 'BOSS主号', handle: 'boss', role: 'bot', team: 'team', sessionId: 'sess-boss-main' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      sleep: async () => undefined,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
      commissionOptions: { dshHome },
      botVisibilityOptions: { botsJsonPath },
      accountBotOptions: { dshHome, botsJsonPath }
    })

    try {
      await host.configStore.addChannelAccountSlot('boss', { label: '梦晴' })
      host.coordinator.syncConfiguredAccountSlots(await host.configStore.listAllAccountSlots())

      const prov = await host.accountBotService.provisionBotForAccount({
        platform: 'boss',
        accountId: 'slot-2'
      })
      const diskDoc = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        version: number
        bots: Array<Record<string, unknown>>
      }
      const subBot = diskDoc.bots.find((b) => b.handle === prov.bot.handle)!
      subBot.sessionId = 'sess-boss-slot2'
      await fs.writeFile(botsJsonPath, `${JSON.stringify(diskDoc, null, 2)}\n`, 'utf8')
      host.commissionRuntimeManager.getDomainResolver().invalidate()

      await host.jobPromptStore.upsert({
        jobKey: 'boss:job-main',
        platform: 'boss',
        accountId: 'default',
        jobId: 'job-main',
        jobTitle: '供应链计划工程师',
        prompt: '【主号口径】仅看半导体物料计划',
        platformKeywords: { boss: ['半导体PMC'] }
      })
      await host.jobPromptStore.upsert({
        jobKey: 'boss@slot-2:job-sub2',
        platform: 'boss',
        accountId: 'slot-2',
        jobId: 'job-sub2',
        jobTitle: '供应链计划工程师',
        prompt: '【副号 slot-2 口径】专注精密仪器整机排产与交付',
        platformKeywords: { boss: ['仪器排产', '整机PMC'] }
      })

      const fallback = createFallbackDshToolsModule()
      const tools = createRecruitingDshTools(host, fallback)
      const promptTool = tools.find((t) => t.name === 'recruit_job_prompt_get')!
      const signal = new AbortController().signal

      // 1. slot-2 dedicated bot calls recruit_job_prompt_get OMITTING `account` (and even omitting `platform`)
      const slot2Res = (await promptTool.execute(
        { jobTitle: '供应链计划工程师' },
        {
          callId: 'c-slot2-1',
          name: 'recruit_job_prompt_get',
          arguments: {},
          sessionId: 'sess-boss-slot2',
          signal
        } as unknown as Parameters<typeof promptTool.execute>[1]
      )) as {
        matched: { jobKey: string; prompt: string; platformKeywords?: Record<string, string[]> }
        items: Array<{ jobKey: string; accountId?: string | null }>
      }
      expect(slot2Res.matched.jobKey).toBe('boss@slot-2:job-sub2')
      expect(slot2Res.matched.prompt).toContain('副号 slot-2 口径')
      expect(slot2Res.matched.prompt).not.toContain('主号口径')
      expect(slot2Res.matched.platformKeywords).toEqual({ boss: ['仪器排产', '整机PMC'] })
      expect(slot2Res.items.every((i) => i.jobKey !== 'boss:job-main')).toBe(true)

      // 2. slot-2 dedicated bot trying to pass account="default" -> HARD DENY BOT_ACCOUNT_SCOPE_VIOLATION
      await expect(
        promptTool.execute(
          { platform: 'boss', account: 'default', jobTitle: '供应链计划工程师' },
          {
            callId: 'c-slot2-2',
            name: 'recruit_job_prompt_get',
            arguments: {},
            sessionId: 'sess-boss-slot2',
            signal
          } as unknown as Parameters<typeof promptTool.execute>[1]
        )
      ).rejects.toMatchObject({ code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE })

      // 3. slot-2 dedicated bot trying to pass platform="zhilian" -> HARD DENY BOT_ACCOUNT_SCOPE_VIOLATION
      await expect(
        promptTool.execute(
          { platform: 'zhilian', jobTitle: '供应链计划工程师' },
          {
            callId: 'c-slot2-3',
            name: 'recruit_job_prompt_get',
            arguments: {},
            sessionId: 'sess-boss-slot2',
            signal
          } as unknown as Parameters<typeof promptTool.execute>[1]
        )
      ).rejects.toMatchObject({ code: BOT_ACCOUNT_SCOPE_VIOLATION_CODE })

      // 4. @zp dispatcher without account still sees both slots
      const zpRes = (await promptTool.execute(
        { platform: 'boss' },
        {
          callId: 'c-zp-1',
          name: 'recruit_job_prompt_get',
          arguments: {},
          sessionId: 'sess-zp',
          signal
        } as unknown as Parameters<typeof promptTool.execute>[1]
      )) as { items: Array<{ jobKey: string }> }
      expect(zpRes.items.map((i) => i.jobKey).sort()).toEqual([
        'boss:job-main',
        'boss@slot-2:job-sub2'
      ])
    } finally {
      host.dispose()
    }
  })

  it('T-510-05: pre-search engine injection (agent/created & turn/start) honors budget cap, updates live, strictly excludes @xs & [DINGTALK_HM_SESSION], and keeps 59/59 tools', async () => {
    // 1. SOP V3 line count & tokens
    const sopLines = RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n')
    expect(sopLines.length).toBeLessThanOrEqual(10)
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('校准台最新界定')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('platformKeywords')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('唯一真源')
    expect(RECRUITING_SCHEDULED_ROUND_SOP_V3).toContain('recommendedHistoryChecks')
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)

    // 2. Budget cap test on 15 huge prompts (each 3,000 chars)
    const hugeEntries = Array.from({ length: 15 }, (_, idx) => ({
      jobKey: `all:title:job-${idx}`,
      platform: 'all' as const,
      accountId: null,
      accountLabel: null,
      accountName: null,
      jobId: `J-${idx}`,
      jobTitle: `测试高阶岗位-${idx + 1}`,
      prompt: `核心硬门槛与正反例详情${idx + 1}：`.repeat(180),
      version: idx + 1,
      calibrationStatus: 'calibrated' as const,
      updatedAt: '2026-12-21T02:00:00.000Z',
      platformKeywords: { zhilian: ['低温', '超导', '核磁', 'STM32'] },
      zhilianSearchKeywords: ['低温', '超导', '核磁', 'STM32'],
      activePlatforms: ['zhilian' as const]
    }))
    const bounded = buildCalibrationTruthSection({
      entries: hugeEntries,
      targetPlatform: 'zhilian',
      disabledPlatforms: []
    })
    expect(bounded).toBeTruthy()
    expect(bounded!.length).toBeLessThanOrEqual(CALIBRATION_TRUTH_MAX_CHARS)
    expect(bounded!).toContain('低温、超导、核磁、STM32')
    expect(bounded!).toContain('recruit_job_prompt_get')

    // 3. Cordis plugin per-agent mounting + live turn/start refresh + @xs & [DINGTALK_HM_SESSION] 0-byte isolation
    const tmpRoot = await makeTempDir('t510-05-agents-')
    const hrWorkspace = path.join(tmpRoot, 'wb')
    const { dshHome, botsJsonPath } = await seedBotsJson(tmpRoot, [
      { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp' },
      { id: 'bot-zl', handle: 'zhilian', name: '智联专员', role: 'bot', sessionId: 'sess-zl' },
      { id: 'bot-bs', handle: 'beisen', name: '北森专员', role: 'bot', sessionId: 'sess-bs' },
      {
        id: 'bot-xs',
        handle: 'xs',
        name: '销售提成专员',
        role: 'bot',
        sessionId: 'sess-xs',
        tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
      }
    ])

    // Seed initial job-prompts.json before applyHostPlugin
    const preCfg = new ConfigStore({ hrWorkspace })
    const preStore = new JobPromptStore({ configStore: preCfg })
    await preStore.upsert({
      jobKey: 'all:title:cnc',
      platform: 'all',
      jobId: null,
      jobTitle: '数控车床技术员',
      prompt: '初始 v1：要求精通斜导轨车削中心。',
      platformKeywords: { zhilian: ['车削中心', '发那科'] },
      calibrationStatus: 'calibrated'
    })

    interface RecordedSection {
      name: string
      order: number
      text: string
      disposed: boolean
    }
    const makeStore = () => {
      const entries: RecordedSection[] = []
      const svc: DshSystemPromptServiceLike = {
        section: (sec) => {
          const entry: RecordedSection = {
            name: sec.name,
            order: sec.order,
            text: sec.text,
            disposed: false
          }
          entries.push(entry)
          return () => {
            entry.disposed = true
          }
        }
      }
      return {
        svc,
        active: () => entries.filter((e) => !e.disposed),
        byName: (name: string) => [...entries].reverse().find((e) => !e.disposed && e.name === name),
        countByName: (name: string) => entries.filter((e) => e.name === name).length
      }
    }

    const zpStore = makeStore()
    const zlStore = makeStore()
    const bsStore = makeStore()
    const xsStore = makeStore()
    const hmStore = makeStore()

    const mockAgents = [
      { id: 'sess-zp', session: { id: 'sess-zp' }, ctx: { systemPrompt: zpStore.svc } },
      { id: 'sess-zl', session: { id: 'sess-zl' }, ctx: { systemPrompt: zlStore.svc } },
      { id: 'sess-bs', session: { id: 'sess-bs' }, ctx: { systemPrompt: bsStore.svc } },
      { id: 'sess-xs', session: { id: 'sess-xs' }, ctx: { systemPrompt: xsStore.svc } },
      {
        id: 'sess-hm',
        session: { id: 'sess-hm', title: '[DINGTALK_HM_SESSION] 来源：钉钉单聊 面试官会话' },
        ctx: { systemPrompt: hmStore.svc }
      }
    ]

    const eventHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []
    const ctx: DshCordisContext = {
      tools: { register: () => () => undefined, guard: () => () => undefined },
      agents: { list: () => mockAgents } as unknown as DshCordisContext['agents'],
      on: (event, listener) => {
        const list = eventHandlers.get(event) ?? []
        list.push(listener)
        eventHandlers.set(event, list)
        return () => undefined
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => d?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('agents')) void cb(ctx)
      }
    }

    try {
      await applyHostPlugin(ctx, {
        hrWorkspace,
        skipStartupHydration: true,
        skipMobileBridge: true,
        dshToolsModule: createFallbackDshToolsModule(),
        commissionOptions: { homeDir: tmpRoot, dshHome },
        botVisibilityOptions: { botsJsonPath },
        accountBotOptions: { dshHome, botsJsonPath }
      })

      // @zp and @zhilian receive recruiting:calibration-truth (order 115) BEFORE any search!
      const zpTruth = zpStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)
      const zlTruth = zlStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)
      expect(zpTruth?.order).toBe(RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER)
      expect(zpTruth?.text).toContain('数控车床技术员')
      expect(zlTruth?.order).toBe(RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER)
      expect(zlTruth?.text).toContain('车削中心、发那科')
      expect(zlTruth?.text).toContain('v1')

      // @xs, [DINGTALK_HM_SESSION], and @beisen receive strictly 0 bytes!
      expect(xsStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)).toBeUndefined()
      expect(
        xsStore.active().some((s) => s.text.includes('校准台在招岗真源快照') || s.text.includes('数控车床技术员'))
      ).toBe(false)
      expect(hmStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)).toBeUndefined()
      expect(
        hmStore.active().some((s) => s.text.includes('校准台在招岗真源快照') || s.text.includes('数控车床技术员'))
      ).toBe(false)
      expect(bsStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)).toBeUndefined()

      // Verify @xs tools.deny stays 59/59 and buildRecruitingSystemPrompt excludes SOP V3 for @xs/HM
      const persistedBots = JSON.parse(await fs.readFile(botsJsonPath, 'utf8')) as {
        bots: Array<{ handle: string; tools?: { deny?: string[] } }>
      }
      const xsBot = persistedBots.bots.find((b) => b.handle === 'xs')
      expect(xsBot?.tools?.deny).toHaveLength(59)
      expect(buildRecruitingSystemPrompt(true, { isCommissionSession: true })).not.toContain(
        RECRUITING_SCHEDULED_ROUND_SOP_V3
      )
      expect(buildRecruitingSystemPrompt(true, { isCommissionSession: true })).not.toContain(
        '引擎动态定时寻聘规范'
      )

      // Trigger turn/start with NO disk change -> zero section churn (cache friendly)
      const initialZlCount = zlStore.countByName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)
      for (const h of eventHandlers.get('session/event') ?? []) {
        h({ id: 'sess-zl' }, { type: 'turn/start', turnId: 't-1' })
      }
      expect(zlStore.countByName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)).toBe(initialZlCount)

      // Simulate external write to job-prompts.json (v2 with new keyword) -> turn/start picks it up immediately!
      await new Promise((r) => setTimeout(r, 15))
      await preStore.upsert({
        jobKey: 'all:title:cnc',
        platform: 'all',
        jobId: null,
        jobTitle: '数控车床技术员',
        prompt: '更新 v2：新增马扎克系统优先要求。',
        platformKeywords: { zhilian: ['马扎克', '刀塔车'] },
        calibrationStatus: 'calibrated'
      })
      for (const h of eventHandlers.get('session/event') ?? []) {
        h({ id: 'sess-zl' }, { type: 'turn/start', turnId: 't-2' })
      }
      const zlTruthV2 = zlStore.byName(RECRUITING_CALIBRATION_TRUTH_SECTION_NAME)
      expect(zlTruthV2?.text).toContain('v2')
      expect(zlTruthV2?.text).toContain('马扎克、刀塔车')
    } finally {
      for (const d of disposers) d()
    }
  })

  it('T-510-06: recruit_channel_search without top-level jobId attaches jobPrompt + calibrationKeywordNotice on keyword drift + Zhilian single-short-keyword UI validation & non-destructive read expansion', async () => {
    // 1. Zhilian keyword audit & read-time non-destructive expansion
    const audit = inspectZhilianKeywords([
      '数控车床技术员 斜轨 编程',
      '立加/五轴/海德汉',
      'C/C++',
      '27届硕士 嵌入式软件 工程师'
    ])
    expect(audit.hasIssues).toBe(true)
    expect(audit.cleanedKeywords).toEqual([
      '数控车床技术员',
      '斜轨',
      '编程',
      '立加',
      '五轴',
      '海德汉',
      'C/C++',
      '嵌入式软件'
    ])

    // 2. UI CalibrationDiffDrawer shows inline warning + one-click clean button ONLY for Zhilian (never BOSS)
    const sampleRecord: JobPromptRecord = {
      jobKey: 'all:title:cnc',
      platform: 'all',
      jobId: null,
      jobTitle: '数控车床技术员',
      prompt: '精通斜导轨数控车床编程',
      updatedAt: '2026-12-21T00:00:00.000Z',
      platformKeywords: {
        boss: ['数控车床 斜轨 编程'],
        zhilian: ['数控车床技术员 斜轨 编程']
      },
      calibrationStatus: 'calibrated',
      version: 1
    }
    const html = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        isDemoMode: false,
        items: [sampleRecord],
        availableJobs: [],
        feedbackItems: [],
        metrics: {
          total: 0,
          calibratedCount: 0,
          alignedCount: 0,
          falsePositiveCount: 0,
          falseNegativeCount: 0,
          mismatchCount: 0,
          agreementRate: null
        },
        syncingLive: false,
        liveSyncError: null,
        onSyncLiveJobs: async () => undefined,
        onSavePrompt: async () => sampleRecord,
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('数控车床技术员')
    expect(html).toContain('data-testid="zhilian-keywords-warning"')
    expect(html).toContain('data-testid="zhilian-keywords-clean-btn"')
    expect(html).toContain('一键拆分为 3 个单短词')
    // BOSS multi-word keywords remain completely untouched (only 1 warning rendered, strictly for Zhilian)
    expect(html.match(/data-testid="zhilian-keywords-warning"/g)).toHaveLength(1)

    // 3. Non-destructive read expansion on legacy 12-11 file (0 bytes disk change!)
    const dir = await makeTempDir('t510-06-')
    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[1] === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ uid: 'zl-1', candidateRef: 'zl-ref-1', name: '候选人乙' }]
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor,
      sleep: async () => undefined
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'Chrome/134',
        cookies: [
          { name: 'at', value: 'zl-ck-at', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'zl-ck-rt', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await host.jobPromptStore.upsert({
        jobKey: 'all:title:cnc',
        platform: 'all',
        jobId: null,
        jobTitle: '数控车床技术员',
        prompt: '精通斜导轨车削中心独立编程',
        platformKeywords: {
          boss: ['斜导轨 车削中心'],
          zhilian: ['数控车床技术员 斜轨 编程', '发那科 马扎克']
        },
        calibrationStatus: 'calibrated'
      })
      const beforeDiskRaw = await fs.readFile(host.jobPromptStore.getFilePath(), 'utf8')

      // Read-time expansion yields atomic short tokens while leaving disk file untouched
      const expandedRead = expandZhilianKeywordsForRead(['数控车床技术员 斜轨 编程', '发那科 马扎克'])
      expect(expandedRead.expandedFromLegacyMultiWord).toBe(true)
      expect(expandedRead.keywords).toEqual(['数控车床技术员', '斜轨', '编程', '发那科', '马扎克'])

      const fallback = createFallbackDshToolsModule()
      const tools = createRecruitingDshTools(host, fallback)
      const searchTool = tools.find((t) => t.name === 'recruit_channel_search')!
      const signal = new AbortController().signal

      // Search OMITTING top-level jobId (only input.jobTitle) with diverged keyword -> attaches jobPrompt + calibrationKeywordNotice!
      const divergedOut = (await searchTool.execute(
        {
          platform: 'zhilian',
          keyword: '普车学徒',
          input: { jobTitle: '数控车床技术员' }
        },
        { callId: 'c-s1', name: 'recruit_channel_search', arguments: {}, signal }
      )) as {
        ok: boolean
        data: {
          jobPrompt?: { hasPrompt: boolean; version?: number; zhilianSearchKeywords?: string[] }
          calibrationKeywordNotice?: { matched: boolean; configuredKeywords: string[]; messageZh: string }
        }
      }
      expect(divergedOut.ok).toBe(true)
      expect(divergedOut.data.jobPrompt?.hasPrompt).toBe(true)
      expect(divergedOut.data.jobPrompt?.version).toBe(1)
      expect(divergedOut.data.jobPrompt?.zhilianSearchKeywords).toContain('发那科')
      expect(divergedOut.data.calibrationKeywordNotice?.matched).toBe(false)
      expect(divergedOut.data.calibrationKeywordNotice?.configuredKeywords).toContain('发那科')

      const rendered = searchTool.output.render({ platform: 'zhilian' }, divergedOut)[0]?.text ?? ''
      expect(rendered).toContain('【校准台词表提示】')

      // Search WITH matching expanded keyword ('发那科') -> NO unnecessary calibrationKeywordNotice
      const matchedOut = (await searchTool.execute(
        {
          platform: 'zhilian',
          keyword: '发那科',
          input: { jobTitle: '数控车床技术员' }
        },
        { callId: 'c-s2', name: 'recruit_channel_search', arguments: {}, signal }
      )) as {
        data: { calibrationKeywordNotice?: unknown }
      }
      expect(matchedOut.data.calibrationKeywordNotice).toBeUndefined()

      // Disk job-prompts.json MUST remain byte-for-byte unchanged (non-destructive!)
      const afterDiskRaw = await fs.readFile(host.jobPromptStore.getFilePath(), 'utf8')
      expect(afterDiskRaw).toBe(beforeDiskRaw)
    } finally {
      host.dispose()
    }
  })

  it('T-510-07: recruit_round_save_review persists jobPromptKey/jobPromptVersion/jobPromptUpdatedAt while legacy rounds stay 100% schema-compatible', async () => {
    const dir = await makeTempDir('t510-07-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
      sleep: async () => undefined
    })

    try {
      const savedV1 = await host.jobPromptStore.upsert({
        jobKey: 'all:title:fpga',
        platform: 'all',
        jobId: null,
        jobTitle: 'FPGA研发工程师',
        prompt: 'v1：要求熟悉 Xilinx Kintex-7。',
        calibrationStatus: 'calibrating'
      })
      const savedV2 = await host.jobPromptStore.upsert({
        jobKey: 'all:title:fpga',
        platform: 'all',
        jobId: null,
        jobTitle: 'FPGA研发工程师',
        prompt: 'v2：要求熟悉 Xilinx UltraScale+ 高速采集与时序收敛。',
        calibrationStatus: 'calibrated'
      })
      expect(savedV1.version).toBe(1)
      expect(savedV2.version).toBe(2)

      const res = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
        roundId: 'boss-fpga-20261221',
        platform: 'boss',
        jobContext: {
          key: 'boss-fpga-1',
          title: 'FPGA研发工程师',
          requirements: '高速采集'
        },
        candidates: [
          {
            uid: 'boss-cand-1',
            name: '候选人丙',
            decision: 'recommend',
            score: 88,
            summary: '5年 UltraScale+ 高速采集卡开发经验',
            evidence: [],
            gaps: [],
            draftReason: '高度匹配'
          }
        ]
      })) as {
        ok: boolean
        round: {
          jobContext: {
            jobPromptKey?: string
            jobPromptVersion?: number
            jobPromptUpdatedAt?: string
            jobPromptCalibrationStatus?: string
          }
        }
      }

      expect(res.ok).toBe(true)
      expect(res.round.jobContext.jobPromptKey).toBe('all:title:fpga')
      expect(res.round.jobContext.jobPromptVersion).toBe(2)
      expect(res.round.jobContext.jobPromptUpdatedAt).toBe(savedV2.updatedAt)
      expect(res.round.jobContext.jobPromptCalibrationStatus).toBe('calibrated')

      // TalentPoolEvaluationRecord also retains jobPromptVersion for candidate-level auditing
      const detail = await host.talentPoolStore.getTalentPoolCandidate('boss-cand-1', 'boss')
      expect(detail?.profile.evaluations[0]?.jobPromptVersion).toBe(2)
      expect(detail?.profile.evaluations[0]?.jobPromptKey).toBe('all:title:fpga')
      expect(detail?.profile.evaluations[0]?.jobPromptUpdatedAt).toBe(savedV2.updatedAt)

      // Backward compatibility: legacy review round JSON without jobPrompt* fields parses cleanly
      const legacyParsed = reviewRoundFileSchema.parse({
        schemaVersion: 1,
        platform: 'boss',
        roundId: 'legacy-round-20261201',
        jobContext: { key: 'old-1', title: '老岗位' },
        updatedAt: '2026-12-01T00:00:00.000Z',
        candidates: []
      })
      expect(legacyParsed.jobContext.jobPromptVersion).toBeUndefined()
    } finally {
      host.dispose()
    }
  })
})

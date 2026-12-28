import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import type { BeisenCallResult, BeisenWorkflowService } from '../src/host/services/beisen-service.js'
import { assessJobPromptQuality } from '../src/host/services/calibration-truth-gate.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { LiveJobDescriptionService } from '../src/host/services/live-job-description-service.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'
import type { JobPromptGenerateResponse } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function seedMockCliWorkspace(root: string): Promise<string> {
  const skillsDir = path.join(root, 'mock-skills')
  for (const p of ['boss', 'zhilian', 'liepin', '51job']) {
    const binPath = path.join(skillsDir, 'packages', p, 'bin', `recruit-${p}.mjs`)
    await fs.mkdir(path.dirname(binPath), { recursive: true })
    await fs.writeFile(binPath, '#!/usr/bin/env node\nconsole.log("{}")\n', 'utf8')
  }
  return skillsDir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('POST /api/recruiting/job-prompts/generate live-JD auto-drafting & graceful degradation', () => {
  it('auto-fetches a single best live channel JD (boss > zhilian > liepin > 51job) when extraHint is empty and passes Item #803 completeness', async () => {
    const dir = await makeTempDir('gen-live-jd-http-')
    const skillsDir = await seedMockCliWorkspace(dir)
    const calledPlatforms: string[] = []

    const executor: CommandExecutor = async (req) => {
      const bin = path.basename(req.args[0] ?? '')
      calledPlatforms.push(`${bin}:${req.args.slice(1, 3).join(' ')}`)
      if (bin === 'recruit-boss.mjs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'succeeded',
            data: {
              ok: true,
              jobId: 'boss-j-1',
              description: {
                title: '真空机械工程师',
                description:
                  '岗位职责：1. 负责高真空腔体、密封组件与精密机械机构设计；2. 主导装配调试与量产转产。任职要求：机械设计相关本科及以上，3年以上精密设备研发经验，熟练使用 SolidWorks 与 ANSYS。',
                lowSalary: 18,
                highSalary: 30,
                salaryMonth: 14,
                degree: '203',
                experience: '105'
              }
            }
          }),
          stderr: '',
          timedOut: false
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ status: 'succeeded', data: {} }), stderr: '', timedOut: false }
    }

    let capturedUserPrompt = ''
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: path.join(dir, 'state'),
      defaultRecruitingSkillsPath: skillsDir,
      cliExecutor: executor,
      jobPromptCustomGenerator: async (ctx) => {
        capturedUserPrompt = ctx.userPrompt
        // Intentionally return a short draft missing exclusions to verify Item #803 safety net!
        return {
          prompt: '1. 核心聚焦方向：高真空腔体与精密机械机构设计，熟练使用 SolidWorks 与 ANSYS，具备 3 年以上精密设备量产研发经验。',
          provider: 'mock-provider',
          model: 'mock-model'
        }
      }
    })

    try {
      const origGetStatus = host.coordinator.getStatus.bind(host.coordinator)
      vi.spyOn(host.coordinator, 'getStatus').mockImplementation((target, accId) => ({
        ...origGetStatus(target, accId),
        state: 'human_gui',
        lockMode: null,
        workspaceWarning: null
      }))
      // Seed same active job across BOSS, Zhilian, and 51job
      await host.jobPromptStore.reconcileLiveJobs(
        'boss',
        [{ platform: 'boss', jobId: 'boss-j-1', jobTitle: '真空机械工程师' }],
        { accountId: 'default' }
      )
      await host.jobPromptStore.reconcileLiveJobs(
        'zhilian',
        [{ platform: 'zhilian', jobId: 'zl-j-1', jobTitle: '真空机械工程师' }],
        { accountId: 'default' }
      )
      await host.jobPromptStore.reconcileLiveJobs(
        '51job',
        [{ platform: '51job', jobId: 'j51-1', jobTitle: '真空机械工程师' }],
        { accountId: 'default' }
      )

      // Simulate CalibrationDiffDrawer default call (platform='all', no jobId, empty extraHint & currentPrompt)
      const res = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/generate',
        body: {
          jobTitle: '真空机械工程师',
          platform: 'all',
          currentPrompt: '',
          extraHint: ''
        }
      })

      expect(res.status).toBe(200)
      const body = res.body as { ok: boolean; data: JobPromptGenerateResponse }
      expect(body.ok).toBe(true)
      // Strictly picked AT MOST ONE primary channel (BOSS), never fanned out across all platforms!
      expect(calledPlatforms).toEqual(['recruit-boss.mjs:job description'])
      expect(capturedUserPrompt).toContain('高真空腔体')
      expect(capturedUserPrompt).toContain('18K-30K·14薪')
      expect(body.data.jdSource?.applied).toBe(true)
      expect(body.data.jdSource?.source).toBe('channel_live')
      expect(body.data.jdSource?.platform).toBe('boss')
      expect(body.data.jdSource?.summaryZh).toContain('BOSS直聘')

      // Safety net ensures Item #803 baseline completeness (>=200 chars + core + exclusions)
      const quality = assessJobPromptQuality(body.data.prompt)
      expect(quality.isComplete).toBe(true)
      expect(quality.effectiveCharCount).toBeGreaterThanOrEqual(200)
      expect(quality.hasCoreRequirements).toBe(true)
      expect(quality.hasExclusionCriteria).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('prefers fresh local cached JD over uncached higher-priority platform (0 network calls) and honors explicit accountId + jobId', async () => {
    const dir = await makeTempDir('gen-live-jd-cache-prio-')
    const skillsDir = await seedMockCliWorkspace(dir)
    const calledArgs: string[] = []

    const executor: CommandExecutor = async (req) => {
      calledArgs.push(`${path.basename(req.args[0] ?? '')}:${req.args.slice(1).join(' ')}`)
      if (path.basename(req.args[0] ?? '') === 'recruit-zhilian.mjs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'succeeded',
            data: {
              response: {
                data: {
                  detail: '负责工业软件 C++ Qt 桌面端研发与高性能图形渲染，要求 3 年以上 C++ 开发经验。',
                  compoundJob: { jobNumber: 'ZL-QT-1', jobTitle: 'C++桌面研发工程师', education: 4, minYears: 305 },
                  addressList: [{ cityName: '合肥' }]
                }
              }
            }
          }),
          stderr: '',
          timedOut: false
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'succeeded',
          data: {
            description: {
              title: 'C++桌面研发工程师',
              description: 'BOSS 二号账号专属在招 JD：负责仪器控制软件跨平台框架开发与性能优化。',
              degree: '203',
              experience: '105'
            }
          }
        }),
        stderr: '',
        timedOut: false
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: path.join(dir, 'state'),
      defaultRecruitingSkillsPath: skillsDir,
      cliExecutor: executor,
      jobPromptCustomGenerator: async (ctx) => ({
        prompt: `${ctx.userPrompt}\n明确排除项：排除纯前端无 C++ 工程经验候选人。`.slice(0, 600),
        provider: 'mock',
        model: 'mock-fast'
      })
    })

    try {
      const origGetStatus = host.coordinator.getStatus.bind(host.coordinator)
      vi.spyOn(host.coordinator, 'getStatus').mockImplementation((target, accId) => ({
        ...origGetStatus(target, accId),
        state: 'human_gui',
        lockMode: null,
        workspaceWarning: null
      }))
      await host.jobPromptStore.reconcileLiveJobs(
        'boss',
        [{ platform: 'boss', jobId: 'boss-qt-1', jobTitle: 'C++桌面研发工程师' }],
        { accountId: 'default' }
      )
      await host.jobPromptStore.reconcileLiveJobs(
        'zhilian',
        [{ platform: 'zhilian', jobId: 'ZL-QT-1', jobTitle: 'C++桌面研发工程师' }],
        { accountId: 'default' }
      )

      // Warm up Zhilian cache first
      const warmed = await host.liveJobDescriptionService.getSingleJobDescription({
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-QT-1'
      })
      expect(warmed.descriptionAvailable).toBe(true)
      expect(calledArgs).toHaveLength(1)

      // Now call generate with platform='all' -> MUST pick cached Zhilian with 0 extra network calls!
      const resCached = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/generate',
        body: { jobTitle: 'C++桌面研发工程师', platform: 'all' }
      })
      expect(resCached.status).toBe(200)
      const dataCached = (resCached.body as { data: JobPromptGenerateResponse }).data
      expect(dataCached.jdSource?.applied).toBe(true)
      expect(dataCached.jdSource?.platform).toBe('zhilian')
      expect(dataCached.jdSource?.cached).toBe(true)
      expect(calledArgs).toHaveLength(1)

      // Explicit scoped passthrough (Plan A+ desktop drawer sends jobId + accountId)
      const resScoped = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/job-prompts/generate',
        body: {
          jobTitle: 'C++桌面研发工程师',
          platform: 'boss',
          accountId: 'default',
          jobId: 'boss-qt-1'
        }
      })
      expect(resScoped.status).toBe(200)
      const dataScoped = (resScoped.body as { data: JobPromptGenerateResponse }).data
      expect(dataScoped.jdSource?.applied).toBe(true)
      expect(dataScoped.jdSource?.platform).toBe('boss')
      expect(dataScoped.jdSource?.jobId).toBe('boss-qt-1')
      expect(calledArgs).toHaveLength(2)
    } finally {
      host.dispose()
    }
  })

  it('gracefully degrades when platform is logged_out or 51job, and applies Beisen fallback ONLY for internal tenants', async () => {
    const dir = await makeTempDir('gen-live-jd-degrade-')

    // 1. External tenant with logged-out BOSS & 51job -> still generates 200 OK with jdSource.applied=false and 0 Beisen calls
    const extConfig = new ConfigStore({
      hrWorkspace: path.join(dir, 'ext-ws'),
      platformStateRoot: path.join(dir, 'ext-state')
    })
    await extConfig.updateConfig({ zhiyuOrigin: 'https://hr.external-demo.example' })
    const extPromptStore = new JobPromptStore({ configStore: extConfig })
    await extPromptStore.reconcileLiveJobs(
      '51job',
      [{ platform: '51job', jobId: 'J51-ONLY', jobTitle: '算法工程师' }],
      { accountId: 'default' }
    )
    const extBeisenSpy = vi.fn(async (): Promise<BeisenCallResult> => ({
      ok: true,
      mode: 'read',
      action: 'GetJobList',
      name: '获取职位列表',
      workflow: 'demand',
      method: 'POST',
      url: 'https://openapi.italent.cn/RecruitV6/api/v1/Job/GetJobList',
      status: 200,
      checkedAt: new Date().toISOString(),
      data: [{ jobId: 'bs-alg', jobName: '算法工程师', duty: '点云算法', require: '硕士' }]
    }))
    const extJdSvc = new LiveJobDescriptionService({
      configStore: extConfig,
      jobPromptStore: extPromptStore,
      beisenService: { callAction: extBeisenSpy } as unknown as BeisenWorkflowService
    })
    const extGenerator = new JobPromptGenerator({
      liveJobDescriptionService: extJdSvc,
      customGenerator: async () => ({
        prompt: '1. 核心要求：算法研发工程师基础筛选草稿，请补充具体方向。\n4. 排除项：排除无算法工程落地经验者。',
        provider: 'mock',
        model: 'mock-v1'
      })
    })
    const extOut = await extGenerator.generate({
      jobTitle: '算法工程师',
      platform: '51job',
      jobId: 'J51-ONLY'
    })
    expect(extOut.prompt).toContain('算法研发工程师')
    expect(extOut.jdSource?.applied).toBe(false)
    expect(extOut.jdSource?.source).toBe('none')
    expect(extOut.jdSource?.fallbackReason).toContain('前程无忧')
    expect(extBeisenSpy).toHaveBeenCalledTimes(0)

    // 2. Internal tenant on 51job-only job falls back seamlessly to unique Beisen job JD
    const intConfig = new ConfigStore({
      hrWorkspace: path.join(dir, 'int-ws'),
      platformStateRoot: path.join(dir, 'int-state')
    })
    await intConfig.updateConfig({ enableBeisenSync: true })
    const intPromptStore = new JobPromptStore({ configStore: intConfig })
    await intPromptStore.reconcileLiveJobs(
      '51job',
      [{ platform: '51job', jobId: 'J51-ONLY', jobTitle: '算法工程师' }],
      { accountId: 'default' }
    )
    const intJdSvc = new LiveJobDescriptionService({
      configStore: intConfig,
      jobPromptStore: intPromptStore,
      beisenService: { callAction: extBeisenSpy } as unknown as BeisenWorkflowService
    })
    const intGenerator = new JobPromptGenerator({
      liveJobDescriptionService: intJdSvc,
      customGenerator: async (ctx) => ({
        prompt: `1. 核心硬门槛：${ctx.userPrompt.includes('点云算法') ? '具备点云处理与三维重建算法研发能力，硕士及以上学历' : '通用算法'}。\n2. 检索短词：点云、SLAM、三维重建。\n3. 加分项：仪器视觉测量项目交付经验。\n4. 明确排除项：排除纯调包无算法推导与工程落地经验者，请 HR 补充排除公司名单。`,
        provider: 'mock',
        model: 'mock-v1'
      })
    })
    const intOut = await intGenerator.generate({
      jobTitle: '算法工程师',
      platform: '51job',
      jobId: 'J51-ONLY'
    })
    expect(intOut.jdSource?.applied).toBe(true)
    expect(intOut.jdSource?.source).toBe('beisen_fallback')
    expect(intOut.prompt).toContain('点云处理')
    expect(assessJobPromptQuality(intOut.prompt).isComplete).toBe(true)
    expect(extBeisenSpy).toHaveBeenCalledTimes(1)
  })
})

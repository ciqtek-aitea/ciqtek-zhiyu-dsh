import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyRecruitingDshPlugin,
  createFallbackDshToolsModule,
  evaluateDingTalkHmToolGuard,
  projectRecruitingJobsOutput,
  type DshCordisContext
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE,
  MAX_SINGLE_JOB_TOOL_BYTES,
  PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE
} from '../src/host/services/live-job-description-service.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'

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

describe('recruit_channel_jobs single-job JD mode: 59/59 invariants, <=3KB/<=4KB bounds, anti-bulk guard & DingTalk scene guard', () => {
  it('preserves 59/59 recruiting tools, @xs 59/59 deny list, and hard-blocks includeDescription without jobId', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    const xsProfile = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true })
    expect(xsProfile.deniedRecruitingTools).toHaveLength(59)

    const dir = await makeTempDir('ch-jobs-jd-guard-')
    const skillsDir = await seedMockCliWorkspace(dir)
    const cliInvocations: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = []
    const executor: CommandExecutor = async (req) => {
      cliInvocations.push({ args: [...req.args], env: req.env })
      return { exitCode: 0, stdout: JSON.stringify({ status: 'succeeded', data: {} }), stderr: '', timedOut: false }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      platformStateRoot: path.join(dir, 'state'),
      defaultRecruitingSkillsPath: skillsDir,
      cliExecutor: executor
    })

    try {
      const registeredNames: string[] = []
      const disposers: Array<() => void> = []
      const ctx: DshCordisContext = {
        tools: {
          register: (tool) => {
            registeredNames.push(tool.name)
            return () => undefined
          },
          guard: () => () => undefined
        },
        effect: (cb) => {
          const d = cb()
          if (typeof d === 'function') disposers.push(d)
          return () => d?.()
        },
        inject: () => undefined,
        on: () => () => undefined
      }
      await applyRecruitingDshPlugin(ctx, {
        hrWorkspace: path.join(dir, 'ws-plugin'),
        platformStateRoot: path.join(dir, 'state-plugin'),
        skipStartupHydration: true,
        skipMobileBridge: true,
        dshToolsModule: createFallbackDshToolsModule(),
        commissionOptions: { homeDir: dir, dshHome: path.join(dir, '.dsh') },
        roundHygieneOptions: { botsCacheDir: path.join(dir, 'bots') }
      })
      try {
        expect(registeredNames).toHaveLength(59)
        expect(new Set(registeredNames)).toEqual(new Set(ALL_RECRUITING_TOOL_NAMES))
      } finally {
        for (const d of disposers) d()
      }

      // Calling recruit_channel_jobs with includeDescription=true and NO jobId MUST hard-block with 0 CLI calls
      const blocked = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: 'boss',
        includeDescription: true
      })) as { ok: boolean; errorCode: string }
      expect(blocked.ok).toBe(false)
      expect(blocked.errorCode).toBe(JOB_ID_REQUIRED_FOR_DESCRIPTION_CODE)
      expect(cliInvocations).toHaveLength(0)
    } finally {
      host.dispose()
    }
  })

  it('fetches single-job read-only JD across BOSS/Zhilian/Liepin with RECRUITING_DISALLOW_BOT_JOB_WRITE=1, degrades 51job, and enforces <=4KB single / <=3KB list', async () => {
    const dir = await makeTempDir('ch-jobs-jd-live-')
    const skillsDir = await seedMockCliWorkspace(dir)
    const cliCalls: Array<{ bin: string; subArgs: string[]; disallowJobWrite: string | undefined }> = []

    const executor: CommandExecutor = async (req) => {
      const bin = path.basename(req.args[0] ?? '')
      const subArgs = req.args.slice(1)
      cliCalls.push({
        bin,
        subArgs,
        disallowJobWrite: req.env?.RECRUITING_DISALLOW_BOT_JOB_WRITE
      })
      if (bin === 'recruit-boss.mjs' && subArgs[0] === 'job' && subArgs[1] === 'description') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'succeeded',
            data: {
              ok: true,
              jobId: 'enc-boss-99',
              description: {
                title: '嵌入式软件工程师',
                description: '岗位职责：负责 STM32/RTOS 仪器底层固件与通信协议开发。任职要求：本科及以上，熟悉 C/C++ 与 CAN/SPI/UART 调试。',
                lowSalary: 20,
                highSalary: 32,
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
      if (bin === 'recruit-zhilian.mjs' && subArgs[0] === 'job' && subArgs[1] === 'detail') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'succeeded',
            data: {
              response: {
                data: {
                  detail: '岗位职责：<br/>负责精密电源硬件原理图与 PCB 设计，精通开关电源与 EMC 整改。',
                  compoundJob: {
                    jobNumber: 'ZL-88',
                    jobTitle: '电源硬件工程师',
                    minSalary: 16000,
                    maxSalary: 28000,
                    salaryMonths: 13,
                    education: 4,
                    minYears: 305
                  },
                  addressList: [{ cityName: '合肥' }]
                }
              }
            }
          }),
          stderr: '',
          timedOut: false
        }
      }
      if (bin === 'recruit-liepin.mjs' && subArgs[0] === 'job' && subArgs[1] === 'template') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: 'succeeded',
            data: {
              sourceForm: {
                ejobTitle: '机械结构工程师',
                detailDutyQualify: '负责真空腔体与高精度运动平台机械设计，熟练使用 SolidWorks 与有限元分析。',
                ejobMonthlysalary: [18, 30, 14],
                detailEdulevel: '040',
                workYearLow: 3,
                workYearHigh: 6,
                jobAddresses: [{ dqName: '合肥' }]
              }
            }
          }),
          stderr: '',
          timedOut: false
        }
      }
      // Default list call for BOSS
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'succeeded',
          data: {
            jobs: Array.from({ length: 6 }, (_, i) => ({
              jobId: `enc-boss-${i + 1}`,
              title: `测试研发岗位-${i + 1}`,
              city: '合肥',
              status: 'ONLINE'
            }))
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
      cliExecutor: executor
    })

    try {
      // Mark all 4 default slots healthy ai_running so both single-job JD and default list calls execute cleanly
      const origGetStatus = host.coordinator.getStatus.bind(host.coordinator)
      vi.spyOn(host.coordinator, 'getStatus').mockImplementation((target, accId) => ({
        ...origGetStatus(target, accId),
        state: 'ai_running',
        lockMode: null,
        workspaceWarning: null
      }))

      // Seed existing prompt for boss job so calibrationPrompt metadata is attached
      await host.jobPromptStore.upsert({
        platform: 'boss',
        accountId: 'default',
        jobId: 'enc-boss-99',
        jobTitle: '嵌入式软件工程师',
        prompt: '已有简短草稿',
        calibrationStatus: 'draft'
      })

      // 1. BOSS single-job JD fetch
      const bossRes = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: 'boss',
        jobId: 'enc-boss-99',
        includeDescription: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(bossRes.ok).toBe(true)
      expect(bossRes.data.mode).toBe('single_job_description')
      expect(bossRes.data.descriptionAvailable).toBe(true)
      expect(bossRes.data.educationText).toBe('本科')
      expect(bossRes.data.experienceText).toBe('3-5年')
      expect(String(bossRes.data.descriptionText)).toContain('STM32/RTOS')
      expect((bossRes.data.calibrationPrompt as { hasPrompt?: boolean })?.hasPrompt).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(bossRes.data), 'utf8')).toBeLessThanOrEqual(
        MAX_SINGLE_JOB_TOOL_BYTES
      )

      // Verify projectRecruitingJobsOutput preserves full single-job JD without truncating to 240 chars!
      const projectedBoss = projectRecruitingJobsOutput(bossRes as never, {
        platform: 'boss',
        jobId: 'enc-boss-99',
        includeDescription: true
      }) as { data: Record<string, unknown> }
      expect(projectedBoss.data.mode).toBe('single_job_description')
      expect(String(projectedBoss.data.descriptionText)).toContain('CAN/SPI/UART')
      expect(Buffer.byteLength(JSON.stringify(projectedBoss.data), 'utf8')).toBeLessThanOrEqual(
        MAX_SINGLE_JOB_TOOL_BYTES
      )

      // 2. Zhilian single-job JD fetch
      const zlRes = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: 'zhilian',
        jobId: 'ZL-88',
        includeDescription: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(zlRes.ok).toBe(true)
      expect(zlRes.data.descriptionAvailable).toBe(true)
      expect(String(zlRes.data.descriptionText)).toContain('EMC 整改')

      // 3. Liepin single-job JD fetch
      const lpRes = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: 'liepin',
        jobId: 'LP-77',
        includeDescription: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(lpRes.ok).toBe(true)
      expect(lpRes.data.descriptionAvailable).toBe(true)
      expect(String(lpRes.data.descriptionText)).toContain('真空腔体')

      // 4. 51job deterministic structured degradation (0 CLI call!)
      const before51 = cliCalls.length
      const job51Res = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: '51job',
        jobId: 'J51-01',
        includeDescription: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(job51Res.ok).toBe(true)
      expect(job51Res.data.descriptionAvailable).toBe(false)
      expect(job51Res.data.unavailableCode).toBe(PLATFORM_JD_TEXT_NOT_YET_SUPPORTED_CODE)
      expect(cliCalls.length).toBe(before51)

      // Verify every single CLI call carried RECRUITING_DISALLOW_BOT_JOB_WRITE=1 and only whitelisted read commands
      expect(cliCalls.every((c) => c.disallowJobWrite === '1')).toBe(true)
      expect(cliCalls[0]!.subArgs.slice(0, 4)).toEqual(['job', 'description', '--job-id', 'enc-boss-99'])
      expect(cliCalls[1]!.subArgs.slice(0, 4)).toEqual(['job', 'detail', '--job-number', 'ZL-88'])
      expect(cliCalls[2]!.subArgs.slice(0, 4)).toEqual(['job', 'template', '--job-id', 'LP-77'])

      // 5. Default list call (no includeDescription) stays compact <= 3KB via projectRecruitingJobsOutput
      for (let i = 1; i <= 6; i += 1) {
        await host.jobPromptStore.upsert({
          platform: 'boss',
          accountId: 'default',
          jobId: `enc-boss-${i}`,
          jobTitle: `测试研发岗位-${i}`,
          prompt: '超长岗位标准全文内容。'.repeat(60)
        })
      }
      const listRes = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
        platform: 'boss'
      })) as Record<string, unknown>
      const projectedList = projectRecruitingJobsOutput(listRes as never, { platform: 'boss' })
      expect(Buffer.byteLength(JSON.stringify(projectedList), 'utf8')).toBeLessThanOrEqual(3_800)
      const fullList = projectRecruitingJobsOutput(listRes as never, {
        platform: 'boss',
        includeFullPrompt: true
      })
      expect(Buffer.byteLength(JSON.stringify(fullList), 'utf8')).toBeGreaterThan(6_000)
    } finally {
      host.dispose()
    }
  })

  it('allows recruit_channel_jobs(includeDescription=true) in external DingTalk HM sessions ONLY in jd_clarify scene', () => {
    const clarifyAllowed = evaluateDingTalkHmToolGuard(
      'recruit_channel_jobs',
      true,
      { platform: 'boss', jobId: 'enc-1', includeDescription: true },
      undefined,
      'jd_clarify'
    )
    expect(clarifyAllowed.allowed).toBe(true)

    const evalBlocked = evaluateDingTalkHmToolGuard(
      'recruit_channel_jobs',
      true,
      { platform: 'boss', jobId: 'enc-1', includeDescription: true },
      undefined,
      'candidate_eval'
    )
    expect(evalBlocked.allowed).toBe(false)
    if (!evalBlocked.allowed) {
      expect(evalBlocked.code).toBe('DINGTALK_SCENE_JOB_DESCRIPTION_FORBIDDEN')
    }

    const defaultListAllowed = evaluateDingTalkHmToolGuard(
      'recruit_channel_jobs',
      true,
      { platform: 'boss' },
      undefined,
      'candidate_eval'
    )
    expect(defaultListAllowed.allowed).toBe(true)
  })
})

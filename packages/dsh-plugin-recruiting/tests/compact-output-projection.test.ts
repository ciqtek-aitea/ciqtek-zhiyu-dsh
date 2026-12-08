import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  projectRecruitingJobsOutput,
  projectRecruitingQuotaOutput,
  projectRecruitingSourcingOutput,
  stripRecruitingNoiseAndCompact,
  type DshJsonValue
} from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-compact-projection-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

function buildBloatedTelemetryTrees(seed: number): Record<string, DshJsonValue> {
  const longTrack = `trk_${seed}_${'ab12cd34ef56'.repeat(28)}`
  const kgNodes = Array.from({ length: 18 }, (_, i) => ({
    entityId: `kg_${seed}_${i}`,
    entityName: `知识图谱节点_${seed}_${i}`,
    weight: 0.91,
    path: `root/tech/hardware/sub_${i}`,
    evidenceToken: longTrack
  }))
  return {
    buriedData: {
      traceId: `buried_trace_${seed}`,
      abBucket: 'exp_2026_recall_v9',
      sceneCode: 'RD6_RECOMMEND_LIST',
      impressionToken: longTrack,
      rawPayload: Array.from({ length: 8 }, (_, k) => `buried_seg_${seed}_${k}_${'x'.repeat(80)}`)
    },
    knowledgeGraph: {
      version: 'kg-v4.2',
      nodes: kgNodes,
      edges: Array.from({ length: 12 }, (_, i) => ({
        from: `kg_${seed}_${i}`,
        to: `kg_${seed}_${i + 1}`,
        rel: 'SIMILAR_SKILL',
        score: 0.88
      }))
    },
    extendTrackData: {
      requestUid: `ext_trk_${seed}`,
      recallSource: 'ann_vector_v3',
      rankFeatures: Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => [`feat_${i}`, `${seed}_${'9'.repeat(24)}`])
      )
    },
    cvDisplayExtendInfo: {
      badgeStyle: { color: '#2266ff', border: '1px solid #eee' },
      cardLayoutJson: JSON.stringify({ sections: ['a', 'b', 'c'], pad: 'p'.repeat(500) }),
      highlightFragments: Array.from({ length: 6 }, (_, i) => `<em>高亮片段${i}</em>${'说明'.repeat(40)}`)
    },
    resumeAnalyses: {
      modelVersion: 'zl-analysis-2026',
      radarScores: { tech: 92, stability: 85, edu: 90, domain: 88 },
      verboseReport: `<div class="analysis"><p>${'系统自动分析冗长文本，包含大量平台模板废话。'.repeat(25)}</p></div>`,
      matchedPoints: Array.from({ length: 10 }, (_, i) => ({
        rule: `RULE_${i}`,
        detail: '详细规则匹配追踪说明'.repeat(12)
      }))
    },
    displayTags: Array.from({ length: 12 }, (_, i) => ({
      tagCode: `DT_${seed}_${i}`,
      tagName: `展示标签_${i}`,
      styleType: 3,
      buriedCode: `B_DT_${i}_${'z'.repeat(40)}`
    }))
  }
}

function buildBloatedZhilianJobsPayload(): DshJsonValue {
  const jobs = Array.from({ length: 9 }, (_, i) => {
    const idx = i + 1
    const jobNumber = `CC836842350J4069802680${idx}`
    const jobId = `zl-job-${idx}`
    const encryptJobId = `enc_zl_job_${idx}`
    const metadataNoise: Record<string, DshJsonValue> = {}
    for (let k = 0; k < 52; k += 1) {
      metadataNoise[`platformMetaField_${k}`] = `冗余平台配置元数据_${idx}_${k}_${'M'.repeat(28)}`
    }
    return {
      platform: 'zhilian',
      jobId,
      jobNumber,
      encryptJobId,
      jobTitle: `精密仪器高级硬件工程师-${idx}`,
      stateLabel: idx <= 7 ? 'RELEASED' : 'WITHDRAWN',
      cityName: idx % 2 === 0 ? '合肥' : '上海',
      salaryLabel: '20-35K·15薪',
      departmentName: `量子传感研发部-${idx}`,
      staffName: idx % 2 === 0 ? '朱鹏' : '李招聘',
      ...(idx === 1
        ? {
            reviewJobPrompt:
              '重点关注精密模拟电路、高速ADC/FPGA硬件架构及科学仪器行业背景，优先统招本科及以上。'
          }
        : {}),
      jobDescription: `<div class="jd-body"><h3>岗位职责</h3><p>${'负责精密科学仪器主板原理图与多层PCB设计、EMC整改及量产导入。'.repeat(25)}</p><ul>${'<li>具备扎实的模拟/数字电路功底与高速信号完整性分析能力。</li>'.repeat(15)}</ul></div>`,
      htmlDescription: `<section>${'<p>HTML重复职位描述内容块</p>'.repeat(30)}</section>`,
      avatarUrl: `https://cdn.zhaopin.com/hr/avatar_${idx}.png`,
      ...buildBloatedTelemetryTrees(idx),
      ...metadataNoise
    }
  })

  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data: {
      platform: 'zhilian',
      identity: {
        userId: '1259139953',
        userName: '朱鹏',
        orgId: '83684235',
        orgName: '国仪量子技术(合肥)股份有限公司',
        avatarUrl: 'https://cdn.zhaopin.com/avatar/hr.jpg',
        buriedData: { noise: 'x'.repeat(400) }
      },
      binding: { bound: true, accountId: '1259139953', orgId: '83684235' },
      workspace: { workspaceId: 'ws-zl-live', configured: true },
      page: 1,
      total: 9,
      hasMore: false,
      syncedOnlineJobsCount: 7,
      configuredJobPrompts: [
        {
          jobKey: 'zhilian:zl-job-1',
          platform: 'zhilian',
          jobId: 'zl-job-1',
          jobTitle: '精密仪器高级硬件工程师-1',
          prompt:
            '重点关注精密模拟电路、高速ADC/FPGA硬件架构及科学仪器行业背景，优先统招本科及以上。',
          updatedAt: '2026-12-07T10:00:00.000Z'
        }
      ],
      response: {
        code: 200,
        data: jobs
      }
    },
    errorCode: null,
    errorMessage: null,
    signal: {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: '执行成功'
    },
    durationMs: 412
  }
}

function buildBloatedZhilianCandidatesPayload(mode: 'recommend' | 'search'): DshJsonValue {
  const candidates = Array.from({ length: 10 }, (_, i) => {
    const idx = i + 1
    const uid = `zl_uid_${1149148600 + idx}`
    const resumeNumber = `kxvQ7IuDBSmPwsTqgdQf${idx}oxC2ReeAEm`
    const resumeK = `rk_token_${idx}_9f8e7d6c`
    const resumeT = `rt_token_${idx}_1a2b3c4d`
    return {
      platform: 'zhilian',
      uid,
      candidateRef: resumeNumber,
      id: `rec_id_${idx}`,
      resumeNumber,
      resumeLanguage: 1,
      resumeK,
      resumeT,
      k: `k_raw_${idx}`,
      t: `t_raw_${idx}`,
      jobNumber: 'CC836842350J40698026801',
      user: {
        id: 1149148600 + idx,
        name: `候选人${idx === 1 ? '胡先生' : idx === 2 ? '廖女士' : `工${idx}`}`,
        gender: idx % 2 === 0 ? 2 : 1,
        age: 26 + idx,
        workYears: 4 + (idx % 6),
        avatarUrl: `https://cdn.zhaopin.com/cand/avatar_${idx}.png`,
        headImg: `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUgAA'.repeat(35)}`
      },
      resume: {
        number: resumeNumber,
        name: '校园简历', // Placeholder title that MUST NOT override user.name
        preferredCity: '合肥',
        selfEvaluation: `<p>深耕精密仪器与嵌入式硬件开发 ${4 + (idx % 6)} 年，主导多层高速板卡与低噪声模拟前端设计，熟悉 Xilinx FPGA 与 STM32 体系。${'补充项目细节与工程实践说明。'.repeat(12)}</p>`,
        purposes: [
          {
            jobTypeLabel: '高级硬件工程师',
            cityLabel: '合肥',
            salaryLabel: `${18 + idx}-${26 + idx}K`
          }
        ],
        educationExperiences: [
          {
            schoolName: idx % 2 === 0 ? '中国科学技术大学' : '合肥工业大学',
            major: idx % 2 === 0 ? '电子信息工程' : '自动化',
            education: idx % 2 === 0 ? 3 : 4
          }
        ],
        workExperiences: [
          {
            orgName: idx % 2 === 0 ? '安徽优旦科技有限公司' : '合肥先进光电研究院',
            jobTitle: idx % 2 === 0 ? '高级硬件工程师' : '嵌入式硬件主管',
            beginTime: 1685548800000,
            endTime: 0,
            description: `<div>${'负责高速ADC采集板卡、低噪声恒流源、电源完整性仿真与EMC整改。'.repeat(15)}</div>`
          },
          {
            orgName: '某精密测量设备有限公司',
            jobTitle: '硬件工程师',
            beginTime: 1598889600000,
            endTime: 1685548800000,
            description: '参与工业传感器硬件研发与可靠性测试。'.repeat(12)
          }
        ]
      },
      cityName: '合肥',
      activeTimeDesc: '今日活跃',
      skillTags: [
        'FPGA',
        '模拟电路',
        '高速PCB',
        'EMC整改',
        'STM32',
        'Altium',
        'Cadence',
        'CAN总线',
        '多余标签9',
        '多余标签10'
      ],
      matchScore: 95 - idx,
      ...buildBloatedTelemetryTrees(idx)
    }
  })

  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data: {
      platform: 'zhilian',
      mode,
      jobId: 'zl-job-1',
      jobNumber: 'CC836842350J40698026801',
      identity: {
        userId: '1259139953',
        userName: '朱鹏',
        orgName: '国仪量子技术(合肥)股份有限公司'
      },
      binding: { bound: true, accountId: '1259139953' },
      workspace: { workspaceId: 'ws-zl-live', configured: true },
      page: mode === 'recommend' ? 0 : 1,
      total: 128,
      hasMore: true,
      nextCursor: 'zl_cursor_page_2_opaque_token',
      resumeFrom: { page: 0, seen: 10 },
      cursor: {
        pagesScannedTotal: 1,
        totalItemsSeen: 10,
        exhausted: false,
        continuation: 'zl_cursor_page_2_opaque_token'
      },
      jobPrompt: {
        hasPrompt: true,
        jobKey: 'zhilian:zl-job-1',
        platform: 'zhilian',
        jobId: 'zl-job-1',
        jobTitle: '精密仪器高级硬件工程师-1',
        prompt:
          '重点关注精密模拟电路、高速ADC/FPGA硬件架构及科学仪器行业背景，优先统招本科及以上。',
        updatedAt: '2026-12-07T10:00:00.000Z'
      },
      items: candidates
    },
    errorCode: null,
    errorMessage: null,
    signal: {
      exitCode: 0,
      category: 'success',
      kind: 'none',
      isRiskBlocked: false,
      isAuthLost: false,
      code: 'OK',
      chineseReason: '执行成功'
    },
    durationMs: 685
  }
}

describe('Compact LLM Output Projection (jobs / quota / recommend / search)', () => {
  it('compresses realistic ~50K+ Zhilian jobs payload (9 jobs) to < 8,000 chars while preserving all job IDs, metadata, prompts, and diagnostics', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
    const channelJobsTool = tools.find((t) => t.name === 'recruit_channel_jobs')!
    const liepinJobsTool = tools.find((t) => t.name === 'recruit_liepin_jobs')!

    const bloatedJobs = buildBloatedZhilianJobsPayload()
    const rawBytes = JSON.stringify(bloatedJobs, null, 2).length
    expect(rawBytes).toBeGreaterThan(50_000)

    const renderedText =
      channelJobsTool.output.render({ platform: 'zhilian' }, bloatedJobs)[0]?.text ?? ''

    // Strictly compact: < 8,000 chars for 9 bloated Zhilian jobs
    expect(renderedText.length).toBeLessThan(8_000)
    expect(renderedText).toContain('【已配置岗位提示词】')
    expect(renderedText).toContain('高速ADC/FPGA硬件架构')

    // Telemetry trees & raw HTML descriptions MUST be stripped
    expect(renderedText).not.toContain('buriedData')
    expect(renderedText).not.toContain('knowledgeGraph')
    expect(renderedText).not.toContain('extendTrackData')
    expect(renderedText).not.toContain('cvDisplayExtendInfo')
    expect(renderedText).not.toContain('resumeAnalyses')
    expect(renderedText).not.toContain('platformMetaField_')
    expect(renderedText).not.toContain('<div class="jd-body">')

    // Parse projected JSON payload and verify 100% ID + prompt + diagnostic preservation
    const projected = projectRecruitingJobsOutput(bloatedJobs, { platform: 'zhilian' }) as {
      ok: boolean
      exitCode: number
      category: string
      durationMs: number
      data: {
        platform: string
        identity: { userId: string; userName: string }
        binding: { bound: boolean }
        workspace: { workspaceId: string }
        page: number
        total: number
        hasMore: boolean
        syncedOnlineJobsCount: number
        configuredJobPrompts: Array<{ jobId: string; prompt: string }>
        jobs: Array<{
          jobId: string
          jobNumber: string
          encryptJobId: string
          title: string
          status: string
          city: string
          salary: string
          department: string
          recruiter: string
          promptConfigured: boolean
          jobPrompt?: string
        }>
      }
    }

    expect(projected.ok).toBe(true)
    expect(projected.exitCode).toBe(0)
    expect(projected.category).toBe('success')
    expect(projected.durationMs).toBe(412)
    expect(projected.data.identity.userId).toBe('1259139953')
    expect(projected.data.binding.bound).toBe(true)
    expect(projected.data.workspace.workspaceId).toBe('ws-zl-live')
    expect(projected.data.syncedOnlineJobsCount).toBe(7)
    expect(projected.data.page).toBe(1)
    expect(projected.data.total).toBe(9)
    expect(projected.data.hasMore).toBe(false)
    expect(projected.data.configuredJobPrompts).toHaveLength(1)
    expect(projected.data.jobs).toHaveLength(9)

    for (let i = 0; i < 9; i += 1) {
      const idx = i + 1
      const job = projected.data.jobs[i]!
      expect(job.jobId).toBe(`zl-job-${idx}`)
      expect(job.jobNumber).toBe(`CC836842350J4069802680${idx}`)
      expect(job.encryptJobId).toBe(`enc_zl_job_${idx}`)
      expect(job.title).toBe(`精密仪器高级硬件工程师-${idx}`)
      expect(job.status).toBe(idx <= 7 ? 'RELEASED' : 'WITHDRAWN')
      expect(job.city).toBe(idx % 2 === 0 ? '合肥' : '上海')
      expect(job.salary).toBe('20-35K·15薪')
      expect(job.department).toBe(`量子传感研发部-${idx}`)
      expect(job.recruiter).toBe(idx % 2 === 0 ? '朱鹏' : '李招聘')
      expect(job.promptConfigured).toBe(idx === 1)
      if (idx === 1) {
        expect(job.jobPrompt).toContain('高速ADC/FPGA硬件架构')
      } else {
        expect(job.jobPrompt).toBeUndefined()
      }
    }

    // Legacy recruit_liepin_jobs wrapper uses the same compact renderer
    const liepinRendered = liepinJobsTool.output.render({}, bloatedJobs)[0]?.text ?? ''
    expect(liepinRendered.length).toBeLessThan(8_000)
    expect(liepinRendered).not.toContain('buriedData')

    host.dispose()
  })

  it('compresses realistic ~100K+ Zhilian recommend & search payloads (10 candidates) to < 12,000 chars while preserving 100% downstream IDs, screening facts, pagination, and jobPrompt', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
    const recTool = tools.find((t) => t.name === 'recruit_channel_recommend')!
    const searchTool = tools.find((t) => t.name === 'recruit_channel_search')!
    const liepinRecTool = tools.find((t) => t.name === 'recruit_liepin_recommend')!
    const liepinSearchTool = tools.find((t) => t.name === 'recruit_liepin_search')!

    for (const mode of ['recommend', 'search'] as const) {
      const bloated = buildBloatedZhilianCandidatesPayload(mode)
      const rawChars = JSON.stringify(bloated, null, 2).length
      expect(rawChars).toBeGreaterThan(100_000)

      const channelTool = mode === 'recommend' ? recTool : searchTool
      const liepinTool = mode === 'recommend' ? liepinRecTool : liepinSearchTool
      const rendered = channelTool.output.render(
        { platform: 'zhilian', jobId: 'zl-job-1' },
        bloated
      )[0]?.text ?? ''

      // Strictly compact: < 12,000 chars for 10 bloated candidates
      expect(rendered.length).toBeLessThan(12_000)
      expect(rendered).toContain('【翻页游标进度】')
      expect(rendered).toContain('【当前岗位提示词 · 精密仪器高级硬件工程师-1】')
      expect(rendered).toContain('高速ADC/FPGA硬件架构')

      // Telemetry trees, base64 data URIs, avatar URLs, raw HTML MUST be stripped
      expect(rendered).not.toContain('buriedData')
      expect(rendered).not.toContain('knowledgeGraph')
      expect(rendered).not.toContain('extendTrackData')
      expect(rendered).not.toContain('cvDisplayExtendInfo')
      expect(rendered).not.toContain('resumeAnalyses')
      expect(rendered).not.toContain('displayTags')
      expect(rendered).not.toContain('data:image/png;base64')
      expect(rendered).not.toContain('cdn.zhaopin.com/cand/avatar')
      expect(rendered).not.toContain('<div class="analysis">')

      const projected = projectRecruitingSourcingOutput(bloated, { platform: 'zhilian' }) as {
        ok: boolean
        exitCode: number
        category: string
        durationMs: number
        data: {
          platform: string
          jobId: string
          jobNumber: string
          page: number
          total: number
          hasMore: boolean
          nextCursor: string
          resumeFrom: { page: number; seen: number }
          jobPrompt: { hasPrompt: boolean; prompt: string }
          items: Array<Record<string, unknown>>
        }
      }

      expect(projected.ok).toBe(true)
      expect(projected.data.jobId).toBe('zl-job-1')
      expect(projected.data.jobNumber).toBe('CC836842350J40698026801')
      expect(projected.data.total).toBe(128)
      expect(projected.data.hasMore).toBe(true)
      expect(projected.data.nextCursor).toBe('zl_cursor_page_2_opaque_token')
      expect(projected.data.resumeFrom).toEqual({ page: 0, seen: 10 })
      expect(projected.data.jobPrompt.hasPrompt).toBe(true)
      expect(projected.data.jobPrompt.prompt).toContain('高速ADC/FPGA硬件架构')
      expect(projected.data.items).toHaveLength(10)

      for (let i = 0; i < 10; i += 1) {
        const idx = i + 1
        const cand = projected.data.items[i]!
        // ALL downstream IDs 100% preserved
        expect(cand.platform).toBe('zhilian')
        expect(cand.uid).toBe(`zl_uid_${1149148600 + idx}`)
        expect(cand.candidateRef).toBe(`kxvQ7IuDBSmPwsTqgdQf${idx}oxC2ReeAEm`)
        expect(cand.resumeNumber).toBe(`kxvQ7IuDBSmPwsTqgdQf${idx}oxC2ReeAEm`)
        expect(cand.resumeLanguage).toBe(1)
        expect(cand.resumeK).toBe(`rk_token_${idx}_9f8e7d6c`)
        expect(cand.resumeT).toBe(`rt_token_${idx}_1a2b3c4d`)
        expect(cand.k).toBe(`k_raw_${idx}`)
        expect(cand.t).toBe(`t_raw_${idx}`)
        expect(cand.id).toBe(`rec_id_${idx}`)
        expect(cand.jobNumber).toBe('CC836842350J40698026801')

        // Core screening facts crisp & accurate (never placeholder "校园简历")
        expect(cand.name).not.toBe('校园简历')
        expect(cand.age).toBe(26 + idx)
        expect(cand.gender).toBe(idx % 2 === 0 ? '女' : '男')
        expect(cand.education).toBe(idx % 2 === 0 ? '硕士' : '本科')
        expect(cand.school).toBe(idx % 2 === 0 ? '中国科学技术大学' : '合肥工业大学')
        expect(cand.major).toBe(idx % 2 === 0 ? '电子信息工程' : '自动化')
        expect(cand.currentCompany).toBe(idx % 2 === 0 ? '安徽优旦科技有限公司' : '合肥先进光电研究院')
        expect(cand.currentTitle).toBe(idx % 2 === 0 ? '高级硬件工程师' : '嵌入式硬件主管')
        expect(cand.city).toBe('合肥')
        expect(cand.expectCity).toBe('合肥')
        expect(cand.expectSalary).toBe(`${18 + idx}-${26 + idx}K`)
        expect(cand.activeStatus).toBe('今日活跃')
        expect(cand.matchScore).toBe(95 - idx)
        expect(Array.isArray(cand.workHighlights)).toBe(true)
        expect((cand.workHighlights as string[]).length).toBeLessThanOrEqual(2)
        expect((cand.workHighlights as string[])[0]).toContain('2023.06-至今')
        expect(typeof cand.summary).toBe('string')
        expect((cand.summary as string).length).toBeLessThanOrEqual(120)
        expect(Array.isArray(cand.tags)).toBe(true)
        expect((cand.tags as string[]).length).toBe(6)
      }

      // Legacy recruit_liepin_recommend / search wrappers also render compactly
      const liepinRendered = liepinTool.output.render({ jobId: 'zl-job-1' }, bloated)[0]?.text ?? ''
      expect(liepinRendered.length).toBeLessThan(12_000)
      expect(liepinRendered).not.toContain('buriedData')
    }

    host.dispose()
  })

  it('preserves all BOSS / Liepin / 51job downstream identifiers and keeps search schemaOnly intact', () => {
    const bossPayload: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'boss',
        page: 1,
        hasMore: true,
        items: [
          {
            platform: 'boss',
            uid: 'boss_u_88',
            candidateRef: 'sec_boss_88',
            geekCard: {
              geekId: 'gk_88',
              encryptUserId: 'enc_u_88',
              encryptExpectId: 'enc_exp_88',
              securityId: 'sec_boss_88',
              encryptJobId: 'enc_job_88',
              lid: 'lid_88_xyz',
              geekName: '陈工',
              ageDesc: '31岁',
              geekGender: 1,
              geekWorkYear: '8年',
              geekDegree: '硕士',
              geekEdu: { school: '西安电子科技大学', major: '微电子' },
              geekWorkExp: [{ company: '某半导体科技', positionName: '高级FPGA工程师' }],
              expectLocationName: '合肥',
              salary: '25-35K',
              activeTimeDesc: '刚刚活跃',
              geekDesc: '8年 FPGA 高速接口研发经验',
              matches: ['FPGA', 'Verilog', 'PCIe']
            },
            ...buildBloatedTelemetryTrees(88)
          }
        ]
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 120
    }

    const projectedBoss = projectRecruitingSourcingOutput(bossPayload, { platform: 'boss' }) as {
      data: { items: Array<Record<string, unknown>> }
    }
    const c = projectedBoss.data.items[0]!
    expect(c.uid).toBe('boss_u_88')
    expect(c.candidateRef).toBe('sec_boss_88')
    expect(c.geekId).toBe('gk_88')
    expect(c.encryptUserId).toBe('enc_u_88')
    expect(c.encryptExpectId).toBe('enc_exp_88')
    expect(c.securityId).toBe('sec_boss_88')
    expect(c.encryptJobId).toBe('enc_job_88')
    expect(c.lid).toBe('lid_88_xyz')
    expect(c.name).toBe('陈工')
    expect(c.school).toBe('西安电子科技大学')
    expect(c.currentCompany).toBe('某半导体科技')
    expect(JSON.stringify(projectedBoss)).not.toContain('buriedData')

    // Offline schemaOnly search result MUST preserve full filter whitelist & dictionaries
    const schemaPayload: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'zhilian',
        network: false,
        search: {
          allowedFilters: ['keyword', 'educations', 'workYears', 'cityCode'],
          dictionaries: {
            educations: [
              { code: '1', label: '博士' },
              { code: '3', label: '硕士' },
              { code: '4', label: '本科' }
            ]
          }
        }
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 8
    }
    const projectedSchema = projectRecruitingSourcingOutput(schemaPayload, {
      platform: 'zhilian',
      schemaOnly: true
    }) as { data: { search: { allowedFilters: string[]; dictionaries: { educations: unknown[] } } } }
    expect(projectedSchema.data.search.allowedFilters).toEqual([
      'keyword',
      'educations',
      'workYears',
      'cityCode'
    ])
    expect(projectedSchema.data.search.dictionaries.educations).toHaveLength(3)
  })

  it('compresses bloated quota payloads across recruit_channel_quota and recruit_liepin_quota while keeping identity and balances/limits', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
    const channelQuotaTool = tools.find((t) => t.name === 'recruit_channel_quota')!
    const liepinQuotaTool = tools.find((t) => t.name === 'recruit_liepin_quota')!

    const bloatedQuota: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'zhilian',
        identity: {
          userId: '1259139953',
          userName: '朱鹏',
          orgName: '国仪量子技术(合肥)股份有限公司',
          avatarUrl: 'https://cdn.zhaopin.com/hr.png'
        },
        binding: { bound: true, accountId: '1259139953' },
        workspace: { workspaceId: 'ws-zl', configured: true },
        chatCredits: 120,
        resumeViewCredits: 45,
        activeJobCount: 9,
        summary: '剩余开聊 120 次，简历查看 45 次',
        accountBalance: {
          downloadRemain: 35,
          downloadTotal: 100,
          buriedData: { huge: 'b'.repeat(2000) }
        },
        response: {
          code: 200,
          data: {
            rightsList: [
              {
                rightName: '主动沟通',
                remainCount: 120,
                totalCount: 200,
                usedCount: 80,
                expireTime: '2026-12-31',
                buriedData: { noise: 'x'.repeat(2500) }
              },
              {
                rightName: '简历下载',
                remainCount: 35,
                totalCount: 100,
                usedCount: 65,
                extendTrackData: { noise: 'y'.repeat(2500) }
              }
            ],
            rawHtml: `<div>${'冗长权益规则说明HTML'.repeat(400)}</div>`,
            ...buildBloatedTelemetryTrees(99)
          }
        }
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 210
    }

    const rawBytes = JSON.stringify(bloatedQuota, null, 2).length
    expect(rawBytes).toBeGreaterThan(25_000)

    const rendered = channelQuotaTool.output.render({ platform: 'zhilian' }, bloatedQuota)[0]?.text ?? ''
    expect(rendered.length).toBeLessThan(2_500)
    expect(rendered).not.toContain('buriedData')
    expect(rendered).not.toContain('extendTrackData')
    expect(rendered).not.toContain('knowledgeGraph')
    expect(rendered).not.toContain('rawHtml')

    const projected = projectRecruitingQuotaOutput(bloatedQuota, { platform: 'zhilian' }) as {
      data: {
        identity: { userId: string; userName: string }
        chatCredits: number
        resumeViewCredits: number
        activeJobCount: number
        accountBalance: { downloadRemain: number; downloadTotal: number }
        rightsList: Array<{ name: string; remainCount: number; totalCount: number }>
      }
    }
    expect(projected.data.identity.userId).toBe('1259139953')
    expect(projected.data.chatCredits).toBe(120)
    expect(projected.data.resumeViewCredits).toBe(45)
    expect(projected.data.activeJobCount).toBe(9)
    expect(projected.data.accountBalance.downloadRemain).toBe(35)
    expect(projected.data.rightsList).toHaveLength(2)
    expect(projected.data.rightsList[0]?.name).toBe('主动沟通')
    expect(projected.data.rightsList[0]?.remainCount).toBe(120)

    const liepinRendered = liepinQuotaTool.output.render({}, bloatedQuota)[0]?.text ?? ''
    expect(liepinRendered.length).toBeLessThan(2_500)

    host.dispose()
  })

  it('falls back cleanly to recursive noise stripping + bounded compaction on unknown/future platform shapes while preserving IDs and full error diagnostics', () => {
    const unknownShapePayload: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'future_board',
        page: 2,
        total: 40,
        hasMore: true,
        nextCursor: 'future_cur_999',
        jobPrompt: { hasPrompt: true, jobTitle: '算法专家', prompt: '重点看 C++ 数值仿真能力。' },
        customContainer: {
          stream: {
            entries: Array.from({ length: 30 }, (_, i) => ({
              uid: `fut_u_${i}`,
              resumeNumber: `fut_rn_${i}`,
              resumeK: `fut_k_${i}`,
              resumeT: `fut_t_${i}`,
              securityId: `fut_sec_${i}`,
              name: `未来候选人${i}`,
              bio: `<p>${'超长个人介绍文本内容'.repeat(60)}</p>`,
              avatarUrl: `https://img.example.com/u_${i}.jpg`,
              photoData: `data:image/jpeg;base64,${'AAAA'.repeat(200)}`,
              buriedData: { blob: 'B'.repeat(1200) },
              knowledgeGraph: { blob: 'K'.repeat(1200) },
              extendTrackData: { blob: 'E'.repeat(1200) }
            }))
          }
        }
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 95
    }

    const rawLen = JSON.stringify(unknownShapePayload, null, 2).length
    expect(rawLen).toBeGreaterThan(100_000)

    const projected = projectRecruitingSourcingOutput(unknownShapePayload, {
      platform: 'future_board'
    })
    const compactStr = JSON.stringify(projected)
    expect(compactStr.length).toBeLessThan(12_000)
    expect(compactStr).toContain('fut_u_0')
    expect(compactStr).toContain('fut_rn_0')
    expect(compactStr).toContain('fut_k_0')
    expect(compactStr).toContain('fut_t_0')
    expect(compactStr).toContain('fut_sec_0')
    expect(compactStr).toContain('future_cur_999')
    expect(compactStr).toContain('重点看 C++ 数值仿真能力。')
    expect(compactStr).not.toContain('buriedData')
    expect(compactStr).not.toContain('knowledgeGraph')
    expect(compactStr).not.toContain('extendTrackData')
    expect(compactStr).not.toContain('data:image/jpeg;base64')
    expect(compactStr).not.toContain('img.example.com')

    // Error / risk diagnostic payload MUST preserve all error fields intact
    const errorPayload: DshJsonValue = {
      ok: false,
      exitCode: 3,
      category: 'risk_blocked',
      data: {
        platform: 'zhilian',
        error: { code: 'RISK_VERIFICATION_REQUIRED', message: '触发智联滑块安全验证' },
        risk: { blocked: true, challengeType: 'slider' },
        binding: { bound: true, accountId: '1259139953' },
        identity: { userId: '1259139953', userName: '朱鹏' },
        workspace: { workspaceId: 'ws-zl', configured: true }
      },
      errorCode: 'RISK_VERIFICATION_REQUIRED',
      errorMessage: '触发智联滑块安全验证',
      signal: {
        exitCode: 3,
        category: 'risk_blocked',
        kind: 'risk_or_auth',
        isRiskBlocked: true,
        isAuthLost: false,
        code: 'RISK_VERIFICATION_REQUIRED',
        chineseReason: '检测到智联风控验证码，已自动暂停并解锁浏览器'
      },
      durationMs: 320
    }

    for (const fn of [
      projectRecruitingJobsOutput,
      projectRecruitingQuotaOutput,
      projectRecruitingSourcingOutput
    ]) {
      const errOut = fn(errorPayload, { platform: 'zhilian' }) as Record<string, unknown>
      expect(errOut.ok).toBe(false)
      expect(errOut.exitCode).toBe(3)
      expect(errOut.category).toBe('risk_blocked')
      expect(errOut.errorCode).toBe('RISK_VERIFICATION_REQUIRED')
      expect(errOut.errorMessage).toBe('触发智联滑块安全验证')
      expect(errOut.durationMs).toBe(320)
      const errData = errOut.data as Record<string, unknown>
      expect((errData.risk as Record<string, unknown>).challengeType).toBe('slider')
      expect((errData.binding as Record<string, unknown>).accountId).toBe('1259139953')
      expect((errData.identity as Record<string, unknown>).userName).toBe('朱鹏')
      expect((errData.workspace as Record<string, unknown>).workspaceId).toBe('ws-zl')
    }

    // Direct recursive compactor sanity: salvages protected IDs even at maxDepth
    const deepObj = {
      l1: {
        l2: {
          l3: {
            uid: 'deep_uid_1',
            resumeNumber: 'deep_rn_1',
            buriedData: { junk: 'x'.repeat(500) },
            extraField: 'ignored_at_depth'
          }
        }
      }
    }
    const compactedDeep = stripRecruitingNoiseAndCompact(deepObj, { maxDepth: 3 })
    const deepStr = JSON.stringify(compactedDeep)
    expect(deepStr).toContain('deep_uid_1')
    expect(deepStr).toContain('deep_rn_1')
    expect(deepStr).not.toContain('buriedData')
  })
})

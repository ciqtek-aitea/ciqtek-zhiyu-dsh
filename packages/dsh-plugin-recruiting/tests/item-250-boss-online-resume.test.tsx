import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  ConfigStore,
  createRecruitingHostPlugin,
  rehydrateArchivedBossResumeIfNeeded,
  TalentPoolStore,
  toPoolEntryKey,
  toSafeTalentDirName
} from '../src/host/index.js'
import type {
  ArchivedOriginalResume,
  ReviewCandidate,
  TalentPoolCandidateDetail,
  TalentPoolCandidateProfile,
  TalentPoolIndexFile
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item250-boss-'): Promise<string> {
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

const SYNTHETIC_WASM_RESUME_TEXT = [
  '个人优势：深耕精密仪器与工业自动化控制系统研发，具备从光学传感器信号采集到上位机算法闭环的完整交付经验。',
  '期望职位：仪器算法工程师 · 合肥 · 25-35K',
  '工作详情：',
  '1. 主导新一代量子精密测量仪器的嵌入式控制固件与高速数据采集链路重构，将采样吞吐量提升 3.2 倍；',
  '2. 设计多通道弱信号降噪滤波算法与自动校准流程，产线标定耗时由 45 分钟缩短至 6 分钟；',
  '3. 负责跨部门硬件/软件联调规范建设与自动化回归测试平台搭建，核心模块故障率下降 68%。',
  '项目成果：累计申请发明专利 3 项，发表 SCI 二区论文 1 篇，熟悉 C++/Python/FPGA 协同调试与 Linux 实时内核调优。'
].join('\n')

function buildSyntheticBossResumePayload(): Record<string, unknown> {
  return {
    ok: true,
    status: 200,
    mode: 'wasm',
    complete: true,
    fetchedAt: '2026-12-12T04:00:00.000Z',
    resumeText: SYNTHETIC_WASM_RESUME_TEXT,
    resume: {
      geekBaseInfo: {
        userId: 900112233,
        encryptGeekId: 'synth_boss_geek_id_001',
        name: '林样',
        gender: 1,
        ageDesc: '29岁',
        workYearDesc: '5年',
        cityName: '合肥',
        activeTimeDesc: '今日活跃'
      },
      geekEduExpList: [
        {
          school: '示范理工大学',
          major: '测控技术与仪器',
          degree: 204,
          degreeName: '硕士',
          startDateDesc: '2018',
          endDateDesc: '2021'
        },
        {
          school: '华东示范大学',
          major: '电子信息工程',
          degree: 203,
          degreeName: '本科',
          startDateDesc: '2014',
          endDateDesc: '2018'
        }
      ],
      geekWorkExpList: [
        {
          company: '示范精仪科技有限公司',
          positionName: '高级控制算法工程师',
          startYearMonStr: '2022.04',
          endYearMonStr: '至今',
          workYearDesc: '3年8个月'
        },
        {
          company: '示例光电研发中心',
          positionName: '嵌入式软件工程师',
          startYearMonStr: '2021.07',
          endYearMonStr: '2022.03',
          workYearDesc: '9个月'
        }
      ],
      geekProjExpList: [
        {
          name: '多通道弱信号实时采集平台',
          roleName: '核心负责人',
          startDateDesc: '2023.02',
          endDateDesc: '2024.11',
          workYearDesc: '1年10个月'
        }
      ],
      onlineResumeText: SYNTHETIC_WASM_RESUME_TEXT,
      onlineResumeTextSource: 'wasm-canvas'
    }
  }
}

describe('Item #250: BOSS Online Resume Parser, Zero-Network Legacy Self-Heal & Empty-Card Fallback', () => {
  it('archives a BOSS recruit-boss resume payload into structured edu/work/project, untruncated additionalInfo, and full sections', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const payload = buildSyntheticBossResumePayload()
    const archived = await store.archiveOriginalResumeFromPayload(payload, {
      platform: 'boss',
      jobId: 'job-boss-synth-1',
      candidateRef: 'boss_ref_synth_001'
    })

    expect(archived).not.toBeNull()
    expect(archived!.platform).toBe('boss')
    expect(archived!.uid).toBe('900112233')

    const s = archived!.structured
    expect(s.baseInfo.name).toBe('林样')
    expect(s.baseInfo.sex).toBe('男')
    expect(s.baseInfo.age).toBe('29')
    expect(s.baseInfo.workYears).toBe('5年')
    expect(s.baseInfo.city).toBe('合肥')
    expect(s.baseInfo.workStatus).toBe('今日活跃')
    expect(s.baseInfo.company).toBe('示范精仪科技有限公司')
    expect(s.baseInfo.title).toBe('高级控制算法工程师')

    expect(s.eduExperiences).toHaveLength(2)
    expect(s.eduExperiences[0]).toMatchObject({
      school: '示范理工大学',
      major: '测控技术与仪器',
      degree: '硕士',
      period: '2018 - 2021'
    })

    expect(s.workExperiences).toHaveLength(2)
    expect(s.workExperiences[0]).toMatchObject({
      company: '示范精仪科技有限公司',
      title: '高级控制算法工程师',
      period: '2022.04 - 至今',
      duration: '3年8个月'
    })

    expect(s.projectExperiences).toHaveLength(1)
    expect(s.projectExperiences[0]).toMatchObject({
      name: '多通道弱信号实时采集平台',
      role: '核心负责人',
      period: '2023.02 - 2024.11',
      duration: '1年10个月'
    })

    // 100% untruncated WASM online resume text preserved in structured.additionalInfo
    expect(s.additionalInfo).toBe(SYNTHETIC_WASM_RESUME_TEXT)
    expect(archived!.fullText).toBe(SYNTHETIC_WASM_RESUME_TEXT)

    // Sections include edu, work, project, and full online resume text (not a 6-char base stub)
    const sectionIds = archived!.sections.map((sec) => sec.id)
    expect(sectionIds).toEqual(expect.arrayContaining(['base', 'edu', 'work', 'project', 'additionalInfo']))
    const bodySection = archived!.sections.find((sec) => sec.id === 'additionalInfo')
    expect(bodySection?.title).toBe('在线简历完整正文')
    expect(bodySection?.text).toBe(SYNTHETIC_WASM_RESUME_TEXT)
  })

  it('zero-network read-time self-heals legacy on-disk BOSS original-resume.json across getTalentPoolCandidate, recruit_calibration_get, and HTTP detail API', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const uid = '900112233'
    const entryKey = toPoolEntryKey('boss', uid)
    const dirName = toSafeTalentDirName(entryKey)
    const candidateDir = path.join(store.getRootDir(), 'candidates', dirName)
    await fs.mkdir(candidateDir, { recursive: true })

    const legacyOriginalResume: ArchivedOriginalResume = {
      schemaVersion: 1,
      uid,
      platform: 'boss',
      candidateRef: 'boss_legacy_ref_001',
      candidateId: 'synth_boss_geek_id_001',
      resumeId: null,
      jobId: 'job-boss-legacy-1',
      requestId: 'req-legacy-boss-1',
      archivedAt: '2026-12-11T09:30:00.000Z',
      source: 'boss-online-resume',
      responseSha256: 'a'.repeat(64),
      charCount: SYNTHETIC_WASM_RESUME_TEXT.length,
      fullText: SYNTHETIC_WASM_RESUME_TEXT,
      sections: [{ id: 'base', title: '基本信息', text: '林样 | 男' }],
      structured: {
        baseInfo: {
          name: '林样',
          sex: '男',
          age: null,
          city: null,
          company: null,
          title: null,
          industry: null,
          salary: null,
          workYears: null,
          workStatus: null,
          refreshDate: null,
          phone: '13900001111',
          phoneVerified: true
        },
        jobWants: [],
        eduExperiences: [],
        workExperiences: [],
        projectExperiences: [],
        languages: [],
        tags: [],
        selfDescr: null,
        additionalInfo: null,
        credentialNames: [],
        researchExperiences: [],
        paperAchievements: [],
        brights: [],
        risks: [],
        intentionSummary: null
      },
      resumeDetailVo: buildSyntheticBossResumePayload(),
      intentionVo: null,
      resumeBrightRiskVo: null,
      completeness: null
    }

    const legacyProfile: TalentPoolCandidateProfile = {
      schemaVersion: 1,
      uid,
      platform: 'boss',
      candidateRef: 'boss_legacy_ref_001',
      candidateId: 'synth_boss_geek_id_001',
      resumeId: null,
      encodeUsercId: null,
      name: '林样',
      city: null,
      education: null,
      experienceYears: null,
      currentTitle: null,
      company: null,
      salary: null,
      latestDecision: 'recommend',
      latestScore: 86,
      latestJobKey: 'job-boss-legacy-1',
      latestJobTitle: '仪器算法工程师',
      latestRoundId: 'round-boss-legacy-1',
      latestSummary: '信号处理背景匹配度高',
      latestDraftReason: '待人工复核',
      latestPushState: { status: 'idle' },
      hasOriginalResume: true,
      originalResumeSha256: legacyOriginalResume.responseSha256,
      originalResumeCharCount: legacyOriginalResume.charCount,
      originalResumeArchivedAt: legacyOriginalResume.archivedAt,
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        archivedPath: null,
        sha256: null,
        filename: null,
        mimeType: null,
        sizeBytes: null,
        archivedAt: null
      },
      evaluations: [],
      firstSeenAt: '2026-12-11T09:30:00.000Z',
      updatedAt: '2026-12-11T09:30:00.000Z'
    }

    const indexFile: TalentPoolIndexFile = {
      schemaVersion: 1,
      syncedAt: '2026-12-11T09:30:00.000Z',
      updatedAt: '2026-12-11T09:30:00.000Z',
      entries: {
        [entryKey]: {
          uid,
          platform: 'boss',
          dirName,
          name: '林样',
          candidateRef: 'boss_legacy_ref_001',
          candidateId: 'synth_boss_geek_id_001',
          latestDecision: 'recommend',
          latestScore: 86,
          latestJobTitle: '仪器算法工程师',
          latestRoundId: 'round-boss-legacy-1',
          latestPushStatus: 'idle',
          hasOriginalResume: true,
          originalResumeCharCount: legacyOriginalResume.charCount,
          hasVerifiedAttachment: false,
          evaluationCount: 0,
          updatedAt: '2026-12-11T09:30:00.000Z'
        }
      }
    }

    await fs.writeFile(
      path.join(candidateDir, 'original-resume.json'),
      JSON.stringify(legacyOriginalResume, null, 2),
      'utf8'
    )
    await fs.writeFile(
      path.join(candidateDir, 'profile.json'),
      JSON.stringify(legacyProfile, null, 2),
      'utf8'
    )
    await fs.writeFile(store.getIndexFilePath(), JSON.stringify(indexFile, null, 2), 'utf8')

    // 1) Pure function check
    const pureHealed = rehydrateArchivedBossResumeIfNeeded(legacyOriginalResume)
    expect(pureHealed.responseSha256).toBe(legacyOriginalResume.responseSha256)
    expect(pureHealed.archivedAt).toBe(legacyOriginalResume.archivedAt)
    expect(pureHealed.requestId).toBe('req-legacy-boss-1')
    expect(pureHealed.structured.baseInfo.phone).toBe('13900001111')
    expect(pureHealed.structured.baseInfo.phoneVerified).toBe(true)
    expect(pureHealed.structured.workExperiences).toHaveLength(2)
    expect(pureHealed.structured.eduExperiences).toHaveLength(2)
    expect(pureHealed.structured.projectExperiences).toHaveLength(1)
    expect(pureHealed.structured.additionalInfo).toBe(SYNTHETIC_WASM_RESUME_TEXT)

    // 2) TalentPoolStore.getTalentPoolCandidate zero-network read-time self-heal
    const detail = await store.getTalentPoolCandidate(uid, 'boss')
    expect(detail).not.toBeNull()
    expect(detail!.originalResume?.structured.workExperiences).toHaveLength(2)
    expect(detail!.originalResume?.structured.eduExperiences).toHaveLength(2)
    expect(detail!.originalResume?.structured.projectExperiences).toHaveLength(1)
    expect(detail!.originalResume?.structured.additionalInfo).toBe(SYNTHETIC_WASM_RESUME_TEXT)
    expect(detail!.originalResume?.structured.baseInfo.phone).toBe('13900001111')
    expect(detail!.profile.unlockedContact?.phone).toBe('13900001111')
    expect(detail!.profile.company).toBe('示范精仪科技有限公司')
    expect(detail!.profile.currentTitle).toBe('高级控制算法工程师')
    expect(detail!.profile.education).toContain('示范理工大学')

    // Disk file stays untouched (read-time in-memory self-heal only)
    const onDiskRaw = JSON.parse(
      await fs.readFile(path.join(candidateDir, 'original-resume.json'), 'utf8')
    ) as ArchivedOriginalResume
    expect(onDiskRaw.structured.workExperiences).toHaveLength(0)

    // 3) recruit_calibration_get receives self-healed sections & fullText
    const hostPlugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      skipMobileBridge: true
    })
    const calGetTool = hostPlugin.toolRegistry.getTool('recruit_calibration_get')
    expect(calGetTool).toBeDefined()
    const calResult = (await calGetTool!.execute({
      uid,
      platform: 'boss'
    })) as {
      ok: boolean
      items: Array<{
        resumeText: string
        structuredSections: Array<{ title: string; text: string }>
      }>
    }
    expect(calResult.ok).toBe(true)
    expect(calResult.items).toHaveLength(1)
    expect(calResult.items[0]!.resumeText).toBe(SYNTHETIC_WASM_RESUME_TEXT)
    const sectionTitles = calResult.items[0]!.structuredSections.map((s) => s.title)
    expect(sectionTitles).toEqual(
      expect.arrayContaining(['基本信息', '教育经历', '工作经历', '项目经历', '在线简历完整正文'])
    )

    // 4) HTTP candidate detail endpoint returns self-healed structured & fullText
    const httpRes = await hostPlugin.httpRouter.handleRequest({
      method: 'GET',
      path: `/api/recruiting/talent-pool/${encodeURIComponent(uid)}`,
      query: { platform: 'boss' }
    })
    expect(httpRes.status).toBe(200)
    const body = httpRes.body as {
      ok: boolean
      data: TalentPoolCandidateDetail
    }
    expect(body.ok).toBe(true)
    expect(body.data.originalResume?.structured.workExperiences).toHaveLength(2)
    expect(body.data.originalResume?.structured.eduExperiences).toHaveLength(2)
    expect(body.data.originalResume?.structured.projectExperiences).toHaveLength(1)
    expect(body.data.originalResume?.structured.additionalInfo).toBe(SYNTHETIC_WASM_RESUME_TEXT)
    expect(body.data.originalResume?.fullText).toBe(SYNTHETIC_WASM_RESUME_TEXT)
  })

  it('renders BOSS work/edu/project + WASM body section and non-BOSS universal fullText fallback in ReviewWorkbench', () => {
    const bossCandidate: ReviewCandidate = {
      uid: '900112233',
      platform: 'boss',
      name: '林样',
      city: '合肥',
      education: '示范理工大学 · 测控技术与仪器 · 硕士',
      experienceYears: '5年',
      currentTitle: '高级控制算法工程师',
      company: '示范精仪科技有限公司',
      salary: null,
      decision: 'recommend',
      score: 88,
      summary: '仪器控制与弱信号处理契合',
      evidence: [
        {
          claim: '具备量子精密测量仪器嵌入式固件经验',
          sourceQuote: '主导新一代量子精密测量仪器的嵌入式控制固件'
        }
      ],
      gaps: [],
      draftReason: '推荐推进',
      pushState: { status: 'idle' },
      resumeBlocks: [],
      rawResumeText: SYNTHETIC_WASM_RESUME_TEXT,
      attachment: {
        kind: 'none',
        verified: false,
        localPath: null,
        sha256: null,
        filename: null
      }
    }

    const bossDetail: TalentPoolCandidateDetail = {
      profile: {
        schemaVersion: 1,
        uid: bossCandidate.uid,
        platform: 'boss',
        candidateRef: 'boss_ref_ui_1',
        candidateId: 'synth_boss_geek_id_001',
        resumeId: null,
        encodeUsercId: null,
        name: '林样',
        city: '合肥',
        education: '示范理工大学 · 测控技术与仪器 · 硕士',
        experienceYears: '5年',
        currentTitle: '高级控制算法工程师',
        company: '示范精仪科技有限公司',
        salary: null,
        latestDecision: 'recommend',
        latestScore: 88,
        latestJobKey: 'job-1',
        latestJobTitle: '仪器算法工程师',
        latestRoundId: 'round-1',
        latestSummary: bossCandidate.summary,
        latestDraftReason: bossCandidate.draftReason,
        latestPushState: { status: 'idle' },
        hasOriginalResume: true,
        originalResumeSha256: 'b'.repeat(64),
        originalResumeCharCount: SYNTHETIC_WASM_RESUME_TEXT.length,
        originalResumeArchivedAt: '2026-12-12T04:00:00.000Z',
        attachment: {
          kind: 'none',
          verified: false,
          localPath: null,
          archivedPath: null,
          sha256: null,
          filename: null,
          mimeType: null,
          sizeBytes: null,
          archivedAt: null
        },
        evaluations: [],
        firstSeenAt: '2026-12-12T04:00:00.000Z',
        updatedAt: '2026-12-12T04:00:00.000Z'
      },
      originalResume: {
        schemaVersion: 1,
        uid: bossCandidate.uid,
        platform: 'boss',
        candidateRef: 'boss_ref_ui_1',
        candidateId: 'synth_boss_geek_id_001',
        resumeId: null,
        jobId: 'job-1',
        requestId: null,
        archivedAt: '2026-12-12T04:00:00.000Z',
        source: 'boss-online-resume',
        responseSha256: 'b'.repeat(64),
        charCount: SYNTHETIC_WASM_RESUME_TEXT.length,
        fullText: SYNTHETIC_WASM_RESUME_TEXT,
        sections: [],
        structured: {
          baseInfo: {
            name: '林样',
            sex: '男',
            age: '29',
            city: '合肥',
            company: '示范精仪科技有限公司',
            title: '高级控制算法工程师',
            industry: null,
            salary: null,
            workYears: '5年',
            workStatus: '今日活跃',
            refreshDate: null
          },
          jobWants: [],
          eduExperiences: [
            {
              school: '示范理工大学',
              major: '测控技术与仪器',
              degree: '硕士',
              period: '2018 - 2021',
              duration: null,
              tags: [],
              tips: null,
              isFullTime: null
            }
          ],
          workExperiences: [
            {
              company: '示范精仪科技有限公司',
              title: '高级控制算法工程师',
              period: '2022.04 - 至今',
              duration: '3年8个月',
              industry: null,
              companyScale: null,
              companyKind: null,
              workType: null,
              subordinate: null,
              duty: '',
              tips: null
            }
          ],
          projectExperiences: [
            {
              name: '多通道弱信号实时采集平台',
              role: '核心负责人',
              company: null,
              period: '2023.02 - 2024.11',
              duration: '1年10个月',
              descr: '',
              duty: null,
              achievement: null,
              tips: null
            }
          ],
          languages: [],
          tags: [],
          selfDescr: null,
          additionalInfo: SYNTHETIC_WASM_RESUME_TEXT,
          credentialNames: [],
          researchExperiences: [],
          paperAchievements: [],
          brights: [],
          risks: [],
          intentionSummary: null
        },
        resumeDetailVo: null,
        intentionVo: null,
        resumeBrightRiskVo: null,
        completeness: null
      }
    }

    const baseWorkbenchProps = {
      selectedUids: new Set<string>(),
      onToggleSelect: () => undefined,
      onToggleSelectAllVisible: () => undefined,
      onClearSelection: () => undefined,
      inspectorOpen: true,
      highlightedCitation: null,
      onOpenInspector: () => undefined,
      onCloseInspector: () => undefined,
      onChangeInspectorTab: () => undefined,
      onHighlightCitation: () => undefined,
      onUpdateCandidate: () => undefined,
      onOpenPushPreview: () => undefined,
      onOpenUnknownReconcile: () => undefined,
      onOpenAttachmentPreview: () => undefined,
      onOpenZhiyuBatch: () => undefined,
      onStartQuickSourcing: () => undefined
    }

    const bossHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseWorkbenchProps,
        candidates: [bossCandidate],
        activeCandidateUid: bossCandidate.uid,
        inspectorTab: 'resume',
        talentDetail: bossDetail
      })
    )

    expect(bossHtml).toContain('示范精仪科技有限公司')
    expect(bossHtml).toContain('高级控制算法工程师')
    expect(bossHtml).toContain('示范理工大学')
    expect(bossHtml).toContain('多通道弱信号实时采集平台')
    expect(bossHtml).toContain('data-testid="boss-wasm-online-resume-section"')
    expect(bossHtml).toContain('在线简历完整正文（WASM 还原）')
    expect(bossHtml).toContain('主导新一代量子精密测量仪器的嵌入式控制固件')
    expect(bossHtml).toContain('er-cite-anchor')
    expect(bossHtml).not.toContain('data-testid="online-resume-fulltext-fallback-section"')

    // Universal empty-card safety net for any non-BOSS platform whose structured sections are all empty
    const fallbackText = '非结构化在线简历全文兜底测试内容：具备 6 年激光雷达光电系统集成与现场交付经验。'
    const zhilianCandidate: ReviewCandidate = {
      ...bossCandidate,
      uid: 'zl_fallback_001',
      platform: 'zhilian',
      name: '周样',
      evidence: [
        {
          claim: '具备激光雷达光电系统集成经验',
          sourceQuote: '6 年激光雷达光电系统集成'
        }
      ]
    }
    const zhilianEmptyStructuredDetail: TalentPoolCandidateDetail = {
      ...bossDetail,
      profile: {
        ...bossDetail.profile,
        uid: zhilianCandidate.uid,
        platform: 'zhilian',
        name: '周样'
      },
      originalResume: {
        ...bossDetail.originalResume!,
        uid: zhilianCandidate.uid,
        platform: 'zhilian',
        fullText: fallbackText,
        charCount: fallbackText.length,
        structured: {
          baseInfo: {
            name: '周样',
            sex: '女',
            age: '31',
            city: '苏州',
            company: null,
            title: null,
            industry: null,
            salary: null,
            workYears: '6年',
            workStatus: null,
            refreshDate: null
          },
          jobWants: [],
          eduExperiences: [],
          workExperiences: [],
          projectExperiences: [],
          languages: [],
          tags: [],
          selfDescr: null,
          additionalInfo: null,
          credentialNames: [],
          researchExperiences: [],
          paperAchievements: [],
          brights: [],
          risks: [],
          intentionSummary: null
        }
      }
    }

    const fallbackHtml = renderToStaticMarkup(
      createElement(ReviewWorkbench, {
        ...baseWorkbenchProps,
        candidates: [zhilianCandidate],
        activeCandidateUid: zhilianCandidate.uid,
        inspectorTab: 'resume',
        talentDetail: zhilianEmptyStructuredDetail
      })
    )

    expect(fallbackHtml).toContain('data-testid="online-resume-fulltext-fallback-section"')
    expect(fallbackHtml).toContain('在线简历完整正文')
    expect(fallbackHtml).toContain('6 年激光雷达光电系统集成')
    expect(fallbackHtml).toContain('er-cite-anchor')
  })
})

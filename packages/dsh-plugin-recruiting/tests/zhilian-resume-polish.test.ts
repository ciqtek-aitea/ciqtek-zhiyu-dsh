import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConfigStore,
  extractZhilianRuntimeCityMap,
  parseZhilianHuKouCityLabel,
  projectRecruitingJobsOutput,
  projectRecruitingSourcingOutput,
  rehydrateArchivedZhilianResumeIfNeeded,
  resolveZhilianCityCode,
  resolveZhilianPurposeCities,
  TalentPoolStore,
  toPoolEntryKey,
  toSafeTalentDirName,
  ZHILIAN_CITY_CODE_MAP,
  type DshJsonValue
} from '../src/host/index.js'
import type { ArchivedOriginalResume, TalentPoolCandidateProfile } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-zhilian-polish-'): Promise<string> {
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

describe('Zhilian Resume Parsing & Display Polish', () => {
  it('translates verified Zhilian city & province codes with priority: explicit label > runtime map > built-in dict > raw fallback', () => {
    // Verified built-in city codes
    expect(resolveZhilianCityCode(664)).toBe('合肥')
    expect(resolveZhilianCityCode('538')).toBe('上海')
    expect(resolveZhilianCityCode(653)).toBe('杭州')
    expect(resolveZhilianCityCode('639')).toBe('苏州')
    expect(resolveZhilianCityCode(801)).toBe('成都')
    expect(resolveZhilianCityCode(765)).toBe('深圳')
    expect(resolveZhilianCityCode(0)).toBe('不限')
    expect(resolveZhilianCityCode(489)).toBe('全国')

    // All 16 Anhui cities exist in built-in map
    const anhuiCodes = [
      '664', '665', '666', '667', '668', '669', '670', '671',
      '672', '673', '674', '675', '677', '678', '679', '680'
    ]
    for (const code of anhuiCodes) {
      expect(ZHILIAN_CITY_CODE_MAP[code]).toBeTruthy()
      expect(resolveZhilianCityCode(code)).toBe(ZHILIAN_CITY_CODE_MAP[code])
    }

    // Delimited numeric codes & unknown code fallback
    expect(resolveZhilianCityCode('538,653,639')).toBe('上海、杭州、苏州')
    expect(resolveZhilianCityCode(99999)).toBe('99999')
    expect(resolveZhilianCityCode('99998')).toBe('99998')

    // huKouLabel parsing
    expect(parseZhilianHuKouCityLabel('安徽-合肥')).toBe('合肥')
    expect(parseZhilianHuKouCityLabel('安徽 合肥')).toBe('合肥')
    expect(parseZhilianHuKouCityLabel('安徽-合肥-蜀山区')).toBe('合肥')
    expect(parseZhilianHuKouCityLabel('上海 浦东新区')).toBe('上海')

    // Runtime map extracted from payload overrides built-in dictionary & supplies unknown codes
    const payload = {
      response: {
        data: {
          user: {
            cityId: 664,
            cityName: '合肥高新区',
            huKouCityId: 88801,
            huKouLabel: '安徽-巢湖'
          },
          job: {
            jobCityId: 88802,
            jobCityName: '雄安新区'
          }
        }
      }
    }
    const runtimeMap = extractZhilianRuntimeCityMap(payload)
    expect(runtimeMap.get('664')).toBe('合肥高新区')
    expect(runtimeMap.get('88801')).toBe('巢湖')
    expect(runtimeMap.get('88802')).toBe('雄安新区')

    // Priority check:
    // (a) explicit Chinese label wins over runtime map & built-in dict
    expect(
      resolveZhilianPurposeCities({ city: 664, cityLabel: '合肥滨湖' }, runtimeMap)
    ).toEqual(['合肥滨湖'])
    // (b) runtime map overrides built-in dict when cityLabel is empty/absent
    expect(
      resolveZhilianPurposeCities({ city: 664, cityLabel: '' }, runtimeMap)
    ).toEqual(['合肥高新区'])
    expect(resolveZhilianPurposeCities({ city: 88802 }, runtimeMap)).toEqual(['雄安新区'])
    expect(resolveZhilianPurposeCities({ city: 88801 }, runtimeMap)).toEqual(['巢湖'])
    // (c) built-in dict when not in runtime map
    expect(resolveZhilianPurposeCities({ city: 538 }, runtimeMap)).toEqual(['上海'])
    // (d) clean raw fallback for unknown numeric code
    expect(resolveZhilianPurposeCities({ city: 99123 }, runtimeMap)).toEqual(['99123'])
  })

  it('groups and deduplicates multi-city Zhilian purposes[] by (jobTitle, industry, salary, jobNature) and maps careerStateLabel -> baseInfo.workStatus', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const liaoPayload = {
      response: {
        code: 200,
        data: {
          user: {
            id: 1149148699,
            name: '廖女士',
            gender: 2,
            age: 27,
            workYears: 3,
            cityId: 664,
            cityName: '合肥',
            careerStateLabel: '在职-正在找工作'
          },
          resume: {
            number: 'zl_liao_grouped_01',
            name: '校园简历',
            selfEvaluation: '专注 AI 产品规划与多模态大模型落地。',
            // 12 realistic rows with duplicate (title, industry, salary, jobNature) differing only by city
            purposes: [
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 538 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 653 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 639 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 538 },
              { jobTypeLabel: '产品经理', industryLabel: '互联网', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 664 },
              { jobTypeLabel: '产品经理', industryLabel: '互联网', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 801 },
              { jobTypeLabel: '产品经理', industryLabel: '互联网', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 765 },
              { jobTypeLabel: '产品经理', industryLabel: '互联网', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 664 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '兼职', city: 538 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '兼职', city: 653 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 653 },
              { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 639 }
            ],
            educationExperiences: [
              {
                schoolName: '中国科学技术大学',
                major: '计算机技术',
                education: 3,
                educationTimeLabel: '2020.09 - 2023.06',
                educationFullTimeLabel: '统招'
              }
            ],
            workExperiences: [
              {
                orgName: '某人工智能科技公司',
                jobTitle: 'AI产品经理',
                workTimeLabel: '2023.07 - 至今',
                description: '负责智能体工作台产品设计与客户落地。'
              }
            ]
          }
        }
      }
    }

    const archived = await store.archiveOriginalResumeFromPayload(liaoPayload, {
      platform: 'zhilian',
      candidateRef: 'zl_liao_grouped_01'
    })

    expect(archived).not.toBeNull()
    expect(archived!.structured.baseInfo.city).toBe('合肥')
    expect(archived!.structured.baseInfo.workStatus).toBe('在职-正在找工作')

    // 12 rows collapsed into 3 distinct (jobTitle, industry, salary, jobNature) intents in first-seen order
    expect(archived!.structured.jobWants).toHaveLength(3)
    expect(archived!.structured.jobWants[0]).toMatchObject({
      titles: ['AI产品经理'],
      cities: ['上海', '杭州', '苏州'],
      industries: ['不限行业'],
      salary: '1.5万-2万/月'
    })
    expect(archived!.structured.jobWants[1]).toMatchObject({
      titles: ['产品经理'],
      cities: ['合肥', '成都', '深圳'],
      industries: ['互联网'],
      salary: '1.5万-2万/月'
    })
    expect(archived!.structured.jobWants[2]).toMatchObject({
      titles: ['AI产品经理'],
      cities: ['上海', '杭州'],
      industries: ['不限行业'],
      salary: '1.5万-2万/月'
    })

    // Exact fullText display checks
    expect(archived!.fullText).toContain('【基本信息】')
    expect(archived!.fullText).toContain('在职-正在找工作')
    expect(archived!.fullText).toContain(
      '期望职位：AI产品经理 | 期望城市：上海、杭州、苏州 | 期望行业：不限行业 | 期望薪资：1.5万-2万/月'
    )
    expect(archived!.fullText).toContain(
      '期望职位：产品经理 | 期望城市：合肥、成都、深圳 | 期望行业：互联网 | 期望薪资：1.5万-2万/月'
    )
    expect(archived!.fullText).not.toMatch(/期望城市：\d+/)

    // Also verify other careerStateLabel values ('离职-正在找工作', '在校-正在找工作')
    for (const [idx, stateLabel] of ['离职-正在找工作', '在校-正在找工作'].entries()) {
      const res = await store.archiveOriginalResumeFromPayload(
        {
          response: {
            data: {
              user: { id: 3000 + idx, name: `测试人${idx}`, careerStateLabel: stateLabel, cityId: 664 },
              resume: { number: `zl_state_${idx}`, selfEvaluation: '测试简历正文' }
            }
          }
        },
        { platform: 'zhilian', candidateRef: `zl_state_${idx}` }
      )
      expect(res!.structured.baseInfo.workStatus).toBe(stateLabel)
      expect(res!.fullText).toContain(stateLabel)
    }
  })

  it('safely re-hydrates legacy archived Zhilian original-resume.json at read time while preserving responseSha256, archivedAt, and all provenance fields untouched', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new TalentPoolStore({ configStore })

    const uid = 'zl_legacy_liao_99'
    const entryKey = toPoolEntryKey('zhilian', uid)
    const dirName = toSafeTalentDirName(entryKey)
    const candidateDir = path.join(store.getRootDir(), 'candidates', dirName)
    await fs.mkdir(candidateDir, { recursive: true })

    const legacySha256 = 'a'.repeat(64)
    const legacyArchivedAt = '2026-12-01T08:30:00.000Z'
    const legacyRequestId = 'req-legacy-zl-001'
    const legacyFullText = [
      '【基本信息】',
      '廖女士 | 女 | 27岁 | 3年工作经验 | 664',
      '',
      '【求职意向】',
      '期望职位：AI产品经理 | 期望城市：538 | 期望行业：不限行业 | 期望薪资：1.5万-2万/月',
      '期望职位：AI产品经理 | 期望城市：653 | 期望行业：不限行业 | 期望薪资：1.5万-2万/月',
      '期望职位：AI产品经理 | 期望城市：639 | 期望行业：不限行业 | 期望薪资：1.5万-2万/月'
    ].join('\n')

    const legacyResume: ArchivedOriginalResume = {
      schemaVersion: 1,
      uid,
      platform: 'zhilian',
      candidateRef: 'ref_legacy_liao_99',
      candidateId: 'cid_legacy_99',
      resumeId: 'rid_legacy_99',
      jobId: 'CC836842350J40698026801',
      requestId: legacyRequestId,
      archivedAt: legacyArchivedAt,
      source: 'zhilian-online-resume',
      responseSha256: legacySha256,
      charCount: legacyFullText.length,
      fullText: legacyFullText,
      sections: [],
      structured: {
        baseInfo: {
          name: '廖女士',
          sex: '女',
          age: '27',
          city: '664',
          company: '某科技公司',
          title: 'AI产品经理',
          industry: null,
          salary: '1.5万-2万/月',
          workYears: '3年工作经验',
          workStatus: null,
          refreshDate: null
        },
        jobWants: [
          { titles: ['AI产品经理'], industries: ['不限行业'], cities: ['538'], salary: '1.5万-2万/月', labels: [] },
          { titles: ['AI产品经理'], industries: ['不限行业'], cities: ['653'], salary: '1.5万-2万/月', labels: [] },
          { titles: ['AI产品经理'], industries: ['不限行业'], cities: ['639'], salary: '1.5万-2万/月', labels: [] }
        ],
        eduExperiences: [],
        workExperiences: [],
        projectExperiences: [],
        languages: [],
        tags: [],
        selfDescr: 'AI 产品方向',
        additionalInfo: null,
        credentialNames: [],
        researchExperiences: [],
        paperAchievements: [],
        brights: [],
        risks: [],
        intentionSummary: null
      },
      resumeDetailVo: {
        response: {
          code: 200,
          data: {
            user: {
              id: 1149148699,
              name: '廖女士',
              gender: 2,
              age: 27,
              workYears: 3,
              cityId: 664,
              cityName: '合肥',
              careerStateLabel: '离职-正在找工作'
            },
            resume: {
              number: uid,
              name: '校园简历',
              selfEvaluation: 'AI 产品方向，熟悉多模态大模型评测与工程落地。',
              purposes: [
                { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 538 },
                { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 653 },
                { jobTypeLabel: 'AI产品经理', industryLabel: '不限行业', salaryLabel: '1.5万-2万/月', jobNatureLabel: '全职', city: 639 }
              ],
              workExperiences: [
                {
                  orgName: '某科技公司',
                  jobTitle: 'AI产品经理',
                  workTimeLabel: '2023.07 - 至今',
                  description: '负责多模态智能体产品研发。'
                }
              ]
            }
          }
        }
      },
      intentionVo: null,
      resumeBrightRiskVo: null,
      completeness: null
    }

    const legacyProfile: TalentPoolCandidateProfile = {
      schemaVersion: 1,
      uid,
      platform: 'zhilian',
      candidateRef: 'ref_legacy_liao_99',
      candidateId: 'cid_legacy_99',
      resumeId: 'rid_legacy_99',
      encodeUsercId: null,
      name: '廖女士',
      city: '664',
      education: null,
      experienceYears: '3年工作经验',
      currentTitle: 'AI产品经理',
      company: '某科技公司',
      salary: '1.5万-2万/月',
      latestDecision: null,
      latestScore: null,
      latestJobTitle: null,
      latestRoundId: null,
      latestSummary: null,
      latestDraftReason: null,
      latestPushState: null,
      evaluationCount: 0,
      evaluations: [],
      hasOriginalResume: true,
      originalResumeSha256: legacySha256,
      originalResumeCharCount: legacyFullText.length,
      originalResumeArchivedAt: legacyArchivedAt,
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
      firstSeenAt: legacyArchivedAt,
      lastEvaluatedAt: legacyArchivedAt,
      updatedAt: legacyArchivedAt
    }

    await fs.writeFile(
      path.join(candidateDir, 'original-resume.json'),
      JSON.stringify(legacyResume, null, 2),
      'utf8'
    )
    await fs.writeFile(
      path.join(candidateDir, 'profile.json'),
      JSON.stringify(legacyProfile, null, 2),
      'utf8'
    )
    await fs.writeFile(
      store.getIndexFilePath(),
      JSON.stringify(
        {
          schemaVersion: 1,
          syncedAt: legacyArchivedAt,
          updatedAt: legacyArchivedAt,
          entries: {
            [entryKey]: {
              uid,
              dirName,
              platform: 'zhilian',
              candidateRef: 'ref_legacy_liao_99',
              candidateId: 'cid_legacy_99',
              resumeId: 'rid_legacy_99',
              name: '廖女士',
              city: '664',
              education: null,
              experienceYears: '3年工作经验',
              currentTitle: 'AI产品经理',
              company: '某科技公司',
              salary: '1.5万-2万/月',
              latestDecision: null,
              latestScore: null,
              latestJobTitle: null,
              latestRoundId: null,
              latestSummary: null,
              evaluationCount: 0,
              hasOriginalResume: true,
              originalResumeSha256: legacySha256,
              originalResumeCharCount: legacyFullText.length,
              originalResumeArchivedAt: legacyArchivedAt,
              attachmentVerified: false,
              attachmentFilename: null,
              attachmentSha256: null,
              latestPushStatus: null,
              firstSeenAt: legacyArchivedAt,
              lastEvaluatedAt: legacyArchivedAt,
              updatedAt: legacyArchivedAt
            }
          }
        },
        null,
        2
      ),
      'utf8'
    )

    // 1. Direct read via store.readOriginalResume
    const rehydrated = await store.readOriginalResume(uid, 'zhilian')
    expect(rehydrated).not.toBeNull()

    // Derived display fields cleanly re-hydrated
    expect(rehydrated!.structured.baseInfo.city).toBe('合肥')
    expect(rehydrated!.structured.baseInfo.workStatus).toBe('离职-正在找工作')
    expect(rehydrated!.structured.jobWants).toHaveLength(1)
    expect(rehydrated!.structured.jobWants[0]?.cities).toEqual(['上海', '杭州', '苏州'])
    expect(rehydrated!.fullText).toContain('离职-正在找工作')
    expect(rehydrated!.fullText).toContain(
      '期望职位：AI产品经理 | 期望城市：上海、杭州、苏州 | 期望行业：不限行业 | 期望薪资：1.5万-2万/月'
    )
    expect(rehydrated!.fullText).not.toMatch(/期望城市：\d+/)
    expect(rehydrated!.charCount).toBe(rehydrated!.fullText.length)
    expect(rehydrated!.sections.length).toBeGreaterThanOrEqual(2)
    expect(rehydrated!.sections.find((s) => s.id === 'jobWants')?.text).toContain('上海、杭州、苏州')

    // All provenance/audit metadata strictly untouched!
    expect(rehydrated!.responseSha256).toBe(legacySha256)
    expect(rehydrated!.archivedAt).toBe(legacyArchivedAt)
    expect(rehydrated!.requestId).toBe(legacyRequestId)
    expect(rehydrated!.uid).toBe(uid)
    expect(rehydrated!.candidateRef).toBe('ref_legacy_liao_99')
    expect(rehydrated!.candidateId).toBe('cid_legacy_99')
    expect(rehydrated!.resumeId).toBe('rid_legacy_99')
    expect(rehydrated!.jobId).toBe('CC836842350J40698026801')
    expect(rehydrated!.source).toBe('zhilian-online-resume')

    // 2. UI detail endpoint read via getTalentPoolCandidate also returns re-hydrated resume & translated city
    const detail = await store.getTalentPoolCandidate(`zhilian:${uid}`)
    expect(detail?.profile.city).toBe('合肥')
    expect(detail?.originalResume?.responseSha256).toBe(legacySha256)
    expect(detail?.originalResume?.archivedAt).toBe(legacyArchivedAt)
    expect(detail?.originalResume?.fullText).toContain('上海、杭州、苏州')

    // 3. Non-Zhilian archived resumes are NEVER altered by Zhilian re-hydration
    const liepinCopy: ArchivedOriginalResume = { ...legacyResume, platform: 'liepin' }
    expect(rehydrateArchivedZhilianResumeIfNeeded(liepinCopy)).toBe(liepinCopy)
  })

  it('translates raw numeric Zhilian city codes inside compact output projections (sourcing & jobs)', () => {
    const sourcingPayload: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'zhilian',
        page: 1,
        hasMore: false,
        items: [
          {
            platform: 'zhilian',
            uid: 'zl_num_city_1',
            candidateRef: 'zl_ref_num_1',
            resumeNumber: 'zl_ref_num_1',
            user: {
              id: 5001,
              name: '廖女士',
              gender: 2,
              age: 27,
              workYears: 3,
              cityId: 664,
              careerStateLabel: '在职-正在找工作'
            },
            resume: {
              number: 'zl_ref_num_1',
              name: '校园简历',
              purposes: [
                { jobTypeLabel: 'AI产品经理', city: 538, salaryLabel: '1.5万-2万/月' },
                { jobTypeLabel: 'AI产品经理', city: 653, salaryLabel: '1.5万-2万/月' },
                { jobTypeLabel: 'AI产品经理', city: 639, salaryLabel: '1.5万-2万/月' }
              ]
            }
          },
          {
            platform: 'zhilian',
            uid: 'zl_num_city_2',
            candidateRef: 'zl_ref_num_2',
            resumeNumber: 'zl_ref_num_2',
            user: {
              id: 5002,
              name: '王先生',
              cityId: 88999,
              cityName: '自定义科技城'
            },
            expectCity: '88999'
          }
        ]
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 90
    }

    const projectedSourcing = projectRecruitingSourcingOutput(sourcingPayload, {
      platform: 'zhilian'
    }) as { data: { items: Array<Record<string, unknown>> } }

    expect(projectedSourcing.data.items[0]?.city).toBe('合肥')
    expect(projectedSourcing.data.items[0]?.expectCity).toBe('上海、杭州、苏州')
    expect(projectedSourcing.data.items[0]?.activeStatus).toBe('在职-正在找工作')

    // Runtime user.cityId -> user.cityName translates expectCity even for custom code 88999
    expect(projectedSourcing.data.items[1]?.city).toBe('自定义科技城')
    expect(projectedSourcing.data.items[1]?.expectCity).toBe('自定义科技城')

    const jobsPayload: DshJsonValue = {
      ok: true,
      exitCode: 0,
      category: 'success',
      data: {
        platform: 'zhilian',
        response: {
          code: 200,
          data: [
            {
              jobNumber: 'CC100J9',
              jobTitle: 'AI产品经理',
              city: '664',
              salaryLabel: '15-25K'
            }
          ]
        }
      },
      errorCode: null,
      errorMessage: null,
      signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
      durationMs: 55
    }
    const projectedJobs = projectRecruitingJobsOutput(jobsPayload, { platform: 'zhilian' }) as {
      data: { jobs: Array<{ city: string }> }
    }
    expect(projectedJobs.data.jobs[0]?.city).toBe('合肥')
  })
})

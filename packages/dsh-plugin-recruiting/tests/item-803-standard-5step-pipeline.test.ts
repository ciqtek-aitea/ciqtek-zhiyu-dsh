import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assessJobPromptQuality,
  buildSanitizedAttachmentSummary,
  compactCalibrationFollowUpHandle,
  ConfigStore,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  evaluateCandidateGreetHardRedlines,
  evaluateGhostAttachmentSettlement,
  evaluatePreSourcingCalibrationGate,
  evaluateWidePoolSliceFeedback,
  executeStaleInboxBacklogSettlement,
  InboxReconcileStore,
  isPlaceholderJobKey,
  isPureNetworkFailureError,
  JOB_PROMPT_DUPLICATE_CONFLICT_CODE,
  JOB_PROMPT_INCOMPLETE_BLOCKED_CODE,
  JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE,
  JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE,
  JobPromptStore,
  MAX_SYNC_PLATFORM_MARK_READ_BATCH,
  mergeChatRequirementIntoPrompt,
  parseJobPromptHardRedlines,
  planZhilianPreSearchSlices,
  redactAttachmentSummaryPii,
  resolveInboxCandidateRealJob,
  RoundHygieneSupervisor,
  ScheduleRetrySupervisor,
  ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE,
  type ActiveScheduleSummary,
  type ArchivedOriginalResume,
  type InboxThreadReconcileRecord
} from '../src/host/index.js'
import { inspectLocalCandidateLedger, projectCompactInboxOutput } from '../src/host/services/compact-card-projector.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

/** Builds a genuine minimal DOCX (ZIP containing `word/document.xml`) with zero external dependencies. */
function buildMinimalDocxBuffer(paragraphs: string[]): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('') +
    '</w:body></w:document>'
  const nameBuf = Buffer.from('word/document.xml', 'utf8')
  const rawBuf = Buffer.from(xml, 'utf8')
  const compressed = deflateRawSync(rawBuf)

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(8, 8)
  localHeader.writeUInt32LE(compressed.length, 18)
  localHeader.writeUInt32LE(rawBuf.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  const localPart = Buffer.concat([localHeader, nameBuf, compressed])

  const cdHeader = Buffer.alloc(46)
  cdHeader.writeUInt32LE(0x02014b50, 0)
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(8, 10)
  cdHeader.writeUInt32LE(compressed.length, 20)
  cdHeader.writeUInt32LE(rawBuf.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42)
  const cdPart = Buffer.concat([cdHeader, nameBuf])

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdPart.length, 12)
  eocd.writeUInt32LE(localPart.length, 16)

  return Buffer.concat([localPart, cdPart, eocd])
}

const VALID_ZHILIAN_SNAPSHOT = {
  url: 'https://rd6.zhaopin.com/app/recommend',
  userAgent: 'Chrome/134',
  cookies: [
    { name: 'at', value: 'zl-at-token', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'zl-rt-token', domain: '.zhaopin.com', path: '/' }
  ]
}

const COMPLETE_CALIBRATED_PROMPT = [
  '【核心岗位要求】负责高精度低温制冷与精密测控系统硬件研发，熟悉 FPGA/高速 ADC/低噪声模拟前端或低温恒温器整机集成，具备 3 年以上量产仪器工程落地经验，能独立完成原理图、PCB 调试及整机联调。',
  '【学历与背景】硕士及以上学历优先，电子工程、仪器科学、自动化或物理相关专业，有科研仪器、医疗影像设备或半导体检测设备研发经验者加分。',
  '【明确排除项】不考虑纯软件或纯运维背景；排除无硬件原理图实战经历人员；不考虑仅做过消费电子简单贴片维护的候选人；排除 2027 届在校生。'
].join('\n')

function makeCompleteZhilianResume(
  uid: string,
  name: string,
  opts?: { company?: string; edu?: string }
): Record<string, unknown> {
  const company = opts?.company ?? '华东精密仪器有限公司'
  const edu = opts?.edu ?? '硕士'
  const text = [
    `姓名：${name} | 学历：${edu} | 5年工作经验 | 离职-随时到岗`,
    `【教育背景】2017-2020 合肥某高校 仪器科学与技术 ${edu}`,
    `【工作经历】2020-2026 ${company} 资深硬件研发工程师：主导多通道低噪声数据采集卡与精密温控系统硬件研发，独立完成原理图、10层PCB设计、FPGA时序联调、EMC整改与量产交付，解决微弱信号信噪比瓶颈并完成自动化产测工装开发。`,
    '【项目经历】2023-2025 高稳定性低温测控主机研发：负责模拟前端调理、24位ADC采集链路与低温传感器接口电路，系统噪声指标优于预期30%。'
  ].join('\n')
  return {
    uid,
    candidateRef: uid,
    name,
    baseInfo: {
      name,
      education: edu,
      company,
      workYears: '5年',
      age: '30岁'
    },
    workExperiences: [
      {
        company,
        title: '资深硬件研发工程师',
        description:
          '主导多通道低噪声数据采集卡与精密温控系统硬件研发，完成原理图、10层PCB设计、FPGA时序联调与量产交付。'
      }
    ],
    educations: [{ school: '合肥某高校', degree: edu, major: '仪器科学与技术' }],
    completeness: { hasFullResume: true, text },
    fullText: text
  }
}

describe('Item #803 Standard 5-Step Pipeline & Calibration Studio Single Source of Truth', () => {
  describe('Step 1: Calibration Truth Gate, Dedup/Anti-Overwrite, Chat Requirement Merge & Tenant-Neutral Redlines', () => {
    it('assesses prompt completeness (>=200 chars + core requirements + exclusion clause)', () => {
      const tooShort = assessJobPromptQuality('招一名硬件工程师，熟悉电路设计，不考虑纯软件。')
      expect(tooShort.isComplete).toBe(false)
      expect(tooShort.effectiveCharCount).toBeLessThan(200)
      expect(tooShort.missingReasons.length).toBeGreaterThan(0)

      const noExclusion = assessJobPromptQuality(
        '负责高精度精密仪器整机硬件架构设计与量产落地，熟练掌握高速数字电路、低噪声模拟前端、多通道信号采集、嵌入式控制系统以及工业级电磁兼容设计与整改流程，具备五年以上独立带队完成从需求拆解到小批试产全周期的资深研发经验，熟悉仪器仪表行业可靠性测试规范与供应链协同与质量验证。'
      )
      expect(noExclusion.isComplete).toBe(false)
      expect(noExclusion.hasExclusionCriteria).toBe(false)

      const complete = assessJobPromptQuality(COMPLETE_CALIBRATED_PROMPT)
      expect(complete.isComplete).toBe(true)
      expect(complete.missingReasons).toEqual([])
      expect(complete.hasExclusionCriteria).toBe(true)
    })

    it('deduplicates same (platform, accountId, normalizedJobTitle), blocks short overwrite of complete prompt, preserves distinct campus/social tracks, and prioritizes complete prompt over legacy stub', async () => {
      const dir = await makeTempDir('item803-s1-store-')
      const store = new JobPromptStore({ configStore: new ConfigStore({ hrWorkspace: dir }) })

      // 1. Save complete prompt under jobId A
      const savedA = await store.upsert({
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-001',
        jobTitle: '低温硬件工程师',
        prompt: COMPLETE_CALIBRATED_PROMPT,
        excludedCompanies: ['星辰精密科技'],
        calibrationStatus: 'calibrated'
      })
      expect(savedA.excludedCompanies).toEqual(['星辰精密科技'])

      // 2a. Upsert same normalized title (extra spaces) WITHOUT jobId -> converges directly into savedA.jobKey!
      const savedConverged = await store.upsert({
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '  低温硬件工程师  ',
        prompt: `${COMPLETE_CALIBRATED_PROMPT}\n补充：熟悉真空腔体接口者加分。`,
        calibrationStatus: 'calibrated'
      })
      expect(savedConverged.jobKey).toBe(savedA.jobKey)
      expect((await store.list()).length).toBe(1)

      // 2b. Title-only draft later bound to a concrete jobId retires the title-only duplicate cleanly!
      const titleOnlyDraft = await store.upsert({
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '低温测试工程师',
        prompt: COMPLETE_CALIBRATED_PROMPT,
        calibrationStatus: 'calibrating'
      })
      expect(titleOnlyDraft.jobKey).toContain('zhilian:title:')
      const boundConcrete = await store.upsert({
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-TEST-01',
        jobTitle: '低温测试工程师',
        prompt: `${COMPLETE_CALIBRATED_PROMPT}\n补充：熟悉真空腔体测试与自动化标定。`,
        calibrationStatus: 'calibrated'
      })
      expect(boundConcrete.jobKey).toBe('zhilian:ZL-TEST-01')
      expect((await store.list()).filter((i) => i.jobTitle === '低温测试工程师')).toHaveLength(1)
      const savedB = savedConverged

      // 3. Distinct recruitment track (campus vs social) MUST stay separate!
      const savedCampus = await store.upsert({
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-CAMPUS',
        jobTitle: '低温硬件工程师（27届校招）',
        prompt: COMPLETE_CALIBRATED_PROMPT,
        calibrationStatus: 'calibrating'
      })
      expect(savedCampus.jobKey).not.toBe(savedB.jobKey)
      expect((await store.list()).length).toBe(3)

      // 4. Short stub overwrite of complete prompt MUST be blocked unless confirmShrink: true
      await expect(
        store.upsert({
          jobKey: savedB.jobKey,
          platform: 'zhilian',
          accountId: 'default',
          jobTitle: '低温硬件工程师',
          prompt: '本科以上，熟悉电路。',
          calibrationStatus: 'calibrated'
        })
      ).rejects.toMatchObject({ code: JOB_PROMPT_SHORT_OVERWRITE_BLOCKED_CODE })

      // 5. Legacy pre-existing duplicate on disk (complete + short stub) resolves complete automatically
      const filePath = path.join(dir, '.workbench', 'job-prompts.json')
      const rawDoc = JSON.parse(await fs.readFile(filePath, 'utf8')) as {
        schemaVersion: number
        updatedAt: string
        items: Array<Record<string, unknown>>
      }
      rawDoc.items.push({
        jobKey: 'zhilian:ZL-STUB-LEGACY',
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-STUB-LEGACY',
        jobTitle: '低温硬件工程师',
        prompt: '短残缺占位版',
        version: 1,
        calibrationStatus: 'calibrated',
        updatedAt: '2026-12-28T12:00:00.000Z'
      })
      await fs.writeFile(filePath, JSON.stringify(rawDoc, null, 2), 'utf8')

      const resolved = await store.resolveForJob({
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '低温硬件工程师'
      })
      expect(resolved.hasPrompt).toBe(true)
      expect(resolved.matched?.jobKey).toBe(savedB.jobKey)
      expect(resolved.matched?.prompt.length).toBeGreaterThanOrEqual(200)

      // Gate allows when 1 complete + 1 legacy stub exist (complete wins deterministically!)
      const gateWithStubDup = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '低温硬件工程师',
        action: 'search'
      })
      expect(gateWithStubDup.allowed).toBe(true)

      // Conflicting duplicate: TWO complete prompts with same normalized title MUST block!
      rawDoc.items.push({
        jobKey: 'zhilian:ZL-DUP-COMPLETE',
        platform: 'zhilian',
        accountId: 'default',
        jobId: 'ZL-DUP-COMPLETE',
        jobTitle: '低温硬件工程师',
        prompt: `${COMPLETE_CALIBRATED_PROMPT}\n另一个独立完整版本要求，具备十层板高速设计经验。`,
        version: 2,
        calibrationStatus: 'calibrated',
        updatedAt: '2026-12-28T12:05:00.000Z'
      })
      await fs.writeFile(filePath, JSON.stringify(rawDoc, null, 2), 'utf8')

      const gateConflict = await evaluatePreSourcingCalibrationGate({
        jobPromptStore: store,
        platform: 'zhilian',
        accountId: 'default',
        jobTitle: '低温硬件工程师',
        action: 'recommend'
      })
      expect(gateConflict.allowed).toBe(false)
      expect(gateConflict.code).toBe(JOB_PROMPT_DUPLICATE_CONFLICT_CODE)
      expect((gateConflict.details?.conflictingJobKeys as string[] | undefined)?.length).toBe(2)
    })

    it('enforces pre-sourcing gate on recommend/search/greet(execute:true) while allowing complete drafts and NEVER blocking inbox/history/attachments/download/resume/send', async () => {
      const dir = await makeTempDir('item803-s1-gate-e2e-')
      let networkSubcommands: string[] = []
      const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
        const sub = args[1] ?? ''
        networkSubcommands.push(sub)
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountId: 'zl-acc-1', accountName: '测试HR', companyName: '示例科技' }
            }),
            stderr: ''
          }
        }
        if (sub === 'inbox' || sub === 'conversations' || sub === 'jobs' || sub === 'quota') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
        }
        if (sub === 'recommend' || sub === 'search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ uid: 'u-1', name: '候选人甲' }], totalCount: 1 }
            }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: makeCompleteZhilianResume('u-1', '候选人甲') }),
            stderr: ''
          }
        }
        if (sub === 'greet') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      })

      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        cliExecutor,
        enforceCalibrationTruthGate: true,
        sleep: async () => undefined
      })

      try {
        await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

        // (a) Missing prompt -> recommend & search blocked at 0 network CLI calls!
        networkSubcommands = []
        const recBlocked = (await host.toolRegistry.invokeTool('recruit_channel_recommend', {
          platform: 'zhilian',
          jobId: 'ZL-MISSING',
          extraInput: { jobTitle: '未知新岗位' }
        })) as { ok: boolean; errorCode?: string }
        expect(recBlocked.ok).toBe(false)
        expect(recBlocked.errorCode).toBe(JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE)

        const searchBlocked = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-MISSING',
          keyword: '低温',
          extraInput: { jobTitle: '未知新岗位' }
        })) as { ok: boolean; errorCode?: string }
        expect(searchBlocked.ok).toBe(false)
        expect(searchBlocked.errorCode).toBe(JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE)
        expect(networkSubcommands.filter((s) => s === 'recommend' || s === 'search')).toEqual([])

        // (b) Non-sourcing tools MUST NOT be blocked even with zero prompts!
        const inboxAllowed = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
          platform: 'zhilian'
        })) as { ok: boolean }
        expect(inboxAllowed.ok).toBe(true)

        const jobsAllowed = (await host.toolRegistry.invokeTool('recruit_channel_jobs', {
          platform: 'zhilian'
        })) as { ok: boolean }
        expect(jobsAllowed.ok).toBe(true)

        const schemaAllowed = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          schemaOnly: true
        })) as { ok: boolean }
        expect(schemaAllowed.ok).toBe(true)

        const resumeAllowed = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
          platform: 'zhilian',
          candidateRef: 'u-1',
          jobId: 'ZL-MISSING',
          execute: true
        })) as { ok: boolean }
        expect(resumeAllowed.ok).toBe(true)

        // Greet execute:true with missing prompt MUST block!
        const greetBlocked = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
          platform: 'zhilian',
          candidateRef: 'u-1',
          jobId: 'ZL-MISSING',
          greetingText: '您好，看到您的硬件研发经验很匹配，方便沟通了解吗？',
          execute: true
        })) as { ok: boolean; errorCode?: string }
        expect(greetBlocked.ok).toBe(false)
        expect(greetBlocked.errorCode).toBe(JOB_PROMPT_REQUIRED_BEFORE_SOURCING_CODE)

        // (c) Incomplete stub calibrated prompt (<200 chars) MUST block with JOB_PROMPT_INCOMPLETE_BLOCKED!
        await host.jobPromptStore.upsert({
          platform: 'zhilian',
          accountId: 'default',
          jobId: 'ZL-STUB',
          jobTitle: '残缺岗位',
          prompt: '本科及以上，3年经验。',
          calibrationStatus: 'calibrated'
        })
        const stubBlocked = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-STUB',
          keyword: '低温',
          extraInput: { jobTitle: '残缺岗位' }
        })) as { ok: boolean; errorCode?: string }
        expect(stubBlocked.ok).toBe(false)
        expect(stubBlocked.errorCode).toBe(JOB_PROMPT_INCOMPLETE_BLOCKED_CODE)

        // (d) Complete `calibrating` draft (>=200 chars + exclusions) ALLOWS small-batch sourcing!
        await host.jobPromptStore.upsert({
          platform: 'zhilian',
          accountId: 'default',
          jobId: 'ZL-DRAFT-OK',
          jobTitle: '低温硬件工程师',
          prompt: COMPLETE_CALIBRATED_PROMPT,
          calibrationStatus: 'calibrating'
        })
        const draftSearchOk = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-DRAFT-OK',
          keyword: '低温',
          extraInput: { jobTitle: '低温硬件工程师' }
        })) as { ok: boolean }
        expect(draftSearchOk.ok).toBe(true)

        const draftGreetOk = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
          platform: 'zhilian',
          candidateRef: 'u-1',
          jobId: 'ZL-DRAFT-OK',
          greetingText: '您好，看到您的低噪声硬件与FPGA联调经验很匹配，方便沟通一下吗？',
          execute: true
        })) as { ok: boolean }
        expect(draftGreetOk.ok).toBe(true)
      } finally {
        host.dispose()
      }
    })

    it('merges HR chat requirements into calibration draft via recruit_job_prompt_save(merge_chat_requirement) and enforces tenant-neutral excludedCompanies & minEducation redlines', async () => {
      const dir = await makeTempDir('item803-s1-merge-')
      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
        sleep: async () => undefined
      })

      try {
        await host.jobPromptStore.upsert({
          jobKey: 'all:title:cryo-hw',
          platform: 'all',
          jobTitle: '低温硬件工程师',
          prompt: COMPLETE_CALIBRATED_PROMPT,
          calibrationStatus: 'calibrated'
        })

        const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
        const saveTool = tools.find((t) => t.name === 'recruit_job_prompt_save')!
        const mergedOut = (await saveTool.execute(
          {
            jobKey: 'all:title:cryo-hw',
            platform: 'all',
            jobTitle: '低温硬件工程师',
            updateMode: 'merge_chat_requirement',
            prompt: '仅招硕士及以上，不挖星辰精密与启明光电在职人员',
            excludedCompanies: ['星辰精密', '启明光电']
          },
          { callId: 'c-merge', name: 'recruit_job_prompt_save', arguments: {}, signal: new AbortController().signal }
        )) as {
          ok: boolean
          calibrationStatus: string
          record: { prompt: string; excludedCompanies?: string[]; calibrationStatus?: string }
          qualityAssessment: { isComplete: boolean }
        }
        expect(mergedOut.ok).toBe(true)
        expect(mergedOut.calibrationStatus).toBe('calibrating')
        expect(mergedOut.record.prompt).toContain('负责高精度低温制冷')
        expect(mergedOut.record.prompt).toContain('【对话补充要求（校准台草稿 · 请 HR 确认）】')
        expect(mergedOut.record.prompt).toContain('不挖星辰精密与启明光电在职人员')
        expect(mergedOut.record.excludedCompanies).toEqual(['星辰精密', '启明光电'])
        expect(mergedOut.qualityAssessment.isComplete).toBe(true)

        // Direct merge helper sanity
        const mergedHelper = mergeChatRequirementIntoPrompt(
          COMPLETE_CALIBRATED_PROMPT,
          '新增：必须具备量产 EMC 整改经验'
        )
        expect(mergedHelper).toContain('新增：必须具备量产 EMC 整改经验')

        // Generic excludedCompanies redline blocks matching company and allows unrelated company (0 hardcoded company names)
        const excludedCand = makeCompleteZhilianResume('u-ex', '候选人排', {
          company: '星辰精密科技有限公司',
          edu: '硕士'
        })
        const evalExcluded = evaluateCandidateGreetHardRedlines({
          resume: {
            fullText: String(excludedCand.fullText),
            structured: {
              baseInfo: excludedCand.baseInfo as Record<string, unknown>,
              workExperiences: excludedCand.workExperiences as Array<Record<string, unknown>>,
              educations: excludedCand.educations as Array<Record<string, unknown>>
            },
            charCount: String(excludedCand.fullText).length
          } as unknown as ArchivedOriginalResume,
          jobPromptText: mergedOut.record.prompt,
          jobTitle: '低温硬件工程师',
          excludedCompanies: mergedOut.record.excludedCompanies
        })
        expect(evalExcluded.allowed).toBe(false)
        expect(evalExcluded.violations.some((v) => v.type === 'excluded_company_matched')).toBe(true)

        // minEducation blocks strictly lower known education (bachelor < master)
        const bachelorCand = makeCompleteZhilianResume('u-ba', '候选人本', {
          company: '某独立仪器厂',
          edu: '本科'
        })
        const evalLowEdu = evaluateCandidateGreetHardRedlines({
          resume: {
            fullText: String(bachelorCand.fullText),
            structured: {
              baseInfo: bachelorCand.baseInfo as Record<string, unknown>,
              workExperiences: bachelorCand.workExperiences as Array<Record<string, unknown>>,
              educations: bachelorCand.educations as Array<Record<string, unknown>>
            },
            charCount: String(bachelorCand.fullText).length
          } as unknown as ArchivedOriginalResume,
          jobPromptText: `${COMPLETE_CALIBRATED_PROMPT}\n学历硬门槛：必须硕士及以上学历。`,
          jobTitle: '低温硬件工程师'
        })
        expect(evalLowEdu.allowed).toBe(false)
        expect(evalLowEdu.violations.some((v) => v.type === 'education_below_minimum')).toBe(true)

        // Unknown education NEVER false-blocks!
        const unknownEduText =
          '主导多通道低噪声数据采集卡与精密温控系统硬件研发，独立完成原理图、10层PCB设计、FPGA时序联调、EMC整改与量产交付，具备六年以上精密仪器研发经验。'
        const evalUnknownEdu = evaluateCandidateGreetHardRedlines({
          resume: {
            fullText: unknownEduText,
            structured: {
              baseInfo: { name: '候选人未标学历', company: '某独立仪器厂' },
              workExperiences: [{ company: '某独立仪器厂', title: '硬件研发工程师', description: unknownEduText }]
            },
            charCount: unknownEduText.length
          } as unknown as ArchivedOriginalResume,
          jobPromptText: `${COMPLETE_CALIBRATED_PROMPT}\n学历硬门槛：必须硕士及以上学历。`,
          jobTitle: '低温硬件工程师'
        })
        expect(evalUnknownEdu.allowed).toBe(true)
      } finally {
        host.dispose()
      }
    })
  })

  describe('Step 2: Silent Stale Inbox Backlog Settlement & Ghost Attachment Auto-Settlement', () => {
    it('supports preview -> confirmed L1 zero-network stale_archived (protecting <72h & active pending attachments), wakes on newer message, and caps L2 serial mark-read at <=20 without ever sending messages', async () => {
      const dir = await makeTempDir('item803-s2-stale-')
      const nowMs = Date.parse('2026-12-28T10:00:00.000Z')
      const store = new InboxReconcileStore({
        workbenchDir: path.join(dir, '.workbench'),
        now: () => nowMs
      })
      const old20dMs = nowMs - 20 * 86_400_000
      const recent12hMs = nowMs - 12 * 3_600_000

      // Seed 25 stale threads (>14d) + 1 recent active reply (<72h) + 1 active-job pending attachment + 1 offline-job pending attachment
      const items = [
        ...Array.from({ length: 25 }, (_, i) => ({
          uid: `u-stale-${i}`,
          candidateRef: `ref-stale-${i}`,
          jobId: 'job-active-1',
          jobTitle: '在招岗位',
          unreadCount: 1,
          lastMsgTimeMs: old20dMs,
          lastSenderType: 'CANDIDATE' as const
        })),
        {
          uid: 'u-recent-active',
          candidateRef: 'ref-recent',
          jobId: 'job-active-1',
          jobTitle: '在招岗位',
          unreadCount: 1,
          lastMsgTimeMs: recent12hMs,
          lastSenderType: 'CANDIDATE' as const
        },
        {
          uid: 'u-active-pending-att',
          candidateRef: 'ref-active-att',
          jobId: 'job-active-1',
          jobTitle: '在招岗位',
          unreadCount: 1,
          hasExplicitAttachmentCard: true,
          lastMsgTimeMs: old20dMs,
          lastSenderType: 'CANDIDATE' as const
        },
        {
          uid: 'u-offline-pending-att',
          candidateRef: 'ref-offline-att',
          jobId: 'job-offline-9',
          jobTitle: '已下线老岗位',
          unreadCount: 1,
          hasExplicitAttachmentCard: true,
          lastMsgTimeMs: old20dMs,
          lastSenderType: 'CANDIDATE' as const
        }
      ]
      await store.recordObservedThreads('boss', 'default', items)

      // 1. Preview protects recent (<72h) and active-job pending attachment, includes 25 stale + 1 offline-job
      const preview = await executeStaleInboxBacklogSettlement(
        { reconcileStore: store, offlineJobIds: new Set(['job-offline-9']) },
        { platform: 'boss', accountId: 'default', accountLabel: 'BOSS主号', confirmedByUser: false, nowMs }
      )
      expect(preview.ok).toBe(true)
      expect(preview.mode).toBe('preview')
      expect(preview.eligibleCount).toBe(26)
      expect(preview.protectedRecentCount).toBe(1)
      expect(preview.protectedActiveAttachmentCount).toBe(1)

      // 2. Confirmed L1 (zero network): marks 26 threads stale_archived
      const markReadSpy = vi.fn()
      const execL1 = await executeStaleInboxBacklogSettlement(
        { reconcileStore: store, offlineJobIds: new Set(['job-offline-9']), markReadSingle: markReadSpy },
        {
          platform: 'boss',
          accountId: 'default',
          accountLabel: 'BOSS主号',
          confirmedByUser: true,
          syncPlatformRead: false,
          nowMs
        }
      )
      expect(execL1.ok).toBe(true)
      expect(execL1.mode).toBe('executed')
      expect(execL1.settledLocalCount).toBe(26)
      expect(markReadSpy).not.toHaveBeenCalled()

      const afterL1Threads = await store.listThreadsForSlot('boss', 'default')
      const remainingNeedsReply = afterL1Threads.filter((t) => t.replyTriageState === 'needs_reply')
      expect(remainingNeedsReply.map((t) => t.uid)).toEqual(['u-recent-active'])

      // 3. Watermark auto-wakeup: if u-stale-0 sends a brand-new message after settlement -> immediately wakes!
      await store.recordObservedThreads('boss', 'default', [
        {
          uid: 'u-stale-0',
          candidateRef: 'ref-stale-0',
          jobId: 'job-active-1',
          jobTitle: '在招岗位',
          unreadCount: 1,
          lastMsgTimeMs: nowMs + 60_000,
          lastSenderType: 'CANDIDATE'
        }
      ])
      const woken = await store.getThread('boss', 'default', 'u-stale-0')
      expect(woken?.replyTriageState).toBe('needs_reply')

      // 4. Confirmed L2 (syncPlatformRead: true, maxPlatformMarkRead: 50) caps strictly at 20 and stops immediately on risk
      const store2 = new InboxReconcileStore({
        workbenchDir: path.join(await makeTempDir('item803-s2-l2-'), '.workbench'),
        now: () => nowMs
      })
      await store2.recordObservedThreads('boss', 'default', items.slice(0, 25))
      let callIdx = 0
      const markReadL2 = vi.fn(async () => {
        callIdx += 1
        if (callIdx === 3) {
          return {
            ok: false,
            exitCode: 2,
            category: 'risk_block' as const,
            data: null,
            rawStdout: '',
            rawStderr: 'captcha',
            errorCode: 'RISK_CONTROL',
            errorMessage: '触发滑块校验',
            signal: {
              exitCode: 2,
              category: 'risk_block' as const,
              kind: 'risk_block' as const,
              isRiskBlocked: true,
              isAuthLost: false,
              retryable: false,
              code: 'RISK_CONTROL',
              chineseReason: '触发风控校验'
            },
            durationMs: 10
          }
        }
        return {
          ok: true,
          exitCode: 0,
          category: 'ok' as const,
          data: {},
          rawStdout: '{}',
          rawStderr: '',
          errorCode: null,
          errorMessage: null,
          signal: {
            exitCode: 0,
            category: 'ok' as const,
            kind: 'ok' as const,
            isRiskBlocked: false,
            isAuthLost: false,
            retryable: false,
            code: 'OK',
            chineseReason: 'OK'
          },
          durationMs: 10
        }
      })
      const execL2 = await executeStaleInboxBacklogSettlement(
        { reconcileStore: store2, markReadSingle: markReadL2 },
        {
          platform: 'boss',
          accountId: 'default',
          accountLabel: 'BOSS主号',
          confirmedByUser: true,
          syncPlatformRead: true,
          maxPlatformMarkRead: 50,
          nowMs
        }
      )
      expect(MAX_SYNC_PLATFORM_MARK_READ_BATCH).toBe(20)
      expect(execL2.settledLocalCount).toBe(25)
      expect(execL2.platformMarkReadAttempted).toBe(3)
      expect(execL2.platformMarkReadSucceeded).toBe(2)
      expect(execL2.platformMarkReadStoppedReason).toBe('RISK_CONTROL')
    })

    it('settles Zhilian SESSION_HISTORY_UNAVAILABLE ghost attachments after >=2 cross-round failures (>14d) and BOSS pending_accept after >=3 failures (>7d), auto-waking on newer message', async () => {
      const dir = await makeTempDir('item803-s2-ghost-')
      const nowMs = Date.parse('2026-12-28T10:00:00.000Z')
      const store = new InboxReconcileStore({
        workbenchDir: path.join(dir, '.workbench'),
        now: () => nowMs
      })
      const old20dMs = nowMs - 20 * 86_400_000

      await store.recordObservedThreads('zhilian', 'default', [
        {
          uid: 'zl-ghost-1',
          candidateRef: 'zl-ghost-1',
          jobId: 'job-1',
          jobTitle: '硬件工程师',
          hasExplicitAttachmentCard: true,
          lastMsgTimeMs: old20dMs,
          lastSenderType: 'CANDIDATE'
        }
      ])

      // Failure #1 -> stays pending_download (count=1)
      const r1 = await store.recordHistoryUnavailable(
        'zhilian',
        'default',
        'zl-ghost-1',
        'SESSION_HISTORY_UNAVAILABLE',
        nowMs
      )
      expect(r1.settledAsStaleUnrecoverable).toBe(false)
      expect(r1.thread?.attachmentState).toBe('pending_download')
      expect(r1.thread?.historyUnavailableCount).toBe(1)

      // Failure #2 within 2 minutes (same round!) -> does NOT increment or settle!
      const r2SameRound = await store.recordHistoryUnavailable(
        'zhilian',
        'default',
        'zl-ghost-1',
        'SESSION_HISTORY_UNAVAILABLE',
        nowMs + 120_000
      )
      expect(r2SameRound.settledAsStaleUnrecoverable).toBe(false)
      expect(r2SameRound.thread?.historyUnavailableCount).toBe(1)

      // Failure #2 in a NEW round (>5 minutes later) -> settles to stale_unrecoverable!
      const r2NextRound = await store.recordHistoryUnavailable(
        'zhilian',
        'default',
        'zl-ghost-1',
        'SESSION_HISTORY_UNAVAILABLE',
        nowMs + 10 * 60_000
      )
      expect(r2NextRound.settledAsStaleUnrecoverable).toBe(true)
      expect(r2NextRound.thread?.attachmentState).toBe('stale_unrecoverable')

      // Excluded from compact inbox pending attachment projection
      const ledgerIndex = await inspectLocalCandidateLedger('zhilian', dir, undefined, 'default')
      const projected = await projectCompactInboxOutput({
        platform: 'zhilian',
        accountId: 'default',
        rawData: { items: [{ uid: 'zl-ghost-1', name: '智联幽灵人选', hasAttachment: true }] },
        ledgerIndex,
        threadStates: new Map([['zl-ghost-1', r2NextRound.thread!]])
      })
      expect(projected.items[0]?.attachmentState).toBe('stale_unrecoverable')
      expect(projected.reconcileSummary?.pendingDownloadCount ?? 0).toBe(0)

      // Auto-wakeup when candidate sends a brand-new message!
      await store.recordObservedThreads('zhilian', 'default', [
        {
          uid: 'zl-ghost-1',
          candidateRef: 'zl-ghost-1',
          jobId: 'job-1',
          jobTitle: '硬件工程师',
          hasExplicitAttachmentCard: true,
          lastMsgTimeMs: nowMs + 20 * 60_000,
          lastSenderType: 'CANDIDATE'
        }
      ])
      const woken = await store.getThread('zhilian', 'default', 'zl-ghost-1')
      expect(woken?.attachmentState).toBe('pending_download')

      // Pure evaluator check for BOSS pending_accept (>=3 failures & >7d)
      const bossRec: InboxThreadReconcileRecord = {
        platform: 'boss',
        accountId: 'default',
        uid: 'boss-g1',
        attachmentState: 'pending_accept',
        replyTriageState: 'needs_download',
        lastSeenMsgTimeMs: nowMs - 10 * 86_400_000,
        historyUnavailableCount: 3,
        lastHistoryUnavailableCode: 'ACCEPT_ATTACHMENT_EXPIRED',
        recordVersion: 1,
        updatedAtMs: nowMs
      }
      const bossEval = evaluateGhostAttachmentSettlement(bossRec, nowMs)
      expect(bossEval.shouldSettle).toBe(true)
    })
  })

  describe('Step 3: Zhilian Calibration-Driven Hard-Condition Auto-Slicing & Wide-Pool Spin Guard', () => {
    it('auto-injects careerStatuses and educations from calibrated prompt without touching expectedCityIds, respects explicit overrides, exempts campus roles, and guards page >=3 unsliced wide-pool spin', async () => {
      // 1. Unit planner: social prompt with resigned-only + master floor
      const rulesSocial = parseJobPromptHardRedlines(
        `${COMPLETE_CALIBRATED_PROMPT}\n只招已离职，必须硕士及以上学历。`,
        '低温硬件工程师'
      )
      const planSocial = planZhilianPreSearchSlices({ rules: rulesSocial, rawInput: {} })
      const socialFilters = (planSocial.patchedInput?.filters ?? {}) as Record<string, unknown>
      expect(socialFilters.careerStatuses).toEqual(['1'])
      expect(socialFilters.educations).toEqual(['3', '10', '1'])
      expect(socialFilters.expectedCityIds).toBeUndefined()
      expect(planSocial.autoAppliedSlices.map((s) => s.field)).toEqual(['careerStatuses', 'educations'])

      // 2. Explicit caller override MUST NOT be overwritten
      const planOverride = planZhilianPreSearchSlices({
        rules: rulesSocial,
        rawInput: { filters: { careerStatuses: [], educations: ['4'] } }
      })
      const overrideFilters = (planOverride.patchedInput?.filters ?? {}) as Record<string, unknown>
      expect(overrideFilters.careerStatuses).toEqual([])
      expect(overrideFilters.educations).toEqual(['4'])
      expect(planOverride.autoAppliedSlices).toEqual([])

      // 3. Campus role MUST NEVER auto-inject social resigned-only careerStatuses
      const rulesCampus = parseJobPromptHardRedlines(
        '2027届校招算法工程师，硕士及以上，仅限已离职优先，不考虑无科研经历者。',
        '27届校招算法工程师'
      )
      expect(rulesCampus.isCampusRole).toBe(true)
      const planCampus = planZhilianPreSearchSlices({ rules: rulesCampus, rawInput: {} })
      const campusFilters = (planCampus.patchedInput?.filters ?? {}) as Record<string, unknown>
      expect(campusFilters.careerStatuses).toBeUndefined()
      expect(campusFilters.educations).toEqual(['3', '10', '1'])

      // 4. Wide-pool feedback evaluation (>5000 unsliced)
      const fb = evaluateWidePoolSliceFeedback({
        platform: 'zhilian',
        foundTotal: 12_000,
        appliedFilters: {},
        rules: rulesSocial,
        pageNo: 1,
        consecutiveZeroReadPages: 1
      })
      expect(fb.directive?.isUnslicedWidePool).toBe(true)
      expect(fb.directive?.messageZh).toContain('12000')

      // 5. End-to-end recruit_channel_search: page>=3 unsliced wide-pool spin block + escape with slice
      const dir = await makeTempDir('item803-s3-e2e-')
      const capturedInputs: Array<Record<string, unknown>> = []
      const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountId: 'zl-1', accountName: 'HR' } }),
            stderr: ''
          }
        }
        if (sub === 'search') {
          const idx = args.indexOf('--input')
          if (idx >= 0 && args[idx + 1]) {
            capturedInputs.push(JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>)
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                foundTotal: 8800,
                totalCount: 8800,
                items: [{ uid: `zl-u-${capturedInputs.length}`, name: '宽池候选人' }]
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
        enforceCalibrationTruthGate: true,
        sleep: async () => undefined
      })

      try {
        await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)
        await host.jobPromptStore.upsert({
          platform: 'zhilian',
          accountId: 'default',
          jobId: 'ZL-WIDE',
          jobTitle: '宽池测试岗位',
          prompt: [
            '【核心岗位要求】负责高精度低温制冷与精密测控系统硬件研发，熟悉高速数字电路、低噪声模拟前端、多通道信号采集、嵌入式控制系统与整机联调，具备三年以上量产精密仪器工程落地经验，能独立完成原理图、多层PCB布线、电磁兼容整改与自动化产测工装设计，熟悉科研仪器或工业检测设备可靠性验证流程。',
            '【明确排除项】不考虑纯软件、纯前端或纯运维背景；排除无硬件原理图实战经历人员；不考虑仅做过消费电子简单贴片维护或纯售后维修的候选人。'
          ].join('\n'),
          calibrationStatus: 'calibrated'
        })

        // Page 1 & Page 2 succeed and emit searchSliceDirective
        const p1 = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-WIDE',
          keyword: '硬件',
          pageNo: 1,
          input: { jobTitle: '宽池测试岗位' }
        })) as { ok: boolean; data?: Record<string, unknown> }
        expect(p1.ok).toBe(true)
        const dir1 = p1.data?.searchSliceDirective as { messageZh?: string } | undefined
        expect(dir1?.messageZh).toContain('8800')

        const p2 = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-WIDE',
          keyword: '硬件',
          pageNo: 2,
          input: { jobTitle: '宽池测试岗位' }
        })) as { ok: boolean }
        expect(p2.ok).toBe(true)

        // Page 3 unsliced with 0 resume reads -> BLOCKED with ZHILIAN_WIDE_POOL_SLICE_REQUIRED (0 extra CLI calls!)
        const beforeP3Calls = capturedInputs.length
        const p3Blocked = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-WIDE',
          keyword: '硬件',
          pageNo: 3,
          input: { jobTitle: '宽池测试岗位' }
        })) as { ok: boolean; errorCode?: string }
        expect(p3Blocked.ok).toBe(false)
        expect(p3Blocked.errorCode).toBe(ZHILIAN_WIDE_POOL_SLICE_REQUIRED_CODE)
        expect(capturedInputs.length).toBe(beforeP3Calls)

        // Supplying educations slice succeeds!
        const p3WithSlice = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'zhilian',
          jobId: 'ZL-WIDE',
          keyword: '硬件',
          pageNo: 3,
          input: { filters: { educations: ['3', '10', '1'] } }
        })) as { ok: boolean }
        expect(p3WithSlice.ok).toBe(true)
      } finally {
        host.dispose()
      }
    })
  })

  describe('Step 4: Inbox Attachment Real-Job Rebinding, Attachment Summary Direct Read & Calibration List Pagination/Compaction', () => {
    it('deterministically rebinds unassigned-inbox attachments to real jobKey to revive AutoZhiyuPushService without guessing on unattributed candidates', async () => {
      const dir = await makeTempDir('item803-s4-rebind-')
      const pdfPath = path.join(dir, 'cand-inbox.pdf')
      await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\n% Synthetic resume\n%%EOF\n', 'utf8'))

      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        cliExecutor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
        sleep: async () => undefined
      })

      try {
        expect(isPlaceholderJobKey('unassigned-inbox')).toBe(true)
        expect(isPlaceholderJobKey('job-cryo-01')).toBe(false)

        // Seed calibrated job with autoPush enabled
        await host.jobPromptStore.upsert({
          jobKey: 'zhilian:job-cryo-01',
          platform: 'zhilian',
          accountId: 'default',
          jobId: 'job-cryo-01',
          jobTitle: '低温测控硬件工程师',
          prompt: COMPLETE_CALIBRATED_PROMPT,
          calibrationStatus: 'calibrated',
          autoPushConfig: {
            enabled: true,
            enabledAt: '2026-12-01T00:00:00.000Z',
            recommendedJobTitle: '低温测控硬件工程师',
            recommendedJobKey: 'zy-job-01',
            reviewerIds: ['rev-01'],
            reviewerProfiles: [{ userId: 'rev-01', name: '测试面试官' }]
          }
        })

        // Seed InboxReconcileStore with real job metadata for uid-rebind-1
        await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
          {
            uid: 'uid-rebind-1',
            candidateRef: 'uid-rebind-1',
            jobId: 'job-cryo-01',
            jobTitle: '低温测控硬件工程师',
            hasExplicitAttachmentCard: true,
            lastMsgTimeMs: Date.parse('2026-12-28T08:00:00.000Z'),
            lastSenderType: 'CANDIDATE'
          }
        ])

        // Seed verified attachment in TalentPoolStore under placeholder jobKey
        await host.talentPoolStore.archiveVerifiedOriginalAttachment({
          platform: 'zhilian',
          accountId: 'default',
          uid: 'uid-rebind-1',
          localPath: pdfPath,
          name: '收件回流甲',
          jobKey: 'unassigned-inbox',
          jobTitle: '收件箱未归属',
          filename: '收件回流甲.pdf',
          sourcingChannel: 'im',
          capturedAt: '2026-12-28T08:10:00.000Z'
        })

        // Spy on autoZhiyuPushService to confirm it receives the rebound real jobKey!
        const autoPushSpy = vi.spyOn(host.autoZhiyuPushService, 'maybeAutoPushCandidate').mockResolvedValue({
          attempted: true,
          status: 'auto_pushed',
          reason: 'mock_ok',
          doNotCallZhiyuPushAgain: true
        } as never)

        const saveRes = (await host.toolRegistry.invokeTool('recruit_round_save_review', {
          platform: 'zhilian',
          roundId: 'round-inbox-rebind-1',
          mergeMode: 'merge',
          jobContext: { key: 'unassigned-inbox', title: '收件箱未归属' },
          candidates: [
            {
              uid: 'uid-rebind-1',
              name: '收件回流甲',
              decision: 'recommend',
              score: 90,
              summary: '高度匹配低温测控硬件岗位',
              evidence: [{ claim: '低温硬件', sourceQuote: '主导多通道低噪声数据采集卡研发' }],
              gaps: [],
              draftReason: '推荐推进'
            }
          ]
        })) as {
          ok: boolean
          round: { candidates: Array<{ uid: string; jobKey?: string | null; jobTitle?: string | null }> }
        }
        expect(saveRes.ok).toBe(true)
        const savedCand = saveRes.round.candidates.find((c) => c.uid === 'uid-rebind-1')
        expect(savedCand?.jobKey).toBe('job-cryo-01')
        expect(savedCand?.jobTitle).toBe('低温测控硬件工程师')
        expect(autoPushSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            uid: 'uid-rebind-1',
            jobKey: 'job-cryo-01',
            jobTitle: '低温测控硬件工程师'
          })
        )

        // Truly unattributed candidate MUST stay unattributed (never guesses across unrelated calibrated jobs!)
        const unattributed = await resolveInboxCandidateRealJob({
          platform: 'zhilian',
          accountId: 'default',
          uid: 'uid-mystery-999',
          explicitJobKey: 'unassigned-inbox',
          explicitJobTitle: '收件箱未归属',
          inboxReconcileStore: host.inboxReconcileStore,
          captureBatchStore: host.captureBatchStore,
          talentPoolStore: host.talentPoolStore
        })
        expect(unattributed.attributed).toBe(false)
        expect(unattributed.source).toBe('unattributed')
      } finally {
        host.dispose()
      }
    })

    it('redacts PII in attachment summary, returns attachmentTextSummary on both fresh download and dedup hit, and paginates/compacts recruit_calibration_list', async () => {
      // 1. Unit PII redaction
      const rawText =
        '姓名：张工\n手机：13812345678\n邮箱：zhanggong@example.com\n微信号：wx_zhang1234\n身份证：340102199501011234\n主导低温测控硬件研发5年。'
      const redacted = redactAttachmentSummaryPii(rawText)
      expect(redacted.text).not.toContain('13812345678')
      expect(redacted.text).not.toContain('zhanggong@example.com')
      expect(redacted.text).not.toContain('wx_zhang1234')
      expect(redacted.text).not.toContain('340102199501011234')
      expect(redacted.text).toContain('主导低温测控硬件研发5年')
      expect(redacted.redactedCount).toBe(4)

      const dir = await makeTempDir('item803-s4-dl-list-')
      const docxResumePath = path.join(dir, 'cand-resume.docx')
      await fs.writeFile(
        docxResumePath,
        buildMinimalDocxBuffer([
          '姓名：张工',
          '手机：13812345678 邮箱：zhanggong@example.com 微信号：wx_zhang1234',
          '身份证：340102199501011234',
          '工作经历：主导低温测控硬件研发5年，熟悉多通道低噪声ADC采集与FPGA联调。'
        ])
      )
      const builtSummary = await buildSanitizedAttachmentSummary({
        filePath: docxResumePath,
        filename: '张工_硬件研发.docx',
        maxChars: 1000
      })
      expect(builtSummary.status).toBe('extracted')
      expect(builtSummary.text).toContain('主导低温测控硬件研发5年')
      expect(builtSummary.text).not.toContain('13812345678')
      expect(builtSummary.piiRedacted).toBe(true)
      expect(builtSummary.redactedCount).toBe(4)

      // 2. Compact followUpHandle strips >64-char BOSS securityId while keeping short candidateRef & boss.numericUid
      const longBossSecId = `sec_${'A'.repeat(120)}`
      const compactBoss = compactCalibrationFollowUpHandle({
        candidateRef: longBossSecId,
        jobId: 'job-boss-1',
        boss: { numericUid: '10086', securityId: longBossSecId, friendSource: 0 }
      })
      expect(compactBoss.candidateRef).toBeNull()
      expect(compactBoss.boss?.securityId).toBeNull()
      expect(compactBoss.boss?.numericUid).toBe('10086')

      const fullBoss = compactCalibrationFollowUpHandle(
        {
          candidateRef: longBossSecId,
          jobId: 'job-boss-1',
          boss: { numericUid: '10086', securityId: longBossSecId, friendSource: 0 }
        },
        true
      )
      expect(fullBoss.boss?.securityId).toBe(longBossSecId)

      const shortRef = compactCalibrationFollowUpHandle({ candidateRef: 'lp_suit01', jobId: 'job-lp-1' })
      expect(shortRef.candidateRef).toBe('lp_suit01')

      // 3. End-to-end recruit_channel_download (fresh + dedup) and recruit_calibration_list pagination/pushStatus/compaction
      const pdfResumePath = path.join(dir, 'cand-resume.pdf')
      await fs.writeFile(pdfResumePath, Buffer.from('%PDF-1.7\n% Valid PDF\n%%EOF\n', 'utf8'))

      const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountId: 'zl-1', accountName: 'HR' } }),
            stderr: ''
          }
        }
        if (sub === 'download') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                savedPath: docxResumePath,
                filename: '张工_硬件研发.docx',
                attachmentId: 'att-803-01',
                candidateUid: 'zl-dl-01',
                candidateName: '张工'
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
        await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT)

        // Fresh download returns PII-redacted attachmentTextSummary directly from DOCX!
        const dl1 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
          platform: 'zhilian',
          uid: 'zl-dl-01',
          input: { attachmentId: 'att-803-01' },
          execute: true
        })) as { ok: boolean; data?: Record<string, unknown> }
        expect(dl1.ok).toBe(true)
        const sum1 = dl1.data?.attachmentTextSummary as { text: string; piiRedacted: boolean } | undefined
        expect(sum1?.text).toContain('主导低温测控硬件研发5年')
        expect(sum1?.text).not.toContain('13812345678')

        // Second download hits archived dedup (0 extra CLI download calls!) and STILL returns attachmentTextSummary
        const cliCountBeforeDedup = cliExecutor.mock.calls.length
        const dl2 = (await host.toolRegistry.invokeTool('recruit_channel_download', {
          platform: 'zhilian',
          uid: 'zl-dl-01',
          input: { attachmentId: 'att-803-01' },
          execute: true
        })) as { ok: boolean; data?: Record<string, unknown> }
        expect(dl2.ok).toBe(true)
        expect(dl2.data?.alreadyArchived).toBe(true)
        expect(cliExecutor.mock.calls.length).toBe(cliCountBeforeDedup)
        const sum2 = dl2.data?.attachmentTextSummary as { text: string } | undefined
        expect(sum2?.text).toContain('主导低温测控硬件研发5年')

        // Pagination & pushStatus & BOSS securityId compaction in recruit_calibration_list
        for (let i = 0; i < 4; i += 1) {
          const uid = `boss-cand-${i}`
          await host.talentPoolStore.archiveVerifiedOriginalAttachment({
            platform: 'boss',
            accountId: 'default',
            uid,
            localPath: pdfResumePath,
            name: `候选人${i}`,
            jobKey: 'job-boss-1',
            jobTitle: '硬件工程师',
            filename: `cand-${i}.pdf`,
            sourcingChannel: 'im',
            capturedAt: new Date(Date.parse('2026-12-28T01:00:00.000Z') + i * 60_000).toISOString()
          })
          await host.talentPoolStore.archiveOriginalResumeFromPayload(
            {
              uid,
              name: `候选人${i}`,
              securityId: longBossSecId,
              candidateRef: longBossSecId,
              jobId: 'job-boss-1',
              completeness: { hasFullResume: true, text: '硬件研发工程师 5年经验' }
            },
            {
              platform: 'boss',
              accountId: 'default',
              uid,
              candidateRef: longBossSecId,
              jobKey: 'job-boss-1',
              jobTitle: '硬件工程师',
              sourcingChannel: 'im'
            }
          )
          if (i === 0) {
            await host.talentPoolStore.recordCandidatePushState({
              platform: 'boss',
              accountId: 'default',
              uid,
              pushState: { status: 'succeeded', requestId: 'req-p0', batchId: 'b-p0' }
            })
          }
          await host.captureBatchStore.recordAttachmentCapture({
            platform: 'boss',
            accountId: 'default',
            uid,
            jobKey: 'job-boss-1',
            jobTitle: '硬件工程师',
            sourcingChannel: 'im',
            attachmentVerified: true,
            capturedAt: new Date(Date.parse('2026-12-28T01:00:00.000Z') + i * 60_000).toISOString()
          })
        }

        const page1 = (await host.toolRegistry.invokeTool('recruit_calibration_list', {
          platform: 'boss',
          limit: 2,
          offset: 0
        })) as {
          ok: boolean
          totalMatched: number
          offset: number
          hasMore: boolean
          nextOffset: number | null
          items: Array<{ uid: string; followUpHandle?: Record<string, unknown> | null }>
        }
        expect(page1.ok).toBe(true)
        expect(page1.totalMatched).toBe(4)
        expect(page1.offset).toBe(0)
        expect(page1.items).toHaveLength(2)
        expect(page1.hasMore).toBe(true)
        expect(page1.nextOffset).toBe(2)
        // Default compact mode strips >64-char securityId!
        expect((page1.items[0]?.followUpHandle?.boss as Record<string, unknown> | undefined)?.securityId ?? null).toBeNull()
        expect(page1.items[0]?.followUpHandle?.candidateRef ?? null).toBeNull()

        const page2 = (await host.toolRegistry.invokeTool('recruit_calibration_list', {
          platform: 'boss',
          limit: 2,
          offset: 2,
          includeFollowUpHandle: true
        })) as {
          ok: boolean
          hasMore: boolean
          nextOffset: number | null
          items: Array<{ uid: string; followUpHandle?: Record<string, unknown> | null }>
        }
        expect(page2.items).toHaveLength(2)
        expect(page2.hasMore).toBe(false)
        expect(page2.nextOffset).toBeNull()
        expect((page2.items[0]?.followUpHandle?.boss as Record<string, unknown> | undefined)?.securityId).toBe(longBossSecId)

        const pushedOnly = (await host.toolRegistry.invokeTool('recruit_calibration_list', {
          platform: 'boss',
          pushStatus: 'succeeded'
        })) as { ok: boolean; items: Array<{ uid: string }> }
        expect(pushedOnly.items.map((x) => x.uid)).toEqual(['boss-cand-0'])
      } finally {
        host.dispose()
      }
    })
  })

  describe('Step 5: @zp Schedule Hub Routing Audit/Migration & Pure-Network 0-Step Auto-Retry (Max 1)', () => {
    it('tags routingMode (zp_hub vs direct_specialist_legacy) in getOpsOverview and consolidates direct specialist schedules via migrateScheduleFile(--consolidate-to-zp)', async () => {
      const dir = await makeTempDir('item803-s5-sched-')
      const dshHome = path.join(dir, '.dsh')
      const botsDir = path.join(dshHome, 'cache', 'bots')
      const storagesDir = path.join(dshHome, 'storages')
      await fs.mkdir(botsDir, { recursive: true })
      await fs.mkdir(storagesDir, { recursive: true })

      await fs.writeFile(
        path.join(botsDir, 'bots.json'),
        JSON.stringify({
          version: 1,
          bots: [
            { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp-main' },
            { id: 'bot-boss', handle: 'boss', name: 'BOSS直聘专员', role: 'specialist', sessionId: 'sess-boss-direct' }
          ]
        }),
        'utf8'
      )

      const scheduleFilePath = path.join(storagesDir, 'schedule.json')
      await fs.writeFile(
        scheduleFilePath,
        JSON.stringify({
          tables: {
            tasks: {
              'sched-zp-1': {
                status: 'active',
                target: { sessionId: 'sess-zp-main' },
                record: {
                  id: 'sched-zp-1',
                  kind: 'cron',
                  title: '招聘总控早间巡检',
                  prompt: '统筹 @boss 与 @zhilian 开始寻聘并打招呼 15 人'
                }
              },
              'sched-boss-legacy': {
                status: 'active',
                target: { sessionId: 'sess-boss-direct' },
                record: {
                  id: 'sched-boss-legacy',
                  kind: 'cron',
                  title: 'BOSS硬件岗定时寻聘',
                  prompt: '执行 BOSS直聘寻聘任务，推进打招呼 10 人'
                }
              },
              'sched-non-recruit': {
                status: 'active',
                target: { sessionId: 'sess-news' },
                record: {
                  id: 'sched-non-recruit',
                  kind: 'cron',
                  title: '每日科技早报',
                  prompt: '整理每日科技早报新闻'
                }
              }
            }
          }
        }),
        'utf8'
      )

      const supervisor = new RoundHygieneSupervisor({
        botsCacheDir: botsDir,
        scheduleJsonPath: scheduleFilePath,
        workbenchDir: path.join(dir, 'workbench'),
        fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ bots: [], tickets: [] }) })) as never
      })
      const overview = await supervisor.getOpsOverview()
      const zpSched = overview.schedules.find((s) => s.scheduleId === 'sched-zp-1')
      const bossSched = overview.schedules.find((s) => s.scheduleId === 'sched-boss-legacy')
      expect(zpSched?.routingMode).toBe('zp_hub')
      expect(bossSched?.routingMode).toBe('direct_specialist_legacy')
      expect(overview.counts.legacyDirectSpecialistSchedules).toBe(1)
      expect(overview.legacyDirectSpecialistNotice).toContain('存量招聘定时直连专员')

      // Run actual CLI script to test --consolidate-to-zp dry-run and --apply end-to-end
      const scriptPath = path.resolve(process.cwd(), '..', '..', 'scripts', 'migrate-recruiting-schedules.mjs')
      const dryRunProc = spawnSync(
        process.execPath,
        [scriptPath, '--schedule-file', scheduleFilePath, '--consolidate-to-zp', '--zp-session-id', 'sess-zp-main', '--json'],
        { encoding: 'utf8' }
      )
      expect(dryRunProc.status, dryRunProc.stderr).toBe(0)
      const dryRun = JSON.parse(dryRunProc.stdout) as { consolidatedToZpTaskIds: string[] }
      expect(dryRun.consolidatedToZpTaskIds).toEqual(['sched-boss-legacy'])

      const applyProc = spawnSync(
        process.execPath,
        [scriptPath, '--schedule-file', scheduleFilePath, '--consolidate-to-zp', '--zp-session-id', 'sess-zp-main', '--apply', '--json'],
        { encoding: 'utf8' }
      )
      expect(applyProc.status, applyProc.stderr).toBe(0)
      const applied = JSON.parse(applyProc.stdout) as { consolidatedToZpTaskIds: string[] }
      expect(applied.consolidatedToZpTaskIds).toEqual(['sched-boss-legacy'])

      const afterDoc = JSON.parse(await fs.readFile(scheduleFilePath, 'utf8')) as {
        tables: { tasks: Record<string, { target: { sessionId: string } }> }
      }
      expect(afterDoc.tables.tasks['sched-boss-legacy']?.target.sessionId).toBe('sess-zp-main')
      expect(afterDoc.tables.tasks['sched-non-recruit']?.target.sessionId).toBe('sess-news')
    })

    it('schedules strictly max-1 delayed retry ONLY on pure-network 0-step scheduled turn failures and enforces all 5 live pre-flight guards', async () => {
      // Pure network error classifier
      expect(isPureNetworkFailureError('TypeError: fetch failed (ETIMEDOUT)', 'turn/error', 1)).toBe(true)
      expect(isPureNetworkFailureError('503 Service Unavailable', 'turn/error', 1)).toBe(true)
      expect(isPureNetworkFailureError('401 Unauthorized', 'turn/error', 1)).toBe(false)
      expect(isPureNetworkFailureError('RISK_BLOCKED captcha triggered', 'turn/error', 1)).toBe(false)
      expect(isPureNetworkFailureError('JOB_PROMPT_REQUIRED_BEFORE_SOURCING', 'turn/end', 1)).toBe(false)
      expect(isPureNetworkFailureError('ABORTED_BY_USER', 'turn/abort', 0)).toBe(false)

      // Midday local time (14:00) inside 07:30-22:30 window
      const middayMs = new Date(2026, 11, 28, 14, 0, 0).getTime()
      let currentNowMs = middayMs
      let activeSchedules: ActiveScheduleSummary[] = [
        {
          scheduleId: 'sched-net-1',
          title: 'BOSS定时寻聘',
          kind: 'cron',
          status: 'active',
          botId: 'bot-zp',
          botHandle: 'zp',
          platform: 'boss',
          accountId: 'default',
          sessionId: 'sess-zp-1',
          lastDeliveredAt: new Date(middayMs - 60_000).toISOString(),
          nextScheduledAt: new Date(middayMs + 2 * 3_600_000).toISOString()
        }
      ]
      let botIdle = true
      let platformBusy = false
      const runNowSpy = vi.fn(async () => ({ ok: true, message: 'ok' }))
      const auditSpy = vi.fn(async () => undefined)
      const scheduledTimers: Array<{ delayMs: number; fn: () => void }> = []

      const retrySup = new ScheduleRetrySupervisor({
        listRecruitingSchedules: async () => activeSchedules,
        runRecruitingScheduleNow: runNowSpy,
        isBotIdle: async () => botIdle,
        isPlatformBusyOrPaused: () => platformBusy,
        recordAudit: auditSpy,
        now: () => currentNowMs,
        computeJitterMs: () => 20_000,
        setTimer: (fn, delayMs) => {
          const entry = { delayMs, fn }
          scheduledTimers.push(entry)
          return entry as unknown as ReturnType<typeof setTimeout>
        },
        clearTimer: () => undefined
      })

      try {
        // (a) Non-zero effective steps MUST NOT retry
        const skipSteps = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'turn/error',
          errorText: 'ETIMEDOUT',
          effectiveStepsCount: 2,
          toolCallsCount: 3
        })
        expect(skipSteps.scheduled).toBe(false)
        expect(skipSteps.reason).toBe('has_effective_progress_no_retry')

        // (b) Risk / business error MUST NOT retry
        const skipRisk = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'turn/error',
          errorText: 'RISK_BLOCKED captcha',
          effectiveStepsCount: 0,
          toolCallsCount: 1
        })
        expect(skipRisk.scheduled).toBe(false)

        // (c) Pure network 0-step scheduled failure -> schedules 1 retry (15 min + 20s jitter)
        const okSched = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'agent/error',
          errorText: 'TypeError: fetch failed ECONNRESET',
          effectiveStepsCount: 0,
          toolCallsCount: 0
        })
        expect(okSched.scheduled).toBe(true)
        expect(okSched.runAtMs).toBe(middayMs + 15 * 60_000 + 20_000)
        expect(scheduledTimers).toHaveLength(1)

        // (d) Duplicate failure for the SAME occurrence -> strictly capped at 1!
        const dupCap = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'agent/error',
          errorText: 'ETIMEDOUT',
          effectiveStepsCount: 0,
          toolCallsCount: 0
        })
        expect(dupCap.scheduled).toBe(false)

        // Fire timer -> executes runRecruitingScheduleNow once!
        currentNowMs = middayMs + 15 * 60_000 + 20_000
        scheduledTimers[0]!.fn()
        await new Promise((r) => setTimeout(r, 20))
        expect(runNowSpy).toHaveBeenCalledTimes(1)
        expect(runNowSpy).toHaveBeenCalledWith(
          expect.objectContaining({ scheduleId: 'sched-net-1' })
        )

        // (e) Next regular run <20 min away -> suppressed!
        activeSchedules = [
          {
            ...activeSchedules[0]!,
            lastDeliveredAt: new Date(currentNowMs).toISOString(),
            nextScheduledAt: new Date(currentNowMs + 10 * 60_000).toISOString()
          }
        ]
        const tooSoon = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'turn/error',
          errorText: 'ECONNRESET',
          effectiveStepsCount: 0,
          toolCallsCount: 0
        })
        expect(tooSoon.scheduled).toBe(false)

        // (f) Pre-flight guard aborts execution if platform became paused/busy before timer fires!
        activeSchedules = [
          {
            ...activeSchedules[0]!,
            lastDeliveredAt: new Date(currentNowMs + 60_000).toISOString(),
            nextScheduledAt: new Date(currentNowMs + 3 * 3_600_000).toISOString()
          }
        ]
        const okSched2 = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'turn/error',
          errorText: 'ETIMEDOUT',
          effectiveStepsCount: 0,
          toolCallsCount: 0
        })
        expect(okSched2.scheduled).toBe(true)
        platformBusy = true
        scheduledTimers[1]!.fn()
        await new Promise((r) => setTimeout(r, 20))
        expect(runNowSpy).toHaveBeenCalledTimes(1)

        // (g) Quiet-hours pre-flight guard (23:30 local time) aborts execution!
        platformBusy = false
        botIdle = true
        activeSchedules = [
          {
            ...activeSchedules[0]!,
            lastDeliveredAt: new Date(currentNowMs + 120_000).toISOString(),
            nextScheduledAt: new Date(currentNowMs + 3 * 3_600_000).toISOString()
          }
        ]
        const okSched3 = await retrySup.observeScheduledTurnOutcome({
          sessionId: 'sess-zp-1',
          botId: 'bot-zp',
          botHandle: 'zp',
          wasScheduledTurn: true,
          eventType: 'turn/error',
          errorText: 'socket hang up',
          effectiveStepsCount: 0,
          toolCallsCount: 0
        })
        expect(okSched3.scheduled).toBe(true)
        currentNowMs = new Date(2026, 11, 28, 23, 30, 0).getTime()
        scheduledTimers[2]!.fn()
        await new Promise((r) => setTimeout(r, 20))
        expect(runNowSpy).toHaveBeenCalledTimes(1)
      } finally {
        retrySup.dispose()
      }
    })
  })
})

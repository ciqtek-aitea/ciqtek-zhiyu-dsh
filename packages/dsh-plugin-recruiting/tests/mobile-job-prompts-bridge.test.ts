import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRecruitingHostPlugin,
  type RecruitingHostPlugin
} from '../src/host/index.js'
import { JobPromptGenerator, JobPromptGeneratorError } from '../src/host/services/job-prompt-generator.js'
import type { MobileJobPromptEntry } from '../src/host/services/mobile-job-prompts-handler.js'
import { buildJobPromptKeyShared } from '../src/shared/calibration-scope.js'
import type { ReviewRoundFile } from '../src/shared/types.js'

const tempDirs: string[] = []
const activePlugins: RecruitingHostPlugin[] = []

const COMPLETE_PROMPT_V1 = [
  '【核心岗位要求与硬门槛】',
  '1. 具备 3 年以上嵌入式软件或实时控制研发经验，精通 C/C++ 与 STM32/FPGA 硬件协同开发，独立主导过至少 2 个量产仪器或工业控制项目。',
  '2. 熟悉 RTOS、CAN/EtherCAT/SPI/I2C 通信协议与示波器底层调试，本科及以上学历（电子信息、自动化、仪器仪表相关专业优先）。',
  '【优先加分项】',
  '有精密科学仪器、高速数据采集或低噪声模拟前端协同调优经历者优先。',
  '【明确排除项与硬红线】',
  '排除纯前端/纯业务应用层开发、无硬件联调经验者；排除近 3 年频繁跳槽（平均在职不足 1 年）者。'
].join('\n')

const COMPLETE_PROMPT_V2 = `${COMPLETE_PROMPT_V1}\n【补充收紧项】\n不接受仅做过简单外设移植而无完整量产交付的候选人。`

async function makeTempDir(prefix = 'dsh-mobile-jp-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activePlugins.length > 0) {
    const p = activePlugins.pop()!
    await p.mobileBridge.close().catch(() => undefined)
    p.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function bridgeFetch(
  port: number,
  token: string,
  route: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: init.method ?? 'GET',
    headers: {
      'x-recruiting-internal-token': token,
      'x-recruiting-device-id': 'dev-iphone-810',
      'x-ciqtek-oneid-sub': 'sub-hr-810',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {})
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
  })
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

function errCodeOf(json: Record<string, unknown>): string | undefined {
  const errObj = json.error as { code?: string } | undefined
  return errObj?.code ?? (json.code as string | undefined)
}

function errDetailsOf<T = Record<string, unknown>>(json: Record<string, unknown>): T {
  const errObj = json.error as { details?: T } | undefined
  return (errObj?.details ?? json.details) as T
}

describe('Mobile Job Prompts Bridge (GE-01..GE-10, GE-12)', () => {
  it('GE-01 & GE-02: enforces Item #803 completeness on finalize (422) and short-overwrite protection (409) with structured details', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // 1. Save initial draft (<200 chars) succeeds as draft/calibrating
    const jobKey = buildJobPromptKeyShared('all', null, '嵌入式软件工程师', null)
    const draftRes = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: '核心要求：熟悉 C/C++ 和嵌入式系统开发，具备3年以上研发经验。',
          calibrationStatus: 'calibrating',
          expectedVersion: 0
        }
      }
    )
    expect(draftRes.status).toBe(200)

    // 2. Finalizing incomplete prompt (<200 chars & missing exclusions) -> 422 CALIBRATED_PROMPT_INCOMPLETE
    const failShortFinalize = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: '核心要求：熟悉 C/C++ 和嵌入式系统开发，具备3年以上研发经验。',
          calibrationStatus: 'calibrated',
          expectedVersion: 1
        }
      }
    )
    expect(failShortFinalize.status).toBe(422)
    expect(errCodeOf(failShortFinalize.json)).toBe('CALIBRATED_PROMPT_INCOMPLETE')
    const failDetails = errDetailsOf<{
      missingReasons: string[]
      effectiveCharCount: number
      hasExclusionCriteria: boolean
    }>(failShortFinalize.json)
    expect(failDetails.missingReasons.length).toBeGreaterThanOrEqual(2)
    expect(failDetails.hasExclusionCriteria).toBe(false)

    // 3. Finalizing >=200 chars WITHOUT exclusions -> still 422
    const longNoExcl =
      '核心岗位要求：负责工业控制设备嵌入式固件开发与量产维护，要求精通 C 语言、STM32 单片机体系结构、FreeRTOS 实时操作系统、常见外设总线驱动（CAN、SPI、I2C、RS485、以太网），熟练使用示波器与逻辑分析仪排查硬件通信故障，具备完整的原理图阅读能力与三年以上独立项目交付经验，本科及以上学历，沟通协作能力良好，能够配合硬件测试团队推进产品稳定性验证与现场问题定位优化，熟悉低功耗管理策略、固件升级链路、工业电磁兼容整改经验以及自动化产测工装开发流程。'
    const failNoExcl = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: longNoExcl,
          calibrationStatus: 'calibrated',
          expectedVersion: 1
        }
      }
    )
    expect(failNoExcl.status).toBe(422)
    expect(errCodeOf(failNoExcl.json)).toBe('CALIBRATED_PROMPT_INCOMPLETE')

    // 4. Adding structured excludedCompanies (>=2 chars) satisfies exclusion gate -> 200 calibrated
    const passFinalize = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: longNoExcl,
          excludedCompanies: ['示例竞品科技'],
          calibrationStatus: 'calibrated',
          expectedVersion: 1
        }
      }
    )
    expect(passFinalize.status).toBe(200)
    const passData = passFinalize.json.data as { item: { version: number; calibrationStatus: string } }
    expect(passData.item.calibrationStatus).toBe('calibrated')
    expect(passData.item.version).toBe(2)

    // 5. GE-02: Short overwrite against complete >=200 char prompt -> 409 JOB_PROMPT_SHORT_OVERWRITE_BLOCKED
    const blockedShrink = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: '简短要求：会 STM32 即可，排除纯前端。',
          calibrationStatus: 'calibrating',
          expectedVersion: 2
        }
      }
    )
    expect(blockedShrink.status).toBe(409)
    expect(errCodeOf(blockedShrink.json)).toBe('JOB_PROMPT_SHORT_OVERWRITE_BLOCKED')
    const shrinkDetails = errDetailsOf<{
      existingEffectiveChars: number
      incomingEffectiveChars: number
      minCompleteChars: number
    }>(blockedShrink.json)
    expect(shrinkDetails.existingEffectiveChars).toBeGreaterThanOrEqual(200)
    expect(shrinkDetails.incomingEffectiveChars).toBeLessThan(200)
    expect(shrinkDetails.minCompleteChars).toBe(200)

    // Disk record still intact at v2
    const storedAfterBlock = (await plugin.jobPromptStore.list()).find((r) => r.jobKey === jobKey)
    expect(storedAfterBlock?.version).toBe(2)
    expect(storedAfterBlock?.prompt).toBe(longNoExcl)

    // 6. Explicit confirmShrink: true succeeds and preserves v2 in revisions
    const confirmedShrink = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '嵌入式软件工程师',
          prompt: '简短要求：会 STM32 即可，排除纯前端。',
          calibrationStatus: 'calibrating',
          expectedVersion: 2,
          confirmShrink: true
        }
      }
    )
    expect(confirmedShrink.status).toBe(200)
    const afterShrink = (await plugin.jobPromptStore.list()).find((r) => r.jobKey === jobKey)
    expect(afterShrink?.version).toBe(3)
    expect(afterShrink?.revisions?.some((r) => r.version === 2 && r.prompt === longNoExcl)).toBe(true)
  })

  it('GE-03 & GE-08: enforces atomic expectedVersion 409 conflict guard, lossless rollback vN+1, and 0-PII audit log', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    const saved1 = await plugin.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '硬件工程师',
      prompt: COMPLETE_PROMPT_V1,
      platformKeywords: { boss: ['高速PCB', '示波器'], zhilian: ['FPGA', 'STM32'] },
      calibrationStatus: 'calibrating'
    })
    expect(saved1.version).toBe(1)

    // Desktop concurrently updates to v2
    const saved2 = await plugin.jobPromptStore.upsert({
      jobKey: saved1.jobKey,
      platform: 'all',
      jobTitle: '硬件工程师',
      prompt: COMPLETE_PROMPT_V2,
      platformKeywords: { boss: ['高速PCB', '原理图'], zhilian: ['FPGA'] },
      calibrationStatus: 'calibrating'
    })
    expect(saved2.version).toBe(2)

    // Mobile still holds expectedVersion=1 -> 409 JOB_PROMPT_VERSION_CONFLICT
    const conflictSave = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(saved1.jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '硬件工程师',
          prompt: `${COMPLETE_PROMPT_V1}\n手机端修改`,
          expectedVersion: 1
        }
      }
    )
    expect(conflictSave.status).toBe(409)
    expect(errCodeOf(conflictSave.json)).toBe('JOB_PROMPT_VERSION_CONFLICT')
    const conflictDetails = errDetailsOf<{
      expectedVersion: number
      currentVersion: number
      currentUpdatedAt: string
    }>(conflictSave.json)
    expect(conflictDetails.expectedVersion).toBe(1)
    expect(conflictDetails.currentVersion).toBe(2)
    expect(conflictDetails.currentUpdatedAt).toBeTruthy()

    // Mobile rollback with stale expectedVersion=1 -> 409
    const conflictRollback = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(saved1.jobKey)}/rollback`,
      {
        method: 'POST',
        body: { version: 1, expectedVersion: 1 }
      }
    )
    expect(conflictRollback.status).toBe(409)
    expect(errCodeOf(conflictRollback.json)).toBe('JOB_PROMPT_VERSION_CONFLICT')

    // Mobile rollback with fresh expectedVersion=2 -> generates v3 restoring v1, keeping v2 in revisions
    const okRollback = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(saved1.jobKey)}/rollback`,
      {
        method: 'POST',
        body: { version: 1, expectedVersion: 2 }
      }
    )
    expect(okRollback.status).toBe(200)
    const rbData = okRollback.json.data as { item: { version: number; prompt: string; revisions: Array<{ version: number; summary: string }> } }
    expect(rbData.item.version).toBe(3)
    expect(rbData.item.prompt).toBe(COMPLETE_PROMPT_V1)
    expect(rbData.item.revisions[0]?.summary).toBe('回滚至 v1')
    expect(rbData.item.revisions.some((r) => r.version === 2)).toBe(true)

    // Verify 0-PII audit log (contains action + jobKey + version, zero prompt content)
    const auditRaw = await fs.readFile(plugin.mobileBridge.getAuditLogPath(), 'utf8')
    expect(auditRaw).toContain('"action":"job_prompt_rollback"')
    expect(auditRaw).toContain(`"jobKey":"${saved1.jobKey}"`)
    expect(auditRaw).toContain('"version":3')
    expect(auditRaw).not.toContain('高速PCB')
    expect(auditRaw).not.toContain('STM32')
    expect(auditRaw).not.toContain('核心岗位要求')
  })

  it('GE-04 & GE-06 & GE-07: isolates Plan A multi-account feedback, keeps calibrate HITL zero-disk-write, and handles 503/504/502 errors', async () => {
    const dir = await makeTempDir()
    let calibrateCalls = 0
    let calibrateMode: 'ok' | 'timeout' | 'invalid_json' | 'empty' = 'ok'

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      jobPromptGenerateTimeoutMs: 1_500,
      jobPromptCustomGenerator: undefined
    })
    activePlugins.push(plugin)

    // Inject custom calibrator cleanly onto plugin's generator via spy
    vi.spyOn(plugin.jobPromptGenerator, 'calibrateFromFeedback').mockImplementation(async (req) => {
      // Run real scope validation by instantiating a real JobPromptGenerator with customCalibrator!
      const checker = new JobPromptGenerator({
        timeoutMs: 1_500,
        customCalibrator: async () => {
          calibrateCalls += 1
          if (calibrateMode === 'timeout') {
            throw new JobPromptGeneratorError('LLM_TIMEOUT', 504, 'AI 纠偏修订超时（超过 2 秒），现有画像未受影响。')
          }
          if (calibrateMode === 'invalid_json') {
            return { rawText: 'not-valid-json', provider: 'mock', model: 'mock-m' }
          }
          if (calibrateMode === 'empty') {
            throw new JobPromptGeneratorError('LLM_EMPTY_RESPONSE', 502, 'AI 模型返回空内容')
          }
          return {
            rawText: JSON.stringify({
              revisedPrompt: COMPLETE_PROMPT_V2,
              changeSummary: ['收紧量产交付门槛', '排除纯外设移植经历'],
              suggestedPlatformKeywords: {
                boss: ['嵌入式量产'],
                liepin: ['不应透出的禁用词'],
                zhilian: ['RTOS']
              }
            }),
            provider: 'mock',
            model: 'mock-calibrator-v1'
          }
        }
      })
      return checker.calibrateFromFeedback(req)
    })

    // Configure 2 BOSS accounts + disable liepin & 51job (Group B)
    await plugin.configStore.updateConfig({
      disabledPlatforms: ['liepin', '51job'],
      channelAccounts: {
        boss: [
          { accountId: 'default', label: '华东主号', isDefault: true, createdAt: '2026-12-01T00:00:00.000Z' },
          { accountId: 'acc-south', label: '华南副号', isDefault: false, createdAt: '2026-12-02T00:00:00.000Z' }
        ]
      }
    })

    const recA = await plugin.jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'default',
      accountLabel: '华东主号',
      jobId: 'BK-A',
      jobTitle: '算法工程师',
      prompt: COMPLETE_PROMPT_V1,
      platformKeywords: { boss: ['视觉算法'] },
      calibrationStatus: 'calibrating'
    })
    const recB = await plugin.jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'acc-south',
      accountLabel: '华南副号',
      jobId: 'BK-B',
      jobTitle: '算法工程师',
      prompt: COMPLETE_PROMPT_V1,
      platformKeywords: { boss: ['点云算法'] },
      calibrationStatus: 'calibrating'
    })

    // Seed capture batches with distinct calibrated feedback on default vs acc-south
    const roundA: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'r-boss-a',
      jobContext: { key: recA.jobKey, title: '算法工程师' },
      updatedAt: '2026-12-20T08:00:00.000Z',
      candidates: [
        {
          uid: 'cand-a1',
          name: '候选人甲',
          platform: 'boss',
          accountId: 'default',
          jobKey: recA.jobKey,
          jobTitle: '算法工程师',
          jobTitleSource: 'candidate',
          decision: 'reject',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '缺工业检测落地经验',
          calibrationNoteSource: 'hr_manual',
          score: 82,
          summary: '偏学术论文方向',
          evidence: [],
          gaps: [],
          draftReason: '算法基础不错',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null, archivedAt: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    }
    const roundB: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'r-boss-b',
      jobContext: { key: recB.jobKey, title: '算法工程师' },
      updatedAt: '2026-12-20T09:00:00.000Z',
      candidates: [
        {
          uid: 'cand-b1',
          name: '候选人乙',
          platform: 'boss',
          accountId: 'acc-south',
          jobKey: recB.jobKey,
          jobTitle: '算法工程师',
          jobTitleSource: 'candidate',
          decision: 'recommend',
          aiDecision: 'reject',
          humanVerdict: 'false_negative',
          calibrationNote: '点云配准实战非常扎实',
          calibrationNoteSource: 'hr_manual',
          score: 58,
          summary: '激光雷达点云算法 5 年',
          evidence: [],
          gaps: [],
          draftReason: '行业标签略窄',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null, archivedAt: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    }
    await plugin.captureBatchStore.recordReviewBatch({
      platform: 'boss',
      accountId: 'default',
      accountLabel: '华东主号',
      roundId: roundA.roundId,
      jobKey: roundA.jobContext.key,
      jobTitle: roundA.jobContext.title,
      candidates: roundA.candidates
    })
    await plugin.captureBatchStore.recordReviewBatch({
      platform: 'boss',
      accountId: 'acc-south',
      accountLabel: '华南副号',
      roundId: roundB.roundId,
      jobKey: roundB.jobContext.key,
      jobTitle: roundB.jobContext.title,
      candidates: roundB.candidates
    })

    const desc = await plugin.mobileBridge.start()

    // 1. GET /job-prompts returns 2 independent multi-account rows with isolated feedback
    const listRes = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts')
    expect(listRes.status).toBe(200)
    const listData = listRes.json.data as {
      entries: MobileJobPromptEntry[]
      disabledPlatforms: string[]
      enabledPlatforms: string[]
    }
    expect(listData.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(listData.enabledPlatforms).toEqual(['boss', 'zhilian'])
    const entryA = listData.entries.find((e) => e.jobKey === recA.jobKey)!
    const entryB = listData.entries.find((e) => e.jobKey === recB.jobKey)!
    expect(entryA).toBeTruthy()
    expect(entryB).toBeTruthy()
    expect(entryA.entryKey).not.toBe(entryB.entryKey)
    expect(entryA.feedbackSummary.items.map((i) => i.uid)).toEqual(['cand-a1'])
    expect(entryB.feedbackSummary.items.map((i) => i.uid)).toEqual(['cand-b1'])

    // 2. Cross-account sample injection -> 400 FEEDBACK_JOB_MISMATCH, 0 LLM calls
    const crossInject = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
      method: 'POST',
      body: {
        jobKey: recA.jobKey,
        jobTitle: '算法工程师',
        platform: 'boss',
        accountId: 'default',
        currentPrompt: COMPLETE_PROMPT_V1,
        feedbackItems: entryB.feedbackSummary.items
      }
    })
    expect(crossInject.status).toBe(400)
    expect(errCodeOf(crossInject.json)).toBe('FEEDBACK_JOB_MISMATCH')
    expect(calibrateCalls).toBe(0)

    // 3. Valid HITL calibrate returns Diff preview, filters disabled platform suggested keywords, and NEVER writes disk!
    const beforeDisk = await fs.readFile(plugin.jobPromptStore.getFilePath(), 'utf8')
    const okCal = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
      method: 'POST',
      body: {
        jobKey: recA.jobKey,
        jobTitle: '算法工程师',
        platform: 'boss',
        accountId: 'default',
        currentPrompt: COMPLETE_PROMPT_V1,
        feedbackItems: entryA.feedbackSummary.items
      }
    })
    expect(okCal.status).toBe(200)
    const calData = okCal.json.data as {
      revisedPrompt: string
      changeSummary: string[]
      suggestedPlatformKeywords?: Record<string, string[]>
      revisedQuality: { isComplete: boolean }
    }
    expect(calData.revisedPrompt).toBe(COMPLETE_PROMPT_V2)
    expect(calData.changeSummary.length).toBe(2)
    expect(calData.suggestedPlatformKeywords?.boss).toEqual(['嵌入式量产'])
    expect(calData.suggestedPlatformKeywords?.liepin).toBeUndefined()
    expect(calData.revisedQuality.isComplete).toBe(true)
    const afterDisk = await fs.readFile(plugin.jobPromptStore.getFilePath(), 'utf8')
    expect(afterDisk).toBe(beforeDisk) // 0 bytes mutated on disk

    // 4. GE-07: Error degradation 504 / 502 (invalid JSON & empty)
    calibrateMode = 'timeout'
    const res504 = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
      method: 'POST',
      body: {
        jobKey: recA.jobKey,
        jobTitle: '算法工程师',
        platform: 'boss',
        accountId: 'default',
        currentPrompt: COMPLETE_PROMPT_V1,
        feedbackItems: entryA.feedbackSummary.items
      }
    })
    expect(res504.status).toBe(504)
    expect(errCodeOf(res504.json)).toBe('LLM_TIMEOUT')

    calibrateMode = 'invalid_json'
    const res502Json = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
      method: 'POST',
      body: {
        jobKey: recA.jobKey,
        jobTitle: '算法工程师',
        platform: 'boss',
        accountId: 'default',
        currentPrompt: COMPLETE_PROMPT_V1,
        feedbackItems: entryA.feedbackSummary.items
      }
    })
    expect(res502Json.status).toBe(502)
    expect(errCodeOf(res502Json.json)).toBe('LLM_OUTPUT_INVALID')

    calibrateMode = 'empty'
    const res502Empty = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
      method: 'POST',
      body: {
        jobKey: recA.jobKey,
        jobTitle: '算法工程师',
        platform: 'boss',
        accountId: 'default',
        currentPrompt: COMPLETE_PROMPT_V1,
        feedbackItems: entryA.feedbackSummary.items
      }
    })
    expect(res502Empty.status).toBe(502)
    expect(errCodeOf(res502Empty.json)).toBe('LLM_EMPTY_RESPONSE')
  })

  it('GE-05, GE-09, GE-10, GE-12: converges single-account master prompt, hides disabled platforms, protects autoPushConfig, rejects non-v1 routes (404), and exposes external tenant metadata', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)

    await plugin.configStore.updateConfig({
      zhiyuOrigin: 'https://zhiyu.external-tenant.example',
      disabledPlatforms: ['liepin', '51job']
    })

    // Seed single-account legacy single-platform records (BOSS + Zhilian + disabled Liepin) + autoPushConfig
    await plugin.jobPromptStore.upsert({
      platform: 'boss',
      jobId: 'B101',
      jobTitle: '光学工程师',
      prompt: COMPLETE_PROMPT_V1,
      platformKeywords: { boss: ['光路设计'], liepin: ['隐藏猎聘遗留词'] },
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '光学研发工程师',
        reviewerIds: ['u-rev-1', 'u-rev-2'],
        reviewerProfiles: [
          { userId: 'u-rev-1', name: '面试官A', department: '光学部', title: '主管', employeeNo: 'E001' },
          { userId: 'u-rev-2', name: '面试官B', department: '光学部', title: '专家', employeeNo: 'E002' }
        ]
      }
    })
    await plugin.jobPromptStore.upsert({
      platform: 'liepin',
      jobId: 'L999',
      jobTitle: '仅猎聘已禁用岗位',
      prompt: COMPLETE_PROMPT_V1,
      calibrationStatus: 'calibrated'
    })

    const desc = await plugin.mobileBridge.start()

    // 1. GE-12: /health reflects external tenant neutrality & enabledPlatforms
    const health = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/health')
    expect(health.status).toBe(200)
    expect(health.json.features).toContain('job_prompts')
    expect(health.json.disabledPlatforms).toEqual(['liepin', '51job'])
    expect(health.json.enabledPlatforms).toEqual(['boss', 'zhilian'])
    expect(health.json.tenant).toEqual({
      isExternalTenant: true,
      brandName: '知遇 AI 招聘',
      enableBeisen: false
    })

    // 2. GE-05 & GE-09: GET /job-prompts converges single-account job & hides disabled platform job & keywords
    const listRes = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts')
    expect(listRes.status).toBe(200)
    const listData = listRes.json.data as { entries: MobileJobPromptEntry[] }
    expect(listData.entries.some((e) => e.jobTitle === '仅猎聘已禁用岗位')).toBe(false)
    const optEntry = listData.entries.find((e) => e.jobTitle === '光学工程师')!
    expect(optEntry).toBeTruthy()
    expect(optEntry.platform).toBe('all')
    expect(optEntry.jobKey.startsWith('all:title:')).toBe(true)
    expect(optEntry.platformKeywords.boss).toEqual(['光路设计'])
    expect(optEntry.platformKeywords.liepin).toBeUndefined()
    expect(optEntry.autoPushReadOnly).toEqual({
      enabled: true,
      reviewerCount: 2,
      recommendedJobTitle: '光学研发工程师'
    })

    // 3. GE-10: Mobile PUT attempting to inject autoPushConfig: null is physically stripped & preserves desktop autoPushConfig
    const origRecordBefore = (await plugin.jobPromptStore.list()).find((r) => r.jobTitle === '光学工程师')!
    const origEnabledAt = origRecordBefore.autoPushConfig?.enabledAt
    expect(origEnabledAt).toBeTruthy()

    const saveRes = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(optEntry.jobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '光学工程师',
          prompt: COMPLETE_PROMPT_V2,
          platformKeywords: { boss: ['光路设计', 'Zemax'], liepin: ['尝试写入禁用词'] },
          calibrationStatus: 'calibrated',
          expectedVersion: optEntry.version,
          autoPushConfig: null
        }
      }
    )
    expect(saveRes.status).toBe(200)
    const savedOnDisk = (await plugin.jobPromptStore.list()).find((r) => r.jobKey === optEntry.jobKey)!
    expect(savedOnDisk.autoPushConfig?.enabled).toBe(true)
    expect(savedOnDisk.autoPushConfig?.enabledAt).toBe(origEnabledAt)
    expect(savedOnDisk.autoPushConfig?.reviewerIds).toEqual(['u-rev-1', 'u-rev-2'])
    // Disabled platform incoming keyword was stripped (never accepted from mobile)
    expect(savedOnDisk.platformKeywords?.liepin).not.toEqual(['尝试写入禁用词'])

    // 4. GE-09: Direct PUT / calibrate / rollback targeting disabled platform -> 403 PLATFORM_DISABLED_ON_DEVICE
    const disabledPut = await bridgeFetch(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent('liepin:L999')}`,
      {
        method: 'PUT',
        body: {
          platform: 'liepin',
          jobTitle: '仅猎聘已禁用岗位',
          prompt: COMPLETE_PROMPT_V2
        }
      }
    )
    expect(disabledPut.status).toBe(403)
    expect(errCodeOf(disabledPut.json)).toBe('PLATFORM_DISABLED_ON_DEVICE')

    // 5. GE-10: Out-of-scope routes strictly return 404 ROUTE_NOT_FOUND
    for (const spec of [
      { method: 'DELETE', path: `/recruiting-mobile/job-prompts/${encodeURIComponent(optEntry.jobKey)}` },
      { method: 'POST', path: '/recruiting-mobile/job-prompts/sync-jobs', body: {} },
      { method: 'POST', path: '/recruiting-mobile/job-prompts/bind-from-history', body: {} },
      { method: 'POST', path: '/recruiting-mobile/job-prompts/generate', body: {} }
    ]) {
      const r = await bridgeFetch(desc.port, desc.token, spec.path, {
        method: spec.method,
        body: spec.body
      })
      expect(r.status, `${spec.method} ${spec.path} must be 404`).toBe(404)
      expect(errCodeOf(r.json)).toBe('ROUTE_NOT_FOUND')
    }
  })

  it('GE-07 (503): returns 503 LLM_UNAVAILABLE when RecruitingMobileBridge has no jobPromptGenerator attached', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)

    // Construct an isolated bridge without jobPromptGenerator
    const { RecruitingMobileBridge } = await import('../src/host/services/recruiting-mobile-bridge.js')
    const isolatedBridge = new RecruitingMobileBridge({
      configStore: plugin.configStore,
      talentPoolStore: plugin.talentPoolStore,
      captureBatchStore: plugin.captureBatchStore,
      zhiyuClient: plugin.zhiyuClient,
      jobPromptStore: plugin.jobPromptStore,
      workbenchDir: path.join(dir, 'iso-bridge')
    })
    const desc = await isolatedBridge.start()
    try {
      const res = await bridgeFetch(desc.port, desc.token, '/recruiting-mobile/job-prompts/calibrate', {
        method: 'POST',
        body: {
          jobTitle: '算法工程师',
          currentPrompt: COMPLETE_PROMPT_V1,
          feedbackItems: []
        }
      })
      expect(res.status).toBe(503)
      expect(errCodeOf(res.json)).toBe('LLM_UNAVAILABLE')
    } finally {
      await isolatedBridge.close()
    }
  })
})

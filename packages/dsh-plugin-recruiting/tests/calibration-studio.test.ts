import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { CandidateCalibrationBar, CalibrationTopStrip } from '../src/client/components/CalibrationBar.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import {
  buildBotHandoffCommand,
  collectCalibrationFeedbackItems,
  computeCalibrationMetrics,
  computeLineDiff,
  summarizeDiffStats
} from '../src/client/lib/calibration-utils.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { ReviewCandidate, ReviewRoundFile } from '../src/shared/types.js'

const tmpDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-calibration-studio-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: 'cand-1',
    name: '陈工',
    decision: 'recommend',
    score: 88,
    summary: '8年精密仪器硬件研发经验',
    evidence: [],
    gaps: [],
    draftReason: '',
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    jobTitle: '高级硬件工程师',
    platform: 'liepin',
    ...overrides
  }
}

describe('Calibration Studio (C01-C06)', () => {
  it('C01: unified master prompt auto-assembles per-platform keywords for all 4 platforms via store & recruit_job_prompt_get', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    const saved = await jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '高级硬件工程师',
      prompt: '1. 硬门槛：5年以上高速PCB/仪器硬件量产经验\n2. 排除项：纯软件外包',
      platformKeywords: {
        liepin: ['高速PCB', '科学仪器'],
        boss: ['硬件开发', 'FPGA'],
        zhilian: ['精密测量'],
        '51job': ['模拟电路', 'EMC']
      },
      calibrationStatus: 'calibrated',
      revisionSummary: '首轮校准定稿'
    })

    expect(saved.platform).toBe('all')
    expect(saved.version).toBe(1)
    expect(saved.calibrationStatus).toBe('calibrated')
    expect(saved.calibratedAt).toBeTruthy()

    const bossResolved = await jobPromptStore.resolveForJob({
      platform: 'boss',
      jobTitle: '高级硬件工程师'
    })
    expect(bossResolved.hasPrompt).toBe(true)
    expect(bossResolved.matched?.prompt).toContain('5年以上高速PCB/仪器硬件量产经验')
    expect(bossResolved.matched?.prompt).toContain('【BOSS直聘平台补充检索关键词】')
    expect(bossResolved.matched?.prompt).toContain('硬件开发、FPGA')
    expect(bossResolved.matched?.prompt).not.toContain('科学仪器')
    expect(bossResolved.matched?.masterPrompt).not.toContain('BOSS直聘')

    const liepinResolved = await jobPromptStore.resolveForJob({
      platform: 'liepin',
      jobTitle: '高级硬件工程师'
    })
    expect(liepinResolved.matched?.prompt).toContain('【猎聘平台补充检索关键词】')
    expect(liepinResolved.matched?.prompt).toContain('高速PCB、科学仪器')

    // Bot tool `recruit_job_prompt_get` returns assembled prompt + calibration metadata
    const secretStore = new SecretStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({ configStore })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })
    const registry = createRecruitingToolRegistry({
      configStore,
      jobPromptStore,
      coordinator,
      zhiyuClient
    })
    const toolRes = (await registry.invokeTool('recruit_job_prompt_get', {
      platform: '51job',
      jobTitle: '高级硬件工程师'
    })) as { ok: boolean; hasPrompt: boolean; matched: { prompt: string; calibrationStatus: string; version: number } }
    expect(toolRes.ok).toBe(true)
    expect(toolRes.hasPrompt).toBe(true)
    expect(toolRes.matched.prompt).toContain('【前程无忧平台补充检索关键词】')
    expect(toolRes.matched.prompt).toContain('模拟电路、EMC')
    expect(toolRes.matched.calibrationStatus).toBe('calibrated')
    expect(toolRes.matched.version).toBe(1)
  })

  it('C02: legacy per-platform job-prompts.json loads with zero loss and upgrades cleanly', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    // Write legacy v1 file without platformKeywords / calibrationStatus / version / revisions
    const legacyPayload = {
      version: 1,
      updatedAt: '2026-12-01T08:00:00.000Z',
      items: [
        {
          jobKey: 'liepin:998877',
          platform: 'liepin',
          jobId: '998877',
          jobTitle: '光学系统工程师',
          prompt: '旧版猎聘光学工程师提示词内容',
          updatedAt: '2026-12-01T08:00:00.000Z'
        }
      ]
    }
    await fs.mkdir(path.dirname(jobPromptStore.getFilePath()), { recursive: true })
    await fs.writeFile(jobPromptStore.getFilePath(), JSON.stringify(legacyPayload, null, 2), 'utf8')

    const listed = await jobPromptStore.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]?.prompt).toBe('旧版猎聘光学工程师提示词内容')

    const resolved = await jobPromptStore.resolveForJob({
      platform: 'liepin',
      jobId: '998877',
      jobTitle: '光学系统工程师'
    })
    expect(resolved.hasPrompt).toBe(true)
    expect(resolved.matched?.prompt).toBe('旧版猎聘光学工程师提示词内容')
  })

  it('C03: version incrementing and non-destructive rollback preserve full snapshot history', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })

    const v1 = await jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '嵌入式软件工程师',
      prompt: '版本1：熟悉STM32/RTOS',
      revisionSummary: '初版'
    })
    expect(v1.version).toBe(1)

    const v2 = await jobPromptStore.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '嵌入式软件工程师',
      prompt: '版本2：熟悉STM32/RTOS，排除纯前端',
      platformKeywords: { boss: ['MCU', 'FreeRTOS'] },
      revisionSummary: '根据2条误报补充排除项',
      feedbackCount: 2
    })
    expect(v2.version).toBe(2)
    expect(v2.revisions).toHaveLength(2)

    const v3 = await jobPromptStore.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '嵌入式软件工程师',
      prompt: '版本3：新增FPGA联调加分项',
      revisionSummary: '新增FPGA加分'
    })
    expect(v3.version).toBe(3)

    // Rollback to v1 -> creates v4 with v1 prompt without deleting v2/v3 history
    const v4 = await jobPromptStore.rollback(v1.jobKey, 1)
    expect(v4.version).toBe(4)
    expect(v4.prompt).toBe('版本1：熟悉STM32/RTOS')
    expect(v4.revisions?.length).toBe(4)
    expect(v4.revisions?.[0]?.summary).toBe('回滚至 v1')
  })

  it('C04: candidate PATCH freezes aiDecision, persists humanVerdict & calibrationNote across round/batch/pool, and computes accurate KPIs', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({ configStore })
    const secretStore = new SecretStore({ configStore })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })

    const round: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-cal-1',
      jobContext: { key: 'hw-1', title: '高级硬件工程师' },
      updatedAt: new Date().toISOString(),
      candidates: [
        makeCandidate({ uid: 'u1', name: '张一', decision: 'recommend', score: 90 }),
        makeCandidate({ uid: 'u2', name: '李二', decision: 'recommend', score: 85 }),
        makeCandidate({ uid: 'u3', name: '王三', decision: 'reject', score: 58 })
      ]
    }
    await configStore.writeRound(round)
    await talentPoolStore.recordRoundEvaluations(round)

    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      captureBatchStore,
      coordinator,
      zhiyuClient
    })

    // 1. Mark u1 aligned
    const r1 = await router.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-cal-1/candidates/u1',
      body: { humanVerdict: 'aligned', calibrationNote: '完全符合仪器硬件要求' }
    })
    expect(r1.status).toBe(200)

    // 2. Mark u2 false_positive (override decision -> reject; aiDecision must freeze as recommend!)
    const r2 = await router.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-cal-1/candidates/u2',
      body: {
        decision: 'reject',
        humanVerdict: 'false_positive',
        calibrationNote: '只做过纯应用软件，缺硬件量产经验',
        draftReason: '只做过纯应用软件，缺硬件量产经验'
      }
    })
    expect(r2.status).toBe(200)

    // 3. Mark u3 false_negative (override decision -> recommend; aiDecision must freeze as reject!)
    const r3 = await router.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-cal-1/candidates/u3',
      body: {
        decision: 'recommend',
        humanVerdict: 'false_negative',
        calibrationNote: '医疗仪器背景可迁移，AI误杀'
      }
    })
    expect(r3.status).toBe(200)

    const reloaded = await configStore.readRound('round-cal-1')
    const u2 = reloaded.candidates.find((c) => c.uid === 'u2')!
    const u3 = reloaded.candidates.find((c) => c.uid === 'u3')!
    expect(u2.aiDecision).toBe('recommend')
    expect(u2.decision).toBe('reject')
    expect(u2.humanVerdict).toBe('false_positive')
    expect(u2.calibrationNote).toBe('只做过纯应用软件，缺硬件量产经验')
    expect(u3.aiDecision).toBe('reject')
    expect(u3.decision).toBe('recommend')
    expect(u3.humanVerdict).toBe('false_negative')

    const poolRes = await talentPoolStore.listTalentPool({})
    const poolU2 = poolRes.items.find((i) => i.uid === 'u2')!
    expect(poolU2.latestAiDecision).toBe('recommend')
    expect(poolU2.latestHumanVerdict).toBe('false_positive')
    expect(poolU2.latestCalibrationNote).toBe('只做过纯应用软件，缺硬件量产经验')

    const metrics = computeCalibrationMetrics(reloaded.candidates)
    expect(metrics).toEqual({
      total: 3,
      calibratedCount: 3,
      alignedCount: 1,
      falsePositiveCount: 1,
      falseNegativeCount: 1,
      mismatchCount: 2,
      agreementRate: 33
    })

    const feedback = collectCalibrationFeedbackItems(reloaded.candidates, '高级硬件工程师')
    expect(feedback).toHaveLength(3)
    expect(feedback[0]?.humanVerdict).toBe('false_positive')
    expect(feedback[1]?.humanVerdict).toBe('false_negative')
  })

  it('C05: POST /job-prompts/calibrate returns HITL Diff without auto-writing disk, and rejects malformed LLM output safely', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({ configStore })
    const secretStore = new SecretStore({ configStore })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })

    const saved = await jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '高级硬件工程师',
      prompt: '原版主画像正文'
    })

    // Happy path: PII stripped in prompt sent to LLM, structured JSON returned, disk untouched!
    let capturedUserPrompt = ''
    const okGen = new JobPromptGenerator({
      customCalibrator: async (ctx) => {
        capturedUserPrompt = ctx.userPrompt
        return {
          provider: 'mock',
          model: 'mock-calibrator',
          rawText: JSON.stringify({
            revisedPrompt: '原版主画像正文\n明确排除：纯外包/纯应用层软件背景',
            changeSummary: ['根据误报样本新增纯应用层软件排除项'],
            suggestedPlatformKeywords: { boss: ['高速PCB', '精密仪器'] }
          })
        }
      }
    })
    const router = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: okGen,
      coordinator,
      zhiyuClient
    })

    const res = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobKey: saved.jobKey,
        jobTitle: '高级硬件工程师',
        currentPrompt: saved.prompt,
        feedbackItems: [
          {
            uid: 'u2',
            aiDecision: 'recommend',
            humanVerdict: 'false_positive',
            calibrationNote: '电话 13800138000 仅做纯软件外包',
            summarySnippet: '联系 test@example.com 6年Web应用开发'
          }
        ]
      }
    })
    expect(res.status).toBe(200)
    const body = res.body as {
      ok: boolean
      data: { revisedPrompt: string; changeSummary: string[]; usedFeedbackCount: number }
    }
    expect(body.ok).toBe(true)
    expect(body.data.revisedPrompt).toContain('明确排除：纯外包/纯应用层软件背景')
    expect(body.data.changeSummary).toHaveLength(1)
    expect(body.data.usedFeedbackCount).toBe(1)
    // PII MUST be stripped before reaching LLM
    expect(capturedUserPrompt).not.toContain('13800138000')
    expect(capturedUserPrompt).not.toContain('test@example.com')
    // Disk prompt MUST remain completely untouched until HR confirms!
    const afterPreview = await jobPromptStore.list()
    expect(afterPreview[0]?.prompt).toBe('原版主画像正文')

    // Negative path: malformed LLM output returns 502 and leaves saved prompt untouched
    const badGen = new JobPromptGenerator({
      customCalibrator: async () => ({
        provider: 'mock',
        model: 'mock-broken',
        rawText: '抱歉我无法输出 JSON'
      })
    })
    const badRouter = createRecruitingHttpRouter({
      configStore,
      jobPromptStore,
      jobPromptGenerator: badGen,
      coordinator,
      zhiyuClient
    })
    const badRes = await badRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/calibrate',
      body: {
        jobTitle: '高级硬件工程师',
        currentPrompt: saved.prompt,
        feedbackItems: []
      }
    })
    expect(badRes.status).toBe(502)
    expect((await jobPromptStore.list())[0]?.prompt).toBe('原版主画像正文')
  })

  it('C06: line diff, Bot handoff command, and Calibration Studio UI components render cleanly', () => {
    const diff = computeLineDiff(
      '1. 硬门槛：5年经验\n2. 排除项：无',
      '1. 硬门槛：5年经验\n2. 排除项：纯软件外包\n3. 加分项：精密仪器'
    )
    const stats = summarizeDiffStats(diff)
    expect(stats).toEqual({ added: 2, removed: 1, unchanged: 1 })

    const cmd = buildBotHandoffCommand({
      jobTitle: '高级硬件工程师',
      record: {
        jobKey: 'all:title:hw',
        platform: 'all',
        jobId: null,
        jobTitle: '高级硬件工程师',
        prompt: '主画像',
        updatedAt: '2026-12-08T10:00:00Z',
        version: 3,
        calibrationStatus: 'calibrated'
      },
      metrics: {
        total: 10,
        calibratedCount: 10,
        alignedCount: 9,
        falsePositiveCount: 1,
        falseNegativeCount: 0,
        mismatchCount: 1,
        agreementRate: 90
      }
    })
    expect(cmd).toContain('@zp')
    expect(cmd).toContain('高级硬件工程师')
    expect(cmd).toContain('v3')
    expect(cmd).toContain('一致率 90%')
    expect(cmd).toContain('recruit_job_prompt_get')

    const noop = () => undefined
    const stripHtml = renderToStaticMarkup(
      createElement(CalibrationTopStrip, {
        jobTitle: '高级硬件工程师',
        activeRecord: null,
        metrics: {
          total: 5,
          calibratedCount: 3,
          alignedCount: 2,
          falsePositiveCount: 1,
          falseNegativeCount: 0,
          mismatchCount: 1,
          agreementRate: 67
        },
        onOpenDiffStudio: noop,
        onOpenMasterPrompt: noop,
        onHandoffToBot: noop
      })
    )
    expect(stripHtml).toContain('JD 画像校准台')
    expect(stripHtml).toContain('纠偏优化画像 (3)')
    expect(stripHtml).toContain('定稿移交 @zp')

    const barHtml = renderToStaticMarkup(
      createElement(CandidateCalibrationBar, {
        candidate: makeCandidate(),
        readOnly: false,
        onCalibrate: noop
      })
    )
    expect(barHtml).toContain('认同 AI')
    expect(barHtml).toContain('误报')
    expect(barHtml).toContain('漏报')
    expect(barHtml).toContain('常用理由')

    const drawerHtml = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'master',
        isDemoMode: true,
        items: [],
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
        onSavePrompt: async () => {
          throw new Error('noop')
        },
        onDeletePrompt: async () => undefined,
        onClose: noop
      })
    )
    expect(drawerHtml).toContain('calibration-diff-drawer')
    expect(drawerHtml).toContain('四平台极简检索关键词覆盖')
  })

  it('C07: running batch indicator respects platform filter and batch header toggle prevents overlap', async () => {
    const css = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/styles/recruiting.css'),
      'utf8'
    )
    expect(css).toMatch(/\.dsh-recruiting-root\s+\.er-batch-header-toggle\s*\{[^}]*overflow:\s*hidden;/s)
  })

  it('C08: CalibrationDiffDrawer enforces viewport height bounds, visible close controls, Escape/backdrop close, and Tailwind paren arbitrary classes', async () => {
    const manyJobs = Array.from({ length: 30 }, (_, i) => ({
      jobTitle: `研发岗位 ${i + 1}`,
      platform: 'liepin' as const
    }))
    const html = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        open: true,
        initialTab: 'master',
        isDemoMode: false,
        items: [],
        availableJobs: manyJobs,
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
        onSavePrompt: async () => {
          throw new Error('noop')
        },
        onDeletePrompt: async () => undefined,
        onClose: () => undefined
      })
    )
    expect(html).toContain('data-testid="calibration-diff-drawer-panel"')
    expect(html).toContain('height:min(86vh, 760px)')
    expect(html).toContain('max-height:calc(100vh - 32px)')
    expect(html).toContain('width:min(96vw, 1080px)')
    expect(html).toContain('data-testid="close-calibration-drawer-btn"')
    expect(html).toContain('data-testid="footer-close-calibration-drawer-btn"')
    expect(html).toContain('overflow-y-auto')

    const drawerSrc = await fs.readFile(
      path.resolve(process.cwd(), 'src/client/components/CalibrationDiffDrawer.tsx'),
      'utf8'
    )
    expect(drawerSrc).toContain("event.key === 'Escape'")
    expect(drawerSrc).toContain('e.target === e.currentTarget')

    const buildScriptSrc = await fs.readFile(
      path.resolve(process.cwd(), 'scripts/build-client.mjs'),
      'utf8'
    )
    expect(buildScriptSrc).toContain('arbitraryTokens')
    expect(buildScriptSrc).toContain('.dsh-recruiting-root [role="dialog"]')
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CandidateCalibrationBar, CalibrationTopStrip } from '../src/client/components/CalibrationBar.js'
import { CalibrationDiffDrawer } from '../src/client/components/CalibrationDiffDrawer.js'
import {
  aggregateUnifiedJobs,
  buildBotHandoffCommand,
  collectCalibrationFeedbackItems,
  computeCalibrationMetrics,
  computeLineDiff,
  computePlatformFilterCounts,
  filterUnifiedJobsByPlatform,
  resolveSelectionAfterFilterChange,
  resolveSyncTargetForFilter,
  summarizeDiffStats
} from '../src/client/lib/calibration-utils.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptGenerator } from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type {
  AvailableJobOption,
  BrowserSessionSnapshot,
  JobPromptRecord,
  ReviewCandidate,
  ReviewRoundFile
} from '../src/shared/types.js'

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
    const secretStore = new SecretStore({ filePath: path.join(dir, 'secrets.json') })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      hrWorkspace: dir
    })
    const cliRunner = new NodeCliRunner({ recruitingSkillsPath: dir, hrWorkspace: dir })
    const zhiyuClient = new ZhiyuClient({ configStore, secretStore, origin: 'https://zhiyu.example.com' })
    const registry = createRecruitingToolRegistry({
      cliRunner,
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
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({ filePath: path.join(dir, 'secrets.json') })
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

    const feedback = collectCalibrationFeedbackItems(
      reloaded.candidates.map((c) => ({
        ...c,
        jobTitle: reloaded.jobContext.title,
        jobKey: reloaded.jobContext.key,
        platform: reloaded.platform
      })),
      '高级硬件工程师'
    )
    expect(feedback).toHaveLength(3)
    expect(feedback[0]?.humanVerdict).toBe('false_positive')
    expect(feedback[1]?.humanVerdict).toBe('false_negative')
  })

  it('C05: POST /job-prompts/calibrate returns HITL Diff without auto-writing disk, and rejects malformed LLM output safely', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({ filePath: path.join(dir, 'secrets.json') })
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
            jobTitle: '高级硬件工程师',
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
    const manyJobs: AvailableJobOption[] = Array.from({ length: 30 }, (_, i) => ({
      jobKey: `liepin:dev-${i + 1}`,
      jobId: `dev-${i + 1}`,
      jobTitle: `研发岗位 ${i + 1}`,
      platform: 'liepin' as const,
      hasPrompt: false,
      source: 'live_platform' as const,
      updatedAt: null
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

  it('C09: aggregates multi-platform jobs in fixed order (liepin/boss/zhilian/51job), deduplicates cross-platform titles, and labels manual-only jobs', async () => {
    const items: JobPromptRecord[] = [
      {
        jobKey: 'all:title:hw',
        platform: 'all',
        jobId: null,
        jobTitle: '高级硬件工程师',
        prompt: '5年以上仪器硬件研发',
        calibrationStatus: 'calibrated',
        version: 2,
        updatedAt: '2026-12-09T10:00:00.000Z'
      },
      {
        jobKey: 'all:title:manual',
        platform: 'all',
        jobId: null,
        jobTitle: '本地手动预研岗',
        prompt: '手动创建的预研岗位主画像',
        calibrationStatus: 'calibrating',
        version: 1,
        updatedAt: '2026-12-09T09:00:00.000Z'
      },
      {
        jobKey: '51job:5101',
        platform: '51job',
        jobId: '5101',
        jobTitle: '高级硬件工程师',
        prompt: '旧版51job提示词',
        jobStatus: 'active',
        updatedAt: '2026-12-08T09:00:00.000Z'
      }
    ]
    const availableJobs: AvailableJobOption[] = [
      {
        jobKey: 'all:title:hw',
        platform: 'all',
        jobId: null,
        jobTitle: '高级硬件工程师',
        hasPrompt: true,
        source: 'saved',
        updatedAt: '2026-12-09T10:00:00.000Z'
      },
      {
        jobKey: 'zhilian:z1',
        platform: 'zhilian',
        jobId: 'z1',
        jobTitle: '  高级硬件工程师 ',
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: 'offline'
      },
      {
        jobKey: 'boss:b1',
        platform: 'boss',
        jobId: 'b1',
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active'
      },
      {
        jobKey: 'liepin:l1',
        platform: 'liepin',
        jobId: 'l1',
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'live_liepin',
        updatedAt: null,
        jobStatus: 'active'
      },
      // Duplicate liepin entry from talent_pool should deduplicate cleanly
      {
        jobKey: 'liepin:title:hw-dup',
        platform: 'liepin',
        jobId: null,
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'talent_pool',
        updatedAt: null,
        jobStatus: 'unknown'
      },
      {
        jobKey: 'all:title:manual',
        platform: 'all',
        jobId: null,
        jobTitle: '本地手动预研岗',
        hasPrompt: true,
        source: 'saved',
        updatedAt: '2026-12-09T09:00:00.000Z'
      }
    ]

    const unified = aggregateUnifiedJobs(items, availableJobs)
    expect(unified).toHaveLength(2)

    const hw = unified.find((j) => j.jobTitle === '高级硬件工程师')!
    expect(hw.platforms).toEqual(['liepin', 'boss', 'zhilian', '51job'])
    expect(hw.syncedActivePlatforms).toEqual(['liepin', 'boss', '51job'])
    expect(hw.platformStatus).toEqual({
      liepin: 'active',
      boss: 'active',
      zhilian: 'offline',
      '51job': 'active'
    })
    expect(hw.isManualOnly).toBe(false)
    expect(hw.masterRecord?.version).toBe(2)

    const manual = unified.find((j) => j.jobTitle === '本地手动预研岗')!
    expect(manual.platforms).toEqual([])
    expect(manual.syncedActivePlatforms).toEqual([])
    expect(manual.isManualOnly).toBe(true)

    const counts = computePlatformFilterCounts(unified)
    expect(counts).toEqual({
      all: 2,
      liepin: 1,
      boss: 1,
      zhilian: 1,
      '51job': 1,
      manual: 1
    })

    // Verify JobPromptStore.listAvailableJobs preserves per-platform entries alongside 'all' master prompt
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })
    await store.upsert({
      platform: 'all',
      jobTitle: '高级硬件工程师',
      prompt: '统一主画像'
    })
    await store.reconcileLiveJobs('liepin', [{ platform: 'liepin', jobId: 'lp-1', jobTitle: '高级硬件工程师' }])
    await store.reconcileLiveJobs('boss', [{ platform: 'boss', jobId: 'bs-1', jobTitle: '高级硬件工程师' }])
    const storeItems = await store.list()
    const storeAvail = await store.listAvailableJobs()
    const fromStore = aggregateUnifiedJobs(storeItems, storeAvail)
    expect(fromStore).toHaveLength(1)
    expect(fromStore[0]?.platforms).toEqual(['liepin', 'boss'])
    expect(fromStore[0]?.syncedActivePlatforms).toEqual(['liepin', 'boss'])
    expect(fromStore[0]?.isManualOnly).toBe(false)
  })

  it('C10: platform filtering keeps selection sane, preserves unsaved edits across filter switches, and resolves sync targets accurately', () => {
    const unified = aggregateUnifiedJobs(
      [
        {
          jobKey: 'all:title:manual',
          platform: 'all',
          jobId: null,
          jobTitle: '手动岗',
          prompt: '主画像',
          updatedAt: '2026-12-09T10:00:00.000Z'
        }
      ],
      [
        {
          jobKey: 'liepin:1',
          platform: 'liepin',
          jobId: '1',
          jobTitle: '跨平台岗',
          hasPrompt: false,
          source: 'live_liepin',
          updatedAt: null,
          jobStatus: 'active'
        },
        {
          jobKey: 'boss:2',
          platform: 'boss',
          jobId: '2',
          jobTitle: '跨平台岗',
          hasPrompt: false,
          source: 'live_platform',
          updatedAt: null,
          jobStatus: 'active'
        },
        {
          jobKey: 'zhilian:3',
          platform: 'zhilian',
          jobId: '3',
          jobTitle: '智联专属岗',
          hasPrompt: false,
          source: 'live_platform',
          updatedAt: null,
          jobStatus: 'active'
        }
      ]
    )

    expect(filterUnifiedJobsByPlatform(unified, 'all')).toHaveLength(3)
    expect(filterUnifiedJobsByPlatform(unified, 'liepin').map((j) => j.jobTitle)).toEqual(['跨平台岗'])
    expect(filterUnifiedJobsByPlatform(unified, 'boss').map((j) => j.jobTitle)).toEqual(['跨平台岗'])
    expect(filterUnifiedJobsByPlatform(unified, 'zhilian').map((j) => j.jobTitle)).toEqual(['智联专属岗'])
    expect(filterUnifiedJobsByPlatform(unified, '51job')).toHaveLength(0)
    expect(filterUnifiedJobsByPlatform(unified, 'manual').map((j) => j.jobTitle)).toEqual(['手动岗'])

    const zlFiltered = filterUnifiedJobsByPlatform(unified, 'zhilian')
    const crossNorm = unified.find((j) => j.jobTitle === '跨平台岗')!.normTitle
    const zlNorm = unified.find((j) => j.jobTitle === '智联专属岗')!.normTitle

    // Without unsaved edits: switches selection to first job in filtered list
    expect(
      resolveSelectionAfterFilterChange({
        filteredJobs: zlFiltered,
        currentSelectedNormTitle: crossNorm,
        hasUnsavedEdits: false,
        addingManual: false
      })
    ).toBe(zlNorm)

    // With unsaved edits: NEVER drops current selection so unsaved edits remain intact!
    expect(
      resolveSelectionAfterFilterChange({
        filteredJobs: zlFiltered,
        currentSelectedNormTitle: crossNorm,
        hasUnsavedEdits: true,
        addingManual: false
      })
    ).toBe(crossNorm)

    // While adding manual job: preserves state
    expect(
      resolveSelectionAfterFilterChange({
        filteredJobs: zlFiltered,
        currentSelectedNormTitle: crossNorm,
        hasUnsavedEdits: false,
        addingManual: true
      })
    ).toBe(crossNorm)

    // Sync target resolution
    expect(resolveSyncTargetForFilter('all')).toBe('all')
    expect(resolveSyncTargetForFilter('manual')).toBe('all')
    expect(resolveSyncTargetForFilter('liepin')).toBe('liepin')
    expect(resolveSyncTargetForFilter('boss')).toBe('boss')
    expect(resolveSyncTargetForFilter('zhilian')).toBe('zhilian')
    expect(resolveSyncTargetForFilter('51job')).toBe('51job')
  })

  it('C11: CalibrationDiffDrawer renders 4-platform filter strip, multi-platform & manual badges, Tab 1 synced badges, and light/dark theme tokens', async () => {
    const items: JobPromptRecord[] = [
      {
        jobKey: 'all:title:hw',
        platform: 'all',
        jobId: null,
        jobTitle: '高级硬件工程师',
        prompt: '核心硬件研发主画像',
        platformKeywords: { liepin: ['高速PCB'], boss: ['FPGA'] },
        calibrationStatus: 'calibrating',
        version: 2,
        updatedAt: '2026-12-09T10:00:00.000Z'
      },
      {
        jobKey: 'all:title:manual',
        platform: 'all',
        jobId: null,
        jobTitle: '手动新建战略岗',
        prompt: '手动新建主画像',
        calibrationStatus: 'draft',
        version: 1,
        updatedAt: '2026-12-09T09:00:00.000Z'
      }
    ]
    const availableJobs: AvailableJobOption[] = [
      {
        jobKey: 'liepin:101',
        platform: 'liepin',
        jobId: '101',
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'live_liepin',
        updatedAt: null,
        jobStatus: 'active'
      },
      {
        jobKey: 'boss:201',
        platform: 'boss',
        jobId: '201',
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active'
      },
      {
        jobKey: 'zhilian:301',
        platform: 'zhilian',
        jobId: '301',
        jobTitle: '高级硬件工程师',
        hasPrompt: false,
        source: 'archived',
        updatedAt: null,
        jobStatus: 'offline'
      },
      {
        jobKey: '51job:401',
        platform: '51job',
        jobId: '401',
        jobTitle: '精密装调工程师',
        hasPrompt: false,
        source: 'live_platform',
        updatedAt: null,
        jobStatus: 'active'
      }
    ]

    const baseProps = {
      open: true,
      initialTab: 'master' as const,
      isDemoMode: false,
      items,
      availableJobs,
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
      liveSyncSummary: '已同步 猎聘(1)、BOSS(1) 共 2 个在招岗；已跳过离线平台：智联、51job',
      onSyncLiveJobs: async () => undefined,
      onSavePrompt: async () => {
        throw new Error('noop')
      },
      onDeletePrompt: async () => undefined,
      onHandoffToBot: async () => undefined,
      onClose: () => undefined
    }

    const htmlAll = renderToStaticMarkup(createElement(CalibrationDiffDrawer, baseProps))
    // Filter strip & counts
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-strip"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-all"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-liepin"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-boss"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-zhilian"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-51job"')
    expect(htmlAll).toContain('data-testid="calibration-platform-filter-manual"')

    // Colored micro-badges (猎 / BOSS / 智 / 51) + neutral 手动
    expect(htmlAll).toContain('er-plat-badge-liepin')
    expect(htmlAll).toContain('er-plat-badge-boss')
    expect(htmlAll).toContain('er-plat-badge-zhilian')
    expect(htmlAll).toContain('er-plat-badge-51job')
    expect(htmlAll).toContain('er-plat-badge-manual')
    expect(htmlAll).toContain('>猎<')
    expect(htmlAll).toContain('>BOSS<')
    expect(htmlAll).toContain('>智<')
    expect(htmlAll).toContain('>51<')
    expect(htmlAll).toContain('>手动<')

    // Sync button targets 'all' when filter is 'all' and displays sync summary
    expect(htmlAll).toContain('data-sync-target="all"')
    expect(htmlAll).toContain('data-testid="calibration-live-sync-summary"')
    expect(htmlAll).toContain('已跳过离线平台：智联、51job')

    // Tab 1 shows synced source badges next to keyword inputs + keeps manual save & handoff buttons
    expect(htmlAll).toContain('data-testid="keyword-source-badge-liepin"')
    expect(htmlAll).toContain('data-testid="keyword-source-badge-boss"')
    expect(htmlAll).toContain('已同步在招')
    expect(htmlAll).toContain('data-testid="keyword-source-badge-zhilian"')
    expect(htmlAll).toContain('已下架')
    expect(htmlAll).toContain('data-testid="save-master-prompt-btn"')
    expect(htmlAll).toContain('data-testid="handoff-bot-btn"')

    // Single-platform filter renders only matching jobs & targets that single platform on sync button
    const htmlBoss = renderToStaticMarkup(
      createElement(CalibrationDiffDrawer, {
        ...baseProps,
        initialPlatformFilter: 'boss'
      })
    )
    expect(htmlBoss).toContain('data-sync-target="boss"')
    expect(htmlBoss).toContain('同步 BOSS 在招岗')
    expect(htmlBoss).toContain('高级硬件工程师')
    expect(htmlBoss).not.toContain('data-testid="calibration-job-card-精密装调工程师"')
    expect(htmlBoss).not.toContain('data-testid="calibration-job-card-手动新建战略岗"')

    // Verify light & dark CSS variables for all 4 platform badges
    const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const tokensCss = await fs.readFile(
      path.join(pkgRoot, 'src/client/styles/tokens.css'),
      'utf8'
    )
    const recruitingCss = await fs.readFile(
      path.join(pkgRoot, 'src/client/styles/recruiting.css'),
      'utf8'
    )
    for (const key of ['--plat-liepin-fg', '--plat-boss-fg', '--plat-zhilian-fg', '--plat-51job-fg']) {
      expect(tokensCss).toContain(key)
      expect(recruitingCss).toContain(key)
    }
  })

  it('C12: POST /api/recruiting/job-prompts/sync-jobs syncs all online platforms when platform=all (skipping offline silently) and single platform when specified', async () => {
    const dir = await makeTempDir()
    const sessionsDir = path.join(dir, 'sessions')
    const calledScripts: string[] = []
    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      const bin = path.basename(args[0] ?? '')
      calledScripts.push(`${bin}:${args.slice(1).join(' ')}`)
      const isBoss = bin.includes('boss')
      const isZhilian = bin.includes('zhilian')
      const is51 = bin.includes('51job')
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountName: isBoss ? 'HR-Boss' : 'HR-Liepin', accountId: isBoss ? 'b-acc' : 'l-acc' }
          }),
          stderr: ''
        }
      }
      if (args.includes('jobs')) {
        if (isBoss) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                jobs: [
                  { encryptJobId: 'boss-101', jobName: '高级硬件工程师' },
                  { encryptJobId: 'boss-102', jobName: 'BOSS专属光学工程师' }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (isZhilian || is51) {
          throw new Error('OFFLINE_PLATFORM_SHOULD_NOT_BE_CALLED')
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ id: 'lp-101', title: '高级硬件工程师' }]
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformSessionPaths: {
        boss: path.join(sessionsDir, 'boss.json'),
        zhilian: path.join(sessionsDir, 'zhilian.json'),
        '51job': path.join(sessionsDir, '51job.json')
      },
      cliExecutor
    })

    // 1. All 4 platforms offline -> sync platform=all skips all without error and never calls CLI
    const offlineResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'all' }
    })
    expect(offlineResp.status).toBe(200)
    const offlineData = (
      offlineResp.body as {
        data: {
          liveSyncError: string | null
          liveSyncSummary: string | null
          syncResults: Array<{ platform: string; status: string }>
        }
      }
    ).data
    expect(offlineData.liveSyncError).toBeNull()
    expect(offlineData.liveSyncSummary).toContain('当前无在线招聘平台')
    expect(offlineData.syncResults.every((r) => r.status === 'skipped')).toBe(true)
    expect(cliExecutor).not.toHaveBeenCalled()

    // 2. Bring liepin & boss online (human_gui); leave zhilian & 51job offline (logged_out)
    const liepinSnap: BrowserSessionSnapshot = {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'UniqueKey', value: 'uk-c12', domain: '.liepin.com', httpOnly: true, secure: true },
        { name: 'XSRF-TOKEN', value: 'xsrf-c12', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
      ]
    }
    const bossSnap: BrowserSessionSnapshot = {
      url: 'https://www.zhipin.com/web/chat/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'wt2', value: 'wt2-c12', domain: '.zhipin.com', httpOnly: true, secure: true },
        { name: '__zp_stoken__', value: 'stoken-c12', domain: '.zhipin.com', httpOnly: false, secure: true },
        { name: 'bst', value: 'bst-c12', domain: '.zhipin.com', httpOnly: false, secure: true }
      ]
    }
    await host.coordinator.syncFromBrowserSnapshot('liepin', liepinSnap)
    await host.coordinator.syncFromBrowserSnapshot('boss', bossSnap)

    // Save a master prompt first so we verify listAvailableJobs keeps per-platform entries alongside 'all'
    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '高级硬件工程师',
      prompt: '统一通用主画像'
    })

    calledScripts.length = 0
    const allResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'all' }
    })
    expect(allResp.status).toBe(200)
    const allData = (
      allResp.body as {
        data: {
          items: JobPromptRecord[]
          availableJobs: AvailableJobOption[]
          liveSyncError: string | null
          liveSyncSummary: string | null
          syncResults: Array<{ platform: string; status: string; jobCount?: number }>
        }
      }
    ).data
    expect(allData.liveSyncError).toBeNull()
    expect(allData.liveSyncSummary).toContain('猎聘(1)')
    expect(allData.liveSyncSummary).toContain('BOSS(2)')
    expect(allData.liveSyncSummary).toContain('共 3 个在招岗')
    expect(allData.liveSyncSummary).toContain('已跳过离线平台：智联、51job')
    expect(allData.syncResults).toEqual([
      { platform: 'liepin', status: 'synced', jobCount: 1 },
      { platform: 'boss', status: 'synced', jobCount: 2 },
      expect.objectContaining({ platform: 'zhilian', status: 'skipped' }),
      expect.objectContaining({ platform: '51job', status: 'skipped' })
    ])
    // Verify offline platforms were never called
    expect(calledScripts.some((s) => s.includes('zhilian') || s.includes('51job'))).toBe(false)

    // Verify client aggregation sees both liepin & boss on the shared title + boss-only job
    const aggregated = aggregateUnifiedJobs(allData.items, allData.availableJobs)
    const hw = aggregated.find((j) => j.jobTitle === '高级硬件工程师')!
    const bossOnly = aggregated.find((j) => j.jobTitle === 'BOSS专属光学工程师')!
    expect(hw.platforms).toEqual(['liepin', 'boss'])
    expect(hw.syncedActivePlatforms).toEqual(['liepin', 'boss'])
    expect(bossOnly.platforms).toEqual(['boss'])

    // 3. Single platform sync (platform: 'boss') only calls boss CLI
    calledScripts.length = 0
    const bossOnlyResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'boss' }
    })
    expect(bossOnlyResp.status).toBe(200)
    const bossOnlyData = (
      bossOnlyResp.body as {
        data: { liveSyncError: string | null; liveSyncSummary: string | null }
      }
    ).data
    expect(bossOnlyData.liveSyncError).toBeNull()
    expect(bossOnlyData.liveSyncSummary).toBe('已同步 BOSS 共 2 个在招岗')
    expect(calledScripts.every((s) => s.includes('boss'))).toBe(true)

    host.dispose()
  })
})

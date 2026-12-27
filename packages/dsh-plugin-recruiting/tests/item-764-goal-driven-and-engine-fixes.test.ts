import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { buildCalibrationTruthSection } from '../src/host/dsh-plugin.js'
import {
  evaluateRecruitingSpecialistShellHygieneGuard,
  PreExecuteGuardBlockedError,
  RECRUITING_SHELL_SLEEP_FORBIDDEN_CODE,
  RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE
} from '../src/host/guard-policy.js'
import {
  CANDIDATE_HARD_REDLINE_VIOLATION_CODE,
  evaluateCandidateGreetHardRedlines,
  JOB_PROMPT_MISSING_HIGH_RISK_CODE,
  REVIEW_DECISION_CONTRADICTION_CODE
} from '../src/host/services/candidate-hard-redline.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import { formatJobRotationHintLine, JobRotationStore } from '../src/host/services/job-rotation-store.js'
import {
  classifyPlatformSignal,
  NodeCliRunner,
  validateZhilianSearchKeywordGuard,
  ZHILIAN_SEARCH_KEYWORD_INVALID_CODE,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item764-'): Promise<string> {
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

async function syncPlatformCookies(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  platform: PlatformId,
  accountId = 'default'
) {
  const cookies =
    platform === 'zhilian'
      ? [
          { name: 'at', value: `at-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: `rt-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-id', value: 'dev-764', domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-sn', value: 'sn-764', domain: '.zhaopin.com', path: '/' }
        ]
      : [{ name: 'wt2', value: `wt2-${accountId}`, domain: '.zhipin.com', path: '/' }]
  await host.coordinator.syncFromBrowserSnapshot(
    platform,
    {
      url:
        platform === 'zhilian'
          ? 'https://rd6.zhaopin.com/app/index'
          : 'https://www.zhipin.com/web/chat/index',
      userAgent: 'Mozilla/5.0 Chrome/134',
      cookies
    },
    accountId
  )
}

describe('Item #764: Goal-driven engine (no 20m time cap), Zhilian reconcile, hard redlines, BOSS/Zhilian protocol fixes & shell hygiene', () => {
  it('P0-1.1: removes 20m time cap completely — running 25m/60m/95m NEVER sets targetMet=true or prompts early exit, and decouples inbox time from sourcing time', async () => {
    const dir = await makeTempDir('item764-p01-time-')
    let clock = Date.parse('2026-12-27T01:00:00Z')
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      now: () => clock,
      targetGreetsByPlatform: { zhilian: 15, boss: 10 },
      // Legacy deprecated option must be ignored
      timeBudgetMinutes: 20
    })

    // First 12 minutes spent cleaning inbox / downloading attachments
    tracker.recordEvent('zhilian', 'default', 'sess-goal', {
      kind: 'inbox_reconciled',
      pendingAttachments: 3,
      pendingReplies: 1
    })
    clock += 12 * 60_000
    tracker.recordEvent('zhilian', 'default', 'sess-goal', {
      kind: 'sourcing_page',
      streamKey: 'search:J1:低温:RELEVANCE',
      jobId: 'J1',
      jobTitle: '低温测控工程师',
      freshCards: 20,
      exhausted: false
    })

    // Advance 25m, 60m, 95m in realistic active steps (10m per step so active round stays live) -> NEVER time_budget_reached!
    for (const targetSourcingMin of [25, 60, 95]) {
      while (clock < Date.parse('2026-12-27T01:00:00Z') + (12 + targetSourcingMin) * 60_000) {
        clock += 10 * 60_000
        tracker.recordEvent('zhilian', 'default', 'sess-goal', {
          kind: 'resume_read',
          jobId: 'J1',
          jobTitle: '低温测控工程师'
        })
      }
      const snap = tracker.getSnapshot('zhilian', 'default', 'sess-goal')!
      expect(snap.elapsedMinutes).toBeGreaterThanOrEqual(12 + targetSourcingMin)
      expect(snap.targetMet).toBe(false)
      expect(snap.exitReason).toBe('in_progress')
      expect(snap.progressBanner).toContain('[本轮进度:')
      expect(snap.progressBanner).not.toContain('本轮达标')
      expect(snap.progressBanner).not.toContain('20分钟')
      expect(snap.progressBanner).not.toContain('时间预算')
      expect(snap.progressBanner).not.toContain('可落盘并结束')
      expect(snap.sourcingElapsedMinutes).toBeLessThan(snap.elapsedMinutes)
    }

    // Reaches targetMet ONLY when real greet target is satisfied
    for (let i = 0; i < 15; i += 1) {
      tracker.recordEvent('zhilian', 'default', 'sess-goal', {
        kind: 'greet_succeeded',
        jobId: 'J1',
        jobTitle: '低温测控工程师'
      })
    }
    const done = tracker.getSnapshot('zhilian', 'default', 'sess-goal')!
    expect(done.targetMet).toBe(true)
    expect(done.exitReason).toBe('target_greets_reached')
    expect(done.progressBanner).toContain('[本轮达标:')
  })

  it('P0-1.2: same-round inbox reconcile NEVER expires mid-round (25m/60m/90m), while a new delivery/round still enforces INBOX_RECONCILE_REQUIRED_FIRST', async () => {
    const dir = await makeTempDir('item764-p01-inbox-ttl-')
    let clock = Date.parse('2026-12-27T02:00:00Z')
    let searchCalls = 0
    let recommendCalls = 0

    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: '1001', accountName: '测试HR' } }),
          stderr: ''
        }
      }
      if (args.includes('conversations')) {
        // Simulate real Zhilian all-tab sweep returning >30 historical chats (`hasMore: true`)!
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [],
              hasMore: true
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('search')) {
        searchCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [], hasMore: false } }),
          stderr: ''
        }
      }
      if (args.includes('recommend')) {
        recommendCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: [], hasMore: false } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      roundProgressOptions: { now: () => clock },
      now: () => clock,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'zhilian')
      const delivery1 = {
        sessionId: 'sched-long-round',
        isAutomatedTurn: true,
        deliveryId: 'del_round_001',
        deliveryStartedAtMs: clock
      }
      host.roundProgressTracker.beginTurnDelivery('sched-long-round', 'del_round_001', clock)

      // Before reconcile -> blocked
      const preBlock = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'J1', keyword: '低温' },
        delivery1
      )) as { ok: boolean; errorCode?: string }
      expect(preBlock.ok).toBe(false)
      expect(preBlock.errorCode).toBe('INBOX_RECONCILE_REQUIRED_FIRST')

      // P0-1.3: Zhilian reconcile succeeds AND marks inbox clean even with benign `hasMore: true` on all-tab sweep!
      const inboxRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        delivery1
      )) as { ok: boolean; data: { progressBanner?: string; roundProgress?: { inboxReconciledAtMs: number | null } } }
      expect(inboxRes.ok).toBe(true)
      expect(inboxRes.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(inboxRes.data.progressBanner).toContain('收件已清')
      expect(inboxRes.data.progressBanner).not.toContain('收件未清')

      // Advance 25m, 60m, 90m within the SAME active round -> ZERO INBOX_RECONCILE_REQUIRED_FIRST!
      for (const jumpMin of [25, 35, 30]) {
        clock += jumpMin * 60_000
        expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sched-long-round')).toBe(true)
        const sRes = (await host.toolRegistry.invokeTool(
          'recruit_channel_search',
          { platform: 'zhilian', jobId: 'J1', keyword: '低温' },
          delivery1
        )) as { ok: boolean; errorCode?: string }
        expect(sRes.ok).toBe(true)
        const rRes = (await host.toolRegistry.invokeTool(
          'recruit_channel_recommend',
          { platform: 'zhilian', jobId: 'J1' },
          delivery1
        )) as { ok: boolean; errorCode?: string }
        expect(rRes.ok).toBe(true)
      }
      expect(searchCalls).toBe(3)
      expect(recommendCalls).toBe(3)

      // Start a NEW delivery / round -> requires fresh inbox reconcile again!
      clock += 5 * 60_000
      host.roundProgressTracker.beginTurnDelivery('sched-long-round', 'del_round_002', clock)
      const newRoundBlocked = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        { platform: 'zhilian', jobId: 'J1', keyword: '低温' },
        {
          sessionId: 'sched-long-round',
          isAutomatedTurn: true,
          deliveryId: 'del_round_002',
          deliveryStartedAtMs: clock
        }
      )) as { ok: boolean; errorCode?: string }
      expect(newRoundBlocked.ok).toBe(false)
      expect(newRoundBlocked.errorCode).toBe('INBOX_RECONCILE_REQUIRED_FIRST')
    } finally {
      host.dispose()
    }
  })

  it('P0-1.4 + P1-1 #4: tracks per-job greet goals without starving Job 2..N and persists LRU JobRotationStore order across reloads', async () => {
    const dir = await makeTempDir('item764-perjob-rot-')
    let clock = Date.parse('2026-12-27T03:00:00Z')
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      now: () => clock,
      targetGreetsByPlatform: { boss: 3 }
    })

    tracker.recordEvent('boss', 'default', 'sess-multi', {
      kind: 'register_jobs',
      jobs: [
        { jobId: 'J1', jobTitle: '光学工程师', targetGreets: 2 },
        { jobId: 'J2', jobTitle: '低温系统工程师', targetGreets: 2 }
      ]
    })
    tracker.recordEvent('boss', 'default', 'sess-multi', { kind: 'greet_succeeded', jobId: 'J1' })
    const afterJ1Done = tracker.recordEvent('boss', 'default', 'sess-multi', {
      kind: 'greet_succeeded',
      jobId: 'J1'
    })
    // Job 1 reached 2/2, but Job 2 is still 0/2 -> MUST NOT declare targetMet=true!
    expect(afterJ1Done.targetMet).toBe(false)
    expect(afterJ1Done.exitReason).toBe('in_progress')
    expect(afterJ1Done.progressBanner).toContain('光学工程师 2/2')
    expect(afterJ1Done.progressBanner).toContain('低温系统工程师 0/2')

    tracker.recordEvent('boss', 'default', 'sess-multi', { kind: 'greet_succeeded', jobId: 'J2' })
    const allJobsDone = tracker.recordEvent('boss', 'default', 'sess-multi', {
      kind: 'greet_succeeded',
      jobId: 'J2'
    })
    expect(allJobsDone.targetMet).toBe(true)
    expect(allJobsDone.exitReason).toBe('target_greets_reached')

    // Multi-job LRU rotation persistence
    const rot1 = new JobRotationStore({ workbenchDir: dir, now: () => clock })
    await rot1.recordJobActivity({ platform: 'zhilian', accountId: 'default', jobId: 'J1', jobTitle: '岗位1', kind: 'sourcing' })
    clock += 60_000
    await rot1.recordJobActivity({ platform: 'zhilian', accountId: 'default', jobId: 'J2', jobTitle: '岗位2', kind: 'sourcing' })

    // Reload from disk in fresh instance: J3 (never run) must be #1, then J1 (older), then J2 (most recent)
    const rot2 = new JobRotationStore({ workbenchDir: dir, now: () => clock })
    const queue = rot2.getRotationQueueSync('zhilian', 'default', [
      { jobId: 'J1', jobTitle: '岗位1' },
      { jobId: 'J2', jobTitle: '岗位2' },
      { jobId: 'J3', jobTitle: '岗位3' }
    ])
    expect(queue.map((q) => q.jobId)).toEqual(['J3', 'J1', 'J2'])
    expect(queue[0]?.neverRun).toBe(true)
    const hint = formatJobRotationHintLine(queue)
    expect(hint).toContain('1.岗位3(J3·待首跑)')
    const stat = await fs.stat(rot2.getFilePath())
    expect(stat.mode & 0o777).toBe(0o600)
  })

  it('P0-2: read-only recruit_channel_resume falls back to local archived resume on OUTBOUND_RESERVE_BUDGET_REACHED and NEVER marks round outbound_reserve_reached', async () => {
    const dir = await makeTempDir('item764-p02-resume-')
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: '9001', accountName: '智联HR' } }),
          stderr: ''
        }
      }
      if (args.includes('resume')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'OUTBOUND_RESERVE_BUDGET_REACHED',
              message: '已达智联外发预留水位线（32/32，硬上限 40）',
              details: { isSafetyCooldown: true, isOutboundReserve: true, window: '10m', observed: 32, limit: 32 }
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })
    try {
      await syncPlatformCookies(host, 'zhilian')

      // 1. Already-archived candidate -> seamless local archive fallback when upstream hits outbound reserve!
      const longResume =
        '姓名：张工\n年龄：30岁\n学历：硕士 · 中国科学技术大学 · 凝聚态物理\n工作经历：2020.07-至今 某研究所 低温测控工程师，主导稀释制冷机与低温恒温器系统集成、PID 温控与 LabVIEW 测控平台开发，具备丰富量子测控实战经验。'
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: '881001', candidateRef: 'RN_ARCHIVED_1', name: '张工', resumeText: longResume },
        { platform: 'zhilian', accountId: 'default', uid: '881001', candidateRef: 'RN_ARCHIVED_1', jobId: 'J1' }
      )
      const fallbackRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_resume',
        { platform: 'zhilian', candidateRef: 'RN_ARCHIVED_1', input: { uid: '881001', jobNumber: 'J1' } },
        { sessionId: 'sess-p02' }
      )) as { ok: boolean; data: { servedFromLocalArchiveFallback?: boolean; bypassedBudgetCode?: string; fullText?: string } }
      expect(fallbackRes.ok).toBe(true)
      expect(fallbackRes.data.servedFromLocalArchiveFallback).toBe(true)
      expect(fallbackRes.data.bypassedBudgetCode).toBe('OUTBOUND_RESERVE_BUDGET_REACHED')
      expect(fallbackRes.data.fullText).toContain('稀释制冷机')

      // 2. Unarchived candidate hitting OUTBOUND_RESERVE_BUDGET_REACHED on read-only resume ->
      // retryable=true, isRiskBlocked=false, doNotEndRound=true, and NEVER marks round outbound_reserve_reached!
      const unarchivedRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_resume',
        { platform: 'zhilian', candidateRef: 'RN_NEW_999', input: { uid: '889999', jobNumber: 'J1' } },
        { sessionId: 'sess-p02' }
      )) as {
        ok: boolean
        errorCode?: string
        signal?: { retryable?: boolean; isRiskBlocked?: boolean }
        data?: { isReadOnlyResumeReserveBlock?: boolean; doNotEndRound?: boolean }
      }
      expect(unarchivedRes.ok).toBe(false)
      expect(unarchivedRes.errorCode).toBe('OUTBOUND_RESERVE_BUDGET_REACHED')
      expect(unarchivedRes.signal?.isRiskBlocked).toBe(false)
      expect(unarchivedRes.signal?.retryable).toBe(true)
      expect(unarchivedRes.data?.isReadOnlyResumeReserveBlock).toBe(true)
      expect(unarchivedRes.data?.doNotEndRound).toBe(true)

      const snap = host.roundProgressTracker.getSnapshot('zhilian', 'default', 'sess-p02')
      expect(snap?.outboundReserveReached).toBe(false)
      expect(snap?.targetMet).toBe(false)
    } finally {
      host.dispose()
    }
  })

  it('P0-3: enforces code-level hard redlines (empty shell, age, resigned-only, social-only student exclusion), preserves campus/unknown, blocks contradictory reject saves, and emits JOB_PROMPT_MISSING_HIGH_RISK', async () => {
    const nowMs = Date.parse('2026-12-27T04:00:00Z')

    // 1. Empty shell (<200 effective chars, no work/project experience) -> blocked
    const emptyShell = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: 112,
        fullText: '姓名：空壳候选人\n年龄：26岁\n学历：本科 · 电子信息\n期望职位：传感芯片工程师\n期望薪资：12-15K\n工作经历：无\n项目经历：无',
        structured: {
          baseInfo: { name: '空壳候选人', age: 26 },
          jobWants: [],
          eduExperiences: [],
          workExperiences: [],
          projectExperiences: []
        }
      },
      jobPromptText: '传感芯片研发工程师',
      nowMs
    })
    expect(emptyShell.allowed).toBe(false)
    expect(emptyShell.code).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
    expect(emptyShell.violations.some((v) => v.type === 'empty_shell_resume')).toBe(true)

    const substantiveResumeText =
      '姓名：候选人甲\n年龄：39岁\n求职状态：在职-考虑机会\n学历：硕士 · 电子科技大学\n工作经历：2015.07-至今 某科技公司 资深研发工程师，主导高精度传感器与模拟前端芯片设计、流片验证与量产测试，负责全流程电路设计与团队管理，具备超过 10 年芯片研发与工程落地经验。'

    // 2. Age cap ("满 39 岁一律不打" / "≤35岁" / "38岁以下"), unknown age NOT blocked
    const over39 = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: substantiveResumeText.length,
        fullText: substantiveResumeText,
        structured: { baseInfo: { age: 39 }, jobWants: [], eduExperiences: [], workExperiences: [], projectExperiences: [] }
      },
      jobPromptText: '硬红线：满 39 岁一律不打。',
      nowMs
    })
    expect(over39.allowed).toBe(false)
    expect(over39.violations.some((v) => v.type === 'age_limit_exceeded')).toBe(true)

    const unknownAgePasses = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: 240,
        fullText: substantiveResumeText.replace('年龄：39岁\n', ''),
        structured: { baseInfo: {}, jobWants: [], eduExperiences: [], workExperiences: [], projectExperiences: [] }
      },
      jobPromptText: '硬红线：≤35岁，仅招已离职，排除在职。',
      nowMs
    })
    // Age is unknown (not blocked for age), employed IS blocked for resigned-only!
    expect(unknownAgePasses.allowed).toBe(false)
    expect(unknownAgePasses.violations.map((v) => v.type)).toEqual(['employed_excluded'])

    // 3. Social-only excludes 27届在校生, while campus role and unregistered job allow students!
    const student27Resume =
      '姓名：在校同学\n年龄：23岁\n求职状态：在校-考虑机会\n27届硕士在校生，清华大学物理系在读硕士，项目经历：2025.03-至今 参与低温量子测量实验与 FPGA 信号采集系统开发，发表 SCI 论文两篇，熟悉 Python 与 Verilog。'
    const socialRejectStudent = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: student27Resume.length,
        fullText: student27Resume,
        structured: { baseInfo: { age: 23, workStatus: '在校-考虑机会' }, jobWants: [], eduExperiences: [], workExperiences: [], projectExperiences: [] }
      },
      jobPromptText: '社招高级岗，排除应届与在校生，需 3 年以上全职经验。',
      jobTitle: '高级量子测控工程师',
      nowMs
    })
    expect(socialRejectStudent.allowed).toBe(false)
    expect(socialRejectStudent.violations.some((v) => v.type === 'student_or_fresh_grad_excluded')).toBe(true)

    const campusAllowsStudent = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: student27Resume.length,
        fullText: student27Resume,
        structured: { baseInfo: { age: 23, workStatus: '在校-考虑机会' }, jobWants: [], eduExperiences: [], workExperiences: [], projectExperiences: [] }
      },
      jobPromptText: '欢迎 27 届物理/电子方向优秀硕博应届生。',
      jobTitle: '27届校招算法工程师',
      nowMs
    })
    expect(campusAllowsStudent.allowed).toBe(true)

    const unregisteredAllowsStudent = evaluateCandidateGreetHardRedlines({
      resume: {
        charCount: student27Resume.length,
        fullText: student27Resume,
        structured: { baseInfo: { age: 23, workStatus: '在校-考虑机会' }, jobWants: [], eduExperiences: [], workExperiences: [], projectExperiences: [] }
      },
      jobPromptText: null,
      jobTitle: '未登记动态岗',
      nowMs
    })
    expect(unregisteredAllowsStudent.allowed).toBe(true)

    // 4. End-to-end tool tests: recruit_channel_greet hard-redline block + recruit_round_save_review contradiction block + empty calibration alert
    const dir = await makeTempDir('item764-p03-tools-')
    let cliGreetCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'B1', accountName: 'HR' } }), stderr: '' }
        }
        if (args.includes('greet')) {
          cliGreetCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        if (args.includes('search')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [], hasMore: false } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      await syncPlatformCookies(host, 'boss')

      // Empty calibration studio alert in pre-search prompt & tool returns
      const preAlert = buildCalibrationTruthSection({
        entries: [],
        targetPlatform: 'boss',
        emitEmptyCalibrationAlert: true
      })
      expect(preAlert).toContain(JOB_PROMPT_MISSING_HIGH_RISK_CODE)

      const missingPromptRes = (await host.toolRegistry.invokeTool('recruit_job_prompt_get', {
        platform: 'boss',
        jobId: 'J_UNCONFIGURED',
        jobTitle: '未配置校准岗'
      })) as { warningCode?: string; jobPromptMissingAlert?: { code: string } }
      expect(missingPromptRes.warningCode).toBe(JOB_PROMPT_MISSING_HIGH_RISK_CODE)
      expect(missingPromptRes.jobPromptMissingAlert?.code).toBe(JOB_PROMPT_MISSING_HIGH_RISK_CODE)

      // Seed prompt with age <= 35 hard redline, archive 39yo candidate -> 0-CLI greet block
      await host.jobPromptStore.upsert({
        jobKey: 'boss:J_AGE',
        platform: 'boss',
        jobId: 'J_AGE',
        jobTitle: '传感芯片工程师',
        prompt: '硬红线：≤35岁，仅招已离职，排除在职。',
        calibrationStatus: 'calibrated'
      })
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: 'u_overage', candidateRef: 'sec_overage_token', name: '超龄候选人', resumeText: substantiveResumeText },
        { platform: 'boss', accountId: 'default', uid: 'u_overage', candidateRef: 'sec_overage_token', jobId: 'J_AGE' }
      )
      const greetBlocked = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        execute: true,
        input: {
          jobId: 'J_AGE',
          candidate: { uid: 'u_overage', securityId: 'sec_overage_token', encryptJobId: 'J_AGE' },
          greetingText: '您好，看到您在传感器与模拟前端芯片设计有深厚经验，方便聊聊吗？'
        }
      })) as { ok: boolean; errorCode?: string; data?: { violations?: Array<{ type: string }> } }
      expect(greetBlocked.ok).toBe(false)
      expect(greetBlocked.errorCode).toBe(CANDIDATE_HARD_REDLINE_VIOLATION_CODE)
      expect(greetBlocked.data?.violations?.map((v) => v.type)).toEqual(
        expect.arrayContaining(['age_limit_exceeded', 'employed_excluded'])
      )
      expect(cliGreetCalls).toBe(0)

      // Contradictory review save: score=88 with decision="reject" -> blocked with REVIEW_DECISION_CONTRADICTION
      await expect(
        host.toolRegistry.invokeTool('recruit_round_save_review', {
          platform: 'boss',
          roundId: 'round-contradiction-1',
          jobContext: { key: 'boss:J_AGE', title: '传感芯片工程师' },
          candidates: [
            {
              uid: 'u_neo2',
              name: '韦笑兰Neo2',
              decision: 'reject',
              score: 88,
              summary: '北大/斯图加特博士',
              evidence: [],
              gaps: [],
              draftReason: '高分却误标reject'
            }
          ]
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PreExecuteGuardBlockedError &&
          err.code === REVIEW_DECISION_CONTRADICTION_CODE
      )

      // Contradictory review save: greeted=true in TalentPoolStore with decision="reject" -> blocked!
      await host.talentPoolStore.recordCandidateGreeted({
        platform: 'boss',
        uidHints: ['u_greeted_low'],
        accountId: 'default',
        accountLabel: '主账号',
        jobId: 'J_AGE',
        jobTitle: '传感芯片工程师'
      })
      await expect(
        host.toolRegistry.invokeTool('recruit_round_save_review', {
          platform: 'boss',
          roundId: 'round-contradiction-2',
          jobContext: { key: 'boss:J_AGE', title: '传感芯片工程师' },
          candidates: [
            {
              uid: 'u_greeted_low',
              name: '已打招呼人选',
              decision: 'reject',
              score: 68,
              summary: '已打招呼却标reject',
              evidence: [],
              gaps: [],
              draftReason: '矛盾落盘'
            }
          ]
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PreExecuteGuardBlockedError &&
          err.code === REVIEW_DECISION_CONTRADICTION_CODE
      )
    } finally {
      host.dispose()
    }
  })

  it('P1-1 #1 & #2: BOSS 10,389-char resume containing risk keywords NEVER triggers LIEPIN_RISK_BLOCKED; real BOSS risk never emits LIEPIN_RISK_BLOCKED; BOSS securityId overrides 1-byte drift', async () => {
    // 1. 10,389-char BOSS resume body containing "验证码", "安全验证", "滑块验证", "HTTP 403", "风控拦截"
    const bodyText =
      `项目经历：负责金融级身份认证网关，实现短信验证码、滑块验证、安全验证与风控拦截策略，处理 HTTP 403 与 429 限流告警。` +
      '参与高精度传感芯片与低噪声放大器系统设计。'.repeat(500)
    expect(bodyText.length).toBeGreaterThan(10_000)
    const payload = {
      ok: true,
      data: {
        resume: {
          geekBaseInfo: { userId: '99887766', name: '陈工' },
          selfDesc: bodyText
        }
      }
    }
    const sigOk = classifyPlatformSignal(
      'boss',
      JSON.stringify(payload),
      0,
      payload as unknown as Record<string, unknown>,
      'resume'
    )
    expect(sigOk.category).toBe('success')
    expect(sigOk.isRiskBlocked).toBe(false)
    expect(sigOk.code).toBe('OK')

    // 2. Real BOSS risk failure MUST emit BOSS_* code and BOSS label, NEVER LIEPIN_RISK_BLOCKED!
    const sigRealRisk = classifyPlatformSignal(
      'boss',
      '请完成安全验证 滑块验证',
      3,
      { ok: false, error: { message: '请完成安全验证' } },
      'resume'
    )
    expect(sigRealRisk.isRiskBlocked).toBe(true)
    expect(sigRealRisk.code).toBe('BOSS_RISK_CONFIRMATION_REQUIRED')
    expect(sigRealRisk.code).not.toContain('LIEPIN')
    expect(sigRealRisk.chineseReason).toContain('BOSS直聘')
    expect(sigRealRisk.chineseReason).not.toContain('猎聘')

    // 3. BOSS securityId authoritative override for 1-byte model drift (and security_id cleanup)
    const dir = await makeTempDir('item764-boss-sec-')
    const authSec756 = `${'X'.repeat(300)}~${'Y'.repeat(455)}`
    const drifted1Byte = `${'X'.repeat(299)}Z~${'Y'.repeat(455)}`
    let sentSecId = ''
    let sentHasLegacySecId = false
    const runner = new NodeCliRunner({
      hrWorkspace: dir,
      recruitingSkillsPath: path.join(dir, 'skills'),
      executor: async ({ args }) => {
        if (args.includes('recommend')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [{ uid: '66001122', securityId: authSec756, jobId: 'J_BOSS', name: '林*' }]
              }
            }),
            stderr: ''
          }
        }
        if (args.includes('greet')) {
          const inpIdx = args.indexOf('--input')
          const body = JSON.parse(await fs.readFile(args[inpIdx + 1]!, 'utf8')) as {
            candidate?: { securityId?: string; security_id?: string }
          }
          sentSecId = String(body.candidate?.securityId ?? '')
          sentHasLegacySecId = Boolean(body.candidate && 'security_id' in body.candidate)
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    await runner.channelRecommend('boss', { jobId: 'J_BOSS' })
    const res = await runner.channelGreet('boss', {
      execute: true,
      input: {
        candidate: { uid: '66001122', securityId: drifted1Byte, security_id: drifted1Byte },
        greetingText: '您好，看到您的芯片背景非常契合，方便聊聊吗？'
      }
    })
    expect(res.ok).toBe(true)
    expect(sentSecId).toBe(authSec756)
    expect(sentHasLegacySecId).toBe(false)
  })

  it('P1-1 #3, #4, #5: Zhilian 400 company-access skip, batch cache resilience, Zhilian meta-word block/city-lock warning, and recruiting shell sleep/spill hard blocks', async () => {
    // 1. Zhilian businessCode=400 ("当前公司无法查看该简历") -> single-candidate skip, NOT risk/circuit
    const zl400 = classifyPlatformSignal(
      'zhilian',
      JSON.stringify({
        ok: false,
        error: {
          code: 'ZHILIAN_BUSINESS_FAILURE',
          message: '当前公司无法查看该简历',
          details: { endpoint: 'resume/detail', businessCode: 400 }
        }
      }),
      1,
      {
        ok: false,
        error: {
          code: 'ZHILIAN_BUSINESS_FAILURE',
          message: '当前公司无法查看该简历',
          details: { endpoint: 'resume/detail', businessCode: 400 }
        }
      },
      'resume'
    )
    expect(zl400.code).toBe('ZHILIAN_RESUME_COMPANY_ACCESS_DENIED')
    expect(zl400.isRiskBlocked).toBe(false)
    expect(zl400.isAuthLost).toBe(false)
    expect(isBenignNonFaultError('ZHILIAN_RESUME_COMPANY_ACCESS_DENIED')).toBe(true)

    // 2. Zhilian search keyword hard guard (meta-words + overly long multi-word)
    for (const badKw of ['系统工程师', '工程师', '经理', '研发工程师', '低温 超导 核磁 真空 硕士']) {
      const check = validateZhilianSearchKeywordGuard(badKw)
      expect(check.ok).toBe(false)
      if (!check.ok) expect(check.code).toBe(ZHILIAN_SEARCH_KEYWORD_INVALID_CODE)
    }
    expect(validateZhilianSearchKeywordGuard('低温').ok).toBe(true)
    expect(validateZhilianSearchKeywordGuard('STM32').ok).toBe(true)

    // 3. End-to-end Zhilian search: blocks meta-word at 0-CLI, warns on expectedCityIds lock + dual-sort reminder,
    //    and preserves valid batchToken continuation even when pagination fields are omitted!
    const dir = await makeTempDir('item764-zl-search-')
    let searchCliCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami')) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'ZL1', accountName: 'HR' } }), stderr: '' }
        }
        if (args.includes('search')) {
          searchCliCalls += 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: Array.from({ length: 45 }, (_, idx) => ({
                  uid: String(900001 + idx),
                  resumeNumber: `RN764_${idx}`,
                  name: `候选人${idx}`,
                  summary: '低温超导测控研发经验，主导稀释制冷机与测控平台开发。'.repeat(20),
                  jobNumber: 'J_ZL'
                }))
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      await syncPlatformCookies(host, 'zhilian')
      const metaBlocked = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_ZL',
        keyword: '系统工程师'
      })) as { ok: boolean; errorCode?: string }
      expect(metaBlocked.ok).toBe(false)
      expect(metaBlocked.errorCode).toBe(ZHILIAN_SEARCH_KEYWORD_INVALID_CODE)
      expect(searchCliCalls).toBe(0)

      const lockedCityRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          jobId: 'J_ZL',
          keyword: '低温',
          input: { expectedCityIds: [664], sort: 'RELEVANCE' }
        },
        { sessionId: 'sess-zl-batch' }
      )) as {
        ok: boolean
        data: {
          batchToken?: string
          nextLocalOffset?: number
          zhilianSearchAuditWarnings?: Array<{ code: string }>
          jobPromptMissingAlert?: { code: string }
        }
      }
      expect(lockedCityRes.ok).toBe(true)
      expect(searchCliCalls).toBe(1)
      expect(lockedCityRes.data.zhilianSearchAuditWarnings?.map((w) => w.code)).toEqual(
        expect.arrayContaining(['ZHILIAN_CITY_LOCK_WARNING', 'ZHILIAN_DUAL_SORT_REMINDER'])
      )
      expect(lockedCityRes.data.jobPromptMissingAlert?.code).toBe(JOB_PROMPT_MISSING_HIGH_RISK_CODE)

      // Minimal continuation with valid batchToken + localOffset (omitting input.expectedCityIds) MUST NOT falsely expire!
      expect(typeof lockedCityRes.data.nextLocalOffset).toBe('number')
      expect(lockedCityRes.data.nextLocalOffset).toBeGreaterThan(0)
      const contRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          jobId: 'J_ZL',
          keyword: '低温',
          batchToken: lockedCityRes.data.batchToken,
          localOffset: lockedCityRes.data.nextLocalOffset
        },
        { sessionId: 'sess-zl-batch' }
      )) as { ok: boolean; data?: { localBatchContinuation?: boolean } }
      expect(contRes.ok).toBe(true)
      expect(contRes.data?.localBatchContinuation).toBe(true)
      expect(searchCliCalls).toBe(1)

      // Conflicting filter on same batchToken STILL fails closed!
      const badFilterCont = (await host.toolRegistry.invokeTool(
        'recruit_channel_search',
        {
          platform: 'zhilian',
          jobId: 'J_ZL',
          keyword: '低温',
          batchToken: lockedCityRes.data.batchToken,
          localOffset: lockedCityRes.data.nextLocalOffset,
          input: { education: '博士' }
        },
        { sessionId: 'sess-zl-batch' }
      )) as { ok: boolean; errorCode?: string }
      expect(badFilterCont.ok).toBe(false)
      expect(badFilterCont.errorCode).toBe('LOCAL_BATCH_CACHE_EXPIRED')
    } finally {
      host.dispose()
    }

    // 4. P1-1 #5: Hard block recruiting specialist `bash sleep` & reading `dsh-spill` / `.workbench/rounds/`,
    //    strictly EXEMPTING non-recruiting / @xs sessions!
    const sleepBlocked = evaluateRecruitingSpecialistShellHygieneGuard(
      'bash',
      { command: 'sleep 45 && echo done' },
      { isRecruitingAgentSession: true }
    )
    expect(sleepBlocked?.allowed).toBe(false)
    expect(sleepBlocked?.code).toBe(RECRUITING_SHELL_SLEEP_FORBIDDEN_CODE)

    const pySleepBlocked = evaluateRecruitingSpecialistShellHygieneGuard(
      'bash',
      { command: 'python3 -c "import time; time.sleep(60)"' },
      { isRecruitingAgentSession: true }
    )
    expect(pySleepBlocked?.allowed).toBe(false)
    expect(pySleepBlocked?.code).toBe(RECRUITING_SHELL_SLEEP_FORBIDDEN_CODE)

    const spillBlocked = evaluateRecruitingSpecialistShellHygieneGuard(
      'bash',
      { command: 'cat /tmp/dsh-spill-abc123.txt | head -n 50' },
      { isRecruitingAgentSession: true }
    )
    expect(spillBlocked?.allowed).toBe(false)
    expect(spillBlocked?.code).toBe(RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE)

    const roundReadBlocked = evaluateRecruitingSpecialistShellHygieneGuard(
      'bash_persistent',
      { command: 'python3 -c "print(open(\'.workbench/rounds/r1/review-candidates.json\').read())"' },
      { isRecruitingAgentSession: true }
    )
    expect(roundReadBlocked?.allowed).toBe(false)
    expect(roundReadBlocked?.code).toBe(RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE)

    // Non-recruiting / @xs sessions are NEVER blocked!
    expect(
      evaluateRecruitingSpecialistShellHygieneGuard(
        'bash',
        { command: 'sleep 5 && cat /tmp/dsh-spill-abc.txt' },
        { isRecruitingAgentSession: false }
      )
    ).toBeNull()
  })

  it('P1-1 #3b: Zhilian cross-round greet backfills _archivedGreetRecovery from TalentPoolStore when sourceFile/sourceIndex omitted and recovers nested runs/<round>/recommend.json', async () => {
    const dir = await makeTempDir('item764-zl-crossround-')
    let capturedGreetPayload: Record<string, unknown> | null = null
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountId: 'ZL_ACC_764', accountName: '智联HR' } }),
            stderr: ''
          }
        }
        if (args.includes('greet')) {
          const inpIdx = args.indexOf('--input')
          if (inpIdx >= 0 && args[inpIdx + 1]) {
            capturedGreetPayload = JSON.parse(
              await fs.readFile(args[inpIdx + 1]!, 'utf8')
            ) as Record<string, unknown>
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { greeted: true } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      await syncPlatformCookies(host, 'zhilian')
      // Archive substantive online resume with Zhilian contactMeta (simulating prior round where recommend JSON was rotated)
      const fullResume =
        '姓名：李工\n年龄：29岁\n学历：硕士 · 哈尔滨工业大学 · 控制科学与工程\n工作经历：2021.07-至今 某量子仪器公司 嵌入式系统工程师，主导 STM32/FPGA 高精度温控与低噪声信号采集系统研发与量产落地，具备丰富精密仪器工程经验。'
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        { uid: '76455123', candidateRef: 'RN_CROSS_ROUND_764', name: '李工', resumeText: fullResume },
        {
          platform: 'zhilian',
          accountId: 'default',
          uid: '76455123',
          candidateRef: 'RN_CROSS_ROUND_764',
          jobId: 'CC764JOB',
          contactMeta: {
            candidateRef: 'RN_CROSS_ROUND_764',
            jobId: 'CC764JOB',
            zhilian: {
              userId: '76455123',
              resumeNumber: 'RN_CROSS_ROUND_764',
              jobNumber: 'CC764JOB'
            }
          }
        }
      )

      const res = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'zhilian',
        execute: true,
        input: {
          uid: '76455123',
          jobNumber: 'CC764JOB',
          greetingText: '您好，看到您在STM32与高精度温控系统方面经验非常契合，方便聊聊吗？'
        }
      })) as { ok: boolean }
      expect(res.ok).toBe(true)
      expect(capturedGreetPayload).not.toBeNull()
      expect(capturedGreetPayload?._archivedGreetRecovery).toMatchObject({
        uid: '76455123',
        resumeNumber: 'RN_CROSS_ROUND_764',
        jobNumber: 'CC764JOB'
      })
    } finally {
      host.dispose()
    }
  })

  const BUNDLED_SKILLS_ROOT = path.resolve(import.meta.dirname, '..', 'vendor', 'recruiting-skills')
  const HAS_BUNDLED_6FBD23E = fsSync.existsSync(
    path.join(BUNDLED_SKILLS_ROOT, 'cli-bundle-manifest.json')
  )

  it.skipIf(!HAS_BUNDLED_6FBD23E)(
    'Bundled vendor/recruiting-skills@6fbd23e9460e parity: exempts non-Liepin read-only resume from outbound reserve and Zhilian entity-400 from circuit breaker with verified SHA-256 digests',
    async () => {
      const manifest = JSON.parse(
        await fs.readFile(path.join(BUNDLED_SKILLS_ROOT, 'cli-bundle-manifest.json'), 'utf8')
      ) as { commitSha?: string; lockHash?: string }
      expect(manifest.commitSha).toBe('6fbd23e9460e')

      const safetyBudgetPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'packages',
        'recruiting-core',
        'safety-budget.mjs'
      )
      const zhilianScriptPath = path.join(
        BUNDLED_SKILLS_ROOT,
        'packages',
        'zhilian',
        'scripts',
        'zhilian.mjs'
      )
      const shaOf = async (p: string) =>
        createHash('sha256')
          .update(await fs.readFile(p))
          .digest('hex')
      expect(await shaOf(safetyBudgetPath)).toBe(
        '586252d1f078ff789f5d82880d25627c1861e5c0705bca263dd464c151cc0b7a'
      )
      expect(await shaOf(zhilianScriptPath)).toBe(
        'f8d4f8076892d160bbf6c328e96bc89e004d55850ea5e1fec7ffc05388efc880'
      )

      // Live import bundled safety-budget.mjs: Zhilian read-only resume is exempt from 10m outbound reserve (32/40),
      // while search/greet remain gated and Liepin resume stays untouched!
      const safetyMod = (await import(pathToFileURL(safetyBudgetPath).href)) as {
        DEFAULT_ZHILIAN_SAFETY_LIMITS: Record<string, unknown>
        DEFAULT_LIEPIN_SAFETY_LIMITS: Record<string, unknown>
        checkOutboundReserveBudget: (
          state: Record<string, unknown>,
          opts: Record<string, unknown>
        ) => { ok: boolean; reserved: boolean }
      }
      const nowMs = Date.parse('2026-12-27T03:00:00Z')
      const stateAtReserve = {
        safetyBudget: {
          httpTimestamps: Array.from({ length: 32 }, (_, i) => nowMs - (i + 1) * 1000)
        }
      }
      expect(
        safetyMod.checkOutboundReserveBudget(stateAtReserve, {
          action: 'resume',
          request: 'resume',
          pathname: 'resume/detail',
          nowMs,
          limits: safetyMod.DEFAULT_ZHILIAN_SAFETY_LIMITS,
          codePrefix: 'ZHILIAN'
        })
      ).toEqual({ ok: true, reserved: false })

      expect(() =>
        safetyMod.checkOutboundReserveBudget(stateAtReserve, {
          action: 'search',
          pathname: 'talent/search/list',
          nowMs,
          limits: safetyMod.DEFAULT_ZHILIAN_SAFETY_LIMITS,
          codePrefix: 'ZHILIAN'
        })
      ).toThrow(/OUTBOUND_RESERVE_BUDGET_REACHED|外发预留水位线/)

      expect(() =>
        safetyMod.checkOutboundReserveBudget(stateAtReserve, {
          action: 'resume',
          request: 'resume',
          pathname: 'resume/detail',
          nowMs,
          limits: safetyMod.DEFAULT_LIEPIN_SAFETY_LIMITS,
          codePrefix: 'LIEPIN'
        })
      ).toThrow(/OUTBOUND_RESERVE_BUDGET_REACHED|外发预留水位线/)

      // Live import bundled zhilian.mjs: enterprise-entity 400 on resume/detail does NOT trip resumeDetail400 circuit!
      const zhilianMod = (await import(pathToFileURL(zhilianScriptPath).href)) as {
        classifyZhilianEndpointError: (
          pathname: string,
          httpStatus: number | null,
          businessCode: number | null,
          businessMessage?: string
        ) => string | null
        isZhilianResumeEntityPermissionError: (msg: string) => boolean
      }
      expect(zhilianMod.isZhilianResumeEntityPermissionError('当前公司无法查看该简历')).toBe(true)
      expect(
        zhilianMod.classifyZhilianEndpointError('resume/detail', 200, 400, '当前公司无法查看该简历')
      ).toBeNull()
      expect(
        zhilianMod.classifyZhilianEndpointError('resume/detail', 200, 400, '非法参数异常')
      ).toBe('resumeDetail400')
    }
  )
})

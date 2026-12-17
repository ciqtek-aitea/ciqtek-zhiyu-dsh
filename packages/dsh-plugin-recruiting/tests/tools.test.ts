import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PreExecuteGuardBlockedError } from '../src/host/guard-policy.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { createRecruitingToolRegistry, type SaveReviewToolResult } from '../src/host/tools.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-tools-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-t1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-t1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

describe('DSH Recruiting Tools (10 standard read-only/save tools)', () => {
  it('registers all 10 required tools and runs Liepin read tools under mutex guard while recruit_liepin_cursors bypasses mutex', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const commandsRan: string[] = []
    const rawArgsRan: string[][] = []

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        commandsRan.push(sub)
        rawArgsRan.push(args.slice(1))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data:
              sub === 'whoami'
                ? { accountName: 'HR-工具', accountId: 'acc-t1' }
                : sub === 'jobs'
                  ? { items: [{ id: 'j-1', title: '高级工业软件工程师' }] }
                  : sub === 'quota'
                    ? { chatCredits: 15, resumeViewCredits: 60 }
                    : sub === 'ledger'
                      ? { network: false, count: 1, cursors: [{ jobId: 'j-1', command: 'recommend', pagesScannedTotal: 2, totalItemsSeen: 20, exhausted: false }] }
                      : { sub, items: [] }
          }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner }
    })

    const registry = createRecruitingToolRegistry({ cliRunner, coordinator, configStore })
    expect(registry.listTools().map((t) => t.name)).toEqual([
      'recruit_liepin_whoami',
      'recruit_liepin_jobs',
      'recruit_liepin_quota',
      'recruit_liepin_recommend',
      'recruit_liepin_search',
      'recruit_liepin_resume',
      'recruit_liepin_attachments',
      'recruit_round_save_review',
      'recruit_job_prompt_get',
      'recruit_liepin_cursors',
      'recruit_channel_accounts',
      'recruit_account_bot_provision',
      'recruit_channel_whoami',
      'recruit_channel_jobs',
      'recruit_channel_quota',
      'recruit_channel_recommend',
      'recruit_channel_search',
      'recruit_channel_resume',
      'recruit_channel_attachments',
      'recruit_channel_cursors',
      'recruit_channel_inbox',
      'recruit_workbench_import_resumes',
      'recruit_channel_conversations',
      'recruit_channel_history',
      'recruit_channel_download',
      'recruit_channel_request_attachment',
      'recruit_channel_accept_attachment',
      'recruit_channel_send',
      'recruit_channel_greet',
      'recruit_channel_mark_read',
      'recruit_channel_clear_dead_lock',
      'recruit_channel_handover_control',
      'recruit_ops_control',
      'recruit_local_ledger_summary',
      'recruit_local_candidate_lookup',
      'recruit_calibration_manage',
      'recruit_zhiyu_query',
      'recruit_beisen_phone_status',
      'recruit_beisen_phone_readback',
      'recruit_beisen_phone_call',
      'recruit_zhiyu_reviewers',
      'recruit_zhiyu_push',
      'recruit_calibration_list',
      'recruit_calibration_get'
    ])

    // recruit_liepin_cursors succeeds even while logged_out without acquiring channel mutex
    expect(coordinator.getStatus('liepin').state).toBe('logged_out')
    const offlineCursors = (await registry.invokeTool('recruit_liepin_cursors', {
      jobId: 'j-1',
      channel: 'recommend'
    })) as { ok: boolean }
    expect(offlineCursors.ok).toBe(true)
    expect(coordinator.getStatus('liepin').state).toBe('logged_out')
    expect(rawArgsRan[0].slice(0, 6)).toEqual([
      'ledger',
      'cursors',
      '--job-id',
      'j-1',
      '--channel',
      'recommend'
    ])

    // Sync browser snapshot into human_gui
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(coordinator.getStatus('liepin').state).toBe('human_gui')

    // Invoke all 7 Liepin read tools (including resume: true) -> each acquires mutex lock and returns cleanly to human_gui
    await registry.invokeTool('recruit_liepin_whoami', {})
    await registry.invokeTool('recruit_liepin_jobs', {})
    await registry.invokeTool('recruit_liepin_quota', {})
    await registry.invokeTool('recruit_liepin_recommend', { jobId: 'j-1', limit: 10, resume: true })
    await registry.invokeTool('recruit_liepin_search', {
      jobId: 'j-1',
      input: { keywords: 'Qt' },
      resume: true
    })
    await registry.invokeTool('recruit_liepin_resume', { input: { candidateRef: 'ref-1' } })
    await registry.invokeTool('recruit_liepin_attachments', { candidateRef: 'ref-1' })
    await registry.invokeTool('recruit_liepin_attachments', {})

    expect(coordinator.getStatus('liepin').state).toBe('human_gui')
    expect(commandsRan).toContain('recommend')
    expect(commandsRan).toContain('search')
    expect(commandsRan).toContain('resume')
    expect(commandsRan).toContain('attachments')
    expect(commandsRan).not.toContain('attachment-info')
    expect(rawArgsRan.some((a) => a[0] === 'recommend' && a.includes('--resume'))).toBe(true)
    expect(rawArgsRan.some((a) => a[0] === 'search' && a.includes('--resume'))).toBe(true)

    // recruit_liepin_cursors also works under manual_human_takeover without touching lock
    await coordinator.takeOverToHuman('liepin', { manualTakeover: true })
    expect(coordinator.getStatus('liepin').lockMode).toBe('manual_human_takeover')
    const resetRes = (await registry.invokeTool('recruit_liepin_cursors', {
      jobId: 'j-1',
      reset: true
    })) as { ok: boolean }
    expect(resetRes.ok).toBe(true)
    expect(coordinator.getStatus('liepin').lockMode).toBe('manual_human_takeover')
    expect(rawArgsRan.at(-1)?.includes('--reset')).toBe(true)

    // Forbidden Zhiyu silent write tool via invokeTool is blocked by PreExecuteGuardBlockedError
    await expect(registry.invokeTool('screening_upload_batch', {})).rejects.toBeInstanceOf(
      PreExecuteGuardBlockedError
    )
  })

  it('enforces verbatim sourceQuote grounding, gap placement, and verified attachment preservation in recruit_round_save_review', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' })
    })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json')
    })
    const registry = createRecruitingToolRegistry({ cliRunner, coordinator, configStore })

    const sha = createHash('sha256').update('real-pdf').digest('hex')

    // First save: 1 valid quote + 1 hallucinated quote + missing school & years against strict JD
    const saveRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-t1',
      platform: 'liepin',
      jobContext: {
        key: 'job-1',
        title: '高级工业软件工程师',
        requirements: '硬性要求：本科 211/985 且 5 年以上工作经验'
      },
      candidates: [
        {
          uid: 'cand-1',
          name: '信息不全人选',
          decision: 'recommend',
          score: 88,
          summary: '熟悉 C++/Qt 开发',
          evidence: [
            { claim: 'C++/Qt 技能', sourceQuote: '熟悉 C++ 与 Qt 界面开发' },
            { claim: '编造院校', sourceQuote: '毕业于清华大学计算机系（编造）' }
          ],
          gaps: [],
          draftReason: '具备相关基础',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: path.join(dir, 'cand-1.pdf'),
            sha256: sha,
            filename: '猎聘-信息不全人选.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          rawResumeText: '熟悉 C++ 与 Qt 界面开发，负责桌面模块维护。'
        }
      ]
    })) as SaveReviewToolResult

    expect(saveRes.ok).toBe(true)
    expect(saveRes.grounding.totalStrippedQuotes).toBe(1)
    expect(saveRes.grounding.totalQuotesMatched).toBe(1)
    expect(saveRes.grounding.downgradedUids).toEqual(['cand-1'])
    const c1 = saveRes.round.candidates[0]
    expect(c1.evidence).toHaveLength(1)
    expect(c1.decision).toBe('review')
    expect(c1.gaps.some((g) => /本科|院校/.test(g))).toBe(true)
    expect(c1.gaps.some((g) => /年限|经验/.test(g))).toBe(true)

    // Second save (rescreening without re-supplying attachment) -> MUST preserve verified attachment SHA-256!
    const rescreenRes = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-t1',
      platform: 'liepin',
      jobContext: {
        key: 'job-1',
        title: '高级工业软件工程师',
        requirements: '硬性要求：本科 211/985 且 5 年以上工作经验'
      },
      candidates: [
        {
          uid: 'cand-1',
          name: '信息不全人选',
          decision: 'reject',
          score: 55,
          summary: '复筛降级',
          evidence: [{ claim: 'C++/Qt 技能', sourceQuote: '熟悉 C++ 与 Qt 界面开发' }],
          gaps: ['缺少院校与年限'],
          draftReason: '复筛暂不推荐',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })) as SaveReviewToolResult

    expect(rescreenRes.round.candidates[0].attachment.verified).toBe(true)
    expect(rescreenRes.round.candidates[0].attachment.sha256).toBe(sha)
  })

  it('merges candidates incrementally by uid by default (preserving existing pushState) and supports mergeMode=replace', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' })
    })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json')
    })
    const registry = createRecruitingToolRegistry({ cliRunner, coordinator, configStore })

    const baseJobContext = {
      key: 'job-merge-1',
      title: '高级硬件工程师',
      requirements: '模拟电路与精密仪器研发经验'
    }
    const noneAttachment = {
      kind: 'none' as const,
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    }

    // Batch 1: save 2 candidates (`cand-a`, `cand-b` where `cand-b` already has succeeded pushState)
    const batch1 = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-merge-test',
      platform: 'liepin',
      jobContext: baseJobContext,
      candidates: [
        {
          uid: 'cand-a',
          name: '候选人甲',
          decision: 'recommend',
          score: 88,
          summary: '甲简历扎实',
          evidence: [{ claim: '精密电路', sourceQuote: '主导精密恒流源电路设计' }],
          gaps: [],
          draftReason: '推荐一面',
          attachment: noneAttachment,
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          rawResumeText: '本科中科大，8年经验，主导精密恒流源电路设计。'
        },
        {
          uid: 'cand-b',
          name: '候选人乙',
          decision: 'recommend',
          score: 85,
          summary: '乙初版评估',
          evidence: [{ claim: 'ADC采集', sourceQuote: '负责高速ADC采集板卡设计' }],
          gaps: [],
          draftReason: '初版推荐',
          attachment: noneAttachment,
          pushState: { status: 'succeeded', requestId: 'req-push-b', batchId: 'ZY-99' },
          rawResumeText: '本科西电，6年经验，负责高速ADC采集板卡设计。'
        }
      ]
    })) as SaveReviewToolResult

    expect(batch1.mergeMode).toBe('merge')
    expect(batch1.batchSavedCount).toBe(2)
    expect(batch1.totalRoundCandidateCount).toBe(2)

    // Batch 2 (default merge): update `cand-b` (with not_pushed in incoming!) + add new `cand-c`
    const batch2 = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-merge-test',
      platform: 'liepin',
      jobContext: baseJobContext,
      candidates: [
        {
          uid: 'cand-b',
          name: '候选人乙',
          decision: 'recommend',
          score: 92,
          summary: '乙复核升分',
          evidence: [{ claim: 'ADC采集', sourceQuote: '负责高速ADC采集板卡设计' }],
          gaps: [],
          draftReason: '复核更强推荐',
          attachment: noneAttachment,
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'cand-c',
          name: '候选人丙',
          decision: 'review',
          score: 76,
          summary: '丙待核实',
          evidence: [{ claim: 'FPGA联调', sourceQuote: '参与FPGA高速数据接口联调' }],
          gaps: ['待核实独立架构深度'],
          draftReason: '建议补充沟通',
          attachment: noneAttachment,
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          rawResumeText: '参与FPGA高速数据接口联调。'
        }
      ]
    })) as SaveReviewToolResult

    expect(batch2.mergeMode).toBe('merge')
    expect(batch2.batchSavedCount).toBe(2)
    expect(batch2.totalRoundCandidateCount).toBe(3)
    expect(batch2.round.candidates.map((c) => c.uid)).toEqual(['cand-a', 'cand-b', 'cand-c'])
    const mergedB = batch2.round.candidates.find((c) => c.uid === 'cand-b')!
    expect(mergedB.score).toBe(92)
    expect(mergedB.summary).toBe('乙复核升分')
    // Irreversible pushState MUST be preserved!
    expect(mergedB.pushState).toEqual({
      status: 'succeeded',
      requestId: 'req-push-b',
      batchId: 'ZY-99'
    })

    // Batch 3 with explicit mergeMode='replace' overwrites entire round
    const replaced = (await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-merge-test',
      platform: 'liepin',
      mergeMode: 'replace',
      jobContext: baseJobContext,
      candidates: [
        {
          uid: 'cand-d',
          name: '候选人丁',
          decision: 'recommend',
          score: 90,
          summary: '整轮覆盖后的唯一人选',
          evidence: [],
          gaps: [],
          draftReason: '替换保存',
          attachment: noneAttachment,
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          rawResumeText: '整轮覆盖测试简历。'
        }
      ]
    })) as SaveReviewToolResult

    expect(replaced.mergeMode).toBe('replace')
    expect(replaced.batchSavedCount).toBe(1)
    expect(replaced.totalRoundCandidateCount).toBe(1)
    expect(replaced.round.candidates.map((c) => c.uid)).toEqual(['cand-d'])
  })
})

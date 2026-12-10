import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BeisenInterviewReadbackService,
  sanitizeEvaluationText
} from '../src/host/services/beisen-interview-readback.js'
import type { BeisenCallOptions, BeisenCallResult } from '../src/host/services/beisen-service.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-beisen-eval-readback-'))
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

const APPLY_ID = '11111111-2222-3333-4444-555555555588'

describe('BeisenInterviewReadbackService: Evaluation Aggregation, Sanitization & Lightweight Watch', () => {
  it('aggregates interviews, evaluations, and evaluation files while stripping presigned URLs & PII and prompting next step on pass', async () => {
    const dir = await makeTempDir()
    const calledActions: string[] = []

    const caller = {
      callAction: vi.fn(async (opts: BeisenCallOptions): Promise<BeisenCallResult> => {
        calledActions.push(opts.action)
        if (opts.action === 'GetInterviewsByApplyId') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查面试',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: [
              {
                interviewId: 5001,
                interviewArrangementId: 6001,
                interviewScheduleId: 7001,
                round: 1,
                interviewStartTime: '2026-12-10T10:00:00',
                interviewEndTime: '2026-12-10T11:00:00',
                interviewWayName: '视频面试',
                statusName: '已完成',
                applicantReplyStatusName: '已接受',
                signStatusName: '已签到',
                interviewers: [{ name: '赵工' }]
              }
            ],
            checkedAt: new Date().toISOString()
          }
        }
        if (opts.action === 'GetEvaluationsByInterviewId') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查评价',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: [
              {
                interviewEvaluationId: 9001,
                interviewerId: 3001,
                interviewerName: '赵工',
                result: '通过',
                score: 92,
                comment:
                  '技术基础扎实，联系 13800138000，身份证 340101199001011234，详见 https://oss.italent.cn/file.pdf?Signature=secret_sig_123&Expires=9999',
                submittedAt: '2026-12-10T11:25:00',
                hasAttachmentFile: true
              }
            ],
            checkedAt: new Date().toISOString()
          }
        }
        if (opts.action === 'GetInterviewEvaluationFile') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查评价附件',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: [
              {
                fileName: '一面综合评语.pdf',
                downloadUrl: 'https://cos.italent.cn/eval.pdf?X-Amz-Signature=super_secret_url',
                summary: '系统设计能力突出，建议推进下一轮或谈薪'
              }
            ],
            checkedAt: new Date().toISOString()
          }
        }
        throw new Error(`Unexpected action: ${opts.action}`)
      })
    }

    const svc = new BeisenInterviewReadbackService({
      caller,
      watchesFilePath: path.join(dir, 'watches.json')
    })

    const summary = await svc.readSummary({
      applyId: APPLY_ID,
      candidateName: '候选人王某',
      jobTitle: '高级嵌入式工程师'
    })

    expect(calledActions).toEqual([
      'GetInterviewsByApplyId',
      'GetEvaluationsByInterviewId',
      'GetInterviewEvaluationFile'
    ])
    expect(summary.overallConclusion).toBe('pass')
    expect(summary.allEvaluationsSubmitted).toBe(true)
    expect(summary.nextStepPrompt).toContain('已通过')
    expect(summary.nextStepPrompt).toContain('线下谈薪')

    const serialized = JSON.stringify(summary)
    expect(serialized).not.toContain('secret_sig_123')
    expect(serialized).not.toContain('super_secret_url')
    expect(serialized).not.toContain('13800138000')
    expect(serialized).not.toContain('340101199001011234')
    expect(summary.rounds[0]?.evaluations[0]?.attachmentSummaries[0]).toContain('一面综合评语.pdf')

    expect(
      sanitizeEvaluationText('下载 https://a.example.com/x?token=abc 卡号 6222021234567890123')
    ).toBe('下载 [REDACTED_URL] 卡号 [REDACTED_CARD]')
  })

  it('schedules 0600 lightweight +2h watches, deduplicates, caps at 2 checks, and completes when evaluations arrive', async () => {
    const dir = await makeTempDir()
    const watchesFile = path.join(dir, 'beisen-interview-watches.json')
    let evalSubmitted = false
    let fakeNowMs = Date.parse('2026-12-10T11:30:00+08:00')

    const caller = {
      callAction: vi.fn(async (opts: BeisenCallOptions): Promise<BeisenCallResult> => {
        if (opts.action === 'GetInterviewsByApplyId') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查面试',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: [
              {
                interviewId: 5002,
                interviewStartTime: '2026-12-10T10:00:00',
                interviewEndTime: '2026-12-10T11:00:00',
                interviewers: [{ name: '钱工' }]
              }
            ],
            checkedAt: new Date(fakeNowMs).toISOString()
          }
        }
        return {
          ok: true,
          mode: 'read',
          action: opts.action,
          name: '查评价',
          workflow: 'interview',
          write: false,
          hitlTier: 'read_only',
          requiresUserConfirmation: false,
          rows: evalSubmitted
            ? [{ interviewerName: '钱工', result: '通过', comment: '建议录用' }]
            : [],
          checkedAt: new Date(fakeNowMs).toISOString()
        }
      })
    }

    const svc = new BeisenInterviewReadbackService({
      caller,
      watchesFilePath: watchesFile,
      nowFn: () => fakeNowMs
    })

    const w1 = await svc.scheduleWatch({
      applyId: APPLY_ID,
      interviewEndTime: '2026-12-10T11:00:00',
      candidateName: '候选人王某'
    })
    const wDup = await svc.scheduleWatch({
      applyId: APPLY_ID,
      interviewEndTime: '2026-12-10T11:00:00'
    })
    expect(wDup.watchId).toBe(w1.watchId)
    expect(w1.firstCheckAt).toBe(new Date('2026-12-10T13:00:00+08:00').toISOString())
    expect(w1.secondCheckAt).toBe(new Date('2026-12-10T17:30:00+08:00').toISOString())

    const stat = await fs.stat(watchesFile)
    expect(stat.mode & 0o777).toBe(0o600)

    // Before +2h -> 0 checks
    expect(await svc.runDueWatches(Date.parse('2026-12-10T12:59:00+08:00'))).toHaveLength(0)

    // At +2h (13:05) -> 1st check, eval not ready -> remains pending with checkCount=1
    fakeNowMs = Date.parse('2026-12-10T13:05:00+08:00')
    const ev1 = await svc.runDueWatches(fakeNowMs)
    expect(ev1).toHaveLength(1)
    expect(ev1[0]?.watch.checkCount).toBe(1)
    expect(ev1[0]?.watch.state).toBe('pending')

    // At 17:35 -> 2nd check, eval submitted -> completes!
    evalSubmitted = true
    fakeNowMs = Date.parse('2026-12-10T17:35:00+08:00')
    const ev2 = await svc.runDueWatches(fakeNowMs)
    expect(ev2).toHaveLength(1)
    expect(ev2[0]?.watch.checkCount).toBe(2)
    expect(ev2[0]?.watch.state).toBe('completed')
    expect(ev2[0]?.summary.overallConclusion).toBe('pass')

    // Subsequent runs do nothing (no repeated polling)
    expect(await svc.runDueWatches(Date.parse('2026-12-10T19:00:00+08:00'))).toHaveLength(0)
  })
})

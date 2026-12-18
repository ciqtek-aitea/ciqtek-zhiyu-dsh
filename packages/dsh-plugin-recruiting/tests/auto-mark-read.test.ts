import fs from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { projectRecruitingHistoryOutput } from '../src/host/dsh-plugin.js'
import {
  NodeCliRunner,
  type AutoMarkReadOutcome,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'

interface RecordedCliCall {
  platform: string
  subcommand: string
  args: string[]
  payload: Record<string, unknown> | null
}

function createRecordingExecutor(
  handler?: (call: RecordedCliCall) => { exitCode: number; stdout: string; stderr: string } | void
): { calls: RecordedCliCall[]; executor: CommandExecutor } {
  const calls: RecordedCliCall[] = []
  const executor: CommandExecutor = async ({ args }) => {
    const cliEntry = args[0] ?? ''
    const platMatch = /recruit-(liepin|boss|zhilian|51job)\.mjs/.exec(cliEntry)
    const platform = platMatch?.[1] ?? 'unknown'
    const subcommand =
      args[1] === 'communication' && args[2] ? `${args[1]} ${args[2]}` : (args[1] ?? '')
    const inputIdx = args.indexOf('--input')
    let payload: Record<string, unknown> | null = null
    if (inputIdx >= 0 && args[inputIdx + 1]) {
      try {
        payload = JSON.parse(await fs.readFile(args[inputIdx + 1], 'utf8')) as Record<
          string,
          unknown
        >
      } catch {
        payload = null
      }
    }
    const call: RecordedCliCall = { platform, subcommand, args, payload }
    calls.push(call)
    const custom = handler?.(call)
    if (custom) return custom
    return {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        data: { messages: [{ id: 'm-in-1', direction: 'inbound', unread: true }] }
      }),
      stderr: ''
    }
  }
  return { calls, executor }
}

describe('Default Auto-Mark-Read Across 4 Platforms', () => {
  it('enables autoMarkRead by default in production mode (no custom mock executor)', () => {
    const prodRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws'
    })
    expect(prodRunner.isAutoMarkReadEnabled()).toBe(true)

    const disabledRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: false
    })
    expect(disabledRunner.isAutoMarkReadEnabled()).toBe(false)
  })

  it('liepin: NEVER auto-marks read on read-only history/attachments or outbound request-attachment/send; ONLY marks after download', async () => {
    const { calls, executor } = createRecordingExecutor()
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      autoMarkReadDedupMs: 0,
      executor
    })

    const hist = await runner.channelHistory('liepin', { candidateRef: 'lp_hist_1' })
    expect(hist.ok).toBe(true)
    expect(hist.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'liepin',
      targetId: 'lp_hist_1',
      skippedReason: 'history_read_does_not_mark_read'
    })

    const att = await runner.channelAttachments('liepin', { candidateRef: 'lp_att_2' })
    expect(att.ok).toBe(true)
    expect((att.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)
    expect((att.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'non_inbound_read_skipped'
    )

    const dl = await runner.channelDownload('liepin', {
      candidateRef: 'lp_dl_3',
      execute: true
    })
    expect(dl.ok).toBe(true)
    expect((dl.data?.autoMarkRead as AutoMarkReadOutcome)?.ok).toBe(true)
    expect((dl.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(true)

    const reqAtt = await runner.channelRequestAttachment('liepin', {
      execute: true,
      input: { candidateRef: 'lp_req_4' }
    })
    expect(reqAtt.ok).toBe(true)
    expect((reqAtt.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)
    expect((reqAtt.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'outbound_write_skipped'
    )

    const sendRes = await runner.channelSend('liepin', {
      execute: true,
      input: { candidateRef: 'lp_send_5', message: '您好，欢迎沟通' }
    })
    expect(sendRes.ok).toBe(true)
    expect((sendRes.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)
    expect((sendRes.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'outbound_write_skipped'
    )

    const markCalls = calls.filter((c) => c.platform === 'liepin' && c.subcommand === 'mark-read')
    expect(markCalls).toHaveLength(1)
    expect(markCalls.map((c) => c.payload?.candidateRef)).toEqual(['lp_dl_3'])
    for (const mc of markCalls) {
      expect(mc.args).toContain('--execute')
      expect(mc.args).toContain('--request-id')
      expect(String(mc.payload?.requestId || '')).toMatch(/^req_/)
    }
  })

  it('never triggers auto-mark-read on inbox/conversations listing, greet, preview (execute:false), empty attachments(), or failed primary calls', async () => {
    const { calls, executor } = createRecordingExecutor((call) => {
      if (call.subcommand === 'history' && call.args.includes('lp_fail')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'HISTORY_FAILED', message: '拉取失败' }
          }),
          stderr: ''
        }
      }
      return undefined
    })
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      executor
    })

    await runner.channelConversations('liepin', { jobId: 'j1' })
    await runner.channelInbox('boss', { jobId: 'j2' })
    await runner.channelAttachments('liepin', { mode: 'conversations', jobId: 'j1' })
    await runner.attachments()
    await runner.channelDownload('liepin', { candidateRef: 'lp_prev', execute: false })
    await runner.channelSend('liepin', {
      execute: false,
      input: { candidateRef: 'lp_prev', message: '预览消息' }
    })
    await runner.channelRequestAttachment('liepin', {
      execute: false,
      input: { candidateRef: 'lp_prev' }
    })
    await runner.channelGreet('liepin', {
      execute: true,
      input: { candidateRef: 'lp_new', jobId: 'j1', greetingText: '您好，方便沟通吗？' }
    })
    const failedHist = await runner.channelHistory('liepin', { candidateRef: 'lp_fail' })
    expect(failedHist.ok).toBe(false)

    const markCalls = calls.filter(
      (c) => c.subcommand === 'mark-read' || c.subcommand === 'communication mark-read'
    )
    expect(markCalls).toHaveLength(0)
  })

  it('boss: NEVER auto-marks read on history or accept-attachment; auto-marks on download, skips outbound request-attachment/attachments, and reuses readOk:true on send', async () => {
    const { calls, executor } = createRecordingExecutor((call) => {
      if (call.platform === 'boss' && call.subcommand === 'send') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { sent: true, readOk: true } }),
          stderr: ''
        }
      }
      return undefined
    })
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      autoMarkReadDedupMs: 0,
      executor
    })

    const hist = await runner.channelHistory('boss', { uid: '528055611' })
    expect(hist.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'boss',
      targetId: '528055611',
      skippedReason: 'history_read_does_not_mark_read'
    })

    const acc = await runner.channelAcceptAttachment('boss', {
      execute: true,
      input: { uid: '528055616', friendSource: 0 }
    })
    expect(acc.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'boss',
      targetId: '528055616',
      skippedReason: 'accept_attachment_pending_download'
    })

    const att = await runner.channelAttachments('boss', { uid: '528055612' })
    expect((att.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)
    expect((att.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'non_inbound_read_skipped'
    )

    const dl = await runner.channelDownload('boss', { uid: '528055613', execute: true })
    expect((dl.data?.autoMarkRead as AutoMarkReadOutcome)?.ok).toBe(true)
    expect((dl.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(true)

    const reqAtt = await runner.channelRequestAttachment('boss', {
      execute: true,
      input: { uid: '528055614' }
    })
    expect((reqAtt.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)
    expect((reqAtt.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'outbound_write_skipped'
    )

    const sendRes = await runner.channelSend('boss', {
      execute: true,
      input: { uid: '528055615', message: '您好，欢迎了解岗位' }
    })
    expect(sendRes.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'boss',
      targetId: '528055615',
      alreadyConfirmedByCommand: true
    })

    const markCalls = calls.filter((c) => c.platform === 'boss' && c.subcommand === 'mark-read')
    expect(markCalls).toHaveLength(1)
    expect(
      markCalls.map((c) => (c.payload?.conversation as Record<string, unknown> | undefined)?.uid)
    ).toEqual(['528055613'])
  })

  it('zhilian: NEVER auto-marks read on history; auto-marks on download (via attachmentId->uid cache), skips outbound request-attachment, and reuses in-band markReadConfirmed on send', async () => {
    const { calls, executor } = createRecordingExecutor((call) => {
      if (
        call.platform === 'zhilian' &&
        call.subcommand === 'send' &&
        call.args.includes('--execute')
      ) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { uid: '9003', outcome: 'confirmed', markReadConfirmed: true }
          }),
          stderr: ''
        }
      }
      if (
        call.platform === 'zhilian' &&
        call.subcommand === 'request-attachment' &&
        call.args.includes('--execute')
      ) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { uid: '9004', skipped: true, reason: 'attachment-present-or-requested-skip' }
          }),
          stderr: ''
        }
      }
      return undefined
    })
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      autoMarkReadDedupMs: 0,
      executor
    })

    const hist = await runner.channelHistory('zhilian', { uid: '9001' })
    expect(hist.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'zhilian',
      targetId: '9001',
      skippedReason: 'history_read_does_not_mark_read'
    })

    // attachments caches attachmentId -> uid (without spawning mark-read), so subsequent download without explicit uid auto-marks read!
    const att = await runner.channelAttachments('zhilian', {
      uid: '9002',
      jobId: 'CC100',
      candidateRef: 'RN200',
      input: { language: 1, attachmentIdText: '1796636627555210608' }
    })
    expect((att.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(false)

    const dl = await runner.channelDownload('zhilian', {
      input: { attachmentIdText: '1796636627555210608' }
    })
    expect(dl.data?.autoMarkRead).toEqual({
      attempted: true,
      ok: true,
      platform: 'zhilian',
      targetId: '9002'
    })

    // send returned markReadConfirmed: true -> no duplicate communication mark-read call
    const sendRes = await runner.channelSend('zhilian', {
      execute: true,
      input: { uid: '9003', message: '您好，请问方便发一下附件简历吗？' }
    })
    expect(sendRes.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'zhilian',
      targetId: '9003',
      alreadyConfirmedByCommand: true
    })

    // Outbound request-attachment NEVER spawns autoMarkRead
    const reqAtt = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      input: { uid: '9004' }
    })
    expect(reqAtt.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: true,
      platform: 'zhilian',
      targetId: '9004',
      skippedReason: 'outbound_write_skipped'
    })

    const zlMarkExecCalls = calls.filter(
      (c) =>
        c.platform === 'zhilian' &&
        c.subcommand === 'communication mark-read' &&
        c.args.includes('--execute')
    )
    expect(zlMarkExecCalls).toHaveLength(1)
  })

  it('51job: gracefully skips auto-mark-read without failing primary chat tool calls', async () => {
    const { calls, executor } = createRecordingExecutor()
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      executor
    })

    const hist = await runner.channelHistory('51job', { candidateRef: 'c51_1' })
    expect(hist.ok).toBe(true)
    expect(hist.data?.autoMarkRead).toEqual({
      attempted: false,
      ok: false,
      platform: '51job',
      targetId: 'c51_1',
      skippedReason: '51job_cli_unsupported'
    })

    const sendRes = await runner.channelSend('51job', {
      execute: true,
      input: { candidateRef: 'c51_1', message: '您好，感谢投递' }
    })
    expect(sendRes.ok).toBe(true)
    expect((sendRes.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      '51job_cli_unsupported'
    )
    expect(calls.filter((c) => c.subcommand === 'mark-read')).toHaveLength(0)
  })

  it('deduplicates rapid consecutive chat actions for the same conversation while marking distinct candidates and staying non-fatal on mark-read error', async () => {
    const { calls, executor } = createRecordingExecutor((call) => {
      if (call.subcommand === 'mark-read' && call.payload?.candidateRef === 'lp_err') {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'CONVERSATION_EVIDENCE_REQUIRED', message: '尚无已核会话' }
          }),
          stderr: ''
        }
      }
      return undefined
    })
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      autoMarkReadDedupMs: 15_000,
      executor
    })

    // Same candidate lp_same across consecutive downloads -> request-attachment -> only 1 mark-read call!
    const r1 = await runner.channelDownload('liepin', { candidateRef: 'lp_same', execute: true })
    const r2 = await runner.channelDownload('liepin', { candidateRef: 'lp_same', execute: true })
    const r3 = await runner.channelRequestAttachment('liepin', {
      execute: true,
      input: { candidateRef: 'lp_same' }
    })
    expect((r1.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(true)
    expect((r2.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'recently_marked_read'
    )
    expect((r3.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason).toBe(
      'outbound_write_skipped'
    )

    // Different candidate lp_other marks immediately on download
    const rOther = await runner.channelDownload('liepin', { candidateRef: 'lp_other', execute: true })
    expect((rOther.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted).toBe(true)

    // Non-fatal mark-read failure keeps primary download result ok: true
    const rErr = await runner.channelDownload('liepin', { candidateRef: 'lp_err', execute: true })
    expect(rErr.ok).toBe(true)
    expect(rErr.data?.autoMarkRead).toEqual({
      attempted: true,
      ok: false,
      platform: 'liepin',
      targetId: 'lp_err',
      errorCode: 'CONVERSATION_EVIDENCE_REQUIRED',
      errorMessage: '尚无已核会话'
    })

    const markCalls = calls.filter((c) => c.subcommand === 'mark-read')
    expect(markCalls).toHaveLength(3)
    expect(markCalls.map((c) => c.payload?.candidateRef)).toEqual([
      'lp_same',
      'lp_other',
      'lp_err'
    ])
  })

  it('projectRecruitingHistoryOutput preserves autoMarkRead summary for Bots', () => {
    const projected = projectRecruitingHistoryOutput(
      {
        ok: true,
        exitCode: 0,
        category: 'success',
        data: {
          platform: 'liepin',
          candidateRef: 'lp_1',
          messages: [{ time: '2026-12-09', from: 'candidate', text: '您好，已发附件' }],
          autoMarkRead: { attempted: true, ok: true, platform: 'liepin', targetId: 'lp_1' }
        },
        errorCode: null,
        errorMessage: null
      },
      { platform: 'liepin' }
    ) as Record<string, unknown>
    const data = projected.data as Record<string, unknown>
    expect(data.autoMarkRead).toEqual({
      attempted: true,
      ok: true,
      platform: 'liepin',
      targetId: 'lp_1'
    })
  })
})

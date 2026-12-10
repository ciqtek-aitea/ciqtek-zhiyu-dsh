import { describe, expect, it } from 'vitest'
import {
  classifyLiepinSignal,
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'

describe('NodeCliRunner (error separation + doctor + read commands + serial queue)', () => {
  it('strictly separates workspace_or_config (WORKSPACE_NOT_INITIALIZED / ACCOUNT_BINDING_REQUIRED / ACCOUNT_ON_HOLD / ACCOUNT_ACTION_UNRESOLVED) from risk_or_auth', () => {
    const workspaceCases = [
      { code: 'WORKSPACE_NOT_INITIALIZED', msg: '工作区尚未初始化猎聘配置。' },
      { code: 'ACCOUNT_BINDING_REQUIRED', msg: '工作区尚未绑定已核猎聘账号与企业。' },
      { code: 'ACCOUNT_ON_HOLD', msg: '账号处于暂停状态，需人工核对暂停原因。' },
      { code: 'ACCOUNT_ACTION_UNRESOLVED', msg: '存在未决或结果未知的外部动作。' }
    ]

    for (const item of workspaceCases) {
      const payload = { ok: false, status: 'blocked', error: { code: item.code, message: item.msg } }
      const sig = classifyLiepinSignal(JSON.stringify(payload), 3, payload)
      expect(sig.category).toBe('workspace_or_config')
      expect(sig.kind).toBe('workspace_or_config')
      expect(sig.isRiskBlocked).toBe(false)
      expect(sig.isAuthLost).toBe(false)
      expect(sig.code).toBe(item.code)
      expect(sig.chineseReason).not.toContain('403')
      expect(sig.chineseReason).not.toContain('风控')
    }

    // Real risk/auth signals
    const kick1701 = classifyLiepinSignal('upstream error -1701', 1, null)
    expect(kick1701.kind).toBe('risk_or_auth')
    expect(kick1701.isAuthLost).toBe(true)
    expect(kick1701.code).toBe('LIEPIN_SESSION_KICKED_1701')

    const risk403 = classifyLiepinSignal('HTTP 403 Forbidden', 1, null)
    expect(risk403.kind).toBe('risk_or_auth')
    expect(risk403.isRiskBlocked).toBe(true)

    const risk429 = classifyLiepinSignal('HTTP 429 Too Many Requests', 1, null)
    expect(risk429.kind).toBe('risk_or_auth')
    expect(risk429.isRiskBlocked).toBe(true)

    const riskBlocked = classifyLiepinSignal('LIEPIN_RISK_BLOCKED td-secintercept-redirect', 3, null)
    expect(riskBlocked.kind).toBe('risk_or_auth')
    expect(riskBlocked.isRiskBlocked).toBe(true)
    expect(riskBlocked.code).toBe('LIEPIN_RISK_BLOCKED')

    const unknownCode4 = classifyLiepinSignal('{"error":{"code":"WRITE_UNKNOWN"}}', 4, null)
    expect(unknownCode4.category).toBe('unknown_write_state')
    expect(unknownCode4.exitCode).toBe(4)
  })

  it('parses structured doctor output and supports recommend / search / resume / attachments / download', async () => {
    const calls: string[][] = []
    const fakeExecutor: CommandExecutor = async ({ args }) => {
      calls.push(args.slice(1))
      const cmd = args[1]
      if (cmd === 'doctor') {
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            data: {
              workspace: { configured: true, workspaceId: 'ws-uuid-1' },
              account: {
                bound: false,
                expectedUserId: null,
                companyId: null,
                hold: { code: 'LIEPIN_LOGIN_REQUIRED', message: '登录失效本地暂停' }
              },
              session: { file: '/tmp/sessions/ws-uuid-1/liepin.json', present: false },
              platformStop: { present: false, code: null, file: '/tmp/platform-stop.json' },
              ready: false,
              issues: [{ code: 'SESSION_NOT_FOUND', message: '会话文件不存在' }]
            }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { command: cmd } }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/ws',
      executor: fakeExecutor
    })

    const docRes = await runner.doctor('/tmp/ws')
    expect(docRes.data?.workspaceId).toBe('ws-uuid-1')
    expect(docRes.data?.sessionFile).toBe('/tmp/sessions/ws-uuid-1/liepin.json')
    expect(docRes.data?.accountHold?.code).toBe('LIEPIN_LOGIN_REQUIRED')
    expect(docRes.data?.platformStop?.present).toBe(false)
    expect(docRes.signal.category).toBe('workspace_or_config')

    const clearRes = await runner.workspaceClearHold('auto-clear-note', '/tmp/ws')
    expect(clearRes.ok).toBe(true)
    expect(calls[1]).toEqual([
      'workspace',
      'clear-hold',
      '--note',
      'auto-clear-note',
      '--execute',
      '--workspace',
      '/tmp/ws'
    ])

    const recRes = await runner.recommend({ jobId: 'j-101', input: { limit: 10 } })
    expect(recRes.ok).toBe(true)
    expect(calls[2].slice(0, 4)).toEqual(['recommend', '--job-id', 'j-101', '--input'])

    const searchRes = await runner.search({ jobId: 'j-101', input: { keyword: 'C++' } })
    expect(searchRes.ok).toBe(true)
    expect(calls[3].slice(0, 4)).toEqual(['search', '--job-id', 'j-101', '--input'])

    const resumeRes = await runner.resume({ input: { candidateRef: 'ref-1' }, execute: true })
    expect(resumeRes.ok).toBe(true)
    expect(calls[4]).toContain('--execute')

    const attRes = await runner.attachments({ candidateRef: 'ref-1', attachmentMessageId: 'msg-9' })
    expect(attRes.ok).toBe(true)
    expect(calls[5].slice(0, 5)).toEqual([
      'attachments',
      '--candidate-ref',
      'ref-1',
      '--attachment-message-id',
      'msg-9'
    ])

    const attListRes = await runner.attachments()
    expect(attListRes.ok).toBe(true)
    expect(calls[6]).toEqual(['attachments', '--workspace', '/tmp/ws'])

    const dlRes = await runner.download({ input: { candidateRef: 'ref-1' }, execute: true })
    expect(dlRes.ok).toBe(true)
    expect(calls[7][0]).toBe('download')

    // Resume flag on recommend (without input and with input) and search
    const recResumeNoInput = await runner.recommend({ jobId: 'j-101', resume: true })
    expect(recResumeNoInput.ok).toBe(true)
    expect(calls[8]).toEqual(['recommend', '--job-id', 'j-101', '--resume', '--workspace', '/tmp/ws'])

    const recResumeWithInput = await runner.recommend({
      jobId: 'j-101',
      input: { limit: 15 },
      resume: true
    })
    expect(recResumeWithInput.ok).toBe(true)
    expect(calls[9].slice(0, 4)).toEqual(['recommend', '--job-id', 'j-101', '--input'])
    expect(calls[9][5]).toBe('--resume')

    const searchResume = await runner.search({
      jobId: 'j-101',
      input: { keywords: 'Qt' },
      resume: true
    })
    expect(searchResume.ok).toBe(true)
    expect(calls[10].slice(0, 4)).toEqual(['search', '--job-id', 'j-101', '--input'])
    expect(calls[10][5]).toBe('--resume')

    // Offline ledger cursors query & reset
    const cursorsAll = await runner.ledgerCursors()
    expect(cursorsAll.ok).toBe(true)
    expect(calls[11]).toEqual(['ledger', 'cursors', '--workspace', '/tmp/ws'])

    const cursorsReset = await runner.ledgerCursors({
      jobId: 'j-101',
      channel: 'search',
      reset: true
    })
    expect(cursorsReset.ok).toBe(true)
    expect(calls[12]).toEqual([
      'ledger',
      'cursors',
      '--job-id',
      'j-101',
      '--channel',
      'search',
      '--reset',
      '--workspace',
      '/tmp/ws'
    ])
  })

  it('executes commands strictly serially in FIFO order and redacts sensitive stderr/stdout', async () => {
    let active = 0
    let maxConcurrent = 0
    const order: string[] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/ws',
      executor: async ({ args }) => {
        active += 1
        maxConcurrent = Math.max(maxConcurrent, active)
        const cmd = args[1]
        order.push(`start:${cmd}`)
        await new Promise((r) => setTimeout(r, 10))
        order.push(`end:${cmd}`)
        active -= 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { cmd } }),
          stderr: 'UniqueKey=secret_abc; XSRF-TOKEN=xsrf_xyz'
        }
      }
    })

    const [r1, r2, r3] = await Promise.all([runner.whoami(), runner.jobs(), runner.quota()])
    expect(maxConcurrent).toBe(1)
    expect(order).toEqual([
      'start:whoami',
      'end:whoami',
      'start:jobs',
      'end:jobs',
      'start:quota',
      'end:quota'
    ])
    expect(r1.rawStderr).not.toContain('secret_abc')
    expect(r1.rawStderr).not.toContain('xsrf_xyz')
    expect(r2.ok).toBe(true)
    expect(r3.ok).toBe(true)
  })

  it('hard blocks forbidden MVP write subcommands', async () => {
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/ws',
      executor: async () => ({ exitCode: 0, stdout: '{}', stderr: '' })
    })

    for (const badArgs of [
      ['greet'],
      ['send'],
      ['request-attachment'],
      ['handoff', 'upload']
    ]) {
      await expect(runner.runLiepinCommand(badArgs)).rejects.toThrow('MVP_FORBIDDEN_WRITE_COMMAND')
    }

    for (const jobWriteArgs of [
      ['job', 'create'],
      ['job', 'create-draft'],
      ['job', 'publish'],
      ['job', 'publish-draft'],
      ['job', 'edit'],
      ['job', 'online'],
      ['job', 'offline'],
      ['job', 'end'],
      ['job', 'delete'],
      ['job-publish'],
      ['jobs', 'online']
    ]) {
      await expect(runner.runLiepinCommand(jobWriteArgs)).rejects.toThrow('BOT_JOB_WRITE_DISABLED')
    }
  })
})

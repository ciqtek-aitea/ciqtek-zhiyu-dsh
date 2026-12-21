import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin
} from '../src/index.js'
import {
  classifyLiepinSignal,
  classifyPlatformSignal,
  DEFAULT_WHOAMI_TIMEOUT_MS,
  WHOAMI_MAX_TIMEOUT_MS,
  extractErrorFields,
  formatSanitizedTransportTag,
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
        stdout: JSON.stringify({
          ok: true,
          data: {
            command: cmd,
            ...(cmd === 'resume' ? { text: '测试候选人完整在线简历正文' } : {})
          }
        }),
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

  it('extractErrorFields extracts sanitized errorMeta and redacts PII/tokens/query params/long numeric IDs', () => {
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjoiaHIifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const payload = {
      ok: false,
      status: 'blocked',
      retryPolicy: 'never',
      error: {
        code: 'ZHILIAN_BUSINESS_FAILURE',
        message: '智联接口返回业务失败（未触发平台停止记录）',
        details: {
          scope: 'platform',
          endpoint:
            'https://ihr.zhaopin.com/api/im/1234567890/getSessionMsgs?userMasterId=9876543210&token=secret123#frag',
          httpStatus: 200,
          businessCode: 500,
          businessMessage: `上游异常\n请联系 13812345678 或 hr@ciqtek.com，Bearer topSecretVal987，wt2=secretwt2，JWT ${fakeJwt}`
        }
      }
    }

    const extracted = extractErrorFields(payload)
    expect(extracted.code).toBe('ZHILIAN_BUSINESS_FAILURE')
    expect(extracted.errorMeta).toEqual({
      endpoint: 'api/im/:id/getSessionMsgs',
      httpStatus: 200,
      businessCode: 500,
      businessMessage: expect.any(String),
      scope: 'platform',
      status: 'blocked',
      retryPolicy: 'never'
    })
    const bizMsg = extracted.errorMeta?.businessMessage ?? ''
    expect(bizMsg).not.toContain('\n')
    expect(bizMsg).not.toContain('13812345678')
    expect(bizMsg).not.toContain('hr@ciqtek.com')
    expect(bizMsg).not.toContain('topSecretVal987')
    expect(bizMsg).not.toContain('secretwt2')
    expect(bizMsg).not.toContain(fakeJwt)
    expect(bizMsg.length).toBeLessThanOrEqual(160)
  })

  it('classifies exit-3 candidate/session business limits as business_error (NOT workspace_or_config) while preserving workspace_or_config and risk signals', async () => {
    const sessionUnavailablePayload = {
      ok: false,
      status: 'blocked',
      retryPolicy: 'never',
      nextAction: 'recruit-zhilian conversations --workspace /tmp/ws',
      error: {
        code: 'SESSION_HISTORY_UNAVAILABLE',
        message: '该候选人暂无智联沟通会话，缺少历史会话记录',
        details: {
          scope: 'candidate_session',
          endpoint: 'im/getSessionMsgs',
          httpStatus: 200,
          businessCode: 562,
          businessMessage: '会话不存在'
        }
      }
    }
    const sig1 = classifyPlatformSignal(
      'zhilian',
      JSON.stringify(sessionUnavailablePayload),
      3,
      sessionUnavailablePayload
    )
    expect(sig1.category).toBe('business_error')
    expect(sig1.kind).toBe('business_error')
    expect(sig1.code).toBe('SESSION_HISTORY_UNAVAILABLE')
    expect(sig1.isRiskBlocked).toBe(false)
    expect(sig1.isAuthLost).toBe(false)

    for (const code of ['EXISTING_SESSION_REQUIRED', 'ATTACHMENT_UNAVAILABLE'] as const) {
      const p = {
        ok: false,
        status: 'blocked',
        error: { code, message: '单候选人业务限制' }
      }
      const sig = classifyPlatformSignal('zhilian', JSON.stringify(p), 3, p)
      expect(sig.category).toBe('business_error')
      expect(sig.code).toBe(code)
    }

    const scopedItemPayload = {
      ok: false,
      status: 'blocked',
      error: {
        code: 'CUSTOM_PER_ITEM_DENIED',
        message: '单条简历不可查看',
        details: { scope: 'candidate_item', endpoint: 'resume/detail', httpStatus: 200, businessCode: 410 }
      }
    }
    const sigScoped = classifyPlatformSignal('zhilian', JSON.stringify(scopedItemPayload), 3, scopedItemPayload)
    expect(sigScoped.category).toBe('business_error')

    // Genuine workspace/config exit-3 errors remain workspace_or_config
    const genuineWorkspace = classifyPlatformSignal(
      'zhilian',
      JSON.stringify({ ok: false, error: { code: 'UNKNOWN_INPUT_FIELD', message: '不支持的字段 uid' } }),
      3,
      { ok: false, error: { code: 'UNKNOWN_INPUT_FIELD', message: '不支持的字段 uid' } }
    )
    expect(genuineWorkspace.category).toBe('workspace_or_config')

    // Real risk/platform-stop signals remain risk_blocked
    const paused = classifyPlatformSignal(
      'zhilian',
      JSON.stringify({ ok: false, error: { code: 'ZHILIAN_PLATFORM_PAUSED', message: '平台急停' } }),
      3,
      { ok: false, error: { code: 'ZHILIAN_PLATFORM_PAUSED', message: '平台急停' } }
    )
    expect(paused.category).toBe('risk_blocked')
    expect(paused.isRiskBlocked).toBe(true)

    // Verify NodeCliRunner propagates subcommand + errorMeta to executionObserver and returns business_error
    const observed: Array<{ platform: string; subcommand?: string; errorMeta?: unknown }> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/ws',
      executor: async () => ({
        exitCode: 3,
        stdout: JSON.stringify(sessionUnavailablePayload),
        stderr: ''
      })
    })
    runner.setExecutionObserver(({ platform, subcommand, result }) => {
      observed.push({ platform, subcommand, errorMeta: result.errorMeta })
    })

    const histRes = await runner.channelHistory('zhilian', { uid: '1234567890' })
    expect(histRes.ok).toBe(false)
    expect(histRes.category).toBe('business_error')
    expect(histRes.errorCode).toBe('SESSION_HISTORY_UNAVAILABLE')
    expect(histRes.subcommand).toBe('history')
    expect(histRes.errorMeta).toMatchObject({
      scope: 'candidate_session',
      endpoint: 'im/getSessionMsgs',
      httpStatus: 200,
      businessCode: 562
    })
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({
      platform: 'zhilian',
      subcommand: 'history',
      errorMeta: {
        scope: 'candidate_session',
        endpoint: 'im/getSessionMsgs',
        httpStatus: 200,
        businessCode: 562
      }
    })
  })
})

describe('Item #215: NodeCliRunner transport errorMeta, exitCode-3 classification, and whoami timeout budget', () => {
  it('extractErrorFields extracts and strictly sanitizes transport metadata across all 4 platforms', () => {
    const payload = {
      ok: false,
      error: {
        code: 'LIEPIN_TRANSPORT_FAILED',
        message: '猎聘请求网络失败',
        details: {
          transportCategory: 'DNS',
          causeCode: 'ENOTFOUND',
          errorName: 'TypeError',
          endpoint:
            'https://user:pass@api-h.liepin.com/api/com.liepin.r.user/9876543210/whoami?token=secret_abc#frag',
          method: 'POST',
          stage: 'whoami',
          timeoutMs: 15000,
          elapsedMs: 1240.4,
          syscall: 'getaddrinfo',
          cookie: 'lt_auth=topsecret',
          rawHeaders: { Authorization: 'Bearer super-secret' }
        }
      }
    }

    const extracted = extractErrorFields(payload)
    expect(extracted.errorMeta).toEqual({
      endpoint: 'api/com.liepin.r.user/:id/whoami',
      transportCategory: 'dns',
      causeCode: 'ENOTFOUND',
      errorName: 'TypeError',
      elapsedMs: 1240,
      timeoutMs: 15000,
      stage: 'whoami',
      syscall: 'getaddrinfo'
    })
    const serialized = JSON.stringify(extracted.errorMeta)
    expect(serialized).not.toContain('secret_abc')
    expect(serialized).not.toContain('user:pass')
    expect(serialized).not.toContain('topsecret')
    expect(serialized).not.toContain('9876543210')

    expect(formatSanitizedTransportTag(extracted.errorMeta)).toBe(
      '[dns/ENOTFOUND · endpoint=api/com.liepin.r.user/:id/whoami · 1240ms/15000ms · stage=whoami]'
    )

    // Fallback to nested cause.code / cause.name / cause.syscall and reject non-allowlisted values
    const nestedPayload = {
      ok: false,
      error: {
        code: 'FIFTYONEJOB_NETWORK_FAILED',
        message: '网络异常',
        details: {
          transportCategory: 'not_allowed_cat',
          cause: {
            code: 'UND_ERR_CONNECT_TIMEOUT',
            name: 'TimeoutError',
            syscall: 'connect'
          },
          elapsedMs: -50,
          timeoutMs: '25000'
        }
      }
    }
    const nested = extractErrorFields(nestedPayload)
    expect(nested.errorMeta).toEqual({
      causeCode: 'UND_ERR_CONNECT_TIMEOUT',
      errorName: 'TimeoutError',
      timeoutMs: 25000,
      syscall: 'connect'
    })
    expect(formatSanitizedTransportTag(nested.errorMeta)).toBe(
      '[UND_ERR_CONNECT_TIMEOUT · timeout=25000ms]'
    )
  })

  it('classifies exitCode-3 transport failures as business_error (NOT workspace_or_config) while keeping exitCode-4 WRITE_UNKNOWN as unknown_write_state', () => {
    const transportCases: Array<{
      platform: 'liepin' | 'boss' | 'zhilian' | '51job'
      code: string
      transportCategory: string
      causeCode: string
    }> = [
      {
        platform: 'liepin',
        code: 'LIEPIN_TRANSPORT_FAILED',
        transportCategory: 'dns',
        causeCode: 'ENOTFOUND'
      },
      {
        platform: '51job',
        code: 'FIFTYONEJOB_NETWORK_FAILED',
        transportCategory: 'timeout',
        causeCode: 'ETIMEDOUT'
      },
      {
        platform: 'boss',
        code: 'BOSS_TRANSPORT_FAILED',
        transportCategory: 'proxy',
        causeCode: 'ECONNREFUSED'
      },
      {
        platform: 'zhilian',
        code: 'ZHILIAN_TRANSPORT_FAILED',
        transportCategory: 'tls',
        causeCode: 'ERR_TLS_CERT_ALTNAME_INVALID'
      },
      {
        platform: 'liepin',
        code: 'LIEPIN_SSO_BOOTSTRAP_FAILED',
        transportCategory: 'timeout',
        causeCode: 'UND_ERR_CONNECT_TIMEOUT'
      },
      {
        platform: 'boss',
        code: 'NETWORK_ERROR',
        transportCategory: 'network',
        causeCode: 'ECONNRESET'
      },
      {
        platform: 'zhilian',
        code: 'TIMEOUT_ERR',
        transportCategory: 'timeout',
        causeCode: 'ETIMEDOUT'
      }
    ]

    for (const tc of transportCases) {
      const payload = {
        ok: false,
        error: {
          code: tc.code,
          message: '网络请求失败',
          details: {
            transportCategory: tc.transportCategory,
            causeCode: tc.causeCode,
            endpoint: 'https://api.example.com/v1/whoami?cookie=abc',
            elapsedMs: 1200,
            timeoutMs: 15000,
            stage: 'whoami'
          }
        }
      }
      const sig = classifyPlatformSignal(tc.platform, JSON.stringify(payload), 3, payload)
      expect(sig.category).toBe('business_error')
      expect(sig.kind).toBe('business_error')
      expect(sig.isRiskBlocked).toBe(false)
      expect(sig.isAuthLost).toBe(false)
      expect(sig.code).toBe(tc.code)
      expect(sig.chineseReason).toContain(`[${tc.transportCategory}/${tc.causeCode}`)
      expect(sig.chineseReason).not.toContain('cookie=abc')
    }

    // exitCode=4 & *_WRITE_UNKNOWN / LIEPIN_SSO_UNKNOWN / LIEPIN_SSO_HANDOFF_UNKNOWN stay unknown_write_state
    for (const code of [
      'LIEPIN_WRITE_UNKNOWN',
      'BOSS_WRITE_UNKNOWN',
      'ZHILIAN_WRITE_UNKNOWN',
      'FIFTYONEJOB_WRITE_UNKNOWN',
      'LIEPIN_SSO_UNKNOWN',
      'LIEPIN_SSO_HANDOFF_UNKNOWN'
    ]) {
      const payload = {
        ok: false,
        error: {
          code,
          message: '写入结果未知',
          details: { transportCategory: 'timeout', causeCode: 'ETIMEDOUT' }
        }
      }
      const sig = classifyPlatformSignal('liepin', JSON.stringify(payload), 4, payload)
      expect(sig.category).toBe('unknown_write_state')
      expect(sig.exitCode).toBe(4)
    }
  })

  it('attaches structured errorMeta on subprocess CLI_TIMEOUT and CLI_ABORTED and enforces 45s whoami idle baseline with 240s pacing ceiling', async () => {
    const observedTimeouts: Array<{ sub: string; timeoutMs: number; maxTimeoutMs?: number }> = []
    const timeoutExec: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
      observedTimeouts.push({ sub: args[1] ?? '', timeoutMs, maxTimeoutMs })
      if (args[1] === 'whoami') {
        throw Object.assign(new Error('CLI_TIMEOUT'), { code: 'CLI_TIMEOUT' })
      }
      throw Object.assign(new Error('CLI_ABORTED'), { code: 'CLI_ABORTED' })
    }

    const runner = new NodeCliRunner({
      hrWorkspace: '/tmp/hr-ws-item215',
      recruitingSkillsPath: '/tmp/skills-item215',
      executor: timeoutExec
    })

    const whoRes = await runner.whoami()
    expect(whoRes.ok).toBe(false)
    expect(whoRes.errorCode).toBe('CLI_TIMEOUT')
    expect(whoRes.errorMeta).toMatchObject({
      transportCategory: 'timeout',
      causeCode: 'CLI_TIMEOUT',
      timeoutMs: DEFAULT_WHOAMI_TIMEOUT_MS,
      stage: 'subprocess'
    })
    expect(whoRes.errorMessage).toContain('[timeout/CLI_TIMEOUT')
    expect(observedTimeouts[0]).toEqual({
      sub: 'whoami',
      timeoutMs: 45_000,
      maxTimeoutMs: WHOAMI_MAX_TIMEOUT_MS
    })

    for (const plat of ['boss', 'zhilian', '51job'] as const) {
      const r = await runner.channelWhoami(plat)
      expect(r.errorMeta?.timeoutMs).toBe(45_000)
      expect(r.errorMeta?.stage).toBe('subprocess')
    }
    for (const obs of observedTimeouts.slice(1, 4)) {
      expect(obs).toEqual({
        sub: 'whoami',
        timeoutMs: 45_000,
        maxTimeoutMs: 240_000
      })
    }

    const abortRes = await runner.jobs()
    expect(abortRes.errorCode).toBe('CLI_ABORTED')
    expect(abortRes.errorMeta).toMatchObject({
      transportCategory: 'aborted',
      causeCode: 'CLI_ABORTED',
      timeoutMs: 300_000,
      stage: 'subprocess'
    })
    expect(abortRes.errorMessage).toContain('[aborted/CLI_ABORTED')
  })

  it('surfaces sanitized errorMeta on tool results and sets recruit_*_whoami defineTool timeoutMs to 90_000', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item215-tool-'))
    try {
      const mockExec: CommandExecutor = async () => ({
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'LIEPIN_TRANSPORT_FAILED',
            message: '猎聘请求失败',
            details: {
              transportCategory: 'dns',
              causeCode: 'ENOTFOUND',
              endpoint: 'https://api-h.liepin.com/api/com.liepin.r.user/whoami?wt2=secret',
              elapsedMs: 920,
              timeoutMs: 15000,
              stage: 'whoami'
            }
          }
        }),
        stderr: ''
      })
      const host = createRecruitingHostPlugin({
        hrWorkspace: tmpDir,
        liepinSessionPath: path.join(tmpDir, 'liepin.json'),
        cliExecutor: mockExec
      })
      try {
        const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
        const liepinWhoSpec = specs.find((s) => s.name === 'recruit_liepin_whoami')
        const channelWhoSpec = specs.find((s) => s.name === 'recruit_channel_whoami')
        expect(liepinWhoSpec?.timeoutMs).toBe(90_000)
        expect(channelWhoSpec?.timeoutMs).toBe(90_000)

        // Put slot in ai_running so recruit_channel_whoami invokes cliRunner directly
        const okWho = {
          ok: true as const,
          exitCode: 0,
          category: 'success' as const,
          data: { accountName: '测试账号', accountId: 'acc-1' },
          errorCode: null,
          errorMessage: null,
          rawStdout: '{}',
          rawStderr: '',
          signal: classifyLiepinSignal('{}', 0, { ok: true }),
          durationMs: 1
        }
        host.coordinator.registerProtocolClient('liepin', {
          whoami: async () => okWho,
          quota: async () => ({ ...okWho, data: {} }),
          abortActive: vi.fn()
        })
        await host.coordinator.syncFromBrowserSnapshot('liepin', {
          url: 'https://lpt.liepin.com/recommend',
          cookies: [
            {
              name: 'UniqueKey',
              value: 'uk-item215',
              domain: '.liepin.com',
              path: '/',
              secure: true,
              httpOnly: true
            },
            {
              name: 'XSRF-TOKEN',
              value: 'xsrf-item215',
              domain: 'lpt.liepin.com',
              path: '/',
              hostOnly: true,
              secure: true,
              httpOnly: false
            }
          ]
        })
        await host.coordinator.enterAiMode('liepin', { lockMode: 'manual_ai' })

        const toolOut = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
          platform: 'liepin',
          forceFresh: true
        })) as Record<string, unknown>
        expect(toolOut.ok).toBe(false)
        expect(toolOut.errorCode).toBe('LIEPIN_TRANSPORT_FAILED')
        expect(toolOut.errorMessage).toContain('[dns/ENOTFOUND')
        expect(toolOut.errorMessage).not.toContain('wt2=secret')
        expect(toolOut.errorMeta).toMatchObject({
          transportCategory: 'dns',
          causeCode: 'ENOTFOUND',
          endpoint: 'api/com.liepin.r.user/whoami',
          elapsedMs: 920,
          timeoutMs: 15000,
          stage: 'whoami'
        })
      } finally {
        host.dispose()
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})

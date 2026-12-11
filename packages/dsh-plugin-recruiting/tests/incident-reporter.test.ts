import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INCIDENT_QUICK_TAGS,
  IncidentReportModal
} from '../src/client/components/IncidentReportModal.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  BENIGN_NON_FAULT_CODES,
  EXPECTED_BUSINESS_SKIP_CODES,
  INCIDENT_MAX_PAYLOAD_BYTES,
  IncidentReporter,
  classifyToolOrCliFault,
  isBenignNonFaultError,
  sanitizeIncidentPayload
} from '../src/host/services/incident-reporter.js'

const tempDirs: string[] = []

async function makeTempSandbox() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-incident-test-'))
  tempDirs.push(root)
  const hrWorkspace = path.join(root, 'workspace')
  const workbenchDir = path.join(hrWorkspace, '.workbench')
  const stateRoot = path.join(root, 'state')
  const ticketsPath = path.join(root, 'tickets.json')
  await fs.mkdir(workbenchDir, { recursive: true })
  await fs.mkdir(stateRoot, { recursive: true })
  const configStore = new ConfigStore({ hrWorkspace, platformStateRoot: stateRoot })
  return { root, hrWorkspace, workbenchDir, stateRoot, ticketsPath, configStore }
}

async function writeRelayEnv(
  workbenchDir: string,
  {
    publicBaseUrl = 'https://zhiyu.example.com/dshbots-gw',
    hostId = 'hr-test-mac',
    hostSecret = 'secret_test_token_1234567890abcdef'
  } = {}
) {
  const envPath = path.join(workbenchDir, 'dshbots-relay.env')
  await fs.writeFile(
    envPath,
    [
      `TUNNEL_PUBLIC_BASE_URL=${publicBaseUrl}`,
      `TUNNEL_HOST_ID=${hostId}`,
      `TUNNEL_HOST_SECRET=${hostSecret}`
    ].join('\n') + '\n',
    { mode: 0o600 }
  )
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('IncidentReporter sanitizer & security redlines', () => {
  it('strips 15+ sensitive keys and redacts phones, emails, JWTs, Bearer/API tokens, cookies, and enforces <=500 chars & <=32KB', () => {
    const fakeJwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1c2VyIjoiaHIifQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    const fakeBlob = 'A'.repeat(100)
    const fakeGhp = ['ghp', '1234567890abcdefghij123456'].join('_')
    const dirty = {
      schemaVersion: 1,
      source: 'manual',
      summary: `请拨打 13812345678 或 19900001111，邮箱 hr.ops@ciqtek.com，Bearer topSecretVal987，Basic dXNlcjpwYXNz，JWT ${fakeJwt}，key sk_screening_abcdefghij1234567890，${fakeGhp}，wt2=secretwt2val，bst=secretbstval，__zp_stoken__=zptok123，blob ${fakeBlob}`,
      userNote: `超长描述 ${'长'.repeat(650)}`,
      cookie: 'strip_cookie',
      token: 'strip_token',
      secret: 'strip_secret',
      password: 'strip_password',
      authorization: 'Bearer strip_auth',
      wt2: 'strip_wt2',
      bst: 'strip_bst',
      stoken: 'strip_stoken',
      resumeText: '候选人李四完整简历正文',
      resume_text: '候选人王五简历正文',
      messages: [{ sender: 'hr', body: '薪资聊一聊' }],
      phone: '13611112222',
      mobile: '13733334444',
      email: 'candidate@example.org',
      credential: 'strip_cred',
      diagnostics: {
        appVersion: '1.2.3',
        nested: {
          access_token: 'strip_nested_token',
          user_phone: '18899990000',
          safeFlag: true
        }
      }
    }

    const clean = sanitizeIncidentPayload(dirty) as Record<string, unknown>
    const json = JSON.stringify(clean)

    const forbiddenSamples = [
      '13812345678',
      '19900001111',
      '13611112222',
      '13733334444',
      '18899990000',
      'hr.ops@ciqtek.com',
      'candidate@example.org',
      'topSecretVal987',
      'dXNlcjpwYXNz',
      'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      'sk_screening_abcdefghij1234567890',
      fakeGhp,
      'secretwt2val',
      'secretbstval',
      'zptok123',
      'strip_cookie',
      'strip_token',
      'strip_secret',
      'strip_password',
      'strip_auth',
      'strip_wt2',
      'strip_bst',
      'strip_stoken',
      '候选人李四',
      '候选人王五',
      '薪资聊一聊',
      'strip_cred',
      'strip_nested_token',
      fakeBlob
    ]

    for (const sample of forbiddenSamples) {
      expect(json).not.toContain(sample)
    }
    expect((clean.userNote as string).length).toBeLessThanOrEqual(500)
    expect((clean.diagnostics as { nested: { safeFlag: boolean } }).nested.safeFlag).toBe(true)

    // Enforce total JSON <= 32 KB even with huge diagnostics
    const hugeDiagnostics: Record<string, string> = {}
    for (let i = 0; i < 60; i += 1) {
      hugeDiagnostics[`k${i}`] = `v_${i}_`.repeat(120)
    }
    const oversizedClean = sanitizeIncidentPayload({
      schemaVersion: 1,
      source: 'auto',
      summary: 'huge test',
      diagnostics: {
        a: hugeDiagnostics,
        b: hugeDiagnostics,
        c: hugeDiagnostics
      }
    })
    expect(Buffer.byteLength(JSON.stringify(oversizedClean), 'utf8')).toBeLessThanOrEqual(
      INCIDENT_MAX_PAYLOAD_BYTES
    )
  })
})

describe('IncidentReporter 4 automatic triggers, cooldown & historical non-replay', () => {
  it('Trigger 1: reports genuine tool/CLI/write-lock faults and ignores benign policy guards & 404s', () => {
    // Excluded benign guards / busy waits / 404s
    expect(isBenignNonFaultError('BOT_JOB_WRITE_DISABLED', '')).toBe(true)
    expect(isBenignNonFaultError('CHANNEL_CONFLICT_ACTIVE_TASK', '')).toBe(true)
    expect(isBenignNonFaultError('BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET', '')).toBe(true)
    expect(isBenignNonFaultError('HTTP_404', 'HTTP 404 not found')).toBe(true)
    expect(isBenignNonFaultError('ZHIYU_AUTH_REQUIRED', '')).toBe(true)
    expect(
      classifyToolOrCliFault({ errorCode: 'BOT_JOB_WRITE_DISABLED', exitCode: 1 })
    ).toBeNull()

    // Included genuine faults
    const argsFault = classifyToolOrCliFault({
      toolName: 'recruit_channel_search',
      errorName: 'ToolArgsError',
      errorMessage: 'platform: required'
    })
    expect(argsFault?.category).toBe('tool_contract_error')
    expect(argsFault?.errorCode).toBe('TOOL_ARGS_ERROR')

    const lockFault = classifyToolOrCliFault({
      platform: 'boss',
      errorCode: 'UNRESOLVED_REQUESTS',
      errorMessage: 'pending write request'
    })
    expect(lockFault?.category).toBe('write_lock_stuck')
    expect(lockFault?.severity).toBe('p0')

    const dnsFault = classifyToolOrCliFault({
      platform: 'liepin',
      errorCode: 'ENOTFOUND',
      errorMessage: 'getaddrinfo ENOTFOUND api.example.com'
    })
    expect(dnsFault?.category).toBe('tool_contract_error')
    expect(dnsFault?.errorCode).toBe('ENOTFOUND')

    // Per-candidate / per-session business limits MUST NOT fire P1 tool_contract_error
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        subcommand: 'history',
        errorCode: 'SESSION_HISTORY_UNAVAILABLE',
        errorMessage: '该候选人暂无沟通会话',
        exitCode: 3,
        errorMeta: {
          scope: 'candidate_session',
          endpoint: 'im/getSessionMsgs',
          httpStatus: 200,
          businessCode: 562
        }
      })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'ATTACHMENT_UNAVAILABLE',
        exitCode: 3
      })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'EXISTING_SESSION_REQUIRED',
        exitCode: 3
      })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'ANY_ITEM_LIMIT',
        exitCode: 3,
        errorMeta: { scope: 'candidate_item', endpoint: 'resume/detail', httpStatus: 200, businessCode: 404 }
      })
    ).toBeNull()

    // Rolling-upgrade defense-in-depth: old ZHILIAN_BUSINESS_FAILURE + im/getSessionMsgs + 562
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'ZHILIAN_BUSINESS_FAILURE',
        errorMessage: '智联接口返回业务失败（未触发平台停止记录）',
        exitCode: 3,
        errorMeta: {
          endpoint: 'im/getSessionMsgs',
          httpStatus: 200,
          businessCode: 562
        }
      })
    ).toBeNull()

    // Unrecognized ZHILIAN_BUSINESS_FAILURE MUST STILL fire P1 tool_contract_error with sanitized context
    const biz500 = classifyToolOrCliFault({
      platform: 'zhilian',
      subcommand: 'history',
      errorCode: 'ZHILIAN_BUSINESS_FAILURE',
      errorMessage: '智联接口返回业务失败（未触发平台停止记录）',
      exitCode: 3,
      errorMeta: {
        endpoint: 'https://ihr.zhaopin.com/im/getSessionMsgs?uid=1234567890&token=secret999',
        httpStatus: 200,
        businessCode: 500,
        businessMessage: '内部异常 13800138000 hr@ciqtek.com Bearer topSecret123'
      }
    })
    expect(biz500?.category).toBe('tool_contract_error')
    expect(biz500?.severity).toBe('p1')
    expect(biz500?.errorCode).toBe('ZHILIAN_BUSINESS_FAILURE')
    expect(biz500?.summary).toContain('[endpoint=im/getSessionMsgs, http=200, bizCode=500]')
    expect(biz500?.summary).not.toContain('secret999')
    expect(biz500?.summary).not.toContain('13800138000')
    expect(biz500?.summary).not.toContain('hr@ciqtek.com')
    expect(biz500?.summary).not.toContain('topSecret123')
    expect(biz500?.cliErrorContext).toEqual({
      subcommand: 'history',
      endpoint: 'im/getSessionMsgs',
      httpStatus: 200,
      businessCode: 500
    })

    // Different endpoint with code 562 MUST STILL fire P1
    const jobList562 = classifyToolOrCliFault({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_BUSINESS_FAILURE',
      exitCode: 3,
      errorMeta: { endpoint: 'job/list', httpStatus: 200, businessCode: 562 }
    })
    expect(jobList562?.category).toBe('tool_contract_error')
    expect(jobList562?.severity).toBe('p1')

    // ZHILIAN_BUSINESS_FAILURE with no errorMeta MUST STILL fire P1
    const noMetaBiz = classifyToolOrCliFault({
      platform: 'zhilian',
      errorCode: 'ZHILIAN_BUSINESS_FAILURE',
      errorMessage: '智联接口返回业务失败（未触发平台停止记录）',
      exitCode: 3
    })
    expect(noMetaBiz?.category).toBe('tool_contract_error')
    expect(noMetaBiz?.severity).toBe('p1')

    // Real risk/platform-stop errors stay excluded from tool_contract_error
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'ZHILIAN_PLATFORM_PAUSED',
        exitCode: 3
      })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'RISK_BLOCKED',
        exitCode: 3
      })
    ).toBeNull()
  })

  it('Trigger 2: tickets.json watcher never replays pre-existing failed tickets and fires only on new post-startup failures', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    let nowMs = Date.parse('2026-12-11T02:00:00Z')

    // Write pre-existing historical failed ticket BEFORE reporter starts
    await fs.writeFile(
      sb.ticketsPath,
      JSON.stringify([
        {
          id: 'tkt_old_1',
          status: 'failed',
          errorCode: 'OLD_HISTORY_ERROR',
          updatedAt: new Date(nowMs - 60_000).toISOString()
        }
      ])
    )

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_1' }), { status: 200 })
    })

    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs
    })

    try {
      await reporter.initializeBaseline()
      await reporter.scanOnce()
      expect(posted).toHaveLength(0)

      // Add a NEW failed ticket after startup (bump mtime & timestamp)
      nowMs += 5_000
      await fs.writeFile(
        sb.ticketsPath,
        JSON.stringify([
          {
            id: 'tkt_old_1',
            status: 'failed',
            errorCode: 'OLD_HISTORY_ERROR',
            updatedAt: new Date(nowMs - 65_000).toISOString()
          },
          {
            id: 'tkt_new_2',
            status: 'failed',
            errorCode: 'LLM_CHANNEL_ENOTFOUND',
            updatedAt: new Date(nowMs).toISOString()
          }
        ])
      )
      const futureTime = new Date(Date.now() + 2_000)
      await fs.utimes(sb.ticketsPath, futureTime, futureTime)

      await reporter.scanOnce()
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('bot_task_failed')
      expect(posted[0].errorCode).toBe('LLM_CHANNEL_ENOTFOUND')

      // Scanning again does NOT re-send the same ticket
      await reporter.scanOnce()
      expect(posted).toHaveLength(1)
    } finally {
      reporter.dispose()
    }
  })

  it('Trigger 2b: detects real DSH tickets.json shape ({ version, tickets, threads }) with error/failureReason and no status key while preserving historical high-water mark', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    let nowMs = Date.parse('2026-12-11T06:00:00Z')

    // Pre-existing historical failed ticket in real DSH shape (no `status` key, only `error` string)
    await fs.writeFile(
      sb.ticketsPath,
      JSON.stringify({
        version: 1,
        tickets: [
          {
            id: 't716ec9eg_old',
            botId: 'bot-mxekn3z5vcyvf',
            createdAt: nowMs - 120_000,
            updatedAt: nowMs - 60_000,
            ended: true,
            error: 'Connection error.: getaddrinfo ENOTFOUND open.bigmodel.cn'
          }
        ],
        threads: {}
      })
    )

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_real_tkt' }), { status: 200 })
    })

    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs
    })

    try {
      await reporter.initializeBaseline()
      await reporter.scanOnce()
      // Historical failed ticket must NEVER be replayed
      expect(posted).toHaveLength(0)

      // Diagnostics snapshot should also recognize the failed ticket without a status key
      const diag = await reporter.collectSanitizedDiagnostics()
      expect(diag.recentFailedTicketCodes).toContain('ENOTFOUND')

      // New post-startup failed tickets in real DSH shape (one with `error`, one with `failureReason`, neither has `status`)
      nowMs += 10_000
      await fs.writeFile(
        sb.ticketsPath,
        JSON.stringify({
          version: 1,
          tickets: [
            {
              id: 't716ec9eg_old',
              botId: 'bot-mxekn3z5vcyvf',
              createdAt: nowMs - 130_000,
              updatedAt: nowMs - 70_000,
              ended: true,
              error: 'Connection error.: getaddrinfo ENOTFOUND open.bigmodel.cn'
            },
            {
              id: 't716ec9eg_new',
              botId: 'bot-mxekn3z5vcyvf',
              createdAt: nowMs - 2_000,
              updatedAt: nowMs,
              ended: true,
              error: 'Connection error.: getaddrinfo ENOTFOUND open.bigmodel.cn'
            },
            {
              id: 't999_reason',
              botId: 'bot-mxekn3z70pt4l',
              createdAt: nowMs - 1_000,
              updatedAt: nowMs,
              ended: true,
              failureReason: 'upstream ECONNREFUSED 127.0.0.1:4178'
            },
            {
              id: 't_ok_running',
              botId: 'bot-mxekn3z70pt4l',
              createdAt: nowMs - 500,
              updatedAt: nowMs,
              ended: false
            }
          ],
          threads: {}
        })
      )
      const futureTime = new Date(Date.now() + 2_000)
      await fs.utimes(sb.ticketsPath, futureTime, futureTime)

      await reporter.scanOnce()
      expect(posted).toHaveLength(2)
      const dnsEvt = posted.find((p) => p.errorCode === 'ENOTFOUND')
      const refEvt = posted.find((p) => p.errorCode === 'ECONNREFUSED')
      expect(dnsEvt?.category).toBe('bot_task_failed')
      expect(String(dnsEvt?.summary)).toContain('ENOTFOUND')
      expect(refEvt?.category).toBe('bot_task_failed')
      expect(String(refEvt?.summary)).toContain('ECONNREFUSED')

      // Re-scanning does not replay
      await reporter.scanOnce()
      expect(posted).toHaveLength(2)
    } finally {
      reporter.dispose()
    }
  })

  it('Trigger 3 & 4: platform-stop absent->present distinguishes p0 risk vs p1 session invalid; stale dead-PID lock fires write_lock_stuck', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const nowMs = Date.parse('2026-12-11T03:00:00Z')

    const bossDir = path.join(sb.stateRoot, 'boss-operations')
    const zhilianDir = path.join(sb.stateRoot, 'zhilian-operations')
    const liepinDir = path.join(sb.stateRoot, 'liepin-operations')
    await fs.mkdir(bossDir, { recursive: true })
    await fs.mkdir(zhilianDir, { recursive: true })
    await fs.mkdir(liepinDir, { recursive: true })

    // Pre-existing stop on liepin before startup should NOT trigger a transition alert
    await fs.writeFile(
      path.join(liepinDir, 'platform-stop.json'),
      JSON.stringify({ code: 'LIEPIN_RISK_BLOCKED' })
    )

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_x' }), { status: 200 })
    })

    const alivePids = new Set<number>([99991])
    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      staleLockThresholdMs: 120_000,
      isPidAlive: (pid) => alivePids.has(pid)
    })

    try {
      await reporter.initializeBaseline()
      await reporter.scanOnce()
      expect(posted).toHaveLength(0)

      // Boss risk stop (absent -> present) => severity p0
      await fs.writeFile(
        path.join(bossDir, 'platform-stop.json'),
        JSON.stringify({ code: 'BOSS_RISK_CONFIRMATION_REQUIRED', reason: '风控验证码' })
      )
      // Zhilian session-invalid-only stop (absent -> present) => severity p1
      await fs.writeFile(
        path.join(zhilianDir, 'platform-stop.json'),
        JSON.stringify({ code: 'ZHILIAN_SESSION_INVALID', reason: '会话反复过期' })
      )
      // Alive PID lock (even if old) => MUST NOT trigger
      const aliveLock = path.join(liepinDir, 'alive.lock')
      await fs.writeFile(aliveLock, JSON.stringify({ pid: 99991 }))
      const oldTime = new Date(nowMs - 300_000)
      await fs.utimes(aliveLock, oldTime, oldTime)

      // Stale dead PID lock (> 2 min, dead PID) => MUST trigger write_lock_stuck
      const deadLock = path.join(bossDir, 'account.lock')
      await fs.writeFile(deadLock, JSON.stringify({ pid: 88888 }))
      await fs.utimes(deadLock, oldTime, oldTime)

      await reporter.scanOnce()
      expect(posted).toHaveLength(3)

      const bossStop = posted.find((p) => p.category === 'platform_stop' && p.platform === 'boss')
      const zhilianStop = posted.find(
        (p) => p.category === 'platform_stop' && p.platform === 'zhilian'
      )
      const staleLock = posted.find((p) => p.category === 'write_lock_stuck' && p.platform === 'boss')

      expect(bossStop?.severity).toBe('p0')
      expect(bossStop?.errorCode).toBe('BOSS_RISK_CONFIRMATION_REQUIRED')
      expect(zhilianStop?.severity).toBe('p1')
      expect(zhilianStop?.errorCode).toBe('ZHILIAN_SESSION_INVALID')
      expect(staleLock?.errorCode).toBe('STALE_WRITE_LOCK')
    } finally {
      reporter.dispose()
    }
  })

  it('enforces 30-min local cooldown on auto incidents and never throws on network error', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    let nowMs = Date.parse('2026-12-11T04:00:00Z')

    let failNetwork = false
    const fetchMock = vi.fn(async () => {
      if (failNetwork) throw new Error('ECONNREFUSED')
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_cd' }), { status: 200 })
    })

    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      cooldownMs: 30 * 60_000
    })

    try {
      const r1 = await reporter.reportAuto({
        severity: 'p1',
        category: 'tool_contract_error',
        platform: 'boss',
        errorCode: 'ENOTFOUND',
        summary: 'DNS 失败'
      })
      expect(r1.sent).toBe(true)

      // Within 30 min -> deduplicated locally without hitting fetch
      nowMs += 10 * 60_000
      const r2 = await reporter.reportAuto({
        severity: 'p1',
        category: 'tool_contract_error',
        platform: 'boss',
        errorCode: 'ENOTFOUND',
        summary: 'DNS 失败'
      })
      expect(r2.sent).toBe(false)
      expect(r2.deduplicated).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // After 31 min with network error -> catches cleanly, never throws
      nowMs += 21 * 60_000
      failNetwork = true
      const r3 = await reporter.reportAuto({
        severity: 'p1',
        category: 'tool_contract_error',
        platform: 'boss',
        errorCode: 'ENOTFOUND',
        summary: 'DNS 失败'
      })
      expect(r3.sent).toBe(false)
      expect(r3.reason).toBe('gateway_unreachable')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally {
      reporter.dispose()
    }
  })
})

describe('Manual report HTTP API, offline fallback queue, CLI observer, UI modal & sandbox proof', () => {
  it('POST /api/recruiting/incidents/report delivers online with host auth and queues locally when offline', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)

    const received: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
    let online = true
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!online) throw new Error('offline')
      const headers = new Headers(init?.headers)
      received.push({
        url: String(url),
        auth: headers.get('authorization'),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      })
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_manual_1' }), { status: 200 })
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      fetchImpl: fetchMock as unknown as typeof fetch,
      incidentReporterOptions: {
        ticketsFilePath: sb.ticketsPath
      }
    })

    try {
      // Online manual report -> delivered with 0 cooldown
      const res1 = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/incidents/report',
        body: {
          tag: '登录/发不出消息',
          userNote: '发消息一直转圈，手机号 13800138000',
          includeDiagnostics: true
        }
      })
      expect(res1.status).toBe(200)
      const body1 = res1.body as {
        ok: boolean
        data: { delivered: boolean; incidentId: string | null; message: string }
      }
      expect(body1.ok).toBe(true)
      expect(body1.data.delivered).toBe(true)
      expect(body1.data.incidentId).toBe('inc_manual_1')
      expect(body1.data.message).toContain('已发送给技术支持排查')
      expect(received).toHaveLength(1)
      expect(received[0].url).toBe('https://zhiyu.example.com/dshbots-gw/incidents/report')
      expect(received[0].auth).toBe('Bearer hr-test-mac:secret_test_token_1234567890abcdef')
      expect(JSON.stringify(received[0].body)).not.toContain('13800138000')

      // Offline fallback -> writes sanitized record to .workbench/incident-queue/
      online = false
      const res2 = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/incidents/report',
        body: {
          tag: '卡顿或无响应',
          userNote: '卡住了，邮箱 test@example.com'
        }
      })
      expect(res2.status).toBe(200)
      const body2 = res2.body as {
        ok: boolean
        data: { delivered: boolean; queuedLocally: boolean; message: string }
      }
      expect(body2.ok).toBe(true)
      expect(body2.data.delivered).toBe(false)
      expect(body2.data.queuedLocally).toBe(true)
      expect(body2.data.message).toContain('已在本地记录脱敏反馈')

      const queueDir = path.join(sb.workbenchDir, 'incident-queue')
      const queueFiles = await fs.readdir(queueDir)
      expect(queueFiles.length).toBe(1)
      const savedRaw = await fs.readFile(path.join(queueDir, queueFiles[0]), 'utf8')
      expect(savedRaw).not.toContain('test@example.com')
      expect(savedRaw).toContain('[REDACTED_EMAIL]')
    } finally {
      host.dispose()
    }
  })

  it('renders IncidentReportModal with 3 quick tags, placeholder, default-checked diagnostics, and empty when closed', () => {
    const closedHtml = renderToStaticMarkup(
      createElement(IncidentReportModal, { open: false, onClose: () => undefined })
    )
    expect(closedHtml).toBe('')

    const openHtml = renderToStaticMarkup(
      createElement(IncidentReportModal, { open: true, onClose: () => undefined })
    )
    for (const tag of INCIDENT_QUICK_TAGS) {
      expect(openHtml).toContain(tag)
    }
    expect(openHtml).toContain('用大白话简单说下遇到什么问题（可不填，直接点提交）')
    expect(openHtml).toContain('附带脱敏运行诊断（仅错误码与状态，不含密码和简历）')
    expect(openHtml).toContain('checked=""')
    expect(openHtml).toContain('提交反馈')
  })

  it('triggers automatic write_lock_stuck report from real NodeCliRunner UNRESOLVED_REQUESTS failure while skipping benign errors', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_cli_1' }), { status: 200 })
    })

    const cliExecutor = vi.fn(async () => ({
      exitCode: 4,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'UNRESOLVED_REQUESTS', message: '存在未决写入请求，请人工核对' }
      }),
      stderr: ''
    }))

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      fetchImpl: fetchMock as unknown as typeof fetch,
      cliExecutor,
      incidentReporterOptions: {
        ticketsFilePath: sb.ticketsPath
      }
    })

    try {
      const res = await host.cliRunner.channelWhoami('boss')
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('UNRESOLVED_REQUESTS')
      // Wait briefly for fire-and-forget reportAuto to flush
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('write_lock_stuck')
      expect(posted[0].platform).toBe('boss')
      expect(posted[0].errorCode).toBe('UNRESOLVED_REQUESTS')
      expect(posted[0].severity).toBe('p0')
    } finally {
      host.dispose()
    }
  })

  it('suppresses P1 incidents for Zhilian SESSION_HISTORY_UNAVAILABLE / rolling-upgrade 562 while reporting unrecognized ZHILIAN_BUSINESS_FAILURE with sanitized diagnostics and per-code cooldown', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_zl' }), { status: 200 })
    })

    let nextStdout = ''
    const cliExecutor = vi.fn(async () => ({
      exitCode: 3,
      stdout: nextStdout,
      stderr: ''
    }))

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      fetchImpl: fetchMock as unknown as typeof fetch,
      cliExecutor,
      incidentReporterOptions: {
        ticketsFilePath: sb.ticketsPath
      }
    })

    try {
      // 1. New contract SESSION_HISTORY_UNAVAILABLE (scope: candidate_session) -> NO P1 incident
      nextStdout = JSON.stringify({
        ok: false,
        status: 'blocked',
        retryPolicy: 'never',
        error: {
          code: 'SESSION_HISTORY_UNAVAILABLE',
          message: '该候选人暂无沟通会话',
          details: {
            scope: 'candidate_session',
            endpoint: 'im/getSessionMsgs',
            httpStatus: 200,
            businessCode: 562
          }
        }
      })
      const r1 = await host.cliRunner.channelHistory('zhilian', { uid: '1000000001' })
      expect(r1.ok).toBe(false)
      expect(r1.category).toBe('business_error')

      // 2. Rolling-upgrade defense-in-depth: ZHILIAN_BUSINESS_FAILURE + im/getSessionMsgs + 562 -> NO P1 incident
      nextStdout = JSON.stringify({
        ok: false,
        status: 'blocked',
        retryPolicy: 'never',
        error: {
          code: 'ZHILIAN_BUSINESS_FAILURE',
          message: '智联接口返回业务失败（未触发平台停止记录）',
          details: {
            endpoint: 'im/getSessionMsgs',
            httpStatus: 200,
            businessCode: 562
          }
        }
      })
      const r2 = await host.cliRunner.channelHistory('zhilian', { uid: '1000000002' })
      expect(r2.ok).toBe(false)

      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(0)

      // 3. Unrecognized ZHILIAN_BUSINESS_FAILURE (code 500) -> FIRES P1 with sanitized endpoint & diagnostics.cliErrorContext
      nextStdout = JSON.stringify({
        ok: false,
        status: 'blocked',
        retryPolicy: 'never',
        error: {
          code: 'ZHILIAN_BUSINESS_FAILURE',
          message: '智联接口返回业务失败（未触发平台停止记录）',
          details: {
            endpoint: 'https://ihr.zhaopin.com/im/getSessionMsgs?userMasterId=1234567890&token=secretTok',
            httpStatus: 200,
            businessCode: 500,
            businessMessage: '系统繁忙 13900139000'
          }
        }
      })
      await host.cliRunner.channelHistory('zhilian', { uid: '1000000003' })
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('tool_contract_error')
      expect(posted[0].severity).toBe('p1')
      expect(posted[0].errorCode).toBe('ZHILIAN_BUSINESS_FAILURE')
      expect(String(posted[0].summary)).toContain('[endpoint=im/getSessionMsgs, http=200, bizCode=500]')
      expect(JSON.stringify(posted[0])).not.toContain('secretTok')
      expect(JSON.stringify(posted[0])).not.toContain('13900139000')
      expect(
        (posted[0].diagnostics as { cliErrorContext?: Record<string, unknown> })?.cliErrorContext
      ).toEqual({
        subcommand: 'history',
        endpoint: 'im/getSessionMsgs',
        httpStatus: 200,
        businessCode: 500
      })

      // 4. Distinct unknown businessCode (job/list code 562) within 30 min -> NOT swallowed by code 500 cooldown
      nextStdout = JSON.stringify({
        ok: false,
        status: 'blocked',
        retryPolicy: 'never',
        error: {
          code: 'ZHILIAN_BUSINESS_FAILURE',
          message: '智联接口返回业务失败（未触发平台停止记录）',
          details: {
            endpoint: 'job/list',
            httpStatus: 200,
            businessCode: 562
          }
        }
      })
      await host.cliRunner.channelJobs('zhilian')
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(2)
      expect(
        (posted[1].diagnostics as { cliErrorContext?: Record<string, unknown> })?.cliErrorContext
      ).toEqual({
        subcommand: 'jobs',
        endpoint: 'job/list',
        httpStatus: 200,
        businessCode: 562
      })
    } finally {
      host.dispose()
    }
  })

  it('proves Vitest sandbox isolation never touches real host HOME or ~/.local/state', async () => {
    const sandboxRoot = process.env.DSH_VITEST_SANDBOX_ROOT
    const originalHome = process.env.DSH_VITEST_ORIGINAL_HOME
    expect(sandboxRoot).toBeTruthy()
    expect(os.homedir().startsWith(sandboxRoot!)).toBe(true)
    if (originalHome) {
      expect(os.homedir()).not.toBe(originalHome)
    }
  })

  it('scans locks across all 4 platforms (account-sessions, BOSS 64-hex, Zhilian bound dirs, multi-account slots), excludes non-lock files, handles dir locks safely, and exposes zero-PII lockSummary', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const nowMs = Date.parse('2026-12-11T08:00:00Z')
    const oldTime = new Date(nowMs - 240_000)
    const freshTime = new Date(nowMs - 15_000)

    const hashA = 'a'.repeat(64)
    const hashB = 'b'.repeat(64)
    const bossHexDir = 'c'.repeat(64)

    // 1. Liepin: account-sessions/<hash>.lock (dead PID, old) + non-lock files to ignore + secondary slot-2 lock
    const lpSessions = path.join(sb.stateRoot, 'liepin-operations', 'account-sessions')
    const lpSlot2Sessions = path.join(
      sb.stateRoot,
      'liepin-operations',
      'slots',
      'slot-2',
      'account-sessions'
    )
    await fs.mkdir(lpSessions, { recursive: true })
    await fs.mkdir(lpSlot2Sessions, { recursive: true })
    const lpLock1 = path.join(lpSessions, `${hashA}.lock`)
    await fs.writeFile(lpLock1, JSON.stringify({ pid: 77701 }))
    await fs.utimes(lpLock1, oldTime, oldTime)
    await fs.writeFile(path.join(lpSessions, `${hashA}.lock.failed.json`), '{"ok":false}')
    await fs.writeFile(path.join(lpSessions, `${hashA}.state.json`), '{"state":"ok"}')
    await fs.writeFile(path.join(lpSessions, `${hashA}.reclaim.lock`), JSON.stringify({ pid: 77702 }))
    const lpSlotLock = path.join(lpSlot2Sessions, `${hashB}.lock`)
    await fs.writeFile(lpSlotLock, JSON.stringify({ pid: 77703 }))
    await fs.utimes(lpSlotLock, oldTime, oldTime)

    // 2. 51job: account-sessions/<hash>.lock (alive PID, fresh) + non-lock artifacts to ignore
    const j51Sessions = path.join(sb.stateRoot, '51job-operations', 'account-sessions')
    await fs.mkdir(j51Sessions, { recursive: true })
    const j51Lock = path.join(j51Sessions, `${hashA}.lock`)
    await fs.writeFile(j51Lock, JSON.stringify({ pid: 99991 }))
    await fs.utimes(j51Lock, freshTime, freshTime)
    await fs.writeFile(path.join(j51Sessions, `${hashA}.lock.reconciled.json`), '{}')
    await fs.writeFile(path.join(j51Sessions, `${hashA}.mark-read-intent.json`), '{}')

    // 3. BOSS: account-sessions/<hash>.lock (dead PID, old) + <64-hex>/account.lock (alive PID)
    const bossSessions = path.join(sb.stateRoot, 'boss-operations', 'account-sessions')
    const bossJournalDir = path.join(sb.stateRoot, 'boss-operations', bossHexDir)
    await fs.mkdir(bossSessions, { recursive: true })
    await fs.mkdir(bossJournalDir, { recursive: true })
    const bossSessLock = path.join(bossSessions, `${hashA}.lock`)
    await fs.writeFile(bossSessLock, JSON.stringify({ pid: 77704 }))
    await fs.utimes(bossSessLock, oldTime, oldTime)
    const bossHexLock = path.join(bossJournalDir, 'account.lock')
    await fs.writeFile(bossHexLock, JSON.stringify({ pid: 99991 }))
    await fs.utimes(bossHexLock, freshTime, freshTime)

    // 4. Zhilian: directory-based account.lock with alive PID (no EISDIR crash!) + bound dir via account-state-bindings.json (dead PID, old)
    const zlDir = path.join(sb.stateRoot, 'zhilian-operations')
    const zlDirLock = path.join(zlDir, 'account.lock')
    const zlBoundDir = path.join(zlDir, 'accounts', 'acct-01')
    await fs.mkdir(zlDirLock, { recursive: true })
    await fs.mkdir(zlBoundDir, { recursive: true })
    await fs.writeFile(path.join(zlDirLock, 'owner.json'), JSON.stringify({ pid: 99991 }))
    await fs.utimes(zlDirLock, oldTime, oldTime)
    await fs.writeFile(
      path.join(zlDir, 'account-state-bindings.json'),
      JSON.stringify({ bindings: [{ stateDir: zlBoundDir }] })
    )
    const zlBoundLock = path.join(zlBoundDir, 'account.lock')
    await fs.writeFile(zlBoundLock, JSON.stringify({ pid: 77705 }))
    await fs.utimes(zlBoundLock, oldTime, oldTime)

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_locks' }), { status: 200 })
    })

    const alivePids = new Set<number>([99991])
    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
      staleLockThresholdMs: 120_000,
      isPidAlive: (pid) => alivePids.has(pid)
    })

    try {
      const diag = await reporter.collectSanitizedDiagnostics()
      expect(diag.lockPresence).toEqual({
        liepin: true,
        boss: true,
        zhilian: true,
        '51job': true
      })
      expect(diag.lockCounts).toEqual({
        liepin: 2,
        boss: 2,
        zhilian: 2,
        '51job': 1
      })
      expect(diag.lockSummary?.liepin).toEqual({
        activeCount: 2,
        deadPidCount: 2,
        staleCount: 2,
        oldestLockAgeSec: 240
      })
      expect(diag.lockSummary?.['51job']).toEqual({
        activeCount: 1,
        deadPidCount: 0,
        staleCount: 0,
        oldestLockAgeSec: 15
      })
      expect(diag.lockSummary?.boss).toEqual({
        activeCount: 2,
        deadPidCount: 1,
        staleCount: 1,
        oldestLockAgeSec: 240
      })
      expect(diag.lockSummary?.zhilian).toEqual({
        activeCount: 2,
        deadPidCount: 1,
        staleCount: 1,
        oldestLockAgeSec: 240
      })

      await reporter.scanOnce()
      // liepin, boss, zhilian each have stale dead-PID locks; 51job has only alive lock
      expect(posted).toHaveLength(3)
      for (const evt of posted) {
        expect(evt.category).toBe('write_lock_stuck')
        expect(evt.errorCode).toBe('STALE_WRITE_LOCK')
        const rawJson = JSON.stringify(evt)
        // Zero absolute filesystem paths or username paths in payload
        expect(rawJson).not.toContain(sb.root)
        expect(rawJson).not.toMatch(/\/Users\/[^/]+\//)
      }
      const lpEvt = posted.find((p) => p.platform === 'liepin')
      expect(String(lpEvt?.summary)).toContain(`account-sessions/${hashA.slice(0, 12)}.lock`)
      expect(String(lpEvt?.summary)).toContain(
        `slots/slot-2/account-sessions/${hashB.slice(0, 12)}.lock`
      )
      expect(String(lpEvt?.summary)).not.toContain('[REDACTED_BLOB]')
    } finally {
      reporter.dispose()
    }
  })

  it('classifies ACCOUNT_BUSY / ACCOUNT_LOCKED / LOCK_BUSY / STALE_ACCOUNT_LOCK as write_lock_stuck (p1) and attaches real account-sessions lock diagnostics', async () => {
    for (const code of ['ACCOUNT_BUSY', 'ACCOUNT_LOCKED', 'LOCK_BUSY', 'STALE_ACCOUNT_LOCK']) {
      const fault = classifyToolOrCliFault({
        platform: 'liepin',
        errorCode: code,
        errorMessage: `${code}: another process holds lock`,
        exitCode: 1
      })
      expect(fault?.category).toBe('write_lock_stuck')
      expect(fault?.severity).toBe('p1')
      expect(fault?.errorCode).toBe(code)
    }

    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const lpSessions = path.join(sb.stateRoot, 'liepin-operations', 'account-sessions')
    await fs.mkdir(lpSessions, { recursive: true })
    const hash = 'd'.repeat(64)
    await fs.writeFile(path.join(lpSessions, `${hash}.lock`), JSON.stringify({ pid: 999999 }))

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_busy_1' }), { status: 200 })
    })

    const cliExecutor = vi.fn(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'ACCOUNT_BUSY', message: '账号锁被占用，请稍后重试' }
      }),
      stderr: ''
    }))

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      fetchImpl: fetchMock as unknown as typeof fetch,
      cliExecutor,
      incidentReporterOptions: {
        ticketsFilePath: sb.ticketsPath,
        isPidAlive: () => false
      }
    })

    try {
      const res = await host.cliRunner.channelMarkRead('liepin', {
        execute: true,
        input: { candidateRef: 'lp_1' }
      })
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('ACCOUNT_BUSY')
      await new Promise((r) => setTimeout(r, 50))
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('write_lock_stuck')
      expect(posted[0].severity).toBe('p1')
      expect(posted[0].platform).toBe('liepin')
      expect(posted[0].errorCode).toBe('ACCOUNT_BUSY')
      const diag = posted[0].diagnostics as {
        lockPresence: Record<string, boolean>
        lockCounts: Record<string, number>
        lockSummary: Record<string, { activeCount: number; deadPidCount: number }>
      }
      expect(diag.lockPresence.liepin).toBe(true)
      expect(diag.lockCounts.liepin).toBe(1)
      expect(diag.lockSummary.liepin.activeCount).toBe(1)
      expect(diag.lockSummary.liepin.deadPidCount).toBe(1)
      expect(JSON.stringify(posted[0])).not.toContain(sb.root)
    } finally {
      host.dispose()
    }
  })
})

describe('Expected 4-platform & plugin business-skip filtering (Item 196)', () => {
  it('suppresses Zhilian CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE and other Zhilian expected business skips from P1 auto alerts', () => {
    const zhilianSkips = [
      'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
      'ALREADY_CONTACTED_OR_DECLINED',
      'ATTACHMENT_ALREADY_REQUESTED',
      'MESSAGE_ALREADY_SENT',
      'NO_APPLICABLE_COMMUNICATION_RIGHTS',
      'OWNED_SEARCH_CARD_REQUIRED',
      'FIXED_PEOPLE_CAP',
      'ROUND_BUDGET_EXCEEDED',
      'ROUND_BUDGET_LIMIT',
      'ROUND_BUDGET_INSUFFICIENT_REMAINING',
      'ROLE_PAID_SEARCH_NOT_AUTHORIZED',
      'EXPLICIT_EXISTING_SEARCH_CARD_AUTHORIZATION_REQUIRED',
      'RECOMMENDATION_CONTACT_STOP',
      'CANDIDATE_REPLY_REQUIRES_REVIEW',
      'ATTACHMENT_UNAVAILABLE',
      'JOB_NOT_ONLINE',
      'EXISTING_SESSION_REQUIRED',
      'ROUND_ALREADY_COMPLETED',
      'ROLE_EDUCATION_NOT_MET',
      'ROLE_FORMAL_EXPERIENCE_REQUIRED'
    ]

    for (const code of zhilianSkips) {
      expect(EXPECTED_BUSINESS_SKIP_CODES.has(code)).toBe(true)
      expect(BENIGN_NON_FAULT_CODES.has(code)).toBe(true)
      expect(
        classifyToolOrCliFault({
          platform: 'zhilian',
          errorCode: code,
          errorMessage: `智联命令执行失败（${code}）`,
          exitCode: 3
        })
      ).toBeNull()
    }
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'SESSION_ROTATED_REIMPORT_REQUIRED',
        errorMessage: '智联会话令牌已轮换，请重新执行 login 刷新会话文件',
        exitCode: 3
      })
    ).toBeNull()
  })

  it('suppresses BOSS, Liepin, 51job, and plugin-internal expected business skips from P1 auto alerts', () => {
    const crossPlatformSkips: Array<{ platform: 'boss' | 'liepin' | '51job' | null; code: string }> = [
      // BOSS
      { platform: 'boss', code: 'CANDIDATE_ALREADY_CONTACTED_IN_PRIMARY_LEDGER' },
      { platform: 'boss', code: 'QUOTA_EXHAUSTED' },
      { platform: 'boss', code: 'QUOTA_INSUFFICIENT_FOR_CANDIDATE' },
      { platform: 'boss', code: 'TASK_DAILY_TARGET_REACHED' },
      { platform: 'boss', code: 'TASK_SEARCH_CHAT_BUDGET_EXCEEDED' },
      { platform: 'boss', code: 'CANDIDATE_OUTSIDE_WORKSPACE_ROLES' },
      { platform: 'boss', code: 'WORKSPACE_SEARCH_BUDGET_OR_ROLE_DISABLED' },
      { platform: 'boss', code: 'CANDIDATE_ATTACHMENT_ALREADY_SENT' },
      { platform: 'boss', code: 'RESUME_REQUEST_ALREADY_RECORDED' },
      { platform: 'boss', code: 'PENDING_RESUME_OFFER_NOT_FOUND' },
      { platform: 'boss', code: 'CANDIDATE_RESUME_OFFER_REQUIRES_ACCEPT' },
      // Liepin
      { platform: 'liepin', code: 'LIEPIN_PAID_GATE' },
      { platform: 'liepin', code: 'LIEPIN_PAID_REQUIRED' },
      { platform: 'liepin', code: 'LIEPIN_RESUME_QUOTA_EXHAUSTED' },
      { platform: 'liepin', code: 'FREE_CHAT_PERMISSION_UNVERIFIED' },
      { platform: 'liepin', code: 'EXISTING_CONVERSATION_REQUIRED' },
      { platform: 'liepin', code: 'CONVERSATION_EVIDENCE_REQUIRED' },
      { platform: 'liepin', code: 'LIEPIN_ATTACHMENT_REQUEST_UNAVAILABLE' },
      { platform: 'liepin', code: 'JOB_NOT_ACTIVE' },
      { platform: 'liepin', code: 'LOCAL_BUDGET_EXHAUSTED' },
      { platform: 'liepin', code: 'BUDGET_EXHAUSTED' },
      { platform: 'liepin', code: 'BUDGET_NOT_AUTHORIZED' },
      { platform: 'liepin', code: 'ACTION_AUTHORIZATION_REQUIRED' },
      { platform: 'liepin', code: 'SHORTLIST_DUPLICATE' },
      { platform: 'liepin', code: 'LIEPIN_SESSION_EXPIRED' },
      // 51job
      { platform: '51job', code: 'FIFTYONEJOB_PAID_REQUIRED' },
      { platform: '51job', code: 'FIFTYONEJOB_FREE_CHAT_UNVERIFIED' },
      { platform: '51job', code: 'FIFTYONEJOB_COLLEAGUE_CHAT_REVIEW_REQUIRED' },
      { platform: '51job', code: 'FIFTYONEJOB_EXISTING_CHAT_REQUIRED' },
      { platform: '51job', code: 'FIFTYONEJOB_CHAT_OPEN_NOT_REQUIRED' },
      { platform: '51job', code: 'FIFTYONEJOB_SESSION_EXPIRED' },
      { platform: '51job', code: 'FIFTYONEJOB_LOGIN_EXPIRED' },
      // Plugin-internal business/policy guards
      { platform: null, code: 'COMMISSION_CROSS_DOMAIN_BLOCKED' },
      { platform: null, code: 'DUPLICATE_PLATFORM_ACCOUNT' },
      { platform: null, code: 'ACCOUNT_AMBIGUOUS_MATCH' },
      { platform: null, code: 'CHANNEL_NOT_LOGGED_IN' },
      { platform: null, code: 'CHANNEL_TRANSITION_BUSY' },
      { platform: null, code: 'CHANNEL_HUMAN_TAKEOVER_ACTIVE' },
      { platform: null, code: 'CHANNEL_INTERVENTION_REQUIRED' },
      { platform: null, code: 'CHANNEL_NOT_ENABLED' },
      { platform: null, code: 'ALREADY_PUSHED' },
      { platform: null, code: 'CANDIDATE_ALREADY_PUSHED' },
      { platform: null, code: 'USER_CONFIRMATION_REQUIRED' },
      { platform: null, code: 'ORIGINAL_ATTACHMENT_REQUIRED' },
      { platform: null, code: 'BEISEN_HITL_CONFIRMATION_REQUIRED' },
      { platform: null, code: 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED' },
      { platform: null, code: 'BEISEN_WEB_AUTH_EXPIRED' }
    ]

    for (const item of crossPlatformSkips) {
      expect(
        classifyToolOrCliFault({
          platform: item.platform,
          errorCode: item.code,
          errorMessage: `expected business skip: ${item.code}`,
          exitCode: 3
        })
      ).toBeNull()
    }
  })

  it('extracts skip codes safely from structured details, hyphenated BOSS reasons, and error messages without false positives', () => {
    // 1. Nested `details.code` / `details.errorCode` / `details.reason`
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: 'ACTION_BLOCKED',
        errorMessage: '前置校验拦截',
        exitCode: 3,
        details: { error: { details: { code: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE' } } }
      })
    ).toBeNull()

    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'BATCH_ACTION_BLOCKED',
        errorMessage: '执行被前置检查阻止',
        exitCode: 3,
        details: { data: { reason: 'candidate-already-contacted-in-primary-ledger' } }
      })
    ).toBeNull()

    expect(
      classifyToolOrCliFault({
        platform: '51job',
        errorCode: null,
        errorMessage: 'blocked',
        exitCode: 3,
        details: { errorCode: 'FIFTYONEJOB_COLLEAGUE_CHAT_REVIEW_REQUIRED' }
      })
    ).toBeNull()

    // 2. Skip code only present in error text (uppercase code or hyphenated BOSS slug)
    expect(
      classifyToolOrCliFault({
        platform: 'zhilian',
        errorCode: null,
        errorMessage: 'Error: CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE (在校生不开放社招)',
        exitCode: 3
      })
    ).toBeNull()

    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'PREFLIGHT_BLOCKED',
        errorMessage: '预检拦截: resume-request-already-recorded',
        exitCode: 3
      })
    ).toBeNull()

    // 3. Anti-false-positive: genuine faults MUST NEVER be swallowed by benign words or skip codes in text
    const toolArgsWithSkipText = classifyToolOrCliFault({
      toolName: 'recruit_channel_greet',
      errorName: 'ToolArgsError',
      errorMessage: 'candidate: CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE is invalid'
    })
    expect(toolArgsWithSkipText?.category).toBe('tool_contract_error')
    expect(toolArgsWithSkipText?.errorCode).toBe('TOOL_ARGS_ERROR')

    const jsCrashWithBenignWord = classifyToolOrCliFault({
      toolName: 'recruit_channel_search',
      errorName: 'TypeError',
      errorMessage: "Cannot read properties of undefined (reading 'cancelled')"
    })
    expect(jsCrashWithBenignWord?.category).toBe('tool_contract_error')

    const networkFaultWithSkipText = classifyToolOrCliFault({
      platform: 'zhilian',
      errorCode: 'ENOTFOUND',
      errorMessage: 'getaddrinfo ENOTFOUND rd6.zhaopin.com after CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
      exitCode: 1
    })
    expect(networkFaultWithSkipText?.category).toBe('tool_contract_error')
    expect(networkFaultWithSkipText?.errorCode).toBe('ENOTFOUND')

    const bareNumber404InMsg = classifyToolOrCliFault({
      platform: 'boss',
      errorCode: 'INTERNAL_ERROR',
      errorMessage: 'unexpected crash after scanning 404 items',
      exitCode: 1
    })
    expect(bareNumber404InMsg?.category).toBe('tool_contract_error')
    expect(bareNumber404InMsg?.errorCode).toBe('INTERNAL_ERROR')

    // 4. Exit code 4 (universal unknown external write outcome) MUST NEVER be suppressed
    const unknownWriteColleague = classifyToolOrCliFault({
      platform: '51job',
      errorCode: 'FIFTYONEJOB_COLLEAGUE_CHAT_REVIEW_REQUIRED',
      errorMessage: '首聊确认后出现同事沟通记录，未发送招呼语',
      exitCode: 4
    })
    expect(unknownWriteColleague?.category).toBe('tool_contract_error')
    expect(unknownWriteColleague?.severity).toBe('p1')
    expect(unknownWriteColleague?.errorCode).toBe('FIFTYONEJOB_COLLEAGUE_CHAT_REVIEW_REQUIRED')
  })

  it('intentionally retains P1 alerts for boundary platform rejections, capability mismatches, security redlines, and unknown faults', () => {
    const retainedBoundaryCodes: Array<{ platform: 'zhilian' | 'boss' | 'liepin' | '51job' | null; code: string; exitCode: number }> = [
      // Boundary codes in Zhilian NEVER_RETRY_BLOCKED & API failures
      { platform: 'zhilian', code: 'PLATFORM_REJECTED', exitCode: 3 },
      { platform: 'zhilian', code: 'ZHILIAN_BUSINESS_FAILURE', exitCode: 3 },
      { platform: 'zhilian', code: 'CAPABILITY_UNAVAILABLE', exitCode: 3 },
      { platform: 'zhilian', code: 'NON_JSON_RESPONSE', exitCode: 1 },
      // BOSS boundary & protocol faults
      { platform: 'boss', code: 'BOSS_COMMUNICATION_BLOCKED', exitCode: 3 },
      { platform: 'boss', code: 'BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED', exitCode: 3 },
      { platform: 'boss', code: 'RESUME_REQUEST_PREFLIGHT_REJECTED', exitCode: 3 },
      { platform: 'boss', code: 'QUOTA_UNAVAILABLE', exitCode: 3 },
      { platform: 'boss', code: 'CAPABILITY_UNAVAILABLE', exitCode: 3 },
      { platform: 'boss', code: 'SESSION_REQUIRED', exitCode: 3 },
      // Liepin boundary & protocol drift
      { platform: 'liepin', code: 'LIEPIN_REJECTED', exitCode: 3 },
      { platform: 'liepin', code: 'LIEPIN_PROTOCOL_UNVERIFIED', exitCode: 3 },
      { platform: 'liepin', code: 'LIEPIN_QUOTA_UNVERIFIED', exitCode: 1 },
      { platform: 'liepin', code: 'CAPABILITY_UNAVAILABLE', exitCode: 3 },
      // 51job boundary & permission/protocol faults
      { platform: '51job', code: 'FIFTYONEJOB_PERMISSION_REQUIRED', exitCode: 3 },
      { platform: '51job', code: 'FIFTYONEJOB_REJECTED', exitCode: 3 },
      { platform: '51job', code: 'FIFTYONEJOB_PROTOCOL_UNVERIFIED', exitCode: 3 },
      { platform: '51job', code: 'FIFTYONEJOB_EXISTING_CHAT_UNVERIFIED', exitCode: 3 },
      { platform: '51job', code: 'CAPABILITY_UNAVAILABLE', exitCode: 3 },
      // Anti-risk / security redline violations & unknown errors
      { platform: 'zhilian', code: 'BOT_CLEAR_HOLD_FORBIDDEN', exitCode: 3 },
      { platform: null, code: 'FORBIDDEN_PLATFORM_STOP_TAMPER', exitCode: 1 },
      { platform: null, code: 'FORBIDDEN_CONCURRENT_PLATFORM_CLI', exitCode: 1 },
      { platform: 'zhilian', code: 'UNKNOWN_CONTRACT_BUG_XYZ', exitCode: 1 },
      { platform: 'boss', code: 'INTERNAL_ERROR', exitCode: 1 }
    ]

    for (const item of retainedBoundaryCodes) {
      expect(isBenignNonFaultError(item.code, '')).toBe(false)
      const fault = classifyToolOrCliFault({
        platform: item.platform,
        errorCode: item.code,
        errorMessage: `failure: ${item.code}`,
        exitCode: item.exitCode
      })
      expect(fault).not.toBeNull()
      expect(fault?.category).toBe('tool_contract_error')
      expect(fault?.severity).toBe('p1')
      expect(fault?.errorCode).toBe(item.code)
    }
  })

  it('preserves business CLI errorCode unchanged while suppressing auto P1 alert for Zhilian CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE and still reporting PLATFORM_REJECTED', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_cli_zhilian' }), { status: 200 })
    })

    let scenario: 'student_skip' | 'nested_details_skip' | 'platform_rejected' = 'student_skip'
    const cliExecutor = vi.fn(async () => {
      if (scenario === 'student_skip') {
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            platform: 'zhilian',
            command: 'greet',
            data: null,
            error: {
              code: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
              message: '智联命令执行失败（CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE）'
            },
            retryPolicy: 'never'
          }),
          stderr: ''
        }
      }
      if (scenario === 'nested_details_skip') {
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            platform: 'zhilian',
            command: 'greet',
            data: null,
            error: {
              code: 'ACTION_BLOCKED',
              message: '前置校验未通过',
              details: { code: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE' }
            },
            retryPolicy: 'never'
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          status: 'blocked',
          platform: 'zhilian',
          command: 'greet',
          data: { outcome: 'platform-rejected' },
          error: {
            code: 'PLATFORM_REJECTED',
            message: '平台拒绝了本次沟通请求（未发送成功，账号锁已释放）'
          },
          retryPolicy: 'never'
        }),
        stderr: ''
      }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      fetchImpl: fetchMock as unknown as typeof fetch,
      cliExecutor,
      incidentReporterOptions: {
        ticketsFilePath: sb.ticketsPath
      }
    })

    try {
      // 1. Expected business skip: business result still exposes exact errorCode, 0 auto-incidents sent
      scenario = 'student_skip'
      const skipRes = await host.cliRunner.channelWhoami('zhilian')
      expect(skipRes.ok).toBe(false)
      expect(skipRes.errorCode).toBe('CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE')
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(0)

      // 2. Nested details.code skip: also suppressed from auto P1 alert
      scenario = 'nested_details_skip'
      const nestedRes = await host.cliRunner.channelWhoami('zhilian')
      expect(nestedRes.ok).toBe(false)
      expect(nestedRes.errorCode).toBe('ACTION_BLOCKED')
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(0)

      // 3. Intentionally-retained boundary code PLATFORM_REJECTED -> still triggers P1 tool_contract_error
      scenario = 'platform_rejected'
      const rejectedRes = await host.cliRunner.channelWhoami('zhilian')
      expect(rejectedRes.ok).toBe(false)
      expect(rejectedRes.errorCode).toBe('PLATFORM_REJECTED')
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('tool_contract_error')
      expect(posted[0].severity).toBe('p1')
      expect(posted[0].platform).toBe('zhilian')
      expect(posted[0].errorCode).toBe('PLATFORM_REJECTED')
    } finally {
      host.dispose()
    }
  })

  it('Trigger 2 tickets.json watcher suppresses expected business-skip tickets while still alerting on genuine network/contract failures', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    let nowMs = Date.parse('2026-12-11T08:00:00Z')

    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_tkt_skip' }), { status: 200 })
    })

    const reporter = new IncidentReporter({
      configStore: sb.configStore,
      workbenchDir: sb.workbenchDir,
      platformStateRoot: sb.stateRoot,
      ticketsFilePath: sb.ticketsPath,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => nowMs
    })

    try {
      await reporter.initializeBaseline()
      nowMs += 5_000
      await fs.writeFile(
        sb.ticketsPath,
        JSON.stringify({
          version: 1,
          tickets: [
            {
              id: 'tkt_zhilian_student',
              updatedAt: nowMs,
              ended: true,
              error: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE: 在校生候选人跳过'
            },
            {
              id: 'tkt_boss_dup',
              updatedAt: nowMs,
              ended: true,
              error: {
                code: 'BATCH_ACTION_BLOCKED',
                message: '已拦截',
                details: { reason: 'candidate-already-contacted-in-primary-ledger' }
              }
            },
            {
              id: 'tkt_real_dns',
              updatedAt: nowMs,
              ended: true,
              error: 'Connection error.: getaddrinfo ENOTFOUND open.bigmodel.cn'
            }
          ]
        })
      )
      const futureTime = new Date(Date.now() + 2_000)
      await fs.utimes(sb.ticketsPath, futureTime, futureTime)

      await reporter.scanOnce()
      expect(posted).toHaveLength(1)
      expect(posted[0].category).toBe('bot_task_failed')
      expect(posted[0].errorCode).toBe('ENOTFOUND')
    } finally {
      reporter.dispose()
    }
  })
})

describe('Item #215: IncidentReporter transport error diagnostics and non-suppression', () => {
  it('never suppresses transport/network/timeout faults across all 4 platforms and enriches summary + cliErrorContext without leaking PII', () => {
    const faultCases: Array<{
      platform: 'liepin' | 'boss' | 'zhilian' | '51job'
      errorCode: string
      transportCategory: string
      causeCode?: string
      errorName?: string
      endpoint: string
      elapsedMs: number
      timeoutMs: number
      stage: string
      expectedTag: string
    }> = [
      {
        platform: 'liepin',
        errorCode: 'LIEPIN_TRANSPORT_FAILED',
        transportCategory: 'dns',
        causeCode: 'ENOTFOUND',
        endpoint:
          'https://api-h.liepin.com/api/com.liepin.r.user/whoami?lt_auth=secret123&phone=13812345678',
        elapsedMs: 1240,
        timeoutMs: 15000,
        stage: 'whoami',
        expectedTag: 'dns/ENOTFOUND, endpoint=api/com.liepin.r.user/whoami, 1240ms/15000ms, stage=whoami'
      },
      {
        platform: '51job',
        errorCode: 'FIFTYONEJOB_NETWORK_FAILED',
        transportCategory: 'timeout',
        errorName: 'TimeoutError',
        endpoint: 'https://ehire.51job.com/api/user/whoami?token=abc',
        elapsedMs: 15002,
        timeoutMs: 15000,
        stage: 'whoami',
        expectedTag: 'timeout/TimeoutError, endpoint=api/user/whoami, 15002ms/15000ms, stage=whoami'
      },
      {
        platform: 'boss',
        errorCode: 'NETWORK_ERROR',
        transportCategory: 'proxy',
        causeCode: 'ECONNREFUSED',
        endpoint: 'https://www.zhipin.com/wapi/zpuser/wap/getUserInfo.json',
        elapsedMs: 120,
        timeoutMs: 15000,
        stage: 'api_request',
        expectedTag: 'proxy/ECONNREFUSED, endpoint=wapi/zpuser/wap/getUserInfo.json, 120ms/15000ms, stage=api_request'
      },
      {
        platform: 'zhilian',
        errorCode: 'CLI_TIMEOUT',
        transportCategory: 'timeout',
        causeCode: 'CLI_TIMEOUT',
        endpoint: '',
        elapsedMs: 75001,
        timeoutMs: 75000,
        stage: 'subprocess',
        expectedTag: 'timeout/CLI_TIMEOUT, 75001ms/75000ms, stage=subprocess'
      }
    ]

    for (const tc of faultCases) {
      // Even if details/message contain benign keywords (e.g. NOT_FOUND / 404), explicit transport faults MUST NOT be suppressed
      const res = classifyToolOrCliFault({
        platform: tc.platform,
        subcommand: 'whoami',
        errorCode: tc.errorCode,
        errorMessage: '网络异常（非 404/NOT_FOUND，Bearer secret_token_value 13800138000）',
        exitCode: 3,
        details: { code: 'NOT_FOUND' },
        errorMeta: {
          transportCategory: tc.transportCategory,
          ...(tc.causeCode ? { causeCode: tc.causeCode } : {}),
          ...(tc.errorName ? { errorName: tc.errorName } : {}),
          ...(tc.endpoint ? { endpoint: tc.endpoint } : {}),
          elapsedMs: tc.elapsedMs,
          timeoutMs: tc.timeoutMs,
          stage: tc.stage
        }
      })

      expect(res).not.toBeNull()
      expect(res?.shouldReport).toBe(true)
      expect(res?.severity).toBe('p1')
      expect(res?.category).toBe('tool_contract_error')
      expect(res?.errorCode).toBe(tc.errorCode)
      expect(res?.summary).toContain(`[${tc.expectedTag}]`)
      expect(res?.summary).not.toContain('secret123')
      expect(res?.summary).not.toContain('secret_token_value')
      expect(res?.summary).not.toContain('13800138000')
      expect(res?.cliErrorContext).toMatchObject({
        subcommand: 'whoami',
        transportCategory: tc.transportCategory,
        elapsedMs: tc.elapsedMs,
        timeoutMs: tc.timeoutMs,
        stage: tc.stage
      })
    }
  })

  it('propagates sanitized transport cliErrorContext end-to-end from NodeCliRunner through IncidentReporter webhook POST', async () => {
    const sb = await makeTempSandbox()
    await writeRelayEnv(sb.workbenchDir)
    const posted: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: true, incidentId: 'inc_transport_215' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as unknown as typeof globalThis.fetch

    const host = createRecruitingHostPlugin({
      hrWorkspace: sb.hrWorkspace,
      platformStateRoot: sb.stateRoot,
      liepinSessionPath: path.join(sb.stateRoot, 'liepin-operations', 'session.json'),
      fetchImpl: fetchMock,
      cliExecutor: async () => ({
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          error: {
            code: 'LIEPIN_TRANSPORT_FAILED',
            message: '猎聘 whoami 传输失败',
            details: {
              transportCategory: 'dns',
              causeCode: 'ENOTFOUND',
              endpoint: 'https://api-h.liepin.com/api/com.liepin.r.user/whoami?cookie=abc',
              elapsedMs: 850,
              timeoutMs: 15000,
              stage: 'whoami'
            }
          }
        }),
        stderr: ''
      }),
      incidentReporterOptions: {
        workbenchDir: sb.workbenchDir,
        ticketsFilePath: sb.ticketsPath,
        pollIntervalMs: 0,
        cooldownMs: 30 * 60_000
      }
    })

    try {
      await host.cliRunner.whoami()
      await new Promise((r) => setTimeout(r, 40))
      expect(posted).toHaveLength(1)
      expect(posted[0].severity).toBe('p1')
      expect(posted[0].errorCode).toBe('LIEPIN_TRANSPORT_FAILED')
      expect(String(posted[0].summary)).toContain(
        '[dns/ENOTFOUND, endpoint=api/com.liepin.r.user/whoami, 850ms/15000ms, stage=whoami]'
      )
      expect(JSON.stringify(posted[0])).not.toContain('cookie=abc')
      expect(
        (posted[0].diagnostics as { cliErrorContext?: Record<string, unknown> })?.cliErrorContext
      ).toEqual({
        subcommand: 'whoami',
        endpoint: 'api/com.liepin.r.user/whoami',
        transportCategory: 'dns',
        causeCode: 'ENOTFOUND',
        elapsedMs: 850,
        timeoutMs: 15000,
        stage: 'whoami'
      })
    } finally {
      host.dispose()
    }
  })
})

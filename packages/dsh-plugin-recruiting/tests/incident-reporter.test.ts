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

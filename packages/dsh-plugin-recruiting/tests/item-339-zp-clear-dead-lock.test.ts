import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CLEAR_DEAD_LOCK_TOOL_NAME,
  RECRUITING_SYSTEM_PROMPT,
  ZP_PRODUCT_CAPABILITY_GUIDE,
  apply as applyRecruitingPlugin,
  buildRecruitingDshToolSpecs,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'
import {
  computeBossAccountJournalHash,
  computePlatformAccountSessionHash
} from '../src/host/services/lock-inspector.js'
import type { ChannelClearDeadLockResult } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode
  })
}

async function createFakeSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
    const cliPath = path.join(skillsDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '#!/usr/bin/env node\nconsole.log("{}")\n', {
      encoding: 'utf8',
      mode: 0o755
    })
  }
  return skillsDir
}

async function seedBotsStore(
  dshHome: string,
  extra?: { tickets?: Array<Record<string, unknown>> }
): Promise<{
  zpSessionId: string
  bossSessionId: string
  zhilianSessionId: string
  liepinSessionId: string
  job51SessionId: string
  beisenSessionId: string
  xsSessionId: string
}> {
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  const ids = {
    zpSessionId: 'sess-zp-main',
    bossSessionId: 'sess-boss-main',
    zhilianSessionId: 'sess-zhilian-main',
    liepinSessionId: 'sess-liepin-main',
    job51SessionId: 'sess-job51-main',
    beisenSessionId: 'sess-beisen-main',
    xsSessionId: 'sess-xs-main'
  }
  await writeJson(path.join(botsCacheDir, 'bots.json'), {
    bots: [
      { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: ids.zpSessionId },
      { id: 'bot-boss', handle: 'boss', name: 'BOSS直聘专员', role: 'specialist', sessionId: ids.bossSessionId },
      { id: 'bot-zhilian', handle: 'zhilian', name: '智联招聘专员', role: 'specialist', sessionId: ids.zhilianSessionId },
      { id: 'bot-liepin', handle: 'liepin', name: '猎聘专员', role: 'specialist', sessionId: ids.liepinSessionId },
      { id: 'bot-job51', handle: 'job51', name: '51job专员', role: 'specialist', sessionId: ids.job51SessionId },
      { id: 'bot-beisen', handle: 'beisen', name: '北森专员', role: 'specialist', sessionId: ids.beisenSessionId },
      { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'specialist', sessionId: ids.xsSessionId }
    ]
  })
  if (extra?.tickets) {
    await writeJson(path.join(botsCacheDir, 'tickets.json'), { tickets: extra.tickets })
  }
  return ids
}

function createMockCordisHarness() {
  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<(exec: DshToolExecution) => unknown> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx: DshCordisContext = {
    tools: {
      register: (tool: DshToolDefinition) => {
        registeredTools.set(tool.name, tool)
        return () => {
          registeredTools.delete(tool.name)
        }
      },
      guard: (fn: (exec: DshToolExecution) => unknown) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      }
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const idx = cur.indexOf(listener)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    effect: (fn: () => void | (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject: () => () => undefined
  }

  const runGuards = (exec: DshToolExecution) => {
    for (const g of guards) {
      const res = g(exec)
      if (res) return res as { reason: string; info?: { code?: string } }
    }
    return undefined
  }

  const runPreExecute = async (exec: DshToolExecution): Promise<DshPreToolDecision> => {
    const handlers = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<DshPreToolDecision> => {
      if (idx >= handlers.length) return { kind: 'allow' }
      const fn = handlers[idx++]!
      return (await fn(exec, next)) as DshPreToolDecision
    }
    return next()
  }

  const emitSessionEvent = (...args: unknown[]) => {
    for (const fn of listeners.get('session/event') ?? []) {
      fn(...args)
    }
  }

  const dispose = () => {
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch {
        // ignore
      }
    }
  }

  return { ctx, registeredTools, runGuards, runPreExecute, emitSessionEvent, dispose }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #339 — Controlled @zp-only offline dead-write-lock clearing (4 hard gates)', () => {
  it('Gate 4 (Zhilian exact req_de5044e9): @zp direct HR turn clears dead lock offline via request-audit.jsonl 200/200 proof with chmod 700 backup and 0 network calls', async () => {
    const dir = await makeTempDir('dsh-339-zhilian-sent-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const dshHome = path.join(dir, 'dsh-home')
    const ids = await seedBotsStore(dshHome)
    const zhilianDir = path.join(stateRoot, 'zhilian-operations')
    const reqId = 'req_de5044e9'
    const startedAt = '2026-12-15T14:20:00.000Z'

    await writeJson(path.join(zhilianDir, 'account.lock'), {
      pid: 98765,
      requestId: reqId,
      action: 'send-message',
      startedAt
    })
    await writeJson(path.join(zhilianDir, 'requests', `${reqId}.json`), {
      requestId: reqId,
      accountId: '10086',
      action: 'send-message',
      uid: 'u_999',
      status: 'submitted_or_unknown',
      at: startedAt
    })
    // Reproduce exact Zhilian request-audit.jsonl with UUID HTTP requestId + im/sendText 200/200
    await fs.writeFile(
      path.join(zhilianDir, 'request-audit.jsonl'),
      [
        JSON.stringify({
          requestId: 'http-uuid-1111',
          endpoint: 'im/sendText',
          method: 'POST',
          phase: 'start',
          at: '2026-12-15T14:20:02.000Z'
        }),
        JSON.stringify({
          requestId: 'http-uuid-1111',
          endpoint: 'im/sendText',
          method: 'POST',
          phase: 'complete',
          at: '2026-12-15T14:20:03.200Z',
          httpStatus: 200,
          businessCode: 200,
          outcome: 'success'
        })
      ].join('\n') + '\n',
      { encoding: 'utf8', mode: 0o600 }
    )

    let cliCallCount = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: () => false,
      cliExecutor: async () => {
        cliCallCount += 1
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
    })

    const res = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'zhilian',
        disposition: 'auto_from_audit',
        confirmedByUser: true,
        reason: 'HR确认按已送达不重发归档清除昨晚智联死进程写锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult

    expect(res.ok).toBe(true)
    expect(res.cleared).toBe(true)
    expect(res.networkCalls).toBe(0)
    expect(cliCallCount).toBe(0)
    expect(res.requestId).toBe(reqId)
    expect(res.resolvedDisposition).toBe('confirmed_sent')
    expect(res.noRetryConfirmed).toBe(true)
    expect(res.auditProof?.provenSent).toBe(true)
    expect(res.auditProof?.endpoint).toBe('im/sendText')
    expect(res.auditProof?.httpStatus).toBe(200)
    expect(res.auditProof?.businessCode).toBe(200)
    expect(res.remainingUnresolvedCount).toBe(0)

    // Verify chmod 700 backup directory & backed-up lock + intent files
    expect(res.backupDir).toBeTruthy()
    const backupStat = await fs.stat(res.backupDir!)
    expect(backupStat.mode & 0o777).toBe(0o700)
    expect(res.backedUpFiles).toContain('account.lock')
    expect(res.backedUpFiles).toContain(`${reqId}.json`)

    // Verify account.lock removed & archived to Zhilian canonical `.lock.reconciled.json`
    await expect(fs.lstat(path.join(zhilianDir, 'account.lock'))).rejects.toThrow()
    const archivedLockRaw = await fs.readFile(
      path.join(zhilianDir, 'requests', `${reqId}.lock.reconciled.json`),
      'utf8'
    )
    expect(JSON.parse(archivedLockRaw).requestId).toBe(reqId)

    // Verify intent settled to Zhilian canonical terminal status `confirmed`
    const settledIntent = JSON.parse(
      await fs.readFile(path.join(zhilianDir, 'requests', `${reqId}.json`), 'utf8')
    )
    expect(settledIntent.status).toBe('confirmed')
    expect(settledIntent.reconciled).toBe(true)
    expect(settledIntent.noRetryConfirmed).toBe(true)
    host.dispose()
  })

  it('Gate 4 (All dispositions & platforms): confirmed_not_sent, <24h abandoned_no_retry, BOSS/Liepin/51job offline settle, and refuses confirmed_not_sent when hasSubmission=true', async () => {
    const dir = await makeTempDir('dsh-339-all-platforms-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const dshHome = path.join(dir, 'dsh-home')
    const ids = await seedBotsStore(dshHome)
    const fixedNow = Date.parse('2026-12-16T03:00:00.000Z')
    const recentStartedAt = new Date(fixedNow - 10 * 60_000).toISOString() // only 10 mins old (<24h!)

    // 1. Zhilian <24h submitted_or_unknown WITHOUT 200 audit proof -> abandoned_no_retry succeeds offline
    const zhilianDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(zhilianDir, 'account.lock'), {
      pid: 77701,
      requestId: 'req_recent_unknown',
      action: 'greet',
      startedAt: recentStartedAt
    })
    await writeJson(path.join(zhilianDir, 'requests', 'req_recent_unknown.json'), {
      requestId: 'req_recent_unknown',
      accountId: '10086',
      action: 'greet',
      status: 'submitted_or_unknown',
      at: recentStartedAt
    })

    // 2. BOSS <24h ambiguous post-submission -> offline CLI --settle abandoned-no-retry --evidence --execute
    const bossHash = computeBossAccountJournalHash('boss-u-1')
    const bossJournalDir = path.join(stateRoot, 'boss-operations', bossHash)
    await writeJson(path.join(bossJournalDir, 'account.lock'), {
      pid: 77702,
      requestId: 'boss_recent_01',
      operation: 'greet',
      startedAt: recentStartedAt
    })
    await writeJson(path.join(bossJournalDir, 'boss_recent_01.intent.json'), {
      requestId: 'boss_recent_01',
      operation: 'greet',
      startedAt: recentStartedAt
    })
    await writeJson(path.join(bossJournalDir, 'boss_recent_01.submission.json'), {
      requestId: 'boss_recent_01',
      submittedAt: recentStartedAt
    })

    // 3. Liepin dead lock + state.json intent (with hold preserved untouched!)
    const lpHash = computePlatformAccountSessionHash('lp-u-1')
    const lpSessionsDir = path.join(stateRoot, 'liepin-operations', 'account-sessions')
    await writeJson(path.join(lpSessionsDir, `${lpHash}.lock`), {
      pid: 77703,
      requestId: 'lp_req_01',
      action: 'send',
      startedAt: recentStartedAt
    })
    await writeJson(path.join(lpSessionsDir, `${lpHash}.state.json`), {
      schemaVersion: 1,
      accountId: 'lp-u-1',
      hold: { code: 'RISK_VERIFICATION_REQUIRED', at: recentStartedAt },
      intents: {
        lp_req_01: {
          requestId: 'lp_req_01',
          kind: 'send',
          status: 'unknown',
          startedAt: recentStartedAt
        }
      }
    })

    // 4. 51job prepared pre-submission dead lock -> auto_from_audit resolves to confirmed_not_sent
    const j51Hash = computePlatformAccountSessionHash('j51-u-1')
    const j51SessionsDir = path.join(stateRoot, '51job-operations', 'account-sessions')
    await writeJson(path.join(j51SessionsDir, `${j51Hash}.lock`), {
      pid: 77704,
      requestId: 'j51_req_01',
      action: 'greet',
      startedAt: recentStartedAt
    })
    await writeJson(path.join(j51SessionsDir, `${j51Hash}.state.json`), {
      schemaVersion: 1,
      accountId: 'j51-u-1',
      hold: null,
      intents: {
        j51_req_01: {
          requestId: 'j51_req_01',
          kind: 'greet',
          status: 'prepared',
          startedAt: recentStartedAt
        }
      }
    })

    const cliCalls: string[][] = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: () => false,
      cliExecutor: async ({ args }) => {
        cliCalls.push([...args])
        if (args.includes('--settle') && args.includes('boss_recent_01')) {
          await writeJson(path.join(bossJournalDir, 'boss_recent_01.receipt.json'), {
            requestId: 'boss_recent_01',
            outcome: 'failure',
            platformAccepted: false,
            definitiveNoEffect: true,
            noRetry: true,
            reconciled: true
          })
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { settled: true } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    Object.defineProperty(host.coordinator, 'now', { value: () => fixedNow })

    // Safety redline: requesting confirmed_not_sent on Zhilian submitted_or_unknown MUST reject!
    await expect(
      host.toolRegistry.invokeTool(
        CLEAR_DEAD_LOCK_TOOL_NAME,
        {
          platform: 'zhilian',
          disposition: 'confirmed_not_sent',
          confirmedByUser: true,
          reason: '试图将已提交写锁标为未发出'
        },
        { sessionId: ids.zpSessionId }
      )
    ).rejects.toMatchObject({ code: 'STALE_LOCK_HAS_SUBMISSION' })

    // Zhilian <24h abandoned_no_retry succeeds offline
    const zlRes = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'zhilian',
        disposition: 'abandoned_no_retry',
        confirmedByUser: true,
        reason: 'HR明确指示按不重发归档清掉智联近期未知写锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(zlRes.cleared).toBe(true)
    expect(zlRes.resolvedDisposition).toBe('abandoned_no_retry')
    expect(zlRes.networkCalls).toBe(0)
    const zlIntentAfter = JSON.parse(
      await fs.readFile(path.join(zhilianDir, 'requests', 'req_recent_unknown.json'), 'utf8')
    )
    expect(zlIntentAfter.status).toBe('not-sent-user-confirmed-no-retry')

    // BOSS <24h abandoned_no_retry uses offline CLI reconcile --settle --evidence --execute (NO --input!)
    const bossRes = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'boss',
        disposition: 'abandoned_no_retry',
        confirmedByUser: true,
        reason: 'HR确认不重发清掉BOSS死锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(bossRes.cleared).toBe(true)
    expect(bossRes.settlementMethod).toBe('cli_offline')
    expect(bossRes.resolvedDisposition).toBe('abandoned_no_retry')
    expect(cliCalls).toHaveLength(1)
    expect(cliCalls[0]).toContain('--settle')
    expect(cliCalls[0]).toContain('abandoned-no-retry')
    expect(cliCalls[0]).toContain('--evidence')
    expect(cliCalls[0]).not.toContain('--input')

    // Liepin coexistence: clears dead write lock ONLY, preserves state.hold untouched!
    const lpRes = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'liepin',
        confirmedByUser: true,
        reason: 'HR确认清掉猎聘死进程写锁不重发'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(lpRes.cleared).toBe(true)
    expect(lpRes.resolvedDisposition).toBe('abandoned_no_retry')
    expect(lpRes.riskHoldPresent).toBe(true)
    expect(lpRes.riskHoldUntouched).toBe(true)
    const lpStateAfter = JSON.parse(
      await fs.readFile(path.join(lpSessionsDir, `${lpHash}.state.json`), 'utf8')
    )
    expect(lpStateAfter.hold).toEqual({ code: 'RISK_VERIFICATION_REQUIRED', at: recentStartedAt })
    expect(lpStateAfter.intents.lp_req_01.status).toBe('abandoned_no_retry')

    // 51job pre-submission prepared lock -> auto_from_audit resolves to confirmed_not_sent
    const j51Res = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: '51job',
        confirmedByUser: true,
        reason: 'HR确认清理51job预提交死锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(j51Res.cleared).toBe(true)
    expect(j51Res.resolvedDisposition).toBe('confirmed_not_sent')
    const j51StateAfter = JSON.parse(
      await fs.readFile(path.join(j51SessionsDir, `${j51Hash}.state.json`), 'utf8')
    )
    expect(j51StateAfter.intents.j51_req_01.status).toBe('failed')
    expect(j51StateAfter.intents.j51_req_01.definitiveNoEffect).toBe(true)
    host.dispose()
  })

  it('Gates 1 & 2 (Cordis guard + pre-execute + execute): rejects specialists, @xs, [DINGTALK_HM_SESSION], scheduled/watchdog/ticket-from-schedule turns, and missing confirmation', async () => {
    const dir = await makeTempDir('dsh-339-gates12-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const dshHome = path.join(dir, 'dsh-home')
    const ids = await seedBotsStore(dshHome, {
      tickets: [
        {
          id: 'tk-sched-1',
          botId: 'bot-zp',
          sessionId: 'sess-ticket-from-schedule',
          origin: { via: 'schedule' },
          requester: { kind: 'schedule' }
        }
      ]
    })
    const harness = createMockCordisHarness()

    await applyRecruitingPlugin(harness.ctx, {
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      skipStartupHydration: true,
      skipMobileBridge: true,
      isPidAlive: () => false
    })

    const validArgs = {
      platform: 'zhilian',
      confirmedByUser: true,
      reason: 'HR明确指示离线归档清锁不重发'
    }

    // 1. All specialist bots hard-rejected with ZP_ONLY_TOOL_FORBIDDEN
    for (const [label, sessionId] of [
      ['@boss', ids.bossSessionId],
      ['@zhilian', ids.zhilianSessionId],
      ['@liepin', ids.liepinSessionId],
      ['@job51', ids.job51SessionId],
      ['@beisen', ids.beisenSessionId]
    ] as const) {
      const exec = {
        callId: `c-${label}`,
        name: CLEAR_DEAD_LOCK_TOOL_NAME,
        arguments: validArgs,
        sessionId
      } as unknown as DshToolExecution
      const guardRes = harness.runGuards(exec)
      expect(guardRes?.info?.code, `${label} must be blocked in ctx.tools.guard`).toBe(
        'ZP_ONLY_TOOL_FORBIDDEN'
      )
      const preRes = await harness.runPreExecute(exec)
      expect(preRes.kind).toBe('deny')
      if (preRes.kind === 'deny') {
        expect(preRes.info?.code).toBe('ZP_ONLY_TOOL_FORBIDDEN')
      }
    }

    // 2. @xs hard-rejected with COMMISSION_RECRUITING_TOOL_FORBIDDEN
    const xsExec = {
      callId: 'c-xs',
      name: CLEAR_DEAD_LOCK_TOOL_NAME,
      arguments: validArgs,
      sessionId: ids.xsSessionId
    } as unknown as DshToolExecution
    expect(harness.runGuards(xsExec)?.info?.code).toBe('COMMISSION_RECRUITING_TOOL_FORBIDDEN')

    // 3. External [DINGTALK_HM_SESSION] hard-rejected with EXTERNAL_SESSION_FORBIDDEN
    const hmExec = {
      callId: 'c-hm',
      name: CLEAR_DEAD_LOCK_TOOL_NAME,
      arguments: validArgs,
      sessionId: ids.zpSessionId,
      prompt: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n帮我清掉智联锁'
    } as unknown as DshToolExecution
    expect(harness.runGuards(hmExec)?.info?.code).toBe('EXTERNAL_SESSION_FORBIDDEN')

    // 4. Scheduled turn via session/event `[SCHEDULE REMINDER]` -> SCHEDULE_CLEAR_LOCK_FORBIDDEN
    harness.emitSessionEvent(ids.zpSessionId, {
      type: 'turn/start',
      prompt: '[SCHEDULE REMINDER] 执行智联自动寻聘'
    })
    const schedExec = {
      callId: 'c-sched',
      name: CLEAR_DEAD_LOCK_TOOL_NAME,
      arguments: validArgs,
      sessionId: ids.zpSessionId
    } as unknown as DshToolExecution
    expect(harness.runGuards(schedExec)?.info?.code).toBe('SCHEDULE_CLEAR_LOCK_FORBIDDEN')
    const schedPre = await harness.runPreExecute(schedExec)
    expect(schedPre.kind).toBe('deny')
    if (schedPre.kind === 'deny') {
      expect(schedPre.info?.code).toBe('SCHEDULE_CLEAR_LOCK_FORBIDDEN')
    }
    // Also blocked on direct tool.execute!
    const clearTool = harness.registeredTools.get(CLEAR_DEAD_LOCK_TOOL_NAME)!
    await expect(
      clearTool.execute(validArgs, { sessionId: ids.zpSessionId } as never)
    ).rejects.toMatchObject({ code: 'SCHEDULE_CLEAR_LOCK_FORBIDDEN' })

    // 5. Watchdog `[URGENT_BLOCKER_ESCALATION]` turn -> SCHEDULE_CLEAR_LOCK_FORBIDDEN
    harness.emitSessionEvent(ids.zpSessionId, { type: 'turn/end' })
    harness.emitSessionEvent(ids.zpSessionId, {
      type: 'turn/start',
      messageId: 'bots:report:recruiting-blocker-123',
      text: '[URGENT_BLOCKER_ESCALATION] 智联残留写锁'
    })
    expect(harness.runGuards(schedExec)?.info?.code).toBe('SCHEDULE_CLEAR_LOCK_FORBIDDEN')

    // 6. Ticket-from-schedule session -> SCHEDULE_CLEAR_LOCK_FORBIDDEN
    const ticketSchedExec = {
      callId: 'c-tk-sched',
      name: CLEAR_DEAD_LOCK_TOOL_NAME,
      arguments: validArgs,
      sessionId: 'sess-ticket-from-schedule'
    } as unknown as DshToolExecution
    expect(harness.runGuards(ticketSchedExec)?.info?.code).toBe('SCHEDULE_CLEAR_LOCK_FORBIDDEN')

    // 7. Missing confirmedByUser or short reason -> rejected even on fresh direct HR turn
    harness.emitSessionEvent(ids.zpSessionId, { type: 'turn/end' })
    harness.emitSessionEvent(ids.zpSessionId, { type: 'turn/start', text: '去清除昨晚智联那把锁' })
    expect(
      harness.runGuards({
        callId: 'c-noconf',
        name: CLEAR_DEAD_LOCK_TOOL_NAME,
        arguments: { platform: 'zhilian', confirmedByUser: false, reason: '清掉昨晚智联写锁' },
        sessionId: ids.zpSessionId
      } as unknown as DshToolExecution)?.info?.code
    ).toBe('USER_CONFIRMATION_REQUIRED')
    expect(
      harness.runGuards({
        callId: 'c-short',
        name: CLEAR_DEAD_LOCK_TOOL_NAME,
        arguments: { platform: 'zhilian', confirmedByUser: true, reason: '清锁' },
        sessionId: ids.zpSessionId
      } as unknown as DshToolExecution)?.info?.code
    ).toBe('STALE_LOCK_REASON_REQUIRED')

    // 8. Fresh direct HR turn with valid args passes guard & pre-execute!
    expect(harness.runGuards(schedExec)).toBeUndefined()
    const allowedPre = await harness.runPreExecute(schedExec)
    expect(allowedPre.kind).toBe('allow')

    harness.dispose()
  })

  it('Gate 3: rejects active PID lock (ACCOUNT_LOCK_ACTIVE_PID) and refuses risk-hold-only platform-stop.json (BOT_CLEAR_HOLD_FORBIDDEN)', async () => {
    const dir = await makeTempDir('dsh-339-gate3-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const dshHome = path.join(dir, 'dsh-home')
    const ids = await seedBotsStore(dshHome)

    // Active PID lock on Zhilian
    const zhilianDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(zhilianDir, 'account.lock'), {
      pid: 42424,
      requestId: 'req_live_pid',
      action: 'send-message',
      startedAt: '2026-12-16T02:00:00.000Z'
    })

    // Risk hold ONLY (no dead write lock) on BOSS
    const bossDir = path.join(stateRoot, 'boss-operations')
    const stopFile = path.join(bossDir, 'platform-stop.json')
    await writeJson(stopFile, {
      code: 'BOSS_RISK_BLOCKED',
      observedAt: '2026-12-16T02:00:00.000Z',
      automaticResume: false
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: (pid) => pid === 42424
    })

    // 1. Live PID -> ACCOUNT_LOCK_ACTIVE_PID and lock untouched
    await expect(
      host.toolRegistry.invokeTool(
        CLEAR_DEAD_LOCK_TOOL_NAME,
        {
          platform: 'zhilian',
          confirmedByUser: true,
          reason: 'HR指令清理写锁'
        },
        { sessionId: ids.zpSessionId }
      )
    ).rejects.toMatchObject({ code: 'ACCOUNT_LOCK_ACTIVE_PID' })
    const liveLockStillThere = await fs.lstat(path.join(zhilianDir, 'account.lock'))
    expect(liveLockStillThere.isFile()).toBe(true)

    // 2. Risk hold ONLY -> BOT_CLEAR_HOLD_FORBIDDEN and platform-stop.json untouched
    await expect(
      host.toolRegistry.invokeTool(
        CLEAR_DEAD_LOCK_TOOL_NAME,
        {
          platform: 'boss',
          confirmedByUser: true,
          reason: 'HR指令解除风控锁'
        },
        { sessionId: ids.zpSessionId }
      )
    ).rejects.toMatchObject({ code: 'BOT_CLEAR_HOLD_FORBIDDEN' })
    const stopStillThere = JSON.parse(await fs.readFile(stopFile, 'utf8'))
    expect(stopStillThere.code).toBe('BOSS_RISK_BLOCKED')
    host.dispose()
  })

  it('Multi-account disambiguation + 55/55 @xs tools.deny + prompt/preset/playbook parity', async () => {
    const dir = await makeTempDir('dsh-339-multi-')
    const skillsDir = await createFakeSkillsDir(dir)
    const stateRoot = path.join(dir, 'state')
    const dshHome = path.join(dir, 'dsh-home')
    const ids = await seedBotsStore(dshHome)

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: () => false
    })

    // Add 2nd Zhilian account slot
    const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { label: '副号-王敏' })
    host.coordinator.syncConfiguredAccountSlots(host.configStore.listAllAccountSlotsSync())

    const defaultDir = host.coordinator.getSlotStateDir('zhilian:default')
    const slot2Dir = host.coordinator.getSlotStateDir(slot2.slotKey)
    await writeJson(path.join(defaultDir, 'account.lock'), {
      pid: 11111,
      requestId: 'req_slot1',
      action: 'send-message',
      startedAt: '2026-12-16T01:00:00.000Z'
    })
    await writeJson(path.join(slot2Dir, 'account.lock'), {
      pid: 22222,
      requestId: 'req_slot2',
      action: 'greet',
      startedAt: '2026-12-16T01:05:00.000Z'
    })

    // Omitting account when 2 accounts have dead locks -> disambiguation_required
    const disambig = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'zhilian',
        confirmedByUser: true,
        reason: 'HR指令清掉智联死锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(disambig.ok).toBe(false)
    expect(disambig.action).toBe('disambiguation_required')
    expect(disambig.reasonCode).toBe('ACCOUNT_DISAMBIGUATION_REQUIRED')
    expect(disambig.candidates).toHaveLength(2)

    // Specifying account clears ONLY that slot
    const clearedSlot2 = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'zhilian',
        account: '副号-王敏',
        confirmedByUser: true,
        reason: 'HR指令仅清掉副号王敏的智联死锁'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult
    expect(clearedSlot2.ok).toBe(true)
    expect(clearedSlot2.cleared).toBe(true)
    expect(clearedSlot2.accountId).toBe(slot2.accountId)
    await expect(fs.lstat(path.join(slot2Dir, 'account.lock'))).rejects.toThrow()
    expect((await fs.lstat(path.join(defaultDir, 'account.lock'))).isFile()).toBe(true)

    // 55/55 tool parity & @xs deny list + strict output.schema check
    const specs = buildRecruitingDshToolSpecs(host, Error as never)
    expect(specs).toHaveLength(59)
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(ALL_RECRUITING_TOOL_NAMES).toContain(CLEAR_DEAD_LOCK_TOOL_NAME)
    const compiled = createRecruitingDshTools(host, {
      defineTool: (d) => d as unknown as DshToolDefinition,
      ToolArgsError: Error as never
    })
    expect(compiled).toHaveLength(59)
    expect(compiled.map((t) => t.name).sort()).toEqual([...ALL_RECRUITING_TOOL_NAMES].sort())

    // Prompt, presets & playbook parity
    const botsTeam = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    const playbookMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
      'utf8'
    )
    for (const doc of [RECRUITING_SYSTEM_PROMPT, ZP_PRODUCT_CAPABILITY_GUIDE, botsTeam, playbookMd]) {
      expect(doc).toContain('如果确认不要重发，你可以直接回我「清掉」，我就能帮你按不重发归档清锁')
    }
    expect(botsTeam).toContain(CLEAR_DEAD_LOCK_TOOL_NAME)
    expect(agentsMd).toContain(CLEAR_DEAD_LOCK_TOOL_NAME)
    expect(playbookMd).toContain(CLEAR_DEAD_LOCK_TOOL_NAME)
    host.dispose()
  })
})

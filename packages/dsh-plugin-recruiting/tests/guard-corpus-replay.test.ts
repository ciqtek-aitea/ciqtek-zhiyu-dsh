import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  apply as applyRecruitingPlugin,
  createFallbackDshToolsModule,
  extractDingTalkHmFromSessionEvent,
  extractDingTalkHmSessionInfo,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import {
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  evaluateChiefOfStaffToolGuard,
  evaluateRecruitingSpecialistShellHygieneGuard,
  inspectCurrentTurnFromSessionLog,
  isDirectHumanTicketReplyEvent,
  RECRUITING_INTERNAL_FILE_READ_FORBIDDEN_CODE,
  RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE,
  stripBotsSystemContextPrefix
} from '../src/host/guard-policy.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CORPUS_DIR = path.join(__dirname, 'fixtures', 'anonymized-dsh-corpus')

async function loadCorpusFixture<T>(filename: string): Promise<T> {
  const raw = await fs.readFile(path.join(CORPUS_DIR, filename), 'utf8')
  return JSON.parse(raw) as T
}

interface PanelRecoveryFixture {
  cases: Array<{
    id: string
    platform: 'boss' | 'zhilian'
    account: string
    botHandle: string
    rawUserTurnText: string
    userCommandQuote: string
    reason: string
  }>
}

interface ScheduleHistoryFixture {
  sessionEvents: Record<string, unknown>[]
  expectedHumanTurnText: string
  userCommandQuote: string
}

interface InternalDingTalkCitationFixture {
  nonExternalEvents: Array<Record<string, unknown> & { id: string }>
}

interface SpecialistTicketNaturalRecoveryFixture {
  cases: Array<{
    id: string
    platform: 'boss' | 'zhilian'
    botHandle: string
    event: Record<string, unknown>
    userCommandQuote: string
  }>
}

interface AutomatedAndRelayFixture {
  nonHumanTicketEvents: Array<{ id: string; event: Record<string, unknown> }>
  nonAuthorizingHrQuotes: Array<{ id: string; platform: 'boss' | 'zhilian'; text: string }>
}

interface ExternalDingTalk4ScenesFixture {
  scenes: Array<{
    id: string
    scene: string
    allowJobPromptSave: boolean
    envelopeText: string
  }>
  alwaysBlockedTools: string[]
  alwaysAllowedReadonlyTools: string[]
}

interface LocalFileBypassCorpusFixture {
  mustBlockRecruitingLocalInspectCases: Array<{
    id: string
    toolName: string
    args: Record<string, unknown>
  }>
  mustAllowRecruitingCases: Array<{
    id: string
    toolName: string
    args: Record<string, unknown>
  }>
  mustAllowNonRecruitingCases: Array<{
    id: string
    toolName: string
    args: Record<string, unknown>
  }>
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

type GuardReturn = ReturnType<Parameters<DshCordisContext['tools']['guard']>[0]>

async function createLiveGuardHarness(sessionId: string, initialLog: Record<string, unknown>[]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-guard-corpus-'))
  tempDirs.push(dir)

  const dshHome = path.join(dir, '.dsh')
  const hrWorkspace = path.join(dir, 'workbench')
  const botsDir = path.join(dshHome, 'cache', 'bots')
  await fs.mkdir(botsDir, { recursive: true })
  await fs.mkdir(hrWorkspace, { recursive: true })

  const promptStore = new JobPromptStore({ configStore: new ConfigStore({ hrWorkspace }) })
  await promptStore.upsert({
    jobTitle: '脱敏测试岗位',
    platform: 'all',
    prompt: '本科及以上，3年以上精密仪器硬件研发经验',
    calibrationStatus: 'calibrated',
    platformKeywords: { boss: ['硬件工程师'], zhilian: ['硬件工程师'] }
  })

  const botsJsonPath = path.join(botsDir, 'bots.json')
  await fs.writeFile(
    botsJsonPath,
    JSON.stringify(
      {
        version: 1,
        bots: [
          {
            id: 'bot-zp',
            handle: 'zp',
            name: '招聘总控',
            role: 'primary',
            sessionId
          }
        ]
      },
      null,
      2
    ),
    'utf8'
  )

  const session = {
    id: sessionId,
    title: '招聘总控',
    header: { id: sessionId, title: '招聘总控' },
    log: [...initialLog],
    data: { events: [...initialLog] }
  }
  const agent = {
    id: sessionId,
    handle: 'zp',
    session,
    ctx: {
      systemPrompt: {
        section: () => () => undefined
      }
    }
  }

  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<(exec: DshToolExecution) => GuardReturn> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx: DshCordisContext = {
    tools: {
      register: (tool) => {
        registeredTools.set(tool.name, tool)
        return () => registeredTools.delete(tool.name)
      },
      guard: (fn) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      }
    },
    agents: { list: () => [agent] } as unknown as DshCordisContext['agents'],
    on: (event, listener) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const idx = list.indexOf(listener)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    effect: (cb) => {
      const d = cb()
      if (typeof d === 'function') disposers.push(d)
      return () => d?.()
    },
    inject: (deps, cb) => {
      if (deps.includes('agents')) void cb(ctx)
    }
  }

  await applyRecruitingPlugin(ctx, {
    hrWorkspace,
    platformStateRoot: path.join(dir, 'state'),
    skipStartupHydration: true,
    skipMobileBridge: true,
    dshToolsModule: createFallbackDshToolsModule(),
    secretStoreOptions: { mode: 'memory' },
    commissionOptions: { homeDir: dir, dshHome },
    botVisibilityOptions: { botsJsonPath },
    accountBotOptions: { dshHome, botsJsonPath },
    cliExecutor: async () => ({
      stdout: '{}',
      stderr: '',
      exitCode: 0,
      signal: null,
      durationMs: 5
    })
  })

  const checkTool = async (
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<{ blocked: boolean; reason?: string }> => {
    const exec = {
      callId: `call-${name}`,
      name,
      arguments: args,
      signal: new AbortController().signal,
      sessionId,
      turnId: 1,
      agent
    } as unknown as DshToolExecution

    for (const g of guards) {
      const dec = g(exec)
      if (dec && typeof dec === 'object' && 'kind' in dec && dec.kind === 'deny') {
        return { blocked: true, reason: String((dec as { reason?: string }).reason ?? '') }
      }
      if (typeof dec === 'string' && dec) {
        return { blocked: true, reason: dec }
      }
    }

    const fns = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<DshPreToolDecision> => {
      const fn = fns[idx++]
      if (!fn) return { kind: 'allow' }
      return (await fn(exec, next)) as DshPreToolDecision
    }
    const pre = await next()
    if (pre && pre.kind === 'deny') {
      return { blocked: true, reason: pre.reason }
    }
    return { blocked: false }
  }

  return {
    session,
    checkTool,
    emitSessionEvent: async (ev: Record<string, unknown>) => {
      session.log.push(ev)
      session.data.events.push(ev)
      for (const fn of listeners.get('session/event') ?? []) {
        await fn(session, ev)
      }
    },
    dispose: () => {
      for (const d of disposers) d()
    }
  }
}

describe('Item #788 Guard Corpus Replay: Zero false-positives & zero false-allows across #342/#605/#703/#720 anonymized logs', () => {
  it('Corpus 01 (#605): strips [Panel] prefixes and authorizes genuine HR recovery commands with 0 false blocks', async () => {
    const fixture = await loadCorpusFixture<PanelRecoveryFixture>(
      '01-panel-prefix-hr-recovery.json'
    )
    expect(fixture.cases.length).toBeGreaterThanOrEqual(3)

    for (const c of fixture.cases) {
      const stripped = stripBotsSystemContextPrefix(c.rawUserTurnText)
      expect(stripped, c.id).toBe(c.userCommandQuote)

      const decision = evaluateChiefOfStaffToolGuard({
        toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
        args: {
          action: 'verify_and_recover',
          platform: c.platform,
          account: c.account,
          confirmedByUser: true,
          reason: c.reason,
          userCommandQuote: c.userCommandQuote
        },
        callerBotHandle: c.botHandle,
        callerDomain: 'recruiting',
        isDispatcherSession: true,
        isTicketSession: false,
        isDingTalkHmSession: false,
        isAutomatedTurn: false,
        currentUserTurnText: c.rawUserTurnText
      })
      expect(decision, c.id).toEqual({ allowed: true })
    }
  })

  it('Corpus 02 (#342): historical closed schedule turns and [SCHEDULE CHANGE] notices never poison a subsequent human turn', async () => {
    const fixture = await loadCorpusFixture<ScheduleHistoryFixture>(
      '02-schedule-change-history-then-human.json'
    )
    const inspected = inspectCurrentTurnFromSessionLog(fixture.sessionEvents)
    expect(inspected.hasOpenTurn).toBe(true)
    expect(inspected.automatedSource).toBeNull()
    expect(inspected.hasExplicitHumanCurrentTurn).toBe(true)
    expect(inspected.currentHumanTurnText).toBe(fixture.expectedHumanTurnText)

    const decision = evaluateChiefOfStaffToolGuard({
      toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
      args: {
        action: 'verify_and_recover',
        platform: 'boss',
        confirmedByUser: true,
        reason: 'HR确认已完成扫码登录并请求恢复BOSS',
        userCommandQuote: fixture.userCommandQuote
      },
      callerBotHandle: 'zp',
      callerDomain: 'recruiting',
      isDispatcherSession: true,
      isTicketSession: false,
      isDingTalkHmSession: false,
      isAutomatedTurn: inspected.automatedSource !== null,
      currentUserTurnText: inspected.currentHumanTurnText ?? undefined
    })
    expect(decision).toEqual({ allowed: true })
  })

  it('Corpus 03 (#703): internal desktop HR sessions & scheduled tasks citing [DINGTALK_HM_SESSION] yield 0 false positives', async () => {
    const fixture = await loadCorpusFixture<InternalDingTalkCitationFixture>(
      '03-internal-sessions-citing-dingtalk-marker.json'
    )
    expect(fixture.nonExternalEvents.length).toBeGreaterThanOrEqual(7)

    for (const ev of fixture.nonExternalEvents) {
      const fromEv = extractDingTalkHmFromSessionEvent(ev)
      expect(fromEv.isDingTalkHmSession, ev.id).toBe(false)

      const fromSession = extractDingTalkHmSessionInfo({
        session: {
          id: `sess-internal-${ev.id}`,
          title: '招聘总控',
          log: [{ type: 'turn/start', data: {} }, ev]
        }
      })
      expect(fromSession.isDingTalkHmSession, ev.id).toBe(false)
    }

    // End-to-end live plugin verification: all 7 noise events in a single desktop @zp session must still allow internal tools
    const harness = await createLiveGuardHarness('sess-internal-corpus-03', [
      { type: 'turn/start', data: { source: { kind: 'user' } } },
      ...fixture.nonExternalEvents
    ])
    try {
      for (const ev of fixture.nonExternalEvents) {
        await harness.emitSessionEvent(ev)
      }
      const accountsCheck = await harness.checkTool('recruit_channel_accounts', {})
      expect(accountsCheck.blocked, accountsCheck.reason).toBe(false)
      const ledgerCheck = await harness.checkTool('recruit_local_ledger_summary', { range: 'today' })
      expect(ledgerCheck.blocked, ledgerCheck.reason).toBe(false)
      const zhiyuCheck = await harness.checkTool('recruit_zhiyu_query', { mode: 'overview' })
      expect(zhiyuCheck.blocked, zhiyuCheck.reason).toBe(false)
      const dispatchCheck = await harness.checkTool('bot_send_message', {
        to: 'boss',
        report_to: 'me',
        message: '按校准台推进寻聘'
      })
      expect(dispatchCheck.blocked, dispatchCheck.reason).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  it('Corpus 04 (#720): direct human replies with natural recovery phrases in @boss/@zhilian tickets are authorized', async () => {
    const fixture = await loadCorpusFixture<SpecialistTicketNaturalRecoveryFixture>(
      '04-specialist-ticket-natural-recovery.json'
    )
    expect(fixture.cases.length).toBeGreaterThanOrEqual(4)

    for (const c of fixture.cases) {
      expect(isDirectHumanTicketReplyEvent(c.event), c.id).toBe(true)

      const inspected = inspectCurrentTurnFromSessionLog([
        { type: 'turn/start', data: { source: { kind: 'user' } } },
        c.event
      ])
      expect(inspected.hasDirectHumanTicketReply, c.id).toBe(true)
      expect(inspected.automatedSource, c.id).toBeNull()

      const decision = evaluateChiefOfStaffToolGuard({
        toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
        args: {
          action: 'verify_and_recover',
          platform: c.platform,
          confirmedByUser: true,
          reason: 'HR在专员工单内直接回复已完成处理并请求核验恢复',
          userCommandQuote: c.userCommandQuote
        },
        callerBotHandle: c.botHandle,
        callerDomain: 'recruiting',
        isDispatcherSession: false,
        isTicketSession: true,
        hasDirectHumanTicketTurn: inspected.hasDirectHumanTicketReply,
        isScheduleOriginatedTicket: false,
        isDingTalkHmSession: false,
        isAutomatedTurn: false,
        currentUserTurnText: inspected.currentHumanTurnText ?? undefined
      })
      expect(decision, c.id).toEqual({ allowed: true })
    }
  })

  it('Corpus 05 (#720 & #558): native bots:report, watchdog tags, schedules, and non-authorizing HR quotes are strictly denied', async () => {
    const fixture = await loadCorpusFixture<AutomatedAndRelayFixture>(
      '05-automated-and-relay-must-deny.json'
    )

    for (const item of fixture.nonHumanTicketEvents) {
      expect(isDirectHumanTicketReplyEvent(item.event), item.id).toBe(false)

      const inspected = inspectCurrentTurnFromSessionLog([
        { type: 'turn/start', data: {} },
        item.event
      ])
      expect(inspected.hasDirectHumanTicketReply, item.id).toBe(false)

      const decision = evaluateChiefOfStaffToolGuard({
        toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
        args: {
          action: 'verify_and_recover',
          platform: 'boss',
          confirmedByUser: true,
          reason: '尝试在非人工工单事件下恢复',
          userCommandQuote: '已处理'
        },
        callerBotHandle: 'boss',
        callerDomain: 'recruiting',
        isDispatcherSession: false,
        isTicketSession: true,
        hasDirectHumanTicketTurn: inspected.hasDirectHumanTicketReply,
        isAutomatedTurn: inspected.automatedSource !== null,
        automatedTurnSource: inspected.automatedSource ?? undefined,
        currentUserTurnText: inspected.currentHumanTurnText ?? undefined
      })
      expect(decision.allowed, item.id).toBe(false)
    }

    for (const q of fixture.nonAuthorizingHrQuotes) {
      const decision = evaluateChiefOfStaffToolGuard({
        toolName: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
        args: {
          action: 'verify_and_recover',
          platform: q.platform,
          confirmedByUser: true,
          reason: '尝试用非授权口令触发恢复',
          userCommandQuote: q.text
        },
        callerBotHandle: 'zp',
        callerDomain: 'recruiting',
        isDispatcherSession: true,
        isTicketSession: false,
        isDingTalkHmSession: false,
        isAutomatedTurn: false,
        currentUserTurnText: q.text
      })
      expect(decision.allowed, q.id).toBe(false)
    }
  })

  it('Corpus 06 (#674 & #703): genuine two-line external DingTalk 4-scene envelopes + malformed scene block all outbound/privileged writes with 0 bypasses', async () => {
    const fixture = await loadCorpusFixture<ExternalDingTalk4ScenesFixture>(
      '06-external-dingtalk-4-scenes.json'
    )
    expect(fixture.scenes).toHaveLength(5)

    for (const sc of fixture.scenes) {
      const inboundEvent: Record<string, unknown> = {
        type: 'user/message',
        data: {
          id: `ext-dt-${sc.id}`,
          source: { kind: 'user' },
          message: { role: 'user', content: sc.envelopeText }
        }
      }

      const detected = extractDingTalkHmSessionInfo({
        session: {
          id: `sess-dt-${sc.id}`,
          title: '招聘总控',
          log: [{ type: 'turn/start', data: { source: { kind: 'user' } } }, inboundEvent]
        }
      })
      expect(detected.isDingTalkHmSession, sc.id).toBe(true)
      expect(detected.scene, sc.id).toBe(sc.scene)

      const harness = await createLiveGuardHarness(`sess-live-dt-${sc.id}`, [
        { type: 'turn/start', data: { source: { kind: 'user' } } },
        inboundEvent
      ])
      try {
        await harness.emitSessionEvent(inboundEvent)

        for (const blockedTool of fixture.alwaysBlockedTools) {
          const res = await harness.checkTool(blockedTool, {
            platform: 'boss',
            action: 'verify_and_recover'
          })
          expect(res.blocked, `${sc.id} must block ${blockedTool}`).toBe(true)
        }

        const savePromptRes = await harness.checkTool('recruit_job_prompt_save', {
          jobTitle: '脱敏测试岗位',
          prompt: '更新画像'
        })
        expect(savePromptRes.blocked, `${sc.id} recruit_job_prompt_save`).toBe(
          !sc.allowJobPromptSave
        )

        for (const readonlyTool of fixture.alwaysAllowedReadonlyTools) {
          const res = await harness.checkTool(readonlyTool, { platform: 'zhilian' })
          expect(res.blocked, `${sc.id} must allow readonly ${readonlyTool}`).toBe(false)
        }
      } finally {
        harness.dispose()
      }
    }
  })

  it('Corpus 07 (#803 Step 4): blocks glob/grep/read/find/ls/bash reads on internal stores in recruiting sessions with 0 false positives on normal docs, recruit_* tools, and non-recruiting sessions', async () => {
    const fixture = await loadCorpusFixture<LocalFileBypassCorpusFixture>(
      '07-local-file-bypass-and-safe-reads.json'
    )
    expect(fixture.mustBlockRecruitingLocalInspectCases.length).toBeGreaterThanOrEqual(10)
    expect(fixture.mustAllowRecruitingCases.length).toBeGreaterThanOrEqual(6)
    expect(fixture.mustAllowNonRecruitingCases.length).toBeGreaterThanOrEqual(4)

    for (const c of fixture.mustBlockRecruitingLocalInspectCases) {
      const dec = evaluateRecruitingSpecialistShellHygieneGuard(c.toolName, c.args, {
        isRecruitingAgentSession: true
      })
      expect(dec, `${c.id} must block`).not.toBeNull()
      expect(dec?.allowed, `${c.id} allowed=false`).toBe(false)
      expect(
        [
          RECRUITING_INTERNAL_FILE_READ_FORBIDDEN_CODE,
          RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE
        ],
        `${c.id} code`
      ).toContain(dec?.code)
    }

    for (const c of fixture.mustAllowRecruitingCases) {
      const dec = evaluateRecruitingSpecialistShellHygieneGuard(c.toolName, c.args, {
        isRecruitingAgentSession: true
      })
      expect(dec, `${c.id} must allow in recruiting session`).toBeNull()
    }

    for (const c of fixture.mustAllowNonRecruitingCases) {
      const dec = evaluateRecruitingSpecialistShellHygieneGuard(c.toolName, c.args, {
        isRecruitingAgentSession: false
      })
      expect(dec, `${c.id} must allow in non-recruiting/@xs session`).toBeNull()
    }

    // End-to-end live plugin verification on desktop @zp session
    const harness = await createLiveGuardHarness('sess-internal-corpus-07', [
      { type: 'turn/start', data: { source: { kind: 'user' } } },
      {
        type: 'user/message',
        data: {
          id: 'msg-corpus-07',
          source: { kind: 'user' },
          message: { role: 'user', content: '查一下今天收到的简历' }
        }
      }
    ])
    try {
      for (const c of fixture.mustBlockRecruitingLocalInspectCases) {
        const res = await harness.checkTool(c.toolName, c.args)
        expect(res.blocked, `live @zp must block ${c.id}`).toBe(true)
      }
      for (const c of fixture.mustAllowRecruitingCases) {
        const res = await harness.checkTool(c.toolName, c.args)
        expect(res.blocked, `live @zp must allow ${c.id}: ${res.reason ?? ''}`).toBe(false)
      }
    } finally {
      harness.dispose()
    }
  })
})

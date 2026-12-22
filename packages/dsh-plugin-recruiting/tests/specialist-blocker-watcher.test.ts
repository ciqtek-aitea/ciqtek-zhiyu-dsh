import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildRecruitingSystemPrompt,
  evaluateDispatcherReplyModeGuard
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  BLOCKER_ESCALATION_MARKER,
  BLOCKER_MESSAGE_ID_PREFIX,
  SpecialistBlockerWatcher,
  isTicketRouteHealthy,
  type DshWakeableAgentLike
} from '../src/host/services/specialist-blocker-watcher.js'
import {
  BOTS_BLOCKER_BANNER_ATTR,
  BOTS_BLOCKER_NOTIFY_SETTING_ATTR,
  BOTS_ZP_BLOCKER_BADGE_ATTR,
  installBotsPanelCalibrationBridge
} from '../src/client/lib/bots-panel-bridge.js'
import type { BlockerAlertItem, BlockerSseEvent } from '../src/shared/types.js'
import type { RecruitingApiClient } from '../src/client/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8')
}

async function writeBotsFixture(
  botsDir: string,
  zpSessionId = 'session-5a8d0f33-cb2b-4f6a-a620-041454dab2e4'
): Promise<void> {
  await writeJson(path.join(botsDir, 'bots.json'), {
    version: 1,
    bots: [
      {
        id: 'bot-zp',
        handle: 'zp',
        name: '招聘总控',
        role: 'primary',
        sessionId: zpSessionId
      },
      {
        id: 'bot-boss',
        handle: 'boss',
        name: 'BOSS直聘寻聘专员',
        role: 'bot',
        sessionId: 'session-boss-home'
      },
      {
        id: 'bot-zhilian',
        handle: 'zhilian',
        name: '智联招聘寻聘专员',
        role: 'bot',
        sessionId: 'session-zhilian-home'
      },
      {
        id: 'bot-commission',
        handle: 'commission',
        name: '销售提成专员',
        role: 'bot',
        sessionId: 'session-commission-home'
      }
    ]
  })
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #192: SpecialistBlockerWatcher (100% Zero-Patch host fallback)', () => {
  it('shields historical tickets, platform-stop.json, and locks on startup baseline (0 replay)', async () => {
    const root = await makeTempDir('dsh-blocker-baseline-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeBotsFixture(botsDir)

    const nowMs = 1_797_000_000_000
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 't11111111',
          title: '历史失败任务',
          botId: 'bot-boss',
          sessionId: 'ticket-t11111111',
          requester: { kind: 'session', sessionId: 'session-old', botId: 'bot-zp' },
          origin: { threadKey: 'panel:session-old:msg-old' },
          reports: [{ at: nowMs - 60_000, status: 'blocked', text: '旧风控' }],
          ended: { at: nowMs - 30_000, by: 'system', outcome: 'failed' },
          error: 'getaddrinfo ENOTFOUND api.example.com',
          updatedAt: nowMs - 30_000,
          createdAt: nowMs - 120_000
        }
      ]
    })
    await writeJson(path.join(stateRoot, 'boss-operations', 'platform-stop.json'), {
      code: 'BOSS_PLATFORM_PAUSED',
      reason: '旧暂停锁'
    })
    await fs.writeFile(path.join(stateRoot, 'boss-operations', 'account.lock'), '999999', 'utf8')

    const delivered: unknown[] = []
    const events: BlockerSseEvent[] = []
    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      now: () => nowMs,
      isPidAlive: () => false,
      deliverToDispatcher: async (input) => {
        delivered.push(input)
        return true
      }
    })
    watcher.subscribe((ev) => events.push(ev))

    await watcher.initializeBaseline()
    await watcher.scanOnce()

    expect(delivered).toHaveLength(0)
    expect(events).toHaveLength(0)
    expect(watcher.listActiveAlerts()).toHaveLength(0)
    watcher.dispose()
  })

  it('bypasses stale discussion/old-topic black hole (tzhkaptqk repro) via agent.followup directly to @zp active main session', async () => {
    const root = await makeTempDir('dsh-blocker-stale-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const activeZpSessionId = 'session-5a8d0f33-cb2b-4f6a-a620-041454dab2e4'
    await writeBotsFixture(botsDir, activeZpSessionId)

    let clock = 1_797_000_000_000
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const followupMessages: unknown[] = []
    const fakeZpAgent: DshWakeableAgentLike = {
      status: 'idle',
      session: { id: activeZpSessionId },
      followup: (msg) => {
        followupMessages.push(msg)
      }
    }

    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      now: () => clock,
      getAgents: () =>
        ({
          get: (id: string) => (id === activeZpSessionId ? fakeZpAgent : undefined)
        }) as unknown as ReturnType<NonNullable<ConstructorParameters<typeof SpecialistBlockerWatcher>[0]['getAgents']>>
    })

    const sseEvents: BlockerSseEvent[] = []
    watcher.subscribe((ev) => sseEvents.push(ev))
    await watcher.initializeBaseline()

    // Exact tzhkaptqk scenario: ticket created in forked discussion session-a2223538 with old panel topic
    clock += 5_000
    const blockedAt = clock
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tzhkaptqk',
          title: 'BOSS 三个 CNC 岗位寻聘',
          botId: 'bot-boss',
          sessionId: 'ticket-tzhkaptqk',
          requester: {
            kind: 'session',
            sessionId: 'session-a2223538-8256-45a0-8062-e3fc88b45a93',
            botId: 'bot-zp'
          },
          origin: {
            threadKey: 'panel:session-05f4f692-82b8-4ed4-993f-f7d288efb729:msg-mxics35i7vmc7',
            who: 'the user'
          },
          reports: [
            {
              at: blockedAt,
              status: 'blocked',
              text: '给赵鹏发招呼时平台弹出安全验证，BOSS 已自动暂停 AI 操作，需人工过一下验证。'
            }
          ],
          updatedAt: blockedAt,
          createdAt: blockedAt - 10_000
        }
      ]
    })

    expect(
      isTicketRouteHealthy(
        {
          requester: { sessionId: 'session-a2223538-8256-45a0-8062-e3fc88b45a93' },
          origin: { threadKey: 'panel:session-05f4f692-82b8-4ed4-993f-f7d288efb729:msg-mxics35i7vmc7' }
        },
        activeZpSessionId
      )
    ).toBe(false)

    await watcher.scanTicketsOnce()

    // Delivered via agent.followup directly to activeZpSessionId with zero old topic contamination!
    expect(followupMessages).toHaveLength(1)
    const injected = followupMessages[0] as {
      id: string
      role: string
      content: Array<{ type: string; text: string }>
      source: { kind: string; form: string; senderSessionId?: string }
    }
    expect(injected.id.startsWith(BLOCKER_MESSAGE_ID_PREFIX)).toBe(true)
    // Must NOT match /^bots:([a-z-]+):(t[a-z0-9]{8}):/ so dsh-bots relayTickets() returns []
    expect(/^bots:([a-z-]+):(t[a-z0-9]{8}):/.test(injected.id)).toBe(false)
    // Must match /^bots:(?:report|failed|ended|stalled|remind|avatar):/ so dsh-bots treats as visible report
    expect(/^bots:(?:report|failed|ended|stalled|remind|avatar):/.test(injected.id)).toBe(true)
    expect(injected.source).toEqual({ kind: 'agent-message', form: 'relay' })
    expect(injected.source.senderSessionId).toBeUndefined()
    expect(injected.content[0]?.text).toContain(BLOCKER_ESCALATION_MARKER)
    expect(injected.content[0]?.text).toContain('tzhkaptqk')
    expect(injected.content[0]?.text).toContain('安全验证')

    expect(watcher.listActiveAlerts()).toHaveLength(1)
    expect(watcher.listActiveAlerts()[0]?.zpDeliveryMode).toBe('watcher_injected')
    expect(sseEvents.some((e) => e.type === 'blocker_alert')).toBe(true)

    // Auto-resolve when HR answers / ticket resumes working
    clock += 10_000
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tzhkaptqk',
          title: 'BOSS 三个 CNC 岗位寻聘',
          botId: 'bot-boss',
          sessionId: 'ticket-tzhkaptqk',
          requester: {
            kind: 'session',
            sessionId: 'session-a2223538-8256-45a0-8062-e3fc88b45a93',
            botId: 'bot-zp'
          },
          origin: {
            threadKey: 'panel:session-05f4f692-82b8-4ed4-993f-f7d288efb729:msg-mxics35i7vmc7',
            who: 'the user'
          },
          reports: [
            {
              at: blockedAt,
              status: 'blocked',
              text: '给赵鹏发招呼时平台弹出安全验证'
            }
          ],
          lastRequesterAt: clock,
          updatedAt: clock,
          createdAt: blockedAt - 10_000
        }
      ]
    })
    await watcher.scanTicketsOnce()

    expect(watcher.listActiveAlerts()).toHaveLength(0)
    expect(sseEvents.some((e) => e.type === 'blocker_resolved')).toBe(true)
    watcher.dispose()
  })

  it('watches healthy-route @zp replies: zero duplicate wakeup on normal reply, single fallback retry when swallowed with NO_REPLY', async () => {
    vi.useFakeTimers()
    const root = await makeTempDir('dsh-blocker-healthy-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const activeZpSid = 'session-active-zp'
    await writeBotsFixture(botsDir, activeZpSid)

    let clock = 1_797_000_000_000
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const delivered: Array<{ sessionId: string; text: string }> = []
    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      now: () => clock,
      healthyRouteWatchMs: 10_000,
      deliverToDispatcher: async (input) => {
        delivered.push({ sessionId: input.sessionId, text: input.text })
        return true
      }
    })
    await watcher.initializeBaseline()

    // Case 1: Healthy route + @zp replies normally -> 0 watcher fallback injections
    clock += 2_000
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'taaaaaaaa',
          title: '智联寻聘',
          botId: 'bot-zhilian',
          sessionId: 'ticket-taaaaaaaa',
          requester: { kind: 'session', sessionId: activeZpSid, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSid}`, who: 'the user' },
          reports: [{ at: clock, status: 'question', text: '重名面试官请确认推哪位' }],
          updatedAt: clock,
          createdAt: clock - 1_000
        }
      ]
    })
    await watcher.scanTicketsOnce()
    expect(delivered).toHaveLength(0)

    watcher.observeSessionEvent(activeZpSid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '智联查到两位同名面试官，请确认推给哪一位。' }] } }
    })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(delivered).toHaveLength(0)
    expect(watcher.listActiveAlerts()[0]?.zpDeliveryMode).toBe('native_healthy')

    // Case 2: Healthy route + @zp swallows with NO_REPLY -> immediate single fallback wakeup!
    clock += 20_000
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 'tbbbbbbbb',
          title: 'BOSS寻聘',
          botId: 'bot-boss',
          sessionId: 'ticket-tbbbbbbbb',
          requester: { kind: 'session', sessionId: activeZpSid, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSid}`, who: 'the user' },
          reports: [{ at: clock, status: 'blocked', text: 'BOSS 触发滑块验证暂停' }],
          updatedAt: clock,
          createdAt: clock - 1_000
        }
      ]
    })
    await watcher.scanTicketsOnce()
    expect(delivered).toHaveLength(0)

    watcher.observeSessionEvent(activeZpSid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'NO_REPLY' }] } }
    })
    await Promise.resolve()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.sessionId).toBe(activeZpSid)

    // Even if @zp outputs NO_REPLY again, anti-loop cap prevents infinite retries
    watcher.observeSessionEvent(activeZpSid, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'NO_REPLY' }] } }
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(delivered).toHaveLength(1)
    watcher.dispose()
  })

  it('escalates permanent ENOTFOUND failure immediately and warns early on 2nd transient network retry (~45s)', async () => {
    const root = await makeTempDir('dsh-blocker-retry-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    const activeZpSid = 'session-active-zp'
    await writeBotsFixture(botsDir, activeZpSid)

    let clock = 1_797_000_000_000
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const delivered: Array<{ source: string; ticketId: string | null }> = []
    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      now: () => clock,
      deliverToDispatcher: async (input) => {
        delivered.push({ source: input.alert.source, ticketId: input.alert.ticketId ?? null })
        return true
      }
    })
    await watcher.initializeBaseline()

    // 1st transient agent/error -> silent (let 15s auto-retry heal)
    watcher.observeAgentError('ticket-t12345678', { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' })
    await Promise.resolve()
    expect(delivered).toHaveLength(0)

    // 2nd transient agent/error (~45s) -> early warning to @zp active main session!
    watcher.observeAgentError('ticket-t12345678', { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' })
    await Promise.resolve()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toEqual({ source: 'ticket_retry_warning', ticketId: 't12345678' })

    // tickets.json retries: 2 also triggers early warning (independent ticket)
    clock += 5_000
    await writeJson(path.join(botsDir, 'tickets.json'), {
      version: 1,
      tickets: [
        {
          id: 't22222222',
          title: '智联重试任务',
          botId: 'bot-zhilian',
          sessionId: 'ticket-t22222222',
          requester: { kind: 'session', sessionId: activeZpSid, botId: 'bot-zp' },
          origin: { threadKey: `panel:${activeZpSid}` },
          reports: [],
          retries: 2,
          error: '503 Service Unavailable',
          updatedAt: clock,
          createdAt: clock - 45_000
        },
        {
          id: 't33333333',
          title: 'BOSS 永久断链',
          botId: 'bot-boss',
          sessionId: 'ticket-t33333333',
          requester: { kind: 'session', sessionId: 'session-old-disc', botId: 'bot-zp' },
          origin: { threadKey: 'panel:session-old:msg-1' },
          reports: [],
          retries: 0,
          ended: { at: clock, by: 'system', outcome: 'failed' },
          error: 'getaddrinfo ENOTFOUND api.deepseek.com',
          updatedAt: clock,
          createdAt: clock - 5_000
        }
      ]
    })
    await watcher.scanTicketsOnce()

    expect(delivered).toHaveLength(3)
    expect(delivered[1]).toEqual({ source: 'ticket_retry_warning', ticketId: 't22222222' })
    expect(delivered[2]).toEqual({ source: 'ticket_failed', ticketId: 't33333333' })
    watcher.dispose()
  })

  it('detects platform-stop.json and dead-PID account.lock with 3s grace, auto-resolves on cleanup, and resets cooldown', async () => {
    vi.useFakeTimers()
    const root = await makeTempDir('dsh-blocker-files-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeBotsFixture(botsDir)
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    let clock = 1_797_000_000_000
    const delivered: Array<{ source: string; platform: string | null }> = []
    const events: BlockerSseEvent[] = []
    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      now: () => clock,
      graceWindowMs: 3_000,
      cooldownMs: 300_000,
      isPidAlive: () => false,
      deliverToDispatcher: async (input) => {
        delivered.push({ source: input.alert.source, platform: input.alert.platform })
        return true
      }
    })
    watcher.subscribe((ev) => events.push(ev))
    await watcher.initializeBaseline()

    // Trigger platform-stop.json + dead-PID account.lock
    const bossDir = path.join(stateRoot, 'boss-operations')
    await writeJson(path.join(bossDir, 'platform-stop.json'), {
      code: 'BOSS_PLATFORM_PAUSED',
      reason: '安全验证墙'
    })
    await fs.writeFile(path.join(bossDir, 'account.lock'), '888888', 'utf8')

    await watcher.scanPlatformFilesOnce()
    // Still inside 3s grace window
    expect(delivered).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(3_100)
    // Only real platform-stop.json escalates urgently; dead-PID account.lock is non-blocking
    expect(delivered).toHaveLength(1)
    expect(delivered.map((d) => d.source)).toEqual(['platform_stop'])
    expect(watcher.listActiveAlerts()).toHaveLength(1)

    // Remove both files -> auto-resolve immediately & reset cooldown!
    await fs.unlink(path.join(bossDir, 'platform-stop.json'))
    await fs.unlink(path.join(bossDir, 'account.lock'))
    clock += 10_000
    await watcher.scanPlatformFilesOnce()

    expect(watcher.listActiveAlerts()).toHaveLength(0)
    expect(events.filter((e) => e.type === 'blocker_resolved')).toHaveLength(1)

    // Because cooldown was reset on recovery, a new stop 20s later triggers immediately after grace!
    clock += 20_000
    await writeJson(path.join(bossDir, 'platform-stop.json'), {
      code: 'BOSS_PLATFORM_PAUSED',
      reason: '再次弹安全验证'
    })
    await watcher.scanPlatformFilesOnce()
    await vi.advanceTimersByTimeAsync(3_100)
    expect(delivered).toHaveLength(2)
    watcher.dispose()
  })

  it('catches specialist silent plain-text blocker leaks and enforces commission/DingTalk HM isolation', async () => {
    const root = await makeTempDir('dsh-blocker-isolation-')
    const workspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const botsDir = path.join(root, 'bots')
    await writeBotsFixture(botsDir)

    const delivered: Array<{ source: string; ticketId: string | null }> = []
    const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      isCommissionSession: (sid) => sid === 'ticket-tcomm1234',
      isDingTalkHmSession: (sid) => sid === 'ticket-tdthm1234',
      deliverToDispatcher: async (input) => {
        delivered.push({ source: input.alert.source, ticketId: input.alert.ticketId ?? null })
        return true
      }
    })
    await watcher.initializeBaseline()

    // Commission & DingTalk HM sessions are strictly ignored
    watcher.observeToolOrCliBlocker({
      sessionId: 'ticket-tcomm1234',
      platform: 'boss',
      errorCode: 'BOSS_PLATFORM_PAUSED',
      errorMessage: 'blocked'
    })
    watcher.observeToolOrCliBlocker({
      sessionId: 'ticket-tdthm1234',
      platform: 'boss',
      errorCode: 'BOSS_PLATFORM_PAUSED',
      errorMessage: 'blocked'
    })

    // Specialist outputs plain-text blocker without calling bot_send_message -> caught!
    watcher.observeSessionEvent('ticket-t99999999', { type: 'turn/start' })
    watcher.observeSessionEvent('ticket-t99999999', {
      type: 'assistant/message',
      data: {
        message: {
          content: [{ type: 'text', text: 'BOSS 登录态已失效，请主人去左侧重新扫码登录。' }]
        }
      }
    })
    watcher.observeSessionEvent('ticket-t99999999', {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } }
    })
    await Promise.resolve()

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toEqual({ source: 'ticket_silent_text', ticketId: 't99999999' })

    // Specialist that DID call bot_send_message does NOT trigger silent_text duplicate
    watcher.observeSessionEvent('ticket-t88888888', { type: 'turn/start' })
    watcher.observeSessionEvent('ticket-t88888888', {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'tool-call', name: 'bot_send_message', arguments: '{}' },
            { type: 'text', text: '安全验证已汇报' }
          ]
        }
      }
    })
    watcher.observeSessionEvent('ticket-t88888888', {
      type: 'turn/end',
      data: { reason: { kind: 'completed' } }
    })
    await Promise.resolve()
    expect(delivered).toHaveLength(1)
    watcher.dispose()
  })

  it('enforces Blocker Circuit-Breaker Privilege in system prompt and exposes blocker HTTP endpoints', async () => {
    const promptOn = buildRecruitingSystemPrompt(true)
    const promptOff = buildRecruitingSystemPrompt(false)
    expect(promptOn).toContain('卡点熔断特权')
    expect(promptOn).toContain('一律严禁输出 `NO_REPLY`')
    expect(promptOn).toContain('[URGENT_BLOCKER_ESCALATION]')
    expect(promptOn).toContain('子专员卡点即时上报铁律')
    expect(promptOff).toContain('卡点熔断特权')

    // Specialist blocked/question report always bypasses report_to:"me" guard
    expect(
      evaluateDispatcherReplyModeGuard(
        'bot_send_message',
        { status: 'blocked', text: 'BOSS 安全验证暂停' },
        true
      )
    ).toEqual({ allowed: true })

    const root = await makeTempDir('dsh-blocker-http-')
    const botsDir = path.join(root, 'bots')
    await writeBotsFixture(botsDir)
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(root, 'ws'),
      platformStateRoot: path.join(root, 'state'),
      blockerWatcherOptions: {
        botsCacheDir: botsDir,
        deliverToDispatcher: async () => true
      }
    })

    // Preferences include blockerDesktopNotify (default true) and persist PATCH
    const prefGet = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/preferences'
    })
    expect(prefGet.status).toBe(200)
    expect((prefGet.body as { blockerDesktopNotify?: boolean }).blockerDesktopNotify).toBe(true)

    const prefPatch = await host.httpRouter.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/preferences',
      body: { blockerDesktopNotify: false }
    })
    expect(prefPatch.status).toBe(200)
    expect((prefPatch.body as { blockerDesktopNotify?: boolean }).blockerDesktopNotify).toBe(false)

    // Active blockers GET + POST ack
    await host.blockerWatcher.initializeBaseline()
    host.blockerWatcher.observeAgentError('ticket-tabcd1234', {
      code: 'ENOTFOUND',
      message: 'getaddrinfo ENOTFOUND api.deepseek.com'
    })
    await new Promise((resolve) => setImmediate(resolve))
    const activeRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/blockers/active'
    })
    expect(activeRes.status).toBe(200)
    const items = (activeRes.body as { items: BlockerAlertItem[] }).items
    expect(items).toHaveLength(1)

    const ackRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/blockers/ack',
      body: { all: true }
    })
    expect(ackRes.status).toBe(200)
    expect((ackRes.body as { acknowledged: number }).acknowledged).toBe(1)
    expect(host.blockerWatcher.listUnacknowledgedAlerts()).toHaveLength(0)

    host.dispose()
  })
})

describe('Item #192: bots-panel-bridge cross-tab blocker banner, @zp red badge & unfocused macOS Notification', () => {
  it('shows sticky top banner & @zp badge on other tabs, auto-clears on resolve/click, and fires Notification ONLY when unfocused', async () => {
    // Minimal zero-dependency DOM shim (matches browser-tabs-keepalive.test.ts under Vitest node env)
    class MiniNode {
      nodeType = 1
      ownerDocument: unknown = null
      parentElement: MiniElement | null = null
      parentNode: MiniElement | null = null
      childNodes: MiniNode[] = []
      get firstChild(): MiniNode | null {
        return this.childNodes[0] ?? null
      }
      get lastChild(): MiniNode | null {
        return this.childNodes[this.childNodes.length - 1] ?? null
      }
      get nextSibling(): MiniNode | null {
        if (!this.parentElement) return null
        const idx = this.parentElement.childNodes.indexOf(this)
        return idx >= 0 ? (this.parentElement.childNodes[idx + 1] ?? null) : null
      }
      get textContent(): string {
        return this.childNodes.map((c) => c.textContent).join('')
      }
      set textContent(v: string) {
        this.childNodes = v ? [new MiniText(v)] : []
      }
      appendChild<T extends MiniNode>(child: T): T {
        if (child.parentElement) child.parentElement.removeChild(child)
        child.parentElement = this as unknown as MiniElement
        child.parentNode = this as unknown as MiniElement
        child.ownerDocument = doc
        this.childNodes.push(child)
        return child
      }
      insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
        if (!ref) return this.appendChild(child)
        if (child.parentElement) child.parentElement.removeChild(child)
        child.parentElement = this as unknown as MiniElement
        child.parentNode = this as unknown as MiniElement
        child.ownerDocument = doc
        const idx = this.childNodes.indexOf(ref)
        if (idx >= 0) this.childNodes.splice(idx, 0, child)
        else this.childNodes.push(child)
        return child
      }
      removeChild<T extends MiniNode>(child: T): T {
        const idx = this.childNodes.indexOf(child)
        if (idx >= 0) {
          this.childNodes.splice(idx, 1)
          child.parentElement = null
          child.parentNode = null
        }
        return child
      }
      append(...nodes: Array<MiniNode | string>): void {
        for (const n of nodes) {
          this.appendChild(typeof n === 'string' ? new MiniText(n) : n)
        }
      }
      replaceChildren(...nodes: Array<MiniNode | string>): void {
        for (const c of [...this.childNodes]) this.removeChild(c)
        this.append(...nodes)
      }
      remove(): void {
        this.parentElement?.removeChild(this)
      }
      contains(target: MiniNode | null): boolean {
        if (!target) return false
        if (target === this) return true
        return this.childNodes.some((c) => c.contains(target))
      }
      get isConnected(): boolean {
        if (this === (doc.body as unknown as MiniNode)) return true
        for (let cur = this.parentNode; cur; cur = cur.parentNode) {
          if (cur === doc.body) return true
        }
        return false
      }
    }

    class MiniText extends MiniNode {
      private value: string
      constructor(v: string) {
        super()
        this.nodeType = 3
        this.value = v
      }
      get nodeValue(): string {
        return this.value
      }
      set nodeValue(v: string) {
        this.value = v
      }
      override get textContent(): string {
        return this.value
      }
      override set textContent(v: string) {
        this.value = v
      }
    }

    class MiniComment extends MiniNode {
      data: string
      constructor(v: string) {
        super()
        this.nodeType = 8
        this.data = v
      }
      override get textContent(): string {
        return ''
      }
    }

    class MiniElement extends MiniNode {
      readonly tagName: string
      readonly nodeName: string
      readonly attrs = new Map<string, string>()
      readonly style: Record<string, unknown> = {
        setProperty(k: string, v: string) {
          this[k] = v
        },
        removeProperty(k: string) {
          delete this[k]
        }
      }
      readonly listeners = new Map<string, Array<(ev: unknown) => void>>()
      type = ''
      disabled = false
      title = ''
      className = ''
      constructor(tag: string) {
        super()
        this.tagName = tag.toUpperCase()
        this.nodeName = this.tagName
      }
      get children(): MiniElement[] {
        return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement)
      }
      get firstElementChild(): MiniElement | null {
        return this.children[0] ?? null
      }
      get nextElementSibling(): MiniElement | null {
        if (!this.parentElement) return null
        const siblings = this.parentElement.children
        const idx = siblings.indexOf(this)
        return idx >= 0 ? (siblings[idx + 1] ?? null) : null
      }
      setAttribute(k: string, v: string): void {
        this.attrs.set(k, String(v))
      }
      getAttribute(k: string): string | null {
        return this.attrs.has(k) ? this.attrs.get(k)! : null
      }
      removeAttribute(k: string): void {
        this.attrs.delete(k)
      }
      hasAttribute(k: string): boolean {
        return this.attrs.has(k)
      }
      addEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      removeEventListener(type: string, fn: (ev: unknown) => void): void {
        const list = this.listeners.get(type)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
      matches(selector: string): boolean {
        for (const part of selector.split(',').map((s) => s.trim())) {
          if (!part) continue
          const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(part)
          if (attrMatch) {
            const val = this.getAttribute(attrMatch[1])
            if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) return true
            continue
          }
          if (part === 'button.dshb-row:not(.dshb-navtile)') {
            if (
              this.tagName === 'BUTTON' &&
              this.className.includes('dshb-row') &&
              !this.className.includes('dshb-navtile')
            ) {
              return true
            }
            continue
          }
          if (part === 'button.dshb-row' && this.tagName === 'BUTTON' && this.className.includes('dshb-row')) {
            return true
          }
          if (part.toUpperCase() === this.tagName) return true
        }
        return false
      }
      closest(selector: string): MiniElement | null {
        if (this.matches(selector)) return this
        for (let cur = this.parentElement; cur; cur = cur.parentElement) {
          if (cur.matches(selector)) return cur
        }
        return null
      }
      querySelector(selector: string): MiniElement | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
      querySelectorAll(selector: string): MiniElement[] {
        const out: MiniElement[] = []
        const walk = (el: MiniElement) => {
          for (const child of el.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }
      click(): void {
        let stopped = false
        const ev = {
          target: this,
          stopPropagation: () => {
            stopped = true
          },
          preventDefault: () => undefined
        }
        const chain: MiniElement[] = [this]
        for (let cur = this.parentElement; cur; cur = cur.parentElement) {
          chain.push(cur)
        }
        for (const node of [...chain].reverse()) {
          for (const fn of [...(node.listeners.get('click') ?? [])]) fn(ev)
          if (stopped) return
        }
      }
    }

    let focused = true
    let visState: DocumentVisibilityState = 'visible'
    const docListeners = new Map<string, Set<() => void>>()
    const doc = {
      nodeType: 9,
      defaultView: null as unknown,
      body: new MiniElement('body'),
      documentElement: new MiniElement('html'),
      get visibilityState() {
        return visState
      },
      hasFocus: () => focused,
      createElement: (tag: string) => {
        const el = new MiniElement(tag)
        el.ownerDocument = doc
        return el
      },
      createElementNS: (_ns: string, tag: string) => {
        const el = new MiniElement(tag)
        el.ownerDocument = doc
        return el
      },
      createTextNode: (v: string) => {
        const t = new MiniText(v)
        t.ownerDocument = doc
        return t
      },
      createComment: (v: string) => {
        const c = new MiniComment(v)
        c.ownerDocument = doc
        return c
      },
      querySelector: (s: string) => doc.body.querySelector(s),
      querySelectorAll: (s: string) => doc.body.querySelectorAll(s),
      addEventListener: (type: string, fn: () => void) => {
        const set = docListeners.get(type) ?? new Set()
        set.add(fn)
        docListeners.set(type, set)
      },
      removeEventListener: (type: string, fn: () => void) => {
        docListeners.get(type)?.delete(fn)
      }
    }
    doc.body.ownerDocument = doc
    doc.documentElement.ownerDocument = doc

    const spawnedNotifications: Array<{ title: string; body?: string; onclick?: (() => void) | null }> = []
    class FakeNotification {
      static permission: NotificationPermission = 'granted'
      onclick: (() => void) | null = null
      constructor(title: string, opts?: NotificationOptions) {
        const rec = { title, body: opts?.body, onclick: null as (() => void) | null }
        spawnedNotifications.push(rec)
        Object.defineProperty(this, 'onclick', {
          get: () => rec.onclick,
          set: (fn: (() => void) | null) => {
            rec.onclick = fn
          }
        })
      }
    }

    class FakeEventSource {
      static latest: FakeEventSource | null = null
      readonly listeners = new Map<string, Set<(ev: MessageEvent) => void>>()
      closed = false
      constructor(_url: string) {
        FakeEventSource.latest = this
      }
      addEventListener(type: string, fn: (ev: MessageEvent) => void): void {
        const set = this.listeners.get(type) ?? new Set()
        set.add(fn)
        this.listeners.set(type, set)
      }
      emit(type: string, payload: unknown): void {
        const ev = { data: JSON.stringify(payload) } as MessageEvent
        for (const fn of this.listeners.get(type) ?? []) fn(ev)
      }
      close(): void {
        this.closed = true
      }
    }

    const windowFocusSpy = vi.fn()
    const fakeWindow = {
      document: doc,
      Notification: FakeNotification,
      focus: windowFocusSpy,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0)
        return 1
      },
      getComputedStyle: () => ({ position: 'relative' }),
      localStorage: {
        getItem: () => null,
        setItem: () => undefined
      }
    }
    doc.defaultView = fakeWindow

    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevNode = globalThis.Node
    const prevElement = globalThis.Element
    const prevHTMLElement = globalThis.HTMLElement
    const prevEventSource = globalThis.EventSource
    const prevMutationObserver = globalThis.MutationObserver

    let triggerObserver: (() => void) | null = null
    class FakeMutationObserver {
      private cb: MutationCallback
      constructor(cb: MutationCallback) {
        this.cb = cb
        triggerObserver = () => this.cb([], this as unknown as MutationObserver)
      }
      observe(): void {
        // noop
      }
      disconnect(): void {
        // noop
      }
    }

    Object.assign(globalThis, {
      window: fakeWindow,
      document: doc,
      Node: MiniNode,
      Element: MiniElement,
      HTMLElement: MiniElement,
      EventSource: FakeEventSource,
      MutationObserver: FakeMutationObserver
    })

    // Build minimal BotsPanel DOM matching `@kadaliao/dsh-bots` structure
    const panel = new MiniElement('div')
    panel.setAttribute('data-dsh-bots-panel', 'true')
    const rail = new MiniElement('div')
    rail.setAttribute('data-dsh-bots-rail', 'true')
    const zpRow = new MiniElement('button')
    zpRow.type = 'button'
    zpRow.className = 'dshb-row'
    zpRow.setAttribute('data-dsh-bots-row', 'bot-zp')
    zpRow.setAttribute('data-active', 'true')
    zpRow.textContent = '招聘总控'
    const zpClickSpy = vi.fn(() => {
      zpRow.setAttribute('data-active', 'true')
    })
    zpRow.addEventListener('click', zpClickSpy)
    const nav = new MiniElement('div')
    nav.setAttribute('data-dsh-bots-nav', 'true')
    rail.append(zpRow, nav)
    const contentPane = new MiniElement('div')
    panel.append(rail, contentPane)
    doc.body.append(panel)

    const ackCalls: Array<{ alertId?: string; all?: boolean }> = []
    let notifyPref = true
    const apiClient = {
      getChannelEventsUrl: () => '/api/recruiting/channels/events',
      getPreferences: async () => ({
        dispatcherSummaryOnly: true,
        blockerDesktopNotify: notifyPref
      }),
      updatePreferences: async (patch: {
        dispatcherSummaryOnly?: boolean
        blockerDesktopNotify?: boolean
      }) => {
        if (typeof patch.blockerDesktopNotify === 'boolean') {
          notifyPref = patch.blockerDesktopNotify
        }
        return { dispatcherSummaryOnly: true, blockerDesktopNotify: notifyPref }
      },
      getActiveBlockers: async () => ({ items: [] }),
      ackBlockers: async (payload?: { alertId?: string; all?: boolean }) => {
        ackCalls.push(payload ?? {})
        return { acknowledged: 1 }
      }
    } as unknown as RecruitingApiClient

    const uninstall = installBotsPanelCalibrationBridge({
      apiClient,
      onOpenZhiyuBatch: () => undefined,
      onEmbeddedAvailabilityChange: () => undefined,
      mountRoot: doc.body as unknown as ParentNode
    })

    try {
      // Switch user onto「校准台」tab (no longer viewing @zp chat)
      const calBtn = rail.querySelector('[data-dsh-bots-recruiting-calibration-entry]')
      expect(calBtn).not.toBeNull()
      calBtn!.click()

      const es = FakeEventSource.latest!
      expect(es).not.toBeNull()

      // 1. Window FOCUSED while on Calibration tab -> banner + @zp badge shown, ZERO macOS Notification!
      focused = true
      visState = 'visible'
      const alert1: BlockerAlertItem = {
        alertId: 'blk_1',
        fingerprint: 'platform:boss:default:stop:risk',
        source: 'platform_stop',
        severity: 'urgent',
        platform: 'boss',
        title: 'BOSS直聘触发安全验证/风控暂停',
        summary: '给赵鹏打招呼时弹出安全验证墙',
        recommendedAction: '请前往左侧 BOSS 页过验证并点击继续 AI',
        targetView: 'boss',
        occurredAt: '2026-12-11T06:04:55Z',
        acknowledgedAt: null,
        resolvedAt: null,
        zpNotifiedAt: '2026-12-11T06:04:57Z',
        zpDeliveryMode: 'watcher_injected'
      }
      es.emit('blocker_alert', alert1)

      const banner = contentPane.querySelector(`[${BOTS_BLOCKER_BANNER_ATTR}]`)
      const badge = zpRow.querySelector(`[${BOTS_ZP_BLOCKER_BADGE_ATTR}]`)
      expect(banner).not.toBeNull()
      expect(banner?.textContent).toContain('招聘总控 @zp 发来需处理提醒')
      expect(banner?.textContent).toContain('BOSS直聘触发安全验证/风控暂停')
      expect(badge?.textContent).toBe('1')
      expect(spawnedNotifications).toHaveLength(0)

      // 2. Receiving blocker_resolved automatically clears banner & red badge
      es.emit('blocker_resolved', {
        type: 'blocker_resolved',
        alertId: 'blk_1',
        fingerprint: alert1.fingerprint,
        resolvedAt: '2026-12-11T06:08:00Z'
      })
      expect(contentPane.querySelector(`[${BOTS_BLOCKER_BANNER_ATTR}]`)).toBeNull()
      expect(zpRow.querySelector(`[${BOTS_ZP_BLOCKER_BADGE_ATTR}]`)).toBeNull()

      // 3. Window UNFOCUSED -> triggers native macOS Notification; clicking it focuses window & jumps back to @zp!
      focused = false
      visState = 'hidden'
      const alert2: BlockerAlertItem = {
        ...alert1,
        alertId: 'blk_2',
        fingerprint: 'platform:boss:default:write_lock',
        title: 'BOSS直聘出现残留写锁'
      }
      es.emit('blocker_alert', alert2)

      expect(spawnedNotifications).toHaveLength(1)
      expect(spawnedNotifications[0]?.title).toContain('@zp')
      expect(spawnedNotifications[0]?.body).toContain('BOSS直聘出现残留写锁')

      // Click notification -> focuses window, returns to @zp, acks alerts, clears banner
      spawnedNotifications[0]?.onclick?.()
      expect(windowFocusSpy).toHaveBeenCalledTimes(1)
      expect(zpClickSpy).toHaveBeenCalled()
      expect(ackCalls.some((c) => c.all === true)).toBe(true)
      expect(contentPane.querySelector(`[${BOTS_BLOCKER_BANNER_ATTR}]`)).toBeNull()

      // 4. Settings modal renders「卡点切出桌面通知」switch
      const settingsSection = new MiniElement('section')
      const botMsgRow = new MiniElement('div')
      const botMsgCtrl = new MiniElement('select')
      botMsgCtrl.setAttribute('data-dsh-bots-setting', 'botMessages')
      botMsgRow.append(botMsgCtrl)
      settingsSection.append(botMsgRow)
      doc.body.append(settingsSection)
      triggerObserver?.()
      expect(doc.querySelector(`[${BOTS_BLOCKER_NOTIFY_SETTING_ATTR}]`)).not.toBeNull()
    } finally {
      await new Promise((resolve) => setImmediate(resolve))
      uninstall()
      await new Promise((resolve) => setImmediate(resolve))
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        Node: prevNode,
        Element: prevElement,
        HTMLElement: prevHTMLElement,
        EventSource: prevEventSource,
        MutationObserver: prevMutationObserver
      })
    }
  })
})

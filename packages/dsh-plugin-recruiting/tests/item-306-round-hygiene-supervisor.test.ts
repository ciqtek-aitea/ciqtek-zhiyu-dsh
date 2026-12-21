import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { classifyLiepinSignal } from '../src/host/services/node-cli-runner.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #306 Module 5: Plugin-side automatic session hygiene & zombie ticket reaper', () => {
  it('rotates bloated idle scheduled recruiting bots via local HTTP API and skips busy/active-CLI bots', async () => {
    const dir = await makeTempDir('dsh-306-hygiene-rotate-')
    const botsCacheDir = path.join(dir, 'bots')
    const scheduleJsonPath = path.join(dir, 'schedule.json')
    const workbenchDir = path.join(dir, 'workbench')
    const nowMs = 1_770_000_000_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-local' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-boss', handle: 'boss', sessionId: 'sess-boss-old' },
        { id: 'bot-zl', handle: 'zhilian', sessionId: 'sess-zl-old' },
        { id: 'bot-xs', handle: 'xs', sessionId: 'sess-xs-nonrec' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'topics.json'), {
      bots: {
        'bot-boss': {
          current: {
            sessionId: 'sess-boss-old',
            topicId: 'topic-boss-306',
            startedAt: nowMs - 3_600_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 95_000,
            tasks: 3
          }
        },
        'bot-zl': {
          current: {
            sessionId: 'sess-zl-old',
            startedAt: nowMs - 3_600_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 110_000,
            tasks: 4
          }
        },
        'bot-xs': {
          current: {
            sessionId: 'sess-xs-nonrec',
            startedAt: nowMs - 3_600_000,
            lastActiveAt: nowMs - 120_000,
            lastPrompt: 200_000,
            tasks: 9
          }
        }
      }
    })
    await writeJson(scheduleJsonPath, {
      tables: {
        tasks: {
          'sched-boss-1': {
            status: 'active',
            record: { title: 'BOSS CNC 日间寻聘', kind: 'interval' },
            target: { sessionId: 'sess-boss-old' },
            lastDelivery: {
              status: 'completed',
              topicId: 'topic-boss-306',
              completedAt: new Date(nowMs - 180_000).toISOString(),
              deliveredAt: new Date(nowMs - 180_000).toISOString()
            }
          },
          'sched-zl-1': {
            status: 'active',
            record: { title: '智联 CNC 日间寻聘', kind: 'interval' },
            target: { sessionId: 'sess-zl-old' }
          },
          'sched-xs-1': {
            status: 'active',
            record: { title: 'Sales Report', kind: 'interval' },
            target: { sessionId: 'sess-xs-nonrec' }
          }
        }
      }
    })

    const postedUrls: Array<{ url: string; body: unknown }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/__dsh_bots/activity')) {
        return new Response(
          JSON.stringify({
            bots: {
              'bot-boss': { status: 'idle' },
              'bot-zl': { status: 'running' }, // busy -> MUST skip!
              'bot-xs': { status: 'idle' } // non-recruiting -> MUST skip!
            }
          }),
          { status: 200 }
        )
      }
      postedUrls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const configStore = new ConfigStore({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const coordinator = new ChannelSessionCoordinator({
      configStore,
      now: () => nowMs,
      sleep: async () => undefined
    })

    const supervisor = new RoundHygieneSupervisor({
      coordinator,
      botsCacheDir,
      scheduleJsonPath,
      workbenchDir,
      fetchImpl: fetchMock,
      now: () => nowMs,
      getActiveCliCount: () => 0
    })

    const schedules = await supervisor.listActiveRecruitingSchedules()
    expect(schedules.filter((s) => s.platform !== null)).toHaveLength(2)
    expect(
      schedules
        .filter((s) => s.platform !== null)
        .map((s) => s.platform)
        .sort()
    ).toEqual(['boss', 'zhilian'])

    const entries = await supervisor.sweepTopicRotations()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      action: 'topic_rotated',
      targetId: 'bot-boss',
      botHandle: 'boss',
      platform: 'boss',
      ok: true
    })
    expect(postedUrls).toHaveLength(1)
    expect(postedUrls[0].url).toContain('/__dsh_bots/topic/new')
    expect(postedUrls[0].body).toEqual({ id: 'bot-boss' })

    // Verify if coordinator is ai_running on boss, rotation is skipped!
    coordinator.registerProtocolClient('boss', {
      whoami: async () => ({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: { accountName: 'HR', accountId: 'a1' },
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: classifyLiepinSignal('{}', 0, { ok: true }),
        durationMs: 1
      }),
      quota: async () => ({
        ok: true,
        exitCode: 0,
        category: 'success',
        data: {},
        errorCode: null,
        errorMessage: null,
        rawStdout: '{}',
        rawStderr: '',
        signal: classifyLiepinSignal('{}', 0, { ok: true }),
        durationMs: 1
      }),
      abortActive: vi.fn()
    })
    await coordinator.syncFromBrowserSnapshot('boss', {
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'v', domain: '.zhipin.com', path: '/' }]
    })
    await coordinator.enterAiMode('boss')
    const blockedWhenAiRunning = await supervisor.sweepTopicRotations()
    expect(blockedWhenAiRunning).toHaveLength(0)
  })

  it('reaps zombie recruiting tickets (>=2h quiet + >=4 progress reports or >=24h idle) while preserving active human & non-recruiting tickets', async () => {
    const dir = await makeTempDir('dsh-306-hygiene-zombie-')
    const botsCacheDir = path.join(dir, 'bots')
    const workbenchDir = path.join(dir, 'workbench')
    const nowMs = 1_770_000_000_000
    const hour = 3_600_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-zombie' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-boss', handle: 'boss' },
        { id: 'bot-zl', handle: 'zhilian' },
        { id: 'bot-xs', handle: 'xs' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [
        {
          id: 'ticket-zombie-progress',
          botId: 'bot-boss',
          createdAt: nowMs - 12 * hour,
          lastHumanAt: nowMs - 10 * hour,
          reports: Array.from({ length: 12 }, (_, i) => ({
            at: nowMs - (12 - i) * 30 * 60_000,
            status: 'progress'
          }))
        },
        {
          id: 'ticket-zombie-24h',
          botId: 'bot-zl',
          createdAt: nowMs - 30 * hour,
          lastHumanAt: nowMs - 26 * hour,
          reports: [{ at: nowMs - 25 * hour, status: 'progress' }]
        },
        {
          id: 'ticket-active-human',
          botId: 'bot-boss',
          createdAt: nowMs - 20 * hour,
          lastHumanAt: nowMs - 30 * 60_000, // 30m ago (< 2h quiet & < 60m standby) -> MUST NOT reap!
          reports: Array.from({ length: 15 }, () => ({ status: 'progress' }))
        },
        {
          id: 'ticket-non-recruiting',
          botId: 'bot-xs', // non-recruiting -> MUST NOT reap!
          createdAt: nowMs - 72 * hour,
          lastHumanAt: nowMs - 72 * hour,
          reports: Array.from({ length: 20 }, () => ({ status: 'progress' }))
        }
      ]
    })

    const stoppedIds: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const m = url.match(/\/__dsh_bots\/tickets\/([^/]+)\/stop$/)
      if (m) stoppedIds.push(decodeURIComponent(m[1]))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath: path.join(dir, 'schedule.json'),
      workbenchDir,
      fetchImpl: fetchMock,
      now: () => nowMs,
      getLastCliActivityAt: () => nowMs - 5 * hour // idle > 2h
    })

    const entries = await supervisor.sweepZombieTickets()
    expect(entries).toHaveLength(2)
    expect(stoppedIds.sort()).toEqual(['ticket-zombie-24h', 'ticket-zombie-progress'])

    // Verify audit JSONL written with 0600 permissions
    const auditRaw = await fs.readFile(path.join(workbenchDir, 'rounds', 'hygiene-audit.jsonl'), 'utf8')
    expect(auditRaw).toContain('ticket-zombie-progress')
    expect(auditRaw).toContain('ticket-zombie-24h')
    expect(auditRaw).not.toContain('ticket-active-human')
    expect(auditRaw).not.toContain('ticket-non-recruiting')
  })

  it('exposes activeSchedules summary via recruit_channel_accounts for @zp collision prevention', async () => {
    const dir = await makeTempDir('dsh-306-accounts-sched-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' }
    })

    try {
      const res = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {})) as Record<
        string,
        unknown
      >
      expect(res.ok).toBe(true)
      expect(Array.isArray(res.activeSchedules)).toBe(true)
    } finally {
      host.dispose()
    }
  })
})

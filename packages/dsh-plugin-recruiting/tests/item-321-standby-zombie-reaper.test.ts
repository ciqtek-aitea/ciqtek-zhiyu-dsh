import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ZOMBIE_CLI_IDLE_HOURS,
  DEFAULT_ZOMBIE_MAX_AGE_HOURS,
  DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS,
  DEFAULT_ZOMBIE_QUIET_HOURS,
  DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS,
  DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES,
  RoundHygieneSupervisor,
  isStandbyProgressReportText
} from '../src/host/services/round-hygiene-supervisor.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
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

describe('Item #321: Fast standby zombie ticket reaper + active-CLI guard + anti-standby bot rules', () => {
  it('exposes tightened zombie defaults and accurate standby progress text matcher', () => {
    expect(DEFAULT_ZOMBIE_QUIET_HOURS).toBe(2)
    expect(DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS).toBe(4)
    expect(DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES).toBe(60)
    expect(DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS).toBe(3)
    expect(DEFAULT_ZOMBIE_MAX_AGE_HOURS).toBe(24)
    expect(DEFAULT_ZOMBIE_CLI_IDLE_HOURS).toBe(2)

    // Positive standby polling messages (including real incident tznypm9hv)
    expect(isStandbyProgressReportText('待命中，等您放行...未下载、未打招呼、未耗点')).toBe(true)
    expect(isStandbyProgressReportText('继续待命，等待HR确认切换企业主体')).toBe(true)
    expect(isStandbyProgressReportText('等您放行后再继续推进智联搜索')).toBe(true)
    expect(isStandbyProgressReportText('等您确认是否切换账号后继续')).toBe(true)
    expect(isStandbyProgressReportText('等待用人部门放行中')).toBe(true)
    expect(isStandbyProgressReportText('本轮巡检无新增未读与候选人')).toBe(true)
    expect(isStandbyProgressReportText('待命中\n未下载、未打招呼、未耗点')).toBe(true)

    // Negative productive progress reports (must NOT trigger standby detector)
    expect(isStandbyProgressReportText('已完成第 1 批 5 位候选人打招呼并落盘，正在翻第 2 页')).toBe(false)
    expect(isStandbyProgressReportText('正在读取智联在线简历（已完成 8/15），继续串行筛选')).toBe(false)
    expect(isStandbyProgressReportText('已下载 3 份本人附件原件入校准台，继续处理剩余未读')).toBe(false)
    expect(isStandbyProgressReportText('')).toBe(false)
    expect(isStandbyProgressReportText('   ')).toBe(false)
    expect(isStandbyProgressReportText(null)).toBe(false)
    expect(isStandbyProgressReportText(undefined)).toBe(false)
  })

  it('fast-reaps standby progress loops (>=60m quiet, >=3 trailing progress, last 2 standby) including real incident tznypm9hv', async () => {
    const dir = await makeTempDir('dsh-321-standby-loop-')
    const botsCacheDir = path.join(dir, 'bots')
    const workbenchDir = path.join(dir, 'workbench')
    const nowMs = 1_797_340_000_000
    const min = 60_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-321' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-zl', handle: 'zhilian' },
        { id: 'bot-boss', handle: 'boss' },
        { id: 'bot-lp', handle: 'liepin' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [
        {
          // Exact replay of real-world incident tznypm9hv (zhilian, 4h+ quiet, 6 standby progress reports)
          id: 'tznypm9hv',
          botId: 'bot-zl',
          createdAt: nowMs - 250 * min,
          lastHumanAt: nowMs - 246 * min,
          reports: [
            { at: nowMs - 122 * min, status: 'progress', text: '待命中，等您放行...未下载、未打招呼、未耗点' },
            { at: nowMs - 100 * min, status: 'progress', text: '待命中，等您放行...未下载、未打招呼、未耗点' },
            { at: nowMs - 75 * min, status: 'progress', text: '继续待命，等您放行...未下载、未打招呼、未耗点' },
            { at: nowMs - 50 * min, status: 'progress', text: '继续待命，等您放行...未下载、未打招呼、未耗点' },
            { at: nowMs - 25 * min, status: 'progress', text: '待命中，等您放行...未下载、未打招呼、未耗点' },
            { at: nowMs - 1 * min, status: 'progress', text: '待命中，等您放行...未下载、未打招呼、未耗点' }
          ]
        },
        {
          // Minimal fast standby boundary: 65m quiet (< 2h), 3 trailing progress reports, last 2 standby
          id: 'ticket-standby-boundary',
          botId: 'bot-boss',
          createdAt: nowMs - 70 * min,
          lastRequesterAt: nowMs - 65 * min,
          reports: [
            { at: nowMs - 55 * min, status: 'progress', text: '已完成首轮 4 人筛选并准备进入下一批' },
            { at: nowMs - 30 * min, status: 'progress', summary: '待命中，等待HR确认切换主体' },
            { at: nowMs - 5 * min, status: 'progress', body: '继续待命，等您放行后执行' }
          ]
        },
        {
          // Productive non-standby ticket at 90m quiet (3 reports) -> MUST NOT be reaped!
          id: 'ticket-productive-90m',
          botId: 'bot-lp',
          createdAt: nowMs - 95 * min,
          lastHumanAt: nowMs - 90 * min,
          reports: [
            { at: nowMs - 60 * min, status: 'progress', text: '已读取 6 份简历，完成 2 人打招呼' },
            { at: nowMs - 30 * min, status: 'progress', text: '已读取 10 份简历，完成 4 人打招呼' },
            { at: nowMs - 5 * min, status: 'progress', text: '继续翻下一页筛选候选人' }
          ]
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
      getActiveCliCount: () => 0
    })

    const entries = await supervisor.sweepZombieTickets()
    expect(entries).toHaveLength(2)
    expect(stoppedIds.sort()).toEqual(['ticket-standby-boundary', 'tznypm9hv'])

    const byId = new Map(entries.map((e) => [e.targetId, e]))
    expect(byId.get('tznypm9hv')?.reason).toMatch(/^zombie_standby_loop\(quietMinutes=246,trailingProgress=6\)$/)
    expect(byId.get('ticket-standby-boundary')?.reason).toMatch(
      /^zombie_standby_loop\(quietMinutes=65,trailingProgress=3\)$/
    )

    const auditRaw = await fs.readFile(path.join(workbenchDir, 'rounds', 'hygiene-audit.jsonl'), 'utf8')
    expect(auditRaw).toContain('zombie_standby_loop')
    expect(auditRaw).not.toContain('ticket-productive-90m')
  })

  it('reaps general progress loops at tightened defaults (>=2h quiet, >=4 trailing progress) and preserves zombie_aged_idle', async () => {
    const dir = await makeTempDir('dsh-321-general-loop-')
    const botsCacheDir = path.join(dir, 'bots')
    const nowMs = 1_797_340_000_000
    const min = 60_000
    const hour = 3_600_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-321' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-zl', handle: 'zhilian' },
        { id: 'bot-51', handle: 'job51' },
        { id: 'bot-boss', handle: 'boss' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [
        {
          // Exactly 2h quiet + 4 trailing non-standby progress reports -> zombie_progress_loop
          id: 'ticket-general-2h-4rep',
          botId: 'bot-zl',
          createdAt: nowMs - 150 * min,
          lastHumanAt: nowMs - 2 * hour,
          reports: [
            { at: nowMs - 100 * min, status: 'progress', text: '推进第 1 页搜索' },
            { at: nowMs - 75 * min, status: 'progress', text: '推进第 2 页搜索' },
            { at: nowMs - 50 * min, status: 'progress', text: '推进第 3 页搜索' },
            { at: nowMs - 25 * min, status: 'progress', text: '推进第 4 页搜索' }
          ]
        },
        {
          // Aged >= 24h, quiet >= 2h, CLI idle >= 2h, only 1 progress report -> zombie_aged_idle
          id: 'ticket-aged-24h',
          botId: 'bot-51',
          createdAt: nowMs - 26 * hour,
          lastHumanAt: nowMs - 3 * hour,
          reports: [{ at: nowMs - 2 * hour, status: 'progress', text: '已启动寻聘' }]
        },
        {
          // Aged >= 24h, but human replied 70m ago (< 2h quiet) and not standby -> MUST NOT reap!
          id: 'ticket-aged-recent-human',
          botId: 'bot-boss',
          createdAt: nowMs - 30 * hour,
          lastHumanAt: nowMs - 70 * min,
          reports: [{ at: nowMs - 40 * min, status: 'progress', text: '按新指令继续筛选' }]
        }
      ]
    })

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof globalThis.fetch

    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath: path.join(dir, 'schedule.json'),
      fetchImpl: fetchMock,
      now: () => nowMs,
      getActiveCliCount: () => 0,
      getLastCliActivityAt: () => nowMs - 4 * hour
    })

    const entries = await supervisor.sweepZombieTickets()
    expect(entries).toHaveLength(2)
    const byId = new Map(entries.map((e) => [e.targetId, e]))
    expect(byId.get('ticket-general-2h-4rep')?.reason).toBe('zombie_progress_loop(quietHours=2,trailingProgress=4)')
    expect(byId.get('ticket-aged-24h')?.reason).toBe('zombie_aged_idle(ageHours=26,quietHours=3)')
    expect(byId.has('ticket-aged-recent-human')).toBe(false)
  })

  it('never stops a ticket for a platform with active CLI work (getActiveCliCount > 0)', async () => {
    const dir = await makeTempDir('dsh-321-active-cli-guard-')
    const botsCacheDir = path.join(dir, 'bots')
    const nowMs = 1_797_340_000_000
    const hour = 3_600_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-321' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-zl', handle: 'zhilian' },
        { id: 'bot-boss', handle: 'boss' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [
        {
          // Qualifies for ALL 3 zombie rules, but zhilian has active CLI = 1 -> MUST NOT kill!
          id: 'ticket-zl-active-cli',
          botId: 'bot-zl',
          createdAt: nowMs - 30 * hour,
          lastHumanAt: nowMs - 5 * hour,
          reports: Array.from({ length: 6 }, () => ({
            status: 'progress',
            text: '待命中，等您放行...未下载、未打招呼、未耗点'
          }))
        },
        {
          // boss has active CLI = 0 -> SHOULD be stopped cleanly
          id: 'ticket-boss-idle-cli',
          botId: 'bot-boss',
          createdAt: nowMs - 3 * hour,
          lastHumanAt: nowMs - 3 * hour,
          reports: Array.from({ length: 4 }, () => ({
            status: 'progress',
            text: '待命中，等您放行'
          }))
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
      fetchImpl: fetchMock,
      now: () => nowMs,
      getActiveCliCount: (platform) => (platform === 'zhilian' ? 1 : 0),
      getLastCliActivityAt: () => nowMs - 5 * hour
    })

    const entries = await supervisor.sweepZombieTickets()
    expect(entries).toHaveLength(1)
    expect(stoppedIds).toEqual(['ticket-boss-idle-cli'])
    expect(entries[0]).toMatchObject({
      targetId: 'ticket-boss-idle-cli',
      platform: 'boss',
      ok: true
    })
  })

  it('does not false-kill short rounds, <3 progress reports, non-consecutive standby, or non-progress trailing reports', async () => {
    const dir = await makeTempDir('dsh-321-no-false-kills-')
    const botsCacheDir = path.join(dir, 'bots')
    const nowMs = 1_797_340_000_000
    const min = 60_000

    await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17878, token: 'tok-321' })
    await writeJson(path.join(botsCacheDir, 'bots.json'), {
      bots: [
        { id: 'bot-zl', handle: 'zhilian' },
        { id: 'bot-xs', handle: 'xs' }
      ]
    })
    await writeJson(path.join(botsCacheDir, 'tickets.json'), {
      tickets: [
        {
          // Quiet 55m (< 60m standby threshold)
          id: 't-quiet-55m',
          botId: 'bot-zl',
          createdAt: nowMs - 58 * min,
          lastHumanAt: nowMs - 55 * min,
          reports: Array.from({ length: 4 }, () => ({
            status: 'progress',
            text: '待命中，等您放行'
          }))
        },
        {
          // Only 2 trailing progress reports (< 3 standby threshold) at 90m quiet
          id: 't-only-2-reports',
          botId: 'bot-zl',
          createdAt: nowMs - 95 * min,
          lastHumanAt: nowMs - 90 * min,
          reports: [
            { status: 'progress', text: '待命中，等您放行' },
            { status: 'progress', text: '继续待命，等您放行' }
          ]
        },
        {
          // 3 trailing progress reports at 90m quiet, but only the LAST 1 is standby (second-to-last was productive)
          id: 't-only-last-1-standby',
          botId: 'bot-zl',
          createdAt: nowMs - 95 * min,
          lastHumanAt: nowMs - 90 * min,
          reports: [
            { status: 'progress', text: '待命中，等您放行' },
            { status: 'progress', text: '刚完成第 2 批 5 人简历筛选并打招呼' },
            { status: 'progress', text: '待命中，等您放行' }
          ]
        },
        {
          // 3 non-standby progress reports at 150m quiet (< 4 general threshold)
          id: 't-3-nonstandby-150m',
          botId: 'bot-zl',
          createdAt: nowMs - 160 * min,
          lastHumanAt: nowMs - 150 * min,
          reports: [
            { status: 'progress', text: '完成第 1 批筛选' },
            { status: 'progress', text: '完成第 2 批筛选' },
            { status: 'progress', text: '完成第 3 批筛选' }
          ]
        },
        {
          // Trailing report is blocked (not progress), so trailingProgressCount === 0
          id: 't-trailing-blocked',
          botId: 'bot-zl',
          createdAt: nowMs - 240 * min,
          lastHumanAt: nowMs - 200 * min,
          reports: [
            { status: 'progress', text: '待命中' },
            { status: 'progress', text: '待命中' },
            { status: 'progress', text: '待命中' },
            { status: 'blocked', text: '风控验证，已结单等待 HR 解除' }
          ]
        },
        {
          // Non-recruiting bot (@xs) -> never touched
          id: 't-non-recruiting',
          botId: 'bot-xs',
          createdAt: nowMs - 600 * min,
          lastHumanAt: nowMs - 600 * min,
          reports: Array.from({ length: 8 }, () => ({ status: 'progress', text: '待命中，等您放行' }))
        }
      ]
    })

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof globalThis.fetch

    const supervisor = new RoundHygieneSupervisor({
      botsCacheDir,
      scheduleJsonPath: path.join(dir, 'schedule.json'),
      fetchImpl: fetchMock,
      now: () => nowMs,
      getActiveCliCount: () => 0
    })

    const entries = await supervisor.sweepZombieTickets()
    expect(entries).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('enforces the anti-standby iron rule across bots-team.json, AGENTS.md, and all 5 SKILL.md manuals', async () => {
    const botsTeamRaw = await fs.readFile(path.join(REPO_ROOT, 'presets/bots-team.json'), 'utf8')
    const botsTeam = JSON.parse(botsTeamRaw) as {
      primary: { persona: string }
      commonRules: string
      specialists: Array<{ handle: string; specificRules: string }>
    }

    const assertAntiStandbyRule = (label: string, content: string): void => {
      expect(content, `${label} missing anti-standby heading`).toContain('严禁「待命续命」空转烧 Token')
      expect(content, `${label} missing done/blocked close requirement`).toContain('status: "done"')
      expect(content, `${label} missing blocked close requirement`).toContain('status: "blocked"')
      expect(content, `${label} missing 25-min standby prohibition`).toContain('25 分钟空转唤醒')
    }

    assertAntiStandbyRule('bots-team.json primary.persona', botsTeam.primary.persona)
    assertAntiStandbyRule('bots-team.json commonRules', botsTeam.commonRules)
    const beisen = botsTeam.specialists.find((s) => s.handle === 'beisen')
    expect(beisen).toBeDefined()
    assertAntiStandbyRule('bots-team.json beisen.specificRules', beisen!.specificRules)

    const markdownFiles = [
      'presets/zhiyu-recruiting/AGENTS.md',
      'presets/skills/zp-dispatch-playbook/SKILL.md',
      'presets/skills/boss-cli-manual/SKILL.md',
      'presets/skills/zhilian-cli-manual/SKILL.md',
      'presets/skills/liepin-cli-manual/SKILL.md',
      'presets/skills/51job-cli-manual/SKILL.md'
    ]

    for (const rel of markdownFiles) {
      const text = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')
      assertAntiStandbyRule(rel, text)
    }
  })
})

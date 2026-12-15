import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS,
  DEFAULT_ZOMBIE_QUIET_HOURS,
  DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS,
  DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES,
  RoundHygieneSupervisor,
  isStandbyProgressReportText
} from '../src/host/services/round-hygiene-supervisor.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export type Item321EvalId = 'E-321-01' | 'E-321-02'

export interface Item321EvalCaseResult {
  id: Item321EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item321GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item321EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: Item321EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item321EvalCaseResult> {
  const startedAt = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - startedAt, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-321-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runItem321GoldenEvalSuite(): Promise<Item321GoldenEvalReport> {
  const cases: Item321EvalCaseResult[] = []

  // E-321-01: Fast standby progress-loop reaper + tightened 2h/4-report general loop + active-CLI safety guard
  cases.push(
    await runCase(
      'E-321-01',
      '僵尸待命工单快速清理（60m+3次待命 progress 秒收尾 / 2h+4次通用 progress 收尾 / 活跃 CLI 零误杀）',
      async () =>
        withTempDir(async (dir) => {
          assert(DEFAULT_ZOMBIE_QUIET_HOURS === 2, `expected DEFAULT_ZOMBIE_QUIET_HOURS=2, got ${DEFAULT_ZOMBIE_QUIET_HOURS}`)
          assert(
            DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS === 4,
            `expected DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS=4, got ${DEFAULT_ZOMBIE_MIN_PROGRESS_REPORTS}`
          )
          assert(
            DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES === 60,
            `expected DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES=60, got ${DEFAULT_ZOMBIE_STANDBY_QUIET_MINUTES}`
          )
          assert(
            DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS === 3,
            `expected DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS=3, got ${DEFAULT_ZOMBIE_STANDBY_MIN_REPORTS}`
          )

          const botsDir = path.join(dir, 'bots')
          const nowMs = 1_797_340_000_000
          const min = 60_000
          const hour = 3_600_000

          await fs.mkdir(botsDir, { recursive: true })
          await fs.writeFile(path.join(botsDir, 'mobile.json'), JSON.stringify({ port: 17878, token: 'eval-321' }))
          await fs.writeFile(
            path.join(botsDir, 'bots.json'),
            JSON.stringify({
              bots: [
                { id: 'bot-zl', handle: 'zhilian' },
                { id: 'bot-boss', handle: 'boss' },
                { id: 'bot-lp', handle: 'liepin' },
                { id: 'bot-51', handle: 'job51' }
              ]
            })
          )
          await fs.writeFile(
            path.join(botsDir, 'tickets.json'),
            JSON.stringify({
              tickets: [
                {
                  id: 'tznypm9hv',
                  botId: 'bot-zl',
                  createdAt: nowMs - 80 * min,
                  lastHumanAt: nowMs - 70 * min,
                  reports: [
                    { at: nowMs - 55 * min, status: 'progress', text: '首轮筛选已完成' },
                    { at: nowMs - 30 * min, status: 'progress', text: '待命中，等您放行...未下载、未打招呼、未耗点' },
                    { at: nowMs - 5 * min, status: 'progress', text: '继续待命，等您放行...未下载、未打招呼、未耗点' }
                  ]
                },
                {
                  id: 't-general-2h',
                  botId: 'bot-boss',
                  createdAt: nowMs - 150 * min,
                  lastHumanAt: nowMs - 2 * hour,
                  reports: Array.from({ length: 4 }, (_, i) => ({
                    at: nowMs - (4 - i) * 25 * min,
                    status: 'progress',
                    text: `继续翻页处理第 ${i + 1} 批`
                  }))
                },
                {
                  id: 't-active-cli-protected',
                  botId: 'bot-lp',
                  createdAt: nowMs - 5 * hour,
                  lastHumanAt: nowMs - 4 * hour,
                  reports: Array.from({ length: 6 }, () => ({
                    status: 'progress',
                    text: '待命中，等您放行'
                  }))
                },
                {
                  id: 't-productive-short',
                  botId: 'bot-51',
                  createdAt: nowMs - 85 * min,
                  lastHumanAt: nowMs - 80 * min,
                  reports: [
                    { status: 'progress', text: '正在逐人读取前程无忧简历（3/10）' },
                    { status: 'progress', text: '已完成 2 人打招呼，继续推进' },
                    { status: 'progress', text: '正在读取下一位候选人简历' }
                  ]
                }
              ]
            })
          )

          const stoppedIds: string[] = []
          const supervisor = new RoundHygieneSupervisor({
            botsCacheDir: botsDir,
            scheduleJsonPath: path.join(dir, 'schedule.json'),
            workbenchDir: path.join(dir, 'wb'),
            now: () => nowMs,
            getActiveCliCount: (p) => (p === 'liepin' ? 1 : 0),
            fetchImpl: async (input) => {
              const m = String(input).match(/\/__dsh_bots\/tickets\/([^/]+)\/stop$/)
              if (m) stoppedIds.push(decodeURIComponent(m[1]))
              return new Response(JSON.stringify({ ok: true }), { status: 200 })
            }
          })

          const entries = await supervisor.sweepZombieTickets()
          assert(entries.length === 2, `expected 2 reaped tickets, got ${entries.length}`)
          assert(
            stoppedIds.sort().join(',') === 't-general-2h,tznypm9hv',
            `unexpected stopped tickets: ${stoppedIds.join(',')}`
          )
          const byId = new Map(entries.map((e) => [e.targetId, e]))
          assert(
            byId.get('tznypm9hv')?.reason.startsWith('zombie_standby_loop('),
            `expected zombie_standby_loop reason, got ${byId.get('tznypm9hv')?.reason}`
          )
          assert(
            byId.get('t-general-2h')?.reason.startsWith('zombie_progress_loop('),
            `expected zombie_progress_loop reason, got ${byId.get('t-general-2h')?.reason}`
          )
          return 'tznypm9hv 待命循环 70m 即以 zombie_standby_loop 收尾，2h/4次通用 progress 以 zombie_progress_loop 收尾，活跃 CLI 与正常推进工单零误杀'
        })
    )
  )

  // E-321-02: Standby detector precision/recall + anti-standby iron rule parity across presets & all 5 SKILL.md manuals
  cases.push(
    await runCase(
      'E-321-02',
      '待命文本识别器零误判 + bots-team.json / AGENTS.md / 5 份 SKILL.md 全面落地严禁「待命续命」铁律',
      async () => {
        const positives = [
          '待命中，等您放行...未下载、未打招呼、未耗点',
          '继续待命，等待HR确认切换主体',
          '等您确认后再继续寻聘',
          '本轮巡检无新增候选人'
        ]
        const negatives = [
          '已完成第 1 批 5 人打招呼，正在翻第 2 页',
          '已下载 3 份附件简历原件入校准台',
          '',
          null
        ]
        for (const text of positives) {
          assert(isStandbyProgressReportText(text), `standby text should match: ${text}`)
        }
        for (const text of negatives) {
          assert(!isStandbyProgressReportText(text), `productive/empty text must not match: ${String(text)}`)
        }

        const botsTeam = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'presets/bots-team.json'), 'utf8')) as {
          primary: { persona: string }
          commonRules: string
          specialists: Array<{ handle: string; specificRules: string }>
        }
        const beisen = botsTeam.specialists.find((s) => s.handle === 'beisen')
        assert(beisen, 'beisen specialist missing in presets/bots-team.json')

        const targets: Array<{ label: string; text: string }> = [
          { label: 'bots-team.json(primary.persona)', text: botsTeam.primary.persona },
          { label: 'bots-team.json(commonRules)', text: botsTeam.commonRules },
          { label: 'bots-team.json(beisen.specificRules)', text: beisen.specificRules }
        ]
        for (const rel of [
          'presets/zhiyu-recruiting/AGENTS.md',
          'presets/skills/zp-dispatch-playbook/SKILL.md',
          'presets/skills/boss-cli-manual/SKILL.md',
          'presets/skills/zhilian-cli-manual/SKILL.md',
          'presets/skills/liepin-cli-manual/SKILL.md',
          'presets/skills/51job-cli-manual/SKILL.md'
        ]) {
          targets.push({ label: rel, text: await fs.readFile(path.join(REPO_ROOT, rel), 'utf8') })
        }

        for (const t of targets) {
          assert(
            t.text.includes('严禁「待命续命」空转烧 Token') &&
              t.text.includes('status: "done"') &&
              t.text.includes('status: "blocked"') &&
              t.text.includes('25 分钟空转唤醒'),
            `${t.label} missing Item #321 anti-standby iron rule`
          )
        }
        return '待命文本识别器 4/4 正例命中 + 4/4 负例零误判；bots-team.json（总控+通用+北森）、AGENTS.md 与 5 份 SKILL.md 全部落地防待命续命铁律'
      }
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)
  return {
    suite: 'Item #321 Standby Zombie Ticket Reaper & Anti-Standby Rules Eval (E-321-01~02)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

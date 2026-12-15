import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AI_RUNNING_STATE_MEANING,
  IDLE_HUMAN_GUI_STATE_MEANING,
  buildRecruitingDshToolSpecs,
  computeSlotAiReadiness,
  createRecruitingHostPlugin,
  evaluatePreExecuteGuard,
  type ChannelAccountsToolResult,
  type CommandExecutor
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export interface Item315EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item315EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item315EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item315EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-315-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeEvalCliExecutor(): CommandExecutor {
  return async (req) => {
    const argsStr = req.args.join(' ')
    if (argsStr.includes('doctor')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            ready: true,
            configured: true,
            accountBound: true,
            issues: [],
            platformStop: { present: false }
          }
        }),
        stderr: ''
      }
    }
    if (argsStr.includes('whoami')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            authenticated: true,
            accountName: 'Eval Recruiter',
            accountId: 'acc_eval_315',
            companyName: 'Eval Co'
          }
        }),
        stderr: ''
      }
    }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
  }
}

export async function runItem315GoldenEvalSuite(): Promise<Item315EvalReport> {
  const cases: Item315EvalCaseResult[] = []

  // E-315-01: computeSlotAiReadiness authoritative state matrix
  cases.push(
    await runCase(
      'E-315-01',
      'computeSlotAiReadiness 精确区分空闲 human_gui 就绪态与各类真阻塞态',
      async () => {
        const idle = computeSlotAiReadiness({ state: 'human_gui', lockMode: 'idle', hasHold: false })
        assert(idle.aiCanExecute === true, 'idle human_gui must have aiCanExecute=true')
        assert(idle.aiReadyToTakeover === true, 'idle human_gui must have aiReadyToTakeover=true')
        assert(idle.blockedByHuman === false, 'idle human_gui must have blockedByHuman=false')
        assert(idle.blockedReason === null, 'idle human_gui must have blockedReason=null')
        assert(idle.stateMeaning === IDLE_HUMAN_GUI_STATE_MEANING, 'unexpected idle stateMeaning')

        const running = computeSlotAiReadiness({ state: 'ai_running', lockMode: 'auto_turn' })
        assert(running.aiCanExecute === true && running.aiReadyToTakeover === false, 'ai_running mismatch')
        assert(running.stateMeaning === AI_RUNNING_STATE_MEANING, 'unexpected ai_running stateMeaning')

        const pausedRisk = computeSlotAiReadiness({ state: 'paused_risk' })
        assert(pausedRisk.aiCanExecute === false && pausedRisk.blockedByHuman === true, 'paused_risk mismatch')

        const loggedOut = computeSlotAiReadiness({ state: 'logged_out' })
        assert(loggedOut.aiCanExecute === false && loggedOut.blockedByHuman === true, 'logged_out mismatch')

        const manualTakeover = computeSlotAiReadiness({
          state: 'human_gui',
          lockMode: 'manual_human_takeover'
        })
        assert(
          manualTakeover.aiCanExecute === false &&
            manualTakeover.blockedByHuman === true &&
            manualTakeover.blockedReason === 'MANUAL_HUMAN_TAKEOVER',
          'manual_human_takeover must remain blocked'
        )

        const staleLock = computeSlotAiReadiness({ state: 'human_gui', hasStaleLock: true })
        assert(staleLock.aiCanExecute === false && staleLock.blockedByHuman === true, 'staleLock mismatch')

        const held = computeSlotAiReadiness({ state: 'human_gui', hasHold: true })
        assert(held.aiCanExecute === false && held.blockedByHuman === true, 'hasHold mismatch')

        const disabled = computeSlotAiReadiness({ state: 'human_gui', platformDisabled: true })
        assert(
          disabled.aiCanExecute === false && disabled.blockedByHuman === false,
          'platformDisabled mismatch'
        )

        return '8 类槽位状态（idle human_gui / ai_running / paused_risk / logged_out / manual_human_takeover / hasHold / staleLock / platformDisabled）100% 精准判定'
      }
    )
  )

  // E-315-02: recruit_channel_accounts live readiness + intact genuine human takeover protection
  cases.push(
    await runCase(
      'E-315-02',
      'recruit_channel_accounts 返回全量就绪字段且保留显式人工接管硬拦截保护',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'workspace'),
            platformStateRoot: path.join(dir, 'state'),
            cliExecutor: makeEvalCliExecutor(),
            skipMobileBridge: true,
            handoverCooldownRangeMs: [0, 0]
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', {
              platform: 'boss',
              capturedAt: new Date().toISOString(),
              url: 'https://www.zhipin.com/web/chat/index',
              cookies: [
                { name: 'wt2', value: 'eval_wt2', domain: '.zhipin.com', path: '/' },
                { name: 'bst', value: 'eval_bst', domain: '.zhipin.com', path: '/' }
              ]
            })
            const idleAccounts = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
              platform: 'boss'
            })) as ChannelAccountsToolResult
            const slot = idleAccounts.slots[0]
            const byPlatSlot = idleAccounts.byPlatform.boss?.[0]
            assert(slot && byPlatSlot, 'expected boss slot in slots and byPlatform')
            assert(
              slot.state === 'human_gui' &&
                slot.aiCanExecute === true &&
                slot.aiReadyToTakeover === true &&
                slot.blockedByHuman === false &&
                slot.blockedReason === null &&
                slot.stateMeaning === IDLE_HUMAN_GUI_STATE_MEANING,
              'idle boss slot missing expected readiness fields'
            )
            assert(
              byPlatSlot.aiCanExecute === true && byPlatSlot.aiReadyToTakeover === true,
              'byPlatform.boss slot missing readiness fields'
            )

            // Genuine explicit human takeover remains 100% protected
            await host.coordinator.takeOverToHuman('boss', { manualTakeover: true })
            const blockedAccounts = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
              platform: 'boss'
            })) as ChannelAccountsToolResult
            assert(
              blockedAccounts.slots[0]?.aiCanExecute === false &&
                blockedAccounts.slots[0]?.blockedByHuman === true &&
                blockedAccounts.slots[0]?.blockedReason === 'MANUAL_HUMAN_TAKEOVER',
              'explicit manual_human_takeover must block AI execution'
            )
            const guard = await evaluatePreExecuteGuard(
              'recruit_channel_search',
              { platform: 'boss', jobId: 'job-eval', input: { keyword: 'FPGA' } },
              host.coordinator
            )
            assert(
              guard.allowed === false && guard.code === 'CHANNEL_HUMAN_TAKEOVER_ACTIVE',
              'pre-execute guard must still block explicit manual_human_takeover'
            )

            return '空闲 human_gui 返回 aiCanExecute=true / aiReadyToTakeover=true，显式人工接管保持 CHANNEL_HUMAN_TAKEOVER_ACTIVE 硬拦截'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-315-03: Tool description + all 7 bot presets & manuals parity
  cases.push(
    await runCase(
      'E-315-03',
      'recruit_channel_accounts 工具描述与 7 份 Bot 预设/手册全量植入空闲 human_gui 判读铁律',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'workspace'),
            platformStateRoot: path.join(dir, 'state'),
            cliExecutor: makeEvalCliExecutor(),
            skipMobileBridge: true
          })
          try {
            const regDesc = host.toolRegistry.getTool('recruit_channel_accounts')?.description ?? ''
            assert(
              regDesc.includes('human_gui') && regDesc.includes('aiCanExecute'),
              'registry recruit_channel_accounts description missing idle human_gui note'
            )
            const cordisSpecs = buildRecruitingDshToolSpecs(host, {
              ToolArgsError: class extends Error {},
              ToolExecutionError: class extends Error {}
            })
            const cordisDesc =
              cordisSpecs.find((s) => s.name === 'recruit_channel_accounts')?.description ?? ''
            assert(
              cordisDesc.includes('human_gui') && cordisDesc.includes('aiCanExecute'),
              'cordis recruit_channel_accounts description missing idle human_gui note'
            )

            const presetFiles = [
              'presets/bots-team.json',
              'presets/zhiyu-recruiting/AGENTS.md',
              'presets/skills/zp-dispatch-playbook/SKILL.md',
              'presets/skills/boss-cli-manual/SKILL.md',
              'presets/skills/zhilian-cli-manual/SKILL.md',
              'presets/skills/liepin-cli-manual/SKILL.md',
              'presets/skills/51job-cli-manual/SKILL.md'
            ]
            for (const rel of presetFiles) {
              const text = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')
              assert(
                text.includes('human_gui') &&
                  text.includes('aiCanExecute') &&
                  text.includes('正常空闲就绪'),
                `${rel} missing Item #315 idle human_gui rule`
              )
            }
            return `双层工具描述 + ${presetFiles.length}/7 份预设与手册全部通过 Item #315 铁律核验`
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #315 Idle human_gui Readiness Eval Suite (E-315-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

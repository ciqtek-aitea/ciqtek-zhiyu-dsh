import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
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

function makeSuccessCliExecutor(): CommandExecutor {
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
            accountName: 'Test Recruiter',
            accountId: 'acc_315_demo',
            companyName: 'Test Co'
          }
        }),
        stderr: ''
      }
    }
    if (argsStr.includes('quota')) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: { chatCredits: 50, resumeViewCredits: 30, activeJobCount: 3 }
        }),
        stderr: ''
      }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: {} }),
      stderr: ''
    }
  }
}

describe('Item #315: Idle human_gui readiness & anti-misread protection', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  async function makeTempDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-315-'))
    tempDirs.push(dir)
    return dir
  }

  describe('computeSlotAiReadiness state matrix', () => {
    it('classifies normal idle human_gui as aiCanExecute=true, aiReadyToTakeover=true, blockedByHuman=false', () => {
      const readiness = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        hasHold: false,
        hasStaleLock: false,
        platformDisabled: false
      })
      expect(readiness).toEqual({
        aiCanExecute: true,
        aiReadyToTakeover: true,
        blockedByHuman: false,
        blockedReason: null,
        stateMeaning: IDLE_HUMAN_GUI_STATE_MEANING
      })
      expect(readiness.stateMeaning).toContain('空闲就绪')
      expect(readiness.stateMeaning).toContain('不是人工接管阻塞')
      expect(readiness.stateMeaning).toContain('严禁要求 HR 点「继续 AI」')
    })

    it('classifies human_gui with undefined lockMode (initial synced idle state) as ready', () => {
      const readiness = computeSlotAiReadiness({
        state: 'human_gui',
        hasHold: false
      })
      expect(readiness.aiCanExecute).toBe(true)
      expect(readiness.aiReadyToTakeover).toBe(true)
      expect(readiness.blockedByHuman).toBe(false)
      expect(readiness.blockedReason).toBeNull()
    })

    it('classifies ai_running as aiCanExecute=true, aiReadyToTakeover=false, blockedByHuman=false', () => {
      const readiness = computeSlotAiReadiness({
        state: 'ai_running',
        lockMode: 'auto_turn',
        hasHold: false
      })
      expect(readiness).toEqual({
        aiCanExecute: true,
        aiReadyToTakeover: false,
        blockedByHuman: false,
        blockedReason: null,
        stateMeaning: AI_RUNNING_STATE_MEANING
      })
    })

    it('classifies paused_risk and intervention_required as aiCanExecute=false, blockedByHuman=true', () => {
      const pausedRisk = computeSlotAiReadiness({
        state: 'paused_risk',
        interventionCode: 'BOSS_RISK_CONFIRMATION_REQUIRED'
      })
      expect(pausedRisk.aiCanExecute).toBe(false)
      expect(pausedRisk.aiReadyToTakeover).toBe(false)
      expect(pausedRisk.blockedByHuman).toBe(true)
      expect(pausedRisk.blockedReason).toBe('BOSS_RISK_CONFIRMATION_REQUIRED')
      expect(pausedRisk.stateMeaning).toContain('风险暂停待验证')

      const intervention = computeSlotAiReadiness({
        state: 'intervention_required',
        interventionCode: 'CAPTCHA_REQUIRED',
        interventionReason: '触发滑块验证'
      })
      expect(intervention.aiCanExecute).toBe(false)
      expect(intervention.aiReadyToTakeover).toBe(false)
      expect(intervention.blockedByHuman).toBe(true)
      expect(intervention.blockedReason).toBe('CAPTCHA_REQUIRED')
      expect(intervention.stateMeaning).toContain('风险暂停待验证')
      expect(intervention.stateMeaning).toContain('触发滑块验证')
    })

    it('classifies logged_out as aiCanExecute=false, blockedByHuman=true', () => {
      const readiness = computeSlotAiReadiness({ state: 'logged_out' })
      expect(readiness.aiCanExecute).toBe(false)
      expect(readiness.aiReadyToTakeover).toBe(false)
      expect(readiness.blockedByHuman).toBe(true)
      expect(readiness.blockedReason).toBe('LOGGED_OUT')
      expect(readiness.stateMeaning).toContain('登录态失效待扫码')
    })

    it('classifies explicit manual_human_takeover (and humanTakeoverLock) as genuinely blockedByHuman=true', () => {
      const byLockMode = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'manual_human_takeover',
        hasHold: false
      })
      expect(byLockMode.aiCanExecute).toBe(false)
      expect(byLockMode.aiReadyToTakeover).toBe(false)
      expect(byLockMode.blockedByHuman).toBe(true)
      expect(byLockMode.blockedReason).toBe('MANUAL_HUMAN_TAKEOVER')
      expect(byLockMode.stateMeaning).toContain('HR 正在人工接管页面')

      const byFlag = computeSlotAiReadiness({
        state: 'human_gui',
        humanTakeoverLock: true
      })
      expect(byFlag.aiCanExecute).toBe(false)
      expect(byFlag.blockedByHuman).toBe(true)
      expect(byFlag.blockedReason).toBe('MANUAL_HUMAN_TAKEOVER')
    })

    it('classifies hasHold and blocking stop/risk workspaceWarning as aiCanExecute=false, blockedByHuman=true', () => {
      const byFlag = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        hasHold: true
      })
      expect(byFlag.aiCanExecute).toBe(false)
      expect(byFlag.aiReadyToTakeover).toBe(false)
      expect(byFlag.blockedByHuman).toBe(true)
      expect(byFlag.blockedReason).toBe('ACCOUNT_HOLD')
      expect(byFlag.stateMeaning).toContain('风险暂停待验证')

      const byWarning = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        workspaceWarning: {
          code: 'BOSS_PLATFORM_PAUSED',
          message: '账号处于暂停状态',
          canClearStop: true,
          isRiskHold: true
        }
      })
      expect(byWarning.aiCanExecute).toBe(false)
      expect(byWarning.blockedByHuman).toBe(true)
      expect(byWarning.blockedReason).toBe('BOSS_PLATFORM_PAUSED')
    })

    it('keeps dead hasStaleLock non-blocking while blocking active live-PID lock warnings as aiCanExecute=false, blockedByHuman=true', () => {
      const byFlag = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        hasStaleLock: true
      })
      expect(byFlag.aiCanExecute).toBe(true)
      expect(byFlag.aiReadyToTakeover).toBe(true)
      expect(byFlag.blockedByHuman).toBe(false)

      const byDeadWarning = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        workspaceWarning: {
          code: 'WRITE_LOCK_PRESENT',
          message: '检测到历史未决写锁（pidAlive=false）',
          canReconcileStaleLock: true,
          lockPidAlive: false
        }
      })
      expect(byDeadWarning.aiCanExecute).toBe(true)
      expect(byDeadWarning.blockedByHuman).toBe(false)

      const byLiveWarning = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        workspaceWarning: {
          code: 'ACCOUNT_LOCK_ACTIVE_PID',
          message: '当前存在活跃写进程锁（pidAlive=true）',
          lockPidAlive: true
        }
      })
      expect(byLiveWarning.aiCanExecute).toBe(false)
      expect(byLiveWarning.blockedByHuman).toBe(false)
      expect(byLiveWarning.blockedReason).toBe('ACCOUNT_LOCK_ACTIVE_PID')
    })

    it('classifies platformDisabled as aiCanExecute=false, blockedByHuman=false', () => {
      const readiness = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        platformDisabled: true
      })
      expect(readiness.aiCanExecute).toBe(false)
      expect(readiness.aiReadyToTakeover).toBe(false)
      expect(readiness.blockedByHuman).toBe(false)
      expect(readiness.blockedReason).toBe('PLATFORM_DISABLED_ON_DEVICE')
      expect(readiness.stateMeaning).toContain('本机已隐藏该平台')
    })

    it('does not treat protective pacing cooldown warning as human-blocked intervention', () => {
      const readiness = computeSlotAiReadiness({
        state: 'human_gui',
        lockMode: 'idle',
        workspaceWarning: {
          code: 'SAFE_PACING_COOLDOWN',
          message: '节拍冷却中',
          canClearStop: false,
          isProtectiveCooldown: true
        }
      })
      expect(readiness.aiCanExecute).toBe(true)
      expect(readiness.aiReadyToTakeover).toBe(true)
      expect(readiness.blockedByHuman).toBe(false)
      expect(readiness.blockedReason).toBeNull()
    })
  })

  describe('recruit_channel_accounts tool & coordinator integration', () => {
    it('returns authoritative readiness fields on slots & byPlatform across idle, ai_running, manual_human_takeover, intervention_required, and stale lock', async () => {
      const dir = await makeTempDir()
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'workspace'),
        platformStateRoot: path.join(dir, 'state'),
        cliExecutor: makeSuccessCliExecutor(),
        skipMobileBridge: true,
        handoverCooldownRangeMs: [0, 0]
      })

      try {
        // 1. Initial logged_out state
        const initialRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(initialRes.slots).toHaveLength(1)
        expect(initialRes.slots[0]).toMatchObject({
          platform: 'boss',
          accountId: 'default',
          state: 'logged_out',
          isAiRunning: false,
          hasHold: false,
          aiCanExecute: false,
          aiReadyToTakeover: false,
          blockedByHuman: true,
          blockedReason: 'LOGGED_OUT'
        })
        expect(initialRes.byPlatform.boss?.[0]).toMatchObject({
          aiCanExecute: false,
          aiReadyToTakeover: false,
          blockedByHuman: true,
          blockedReason: 'LOGGED_OUT'
        })

        // 2. Sync cleanly into idle human_gui (exact production incident state!)
        await host.coordinator.syncFromBrowserSnapshot('boss', {
          platform: 'boss',
          capturedAt: new Date().toISOString(),
          url: 'https://www.zhipin.com/web/chat/index',
          cookies: [
            { name: 'wt2', value: 'demo_wt2_cookie_value', domain: '.zhipin.com', path: '/' },
            { name: 'bst', value: 'demo_bst_cookie_value', domain: '.zhipin.com', path: '/' }
          ]
        })

        const idleRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(idleRes.slots[0]).toMatchObject({
          platform: 'boss',
          accountId: 'default',
          state: 'human_gui',
          isAiRunning: false,
          hasHold: false,
          aiCanExecute: true,
          aiReadyToTakeover: true,
          blockedByHuman: false,
          blockedReason: null,
          stateMeaning: IDLE_HUMAN_GUI_STATE_MEANING
        })
        expect(idleRes.byPlatform.boss?.[0]).toMatchObject({
          state: 'human_gui',
          aiCanExecute: true,
          aiReadyToTakeover: true,
          blockedByHuman: false,
          blockedReason: null,
          stateMeaning: IDLE_HUMAN_GUI_STATE_MEANING
        })

        // 3. Auto-takeover via pre-execute guard succeeds from idle human_gui with zero HR clicks
        const guardDecision = await evaluatePreExecuteGuard(
          'recruit_channel_search',
          { platform: 'boss', jobId: 'job-1', input: { keyword: 'FPGA' } },
          host.coordinator
        )
        expect(guardDecision.allowed).toBe(true)
        expect(guardDecision.code).toBe('ALLOWED_LOCK_ACQUIRED')

        const runningRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(runningRes.slots[0]).toMatchObject({
          state: 'ai_running',
          isAiRunning: true,
          aiCanExecute: true,
          aiReadyToTakeover: false,
          blockedByHuman: false,
          blockedReason: null,
          stateMeaning: AI_RUNNING_STATE_MEANING
        })

        // Release after task returns cleanly to idle human_gui -> aiCanExecute=true again!
        await guardDecision.release?.()
        const postReleaseRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(postReleaseRes.slots[0]).toMatchObject({
          state: 'human_gui',
          isAiRunning: false,
          aiCanExecute: true,
          aiReadyToTakeover: true,
          blockedByHuman: false,
          blockedReason: null
        })

        // 4. Genuine HR explicit human takeover (`立即人工接管`) MUST remain hard-blocked!
        await host.coordinator.takeOverToHuman('boss', { manualTakeover: true })
        const takeoverRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(takeoverRes.slots[0]).toMatchObject({
          state: 'human_gui',
          isAiRunning: false,
          aiCanExecute: false,
          aiReadyToTakeover: false,
          blockedByHuman: true,
          blockedReason: 'MANUAL_HUMAN_TAKEOVER'
        })
        const blockedByTakeover = await evaluatePreExecuteGuard(
          'recruit_channel_search',
          { platform: 'boss', jobId: 'job-1', input: { keyword: 'FPGA' } },
          host.coordinator
        )
        expect(blockedByTakeover.allowed).toBe(false)
        expect(blockedByTakeover.code).toBe('CHANNEL_HUMAN_TAKEOVER_ACTIVE')

        // Releasing human takeover restores idle readiness
        await host.coordinator.releaseHumanTakeover('boss')
        const afterReleaseTakeover = (await host.toolRegistry.invokeTool(
          'recruit_channel_accounts',
          { platform: 'boss' }
        )) as ChannelAccountsToolResult
        expect(afterReleaseTakeover.slots[0]).toMatchObject({
          state: 'human_gui',
          aiCanExecute: true,
          aiReadyToTakeover: true,
          blockedByHuman: false,
          blockedReason: null
        })

        // 5. Genuine risk intervention (`intervention_required`) MUST remain blocked!
        await host.coordinator.enterInterventionRequired(
          'boss',
          'BOSS_RISK_CONFIRMATION_REQUIRED',
          'BOSS 触发安全验证'
        )
        const riskRes = (await host.toolRegistry.invokeTool('recruit_channel_accounts', {
          platform: 'boss'
        })) as ChannelAccountsToolResult
        expect(riskRes.slots[0]).toMatchObject({
          state: 'intervention_required',
          hasHold: true,
          aiCanExecute: false,
          aiReadyToTakeover: false,
          blockedByHuman: true,
          blockedReason: 'BOSS_RISK_CONFIRMATION_REQUIRED'
        })
        expect(riskRes.slots[0]?.stateMeaning).toContain('风险暂停待验证')

        // 6. Tool descriptions in both registry and DSH Cordis specs document idle human_gui readiness
        const registryTool = host.toolRegistry.getTool('recruit_channel_accounts')
        expect(registryTool?.description).toContain('human_gui')
        expect(registryTool?.description).toContain('aiCanExecute')

        const cordisSpecs = buildRecruitingDshToolSpecs(host, {
          ToolArgsError: class extends Error {},
          ToolExecutionError: class extends Error {}
        })
        const cordisAccountsSpec = cordisSpecs.find((s) => s.name === 'recruit_channel_accounts')
        expect(cordisAccountsSpec?.description).toContain('human_gui')
        expect(cordisAccountsSpec?.description).toContain('aiCanExecute')
      } finally {
        host.dispose()
      }
    })
  })

  describe('Bot presets and manuals include Item #315 idle human_gui iron rule', () => {
    it('enforces idle human_gui + aiCanExecute guidance across all 7 preset and skill files', async () => {
      const files = [
        'presets/bots-team.json',
        'presets/zhiyu-recruiting/AGENTS.md',
        'presets/skills/zp-dispatch-playbook/SKILL.md',
        'presets/skills/boss-cli-manual/SKILL.md',
        'presets/skills/zhilian-cli-manual/SKILL.md',
        'presets/skills/liepin-cli-manual/SKILL.md',
        'presets/skills/51job-cli-manual/SKILL.md'
      ]
      for (const rel of files) {
        const content = await fs.readFile(path.join(REPO_ROOT, rel), 'utf8')
        expect(content, `${rel} missing human_gui rule`).toContain('human_gui')
        expect(content, `${rel} missing aiCanExecute rule`).toContain('aiCanExecute')
        expect(content, `${rel} missing blockedReason rule`).toContain('blockedReason')
        expect(content, `${rel} missing idle ready phrasing`).toContain('正常空闲就绪')
      }
    })
  })
})

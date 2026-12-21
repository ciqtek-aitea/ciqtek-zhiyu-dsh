import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AUTO_CLEAR_LOGIN_HOLD_NOTE,
  ChannelSessionCoordinator
} from '../src/host/services/channel-coordinator.js'
import {
  classifyLiepinSignal,
  type CliExecutionResult
} from '../src/host/services/node-cli-runner.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-coord-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    {
      name: 'UniqueKey',
      value: 'uk-dsh-1',
      domain: '.liepin.com',
      path: '/',
      secure: true,
      httpOnly: true
    },
    {
      name: 'XSRF-TOKEN',
      value: 'xsrf-dsh-1',
      domain: 'lpt.liepin.com',
      path: '/',
      hostOnly: true,
      secure: true,
      httpOnly: false
    }
  ]
}

function okResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: classifyLiepinSignal('', 0, { ok: true }),
    durationMs: 8
  }
}

describe('ChannelSessionCoordinator (4 platforms + DSH partitions + auto init/bind + mutex)', () => {
  it('registers all 4 platforms enabled with persist:dsh-recruit-* partitions and rejects enterAiMode while logged_out', async () => {
    const dir = await makeTempDir()
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json')
    })

    const channels = coord.listChannels()
    expect(channels.map((c) => c.platform)).toEqual(['liepin', 'boss', 'zhilian', '51job'])
    expect(channels.map((c) => c.partition)).toEqual([
      'persist:dsh-recruit-liepin',
      'persist:dsh-recruit-boss',
      'persist:dsh-recruit-zhilian',
      'persist:dsh-recruit-51job'
    ])
    expect(channels.every((c) => c.availability === 'enabled')).toBe(true)
    await expect(coord.switchMode('boss', 'ai_running')).rejects.toThrow('CHANNEL_NOT_LOGGED_IN')
  })

  it('syncs from BrowserSessionSnapshot, auto-runs workspace init + zero-outreach bind, and enforces human <-> AI mutex', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const doctorSession = path.join(dir, 'sessions', 'uuid-1', 'liepin.json')
    await fs.mkdir(hrWorkspace, { recursive: true })

    let initialized = false
    let bound = false
    let capturedBindPayload: Record<string, unknown> | null = null
    let viewLocked = false

    const workspaceInitSpy = vi.fn(async () => {
      initialized = true
      return okResult({
        workspace: hrWorkspace,
        configFile: path.join(hrWorkspace, '招聘配置/liepin/当前配置.json'),
        existingConfigPreserved: false,
        configured: true,
        network: false
      })
    })
    const workspaceBindSpy = vi.fn(async (inputFile: string) => {
      capturedBindPayload = JSON.parse(await fs.readFile(inputFile, 'utf8')) as Record<
        string,
        unknown
      >
      bound = true
      return okResult({ bound: true })
    })
    const abortActiveSpy = vi.fn()

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'fallback.json'),
      hrWorkspace,
      sleep: async () => undefined,
      officialViewController: {
        setOfficialViewLocked: (_p, locked) => {
          viewLocked = locked
        },
        isOfficialViewAlive: () => true
      },
      protocolClients: {
        liepin: {
          doctor: async () => ({
            ok: initialized && bound,
            exitCode: initialized && bound ? 0 : 3,
            category: initialized && bound ? 'success' : 'workspace_or_config',
            data: {
              configured: initialized,
              workspaceId: initialized ? 'uuid-1' : null,
              configFile: initialized
                ? path.join(hrWorkspace, '招聘配置/liepin/当前配置.json')
                : null,
              sessionFile: initialized ? doctorSession : null,
              sessionPresent: initialized,
              accountBound: bound,
              expectedUserId: bound ? 'acc-9' : null,
              companyId: bound ? 'comp-9' : null,
              ready: initialized && bound,
              issues: initialized
                ? bound
                  ? []
                  : [{ code: 'ACCOUNT_BINDING_REQUIRED', message: '未绑定' }]
                : [{ code: 'WORKSPACE_NOT_INITIALIZED', message: '未初始化' }],
              raw: null
            },
            errorCode: initialized ? (bound ? null : 'ACCOUNT_BINDING_REQUIRED') : 'WORKSPACE_NOT_INITIALIZED',
            errorMessage: null,
            rawStdout: '',
            rawStderr: '',
            signal: classifyLiepinSignal(initialized ? '' : 'WORKSPACE_NOT_INITIALIZED', 3, null),
            durationMs: 4
          }),
          workspaceInit: workspaceInitSpy,
          workspaceBind: workspaceBindSpy,
          jobs: async () =>
            okResult({
              identity: { accountId: 'acc-9', companyId: 'comp-9' },
              items: [{ id: 'j-1', title: '高级工业软件工程师' }]
            }),
          whoami: async () =>
            okResult({ accountName: 'HR-朱鹏', accountId: 'acc-9', companyName: '国仪量子' }),
          quota: async () => okResult({ chatCredits: 32, resumeViewCredits: 90, activeJobCount: 4 }),
          abortActive: abortActiveSpy
        }
      }
    })

    const humanStatus = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(workspaceInitSpy).toHaveBeenCalledTimes(1)
    expect(workspaceBindSpy).toHaveBeenCalledTimes(1)
    expect(capturedBindPayload).toMatchObject({
      accountId: 'acc-9',
      companyId: 'comp-9',
      positions: [{ id: 'j-1', title: '高级工业软件工程师' }],
      budgets: { view: 200, greet: 100, send: 200, request: 100, collect: 100 },
      authorization: {
        scope: 'full-recruiting-operations-365d',
        allowedKinds: [
          'resume',
          'greet',
          'send',
          'request-attachment',
          'download',
          'mark-read',
          'favorite'
        ]
      }
    })
    expect(coord.getLiepinSessionPath()).toBe(doctorSession)
    expect(humanStatus.state).toBe('human_gui')
    expect(humanStatus.accountName).toBe('HR-朱鹏')
    expect(humanStatus.officialViewLocked).toBe(false)
    expect(humanStatus.protocolAllowed).toBe(false)
    await vi.waitFor(() => {
      expect(coord.getStatus('liepin').quotaSummary?.chatCredits).toBe(32)
    })

    // Protocol blocked in human_gui
    expect(() => coord.assertProtocolExecutionAllowed('liepin')).toThrow('CHANNEL_PROTOCOL_LOCKED')

    // Enter AI mode -> locks view & allows protocol
    const aiStatus = await coord.enterAiMode('liepin')
    expect(aiStatus.state).toBe('ai_running')
    expect(aiStatus.officialViewLocked).toBe(true)
    expect(aiStatus.protocolAllowed).toBe(true)
    expect(viewLocked).toBe(true)

    // Risk signal -> auto-pauses protocol and unlocks view
    await coord.runGuardedProtocolTask('liepin', async () => ({
      ok: false,
      exitCode: 3,
      category: 'risk_blocked' as const,
      data: null,
      errorCode: 'LIEPIN_RISK_BLOCKED',
      errorMessage: 'td-secintercept-redirect',
      rawStdout: '',
      rawStderr: '',
      signal: classifyLiepinSignal('td-secintercept-redirect', 3, null),
      durationMs: 10
    }))

    const afterRisk = coord.getStatus('liepin')
    expect(afterRisk.state).toBe('intervention_required')
    expect(afterRisk.officialViewLocked).toBe(false)
    expect(afterRisk.protocolAllowed).toBe(false)
    expect(viewLocked).toBe(false)
    expect(abortActiveSpy).toHaveBeenCalled()
  })

  it('keeps human_gui and sets workspaceWarning on ACCOUNT_ON_HOLD without misreporting as 403/risk', async () => {
    const dir = await makeTempDir()
    const payload = {
      ok: false,
      error: { code: 'ACCOUNT_ON_HOLD', message: '账号处于暂停保护状态，请核查后 clear-hold。' }
    }
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      protocolClients: {
        liepin: {
          whoami: async () => ({
            ok: false,
            exitCode: 3,
            category: 'workspace_or_config',
            data: null,
            errorCode: 'ACCOUNT_ON_HOLD',
            errorMessage: '账号处于暂停保护状态，请核查后 clear-hold。',
            rawStdout: JSON.stringify(payload),
            rawStderr: '',
            signal: classifyLiepinSignal(JSON.stringify(payload), 3, payload),
            durationMs: 5
          }),
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    const status = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(status.state).toBe('human_gui')
    expect(status.interventionCode).toBeNull()
    expect(status.workspaceWarning?.code).toBe('ACCOUNT_ON_HOLD')
    expect(status.workspaceWarning?.message).not.toContain('403')
  })

  it('auto-clears stale LIEPIN_LOGIN_REQUIRED hold when platformStop is absent so whoami succeeds', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const sessionFile = path.join(dir, 'sessions', 'liepin.json')
    await fs.mkdir(hrWorkspace, { recursive: true })

    let holdCleared = false
    const callOrder: string[] = []
    const clearHoldSpy = vi.fn(async (note: string, ws?: string) => {
      callOrder.push(`clear-hold:${ws ?? ''}`)
      expect(note).toBe(AUTO_CLEAR_LOGIN_HOLD_NOTE)
      holdCleared = true
      return okResult({ cleared: true })
    })
    const whoamiSpy = vi.fn(async () => {
      callOrder.push('whoami')
      if (!holdCleared) {
        const payload = {
          ok: false,
          error: { code: 'ACCOUNT_ON_HOLD', message: '账号处于暂停状态' }
        }
        return {
          ok: false,
          exitCode: 3,
          category: 'workspace_or_config' as const,
          data: null,
          errorCode: 'ACCOUNT_ON_HOLD',
          errorMessage: '账号处于暂停状态',
          rawStdout: JSON.stringify(payload),
          rawStderr: '',
          signal: classifyLiepinSignal(JSON.stringify(payload), 3, payload),
          durationMs: 4
        }
      }
      return okResult({ accountName: 'HR-朱鹏', accountId: 'acc-1', companyName: '国仪量子' })
    })

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: sessionFile,
      hrWorkspace,
      protocolClients: {
        liepin: {
          doctor: async () => {
            callOrder.push('doctor')
            return {
              ok: false,
              exitCode: 3,
              category: 'workspace_or_config',
              data: {
                configured: true,
                workspaceId: 'ws-1',
                configFile: path.join(hrWorkspace, '招聘配置/liepin/当前配置.json'),
                sessionFile,
                sessionPresent: true,
                accountBound: true,
                expectedUserId: 'acc-1',
                companyId: 'comp-1',
                accountHold: holdCleared
                  ? null
                  : { code: 'LIEPIN_LOGIN_REQUIRED', message: '旧会话登录失效导致本地暂停' },
                platformStop: { present: false, code: null },
                ready: false,
                issues: holdCleared
                  ? []
                  : [{ code: 'ACCOUNT_ON_HOLD', message: '账号处于暂停状态' }],
                raw: {
                  account: {
                    bound: true,
                    hold: holdCleared ? null : { code: 'LIEPIN_LOGIN_REQUIRED' }
                  },
                  platformStop: { present: false, code: null },
                  unresolvedRequests: [{ requestId: 'req-keep-untouched', status: 'unknown' }]
                }
              },
              errorCode: 'ACCOUNT_ON_HOLD',
              errorMessage: '账号处于暂停状态',
              rawStdout: '',
              rawStderr: '',
              signal: classifyLiepinSignal('ACCOUNT_ON_HOLD', 3, null),
              durationMs: 3
            }
          },
          workspaceClearHold: clearHoldSpy,
          whoami: whoamiSpy,
          quota: async () => okResult({ chatCredits: 12, resumeViewCredits: 30, activeJobCount: 3 }),
          abortActive: vi.fn()
        }
      }
    })

    const status = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(clearHoldSpy).toHaveBeenCalledTimes(1)
    expect(clearHoldSpy).toHaveBeenCalledWith(AUTO_CLEAR_LOGIN_HOLD_NOTE, hrWorkspace)
    expect(whoamiSpy).toHaveBeenCalledTimes(1)
    expect(callOrder.indexOf(`clear-hold:${hrWorkspace}`)).toBeGreaterThan(-1)
    expect(callOrder.indexOf('whoami')).toBeGreaterThan(callOrder.indexOf(`clear-hold:${hrWorkspace}`))
    expect(status.state).toBe('human_gui')
    expect(status.accountName).toBe('HR-朱鹏')
    expect(status.workspaceWarning).toBeNull()
    expect(status.interventionCode).toBeNull()
    await vi.waitFor(() => {
      expect(coord.getStatus('liepin').quotaSummary?.resumeViewCredits).toBe(30)
    })
  })

  it('forbids clear-hold and keeps intervention_required when hold is LIEPIN_RISK_BLOCKED or platformStop is present', async () => {
    // Case 1: account.hold.code === 'LIEPIN_RISK_BLOCKED'
    const dir1 = await makeTempDir()
    const ws1 = path.join(dir1, 'ws')
    await fs.mkdir(ws1, { recursive: true })
    const clearHoldRiskSpy = vi.fn()
    const whoamiRiskSpy = vi.fn(async () => okResult({ accountName: 'should-not-run' }))

    const coordRisk = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir1, 'liepin.json'),
      hrWorkspace: ws1,
      protocolClients: {
        liepin: {
          doctor: async () => ({
            ok: false,
            exitCode: 3,
            category: 'workspace_or_config',
            data: {
              configured: true,
              workspaceId: 'ws-risk',
              configFile: path.join(ws1, 'config.json'),
              sessionFile: path.join(dir1, 'liepin.json'),
              sessionPresent: true,
              accountBound: true,
              expectedUserId: 'acc-1',
              companyId: 'comp-1',
              accountHold: {
                code: 'LIEPIN_RISK_BLOCKED',
                message: '触发猎聘风控拦截，须人工核验'
              },
              platformStop: { present: false, code: null },
              ready: false,
              issues: [{ code: 'ACCOUNT_ON_HOLD', message: '风控暂停' }],
              raw: null
            },
            errorCode: 'ACCOUNT_ON_HOLD',
            errorMessage: '风控暂停',
            rawStdout: '',
            rawStderr: '',
            signal: classifyLiepinSignal('ACCOUNT_ON_HOLD', 3, null),
            durationMs: 3
          }),
          workspaceClearHold: clearHoldRiskSpy,
          whoami: whoamiRiskSpy,
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    const riskStatus = await coordRisk.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(clearHoldRiskSpy).not.toHaveBeenCalled()
    expect(whoamiRiskSpy).not.toHaveBeenCalled()
    expect(riskStatus.state).toBe('intervention_required')
    expect(riskStatus.interventionKind).toBe('risk_or_auth')
    expect(riskStatus.interventionCode).toBe('LIEPIN_RISK_BLOCKED')
    expect(riskStatus.protocolAllowed).toBe(false)

    // Case 2: platformStop.present === true (even if hold.code is LIEPIN_LOGIN_REQUIRED)
    const dir2 = await makeTempDir()
    const ws2 = path.join(dir2, 'ws')
    await fs.mkdir(ws2, { recursive: true })
    const clearHoldStopSpy = vi.fn()
    const whoamiStopSpy = vi.fn(async () => okResult({ accountName: 'should-not-run' }))

    const coordStop = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir2, 'liepin.json'),
      hrWorkspace: ws2,
      protocolClients: {
        liepin: {
          doctor: async () => ({
            ok: false,
            exitCode: 3,
            category: 'risk_blocked',
            data: {
              configured: true,
              workspaceId: 'ws-stop',
              configFile: path.join(ws2, 'config.json'),
              sessionFile: path.join(dir2, 'liepin.json'),
              sessionPresent: true,
              accountBound: true,
              expectedUserId: 'acc-1',
              companyId: 'comp-1',
              accountHold: { code: 'LIEPIN_LOGIN_REQUIRED' },
              platformStop: {
                present: true,
                code: 'PLATFORM_STOPPED',
                message: '检测到平台级熔断停止记录'
              },
              ready: false,
              issues: [{ code: 'PLATFORM_STOPPED', message: '平台熔断' }],
              raw: null
            },
            errorCode: 'PLATFORM_STOPPED',
            errorMessage: '平台熔断',
            rawStdout: '',
            rawStderr: '',
            signal: classifyLiepinSignal('PLATFORM_STOPPED', 3, null),
            durationMs: 3
          }),
          workspaceClearHold: clearHoldStopSpy,
          whoami: whoamiStopSpy,
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    const stopStatus = await coordStop.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(clearHoldStopSpy).not.toHaveBeenCalled()
    expect(whoamiStopSpy).not.toHaveBeenCalled()
    expect(stopStatus.state).toBe('intervention_required')
    expect(stopStatus.interventionKind).toBe('risk_or_auth')
    expect(stopStatus.interventionCode).toBe('PLATFORM_STOPPED')
    expect(stopStatus.protocolAllowed).toBe(false)

    // Case 3: LIEPIN_PAID_GATE hold must NEVER be auto-cleared
    const dir3 = await makeTempDir()
    const ws3 = path.join(dir3, 'ws')
    await fs.mkdir(ws3, { recursive: true })
    const clearHoldPaidSpy = vi.fn()

    const coordPaid = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir3, 'liepin.json'),
      hrWorkspace: ws3,
      protocolClients: {
        liepin: {
          doctor: async () => ({
            ok: false,
            exitCode: 3,
            category: 'workspace_or_config',
            data: {
              configured: true,
              workspaceId: 'ws-paid',
              configFile: path.join(ws3, 'config.json'),
              sessionFile: path.join(dir3, 'liepin.json'),
              sessionPresent: true,
              accountBound: true,
              expectedUserId: 'acc-1',
              companyId: 'comp-1',
              accountHold: { code: 'LIEPIN_PAID_GATE', message: '付费门禁暂停' },
              platformStop: { present: false, code: null },
              ready: false,
              issues: [{ code: 'ACCOUNT_ON_HOLD', message: '付费门禁暂停' }],
              raw: null
            },
            errorCode: 'ACCOUNT_ON_HOLD',
            errorMessage: '付费门禁暂停',
            rawStdout: '',
            rawStderr: '',
            signal: classifyLiepinSignal('ACCOUNT_ON_HOLD', 3, null),
            durationMs: 3
          }),
          workspaceClearHold: clearHoldPaidSpy,
          whoami: async () => {
            const payload = {
              ok: false,
              error: { code: 'ACCOUNT_ON_HOLD', message: '付费门禁暂停' }
            }
            return {
              ok: false,
              exitCode: 3,
              category: 'workspace_or_config',
              data: null,
              errorCode: 'ACCOUNT_ON_HOLD',
              errorMessage: '付费门禁暂停',
              rawStdout: JSON.stringify(payload),
              rawStderr: '',
              signal: classifyLiepinSignal(JSON.stringify(payload), 3, payload),
              durationMs: 3
            }
          },
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    const paidStatus = await coordPaid.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(clearHoldPaidSpy).not.toHaveBeenCalled()
    expect(paidStatus.workspaceWarning?.code).toBe('ACCOUNT_ON_HOLD')
  })

  it('returns human_gui + accountName immediately without blocking on slow quota() and updates quotaSummary via subscriber', async () => {
    const dir = await makeTempDir()
    let resolveQuota!: (value: CliExecutionResult<{ chatCredits: number; resumeViewCredits: number; activeJobCount: number }>) => void
    const quotaPromise = new Promise<
      CliExecutionResult<{ chatCredits: number; resumeViewCredits: number; activeJobCount: number }>
    >((resolve) => {
      resolveQuota = resolve
    })

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: {
        zhilian: path.join(dir, 'zhilian.json')
      },
      protocolClients: {
        zhilian: {
          whoami: async () =>
            okResult({ accountName: '朱鹏', accountId: 'zl-1', companyName: '国仪量子' }),
          quota: () => quotaPromise,
          abortActive: vi.fn()
        }
      }
    })

    const updates: Array<{ state: string; accountName: string | null; chatCredits: number | null }> =
      []
    coord.onStatusChanged((st) => {
      if (st.platform === 'zhilian') {
        updates.push({
          state: st.state,
          accountName: st.accountName,
          chatCredits: st.quotaSummary?.chatCredits ?? null
        })
      }
    })

    const startMs = Date.now()
    const synced = await coord.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/position',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'at', value: 'at-1', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'rt-1', domain: '.zhaopin.com', secure: true }
      ]
    })
    const elapsedMs = Date.now() - startMs

    expect(elapsedMs).toBeLessThan(400)
    expect(synced.state).toBe('human_gui')
    expect(synced.accountName).toBe('朱鹏')
    expect(synced.accountId).toBe('zl-1')
    expect(synced.companyName).toBe('国仪量子')
    expect(synced.lastSyncedAt).not.toBeNull()
    expect(synced.workspaceWarning).toBeNull()
    expect(synced.quotaSummary).toBeNull()

    // Simulate slow quota() finishing 500ms later
    await new Promise((r) => setTimeout(r, 50))
    resolveQuota(okResult({ chatCredits: 48, resumeViewCredits: 120, activeJobCount: 5 }))

    await vi.waitFor(() => {
      expect(coord.getStatus('zhilian').quotaSummary?.chatCredits).toBe(48)
    })
    expect(updates.some((u) => u.state === 'human_gui' && u.chatCredits === null)).toBe(true)
    expect(updates.some((u) => u.state === 'human_gui' && u.chatCredits === 48)).toBe(true)
  })

  it('ignores stale background quota() response if channel is locked before quota resolves', async () => {
    const dir = await makeTempDir()
    let resolveQuota!: (value: CliExecutionResult<{ chatCredits: number }>) => void
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      protocolClients: {
        liepin: {
          whoami: async () => okResult({ accountName: '朱鹏', accountId: 'acc-1' }),
          quota: () =>
            new Promise((resolve) => {
              resolveQuota = resolve
            }),
          abortActive: vi.fn()
        }
      }
    })

    const synced = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(synced.state).toBe('human_gui')
    expect(synced.quotaSummary).toBeNull()

    coord.acquireSessionTurnLock('liepin')
    expect(coord.getStatus('liepin').state).toBe('ai_running')

    resolveQuota(okResult({ chatCredits: 99 }))
    await new Promise((r) => setTimeout(r, 20))
    expect(coord.getStatus('liepin').quotaSummary).toBeNull()
  })

  it('retries transient whoami ACCOUNT_LOCKED once and succeeds, and surfaces workspaceWarning on persistent non-auth failure instead of wiping to logged_out', async () => {
    const dir = await makeTempDir()
    const zlSession = path.join(dir, 'zhilian.json')
    const zhilianSnapshot: BrowserSessionSnapshot = {
      url: 'https://rd6.zhaopin.com/app/position',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'at', value: 'at-1', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'rt-1', domain: '.zhaopin.com', secure: true }
      ]
    }

    // Case 1: transient ACCOUNT_LOCKED fails first, succeeds on retry
    let attempt = 0
    const whoamiTransientSpy = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) {
        const payload = {
          ok: false,
          error: { code: 'ACCOUNT_LOCKED', message: '本地账号锁占用中，请稍后重试' }
        }
        return {
          ok: false,
          exitCode: 1,
          category: 'business_error' as const,
          data: null,
          errorCode: 'ACCOUNT_LOCKED',
          errorMessage: '本地账号锁占用中，请稍后重试',
          rawStdout: JSON.stringify(payload),
          rawStderr: '',
          signal: classifyLiepinSignal(JSON.stringify(payload), 1, payload),
          durationMs: 5
        }
      }
      return okResult({ accountName: '朱鹏', accountId: 'zl-retry-1', companyName: '国仪量子' })
    })

    const coordRetry = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: zlSession },
      whoamiRetryDelayMs: 10,
      protocolClients: {
        zhilian: {
          whoami: whoamiTransientSpy,
          quota: async () => okResult({ chatCredits: 10 }),
          abortActive: vi.fn()
        }
      }
    })

    const recovered = await coordRetry.syncFromBrowserSnapshot('zhilian', zhilianSnapshot)
    expect(whoamiTransientSpy).toHaveBeenCalledTimes(2)
    expect(recovered.state).toBe('human_gui')
    expect(recovered.accountName).toBe('朱鹏')
    expect(recovered.workspaceWarning).toBeNull()
    expect(recovered.lastSyncedAt).not.toBeNull()

    // Case 2: persistent non-auth ACCOUNT_LOCKED failure -> keeps human_gui (and hydrated fields) + surfaces workspaceWarning
    const whoamiPersistentSpy = vi.fn(async () => {
      const payload = {
        ok: false,
        error: { code: 'ACCOUNT_LOCKED', message: '本地账号锁持续占用' }
      }
      return {
        ok: false,
        exitCode: 1,
        category: 'business_error' as const,
        data: null,
        errorCode: 'ACCOUNT_LOCKED',
        errorMessage: '本地账号锁持续占用',
        rawStdout: JSON.stringify(payload),
        rawStderr: '',
        signal: classifyLiepinSignal(JSON.stringify(payload), 1, payload),
        durationMs: 5
      }
    })

    const coordPersistent = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin2.json'),
      platformSessionPaths: { zhilian: zlSession },
      whoamiRetryDelayMs: 10,
      protocolClients: {
        zhilian: {
          whoami: whoamiPersistentSpy,
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    // Pre-hydrate from existing disk session file written in Case 1
    expect(await coordPersistent.hydrateFromExistingSession('zhilian')).toBe(true)
    const hydratedLastSyncedAt = coordPersistent.getStatus('zhilian').lastSyncedAt
    expect(hydratedLastSyncedAt).not.toBeNull()

    const persistentRes = await coordPersistent.syncFromBrowserSnapshot('zhilian', zhilianSnapshot)
    expect(whoamiPersistentSpy).toHaveBeenCalledTimes(2)
    expect(persistentRes.state).toBe('human_gui')
    expect(persistentRes.lastSyncedAt).toBe(hydratedLastSyncedAt)
    expect(persistentRes.workspaceWarning).toEqual(
      expect.objectContaining({
        code: 'ACCOUNT_LOCKED',
        message: '本地账号锁持续占用'
      })
    )
  })

  it('does not invoke Zhilian ledgerMigrate twice in a single sync when ensurePlatformWorkspaceReady already migrated', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const zlConfigPath = path.join(hrWorkspace, '招聘配置', 'zhilian', '当前配置.json')
    await fs.mkdir(path.dirname(zlConfigPath), { recursive: true })
    await fs.writeFile(
      zlConfigPath,
      JSON.stringify({ version: 2, platform: 'zhilian', accountId: 'zl-bound-1' }),
      'utf8'
    )

    // Intentionally do NOT write marker/db files inside the mock to verify skipLedgerMigrate short-circuits the second call
    const ledgerMigrateSpy = vi.fn(async () => okResult({ migrated: true }))

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      hrWorkspace,
      protocolClients: {
        zhilian: {
          doctor: async () =>
            okResult({
              configured: true,
              workspaceId: 'ws-zl',
              configFile: zlConfigPath,
              sessionFile: path.join(dir, 'zhilian.json'),
              sessionPresent: true,
              accountBound: true,
              expectedUserId: 'zl-bound-1',
              companyId: null,
              ready: true,
              issues: [],
              raw: null
            }),
          ledgerMigrate: ledgerMigrateSpy,
          whoami: async () => okResult({ accountName: '朱鹏', accountId: 'zl-bound-1' }),
          quota: async () => okResult({ chatCredits: 15 }),
          abortActive: vi.fn()
        }
      }
    })

    const synced = await coord.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/position',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'at', value: 'at-1', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'rt-1', domain: '.zhaopin.com', secure: true }
      ]
    })

    expect(synced.state).toBe('human_gui')
    expect(ledgerMigrateSpy).toHaveBeenCalledTimes(1)
  })

  it('verifies disk-hydrated sessions live: valid sessions populate identity (green) while expired sessions transition to logged_out (red)', async () => {
    const dir = await makeTempDir()
    const liepinSession = path.join(dir, 'liepin.json')
    const bossSession = path.join(dir, 'boss.json')

    await fs.writeFile(
      liepinSession,
      JSON.stringify({ cookieHeader: 'UniqueKey=abc; XSRF-TOKEN=xyz' }),
      'utf8'
    )
    await fs.writeFile(
      bossSession,
      JSON.stringify({ cookie: 'wt2=expired-token; zp_stoken=old' }),
      'utf8'
    )

    const emitted: Array<{ platform: string; state: string; accountName: string | null }> = []
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: liepinSession,
      platformSessionPaths: {
        boss: bossSession,
        zhilian: path.join(dir, 'missing-zhilian.json'),
        '51job': path.join(dir, 'missing-51job.json')
      },
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: {
          whoami: async () =>
            okResult({ accountName: '朱鹏', accountId: 'lp-100', companyName: '国仪量子' }),
          quota: async () => okResult({}),
          abortActive: vi.fn()
        },
        boss: {
          whoami: async () => ({
            ok: false,
            exitCode: 2,
            category: 'auth_required',
            data: null,
            errorCode: 'BOSS_SESSION_INVALID',
            errorMessage: 'BOSS直聘登录态已失效，请重新扫码登录',
            rawStdout: '',
            rawStderr: 'BOSS_SESSION_INVALID',
            signal: classifyLiepinSignal('BOSS_SESSION_INVALID', 2, null),
            durationMs: 5
          }),
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })
    coord.subscribe((st) => {
      emitted.push({ platform: st.platform, state: st.state, accountName: st.accountName })
    })

    expect(await coord.hydrateFromExistingSession('liepin')).toBe(true)
    expect(await coord.hydrateFromExistingSession('boss')).toBe(true)
    // Before live verification, disk-hydrated sessions have no verified account identity
    expect(coord.getStatus('boss').state).toBe('human_gui')
    expect(coord.getStatus('boss').accountName).toBeNull()
    expect(coord.getStatus('liepin').accountName).toBeNull()

    const verified = await coord.verifyHydratedSessionsLive()
    expect(verified).toEqual(['liepin'])

    // Liepin verified -> human_gui with populated identity
    expect(coord.getStatus('liepin').state).toBe('human_gui')
    expect(coord.getStatus('liepin').accountName).toBe('朱鹏')
    expect(coord.getStatus('liepin').accountId).toBe('lp-100')

    // Expired BOSS -> logged_out with auth intervention & cleared lastSyncedAt
    expect(coord.getStatus('boss').state).toBe('logged_out')
    expect(coord.getStatus('boss').lastSyncedAt).toBeNull()
    expect(coord.getStatus('boss').accountName).toBeNull()
    expect(coord.getStatus('boss').interventionKind).toBe('risk_or_auth')
    expect(coord.getStatus('boss').interventionCode).toBe('BOSS_SESSION_INVALID')

    // SSE status events were emitted for both transitions
    expect(emitted.some((e) => e.platform === 'boss' && e.state === 'logged_out')).toBe(true)
    expect(emitted.some((e) => e.platform === 'liepin' && e.accountName === '朱鹏')).toBe(true)
  })

  it('treats ACCOUNT_BUSY during whoami as transient (retries and preserves human_gui instead of demoting to logged_out)', async () => {
    const dir = await makeTempDir()
    const lpSession = path.join(dir, 'liepin-busy.json')
    await fs.writeFile(
      lpSession,
      JSON.stringify({ cookieHeader: 'UniqueKey=abc; XSRF-TOKEN=xyz' }),
      'utf8'
    )

    let attempts = 0
    const whoamiBusySpy = vi.fn(async () => {
      attempts += 1
      const payload = {
        ok: false,
        error: { code: 'ACCOUNT_BUSY', message: '账号操作锁被占用，请稍后重试' }
      }
      return {
        ok: false,
        exitCode: 1,
        category: 'business_error' as const,
        data: null,
        errorCode: 'ACCOUNT_BUSY',
        errorMessage: '账号操作锁被占用，请稍后重试',
        rawStdout: JSON.stringify(payload),
        rawStderr: '',
        signal: classifyLiepinSignal(JSON.stringify(payload), 1, payload),
        durationMs: 5
      }
    })

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: lpSession,
      whoamiRetryDelayMs: 5,
      protocolClients: {
        liepin: {
          whoami: whoamiBusySpy,
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    expect(await coord.hydrateFromExistingSession('liepin')).toBe(true)
    const synced = await coord.syncFromBrowserSnapshot('liepin', {
      url: 'https://lpt.liepin.com/dashboard',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'UniqueKey', value: 'abc', domain: '.liepin.com', secure: true },
        { name: 'XSRF-TOKEN', value: 'xyz', domain: '.liepin.com', secure: true }
      ]
    })

    expect(attempts).toBe(2)
    expect(synced.state).toBe('human_gui')
    expect(synced.workspaceWarning).toEqual(
      expect.objectContaining({
        code: 'ACCOUNT_BUSY'
      })
    )
  })
})

describe('Item #215: ChannelSessionCoordinator whoami single-flight, transport cooldown, and enterAiMode safeguard', () => {
  const makeTransportErr = (
    code: string,
    transportCategory: string,
    causeCode: string,
    message = '网络请求失败'
  ): CliExecutionResult<{ accountName?: string; accountId?: string }> => ({
    ok: false,
    exitCode: 3,
    category: 'business_error',
    data: null,
    errorCode: code,
    errorMessage: `${message} [${transportCategory}/${causeCode}]`,
    rawStdout: '',
    rawStderr: `${code}: ${causeCode}`,
    signal: classifyLiepinSignal(`${code}: ${causeCode}`, 3, {
      ok: false,
      error: { code, message, details: { transportCategory, causeCode } }
    }),
    durationMs: 120,
    errorMeta: {
      transportCategory,
      causeCode,
      elapsedMs: 120,
      timeoutMs: 15000,
      stage: 'whoami'
    }
  })

  it('coalesces concurrent background whoami probes via single-flight and cleans up in finally', async () => {
    const dir = await makeTempDir()
    const liepinSession = path.join(dir, 'liepin-session.json')
    await fs.writeFile(
      liepinSession,
      JSON.stringify({
        cookieJar: VALID_SNAPSHOT.cookies.map((c) => ({ name: c.name, value: c.value }))
      }),
      'utf8'
    )

    let resolveWhoami!: (v: CliExecutionResult<{ accountName?: string; accountId?: string }>) => void
    const whoamiMock = vi.fn(
      () =>
        new Promise<CliExecutionResult<{ accountName?: string; accountId?: string }>>((resolve) => {
          resolveWhoami = resolve
        })
    )

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: liepinSession,
      platformSessionPaths: {
        boss: path.join(dir, 'missing-boss.json'),
        zhilian: path.join(dir, 'missing-zhilian.json'),
        '51job': path.join(dir, 'missing-51job.json')
      },
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: {
          whoami: whoamiMock,
          quota: async () => okResult({}),
          abortActive: vi.fn()
        }
      }
    })

    expect(await coord.hydrateFromExistingSession('liepin')).toBe(true)

    const p1 = coord.verifyHydratedSessionsLive()
    const p2 = coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT, undefined, {
      background: true
    })
    // Wait briefly so p2 completes async session disk write and joins the in-flight whoami probe
    await new Promise((r) => setTimeout(r, 40))
    expect(whoamiMock).toHaveBeenCalledTimes(1)

    resolveWhoami(okResult({ accountName: '张敏', accountId: 'lp-215' }))
    await Promise.all([p1, p2])
    expect(whoamiMock).toHaveBeenCalledTimes(1)
    expect(coord.getStatus('liepin').accountId).toBe('lp-215')

    // Subsequent manual sync after completion runs a fresh whoami (proving cleanup in finally)
    whoamiMock.mockResolvedValueOnce(okResult({ accountName: '张敏', accountId: 'lp-215' }))
    await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(whoamiMock).toHaveBeenCalledTimes(2)
  })

  it('skips 800ms blind retry on ENOTFOUND/CLI_TIMEOUT but retries once on transient ACCOUNT_BUSY', async () => {
    const dir = await makeTempDir()
    const dnsWhoami = vi.fn().mockResolvedValue(makeTransportErr('LIEPIN_TRANSPORT_FAILED', 'dns', 'ENOTFOUND'))
    const coordDns = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp-dns.json'),
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: { whoami: dnsWhoami, quota: async () => okResult({}), abortActive: vi.fn() }
      }
    })
    await coordDns.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(dnsWhoami).toHaveBeenCalledTimes(1)

    const timeoutWhoami = vi.fn().mockResolvedValue(makeTransportErr('CLI_TIMEOUT', 'timeout', 'CLI_TIMEOUT'))
    const coordTimeout = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp-timeout.json'),
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: { whoami: timeoutWhoami, quota: async () => okResult({}), abortActive: vi.fn() }
      }
    })
    await coordTimeout.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(timeoutWhoami).toHaveBeenCalledTimes(1)

    // Transient ACCOUNT_BUSY still retries once
    const busyWhoami = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        exitCode: 3,
        category: 'business_error',
        data: null,
        errorCode: 'ACCOUNT_BUSY',
        errorMessage: 'ACCOUNT_BUSY: 账号锁被占用',
        rawStdout: '',
        rawStderr: 'ACCOUNT_BUSY',
        signal: classifyLiepinSignal('ACCOUNT_BUSY', 3, { ok: false, error: { code: 'ACCOUNT_BUSY' } }),
        durationMs: 10
      })
      .mockResolvedValueOnce(okResult({ accountName: '重试成功', accountId: 'lp-busy-ok' }))
    const coordBusy = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp-busy.json'),
      whoamiRetryDelayMs: 0,
      protocolClients: {
        liepin: { whoami: busyWhoami, quota: async () => okResult({}), abortActive: vi.fn() }
      }
    })
    const st = await coordBusy.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(busyWhoami).toHaveBeenCalledTimes(2)
    expect(st.accountName).toBe('重试成功')
  })

  it('applies background transport cooldown without blocking manual sync or clearPlatformStopAndVerify', async () => {
    const dir = await makeTempDir()
    let nowMs = 1_000_000
    const whoamiMock = vi
      .fn()
      .mockResolvedValueOnce(makeTransportErr('LIEPIN_TRANSPORT_FAILED', 'dns', 'ENOTFOUND'))
      .mockResolvedValueOnce(okResult({ accountName: '手动同步恢复', accountId: 'lp-manual' }))
      .mockResolvedValueOnce(makeTransportErr('LIEPIN_TRANSPORT_FAILED', 'timeout', 'ETIMEDOUT'))
      .mockResolvedValueOnce(okResult({ accountName: '解停恢复', accountId: 'lp-clear' }))

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp-cd.json'),
      platformStateRoot: dir,
      whoamiRetryDelayMs: 0,
      whoamiTransportCooldownMs: 15_000,
      now: () => nowMs,
      protocolClients: {
        liepin: { whoami: whoamiMock, quota: async () => okResult({}), abortActive: vi.fn() }
      }
    })

    // First background sync fails with DNS -> records cooldown
    const st1 = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT, undefined, {
      background: true
    })
    expect(whoamiMock).toHaveBeenCalledTimes(1)
    expect(st1.workspaceWarning?.code).toBe('LIEPIN_TRANSPORT_FAILED')

    // Second background sync 5s later is skipped by cooldown
    nowMs += 5_000
    const st2 = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT, undefined, {
      background: true
    })
    expect(whoamiMock).toHaveBeenCalledTimes(1)
    expect(st2.workspaceWarning?.code).toBe('LIEPIN_TRANSPORT_FAILED')

    // Manual sync (background=false) is NEVER blocked by cooldown and clears cooldown on success
    const stManual = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(whoamiMock).toHaveBeenCalledTimes(2)
    expect(stManual.accountName).toBe('手动同步恢复')

    // Trigger another transport failure, then verify clearPlatformStopAndVerify is NEVER blocked by cooldown
    await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT, undefined, { background: true })
    expect(whoamiMock).toHaveBeenCalledTimes(3)
    const cleared = await coord.clearPlatformStopAndVerify('liepin')
    expect(whoamiMock).toHaveBeenCalledTimes(4)
    expect(cleared.status.accountName).toBe('解停恢复')
  })

  it('enterAiMode preserves human_gui + lastSyncedAt on transport error (does NOT demote to logged_out) while still demoting auth failures', async () => {
    const dir = await makeTempDir()
    const whoamiMock = vi
      .fn()
      .mockResolvedValueOnce(okResult({ accountName: '在线HR', accountId: 'lp-online' }))
      .mockResolvedValueOnce(makeTransportErr('LIEPIN_TRANSPORT_FAILED', 'dns', 'ENOTFOUND'))
      .mockResolvedValueOnce({
        ok: false,
        exitCode: 2,
        category: 'business_error',
        data: null,
        errorCode: 'LIEPIN_COOKIES_INCOMPLETE',
        errorMessage: '未登录，请重新扫码登录',
        rawStdout: '',
        rawStderr: 'LIEPIN_COOKIES_INCOMPLETE',
        signal: {
          exitCode: 2,
          category: 'business_error',
          kind: 'business_error',
          isRiskBlocked: false,
          isAuthLost: false,
          code: 'LIEPIN_COOKIES_INCOMPLETE',
          chineseReason: '未登录，请重新扫码登录'
        },
        durationMs: 10
      })

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'lp-enter.json'),
      whoamiRetryDelayMs: 0,
      sleep: async () => undefined,
      protocolClients: {
        liepin: { whoami: whoamiMock, quota: async () => okResult({}), abortActive: vi.fn() }
      }
    })

    const synced = await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(synced.state).toBe('human_gui')
    expect(synced.lastSyncedAt).toBeTruthy()
    const originalSyncedAt = synced.lastSyncedAt

    // Transport error during enterAiMode MUST throw coded error and preserve human_gui + lastSyncedAt + accountName
    await expect(coord.enterAiMode('liepin')).rejects.toThrow(/LIEPIN_TRANSPORT_FAILED|网络请求失败/)
    const afterTransport = coord.getStatus('liepin')
    expect(afterTransport.state).toBe('human_gui')
    expect(afterTransport.lastSyncedAt).toBe(originalSyncedAt)
    expect(afterTransport.accountName).toBe('在线HR')
    expect(afterTransport.accountId).toBe('lp-online')
    expect(afterTransport.workspaceWarning?.code).toBe('LIEPIN_TRANSPORT_FAILED')
    expect(afterTransport.officialViewLocked).toBe(false)
    expect(afterTransport.protocolAllowed).toBe(false)

    // Real unauthenticated whoami failure still demotes to logged_out
    const afterUnauth = await coord.enterAiMode('liepin')
    expect(afterUnauth.state).toBe('logged_out')
    expect(afterUnauth.lastSyncedAt).toBeNull()
  })
})

describe('Item #419 Track A: BOSS live-platform-jobs workspace policy & multi-slot self-healing', () => {
  const VALID_BOSS_SNAPSHOT: BrowserSessionSnapshot = {
    url: 'https://www.zhipin.com/web/geek/recommend',
    userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
    cookies: [{ name: 'wt2', value: 'wt2_item419_boss', domain: '.zhipin.com', secure: true }]
  }

  it('sets policy.jobScopeMode=live-platform-jobs, organization.name, runtime paths, and initializes ledger on both boss:default and boss:slot-2', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const slot2Workspace = path.join(hrWorkspace, 'accounts', 'boss', 'slot-2')
    const fakeSkillsDir = path.join(dir, 'skills')
    const bossProtocolDir = path.join(fakeSkillsDir, 'packages', 'boss', 'protocol')
    await fs.mkdir(bossProtocolDir, { recursive: true })
    const defaultSession = path.join(dir, 'state', 'boss-default.json')
    const slot2Session = path.join(dir, 'state', 'slots', 'slot-2', 'session.json')

    const makeBossTemplate = (workspaceId: string) => ({
      schemaVersion: 1,
      workspaceId,
      organization: { name: null },
      account: { label: null, expectedUserId: null },
      runtime: { sourceRoot: null, credentialSource: 'session-cache', sessionCache: null },
      paths: { dataRoot: '招聘档案/boss', routingFile: '招聘配置/boss/面试分流.json' },
      policy: {
        paidSearchMaxCardsPerRound: 0,
        contactCollection: 'visible-contact-required',
        defaultExternalPush: false
      },
      roles: []
    })

    const defaultInitLedgerSpy = vi.fn(async (wsDir?: string) => {
      const dbPath = path.join(wsDir ?? hrWorkspace, '招聘档案', 'boss', 'boss-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      await fs.writeFile(dbPath, '', 'utf8')
      return okResult({ ledgerReady: true })
    })
    const slot2InitLedgerSpy = vi.fn(async (wsDir?: string) => {
      const dbPath = path.join(wsDir ?? slot2Workspace, '招聘档案', 'boss', 'boss-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      await fs.writeFile(dbPath, '', 'utf8')
      return okResult({ ledgerReady: true })
    })

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'state', 'liepin.json'),
      platformSessionPaths: { boss: defaultSession },
      hrWorkspace,
      recruitingSkillsPath: fakeSkillsDir,
      sleep: async () => undefined,
      protocolClients: {
        boss: {
          doctor: async (wsDir) => {
            const cfgPath = path.join(wsDir ?? hrWorkspace, '招聘配置', 'boss', '当前配置.json')
            const exists = await fs
              .access(cfgPath)
              .then(() => true)
              .catch(() => false)
            return okResult({
              configured: exists,
              workspaceId: exists ? 'ws-default' : null,
              configFile: exists ? cfgPath : null,
              sessionFile: exists ? defaultSession : null,
              sessionPresent: exists,
              accountBound: false,
              expectedUserId: null,
              companyId: null,
              ready: exists,
              issues: [],
              raw: null
            })
          },
          workspaceInit: async (wsDir) => {
            const targetWs = wsDir ?? hrWorkspace
            const cfgPath = path.join(targetWs, '招聘配置', 'boss', '当前配置.json')
            await fs.mkdir(path.dirname(cfgPath), { recursive: true })
            await fs.writeFile(cfgPath, `${JSON.stringify(makeBossTemplate('ws-default'), null, 2)}\n`, 'utf8')
            return okResult({
              workspace: targetWs,
              configFile: cfgPath,
              existingConfigPreserved: false,
              configured: true,
              network: false
            })
          },
          workspaceInitLedger: defaultInitLedgerSpy,
          whoami: async () =>
            okResult({
              identity: {
                userId: '768215852',
                userName: 'HR-主号',
                companyName: '国仪量子'
              }
            }),
          quota: async () => okResult({ chatCredits: 40 }),
          abortActive: vi.fn()
        }
      }
    })

    coord.registerAccountSlot(
      {
        platform: 'boss',
        accountId: 'slot-2',
        slotKey: 'boss:slot-2',
        label: 'BOSS副号',
        isDefault: false,
        createdAt: new Date().toISOString(),
        partition: 'persist:dsh-recruit-boss-slot-2',
        workspaceDir: slot2Workspace,
        sessionPath: slot2Session,
        stateRoot: path.join(dir, 'state', 'slots', 'slot-2')
      },
      {
        doctor: async (wsDir) => {
          const cfgPath = path.join(wsDir ?? slot2Workspace, '招聘配置', 'boss', '当前配置.json')
          const exists = await fs
            .access(cfgPath)
            .then(() => true)
            .catch(() => false)
          return okResult({
            configured: exists,
            workspaceId: exists ? 'ws-slot-2' : null,
            configFile: exists ? cfgPath : null,
            sessionFile: exists ? slot2Session : null,
            sessionPresent: exists,
            accountBound: false,
            expectedUserId: null,
            companyId: null,
            ready: exists,
            issues: [],
            raw: null
          })
        },
        workspaceInit: async (wsDir) => {
          const targetWs = wsDir ?? slot2Workspace
          const cfgPath = path.join(targetWs, '招聘配置', 'boss', '当前配置.json')
          await fs.mkdir(path.dirname(cfgPath), { recursive: true })
          await fs.writeFile(cfgPath, `${JSON.stringify(makeBossTemplate('ws-slot-2'), null, 2)}\n`, 'utf8')
          return okResult({
            workspace: targetWs,
            configFile: cfgPath,
            existingConfigPreserved: false,
            configured: true,
            network: false
          })
        },
        workspaceInitLedger: slot2InitLedgerSpy,
        whoami: async () =>
          okResult({
            identity: {
              userId: '560059728',
              userName: 'HR-副号',
              companyName: '国仪量子供应链'
            }
          }),
        quota: async () => okResult({ chatCredits: 25 }),
        abortActive: vi.fn()
      }
    )

    const defaultStatus = await coord.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
    const slot2Status = await coord.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT, 'slot-2')
    expect(defaultStatus.state).toBe('human_gui')
    expect(slot2Status.state).toBe('human_gui')
    expect(defaultInitLedgerSpy).toHaveBeenCalledTimes(1)
    expect(slot2InitLedgerSpy).toHaveBeenCalledTimes(1)
    expect(slot2InitLedgerSpy).toHaveBeenCalledWith(slot2Workspace)

    const defaultCfg = JSON.parse(
      await fs.readFile(path.join(hrWorkspace, '招聘配置', 'boss', '当前配置.json'), 'utf8')
    ) as Record<string, unknown>
    expect(defaultCfg.policy).toMatchObject({
      jobScopeMode: 'live-platform-jobs',
      paidSearchMaxCardsPerRound: 0,
      defaultExternalPush: false
    })
    expect(defaultCfg.organization).toMatchObject({ name: '国仪量子' })
    expect(defaultCfg.account).toMatchObject({ expectedUserId: '768215852', label: 'HR-主号' })
    expect(defaultCfg.runtime).toMatchObject({
      sessionCache: defaultSession,
      sourceRoot: bossProtocolDir
    })
    expect(defaultCfg.roles).toEqual([])

    const slot2Cfg = JSON.parse(
      await fs.readFile(path.join(slot2Workspace, '招聘配置', 'boss', '当前配置.json'), 'utf8')
    ) as Record<string, unknown>
    expect(slot2Cfg.policy).toMatchObject({
      jobScopeMode: 'live-platform-jobs',
      paidSearchMaxCardsPerRound: 0,
      defaultExternalPush: false
    })
    expect(slot2Cfg.organization).toMatchObject({ name: '国仪量子供应链' })
    expect(slot2Cfg.account).toMatchObject({ expectedUserId: '560059728', label: 'HR-副号' })
    expect(slot2Cfg.runtime).toMatchObject({
      sessionCache: slot2Session,
      sourceRoot: bossProtocolDir
    })
    expect(slot2Cfg.roles).toEqual([])
  })

  it('ensurePlatformWorkspaceReady self-heals a pre-bound secondary slot workspace (sets jobScopeMode, runtime paths, initializes boss-ledger.sqlite, preserves existing roles)', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const slot2Workspace = path.join(hrWorkspace, 'accounts', 'boss', 'slot-2')
    const fakeSkillsDir = path.join(dir, 'skills')
    const bossProtocolDir = path.join(fakeSkillsDir, 'packages', 'boss', 'protocol')
    await fs.mkdir(bossProtocolDir, { recursive: true })
    const slot2Session = path.join(dir, 'state', 'slots', 'slot-2', 'session.json')
    const slot2ConfigPath = path.join(slot2Workspace, '招聘配置', 'boss', '当前配置.json')
    await fs.mkdir(path.dirname(slot2ConfigPath), { recursive: true })

    const existingRoles = [{ key: 'prod_test', name: '生产测试工程师', bossJobId: 'job-enc-001' }]
    await fs.writeFile(
      slot2ConfigPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-slot2-existing',
          organization: { name: null },
          account: { label: '已绑定副号', expectedUserId: '560059728' },
          runtime: { sourceRoot: null, credentialSource: 'session-cache', sessionCache: null },
          paths: { dataRoot: '招聘档案/boss' },
          policy: { paidSearchMaxCardsPerRound: 0, defaultExternalPush: false },
          roles: existingRoles
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const initLedgerSpy = vi.fn(async (wsDir?: string) => {
      const dbPath = path.join(wsDir ?? slot2Workspace, '招聘档案', 'boss', 'boss-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      await fs.writeFile(dbPath, '', 'utf8')
      return okResult({ ledgerReady: true })
    })
    const doctorSpy = vi.fn(async () =>
      okResult({
        configured: true,
        workspaceId: 'ws-slot2-existing',
        configFile: slot2ConfigPath,
        sessionFile: slot2Session,
        sessionPresent: true,
        accountBound: true,
        expectedUserId: '560059728',
        companyId: null,
        ready: true,
        issues: [],
        raw: null
      })
    )

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'state', 'liepin.json'),
      hrWorkspace,
      recruitingSkillsPath: fakeSkillsDir,
      sleep: async () => undefined
    })
    coord.registerAccountSlot(
      {
        platform: 'boss',
        accountId: 'slot-2',
        slotKey: 'boss:slot-2',
        label: 'BOSS副号',
        isDefault: false,
        createdAt: new Date().toISOString(),
        partition: 'persist:dsh-recruit-boss-slot-2',
        workspaceDir: slot2Workspace,
        sessionPath: slot2Session,
        stateRoot: path.join(dir, 'state', 'slots', 'slot-2')
      },
      {
        doctor: doctorSpy,
        workspaceInitLedger: initLedgerSpy,
        whoami: async () => okResult({ identity: { userId: '560059728' } }),
        quota: async () => okResult({}),
        abortActive: vi.fn()
      }
    )

    const readyRes = await coord.ensurePlatformWorkspaceReady('boss', undefined, {
      accountId: 'slot-2'
    })
    expect(readyRes.configured).toBe(true)
    expect(readyRes.ledgerMigrated).toBe(true)
    expect(initLedgerSpy).toHaveBeenCalledTimes(1)
    expect(initLedgerSpy).toHaveBeenCalledWith(slot2Workspace)

    const healedCfg = JSON.parse(await fs.readFile(slot2ConfigPath, 'utf8')) as Record<
      string,
      unknown
    >
    expect(healedCfg.policy).toEqual({
      jobScopeMode: 'live-platform-jobs',
      paidSearchMaxCardsPerRound: 0,
      defaultExternalPush: false
    })
    expect(healedCfg.runtime).toMatchObject({
      sessionCache: slot2Session,
      sourceRoot: bossProtocolDir
    })
    expect(healedCfg.roles).toEqual(existingRoles)
    await expect(
      fs.access(path.join(slot2Workspace, '招聘档案', 'boss', 'boss-ledger.sqlite'))
    ).resolves.toBeUndefined()

    // Idempotent second call does NOT re-run workspaceInitLedger
    await coord.ensurePlatformWorkspaceReady('boss', undefined, { accountId: 'slot-2' })
    expect(initLedgerSpy).toHaveBeenCalledTimes(1)
  })

  it('never overwrites custom policy.jobScopeMode, custom organization.name, paidSearchMaxCardsPerRound, or existing roles, and blocks LOGIN_IDENTITY_MISMATCH without writing config', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const fakeSkillsDir = path.join(dir, 'skills')
    const bossProtocolDir = path.join(fakeSkillsDir, 'packages', 'boss', 'protocol')
    await fs.mkdir(bossProtocolDir, { recursive: true })
    const bossSession = path.join(dir, 'state', 'boss.json')
    const bossConfigPath = path.join(hrWorkspace, '招聘配置', 'boss', '当前配置.json')
    const bossLedgerPath = path.join(hrWorkspace, '招聘档案', 'boss', 'boss-ledger.sqlite')
    await fs.mkdir(path.dirname(bossConfigPath), { recursive: true })
    await fs.mkdir(path.dirname(bossLedgerPath), { recursive: true })
    await fs.writeFile(bossLedgerPath, '', 'utf8')

    const customRoles = [{ key: 'hw_eng', name: '硬件工程师', bossJobId: 'job-custom-99' }]
    await fs.writeFile(
      bossConfigPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          workspaceId: 'ws-custom-static',
          organization: { name: '原有招聘团队', team: '核心研发' },
          account: { label: '原BOSS账号', expectedUserId: '768215852' },
          runtime: {
            sourceRoot: bossProtocolDir,
            credentialSource: 'session-cache',
            sessionCache: bossSession
          },
          paths: { dataRoot: '招聘档案/boss' },
          policy: {
            jobScopeMode: 'static-roles',
            paidSearchMaxCardsPerRound: 3,
            defaultExternalPush: false
          },
          roles: customRoles
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    const beforeRaw = await fs.readFile(bossConfigPath, 'utf8')
    const initLedgerSpy = vi.fn(async () => okResult({ ledgerReady: true }))
    let currentWhoamiUserId = '768215852'
    let currentWhoamiCompany = '另一个新公司名'

    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'state', 'liepin.json'),
      platformSessionPaths: { boss: bossSession },
      hrWorkspace,
      recruitingSkillsPath: fakeSkillsDir,
      sleep: async () => undefined,
      protocolClients: {
        boss: {
          doctor: async () =>
            okResult({
              configured: true,
              workspaceId: 'ws-custom-static',
              configFile: bossConfigPath,
              sessionFile: bossSession,
              sessionPresent: true,
              accountBound: true,
              expectedUserId: '768215852',
              companyId: null,
              ready: true,
              issues: [],
              raw: null
            }),
          workspaceInitLedger: initLedgerSpy,
          whoami: async () =>
            okResult({
              identity: {
                userId: currentWhoamiUserId,
                userName: '测试用户',
                companyName: currentWhoamiCompany
              }
            }),
          quota: async () => okResult({ chatCredits: 10 }),
          abortActive: vi.fn()
        }
      }
    })

    // 1. Matching user sync preserves explicit static-roles, organization.name, paidSearchMaxCardsPerRound, and roles
    const sameUserStatus = await coord.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
    expect(sameUserStatus.state).toBe('human_gui')
    expect(initLedgerSpy).not.toHaveBeenCalled()
    expect(await fs.readFile(bossConfigPath, 'utf8')).toBe(beforeRaw)

    // 2. Cross-account login MUST reject with LOGIN_IDENTITY_MISMATCH and leave 当前配置.json completely untouched
    currentWhoamiUserId = '999000111'
    currentWhoamiCompany = '陌生公司'
    await expect(coord.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)).rejects.toThrow(
      /与工作区已绑定账号（768215852）不一致/
    )
    expect(coord.getStatus('boss').state).toBe('logged_out')
    expect(coord.getStatus('boss').workspaceWarning?.code).toBe('LOGIN_IDENTITY_MISMATCH')
    expect(initLedgerSpy).not.toHaveBeenCalled()
    expect(await fs.readFile(bossConfigPath, 'utf8')).toBe(beforeRaw)
  })
})

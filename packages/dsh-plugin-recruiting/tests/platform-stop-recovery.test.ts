import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatChannelSyncStatus } from '../src/client/lib/channel-auto-sync.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  inspectPlatformStopFile,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { classifyPlatformSignal } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type { BrowserSessionSnapshot, PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeSnapshot(platform: PlatformId): BrowserSessionSnapshot {
  if (platform === 'zhilian') {
    return {
      userAgent: 'Mozilla/5.0 Test',
      url: 'https://rd6.zhaopin.com/app/index',
      cookies: [
        { name: 'rt', value: 'fresh-rt-token', domain: '.zhaopin.com', path: '/' },
        { name: 'at', value: 'fresh-at-token', domain: '.zhaopin.com', path: '/' }
      ]
    }
  }
  return {
    userAgent: 'Mozilla/5.0 Test',
    url: 'https://www.zhipin.com/web/chat/index',
    cookies: [{ name: 'wt2', value: 'fresh-boss-wt2', domain: '.zhipin.com', path: '/' }]
  }
}

function makeStopAwareWhoamiClient(platform: PlatformId, stateRoot: string): ChannelProtocolClient {
  return {
    platform,
    async whoami(opts) {
      const stop = await inspectPlatformStopFile(platform, stateRoot)
      if (stop && !(opts?.probeSessionStop && stop.isSessionExpiryOnly)) {
        const code = platform === 'zhilian' ? 'ZHILIAN_PLATFORM_PAUSED' : 'BOSS_PLATFORM_PAUSED'
        const msg = `检测到平台停止记录（platform-stop.json），已中止请求`
        return {
          ok: false,
          exitCode: 1,
          command: `recruit-${platform} whoami`,
          data: null,
          rawStdout: '',
          rawStderr: msg,
          errorCode: code,
          errorMessage: msg,
          signal: {
            ...classifyPlatformSignal(platform, msg, 1, code),
            category: 'workspace_or_config',
            isRiskBlocked: false,
            isAuthLost: false,
            code
          },
          durationMs: 5
        }
      }
      return {
        ok: true,
        exitCode: 0,
        command: `recruit-${platform} whoami`,
        data: {
          accountName: '朱鹏',
          accountId: '1259139953',
          companyName: '国仪量子',
          ...(stop && opts?.probeSessionStop && stop.isSessionExpiryOnly
            ? {
                probedSessionStop: true,
                platformStopPreserved: true,
                stopCategory: 'session_expired',
                observedStopHash: stop.rawSha256,
                stopFileFingerprint: `sha256:${stop.rawSha256}`
              }
            : {})
        },
        rawStdout: '{}',
        rawStderr: '',
        errorCode: null,
        errorMessage: null,
        signal: classifyPlatformSignal(platform, '{}', 0, null),
        durationMs: 5
      }
    },
    async quota() {
      return {
        ok: true,
        exitCode: 0,
        command: `recruit-${platform} quota`,
        data: { chatCredits: 10, resumeViewCredits: 5, activeJobCount: 2, summary: 'OK' },
        rawStdout: '{}',
        rawStderr: '',
        errorCode: null,
        errorMessage: null,
        signal: classifyPlatformSignal(platform, '{}', 0, null),
        durationMs: 5
      }
    },
    abortActive: () => undefined
  }
}

describe('platform-stop HR zero-terminal self-healing & one-click recovery', () => {
  it('auto-archives stale session-expiry platform-stop.json (Zhilian 401 & BOSS_SESSION_INVALID) on fresh browser re-login sync', async () => {
    const tmp = await createTempDir('dsh-stop-auto-')
    const stateRoot = path.join(tmp, 'state')
    const sessionDir = path.join(tmp, 'sessions')
    await fs.mkdir(sessionDir, { recursive: true })

    // Seed Zhilian 401 stop + BOSS_SESSION_INVALID stop
    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
    await fs.mkdir(path.dirname(zlPaths.stopFile), { recursive: true })
    await fs.writeFile(
      zlPaths.stopFile,
      JSON.stringify({
        observedAt: '2026-12-09T02:38:56.708Z',
        source: 'api',
        endpoint: 'session',
        httpStatus: 200,
        code: 401,
        automaticResume: false
      })
    )

    const bossPaths = resolvePlatformStopPaths('boss', stateRoot)
    await fs.mkdir(path.dirname(bossPaths.stopFile), { recursive: true })
    await fs.writeFile(
      bossPaths.stopFile,
      JSON.stringify({
        signal: 'BOSS_SESSION_INVALID',
        source: 'api',
        observedAt: '2026-12-07T09:40:20.891Z',
        recoveryAction: 'relogin-qr-required',
        automaticResume: false
      })
    )

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(sessionDir, 'liepin.json'),
      platformSessionPaths: {
        zhilian: path.join(sessionDir, 'zhilian.json'),
        boss: path.join(sessionDir, 'boss.json')
      },
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: {
        zhilian: makeStopAwareWhoamiClient('zhilian', stateRoot),
        boss: makeStopAwareWhoamiClient('boss', stateRoot)
      }
    })

    const zlStatus = await coordinator.syncFromBrowserSnapshot('zhilian', makeSnapshot('zhilian'))
    expect(zlStatus.state).toBe('human_gui')
    expect(zlStatus.workspaceWarning).toBeNull()
    expect(zlStatus.accountName).toBe('朱鹏')
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).toBeNull()
    const zlArchived = await fs.readdir(zlPaths.archiveDir)
    expect(zlArchived.some((f) => f.includes('auto-relogin-sync'))).toBe(true)

    const bossStatus = await coordinator.syncFromBrowserSnapshot('boss', makeSnapshot('boss'))
    expect(bossStatus.state).toBe('human_gui')
    expect(bossStatus.workspaceWarning).toBeNull()
    expect(await inspectPlatformStopFile('boss', stateRoot)).toBeNull()
    const bossArchived = await fs.readdir(bossPaths.archiveDir)
    expect(bossArchived.some((f) => f.includes('auto-relogin-sync'))).toBe(true)
  })

  it('never auto-clears risk/rate-limit stops on sync, enriches HR warning with canClearStop, and recovers via clear-stop HTTP API', async () => {
    const tmp = await createTempDir('dsh-stop-risk-')
    const stateRoot = path.join(tmp, 'state')
    const sessionDir = path.join(tmp, 'sessions')
    const workspaceDir = path.join(tmp, 'workspace')
    await fs.mkdir(sessionDir, { recursive: true })

    const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
    await fs.mkdir(path.dirname(zlPaths.stopFile), { recursive: true })
    await fs.writeFile(
      zlPaths.stopFile,
      JSON.stringify({
        observedAt: '2026-12-09T03:10:00.000Z',
        source: 'api',
        httpStatus: 429,
        signal: 'RATE_LIMIT_429',
        code: 'CAPTCHA_REQUIRED',
        automaticResume: false
      })
    )

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(sessionDir, 'liepin.json'),
      platformSessionPaths: { zhilian: path.join(sessionDir, 'zhilian.json') },
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: {
        zhilian: makeStopAwareWhoamiClient('zhilian', stateRoot)
      }
    })

    // Sync must NOT auto-clear risk/rate-limit stop
    const pausedStatus = await coordinator.syncFromBrowserSnapshot(
      'zhilian',
      makeSnapshot('zhilian')
    )
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).not.toBeNull()
    expect(pausedStatus.workspaceWarning?.canClearStop).toBe(true)
    expect(pausedStatus.workspaceWarning?.isRiskHold).toBe(true)
    expect(pausedStatus.workspaceWarning?.message).toContain('安全暂停保护')
    expect(pausedStatus.workspaceWarning?.remediation).toContain('解除暂停')
    expect(pausedStatus.workspaceWarning?.remediation).not.toContain('一键恢复')

    // Friendly pill display hides raw ZHILIAN_PLATFORM_PAUSED jargon
    const pill = formatChannelSyncStatus('zhilian', pausedStatus, false, null)
    expect(pill.text).toBe('安全暂停 · 待确认恢复')

    // HTTP route refuses clear-stop when confirmVerified === false
    const configStore = new ConfigStore({ hrWorkspace: workspaceDir })
    const secretStore = new SecretStore({ storageDir: path.join(tmp, 'secrets') })
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore
    })
    const router = createRecruitingHttpRouter({
      configStore,
      coordinator,
      zhiyuClient
    })

    const rejected = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/clear-stop',
      body: { confirmVerified: false }
    })
    expect(rejected.status).toBe(400)
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).not.toBeNull()

    // HR one-click confirm archives stop record and restores green connected state
    const recovered = await router.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/clear-stop',
      body: { confirmVerified: true, snapshot: makeSnapshot('zhilian') }
    })
    expect(recovered.status).toBe(200)
    const body = recovered.body as {
      ok: boolean
      data: {
        archived: boolean
        archivedPath: string | null
        postClearCooldownUntil?: string | null
        status: { state: string; workspaceWarning: unknown; postClearCooldownUntil?: string | null }
      }
    }
    expect(body.ok).toBe(true)
    expect(body.data.archived).toBe(true)
    expect(body.data.archivedPath).toContain('hr-ui-confirmed')
    expect(body.data.status.state).toBe('human_gui')
    expect(body.data.status.workspaceWarning).toBeNull()
    // Item #290: Clearing a risk stop enforces 15~30s postClearCooldownUntil without slamming whoami immediately!
    expect(body.data.postClearCooldownUntil).toBeTruthy()
    expect(body.data.status.postClearCooldownUntil).toBeTruthy()
    expect(await inspectPlatformStopFile('zhilian', stateRoot)).toBeNull()
  })

  it('surfaces HR-friendly one-click recovery for Liepin ACCOUNT_ON_HOLD without CLI jargon and clears hold on confirm', async () => {
    const tmp = await createTempDir('dsh-liepin-hold-')
    const stateRoot = path.join(tmp, 'state')
    const sessionDir = path.join(tmp, 'sessions')
    const workspaceDir = path.join(tmp, 'workspace')
    await fs.mkdir(sessionDir, { recursive: true })

    let holdCleared = false
    const clearHoldCalls: string[] = []
    const liepinClient: ChannelProtocolClient = {
      platform: 'liepin',
      async doctor() {
        return {
          ok: holdCleared,
          exitCode: holdCleared ? 0 : 1,
          command: 'recruit-liepin doctor',
          data: {
            configured: true,
            accountBound: true,
            ready: holdCleared,
            issues: holdCleared
              ? []
              : [
                  {
                    code: 'ACCOUNT_ON_HOLD',
                    message: '账号处于暂停状态（LIEPIN_RESUME_IDENTITY_MISMATCH）。',
                    nextAction: '运行 recruit-liepin workspace clear-hold'
                  }
                ],
            raw: holdCleared
              ? { account: { bound: true, hold: null }, platformStop: { present: false } }
              : {
                  account: {
                    bound: true,
                    hold: { code: 'LIEPIN_RESUME_IDENTITY_MISMATCH' }
                  },
                  platformStop: { present: false }
                }
          },
          rawStdout: '{}',
          rawStderr: '',
          errorCode: holdCleared ? null : 'ACCOUNT_ON_HOLD',
          errorMessage: holdCleared
            ? null
            : '账号处于暂停状态（LIEPIN_RESUME_IDENTITY_MISMATCH）。',
          signal: classifyPlatformSignal(
            'liepin',
            holdCleared ? '{}' : 'ACCOUNT_ON_HOLD',
            holdCleared ? 0 : 1,
            holdCleared ? null : 'ACCOUNT_ON_HOLD'
          ),
          durationMs: 5
        }
      },
      async workspaceClearHold(note: string) {
        clearHoldCalls.push(note)
        holdCleared = true
        return {
          ok: true,
          exitCode: 0,
          command: 'recruit-liepin workspace clear-hold',
          data: { cleared: true },
          rawStdout: '{}',
          rawStderr: '',
          errorCode: null,
          errorMessage: null,
          signal: classifyPlatformSignal('liepin', '{}', 0, null),
          durationMs: 5
        }
      },
      async whoami() {
        return {
          ok: true,
          exitCode: 0,
          command: 'recruit-liepin whoami',
          data: { accountName: '朱鹏', accountId: 'lp-1', companyName: '国仪量子' },
          rawStdout: '{}',
          rawStderr: '',
          errorCode: null,
          errorMessage: null,
          signal: classifyPlatformSignal('liepin', '{}', 0, null),
          durationMs: 5
        }
      },
      async quota() {
        return {
          ok: true,
          exitCode: 0,
          command: 'recruit-liepin quota',
          data: { chatCredits: 10, resumeViewCredits: 5, activeJobCount: 2, summary: 'OK' },
          rawStdout: '{}',
          rawStderr: '',
          errorCode: null,
          errorMessage: null,
          signal: classifyPlatformSignal('liepin', '{}', 0, null),
          durationMs: 5
        }
      },
      abortActive: () => undefined
    }

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(sessionDir, 'liepin.json'),
      hrWorkspace: workspaceDir,
      platformStateRoot: stateRoot,
      whoamiRetryDelayMs: 0,
      protocolClients: { liepin: liepinClient }
    })

    const lpSnapshot: BrowserSessionSnapshot = {
      userAgent: 'Mozilla/5.0 Test',
      url: 'https://lpt.liepin.com/index',
      cookies: [
        { name: 'UniqueKey', value: 'fresh-lp-uid', domain: '.liepin.com', path: '/' },
        { name: 'lt_auth', value: 'fresh-lp-auth', domain: '.liepin.com', path: '/' },
        { name: 'AccessToken', value: 'fresh-lp-access', domain: '.liepin.com', path: '/' },
        { name: 'XSRF-TOKEN', value: 'fresh-lp-xsrf', domain: '.liepin.com', path: '/', httpOnly: false }
      ]
    }

    // Before clicking clear-stop: ACCOUNT_ON_HOLD must surface HR-friendly warning with canClearStop=true and zero CLI commands
    const holdStatus = await coordinator.syncFromBrowserSnapshot('liepin', lpSnapshot)
    expect(holdStatus.workspaceWarning?.code).toBe('ACCOUNT_ON_HOLD')
    expect(holdStatus.workspaceWarning?.canClearStop).toBe(true)
    expect(holdStatus.workspaceWarning?.message).toContain('安全暂停保护')
    expect(holdStatus.workspaceWarning?.remediation).not.toContain('recruit-liepin')
    expect(formatChannelSyncStatus('liepin', holdStatus, false, null).text).toBe(
      '安全暂停 · 待确认恢复'
    )

    // HR clicks one-click clear-stop button -> calls workspaceClearHold and restores green connected state
    const res = await coordinator.clearPlatformStopAndVerify('liepin', { snapshot: lpSnapshot })
    expect(clearHoldCalls.length).toBe(1)
    expect(res.status.state).toBe('human_gui')
    expect(res.status.workspaceWarning).toBeNull()
    expect(res.status.accountName).toBe('朱鹏')
  })
})

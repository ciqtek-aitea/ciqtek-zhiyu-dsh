import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ChannelSessionCoordinator,
  DEFAULT_QUOTA_STALE_TTL_MS,
  DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { classifyLiepinSignal, type CommandExecutor } from '../src/host/services/node-cli-runner.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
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

function makeOkCliResult(data: Record<string, unknown>) {
  return {
    ok: true as const,
    exitCode: 0,
    category: 'success' as const,
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify(data),
    rawStderr: '',
    signal: classifyLiepinSignal('{}', 0, { ok: true }),
    durationMs: 5
  }
}

describe('Item #306 Module 1: Fast whoami cache, lazy quota, and smart WebView handover', () => {
  it('skips blocking quota() during enterAiMode when quota is fresh, and refreshes lazily in background when stale (>30m)', async () => {
    const dir = await makeTempDir('dsh-306-quota-')
    let nowMs = 1_770_000_000_000
    const configStore = new ConfigStore({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const coordinator = new ChannelSessionCoordinator({
      configStore,
      now: () => nowMs,
      sleep: async () => undefined
    })

    let whoamiCalls = 0
    let quotaCalls = 0
    coordinator.registerProtocolClient('boss', {
      whoami: async () => {
        whoamiCalls += 1
        return makeOkCliResult({ accountName: 'Synthetic HR A', accountId: 'acc-boss-1' })
      },
      quota: async () => {
        quotaCalls += 1
        return makeOkCliResult({ quota: { greetRemaining: 95 } })
      },
      abortActive: vi.fn()
    })

    await coordinator.syncFromBrowserSnapshot('boss', {
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'cookie-val', domain: '.zhipin.com', path: '/' }]
    })
    expect(quotaCalls).toBe(1)

    // Advance 5 minutes (< 30m): enterAiMode must NOT invoke synchronous quota()
    nowMs += 5 * 60_000
    const statusFresh = await coordinator.enterAiMode('boss')
    expect(statusFresh.state).toBe('ai_running')
    expect(quotaCalls).toBe(1)
    expect(whoamiCalls).toBe(2)

    // Advance past 30m staleness window: enterAiMode returns immediately without blocking on quota(),
    // and triggers a detached background refresh when mutex is idle.
    await coordinator.takeOverToHuman('boss', { manualTakeover: false })
    nowMs += DEFAULT_QUOTA_STALE_TTL_MS + 60_000
    let resolveDelayedQuota!: () => void
    let quotaStarted = false
    coordinator.registerProtocolClient('boss', {
      whoami: async () => {
        whoamiCalls += 1
        return makeOkCliResult({ accountName: 'Synthetic HR A', accountId: 'acc-boss-1' })
      },
      quota: async () => {
        quotaStarted = true
        quotaCalls += 1
        await new Promise<void>((r) => {
          resolveDelayedQuota = r
        })
        return makeOkCliResult({ quota: { greetRemaining: 88 } })
      },
      abortActive: vi.fn()
    })

    const statusStale = await coordinator.enterAiMode('boss')
    expect(statusStale.state).toBe('ai_running')
    // enterAiMode resolved BEFORE the delayed quota call finished
    await new Promise((r) => setTimeout(r, 20))
    expect(quotaStarted).toBe(true)
    resolveDelayedQuota()
    await new Promise((r) => setTimeout(r, 20))
    expect(quotaCalls).toBe(2)
  })

  it('enforces 5-10s handover cooldown when WebView was active <15s, and drains in 0ms when WebView was idle >=15s', async () => {
    const dir = await makeTempDir('dsh-306-handover-')
    let nowMs = 1_770_000_000_000
    const sleeps: number[] = []
    const disconnectSpy = vi.fn(async () => undefined)

    const configStore = new ConfigStore({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state')
    })
    const coordinator = new ChannelSessionCoordinator({
      configStore,
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms)
        nowMs += ms
      },
      disconnectPartitionConnections: disconnectSpy
    })

    coordinator.registerProtocolClient('boss', {
      whoami: async () => makeOkCliResult({ accountName: 'Synthetic HR B', accountId: 'acc-boss-2' }),
      quota: async () => makeOkCliResult({}),
      abortActive: vi.fn()
    })

    // Sync from browser records WebView activity at nowMs
    await coordinator.syncFromBrowserSnapshot('boss', {
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'cookie-val', domain: '.zhipin.com', path: '/' }]
    })

    // Case 1: WebView active 3s ago (< 15s) -> MUST enforce 5-10s handover drain window
    nowMs += 3_000
    expect(coordinator.isWebviewRecentlyActive('boss')).toBe(true)
    sleeps.length = 0
    await coordinator.enterAiMode('boss')
    expect(sleeps.length).toBeGreaterThanOrEqual(1)
    expect(sleeps[0]).toBeGreaterThanOrEqual(5_000)
    expect(sleeps[0]).toBeLessThanOrEqual(10_000)
    const disconnectsAfterCase1 = disconnectSpy.mock.calls.length
    expect(disconnectsAfterCase1).toBeGreaterThanOrEqual(1)

    // Case 2: WebView idle for 20s (>= 15s) -> 0ms sleep while still severing partition connections
    await coordinator.takeOverToHuman('boss', { manualTakeover: false })
    nowMs += DEFAULT_WEBVIEW_ACTIVE_WINDOW_MS + 5_000
    expect(coordinator.isWebviewRecentlyActive('boss')).toBe(false)
    sleeps.length = 0
    await coordinator.enterAiMode('boss')
    expect(sleeps).toEqual([])
    expect(disconnectSpy.mock.calls.length).toBeGreaterThan(disconnectsAfterCase1)

    // Case 3: Fresh recordWebviewActivity re-arms the 15s window -> cooldown enforced again
    await coordinator.takeOverToHuman('boss', { manualTakeover: false })
    coordinator.recordWebviewActivity('boss')
    expect(coordinator.isWebviewRecentlyActive('boss')).toBe(true)
    sleeps.length = 0
    await coordinator.enterAiMode('boss')
    expect(sleeps.length).toBeGreaterThanOrEqual(1)
    expect(sleeps[0]).toBeGreaterThanOrEqual(5_000)
  })

  it('reuses enterAiRunning whoami cache in 0ms on recruit_channel_whoami and bypasses on forceFresh=true, plus handles webview-activity HTTP route', async () => {
    const dir = await makeTempDir('dsh-306-whoami-cache-')
    let cliWhoamiSpawns = 0
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        cliWhoamiSpawns += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { accountName: `LiveHR-${cliWhoamiSpawns}`, accountId: 'acc-live-1' }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
        stderr: ''
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/boss/index',
        cookies: [{ name: 'wt2', value: 'wt2-cache-test', domain: '.zhipin.com', path: '/' }]
      })

      // First call enters AI mode (which verifies whoami once) and populates freshWhoamiCache.
      // Because whoami was just verified inside enterAiMode, recruit_channel_whoami reuses it in 0ms!
      const spawnsBefore = cliWhoamiSpawns
      const firstWhoami = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
        platform: 'boss'
      })) as Record<string, unknown>
      expect(firstWhoami.ok).toBe(true)
      const firstData = firstWhoami.data as Record<string, unknown>
      expect(firstData.cachedByCoordinator).toBe(true)
      expect(cliWhoamiSpawns).toBe(spawnsBefore + 1)

      // Second call within 120s must NOT spawn any CLI subprocess at all
      const secondWhoami = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
        platform: 'boss'
      })) as Record<string, unknown>
      expect(secondWhoami.ok).toBe(true)
      expect((secondWhoami.data as Record<string, unknown>).cachedByCoordinator).toBe(true)
      expect(cliWhoamiSpawns).toBe(spawnsBefore + 1)

      // forceFresh: true MUST bypass cache and spawn a live CLI whoami
      const spawnsBeforeForce = cliWhoamiSpawns
      const forcedWhoami = (await host.toolRegistry.invokeTool('recruit_channel_whoami', {
        platform: 'boss',
        forceFresh: true
      })) as Record<string, unknown>
      expect(forcedWhoami.ok).toBe(true)
      expect((forcedWhoami.data as Record<string, unknown>).cachedByCoordinator).toBeUndefined()
      expect(cliWhoamiSpawns).toBeGreaterThan(spawnsBeforeForce)

      // HTTP route POST /api/recruiting/channels/boss/webview-activity records activity cleanly
      const httpRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/webview-activity',
        body: { accountId: 'default' }
      })
      expect(httpRes.status).toBe(200)
      expect(host.coordinator.isWebviewRecentlyActive('boss')).toBe(true)
    } finally {
      host.dispose()
    }
  })
})

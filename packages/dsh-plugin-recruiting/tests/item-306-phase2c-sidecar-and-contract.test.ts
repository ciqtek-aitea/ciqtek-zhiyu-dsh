import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { projectRecruitingInboxOutput } from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  inspectSlotLocksAndIntents,
  isSidecarCacheFilename
} from '../src/host/services/lock-inspector.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #306 Phase 2C: Sidecar cache safety audit & cross-repo CLI contract parity', () => {
  it('guarantees 0 staleLocks and 0 unresolvedIntents when all Phase 2A sidecar cache files & .pending temp files exist across all 4 platforms', async () => {
    const dir = await makeTempDir('dsh-306-phase2c-sidecar-')
    const hash32 = 'a'.repeat(32)
    const hash64 = 'b'.repeat(64)
    const samplePayload = {
      version: 1,
      status: 'pending', // deliberately mimic a lock/intent-like field to prove filename filtering is airtight
      accountId: 'acc-synth-1',
      verifiedAt: Date.now()
    }

    // 1. BOSS state dir: account-sessions/ sidecar caches + .pending temp files + <64-hex> dir
    const bossDir = path.join(dir, 'boss-operations')
    await writeJson(path.join(bossDir, 'account-sessions', `${hash32}.wasm-challenge.json`), samplePayload)
    await writeJson(
      path.join(bossDir, 'account-sessions', `${hash32}.wasm-challenge.json.pending-1111`),
      samplePayload
    )
    await writeJson(path.join(bossDir, 'account-sessions', `${hash32}.identity-ttl.json`), samplePayload)
    await writeJson(
      path.join(bossDir, 'account-sessions', `${hash32}.identity-ttl.json.pending-2222`),
      samplePayload
    )
    await writeJson(path.join(bossDir, 'account-sessions', `${hash32}.inbox-watermark.json`), samplePayload)
    await writeJson(
      path.join(bossDir, 'account-sessions', `${hash32}.inbox-watermark.json.pending-3333`),
      samplePayload
    )
    await fs.mkdir(path.join(bossDir, hash64), { recursive: true })

    const bossInspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      isPidAlive: () => false
    })
    expect(bossInspected.locks).toHaveLength(0)
    expect(bossInspected.staleLocks).toHaveLength(0)
    expect(bossInspected.unresolvedIntents).toHaveLength(0)
    expect(bossInspected.allUnresolvedIntents).toHaveLength(0)

    // 2. Zhilian state dir: root + requests/ defense-in-depth sidecars
    const zhilianDir = path.join(dir, 'zhilian-operations')
    for (const subdir of ['', 'requests']) {
      const base = subdir ? path.join(zhilianDir, subdir) : zhilianDir
      await writeJson(path.join(base, `${hash32}.identity-ttl.json`), samplePayload)
      await writeJson(path.join(base, `${hash32}.identity-ttl.json.pending-4444`), samplePayload)
      await writeJson(path.join(base, `${hash32}.inbox-watermark.json`), samplePayload)
      await writeJson(path.join(base, `${hash32}.inbox-watermark.json.pending-5555`), samplePayload)
      await writeJson(path.join(base, `${hash32}.job-detail-cache.json`), samplePayload)
      await writeJson(path.join(base, `${hash32}.job-detail-cache.json.pending-6666`), samplePayload)
    }

    const zhilianInspected = await inspectSlotLocksAndIntents(zhilianDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(zhilianInspected.locks).toHaveLength(0)
    expect(zhilianInspected.staleLocks).toHaveLength(0)
    expect(zhilianInspected.unresolvedIntents).toHaveLength(0)
    expect(zhilianInspected.allUnresolvedIntents).toHaveLength(0)

    // 3. Liepin state dir: root + account-sessions/
    const liepinDir = path.join(dir, 'liepin-operations')
    await writeJson(path.join(liepinDir, `${hash32}.identity-ttl.json`), samplePayload)
    await writeJson(path.join(liepinDir, `${hash32}.identity-ttl.json.pending-7777`), samplePayload)
    await writeJson(path.join(liepinDir, 'account-sessions', `${hash32}.identity-ttl.json`), samplePayload)

    const liepinInspected = await inspectSlotLocksAndIntents(liepinDir, {
      platform: 'liepin',
      isPidAlive: () => false
    })
    expect(liepinInspected.locks).toHaveLength(0)
    expect(liepinInspected.staleLocks).toHaveLength(0)
    expect(liepinInspected.unresolvedIntents).toHaveLength(0)

    // 4. 51job state dir: root + account-sessions/
    const job51Dir = path.join(dir, '51job-operations')
    await writeJson(path.join(job51Dir, `${hash32}.identity-ttl.json`), samplePayload)
    await writeJson(path.join(job51Dir, `${hash32}.identity-ttl.json.pending-8888`), samplePayload)
    await writeJson(path.join(job51Dir, 'account-sessions', `${hash32}.identity-ttl.json`), samplePayload)

    const job51Inspected = await inspectSlotLocksAndIntents(job51Dir, {
      platform: '51job',
      isPidAlive: () => false
    })
    expect(job51Inspected.locks).toHaveLength(0)
    expect(job51Inspected.staleLocks).toHaveLength(0)
    expect(job51Inspected.unresolvedIntents).toHaveLength(0)

    // 5. Verify helper discriminates sidecars vs real locks/intents accurately
    expect(isSidecarCacheFilename(`${hash32}.identity-ttl.json`)).toBe(true)
    expect(isSidecarCacheFilename(`${hash32}.wasm-challenge.json`)).toBe(true)
    expect(isSidecarCacheFilename(`${hash32}.inbox-watermark.json`)).toBe(true)
    expect(isSidecarCacheFilename(`${hash32}.job-detail-cache.json`)).toBe(true)
    expect(isSidecarCacheFilename(`${hash32}.identity-ttl.json.pending-uuid`)).toBe(true)
    expect(isSidecarCacheFilename('account.lock')).toBe(false)
    expect(isSidecarCacheFilename('req-123.intent.json')).toBe(false)
    expect(isSidecarCacheFilename('req-123.json')).toBe(false)
  })

  it('forwards --full / --max-hydrate, detects persistent sidecar watermark across restarts, and preserves Phase 2A incremental metadata verbatim', async () => {
    const dir = await makeTempDir('dsh-306-phase2c-contract-')
    const stateRoot = path.join(dir, 'state')
    const hash32 = 'c'.repeat(32)
    // Seed persistent Phase 2A watermark files BEFORE host starts (simulates post-restart state!)
    await writeJson(path.join(stateRoot, 'boss-operations', 'account-sessions', `${hash32}.inbox-watermark.json`), {
      version: 1,
      accountId: 'acc-boss-1',
      jobId: '',
      savedAt: new Date().toISOString(),
      contacts: {}
    })
    await writeJson(path.join(stateRoot, 'zhilian-operations', `${hash32}.inbox-watermark.json`), {
      version: 1,
      accountId: 'acc-zl-1',
      jobId: '',
      lastCheckedAt: Date.now(),
      seenUnreadFingerprints: {}
    })

    const capturedArgs: Array<{ platform: string; args: string[] }> = []
    const mockExec: CommandExecutor = async ({ binary, args }) => {
      const joined = `${binary} ${args.join(' ')}`
      const platform = joined.includes('recruit-boss') ? 'boss' : 'zhilian'
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { accountName: 'Contract HR', accountId: `acc-${platform}-1` }
          }),
          stderr: ''
        }
      }
      if (args.includes('inbox')) {
        capturedArgs.push({ platform, args: [...args] })
        if (platform === 'zhilian' && args.includes('--incremental')) {
          // Simulate Phase 2A cold-watermark fallback where CLI explicitly returns incremental: false
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                complete: true,
                unreadSessions: 1,
                incremental: false,
                watermarkUsed: false,
                pagesFetched: 2,
                newOrChangedCount: 1,
                stoppedAtWatermark: false,
                fallbackReason: 'no-valid-watermark',
                baselineRefreshed: true,
                items: [
                  {
                    sessionId: 'sess-1',
                    uid: 'u_zl_1',
                    resumeNumber: 'RN_ZL_1',
                    unreadCount: 1,
                    origin: 'candidateInitiated'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              complete: true,
              unreadSessions: 0,
              incremental: args.includes('--incremental'),
              watermarkUsed: args.includes('--incremental'),
              hydratedCount: 3,
              skippedUnchangedCount: 27,
              totalIndexContacts: 30,
              items: []
            }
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
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: mockExec
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        url: 'https://www.zhipin.com/web/boss/index',
        cookies: [{ name: 'wt2', value: 'boss-wt2', domain: '.zhipin.com', path: '/' }]
      })
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        cookies: [
          { name: 'at', value: 'zl-at', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'zl-rt', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await host.coordinator.enterAiMode('boss')
      await host.coordinator.enterAiMode('zhilian')

      // 1. BOSS auto-detects persistent sidecar watermark across restart & forwards --max-hydrate
      const bossInc = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'boss',
        maxHydrate: 25
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(bossInc.ok).toBe(true)
      expect(capturedArgs[0].args).toContain('--incremental')
      expect(capturedArgs[0].args).toContain('--max-hydrate')
      expect(capturedArgs[0].args).toContain('25')
      expect(bossInc.data).toMatchObject({
        incremental: true,
        watermarkUsed: true,
        hydratedCount: 3,
        skippedUnchangedCount: 27,
        totalIndexContacts: 30
      })

      // 2. BOSS full: true passes --full (and NOT --incremental)
      await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'boss',
        full: true
      })
      expect(capturedArgs[1].args).toContain('--full')
      expect(capturedArgs[1].args).not.toContain('--incremental')

      // 3. Zhilian auto-detects persistent sidecar watermark & preserves CLI's explicit incremental: false fallback verbatim!
      const zlInc = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'incremental'
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(zlInc.ok).toBe(true)
      expect(capturedArgs[2].args).toContain('--incremental')
      expect(zlInc.data).toMatchObject({
        incremental: false,
        watermarkUsed: false,
        pagesFetched: 2,
        newOrChangedCount: 1,
        stoppedAtWatermark: false,
        fallbackReason: 'no-valid-watermark',
        baselineRefreshed: true
      })

      // Verify projectRecruitingInboxOutput in dsh-plugin preserves all Phase 2A telemetry fields
      const dshProjected = projectRecruitingInboxOutput(
        {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: zlInc.data as unknown as Record<string, never>,
          errorCode: null,
          errorMessage: null,
          signal: null,
          durationMs: 10
        },
        { platform: 'zhilian' }
      ) as { data: Record<string, unknown> }
      expect(dshProjected.data).toMatchObject({
        incremental: false,
        watermarkUsed: false,
        pagesFetched: 2,
        newOrChangedCount: 1,
        stoppedAtWatermark: false,
        fallbackReason: 'no-valid-watermark',
        baselineRefreshed: true
      })
    } finally {
      host.dispose()
    }
  })
})

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  defaultPlatformSessionPath,
  defaultPlatformStateRoot
} from '../src/host/services/node-cli-runner.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-sandbox-isolation-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function realpathOrResolve(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath)
  try {
    return await fs.realpath(resolved)
  } catch {
    // Walk up to the nearest existing ancestor so macOS /var -> /private/var symlinks resolve consistently
    const suffix: string[] = []
    let current = resolved
    while (true) {
      const parent = path.dirname(current)
      if (parent === current) return resolved
      suffix.unshift(path.basename(current))
      current = parent
      try {
        const realAncestor = await fs.realpath(current)
        return path.join(realAncestor, ...suffix)
      } catch {
        // Keep walking up
      }
    }
  }
}

async function isInsideDir(candidatePath: string, parentDir: string): Promise<boolean> {
  const realParent = await realpathOrResolve(parentDir)
  const realCandidate = await realpathOrResolve(candidatePath)
  return realCandidate === realParent || realCandidate.startsWith(`${realParent}${path.sep}`)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Test Sandbox Isolation (Item #179 regression suite)', () => {
  it('forces Vitest worker HOME, os.homedir(), XDG_* and default platform session paths strictly inside os.tmpdir()', async () => {
    const effectiveHome = os.homedir()
    expect(process.env.HOME).toBe(effectiveHome)
    expect(await isInsideDir(effectiveHome, os.tmpdir())).toBe(true)

    const originalHome = process.env.DSH_VITEST_ORIGINAL_HOME
    if (originalHome) {
      expect(await realpathOrResolve(effectiveHome)).not.toBe(
        await realpathOrResolve(originalHome)
      )
      expect(await isInsideDir(effectiveHome, originalHome)).toBe(false)
    }

    expect(process.env.XDG_STATE_HOME).toBeDefined()
    expect(process.env.XDG_CONFIG_HOME).toBeDefined()
    expect(process.env.XDG_DATA_HOME).toBeDefined()
    expect(await isInsideDir(process.env.XDG_STATE_HOME!, effectiveHome)).toBe(true)
    expect(await isInsideDir(process.env.XDG_CONFIG_HOME!, effectiveHome)).toBe(true)
    expect(await isInsideDir(process.env.XDG_DATA_HOME!, effectiveHome)).toBe(true)

    for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
      const resolved = defaultPlatformSessionPath(platform)
      expect(await isInsideDir(resolved, effectiveHome)).toBe(true)
      if (originalHome) {
        expect(await isInsideDir(resolved, originalHome)).toBe(false)
      }
    }
    expect(await isInsideDir(defaultPlatformStateRoot(), effectiveHome)).toBe(true)
  })

  it('writes syncFromBrowserSnapshot ONLY inside the isolated temp sandbox even when caller omits platformSessionPaths/platformStateRoot', async () => {
    const dir = await makeTempDir()
    const effectiveHome = os.homedir()
    const originalHome = process.env.DSH_VITEST_ORIGINAL_HOME

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot-2'))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              accountName: isSlot2 ? '测试副号' : '测试主号',
              accountId: isSlot2 ? 'test-slot2-uid' : 'test-default-uid'
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      const createResp = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { accountId: 'slot-2', label: '测试副号' }
      })
      expect(createResp.status).toBe(201)

      const bossSnap = {
        cookies: [{ name: 'wt2', value: 'sandbox-only-wt2', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Chrome/134',
        url: 'https://www.zhipin.com/web/chat/index'
      }
      const zhilianSnap = {
        cookies: [
          { name: 'at', value: 'sandbox-only-at', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'sandbox-only-rt', domain: '.zhaopin.com', path: '/' }
        ],
        userAgent: 'Chrome/134',
        url: 'https://rd6.zhaopin.com/'
      }

      await plugin.coordinator.syncFromBrowserSnapshot('boss', bossSnap, 'default')
      await plugin.coordinator.syncFromBrowserSnapshot('boss', bossSnap, 'slot-2')
      await plugin.coordinator.syncFromBrowserSnapshot('zhilian', zhilianSnap, 'default')

      const writtenPaths = [
        plugin.coordinator.getPlatformSessionPath('boss', 'default'),
        plugin.coordinator.getPlatformSessionPath('boss', 'slot-2'),
        plugin.coordinator.getPlatformSessionPath('zhilian', 'default')
      ]

      for (const writtenPath of writtenPaths) {
        await expect(fs.access(writtenPath)).resolves.toBeUndefined()
        expect(await isInsideDir(writtenPath, effectiveHome)).toBe(true)
        expect(await isInsideDir(writtenPath, os.tmpdir())).toBe(true)
        if (originalHome) {
          expect(await isInsideDir(writtenPath, originalHome)).toBe(false)
        }
      }
    } finally {
      plugin.dispose()
    }
  })

  it('respects explicit platformStateRoot and platformSessionPaths on createRecruitingHostPlugin so files stay strictly inside the test temp dir', async () => {
    const dir = await makeTempDir()
    const stateRoot = path.join(dir, 'custom-state')
    const sessionsDir = path.join(dir, 'custom-sessions')

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformStateRoot: stateRoot,
      platformSessionPaths: {
        boss: path.join(stateRoot, 'boss-operations', 'session.json'),
        zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
        '51job': path.join(sessionsDir, '51job.json')
      },
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot-2'))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              accountName: isSlot2 ? '隔离副号' : '隔离主号',
              accountId: isSlot2 ? 'iso-slot2' : 'iso-default'
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      const addResp = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { accountId: 'slot-2', label: '隔离副号' }
      })
      expect(addResp.status).toBe(201)

      const snap = {
        cookies: [{ name: 'wt2', value: 'explicit-temp-only', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Chrome/134',
        url: 'https://www.zhipin.com/web/chat/index'
      }
      await plugin.coordinator.syncFromBrowserSnapshot('boss', snap, 'default')
      await plugin.coordinator.syncFromBrowserSnapshot('boss', snap, 'slot-2')

      const defaultBossPath = plugin.coordinator.getPlatformSessionPath('boss', 'default')
      const slot2BossPath = plugin.coordinator.getPlatformSessionPath('boss', 'slot-2')

      expect(await isInsideDir(defaultBossPath, dir)).toBe(true)
      expect(await isInsideDir(slot2BossPath, stateRoot)).toBe(true)
      await expect(fs.access(defaultBossPath)).resolves.toBeUndefined()
      await expect(fs.access(slot2BossPath)).resolves.toBeUndefined()
    } finally {
      plugin.dispose()
    }
  })

  it('dynamically honors process.env.HOME at call time without stale module-load caching', async () => {
    const customHome = await makeTempDir('dsh-dynamic-home-')
    const prevHome = process.env.HOME
    try {
      process.env.HOME = customHome
      expect(defaultPlatformSessionPath('boss')).toBe(
        path.join(customHome, '.local', 'state', 'boss-operations', 'session.json')
      )
      expect(defaultPlatformSessionPath('zhilian')).toBe(
        path.join(customHome, '.local', 'state', 'zhilian-operations', 'session.json')
      )

      const store = new ConfigStore({ hrWorkspace: path.join(customHome, 'ws') })
      const slot2 = await store.addChannelAccountSlot('boss', {
        accountId: 'slot-2',
        label: '动态HOME副号'
      })
      expect(slot2.stateRoot).toBe(
        path.join(customHome, '.local', 'state', 'boss-operations', 'slots', 'slot-2')
      )
      expect(slot2.sessionPath).toBe(
        path.join(customHome, '.local', 'state', 'boss-operations', 'slots', 'slot-2', 'session.json')
      )
    } finally {
      process.env.HOME = prevHome
    }
  })
})

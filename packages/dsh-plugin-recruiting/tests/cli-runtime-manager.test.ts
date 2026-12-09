import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  CliRuntimeManager,
  resolveActiveRecruitingSkillsPathSync
} from '../src/host/services/cli-runtime-manager.js'
import { ConfigStore } from '../src/host/services/config-store.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-cli-mgr-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFakeRecruitingSkillsDir(
  rootDir: string,
  options: { version?: string; commitSha?: string; brokenPlatform?: string } = {}
): Promise<string> {
  const packages = ['recruiting-core', 'auth', 'zhiyu', 'liepin', 'boss', 'zhilian', '51job']
  await fs.mkdir(path.join(rootDir, 'packages'), { recursive: true })
  await fs.writeFile(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: '@ciqtek/recruiting-skills', version: options.version ?? '0.9.0', type: 'module' }),
    'utf8'
  )
  await fs.writeFile(
    path.join(rootDir, 'package-lock.json'),
    JSON.stringify({ name: '@ciqtek/recruiting-skills', lockfileVersion: 3 }),
    'utf8'
  )
  await fs.mkdir(path.join(rootDir, 'node_modules'), { recursive: true })

  for (const pkg of packages) {
    const pkgDir = path.join(rootDir, 'packages', pkg)
    await fs.mkdir(pkgDir, { recursive: true })
    await fs.writeFile(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: `@ciqtek/${pkg}`, version: options.version ?? '0.9.0', type: 'module' }),
      'utf8'
    )
    if (['liepin', 'boss', 'zhilian', '51job'].includes(pkg)) {
      const binDir = path.join(pkgDir, 'bin')
      await fs.mkdir(binDir, { recursive: true })
      const body =
        options.brokenPlatform === pkg
          ? 'console.error("BROKEN_CLI"); process.exit(2);\n'
          : `console.log("recruit-${pkg} help ok (${options.version ?? '0.9.0'})");\n`
      await fs.writeFile(path.join(binDir, `recruit-${pkg}.mjs`), body, { mode: 0o755 })
    }
  }
  if (options.commitSha) {
    await fs.writeFile(
      path.join(rootDir, 'cli-bundle-manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        sourceRepo: 'https://github.com/ciqtek-aitea/recruiting-skills.git',
        branch: 'cli-dev',
        commitSha: options.commitSha,
        version: options.version ?? '0.9.0'
      }),
      'utf8'
    )
  }
  return rootDir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('CliRuntimeManager (zero-config bundled CLI resolution & atomic updater)', () => {
  it('resolves active CLI by strict priority: user_updated > valid saved > bundled, and auto-heals missing saved path', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const bundled = await createFakeRecruitingSkillsDir(path.join(dir, 'bundled'), {
      version: '0.9.0-bundled',
      commitSha: 'aaaa111'
    })
    const staleSaved = path.join(dir, 'non-existent-skills')

    // Stale saved config path automatically falls back to bundled CLI (zero CLI_NOT_FOUND!)
    const resolvedFromStale = resolveActiveRecruitingSkillsPathSync({
      savedConfigPath: staleSaved,
      hrWorkspace,
      bundledPathOverride: bundled
    })
    expect(resolvedFromStale).toEqual({ path: bundled, source: 'bundled', exists: true })

    // User-updated runtime takes precedence over both saved and bundled
    const userRuntime = path.join(hrWorkspace, '.workbench', 'cli-runtime', 'recruiting-skills')
    await createFakeRecruitingSkillsDir(userRuntime, { version: '0.9.1-user', commitSha: 'bbbb222' })
    const resolvedUser = resolveActiveRecruitingSkillsPathSync({
      savedConfigPath: staleSaved,
      hrWorkspace,
      bundledPathOverride: bundled
    })
    expect(resolvedUser).toEqual({ path: userRuntime, source: 'user_updated', exists: true })
  })

  it('atomically updates CLI from local source with 4-platform smoke check, rolls back on broken CLI, and supports resetToBundled', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const bundled = await createFakeRecruitingSkillsDir(path.join(dir, 'bundled'), {
      version: '0.9.0-bundled',
      commitSha: '1111111'
    })
    const newSource = await createFakeRecruitingSkillsDir(path.join(dir, 'v2-src'), {
      version: '0.9.2-updated',
      commitSha: '2222222'
    })
    const brokenSource = await createFakeRecruitingSkillsDir(path.join(dir, 'broken-src'), {
      version: '0.9.3-broken',
      brokenPlatform: 'boss'
    })

    const configStore = new ConfigStore({ hrWorkspace, defaultRecruitingSkillsPath: bundled })
    let activePath = bundled
    const manager = new CliRuntimeManager({
      configStore,
      getActivePath: () => activePath,
      getNodeBinaryPath: () => process.execPath,
      bundledPathOverride: bundled,
      onCliPathUpdated: (nextPath) => {
        activePath = nextPath
      }
    })

    const initial = await manager.getStatus()
    expect(initial.source).toBe('bundled')
    expect(initial.allPlatformsReady).toBe(true)
    expect(initial.updateCommand).toBe('zhiyu-update-cli')
    expect(initial.manifest?.commitSha).toBe('1111111')

    // 1. Valid update succeeds & hot-reloads activePath
    const updated = await manager.updateCli({ sourceDir: newSource })
    expect(updated.ok).toBe(true)
    expect(updated.action).toBe('updated')
    expect(updated.version).toBe('0.9.2-updated')
    expect(updated.verifiedPlatforms).toEqual(['liepin', 'boss', 'zhilian', '51job'])
    expect(activePath).toBe(manager.getUserRuntimePath())

    // 2. Broken CLI is rejected during 4-platform smoke check WITHOUT touching working user runtime
    await expect(manager.updateCli({ sourceDir: brokenSource })).rejects.toThrow('CLI_SMOKE_FAILED_BOSS')
    const afterBroken = await manager.getStatus()
    expect(afterBroken.source).toBe('user_updated')
    expect(afterBroken.manifest?.version).toBe('0.9.2-updated')

    // 3. Reset to bundled restores bundled CLI cleanly
    const reset = await manager.updateCli({ resetToBundled: true })
    expect(reset.action).toBe('reset_to_bundled')
    expect(reset.activePath).toBe(bundled)
    expect(activePath).toBe(bundled)
  })

  it('exposes GET /api/recruiting/cli/status and POST /api/recruiting/cli/update on the HTTP router', async () => {
    const dir = await makeTempDir()
    const hrWorkspace = path.join(dir, 'ws')
    const skillsV1 = await createFakeRecruitingSkillsDir(path.join(dir, 'v1'), { version: '0.9.0' })
    const skillsV2 = await createFakeRecruitingSkillsDir(path.join(dir, 'v2'), { version: '0.9.5' })

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      recruitingSkillsPath: skillsV1,
      nodeBinaryPath: process.execPath
    })
    try {
      const statusRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/cli/status'
      })
      expect(statusRes.status).toBe(200)
      const statusBody = statusRes.body as { ok: boolean; data: { allPlatformsReady: boolean; updateCommand: string } }
      expect(statusBody.ok).toBe(true)
      expect(statusBody.data.allPlatformsReady).toBe(true)
      expect(statusBody.data.updateCommand).toBe('zhiyu-update-cli')

      const updateRes = await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/cli/update',
        body: { sourceDir: skillsV2 }
      })
      expect(updateRes.status).toBe(200)
      const updateBody = updateRes.body as { ok: boolean; data: { version: string; verifiedPlatforms: string[] } }
      expect(updateBody.ok).toBe(true)
      expect(updateBody.data.version).toBe('0.9.5')
      expect(updateBody.data.verifiedPlatforms).toEqual(['liepin', 'boss', 'zhilian', '51job'])
    } finally {
      host.dispose()
    }
  })
})

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const BOOTSTRAP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'bootstrap-hr-desktop.mjs')
const MIGRATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'migrate-hr-bots-local-lock.mjs')
const MOUNT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'mount-plugin-into-dsh.sh')
const LOCAL_PLUGIN_SPEC = 'file:./.local-plugins/dsh-plugin-recruiting'
const LOCAL_BOTS_SPEC = 'file:./.local-plugins/dsh-bots'

const tmpDirs: string[] = []

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function writeFileEnsure(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, content, 'utf8')
}

function createFakeBundleDir(rootDir: string, buildId = 'test-build-1'): string {
  const bundleDir = path.join(rootDir, 'bundled-recruiting-suite')
  const pluginDir = path.join(bundleDir, 'plugins', '@ciqtek', 'dsh-plugin-recruiting')
  const botsDir = path.join(bundleDir, 'plugins', '@kadaliao', 'dsh-bots')
  const zodDir = path.join(bundleDir, 'extra-node-modules', 'zod')

  writeFileEnsure(
    path.join(bundleDir, 'suite-manifest.json'),
    JSON.stringify({ schemaVersion: 1, suiteVersion: '0.1.0', buildId }, null, 2)
  )
  writeFileEnsure(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({ name: '@ciqtek/dsh-plugin-recruiting', version: '0.1.0', type: 'module' })
  )
  writeFileEnsure(path.join(pluginDir, 'dist', 'index.js'), 'export default {}\n')
  writeFileEnsure(path.join(pluginDir, 'dist', 'client.js'), 'export default {}\n')
  writeFileEnsure(path.join(pluginDir, 'cordis.patch.yml'), '- id: recruiting\n')
  for (const name of ['desktop-startup.mjs', 'schedule-rebind.mjs']) {
    writeFileEnsure(path.join(pluginDir, 'bin', name), fs.readFileSync(path.join(__dirname, '../bin', name), 'utf8'))
  }
  writeFileEnsure(path.join(pluginDir, 'bin', 'zhiyu-update-cli.mjs'), '#!/usr/bin/env node\n')
  for (const platform of ['liepin', 'boss', 'zhilian', '51job']) {
    writeFileEnsure(
      path.join(
        pluginDir,
        'vendor',
        'recruiting-skills',
        'packages',
        platform,
        'bin',
        `recruit-${platform}.mjs`
      ),
      '#!/usr/bin/env node\n'
    )
  }
  writeFileEnsure(
    path.join(pluginDir, 'vendor', 'presets', 'bots-team.json'),
    JSON.stringify({
      primary: {
        name: '招聘总控',
        handle: 'zp',
        color: '#24473c',
        bio: 'primary',
        persona: 'primary',
        skillDirs: []
      },
      commonRules: 'common',
      specialists: []
    })
  )
  writeFileEnsure(
    path.join(botsDir, 'package.json'),
    JSON.stringify({ name: '@kadaliao/dsh-bots', version: '0.24.2' })
  )
  writeFileEnsure(
    path.join(zodDir, 'package.json'),
    JSON.stringify({ name: 'zod', version: '3.24.4', main: 'index.js' })
  )
  writeFileEnsure(path.join(zodDir, 'index.js'), 'module.exports = { z: {} }\n')
  return bundleDir
}

function runBootstrap(bundleDir: string, homeDir: string, dshHome: string, extraArgs: string[] = []): void {
  execFileSync(
    process.execPath,
    [
      BOOTSTRAP_SCRIPT,
      '--bundle-dir',
      bundleDir,
      '--dsh-home',
      dshHome,
      '--profile',
      'desktop',
      '--home',
      homeDir,
      ...extraArgs
    ],
    { stdio: 'pipe' }
  )
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('bootstrap-hr-desktop local file: plugin spec regression', () => {
  it('installs plugin into .local-plugins, symlinks node_modules, and writes file: spec + both bundles on fresh install', () => {
    const root = makeTmpDir('zhiyu-bootstrap-fresh-')
    const bundleDir = createFakeBundleDir(root, 'fresh-1')
    const homeDir = path.join(root, 'home')
    const dshHome = path.join(homeDir, '.dsh')
    const profileDir = path.join(dshHome, 'profiles', 'desktop')

    runBootstrap(bundleDir, homeDir, dshHome)

    const localPluginDir = path.join(profileDir, '.local-plugins', 'dsh-plugin-recruiting')
    const linkPath = path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting')
    expect(fs.existsSync(path.join(localPluginDir, 'dist', 'client.js'))).toBe(true)
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(localPluginDir))

    const pkgPath = path.join(profileDir, 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    expect(pkg.dependencies['@ciqtek/dsh-plugin-recruiting']).toBe(LOCAL_PLUGIN_SPEC)
    expect(pkg.dependencies['@kadaliao/dsh-bots']).toBe(LOCAL_BOTS_SPEC)
    expect(pkg.dependenciesMeta?.['@kadaliao/dsh-bots']?.injected).toBe(true)
    expect(pkg.dsh.profile.bundles).toContain('@ciqtek/dsh-plugin-recruiting')
    expect(pkg.dsh.profile.bundles).toContain('@kadaliao/dsh-bots')
    expect(fs.statSync(pkgPath).mode & 0o777).toBe(0o600)

    const wsYaml = fs.readFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
    expect(wsYaml).toMatch(/^nodeLinker:\s*hoisted$/m)
    expect(wsYaml).toMatch(/^autoInstallPeers:\s*false$/m)

    const installedBotsDir = path.join(profileDir, 'node_modules', '@kadaliao', 'dsh-bots')
    const localBotsDir = path.join(profileDir, '.local-plugins', 'dsh-bots')
    expect(fs.lstatSync(installedBotsDir).isSymbolicLink()).toBe(false)
    expect(fs.realpathSync(installedBotsDir)).toBe(
      path.join(fs.realpathSync(profileDir), 'node_modules', '@kadaliao', 'dsh-bots')
    )
    expect(fs.existsSync(path.join(localBotsDir, 'package.json'))).toBe(true)

    // Verify Node module resolution from the realpath inside `.local-plugins/` resolves embedded
    // `<localPluginDir>/node_modules/zod` even if top-level `<profileDir>/node_modules/zod` is removed.
    fs.rmSync(path.join(profileDir, 'node_modules', 'zod'), { recursive: true, force: true })
    const reqFromLocalPlugin = createRequire(path.join(localPluginDir, 'dist', 'index.js'))
    expect(fs.realpathSync(reqFromLocalPlugin.resolve('zod'))).toBe(
      fs.realpathSync(path.join(localPluginDir, 'node_modules', 'zod', 'index.js'))
    )
  })

  it('losslessly upgrades legacy "0.1.0" dependency and physical node_modules dir even when stamp matches', () => {
    const root = makeTmpDir('zhiyu-bootstrap-upgrade-')
    const bundleDir = createFakeBundleDir(root, 'same-stamp')
    const homeDir = path.join(root, 'home')
    const dshHome = path.join(homeDir, '.dsh')
    const profileDir = path.join(dshHome, 'profiles', 'desktop')

    // Seed legacy layout: physical directory under node_modules + "0.1.0" spec + matching stamp
    const legacyInstalledDir = path.join(
      profileDir,
      'node_modules',
      '@ciqtek',
      'dsh-plugin-recruiting'
    )
    writeFileEnsure(path.join(legacyInstalledDir, 'dist', 'client.js'), 'legacy\n')
    writeFileEnsure(
      path.join(
        legacyInstalledDir,
        'vendor',
        'recruiting-skills',
        'packages',
        'liepin',
        'bin',
        'recruit-liepin.mjs'
      ),
      'legacy\n'
    )
    writeFileEnsure(
      path.join(profileDir, '.zhiyu-suite-bootstrap.json'),
      JSON.stringify({ bundleStamp: '0.1.0:same-stamp', bootstrappedAt: '2026-12-01T00:00:00Z' })
    )
    writeFileEnsure(
      path.join(profileDir, 'package.json'),
      JSON.stringify(
        {
          name: 'dsh-profile-desktop',
          private: true,
          dependencies: {
            dshmarket: '^1.73.6',
            '@ciqtek/dsh-plugin-recruiting': '0.1.0',
            '@kadaliao/dsh-bots': '0.24.2'
          },
          dsh: {
            profile: {
              bundles: [
                '@deepseek-ai/dsh-base',
                '@deepseek-ai/dsh-web-app',
                '@deepseek-ai/dsh-desktop-host',
                'dshmarket',
                '@ciqtek/dsh-plugin-recruiting'
              ]
            }
          }
        },
        null,
        2
      )
    )

    // Run WITHOUT --force: fast-path must detect legacy layout + "0.1.0" and upgrade automatically
    runBootstrap(bundleDir, homeDir, dshHome)

    const localPluginDir = path.join(profileDir, '.local-plugins', 'dsh-plugin-recruiting')
    const linkPath = path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting')
    expect(fs.existsSync(path.join(localPluginDir, 'dist', 'client.js'))).toBe(true)
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(localPluginDir))

    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    expect(pkg.dependencies['@ciqtek/dsh-plugin-recruiting']).toBe(LOCAL_PLUGIN_SPEC)
    expect(pkg.dependencies['@kadaliao/dsh-bots']).toBe(LOCAL_BOTS_SPEC)
    expect(pkg.dependenciesMeta?.['@kadaliao/dsh-bots']?.injected).toBe(true)
    expect(pkg.dependencies.dshmarket).toBe('^1.73.6')
    expect(pkg.dsh.profile.bundles).toContain('dshmarket')
    expect(pkg.dsh.profile.bundles).toContain('@ciqtek/dsh-plugin-recruiting')
    expect(pkg.dsh.profile.bundles).toContain('@kadaliao/dsh-bots')

    // A same-stamp restart still performs the offline binding check outside install().
    if (process.platform === 'darwin') {
      const fakePs = path.join(root, 'tools/ps')
      writeFileEnsure(fakePs, '#!/bin/sh\nexit 0\n')
      fs.chmodSync(fakePs, 0o700)
      const sentinel = path.join(localPluginDir, 'same-stamp-marker')
      writeFileEnsure(sentinel, 'untouched')
      const schedule = path.join(dshHome, 'storages/schedule.json')
      writeFileEnsure(path.join(dshHome, 'cache/bots/bots.json'), JSON.stringify({
        bots: [{ id: 'b', sessionId: 'new', handle: 'boss' }]
      }))
      writeFileEnsure(path.join(dshHome, 'cache/bots/topics.json'), JSON.stringify({
        bots: { b: { current: { sessionId: 'new' }, history: [{ sessionId: 'old' }] } }
      }))
      writeFileEnsure(schedule, JSON.stringify({ tables: { tasks: { one: {
        target: { sessionId: 'old' }, record: { prompt: 'unchanged' }, status: 'active'
      } } } }))
      execFileSync(process.execPath, [
        BOOTSTRAP_SCRIPT, '--desktop-start', '--bundle-dir', bundleDir, '--home', homeDir, '--dsh-home', dshHome
      ], { env: { HOME: homeDir, PATH: path.dirname(fakePs) }, stdio: 'pipe' })
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('untouched')
      expect(JSON.parse(fs.readFileSync(schedule, 'utf8')).tables.tasks.one.target.sessionId).toBe('new')
    } else runBootstrap(bundleDir, homeDir, dshHome)
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(
      JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')).dependencies[
        '@ciqtek/dsh-plugin-recruiting'
      ]
    ).toBe(LOCAL_PLUGIN_SPEC)
  })

  it('mount-plugin-into-dsh.sh installs into .local-plugins, symlinks node_modules, and upgrades legacy "0.1.0"', () => {
    const root = makeTmpDir('zhiyu-mount-script-')
    const fakePluginDir = path.join(root, 'fake-plugin')
    const dshHome = path.join(root, '.dsh')
    const profileDir = path.join(dshHome, 'profiles', 'desktop')

    writeFileEnsure(
      path.join(fakePluginDir, 'package.json'),
      JSON.stringify({ name: '@ciqtek/dsh-plugin-recruiting', version: '0.1.0' })
    )
    writeFileEnsure(path.join(fakePluginDir, 'dist', 'index.js'), 'export const host = 1\n')
    writeFileEnsure(path.join(fakePluginDir, 'dist', 'client.js'), 'export const client = 1\n')
    writeFileEnsure(path.join(fakePluginDir, 'cordis.patch.yml'), '- id: recruiting\n')
    writeFileEnsure(
      path.join(profileDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-desktop',
        private: true,
        dependencies: {
          '@ciqtek/dsh-plugin-recruiting': '0.1.0',
          '@kadaliao/dsh-bots': '0.24.2'
        },
        dsh: {
          profile: {
            bundles: ['@deepseek-ai/dsh-base']
          }
        }
      })
    )
    // Pre-existing physical directory in node_modules should be replaced cleanly by symlink
    writeFileEnsure(
      path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting', 'stale.txt'),
      'stale'
    )

    execFileSync(
      'bash',
      [
        MOUNT_SCRIPT,
        '--dsh-home',
        dshHome,
        '--profile',
        'desktop',
        '--plugin-dir',
        fakePluginDir,
        '--skip-build'
      ],
      { stdio: 'pipe' }
    )

    const localPluginDir = path.join(profileDir, '.local-plugins', 'dsh-plugin-recruiting')
    const linkPath = path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting')
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(fs.realpathSync(linkPath)).toBe(fs.realpathSync(localPluginDir))
    expect(fs.existsSync(path.join(linkPath, 'stale.txt'))).toBe(false)

    const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    expect(pkg.dependencies['@ciqtek/dsh-plugin-recruiting']).toBe(LOCAL_PLUGIN_SPEC)
    expect(pkg.dependencies['@kadaliao/dsh-bots']).toBe('0.24.2')
    expect(pkg.dsh.profile.bundles).toContain('@ciqtek/dsh-plugin-recruiting')
    expect(pkg.dsh.profile.bundles).toContain('@kadaliao/dsh-bots')
  })

  it('migrate-hr-bots-local-lock.mjs refuses non-0.24.2 (e.g. Neo 0.31.1), symlinked, or 1-byte tampered Bots without mutating files', () => {
    const root = makeTmpDir('zhiyu-migrate-neg-')
    const dshHome = path.join(root, '.dsh')
    const profileDir = path.join(dshHome, 'profiles', 'desktop')
    const localPluginDir = path.join(profileDir, '.local-plugins', 'dsh-plugin-recruiting')
    const botsDir = path.join(profileDir, 'node_modules', '@kadaliao', 'dsh-bots')
    const zodDir = path.join(profileDir, 'node_modules', 'zod')

    writeFileEnsure(path.join(localPluginDir, 'package.json'), JSON.stringify({ name: '@ciqtek/dsh-plugin-recruiting', version: '0.1.0' }))
    fs.mkdirSync(path.join(profileDir, 'node_modules', '@ciqtek'), { recursive: true })
    fs.symlinkSync(localPluginDir, path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting'))
    writeFileEnsure(path.join(zodDir, 'package.json'), JSON.stringify({ name: 'zod', version: '3.25.76', main: 'index.js' }))
    writeFileEnsure(path.join(zodDir, 'index.js'), 'module.exports = { z: {} }\n')

    const origPkgRaw = JSON.stringify({
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: {
        '@ciqtek/dsh-plugin-recruiting': LOCAL_PLUGIN_SPEC,
        '@kadaliao/dsh-bots': '0.31.1'
      },
      dsh: { profile: { bundles: ['@ciqtek/dsh-plugin-recruiting', '@kadaliao/dsh-bots'] } }
    }, null, 2) + '\n'
    writeFileEnsure(path.join(profileDir, 'package.json'), origPkgRaw)

    // Case 1: Neo 0.31.1 must be refused without touching package.json or .local-plugins/dsh-bots
    writeFileEnsure(path.join(botsDir, 'package.json'), JSON.stringify({ name: '@kadaliao/dsh-bots', version: '0.31.1' }))
    writeFileEnsure(path.join(botsDir, 'index.js'), '// 0.31.1\n')
    expect(() =>
      execFileSync(process.execPath, [MIGRATE_SCRIPT, '--dsh-home', dshHome, '--allow-running'], { stdio: 'pipe' })
    ).toThrow(/INCOMPATIBLE_BOTS_PACKAGE/)
    expect(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')).toBe(origPkgRaw)
    expect(fs.existsSync(path.join(profileDir, '.local-plugins', 'dsh-bots'))).toBe(false)

    // Case 2: 0.24.2 with wrong digest (1-byte tampered / synthetic index.js) must be refused
    writeFileEnsure(path.join(botsDir, 'package.json'), JSON.stringify({ name: '@kadaliao/dsh-bots', version: '0.24.2' }))
    writeFileEnsure(path.join(botsDir, 'index.js'), '// tampered 1 byte\n')
    expect(() =>
      execFileSync(process.execPath, [MIGRATE_SCRIPT, '--dsh-home', dshHome, '--allow-running'], { stdio: 'pipe' })
    ).toThrow(/INCOMPATIBLE_BOTS_PACKAGE/)
    expect(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8')).toBe(origPkgRaw)
  })
})

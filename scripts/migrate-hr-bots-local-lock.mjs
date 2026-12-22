#!/usr/bin/env node
/**
 * Lightweight, offline-safe migration for deployed HR Macs (73245a8 desktop shell):
 *  1. Verifies `<profileDir>/node_modules/@kadaliao/dsh-bots` is a non-symlink 0.24.2 package
 *     with exact Item #558 guarded digest (`ef17e781...`); refuses to touch Neo (0.31.1) or any
 *     tampered/unknown installation (fail-closed `INCOMPATIBLE_BOTS_PACKAGE`).
 *  2. Mirrors the verified Bots package into `<profileDir>/.local-plugins/dsh-bots` while keeping
 *     `<profileDir>/node_modules/@kadaliao/dsh-bots` as a real physical directory (100% compatible
 *     with existing `73245a8` shell `bootstrap-hr-desktop.mjs:930-938` realpath + SHA-256 check).
 *  3. Switches `package.json` dependency `@kadaliao/dsh-bots` to `"file:./.local-plugins/dsh-bots"`
 *     with `dependenciesMeta["@kadaliao/dsh-bots"].injected = true`, and ensures `pnpm-workspace.yaml`
 *     uses `nodeLinker: hoisted` + `autoInstallPeers: false` (natively silencing Bots update banner,
 *     sidebar pill/dot, and DSH Plugin Manager update button with zero npm `listVersions` requests).
 *  4. Embeds Zod v3 into `<profileDir>/.local-plugins/dsh-plugin-recruiting/node_modules/zod` so
 *     future `pnpm` runs can never break `@ciqtek/dsh-plugin-recruiting` by pruning top-level `zod`.
 *
 * Safety invariants:
 *  - NEVER modifies `DeepSeek Harness.app`, `.credentials.yaml`, `bots.json`, `schedule.json`, or sessions.
 *  - Refuses to mutate while `dsh-desktop-host` or `ds-bot` is running (unless `--dry-run` or `--allow-running`).
 *
 * Usage:
 *   node scripts/migrate-hr-bots-local-lock.mjs [--dsh-home ~/.dsh] [--profile desktop] [--zod-source <dir>] [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const PLUGIN_PACKAGE_NAME = '@ciqtek/dsh-plugin-recruiting'
const BOTS_PACKAGE_NAME = '@kadaliao/dsh-bots'
const LOCAL_PLUGIN_REL_DIR = path.join('.local-plugins', 'dsh-plugin-recruiting')
const LOCAL_PLUGIN_SPEC = 'file:./.local-plugins/dsh-plugin-recruiting'
const LOCAL_BOTS_REL_DIR = path.join('.local-plugins', 'dsh-bots')
const LOCAL_BOTS_SPEC = 'file:./.local-plugins/dsh-bots'
const GUARDED_BOTS = 'ef17e7814f1bc02d922847cea1b15e06e526d6ed8b58873a0704e6e16865131f'
const LEGACY_BOTS_LOCK_ENTRY = '@kadaliao/dsh-bots@0.24.2'

function parseArgs(argv) {
  const opts = {
    dshHome: null,
    homeDir: os.homedir(),
    profile: 'desktop',
    zodSource: null,
    appPath: '/Applications/DeepSeek Harness.app',
    dryRun: false,
    allowRunning: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i]
    else if (a === '--home' && argv[i + 1]) opts.homeDir = argv[++i]
    else if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i]
    else if (a === '--zod-source' && argv[i + 1]) opts.zodSource = argv[++i]
    else if (a === '--app-path' && argv[i + 1]) opts.appPath = argv[++i]
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--allow-running') opts.allowRunning = true
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node scripts/migrate-hr-bots-local-lock.mjs [--dsh-home ~/.dsh] [--profile desktop] [--zod-source <dir>] [--dry-run]'
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${a}`)
    }
  }
  opts.homeDir = path.resolve(opts.homeDir)
  opts.dshHome = path.resolve(opts.dshHome || path.join(opts.homeDir, '.dsh'))
  if (opts.zodSource) opts.zodSource = path.resolve(opts.zodSource)
  return opts
}

function assertOffline() {
  if (process.platform !== 'darwin') return
  const listing = execFileSync('ps', ['-axo', 'command='], {
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 4194304
  })
  if (
    listing
      .split(/\r?\n/)
      .some(
        (line) =>
          /(?:^|[\s/])(?:dsh-desktop-host(?:\/lib\/index\.js)?|ds-bot)(?:\s|$)/i.test(line) &&
          !/^\s*(?:grep|rg|pgrep)\b/.test(line)
      )
  ) {
    throw new Error('DSH_PROFILE_CONTENTION_DETECTED 请先退出运行中的 DeepSeek Harness 后再执行迁移。')
  }
}

function readPackageJson(dir) {
  try {
    return JSON.parse(fsSync.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function botsDigest(dir) {
  const pkg = readPackageJson(dir)
  const entry = path.join(dir, 'index.js')
  if (!pkg || pkg.version !== '0.24.2' || !fsSync.existsSync(entry) || !fsSync.lstatSync(entry).isFile()) {
    throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  }
  return createHash('sha256').update(fsSync.readFileSync(entry)).digest('hex')
}

function verifyPhysicalGuardedBots(dir, expectedRealPath) {
  if (!fsSync.existsSync(dir)) {
    throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  }
  if (fsSync.lstatSync(dir).isSymbolicLink() || fsSync.realpathSync(dir) !== expectedRealPath) {
    throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  }
  if (botsDigest(dir) !== GUARDED_BOTS) {
    throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  }
}

function isValidZodV3Dir(dir) {
  if (!dir || !fsSync.existsSync(path.join(dir, 'package.json'))) return false
  const pkg = readPackageJson(dir)
  return pkg?.name === 'zod' && typeof pkg?.version === 'string' && /^3\./.test(pkg.version.trim())
}

function resolveZodSource(opts, profileDir, localPluginDir) {
  const candidates = [
    opts.zodSource,
    path.join(localPluginDir, 'node_modules', 'zod'),
    path.join(profileDir, 'node_modules', 'zod'),
    path.join(opts.appPath, 'Contents', 'Resources', 'bundled-recruiting-suite', 'extra-node-modules', 'zod')
  ].filter(Boolean)
  for (const cand of candidates) {
    if (isValidZodV3Dir(cand)) return cand
  }
  throw new Error(
    'ZOD_V3_SOURCE_NOT_FOUND 未找到有效的 zod v3 来源（请通过 --zod-source <dir> 指定或确认安装目录完整）。'
  )
}

async function copyPackageAtomic(srcDir, dstDir) {
  const parent = path.dirname(dstDir)
  await fs.mkdir(parent, { recursive: true })
  const stageDir = `${dstDir}.stage-${process.pid}-${Date.now()}`
  await fs.rm(stageDir, { recursive: true, force: true })
  await fs.cp(srcDir, stageDir, { recursive: true, verbatimSymlinks: true, force: true })
  await fs.rm(dstDir, { recursive: true, force: true })
  await fs.rename(stageDir, dstDir)
}

function buildNextWorkspaceYaml(raw, needLegacyExclude) {
  let next = raw
  if (!next.trim()) {
    next = 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n'
  } else {
    if (!/^packages:\s*$/m.test(next) && !/^packages:\s*\[/m.test(next)) {
      next = `packages:\n  - .\n\n${next}`
    }
    if (/^nodeLinker:\s*.*$/m.test(next)) {
      next = next.replace(/^nodeLinker:\s*.*$/m, 'nodeLinker: hoisted')
    } else {
      next = `${next.trimEnd()}\nnodeLinker: hoisted\n`
    }
    if (!/^autoInstallPeers:\s*.*$/m.test(next)) {
      next = `${next.trimEnd()}\nautoInstallPeers: false\n`
    }
  }
  if (needLegacyExclude && !next.includes(LEGACY_BOTS_LOCK_ENTRY)) {
    if (/^minimumReleaseAgeExclude:\s*\[\s*\]\s*$/m.test(next)) {
      next = next.replace(
        /^minimumReleaseAgeExclude:\s*\[\s*\]\s*$/m,
        `minimumReleaseAgeExclude:\n  - '${LEGACY_BOTS_LOCK_ENTRY}'`
      )
    } else if (/^minimumReleaseAgeExclude:\s*$/m.test(next)) {
      next = next.replace(
        /^minimumReleaseAgeExclude:\s*$/m,
        `minimumReleaseAgeExclude:\n  - '${LEGACY_BOTS_LOCK_ENTRY}'`
      )
    } else {
      next = `${next.trimEnd()}\nminimumReleaseAgeExclude:\n  - '${LEGACY_BOTS_LOCK_ENTRY}'\n`
    }
  }
  if (!next.endsWith('\n')) next += '\n'
  return next
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.dryRun && !opts.allowRunning) {
    assertOffline()
  }

  const profileDir = path.join(opts.dshHome, 'profiles', opts.profile)
  const pkgPath = path.join(profileDir, 'package.json')
  if (!fsSync.existsSync(pkgPath)) {
    throw new Error(`PROFILE_MANIFEST_MISSING: ${pkgPath}`)
  }

  const realProfileDir = fsSync.realpathSync(profileDir)
  const installedBotsDir = path.join(profileDir, 'node_modules', '@kadaliao', 'dsh-bots')
  const localBotsDir = path.join(profileDir, LOCAL_BOTS_REL_DIR)
  const localPluginDir = path.join(profileDir, LOCAL_PLUGIN_REL_DIR)
  const installedPluginDir = path.join(profileDir, 'node_modules', '@ciqtek', 'dsh-plugin-recruiting')

  // 1. Fail-closed verification on installed Bots (must be real non-symlink 0.24.2 ef17e781)
  verifyPhysicalGuardedBots(installedBotsDir, path.join(realProfileDir, 'node_modules/@kadaliao/dsh-bots'))
  if (fsSync.existsSync(localBotsDir)) {
    verifyPhysicalGuardedBots(localBotsDir, path.join(realProfileDir, LOCAL_BOTS_REL_DIR))
  }

  // 2. Verify recruiting local plugin exists and resolve valid zod v3
  if (!fsSync.existsSync(path.join(localPluginDir, 'package.json'))) {
    throw new Error(`RECRUITING_LOCAL_PLUGIN_MISSING: ${localPluginDir}`)
  }
  if (
    !fsSync.existsSync(installedPluginDir) ||
    fsSync.realpathSync(installedPluginDir) !== fsSync.realpathSync(localPluginDir)
  ) {
    throw new Error(`RECRUITING_PLUGIN_LINK_MISMATCH: ${installedPluginDir}`)
  }
  const zodSrc = resolveZodSource(opts, profileDir, localPluginDir)
  const localPluginZodDir = path.join(localPluginDir, 'node_modules', 'zod')
  const topZodDir = path.join(profileDir, 'node_modules', 'zod')

  // 3. Plan exact mutations
  const currentPkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
  const nextPkg = structuredClone(currentPkg)
  nextPkg.dependencies =
    nextPkg.dependencies && typeof nextPkg.dependencies === 'object' ? nextPkg.dependencies : {}
  nextPkg.dependencies[PLUGIN_PACKAGE_NAME] = LOCAL_PLUGIN_SPEC
  nextPkg.dependencies[BOTS_PACKAGE_NAME] = LOCAL_BOTS_SPEC
  nextPkg.dependenciesMeta =
    nextPkg.dependenciesMeta && typeof nextPkg.dependenciesMeta === 'object' && !Array.isArray(nextPkg.dependenciesMeta)
      ? nextPkg.dependenciesMeta
      : {}
  const existingBotsMeta =
    nextPkg.dependenciesMeta[BOTS_PACKAGE_NAME] &&
    typeof nextPkg.dependenciesMeta[BOTS_PACKAGE_NAME] === 'object' &&
    !Array.isArray(nextPkg.dependenciesMeta[BOTS_PACKAGE_NAME])
      ? nextPkg.dependenciesMeta[BOTS_PACKAGE_NAME]
      : {}
  nextPkg.dependenciesMeta[BOTS_PACKAGE_NAME] = { ...existingBotsMeta, injected: true }
  nextPkg.dsh = nextPkg.dsh && typeof nextPkg.dsh === 'object' ? nextPkg.dsh : {}
  nextPkg.dsh.profile =
    nextPkg.dsh.profile && typeof nextPkg.dsh.profile === 'object' ? nextPkg.dsh.profile : {}
  const bundles = Array.isArray(nextPkg.dsh.profile.bundles) ? [...nextPkg.dsh.profile.bundles] : []
  for (const required of [PLUGIN_PACKAGE_NAME, BOTS_PACKAGE_NAME]) {
    if (!bundles.includes(required)) bundles.push(required)
  }
  nextPkg.dsh.profile.bundles = bundles

  const wsPath = path.join(profileDir, 'pnpm-workspace.yaml')
  const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
  const needLegacyExclude =
    fsSync.existsSync(lockPath) && fsSync.readFileSync(lockPath, 'utf8').includes(LEGACY_BOTS_LOCK_ENTRY)
  const currentWs = fsSync.existsSync(wsPath) ? await fs.readFile(wsPath, 'utf8') : ''
  const nextWs = buildNextWorkspaceYaml(currentWs, needLegacyExclude)

  const needMirrorBots = !fsSync.existsSync(path.join(localBotsDir, 'package.json'))
  const needEmbedZod = !isValidZodV3Dir(localPluginZodDir)
  const needTopZod = !fsSync.existsSync(path.join(topZodDir, 'package.json'))
  const nextPkgJson = `${JSON.stringify(nextPkg, null, 2)}\n`
  const currentPkgJson = await fs.readFile(pkgPath, 'utf8')
  const needPkgUpdate = nextPkgJson !== currentPkgJson
  const needWsUpdate = nextWs !== currentWs

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    profileDir,
    botsDigest: GUARDED_BOTS,
    previousBotsSpec: currentPkg?.dependencies?.[BOTS_PACKAGE_NAME] ?? null,
    nextBotsSpec: LOCAL_BOTS_SPEC,
    zodSource: zodSrc,
    zodVersion: readPackageJson(zodSrc)?.version ?? null,
    actions: {
      mirrorLocalBots: needMirrorBots,
      embedPluginZod: needEmbedZod,
      restoreTopZod: needTopZod,
      updatePackageJson: needPkgUpdate,
      updatePnpmWorkspace: needWsUpdate
    }
  }

  if (opts.dryRun) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }

  if (needMirrorBots) {
    await copyPackageAtomic(installedBotsDir, localBotsDir)
  }
  if (needEmbedZod) {
    await copyPackageAtomic(zodSrc, localPluginZodDir)
  }
  if (needTopZod) {
    await copyPackageAtomic(zodSrc, topZodDir)
  }
  if (needWsUpdate) {
    const tmpWs = `${wsPath}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(tmpWs, nextWs, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmpWs, wsPath)
    await fs.chmod(wsPath, 0o600).catch(() => undefined)
  }
  if (needPkgUpdate) {
    const tmpPkg = `${pkgPath}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(tmpPkg, nextPkgJson, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmpPkg, pkgPath)
    await fs.chmod(pkgPath, 0o600).catch(() => undefined)
  }

  // 4. Post-migration verification (including exact 73245a8 realpath + digest invariants)
  verifyPhysicalGuardedBots(installedBotsDir, path.join(realProfileDir, 'node_modules/@kadaliao/dsh-bots'))
  verifyPhysicalGuardedBots(localBotsDir, path.join(realProfileDir, LOCAL_BOTS_REL_DIR))
  if (!isValidZodV3Dir(localPluginZodDir)) {
    throw new Error('POST_CHECK_FAILED: embedded zod v3 verification failed')
  }
  console.log(JSON.stringify(summary, null, 2))
}

main().catch((err) => {
  console.error(`[migrate-hr-bots-local-lock] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})

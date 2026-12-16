#!/usr/bin/env node
/**
 * 构建期打包脚本：将四平台协议 CLI（recruiting-skills 7 个运行包 + 生产依赖）与 Bot 预设
 * 确定性内嵌到 `packages/dsh-plugin-recruiting/vendor/`，并执行 4 平台 `--help` 冒烟校验。
 *
 * 用法：
 *   node scripts/bundle-recruiting-cli.mjs [--source <local-recruiting-skills-dir>] [--repo <url>] [--branch cli-dev] [--target <dir>]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const pluginRoot = path.join(repoRoot, 'packages', 'dsh-plugin-recruiting')

const DEFAULT_REPO_URL =
  process.env.DSH_RECRUITING_CLI_REPO_URL || 'https://github.com/ciqtek-aitea/recruiting-skills.git'
const DEFAULT_BRANCH = process.env.DSH_RECRUITING_CLI_BRANCH || 'cli-dev'

const WORKSPACE_PACKAGES = [
  { dir: 'recruiting-core', pkgName: '@ciqtek/recruiting-core' },
  { dir: 'auth', pkgName: '@ciqtek/recruiting-auth' },
  { dir: 'zhiyu', pkgName: '@ciqtek/zhiyu' },
  { dir: 'liepin', pkgName: '@ciqtek/liepin-cli' },
  { dir: 'boss', pkgName: '@ciqtek/boss-cli' },
  { dir: 'zhilian', pkgName: '@ciqtek/zhilian-cli' },
  { dir: '51job', pkgName: '@ciqtek/51job-cli' }
]
const PLATFORMS = ['liepin', 'boss', 'zhilian', '51job']
const SKIP_NAMES = new Set([
  '.git',
  '.test-tmp',
  'tests',
  'test',
  '__tests__',
  'docs',
  'artifacts',
  '.DS_Store'
])

function parseArgs(argv) {
  const opts = {
    source: undefined,
    repo: DEFAULT_REPO_URL,
    branch: DEFAULT_BRANCH,
    target: path.join(pluginRoot, 'vendor'),
    nodeBin: undefined
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--source' && argv[i + 1]) opts.source = argv[++i]
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i]
    else if (a === '--branch' && argv[i + 1]) opts.branch = argv[++i]
    else if (a === '--target' && argv[i + 1]) opts.target = argv[++i]
    else if (a === '--node' && argv[i + 1]) opts.nodeBin = argv[++i]
  }
  return opts
}

function resolveAutoSource() {
  const candidates = [
    process.env.RECRUITING_SKILLS_DIR,
    process.env.RECRUITING_SKILLS_PATH,
    path.join(os.homedir(), 'Documents', 'ChatGPT', 'recruiting-skills'),
    path.join(os.homedir(), 'orca', 'workspaces', 'recruiting-skills', 'main'),
    path.join(os.homedir(), 'recruiting-skills')
  ].filter(Boolean)
  for (const cand of candidates) {
    if (
      PLATFORMS.every((p) =>
        fsSync.existsSync(path.join(cand, 'packages', p, 'bin', `recruit-${p}.mjs`))
      )
    ) {
      return cand
    }
  }
  return null
}

function resolveNode24(explicit) {
  const candidates = [
    explicit,
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node',
    path.join(
      os.homedir(),
      '.dsh',
      'dsh-runtimes',
      'dsh-primary-runtime',
      'dependencies',
      'node',
      'bin',
      'node'
    ),
    path.join(os.homedir(), '.nvm', 'versions', 'node', 'v24.14.1', 'bin', 'node'),
    process.execPath
  ].filter(Boolean)
  for (const c of candidates) {
    if (fsSync.existsSync(c)) return c
  }
  return process.execPath
}

async function copyFiltered(srcDir, dstDir) {
  await fs.mkdir(dstDir, { recursive: true })
  const entries = await fs.readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) continue
    if (
      entry.name.endsWith('.test.mjs') ||
      entry.name.endsWith('.test.js') ||
      entry.name.endsWith('.spec.mjs')
    ) {
      continue
    }
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      await copyFiltered(srcPath, dstPath)
    } else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(srcPath)
      await fs.symlink(target, dstPath)
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath)
      const stat = await fs.stat(srcPath)
      await fs.chmod(dstPath, stat.mode).catch(() => undefined)
    }
  }
}

function resolveSafeScriptTempDir() {
  for (const raw of [process.env.TMPDIR, process.env.TEMP, process.env.TMP]) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean || !path.isAbsolute(clean) || /(?:^|\/)(?:private\/)?tmp\/oacp-[^/]*(?:\/|$)/i.test(clean)) {
      continue
    }
    try {
      if (fsSync.statSync(clean).isDirectory()) {
        fsSync.accessSync(clean, fsSync.constants.W_OK | fsSync.constants.R_OK | fsSync.constants.X_OK)
        return clean
      }
    } catch {
      // try next
    }
  }
  const fallback = path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench', '.workbench', 'tmp')
  try {
    fsSync.mkdirSync(fallback, { recursive: true, mode: 0o700 })
    return fallback
  } catch {
    return '/tmp'
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const nodeBin = resolveNode24(opts.nodeBin)
  let sourceDir = opts.source ? path.resolve(opts.source) : resolveAutoSource()
  let tmpClone = null

  try {
    if (!sourceDir) {
      tmpClone = await fs.mkdtemp(path.join(resolveSafeScriptTempDir(), 'bundle-recruiting-cli-'))
      console.log(`[bundle-cli] Cloning ${opts.repo}#${opts.branch}...`)
      const clone = spawnSync(
        'git',
        ['clone', '--depth', '1', '--branch', opts.branch, opts.repo, tmpClone],
        { stdio: 'inherit' }
      )
      if (clone.status !== 0) {
        throw new Error(`git clone failed (exit ${clone.status})`)
      }
      sourceDir = tmpClone
    }

    const shaRes = spawnSync('git', ['-C', sourceDir, 'rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8'
    })
    const brRes = spawnSync('git', ['-C', sourceDir, 'branch', '--show-current'], {
      encoding: 'utf8'
    })
    const commitSha = shaRes.status === 0 ? shaRes.stdout.trim() || null : null
    const branch = brRes.status === 0 ? brRes.stdout.trim() || opts.branch : opts.branch

    const targetVendorDir = path.resolve(opts.target)
    const cliTargetDir = path.join(targetVendorDir, 'recruiting-skills')
    const presetsTargetDir = path.join(targetVendorDir, 'presets')

    console.log(`[bundle-cli] Source: ${sourceDir} (${branch} @ ${commitSha ?? 'unknown'})`)
    console.log(`[bundle-cli] Target: ${cliTargetDir}`)

    await fs.rm(cliTargetDir, { recursive: true, force: true })
    await fs.mkdir(path.join(cliTargetDir, 'packages'), { recursive: true })

    for (const file of ['package.json', 'package-lock.json']) {
      const src = path.join(sourceDir, file)
      if (fsSync.existsSync(src)) {
        await fs.copyFile(src, path.join(cliTargetDir, file))
      }
    }

    for (const pkg of WORKSPACE_PACKAGES) {
      const srcPkg = path.join(sourceDir, 'packages', pkg.dir)
      if (!fsSync.existsSync(srcPkg)) {
        throw new Error(`Missing workspace package: ${srcPkg}`)
      }
      await copyFiltered(srcPkg, path.join(cliTargetDir, 'packages', pkg.dir))
    }

    // Copy production node_modules (excluding dev-only @types if unneeded) or run npm ci --omit=dev
    const srcNodeModules = path.join(sourceDir, 'node_modules')
    if (fsSync.existsSync(srcNodeModules)) {
      await fs.cp(srcNodeModules, path.join(cliTargetDir, 'node_modules'), {
        recursive: true,
        verbatimSymlinks: true,
        force: true
      })
      // Trim dev-only @types directory from bundled runtime
      await fs.rm(path.join(cliTargetDir, 'node_modules', '@types'), {
        recursive: true,
        force: true
      })
    } else {
      const npmBin = path.join(path.dirname(nodeBin), 'npm')
      const install = spawnSync(
        fsSync.existsSync(npmBin) ? npmBin : 'npm',
        ['ci', '--omit=dev', '--no-audit', '--no-fund'],
        { cwd: cliTargetDir, stdio: 'inherit' }
      )
      if (install.status !== 0) {
        throw new Error(`npm ci --omit=dev failed (exit ${install.status})`)
      }
    }

    // Ensure clean relative workspace links under node_modules/@ciqtek/*
    const scopeDir = path.join(cliTargetDir, 'node_modules', '@ciqtek')
    await fs.mkdir(scopeDir, { recursive: true })
    for (const pkg of WORKSPACE_PACKAGES) {
      const shortName = pkg.pkgName.replace(/^@ciqtek\//, '')
      const linkPath = path.join(scopeDir, shortName)
      await fs.rm(linkPath, { recursive: true, force: true })
      await fs.symlink(path.join('..', '..', 'packages', pkg.dir), linkPath)
    }

    let version = null
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(cliTargetDir, 'package.json'), 'utf8'))
      version = typeof pkg.version === 'string' ? pkg.version : null
    } catch {
      version = null
    }
    let lockHash = null
    const lockFile = path.join(cliTargetDir, 'package-lock.json')
    if (fsSync.existsSync(lockFile)) {
      lockHash = createHash('sha256')
        .update(await fs.readFile(lockFile))
        .digest('hex')
    }
    const nowIso = new Date().toISOString()
    await fs.writeFile(
      path.join(cliTargetDir, 'cli-bundle-manifest.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          sourceRepo: opts.repo,
          branch,
          commitSha,
          version,
          lockHash,
          builtAt: nowIso,
          updatedAt: nowIso,
          updater: 'bundle-recruiting-cli'
        },
        null,
        2
      )}\n`,
      'utf8'
    )

    // Bundle presets (5 Bot presets + 5 CLI Skill manuals + AGENTS.md)
    await fs.rm(presetsTargetDir, { recursive: true, force: true })
    await fs.cp(path.join(repoRoot, 'presets'), presetsTargetDir, { recursive: true })

    // 4-platform smoke verification using bundled Node 24
    console.log(`[bundle-cli] Verifying all 4 platforms with ${nodeBin}...`)
    for (const platform of PLATFORMS) {
      const entry = path.join(cliTargetDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
      const check = spawnSync(nodeBin, [entry, '--help'], {
        cwd: cliTargetDir,
        encoding: 'utf8',
        timeout: 25_000
      })
      if (check.status !== 0) {
        throw new Error(
          `4-platform smoke check failed for ${platform} (exit ${check.status}): ${(check.stderr || check.stdout).slice(0, 400)}`
        )
      }
      console.log(`  [PASS] recruit-${platform} --help`)
    }

    console.log('[bundle-cli] Bundling complete and verified (4/4 platforms OK).')
  } finally {
    if (tmpClone) {
      await fs.rm(tmpClone, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

main().catch((err) => {
  console.error(`[bundle-cli] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})

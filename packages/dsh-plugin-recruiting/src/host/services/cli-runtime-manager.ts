import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PlatformId } from '../../shared/types.js'
import type { ConfigStore } from './config-store.js'
import {
  detectNodeVersion,
  expandHomeDir,
  resolveNodeBinaryPath,
  resolveSafeTempDir
} from './node-cli-runner.js'

export const DEFAULT_RECRUITING_CLI_REPO_URL =
  process.env.DSH_RECRUITING_CLI_REPO_URL || 'https://github.com/ciqtek-aitea/recruiting-skills.git'
export const DEFAULT_RECRUITING_CLI_BRANCH = process.env.DSH_RECRUITING_CLI_BRANCH || 'cli-dev'

export const BUNDLED_WORKSPACE_PACKAGES = [
  { dir: 'recruiting-core', pkgName: '@ciqtek/recruiting-core' },
  { dir: 'auth', pkgName: '@ciqtek/recruiting-auth' },
  { dir: 'zhiyu', pkgName: '@ciqtek/zhiyu' },
  { dir: 'liepin', pkgName: '@ciqtek/liepin-cli' },
  { dir: 'boss', pkgName: '@ciqtek/boss-cli' },
  { dir: 'zhilian', pkgName: '@ciqtek/zhilian-cli' },
  { dir: '51job', pkgName: '@ciqtek/51job-cli' }
] as const

const ALL_PLATFORMS: readonly PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
const COPY_SKIP_NAMES = new Set([
  '.git',
  '.test-tmp',
  'tests',
  'test',
  '__tests__',
  'docs',
  'artifacts',
  '.DS_Store'
])

export type CliRuntimeSource = 'env' | 'user_updated' | 'custom' | 'bundled' | 'fallback'

export interface CliBundleManifest {
  schemaVersion: 1
  sourceRepo: string | null
  branch: string | null
  commitSha: string | null
  version: string | null
  lockHash: string | null
  builtAt: string | null
  updatedAt: string | null
  updater: string | null
}

export interface PlatformCliEntryStatus {
  platform: PlatformId
  ok: boolean
  entryPath: string
}

export interface CliRuntimeStatus {
  source: CliRuntimeSource
  activePath: string
  exists: boolean
  bundledPath: string | null
  userRuntimePath: string
  nodeBinaryPath: string
  nodeVersion: string | null
  nodeOk: boolean
  manifest: CliBundleManifest | null
  platforms: Record<PlatformId, PlatformCliEntryStatus>
  allPlatformsReady: boolean
  updateCommand: string
  defaultRepoUrl: string
  defaultBranch: string
}

export interface UpdateCliRuntimeOptions {
  repoUrl?: string
  branch?: string
  sourceDir?: string
  resetToBundled?: boolean
  timeoutMs?: number
}

export interface UpdateCliRuntimeResult {
  ok: boolean
  action: 'updated' | 'reset_to_bundled'
  previousPath: string
  previousCommitSha: string | null
  activePath: string
  source: CliRuntimeSource
  commitSha: string | null
  branch: string | null
  version: string | null
  verifiedPlatforms: PlatformId[]
  depsReinstalled: boolean
  durationMs: number
}

export interface CliRuntimeManagerOptions {
  configStore: ConfigStore
  getActivePath: () => string
  getNodeBinaryPath: () => string
  onCliPathUpdated?: (nextPath: string) => void
  bundledPathOverride?: string | null
}

export function getPluginPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // Works from both `src/host/services` and `dist/host/services` (3 levels up = package root)
  return path.resolve(here, '..', '..', '..')
}

export function getPlatformCliRelativeEntry(platform: PlatformId): string {
  return path.join('packages', platform, 'bin', `recruit-${platform}.mjs`)
}

export function hasValidRecruitingCliDirSync(dirPath: string | null | undefined): boolean {
  if (!dirPath) return false
  const resolved = path.resolve(expandHomeDir(dirPath))
  return ALL_PLATFORMS.every((platform) =>
    fsSync.existsSync(path.join(resolved, getPlatformCliRelativeEntry(platform)))
  )
}

export async function hasValidRecruitingCliDir(dirPath: string | null | undefined): Promise<boolean> {
  if (!dirPath) return false
  const resolved = path.resolve(expandHomeDir(dirPath))
  const checks = await Promise.all(
    ALL_PLATFORMS.map((platform) =>
      fs
        .access(path.join(resolved, getPlatformCliRelativeEntry(platform)))
        .then(() => true)
        .catch(() => false)
    )
  )
  return checks.every(Boolean)
}

export function resolveBundledRecruitingSkillsPath(): string | null {
  try {
    const candidate = path.join(getPluginPackageRoot(), 'vendor', 'recruiting-skills')
    if (hasValidRecruitingCliDirSync(candidate)) {
      return candidate
    }
  } catch {
    // Ignore resolution failures
  }
  return null
}

export function resolveBundledPresetsDir(): string | null {
  try {
    const pluginVendorPresets = path.join(getPluginPackageRoot(), 'vendor', 'presets')
    if (fsSync.existsSync(path.join(pluginVendorPresets, 'bots-team.json'))) {
      return pluginVendorPresets
    }
    const repoPresets = path.resolve(getPluginPackageRoot(), '..', '..', 'presets')
    if (fsSync.existsSync(path.join(repoPresets, 'bots-team.json'))) {
      return repoPresets
    }
  } catch {
    // Ignore resolution failures
  }
  return null
}

export function resolveUserUpdatedCliPath(hrWorkspace: string): string {
  return path.join(path.resolve(expandHomeDir(hrWorkspace)), '.workbench', 'cli-runtime', 'recruiting-skills')
}

export function resolveActiveRecruitingSkillsPathSync(options: {
  explicitPath?: string | null
  savedConfigPath?: string | null
  hrWorkspace?: string | null
  bundledPathOverride?: string | null
}): { path: string; source: CliRuntimeSource; exists: boolean } {
  const envExplicit = (
    options.explicitPath ||
    process.env.DSH_RECRUITING_SKILLS_PATH ||
    process.env.RECRUITING_SKILLS_PATH ||
    process.env.RECRUITING_SKILLS_DIR ||
    ''
  ).trim()

  if (envExplicit) {
    const resolved = path.resolve(expandHomeDir(envExplicit))
    if (hasValidRecruitingCliDirSync(resolved)) {
      return { path: resolved, source: 'env', exists: true }
    }
    // If an explicit override was explicitly passed by caller/test, preserve it unless bundled exists when coming only from stale env
    if (options.explicitPath) {
      return { path: resolved, source: 'env', exists: false }
    }
  }

  const ws =
    options.hrWorkspace || path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench')
  const userUpdated = resolveUserUpdatedCliPath(ws)
  if (hasValidRecruitingCliDirSync(userUpdated)) {
    return { path: userUpdated, source: 'user_updated', exists: true }
  }

  if (options.savedConfigPath && options.savedConfigPath.trim()) {
    const resolvedSaved = path.resolve(expandHomeDir(options.savedConfigPath))
    if (hasValidRecruitingCliDirSync(resolvedSaved)) {
      const bundled =
        options.bundledPathOverride !== undefined
          ? options.bundledPathOverride
          : resolveBundledRecruitingSkillsPath()
      if (bundled && path.resolve(bundled) === resolvedSaved) {
        return { path: resolvedSaved, source: 'bundled', exists: true }
      }
      return { path: resolvedSaved, source: 'custom', exists: true }
    }
  }

  const bundled =
    options.bundledPathOverride !== undefined
      ? options.bundledPathOverride
      : resolveBundledRecruitingSkillsPath()
  if (bundled && hasValidRecruitingCliDirSync(bundled)) {
    return { path: path.resolve(bundled), source: 'bundled', exists: true }
  }

  const legacyFallback = path.join(os.homedir(), 'recruiting-skills')
  return {
    path: legacyFallback,
    source: 'fallback',
    exists: hasValidRecruitingCliDirSync(legacyFallback)
  }
}

export async function readCliBundleManifest(dirPath: string): Promise<CliBundleManifest | null> {
  const resolved = path.resolve(expandHomeDir(dirPath))
  let manifestObj: Record<string, unknown> | null = null
  try {
    const raw = await fs.readFile(path.join(resolved, 'cli-bundle-manifest.json'), 'utf8')
    manifestObj = JSON.parse(raw) as Record<string, unknown>
  } catch {
    manifestObj = null
  }

  let pkgVersion: string | null = null
  try {
    const rawPkg = await fs.readFile(path.join(resolved, 'package.json'), 'utf8')
    const parsedPkg = JSON.parse(rawPkg) as Record<string, unknown>
    if (typeof parsedPkg.version === 'string' && parsedPkg.version.trim()) {
      pkgVersion = parsedPkg.version.trim()
    }
  } catch {
    pkgVersion = null
  }

  if (!manifestObj && !pkgVersion) return null
  const strOrNull = (val: unknown): string | null =>
    typeof val === 'string' && val.trim() ? val.trim() : null

  return {
    schemaVersion: 1,
    sourceRepo: strOrNull(manifestObj?.sourceRepo),
    branch: strOrNull(manifestObj?.branch),
    commitSha: strOrNull(manifestObj?.commitSha),
    version: strOrNull(manifestObj?.version) ?? pkgVersion,
    lockHash: strOrNull(manifestObj?.lockHash),
    builtAt: strOrNull(manifestObj?.builtAt),
    updatedAt: strOrNull(manifestObj?.updatedAt),
    updater: strOrNull(manifestObj?.updater)
  }
}

function runCommandAsync(
  binary: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`COMMAND_TIMEOUT: ${binary} ${args.join(' ')}`))
    }, options.timeoutMs ?? 120_000)

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, stdout, stderr })
    })
  })
}

async function copyRuntimeTreeFiltered(srcDir: string, dstDir: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true })
  const entries = await fs.readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (COPY_SKIP_NAMES.has(entry.name)) continue
    if (entry.name.endsWith('.test.mjs') || entry.name.endsWith('.test.js') || entry.name.endsWith('.spec.mjs')) {
      continue
    }
    const srcPath = path.join(srcDir, entry.name)
    const dstPath = path.join(dstDir, entry.name)
    if (entry.isDirectory()) {
      await copyRuntimeTreeFiltered(srcPath, dstPath)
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

async function ensureCiqtekWorkspaceLinks(rootDir: string): Promise<void> {
  const scopeDir = path.join(rootDir, 'node_modules', '@ciqtek')
  await fs.mkdir(scopeDir, { recursive: true })
  for (const pkg of BUNDLED_WORKSPACE_PACKAGES) {
    const shortName = pkg.pkgName.replace(/^@ciqtek\//, '')
    const linkPath = path.join(scopeDir, shortName)
    const targetRel = path.join('..', '..', 'packages', pkg.dir)
    await fs.rm(linkPath, { recursive: true, force: true }).catch(() => undefined)
    await fs.symlink(targetRel, linkPath)
  }
}

async function computeFileSha256OrNull(filePath: string): Promise<string | null> {
  try {
    const buf = await fs.readFile(filePath)
    return createHash('sha256').update(buf).digest('hex')
  } catch {
    return null
  }
}

async function readGitMetaIfPresent(dirPath: string): Promise<{ commitSha: string | null; branch: string | null }> {
  try {
    const shaRes = await runCommandAsync('git', ['-C', dirPath, 'rev-parse', '--short=12', 'HEAD'], {
      timeoutMs: 8_000
    })
    const brRes = await runCommandAsync('git', ['-C', dirPath, 'branch', '--show-current'], {
      timeoutMs: 8_000
    })
    return {
      commitSha: shaRes.exitCode === 0 ? shaRes.stdout.trim() || null : null,
      branch: brRes.exitCode === 0 ? brRes.stdout.trim() || null : null
    }
  } catch {
    return { commitSha: null, branch: null }
  }
}

export async function verifyFourPlatformCliRuntime(
  runtimeDir: string,
  nodeBinaryPath: string
): Promise<PlatformId[]> {
  const verified: PlatformId[] = []
  for (const platform of ALL_PLATFORMS) {
    const entry = path.join(runtimeDir, getPlatformCliRelativeEntry(platform))
    await fs.access(entry)
    const res = await runCommandAsync(nodeBinaryPath, [entry, '--help'], {
      cwd: runtimeDir,
      timeoutMs: 25_000
    })
    if (res.exitCode !== 0) {
      throw new Error(
        `CLI_SMOKE_FAILED_${platform.toUpperCase()}: exit=${res.exitCode} ${(res.stderr || res.stdout).slice(0, 300)}`
      )
    }
    verified.push(platform)
  }
  return verified
}

async function copyDirPreservingSymlinks(srcDir: string, dstDir: string): Promise<void> {
  await fs.cp(srcDir, dstDir, { recursive: true, verbatimSymlinks: true, force: true })
}

export class CliRuntimeManager {
  private readonly configStore: ConfigStore
  private readonly getActivePath: () => string
  private readonly getNodeBinaryPath: () => string
  private readonly onCliPathUpdated?: (nextPath: string) => void
  private readonly bundledPathOverride?: string | null
  private updateInFlight: Promise<UpdateCliRuntimeResult> | null = null

  constructor(options: CliRuntimeManagerOptions) {
    this.configStore = options.configStore
    this.getActivePath = options.getActivePath
    this.getNodeBinaryPath = options.getNodeBinaryPath
    this.onCliPathUpdated = options.onCliPathUpdated
    this.bundledPathOverride = options.bundledPathOverride
  }

  getBundledPath(): string | null {
    return this.bundledPathOverride !== undefined
      ? this.bundledPathOverride
      : resolveBundledRecruitingSkillsPath()
  }

  getUserRuntimePath(): string {
    return resolveUserUpdatedCliPath(this.configStore.getHrWorkspace())
  }

  async getStatus(): Promise<CliRuntimeStatus> {
    const activePath = path.resolve(expandHomeDir(this.getActivePath()))
    const bundledPath = this.getBundledPath()
    const userRuntimePath = this.getUserRuntimePath()
    const resolvedNode = await resolveNodeBinaryPath(this.getNodeBinaryPath())
    const nodeCheck = await detectNodeVersion(resolvedNode)

    let source: CliRuntimeSource = 'custom'
    if (
      (process.env.DSH_RECRUITING_SKILLS_PATH ||
        process.env.RECRUITING_SKILLS_PATH ||
        process.env.RECRUITING_SKILLS_DIR) &&
      path.resolve(
        expandHomeDir(
          process.env.DSH_RECRUITING_SKILLS_PATH ||
            process.env.RECRUITING_SKILLS_PATH ||
            process.env.RECRUITING_SKILLS_DIR ||
            ''
        )
      ) === activePath
    ) {
      source = 'env'
    } else if (path.resolve(userRuntimePath) === activePath) {
      source = 'user_updated'
    } else if (bundledPath && path.resolve(bundledPath) === activePath) {
      source = 'bundled'
    } else if (activePath === path.resolve(path.join(os.homedir(), 'recruiting-skills'))) {
      source = 'fallback'
    }

    const platformEntries = await Promise.all(
      ALL_PLATFORMS.map(async (platform) => {
        const entryPath = path.join(activePath, getPlatformCliRelativeEntry(platform))
        const ok = await fs
          .access(entryPath)
          .then(() => true)
          .catch(() => false)
        return [platform, { platform, ok, entryPath }] as const
      })
    )
    const platforms = Object.fromEntries(platformEntries) as Record<
      PlatformId,
      PlatformCliEntryStatus
    >
    const allPlatformsReady = ALL_PLATFORMS.every((p) => platforms[p].ok)
    const manifest = await readCliBundleManifest(activePath)

    return {
      source,
      activePath,
      exists: allPlatformsReady,
      bundledPath,
      userRuntimePath,
      nodeBinaryPath: resolvedNode,
      nodeVersion: nodeCheck.version,
      nodeOk: nodeCheck.ok,
      manifest,
      platforms,
      allPlatformsReady,
      updateCommand: 'zhiyu-update-cli',
      defaultRepoUrl: DEFAULT_RECRUITING_CLI_REPO_URL,
      defaultBranch: manifest?.branch || DEFAULT_RECRUITING_CLI_BRANCH
    }
  }

  async updateCli(options: UpdateCliRuntimeOptions = {}): Promise<UpdateCliRuntimeResult> {
    if (this.updateInFlight) {
      return this.updateInFlight
    }
    this.updateInFlight = this.executeUpdate(options).finally(() => {
      this.updateInFlight = null
    })
    return this.updateInFlight
  }

  private async executeUpdate(options: UpdateCliRuntimeOptions): Promise<UpdateCliRuntimeResult> {
    const startedAt = Date.now()
    const previousPath = path.resolve(expandHomeDir(this.getActivePath()))
    const previousManifest = await readCliBundleManifest(previousPath)
    const userRuntimePath = this.getUserRuntimePath()
    const runtimeParent = path.dirname(userRuntimePath)
    const resolvedNode = await resolveNodeBinaryPath(this.getNodeBinaryPath())

    if (options.resetToBundled) {
      const bundled = this.getBundledPath()
      if (!bundled || !(await hasValidRecruitingCliDir(bundled))) {
        throw new Error('BUNDLED_CLI_NOT_FOUND: 当前安装包内未找到内嵌的四平台 CLI 运行时。')
      }
      await fs.rm(userRuntimePath, { recursive: true, force: true })
      const verifiedPlatforms = await verifyFourPlatformCliRuntime(bundled, resolvedNode)
      this.onCliPathUpdated?.(bundled)
      const currentCfg = await this.configStore.getConfig()
      await this.configStore.saveConfig({ ...currentCfg, recruitingSkillsPath: bundled })
      const bundledManifest = await readCliBundleManifest(bundled)
      return {
        ok: true,
        action: 'reset_to_bundled',
        previousPath,
        previousCommitSha: previousManifest?.commitSha ?? null,
        activePath: bundled,
        source: 'bundled',
        commitSha: bundledManifest?.commitSha ?? null,
        branch: bundledManifest?.branch ?? null,
        version: bundledManifest?.version ?? null,
        verifiedPlatforms,
        depsReinstalled: false,
        durationMs: Date.now() - startedAt
      }
    }

    const repoUrl = (options.repoUrl || DEFAULT_RECRUITING_CLI_REPO_URL).trim()
    const branch = (
      options.branch ||
      previousManifest?.branch ||
      DEFAULT_RECRUITING_CLI_BRANCH
    ).trim()
    const timeoutMs = options.timeoutMs ?? 180_000

    await fs.mkdir(runtimeParent, { recursive: true, mode: 0o700 })
    const stagingDir = path.join(runtimeParent, `.staging-${randomUUID().slice(0, 8)}`)
    let tmpCloneDir: string | null = null

    try {
      let sourceRoot: string
      let commitSha: string | null = null
      let resolvedBranch: string | null = branch

      if (options.sourceDir && options.sourceDir.trim()) {
        sourceRoot = path.resolve(expandHomeDir(options.sourceDir.trim()))
        if (!(await hasValidRecruitingCliDir(sourceRoot))) {
          throw new Error(
            `INVALID_CLI_SOURCE_DIR: 指定目录缺少四平台 CLI 入口文件（${sourceRoot}）。`
          )
        }
        const gitMeta = await readGitMetaIfPresent(sourceRoot)
        commitSha = gitMeta.commitSha
        resolvedBranch = gitMeta.branch ?? branch
      } else {
        tmpCloneDir = await fs.mkdtemp(path.join(resolveSafeTempDir(), 'zhiyu-cli-update-'))
        const cloneRes = await runCommandAsync(
          'git',
          ['clone', '--depth', '1', '--branch', branch, repoUrl, tmpCloneDir],
          { timeoutMs }
        )
        if (cloneRes.exitCode !== 0) {
          throw new Error(
            `CLI_GIT_CLONE_FAILED: 拉取 ${repoUrl}#${branch} 失败: ${(cloneRes.stderr || cloneRes.stdout).trim().slice(0, 400)}`
          )
        }
        sourceRoot = tmpCloneDir
        const gitMeta = await readGitMetaIfPresent(tmpCloneDir)
        commitSha = gitMeta.commitSha
        resolvedBranch = gitMeta.branch ?? branch
      }

      // 1. Copy runtime package code (excluding tests, docs, .git)
      await fs.mkdir(path.join(stagingDir, 'packages'), { recursive: true })
      for (const fileName of ['package.json', 'package-lock.json']) {
        const srcFile = path.join(sourceRoot, fileName)
        if (fsSync.existsSync(srcFile)) {
          await fs.copyFile(srcFile, path.join(stagingDir, fileName))
        }
      }
      for (const pkg of BUNDLED_WORKSPACE_PACKAGES) {
        const srcPkgDir = path.join(sourceRoot, 'packages', pkg.dir)
        if (!fsSync.existsSync(srcPkgDir)) {
          throw new Error(`CLI_PACKAGE_MISSING: 缺少 packages/${pkg.dir}`)
        }
        await copyRuntimeTreeFiltered(srcPkgDir, path.join(stagingDir, 'packages', pkg.dir))
      }

      // 2. Materialize production node_modules (fast reuse from source/active/bundled if lock matches, else install)
      const newLockHash = await computeFileSha256OrNull(path.join(stagingDir, 'package-lock.json'))
      const reusableNodeModulesCandidates = [
        {
          dir: path.join(sourceRoot, 'node_modules'),
          lockPath: path.join(sourceRoot, 'package-lock.json'),
          alwaysMatch: Boolean(options.sourceDir)
        },
        {
          dir: path.join(previousPath, 'node_modules'),
          lockPath: path.join(previousPath, 'package-lock.json'),
          alwaysMatch: false
        },
        ...(this.getBundledPath()
          ? [
              {
                dir: path.join(this.getBundledPath()!, 'node_modules'),
                lockPath: path.join(this.getBundledPath()!, 'package-lock.json'),
                alwaysMatch: false
              }
            ]
          : [])
      ]

      let depsReinstalled = false
      let copiedNodeModules = false
      for (const cand of reusableNodeModulesCandidates) {
        if (!fsSync.existsSync(cand.dir)) continue
        const candLockHash = await computeFileSha256OrNull(cand.lockPath)
        if (cand.alwaysMatch || !newLockHash || (candLockHash && candLockHash === newLockHash)) {
          await copyDirPreservingSymlinks(cand.dir, path.join(stagingDir, 'node_modules'))
          copiedNodeModules = true
          break
        }
      }

      if (!copiedNodeModules) {
        const nodeBinDir = path.isAbsolute(resolvedNode) ? path.dirname(resolvedNode) : ''
        const enhancedPath = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH || '']
          .filter(Boolean)
          .join(path.delimiter)
        const npmCliCandidates = [
          nodeBinDir ? path.join(nodeBinDir, 'npm') : '',
          '/opt/homebrew/bin/npm',
          '/usr/local/bin/npm',
          'npm'
        ].filter(Boolean)
        const npmBin = npmCliCandidates.find((c) => c === 'npm' || fsSync.existsSync(c)) || 'npm'
        const installArgs = fsSync.existsSync(path.join(stagingDir, 'package-lock.json'))
          ? ['ci', '--omit=dev', '--no-audit', '--no-fund']
          : ['install', '--omit=dev', '--no-audit', '--no-fund']
        const installRes = await runCommandAsync(npmBin, installArgs, {
          cwd: stagingDir,
          env: { ...process.env, PATH: enhancedPath },
          timeoutMs
        })
        if (installRes.exitCode !== 0) {
          throw new Error(
            `CLI_DEPS_INSTALL_FAILED: 安装 CLI 运行时依赖失败: ${(installRes.stderr || installRes.stdout).trim().slice(0, 400)}`
          )
        }
        depsReinstalled = true
      }

      await ensureCiqtekWorkspaceLinks(stagingDir)

      // 3. Read version & write manifest
      let version: string | null = null
      try {
        const pkgJson = JSON.parse(
          await fs.readFile(path.join(stagingDir, 'package.json'), 'utf8')
        ) as Record<string, unknown>
        version = typeof pkgJson.version === 'string' ? pkgJson.version : null
      } catch {
        version = null
      }
      const nowIso = new Date().toISOString()
      const manifest: CliBundleManifest = {
        schemaVersion: 1,
        sourceRepo: options.sourceDir ? `local:${sourceRoot}` : repoUrl,
        branch: resolvedBranch,
        commitSha,
        version,
        lockHash: newLockHash,
        builtAt: nowIso,
        updatedAt: nowIso,
        updater: 'cli-runtime-manager'
      }
      await fs.writeFile(
        path.join(stagingDir, 'cli-bundle-manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8'
      )

      // 4. Mandatory 4-platform `--help` smoke verification BEFORE atomic swap
      const verifiedPlatforms = await verifyFourPlatformCliRuntime(stagingDir, resolvedNode)

      // 5. Atomic swap with automatic rollback on failure
      const backupDir = path.join(runtimeParent, `.prev-${randomUUID().slice(0, 8)}`)
      const hadPrevious = fsSync.existsSync(userRuntimePath)
      if (hadPrevious) {
        await fs.rename(userRuntimePath, backupDir)
      }
      try {
        await fs.rename(stagingDir, userRuntimePath)
        if (hadPrevious) {
          await fs.rm(backupDir, { recursive: true, force: true }).catch(() => undefined)
        }
      } catch (swapErr) {
        if (hadPrevious && fsSync.existsSync(backupDir) && !fsSync.existsSync(userRuntimePath)) {
          await fs.rename(backupDir, userRuntimePath).catch(() => undefined)
        }
        throw swapErr
      }

      // 6. Hot-reload active runtime & persist in config.json
      this.onCliPathUpdated?.(userRuntimePath)
      const currentCfg = await this.configStore.getConfig()
      await this.configStore.saveConfig({ ...currentCfg, recruitingSkillsPath: userRuntimePath })

      return {
        ok: true,
        action: 'updated',
        previousPath,
        previousCommitSha: previousManifest?.commitSha ?? null,
        activePath: userRuntimePath,
        source: 'user_updated',
        commitSha,
        branch: resolvedBranch,
        version,
        verifiedPlatforms,
        depsReinstalled,
        durationMs: Date.now() - startedAt
      }
    } finally {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
      if (tmpCloneDir) {
        await fs.rm(tmpCloneDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
}

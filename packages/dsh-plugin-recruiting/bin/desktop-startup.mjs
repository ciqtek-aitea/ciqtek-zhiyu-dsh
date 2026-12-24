// Shared by the bundled installer (before backend.start), Cordis and mobile/schedule dispatch.
// Only the disposable child opens user-selected paths during preflight. Start the deadline before spawning it.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const privateWorkspace = (home = os.homedir()) =>
  path.join(home, '.local', 'share', 'zhiyu-workbench', 'agent-workdir')

const UNSAFE_EPHEMERAL_TEMP_RE = /(?:^|\/)(?:private\/)?tmp\/oacp-[^/]*(?:\/|$)/i

function isTccProtectedPath(candidate, home = os.homedir(), platform = process.platform) {
  if (platform !== 'darwin') return false
  const root = path.resolve(home)
  const absolutePath = path.resolve(candidate)
  const rel = path.relative(root, absolutePath)
  if (rel.startsWith('..' + path.sep) || rel === '..' || !rel) return false
  const first = rel.split(path.sep)[0]
  return privateFolders.some(name => name.toLowerCase() === first.toLowerCase())
}

function isSafeExistingDir(candidate, home, platform) {
  if (typeof candidate !== 'string') return false
  const trimmed = candidate.trim()
  if (!trimmed || !path.isAbsolute(trimmed)) return false
  if (UNSAFE_EPHEMERAL_TEMP_RE.test(trimmed.replace(/\\/g, '/'))) return false
  if (isTccProtectedPath(trimmed, home, platform)) return false
  try {
    if (platform === 'darwin') {
      // Check symlink hops before statSync so a symlinked TMPDIR cannot touch TCC folders.
      checkBeforeOpen(trimmed, home)
    }
    if (!fs.statSync(trimmed).isDirectory()) return false
    fs.accessSync(trimmed, fs.constants.R_OK | fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves a safe, existing directory for the read-only startup probe child's `cwd` and `TMPDIR`.
 * Rejects empty, `/tmp/oacp-*`, macOS TCC-protected, missing, or non-directory paths so an
 * expired outer sandbox TMPDIR can never fail `spawn()` with `ENOENT`.
 */
export function resolveSafeProbeCwd(options = {}) {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const platform = options.platform ?? process.platform
  const candidates = platform === 'darwin'
    ? [env.TMPDIR, env.DARWIN_USER_TEMP_DIR, env.TEMP, env.TMP, '/tmp', '/']
    : platform === 'win32'
      ? [env.TMPDIR, env.TEMP, env.TMP, path.parse(process.cwd()).root]
      : [env.TMPDIR, env.TEMP, env.TMP, '/tmp', '/']

  for (const candidate of candidates) {
    if (isSafeExistingDir(candidate, home, platform)) {
      return candidate.trim()
    }
  }
  return platform === 'win32' ? (path.parse(process.cwd()).root || os.tmpdir()) : '/'
}

// No system authorization database access. A user-selected retry permits a bounded check,
// never grants permission. macOS still decides whether the child may read the selected folder.
const privateFolders = ['Documents', 'Desktop', 'Downloads']
function checkBeforeOpen(file, home = os.homedir(), depth = 0) {
  if (process.platform !== 'darwin') return
  const root = path.resolve(home)
  const absolutePath = path.resolve(file)
  const rel = path.relative(root, absolutePath)
  if (rel.startsWith('..' + path.sep) || rel === '..' || !rel) return
  const segments = rel.split(path.sep)
  const protectedName = privateFolders.find(name => name.toLowerCase() === segments[0].toLowerCase())
  if (protectedName && !process.env.DSH_RECRUITING_APPROVED_FOLDERS?.split(',').includes(protectedName)) {
    throw new Error('WORKSPACE_PERMISSION_REQUIRED_' + protectedName)
  }
  // Inspect symlinks one component at a time. realpath() itself could enter a protected folder.
  let parent = root
  for (const [index, segment] of segments.entries()) {
    parent = path.join(parent, segment)
    try {
      if (!fs.lstatSync(parent).isSymbolicLink()) continue
      if (depth >= 12) throw new Error('WORKSPACE_CONFIG_UNRESOLVED')
      const dest = path.resolve(path.dirname(parent), fs.readlinkSync(parent), ...segments.slice(index + 1))
      return checkBeforeOpen(dest, home, depth + 1)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
  }
}

function optionalFile(file) {
  checkBeforeOpen(file)
  try {
    if (!fs.statSync(file).isFile()) throw new Error('WORKSPACE_NOT_REGULAR_FILE')
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function absolute(raw, home) {
  const value = raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw
  if (!path.isAbsolute(value) || value.includes('${')) throw new Error('WORKSPACE_CONFIG_UNRESOLVED')
  return path.resolve(value)
}

// Only interpret the block form produced by DSH. Never rewrite unknown/ambiguous YAML.
function botDirectories(yaml, home) {
  const blocks = yaml.split(/(?=^-\s)/m).filter(b => b.includes('@kadaliao/dsh-bots'))
  if (!blocks.length) return { configured: false, dirs: { default: privateWorkspace(home) } }
  if (blocks.length !== 1) throw new Error('WORKSPACE_CONFIG_AMBIGUOUS')
  const dirs = Object.create(null)
  let indent = -1
  for (const line of blocks[0].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line) || /^-\s/.test(line)) continue
    const match = /^(\s*)([^:\s]+):\s*(.*?)\s*$/.exec(line)
    if (!match) throw new Error('WORKSPACE_CONFIG_UNRESOLVED')
    const [, pad, name, value] = match
    if (pad.length <= indent) indent = -1
    if (name === 'workdirs') {
      if (value && !/^\{\s*\}$/.test(value)) throw new Error('WORKSPACE_CONFIG_UNRESOLVED')
      indent = pad.length
      continue
    }
    if (name !== 'workdir' && indent < 0) continue
    const key = indent < 0 ? 'default' : name.replace(/^['"]|['"]$/g, '').replace(/^@/, '')
    if (dirs[key]) throw new Error('WORKSPACE_CONFIG_AMBIGUOUS')
    const scalar = value.replace(/\s+#.*$/, '').trim()
    const raw = scalar.startsWith('"') ? JSON.parse(scalar) : scalar.replace(/^'|'$/g, '').replace(/''/g, "'")
    dirs[key] = absolute(raw, home)
  }
  if (!dirs.default) throw new Error('WORKSPACE_CONFIG_UNRESOLVED')
  return { configured: true, dirs }
}

function checkDirectory(dir, allowMissing) {
  checkBeforeOpen(dir)
  try {
    fs.readdirSync(dir)
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return
    throw error
  }
  optionalFile(path.join(dir, 'AGENTS.md'))
}

function inspect(options) {
  const home = options.home ?? os.homedir()
  if (options.directory) {
    const directory = absolute(options.directory, home)
    checkDirectory(directory, false)
    if (!options.handle) return { configured: true, directory }
  }
  const profile = options.profileDir ?? path.join(home, '.dsh', 'profiles', 'desktop')
  const { configured, dirs } = botDirectories(optionalFile(path.join(profile, 'cordis.patch.yml')) ?? '', home)
  const selected = options.handle ? [dirs[options.handle] ?? dirs.default] :
    Object.entries(dirs).filter(([k]) => k !== 'commission' && k !== 'xs').map(([, d]) => d)
  // Existing sessions can be pinned to a different workspace even after a YAML change.
  const dshHome = path.dirname(path.dirname(profile))
  const cache = path.join(dshHome, 'cache', 'bots')
  const workspaces = optionalFile(path.join(dshHome, 'storages', 'workspace.json'))
  if (workspaces) {
    const doc = JSON.parse(workspaces)
    const bots = JSON.parse(optionalFile(path.join(cache, 'bots.json')) ?? '{}')
    const topics = JSON.parse(optionalFile(path.join(cache, 'topics.json')) ?? '{}')
    const sessions = new Set()
    for (const bot of Array.isArray(bots) ? bots : bots.bots ?? []) {
      if (!/^(?:zp|(?:boss|zhilian)(?:-.+)?)$/i.test(bot.handle)) continue
      if (options.handle && bot.handle !== options.handle) continue
      for (const sid of [bot.sessionId, topics.bots?.[bot.id]?.current?.sessionId]) {
        if (sid) sessions.add(sid)
      }
    }
    for (const ws of Object.values(doc.tables?.workspaces ?? doc.workspaces ?? doc)) {
      const ids = [...(ws?.sessionIds ?? []), ...(ws?.sessions ?? [])]
      if (ids.some(s => sessions.has(typeof s === 'string' ? s : s?.id))) {
        checkDirectory(absolute(ws.path ?? ws.dir, home), false)
      }
    }
  }
  for (const dir of new Set(selected)) checkDirectory(dir, !configured || dir === privateWorkspace(home))
  if (options.hrWorkspace) {
    const root = absolute(options.hrWorkspace, home)
    checkBeforeOpen(root)
    const config = optionalFile(path.join(root, '.workbench', 'config.json'))
    const saved = config ? JSON.parse(config) : {}
    const roots = new Set([root])
    if (saved.hrWorkspace) roots.add(absolute(saved.hrWorkspace, home))
    for (const dir of roots) {
      checkDirectory(dir, dir === root)
      for (const platform of ['boss', 'zhilian']) {
        const checkConfig = workspace => {
          const raw = optionalFile(path.join(workspace, '招聘配置', platform, '当前配置.json'))
          if (!raw) return
          const parsed = JSON.parse(raw)
          const cache = parsed.sessionCache ?? parsed.runtime?.sessionCache
          if (typeof cache === 'string' && cache.trim()) {
            optionalFile(cache.startsWith('~/') ? absolute(cache, home) : path.resolve(workspace, cache))
          }
        }
        checkConfig(dir)
        for (const slot of saved.channelAccounts?.[platform] ?? []) {
          if (slot.accountId && slot.accountId !== 'default') checkConfig(path.join(dir, 'accounts', platform, slot.accountId))
        }
      }
    }
    for (const cli of [saved.recruitingSkillsPath, options.skillsPath]) {
      if (cli && path.isAbsolute(cli)) checkDirectory(cli, true)
    }
  }
  return { configured, directory: dirs[options.handle] ?? dirs.default }
}

const self = fileURLToPath(import.meta.url)
if (process.argv[1] === self && process.argv[2] === '--inspect') {
  try {
    process.stdout.write(JSON.stringify(inspect(JSON.parse(process.argv[3]))))
  } catch (error) {
    process.stderr.write(String(error.code ?? error.message))
    process.exitCode = 1
  }
}

export function inspectStartup(options = {}) {
  const limit = Math.max(50, options.timeoutMs ?? 1500)
  const home = options.home ?? os.homedir()
  const probeCwd = resolveSafeProbeCwd({ env: process.env, home })
  const execPath = typeof options.execPath === 'string' && options.execPath.trim()
    ? options.execPath.trim()
    : process.execPath
  const childOptions = { ...options }
  delete childOptions.execPath
  return new Promise((resolve, reject) => {
    let child
    let settled = false
    let output = ''
    let failure = ''
    const finishReject = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    }
    const finishResolve = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      child?.kill('SIGTERM')
      child?.unref()
      finishReject(new Error('WORKSPACE_ACCESS_TIMEOUT'))
    }, limit)
    child = spawn(execPath, [self, '--inspect', JSON.stringify(childOptions)], {
      cwd: probeCwd,
      env: {
        HOME: home,
        TMPDIR: probeCwd,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_RECRUITING_APPROVED_FOLDERS: process.env.DSH_RECRUITING_APPROVED_FOLDERS ?? ''
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { failure += data })
    child.on('error', (err) => {
      const spawnCode = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : ''
      const detail = [
        spawnCode ? `code=${spawnCode}` : '',
        typeof err?.errno === 'number' ? `errno=${err.errno}` : '',
        `cwd=${probeCwd}`
      ].filter(Boolean).join(' ')
      const wrapped = new Error(detail ? `WORKSPACE_PROBE_FAILED (${detail})` : 'WORKSPACE_PROBE_FAILED', { cause: err })
      wrapped.code = 'WORKSPACE_PROBE_FAILED'
      if (spawnCode) wrapped.spawnCode = spawnCode
      wrapped.probeCwd = probeCwd
      finishReject(wrapped)
    })
    child.on('close', code => {
      if (settled) return
      if (code === 0) {
        try { return finishResolve(JSON.parse(output)) } catch { /* fail closed */ }
      }
      finishReject(new Error(/^(WORKSPACE_PERMISSION_REQUIRED_(?:Documents|Desktop|Downloads)|WORKSPACE_[A-Z_]+|EPERM|EACCES|ENOENT)$/.test(failure) ? failure : 'WORKSPACE_PROBE_FAILED'))
    })
  })
}

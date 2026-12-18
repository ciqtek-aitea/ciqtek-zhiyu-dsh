#!/usr/bin/env node
/**
 * Idempotent, zero-secret fixed Python venv warmup for DSH「销售提成专员 (@xs)」.
 *
 * Uses `~/.local/share/zhiyu-commission/bin/uv` (or resolved `uv`) to create/verify
 * `~/.local/share/zhiyu-commission/venv` with Python >=3.12 + `keyring>=25` + `openpyxl`,
 * eliminating cold-start stalls, missing `openpyxl`, and repeated macOS Keychain ACL prompts.
 *
 * Usage:
 *   node scripts/warmup-commission-venv.mjs [--check] [--dry-run] [--force] [--json]
 *     [--home <dir>] [--venv-dir <dir>] [--uv-bin <path>] [--python >=3.12]
 *     [--packages keyring>=25,openpyxl]
 */
import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_PYTHON_SPEC = '>=3.12'
const DEFAULT_PACKAGES = ['keyring>=25', 'openpyxl']

function printUsage() {
  console.log(`Usage: node scripts/warmup-commission-venv.mjs [options]

Options:
  --check                  Read-only check whether fixed venv (Python >=3.12, keyring, openpyxl) is ready
  --dry-run                Print resolved paths and planned commands without modifying disk
  --force                  Re-create/re-install venv packages even if already healthy
  --json                   Print machine-readable JSON output
  --home <dir>             Override home directory (default: os.homedir())
  --venv-dir <dir>         Override target venv directory (default: ~/.local/share/zhiyu-commission/venv)
  --uv-bin <path>          Explicit uv executable path
  --python <spec>          Python version constraint (default: >=3.12)
  --packages <csv>         Comma-separated packages to install (default: keyring>=25,openpyxl)
  -h, --help               Show this help`)
}

function parseArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    force: false,
    json: false,
    help: false,
    homeDir: os.homedir(),
    venvDir: null,
    uvBin: null,
    pythonSpec: DEFAULT_PYTHON_SPEC,
    packages: [...DEFAULT_PACKAGES]
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') opts.check = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--force') opts.force = true
    else if (arg === '--json') opts.json = true
    else if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--home' && argv[i + 1]) opts.homeDir = argv[++i]
    else if (arg.startsWith('--home=')) opts.homeDir = arg.slice('--home='.length)
    else if (arg === '--venv-dir' && argv[i + 1]) opts.venvDir = argv[++i]
    else if (arg.startsWith('--venv-dir=')) opts.venvDir = arg.slice('--venv-dir='.length)
    else if (arg === '--uv-bin' && argv[i + 1]) opts.uvBin = argv[++i]
    else if (arg.startsWith('--uv-bin=')) opts.uvBin = arg.slice('--uv-bin='.length)
    else if (arg === '--python' && argv[i + 1]) opts.pythonSpec = argv[++i]
    else if (arg.startsWith('--python=')) opts.pythonSpec = arg.slice('--python='.length)
    else if (arg === '--packages' && argv[i + 1]) {
      opts.packages = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    } else if (arg.startsWith('--packages=')) {
      opts.packages = arg
        .slice('--packages='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  opts.homeDir = path.resolve(opts.homeDir)
  opts.venvDir = path.resolve(
    opts.venvDir || path.join(opts.homeDir, '.local', 'share', 'zhiyu-commission', 'venv')
  )
  if (opts.packages.length === 0) {
    opts.packages = [...DEFAULT_PACKAGES]
  }
  return opts
}

function getVenvPythonPath(venvDir) {
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

function resolveUvBinary(opts) {
  const candidates = [
    opts.uvBin,
    process.env.DSH_COMMISSION_UV_BIN,
    path.join(opts.homeDir, '.local', 'share', 'zhiyu-commission', 'bin', 'uv'),
    path.join(opts.homeDir, '.local', 'bin', 'uv'),
    ...(process.platform !== 'win32' ? ['/opt/homebrew/bin/uv', '/usr/local/bin/uv'] : [])
  ].filter((v) => typeof v === 'string' && v.trim().length > 0)

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return candidate
    }
  }

  // Fallback to PATH lookup
  const pathEnv = process.env.PATH || ''
  const uvName = process.platform === 'win32' ? 'uv.exe' : 'uv'
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, uvName)
    if (fsSync.existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function buildSafeEnv(opts) {
  const extraDirs = [
    path.dirname(getVenvPythonPath(opts.venvDir)),
    path.join(opts.homeDir, '.local', 'share', 'zhiyu-commission', 'bin'),
    path.join(opts.homeDir, '.local', 'bin'),
    ...(process.platform !== 'win32' ? ['/opt/homebrew/bin', '/usr/local/bin'] : [])
  ]
  const mergedPath = [
    ...new Set([...extraDirs, ...(process.env.PATH || '').split(path.delimiter).filter(Boolean)])
  ].join(path.delimiter)
  return {
    ...process.env,
    PATH: mergedPath
  }
}

function probeVenvHealth(pythonBin, env) {
  if (!fsSync.existsSync(pythonBin)) {
    return { ready: false, pythonVersion: null, keyringVersion: null, openpyxlVersion: null, error: 'venv python not found' }
  }
  const code = [
    'import importlib.metadata as md, json, sys',
    'assert sys.version_info >= (3, 12), f"python {sys.version}"',
    'import keyring, openpyxl',
    'def ver(pkg):',
    '  try: return md.version(pkg)',
    '  except Exception: return "unknown"',
    'print(json.dumps({"python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}", "keyring": ver("keyring"), "openpyxl": ver("openpyxl")}))'
  ].join('\n')
  const res = spawnSync(pythonBin, ['-c', code], {
    env,
    encoding: 'utf8',
    timeout: 15_000
  })
  if (res.status !== 0) {
    return {
      ready: false,
      pythonVersion: null,
      keyringVersion: null,
      openpyxlVersion: null,
      error: (res.stderr || res.stdout || `exit ${res.status}`).trim()
    }
  }
  try {
    const lastLine = (res.stdout || '').trim().split(/\r?\n/).pop() || '{}'
    const parsed = JSON.parse(lastLine)
    return {
      ready: true,
      pythonVersion: typeof parsed.python === 'string' ? parsed.python : '3.12+',
      keyringVersion: typeof parsed.keyring === 'string' ? parsed.keyring : null,
      openpyxlVersion: typeof parsed.openpyxl === 'string' ? parsed.openpyxl : null,
      error: null
    }
  } catch (err) {
    return {
      ready: false,
      pythonVersion: null,
      keyringVersion: null,
      openpyxlVersion: null,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

function emitResult(opts, result, exitCode) {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`[warmup-commission-venv] status=${result.status} ok=${result.ok}`)
    console.log(`  venvDir: ${result.venvDir}`)
    console.log(`  pythonBin: ${result.pythonBin}`)
    console.log(`  uvBin: ${result.uvBin ?? '<not found>'}`)
    if (result.pythonVersion) {
      console.log(
        `  versions: python=${result.pythonVersion} keyring=${result.keyringVersion ?? 'n/a'} openpyxl=${result.openpyxlVersion ?? 'n/a'}`
      )
    }
    if (result.plannedCommands.length > 0) {
      for (const cmd of result.plannedCommands) {
        console.log(`  cmd: ${cmd}`)
      }
    }
    if (result.detail) {
      console.log(`  detail: ${result.detail}`)
    }
  }
  process.exit(exitCode)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printUsage()
    process.exit(0)
  }

  const pythonBin = getVenvPythonPath(opts.venvDir)
  const uvBin = resolveUvBinary(opts)
  const env = buildSafeEnv(opts)
  const uvLabel = uvBin ?? 'uv'
  const plannedCommands = [
    `${uvLabel} venv --python ${opts.pythonSpec} --allow-existing ${opts.venvDir}`,
    `${uvLabel} pip install --python ${pythonBin} ${opts.packages.join(' ')}`
  ]

  const current = probeVenvHealth(pythonBin, env)

  if (opts.dryRun) {
    emitResult(
      opts,
      {
        ok: true,
        status: 'dry_run',
        venvDir: opts.venvDir,
        pythonBin,
        uvBin,
        pythonSpec: opts.pythonSpec,
        packages: opts.packages,
        alreadyReady: current.ready,
        pythonVersion: current.pythonVersion,
        keyringVersion: current.keyringVersion,
        openpyxlVersion: current.openpyxlVersion,
        plannedCommands,
        detail: current.ready
          ? 'Fixed commission venv is already ready; dry-run made zero changes.'
          : 'Dry-run only; zero filesystem changes performed.'
      },
      0
    )
  }

  if (opts.check) {
    emitResult(
      opts,
      {
        ok: current.ready,
        status: current.ready ? 'ready' : 'missing',
        venvDir: opts.venvDir,
        pythonBin,
        uvBin,
        pythonSpec: opts.pythonSpec,
        packages: opts.packages,
        alreadyReady: current.ready,
        pythonVersion: current.pythonVersion,
        keyringVersion: current.keyringVersion,
        openpyxlVersion: current.openpyxlVersion,
        plannedCommands: current.ready ? [] : plannedCommands,
        detail: current.ready
          ? `Fixed commission venv is healthy (Python ${current.pythonVersion}).`
          : current.error || 'Fixed commission venv is not initialized yet.'
      },
      current.ready ? 0 : 1
    )
  }

  if (current.ready && !opts.force) {
    emitResult(
      opts,
      {
        ok: true,
        status: 'already_ready',
        venvDir: opts.venvDir,
        pythonBin,
        uvBin,
        pythonSpec: opts.pythonSpec,
        packages: opts.packages,
        alreadyReady: true,
        pythonVersion: current.pythonVersion,
        keyringVersion: current.keyringVersion,
        openpyxlVersion: current.openpyxlVersion,
        plannedCommands: [],
        detail: `Fixed commission venv already healthy (Python ${current.pythonVersion}); skipped reinstall.`
      },
      0
    )
  }

  if (!uvBin) {
    emitResult(
      opts,
      {
        ok: false,
        status: 'uv_missing',
        venvDir: opts.venvDir,
        pythonBin,
        uvBin: null,
        pythonSpec: opts.pythonSpec,
        packages: opts.packages,
        alreadyReady: false,
        pythonVersion: null,
        keyringVersion: null,
        openpyxlVersion: null,
        plannedCommands,
        detail: 'Could not locate uv binary (~/.local/share/zhiyu-commission/bin/uv or PATH).'
      },
      1
    )
  }

  fsSync.mkdirSync(path.dirname(opts.venvDir), { recursive: true })

  if (opts.force || !fsSync.existsSync(pythonBin)) {
    const venvStep = spawnSync(
      uvBin,
      ['venv', '--python', opts.pythonSpec, '--allow-existing', opts.venvDir],
      { env, encoding: 'utf8', timeout: 180_000 }
    )
    if (venvStep.status !== 0) {
      emitResult(
        opts,
        {
          ok: false,
          status: 'error',
          venvDir: opts.venvDir,
          pythonBin,
          uvBin,
          pythonSpec: opts.pythonSpec,
          packages: opts.packages,
          alreadyReady: false,
          pythonVersion: null,
          keyringVersion: null,
          openpyxlVersion: null,
          plannedCommands,
          detail: (venvStep.stderr || venvStep.stdout || `uv venv exited ${venvStep.status}`).trim()
        },
        1
      )
    }
  }

  const pipStep = spawnSync(
    uvBin,
    ['pip', 'install', '--python', pythonBin, ...opts.packages],
    { env, encoding: 'utf8', timeout: 180_000 }
  )
  if (pipStep.status !== 0) {
    emitResult(
      opts,
      {
        ok: false,
        status: 'error',
        venvDir: opts.venvDir,
        pythonBin,
        uvBin,
        pythonSpec: opts.pythonSpec,
        packages: opts.packages,
        alreadyReady: false,
        pythonVersion: null,
        keyringVersion: null,
        openpyxlVersion: null,
        plannedCommands,
        detail: (pipStep.stderr || pipStep.stdout || `uv pip install exited ${pipStep.status}`).trim()
      },
      1
    )
  }

  const verified = probeVenvHealth(pythonBin, env)
  emitResult(
    opts,
    {
      ok: verified.ready,
      status: verified.ready ? 'warmed' : 'error',
      venvDir: opts.venvDir,
      pythonBin,
      uvBin,
      pythonSpec: opts.pythonSpec,
      packages: opts.packages,
      alreadyReady: false,
      pythonVersion: verified.pythonVersion,
      keyringVersion: verified.keyringVersion,
      openpyxlVersion: verified.openpyxlVersion,
      plannedCommands,
      detail: verified.ready
        ? `Warmed fixed commission venv (Python ${verified.pythonVersion}, keyring ${verified.keyringVersion}, openpyxl ${verified.openpyxlVersion}).`
        : verified.error || 'Venv verification failed after installation.'
    },
    verified.ready ? 0 : 1
  )
}

try {
  main()
} catch (err) {
  console.error(`[warmup-commission-venv] ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

#!/usr/bin/env node
/**
 * Unified offline pre-release anti-regression gate for `ciqtek-zhiyu-dsh` (Item #788 Wave 1).
 *
 * Usage:
 *   node scripts/pre-release-gate.mjs [--mode hotfix-dist|full-dmg] [--fast|--full]
 *                                     [--base <git-ref>] [--strict-bloat] [--require-vendor]
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const PLUGIN_DIR = path.join(REPO_ROOT, 'packages', 'dsh-plugin-recruiting')
const VENDOR_CLI_DIR = path.join(PLUGIN_DIR, 'vendor', 'recruiting-skills')

const IMMUTABLE_HOTFIX_BIN_FILES = [
  'packages/dsh-plugin-recruiting/bin/desktop-startup.mjs',
  'packages/dsh-plugin-recruiting/bin/schedule-rebind.mjs'
]

const GOD_FILES = [
  'packages/dsh-plugin-recruiting/src/host/dsh-plugin.ts',
  'packages/dsh-plugin-recruiting/src/host/services/node-cli-runner.ts',
  'packages/dsh-plugin-recruiting/src/host/tools.ts',
  'packages/dsh-plugin-recruiting/src/host/services/channel-coordinator.ts'
]
const GOD_FILE_NET_WARN_THRESHOLD = 200

const FAST_GATE_TEST_FILES = [
  'tests/perf-scale-gate.test.ts',
  'tests/guard-corpus-replay.test.ts',
  'tests/test-sandbox-isolation.test.ts',
  'tests/item-671-external-tenant-isolation.test.ts',
  'tests/item-699-tmpdir-probe-resilience.test.ts',
  'tests/item-703-dingtalk-session-false-positive.test.ts',
  'tests/item-720-redownload-dedup-and-boss-recovery.test.ts',
  'tests/item-803-standard-5step-pipeline.test.ts',
  'tests/item-816-boss-recovery-lock.test.ts',
  'tests/item-817-bot-destupidify.test.ts'
]

function parseArgs(argv) {
  const opts = {
    mode: 'hotfix-dist',
    fast: true,
    baseRef: null,
    strictBloat: false,
    requireVendor: false,
    help: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i]
    } else if (arg === '--fast') {
      opts.fast = true
    } else if (arg === '--full') {
      opts.fast = false
    } else if (arg === '--base' && argv[i + 1]) {
      opts.baseRef = argv[++i]
    } else if (arg === '--strict-bloat') {
      opts.strictBloat = true
    } else if (arg === '--require-vendor') {
      opts.requireVendor = true
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (opts.mode !== 'hotfix-dist' && opts.mode !== 'full-dmg') {
    throw new Error(`Invalid --mode '${opts.mode}'. Expected 'hotfix-dist' or 'full-dmg'.`)
  }
  return opts
}

function runCmd(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
    env: options.env ?? process.env
  })
  if (res.error) throw res.error
  return res
}

function runCmdAsync(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once('error', reject)
    child.once('close', (code) => {
      resolve({ status: code ?? 1, stdout, stderr })
    })
  })
}

function resolveBaseRef(explicitRef) {
  if (explicitRef) return explicitRef
  for (const candidate of ['origin/main', 'main']) {
    const probe = runCmd('git', ['rev-parse', '--verify', '--quiet', candidate], { capture: true })
    if (probe.status === 0) return candidate
  }
  return 'HEAD'
}

function checkGitDiffEmpty(relPath, baseRef) {
  const checks = [
    ['diff', '--quiet', '--', relPath],
    ['diff', '--cached', '--quiet', '--', relPath]
  ]
  if (baseRef && baseRef !== 'HEAD') {
    checks.push(['diff', '--quiet', `${baseRef}...HEAD`, '--', relPath])
  }
  for (const args of checks) {
    const res = runCmd('git', args, { capture: true })
    if (res.status !== 0) {
      return { clean: false, command: `git ${args.join(' ')}` }
    }
  }
  return { clean: true, command: null }
}

function parseFallbackToolNames(scriptPath) {
  const src = fs.readFileSync(scriptPath, 'utf8')
  const match = src.match(/const\s+FALLBACK_ALL_RECRUITING_TOOL_NAMES\s*=\s*\[([\s\S]*?)\]/)
  if (!match) {
    throw new Error(`Cannot locate FALLBACK_ALL_RECRUITING_TOOL_NAMES in ${scriptPath}`)
  }
  const names = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
  return names
}

async function checkToolIsolationInvariant() {
  const isolationDistPath = path.join(PLUGIN_DIR, 'dist', 'host', 'services', 'commission-isolation.js')
  const dshPluginDistPath = path.join(PLUGIN_DIR, 'dist', 'host', 'dsh-plugin.js')
  const hostIndexDistPath = path.join(PLUGIN_DIR, 'dist', 'host', 'index.js')
  const setupScriptPath = path.join(REPO_ROOT, 'scripts', 'setup-recruiting-bots.mjs')

  const isolationMod = await import(pathToFileURL(isolationDistPath).href)
  const dshPluginMod = await import(pathToFileURL(dshPluginDistPath).href)
  const hostIndexMod = await import(pathToFileURL(hostIndexDistPath).href)

  const ssotTools = [...(isolationMod.ALL_RECRUITING_TOOL_NAMES ?? [])].map(String)
  const fallbackTools = parseFallbackToolNames(setupScriptPath)

  let registeredTools = null
  if (
    typeof dshPluginMod.buildRecruitingDshToolSpecs === 'function' &&
    typeof dshPluginMod.createFallbackDshToolsModule === 'function' &&
    typeof hostIndexMod.createRecruitingHostPlugin === 'function'
  ) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-gate-tools-'))
    const host = hostIndexMod.createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 })
    })
    try {
      const fallbackModule = dshPluginMod.createFallbackDshToolsModule()
      const specs = dshPluginMod.buildRecruitingDshToolSpecs(host, fallbackModule.ToolArgsError)
      if (Array.isArray(specs)) {
        registeredTools = specs.map((s) => String(s.name))
        const missingOutputSchema = specs
          .filter((s) => !s?.output?.schema || typeof s.output.schema !== 'object')
          .map((s) => String(s?.name))
        if (missingOutputSchema.length > 0) {
          throw new Error(`Tools missing output.schema: ${JSON.stringify(missingOutputSchema)}`)
        }
      }
    } finally {
      await Promise.resolve(host.dispose?.()).catch(() => undefined)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  const compareSets = (labelA, listA, labelB, listB) => {
    const setA = new Set(listA)
    const setB = new Set(listB)
    const missingInB = [...setA].filter((x) => !setB.has(x))
    const extraInB = [...setB].filter((x) => !setA.has(x))
    if (setA.size !== listA.length) {
      throw new Error(`Duplicate tool names detected in ${labelA} (${listA.length} vs ${setA.size} unique)`)
    }
    if (missingInB.length > 0 || extraInB.length > 0) {
      throw new Error(
        `Tool list mismatch (${labelA} [${setA.size}] vs ${labelB} [${setB.size}]): missingIn${labelB}=${JSON.stringify(missingInB)}, extraIn${labelB}=${JSON.stringify(extraInB)}`
      )
    }
  }

  compareSets('commission-isolation.ALL_RECRUITING_TOOL_NAMES', ssotTools, 'setup-recruiting-bots.FALLBACK', fallbackTools)
  if (registeredTools) {
    compareSets('commission-isolation.ALL_RECRUITING_TOOL_NAMES', ssotTools, 'buildRecruitingDshToolSpecs', registeredTools)
  }
  return { count: ssotTools.length, verifiedRegistered: Boolean(registeredTools) }
}

function checkVendorParity(requireVendor) {
  if (!fs.existsSync(VENDOR_CLI_DIR)) {
    if (requireVendor) {
      throw new Error(
        `--require-vendor set, but ${path.relative(REPO_ROOT, VENDOR_CLI_DIR)} does not exist. Run: node scripts/bundle-recruiting-cli.mjs`
      )
    }
    return {
      status: 'skipped',
      detail: 'vendor/recruiting-skills not present (gitignored in clean checkout/CI; pass --require-vendor after bundle-recruiting-cli.mjs)'
    }
  }

  const manifestPath = path.join(VENDOR_CLI_DIR, 'cli-bundle-manifest.json')
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${path.relative(REPO_ROOT, manifestPath)} inside vendor/recruiting-skills`)
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const commitSha = String(manifest.commitSha || manifest.commit || manifest.gitCommit || '').trim()
  if (!commitSha) {
    throw new Error(`Invalid cli-bundle-manifest.json: missing commitSha/commit field`)
  }

  const platforms = ['liepin', 'boss', 'zhilian', '51job']
  for (const plat of platforms) {
    const binPath = path.join(VENDOR_CLI_DIR, 'packages', plat, 'bin', `recruit-${plat}.mjs`)
    if (!fs.existsSync(binPath)) {
      throw new Error(`Missing bundled CLI binary: ${path.relative(REPO_ROOT, binPath)}`)
    }
    const res = runCmd(process.execPath, [binPath, '--help'], { capture: true })
    if (res.status !== 0) {
      throw new Error(`Offline --help failed for recruit-${plat}.mjs (exit=${res.status}): ${res.stderr || res.stdout}`)
    }
  }
  return {
    status: 'passed',
    detail: `vendor commit=${commitSha.slice(0, 12)}, 4/4 offline --help PASS`
  }
}

function checkMountScriptBinGuard() {
  const mountPath = path.join(REPO_ROOT, 'scripts', 'mount-plugin-into-dsh.sh')
  const src = fs.readFileSync(mountPath, 'utf8')
  if (!/INCLUDE_BIN=0/.test(src) || !/--include-bin/.test(src)) {
    throw new Error(
      'scripts/mount-plugin-into-dsh.sh must default to INCLUDE_BIN=0 and require explicit --include-bin before overwriting bin/ (Item #699/#788 anti-rollback guard).'
    )
  }
  if (/rm -rf "\$LOCAL_PLUGIN_DIR"\s*$/m.test(src)) {
    throw new Error(
      'scripts/mount-plugin-into-dsh.sh must NOT run `rm -rf "$LOCAL_PLUGIN_DIR"` unconditionally, as it wipes existing bin/desktop-startup.mjs.'
    )
  }
}

function checkGodFileBloat(baseRef, strictBloat) {
  const args =
    baseRef && baseRef !== 'HEAD'
      ? ['diff', '--numstat', baseRef, '--', ...GOD_FILES]
      : ['diff', '--numstat', 'HEAD', '--', ...GOD_FILES]
  const res = runCmd('git', args, { capture: true })
  const rows = []
  const warnings = []

  if (res.status === 0 && res.stdout.trim()) {
    for (const line of res.stdout.trim().split('\n')) {
      const [addedRaw, deletedRaw, filePath] = line.split('\t')
      const added = Number.parseInt(addedRaw, 10) || 0
      const deleted = Number.parseInt(deletedRaw, 10) || 0
      const net = added - deleted
      rows.push({ filePath, added, deleted, net })
      if (net > GOD_FILE_NET_WARN_THRESHOLD) {
        warnings.push(`${filePath}: +${added}/-${deleted} (net +${net} > +${GOD_FILE_NET_WARN_THRESHOLD})`)
      }
    }
  }

  if (warnings.length > 0 && strictBloat) {
    throw new Error(
      `God-file bloat limit (+${GOD_FILE_NET_WARN_THRESHOLD} net lines) exceeded:\n  - ${warnings.join('\n  - ')}`
    )
  }
  return { rows, warnings }
}

async function runStep(label, fn) {
  const t0 = performance.now()
  console.log(`\n[gate] >>> ${label}`)
  const result = await fn()
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2)
  console.log(`[gate] PASS (${elapsedSec}s): ${label}`)
  return { label, elapsedSec: Number(elapsedSec), result }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(`Usage: node scripts/pre-release-gate.mjs [options]
Options:
  --mode hotfix-dist|full-dmg   Release mode (default: hotfix-dist; blocks bin/ edits)
  --fast                        Run targeted high-value gate suites (default, <=60s)
  --full                        Run full Vitest test suite
  --base <git-ref>              Git base ref for bin/ & god-file diff (default: origin/main)
  --strict-bloat                Fail if any of the 4 god-files grows > +${GOD_FILE_NET_WARN_THRESHOLD} net lines
  --require-vendor              Fail if vendor/recruiting-skills is missing
  -h, --help                    Show this help`)
    return
  }

  const startedAt = performance.now()
  const baseRef = resolveBaseRef(opts.baseRef)
  console.log(
    `[gate] Starting pre-release gate | mode=${opts.mode} | suite=${opts.fast ? 'fast' : 'full'} | base=${baseRef} | node=${process.version}`
  )

  const summary = []

  // Step 1: Build (runs tsc -p tsconfig.build.json + Vite client build) + ESLint (0 warn) + Security Audit in parallel
  summary.push(
    await runStep('1. Build (incl. tsc -p tsconfig.build.json) + ESLint (0 warn) + Security Audit', async () => {
      const jobs = [
        { label: 'build+tsc', cmd: 'npm', args: ['run', 'build'], cwd: PLUGIN_DIR },
        { label: 'eslint', cmd: 'npm', args: ['run', 'lint'], cwd: PLUGIN_DIR },
        { label: 'security-audit', cmd: 'bash', args: [path.join(REPO_ROOT, 'scripts', 'security-audit.sh')], cwd: REPO_ROOT }
      ]
      const results = await Promise.all(
        jobs.map(async (job) => {
          const t0 = performance.now()
          const res = await runCmdAsync(job.cmd, job.args, { cwd: job.cwd })
          return { ...job, ...res, sec: ((performance.now() - t0) / 1000).toFixed(2) }
        })
      )
      const failures = results.filter((r) => r.status !== 0)
      for (const r of results) {
        const icon = r.status === 0 ? 'PASS' : 'FAIL'
        console.log(`[gate]   [${icon}] ${r.label} (${r.sec}s)`)
        if (r.status !== 0) {
          if (r.stdout.trim()) console.error(r.stdout.trim())
          if (r.stderr.trim()) console.error(r.stderr.trim())
        }
      }
      if (failures.length > 0) {
        throw new Error(
          `Parallel Step 1 failed: ${failures.map((f) => `${f.label} (exit=${f.status})`).join(', ')}`
        )
      }
    })
  )

  // Step 2: Hotfix bin/ immutability & mount script anti-rollback guard
  summary.push(
    await runStep(`2. bin/ Immutability (${opts.mode}) & mount-plugin-into-dsh.sh Guard`, () => {
      checkMountScriptBinGuard()
      if (opts.mode === 'hotfix-dist') {
        const dirty = []
        for (const relPath of IMMUTABLE_HOTFIX_BIN_FILES) {
          const check = checkGitDiffEmpty(relPath, baseRef)
          if (!check.clean) {
            dirty.push(`${relPath} (detected by: ${check.command})`)
          }
        }
        if (dirty.length > 0) {
          throw new Error(
            [
              'HOTFIX_BIN_IMMUTABILITY_VIOLATION: bin/ files MUST NOT change under --mode hotfix-dist (signed d737ce5 .app byte-checks bin/desktop-startup.mjs and silently rolls back the plugin on mismatch!).',
              'Use --mode full-dmg ONLY when intentionally rebuilding the signed .app/DMG.',
              ...dirty.map((d) => `  - ${d}`)
            ].join('\n')
          )
        }
        console.log('[gate]   Verified 0-byte diff on bin/desktop-startup.mjs & bin/schedule-rebind.mjs')
      } else {
        console.log('[gate]   mode=full-dmg: bin/ edits allowed (remember to sync bootstrap-hr-desktop.mjs & rebuild DMG)')
      }
    })
  )

  // Step 3: vendor/recruiting-skills offline parity
  summary.push(
    await runStep('3. vendor/recruiting-skills Manifest & 4-Platform Offline --help', () => {
      const res = checkVendorParity(opts.requireVendor)
      console.log(`[gate]   ${res.status.toUpperCase()}: ${res.detail}`)
      return res
    })
  )

  // Step 4: @xs 59/59 tool isolation invariant
  summary.push(
    await runStep('4. @xs Tool Isolation Parity (ALL_RECRUITING_TOOL_NAMES == setup fallback == registered specs)', async () => {
      const info = await checkToolIsolationInvariant()
      console.log(
        `[gate]   Verified ${info.count}/${info.count} recruiting tools aligned (registeredSpecsVerified=${info.verifiedRegistered})`
      )
      return info
    })
  )

  // Step 5: Targeted high-value Vitest gate (with global real-host zero-change sentinel)
  summary.push(
    await runStep(
      opts.fast
        ? `5. Vitest Fast Gate (${FAST_GATE_TEST_FILES.length} core invariant/perf/corpus suites + host sentinel)`
        : '5. Vitest Full Suite (all suites + host sentinel)',
      () => {
        const vitestArgs = opts.fast
          ? ['exec', '--', 'vitest', 'run', ...FAST_GATE_TEST_FILES]
          : ['run', 'test']
        const res = runCmd('npm', vitestArgs, { cwd: PLUGIN_DIR })
        if (res.status !== 0) {
          throw new Error(`Vitest gate failed with exit code ${res.status}`)
        }
      }
    )
  )

  // Step 6: God-file bloat check
  summary.push(
    await runStep(`6. God-File Net Growth Guard (warn > +${GOD_FILE_NET_WARN_THRESHOLD} lines vs ${baseRef})`, () => {
      const bloat = checkGodFileBloat(baseRef, opts.strictBloat)
      if (bloat.rows.length === 0) {
        console.log('[gate]   0 lines changed in the 4 monitored god-files.')
      } else {
        for (const r of bloat.rows) {
          console.log(`[gate]   ${r.filePath}: +${r.added} / -${r.deleted} (net ${r.net >= 0 ? '+' : ''}${r.net})`)
        }
      }
      if (bloat.warnings.length > 0) {
        console.warn(
          `[gate] WARNING: God-file bloat threshold exceeded (extract a dedicated service module; pass --strict-bloat to fail):\n  - ${bloat.warnings.join('\n  - ')}`
        )
      }
      return bloat
    })
  )

  const totalSec = ((performance.now() - startedAt) / 1000).toFixed(2)
  console.log(`\n[gate] ALL 6 CHECKS PASSED in ${totalSec}s (mode=${opts.mode}, suite=${opts.fast ? 'fast' : 'full'}).`)
}

main().catch((err) => {
  console.error(`\n[gate] FAILED: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})

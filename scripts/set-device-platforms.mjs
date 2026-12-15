#!/usr/bin/env node
/**
 * Idempotent per-device platform & specialist bot visibility helper (Item #294).
 *
 * Updates `<workspace>/.workbench/config.json` (`disabledPlatforms`, `autoOpenBotsOnStartup`)
 * and atomically parks/restores disabled specialist bots (`@liepin` / `@job51` / `@boss` / `@zhilian`)
 * between `<dshHome>/cache/bots/bots.json` and `<workspace>/.workbench/parked-bots.json` (`0600`).
 *
 * NEVER calls `/__dsh_bots/delete`; NEVER deletes memory, topics, DSH sessions, browser partitions,
 * or local platform session files; NEVER parks `@zp` (primary), `@beisen`, `@xs`, or custom bots.
 *
 * Usage:
 *   node scripts/set-device-platforms.mjs --disable liepin,51job
 *   node scripts/set-device-platforms.mjs --enable-all
 *   node scripts/set-device-platforms.mjs --enable liepin
 *   node scripts/set-device-platforms.mjs --set liepin,51job
 *   node scripts/set-device-platforms.mjs --auto-open-bots true|false
 *   node scripts/set-device-platforms.mjs --status
 *   node scripts/set-device-platforms.mjs --disable liepin,51job --dry-run
 */
import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const ALL_PLATFORMS = ['liepin', 'boss', 'zhilian', '51job']
const PLATFORM_TO_HANDLE = {
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  '51job': 'job51'
}
const HANDLE_TO_PLATFORM = {
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  job51: '51job',
  '51job': '51job'
}

function normalizePlatformList(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const present = new Set()
  const invalid = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase()
    if (!clean) continue
    if (ALL_PLATFORMS.includes(clean)) {
      present.add(clean)
    } else {
      invalid.push(clean)
    }
  }
  return {
    platforms: ALL_PLATFORMS.filter((p) => present.has(p)),
    invalid
  }
}

function parseArgs(argv) {
  const opts = {
    mode: null, // 'disable' | 'enable' | 'set' | 'enable-all' | 'status'
    platforms: [],
    autoOpenBots: null,
    dryRun: false,
    workspace: process.env.ZHIYU_HR_WORKSPACE || path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench'),
    botsFile: path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'cache', 'bots', 'bots.json')
  }
  const readVal = (i) => {
    const eq = argv[i].indexOf('=')
    if (eq >= 0) return { val: argv[i].slice(eq + 1), step: 0 }
    return { val: argv[i + 1] ?? '', step: 1 }
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--disable' || a.startsWith('--disable=')) {
      const { val, step } = readVal(i)
      i += step
      const parsed = normalizePlatformList(val)
      if (parsed.invalid.length > 0) {
        throw new Error(`Unknown platform(s): ${parsed.invalid.join(', ')} (valid: ${ALL_PLATFORMS.join(', ')})`)
      }
      opts.mode = 'disable'
      opts.platforms = parsed.platforms
    } else if (a === '--enable' || a.startsWith('--enable=')) {
      const { val, step } = readVal(i)
      i += step
      const parsed = normalizePlatformList(val)
      if (parsed.invalid.length > 0) {
        throw new Error(`Unknown platform(s): ${parsed.invalid.join(', ')} (valid: ${ALL_PLATFORMS.join(', ')})`)
      }
      opts.mode = 'enable'
      opts.platforms = parsed.platforms
    } else if (a === '--set' || a.startsWith('--set=')) {
      const { val, step } = readVal(i)
      i += step
      const parsed = normalizePlatformList(val)
      if (parsed.invalid.length > 0) {
        throw new Error(`Unknown platform(s): ${parsed.invalid.join(', ')} (valid: ${ALL_PLATFORMS.join(', ')})`)
      }
      opts.mode = 'set'
      opts.platforms = parsed.platforms
    } else if (a === '--enable-all') {
      opts.mode = 'enable-all'
      opts.platforms = []
    } else if (a === '--status') {
      opts.mode = 'status'
    } else if (a === '--auto-open-bots' || a.startsWith('--auto-open-bots=')) {
      const { val, step } = readVal(i)
      i += step
      const clean = String(val).trim().toLowerCase()
      if (clean !== 'true' && clean !== 'false') {
        throw new Error(`--auto-open-bots expects true or false (got: ${val})`)
      }
      opts.autoOpenBots = clean === 'true'
    } else if (a === '--workspace' || a.startsWith('--workspace=')) {
      const { val, step } = readVal(i)
      i += step
      opts.workspace = path.resolve(val)
    } else if (a === '--bots-file' || a.startsWith('--bots-file=')) {
      const { val, step } = readVal(i)
      i += step
      opts.botsFile = path.resolve(val)
    } else if (a === '--dry-run') {
      opts.dryRun = true
    } else if (a === '-h' || a === '--help') {
      console.log(
        [
          'Usage: node scripts/set-device-platforms.mjs [options]',
          '  --disable <csv>           Add platforms to disabledPlatforms (e.g. liepin,51job)',
          '  --enable <csv>            Remove platforms from disabledPlatforms',
          '  --set <csv>               Replace disabledPlatforms exactly (empty = all enabled)',
          '  --enable-all              Set disabledPlatforms=[] and restore all parked bots',
          '  --auto-open-bots <bool>   Set autoOpenBotsOnStartup (true|false)',
          '  --status                  Print current config/bots/parked status (read-only)',
          '  --dry-run                 Show planned changes without writing files',
          '  --workspace <dir>         Override HR workspace dir',
          '  --bots-file <path>        Override ~/.dsh/cache/bots/bots.json path'
        ].join('\n')
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  if (!opts.mode && opts.autoOpenBots === null) {
    opts.mode = 'status'
  }
  opts.workspace = path.resolve(opts.workspace)
  opts.botsFile = path.resolve(opts.botsFile)
  return opts
}

async function atomicWriteJson0600(filePath, data) {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o700).catch(() => undefined)
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

function readJsonIfExists(filePath) {
  if (!fsSync.existsSync(filePath)) return null
  return JSON.parse(fsSync.readFileSync(filePath, 'utf8'))
}

function normalizeHandle(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/^@+/, '').toLowerCase() : ''
}

function computeReconcilePlan(botsDoc, parkedDoc, nextDisabledPlatforms, nowIso) {
  const disabledSet = new Set(nextDisabledPlatforms)
  const existingBots = Array.isArray(botsDoc?.bots) ? botsDoc.bots : []
  const prevParked =
    parkedDoc && typeof parkedDoc.bots === 'object' && !Array.isArray(parkedDoc.bots)
      ? { ...parkedDoc.bots }
      : {}

  const nextBots = []
  const parkedHandles = []
  const liveHandles = new Set()

  for (const bot of existingBots) {
    const handle = bot && typeof bot === 'object' ? normalizeHandle(bot.handle) : ''
    const platform = HANDLE_TO_PLATFORM[handle]
    const canonicalHandle = platform ? PLATFORM_TO_HANDLE[platform] : ''
    if (
      bot &&
      typeof bot === 'object' &&
      bot.role !== 'primary' &&
      platform &&
      handle === canonicalHandle &&
      disabledSet.has(platform)
    ) {
      prevParked[canonicalHandle] = {
        platform,
        parkedAt: nowIso,
        reason: 'disabledPlatforms',
        record: { ...bot }
      }
      parkedHandles.push(canonicalHandle)
      continue
    }
    nextBots.push(bot)
    if (handle) liveHandles.add(handle)
  }

  const restoredHandles = []
  let parkedDirty = parkedHandles.length > 0
  for (const platform of ALL_PLATFORMS) {
    if (disabledSet.has(platform)) continue
    const handle = PLATFORM_TO_HANDLE[platform]
    const entry = prevParked[handle]
    if (!entry || !entry.record) continue
    if (!liveHandles.has(handle)) {
      nextBots.push({ ...entry.record })
      liveHandles.add(handle)
      restoredHandles.push(handle)
    }
    delete prevParked[handle]
    parkedDirty = true
  }

  const botsChanged = parkedHandles.length > 0 || restoredHandles.length > 0
  return {
    botsChanged,
    parkedDirty,
    parkedHandles,
    restoredHandles,
    nextBotsDoc: botsDoc
      ? { ...botsDoc, version: (Number(botsDoc.version) || 0) + 1, bots: nextBots }
      : null,
    nextParkedDoc: {
      schemaVersion: 1,
      updatedAt: nowIso,
      bots: prevParked
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const workbenchDir = path.join(opts.workspace, '.workbench')
  const configPath = path.join(workbenchDir, 'config.json')
  const parkedPath = path.join(workbenchDir, 'parked-bots.json')

  const currentCfg = readJsonIfExists(configPath) ?? {}
  const currentDisabled = normalizePlatformList(currentCfg.disabledPlatforms ?? []).platforms
  const currentAutoOpen = currentCfg.autoOpenBotsOnStartup !== false
  const botsDoc = readJsonIfExists(opts.botsFile)
  const parkedDoc = readJsonIfExists(parkedPath)

  if (opts.mode === 'status') {
    const liveHandles = Array.isArray(botsDoc?.bots)
      ? botsDoc.bots.map((b) => normalizeHandle(b?.handle)).filter(Boolean)
      : []
    const parkedHandles = parkedDoc?.bots ? Object.keys(parkedDoc.bots) : []
    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: 'status',
          configPath,
          botsFile: opts.botsFile,
          parkedPath,
          disabledPlatforms: currentDisabled,
          enabledPlatforms: ALL_PLATFORMS.filter((p) => !currentDisabled.includes(p)),
          autoOpenBotsOnStartup: currentAutoOpen,
          liveBotHandles: liveHandles,
          parkedBotHandles: parkedHandles
        },
        null,
        2
      )
    )
    return
  }

  let nextDisabled = [...currentDisabled]
  if (opts.mode === 'disable') {
    nextDisabled = normalizePlatformList([...currentDisabled, ...opts.platforms]).platforms
  } else if (opts.mode === 'enable') {
    const toEnable = new Set(opts.platforms)
    nextDisabled = currentDisabled.filter((p) => !toEnable.has(p))
  } else if (opts.mode === 'set') {
    nextDisabled = [...opts.platforms]
  } else if (opts.mode === 'enable-all') {
    nextDisabled = []
  }

  const nextAutoOpen = opts.autoOpenBots !== null ? opts.autoOpenBots : currentAutoOpen
  const nowIso = new Date().toISOString()
  const configChanged =
    currentDisabled.join(',') !== nextDisabled.join(',') ||
    currentCfg.autoOpenBotsOnStartup !== nextAutoOpen ||
    !fsSync.existsSync(configPath)

  const plan = botsDoc
    ? computeReconcilePlan(botsDoc, parkedDoc, nextDisabled, nowIso)
    : {
        botsChanged: false,
        parkedDirty: false,
        parkedHandles: [],
        restoredHandles: [],
        nextBotsDoc: null,
        nextParkedDoc: null
      }

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    configPath,
    botsFile: opts.botsFile,
    parkedPath,
    disabledPlatforms: nextDisabled,
    enabledPlatforms: ALL_PLATFORMS.filter((p) => !nextDisabled.includes(p)),
    autoOpenBotsOnStartup: nextAutoOpen,
    configChanged,
    botsChanged: plan.botsChanged,
    parkedHandles: plan.parkedHandles,
    restoredHandles: plan.restoredHandles
  }

  if (opts.dryRun) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }

  if (configChanged) {
    const nextCfg = {
      ...currentCfg,
      disabledPlatforms: nextDisabled,
      autoOpenBotsOnStartup: nextAutoOpen
    }
    await atomicWriteJson0600(configPath, nextCfg)
  }

  if (botsDoc && (plan.botsChanged || plan.parkedDirty)) {
    if (plan.parkedHandles.length > 0) {
      await atomicWriteJson0600(parkedPath, plan.nextParkedDoc)
      await atomicWriteJson0600(opts.botsFile, plan.nextBotsDoc)
    } else {
      if (plan.botsChanged) {
        await atomicWriteJson0600(opts.botsFile, plan.nextBotsDoc)
      }
      if (plan.parkedDirty) {
        await atomicWriteJson0600(parkedPath, plan.nextParkedDoc)
      }
    }
  }

  console.log(JSON.stringify(summary, null, 2))
}

main().catch((err) => {
  console.error(`[set-device-platforms] ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})

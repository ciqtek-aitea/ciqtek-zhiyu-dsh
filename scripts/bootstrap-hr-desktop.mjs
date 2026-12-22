#!/usr/bin/env node
/**
 * Zero-config first-run bootstrap for 知遇 AI 招聘 Desktop（HR 安装即用）.
 *
 * Idempotently provisions a fresh or existing HR user's DSH desktop environment using ONLY
 * assets bundled inside `DeepSeek Harness.app/Contents/Resources/bundled-recruiting-suite/`
 * (zero network, zero git clone, zero Node.js install, zero manual path config):
 *  1. Installs/refreshes `@ciqtek/dsh-plugin-recruiting` (with embedded 4-platform CLI + presets)
 *     into `<dshHome>/profiles/desktop/.local-plugins/dsh-plugin-recruiting`, links
 *     `<dshHome>/profiles/desktop/node_modules/@ciqtek/dsh-plugin-recruiting` to that local dir,
 *     and installs `@kadaliao/dsh-bots` into `<dshHome>/profiles/desktop/node_modules/`.
 *  2. Registers `@ciqtek/dsh-plugin-recruiting` via `"file:./.local-plugins/dsh-plugin-recruiting"`
 *     (preventing DSH Plugin Market `pnpm` updates from hitting npm 404 and wiping `@kadaliao/dsh-bots`),
 *     ensures both plugins are in `<dshHome>/profiles/desktop/package.json` (`dsh.profile.bundles`),
 *     and configures `@kadaliao/dsh-bots` workdir in `cordis.patch.yml` (preserving all user config
 *     and NEVER touching `.credentials.yaml`).
 *  3. Seeds `~/.local/share/zhiyu-workbench/agent-workdir/AGENTS.md` (if absent).
 *  4. Seeds the 6 recruiting Bots (`@zp` primary dispatcher + `@zhilian`/`@liepin`/`@boss`/`@job51`/`@beisen`
 *     grouped under `team` = "知遇全流程招聘团队") + CLI manuals into `<dshHome>/cache/bots/bots.json`
 *     and losslessly merges `dispatcher: 'router'` + `teams.team` into `<dshHome>/cache/bots/settings.json`
 *     (never overwrites user edits or custom teams).
 *  5. Initializes `~/.local/share/zhiyu-workbench/.workbench/config.json` (and auto-heals stale paths)
 *     pointing to the bundled 4-platform CLI.
 *  6. Installs `~/.local/bin/zhiyu-update-cli` wrapper command for one-line CLI updates anytime.
 *
 * Usage:
 *   node bootstrap-hr-desktop.mjs --bundle-dir <dir> [--dsh-home ~/.dsh] [--profile desktop] [--home <dir>] [--node <node24>]
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const ALL_RECRUITING_PLATFORMS = ['liepin', 'boss', 'zhilian', '51job']
const PLATFORM_TO_BOT_HANDLE = {
  liepin: 'liepin',
  boss: 'boss',
  zhilian: 'zhilian',
  '51job': 'job51'
}

function normalizeDisabledPlatforms(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const present = new Set()
  for (const item of list) {
    if (typeof item !== 'string') continue
    const clean = item.trim().toLowerCase()
    if (ALL_RECRUITING_PLATFORMS.includes(clean)) present.add(clean)
  }
  return ALL_RECRUITING_PLATFORMS.filter((p) => present.has(p))
}

function parseArgs(argv) {
  const opts = {
    bundleDir: null,
    dshHome: null,
    profile: 'desktop',
    homeDir: os.homedir(),
    nodeBin: process.execPath,
    disabledPlatforms: null,
    workdirMode: 'default',
    force: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--bundle-dir' && argv[i + 1]) opts.bundleDir = argv[++i]
    else if (a === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i]
    else if (a === '--profile' && argv[i + 1]) opts.profile = argv[++i]
    else if (a === '--home' && argv[i + 1]) opts.homeDir = argv[++i]
    else if (a === '--node' && argv[i + 1]) opts.nodeBin = argv[++i]
    else if (a === '--workdir-mode' && argv[i + 1]) opts.workdirMode = String(argv[++i]).trim().toLowerCase()
    else if (a.startsWith('--workdir-mode=')) {
      opts.workdirMode = a.slice('--workdir-mode='.length).trim().toLowerCase()
    } else if (a === '--disabled-platforms' && argv[i + 1] !== undefined) {
      opts.disabledPlatforms = normalizeDisabledPlatforms(argv[++i])
    } else if (a.startsWith('--disabled-platforms=')) {
      opts.disabledPlatforms = normalizeDisabledPlatforms(a.slice('--disabled-platforms='.length))
    } else if (a === '--force') opts.force = true
  }
  if (opts.workdirMode === 'default' && process.env.ZHIYU_TCC_SAFE_WORKDIR === '1') {
    opts.workdirMode = 'tcc-safe'
  }
  if (opts.disabledPlatforms === null && typeof process.env.ZHIYU_DISABLED_PLATFORMS === 'string') {
    opts.disabledPlatforms = normalizeDisabledPlatforms(process.env.ZHIYU_DISABLED_PLATFORMS)
  }
  if (!opts.bundleDir) {
    throw new Error('Missing required --bundle-dir')
  }
  opts.bundleDir = path.resolve(opts.bundleDir)
  opts.homeDir = path.resolve(opts.homeDir)
  opts.dshHome = path.resolve(opts.dshHome || path.join(opts.homeDir, '.dsh'))
  return opts
}

function parseSkillMarkdown(rawText, fallbackName) {
  const src = String(rawText ?? '').replace(/^\uFEFF/, '')
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src)
  const meta = {}
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line)
      if (!kv) continue
      meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2')
    }
  }
  const body = (match ? src.slice(match[0].length) : src).trim()
  return {
    name: meta.name || fallbackName,
    description: meta.description || '',
    content: body
  }
}

function loadPresetSkills(presetsDir, skillDirs = []) {
  const loaded = []
  for (const dirName of skillDirs) {
    const filePath = path.join(presetsDir, 'skills', dirName, 'SKILL.md')
    if (!fsSync.existsSync(filePath)) continue
    const parsed = parseSkillMarkdown(fsSync.readFileSync(filePath, 'utf8'), dirName)
    loaded.push({
      id: `preset-${parsed.name}`,
      name: parsed.name,
      source: 'own',
      description: parsed.description,
      content: parsed.content,
      enabled: true
    })
  }
  return loaded
}

const PLUGIN_PACKAGE_NAME = '@ciqtek/dsh-plugin-recruiting'
const BOTS_PACKAGE_NAME = '@kadaliao/dsh-bots'
const LOCAL_PLUGIN_REL_DIR = path.join('.local-plugins', 'dsh-plugin-recruiting')
const LOCAL_PLUGIN_SPEC = 'file:./.local-plugins/dsh-plugin-recruiting'
const LOCAL_BOTS_REL_DIR = path.join('.local-plugins', 'dsh-bots')
const LOCAL_BOTS_SPEC = 'file:./.local-plugins/dsh-bots'
const LEGACY_BOTS_LOCK_ENTRY = '@kadaliao/dsh-bots@0.24.2'

async function copyPackageClean(srcDir, dstDir) {
  await fs.rm(dstDir, { recursive: true, force: true })
  await fs.mkdir(path.dirname(dstDir), { recursive: true })
  await fs.cp(srcDir, dstDir, { recursive: true, verbatimSymlinks: true, force: true })
}

async function linkPackageClean(targetDir, linkPath) {
  await fs.rm(linkPath, { recursive: true, force: true })
  await fs.mkdir(path.dirname(linkPath), { recursive: true })
  await fs.symlink(targetDir, linkPath, 'dir')
}

function isSymlinkTargeting(linkPath, targetDir) {
  try {
    const stat = fsSync.lstatSync(linkPath)
    if (!stat.isSymbolicLink()) return false
    return fsSync.realpathSync(linkPath) === fsSync.realpathSync(targetDir)
  } catch {
    return false
  }
}

function lockfileHasLegacyRegistryBots(profileDir) {
  const lockPath = path.join(profileDir, 'pnpm-lock.yaml')
  if (!fsSync.existsSync(lockPath)) return false
  try {
    return fsSync.readFileSync(lockPath, 'utf8').includes(LEGACY_BOTS_LOCK_ENTRY)
  } catch {
    return false
  }
}

function hasHoistedPnpmWorkspace(profileDir) {
  const wsPath = path.join(profileDir, 'pnpm-workspace.yaml')
  if (!fsSync.existsSync(wsPath)) return false
  try {
    const raw = fsSync.readFileSync(wsPath, 'utf8')
    if (!/^nodeLinker:\s*hoisted\s*$/m.test(raw)) return false
    if (!/^autoInstallPeers:\s*false\s*$/m.test(raw)) return false
    if (lockfileHasLegacyRegistryBots(profileDir) && !raw.includes(LEGACY_BOTS_LOCK_ENTRY)) {
      return false
    }
    return true
  } catch {
    return false
  }
}

async function ensureHoistedPnpmWorkspace(profileDir) {
  const wsPath = path.join(profileDir, 'pnpm-workspace.yaml')
  const needLegacyExclude = lockfileHasLegacyRegistryBots(profileDir)
  let raw = fsSync.existsSync(wsPath) ? await fs.readFile(wsPath, 'utf8') : ''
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
  if (next !== raw) {
    const tmpPath = `${wsPath}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(tmpPath, next, { encoding: 'utf8', mode: 0o600 })
    await fs.rename(tmpPath, wsPath)
    await fs.chmod(wsPath, 0o600).catch(() => undefined)
    return true
  }
  return false
}

function hasUpToDateProfileManifest(
  profileDir,
  { pinLocalBots = false, requireLocalZod = false } = {}
) {
  const pkgPath = path.join(profileDir, 'package.json')
  if (!fsSync.existsSync(pkgPath)) return false
  try {
    const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8'))
    if (pkg?.dependencies?.[PLUGIN_PACKAGE_NAME] !== LOCAL_PLUGIN_SPEC) {
      return false
    }
    if (pinLocalBots) {
      if (pkg?.dependencies?.[BOTS_PACKAGE_NAME] !== LOCAL_BOTS_SPEC) return false
      if (pkg?.dependenciesMeta?.[BOTS_PACKAGE_NAME]?.injected !== true) return false
      if (!fsSync.existsSync(path.join(profileDir, LOCAL_BOTS_REL_DIR, 'package.json'))) {
        return false
      }
      if (!hasHoistedPnpmWorkspace(profileDir)) return false
    }
    if (
      requireLocalZod &&
      !fsSync.existsSync(path.join(profileDir, LOCAL_PLUGIN_REL_DIR, 'node_modules', 'zod', 'package.json'))
    ) {
      return false
    }
    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    return bundles.includes(PLUGIN_PACKAGE_NAME) && bundles.includes(BOTS_PACKAGE_NAME)
  } catch {
    return false
  }
}

function readPackageVersion(pkgDir) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : null
  } catch {
    return null
  }
}

async function seedProfileManifest(
  profileDir,
  recruitingWorkdir,
  commissionWorkdir,
  bundledBotsVersion = null,
  { pinLocalBots = false } = {}
) {
  await fs.mkdir(profileDir, { recursive: true })
  const pkgPath = path.join(profileDir, 'package.json')
  let pkg = {
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@deepseek-ai/dsh-desktop-host'
        ]
      }
    }
  }
  if (fsSync.existsSync(pkgPath)) {
    try {
      pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
    } catch {
      // Keep default structure if corrupt
    }
  }
  pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  // Always pin the private recruiting plugin to the profile-local file: spec so DSH Plugin Market
  // `pnpm` updates never try to fetch `@ciqtek/dsh-plugin-recruiting@0.1.0` from npmjs.org (404).
  pkg.dependencies[PLUGIN_PACKAGE_NAME] = LOCAL_PLUGIN_SPEC
  if (pinLocalBots) {
    // Pin @kadaliao/dsh-bots to the profile-local file: dir + pnpm `injected: true` so:
    // 1. DSH PluginManager omits `update: 'registry'`, natively silencing Bots update banners/badges/buttons.
    // 2. pnpm materializes node_modules/@kadaliao/dsh-bots as a real directory (not a symlink), staying
    //    100% compatible with the startup guard's realpath + SHA-256 check across all deployed shells.
    pkg.dependencies[BOTS_PACKAGE_NAME] = LOCAL_BOTS_SPEC
    pkg.dependenciesMeta =
      pkg.dependenciesMeta && typeof pkg.dependenciesMeta === 'object' && !Array.isArray(pkg.dependenciesMeta)
        ? pkg.dependenciesMeta
        : {}
    const existingBotsMeta =
      pkg.dependenciesMeta[BOTS_PACKAGE_NAME] &&
      typeof pkg.dependenciesMeta[BOTS_PACKAGE_NAME] === 'object' &&
      !Array.isArray(pkg.dependenciesMeta[BOTS_PACKAGE_NAME])
        ? pkg.dependenciesMeta[BOTS_PACKAGE_NAME]
        : {}
    pkg.dependenciesMeta[BOTS_PACKAGE_NAME] = { ...existingBotsMeta, injected: true }
  } else if (!pkg.dependencies[BOTS_PACKAGE_NAME]) {
    pkg.dependencies[BOTS_PACKAGE_NAME] = bundledBotsVersion || '^0.24.2'
  }
  pkg.dsh = pkg.dsh && typeof pkg.dsh === 'object' ? pkg.dsh : {}
  pkg.dsh.profile = pkg.dsh.profile && typeof pkg.dsh.profile === 'object' ? pkg.dsh.profile : {}
  const bundles = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : []
  for (const required of [PLUGIN_PACKAGE_NAME, BOTS_PACKAGE_NAME]) {
    if (!bundles.includes(required)) {
      bundles.push(required)
    }
  }
  pkg.dsh.profile.bundles = bundles
  const tmpPkgPath = `${pkgPath}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmpPkgPath, `${JSON.stringify(pkg, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.rename(tmpPkgPath, pkgPath)
  await fs.chmod(pkgPath, 0o600).catch(() => undefined)
  if (pinLocalBots) {
    await ensureHoistedPnpmWorkspace(profileDir)
  }

  // Ensure cordis.patch.yml sets bots workdir + isolated sales-commission per-bot workdirs
  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  let patchRaw = fsSync.existsSync(patchPath) ? await fs.readFile(patchPath, 'utf8') : ''
  if (!patchRaw.includes('@kadaliao/dsh-bots')) {
    const botsEntry = [
      '- id: bots',
      '  name: "@kadaliao/dsh-bots"',
      '  config:',
      '    enabled: true',
      `    workdir: ${recruitingWorkdir}`,
      '    workdirs:',
      `      commission: ${commissionWorkdir}`,
      `      xs: ${commissionWorkdir}`,
      ''
    ].join('\n')
    const trimmed = patchRaw.trim()
    const nextPatch =
      !trimmed || trimmed === '[]' ? botsEntry : `${patchRaw.trimEnd()}\n${botsEntry}`
    await fs.writeFile(patchPath, nextPatch, { encoding: 'utf8', mode: 0o600 })
  } else if (commissionWorkdir && !patchRaw.includes(`commission: ${commissionWorkdir}`)) {
    const replaced = patchRaw.replace(
      /^(\s+)workdirs:\s*\{\s*\}\s*$/m,
      `$1workdirs:\n$1  commission: ${commissionWorkdir}\n$1  xs: ${commissionWorkdir}`
    )
    if (replaced !== patchRaw) {
      await fs.writeFile(patchPath, replaced, { encoding: 'utf8', mode: 0o600 })
    }
  }
}

const DEFAULT_RECRUITING_TEAM_ID = 'team'
const DEFAULT_RECRUITING_TEAM_META = {
  name: '知遇全流程招聘团队',
  tagline:
    '猎聘、BOSS直聘、智联招聘、前程无忧四平台专职寻聘 + 北森全流程推动（入库/转阶段/约面/Offer）团队，由 @zp 招聘总控统一调度。',
  color: '#24473c'
}

const FALLBACK_ALL_RECRUITING_TOOL_NAMES = [
  'recruit_liepin_whoami',
  'recruit_liepin_jobs',
  'recruit_liepin_quota',
  'recruit_liepin_recommend',
  'recruit_liepin_search',
  'recruit_liepin_resume',
  'recruit_liepin_attachments',
  'recruit_liepin_cursors',
  'recruit_round_save_review',
  'recruit_job_prompt_get',
  'recruit_workbench_import_resumes',
  'recruit_channel_accounts',
  'recruit_account_bot_provision',
  'recruit_channel_whoami',
  'recruit_channel_jobs',
  'recruit_channel_quota',
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_download',
  'recruit_channel_cursors',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_send',
  'recruit_channel_greet',
  'recruit_channel_mark_read',
  'recruit_channel_clear_dead_lock',
  'recruit_channel_handover_control',
  'recruit_ops_control',
  'recruit_local_ledger_summary',
  'recruit_local_candidate_lookup',
  'recruit_calibration_manage',
  'recruit_zhiyu_query',
  'recruit_cli_update',
  'recruit_beisen_list_actions',
  'recruit_beisen_describe',
  'recruit_beisen_call',
  'recruit_beisen_web_status',
  'recruit_beisen_web_search_screener',
  'recruit_beisen_web_screen_candidate',
  'recruit_beisen_offer_meta',
  'recruit_beisen_offer_list',
  'recruit_beisen_offer_draft',
  'recruit_beisen_offer_preview',
  'recruit_beisen_offer_action',
  'recruit_beisen_interview_summary',
  'recruit_beisen_phone_status',
  'recruit_beisen_phone_readback',
  'recruit_beisen_phone_call',
  'recruit_dingtalk_ask_hm',
  'recruit_job_prompt_save',
  'recruit_zhiyu_reviewers',
  'recruit_zhiyu_push',
  'recruit_calibration_list',
  'recruit_calibration_get'
]

function isCommissionBotRecord(bot) {
  if (!bot || typeof bot !== 'object') return false
  const handle = String(bot.handle ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
  if (handle === 'commission' || handle === 'xs') return true
  const skills = Array.isArray(bot.skills) ? bot.skills : []
  if (skills.some((s) => String(s?.name ?? '').trim() === 'sales-commission-ai-rules')) return true
  if (String(bot.name ?? '').includes('销售提成')) return true
  const persona = String(bot.persona ?? '')
  return persona.includes('sales-commission-ai-rules') || persona.includes('commission.ciqtek.com')
}

async function resolveRecruitingToolDenyList(installedPluginDir) {
  const candidates = [
    path.join(installedPluginDir, 'dist', 'host', 'services', 'commission-isolation.js')
  ]
  for (const modPath of candidates) {
    if (!fsSync.existsSync(modPath)) continue
    try {
      const mod = await import(modPath)
      if (Array.isArray(mod?.ALL_RECRUITING_TOOL_NAMES) && mod.ALL_RECRUITING_TOOL_NAMES.length > 0) {
        return mod.ALL_RECRUITING_TOOL_NAMES.map(String)
      }
    } catch {
      // fallback to static list
    }
  }
  return FALLBACK_ALL_RECRUITING_TOOL_NAMES
}

const DEFAULT_COMMISSION_BOT_MODEL = {
  provider: 'cas',
  model: 'glm-5.3',
  reasoningEffort: 'high'
}

function resolveCommissionBotModel(existingModel) {
  if (existingModel === null || existingModel === undefined) {
    return { ...DEFAULT_COMMISSION_BOT_MODEL }
  }
  if (typeof existingModel === 'object' && !Array.isArray(existingModel)) {
    const provider = typeof existingModel.provider === 'string' ? existingModel.provider.trim() : ''
    const model = typeof existingModel.model === 'string' ? existingModel.model.trim() : ''
    if (!provider || !model) {
      return { ...DEFAULT_COMMISSION_BOT_MODEL }
    }
    if (provider === 'cas' && model === 'glm-5.3-flash') {
      return {
        ...existingModel,
        provider: DEFAULT_COMMISSION_BOT_MODEL.provider,
        model: DEFAULT_COMMISSION_BOT_MODEL.model,
        reasoningEffort:
          typeof existingModel.reasoningEffort === 'string' && existingModel.reasoningEffort.trim()
            ? existingModel.reasoningEffort.trim()
            : DEFAULT_COMMISSION_BOT_MODEL.reasoningEffort
      }
    }
  }
  return existingModel
}

function mergeCommissionToolDeny(bot, allRecruitingTools, now) {
  const existingDeny = Array.isArray(bot.tools)
    ? []
    : Array.isArray(bot.tools?.deny)
      ? bot.tools.deny.map(String)
      : []
  const denySet = new Set(existingDeny)
  let missing = false
  for (const toolName of allRecruitingTools) {
    if (!denySet.has(toolName)) {
      denySet.add(toolName)
      missing = true
    }
  }
  const hasTeam = 'team' in bot && bot.team !== undefined && bot.team !== null
  const nextModel = resolveCommissionBotModel(bot.model)
  const modelChanged = JSON.stringify(bot.model ?? null) !== JSON.stringify(nextModel)
  if (!missing && !hasTeam && !modelChanged) return { bot, changed: false }
  const existingRouterAllow =
    !Array.isArray(bot.tools) && Array.isArray(bot.tools?.routerAllow)
      ? bot.tools.routerAllow.map(String)
      : []
  const copy = {
    ...bot,
    model: nextModel,
    tools: {
      deny: [...denySet],
      ...(existingRouterAllow.length > 0 ? { routerAllow: existingRouterAllow } : {})
    },
    updatedAt: now
  }
  delete copy.team
  return { bot: copy, changed: true }
}

async function writePrivateJsonAtomic(filePath, payload) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  await fs.chmod(tmpPath, 0o600).catch(() => undefined)
  await fs.rename(tmpPath, filePath)
}

async function ensureBotsSettingsTeam(dshHome, preset, now = Date.now()) {
  const cacheDir = path.join(dshHome, 'cache', 'bots')
  const settingsJsonPath = path.join(cacheDir, 'settings.json')
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

  let existing = {}
  let hadFile = false
  if (fsSync.existsSync(settingsJsonPath)) {
    hadFile = true
    try {
      const parsed = JSON.parse(await fs.readFile(settingsJsonPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed
      }
    } catch {
      existing = {}
    }
  }

  const next = { ...existing }
  if (!next.dispatcher || next.dispatcher === 'default') {
    next.dispatcher = 'router'
  }

  const existingTeams =
    existing.teams && typeof existing.teams === 'object' && !Array.isArray(existing.teams)
      ? existing.teams
      : {}
  const prevTeam =
    existingTeams[DEFAULT_RECRUITING_TEAM_ID] &&
    typeof existingTeams[DEFAULT_RECRUITING_TEAM_ID] === 'object' &&
    !Array.isArray(existingTeams[DEFAULT_RECRUITING_TEAM_ID])
      ? existingTeams[DEFAULT_RECRUITING_TEAM_ID]
      : {}

  const nextTeam = {
    ...prevTeam,
    name: preset?.team?.name || DEFAULT_RECRUITING_TEAM_META.name,
    tagline: preset?.team?.description || DEFAULT_RECRUITING_TEAM_META.tagline,
    color: preset?.team?.color || DEFAULT_RECRUITING_TEAM_META.color,
    custom: true,
    at: typeof prevTeam.at === 'number' && Number.isFinite(prevTeam.at) ? prevTeam.at : now
  }

  next.teams = {
    ...existingTeams,
    [DEFAULT_RECRUITING_TEAM_ID]: nextTeam
  }

  if (!hadFile || JSON.stringify(existing) !== JSON.stringify(next)) {
    await writePrivateJsonAtomic(settingsJsonPath, next)
    return true
  }
  return false
}

async function seedBotsStoreIfAbsent(
  dshHome,
  presetsDir,
  allRecruitingTools = FALLBACK_ALL_RECRUITING_TOOL_NAMES,
  options = {}
) {
  const botsTeamPath = path.join(presetsDir, 'bots-team.json')
  if (!fsSync.existsSync(botsTeamPath)) return false
  const cacheDir = path.join(dshHome, 'cache', 'bots')
  const botsJsonPath = path.join(cacheDir, 'bots.json')
  const workbenchDir = options.workbenchDir || null
  const parkedBotsPath = workbenchDir ? path.join(workbenchDir, 'parked-bots.json') : null
  const disabledPlatforms = normalizeDisabledPlatforms(options.disabledPlatforms)
  const disabledHandleToPlatform = new Map(
    disabledPlatforms.map((p) => [PLATFORM_TO_BOT_HANDLE[p], p])
  )
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })

  let existingData = null
  if (fsSync.existsSync(botsJsonPath)) {
    try {
      existingData = JSON.parse(await fs.readFile(botsJsonPath, 'utf8'))
    } catch {
      existingData = null
    }
  }

  let parkedDoc = { schemaVersion: 1, updatedAt: new Date(0).toISOString(), bots: {} }
  if (parkedBotsPath && fsSync.existsSync(parkedBotsPath)) {
    try {
      const parsed = JSON.parse(await fs.readFile(parkedBotsPath, 'utf8'))
      if (parsed && typeof parsed.bots === 'object' && !Array.isArray(parsed.bots)) {
        parkedDoc = {
          schemaVersion: 1,
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
          bots: { ...parsed.bots }
        }
      }
    } catch {
      // Ignore corrupt parked-bots.json
    }
  }

  const preset = JSON.parse(await fs.readFile(botsTeamPath, 'utf8'))
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const primaryHandle = preset.primary?.handle || 'zp'
  const specialistHandles = new Set((preset.specialists ?? []).map((sp) => sp.handle))
  const existingBots = Array.isArray(existingData?.bots) ? existingData.bots : []

  // Always ensure settings.json losslessly has dispatcher: 'router' and teams.team
  await ensureBotsSettingsTeam(dshHome, preset, now)

  // If user already has @zp or recruiting bots configured, preserve their edits untouched,
  // normalize missing team grouping / primary role invariants, and respect disabledPlatforms.
  if (existingBots.some((b) => b?.handle === primaryHandle || b?.handle === 'liepin')) {
    let changed = false
    let parkedDirty = false
    const normalizedBots = []
    for (const bot of existingBots) {
      if (!bot || typeof bot !== 'object') {
        normalizedBots.push(bot)
        continue
      }
      if (bot.handle === primaryHandle) {
        if (bot.role === 'primary' && !('team' in bot)) {
          normalizedBots.push(bot)
        } else {
          changed = true
          const copy = { ...bot, role: 'primary', updatedAt: now }
          delete copy.team
          normalizedBots.push(copy)
        }
        continue
      }
      if (bot.role !== 'primary' && disabledHandleToPlatform.has(bot.handle)) {
        if (parkedBotsPath) {
          parkedDoc.bots[bot.handle] = {
            platform: disabledHandleToPlatform.get(bot.handle),
            parkedAt: nowIso,
            reason: 'disabledPlatforms',
            record: { ...bot }
          }
          parkedDirty = true
        }
        changed = true
        continue
      }
      if (specialistHandles.has(bot.handle)) {
        const hasExplicitTeam = typeof bot.team === 'string' && bot.team.trim().length > 0
        if (bot.role === 'bot' && hasExplicitTeam) {
          normalizedBots.push(bot)
        } else {
          changed = true
          normalizedBots.push({
            ...bot,
            role: 'bot',
            team: hasExplicitTeam ? bot.team.trim() : DEFAULT_RECRUITING_TEAM_ID,
            updatedAt: now
          })
        }
        continue
      }
      if (isCommissionBotRecord(bot)) {
        const res = mergeCommissionToolDeny(bot, allRecruitingTools, now)
        if (res.changed) changed = true
        normalizedBots.push(res.bot)
        continue
      }
      normalizedBots.push(bot)
    }
    if (parkedDirty && parkedBotsPath) {
      await writePrivateJsonAtomic(parkedBotsPath, {
        schemaVersion: 1,
        updatedAt: nowIso,
        bots: parkedDoc.bots
      })
    }
    if (changed) {
      const nextDoc = {
        ...existingData,
        version: (Number(existingData?.version) || 0) + 1,
        bots: normalizedBots
      }
      await writePrivateJsonAtomic(botsJsonPath, nextDoc)
      return true
    }
    return false
  }

  const allSeededSpecialists = preset.specialists.map((sp) => ({
    id: `bot-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    name: sp.name,
    handle: sp.handle,
    role: 'bot',
    team: DEFAULT_RECRUITING_TEAM_ID,
    avatar: { kind: 'initials', color: sp.color },
    bio: sp.bio,
    persona: sp.skipCommonRules ? sp.specificRules : `${sp.specificRules}\n\n${preset.commonRules}`,
    skills: loadPresetSkills(presetsDir, sp.skillDirs ?? []),
    connections: [],
    apps: [],
    tools: [],
    model: null,
    sessionId: null,
    createdAt: now,
    updatedAt: now,
    createdBy: 'system',
    autoApprove: true
  }))

  const activeSpecialists = []
  let parkedDirty = false
  for (const spBot of allSeededSpecialists) {
    if (disabledHandleToPlatform.has(spBot.handle)) {
      if (parkedBotsPath) {
        parkedDoc.bots[spBot.handle] = {
          platform: disabledHandleToPlatform.get(spBot.handle),
          parkedAt: nowIso,
          reason: 'disabledPlatforms',
          record: spBot
        }
        parkedDirty = true
      }
    } else {
      activeSpecialists.push(spBot)
    }
  }

  if (parkedDirty && parkedBotsPath) {
    await writePrivateJsonAtomic(parkedBotsPath, {
      schemaVersion: 1,
      updatedAt: nowIso,
      bots: parkedDoc.bots
    })
  }

  const seededBots = [
    {
      id: `bot-${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      name: preset.primary.name,
      handle: preset.primary.handle,
      role: 'primary',
      avatar: { kind: 'initials', color: preset.primary.color },
      bio: preset.primary.bio,
      persona: preset.primary.persona,
      skills: loadPresetSkills(presetsDir, preset.primary.skillDirs ?? []),
      connections: [],
      apps: [],
      tools: [],
      model: null,
      sessionId: null,
      createdAt: now,
      updatedAt: now,
      createdBy: 'system',
      autoApprove: true
    },
    ...activeSpecialists
  ]

  const mergedBots = [...seededBots, ...existingBots.filter((b) => b?.role !== 'primary')]
  const nextDoc = {
    version: (Number(existingData?.version) || 0) + 1,
    bots: mergedBots
  }
  await writePrivateJsonAtomic(botsJsonPath, nextDoc)
  const seededMarker = path.join(cacheDir, 'seeded')
  if (!fsSync.existsSync(seededMarker)) {
    await fs.writeFile(seededMarker, String(now), 'utf8')
  }
  return true
}

async function seedWorkbenchConfig(homeDir, bundledCliDir, explicitDisabledPlatforms = null) {
  const hrWorkspace = path.join(homeDir, '.local', 'share', 'zhiyu-workbench')
  const workbenchDir = path.join(hrWorkspace, '.workbench')
  const cfgPath = path.join(workbenchDir, 'config.json')
  await fs.mkdir(workbenchDir, { recursive: true, mode: 0o700 })

  const hasAll4 = (dir) =>
    Boolean(dir) &&
    ['liepin', 'boss', 'zhilian', '51job'].every((p) =>
      fsSync.existsSync(path.join(dir, 'packages', p, 'bin', `recruit-${p}.mjs`))
    )

  if (fsSync.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(await fs.readFile(cfgPath, 'utf8'))
      const effectiveDisabled = normalizeDisabledPlatforms(
        Array.isArray(cfg.disabledPlatforms)
          ? cfg.disabledPlatforms
          : explicitDisabledPlatforms ?? []
      )
      if (hasAll4(cfg.recruitingSkillsPath)) {
        return { changed: false, workbenchDir, disabledPlatforms: effectiveDisabled }
      }
      // Preserve existing disabledPlatforms & autoOpenBotsOnStartup untouched on upgrade
      cfg.recruitingSkillsPath = bundledCliDir
      await fs.writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600
      })
      return { changed: true, workbenchDir, disabledPlatforms: effectiveDisabled }
    } catch {
      throw new Error('WORKSPACE_CONFIG_UNREADABLE 请核对已有工作区设置，未覆盖原文件。')
    }
  }

  const disabledPlatforms = normalizeDisabledPlatforms(explicitDisabledPlatforms ?? [])
  const initialCfg = {
    zhiyuOrigin: process.env.ZHIYU_ORIGIN || 'https://zhiyu.ciqtek.com',
    hrWorkspace,
    recruitingSkillsPath: bundledCliDir,
    nodeBinaryPath: '',
    attachmentPolicy: 'original-attachment-only',
    theme: 'system',
    defaultCandidateLimit: 10,
    deviceId: `dsh-wb-${randomUUID()}`,
    deviceName: os.hostname() || 'mac-dsh-workbench',
    liepinSessionPath: path.join(
      homeDir,
      '.local',
      'share',
      'recruiting-skills',
      'sessions',
      'liepin.json'
    ),
    disabledPlatforms,
    autoOpenBotsOnStartup: true
  }
  await fs.writeFile(cfgPath, `${JSON.stringify(initialCfg, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  })
  return { changed: true, workbenchDir, disabledPlatforms }
}

async function seedAgentsMd(recruitingWorkdir, presetsDir, bundledCliDir) {
  const dstPath = path.join(recruitingWorkdir, 'AGENTS.md')
  if (fsSync.existsSync(dstPath)) return false
  const templatePath = path.join(presetsDir, 'zhiyu-recruiting', 'AGENTS.md')
  if (!fsSync.existsSync(templatePath)) return false
  await fs.mkdir(recruitingWorkdir, { recursive: true, mode: 0o700 })
  const raw = await fs.readFile(templatePath, 'utf8')
  const rendered = raw.replace(/\$\{RECRUITING_SKILLS_DIR\}/g, bundledCliDir)
  await fs.writeFile(dstPath, rendered, 'utf8')
  return true
}

async function seedCommissionWorkspace(commissionWorkdir, presetsDir) {
  await fs.mkdir(commissionWorkdir, { recursive: true })
  for (const sub of ['exports', 'drafts', 'reports', 'ledgers']) {
    await fs.mkdir(path.join(commissionWorkdir, sub), { recursive: true })
  }
  const dstPath = path.join(commissionWorkdir, 'AGENTS.md')
  if (fsSync.existsSync(dstPath)) return false
  const templatePath = path.join(presetsDir, 'sales-commission', 'AGENTS.md')
  if (!fsSync.existsSync(templatePath)) return false
  await fs.copyFile(templatePath, dstPath)
  return true
}

async function installBundledCommissionUvIfPresent(bundleDir, homeDir) {
  const srcUv = path.join(bundleDir, 'commission-runtime', 'uv')
  if (!fsSync.existsSync(srcUv)) return false
  const dstDir = path.join(homeDir, '.local', 'share', 'zhiyu-commission', 'bin')
  await fs.mkdir(dstDir, { recursive: true })
  const dstUv = path.join(dstDir, 'uv')
  await fs.copyFile(srcUv, dstUv)
  await fs.chmod(dstUv, 0o755).catch(() => undefined)
  const localBinUv = path.join(homeDir, '.local', 'bin', 'uv')
  if (!fsSync.existsSync(localBinUv)) {
    await fs.mkdir(path.dirname(localBinUv), { recursive: true })
    await fs.symlink(dstUv, localBinUv).catch(() => undefined)
  }
  return true
}

async function installUpdateCliWrapper(homeDir, nodeBin, updateCliEntry) {
  const localBinDir = path.join(homeDir, '.local', 'bin')
  await fs.mkdir(localBinDir, { recursive: true })
  const wrapperPath = path.join(localBinDir, 'zhiyu-update-cli')
  const script = `#!/usr/bin/env bash
set -euo pipefail
NODE_BIN="${nodeBin}"
if [[ ! -x "$NODE_BIN" ]]; then
  NODE_BIN="$(command -v node)"
fi
exec "$NODE_BIN" "${updateCliEntry}" "$@"
`
  await fs.writeFile(wrapperPath, script, { encoding: 'utf8', mode: 0o755 })
  await fs.chmod(wrapperPath, 0o755).catch(() => undefined)
  return wrapperPath
}

// Limit a Bots source update to the exact MIT 0.24.2 build reviewed with this desktop.
// A different version, local customization or a symlink needs a separate build review.
const ORIGINAL_BOTS = 'a81d1c75d223d47f6dd97798c80bc44bceafd4ec3f0b37948dca503190919c4e'
const GUARDED_BOTS = 'ef17e7814f1bc02d922847cea1b15e06e526d6ed8b58873a0704e6e16865131f'
function botsDigest(dir) {
  const entry = path.join(dir, 'index.js')
  if (readPackageVersion(dir) !== '0.24.2' || !fsSync.lstatSync(entry).isFile()) {
    throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  }
  return createHash('sha256').update(fsSync.readFileSync(entry)).digest('hex')
}

function checkBundle(bundleDir) {
  const bots = path.join(bundleDir, 'plugins/@kadaliao/dsh-bots')
  const plugin = path.join(bundleDir, 'plugins/@ciqtek/dsh-plugin-recruiting')
  if (botsDigest(bots) !== GUARDED_BOTS) throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
  for (const name of ['bin/desktop-startup.mjs', 'bin/schedule-rebind.mjs', 'dist/host/dsh-plugin.js', 'dist/client.js']) {
    const file = fsSync.lstatSync(path.join(plugin, name))
    if (!file.isFile() || !file.size) throw new Error('RECRUITING_SUITE_INCOMPLETE')
  }
  const hasEmbeddedZod =
    fsSync.existsSync(path.join(plugin, 'node_modules', 'zod', 'package.json')) &&
    fsSync.lstatSync(path.join(plugin, 'node_modules', 'zod', 'package.json')).isFile()
  const hasExtraZod =
    fsSync.existsSync(path.join(bundleDir, 'extra-node-modules', 'zod', 'package.json')) &&
    fsSync.lstatSync(path.join(bundleDir, 'extra-node-modules', 'zod', 'package.json')).isFile()
  if (!hasEmbeddedZod && !hasExtraZod) throw new Error('RECRUITING_SUITE_INCOMPLETE')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (process.argv.includes('--verify-package')) {
    const manifest = JSON.parse(await fs.readFile(path.join(opts.bundleDir, 'suite-manifest.json'), 'utf8'))
    if (!manifest.buildId || manifest.botsStartupGuard !== 1) throw new Error('RECRUITING_SUITE_INCOMPLETE')
    return checkBundle(opts.bundleDir)
  }
  const profileDir = path.join(opts.dshHome, 'profiles', opts.profile)
  // The packaged shell calls this before enabling the backend, including same-build restarts.
  const prepareOnly = process.argv.includes('--prepare-only')
  const desktopStart = (process.argv.includes('--desktop-start') || prepareOnly) && process.platform === 'darwin'
  if (prepareOnly && !desktopStart) throw new Error('OFFLINE_PREPARE_MACOS_ONLY')
  const assertOffline = () => {
    const listing = execFileSync('ps', ['-axo', 'command='], { encoding: 'utf8', timeout: 2000, maxBuffer: 4194304 })
    if (listing.split(/\r?\n/).some(line =>
      /(?:^|[\s/])(?:dsh-desktop-host(?:\/lib\/index\.js)?|ds-bot)(?:\s|$)/i.test(line) &&
      !/^\s*(?:grep|rg|pgrep)\b/.test(line))) {
      throw new Error('DSH_PROFILE_CONTENTION_DETECTED 请确认旧实例的任务已结束后正常退出旧实例。')
    }
  }
  if (desktopStart) assertOffline()
  // The DMG ships the guard inside the plugin's bin directory. Source checkouts use the same module.
  const guard = new URL('./plugins/@ciqtek/dsh-plugin-recruiting/bin/desktop-startup.mjs', import.meta.url)
  const { inspectStartup, privateWorkspace } = await import(fsSync.existsSync(guard)
    ? guard.href : '../packages/dsh-plugin-recruiting/bin/desktop-startup.mjs')
  const checked = await inspectStartup({
    home: opts.homeDir, profileDir,
    hrWorkspace: path.join(opts.homeDir, '.local', 'share', 'zhiyu-workbench')
  })
  if (!prepareOnly) await install(opts, profileDir, checked, privateWorkspace)
  if (desktopStart) {
    const { rebindOfflineSchedules } = await import(fsSync.existsSync(guard)
      ? new URL('schedule-rebind.mjs', guard).href : '../packages/dsh-plugin-recruiting/bin/schedule-rebind.mjs')
    assertOffline()
    const result = rebindOfflineSchedules({ dshHome: opts.dshHome, home: opts.homeDir, assertOffline })
    if (prepareOnly) console.log(`离线检查完成，更新 ${result.changed.length} 条会话绑定，未启动应用或执行任务。`)
  }
}

async function install(opts, profileDir, checked, privateWorkspace) {
  const nodeModulesDir = path.join(profileDir, 'node_modules')
  const bundleManifestPath = path.join(opts.bundleDir, 'suite-manifest.json')
  const stampPath = path.join(profileDir, '.zhiyu-suite-bootstrap.json')

  let bundleStamp = 'dev'
  let guardedBots = false
  if (fsSync.existsSync(bundleManifestPath)) {
    try {
      const m = JSON.parse(await fs.readFile(bundleManifestPath, 'utf8'))
      guardedBots = m.botsStartupGuard === 1
      bundleStamp = `${m.suiteVersion || '0.1.0'}:${m.buildId || m.builtAt || '1'}`
    } catch {
      bundleStamp = 'dev'
    }
  }

  const localPluginDir = path.join(profileDir, LOCAL_PLUGIN_REL_DIR)
  const localBotsDir = path.join(profileDir, LOCAL_BOTS_REL_DIR)
  const installedPluginDir = path.join(nodeModulesDir, '@ciqtek', 'dsh-plugin-recruiting')
  const installedBotsDir = path.join(nodeModulesDir, '@kadaliao', 'dsh-bots')
  const installedCliDir = path.join(localPluginDir, 'vendor', 'recruiting-skills')

  const srcBotsDir = path.join(opts.bundleDir, 'plugins', '@kadaliao', 'dsh-bots')
  const srcExtraDepsDir = path.join(opts.bundleDir, 'extra-node-modules')
  const bundledPlugin = path.join(opts.bundleDir, 'plugins', '@ciqtek', 'dsh-plugin-recruiting')
  const hasBundledBots = fsSync.existsSync(path.join(srcBotsDir, 'package.json'))
  const hasBundledZod =
    fsSync.existsSync(path.join(bundledPlugin, 'node_modules', 'zod', 'package.json')) ||
    fsSync.existsSync(path.join(srcExtraDepsDir, 'zod', 'package.json'))
  let updateBots = false
  if (guardedBots) {
    if (!process.argv.includes('--desktop-start')) throw new Error('请使用新版桌面启动入口，避免在运行中替换组件。')
    checkBundle(opts.bundleDir)
    if (fsSync.existsSync(installedBotsDir)) {
      if (fsSync.realpathSync(installedBotsDir) !== path.join(fsSync.realpathSync(profileDir), 'node_modules/@kadaliao/dsh-bots')) {
        throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
      }
      const digest = botsDigest(installedBotsDir)
      if (digest !== ORIGINAL_BOTS && digest !== GUARDED_BOTS) throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
      updateBots = digest === ORIGINAL_BOTS
    }
    if (fsSync.existsSync(localBotsDir)) {
      if (fsSync.realpathSync(localBotsDir) !== path.join(fsSync.realpathSync(profileDir), LOCAL_BOTS_REL_DIR)) {
        throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
      }
      if (botsDigest(localBotsDir) !== GUARDED_BOTS) throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
    }
  }

  // A matching build label does not prove that all runtime modules survived a partial copy.
  const modules = ['desktop-startup.mjs', 'schedule-rebind.mjs']
  const complete = dir => modules.every(name => {
    const file = path.join(dir, 'bin', name)
    return fsSync.existsSync(file) && fsSync.lstatSync(file).isFile() && fsSync.statSync(file).size > 0 &&
      (dir === bundledPlugin || fsSync.readFileSync(file).equals(fsSync.readFileSync(path.join(bundledPlugin, 'bin', name))))
  })
  if (process.argv.includes('--desktop-start') && !complete(bundledPlugin)) {
    throw new Error('RECRUITING_SUITE_INCOMPLETE')
  }

  const pinLocalBots = hasBundledBots || fsSync.existsSync(path.join(localBotsDir, 'package.json'))

  // Fast path: if already bootstrapped for this exact bundle build AND local plugin layout + manifest are up to date, skip heavy copy (< 5ms)
  if (
    !opts.force && !updateBots &&
    (!guardedBots || fsSync.existsSync(installedBotsDir)) &&
    (!complete(bundledPlugin) || complete(localPluginDir)) &&
    fsSync.existsSync(stampPath) &&
    fsSync.existsSync(path.join(localPluginDir, 'dist', 'client.js')) &&
    fsSync.existsSync(path.join(installedCliDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs')) &&
    isSymlinkTargeting(installedPluginDir, localPluginDir) &&
    checked.configured &&
    hasUpToDateProfileManifest(profileDir, { pinLocalBots, requireLocalZod: hasBundledZod })
  ) {
    try {
      const prev = JSON.parse(await fs.readFile(stampPath, 'utf8'))
      if (prev.bundleStamp === bundleStamp) {
        return
      }
    } catch {
      // Re-run bootstrap if stamp unreadable
    }
  }

  const srcPluginDir = bundledPlugin

  if (!fsSync.existsSync(srcPluginDir)) {
    throw new Error(`Bundled plugin missing: ${srcPluginDir}`)
  }

  // Place the physical plugin inside `<profileDir>/.local-plugins/dsh-plugin-recruiting` with embedded
  // `node_modules/zod` so Node ESM resolves `zod` directly from the plugin realpath and stays 100%
  // immune to `pnpm` pruning top-level `node_modules/zod`, then symlink
  // `node_modules/@ciqtek/dsh-plugin-recruiting` -> `<profileDir>/.local-plugins/dsh-plugin-recruiting`.
  await copyPackageClean(srcPluginDir, localPluginDir)
  if (complete(bundledPlugin) && !complete(localPluginDir)) throw new Error('RECRUITING_SUITE_INCOMPLETE')
  await linkPackageClean(localPluginDir, installedPluginDir)

  // Ensure embedded `zod` inside `<localPluginDir>/node_modules/zod` even when sourced from extra-node-modules
  const localPluginZodDir = path.join(localPluginDir, 'node_modules', 'zod')
  if (!fsSync.existsSync(path.join(localPluginZodDir, 'package.json'))) {
    const fallbackZodSrc = fsSync.existsSync(path.join(srcExtraDepsDir, 'zod', 'package.json'))
      ? path.join(srcExtraDepsDir, 'zod')
      : fsSync.existsSync(path.join(nodeModulesDir, 'zod', 'package.json'))
        ? path.join(nodeModulesDir, 'zod')
        : null
    if (fallbackZodSrc) {
      await copyPackageClean(fallbackZodSrc, localPluginZodDir)
    }
  }

  // Install @kadaliao/dsh-bots as a physical directory in node_modules (required by realpath guard)
  if (hasBundledBots && !fsSync.existsSync(path.join(installedBotsDir, 'package.json'))) {
    await copyPackageClean(srcBotsDir, installedBotsDir)
  }

  if (updateBots) {
    const entry = path.join(installedBotsDir, 'index.js')
    const tmp = entry + '.' + randomUUID()
    await fs.copyFile(path.join(srcBotsDir, 'index.js'), tmp, fsSync.constants.COPYFILE_EXCL)
    try {
      if (botsDigest(installedBotsDir) !== ORIGINAL_BOTS) throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
      await fs.copyFile(entry, entry + '.before-558-' + randomUUID(), fsSync.constants.COPYFILE_EXCL)
      await fs.rename(tmp, entry)
    } finally {
      await fs.rm(tmp, { force: true })
    }
  }

  // Mirror verified @kadaliao/dsh-bots into `<profileDir>/.local-plugins/dsh-bots` for local `file:` pinning
  if (hasBundledBots && !fsSync.existsSync(path.join(localBotsDir, 'package.json'))) {
    await copyPackageClean(srcBotsDir, localBotsDir)
    if (guardedBots && botsDigest(localBotsDir) !== GUARDED_BOTS) {
      throw new Error('INCOMPATIBLE_BOTS_PACKAGE')
    }
  }

  // Copy any missing top-level runtime deps (e.g. zod, lucide-react) required by the plugins
  if (fsSync.existsSync(srcExtraDepsDir)) {
    const depEntries = await fs.readdir(srcExtraDepsDir, { withFileTypes: true })
    for (const entry of depEntries) {
      const dst = path.join(nodeModulesDir, entry.name)
      if (!fsSync.existsSync(dst)) {
        await fs.cp(path.join(srcExtraDepsDir, entry.name), dst, {
          recursive: true,
          verbatimSymlinks: true,
          force: true
        })
      }
    }
  }

  // Both legacy flags and the default now select the private path on fresh installs.
  const recruitingWorkdir = checked.directory
  const commissionWorkdir = path.join(opts.homeDir, 'Documents', 'deepseek-harness', 'sales-commission')
  const bundledBotsVersion = fsSync.existsSync(srcBotsDir) ? readPackageVersion(srcBotsDir) : null
  await seedProfileManifest(profileDir, recruitingWorkdir, commissionWorkdir, bundledBotsVersion, {
    pinLocalBots
  })

  const presetsDir = path.join(localPluginDir, 'vendor', 'presets')
  const allRecruitingTools = await resolveRecruitingToolDenyList(localPluginDir)
  const wbCfgRes = await seedWorkbenchConfig(opts.homeDir, installedCliDir, opts.disabledPlatforms)
  await seedBotsStoreIfAbsent(opts.dshHome, presetsDir, allRecruitingTools, {
    workbenchDir: wbCfgRes.workbenchDir,
    disabledPlatforms: wbCfgRes.disabledPlatforms
  })
  if (recruitingWorkdir === privateWorkspace(opts.homeDir)) {
    await fs.mkdir(recruitingWorkdir, { recursive: true, mode: 0o700 })
    await seedAgentsMd(recruitingWorkdir, presetsDir, installedCliDir)
  }
  // @xs keeps its existing directory. On macOS commission-runtime prepares it on explicit use.
  if (process.platform !== 'darwin' && !checked.configured) {
    await seedCommissionWorkspace(commissionWorkdir, presetsDir)
  }
  await installBundledCommissionUvIfPresent(opts.bundleDir, opts.homeDir)
  await installUpdateCliWrapper(
    opts.homeDir,
    opts.nodeBin,
    path.join(localPluginDir, 'bin', 'zhiyu-update-cli.mjs')
  )

  await fs.writeFile(
    stampPath,
    `${JSON.stringify({ bundleStamp, bootstrappedAt: new Date().toISOString() }, null, 2)}\n`,
    'utf8'
  )
}

main().catch((err) => {
  if (/WORKSPACE_PERMISSION_REQUIRED_|WORKSPACE_ACCESS_TIMEOUT|EPERM|EACCES/.test(err.message)) {
    console.error('请在系统设置 → 隐私与安全性 → 文件与文件夹中允许当前应用访问对应目录，确认后重试。')
  }
  console.error(`[bootstrap-hr-desktop] ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
})

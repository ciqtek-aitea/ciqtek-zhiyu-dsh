import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CommissionRuntimeManager,
  DEFAULT_COMMISSION_BOT_MODEL,
  apply as applyRecruitingPlugin,
  buildCommissionIsolationSystemPrompt,
  ensureCommissionRuntimeProcessPath,
  getDefaultCommissionVenvBinDir,
  getDefaultCommissionVenvPythonPath,
  mergeCommissionRuntimePath,
  resolveCommissionBotModel,
  resolveCommissionRuntimePathEntries,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'
import { DEFAULT_DEDICATED_BOT_MODEL } from '../src/host/services/account-bot-service.js'
import {
  buildDingTalkGuideMarkdown,
  buildGuideViewModel,
  collectGuideVisibleStrings,
  createFallbackGuideReadiness,
  FORBIDDEN_JARGON_RE,
  FORBIDDEN_SECRET_OR_PATH_RE,
  GROUP_B_FORBIDDEN_RE,
  searchGuideContent
} from '../src/client/lib/user-guide-content.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../..')
const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeExecutable(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o755 })
  await fs.chmod(filePath, 0o755)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #418: @xs runtime PATH, fixed venv warmup, glm-5.3 upgrade & HR quick-start guide', () => {
  it('1. resolves uv, fixed venv Python, and standalone DSH node under stripped PATH=/usr/bin:/bin (including Electron .app execPath)', async () => {
    const root = await makeTempDir('item418-path-')
    const fakeHome = path.join(root, 'home')
    const fakeDshHome = path.join(fakeHome, '.dsh')
    const fakeAppMacOs = path.join(root, 'CustomApp', 'DeepSeek Harness.app', 'Contents', 'MacOS')
    const fakeAppExec = path.join(fakeAppMacOs, 'DeepSeek Harness')
    const fakeAppNodeDir = path.join(
      root,
      'CustomApp',
      'DeepSeek Harness.app',
      'Contents',
      'Resources',
      'runtime',
      'primary-runtime',
      'dependencies',
      'node',
      'bin'
    )
    const fakeVenvBin = getDefaultCommissionVenvBinDir(fakeHome, 'darwin')
    const fakeUvBin = path.join(fakeHome, '.local', 'share', 'zhiyu-commission', 'bin')

    await writeExecutable(fakeAppExec, '#!/bin/sh\necho electron\n')
    await writeExecutable(path.join(fakeAppNodeDir, 'node'), '#!/bin/sh\necho v24.22.3-standalone\n')
    await writeExecutable(path.join(fakeUvBin, 'uv'), '#!/bin/sh\necho uv-ok\n')
    await writeExecutable(path.join(fakeVenvBin, 'python3'), '#!/bin/sh\necho venv-py312\n')
    await writeExecutable(path.join(fakeVenvBin, 'python'), '#!/bin/sh\necho venv-py312\n')

    const entries = resolveCommissionRuntimePathEntries(fakeHome, fakeAppExec, {
      dshHome: fakeDshHome,
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' }
    })

    // Priority order: fixed venv bin -> commission uv bin -> ~/.local/bin -> standalone DSH node bin
    expect(entries[0]).toBe(fakeVenvBin)
    expect(entries[1]).toBe(fakeUvBin)
    expect(entries).toContain(fakeAppNodeDir)
    // Electron Contents/MacOS must NOT be added as a node directory
    expect(entries).not.toContain(fakeAppMacOs)
    // Deduplicated
    expect(new Set(entries).size).toBe(entries.length)

    // Real non-login `bash -c` (identical to `@deepseek-ai/dsh-bash-local`) starting from stripped PATH=/usr/bin:/bin
    const targetEnv: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' }
    const ensured = ensureCommissionRuntimeProcessPath({
      homeDir: fakeHome,
      dshHome: fakeDshHome,
      execPath: fakeAppExec,
      platform: 'darwin',
      targetEnv
    })
    expect(ensured.changed).toBe(true)

    const shellOut = execFileSync(
      '/bin/bash',
      ['-c', 'command -v uv && command -v python3 && command -v node'],
      {
        env: { PATH: targetEnv.PATH ?? '' },
        encoding: 'utf8'
      }
    )
      .trim()
      .split(/\r?\n/)

    expect(shellOut[0]).toBe(path.join(fakeUvBin, 'uv'))
    expect(shellOut[1]).toBe(path.join(fakeVenvBin, 'python3'))
    expect(shellOut[2]).toBe(path.join(fakeAppNodeDir, 'node'))

    // Idempotent second call produces changed=false
    const second = ensureCommissionRuntimeProcessPath({
      homeDir: fakeHome,
      dshHome: fakeDshHome,
      execPath: fakeAppExec,
      platform: 'darwin',
      targetEnv
    })
    expect(second.changed).toBe(false)

    // Cross-platform win32 safety check (no macOS /opt/homebrew or /Applications leakage)
    const winEntries = resolveCommissionRuntimePathEntries('C:\\Users\\demo', 'C:\\Node\\node.exe', {
      platform: 'win32',
      checkExists: (p) => p === 'C:\\Node\\node.exe',
      env: {}
    })
    expect(winEntries[0]).toBe('C:\\Users\\demo\\.local\\share\\zhiyu-commission\\venv\\Scripts')
    expect(winEntries).toContain('C:\\Node')
    expect(winEntries).not.toContain('/opt/homebrew/bin')

    // mergeCommissionRuntimePath prioritizes our entries ahead of existing segments and deduplicates
    const merged = mergeCommissionRuntimePath('/usr/bin:/bin:/opt/homebrew/bin', [
      fakeVenvBin,
      fakeUvBin,
      '/opt/homebrew/bin'
    ], ':')
    expect(merged.split(':').slice(0, 3)).toEqual([fakeVenvBin, fakeUvBin, '/opt/homebrew/bin'])
    expect(merged.split(':').filter((p) => p === '/opt/homebrew/bin')).toHaveLength(1)
  })

  it('2. plugin mount + tools/pre-execute self-heals PATH for @xs bash without affecting recruiting bots or weakening @xs 59/59 isolation', async () => {
    const root = await makeTempDir('item418-plugin-')
    const fakeHome = path.join(root, 'home')
    const fakeDshHome = path.join(fakeHome, '.dsh')
    const botsCacheDir = path.join(fakeDshHome, 'cache', 'bots')
    await fs.mkdir(botsCacheDir, { recursive: true })
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'bot-zp',
            handle: 'zp',
            name: '招聘总控',
            role: 'primary',
            sessionId: 'sess-zp-418'
          },
          {
            id: 'bot-xs',
            handle: 'xs',
            name: '销售提成专员',
            role: 'bot',
            sessionId: 'sess-xs-418',
            tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
          }
        ]
      })
    )

    const registeredTools: DshToolDefinition[] = []
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const eventListeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const cleanups: Array<() => void> = []

    const fakeCtx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.push(tool)
          return () => undefined
        },
        guard: (fn) => {
          guards.push(fn)
          return () => undefined
        }
      },
      effect: (cb) => {
        const dispose = cb()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return () => undefined
      },
      inject: () => undefined,
      on: (event, listener) => {
        const list = eventListeners.get(event) ?? []
        list.push(listener)
        eventListeners.set(event, list)
        return () => undefined
      }
    }

    const originalPath = process.env.PATH
    try {
      process.env.PATH = '/usr/bin:/bin'

      await applyRecruitingPlugin(fakeCtx, {
        hrWorkspace: path.join(root, 'wb'),
        liepinSessionPath: path.join(root, 'liepin.json'),
        skipStartupHydration: true,
        skipMobileBridge: true,
        cliExecutor: vi.fn(),
        commissionOptions: {
          homeDir: fakeHome,
          dshHome: fakeDshHome,
          execPath: process.execPath
        }
      })

      // Tool count stays strictly 59
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
      expect(registeredTools).toHaveLength(59)

      const expectedVenvBin = getDefaultCommissionVenvBinDir(fakeHome)
      const expectedUvBin = path.join(fakeHome, '.local', 'share', 'zhiyu-commission', 'bin')
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(expectedVenvBin)
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(expectedUvBin)
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(path.dirname(process.execPath))

      // Simulate PATH getting stripped again before `@xs` invokes native `bash`
      process.env.PATH = '/usr/bin:/bin'
      const preExec = eventListeners.get('tools/pre-execute')?.[0]
      expect(preExec).toBeTypeOf('function')

      const ac = new AbortController()
      const xsBashExec = {
        callId: 'call-xs-bash-1',
        name: 'bash',
        arguments: { command: 'uv --version && node -v' },
        signal: ac.signal,
        agent: { session: { id: 'sess-xs-418' } }
      } as unknown as DshToolExecution

      const decision = (await preExec!(xsBashExec, async () => ({
        kind: 'allow' as const
      }))) as DshPreToolDecision
      expect(decision.kind).toBe('allow')
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(expectedVenvBin)
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(expectedUvBin)
      expect((process.env.PATH ?? '').split(path.delimiter)).toContain(path.dirname(process.execPath))

      // Verify `@xs` 59/59 recruiting-tool hard isolation and cross-domain bot_send_message block remain 100% intact
      const guard = guards[0]
      expect(guard).toBeTypeOf('function')
      const xsRecruitDenied = guard!({
        callId: 'call-xs-rec-1',
        name: 'recruit_channel_search',
        arguments: { platform: 'boss', keyword: '工程师' },
        signal: ac.signal,
        agent: { session: { id: 'sess-xs-418' } }
      } as unknown as DshToolExecution) as { info?: { code?: string } } | undefined
      expect(xsRecruitDenied?.info?.code).toBe('COMMISSION_RECRUITING_TOOL_FORBIDDEN')

      const xsCrossDomainDenied = (await preExec!(
        {
          callId: 'call-xs-msg-1',
          name: 'bot_send_message',
          arguments: { to: '@zp', message: 'salary' },
          signal: ac.signal,
          agent: { session: { id: 'sess-xs-418' } }
        } as unknown as DshToolExecution,
        async () => ({ kind: 'allow' as const })
      )) as DshPreToolDecision
      expect(xsCrossDomainDenied.kind).toBe('deny')

      // Verify recruiting bot `@zp` calling a benign tool is completely unaffected
      const zpGuardRes = guard!({
        callId: 'call-zp-acc-1',
        name: 'recruit_channel_accounts',
        arguments: {},
        signal: ac.signal,
        agent: { session: { id: 'sess-zp-418' } }
      } as unknown as DshToolExecution)
      expect(zpGuardRes).toBeUndefined()
    } finally {
      for (const cleanup of cleanups) {
        try {
          cleanup()
        } catch {
          // ignore
        }
      }
      process.env.PATH = originalPath
    }
  })

  it('3. upgrades @xs default & synced model to cas/glm-5.3 while keeping recruiting specialists on cas/glm-5.3-flash and preserving 59/59 deny + sessionId', async () => {
    // 3a. Verify preset file and exported constants
    const presetRaw = await fs.readFile(path.join(repoRoot, 'presets', 'commission-bot.json'), 'utf8')
    const preset = JSON.parse(presetRaw) as {
      template: { model: { provider: string; model: string; reasoningEffort: string }; persona: string }
    }
    expect(preset.template.model).toEqual({
      provider: 'cas',
      model: 'glm-5.3',
      reasoningEffort: 'high'
    })
    expect(DEFAULT_COMMISSION_BOT_MODEL).toEqual({
      provider: 'cas',
      model: 'glm-5.3',
      reasoningEffort: 'high'
    })
    expect(DEFAULT_DEDICATED_BOT_MODEL).toEqual({
      provider: 'cas',
      model: 'glm-5.3-flash',
      reasoningEffort: 'high'
    })

    // 3b. Pure model resolver upgrades unset & cas/glm-5.3-flash -> cas/glm-5.3, preserves explicit custom model
    expect(resolveCommissionBotModel(null)).toEqual(DEFAULT_COMMISSION_BOT_MODEL)
    expect(
      resolveCommissionBotModel({ provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' })
    ).toEqual({ provider: 'cas', model: 'glm-5.3', reasoningEffort: 'high' })
    expect(
      resolveCommissionBotModel({ provider: 'deepseek-official', model: 'deepseek-reasoner' })
    ).toEqual({ provider: 'deepseek-official', model: 'deepseek-reasoner' })

    // 3c. CommissionRuntimeManager.ensureCommissionBot upgrades existing @xs flash -> glm-5.3 preserving sessionId & 59/59 deny
    const tmpHome = await makeTempDir('item418-model-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const botsCache = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(botsCache, { recursive: true })
    await fs.writeFile(
      path.join(botsCache, 'bots.json'),
      JSON.stringify({
        version: 2,
        bots: [
          {
            id: 'bot-xs-live',
            name: '销售提成专员',
            handle: 'xs',
            role: 'bot',
            model: { provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' },
            sessionId: 'sess-xs-preserved',
            skills: [],
            tools: { deny: ['recruit_liepin_whoami'] }
          }
        ]
      })
    )

    const mgr = new CommissionRuntimeManager({ homeDir: tmpHome, dshHome })
    const upgraded = await mgr.ensureCommissionBot()
    expect(upgraded.action).toBe('upgraded')
    expect(upgraded.deniedToolCount).toBe(59)
    const afterDoc = JSON.parse(await fs.readFile(path.join(botsCache, 'bots.json'), 'utf8')) as {
      bots: Array<{
        id: string
        sessionId: string
        model: { provider: string; model: string; reasoningEffort: string }
        tools: { deny: string[] }
      }>
    }
    const xsAfter = afterDoc.bots.find((b) => b.id === 'bot-xs-live')
    expect(xsAfter?.sessionId).toBe('sess-xs-preserved')
    expect(xsAfter?.model).toEqual({ provider: 'cas', model: 'glm-5.3', reasoningEffort: 'high' })
    expect(xsAfter?.tools.deny).toHaveLength(59)

    // 3d. Fresh creation also gets cas/glm-5.3
    const freshHome = await makeTempDir('item418-fresh-home-')
    const freshMgr = new CommissionRuntimeManager({ homeDir: freshHome })
    await freshMgr.ensureCommissionBot()
    const freshDoc = JSON.parse(
      await fs.readFile(path.join(freshHome, '.dsh', 'cache', 'bots', 'bots.json'), 'utf8')
    ) as { bots: Array<{ handle: string; model: { provider: string; model: string; reasoningEffort: string } }> }
    expect(freshDoc.bots.find((b) => b.handle === 'commission')?.model).toEqual({
      provider: 'cas',
      model: 'glm-5.3',
      reasoningEffort: 'high'
    })

    // 3e. `scripts/setup-recruiting-bots.mjs --dry-run` + live loopback sync upgrades @xs only, keeps @zp & specialists intact
    const dryRunOut = execFileSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs'), '--dry-run'],
      { encoding: 'utf8' }
    )
    expect(dryRunOut).toContain('cas/glm-5.3 (reasoningEffort=high)')

    const syncHome = await makeTempDir('item418-sync-home-')
    const syncBotsCache = path.join(syncHome, '.dsh', 'profiles', 'desktop', 'cache', 'bots')
    await fs.mkdir(syncBotsCache, { recursive: true })
    const liveBots: Array<Record<string, unknown>> = [
      {
        id: 'b-zp',
        handle: 'zp',
        name: '招聘总控',
        role: 'primary',
        model: { provider: 'cas', model: 'glm-5.3', reasoningEffort: 'high' },
        sessionId: 'sess-zp-live'
      },
      {
        id: 'b-boss',
        handle: 'boss',
        name: 'BOSS寻聘专员',
        role: 'bot',
        team: 'team',
        model: { provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' },
        sessionId: 'sess-boss-live'
      },
      {
        id: 'b-xs',
        handle: 'xs',
        name: '销售提成专员',
        role: 'bot',
        model: { provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' },
        sessionId: 'sess-xs-live',
        tools: { deny: [...ALL_RECRUITING_TOOL_NAMES] }
      }
    ]
    const savedBodies: Array<Record<string, unknown>> = []
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/__dsh_bots/state') {
          res.end(JSON.stringify({ ok: true, bots: liveBots, teams: [{ id: 'team', name: '知遇全流程招聘团队' }] }))
          return
        }
        if (req.url === '/__dsh_bots/save') {
          const bot = (parsed.bot ?? {}) as Record<string, unknown>
          savedBodies.push(bot)
          const idx = liveBots.findIndex((b) => b.id === bot.id)
          const merged = idx >= 0 ? { ...liveBots[idx], ...bot } : { id: `b-${bot.handle}`, ...bot }
          if (idx >= 0) liveBots[idx] = merged
          else liveBots.push(merged)
          res.end(JSON.stringify({ ok: true, bot: merged }))
          return
        }
        if (req.url === '/__dsh_bots/teams/update' || req.url === '/__dsh_bots/teams/create') {
          res.end(JSON.stringify({ ok: true, team: { id: 'team' } }))
          return
        }
        res.statusCode = 404
        res.end(JSON.stringify({ ok: false }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    try {
      const addr = server.address() as { port: number }
      await fs.writeFile(
        path.join(syncBotsCache, 'mobile.json'),
        JSON.stringify({ port: addr.port, token: 'test-token-418' })
      )
      const { stdout: syncOut } = await execFileAsync(
        process.execPath,
        [
          path.join(repoRoot, 'scripts', 'setup-recruiting-bots.mjs'),
          '--profile',
          'desktop',
          '--workspace',
          path.join(syncHome, 'wb')
        ],
        {
          env: { ...process.env, HOME: syncHome },
          encoding: 'utf8',
          timeout: 15_000
        }
      )
      expect(syncOut).toContain('model=cas/glm-5.3-flash -> cas/glm-5.3')

      const xsSynced = liveBots.find((b) => b.id === 'b-xs')
      expect(xsSynced?.model).toEqual({ provider: 'cas', model: 'glm-5.3', reasoningEffort: 'high' })
      expect(xsSynced?.sessionId).toBe('sess-xs-live')
      expect((xsSynced?.tools as { deny: string[] })?.deny).toHaveLength(59)

      const zpSynced = liveBots.find((b) => b.id === 'b-zp')
      expect(zpSynced?.model).toEqual({ provider: 'cas', model: 'glm-5.3', reasoningEffort: 'high' })
      expect(zpSynced?.sessionId).toBe('sess-zp-live')

      const bossSynced = liveBots.find((b) => b.id === 'b-boss')
      expect(bossSynced?.model).toEqual({ provider: 'cas', model: 'glm-5.3-flash', reasoningEffort: 'high' })
      expect(bossSynced?.sessionId).toBe('sess-boss-live')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('4. warmup-commission-venv.mjs (--dry-run / --check) and CommissionRuntimeManager.warmupVenv are deterministic & zero-mutation', async () => {
    const tmpHome = await makeTempDir('item418-warmup-')
    const fakeUv = path.join(tmpHome, '.local', 'share', 'zhiyu-commission', 'bin', 'uv')
    await writeExecutable(fakeUv, '#!/bin/sh\necho uv 0.9.0\n')

    const scriptPath = path.join(repoRoot, 'scripts', 'warmup-commission-venv.mjs')
    const expectedVenvDir = path.join(tmpHome, '.local', 'share', 'zhiyu-commission', 'venv')

    // 4a. --dry-run exits 0, mutates nothing, plans venv + pip install keyring>=25 openpyxl
    const dryJson = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--dry-run', '--json', '--home', tmpHome], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8'
      })
    ) as {
      ok: boolean
      status: string
      venvDir: string
      uvBin: string
      packages: string[]
      plannedCommands: string[]
    }
    expect(dryJson.ok).toBe(true)
    expect(dryJson.status).toBe('dry_run')
    expect(dryJson.venvDir).toBe(expectedVenvDir)
    expect(dryJson.uvBin).toBe(fakeUv)
    expect(dryJson.packages).toEqual(['keyring>=25', 'openpyxl'])
    expect(dryJson.plannedCommands.join('\n')).toContain('keyring>=25 openpyxl')
    expect(fsSync.existsSync(expectedVenvDir)).toBe(false)

    // 4b. --check on uninitialized venv exits 1 cleanly with status=missing
    let checkExitCode = 0
    let checkStdout = ''
    try {
      execFileSync(process.execPath, [scriptPath, '--check', '--json', '--home', tmpHome], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8'
      })
    } catch (err) {
      const e = err as { status?: number; stdout?: string }
      checkExitCode = e.status ?? 1
      checkStdout = String(e.stdout ?? '')
    }
    expect(checkExitCode).toBe(1)
    const missingJson = JSON.parse(checkStdout) as { ok: boolean; status: string }
    expect(missingJson.ok).toBe(false)
    expect(missingJson.status).toBe('missing')
    expect(fsSync.existsSync(expectedVenvDir)).toBe(false)

    // 4c. --check on healthy fake venv python exits 0 with status=ready
    const fakeVenvPy = getDefaultCommissionVenvPythonPath(tmpHome)
    await writeExecutable(
      fakeVenvPy,
      '#!/bin/sh\necho \'{"python":"3.12.14","keyring":"25.6.0","openpyxl":"3.1.5"}\'\n'
    )
    const readyJson = JSON.parse(
      execFileSync(process.execPath, [scriptPath, '--check', '--json', '--home', tmpHome], {
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8'
      })
    ) as { ok: boolean; status: string; pythonVersion: string; keyringVersion: string; openpyxlVersion: string }
    expect(readyJson.ok).toBe(true)
    expect(readyJson.status).toBe('ready')
    expect(readyJson.pythonVersion).toBe('3.12.14')
    expect(readyJson.keyringVersion).toBe('25.6.0')
    expect(readyJson.openpyxlVersion).toBe('3.1.5')

    // 4d. CommissionRuntimeManager.warmupVenv supports dryRun, checkOnly, warmed, and already_ready
    const mgrHome = await makeTempDir('item418-mgr-warmup-')
    const mgrUv = path.join(mgrHome, '.local', 'share', 'zhiyu-commission', 'bin', 'uv')
    await writeExecutable(mgrUv, '#!/bin/sh\necho uv\n')
    let venvCreated = false
    const calls: string[] = []
    const mgr = new CommissionRuntimeManager({
      homeDir: mgrHome,
      commandExecutor: async (cmd, args) => {
        calls.push(`${path.basename(cmd)} ${args.slice(0, 2).join(' ')}`)
        if (args[0] === 'venv') {
          await writeExecutable(getDefaultCommissionVenvPythonPath(mgrHome), '#!/bin/sh\necho 3.12.14\n')
          venvCreated = true
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (args[0] === 'pip') {
          return { exitCode: 0, stdout: 'Installed keyring openpyxl', stderr: '' }
        }
        if (args[0] === '-c' && venvCreated) {
          return { exitCode: 0, stdout: '3.12.14\n', stderr: '' }
        }
        return { exitCode: 1, stdout: '', stderr: 'not ready' }
      }
    })

    const mgrDry = await mgr.warmupVenv({ dryRun: true })
    expect(mgrDry.ok).toBe(true)
    expect(mgrDry.status).toBe('dry_run')
    expect(venvCreated).toBe(false)

    const mgrCheckMissing = await mgr.warmupVenv({ checkOnly: true })
    expect(mgrCheckMissing.ok).toBe(false)
    expect(mgrCheckMissing.status).toBe('missing')

    const mgrWarmed = await mgr.warmupVenv()
    expect(mgrWarmed.ok).toBe(true)
    expect(mgrWarmed.status).toBe('warmed')
    expect(mgrWarmed.pythonVersion).toBe('3.12.14')

    const mgrIdempotent = await mgr.warmupVenv()
    expect(mgrIdempotent.ok).toBe(true)
    expect(mgrIdempotent.status).toBe('already_ready')
    expect(calls.filter((c) => c.startsWith('uv pip'))).toHaveLength(1)
  })

  it('5. User Guide Ch.4 Commission card & HR quickstart docs contain all 3 onboarding steps with 0 engineering jargon and 0 Group B leakage', async () => {
    const EXTRA_COMMISSION_JARGON_RE = /\b(PATH|uv|venv|bash|keyring|JSON)\b/i

    // 5a. Group A (commissionVisible: true) Ch.4 Commission Card
    const vmA = buildGuideViewModel({
      ...createFallbackGuideReadiness([], true),
      degradedSubsystems: []
    })
    const ch4 = vmA.chapters.find((c) => c.id === 'beisen')
    expect(ch4?.commissionCard).not.toBeNull()
    const cardText = ch4!.commissionCard!.segments.map((s) => s.text).join('')

    // Required 3 onboarding points in plain Chinese
    expect(cardText).toContain('连接')
    expect(cardText).toContain('提成中台')
    expect(cardText).toContain('Horizon')
    expect(cardText).toContain('文件引用按钮')
    expect(cardText).toContain('拖进输入框')
    expect(cardText).toContain('不要点图片按钮')
    expect(cardText).toContain('资料')
    expect(cardText).toContain('.xls')
    expect(cardText).toContain('.xlsx')
    expect(cardText).toContain('允许')
    expect(cardText).toContain('自动批准')

    // Zero engineering jargon & zero paths/secrets across ALL User Guide strings + DingTalk export
    const allGroupAStrings = [
      ...collectGuideVisibleStrings(vmA),
      buildDingTalkGuideMarkdown({
        mode: 'device',
        enabledPlatforms: vmA.enabledPlatforms,
        commissionVisible: true
      })
    ]
    for (const s of allGroupAStrings) {
      expect(s, `Forbidden jargon in guide: ${s}`).not.toMatch(FORBIDDEN_JARGON_RE)
      expect(s, `Commission technical jargon in guide: ${s}`).not.toMatch(EXTRA_COMMISSION_JARGON_RE)
      expect(s, `Secret/path leak in guide: ${s}`).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)
    }

    // 5b. Group B (commissionVisible: false) maintains 100% zero commission leakage
    const vmB = buildGuideViewModel({
      ...createFallbackGuideReadiness(['liepin', '51job'], false),
      degradedSubsystems: []
    })
    expect(vmB.chapters.find((c) => c.id === 'beisen')?.commissionCard).toBeNull()
    for (const s of collectGuideVisibleStrings(vmB)) {
      expect(s).not.toMatch(GROUP_B_FORBIDDEN_RE)
      expect(s).not.toContain('提成中台')
      expect(s).not.toContain('文件引用按钮')
      expect(s).not.toContain('Horizon')
    }
    expect(searchGuideContent(vmB, '提成').totalHits).toBe(0)
    expect(searchGuideContent(vmB, 'Horizon').totalHits).toBe(0)
    expect(searchGuideContent(vmB, '传表').totalHits).toBe(0)

    const deviceExportB = buildDingTalkGuideMarkdown({
      mode: 'device',
      enabledPlatforms: ['boss', 'zhilian'],
      commissionVisible: false
    })
    expect(deviceExportB).not.toContain('提成中台')
    expect(deviceExportB).not.toContain('Horizon')

    // 5c. docs/xs-hr-quickstart.md, presets/commission-bot.json, presets/sales-commission/AGENTS.md, and isolation prompt
    const quickstartMd = await fs.readFile(path.join(repoRoot, 'docs', 'xs-hr-quickstart.md'), 'utf8')
    expect(quickstartMd).toContain('连接')
    expect(quickstartMd).toContain('Horizon')
    expect(quickstartMd).toContain('sales-commission-ai-rules v1.3.0')
    expect(quickstartMd).toContain('文件引用按钮')
    expect(quickstartMd).toContain('不要点图片按钮')
    expect(quickstartMd).toContain('顶部「资料」页签')
    expect(quickstartMd).toContain('.xls')
    expect(quickstartMd).toContain('允许')
    expect(quickstartMd).toContain('自动批准工具调用')
    expect(quickstartMd).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)
    expect(quickstartMd).not.toMatch(EXTRA_COMMISSION_JARGON_RE)

    const agentsMd = await fs.readFile(
      path.join(repoRoot, 'presets', 'sales-commission', 'AGENTS.md'),
      'utf8'
    )
    expect(agentsMd).toContain('文件引用按钮')
    expect(agentsMd).toContain('自动批准工具调用')
    expect(agentsMd).not.toMatch(/\/Users\/[A-Za-z0-9._-]+\//)

    const isoPrompt = buildCommissionIsolationSystemPrompt('~/Documents/deepseek-harness/sales-commission')
    expect(isoPrompt).toContain('文件引用按钮')
    expect(isoPrompt).toContain('Horizon')
    expect(isoPrompt).toContain('自动批准工具调用')
  })
})

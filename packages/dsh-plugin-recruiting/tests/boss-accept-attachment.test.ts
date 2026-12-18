import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CommissionRuntimeManager,
  EXPECTED_BUSINESS_SKIP_CODES,
  NodeCliRunner,
  RECRUITING_SYSTEM_PROMPT,
  WRITE_CHANNEL_TOOL_NAMES,
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  detectChannelMutexPlatform,
  type CommandExecutor,
  type DshToolRunContext
} from '../src/host/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeExecCtx(): DshToolRunContext {
  return {
    signal: new AbortController().signal
  }
}

function resolveBundledBossCliPath(): string | null {
  const candidates: string[] = [
    path.join(PLUGIN_ROOT, 'vendor', 'recruiting-skills', 'packages', 'boss', 'bin', 'recruit-boss.mjs')
  ]
  const gitCommon = spawnSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: REPO_ROOT,
    encoding: 'utf8'
  })
  if (gitCommon.status === 0 && gitCommon.stdout.trim()) {
    const commonDir = path.resolve(REPO_ROOT, gitCommon.stdout.trim())
    const mainRepoRoot = path.dirname(commonDir)
    candidates.push(
      path.join(
        mainRepoRoot,
        'packages',
        'dsh-plugin-recruiting',
        'vendor',
        'recruiting-skills',
        'packages',
        'boss',
        'bin',
        'recruit-boss.mjs'
      )
    )
  }
  for (const cand of candidates) {
    if (fsSync.existsSync(cand)) return cand
  }
  return null
}

function extractLastJson(raw: string): Record<string, unknown> {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}'))
  if (!lines.length) {
    throw new Error(`Expected JSON envelope in output, got: ${raw.slice(0, 300)}`)
  }
  return JSON.parse(lines[lines.length - 1]!) as Record<string, unknown>
}

describe('Item #272: Controlled Native Tool recruit_channel_accept_attachment (BOSS)', () => {
  it('1. Matches exact bundled vendor/recruiting-skills recruit-boss accept-attachment --help flags and offline dry-run contract', async () => {
    const bossCliPath = resolveBundledBossCliPath()
    expect(bossCliPath).not.toBeNull()

    const helpRes = spawnSync(process.execPath, [bossCliPath!, 'accept-attachment', '--help'], {
      encoding: 'utf8',
      timeout: 15_000
    })
    expect(helpRes.status).toBe(0)
    const helpJson = extractLastJson(helpRes.stdout)
    expect(helpJson.ok).toBe(true)
    expect(helpJson.platform).toBe('boss')
    expect(helpJson.command).toBe('accept-attachment')

    const data = helpJson.data as {
      name: string
      effect: string
      usage: string
      options: Array<{ name: string; required?: boolean; description?: string }>
    }
    expect(data.name).toBe('accept-attachment')
    expect(data.effect).toBe('write')
    const flagNames = data.options.map((o) => o.name)
    expect(flagNames).toEqual(
      expect.arrayContaining(['--workspace', '--input', '--preflight', '--execute', '--request-id', '--out'])
    )
    const inputOpt = data.options.find((o) => o.name === '--input')
    expect(inputOpt?.required).toBe(true)
    expect(inputOpt?.description).toContain('candidate')
    expect(inputOpt?.description).toContain('uid')
    expect(inputOpt?.description).toContain('securityId')
    expect(inputOpt?.description).toContain('friendSource')

    // Offline dry-run smoke against isolated temp workspace (zero network, zero host session access)
    const tmpDir = await makeTempDir('boss-accept-dryrun-')
    const wsDir = path.join(tmpDir, 'ws')
    await fs.mkdir(wsDir, { recursive: true })
    const inputFile = path.join(tmpDir, 'accept.json')
    await fs.writeFile(
      inputFile,
      JSON.stringify({ candidate: { uid: '880001', securityId: 'sec_synthetic_1', friendSource: 0 } }),
      'utf8'
    )
    const dryRes = spawnSync(
      process.execPath,
      [bossCliPath!, 'accept-attachment', '--workspace', wsDir, '--input', inputFile],
      { encoding: 'utf8', timeout: 15_000 }
    )
    expect(dryRes.status).toBe(0)
    const dryJson = extractLastJson(dryRes.stdout)
    expect(dryJson.ok).toBe(true)
    expect(dryJson.status).toBe('succeeded')
    expect((dryJson.meta as Record<string, unknown>)?.preview).toBe(true)
    expect((dryJson.meta as Record<string, unknown>)?.network).toBe(false)
  })

  it('2. Blocks uncontrolled raw accept-attachment via FORBIDDEN_MVP_SUBCOMMANDS while allowing controlled preview/preflight/execute + candidate hydration + idempotent requestId', async () => {
    const tmpDir = await makeTempDir('boss-accept-runner-')
    const invocations: Array<{ args: string[]; inputPayload: Record<string, unknown> | null }> = []

    const executor: CommandExecutor = async ({ args }) => {
      const inputIdx = args.indexOf('--input')
      let inputPayload: Record<string, unknown> | null = null
      if (inputIdx >= 0 && args[inputIdx + 1]) {
        const raw = await fs.readFile(args[inputIdx + 1]!, 'utf8')
        inputPayload = JSON.parse(raw) as Record<string, unknown>
      }
      invocations.push({ args: [...args], inputPayload })

      const sub = args[1]
      if (sub === 'conversations') {
        return {
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'boss',
            command: 'conversations',
            data: {
              conversations: [
                {
                  uid: '991234',
                  securityId: 'sec_cached_991234',
                  friendSource: 2,
                  name: 'Synthetic Candidate'
                }
              ]
            }
          }),
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 5
        }
      }
      if (sub === 'accept-attachment') {
        const isExec = args.includes('--execute')
        const isPreflight = args.includes('--preflight')
        return {
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'boss',
            command: 'accept-attachment',
            data: {
              ok: true,
              mode: isExec ? 'execute' : isPreflight ? 'preflight' : 'dry-run',
              outcome: isExec ? 'success' : 'preview',
              requestId: isExec ? args[args.indexOf('--request-id') + 1] : ''
            }
          }),
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 8
        }
      }
      return {
        stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { readOk: true } }),
        stderr: '',
        exitCode: 0,
        signal: null,
        durationMs: 4
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: tmpDir,
      hrWorkspace: tmpDir,
      executor,
      autoMarkRead: true,
      autoMarkReadDedupMs: 0
    })

    // Raw uncontrolled CLI invocation MUST remain blocked by FORBIDDEN_MVP_SUBCOMMANDS
    await expect(runner.runChannelCommand('boss', ['accept-attachment'])).rejects.toThrow(
      /MVP_FORBIDDEN_WRITE_COMMAND/
    )
    expect(invocations).toHaveLength(0)

    // Seed conversation cache so uid-only shorthand auto-hydrates securityId + friendSource
    const convRes = await runner.channelConversations('boss')
    expect(convRes.ok).toBe(true)
    invocations.length = 0

    // 2a. Default preview (execute=false): no --execute, no --preflight, no auto-mark-read
    const previewRes = await runner.channelAcceptAttachment('boss', {
      input: { uid: '991234' }
    })
    expect(previewRes.ok).toBe(true)
    expect(invocations).toHaveLength(1)
    expect(invocations[0]!.args).toContain('accept-attachment')
    expect(invocations[0]!.args).not.toContain('--execute')
    expect(invocations[0]!.args).not.toContain('--preflight')
    expect(invocations[0]!.args).not.toContain('--request-id')
    expect(invocations[0]!.inputPayload).toEqual({
      candidate: expect.objectContaining({
        uid: '991234',
        securityId: 'sec_cached_991234',
        friendSource: 2
      })
    })

    // 2b. BOSS online preflight (execute=false, preflight=true): passes --preflight, never --execute
    invocations.length = 0
    const preflightRes = await runner.channelAcceptAttachment('boss', {
      input: { uid: '991234', securityId: 'sec_explicit_1', friendSource: 0 },
      preflight: true,
      execute: false
    })
    expect(preflightRes.ok).toBe(true)
    expect(invocations).toHaveLength(1)
    expect(invocations[0]!.args).toContain('--preflight')
    expect(invocations[0]!.args).not.toContain('--execute')
    expect(invocations[0]!.inputPayload).toEqual({
      candidate: expect.objectContaining({
        uid: '991234',
        securityId: 'sec_explicit_1',
        friendSource: 0
      })
    })

    // 2c. Live execute (execute=true) with explicit idempotent requestId + auto-mark-read consistency
    invocations.length = 0
    const execRes = await runner.channelAcceptAttachment('boss', {
      input: { uid: '991234', securityId: 'sec_explicit_1', friendSource: 0 },
      execute: true,
      requestId: 'boss-accept-991234-r1'
    })
    expect(execRes.ok).toBe(true)
    const acceptCall = invocations.find((c) => c.args.includes('accept-attachment'))
    expect(acceptCall).toBeDefined()
    expect(acceptCall!.args).toContain('--execute')
    expect(acceptCall!.args).toContain('--request-id')
    expect(acceptCall!.args).toContain('boss-accept-991234-r1')
    expect(acceptCall!.args).not.toContain('--preflight')
    // Item #404 AC-04: BOSS accept-attachment MUST NOT auto-mark-read before attachment download!
    const markReadCall = invocations.find((c) => c.args.includes('mark-read'))
    expect(markReadCall).toBeUndefined()
    expect((execRes.data as Record<string, unknown>)?.autoMarkRead).toEqual(
      expect.objectContaining({
        attempted: false,
        ok: true,
        platform: 'boss',
        skippedReason: 'accept_attachment_pending_download'
      })
    )
  })

  it('3. Rejects non-BOSS platforms (liepin/zhilian/51job) deterministically with BOSS_ONLY_OPERATION and 0 CLI spawns', async () => {
    const tmpDir = await makeTempDir('boss-accept-nonboss-')
    let spawnCount = 0
    const executor: CommandExecutor = async () => {
      spawnCount += 1
      return { stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: executor
    })
    try {
      const compiled = createRecruitingDshTools(host, createFallbackDshToolsModule())
      const acceptTool = compiled.find((t) => t.name === 'recruit_channel_accept_attachment')!
      expect(acceptTool).toBeDefined()

      for (const platform of ['liepin', 'zhilian', '51job'] as const) {
        const runnerRes = await host.cliRunner.channelAcceptAttachment(platform, {
          input: { uid: '123456', securityId: 'sec_x' },
          execute: true,
          requestId: `req-nonboss-${platform}`
        })
        expect(runnerRes.ok).toBe(false)
        expect(runnerRes.exitCode).toBe(3)
        expect(runnerRes.errorCode).toBe('BOSS_ONLY_OPERATION')
        expect(runnerRes.signal.retryable).toBe(false)
        expect((runnerRes.data as Record<string, unknown>)?.retryable).toBe(false)

        const toolRes = (await acceptTool.execute(
          { platform, uid: '123456', securityId: 'sec_x', execute: true, requestId: `req-tool-${platform}` },
          makeExecCtx()
        )) as Record<string, unknown>
        expect(toolRes.ok).toBe(false)
        expect(toolRes.exitCode).toBe(3)
        expect(toolRes.errorCode).toBe('BOSS_ONLY_OPERATION')
        expect((toolRes.signal as Record<string, unknown>)?.retryable).toBe(false)
      }
      expect(spawnCount).toBe(0)
      expect(EXPECTED_BUSINESS_SKIP_CODES.has('BOSS_ONLY_OPERATION')).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('4. Enforces multi-account disambiguation (ACCOUNT_DISAMBIGUATION_REQUIRED) and exit-code 4 outcome_unknown 0-retry protection', async () => {
    const tmpDir = await makeTempDir('boss-accept-multi-exit4-')
    const spawnedCalls: string[][] = []

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args, env }) => {
        if (args[0] === '-v') {
          return { stdout: 'v24.14.1', stderr: '', exitCode: 0, signal: null, durationMs: 1 }
        }
        spawnedCalls.push([...args])
        if (args.includes('whoami')) {
          const isSlot2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot-2'))
          return {
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                accountName: isSlot2 ? 'Synthetic-B' : 'Synthetic-A',
                accountId: isSlot2 ? 'boss-acc-b' : 'boss-acc-a'
              }
            }),
            stderr: '',
            exitCode: 0,
            signal: null,
            durationMs: 2
          }
        }
        if (args.includes('accept-attachment')) {
          return {
            stdout: JSON.stringify({
              ok: false,
              status: 'unknown',
              platform: 'boss',
              command: 'accept-attachment',
              data: { outcome: 'unknown', requestId: 'boss-exit4-req-1' },
              error: {
                code: 'EXTERNAL_ACTION_UNKNOWN',
                message: '接受附件简历请求已发出但未确认终态，请按原 requestId 只读对账，禁止重发。'
              }
            }),
            stderr: '',
            exitCode: 4,
            signal: null,
            durationMs: 12
          }
        }
        return {
          stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { userId: 'u_boss' } }),
          stderr: '',
          exitCode: 0,
          signal: null,
          durationMs: 2
        }
      }
    })

    try {
      // Configure two online BOSS account slots so write without explicit account / unique owner is ambiguous
      await host.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/accounts',
        body: { accountId: 'slot-2', label: 'BOSS副号B' }
      })
      const snap = {
        cookies: [{ name: 'wt2', value: 'tok-synthetic', domain: '.zhipin.com', path: '/' }],
        userAgent: 'Mozilla/5.0 Synthetic',
        url: 'https://www.zhipin.com/web/chat/index'
      }
      await host.coordinator.syncFromBrowserSnapshot('boss', snap, 'default')
      await host.coordinator.syncFromBrowserSnapshot('boss', snap, 'slot-2')

      // 4a. Ambiguous multi-account write MUST reject with ACCOUNT_DISAMBIGUATION_REQUIRED and 0 accept-attachment CLI spawns
      const acceptCallsBefore = spawnedCalls.filter((a) => a.includes('accept-attachment')).length
      await expect(
        host.toolRegistry.invokeTool('recruit_channel_accept_attachment', {
          platform: 'boss',
          uid: '770001',
          securityId: 'sec_multi_1',
          execute: true,
          requestId: 'boss-ambig-1'
        })
      ).rejects.toMatchObject({ code: 'ACCOUNT_DISAMBIGUATION_REQUIRED' })
      expect(spawnedCalls.filter((a) => a.includes('accept-attachment'))).toHaveLength(
        acceptCallsBefore
      )

      // 4b. Explicit account passes disambiguation and triggers exit-code 4 unknown_write_state with 0 retry & 0 auto-mark-read
      const markReadBefore = spawnedCalls.filter((a) => a.includes('mark-read')).length
      const exit4Res = (await host.toolRegistry.invokeTool('recruit_channel_accept_attachment', {
        platform: 'boss',
        account: 'slot-2',
        uid: '770001',
        securityId: 'sec_multi_1',
        execute: true,
        requestId: 'boss-exit4-req-1'
      })) as Record<string, unknown>

      const acceptCallsAfter = spawnedCalls.filter((a) => a.includes('accept-attachment'))
      expect(acceptCallsAfter).toHaveLength(1)
      expect(acceptCallsAfter[0]).toContain('accept-attachment')
      expect(acceptCallsAfter[0]).toContain('--execute')
      expect(acceptCallsAfter[0]).toContain('boss-exit4-req-1')
      expect(spawnedCalls.filter((a) => a.includes('mark-read'))).toHaveLength(markReadBefore)
      expect(exit4Res.ok).toBe(false)
      expect(exit4Res.exitCode).toBe(4)
      expect(exit4Res.category).toBe('unknown_write_state')
      expect((exit4Res.signal as Record<string, unknown>)?.category).toBe('unknown_write_state')
      expect((exit4Res.signal as Record<string, unknown>)?.kind).toBe('unknown_write_state')
    } finally {
      host.dispose()
    }
  })

  it('5. Enforces strict output.schema (55/55), channel mutex, presentCall labels, @xs 55/55 tools.deny, and prompt/preset sync', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_channel_accept_attachment')
    expect(WRITE_CHANNEL_TOOL_NAMES.has('recruit_channel_accept_attachment')).toBe(true)
    expect(detectChannelMutexPlatform('recruit_channel_accept_attachment', { platform: 'boss' })).toBe('boss')

    const tmpDir = await makeTempDir('boss-accept-schema-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 3 })
    })
    try {
      const fallback = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, fallback.ToolArgsError)
      const compiled = createRecruitingDshTools(host, fallback)
      expect(specs).toHaveLength(59)
      expect(compiled).toHaveLength(59)
      expect(compiled.map((t) => t.name).sort()).toEqual([...ALL_RECRUITING_TOOL_NAMES].sort())

      const acceptSpec = specs.find((s) => s.name === 'recruit_channel_accept_attachment')!
      expect(acceptSpec).toBeDefined()
      expect(acceptSpec.isConcurrencySafe?.()).toBe(false)
      expect(() =>
        assertExplicitAdditionalProperties(acceptSpec.output.schema, `${acceptSpec.name}.output.schema`)
      ).not.toThrow()
      expect(acceptSpec.presentCall?.({ platform: 'boss', execute: false }).title).toBe(
        'BOSS直聘接受附件简历（预览）'
      )
      expect(acceptSpec.presentCall?.({ platform: 'boss', execute: true }).title).toBe(
        'BOSS直聘接受附件简历（执行）'
      )

      const acceptCompiled = compiled.find((t) => t.name === 'recruit_channel_accept_attachment')!
      expect(acceptCompiled.output.schema).toHaveProperty('additionalProperties', false)
    } finally {
      host.dispose()
    }

    // Verify @xs Commission Bot isolation denies all 48/48 recruiting tools including recruit_channel_accept_attachment
    const tmpHome = await makeTempDir('boss-accept-xs-')
    const botsDir = path.join(tmpHome, '.dsh', 'cache', 'bots')
    await fs.mkdir(botsDir, { recursive: true })
    await fs.writeFile(path.join(botsDir, 'bots.json'), JSON.stringify({ bots: [] }), 'utf8')
    const commMgr = new CommissionRuntimeManager({
      homeDir: tmpHome,
      dshHome: path.join(tmpHome, '.dsh'),
      cordisPatchPath: path.join(tmpHome, '.dsh', 'cordis.patch.yml'),
      workspaceDir: path.join(tmpHome, 'Documents', 'deepseek-harness', 'sales-commission')
    })
    try {
      const ensured = await commMgr.ensureCommissionBot()
      expect(ensured.deniedToolCount).toBe(59)
      const botsDoc = JSON.parse(await fs.readFile(path.join(botsDir, 'bots.json'), 'utf8')) as {
        bots: Array<{ handle?: string; tools?: { deny?: string[] } }>
      }
      const commBot = botsDoc.bots.find((b) => b.handle === 'commission')
      expect(commBot?.tools?.deny).toHaveLength(59)
      expect(commBot?.tools?.deny).toContain('recruit_channel_accept_attachment')
    } finally {
      commMgr.dispose()
    }

    // Verify system prompt & presets document the end-to-end BOSS accept -> download -> score -> push flow
    expect(RECRUITING_SYSTEM_PROMPT).toContain('共 59 个工具')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_channel_accept_attachment')

    const botsTeam = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    expect(botsTeam).toContain('共 59 个')
    expect(botsTeam).toContain('recruit_channel_accept_attachment')

    const bossSkill = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'skills', 'boss-cli-manual', 'SKILL.md'),
      'utf8'
    )
    expect(bossSkill).toContain('recruit_channel_accept_attachment')
    expect(bossSkill).toContain('recruit_channel_download')

    const agentsMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'zhiyu-recruiting', 'AGENTS.md'),
      'utf8'
    )
    expect(agentsMd).toContain('共 59 个')
    expect(agentsMd).toContain('recruit_channel_accept_attachment')
  })
})

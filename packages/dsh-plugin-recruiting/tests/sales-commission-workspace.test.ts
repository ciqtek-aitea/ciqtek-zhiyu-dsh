import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolExecution
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BotsDomainResolver,
  COMMISSION_KEYRING_SERVICE,
  DEFAULT_COMMISSION_ORIGIN,
  DEFAULT_COMMISSION_SKILL_NAME,
  HORIZON_DEFAULT_CLIENT_ID,
  HORIZON_KEYRING_SERVICE,
  evaluateCrossDomainBotMessageGuard,
  readCordisBotsWorkdirsFromYaml,
  upsertCordisBotsWorkdirsYaml
} from '../src/host/services/commission-isolation.js'
import {
  CommissionRuntimeError,
  CommissionRuntimeManager,
  type CommissionCommandExecutor
} from '../src/host/services/commission-runtime.js'
import {
  BOTS_COMMISSION_CONNECTIONS_ATTR,
  BOTS_COMMISSION_HEADER_ATTR,
  BOTS_COMMISSION_TEMPLATE_ATTR,
  isCommissionBotDetail
} from '../src/client/lib/bots-panel-bridge.js'
import { CommissionConnectionsPanel } from '../src/client/components/CommissionConnectionsPanel.js'
import { CommissionPlatformTab } from '../src/client/components/CommissionPlatformTab.js'
import { COMMISSION_BROWSER_PARTITION, type CommissionStatusResponse } from '../src/shared/types.js'
import type { RecruitingApiClient } from '../src/client/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * Minimal uncompressed (STORED, method 0) ZIP builder in pure Node so tests can create valid
 * skill bundles with real SHA-256 digests without external dependencies.
 */
function buildStoredZip(files: ReadonlyArray<{ name: string; data: Buffer | string }>): Buffer {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    crcTable[i] = c >>> 0
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
    }
    return (c ^ 0xffffffff) >>> 0
  }

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const dataBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8')
    const crc = crc32(dataBuf)

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0, 6)
    localHeader.writeUInt16LE(0, 8) // STORED
    localHeader.writeUInt16LE(0, 10)
    localHeader.writeUInt16LE(0, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(dataBuf.length, 18)
    localHeader.writeUInt32LE(dataBuf.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, dataBuf)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0, 8)
    centralHeader.writeUInt16LE(0, 10)
    centralHeader.writeUInt16LE(0, 12)
    centralHeader.writeUInt16LE(0, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(dataBuf.length, 20)
    centralHeader.writeUInt32LE(dataBuf.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + dataBuf.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

function createFakeKeyringAndPythonExecutor(options: {
  keyringStore: Map<string, string>
  horizonStatusPayload?: Record<string, unknown>
  horizonLoginExitCode?: number
  useRealUnzip?: boolean
}) {
  const recordedCommands: Array<{ cmd: string; args: readonly string[]; hasStdin: boolean }> = []
  const executor: CommissionCommandExecutor = async (cmd, args, opts) => {
    recordedCommands.push({ cmd, args, hasStdin: Boolean(opts?.stdin) })

    // Runtime version probe
    if (args.some((a) => a.includes('sys.version_info'))) {
      return { exitCode: 0, stdout: '3.12.13\n', stderr: '' }
    }

    // Inline keyring helper (via stdin JSON — never in argv!)
    if (args.some((a) => a.includes('keyring.get_password'))) {
      const req = JSON.parse(opts?.stdin || '{}') as {
        action: string
        service: string
        account: string
        value?: string
      }
      const key = `${req.service}::${req.account}`
      if (req.action === 'get') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, value: options.keyringStore.get(key) ?? null }),
          stderr: ''
        }
      }
      if (req.action === 'set') {
        options.keyringStore.set(key, String(req.value ?? ''))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      if (req.action === 'delete') {
        const deleted = options.keyringStore.delete(key)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, deleted }), stderr: '' }
      }
    }

    // Inline safe unzip helper (extracts STORED ZIP cleanly in pure JS for hermetic tests)
    if (args.some((a) => a.includes('zipfile.ZipFile'))) {
      const req = JSON.parse(opts?.stdin || '{}') as { zipPath: string; destDir: string }
      const buf = await fs.readFile(req.zipPath)
      let pos = 0
      let extracted = 0
      while (pos + 30 <= buf.length && buf.readUInt32LE(pos) === 0x04034b50) {
        const compLen = buf.readUInt32LE(pos + 18)
        const nameLen = buf.readUInt16LE(pos + 26)
        const extraLen = buf.readUInt16LE(pos + 28)
        const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8')
        const dataStart = pos + 30 + nameLen + extraLen
        const data = buf.subarray(dataStart, dataStart + compLen)
        pos = dataStart + compLen

        if (name.startsWith('/') || name.includes('..')) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ ok: false, code: 'unzip_error', message: 'zip slip blocked' }),
            stderr: ''
          }
        }
        const outPath = path.join(req.destDir, name)
        await fs.mkdir(path.dirname(outPath), { recursive: true })
        await fs.writeFile(outPath, data)
        extracted += 1
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, extractedFiles: extracted }),
        stderr: ''
      }
    }

    // horizon_runtime.py auth status|login|logout
    if (args.some((a) => a.includes('horizon_runtime.py'))) {
      if (args.includes('status')) {
        const payload = options.horizonStatusPayload ?? { status: 'ok', authorized: false }
        return { exitCode: 0, stdout: JSON.stringify(payload), stderr: '' }
      }
      if (args.includes('login')) {
        const code = options.horizonLoginExitCode ?? 0
        return {
          exitCode: code,
          stdout: JSON.stringify(
            code === 0
              ? { status: 'ok', authorized: true }
              : { status: 'error', message: 'browser auth failed' }
          ),
          stderr: ''
        }
      }
      if (args.includes('logout')) {
        options.keyringStore.delete(`${HORIZON_KEYRING_SERVICE}::${HORIZON_DEFAULT_CLIENT_ID}`)
        return { exitCode: 0, stdout: JSON.stringify({ status: 'ok', cleared: true }), stderr: '' }
      }
    }

    return { exitCode: 1, stdout: '', stderr: `unexpected command: ${cmd} ${args.join(' ')}` }
  }
  return { executor, recordedCommands }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Sales Commission Specialist: 4-Layer Isolation, Dedicated File Workspace, Dual Lights & Skill Hot-Update', () => {
  it('keeps ALL_RECRUITING_TOOL_NAMES 100% synced with all 47 registered recruiting tools', async () => {
    const tmpDir = await makeTempDir('comm-tools-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      liepinSessionPath: path.join(tmpDir, 'liepin.json'),
      cliExecutor: vi.fn()
    })
    const fallbackTools = createFallbackDshToolsModule()
    const registeredNames = buildRecruitingDshToolSpecs(host, fallbackTools.ToolArgsError)
      .map((s) => s.name)
      .sort()
    expect([...ALL_RECRUITING_TOOL_NAMES].sort()).toEqual(registeredNames)
    expect(ALL_RECRUITING_TOOL_NAMES.length).toBe(59)
    host.dispose()
  })

  it('idempotently updates cordis.patch.yml bots.config.workdirs without disturbing existing config', () => {
    const existing = [
      '- id: bots',
      '  name: "@kadaliao/dsh-bots"',
      '  config:',
      '    enabled: true',
      '    workdir: /home/hr/Documents/deepseek-harness/zhiyu-recruiting',
      '    workdirs: {}',
      '- id: other',
      '  name: "@example/other"',
      ''
    ].join('\n')

    const res1 = upsertCordisBotsWorkdirsYaml(existing, {
      commission: '/home/hr/Documents/deepseek-harness/sales-commission',
      xs: '/home/hr/Documents/deepseek-harness/sales-commission'
    })
    expect(res1.changed).toBe(true)
    expect(res1.content).toContain('workdir: /home/hr/Documents/deepseek-harness/zhiyu-recruiting')
    expect(res1.content).toContain('- id: other')

    const parsed = readCordisBotsWorkdirsFromYaml(res1.content)
    expect(parsed).toEqual({
      commission: '/home/hr/Documents/deepseek-harness/sales-commission',
      xs: '/home/hr/Documents/deepseek-harness/sales-commission'
    })

    // Second pass is strictly idempotent
    const res2 = upsertCordisBotsWorkdirsYaml(res1.content, {
      commission: '/home/hr/Documents/deepseek-harness/sales-commission',
      xs: '/home/hr/Documents/deepseek-harness/sales-commission'
    })
    expect(res2.changed).toBe(false)
  })

  it('enforces 4-layer runtime isolation in applyHostPlugin (cross-domain dispatch block, no browser lock, scoped prompts)', async () => {
    const tmpHome = await makeTempDir('comm-iso-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const botsCache = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(botsCache, { recursive: true })
    await fs.writeFile(
      path.join(botsCache, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          { id: 'bot-zp', name: '招聘总控', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
          { id: 'bot-lp', name: '猎聘寻聘专员', handle: 'liepin', role: 'bot', sessionId: 'sess-lp' },
          {
            id: 'bot-comm',
            name: '销售提成专员',
            handle: 'commission',
            role: 'bot',
            sessionId: 'sess-comm'
          }
        ]
      })
    )

    // Verify pure guard helper directly (including real DSH topics.json `{ bots: { [id]: { current, history } } }`)
    await fs.writeFile(
      path.join(botsCache, 'topics.json'),
      JSON.stringify({
        bots: {
          'bot-comm': {
            current: { sessionId: 'sess-comm-topic-2' },
            history: [{ sessionId: 'sess-comm-topic-1' }]
          }
        }
      })
    )
    const resolver = new BotsDomainResolver({ dshHome })
    expect(resolver.resolveSessionDomain('sess-comm')).toBe('commission')
    expect(resolver.resolveSessionDomain('sess-comm-topic-2')).toBe('commission')
    expect(resolver.resolveSessionDomain('sess-comm-topic-1')).toBe('commission')
    expect(resolver.resolveSessionDomain('sess-zp')).toBe('recruiting')

    const zpToComm = evaluateCrossDomainBotMessageGuard(
      'bot_send_message',
      { to: '@commission', text: '帮我算一下提成', report_to: 'me' },
      'recruiting',
      (to) => resolver.resolveTargetDomain(to)
    )
    expect(zpToComm.allowed).toBe(false)
    if (!zpToComm.allowed) expect(zpToComm.code).toBe('COMMISSION_CROSS_DOMAIN_BLOCKED')

    const commToZp = evaluateCrossDomainBotMessageGuard(
      'bot_send_message',
      { to: '@zp', text: '这是合同金额' },
      'commission',
      (to) => resolver.resolveTargetDomain(to)
    )
    expect(commToZp.allowed).toBe(false)

    // Wire real Cordis host plugin with mock agents + session events + guards
    const emitter = new EventEmitter()
    let guardFn:
      | ((exec: DshToolExecution) => string | { reason: string; info?: unknown } | undefined)
      | null = null
    let preExecFn:
      | ((exec: DshToolExecution, next: () => Promise<DshPreToolDecision>) => Promise<DshPreToolDecision>)
      | null = null
    const rootSections: Array<{ name: string; text: string }> = []
    const agentSections = new Map<string, Array<{ name: string; text: string }>>()

    const makeMockAgent = (sessionId: string) => {
      const list: Array<{ name: string; text: string }> = []
      agentSections.set(sessionId, list)
      return {
        id: sessionId,
        session: { id: sessionId },
        ctx: {
          systemPrompt: {
            section: (s: { name: string; text: string }) => {
              list.push({ name: s.name, text: s.text })
              return () => {
                const idx = list.findIndex((x) => x.name === s.name)
                if (idx >= 0) list.splice(idx, 1)
              }
            }
          }
        }
      }
    }

    const agentsList = [makeMockAgent('sess-zp'), makeMockAgent('sess-comm')]

    const mockCtx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: (fn) => {
          guardFn = fn
          return () => {
            guardFn = null
          }
        }
      },
      systemPrompt: {
        section: (s) => {
          rootSections.push({ name: s.name, text: s.text })
          return () => {
            const idx = rootSections.findIndex((x) => x.name === s.name)
            if (idx >= 0) rootSections.splice(idx, 1)
          }
        }
      },
      agents: {
        list: () => agentsList
      } as unknown as DshCordisContext['agents'],
      effect: (cb) => {
        const d = cb()
        return () => d?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('agents') || deps.includes('systemPrompt')) {
          void cb(mockCtx)
        }
      },
      on: (event, listener) => {
        if (event === 'tools/pre-execute') {
          preExecFn = listener as typeof preExecFn
        } else {
          emitter.on(event, listener)
        }
        return () => {
          emitter.off(event, listener)
        }
      }
    }

    await applyHostPlugin(mockCtx, {
      hrWorkspace: path.join(tmpHome, 'wb'),
      skipStartupHydration: true,
      dshToolsModule: createFallbackDshToolsModule(),
      commissionOptions: { homeDir: tmpHome, dshHome }
    })

    // Wall 1: Recruiting bot got recruiting:policy + recruiting:scheduled-sop-v3; Commission Bot got ONLY commission:isolation (ZERO recruiting prompt!)
    expect(rootSections.length).toBe(0)
    expect(agentSections.get('sess-zp')?.map((s) => s.name)).toEqual([
      'recruiting:policy',
      'recruiting:scheduled-sop-v3'
    ])
    expect(agentSections.get('sess-comm')?.map((s) => s.name)).toEqual(['commission:isolation'])
    expect(agentSections.get('sess-comm')?.[0].text).toContain('sales-commission')
    expect(agentSections.get('sess-comm')?.[0].text).not.toContain('recruit_channel_greet')
    expect(agentSections.get('sess-comm')?.[0].text).not.toContain('SOP V3')

    // Wall 3: Cross-domain guard blocks @zp -> @commission AND @commission -> @zp
    const guardBlock = guardFn?.({
      callId: 'c1',
      name: 'bot_send_message',
      arguments: { to: '@commission', text: '算提成', report_to: 'me' },
      signal: new AbortController().signal,
      ...({ sessionId: 'sess-zp' } as Record<string, unknown>)
    } as DshToolExecution)
    expect(guardBlock).toBeTruthy()

    const preBlock = await preExecFn?.(
      {
        callId: 'c2',
        name: 'bot_send_message',
        arguments: { to: '@liepin', text: '外发薪酬' },
        signal: new AbortController().signal,
        ...({ sessionId: 'sess-comm' } as Record<string, unknown>)
      } as DshToolExecution,
      async () => ({ kind: 'allow' })
    )
    expect(preBlock?.kind).toBe('deny')
    if (preBlock?.kind === 'deny') {
      expect(preBlock.info?.code).toBe('COMMISSION_CROSS_DOMAIN_BLOCKED')
    }
  })

  it('completes Device Flow auth (no Origin header, stdin keyring), Horizon offline status, and SHA-256 verified Skill hot-update with tamper rejection', async () => {
    const tmpHome = await makeTempDir('comm-mgr-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const keyringStore = new Map<string, string>()
    const openedUrls: string[] = []
    const seenOrigins: Array<string | null> = []

    const horizonPy = '#!/usr/bin/env python3\nprint("horizon")\n'
    const horizonSha = createHash('sha256').update(horizonPy).digest('hex')
    const validZip = buildStoredZip([
      {
        name: `${DEFAULT_COMMISSION_SKILL_NAME}/SKILL.md`,
        data: '---\nname: sales-commission-ai-rules\nversion: 1.3.0\n---\n# Test Skill\n'
      },
      {
        name: `${DEFAULT_COMMISSION_SKILL_NAME}/scripts/commission_platform.py`,
        data: 'print("platform")\n'
      },
      {
        name: `${DEFAULT_COMMISSION_SKILL_NAME}/scripts/horizon_runtime.py`,
        data: horizonPy
      },
      {
        name: `${DEFAULT_COMMISSION_SKILL_NAME}/scripts/horizon_runtime.manifest.json`,
        data: JSON.stringify({
          client_id: HORIZON_DEFAULT_CLIENT_ID,
          runtime_sha256: horizonSha
        })
      }
    ])
    const validZipSha = createHash('sha256').update(validZip).digest('hex')

    let pollCount = 0
    let tamperDownload = false
    let forceForbidden = false
    const nowMs = Date.parse('2026-12-09T10:00:00Z')
    const tokenExpiresAt = '2027-03-09T18:00:00+08:00'

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      seenOrigins.push(headers.get('origin'))
      // Ensure token NEVER leaks into URL query string
      expect(url.search).not.toContain('tok_')

      if (url.pathname === '/api/device/start') {
        return new Response(
          JSON.stringify({ device: 'dev_secret_123', code: 'AB12CD34EF', expiresIn: 300 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.pathname === '/api/device/poll') {
        pollCount += 1
        if (pollCount === 1) {
          return new Response(JSON.stringify({ state: 'pending' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
        return new Response(
          JSON.stringify({
            state: 'approved',
            token: 'tok_hr_secret_90days_abcdef123456',
            owner: '朱鹏',
            expiresAt: tokenExpiresAt
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.pathname === '/api/agent/identity') {
        if (forceForbidden) {
          return new Response(JSON.stringify({ error: '需要 HR 身份' }), { status: 403 })
        }
        expect(headers.get('authorization')).toBe('Bearer tok_hr_secret_90days_abcdef123456')
        return new Response(
          JSON.stringify({
            id: 'u_hr_1',
            name: '朱鹏',
            role: 'hr',
            device: 'agent_1',
            expiresAt: tokenExpiresAt,
            departments: ['电镜', '物性']
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.pathname === '/api/skill-bundle/meta') {
        if (forceForbidden) {
          return new Response(JSON.stringify({ error: '需要 HR 身份' }), { status: 403 })
        }
        return new Response(
          JSON.stringify({
            available: true,
            name: DEFAULT_COMMISSION_SKILL_NAME,
            version: '1.3.0',
            sha256: validZipSha,
            sizeBytes: validZip.byteLength,
            fileCount: 4,
            downloadPath: '/api/skill-bundle/download'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.pathname === '/api/skill-bundle/download') {
        expect(headers.get('authorization')).toBe('Bearer tok_hr_secret_90days_abcdef123456')
        return new Response(tamperDownload ? Buffer.from('corrupted-zip-bytes') : validZip, {
          status: 200,
          headers: {
            'content-type': 'application/zip',
            'x-bundle-sha256': validZipSha,
            'cache-control': 'no-store'
          }
        })
      }
      return new Response('not found', { status: 404 })
    }

    // Horizon status has expired short-lived access_expires_at (past!) but valid absolute_expires_at (+60 days) -> MUST stay GREEN!
    const { executor, recordedCommands } = createFakeKeyringAndPythonExecutor({
      keyringStore,
      horizonStatusPayload: {
        status: 'ok',
        authorized: true,
        permissions: 'same_as_horizon_api_key',
        access_expires_at: Math.floor(nowMs / 1000) - 3600,
        absolute_expires_at: '2027-02-07T10:00:00+08:00',
        persistent: true
      }
    })

    const mgr = new CommissionRuntimeManager({
      homeDir: tmpHome,
      dshHome,
      fetchImpl: mockFetch,
      commandExecutor: executor,
      openExternalUrl: async (u) => {
        openedUrls.push(u)
      },
      pollIntervalMs: 25,
      now: () => nowMs
    })

    // 1. Before auth: platform is disconnected (red)
    const before = await mgr.getStatus(true)
    expect(before.platform.state).toBe('disconnected')
    expect(before.platform.tone).toBe('red')
    expect(before.skill.installed).toBe(false)

    // 2. Start Device Flow -> browser opens approve URL -> background poll saves token into keyring
    const flow = await mgr.startPlatformAuth({ openBrowser: true })
    expect(flow.code).toBe('AB12CD34EF')
    expect(flow.approveUrl).toBe(`${DEFAULT_COMMISSION_ORIGIN}/#agents?code=AB12CD34EF`)
    expect(openedUrls).toEqual([flow.approveUrl])

    await new Promise((r) => setTimeout(r, 120))
    const storedRaw = keyringStore.get(`${COMMISSION_KEYRING_SERVICE}::${DEFAULT_COMMISSION_ORIGIN}`)
    expect(storedRaw).toBeTruthy()
    const storedJson = JSON.parse(storedRaw!) as Record<string, unknown>
    expect(storedJson.owner).toBe('朱鹏')
    expect(storedJson.origin).toBe(DEFAULT_COMMISSION_ORIGIN)
    expect(storedJson.token).toBe('tok_hr_secret_90days_abcdef123456')

    // Ensure token NEVER appeared in any process argv
    for (const cmd of recordedCommands) {
      expect(cmd.args.join(' ')).not.toContain('tok_hr_secret')
    }
    // Ensure NO Origin header was ever sent to commission.ciqtek.com
    expect(seenOrigins.every((o) => o === null)).toBe(true)

    // 3. Verified status shows green platform + updateAvailable skill
    const authed = await mgr.getStatus(true)
    expect(authed.platform.state).toBe('connected')
    expect(authed.platform.tone).toBe('green')
    expect(authed.platform.ownerName).toBe('朱鹏')
    expect(authed.platform.daysRemaining).toBeGreaterThan(80)
    expect(authed.skill.updateAvailable).toBe(true)

    // 4. Tampered download MUST be rejected by SHA-256 verification before install
    tamperDownload = true
    await expect(mgr.updateSkillBundle()).rejects.toMatchObject({
      code: 'SKILL_BUNDLE_SHA256_MISMATCH',
      status: 422
    })
    expect(fsSync.existsSync(path.join(mgr.getSkillInstallDir(), 'SKILL.md'))).toBe(false)

    // 5. Valid authenticated download installs atomically, writes .bundle-meta.json, unlocks Horizon status!
    tamperDownload = false
    const updated = await mgr.updateSkillBundle()
    expect(updated.ok).toBe(true)
    expect(updated.version).toBe('1.3.0')
    expect(updated.sha256).toBe(validZipSha)
    expect(fsSync.existsSync(path.join(mgr.getSkillInstallDir(), '.bundle-meta.json'))).toBe(true)

    const afterInstall = await mgr.getStatus(true)
    expect(afterInstall.skill.installed).toBe(true)
    expect(afterInstall.skill.localVersion).toBe('1.3.0')
    expect(afterInstall.skill.updateAvailable).toBe(false)
    // Horizon MUST stay green even though short-lived access_expires_at is expired!
    expect(afterInstall.horizon.scriptInstalled).toBe(true)
    expect(afterInstall.horizon.state).toBe('connected')
    expect(afterInstall.horizon.tone).toBe('green')

    // 6. Non-HR 403 clearly reports forbidden_non_hr and blocks skill download
    forceForbidden = true
    const forbiddenStatus = await mgr.getStatus(true)
    expect(forbiddenStatus.platform.state).toBe('forbidden_non_hr')
    expect(forbiddenStatus.platform.tone).toBe('red')
    await expect(mgr.updateSkillBundle()).rejects.toBeInstanceOf(CommissionRuntimeError)

    mgr.dispose()
  })

  it('creates built-in @commission template AND smoothly upgrades existing Stage 1 @xs with dedicated sales-commission workspace + 33 denied tools', async () => {
    const tmpHome = await makeTempDir('comm-ensure-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const botsCache = path.join(dshHome, 'cache', 'bots')
    await fs.mkdir(botsCache, { recursive: true })

    // Seed Stage 1 existing `@xs` bot (empty tools.deny, empty skills, no workdir)
    await fs.writeFile(
      path.join(botsCache, 'bots.json'),
      JSON.stringify({
        version: 5,
        bots: [
          {
            id: 'bot-stage1-xs',
            name: '销售提成专员',
            handle: 'xs',
            role: 'bot',
            avatar: { kind: 'initials', color: '#3b82f6' },
            skills: [],
            tools: { deny: [] },
            sessionId: 'sess-old-xs'
          }
        ]
      })
    )

    const mgr = new CommissionRuntimeManager({ homeDir: tmpHome, dshHome })
    // Seed real DSH storages/workspace.json showing Stage 1 @xs still sitting inside zhiyu-recruiting
    await fs.mkdir(path.join(dshHome, 'storages'), { recursive: true })
    await fs.writeFile(
      path.join(dshHome, 'storages', 'workspace.json'),
      JSON.stringify({
        tables: {
          workspaces: {
            ws1: {
              path: path.join(tmpHome, 'Documents', 'deepseek-harness', 'zhiyu-recruiting'),
              title: '知遇招聘项目',
              sessionIds: ['sess-old-xs']
            }
          }
        }
      })
    )
    const beforeWs = mgr.getWorkspaceIsolationStatus()
    expect(beforeWs.sessionStillInRecruitingWorkspace).toBe(true)
    expect(beforeWs.recruitingToolsDenied).toBe(false)

    const upgraded = await mgr.ensureCommissionBot({ applyVisualDefaults: true })
    expect(upgraded.action).toBe('upgraded')
    expect(upgraded.botId).toBe('bot-stage1-xs')
    expect(upgraded.handle).toBe('xs')
    expect(upgraded.deniedToolCount).toBe(59)
    expect(upgraded.cordisWorkdirUpdated).toBe(true)

    // Verify dedicated persistent workspace directory & AGENTS.md created
    expect(fsSync.existsSync(path.join(mgr.getWorkspaceDir(), 'AGENTS.md'))).toBe(true)
    expect(fsSync.existsSync(path.join(mgr.getWorkspaceDir(), 'exports'))).toBe(true)
    expect(fsSync.existsSync(path.join(mgr.getWorkspaceDir(), 'reports'))).toBe(true)

    // Verify bots.json preserved Stage 1 bot id/sessionId while upgrading tools.deny + skill + TC emerald avatar
    const savedBots = JSON.parse(await fs.readFile(path.join(botsCache, 'bots.json'), 'utf8')) as {
      bots: Array<{
        id: string
        handle: string
        sessionId: string
        avatar: { color: string; text: string }
        tools: { deny: string[] }
        skills: Array<{ name: string; source: string }>
      }>
    }
    const xs = savedBots.bots.find((b) => b.id === 'bot-stage1-xs')
    expect(xs?.sessionId).toBe('sess-old-xs')
    expect(xs?.avatar).toEqual({ kind: 'initials', color: '#10b981', text: 'TC' })
    expect(xs?.tools.deny).toHaveLength(59)
    expect(xs?.skills.some((s) => s.name === DEFAULT_COMMISSION_SKILL_NAME && s.source === 'dsh')).toBe(
      true
    )

    // Verify cordis.patch.yml maps both `commission` and `xs` to sales-commission
    const patchRaw = await fs.readFile(mgr.getCordisPatchPath(), 'utf8')
    const workdirs = readCordisBotsWorkdirsFromYaml(patchRaw)
    expect(workdirs.commission).toBe(mgr.getWorkspaceDir())
    expect(workdirs.xs).toBe(mgr.getWorkspaceDir())

    // Also test fresh creation when no Commission Bot exists
    const tmpHome2 = await makeTempDir('comm-fresh-home-')
    const mgr2 = new CommissionRuntimeManager({ homeDir: tmpHome2 })
    const created = await mgr2.ensureCommissionBot()
    expect(created.action).toBe('created')
    expect(created.handle).toBe('commission')
    expect(created.deniedToolCount).toBe(59)
  })

  it('exposes /api/recruiting/commission/* HTTP routes, identifies Commission Bot headers strictly, and renders CommissionConnectionsPanel cleanly', async () => {
    const tmpHome = await makeTempDir('comm-http-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const keyringStore = new Map<string, string>()
    const { executor } = createFakeKeyringAndPythonExecutor({ keyringStore })

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(tmpHome, 'wb'),
      liepinSessionPath: path.join(tmpHome, 'liepin.json'),
      cliExecutor: vi.fn(),
      commissionOptions: {
        homeDir: tmpHome,
        dshHome,
        commandExecutor: executor,
        fetchImpl: async () => new Response('{}', { status: 200 })
      }
    })

    // 1. Ensure Commission Bot via HTTP API
    const ensureRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/commission/bot/ensure',
      body: { applyVisualDefaults: true }
    })
    expect(ensureRes.status).toBe(200)
    const ensureBody = ensureRes.body as { ok: boolean; action: string; handle: string; deniedToolCount: number }
    expect(ensureBody.ok).toBe(true)
    expect(ensureBody.action).toBe('created')
    expect(ensureBody.handle).toBe('commission')
    expect(ensureBody.deniedToolCount).toBe(59)

    // 2. Fetch unified status via HTTP API
    const statusRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '0' }
    })
    expect(statusRes.status).toBe(200)
    const statusData = (statusRes.body as { data: CommissionStatusResponse }).data
    expect(statusData.workspace.botHandle).toBe('commission')
    expect(statusData.workspace.recruitingToolsDenied).toBe(true)
    expect(statusData.workspace.cordisWorkdirConfigured).toBe(true)
    expect(statusData.platform.state).toBe('disconnected')
    expect(statusData.horizon.state).toBe('disconnected')
    host.dispose()

    // 3. Strict Bot-detail classifier (matches @commission / @xs, never @zp / @liepin)
    const makeFakeDetail = (monoText: string, titleText: string) =>
      ({
        textContent: `${titleText} ${monoText}`,
        querySelector: (sel: string) =>
          sel === 'header'
            ? {
                textContent: `${titleText} ${monoText}`,
                querySelectorAll: (s: string) =>
                  s === '.dshb-mono' ? [{ textContent: monoText }] : []
              }
            : null,
        querySelectorAll: (s: string) => (s === '.dshb-mono' ? [{ textContent: monoText }] : [])
      }) as unknown as HTMLElement

    expect(isCommissionBotDetail(makeFakeDetail('@commission', '销售提成专员'))).toBe(true)
    expect(isCommissionBotDetail(makeFakeDetail('@xs', '销售提成专员'))).toBe(true)
    expect(isCommissionBotDetail(makeFakeDetail('@zp', '招聘总控'))).toBe(false)
    expect(isCommissionBotDetail(makeFakeDetail('@liepin', '猎聘寻聘专员'))).toBe(false)
    expect(BOTS_COMMISSION_HEADER_ATTR).toBe('data-dsh-bots-commission-header-status')
    expect(BOTS_COMMISSION_CONNECTIONS_ATTR).toBe('data-dsh-bots-commission-connections')
    expect(BOTS_COMMISSION_TEMPLATE_ATTR).toBe('data-dsh-bots-commission-template-chip')

    // 4. Server-render CommissionConnectionsPanel with rich state (connected platform + expiring Horizon + update available)
    const mockStatus: CommissionStatusResponse = {
      ...statusData,
      platform: {
        ...statusData.platform,
        state: 'connected',
        tone: 'green',
        connected: true,
        ownerName: '朱鹏',
        departments: ['电镜', '传感', '物性'],
        daysRemaining: 89,
        expiresAt: '2027-03-09T10:00:00+08:00',
        message: '已连接（朱鹏 · 剩余 89 天）'
      },
      horizon: {
        ...statusData.horizon,
        state: 'expiring_soon',
        tone: 'amber',
        connected: true,
        scriptInstalled: true,
        daysRemaining: 9,
        absoluteExpiresAt: '2026-12-18T10:00:00+08:00',
        message: 'Horizon 已连接，授权将于 9 天内到期'
      },
      skill: {
        ...statusData.skill,
        installed: true,
        localVersion: '1.2.0',
        localSha256: 'a'.repeat(64),
        remoteAvailable: true,
        remoteVersion: '1.3.0',
        remoteSha256: 'b'.repeat(64),
        remoteFileCount: 47,
        remoteSizeBytes: 11382955,
        updateAvailable: true
      }
    }

    const html = renderToStaticMarkup(
      createElement(CommissionConnectionsPanel, {
        apiClient: {} as RecruitingApiClient,
        initialStatus: mockStatus
      })
    )
    expect(html).toContain('独立持续文件工作区')
    expect(html).toContain('销售提成中台（OneID）')
    expect(html).toContain('朱鹏')
    expect(html).toContain('电镜 / 传感 / 物性')
    expect(html).toContain('Horizon（合同/回款只读取数）')
    expect(html).toContain('即将到期（剩 9 天）')
    expect(html).toContain('sales-commission-ai-rules')
    expect(html).toContain('有新版可热更新')
    expect(html).toContain('政策原件绝不随桌面端安装包静态分发')

    // 5. Server-render embedded CommissionPlatformTab (Zhiyu-parity isolated browser view)
    const tabHtml = renderToStaticMarkup(
      createElement(CommissionPlatformTab, {
        apiClient: {
          startCommissionAuth: async () => ({
            flowId: 'f1',
            state: 'pending',
            code: 'ABCDE12345',
            approveUrl: 'https://commission.ciqtek.com/#agents?code=ABCDE12345',
            expiresAt: '2026-12-10T16:00:00Z',
            message: 'pending'
          })
        } as unknown as RecruitingApiClient,
        initialStatus: mockStatus
      })
    )
    expect(tabHtml).toContain(COMMISSION_BROWSER_PARTITION)
    expect(tabHtml).toContain('回首页')
    expect(tabHtml).toContain('重新授权')
    expect(tabHtml).toContain('浏览器打开')
    expect(tabHtml).toContain('电镜/传感/物性')
  })

  it('deduplicates keyring reads in getStatus(), respects explicit server expiresAt:null, and avoids false updateAvailable on matching v1.3.0 without .bundle-meta.json', async () => {
    const tmpHome = await makeTempDir('comm-dedup-home-')
    const dshHome = path.join(tmpHome, '.dsh')
    const skillDir = path.join(dshHome, 'skills', DEFAULT_COMMISSION_SKILL_NAME)
    await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: sales-commission-ai-rules\nversion: 1.3.0\n---\n# Manual v1.3.0\n',
      'utf8'
    )
    await fs.writeFile(path.join(skillDir, 'scripts', 'horizon_runtime.py'), '# stub\n', 'utf8')
    await fs.writeFile(
      path.join(skillDir, 'scripts', 'horizon_runtime.manifest.json'),
      JSON.stringify({ client_id: HORIZON_DEFAULT_CLIENT_ID }),
      'utf8'
    )

    const keyringStore = new Map<string, string>()
    keyringStore.set(
      `${COMMISSION_KEYRING_SERVICE}::${DEFAULT_COMMISSION_ORIGIN}`,
      JSON.stringify({
        authorizedAt: '2026-12-10T14:50:34',
        expiresAt: '2027-03-10T14:50:34+08:00',
        label: 'test',
        origin: DEFAULT_COMMISSION_ORIGIN,
        owner: '朱鹏',
        token: 'tok_hr_permanent_001'
      })
    )

    const { executor, recordedCommands } = createFakeKeyringAndPythonExecutor({
      keyringStore,
      horizonStatusPayload: { status: 'ok', authorized: false }
    })

    let remoteSkillVersion = '1.3.0'
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/agent/identity')) {
        return new Response(
          JSON.stringify({
            id: 'u-perm',
            name: '朱鹏',
            role: 'hr',
            device: 'dev-perm',
            departments: ['电镜', '传感', '物性'],
            expiresAt: null
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/skill-bundle/meta')) {
        return new Response(
          JSON.stringify({
            available: true,
            version: remoteSkillVersion,
            sha256: 'c'.repeat(64),
            sizeBytes: 11403873,
            fileCount: 49
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }

    const mgr = new CommissionRuntimeManager({
      homeDir: tmpHome,
      dshHome,
      fetchImpl: fakeFetch,
      commandExecutor: executor,
      now: () => Date.parse('2026-12-10T07:00:00Z')
    })

    const st = await mgr.getStatus(true)
    const keyringGetCount = recordedCommands.filter((c) =>
      c.args.some((a) => a.includes('keyring.get_password'))
    ).length
    // Keyring MUST be read ONCE per getStatus() call and shared between platform & skill checks
    expect(keyringGetCount).toBe(1)

    // Explicit server `expiresAt: null` must NOT fall back to stale local `cred.expiresAt`
    expect(st.platform.state).toBe('connected')
    expect(st.platform.tone).toBe('green')
    expect(st.platform.expiresAt).toBeNull()
    expect(st.platform.daysRemaining).toBeNull()
    expect(st.platform.departments).toEqual(['电镜', '传感', '物性'])

    // External v1.3.0 without .bundle-meta.json matches remote v1.3.0 -> updateAvailable MUST be false
    expect(st.skill.installed).toBe(true)
    expect(st.skill.localVersion).toBe('1.3.0')
    expect(st.skill.localSha256).toBeNull()
    expect(st.skill.updateAvailable).toBe(false)

    // When remote upgrades to 1.4.0, updateAvailable flips to true
    remoteSkillVersion = '1.4.0'
    const stNewer = await mgr.getStatus(true)
    expect(stNewer.skill.updateAvailable).toBe(true)

    mgr.dispose()
  })

  it('caches keyring/horizon/runtime across repeated 25s passive polls and single-flight deduplicates concurrent probes', async () => {
    const tmpHome = await makeTempDir('comm-cache-dedup-')
    const dshHome = path.join(tmpHome, '.dsh')
    const skillDir = path.join(dshHome, 'skills', DEFAULT_COMMISSION_SKILL_NAME)
    await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: sales-commission-ai-rules\nversion: 1.3.0\n---\n',
      'utf8'
    )
    await fs.writeFile(path.join(skillDir, 'scripts', 'horizon_runtime.py'), '# stub\n', 'utf8')
    await fs.writeFile(
      path.join(skillDir, 'scripts', 'horizon_runtime.manifest.json'),
      JSON.stringify({ client_id: HORIZON_DEFAULT_CLIENT_ID }),
      'utf8'
    )

    const keyringStore = new Map<string, string>([
      [
        `${COMMISSION_KEYRING_SERVICE}::${DEFAULT_COMMISSION_ORIGIN}`,
        JSON.stringify({
          authorizedAt: '2026-12-10T10:00:00',
          expiresAt: '2027-03-10T10:00:00+08:00',
          label: 'test',
          origin: DEFAULT_COMMISSION_ORIGIN,
          owner: '朱鹏',
          token: 'tok_hr_cached_001'
        })
      ]
    ])

    let nowMs = Date.parse('2026-12-11T08:00:00Z')
    const recorded: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = []
    const base = createFakeKeyringAndPythonExecutor({
      keyringStore,
      horizonStatusPayload: {
        status: 'ok',
        authorized: true,
        absolute_expires_at: '2027-02-10T10:00:00+08:00',
        persistent: true
      }
    })
    const delayedExecutor: CommissionCommandExecutor = async (cmd, args, opts) => {
      recorded.push({ cmd, args, stdin: opts?.stdin })
      await new Promise((r) => setTimeout(r, 25))
      return base.executor(cmd, args, opts)
    }

    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/agent/identity')) {
        return new Response(
          JSON.stringify({
            id: 'u1',
            name: '朱鹏',
            role: 'hr',
            device: 'd1',
            departments: ['电镜'],
            expiresAt: '2027-03-10T10:00:00+08:00'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/skill-bundle/meta')) {
        return new Response(
          JSON.stringify({ available: true, version: '1.3.0', sha256: 'a'.repeat(64) }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(tmpHome, 'wb'),
      liepinSessionPath: path.join(tmpHome, 'liepin.json'),
      cliExecutor: vi.fn(),
      commissionOptions: {
        homeDir: tmpHome,
        dshHome,
        commandExecutor: delayedExecutor,
        fetchImpl: fakeFetch,
        now: () => nowMs
      }
    })

    // 1. Fire 8 concurrent passive status calls (mixed verify=1 and verify=0) -> single-flight deduplicated!
    const concurrentResults = await Promise.all([
      ...Array.from({ length: 6 }, () =>
        host.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/commission/status',
          query: { verify: '1' }
        })
      ),
      ...Array.from({ length: 2 }, () =>
        host.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/commission/status',
          query: { verify: '0' }
        })
      )
    ])
    for (const res of concurrentResults) {
      expect(res.status).toBe(200)
      const data = (res.body as { data: CommissionStatusResponse }).data
      expect(data.platform.connected).toBe(true)
      expect(data.horizon.connected).toBe(true)
      expect(data.keychainGuard?.blocked).toBe(false)
    }

    const countRuntime = () => recorded.filter((c) => c.args.some((a) => a.includes('sys.version_info'))).length
    const countKeyringGet = () =>
      recorded.filter((c) => c.args.some((a) => a.includes('keyring.get_password'))).length
    const countHorizon = () =>
      recorded.filter((c) => c.args.some((a) => a.includes('horizon_runtime.py'))).length

    expect(countRuntime()).toBe(1)
    expect(countKeyringGet()).toBe(1)
    expect(countHorizon()).toBe(1)

    // Verify passive keyring read explicitly requested nonInteractive: true
    const firstKeyringCall = recorded.find((c) => c.args.some((a) => a.includes('keyring.get_password')))
    expect(JSON.parse(firstKeyringCall?.stdin || '{}').nonInteractive).toBe(true)

    // 2. Simulate 12 consecutive 25-second passive polls (5 minutes elapsed) -> ZERO new subprocesses!
    const totalBeforePolls = recorded.length
    for (let i = 0; i < 12; i += 1) {
      nowMs += 25_000
      const pollRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/commission/status',
        query: { verify: i % 2 === 0 ? '1' : '0' }
      })
      expect(pollRes.status).toBe(200)
      const data = (pollRes.body as { data: CommissionStatusResponse }).data
      expect(data.fromCache).toBe(true)
      expect(data.platform.connected).toBe(true)
      expect(data.horizon.connected).toBe(true)
    }
    expect(recorded.length).toBe(totalBeforePolls)
    expect(countRuntime()).toBe(1)
    expect(countKeyringGet()).toBe(1)
    expect(countHorizon()).toBe(1)

    host.dispose()
  })

  it('trips keychain circuit breaker on lock/denial/timeout with ZERO subprocess retries during cooldown, and recovers on explicit force=1 / authorize / logout', async () => {
    const tmpHome = await makeTempDir('comm-breaker-')
    const dshHome = path.join(tmpHome, '.dsh')
    const skillDir = path.join(dshHome, 'skills', DEFAULT_COMMISSION_SKILL_NAME)
    await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true })
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: sales-commission-ai-rules\nversion: 1.3.0\n---\n',
      'utf8'
    )
    await fs.writeFile(path.join(skillDir, 'scripts', 'horizon_runtime.py'), '# stub\n', 'utf8')
    await fs.writeFile(
      path.join(skillDir, 'scripts', 'horizon_runtime.manifest.json'),
      JSON.stringify({ client_id: HORIZON_DEFAULT_CLIENT_ID }),
      'utf8'
    )

    const keyringStore = new Map<string, string>([
      [
        `${COMMISSION_KEYRING_SERVICE}::${DEFAULT_COMMISSION_ORIGIN}`,
        JSON.stringify({
          authorizedAt: '2026-12-10T10:00:00',
          expiresAt: '2027-03-10T10:00:00+08:00',
          label: 'test',
          origin: DEFAULT_COMMISSION_ORIGIN,
          owner: '朱鹏',
          token: 'tok_hr_recovered_001'
        })
      ]
    ])

    let nowMs = Date.parse('2026-12-11T08:00:00Z')
    let keychainMode: 'locked' | 'timeout_horizon' | 'ok' = 'locked'
    const recorded: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = []
    const base = createFakeKeyringAndPythonExecutor({
      keyringStore,
      horizonStatusPayload: {
        status: 'ok',
        authorized: true,
        absolute_expires_at: '2027-02-10T10:00:00+08:00',
        persistent: true
      }
    })

    const faultExecutor: CommissionCommandExecutor = async (cmd, args, opts) => {
      recorded.push({ cmd, args, stdin: opts?.stdin })
      if (args.some((a) => a.includes('keyring.get_password'))) {
        const req = JSON.parse(opts?.stdin || '{}') as { action?: string }
        if (req.action === 'get' && keychainMode === 'locked') {
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              code: 'keychain_interaction_required',
              message: '(-25308, User interaction is not allowed)'
            }),
            stderr: ''
          }
        }
      }
      if (args.some((a) => a.includes('horizon_runtime.py')) && args.includes('status')) {
        if (keychainMode === 'timeout_horizon') {
          throw new CommissionRuntimeError('COMMAND_TIMEOUT', '执行超时：uv', 504)
        }
      }
      return base.executor(cmd, args, opts)
    }

    let devicePollTicks = 0
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/agent/identity')) {
        return new Response(
          JSON.stringify({
            id: 'u1',
            name: '朱鹏',
            role: 'hr',
            device: 'd1',
            departments: ['电镜'],
            expiresAt: '2027-03-10T10:00:00+08:00'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/skill-bundle/meta')) {
        return new Response(
          JSON.stringify({ available: true, version: '1.3.0', sha256: 'a'.repeat(64) }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/device/start')) {
        return new Response(
          JSON.stringify({ device: 'dev_reauth', code: 'REAUTH1234', expiresIn: 300 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (url.endsWith('/api/device/poll')) {
        devicePollTicks += 1
        return new Response(
          JSON.stringify({
            state: 'approved',
            token: `tok_hr_reauth_${devicePollTicks}`,
            owner: '朱鹏',
            expiresAt: '2027-03-15T10:00:00+08:00'
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(tmpHome, 'wb'),
      liepinSessionPath: path.join(tmpHome, 'liepin.json'),
      cliExecutor: vi.fn(),
      commissionOptions: {
        homeDir: tmpHome,
        dshHome,
        commandExecutor: faultExecutor,
        fetchImpl: fakeFetch,
        openExternalUrl: async () => undefined,
        pollIntervalMs: 20,
        keychainCooldownMs: 10 * 60 * 1000,
        now: () => nowMs
      }
    })

    // 1. First passive poll hits keychain lock/denial -> trips breaker and skips horizon_runtime.py
    const blockedRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1' }
    })
    expect(blockedRes.status).toBe(200)
    const blockedData = (blockedRes.body as { data: CommissionStatusResponse }).data
    expect(blockedData.keychainGuard?.blocked).toBe(true)
    expect(blockedData.platform.state).toBe('error')
    expect(blockedData.platform.tone).toBe('amber')
    expect(blockedData.platform.message).toContain('系统钥匙串未解锁或已拒绝读取')
    expect(blockedData.horizon.state).toBe('error')
    expect(blockedData.horizon.tone).toBe('amber')
    expect(recorded.filter((c) => c.args.some((a) => a.includes('horizon_runtime.py')))).toHaveLength(0)

    // Render UI components in keychain-blocked state to verify clear Chinese hint & retry action
    const panelHtml = renderToStaticMarkup(
      createElement(CommissionConnectionsPanel, {
        apiClient: {} as RecruitingApiClient,
        initialStatus: blockedData
      })
    )
    expect(panelHtml).toContain('钥匙串待解锁')
    expect(panelHtml).toContain('刷新重试')
    const tabHtml = renderToStaticMarkup(
      createElement(CommissionPlatformTab, {
        apiClient: {} as RecruitingApiClient,
        initialStatus: blockedData
      })
    )
    expect(tabHtml).toContain('钥匙串待解锁')

    // 2. Subsequent passive 25s polls during 10-minute cooldown invoke ZERO subprocesses (even after keychain is unlocked!)
    keychainMode = 'ok'
    const countAfterTrip = recorded.length
    for (let i = 0; i < 8; i += 1) {
      nowMs += 25_000
      const pollRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/commission/status',
        query: { verify: '1' }
      })
      const pollData = (pollRes.body as { data: CommissionStatusResponse }).data
      expect(pollData.keychainGuard?.blocked).toBe(true)
      expect(pollData.fromCache).toBe(true)
    }
    expect(recorded.length).toBe(countAfterTrip)

    // 3. Explicit manual force refresh (`?force=1`) immediately clears breaker & cache and passes nonInteractive: false
    const forcedRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1', force: '1' }
    })
    const forcedData = (forcedRes.body as { data: CommissionStatusResponse }).data
    expect(forcedData.keychainGuard?.blocked).toBe(false)
    expect(forcedData.platform.connected).toBe(true)
    expect(forcedData.horizon.connected).toBe(true)
    const forcedKeyringCall = [...recorded]
      .reverse()
      .find((c) => c.args.some((a) => a.includes('keyring.get_password')))
    expect(JSON.parse(forcedKeyringCall?.stdin || '{}').nonInteractive).toBe(false)

    // 4. Logout immediately invalidates cache so next passive poll reflects disconnected cleanly
    const logoutRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/commission/auth/logout',
      body: {}
    })
    expect(logoutRes.status).toBe(200)
    const afterLogoutRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1' }
    })
    const afterLogoutData = (afterLogoutRes.body as { data: CommissionStatusResponse }).data
    expect(afterLogoutData.platform.state).toBe('disconnected')
    expect(afterLogoutData.platform.connected).toBe(false)

    // 5. Timeout on Horizon trips breaker; subsequent passive polls spawn ZERO subprocesses until cooldown expires
    keychainMode = 'timeout_horizon'
    const timeoutRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1', force: '1' }
    })
    const timeoutData = (timeoutRes.body as { data: CommissionStatusResponse }).data
    expect(timeoutData.keychainGuard?.blocked).toBe(true)
    expect(timeoutData.horizon.state).toBe('error')
    expect(timeoutData.horizon.tone).toBe('amber')

    const countAfterHorizonTimeout = recorded.length
    nowMs += 25_000
    const duringCooldownRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1' }
    })
    expect((duringCooldownRes.body as { data: CommissionStatusResponse }).data.keychainGuard?.blocked).toBe(true)
    expect(recorded.length).toBe(countAfterHorizonTimeout)

    // 6. Explicit Authorize immediately clears breaker and invalidates cache on approval
    keychainMode = 'ok'
    const authRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/commission/auth/start',
      body: { openBrowser: false }
    })
    expect(authRes.status).toBe(200)
    await new Promise((r) => setTimeout(r, 80))

    const afterAuthRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/commission/status',
      query: { verify: '1' }
    })
    const afterAuthData = (afterAuthRes.body as { data: CommissionStatusResponse }).data
    expect(afterAuthData.keychainGuard?.blocked).toBe(false)
    expect(afterAuthData.platform.connected).toBe(true)
    expect(afterAuthData.horizon.connected).toBe(true)

    host.dispose()
  })

  it('prefers dedicated fixed commission venv Python binary over uv when present to avoid ephemeral ACL churn', async () => {
    const tmpHome = await makeTempDir('comm-fixed-venv-')
    const dshHome = path.join(tmpHome, '.dsh')
    const fixedPy = path.join(tmpHome, '.local', 'share', 'zhiyu-commission', 'venv', 'bin', 'python')
    await fs.mkdir(path.dirname(fixedPy), { recursive: true })
    await fs.writeFile(fixedPy, '#!/bin/sh\n', 'utf8')

    const keyringStore = new Map<string, string>()
    const { executor, recordedCommands } = createFakeKeyringAndPythonExecutor({ keyringStore })
    const mgr = new CommissionRuntimeManager({
      homeDir: tmpHome,
      dshHome,
      commandExecutor: executor,
      fetchImpl: async () => new Response('{}', { status: 200 })
    })

    const runtime = await mgr.detectPythonRuntime()
    expect(runtime.available).toBe(true)
    expect(runtime.mode).toBe('python')
    expect(runtime.command).toBe(fixedPy)
    expect(recordedCommands).toHaveLength(1)
    expect(recordedCommands[0].cmd).toBe(fixedPy)

    mgr.dispose()
  })
})

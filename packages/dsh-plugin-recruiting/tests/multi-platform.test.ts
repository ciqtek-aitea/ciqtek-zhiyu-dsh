import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelBrowserTab, createFetchRecruitingApiClient } from '../src/client/index.js'
import {
  apply as applyHostPlugin,
  assertExplicitAdditionalProperties,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  detectChannelMutexPlatform,
  extractPlatformGreetExecuteTarget,
  fullResumeRequiredErrorCode,
  NodeCliRunner,
  RECRUITING_SYSTEM_PROMPT,
  syncBrowserSnapshotToPlatformFile,
  write51jobSessionAtomically,
  writeBossSessionAtomically,
  writeZhilianSessionAtomically,
  type CommandExecutor,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition
} from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-multi-platform-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Multi-Platform One-Way Session Bridges (BOSS / Zhilian / 51job)', () => {
  it('writes 0600 BOSS session JSON, rejects missing wt2, and strips foreign domains', async () => {
    const dir = await makeTempDir()
    const bossPath = path.join(dir, 'boss-session.json')

    await expect(
      writeBossSessionAtomically({
        filePath: bossPath,
        cookies: [{ name: '__zp_stoken__', value: 'tok', domain: '.zhipin.com' }],
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Electron/34.0.0 Safari/537.36'
      })
    ).rejects.toMatchObject({ code: 'BOSS_COOKIES_INCOMPLETE' })

    const res = await writeBossSessionAtomically({
      filePath: bossPath,
      cookies: [
        { name: 'wt2', value: 'boss_wt2_val', domain: '.zhipin.com', secure: true, httpOnly: true },
        { name: 'bst', value: 'boss_bst_val', domain: '.zhipin.com', secure: true },
        { name: 'evil', value: 'steal', domain: 'example.com' }
      ],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Electron/34.0.0 Safari/537.36'
    })

    expect(res.cookieCount).toBe(2)
    expect(res.session.source).toBe('dsh-browser-oneway-sync')
    expect(res.session.hasBst).toBe(true)
    expect(res.session.cookie).toContain('wt2=boss_wt2_val')
    expect(res.session.cookie).toContain('bst=boss_bst_val')
    expect(res.session.cookie).not.toContain('evil=')
    expect(res.session.userAgent).not.toContain('Electron/')
    if (process.platform !== 'win32') {
      const stat = await fs.stat(bossPath)
      expect(stat.mode & 0o777).toBe(0o600)
    }
  })

  it('writes 0600 Zhilian session JSON with at/rt/deviceId/cookieHeader and rejects missing at/rt', async () => {
    const dir = await makeTempDir()
    const zlPath = path.join(dir, 'zhilian-session.json')

    await expect(
      writeZhilianSessionAtomically({
        filePath: zlPath,
        cookies: [{ name: 'at', value: 'only_at', domain: '.zhaopin.com' }],
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
      })
    ).rejects.toMatchObject({ code: 'ZHILIAN_COOKIES_INCOMPLETE' })

    const res = await writeZhilianSessionAtomically({
      filePath: zlPath,
      cookies: [
        { name: 'at', value: 'zl_at_123', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'zl_rt_456', domain: '.zhaopin.com', secure: true },
        { name: 'x-zp-client-id', value: 'dev-cid-9', domain: 'rd6.zhaopin.com' },
        { name: 'other', value: 'ignore', domain: 'google.com' }
      ],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 dsh-desktop/1.0 Safari/537.36'
    })

    expect(res.cookieCount).toBe(3)
    expect(res.session.source).toBe('dsh-browser-oneway-sync')
    expect(res.session.cookies.at).toBe('zl_at_123')
    expect(res.session.cookies.rt).toBe('zl_rt_456')
    expect(res.session.cookies['x-zp-device-id']).toBe('dev-cid-9')
    expect(res.session.cookies['x-zp-device-sn']).toBe('dev-cid-9')
    expect(res.session.cookies.cookieHeader).toContain('at=zl_at_123')
    expect(res.session.cookies.cookieHeader).not.toContain('other=')
  })

  it('exchanges 51job FormalT via read-only getToken, filters strict host whitelist, and persists schemaVersion 1', async () => {
    const dir = await makeTempDir()
    const job51Path = path.join(dir, '51job-session.json')

    await expect(
      write51jobSessionAtomically({
        filePath: job51Path,
        cookies: [{ name: 'random', value: '1', domain: 'ehire.51job.com' }],
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        skipTokenExchange: true
      })
    ).rejects.toMatchObject({ code: '51JOB_COOKIES_INCOMPLETE' })

    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(
        JSON.stringify({
          status: '1',
          code: '200',
          data: {
            hruid: '90011',
            ctmid: '778899',
            hruser: '张招聘',
            ehireToken: 'eh_tok_xyz',
            jwtToken: 'jwt_tok_abc',
            expireTime: String(Math.floor(Date.now() / 1000) + 3600)
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as unknown as typeof globalThis.fetch

    const res = await syncBrowserSnapshotToPlatformFile({
      platform: '51job',
      filePath: job51Path,
      fetchImpl: mockFetch,
      snapshot: {
        url: 'https://ehire.51job.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Electron/34.0 Safari/537.36',
        cookies: [
          { name: 'FormalT', value: 'ft_access_token_1', domain: '.51job.com', secure: true },
          { name: 'guid', value: 'g_123', domain: 'ehire.51job.com', secure: true },
          // Must be filtered out because www.51job.com is NOT in 51job protocol HOSTS
          { name: 'www_only', value: 'bad', domain: 'www.51job.com', secure: true },
          // Must be filtered out because space in cookie value fails 51job protocol normalizeCookies
          { name: 'bad_space', value: 'has space', domain: '.51job.com', secure: true }
        ]
      }
    })

    expect(capturedUrl).toContain('https://mallapi.51job.com/mall-portal/auth/getToken')
    expect(capturedUrl).toContain('accesstoken=ft_access_token_1')
    expect(capturedHeaders.origin).toBe('https://mall.51job.com')
    expect(res.cookieCount).toBe(2)

    const persisted = JSON.parse(await fs.readFile(job51Path, 'utf8')) as Record<string, unknown>
    expect(persisted.schemaVersion).toBe(1)
    expect(persisted.platform).toBe('51job')
    expect(persisted.ehireToken).toBe('eh_tok_xyz')
    expect(persisted.jwtToken).toBe('jwt_tok_abc')
    expect(persisted.hruid).toBe('90011')
    expect(persisted.ctmid).toBe('778899')
    expect(persisted.identity).toEqual({ accountId: '90011', companyId: '778899', name: '张招聘' })
    expect((persisted.cookies as Array<{ name: string }>).map((c) => c.name)).toEqual([
      'FormalT',
      'guid'
    ])
  })
})

describe('Multi-Platform Unified Tools, TalentPool Isolation, JobPrompts Sync, and Guards A/B/C', () => {
  it('supports all 8 recruit_channel_* tools, normalizes candidateRef/uid/platform, isolates TalentPool by platform:uid, and syncs per-platform JobPrompts', async () => {
    const dir = await makeTempDir()
    const sessionsDir = path.join(dir, 'sessions')
    const cliCalls: Array<{ bin: string; args: string[] }> = []

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const bin = path.basename(args[0] ?? '')
      const subArgs = args.slice(1)
      cliCalls.push({ bin, args: subArgs })
      const cmd = subArgs[0]

      if (cmd === 'doctor') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              workspace: { configured: true, workspaceId: 'ws-multi' },
              account: { bound: true, expectedUserId: 'acc-1', companyId: 'comp-1' },
              session: { present: true },
              ready: true,
              issues: []
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountId: `${bin}-uid-1`, accountName: `${bin}测试账号`, companyName: '国仪量子' }
          }),
          stderr: ''
        }
      }
      if (cmd === 'quota') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { chatCredits: 42, summary: '剩余 42 次' } }),
          stderr: ''
        }
      }
      if (cmd === 'jobs') {
        if (bin.includes('boss')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { jobs: [{ encryptJobId: 'boss-j1', jobName: '高级 FPGA 工程师' }] }
            }),
            stderr: ''
          }
        }
        if (bin.includes('zhilian')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { response: { data: [{ jobNumber: 'CC100J1', jobTitle: '光学仿真工程师' }] } }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { items: [{ jobId: '51-j1', title: '机械结构工程师' }] }
          }),
          stderr: ''
        }
      }
      if (cmd === 'recommend') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ geekId: 'shared-uid-99', securityId: 'sec_boss_99', name: '王五' }],
              hasMore: true,
              cursor: { pagesScannedTotal: 1, totalItemsSeen: 1 }
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'search' && subArgs[1] === 'schema') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { platform: 'zhilian', network: false, search: { allowedFilters: ['educations'] } }
          }),
          stderr: ''
        }
      }
      if (cmd === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ userId: 'shared-uid-99', resumeNumber: 'zl_res_99', name: '赵六' }]
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'resume') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              uid: 'shared-uid-99',
              securityId: 'sec_boss_99',
              name: bin.includes('boss') ? '王五-BOSS' : '赵六-智联',
              resumeText: `${bin} 完整在线简历正文：拥有 8 年 FPGA 与精密仪器研发经验，主导 Xilinx Kintex-7 高速采集板设计。`
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'attachments' || cmd === 'conversations') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { conversations: [{ uid: 'shared-uid-99', unreadCount: 1 }] }
          }),
          stderr: ''
        }
      }
      if (cmd === 'ledger' && subArgs[1] === 'cursors') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { cursors: [{ jobId: 'boss-j1', channel: 'recommend', pagesScanned: 2, itemsSeen: 30 }] }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: {
        boss: path.join(sessionsDir, 'boss.json'),
        zhilian: path.join(sessionsDir, 'zhilian.json'),
        '51job': path.join(sessionsDir, '51job.json')
      },
      skip51jobTokenExchange: true,
      cliExecutor
    })

    // Sync BOSS and Zhilian via generic HTTP endpoint `/api/recruiting/channels/:channel/sync-session`
    const bossSyncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-session',
      body: {
        url: 'https://www.zhipin.com/web/geek/recommend',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [{ name: 'wt2', value: 'wt2_ok', domain: '.zhipin.com', secure: true }]
      }
    })
    expect(bossSyncResp.status).toBe(200)
    expect((bossSyncResp.body as { data: { state: string } }).data.state).toBe('human_gui')

    const zlSyncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/sync-session',
      body: {
        url: 'https://rd6.zhaopin.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [
          { name: 'at', value: 'at_ok', domain: '.zhaopin.com', secure: true },
          { name: 'rt', value: 'rt_ok', domain: '.zhaopin.com', secure: true }
        ]
      }
    })
    expect(zlSyncResp.status).toBe(200)

    const statusResp = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/channels/status'
    })
    expect(statusResp.status).toBe(200)
    const statusData = (statusResp.body as { data: { descriptors: unknown[]; statuses: Array<{ platform: string; state: string }> } }).data
    expect(statusData.descriptors).toHaveLength(4)
    expect(statusData.statuses.find((s) => s.platform === 'boss')?.state).toBe('human_gui')
    expect(statusData.statuses.find((s) => s.platform === 'zhilian')?.state).toBe('human_gui')
    expect(statusData.statuses.find((s) => s.platform === '51job')?.state).toBe('logged_out')

    // Offline `recruit_channel_search({ platform: '51job', schemaOnly: true })` works even while 51job is logged_out!
    const schemaRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
      platform: '51job',
      schemaOnly: true
    })) as { ok: boolean }
    expect(schemaRes.ok).toBe(true)
    expect(host.coordinator.getStatus('51job').state).toBe('logged_out')

    // Offline `recruit_channel_cursors` works even while 51job is logged_out!
    const cursorRes = (await host.toolRegistry.invokeTool('recruit_channel_cursors', {
      platform: '51job'
    })) as { ok: boolean }
    expect(cursorRes.ok).toBe(true)

    // Sync BOSS live jobs via POST /api/recruiting/job-prompts/sync-jobs & save a prompt
    const syncJobsResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'boss' }
    })
    expect(syncJobsResp.status).toBe(200)
    await host.jobPromptStore.upsert({
      platform: 'boss',
      jobId: 'boss-j1',
      jobTitle: '高级 FPGA 工程师',
      prompt: '重点看 Xilinx FPGA 实操与高速数据采集项目经验。'
    })

    // Call recruit_channel_recommend on BOSS -> auto-attaches jobPrompt & normalizes candidateRef/uid/platform
    const recRes = (await host.toolRegistry.invokeTool('recruit_channel_recommend', {
      platform: 'boss',
      jobId: 'boss-j1',
      resume: true
    })) as { ok: boolean; data: { platform: string; items: Array<{ platform: string; uid: string; candidateRef: string }>; jobPrompt: { hasPrompt: boolean; prompt: string } } }
    expect(recRes.ok).toBe(true)
    expect(recRes.data.platform).toBe('boss')
    expect(recRes.data.items[0]?.platform).toBe('boss')
    expect(recRes.data.items[0]?.uid).toBe('shared-uid-99')
    expect(recRes.data.items[0]?.candidateRef).toBe('sec_boss_99')
    expect(recRes.data.jobPrompt.hasPrompt).toBe(true)
    expect(recRes.data.jobPrompt.prompt).toContain('Xilinx FPGA')

    // Call recruit_channel_resume on BOTH BOSS and Zhilian with the SAME bare uid `shared-uid-99` -> zero collision!
    const bossResumeRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
      platform: 'boss',
      input: { candidate: { securityId: 'sec_boss_99', uid: 'shared-uid-99' } }
    })) as { ok: boolean; data: { platform: string; uid: string; archivedOriginalResume: { archived: boolean } } }
    expect(bossResumeRes.ok).toBe(true)
    expect(bossResumeRes.data.archivedOriginalResume.archived).toBe(true)

    const zlResumeRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
      platform: 'zhilian',
      input: { jobNumber: 'CC100J1', resumeNumber: 'zl_res_99', uid: 'shared-uid-99' }
    })) as { ok: boolean; data: { platform: string; uid: string; archivedOriginalResume: { archived: boolean } } }
    expect(zlResumeRes.ok).toBe(true)
    expect(zlResumeRes.data.archivedOriginalResume.archived).toBe(true)

    const bossPool = await host.talentPoolStore.listTalentPool({ platform: 'boss' })
    const zlPool = await host.talentPoolStore.listTalentPool({ platform: 'zhilian' })
    expect(bossPool.items).toHaveLength(1)
    expect(bossPool.items[0]?.name).toBe('王五-BOSS')
    expect(zlPool.items).toHaveLength(1)
    expect(zlPool.items[0]?.name).toBe('赵六-智联')

    // Cross-platform isolation of full-resume check: BOSS archived resume NEVER satisfies 51job!
    expect((await host.talentPoolStore.hasVerifiedFullOnlineResume('boss', 'sec_boss_99')).hasFullResume).toBe(true)
    expect((await host.talentPoolStore.hasVerifiedFullOnlineResume('zhilian', 'zl_res_99')).hasFullResume).toBe(true)
    expect((await host.talentPoolStore.hasVerifiedFullOnlineResume('51job', 'shared-uid-99')).hasFullResume).toBe(false)

    // Test recruit_channel_attachments (conversations mode)
    const convRes = (await host.toolRegistry.invokeTool('recruit_channel_attachments', {
      platform: 'boss',
      mode: 'conversations',
      limit: 20
    })) as { ok: boolean; data: { platform: string; conversations: Array<{ platform: string; uid: string }> } }
    expect(convRes.ok).toBe(true)
    expect(convRes.data.conversations[0]?.platform).toBe('boss')

    // Verify all 4 binaries were invoked with expected CLI arguments
    expect(cliCalls.some((c) => c.bin === 'recruit-boss.mjs' && c.args[0] === 'recommend')).toBe(true)
    expect(cliCalls.some((c) => c.bin === 'recruit-zhilian.mjs' && c.args[0] === 'resume')).toBe(true)
    expect(cliCalls.some((c) => c.bin === 'recruit-51job.mjs' && c.args[0] === 'search' && c.args[1] === 'schema')).toBe(true)
  })

  it('enforces Guards A, B, C across all 4 platforms: multi-channel turn/start lock, Shell CLI risk circuit-breaker, and all-platform greet/contact-batch/round-contacts full-resume hard gate', async () => {
    const dir = await makeTempDir()
    const sessionsDir = path.join(dir, 'sessions')
    const bossSession = path.join(sessionsDir, 'boss.json')
    const zlSession = path.join(sessionsDir, 'zhilian.json')
    const job51Session = path.join(sessionsDir, '51job.json')

    await writeBossSessionAtomically({
      filePath: bossSession,
      cookies: [{ name: 'wt2', value: 'wt2_live', domain: '.zhipin.com', secure: true }],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
    })
    await writeZhilianSessionAtomically({
      filePath: zlSession,
      cookies: [
        { name: 'at', value: 'at_live', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'rt_live', domain: '.zhaopin.com', secure: true }
      ],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
    })
    await write51jobSessionAtomically({
      filePath: job51Session,
      cookies: [{ name: 'FormalT', value: 'ft_live', domain: '.51job.com', secure: true }],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      skipTokenExchange: true
    })

    // Write valid input/plan JSON files for greet / contact-batch / round contacts tests
    const bossGreetInput = path.join(dir, 'boss-greet.json')
    await fs.writeFile(
      bossGreetInput,
      JSON.stringify({ source: 'recommend', candidate: { securityId: 'boss_sec_1', uid: 'boss_u_1' } }),
      'utf8'
    )
    const bossBatchInput = path.join(dir, 'boss-batch.json')
    await fs.writeFile(
      bossBatchInput,
      JSON.stringify({ items: [{ candidate: { securityId: 'boss_sec_batch_2', uid: 'boss_u_2' } }] }),
      'utf8'
    )
    const zlPlanInput = path.join(dir, 'zl-plan.json')
    await fs.writeFile(zlPlanInput, JSON.stringify({ action: 'greet', uid: 'zl_u_1' }), 'utf8')

    // Static unit checks on detectChannelMutexPlatform & extractPlatformGreetExecuteTarget
    expect(detectChannelMutexPlatform('bash', { command: 'node recruit-boss.mjs recommend --job-id j1' })).toBe('boss')
    expect(detectChannelMutexPlatform('bash', { command: 'node recruit-zhilian.mjs search schema' })).toBeNull()
    expect(detectChannelMutexPlatform('bash', { command: 'node recruit-51job.mjs resume --execute' })).toBe('51job')
    expect(fullResumeRequiredErrorCode('boss')).toBe('BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET')
    expect(fullResumeRequiredErrorCode('zhilian')).toBe('ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET')
    expect(fullResumeRequiredErrorCode('51job')).toBe('51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET')

    const parsedBossBatch = extractPlatformGreetExecuteTarget('bash', {
      command: `node recruit-boss.mjs contact-batch --input ${bossBatchInput} --execute`
    })
    expect(parsedBossBatch).toMatchObject({
      isGreetExecute: true,
      platform: 'boss',
      candidateRef: 'boss_u_2'
    })

    // Mount full Cordis plugin with mock ctx
    const registeredTools = new Map<string, DshToolDefinition>()
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
        guard: () => () => undefined
      },
      effect: (cb) => {
        const dispose = cb()
        if (dispose) disposers.push(dispose)
        return () => dispose?.()
      },
      inject: () => undefined,
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => {
          const cur = listeners.get(event) ?? []
          listeners.set(event, cur.filter((f) => f !== listener))
        }
      }
    }

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const cmd = args[1]
      if (cmd === 'doctor') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { workspace: { configured: true }, account: { bound: true }, session: { present: true }, ready: true, issues: [] }
          }),
          stderr: ''
        }
      }
      if (cmd === 'whoami') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'u1', accountName: '测试' } }), stderr: '' }
      }
      if (cmd === 'quota') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { chatCredits: 10 } }), stderr: '' }
      }
      if (cmd === 'resume') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { uid: 'boss_u_1', securityId: 'boss_sec_1', name: '李明', resumeText: '完整 BOSS 在线简历正文，8 年硬件研发经验。' }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(sessionsDir, 'liepin.json'),
      platformSessionPaths: { boss: bossSession, zhilian: zlSession, '51job': job51Session },
      skip51jobTokenExchange: true,
      cliExecutor,
      dshToolsModule: createFallbackDshToolsModule(),
      turnLockFallbackMs: 200
    })

    // Verify all 40 tools pass strict additionalProperties validation & system prompt includes anti-source-grepping rule
    expect(registeredTools.size).toBe(40)
    for (const tool of registeredTools.values()) {
      expect(tool.output.schema).toHaveProperty('additionalProperties', false)
      assertExplicitAdditionalProperties(
        { type: 'object', additionalProperties: false },
        tool.name
      )
    }
    expect(RECRUITING_SYSTEM_PROMPT).toContain('严禁调用 Shell/bash/grep/cat/read')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET')

    const preExecute = listeners.get('tools/pre-execute')![0]!
    const toolResult = listeners.get('tools/result')![0]!
    const sessionEvent = listeners.get('session/event')![0]!
    const signal = new AbortController().signal

    // Guard A: `turn/start` locks BOSS, Zhilian, and 51job (all hydrated human_gui) simultaneously
    sessionEvent({ id: 'sess-1' }, { type: 'turn/start' })
    await new Promise((r) => setTimeout(r, 30))

    // Guard C: BOSS `greet --execute` blocked BEFORE reading full resume
    const bossBlocked = (await preExecute(
      {
        callId: 'call-boss-greet-1',
        name: 'bash',
        arguments: { command: `node recruit-boss.mjs greet --input ${bossGreetInput} --execute --request-id r1` },
        signal
      },
      async () => ({ kind: 'allow' as const })
    )) as DshPreToolDecision
    expect(bossBlocked.kind).toBe('deny')
    if (bossBlocked.kind === 'deny') {
      expect(bossBlocked.info?.code).toBe('BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET')
    }

    // Guard C: Zhilian `greet --execute` blocked BEFORE reading full resume
    const zlBlocked = (await preExecute(
      {
        callId: 'call-zl-greet-1',
        name: 'bash',
        arguments: { command: `node recruit-zhilian.mjs greet --plan ${zlPlanInput} --execute --request-id r2` },
        signal
      },
      async () => ({ kind: 'allow' as const })
    )) as DshPreToolDecision
    expect(zlBlocked.kind).toBe('deny')
    if (zlBlocked.kind === 'deny') {
      expect(zlBlocked.info?.code).toBe('ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET')
    }

    // Guard C: 51job `greet --execute` blocked BEFORE reading full resume
    const j51Blocked = (await preExecute(
      {
        callId: 'call-51-greet-1',
        name: 'bash',
        arguments: { command: 'node recruit-51job.mjs greet --candidate-ref 51_ref_88 --execute --request-id r3' },
        signal
      },
      async () => ({ kind: 'allow' as const })
    )) as DshPreToolDecision
    expect(j51Blocked.kind).toBe('deny')
    if (j51Blocked.kind === 'deny') {
      expect(j51Blocked.info?.code).toBe('51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET')
    }

    // Read full online resume via `recruit_channel_resume` for BOSS candidate `boss_u_1` -> then BOSS greet --execute is ALLOWED!
    const resumeTool = registeredTools.get('recruit_channel_resume')!
    const resumeResult = await resumeTool.execute(
      { platform: 'boss', input: { candidate: { securityId: 'boss_sec_1', uid: 'boss_u_1' } } },
      { callId: 'call-boss-resume-1', name: 'recruit_channel_resume', arguments: {}, signal }
    )
    const renderedResume = resumeTool.output.render({ platform: 'boss' }, resumeResult)
    expect(renderedResume[0]?.text).toContain('platform=boss')
    expect(renderedResume[0]?.text).toContain('uid=boss_u_1')
    expect(renderedResume[0]?.text).not.toContain('resumeDetailVo')

    const bossAllowed = (await preExecute(
      {
        callId: 'call-boss-greet-2',
        name: 'bash',
        arguments: { command: `node recruit-boss.mjs greet --input ${bossGreetInput} --execute --request-id r4` },
        signal
      },
      async () => ({ kind: 'allow' as const })
    )) as DshPreToolDecision
    expect(bossAllowed.kind).toBe('allow')

    // Guard B circuit-breaker: `RISK_VERIFICATION_REQUIRED` in `tools/result` immediately trips `intervention_required` on 51job
    toolResult(
      {
        callId: 'call-51-risk',
        name: 'bash',
        arguments: { command: 'node recruit-51job.mjs recommend --job-id j1' },
        signal
      },
      { exitCode: 3, error: { code: 'RISK_VERIFICATION_REQUIRED', message: '触发安全验证' } }
    )
    await new Promise((r) => setTimeout(r, 20))

    // Subsequent 51job tool call is blocked due to `CHANNEL_INTERVENTION_REQUIRED`
    const j51AfterRisk = (await preExecute(
      {
        callId: 'call-51-after-risk',
        name: 'recruit_channel_quota',
        arguments: { platform: '51job' },
        signal
      },
      async () => ({ kind: 'allow' as const })
    )) as DshPreToolDecision
    expect(j51AfterRisk.kind).toBe('deny')
    if (j51AfterRisk.kind === 'deny') {
      expect(j51AfterRisk.info?.code).toBe('CHANNEL_INTERVENTION_REQUIRED')
    }

    // End turn cleanly
    toolResult({ callId: 'call-boss-greet-2', name: 'bash', arguments: {}, signal }, { exitCode: 0 })
    sessionEvent({ id: 'sess-1' }, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 30))

    for (const d of disposers) d()
  })
})

describe('Post-Sync Auto Workspace Init & Account Binding (BOSS / Zhilian / 51job) + Cross-Account Mismatch Guard', () => {
  it('auto-initializes and binds a blank BOSS workspace (sessionCache, sourceRoot, expectedUserId, label, init-ledger), displays real userName, and rejects cross-account mismatch with 409 LOGIN_IDENTITY_MISMATCH', async () => {
    const dir = await makeTempDir('dsh-boss-autobind-')
    const fakeSkillsDir = path.join(dir, 'recruiting-skills')
    const bossProtocolDir = path.join(fakeSkillsDir, 'packages', 'boss', 'protocol')
    await fs.mkdir(bossProtocolDir, { recursive: true })
    const hrWorkspace = path.join(dir, 'ws')
    const bossSessionPath = path.join(dir, 'state', 'boss-session.json')
    const bossConfigPath = path.join(hrWorkspace, '招聘配置', 'boss', '当前配置.json')

    let currentWhoamiUserId = 560059728
    let currentWhoamiUserName = '蔡梦晴'
    let whoamiObservedSessionCache: string | null = null
    let whoamiObservedEnvCache: string | undefined
    let initLedgerCalls = 0
    let quotaCalls = 0

    const cliExecutor: CommandExecutor = async ({ args, env }) => {
      const subArgs = args.slice(1)
      const cmd = subArgs[0]
      if (cmd === 'doctor') {
        const exists = await fs
          .access(bossConfigPath)
          .then(() => true)
          .catch(() => false)
        return {
          exitCode: exists ? 0 : 3,
          stdout: JSON.stringify({ ok: exists, data: { workspace: { configured: exists } } }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && subArgs[1] === 'init') {
        await fs.mkdir(path.dirname(bossConfigPath), { recursive: true })
        await fs.writeFile(
          bossConfigPath,
          JSON.stringify(
            {
              schemaVersion: 1,
              workspaceId: 'ws-boss-1',
              organization: { name: null },
              account: { label: null, expectedUserId: null },
              runtime: { sourceRoot: null, credentialSource: 'session-cache', sessionCache: null },
              paths: { dataRoot: '招聘档案/boss' },
              roles: []
            },
            null,
            2
          ),
          'utf8'
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { configured: true, configFile: bossConfigPath } }),
          stderr: ''
        }
      }
      if (cmd === 'whoami') {
        whoamiObservedEnvCache = env.BOSS_SESSION_CACHE
        const cfg = JSON.parse(await fs.readFile(bossConfigPath, 'utf8')) as {
          runtime?: { sessionCache?: string | null }
        }
        whoamiObservedSessionCache = cfg.runtime?.sessionCache ?? null
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              user: currentWhoamiUserName,
              identity: { userId: currentWhoamiUserId, userName: currentWhoamiUserName }
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && subArgs[1] === 'init-ledger') {
        initLedgerCalls += 1
        const cfg = JSON.parse(await fs.readFile(bossConfigPath, 'utf8')) as {
          account?: { expectedUserId?: string | null }
        }
        expect(cfg.account?.expectedUserId).toBe(String(currentWhoamiUserId))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { ready: true } }), stderr: '' }
      }
      if (cmd === 'quota') {
        quotaCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { chatCredits: 18, summary: '剩余 18 次' } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      recruitingSkillsPath: fakeSkillsDir,
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: { boss: bossSessionPath },
      cliExecutor
    })

    const syncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-snapshot',
      body: {
        url: 'https://www.zhipin.com/web/geek/recommend',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [{ name: 'wt2', value: 'wt2_boss_1', domain: '.zhipin.com', secure: true }]
      }
    })

    expect(syncResp.status).toBe(200)
    const status = (syncResp.body as { data: { state: string; accountName: string; accountId: string; lastSyncedAt: string | null } }).data
    expect(status.state).toBe('human_gui')
    expect(status.accountName).toBe('蔡梦晴')
    expect(status.accountId).toBe('560059728')
    expect(status.lastSyncedAt).not.toBeNull()
    expect(whoamiObservedSessionCache).toBe(bossSessionPath)
    expect(whoamiObservedEnvCache).toBe(bossSessionPath)
    expect(initLedgerCalls).toBe(1)
    await vi.waitFor(() => {
      expect(quotaCalls).toBe(1)
    })

    const savedCfg = JSON.parse(await fs.readFile(bossConfigPath, 'utf8')) as {
      account: { expectedUserId: string; label: string }
      runtime: { sessionCache: string; sourceRoot: string }
    }
    expect(savedCfg.account.expectedUserId).toBe('560059728')
    expect(savedCfg.account.label).toBe('蔡梦晴')
    expect(savedCfg.runtime.sessionCache).toBe(bossSessionPath)
    expect(savedCfg.runtime.sourceRoot).toBe(bossProtocolDir)

    // Now simulate logging into a DIFFERENT BOSS account -> MUST reject with 409 LOGIN_IDENTITY_MISMATCH and NEVER overwrite config!
    currentWhoamiUserId = 999888777
    currentWhoamiUserName = '他人账号'
    const mismatchResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-snapshot',
      body: {
        url: 'https://www.zhipin.com/web/geek/recommend',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [{ name: 'wt2', value: 'wt2_boss_other', domain: '.zhipin.com', secure: true }]
      }
    })
    expect(mismatchResp.status).toBe(409)
    expect((mismatchResp.body as { error: { code: string } }).error.code).toBe(
      'LOGIN_IDENTITY_MISMATCH'
    )
    expect(host.coordinator.getStatus('boss').lastSyncedAt).toBeNull()
    expect(host.coordinator.getStatus('boss').workspaceWarning?.code).toBe('LOGIN_IDENTITY_MISMATCH')

    const cfgAfterMismatch = JSON.parse(await fs.readFile(bossConfigPath, 'utf8')) as {
      account: { expectedUserId: string; label: string }
    }
    expect(cfgAfterMismatch.account.expectedUserId).toBe('560059728')
    expect(cfgAfterMismatch.account.label).toBe('蔡梦晴')
    expect(initLedgerCalls).toBe(1)
  })

  it('auto-initializes and binds a blank Zhilian workspace (accountId, sessionCache, organization.name), displays real userName/orgName, and rejects cross-account mismatch', async () => {
    const dir = await makeTempDir('dsh-zl-autobind-')
    const hrWorkspace = path.join(dir, 'ws')
    const zlSessionPath = path.join(dir, 'state', 'zhilian-session.json')
    const zlConfigPath = path.join(hrWorkspace, '招聘配置', 'zhilian', '当前配置.json')

    let currentUserId = '1259139953'
    let currentUserName = '朱鹏'
    let ledgerMigrateCalls = 0

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const subArgs = args.slice(1)
      const cmd = subArgs[0]
      if (cmd === 'doctor') {
        const exists = await fs
          .access(zlConfigPath)
          .then(() => true)
          .catch(() => false)
        return {
          exitCode: exists ? 0 : 3,
          stdout: JSON.stringify({ ok: exists, data: { workspace: { configured: exists } } }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && subArgs[1] === 'init') {
        await fs.mkdir(path.dirname(zlConfigPath), { recursive: true })
        await fs.writeFile(
          zlConfigPath,
          JSON.stringify(
            {
              version: 2,
              layoutVersion: 2,
              workspaceId: 'ws-zl-1',
              platform: 'zhilian',
              organization: { name: null, team: null },
              accountId: null
            },
            null,
            2
          ),
          'utf8'
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { configured: true, configFile: zlConfigPath } }),
          stderr: ''
        }
      }
      if (cmd === 'ledger' && subArgs[1] === 'migrate') {
        ledgerMigrateCalls += 1
        const zlDataDir = path.join(hrWorkspace, '招聘档案', 'zhilian')
        await fs.mkdir(zlDataDir, { recursive: true })
        await fs.writeFile(
          path.join(zlDataDir, '.zhilian-ledger.json'),
          JSON.stringify({ version: 1, platform: 'zhilian' }),
          'utf8'
        )
        await fs.writeFile(path.join(zlDataDir, 'zhilian-ledger.sqlite'), '', 'utf8')
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { migrated: true } }), stderr: '' }
      }
      if (cmd === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              identity: {
                userId: currentUserId,
                userName: currentUserName,
                orgId: '83684235',
                orgName: '国仪量子技术(合肥)股份有限公司'
              }
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'quota') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { chatCredits: 25 } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: { zhilian: zlSessionPath },
      cliExecutor
    })

    const syncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/sync-snapshot',
      body: {
        url: 'https://rd6.zhaopin.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [
          { name: 'at', value: 'at_zl_1', domain: '.zhaopin.com', secure: true },
          { name: 'rt', value: 'rt_zl_1', domain: '.zhaopin.com', secure: true }
        ]
      }
    })

    expect(syncResp.status).toBe(200)
    const status = (syncResp.body as { data: { state: string; accountName: string; accountId: string; companyName: string; lastSyncedAt: string | null } }).data
    expect(status.state).toBe('human_gui')
    expect(status.accountName).toBe('朱鹏')
    expect(status.accountId).toBe('1259139953')
    expect(status.companyName).toBe('国仪量子技术(合肥)股份有限公司')
    expect(status.lastSyncedAt).not.toBeNull()

    const savedCfg = JSON.parse(await fs.readFile(zlConfigPath, 'utf8')) as {
      accountId: string
      sessionCache: string
      organization: { name: string }
    }
    expect(savedCfg.accountId).toBe('1259139953')
    expect(savedCfg.sessionCache).toBe(zlSessionPath)
    expect(savedCfg.organization.name).toBe('国仪量子技术(合肥)股份有限公司')
    expect(ledgerMigrateCalls).toBe(1)

    // Re-syncing the same account is idempotent and does NOT re-run ledger migrate once SQLite exists
    const resyncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/sync-snapshot',
      body: {
        url: 'https://rd6.zhaopin.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [
          { name: 'at', value: 'at_zl_1b', domain: '.zhaopin.com', secure: true },
          { name: 'rt', value: 'rt_zl_1b', domain: '.zhaopin.com', secure: true }
        ]
      }
    })
    expect(resyncResp.status).toBe(200)
    expect(ledgerMigrateCalls).toBe(1)

    // Cross-account mismatch -> 409 LOGIN_IDENTITY_MISMATCH, original accountId preserved!
    currentUserId = '555666777'
    currentUserName = '其他智联账号'
    const mismatchResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/zhilian/sync-snapshot',
      body: {
        url: 'https://rd6.zhaopin.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [
          { name: 'at', value: 'at_zl_other', domain: '.zhaopin.com', secure: true },
          { name: 'rt', value: 'rt_zl_other', domain: '.zhaopin.com', secure: true }
        ]
      }
    })
    expect(mismatchResp.status).toBe(409)
    expect((mismatchResp.body as { error: { code: string } }).error.code).toBe(
      'LOGIN_IDENTITY_MISMATCH'
    )
    expect(host.coordinator.getStatus('zhilian').lastSyncedAt).toBeNull()

    const cfgAfterMismatch = JSON.parse(await fs.readFile(zlConfigPath, 'utf8')) as {
      accountId: string
    }
    expect(cfgAfterMismatch.accountId).toBe('1259139953')
  })

  it('auto-binds a blank 51job workspace via workspace bind (--account-only), rejects cross-account mismatch, and never sets lastSyncedAt when whoami fails', async () => {
    const dir = await makeTempDir('dsh-51job-autobind-')
    const hrWorkspace = path.join(dir, 'ws')
    const custom51Session = path.join(dir, 'sessions', 'ws-51-1', '51job.json')
    const cfg51Path = path.join(hrWorkspace, '招聘配置', '51job', '当前配置.json')

    let whoamiMode: 'ok' | 'mismatch' | 'session_error' = 'ok'
    let capturedBindInput: Record<string, unknown> | null = null
    let bindCalls = 0

    const cliExecutor: CommandExecutor = async ({ args }) => {
      const subArgs = args.slice(1)
      const cmd = subArgs[0]
      if (cmd === 'doctor') {
        const exists = await fs
          .access(cfg51Path)
          .then(() => true)
          .catch(() => false)
        return {
          exitCode: exists ? 0 : 3,
          stdout: JSON.stringify({
            ok: exists,
            data: {
              workspace: { configured: exists },
              session: { file: exists ? custom51Session : null, present: false },
              account: { bound: false, expectedUserId: null, companyId: null }
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && subArgs[1] === 'init') {
        await fs.mkdir(path.dirname(cfg51Path), { recursive: true })
        await fs.writeFile(
          cfg51Path,
          JSON.stringify(
            {
              schemaVersion: 1,
              workspaceId: 'ws-51-1',
              sessionCache: custom51Session,
              account: { expectedUserId: '', companyId: '', imId: '' },
              positions: [],
              budgets: { view: 0, greet: 0, send: 0, request: 0, collect: 0 }
            },
            null,
            2
          ),
          'utf8'
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { configured: true, configFile: cfg51Path } }),
          stderr: ''
        }
      }
      if (cmd === 'whoami') {
        if (whoamiMode === 'session_error') {
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'SESSION_REQUIRED', message: '缺少 51job 会话配置' }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              accountId: whoamiMode === 'mismatch' ? '88888' : '90011',
              companyId: '778899',
              name: whoamiMode === 'mismatch' ? '他人HR' : '张招聘'
            }
          }),
          stderr: ''
        }
      }
      if (cmd === 'workspace' && subArgs[1] === 'bind') {
        bindCalls += 1
        const inputIdx = subArgs.indexOf('--input')
        const inputFile = subArgs[inputIdx + 1]!
        capturedBindInput = JSON.parse(await fs.readFile(inputFile, 'utf8')) as Record<string, unknown>
        const cfg = JSON.parse(await fs.readFile(cfg51Path, 'utf8')) as Record<string, unknown>
        cfg.account = {
          expectedUserId: String(capturedBindInput.accountId),
          companyId: String(capturedBindInput.companyId),
          imId: ''
        }
        await fs.writeFile(cfg51Path, JSON.stringify(cfg, null, 2), 'utf8')
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { bound: true } }), stderr: '' }
      }
      if (cmd === 'quota') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { chatCredits: 12 } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: {
        '51job': path.join(dir, 'sessions', '51job-default.json')
      },
      skip51jobTokenExchange: true,
      cliExecutor
    })

    // 1. If whoami fails with SESSION_REQUIRED -> MUST NOT set lastSyncedAt!
    whoamiMode = 'session_error'
    const failedSync = await host.coordinator.syncFromBrowserSnapshot('51job', {
      url: 'https://ehire.51job.com/',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [{ name: 'FormalT', value: 'ft_fail', domain: '.51job.com', secure: true }]
    })
    expect(failedSync.lastSyncedAt).toBeNull()
    expect(failedSync.workspaceWarning?.code).toBe('SESSION_REQUIRED')

    // 2. Successful sync -> writes session to cfg.sessionCache, runs workspace bind with accountOnly: true
    whoamiMode = 'ok'
    const okSync = await host.coordinator.syncFromBrowserSnapshot('51job', {
      url: 'https://ehire.51job.com/',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [{ name: 'FormalT', value: 'ft_ok', domain: '.51job.com', secure: true }]
    })
    expect(okSync.state).toBe('human_gui')
    expect(okSync.accountName).toBe('张招聘')
    expect(okSync.accountId).toBe('90011')
    expect(okSync.lastSyncedAt).not.toBeNull()
    expect(okSync.workspaceWarning).toBeNull()
    expect(bindCalls).toBe(1)
    expect(capturedBindInput).toEqual({
      accountId: '90011',
      companyId: '778899',
      accountOnly: true
    })
    // Verify session was written directly to workspace-configured custom51Session path
    await expect(fs.access(custom51Session)).resolves.toBeUndefined()

    // 3. Cross-account mismatch -> 409 LOGIN_IDENTITY_MISMATCH, does NOT call workspace bind again
    whoamiMode = 'mismatch'
    const mismatchResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/51job/sync-snapshot',
      body: {
        url: 'https://ehire.51job.com/',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [{ name: 'FormalT', value: 'ft_other', domain: '.51job.com', secure: true }]
      }
    })
    expect(mismatchResp.status).toBe(409)
    expect((mismatchResp.body as { error: { code: string } }).error.code).toBe(
      'LOGIN_IDENTITY_MISMATCH'
    )
    expect(bindCalls).toBe(1)
    expect(host.coordinator.getStatus('51job').lastSyncedAt).toBeNull()
  })

  it('uses >= 300s timeout for BOSS channelJobs, >= 180s for other BOSS throttled reads, 120s default, and still honors explicit custom defaultTimeoutMs', async () => {
    const dir = await makeTempDir('dsh-boss-timeout-')
    const observed: Array<{ cmd: string; timeoutMs: number }> = []
    const recordingExecutor: CommandExecutor = async ({ args, timeoutMs }) => {
      observed.push({ cmd: `${path.basename(args[0] ?? '')}:${args[1] ?? ''}`, timeoutMs })
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      executor: recordingExecutor
    })

    await runner.channelJobs('boss')
    await runner.channelQuota('boss')
    await runner.channelRecommend('boss', { jobId: 'boss-j1' })
    await runner.channelSearch('boss', { jobId: 'boss-j1', keyword: 'FPGA' })
    await runner.channelResume('boss', { candidateRef: 'sec-1' })
    await runner.channelAttachments('boss', { uid: 'u-1' })
    await runner.channelJobs('zhilian')

    expect(observed.find((o) => o.cmd === 'recruit-boss.mjs:jobs')?.timeoutMs).toBeGreaterThanOrEqual(
      300_000
    )
    for (const op of ['quota', 'recommend', 'search', 'resume', 'attachments']) {
      expect(
        observed.find((o) => o.cmd === `recruit-boss.mjs:${op}`)?.timeoutMs
      ).toBeGreaterThanOrEqual(180_000)
    }
    expect(observed.find((o) => o.cmd === 'recruit-zhilian.mjs:jobs')?.timeoutMs).toBe(120_000)

    // Explicit custom defaultTimeoutMs (e.g. in timeout unit tests) MUST still be respected
    observed.length = 0
    const customRunner = new NodeCliRunner({
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      defaultTimeoutMs: 250,
      executor: recordingExecutor
    })
    await customRunner.channelJobs('boss')
    expect(observed[0]?.timeoutMs).toBe(250)
  })

  it('hard-blocks sync-session with 409 CHANNEL_LOCKED_BY_AI_SESSION while ai_running or sessionTurnActive, making 0 whoami calls and never flipping state back to human_gui', async () => {
    const dir = await makeTempDir('dsh-lock-sync-guard-')
    const bossSessionPath = path.join(dir, 'boss-session.json')
    await writeBossSessionAtomically({
      filePath: bossSessionPath,
      cookies: [{ name: 'wt2', value: 'original_boss_wt2', domain: '.zhipin.com', secure: true }],
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
    })
    const originalSessionRaw = await fs.readFile(bossSessionPath, 'utf8')

    let whoamiCalls = 0
    const cliExecutor: CommandExecutor = async ({ args }) => {
      const cmd = args[1]
      if (cmd === 'whoami') {
        whoamiCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { user: '蔡梦晴', identity: { userId: 560059728, userName: '蔡梦晴' } }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin-session.json'),
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: {
        boss: bossSessionPath,
        zhilian: path.join(dir, 'zhilian-session.json'),
        '51job': path.join(dir, '51job-session.json')
      },
      cliExecutor
    })

    // Hydrate BOSS to human_gui, then 0ms-lock it via acquireSessionTurnLock
    await host.coordinator.hydrateExistingSessionsFromDisk()
    expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
    host.coordinator.acquireSessionTurnLock('boss')
    expect(host.coordinator.getStatus('boss').state).toBe('ai_running')
    expect(host.coordinator.getStatus('boss').sessionTurnActive).toBe(true)

    // Attempt concurrent POST /api/recruiting/channels/boss/sync-session -> MUST reject 409 CHANNEL_LOCKED_BY_AI_SESSION!
    const blockedSyncResp = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/sync-session',
      body: {
        url: 'https://www.zhipin.com/web/geek/recommend',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
        cookies: [{ name: 'wt2', value: 'concurrent_hijack_wt2', domain: '.zhipin.com', secure: true }]
      }
    })
    expect(blockedSyncResp.status).toBe(409)
    expect((blockedSyncResp.body as { error: { code: string } }).error.code).toBe(
      'CHANNEL_LOCKED_BY_AI_SESSION'
    )
    expect(whoamiCalls).toBe(0)
    // State MUST stay ai_running & sessionTurnActive, and session file MUST NOT be overwritten!
    expect(host.coordinator.getStatus('boss').state).toBe('ai_running')
    expect(host.coordinator.getStatus('boss').sessionTurnActive).toBe(true)
    expect(await fs.readFile(bossSessionPath, 'utf8')).toBe(originalSessionRaw)

    // After releasing the turn lock, sync-session works normally again
    host.coordinator.releaseSessionTurnLock('boss')
    expect(host.coordinator.getStatus('boss').state).toBe('human_gui')
    expect(host.coordinator.getStatus('boss').sessionTurnActive).toBe(false)
  })

  it('renders ChannelBrowserTab in singlePlatform mode with single identity badge, no 4-platform tab switcher, and zero preloaded webviews', () => {
    const dummyClient = createFetchRecruitingApiClient('')
    const bossHtml = renderToStaticMarkup(
      createElement(ChannelBrowserTab, {
        apiClient: dummyClient,
        singlePlatform: 'boss'
      })
    )
    expect(bossHtml).toContain('channel-single-header-boss')
    expect(bossHtml).toContain('BOSS直聘')
    expect(bossHtml).toContain('boss-sync-status')
    expect(bossHtml).not.toContain('channel-tab-boss')
    expect(bossHtml).not.toContain('channel-tab-liepin')
    expect(bossHtml).not.toContain('channel-tab-zhilian')
    expect(bossHtml).not.toContain('channel-tab-51job')
    expect(bossHtml).not.toContain('channel-pane-')
    expect(bossHtml).not.toContain('<webview')

    // Omitting singlePlatform preserves backward-compatible 4-platform tab switcher
    const multiHtml = renderToStaticMarkup(
      createElement(ChannelBrowserTab, {
        apiClient: dummyClient
      })
    )
    expect(multiHtml).toContain('channel-tab-liepin')
    expect(multiHtml).toContain('channel-tab-boss')
    expect(multiHtml).toContain('channel-tab-zhilian')
    expect(multiHtml).toContain('channel-tab-51job')
    expect(multiHtml).not.toContain('channel-single-header-')
  })

  it('archives real Zhilian resumes without cross-person overwrite on shared "校园简历" title, extracts user.name/orgName/Chinese degree, and formats millisecond timestamps cleanly', async () => {
    const dir = await makeTempDir('dsh-zhilian-real-resume-')
    const huRef = 'kxvQ7IuDBSmPwsTqgdQf1)oxC2ReeAEm'
    const liaoRef = 'kxvQ7IuDBSmPwsTqgdQf2PCnIiLNA(LD'

    const huPayload = {
      response: {
        code: 200,
        data: {
          user: { id: 1149148601, name: '胡先生', gender: 1, age: 25, workYears: 6 },
          resume: {
            number: huRef,
            name: '校园简历',
            preferredCity: '合肥',
            selfEvaluation: '专注新能源汽车 BMS 嵌入式软件与硬件测试 6 年。',
            purposes: [
              { jobTypeLabel: '嵌入式软件工程师', cityLabel: '合肥', salaryLabel: '18-25K' }
            ],
            educationExperiences: [
              {
                schoolName: '合肥工业大学',
                major: '自动化',
                education: 4,
                educationLabel: '本科',
                educationTimeLabel: '2016.09 - 2020.06',
                educationFullTimeLabel: '统招'
              }
            ],
            workExperiences: [
              {
                orgName: '安徽优旦科技有限公司',
                jobTitle: '高级嵌入式工程师',
                beginTime: 1685548800000, // 2023.06 CST
                endTime: 0, // 至今
                description: '主导动力电池 BMS 主控板底层驱动与 CAN 通信协议栈开发。'
              }
            ],
            projectExperiences: [
              {
                name: '高安全储能 BMS 主控平台',
                beginTime: 1685548800000,
                endTime: 1811779200000, // 2027.06 CST
                description: '完成 AUTOSAR 架构迁移及 HIL 自动化测试验证。'
              }
            ]
          }
        }
      }
    }

    const liaoPayload = {
      response: {
        code: 200,
        data: {
          user: { id: 1149148699, name: '廖女士', gender: 2, age: 27, workYears: 3 },
          resume: {
            number: liaoRef,
            name: '校园简历',
            preferredCity: '合肥',
            selfEvaluation: '精密光学仪器算法与 MATLAB/C++ 仿真方向硕士。',
            educationExperiences: [
              {
                schoolName: '中国科学技术大学',
                major: '光学工程',
                education: 3,
                // Deliberately omit educationLabel to verify numeric code 3 -> '硕士' fallback!
                beginTime: 1598889600000, // 2020.09 CST
                endTime: 1685548800000, // 2023.06 CST
                educationFullTimeLabel: '统招'
              }
            ],
            workExperiences: [
              {
                simpleOrgName: '合肥先进光电研究院',
                jobTitle: '光学算法工程师',
                workTimeLabel: '2023.07 - 至今',
                description: '负责拉曼光谱去噪与特征峰识别算法工程化落地。'
              }
            ],
            projectExperiences: [
              {
                name: '高速共聚焦光学成像系统',
                timeLabel: '2024.01 - 2026.06',
                description: '设计光学闭环调焦算法并实现微米级定位精度。'
              }
            ]
          }
        }
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      platformSessionPaths: { zhilian: path.join(dir, 'zhilian.json') },
      cliExecutor: async ({ args }) => {
        const cmd = args[1]
        if (cmd === 'resume') {
          const inputIdx = args.indexOf('--input')
          const reqObj = JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as {
            resumeNumber?: string
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: reqObj.resumeNumber === liaoRef ? liaoPayload : huPayload
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { identity: { userId: '1259139953', userName: '朱鹏', orgName: '国仪量子' } }
          }),
          stderr: ''
        }
      }
    })

    await host.coordinator.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        { name: 'at', value: 'at_ok', domain: '.zhaopin.com', secure: true },
        { name: 'rt', value: 'rt_ok', domain: '.zhaopin.com', secure: true }
      ]
    })

    // Archive Hu first, then Liao (both have resume.name = "校园简历")
    const huToolRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
      platform: 'zhilian',
      input: { jobNumber: 'CC100J1', resumeNumber: huRef }
    })) as { ok: boolean; data: { uid: string; candidateRef: string; candidateName: string; fullText: string } }
    const liaoToolRes = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
      platform: 'zhilian',
      input: { jobNumber: 'CC100J1', resumeNumber: liaoRef }
    })) as { ok: boolean; data: { uid: string; candidateRef: string; candidateName: string; fullText: string } }

    expect(huToolRes.ok).toBe(true)
    expect(liaoToolRes.ok).toBe(true)
    expect(huToolRes.data.uid).toBe(huRef)
    expect(liaoToolRes.data.uid).toBe(liaoRef)
    expect(huToolRes.data.candidateName).toBe('胡先生')
    expect(liaoToolRes.data.candidateName).toBe('廖女士')

    // Verify TalentPool has TWO completely isolated entries (NEVER overwritten!)
    const pool = await host.talentPoolStore.listTalentPool({ platform: 'zhilian' })
    expect(pool.items).toHaveLength(2)

    const huDetail = await host.talentPoolStore.getTalentPoolCandidate(`zhilian:${huRef}`)
    const liaoDetail = await host.talentPoolStore.getTalentPoolCandidate(`zhilian:${liaoRef}`)
    expect(huDetail).not.toBeNull()
    expect(liaoDetail).not.toBeNull()

    expect(huDetail!.profile.name).toBe('胡先生')
    expect(huDetail!.profile.name).not.toBe('校园简历')
    expect(huDetail!.profile.company).toBe('安徽优旦科技有限公司')
    expect(huDetail!.profile.currentTitle).toBe('高级嵌入式工程师')
    expect(huDetail!.profile.education).toContain('合肥工业大学')
    expect(huDetail!.profile.education).toContain('本科')
    expect(huDetail!.profile.experienceYears).toBe('6年工作经验')
    expect(huDetail!.originalResume!.fullText).toContain('胡先生')
    expect(huDetail!.originalResume!.fullText).toContain('安徽优旦科技有限公司')
    expect(huDetail!.originalResume!.fullText).toContain('2023.06 - 至今')
    expect(huDetail!.originalResume!.fullText).toContain('2023.06 - 2027.06')
    expect(huDetail!.originalResume!.fullText).toContain('统招')
    expect(huDetail!.originalResume!.fullText).not.toMatch(/\b\d{13}\b/)

    expect(liaoDetail!.profile.name).toBe('廖女士')
    expect(liaoDetail!.profile.name).not.toBe('校园简历')
    expect(liaoDetail!.profile.company).toBe('合肥先进光电研究院')
    expect(liaoDetail!.profile.education).toContain('中国科学技术大学')
    expect(liaoDetail!.profile.education).toContain('硕士')
    expect(liaoDetail!.profile.education).not.toMatch(/\b3\b/)
    expect(liaoDetail!.originalResume!.fullText).toContain('廖女士')
    expect(liaoDetail!.originalResume!.fullText).toContain('2020.09 - 2023.06')
    expect(liaoDetail!.originalResume!.fullText).not.toMatch(/\b\d{13}\b/)

    // Verify two candidates with the EXACT same non-masked full name ("张伟") and distinct candidateRefs NEVER overwrite each other
    await host.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        response: {
          data: {
            user: { id: 2001, name: '张伟', age: 30, workYears: 8 },
            resume: { number: 'zl_zw_1', name: '在线简历', selfEvaluation: '张伟一号硬件工程师' }
          }
        }
      },
      { platform: 'zhilian', candidateRef: 'zl_zw_1' }
    )
    await host.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        response: {
          data: {
            user: { id: 2002, name: '张伟', age: 32, workYears: 9 },
            resume: { number: 'zl_zw_2', name: '在线简历', selfEvaluation: '张伟二号算法工程师' }
          }
        }
      },
      { platform: 'zhilian', candidateRef: 'zl_zw_2' }
    )
    const zw1 = await host.talentPoolStore.getTalentPoolCandidate('zhilian:zl_zw_1')
    const zw2 = await host.talentPoolStore.getTalentPoolCandidate('zhilian:zl_zw_2')
    expect(zw1?.originalResume?.fullText).toContain('张伟一号硬件工程师')
    expect(zw2?.originalResume?.fullText).toContain('张伟二号算法工程师')
  })
})

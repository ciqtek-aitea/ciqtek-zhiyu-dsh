import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  JOB_PROMPT_GET_OUTPUT_SCHEMA,
  RECRUITING_SYSTEM_PROMPT,
  type DshCordisContext
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { evaluatePreExecuteGuard, isLiepinChannelMutexInvocation } from '../src/host/guard-policy.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import type {
  DshLlmGenerateOptionsLike,
  DshLlmServiceLike
} from '../src/host/services/job-prompt-generator.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-job-prompts-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-jp1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-jp1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

describe('JobPromptStore persistence, matching priority, and job discovery', () => {
  it('persists atomically with 0700/0600 permissions and supports list/upsert/remove', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    expect(await store.list()).toEqual([])

    const saved = await store.upsert({
      jobKey: 'liepin:76042815',
      platform: 'liepin',
      jobId: '76042815',
      jobTitle: '高级硬件工程师',
      prompt: '优先关注电镜恒流源、扫描偏转驱动电路设计经验，排除纯测试维护岗位。'
    })

    expect(saved.jobKey).toBe('liepin:76042815')
    expect(saved.platform).toBe('liepin')
    expect(saved.jobId).toBe('76042815')
    expect(saved.jobTitle).toBe('高级硬件工程师')
    expect(saved.prompt).toContain('恒流源')

    if (process.platform !== 'win32') {
      const dirStat = await fs.stat(configStore.getWorkbenchDir())
      const fileStat = await fs.stat(store.getFilePath())
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(fileStat.mode & 0o777).toBe(0o600)
    }

    const listed = await store.list('liepin')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.jobKey).toBe('liepin:76042815')

    const removed = await store.remove('liepin:76042815')
    expect(removed).toEqual({ deleted: true })
    expect(await store.remove('liepin:76042815')).toEqual({ deleted: false })
    expect(await store.list()).toEqual([])
  })

  it('resolves prompts by strict priority: (platform, jobId) > (all, jobId) > (platform, title) > (all, title) and treats whitespace prompt as unconfigured', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    await store.upsert({
      jobKey: 'all:title:hw',
      platform: 'all',
      jobId: null,
      jobTitle: '高级硬件工程师',
      prompt: '全平台标题提示词'
    })
    await store.upsert({
      jobKey: 'liepin:title:hw',
      platform: 'liepin',
      jobId: null,
      jobTitle: '  高级硬件工程师  ',
      prompt: '猎聘标题提示词'
    })
    await store.upsert({
      jobKey: 'all:9001',
      platform: 'all',
      jobId: '9001',
      jobTitle: '硬件岗位旧名',
      prompt: '全平台ID提示词'
    })
    await store.upsert({
      jobKey: 'liepin:9001',
      platform: 'liepin',
      jobId: '9001',
      jobTitle: '高级硬件工程师',
      prompt: '猎聘ID精准提示词'
    })

    // 1. (platform, jobId) wins
    const r1 = await store.resolveForJob({
      platform: 'liepin',
      jobId: '9001',
      jobTitle: '高级硬件工程师'
    })
    expect(r1.hasPrompt).toBe(true)
    expect(r1.matched?.prompt).toBe('猎聘ID精准提示词')

    // 2. ('all', jobId) wins when platform-specific jobId doesn't exist
    const r2 = await store.resolveForJob({
      platform: 'boss',
      jobId: '9001',
      jobTitle: '高级硬件工程师'
    })
    expect(r2.hasPrompt).toBe(true)
    expect(r2.matched?.prompt).toBe('全平台ID提示词')

    // 3. (platform, normalizedJobTitle) wins over ('all', normalizedJobTitle)
    const r3 = await store.resolveForJob({
      platform: 'liepin',
      jobId: '99999',
      jobTitle: '高级硬件工程师'
    })
    expect(r3.hasPrompt).toBe(true)
    expect(r3.matched?.prompt).toBe('猎聘标题提示词')

    // 4. ('all', normalizedJobTitle) fallback for other platforms
    const r4 = await store.resolveForJob({
      platform: 'zhilian',
      jobTitle: '高级硬件工程师'
    })
    expect(r4.hasPrompt).toBe(true)
    expect(r4.matched?.prompt).toBe('全平台标题提示词')

    // 5. Whitespace-only prompt is treated as hasPrompt: false
    await store.upsert({
      jobKey: 'liepin:empty-job',
      platform: 'liepin',
      jobId: '8888',
      jobTitle: '空白测试岗位',
      prompt: '   \n\t  '
    })
    const r5 = await store.resolveForJob({
      platform: 'liepin',
      jobId: '8888',
      jobTitle: '空白测试岗位'
    })
    expect(r5).toEqual({ hasPrompt: false, matched: null })
  })

  it('deduplicates available jobs across saved prompts, live Liepin jobs, and TalentPoolStore', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const store = new JobPromptStore({ configStore })

    await store.upsert({
      jobKey: 'liepin:title:cnc',
      platform: 'liepin',
      jobId: null,
      jobTitle: 'CNC工程师',
      prompt: '急招立加编程操机5年以上'
    })

    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-jp-1',
      jobContext: {
        key: '77777',
        title: 'AI效率经理',
        requirements: '本科211以上'
      },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: 'cand-jp-1',
          name: '候选人A',
          decision: 'recommend',
          score: 86,
          summary: '具备企业AI落地经验',
          evidence: [],
          gaps: [],
          draftReason: '匹配度高',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })
    await talentPoolStore.hydrateFromLiepinLedgerAndRounds()

    const available = await store.listAvailableJobs({
      talentPoolStore,
      liveJobs: [
        { platform: 'liepin', jobId: '10001', jobTitle: 'CNC工程师' },
        { platform: 'liepin', jobId: '10002', jobTitle: '电子光学仿真工程师' }
      ]
    })

    // CNC工程师 merged cleanly with live jobId without duplicating or losing hasPrompt
    const cnc = available.filter((j) => j.jobTitle === 'CNC工程师')
    expect(cnc).toHaveLength(1)
    expect(cnc[0]?.hasPrompt).toBe(true)
    expect(cnc[0]?.jobId).toBe('10001')

    expect(available.some((j) => j.jobTitle === '电子光学仿真工程师' && j.source === 'live_liepin')).toBe(
      true
    )
    expect(available.some((j) => j.jobTitle === 'AI效率经理' && j.source === 'talent_pool')).toBe(
      true
    )
  })
})

describe('Job Prompts HTTP API, owner-only auth, and live sync graceful degradation', () => {
  it('supports GET/PUT/DELETE /api/recruiting/job-prompts, enforces 20,000-char limit, and degrades syncLive=1 gracefully without HTTP 500', async () => {
    const dir = await makeTempDir()
    const cliExecutor = vi.fn(async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'LIEPIN_AUTH_REQUIRED'
    }))

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor
    })

    // Default GET is strictly zero-network
    const initialRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts'
    })
    expect(initialRes.status).toBe(200)
    expect(cliExecutor).not.toHaveBeenCalled()

    // PUT saves prompt
    const putRes = await host.httpRouter.handleRequest({
      method: 'PUT',
      path: `/api/recruiting/job-prompts/${encodeURIComponent('liepin:76042815')}`,
      body: {
        platform: 'liepin',
        jobId: '76042815',
        jobTitle: '高级工业软件工程师',
        prompt: '重点关注 C++/Qt 与电镜控制软件开发，排除纯前端外包。'
      }
    })
    expect(putRes.status).toBe(200)
    const putBody = putRes.body as { ok: boolean; item: { jobKey: string; prompt: string } }
    expect(putBody.ok).toBe(true)
    expect(putBody.item.jobKey).toBe('liepin:76042815')

    // PUT exceeding 20,000 chars fails with 400 VALIDATION_ERROR
    const overLimitRes = await host.httpRouter.handleRequest({
      method: 'PUT',
      path: `/api/recruiting/job-prompts/${encodeURIComponent('liepin:too-long')}`,
      body: {
        platform: 'liepin',
        jobTitle: '超长岗位',
        prompt: 'a'.repeat(20_001)
      }
    })
    expect(overLimitRes.status).toBe(400)
    expect((overLimitRes.body as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR')

    // GET with syncLive=1 when Liepin is logged_out degrades gracefully with HTTP 200 + liveSyncError and preserves saved prompts
    const syncFailRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts',
      query: { syncLive: '1', platform: 'liepin', jobId: '76042815' }
    })
    expect(syncFailRes.status).toBe(200)
    const syncBody = syncFailRes.body as {
      ok: boolean
      hasPrompt: boolean
      matched: { prompt: string } | null
      items: Array<{ jobKey: string }>
      liveSyncError: string | null
    }
    expect(syncBody.ok).toBe(true)
    expect(syncBody.hasPrompt).toBe(true)
    expect(syncBody.matched?.prompt).toContain('C++/Qt')
    expect(syncBody.items).toHaveLength(1)
    expect(syncBody.liveSyncError).toBeTruthy()

    // DELETE removes prompt
    const delRes = await host.httpRouter.handleRequest({
      method: 'DELETE',
      path: `/api/recruiting/job-prompts/${encodeURIComponent('liepin:76042815')}`
    })
    expect(delRes.status).toBe(200)
    expect((delRes.body as { deleted: boolean }).deleted).toBe(true)

    host.dispose()
  })

  it('rejects non-owner peer requests to /api/recruiting/job-prompts with HTTP 403', async () => {
    const dir = await makeTempDir()
    const webRoutes: Array<{
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        peer?: { principal: { kind: string } }
      ) => Promise<void> | void
    }> = []

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      effect: (cb) => {
        const dispose = cb()
        return () => dispose?.()
      },
      inject: (_deps, cb) => {
        void cb(ctx)
      },
      on: () => () => undefined
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      skipStartupHydration: true,
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: vi.fn()
    })

    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/api/recruiting/job-prompts'
    }) as IncomingMessage
    let statusCode = 0
    let bodyText = ''
    const res = {
      writeHead(code: number) {
        statusCode = code
        return this
      },
      end(chunk?: string) {
        bodyText = chunk ?? ''
      }
    } as unknown as ServerResponse

    await webRoutes[0]!.handler(req, res, { principal: { kind: 'guest' } })
    expect(statusCode).toBe(403)
    expect(bodyText).toContain('FORBIDDEN_OWNER_REQUIRED')
  })
})

describe('9th DSH Tool recruit_job_prompt_get, guard non-blocking, and Liepin tool auto-attachment', () => {
  it('passes strict output.schema check, is concurrency safe, and bypasses Liepin mutex even when logged_out or manual_human_takeover', async () => {
    expect(() =>
      assertExplicitAdditionalProperties(JOB_PROMPT_GET_OUTPUT_SCHEMA, 'recruit_job_prompt_get')
    ).not.toThrow()
    expect(isLiepinChannelMutexInvocation('recruit_job_prompt_get', {})).toBe(false)
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_job_prompt_get')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('岗位提示词')

    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor: vi.fn()
    })

    // 1. Allowed under logged_out without touching lock
    expect(host.coordinator.getStatus('liepin').state).toBe('logged_out')
    const d1 = await evaluatePreExecuteGuard('recruit_job_prompt_get', {}, host.coordinator)
    expect(d1.allowed).toBe(true)
    expect(d1.acquiredLock).toBe(false)
    expect(d1.code).toBe('ALLOWED_LOCAL_READONLY')
    expect(host.coordinator.getStatus('liepin').state).toBe('logged_out')

    // 2. Allowed under manual_human_takeover without touching lock
    await host.coordinator.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    await host.coordinator.takeOverToHuman('liepin', { manualTakeover: true })
    expect(host.coordinator.getStatus('liepin').lockMode).toBe('manual_human_takeover')
    const d2 = await evaluatePreExecuteGuard(
      'recruit_job_prompt_get',
      { jobTitle: '测试岗位' },
      host.coordinator
    )
    expect(d2.allowed).toBe(true)
    expect(d2.acquiredLock).toBe(false)
    expect(host.coordinator.getStatus('liepin').lockMode).toBe('manual_human_takeover')

    // 3. DSH tool spec has isConcurrencySafe: () => true and executes zero-network
    const fallback = createFallbackDshToolsModule()
    const specs = buildRecruitingDshToolSpecs(host, fallback.ToolArgsError)
    const promptSpec = specs.find((s) => s.name === 'recruit_job_prompt_get')
    expect(promptSpec?.isConcurrencySafe?.()).toBe(true)

    await host.jobPromptStore.upsert({
      jobKey: 'liepin:5001',
      platform: 'liepin',
      jobId: '5001',
      jobTitle: '流式细胞仪研发工程师',
      prompt: '必须有本人流式细胞仪光路或液路研发交付经验。'
    })

    const tools = createRecruitingDshTools(host, fallback)
    const promptTool = tools.find((t) => t.name === 'recruit_job_prompt_get')!
    const execRes = await promptTool.execute(
      { platform: 'liepin', jobId: '5001' },
      { callId: 'c-jp', name: 'recruit_job_prompt_get', arguments: {}, signal: new AbortController().signal }
    )
    const rendered = promptTool.output.render({ jobId: '5001' }, execRes)
    expect(rendered[0]?.text).toContain('流式细胞仪研发工程师')
    expect(rendered[0]?.text).toContain('光路或液路研发交付经验')

    host.dispose()
  })

  it('auto-attaches saved job prompts in recruit_liepin_jobs, recruit_liepin_recommend, and recruit_liepin_search (data + rendered text)', async () => {
    const dir = await makeTempDir()
    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      const sub = args[1]
      if (sub === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-JP', accountId: 'a1' } }),
          stderr: ''
        }
      }
      if (sub === 'jobs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                { id: '76042815', title: '高级工业软件工程师' },
                { id: '76042999', title: '未配置提示词岗位' }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'recommend' || sub === 'search') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [{ candidateRef: 'lp_1', name: '张工' }]
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor
    })

    await host.coordinator.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    await host.jobPromptStore.upsert({
      jobKey: 'liepin:76042815',
      platform: 'liepin',
      jobId: '76042815',
      jobTitle: '高级工业软件工程师',
      prompt: '必须具备 C++/Qt 工业桌面软件独立架构经验，优先科学仪器行业。'
    })

    const fallback = createFallbackDshToolsModule()
    const tools = createRecruitingDshTools(host, fallback)
    const signal = new AbortController().signal

    // 1. recruit_liepin_jobs attaches reviewJobPrompt + configuredJobPrompts
    const jobsTool = tools.find((t) => t.name === 'recruit_liepin_jobs')!
    const jobsResRaw = await jobsTool.execute(
      {},
      { callId: 'c-jobs', name: 'recruit_liepin_jobs', arguments: {}, signal }
    )
    const jobsRes = jobsResRaw as {
      data: { items: Array<Record<string, unknown>>; configuredJobPrompts: unknown[] }
    }
    expect(jobsRes.data.items[0]?.reviewJobPrompt).toContain('C++/Qt 工业桌面软件')
    expect(jobsRes.data.items[1]?.reviewJobPrompt).toBeUndefined()
    expect(jobsRes.data.configuredJobPrompts).toHaveLength(1)
    const jobsText = jobsTool.output.render({}, jobsResRaw)[0]?.text ?? ''
    expect(jobsText).toContain('【已配置岗位提示词】')
    expect(jobsText).toContain('科学仪器行业')

    // 2. recruit_liepin_recommend attaches jobPrompt (configured)
    const recTool = tools.find((t) => t.name === 'recruit_liepin_recommend')!
    const recResRaw = await recTool.execute(
      { jobId: '76042815', limit: 5 },
      { callId: 'c-rec', name: 'recruit_liepin_recommend', arguments: {}, signal }
    )
    const recRes = recResRaw as { data: { jobPrompt: { hasPrompt: boolean; prompt: string | null } } }
    expect(recRes.data.jobPrompt.hasPrompt).toBe(true)
    expect(recRes.data.jobPrompt.prompt).toContain('C++/Qt')
    const recText = recTool.output.render({ jobId: '76042815' }, recResRaw)[0]?.text ?? ''
    expect(recText).toContain('【当前岗位提示词')
    expect(recText).toContain('科学仪器行业')

    // 3. recruit_liepin_search attaches jobPrompt (unconfigured explicit notice)
    const searchTool = tools.find((t) => t.name === 'recruit_liepin_search')!
    const searchResRaw = await searchTool.execute(
      { jobId: '76042999', input: { keywords: '研发', curPage: 0 } },
      { callId: 'c-search', name: 'recruit_liepin_search', arguments: {}, signal }
    )
    const searchRes = searchResRaw as { data: { jobPrompt: { hasPrompt: boolean; notice?: string } } }
    expect(searchRes.data.jobPrompt.hasPrompt).toBe(false)
    expect(searchRes.data.jobPrompt.notice).toContain('尚未配置')
    const searchText = searchTool.output.render({ jobId: '76042999' }, searchResRaw)[0]?.text ?? ''
    expect(searchText).toContain('尚未配置')

    host.dispose()
  })
})

describe('Offline job permanent retention & active/offline lifecycle (reconcileLiveJobs)', () => {
  it('reads legacy v1 job-prompts.json without archivedJobs/jobStatus and retains delisted jobs with prompts and promptless archived jobs permanently', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    // Write legacy v1 file without archivedJobs, jobStatus, or lastSeenOnlineAt
    await fs.mkdir(configStore.getWorkbenchDir(), { recursive: true, mode: 0o700 })
    await fs.writeFile(
      store.getFilePath(),
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        items: [
          {
            jobKey: 'liepin:1001',
            platform: 'liepin',
            jobId: '1001',
            jobTitle: '低温制冷工程师',
            prompt: '偏稀释制冷与极低温物理，本科211以上。',
            updatedAt: '2026-12-01T00:00:00.000Z'
          }
        ]
      }),
      'utf8'
    )

    // Backward-compatible read defaults status to 'unknown'
    const legacyItems = await store.list('liepin')
    expect(legacyItems).toHaveLength(1)
    expect(legacyItems[0]?.jobStatus).toBe('unknown')
    expect(legacyItems[0]?.lastSeenOnlineAt).toBeNull()

    // Add a manual unknown job without jobId
    await store.upsert({
      jobKey: 'liepin:title:manual-role',
      platform: 'liepin',
      jobId: null,
      jobTitle: '手动新增预研岗',
      prompt: '手动配置提示词'
    })

    // Sync 1: 1001 (with prompt) and 1002 (promptless) are both active
    const sync1 = await store.reconcileLiveJobs('liepin', [
      { platform: 'liepin', jobId: '1001', jobTitle: '低温制冷工程师（更新名）' },
      { platform: 'liepin', jobId: '1002', jobTitle: '未写提示词的在招岗' }
    ])
    expect(sync1.activeCount).toBe(2)
    expect(sync1.offlineCount).toBe(0)

    const itemsAfter1 = await store.list('liepin')
    const job1001After1 = itemsAfter1.find((i) => i.jobId === '1001')
    expect(job1001After1?.jobStatus).toBe('active')
    expect(job1001After1?.lastSeenOnlineAt).toBeTruthy()
    expect(job1001After1?.jobTitle).toBe('低温制冷工程师（更新名）')
    // Prompt MUST NEVER be overwritten by live sync
    expect(job1001After1?.prompt).toBe('偏稀释制冷与极低温物理，本科211以上。')

    // Sync 2: Both 1001 and 1002 are delisted (empty live list []) -> NEVER deleted, marked offline!
    const sync2 = await store.reconcileLiveJobs('liepin', [])
    expect(sync2.activeCount).toBe(0)
    expect(sync2.offlineCount).toBe(2)

    const itemsAfter2 = await store.list('liepin')
    const job1001After2 = itemsAfter2.find((i) => i.jobId === '1001')
    expect(job1001After2?.jobStatus).toBe('offline')
    expect(job1001After2?.prompt).toBe('偏稀释制冷与极低温物理，本科211以上。')
    expect(job1001After2?.lastSeenOnlineAt).toBeTruthy()

    const availableAfterDelist = await store.listAvailableJobs({ platform: 'liepin' })
    const opt1001 = availableAfterDelist.find((j) => j.jobId === '1001')
    const opt1002 = availableAfterDelist.find((j) => j.jobId === '1002')
    const optManual = availableAfterDelist.find((j) => j.jobTitle === '手动新增预研岗')
    expect(opt1001?.jobStatus).toBe('offline')
    expect(opt1001?.hasPrompt).toBe(true)
    // Promptless historical job 1002 is still permanently retained as offline!
    expect(opt1002?.jobStatus).toBe('offline')
    expect(opt1002?.source).toBe('archived')
    expect(optManual?.jobStatus).toBe('unknown')

    // Sync 3: 1002 is relisted + new 1003 active -> 1002 returns to active; ordering is active -> unknown -> offline
    await store.reconcileLiveJobs('liepin', [
      { platform: 'liepin', jobId: '1002', jobTitle: '未写提示词的在招岗' },
      { platform: 'liepin', jobId: '1003', jobTitle: '新上架电子光学岗' }
    ])

    const availableAfterRelist = await store.listAvailableJobs({ platform: 'liepin' })
    const statusesInOrder = availableAfterRelist.map((j) => j.jobStatus)
    // active (1002, 1003) -> unknown (manual) -> offline (1001)
    expect(statusesInOrder).toEqual(['active', 'active', 'unknown', 'offline'])
    expect(availableAfterRelist.find((j) => j.jobId === '1002')?.jobStatus).toBe('active')
    expect(availableAfterRelist.find((j) => j.jobId === '1001')?.jobStatus).toBe('offline')
  })

  it('reconciles live Liepin jobs on GET /api/recruiting/job-prompts?syncLive=1 and marks delisted jobs offline without deleting', async () => {
    const dir = await makeTempDir()
    let liveJobList: Array<{ id: string; title: string }> = [
      { id: '2001', title: '真空系统工程师' },
      { id: '2002', title: '电镜装调工程师' }
    ]

    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      const sub = args[1]
      if (sub === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-Sync', accountId: 'acc-s' } }),
          stderr: ''
        }
      }
      if (sub === 'jobs') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { items: liveJobList } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor
    })
    await host.coordinator.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    await host.jobPromptStore.upsert({
      jobKey: 'liepin:2001',
      platform: 'liepin',
      jobId: '2001',
      jobTitle: '真空系统工程师',
      prompt: '优先超高真空分子泵/干泵系统研发经验。'
    })

    // First syncLive=1 -> 2001 & 2002 active
    const res1 = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts',
      query: { syncLive: '1' }
    })
    expect(res1.status).toBe(200)
    const body1 = res1.body as {
      availableJobs: Array<{ jobId: string | null; jobStatus?: string; hasPrompt: boolean }>
    }
    expect(body1.availableJobs.find((j) => j.jobId === '2001')?.jobStatus).toBe('active')
    expect(body1.availableJobs.find((j) => j.jobId === '2002')?.jobStatus).toBe('active')

    // Now 2001 is delisted on Liepin; second syncLive=1 keeps 2001 & its prompt intact as offline
    liveJobList = [{ id: '2002', title: '电镜装调工程师' }]
    const res2 = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts',
      query: { syncLive: '1' }
    })
    expect(res2.status).toBe(200)
    const body2 = res2.body as {
      items: Array<{ jobId: string | null; jobStatus?: string; prompt: string }>
      availableJobs: Array<{ jobId: string | null; jobStatus?: string }>
    }
    const delistedItem = body2.items.find((i) => i.jobId === '2001')
    expect(delistedItem?.jobStatus).toBe('offline')
    expect(delistedItem?.prompt).toContain('超高真空')
    expect(body2.availableJobs.find((j) => j.jobId === '2001')?.jobStatus).toBe('offline')
    expect(body2.availableJobs.find((j) => j.jobId === '2002')?.jobStatus).toBe('active')

    host.dispose()
  })
})

describe('POST /api/recruiting/job-prompts/generate (ctx.llm drafting/polishing, 503 fallback & owner 403)', () => {
  it('generates and polishes job prompts through native DSH ctx.llm (prepareCall + stream) with PII-sanitized talent pool context', async () => {
    const dir = await makeTempDir()
    const capturedCalls: DshLlmGenerateOptionsLike[] = []

    const mockLlm: DshLlmServiceLike = {
      listProviders: () => [
        { id: 'openai-compat', name: 'OpenAI' },
        { id: 'cas', name: 'CAS DeepSeek' }
      ],
      listModels: async (provider) => {
        if (provider === 'cas') {
          return [{ provider: 'cas', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' }]
        }
        return [{ provider, id: 'other-model', name: 'Other' }]
      },
      prepareCall: async (config) => ({
        config: { ...config, maxTokens: config.maxTokens ?? 2048 },
        stream: async function* (options) {
          capturedCalls.push(options)
          const isPolish = options.messages[0]?.content[0]?.text.includes('HR 当前已填写的岗位提示词')
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield {
            type: 'text-delta',
            index: 0,
            text: isPolish
              ? '1. 核心聚焦方向与硬门槛：保留稀释制冷与本科211要求，强化极低温系统交付。'
              : '```\n1. 核心聚焦方向与硬门槛：聚焦低温制冷与精密真空仪器研发。\n2. 检索同义词：稀释制冷/极低温/液氦系统。\n```'
          }
          yield {
            type: 'finish',
            reason: { kind: 'stop' }
          }
        }
      }),
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor: vi.fn(),
      getLlm: () => mockLlm
    })

    // Seed TalentPoolStore with a candidate containing phone/email PII to verify sanitization
    await host.configStore.writeRound({
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-gen-1',
      jobContext: {
        key: '3001',
        title: '低温制冷工程师',
        requirements: '本科211以上'
      },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: 'cand-pii-1',
          name: '测试人选',
          decision: 'review',
          score: 72,
          summary: '熟悉暖通空调，联系手机13812345678邮箱test@example.com，缺少极低温经验',
          evidence: [],
          gaps: ['本科院校未体现/待核实'],
          draftReason: '待核实',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })
    await host.talentPoolStore.hydrateFromLiepinLedgerAndRounds()

    // 1. Create mode (empty currentPrompt) + extraHint
    const createRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/generate',
      body: {
        jobTitle: '低温制冷工程师',
        jobId: '3001',
        platform: 'liepin',
        extraHint: '偏稀释制冷、本科211、排除纯暖通'
      }
    })
    expect(createRes.status).toBe(200)
    const createBody = createRes.body as {
      ok: boolean
      mode: string
      provider: string
      model: string
      prompt: string
      usedCandidateContextCount: number
    }
    expect(createBody.ok).toBe(true)
    expect(createBody.mode).toBe('create')
    expect(createBody.provider).toBe('cas')
    expect(createBody.model).toBe('deepseek-v4.1-flash')
    expect(createBody.usedCandidateContextCount).toBe(1)
    // Outer markdown code fences stripped cleanly
    expect(createBody.prompt.startsWith('1. 核心聚焦方向与硬门槛')).toBe(true)
    expect(createBody.prompt).not.toContain('```')

    // Verify PII was stripped before sending to LLM & extraHint was included
    const firstUserMsg = capturedCalls[0]?.messages[0]?.content[0]?.text ?? ''
    expect(firstUserMsg).toContain('偏稀释制冷、本科211、排除纯暖通')
    expect(firstUserMsg).not.toContain('13812345678')
    expect(firstUserMsg).not.toContain('test@example.com')

    // 2. Polish mode (non-empty currentPrompt)
    const polishRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/generate',
      body: {
        jobTitle: '低温制冷工程师',
        currentPrompt: '只要本科211以上，熟悉稀释制冷机。',
        extraHint: '增加排除纯暖通说明'
      }
    })
    expect(polishRes.status).toBe(200)
    const polishBody = polishRes.body as { mode: string; prompt: string }
    expect(polishBody.mode).toBe('polish')
    expect(polishBody.prompt).toContain('保留稀释制冷')

    // Verify generating NEVER silently persisted anything to job-prompts.json
    expect(await host.jobPromptStore.list()).toEqual([])

    host.dispose()
  })

  it('returns HTTP 503 LLM_UNAVAILABLE when ctx.llm is absent and enforces owner-only HTTP 403 on /api/recruiting/job-prompts/generate', async () => {
    const dir = await makeTempDir()
    const webRoutes: Array<{
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        peer?: { principal: { kind: string } }
      ) => Promise<void> | void
    }> = []

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      effect: (cb) => {
        const dispose = cb()
        return () => dispose?.()
      },
      inject: (_deps, cb) => {
        void cb(ctx)
      },
      on: () => () => undefined
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      skipStartupHydration: true,
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: vi.fn()
    })

    const invokeRoute = async (peerKind: string, body: unknown) => {
      const payloadBuf = Buffer.from(JSON.stringify(body), 'utf8')
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/api/recruiting/job-prompts/generate'
      }) as IncomingMessage & { [Symbol.asyncIterator]: () => AsyncIterator<Buffer> }
      req[Symbol.asyncIterator] = async function* () {
        yield payloadBuf
      }
      let statusCode = 0
      let responseText = ''
      const res = {
        writeHead(code: number) {
          statusCode = code
          return this
        },
        end(chunk?: string) {
          responseText = chunk ?? ''
        }
      } as unknown as ServerResponse

      await webRoutes[0]!.handler(req, res, { principal: { kind: peerKind } })
      return { statusCode, body: JSON.parse(responseText) as Record<string, unknown> }
    }

    // 1. Non-owner peer gets 403
    const guestRes = await invokeRoute('guest', { jobTitle: '硬件工程师' })
    expect(guestRes.statusCode).toBe(403)
    expect((guestRes.body.error as { code: string }).code).toBe('FORBIDDEN_OWNER_REQUIRED')

    // 2. Owner peer with no ctx.llm gets graceful 503 LLM_UNAVAILABLE
    const ownerRes = await invokeRoute('owner', { jobTitle: '硬件工程师' })
    expect(ownerRes.statusCode).toBe(503)
    expect((ownerRes.body.error as { code: string }).code).toBe('LLM_UNAVAILABLE')
  })
})

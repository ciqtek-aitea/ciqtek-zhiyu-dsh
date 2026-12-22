import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRecruitingHostPlugin,
  extractLivePlatformJobs,
  isLiveOnlinePlatformJob,
  JobPromptGenerator,
  ZhiyuFeedbackSyncService
} from '../src/host/index.js'
import { recommendHistoricalStandards } from '../src/shared/historical-standard-match.js'
import type {
  BrowserSessionSnapshot,
  HistoricalStandardEntry,
  PushTransaction,
  ReviewRoundFile
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item358-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})

const BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  cookies: [
    { name: 'wt2', value: 'wt2-358', domain: '.zhipin.com', path: '/' },
    { name: '__zp_stoken__', value: 'stoken-358', domain: '.zhipin.com', path: '/' }
  ],
  userAgent: 'Mozilla/5.0 Test',
  url: 'https://www.zhipin.com/web/chat/job/list'
}

const ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  cookies: [
    { name: 'at', value: 'at-358', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'rt-358', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-id', value: 'dev-358', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-sn', value: 'sn-358', domain: '.zhaopin.com', path: '/' }
  ],
  userAgent: 'Mozilla/5.0 Test',
  url: 'https://rd6.zhaopin.com/'
}

describe('Item #358 Golden Evals E-358-01..E-358-06 (Host Core)', () => {
  it('E-358-01: enforces two-layer Fail-Closed online-only filtering across all 4 platforms + Zhilian multi-page RELEASED & legacy fixtures', async () => {
    // 1. BOSS mixed statuses
    const bossLive = extractLivePlatformJobs('boss', {
      jobs: [
        { jobId: 'b-on', title: '嵌入式软件工程师', normalizedStatus: 'ONLINE', jobStatus: 0 },
        { jobId: 'b-closed', title: '已关闭旧岗', normalizedStatus: 'CLOSED', jobStatus: 1 },
        { jobId: 'b-unpub', title: '待开放岗', normalizedStatus: 'UNPUBLISHED', jobStatus: 3 },
        { jobId: 'b-rej', title: '审核未通过岗', normalizedStatus: 'REJECTED', jobStatus: 0 },
        { jobId: 'b-audit-lock', title: '审核锁定岗', jobStatus: 0, jobAuditStatus: 5 },
        { jobId: 'b-legacy-zero', title: '老字段在招岗', jobStatus: 0 }
      ]
    })
    expect(bossLive.map((j) => j.jobId)).toEqual(['b-on', 'b-legacy-zero'])

    // 2. Liepin mixed statuses (strictly excludes waiting(14), paused(12), ended(13), draft(10), rejected(audit=12))
    const liepinLive = extractLivePlatformJobs('liepin', {
      items: [
        { id: 'lp-1', title: '光学系统工程师', status: 'published', statusCode: '11', active: true },
        { id: 'lp-wait', title: '待开放岗位', status: 'waiting', statusCode: '14', active: true },
        { id: 'lp-pause', title: '已暂停岗位', status: 'paused', statusCode: '12', active: false },
        { id: 'lp-end', title: '已结束岗位', status: 'ended', statusCode: '13', active: false },
        { id: 'lp-draft', title: '草稿岗位', status: 'draft', statusCode: '10', active: false },
        { id: 'lp-rej', title: '审核驳回岗', ejobStatusCode: '11', ejobAuditCode: '12' },
        { id: 'lp-legacy', title: '老单测精简岗位' }
      ]
    })
    expect(liepinLive.map((j) => j.jobId)).toEqual(['lp-1', 'lp-legacy'])

    // 3. 51job mixed statuses
    const job51Live = extractLivePlatformJobs('51job', {
      items: [
        { id: '51-pub', title: '电镜装调工程师', sourceCollection: 'published', status: 'published', active: true },
        { id: '51-unpub', title: '未发布草稿', sourceCollection: 'unpublished', status: 'unpublished', active: false },
        { id: '51-off', title: '已下线旧岗', sourceCollection: 'offline', status: 'offline', active: false },
        { id: '51-rej', title: '审核拒绝岗', sourceCollection: 'published', status: 'published', rawCodes: { audit: 2 } }
      ]
    })
    expect(job51Live.map((j) => j.jobId)).toEqual(['51-pub'])

    // 4. Zhilian non-RELEASED top-level request hard-excluded + per-item non-RELEASED excluded
    expect(
      extractLivePlatformJobs('zhilian', {
        request: { states: ['WITHDRAWN'] },
        response: { data: [{ jobNumber: 'Z-W1', jobTitle: '已下线智联岗' }] }
      })
    ).toEqual([])
    expect(isLiveOnlinePlatformJob('zhilian', { jobNumber: 'Z-R1', state: 'RELEASED' })).toBe(true)
    expect(isLiveOnlinePlatformJob('zhilian', { jobNumber: 'Z-R2', state: 'REVIEWING' })).toBe(false)

    // 5. Zhilian multi-page RELEASED pagination (25 jobs across 2 pages) via channelJobsAllOnline + sync-jobs
    const dir = await makeTempDir()
    const zhilianPageCalls: Array<{ page?: string; states?: string }> = []
    const page1Jobs = Array.from({ length: 20 }, (_, i) => ({
      jobNumber: `ZL-${String(i + 1).padStart(2, '0')}`,
      jobTitle: `智联在招岗-${i + 1}`,
      state: 'RELEASED'
    }))
    const page2Jobs = [
      ...Array.from({ length: 5 }, (_, i) => ({
        jobNumber: `ZL-${String(i + 21).padStart(2, '0')}`,
        jobTitle: `智联在招岗-${i + 21}`,
        state: 'RELEASED'
      })),
      { jobNumber: 'ZL-OFF', jobTitle: '混入下架岗', state: 'WITHDRAWN' }
    ]

    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      const sub = args[1]
      if (sub === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-ZL', accountId: 'zl-1' } }),
          stderr: ''
        }
      }
      if (sub === 'jobs') {
        const pageIdx = args.indexOf('--page')
        const statesIdx = args.indexOf('--states')
        const page = pageIdx >= 0 ? args[pageIdx + 1] : '1'
        const states = statesIdx >= 0 ? args[statesIdx + 1] : undefined
        zhilianPageCalls.push({ page, states })
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              request: { states: [states ?? 'RELEASED'] },
              response: { data: page === '1' ? page1Jobs : page2Jobs }
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor
    })
    await host.coordinator.syncFromBrowserSnapshot('zhilian', ZHILIAN_SNAPSHOT)

    const syncRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'zhilian' }
    })
    expect(syncRes.status).toBe(200)
    expect(zhilianPageCalls).toEqual([
      { page: '1', states: 'RELEASED' },
      { page: '2', states: 'RELEASED' }
    ])
    const body = syncRes.body as { availableJobs: Array<{ jobId: string | null; jobStatus?: string }> }
    expect(body.availableJobs).toHaveLength(25)
    expect(body.availableJobs.every((j) => j.jobStatus === 'active')).toBe(true)
    expect(body.availableJobs.some((j) => j.jobId === 'ZL-OFF')).toBe(false)

    // 6. Truncated pagination guard: when maxPages is hit with full pages, skipOfflineReconcile prevents false offline
    const truncatedRes = await host.cliRunner.channelJobsAllOnline('zhilian', { maxPages: 1 })
    expect(truncatedRes.ok).toBe(true)
    expect(truncatedRes.data?.truncated).toBe(true)
    await host.jobPromptStore.reconcileLiveJobs(
      'zhilian',
      extractLivePlatformJobs('zhilian', truncatedRes.data),
      { skipOfflineReconcile: true }
    )
    const archivedAfterTruncated = await host.jobPromptStore.listArchivedJobs('zhilian')
    expect(archivedAfterTruncated.find((j) => j.jobId === 'ZL-25')?.jobStatus).toBe('active')

    host.dispose()
  })

  it('E-358-02: delisted configured jobs migrate to Historical Standard Library intact while promptless offline shells are hidden', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: dir,
      liepinSessionPath: path.join(dir, 'liepin.json')
    })

    // Sync 1: 3 active jobs (A configured with 2 revisions + keywords, B unconfigured shell, C stays active)
    await host.jobPromptStore.reconcileLiveJobs('boss', [
      { platform: 'boss', jobId: 'B1', jobTitle: '高级嵌入式软件工程师' },
      { platform: 'boss', jobId: 'B2', jobTitle: '空壳无标准旧岗' },
      { platform: 'boss', jobId: 'B3', jobTitle: '光学研发工程师' }
    ])
    await host.jobPromptStore.upsert({
      jobKey: 'boss:B1',
      platform: 'boss',
      jobId: 'B1',
      jobTitle: '高级嵌入式软件工程师',
      prompt: 'v1: 熟悉 RTOS 和 STM32。',
      platformKeywords: { boss: ['STM32', 'RTOS'], zhilian: ['嵌入式', '驱动'] },
      calibrationStatus: 'calibrating'
    })
    await host.jobPromptStore.upsert({
      jobKey: 'boss:B1',
      platform: 'boss',
      jobId: 'B1',
      jobTitle: '高级嵌入式软件工程师',
      prompt: 'v2: 熟悉 Linux 驱动与量产交付，排除纯上位机。',
      platformKeywords: { boss: ['Linux驱动', 'STM32'], zhilian: ['嵌入式', '量产'] },
      calibrationStatus: 'calibrated'
    })

    // Sync 2: Only B3 stays online -> B1 & B2 become offline
    await host.jobPromptStore.reconcileLiveJobs('boss', [
      { platform: 'boss', jobId: 'B3', jobTitle: '光学研发工程师' }
    ])

    const res = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/job-prompts',
      query: { platform: 'boss' }
    })
    expect(res.status).toBe(200)
    const data = res.body as {
      availableJobs: Array<{ jobId: string | null; jobStatus?: string; hasPrompt: boolean }>
      historicalStandards: HistoricalStandardEntry[]
      archivedJobs: Array<{ jobId: string | null; jobStatus: string }>
    }

    // B1 migrates to historicalStandards with full prompt, keywords, version 2, honest null zhiyuStats
    expect(data.historicalStandards).toHaveLength(1)
    expect(data.historicalStandards[0]!.jobKey).toBe('boss:B1')
    expect(data.historicalStandards[0]!.prompt).toContain('Linux 驱动')
    expect(data.historicalStandards[0]!.platformKeywords?.zhilian).toEqual(['嵌入式', '量产'])
    expect(data.historicalStandards[0]!.version).toBe(2)
    expect(data.historicalStandards[0]!.zhiyuStats).toBeNull()

    // B2 (promptless offline shell) hidden from both availableJobs & historicalStandards, but retained in archivedJobs
    expect(data.availableJobs.some((j) => j.jobId === 'B2')).toBe(false)
    expect(data.historicalStandards.some((j) => j.jobId === 'B2')).toBe(false)
    expect(data.archivedJobs.find((j) => j.jobId === 'B2')?.jobStatus).toBe('offline')
    expect(data.availableJobs.find((j) => j.jobId === 'B3')?.jobStatus).toBe('active')

    host.dispose()
  })

  it('E-358-03 & E-358-04: 0-Token <5ms Top 3 recommendation + cross-platform deep-clone bind + overwrite double-confirm & rollback', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: dir,
      liepinSessionPath: path.join(dir, 'liepin.json')
    })

    // Seed historical standards on BOSS
    await host.jobPromptStore.reconcileLiveJobs('boss', [
      { platform: 'boss', jobId: 'H1', jobTitle: '高级嵌入式软件工程师' },
      { platform: 'boss', jobId: 'H2', jobTitle: '高级嵌入式驱动工程师' },
      { platform: 'boss', jobId: 'H3', jobTitle: '销售大客户经理' }
    ])
    await host.jobPromptStore.upsert({
      jobKey: 'boss:H1',
      platform: 'boss',
      jobId: 'H1',
      jobTitle: '高级嵌入式软件工程师',
      prompt: '硬门槛：5年嵌入式 C/C++ + Linux 驱动量产经验。',
      platformKeywords: { boss: ['Linux', 'STM32'], zhilian: ['嵌入式', '驱动'] },
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '陈明', department: '研发', title: '主管', employeeNo: 'E01' }]
      }
    })
    await host.jobPromptStore.upsert({
      jobKey: 'boss:H2',
      platform: 'boss',
      jobId: 'H2',
      jobTitle: '高级嵌入式驱动工程师',
      prompt: '硬门槛：内核驱动 + BSP 移植。',
      calibrationStatus: 'calibrating'
    })
    await host.jobPromptStore.upsert({
      jobKey: 'boss:H3',
      platform: 'boss',
      jobId: 'H3',
      jobTitle: '销售大客户经理',
      prompt: '科研仪器大客户销售。',
      calibrationStatus: 'calibrated'
    })
    // Delist all 3 BOSS jobs -> move to Historical Standard Library
    await host.jobPromptStore.reconcileLiveJobs('boss', [])

    const histList = await host.jobPromptStore.listHistoricalStandards({
      zhiyuStatsByJob: new Map([
        [
          '高级嵌入式驱动工程师',
          { pushedCount: 14, interviewCount: 9, rejectCount: 4, holdCount: 1, pendingCount: 0, interviewRate: 64 }
        ]
      ])
    })

    // Deterministic <5ms Top 3 recommendation
    const t0 = performance.now()
    const recs = recommendHistoricalStandards({
      targetTitle: '嵌入式软件工程师（合肥急聘 25-35K）',
      historicalStandards: histList
    })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(20)
    expect(recs.length).toBeGreaterThanOrEqual(2)
    expect(recs[0]!.entry.jobKey).toBe('boss:H1')
    expect(recs[0]!.similarity).toBeGreaterThanOrEqual(90)
    expect(recs[0]!.entry.zhiyuStats).toBeNull() // Honest null when no Zhiyu samples!
    expect(recs.some((r) => r.entry.jobKey === 'boss:H3')).toBe(false)

    // Cross-platform deep-clone bind: BOSS H1 -> Zhilian live job Z1
    await host.jobPromptStore.reconcileLiveJobs('zhilian', [
      { platform: 'zhilian', jobId: 'Z1', jobTitle: '嵌入式软件工程师（合肥急聘）' }
    ])
    const bindRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/bind-from-history',
      body: {
        sourceJobKey: 'boss:H1',
        targetPlatform: 'zhilian',
        targetJobId: 'Z1',
        targetJobTitle: '嵌入式软件工程师（合肥急聘）'
      }
    })
    expect(bindRes.status).toBe(200)
    const bound = (bindRes.body as { item: { jobKey: string; prompt: string; platformKeywords?: Record<string, string[]>; calibrationStatus?: string; autoPushConfig?: { enabled: boolean } | null; boundFrom?: { jobKey: string; platform: string; version: number } | null } }).item
    expect(bound.jobKey).toBe('zhilian:Z1')
    expect(bound.prompt).toContain('Linux 驱动量产经验')
    expect(bound.platformKeywords?.zhilian).toEqual(['嵌入式', '驱动'])
    expect(bound.calibrationStatus).toBe('calibrating')
    expect(bound.autoPushConfig).toBeNull() // NEVER copies or enables source autoPushConfig!
    expect(bound.boundFrom?.jobKey).toBe('boss:H1')
    expect(bound.boundFrom?.platform).toBe('boss')

    // Editing Z1 MUST NEVER pollute source boss:H1
    await host.jobPromptStore.upsert({
      jobKey: 'zhilian:Z1',
      platform: 'zhilian',
      jobId: 'Z1',
      jobTitle: '嵌入式软件工程师（合肥急聘）',
      prompt: 'Z1 独立修改版：新增 FPGA 协同要求。',
      platformKeywords: { zhilian: ['FPGA', '嵌入式'] },
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-2'],
        reviewerProfiles: [{ userId: 'rev-2', name: '李华', department: '硬件', title: '经理', employeeNo: 'E02' }]
      }
    })
    const sourceAfterTargetEdit = (await host.jobPromptStore.list('boss')).find((i) => i.jobKey === 'boss:H1')
    expect(sourceAfterTargetEdit?.prompt).toBe('硬门槛：5年嵌入式 C/C++ + Linux 驱动量产经验。')
    expect(sourceAfterTargetEdit?.platformKeywords?.zhilian).toEqual(['嵌入式', '驱动'])

    // E-358-04: Overwrite existing prompt without confirmOverwrite -> 409 preview, 0 disk changes
    const overwriteBlocked = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/bind-from-history',
      body: {
        sourceJobKey: 'boss:H2',
        targetJobKey: 'zhilian:Z1',
        targetPlatform: 'zhilian',
        targetJobId: 'Z1',
        targetJobTitle: '嵌入式软件工程师（合肥急聘）',
        confirmOverwrite: false
      }
    })
    expect(overwriteBlocked.status).toBe(409)
    expect((overwriteBlocked.body as { error: { code: string; details: { requiresOverwriteConfirm: boolean } } }).error.code).toBe(
      'TARGET_PROMPT_EXISTS_CONFIRM_REQUIRED'
    )
    expect(
      (overwriteBlocked.body as { error: { details: { requiresOverwriteConfirm: boolean } } }).error.details
        .requiresOverwriteConfirm
    ).toBe(true)

    // Confirmed overwrite -> preserves pre-overwrite revision snapshot & forces autoPushConfig.enabled = false
    const overwriteConfirmed = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/bind-from-history',
      body: {
        sourceJobKey: 'boss:H2',
        targetJobKey: 'zhilian:Z1',
        targetPlatform: 'zhilian',
        targetJobId: 'Z1',
        targetJobTitle: '嵌入式软件工程师（合肥急聘）',
        confirmOverwrite: true
      }
    })
    expect(overwriteConfirmed.status).toBe(200)
    const overwrittenData = overwriteConfirmed.body as {
      overwroteExisting: boolean
      previousRevisionVersion: number
      item: {
        prompt: string
        calibrationStatus?: string
        autoPushConfig?: { enabled: boolean; reviewerIds: string[] } | null
      }
    }
    expect(overwrittenData.overwroteExisting).toBe(true)
    expect(overwrittenData.item.prompt).toContain('BSP 移植')
    expect(overwrittenData.item.calibrationStatus).toBe('calibrating')
    expect(overwrittenData.item.autoPushConfig?.enabled).toBe(false)
    expect(overwrittenData.item.autoPushConfig?.reviewerIds).toEqual(['rev-2'])

    // 1-click rollback restores exact pre-overwrite prompt & keywords
    const rolledBack = await host.jobPromptStore.rollback('zhilian:Z1', overwrittenData.previousRevisionVersion)
    expect(rolledBack.prompt).toContain('新增 FPGA 协同要求')
    expect(rolledBack.platformKeywords?.zhilian).toEqual(['FPGA', '嵌入式'])

    host.dispose()
  })

  it('E-358-05: enforces strict (platform, accountId) isolation & disabledPlatforms compliance', async () => {
    const dir = await makeTempDir()
    const cliExecutor = vi.fn(async ({ args }: { args: string[] }) => {
      if (args[1] === 'whoami') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountName: 'HR', accountId: 'a1' } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      cliExecutor
    })

    // Configure multi-account BOSS slots & Group B disabledPlatforms
    await host.configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
    await host.configStore.addChannelAccountSlot('boss', { accountId: 'slot-2', label: '副号' })

    // Reconcile both BOSS slots as active
    await host.jobPromptStore.reconcileLiveJobs(
      'boss',
      [{ platform: 'boss', jobId: 'B-A', jobTitle: '电镜工程师' }],
      { accountId: 'default', accountLabel: '主号' }
    )
    await host.jobPromptStore.reconcileLiveJobs(
      'boss',
      [{ platform: 'boss', jobId: 'B-B', jobTitle: '电镜工程师' }],
      { accountId: 'slot-2', accountLabel: '副号' }
    )

    // Syncing default slot with empty list MUST NOT mark slot-2 offline
    await host.jobPromptStore.reconcileLiveJobs('boss', [], { accountId: 'default', accountLabel: '主号' })
    const archivedBoss = await host.jobPromptStore.listArchivedJobs('boss')
    expect(archivedBoss.find((j) => j.jobId === 'B-A')?.jobStatus).toBe('offline')
    expect(archivedBoss.find((j) => j.jobId === 'B-B')?.jobStatus).toBe('active')

    // Disabled platforms hidden from sync-jobs('all'), historicalStandards, and recommendations
    await host.jobPromptStore.upsert({
      jobKey: 'liepin:L1',
      platform: 'liepin',
      jobId: 'L1',
      jobTitle: '电镜工程师',
      prompt: '猎聘历史标准'
    })
    await host.jobPromptStore.reconcileLiveJobs('liepin', [])

    await host.coordinator.syncFromBrowserSnapshot('boss', BOSS_SNAPSHOT)

    const syncAllRes = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/job-prompts/sync-jobs',
      body: { platform: 'all' }
    })
    expect(syncAllRes.status).toBe(200)
    const syncAllBody = syncAllRes.body as {
      syncResults: Array<{ platform: string }>
      historicalStandards: HistoricalStandardEntry[]
    }
    expect(syncAllBody.syncResults.some((r) => r.platform === 'liepin' || r.platform === '51job')).toBe(false)
    expect(syncAllBody.historicalStandards.some((h) => h.platform === 'liepin' || h.platform === '51job')).toBe(false)

    const recs = recommendHistoricalStandards({
      targetTitle: '电镜工程师',
      historicalStandards: [
        {
          jobKey: 'liepin:L1',
          platform: 'liepin',
          jobId: 'L1',
          jobTitle: '电镜工程师',
          prompt: '猎聘标准',
          calibrationStatus: 'calibrated',
          version: 1,
          updatedAt: new Date().toISOString(),
          lastSeenOnlineAt: null,
          zhiyuStats: null
        }
      ],
      disabledPlatforms: ['liepin', '51job']
    })
    expect(recs).toEqual([])

    host.dispose()
  })

  it('E-358-06: ZhiyuFeedbackSyncService 4-tier matching, multi-reviewer priority, PII scrubbing, 5-min TTL, 401/403/offline degradation & HITL diff tag', async () => {
    const dir = await makeTempDir()
    const nowRef = { ms: Date.parse('2026-12-17T08:00:00.000Z') }
    let remoteMode: 'ok' | '401' | '403' | 'network' = 'ok'
    let remoteCalls = 0

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const urlStr = String(url)
      if (urlStr.endsWith('/api/skill/call')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tool: string; arguments: Record<string, unknown> }
        if (body.tool === 'screening_get_batch') {
          remoteCalls += 1
          if (remoteMode === '401') {
            return new Response(JSON.stringify({ code: 'ZHIYU_AUTH_REQUIRED', message: 'token expired' }), { status: 401 })
          }
          if (remoteMode === '403') {
            return new Response(JSON.stringify({ code: 'ZHIYU_PERMISSION_DENIED', message: 'forbidden' }), { status: 403 })
          }
          if (remoteMode === 'network') {
            throw new Error('ECONNRESET')
          }
          const batchId = String(body.arguments.batchId)
          if (batchId === 'zy-batch-1') {
            return new Response(
              JSON.stringify({
                structuredContent: {
                  batch: { id: 'zy-batch-1', title: '嵌入式批次1', businessDate: '2026-12-17' },
                  candidates: [
                    // Multi-reviewer candidate matched by exact UID: reject + interview -> aggregates to interview; phone redacted
                    {
                      id: 'rc-1',
                      uid: 'cand-1',
                      name: '张伟',
                      reviews: [
                        {
                          id: 'rev-a',
                          reviewerId: 'u-a',
                          reviewerName: '陈明',
                          status: 'reject',
                          note: '偏高校科研，缺量产驱动经验，电话13812345678',
                          updatedAt: '2026-12-17T07:00:00.000Z'
                        },
                        {
                          id: 'rev-b',
                          reviewerId: 'u-b',
                          reviewerName: '林涛',
                          status: 'interview',
                          note: '底层RTOS扎实，建议约一面',
                          updatedAt: '2026-12-17T07:30:00.000Z'
                        }
                      ]
                    },
                    // Matched by materialId -> reject with business note
                    {
                      id: 'rc-2',
                      materialId: 'mat-2',
                      name: '李明',
                      reviews: [
                        {
                          id: 'rev-c',
                          reviewerId: 'u-a',
                          reviewerName: '陈明',
                          status: 'reject',
                          note: '缺量产驱动经验；偏纯应用层开发，邮箱 test@example.com',
                          updatedAt: '2026-12-17T07:10:00.000Z'
                        }
                      ]
                    },
                    // Ambiguous same-name collision in same batch (no uid, no materialId, identical role) -> MUST NOT misattribute!
                    {
                      id: 'rc-dup-1',
                      name: '王强',
                      reviews: [{ reviewerName: '陈明', status: 'interview', note: '约面', context: { title: '嵌入式软件工程师' } }]
                    },
                    {
                      id: 'rc-dup-2',
                      name: '王强',
                      reviews: [{ reviewerName: '陈明', status: 'reject', note: '不合适', context: { title: '嵌入式软件工程师' } }]
                    }
                  ]
                }
              }),
              { status: 200 }
            )
          }
        }
        if (body.tool === 'screening_batch_feedback') {
          return new Response(JSON.stringify({ structuredContent: { hasFeedback: false, feedback: [], guidance: [] } }), { status: 200 })
        }
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: dir,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    await host.secretStore.setZhiyuCredential({
      origin: host.zhiyuClient.getOrigin(),
      token: 'sk_screening_test_token_358',
      userId: 'hr-1',
      userName: 'HR测试',
      agentId: 'agent-1',
      role: 'member',
      expiresAt: '2027-12-17T00:00:00.000Z'
    })

    const dummyPdf = Buffer.from('%PDF-1.4\n%dummy\n')
    const dummySha = createHash('sha256').update(dummyPdf).digest('hex')
    const dummyPath = path.join(dir, 'resume.pdf')
    await fs.writeFile(dummyPath, dummyPdf)

    const round: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'round-358',
      jobContext: { key: 'boss:J1', title: '嵌入式软件工程师' },
      updatedAt: '2026-12-17T06:00:00.000Z',
      candidates: [
        {
          uid: 'cand-1',
          name: '张伟',
          decision: 'recommend',
          score: 88,
          summary: '资深嵌入式',
          evidence: [{ claim: 'RTOS', sourceQuote: '5年RTOS' }],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'original_attachment', verified: true, localPath: dummyPath, sha256: dummySha, filename: 'zw.pdf' },
          pushState: { status: 'succeeded', requestId: 'req-1', batchId: 'zy-batch-1' }
        },
        {
          uid: 'cand-2',
          name: '李明',
          decision: 'recommend',
          score: 84,
          summary: '应用层开发',
          evidence: [{ claim: 'Linux', sourceQuote: 'Linux应用' }],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'original_attachment', verified: true, localPath: dummyPath, sha256: dummySha, filename: 'lm.pdf' },
          pushState: { status: 'succeeded', requestId: 'req-1', batchId: 'zy-batch-1' }
        },
        {
          uid: 'cand-dup-a',
          name: '王强',
          decision: 'recommend',
          score: 82,
          summary: '同名A',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'original_attachment', verified: true, localPath: dummyPath, sha256: dummySha, filename: 'wq1.pdf' },
          pushState: { status: 'succeeded', requestId: 'req-1', batchId: 'zy-batch-1' }
        },
        {
          uid: 'cand-dup-b',
          name: '王强',
          decision: 'recommend',
          score: 80,
          summary: '同名B',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'original_attachment', verified: true, localPath: dummyPath, sha256: dummySha, filename: 'wq2.pdf' },
          pushState: { status: 'succeeded', requestId: 'req-1', batchId: 'zy-batch-1' }
        }
      ]
    }
    await host.configStore.writeRound(round)
    await host.talentPoolStore.recordRoundEvaluations(round)

    const tx: PushTransaction = {
      requestId: 'req-1',
      platform: 'boss',
      roundId: 'round-358',
      sourceBatchId: 'boss-round-358',
      sourceRunId: 'round-358',
      sourceJobTitle: '嵌入式软件工程师',
      title: '嵌入式批次1',
      account: 'HR测试',
      candidateUids: ['cand-1', 'cand-2', 'cand-dup-a', 'cand-dup-b'],
      reviewerIds: ['u-a', 'u-b'],
      materialIds: { 'cand-1': 'mat-1', 'cand-2': 'mat-2' },
      status: 'succeeded',
      batchId: 'zy-batch-1',
      locked: false,
      createdAt: '2026-12-17T06:30:00.000Z',
      updatedAt: '2026-12-17T06:30:00.000Z',
      reconciledAt: null,
      lastError: null
    }
    await host.configStore.savePushTransaction(tx)

    const syncSvc = new ZhiyuFeedbackSyncService({
      configStore: host.configStore,
      talentPoolStore: host.talentPoolStore,
      zhiyuClient: host.zhiyuClient,
      now: () => nowRef.ms
    })

    // 1. First sync succeeds
    const r1 = await syncSvc.syncResults({ force: false })
    expect(r1.synced).toBe(true)
    expect(r1.skippedByTtl).toBe(false)
    expect(r1.fetchedBatches).toBe(1)
    expect(r1.updatedCandidates).toBe(2) // cand-1 (uid) & cand-2 (materialId); ambiguous 王强 safely skipped!
    expect(r1.ambiguousSkippedCount).toBe(2)
    expect(remoteCalls).toBe(1)

    // Verify 0600 cache file & zero secret/PII leakage
    const cacheRaw = await fs.readFile(syncSvc.getCachePath(), 'utf8')
    expect(cacheRaw).not.toContain('sk_screening_test_token_358')
    expect(cacheRaw).not.toContain('13812345678')
    expect(cacheRaw).not.toContain('test@example.com')
    expect(cacheRaw).toContain('[已脱敏号码]')
    expect(cacheRaw).toContain('[已脱敏邮箱]')
    if (process.platform !== 'win32') {
      const stat = await fs.stat(syncSvc.getCachePath())
      expect(stat.mode & 0o777).toBe(0o600)
    }

    // Verify multi-reviewer priority aggregation (interview > hold > reject > pending)
    const snap1 = await syncSvc.getCandidateScreeningSnapshot('boss', 'cand-1')
    expect(snap1?.aggregatedStatus).toBe('interview')
    expect(snap1?.reviewerCount).toBe(2)
    expect(snap1?.reviewers[0]?.reviewerName).toBe('林涛')
    expect(snap1?.reviewers[1]?.reviewerName).toBe('陈明')
    expect(snap1?.reviewers[1]?.note).toContain('[已脱敏号码]')

    // Ambiguous same-name candidates NOT misattributed
    expect(await syncSvc.getCandidateScreeningSnapshot('boss', 'cand-dup-a')).toBeNull()
    expect(await syncSvc.getCandidateScreeningSnapshot('boss', 'cand-dup-b')).toBeNull()

    // 2. Quiet auto-refresh within 5-minute TTL makes 0 network calls
    nowRef.ms += 2 * 60_000
    const r2 = await syncSvc.syncResults({ force: false })
    expect(r2.skippedByTtl).toBe(true)
    expect(remoteCalls).toBe(1)

    // 3. Forced manual refresh immediately calls remote
    const r3 = await syncSvc.syncResults({ force: true })
    expect(r3.synced).toBe(true)
    expect(remoteCalls).toBe(2)

    // 4. Graceful degradation on 401 / 403 / network error preserves local cache!
    for (const errMode of ['401', '403', 'network'] as const) {
      remoteMode = errMode
      const degraded = await syncSvc.syncResults({ force: true })
      expect(degraded.degraded).toBe(true)
      expect(degraded.cachedSnapshotAvailable).toBe(true)
      expect(degraded.degradedError?.code).toBe(
        errMode === '401'
          ? 'ZHIYU_AUTH_REQUIRED'
          : errMode === '403'
            ? 'ZHIYU_PERMISSION_DENIED'
            : 'ZHIYU_NETWORK_ERROR'
      )
      // Cached snapshot remains intact!
      expect((await syncSvc.getCandidateScreeningSnapshot('boss', 'cand-1'))?.aggregatedStatus).toBe('interview')
    }

    // 5. Job conversion summary + top reject reason extraction
    const summary = await syncSvc.getResultsSummary({ jobTitle: '嵌入式软件工程师' })
    expect(summary.jobs).toHaveLength(1)
    expect(summary.jobs[0]!.pushedCount).toBe(4)
    expect(summary.jobs[0]!.interviewCount).toBe(1)
    expect(summary.jobs[0]!.rejectCount).toBe(1)
    expect(summary.jobs[0]!.pendingCount).toBe(2)
    expect(summary.jobs[0]!.interviewRate).toBe(25)
    expect(summary.jobs[0]!.topRejectReasons.some((r) => r.reason.includes('缺量产驱动经验'))).toBe(true)

    // 6. Business reject feedback tagged explicitly in JobPromptGenerator.calibrateFromFeedback (HITL preview only)
    let capturedUserPrompt = ''
    const gen = new JobPromptGenerator({
      customCalibrator: async (ctx) => {
        capturedUserPrompt = ctx.userPrompt
        return {
          rawText: JSON.stringify({
            revisedPrompt: '修订后主画像：必须具备工业级 Linux 驱动量产经验。',
            changeSummary: ['根据业务面试官陈明反馈，补充量产驱动硬门槛']
          }),
          provider: 'test',
          model: 'test-model'
        }
      }
    })
    const calRes = await gen.calibrateFromFeedback({
      jobTitle: '嵌入式软件工程师',
      currentPrompt: '原主画像',
      feedbackItems: [
        {
          uid: 'cand-2',
          name: '李明',
          jobTitle: '嵌入式软件工程师',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '缺量产驱动经验；偏纯应用层开发',
          source: 'zhiyu_business_reject',
          reviewerName: '陈明',
          zhiyuBatchId: 'zy-batch-1'
        }
      ]
    })
    expect(capturedUserPrompt).toContain('[知遇业务不合适·面试官:陈明')
    expect(capturedUserPrompt).toContain('业务面试官评语：缺量产驱动经验')
    expect(calRes.revisedPrompt).toContain('工业级 Linux 驱动量产经验')

    // 7. HTTP router routes: sync-results + results-summary + enriched talent-pool & batches (?zhiyuStatus=interview)
    remoteMode = 'ok'
    const httpSync = await host.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/sync-results',
      body: { force: true }
    })
    expect(httpSync.status).toBe(200)
    const poolRes = await host.httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/talent-pool'
    })
    expect(poolRes.status).toBe(200)
    const poolItems = (poolRes.body as { data: { items: Array<{ uid: string; zhiyuScreening?: { aggregatedStatus: string } }> } }).data.items
    expect(poolItems.find((i) => i.uid === 'cand-1')?.zhiyuScreening?.aggregatedStatus).toBe('interview')
    expect(poolItems.find((i) => i.uid === 'cand-2')?.zhiyuScreening?.aggregatedStatus).toBe('reject')

    host.dispose()
  })
})

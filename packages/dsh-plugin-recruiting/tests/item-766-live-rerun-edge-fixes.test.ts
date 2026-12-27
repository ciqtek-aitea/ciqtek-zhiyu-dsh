import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  evaluateRecruitingSpecialistShellHygieneGuard,
  RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE
} from '../src/host/guard-policy.js'
import { extractZhilianQuotaScenes } from '../src/host/services/channel-coordinator.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import { JobRotationStore } from '../src/host/services/job-rotation-store.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item766-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function syncPlatformCookies(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  platform: PlatformId,
  accountId = 'default'
) {
  const cookies =
    platform === 'zhilian'
      ? [
          { name: 'at', value: `at-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: `rt-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-id', value: 'dev-766', domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-sn', value: 'sn-766', domain: '.zhaopin.com', path: '/' }
        ]
      : [{ name: 'wt2', value: `wt2-${accountId}`, domain: '.zhipin.com', path: '/' }]
  await host.coordinator.syncFromBrowserSnapshot(
    platform,
    {
      url:
        platform === 'zhilian'
          ? 'https://rd6.zhaopin.com/app/index'
          : 'https://www.zhipin.com/web/chat/index',
      userAgent: 'Mozilla/5.0 Chrome/134',
      cookies
    },
    accountId
  )
}

describe('Item #766: Live-rerun 4 edge bugs (Zhilian search quota pre-check, paginated inbox reconcile, BOSS job alias merge, shell guard hardening)', () => {
  // =========================================================================
  // Bug 1: Zhilian searchChat=0 && freelyChat=0 with talent>0 pre-check + greet ROUND_BUDGET_LIMIT guidance
  // =========================================================================
  it('Bug 1a: blocks Zhilian search at 0 network with ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED when verified quota confirms searchChat=0, freelyChat=0, talent>0, and NEVER blocks uncertain/available quotas', async () => {
    expect(isBenignNonFaultError('ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED')).toBe(true)

    // Unit check for extractZhilianQuotaScenes across array and map formats
    const arrExtract = extractZhilianQuotaScenes({
      scenes: [
        { scene: 'searchChat', total: 0, used: 0, unused: 0 },
        { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
        { scene: 'talent', total: 183, used: 0, unused: 183 }
      ]
    })
    expect(arrExtract).toMatchObject({
      hasZhilianScenes: true,
      searchChatRemaining: 0,
      freelyChatRemaining: 0,
      talentRemaining: 183
    })

    const dir = await makeTempDir('item766-bug1-search-')
    let searchCalls = 0
    let quotaMode: 'none' | 'exhausted_with_talent' | 'partial_unknown' | 'has_search' | 'has_freely' | 'all_zero' =
      'none'

    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'ZL_CMQ_2', accountName: '蔡梦晴' } }),
          stderr: ''
        }
      }
      if (args.includes('quota')) {
        if (quotaMode === 'none') {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
        if (quotaMode === 'exhausted_with_talent') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                scenes: [
                  { scene: 'searchChat', total: 0, used: 0, unused: 0 },
                  { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
                  { scene: 'talent', total: 183, used: 0, unused: 183 }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (quotaMode === 'partial_unknown') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                scenes: [
                  { scene: 'searchChat', total: 0, used: 0, unused: 0 },
                  { scene: 'talent', total: 183, used: 0, unused: 183 }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (quotaMode === 'has_search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                scenes: [
                  { scene: 'searchChat', total: 20, used: 5, unused: 15 },
                  { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
                  { scene: 'talent', total: 183, used: 0, unused: 183 }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (quotaMode === 'has_freely') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                scenes: [
                  { scene: 'searchChat', total: 0, used: 0, unused: 0 },
                  { scene: 'freelyChat', total: 50, used: 10, unused: 40 },
                  { scene: 'talent', total: 183, used: 0, unused: 183 }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              scenes: [
                { scene: 'searchChat', total: 0, used: 0, unused: 0 },
                { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
                { scene: 'talent', total: 0, used: 0, unused: 0 }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('search') && !args.includes('schema')) {
        searchCalls += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [], hasMore: false } }), stderr: '' }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'zhilian')

      // 1. No quota data yet -> MUST NOT falsely block
      const noQuotaRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(noQuotaRes.ok).toBe(true)
      expect(searchCalls).toBe(1)

      // 2. Real-world Chuangan / Cai Mengqing scenario: searchChat=0, freelyChat=0, talent=183
      quotaMode = 'exhausted_with_talent'
      await host.toolRegistry.invokeTool('recruit_channel_quota', { platform: 'zhilian' })

      const blockedRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as {
        ok: boolean
        errorCode?: string
        errorMessage?: string
        data?: {
          recommendedFallbackTool?: string
          searchChatRemaining?: number
          freelyChatRemaining?: number
          talentRemaining?: number
          actionCueZh?: string
        }
      }
      expect(blockedRes.ok).toBe(false)
      expect(blockedRes.errorCode).toBe('ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED')
      expect(blockedRes.data?.recommendedFallbackTool).toBe('recruit_channel_recommend')
      expect(blockedRes.data?.searchChatRemaining).toBe(0)
      expect(blockedRes.data?.freelyChatRemaining).toBe(0)
      expect(blockedRes.data?.talentRemaining).toBe(183)
      expect(blockedRes.errorMessage).toContain('183')
      expect(blockedRes.errorMessage).toContain('recruit_channel_recommend')
      // Strictly 0 network search calls!
      expect(searchCalls).toBe(1)

      // schemaOnly=true is NEVER blocked
      const schemaRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        schemaOnly: true
      })) as { ok: boolean }
      expect(schemaRes.ok).toBe(true)

      // 3. Partial/uncertain quota (freelyChat missing) -> MUST NOT falsely block
      quotaMode = 'partial_unknown'
      await host.toolRegistry.invokeTool('recruit_channel_quota', { platform: 'zhilian' })
      const partialRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(partialRes.ok).toBe(true)
      expect(searchCalls).toBe(2)

      // 4. searchChat > 0 -> allowed
      quotaMode = 'has_search'
      await host.toolRegistry.invokeTool('recruit_channel_quota', { platform: 'zhilian' })
      const hasSearchRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(hasSearchRes.ok).toBe(true)
      expect(searchCalls).toBe(3)

      // 5. freelyChat > 0 -> allowed
      quotaMode = 'has_freely'
      await host.toolRegistry.invokeTool('recruit_channel_quota', { platform: 'zhilian' })
      const hasFreelyRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(hasFreelyRes.ok).toBe(true)
      expect(searchCalls).toBe(4)

      // 6. All zero (talent === 0 too) -> does not falsely redirect to empty recommend pool
      quotaMode = 'all_zero'
      await host.toolRegistry.invokeTool('recruit_channel_quota', { platform: 'zhilian' })
      const allZeroRes = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(allZeroRes.ok).toBe(true)
      expect(searchCalls).toBe(5)
    } finally {
      host.dispose()
    }
  })

  it('Bug 1b: enriches Zhilian greet (source="search") ROUND_BUDGET_LIMIT with direct recommend-pool guidance and blocks subsequent search at 0 network', async () => {
    const dir = await makeTempDir('item766-bug1-greet-')
    let searchCalls = 0
    let quotaReadyForGreet = false
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'ZL_CMQ_2', accountName: '蔡梦晴' } }),
          stderr: ''
        }
      }
      if (args.includes('quota')) {
        if (!quotaReadyForGreet) {
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              scenes: [
                { scene: 'searchChat', total: 0, used: 0, unused: 0 },
                { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
                { scene: 'talent', total: 183, used: 0, unused: 183 }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('search')) {
        searchCalls += 1
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  userMasterId: '766001',
                  userId: '766001',
                  resumeNumber: 'RN_766_SEARCH_1',
                  name: '李工',
                  jobNumber: 'J_CMQ'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('greet')) {
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            error: {
              code: 'ROUND_BUDGET_LIMIT',
              message: 'search 渠道本轮预算上限为 0（ROUND_BUDGET_LIMIT）'
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'zhilian')
      // Ensure no pre-cached quota so first search runs (simulating cold start before quota sync finished)
      const firstSearch = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '低温'
      })) as { ok: boolean }
      expect(firstSearch.ok).toBe(true)
      expect(searchCalls).toBe(1)
      quotaReadyForGreet = true

      // Archive verified full online resume so greet passes full-resume + redline gate
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: '766001',
          candidateRef: 'RN_766_SEARCH_1',
          name: '李工',
          resumeText:
            '姓名：李工\n年龄：29岁\n学历：硕士 · 中国科学技术大学 · 凝聚态物理\n工作经历：2021.07-至今 某科研院所 低温测控工程师，主导稀释制冷机低温系统集成与测控软件研发，具备丰富实战项目经验。'
        },
        {
          platform: 'zhilian',
          accountId: 'default',
          uid: '766001',
          candidateRef: 'RN_766_SEARCH_1',
          jobId: 'J_CMQ'
        }
      )

      const greetRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'zhilian',
        execute: true,
        source: 'search',
        candidateRef: 'RN_766_SEARCH_1',
        greetingText: '您好，看到您的低温测控研发背景非常契合，方便聊聊吗？',
        input: {
          uid: '766001',
          resumeNumber: 'RN_766_SEARCH_1',
          jobNumber: 'J_CMQ',
          source: 'search'
        }
      })) as {
        ok: boolean
        errorCode?: string
        errorMessage?: string
        signal?: { remediation?: string }
        data?: { recommendedFallbackTool?: string; talentRemaining?: number; actionCueZh?: string }
      }
      expect(greetRes.ok).toBe(false)
      expect(greetRes.errorCode).toBe('ROUND_BUDGET_LIMIT')
      expect(greetRes.data?.recommendedFallbackTool).toBe('recruit_channel_recommend')
      expect(greetRes.data?.talentRemaining).toBe(183)
      expect(greetRes.errorMessage).toContain('recruit_channel_recommend')
      expect(greetRes.signal?.remediation).toContain('recruit_channel_recommend')

      // Subsequent search is now immediately blocked at 0 network because quota observed during greet synced!
      const secondSearch = (await host.toolRegistry.invokeTool('recruit_channel_search', {
        platform: 'zhilian',
        jobId: 'J_CMQ',
        keyword: '超导'
      })) as { ok: boolean; errorCode?: string }
      expect(secondSearch.ok).toBe(false)
      expect(secondSearch.errorCode).toBe('ZHILIAN_SEARCH_CHAT_QUOTA_EXHAUSTED')
      expect(searchCalls).toBe(1)
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // Bug 2: Paginated inbox reconcile sets inboxReconciledAtMs vs genuine failure/degradation stays blocked
  // =========================================================================
  it('Bug 2: marks inboxReconciledAtMs for benign paginated truncation (Zhilian >30 all-tab & BOSS 645-session paginated_truncation), while keeping genuine failures/degradations strictly blocked', async () => {
    const dir = await makeTempDir('item766-bug2-inbox-')
    const clock = Date.parse('2026-12-27T04:00:00Z')
    let zhilianCase: 'benign_paginated' | 'review_required' | 'read_incomplete' = 'benign_paginated'
    let bossCase: 'paginated_truncation' | 'unverified_fallback' | 'auth_lost' | 'read_incomplete' =
      'paginated_truncation'

    const mockExec: CommandExecutor = async ({ args }) => {
      const bin = args[0] ?? ''
      if (args.includes('whoami')) {
        const isBoss = bin.includes('boss')
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountId: isBoss ? 'BOSS_CJ' : 'ZL_1', accountName: isBoss ? '陈锦' : '智联HR' }
          }),
          stderr: ''
        }
      }
      if (bin.includes('zhilian') && args.includes('conversations')) {
        const isUnread = args.includes('--unread')
        if (zhilianCase === 'benign_paginated') {
          if (isUnread) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { items: [], complete: true, hasMore: false } }),
              stderr: ''
            }
          }
          // Real-world Zhilian `tab:"全部"` >30 chats returning exitCode=2 PARTIAL_OK + partial=true, complete=false, hasMore=true
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: {
                partial: true,
                complete: false,
                hasMore: true,
                items: Array.from({ length: 30 }, (_, i) => ({
                  uid: String(50000 + i),
                  sessionId: `s_${i}`,
                  unreadCount: 0,
                  lastSenderType: 'STAFF',
                  lastMsgTime: new Date(clock - i * 60_000).toISOString()
                }))
              },
              error: {
                code: 'RESULT_INCOMPLETE',
                message: '已达到单页 30 条上限',
                details: { category: 'paginated_truncation' }
              }
            }),
            stderr: ''
          }
        }
        if (zhilianCase === 'review_required') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                partial: true,
                complete: false,
                hasMore: true,
                code: 'COMMUNICATION_REVIEW_REQUIRED',
                pendingEvidence: [{ reason: 'network_retry_exhausted' }],
                items: []
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 2,
          stdout: JSON.stringify({
            ok: false,
            status: 'partial',
            data: { ok: false, nonAuthFailure: true, items: [] },
            error: {
              code: 'READ_INCOMPLETE',
              message: '接口超时中断',
              details: { category: 'partial_read_incomplete', nonAuthFailure: true }
            }
          }),
          stderr: ''
        }
      }
      if (bin.includes('boss') && args.includes('inbox')) {
        const outIdx = args.indexOf('--out')
        const outFile = outIdx >= 0 ? args[outIdx + 1] : null
        if (bossCase === 'paginated_truncation') {
          if (outFile) {
            await fs.mkdir(path.dirname(outFile), { recursive: true })
            await fs.writeFile(
              outFile,
              JSON.stringify({
                complete: false,
                partial: true,
                hasMore: true,
                category: 'paginated_truncation',
                unknownUnreadSessions: 0,
                unreadTotal: 0,
                items: [
                  {
                    sessionId: '88001:0',
                    uid: '88001',
                    origin: 'recruiterInitiated',
                    unreadCount: 0,
                    lastSenderType: 'STAFF',
                    lastMsgTime: new Date(clock - 60_000).toISOString()
                  }
                ]
              }),
              'utf8'
            )
          }
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: { complete: false, partial: true, hasMore: true, unknownUnreadSessions: 0 },
              error: {
                code: 'INBOX_INCOMPLETE',
                message: '已达到本轮分页上限（645 会话）',
                details: { category: 'paginated_truncation' }
              }
            }),
            stderr: ''
          }
        }
        if (bossCase === 'unverified_fallback') {
          if (outFile) {
            await fs.mkdir(path.dirname(outFile), { recursive: true })
            await fs.writeFile(
              outFile,
              JSON.stringify({
                complete: false,
                unknownUnreadSessions: 18,
                nativeUnreadFallbackReason: 'UNREAD_JOB_SCOPE_MISMATCH',
                items: [
                  {
                    sessionId: '88002:0',
                    uid: '88002',
                    origin: 'candidateInitiated',
                    unreadCount: null,
                    lastMsgTime: new Date(clock - 60_000).toISOString()
                  }
                ]
              }),
              'utf8'
            )
          }
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: { complete: false, unknownUnreadSessions: 18 },
              error: { code: 'INBOX_INCOMPLETE', message: 'unknownUnreadSessions' }
            }),
            stderr: ''
          }
        }
        if (bossCase === 'read_incomplete') {
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: { ok: false, nonAuthFailure: true, items: [] },
              error: {
                code: 'READ_INCOMPLETE',
                message: '网络中断导致对账未完成',
                details: { category: 'partial_read_incomplete', nonAuthFailure: true }
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 2,
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'AUTH_REQUIRED', message: '登录态失效', details: { authFailure: true } }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      roundProgressOptions: { now: () => clock },
      now: () => clock,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'zhilian')
      await syncPlatformCookies(host, 'boss')

      // 1. Zhilian >30 chats benign pagination -> marks inboxReconciledAtMs & banner shows 收件已清
      const zlBenign = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-zl-ok', isAutomatedTurn: true, deliveryId: 'del-zl-ok', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(zlBenign.ok).toBe(true)
      expect(zlBenign.data.unreadState).toBe('verified')
      expect(zlBenign.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(zlBenign.data.progressBanner).toContain('收件已清')
      expect(zlBenign.data.progressBanner).not.toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-zl-ok')).toBe(true)

      // 2. BOSS Chen Jin 645 sessions `paginated_truncation` -> marks inboxReconciledAtMs & banner shows 收件已清
      const bossBenign = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'boss', mode: 'reconcile' },
        { sessionId: 'sess-boss-ok', isAutomatedTurn: true, deliveryId: 'del-boss-ok', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          paginatedTruncation?: boolean
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(bossBenign.ok).toBe(true)
      expect(bossBenign.data.unreadState).toBe('verified')
      expect(bossBenign.data.paginatedTruncation).toBe(true)
      expect(bossBenign.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(bossBenign.data.progressBanner).toContain('收件已清')
      expect(bossBenign.data.progressBanner).not.toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('boss', 'default', 'sess-boss-ok')).toBe(true)

      // 3. Negative: BOSS unverified_fallback -> MUST NOT mark inboxReconciledAtMs!
      bossCase = 'unverified_fallback'
      const bossDegraded = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'boss', mode: 'reconcile' },
        { sessionId: 'sess-boss-deg', isAutomatedTurn: true, deliveryId: 'del-boss-deg', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(bossDegraded.ok).toBe(true)
      expect(bossDegraded.data.unreadState).toBe('unverified_fallback')
      expect(bossDegraded.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(bossDegraded.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('boss', 'default', 'sess-boss-deg')).toBe(false)

      // 4. Negative: Zhilian COMMUNICATION_REVIEW_REQUIRED -> MUST NOT mark inboxReconciledAtMs!
      zhilianCase = 'review_required'
      const zlReview = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-zl-rev', isAutomatedTurn: true, deliveryId: 'del-zl-rev', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: { roundProgress?: { inboxReconciledAtMs: number | null }; progressBanner?: string }
      }
      expect(zlReview.ok).toBe(true)
      expect(zlReview.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(zlReview.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-zl-rev')).toBe(false)

      // 5. Negative: READ_INCOMPLETE / nonAuthFailure & AUTH_REQUIRED -> fail & never mark fresh
      bossCase = 'read_incomplete'
      const bossReadFail = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'boss', mode: 'reconcile' },
        { sessionId: 'sess-boss-fail', isAutomatedTurn: true, deliveryId: 'del-boss-fail', deliveryStartedAtMs: clock }
      )) as { ok: boolean }
      expect(bossReadFail.ok).toBe(false)
      expect(host.roundProgressTracker.isInboxReconcileFresh('boss', 'default', 'sess-boss-fail')).toBe(false)

      zhilianCase = 'read_incomplete'
      const zlReadFail = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-zl-fail', isAutomatedTurn: true, deliveryId: 'del-zl-fail', deliveryStartedAtMs: clock }
      )) as { ok: boolean }
      expect(zlReadFail.ok).toBe(false)
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-zl-fail')).toBe(false)

      bossCase = 'auth_lost'
      const bossAuthFail = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'boss', mode: 'reconcile' },
        { sessionId: 'sess-boss-auth', isAutomatedTurn: true, deliveryId: 'del-boss-auth', deliveryStartedAtMs: clock }
      )) as { ok: boolean }
      expect(bossAuthFail.ok).toBe(false)
      expect(host.roundProgressTracker.isInboxReconcileFresh('boss', 'default', 'sess-boss-auth')).toBe(false)
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // Bug 3: BOSS encryptJobId vs numeric jobId canonical job merge
  // =========================================================================
  it('Bug 3a: merges BOSS encryptJobId (recommend) and numeric jobId (greet) for same jobTitle into 1 canonical slot without doubling target greets, while keeping distinct same-title jobs isolated', async () => {
    const dir = await makeTempDir('item766-bug3-unit-')
    let clock = Date.parse('2026-12-27T05:00:00Z')
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      now: () => clock,
      targetGreetsByPlatform: { boss: 10 }
    })

    // Exact Chuangan BOSS reproduction: recommend registers encryptJobId, greet registers numeric jobId
    tracker.recordEvent('boss', 'default', 'sess-cg', {
      kind: 'sourcing_page',
      streamKey: 'recommend:1c8e31248215b4910n1939W6ElRW',
      jobId: '1c8e31248215b4910n1939W6ElRW',
      jobTitle: '客户经理',
      freshCards: 15,
      exhausted: false
    })
    for (let i = 0; i < 6; i += 1) {
      tracker.recordEvent('boss', 'default', 'sess-cg', {
        kind: 'greet_succeeded',
        jobId: '597487266',
        jobTitle: '客户经理'
      })
    }
    const midSnap = tracker.getSnapshot('boss', 'default', 'sess-cg')!
    expect(midSnap.jobProgress).toHaveLength(1)
    expect(midSnap.jobProgress[0]?.jobTitle).toBe('客户经理')
    expect(midSnap.jobProgress[0]?.greetsSucceeded).toBe(6)
    expect(midSnap.jobProgress[0]?.targetGreets).toBe(10)
    expect(midSnap.progressBanner).toContain('客户经理 6/10')
    expect(midSnap.progressBanner).not.toContain('0/10')
    expect(midSnap.progressBanner).not.toContain('/20')
    expect(midSnap.targetMet).toBe(false)

    // 4 more greets reach 10/10 -> targetMet=true (NOT stuck waiting for 20!)
    for (let i = 0; i < 4; i += 1) {
      tracker.recordEvent('boss', 'default', 'sess-cg', {
        kind: 'greet_succeeded',
        jobId: '597487266',
        jobTitle: '客户经理'
      })
    }
    const doneSnap = tracker.getSnapshot('boss', 'default', 'sess-cg')!
    expect(doneSnap.jobProgress).toHaveLength(1)
    expect(doneSnap.targetMet).toBe(true)
    expect(doneSnap.exitReason).toBe('target_greets_reached')

    // Retroactive merge via explicit alias registration (even when title was initially absent on one side!)
    tracker.recordEvent('boss', 'slot-2', 'sess-retro', {
      kind: 'sourcing_page',
      jobId: 'enc_retro_01',
      freshCards: 10
    })
    tracker.recordEvent('boss', 'slot-2', 'sess-retro', {
      kind: 'greet_succeeded',
      jobId: '600001'
    })
    expect(tracker.getSnapshot('boss', 'slot-2', 'sess-retro')!.jobProgress).toHaveLength(2)
    tracker.registerJobAliases('boss', 'slot-2', [
      { jobId: '600001', linkedPlatformJobIds: ['enc_retro_01'], jobTitle: '光学工程师' }
    ])
    const afterAlias = tracker.getSnapshot('boss', 'slot-2', 'sess-retro')!
    expect(afterAlias.jobProgress).toHaveLength(1)
    expect(afterAlias.jobProgress[0]?.greetsSucceeded).toBe(1)
    expect(afterAlias.jobProgress[0]?.pagesScanned).toBe(1)
    expect(afterAlias.jobProgress[0]?.jobTitle).toBe('光学工程师')

    // Negative control: slot with TWO distinct active jobs sharing title "客户经理" MUST NOT merge across jobs!
    tracker.registerJobAliases('boss', 'slot-dup', [
      { jobId: '597487266', encryptJobId: 'enc_mgr_hefei', jobTitle: '客户经理' },
      { jobId: '597487267', encryptJobId: 'enc_mgr_shanghai', jobTitle: '客户经理' }
    ])
    tracker.recordEvent('boss', 'slot-dup', 'sess-dup', {
      kind: 'sourcing_page',
      jobId: 'enc_mgr_hefei',
      jobTitle: '客户经理',
      freshCards: 10
    })
    tracker.recordEvent('boss', 'slot-dup', 'sess-dup', {
      kind: 'greet_succeeded',
      jobId: '597487266',
      jobTitle: '客户经理'
    })
    tracker.recordEvent('boss', 'slot-dup', 'sess-dup', {
      kind: 'sourcing_page',
      jobId: 'enc_mgr_shanghai',
      jobTitle: '客户经理',
      freshCards: 10
    })
    tracker.recordEvent('boss', 'slot-dup', 'sess-dup', {
      kind: 'greet_succeeded',
      jobId: '597487267',
      jobTitle: '客户经理'
    })
    // Unmapped third encrypted ID with ambiguous title "客户经理" MUST NOT guess and merge into either job!
    tracker.recordEvent('boss', 'slot-dup', 'sess-dup', {
      kind: 'greet_succeeded',
      jobId: 'enc_unknown_mgr',
      jobTitle: '客户经理'
    })
    const dupSnap = tracker.getSnapshot('boss', 'slot-dup', 'sess-dup')!
    expect(dupSnap.jobProgress).toHaveLength(3)
    const hefeiJob = dupSnap.jobProgress.find((j) => j.jobId === 'enc_mgr_hefei' || j.jobId === '597487266')
    const shanghaiJob = dupSnap.jobProgress.find((j) => j.jobId === 'enc_mgr_shanghai' || j.jobId === '597487267')
    expect(hefeiJob?.greetsSucceeded).toBe(1)
    expect(shanghaiJob?.greetsSucceeded).toBe(1)

    // JobRotationStore parity: merges encryptJobId + numeric jobId cleanly and persists deduplicated state
    const rot = new JobRotationStore({ workbenchDir: dir, now: () => clock })
    await rot.recordJobActivity({
      platform: 'boss',
      accountId: 'default',
      jobId: '1c8e31248215b4910n1939W6ElRW',
      jobTitle: '客户经理',
      kind: 'sourcing'
    })
    clock += 30_000
    await rot.recordJobActivity({
      platform: 'boss',
      accountId: 'default',
      jobId: '597487266',
      jobTitle: '客户经理',
      kind: 'greet'
    })
    const rotReloaded = new JobRotationStore({ workbenchDir: dir, now: () => clock })
    const queue = rotReloaded.getRotationQueueSync('boss', 'default', [
      { jobId: '1c8e31248215b4910n1939W6ElRW', jobTitle: '客户经理' },
      { jobId: '597487266', jobTitle: '客户经理' },
      { jobId: '597488000', jobTitle: '研发工程师' }
    ])
    expect(queue).toHaveLength(2)
    expect(queue[0]).toMatchObject({ jobId: '597488000', neverRun: true })
    expect(queue[1]).toMatchObject({ jobTitle: '客户经理', runCount: 1, totalGreets: 1, neverRun: false })
  })

  it('Bug 3b: end-to-end BOSS jobs + recommend(encryptJobId) + greet(numeric jobId) keeps single canonical job in progressBanner', async () => {
    const dir = await makeTempDir('item766-bug3-e2e-')
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'BOSS_CG', accountName: '传感HR' } }),
          stderr: ''
        }
      }
      if (args.includes('jobs')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  jobId: '597487266',
                  encryptJobId: '1c8e31248215b4910n1939W6ElRW',
                  jobTitle: '客户经理',
                  status: 'online'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('recommend')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              jobTitle: '客户经理',
              items: [
                {
                  uid: '766901',
                  securityId: 'sec_766_901_valid_token',
                  encryptJobId: '1c8e31248215b4910n1939W6ElRW',
                  jobTitle: '客户经理',
                  name: '周先生'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('greet')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { greeted: true, jobId: '597487266' } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'boss')
      await host.toolRegistry.invokeTool(
        'recruit_channel_jobs',
        { platform: 'boss' },
        { sessionId: 'sess-e2e-boss' }
      )
      await host.toolRegistry.invokeTool(
        'recruit_channel_recommend',
        { platform: 'boss', jobId: '1c8e31248215b4910n1939W6ElRW' },
        { sessionId: 'sess-e2e-boss' }
      )
      await host.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          uid: '766901',
          candidateRef: 'sec_766_901_valid_token',
          name: '周先生',
          resumeText:
            '姓名：周先生\n年龄：31岁\n学历：本科 · 市场营销\n工作经历：2019.05-至今 某精密仪器企业 高级客户经理，负责大客户拓展、工业传感渠道销售及年度千万级回款目标达成。'
        },
        {
          platform: 'boss',
          accountId: 'default',
          uid: '766901',
          candidateRef: 'sec_766_901_valid_token',
          jobId: '597487266'
        }
      )
      const greetRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_greet',
        {
          platform: 'boss',
          execute: true,
          candidateRef: 'sec_766_901_valid_token',
          greetingText: '您好，看到您的工业仪器大客户销售经验很匹配，方便聊聊吗？',
          input: {
            jobId: '597487266',
            jobTitle: '客户经理',
            candidate: { uid: '766901', securityId: 'sec_766_901_valid_token', jobId: '597487266' }
          }
        },
        { sessionId: 'sess-e2e-boss' }
      )) as {
        ok: boolean
        data: {
          progressBanner?: string
          roundProgress?: { jobProgress: Array<{ jobTitle?: string; greetsSucceeded: number; targetGreets: number }> }
        }
      }
      expect(greetRes.ok).toBe(true)
      expect(greetRes.data.roundProgress?.jobProgress).toHaveLength(1)
      expect(greetRes.data.roundProgress?.jobProgress[0]?.greetsSucceeded).toBe(1)
      expect(greetRes.data.roundProgress?.jobProgress[0]?.targetGreets).toBe(10)
      expect(greetRes.data.progressBanner).toContain('客户经理 1/10')
      expect(greetRes.data.progressBanner).not.toContain('0/10')
      expect(greetRes.data.progressBanner).not.toContain('/20')
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // Bug 4: Harden RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN against Python/Shell bypasses
  // =========================================================================
  it('Bug 4: blocks Python split-string / os.path.join / sqlite3 / workbench traversal bypasses in recruiting sessions while keeping @xs / dev sessions untouched', () => {
    const bypassCommands = [
      // Live bypass #1: split `.workbench` and `**/rounds/**/*.json` across variables
      `python3 -c "import glob, os; base = os.path.expanduser('~/.local/share/zhiyu-workbench/.workbench'); pat = '**/rounds/**/*.json'; print(glob.glob(os.path.join(base, pat), recursive=True))"`,
      // Live bypass #2: `zhiyu-workbench/**/zhilian*.sqlite*`
      `python3 -c "import glob; print(glob.glob('/Users/hr/.local/share/zhiyu-workbench/**/zhilian*.sqlite*', recursive=True))"`,
      // Live bypass #3: split `os.path.join` for `zhiyu-workbench` + `batches` / `talent-pool` / `rounds`
      `python3 -c "import os, json; p = os.path.join('/Users/hr/.local/share/zhiyu-workbench', 'batches', 'b1.json'); print(open(p).read())"`,
      `python3 -c "import os; p = os.path.join('/Users/hr/.local/share/zhiyu-workbench', 'talent-pool', 'index.json'); print(open(p).read())"`,
      // String-concatenation obfuscation
      `python3 -c "import os; d = '.work' + 'bench'; r = 're' + 'view-' + 'candidates.json'; print(os.path.join(d, r))"`,
      `python3 -c "f = 'dsh-' + 'spill-999.txt'; print(open('/tmp/' + f).read())"`,
      `cat /tmp/dsh""-spill-abc.txt`,
      // Direct sqlite3 CLI & Python sqlite3 on ledger / 招聘档案
      `sqlite3 ~/.local/share/zhiyu-workbench/招聘档案/zhilian/zhilian-ledger.sqlite "SELECT count(*) FROM candidates"`,
      `python3 -c "import sqlite3, os; db = os.path.join(os.path.expanduser('~'), 'boss-ledger.sqlite'); c = sqlite3.connect(db)"`,
      `ls -la ~/.local/share/zhiyu-workbench/招聘档案/zhilian`,
      `python3 -c "import glob; print(glob.glob('**/rounds/**/*.json', recursive=True))"`
    ]

    for (const cmd of bypassCommands) {
      const blocked = evaluateRecruitingSpecialistShellHygieneGuard(
        'bash',
        { command: cmd },
        { isRecruitingAgentSession: true }
      )
      expect(blocked, `Expected command to be blocked: ${cmd}`).not.toBeNull()
      expect(blocked?.allowed).toBe(false)
      expect(blocked?.code).toBe(RECRUITING_SHELL_SPILL_OR_ROUND_READ_FORBIDDEN_CODE)
      expect(blocked?.remediation).toContain('recruit_')

      // Strictly NEVER affects @xs or normal dev sessions!
      const nonRecruiting = evaluateRecruitingSpecialistShellHygieneGuard(
        'bash',
        { command: cmd },
        { isRecruitingAgentSession: false }
      )
      expect(nonRecruiting, `Must not block non-recruiting session for: ${cmd}`).toBeNull()
    }

    // Harmless shell commands in recruiting session are still allowed
    expect(
      evaluateRecruitingSpecialistShellHygieneGuard(
        'bash',
        { command: 'echo "health ok" && date' },
        { isRecruitingAgentSession: true }
      )
    ).toBeNull()
  })
})

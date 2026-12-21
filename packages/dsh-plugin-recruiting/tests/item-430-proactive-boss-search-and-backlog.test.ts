import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  projectRecruitingInboxOutput,
  projectRecruitingQuotaOutput,
  projectRecruitingSourcingOutput,
  RECRUITING_SYSTEM_PROMPT,
  ZP_PRODUCT_CAPABILITY_GUIDE
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  buildQuotaSummary
} from '../src/host/services/channel-coordinator.js'
import {
  ALL_RECRUITING_TOOL_NAMES
} from '../src/host/services/commission-isolation.js'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  computeCrossJobBacklogNotice,
  runUnifiedInboxReconcile,
  select72hBackstopCandidates
} from '../src/host/services/inbox-reconciler.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { LocalLedgerAggregator } from '../src/host/services/local-ledger-aggregator.js'
import {
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type {
  BossPaidSearchPolicyInfo,
  CrossJobBacklogNotice
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item-430-'): Promise<string> {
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

async function writeBossWorkspaceConfig(
  workspaceDir: string,
  overrides: {
    expectedUserId?: string
    label?: string
    revision?: number
    policy?: Record<string, unknown>
    roles?: Array<Record<string, unknown>>
  } = {}
): Promise<string> {
  const configDir = path.join(workspaceDir, '招聘配置', 'boss')
  await fs.mkdir(configDir, { recursive: true, mode: 0o700 })
  const configPath = path.join(configDir, '当前配置.json')
  const config = {
    schemaVersion: 1,
    workspaceId: 'ws-boss-test',
    revision: overrides.revision ?? 1,
    organization: { name: 'CIQTEK' },
    account: {
      label: overrides.label ?? '主账号',
      expectedUserId: overrides.expectedUserId ?? '10086001'
    },
    policy: {
      jobScopeMode: 'live-platform-jobs',
      paidSearchCardPolicy: 'disabled',
      paidSearchMaxCardsPerRound: 0,
      liveJobsPaidSearchAllowed: false,
      defaultExternalPush: false,
      ...(overrides.policy ?? {})
    },
    roles: overrides.roles ?? []
  }
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  return configPath
}

const VALID_BOSS_SNAPSHOT = {
  url: 'https://www.zhipin.com/web/chat/index',
  userAgent: 'Mozilla/5.0 Chrome/145.0.0.0',
  cookies: [
    { name: 'wt2', value: 'boss-wt2-synth', domain: '.zhipin.com', path: '/' },
    { name: 'zp_stoken', value: 'boss-stoken-synth', domain: '.zhipin.com', path: '/' }
  ]
}

const VALID_ZL_SNAPSHOT = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/145.0.0.0',
  cookies: [
    { name: 'at', value: 'zl-at-synth', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'zl-rt-synth', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-id', value: 'dev-430', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-sn', value: 'sn-430', domain: '.zhaopin.com', path: '/' }
  ]
}

describe('Item #430 Pillar 1 — BOSS search chat cards balance, zero-waste guard & chat-authorized unlimited unlock', () => {
  it('retains BOSS channels[] (communication + search-chat remaining) and bossSearchChatSummary in projectRecruitingQuotaOutput & buildQuotaSummary', () => {
    const rawBossQuota = {
      ok: true,
      exitCode: 0,
      category: 'ok',
      data: {
        ok: true,
        mode: 'read',
        complete: true,
        fetchedAt: '2026-12-18T10:00:00.000Z',
        channels: [
          {
            channel: 'communication',
            label: '沟通总量',
            total: 100,
            used: 12,
            remaining: 88,
            available: true
          },
          {
            channel: 'search-chat',
            label: '搜索聊',
            total: null,
            used: null,
            remaining: 20,
            available: true
          }
        ],
        bossSearchChatSummary: {
          accountId: 'default',
          accountLabel: '主账号',
          communicationRemaining: 88,
          searchChatCardsRemaining: 20,
          authorized: false,
          policyMode: 'disabled',
          summaryZh: '沟通余 88 / 搜索畅聊卡 20 张（搜索池付费授权：默认锁定）'
        }
      },
      errorCode: null,
      errorMessage: null,
      rawStdout: '',
      rawStderr: '',
      signal: {
        exitCode: 0,
        category: 'ok',
        kind: 'ok',
        isRiskBlocked: false,
        isAuthLost: false,
        retryable: false,
        code: null,
        chineseReason: null
      },
      durationMs: 12
    } as const

    const projected = projectRecruitingQuotaOutput(
      { ok: true, data: rawBossQuota.data },
      { platform: 'boss' }
    ) as {
      ok: boolean
      data: {
        channels?: Array<Record<string, unknown>>
        bossSearchChatSummary?: Record<string, unknown>
      }
    }

    expect(projected.ok).toBe(true)
    expect(Array.isArray(projected.data.channels)).toBe(true)
    expect(projected.data.channels).toHaveLength(2)
    expect(projected.data.channels?.[0]).toMatchObject({
      channel: 'communication',
      name: '沟通总量',
      total: 100,
      used: 12,
      remaining: 88
    })
    expect(projected.data.channels?.[1]).toMatchObject({
      channel: 'search-chat',
      name: '搜索聊',
      remaining: 20
    })
    expect(projected.data.bossSearchChatSummary).toMatchObject({
      searchChatCardsRemaining: 20,
      communicationRemaining: 88,
      authorized: false
    })

    const summary = buildQuotaSummary(rawBossQuota as never)
    expect(summary).not.toBeNull()
    expect(summary?.communicationRemaining).toBe(88)
    expect(summary?.searchChatRemaining).toBe(20)
    expect(summary?.chatCredits).toBe(88)
    expect(summary?.rawSummary).toContain('搜索畅聊卡 20 张')
  })

  it('blocks unauthorized BOSS search with 0 search pages across 0-card, 20-card, and quota-unavailable states, forbids the UI myth, and marks error codes benign', async () => {
    expect(isBenignNonFaultError('BOSS_SEARCH_CHAT_CARDS_EMPTY')).toBe(true)
    expect(isBenignNonFaultError('BOSS_PAID_SEARCH_APPROVAL_REQUIRED')).toBe(true)

    const cases: Array<{
      name: string
      quotaBehavior: 'zero' | 'twenty' | 'fail'
      expectedCode: string
      expectedRemaining: number | null
      expectedBalanceStatus: 'verified' | 'unavailable'
    }> = [
      {
        name: '0 cards',
        quotaBehavior: 'zero',
        expectedCode: 'BOSS_SEARCH_CHAT_CARDS_EMPTY',
        expectedRemaining: 0,
        expectedBalanceStatus: 'verified'
      },
      {
        name: '20 cards',
        quotaBehavior: 'twenty',
        expectedCode: 'BOSS_PAID_SEARCH_APPROVAL_REQUIRED',
        expectedRemaining: 20,
        expectedBalanceStatus: 'verified'
      },
      {
        name: 'quota unavailable',
        quotaBehavior: 'fail',
        expectedCode: 'BOSS_PAID_SEARCH_APPROVAL_REQUIRED',
        expectedRemaining: null,
        expectedBalanceStatus: 'unavailable'
      }
    ]

    for (const tc of cases) {
      const dir = await makeTempDir('dsh-430-boss-guard-')
      const wsDir = path.join(dir, 'workspace')
      await writeBossWorkspaceConfig(wsDir)
      let searchCalls = 0
      let quotaCalls = 0
      const mockExec: CommandExecutor = async ({ args }) => {
        if (args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { userId: '10086001', name: '陈锦', companyName: 'CIQTEK' }
            }),
            stderr: ''
          }
        }
        if (args.includes('quota')) {
          quotaCalls += 1
          if (tc.quotaBehavior === 'fail') {
            return {
              exitCode: 1,
              stdout: JSON.stringify({ ok: false, error: { code: 'QUOTA_UNAVAILABLE', message: 'timeout' } }),
              stderr: 'quota error'
            }
          }
          const rem = tc.quotaBehavior === 'zero' ? 0 : 20
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ok: true,
                complete: true,
                channels: [
                  { channel: 'communication', label: '沟通总量', remaining: 88, available: true },
                  { channel: 'search-chat', label: '搜索聊', remaining: rem, available: true }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (args.includes('search')) {
          searchCalls += 1
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }

      const host = createRecruitingHostPlugin({
        hrWorkspace: wsDir,
        platformStateRoot: path.join(dir, 'state'),
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: mockExec
      })
      try {
        await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
        // Reset counters after initial browser-sync background probe
        await new Promise((r) => setTimeout(r, 25))
        quotaCalls = 0
        searchCalls = 0
        const res = (await host.toolRegistry.invokeTool('recruit_channel_search', {
          platform: 'boss',
          jobId: 'job-boss-1',
          keyword: 'FPGA'
        })) as {
          ok: boolean
          errorCode: string
          data: { bossPaidSearchPolicy?: BossPaidSearchPolicyInfo; actionCueZh?: string }
        }

        expect(searchCalls).toBe(0)
        expect(quotaCalls).toBeLessThanOrEqual(1)
        expect(res.ok).toBe(false)
        expect(res.errorCode).toBe(tc.expectedCode)
        expect(res.data.bossPaidSearchPolicy?.searchChatCardsRemaining).toBe(tc.expectedRemaining)
        expect(res.data.bossPaidSearchPolicy?.balanceStatus).toBe(tc.expectedBalanceStatus)
        expect(res.data.bossPaidSearchPolicy?.recommendedFallbackTool).toBe('recruit_channel_recommend')
        expect(res.data.bossPaidSearchPolicy?.forbiddenUiMyth).toContain('BOSS 页签预算开关')
        expect(res.data.bossPaidSearchPolicy?.actionCueZh).toContain('BOSS 页签预算开关')

        // Sourcing projection preserves bossPaidSearchPolicy cleanly
        const projected = projectRecruitingSourcingOutput(
          res as unknown as Record<string, never>,
          { platform: 'boss' }
        ) as { data: { bossPaidSearchPolicy?: BossPaidSearchPolicyInfo } }
        expect(projected.data.bossPaidSearchPolicy?.actionCueZh).toContain('BOSS 页签预算开关')
      } finally {
        host.dispose()
      }
    }
  })

  it('hydrates BOSS search greet with "unlimited" when authorized under user-target-unlimited and preserves exact numeric cap 25 without Math.min(10, cap)', async () => {
    const dir = await makeTempDir('dsh-430-hydrate-')
    const wsUnlimited = path.join(dir, 'ws-unlimited')
    const wsCap25 = path.join(dir, 'ws-cap25')
    await writeBossWorkspaceConfig(wsUnlimited, {
      policy: {
        jobScopeMode: 'live-platform-jobs',
        paidSearchCardPolicy: 'user-target-unlimited',
        paidSearchMaxCardsPerRound: 'unlimited',
        liveJobsPaidSearchAllowed: true
      }
    })
    await writeBossWorkspaceConfig(wsCap25, {
      policy: {
        jobScopeMode: 'live-platform-jobs',
        paidSearchCardPolicy: 'fixed-cap',
        paidSearchMaxCardsPerRound: 25,
        liveJobsPaidSearchAllowed: true
      }
    })

    const capturedPayloads: Array<Record<string, unknown>> = []
    const captureExecutor: CommandExecutor = async ({ args }) => {
      const idx = args.indexOf('--input')
      if (idx >= 0 && args[idx + 1]) {
        const rawText = await fs.readFile(args[idx + 1]!, 'utf8')
        capturedPayloads.push(JSON.parse(rawText) as Record<string, unknown>)
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { sent: true } }), stderr: '' }
    }

    const runnerUnlimited = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: wsUnlimited,
      executor: captureExecutor
    })
    const res1 = await runnerUnlimited.channelGreet('boss', {
      execute: true,
      requestId: 'req-430-unlim',
      input: {
        source: 'search',
        candidate: {
          uid: '90001',
          securityId: 'sec_90001',
          encryptJobId: 'job_1',
          searchChatCardCostCount: 1
        }
      }
    })
    expect(res1.ok).toBe(true)
    expect(capturedPayloads[0]?.searchChatBudgetRemaining).toBe('unlimited')

    const runnerCap25 = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: wsCap25,
      executor: captureExecutor
    })
    const res2 = await runnerCap25.channelGreet('boss', {
      execute: true,
      requestId: 'req-430-cap25',
      input: {
        source: 'search',
        candidate: {
          uid: '90002',
          securityId: 'sec_90002',
          encryptJobId: 'job_1',
          searchChatCardCostCount: 1
        }
      }
    })
    expect(res2.ok).toBe(true)
    expect(capturedPayloads[1]?.searchChatBudgetRemaining).toBe(25)
  })

  it('enforces multi-account disambiguation, confirmation + quote, per-slot isolation, revoke, symlink/mismatch fail-closed, and guard-policy isolation on configure_boss_paid_search', async () => {
    const dir = await makeTempDir('dsh-430-ops-boss-')
    const wsDefault = path.join(dir, 'ws-default')
    const cfgDefaultPath = await writeBossWorkspaceConfig(wsDefault, {
      expectedUserId: '10086001',
      label: '主号陈锦'
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDefault,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { items: [] } }),
        stderr: ''
      })
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('boss', {
        accountId: 'slot-2',
        label: '副号李敏'
      })
      host.coordinator.registerAccountSlot(slot2)
      const cfgSlot2Path = await writeBossWorkspaceConfig(slot2.workspaceDir, {
        expectedUserId: '10086002',
        label: '副号李敏'
      })

      // 1. Multi-BOSS without `account` -> ACCOUNT_DISAMBIGUATION_REQUIRED (0 writes)
      const disambig = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'configure_boss_paid_search',
          platform: 'boss',
          enabled: true,
          confirmedByUser: true,
          userApprovalQuote: '同意开启搜索畅聊卡'
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; code: string; targets?: unknown[] }
      expect(disambig.ok).toBe(false)
      expect(disambig.code).toBe('ACCOUNT_DISAMBIGUATION_REQUIRED')
      expect(disambig.targets).toHaveLength(2)

      // 2. Missing confirmedByUser or userApprovalQuote -> USER_CONFIRMATION_REQUIRED (0 writes)
      const missingQuote = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'configure_boss_paid_search',
          platform: 'boss',
          account: 'default',
          enabled: true,
          confirmedByUser: true
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; code: string }
      expect(missingQuote.ok).toBe(false)
      expect(missingQuote.code).toBe('USER_CONFIRMATION_REQUIRED')

      // 3. Guard-policy isolation (unmodified guard-policy.ts): sub-specialist / scheduled / dingtalk / @xs all rejected!
      for (const forbiddenOpts of [
        { callerBotHandle: 'boss' },
        { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'schedule' as const },
        { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'specialist_report' as const },
        { callerBotHandle: 'zp', isDingTalkHmSession: true },
        { callerBotHandle: 'xs' }
      ]) {
        await expect(
          host.toolRegistry.invokeTool(
            'recruit_ops_control',
            {
              action: 'configure_boss_paid_search',
              platform: 'boss',
              account: 'default',
              enabled: true,
              confirmedByUser: true,
              userApprovalQuote: '同意开启'
            },
            forbiddenOpts
          )
        ).rejects.toThrow()
      }

      // 4. Authorized unlock by @zp on HR main chat -> unlocks ONLY boss:default, leaves boss:slot-2 untouched!
      const unlocked = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'configure_boss_paid_search',
          platform: 'boss',
          account: 'default',
          enabled: true,
          confirmedByUser: true,
          userApprovalQuote: '同意，开启主号 BOSS 搜索畅聊卡'
        },
        { callerBotHandle: 'zp' }
      )) as {
        ok: boolean
        revision?: number
        backupFile?: string
        bossPaidSearchPolicy?: BossPaidSearchPolicyInfo
      }
      expect(unlocked.ok).toBe(true)
      expect(unlocked.revision).toBe(2)
      expect(unlocked.backupFile).toContain('rev-1-')
      expect(unlocked.bossPaidSearchPolicy?.authorized).toBe(true)
      expect(unlocked.bossPaidSearchPolicy?.policyMode).toBe('user-target-unlimited')

      const defaultCfg = JSON.parse(await fs.readFile(cfgDefaultPath, 'utf8')) as {
        revision: number
        policy: Record<string, unknown>
      }
      const slot2Cfg = JSON.parse(await fs.readFile(cfgSlot2Path, 'utf8')) as {
        revision: number
        policy: Record<string, unknown>
      }
      expect(defaultCfg.revision).toBe(2)
      expect(defaultCfg.policy.paidSearchCardPolicy).toBe('user-target-unlimited')
      expect(defaultCfg.policy.paidSearchMaxCardsPerRound).toBe('unlimited')
      expect(defaultCfg.policy.liveJobsPaidSearchAllowed).toBe(true)
      expect(slot2Cfg.revision).toBe(1)
      expect(slot2Cfg.policy.paidSearchMaxCardsPerRound).toBe(0)
      expect(slot2Cfg.policy.liveJobsPaidSearchAllowed).toBe(false)

      // 5. Revoke (enabled: false) locks back to 0 and records audit log
      const revoked = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'configure_boss_paid_search',
          platform: 'boss',
          account: 'default',
          enabled: false,
          confirmedByUser: true,
          reason: 'HR 要求切回免费推荐池'
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; revision?: number; bossPaidSearchPolicy?: BossPaidSearchPolicyInfo }
      expect(revoked.ok).toBe(true)
      expect(revoked.revision).toBe(3)
      expect(revoked.bossPaidSearchPolicy?.authorized).toBe(false)
      expect(revoked.bossPaidSearchPolicy?.policyMode).toBe('disabled')

      const auditLog = await fs.readFile(
        path.join(host.configStore.getWorkbenchDir(), 'rounds', 'hygiene-audit.jsonl'),
        'utf8'
      )
      expect(auditLog).toContain('boss_paid_search_configured')

      // 6. Fail-closed on cross-account expectedUserId mismatch
      const mismatchRes = await host.coordinator.configureBossSlotPaidSearchPolicy('boss:slot-2', {
        enabled: true,
        userApprovalQuote: '同意',
        expectedUserId: '99999999'
      })
      expect(mismatchRes.ok).toBe(false)
      expect(mismatchRes.code).toBe('LOGIN_IDENTITY_MISMATCH')

      // 7. Fail-closed on symlink config path
      const symlinkTarget = path.join(dir, 'external-target.json')
      await fs.writeFile(symlinkTarget, '{"schemaVersion":1,"policy":{}}\n', 'utf8')
      await fs.unlink(cfgSlot2Path)
      await fs.symlink(symlinkTarget, cfgSlot2Path)
      const symRes = await host.coordinator.configureBossSlotPaidSearchPolicy('boss:slot-2', {
        enabled: true,
        userApprovalQuote: '同意'
      })
      expect(symRes.ok).toBe(false)
      expect(symRes.code).toBe('BOSS_CONFIG_UNSAFE_PATH')
    } finally {
      host.dispose()
    }
  })
})

describe('Item #430 Pillar 2 — Fix STAFF false-positive pending_download & safe store self-healing', () => {
  it('eliminates all 17 STAFF false-positive pending_download rows while preserving 5 USER attachments + 22 real deliveries (exact 27)', async () => {
    const dir = await makeTempDir('dsh-430-p2-proj-')
    const ledger = await inspectLocalCandidateLedger('zhilian', dir)

    const items: Array<Record<string, unknown>> = []
    // 17 STAFF messages mentioning attachment/resume requests
    for (let i = 0; i < 17; i += 1) {
      items.push({
        uid: `staff_${i}`,
        sessionId: `sess_staff_${i}`,
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 0,
        lastSentence: JSON.stringify({
          type: 1,
          senderType: 'STAFF',
          text: i % 2 === 0 ? '已向对方要附件简历' : '您好，看到您背景很匹配，方便发份附件简历吗？',
          sendTime: '2026-12-18 09:00:00'
        })
      })
    }
    // 5 USER text attachment messages
    for (let i = 0; i < 5; i += 1) {
      items.push({
        uid: `user_att_${i}`,
        sessionId: `sess_user_att_${i}`,
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 1,
        lastSentence: JSON.stringify({
          type: 1,
          senderType: 'USER',
          text: '这是我的附件简历，请查收',
          sendTime: '2026-12-18 10:00:00'
        })
      })
    }
    // 22 USER type-177 attachment cards / real deliveries
    for (let i = 0; i < 22; i += 1) {
      items.push({
        uid: `user_card_${i}`,
        sessionId: `sess_user_card_${i}`,
        jobId: 'ZL_JOB_2',
        jobTitle: '光学工程师',
        unreadCount: 1,
        lastSentence: JSON.stringify({
          type: 177,
          senderType: 'USER',
          text: '附件简历',
          sendTime: '2026-12-18 10:30:00'
        })
      })
    }

    const { allItems } = await projectCompactInboxOutputDetailed({
      platform: 'zhilian',
      rawData: { items },
      workspaceDir: dir,
      ledgerIndex: ledger,
      accountId: 'default'
    })

    expect(allItems).toHaveLength(44)
    const staffItems = allItems.filter((x) => x.uid?.startsWith('staff_'))
    expect(staffItems).toHaveLength(17)
    for (const s of staffItems) {
      expect(s.lastSenderType).toBe('STAFF')
      expect(s.hasAttachmentHint).toBe(false)
      expect(s.attachmentState).not.toBe('pending_download')
    }

    const pendingItems = allItems.filter((x) => x.attachmentState === 'pending_download')
    expect(pendingItems).toHaveLength(27)
    for (const u of allItems.filter((x) => x.uid?.startsWith('user_'))) {
      expect(u.lastSenderType).toBe('CANDIDATE')
      expect(u.hasAttachmentHint).toBe(true)
      expect(u.attachmentState).toBe('pending_download')
    }
  })

  it('self-heals 17 legacy dirty STAFF pending_download records while preserving 5 USER attachments + 2 card/history evidence records even after STAFF replies', async () => {
    const dir = await makeTempDir('dsh-430-p2-heal-')
    const wbDir = path.join(dir, '.workbench')
    await fs.mkdir(wbDir, { recursive: true, mode: 0o700 })
    const nowMs = Date.parse('2026-12-18T10:00:00.000Z')

    // Pre-seed legacy state file directly with 17 dirty STAFF records (missing attachmentEvidence),
    // 5 real USER records, and 2 real card/history evidence records
    const threads: Record<string, unknown> = {}
    for (let i = 0; i < 17; i += 1) {
      threads[`zhilian:default:dirty_${i}`] = {
        platform: 'zhilian',
        accountId: 'default',
        uid: `dirty_${i}`,
        jobId: 'ZL_JOB_1',
        origin: 'recruiterInitiated',
        lastSeenMsgTimeMs: nowMs - 3_600_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'pending_download',
        replyTriageState: 'needs_download',
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs - 3_600_000
      }
    }
    for (let i = 0; i < 5; i += 1) {
      threads[`zhilian:default:real_user_${i}`] = {
        platform: 'zhilian',
        accountId: 'default',
        uid: `real_user_${i}`,
        jobId: 'ZL_JOB_1',
        origin: 'recruiterInitiated',
        lastSeenMsgTimeMs: nowMs - 1_800_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'pending_download',
        replyTriageState: 'needs_download',
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs - 1_800_000
      }
    }
    threads['zhilian:default:real_card_1'] = {
      platform: 'zhilian',
      accountId: 'default',
      uid: 'real_card_1',
      jobId: 'ZL_JOB_1',
      origin: 'recruiterInitiated',
      lastSeenMsgTimeMs: nowMs - 1_200_000,
      lastSeenMsgId: null,
      lastHandledMsgTimeMs: null,
      lastHandledMsgId: null,
      attachmentState: 'pending_download',
      attachmentEvidence: 'card',
      replyTriageState: 'needs_download',
      lastCheckedAtMs: 0,
      updatedAtMs: nowMs - 1_200_000
    }
    threads['zhilian:default:real_hist_1'] = {
      platform: 'zhilian',
      accountId: 'default',
      uid: 'real_hist_1',
      jobId: 'ZL_JOB_1',
      origin: 'recruiterInitiated',
      lastSeenMsgTimeMs: nowMs - 1_200_000,
      lastSeenMsgId: null,
      lastHandledMsgTimeMs: null,
      lastHandledMsgId: null,
      attachmentState: 'pending_download',
      attachmentEvidence: 'history',
      replyTriageState: 'needs_download',
      lastCheckedAtMs: 0,
      updatedAtMs: nowMs - 1_200_000
    }
    await fs.writeFile(
      path.join(wbDir, 'inbox-reconcile-state.json'),
      JSON.stringify({ schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), slots: {}, threads, aliases: {} }),
      { mode: 0o600 }
    )

    const store = new InboxReconcileStore({ workbenchDir: wbDir, now: () => nowMs })
    const rawSweepItems: Array<Record<string, unknown>> = [
      ...Array.from({ length: 17 }, (_, i) => ({
        uid: `dirty_${i}`,
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 0,
        lastSenderType: 'STAFF',
        lastMessage: '已向对方要附件简历',
        lastMsgTime: new Date(nowMs - 600_000).toISOString()
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        uid: `real_user_${i}`,
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 1,
        lastSenderType: 'USER',
        lastMessage: '这是我的附件简历，请查收',
        lastMsgTime: new Date(nowMs - 600_000).toISOString()
      })),
      {
        uid: 'real_card_1',
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 0,
        lastSenderType: 'STAFF',
        lastMessage: '收到，感谢！',
        lastMsgTime: new Date(nowMs - 300_000).toISOString()
      },
      {
        uid: 'real_hist_1',
        jobId: 'ZL_JOB_1',
        jobTitle: '硬件工程师',
        unreadCount: 0,
        lastSenderType: 'STAFF',
        lastMessage: '收到，稍后安排面试官看',
        lastMsgTime: new Date(nowMs - 300_000).toISOString()
      }
    ]

    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { items: rawSweepItems } }),
        stderr: ''
      })
    })

    const out = await runUnifiedInboxReconcile({
      platform: 'zhilian',
      accountId: 'default',
      workspaceDir: dir,
      cliRunner: runner,
      reconcileStore: store,
      nowMs
    })

    // 17 dirty records healed to 'none'; 5 USER + 2 card/history = 7 real pending preserved!
    expect(out.pendingAttachmentsCount).toBe(7)
    for (let i = 0; i < 17; i += 1) {
      const rec = await store.getThread('zhilian', 'default', `dirty_${i}`)
      expect(rec?.attachmentState).toBe('none')
      expect(rec?.replyTriageState).toBe('none')
    }
    for (let i = 0; i < 5; i += 1) {
      const rec = await store.getThread('zhilian', 'default', `real_user_${i}`)
      expect(rec?.attachmentState).toBe('pending_download')
    }
    expect((await store.getThread('zhilian', 'default', 'real_card_1'))?.attachmentState).toBe('pending_download')
    expect((await store.getThread('zhilian', 'default', 'real_hist_1'))?.attachmentState).toBe('pending_download')

    // recordHistoryInspection clears sticky pending_download when full history has NO attachment
    const cleared = await store.recordHistoryInspection(
      'zhilian',
      'default',
      'real_user_0',
      {
        hasPendingAttachment: false,
        hasUnansweredQuestion: false,
        historyComplete: true,
        historyInspectedMessagesCount: 1,
        latestMsgTimeMs: nowMs + 1000
      },
      nowMs + 1000
    )
    expect(cleared?.attachmentState).toBe('none')
    expect(cleared?.replyTriageState).toBe('none')
  })
})

describe('Item #430 Pillar 3 — Cross-job backlog surfacing, anti-false-offline & one-time archive mute', () => {
  it('enforces exact cross-job thresholds, returns null for liepin/51job, and never false-classifies unknown jobs as offline without a fresh complete snapshot', async () => {
    const dir = await makeTempDir('dsh-430-p3-thresh-')
    const configStore = new ConfigStore({ workbenchDir: path.join(dir, '.wb'), hrWorkspace: dir })
    const jobPromptStore = new JobPromptStore({ configStore })
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')

    // Strict zero-touch on Liepin & 51job
    expect(
      computeCrossJobBacklogNotice({
        platform: 'liepin',
        accountId: 'default',
        threads: [],
        nowMs
      })
    ).toBeNull()
    expect(
      computeCrossJobBacklogNotice({
        platform: '51job',
        accountId: 'default',
        threads: [],
        nowMs
      })
    ).toBeNull()

    const threads = [
      // Job A: 1 pending download -> triggers
      {
        platform: 'zhilian' as const,
        accountId: 'default',
        uid: 'u_a1',
        jobId: 'J_A',
        jobTitle: '硬件工程师',
        lastSeenMsgTimeMs: nowMs - 10 * 86_400_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'pending_download' as const,
        replyTriageState: 'needs_download' as const,
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs
      },
      // Job B: 3 old pending replies (>48h) -> triggers (>=3)
      ...['u_b1', 'u_b2', 'u_b3'].map((uid) => ({
        platform: 'zhilian' as const,
        accountId: 'default',
        uid,
        jobId: 'J_B',
        jobTitle: '软件工程师',
        lastSenderType: 'CANDIDATE' as const,
        lastSeenMsgTimeMs: nowMs - 5 * 86_400_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'none' as const,
        replyTriageState: 'needs_reply' as const,
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs
      })),
      // Job C: 1 recent reply within 48h -> triggers
      {
        platform: 'zhilian' as const,
        accountId: 'default',
        uid: 'u_c1',
        jobId: 'J_C',
        jobTitle: '算法工程师',
        lastSenderType: 'CANDIDATE' as const,
        lastSeenMsgTimeMs: nowMs - 12 * 3_600_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'none' as const,
        replyTriageState: 'needs_reply' as const,
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs
      },
      // Job D: 1 old reply 7 days ago, 0 attachments -> must NOT false-trigger!
      {
        platform: 'zhilian' as const,
        accountId: 'default',
        uid: 'u_d1',
        jobId: 'J_D',
        jobTitle: '老旧低优岗',
        lastSenderType: 'CANDIDATE' as const,
        lastSeenMsgTimeMs: nowMs - 7 * 86_400_000,
        lastSeenMsgId: null,
        lastHandledMsgTimeMs: null,
        lastHandledMsgId: null,
        attachmentState: 'none' as const,
        replyTriageState: 'needs_reply' as const,
        lastCheckedAtMs: 0,
        updatedAtMs: nowMs
      }
    ]

    // Partial sync (`skipOfflineReconcile: true`) -> hasFreshCompleteSnapshot MUST be false -> ZERO false offline!
    await jobPromptStore.reconcileLiveJobs(
      'zhilian',
      [{ jobId: 'J_A', jobTitle: '硬件工程师' }],
      { accountId: 'default', skipOfflineReconcile: true }
    )
    const partialSnap = await jobPromptStore.getSlotOnlineJobsSnapshot('zhilian', 'default', undefined, nowMs)
    expect(partialSnap.hasFreshCompleteSnapshot).toBe(false)

    const noticePartial = computeCrossJobBacklogNotice({
      platform: 'zhilian',
      accountId: 'default',
      threads,
      onlineSnapshot: partialSnap,
      nowMs
    })!
    expect(noticePartial.hasNotice).toBe(true)
    expect(noticePartial.offlineJobsBacklog.totalUnaskedJobs).toBe(0)
    expect(noticePartial.activeLiveJobsBacklog.totalJobs).toBe(3)
    const jobIds = noticePartial.activeLiveJobsBacklog.topJobs.map((j) => j.jobId)
    expect(jobIds).toContain('J_A')
    expect(jobIds).toContain('J_B')
    expect(jobIds).toContain('J_C')
    expect(jobIds).not.toContain('J_D')
    expect(noticePartial.activeLiveJobsBacklog.topJobs.find((j) => j.jobId === 'J_B')?.jobStatusUnknown).toBe(true)
  })

  it('completes offline job archive lifecycle with muting across reconcile, 72h backstop, local ledger, and strict multi-account isolation + 0 PII + 0600', async () => {
    const dir = await makeTempDir('dsh-430-p3-archive-')
    const wsDefault = path.join(dir, 'ws-default')
    const wsSlot2 = path.join(dir, 'ws-slot2')
    await fs.mkdir(wsDefault, { recursive: true })
    await fs.mkdir(wsSlot2, { recursive: true })
    const nowMs = Date.parse('2026-12-18T12:00:00.000Z')

    let bossInboxSawJobId: string | undefined = 'SENTINEL'
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDefault,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        const script = args[0] ?? ''
        const isBoss = script.includes('boss')
        const isZhilian = script.includes('zhilian')
        if (isBoss && args.includes('inbox')) {
          const jIdx = args.indexOf('--job-id')
          bossInboxSawJobId = jIdx >= 0 ? args[jIdx + 1] : undefined
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    uid: '77001',
                    securityId: 'sec_77001',
                    jobId: 'BOSS_LIVE_OTHER',
                    jobTitle: '低温测试工程师',
                    unreadCount: 1,
                    lastSenderType: 'CANDIDATE',
                    lastMessage: '已发送附件简历，请查收',
                    pendingResumeAccept: true,
                    lastMsgTime: new Date(nowMs - 600_000).toISOString()
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        if (isZhilian && (args.includes('conversations') || args.includes('inbox'))) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                items: [
                  {
                    uid: 'zl_live_1',
                    jobId: 'ZL_ACTIVE_1',
                    jobTitle: '硬件工程师',
                    unreadCount: 1,
                    lastSenderType: 'USER',
                    lastMessage: '这是我的附件简历，请查收',
                    lastMsgTime: new Date(nowMs - 600_000).toISOString()
                  },
                  {
                    uid: 'zl_old_1',
                    jobId: 'ZL_OFFLINE_99',
                    jobTitle: '历史停招老岗',
                    unreadCount: 1,
                    lastSenderType: 'USER',
                    lastMessage: '这是我的附件简历，请查收',
                    lastMsgTime: new Date(nowMs - 600_000).toISOString()
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { userId: '10001', name: 'HR主号' } }),
          stderr: ''
        }
      }
    })

    try {
      await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
      await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZL_SNAPSHOT)

      // Before reconcile: BOSS & Zhilian appear in neverReconciledSlots in local ledger summary
      const ledgerBefore = (await host.toolRegistry.invokeTool(
        'recruit_local_ledger_summary',
        { range: 'today' },
        { callerBotHandle: 'zp' }
      )) as {
        ok: boolean
        neverReconciledSlots?: Array<{ platform: string; accountId: string }>
        shiftReportMarkdown?: string
      }
      expect(ledgerBefore.ok).toBe(true)
      expect(ledgerBefore.neverReconciledSlots?.some((s) => s.platform === 'boss')).toBe(true)
      expect(ledgerBefore.neverReconciledSlots?.some((s) => s.platform === 'zhilian')).toBe(true)

      // Complete live-jobs snapshot for Zhilian (only ZL_ACTIVE_1 is active -> ZL_OFFLINE_99 confirmed offline!)
      await host.jobPromptStore.reconcileLiveJobs(
        'zhilian',
        [{ jobId: 'ZL_ACTIVE_1', jobTitle: '硬件工程师' }],
        { accountId: 'default' }
      )

      // 1. BOSS reconcile with target jobId omits jobId on CLI and catches BOSS_LIVE_OTHER in crossJobBacklogNotice!
      const bossInbox = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'boss',
        mode: 'reconcile',
        jobId: 'BOSS_TARGET_A'
      })) as {
        ok: boolean
        data: { crossJobBacklogNotice?: CrossJobBacklogNotice }
      }
      expect(bossInbox.ok).toBe(true)
      expect(bossInboxSawJobId).toBeUndefined()
      expect(bossInbox.data.crossJobBacklogNotice?.hasNotice).toBe(true)
      expect(bossInbox.data.crossJobBacklogNotice?.activeLiveJobsBacklog.topJobs[0]?.jobId).toBe(
        'BOSS_LIVE_OTHER'
      )

      // 2. Zhilian reconcile surfaces BOTH active live job & unasked offline job!
      const zlInbox = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as {
        ok: boolean
        data: { crossJobBacklogNotice?: CrossJobBacklogNotice }
      }
      expect(zlInbox.ok).toBe(true)
      expect(zlInbox.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs).toBe(1)
      expect(zlInbox.data.crossJobBacklogNotice?.offlineJobsBacklog.topUnaskedJobs[0]?.jobId).toBe(
        'ZL_OFFLINE_99'
      )
      expect(zlInbox.data.crossJobBacklogNotice?.proactiveReminderZh).toContain('历史停招老岗')

      // projectRecruitingInboxOutput preserves crossJobBacklogNotice
      const renderedInbox = projectRecruitingInboxOutput(
        zlInbox as unknown as Record<string, never>,
        { platform: 'zhilian' }
      ) as { data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
      expect(renderedInbox.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs).toBe(1)

      // 3. Reject liepin/51job on set_offline_job_archive_state (strict zero-touch!)
      const liepinReject = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'set_offline_job_archive_state',
          platform: 'liepin',
          jobIds: ['LP_1'],
          archiveState: 'archived_muted',
          confirmedByUser: true
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; code: string }
      expect(liepinReject.ok).toBe(false)
      expect(liepinReject.code).toBe('INVALID_ARGUMENT')

      // 4. Require confirmedByUser for archived_muted
      const noConfirm = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'set_offline_job_archive_state',
          platform: 'zhilian',
          jobIds: ['ZL_OFFLINE_99'],
          jobTitle: '历史停招老岗',
          archiveState: 'archived_muted'
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean; code: string }
      expect(noConfirm.ok).toBe(false)
      expect(noConfirm.code).toBe('USER_CONFIRMATION_REQUIRED')

      // 5. Confirm archive_muted on default account
      const mutedRes = (await host.toolRegistry.invokeTool(
        'recruit_ops_control',
        {
          action: 'set_offline_job_archive_state',
          platform: 'zhilian',
          jobIds: ['ZL_OFFLINE_99'],
          jobTitle: '历史停招老岗',
          archiveState: 'archived_muted',
          confirmedByUser: true,
          reason: 'HR 确认已停招归档'
        },
        { callerBotHandle: 'zp' }
      )) as { ok: boolean }
      expect(mutedRes.ok).toBe(true)

      // Subsequent Zhilian reconcile & local ledger summary MUST mute ZL_OFFLINE_99!
      const zlInboxAfter = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
        platform: 'zhilian',
        mode: 'reconcile'
      })) as {
        ok: boolean
        data: {
          reconcileSummary?: { pendingAttachmentCount: number }
          crossJobBacklogNotice?: CrossJobBacklogNotice
        }
      }
      expect(zlInboxAfter.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs).toBe(0)
      expect(zlInboxAfter.data.crossJobBacklogNotice?.mutedOfflineJobCount).toBe(1)
      expect(zlInboxAfter.data.reconcileSummary?.pendingAttachmentCount).toBe(1)

      const ledgerAfter = (await host.toolRegistry.invokeTool(
        'recruit_local_ledger_summary',
        { range: 'today' },
        { callerBotHandle: 'zp' }
      )) as {
        ok: boolean
        crossJobBacklogNotices?: CrossJobBacklogNotice[]
        neverReconciledSlots?: Array<{ platform: string }>
        shiftReportMarkdown?: string
      }
      expect(ledgerAfter.ok).toBe(true)
      expect(ledgerAfter.neverReconciledSlots).toHaveLength(0)
      const zlNotice = ledgerAfter.crossJobBacklogNotices?.find((n) => n.platform === 'zhilian')
      expect(zlNotice?.offlineJobsBacklog.totalUnaskedJobs).toBe(0)
      expect(zlNotice?.activeLiveJobsBacklog.totalJobs).toBe(1)
      expect(ledgerAfter.shiftReportMarkdown).toContain('跨岗在招待收附件')

      // 72h backstop excludes muted offline jobs
      const ledgerIdx = await inspectLocalCandidateLedger('zhilian', wsDefault)
      const mutableGreeted = new Map(ledgerIdx.greetedAtMs)
      mutableGreeted.set('zl_old_1', nowMs - 24 * 3_600_000)
      const bs = select72hBackstopCandidates({
        platform: 'zhilian',
        ledgerIndex: { ...ledgerIdx, greetedAtMs: mutableGreeted },
        threadStates: new Map([
          [
            'zl_old_1',
            {
              platform: 'zhilian',
              accountId: 'default',
              uid: 'zl_old_1',
              jobId: 'ZL_OFFLINE_99',
              lastSeenMsgTimeMs: nowMs - 3_600_000,
              lastSeenMsgId: null,
              lastHandledMsgTimeMs: null,
              lastHandledMsgId: null,
              attachmentState: 'pending_download',
              replyTriageState: 'needs_download',
              lastCheckedAtMs: 0,
              updatedAtMs: nowMs
            }
          ]
        ]),
        coveredKeys: new Set(),
        headroom: {
          http10mUsed: 0,
          http10mLimit: 40,
          http1hUsed: 0,
          http1hLimit: 150,
          backstopAllowed: true
        },
        mutedJobIds: new Set(['ZL_OFFLINE_99']),
        nowMs
      })
      expect(bs.candidates).toHaveLength(0)

      // Multi-account isolation: muting ZL_OFFLINE_99 on default NEVER affects slot-2!
      const stateStore = new InboxReconcileStore({
        workbenchDir: host.configStore.getWorkbenchDir()
      })
      expect(await stateStore.getOfflineJobState('zhilian', 'default', 'ZL_OFFLINE_99')).not.toBeNull()
      expect(await stateStore.getOfflineJobState('zhilian', 'slot-2', 'ZL_OFFLINE_99')).toBeNull()

      // Verify 0600 permissions & 0 candidate PII on disk
      const statePath = stateStore.getFilePath()
      const st = await fs.lstat(statePath)
      if (process.platform !== 'win32') {
        expect(st.mode & 0o077).toBe(0)
      }
      const rawJson = await fs.readFile(statePath, 'utf8')
      expect(rawJson).not.toContain('这是我的附件简历')
      expect(rawJson).not.toContain('已发送附件简历')
    } finally {
      host.dispose()
    }
  })

  it('maintains strict 59 native tools, 59/59 @xs tools.deny, and updated prompts', async () => {
    const dir = await makeTempDir('dsh-430-invariants-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
    })
    try {
      const dshMod = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, dshMod.ToolArgsError)
      expect(specs).toHaveLength(59)
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
      expect(new Set(specs.map((s) => s.name))).toEqual(new Set(ALL_RECRUITING_TOOL_NAMES))
      expect(RECRUITING_SYSTEM_PROMPT).toContain('BOSS 页签预算开关')
      expect(RECRUITING_SYSTEM_PROMPT).toContain('configure_boss_paid_search')
      expect(RECRUITING_SYSTEM_PROMPT).toContain('set_offline_job_archive_state')
      expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('BOSS 搜索畅聊卡')
      expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('停招老岗归档')

      // Verify LocalLedgerAggregator works gracefully without inboxReconcileStore
      const minimalAgg = new LocalLedgerAggregator({
        configStore: host.configStore,
        coordinator: host.coordinator,
        talentPoolStore: new TalentPoolStore({ configStore: host.configStore }),
        jobPromptStore: host.jobPromptStore
      })
      const minimalSummary = await minimalAgg.summarizeLedger({ range: 'today' })
      expect(minimalSummary.ok).toBe(true)
      expect(minimalSummary.crossJobBacklogNotices).toEqual([])
      expect(minimalSummary.neverReconciledSlots).toEqual([])
    } finally {
      host.dispose()
    }
  })
})

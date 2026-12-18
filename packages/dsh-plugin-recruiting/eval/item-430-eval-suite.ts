import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  projectRecruitingInboxOutput,
  projectRecruitingQuotaOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ALL_RECRUITING_TOOL_NAMES
} from '../src/host/services/commission-isolation.js'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  computeCrossJobBacklogNotice,
  runUnifiedInboxReconcile
} from '../src/host/services/inbox-reconciler.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import {
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import type {
  BossPaidSearchPolicyInfo,
  CrossJobBacklogNotice
} from '../src/shared/types.js'

export type Item430EvalId =
  | 'E-430-01'
  | 'E-430-02'
  | 'E-430-03'
  | 'E-430-04'
  | 'E-430-05'
  | 'E-430-06'
  | 'E-430-07'
  | 'E-430-08'

export interface Item430EvalCaseResult {
  id: Item430EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item430GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item430EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item430EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item430EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-430-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function seedBossConfig(
  workspaceDir: string,
  expectedUserId = '10086001',
  policyOverrides: Record<string, unknown> = {}
): Promise<string> {
  const dir = path.join(workspaceDir, '招聘配置', 'boss')
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const cfgPath = path.join(dir, '当前配置.json')
  await fs.writeFile(
    cfgPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        workspaceId: 'ws-eval-430',
        revision: 1,
        organization: { name: 'CIQTEK' },
        account: { label: 'BOSS测试号', expectedUserId },
        policy: {
          jobScopeMode: 'live-platform-jobs',
          paidSearchCardPolicy: 'disabled',
          paidSearchMaxCardsPerRound: 0,
          liveJobsPaidSearchAllowed: false,
          defaultExternalPush: false,
          ...policyOverrides
        },
        roles: []
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  )
  return cfgPath
}

const VALID_BOSS_SNAPSHOT = {
  url: 'https://www.zhipin.com/web/chat/index',
  userAgent: 'Mozilla/5.0 Chrome/145.0.0.0',
  cookies: [
    { name: 'wt2', value: 'eval-430-wt2', domain: '.zhipin.com', path: '/' },
    { name: 'zp_stoken', value: 'eval-430-stoken', domain: '.zhipin.com', path: '/' }
  ]
}

const VALID_ZL_SNAPSHOT = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/145.0.0.0',
  cookies: [
    { name: 'at', value: 'eval-430-at', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'eval-430-rt', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-id', value: 'eval-430-dev', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-sn', value: 'eval-430-sn', domain: '.zhaopin.com', path: '/' }
  ]
}

export async function runItem430GoldenEvalSuite(): Promise<Item430GoldenEvalReport> {
  const cases: Item430EvalCaseResult[] = []

  // E-430-01: BOSS quota projection + 0-card zero-waste guard
  cases.push(
    await runCase(
      'E-430-01',
      'BOSS 额度透出与 0 卡零空转：保留真实 search-chat 余量且 0 张秒拦搜索页',
      async () =>
        withTempDir(async (dir) => {
          const ws = path.join(dir, 'ws')
          await seedBossConfig(ws)
          let searchCalls = 0
          const mockExec: CommandExecutor = async ({ args }) => {
            if (args.includes('quota')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    ok: true,
                    complete: true,
                    channels: [
                      { channel: 'communication', label: '沟通总量', total: 100, used: 10, remaining: 90, available: true },
                      { channel: 'search-chat', label: '搜索聊', total: null, used: null, remaining: 0, available: true }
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
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { userId: '10086001', name: '陈锦' } }),
              stderr: ''
            }
          }
          const host = createRecruitingHostPlugin({
            hrWorkspace: ws,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: mockExec
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
            const quotaOut = (await host.toolRegistry.invokeTool('recruit_channel_quota', {
              platform: 'boss'
            })) as { ok: boolean; data: Record<string, unknown> }
            assert(quotaOut.ok, 'quota call must succeed')
            const projectedQuota = projectRecruitingQuotaOutput(
              quotaOut as unknown as Record<string, never>,
              { platform: 'boss' }
            ) as {
              data: {
                channels?: Array<Record<string, unknown>>
                bossSearchChatSummary?: Record<string, unknown>
              }
            }
            const searchCh = projectedQuota.data.channels?.find((c) => c.channel === 'search-chat')
            assert(searchCh?.remaining === 0, 'projected quota must retain search-chat remaining=0')
            assert(
              projectedQuota.data.bossSearchChatSummary?.searchChatCardsRemaining === 0,
              'bossSearchChatSummary must expose searchChatCardsRemaining=0'
            )
            assert(
              host.coordinator.getStatus('boss:default').quotaSummary?.searchChatRemaining === 0,
              'coordinator quotaSummary must cache searchChatRemaining=0'
            )

            const searchOut = (await host.toolRegistry.invokeTool('recruit_channel_search', {
              platform: 'boss',
              jobId: 'job-1',
              keyword: 'FPGA'
            })) as { ok: boolean; errorCode: string; data: { bossPaidSearchPolicy?: BossPaidSearchPolicyInfo } }
            assert(!searchOut.ok && searchOut.errorCode === 'BOSS_SEARCH_CHAT_CARDS_EMPTY', 'expected BOSS_SEARCH_CHAT_CARDS_EMPTY')
            assert(searchCalls === 0, 'expected 0 BOSS search CLI calls when cards empty')
            assert(
              searchOut.data.bossPaidSearchPolicy?.recommendedFallbackTool === 'recruit_channel_recommend',
              'expected recommend fallback cue'
            )
            assert(isBenignNonFaultError('BOSS_SEARCH_CHAT_CARDS_EMPTY'), 'must be benign non-fault code')
            return 'BOSS quota 保留 channels[]/search-chat=0，search 0 翻页秒拦并指引推荐池'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-02: BOSS >0 cards unauthorized zero-waste guard + forbid UI myth
  cases.push(
    await runCase(
      'E-430-02',
      'BOSS 有卡未授权零空转 + 禁幻觉开关：余量 20 时 0 搜索页拦截并一次性请示授权',
      async () =>
        withTempDir(async (dir) => {
          const ws = path.join(dir, 'ws')
          await seedBossConfig(ws)
          let searchCalls = 0
          const mockExec: CommandExecutor = async ({ args }) => {
            if (args.includes('quota')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    ok: true,
                    channels: [
                      { channel: 'communication', label: '沟通总量', remaining: 88, available: true },
                      { channel: 'search-chat', label: '搜索聊', remaining: 20, available: true }
                    ]
                  }
                }),
                stderr: ''
              }
            }
            if (args.includes('search')) {
              searchCalls += 1
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { userId: '10086001', name: '陈锦' } }),
              stderr: ''
            }
          }
          const host = createRecruitingHostPlugin({
            hrWorkspace: ws,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: mockExec
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
            const res = (await host.toolRegistry.invokeTool('recruit_channel_search', {
              platform: 'boss',
              jobId: 'job-1',
              keyword: '低温'
            })) as { ok: boolean; errorCode: string; data: { bossPaidSearchPolicy?: BossPaidSearchPolicyInfo } }
            assert(!res.ok && res.errorCode === 'BOSS_PAID_SEARCH_APPROVAL_REQUIRED', 'expected BOSS_PAID_SEARCH_APPROVAL_REQUIRED')
            assert(searchCalls === 0, '0 search pages when unauthorized')
            assert(res.data.bossPaidSearchPolicy?.searchChatCardsRemaining === 20, 'must report real remaining=20')
            assert(
              res.data.bossPaidSearchPolicy?.forbiddenUiMyth.includes('BOSS 页签预算开关') &&
                res.data.bossPaidSearchPolicy?.actionCueZh.includes('BOSS 页签预算开关'),
              'must explicitly forbid BOSS 页签预算开关 myth'
            )
            assert(isBenignNonFaultError('BOSS_PAID_SEARCH_APPROVAL_REQUIRED'), 'must be benign non-fault code')
            return '余量 20 未授权时 0 搜索页拦截返回真实余额与请示话术，明确禁用「BOSS 页签预算开关」幻觉'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-03: @zp chat-authorized unlimited unlock + multi-account isolation + revoke + guard-policy
  cases.push(
    await runCase(
      'E-430-03',
      '@zp 对话授权无单轮上限 + 多号隔离 + 撤销 + guard-policy 零改动隔离',
      async () =>
        withTempDir(async (dir) => {
          const ws1 = path.join(dir, 'ws-default')
          const cfg1 = await seedBossConfig(ws1, '10086001')
          const host = createRecruitingHostPlugin({
            hrWorkspace: ws1,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            const slot2 = await host.configStore.addChannelAccountSlot('boss', {
              accountId: 'slot-2',
              label: '副号'
            })
            host.coordinator.registerAccountSlot(slot2)
            const cfg2 = await seedBossConfig(slot2.workspaceDir, '10086002')

            // Unlock default only
            const unlockRes = (await host.toolRegistry.invokeTool(
              'recruit_ops_control',
              {
                action: 'configure_boss_paid_search',
                platform: 'boss',
                account: 'default',
                enabled: true,
                confirmedByUser: true,
                userApprovalQuote: '同意，开启主号搜索畅聊卡'
              },
              { callerBotHandle: 'zp' }
            )) as { ok: boolean; bossPaidSearchPolicy?: BossPaidSearchPolicyInfo }
            assert(unlockRes.ok && unlockRes.bossPaidSearchPolicy?.policyMode === 'user-target-unlimited', 'default unlock failed')

            // Verify hydrateBossWriteInput injects 'unlimited' with no 10-card cap
            let hydratedBudget: unknown
            const runner = new NodeCliRunner({
              recruitingSkillsPath: '/tmp/mock-skills',
              hrWorkspace: ws1,
              executor: async ({ args }) => {
                const idx = args.indexOf('--input')
                if (idx >= 0 && args[idx + 1]) {
                  const raw = await fs.readFile(args[idx + 1]!, 'utf8')
                  hydratedBudget = (JSON.parse(raw) as Record<string, unknown>).searchChatBudgetRemaining
                }
                return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
              }
            })
            await runner.channelGreet('boss', {
              execute: true,
              requestId: 'eval-430-unlim',
              input: { source: 'search', candidate: { uid: '8001', securityId: 'sec_8001', encryptJobId: 'j1', searchChatCardCostCount: 1 } }
            })
            assert(hydratedBudget === 'unlimited', `expected unlimited budget hydration, got ${String(hydratedBudget)}`)

            // slot-2 remains untouched
            const slot2Cfg = JSON.parse(await fs.readFile(cfg2, 'utf8')) as { policy: Record<string, unknown> }
            assert(slot2Cfg.policy.paidSearchMaxCardsPerRound === 0, 'slot-2 must stay locked at 0')

            // Revoke default back to 0
            const revokeRes = (await host.toolRegistry.invokeTool(
              'recruit_ops_control',
              {
                action: 'configure_boss_paid_search',
                platform: 'boss',
                account: 'default',
                enabled: false,
                confirmedByUser: true
              },
              { callerBotHandle: 'zp' }
            )) as { ok: boolean }
            assert(revokeRes.ok, 'revoke must succeed')
            const cfg1After = JSON.parse(await fs.readFile(cfg1, 'utf8')) as { policy: Record<string, unknown> }
            assert(cfg1After.policy.paidSearchMaxCardsPerRound === 0 && cfg1After.policy.liveJobsPaidSearchAllowed === false, 'revoked config must lock back to 0')

            // Forbidden callers blocked
            let blockedCount = 0
            for (const opts of [
              { callerBotHandle: 'boss' },
              { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'schedule' as const },
              { callerBotHandle: 'zp', isDingTalkHmSession: true },
              { callerBotHandle: 'xs' }
            ]) {
              try {
                await host.toolRegistry.invokeTool(
                  'recruit_ops_control',
                  {
                    action: 'configure_boss_paid_search',
                    platform: 'boss',
                    account: 'default',
                    enabled: true,
                    confirmedByUser: true,
                    userApprovalQuote: '同意'
                  },
                  opts
                )
              } catch {
                blockedCount += 1
              }
            }
            assert(blockedCount === 4, `expected all 4 unauthorized callers blocked, got ${blockedCount}`)
            return '单槽位解锁 user-target-unlimited 注入 unlimited，副号 0 影响，撤销锁回 0，4 类越权调用 100% 硬拒'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-04: STAFF false-positive root fix & safe store self-healing
  cases.push(
    await runCase(
      'E-430-04',
      'STAFF 误标根治与历史脏态自愈：17 条假待办归零、27 条真实附件 + card/history 零丢失',
      async () =>
        withTempDir(async (dir) => {
          const wb = path.join(dir, '.wb')
          await fs.mkdir(wb, { recursive: true, mode: 0o700 })
          const nowMs = Date.parse('2026-12-18T10:00:00.000Z')
          const ledger = await inspectLocalCandidateLedger('zhilian', dir)

          // 1. Projector check: 17 STAFF + 5 USER text + 22 USER type-177 = 27 real pending
          const raw44: Array<Record<string, unknown>> = [
            ...Array.from({ length: 17 }, (_, i) => ({
              uid: `s_${i}`,
              jobId: 'J1',
              unreadCount: 0,
              lastSentence: JSON.stringify({ type: 1, senderType: 'STAFF', text: '已向对方要附件简历' })
            })),
            ...Array.from({ length: 5 }, (_, i) => ({
              uid: `u_${i}`,
              jobId: 'J1',
              unreadCount: 1,
              lastSentence: JSON.stringify({ type: 1, senderType: 'USER', text: '这是我的附件简历，请查收' })
            })),
            ...Array.from({ length: 22 }, (_, i) => ({
              uid: `c_${i}`,
              jobId: 'J2',
              unreadCount: 1,
              lastSentence: JSON.stringify({ type: 177, senderType: 'USER', text: '附件简历' })
            }))
          ]
          const { allItems } = await projectCompactInboxOutputDetailed({
            platform: 'zhilian',
            rawData: { items: raw44 },
            workspaceDir: dir,
            ledgerIndex: ledger
          })
          const pending27 = allItems.filter((x) => x.attachmentState === 'pending_download')
          assert(pending27.length === 27, `expected 27 pending_download, got ${pending27.length}`)

          // 2. Store self-healing: 17 dirty STAFF heal to 'none', 1 card + 1 history preserved even after STAFF reply
          const threads: Record<string, unknown> = {}
          for (let i = 0; i < 17; i += 1) {
            threads[`zhilian:default:s_${i}`] = {
              platform: 'zhilian',
              accountId: 'default',
              uid: `s_${i}`,
              jobId: 'J1',
              lastSeenMsgTimeMs: nowMs - 1000,
              lastSeenMsgId: null,
              lastHandledMsgTimeMs: null,
              lastHandledMsgId: null,
              attachmentState: 'pending_download',
              replyTriageState: 'needs_download',
              lastCheckedAtMs: 0,
              updatedAtMs: nowMs - 1000
            }
          }
          threads['zhilian:default:card_real'] = {
            platform: 'zhilian',
            accountId: 'default',
            uid: 'card_real',
            jobId: 'J1',
            lastSeenMsgTimeMs: nowMs - 1000,
            lastSeenMsgId: null,
            lastHandledMsgTimeMs: null,
            lastHandledMsgId: null,
            attachmentState: 'pending_download',
            attachmentEvidence: 'card',
            replyTriageState: 'needs_download',
            lastCheckedAtMs: 0,
            updatedAtMs: nowMs - 1000
          }
          await fs.writeFile(
            path.join(wb, 'inbox-reconcile-state.json'),
            JSON.stringify({ schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), slots: {}, threads, aliases: {} }),
            { mode: 0o600 }
          )
          const store = new InboxReconcileStore({ workbenchDir: wb, now: () => nowMs })
          const runner = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace: dir,
            executor: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: [
                    ...Array.from({ length: 17 }, (_, i) => ({
                      uid: `s_${i}`,
                      jobId: 'J1',
                      unreadCount: 0,
                      lastSenderType: 'STAFF',
                      lastMessage: '已向对方要附件简历'
                    })),
                    {
                      uid: 'card_real',
                      jobId: 'J1',
                      unreadCount: 0,
                      lastSenderType: 'STAFF',
                      lastMessage: '收到，感谢'
                    }
                  ]
                }
              }),
              stderr: ''
            })
          })
          const rec = await runUnifiedInboxReconcile({
            platform: 'zhilian',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner: runner,
            reconcileStore: store,
            nowMs
          })
          assert(rec.pendingAttachmentsCount === 1, `expected 1 preserved card attachment, got ${rec.pendingAttachmentsCount}`)
          assert((await store.getThread('zhilian', 'default', 's_0'))?.attachmentState === 'none', 'dirty STAFF row must self-heal')
          assert((await store.getThread('zhilian', 'default', 'card_real'))?.attachmentState === 'pending_download', 'card evidence must stay pending_download')
          return '44 条混合投影精确产出 27 条真实附件，17 条存量 STAFF 脏态自愈归零且 card 实证 100% 保留'
        })
    )
  )

  // E-430-05: Cross-job active live backlog proactive surfacing (inbox + local_ledger_summary)
  cases.push(
    await runCase(
      'E-430-05',
      '跨岗在招积压主动诉说：inbox 投影与 local_ledger_summary 双通道完整透出提醒',
      async () =>
        withTempDir(async (dir) => {
          const nowMs = Date.parse('2026-12-18T11:00:00.000Z')
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async ({ args }) => {
              if (args.includes('conversations') || args.includes('inbox')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      items: [
                        {
                          uid: 'u_live_other',
                          jobId: 'ZL_OTHER_LIVE',
                          jobTitle: '精密机械工程师',
                          unreadCount: 1,
                          lastSenderType: 'USER',
                          lastMessage: '这是我的附件简历，请查收',
                          lastMsgTime: new Date(nowMs - 300_000).toISOString()
                        }
                      ]
                    }
                  }),
                  stderr: ''
                }
              }
              return { exitCode: 0, stdout: '{"ok":true,"data":{"userId":"u1","name":"HR"}}', stderr: '' }
            }
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZL_SNAPSHOT)
            await host.jobPromptStore.reconcileLiveJobs(
              'zhilian',
              [
                { jobId: 'ZL_CUR', jobTitle: '硬件工程师' },
                { jobId: 'ZL_OTHER_LIVE', jobTitle: '精密机械工程师' }
              ],
              { accountId: 'default' }
            )
            const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform: 'zhilian',
              mode: 'reconcile',
              jobId: 'ZL_CUR'
            })) as { ok: boolean; data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
            assert(inboxRes.ok, 'inbox reconcile must succeed')
            const projected = projectRecruitingInboxOutput(
              inboxRes as unknown as Record<string, never>,
              { platform: 'zhilian' }
            ) as { data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
            assert(
              projected.data.crossJobBacklogNotice?.activeLiveJobsBacklog.totalJobs === 1 &&
                Boolean(projected.data.crossJobBacklogNotice?.proactiveReminderZh?.includes('精密机械工程师')),
              'inbox projection must expose activeLiveJobsBacklog & proactiveReminderZh'
            )

            const ledgerRes = (await host.toolRegistry.invokeTool(
              'recruit_local_ledger_summary',
              { range: 'today' },
              { callerBotHandle: 'zp' }
            )) as {
              ok: boolean
              crossJobBacklogNotices?: CrossJobBacklogNotice[]
              shiftReportMarkdown?: string
            }
            assert(ledgerRes.ok, 'local ledger summary must succeed')
            assert(
              (ledgerRes.crossJobBacklogNotices?.length ?? 0) >= 1 &&
                Boolean(ledgerRes.shiftReportMarkdown?.includes('跨岗在招待收附件')),
              'local_ledger_summary must surface crossJobBacklogNotices and shiftReportMarkdown alert'
            )
            return 'inbox 投影与 local_ledger_summary 双通道完整透出其他在招岗『精密机械工程师』积压与主动提醒'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-06: Offline job anti-false-positive + one-time archive mute closure
  cases.push(
    await runCase(
      'E-430-06',
      '停招老岗防误判 + 一次性归档静音闭环：无完整快照不误判离线，归档后永久静音',
      async () =>
        withTempDir(async (dir) => {
          const nowMs = Date.parse('2026-12-18T11:00:00.000Z')
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async ({ args }) => {
              if (args.includes('conversations') || args.includes('inbox')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      items: [
                        {
                          uid: 'u_off_1',
                          jobId: 'ZL_OLD_99',
                          jobTitle: '历史停招老岗',
                          unreadCount: 1,
                          lastSenderType: 'USER',
                          lastMessage: '这是我的附件简历，请查收',
                          lastMsgTime: new Date(nowMs - 300_000).toISOString()
                        }
                      ]
                    }
                  }),
                  stderr: ''
                }
              }
              return { exitCode: 0, stdout: '{"ok":true,"data":{"userId":"u1","name":"HR"}}', stderr: '' }
            }
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZL_SNAPSHOT)
            // Before complete live-jobs snapshot -> MUST NOT classify ZL_OLD_99 as offline!
            const beforeSnap = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform: 'zhilian',
              mode: 'reconcile'
            })) as { data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
            assert(
              beforeSnap.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs === 0,
              'without fresh complete snapshot, unknown job must NOT be marked offline'
            )

            // Sync complete snapshot omitting ZL_OLD_99 -> now surfaces in offlineJobsBacklog!
            await host.jobPromptStore.reconcileLiveJobs(
              'zhilian',
              [{ jobId: 'ZL_ACTIVE_ONLY', jobTitle: '在招核心岗' }],
              { accountId: 'default' }
            )
            const afterSnap = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform: 'zhilian',
              mode: 'reconcile'
            })) as { data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
            assert(
              afterSnap.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs === 1,
              'confirmed offline unasked job must appear in offlineJobsBacklog'
            )

            // Archive mute via @zp
            const archiveRes = (await host.toolRegistry.invokeTool(
              'recruit_ops_control',
              {
                action: 'set_offline_job_archive_state',
                platform: 'zhilian',
                jobIds: ['ZL_OLD_99'],
                jobTitle: '历史停招老岗',
                archiveState: 'archived_muted',
                confirmedByUser: true
              },
              { callerBotHandle: 'zp' }
            )) as { ok: boolean }
            assert(archiveRes.ok, 'archive_muted must succeed')

            // Subsequent reconcile mutes it completely!
            const afterMute = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform: 'zhilian',
              mode: 'reconcile'
            })) as {
              data: {
                reconcileSummary?: { pendingAttachmentCount: number }
                crossJobBacklogNotice?: CrossJobBacklogNotice
              }
            }
            assert(
              afterMute.data.crossJobBacklogNotice?.offlineJobsBacklog.totalUnaskedJobs === 0 &&
                afterMute.data.crossJobBacklogNotice?.mutedOfflineJobCount === 1 &&
                afterMute.data.reconcileSummary?.pendingAttachmentCount === 0,
              'archived_muted offline job must be completely muted from notices & pending counts'
            )
            return '无快照 0 误判离线，有完整快照进 offlineJobsBacklog，归档 archived_muted 后提醒与待办计数彻底静音'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-07: BOSS cross-job reconcile zero-masking & never-reconciled slot visibility
  cases.push(
    await runCase(
      'E-430-07',
      'BOSS 跨岗 reconcile 零遮蔽与未对账可见性：传 jobId 仍全账号扫回件且总账/交互提醒可见未对账槽位',
      async () =>
        withTempDir(async (dir) => {
          const ws = path.join(dir, 'ws')
          await seedBossConfig(ws)
          let observedCliJobId: string | undefined = 'UNSET'
          const nowMs = Date.parse('2026-12-18T11:30:00.000Z')
          const host = createRecruitingHostPlugin({
            hrWorkspace: ws,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async ({ args }) => {
              if (args.includes('inbox')) {
                const idx = args.indexOf('--job-id')
                observedCliJobId = idx >= 0 ? args[idx + 1] : undefined
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      items: [
                        {
                          uid: '66002',
                          securityId: 'sec_66002',
                          jobId: 'BOSS_OTHER_JOB',
                          jobTitle: '射频硬件工程师',
                          unreadCount: 1,
                          lastSenderType: 'CANDIDATE',
                          lastMessage: '已发送附件简历，请查收',
                          pendingResumeAccept: true,
                          lastMsgTime: new Date(nowMs - 300_000).toISOString()
                        }
                      ]
                    }
                  }),
                  stderr: ''
                }
              }
              if (args.includes('recommend')) {
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
              }
              return { exitCode: 0, stdout: '{"ok":true,"data":{"userId":"10086001","name":"陈锦"}}', stderr: '' }
            }
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
            // Before reconcile: visible in ledger neverReconciledSlots AND interactive recommend warning!
            const ledgerBefore = (await host.toolRegistry.invokeTool(
              'recruit_local_ledger_summary',
              { range: 'today', platform: 'boss' },
              { callerBotHandle: 'zp' }
            )) as { neverReconciledSlots?: Array<{ platform: string }> }
            assert(
              ledgerBefore.neverReconciledSlots?.some((s) => s.platform === 'boss'),
              'never-reconciled BOSS slot must surface in local ledger summary'
            )

            const recBefore = (await host.toolRegistry.invokeTool(
              'recruit_channel_recommend',
              { platform: 'boss', jobId: 'BOSS_TARGET_A' },
              { sessionId: 'interactive-boss-1', isAutomatedTurn: false }
            )) as { ok: boolean; data: { inboxGuardWarning?: string } }
            assert(
              recBefore.ok && Boolean(recBefore.data.inboxGuardWarning?.includes('从未执行过收件')),
              'interactive sourcing must surface never-reconciled inboxGuardWarning'
            )

            // BOSS reconcile with jobId omits --job-id on CLI and catches BOSS_OTHER_JOB
            const inboxRes = (await host.toolRegistry.invokeTool('recruit_channel_inbox', {
              platform: 'boss',
              mode: 'reconcile',
              jobId: 'BOSS_TARGET_A'
            })) as { ok: boolean; data: { crossJobBacklogNotice?: CrossJobBacklogNotice } }
            assert(inboxRes.ok, 'BOSS reconcile must succeed')
            assert(observedCliJobId === undefined, `BOSS reconcile must omit CLI jobId, saw ${String(observedCliJobId)}`)
            assert(
              inboxRes.data.crossJobBacklogNotice?.activeLiveJobsBacklog.topJobs[0]?.jobId === 'BOSS_OTHER_JOB',
              'other-job pending attachment must enter crossJobBacklogNotice'
            )
            return 'BOSS reconcile 省略 CLI jobId 捕获跨岗待收附件；未对账槽位在总账与交互寻源均清晰暴露'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-430-08: Security & zero-touch invariant gates (59 tools, 59/59 @xs deny, 0600, 0 PII, zero-touch Liepin)
  cases.push(
    await runCase(
      'E-430-08',
      '安全与零改动不变量门禁：59 工具、59/59 @xs deny、0600 零 PII 与猎聘/51job 零触碰',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' })
          })
          try {
            const dshMod = createFallbackDshToolsModule()
            const specs = buildRecruitingDshToolSpecs(host, dshMod.ToolArgsError)
            assert(specs.length === 59, `expected 59 native tools, got ${specs.length}`)
            assert(ALL_RECRUITING_TOOL_NAMES.length === 59, 'ALL_RECRUITING_TOOL_NAMES must be 59')
            const specNames = new Set(specs.map((s) => s.name))
            assert(
              ALL_RECRUITING_TOOL_NAMES.every((n) => specNames.has(n)),
              '@xs tools.deny (ALL_RECRUITING_TOOL_NAMES) must match 59/59 native tools'
            )

            // Liepin & 51job strictly zero-touch
            assert(
              computeCrossJobBacklogNotice({ platform: 'liepin', accountId: 'default', threads: [] }) === null,
              'liepin must return null'
            )
            assert(
              computeCrossJobBacklogNotice({ platform: '51job', accountId: 'default', threads: [] }) === null,
              '51job must return null'
            )
            const lpReject = (await host.toolRegistry.invokeTool(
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
            assert(!lpReject.ok && lpReject.code === 'INVALID_ARGUMENT', 'liepin archive must be rejected')

            // 5 guard-policy protections active on set_offline_job_archive_state
            let guardBlocks = 0
            for (const opts of [
              { callerBotHandle: 'zhilian' },
              { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'schedule' as const },
              { callerBotHandle: 'zp', isAutomatedTurn: true, automatedTurnSource: 'specialist_report' as const },
              { callerBotHandle: 'zp', isDingTalkHmSession: true },
              { callerBotHandle: 'xs' }
            ]) {
              try {
                await host.toolRegistry.invokeTool(
                  'recruit_ops_control',
                  {
                    action: 'set_offline_job_archive_state',
                    platform: 'zhilian',
                    jobIds: ['ZL_1'],
                    archiveState: 'archived_muted',
                    confirmedByUser: true
                  },
                  opts
                )
              } catch {
                guardBlocks += 1
              }
            }
            assert(guardBlocks === 5, `expected all 5 guard-policy protections active, got ${guardBlocks}`)

            // Persist archive state and verify 0600 + 0 candidate PII
            await host.toolRegistry.invokeTool(
              'recruit_ops_control',
              {
                action: 'set_offline_job_archive_state',
                platform: 'zhilian',
                jobIds: ['ZL_1'],
                jobTitle: '测试停招岗',
                archiveState: 'archived_muted',
                confirmedByUser: true
              },
              { callerBotHandle: 'zp' }
            )
            const stateFile = path.join(host.configStore.getWorkbenchDir(), 'inbox-reconcile-state.json')
            const st = await fs.lstat(stateFile)
            if (process.platform !== 'win32') {
              assert((st.mode & 0o077) === 0, 'inbox-reconcile-state.json must remain 0600')
            }
            const raw = await fs.readFile(stateFile, 'utf8')
            assert(!raw.includes('13800138000') && !raw.includes('candidateName'), '0 candidate PII')
            return '59 工具与 59/59 @xs deny 守恒，5 重 guard-policy 全拦截，0600 零 PII，猎聘/51job 零触碰'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #430 Golden Eval (E-430-01~08)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

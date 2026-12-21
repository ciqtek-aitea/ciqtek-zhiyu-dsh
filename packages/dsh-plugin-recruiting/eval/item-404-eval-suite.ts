import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  projectRecruitingConversationsOutput,
  projectRecruitingHistoryOutput,
  projectRecruitingInboxOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  evaluateAttachmentsPreGuard,
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import {
  INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE,
  InboxReconcileStore
} from '../src/host/services/inbox-reconcile-store.js'
import {
  inspectPlatformSafetyHeadroom,
  runUnifiedInboxReconcile
} from '../src/host/services/inbox-reconciler.js'
import { isBenignNonFaultError } from '../src/host/services/incident-reporter.js'
import {
  classifyPlatformSignal,
  isProtectiveCooldownCode,
  NodeCliRunner,
  type AutoMarkReadOutcome,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import {
  migrateScheduleFile,
  RECRUIT_ROUND_SOP_MARKER
} from '../../../scripts/migrate-recruiting-schedules.mjs'

export type Item404EvalId =
  | 'E-404-01'
  | 'E-404-02'
  | 'E-404-03'
  | 'E-404-04'
  | 'E-404-05'
  | 'E-404-06'
  | 'E-404-07'
  | 'E-404-08'
  | 'E-404-09'
  | 'E-404-10'

export interface Item404EvalCaseResult {
  id: Item404EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item404GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item404EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item404EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item404EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-404-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const VALID_ZL_SNAPSHOT = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/145.0.0.0 Safari/537.36',
  cookies: [
    { name: 'at', value: 'eval-404-at', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'eval-404-rt', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-id', value: 'eval-dev-1', domain: '.zhaopin.com', path: '/' },
    { name: 'x-zp-device-sn', value: 'eval-sn-1', domain: '.zhaopin.com', path: '/' }
  ]
}

export async function runItem404GoldenEvalSuite(): Promise<Item404GoldenEvalReport> {
  const cases: Item404EvalCaseResult[] = []

  // E-404-01: Zhilian 100 old candidateInitiated + 100 recruiterInitiated (incl. 6 type-177 attachments, JD questions, WeChat ask)
  cases.push(
    await runCase(
      'E-404-01',
      '智联 100 旧人才发起 + 100 我发起（含 6 附件/3 提问/1 换微信）零截断置顶 + dsh-plugin 透传',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-18T10:20:00Z')
          let httpCalls = 0
          const oldCand = Array.from({ length: 100 }, (_, i) => ({
            sessionId: `sc_${i}`,
            userId: `1000${i}`,
            jobNumber: 'CC_CNC',
            origin: 'candidateInitiated',
            unreadCount: 1,
            name: `Old ${i}`,
            lastSendTime: new Date(now - (i + 600) * 60_000).toISOString(),
            lastMessage: '你好'
          }))
          const rec6Att = Array.from({ length: 6 }, (_, i) => ({
            sessionId: `sa_${i}`,
            userId: `2000${i}`,
            resumeNumber: `RN_A_${i}`,
            jobNumber: i === 5 ? 'CC_OTHER' : 'CC_CNC',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            name: `Att ${i}`,
            lastSendTime: new Date(now - (i + 1) * 60_000).toISOString(),
            lastSenderType: 'CANDIDATE',
            lastSentence: JSON.stringify({
              type: 177,
              senderId: `2000${i}`,
              sendTime: now - (i + 1) * 60_000,
              text: '发送了附件简历'
            })
          }))
          const rec94 = Array.from({ length: 94 }, (_, i) => ({
            sessionId: `sr_${i}`,
            userId: `3000${i}`,
            jobNumber: 'CC_CNC',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            name: `Rec ${i}`,
            lastSendTime: new Date(now - (i + 10) * 60_000).toISOString(),
            lastSenderType: 'CANDIDATE',
            lastMessage: i === 0 ? '可以加个微信沟通吗' : '请问五险一金和加班情况？'
          }))

          const runner = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace: dir,
            executor: async ({ args }) => {
              httpCalls += 1
              if (args.includes('--unread')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, data: { items: [...oldCand, ...rec94, ...rec6Att] } }),
                  stderr: ''
                }
              }
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
            }
          })
          const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench'), now: () => now })
          const res = await runUnifiedInboxReconcile({
            platform: 'zhilian',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner: runner,
            reconcileStore: store,
            mode: 'reconcile',
            targetJobIds: ['CC_CNC'],
            nowMs: now
          })
          assert(httpCalls <= 2, `expected <= 2 HTTP calls, got ${httpCalls}`)
          assert(res.projected, 'projected result required')
          const top6 = res.projected.items.slice(0, 6).map((x) => x.uid)
          for (let i = 0; i < 6; i += 1) {
            assert(top6.includes(`2000${i}`), `missing attachment candidate 2000${i} in top 6`)
          }
          assert(
            res.projected.otherJobPendingAttachments?.some((x) => x.uid === '20005'),
            'out-of-scope attachment 20005 must appear in otherJobPendingAttachments'
          )
          const rendered = projectRecruitingInboxOutput(
            { ok: true, data: res.projected as unknown as Record<string, unknown> },
            { platform: 'zhilian' }
          ) as { data: Record<string, unknown> }
          assert(rendered.data.byOriginCounts !== undefined, 'dsh-plugin must retain byOriginCounts')
          assert(
            Array.isArray(rendered.data.otherJobPendingAttachments),
            'dsh-plugin must retain otherJobPendingAttachments'
          )
          return `6/6 附件置顶零截断 · ${httpCalls} 次请求 · 跨岗附件独立透出`
        })
    )
  )

  // E-404-02: Zhilian resumeNumber <-> uid bidirectional alias + un-truncated recentInboxActivityBySlot
  cases.push(
    await runCase(
      'E-404-02',
      '智联 resumeNumber<->uid 双向别名与全量 allItems 缓存防 NO_CONVERSATION_WITH_CANDIDATE 误拦',
      async () =>
        withTempDir(async (dir) => {
          const zlDir = path.join(dir, '招聘档案', 'zhilian')
          await fs.mkdir(zlDir, { recursive: true })
          const db = new DatabaseSync(path.join(zlDir, 'zhilian-ledger.sqlite'))
          try {
            db.exec(`CREATE TABLE action_events (uid TEXT, action TEXT, status TEXT, recorded_at TEXT);`)
            db.exec(`CREATE TABLE ledger_records (kind TEXT, uid TEXT, payload TEXT);`)
            db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?)`).run(
              '77001',
              'greet',
              'confirmed',
              '2026-12-17T09:00:00Z'
            )
            db.prepare(`INSERT INTO ledger_records VALUES (?, ?, ?)`).run(
              'contact',
              '77001',
              JSON.stringify({ resumeNumber: 'RN_LEDGER_77001' })
            )
          } finally {
            db.close()
          }
          const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench') })
          await store.registerAlias('zhilian', 'acc1', 'RN_HIST_77001', '77001')

          // Simulate restart with fresh store instance
          const storeReloaded = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench') })
          const extraAliases = await storeReloaded.getAliasesForSlot('zhilian', 'acc1')
          const ledger = await inspectLocalCandidateLedger('zhilian', dir, undefined, 'acc1', extraAliases)
          const g1 = evaluateAttachmentsPreGuard({
            platform: 'zhilian',
            candidateRef: 'RN_LEDGER_77001',
            ledgerIndex: ledger
          })
          const g2 = evaluateAttachmentsPreGuard({
            platform: 'zhilian',
            candidateRef: 'RN_HIST_77001',
            ledgerIndex: ledger
          })
          assert(g1.allowed && g2.allowed, 'both SQLite and persisted history resumeNumber aliases must pass pre-guard')
          return 'SQLite + 持久化别名跨重启双向解析，0 误拦'
        })
    )
  )

  // E-404-03: BOSS unverified fallback never lies 0 + BOSS history object parsing
  cases.push(
    await runCase(
      'E-404-03',
      'BOSS 降级禁谎报 unreadTotal=0 + 对象型 from/body/dialog 待接受附件卡片解析',
      async () =>
        withTempDir(async (dir) => {
          const ledger = await inspectLocalCandidateLedger('boss', dir)
          const { projected } = await projectCompactInboxOutputDetailed({
            platform: 'boss',
            rawData: {
              complete: false,
              unknownUnreadSessions: 8,
              nativeUnreadFallbackReason: 'MQTT_TIMEOUT',
              items: [
                {
                  uid: '9901',
                  origin: 'recruiterInitiated',
                  unreadCount: null,
                  lastMessage: '请求发送附件简历',
                  pendingResumeAcceptHint: true
                }
              ]
            },
            workspaceDir: dir,
            ledgerIndex: ledger,
            mode: 'reconcile'
          })
          assert(projected.unreadTotal === null, `expected unreadTotal=null, got ${projected.unreadTotal}`)
          assert(projected.unreadState === 'unverified_fallback', 'expected unverified_fallback')
          assert(projected.unknownUnreadSessions === 8, 'expected unknownUnreadSessions=8')

          const hist = projectRecruitingHistoryOutput(
            {
              ok: true,
              data: {
                platform: 'boss',
                uid: '9901',
                messages: [
                  {
                    time: '2026-12-18 10:00',
                    type: 7,
                    from: { uid: '9901', name: 'GeekA' },
                    body: {
                      dialog: {
                        type: 2,
                        text: '是否同意接收附件简历？',
                        buttons: [
                          {
                            text: '同意',
                            url: 'zp://action?type=sendaction&uid=9901&aid=41&extends=%7B%22resumeId%22%3A%22res_9901%22%7D'
                          }
                        ]
                      }
                    }
                  }
                ]
              }
            },
            { platform: 'boss' }
          ) as { data: { messages: Array<Record<string, unknown>> } }
          assert(hist.data.messages[0]?.pendingResumeAccept === true, 'expected pendingResumeAccept=true')
          assert(hist.data.messages[0]?.fromUid === '9901', 'expected fromUid=9901')
          return 'unknownUnreadSessions=8 -> unreadTotal=null + BOSS pendingResumeAccept=true'
        })
    )
  )

  // E-404-04: Liepin nested conversationSummary + 51job boolean unread + real SQLite columns + 51job <=3 cap
  cases.push(
    await runCase(
      'E-404-04',
      '猎聘嵌套 conversationSummary / 51job 布尔 unread / 真实 SQLite 列名与每轮 <=3 历史抽查上限',
      async () =>
        withTempDir(async (dir) => {
          const lpDir = path.join(dir, '招聘档案', 'liepin')
          await fs.mkdir(lpDir, { recursive: true })
          const db = new DatabaseSync(path.join(lpDir, 'liepin-ledger.sqlite'))
          try {
            db.exec(`CREATE TABLE candidate_sources (ref TEXT, account TEXT, uid TEXT, job_id TEXT, source TEXT, record TEXT, updated_at TEXT);`)
            db.exec(`CREATE TABLE actions (request_id TEXT, account TEXT, input_hash TEXT, input TEXT, budget TEXT, status TEXT, result TEXT, created_at TEXT, updated_at TEXT);`)
            db.prepare(`INSERT INTO candidate_sources VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
              'lp_c1',
              'default',
              'u_lp_1',
              'j1',
              'conversations',
              JSON.stringify({ resumeId: 'res_lp_1' }),
              '2026-12-17T08:00:00Z'
            )
            db.prepare(`INSERT INTO actions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
              'req_1',
              'default',
              'h1',
              JSON.stringify({ action: 'greet', candidateRef: 'lp_c1' }),
              '{}',
              'confirmed',
              '{}',
              '2026-12-17T08:00:00Z',
              '2026-12-17T08:00:00Z'
            )
          } finally {
            db.close()
          }
          const lpLedger = await inspectLocalCandidateLedger('liepin', dir)
          assert(lpLedger.resolveStatus(null, 'lp_c1').status === 'already_greeted', 'Liepin SQLite greet not loaded')

          const lpProj = projectRecruitingConversationsOutput(
            {
              ok: true,
              data: {
                platform: 'liepin',
                items: [
                  {
                    candidateRef: 'lp_c1',
                    uid: 'u_lp_1',
                    conversationSummary: {
                      unreadCount: 3,
                      lastDirection: 'candidate',
                      latestMsgText: '简历已发',
                      hasAttachmentCard: true
                    }
                  }
                ]
              }
            },
            { platform: 'liepin' }
          ) as { data: { items: Array<Record<string, unknown>> } }
          assert(lpProj.data.items[0]?.unreadCount === 3 && lpProj.data.items[0]?.hasAttachmentCard === true, 'Liepin convSummary lost')

          // 51job reconcile with 6 unread booleans -> caps recommendedHistoryChecks at 3
          const runner51 = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace: dir,
            executor: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  items: Array.from({ length: 6 }, (_, i) => ({
                    candidateRef: `qc_${i}`,
                    uid: `u51_${i}`,
                    unread: true
                  }))
                }
              }),
              stderr: ''
            })
          })
          const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench') })
          const res51 = await runUnifiedInboxReconcile({
            platform: '51job',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner: runner51,
            reconcileStore: store,
            mode: 'reconcile'
          })
          assert(res51.projected?.items[0]?.unreadCount === 1, '51job boolean unread must map to 1')
          assert(
            (res51.projected?.reconcileSummary?.recommendedHistoryChecks?.length ?? 0) === 3,
            '51job recommendedHistoryChecks must cap strictly at 3'
          )
          return '猎聘/51job SQLite 真实列名 + 投影 + 51job 每轮 <=3 上限通过'
        })
    )
  )

  // E-404-05: autoMarkRead safety across 4 platforms (history & BOSS accept-attachment never mark read; pending items block download mark-read)
  cases.push(
    await runCase(
      'E-404-05',
      '四平台 history 与 BOSS accept-attachment 永不标已读 + 未解决提问阻断 download 标已读',
      async () =>
        withTempDir(async (dir) => {
          const markCalls: string[] = []
          const runner = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace: dir,
            autoMarkRead: true,
            autoMarkReadDedupMs: 0,
            executor: async ({ args }) => {
              if (args.includes('mark-read')) markCalls.push(args.join(' '))
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, data: { messages: [{ id: '1', direction: 'inbound', unread: true }] } }),
                stderr: ''
              }
            }
          })
          for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
            const h = await runner.channelHistory(plat, { uid: '123', candidateRef: 'c_123' })
            assert((h.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted === false, `${plat} history must not mark read`)
          }
          const acc = await runner.channelAcceptAttachment('boss', { execute: true, input: { uid: '123' } })
          assert(
            (acc.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason === 'accept_attachment_pending_download',
            'BOSS accept-attachment must skip autoMarkRead'
          )
          assert(markCalls.length === 0, `expected 0 mark-read calls, got ${markCalls.length}`)

          // Pending reply guard blocks download autoMarkRead
          let blockDownload = true
          runner.setAutoMarkReadThreadGuard(async () =>
            blockDownload ? { allowed: false, reason: 'needs_reply' } : { allowed: true }
          )
          const dlBlocked = await runner.channelDownload('liepin', { candidateRef: 'lp_1', execute: true })
          assert(
            (dlBlocked.data?.autoMarkRead as AutoMarkReadOutcome)?.skippedReason === 'pending_items_remain_in_thread',
            'download with remaining question must not mark read'
          )
          blockDownload = false
          const dlClean = await runner.channelDownload('liepin', { candidateRef: 'lp_1', execute: true })
          assert((dlClean.data?.autoMarkRead as AutoMarkReadOutcome)?.attempted === true, 'clean download must mark read')
          assert(markCalls.length === 1, 'expected exactly 1 clean mark-read call')
          return '4 平台 history=0 标已读 · BOSS accept=0 · 脏线程阻断 · 干净闭环=1'
        })
    )
  )

  // E-404-06: HR read-cleared recovery + 72h backstop + cross-job otherJobPendingAttachments
  cases.push(
    await runCase(
      'E-404-06',
      'HR 手点清红点恢复 + 72h 账本兜底轮转(K=3) + 跨岗附件零遗弃',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-18T11:00:00Z')
          const zlDir = path.join(dir, '招聘档案', 'zhilian')
          await fs.mkdir(zlDir, { recursive: true })
          const db = new DatabaseSync(path.join(zlDir, 'zhilian-ledger.sqlite'))
          try {
            db.exec(`CREATE TABLE action_events (uid TEXT, action TEXT, status TEXT, recorded_at TEXT);`)
            for (let i = 1; i <= 5; i += 1) {
              db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?)`).run(
                `greet_${i}`,
                'greet',
                'confirmed',
                new Date(now - i * 10 * 3600_000).toISOString()
              )
            }
          } finally {
            db.close()
          }

          const store = new InboxReconcileStore({ workbenchDir: path.join(dir, '.workbench'), now: () => now })
          // Pre-record a candidate who sent an attachment whose unread badge was cleared by HR in WebView
          await store.recordObservedThreads(
            'zhilian',
            'default',
            [{ uid: 'u_hr_cleared', jobId: 'JOB_OTHER', hasAttachmentHint: true, unreadCount: 1, lastMsgTimeMs: now - 3600_000 }],
            now - 3600_000
          )

          const runner = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace: dir,
            executor: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { items: [] } }),
              stderr: ''
            })
          })
          const res = await runUnifiedInboxReconcile({
            platform: 'zhilian',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner: runner,
            reconcileStore: store,
            mode: 'reconcile',
            targetJobIds: ['JOB_TARGET'],
            nowMs: now
          })
          assert(
            res.projected?.items.some((x) => x.uid === 'u_hr_cleared' && x.attachmentState === 'pending_download'),
            'HR-cleared pending attachment must be recovered from InboxReconcileStore'
          )
          assert(
            res.projected?.otherJobPendingAttachments?.some((x) => x.uid === 'u_hr_cleared'),
            'out-of-scope recovered attachment must surface in otherJobPendingAttachments'
          )
          assert(
            (res.projected?.ledgerBackstopCandidates?.length ?? 0) === 3,
            `expected K=3 72h backstop candidates, got ${res.projected?.ledgerBackstopCandidates?.length ?? 0}`
          )
          return 'HR 清红点附件成功捞回 + 跨岗独立列出 + 72h 兜底 K=3 轮转就绪'
        })
    )
  )

  // E-404-07: Scheduled inbox-before-greet soft-block + OUTBOUND_RESERVE_BUDGET_REACHED non-risk classification
  cases.push(
    await runCase(
      'E-404-07',
      '定时回合先收件后寻源软拦截 + OUTBOUND_RESERVE_BUDGET_REACHED 非风控放行收件下载',
      async () =>
        withTempDir(async (dir) => {
          assert(isProtectiveCooldownCode('OUTBOUND_RESERVE_BUDGET_REACHED'), 'must be protective cooldown')
          assert(isBenignNonFaultError('OUTBOUND_RESERVE_BUDGET_REACHED'), 'must be benign non-fault')
          assert(isBenignNonFaultError('INBOX_RECONCILE_REQUIRED_FIRST'), 'must be benign non-fault')
          const sig = classifyPlatformSignal('zhilian', 'OUTBOUND_RESERVE_BUDGET_REACHED', 1, {
            ok: false,
            error: { code: 'OUTBOUND_RESERVE_BUDGET_REACHED', message: 'reserve reached' }
          })
          assert(!sig.isRiskBlocked, 'reserve budget must NEVER set isRiskBlocked')

          let searchHit = 0
          const mockExec: CommandExecutor = async ({ args }) => {
            if (args.includes('whoami')) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: '1', accountName: 'Eval' } }), stderr: '' }
            }
            if (args.includes('conversations')) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
            }
            if (args.includes('search')) {
              searchHit += 1
              return {
                exitCode: 1,
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: 'OUTBOUND_RESERVE_BUDGET_REACHED', message: '130/150 reserve reached' }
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
            cliExecutor: mockExec
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZL_SNAPSHOT)
            const blocked = (await host.toolRegistry.invokeTool(
              'recruit_channel_search',
              { platform: 'zhilian', jobId: 'J1', keyword: 'CNC' },
              { sessionId: 'cron-s1', isAutomatedTurn: true }
            )) as { ok: boolean; errorCode: string }
            assert(!blocked.ok && blocked.errorCode === 'INBOX_RECONCILE_REQUIRED_FIRST', 'scheduled turn must require inbox first')
            assert(searchHit === 0, 'blocked search must make 0 CLI calls')

            await host.toolRegistry.invokeTool(
              'recruit_channel_inbox',
              { platform: 'zhilian', mode: 'reconcile' },
              { sessionId: 'cron-s1', isAutomatedTurn: true }
            )
            const reserveRes = (await host.toolRegistry.invokeTool(
              'recruit_channel_search',
              { platform: 'zhilian', jobId: 'J1', keyword: 'CNC' },
              { sessionId: 'cron-s1', isAutomatedTurn: true }
            )) as { ok: boolean; errorCode: string; data: { isBenignReservePause?: boolean; roundProgress?: { exitReason: string } } }
            assert(reserveRes.errorCode === 'OUTBOUND_RESERVE_BUDGET_REACHED', 'expected reserve error')
            assert(reserveRes.data.isBenignReservePause === true, 'expected isBenignReservePause=true')
            assert(
              reserveRes.data.roundProgress?.exitReason === 'outbound_reserve_reached',
              'roundProgress must close gracefully with outbound_reserve_reached'
            )
            return '定时回合 0 HTTP 拦截未清收件 + 预留软顶非风控优雅收尾'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-404-08: Multi-account hard isolation (Item #369 / #380)
  cases.push(
    await runCase(
      'E-404-08',
      '多账号硬隔离：同平台双号同 uid/alias 在 InboxReconcileStore 与 RoundProgressTracker 零串号',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
          })
          try {
            await host.inboxReconcileStore.recordObservedThreads('zhilian', 'default', [
              { uid: 'u_dup', candidateRef: 'RN_SHARED', hasAttachmentHint: true, unreadCount: 1 }
            ])
            await host.inboxReconcileStore.markAttachmentVerified('zhilian', 'default', 'u_dup', 'b'.repeat(64))
            await host.inboxReconcileStore.recordObservedThreads('zhilian', 'slot-2', [
              { uid: 'u_dup', candidateRef: 'RN_SLOT2', hasAttachmentHint: true, unreadCount: 1 }
            ])
            const t1 = await host.inboxReconcileStore.getThread('zhilian', 'default', 'u_dup')
            const t2 = await host.inboxReconcileStore.getThread('zhilian', 'slot-2', 'u_dup')
            assert(t1?.attachmentState === 'downloaded_verified', 'default slot should be verified')
            assert(t2?.attachmentState === 'pending_download', 'slot-2 must remain pending_download')
            assert(
              (await host.inboxReconcileStore.resolveAlias('zhilian', 'default', 'RN_SLOT2')) === null,
              'alias must never leak across accounts'
            )

            host.roundProgressTracker.recordEvent('zhilian', 'default', 'sess-multi', {
              kind: 'inbox_reconciled',
              pendingAttachments: 0,
              pendingReplies: 0
            })
            assert(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-multi'), 'default fresh')
            assert(!host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'slot-2', 'sess-multi'), 'slot-2 must stay stale')
            return 'default 与 slot-2 游标/别名/轮次顺序门禁 100% 隔离'
          } finally {
            host.dispose()
          }
        })
    )
  )

  // E-404-09: InboxReconcileStore 0600 permissions, symlink refusal, zero PII, bounded pruning
  cases.push(
    await runCase(
      'E-404-09',
      'InboxReconcileStore 0600 权限 + 防 symlink + 零 PII + 有界容量淘汰',
      async () =>
        withTempDir(async (dir) => {
          const wbDir = path.join(dir, '.workbench')
          await fs.mkdir(wbDir, { recursive: true, mode: 0o700 })
          const ext = path.join(dir, 'external.txt')
          await fs.writeFile(ext, 'DO_NOT_TOUCH', 'utf8')
          const statePath = path.join(wbDir, 'inbox-reconcile-state.json')
          await fs.symlink(ext, statePath)

          const store = new InboxReconcileStore({ workbenchDir: wbDir, maxThreadsPerAccount: 15 })
          let refused = false
          try {
            await store.load()
          } catch (err) {
            refused = (err as { code?: string }).code === INBOX_RECONCILE_STORE_UNSAFE_PATH_CODE
          }
          assert(refused, 'must refuse symlinked state file')
          assert((await fs.readFile(ext, 'utf8')) === 'DO_NOT_TOUCH', 'symlink target must remain untouched')
          await fs.unlink(statePath)

          let ts = Date.parse('2026-12-18T10:00:00Z')
          for (let i = 0; i < 25; i += 1) {
            ts += 1000
            await store.markHandled('boss', 'default', `u_${i}`, { nowMs: ts })
          }
          const stat = await fs.lstat(statePath)
          if (process.platform !== 'win32') {
            assert((stat.mode & 0o077) === 0, `expected 0600 mode, got ${(stat.mode & 0o777).toString(8)}`)
          }
          const rawJson = await fs.readFile(statePath, 'utf8')
          assert(!/(?<!\d)1[3-9]\d{9}(?!\d)|张三|李四|薪资多少/.test(rawJson), 'store must contain zero PII')
          const kept = await store.listThreadsForSlot('boss', 'default')
          assert(kept.length <= 15, `expected <= 15 pruned threads, got ${kept.length}`)
          const headOk = await inspectPlatformSafetyHeadroom('boss', dir, ts)
          assert(headOk.backstopAllowed === true, 'boss headroom check sanity')
          return `symlink 拒载 · 0600 原子落盘 · 0 PII · 25->${kept.length} 有界淘汰`
        })
    )
  )

  // E-404-10: Tool count === 59, @xs tools.deny === 59/59, and schedule.json idempotent migration
  cases.push(
    await runCase(
      'E-404-10',
      '工具数严格 59 / @xs 59/59 零漂移 + schedule.json 无损幂等迁移（保留传感红线）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            secretStoreOptions: { mode: 'memory' }
          })
          try {
            const specs = buildRecruitingDshToolSpecs(
              host,
              createFallbackDshToolsModule().ToolArgsError
            )
            const registeredNames = specs.map((t) => t.name).sort()
            assert(
              specs.length === 59 && ALL_RECRUITING_TOOL_NAMES.length === 59,
              `expected strictly 59 tools (zero @xs drift), got specs=${specs.length} deny=${ALL_RECRUITING_TOOL_NAMES.length}`
            )
            assert(
              JSON.stringify([...ALL_RECRUITING_TOOL_NAMES].sort()) === JSON.stringify(registeredNames),
              'ALL_RECRUITING_TOOL_NAMES must match registered DSH tools 59/59'
            )
            const inboxTool = host.toolRegistry.listTools().find((t) => t.name === 'recruit_channel_inbox')
            assert(Boolean(inboxTool), 'recruit_channel_inbox must exist')
          } finally {
            host.dispose()
          }

          // Verify presets/bots-team.json valid JSON & mentions inbox reconcile
          const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
          const botsTeamRaw = await fs.readFile(path.join(repoRoot, 'presets', 'bots-team.json'), 'utf8')
          const botsTeam = JSON.parse(botsTeamRaw) as { commonRules?: string }
          assert(
            typeof botsTeam.commonRules === 'string' && botsTeam.commonRules.includes('recruit_channel_inbox'),
            'presets/bots-team.json must include updated inbox-first rule'
          )

          // Verify schedule.json migration preserves Chuangan redlines & is idempotent
          const schedFile = path.join(dir, 'schedule.json')
          await fs.writeFile(
            schedFile,
            JSON.stringify({
              unit: 'global',
              global: {},
              tables: {
                tasks: {
                  t1: {
                    createdAt: '2026-12-01T00:00:00Z',
                    updatedAt: '2026-12-01T00:00:00Z',
                    status: 'active',
                    target: { kind: 'session', sessionId: 's1' },
                    record: {
                      id: 't1',
                      kind: 'cron',
                      title: '智联寻聘',
                      scheduledAt: '0 9 * * 1-5',
                      prompt: '传感红线保留：仅招本科及以上，@zhilian 推进寻源。'
                    },
                    involvedSessionIds: ['s1'],
                    lastDelivery: null,
                    deliveryHistory: []
                  }
                }
              }
            }),
            'utf8'
          )
          const r1 = await migrateScheduleFile({ scheduleFile: schedFile, apply: true })
          assert(r1.changed && r1.backupPath !== null, 'first apply must migrate with backup')
          const content = await fs.readFile(schedFile, 'utf8')
          assert(content.includes(RECRUIT_ROUND_SOP_MARKER), 'must contain SOP marker')
          assert(content.includes('传感红线保留'), 'must preserve Chuangan redline')
          const r2 = await migrateScheduleFile({ scheduleFile: schedFile, apply: true })
          assert(!r2.changed && r2.backupPath === null, 'second apply must be strictly idempotent')
          return '59 工具 / @xs 59/59 零漂移 + schedule.json 幂等无损迁移通过'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((sum, c) => sum + c.durationMs, 0)
  return {
    suite: '@ciqtek/dsh-plugin-recruiting Item #404 Golden Eval (E-404-01..10)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

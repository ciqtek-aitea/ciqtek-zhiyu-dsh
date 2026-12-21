import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RECRUITING_SCHEDULED_ROUND_SOP_V3,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  formatInboxDegradedWarningBanner,
  projectRecruitingInboxOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutputDetailed
} from '../src/host/services/compact-card-projector.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  analyzeHistoryMessagesForReconcile,
  extractPlatformOwnUserId,
  runUnifiedInboxReconcile
} from '../src/host/services/inbox-reconciler.js'
import {
  NodeCliRunner,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import type { ResolvedChannelAccountSlot } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

export type Item501EvalId =
  | 'E-501-01'
  | 'E-501-02'
  | 'E-501-03'
  | 'E-501-04'
  | 'E-501-05'
  | 'E-501-06'
  | 'E-501-07'
  | 'E-501-08'

export interface Item501EvalCaseResult {
  id: Item501EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item501GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item501EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item501EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item501EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-501-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeMockCliRunner(
  hrWorkspace: string,
  payloadProvider: () => Record<string, unknown>
): NodeCliRunner {
  return new NodeCliRunner({
    recruitingSkillsPath: '/tmp/mock-skills',
    hrWorkspace,
    executor: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: payloadProvider() }),
      stderr: ''
    })
  })
}

export async function runItem501GoldenEvalSuite(): Promise<Item501GoldenEvalReport> {
  const cases: Item501EvalCaseResult[] = []

  // E-501-01: BOSS live-platform-jobs + roles:[] verified native unread & explicit non-silent fallback reason
  cases.push(
    await runCase(
      'E-501-01',
      'BOSS live-platform-jobs + roles:[] 原生未读恢复 + 非静默降级诊断',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-20T09:00:00Z')
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => now })
          const cliRunner = makeMockCliRunner(dir, () => ({
            mode: 'reconcile',
            unreadState: 'verified',
            items: [
              {
                uid: '701000001',
                name: '候选人一',
                origin: 'candidateInitiated',
                unreadCount: 2,
                lastMsgTime: '2026-12-20T08:55:00Z'
              },
              {
                uid: '701000002',
                name: '候选人二',
                origin: 'recruiterInitiated',
                unreadCount: 0,
                lastMsgTime: '2026-12-20T08:50:00Z'
              }
            ]
          }))
          const verified = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: now
          })
          assert(verified.projected?.unreadState === 'verified', 'expected verified unreadState')
          assert(verified.projected?.unreadTotal === 2, 'expected unreadTotal === 2')

          const ledgerIndex = await inspectLocalCandidateLedger('boss', dir)
          const explicitFallback = await projectCompactInboxOutputDetailed({
            platform: 'boss',
            ledgerIndex,
            mode: 'reconcile',
            rawData: {
              mode: 'reconcile',
              nativeUnreadFallbackReason: 'SOURCE_ROOT_MISSING',
              items: [
                {
                  uid: '701000003',
                  origin: 'recruiterInitiated',
                  unreadCount: null
                }
              ]
            }
          })
          assert(
            explicitFallback.projected.unreadState === 'unverified_fallback',
            'expected unverified_fallback'
          )
          assert(
            Boolean(explicitFallback.projected.unreadWarningZh?.includes('SOURCE_ROOT_MISSING')),
            'unreadWarningZh must surface nativeUnreadFallbackReason'
          )
          return 'live-platform-jobs 原生未读返回 verified(unreadTotal=2)，降级必显式透出 fallback reason'
        })
    )
  )

  // E-501-02: BOSS large account partial_unread preserves verified unread + tsChanged prioritization & bans false green light
  cases.push(
    await runCase(
      'E-501-02',
      'BOSS 大账号 partial_unread 保留已拉未读 + tsChanged 置顶 + 禁假绿灯',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-20T09:30:00Z')
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => now })
          const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => now })
          const cliRunner = makeMockCliRunner(dir, () => ({
            mode: 'reconcile',
            partialUnread: true,
            nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:8',
            items: [
              {
                uid: '702000001',
                name: '已验证未读甲',
                origin: 'candidateInitiated',
                unreadCount: 3,
                lastMsgTime: new Date(now - 60_000).toISOString()
              },
              {
                uid: '702000002',
                name: '时间变更乙',
                origin: 'candidateInitiated',
                unreadCount: null,
                tsChanged: true,
                lastMsgTime: new Date(now - 120_000).toISOString()
              },
              ...Array.from({ length: 30 }, (_, i) => ({
                uid: `7021000${String(i).padStart(2, '0')}`,
                name: `我发起${i}`,
                origin: 'recruiterInitiated',
                unreadCount: null,
                lastMsgTime: new Date(now - (i + 3) * 60_000).toISOString()
              }))
            ]
          }))
          const res = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: now
          })
          assert(res.projected?.unreadState === 'partial_unread', 'expected partial_unread')
          assert(res.projected?.partialUnread === true, 'expected partialUnread flag')
          assert(
            res.projected?.items[0]?.uid === '702000001' && res.projected?.items[1]?.uid === '702000002',
            'verified unread + tsChanged must be pinned at top'
          )
          const snap = tracker.recordEvent('boss', 'default', 'sess-eval2', {
            kind: 'inbox_reconciled',
            pendingAttachments: res.pendingAttachmentsCount,
            pendingReplies: res.pendingRepliesCount,
            unreadState: res.projected?.unreadState,
            unknownUnreadSessions: res.projected?.unknownUnreadSessions,
            pendingHistoryChecks: res.projected?.reconcileSummary?.recommendedHistoryChecks?.length ?? 0,
            backstopCount: res.projected?.reconcileSummary?.backstopCount ?? 0
          })
          assert(!snap.progressBanner.includes('收件已清'), 'partial_unread must NEVER emit 收件已清')
          assert(snap.progressBanner.includes('收件部分核验'), 'expected 收件部分核验 banner')
          return 'partial_unread 100% 保留已拉真实未读与 tsChanged 置顶，横幅输出收件部分核验且严禁收件已清'
        })
    )
  )

  // E-501-03: BOSS blind fallback 50 rec + 30 cand projection floor + anti-false-green-light + top degraded banner
  cases.push(
    await runCase(
      'E-501-03',
      'BOSS 盲态 50 rec + 30 cand 保底配额 + 假绿灯根治 + 顶部降级警示',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-20T09:40:00Z')
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => now })
          const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => now })
          const cliRunner = makeMockCliRunner(dir, () => ({
            mode: 'reconcile',
            unreadState: 'unverified_fallback',
            nativeUnreadFallbackReason: 'UNREAD_PAGE_LIMIT:5',
            items: [
              ...Array.from({ length: 50 }, (_, i) => ({
                uid: `703100${String(i).padStart(3, '0')}`,
                origin: 'recruiterInitiated',
                unreadCount: null,
                lastMsgTime: new Date(now - i * 60_000).toISOString()
              })),
              ...Array.from({ length: 30 }, (_, i) => ({
                uid: `703200${String(i).padStart(3, '0')}`,
                origin: 'candidateInitiated',
                unreadCount: null,
                lastMsgTime: new Date(now - i * 60_000).toISOString()
              }))
            ]
          }))
          const res = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: now
          })
          const candInline = (res.projected?.items ?? []).filter((i) => i.origin === 'candidateInitiated')
          assert(candInline.length >= 3, `expected >=3 candidateInitiated inline, got ${candInline.length}`)
          assert(
            (res.projected?.omittedByOrigin.candidateInitiated ?? 30) < 30,
            'must never drop 100% candidateInitiated'
          )

          const snap = tracker.recordEvent('boss', 'default', 'sess-eval3', {
            kind: 'inbox_reconciled',
            pendingAttachments: 0,
            pendingReplies: 0,
            unreadState: res.projected?.unreadState,
            unknownUnreadSessions: res.projected?.unknownUnreadSessions,
            pendingHistoryChecks: res.projected?.reconcileSummary?.recommendedHistoryChecks?.length ?? 0,
            backstopCount: 0
          })
          assert(snap.progressBanner.includes('收件降级待核'), 'expected 收件降级待核')
          assert(!snap.progressBanner.includes('收件已清'), 'must forbid 收件已清 on unverified_fallback')

          const projectedOut = projectRecruitingInboxOutput(
            { ok: true, data: res.projected as unknown as Record<string, never> },
            { platform: 'boss' }
          ) as { data: Record<string, unknown> }
          const degradedBanner = formatInboxDegradedWarningBanner(projectedOut.data)
          assert(
            Boolean(
              degradedBanner &&
                degradedBanner.includes('【收件降级警示】') &&
                degradedBanner.includes('UNREAD_PAGE_LIMIT:5')
            ),
            'expected top 【收件降级警示】 with fallback reason'
          )
          return `50 rec + 30 cand 内联保底保留 ${candInline.length} 条主动来信，横幅=收件降级待核，顶部置顶【收件降级警示】`
        })
    )
  )

  // E-501-04: BOSS degraded recommendedHistoryChecks bounded (<=5) + cooldown + re-entry on timestamp advance
  cases.push(
    await runCase(
      'E-501-04',
      'BOSS 降级态 recommendedHistoryChecks 有界(<=5) + 冷却防死循环 + 新消息复入队',
      async () =>
        withTempDir(async (dir) => {
          const baseMs = Date.parse('2026-12-20T09:00:00Z')
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => baseMs })
          const buildRaw = (bumpUid?: string, bumpMs?: number) => ({
            mode: 'reconcile',
            unreadState: 'unverified_fallback',
            items: [
              ...Array.from({ length: 8 }, (_, i) => {
                const uid = `7041000${i}`
                const ts = bumpUid === uid && bumpMs ? bumpMs : baseMs - i * 60_000
                return {
                  uid,
                  origin: 'recruiterInitiated',
                  unreadCount: null,
                  tsChanged: bumpUid === uid ? true : undefined,
                  lastMsgTime: new Date(ts).toISOString()
                }
              }),
              ...Array.from({ length: 8 }, (_, i) => {
                const uid = `7042000${i}`
                const ts = bumpUid === uid && bumpMs ? bumpMs : baseMs - i * 60_000
                return {
                  uid,
                  origin: 'candidateInitiated',
                  unreadCount: null,
                  tsChanged: bumpUid === uid ? true : undefined,
                  lastMsgTime: new Date(ts).toISOString()
                }
              })
            ]
          })

          let payload = buildRaw()
          const cliRunner = makeMockCliRunner(dir, () => payload)

          const r1 = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: baseMs + 60_000
          })
          const q1 = r1.projected?.reconcileSummary?.recommendedHistoryChecks ?? []
          assert(q1.length > 0 && q1.length <= 5, `expected 1..5 checks, got ${q1.length}`)
          for (const entry of q1) {
            const matched = r1.allItems.find((i) => i.uid === entry.uid)
            await store.recordHistoryInspection(
              'boss',
              'default',
              entry.uid,
              {
                hasPendingAttachment: false,
                historyInspectedMessagesCount: 2,
                latestMsgTimeMs: matched?.lastMsgTime ? Date.parse(matched.lastMsgTime) : baseMs
              },
              baseMs + 120_000
            )
          }

          const r2 = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: baseMs + 180_000
          })
          const q2Uids = (r2.projected?.reconcileSummary?.recommendedHistoryChecks ?? []).map((x) => x.uid)
          assert(q2Uids.length <= 5, 'q2 must stay <= 5')
          for (const prev of q1) {
            assert(!q2Uids.includes(prev.uid), `cooldown failed for ${prev.uid}`)
          }

          const reopened = q1[0]!.uid
          payload = buildRaw(reopened, baseMs + 600_000)
          const r3 = await runUnifiedInboxReconcile({
            platform: 'boss',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: baseMs + 660_000
          })
          const q3Uids = (r3.projected?.reconcileSummary?.recommendedHistoryChecks ?? []).map((x) => x.uid)
          assert(q3Uids.includes(reopened), 'reopened candidate must immediately re-enter queue')
          return `首轮 ${q1.length} 人 -> 冷却后次轮 0 重复 -> 新消息推进立即复入队(${reopened})`
        })
    )
  )

  // E-501-05: Zhilian 22 system cards + 5 HR request cards + 3 real type:177 cards -> exact 3 pending_download
  cases.push(
    await runCase(
      'E-501-05',
      '智联 22 系统卡 + 5 索件卡 + 3 真实 type:177 混排 -> 精确仅 3 条 pending_download',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-20T10:00:00Z')
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => now })
          const items = [
            ...Array.from({ length: 22 }, (_, i) => ({
              uid: `650100${String(i).padStart(3, '0')}`,
              jobId: 'CC17700123J40',
              unreadCount: 0,
              lastMsgTime: new Date(now - i * 60_000).toISOString(),
              lastSentence: {
                senderId: `650100${String(i).padStart(3, '0')}`,
                type: 'custom',
                content: JSON.stringify({
                  type: 169,
                  content: { title: '当前沟通' },
                  fallbackText: { receiverText: '当前沟通职位：工艺测试岗' }
                })
              }
            })),
            ...Array.from({ length: 5 }, (_, i) => ({
              uid: `650200${String(i).padStart(3, '0')}`,
              jobId: 'CC17700123J40',
              unreadCount: 0,
              lastMsgTime: new Date(now - (i + 30) * 60_000).toISOString(),
              lastSentence: {
                senderId: '114500001',
                type: 'custom',
                content: JSON.stringify({
                  type: 11,
                  content: { title: '请求附件简历' }
                })
              }
            })),
            ...Array.from({ length: 3 }, (_, i) => ({
              uid: `650300${String(i).padStart(3, '0')}`,
              jobId: 'CC17700123J40',
              unreadCount: 1,
              lastMsgTime: new Date(now - i * 10_000).toISOString(),
              lastSentence: {
                senderId: `650300${String(i).padStart(3, '0')}`,
                type: 'custom',
                content: JSON.stringify({
                  type: 177,
                  content: { attachmentName: `真实简历${i + 1}.pdf`, attachmentId: `99000177${i}` }
                })
              }
            }))
          ]
          const cliRunner = makeMockCliRunner(dir, () => ({
            identity: { userId: '114500001' },
            items
          }))

          const res = await runUnifiedInboxReconcile({
            platform: 'zhilian',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            nowMs: now
          })
          const pending = (await store.listThreadsForSlot('zhilian', 'default')).filter(
            (t) => t.attachmentState === 'pending_download' || t.attachmentState === 'pending_accept'
          )
          assert(
            res.pendingAttachmentsCount === 3 && pending.length === 3,
            `expected exact 3 pending_download, got ${res.pendingAttachmentsCount}/${pending.length}`
          )
          assert(
            pending.map((p) => p.uid).sort().join(',') === '650300000,650300001,650300002',
            'only the 3 real type:177 threads should be pending_download'
          )
          return '30 条混排精准拦截 22 系统卡 + 5 索件卡 + 裸 177 编码，精确保留 3 条真实 type:177 附件'
        })
    )
  )

  // E-501-06: Heal 53 legacy poisoned pending_download records via history & monotonic anti-re-poisoning
  cases.push(
    await runCase(
      'E-501-06',
      '智联存量 53 条脏 pending_download(含旧 card) 经 history 全量自愈 + 次轮防复毒',
      async () =>
        withTempDir(async (dir) => {
          const now = Date.parse('2026-12-20T10:30:00Z')
          const legacyTs = now - 5 * 3_600_000
          const store = new InboxReconcileStore({ workbenchDir: dir, now: () => now })
          await store.recordObservedThreads(
            'zhilian',
            'default',
            Array.from({ length: 53 }, (_, i) => ({
              uid: `66000${String(i).padStart(4, '0')}`,
              jobId: 'CC0001',
              jobTitle: 'CNC技工',
              lastMsgTimeMs: legacyTs,
              hasExplicitAttachmentCard: true,
              lastSenderType: 'CANDIDATE'
            })),
            legacyTs
          )
          const listPending = async () =>
            (await store.listThreadsForSlot('zhilian', 'default')).filter(
              (t) => t.attachmentState === 'pending_download' || t.attachmentState === 'pending_accept'
            )
          assert((await listPending()).length === 53, 'seed 53 failed')

          for (let i = 0; i < 53; i += 1) {
            const uid = `66000${String(i).padStart(4, '0')}`
            const rawHistory = {
              identity: { userId: '114500001' },
              complete: true,
              historyComplete: true,
              messages: [
                {
                  id: `m-${i}`,
                  senderId: uid,
                  sendTime: legacyTs,
                  msgType: 'custom',
                  content: JSON.stringify({
                    type: 169,
                    content: { title: '当前沟通' },
                    fallbackText: { receiverText: '当前沟通职位：CNC技工' }
                  })
                }
              ]
            }
            const ownUid = extractPlatformOwnUserId(rawHistory) ?? 'default'
            const summary = analyzeHistoryMessagesForReconcile('zhilian', rawHistory, ownUid)
            await store.recordHistoryInspection('zhilian', 'default', uid, summary, now)
          }

          assert(
            (await listPending()).length === 0,
            'all 53 legacy records must heal to none'
          )

          const cliRunner = makeMockCliRunner(dir, () => ({
            identity: { userId: '114500001' },
            items: Array.from({ length: 53 }, (_, i) => ({
              uid: `66000${String(i).padStart(4, '0')}`,
              jobId: 'CC0001',
              jobTitle: 'CNC技工',
              unreadCount: 0,
              hasAttachmentCard: true, // simulate stale/noisy inbox flag at same timestamp
              lastMsgTime: new Date(legacyTs).toISOString()
            }))
          }))
          const nextRound = await runUnifiedInboxReconcile({
            platform: 'zhilian',
            accountId: 'default',
            workspaceDir: dir,
            cliRunner,
            reconcileStore: store,
            mode: 'reconcile',
            targetJobIds: ['CC9999'],
            nowMs: now + 60_000
          })
          assert(nextRound.pendingAttachmentsCount === 0, 'must not re-poison healed records')
          assert(
            !nextRound.projected?.crossJobBacklogNotice?.hasNotice,
            'crossJobBacklogNotice must be clear after healing'
          )
          return '53 条旧 card 脏态经 history 全量自愈归零，次轮同时间戳 0 复毒且跨岗积压误报归零'
        })
    )
  )

  // E-501-07: Pillar 4 multi-account boss:slot-2 & zhilian:slot-2 download path isolation
  cases.push(
    await runCase(
      'E-501-07',
      'Pillar 4 多账号 boss:slot-2 & zhilian:slot-2 recruit_channel_download 路径隔离',
      async () =>
        withTempDir(async (dir) => {
          const hrWorkspace = path.join(dir, 'hr-root')
          const bossSlot2Ws = path.join(hrWorkspace, 'accounts', 'boss', 'slot-2')
          const zlSlot2Ws = path.join(hrWorkspace, 'accounts', 'zhilian', 'slot-2')
          await fs.mkdir(bossSlot2Ws, { recursive: true })
          await fs.mkdir(zlSlot2Ws, { recursive: true })

          const recordedArgs: string[][] = []
          const executor: CommandExecutor = async ({ args }) => {
            recordedArgs.push([...args])
            if (args.includes('--download-out')) {
              const out = args[args.indexOf('--download-out') + 1] ?? ''
              if (!out.startsWith(bossSlot2Ws)) {
                return {
                  exitCode: 4,
                  stdout: JSON.stringify({
                    ok: false,
                    error: { code: 'LEDGER_REPLAY_REQUIRED', message: 'out outside slot workspace' }
                  }),
                  stderr: ''
                }
              }
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }

          const runner = new NodeCliRunner({
            recruitingSkillsPath: '/tmp/mock-skills',
            hrWorkspace,
            executor
          })

          const bossSlot2: ResolvedChannelAccountSlot = {
            platform: 'boss',
            accountId: 'slot-2',
            slotKey: 'boss:slot-2',
            label: 'BOSS副号',
            isDefault: false,
            createdAt: '2026-12-20T00:00:00Z',
            partition: 'persist:boss-slot-2',
            workspaceDir: bossSlot2Ws,
            sessionPath: path.join(dir, 'boss-slot2-session.json')
          }
          const zlSlot2: ResolvedChannelAccountSlot = {
            platform: 'zhilian',
            accountId: 'slot-2',
            slotKey: 'zhilian:slot-2',
            label: '智联副号',
            isDefault: false,
            createdAt: '2026-12-20T00:00:00Z',
            partition: 'persist:zhilian-slot-2',
            workspaceDir: zlSlot2Ws,
            sessionPath: path.join(dir, 'zl-slot2-session.json')
          }

          const bossRes = await runner.runWithAccountSlot(bossSlot2, () =>
            runner.channelDownload('boss', {
              uid: '790001234',
              execute: true,
              skipAutoMarkRead: true
            })
          )
          assert(bossRes.ok, `boss:slot-2 download must pass ledger path check: ${bossRes.errorCode}`)

          const zlRes = await runner.runWithAccountSlot(zlSlot2, () =>
            runner.channelDownload('zhilian', {
              uid: '690001234',
              input: { attachmentIdText: 'att-slot2-eval', sourceEvidence: '/tmp/ev.json' },
              skipAutoMarkRead: true
            })
          )
          assert(zlRes.ok, 'zhilian:slot-2 download must succeed')
          const zlCall = recordedArgs.find((a) => a.includes('--out') && !a.includes('--download-out'))
          const zlOut = zlCall ? zlCall[zlCall.indexOf('--out') + 1] ?? '' : ''
          assert(
            zlOut.startsWith(path.join(zlSlot2Ws, '招聘档案', 'zhilian', '附件简历', '_dsh')),
            `zhilian:slot-2 out escaped slot workspace: ${zlOut}`
          )
          return 'boss:slot-2 & zhilian:slot-2 下载路径 100% 落入各自槽位工作区，0 次 LEDGER_REPLAY_REQUIRED'
        })
    )
  )

  // E-501-08: Redlines & zero-drift total guard (59/59 tools, @xs 59/59, minimal Skill updates, SOP V3)
  cases.push(
    await runCase(
      'E-501-08',
      '红线与零漂移守卫（59/59 工具、@xs 59/59、Skill 极简收口、SOP V3 合规）',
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
            assert(specs.length === 59, `expected 59 tool specs, got ${specs.length}`)
            assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 tool names, got ${ALL_RECRUITING_TOOL_NAMES.length}`)

            const specNames = new Set(specs.map((s) => s.name))
            const missingInSpecs = ALL_RECRUITING_TOOL_NAMES.filter((name) => !specNames.has(name))
            assert(
              missingInSpecs.length === 0,
              `@xs tools.deny (ALL_RECRUITING_TOOL_NAMES) must match 59/59 native tools, missing=${missingInSpecs.join(',')}`
            )
            let xsBlocked = false
            try {
              await host.toolRegistry.invokeTool(
                'recruit_channel_inbox',
                { platform: 'boss', mode: 'reconcile' },
                { callerBotHandle: 'xs' }
              )
            } catch {
              xsBlocked = true
            }
            assert(xsBlocked, '@xs caller must be hard-blocked from recruiting tools')

            const bossSkill = await fs.readFile(
              path.join(REPO_ROOT, 'presets', 'skills', 'boss-cli-manual', 'SKILL.md'),
              'utf8'
            )
            const zlSkill = await fs.readFile(
              path.join(REPO_ROOT, 'presets', 'skills', 'zhilian-cli-manual', 'SKILL.md'),
              'utf8'
            )
            assert(bossSkill.includes('recommendedHistoryChecks'), 'boss skill missing recommendedHistoryChecks')
            assert(zlSkill.includes('当前沟通职位'), 'zhilian skill missing 当前沟通职位 guard')
            assert(
              RECRUITING_SCHEDULED_ROUND_SOP_V3.includes('recommendedHistoryChecks') &&
                RECRUITING_SCHEDULED_ROUND_SOP_V3.split('\n').length <= 10,
              'SOP V3 violated line/content invariant'
            )
            return '59/59 工具 & @xs 59/59 守恒，BOSS/智联 Skill 极简同步，SOP V3 合规'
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
    suite: '@ciqtek/dsh-plugin-recruiting Item #501 Golden Eval (E-501-01..08)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}

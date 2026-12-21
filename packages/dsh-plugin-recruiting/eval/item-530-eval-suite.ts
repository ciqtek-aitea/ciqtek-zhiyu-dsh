import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { shouldAcceptSlotStatus } from '../src/client/lib/bots-panel-bridge.js'
import {
  buildRecruitingDshToolSpecs,
  evaluateScheduledBriefingMessageGuard,
  projectRecruitingHistoryOutput,
  projectRecruitingSourcingOutput
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { AccountBotService } from '../src/host/services/account-bot-service.js'
import {
  computeBossChatMqttProtocolHash,
  ensureBossChatCoexistenceReceiptForSlot,
  VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST
} from '../src/host/services/boss-coexistence-receipt.js'
import {
  ChannelSessionCoordinator,
  inspectPlatformStopFile,
  resolvePlatformStopPaths,
  type ChannelProtocolClient
} from '../src/host/services/channel-coordinator.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import {
  inspectLocalCandidateLedger,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import { analyzeHistoryMessagesForReconcile } from '../src/host/services/inbox-reconciler.js'
import {
  classifyPlatformSignal,
  NodeCliRunner,
  normalizeZhilianChannelInput,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { resolveRoleToolProfile } from '../src/host/services/role-tool-profile.js'
import { RoundHygieneSupervisor } from '../src/host/services/round-hygiene-supervisor.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { evaluateBossPendingResumeAccept } from '../src/shared/boss-pending-resume-accept.js'
import type {
  BrowserSessionSnapshot,
  ChannelSessionStatus,
  ResolvedChannelAccountSlot
} from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const BUNDLED_SKILLS_ROOT = path.join(PLUGIN_ROOT, 'vendor', 'recruiting-skills')

export type Item530EvalId =
  | 'E-530-01'
  | 'E-530-02'
  | 'E-530-03'
  | 'E-530-04'
  | 'E-530-05'
  | 'E-530-06'
  | 'E-530-07'
  | 'E-530-08'
  | 'E-530-09'
  | 'E-530-10'
  | 'E-530-11'
  | 'E-530-12'

export interface Item530EvalCaseResult {
  id: Item530EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item530ByteSavingsMetrics {
  recommend172Pages: {
    legacyDoubleCopyBytes: number
    singleCopyNoCacheBytes: number
    sessionCachedBytes: number
    savedVsDoubleBytes: number
    savedVsSingleBytes: number
    reductionVsDoublePct: number
  }
  jobPromptSingleQuery: {
    full12JobsBytes: number
    singleJobBytes: number
    savedBytes: number
    reductionPct: number
  }
  calibrationSingleQuery: {
    legacyDuplicatedBytes: number
    slimSingleBytes: number
    savedBytes: number
    reductionPct: number
  }
  roleToolPruning: {
    all59RecruitingToolsBytes: number
    bossRecruitingPrunedCount: number
    bossVisibleRecruitingToolsBytes: number
    bossRecruitingSavedBytes: number
    zhilianRecruitingPrunedCount: number
    zhilianVisibleRecruitingToolsBytes: number
    zhilianRecruitingSavedBytes: number
    liepinCompatPreservedCount: number
    xsDeniedCount: number
  }
}

export interface Item530GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item530EvalCaseResult[]
  byteSavingsMetrics?: Item530ByteSavingsMetrics
}

class EvalToolArgsError extends Error {
  readonly violations: readonly string[]
  constructor(violations: readonly string[]) {
    super(violations.join('; '))
    this.violations = violations
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

function makeOpaqueToken(seed: string, length: number): string {
  const base = `sec_${seed}_`
  let out = base
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'
  let idx = 0
  while (out.length < length) {
    out += alphabet[(idx * 7 + seed.length * 13) % alphabet.length]
    idx += 1
  }
  return out.slice(0, length)
}

async function runCase(
  id: Item530EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item530EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-530-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function makeBossSnapshot(): BrowserSessionSnapshot {
  return {
    cookies: [{ name: 'wt2', value: 'tok-boss-eval', domain: '.zhipin.com', path: '/' }],
    userAgent: 'Mozilla/5.0 Synthetic',
    url: 'https://www.zhipin.com/web/chat/index'
  }
}

function makeZhilianSnapshot(): BrowserSessionSnapshot {
  return {
    cookies: [
      { name: 'at', value: 'tok-zl-at-eval', domain: '.zhaopin.com', path: '/' },
      { name: 'rt', value: 'tok-zl-rt-eval', domain: '.zhaopin.com', path: '/' }
    ],
    userAgent: 'Mozilla/5.0 Synthetic',
    url: 'https://rd6.zhaopin.com/app/index'
  }
}

export async function runItem530GoldenEvalSuite(): Promise<Item530GoldenEvalReport> {
  const cases: Item530EvalCaseResult[] = []
  let metricsRecommend: Item530ByteSavingsMetrics['recommend172Pages'] | null = null
  let metricsJobPrompt: Item530ByteSavingsMetrics['jobPromptSingleQuery'] | null = null
  let metricsCalibration: Item530ByteSavingsMetrics['calibrationSingleQuery'] | null = null
  let metricsRoleTools: Item530ByteSavingsMetrics['roleToolPruning'] | null = null

  // =========================================================================
  // E-530-01: Pillar 1 · 5 scheduled deliveries in same session (<25m gap)
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-01',
      '支柱 1 · 回放 b35e1ac4 同会话 5 轮定时投递（21m31s/22m21s 间隔），独立计时 0 提前误报预算满',
      async () =>
        withTempDir(async (dir) => {
          let clock = 1_797_600_000_000
          const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => clock })
          const sessionId = 'sched-session-b35e1ac4'
          const offsetsMs = [
            0,
            21 * 60_000 + 31_000,
            43 * 60_000 + 52_000,
            65 * 60_000 + 23_000,
            87 * 60_000 + 44_000
          ]
          const roundIds = new Set<string>()
          for (let i = 0; i < offsetsMs.length; i += 1) {
            const tStart = 1_797_600_000_000 + offsetsMs[i]!
            clock = tStart
            const deliveryId = `eval-del-${i + 1}`
            tracker.beginTurnDelivery(sessionId, deliveryId, tStart)
            clock = tStart + 175_000
            const snap = tracker.recordEvent(
              'boss',
              'default',
              sessionId,
              { kind: 'inbox_reconciled', pendingAttachments: 0, pendingReplies: 0 },
              { deliveryId, deliveryStartedAtMs: tStart }
            )
            roundIds.add(snap.roundId)
            assert(snap.elapsedMinutes < 5, `Round ${i + 1} elapsed=${snap.elapsedMinutes}m exceeded 5m`)
            assert(!snap.targetMet, `Round ${i + 1} prematurely satisfied time budget`)
            assert(!snap.progressBanner.includes('预算已满'), `Round ${i + 1} showed premature budget full banner`)
            tracker.endTurnDelivery(sessionId)
            assert(tracker.getActiveDeliveryForSession(sessionId) === null, 'Delivery must settle on turn end/abort')
          }
          assert(roundIds.size === 5, `Expected 5 distinct roundIds, got ${roundIds.size}`)
          return '5/5 deliveries isolated (each ~2.9m at +175s, 0 premature 20m budget triggers)'
        })
    )
  )

  // =========================================================================
  // E-530-02: Pillar 1 · Triple-ledger conservation (147 cards) + sort streamKey
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-02',
      '支柱 1 · 147 张卡片三账守恒（fresh === visible + unshown）+ 搜索流键含 sort 隔离 + 游标兼容',
      async () =>
        withTempDir(async (dir) => {
          const rawItems = Array.from({ length: 147 }, (_, i) => ({
            uid: String(91000001 + i),
            securityId: makeOpaqueToken(`e02_${i}`, 96),
            name: `候选人${i + 1}`,
            school: '中国科学技术大学',
            degree: i % 2 === 0 ? '博士' : '硕士',
            workYears: `${3 + (i % 5)}年`,
            company: `仪器科技${i + 1}`,
            position: '精密仪器研发工程师',
            summary: '超导量子磁力仪与低温测控硬件开发经验'.repeat(4)
          }))
          const compact = await projectCompactSourcingOutput({
            platform: 'boss',
            mode: 'recommend',
            rawData: {
              platform: 'boss',
              jobId: 'job-e02',
              items: rawItems,
              cursor: { currentPage: 3, highWaterPage: 30, nextPage: 4, hasMore: true, lastPage: 30 }
            },
            workspaceDir: dir,
            ledgerIndex: await inspectLocalCandidateLedger('boss', dir),
            jobId: 'job-e02'
          })
          assert(compact.totalReturned === 147, `Expected totalReturned=147, got ${compact.totalReturned}`)
          assert(compact.freshCount === 147, `Expected freshCount=147, got ${compact.freshCount}`)
          assert(
            compact.freshCount === compact.visibleCount + compact.unshownFreshCount,
            'Triple-ledger conservation violated'
          )
          assert(
            compact.pendingEvaluationSummary?.unshownFreshCount === compact.unshownFreshCount,
            'pendingEvaluationSummary.unshownFreshCount mismatch'
          )
          const compactBytes = Buffer.byteLength(JSON.stringify(compact), 'utf8')
          assert(compactBytes <= 8_192, `Compact payload ${compactBytes}B exceeded 8192B budget`)

          const wire = projectRecruitingSourcingOutput(
            { ok: true, exitCode: 0, category: 'success', durationMs: 5, data: compact as never },
            { platform: 'boss' }
          ) as { data: Record<string, unknown> }
          assert(wire.data.freshCount === 147, 'Wire projection must not overwrite freshCount')
          assert(wire.data.freshCards === undefined, 'Wire projection must strip duplicate freshCards')
          assert(
            (wire.data.cursor as Record<string, unknown> | undefined)?.nextPage === 4,
            'Cursor high-water compatibility metadata must be preserved'
          )

          // Verify sort stream isolation on search
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills'),
            cliExecutor: async ({ args }) => {
              if (args.includes('whoami') || args.includes('doctor')) {
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { userId: 'zl_e02' } }), stderr: '' }
              }
              const idx = args.indexOf('--input')
              const payload =
                idx >= 0 ? (JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>) : {}
              const sort = String((payload.filters as Record<string, unknown> | undefined)?.sort ?? '')
              if (sort === 'RELEVANCE') {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({ ok: true, data: { items: [], hasMore: false, exhausted: true, hardExhausted: true } }),
                  stderr: ''
                }
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: { items: [{ userMasterId: '99220011', resumeNumber: 'RN_E02_1', name: '李*' }], hasMore: true }
                }),
                stderr: ''
              }
            }
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
            const s1 = (await host.toolRegistry.invokeTool(
              'recruit_channel_search',
              { platform: 'zhilian', jobId: 'CC02', keyword: '磁力仪', input: { filters: { sort: '匹配优先' } } },
              { sessionId: 'eval-e02-sort', deliveryId: 'del-e02', deliveryStartedAtMs: Date.now() }
            )) as { ok: boolean; data: { roundProgress: { streamsExhausted: number; totalStreamsObserved: number; allStreamsExhausted: boolean } } }
            const s2 = (await host.toolRegistry.invokeTool(
              'recruit_channel_search',
              { platform: 'zhilian', jobId: 'CC02', keyword: '磁力仪', input: { filters: { sort: '综合排序' } } },
              { sessionId: 'eval-e02-sort', deliveryId: 'del-e02', deliveryStartedAtMs: Date.now() }
            )) as { ok: boolean; data: { roundProgress: { streamsExhausted: number; totalStreamsObserved: number; allStreamsExhausted: boolean } } }
            assert(
              s1.ok &&
                s1.data.roundProgress.streamsExhausted === 1 &&
                s1.data.roundProgress.allStreamsExhausted === false,
              '匹配优先 stream should exhaust while keeping allStreamsExhausted=false until complementary 综合排序 is covered'
            )
            assert(
              s2.ok && s2.data.roundProgress.totalStreamsObserved === 2 && s2.data.roundProgress.allStreamsExhausted === false,
              '综合排序 stream must stay active and distinct from 匹配优先'
            )
          } finally {
            host.dispose()
          }

          return `147 fresh = ${compact.visibleCount} visible + ${compact.unshownFreshCount} unshown (${compactBytes}B <= 8192B); sort streams isolated (2 streams)`
        })
    )
  )

  // =========================================================================
  // E-530-03: Pillar 2 · BOSS 10 empty/dirty resume replays + 3 valid resumes
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-03',
      '支柱 2 · BOSS 10 次空正文/脏令牌回放（5 幻觉 + 5 纯数字）100% 纠偏或拦截 + 3 次有效零误杀',
      async () =>
        withTempDir(async (dir) => {
          const sec224 = makeOpaqueToken('xu_224', 224)
          const sec748 = makeOpaqueToken('chen_748', 748)
          const sec755 = makeOpaqueToken('wang_755', 755)
          const readTokens: string[] = []
          let outboundCalls = 0

          const runner = new NodeCliRunner({
            recruitingSkillsPath: path.join(dir, 'skills'),
            hrWorkspace: dir,
            executor: async ({ args }) => {
              if (args.includes('recommend')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      items: [
                        { uid: '60010001', geekId: '60010001', securityId: sec224, encryptJobId: 'j1', name: '徐*' },
                        { uid: '60010002', geekId: '60010002', securityId: sec748, encryptJobId: 'j1', name: '陈*' },
                        { uid: '60010003', geekId: '60010003', securityId: sec755, encryptJobId: 'j1', name: '王*' }
                      ]
                    }
                  }),
                  stderr: ''
                }
              }
              if (args.includes('request-attachment') || args.includes('accept-attachment')) {
                outboundCalls += 1
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
              }
              const idx = args.indexOf('--input')
              const payload = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as {
                candidate?: { securityId?: string; uid?: string }
              }
              const token = String(payload.candidate?.securityId ?? '')
              readTokens.push(token)
              if (token === 'FORCE_EMPTY_PARTIAL') {
                return {
                  exitCode: 2,
                  stdout: JSON.stringify({ ok: false, status: 'partial', data: { resume: null, resumeText: '' } }),
                  stderr: ''
                }
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    resume: { geekBaseInfo: { userId: payload.candidate?.uid ?? '60010001', name: '徐*' } },
                    resumeText: '完整在线简历正文：10年低温超导研发经验'
                  }
                }),
                stderr: ''
              }
            }
          })

          await runner.channelRecommend('boss', { jobId: 'j1' })

          // 5 mutated opaque tokens on read -> 5/5 auto-corrected to cached authoritative token
          const mutations = [
            { uid: '60010001', dirty: `${sec224}EXTRA1`, expected: sec224 },
            { uid: '60010002', dirty: `${sec748}${sec748.slice(0, 785)}`, expected: sec748 },
            { uid: '60010003', dirty: `${sec755}Z`, expected: sec755 },
            { uid: undefined, dirty: `${sec224.slice(0, 120)}TAIL_MUT`, expected: sec224 },
            { uid: '60010001', dirty: sec224.slice(0, 180), expected: sec224 }
          ]
          for (const m of mutations) {
            const res = await runner.channelResume('boss', {
              input: { candidate: { ...(m.uid ? { uid: m.uid } : {}), securityId: m.dirty, encryptJobId: 'j1' } }
            })
            assert(res.ok, 'Read-only resume should succeed after authoritative cache correction')
            assert(readTokens.at(-1) === m.expected, 'Expected authoritative cached securityId on read')
          }

          // Outbound write conflict (224 vs 230) -> blocked with 0 CLI calls
          const blockedWrite = await runner.channelRequestAttachment('boss', {
            execute: true,
            requestId: 'eval-530-conflict',
            input: { uid: '60010001', securityId: `${sec224}EXTRA1` }
          })
          assert(!blockedWrite.ok && blockedWrite.errorCode === 'BOSS_SECURITY_ID_CONFLICT', 'Outbound conflict must block')
          assert(outboundCalls === 0, 'Outbound conflict must execute 0 CLI calls')

          // 5 bare 8-9 digit uncached numeric UIDs -> 5/5 blocked with BOSS_SECURITY_ID_MISSING
          for (const bareUid of ['64289105', '642891053', '78123456', '781234567', '891234567']) {
            const res = await runner.channelResume('boss', {
              input: { candidate: { securityId: bareUid } }
            })
            assert(!res.ok && res.errorCode === 'BOSS_SECURITY_ID_MISSING', `Bare numeric ${bareUid} must block`)
          }

          // Empty partial exitCode=2 single resume -> NEVER ok:true and NEVER prints 【在线简历已读取】
          const emptyRes = await runner.channelResume('boss', {
            input: { candidate: { securityId: 'FORCE_EMPTY_PARTIAL' } }
          })
          assert(!emptyRes.ok, 'Empty exitCode=2 single resume must NEVER be ok=true')
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills')
          })
          try {
            const resumeSpec = buildRecruitingDshToolSpecs(host, EvalToolArgsError).find(
              (s) => s.name === 'recruit_channel_resume'
            )!
            const emptyRender = resumeSpec.output.render({ platform: 'boss' }, emptyRes as never)[0]!.text
            assert(!emptyRender.includes('【在线简历已读取'), 'Empty resume must NEVER render 已读取')

            // Also verify empty ok:true defensive guard
            const emptyOkRender = resumeSpec.output.render(
              { platform: 'boss', execute: true },
              {
                ok: true,
                exitCode: 0,
                category: 'success',
                durationMs: 12,
                data: { platform: 'boss', uid: '5001', resume: null, decryptError: 'INVALID_SECURITY_ID' }
              } as never
            )[0]!.text
            assert(!emptyOkRender.includes('【在线简历已读取'), 'Null resume body must NEVER render 已读取')
            assert(emptyOkRender.includes('严禁按成功研判'), 'Empty ok:true resume must emit explicit warning')

            // 3 valid resumes -> 3/3 ok + 【在线简历已读取
            for (const valid of [
              { uid: '60010001', sec: sec224 },
              { uid: '60010002', sec: sec748 },
              { uid: '60010003', sec: sec755 }
            ]) {
              const okRes = await runner.channelResume('boss', {
                input: { candidate: { uid: valid.uid, securityId: valid.sec, encryptJobId: 'j1' } }
              })
              assert(okRes.ok, 'Valid cached resume must succeed')
              const okRender = resumeSpec.output.render({ platform: 'boss' }, okRes as never)[0]!.text
              assert(okRender.includes('【在线简历已读取'), `Valid resume should render 已读取, got: ${okRender.slice(0, 120)}`)
            }
          } finally {
            host.dispose()
          }

          return '5/5 mutated tokens auto-corrected on read; outbound 224vs230 blocked (0 calls); 5/5 bare numeric blocked; empty partial=fail; 3/3 valid pass'
        })
    )
  )

  // =========================================================================
  // E-530-04: Pillar 2 · Zhilian 3-identity isolation & IM PDF export guard
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-04',
      '支柱 2 · 智联 3 次下载标已读保留 9 位聊天 UID + 2 次 IM 导出优先 32 位加密简历号 + 45s 软超时防重',
      async () =>
        withTempDir(async (dir) => {
          const pdfPath = path.join(dir, 'att.pdf')
          await fs.writeFile(pdfPath, '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8')
          const markReadUids: string[] = []
          const exportedRuns: Array<{ resumeNumber: string; enterScene: string }> = []

          const dlSamples = [
            { chatUid: '642891053', archiveKey: '4d632182aabbccdd1122334455667788', name: '陈*' },
            { chatUid: '642891054', archiveKey: '5e743293bbccddee2233445566778899', name: '赵*' },
            { chatUid: '642891055', archiveKey: '6f854304ccddeeff3344556677889900', name: '周*' }
          ]
          const imSamples = [
            { uid: '1238019271', rn32: 'kxvQ9a8b7c6d5e4f3g2h1j0k9l8m7n6p', name: '潘*' },
            { uid: '1238019272', rn32: 'kxvQ1z2y3x4w5v6u7t8s9r0q1p2o3n4m', name: '唐*' }
          ]

          const executor: CommandExecutor = async ({ args }) => {
            if (args.includes('whoami') || args.includes('doctor')) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountId: 'zl_e04', userId: 'zl_e04' } }), stderr: '' }
            }
            const inputIdx = args.indexOf('--input')
            const outIdx = args.indexOf('--out')
            const payload =
              inputIdx >= 0 ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<string, unknown>) : {}
            if (args.includes('conversations')) {
              const conv = {
                conversations: [
                  ...dlSamples.map((s) => ({
                    uid: s.chatUid,
                    userId: s.chatUid,
                    resumeNumber: s.archiveKey,
                    jobNumber: 'CC400',
                    unreadCount: 1,
                    name: s.name
                  })),
                  ...imSamples.map((s) => ({
                    uid: s.uid,
                    userId: s.uid,
                    resumeNumber: s.rn32,
                    jobNumber: 'CC401',
                    resumeLanguage: '1',
                    name: s.name
                  }))
                ]
              }
              if (outIdx >= 0) {
                await fs.mkdir(path.dirname(args[outIdx + 1]!), { recursive: true })
                await fs.writeFile(args[outIdx + 1]!, JSON.stringify(conv), 'utf8')
              }
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: conv }), stderr: '' }
            }
            if (args.includes('download')) {
              const hit = dlSamples.find((s) => s.chatUid === String(payload.uid ?? '')) ?? dlSamples[0]!
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: { filePath: pdfPath, savedPath: pdfPath, filename: `${hit.chatUid}.pdf`, uid: hit.archiveKey }
                }),
                stderr: ''
              }
            }
            if (args.includes('mark-read')) {
              if (inputIdx >= 0) markReadUids.push(String(payload.uid ?? payload.userId ?? ''))
              if (outIdx >= 0) {
                await fs.mkdir(path.dirname(args[outIdx + 1]!), { recursive: true })
                await fs.writeFile(args[outIdx + 1]!, JSON.stringify({ plan: true }), 'utf8')
              }
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { marked: true } }), stderr: '' }
            }
            if (args.includes('resume')) {
              const flagVal = (f: string): string => {
                const i = args.indexOf(f)
                return i >= 0 ? (args[i + 1] ?? '') : ''
              }
              const candObj = (payload.candidate as Record<string, unknown> | undefined) ?? {}
              const targetRn =
                flagVal('--resume-number') || String(payload.resumeNumber ?? candObj.resumeNumber ?? '')
              const targetUid =
                flagVal('--uid') || String(payload.uid ?? candObj.uid ?? '')
              const dlHit = dlSamples.find((s) => s.archiveKey === targetRn || s.chatUid === targetUid)
              if (dlHit) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: {
                      request: { body: { resumeNumber: dlHit.archiveKey, jobNumber: 'CC400', resumeLanguage: '1' } },
                      response: { data: { user: { userId: dlHit.chatUid, name: dlHit.name }, resume: { resumeNumber: dlHit.archiveKey, language: '1' } } },
                      resumeText: '已下载附件候选人在线履历'
                    }
                  }),
                  stderr: ''
                }
              }
              const hit = imSamples.find((s) => s.rn32 === targetRn || s.uid === targetUid) ?? imSamples[0]!
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    request: { body: { resumeNumber: hit.rn32, jobNumber: 'CC401', resumeLanguage: '1' } },
                    response: { data: { user: { userId: hit.uid, name: hit.name }, resume: { resumeNumber: hit.rn32, language: '1' } } },
                    resumeText: '光学与量子精密仪器研发履历'
                  }
                }),
                stderr: ''
              }
            }
            if (args.includes('export-online-resume')) {
              const flagVal = (f: string): string => {
                const i = args.indexOf(f)
                return i >= 0 ? (args[i + 1] ?? '') : ''
              }
              exportedRuns.push({
                resumeNumber: flagVal('--resume-number'),
                enterScene: flagVal('--enter-scene')
              })
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, data: { savedPath: pdfPath, filename: 'online.pdf', format: 'pdf' } }),
                stderr: ''
              }
            }
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }

          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills'),
            autoMarkRead: true,
            cliExecutor: executor
          })
          try {
            await host.coordinator.syncFromBrowserSnapshot('zhilian', makeZhilianSnapshot(), 'default')
            await host.cliRunner.channelConversations('zhilian', {})

            // 3 download + autoMarkRead samples
            for (const s of dlSamples) {
              await host.talentPoolStore.archiveOriginalResumeFromPayload(
                { resumeNumber: s.archiveKey, name: s.name, resumeText: '研发工程师' },
                { platform: 'zhilian', uid: s.archiveKey, candidateRef: s.archiveKey, jobId: 'CC400' }
              )
              const dl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
                platform: 'zhilian',
                uid: s.chatUid,
                candidateRef: s.archiveKey,
                execute: true,
                input: { uid: s.chatUid, attachmentIdText: `att_${s.chatUid}` }
              })) as { ok: boolean }
              assert(dl.ok, `Download failed for ${s.chatUid}`)
            }
            assert(
              JSON.stringify(markReadUids) === JSON.stringify(dlSamples.map((s) => s.chatUid)),
              `Expected numeric markReadUids, got ${JSON.stringify(markReadUids)}`
            )

            // 2 IM online-resume PDF exports (bare 10-digit candidateRef -> 32-char origReqBody.resumeNumber + IM_SESSION)
            exportedRuns.length = 0
            for (const s of imSamples) {
              const r = (await host.toolRegistry.invokeTool('recruit_channel_resume', {
                platform: 'zhilian',
                jobId: 'CC401',
                candidateRef: s.uid,
                input: { uid: s.uid, context: 'im', sourcingChannel: 'im' }
              })) as { ok: boolean }
              assert(r.ok, `IM resume failed for ${s.uid}`)
            }
            const imExports = exportedRuns.filter((e) => imSamples.some((s) => s.rn32 === e.resumeNumber))
            assert(imExports.length === 2, `Expected 2 IM PDF exports, got ${imExports.length}`)
            assert(
              imExports.every((e) => e.enterScene === 'IM_SESSION' && !/^\d+$/.test(e.resumeNumber)),
              `Invalid IM export params: ${JSON.stringify(imExports)}`
            )
          } finally {
            host.dispose()
          }

          return '3/3 download autoMarkRead preserved 9-digit chat UID; 2/2 IM exports resolved 32-char resumeNumber with IM_SESSION'
        })
    )
  )

  // =========================================================================
  // E-530-05: Pillar 3 · BOSS WeChat/contact dialogs zero false accept + auto-heal
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-05',
      '支柱 3 · BOSS 微信/联系方式弹窗（甲/乙/丙）0 误判 + 历史 pending_accept 自愈 + 2 真卡放行 + 不完整历史零误删',
      async () =>
        withTempDir(async (dir) => {
          const falseDialogs = [
            {
              uid: '7101',
              msg: {
                time: '2026-12-20 10:01',
                from: { uid: '7101', name: '甲' },
                body: { dialog: { type: 1, text: '对方请求和您交换微信，是否同意？', buttons: [{ text: '同意', url: 'zp://action?type=sendaction&uid=7101&aid=19' }] } }
              }
            },
            {
              uid: '7102',
              msg: {
                time: '2026-12-20 10:02',
                from: { uid: '7102', name: '乙' },
                body: { dialog: { type: 2, text: '是否同意交换联系方式？', buttons: [{ text: '同意', url: 'zp://action?type=sendaction&uid=7102&aid=20' }] } }
              }
            },
            {
              uid: '7103',
              msg: {
                time: '2026-12-20 10:03',
                from: { uid: '7103', name: '丙' },
                body: { dialog: { type: 1, text: '是否同意互换手机号？', buttons: [{ text: '同意', url: 'zp://action?type=sendaction&uid=7103&aid=18' }] } }
              }
            }
          ]

          const store = new InboxReconcileStore({ workbenchDir: dir })
          await store.recordObservedThreads('boss', 'default', [
            { uid: '7101', pendingResumeAccept: true, unreadCount: 1 },
            { uid: '7102', pendingResumeAccept: true, unreadCount: 1 },
            { uid: '7103', pendingResumeAccept: true, unreadCount: 1 },
            { uid: '7104', pendingResumeAccept: true, unreadCount: 1 },
            { uid: '7105', hasExplicitAttachmentCard: true, unreadCount: 1 }
          ])
          await store.markAttachmentVerified('boss', 'default', '7105', 'b'.repeat(64))

          for (const item of falseDialogs) {
            const tri = evaluateBossPendingResumeAccept([item.msg], { historyComplete: true })
            assert(tri.status === 'invalid', `Dialog ${item.uid} must be invalid`)
            const recon = analyzeHistoryMessagesForReconcile(
              'boss',
              { messages: [item.msg], complete: true },
              '999999'
            )
            assert(!recon.pendingResumeAccept && recon.needsHrDecision, `Reconciler failed on ${item.uid}`)
            const wire = projectRecruitingHistoryOutput(
              { ok: true, data: { platform: 'boss', uid: item.uid, complete: true, messages: [item.msg] } },
              { platform: 'boss' }
            ) as { data: { pendingResumeAcceptState: { status: string }; messages: Array<Record<string, unknown>> } }
            assert(wire.data.pendingResumeAcceptState.status === 'invalid', 'Wire history state must be invalid')
            assert(wire.data.messages[0]?.pendingResumeAccept === undefined, 'Wire must not flag pendingResumeAccept')

            const healed = await store.recordHistoryInspection('boss', 'default', item.uid, {
              hasPendingAttachment: false,
              pendingResumeAccept: false,
              pendingResumeAcceptState: 'invalid',
              historyComplete: true,
              needsHrDecision: true,
              historyInspectedMessagesCount: 3
            })
            assert(healed?.attachmentState === 'none', `Thread ${item.uid} failed to self-heal`)
            assert(healed?.replyTriageState === 'needs_hr_decision', `Thread ${item.uid} should triage as needs_hr_decision`)
          }

          // Incomplete (including NON-EMPTY truncated!) history must preserve pending_accept; downloaded_verified must remain verified
          const incomplete = await store.recordHistoryInspection('boss', 'default', '7104', {
            hasPendingAttachment: false,
            pendingResumeAccept: false,
            pendingResumeAcceptState: 'insufficient_evidence',
            historyComplete: false,
            historyInspectedMessagesCount: 2
          })
          assert(incomplete?.attachmentState === 'pending_accept', 'Non-empty truncated incomplete history must preserve pending_accept')
          const verified = await store.recordHistoryInspection('boss', 'default', '7105', {
            hasPendingAttachment: false,
            pendingResumeAccept: false,
            pendingResumeAcceptState: 'invalid',
            historyComplete: true,
            historyInspectedMessagesCount: 5
          })
          assert(verified?.attachmentState === 'downloaded_verified', 'downloaded_verified must never downgrade')

          // 2 genuine resume accept cards pass 2/2
          for (const realUid of ['7201', '7202']) {
            const realCard = {
              time: '2026-12-20 10:15',
              from: { uid: realUid, name: '真候选人' },
              body: {
                dialog: {
                  type: 2,
                  text: '我想发一份附件简历给您，是否同意？',
                  buttons: [
                    {
                      text: '同意',
                      url: `zp://action?type=sendaction&uid=${realUid}&aid=41&extends=%7B%22resumeId%22%3A%22res_${realUid}%22%7D`
                    }
                  ]
                }
              }
            }
            const evalRes = evaluateBossPendingResumeAccept([realCard], { candidateUid: realUid, historyComplete: true })
            assert(evalRes.status === 'valid' && evalRes.offer?.resumeId === `res_${realUid}`, `Real card ${realUid} rejected`)
          }

          return '3/3 WeChat/contact dialogs rejected & healed; 2/2 genuine aid=41+resumeId cards pass; incomplete & downloaded_verified protected'
        })
    )
  )

  // =========================================================================
  // E-530-06: Pillar 4 · Zhilian 401 state machine + atomic recovery + 0 ghost alerts
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-06',
      '支柱 4 · 智联 401 全时序（失败保停机 / 成功先验活再归档 / 取消双定时器 0 幽灵告警 / 并发写锁+高代次风控完好 / 版本防倒退）',
      async () =>
        withTempDir(async (root) => {
          const stateRoot = path.join(root, 'state')
          const botsDir = path.join(root, 'bots')
          await writeJson(path.join(botsDir, 'bots.json'), {
            bots: [{ id: 'b-zp', handle: 'zp', sessionId: 'sess-zp-home' }]
          })
          await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })

          const zlPaths = resolvePlatformStopPaths('zhilian', stateRoot)
          await writeJson(zlPaths.stopFile, {
            endpoint: 'session',
            code: 401,
            httpStatus: 200,
            stopCategory: 'session_expired',
            at: new Date().toISOString()
          })

          const delivered: Array<{ fingerprint: string }> = []
          const configStore = new ConfigStore({ hrWorkspace: root, platformStateRoot: stateRoot })
          const watcher = new SpecialistBlockerWatcher({
            configStore,
            platformStateRoot: stateRoot,
            botsCacheDir: botsDir,
            graceWindowMs: 80,
            cooldownMs: 300_000,
            isPidAlive: () => false,
            deliverToDispatcher: async (input) => {
              delivered.push({ fingerprint: input.alert.fingerprint })
              return true
            }
          })

          let whoamiShouldPass = false
          const proto: ChannelProtocolClient = {
            whoami: async (opts) => {
              assert(opts?.internalRecoveryProbe === true, 'whoami must mark internalRecoveryProbe=true')
              if (!whoamiShouldPass) {
                return {
                  ok: false,
                  exitCode: 2,
                  category: 'auth_required',
                  data: null,
                  errorCode: 'ZHILIAN_SESSION_EXPIRED',
                  errorMessage: '401 session expired',
                  rawStdout: '{}',
                  rawStderr: '',
                  signal: classifyPlatformSignal('zhilian', 'ZHILIAN_SESSION_EXPIRED', 2, { ok: false }),
                  durationMs: 1
                }
              }
              const currentStop = await inspectPlatformStopFile('zhilian', stateRoot, 'default')
              return {
                ok: true,
                exitCode: 0,
                category: 'success',
                data: {
                  accountName: '张*',
                  accountId: '10086',
                  companyName: '国仪量子',
                  ...(opts?.probeSessionStop && currentStop?.isSessionExpiryOnly
                    ? {
                        probedSessionStop: true,
                        platformStopPreserved: true,
                        stopCategory: 'session_expired',
                        observedStopHash: currentStop.rawSha256,
                        stopFileFingerprint: `sha256:${currentStop.rawSha256}`
                      }
                    : {})
                },
                errorCode: null,
                errorMessage: null,
                rawStdout: '{}',
                rawStderr: '',
                signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
                durationMs: 1
              }
            },
            doctor: async (_ws, opts) => {
              assert(opts?.internalRecoveryProbe === true, 'doctor must mark internalRecoveryProbe=true')
              return {
                ok: true,
                exitCode: 0,
                category: 'success',
                data: { configured: true, issues: [] } as never,
                errorCode: null,
                errorMessage: null,
                rawStdout: '{}',
                rawStderr: '',
                signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
                durationMs: 1
              }
            },
            quota: async () => ({
              ok: true,
              exitCode: 0,
              category: 'success',
              data: {},
              errorCode: null,
              errorMessage: null,
              rawStdout: '{}',
              rawStderr: '',
              signal: classifyPlatformSignal('zhilian', '{}', 0, { ok: true }),
              durationMs: 1
            }),
            abortActive: () => undefined
          }

          const coordinator = new ChannelSessionCoordinator({
            liepinSessionPath: path.join(root, 'lp.json'),
            platformStateRoot: stateRoot,
            hrWorkspace: root,
            handoverCooldownRangeMs: [0, 0],
            protocolClients: { liepin: proto, boss: proto, zhilian: proto, '51job': proto },
            onPlatformRecovered: (event) => {
              watcher.markPlatformRecovered(event.platform, event.accountId, { scope: event.scope })
            }
          })

          try {
            await watcher.initializeBaseline()

            // Morning branch: sync with failing whoami -> stopFile preserved!
            await coordinator.syncFromBrowserInHumanMode('zhilian', makeZhilianSnapshot(), 'default')
            const stillStopped = await inspectPlatformStopFile('zhilian', stateRoot, 'default')
            assert(stillStopped !== null, 'Failed probe must keep platform-stop.json intact')

            // Simulate pending stop + tool auth grace timers before healthy recovery
            watcher.observeToolOrCliBlocker({
              platform: 'zhilian',
              errorCode: 'ZHILIAN_SESSION_EXPIRED',
              errorMessage: '401 session expired'
            })
            watcher.observeToolOrCliBlocker({
              platform: 'zhilian',
              errorCode: 'WRITE_LOCK_PRESENT',
              errorMessage: 'stale lock present'
            })

            // Afternoon branch: healthy sync -> atomic verify -> archive stop -> cancel auth grace timers!
            whoamiShouldPass = true
            const recoveredStatus = await coordinator.syncFromBrowserInHumanMode(
              'zhilian',
              makeZhilianSnapshot(),
              'default'
            )
            assert(recoveredStatus.state === 'human_gui', `Expected human_gui, got ${recoveredStatus.state}`)
            const afterStop = await inspectPlatformStopFile('zhilian', stateRoot, 'default')
            assert(afterStop === null, 'Healthy recovery must archive platform-stop.json')

            // New post-recovery risk event (higher epoch) -> must still deliver!
            watcher.observeToolOrCliBlocker({
              platform: 'zhilian',
              errorCode: 'ZHILIAN_RISK_BLOCKED',
              errorMessage: '403 captcha required'
            })

            await sleepMs(160)
            const fps = delivered.map((d) => d.fingerprint).sort()
            assert(!fps.includes('platform:zhilian:default:incident:auth'), `Ghost auth alert leaked: ${JSON.stringify(fps)}`)
            assert(
              fps.includes('platform:zhilian:default:incident:lock') &&
                fps.includes('platform:zhilian:default:incident:risk'),
              `Expected lock + post-recovery risk alerts intact, got ${JSON.stringify(fps)}`
            )

            // Frontend version monotonicity guard
            const vNew = { ...recoveredStatus, statusVersion: 20 } as ChannelSessionStatus
            const vOldRed = {
              ...recoveredStatus,
              state: 'intervention_required',
              statusVersion: 19
            } as ChannelSessionStatus
            assert(shouldAcceptSlotStatus(vNew, vOldRed) === false, 'Stale lower statusVersion must be rejected')
          } finally {
            watcher.dispose()
          }

          return 'failed probe preserved stop; healthy sync archived stop with 0 ghost auth alerts; concurrent lock + post-recovery risk delivered; statusVersion monotonic'
        })
    )
  )

  // =========================================================================
  // E-530-07: Pillar 5 · §4.4 Exact Offline UTF-8 Byte-Reduction Verification
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-07',
      '支柱 5 · §4.4 离线载荷瘦身逐字节实测（172 页推荐去双份+会话缓存 / 12 岗单查 / 单人校准去顶层重复）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills'),
            cliExecutor: async ({ args }) => {
              if (args.includes('whoami') || args.includes('doctor')) {
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { userId: 'boss_e07' } }), stderr: '' }
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  data: {
                    items: [{ uid: '8801', securityId: makeOpaqueToken('e07', 96), name: '林*' }],
                    hasMore: true
                  }
                }),
                stderr: ''
              }
            }
          })

          try {
            await host.coordinator.syncFromBrowserSnapshot('boss', makeBossSnapshot(), 'default')

            // (a) 172-page BOSS recommend replay across 3 distinct job prompts (~6,090 B each -> 1,047 KB single / 2,094 KB legacy double)
            const makeSizedPrompt = (tag: string, targetBytes: number): string => {
              const header = `【UNIQUE_EVAL_MARKER_${tag}】`
              const unit = `【${tag}核心画像】精密仪器/低温超导/磁共振/信号处理筛选标准与加分排除项。`
              let out = header
              while (Buffer.byteLength(out, 'utf8') < targetBytes) {
                out += unit
              }
              return out
            }
            const jobs3 = [
              { jobId: 'job-e07-1', jobTitle: '低温研发工程师', marker: '【UNIQUE_EVAL_MARKER_低温研发】', prompt: makeSizedPrompt('低温研发', 6_090) },
              { jobId: 'job-e07-2', jobTitle: '光学测试工程师', marker: '【UNIQUE_EVAL_MARKER_光学测试】', prompt: makeSizedPrompt('光学测试', 6_090) },
              { jobId: 'job-e07-3', jobTitle: '算法架构工程师', marker: '【UNIQUE_EVAL_MARKER_算法架构】', prompt: makeSizedPrompt('算法架构', 6_090) }
            ]
            for (const j of jobs3) {
              await host.jobPromptStore.upsert({
                platform: 'boss',
                jobId: j.jobId,
                jobTitle: j.jobTitle,
                prompt: j.prompt
              })
            }

            const cache = new Map<string, string>()
            const specs = buildRecruitingDshToolSpecs(host, EvalToolArgsError, {
              sessionJobPromptDigestCache: cache
            })
            const recSpec = specs.find((s) => s.name === 'recruit_channel_recommend')!
            const signal = new AbortController().signal

            let legacyDoubleCopyBytes = 0
            let singleCopyNoCacheBytes = 0
            let sessionCachedBytes = 0
            let lastJobId = ''
            let pageIndexInJob = 0
            for (let page = 0; page < 172; page += 1) {
              // Serial multi-job sourcing (pages 0..57 job 1, 58..115 job 2, 116..171 job 3)
              const job = jobs3[Math.min(2, Math.floor(page / 58))]!
              const isFirstOfJob = job.jobId !== lastJobId
              pageIndexInJob = isFirstOfJob ? 0 : pageIndexInJob + 1
              lastJobId = job.jobId
              const promptBytes = Buffer.byteLength(job.prompt, 'utf8')
              // Legacy baseline emitted full prompt in BOTH prose prefix AND JSON data.jobPrompt.prompt on every page
              legacyDoubleCopyBytes += promptBytes * 2
              singleCopyNoCacheBytes += promptBytes

              const raw = (await recSpec.execute(
                { platform: 'boss', jobId: job.jobId, startPage: page + 1 },
                { callId: `c-${page}`, name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 'eval-e07-sess' } as never
              )) as { data?: { jobPrompt?: { prompt?: string; unchanged?: boolean } } }
              const rendered = recSpec.output.render({ platform: 'boss', jobId: job.jobId }, raw as never)[0]!.text
              // Verify no page ever duplicates prompt text twice
              const hits = rendered.split(job.marker).length - 1
              // B07: Full prompt emits on first page of job AND on bounded fallback refresh every 13th page (12 omissions max)
              const expectFullRefresh = pageIndexInJob % 13 === 0
              if (expectFullRefresh) {
                assert(hits === 1, `Full/refresh page ${page + 1} of ${job.jobId} must emit prompt once, got ${hits}`)
                sessionCachedBytes += Buffer.byteLength(raw.data?.jobPrompt?.prompt ?? '', 'utf8')
              } else {
                assert(raw.data?.jobPrompt?.unchanged === true, `Repeat page ${page + 1} must set unchanged=true`)
                assert(hits === 0, `Repeat page ${page + 1} must omit prompt prose`)
              }
            }
            // P1-03: Re-entering an earlier job (job-e07-1 after job-e07-3) MUST refresh full prompt!
            const reentryRaw = (await recSpec.execute(
              { platform: 'boss', jobId: jobs3[0]!.jobId, startPage: 173 },
              { callId: 'c-reentry', name: 'recruit_channel_recommend', arguments: {}, signal, sessionId: 'eval-e07-sess' } as never
            )) as { data?: { jobPrompt?: { prompt?: string; unchanged?: boolean } } }
            assert(
              reentryRaw.data?.jobPrompt?.unchanged !== true &&
                Boolean(reentryRaw.data?.jobPrompt?.prompt?.includes(jobs3[0]!.marker)),
              'P1-03: returning to earlier job after switching away must refresh full prompt'
            )

            const savedVsDoubleBytes = legacyDoubleCopyBytes - sessionCachedBytes
            const savedVsSingleBytes = singleCopyNoCacheBytes - sessionCachedBytes
            const reductionVsDoublePct = Math.round((savedVsDoubleBytes / legacyDoubleCopyBytes) * 1000) / 10
            assert(
              legacyDoubleCopyBytes - singleCopyNoCacheBytes >= 1_046_970,
              `Expected single-copy dedup >= 1,046,970 B, got ${legacyDoubleCopyBytes - singleCopyNoCacheBytes}`
            )
            assert(
              savedVsDoubleBytes >= 1_900_000,
              `Expected session-cached savings >= 1,900,000 B, got ${savedVsDoubleBytes}`
            )
            metricsRecommend = {
              legacyDoubleCopyBytes,
              singleCopyNoCacheBytes,
              sessionCachedBytes,
              savedVsDoubleBytes,
              savedVsSingleBytes,
              reductionVsDoublePct
            }

            // (b) 12-job recruit_job_prompt_get (~111 KB full vs single-job query >= 85% reduction)
            const host12 = createRecruitingHostPlugin({
              hrWorkspace: path.join(dir, 'jp12'),
              platformStateRoot: path.join(dir, 'state-jp12'),
              recruitingSkillsPath: path.join(dir, 'skills')
            })
            try {
              for (let i = 1; i <= 12; i += 1) {
                await host12.jobPromptStore.upsert({
                  platform: 'all',
                  jobId: `j12-${i}`,
                  jobTitle: `国仪岗位${i}`,
                  prompt: makeSizedPrompt(`岗位${i}`, 9_300)
                })
              }
              const fullRes = await host12.toolRegistry.invokeTool('recruit_job_prompt_get', {})
              const singleRes = await host12.toolRegistry.invokeTool('recruit_job_prompt_get', { jobTitle: '国仪岗位5' })
              const full12JobsBytes = Buffer.byteLength(JSON.stringify(fullRes), 'utf8')
              const singleJobBytes = Buffer.byteLength(JSON.stringify(singleRes), 'utf8')
              const jpSaved = full12JobsBytes - singleJobBytes
              const jpPct = Math.round((jpSaved / full12JobsBytes) * 1000) / 10
              assert(full12JobsBytes >= 110_000, `Expected 12-job baseline >= 110KB, got ${full12JobsBytes}`)
              assert(jpPct >= 85, `Expected single-job prompt reduction >= 85%, got ${jpPct}%`)
              metricsJobPrompt = {
                full12JobsBytes,
                singleJobBytes,
                savedBytes: jpSaved,
                reductionPct: jpPct
              }
            } finally {
              host12.dispose()
            }

            // (c) Single-candidate recruit_calibration_get (~59 KB resume -> >= 45% reduction)
            const resume59k = '【仪器研发项目履历】主导超导量子精密测量系统、FPGA高速采集卡与低温杜瓦结构设计验证。'.repeat(500)
            await host.talentPoolStore.archiveOriginalResumeFromPayload(
              { resumeNumber: 'RN_CAL_59K', name: '吴*', resumeText: resume59k },
              { platform: 'zhilian', uid: '88009911', candidateRef: 'RN_CAL_59K', jobId: 'CC_CAL' }
            )
            const calLegacy = await host.toolRegistry.invokeTool('recruit_calibration_get', {
              platform: 'zhilian',
              uid: '88009911',
              includeLegacyTopLevel: true
            })
            const calSlim = await host.toolRegistry.invokeTool('recruit_calibration_get', {
              platform: 'zhilian',
              uid: '88009911'
            })
            const legacyDuplicatedBytes = Buffer.byteLength(JSON.stringify(calLegacy), 'utf8')
            const slimSingleBytes = Buffer.byteLength(JSON.stringify(calSlim), 'utf8')
            const calSaved = legacyDuplicatedBytes - slimSingleBytes
            const calPct = Math.round((calSaved / legacyDuplicatedBytes) * 1000) / 10
            assert(calPct >= 45, `Expected calibration slim reduction >= 45%, got ${calPct}%`)
            metricsCalibration = {
              legacyDuplicatedBytes,
              slimSingleBytes,
              savedBytes: calSaved,
              reductionPct: calPct
            }

            return `172p rec: ${legacyDoubleCopyBytes}B -> ${sessionCachedBytes}B (-${savedVsDoubleBytes}B, -${reductionVsDoublePct}%); 12-job prompt: ${metricsJobPrompt.full12JobsBytes}B -> ${metricsJobPrompt.singleJobBytes}B (-${metricsJobPrompt.reductionPct}%); cal_get: ${legacyDuplicatedBytes}B -> ${slimSingleBytes}B (-${calPct}%)`
          } finally {
            host.dispose()
          }
        })
    )
  )

  // =========================================================================
  // E-530-08: Pillar 5 · Role tool pruning + @xs 59/59 0-byte diff + RoundHygieneSupervisor
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-08',
      '支柱 5 · 角色工具裁剪 UTF-8 实测 + @liepin 保留 8 兼容工具 + @xs 59/59 零松动 + 定时 1 轮切题',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills')
          })
          try {
            const allSpecs = buildRecruitingDshToolSpecs(host, EvalToolArgsError)
            assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `Expected 59 recruiting tools, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
            const all59Bytes = Buffer.byteLength(JSON.stringify(allSpecs), 'utf8')

            const bossProfile = resolveRoleToolProfile({ botHandle: 'boss' })
            const zhilianProfile = resolveRoleToolProfile({ botHandle: 'zhilian-slot-2' })
            const liepinProfile = resolveRoleToolProfile({ botHandle: 'liepin' })
            const xsProfile = resolveRoleToolProfile({ botHandle: 'xs', isCommission: true })

            const bossDeniedSet = new Set(bossProfile.denyList)
            const zlDeniedSet = new Set(zhilianProfile.denyList)
            const bossVisible = allSpecs.filter((s) => !bossDeniedSet.has(s.name))
            const zlVisible = allSpecs.filter((s) => !zlDeniedSet.has(s.name))
            const bossRecruitingPruned = allSpecs.length - bossVisible.length
            const zlRecruitingPruned = allSpecs.length - zlVisible.length
            const bossVisibleBytes = Buffer.byteLength(JSON.stringify(bossVisible), 'utf8')
            const zlVisibleBytes = Buffer.byteLength(JSON.stringify(zlVisible), 'utf8')

            assert(bossRecruitingPruned >= 36, `Expected >=36 pruned tools for @boss, got ${bossRecruitingPruned}`)
            assert(zlRecruitingPruned >= 36, `Expected >=36 pruned tools for @zhilian-slot-2, got ${zlRecruitingPruned}`)

            const liepinLegacyTools = ALL_RECRUITING_TOOL_NAMES.filter((n) => n.startsWith('recruit_liepin_'))
            const liepinDeniedSet = new Set(liepinProfile.denyList)
            const liepinCompatKept = liepinLegacyTools.filter((n) => !liepinDeniedSet.has(n)).length
            assert(liepinCompatKept === liepinLegacyTools.length, `Liepin must keep all ${liepinLegacyTools.length} compat tools`)

            assert(xsProfile.denyList.length === 59, `@xs must deny 59/59 tools, got ${xsProfile.denyList.length}`)
            for (const name of ALL_RECRUITING_TOOL_NAMES) {
              assert(xsProfile.denyList.includes(name), `@xs missing deny for ${name}`)
            }

            // Verify commission-isolation.ts has 0 bytes diff vs base HEAD
            const commDiff = execFileSync(
              'git',
              ['diff', '--stat', '6d985a3adea5', '--', 'packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts'],
              { cwd: REPO_ROOT, encoding: 'utf8' }
            ).trim()
            assert(commDiff === '', `commission-isolation.ts must have 0 bytes diff, got: ${commDiff}`)

            // Verify RoundHygieneSupervisor rotates scheduled specialist after 1 task on default & slot-2 without touching schedule.json
            const botsCacheDir = path.join(dir, 'bots-e08')
            const scheduleJsonPath = path.join(dir, 'schedule-e08.json')
            const nowMs = 1_797_800_000_000
            await writeJson(path.join(botsCacheDir, 'mobile.json'), { port: 17879, token: 'tok-local' })
            await writeJson(path.join(botsCacheDir, 'bots.json'), {
              bots: [
                { id: 'b-boss', handle: 'boss', sessionId: 'sess-boss-1' },
                { id: 'b-boss2', handle: 'boss-slot2', sessionId: 'sess-boss-2' }
              ]
            })
            await writeJson(path.join(botsCacheDir, 'topics.json'), {
              bots: {
                'b-boss': { current: { sessionId: 'sess-boss-1', topicId: 'topic-e530-b1', lastActiveAt: nowMs - 120_000, lastPrompt: 70_000, tasks: 1 } },
                'b-boss2': { current: { sessionId: 'sess-boss-2', topicId: 'topic-e530-b2', lastActiveAt: nowMs - 120_000, lastPrompt: 70_000, tasks: 1 } }
              }
            })
            await writeJson(scheduleJsonPath, {
              tables: {
                tasks: {
                  'sched-b1': {
                    status: 'active',
                    record: { title: 'BOSS主号寻聘', kind: 'interval' },
                    target: { sessionId: 'sess-boss-1' },
                    lastDelivery: {
                      status: 'completed',
                      topicId: 'topic-e530-b1',
                      completedAt: new Date(nowMs - 180_000).toISOString(),
                      deliveredAt: new Date(nowMs - 180_000).toISOString()
                    }
                  },
                  'sched-b2': {
                    status: 'active',
                    record: { title: 'BOSS副号寻聘', kind: 'interval' },
                    target: { sessionId: 'sess-boss-2' },
                    lastDelivery: {
                      status: 'completed',
                      topicId: 'topic-e530-b2',
                      completedAt: new Date(nowMs - 180_000).toISOString(),
                      deliveredAt: new Date(nowMs - 180_000).toISOString()
                    }
                  }
                }
              }
            })
            const schedBefore = await fs.readFile(scheduleJsonPath, 'utf8')
            const rotated: string[] = []
            const sup = new RoundHygieneSupervisor({
              botsCacheDir,
              scheduleJsonPath,
              workbenchDir: dir,
              now: () => nowMs,
              getActiveCliCount: () => 0,
              resolveAccountBot: (b) =>
                b.handle === 'boss-slot2'
                  ? { platform: 'boss', accountId: 'slot-2', handle: 'boss-slot2' }
                  : null,
              fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
                if (String(url).endsWith('/activity')) {
                  return new Response(
                    JSON.stringify({ bots: { 'b-boss': { status: 'idle' }, 'b-boss2': { status: 'idle' } } }),
                    { status: 200 }
                  )
                }
                const body = init?.body ? (JSON.parse(String(init.body)) as { id: string }) : { id: '' }
                rotated.push(body.id)
                return new Response(JSON.stringify({ ok: true }), { status: 200 })
              }) as unknown as typeof globalThis.fetch
            })
            await sup.sweepTopicRotations()
            assert(rotated.includes('b-boss') && rotated.includes('b-boss2'), `Expected both slots rotated, got ${JSON.stringify(rotated)}`)
            assert((await fs.readFile(scheduleJsonPath, 'utf8')) === schedBefore, 'schedule.json must remain 0-byte untouched')

            metricsRoleTools = {
              all59RecruitingToolsBytes: all59Bytes,
              bossRecruitingPrunedCount: bossRecruitingPruned,
              bossVisibleRecruitingToolsBytes: bossVisibleBytes,
              bossRecruitingSavedBytes: all59Bytes - bossVisibleBytes,
              zhilianRecruitingPrunedCount: zlRecruitingPruned,
              zhilianVisibleRecruitingToolsBytes: zlVisibleBytes,
              zhilianRecruitingSavedBytes: all59Bytes - zlVisibleBytes,
              liepinCompatPreservedCount: liepinCompatKept,
              xsDeniedCount: xsProfile.denyList.length
            }

            return `59 tools (${all59Bytes}B) -> @boss pruned ${bossRecruitingPruned} (-${all59Bytes - bossVisibleBytes}B), @zhilian pruned ${zlRecruitingPruned} (-${all59Bytes - zlVisibleBytes}B); @liepin kept ${liepinCompatKept}/${liepinLegacyTools.length}; @xs 59/59 (0-byte diff); multi-slot hygiene rotated`
          } finally {
            host.dispose()
          }
        })
    )
  )

  // =========================================================================
  // E-530-09: Pillar 6 · Zhilian 8 nested limit + 4 missing attachments + 2 BOSS conversations.search
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-09',
      '支柱 6 · 智联 8 样本内层 limit 自动提升 + 4 样本 attachments 一次报全缺项 + 2 次 BOSS conversations.search 拦截',
      async () =>
        withTempDir(async (dir) => {
          // 8 nested limit samples
          for (let i = 1; i <= 8; i += 1) {
            const norm = normalizeZhilianChannelInput(
              'search',
              {
                keyword: `测试词${i}`,
                filters: { limit: 15 + i, sort: '综合排序' },
                extraInput: { limit: 20 }
              },
              { jobNumber: 'CC01', pageNo: 1, pageSize: 50, keyword: `测试词${i}` }
            )
            assert(norm.pageSize === 15 + i, `Sample ${i}: expected pageSize=${15 + i}, got ${String(norm.pageSize)}`)
            assert((norm.filters as Record<string, unknown> | undefined)?.limit === undefined, `Sample ${i}: filters.limit leaked`)
          }

          const runner = new NodeCliRunner({
            recruitingSkillsPath: path.join(dir, 'skills'),
            hrWorkspace: dir,
            executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
          })

          // 4 missing-field attachments samples
          for (let i = 0; i < 4; i += 1) {
            const attRes = await runner.channelAttachments('zhilian', { input: {} })
            assert(!attRes.ok, `Attachments missing sample ${i} must fail cleanly`)
            const details = (attRes.data as Record<string, unknown> | null)?.details as { missingFields?: string[] } | undefined
            const missing = details?.missingFields ?? []
            assert(missing.length === 4, `Expected all 4 missingFields reported at once, got ${JSON.stringify(missing)}`)
          }

          // 2 BOSS conversations.search blocked with CAPABILITY_UNAVAILABLE
          for (const q of ['徐*', '激光器']) {
            const bossSearch = await runner.channelConversations('boss', { action: 'search', input: { query: q } })
            assert(!bossSearch.ok && bossSearch.errorCode === 'CAPABILITY_UNAVAILABLE', `BOSS conversations.search(${q}) must block`)
            assert(String(bossSearch.errorMessage ?? '').includes('action="list"'), 'Error must guide to action="list"')
          }

          return '8/8 nested limit promoted to pageSize; 4/4 attachments reported all missingFields at once; 2/2 BOSS conversations.search blocked cleanly'
        })
    )
  )

  // =========================================================================
  // E-530-10: Pillar 6 · 17 non-ticket scheduled bot_send_message vs real blockers
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-10',
      '支柱 6 · 17 次非工单定时简报 bot_send_message 温和拦截 + 零模糊改投 + 真实卡点与工单 100% 放行',
      async () => {
        for (let i = 1; i <= 17; i += 1) {
          const g = evaluateScheduledBriefingMessageGuard(
            'bot_send_message',
            i % 2 === 0 ? { to: 'zp', message: `第 ${i} 轮简报`, status: 'done' } : { message: `第 ${i} 轮简报` },
            { isDispatcherSession: false, isTicketSession: false }
          )
          assert(!g.allowed, `Scheduled sample ${i} must be intercepted cleanly`)
          if (!g.allowed) {
            assert(
              g.code === 'NON_TICKET_BRIEFING_DIRECT_OUTPUT' || g.code === 'NON_TICKET_STATUS_FIELD_FORBIDDEN',
              `Unexpected code ${String(g.code)}`
            )
          }
        }
        const realBlocker = evaluateScheduledBriefingMessageGuard(
          'bot_send_message',
          { to: 'zp', message: '遇到风控验证码需 HR 处理' },
          { isDispatcherSession: false, isTicketSession: false }
        )
        assert(realBlocker.allowed, 'Explicit to="zp" real blocker must pass')

        const realTicket = evaluateScheduledBriefingMessageGuard(
          'bot_send_message',
          { status: 'blocked', message: '工单遇登录失效暂停' },
          { isDispatcherSession: false, isTicketSession: true }
        )
        assert(realTicket.allowed, 'Ticket session status="blocked" must pass')

        return '17/17 non-ticket scheduled calls intercepted with zero auto-reroute; explicit to="zp" and ticket blocked 100% passed'
      }
    )
  )

  // =========================================================================
  // E-530-11: Pillar 6 · D2 receipt honesty + AccountBotService custom displayName separation
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-11',
      '支柱 6 · D2 共存收据诚实落盘白名单标识且零覆写实测收据 + Bot 自定义名与真实执行账号分栏',
      async () =>
        withTempDir(async (dir) => {
          const hash = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
          assert(hash.ok && VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST.has(hash.sha256), 'Bundled BOSS hash must be allowlisted')

          const slotNew = path.join(dir, 'boss-new')
          const prov = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: slotNew,
            userId: '881122335',
            expectedUserId: '881122335',
            recruitingSkillsPath: BUNDLED_SKILLS_ROOT
          })
          assert(
            prov.ok &&
              prov.status === 'provisioned' &&
              prov.allowSend === true &&
              prov.allowMarkRead === true &&
              prov.liveSlotVerified === false,
            'New slot receipt should provision with allowSend=true, allowMarkRead=true, liveSlotVerified=false'
          )
          const receiptRaw = JSON.parse(await fs.readFile(prov.filePath, 'utf8')) as Record<string, unknown>
          assert(
            receiptRaw.verificationKind === 'dsh_protocol_baseline_allowlist',
            `Expected verificationKind=dsh_protocol_baseline_allowlist, got ${String(receiptRaw.verificationKind)}`
          )
          assert(receiptRaw.liveSlotSelfTested === false, 'Provisioned receipt must set liveSlotSelfTested=false')

          // Real bundled bridge.mjs acceptance check (P1-07: explicitly assert all 3 flags, NEVER Boolean(verified)!)
          const bridgeMod = (await import(
            pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'bridge.mjs')).href
          )) as {
            readChatCoexistenceReceipt: (root: string, env?: NodeJS.ProcessEnv) => Promise<false | Record<string, unknown>>
          }
          const verified = await bridgeMod.readChatCoexistenceReceipt(
            path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'protocol'),
            { ...process.env, RECRUITING_STATE_ROOT: slotNew }
          )
          assert(
            verified !== false &&
              typeof verified === 'object' &&
              verified.sendVerified === true &&
              verified.markReadVerified === true &&
              verified.liveSlotSelfTested === false,
            `Bundled bridge.mjs must return explicit sendVerified=true, markReadVerified=true, liveSlotSelfTested=false; got ${JSON.stringify(verified)}`
          )

          // P1-07: Incomplete/malformed receipt on disk MUST be preserved and BLOCKED (never already_valid!)
          const slotIncomplete = path.join(dir, 'boss-incomplete')
          const incompletePath = path.join(slotIncomplete, 'chat-coexistence-verification.json')
          await writeJson(incompletePath, {
            userId: '881122335',
            protocolSourceSha256: hash.sha256,
            verificationKind: 'dsh_protocol_baseline_allowlist',
            dshSingleLaneIsolated: true,
            platformStopAbsent: true,
            accountLockAbsent: true,
            verifiedAt: '2026-12-19T00:00:00.000Z'
            // Missing baselineVerifiedRequestId!
          })
          await fs.chmod(incompletePath, 0o600)
          const incompleteBefore = await fs.readFile(incompletePath, 'utf8')
          const incompleteRes = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: slotIncomplete,
            userId: '881122335',
            expectedUserId: '881122335',
            recruitingSkillsPath: BUNDLED_SKILLS_ROOT
          })
          assert(
            !incompleteRes.ok &&
              incompleteRes.reason === 'RECEIPT_INCOMPLETE_REVIEW_REQUIRED' &&
              incompleteRes.preservedExisting === true &&
              incompleteRes.allowSend === false &&
              incompleteRes.allowMarkRead === false &&
              incompleteRes.liveSlotVerified === false,
            `Incomplete receipt must be preserved & blocked, got ${JSON.stringify(incompleteRes)}`
          )
          assert((await fs.readFile(incompletePath, 'utf8')) === incompleteBefore, 'Incomplete receipt file must remain preserved untouched')

          // Existing live_slot_verified receipt must NEVER be overwritten
          const slotLive = path.join(dir, 'boss-live')
          const livePath = path.join(slotLive, 'chat-coexistence-verification.json')
          const originalLive = {
            userId: '881122335',
            protocolSourceSha256: hash.sha256,
            verificationKind: 'live_slot_verified',
            liveSlotSelfTested: true,
            verified: true,
            requestId: 'real-live-req-530',
            effectConfirmed: true,
            historyConfirmed: true,
            postWhoamiOk: true,
            platformStopAbsent: true,
            accountLockAbsent: true,
            markReadVerified: true,
            markReadRequestId: 'real-live-mr-530',
            markReadBusinessOk: true,
            verifiedAt: '2026-12-09T03:00:00.000Z'
          }
          await writeJson(livePath, originalLive)
          await fs.chmod(livePath, 0o600)
          const preserved = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: slotLive,
            userId: '881122335',
            expectedUserId: '881122335',
            recruitingSkillsPath: BUNDLED_SKILLS_ROOT
          })
          assert(preserved.ok && preserved.status === 'already_valid', 'Live receipt must remain already_valid')
          const afterLive = JSON.parse(await fs.readFile(livePath, 'utf8')) as Record<string, unknown>
          assert(afterLive.verifiedAt === originalLive.verifiedAt && afterLive.liveSlotSelfTested === true, 'Live receipt overwritten!')

          // AccountBotService: preserve custom human displayName while separating activeAccountName
          const dshHome = path.join(dir, '.dsh')
          await writeJson(path.join(dshHome, 'cache', 'bots', 'bots.json'), {
            bots: [{ id: 'bot-boss', handle: 'boss', name: 'BOSS·陈*', sessionId: 's-boss' }]
          })
          const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
          const coordinator = new ChannelSessionCoordinator({
            liepinSessionPath: path.join(dir, 'lp.json'),
            platformStateRoot: path.join(dir, 'state'),
            whoamiRetryDelayMs: 0,
            protocolClients: {
              boss: {
                whoami: async () => ({
                  ok: true,
                  exitCode: 0,
                  category: 'success',
                  data: { accountName: '朱*', accountId: '998877', companyName: '国仪量子' },
                  errorCode: null,
                  errorMessage: null,
                  rawStdout: '{}',
                  rawStderr: '',
                  signal: classifyPlatformSignal('boss', '{}', 0, { ok: true }),
                  durationMs: 1
                }),
                quota: async () => ({
                  ok: true,
                  exitCode: 0,
                  category: 'success',
                  data: {},
                  errorCode: null,
                  errorMessage: null,
                  rawStdout: '{}',
                  rawStderr: '',
                  signal: classifyPlatformSignal('boss', '{}', 0, { ok: true }),
                  durationMs: 1
                }),
                abortActive: () => undefined
              }
            }
          })
          await coordinator.syncFromBrowserSnapshot('boss', makeBossSnapshot())
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: path.join(dir, 'state'),
            recruitingSkillsPath: path.join(dir, 'skills')
          })
          try {
            const svc = new AccountBotService({
              configStore,
              coordinator,
              domainResolver: host.commissionRuntimeManager.getDomainResolver(),
              dshHome
            })
            const summaries = await svc.listSlotBotSummaries('boss')
            const primary = summaries.get('boss:default')
            assert(primary?.botDisplayName === 'BOSS·陈*', 'Custom human Bot displayName must be preserved')
            assert(primary?.activeAccountName === '朱*', 'Real activeAccountName must be surfaced separately')
            assert(primary?.displayNameMatchesActiveAccount === false, 'Mismatch flag must be false')
            svc.dispose()
          } finally {
            host.dispose()
          }

          return 'D2 receipt honest (dsh_protocol_baseline_allowlist, liveSlotSelfTested=false) & 0 overwrite of live receipt; Bot displayName/activeAccountName separated'
        })
    )
  )

  // =========================================================================
  // E-530-12: Fleet 3-Topology Matrix Regression (Group A / Group B / Supply Chain multi-slot)
  // =========================================================================
  cases.push(
    await runCase(
      'E-530-12',
      '全项目 3 类生产机拓扑矩阵（Group A 含猎聘 / Group B 禁猎聘 / 供应链多号 default+slot-2）0 串号、0 误退、0 PII',
      async () =>
        withTempDir(async (dir) => {
          // Topology 1: Group A (all platforms enabled, Liepin compat intact)
          const liepinGroupA = resolveRoleToolProfile({ botHandle: 'liepin', disabledPlatforms: [] })
          assert(!liepinGroupA.denyList.includes('recruit_liepin_recommend'), 'Group A @liepin must keep liepin tools')

          // Topology 2: Group B (liepin & 51job disabled)
          const bossGroupB = resolveRoleToolProfile({ botHandle: 'boss', disabledPlatforms: ['liepin', '51job'] })
          assert(bossGroupB.denyList.includes('recruit_liepin_recommend'), 'Group B @boss must hide liepin tools')

          // Topology 3: Supply Chain multi-account default + slot-2 (isolated round timers & token caches, 0 cross-slot bleed)
          let clock = 1_797_800_000_000
          const tracker = new RoundProgressTracker({ workbenchDir: dir, now: () => clock })
          tracker.beginTurnDelivery('sess-sc-def', 'del-sc-def', clock)
          const snapDef = tracker.recordEvent(
            'boss',
            'default',
            'sess-sc-def',
            { kind: 'sourcing_page', streamKey: 'recommend:sc1', freshCards: 30, visibleCards: 15, unshownFreshCards: 15 },
            { deliveryId: 'del-sc-def', deliveryStartedAtMs: clock }
          )
          clock += 600_000
          tracker.beginTurnDelivery('sess-sc-s2', 'del-sc-s2', clock)
          const snapS2 = tracker.recordEvent(
            'boss',
            'slot-2',
            'sess-sc-s2',
            { kind: 'sourcing_page', streamKey: 'recommend:sc2', freshCards: 12, visibleCards: 12, unshownFreshCards: 0 },
            { deliveryId: 'del-sc-s2', deliveryStartedAtMs: clock }
          )
          assert(snapDef.roundId !== snapS2.roundId && snapS2.elapsedMinutes === 0, 'Multi-slot round timers must stay isolated')

          // Flush telemetry and verify zero PII
          const recDef = await tracker.flushRound('boss', 'default', 'sess-sc-def')
          const recJson = JSON.stringify(recDef)
          assert(!/1[3-9]\d{9}|@/.test(recJson), 'Round telemetry must contain zero PII')

          // Multi-slot BOSS opaque token cache isolation
          const slotDef: ResolvedChannelAccountSlot = {
            platform: 'boss',
            accountId: 'default',
            slotKey: 'boss:default',
            label: '主号',
            isDefault: true,
            workspaceDir: path.join(dir, 'ws-def'),
            sessionPath: path.join(dir, 'state', 'boss-operations', 'session.json'),
            stateRoot: path.join(dir, 'state', 'boss-operations'),
            partition: 'persist:dsh-recruit-boss',
            createdAt: new Date().toISOString()
          }
          const slot2: ResolvedChannelAccountSlot = {
            platform: 'boss',
            accountId: 'slot-2',
            slotKey: 'boss:slot-2',
            label: '副号',
            isDefault: false,
            workspaceDir: path.join(dir, 'ws-s2'),
            sessionPath: path.join(dir, 'state', 'boss-operations', 'slots', 'slot-2', 'session.json'),
            stateRoot: path.join(dir, 'state', 'boss-operations', 'slots', 'slot-2'),
            partition: 'persist:dsh-recruit-boss-slot-2',
            createdAt: new Date().toISOString()
          }
          const secDef = makeOpaqueToken('sc_def', 180)
          const secS2 = makeOpaqueToken('sc_s2', 180)
          const seenReadTokens: string[] = []
          const runner = new NodeCliRunner({
            recruitingSkillsPath: path.join(dir, 'skills'),
            hrWorkspace: dir,
            executor: async ({ args, env }) => {
              const isS2 = Boolean(env?.RECRUITING_STATE_ROOT?.includes('slot-2'))
              if (args.includes('recommend')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    data: { items: [{ uid: '90001', securityId: isS2 ? secS2 : secDef, encryptJobId: 'j_sc' }] }
                  }),
                  stderr: ''
                }
              }
              const idx = args.indexOf('--input')
              const payload = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as { candidate: { securityId: string } }
              seenReadTokens.push(payload.candidate.securityId)
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { resumeText: 'ok' } }), stderr: '' }
            }
          })
          runner.registerAccountSlot(slotDef)
          runner.registerAccountSlot(slot2)
          await runner.runWithAccountSlot(slotDef, () => runner.channelRecommend('boss', { jobId: 'j_sc' }))
          await runner.runWithAccountSlot(slot2, () => runner.channelRecommend('boss', { jobId: 'j_sc' }))
          await runner.runWithAccountSlot(slotDef, () =>
            runner.channelResume('boss', { input: { candidate: { uid: '90001', securityId: `${secDef}BAD` } } })
          )
          await runner.runWithAccountSlot(slot2, () =>
            runner.channelResume('boss', { input: { candidate: { uid: '90001', securityId: `${secS2}BAD` } } })
          )
          assert(seenReadTokens[0] === secDef && seenReadTokens[1] === secS2, 'Multi-slot token caches bled across slots!')

          return 'Group A Liepin intact; Group B Liepin hidden; Supply Chain default+slot-2 round timers & token caches 100% isolated with 0 PII'
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)

  return {
    suite: 'Item #530 Project-Wide Systemic Optimization Golden Eval (E-530-01 ~ E-530-12)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases,
    ...(metricsRecommend && metricsJobPrompt && metricsCalibration && metricsRoleTools
      ? {
          byteSavingsMetrics: {
            recommend172Pages: metricsRecommend,
            jobPromptSingleQuery: metricsJobPrompt,
            calibrationSingleQuery: metricsCalibration,
            roleToolPruning: metricsRoleTools
          }
        }
      : {})
  }
}

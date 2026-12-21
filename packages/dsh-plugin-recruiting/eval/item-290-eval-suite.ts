import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  createPlatformProtocolClient,
  DEFAULT_HANDOVER_COOLDOWN_MAX_MS,
  DEFAULT_HANDOVER_COOLDOWN_MIN_MS,
  DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS,
  DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS,
  isRiskBlockingHoldCode,
  resolvePlatformStopPaths
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyToolOrCliFault,
  isBenignNonFaultError
} from '../src/host/services/incident-reporter.js'
import {
  classifyPlatformSignal,
  DEFAULT_AUTO_RECONCILE_DELAY_MS,
  NodeCliRunner,
  upgradeLegacyWorkspaceActionPacing,
  type AutoMarkReadOutcome,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import type { BrowserSessionSnapshot, PlatformId } from '../src/shared/types.js'

export interface Item290EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item290GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item290EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item290EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-290-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

const VALID_LP_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/152.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-eval-290', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'lt_auth', value: 'lt-eval-290', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-eval-290', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

export async function runItem290GoldenEvalSuite(): Promise<Item290GoldenEvalReport> {
  const cases: Item290EvalCaseResult[] = []

  // E-290-01: 4-platform WebView partition disconnect + 5~10s handover cooldown + zero locked overlapping probes
  cases.push(
    await runCase('E-290-01', '四平台分区断流 / 5~10s Handover 冷却 / 锁定态零重叠探活', async () => {
      return withTempDir(async (dir) => {
        let clockMs = 1_700_000_000_000
        const disconnected: string[] = []
        const sleeps: number[] = []
        let whoamiCount = 0
        const coordinator = new ChannelSessionCoordinator({
          liepinSessionPath: path.join(dir, 'liepin.json'),
          platformStateRoot: path.join(dir, 'state'),
          hrWorkspace: dir,
          whoamiRetryDelayMs: 0,
          now: () => clockMs,
          sleep: async (ms) => {
            sleeps.push(ms)
            clockMs += ms
          },
          disconnectPartitionConnections: (part) => {
            disconnected.push(part)
            return true
          },
          protocolClients: {
            liepin: {
              whoami: async () => {
                whoamiCount += 1
                return {
                  ok: true,
                  exitCode: 0,
                  category: 'success',
                  data: { accountName: 'EvalHR', accountId: 'lp-eval' },
                  errorCode: null,
                  errorMessage: null,
                  rawStdout: '{}',
                  rawStderr: '',
                  signal: classifyPlatformSignal('liepin', '', 0, { ok: true }),
                  durationMs: 2
                }
              },
              quota: async () => ({
                ok: true,
                exitCode: 0,
                category: 'success',
                data: { chatCredits: 10 },
                errorCode: null,
                errorMessage: null,
                rawStdout: '{}',
                rawStderr: '',
                signal: classifyPlatformSignal('liepin', '', 0, { ok: true }),
                durationMs: 2
              }),
              abortActive: () => undefined
            }
          }
        })

        const router = createRecruitingHttpRouter({
          configStore: new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') }),
          coordinator,
          zhiyuClient: new ZhiyuClient({
            origin: 'https://zhiyu.ciqtek.com',
            secretStore: new SecretStore({ storageDir: path.join(dir, 'secrets') })
          })
        })
        for (const p of ['liepin', 'boss', 'zhilian', '51job'] as PlatformId[]) {
          const r = await router.handleRequest({
            method: 'POST',
            path: `/api/recruiting/channels/${p}/disconnect-webview`,
            body: {}
          })
          assert(r.status === 200, `disconnect-webview failed for ${p}`)
        }
        assert(disconnected.length === 4, `expected 4 partition disconnects, got ${disconnected.length}`)

        await coordinator.syncFromBrowserSnapshot('liepin', VALID_LP_SNAPSHOT)
        sleeps.length = 0
        await coordinator.enterAiMode('liepin')
        assert(
          sleeps.length === 1 &&
            sleeps[0]! >= DEFAULT_HANDOVER_COOLDOWN_MIN_MS &&
            sleeps[0]! <= DEFAULT_HANDOVER_COOLDOWN_MAX_MS,
          `expected 5~10s handover cooldown, got ${sleeps.join(',')}`
        )
        const countLocked = whoamiCount
        await coordinator.probeSlotStatusSafe('liepin')
        assert(whoamiCount === countLocked, 'locked slot probe must not fire overlapping whoami')
        return `4 平台断流 OK + handover=${sleeps[0]}ms + 锁定态 0 重叠 whoami`
      })
    })
  )

  // E-290-02: autoMarkRead & auto-reconcile strict gating
  cases.push(
    await runCase('E-290-02', 'autoMarkRead 禁外发/禁重放 + auto-reconcile 禁 2.5s 连发', async () => {
      const calls: string[] = []
      const sleeps: number[] = []
      const executor: CommandExecutor = async ({ args }) => {
        const sub = args[1] ?? ''
        calls.push(sub)
        if (sub === 'history' && args.includes('replayed')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { replayed: true, messages: [{ id: '1', direction: 'inbound', unread: true }] }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { status: 'confirmed' } }), stderr: '' }
      }
      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: '/tmp/mock-ws',
        autoMarkRead: true,
        autoReconcile: true,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        executor
      })
      const r1 = await runner.channelRequestAttachment('liepin', {
        execute: true,
        input: { candidateRef: 'c1' }
      })
      const r2 = await runner.channelSend('liepin', {
        execute: true,
        input: { candidateRef: 'c2', message: 'hi' }
      })
      const r3 = await runner.channelHistory('liepin', { candidateRef: 'replayed' })
      await runner.channelGreet('liepin', {
        execute: true,
        requestId: 'req_clean_greet',
        input: { candidateRef: 'c3', jobId: 'j1', greetingText: 'hi' }
      })
      assert(
        (r1.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason === 'outbound_write_skipped',
        'request-attachment must skip autoMarkRead'
      )
      assert(
        (r2.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason === 'outbound_write_skipped',
        'send must skip autoMarkRead'
      )
      assert(
        (r3.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason === 'replayed_or_duplicate',
        'replayed must skip autoMarkRead'
      )
      assert(!calls.includes('mark-read'), '0 mark-read calls expected')
      assert(!calls.includes('reconcile'), '0 reconcile bursts after clean greet')
      assert(DEFAULT_AUTO_RECONCILE_DELAY_MS >= 20_000, 'auto-reconcile delay must respect >=20s pacing')
      return '外发/重放 0 mark-read + 正常 greet 0 reconcile 连发'
    })
  )

  // E-290-03: byAction top-level migration + LIEPIN_REJECTED risk guardrail + 15~30s post-clear cooldown + protective cooldowns
  cases.push(
    await runCase('E-290-03', 'byAction 顶层修复 + LIEPIN_REJECTED 风控归类与解禁冷静期 + 主动限流零误报', async () => {
      return withTempDir(async (dir) => {
        const cfgPath = path.join(dir, '招聘配置', 'liepin', '当前配置.json')
        await fs.mkdir(path.dirname(cfgPath), { recursive: true })
        await fs.writeFile(
          cfgPath,
          JSON.stringify({
            schemaVersion: 1,
            pacing: {
              actionPacing: {
                mode: 'random',
                minMs: 20_000,
                maxMs: 45_000,
                byAction: { greet: { mode: 'random', minMs: 32_000, maxMs: 62_000 } }
              }
            }
          }),
          'utf8'
        )
        const up = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
        assert(up.upgraded === true, 'legacy nested byAction must migrate')
        const parsed = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
          pacing: { actionPacing: Record<string, unknown>; byAction: Record<string, unknown> }
        }
        assert(parsed.pacing.actionPacing.byAction === undefined, 'nested actionPacing.byAction must be removed')
        assert(
          (parsed.pacing.byAction.greet as { minMs: number }).minMs === 32_000,
          'custom greet byAction rule must survive migration'
        )

        const rejSig = classifyPlatformSignal('liepin', 'LIEPIN_REJECTED', 3, {
          ok: false,
          error: {
            code: 'LIEPIN_REJECTED',
            details: { httpStatus: 403, endpoint: 'api/resume', hasSecInterceptHeader: true }
          }
        })
        assert(rejSig.isRiskBlocked === true && rejSig.category === 'risk_blocked', 'LIEPIN_REJECTED must be risk_blocked')
        assert(isRiskBlockingHoldCode('LIEPIN_REJECTED') === true, 'isRiskBlockingHoldCode(LIEPIN_REJECTED) must be true')

        for (const c of ['LIEPIN_SAFETY_BUDGET_REACHED', 'LIEPIN_TRANSPORT_COOLDOWN']) {
          const s = classifyPlatformSignal('liepin', c, 3, {
            ok: false,
            error: { code: c, details: { cooldownUntil: '2026-12-14T20:00:00+08:00' } }
          })
          assert(s.isRiskBlocked === false && s.category === 'business_error', `${c} must be business_error`)
          assert(isBenignNonFaultError(c, s.chineseReason) === true, `${c} must be benign`)
          assert(
            classifyToolOrCliFault({ platform: 'liepin', errorCode: c, errorMessage: s.chineseReason, exitCode: 3 }) === null,
            `${c} must raise 0 false incident bugs`
          )
        }

        // Verify post-clear cooldown blocks instant whoami
        const stateRoot = path.join(dir, 'state')
        const stop = resolvePlatformStopPaths('liepin', stateRoot)
        await fs.mkdir(path.dirname(stop.stopFile), { recursive: true })
        await fs.writeFile(stop.stopFile, JSON.stringify({ signal: 'LIEPIN_REJECTED', httpStatus: 403 }), 'utf8')
        let whoamiFired = 0
        const runner = new NodeCliRunner({
          recruitingSkillsPath: path.join(dir, 'skills'),
          hrWorkspace: dir,
          executor: async ({ args }) => {
            if (args[1] === 'whoami') whoamiFired += 1
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
          }
        })
        const coord = new ChannelSessionCoordinator({
          liepinSessionPath: path.join(dir, 'liepin.json'),
          platformStateRoot: stateRoot,
          hrWorkspace: dir,
          sleep: async () => undefined,
          protocolClients: { liepin: createPlatformProtocolClient(runner, 'liepin') }
        })
        const cleared = await coord.clearPlatformStopAndVerify('liepin', { snapshot: VALID_LP_SNAPSHOT })
        const rem = coord.getPostClearCooldownRemainingMs('liepin')
        assert(whoamiFired === 0, 'risk clear must NOT immediately fire whoami')
        assert(
          Boolean(cleared.postClearCooldownUntil) &&
            rem >= DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS - 1_000 &&
            rem <= DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS,
          `expected 15~30s post-clear cooldown, got ${rem}ms`
        )
        return 'byAction 顶层迁移 + LIEPIN_REJECTED 风控归类 + 解禁冷静期防撞墙 + 限流零误报'
      })
    })
  )

  const passed = cases.filter((c) => c.passed).length
  return {
    suite: 'Item #290 Systemic Anti-Ban Golden Eval (E-290-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    totalDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0),
    cases
  }
}

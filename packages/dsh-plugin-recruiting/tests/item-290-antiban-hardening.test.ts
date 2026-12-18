import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChannelBrowserTab } from '../src/client/components/ChannelBrowserTab.js'
import { formatChannelSyncStatus } from '../src/client/lib/channel-auto-sync.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import { RECRUITING_SYSTEM_PROMPT } from '../src/host/dsh-plugin.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import {
  ChannelSessionCoordinator,
  createPlatformProtocolClient,
  DEFAULT_HANDOVER_COOLDOWN_MAX_MS,
  DEFAULT_HANDOVER_COOLDOWN_MIN_MS,
  DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS,
  DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS,
  disconnectElectronPartitionConnections,
  isRiskBlockingHoldCode,
  RISK_BLOCKING_HOLD_CODES,
  resolvePlatformStopPaths
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  classifyToolOrCliFault,
  isBenignNonFaultError
} from '../src/host/services/incident-reporter.js'
import {
  buildHumanLikeActionPacing,
  buildHumanLikeLiepinByAction,
  classifyPlatformSignal,
  DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
  DEFAULT_AUTO_RECONCILE_DELAY_MS,
  extractErrorFields,
  HUMAN_LIKE_ACTION_PACING_DEFAULT,
  isProtectiveCooldownCode,
  LIEPIN_AUTO_MARK_READ_MAX_TIMEOUT_MS,
  LIEPIN_PACING_ACTIONS,
  NodeCliRunner,
  parsePacingProgressLine,
  upgradeLegacyWorkspaceActionPacing,
  type AutoMarkReadOutcome,
  type CliExecutionResult,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { DEFAULT_CHANNEL_REGISTRY } from '../src/shared/channels.js'
import type { BrowserSessionSnapshot, PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item290-'): Promise<string> {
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

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/152.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-290', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'lt_auth', value: 'lt-290', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-290', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

function okResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: classifyPlatformSignal('liepin', '', 0, { ok: true }),
    durationMs: 5
  }
}

describe('Item #290 Phase 2B: Systemic Anti-Ban Hardening', () => {
  describe('1. P0-2: Partition closeAllConnections, 5~10s handover cooldown & zero overlapping locked probes', () => {
    it('severs Electron partition connections on lock transitions and via POST /api/recruiting/channels/:platform/disconnect-webview across all 4 platforms', async () => {
      const dir = await makeTempDir('dsh-290-disconnect-')
      const disconnectedPartitions: string[] = []
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'liepin.json'),
        platformStateRoot: path.join(dir, 'state'),
        hrWorkspace: dir,
        disconnectPartitionConnections: (partition) => {
          disconnectedPartitions.push(partition)
          return true
        },
        sleep: async () => undefined
      })

      const router = createRecruitingHttpRouter({
        configStore: new ConfigStore({ hrWorkspace: dir }),
        coordinator,
        zhiyuClient: new ZhiyuClient({
          origin: 'https://zhiyu.ciqtek.com',
          secretStore: new SecretStore({ storageDir: path.join(dir, 'secrets') })
        })
      })

      const platforms: PlatformId[] = ['liepin', 'boss', 'zhilian', '51job']
      for (const platform of platforms) {
        const res = await router.handleRequest({
          method: 'POST',
          path: `/api/recruiting/channels/${platform}/disconnect-webview`,
          body: {}
        })
        expect(res.status).toBe(200)
        const body = res.body as {
          ok: boolean
          data: { partition: string; disconnected: boolean; mode: string }
        }
        expect(body.ok).toBe(true)
        expect(body.data.partition).toBe(`persist:dsh-recruit-${platform}`)
        expect(body.data.disconnected).toBe(true)
        expect(body.data.mode).toBe('injected')
      }
      expect(disconnectedPartitions).toEqual([
        'persist:dsh-recruit-liepin',
        'persist:dsh-recruit-boss',
        'persist:dsh-recruit-zhilian',
        'persist:dsh-recruit-51job'
      ])

      // Graceful no-op in pure Node test runtime (and refuses non-recruiting partitions)
      const noopRes = await disconnectElectronPartitionConnections('persist:dsh-recruit-liepin')
      expect(noopRes).toEqual({
        partition: 'persist:dsh-recruit-liepin',
        disconnected: false,
        mode: 'noop'
      })
      const rejectedRes = await disconnectElectronPartitionConnections('persist:unrelated-partition')
      expect(rejectedRes.disconnected).toBe(false)
    })

    it('enforces 5~10s handover cooldown on human_gui -> ai_running before first CLI packet and skips overlapping whoami/quota probes while locked', async () => {
      const dir = await makeTempDir('dsh-290-handover-')
      let clockMs = 1_700_000_000_000
      const sleepCalls: number[] = []
      const eventOrder: string[] = []
      const disconnectedPartitions: string[] = []
      let whoamiCalls = 0
      let quotaCalls = 0

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'liepin.json'),
        platformStateRoot: path.join(dir, 'state'),
        hrWorkspace: dir,
        whoamiRetryDelayMs: 0,
        now: () => clockMs,
        sleep: async (ms) => {
          sleepCalls.push(ms)
          eventOrder.push(`sleep:${ms}`)
          clockMs += ms
        },
        disconnectPartitionConnections: (partition) => {
          disconnectedPartitions.push(partition)
          eventOrder.push(`disconnect:${partition}`)
          return true
        },
        protocolClients: {
          liepin: {
            whoami: async () => {
              whoamiCalls += 1
              eventOrder.push(`whoami:${whoamiCalls}`)
              return okResult({ accountName: '传感HR', accountId: 'lp-290' })
            },
            quota: async () => {
              quotaCalls += 1
              eventOrder.push(`quota:${quotaCalls}`)
              return okResult({ chatCredits: 50, resumeViewCredits: 20 })
            },
            abortActive: () => undefined
          }
        }
      })

      // Sync in human_gui first
      await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
      // Flush microtask background quota from human_gui sync
      await new Promise((r) => setTimeout(r, 10))
      eventOrder.length = 0
      sleepCalls.length = 0
      disconnectedPartitions.length = 0
      const whoamiBeforeEnter = whoamiCalls
      const quotaBeforeEnter = quotaCalls

      // Transition human_gui -> ai_running -> MUST disconnect partition AND sleep 5,000~10,000ms BEFORE whoami!
      const aiStatus = await coordinator.enterAiMode('liepin', { lockMode: 'manual_ai' })
      expect(aiStatus.state).toBe('ai_running')
      expect(aiStatus.officialViewLocked).toBe(true)
      expect(disconnectedPartitions).toContain('persist:dsh-recruit-liepin')
      expect(sleepCalls).toHaveLength(1)
      expect(sleepCalls[0]).toBeGreaterThanOrEqual(DEFAULT_HANDOVER_COOLDOWN_MIN_MS)
      expect(sleepCalls[0]).toBeLessThanOrEqual(DEFAULT_HANDOVER_COOLDOWN_MAX_MS)
      const disconnectIdx = eventOrder.findIndex((e) => e.startsWith('disconnect:'))
      const sleepIdx = eventOrder.findIndex((e) => e.startsWith('sleep:'))
      const whoamiIdx = eventOrder.findIndex((e) => e.startsWith('whoami:'))
      expect(disconnectIdx).toBeGreaterThanOrEqual(0)
      expect(sleepIdx).toBeGreaterThan(disconnectIdx)
      expect(whoamiIdx).toBeGreaterThan(sleepIdx)
      expect(whoamiCalls).toBe(whoamiBeforeEnter + 1)
      // Item #306: cached quota from human_gui sync (<30m) is reused without blocking enterAiMode
      expect(quotaCalls).toBe(quotaBeforeEnter)

      // While locked (ai_running): probeSlotStatusSafe & verifyHydratedSessionsLive MUST reuse cached status with 0 extra CLI calls!
      const whoamiLockedStart = whoamiCalls
      const quotaLockedStart = quotaCalls
      const cachedProbe = await coordinator.probeSlotStatusSafe('liepin')
      expect(cachedProbe.state).toBe('ai_running')
      expect(cachedProbe.accountName).toBe('传感HR')
      await coordinator.verifyHydratedSessionsLive()
      expect(whoamiCalls).toBe(whoamiLockedStart)
      expect(quotaCalls).toBe(quotaLockedStart)

      // Also verify acquireSessionTurnLock (sync path) arms 5~10s cooldown enforced by NodeCliRunner beforeExecuteSlotHook
      await coordinator.takeOverToHuman('liepin', { manualTakeover: false })
      sleepCalls.length = 0
      const cliRuns: string[] = []
      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'skills'),
        hrWorkspace: dir,
        beforeExecuteSlot: (_p, slotKey) => coordinator.waitForSlotExecutionReady(slotKey),
        executor: async ({ args }) => {
          cliRuns.push(args[1] ?? '')
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { jobs: [] } }), stderr: '' }
        }
      })
      coordinator.acquireSessionTurnLock('liepin')
      expect(coordinator.getStatus('liepin').state).toBe('ai_running')
      await runner.channelJobs('liepin')
      expect(sleepCalls).toHaveLength(1)
      expect(sleepCalls[0]).toBeGreaterThanOrEqual(5_000)
      expect(sleepCalls[0]).toBeLessThanOrEqual(10_000)
      expect(cliRuns).toEqual(['jobs'])
    })
  })

  describe('2. P0-3: Strict autoMarkRead & auto-reconcile gating (zero cross-action bursts)', () => {
    it('skips autoMarkRead on replayed:true, duplicatePrevented:true, outbound writes (request-attachment/send/greet), empty/outbound-only history, and allows only confirmed unread inbound history/download with Liepin pacing headroom', async () => {
      const recordedCalls: Array<{
        platform: string
        subcommand: string
        timeoutMs: number
        maxTimeoutMs?: number
      }> = []

      const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
        const entry = args[0] ?? ''
        const platMatch = /recruit-(liepin|boss|zhilian|51job)\.mjs/.exec(entry)
        const platform = platMatch?.[1] ?? 'unknown'
        const subcommand = args[1] ?? ''
        recordedCalls.push({ platform, subcommand, timeoutMs, maxTimeoutMs })

        if (subcommand === 'history') {
          if (args.includes('lp_empty')) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: '' }
          }
          if (args.includes('lp_outbound_only')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { messages: [{ id: 'm1', direction: 'outbound', isSelf: true }] }
              }),
              stderr: ''
            }
          }
          if (args.includes('lp_already_read')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { messages: [{ id: 'm1', direction: 'inbound', read: true }] }
              }),
              stderr: ''
            }
          }
          if (args.includes('lp_replayed')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  replayed: true,
                  messages: [{ id: 'm1', direction: 'inbound', unread: true }]
                }
              }),
              stderr: ''
            }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { messages: [{ id: 'm-in', direction: 'inbound', unread: true }] }
            }),
            stderr: ''
          }
        }
        if (subcommand === 'download') {
          let inputPayload: Record<string, unknown> | null = null
          const inpIdx = args.indexOf('--input')
          if (inpIdx >= 0 && args[inpIdx + 1]) {
            try {
              inputPayload = JSON.parse(await fs.readFile(args[inpIdx + 1], 'utf8')) as Record<
                string,
                unknown
              >
            } catch {
              inputPayload = null
            }
          }
          if (args.includes('lp_dup') || inputPayload?.candidateRef === 'lp_dup') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: { duplicatePrevented: true, savedPath: '/tmp/dup.pdf' }
              }),
              stderr: ''
            }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { savedPath: '/tmp/resume.pdf' } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { status: 'confirmed' } }), stderr: '' }
      }

      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: '/tmp/mock-ws',
        autoMarkRead: true,
        autoMarkReadDedupMs: 0,
        executor
      })

      // 1. Outbound writes MUST NEVER trigger autoMarkRead
      const reqAtt = await runner.channelRequestAttachment('liepin', {
        execute: true,
        input: { candidateRef: 'lp_out_1' }
      })
      expect((reqAtt.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'outbound_write_skipped'
      )

      const sendRes = await runner.channelSend('liepin', {
        execute: true,
        input: { candidateRef: 'lp_out_2', message: '您好' }
      })
      expect((sendRes.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'outbound_write_skipped'
      )

      await runner.channelGreet('liepin', {
        execute: true,
        input: { candidateRef: 'lp_out_3', jobId: 'j1', greetingText: '您好' }
      })

      // 2. Replayed / duplicatePrevented MUST NEVER trigger autoMarkRead
      const replayedHist = await runner.channelHistory('liepin', { candidateRef: 'lp_replayed' })
      expect((replayedHist.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'replayed_or_duplicate'
      )
      const dupDl = await runner.channelDownload('liepin', {
        candidateRef: 'lp_dup',
        execute: true
      })
      expect((dupDl.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'replayed_or_duplicate'
      )

      // 3. History reads MUST NEVER mark-read under Item #404 (prevents clearing unread badges before download/reply!)
      const emptyHist = await runner.channelHistory('liepin', { candidateRef: 'lp_empty' })
      expect((emptyHist.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'history_read_does_not_mark_read'
      )
      const outHist = await runner.channelHistory('liepin', { candidateRef: 'lp_outbound_only' })
      expect((outHist.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'history_read_does_not_mark_read'
      )
      const readHist = await runner.channelHistory('liepin', { candidateRef: 'lp_already_read' })
      expect((readHist.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'history_read_does_not_mark_read'
      )

      // Zero mark-read calls so far!
      expect(recordedCalls.filter((c) => c.subcommand === 'mark-read')).toHaveLength(0)

      // 4. History still never marks read even on unread inbound; genuine download DOES mark read with Liepin pacing-aware ceiling (25s idle / 90s max)!
      const unreadHist = await runner.channelHistory('liepin', { candidateRef: 'lp_unread' })
      expect((unreadHist.data?.autoMarkRead as AutoMarkReadOutcome).attempted).toBe(false)
      expect((unreadHist.data?.autoMarkRead as AutoMarkReadOutcome).skippedReason).toBe(
        'history_read_does_not_mark_read'
      )
      const realDl = await runner.channelDownload('liepin', {
        candidateRef: 'lp_real_dl',
        execute: true
      })
      expect((realDl.data?.autoMarkRead as AutoMarkReadOutcome).attempted).toBe(true)

      const lpMarks = recordedCalls.filter(
        (c) => c.platform === 'liepin' && c.subcommand === 'mark-read'
      )
      expect(lpMarks).toHaveLength(1)
      for (const m of lpMarks) {
        expect(m.timeoutMs).toBe(DEFAULT_AUTO_MARK_READ_TIMEOUT_MS)
        expect(m.maxTimeoutMs).toBe(LIEPIN_AUTO_MARK_READ_MAX_TIMEOUT_MS)
      }
    })

    it('never bursts auto-reconcile 2.5s after clean or normal submitted greet, and only reconciles after ambiguous/unknown submission with global pacing delay', async () => {
      const subcommands: string[] = []
      const sleepDelays: number[] = []
      let scenario: 'clean_ok' | 'submitted_normal' | 'submitted_or_unknown' = 'clean_ok'

      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: '/tmp/mock-ws',
        autoReconcile: true,
        sleep: async (ms) => {
          sleepDelays.push(ms)
        },
        executor: async ({ args }) => {
          const sub = args[1] ?? ''
          subcommands.push(sub)
          if (sub === 'reconcile') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { status: 'confirmed' } }),
              stderr: ''
            }
          }
          if (scenario === 'clean_ok') {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, data: { status: 'confirmed', greeted: true } }),
              stderr: ''
            }
          }
          if (scenario === 'submitted_normal') {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                data: { status: 'submitted' },
                error: { code: 'ACTION_RESULT_UNCONFIRMED', message: '已提交待异步确认' }
              }),
              stderr: ''
            }
          }
          return {
            exitCode: 4,
            stdout: JSON.stringify({
              ok: false,
              data: { status: 'submitted_or_unknown', hasSubmission: true },
              error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '写入结果未知' }
            }),
            stderr: ''
          }
        }
      })

      // Case 1: Clean succeeded greet -> ZERO reconcile
      scenario = 'clean_ok'
      await runner.channelGreet('liepin', {
        execute: true,
        requestId: 'req_greet_ok_1',
        input: { candidateRef: 'lp_1', jobId: 'j1', greetingText: '您好' }
      })
      expect(subcommands).toEqual(['greet'])
      expect(sleepDelays).toEqual([])

      // Case 2: Async submitted without unknown/ambiguous failure -> ZERO 2.5s burst reconcile!
      subcommands.length = 0
      scenario = 'submitted_normal'
      await runner.channelGreet('liepin', {
        execute: true,
        requestId: 'req_greet_sub_2',
        input: { candidateRef: 'lp_2', jobId: 'j1', greetingText: '您好' }
      })
      expect(subcommands).toEqual(['greet'])
      expect(sleepDelays).toEqual([])

      // Case 3: Genuine ambiguous/unknown submission (exitCode=4 / submitted_or_unknown) -> waits global pacing delay (>= 20s), then runs read-only reconcile once
      subcommands.length = 0
      scenario = 'submitted_or_unknown'
      const recon = await runner.channelGreet('liepin', {
        execute: true,
        requestId: 'req_greet_unk_3',
        input: { candidateRef: 'lp_3', jobId: 'j1', greetingText: '您好' }
      })
      expect(recon.ok).toBe(true)
      expect(subcommands).toEqual(['greet', 'reconcile'])
      expect(sleepDelays).toEqual([DEFAULT_AUTO_RECONCILE_DELAY_MS])
      expect(DEFAULT_AUTO_RECONCILE_DELAY_MS).toBeGreaterThanOrEqual(20_000)
    })
  })

  describe('3. P0-1 / P1-1 / P1-2: byAction top-level alignment, LIEPIN_REJECTED risk guardrail, protective cooldowns & post-clear 15~30s cooldown', () => {
    it('writes top-level pacing.byAction (never nested under pacing.actionPacing.byAction) and smoothly migrates legacy misplaced random configs without clobbering custom rules', async () => {
      // Direct helper check: buildHumanLikeActionPacing strips nested byAction
      const builtAction = buildHumanLikeActionPacing({
        mode: 'fixed',
        intervalMs: 15_000,
        byAction: { greet: { mode: 'random', minMs: 35_000, maxMs: 70_000 } }
      })
      expect(builtAction.mode).toBe('random')
      expect(builtAction.byAction).toBeUndefined()
      const builtByAction = buildHumanLikeLiepinByAction(undefined, {
        greet: { mode: 'random', minMs: 35_000, maxMs: 70_000 },
        'job-online': { mode: 'random', minMs: 30_000, maxMs: 60_000 }
      })
      expect(builtByAction.greet).toEqual({
        mode: 'random',
        minMs: 35_000,
        maxMs: 70_000,
        serial: true
      })
      expect(builtByAction['job-online']).toBeUndefined()
      expect(builtByAction['request-attachment']).toEqual(
        HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction['request-attachment']
      )

      // Live hydration migration: sensors/chuangan Neo style config ALREADY mode='random' with misplaced pacing.actionPacing.byAction!
      const dir = await makeTempDir('dsh-290-byaction-')
      const cfgPath = path.join(dir, '招聘配置', 'liepin', '当前配置.json')
      await fs.mkdir(path.dirname(cfgPath), { recursive: true })
      await fs.writeFile(
        cfgPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            pacing: {
              actionPacing: {
                mode: 'random',
                minMs: 20_000,
                maxMs: 45_000,
                serial: true,
                from: 'action-started',
                byAction: {
                  greet: { mode: 'random', minMs: 38_000, maxMs: 72_000 },
                  'request-attachment': { mode: 'random', minMs: 28_000, maxMs: 58_000 },
                  'illegal-key': { mode: 'random', minMs: 10_000, maxMs: 20_000 }
                }
              }
            }
          },
          null,
          2
        ),
        'utf8'
      )

      const migrated = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
      expect(migrated.upgraded).toBe(true)
      const after = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
        pacing: {
          actionPacing: Record<string, unknown>
          byAction: Record<string, unknown>
        }
      }
      expect(after.pacing.actionPacing.byAction).toBeUndefined()
      expect(after.pacing.byAction.greet).toEqual({
        mode: 'random',
        minMs: 38_000,
        maxMs: 72_000,
        serial: true
      })
      expect(after.pacing.byAction['request-attachment']).toEqual({
        mode: 'random',
        minMs: 28_000,
        maxMs: 58_000,
        serial: true
      })
      expect(after.pacing.byAction['illegal-key']).toBeUndefined()
      expect(after.pacing.byAction.send).toEqual(HUMAN_LIKE_ACTION_PACING_DEFAULT.byAction.send)

      // Second run is a clean idempotent no-op
      const second = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
      expect(second.upgraded).toBe(false)
      expect(second.reason).toBe('already_random')
    })

    it('classifies LIEPIN_REJECTED as risk_blocked (isRiskBlocked: true) with sanitized upstream diagnostics, enforces 15~30s post-clear cooldown without slamming whoami, and classifies LIEPIN_SAFETY_BUDGET_REACHED / LIEPIN_TRANSPORT_COOLDOWN as benign protective cooldowns', async () => {
      // 1. LIEPIN_REJECTED risk classification + sanitized upstream metadata
      expect(RISK_BLOCKING_HOLD_CODES.has('LIEPIN_REJECTED')).toBe(true)
      expect(isRiskBlockingHoldCode('LIEPIN_REJECTED')).toBe(true)

      const rejectedPayload = {
        ok: false,
        error: {
          code: 'LIEPIN_REJECTED',
          message: '猎聘接口拒绝访问',
          details: {
            httpStatus: 403,
            endpoint: 'https://api-lpt.liepin.com/api/com.liepin.rpo.resume?token=secret123',
            flag: 0,
            businessCode: 'SEC_40301',
            businessMsgSnippet: '访问异常，请完成安全验证 13800138000',
            hasSecInterceptHeader: true
          }
        }
      }
      const extracted = extractErrorFields(rejectedPayload)
      expect(extracted.errorMeta?.httpStatus).toBe(403)
      expect(extracted.errorMeta?.endpoint).toBe('api/com.liepin.rpo.resume')
      expect(extracted.errorMeta?.businessCode).toBe('SEC_40301')
      expect(extracted.errorMeta?.hasSecInterceptHeader).toBe(true)
      expect(extracted.errorMeta?.businessMsgSnippet).toContain('[REDACTED_PHONE]')
      expect(extracted.errorMeta?.businessMsgSnippet).not.toContain('13800138000')

      const rejectedSig = classifyPlatformSignal(
        'liepin',
        JSON.stringify(rejectedPayload),
        3,
        rejectedPayload
      )
      expect(rejectedSig.category).toBe('risk_blocked')
      expect(rejectedSig.isRiskBlocked).toBe(true)
      expect(rejectedSig.code).toBe('LIEPIN_REJECTED')
      expect(rejectedSig.chineseReason).toContain('HTTP=403')
      expect(rejectedSig.chineseReason).toContain('secIntercept=true')

      // incident-reporter: LIEPIN_REJECTED is NOT a benign skip
      expect(isBenignNonFaultError('LIEPIN_REJECTED', '')).toBe(false)

      // 2. LIEPIN_SAFETY_BUDGET_REACHED & LIEPIN_TRANSPORT_COOLDOWN -> protective cooldown (NOT risk_blocked, NOT workspace_or_config, 0 incident bugs!)
      for (const code of ['LIEPIN_SAFETY_BUDGET_REACHED', 'LIEPIN_TRANSPORT_COOLDOWN'] as const) {
        expect(isProtectiveCooldownCode(code)).toBe(true)
        const payload = {
          ok: false,
          error: {
            code,
            message: '防封安全限流触发',
            details: { cooldownUntil: '2026-12-14T19:30:00+08:00' }
          }
        }
        const sig = classifyPlatformSignal('liepin', JSON.stringify(payload), 3, payload)
        expect(sig.isRiskBlocked).toBe(false)
        expect(sig.category).toBe('business_error')
        expect(sig.code).toBe(code)
        expect(sig.chineseReason).toContain('2026-12-14T19:30:00+08:00')
        expect(isBenignNonFaultError(code, sig.chineseReason)).toBe(true)
        expect(
          classifyToolOrCliFault({
            platform: 'liepin',
            errorCode: code,
            errorMessage: sig.chineseReason,
            exitCode: 3
          })
        ).toBeNull()
      }

      // 3. Clearing a LIEPIN_REJECTED hold enforces 15~30s postClearCooldownUntil and blocks instant whoami slam!
      const dir = await makeTempDir('dsh-290-postclear-')
      const stateRoot = path.join(dir, 'state')
      const stopPaths = resolvePlatformStopPaths('liepin', stateRoot)
      await fs.mkdir(path.dirname(stopPaths.stopFile), { recursive: true })
      await fs.writeFile(
        stopPaths.stopFile,
        JSON.stringify({
          signal: 'LIEPIN_REJECTED',
          httpStatus: 403,
          endpoint: 'api/com.liepin.rpo.resume',
          businessCode: 'SEC_40301',
          businessMsgSnippet: '访问异常请验证',
          hasSecInterceptHeader: true,
          observedAt: '2026-12-14T09:52:50.834Z'
        }),
        'utf8'
      )

      let clockMs = 1_700_000_000_000
      let whoamiCount = 0
      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'skills'),
        hrWorkspace: dir,
        executor: async ({ args }) => {
          if (args[1] === 'whoami') whoamiCount += 1
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: 'HR-290', accountId: 'lp-290' } }),
            stderr: ''
          }
        }
      })
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'liepin.json'),
        platformStateRoot: stateRoot,
        hrWorkspace: dir,
        now: () => clockMs,
        sleep: async () => undefined,
        protocolClients: {
          liepin: createPlatformProtocolClient(runner, 'liepin')
        }
      })
      runner.setBeforeExecuteSlotHook((_p, slotKey) =>
        coordinator.waitForSlotExecutionReady(slotKey)
      )

      const cleared = await coordinator.clearPlatformStopAndVerify('liepin', {
        snapshot: VALID_LIEPIN_SNAPSHOT
      })
      expect(cleared.archived).toBe(true)
      expect(whoamiCount).toBe(0) // ZERO instant 386ms whoami slam!
      expect(cleared.postClearCooldownUntil).toBeTruthy()
      const remMs = coordinator.getPostClearCooldownRemainingMs('liepin')
      expect(remMs).toBeGreaterThanOrEqual(DEFAULT_POST_CLEAR_COOLDOWN_MIN_MS)
      expect(remMs).toBeLessThanOrEqual(DEFAULT_POST_CLEAR_COOLDOWN_MAX_MS)

      // Attempting enterAiMode or CLI probe during cooldown MUST fail with POST_CLEAR_COOLDOWN_ACTIVE (0 network calls!)
      await expect(coordinator.enterAiMode('liepin')).rejects.toThrow(/POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/)
      await expect(runner.whoami()).rejects.toThrow(/POST_CLEAR_COOLDOWN_ACTIVE|静默冷静期/)
      expect(whoamiCount).toBe(0)

      // After 31s elapses, cooldown clears and operations resume normally
      clockMs += 31_000
      expect(coordinator.getPostClearCooldownRemainingMs('liepin')).toBe(0)
      await runner.whoami()
      expect(whoamiCount).toBe(1)

      // 4. formatChannelSyncStatus renders calm protective cooldown pill
      const pill = formatChannelSyncStatus(
        'liepin',
        {
          platform: 'liepin',
          state: 'human_gui',
          accountName: 'HR-290',
          accountId: 'lp-290',
          companyName: null,
          quotaSummary: null,
          interventionReason: null,
          interventionCode: null,
          workspaceWarning: {
            code: 'LIEPIN_SAFETY_BUDGET_REACHED',
            message: '已触发防封安全限流保护，自动暂停至 2026-12-14T20:00:00+08:00',
            isProtectiveCooldown: true,
            cooldownUntil: '2026-12-14T20:00:00+08:00'
          },
          aiStartedAt: null,
          lastSyncedAt: '2026-12-14T09:00:00.000Z',
          officialViewLocked: false,
          protocolAllowed: false,
          sessionTurnActive: false,
          updatedAt: '2026-12-14T09:00:00.000Z'
        },
        false,
        null
      )
      expect(pill.text).toContain('防封冷静保护中')
    })

    it('preserves Item #279 invariant: ZERO <= 15 BOSS online resume cap in system prompt or runner', () => {
      expect(RECRUITING_SYSTEM_PROMPT).not.toMatch(/不超过\s*15\s*份/)
      expect(RECRUITING_SYSTEM_PROMPT).not.toMatch(/最多\s*15\s*份/)
      // SSR smoke check on ChannelBrowserTab renders cleanly without mounting any <webview>
      const dummyClient = {
        getChannels: vi.fn(async () => ({
          descriptors: [...DEFAULT_CHANNEL_REGISTRY],
          statuses: []
        }))
      } as unknown as RecruitingApiClient
      const html = renderToStaticMarkup(
        createElement(ChannelBrowserTab, { apiClient: dummyClient, singlePlatform: 'boss' })
      )
      expect(html).not.toContain('<webview')
    })
  })

  describe('Phase 2C Cross-Repo Contract Parity (recruiting-skills @ ce23b007022a)', () => {
    it('parses Liepin sub_request_pacing and post_clear_cooldown stderr progress events for timeout renewal', () => {
      const subReq = parsePacingProgressLine(
        JSON.stringify({
          event: 'progress',
          kind: 'sub_request_pacing',
          waitMs: 2800,
          plannedMs: 2800,
          action: 'resume',
          phase: 'between_http'
        })
      )
      expect(subReq).toMatchObject({
        kind: 'sub_request_pacing',
        waitMs: 2800,
        plannedMs: 2800,
        action: 'resume',
        phase: 'between_http'
      })

      const postClear = parsePacingProgressLine(
        JSON.stringify({
          event: 'progress',
          kind: 'post_clear_cooldown',
          waitMs: 18_500,
          plannedMs: 18_500,
          action: 'whoami',
          phase: 'before_http'
        })
      )
      expect(postClear).toMatchObject({
        kind: 'post_clear_cooldown',
        waitMs: 18_500,
        plannedMs: 18_500,
        action: 'whoami',
        phase: 'before_http'
      })
    })

    it('validates upgraded and migrated Liepin pacing.byAction 1:1 against workspace-contract.schema.json (serial: true + legal action keys)', async () => {
      // Every entry in LIEPIN_PACING_ACTIONS must be in the bundled Liepin workspace-contract.schema.json whitelist (no illegal "favorite")
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has('favorite')).toBe(false)
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has('favorite-groups')).toBe(true)
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has('favorite-add')).toBe(true)
      expect((LIEPIN_PACING_ACTIONS as ReadonlySet<string>).has('favorite-remove')).toBe(true)

      const dir = await makeTempDir('dsh-290-schema-parity-')
      const cfgPath = path.join(dir, '招聘配置', 'liepin', '当前配置.json')
      await fs.mkdir(path.dirname(cfgPath), { recursive: true })
      await fs.writeFile(
        cfgPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            platform: 'liepin',
            workspaceId: 'ws-290-schema',
            account: { expectedUserId: 'u-1', companyId: 'c-1', imId: 'im-1' },
            positions: [],
            budgets: { view: 10, greet: 10, send: 10, request: 10, collect: 10 },
            authorization: null,
            paths: {
              dataRoot: '招聘档案/liepin',
              downloads: '招聘档案/liepin/原件',
              reports: '招聘档案/liepin/报告'
            },
            sessionCache: path.join(dir, 'liepin-session.json'),
            pacing: {
              actionPacing: {
                mode: 'fixed',
                intervalMs: 15000,
                byAction: {
                  greet: { mode: 'random', minMs: 42000, maxMs: 78000 },
                  favorite: { mode: 'random', minMs: 20000, maxMs: 40000 }
                }
              }
            }
          },
          null,
          2
        ),
        'utf8'
      )

      const res = await upgradeLegacyWorkspaceActionPacing(dir, 'liepin')
      expect(res.upgraded).toBe(true)
      const upgraded = JSON.parse(await fs.readFile(cfgPath, 'utf8')) as {
        pacing: {
          actionPacing: Record<string, unknown>
          byAction: Record<string, Record<string, unknown>>
        }
      }
      expect(upgraded.pacing.actionPacing.serial).toBe(true)
      expect(upgraded.pacing.actionPacing.byAction).toBeUndefined()
      expect(upgraded.pacing.byAction.favorite).toBeUndefined()
      expect(upgraded.pacing.byAction.greet).toEqual({
        mode: 'random',
        minMs: 42000,
        maxMs: 78000,
        serial: true
      })

      // Load real bundled workspace-contract.schema.json & runtime readWorkspace/checkWorkspace when bundled vendor exists
      const schemaPath = path.resolve(
        process.cwd(),
        'vendor/recruiting-skills/packages/liepin/schemas/workspace-contract.schema.json'
      )
      const hasBundledSchema = await fs
        .access(schemaPath)
        .then(() => true)
        .catch(() => false)
      if (hasBundledSchema) {
        const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8')) as {
          properties: {
            pacing: {
              properties: {
                byAction: {
                  propertyNames: { enum: string[] }
                }
              }
            }
          }
        }
        const allowedSchemaActions = new Set(
          schema.properties.pacing.properties.byAction.propertyNames.enum
        )
        for (const action of LIEPIN_PACING_ACTIONS) {
          expect(allowedSchemaActions.has(action)).toBe(true)
        }
        for (const [action, rule] of Object.entries(upgraded.pacing.byAction)) {
          expect(allowedSchemaActions.has(action)).toBe(true)
          expect(rule.mode).toBe('random')
          expect(rule.serial).toBe(true)
          expect(typeof rule.minMs).toBe('number')
          expect(typeof rule.maxMs).toBe('number')
        }
        const workspaceModPath = path.resolve(
          process.cwd(),
          'vendor/recruiting-skills/packages/liepin/scripts/workspace.mjs'
        )
        const wsMod = (await import(workspaceModPath)) as {
          readWorkspace: (opts: { root: string }) => Promise<Record<string, unknown>>
          checkWorkspace: (opts: { root: string }) => Promise<{
            platform: string
            pacing: { byAction: Record<string, unknown> }
          }>
        }
        const loadedCfg = await wsMod.readWorkspace({ root: dir })
        expect(loadedCfg.platform).toBe('liepin')
        const checked = await wsMod.checkWorkspace({ root: dir })
        expect(checked.platform).toBe('liepin')
        expect(checked.pacing.byAction.greet).toBeTruthy()
        expect(checked.pacing.byAction.favorite).toBeUndefined()
      } else {
        for (const rule of Object.values(upgraded.pacing.byAction)) {
          expect(rule.mode).toBe('random')
          expect(rule.serial).toBe(true)
          expect(typeof rule.minMs).toBe('number')
          expect(typeof rule.maxMs).toBe('number')
        }
      }
    })

    it('extracts full envelope details (setCookieNames, non-numeric flag, safety budget telemetry) and hold.diagnostics parity', async () => {
      // 1. LIEPIN_REJECTED envelope with setCookieNames & boolean/string flag
      const rejectedPayload = {
        ok: false,
        status: 'failed',
        error: {
          code: 'LIEPIN_REJECTED',
          message: 'Upstream rejected request',
          details: {
            httpStatus: 200,
            endpoint: '/api/com.liepin.h.im.send-msg',
            flag: '0',
            businessCode: '40003',
            businessMsgSnippet: '访问异常，请稍后再试',
            hasSecInterceptHeader: true,
            setCookieNames: ['__tlog', 'UniqueKey', 'acw_tc']
          }
        }
      }
      const extracted = extractErrorFields(rejectedPayload)
      expect(extracted.errorMeta?.httpStatus).toBe(200)
      expect(extracted.errorMeta?.endpoint).toBe('api/com.liepin.h.im.send-msg')
      expect(extracted.errorMeta?.flag).toBe('0')
      expect(extracted.errorMeta?.businessCode).toBe('40003')
      expect(extracted.errorMeta?.hasSecInterceptHeader).toBe(true)
      expect(extracted.errorMeta?.setCookieNames).toEqual(['__tlog', 'UniqueKey', 'acw_tc'])

      // 2. LIEPIN_SAFETY_BUDGET_REACHED envelope (exitCode 3 + full safety-budget details)
      const budgetPayload = {
        ok: false,
        status: 'blocked',
        error: {
          code: 'LIEPIN_SAFETY_BUDGET_REACHED',
          message: '安全限流',
          details: {
            reason: 'http_per_10min',
            window: '10m',
            limit: 18,
            observed: 18,
            retryAfterMs: 360_000,
            cooldownUntil: '2026-12-14T20:15:00.000Z',
            isSafetyCooldown: true
          }
        }
      }
      const budgetFields = extractErrorFields(budgetPayload)
      expect(budgetFields.errorMeta?.reason).toBe('http_per_10min')
      expect(budgetFields.errorMeta?.window).toBe('10m')
      expect(budgetFields.errorMeta?.limit).toBe(18)
      expect(budgetFields.errorMeta?.observed).toBe(18)
      expect(budgetFields.errorMeta?.retryAfterMs).toBe(360_000)
      expect(budgetFields.errorMeta?.cooldownUntil).toBe('2026-12-14T20:15:00.000Z')
      expect(budgetFields.errorMeta?.isSafetyCooldown).toBe(true)

      const budgetSignal = classifyPlatformSignal('liepin', '', 3, budgetPayload)
      expect(budgetSignal.isRiskBlocked).toBe(false)
      expect(budgetSignal.category).toBe('business_error')
      expect(budgetSignal.chineseReason).toContain('10m 18/18')
      expect(budgetSignal.chineseReason).toContain('2026-12-14T20:15:00.000Z')

      // Cross-platform safety cooldown & isSafetyCooldown flag never generate incident faults
      expect(isProtectiveCooldownCode('BOSS_SAFETY_BUDGET_REACHED')).toBe(true)
      expect(isProtectiveCooldownCode('ZHILIAN_TRANSPORT_COOLDOWN')).toBe(true)
      expect(isProtectiveCooldownCode('CUSTOM_CODE', { isSafetyCooldown: true })).toBe(true)
      expect(
        isBenignNonFaultError('BOSS_SAFETY_BUDGET_REACHED', 'safety budget', { isSafetyCooldown: true })
      ).toBe(true)
      expect(
        classifyToolOrCliFault({
          platform: 'liepin',
          errorCode: 'LIEPIN_SAFETY_BUDGET_REACHED',
          errorMessage: '安全限流',
          exitCode: 3,
          details: budgetPayload.error.details,
          errorMeta: budgetFields.errorMeta
        })
      ).toBeNull()

      // 3. Coordinator reads `state.hold.diagnostics` (matching recruiting-core/operations.mjs) and syncs CLI `postClearCooldownUntil`
      const dir = await makeTempDir('dsh-290-hold-diag-')
      const stateRoot = path.join(dir, 'state')
      const clockMs = Date.parse('2026-12-14T12:00:00.000Z')
      const cliUntilIso = '2026-12-14T12:00:28.000Z'
      const clearArgsSeen: string[][] = []
      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'skills'),
        hrWorkspace: dir,
        executor: async ({ args }) => {
          if (args.includes('clear-hold')) {
            clearArgsSeen.push(args)
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  status: 'cleared',
                  cleared: true,
                  postClearCooldownMs: 28_000,
                  postClearCooldownUntil: cliUntilIso
                }
              }),
              stderr: ''
            }
          }
          if (args.includes('doctor')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                data: {
                  account: {
                    hold: {
                      code: 'LIEPIN_REJECTED',
                      at: '2026-12-14T11:55:00.000Z',
                      diagnostics: {
                        httpStatus: 200,
                        endpoint: '/api/com.liepin.h.im.send-msg',
                        businessCode: '40003',
                        businessMsgSnippet: '访问异常，请稍后再试',
                        hasSecInterceptHeader: true,
                        setCookieNames: ['acw_tc']
                      }
                    }
                  }
                }
              }),
              stderr: ''
            }
          }
          return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
        }
      })

      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(dir, 'liepin.json'),
        platformStateRoot: stateRoot,
        hrWorkspace: dir,
        now: () => clockMs,
        sleep: async () => undefined,
        postClearCooldownRangeMs: [15_000, 15_000],
        protocolClients: {
          liepin: createPlatformProtocolClient(runner, 'liepin'),
          '51job': createPlatformProtocolClient(runner, '51job')
        }
      })

      // Doctor surfaces state.hold.diagnostics into interventionDetails
      const syncStatus = await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)
      expect(syncStatus.state).toBe('intervention_required')
      expect(syncStatus.interventionCode).toBe('LIEPIN_REJECTED')
      expect(syncStatus.interventionDetails).toMatchObject({
        httpStatus: 200,
        endpoint: '/api/com.liepin.h.im.send-msg',
        businessCode: '40003',
        hasSecInterceptHeader: true,
        setCookieNames: ['acw_tc']
      })

      // clearPlatformStopAndVerify passes --human-verified AND honors CLI's later postClearCooldownUntil (28s > local 15s)
      const cleared = await coordinator.clearPlatformStopAndVerify('liepin', {
        note: 'HR 已核验'
      })
      expect(clearArgsSeen.some((a) => a.includes('--human-verified'))).toBe(true)
      expect(cleared.postClearCooldownUntil).toBe(cliUntilIso)
      expect(coordinator.getPostClearCooldownRemainingMs('liepin')).toBe(28_000)

      // 51job clearPlatformStopAndVerify also invokes workspace clear-hold --human-verified
      clearArgsSeen.length = 0
      await coordinator.clearPlatformStopAndVerify('51job', { note: 'HR 已核验 51job' })
      expect(clearArgsSeen.some((a) => a.includes('clear-hold') && a.includes('--human-verified'))).toBe(
        true
      )
    })
  })
})

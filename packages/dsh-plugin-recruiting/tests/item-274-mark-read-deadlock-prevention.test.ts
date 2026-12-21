import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { classifyToolOrCliFault } from '../src/host/services/incident-reporter.js'
import {
  AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS,
  DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
  LIEPIN_AUTO_MARK_READ_MAX_TIMEOUT_MS,
  NodeCliRunner,
  classifyPlatformSignal,
  type AutoMarkReadOutcome,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import type { BlockerAlertItem, ChannelReconcileStaleLockResult, PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item274-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #274 Phase 2B: autoMarkRead hardening, lock telemetry, watcher & bounded reconcile-stale-lock', () => {
  describe('1. autoMarkRead fault isolation, 25s timeout cap, 3-failure 10-min backoff & blocker exclusion', () => {
    it('bounds autoMarkRead timeout to 25s (ignoring 180s write & 300s platform floors), isolates failures, excludes from blocker watcher, and activates 10-min per-slot backoff after 3 failures', async () => {
      let clockMs = 1_700_000_000_000
      const recordedCalls: Array<{
        platform: string
        subcommand: string
        timeoutMs: number
        maxTimeoutMs?: number
      }> = []
      const observerEvents: Array<{
        platform: PlatformId
        subcommand?: string
        isAutoMarkRead?: boolean
        errorCode: string | null
      }> = []

      let failMarkRead = true
      const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
        const entry = args[0] ?? ''
        const platMatch = /recruit-(liepin|boss|zhilian|51job)\.mjs/.exec(entry)
        const platform = platMatch?.[1] ?? 'unknown'
        const subcommand =
          args[1] === 'communication' && args[2] ? `${args[1]} ${args[2]}` : (args[1] ?? '')
        recordedCalls.push({ platform, subcommand, timeoutMs, maxTimeoutMs })

        if (subcommand === 'mark-read' || subcommand === 'communication mark-read') {
          if (subcommand === 'communication mark-read' && args.includes('--out')) {
            return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { plan: 'ok' } }), stderr: '' }
          }
          if (failMarkRead) {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                status: 'failed',
                retryPolicy: 'retry-safe',
                error: { code: 'MARK_READ_FAILED', message: 'MQTT PUBACK timeout' }
              }),
              stderr: ''
            }
          }
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { readOk: true } }), stderr: '' }
        }

        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { messages: [{ id: 'm1' }] } }),
          stderr: ''
        }
      }

      const root = await makeTempDir('dsh-amr-backoff-')
      const configStore = new ConfigStore({
        hrWorkspace: path.join(root, 'ws'),
        platformStateRoot: path.join(root, 'state')
      })
      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: path.join(root, 'state'),
        graceWindowMs: 5,
        now: () => clockMs
      })
      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: path.join(root, 'ws'),
        autoMarkRead: true,
        autoMarkReadDedupMs: 0,
        now: () => clockMs,
        executor
      })

      runner.setExecutionObserver((ev) => {
        observerEvents.push({
          platform: ev.platform,
          subcommand: ev.subcommand,
          isAutoMarkRead: ev.isAutoMarkRead,
          errorCode: ev.result.errorCode
        })
        watcher.observeToolOrCliBlocker({
          platform: ev.platform,
          errorCode: ev.result.errorCode,
          errorMessage: ev.result.errorMessage,
          isAutoMarkRead: ev.isAutoMarkRead
        })
      })

      // 1st, 2nd, 3rd consecutive failures on BOSS (verified downloads trigger autoMarkRead under Item #404)
      const r1 = await runner.channelDownload('boss', { uid: 'u1', execute: true })
      const r2 = await runner.channelDownload('boss', { uid: 'u2', execute: true })
      const r3 = await runner.channelDownload('boss', { uid: 'u3', execute: true })

      expect(r1.ok).toBe(true)
      expect(r2.ok).toBe(true)
      expect(r3.ok).toBe(true)
      expect((r1.data?.autoMarkRead as AutoMarkReadOutcome).ok).toBe(false)
      expect((r2.data?.autoMarkRead as AutoMarkReadOutcome).ok).toBe(false)
      expect((r3.data?.autoMarkRead as AutoMarkReadOutcome).ok).toBe(false)

      // Every autoMarkRead subprocess keeps 25_000ms stall baseline while allowing pacing progress
      // heartbeats up to 90_000ms (never 180_000ms or 300_000ms static floors!)
      const bossMarkCalls = recordedCalls.filter((c) => c.platform === 'boss' && c.subcommand === 'mark-read')
      expect(bossMarkCalls).toHaveLength(3)
      for (const mc of bossMarkCalls) {
        expect(mc.timeoutMs).toBe(DEFAULT_AUTO_MARK_READ_TIMEOUT_MS)
        expect(mc.maxTimeoutMs).toBe(AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS)
      }

      // Observer saw isAutoMarkRead: true and blocker watcher raised ZERO alerts!
      expect(observerEvents.filter((e) => e.platform === 'boss').every((e) => e.isAutoMarkRead === true)).toBe(true)
      expect(watcher.listActiveAlerts()).toHaveLength(0)

      // 4th call on BOSS is paused by 10-min backoff (zero mark-read CLI spawned, primary action still succeeds!)
      expect(runner.getAutoMarkReadBackoffState('boss').isPaused).toBe(true)
      const r4 = await runner.channelDownload('boss', { uid: 'u4', execute: true })
      expect(r4.ok).toBe(true)
      expect(r4.data?.autoMarkRead).toEqual({
        attempted: false,
        ok: false,
        platform: 'boss',
        targetId: 'u4',
        skippedReason: 'backoff_paused'
      })
      expect(recordedCalls.filter((c) => c.platform === 'boss' && c.subcommand === 'mark-read')).toHaveLength(3)

      // Liepin & Zhilian slots are unaffected by BOSS backoff AND also cap timeout to 25s!
      const lpRes = await runner.channelDownload('liepin', { candidateRef: 'lp_1', execute: true })
      const zlRes = await runner.channelDownload('zhilian', { uid: '1199274001', execute: true })
      expect(lpRes.ok).toBe(true)
      expect(zlRes.ok).toBe(true)
      const lpMark = recordedCalls.find((c) => c.platform === 'liepin' && c.subcommand === 'mark-read')
      const zlMark = recordedCalls.find(
        (c) => c.platform === 'zhilian' && c.subcommand === 'communication mark-read'
      )
      expect(lpMark?.timeoutMs).toBe(25_000)
      expect(lpMark?.maxTimeoutMs).toBe(LIEPIN_AUTO_MARK_READ_MAX_TIMEOUT_MS)
      expect(zlMark?.timeoutMs).toBe(25_000)
      expect(zlMark?.maxTimeoutMs).toBe(AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS)

      // Advance clock past 10 min (600_000ms) & recover mark-read -> auto-resets backoff and succeeds!
      clockMs += 10 * 60_000 + 1
      failMarkRead = false
      const r5 = await runner.channelDownload('boss', { uid: 'u5', execute: true })
      expect(r5.ok).toBe(true)
      expect(r5.data?.autoMarkRead).toEqual({
        attempted: true,
        ok: true,
        platform: 'boss',
        targetId: 'u5'
      })
      expect(runner.getAutoMarkReadBackoffState('boss')).toEqual({
        consecutiveFailures: 0,
        pausedUntil: 0,
        isPaused: false
      })

      watcher.dispose()
    })
  })

  describe('2. Platform-aware error classification, Phase 2A lock details & incident-reporter mapping', () => {
    it('classifies WRITE_LOCK_PRESENT, UNRESOLVED_REQUEST_INTENT, ACCOUNT_LOCK_PRESENT, ACCOUNT_LOCK_UNRESOLVED, and UNRESOLVED_REQUESTS with structured zero-PII lockDetails and platform-aware exitCode=3', () => {
      const bossPayload = {
        ok: false,
        error: {
          code: 'WRITE_LOCK_PRESENT',
          message: '账号有进行中或中断的写操作；先核验平台结果和 account.lock',
          details: {
            lockFile: 'abcdef012345/account.lock',
            requestId: 'req_boss_accept_001',
            operation: 'accept-attachment',
            pid: 90062,
            pidAlive: false,
            startedAt: '2026-12-14T03:36:03.483Z',
            hasSubmission: false,
            receiptOutcome: 'unknown',
            idempotentAction: false
          }
        }
      }

      const bossSig = classifyPlatformSignal('boss', JSON.stringify(bossPayload), 3, bossPayload)
      expect(bossSig.category).toBe('workspace_or_config')
      expect(bossSig.code).toBe('WRITE_LOCK_PRESENT')
      expect(bossSig.chineseReason).toContain('operation=accept-attachment')
      expect(bossSig.chineseReason).toContain('requestId=req_boss_accept_001')
      expect(bossSig.chineseReason).toContain('pidAlive=false')
      expect(bossSig.chineseReason).toContain('hasSubmission=false')
      expect(bossSig.chineseReason).not.toContain('猎聘')
      expect(bossSig.remediation).not.toContain('猎聘')
      expect(bossSig.remediation).not.toContain('本机诊断')
      expect(bossSig.lockDetails).toEqual({
        lockFile: 'abcdef012345/account.lock',
        requestId: 'req_boss_accept_001',
        operation: 'accept-attachment',
        pid: 90062,
        pidAlive: false,
        startedAt: '2026-12-14T03:36:03.483Z',
        hasSubmission: false,
        receiptOutcome: 'unknown',
        idempotentAction: false
      })

      // Generic exitCode === 3 for BOSS / Zhilian / 51job must NEVER blame 猎聘
      const bossGeneric3 = classifyPlatformSignal('boss', 'SOME_UNEXPECTED_PRECONDITION', 3, null)
      expect(bossGeneric3.code).toBe('BOSS_PRECONDITION_BLOCKED')
      expect(bossGeneric3.chineseReason).toContain('BOSS直聘')
      expect(bossGeneric3.chineseReason).not.toContain('猎聘')
      expect(bossGeneric3.remediation).toContain('BOSS直聘')
      expect(bossGeneric3.remediation).not.toContain('猎聘')

      const zhilianGeneric3 = classifyPlatformSignal('zhilian', '', 3, null)
      expect(zhilianGeneric3.code).toBe('ZHILIAN_PRECONDITION_BLOCKED')
      expect(zhilianGeneric3.chineseReason).toContain('智联招聘')
      expect(zhilianGeneric3.chineseReason).not.toContain('猎聘')

      const job51Generic3 = classifyPlatformSignal('51job', '', 3, null)
      expect(job51Generic3.code).toBe('FIFTYONEJOB_PRECONDITION_BLOCKED')
      expect(job51Generic3.chineseReason).toContain('前程无忧')
      expect(job51Generic3.chineseReason).not.toContain('猎聘')

      // Zhilian UNRESOLVED_REQUEST_INTENT & all 5 codes classify in incident-reporter
      for (const lockCode of [
        'WRITE_LOCK_PRESENT',
        'UNRESOLVED_REQUESTS',
        'UNRESOLVED_REQUEST_INTENT',
        'ACCOUNT_LOCK_PRESENT',
        'ACCOUNT_LOCK_UNRESOLVED'
      ]) {
        const sig = classifyPlatformSignal('zhilian', lockCode, 3, {
          ok: false,
          error: { code: lockCode }
        })
        expect(sig.category).toBe('workspace_or_config')
        expect(sig.code).toBe(lockCode)

        const incident = classifyToolOrCliFault({
          platform: 'zhilian',
          errorCode: lockCode,
          errorMessage: `检测到 ${lockCode}`
        })
        expect(incident?.category).toBe('write_lock_stuck')
        expect(incident?.shouldReport).toBe(true)
      }
    })
  })

  describe('3. SpecialistBlockerWatcher BOSS <64-hex>/account.lock scan, mark-read suppression & accurate copy', () => {
    it('scans BOSS <64-hex>/account.lock + sibling intent/submission, reports exact operation without greet/diagnostics misattribution, and suppresses dead-PID mark-read', async () => {
      vi.useFakeTimers()
      const root = await makeTempDir('dsh-watcher-boss-')
      const workspace = path.join(root, 'workspace')
      const stateRoot = path.join(root, 'state')
      const botsDir = path.join(root, 'bots')
      const hexHash = 'a'.repeat(64)
      const bossJournalDir = path.join(stateRoot, 'boss-operations', hexHash)
      await fs.mkdir(bossJournalDir, { recursive: true })
      await writeJson(path.join(botsDir, 'bots.json'), {
        version: 1,
        bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', sessionId: 'sess-zp-test' }]
      })

      let clockMs = 1_700_000_000_000
      const delivered: BlockerAlertItem[] = []
      const configStore = new ConfigStore({ hrWorkspace: workspace, platformStateRoot: stateRoot })
      const watcher = new SpecialistBlockerWatcher({
        configStore,
        platformStateRoot: stateRoot,
        botsCacheDir: botsDir,
        now: () => clockMs,
        isPidAlive: () => false,
        graceWindowMs: 1_000,
        deliverToDispatcher: async ({ alert }) => {
          delivered.push(alert)
          return true
        }
      })
      await watcher.initializeBaseline()

      // Case A: Dead-PID mark-read inside BOSS <64-hex>/account.lock -> MUST be suppressed!
      await writeJson(path.join(bossJournalDir, 'account.lock'), {
        requestId: 'req_dead_mark_read',
        pid: 90062,
        startedAt: '2026-12-14T03:36:03.483Z'
      })
      await writeJson(path.join(bossJournalDir, 'req_dead_mark_read.intent.json'), {
        requestId: 'req_dead_mark_read',
        operation: 'mark-read'
      })

      await watcher.scanPlatformFilesOnce()
      await vi.advanceTimersByTimeAsync(1_500)
      expect(delivered).toHaveLength(0)
      expect(watcher.listActiveAlerts()).toHaveLength(0)

      // Case B: Dead-PID accept-attachment inside BOSS <64-hex>/account.lock (unknown receipt, hasSubmission: false) -> MUST detect & report accurate copy!
      await writeJson(path.join(bossJournalDir, 'account.lock'), {
        requestId: 'req_accept_att_99',
        pid: 90063,
        startedAt: '2026-12-14T03:40:00.000Z'
      })
      await writeJson(path.join(bossJournalDir, 'req_accept_att_99.intent.json'), {
        requestId: 'req_accept_att_99',
        operation: 'accept-attachment'
      })
      await writeJson(path.join(bossJournalDir, 'req_accept_att_99.receipt.json'), {
        requestId: 'req_accept_att_99',
        operation: 'accept-attachment',
        ok: false,
        outcome: 'unknown',
        effectConfirmed: false
      })

      clockMs += 5_000
      await watcher.scanPlatformFilesOnce()
      await vi.advanceTimersByTimeAsync(1_500)

      expect(delivered).toHaveLength(1)
      const alert = delivered[0]!
      expect(alert.source).toBe('write_lock_stuck')
      expect(alert.platform).toBe('boss')
      expect(alert.errorCode).toBe('STALE_WRITE_LOCK_DEAD_PID')
      expect(alert.summary).toContain('accept-attachment')
      expect(alert.summary).toContain('req_accept_att_99')
      expect(alert.summary).toContain('进程存活=否')
      expect(alert.summary).toContain('hasSubmission=false')
      // Zero misattribution!
      expect(alert.summary).not.toContain('打招呼')
      expect(alert.summary).not.toContain('索件')
      expect(alert.recommendedAction).not.toContain('运行一次本机诊断')
      expect(alert.recommendedAction).toContain('核对并安全清理残留锁')

      // Case C: Tool blocker observes WRITE_LOCK_PRESENT & UNRESOLVED_REQUEST_INTENT, ignores isAutoMarkRead
      watcher.observeToolOrCliBlocker({
        platform: 'boss',
        errorCode: 'WRITE_LOCK_PRESENT',
        errorMessage: 'auto mark-read ignored',
        isAutoMarkRead: true
      })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(delivered).toHaveLength(1)

      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: 'UNRESOLVED_REQUEST_INTENT',
        errorMessage: '智联存在未决写请求',
        lockDetails: {
          operation: 'send',
          requestId: 'req_zl_send_1',
          pidAlive: false,
          hasSubmission: true
        }
      })
      await vi.advanceTimersByTimeAsync(1_500)
      expect(delivered).toHaveLength(2)
      expect(delivered[1]!.errorCode).toBe('UNRESOLVED_REQUEST_INTENT')
      expect(delivered[1]!.summary).toContain('send')
      expect(delivered[1]!.summary).toContain('req_zl_send_1')
      expect(delivered[1]!.recommendedAction).not.toContain('本机诊断')

      watcher.dispose()
    })
  })

  describe('4. Multi-platform diagnostics & bounded POST /api/recruiting/channels/:platform/reconcile-stale-lock', () => {
    it('reports read-only health/locks across all 4 platforms without modifying disk locks', async () => {
      const root = await makeTempDir('dsh-diag-4p-')
      const ws = path.join(root, 'ws')
      const stateRoot = path.join(root, 'state')
      const skillsDir = path.join(root, 'skills')
      const liepinCli = path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs')
      await fs.mkdir(path.dirname(liepinCli), { recursive: true })
      await fs.writeFile(liepinCli, '// mock\n', 'utf8')

      // Plant a BOSS dead-PID accept-attachment lock in hashed subdir
      const hexDir = path.join(stateRoot, 'boss-operations', 'b'.repeat(64))
      await writeJson(path.join(hexDir, 'account.lock'), {
        requestId: 'req_boss_diag_1',
        pid: 999991,
        startedAt: '2026-12-14T03:00:00.000Z'
      })
      await writeJson(path.join(hexDir, 'req_boss_diag_1.intent.json'), {
        requestId: 'req_boss_diag_1',
        operation: 'accept-attachment'
      })

      const configStore = new ConfigStore({ hrWorkspace: ws, platformStateRoot: stateRoot })
      const secretStore = new SecretStore({ mode: 'memory' })
      const zhiyuClient = new ZhiyuClient({
        origin: 'https://zhiyu.example.test',
        secretStore,
        configStore
      })
      const mockExecutor: CommandExecutor = async ({ args }) => {
        if (args[0] === '-v') return { exitCode: 0, stdout: 'v24.14.1', stderr: '' }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { ready: true, issues: [] } }), stderr: '' }
      }
      const cliRunner = new NodeCliRunner({
        recruitingSkillsPath: skillsDir,
        hrWorkspace: ws,
        executor: mockExecutor
      })
      const coordinator = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
        hrWorkspace: ws,
        platformStateRoot: stateRoot,
        isPidAlive: () => false
      })

      const report = await runRecruitingDiagnostics({
        configStore,
        zhiyuClient,
        channelCoordinator: coordinator,
        cliRunner,
        executor: mockExecutor
      })

      const ids = report.items.map((i) => i.id)
      expect(ids).toEqual(['node', 'liepin_cli', 'zhiyu', 'liepin', 'boss', 'zhilian', '51job'])
      const bossItem = report.items.find((i) => i.id === 'boss')!
      expect(bossItem.status).toBe('fail')
      expect(bossItem.summary).toContain('accept-attachment')
      expect(bossItem.summary).toContain('req_boss_diag_1')
      expect(bossItem.remediation).toContain('只读诊断不会清除写锁')

      // Strictly read-only: account.lock is untouched!
      await expect(fs.access(path.join(hexDir, 'account.lock'))).resolves.toBeUndefined()
    })

    it('enforces ALL hard guardrails on POST /api/recruiting/channels/:platform/reconcile-stale-lock (positive mark-read/pre-submission settle, negative live PID 409, negative post-submission & post-dispatch unknown refuse)', async () => {
      const root = await makeTempDir('dsh-reconcile-lock-api-')
      const ws = path.join(root, 'ws')
      const stateRoot = path.join(root, 'state')
      const skillsDir = path.join(root, 'skills')
      const liepinCli = path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs')
      await fs.mkdir(path.dirname(liepinCli), { recursive: true })
      await fs.writeFile(liepinCli, '// mock\n', 'utf8')

      const cliCalls: Array<{ platform: string; args: string[] }> = []
      const livePids = new Set<number>([777777])

      const plugin = createRecruitingHostPlugin({
        hrWorkspace: ws,
        recruitingSkillsPath: skillsDir,
        platformStateRoot: stateRoot,
        liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async ({ args }) => {
          const entry = args[0] ?? ''
          const plat = /recruit-(liepin|boss|zhilian|51job)\.mjs/.exec(entry)?.[1] ?? 'unknown'
          cliCalls.push({ platform: plat, args: args.slice(1) })
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                reconciled: true,
                platformStatus: 'verified_read_only',
                settled: args.includes('--settle')
              }
            }),
            stderr: ''
          }
        }
      })

      // Inject deterministic isPidAlive on coordinator for this test
      Object.defineProperty(plugin.coordinator, 'isPidAlive', {
        value: (pid: number) => livePids.has(pid)
      })

      const bossHexDir = path.join(stateRoot, 'boss-operations', 'c'.repeat(64))
      const lockPath = path.join(bossHexDir, 'account.lock')

      // --- NEGATIVE 1: Live PID (pidAlive === true) -> HTTP 409 ACCOUNT_LOCK_ACTIVE_PID, ZERO CLI calls ---
      await writeJson(lockPath, {
        requestId: 'req_live_pid_1',
        operation: 'mark-read',
        pid: 777777,
        startedAt: '2026-12-14T04:00:00.000Z'
      })
      const liveRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(liveRes.status).toBe(409)
      expect((liveRes.body as { error: { code: string } }).error.code).toBe('ACCOUNT_LOCK_ACTIVE_PID')
      expect(cliCalls).toHaveLength(0)
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- NEGATIVE 2: Post-submission real greet (hasSubmission === true, dead PID) -> REFUSE auto-clear, read-only reconcile ONLY! ---
      await writeJson(lockPath, {
        requestId: 'req_greet_sub_1',
        pid: 888881,
        startedAt: '2026-12-14T04:01:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_greet_sub_1.intent.json'), {
        requestId: 'req_greet_sub_1',
        operation: 'greet'
      })
      await writeJson(path.join(bossHexDir, 'req_greet_sub_1.submission.json'), {
        requestId: 'req_greet_sub_1',
        submittedAt: '2026-12-14T04:01:01.000Z'
      })
      const postSubRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(postSubRes.status).toBe(200)
      const postSubData = (postSubRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(postSubData.action).toBe('read_only_reconcile_only')
      expect(postSubData.cleared).toBe(false)
      expect(postSubData.refusedAutoClear).toBe(true)
      expect(postSubData.reasonCode).toBe('POST_SUBMISSION_AUTO_CLEAR_REFUSED')
      expect(postSubData.lock?.hasSubmission).toBe(true)
      expect(postSubData.lock?.operation).toBe('greet')
      // CLI was called ONLY in read-only reconcile mode (NO --settle, NO --execute!)
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.args).toContain('reconcile')
      expect(cliCalls[0]!.args).toContain('req_greet_sub_1')
      expect(cliCalls[0]!.args).not.toContain('--settle')
      expect(cliCalls[0]!.args).not.toContain('--execute')
      // Lock file MUST remain untouched on disk!
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- NEGATIVE 3: Post-dispatch unknown real send-message (hasSubmission: false, receipt.outcome === 'unknown', NOT prepared/definitiveNoEffect) -> REFUSE auto-clear! ---
      cliCalls.length = 0
      await fs.rm(path.join(bossHexDir, 'req_greet_sub_1.submission.json'), { force: true })
      await writeJson(lockPath, {
        requestId: 'req_send_unknown_1',
        pid: 888882,
        startedAt: '2026-12-14T04:02:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_send_unknown_1.intent.json'), {
        requestId: 'req_send_unknown_1',
        operation: 'send-message'
      })
      await writeJson(path.join(bossHexDir, 'req_send_unknown_1.receipt.json'), {
        ok: false,
        outcome: 'unknown'
      })
      const postDispRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(postDispRes.status).toBe(200)
      const postDispData = (postDispRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(postDispData.action).toBe('read_only_reconcile_only')
      expect(postDispData.cleared).toBe(false)
      expect(postDispData.refusedAutoClear).toBe(true)
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.args).not.toContain('--settle')
      expect(cliCalls[0]!.args).not.toContain('--execute')
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- POSITIVE 1: Dead-PID mark-read -> auditable CLI settle (--settle confirmed-not-sent --execute) + resolved/ archive! ---
      cliCalls.length = 0
      await writeJson(lockPath, {
        requestId: 'req_dead_mr_1',
        pid: 888883,
        startedAt: '2026-12-14T04:03:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_dead_mr_1.intent.json'), {
        requestId: 'req_dead_mr_1',
        operation: 'mark-read'
      })
      await writeJson(path.join(bossHexDir, 'req_dead_mr_1.receipt.json'), {
        ok: false,
        outcome: 'unknown'
      })
      const posMarkReadRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(posMarkReadRes.status).toBe(200)
      const posMarkReadData = (posMarkReadRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(posMarkReadData.action).toBe('settled_offline')
      expect(posMarkReadData.cleared).toBe(true)
      expect(posMarkReadData.refusedAutoClear).toBe(false)
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.args).toEqual(
        expect.arrayContaining([
          'reconcile',
          '--request-id',
          'req_dead_mr_1',
          '--settle',
          'confirmed-not-sent',
          '--reason',
          '--execute'
        ])
      )
      // Original lock unlinked AND audit archive created under resolved/
      await expect(fs.access(lockPath)).rejects.toThrow()
      expect(posMarkReadData.archivedPath).toContain(`${path.sep}resolved${path.sep}`)
      await expect(fs.access(posMarkReadData.archivedPath!)).resolves.toBeUndefined()

      // --- POSITIVE 2: Verified pre-submission (hasSubmission: false + intentStatus: 'prepared') on Liepin -> offline reconcile clears cleanly! ---
      cliCalls.length = 0
      const liepinStateDir = path.join(stateRoot, 'liepin-operations', 'account-sessions')
      await writeJson(path.join(liepinStateDir, `${'d'.repeat(64)}.state.json`), {
        intents: {
          req_lp_prepared_1: {
            kind: 'send',
            status: 'prepared',
            requestId: 'req_lp_prepared_1'
          }
        }
      })
      const posLiepinRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/liepin/reconcile-stale-lock',
        body: {}
      })
      expect(posLiepinRes.status).toBe(200)
      const posLiepinData = (posLiepinRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(posLiepinData.action).toBe('settled_offline')
      expect(posLiepinData.cleared).toBe(true)
      expect(posLiepinData.refusedAutoClear).toBe(false)
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.platform).toBe('liepin')
      expect(cliCalls[0]!.args).toEqual(
        expect.arrayContaining(['reconcile', '--request-id', 'req_lp_prepared_1'])
      )
    })
  })
})

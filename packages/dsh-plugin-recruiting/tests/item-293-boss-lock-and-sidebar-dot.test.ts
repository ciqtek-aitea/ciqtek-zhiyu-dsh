import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatAggregatedPlatformTooltip,
  resolveAggregatedPlatformDotTone,
  resolvePlatformDotTone,
  type PlatformBlockerSummaryInput,
  type PlatformDotStatusInput
} from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import {
  classifyToolOrCliFault,
  IncidentReporter,
  isBenignNonFaultError
} from '../src/host/services/incident-reporter.js'
import {
  inspectSlotLocksAndIntents,
  isPacingMutexLockFilename,
  isSelfHealingPacingLockReport
} from '../src/host/services/lock-inspector.js'
import {
  AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS,
  DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
  NodeCliRunner,
  parseLiepinDoctorData,
  parsePacingProgressLine,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BlockerAlertItem, ChannelReconcileStaleLockResult, PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function createFakePlatformCli(
  rootDir: string,
  platform: PlatformId,
  scriptBody: string
): Promise<string> {
  const cliPath = path.join(rootDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
  await fs.mkdir(path.dirname(cliPath), { recursive: true })
  await fs.writeFile(cliPath, scriptBody, { encoding: 'utf8', mode: 0o755 })
  return cliPath
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #293 P0: self-healing pacing/session mutexes vs irreversible write-journal locks', () => {
  it('excludes .last-request.json.lock (dead or live PID) from staleLocks, activePidLocks, and urgent escalations', async () => {
    const root = await makeTempDir('dsh-293-pacing-lock-')
    const stateRoot = path.join(root, 'state')
    const bossDir = path.join(stateRoot, 'boss-operations')
    const sessionsDir = path.join(bossDir, 'account-sessions')
    const hash = '5'.repeat(64)

    expect(isPacingMutexLockFilename(`${hash}.last-request.json.lock`)).toBe(true)
    expect(isPacingMutexLockFilename('last-request.json.lock')).toBe(true)
    expect(isPacingMutexLockFilename(`${hash}.lock`)).toBe(false)
    expect(isPacingMutexLockFilename('account.lock')).toBe(false)

    // Dead-PID pacing lock in account-sessions/ + live-PID root pacing lock
    await writeJson(path.join(sessionsDir, `${hash}.last-request.json.lock`), {
      pid: 58714,
      hostname: 'test-host',
      token: 'tok-1',
      startedAt: '2026-12-14T05:31:51.000Z'
    })
    await writeJson(path.join(bossDir, 'last-request.json.lock'), {
      pid: 77777,
      startedAt: '2026-12-14T05:32:00.000Z'
    })

    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      isPidAlive: (pid) => pid === 77777
    })

    expect(inspected.staleLocks).toHaveLength(0)
    expect(inspected.activePidLocks).toHaveLength(0)
    expect(inspected.suppressedMarkReadLocks).toHaveLength(0)
    expect(inspected.selfHealingLocks).toHaveLength(2)
    expect(inspected.selfHealingLocks.every((l) => l.lockKind === 'pacing_mutex')).toBe(true)

    // SpecialistBlockerWatcher must raise ZERO escalations for dead .last-request.json.lock
    await writeJson(path.join(root, 'bots', 'bots.json'), {
      version: 1,
      bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', sessionId: 'sess-zp-293' }]
    })
    const delivered: BlockerAlertItem[] = []
    const watcher = new SpecialistBlockerWatcher({
      configStore: new ConfigStore({ hrWorkspace: path.join(root, 'ws'), platformStateRoot: stateRoot }),
      platformStateRoot: stateRoot,
      botsCacheDir: path.join(root, 'bots'),
      isPidAlive: () => false,
      graceWindowMs: 1,
      deliverToDispatcher: async ({ alert }) => {
        delivered.push(alert)
        return true
      }
    })
    await watcher.initializeBaseline()
    // Re-create a fresh dead pacing lock after baseline to simulate resume exit(0) leak
    await writeJson(path.join(sessionsDir, `${'6'.repeat(64)}.last-request.json.lock`), {
      pid: 58823,
      startedAt: '2026-12-14T05:33:00.000Z'
    })
    await watcher.scanPlatformFilesOnce()
    // Legacy doctor.mjs dead-PID request-pacing report must also be suppressed in observeToolOrCliBlocker
    watcher.observeToolOrCliBlocker({
      platform: 'boss',
      errorCode: 'ACCOUNT_LOCK_PRESENT',
      errorMessage: '存在 1 个活动或未清理的锁（request-pacing, pidAlive=false）'
    })
    watcher.observeToolOrCliBlocker({
      platform: 'boss',
      errorCode: 'WRITE_LOCK_PRESENT',
      errorMessage: 'lock present',
      lockDetails: { operation: 'request-pacing', pidAlive: false, pid: 58823 }
    })
    await new Promise((r) => setTimeout(r, 30))

    expect(delivered).toHaveLength(0)
    expect(watcher.listActiveAlerts()).toHaveLength(0)
    expect(
      isSelfHealingPacingLockReport(
        'ACCOUNT_LOCK_PRESENT',
        '存在 1 个活动或未清理的锁（request-pacing, pidAlive=false）'
      )
    ).toBe(true)
    expect(
      isSelfHealingPacingLockReport(
        'WRITE_LOCK_PRESENT',
        'account.lock still held by greet (pidAlive=false)'
      )
    ).toBe(false)
    watcher.dispose()
  })

  it('applies 4-platform intent-corroborated session mutex rule on BOSS, Liepin, and 51job', async () => {
    const root = await makeTempDir('dsh-293-session-mutex-')
    const hashA = 'a'.repeat(64)
    const hashB = 'b'.repeat(64)

    // 1. BOSS: dead account-sessions/<hash>.lock with 0 unresolved intents -> self-healing (NOT stale)
    const bossDir = path.join(root, 'boss-operations')
    await writeJson(path.join(bossDir, 'account-sessions', `${hashA}.lock`), {
      pid: 61001,
      startedAt: '2026-12-14T09:00:00.000Z'
    })
    const bossClean = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      isPidAlive: () => false
    })
    expect(bossClean.staleLocks).toHaveLength(0)
    expect(bossClean.selfHealingLocks).toHaveLength(1)
    expect(bossClean.selfHealingLocks[0]?.lockKind).toBe('session_mutex')

    // 2. Liepin: multi-hash isolation — hashA has 0 unresolved intents (only terminal/mark-read),
    //    while hashB has an unresolved `greet` intent -> ONLY hashB is in staleLocks!
    const liepinDir = path.join(root, 'liepin-operations')
    await writeJson(path.join(liepinDir, 'account-sessions', `${hashA}.lock`), {
      pid: 61002,
      startedAt: '2026-12-14T09:00:00.000Z'
    })
    await writeJson(path.join(liepinDir, 'account-sessions', `${hashA}.state.json`), {
      intents: {
        req_done: { kind: 'greet', status: 'confirmed', requestId: 'req_done' },
        req_mr: { kind: 'mark-read', status: 'unknown', requestId: 'req_mr' }
      }
    })
    await writeJson(path.join(liepinDir, 'account-sessions', `${hashB}.lock`), {
      pid: 61003,
      startedAt: '2026-12-14T09:01:00.000Z'
    })
    await writeJson(path.join(liepinDir, 'account-sessions', `${hashB}.state.json`), {
      intents: {
        req_lp_greet: { kind: 'greet', status: 'unknown', requestId: 'req_lp_greet' }
      }
    })

    const lpInspected = await inspectSlotLocksAndIntents(liepinDir, {
      platform: 'liepin',
      isPidAlive: () => false
    })
    expect(lpInspected.selfHealingLocks).toHaveLength(1)
    expect(lpInspected.selfHealingLocks[0]?.displayPath).toContain(hashA.slice(0, 12))
    expect(lpInspected.staleLocks).toHaveLength(1)
    expect(lpInspected.staleLocks[0]).toMatchObject({
      lockKind: 'session_mutex',
      requestId: 'req_lp_greet',
      operation: 'greet',
      hasSubmission: true,
      pid: 61003,
      pidAlive: false
    })

    // 3. 51job: dead account-sessions/<hash>.lock with 0 unresolved intents -> 0 staleLocks;
    //    adding an unresolved `send` intent in <hash>.state.json -> 1 staleLock!
    const j51Dir = path.join(root, '51job-operations')
    await writeJson(path.join(j51Dir, 'account-sessions', `${hashA}.lock`), {
      pid: 61004,
      startedAt: '2026-12-14T09:02:00.000Z'
    })
    const j51NoIntent = await inspectSlotLocksAndIntents(j51Dir, {
      platform: '51job',
      isPidAlive: () => false
    })
    expect(j51NoIntent.staleLocks).toHaveLength(0)
    expect(j51NoIntent.selfHealingLocks).toHaveLength(1)

    await writeJson(path.join(j51Dir, 'account-sessions', `${hashA}.state.json`), {
      intents: {
        req_51_send: { kind: 'send', status: 'submitted', requestId: 'req_51_send' }
      }
    })
    const j51WithIntent = await inspectSlotLocksAndIntents(j51Dir, {
      platform: '51job',
      isPidAlive: () => false
    })
    expect(j51WithIntent.staleLocks).toHaveLength(1)
    expect(j51WithIntent.staleLocks[0]).toMatchObject({
      lockKind: 'session_mutex',
      requestId: 'req_51_send',
      operation: 'send',
      hasSubmission: true
    })
  })

  it('strictly preserves real write-journal lock alerts & Tier C confirm-settle UI for BOSS <hash>/account.lock, Zhilian account.lock, and corroborated Liepin locks', async () => {
    const root = await makeTempDir('dsh-293-real-write-locks-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = path.join(root, 'skills')
    await fs.mkdir(path.join(skillsDir, 'packages', 'liepin', 'bin'), { recursive: true })
    await fs.writeFile(path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'), '// mock\n')

    const bossHexDir = path.join(stateRoot, 'boss-operations', 'c'.repeat(64))
    await writeJson(path.join(bossHexDir, 'account.lock'), {
      requestId: 'req_boss_real_greet',
      pid: 71001,
      startedAt: '2026-12-14T09:10:00.000Z'
    })
    await writeJson(path.join(bossHexDir, 'req_boss_real_greet.intent.json'), {
      requestId: 'req_boss_real_greet',
      operation: 'greet'
    })
    await writeJson(path.join(bossHexDir, 'req_boss_real_greet.submission.json'), {
      submittedAt: '2026-12-14T09:10:02.000Z'
    })

    const zhilianDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(zhilianDir, 'account.lock'), {
      requestId: 'req_zl_real_greet',
      pid: 71002,
      startedAt: '2026-12-14T09:11:00.000Z'
    })
    await writeJson(path.join(zhilianDir, 'requests', 'req_zl_real_greet.json'), {
      requestId: 'req_zl_real_greet',
      action: 'greet',
      status: 'submitted'
    })

    const bossInspected = await inspectSlotLocksAndIntents(path.join(stateRoot, 'boss-operations'), {
      platform: 'boss',
      isPidAlive: () => false
    })
    expect(bossInspected.staleLocks).toHaveLength(1)
    expect(bossInspected.staleLocks[0]).toMatchObject({
      lockKind: 'write_journal',
      requestId: 'req_boss_real_greet',
      operation: 'greet',
      hasSubmission: true
    })

    const zlInspected = await inspectSlotLocksAndIntents(zhilianDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(zlInspected.staleLocks).toHaveLength(1)
    expect(zlInspected.staleLocks[0]).toMatchObject({
      lockKind: 'write_journal',
      requestId: 'req_zl_real_greet',
      operation: 'greet',
      hasSubmission: true
    })

    // Verify Tier C reconcile-stale-lock refuses auto-clear on BOSS real write lock
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: path.join(root, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { confirmed: true, historyCount: 1 } }),
        stderr: ''
      })
    })
    Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })

    const res = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {}
    })
    expect(res.status).toBe(200)
    const data = (res.body as { data: ChannelReconcileStaleLockResult }).data
    expect(data.action).toBe('read_only_reconcile_only')
    expect(data.refusedAutoClear).toBe(true)
    expect(data.cleared).toBe(false)
    expect(data.canConfirmSettle).toBe(true)
    expect(data.recommendedDisposition).toBe('confirmed-sent')
    plugin.dispose()
  })
})

describe('Item #293 P1: BOSS & Zhilian autoMarkRead pacing-progress timeout ceiling', () => {
  it('grants 90s pacing-progress ceiling to BOSS and Zhilian autoMarkRead while keeping 25s stall baseline', async () => {
    const observed: Array<{
      platform: string
      subcommand: string
      timeoutMs: number
      maxTimeoutMs?: number
    }> = []

    const executor: CommandExecutor = async ({ args, timeoutMs, maxTimeoutMs }) => {
      const bin = path.basename(args[0] ?? '')
      const platform = bin.replace(/^recruit-/, '').replace(/\.mjs$/, '')
      const subcommand = args[1] === 'communication' ? `${args[1]} ${args[2]}` : (args[1] ?? '')
      observed.push({ platform, subcommand, timeoutMs, maxTimeoutMs })
      if (subcommand === 'history') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { messages: [{ id: 'm1', direction: 'inbound', unread: true }] }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { marked: true } }),
        stderr: ''
      }
    }

    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      autoMarkRead: true,
      autoMarkReadDedupMs: 0,
      executor
    })

    await runner.channelDownload('boss', { uid: 'boss_u1', execute: true })
    await runner.channelDownload('zhilian', { uid: '1199293002', execute: true })
    await runner.channelDownload('liepin', { candidateRef: 'lp_u1', execute: true })
    await runner.runChannelCommand('boss', ['mark-read', '--execute'], {
      timeoutMs: DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
      isAutoMarkRead: true,
      allowControlledChatWrite: true
    })
    await runner.runChannelCommand('zhilian', ['communication', 'mark-read', '--execute'], {
      timeoutMs: DEFAULT_AUTO_MARK_READ_TIMEOUT_MS,
      isAutoMarkRead: true,
      allowControlledChatWrite: true
    })

    const bossMarks = observed.filter((o) => o.platform === 'boss' && o.subcommand === 'mark-read')
    const zlMarks = observed.filter(
      (o) => o.platform === 'zhilian' && o.subcommand === 'communication mark-read'
    )
    const lpMarks = observed.filter((o) => o.platform === 'liepin' && o.subcommand === 'mark-read')

    expect(bossMarks.length).toBeGreaterThanOrEqual(2)
    expect(zlMarks.length).toBeGreaterThanOrEqual(2)
    expect(lpMarks.length).toBeGreaterThanOrEqual(1)

    for (const entry of [...bossMarks, ...zlMarks, ...lpMarks]) {
      expect(entry.timeoutMs).toBe(DEFAULT_AUTO_MARK_READ_TIMEOUT_MS)
      expect(entry.maxTimeoutMs).toBe(AUTO_MARK_READ_PACING_MAX_TIMEOUT_MS)
    }
  })

  it('renews real BOSS autoMarkRead subprocess on stderr request_pacing heartbeats while timing out silent stalls cleanly', async () => {
    const dir = await makeTempDir('dsh-293-real-automarkread-')

    // (a) Active request_pacing heartbeat extends past 1000ms stall baseline and succeeds!
    await createFakePlatformCli(
      dir,
      'boss',
      `
process.stderr.write(JSON.stringify({
  event: 'progress',
  kind: 'request_pacing',
  platform: 'boss',
  action: 'mark-read',
  waitMs: 900,
  plannedMs: 900,
  phase: 'before_http',
  at: new Date().toISOString()
}) + '\\n');
setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: true, data: { marked: true, pacedBoss: true } }) + '\\n');
  process.exit(0);
}, 1250);
`
    )

    const runner = new NodeCliRunner({
      nodeBinaryPath: process.execPath,
      recruitingSkillsPath: dir,
      hrWorkspace: dir,
      autoMarkReadTimeoutMs: 1_000,
      gracefulKillMs: 300
    })

    const pacedRes = await runner.channelMarkRead('boss', {
      execute: true,
      input: { uid: 'boss_paced_1' },
      timeoutMs: 1_000,
      isAutoMarkRead: true
    })
    expect(pacedRes.ok).toBe(true)
    expect(pacedRes.data).toMatchObject({ marked: true, pacedBoss: true })

    // (b) Silently hung BOSS autoMarkRead with zero stderr heartbeats still times out at stall baseline
    await createFakePlatformCli(
      dir,
      'boss',
      `
setInterval(() => {}, 1000);
`
    )
    const t0 = Date.now()
    const stalledRes = await runner.channelMarkRead('boss', {
      execute: true,
      input: { uid: 'boss_hung_1' },
      timeoutMs: 1_000,
      isAutoMarkRead: true
    })
    const elapsed = Date.now() - t0
    expect(stalledRes.ok).toBe(false)
    expect(stalledRes.errorCode).toBe('CLI_TIMEOUT')
    expect(elapsed).toBeLessThan(3_000)
  })
})

describe('Item #293 P1: Left sidebar platform dot reflects active write-lock, stop, and blocker warnings', () => {
  const healthyBoss: PlatformDotStatusInput & { accountLabel?: string } = {
    platform: 'boss',
    slotId: 'default',
    accountLabel: '主号',
    state: 'human_gui',
    lastSyncedAt: '2026-12-14T12:00:00Z',
    protocolAllowed: true,
    accountId: 'boss-acc-1',
    accountName: '主号HR',
    workspaceWarning: null
  }

  it('renders amber paused_risk + accurate Chinese tooltip for write-lock, stop, and risk workspaceWarnings and recovers to green once cleared', () => {
    const withWriteLock: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      workspaceWarning: {
        code: 'WRITE_LOCK_PRESENT',
        message: 'BOSS直聘检测到未释放写锁',
        canReconcileStaleLock: true
      }
    }
    expect(resolvePlatformDotTone(withWriteLock)).toBe('paused_risk')
    expect(resolveAggregatedPlatformDotTone([withWriteLock])).toBe('paused_risk')
    expect(formatAggregatedPlatformTooltip([withWriteLock])).toBe('存在残留写锁，待核对清理')

    const withStop: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      workspaceWarning: {
        code: 'BOSS_PLATFORM_PAUSED',
        message: 'BOSS触发安全暂停保护',
        canClearStop: true
      }
    }
    expect(resolvePlatformDotTone(withStop)).toBe('paused_risk')
    expect(resolveAggregatedPlatformDotTone([withStop])).toBe('paused_risk')
    expect(formatAggregatedPlatformTooltip([withStop])).toBe('安全暂停保护，待处理')

    const withRiskHold: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      workspaceWarning: {
        code: 'LIEPIN_REJECTED',
        message: '触发风控拦截',
        isRiskHold: true
      }
    }
    expect(resolvePlatformDotTone(withRiskHold)).toBe('paused_risk')
    expect(formatAggregatedPlatformTooltip([withRiskHold])).toBe('触发风控/安全保护，待处理')

    // Non-blocking self-healing pacing note (canReconcileStaleLock: false) MUST stay green!
    const withSelfHealingNote: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      workspaceWarning: {
        code: 'ACCOUNT_LOCK_PRESENT',
        message: '节流互斥锁将自动回收',
        canReconcileStaleLock: false
      }
    }
    expect(resolvePlatformDotTone(withSelfHealingNote)).toBe('online')
    expect(formatAggregatedPlatformTooltip([withSelfHealingNote])).toBe('登录态正常')

    // Cleared warning returns cleanly to green online
    expect(resolvePlatformDotTone(healthyBoss)).toBe('online')
    expect(resolveAggregatedPlatformDotTone([healthyBoss])).toBe('online')
    expect(formatAggregatedPlatformTooltip([healthyBoss])).toBe('登录态正常')
  })

  it('reflects unresolved activeBlockers (write_lock_stuck / platform_stop / risk_blocked) and preserves running > paused_risk > online > offline precedence', () => {
    const bossLockBlocker: PlatformBlockerSummaryInput = {
      source: 'write_lock_stuck',
      platform: 'boss',
      accountSlotId: 'default',
      errorCode: 'STALE_WRITE_LOCK_DEAD_PID',
      resolvedAt: null
    }
    const liepinStopBlocker: PlatformBlockerSummaryInput = {
      source: 'platform_stop',
      platform: 'liepin',
      accountSlotId: 'default',
      errorCode: 'LIEPIN_PLATFORM_PAUSED',
      resolvedAt: null
    }
    const resolvedBossBlocker: PlatformBlockerSummaryInput = {
      ...bossLockBlocker,
      resolvedAt: '2026-12-14T13:00:00Z'
    }

    // Matching unresolved blocker turns logged-in BOSS amber
    expect(resolvePlatformDotTone(healthyBoss, [bossLockBlocker])).toBe('paused_risk')
    expect(resolveAggregatedPlatformDotTone([healthyBoss], [bossLockBlocker])).toBe('paused_risk')
    expect(formatAggregatedPlatformTooltip([healthyBoss], [bossLockBlocker])).toBe(
      '存在残留写锁，待核对清理'
    )

    // Unrelated platform blocker or resolved blocker keeps BOSS green
    expect(resolvePlatformDotTone(healthyBoss, [liepinStopBlocker])).toBe('online')
    expect(resolvePlatformDotTone(healthyBoss, [resolvedBossBlocker])).toBe('online')
    expect(formatAggregatedPlatformTooltip([healthyBoss], [resolvedBossBlocker])).toBe('登录态正常')

    // Precedence: running (blue) > paused_risk (amber)
    const runningBoss: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      state: 'ai_running',
      workspaceWarning: {
        code: 'WRITE_LOCK_PRESENT',
        message: 'lock',
        canReconcileStaleLock: true
      }
    }
    expect(resolvePlatformDotTone(runningBoss, [bossLockBlocker])).toBe('running')
    expect(resolveAggregatedPlatformDotTone([runningBoss, healthyBoss], [bossLockBlocker])).toBe(
      'running'
    )

    // Precedence: offline (red) when logged_out or unverified human_gui, even with write-lock warning
    const loggedOutBoss: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      state: 'logged_out',
      accountId: null,
      accountName: null,
      protocolAllowed: false,
      workspaceWarning: {
        code: 'WRITE_LOCK_PRESENT',
        message: 'lock',
        canReconcileStaleLock: true
      }
    }
    expect(resolvePlatformDotTone(loggedOutBoss, [bossLockBlocker])).toBe('offline')
    expect(resolveAggregatedPlatformDotTone([loggedOutBoss], [bossLockBlocker])).toBe('offline')

    // Multi-account aggregation shows paused_risk and compact per-slot label
    const slot2Healthy: PlatformDotStatusInput & { accountLabel?: string } = {
      ...healthyBoss,
      slotId: 'slot-2',
      accountName: '副号HR',
      accountLabel: '副号'
    }
    expect(resolveAggregatedPlatformDotTone([healthyBoss, slot2Healthy], [bossLockBlocker])).toBe(
      'paused_risk'
    )
    const multiTooltip = formatAggregatedPlatformTooltip(
      [healthyBoss, slot2Healthy],
      [bossLockBlocker]
    )
    expect(multiTooltip).toContain('主号HR(残留写锁)')
    expect(multiTooltip).toContain('副号HR(在线)')
  })
})

describe('Item #293 Phase 2C: cross-repo contract parity with recruiting-skills @ f779e8874ce2', () => {
  it('handles Phase 2A boss doctor warnings (STALE_PACING_LOCK_AUTO_RECLAIMABLE) + locks list with 0 false incidents or diagnostics failures', async () => {
    const root = await makeTempDir('dsh-293-phase2c-doctor-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = path.join(root, 'skills')
    await fs.mkdir(path.join(skillsDir, 'packages', 'liepin', 'bin'), { recursive: true })
    await fs.writeFile(path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'), '// mock\n')

    // 1. Place an aged (>5 min) dead .last-request.json.lock in boss-operations/account-sessions/
    const bossSessions = path.join(stateRoot, 'boss-operations', 'account-sessions')
    const pacingLockPath = path.join(bossSessions, `${'9'.repeat(64)}.last-request.json.lock`)
    await writeJson(pacingLockPath, {
      pid: 84528,
      hostname: 'test-host',
      token: 'tok-stale',
      startedAt: '2026-12-14T05:00:00.000Z'
    })
    const oldDate = new Date(Date.now() - 10 * 60_000)
    await fs.utimes(pacingLockPath, oldDate, oldDate)

    // 2. IncidentReporter must ignore .last-request.json.lock (0 staleLockFiles, 0 write_lock_stuck auto-incidents)
    const posted: Array<Record<string, unknown>> = []
    const cfgStore = new ConfigStore({ hrWorkspace: path.join(root, 'ws'), platformStateRoot: stateRoot })
    const reporter = new IncidentReporter({
      configStore: cfgStore,
      workbenchDir: path.join(root, 'wb'),
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      staleLockThresholdMs: 60_000,
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        if (init?.body) posted.push(JSON.parse(init.body) as Record<string, unknown>)
        return new Response(JSON.stringify({ ok: true, id: 'inc-1' }), { status: 200 })
      }) as typeof globalThis.fetch
    })
    await reporter.scanOnce()
    const diagSnap = await reporter.collectSanitizedDiagnostics()
    expect(diagSnap.lockCounts.boss).toBe(0)
    expect(diagSnap.lockPresence.boss).toBe(false)
    expect(posted).toHaveLength(0)

    // 3. classifyToolOrCliFault & isBenignNonFaultError must suppress STALE_PACING_LOCK_AUTO_RECLAIMABLE and dead request-pacing reports
    expect(isBenignNonFaultError('STALE_PACING_LOCK_AUTO_RECLAIMABLE', 'auto reclaimable')).toBe(true)
    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'STALE_PACING_LOCK_AUTO_RECLAIMABLE',
        errorMessage: '检测到 1 个已退出进程的节流锁（request-pacing, pid=84528, pidAlive=false）'
      })
    ).toBeNull()
    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'ACCOUNT_LOCK_PRESENT',
        errorMessage: '存在 1 个活动或未清理的锁（request-pacing, pidAlive=false）'
      })
    ).toBeNull()

    // 4. parseLiepinDoctorData preserves Phase 2A doctor warnings separately from issues (issues stays empty!)
    const bossDoctorPayload = {
      ok: true,
      status: 'succeeded',
      command: 'doctor',
      data: {
        workspace: { configured: true, workspaceId: 'ws-boss', configFile: '/tmp/ws/config.json' },
        account: { bound: true, expectedUserId: '10001' },
        session: { present: true, file: '/tmp/session.json' },
        locks: [
          {
            kind: 'request-pacing',
            file: pacingLockPath,
            pid: 84528,
            alive: false
          }
        ],
        unresolvedRequests: [],
        ready: true,
        issues: [],
        warnings: [
          {
            code: 'STALE_PACING_LOCK_AUTO_RECLAIMABLE',
            message:
              '检测到 1 个已退出进程的节流锁（request-pacing, pid=84528, pidAlive=false），无未决外部写入；下次请求将自动回收，不阻塞写操作',
            kind: 'request-pacing',
            pid: 84528,
            pidAlive: false,
            autoReclaimable: true,
            count: 1
          }
        ]
      }
    }
    const parsedDoctor = parseLiepinDoctorData(bossDoctorPayload)
    expect(parsedDoctor.ready).toBe(true)
    expect(parsedDoctor.issues).toHaveLength(0)
    expect(parsedDoctor.warnings).toHaveLength(1)
    expect(parsedDoctor.warnings?.[0]).toMatchObject({
      code: 'STALE_PACING_LOCK_AUTO_RECLAIMABLE',
      kind: 'request-pacing',
      pid: 84528,
      pidAlive: false,
      autoReclaimable: true,
      count: 1
    })

    // 5. runRecruitingDiagnostics passes BOSS cleanly when doctor returns STALE_PACING_LOCK_AUTO_RECLAIMABLE + dead pacing lock in data.locks
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: path.join(root, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        if (args.includes('doctor')) {
          return { exitCode: 0, stdout: JSON.stringify(bossDoctorPayload), stderr: '' }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    const diag = await runRecruitingDiagnostics({
      configStore: plugin.configStore,
      zhiyuClient: plugin.zhiyuClient,
      channelCoordinator: plugin.coordinator,
      cliRunner: plugin.cliRunner,
      executor: async () => ({ exitCode: 0, stdout: 'v24.14.1\n', stderr: '' })
    })
    const bossDiag = diag.items.find((i) => i.id === 'boss')
    expect(bossDiag?.status).toBe('pass')
    plugin.dispose()
  })

  it('parses exact BOSS and Zhilian request_pacing stderr progress JSON emitted by recruiting-skills', () => {
    const bossLine = JSON.stringify({
      event: 'progress',
      kind: 'request_pacing',
      platform: 'boss',
      action: 'mark-read',
      waitMs: 7420,
      plannedMs: 8000,
      phase: 'before_http',
      at: '2026-12-14T13:10:00.000Z'
    })
    const zhilianLine = JSON.stringify({
      event: 'progress',
      kind: 'request_pacing',
      platform: 'zhilian',
      action: null,
      waitMs: 2150,
      plannedMs: 2500,
      phase: 'before_http',
      at: '2026-12-14T13:10:01.000Z'
    })

    expect(parsePacingProgressLine(bossLine)).toEqual({
      kind: 'request_pacing',
      platform: 'boss',
      action: 'mark-read',
      waitMs: 7420,
      plannedMs: 8000,
      phase: 'before_http'
    })
    expect(parsePacingProgressLine(zhilianLine)).toEqual({
      kind: 'request_pacing',
      platform: 'zhilian',
      action: null,
      waitMs: 2150,
      plannedMs: 2500,
      phase: 'before_http'
    })
  })
})

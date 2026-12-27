import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  ChannelSessionCoordinator,
  computeSlotAiReadiness,
  type BrowserSessionSnapshot
} from '../src/host/services/channel-coordinator.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { buildConfiguredAccountsSnapshot } from '../src/host/services/configured-accounts-projector.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { InboxReconcileStore } from '../src/host/services/inbox-reconcile-store.js'
import {
  EXPECTED_BUSINESS_SKIP_CODES,
  classifyToolOrCliFault,
  isBenignNonFaultError
} from '../src/host/services/incident-reporter.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  auditAndSkipCorruptOrUnattributableHistory,
  inspectSlotLocksAndIntents,
  matchCandidateHistoricalUnresolved,
  recordCandidateUnresolvedSkipMarker
} from '../src/host/services/lock-inspector.js'
import { NodeCliRunner, type CommandExecutor } from '../src/host/services/node-cli-runner.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

async function createFakeSkillsDir(root: string): Promise<string> {
  const skillsDir = path.join(root, 'fake-skills')
  const bins = [
    path.join(skillsDir, 'packages', 'boss', 'bin', 'recruit-boss.mjs'),
    path.join(skillsDir, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs'),
    path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs'),
    path.join(skillsDir, 'packages', '51job', 'bin', 'recruit-51job.mjs')
  ]
  for (const bin of bins) {
    await fs.mkdir(path.dirname(bin), { recursive: true })
    await fs.writeFile(bin, '#!/usr/bin/env node\nconsole.log("{}")\n', 'utf8')
  }
  return skillsDir
}

const VALID_BOSS_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://www.zhipin.com/web/boss/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0',
  cookies: [{ name: 'wt2', value: 'synth-wt2', domain: '.zhipin.com', path: '/' }]
}

const VALID_ZHILIAN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://rd6.zhaopin.com/app/index',
  userAgent: 'Mozilla/5.0 Chrome/134.0',
  cookies: [
    { name: 'at', value: 'synth-at', domain: '.zhaopin.com', path: '/' },
    { name: 'rt', value: 'synth-rt', domain: '.zhaopin.com', path: '/' }
  ]
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Candidate-scoped skip for historical unresolved writes (never lock whole account)', () => {
  it('2a: keeps accounts healthy and schedulable across Bridge, Mobile Bridge, Readiness, Diagnostics, and BlockerWatcher when only dead write locks / historical unresolved records / corrupt ledger exist, while still blocking on live PID, risk stop, and logged_out', async () => {
    const dir = await makeTempDir('cand-skip-2a-')
    const stateRoot = path.join(dir, 'state')
    const skillsDir = await createFakeSkillsDir(dir)
    const botsDir = path.join(dir, 'bots-cache')

    const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: stateRoot })
    const slot2 = await configStore.addChannelAccountSlot('zhilian', {
      accountId: 'slot-2',
      label: '智联副号'
    })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: dir,
      isPidAlive: () => false,
      sleep: async () => undefined
    })
    coordinator.registerAccountSlot(slot2)

    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT, 'default')
    await coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT, 'slot-2')
    await coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT, 'default')
    // leave liepin un-synced (logged_out) as negative control

    // 1. zhilian:default -> dead write lock with hasSubmission=true
    const zlDefDir = coordinator.getSlotStateDir('zhilian:default')
    await writeJson(path.join(zlDefDir, 'account.lock'), {
      pid: 999888,
      phase: 'write',
      mode: 'write',
      operation: 'send-message',
      requestId: 'req-zl-dead-1',
      uid: 'cand-dead-1',
      hasSubmission: true,
      at: '2026-12-20T09:00:00Z'
    })

    // 2. zhilian:slot-2 -> SQLite unresolved row + corrupt request JSON
    const zlSlot2Dir = coordinator.getSlotStateDir('zhilian:slot-2')
    const zlSlot2Ws = coordinator.getSlotWorkspaceDir('zhilian:slot-2')!
    await writeJson(path.join(zlSlot2Ws, '招聘配置', 'zhilian', '当前配置.json'), {
      account: { expectedUserId: '2002' }
    })
    const dbPath = path.join(zlSlot2Ws, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
    await fs.mkdir(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec(
      `CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT)`
    )
    db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?, ?, ?)`).run(
      '2002',
      'req-zl-unknown-2',
      'unknown',
      'request-attachment',
      '2026-12-20T10:00:00Z',
      'cand-unknown-2'
    )
    db.close()
    await fs.mkdir(path.join(zlSlot2Dir, 'requests'), { recursive: true })
    await fs.writeFile(path.join(zlSlot2Dir, 'requests', 'corrupt-old.json'), '{broken json', 'utf8')

    // 3. boss:default -> BOSS historical unknown intent + submission + receipt (hasSubmission=true)
    const bossHexDir = path.join(coordinator.getSlotStateDir('boss:default'), 'a'.repeat(64))
    await writeJson(path.join(bossHexDir, 'boss-greet-old.intent.json'), {
      requestId: 'boss-greet-old',
      operation: 'greet',
      status: 'unknown',
      uid: 'boss-cand-A',
      securityId: 'sec-boss-cand-A',
      startedAt: '2026-12-20T08:00:00Z'
    })
    await writeJson(path.join(bossHexDir, 'boss-greet-old.submission.json'), {
      requestId: 'boss-greet-old',
      platformAccepted: true
    })
    await writeJson(path.join(bossHexDir, 'boss-greet-old.receipt.json'), {
      requestId: 'boss-greet-old',
      operation: 'greet',
      outcome: 'unknown',
      effectConfirmed: false,
      finishedAt: '2026-12-20T08:01:00Z'
    })

    // Refresh coordinator warnings — NONE of these historical records should set workspaceWarning
    await coordinator.refreshResidualLockWarnings({ platforms: ['boss', 'zhilian'], force: true })
    expect(coordinator.getStatus('boss:default').workspaceWarning).toBeNull()
    expect(coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()
    expect(coordinator.getStatus('zhilian:slot-2').workspaceWarning).toBeNull()

    // computeSlotAiReadiness: historical stale lock flag is non-blocking; live active PID lock blocks
    const staleReadiness = computeSlotAiReadiness({
      state: 'human_gui',
      lockMode: 'idle',
      hasStaleLock: true
    })
    expect(staleReadiness.aiCanExecute).toBe(true)
    expect(staleReadiness.blockedByHuman).toBe(false)

    const liveReadiness = computeSlotAiReadiness({
      state: 'human_gui',
      lockMode: 'idle',
      workspaceWarning: {
        code: 'ACCOUNT_LOCK_ACTIVE_PID',
        message: '活跃写进程锁正在运行',
        lockPidAlive: true
      }
    })
    expect(liveReadiness.aiCanExecute).toBe(false)
    expect(liveReadiness.blockedByHuman).toBe(false)
    expect(liveReadiness.blockedReason).toBe('ACCOUNT_LOCK_ACTIVE_PID')

    // Configured accounts projection (including doctorSnapshots with unresolvedRequests & ready=false)
    const snap = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => false,
      doctorSnapshots: {
        'boss:default': {
          ready: false,
          hasHold: false,
          holdCode: null,
          hasActiveLock: false,
          hasManualLock: true,
          unresolvedRequests: 3,
          loginChecked: true,
          loggedIn: true
        }
      }
    })

    const bossProj = snap.boss?.find((s) => s.accountId === 'default')
    const zlDefProj = snap.zhilian?.find((s) => s.accountId === 'default')
    const zlSlot2Proj = snap.zhilian?.find((s) => s.accountId === 'slot-2')
    const lpProj = snap.liepin?.find((s) => s.accountId === 'default')

    for (const healthySlot of [bossProj, zlDefProj, zlSlot2Proj]) {
      expect(healthySlot?.healthStatus).toBe('healthy')
      expect(healthySlot?.schedulable).toBe(true)
      expect(healthySlot?.writeBlocked).toBe(false)
    }
    // Negative control: logged_out still non-schedulable
    expect(lpProj?.loginState).toBe('logged_out')
    expect(lpProj?.schedulable).toBe(false)

    // Mobile Bridge GET /recruiting-mobile/batches exposes healthy + schedulable=true
    const talentPoolStore = new TalentPoolStore({ configStore })
    const bridge = new RecruitingMobileBridge({
      configStore,
      coordinator,
      talentPoolStore,
      captureBatchStore: new CaptureBatchStore({ configStore, talentPoolStore }),
      jobPromptStore: new JobPromptStore({ configStore }),
      inboxReconcileStore: new InboxReconcileStore({ workbenchDir: dir }),
      descriptorPath: path.join(dir, 'bridge-descriptor.json')
    })
    const desc = await bridge.start()
    try {
      const batchesRes = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches`, {
        headers: { 'x-recruiting-internal-token': desc.token }
      })
      expect(batchesRes.status).toBe(200)
      const body = (await batchesRes.json()) as {
        data?: {
          configuredAccounts?: Record<
            string,
            Array<{ accountId: string; healthStatus: string; schedulable: boolean }>
          >
        }
      }
      expect(body.data?.configuredAccounts?.boss?.[0]).toMatchObject({
        accountId: 'default',
        healthStatus: 'healthy',
        schedulable: true
      })
      expect(body.data?.configuredAccounts?.zhilian?.find((s) => s.accountId === 'slot-2')).toMatchObject({
        healthStatus: 'healthy',
        schedulable: true
      })
    } finally {
      await bridge.close()
    }

    // Diagnostics: does NOT fail on historical dead locks or unresolved intents
    const diagRunner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      executor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          data: {
            ready: false,
            workspace: { initialized: true, configured: true },
            account: { bound: true },
            unresolvedRequests: 2
          }
        }),
        stderr: ''
      })
    })
    const diag = await runRecruitingDiagnostics({
      configStore,
      zhiyuClient: {
        getStatus: () => ({ connected: false, origin: '', hasToken: false }),
        getAuthStatus: async () => ({ authenticated: false, mode: 'none' }),
        ping: async () => ({ ok: false, message: 'offline' })
      } as never,
      channelCoordinator: coordinator,
      cliRunner: diagRunner
    })
    expect(diag.items.find((i) => i.id === 'boss')?.status).toBe('pass')
    expect(diag.items.find((i) => i.id === 'zhilian')?.status).toBe('pass')

    // SpecialistBlockerWatcher: dead-PID lock does NOT fire urgent alert, whereas real platform-stop DOES
    await writeJson(path.join(botsDir, 'bots.json'), {
      version: 1,
      bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'session-zp-test' }]
    })
    await writeJson(path.join(botsDir, 'tickets.json'), { version: 1, tickets: [] })
    vi.useFakeTimers()
    const alerts: Array<{ source: string; platform: string | null }> = []
    const watcher = new SpecialistBlockerWatcher({
      configStore,
      platformStateRoot: stateRoot,
      botsCacheDir: botsDir,
      graceWindowMs: 1_000,
      isPidAlive: () => false,
      deliverToDispatcher: async (input) => {
        alerts.push({ source: input.alert.source, platform: input.alert.platform })
        return true
      }
    })
    await watcher.initializeBaseline()
    // New dead-PID lock on boss -> must NOT trigger write_lock_stuck alert
    await writeJson(path.join(coordinator.getSlotStateDir('boss:default'), 'account.lock'), {
      pid: 777666,
      operation: 'greet',
      requestId: 'req-boss-dead-2'
    })
    await watcher.scanPlatformFilesOnce()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(alerts).toHaveLength(0)

    // Real platform-stop.json on boss -> MUST block projection AND trigger alert
    await writeJson(path.join(coordinator.getSlotStateDir('boss:default'), 'platform-stop.json'), {
      code: 'CAPTCHA_REQUIRED',
      summary: '真实滑块风控验证'
    })
    await watcher.scanPlatformFilesOnce()
    await vi.advanceTimersByTimeAsync(1_500)
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toMatchObject({ source: 'platform_stop', platform: 'boss' })
    watcher.dispose()
    vi.useRealTimers()

    const riskSnap = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => false
    })
    expect(riskSnap.boss?.[0]).toMatchObject({
      riskHold: true,
      writeBlocked: true,
      schedulable: false,
      healthStatus: 'risk_hold'
    })

    // Negative control: live PID concurrent lock (`pidAlive=true`) STILL marks write_blocked + schedulable=false
    const liveSnap = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => true
    })
    expect(liveSnap.zhilian?.find((s) => s.accountId === 'default')).toMatchObject({
      writeBlocked: true,
      writeBlockKind: 'active_lock',
      schedulable: false,
      healthStatus: 'write_blocked'
    })
  })

  it('2b: skips ONLY matching (same account + same candidate) across greet, send, and request_attachment with 0 CLI calls while passing all other candidates and other accounts with zero interception', async () => {
    const dir = await makeTempDir('cand-skip-2b-')
    const stateRoot = path.join(dir, 'state')
    const skillsDir = await createFakeSkillsDir(dir)
    const cliExecCalls: Array<{ platform: string; args: string[] }> = []

    const mockExec: CommandExecutor = async ({ args, env }) => {
      const bin = path.basename(args[0] ?? '')
      const sub = args[1] ?? ''
      const plat = bin.includes('boss')
        ? 'boss'
        : bin.includes('zhilian')
          ? 'zhilian'
          : bin.includes('liepin')
            ? 'liepin'
            : '51job'
      if (sub === 'whoami') {
        const isSlot2 =
          String(env?.RECRUITING_SLOT_KEY ?? '').includes('slot-2') ||
          String(env?.RECRUITING_STATE_ROOT ?? '').includes('slot-2') ||
          args.some((a) => a.includes('slot-2'))
        const uidVal = plat === 'boss' ? 'boss-1001' : isSlot2 ? '2002' : '1001'
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              loggedIn: true,
              isLoggedIn: true,
              accountId: uidVal,
              userId: uidVal,
              accountName: isSlot2 ? '测试智联副号' : '测试招聘主号'
            }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        // Return full structured online resume so Guardrail C verifies Candidate B
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: {
              uid: 'cand-B',
              securityId: 'sec-cand-B',
              encryptGeekId: 'enc-cand-B',
              resumeNumber: 'RN-B',
              name: '李四',
              workExperiences: [
                {
                  company: '中科光学研究院',
                  position: '高级光学研发工程师',
                  duration: '2021.07 - 2026.12',
                  description: '负责高精度激光光学系统设计、像差优化、Zemax 仿真与整机装调验证。'
                }
              ],
              educationExperiences: [
                { school: '中国科学技术大学', major: '光学工程', degree: '硕士', duration: '2018-2021' }
              ],
              resumeText:
                '姓名：李四\n学历：中国科学技术大学 光学工程 硕士（2018-2021）\n工作经历：中科光学研究院 高级光学研发工程师（2021.07-2026.12），主导高精度激光光学系统设计、Zemax 仿真优化、镜头公差分析与批量产线装调验证，具备完整量产落地经验与多项核心专利。',
              rawResumeText:
                '姓名：李四\n学历：中国科学技术大学 光学工程 硕士（2018-2021）\n工作经历：中科光学研究院 高级光学研发工程师（2021.07-2026.12），主导高精度激光光学系统设计、Zemax 仿真优化、镜头公差分析与批量产线装调验证，具备完整量产落地经验与多项核心专利。'
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('--execute')) {
        cliExecCalls.push({ platform: plat, args: [...args] })
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          data: { sent: true, greeted: true, requested: true, messageId: 'msg-ok-1' }
        }),
        stderr: ''
      }
    }

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: mockExec
    })

    try {
      const zlSlot2 = await plugin.configStore.addChannelAccountSlot('zhilian', {
        accountId: 'slot-2',
        label: '智联副号'
      })
      plugin.coordinator.registerAccountSlot(zlSlot2)
      await plugin.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT, 'default')
      await plugin.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT, 'default')
      await plugin.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          ...VALID_ZHILIAN_SNAPSHOT,
          cookies: [
            { name: 'at', value: 'synth-at-slot2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'synth-rt-slot2', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'slot-2'
      )

      // Seed verified full online resumes for Candidate B on BOSS and Zhilian so greet Guardrail C passes
      await plugin.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'boss',
        account: 'default',
        candidateRef: 'sec-cand-B',
        input: { securityId: 'sec-cand-B', uid: 'cand-B' }
      })
      await plugin.toolRegistry.invokeTool('recruit_channel_resume', {
        platform: 'zhilian',
        account: 'default',
        candidateRef: 'RN-B',
        input: { resumeNumber: 'RN-B', uid: 'cand-B' }
      })

      // Seed BOSS default with:
      //  - a dead write lock for Candidate A (`uid: 'cand-A'`, `securityId: 'sec-cand-A'`) WITHOUT sibling intent file
      //    so we also test preserving candidate-skip-marker when Candidate B archives the dead lock!
      const bossHexDir = path.join(plugin.coordinator.getSlotStateDir('boss:default'), 'b'.repeat(64))
      const bossDeadLockPath = path.join(bossHexDir, 'account.lock')
      await writeJson(bossDeadLockPath, {
        pid: 987654,
        operation: 'greet',
        requestId: 'boss-dead-cand-A',
        uid: 'cand-A',
        securityId: 'sec-cand-A',
        hasSubmission: true,
        startedAt: '2026-12-20T09:00:00Z'
      })

      // Seed Zhilian default with SQLite unresolved row for Candidate A (`uid: 'cand-A'`)
      const zlDefWs = plugin.coordinator.getSlotWorkspaceDir('zhilian:default')!
      await writeJson(path.join(zlDefWs, '招聘配置', 'zhilian', '当前配置.json'), {
        account: { expectedUserId: '1001' }
      })
      const zlDefDbPath = path.join(zlDefWs, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(zlDefDbPath), { recursive: true })
      const db = new DatabaseSync(zlDefDbPath)
      db.exec(
        `CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT)`
      )
      db.prepare(`INSERT INTO action_events VALUES (?, ?, ?, ?, ?, ?)`).run(
        '1001',
        'zl-req-cand-A',
        'unknown',
        'request-attachment',
        '2026-12-20T10:00:00Z',
        'cand-A'
      )
      db.close()

      // 1. BOSS greet for Candidate A (matched via securityId alias!) -> non-fatal skip, 0 CLI calls!
      const bossGreetSkipA = (await plugin.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        account: 'default',
        execute: true,
        securityId: 'sec-cand-A',
        candidate: { uid: 'cand-A', securityId: 'sec-cand-A', encryptJobId: 'job-1', expectId: 'exp-1' }
      })) as { ok: boolean; errorCode: string | null; data: Record<string, unknown> }
      expect(bossGreetSkipA.ok).toBe(true)
      expect(bossGreetSkipA.errorCode).toBeNull()
      expect(bossGreetSkipA.data).toMatchObject({
        skipped: true,
        skippedByGuard: true,
        nonFatal: true,
        skipCandidate: true,
        doNotResend: true,
        accountBlocked: false,
        retryPolicy: 'never',
        sent: false,
        executed: false,
        retryExecuted: false,
        shouldContinueNextCandidate: true,
        accountHealthy: true,
        code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP'
      })
      expect(cliExecCalls).toHaveLength(0)

      // 2. BOSS greet for Candidate B -> ZERO interception, executes CLI normally AND archives dead lock while saving skip marker for A!
      const bossGreetOkB = (await plugin.toolRegistry.invokeTool('recruit_channel_greet', {
        platform: 'boss',
        account: 'default',
        execute: true,
        securityId: 'sec-cand-B',
        candidate: { uid: 'cand-B', securityId: 'sec-cand-B', encryptJobId: 'job-1', expectId: 'exp-2' }
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(bossGreetOkB.ok).toBe(true)
      expect(bossGreetOkB.data?.skipped).not.toBe(true)
      expect(cliExecCalls).toHaveLength(1)
      // Dead lock was auto-archived so CLI won't hit lock contention
      await expect(fs.access(bossDeadLockPath)).rejects.toThrow()

      // 3. BOSS send for Candidate A AFTER dead lock was archived -> STILL skipped via preserved candidate-skip-marker (never resent)!
      const bossSendSkipA = (await plugin.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'boss',
        account: 'default',
        execute: true,
        uid: 'cand-A',
        message: '你好，方便发份简历吗？'
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(bossSendSkipA.ok).toBe(true)
      expect(bossSendSkipA.data).toMatchObject({
        skipped: true,
        code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
        shouldContinueNextCandidate: true
      })
      expect(cliExecCalls).toHaveLength(1)

      // 4. Zhilian default request_attachment for Candidate A -> non-fatal skip, 0 additional CLI calls!
      const zlPlanPath = path.join(dir, 'zl-plan.json')
      await writeJson(zlPlanPath, { uid: 'cand-A', jobNumber: 'J-1' })
      const zlReqSkipA = (await plugin.toolRegistry.invokeTool('recruit_channel_request_attachment', {
        platform: 'zhilian',
        account: 'default',
        uid: 'cand-A',
        input: { plan: zlPlanPath },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(zlReqSkipA.ok).toBe(true)
      expect(zlReqSkipA.data).toMatchObject({
        skipped: true,
        code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
        shouldContinueNextCandidate: true
      })
      expect(cliExecCalls).toHaveLength(1)

      // 5. Zhilian default send & request_attachment for Candidate B -> ZERO interception!
      const zlPlanB = path.join(dir, 'zl-plan-b.json')
      await writeJson(zlPlanB, { uid: 'cand-B', jobNumber: 'J-1' })
      const zlReqOkB = (await plugin.toolRegistry.invokeTool('recruit_channel_request_attachment', {
        platform: 'zhilian',
        account: 'default',
        uid: 'cand-B',
        input: { plan: zlPlanB },
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(zlReqOkB.ok).toBe(true)
      expect(zlReqOkB.data?.skipped).not.toBe(true)
      expect(cliExecCalls).toHaveLength(2)

      // 6. Zhilian DIFFERENT account (`slot-2`) + SAME candidate (`cand-A`) -> ZERO interception (strict account isolation)!
      const zlSlot2SendA = (await plugin.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'zhilian',
        account: 'slot-2',
        uid: 'cand-A',
        message: '您好，我们团队正在招聘光学工程师。',
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(zlSlot2SendA.ok).toBe(true)
      expect(zlSlot2SendA.data?.skipped).not.toBe(true)
      expect(cliExecCalls).toHaveLength(3)
    } finally {
      plugin.dispose()
    }
  })

  it('2b-postwrite: exitCode=4 unknown_write_state records non-destructive candidate skip marker, enriches shouldContinueNextCandidate=true, and does NOT lock the account or fail subsequent candidates', async () => {
    const dir = await makeTempDir('cand-skip-exit4-')
    const stateRoot = path.join(dir, 'state')
    const skillsDir = await createFakeSkillsDir(dir)

    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      executor: async () => ({
        exitCode: 4,
        stdout: JSON.stringify({
          ok: false,
          status: 'unknown',
          outcome: 'unknown',
          error: { code: 'ACCOUNT_ACTION_UNRESOLVED', message: 'response interrupted after send' }
        }),
        stderr: ''
      })
    })

    const res = await runner.channelGreet('boss', {
      execute: true,
      requestId: 'boss-greet-exit4-1',
      input: {
        source: 'recommend',
        candidate: {
          uid: 'cand-exit4-A',
          securityId: 'sec-exit4-A',
          encryptJobId: 'job-1',
          expectId: 'exp-1',
          geekSource: 0
        },
        jobName: '光学工程师',
        template: '你好'
      }
    })
    expect(res.ok).toBe(false)
    expect(res.exitCode).toBe(4)
    expect(res.data).toMatchObject({
      candidateScopedSkip: true,
      shouldContinueNextCandidate: true,
      accountHealthy: true,
      retryExecuted: false
    })

    // Candidate skip marker was persisted so future inspection immediately matches cand-exit4-A / sec-exit4-A
    const bossDir = path.join(stateRoot, 'boss-operations')
    const inspection = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      isPidAlive: () => false
    })
    expect(matchCandidateHistoricalUnresolved(inspection, ['sec-exit4-A'])).toMatchObject({
      matchedCandidateId: 'sec-exit4-A',
      requestId: 'boss-greet-exit4-1'
    })
    expect(matchCandidateHistoricalUnresolved(inspection, ['cand-other-Z'])).toBeNull()
  })

  it('2c: verify_and_recover succeeds despite historical unresolved intents, dead write locks (hasSubmission=true), and corrupt unattributable records (auto-auditing corrupt records safely without touching SQLite DB), while STILL refusing live PID lock and real platform risk stop', async () => {
    const dir = await makeTempDir('cand-skip-2c-')
    const stateRoot = path.join(dir, 'state')
    const skillsDir = await createFakeSkillsDir(dir)

    let fakePidAlive = false
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => fakePidAlive,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { accountId: '1001', accountName: '测试智联号', loggedIn: true }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
          stderr: ''
        }
      }
    })

    try {
      await plugin.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT, 'default')
      const zlDir = plugin.coordinator.getSlotStateDir('zhilian:default')
      const zlWs = plugin.coordinator.getSlotWorkspaceDir('zhilian:default')!
      await writeJson(path.join(zlWs, '招聘配置', 'zhilian', '当前配置.json'), {
        account: { expectedUserId: '1001' }
      })

      // Seed:
      // 1. Stale session-expiry platform-stop (recoverable via verify_and_recover)
      await writeJson(path.join(zlDir, 'platform-stop.json'), {
        code: 'ZHILIAN_SESSION_INVALID',
        httpStatus: 401,
        summary: '401 登录态过期，请重新登录'
      })
      await plugin.coordinator.enterInterventionRequired(
        'zhilian:default',
        'ZHILIAN_SESSION_INVALID',
        '登录态失效',
        'risk_or_auth'
      )

      // 2. Dead write lock (hasSubmission=true, pidAlive=false) with candidate attribution
      const deadLockPath = path.join(zlDir, 'account.lock')
      await writeJson(deadLockPath, {
        pid: 888777,
        phase: 'write',
        operation: 'send-message',
        requestId: 'req-dead-recover-1',
        uid: 'cand-dead-recover',
        hasSubmission: true
      })

      // 3. Corrupt unattributable request JSON + corrupt SQLite DB
      const corruptReqPath = path.join(zlDir, 'requests', 'corrupt-unattributable.json')
      await fs.mkdir(path.dirname(corruptReqPath), { recursive: true })
      await fs.writeFile(corruptReqPath, '{not valid json', 'utf8')
      const dbPath = path.join(zlWs, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      const corruptDbBytes = Buffer.from('corrupt-sqlite-bytes-do-not-overwrite', 'utf8')
      await fs.writeFile(dbPath, corruptDbBytes)

      // Live PID lock MUST STILL block verify_and_recover with ACCOUNT_LOCK_ACTIVE_PID
      fakePidAlive = true
      const liveBlocked = (await plugin.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'default',
          confirmedByUser: true,
          userCommandQuote: '恢复智联账号',
          reason: 'HR 确认恢复智联'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(liveBlocked.ok).toBe(false)
      expect(liveBlocked.code).toBe('ACCOUNT_LOCK_ACTIVE_PID')

      // Switch back to dead PID -> verify_and_recover MUST SUCCEED without being blocked by dead lock or corrupt records!
      fakePidAlive = false
      const recovered = (await plugin.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'default',
          confirmedByUser: true,
          userCommandQuote: '恢复智联账号',
          reason: 'HR 确认恢复智联'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; recovered?: boolean }
      expect(recovered.ok).toBe(true)
      expect(recovered.recovered).toBe(true)
      expect(plugin.coordinator.getStatus('zhilian:default').state).not.toBe('intervention_required')
      expect(plugin.coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()

      // Verify dead lock archived, corrupt JSON quarantined with audit receipt under resolved/, SQLite untouched,
      // and candidate-skip-marker preserved for cand-dead-recover!
      await expect(fs.access(deadLockPath)).rejects.toThrow()
      await expect(fs.access(corruptReqPath)).rejects.toThrow()
      expect(Buffer.compare(await fs.readFile(dbPath), corruptDbBytes)).toBe(0)
      const resolvedFiles = await fs.readdir(path.join(zlDir, 'resolved'))
      expect(resolvedFiles.some((f) => f.startsWith('corrupt-history-audit-'))).toBe(true)

      const postInspect = await inspectSlotLocksAndIntents(zlDir, {
        platform: 'zhilian',
        workspaceDir: zlWs,
        isPidAlive: () => false
      })
      expect(matchCandidateHistoricalUnresolved(postInspect, ['cand-dead-recover'])).not.toBeNull()

      // Direct auditAndSkipCorruptOrUnattributableHistory refuses mutation when real platform-stop exists
      await writeJson(path.join(zlDir, 'platform-stop.json'), {
        code: 'ZHILIAN_RISK_BLOCKED',
        summary: '真实滑块风控'
      })
      const guardedLock = path.join(zlDir, 'account.lock')
      await writeJson(guardedLock, { pid: 123456, phase: 'write', requestId: 'req-under-risk' })
      const guardedAudit = await auditAndSkipCorruptOrUnattributableHistory(zlDir, {
        platform: 'zhilian',
        workspaceDir: zlWs,
        isPidAlive: () => false,
        archiveDeadWriteLocks: true
      })
      expect(guardedAudit.auditedCount).toBe(0)
      await expect(fs.access(guardedLock)).resolves.toBeUndefined()

      // Real platform risk stop STILL blocks verify_and_recover!
      const riskBlocked = (await plugin.toolRegistry.invokeTool(
        'recruit_channel_handover_control',
        {
          action: 'verify_and_recover',
          platform: 'zhilian',
          account: 'default',
          confirmedByUser: true,
          userCommandQuote: '强行恢复',
          reason: '测试真实风控不可绕过'
        },
        { callerBotHandle: 'zp', sessionId: 'hr-main', isAutomatedTurn: false }
      )) as { ok: boolean; code?: string }
      expect(riskBlocked.ok).toBe(false)
      expect(riskBlocked.code).toBe('REAL_PLATFORM_RISK_PRESERVED')
    } finally {
      plugin.dispose()
    }
  })

  it('helper parity: recordCandidateUnresolvedSkipMarker writes 0600 marker readable by inspectSlotLocksAndIntents across accounts without leaking owner IDs', async () => {
    const dir = await makeTempDir('cand-skip-marker-')
    const slotDir = path.join(dir, 'boss-operations')
    const markerPath = await recordCandidateUnresolvedSkipMarker(slotDir, {
      platform: 'boss',
      expectedUserId: 'owner-999',
      requestId: 'req-marker-1',
      operation: 'greet',
      candidateIds: ['cand-X', 'sec-cand-X']
    })
    expect(markerPath).toBeTruthy()
    const stat = await fs.stat(markerPath!)
    expect(stat.mode & 0o777).toBe(0o600)

    const inspection = await inspectSlotLocksAndIntents(slotDir, {
      platform: 'boss',
      expectedUserId: 'owner-999',
      isPidAlive: () => false
    })
    expect(matchCandidateHistoricalUnresolved(inspection, ['sec-cand-X'])?.requestId).toBe('req-marker-1')
    expect(matchCandidateHistoricalUnresolved(inspection, ['owner-999'])).toBeNull()
    expect(matchCandidateHistoricalUnresolved(inspection, ['cand-Y'])).toBeNull()
  })

  it('611fc2d2 upstream contract parity: aligns CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP, skipCandidate/accountBlocked flags, BOSS skipped-candidates.json, 3 new doctor warnings, and bundled vendor manifest', async () => {
    const dir = await makeTempDir('cand-skip-611fc2d2-')
    const stateRoot = path.join(dir, 'state')
    const skillsDir = await createFakeSkillsDir(dir)
    const botsDir = path.join(dir, 'bots')

    // 1. EXPECTED_BUSINESS_SKIP_CODES + incident-reporter zero P1 suppression
    for (const code of [
      'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
      'JOB_PRIOR_ACTION_UNKNOWN_SKIP',
      'CANDIDATE_UNRESOLVED_SKIPPED',
      'STALE_LOCK_AUTO_ARCHIVABLE',
      'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE'
    ]) {
      expect(EXPECTED_BUSINESS_SKIP_CODES.has(code), `${code} must be in EXPECTED_BUSINESS_SKIP_CODES`).toBe(
        true
      )
      expect(isBenignNonFaultError(code, 'prior unresolved lock text')).toBe(true)
      expect(
        classifyToolOrCliFault({
          platform: 'zhilian',
          errorCode: code,
          errorMessage: 'unresolved write lock mentioned in message',
          exitCode: 3
        })
      ).toBeNull()
    }
    // Generic flag-based skip (`skipCandidate=true, accountBlocked=false`) must never fire P1 even on exitCode 4
    expect(
      classifyToolOrCliFault({
        platform: 'boss',
        errorCode: 'WRITE_UNKNOWN_STATE',
        errorMessage: 'single candidate unknown',
        exitCode: 4,
        errorMeta: { skipCandidate: true, doNotResend: true, accountBlocked: false }
      })
    ).toBeNull()

    // 2. Upstream CLI returning CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP (status=blocked, exit 3, retryPolicy=never)
    let cliCalls = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: async ({ args }) => {
        const sub = args[1] ?? ''
        if (sub === 'whoami') {
          const bin = path.basename(args[0] ?? '')
          const isBoss = bin.includes('boss')
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                loggedIn: true,
                isLoggedIn: true,
                accountId: isBoss ? 'boss-owner-1' : 'zl-owner-1',
                userId: isBoss ? 'boss-owner-1' : 'zl-owner-1',
                accountName: '测试招聘号'
              }
            }),
            stderr: ''
          }
        }
        cliCalls += 1
        if (sub === 'doctor') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                ready: true,
                workspace: { initialized: true, configured: true },
                account: { bound: true },
                warnings: [
                  { code: 'CANDIDATE_UNRESOLVED_SKIPPED', message: '1 candidate skipped', accountBlocked: false },
                  { code: 'STALE_LOCK_AUTO_ARCHIVABLE', message: 'dead lock auto-archivable' },
                  { code: 'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE', message: 'corrupt request auto-archivable' }
                ],
                issues: []
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            retryPolicy: 'never',
            error: {
              code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
              requestId: 'orig-zl-req-77',
              message: 'Prior write to this candidate has unknown outcome; skip candidate.',
              details: {
                scope: 'candidate_item',
                skipCandidate: true,
                doNotResend: true,
                accountBlocked: false,
                originalRequestId: 'orig-zl-req-77',
                originalOperation: 'send-message',
                uid: 'cand-upstream-77'
              }
            }
          }),
          stderr: ''
        }
      }
    })

    try {
      await plugin.coordinator.syncFromBrowserSnapshot('zhilian', VALID_ZHILIAN_SNAPSHOT, 'default')
      await plugin.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT, 'default')

      // Direct NodeCliRunner preserves upstream skip metadata & never marks risk/auth
      const rawRes = await plugin.cliRunner.channelSend('zhilian', {
        execute: true,
        input: { uid: 'cand-upstream-77', message: '你好，方便聊聊吗？' }
      })
      expect(rawRes.errorCode).toBe('CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP')
      expect(rawRes.signal.isRiskBlocked).toBe(false)
      expect(rawRes.signal.isAuthLost).toBe(false)
      expect(rawRes.errorMeta).toMatchObject({
        skipCandidate: true,
        doNotResend: true,
        accountBlocked: false,
        retryPolicy: 'never',
        originalRequestId: 'orig-zl-req-77'
      })
      expect(rawRes.data).toMatchObject({
        skipped: true,
        skipCandidate: true,
        doNotResend: true,
        accountBlocked: false,
        shouldContinueNextCandidate: true,
        accountHealthy: true,
        originalRequestId: 'orig-zl-req-77'
      })

      // Tool invocation normalizes upstream CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP into non-fatal skip & keeps slot healthy
      const toolRes = (await plugin.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'zhilian',
        account: 'default',
        uid: 'cand-upstream-77',
        message: '你好，方便聊聊吗？',
        execute: true
      })) as { ok: boolean; errorCode: string | null; data: Record<string, unknown> }
      expect(toolRes.ok).toBe(true)
      expect(toolRes.errorCode).toBeNull()
      expect(toolRes.data).toMatchObject({
        skipped: true,
        skipCandidate: true,
        doNotResend: true,
        accountBlocked: false,
        retryPolicy: 'never',
        shouldContinueNextCandidate: true,
        accountHealthy: true,
        code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
        originalRequestId: 'orig-zl-req-77'
      })
      expect(plugin.coordinator.getStatus('zhilian:default').workspaceWarning).toBeNull()
      expect(plugin.coordinator.getStatus('zhilian:default').state).not.toBe('intervention_required')

      // 3. BOSS skipped-candidates.json read-only ingestion skips at 0-CLI-spawn while other candidates pass
      const bossHexDir = path.join(plugin.coordinator.getSlotStateDir('boss:default'), 'c'.repeat(64))
      await writeJson(path.join(bossHexDir, 'skipped-candidates.json'), {
        schemaVersion: 1,
        accountId: 'boss-owner-1',
        updatedAt: '2026-12-22T06:00:00Z',
        records: [
          {
            requestId: 'boss-skip-ledger-1',
            operation: 'send',
            status: 'unknown',
            uid: 'boss-skipped-u1',
            securityId: 'sec-boss-skipped-u1',
            hasSubmission: true
          }
        ]
      })
      const callsBeforeBossSkip = cliCalls
      const bossSkippedRes = (await plugin.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'boss',
        account: 'default',
        uid: 'boss-skipped-u1',
        message: '你好，方便看下岗位吗？',
        execute: true
      })) as { ok: boolean; data: Record<string, unknown> }
      expect(bossSkippedRes.ok).toBe(true)
      expect(bossSkippedRes.data).toMatchObject({
        skipped: true,
        code: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
        originalRequestId: 'boss-skip-ledger-1',
        skipCandidate: true,
        doNotResend: true,
        accountBlocked: false
      })
      expect(cliCalls).toBe(callsBeforeBossSkip)

      // 4. 3 new doctor warnings keep configuredAccounts healthy & diagnostics pass & blockerWatcher silent
      const snap = await buildConfiguredAccountsSnapshot({
        configStore: plugin.configStore,
        coordinator: plugin.coordinator,
        isPidAlive: () => false,
        doctorSnapshots: {
          'zhilian:default': {
            ready: true,
            warnings: [
              { code: 'CANDIDATE_UNRESOLVED_SKIPPED', accountBlocked: false },
              { code: 'STALE_LOCK_AUTO_ARCHIVABLE', accountBlocked: false },
              { code: 'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE', accountBlocked: false }
            ],
            unresolvedRequests: [{ requestId: 'orig-zl-req-77', action: 'send-message', status: 'unknown' }]
          }
        }
      })
      expect(snap.zhilian?.[0]).toMatchObject({
        healthStatus: 'healthy',
        schedulable: true,
        writeBlocked: false
      })

      const diag = await runRecruitingDiagnostics({
        configStore: plugin.configStore,
        zhiyuClient: plugin.zhiyuClient,
        channelCoordinator: plugin.coordinator,
        cliRunner: plugin.cliRunner
      })
      expect(diag.items.find((i) => i.id === 'zhilian')?.status).toBe('pass')

      vi.useFakeTimers()
      const alerts: unknown[] = []
      const watcher = new SpecialistBlockerWatcher({
        configStore: plugin.configStore,
        platformStateRoot: stateRoot,
        botsCacheDir: botsDir,
        graceWindowMs: 500,
        isPidAlive: () => false,
        deliverToDispatcher: async (ev) => {
          alerts.push(ev)
          return true
        }
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: 'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
        errorMessage: 'WRITE_LOCK_PRESENT or unresolved mentioned',
        errorMeta: { skipCandidate: true, doNotResend: true, accountBlocked: false }
      })
      watcher.observeToolOrCliBlocker({
        platform: 'zhilian',
        errorCode: 'STALE_LOCK_AUTO_ARCHIVABLE',
        errorMessage: 'dead lock auto archivable'
      })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(alerts).toHaveLength(0)
      watcher.dispose()
      vi.useRealTimers()

      // 5. Bundled vendor manifest reflects immutable upstream commit 611fc2d22006 (or successor 6fbd23e9460e)
      const manifestPath = path.resolve(
        process.cwd(),
        'vendor',
        'recruiting-skills',
        'cli-bundle-manifest.json'
      )
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { commitSha?: string }
      expect(['611fc2d22006', 'a41ecfdc3556', '68d7a129f1e5', 'f52a1341e1c2', '6fbd23e9460e']).toContain(manifest.commitSha)
    } finally {
      plugin.dispose()
    }
  })

  it('presets & SOP parity: all 7 recruiting presets/manuals reflect candidate-scoped skip and never instruct whole-account pause for historical unresolved writes', async () => {
    const repoRoot = path.resolve(process.cwd(), '..', '..')
    const filesToCheck = [
      'presets/bots-team.json',
      'presets/zhiyu-recruiting/AGENTS.md',
      'presets/skills/zp-dispatch-playbook/SKILL.md',
      'presets/skills/boss-cli-manual/SKILL.md',
      'presets/skills/zhilian-cli-manual/SKILL.md',
      'presets/skills/liepin-cli-manual/SKILL.md',
      'presets/skills/51job-cli-manual/SKILL.md'
    ]
    for (const relPath of filesToCheck) {
      const content = await fs.readFile(path.join(repoRoot, relPath), 'utf8')
      expect(content, `${relPath} must mention CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`).toMatch(
        /CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP/
      )
      expect(content, `${relPath} must keep slot healthy / continue next candidate`).toMatch(
        /继续处理下一位|继续下一位|不影响后续/
      )
    }
    // Sanity check bots-team.json remains valid JSON
    const botsTeamRaw = await fs.readFile(path.join(repoRoot, 'presets/bots-team.json'), 'utf8')
    expect(() => JSON.parse(botsTeamRaw)).not.toThrow()
  })
})

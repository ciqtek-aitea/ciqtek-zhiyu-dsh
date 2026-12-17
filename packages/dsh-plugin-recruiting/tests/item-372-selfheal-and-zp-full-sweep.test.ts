import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CLEAR_DEAD_LOCK_TOOL_NAME,
  RECRUITING_SYSTEM_PROMPT,
  ZP_PRODUCT_CAPABILITY_GUIDE,
  apply as applyRecruitingPlugin,
  buildRecruitingDshToolSpecs,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  autoHealZeroSideEffectSlotLocks,
  classifyBossJournalReceipt,
  computeBossAccountJournalHash,
  computePlatformAccountSessionHash,
  inspectPlatformSqliteUnresolvedActions,
  inspectSlotLocksAndIntents,
  isReconcileMutexLockFilename
} from '../src/host/services/lock-inspector.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import type { BlockerAlertItem, ChannelClearDeadLockResult } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, payload: unknown, mode = 0o600): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode
  })
}

async function createFakeSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
    const cliPath = path.join(skillsDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '#!/usr/bin/env node\nconsole.log("{}")\n', {
      encoding: 'utf8',
      mode: 0o755
    })
  }
  return skillsDir
}

async function seedBotsStore(
  dshHome: string,
  extra?: { tickets?: Array<Record<string, unknown>> }
): Promise<{
  zpSessionId: string
  bossSessionId: string
  zhilianSessionId: string
  liepinSessionId: string
  job51SessionId: string
  xsSessionId: string
}> {
  const botsCacheDir = path.join(dshHome, 'cache', 'bots')
  const ids = {
    zpSessionId: 'sess-zp-372',
    bossSessionId: 'sess-boss-372',
    zhilianSessionId: 'sess-zhilian-372',
    liepinSessionId: 'sess-liepin-372',
    job51SessionId: 'sess-job51-372',
    xsSessionId: 'sess-xs-372'
  }
  await writeJson(path.join(botsCacheDir, 'bots.json'), {
    bots: [
      { id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: ids.zpSessionId },
      { id: 'bot-boss', handle: 'boss', name: 'BOSS专员', role: 'specialist', sessionId: ids.bossSessionId },
      { id: 'bot-zhilian', handle: 'zhilian', name: '智联专员', role: 'specialist', sessionId: ids.zhilianSessionId },
      { id: 'bot-liepin', handle: 'liepin', name: '猎聘专员', role: 'specialist', sessionId: ids.liepinSessionId },
      { id: 'bot-job51', handle: 'job51', name: '51job专员', role: 'specialist', sessionId: ids.job51SessionId },
      { id: 'bot-xs', handle: 'xs', name: '销售提成专员', role: 'specialist', sessionId: ids.xsSessionId }
    ]
  })
  if (extra?.tickets) {
    await writeJson(path.join(botsCacheDir, 'tickets.json'), { tickets: extra.tickets })
  }
  return ids
}

async function seedPlatformActionsSqlite(
  workspaceDir: string,
  platform: 'liepin' | '51job',
  rows: Array<{
    requestId: string
    account?: string
    budget?: string
    status: string
    createdAt?: string
  }>
): Promise<string> {
  const dbPath = path.join(workspaceDir, '招聘档案', platform, `${platform}-ledger.sqlite`)
  await fs.mkdir(path.dirname(dbPath), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS actions (
        request_id TEXT PRIMARY KEY,
        account TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        input TEXT NOT NULL,
        budget TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    const stmt = db.prepare(
      'INSERT INTO actions (request_id, account, input_hash, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    const nowIso = '2026-12-17T06:00:00.000Z'
    for (const r of rows) {
      stmt.run(
        r.requestId,
        r.account ?? 'acc-default',
        `hash-${r.requestId}`,
        JSON.stringify({ requestId: r.requestId }),
        r.budget ?? 'greet',
        r.status,
        null,
        r.createdAt ?? nowIso,
        r.createdAt ?? nowIso
      )
    }
  } finally {
    db.close()
  }
  return dbPath
}

function readSqliteActionStatuses(dbPath: string): Record<string, string> {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db.prepare('SELECT request_id, status FROM actions').all() as Array<{
      request_id: string
      status: string
    }>
    const map: Record<string, string> = {}
    for (const r of rows) {
      map[r.request_id] = r.status
    }
    return map
  } finally {
    db.close()
  }
}

function checkSqliteIntegrity(dbPath: string): string {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined
    return String(row?.integrity_check ?? '')
  } finally {
    db.close()
  }
}

function createMockCordisHarness() {
  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<(exec: DshToolExecution) => unknown> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx: DshCordisContext = {
    tools: {
      register: (tool: DshToolDefinition) => {
        registeredTools.set(tool.name, tool)
        return () => {
          registeredTools.delete(tool.name)
        }
      },
      guard: (fn: (exec: DshToolExecution) => unknown) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      }
    },
    on: (event: string, listener: (...args: unknown[]) => unknown) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const idx = cur.indexOf(listener)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    effect: (fn: () => void | (() => void)) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    inject: () => () => undefined
  }

  const runGuards = (exec: DshToolExecution) => {
    for (const g of guards) {
      const res = g(exec)
      if (res) return res as { reason: string; info?: { code?: string } }
    }
    return undefined
  }

  const runPreExecute = async (exec: DshToolExecution): Promise<DshPreToolDecision> => {
    const handlers = listeners.get('tools/pre-execute') ?? []
    let idx = 0
    const next = async (): Promise<DshPreToolDecision> => {
      if (idx >= handlers.length) return { kind: 'allow' }
      const fn = handlers[idx++]!
      return (await fn(exec, next)) as DshPreToolDecision
    }
    return next()
  }

  const emitSessionEvent = (...args: unknown[]) => {
    for (const fn of listeners.get('session/event') ?? []) {
      fn(...args)
    }
  }

  const dispose = () => {
    for (const d of disposers.reverse()) {
      try {
        d()
      } catch {
        // ignore
      }
    }
  }

  return { ctx, registeredTools, runGuards, runPreExecute, emitSessionEvent, dispose }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #372 — Layer 1 Silent Self-Heal + Layer 2 @zp One-Shot Full Sweep & SQLite Settlement', () => {
  it('Layer 1a: 0-byte, dead-PID, and aged unreadable reconcile.lock are classified as reconcile_mutex and silently auto-heal with 0 blocker banners; live-PID reconcile.lock is NEVER deleted', async () => {
    const root = await makeTempDir('dsh-372-reconcile-lock-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const wsDir = path.join(root, 'ws')
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(zlDir, { recursive: true })

    expect(isReconcileMutexLockFilename('reconcile.lock')).toBe(true)
    expect(isReconcileMutexLockFilename('abc.reconcile.lock')).toBe(true)
    expect(isReconcileMutexLockFilename('account.lock')).toBe(false)

    // 1. 0-byte reconcile.lock (exact Chuangan Neo incident!)
    const reconcileLockPath = path.join(zlDir, 'reconcile.lock')
    await fs.writeFile(reconcileLockPath, '', 'utf8')

    const inspectedEmpty = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(inspectedEmpty.staleLocks).toHaveLength(0)
    expect(inspectedEmpty.activePidLocks).toHaveLength(0)
    expect(inspectedEmpty.selfHealingLocks).toHaveLength(1)
    expect(inspectedEmpty.selfHealingLocks[0]).toMatchObject({
      lockKind: 'reconcile_mutex',
      suppressedSelfHealing: true
    })

    // Coordinator refresh silently archives 0-byte reconcile.lock -> ZERO amber/red banner!
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false
    })
    await host.coordinator.refreshResidualLockWarnings({ platforms: ['zhilian'], force: true })
    expect(host.coordinator.getStatus('zhilian').workspaceWarning).toBeNull()
    await expect(fs.lstat(reconcileLockPath)).rejects.toThrow()
    const resolvedEntries = await fs.readdir(path.join(zlDir, 'resolved'))
    expect(resolvedEntries.some((f) => f.includes('dsh-lock-archived'))).toBe(true)

    // 2. Dead-PID reconcile.lock -> silently auto-healed by SpecialistBlockerWatcher (0 escalations!)
    await writeJson(reconcileLockPath, { pid: 88881, operation: 'reconcile', startedAt: '2026-12-17T05:00:00.000Z' })
    await writeJson(path.join(root, 'bots', 'bots.json'), {
      version: 1,
      bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', sessionId: 'sess-zp-w' }]
    })
    const delivered: BlockerAlertItem[] = []
    const watcher = new SpecialistBlockerWatcher({
      configStore: new ConfigStore({ hrWorkspace: wsDir, platformStateRoot: stateRoot }),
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
    await expect(fs.lstat(reconcileLockPath)).rejects.toThrow()
    await watcher.scanPlatformFilesOnce()
    await new Promise((r) => setTimeout(r, 20))
    expect(delivered).toHaveLength(0)
    expect(watcher.listActiveAlerts()).toHaveLength(0)
    watcher.dispose()

    // 3. Aged unreadable reconcile.lock -> silently auto-healed before write in NodeCliRunner!
    await fs.writeFile(reconcileLockPath, '{CORRUPT_RECONCILE', 'utf8')
    const oldTime = new Date(Date.now() - 120_000)
    await fs.utimes(reconcileLockPath, oldTime, oldTime)
    const runner = new NodeCliRunner({
      recruitingSkillsPath: skillsDir,
      hrWorkspace: wsDir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false,
      executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
    })
    await runner.channelGreet('zhilian', {
      execute: true,
      requestId: 'zl-after-reconcile-heal',
      input: { plan: '/tmp/plan.json', greetingText: '您好，看到您的简历很匹配，方便聊聊吗？' }
    })
    await expect(fs.lstat(reconcileLockPath)).rejects.toThrow()

    // 4. LIVE-PID reconcile.lock -> treated as activePidLock and NEVER deleted!
    await writeJson(reconcileLockPath, { pid: 55123, operation: 'reconcile', startedAt: '2026-12-17T06:00:00.000Z' })
    const liveInspect = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      isPidAlive: (pid) => pid === 55123
    })
    expect(liveInspect.activePidLocks).toHaveLength(1)
    expect(liveInspect.activePidLocks[0]?.lockKind).toBe('reconcile_mutex')
    expect(liveInspect.selfHealingLocks).toHaveLength(0)

    const liveHeal = await autoHealZeroSideEffectSlotLocks(zlDir, {
      platform: 'zhilian',
      isPidAlive: (pid) => pid === 55123
    })
    expect(liveHeal.healedCount).toBe(0)
    expect((await fs.lstat(reconcileLockPath)).isFile()).toBe(true)

    host.dispose()
  })

  it('Layer 1b: dead-PID pre-submission & mark-read locks silently auto-heal cleanly (0 banner, 0 network); real hasSubmission=true & risk holds NEVER auto-heal', async () => {
    const root = await makeTempDir('dsh-372-presub-selfheal-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const wsDir = path.join(root, 'ws')
    const startedAt = '2026-12-17T05:30:00.000Z'

    // 1. Zhilian dead-PID pre-submission (`prepared`, hasSubmission=false, !receiptPresent) -> silent auto-heal!
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(zlDir, 'account.lock'), {
      pid: 70001,
      requestId: 'zl-presub-1',
      action: 'greet',
      startedAt
    })
    await writeJson(path.join(zlDir, 'requests', 'zl-presub-1.json'), {
      requestId: 'zl-presub-1',
      action: 'greet',
      status: 'prepared',
      startedAt
    })

    // 2. BOSS dead-PID pre-submission (`missing-receipt`, hasSubmission=false, !receiptPresent) -> silent auto-heal!
    const bossHex = computeBossAccountJournalHash('boss-372')
    const bossHexDir = path.join(stateRoot, 'boss-operations', bossHex)
    await writeJson(path.join(bossHexDir, 'account.lock'), {
      pid: 70002,
      requestId: 'boss-presub-1',
      operation: 'greet',
      startedAt
    })
    await writeJson(path.join(bossHexDir, 'boss-presub-1.intent.json'), {
      requestId: 'boss-presub-1',
      operation: 'greet',
      startedAt
    })

    // 3. Liepin dead-PID idempotent mark-read lock -> silent auto-heal!
    const lpHash = computePlatformAccountSessionHash('lp-372')
    const lpSessions = path.join(stateRoot, 'liepin-operations', 'account-sessions')
    await writeJson(path.join(lpSessions, `${lpHash}.lock`), {
      pid: 70003,
      requestId: 'lp-mr-1',
      operation: 'mark-read',
      startedAt
    })

    // 4. 51job REAL interrupted write (`hasSubmission=true` / `status='submitted'`) -> MUST NOT auto-heal!
    const j51Hash = computePlatformAccountSessionHash('j51-372')
    const j51Sessions = path.join(stateRoot, '51job-operations', 'account-sessions')
    const j51LockPath = path.join(j51Sessions, `${j51Hash}.lock`)
    await writeJson(j51LockPath, {
      pid: 70004,
      requestId: 'j51-submitted-1',
      operation: 'send',
      startedAt
    })
    await writeJson(path.join(j51Sessions, `${j51Hash}.state.json`), {
      schemaVersion: 1,
      intents: {
        'j51-submitted-1': {
          requestId: 'j51-submitted-1',
          kind: 'send',
          status: 'submitted',
          startedAt
        }
      }
    })

    let cliCalls = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      isPidAlive: () => false,
      cliExecutor: async () => {
        cliCalls += 1
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
    })

    await host.coordinator.refreshResidualLockWarnings({ force: true })

    // 0 network/CLI calls during silent self-heal!
    expect(cliCalls).toBe(0)

    // Zhilian, BOSS, Liepin silently self-healed -> ZERO banners & locks archived!
    expect(host.coordinator.getStatus('zhilian').workspaceWarning).toBeNull()
    expect(host.coordinator.getStatus('boss').workspaceWarning).toBeNull()
    expect(host.coordinator.getStatus('liepin').workspaceWarning).toBeNull()
    await expect(fs.lstat(path.join(zlDir, 'account.lock'))).rejects.toThrow()
    await expect(fs.lstat(path.join(bossHexDir, 'account.lock'))).rejects.toThrow()
    await expect(fs.lstat(path.join(lpSessions, `${lpHash}.lock`))).rejects.toThrow()

    // Zhilian intent & BOSS receipt settled offline with Track 1 canonical terminal statuses
    const zlIntentAfter = JSON.parse(await fs.readFile(path.join(zlDir, 'requests', 'zl-presub-1.json'), 'utf8'))
    expect(zlIntentAfter.status).toBe('failed_no_effect')
    expect(zlIntentAfter.notSent).toBe(true)
    expect(zlIntentAfter.reconciledOutcome).toBe('confirmed_not_sent')
    const bossReceiptAfter = JSON.parse(
      await fs.readFile(path.join(bossHexDir, 'boss-presub-1.receipt.json'), 'utf8')
    )
    expect(bossReceiptAfter.reconciledOutcome).toBe('confirmed_not_sent')
    expect(bossReceiptAfter.definitiveNoEffect).toBe(true)

    // Track 1 cross-repo parity: BOSS classifyBossJournalReceipt recognizes abandoned_no_retry & not-sent-user-confirmed-no-retry
    expect(
      classifyBossJournalReceipt({
        present: true,
        unreadable: false,
        data: { outcome: 'abandoned_no_retry', effectConfirmed: false }
      })
    ).toEqual({ terminal: true, unresolved: false, state: 'abandoned_no_retry' })
    expect(
      classifyBossJournalReceipt({
        present: true,
        unreadable: false,
        data: { status: 'not-sent-user-confirmed-no-retry', effectConfirmed: false }
      })
    ).toEqual({ terminal: true, unresolved: false, state: 'not-sent-user-confirmed-no-retry' })

    // Track 1 cross-repo parity: exact Track 1 reconcile.lock JSON payload `{ token, pid, hostname, startedAt, operation, requestId }`
    const track1ReconcilePath = path.join(zlDir, 'reconcile.lock')
    const track1Payload = {
      token: '3e8e6f2c-1111-4222-8333-444455556666',
      pid: 61234,
      hostname: 'chuangan-neo.local',
      startedAt,
      operation: 'reconcile',
      requestId: 'req_track1_parity'
    }
    await writeJson(track1ReconcilePath, track1Payload)
    const liveTrack1 = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      isPidAlive: (pid) => pid === 61234
    })
    expect(liveTrack1.activePidLocks).toHaveLength(1)
    expect(liveTrack1.activePidLocks[0]).toMatchObject({
      lockKind: 'reconcile_mutex',
      pid: 61234,
      pidAlive: true,
      operation: 'reconcile',
      requestId: 'req_track1_parity',
      suppressedSelfHealing: false
    })
    const deadTrack1Heal = await autoHealZeroSideEffectSlotLocks(zlDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(deadTrack1Heal.healedCount).toBe(1)
    expect(deadTrack1Heal.healedLocks[0]?.lockKind).toBe('reconcile_mutex')
    await expect(fs.lstat(track1ReconcilePath)).rejects.toThrow()

    // 51job real interrupted write (hasSubmission=true) STILL surfaces blocker banner & lock intact!
    expect(host.coordinator.getStatus('51job').workspaceWarning?.code).toBe('WRITE_LOCK_PRESENT')
    expect((await fs.lstat(j51LockPath)).isFile()).toBe(true)

    // 5. Risk hold present (`platform-stop.json`) -> Layer 1 NEVER mutates anything!
    const riskDir = await makeTempDir('dsh-372-risk-no-heal-')
    await writeJson(path.join(riskDir, 'platform-stop.json'), { code: 'ZHILIAN_RISK_BLOCKED' })
    await writeJson(path.join(riskDir, 'account.lock'), {
      pid: 70009,
      requestId: 'zl-with-stop',
      action: 'greet',
      startedAt
    })
    await writeJson(path.join(riskDir, 'requests', 'zl-with-stop.json'), {
      requestId: 'zl-with-stop',
      action: 'greet',
      status: 'prepared',
      startedAt
    })
    const riskHeal = await autoHealZeroSideEffectSlotLocks(riskDir, {
      platform: 'zhilian',
      isPidAlive: () => false
    })
    expect(riskHeal.skippedDueToRiskHold).toBe(true)
    expect(riskHeal.healedCount).toBe(0)
    expect((await fs.lstat(path.join(riskDir, 'account.lock'))).isFile()).toBe(true)
    expect((await fs.lstat(path.join(riskDir, 'platform-stop.json'))).isFile()).toBe(true)

    host.dispose()
  })

  it('Layer 2a: @zp one-shot sweep clears multiple dead locks + intents + liepin-ledger.sqlite actions (unknown -> abandoned_no_retry) in ONE call with 0600 backup & PRAGMA integrity_check=ok', async () => {
    const root = await makeTempDir('dsh-372-zp-full-sweep-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const wsDir = path.join(root, 'ws')
    const dshHome = path.join(root, 'dsh-home')
    const ids = await seedBotsStore(dshHome)
    const startedAt = '2026-12-17T04:00:00.000Z'

    // Seed Liepin with MULTIPLE dead locks + MULTIPLE unresolved state.json intents + SQLite actions rows
    const lpDir = path.join(stateRoot, 'liepin-operations')
    const lpSessions = path.join(lpDir, 'account-sessions')
    const hash1 = computePlatformAccountSessionHash('lp-user-1')
    await fs.mkdir(lpSessions, { recursive: true })
    await fs.writeFile(path.join(lpDir, 'reconcile.lock'), '', 'utf8')
    await writeJson(path.join(lpDir, 'account.lock'), {
      pid: 60001,
      requestId: 'lp_req_a',
      operation: 'greet',
      startedAt
    })
    await writeJson(path.join(lpSessions, `${hash1}.lock`), {
      pid: 60002,
      requestId: 'lp_req_b',
      operation: 'send',
      startedAt
    })
    await writeJson(path.join(lpSessions, `${hash1}.last-request.json.lock`), {
      pid: 60003,
      operation: 'request-pacing',
      startedAt
    })
    await writeJson(path.join(lpSessions, `${hash1}.state.json`), {
      schemaVersion: 1,
      accountId: 'lp-user-1',
      hold: null,
      intents: {
        lp_req_a: { requestId: 'lp_req_a', kind: 'greet', status: 'unknown', startedAt },
        lp_req_b: { requestId: 'lp_req_b', kind: 'send', status: 'submitted', startedAt }
      }
    })

    const lpDbPath = await seedPlatformActionsSqlite(wsDir, 'liepin', [
      { requestId: 'lp_req_a', budget: 'greet', status: 'unknown' },
      { requestId: 'lp_req_b', budget: 'send', status: 'dispatching' },
      { requestId: 'lp_req_done', budget: 'greet', status: 'confirmed' }
    ])

    let cliCallCount = 0
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: () => false,
      cliExecutor: async () => {
        cliCallCount += 1
        return { exitCode: 0, stdout: '{}', stderr: '' }
      }
    })

    const res = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'liepin',
        confirmedByUser: true,
        reason: 'HR指令一次清掉猎聘全部死锁和未决记录'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult

    expect(res.ok).toBe(true)
    expect(res.cleared).toBe(true)
    expect(res.networkCalls).toBe(0)
    expect(cliCallCount).toBe(0)
    expect(res.clearedLocks).toBe(4)
    expect(res.clearedIntents).toBe(2)
    expect(res.clearedSqliteActions).toBe(2)
    expect(res.remainingUnresolved).toBe(0)
    expect(res.remainingUnresolvedCount).toBe(0)
    expect(res.readyToWork).toBe(true)
    expect(res.sqliteIntegrityOk).toBe(true)

    // Verify chmod 700 backup dir + 0600 SQLite backup copy
    expect(res.backupDir).toBeTruthy()
    const backupDirStat = await fs.stat(res.backupDir!)
    expect(backupDirStat.mode & 0o777).toBe(0o700)
    expect(res.backedUpFiles).toContain('liepin-ledger.sqlite')
    const sqliteBackupStat = await fs.stat(path.join(res.backupDir!, 'liepin-ledger.sqlite'))
    expect(sqliteBackupStat.mode & 0o777).toBe(0o600)

    // Verify ALL lock files archived & removed
    await expect(fs.lstat(path.join(lpDir, 'reconcile.lock'))).rejects.toThrow()
    await expect(fs.lstat(path.join(lpDir, 'account.lock'))).rejects.toThrow()
    await expect(fs.lstat(path.join(lpSessions, `${hash1}.lock`))).rejects.toThrow()
    await expect(fs.lstat(path.join(lpSessions, `${hash1}.last-request.json.lock`))).rejects.toThrow()

    // Verify state.json intents settled AND SQLite actions synchronized (preserving confirmed rows!)
    const stateAfter = JSON.parse(await fs.readFile(path.join(lpSessions, `${hash1}.state.json`), 'utf8'))
    expect(stateAfter.intents.lp_req_a.status).toBe('abandoned_no_retry')
    expect(stateAfter.intents.lp_req_b.status).toBe('abandoned_no_retry')

    const sqliteStatuses = readSqliteActionStatuses(lpDbPath)
    expect(sqliteStatuses.lp_req_a).toBe('abandoned_no_retry')
    expect(sqliteStatuses.lp_req_b).toBe('abandoned_no_retry')
    expect(sqliteStatuses.lp_req_done).toBe('confirmed')
    expect(checkSqliteIntegrity(lpDbPath)).toBe('ok')

    // Post-sweep inspection confirms 0 unresolved in disk & SQLite
    const postSqlite = await inspectPlatformSqliteUnresolvedActions('liepin', wsDir)
    expect(postSqlite.unresolvedActions).toHaveLength(0)

    host.dispose()
  })

  it('Layer 2b (Split-Brain Recovery): sweeps orphaned SQLite unknown actions even when state.json already has 0 unresolved intents and 0 lock files (Liepin & 51job)', async () => {
    const root = await makeTempDir('dsh-372-split-brain-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const wsDir = path.join(root, 'ws')
    const dshHome = path.join(root, 'dsh-home')
    const ids = await seedBotsStore(dshHome)

    // state.json already cleared (0 unresolved, 0 lock files), ONLY SQLite actions stuck at `unknown` / `pending`!
    const lpHash = computePlatformAccountSessionHash('lp-split')
    await writeJson(path.join(stateRoot, 'liepin-operations', 'account-sessions', `${lpHash}.state.json`), {
      schemaVersion: 1,
      accountId: 'lp-split',
      hold: null,
      intents: {
        lp_old_ok: { requestId: 'lp_old_ok', kind: 'greet', status: 'abandoned_no_retry' }
      }
    })
    const lpDbPath = await seedPlatformActionsSqlite(wsDir, 'liepin', [
      { requestId: 'lp_split_only_1', budget: 'greet', status: 'unknown' },
      { requestId: 'lp_split_only_2', budget: 'send', status: 'pending' }
    ])
    const j51DbPath = await seedPlatformActionsSqlite(wsDir, '51job', [
      { requestId: 'j51_split_only_1', budget: 'greet', status: 'unknown' }
    ])

    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      isPidAlive: () => false
    })

    const lpRes = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: 'liepin',
        confirmedByUser: true,
        reason: 'HR指令清理猎聘账本残留未决记录'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult

    expect(lpRes.ok).toBe(true)
    expect(lpRes.cleared).toBe(true)
    expect(lpRes.clearedLocks).toBe(0)
    expect(lpRes.clearedIntents).toBe(0)
    expect(lpRes.clearedSqliteActions).toBe(2)
    expect(lpRes.remainingUnresolved).toBe(0)
    expect(lpRes.readyToWork).toBe(true)
    expect(lpRes.sqliteIntegrityOk).toBe(true)
    expect(lpRes.backedUpFiles).toContain('liepin-ledger.sqlite')
    expect(readSqliteActionStatuses(lpDbPath)).toEqual({
      lp_split_only_1: 'abandoned_no_retry',
      lp_split_only_2: 'abandoned_no_retry'
    })
    expect(checkSqliteIntegrity(lpDbPath)).toBe('ok')

    const j51Res = (await host.toolRegistry.invokeTool(
      CLEAR_DEAD_LOCK_TOOL_NAME,
      {
        platform: '51job',
        confirmedByUser: true,
        reason: 'HR指令清理前程无忧账本残留未决记录'
      },
      { sessionId: ids.zpSessionId }
    )) as ChannelClearDeadLockResult

    expect(j51Res.ok).toBe(true)
    expect(j51Res.cleared).toBe(true)
    expect(j51Res.clearedSqliteActions).toBe(1)
    expect(j51Res.remainingUnresolved).toBe(0)
    expect(j51Res.readyToWork).toBe(true)
    expect(j51Res.sqliteIntegrityOk).toBe(true)
    expect(readSqliteActionStatuses(j51DbPath)).toEqual({
      j51_split_only_1: 'abandoned_no_retry'
    })
    expect(checkSqliteIntegrity(j51DbPath)).toBe('ok')

    // Also verify UI 「一键安全恢复」 (`reconcileStaleLock`) cleans stale reconcile.lock & syncs prepared SQLite row
    const lpDir = path.join(stateRoot, 'liepin-operations')
    const lpSessions = path.join(lpDir, 'account-sessions')
    const uiReqId = 'lp_ui_prep_1'
    await fs.writeFile(path.join(lpDir, 'reconcile.lock'), '', 'utf8')
    await writeJson(path.join(lpSessions, `${lpHash}.lock`), {
      pid: 60111,
      requestId: uiReqId,
      operation: 'greet',
      startedAt: '2026-12-17T05:00:00.000Z'
    })
    await writeJson(path.join(lpSessions, `${lpHash}.state.json`), {
      schemaVersion: 1,
      accountId: 'lp-split',
      hold: null,
      intents: {
        [uiReqId]: { requestId: uiReqId, kind: 'greet', status: 'prepared', startedAt: '2026-12-17T05:00:00.000Z' }
      }
    })
    const uiDb = new DatabaseSync(lpDbPath)
    try {
      uiDb
        .prepare(
          'INSERT INTO actions (request_id, account, input_hash, input, budget, status, result, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          uiReqId,
          'lp-split',
          'h-ui-1',
          '{}',
          'greet',
          'prepared',
          null,
          '2026-12-17T05:00:00.000Z',
          '2026-12-17T05:00:00.000Z'
        )
    } finally {
      uiDb.close()
    }
    const uiRes = await host.coordinator.reconcileStaleLock('liepin')
    expect(uiRes.cleared).toBe(true)
    expect(uiRes.action).toBe('settled_offline')
    await expect(fs.lstat(path.join(lpDir, 'reconcile.lock'))).rejects.toThrow()
    expect(readSqliteActionStatuses(lpDbPath)[uiReqId]).toBe('failed')
    expect(checkSqliteIntegrity(lpDbPath)).toBe('ok')

    host.dispose()
  })

  it('Redlines & Parity: enforces live PID (ACCOUNT_LOCK_ACTIVE_PID), risk hold (BOT_CLEAR_HOLD_FORBIDDEN), scheduled turn (SCHEDULE_CLEAR_LOCK_FORBIDDEN), @xs 58/58 deny, and prompt/playbook updates', async () => {
    const root = await makeTempDir('dsh-372-redlines-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const wsDir = path.join(root, 'ws')
    const dshHome = path.join(root, 'dsh-home')
    const ids = await seedBotsStore(dshHome)

    // 1. Live PID on reconcile.lock -> ACCOUNT_LOCK_ACTIVE_PID!
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(zlDir, 'reconcile.lock'), {
      pid: 99441,
      operation: 'reconcile',
      startedAt: '2026-12-17T06:00:00.000Z'
    })
    // 2. Risk hold ONLY on BOSS -> BOT_CLEAR_HOLD_FORBIDDEN!
    const bossStop = path.join(stateRoot, 'boss-operations', 'platform-stop.json')
    await writeJson(bossStop, { code: 'BOSS_CAPTCHA_REQUIRED', observedAt: '2026-12-17T06:00:00.000Z' })

    const harness = createMockCordisHarness()
    await applyRecruitingPlugin(harness.ctx, {
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome },
      skipStartupHydration: true,
      skipMobileBridge: true,
      isPidAlive: (pid) => pid === 99441
    })

    const clearTool = harness.registeredTools.get(CLEAR_DEAD_LOCK_TOOL_NAME)!
    expect(clearTool).toBeTruthy()

    // Live PID refused
    await expect(
      clearTool.execute(
        { platform: 'zhilian', confirmedByUser: true, reason: 'HR指令清理智联锁' },
        { sessionId: ids.zpSessionId } as never
      )
    ).rejects.toMatchObject({ code: 'ACCOUNT_LOCK_ACTIVE_PID' })
    expect((await fs.lstat(path.join(zlDir, 'reconcile.lock'))).isFile()).toBe(true)

    // Risk hold ONLY refused & platform-stop.json untouched
    await expect(
      clearTool.execute(
        { platform: 'boss', confirmedByUser: true, reason: 'HR指令清理BOSS锁' },
        { sessionId: ids.zpSessionId } as never
      )
    ).rejects.toMatchObject({ code: 'BOT_CLEAR_HOLD_FORBIDDEN' })
    expect(JSON.parse(await fs.readFile(bossStop, 'utf8')).code).toBe('BOSS_CAPTCHA_REQUIRED')

    // Scheduled turn refused (SCHEDULE_CLEAR_LOCK_FORBIDDEN)
    harness.emitSessionEvent(ids.zpSessionId, {
      type: 'turn/start',
      prompt: '[SCHEDULE REMINDER] 自动巡检'
    })
    expect(
      harness.runGuards({
        callId: 'c-sched-372',
        name: CLEAR_DEAD_LOCK_TOOL_NAME,
        arguments: { platform: 'zhilian', confirmedByUser: true, reason: '定时清锁测试' },
        sessionId: ids.zpSessionId
      } as unknown as DshToolExecution)?.info?.code
    ).toBe('SCHEDULE_CLEAR_LOCK_FORBIDDEN')

    // @xs hard-denied
    expect(
      harness.runGuards({
        callId: 'c-xs-372',
        name: CLEAR_DEAD_LOCK_TOOL_NAME,
        arguments: { platform: 'zhilian', confirmedByUser: true, reason: '提成专员清锁测试' },
        sessionId: ids.xsSessionId
      } as unknown as DshToolExecution)?.info?.code
    ).toBe('COMMISSION_RECRUITING_TOOL_FORBIDDEN')

    harness.dispose()

    // 58/58 tool parity intact (0 new Bot tools!)
    const host = createRecruitingHostPlugin({
      hrWorkspace: wsDir,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      commissionOptions: { dshHome }
    })
    const specs = buildRecruitingDshToolSpecs(host, Error as never)
    expect(specs).toHaveLength(58)
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(58)
    const compiled = createRecruitingDshTools(host, {
      defineTool: (d) => d as unknown as DshToolDefinition,
      ToolArgsError: Error as never
    })
    expect(compiled).toHaveLength(58)
    host.dispose()

    // Prompt / presets / playbook parity
    const botsTeam = await fs.readFile(path.join(REPO_ROOT, 'presets', 'bots-team.json'), 'utf8')
    const playbookMd = await fs.readFile(
      path.join(REPO_ROOT, 'presets', 'skills', 'zp-dispatch-playbook', 'SKILL.md'),
      'utf8'
    )
    expect(RECRUITING_SYSTEM_PROMPT).toContain('SQLite')
    expect(ZP_PRODUCT_CAPABILITY_GUIDE).toContain('静默自愈')
    expect(botsTeam).toContain('SQLite')
    expect(playbookMd).toContain('reconcile.lock')
    expect(playbookMd).toContain('2~3 行')
  })
})

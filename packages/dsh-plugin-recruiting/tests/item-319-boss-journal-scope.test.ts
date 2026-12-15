import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePlatformDotTone } from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import { IncidentReporter } from '../src/host/services/incident-reporter.js'
import {
  computeBossAccountJournalHash,
  computePlatformAccountSessionHash,
  inspectSlotLocksAndIntents,
  resolveBossExpectedUserIdFromWorkspace,
  resolvePlatformExpectedUserIdFromWorkspace
} from '../src/host/services/lock-inspector.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'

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

async function bindBossWorkspace(workspaceDir: string, expectedUserId: string): Promise<void> {
  await writeJson(path.join(workspaceDir, '招聘配置', 'boss', '当前配置.json'), {
    schemaVersion: 1,
    workspaceId: `ws-boss-${expectedUserId}`,
    account: {
      label: `BOSS-${expectedUserId}`,
      expectedUserId
    },
    roles: []
  })
}

async function writeForeign20261103BossEntry(
  bossDir: string,
  foreignHash: string,
  options: { withStaleLock?: boolean } = {}
): Promise<void> {
  const foreignDir = path.join(bossDir, foreignHash)
  const reqId = 'boss-20261103-r1-greet-116138483'
  await writeJson(path.join(foreignDir, `${reqId}.intent.json`), {
    requestId: reqId,
    operation: 'greet',
    startedAt: '2026-11-03T08:15:22.100Z'
  })
  await writeJson(path.join(foreignDir, `${reqId}.receipt.json`), {
    ok: false,
    outcome: 'unknown',
    requestId: reqId,
    finishedAt: '2026-11-03T08:16:05.500Z',
    effectConfirmed: false,
    businessOk: false,
    platformAccepted: false
  })
  if (options.withStaleLock) {
    await writeJson(path.join(foreignDir, 'account.lock'), {
      requestId: reqId,
      operation: 'greet',
      pid: 999991,
      startedAt: '2026-11-03T08:15:22.000Z'
    })
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #319: BOSS <64-hex> journal account scoping & 4-platform parity', () => {
  const ACTIVE_USER_ID = '113136423'
  const EXPECTED_ACTIVE_HASH = '691d8dbf578d5b79ff08022ac336f0ced397a55b1eaf52e6226720e1d51e7c1b'
  const FOREIGN_HASH = 'b459252903341b565a4fd54e8a59c837f2d5d0539234f24cbfc5a9d6a816ba39'

  it('1. computeBossAccountJournalHash matches recruit-boss digest({ userId: String(expectedUserId) }) 1:1', () => {
    expect(computeBossAccountJournalHash(ACTIVE_USER_ID)).toBe(EXPECTED_ACTIVE_HASH)
    expect(computeBossAccountJournalHash(`  ${ACTIVE_USER_ID}  `)).toBe(EXPECTED_ACTIVE_HASH)
    expect(computeBossAccountJournalHash('999888777')).not.toBe(EXPECTED_ACTIVE_HASH)
  })

  it('2. ignores foreign <64-hex> BOSS subdir unresolved intents and stale account.lock when active expectedUserId points to a clean hash subdir', async () => {
    const root = await makeTempDir('dsh-319-foreign-')
    const workspaceDir = path.join(root, 'workspace')
    const bossDir = path.join(root, 'state', 'boss-operations')

    await bindBossWorkspace(workspaceDir, ACTIVE_USER_ID)
    await fs.mkdir(path.join(bossDir, EXPECTED_ACTIVE_HASH), { recursive: true })
    await writeForeign20261103BossEntry(bossDir, FOREIGN_HASH, { withStaleLock: true })

    // Also add a foreign BOSS account-sessions/<hash>.lock
    const foreignSessionHash = computePlatformAccountSessionHash('999888777')
    await writeJson(path.join(bossDir, 'account-sessions', `${foreignSessionHash}.lock`), {
      pid: 999992,
      userId: '999888777',
      startedAt: '2026-11-03T08:15:22.000Z'
    })

    // A: via workspaceDir resolution
    const byWorkspace = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(byWorkspace.locks).toHaveLength(0)
    expect(byWorkspace.staleLocks).toHaveLength(0)
    expect(byWorkspace.activePidLocks).toHaveLength(0)
    expect(byWorkspace.unresolvedIntents).toHaveLength(0)
    expect(byWorkspace.allUnresolvedIntents).toHaveLength(0)
    expect(byWorkspace.ignoredForeignJournalDirs).toBe(1)
    expect(byWorkspace.ignoredForeignAccountFiles).toBe(1)

    // B: via explicit expectedUserId
    const byExplicitId = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      expectedUserId: ACTIVE_USER_ID,
      isPidAlive: () => false
    })
    expect(byExplicitId.locks).toHaveLength(0)
    expect(byExplicitId.staleLocks).toHaveLength(0)
    expect(byExplicitId.unresolvedIntents).toHaveLength(0)
    expect(byExplicitId.ignoredForeignJournalDirs).toBe(1)
  })

  it('3. still 100% detects real unresolved intents and stale/active locks in the active expectedUserId own <64-hex> subdir', async () => {
    const root = await makeTempDir('dsh-319-own-')
    const workspaceDir = path.join(root, 'workspace')
    const bossDir = path.join(root, 'state', 'boss-operations')
    const ownDir = path.join(bossDir, EXPECTED_ACTIVE_HASH)

    await bindBossWorkspace(workspaceDir, ACTIVE_USER_ID)
    await writeForeign20261103BossEntry(bossDir, FOREIGN_HASH, { withStaleLock: true })

    const ownReqId = 'boss-20261215-own-greet-88123456'
    await writeJson(path.join(ownDir, `${ownReqId}.intent.json`), {
      requestId: ownReqId,
      operation: 'greet',
      startedAt: '2026-12-15T09:00:00.000Z'
    })
    await writeJson(path.join(ownDir, `${ownReqId}.receipt.json`), {
      ok: false,
      outcome: 'unknown',
      requestId: ownReqId,
      finishedAt: '2026-12-15T09:00:30.000Z',
      effectConfirmed: false
    })
    await writeJson(path.join(ownDir, 'account.lock'), {
      requestId: ownReqId,
      operation: 'greet',
      pid: 888777,
      startedAt: '2026-12-15T09:00:00.000Z'
    })

    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(inspected.ignoredForeignJournalDirs).toBe(1)
    expect(inspected.staleLocks).toHaveLength(1)
    expect(inspected.staleLocks[0]?.requestId).toBe(ownReqId)
    expect(inspected.unresolvedIntents).toHaveLength(1)
    expect(inspected.unresolvedIntents[0]?.requestId).toBe(ownReqId)
  })

  it('4. preserves fail-closed fallback (scans all <64-hex> subdirs) when workspace is unbound or has no expectedUserId', async () => {
    const root = await makeTempDir('dsh-319-unbound-')
    const unboundWorkspace = path.join(root, 'unbound-workspace')
    const bossDir = path.join(root, 'state', 'boss-operations')

    await writeJson(path.join(unboundWorkspace, '招聘配置', 'boss', '当前配置.json'), {
      schemaVersion: 1,
      workspaceId: 'ws-boss-unbound',
      account: { label: 'Unbound', expectedUserId: '' },
      roles: []
    })
    await writeForeign20261103BossEntry(bossDir, FOREIGN_HASH, { withStaleLock: true })

    expect(await resolveBossExpectedUserIdFromWorkspace(unboundWorkspace)).toBeNull()

    const inspectedWithEmptyBinding = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      workspaceDir: unboundWorkspace,
      isPidAlive: () => false
    })
    expect(inspectedWithEmptyBinding.ignoredForeignJournalDirs).toBe(0)
    expect(inspectedWithEmptyBinding.staleLocks).toHaveLength(1)
    expect(inspectedWithEmptyBinding.unresolvedIntents).toHaveLength(1)

    const inspectedNoWorkspace = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      isPidAlive: () => false
    })
    expect(inspectedNoWorkspace.ignoredForeignJournalDirs).toBe(0)
    expect(inspectedNoWorkspace.staleLocks).toHaveLength(1)
    expect(inspectedNoWorkspace.unresolvedIntents).toHaveLength(1)
  })

  it('5. workspace config reader enforces symlink, size (>512KB), and invalid JSON guards', async () => {
    const root = await makeTempDir('dsh-319-guards-')

    // Symlink config file -> rejected (returns null)
    const symlinkWs = path.join(root, 'ws-symlink')
    const realTarget = path.join(root, 'outside.json')
    await writeJson(realTarget, { account: { expectedUserId: ACTIVE_USER_ID } })
    await fs.mkdir(path.join(symlinkWs, '招聘配置', 'boss'), { recursive: true })
    await fs.symlink(realTarget, path.join(symlinkWs, '招聘配置', 'boss', '当前配置.json'))
    expect(await resolveBossExpectedUserIdFromWorkspace(symlinkWs)).toBeNull()

    // Oversized config file (>512KB) -> rejected (returns null)
    const largeWs = path.join(root, 'ws-large')
    await fs.mkdir(path.join(largeWs, '招聘配置', 'boss'), { recursive: true })
    await fs.writeFile(
      path.join(largeWs, '招聘配置', 'boss', '当前配置.json'),
      JSON.stringify({ account: { expectedUserId: ACTIVE_USER_ID }, pad: 'x'.repeat(600 * 1024) }),
      'utf8'
    )
    expect(await resolveBossExpectedUserIdFromWorkspace(largeWs)).toBeNull()

    // Invalid JSON -> rejected (returns null)
    const badJsonWs = path.join(root, 'ws-bad-json')
    await fs.mkdir(path.join(badJsonWs, '招聘配置', 'boss'), { recursive: true })
    await fs.writeFile(path.join(badJsonWs, '招聘配置', 'boss', '当前配置.json'), '{not-json', 'utf8')
    expect(await resolveBossExpectedUserIdFromWorkspace(badJsonWs)).toBeNull()
  })

  it('6. end-to-end: ChannelSessionCoordinator, SpecialistBlockerWatcher, Diagnostics, and IncidentReporter emit zero false warnings/amber dot/alerts/incidents for foreign BOSS journal subdir', async () => {
    const root = await makeTempDir('dsh-319-e2e-')
    const hrWorkspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const bossDir = path.join(stateRoot, 'boss-operations')

    await bindBossWorkspace(hrWorkspace, ACTIVE_USER_ID)
    await fs.mkdir(path.join(bossDir, EXPECTED_ACTIVE_HASH), { recursive: true })
    await writeForeign20261103BossEntry(bossDir, FOREIGN_HASH, { withStaleLock: true })

    // Age the foreign lock > 3 minutes so IncidentReporter staleLockThresholdMs would catch it if unscoped
    const oldTime = new Date(Date.now() - 5 * 60 * 1000)
    await fs.utimes(path.join(bossDir, FOREIGN_HASH, 'account.lock'), oldTime, oldTime)

    const host = createRecruitingHostPlugin({
      hrWorkspace,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: skillsDir,
      isPidAlive: () => false,
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      cliExecutor: async (req) => {
        const args = req.args.join(' ')
        if (args.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                ready: true,
                configured: true,
                accountBound: true,
                expectedUserId: ACTIVE_USER_ID,
                locks: [],
                unresolvedRequests: [],
                issues: [],
                platformStop: { present: false }
              }
            }),
            stderr: ''
          }
        }
        if (args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                authenticated: true,
                accountId: ACTIVE_USER_ID,
                accountName: 'Active BOSS Account'
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    try {
      // A. ChannelSessionCoordinator refresh + sidebar dot tone + reconcileStaleLock
      await host.coordinator.syncFromBrowserSnapshot('boss', {
        capturedAt: new Date().toISOString(),
        url: 'https://www.zhipin.com/web/chat/index',
        userAgent: 'Mozilla/5.0 Test',
        cookies: [
          { name: 'wt2', value: 'test_wt2', domain: '.zhipin.com', path: '/' },
          { name: 'bst', value: 'test_bst', domain: '.zhipin.com', path: '/' }
        ]
      })
      await host.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
      const bossStatus = host.coordinator.getStatus('boss')
      expect(bossStatus.workspaceWarning).toBeNull()
      expect(resolvePlatformDotTone(bossStatus)).toBe('online')

      const reconcileRes = await host.coordinator.reconcileStaleLock('boss')
      expect(reconcileRes.action).toBe('no_stale_lock')
      expect(reconcileRes.unresolvedCount).toBe(0)

      // B. Diagnostics
      const diag = await runRecruitingDiagnostics({
        configStore: host.configStore,
        zhiyuClient: host.zhiyuClient,
        channelCoordinator: host.coordinator,
        cliRunner: host.cliRunner
      })
      const bossDiag = diag.items.find((item) => item.id === 'boss')
      expect(bossDiag?.status).toBe('pass')

      // C. SpecialistBlockerWatcher (start clean, then add another foreign subdir lock -> 0 alerts!)
      const watcher = new SpecialistBlockerWatcher({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        isPidAlive: () => false,
        graceWindowMs: 0
      })
      await watcher.initializeBaseline()
      const anotherForeignHash = computeBossAccountJournalHash('777666555')
      await writeForeign20261103BossEntry(bossDir, anotherForeignHash, { withStaleLock: true })
      await watcher.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 25))
      expect(
        watcher.listActiveAlerts().filter((a) => a.source === 'write_lock_stuck')
      ).toHaveLength(0)

      // Now add a real stale lock in the ACTIVE account's own hash subdir -> watcher MUST detect!
      await writeJson(path.join(bossDir, EXPECTED_ACTIVE_HASH, 'account.lock'), {
        requestId: 'boss-20261215-own-active-lock',
        operation: 'greet',
        pid: 999993,
        startedAt: '2026-12-15T09:10:00.000Z'
      })
      await watcher.scanPlatformFilesOnce()
      await new Promise((r) => setTimeout(r, 25))
      expect(
        watcher
          .listActiveAlerts()
          .some((a) => a.source === 'write_lock_stuck' && a.platform === 'boss')
      ).toBe(true)
      await fs.unlink(path.join(bossDir, EXPECTED_ACTIVE_HASH, 'account.lock'))
      watcher.dispose()

      // D. IncidentReporter: foreign locks are NOT counted or reported as stale!
      const reportedIncidents: unknown[] = []
      const reporter = new IncidentReporter({
        configStore: host.configStore,
        platformStateRoot: stateRoot,
        isPidAlive: () => false,
        staleLockThresholdMs: 1_000,
        fetchImpl: async (_url, init) => {
          reportedIncidents.push(JSON.parse(String(init?.body ?? '{}')))
          return new Response(JSON.stringify({ ok: true, incidentId: 'inc_test' }), { status: 200 })
        }
      })
      const sanitizedDiag = await reporter.collectSanitizedDiagnostics()
      expect(sanitizedDiag.lockSummary.boss.activeCount).toBe(0)
      expect(sanitizedDiag.lockSummary.boss.staleCount).toBe(0)
      expect(sanitizedDiag.lockCounts.boss).toBe(0)
      expect(sanitizedDiag.lockPresence.boss).toBe(false)

      await reporter.scanOnce()
      expect(reportedIncidents).toHaveLength(0)
      reporter.dispose()
    } finally {
      host.dispose()
    }
  })

  it('7. horizontal 4-platform parity: Zhilian, Liepin, and 51job scope foreign account state/locks accurately while preserving active account detection', async () => {
    const root = await makeTempDir('dsh-319-4plat-')
    const workspaceDir = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')

    // --- Zhilian ---
    const zlDir = path.join(stateRoot, 'zhilian-operations')
    await writeJson(path.join(workspaceDir, '招聘配置', 'zhilian', '当前配置.json'), {
      version: 2,
      platform: 'zhilian',
      accountId: '55001122'
    })
    expect(await resolvePlatformExpectedUserIdFromWorkspace('zhilian', workspaceDir)).toBe(
      '55001122'
    )
    const zlForeignHash = computePlatformAccountSessionHash('99008877')
    await writeJson(path.join(zlDir, 'requests', 'req-zl-foreign.json'), {
      requestId: 'req-zl-foreign',
      accountId: '99008877',
      action: 'greet',
      status: 'submitted'
    })
    await writeJson(path.join(zlDir, 'account-sessions', `${zlForeignHash}.lock`), {
      pid: 999911,
      startedAt: '2026-12-15T09:00:00.000Z'
    })

    const zlClean = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(zlClean.unresolvedIntents).toHaveLength(0)
    expect(zlClean.locks).toHaveLength(0)
    expect(zlClean.ignoredForeignAccountFiles).toBe(2)

    await writeJson(path.join(zlDir, 'requests', 'req-zl-own.json'), {
      requestId: 'req-zl-own',
      accountId: '55001122',
      action: 'greet',
      status: 'submitted'
    })
    const zlOwn = await inspectSlotLocksAndIntents(zlDir, {
      platform: 'zhilian',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(zlOwn.unresolvedIntents).toHaveLength(1)
    expect(zlOwn.unresolvedIntents[0]?.requestId).toBe('req-zl-own')

    // --- Liepin ---
    const lpDir = path.join(stateRoot, 'liepin-operations')
    await writeJson(path.join(workspaceDir, '招聘配置', 'liepin', '当前配置.json'), {
      schemaVersion: 1,
      platform: 'liepin',
      account: { expectedUserId: 'lp_active_001', companyId: 'comp_1' }
    })
    const lpForeignHash = computePlatformAccountSessionHash('lp_foreign_999')
    const lpActiveHash = computePlatformAccountSessionHash('lp_active_001')
    await writeJson(path.join(lpDir, 'account-sessions', `${lpForeignHash}.state.json`), {
      accountId: 'lp_foreign_999',
      intents: {
        req_lp_foreign: { kind: 'greet', status: 'unknown', requestId: 'req_lp_foreign' }
      }
    })
    await writeJson(path.join(lpDir, 'account-sessions', `${lpForeignHash}.lock`), {
      pid: 999912,
      accountId: 'lp_foreign_999',
      requestId: 'req_lp_foreign'
    })

    const lpClean = await inspectSlotLocksAndIntents(lpDir, {
      platform: 'liepin',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(lpClean.unresolvedIntents).toHaveLength(0)
    expect(lpClean.staleLocks).toHaveLength(0)
    expect(lpClean.ignoredForeignAccountFiles).toBe(2)

    await writeJson(path.join(lpDir, 'account-sessions', `${lpActiveHash}.state.json`), {
      accountId: 'lp_active_001',
      intents: {
        req_lp_own: { kind: 'greet', status: 'unknown', requestId: 'req_lp_own' }
      }
    })
    const lpOwn = await inspectSlotLocksAndIntents(lpDir, {
      platform: 'liepin',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(lpOwn.unresolvedIntents).toHaveLength(1)
    expect(lpOwn.unresolvedIntents[0]?.requestId).toBe('req_lp_own')

    // --- 51job ---
    const j51Dir = path.join(stateRoot, '51job-operations')
    await writeJson(path.join(workspaceDir, '招聘配置', '51job', '当前配置.json'), {
      schemaVersion: 1,
      platform: '51job',
      account: { expectedUserId: 'j51_active_001', companyId: 'comp_51' }
    })
    const j51ForeignHash = computePlatformAccountSessionHash('j51_foreign_999')
    await writeJson(path.join(j51Dir, 'account-sessions', `${j51ForeignHash}.state.json`), {
      accountId: 'j51_foreign_999',
      intents: {
        req_51_foreign: { kind: 'greet', status: 'unknown', requestId: 'req_51_foreign' }
      }
    })
    const j51Clean = await inspectSlotLocksAndIntents(j51Dir, {
      platform: '51job',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(j51Clean.unresolvedIntents).toHaveLength(0)
    expect(j51Clean.ignoredForeignAccountFiles).toBe(1)

    // 51job doctor also checks `unbound:<realWorkspace>` state file -> verify parity
    const realWs = await fs.realpath(workspaceDir)
    const j51UnboundWsHash = computePlatformAccountSessionHash(`unbound:${realWs}`)
    await writeJson(path.join(j51Dir, 'account-sessions', `${j51UnboundWsHash}.state.json`), {
      accountId: '',
      intents: {
        req_51_unbound: { kind: 'greet', status: 'submitted', requestId: 'req_51_unbound' }
      }
    })
    const j51WithUnbound = await inspectSlotLocksAndIntents(j51Dir, {
      platform: '51job',
      workspaceDir,
      isPidAlive: () => false
    })
    expect(j51WithUnbound.unresolvedIntents).toHaveLength(1)
    expect(j51WithUnbound.unresolvedIntents[0]?.requestId).toBe('req_51_unbound')
  })

  it('8. multi-slot BOSS accounts scope independently using each slot workspaceDir and expectedUserId', async () => {
    const root = await makeTempDir('dsh-319-multislot-')
    const hrWorkspace = path.join(root, 'workspace')
    const stateRoot = path.join(root, 'state')
    const configStore = new ConfigStore({ hrWorkspace, platformStateRoot: stateRoot })

    const slot2 = await configStore.addChannelAccountSlot('boss', { label: 'BOSS 副账号' })
    const slot2UserId = '224466889'
    const slot2Hash = computeBossAccountJournalHash(slot2UserId)

    await bindBossWorkspace(hrWorkspace, ACTIVE_USER_ID)
    await bindBossWorkspace(slot2.workspaceDir, slot2UserId)

    // Put a foreign unresolved entry in slot 2's stateRoot (using slot 1's hash!)
    await writeForeign20261103BossEntry(slot2.stateRoot!, EXPECTED_ACTIVE_HASH, {
      withStaleLock: true
    })
    // Put a real unresolved entry in slot 2's OWN hash subdir
    await writeJson(path.join(slot2.stateRoot!, slot2Hash, 'boss-slot2-own.intent.json'), {
      requestId: 'boss-slot2-own',
      operation: 'greet',
      startedAt: '2026-12-15T10:00:00.000Z'
    })

    const slot2Inspected = await inspectSlotLocksAndIntents(slot2.stateRoot!, {
      platform: 'boss',
      workspaceDir: slot2.workspaceDir,
      isPidAlive: () => false
    })
    expect(slot2Inspected.ignoredForeignJournalDirs).toBe(1)
    expect(slot2Inspected.staleLocks).toHaveLength(0)
    expect(slot2Inspected.unresolvedIntents).toHaveLength(1)
    expect(slot2Inspected.unresolvedIntents[0]?.requestId).toBe('boss-slot2-own')
  })
})

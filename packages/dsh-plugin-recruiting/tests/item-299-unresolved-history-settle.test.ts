import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatAggregatedPlatformTooltip,
  resolvePlatformDotTone
} from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { runRecruitingDiagnostics } from '../src/host/services/diagnostics.js'
import {
  inspectSlotLocksAndIntents,
  summarizeUnresolvedIntents
} from '../src/host/services/lock-inspector.js'
import type { ChannelReconcileStaleLockResult, PlatformId } from '../src/shared/types.js'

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

async function writeLegacyBossUnknownReceipt(
  bossHexDir: string,
  requestId: string,
  startedAt: string,
  finishedAt: string,
  options: { hasSubmission?: boolean } = {}
): Promise<void> {
  await writeJson(path.join(bossHexDir, `${requestId}.intent.json`), {
    requestId,
    operation: 'greet',
    startedAt
  })
  await writeJson(path.join(bossHexDir, `${requestId}.receipt.json`), {
    ok: false,
    outcome: 'unknown',
    requestId,
    finishedAt,
    effectConfirmed: false,
    businessOk: false,
    platformAccepted: true
  })
  if (options.hasSubmission) {
    await writeJson(path.join(bossHexDir, `${requestId}.submission.json`), {
      requestId,
      submittedAt: finishedAt
    })
  }
}

async function settleBossReceiptOnDisk(
  bossHexDir: string,
  requestId: string,
  disposition: string,
  reason: string
): Promise<void> {
  const resolvedDir = path.join(bossHexDir, 'resolved')
  await fs.mkdir(resolvedDir, { recursive: true })
  const receiptPath = path.join(bossHexDir, `${requestId}.receipt.json`)
  const original = await fs.readFile(receiptPath, 'utf8').catch(() => '{}')
  await fs.writeFile(
    path.join(resolvedDir, `${requestId}.receipt-before-reconcile.json`),
    original,
    'utf8'
  )
  await writeJson(receiptPath, {
    ok: false,
    outcome: 'failure',
    requestId,
    definitiveNoEffect: true,
    noRetry: disposition === 'abandoned-no-retry',
    reconciled: true,
    reconciledOutcome: disposition.replace(/-/g, '_'),
    reconcileReason: reason
  })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #299: Multi-record historical UNRESOLVED_REQUESTS surface & auditable abandoned_no_retry settlement', () => {
  it('surfaces multi-record historical unknown receipts even when account.lock is absent and lights amber sidebar dot until cleared', async () => {
    const root = await makeTempDir('dsh-299-surface-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const bossDir = path.join(stateRoot, 'boss-operations')
    const bossHexDir = path.join(bossDir, 'c'.repeat(64))

    const legacyRecords = [
      ['legacy-20261110-01', '2026-11-10T09:07:54.231Z', '2026-11-10T09:08:40.622Z'],
      ['legacy-20261111-02', '2026-11-11T04:20:19.384Z', '2026-11-11T04:21:20.286Z'],
      ['legacy-20261112-03', '2026-11-12T10:10:53.128Z', '2026-11-12T10:11:54.143Z'],
      ['legacy-20261112-04', '2026-11-12T10:26:03.263Z', '2026-11-12T10:27:04.289Z'],
      ['legacy-20261113-05', '2026-11-13T05:27:29.339Z', '2026-11-13T05:28:30.223Z'],
      ['legacy-20261113-06', '2026-11-13T14:25:37.283Z', '2026-11-13T15:03:48.186Z'],
      ['legacy-20261127-07', '2026-11-27T10:54:37.215Z', '2026-11-27T10:55:37.976Z']
    ] as const

    for (const [id, startedAt, finishedAt] of legacyRecords) {
      await writeLegacyBossUnknownReceipt(bossHexDir, id, startedAt, finishedAt)
    }

    // 1. Lock inspector finds locks: [] and 7 sorted unresolved intents with timestamps
    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      now: () => Date.parse('2026-12-15T02:00:00.000Z'),
      isPidAlive: () => false
    })
    expect(inspected.locks).toHaveLength(0)
    expect(inspected.staleLocks).toHaveLength(0)
    expect(inspected.activePidLocks).toHaveLength(0)
    expect(inspected.unresolvedIntents).toHaveLength(7)

    const summary = summarizeUnresolvedIntents(inspected.unresolvedIntents)
    expect(summary.unresolvedCount).toBe(7)
    expect(summary.oldestUnresolvedAt).toBe('2026-11-10T09:07:54.231Z')
    expect(summary.newestUnresolvedAt).toBe('2026-11-27T10:54:37.215Z')
    expect(summary.unresolvedSummary.map((s) => s.requestId)).toEqual(
      legacyRecords.map((r) => r[0])
    )
    expect(
      summary.unresolvedSummary.every((s) => s.hasSubmission === false && s.status === 'unknown')
    ).toBe(true)

    // 2. Host plugin with fake CLI surfaces workspaceWarning even after whoami succeeds (locks: [])
    const workspace = path.join(root, 'workspace')
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: workspace,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        const subArgs = args.slice(1)
        if (subArgs.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { accountId: 'acct-299', accountName: 'Synthetic HR' }
            }),
            stderr: ''
          }
        }
        if (subArgs.includes('doctor')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { workspace: { initialized: true, configured: true }, account: { bound: true } }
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
    Object.defineProperty(plugin.coordinator, 'now', {
      value: () => Date.parse('2026-12-15T02:00:00.000Z')
    })

    const synced = await plugin.coordinator.syncFromBrowserSnapshot('boss', {
      platform: 'boss',
      capturedAt: '2026-12-15T02:00:00.000Z',
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'synthetic-cookie', domain: '.zhipin.com', path: '/' }]
    })

    expect(synced.state).toBe('human_gui')
    expect(synced.workspaceWarning).toBeTruthy()
    expect(synced.workspaceWarning?.code).toBe('UNRESOLVED_REQUESTS')
    expect(synced.workspaceWarning?.canReconcileStaleLock).toBe(true)
    expect(synced.workspaceWarning?.hasActiveLockFile).toBe(false)
    expect(synced.workspaceWarning?.unresolvedCount).toBe(7)
    expect(synced.workspaceWarning?.oldestUnresolvedAt).toBe('2026-11-10T09:07:54.231Z')
    expect(synced.workspaceWarning?.newestUnresolvedAt).toBe('2026-11-27T10:54:37.215Z')
    expect(synced.workspaceWarning?.unresolvedSummary).toHaveLength(7)
    expect(synced.workspaceWarning?.message).toContain('存在 7 条历史未决写入记录（当前无活跃写锁')

    // 3. Left sidebar dot reflects amber paused_risk with historical unresolved tooltip
    expect(resolvePlatformDotTone(synced)).toBe('paused_risk')
    expect(formatAggregatedPlatformTooltip([synced])).toContain('存在 7 条历史未决写入记录')

    // 4. Diagnostics also reports the exact 7 historical unresolved records without active lock
    const diag = await runRecruitingDiagnostics({
      configStore: plugin.configStore,
      zhiyuClient: plugin.zhiyuClient,
      channelCoordinator: plugin.coordinator,
      cliRunner: plugin.cliRunner
    })
    const bossDiag = diag.items.find((i) => i.id === 'boss')
    expect(bossDiag?.status).toBe('fail')
    expect(bossDiag?.summary).toContain('存在 7 条历史未决写入记录（当前无活跃写锁')

    plugin.dispose()
  })

  it('enforces live PID 409, reason >= 4 chars, recent in-flight guard, partial + full batch abandoned_no_retry, and automatic warning clearance', async () => {
    const root = await makeTempDir('dsh-299-settle-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const bossDir = path.join(stateRoot, 'boss-operations')
    const bossHexDir = path.join(bossDir, 'd'.repeat(64))
    const workspace = path.join(root, 'workspace')
    const fixedNow = Date.parse('2026-12-15T02:00:00.000Z')

    const legacyIds = [
      'legacy-20261110-a',
      'legacy-20261111-b',
      'legacy-20261112-c',
      'legacy-20261113-d'
    ]
    for (let i = 0; i < legacyIds.length; i += 1) {
      const day = 10 + i
      await writeLegacyBossUnknownReceipt(
        bossHexDir,
        legacyIds[i]!,
        `2026-11-${day}T09:00:00.000Z`,
        `2026-11-${day}T09:01:00.000Z`
      )
    }

    let fakePidAlive = false
    const cliCalls: Array<{ args: string[] }> = []

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: workspace,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        const subArgs = args.slice(1)
        cliCalls.push({ args: subArgs })
        if (subArgs.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { accountId: 'acct-299-b', accountName: 'Synthetic HR B' }
            }),
            stderr: ''
          }
        }
        if (subArgs.includes('reconcile')) {
          const reqIdx = subArgs.indexOf('--request-id')
          const reqId = reqIdx >= 0 ? subArgs[reqIdx + 1] : undefined
          const settleIdx = subArgs.indexOf('--settle')
          const settleMode = settleIdx >= 0 ? subArgs[settleIdx + 1] : undefined
          const reasonIdx = subArgs.indexOf('--reason')
          const reason = reasonIdx >= 0 ? subArgs[reasonIdx + 1] : ''
          if (settleMode && subArgs.includes('--execute') && reqId) {
            await settleBossReceiptOnDisk(bossHexDir, reqId, settleMode, reason || '')
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                status: 'succeeded',
                data: { settled: true, requestId: reqId, disposition: settleMode, network: false }
              }),
              stderr: ''
            }
          }
          // Offline local-journal preview (no platform confirmation)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                mode: 'local-journal',
                requestId: reqId,
                classification: { unresolved: true, state: 'unknown' }
              }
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
    Object.defineProperty(plugin.coordinator, 'now', { value: () => fixedNow })
    Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => fakePidAlive })

    // Sync first so channel is human_gui with workspaceWarning populated
    await plugin.coordinator.syncFromBrowserSnapshot('boss', {
      platform: 'boss',
      capturedAt: '2026-12-15T02:00:00.000Z',
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'synthetic-cookie', domain: '.zhipin.com', path: '/' }]
    })
    expect(plugin.coordinator.getStatus('boss').workspaceWarning?.unresolvedCount).toBe(4)

    // Case 1: Live PID lock STILL refuses with HTTP 409 even on abandoned_no_retry + batch settle
    const liveLockPath = path.join(bossHexDir, 'account.lock')
    await writeJson(liveLockPath, {
      pid: 99123,
      requestId: 'active-live-greet-1',
      operation: 'greet',
      startedAt: '2026-12-15T01:59:30.000Z'
    })
    fakePidAlive = true
    const liveRefuseRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        settleAllHistorical: true,
        requestIds: legacyIds,
        reason: 'attempt settle while active pid holds lock'
      }
    })
    expect(liveRefuseRes.status).toBe(409)
    expect((liveRefuseRes.body as { error: { code: string } }).error.code).toBe(
      'ACCOUNT_LOCK_ACTIVE_PID'
    )
    await fs.unlink(liveLockPath)
    fakePidAlive = false

    // Case 2: Preview without confirmDisposition NEVER auto-settles; surfaces all 4 + canAbandonHistorical
    cliCalls.length = 0
    const previewRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {}
    })
    expect(previewRes.status).toBe(200)
    const previewData = (previewRes.body as { data: ChannelReconcileStaleLockResult }).data
    expect(previewData.action).toBe('read_only_reconcile_only')
    expect(previewData.cleared).toBe(false)
    expect(previewData.needsConfirmation).toBe(true)
    expect(previewData.canAbandonHistorical).toBe(true)
    expect(previewData.hasActiveLockFile).toBe(false)
    expect(previewData.unresolvedCount).toBe(4)
    expect(previewData.unresolvedSummary).toHaveLength(4)
    expect(cliCalls.some((c) => c.args.includes('--settle'))).toBe(false)

    // Case 3: Missing or too-short reason (< 4 chars) rejected with HTTP 400 STALE_LOCK_REASON_REQUIRED
    const shortReasonRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        requestIds: [legacyIds[0]!],
        reason: 'ok'
      }
    })
    expect(shortReasonRes.status).toBe(400)
    expect((shortReasonRes.body as { error: { code: string } }).error.code).toBe(
      'STALE_LOCK_REASON_REQUIRED'
    )

    // Case 4: Partial batch settle (first 2 of 4) updates workspaceWarning with remaining 2
    cliCalls.length = 0
    const partialRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        requestIds: [legacyIds[0]!, legacyIds[1]!],
        reason: 'Operator confirmed first 2 legacy 2026-11 receipts abandoned (no retry)'
      }
    })
    expect(partialRes.status).toBe(200)
    const partialData = (partialRes.body as { data: ChannelReconcileStaleLockResult }).data
    expect(partialData.action).toBe('settled_confirmed')
    expect(partialData.cleared).toBe(false)
    expect(partialData.needsConfirmation).toBe(true)
    expect(partialData.reasonCode).toBe('PARTIAL_SETTLED')
    expect(partialData.settledRequestIds).toEqual([legacyIds[0], legacyIds[1]])
    expect(partialData.remainingUnresolvedCount).toBe(2)
    expect(partialData.status.workspaceWarning?.unresolvedCount).toBe(2)
    expect(partialData.status.workspaceWarning?.unresolvedSummary).toHaveLength(2)
    expect(resolvePlatformDotTone(partialData.status)).toBe('paused_risk')
    // Must invoke official `--settle abandoned-no-retry --execute` for each of the 2 records
    expect(cliCalls).toHaveLength(2)
    for (let i = 0; i < 2; i += 1) {
      expect(cliCalls[i]!.args).toEqual(
        expect.arrayContaining([
          'reconcile',
          '--request-id',
          legacyIds[i]!,
          '--settle',
          'abandoned-no-retry',
          '--execute'
        ])
      )
    }

    // Case 5: Full batch settleAllHistorical settles remaining 2, clears workspaceWarning, restores green dot
    cliCalls.length = 0
    const fullRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        settleAllHistorical: true,
        reason: 'Operator confirmed remaining legacy 2026-11 receipts abandoned (no retry)'
      }
    })
    expect(fullRes.status).toBe(200)
    const fullData = (fullRes.body as { data: ChannelReconcileStaleLockResult }).data
    expect(fullData.action).toBe('settled_confirmed')
    expect(fullData.cleared).toBe(true)
    expect(fullData.needsConfirmation).toBe(false)
    expect(fullData.reasonCode).toBe('CONFIRMED_SETTLED')
    expect(fullData.settledRequestIds).toEqual([legacyIds[2], legacyIds[3]])
    expect(fullData.remainingUnresolvedCount).toBe(0)
    expect(fullData.status.workspaceWarning).toBeNull()
    expect(resolvePlatformDotTone(fullData.status)).toBe('online')
    expect(cliCalls).toHaveLength(2)

    // Case 6: Recent (<24h) in-flight post-submit lock is refused with HTTP 409 STALE_LOCK_ABANDON_RECENT_REFUSED
    await writeLegacyBossUnknownReceipt(
      bossHexDir,
      'recent-inflight-greet-1',
      '2026-12-15T01:30:00.000Z',
      '2026-12-15T01:31:00.000Z',
      { hasSubmission: true }
    )
    const recentLockPath = path.join(bossHexDir, 'account.lock')
    await writeJson(recentLockPath, {
      pid: 99124,
      requestId: 'recent-inflight-greet-1',
      operation: 'greet',
      startedAt: '2026-12-15T01:30:00.000Z'
    })
    const recentRefuseRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        requestId: 'recent-inflight-greet-1',
        reason: 'attempt to blindly abandon recent post-submit lock'
      }
    })
    expect(recentRefuseRes.status).toBe(409)
    expect((recentRefuseRes.body as { error: { code: string } }).error.code).toBe(
      'STALE_LOCK_ABANDON_RECENT_REFUSED'
    )

    plugin.dispose()
  })

  it('handles abandoned_no_retry gracefully on non-BOSS sibling platforms (zhilian, liepin, 51job) without calling unsupported CLI flags', async () => {
    const root = await makeTempDir('dsh-299-siblings-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const workspace = path.join(root, 'workspace')
    const cliCalls: Array<{ args: string[] }> = []

    // Seed 1 unresolved historical intent on each sibling platform
    await writeJson(path.join(stateRoot, 'zhilian-operations', 'requests', 'zl-old-1.json'), {
      requestId: 'zl-old-1',
      action: 'greet',
      status: 'unknown',
      startedAt: '2026-11-12T08:00:00.000Z'
    })
    await writeJson(
      path.join(stateRoot, 'liepin-operations', 'account-sessions', `${'e'.repeat(64)}.state.json`),
      {
        intents: {
          'lp-old-1': {
            requestId: 'lp-old-1',
            kind: 'greet',
            status: 'unknown',
            startedAt: '2026-11-12T08:00:00.000Z'
          }
        }
      }
    )
    await writeJson(
      path.join(stateRoot, '51job-operations', 'account-sessions', `${'f'.repeat(64)}.state.json`),
      {
        intents: {
          'j51-old-1': {
            requestId: 'j51-old-1',
            kind: 'greet',
            status: 'unknown',
            startedAt: '2026-11-12T08:00:00.000Z'
          }
        }
      }
    )

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: workspace,
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        cliCalls.push({ args: args.slice(1) })
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
          stderr: ''
        }
      }
    })
    Object.defineProperty(plugin.coordinator, 'now', {
      value: () => Date.parse('2026-12-15T02:00:00.000Z')
    })
    Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })

    const siblings: PlatformId[] = ['zhilian', 'liepin', '51job']
    for (const platform of siblings) {
      const res = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: `/api/recruiting/channels/${platform}/reconcile-stale-lock`,
        body: {
          confirmDisposition: 'abandoned_no_retry',
          settleAllHistorical: true,
          reason: `verify graceful unsupported settle on ${platform}`
        }
      })
      expect(res.status).toBe(200)
      const data = (res.body as { data: ChannelReconcileStaleLockResult }).data
      expect(data.action).toBe('settle_unsupported')
      expect(data.cleared).toBe(false)
      expect(data.refusedAutoClear).toBe(true)
      expect(data.reasonCode).toBe('SETTLE_UNSUPPORTED_FOR_PLATFORM')
      expect(data.canAbandonHistorical).toBe(false)
      expect(data.unresolvedCount).toBe(1)
    }

    // ZERO unsupported `--settle` CLI invocations on any sibling platform
    expect(cliCalls.some((c) => c.args.includes('--settle'))).toBe(false)
    plugin.dispose()
  })
})

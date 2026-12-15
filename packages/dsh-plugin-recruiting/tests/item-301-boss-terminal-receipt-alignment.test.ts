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
  classifyBossJournalReceipt,
  inspectSlotLocksAndIntents,
  summarizeUnresolvedIntents
} from '../src/host/services/lock-inspector.js'
import type { ChannelReconcileStaleLockResult } from '../src/shared/types.js'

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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #301: Align DSH lock-inspector terminal BOSS receipt rules with boss/scripts/journal.mjs', () => {
  it('classifies every BOSS receipt outcome & edge case 1:1 with journal.mjs#classifyJournalReceipt', () => {
    // 1. Idempotent mark-read / communication-mark-read (hyphen or underscore)
    expect(classifyBossJournalReceipt(null, { operation: 'mark-read' })).toEqual({
      terminal: true,
      unresolved: false,
      state: 'idempotent-mark-read'
    })
    expect(classifyBossJournalReceipt(null, { operation: 'communication_mark_read' })).toEqual({
      terminal: true,
      unresolved: false,
      state: 'idempotent-mark-read'
    })

    // 2. Missing / unreadable receipts remain strictly unresolved
    expect(
      classifyBossJournalReceipt({ present: false, unreadable: false, data: null }, { operation: 'greet' })
    ).toEqual({
      terminal: false,
      unresolved: true,
      state: 'missing-receipt'
    })
    expect(
      classifyBossJournalReceipt({ present: true, unreadable: true, data: null }, { operation: 'greet' })
    ).toEqual({
      terminal: false,
      unresolved: true,
      state: 'unreadable-receipt'
    })

    // 3. Terminal accepted-unverified for greet / request-attachment / accept-attachment
    for (const op of ['greet', 'request-attachment', 'accept-attachment']) {
      expect(
        classifyBossJournalReceipt(
          {
            present: true,
            unreadable: false,
            data: {
              ok: false,
              outcome: 'unknown',
              effectConfirmed: false,
              businessOk: true,
              platformAccepted: true,
              effectEvidence: { kind: 'readback-lagged' }
            }
          },
          { operation: op }
        )
      ).toEqual({
        terminal: true,
        unresolved: false,
        state: 'accepted-unverified'
      })
    }

    // 4. Legacy confirmed receipt (effectConfirmed=true && businessOk=true && platformAccepted=true)
    //    is terminal even for send-message
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: {
            ok: false,
            outcome: 'unknown',
            effectConfirmed: true,
            businessOk: true,
            platformAccepted: true
          }
        },
        { operation: 'send-message' }
      )
    ).toEqual({
      terminal: true,
      unresolved: false,
      state: 'confirmed'
    })

    // 5. send-message with outcome=unknown (effectConfirmed !== true) MUST remain unresolved
    //    even when businessOk=true && platformAccepted=true!
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: {
            ok: false,
            outcome: 'unknown',
            effectConfirmed: false,
            businessOk: true,
            platformAccepted: true
          }
        },
        { operation: 'send-message' }
      )
    ).toEqual({
      terminal: false,
      unresolved: true,
      state: 'unknown'
    })

    // 6. submission-checkpoint-failed MUST remain unresolved even when businessOk=true && platformAccepted=true!
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: {
            ok: false,
            outcome: 'unknown',
            effectConfirmed: false,
            businessOk: true,
            platformAccepted: true,
            effectEvidence: { kind: 'submission-checkpoint-failed' }
          }
        },
        { operation: 'greet' }
      )
    ).toEqual({
      terminal: false,
      unresolved: true,
      state: 'unknown'
    })

    // 7. Genuine unresolved (businessOk=false, platformAccepted=false)
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: {
            ok: false,
            outcome: 'unknown',
            effectConfirmed: false,
            businessOk: false,
            platformAccepted: false
          }
        },
        { operation: 'greet' }
      )
    ).toEqual({
      terminal: false,
      unresolved: true,
      state: 'unknown'
    })

    // 8. Explicit outcome='accepted' with businessOk=true && platformAccepted=true -> terminal
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: {
            ok: true,
            outcome: 'accepted',
            effectConfirmed: false,
            businessOk: true,
            platformAccepted: true
          }
        },
        { operation: 'greet' }
      )
    ).toEqual({
      terminal: true,
      unresolved: false,
      state: 'accepted-unverified'
    })

    // 9. outcome='blocked' and outcome='failure' with definitiveNoEffect/reconciled/platformAccepted=false -> terminal
    expect(
      classifyBossJournalReceipt(
        { present: true, unreadable: false, data: { outcome: 'blocked' } },
        { operation: 'greet' }
      )
    ).toEqual({ terminal: true, unresolved: false, state: 'blocked' })
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: { outcome: 'failure', platformAccepted: false, effectConfirmed: false }
        },
        { operation: 'greet' }
      )
    ).toEqual({ terminal: true, unresolved: false, state: 'failure-no-effect' })

    // 10. outcome='failure' WITH platformAccepted=true and effectConfirmed=false -> STILL unresolved!
    expect(
      classifyBossJournalReceipt(
        {
          present: true,
          unreadable: false,
          data: { outcome: 'failure', platformAccepted: true, effectConfirmed: false }
        },
        { operation: 'greet' }
      )
    ).toEqual({ terminal: false, unresolved: true, state: 'unknown' })
  })

  it('produces 0 warnings and green online sidebar dot when directory contains only terminal accepted-unverified / confirmed receipts', async () => {
    const root = await makeTempDir('dsh-301-terminal-only-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const bossDir = path.join(stateRoot, 'boss-operations')
    const bossHex = path.join(bossDir, '1'.repeat(64))

    const terminalCases = [
      { id: 'term-greet-1', op: 'greet', receipt: { ok: false, outcome: 'unknown', effectConfirmed: false, businessOk: true, platformAccepted: true } },
      { id: 'term-req-att-2', op: 'request-attachment', receipt: { ok: false, outcome: 'unknown', effectConfirmed: false, businessOk: true, platformAccepted: true, effectEvidence: { kind: 'history-lag' } } },
      { id: 'term-confirmed-3', op: 'send-message', receipt: { ok: false, outcome: 'unknown', effectConfirmed: true, businessOk: true, platformAccepted: true } },
      { id: 'term-accepted-4', op: 'greet', receipt: { ok: true, outcome: 'accepted', effectConfirmed: false, businessOk: true, platformAccepted: true } },
      { id: 'term-blocked-5', op: 'greet', receipt: { ok: false, outcome: 'blocked' } },
      { id: 'term-fail-noeff-6', op: 'greet', receipt: { ok: false, outcome: 'failure', platformAccepted: false, definitiveNoEffect: true } }
    ]

    for (const tc of terminalCases) {
      await writeJson(path.join(bossHex, `${tc.id}.intent.json`), {
        requestId: tc.id,
        operation: tc.op,
        startedAt: '2026-12-10T09:00:00.000Z'
      })
      await writeJson(path.join(bossHex, `${tc.id}.receipt.json`), {
        requestId: tc.id,
        finishedAt: '2026-12-10T09:00:05.000Z',
        ...tc.receipt
      })
    }

    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      now: () => Date.parse('2026-12-15T02:00:00.000Z'),
      isPidAlive: () => false
    })
    expect(inspected.unresolvedIntents).toHaveLength(0)
    expect(inspected.allUnresolvedIntents).toHaveLength(0)
    expect(inspected.staleLocks).toHaveLength(0)

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: path.join(root, 'ws'),
      recruitingSkillsPath: skillsDir,
      platformStateRoot: stateRoot,
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        if (args.includes('whoami')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { accountId: 'acct-301-clean', accountName: 'Clean HR' }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            data: { ready: true, issues: [], unresolvedRequests: [] }
          }),
          stderr: ''
        }
      }
    })
    const synced = await plugin.coordinator.syncFromBrowserSnapshot('boss', {
      platform: 'boss',
      capturedAt: '2026-12-15T02:00:00.000Z',
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'synthetic-cookie', domain: '.zhipin.com', path: '/' }]
    })

    expect(synced.workspaceWarning).toBeNull()
    expect(resolvePlatformDotTone(synced)).toBe('online')
    expect(formatAggregatedPlatformTooltip([synced])).not.toContain('历史未决')

    const diag = await runRecruitingDiagnostics({
      configStore: plugin.configStore,
      zhiyuClient: plugin.zhiyuClient,
      channelCoordinator: plugin.coordinator,
      cliRunner: plugin.cliRunner
    })
    const bossDiag = diag.items.find((i) => i.id === 'boss')
    expect(bossDiag?.status).toBe('pass')

    plugin.dispose()
  })

  it('strictly preserves send-message unknown, submission-checkpoint-failed, malformed receipt, and missing receipt as unresolved', async () => {
    const root = await makeTempDir('dsh-301-guarded-')
    const bossDir = path.join(root, 'boss-operations')
    const bossHex = path.join(bossDir, '2'.repeat(64))

    // 1. send-message with businessOk=true && platformAccepted=true (effectConfirmed=false) -> STILL unresolved
    await writeJson(path.join(bossHex, 'req-send-msg-1.intent.json'), {
      requestId: 'req-send-msg-1',
      operation: 'send-message',
      startedAt: '2026-12-08T08:00:00.000Z'
    })
    await writeJson(path.join(bossHex, 'req-send-msg-1.receipt.json'), {
      requestId: 'req-send-msg-1',
      ok: false,
      outcome: 'unknown',
      effectConfirmed: false,
      businessOk: true,
      platformAccepted: true,
      finishedAt: '2026-12-08T08:01:00.000Z'
    })

    // 2. submission-checkpoint-failed -> STILL unresolved
    await writeJson(path.join(bossHex, 'req-ckpt-fail-2.intent.json'), {
      requestId: 'req-ckpt-fail-2',
      operation: 'greet',
      startedAt: '2026-12-08T09:00:00.000Z'
    })
    await writeJson(path.join(bossHex, 'req-ckpt-fail-2.receipt.json'), {
      requestId: 'req-ckpt-fail-2',
      ok: false,
      outcome: 'unknown',
      effectConfirmed: false,
      businessOk: true,
      platformAccepted: true,
      effectEvidence: { kind: 'submission-checkpoint-failed' },
      finishedAt: '2026-12-08T09:01:00.000Z'
    })

    // 3. Malformed/corrupt receipt JSON -> STILL unresolved (status: unreadable-receipt)
    await writeJson(path.join(bossHex, 'req-malformed-3.intent.json'), {
      requestId: 'req-malformed-3',
      operation: 'greet',
      startedAt: '2026-12-08T10:00:00.000Z'
    })
    await fs.writeFile(path.join(bossHex, 'req-malformed-3.receipt.json'), '{truncated-json', 'utf8')

    // 4. Genuine unresolved (hasSubmission=false, platformAccepted=false, businessOk=false)
    await writeJson(path.join(bossHex, 'req-genuine-4.intent.json'), {
      requestId: 'req-genuine-4',
      operation: 'greet',
      startedAt: '2026-12-08T11:00:00.000Z'
    })
    await writeJson(path.join(bossHex, 'req-genuine-4.receipt.json'), {
      requestId: 'req-genuine-4',
      ok: false,
      outcome: 'unknown',
      effectConfirmed: false,
      businessOk: false,
      platformAccepted: false,
      finishedAt: '2026-12-08T11:01:00.000Z'
    })

    // 5. Missing receipt (orphaned intent) -> STILL unresolved (status: prepared)
    await writeJson(path.join(bossHex, 'req-missing-5.intent.json'), {
      requestId: 'req-missing-5',
      operation: 'greet',
      startedAt: '2026-12-08T12:00:00.000Z'
    })

    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      now: () => Date.parse('2026-12-15T02:00:00.000Z'),
      isPidAlive: () => false
    })
    expect(inspected.unresolvedIntents.map((i) => i.requestId)).toEqual([
      'req-send-msg-1',
      'req-ckpt-fail-2',
      'req-malformed-3',
      'req-genuine-4',
      'req-missing-5'
    ])
    expect(inspected.unresolvedIntents.find((i) => i.requestId === 'req-malformed-3')?.status).toBe(
      'unreadable-receipt'
    )
    expect(inspected.unresolvedIntents.find((i) => i.requestId === 'req-missing-5')?.status).toBe(
      'prepared'
    )
  })

  it('in a mixed directory of 367 terminal accepted-unverified + 9 genuine unresolved receipts, reports and settles ONLY the 9 genuine unresolved', async () => {
    const root = await makeTempDir('dsh-301-mixed-367-9-')
    const stateRoot = path.join(root, 'state')
    const skillsDir = await createFakeSkillsDir(root)
    const bossDir = path.join(stateRoot, 'boss-operations')
    const bossHex = path.join(bossDir, '3'.repeat(64))

    // Seed 367 terminal accepted-unverified receipts (matching 蔡梦晴 production profile)
    await fs.mkdir(bossHex, { recursive: true })
    await Promise.all(
      Array.from({ length: 367 }, async (_, idx) => {
        const reqId = `term-accepted-${String(idx + 1).padStart(3, '0')}`
        const op = idx % 3 === 0 ? 'request-attachment' : 'greet'
        await Promise.all([
          fs.writeFile(
            path.join(bossHex, `${reqId}.intent.json`),
            JSON.stringify({
              requestId: reqId,
              operation: op,
              startedAt: '2026-12-12T08:00:00.000Z'
            })
          ),
          fs.writeFile(
            path.join(bossHex, `${reqId}.receipt.json`),
            JSON.stringify({
              requestId: reqId,
              ok: false,
              outcome: 'unknown',
              effectConfirmed: false,
              businessOk: true,
              platformAccepted: true,
              finishedAt: '2026-12-12T08:00:05.000Z'
            })
          )
        ])
      })
    )

    // Seed 9 genuine unresolved receipts (8 <= 12-07 + 1 from 12-14 with hasSub=false, pa=false)
    const genuineIds = [
      ['legacy-1201-01', '2026-12-01T09:00:00.000Z'],
      ['legacy-1202-02', '2026-12-02T09:00:00.000Z'],
      ['legacy-1203-03', '2026-12-03T09:00:00.000Z'],
      ['legacy-1204-04', '2026-12-04T09:00:00.000Z'],
      ['legacy-1205-05', '2026-12-05T09:00:00.000Z'],
      ['legacy-1206-06', '2026-12-06T09:00:00.000Z'],
      ['legacy-1207-07', '2026-12-07T09:00:00.000Z'],
      ['legacy-1207-08', '2026-12-07T10:00:00.000Z'],
      ['legacy-1214-09', '2026-12-14T01:00:00.000Z']
    ] as const

    for (const [reqId, startedAt] of genuineIds) {
      await writeJson(path.join(bossHex, `${reqId}.intent.json`), {
        requestId: reqId,
        operation: 'greet',
        startedAt
      })
      await writeJson(path.join(bossHex, `${reqId}.receipt.json`), {
        requestId: reqId,
        ok: false,
        outcome: 'unknown',
        effectConfirmed: false,
        businessOk: false,
        platformAccepted: false,
        finishedAt: startedAt
      })
    }

    const inspected = await inspectSlotLocksAndIntents(bossDir, {
      platform: 'boss',
      now: () => Date.parse('2026-12-15T02:00:00.000Z'),
      isPidAlive: () => false
    })
    expect(inspected.unresolvedIntents).toHaveLength(9)
    const summary = summarizeUnresolvedIntents(inspected.unresolvedIntents)
    expect(summary.unresolvedCount).toBe(9)
    expect(summary.unresolvedSummary.map((item) => item.requestId)).toEqual(
      genuineIds.map(([id]) => id)
    )

    // Verify end-to-end host plugin surfaces ONLY 9 and batch abandoned_no_retry settles ONLY 9
    const settledViaCli: string[] = []
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: path.join(root, 'ws'),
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
              data: { accountId: 'acct-301-mixed', accountName: 'Mixed HR' }
            }),
            stderr: ''
          }
        }
        if (subArgs.includes('reconcile') && subArgs.includes('--settle') && subArgs.includes('--execute')) {
          const reqId = subArgs[subArgs.indexOf('--request-id') + 1]!
          settledViaCli.push(reqId)
          await writeJson(path.join(bossHex, `${reqId}.receipt.json`), {
            ok: false,
            outcome: 'failure',
            requestId: reqId,
            platformAccepted: false,
            definitiveNoEffect: true,
            noRetry: true,
            reconciled: true
          })
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { settled: true, requestId: reqId } }),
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
    Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })

    const synced = await plugin.coordinator.syncFromBrowserSnapshot('boss', {
      platform: 'boss',
      capturedAt: '2026-12-15T02:00:00.000Z',
      url: 'https://www.zhipin.com/web/boss/index',
      cookies: [{ name: 'wt2', value: 'synthetic-cookie', domain: '.zhipin.com', path: '/' }]
    })
    expect(synced.workspaceWarning?.unresolvedCount).toBe(9)
    expect(resolvePlatformDotTone(synced)).toBe('paused_risk')

    const settleRes = await plugin.httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/boss/reconcile-stale-lock',
      body: {
        confirmDisposition: 'abandoned_no_retry',
        settleAllHistorical: true,
        reason: 'Operator confirmed 9 genuine legacy receipts abandoned (no retry)'
      }
    })
    expect(settleRes.status).toBe(200)
    const settleData = (settleRes.body as { data: ChannelReconcileStaleLockResult }).data
    expect(settleData.cleared).toBe(true)
    expect(settleData.remainingUnresolvedCount).toBe(0)
    expect(settledViaCli).toEqual(genuineIds.map(([id]) => id))
    expect(settleData.status.workspaceWarning).toBeNull()
    expect(resolvePlatformDotTone(settleData.status)).toBe('online')

    plugin.dispose()
  }, 15_000)

  it('has zero false-positive drift on sibling Zhilian, Liepin, and 51job intent inspection', async () => {
    const root = await makeTempDir('dsh-301-siblings-')

    // Zhilian: ignore auxiliary files and terminal statuses; surface genuine unknown
    const zhilianDir = path.join(root, 'zhilian-operations')
    await writeJson(path.join(zhilianDir, 'requests', 'zl-aux.lock.failed.json'), {
      requestId: 'zl-aux',
      action: 'greet',
      status: 'unknown'
    })
    await writeJson(path.join(zhilianDir, 'requests', 'zl-aux2.search-card-123.json'), {
      requestId: 'zl-aux2',
      action: 'greet',
      status: 'prepared'
    })
    await writeJson(path.join(zhilianDir, 'requests', 'zl-term-1.json'), {
      requestId: 'zl-term-1',
      action: 'greet',
      status: 'confirmed'
    })
    await writeJson(path.join(zhilianDir, 'requests', 'zl-term-2.json'), {
      requestId: 'zl-term-2',
      action: 'greet',
      status: 'not-sent-user-confirmed-no-retry'
    })
    await writeJson(path.join(zhilianDir, 'requests', 'zl-real-1.json'), {
      requestId: 'zl-real-1',
      action: 'greet',
      status: 'submitted_or_unknown',
      startedAt: '2026-12-10T09:00:00.000Z'
    })
    const zlInspected = await inspectSlotLocksAndIntents(zhilianDir, { platform: 'zhilian' })
    expect(zlInspected.unresolvedIntents.map((i) => i.requestId)).toEqual(['zl-real-1'])

    // Liepin & 51job: surface pending/unknown non-mark-read, ignore terminal & mark-read
    for (const plat of ['liepin', '51job'] as const) {
      const platDir = path.join(root, `${plat}-operations`)
      await writeJson(path.join(platDir, 'account-sessions', `${'a'.repeat(64)}.state.json`), {
        intents: {
          req_done: { requestId: 'req_done', kind: 'greet', status: 'confirmed' },
          req_mr: { requestId: 'req_mr', kind: 'mark_read', status: 'pending' },
          req_pending: { requestId: 'req_pending', kind: 'greet', status: 'pending' }
        }
      })
      const inspected = await inspectSlotLocksAndIntents(platDir, { platform: plat })
      expect(inspected.unresolvedIntents.map((i) => i.requestId)).toEqual(['req_pending'])
    }
  })
})

import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { buildConfiguredAccountsSnapshot } from '../src/host/services/configured-accounts-projector.js'
import {
  inspectLocalCandidateLedger,
  projectCompactInboxOutput
} from '../src/host/services/compact-card-projector.js'
import {
  archiveLockFileToResolved,
  assertNotDatabaseOrSidecarOnDisk,
  inspectPlatformSqliteUnresolvedActions,
  inspectSlotLocksAndIntents,
  settleDeadWriteLockOfflineOnDisk,
  settlePreSubmissionIntentOfflineOnDisk,
  verifySqliteIntegrityReadOnly
} from '../src/host/services/lock-inspector.js'
import type { ResolvedChannelAccountSlot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await fs.readFile(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

async function writeZhilianWorkspaceConfig(workspaceDir: string, accountId: string, label = '合成账号'): Promise<void> {
  const cfgDir = path.join(workspaceDir, '招聘配置', 'zhilian')
  await fs.mkdir(cfgDir, { recursive: true })
  await fs.writeFile(
    path.join(cfgDir, '当前配置.json'),
    JSON.stringify({ accountId, account: { expectedUserId: accountId, label } }, null, 2),
    'utf8'
  )
}

async function createSyntheticZhilianLedger(
  workspaceDir: string,
  rows: Array<{
    accountId: string
    requestId: string
    action: string
    status: string
    recordedAt?: string
  }>,
  options: { walMode?: boolean; keepWalUncheckpointed?: boolean } = {}
): Promise<{ dbPath: string; openWalHold?: DatabaseSync }> {
  const dbDir = path.join(workspaceDir, '招聘档案', 'zhilian')
  await fs.mkdir(dbDir, { recursive: true })
  const dbPath = path.join(dbDir, 'zhilian-ledger.sqlite')
  const db = new DatabaseSync(dbPath)
  if (options.walMode) {
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA wal_autocheckpoint = 0')
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS candidates (
      uid TEXT PRIMARY KEY,
      note TEXT NOT NULL
    );
  `)
  db.prepare('INSERT OR REPLACE INTO candidates (uid, note) VALUES (?, ?)').run(
    'cand-keep-1',
    'original-candidate-row'
  )
  const insert = db.prepare(
    'INSERT INTO action_events (account_id, request_id, action, status, recorded_at) VALUES (?, ?, ?, ?, ?)'
  )
  for (const r of rows) {
    insert.run(
      r.accountId,
      r.requestId,
      r.action,
      r.status,
      r.recordedAt ?? '2026-12-21T10:00:00.000Z'
    )
  }
  if (options.keepWalUncheckpointed) {
    // Keep handle open (or checkpoint disabled) so uncheckpointed frames remain in -wal!
    return { dbPath, openWalHold: db }
  }
  db.close()
  return { dbPath }
}

function makeSlot(
  platform: 'zhilian' | 'liepin',
  accountId: string,
  stateRoot: string,
  workspaceDir: string,
  label = '主账号'
): ResolvedChannelAccountSlot {
  return {
    platform,
    accountId,
    slotKey: `${platform}:${accountId}`,
    label,
    partition: `persist:recruiting-${platform}${accountId === 'default' ? '' : `-${accountId}`}`,
    workspaceDir,
    stateRoot,
    sessionPath: path.join(stateRoot, 'session.json'),
    isDefault: accountId === 'default',
    createdAt: '2026-12-21T00:00:00.000Z'
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #558 P0: SQLite overwrite protection & read-only dead-lock settlement guards', () => {
  it('P0-1 (single DB only + retry): NEVER overwrites zhilian-ledger.sqlite with JSON when unresolved write exists ONLY in action_events, keeps integrity ok and readyToWork=false across retries', async () => {
    const dir = await makeTempDir('p0-sqlite-only-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const zlSlotDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(zlSlotDir, { recursive: true })
    await writeZhilianWorkspaceConfig(workspaceDir, '100001', '合成主号A')

    const { dbPath } = await createSyntheticZhilianLedger(workspaceDir, [
      {
        accountId: '100001',
        requestId: 'req-db-only-a1',
        action: 'send-message',
        status: 'unknown'
      },
      {
        accountId: '200002',
        requestId: 'req-db-only-b1',
        action: 'send-message',
        status: 'unknown'
      }
    ])
    const shaBefore = await sha256File(dbPath)

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: workspaceDir,
      isPidAlive: () => false
    })
    coordinator.registerAccountSlot(makeSlot('zhilian', 'default', zlSlotDir, workspaceDir, '合成主号A'))

    // First attempt with default disposition (`auto_from_audit`)
    const res1 = await coordinator.clearDeadWriteLockOffline('zhilian', {
      confirmedByUser: true,
      reason: '人工确认离线清理测试'
    })
    expect(res1.ok).toBe(false)
    expect(res1.action).toBe('settle_failed')
    expect(res1.cleared).toBe(false)
    expect(res1.readyToWork).toBe(false)
    expect(res1.reasonCode).toBe('READONLY_LEDGER_EVIDENCE_NOT_SETTLABLE_OFFLINE')
    expect(res1.remainingUnresolved).toBe(1)
    expect(res1.sqliteIntegrityOk).toBe(true)

    // Retry attempt: MUST remain identically blocked & never corrupt DB
    const res2 = await coordinator.clearDeadWriteLockOffline('zhilian', {
      confirmedByUser: true,
      reason: '人工确认二次重试测试'
    })
    expect(res2.ok).toBe(false)
    expect(res2.readyToWork).toBe(false)
    expect(res2.remainingUnresolved).toBe(1)

    // Verify SQLite file is 100% bit-for-bit identical, passes PRAGMA integrity_check, and preserves ALL rows (including other account!)
    expect(await sha256File(dbPath)).toBe(shaBefore)
    expect((await verifySqliteIntegrityReadOnly(dbPath)).ok).toBe(true)
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const events = verifyDb
        .prepare('SELECT account_id, request_id, status FROM action_events ORDER BY id ASC')
        .all() as Array<{ account_id: string; request_id: string; status: string }>
      expect(events).toEqual([
        { account_id: '100001', request_id: 'req-db-only-a1', status: 'unknown' },
        { account_id: '200002', request_id: 'req-db-only-b1', status: 'unknown' }
      ])
      const cand = verifyDb.prepare('SELECT note FROM candidates WHERE uid = ?').get('cand-keep-1') as {
        note: string
      }
      expect(cand.note).toBe('original-candidate-row')
    } finally {
      verifyDb.close()
    }
  })

  it('P0-2 (content-magic guard, not extension-only): blocks SQLite/WAL/binary files even when disguised as .json or .lock', async () => {
    const dir = await makeTempDir('p0-magic-guard-')
    const slotDir = path.join(dir, 'zhilian-operations')
    const reqDir = path.join(slotDir, 'requests')
    await fs.mkdir(reqDir, { recursive: true })

    // 1. Real SQLite DB disguised as requests/disguised-db.json
    const disguisedDbPath = path.join(reqDir, 'disguised-db.json')
    const db = new DatabaseSync(disguisedDbPath)
    db.exec('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (42);')
    db.close()
    const disguisedSha = await sha256File(disguisedDbPath)

    // 2. WAL magic binary disguised as requests/disguised-wal.json
    const disguisedWalPath = path.join(reqDir, 'disguised-wal.json')
    const walBuf = Buffer.alloc(64, 0)
    walBuf.writeUInt32BE(0x377f0682, 0)
    await fs.writeFile(disguisedWalPath, walBuf)
    const walSha = await sha256File(disguisedWalPath)

    // 3. Plain JSON file with sibling -wal sidecar
    const withWalJsonPath = path.join(reqDir, 'has-sidecar.json')
    await fs.writeFile(withWalJsonPath, JSON.stringify({ requestId: 'has-sidecar', status: 'prepared' }))
    await fs.writeFile(`${withWalJsonPath}-wal`, walBuf)
    const sidecarJsonSha = await sha256File(withWalJsonPath)

    // 4. SQLite binary disguised as account.lock
    const disguisedLockPath = path.join(slotDir, 'account.lock')
    await fs.copyFile(disguisedDbPath, disguisedLockPath)
    const lockSha = await sha256File(disguisedLockPath)

    await expect(assertNotDatabaseOrSidecarOnDisk(disguisedDbPath)).rejects.toMatchObject({
      code: 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
    })
    await expect(assertNotDatabaseOrSidecarOnDisk(disguisedWalPath)).rejects.toMatchObject({
      code: 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
    })
    await expect(assertNotDatabaseOrSidecarOnDisk(withWalJsonPath)).rejects.toMatchObject({
      code: 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN'
    })

    await expect(
      settleDeadWriteLockOfflineOnDisk({
        platform: 'zhilian',
        slotDir,
        accountId: 'default',
        disposition: 'abandoned_no_retry',
        reason: '测试伪装数据库拦截',
        archivedBy: 'test',
        backupDir: path.join(slotDir, 'resolved', 'bkp'),
        auditProof: null,
        targetLock: null,
        targetIntent: {
          sourcePath: disguisedDbPath,
          displayPath: 'requests/disguised-db.json',
          lockDir: slotDir,
          requestId: 'disguised-db',
          operation: 'send-message',
          status: 'unknown',
          startedAt: null,
          finishedAt: null,
          hasSubmission: true,
          definitiveNoEffect: false,
          idempotentMarkRead: false,
          receiptPresent: false,
          receiptState: 'unknown',
          unreadable: false,
          provenPreSubmission: false,
          artifactKind: 'zhilian_request_json',
          readOnlyEvidence: false
        },
        requestId: 'disguised-db',
        operation: 'send-message'
      })
    ).rejects.toMatchObject({ code: 'DATABASE_ARTIFACT_MUTATION_FORBIDDEN' })

    const preSettleBlocked = await settlePreSubmissionIntentOfflineOnDisk(
      'zhilian',
      {
        sourcePath: disguisedDbPath,
        displayPath: 'requests/disguised-db.json',
        lockDir: slotDir,
        requestId: 'disguised-db',
        operation: 'send-message',
        status: 'prepared',
        startedAt: null,
        finishedAt: null,
        hasSubmission: false,
        definitiveNoEffect: false,
        idempotentMarkRead: false,
        receiptPresent: false,
        receiptState: 'missing-receipt',
        unreadable: false,
        provenPreSubmission: true,
        artifactKind: 'zhilian_request_json',
        readOnlyEvidence: false
      },
      { reason: '测试预提交拦截', archivedBy: 'test' }
    )
    expect(preSettleBlocked).toBe(false)

    const archivedLock = await archiveLockFileToResolved(disguisedLockPath, {
      reason: '测试锁文件魔数拦截',
      archivedBy: 'test'
    })
    expect(archivedLock).toBeNull()

    expect(await sha256File(disguisedDbPath)).toBe(disguisedSha)
    expect(await sha256File(disguisedWalPath)).toBe(walSha)
    expect(await sha256File(withWalJsonPath)).toBe(sidecarJsonSha)
    expect(await sha256File(disguisedLockPath)).toBe(lockSha)
  })

  it('P0-3 (mixed files): settles normal JSON intent & dead lock while preserving SQLite untouched and refusing readyToWork=true while DB action_events row remains unresolved', async () => {
    const dir = await makeTempDir('p0-mixed-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const zlSlotDir = path.join(stateRoot, 'zhilian-operations')
    const reqDir = path.join(zlSlotDir, 'requests')
    await fs.mkdir(reqDir, { recursive: true })
    await writeZhilianWorkspaceConfig(workspaceDir, '100001', '混合测试号')

    const { dbPath } = await createSyntheticZhilianLedger(workspaceDir, [
      {
        accountId: '100001',
        requestId: 'req-db-pending-1',
        action: 'send-message',
        status: 'unknown'
      }
    ])
    const dbShaBefore = await sha256File(dbPath)

    // Normal dead lock + normal JSON intent for a DIFFERENT request
    const normalIntentPath = path.join(reqDir, 'req-json-normal-1.json')
    await fs.writeFile(
      normalIntentPath,
      JSON.stringify({
        requestId: 'req-json-normal-1',
        accountId: '100001',
        action: 'send-message',
        status: 'unknown',
        startedAt: '2026-12-21T08:00:00.000Z'
      }),
      'utf8'
    )
    const lockPath = path.join(zlSlotDir, 'account.lock')
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: 999999,
        phase: 'write',
        action: 'send-message',
        requestId: 'req-json-normal-1',
        startedAt: '2026-12-21T08:00:00.000Z'
      }),
      'utf8'
    )

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: workspaceDir,
      isPidAlive: () => false
    })
    coordinator.registerAccountSlot(makeSlot('zhilian', 'default', zlSlotDir, workspaceDir, '混合测试号'))

    const res = await coordinator.clearDeadWriteLockOffline('zhilian', {
      confirmedByUser: true,
      reason: '清理混合场景下的死锁和单条 JSON'
    })

    expect(res.clearedLocks).toBe(1)
    expect(res.clearedIntents).toBe(1)
    expect(res.remainingUnresolved).toBe(1)
    expect(res.readyToWork).toBe(false)
    expect(res.cleared).toBe(false)
    expect(res.sqliteIntegrityOk).toBe(true)

    // Normal JSON settled properly
    const settledJson = JSON.parse(await fs.readFile(normalIntentPath, 'utf8')) as {
      status: string
      reconciled: boolean
      noRetryConfirmed: boolean
    }
    expect(settledJson.status).toBe('not-sent-user-confirmed-no-retry')
    expect(settledJson.reconciled).toBe(true)
    expect(settledJson.noRetryConfirmed).toBe(true)

    // SQLite DB untouched bit-for-bit
    expect(await sha256File(dbPath)).toBe(dbShaBefore)
    expect((await verifySqliteIntegrityReadOnly(dbPath)).ok).toBe(true)
  })

  it('P0-4 (normal JSON only): clears normal JSON intent + dead lock cleanly with readyToWork=true', async () => {
    const dir = await makeTempDir('p0-normal-json-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const zlSlotDir = path.join(stateRoot, 'zhilian-operations')
    const reqDir = path.join(zlSlotDir, 'requests')
    await fs.mkdir(reqDir, { recursive: true })
    await writeZhilianWorkspaceConfig(workspaceDir, '100001', '正常JSON号')
    await createSyntheticZhilianLedger(workspaceDir, [])

    const intentPath = path.join(reqDir, 'req-clean-1.json')
    await fs.writeFile(
      intentPath,
      JSON.stringify({
        requestId: 'req-clean-1',
        accountId: '100001',
        action: 'greet',
        status: 'unknown',
        startedAt: '2026-12-21T08:00:00.000Z'
      }),
      'utf8'
    )
    await fs.writeFile(
      path.join(zlSlotDir, 'account.lock'),
      JSON.stringify({ pid: 999999, phase: 'write', action: 'greet', requestId: 'req-clean-1' }),
      'utf8'
    )

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: workspaceDir,
      isPidAlive: () => false
    })
    coordinator.registerAccountSlot(makeSlot('zhilian', 'default', zlSlotDir, workspaceDir, '正常JSON号'))

    const res = await coordinator.clearDeadWriteLockOffline('zhilian', {
      confirmedByUser: true,
      reason: '正常离线清理 JSON 与死锁'
    })
    expect(res.ok).toBe(true)
    expect(res.cleared).toBe(true)
    expect(res.readyToWork).toBe(true)
    expect(res.remainingUnresolved).toBe(0)
    expect(res.clearedLocks).toBe(1)
    expect(res.clearedIntents).toBe(1)
  })

  it('P0-5 (multi-account SQLite actions isolation + transaction failure rollback): never mutates foreign account rows and handles SQLite write failure fail-closed', async () => {
    const dir = await makeTempDir('p0-multi-acct-tx-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const lpSlotDir = path.join(stateRoot, 'liepin-operations')
    await fs.mkdir(path.join(workspaceDir, '招聘配置', 'liepin'), { recursive: true })
    await fs.mkdir(path.join(workspaceDir, '招聘档案', 'liepin'), { recursive: true })
    await fs.mkdir(lpSlotDir, { recursive: true })
    await fs.writeFile(
      path.join(workspaceDir, '招聘配置', 'liepin', '当前配置.json'),
      JSON.stringify({ account: { expectedUserId: 'acct-A', label: 'HR甲' } }),
      'utf8'
    )

    const dbPath = path.join(workspaceDir, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE actions (
        request_id TEXT NOT NULL,
        account TEXT,
        budget TEXT,
        status TEXT NOT NULL,
        created_at TEXT,
        updated_at TEXT
      );
    `)
    db.prepare(
      'INSERT INTO actions (request_id, account, budget, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('req-shared-id', 'acct-A', 'greet', 'unknown', '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z')
    db.prepare(
      'INSERT INTO actions (request_id, account, budget, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('req-shared-id', 'acct-B', 'greet', 'unknown', '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z')
    db.prepare(
      'INSERT INTO actions (request_id, account, budget, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('req-foreign-only', 'acct-B', 'send', 'unknown', '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z')
    db.close()

    // 1. Inspect scoped to acct-A MUST only see acct-A's row, NEVER acct-B's rows!
    const inspectedA = await inspectPlatformSqliteUnresolvedActions('liepin', workspaceDir, {
      expectedUserId: 'acct-A'
    })
    expect(inspectedA.inspectionError).toBeNull()
    expect(inspectedA.unresolvedActions).toHaveLength(1)
    expect(inspectedA.unresolvedActions[0]?.account).toBe('acct-A')

    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(lpSlotDir, 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: workspaceDir,
      isPidAlive: () => false
    })
    coordinator.registerAccountSlot(makeSlot('liepin', 'default', lpSlotDir, workspaceDir, 'HR甲'))

    // 2. Simulate SQLite transaction failure via chmod 0444 read-only file
    await fs.chmod(dbPath, 0o444)
    try {
      const txFailRes = await coordinator.clearDeadWriteLockOffline('liepin', {
        confirmedByUser: true,
        reason: '测试数据库事务失败保守阻断'
      })
      expect(txFailRes.ok).toBe(false)
      expect(txFailRes.action).toBe('settle_failed')
      expect(txFailRes.readyToWork).toBe(false)
      expect(txFailRes.sqliteIntegrityOk).toBe(false)
    } finally {
      await fs.chmod(dbPath, 0o600)
    }

    // 3. Now writable: settle acct-A ONLY -> acct-B's rows (even sharing req-shared-id!) remain untouched!
    const okRes = await coordinator.clearDeadWriteLockOffline('liepin', {
      confirmedByUser: true,
      reason: '正常结算甲号SQLite未决行'
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.clearedSqliteActions).toBe(1)
    expect(okRes.readyToWork).toBe(true)
    expect(okRes.sqliteIntegrityOk).toBe(true)

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rows = verifyDb
        .prepare('SELECT request_id, account, status FROM actions ORDER BY account, request_id')
        .all() as Array<{ request_id: string; account: string; status: string }>
      expect(rows).toEqual([
        { request_id: 'req-shared-id', account: 'acct-A', status: 'abandoned_no_retry' },
        { request_id: 'req-foreign-only', account: 'acct-B', status: 'unknown' },
        { request_id: 'req-shared-id', account: 'acct-B', status: 'unknown' }
      ])
    } finally {
      verifyDb.close()
    }
  })

  it('P0-6 (active WAL + live PID + platform risk hold + corrupt DB): reads uncheckpointed WAL rows, blocks on live PID/risk/corrupt DB without mutating', async () => {
    const dir = await makeTempDir('p0-wal-concurrent-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const zlSlotDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(zlSlotDir, { recursive: true })
    await writeZhilianWorkspaceConfig(workspaceDir, '300003', 'WAL测试号')

    // 1. Active WAL with uncheckpointed row
    const { dbPath, openWalHold } = await createSyntheticZhilianLedger(
      workspaceDir,
      [
        {
          accountId: '300003',
          requestId: 'req-wal-uncheckpointed-1',
          action: 'send-message',
          status: 'submitted_or_unknown'
        }
      ],
      { walMode: true, keepWalUncheckpointed: true }
    )
    try {
      const walStat = await fs.stat(`${dbPath}-wal`)
      expect(walStat.size).toBeGreaterThan(0)

      // Read-only inspector MUST see the uncheckpointed WAL row via ?mode=ro!
      const walInspection = await inspectSlotLocksAndIntents(zlSlotDir, {
        platform: 'zhilian',
        workspaceDir,
        expectedUserId: '300003'
      })
      expect(walInspection.sqliteInspectionError).toBeNull()
      expect(walInspection.unresolvedIntents.some((i) => i.requestId === 'req-wal-uncheckpointed-1')).toBe(
        true
      )

      // Live PID lock MUST throw ACCOUNT_LOCK_ACTIVE_PID before any mutation
      await fs.writeFile(
        path.join(zlSlotDir, 'account.lock'),
        JSON.stringify({ pid: 424242, phase: 'write', action: 'send-message', requestId: 'req-live-1' }),
        'utf8'
      )
      const liveCoord = new ChannelSessionCoordinator({
        liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
        platformStateRoot: stateRoot,
        hrWorkspace: workspaceDir,
        isPidAlive: (pid) => pid === 424242
      })
      liveCoord.registerAccountSlot(makeSlot('zhilian', 'default', zlSlotDir, workspaceDir, 'WAL测试号'))
      await expect(
        liveCoord.clearDeadWriteLockOffline('zhilian', {
          confirmedByUser: true,
          reason: '测试活锁拦截'
        })
      ).rejects.toMatchObject({ code: 'ACCOUNT_LOCK_ACTIVE_PID' })
      await fs.unlink(path.join(zlSlotDir, 'account.lock'))

      // Active platform risk hold (100715) MUST stay untouched and keep readyToWork=false
      const stopPath = path.join(zlSlotDir, 'platform-stop.json')
      const stopRaw = JSON.stringify({ code: 100715, signal: 'ZHILIAN_RISK_BLOCKED', message: '安全验证' })
      await fs.writeFile(stopPath, stopRaw, 'utf8')
      const riskRes = await liveCoord.clearDeadWriteLockOffline('zhilian', {
        confirmedByUser: true,
        reason: '测试风控锁保留'
      })
      expect(riskRes.readyToWork).toBe(false)
      expect(riskRes.riskHoldPresent).toBe(true)
      expect(riskRes.riskHoldUntouched).toBe(true)
      expect(await fs.readFile(stopPath, 'utf8')).toBe(stopRaw)
    } finally {
      openWalHold?.close()
    }

    // 2. Corrupt SQLite DB -> fail closed in both inspector, Mobile Bridge configuredAccounts, AND clearDeadWriteLockOffline!
    await fs.unlink(path.join(zlSlotDir, 'platform-stop.json')).catch(() => undefined)
    await fs.rm(`${dbPath}-wal`, { force: true })
    await fs.rm(`${dbPath}-shm`, { force: true })
    await fs.writeFile(dbPath, Buffer.from('not-a-valid-sqlite-database-file', 'utf8'))

    const corruptInspection = await inspectSlotLocksAndIntents(zlSlotDir, {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '300003'
    })
    expect(corruptInspection.sqliteInspectionError).not.toBeNull()
    expect(corruptInspection.sqliteInspectionError?.code).toBe('SQLITE_READ_ERROR')

    const configStore = new ConfigStore({ hrWorkspace: workspaceDir, platformStateRoot: stateRoot })
    const slotView = makeSlot('zhilian', 'default', zlSlotDir, workspaceDir, 'WAL测试号')
    const corruptCoord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      platformStateRoot: stateRoot,
      hrWorkspace: workspaceDir,
      isPidAlive: () => false
    })
    corruptCoord.registerAccountSlot(slotView)
    await corruptCoord.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: 'Mozilla/5.0 Chrome/134.0',
      cookies: [
        { name: 'at', value: 'fake-at', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'fake-rt', domain: '.zhaopin.com', path: '/' }
      ]
    })

    const projected = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator: corruptCoord,
      isPidAlive: () => false
    })
    expect(projected.zhilian?.[0]?.writeBlocked).toBe(true)
    expect(projected.zhilian?.[0]?.writeBlockKind).toBe('unknown_read_error')
    expect(projected.zhilian?.[0]?.healthStatus).toBe('unknown')
    expect(projected.zhilian?.[0]?.schedulable).toBe(false)

    const corruptClear = await corruptCoord.clearDeadWriteLockOffline('zhilian', {
      confirmedByUser: true,
      reason: '测试损坏账本保守阻断'
    })
    expect(corruptClear.ok).toBe(false)
    expect(corruptClear.readyToWork).toBe(false)
    expect(corruptClear.sqliteIntegrityOk).toBe(false)
    expect(corruptClear.reasonCode).toBe('SQLITE_READ_ERROR')
  })

  it('Pillar 4 + Round 2 Sec 3 + R1 Sec 4: multi-source exact match (action/uid/job/time), absent state dir with full DB, broken JSON, dead write lock missing request file NOT auto-archived, account-state-bindings dir, fresh PID-less write lock, and VERIFY_ORIGINAL_REQUEST', async () => {
    const dir = await makeTempDir('p4-reconcile-')
    const workspaceDir = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const zlSlotDir = path.join(stateRoot, 'zhilian-operations')
    const reqDir = path.join(zlSlotDir, 'requests')
    await fs.mkdir(reqDir, { recursive: true })
    await writeZhilianWorkspaceConfig(workspaceDir, '500005', '对账样例号')

    const { dbPath } = await createSyntheticZhilianLedger(workspaceDir, [
      {
        accountId: '500005',
        requestId: 'req-already-confirmed-1',
        action: 'send-message',
        status: 'unknown'
      },
      {
        accountId: '500005',
        requestId: 'req-still-unsettled-2',
        action: 'send-message',
        status: 'unknown',
        recordedAt: '2026-12-21T10:00:00.000Z'
      },
      {
        // Different action confirmed for same requestId MUST NOT resolve req-still-unsettled-2!
        accountId: '500005',
        requestId: 'req-still-unsettled-2',
        action: 'request-attachment',
        status: 'confirmed',
        recordedAt: '2026-12-21T11:00:00.000Z'
      },
      {
        // Older confirmed for same requestId & action MUST NOT resolve newer unknown!
        accountId: '500005',
        requestId: 'req-still-unsettled-2',
        action: 'send-message',
        status: 'confirmed',
        recordedAt: '2026-12-20T09:00:00.000Z'
      },
      {
        accountId: '500005',
        requestId: 'req-download-fail-3',
        action: 'download',
        status: 'unknown'
      }
    ])
    const dbShaBefore = await sha256File(dbPath)

    // Matching confirmed request file ONLY for req-already-confirmed-1 (same accountId + requestId + action)
    await fs.writeFile(
      path.join(reqDir, 'req-already-confirmed-1.json'),
      JSON.stringify({
        requestId: 'req-already-confirmed-1',
        accountId: '500005',
        action: 'send-message',
        status: 'confirmed',
        reconciled: true,
        noRetryConfirmed: true
      }),
      'utf8'
    )

    const inspected = await inspectSlotLocksAndIntents(zlSlotDir, {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '500005'
    })
    expect(inspected.reconciledSqliteRequestIds).toEqual(['req-already-confirmed-1'])
    expect(inspected.unresolvedIntents.map((i) => i.requestId)).toEqual(['req-still-unsettled-2'])
    expect(inspected.pendingDownloadFailures.map((d) => d.requestId)).toEqual(['req-download-fail-3'])
    expect(await sha256File(dbPath)).toBe(dbShaBefore)

    // Absent state dir MUST STILL detect unresolved rows in workspace SQLite DB!
    const absentDirInspect = await inspectSlotLocksAndIntents(path.join(dir, 'nonexistent-state-dir'), {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '500005'
    })
    expect(absentDirInspect.unresolvedIntents.map((i) => i.requestId)).toContain('req-still-unsettled-2')

    // Dead write lock with requestId but MISSING request JSON file MUST NOT be auto-archived!
    const lockFile = path.join(zlSlotDir, 'account.lock')
    await fs.writeFile(
      lockFile,
      JSON.stringify({ pid: 999999, phase: 'write', operation: 'send-message', requestId: 'missing-req-file' }),
      'utf8'
    )
    const lockOnlyInspect = await inspectSlotLocksAndIntents(zlSlotDir, {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '500005',
      isPidAlive: () => false
    })
    expect(lockOnlyInspect.locks[0]?.requiresManualReview).toBe(true)
    expect(lockOnlyInspect.locks[0]?.provenPreSubmission).toBe(false)

    // Fresh PID-less write lock MUST require manual review immediately!
    await fs.writeFile(
      lockFile,
      JSON.stringify({ phase: 'write', action: 'send-message' }),
      'utf8'
    )
    const noPidInspect = await inspectSlotLocksAndIntents(zlSlotDir, {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '500005',
      isPidAlive: () => false
    })
    expect(noPidInspect.locks[0]?.requiresManualReview).toBe(true)
    await fs.unlink(lockFile)

    // Broken JSON in requests/ MUST fail closed with CORRUPT_INTENT_JSON!
    await fs.writeFile(path.join(reqDir, 'broken.json'), '{', 'utf8')
    const brokenInspect = await inspectSlotLocksAndIntents(zlSlotDir, {
      platform: 'zhilian',
      workspaceDir,
      expectedUserId: '500005'
    })
    expect(brokenInspect.sqliteInspectionError?.code).toBe('CORRUPT_INTENT_JSON')

    // Round 2 Sec 3: VERIFY_ORIGINAL_REQUEST MUST stay surfaced even when ok=true, partial=false!
    const ledgerIndex = await inspectLocalCandidateLedger('zhilian', workspaceDir)
    const compact = await projectCompactInboxOutput({
      platform: 'zhilian',
      ledgerIndex,
      rawData: {
        platform: 'zhilian',
        partial: false,
        complete: true,
        items: [
          {
            uid: 'u-verify-1',
            reviewAction: 'VERIFY_ORIGINAL_REQUEST',
            originalRequestId: 'req-still-unsettled-2',
            reason: '原未决请求待核'
          }
        ]
      }
    })
    expect(compact.requiresOriginalRequestReview).toBe(true)
    expect(compact.verifyOriginalRequestUids).toEqual(['u-verify-1'])
  })
})

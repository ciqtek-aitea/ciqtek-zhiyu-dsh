import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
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
  isDatabaseOrProtectedArtifactPath,
  settleDeadWriteLockOfflineOnDisk,
  settlePreSubmissionIntentOfflineOnDisk,
  verifySqliteIntegrityReadOnly
} from '../src/host/services/lock-inspector.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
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
    // Corrupt historical SQLite ledger no longer freezes the account for scheduling;
    // offline dead-lock mutation tool STILL refuses to overwrite corrupt SQLite fail-closed!
    expect(projected.zhilian?.[0]?.writeBlocked).toBe(false)
    expect(projected.zhilian?.[0]?.healthStatus).toBe('healthy')
    expect(projected.zhilian?.[0]?.schedulable).toBe(true)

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

  it('P0-8 (Fix ① — NULL-account actions never cross-account update; explicit same-account updates only own row)', async () => {
    const dir = await makeTempDir('p0-null-acct-actions-')
    const ws = path.join(dir, 'ws')
    const stateRoot = path.join(dir, 'state')
    const slotDir = path.join(stateRoot, 'zhilian-operations')
    await fs.mkdir(slotDir, { recursive: true })
    await writeZhilianWorkspaceConfig(ws, '1001', '空归属测试号')

    const dbPath = path.join(ws, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
    await fs.mkdir(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT);
      CREATE TABLE actions (request_id TEXT, account TEXT, budget TEXT, status TEXT, created_at TEXT, updated_at TEXT);
      INSERT INTO actions VALUES ('r1', NULL, 'request-attachment', 'unknown', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
      INSERT INTO actions VALUES ('r1', '9999', 'request-attachment', 'unknown', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    `)
    db.close()

    const host = createRecruitingHostPlugin({
      hrWorkspace: ws,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      isPidAlive: () => false,
      commissionOptions: { homeDir: dir },
      cliExecutor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' })
    })
    try {
      const res = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'default', requestId: 'r1', confirmedByUser: true, reason: 'sim null account' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(res.ok).toBe(false)
      expect(res.action).toBe('settle_failed')
      expect(res.reasonCode).toBe('AMBIGUOUS_UNOWNED_SQLITE_ACTION')
      expect(res.clearedSqliteActions).toBe(0)
      expect(res.readyToWork).toBe(false)

      // Independent fresh read-only connection: BOTH NULL and 9999 rows MUST remain unknown!
      const ro1 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect((ro1.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok')
        const rows = ro1.prepare("SELECT request_id, account, status FROM actions ORDER BY COALESCE(account, '')").all()
        expect(rows).toEqual([
          { request_id: 'r1', account: null, status: 'unknown' },
          { request_id: 'r1', account: '9999', status: 'unknown' }
        ])
      } finally {
        ro1.close()
      }

      // Replace NULL with explicit '1001' sharing request_id 'r1' with '9999' -> ONLY '1001' updates!
      const rw = new DatabaseSync(dbPath)
      rw.exec("UPDATE actions SET account = '1001' WHERE account IS NULL")
      rw.close()

      const resOwned = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'default', requestId: 'r1', confirmedByUser: true, reason: 'sim owned 1001' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(resOwned.ok).toBe(true)
      expect(resOwned.clearedSqliteActions).toBe(1)
      expect(resOwned.readyToWork).toBe(true)

      const ro2 = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const rows2 = ro2.prepare('SELECT request_id, account, status FROM actions ORDER BY account').all()
        expect(rows2).toEqual([
          { request_id: 'r1', account: '1001', status: 'abandoned_no_retry' },
          { request_id: 'r1', account: '9999', status: 'unknown' }
        ])
      } finally {
        ro2.close()
      }
    } finally {
      host.dispose()
    }
  })

  it('P0-9 (Fix ② — actions-only unresolved row after tx rollback stays blocked in Bridge, send, and request_attachment; recovers after clean settle)', async () => {
    const dir = await makeTempDir('p0-actions-unified-gate-')
    const stateRoot = path.join(dir, 'state')
    const writeCalls: string[][] = []
    const planPath = path.join(dir, 'plan.json')
    await fs.writeFile(planPath, '{}', 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: dir },
      cliExecutor: async ({ args }) => {
        if (args.includes('--execute')) writeCalls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { accountId: 'slot-2', label: '副号' })
      host.coordinator.registerAccountSlot(slot2)
      const ws2 = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')!
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'at', value: 'fake-at-2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'fake-rt-2', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'slot-2'
      )
      await writeZhilianWorkspaceConfig(ws2, '2002', '副号')

      const dbPath = path.join(ws2, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT);
        CREATE TABLE actions (request_id TEXT, account TEXT, budget TEXT, status TEXT, created_at TEXT, updated_at TEXT);
        INSERT INTO actions VALUES ('r1', '2002', 'request-attachment', 'unknown', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        INSERT INTO actions VALUES ('r1', '9999', 'request-attachment', 'unknown', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
        CREATE TRIGGER block_update BEFORE UPDATE ON actions BEGIN SELECT RAISE(ABORT, 'sim_tx_fail'); END;
      `)
      db.close()

      // 1. Trigger causes transaction rollback -> settle_failed & readyToWork=false
      const failClear = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'slot-2', requestId: 'r1', confirmedByUser: true, reason: 'sim rollback' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(failClear.ok).toBe(false)
      expect(failClear.action).toBe('settle_failed')
      expect(failClear.readyToWork).toBe(false)

      // 2. Historical unattributable actions row does NOT lock the whole slot in Bridge or block unrelated writes
      const bridgeBefore = await buildConfiguredAccountsSnapshot({
        configStore: host.configStore,
        coordinator: host.coordinator,
        isPidAlive: () => false
      })
      const slot2ProjBefore = bridgeBefore.zhilian?.find((s) => s.accountId === 'slot-2')
      expect(slot2ProjBefore?.healthStatus).toBe('healthy')
      expect(slot2ProjBefore?.schedulable).toBe(true)

      const raBefore = await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
        platform: 'zhilian',
        account: 'slot-2',
        uid: '880001',
        input: { plan: planPath },
        execute: true
      })
      expect(raBefore.ok).toBe(true)

      const sendBefore = await host.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'zhilian',
        account: 'slot-2',
        uid: '880001',
        message: '您好，请查收岗位信息。',
        execute: true
      })
      expect(sendBefore.ok).toBe(true)
      writeCalls.length = 0

      // 3. Remove synthetic abort trigger -> clean settle updates ONLY 2002, preserves 9999, Bridge healthy, 1 simulated write!
      const rw = new DatabaseSync(dbPath)
      rw.exec('DROP TRIGGER block_update')
      rw.close()

      const okClear = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'slot-2', requestId: 'r1', confirmedByUser: true, reason: 'sim clean settle' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(okClear.ok).toBe(true)
      expect(okClear.clearedSqliteActions).toBe(1)
      expect(okClear.readyToWork).toBe(true)

      const ro = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect(ro.prepare('SELECT account, status FROM actions ORDER BY account').all()).toEqual([
          { account: '2002', status: 'abandoned_no_retry' },
          { account: '9999', status: 'unknown' }
        ])
      } finally {
        ro.close()
      }

      const bridgeAfter = await buildConfiguredAccountsSnapshot({
        configStore: host.configStore,
        coordinator: host.coordinator,
        isPidAlive: () => false
      })
      const slot2ProjAfter = bridgeAfter.zhilian?.find((s) => s.accountId === 'slot-2')
      expect(slot2ProjAfter?.healthStatus).toBe('healthy')
      expect(slot2ProjAfter?.schedulable).toBe(true)

      const raOk = await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
        platform: 'zhilian',
        account: 'slot-2',
        uid: '880000',
        input: { plan: planPath },
        execute: true
      })
      expect(raOk.ok).toBe(true)
      expect(writeCalls).toHaveLength(1)
    } finally {
      host.dispose()
    }
  })

  it('P0-10 (Fix ③ — incomplete identity or earlier/contradictory confirmed JSON cannot clear active unknown; complete subsequent confirmed recovers)', async () => {
    const dir = await makeTempDir('p0-incomplete-confirmed-')
    const stateRoot = path.join(dir, 'state')
    const writeCalls: string[][] = []
    const planPath = path.join(dir, 'plan.json')
    await fs.writeFile(planPath, '{}', 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: dir },
      cliExecutor: async ({ args }) => {
        if (args.includes('--execute')) writeCalls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { accountId: 'slot-2', label: '副号' })
      host.coordinator.registerAccountSlot(slot2)
      const ws2 = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')!
      const sd2 = host.coordinator.getSlotStateDir('zhilian:slot-2')
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'at', value: 'fake-at-2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'fake-rt-2', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'slot-2'
      )
      await writeZhilianWorkspaceConfig(ws2, '2002', '副号')

      const dbPath = path.join(ws2, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      const db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT);
        INSERT INTO action_events VALUES ('2002', 'r1', 'unknown', 'request-attachment', '2026-06-01T10:00:00.000Z', '880000', 'J1');
      `)
      db.close()

      const reqFile = path.join(sd2, 'requests', 'r1.json')
      await fs.mkdir(path.dirname(reqFile), { recursive: true })

      const checkState = async () => {
        const snap = await buildConfiguredAccountsSnapshot({
          configStore: host.configStore,
          coordinator: host.coordinator,
          isPidAlive: () => false
        })
        const s2 = snap.zhilian?.find((s) => s.accountId === 'slot-2')
        const ra = (await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
          platform: 'zhilian',
          account: 'slot-2',
          uid: '880000',
          input: { plan: planPath },
          execute: true
        })) as { ok: boolean; data?: { skipped?: boolean; code?: string } }
        return {
          health: s2?.healthStatus,
          schedulable: s2?.schedulable,
          raOk: ra.ok,
          skipped: ra.data?.skipped === true
        }
      }

      // Case A: Missing accountId / uid / jobNumber -> slot stays healthy, same candidate skipped non-fatally (0 writes)!
      await fs.writeFile(reqFile, JSON.stringify({ requestId: 'r1', action: 'request-attachment', status: 'confirmed' }), 'utf8')
      expect(await checkState()).toEqual({ health: 'healthy', schedulable: true, raOk: true, skipped: true })

      // Case B: Full identity, but finishedAt EARLIER than unknown recorded_at -> same candidate skipped non-fatally (0 writes)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          requestId: 'r1',
          accountId: '2002',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          status: 'confirmed',
          finishedAt: '2026-05-31T23:59:59.000Z'
        }),
        'utf8'
      )
      expect(await checkState()).toEqual({ health: 'healthy', schedulable: true, raOk: true, skipped: true })

      // Case C: Contradictory timestamps (finishedAt < startedAt) -> same candidate skipped non-fatally (0 writes)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          requestId: 'r1',
          accountId: '2002',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          status: 'confirmed',
          startedAt: '2026-06-02T00:00:00.000Z',
          finishedAt: '2026-06-01T10:05:00.000Z'
        }),
        'utf8'
      )
      expect(await checkState()).toEqual({ health: 'healthy', schedulable: true, raOk: true, skipped: true })
      expect(writeCalls).toHaveLength(0)

      // Case D: Complete matching identity + valid subsequent finishedAt -> recovers cleanly (not skipped, 1 CLI call)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          requestId: 'r1',
          accountId: '2002',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          status: 'confirmed',
          startedAt: '2026-06-01T10:00:00.000Z',
          finishedAt: '2026-06-01T10:05:00.000Z'
        }),
        'utf8'
      )
      expect(await checkState()).toEqual({ health: 'healthy', schedulable: true, raOk: true, skipped: false })
      expect(writeCalls).toHaveLength(1)
    } finally {
      host.dispose()
    }
  })

  it('P0-11 (Fix ④ — bound missing DB, fresh PID-less write lock, and fresh on-disk 401 while human_gui are consistent across clear_dead_lock, Bridge, send, and request_attachment)', async () => {
    const dir = await makeTempDir('p0-state-consistency-')
    const stateRoot = path.join(dir, 'state')
    const writeCalls: string[][] = []
    const planPath = path.join(dir, 'plan.json')
    await fs.writeFile(planPath, '{}', 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: dir },
      cliExecutor: async ({ args }) => {
        if (args.includes('--execute')) writeCalls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      const ws = host.coordinator.getSlotWorkspaceDir('zhilian:default')!
      const sd = host.coordinator.getSlotStateDir('zhilian:default')
      await host.coordinator.syncFromBrowserSnapshot('zhilian', {
        url: 'https://rd6.zhaopin.com/app/index',
        userAgent: 'Mozilla/5.0 Chrome/134.0',
        cookies: [
          { name: 'at', value: 'fake-at-1', domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: 'fake-rt-1', domain: '.zhaopin.com', path: '/' }
        ]
      })
      await writeZhilianWorkspaceConfig(ws, '1001', '一致校验号')

      // Case A: Bound workspace missing SQLite DB -> clear_dead_lock (no requestId) MUST NOT return no_dead_lock / readyToWork=true / sqliteIntegrityOk=true!
      const missClear = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'default', confirmedByUser: true, reason: 'missing db check' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(missClear.ok).toBe(false)
      expect(missClear.action).toBe('settle_failed')
      expect(missClear.reasonCode).toBe('SQLITE_LEDGER_MISSING')
      expect(missClear.readyToWork).toBe(false)
      expect(missClear.sqliteIntegrityOk).toBe(false)

      // Create healthy empty DB
      const dbPath = path.join(ws, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      const db = new DatabaseSync(dbPath)
      db.exec('CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT);')
      db.close()

      // Case B: Fresh PID-less write lock -> clear_dead_lock (no requestId) MUST NOT return no_dead_lock / readyToWork=true!
      const lockPath = path.join(sd, 'account.lock')
      await fs.writeFile(lockPath, JSON.stringify({ phase: 'write', action: 'send-message' }), 'utf8')
      const pidlessClear = (await host.toolRegistry.invokeTool(
        'recruit_channel_clear_dead_lock',
        { platform: 'zhilian', account: 'default', confirmedByUser: true, reason: 'pidless lock check' },
        { callerBotHandle: 'zp', sessionId: 'sim', isAutomatedTurn: false }
      )) as Record<string, unknown>
      expect(pidlessClear.ok).toBe(false)
      expect(pidlessClear.action).toBe('settle_failed')
      expect(pidlessClear.reasonCode).toBe('UNVERIFIED_PIDLESS_WRITE_LOCK_PRESENT')
      expect(pidlessClear.readyToWork).toBe(false)
      expect(await fs.access(lockPath).then(() => true, () => false)).toBe(true)
      await fs.unlink(lockPath)

      // Case C: Fresh on-disk 401 stop while coordinator memory is still human_gui -> Bridge logged_out AND request_attachment + send both block with 0 CLI!
      expect(host.coordinator.getStatus('zhilian').state).toBe('human_gui')
      const stopPath = path.join(sd, 'platform-stop.json')
      await fs.writeFile(
        stopPath,
        JSON.stringify({ code: '401', summary: 'session expired', observedAt: new Date().toISOString() }),
        'utf8'
      )
      const bridge401 = await buildConfiguredAccountsSnapshot({
        configStore: host.configStore,
        coordinator: host.coordinator,
        isPidAlive: () => false
      })
      expect(bridge401.zhilian?.[0]?.healthStatus).toBe('logged_out')
      expect(bridge401.zhilian?.[0]?.schedulable).toBe(false)

      const ra401 = await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
        platform: 'zhilian',
        account: 'default',
        uid: '880000',
        input: { plan: planPath },
        execute: true
      })
      expect(ra401.ok).toBe(false)
      expect(ra401.errorCode).toBe('ZHILIAN_SESSION_INVALID')

      const send401 = await host.toolRegistry.invokeTool('recruit_channel_send', {
        platform: 'zhilian',
        account: 'default',
        uid: '880000',
        message: '您好，请查收岗位说明。',
        execute: true
      })
      expect(send401.ok).toBe(false)
      expect(send401.errorCode).toBe('ZHILIAN_SESSION_INVALID')
      expect(writeCalls).toHaveLength(0)
    } finally {
      host.dispose()
    }
  })

  it('P0-12 (Legacy 7-col/8-col action_events without role_key column: recovers sql-json-final-and-unfinished ONLY when peer request JSON uniquely proves roleKey with zero conflicts; still blocks role conflict, missing JSON role, row-level NULL role_key when column exists, and ledger_records role conflict)', async () => {
    const dir = await makeTempDir('p0-legacy-rolekey-schema-')
    const stateRoot = path.join(dir, 'state')
    const writeCalls: string[][] = []
    const planPath = path.join(dir, 'plan.json')
    await fs.writeFile(planPath, '{}', 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      recruitingSkillsPath: path.join(dir, 'dummy-skills'),
      secretStoreOptions: { mode: 'memory' },
      skipMobileBridge: true,
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      commissionOptions: { homeDir: dir },
      cliExecutor: async ({ args }) => {
        if (args.includes('--execute')) writeCalls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })
    try {
      const slot2 = await host.configStore.addChannelAccountSlot('zhilian', { accountId: 'slot-2', label: '副号' })
      host.coordinator.registerAccountSlot(slot2)
      const ws2 = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')!
      const sd2 = host.coordinator.getSlotStateDir('zhilian:slot-2')
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: [
            { name: 'at', value: 'fake-at-2', domain: '.zhaopin.com', path: '/' },
            { name: 'rt', value: 'fake-rt-2', domain: '.zhaopin.com', path: '/' }
          ]
        },
        'slot-2'
      )
      await writeZhilianWorkspaceConfig(ws2, '2002', '副号')

      const dbPath = path.join(ws2, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbPath), { recursive: true })
      const reqFile = path.join(sd2, 'requests', 'r1.json')
      const unfFile = path.join(sd2, 'unfinished-contacts', 'r1.json')
      await fs.mkdir(path.dirname(reqFile), { recursive: true })
      await fs.mkdir(path.dirname(unfFile), { recursive: true })
      await fs.writeFile(
        unfFile,
        JSON.stringify({
          accountId: '2002',
          requestId: 'r1',
          status: 'unknown',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          roleKey: 'A',
          startedAt: '2026-01-01T00:00:00.000Z'
        }),
        'utf8'
      )

      const probe = async () => {
        const snap = await buildConfiguredAccountsSnapshot({
          configStore: host.configStore,
          coordinator: host.coordinator,
          isPidAlive: () => false
        })
        const s2 = snap.zhilian?.find((s) => s.accountId === 'slot-2')
        const before = writeCalls.length
        const ra = await host.toolRegistry.invokeTool('recruit_channel_request_attachment', {
          platform: 'zhilian',
          account: 'slot-2',
          uid: '880000',
          input: { plan: planPath },
          execute: true
        })
        return { health: s2?.healthStatus, schedulable: s2?.schedulable, raOk: ra.ok, writes: writeCalls.length - before }
      }

      // 1. Standard 7-col action_events (NO role_key column) + matching full request JSON with roleKey='A' -> POSITIVE recovers!
      let db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT);
        INSERT INTO action_events VALUES ('2002', 'r1', 'confirmed', 'request-attachment', '2026-01-01T00:05:00.000Z', '880000', 'J1');
      `)
      db.close()
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          accountId: '2002',
          requestId: 'r1',
          status: 'confirmed',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          roleKey: 'A',
          finishedAt: '2026-01-01T00:05:00.000Z'
        }),
        'utf8'
      )
      expect(await probe()).toEqual({ health: 'healthy', schedulable: true, raOk: true, writes: 1 })

      // 2. Negative A: same 7-col DB, but request JSON has CONFLICTING roleKey='B' -> slot stays healthy, same candidate skipped (0 writes)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          accountId: '2002',
          requestId: 'r1',
          status: 'confirmed',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          roleKey: 'B',
          finishedAt: '2026-01-01T00:05:00.000Z'
        }),
        'utf8'
      )
      expect(await probe()).toEqual({ health: 'healthy', schedulable: true, raOk: true, writes: 0 })

      // 3. Negative B: same 7-col DB, but request JSON OMITS roleKey (insufficient attribution) -> same candidate skipped (0 writes)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          accountId: '2002',
          requestId: 'r1',
          status: 'confirmed',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          finishedAt: '2026-01-01T00:05:00.000Z'
        }),
        'utf8'
      )
      expect(await probe()).toEqual({ health: 'healthy', schedulable: true, raOk: true, writes: 0 })

      // 4. Negative C: same 7-col DB + valid request JSON roleKey='A', but `ledger_records` has conflicting role_key='B' -> same candidate skipped (0 writes)!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          accountId: '2002',
          requestId: 'r1',
          status: 'confirmed',
          action: 'request-attachment',
          uid: '880000',
          jobNumber: 'J1',
          roleKey: 'A',
          finishedAt: '2026-01-01T00:05:00.000Z'
        }),
        'utf8'
      )
      db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE ledger_records (account_id TEXT, request_id TEXT, role_key TEXT);
        INSERT INTO ledger_records VALUES ('2002', 'r1', 'B');
      `)
      db.close()
      expect(await probe()).toEqual({ health: 'healthy', schedulable: true, raOk: true, writes: 0 })

      // 5. Negative D: action_events table HAS role_key column, but row value is NULL -> same candidate skipped (0 writes)!
      await fs.unlink(dbPath)
      db = new DatabaseSync(dbPath)
      db.exec(`
        CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT, role_key TEXT);
        INSERT INTO action_events VALUES ('2002', 'r1', 'confirmed', 'request-attachment', '2026-01-01T00:05:00.000Z', '880000', 'J1', NULL);
      `)
      db.close()
      expect(await probe()).toEqual({ health: 'healthy', schedulable: true, raOk: true, writes: 0 })
    } finally {
      host.dispose()
    }
  })

  it('matches bundled 1f996939 request-intents across all 9 item-563 sqlite/native/conflict scenarios with 0 blocked mock writes', async () => {
    const vendor = path.resolve(process.cwd(), 'vendor', 'recruiting-skills')
    const U = (await import(
      pathToFileURL(path.join(vendor, 'packages', 'zhilian', 'scripts', 'request-intents.mjs')).href
    )) as {
      rememberUnfinished: (
        stateDir: string,
        accountId: string,
        ops: Array<Record<string, unknown>>
      ) => Promise<void>
      assertNoPendingContact: (
        plan: Record<string, unknown>,
        stateDir: string,
        contacts?: unknown[],
        root?: string
      ) => void
    }
    const ledgerStoreRaw = await fs.readFile(
      path.join(vendor, 'packages', 'zhilian', 'scripts', 'ledger-store.mjs'),
      'utf8'
    )
    const ddl = ledgerStoreRaw.split('const schema=`')[1]!.split('`;')[0]!

    const writeJson = async (p: string, v: unknown): Promise<void> => {
      await fs.mkdir(path.dirname(p), { recursive: true })
      await fs.writeFile(p, JSON.stringify(v), { mode: 0o600 })
    }

    const scenarios = [
      'wal',
      'flat-positive',
      'flat-noRole',
      'native',
      'native-noId',
      'contact-document',
      'account-conflict',
      'filename-conflict',
      'rollback'
    ] as const

    for (const scenario of scenarios) {
      const dir = await makeTempDir(`db fixture ${scenario} `)
      const accountId = '22002'
      const uid = '195000'
      const jobNumber = 'J2'
      const action = 'send-message'
      const requestId = 'fixture-2'
      const roleKey = 'B'
      const same = { accountId, uid, jobNumber, roleKey, requestId, action }
      const writes: string[] = []
      const host = createRecruitingHostPlugin({
        hrWorkspace: dir,
        platformStateRoot: path.join(dir, 'state'),
        recruitingSkillsPath: vendor,
        nodeBinaryPath: process.execPath,
        skipMobileBridge: true,
        secretStoreOptions: { mode: 'memory' },
        handoverCooldownRangeMs: [0, 0],
        isPidAlive: () => false,
        cliExecutor: async ({ args }) => {
          if (args.includes('--execute')) writes.push(args[1] ?? '')
          return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
        }
      })
      let db: DatabaseSync | null = null
      try {
        const slot = await host.configStore.addChannelAccountSlot('zhilian', {
          accountId: 'slot-2',
          label: 'fixture'
        })
        host.coordinator.registerAccountSlot(slot)
        const ws = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')
        const sd = host.coordinator.getSlotStateDir('zhilian:slot-2')
        await host.coordinator.syncFromBrowserSnapshot(
          'zhilian',
          {
            url: 'https://rd6.zhaopin.com/app/index',
            userAgent: 'Mozilla/5.0 Chrome/134.0',
            cookies: ['at', 'rt'].map((name) => ({
              name,
              value: 'fixture',
              domain: '.zhaopin.com',
              path: '/'
            }))
          },
          'slot-2'
        )
        const dataRel = '招聘档案/zhilian'
        const meta = { accountId, workspaceId: 'sandbox' }
        await writeJson(path.join(ws, '招聘配置/zhilian/当前配置.json'), {
          ...meta,
          account: { expectedUserId: accountId },
          paths: { dataRoot: dataRel }
        })
        const dbfile = path.join(ws, dataRel, 'zhilian-ledger.sqlite')
        await writeJson(path.join(ws, dataRel, '.zhilian-ledger.json'), {
          ...meta,
          version: 1,
          platform: 'zhilian',
          database: 'zhilian-ledger.sqlite'
        })
        const plan = path.join(ws, 'input.json')
        await writeJson(plan, same)
        db = new DatabaseSync(dbfile)
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;${ddl}`)
        db.prepare("INSERT INTO ledger_meta VALUES(1,'zhilian',?,?,?)").run(
          accountId,
          'sandbox',
          '2026-01-01T00:00:00Z'
        )
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        const at = '2026-02-01T05:00:00Z'
        const end = '2026-02-01T05:02:00Z'
        const insertEvent = (st: string) =>
          db!
            .prepare('INSERT INTO action_events VALUES(?,?,?,?,?,?,NULL,?)')
            .run(accountId, requestId, st, uid, jobNumber, action, st === 'unknown' ? at : end)

        let upstreamError = ''
        if (scenario.startsWith('native')) {
          try {
            await U.rememberUnfinished(sd, accountId, [
              scenario === 'native-noId' ? { ...same, requestId: undefined } : same
            ])
          } catch (e) {
            upstreamError = (e as { code?: string }).code ?? String(e)
          }
        } else if (scenario === 'contact-document') {
          const payload = JSON.stringify({ records: [{ ...same, status: 'unknown' }] })
          db.prepare(
            "INSERT INTO ledger_documents(kind,relative_path,revision,payload,payload_hash,updated_at) VALUES('contactLedger','contact.json',1,?,?,?)"
          ).run(payload, createHash('sha256').update(payload).digest('hex'), at)
        } else if (scenario === 'rollback') {
          db.exec(
            "CREATE TABLE actions(request_id TEXT,account TEXT,budget TEXT,status TEXT,created_at TEXT,updated_at TEXT); CREATE TRIGGER abort_write BEFORE UPDATE ON actions BEGIN SELECT RAISE(ABORT,'abort'); END;"
          )
          for (const who of [accountId, '88008']) {
            db.prepare("INSERT INTO actions VALUES(?,?,?,'unknown',?,?)").run(
              requestId,
              who,
              action,
              at,
              at
            )
          }
        } else {
          insertEvent('unknown')
          if (scenario !== 'wal') {
            await writeJson(path.join(sd, 'unfinished-contacts', `${requestId}.json`), {
              ...same,
              status: 'unknown',
              startedAt: at
            })
            insertEvent('confirmed')
            const finalObj: Record<string, unknown> = {
              ...same,
              status: 'confirmed',
              finishedAt: end
            }
            if (scenario === 'flat-noRole') delete finalObj.roleKey
            if (scenario === 'account-conflict') finalObj.account = '88008'
            await writeJson(
              path.join(
                sd,
                'requests',
                scenario === 'filename-conflict' ? 'different.json' : `${requestId}.json`
              ),
              finalObj
            )
          }
        }

        const bridge = new RecruitingMobileBridge({
          configStore: host.configStore,
          talentPoolStore: host.talentPoolStore,
          captureBatchStore: host.captureBatchStore,
          coordinator: host.coordinator,
          jobPromptStore: host.jobPromptStore,
          inboxReconcileStore: host.inboxReconcileStore,
          cliRunner: host.cliRunner
        })
        ;(bridge as unknown as { token: string }).token = 'synthetic'

        const settle = () =>
          host.toolRegistry.invokeTool(
            'recruit_channel_clear_dead_lock',
            {
              platform: 'zhilian',
              account: 'slot-2',
              requestId,
              confirmedByUser: true,
              reason: 'synthetic'
            },
            { callerBotHandle: 'zp', sessionId: 'fixture', isAutomatedTurn: false }
          )

        const inspectCase = async () => {
          let snap: { healthStatus?: string; schedulable?: boolean } | undefined
          await bridge.handleRequest(
            {
              method: 'GET',
              url: '/recruiting-mobile/batches',
              socket: { remoteAddress: '127.0.0.1' },
              headers: { 'x-recruiting-internal-token': 'synthetic' }
            } as unknown as Parameters<RecruitingMobileBridge['handleRequest']>[0],
            {
              writeHead: () => {},
              end: (raw: string) => {
                const parsed = JSON.parse(raw) as {
                  data: {
                    configuredAccounts: {
                      zhilian: Array<{ accountId: string; healthStatus: string; schedulable: boolean }>
                    }
                  }
                }
                snap = parsed.data.configuredAccounts.zhilian.find((a) => a.accountId === 'slot-2')
              }
            } as unknown as Parameters<RecruitingMobileBridge['handleRequest']>[1]
          )
          let gate = 'allow'
          try {
            U.assertNoPendingContact(same, sd, [], ws)
          } catch (e) {
            gate = (e as { code?: string; message?: string }).code ?? (e as Error).message
          }
          writes.length = 0
          for (const op of ['request_attachment', 'send'] as const) {
            await host.toolRegistry.invokeTool(`recruit_channel_${op}`, {
              platform: 'zhilian',
              account: 'slot-2',
              uid,
              input: { plan },
              message: '请确认合成信息',
              execute: true
            })
          }
          const ro = new DatabaseSync(dbfile, { readOnly: true })
          const table = scenario === 'rollback' ? 'actions' : 'action_events'
          const readback = (
            ro.prepare(`SELECT status FROM ${table} ORDER BY rowid`).all() as Array<{
              status: string
            }>
          ).map((r) => r.status)
          const integrity = (
            ro.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
          ).integrity_check
          ro.close()
          return {
            health: snap?.healthStatus,
            sched: snap?.schedulable,
            writes: [...writes],
            gate,
            upstreamError,
            readback,
            integrity
          }
        }

        if (scenario === 'rollback') {
          const sFail = await settle()
          const rFail = await inspectCase()
          expect(rFail.integrity, scenario).toBe('ok')
          expect(rFail.health, scenario).toBe('healthy')
          expect(rFail.sched, scenario).toBe(true)
          expect(rFail.readback, scenario).toEqual(['unknown', 'unknown'])
          expect((sFail as { readyToWork?: boolean }).readyToWork, scenario).toBe(false)

          db.exec('DROP TRIGGER abort_write')
          const sOk = await settle()
          const rOk = await inspectCase()
          expect(rOk.integrity, `${scenario}:settled`).toBe('ok')
          expect(rOk.health, `${scenario}:settled`).toBe('healthy')
          expect(rOk.sched, `${scenario}:settled`).toBe(true)
          expect(rOk.readback, `${scenario}:settled`).toEqual(['abandoned_no_retry', 'unknown'])
          expect((sOk as { readyToWork?: boolean }).readyToWork, `${scenario}:settled`).toBe(true)
        } else if (scenario === 'flat-positive') {
          const r = await inspectCase()
          expect(r.integrity, scenario).toBe('ok')
          expect(r.health, scenario).toBe('healthy')
          expect(r.sched, scenario).toBe(true)
          expect(r.gate, scenario).toBe('allow')
          expect(r.writes, scenario).toEqual(['request-attachment', 'send'])
        } else {
          const clearRes =
            scenario === 'wal' || scenario === 'native' || scenario === 'contact-document'
              ? await settle()
              : undefined
          const r = await inspectCase()
          expect(r.integrity, scenario).toBe('ok')
          expect(r.health, scenario).toBe('healthy')
          expect(r.sched, scenario).toBe(true)
          expect(r.writes, scenario).toEqual([])
          if (scenario !== 'flat-noRole') {
            expect(r.gate, scenario).toBe('CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP')
          }
          if (scenario === 'native-noId') {
            expect(r.upstreamError, scenario).toBe('UNFINISHED_OPERATION_INCOMPLETE')
          }
          if (clearRes) {
            expect(clearRes.ok, scenario).toBe(false)
            expect((clearRes as { readyToWork?: boolean }).readyToWork, scenario).toBe(false)
            expect((clearRes as { reasonCode?: string }).reasonCode, scenario).toBe(
              'READONLY_LEDGER_EVIDENCE_NOT_SETTLABLE_OFFLINE'
            )
          }
        }
      } finally {
        db?.close()
        host.dispose()
      }
    }
  })

  it('enforces hierarchical hold tamper/missing/foreign-account/action-alias/unowned-terminal rules and recovers cleanly after legal unanimous settlement', async () => {
    const vendor = path.resolve(process.cwd(), 'vendor', 'recruiting-skills')
    const U = (await import(
      pathToFileURL(path.join(vendor, 'packages', 'zhilian', 'scripts', 'request-intents.mjs')).href
    )) as {
      rememberUnfinished: (
        stateDir: string,
        accountId: string,
        ops: Array<Record<string, unknown>>
      ) => Promise<void>
      assertNoPendingContact: (
        plan: Record<string, unknown>,
        stateDir: string,
        contacts?: unknown[],
        root?: string
      ) => void
    }
    const ledgerStoreRaw = await fs.readFile(
      path.join(vendor, 'packages', 'zhilian', 'scripts', 'ledger-store.mjs'),
      'utf8'
    )
    const ddl = ledgerStoreRaw.split('const schema=`')[1]!.split('`;')[0]!

    const dir = await makeTempDir('db-layered-edge-')
    const accountId = '22002'
    const foreignAccountId = '99999'
    const uid = '195000'
    const jobNumber = 'J2'
    const action = 'send-message'
    const requestId = 'fixture-edge-1'
    const roleKey = 'B'
    const same = { accountId, uid, jobNumber, roleKey, requestId, action }
    const writes: string[] = []
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      recruitingSkillsPath: vendor,
      nodeBinaryPath: process.execPath,
      skipMobileBridge: true,
      secretStoreOptions: { mode: 'memory' },
      handoverCooldownRangeMs: [0, 0],
      isPidAlive: () => false,
      cliExecutor: async ({ args }) => {
        if (args.includes('--execute')) writes.push(args[1] ?? '')
        return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
      }
    })
    let db: DatabaseSync | null = null
    try {
      const slot = await host.configStore.addChannelAccountSlot('zhilian', {
        accountId: 'slot-2',
        label: 'fixture'
      })
      host.coordinator.registerAccountSlot(slot)
      const ws = host.coordinator.getSlotWorkspaceDir('zhilian:slot-2')
      const sd = host.coordinator.getSlotStateDir('zhilian:slot-2')
      await host.coordinator.syncFromBrowserSnapshot(
        'zhilian',
        {
          url: 'https://rd6.zhaopin.com/app/index',
          userAgent: 'Mozilla/5.0 Chrome/134.0',
          cookies: ['at', 'rt'].map((name) => ({
            name,
            value: 'fixture',
            domain: '.zhaopin.com',
            path: '/'
          }))
        },
        'slot-2'
      )
      const dataRel = '招聘档案/zhilian'
      await fs.mkdir(path.join(ws, '招聘配置/zhilian'), { recursive: true })
      await fs.writeFile(
        path.join(ws, '招聘配置/zhilian/当前配置.json'),
        JSON.stringify({
          accountId,
          workspaceId: 'sandbox',
          account: { expectedUserId: accountId },
          paths: { dataRoot: dataRel }
        }),
        'utf8'
      )
      const dbfile = path.join(ws, dataRel, 'zhilian-ledger.sqlite')
      await fs.mkdir(path.dirname(dbfile), { recursive: true })
      await fs.writeFile(
        path.join(ws, dataRel, '.zhilian-ledger.json'),
        JSON.stringify({
          accountId,
          workspaceId: 'sandbox',
          version: 1,
          platform: 'zhilian',
          database: 'zhilian-ledger.sqlite'
        }),
        'utf8'
      )
      const plan = path.join(ws, 'input.json')
      await fs.writeFile(plan, JSON.stringify(same), 'utf8')
      db = new DatabaseSync(dbfile)
      db.exec(`PRAGMA journal_mode=WAL;${ddl}`)
      db.prepare("INSERT INTO ledger_meta VALUES(1,'zhilian',?,?,?)").run(
        accountId,
        'sandbox',
        '2026-01-01T00:00:00Z'
      )

      const probe = async (targetUid = uid) => {
        const snapshot = await buildConfiguredAccountsSnapshot({
          configStore: host.configStore,
          coordinator: host.coordinator
        })
        const s2 = snapshot.zhilian.find((a) => a.accountId === 'slot-2')
        const before = writes.length
        const sendRes = await host.toolRegistry.invokeTool('recruit_channel_send', {
          platform: 'zhilian',
          account: 'slot-2',
          uid: targetUid,
          input: { plan },
          message: `请确认合成信息-${targetUid}`,
          execute: true
        })
        return {
          health: s2?.healthStatus,
          schedulable: s2?.schedulable,
          sendOk: sendRes.ok,
          sendErr: sendRes.ok ? null : (sendRes as { errorCode?: string; errorMessage?: string }).errorCode ?? JSON.stringify(sendRes),
          writes: writes.length - before
        }
      }

      // 1. Foreign account rememberUnfinished MUST NOT block current account 22002
      await U.rememberUnfinished(sd, foreignAccountId, [
        { ...same, accountId: foreignAccountId, requestId: 'foreign-req-1' }
      ])
      expect(await probe()).toMatchObject({ health: 'healthy', schedulable: true, sendOk: true, writes: 1 })

      // 2. Current account rememberUnfinished writes dual hierarchical files -> protected from JSON mutation & blocks!
      await U.rememberUnfinished(sd, accountId, [same])
      const accHash = createHash('sha256').update(accountId).digest('hex')
      const journalDir = path.join(sd, 'intent-observations', accHash)
      const inputDir = path.join(sd, 'unfinished-contacts', accHash)
      const journalFiles = (await fs.readdir(journalDir)).filter((f) => f.endsWith('.json'))
      expect(journalFiles.length).toBe(1)
      const holdName = journalFiles[0]!
      const journalFile = path.join(journalDir, holdName)
      const inputFile = path.join(inputDir, holdName)
      expect(isDatabaseOrProtectedArtifactPath(journalFile)).toBe(true)
      expect(isDatabaseOrProtectedArtifactPath(inputFile)).toBe(true)
      await expect(assertNotDatabaseOrSidecarOnDisk(journalFile)).rejects.toThrow(
        /DATABASE_ARTIFACT_MUTATION_FORBIDDEN/
      )
      await expect(assertNotDatabaseOrSidecarOnDisk(inputFile)).rejects.toThrow(
        /DATABASE_ARTIFACT_MUTATION_FORBIDDEN/
      )
      expect(await probe()).toMatchObject({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        writes: 0
      })

      // 3. Deleting unfinished-contacts input copy while intent-observations remains STILL skips same candidate (0 writes)!
      await fs.unlink(inputFile)
      expect(await probe()).toMatchObject({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        writes: 0
      })

      // 4. Action alias conflict OR unowned terminal in requests/<reqId>.json STILL skips same candidate (0 writes)!
      const reqFile = path.join(sd, 'requests', `${requestId}.json`)
      await fs.mkdir(path.dirname(reqFile), { recursive: true })
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          ...same,
          operation: 'request-attachment',
          status: 'confirmed',
          finishedAt: '2026-02-01T05:05:00Z'
        }),
        'utf8'
      )
      expect(await probe()).toMatchObject({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        writes: 0
      })
      const unownedReq: Record<string, unknown> = {
        ...same,
        status: 'confirmed',
        finishedAt: '2026-02-01T05:05:00Z'
      }
      delete unownedReq.accountId
      await fs.writeFile(reqFile, JSON.stringify(unownedReq), 'utf8')
      expect(await probe()).toMatchObject({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        writes: 0
      })

      // 5. Legal unanimous terminal settlement (owned requests/<reqId>.json + SQLite confirmed) recovers cleanly!
      await fs.writeFile(
        reqFile,
        JSON.stringify({
          ...same,
          status: 'confirmed',
          finishedAt: '2026-02-01T05:05:00Z'
        }),
        'utf8'
      )
      db.prepare('INSERT INTO action_events VALUES(?,?,?,?,?,?,NULL,?)').run(
        accountId,
        requestId,
        'confirmed',
        uid,
        jobNumber,
        action,
        '2026-02-01T05:05:00Z'
      )
      expect(() => U.assertNoPendingContact(same, sd, [], ws)).not.toThrow()
      expect(await probe('195001')).toEqual({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        sendErr: null,
        writes: 1
      })

      // 6. Tampering digest of BOTH hierarchical copies triggers UNTRUSTED_HOLD and skips same candidate (0 writes)!
      await fs.writeFile(journalFile, JSON.stringify({ ...same, tampered: true }), 'utf8')
      await fs.writeFile(inputFile, JSON.stringify({ ...same, tampered: true }), 'utf8')
      expect(await probe()).toMatchObject({
        health: 'healthy',
        schedulable: true,
        sendOk: true,
        writes: 0
      })
    } finally {
      db?.close()
      host.dispose()
    }
  })
})

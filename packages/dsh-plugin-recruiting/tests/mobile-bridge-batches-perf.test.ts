import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { buildConfiguredAccountsSnapshot } from '../src/host/services/configured-accounts-projector.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import {
  computeBossAccountJournalHash,
  inspectSlotActivePidLocks
} from '../src/host/services/lock-inspector.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from '../src/host/services/zhiyu-feedback-sync-service.js'
import { evaluateCrossPlatformPair } from '../src/shared/dedup-semantics.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Mobile Bridge GET /recruiting-mobile/batches performance & invariants', () => {
  it('stays well under 500ms on synthetic 4-platform large-corpus workspace (thousands of BOSS/Zhilian history files, 1500+ pool entries, 120+ rounds)', async () => {
    const root = await makeTempDir('mobile-batches-perf-4plat-')
    const stateRoot = path.join(root, 'state')
    const configStore = new ConfigStore({
      hrWorkspace: root,
      platformStateRoot: stateRoot
    })
    await configStore.updateConfig({ disabledPlatforms: [] })

    const coordinator = new ChannelSessionCoordinator({
      configStore,
      platformStateRoot: stateRoot,
      isPidAlive: () => false
    })

    // 1. Seed 4-platform state directories with massive historical files mimicking hr-zhupeng-mac & chuangan-neo
    const bossUserId = '113136423'
    const zhilianUserId = '1259139953'
    await writeJson(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
      schemaVersion: 1,
      account: { expectedUserId: bossUserId, label: '测试BOSS' }
    })
    await writeJson(path.join(root, '招聘配置', 'zhilian', '当前配置.json'), {
      schemaVersion: 1,
      accountId: zhilianUserId
    })

    const bossDir = coordinator.getSlotStateDir('boss:default')
    const bossHexDir = path.join(bossDir, computeBossAccountJournalHash(bossUserId))
    await fs.mkdir(bossHexDir, { recursive: true, mode: 0o700 })
    // 1200 historical BOSS .intent.json + .receipt.json pairs (2400 files!)
    const bossWrites: Promise<void>[] = []
    for (let i = 0; i < 1200; i += 1) {
      const reqId = `req-boss-hist-${i}`
      bossWrites.push(
        fs.writeFile(
          path.join(bossHexDir, `${reqId}.intent.json`),
          `{"requestId":"${reqId}","operation":"greet","uid":"${100000 + i}","status":"confirmed"}\n`
        ),
        fs.writeFile(
          path.join(bossHexDir, `${reqId}.receipt.json`),
          `{"requestId":"${reqId}","operation":"greet","outcome":"confirmed","finishedAt":"2026-12-20T00:00:00.000Z"}\n`
        )
      )
      if (bossWrites.length >= 64) {
        await Promise.all(bossWrites.splice(0, bossWrites.length))
      }
    }
    if (bossWrites.length > 0) await Promise.all(bossWrites)

    const zhilianDir = coordinator.getSlotStateDir('zhilian:default')
    const zhilianReqDir = path.join(zhilianDir, 'requests')
    await fs.mkdir(zhilianReqDir, { recursive: true, mode: 0o700 })
    // 1200 historical Zhilian requests/*.json files
    const zlWrites: Promise<void>[] = []
    for (let i = 0; i < 1200; i += 1) {
      const reqId = `req-zl-hist-${i}`
      zlWrites.push(
        fs.writeFile(
          path.join(zhilianReqDir, `${reqId}.json`),
          `{"requestId":"${reqId}","accountId":"${zhilianUserId}","action":"send-message","uid":"zl_${i}","status":"confirmed","finishedAt":"2026-12-20T00:00:00.000Z"}\n`
        )
      )
      if (zlWrites.length >= 64) {
        await Promise.all(zlWrites.splice(0, zlWrites.length))
      }
    }
    if (zlWrites.length > 0) await Promise.all(zlWrites)

    // Create SQLite ledgers for zhilian & liepin
    const zlDbPath = path.join(root, '招聘档案', 'zhilian', 'zhilian-ledger.sqlite')
    await fs.mkdir(path.dirname(zlDbPath), { recursive: true, mode: 0o700 })
    const zlDb = new DatabaseSync(zlDbPath)
    zlDb.exec(`
      CREATE TABLE ledger_meta (id INTEGER PRIMARY KEY, account_id TEXT);
      INSERT INTO ledger_meta (id, account_id) VALUES (1, '${zhilianUserId}');
      CREATE TABLE action_events (account_id TEXT, request_id TEXT, status TEXT, action TEXT, recorded_at TEXT, uid TEXT, job_number TEXT);
      CREATE TABLE ledger_documents (kind TEXT, payload TEXT, updated_at TEXT);
    `)
    const insertEvent = zlDb.prepare(
      `INSERT INTO action_events (account_id, request_id, status, action, recorded_at, uid, job_number) VALUES (?, ?, 'confirmed', 'send-message', '2026-12-20T00:00:00.000Z', ?, 'J1')`
    )
    for (let i = 0; i < 500; i += 1) insertEvent.run(zhilianUserId, `req-zl-hist-${i}`, `zl_${i}`)
    zlDb.close()

    const lpDbPath = path.join(root, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
    await fs.mkdir(path.dirname(lpDbPath), { recursive: true, mode: 0o700 })
    const lpDb = new DatabaseSync(lpDbPath)
    lpDb.exec(`
      CREATE TABLE people (uid TEXT PRIMARY KEY, name TEXT, record TEXT);
      CREATE TABLE candidate_sources (ref TEXT PRIMARY KEY, uid TEXT, source TEXT, record TEXT);
      CREATE TABLE actions (request_id TEXT PRIMARY KEY, input TEXT, budget TEXT, status TEXT, result TEXT, created_at TEXT, updated_at TEXT);
    `)
    lpDb.close()

    // 2. Seed 120 review rounds + 1500 talent pool candidates (including 60 legacy multi-eval entries missing pushedJobHistory)
    const platforms: PlatformId[] = ['boss', 'zhilian', 'liepin', '51job']
    const poolEntries: Record<string, unknown> = {}
    const batches: unknown[] = []
    const sharedPhoneHash = createHash('sha256').update('13800138000').digest('hex')

    for (let i = 0; i < 1500; i += 1) {
      const platform = platforms[i % 4]!
      const uid = platform === 'liepin' ? `user:lp_${i}` : `${platform}_cand_${i}`
      const key = `${platform}:${uid}`
      const dirName = `${platform}__cand_${i}`
      const isLegacyMulti = i < 60
      const isCrossDup = i === 10 || i === 11 // boss + zhilian sharing phoneHash & name
      poolEntries[key] = {
        uid,
        dirName,
        platform,
        name: isCrossDup ? '张伟明' : `候选人${i}`,
        city: '合肥',
        education: '本科',
        experienceYears: '5年',
        currentTitle: '高级工程师',
        company: '示例科技',
        latestDecision: i % 3 === 0 ? 'recommend' : 'review',
        latestScore: 70 + (i % 30),
        latestJobKey: `${platform}:job_${i % 10}`,
        latestJobTitle: `测试工程师_${i % 10}`,
        latestJobTitleSource: 'candidate',
        latestRoundId: `round_${i % 120}`,
        latestSummary: '背景匹配度良好',
        latestEvidence: [],
        latestGaps: [],
        latestDraftReason: '建议推进',
        latestPushState:
          i === 0
            ? {
                status: 'succeeded',
                requestId: 'req-push-0',
                batchId: 'zhiyu-batch-0',
                pushedAt: '2026-12-21T08:00:00.000Z',
                pushedJobTitle: '测试工程师_0'
              }
            : null,
        latestPushStatus: i === 0 ? 'succeeded' : null,
        ...(isLegacyMulti
          ? { evaluationCount: 2 } // intentionally omits evaluatedJobTitles & pushedJobHistory
          : { evaluationCount: 1, evaluatedJobTitles: [`测试工程师_${i % 10}`] }),
        hasOriginalResume: true,
        originalResumeSha256: createHash('sha256').update(`resume-${i}`).digest('hex'),
        originalResumeCharCount: 1200,
        originalResumeArchivedAt: '2026-12-21T00:00:00.000Z',
        attachmentVerified: false,
        attachmentFilename: null,
        attachmentSha256: null,
        attachmentLocalPath: null,
        attachmentSizeBytes: null,
        sourcingChannel: 'recommend',
        greeted: true,
        greetedAt: '2026-12-21T01:00:00.000Z',
        ...(isCrossDup ? { phoneHash: sharedPhoneHash } : {}),
        firstSeenAt: '2026-12-20T00:00:00.000Z',
        lastEvaluatedAt: '2026-12-21T02:00:00.000Z',
        updatedAt: '2026-12-21T02:00:00.000Z'
      }
      if (isLegacyMulti) {
        await writeJson(path.join(root, '.workbench', 'talent-pool', 'candidates', dirName, 'profile.json'), {
          schemaVersion: 1,
          uid,
          platform,
          name: isCrossDup ? '张伟明' : `候选人${i}`,
          ...(isCrossDup ? { phoneHash: sharedPhoneHash } : {}),
          latestDecision: 'recommend',
          latestScore: 85,
          latestJobKey: `${platform}:job_${i % 10}`,
          latestJobTitle: `测试工程师_${i % 10}`,
          latestJobTitleSource: 'candidate',
          latestRoundId: `round_${i % 120}`,
          latestSummary: '匹配',
          latestDraftReason: '推进',
          latestPushState:
            i === 0
              ? {
                  status: 'succeeded',
                  requestId: 'req-push-0',
                  batchId: 'zhiyu-batch-0',
                  pushedAt: '2026-12-21T08:00:00.000Z',
                  pushedJobTitle: '测试工程师_0'
                }
              : null,
          evaluationCount: 2,
          evaluations: [
            {
              roundId: `round_${i % 120}`,
              platform,
              jobKey: `${platform}:job_${i % 10}`,
              jobTitle: `测试工程师_${i % 10}`,
              jobTitleSource: 'candidate',
              decision: 'recommend',
              score: 85,
              summary: '匹配',
              evidence: [],
              gaps: [],
              draftReason: '推进',
              pushState:
                i === 0
                  ? {
                      status: 'succeeded',
                      requestId: 'req-push-0',
                      batchId: 'zhiyu-batch-0',
                      pushedAt: '2026-12-21T08:00:00.000Z',
                      pushedJobTitle: '测试工程师_0'
                    }
                  : { status: 'not_pushed', requestId: null, batchId: null },
              evaluatedAt: '2026-12-21T02:00:00.000Z'
            }
          ],
          hasOriginalResume: true,
          originalResumeSha256: createHash('sha256').update(`resume-${i}`).digest('hex'),
          originalResumeCharCount: 1200,
          originalResumeArchivedAt: '2026-12-21T00:00:00.000Z',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          firstSeenAt: '2026-12-20T00:00:00.000Z',
          lastEvaluatedAt: '2026-12-21T02:00:00.000Z',
          updatedAt: '2026-12-21T02:00:00.000Z'
        })
      }
    }

    await writeJson(path.join(root, '.workbench', 'talent-pool', 'index.json'), {
      schemaVersion: 1,
      syncedAt: '2026-12-21T02:00:00.000Z',
      updatedAt: '2026-12-21T02:00:00.000Z',
      entries: poolEntries
    })

    for (let r = 0; r < 120; r += 1) {
      const platform = platforms[r % 4]!
      const roundId = `round_${r}`
      const uid = platform === 'liepin' ? `user:lp_${r}` : `${platform}_cand_${r}`
      await writeJson(path.join(root, '.workbench', 'rounds', roundId, 'review-candidates.json'), {
        schemaVersion: 1,
        roundId,
        platform,
        jobContext: {
          key: `${platform}:job_${r % 10}`,
          title: `测试工程师_${r % 10}`
        },
        createdAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T02:00:00.000Z',
        candidates: [
          {
            uid,
            name: r === 10 || r === 11 ? '张伟明' : `候选人${r}`,
            decision: 'recommend',
            score: 82,
            summary: '匹配',
            evidence: [{ claim: '符合要求', sourceQuote: '5年经验' }],
            gaps: [],
            draftReason: '推荐',
            attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
            pushState: { status: 'not_pushed', requestId: null, batchId: null },
            jobKey: `${platform}:job_${r % 10}`,
            jobTitle: `测试工程师_${r % 10}`,
            jobTitleSource: 'candidate'
          }
        ]
      })
      batches.push({
        batchId: `batch_${r}`,
        platform,
        jobKey: `${platform}:job_${r % 10}`,
        jobTitle: `测试工程师_${r % 10}`,
        roundId,
        sessionId: null,
        turnId: null,
        source: 'ai_turn',
        createdAt: `2026-12-21T01:${String(r % 60).padStart(2, '0')}:00.000Z`,
        updatedAt: `2026-12-21T02:${String(r % 60).padStart(2, '0')}:00.000Z`,
        members: [
          {
            uid,
            capturedAt: `2026-12-21T02:${String(r % 60).padStart(2, '0')}:00.000Z`,
            roundId,
            jobKey: `${platform}:job_${r % 10}`,
            jobTitle: `测试工程师_${r % 10}`,
            decision: 'recommend',
            score: 82,
            summary: '匹配',
            evidence: [{ claim: '符合要求', sourceQuote: '5年经验' }],
            gaps: [],
            draftReason: '推荐',
            sourcingChannel: 'recommend',
            greeted: true,
            greetedAt: '2026-12-21T01:00:00.000Z',
            hasArchivedOriginalResume: true,
            attachmentVerified: false
          }
        ]
      })
    }

    await writeJson(path.join(root, '.workbench', 'batches', 'index.json'), {
      schemaVersion: 1,
      updatedAt: '2026-12-21T02:00:00.000Z',
      batches
    })

    await writeJson(path.join(root, '.workbench', 'zhiyu-screening-cache.json'), {
      version: 1,
      updatedAt: '2026-12-21T09:00:00.000Z',
      lastSyncAt: '2026-12-21T09:00:00.000Z',
      lastAttemptAt: '2026-12-21T09:00:00.000Z',
      lastError: null,
      batches: {},
      byCandidateKey: {
        'boss@default:boss_cand_0::zhiyu-batch-0': {
          platform: 'boss',
          accountId: 'default',
          candidateUid: 'boss_cand_0',
          batchId: 'zhiyu-batch-0',
          sourceJobTitle: '测试工程师_0',
          sourceJobKey: 'boss:job_0',
          status: 'interview',
          statusLabel: '通过初筛',
          syncedAt: '2026-12-21T09:00:00.000Z',
          latestUpdatedAt: '2026-12-21T09:00:00.000Z'
        }
      }
    })

    const talentPoolStore = new TalentPoolStore({ configStore })
    // Simulate already-bootstrapped process where startup hydration completed once
    await talentPoolStore.ensureHydratedOnce()
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const jobPromptStore = new JobPromptStore({ configStore })
    const zhiyuClient = new ZhiyuClient({
      origin: 'http://127.0.0.1:19999',
      secretStore: new SecretStore({ mode: 'memory' }),
      configStore
    })
    const zhiyuFeedbackSyncService = new ZhiyuFeedbackSyncService({
      configStore,
      talentPoolStore,
      zhiyuClient
    })

    const bridge = new RecruitingMobileBridge({
      configStore,
      coordinator,
      talentPoolStore,
      captureBatchStore,
      jobPromptStore,
      zhiyuClient,
      zhiyuFeedbackSyncService
    })
    const desc = await bridge.start()
    try {
      const fetchBatches = async () => {
        const t0 = performance.now()
        const res = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches`, {
          headers: { 'x-recruiting-internal-token': desc.token }
        })
        const json = (await res.json()) as {
          ok: boolean
          data: {
            batches: Array<{
              platform: string
              candidates: Array<{
                uid: string
                zhiyuScreening?: { status: string }
                crossPlatformDuplicates?: Array<{ uid: string; confidence: string }>
              }>
            }>
            configuredAccounts: Record<string, Array<{ accountId: string }>>
            recommendedJobOptions: Array<{ jobTitle: string }>
          }
        }
        return { status: res.status, json, ms: performance.now() - t0 }
      }

      // Cold request (populates stat-validated caches)
      const cold = await fetchBatches()
      expect(cold.status).toBe(200)
      expect(cold.json.ok).toBe(true)
      expect(Object.keys(cold.json.data.configuredAccounts).sort()).toEqual([
        '51job',
        'boss',
        'liepin',
        'zhilian'
      ])
      expect(cold.json.data.batches.length).toBeGreaterThanOrEqual(120)
      expect(cold.json.data.recommendedJobOptions.length).toBeGreaterThan(0)

      // Verify Zhiyu screening enrichment & O(N) cross-platform duplicate detection remained 100% accurate
      const allCands = cold.json.data.batches.flatMap((b) => b.candidates)
      const cand0 = allCands.find((c) => c.uid === 'boss_cand_0')
      expect(cand0?.zhiyuScreening?.status).toBe('interview')
      const dupBoss = allCands.find((c) => c.uid === 'liepin_cand_10' || c.uid === 'user:lp_10')
      const dup51 = allCands.find((c) => c.uid === '51job_cand_11')
      expect(dupBoss?.crossPlatformDuplicates?.some((d) => d.uid === '51job_cand_11' && d.confidence === 'confirmed')).toBe(true)
      expect(dup51?.crossPlatformDuplicates?.some((d) => d.confidence === 'confirmed')).toBe(true)

      // Warm steady-state request MUST be well under 500ms!
      const warm = await fetchBatches()
      expect(warm.status).toBe(200)
      expect(warm.ms).toBeLessThan(500)

      // 5 concurrent identical GET /batches requests MUST coalesce and all finish well under 500ms!
      const tConc = performance.now()
      const concurrent = await Promise.all([
        fetchBatches(),
        fetchBatches(),
        fetchBatches(),
        fetchBatches(),
        fetchBatches()
      ])
      const concTotalMs = performance.now() - tConc
      for (const r of concurrent) {
        expect(r.status).toBe(200)
        expect(r.json.ok).toBe(true)
      }
      expect(concTotalMs).toBeLessThan(500)
    } finally {
      await bridge.close()
    }
  }, 20_000)

  it('preserves strict live-PID lock blocking, risk-hold blocking, and 401 logged-out detection in buildConfiguredAccountsSnapshot', async () => {
    const root = await makeTempDir('accounts-active-lock-invariants-')
    const stateRoot = path.join(root, 'state')
    const configStore = new ConfigStore({
      hrWorkspace: root,
      platformStateRoot: stateRoot
    })
    await configStore.updateConfig({ disabledPlatforms: [] })
    const coordinator = new ChannelSessionCoordinator({
      configStore,
      platformStateRoot: stateRoot,
      isPidAlive: () => false
    })

    // Seed BOSS live lock inside <64-hex>/account.lock + 500 unrelated historical intent files
    const bossUid = '99887766'
    await writeJson(path.join(root, '招聘配置', 'boss', '当前配置.json'), {
      schemaVersion: 1,
      account: { expectedUserId: bossUid }
    })
    const bossDir = coordinator.getSlotStateDir('boss:default')
    const bossHexDir = path.join(bossDir, computeBossAccountJournalHash(bossUid))
    await writeJson(path.join(bossHexDir, 'account.lock'), {
      pid: 424242,
      operation: 'greet',
      requestId: 'req-live-boss-1',
      phase: 'write'
    })
    await writeJson(path.join(bossHexDir, 'req-live-boss-1.intent.json'), {
      requestId: 'req-live-boss-1',
      operation: 'greet',
      status: 'prepared'
    })
    // Seed Liepin pacing mutex (must NEVER block even if pidAlive=true)
    const lpDir = coordinator.getSlotStateDir('liepin:default')
    await writeJson(path.join(lpDir, 'account-sessions', 'abc.last-request.json.lock'), {
      pid: 424242,
      operation: 'pacing'
    })
    // Seed Zhilian risk stop file
    const zlDir = coordinator.getSlotStateDir('zhilian:default')
    await writeJson(path.join(zlDir, 'platform-stop.json'), {
      code: 'CAPTCHA_REQUIRED',
      summary: '风控验证码暂停'
    })
    // Seed 51job 401 session-expiry stop file
    const j51Dir = coordinator.getSlotStateDir('51job:default')
    await writeJson(path.join(j51Dir, 'platform-stop.json'), {
      code: 401,
      stopCategory: 'session_expired',
      summary: '登录态失效'
    })

    // Live PID = true -> BOSS MUST be write_blocked (active_lock), Liepin pacing lock MUST NOT block,
    // Zhilian MUST be risk_hold, 51job MUST be logged_out.
    const liveInspection = await inspectSlotActivePidLocks(bossDir, {
      platform: 'boss',
      workspaceDir: root,
      isPidAlive: (pid) => pid === 424242
    })
    expect(liveInspection.activePidLocks).toHaveLength(1)
    expect(liveInspection.activePidLocks[0]?.operation).toBe('greet')

    const snapLive = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: (pid) => pid === 424242
    })
    expect(snapLive.boss?.[0]).toMatchObject({
      writeBlocked: true,
      writeBlockKind: 'active_lock',
      healthStatus: 'write_blocked',
      schedulable: false
    })
    expect(snapLive.liepin?.[0]?.writeBlocked).toBe(false)
    expect(snapLive.zhilian?.[0]).toMatchObject({
      riskHold: true,
      writeBlocked: true,
      healthStatus: 'risk_hold',
      schedulable: false
    })
    expect(snapLive['51job']?.[0]).toMatchObject({
      loginState: 'logged_out',
      riskHold: false,
      healthStatus: 'logged_out',
      schedulable: false
    })

    // Dead PID -> BOSS lock is NOT active_lock
    const snapDead = await buildConfiguredAccountsSnapshot({
      configStore,
      coordinator,
      isPidAlive: () => false
    })
    expect(snapDead.boss?.[0]?.writeBlocked).toBe(false)
  })

  it('coalesces concurrent TalentPoolStore.ensureHydratedOnce calls and skips unchanged rounds on incremental Liepin ledger updates', async () => {
    const root = await makeTempDir('talent-pool-hydration-coalesce-')
    const configStore = new ConfigStore({ hrWorkspace: root })
    const lpDbPath = path.join(root, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
    await fs.mkdir(path.dirname(lpDbPath), { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(lpDbPath)
    db.exec(`
      CREATE TABLE people (uid TEXT PRIMARY KEY, name TEXT, record TEXT);
      CREATE TABLE candidate_sources (ref TEXT PRIMARY KEY, uid TEXT, source TEXT, record TEXT);
      CREATE TABLE actions (request_id TEXT PRIMARY KEY, input TEXT, budget TEXT, status TEXT, result TEXT, created_at TEXT, updated_at TEXT);
    `)
    db.close()

    await configStore.writeRound({
      schemaVersion: 1,
      roundId: 'round_once',
      platform: 'boss',
      jobContext: { key: 'boss:j1', title: '测试岗' },
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      candidates: [
        {
          uid: 'b1',
          name: '李四',
          decision: 'recommend',
          score: 88,
          summary: '好',
          evidence: [],
          gaps: [],
          draftReason: '推荐',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    const store = new TalentPoolStore({ configStore })
    let hydrateInvocations = 0
    const origHydrate = store.hydrateFromLiepinLedgerAndRounds.bind(store)
    store.hydrateFromLiepinLedgerAndRounds = async (opts) => {
      hydrateInvocations += 1
      return origHydrate(opts)
    }

    // 6 concurrent callers on cold start MUST coalesce into 1 hydration execution!
    await Promise.all([
      store.ensureHydratedOnce(),
      store.ensureHydratedOnce(),
      store.ensureHydratedOnce(),
      store.ensureHydratedOnce(),
      store.ensureHydratedOnce(),
      store.ensureHydratedOnce()
    ])
    expect(hydrateInvocations).toBe(1)

    // Subsequent calls with unchanged ledger trigger 0 hydrations
    await store.ensureHydratedOnce()
    expect(hydrateInvocations).toBe(1)

    // Simulate Liepin ledger update (mtime/size change) -> incremental re-hydration skips unchanged round!
    const db2 = new DatabaseSync(lpDbPath)
    db2.exec(`INSERT INTO people (uid, name, record) VALUES ('user:new1', '王五', '{}')`)
    db2.close()
    const nextRes = await store.hydrateFromLiepinLedgerAndRounds({ incrementalRounds: true })
    expect(nextRes.roundsScanned).toBe(0)
  })

  it('produces exact parity between O(N) hash-bucket cross-platform duplicate detection and brute-force evaluateCrossPlatformPair', async () => {
    const root = await makeTempDir('cross-platform-parity-')
    const configStore = new ConfigStore({ hrWorkspace: root })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const phoneA = createHash('sha256').update('13900001111').digest('hex')
    const phoneB = createHash('sha256').update('13900002222').digest('hex')
    const emailA = createHash('sha256').update('dup@example.com').digest('hex')

    const rows: Array<{
      platform: PlatformId
      uid: string
      name: string
      phoneHash: string | null
      emailHash: string | null
    }> = [
      { platform: 'boss', uid: 'u1', name: '王小明', phoneHash: phoneA, emailHash: null },
      { platform: 'zhilian', uid: 'u2', name: '王小明', phoneHash: phoneA, emailHash: null },
      { platform: 'liepin', uid: 'u3', name: '王小明', phoneHash: phoneB, emailHash: null }, // conflicting phone -> must NOT match u1/u2
      { platform: '51job', uid: 'u4', name: '张先生', phoneHash: null, emailHash: emailA }, // masked name + email match
      { platform: 'boss', uid: 'u5', name: '张先生', phoneHash: null, emailHash: emailA },
      { platform: 'zhilian', uid: 'u6', name: '李华强', phoneHash: null, emailHash: null }, // name_only match
      { platform: 'liepin', uid: 'u7', name: '李华强', phoneHash: null, emailHash: null }
    ]

    const entries: Record<string, unknown> = {}
    for (const r of rows) {
      entries[`${r.platform}:${r.uid}`] = {
        uid: r.uid,
        dirName: `${r.platform}_${r.uid}`,
        platform: r.platform,
        name: r.name,
        latestDecision: 'recommend',
        latestScore: 80,
        latestJobTitle: '研发',
        latestJobTitleSource: 'candidate',
        latestSummary: 'ok',
        latestEvidence: [],
        latestGaps: [],
        latestDraftReason: 'ok',
        evaluationCount: 1,
        hasOriginalResume: true,
        attachmentVerified: false,
        sourcingChannel: 'recommend',
        greeted: true,
        greetedAt: '2026-12-21T00:00:00.000Z',
        ...(r.phoneHash ? { phoneHash: r.phoneHash } : {}),
        ...(r.emailHash ? { emailHash: r.emailHash } : {}),
        firstSeenAt: '2026-12-21T00:00:00.000Z',
        lastEvaluatedAt: '2026-12-21T00:00:00.000Z',
        updatedAt: '2026-12-21T00:00:00.000Z'
      }
    }
    await writeJson(path.join(root, '.workbench', 'talent-pool', 'index.json'), {
      schemaVersion: 1,
      syncedAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      entries
    })

    const list = await captureBatchStore.listCaptureBatches()
    const gotByUid = new Map<string, string[]>()
    for (const b of list.batches) {
      for (const c of b.candidates) {
        gotByUid.set(
          c.uid,
          (c.crossPlatformDuplicates ?? []).map((m) => `${m.uid}:${m.confidence}`).sort()
        )
      }
    }

    for (const a of rows) {
      const expected = rows
        .filter((b) => b.uid !== a.uid)
        .map((b) => ({ b, res: evaluateCrossPlatformPair(a, b) }))
        .filter((x) => x.res !== null)
        .map((x) => `${x.b.uid}:${x.res!.confidence}`)
        .sort()
      expect(gotByUid.get(a.uid)).toEqual(expected)
    }
  })
})

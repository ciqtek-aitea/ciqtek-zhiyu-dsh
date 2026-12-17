import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { createRecruitingHttpRouter } from '../src/host/http-api.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type {
  BrowserSessionSnapshot,
  CaptureBatchChangeEvent,
  CaptureBatchListResponse,
  ReviewCandidate,
  ReviewRoundFile
} from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-batches-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_LIEPIN_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-batch-1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-batch-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

function makeLiepinResumePayload(
  uidSuffix: string,
  name: string,
  company: string,
  quoteLine: string
): Record<string, unknown> {
  return {
    candidateId: `cid-${uidSuffix}`,
    resumeId: `rid-${uidSuffix}`,
    source: 'liepin-online-resume',
    detail: {
      resumeDetailVo: {
        encodeUsercId: uidSuffix,
        resId: `rid-${uidSuffix}`,
        resName: name,
        resCity: '合肥',
        workYears: '6年',
        curCompany: company,
        curTitle: '高级软件工程师'
      }
    },
    completeness: {
      text: `${name}｜${company}｜${quoteLine}`,
      responseSha256: `sha_${uidSuffix}`
    }
  }
}

function makeCandidateInput(
  uid: string,
  name: string,
  score: number,
  decision: 'recommend' | 'review' | 'reject',
  quote: string,
  summary: string
): ReviewCandidate {
  return {
    uid,
    name,
    decision,
    score,
    summary,
    evidence: [{ claim: '核心研发经验匹配', sourceQuote: quote }],
    gaps: [],
    draftReason: `${name} 初筛评分 ${score}`,
    attachment: {
      kind: 'original_attachment',
      verified: true,
      localPath: null,
      sha256: createHash('sha256').update(uid).digest('hex'),
      filename: `${name}.pdf`
    },
    pushState: { status: 'not_pushed', requestId: null, batchId: null },
    rawResumeText: `${name} ${quote}`
  }
}

describe('CaptureBatchStore & Automatic Per-Turn Multi-Batch History', () => {
  it('merges resume capture + save_review in same turn into 1 batch, and splits separate turns reusing the same roundId into 2 distinct batches', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '测试HR', accountId: 'acc-1' } }),
            stderr: ''
          }
        }
        const inputArgIdx = args.indexOf('--input')
        const rawInput =
          inputArgIdx >= 0
            ? JSON.parse(await fs.readFile(args[inputArgIdx + 1]!, 'utf8'))
            : {}
        const ref = String(rawInput.candidateRef ?? 'u1')
        const payload =
          ref === 'ref-1'
            ? makeLiepinResumePayload('u1', '测试甲', '星河仪器', '主导 C++/Qt 工业控制上位机架构重构')
            : ref === 'ref-2'
              ? makeLiepinResumePayload('u2', '测试乙', '晨光光电', '负责高速图像采集卡 DMA 缓冲与多线程优化')
              : makeLiepinResumePayload('u3', '测试丙', '蓝鲸测控', '独立完成精密运动控制算法与嵌入式联调')
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: payload }),
          stderr: ''
        }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // --- Turn 1: capture u1 + u2, then save_review into shared roundId ---
    captureBatchStore.beginTurn('sess-1', 'turn-001')
    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-1', jobId: 'job-sw', jobTitle: '工业软件工程师' },
      execute: true
    })
    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-2', jobId: 'job-sw', jobTitle: '工业软件工程师' },
      execute: true
    })
    await registry.invokeTool('recruit_round_save_review', {
      roundId: 'shared-round-01',
      platform: 'liepin',
      jobContext: { key: 'job-sw', title: '工业软件工程师' },
      mergeMode: 'merge',
      candidates: [
        makeCandidateInput(
          'user:u1',
          '测试甲',
          82,
          'review',
          '主导 C++/Qt 工业控制上位机架构重构',
          '第1批初筛：基础扎实，待核验实绩'
        ),
        makeCandidateInput(
          'user:u2',
          '测试乙',
          88,
          'recommend',
          '负责高速图像采集卡 DMA 缓冲与多线程优化',
          '第1批初筛：采集卡经验高度匹配'
        )
      ]
    })
    captureBatchStore.endTurn('sess-1')

    // Ensure distinct timestamp ordering for Turn 2
    await new Promise((r) => setTimeout(r, 15))

    // --- Turn 2: AI reuses SAME roundId (`shared-round-01`), captures repeat candidate u1 + new u3 ---
    captureBatchStore.beginTurn('sess-1', 'turn-002')
    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-1', jobId: 'job-sw', jobTitle: '工业软件工程师' },
      execute: true
    })
    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-3', jobId: 'job-sw', jobTitle: '工业软件工程师' },
      execute: true
    })
    await registry.invokeTool('recruit_round_save_review', {
      roundId: 'shared-round-01',
      platform: 'liepin',
      jobContext: { key: 'job-sw', title: '工业软件工程师' },
      mergeMode: 'merge',
      candidates: [
        makeCandidateInput(
          'user:u1',
          '测试甲',
          95,
          'recommend',
          '主导 C++/Qt 工业控制上位机架构重构',
          '第2批复筛：深入核验后强烈推荐'
        ),
        makeCandidateInput(
          'user:u3',
          '测试丙',
          79,
          'review',
          '独立完成精密运动控制算法与嵌入式联调',
          '第2批初筛：运动控制相关，待核学历'
        )
      ]
    })
    captureBatchStore.endTurn('sess-1')

    const res = await captureBatchStore.listCaptureBatches()

    // Expect 2 distinct batches sorted newest-first, with latest_wins deduplication (each person appears once in newest batch!)
    expect(res.batches).toHaveLength(2)
    expect(res.totalUniqueCandidates).toBe(3)
    expect(res.totalBatchEntries).toBe(3)

    const [newest, older] = res.batches
    expect(newest.batchNumber).toBe(2)
    expect(newest.isLatest).toBe(true)
    expect(newest.source).toBe('ai_turn')
    expect(newest.candidateCount).toBe(2)
    expect(newest.candidates.map((c) => c.uid)).toEqual(['user:u1', 'user:u3'])

    expect(older.batchNumber).toBe(1)
    expect(older.isLatest).toBe(false)
    expect(older.source).toBe('ai_turn')
    expect(older.candidateCount).toBe(1)
    expect(older.candidates.map((c) => c.uid)).toEqual(['user:u2'])

    // Verify repeat candidate `user:u1` appears ONLY in newest batch while preserving provenance (`occurrenceCount: 2`, `priorBatchNumbers: [1]`)
    const u1Newest = newest.candidates.find((c) => c.uid === 'user:u1')!
    expect(u1Newest.score).toBe(95)
    expect(u1Newest.decision).toBe('recommend')
    expect(u1Newest.summary).toContain('第2批复筛')
    expect(u1Newest.occurrenceCount).toBe(2)
    expect(u1Newest.occurrenceIndex).toBe(2)
    expect(u1Newest.priorBatchNumbers).toEqual([1])
    expect(u1Newest.hasArchivedOriginalResume).toBe(true)

    // Verify explicit `dedupeMode: 'all_occurrences'` still exposes full historical multi-batch occurrences
    const allOcc = await captureBatchStore.listCaptureBatches({ dedupeMode: 'all_occurrences' })
    expect(allOcc.totalBatchEntries).toBe(4)
    const u1Older = allOcc.batches[1]!.candidates.find((c) => c.uid === 'user:u1')!
    expect(u1Older.score).toBe(82)
    expect(u1Older.decision).toBe('review')
    expect(u1Older.summary).toContain('第1批初筛')
    expect(u1Older.occurrenceCount).toBe(2)
    expect(u1Older.occurrenceIndex).toBe(1)
    expect(u1Older.hasArchivedOriginalResume).toBe(true)

    // Verify atomic file permissions 0o600 on POSIX
    if (process.platform !== 'win32') {
      const stat = await fs.stat(captureBatchStore.getIndexPath())
      expect(stat.mode & 0o777).toBe(0o600)
    }
  })

  it('deterministically backfills legacy candidates with >15min gap splitting and idempotent batchIds', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    // 1. Seed 3 unassigned resume-only candidates (2 within 5min, 1 after 35min gap)
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('leg1', '留痕甲', '测试公司A', '简历内容甲'),
      { platform: 'liepin', archivedAt: '2026-12-07T10:00:00.000Z' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('leg2', '留痕乙', '测试公司B', '简历内容乙'),
      { platform: 'liepin', archivedAt: '2026-12-07T10:05:00.000Z' }
    )
    await talentPoolStore.archiveOriginalResumeFromPayload(
      makeLiepinResumePayload('leg3', '留痕丙', '测试公司C', '简历内容丙'),
      { platform: 'liepin', archivedAt: '2026-12-07T10:40:00.000Z' }
    )

    // 2. Seed a legacy review round (saved directly to configStore without CaptureBatchStore)
    const legacyRound: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'zhilian',
      roundId: 'legacy-zhilian-r1',
      jobContext: { key: 'zl-ai', title: 'AI效率经理' },
      updatedAt: '2026-12-08T09:00:00.000Z',
      candidates: [
        makeCandidateInput('zl-1', '智联甲', 90, 'recommend', '工业Agent落地', '智联候选人甲'),
        makeCandidateInput('zl-2', '智联乙', 76, 'review', 'RAG系统开发', '智联候选人乙')
      ]
    }
    await configStore.writeRound(legacyRound)
    await talentPoolStore.recordRoundEvaluations(legacyRound)

    const firstPass = await captureBatchStore.listCaptureBatches({ includeAllArchived: true })
    const secondPass = await captureBatchStore.listCaptureBatches({ includeAllArchived: true })

    // Expect 3 legacy_inferred batches:
    // #3 (newest): zhilian legacy-zhilian-r1 (2 candidates)
    // #2: liepin unassigned 10:40 bucket (1 candidate: leg3)
    // #1 (oldest): liepin unassigned 10:00-10:05 bucket (2 candidates: leg1, leg2)
    expect(firstPass.batches).toHaveLength(3)
    expect(firstPass.totalUniqueCandidates).toBe(5)
    expect(firstPass.totalBatchEntries).toBe(5)
    expect(firstPass.batches.every((b) => b.source === 'legacy_inferred')).toBe(true)

    expect(firstPass.batches.map((b) => b.batchNumber)).toEqual([3, 2, 1])
    expect(firstPass.batches.map((b) => b.isLatest)).toEqual([true, false, false])
    expect(firstPass.batches[0]!.platform).toBe('zhilian')
    expect(firstPass.batches[0]!.jobTitle).toBe('AI效率经理')
    expect(firstPass.batches[0]!.candidateCount).toBe(2)

    expect(firstPass.batches[1]!.platform).toBe('liepin')
    expect(firstPass.batches[1]!.roundId).toBeNull()
    expect(firstPass.batches[1]!.candidateCount).toBe(1)
    expect(firstPass.batches[1]!.candidates[0]!.score).toBe(0)
    expect(firstPass.batches[1]!.candidates[0]!.evidence).toEqual([])

    expect(firstPass.batches[2]!.platform).toBe('liepin')
    expect(firstPass.batches[2]!.candidateCount).toBe(2)

    // Strict idempotency: identical deterministic batchIds across repeated calls
    expect(secondPass.batches.map((b) => b.batchId)).toEqual(
      firstPass.batches.map((b) => b.batchId)
    )
    expect(secondPass.totalBatchEntries).toBe(firstPass.totalBatchEntries)
  })

  it('shares canonical pushState (including exit-code-4 unknown lock) across all batches and updates targeted batch snapshot on HR PATCH', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir
    })
    const secretStore = new SecretStore({
      mode: 'file0600',
      filePath: path.join(dir, 'secrets.json')
    })
    const zhiyuClient = new ZhiyuClient({ origin: 'https://zhiyu.example.test', secretStore, configStore })

    const router = createRecruitingHttpRouter({
      configStore,
      talentPoolStore,
      captureBatchStore,
      coordinator,
      zhiyuClient
    })

    const roundFile: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-shared-lock',
      jobContext: { key: 'job-lock', title: '精密仪器架构师' },
      updatedAt: '2026-12-08T10:00:00.000Z',
      candidates: [
        makeCandidateInput('cand-x', '共享甲', 92, 'recommend', 'C++ 仪器研发', '最新批次总结')
      ]
    }
    await configStore.writeRound(roundFile)
    await talentPoolStore.recordRoundEvaluations(roundFile)

    // Record Batch #1 (older snapshot) & Batch #2 (newer snapshot) for same candidate `cand-x`
    await captureBatchStore.recordReviewBatch({
      platform: 'liepin',
      roundId: 'round-shared-lock',
      jobKey: 'job-lock',
      jobTitle: '精密仪器架构师',
      capturedAt: '2026-12-07T14:00:00.000Z',
      sessionId: 'sess-a',
      turnId: 'turn-1',
      candidates: [
        makeCandidateInput('cand-x', '共享甲', 80, 'review', 'C++ 仪器研发', '旧批次历史快照')
      ]
    })
    const batch2 = await captureBatchStore.recordReviewBatch({
      platform: 'liepin',
      roundId: 'round-shared-lock',
      jobKey: 'job-lock',
      jobTitle: '精密仪器架构师',
      capturedAt: '2026-12-08T10:00:00.000Z',
      sessionId: 'sess-a',
      turnId: 'turn-2',
      candidates: [
        makeCandidateInput('cand-x', '共享甲', 92, 'recommend', 'C++ 仪器研发', '新批次最新快照')
      ]
    })

    // 1. Exit-code-4 `unknown` push transaction -> MUST lock BOTH Batch #1 and Batch #2!
    await configStore.savePushTransaction({
      requestId: 'req_exit4_shared',
      platform: 'liepin',
      roundId: 'round-shared-lock',
      sourceBatchId: 'sb-1',
      sourceRunId: 'sr-1',
      title: '推送测试',
      account: 'acc-1',
      candidateUids: ['cand-x'],
      reviewerIds: ['rev-1'],
      materialIds: {},
      status: 'unknown',
      batchId: null,
      locked: true,
      createdAt: '2026-12-08T10:05:00.000Z',
      updatedAt: '2026-12-08T10:05:00.000Z',
      reconciledAt: null,
      lastError: '超时退出码 4'
    })

    const httpResp1 = await router.handleRequest({ method: 'GET', path: '/api/recruiting/batches' })
    expect(httpResp1.status).toBe(200)
    const list1 = (httpResp1.body as { ok: true; data: CaptureBatchListResponse }).data
    // Under latest_wins default, cand-x appears once in newest batch (empty superseded batch hidden)
    expect(list1.batches).toHaveLength(1)
    expect(list1.batches[0]!.candidates[0]!.pushState.status).toBe('unknown')
    expect(list1.batches[0]!.candidates[0]!.pushState.requestId).toBe('req_exit4_shared')
    // Under all_occurrences, BOTH historical batches share the unknown lock!
    const allOcc1 = await captureBatchStore.listCaptureBatches({ dedupeMode: 'all_occurrences' })
    expect(allOcc1.batches).toHaveLength(2)
    expect(allOcc1.batches[0]!.candidates[0]!.pushState.status).toBe('unknown')
    expect(allOcc1.batches[1]!.candidates[0]!.pushState.status).toBe('unknown')
    expect(allOcc1.batches[1]!.candidates[0]!.pushState.requestId).toBe('req_exit4_shared')

    // 2. HR edits decision/draftReason on Batch #2 via PATCH -> Batch #2 updates, Batch #1 historical snapshot & unknown lock preserved!
    const patchResp = await router.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-shared-lock/candidates/cand-x',
      body: {
        decision: 'reject',
        draftReason: 'HR 复核暂缓',
        batchId: batch2.batchId
      }
    })
    expect(patchResp.status).toBe(200)

    const httpResp2 = await router.handleRequest({ method: 'GET', path: '/api/recruiting/batches' })
    const list2 = (httpResp2.body as { ok: true; data: CaptureBatchListResponse }).data
    expect(list2.batches[0]!.candidates[0]!.decision).toBe('reject')
    expect(list2.batches[0]!.candidates[0]!.draftReason).toBe('HR 复核暂缓')
    expect(list2.batches[0]!.candidates[0]!.pushState.status).toBe('unknown')
    // Batch #1 historical snapshot unchanged!
    const allOcc2 = await captureBatchStore.listCaptureBatches({ dedupeMode: 'all_occurrences' })
    expect(allOcc2.batches[1]!.candidates[0]!.decision).toBe('review')
    expect(allOcc2.batches[1]!.candidates[0]!.score).toBe(80)
    expect(allOcc2.batches[1]!.candidates[0]!.pushState.status).toBe('unknown')

    // 3. Reconciled to `succeeded` -> BOTH batches immediately reflect `succeeded` + `ZY-BATCH-99`!
    await configStore.savePushTransaction({
      requestId: 'req_exit4_shared',
      platform: 'liepin',
      roundId: 'round-shared-lock',
      sourceBatchId: 'sb-1',
      sourceRunId: 'sr-1',
      title: '推送测试',
      account: 'acc-1',
      candidateUids: ['cand-x'],
      reviewerIds: ['rev-1'],
      materialIds: {},
      status: 'succeeded',
      batchId: 'ZY-BATCH-99',
      locked: false,
      createdAt: '2026-12-08T10:05:00.000Z',
      updatedAt: '2026-12-08T10:08:00.000Z',
      reconciledAt: '2026-12-08T10:08:00.000Z',
      lastError: null
    })

    const httpResp3 = await router.handleRequest({ method: 'GET', path: '/api/recruiting/batches' })
    const list3 = (httpResp3.body as { ok: true; data: CaptureBatchListResponse }).data
    expect(list3.batches[0]!.candidates[0]!.pushState.status).toBe('succeeded')
    expect(list3.batches[0]!.candidates[0]!.pushState.batchId).toBe('ZY-BATCH-99')
    const allOcc3 = await captureBatchStore.listCaptureBatches({ dedupeMode: 'all_occurrences' })
    expect(allOcc3.batches[0]!.candidates[0]!.pushState.status).toBe('succeeded')
    expect(allOcc3.batches[1]!.candidates[0]!.pushState.status).toBe('succeeded')
    expect(allOcc3.batches[1]!.candidates[0]!.pushState.batchId).toBe('ZY-BATCH-99')
  })

  it('wires captureBatchStore into createRecruitingHostPlugin facade cleanly', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({ hrWorkspace: dir })
    try {
      expect(host.captureBatchStore).toBeDefined()
      const res = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/batches'
      })
      expect(res.status).toBe(200)
      const data = (res.body as { ok: true; data: CaptureBatchListResponse }).data
      expect(data).toMatchObject({
        batches: [],
        totalUniqueCandidates: 0,
        totalBatchEntries: 0,
        humanCounts: { suitable: 0, unsuitable: 0, unreviewed: 0 }
      })
      expect(data.configuredAccounts).toBeDefined()
    } finally {
      host.dispose()
    }
  })

  it('never creates running batches for non-sourcing tools, tracks live stage transitions and candidate count growth during sourcing, and cleans up 0-candidate turns on endTurn', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })

    const observedEvents: CaptureBatchChangeEvent[] = []
    const unsubscribe = captureBatchStore.subscribe((ev) => observedEvents.push(ev))

    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { accountName: '测试HR', accountId: 'acc-live' } }),
            stderr: ''
          }
        }
        if (sub === 'jobs') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { items: [{ id: 'job-ai-01', title: 'AI效率经理' }] }
            }),
            stderr: ''
          }
        }
        if (sub === 'quota') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { chatCredits: 10, resumeViewCredits: 50 } }),
            stderr: ''
          }
        }
        if (sub === 'ledger') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { cursors: [] } }),
            stderr: ''
          }
        }
        if (sub === 'recommend' || sub === 'search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { items: [] } }),
            stderr: ''
          }
        }
        if (sub === 'greet') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { greeted: true } }),
            stderr: ''
          }
        }
        if (sub === 'resume') {
          const inputArgIdx = args.indexOf('--input')
          const rawInput =
            inputArgIdx >= 0
              ? JSON.parse(await fs.readFile(args[inputArgIdx + 1]!, 'utf8'))
              : {}
          const ref = String(rawInput.candidateRef ?? 'r1')
          const payload =
            ref === 'ref-a'
              ? makeLiepinResumePayload('live1', '实时甲', '明光科技', '主导多智能体工程落地')
              : makeLiepinResumePayload('live2', '实时乙', '极光智能', '负责企业级知识库检索架构')
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: payload }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner }
    })
    await coordinator.syncFromBrowserSnapshot('liepin', VALID_LIEPIN_SNAPSHOT)

    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    // 1. Non-sourcing turn (`whoami`, `jobs`, `quota`, `cursors`, `job_prompt_get`, `search(schemaOnly:true)`)
    //    MUST NOT create any running batch!
    captureBatchStore.beginTurn('sess-live', 'turn-non-sourcing')
    await registry.invokeTool('recruit_liepin_whoami', {})
    await registry.invokeTool('recruit_liepin_jobs', {})
    await registry.invokeTool('recruit_liepin_quota', {})
    await registry.invokeTool('recruit_liepin_cursors', {})
    await registry.invokeTool('recruit_job_prompt_get', {})
    await registry.invokeTool('recruit_channel_search', {
      platform: 'liepin',
      schemaOnly: true
    })

    const afterNonSourcing = await captureBatchStore.listCaptureBatches()
    expect(afterNonSourcing.batches).toHaveLength(0)
    expect(captureBatchStore.getRunningBatchCount()).toBe(0)
    expect(observedEvents).toHaveLength(0)
    captureBatchStore.endTurn('sess-live')

    // 2. Zero-candidate sourcing turn (`recommend` only, 0 resumes captured) -> visible while running, vanished on endTurn!
    captureBatchStore.beginTurn('sess-live', 'turn-zero-hits')
    await registry.invokeTool('recruit_liepin_recommend', { jobId: 'job-ai-01' })

    const duringZeroHits = await captureBatchStore.listCaptureBatches()
    expect(duringZeroHits.batches).toHaveLength(1)
    expect(duringZeroHits.batches[0]).toMatchObject({
      batchNumber: 1,
      isLatest: true,
      status: 'running',
      activityStage: 'browsing',
      activityLabel: '正在翻阅推荐名单',
      jobTitle: 'AI效率经理',
      candidateCount: 0
    })

    captureBatchStore.endTurn('sess-live')
    const afterZeroHitsEnd = await captureBatchStore.listCaptureBatches()
    expect(afterZeroHitsEnd.batches).toHaveLength(0)
    expect(captureBatchStore.getRunningBatchCount()).toBe(0)

    // 3. Real sourcing turn: recommend -> resume x2 -> save_review -> endTurn
    //    ONE single running batchId throughout, live stage transitions, live count 0 -> 1 -> 2, then completed!
    captureBatchStore.beginTurn('sess-live', 'turn-real-sourcing')
    await registry.invokeTool('recruit_liepin_recommend', { jobId: 'job-ai-01' })
    const snapBrowsing = await captureBatchStore.listCaptureBatches()
    expect(snapBrowsing.batches).toHaveLength(1)
    const liveBatchId = snapBrowsing.batches[0]!.batchId
    expect(snapBrowsing.batches[0]!.status).toBe('running')
    expect(snapBrowsing.batches[0]!.activityStage).toBe('browsing')
    expect(snapBrowsing.batches[0]!.candidateCount).toBe(0)

    // Pillar 1 North-Star: `recruit_liepin_resume` silently archives to TalentPoolStore without polluting
    // foreground batch candidates; calling `recruit_channel_greet(execute: true)` promotes them live (0 -> 1 -> 2)!
    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-a', jobId: 'job-ai-01' },
      execute: true
    })
    const snapSilent1 = await captureBatchStore.listCaptureBatches()
    expect(snapSilent1.batches).toHaveLength(1)
    expect(snapSilent1.batches[0]!.batchId).toBe(liveBatchId)
    expect(snapSilent1.batches[0]!.status).toBe('running')
    expect(snapSilent1.batches[0]!.activityStage).toBe('capturing_resumes')
    expect(snapSilent1.batches[0]!.activityLabel).toBe('正在抓取简历')
    expect(snapSilent1.batches[0]!.candidateCount).toBe(0)

    await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      candidateRef: 'ref-a',
      jobId: 'job-ai-01',
      greetingText: '您好，看到您的多智能体经验很契合，方便聊聊吗？',
      execute: true
    })
    const snapResume1 = await captureBatchStore.listCaptureBatches()
    expect(snapResume1.batches).toHaveLength(1)
    expect(snapResume1.batches[0]!.batchId).toBe(liveBatchId)
    expect(snapResume1.batches[0]!.status).toBe('running')
    expect(snapResume1.batches[0]!.candidateCount).toBe(1)

    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'ref-b', jobId: 'job-ai-01' },
      execute: true
    })
    await registry.invokeTool('recruit_channel_greet', {
      platform: 'liepin',
      candidateRef: 'ref-b',
      jobId: 'job-ai-01',
      greetingText: '您好，看到您的知识库架构经验很契合，方便聊聊吗？',
      execute: true
    })
    const snapResume2 = await captureBatchStore.listCaptureBatches()
    expect(snapResume2.batches).toHaveLength(1)
    expect(snapResume2.batches[0]!.batchId).toBe(liveBatchId)
    expect(snapResume2.batches[0]!.candidateCount).toBe(2)

    await registry.invokeTool('recruit_round_save_review', {
      roundId: 'round-live-01',
      platform: 'liepin',
      jobContext: { key: 'job-ai-01', title: 'AI效率经理' },
      candidates: [
        makeCandidateInput('user:live1', '实时甲', 91, 'recommend', '主导多智能体工程落地', '非常匹配'),
        makeCandidateInput('user:live2', '实时乙', 84, 'review', '负责企业级知识库检索架构', '待核细节')
      ]
    })
    const snapSaving = await captureBatchStore.listCaptureBatches()
    expect(snapSaving.batches).toHaveLength(1)
    expect(snapSaving.batches[0]!.batchId).toBe(liveBatchId)
    expect(snapSaving.batches[0]!.status).toBe('running')
    expect(snapSaving.batches[0]!.activityStage).toBe('saving_review')
    expect(snapSaving.batches[0]!.activityLabel).toBe('正在保存初筛评审')
    expect(snapSaving.batches[0]!.candidateCount).toBe(2)

    captureBatchStore.endTurn('sess-live')
    const snapCompleted = await captureBatchStore.listCaptureBatches()
    expect(snapCompleted.batches).toHaveLength(1)
    expect(snapCompleted.batches[0]!.batchId).toBe(liveBatchId)
    expect(snapCompleted.batches[0]!.status).toBe('completed')
    expect(snapCompleted.batches[0]!.activityStage).toBeNull()
    expect(snapCompleted.batches[0]!.activityLabel).toBeNull()
    expect(snapCompleted.batches[0]!.candidateCount).toBe(2)

    // Verify change listener fired across start, stage transitions, captures, and turn end
    expect(observedEvents.some((e) => e.activityStage === 'browsing')).toBe(true)
    expect(observedEvents.some((e) => e.activityStage === 'capturing_resumes')).toBe(true)
    expect(observedEvents.some((e) => e.activityStage === 'saving_review')).toBe(true)
    expect(observedEvents[observedEvents.length - 1]!.runningCount).toBe(0)

    unsubscribe()
  })
})

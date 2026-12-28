import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { JobPromptStore } from '../src/host/services/job-prompt-store.js'
import { RecruitingMobileBridge } from '../src/host/services/recruiting-mobile-bridge.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import type { ZhiyuClient } from '../src/host/services/zhiyu-client.js'
import { ZhiyuFeedbackSyncService } from '../src/host/services/zhiyu-feedback-sync-service.js'
import type {
  CandidateEvidence,
  CaptureBatchRecord,
  ReviewCandidate,
  ReviewRoundFile,
  TalentPoolIndexEntry
} from '../src/shared/types.js'

const TOTAL_CANDIDATES = 2000
const UNPUSHED_MULTI_EVAL_COUNT = 60
const HISTORY_FILE_COUNT = 300
const ROUND_RECORD_COUNT = 150
const MIN_INDEX_BYTES = 5.5 * 1024 * 1024 // ~6 MB production scale (chuangan Neo baseline: 6.10 MB)

function makeFakeZhiyuClient(): ZhiyuClient {
  return {
    getAuthStatus: vi.fn(async () => ({
      authenticated: false,
      origin: 'https://zhiyu.example.com',
      displayName: null
    })),
    listBatches: vi.fn(async () => []),
    getBatchDetail: vi.fn(async () => null)
  } as unknown as ZhiyuClient
}

function makeRoundCandidate(params: {
  uid: string
  name: string
  platform: 'zhilian' | 'boss'
  jobKey: string
  jobTitle: string
  roundId: string
  pushState?: ReviewCandidate['pushState']
}): ReviewCandidate {
  return {
    uid: params.uid,
    platform: params.platform,
    accountId: 'default',
    accountLabel: '脱敏账号A',
    name: params.name,
    city: '合肥',
    education: '某高校 仪器科学与技术 硕士',
    experienceYears: '5年',
    currentTitle: '研发工程师',
    company: '脱敏科技公司',
    salary: '20k-30k',
    jobKey: params.jobKey,
    jobTitle: params.jobTitle,
    jobTitleSource: 'candidate',
    decision: 'recommend',
    score: 82,
    summary: '具备精密仪器硬件与嵌入式开发经验，与岗位需求高度契合。',
    evidence: [],
    gaps: ['需进一步核实低温弱磁测试背景'],
    draftReason: '核心经历匹配，建议推进复核。',
    sourcingChannel: 'recommend',
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null,
      archivedAt: null
    },
    pushState: params.pushState ?? {
      status: 'not_pushed',
      requestId: null,
      batchId: null
    }
  }
}

async function seedCandidateDiskFiles(
  talentPoolStore: TalentPoolStore,
  params: {
    uid: string
    name: string
    platform: 'zhilian' | 'boss'
    job1: { key: string; title: string; roundId: string; pushedBatchId?: string }
    job2: { key: string; title: string; roundId: string }
    ts1: string
    ts2: string
  }
): Promise<string> {
  const dirName = `${params.platform}_${params.uid.replace(/[^A-Za-z0-9._-]/g, '_')}`
  const candDir = path.join(talentPoolStore.getRootDir(), 'candidates', dirName)
  await fs.mkdir(candDir, { recursive: true })

  const profile = {
    schemaVersion: 1,
    uid: params.uid,
    platform: params.platform,
    accountId: 'default',
    accountLabel: '脱敏账号A',
    candidateRef: params.uid,
    candidateId: null,
    resumeId: null,
    aliases: [],
    name: params.name,
    city: '合肥',
    education: '某高校 硕士',
    experienceYears: '5年',
    currentTitle: '研发工程师',
    company: '脱敏科技公司',
    salary: '20k-30k',
    latestDecision: 'recommend',
    latestScore: 82,
    latestJobKey: params.job2.key,
    latestJobTitle: params.job2.title,
    latestJobTitleSource: 'candidate',
    latestRoundId: params.job2.roundId,
    latestSummary: '具备多轮评估记录的脱敏候选人',
    latestDraftReason: '匹配度较高',
    sourcingChannel: 'recommend',
    latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
    evaluationCount: 2,
    evaluations: [
      {
        roundId: params.job2.roundId,
        platform: params.platform,
        accountId: 'default',
        jobKey: params.job2.key,
        jobTitle: params.job2.title,
        jobTitleSource: 'candidate',
        decision: 'recommend',
        score: 82,
        summary: '二轮评估',
        evidence: [],
        gaps: [],
        draftReason: '二轮推荐',
        pushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluatedAt: params.ts2
      },
      {
        roundId: params.job1.roundId,
        platform: params.platform,
        accountId: 'default',
        jobKey: params.job1.key,
        jobTitle: params.job1.title,
        jobTitleSource: 'candidate',
        decision: 'recommend',
        score: 79,
        summary: '首轮评估',
        evidence: [],
        gaps: [],
        draftReason: '首轮推荐',
        pushState: params.job1.pushedBatchId
          ? {
              status: 'succeeded',
              requestId: `req-${params.uid}`,
              batchId: params.job1.pushedBatchId,
              pushedAt: params.ts1
            }
          : { status: 'not_pushed', requestId: null, batchId: null },
        evaluatedAt: params.ts1
      }
    ],
    hasOriginalResume: true,
    originalResumeSha256: `sha-${params.uid}`,
    originalResumeCharCount: 1200,
    originalResumeArchivedAt: params.ts1,
    onlineResumeExport: null,
    attachment: {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null,
      archivedAt: null
    },
    firstSeenAt: params.ts1,
    lastEvaluatedAt: params.ts2,
    updatedAt: params.ts2
  }

  const originalResume = {
    schemaVersion: 1,
    uid: params.uid,
    platform: params.platform,
    candidateRef: params.uid,
    candidateId: null,
    resumeId: null,
    jobId: params.job2.key,
    requestId: null,
    archivedAt: params.ts1,
    source: 'zhilian_detail_api',
    responseSha256: `sha-${params.uid}`,
    charCount: 1200,
    fullText: `完整在线简历脱敏文本（${params.name}）：${'精密仪器硬件与系统集成项目经历。'.repeat(20)}`,
    sections: [],
    structured: {
      baseInfo: { name: params.name, city: '合肥' },
      jobWants: [],
      workList: [],
      eduList: [],
      projectList: []
    }
  }

  await Promise.all([
    fs.writeFile(path.join(candDir, 'profile.json'), JSON.stringify(profile), 'utf8'),
    fs.writeFile(path.join(candDir, 'original-resume.json'), JSON.stringify(originalResume), 'utf8')
  ])
  return dirName
}

describe('Item #788 Performance Scale Gate (~6 MB index.json, 2,000 candidates, 300 history files, 150 rounds)', () => {
  const tmpDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('meets strict latency (<50ms detail, <500ms batches, <800ms 5x concurrent) and bounded O(1)/O(N) read counts without O(N*M) amplification', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-perf-scale-gate-'))
    tmpDirs.push(rootDir)

    const configStore = new ConfigStore({ hrWorkspace: rootDir })
    await configStore.updateConfig({ disabledPlatforms: [] })
    const setupPool = new TalentPoolStore({ configStore })
    await fs.mkdir(setupPool.getRootDir(), { recursive: true })

    const ts1 = '2026-12-18T06:00:00.000Z'
    const ts2 = '2026-12-22T08:00:00.000Z'
    const richPadding =
      '熟悉精密仪器系统架构、模拟前端低噪声设计、高速ADC采集、FPGA时序约束与自动化测试验证全流程，具有多年量产交付与跨部门协同经验。'.repeat(
        6
      )
    const richEvidence: CandidateEvidence[] = [
      {
        claim: '具备核心板卡量产交付能力',
        sourceQuote: '负责核心采集板卡与低噪声电源模块方案设计与量产导入，指标达成率100%。'
      },
      {
        claim: '熟悉高速数据处理固件与联调工具',
        sourceQuote: '主导多通道高速数据处理固件及上位机联调工具开发，缩短调试周期40%。'
      },
      {
        claim: '具备完整工程可靠性验证经验',
        sourceQuote: '完成EMC/高低温/长期稳定性可靠性验证并输出完整工程归档文档。'
      },
      {
        claim: '具备现场技术支持与问题排查能力',
        sourceQuote: '具备客户端技术支持与方案演示经验，能快速定位复杂现场偶发问题。'
      }
    ]
    const richGaps = [
      '需进一步确认目标行业具体应用工况与到岗时间窗口。',
      '简历未详述部分核心指标量级，建议沟通核实。'
    ]

    const entries: Record<string, TalentPoolIndexEntry> = {}

    // 1. Seed 60 unpushed multi-evaluation candidates (exact Item #604 pathology: evaluationCount=2, no pushedJobHistory)
    const multiEvalWrites: Array<Promise<void>> = []
    for (let i = 0; i < UNPUSHED_MULTI_EVAL_COUNT; i += 1) {
      const uid = i === 0 ? 'perf-hot-target-0' : `unpushed-multi-${i}`
      const name = `多轮候选人${i}`
      const dirName = `zhilian_${uid}`
      entries[`zhilian:${uid}`] = {
        uid,
        dirName,
        platform: 'zhilian',
        accountId: 'default',
        accountLabel: '脱敏账号A',
        candidateRef: uid,
        candidateId: `cid-${i}`,
        resumeId: `rid-${i}`,
        aliases: [`alt-${uid}`, `legacy-${i}`],
        name,
        city: '合肥',
        education: '某重点高校 仪器科学与技术 硕士',
        experienceYears: '4年',
        currentTitle: '高级研发工程师',
        company: '脱敏精密仪器企业',
        salary: '22k-30k/月',
        latestDecision: 'recommend',
        latestScore: 84,
        latestJobKey: 'zhilian:CC-PERF-2',
        latestJobTitle: '系统研发工程师',
        latestJobTitleSource: 'candidate',
        latestRoundId: `round-${(i % ROUND_RECORD_COUNT) + 1}`,
        latestSummary: `${name}：${richPadding}`,
        latestEvidence: richEvidence,
        latestGaps: richGaps,
        latestDraftReason: `综合匹配度高：${richPadding.slice(0, 180)}`,
        sourcingChannel: 'recommend',
        greeted: true,
        greetedAt: ts1,
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluatedJobTitles: ['系统研发工程师', '硬件研发工程师'],
        evaluationCount: 2,
        hasOriginalResume: true,
        originalResumeSha256: `sha-${uid}`,
        originalResumeCharCount: 1200,
        originalResumeArchivedAt: ts1,
        attachmentVerified: false,
        attachmentFilename: null,
        attachmentSha256: null,
        attachmentLocalPath: null,
        attachmentSizeBytes: null,
        attachmentReason: null,
        attachmentArchivedAt: null,
        latestPushStatus: 'not_pushed',
        firstSeenAt: ts1,
        lastEvaluatedAt: ts2,
        updatedAt: ts2
      }
      multiEvalWrites.push(
        seedCandidateDiskFiles(setupPool, {
          uid,
          name,
          platform: 'zhilian',
          job1: { key: 'zhilian:CC-PERF-1', title: '硬件研发工程师', roundId: 'round-1' },
          job2: { key: 'zhilian:CC-PERF-2', title: '系统研发工程师', roundId: 'round-2' },
          ts1,
          ts2
        }).then(() => undefined)
      )
      if (multiEvalWrites.length >= 30) {
        await Promise.all(multiEvalWrites.splice(0, multiEvalWrites.length))
      }
    }
    if (multiEvalWrites.length > 0) await Promise.all(multiEvalWrites)

    // 2. Seed remaining 1,940 candidates in index.json to reach ~6 MB realistic production size
    for (let i = UNPUSHED_MULTI_EVAL_COUNT; i < TOTAL_CANDIDATES; i += 1) {
      const platform: 'zhilian' | 'boss' = i % 2 === 0 ? 'zhilian' : 'boss'
      const uid = `${platform}-cand-${i}`
      const jobIdx = i % 12
      entries[`${platform}:${uid}`] = {
        uid,
        dirName: `${platform}_${uid}`,
        platform,
        accountId: 'default',
        accountLabel: '脱敏账号A',
        candidateRef: uid,
        candidateId: `cid-${i}`,
        resumeId: `rid-${i}`,
        aliases: [`alias-${platform}-${i}`, `num-${100000 + i}`],
        name: `候选人${i}`,
        city: i % 3 === 0 ? '合肥' : i % 3 === 1 ? '苏州' : '南京',
        education: '某高校 电子信息工程 本科',
        experienceYears: `${(i % 8) + 2}年`,
        currentTitle: `工程师-${jobIdx}`,
        company: `脱敏制造科技公司${i % 40}`,
        salary: '18k-28k/月',
        latestDecision: i % 4 === 0 ? 'recommend' : i % 4 === 1 ? 'review' : 'reject',
        latestScore: 60 + (i % 35),
        latestJobKey: `${platform}:JOB-${jobIdx}`,
        latestJobTitle: `核心岗位-${jobIdx}`,
        latestJobTitleSource: 'candidate',
        latestRoundId: `round-${(i % ROUND_RECORD_COUNT) + 1}`,
        latestSummary: `候选人${i}画像摘要：${richPadding}`,
        latestEvidence: richEvidence,
        latestGaps: richGaps,
        latestDraftReason: `评审依据${i}：${richPadding.slice(0, 220)}`,
        sourcingChannel: i % 3 === 0 ? 'search' : 'recommend',
        greeted: true,
        greetedAt: ts1,
        latestPushState: { status: 'not_pushed', requestId: null, batchId: null },
        evaluatedJobTitles: [`核心岗位-${jobIdx}`],
        evaluationCount: 1,
        hasOriginalResume: true,
        originalResumeSha256: `sha-${uid}`,
        originalResumeCharCount: 1024,
        originalResumeArchivedAt: ts1,
        attachmentVerified: false,
        attachmentFilename: null,
        attachmentSha256: null,
        attachmentLocalPath: null,
        attachmentSizeBytes: null,
        attachmentReason: null,
        attachmentArchivedAt: null,
        latestPushStatus: 'not_pushed',
        firstSeenAt: ts1,
        lastEvaluatedAt: ts2,
        updatedAt: ts2
      }
    }

    const indexJsonText = JSON.stringify({
      schemaVersion: 1,
      syncedAt: ts2,
      updatedAt: ts2,
      entries
    })
    await fs.writeFile(setupPool.getIndexFilePath(), indexJsonText, 'utf8')
    const indexStat = await fs.stat(setupPool.getIndexFilePath())
    expect(indexStat.size).toBeGreaterThanOrEqual(MIN_INDEX_BYTES)

    // 3. Seed 150 round records + 150 capture batch records + 300 history files
    const historyDir = path.join(rootDir, '.workbench', 'history-artifacts')
    await fs.mkdir(historyDir, { recursive: true })
    const batchRecords: CaptureBatchRecord[] = []
    const pendingWrites: Array<Promise<void>> = []

    for (let h = 0; h < HISTORY_FILE_COUNT; h += 1) {
      pendingWrites.push(
        fs.writeFile(
          path.join(historyDir, `hist-${h}.json`),
          `{"id":"hist-${h}","status":"confirmed","updatedAt":"${ts2}"}\n`,
          'utf8'
        )
      )
      if (pendingWrites.length >= 64) {
        await Promise.all(pendingWrites.splice(0, pendingWrites.length))
      }
    }

    for (let r = 1; r <= ROUND_RECORD_COUNT; r += 1) {
      const platform: 'zhilian' | 'boss' = r % 2 === 0 ? 'boss' : 'zhilian'
      const roundId = `round-${r}`
      const jobIdx = r % 12
      const jobKey = `${platform}:JOB-${jobIdx}`
      const jobTitle = `核心岗位-${jobIdx}`
      const candUid =
        r <= UNPUSHED_MULTI_EVAL_COUNT
          ? r === 1
            ? 'perf-hot-target-0'
            : `unpushed-multi-${r - 1}`
          : `${platform}-cand-${r + 100}`
      const candPlatform: 'zhilian' | 'boss' = r <= UNPUSHED_MULTI_EVAL_COUNT ? 'zhilian' : platform
      const cand = makeRoundCandidate({
        uid: candUid,
        name: `轮次候选人${r}`,
        platform: candPlatform,
        jobKey,
        jobTitle,
        roundId
      })
      const round: ReviewRoundFile = {
        schemaVersion: 1,
        roundId,
        platform: candPlatform,
        jobContext: { key: jobKey, title: jobTitle, requirements: '本科及以上，相关研发经验' },
        updatedAt: ts2,
        candidates: [cand]
      }
      pendingWrites.push(configStore.writeRound(round).then(() => undefined))
      batchRecords.push({
        batchId: `batch-perf-${r}`,
        platform: candPlatform,
        accountId: 'default',
        accountLabel: '脱敏账号A',
        jobKey,
        jobTitle,
        roundId,
        sessionId: null,
        turnId: null,
        source: 'review_round',
        createdAt: ts1,
        updatedAt: ts2,
        members: [
          {
            uid: cand.uid,
            capturedAt: ts2,
            roundId,
            jobKey,
            jobTitle,
            decision: 'recommend',
            score: 82,
            summary: cand.summary,
            evidence: [],
            gaps: cand.gaps,
            draftReason: cand.draftReason,
            sourcingChannel: 'recommend',
            greeted: true,
            greetedAt: ts1,
            hasArchivedOriginalResume: true,
            attachmentVerified: false,
            accountId: 'default',
            accountLabel: '脱敏账号A'
          }
        ]
      })
      if (pendingWrites.length >= 50) {
        await Promise.all(pendingWrites.splice(0, pendingWrites.length))
      }
    }
    if (pendingWrites.length > 0) await Promise.all(pendingWrites)

    const batchesDir = path.join(rootDir, '.workbench', 'batches')
    await fs.mkdir(batchesDir, { recursive: true })
    await fs.writeFile(
      path.join(batchesDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        nextBatchNumber: ROUND_RECORD_COUNT + 1,
        updatedAt: ts2,
        batches: batchRecords
      }),
      'utf8'
    )

    // 4. Instantiate fresh steady-state runtime services + real RecruitingMobileBridge (matching live DSH host)
    const stateRoot = path.join(rootDir, 'state')
    const runtimeConfig = new ConfigStore({ hrWorkspace: rootDir, platformStateRoot: stateRoot })
    const coordinator = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
      hrWorkspace: rootDir,
      platformStateRoot: stateRoot,
      isPidAlive: () => false
    })
    const runtimePool = new TalentPoolStore({ configStore: runtimeConfig })
    ;(
      runtimePool as unknown as {
        hydratedOnce: boolean
        lastHydratedLedgerSignature: string | null
      }
    ).hydratedOnce = true
    ;(
      runtimePool as unknown as {
        hydratedOnce: boolean
        lastHydratedLedgerSignature: string | null
      }
    ).lastHydratedLedgerSignature = 'missing'

    const runtimeBatchStore = new CaptureBatchStore({
      configStore: runtimeConfig,
      talentPoolStore: runtimePool
    })
    const jobPromptStore = new JobPromptStore({ configStore: runtimeConfig })
    const fakeZhiyuClient = makeFakeZhiyuClient()
    const runtimeSyncSvc = new ZhiyuFeedbackSyncService({
      configStore: runtimeConfig,
      talentPoolStore: runtimePool,
      zhiyuClient: fakeZhiyuClient
    })
    await fs.mkdir(path.dirname(runtimeSyncSvc.getCachePath()), { recursive: true })
    await fs.writeFile(
      runtimeSyncSvc.getCachePath(),
      JSON.stringify({
        version: 1,
        updatedAt: ts2,
        lastSyncAt: ts2,
        lastAttemptAt: ts2,
        lastError: null,
        batches: {},
        byCandidateKey: {}
      }),
      'utf8'
    )

    const bridge = new RecruitingMobileBridge({
      configStore: runtimeConfig,
      coordinator,
      talentPoolStore: runtimePool,
      captureBatchStore: runtimeBatchStore,
      jobPromptStore,
      zhiyuClient: fakeZhiyuClient,
      zhiyuFeedbackSyncService: runtimeSyncSvc
    })
    const desc = await bridge.start()

    try {
      const fetchBatches = async () => {
        const res = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/batches`, {
          headers: { 'x-recruiting-internal-token': desc.token }
        })
        const json = (await res.json()) as {
          ok: boolean
          data: { batches: Array<{ batchId: string }> }
        }
        return { status: res.status, json }
      }

      // Spy fs.readFile to enforce bounded read counts (anti O(N*M) amplification guard)
      const origReadFile = fs.readFile.bind(fs)
      let indexReads = 0
      let profileReads = 0
      let originalResumeReads = 0
      let roundReads = 0

      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath, ...rest) => {
        const p = String(filePath)
        if (p.endsWith(`${path.sep}talent-pool${path.sep}index.json`)) indexReads += 1
        else if (p.endsWith(`${path.sep}profile.json`)) profileReads += 1
        else if (p.endsWith(`${path.sep}original-resume.json`)) originalResumeReads += 1
        else if (p.endsWith(`${path.sep}review-candidates.json`)) roundReads += 1
        return (origReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(
          filePath,
          ...rest
        )
      })

      // Cold warm-up read (populates stat-keyed index/round caches and JIT once)
      const coldHttp = await fetchBatches()
      expect(coldHttp.status).toBe(200)
      expect(coldHttp.json.ok).toBe(true)
      expect(coldHttp.json.data.batches.length).toBeGreaterThanOrEqual(ROUND_RECORD_COUNT)

      const warmUpDetail = await runtimePool.getTalentPoolCandidate(
        'unpushed-multi-1',
        'zhilian',
        'default'
      )
      expect(warmUpDetail?.profile.uid).toBe('unpushed-multi-1')
      await runtimeSyncSvc.enrichTalentPoolDetail(warmUpDetail!)
      // Cold parallel fetchBatches runs listCaptureBatches + listAvailableJobs concurrently before cache warms (<=2 parses)
      expect(indexReads).toBeLessThanOrEqual(2)
      expect(roundReads).toBe(ROUND_RECORD_COUNT)
      expect(originalResumeReads).toBe(1)
      expect(profileReads).toBe(1)

      const indexReadsAfterWarmUp = indexReads
      const roundReadsAfterWarmUp = roundReads

      // Gate A: Warm single-candidate detail read + O(1) enrichment < 50ms
      const detailStart = performance.now()
      const detail = await runtimePool.getTalentPoolCandidate(
        'perf-hot-target-0',
        'zhilian',
        'default'
      )
      expect(detail?.profile.uid).toBe('perf-hot-target-0')
      expect(detail?.originalResume?.fullText).toContain('多轮候选人0')
      const enrichedDetail = await runtimeSyncSvc.enrichTalentPoolDetail(detail!)
      const detailElapsedMs = performance.now() - detailStart
      expect(enrichedDetail.profile.uid).toBe('perf-hot-target-0')
      expect(indexReads).toBe(indexReadsAfterWarmUp) // 0 extra 6MB index.json parses
      expect(detailElapsedMs).toBeLessThan(50)

      // Gate B: Warm batches list + feedback enrichment < 500ms
      const batchesStart = performance.now()
      const warmHttp = await fetchBatches()
      const batchesElapsedMs = performance.now() - batchesStart
      expect(warmHttp.status).toBe(200)
      expect(warmHttp.json.ok).toBe(true)
      expect(warmHttp.json.data.batches.length).toBeGreaterThanOrEqual(ROUND_RECORD_COUNT)
      expect(batchesElapsedMs).toBeLessThan(500)

      // Gate C: 5-way concurrent hot-path reads (coalesced batches + parallel candidate details) < 800ms
      const concurrentStart = performance.now()
      const [concBatches, concDetails] = await Promise.all([
        Promise.all(Array.from({ length: 5 }, () => fetchBatches())),
        Promise.all(
          Array.from({ length: 5 }, async (_, idx) => {
            const d = await runtimePool.getTalentPoolCandidate(
              idx === 0 ? 'perf-hot-target-0' : `unpushed-multi-${idx}`,
              'zhilian',
              'default'
            )
            return d ? await runtimeSyncSvc.enrichTalentPoolDetail(d) : null
          })
        )
      ])
      const concurrentElapsedMs = performance.now() - concurrentStart
      for (const r of concBatches) {
        expect(r.status).toBe(200)
        expect(r.json.ok).toBe(true)
        expect(r.json.data.batches.length).toBeGreaterThanOrEqual(ROUND_RECORD_COUNT)
      }
      for (const d of concDetails) {
        expect(d?.profile.uid).toBeTruthy()
      }
      expect(concurrentElapsedMs).toBeLessThan(800)

      // Gate D: Strict anti-read-amplification assertions across entire warm/concurrent run (0 extra O(N*M) reads)
      expect(indexReads).toBe(indexReadsAfterWarmUp)
      expect(roundReads).toBe(roundReadsAfterWarmUp)
      expect(profileReads).toBeLessThanOrEqual(7) // only the 7 explicitly opened detail pages (1 warm-up + 1 warm + 5 concurrent)
      expect(originalResumeReads).toBeLessThanOrEqual(7)

      // Gate E (Item #810 GE-14): Warm GET /recruiting-mobile/job-prompts < 350ms with 0 extra 6MB index.json parses
      const jpStart = performance.now()
      const jpRes = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/job-prompts`, {
        headers: { 'x-recruiting-internal-token': desc.token }
      })
      const jpJson = (await jpRes.json()) as {
        ok: boolean
        data: { entries: unknown[]; summary: { totalCount: number } }
      }
      const jpElapsedMs = performance.now() - jpStart
      expect(jpRes.status).toBe(200)
      expect(jpJson.ok).toBe(true)
      expect(jpElapsedMs).toBeLessThan(350)
      expect(indexReads).toBe(indexReadsAfterWarmUp)
      expect(roundReads).toBe(roundReadsAfterWarmUp)
    } finally {
      await bridge.close()
    }
  }, 30_000)
})

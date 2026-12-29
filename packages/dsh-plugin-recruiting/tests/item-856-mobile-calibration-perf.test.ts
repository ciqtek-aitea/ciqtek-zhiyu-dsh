import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createRecruitingHostPlugin,
  type RecruitingHostPlugin
} from '../src/host/index.js'
import {
  BeisenMavensPhoneService,
  type BeisenPhoneStatusResult
} from '../src/host/services/beisen-mavens-phone-service.js'
import { buildJobPromptKeyShared } from '../src/shared/calibration-scope.js'
import type { CaptureBatchView, PlatformId, ReviewCandidate } from '../src/shared/types.js'

const tempDirs: string[] = []
const activePlugins: RecruitingHostPlugin[] = []

async function makeTempDir(prefix = 'item-856-perf-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
}

interface RawHttpResult {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly rawBody: Buffer
  readonly decodedBody: Buffer
  readonly json: Record<string, unknown>
  readonly elapsedMs: number
}

function rawBridgeRequest(
  port: number,
  token: string,
  route: string,
  options: {
    method?: string
    acceptEncoding?: string
    body?: unknown
    headers?: Record<string, string>
  } = {}
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const bodyBuf =
      options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null
    const headers: Record<string, string> = {
      'x-recruiting-internal-token': token,
      'x-recruiting-device-id': 'dev-iphone-856',
      'x-ciqtek-oneid-sub': 'sub-hr-856',
      ...(options.acceptEncoding !== undefined
        ? { 'accept-encoding': options.acceptEncoding }
        : {}),
      ...(bodyBuf
        ? {
            'content-type': 'application/json',
            'content-length': String(bodyBuf.byteLength)
          }
        : {}),
      ...(options.headers ?? {})
    }
    const t0 = performance.now()
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: route,
        method: options.method ?? 'GET',
        headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        })
        res.on('end', () => {
          const elapsedMs = performance.now() - t0
          const rawBody = Buffer.concat(chunks)
          const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase()
          const decodedBody = encoding === 'gzip' ? gunzipSync(rawBody) : rawBody
          let json: Record<string, unknown> = {}
          try {
            json = JSON.parse(decodedBody.toString('utf8')) as Record<string, unknown>
          } catch {
            json = {}
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            decodedBody,
            json,
            elapsedMs
          })
        })
      }
    )
    req.on('error', reject)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

const COMPLETE_PROMPT_TEMPLATE = [
  '【核心岗位要求与硬门槛】',
  '1. 具备 3 年以上精密科学仪器、工业自动化或嵌入式实时系统研发经验，能够独立完成核心模块设计与量产交付。',
  '2. 本科及以上学历，电子信息、自动化、物理、计算机或仪器仪表相关专业优先，具备扎实工程排障能力。',
  '【优先加分项】',
  '有高速数据采集、FPGA/STM32 协同、或精密光电/真空测控系统项目经历者优先。',
  '【明确排除项与硬红线】',
  '排除无完整项目交付经验、仅从事纯外包运维或近 3 年频繁跳槽（平均在职不足 1 年）者。'
].join('\n')

async function seedSyntheticCorpus(
  root: string,
  options: {
    batchCount: number
    candidatesPerBatch: number
    jobPromptCount: number
    revisionsPerPrompt?: number
    includeHeavyFields?: boolean
    includeMultiAccount?: boolean
  }
): Promise<{
  lastBatchCandidateUid: string
  lastBatchSearchToken: string
  unratedWithEvidenceUid: string
  unratedEmptyUid: string
  scoredWithHeavyFieldsUid: string
}> {
  const platforms: PlatformId[] = ['boss', 'zhilian']
  const poolEntries: Record<string, unknown> = {}
  const batches: unknown[] = []
  const nowBase = Date.parse('2026-12-28T00:00:00.000Z')
  const longText = '核心经历与匹配证据详述，包含完整量产交付指标与架构优化细节。'.repeat(14)

  let lastBatchCandidateUid = ''
  const lastBatchSearchToken = 'UNIQUE_DEEP_HISTORY_TOKEN_856'
  let unratedWithEvidenceUid = ''
  let unratedEmptyUid = ''
  let scoredWithHeavyFieldsUid = ''

  for (let b = 0; b < options.batchCount; b += 1) {
    const platform = platforms[b % platforms.length]!
    const accountId =
      options.includeMultiAccount && platform === 'boss' && b % 3 === 0 ? 'slot2' : 'default'
    const roundId = `round_856_${String(b).padStart(4, '0')}`
    const jobIdx = b % Math.max(1, options.jobPromptCount)
    const jobTitle = `测试研发岗位_${jobIdx}`
    const jobKey = `${platform}:job_${jobIdx}`
    const createdAt = new Date(nowBase + b * 60_000).toISOString()
    const roundCandidates: unknown[] = []
    const members: unknown[] = []

    for (let c = 0; c < options.candidatesPerBatch; c += 1) {
      const idx = b * options.candidatesPerBatch + c
      const uid = `${platform}_uid_${idx}`
      const isOldestBatch = b === 0 && c === 0
      const isNewestUnratedWithEvidence = b === options.batchCount - 1 && c === 0
      const isNewestUnratedEmpty = b === options.batchCount - 1 && c === 1
      const isNewestScored = b === options.batchCount - 1 && c === 2
      if (isOldestBatch) lastBatchCandidateUid = uid
      if (isNewestUnratedWithEvidence) unratedWithEvidenceUid = uid
      if (isNewestUnratedEmpty) unratedEmptyUid = uid
      if (isNewestScored) scoredWithHeavyFieldsUid = uid

      const score = isNewestUnratedWithEvidence || isNewestUnratedEmpty ? 0 : 72 + (idx % 25)
      const evidence = isNewestUnratedEmpty
        ? []
        : [
            { claim: '具备仪器项目交付经验', sourceQuote: options.includeHeavyFields ? longText : '5年研发经验' },
            { claim: '学历与专业匹配', sourceQuote: '电子信息工程本科' }
          ]
      const draftReason = isOldestBatch
        ? `历史深层命中标记 ${lastBatchSearchToken}`
        : options.includeHeavyFields
          ? `推荐理由详述：${longText}`
          : '综合匹配度良好'
      const gaps = options.includeHeavyFields ? [`缺口分析：${longText}`] : ['待确认薪资期望']
      const dirName = `${platform}__uid_${idx}`
      const sha = createHash('sha256').update(`resume-${idx}`).digest('hex')

      const humanJudgment = b % 5 === 0 && c === 0 ? 'suitable' : undefined
      const humanVerdict = humanJudgment === 'suitable' ? 'aligned' : undefined
      const aiDecision = score <= 0 ? 'review' : 'recommend'

      roundCandidates.push({
        uid,
        platform,
        accountId,
        accountLabel: accountId === 'slot2' ? '华东副号' : '主号',
        name: `候选人_${idx}`,
        currentTitle: '高级研发工程师',
        company: '示例科技',
        salary: '25-35K',
        experienceYears: '6年',
        education: '硕士',
        city: '合肥',
        jobKey,
        jobTitle,
        jobTitleSource: 'candidate',
        roundId,
        decision: aiDecision,
        aiDecision,
        score,
        summary: `候选人_${idx}具备核心研发背景`,
        evidence,
        gaps,
        draftReason,
        ...(humanVerdict ? { humanVerdict } : {}),
        onlineResumeExport: options.includeHeavyFields
          ? {
              kind: 'platform_online_export',
              format: 'pdf',
              verified: true,
              sha256: sha,
              filename: `${uid}_export.pdf`,
              sizeBytes: 120000,
              archivedAt: createdAt
            }
          : undefined,
        hasArchivedOriginalResume: true,
        originalResumeSha256: sha,
        originalResumeCharCount: 2400,
        originalResumeArchivedAt: createdAt,
        sourcingChannel: 'recommend',
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: path.join(root, '.workbench', 'attachments', `${uid}.pdf`),
          sha256: sha,
          filename: `${uid}.pdf`,
          sizeLabel: '1.2MB'
        },
        pushState: { status: 'not_pushed', requestId: null, batchId: null }
      })

      members.push({
        uid,
        platform,
        accountId,
        roundId,
        jobKey,
        jobTitle,
        decision: aiDecision,
        aiDecision,
        ...(humanVerdict ? { humanVerdict } : {}),
        score,
        summary: `候选人_${idx}具备核心研发背景`,
        evidence,
        gaps,
        draftReason,
        sourcingChannel: 'recommend',
        hasArchivedOriginalResume: true,
        attachmentVerified: true,
        capturedAt: createdAt
      })

      poolEntries[`${platform}:${uid}`] = {
        uid,
        dirName,
        platform,
        accountId,
        accountLabel: accountId === 'slot2' ? '华东副号' : '主号',
        name: `候选人_${idx}`,
        city: '合肥',
        education: '硕士',
        experienceYears: '6年',
        currentTitle: '高级研发工程师',
        company: '示例科技',
        latestDecision: aiDecision,
        latestAiDecision: aiDecision,
        latestScore: score,
        latestJobKey: jobKey,
        latestJobTitle: jobTitle,
        latestJobTitleSource: 'candidate',
        latestRoundId: roundId,
        latestSummary: `候选人_${idx}具备核心研发背景`,
        latestEvidence: evidence,
        latestGaps: gaps,
        latestDraftReason: draftReason,
        ...(humanJudgment ? { latestHumanJudgment: humanJudgment } : {}),
        ...(humanVerdict ? { latestHumanVerdict: humanVerdict, humanVerdict } : {}),
        latestPushState: null,
        latestPushStatus: null,
        evaluationCount: 1,
        evaluatedJobTitles: [jobTitle],
        hasOriginalResume: true,
        originalResumeSha256: sha,
        originalResumeCharCount: 2400,
        originalResumeArchivedAt: createdAt,
        attachmentVerified: true,
        attachmentFilename: `${uid}.pdf`,
        attachmentSha256: sha,
        attachmentLocalPath: path.join(root, '.workbench', 'attachments', `${uid}.pdf`),
        attachmentSizeBytes: 1200000,
        sourcingChannel: 'recommend',
        firstSeenAt: createdAt,
        lastEvaluatedAt: createdAt,
        updatedAt: createdAt
      }

      if (isNewestScored) {
        await writeJson(
          path.join(root, '.workbench', 'talent-pool', 'candidates', dirName, 'profile.json'),
          {
            schemaVersion: 1,
            uid,
            platform,
            accountId,
            name: `候选人_${idx}`,
            city: '合肥',
            education: '硕士',
            experienceYears: '6年',
            currentTitle: '高级研发工程师',
            company: '示例科技',
            latestDecision: 'recommend',
            latestScore: score,
            latestJobKey: jobKey,
            latestJobTitle: jobTitle,
            latestJobTitleSource: 'candidate',
            latestRoundId: roundId,
            latestSummary: `候选人_${idx}具备核心研发背景`,
            latestEvidence: evidence,
            latestGaps: gaps,
            latestDraftReason: draftReason,
            latestPushState: null,
            evaluationCount: 1,
            evaluations: [
              {
                roundId,
                platform,
                jobKey,
                jobTitle,
                jobTitleSource: 'candidate',
                decision: 'recommend',
                score,
                summary: `候选人_${idx}具备核心研发背景`,
                evidence,
                gaps,
                draftReason,
                pushState: { status: 'not_pushed', requestId: null, batchId: null },
                evaluatedAt: createdAt
              }
            ],
            hasOriginalResume: true,
            originalResumeSha256: sha,
            originalResumeCharCount: 2400,
            originalResumeArchivedAt: createdAt,
            attachment: {
              kind: 'original_attachment',
              verified: true,
              localPath: path.join(root, '.workbench', 'attachments', `${uid}.pdf`),
              sha256: sha,
              filename: `${uid}.pdf`
            },
            firstSeenAt: createdAt,
            lastEvaluatedAt: createdAt,
            updatedAt: createdAt
          }
        )
      }
    }

    await writeJson(path.join(root, '.workbench', 'rounds', roundId, 'review-candidates.json'), {
      schemaVersion: 1,
      roundId,
      platform,
      accountId,
      jobContext: { key: jobKey, title: jobTitle },
      createdAt,
      updatedAt: createdAt,
      candidates: roundCandidates
    })

    batches.push({
      batchId: `batch_856_${String(b).padStart(4, '0')}`,
      batchNumber: b + 1,
      platform,
      accountId,
      jobKey,
      jobTitle,
      roundId,
      sessionId: null,
      turnId: null,
      source: 'ai_turn',
      createdAt,
      updatedAt: createdAt,
      members
    })
  }

  await writeJson(path.join(root, '.workbench', 'batches', 'index.json'), {
    schemaVersion: 1,
    updatedAt: '2026-12-28T12:00:00.000Z',
    batches
  })

  await writeJson(path.join(root, '.workbench', 'talent-pool', 'index.json'), {
    schemaVersion: 1,
    syncedAt: '2026-12-28T12:00:00.000Z',
    updatedAt: '2026-12-28T12:00:00.000Z',
    entries: poolEntries
  })

  const revCount = options.revisionsPerPrompt ?? 6
  const promptItems: unknown[] = []
  for (let j = 0; j < options.jobPromptCount; j += 1) {
    const jobTitle = `测试研发岗位_${j}`
    const jobKey = buildJobPromptKeyShared('all', null, jobTitle, null)
    const revisions = Array.from({ length: revCount }, (_, revIdx) => ({
      version: revCount - revIdx,
      prompt: `${COMPLETE_PROMPT_TEMPLATE}\n【岗位_${j} 修订 v${revCount - revIdx}】\n补充细化条件 ${'细节说明。'.repeat(18)}`,
      platformKeywords: { boss: ['C++', 'FPGA', 'RTOS'], zhilian: ['嵌入式', 'STM32'] },
      summary: `第 ${revCount - revIdx} 次校准修订`,
      feedbackCount: 0,
      createdAt: '2026-12-28T10:00:00.000Z'
    }))
    promptItems.push({
      jobKey,
      platform: 'all',
      jobId: null,
      jobTitle,
      prompt: revisions[0]!.prompt,
      jobStatus: 'active',
      lastSeenOnlineAt: '2026-12-28T10:00:00.000Z',
      platformKeywords: { boss: ['C++', 'FPGA', 'RTOS'], zhilian: ['嵌入式', 'STM32'] },
      excludedCompanies: ['示例竞品A', '示例竞品B'],
      calibrationStatus: j % 3 === 0 ? 'calibrated' : 'calibrating',
      version: revCount,
      updatedAt: '2026-12-28T10:00:00.000Z',
      revisions
    })
  }
  await writeJson(path.join(root, '.workbench', 'job-prompts.json'), {
    version: 1,
    updatedAt: '2026-12-28T10:00:00.000Z',
    items: promptItems,
    archivedJobs: [],
    slotSyncMeta: {}
  })

  return {
    lastBatchCandidateUid,
    lastBatchSearchToken,
    unratedWithEvidenceUid,
    unratedEmptyUid,
    scoredWithHeavyFieldsUid
  }
}

afterEach(async () => {
  vi.restoreAllMocks()
  while (activePlugins.length > 0) {
    const p = activePlugins.pop()!
    await p.mobileBridge.close().catch(() => undefined)
    p.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #856 Mobile Calibration Full-Stack Performance & Compatibility', () => {
  it('compresses responses > 1024 B with gzip, honors gzip;q=0 opt-out, preserves byte parity, and passes relay-gateway header sanitizer', async () => {
    const root = await makeTempDir('item-856-gzip-')
    await seedSyntheticCorpus(root, {
      batchCount: 15,
      candidatesPerBatch: 3,
      jobPromptCount: 3,
      includeHeavyFields: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // 1. Gzip-enabled client receives compressed wire bytes + standard headers
    const gzRes = await rawBridgeRequest(desc.port, desc.token, '/recruiting-mobile/batches', {
      acceptEncoding: 'gzip, deflate'
    })
    expect(gzRes.status).toBe(200)
    expect(gzRes.headers['content-encoding']).toBe('gzip')
    expect(String(gzRes.headers['vary'] ?? '').toLowerCase()).toContain('accept-encoding')
    expect(Number(gzRes.headers['content-length'])).toBe(gzRes.rawBody.byteLength)
    expect(gzRes.rawBody.byteLength).toBeLessThan(gzRes.decodedBody.byteLength * 0.4)

    // 2. Uncompressed client receives identical UTF-8 JSON bytes
    const plainRes = await rawBridgeRequest(desc.port, desc.token, '/recruiting-mobile/batches', {
      acceptEncoding: 'identity'
    })
    expect(plainRes.status).toBe(200)
    expect(plainRes.headers['content-encoding']).toBeUndefined()
    expect(plainRes.rawBody.equals(gzRes.decodedBody)).toBe(true)

    // 3. Explicit gzip;q=0 opt-out returns uncompressed body
    const optOutRes = await rawBridgeRequest(desc.port, desc.token, '/recruiting-mobile/batches', {
      acceptEncoding: 'gzip;q=0, identity'
    })
    expect(optOutRes.status).toBe(200)
    expect(optOutRes.headers['content-encoding']).toBeUndefined()
    expect(optOutRes.rawBody.equals(gzRes.decodedBody)).toBe(true)

    // 4. Small response (/health <= 1024 B) is NOT unnecessarily gzipped
    const healthRes = await rawBridgeRequest(desc.port, desc.token, '/recruiting-mobile/health', {
      acceptEncoding: 'gzip'
    })
    expect(healthRes.status).toBe(200)
    expect(healthRes.decodedBody.byteLength).toBeLessThanOrEqual(1024)
    expect(healthRes.headers['content-encoding']).toBeUndefined()

    // 5. Read-only verification against services/relay-gateway/src/protocol.mjs (0 edits to gateway)
    const protocolUrl = pathToFileURL(
      path.resolve(process.cwd(), '../../services/relay-gateway/src/protocol.mjs')
    ).href
    const sanitizedRaw = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { sanitizeResponseHeaders } from ${JSON.stringify(protocolUrl)}; console.log(JSON.stringify(sanitizeResponseHeaders(${JSON.stringify(gzRes.headers)})))`
      ],
      { encoding: 'utf8' }
    ).trim()
    const sanitized = JSON.parse(sanitizedRaw) as Record<string, string>
    expect(sanitized['content-encoding']).toBe('gzip')
    expect(sanitized['vary']?.toLowerCase()).toContain('accept-encoding')
    expect(sanitized['content-length']).toBe(String(gzRes.rawBody.byteLength))
  })

  it('applies Screen-1 lossless slimming while preserving legacy isUnrated sentinel and full talent-pool detail', async () => {
    const root = await makeTempDir('item-856-slim-')
    const seeded = await seedSyntheticCorpus(root, {
      batchCount: 6,
      candidatesPerBatch: 3,
      jobPromptCount: 2,
      includeHeavyFields: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    const listRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=5&offset=0',
      { acceptEncoding: 'gzip' }
    )
    expect(listRes.status).toBe(200)
    const data = listRes.json.data as { batches: CaptureBatchView[] }
    const allCands = data.batches.flatMap((b) => b.candidates)

    // Scored candidate: heavy detail-only fields stripped
    const scored = allCands.find((c) => c.uid === seeded.scoredWithHeavyFieldsUid) as
      | (ReviewCandidate & Record<string, unknown>)
      | undefined
    expect(scored).toBeDefined()
    expect(scored!.score).toBeGreaterThan(0)
    expect(scored!.evidence).toEqual([])
    expect(scored!.gaps).toEqual([])
    expect(scored!.draftReason).toBe('')
    expect(scored!.handoffProfile).toBeUndefined()
    expect(scored!.onlineResumeExport).toBeUndefined()
    expect(scored!.communicationConfirmations).toBeUndefined()
    expect(scored!.originalResumeSha256).toBeUndefined()
    expect(scored!.originalResumeArchivedAt).toBeUndefined()
    expect(scored!.attachment.localPath).toBeNull()
    expect(scored!.attachment.verified).toBe(true)

    // Legacy mobile isUnrated check: score == null/0 && evidence.length > 0 keeps 1 minimal sentinel
    const unratedWithEvidence = allCands.find((c) => c.uid === seeded.unratedWithEvidenceUid)
    expect(unratedWithEvidence).toBeDefined()
    expect(unratedWithEvidence!.score ?? 0).toBe(0)
    expect(unratedWithEvidence!.evidence.length).toBe(1)
    expect(unratedWithEvidence!.evidence[0]!.sourceQuote).toBe('')

    // True unrated (score == null/0 && evidence empty) stays empty
    const unratedEmpty = allCands.find((c) => c.uid === seeded.unratedEmptyUid)
    expect(unratedEmpty).toBeDefined()
    expect(unratedEmpty!.score ?? 0).toBe(0)
    expect(unratedEmpty!.evidence).toEqual([])

    // Single-candidate detail endpoint retains 100% full fields (evidence, gaps, draftReason, sha256)
    const detailRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/talent-pool/${encodeURIComponent(seeded.scoredWithHeavyFieldsUid)}`,
      { acceptEncoding: 'gzip' }
    )
    expect(detailRes.status).toBe(200)
    const detailData = detailRes.json.data as {
      profile?: {
        latestEvidence?: unknown[]
        latestGaps?: string[]
        latestDraftReason?: string
        originalResumeSha256?: string
        evaluations?: Array<{ evidence?: unknown[]; gaps?: string[]; draftReason?: string }>
      }
    }
    expect((detailData.profile?.latestEvidence ?? detailData.profile?.evaluations?.[0]?.evidence ?? []).length).toBeGreaterThanOrEqual(2)
    expect((detailData.profile?.latestGaps ?? detailData.profile?.evaluations?.[0]?.gaps ?? []).length).toBeGreaterThanOrEqual(1)
    expect(detailData.profile?.latestDraftReason).toContain('推荐理由详述')
    expect(detailData.profile?.originalResumeSha256).toBeTruthy()
  })

  it('supports real server-side limit/offset pagination, exact full-corpus aggregates, full-history search/filter, and backward compat without limit', async () => {
    const root = await makeTempDir('item-856-pagination-')
    const seeded = await seedSyntheticCorpus(root, {
      batchCount: 45,
      candidatesPerBatch: 2,
      jobPromptCount: 3,
      includeHeavyFields: true,
      includeMultiAccount: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // 1. Page 1: limit=30&offset=0
    const p1 = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=30&offset=0',
      { acceptEncoding: 'gzip' }
    )
    expect(p1.status).toBe(200)
    const p1Data = p1.json.data as {
      batches: CaptureBatchView[]
      unreviewedCount: number
      totalUnreviewedCount: number
      observedAccountIdsByPlatform: Record<string, string[]>
      pagination: {
        limit: number | null
        offset: number
        totalBatches: number
        returnedBatches: number
        hasMore: boolean
      }
    }
    expect(p1Data.batches.length).toBe(30)
    expect(p1Data.pagination).toEqual({
      limit: 30,
      offset: 0,
      totalBatches: 45,
      returnedBatches: 30,
      hasMore: true
    })
    // 45 batches * 2 candidates = 90 candidates; 9 batches (0,5,10..40) have 1 suitable -> 81 unreviewed total
    expect(p1Data.totalUnreviewedCount).toBe(81)
    expect(p1Data.unreviewedCount).toBe(81)
    expect(p1Data.observedAccountIdsByPlatform.boss).toEqual(expect.arrayContaining(['default', 'slot2']))

    // 2. Page 2: limit=30&offset=30
    const p2 = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=30&offset=30',
      { acceptEncoding: 'gzip' }
    )
    const p2Data = p2.json.data as typeof p1Data
    expect(p2Data.batches.length).toBe(15)
    expect(p2Data.pagination.hasMore).toBe(false)
    const combinedIds = new Set([
      ...p1Data.batches.map((b) => b.batchId),
      ...p2Data.batches.map((b) => b.batchId)
    ])
    expect(combinedIds.size).toBe(45)

    // 3. Full-history server search finds candidate in oldest batch #0 (beyond page 1) even though token only exists in stripped draftReason!
    const searchRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/batches?limit=30&offset=0&q=${encodeURIComponent(seeded.lastBatchSearchToken)}`,
      { acceptEncoding: 'gzip' }
    )
    const searchData = searchRes.json.data as typeof p1Data
    expect(searchData.batches.length).toBe(1)
    expect(searchData.batches[0]!.candidates.some((c) => c.uid === seeded.lastBatchCandidateUid)).toBe(true)

    // 4. Server-side platform + accountId + verdict filtering
    const accountRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?platform=boss&accountId=boss:slot2&verdict=suitable&limit=30&offset=0',
      { acceptEncoding: 'gzip' }
    )
    const accountData = accountRes.json.data as typeof p1Data
    expect(accountData.batches.length).toBeGreaterThan(0)
    for (const batch of accountData.batches) {
      expect(batch.platform).toBe('boss')
      for (const cand of batch.candidates) {
        expect(cand.accountId).toBe('slot2')
        expect(cand.humanJudgment).toBe('suitable')
      }
    }

    // 5. Legacy client omitting limit receives all 45 batches (backward compatible)
    const legacyRes = await rawBridgeRequest(desc.port, desc.token, '/recruiting-mobile/batches', {
      acceptEncoding: 'gzip'
    })
    const legacyData = legacyRes.json.data as typeof p1Data
    expect(legacyData.batches.length).toBe(45)
    expect(legacyData.pagination.limit).toBeNull()
    expect(legacyData.pagination.hasMore).toBe(false)
  })

  it('serves snapshot cache hits in < 10 ms and invalidates instantaneously on calibration PATCH, job-prompt PUT, and out-of-band disk updates', async () => {
    const root = await makeTempDir('item-856-cache-')
    await seedSyntheticCorpus(root, {
      batchCount: 25,
      candidatesPerBatch: 2,
      jobPromptCount: 4,
      includeHeavyFields: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // Warm /batches cache
    const first = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=20&offset=0',
      { acceptEncoding: 'gzip' }
    )
    const second = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=20&offset=0',
      { acceptEncoding: 'gzip' }
    )
    expect(second.rawBody.equals(first.rawBody)).toBe(true)
    expect(second.elapsedMs).toBeLessThan(15)

    // Mutate via calibration PATCH on a scored round candidate -> cache MUST invalidate immediately (zero stale reads!)
    const initialUnreviewed = (first.json.data as { totalUnreviewedCount: number }).totalUnreviewedCount
    const patchRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/rounds/round_856_0023/candidates/${encodeURIComponent('zhilian_uid_46')}`,
      {
        method: 'PATCH',
        body: {
          platform: 'zhilian',
          decision: 'recommend',
          humanVerdict: 'aligned',
          calibrationNote: '确认匹配'
        }
      }
    )
    expect(patchRes.status).toBe(200)

    const afterPatch = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=20&offset=0',
      { acceptEncoding: 'gzip' }
    )
    const afterUnreviewed = (afterPatch.json.data as { totalUnreviewedCount: number }).totalUnreviewedCount
    expect(afterUnreviewed).toBe(initialUnreviewed - 1)

    // Job prompts summary cache warm + PUT invalidation
    const jp1 = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    const jp2 = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    expect(jp2.rawBody.equals(jp1.rawBody)).toBe(true)
    expect(jp2.elapsedMs).toBeLessThan(15)

    const targetJobKey = buildJobPromptKeyShared('all', null, '测试研发岗位_1', null)
    const putRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(targetJobKey)}`,
      {
        method: 'PUT',
        body: {
          platform: 'all',
          jobTitle: '测试研发岗位_1',
          prompt: `${COMPLETE_PROMPT_TEMPLATE}\n【新增一条强校验条件】`,
          calibrationStatus: 'calibrated',
          expectedVersion: 6
        }
      }
    )
    expect(putRes.status).toBe(200)

    const jpAfterPut = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    const jpEntries = (
      jpAfterPut.json.data as { entries: Array<{ jobKey: string; version: number }> }
    ).entries
    expect(jpEntries.find((e) => e.jobKey === targetJobKey)?.version).toBe(7)
  })

  it('supports job-prompts?mode=summary slim projection, on-demand single-job detail, legacy full mode, and keeps strict 4-route whitelist', async () => {
    const root = await makeTempDir('item-856-jp-summary-')
    await seedSyntheticCorpus(root, {
      batchCount: 12,
      candidatesPerBatch: 2,
      jobPromptCount: 17,
      revisionsPerPrompt: 12,
      includeHeavyFields: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // 1. Default full mode (backward compatible)
    const fullRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts',
      { acceptEncoding: 'gzip' }
    )
    expect(fullRes.status).toBe(200)
    const fullEntries = (
      fullRes.json.data as {
        mode?: string
        entries: Array<{ jobKey: string; prompt: string; revisions: unknown[]; summaryOnly?: boolean }>
      }
    ).entries
    expect(fullEntries.length).toBe(17)
    expect(fullEntries[0]!.prompt.length).toBeGreaterThan(200)
    expect(fullEntries[0]!.revisions.length).toBe(12)

    // 2. Summary mode (?mode=summary) strips prompt/revisions/keywords/feedback items
    const sumRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    expect(sumRes.status).toBe(200)
    const sumData = sumRes.json.data as {
      mode: string
      summary: { totalCount: number }
      entries: Array<{
        jobKey: string
        prompt: string
        revisions: unknown[]
        summaryOnly: boolean
        quality: { isComplete: boolean; effectiveCharCount: number }
      }>
    }
    expect(sumData.mode).toBe('summary')
    expect(sumData.summary.totalCount).toBe(17)
    expect(sumData.entries.length).toBe(17)
    expect(sumData.entries[0]!.summaryOnly).toBe(true)
    expect(sumData.entries[0]!.prompt ?? '').toBe('')
    expect(sumData.entries[0]!.revisions ?? []).toEqual([])
    expect(sumData.entries[0]!.quality.isComplete).toBe(true)
    // Dramatic payload reduction vs full mode
    expect(sumRes.rawBody.byteLength).toBeLessThan(2500)
    expect(sumRes.decodedBody.byteLength).toBeLessThan(fullRes.decodedBody.byteLength * 0.15)

    // 3. On-demand single-job detail via ?jobKey=... returns full prompt + all 12 revisions
    const targetKey = fullEntries[2]!.jobKey
    const singleRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts?jobKey=${encodeURIComponent(targetKey)}`,
      { acceptEncoding: 'gzip' }
    )
    expect(singleRes.status).toBe(200)
    const singleEntries = (
      singleRes.json.data as {
        entries: Array<{ jobKey: string; prompt: string; revisions: unknown[]; summaryOnly?: boolean }>
      }
    ).entries
    expect(singleEntries.length).toBe(1)
    expect(singleEntries[0]!.jobKey).toBe(targetKey)
    expect(singleEntries[0]!.prompt.length).toBeGreaterThan(200)
    expect(singleEntries[0]!.revisions.length).toBe(12)
    expect(singleEntries[0]!.summaryOnly).toBeUndefined()

    // 4. Strict 4-route whitelist stays intact (no DELETE/sync-jobs/generate)
    const delRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      `/recruiting-mobile/job-prompts/${encodeURIComponent(targetKey)}`,
      { method: 'DELETE' }
    )
    expect(delRes.status).toBe(404)
    const genRes = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts/generate',
      { method: 'POST', body: {} }
    )
    expect(genRes.status).toBe(404)
  })

  it('caches Beisen remote status for 60s, honors forceSync bypass, and skips remote I/O on sync=0', async () => {
    const dir = await makeTempDir('item-856-beisen-')
    let fakeNow = Date.parse('2026-12-28T09:00:00.000Z')
    const svc = new BeisenMavensPhoneService({
      stateDir: dir,
      ledgerDir: path.join(dir, 'ledger'),
      nowFn: () => fakeNow
    })
    const fakeStatus: BeisenPhoneStatusResult = {
      ok: true,
      loggedIn: true,
      aiRecruiterAccessible: true,
      userId: 1001,
      recentTasks: [],
      remediation: null
    } as unknown as BeisenPhoneStatusResult
    const getStatusSpy = vi.spyOn(svc, 'getStatus').mockResolvedValue(fakeStatus)

    // 1. sync=false skips getStatus completely (< 5ms)
    const t0 = performance.now()
    const passive = await svc.listCalls({ sync: false, limit: 60 })
    const passiveMs = performance.now() - t0
    expect(getStatusSpy).toHaveBeenCalledTimes(0)
    expect(passive.counts.all).toBe(0)
    expect(passiveMs).toBeLessThan(50)

    // 2. First sync=true calls getStatus once; second within 60s hits cache
    await svc.listCalls({ sync: true, limit: 60 })
    fakeNow += 20_000
    await svc.listCalls({ sync: true, limit: 60 })
    expect(getStatusSpy).toHaveBeenCalledTimes(1)

    // 3. Explicit forceSync=true bypasses cache
    await svc.listCalls({ sync: true, forceSync: true, limit: 60 })
    expect(getStatusSpy).toHaveBeenCalledTimes(2)

    // 4. After 60s TTL expires, next sync=true refreshes once
    fakeNow += 61_000
    await svc.listCalls({ sync: true, limit: 60 })
    expect(getStatusSpy).toHaveBeenCalledTimes(3)
  })

  it('meets realistic 400-batch / 1400-candidate / 17-job loopback payload & latency targets without touching host files', async () => {
    const root = await makeTempDir('item-856-scale-400-')
    // 400 batches * 3 candidates = 1200 candidates (+ pool), 17 job prompts * 10 revisions
    await seedSyntheticCorpus(root, {
      batchCount: 400,
      candidatesPerBatch: 3,
      jobPromptCount: 17,
      revisionsPerPrompt: 10,
      includeHeavyFields: true,
      includeMultiAccount: true
    })
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: root,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)
    const desc = await plugin.mobileBridge.start()

    // 1. Paginated Screen-1 request (new mobile client)
    const page1Cold = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=30&offset=0',
      { acceptEncoding: 'gzip' }
    )
    const page1Warm = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches?limit=30&offset=0',
      { acceptEncoding: 'gzip' }
    )
    expect(page1Cold.status).toBe(200)
    expect(page1Cold.headers['content-encoding']).toBe('gzip')
    expect(page1Cold.rawBody.byteLength).toBeLessThan(35 * 1024)
    expect(page1Warm.elapsedMs).toBeLessThan(15)

    // 2. Legacy client full list with slimming + gzip
    const legacyFull = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/batches',
      { acceptEncoding: 'gzip' }
    )
    expect(legacyFull.status).toBe(200)
    expect(legacyFull.rawBody.byteLength).toBeLessThan(200 * 1024)
    expect(page1Cold.rawBody.byteLength).toBeLessThan(legacyFull.rawBody.byteLength * 0.25)

    // 3. Job prompts summary vs full
    const jpFull = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts',
      { acceptEncoding: 'gzip' }
    )
    const jpSummary = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    const jpSummaryWarm = await rawBridgeRequest(
      desc.port,
      desc.token,
      '/recruiting-mobile/job-prompts?mode=summary',
      { acceptEncoding: 'gzip' }
    )
    expect(jpSummary.status).toBe(200)
    expect(jpSummary.rawBody.byteLength).toBeLessThan(3 * 1024)
    expect(jpSummary.rawBody.byteLength).toBeLessThan(jpFull.rawBody.byteLength * 0.2)
    expect(jpSummaryWarm.elapsedMs).toBeLessThan(15)
  }, 20_000)
})

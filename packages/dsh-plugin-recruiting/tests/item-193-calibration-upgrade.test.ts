import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PushPreviewModal,
  buildDefaultPushBatchTitle,
  buildRecommendedJobSuggestions,
  isCrossJobRecommendationTitle
} from '../src/client/components/Modals.js'
import {
  ConfigStore,
  SecretStore,
  ZhiyuClient,
  ZhiyuClientError,
  buildCrossJobContextKey,
  createRecruitingHostPlugin,
  type ReviewCandidate,
  type ReviewRoundFile
} from '../src/host/index.js'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

async function seedVerifiedRound(
  configStore: ConfigStore,
  dir: string,
  roundId: string,
  jobTitle: string,
  candidatesSpec: Array<{ uid: string; name: string; draftReason?: string }>
): Promise<ReviewRoundFile> {
  const candidates: ReviewCandidate[] = []
  for (const spec of candidatesSpec) {
    const pdfPath = path.join(dir, `${spec.uid}.pdf`)
    const content = Buffer.from(`%PDF-1.7\n${spec.uid}-${spec.name}\n%%EOF\n`, 'utf8')
    await fs.writeFile(pdfPath, content)
    const sha256 = createHash('sha256').update(content).digest('hex')
    candidates.push({
      uid: spec.uid,
      name: spec.name,
      platform: 'liepin',
      decision: 'recommend',
      score: 88,
      summary: `${spec.name} 核心研发背景扎实`,
      evidence: [{ claim: '精密仪器经验', sourceQuote: '负责核心模块研发' }],
      gaps: [],
      draftReason: spec.draftReason ?? '专业背景匹配，建议推进复筛',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: pdfPath,
        sha256,
        filename: `${spec.name}.pdf`
      },
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      roundId,
      jobTitle
    })
  }
  const round: ReviewRoundFile = {
    schemaVersion: 1,
    platform: 'liepin',
    roundId,
    jobContext: {
      key: `job-${roundId}`,
      title: jobTitle,
      recruitmentType: 'social'
    },
    updatedAt: new Date().toISOString(),
    candidates
  }
  await configStore.writeRound(round)
  return round
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Item #193 A1: Cross-Job Recommendation & Anti-409 Isolation', () => {
  it('rewrites Zhiyu batch/candidates context, derives -xjob- sourceRunId without appendTo, attaches traceability, and NEVER mutates local round.jobContext', async () => {
    const dir = await createTempDir('dsh-193-xjob-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const secretStore = new SecretStore({
      mode: 'file0600',
      filePath: path.join(dir, 'secrets.json')
    })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.example.com',
      token: 'sk_193_xjob_token',
      userId: 'u-hr-1',
      userName: '测试HR',
      agentId: 'agent-193',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    await seedVerifiedRound(configStore, dir, 'round-opt-01', '光学工程师', [
      { uid: 'cand-a1', name: '张光学' },
      { uid: 'cand-b1', name: '李跨岗', draftReason: '精密结构与光学装调复合背景突出' },
      { uid: 'cand-a2', name: '王光学' }
    ])

    const uploadedPayloads: Array<Record<string, unknown>> = []
    const client = new ZhiyuClient({
      origin: 'https://zhiyu.example.com',
      secretStore,
      configStore,
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/skill/call')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            tool: string
            arguments: Record<string, unknown>
          }
          if (body.tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: `mat_${uploadedPayloads.length + 1}` } })
          }
          if (body.tool === 'screening_upload_batch') {
            uploadedPayloads.push(body.arguments)
            return jsonResponse({
              structuredContent: { batchId: `ZY-BATCH-${uploadedPayloads.length}` }
            })
          }
        }
        return jsonResponse({}, 404)
      }
    })

    // 1. Same-day normal push (Job A: 光学工程师) -> creates ZY-BATCH-1
    const push1 = await client.pushBatch({
      roundId: 'round-opt-01',
      platform: 'liepin',
      candidateUids: ['cand-a1'],
      reviewerIds: ['rev-1'],
      account: 'HR主账号',
      confirmedByUser: true,
      requestId: 'req-job-a-0001'
    })
    expect(push1.transaction.batchId).toBe('ZY-BATCH-1')
    expect(push1.transaction.isCrossJob).toBeUndefined()

    // 2. Cross-job push from SAME round on SAME day (Job B: 精密机械工程师)
    const push2 = await client.pushBatch({
      roundId: 'round-opt-01',
      platform: 'liepin',
      candidateUids: ['cand-b1'],
      reviewerIds: ['rev-2', 'rev-3'],
      account: 'HR主账号',
      recommendedJobTitle: '精密机械工程师',
      reportMarkdown: 'HR 评估其结构设计能力更贴合精密机械岗',
      confirmedByUser: true,
      requestId: 'req-job-b-0002'
    })
    expect(push2.transaction.batchId).toBe('ZY-BATCH-2')
    expect(push2.transaction.isCrossJob).toBe(true)
    expect(push2.transaction.sourceJobTitle).toBe('光学工程师')
    expect(push2.transaction.recommendedJobTitle).toBe('精密机械工程师')
    expect(push2.transaction.appendTo).toBeNull()
    expect(push2.transaction.sourceRunId).toMatch(/^round-opt-01-xjob-[0-9a-f]{8}-\d{8}-[A-Za-z0-9]+$/)

    const payload2 = uploadedPayloads[1]!
    expect(payload2.appendTo).toBeUndefined()
    const batch2 = payload2.batch as Record<string, unknown>
    const batch2Ctx = batch2.context as Record<string, unknown>
    expect(batch2Ctx.title).toBe('精密机械工程师')
    expect(batch2Ctx.key).toBe(buildCrossJobContextKey('liepin', '精密机械工程师'))
    expect(batch2Ctx.recruitmentType).toBe('social')
    expect(String(batch2.reportMarkdown)).toContain('【跨岗推荐溯源】')
    expect(String(batch2.reportMarkdown)).toContain('光学工程师')
    expect(String(batch2.reportMarkdown)).toContain('精密机械工程师')

    const batch2Cands = batch2.candidates as Array<Record<string, unknown>>
    expect(batch2Cands).toHaveLength(1)
    expect((batch2Cands[0]!.context as Record<string, unknown>).title).toBe('精密机械工程师')
    expect((batch2Cands[0]!.context as Record<string, unknown>).key).toBe(batch2Ctx.key)
    expect(String(batch2Cands[0]!.reason)).toContain('【跨岗来源：原猎聘「光学工程师」岗位筛出，跨岗推荐至「精密机械工程师」】')

    // Local round.jobContext and untouched candidates MUST remain 100% unpolluted!
    const roundOnDisk = await configStore.readRound('round-opt-01')
    expect(roundOnDisk.jobContext.title).toBe('光学工程师')
    expect(roundOnDisk.jobContext.key).toBe('job-round-opt-01')
    const untouchedCand = roundOnDisk.candidates.find((c) => c.uid === 'cand-a2')!
    expect(untouchedCand.pushState.status).toBe('not_pushed')
    expect(untouchedCand.draftReason).toBe('专业背景匹配，建议推进复筛')

    // 3. Subsequent same-day NORMAL push (Job A) MUST append to ZY-BATCH-1 (NEVER into cross-job ZY-BATCH-2!)
    const push3 = await client.pushBatch({
      roundId: 'round-opt-01',
      platform: 'liepin',
      candidateUids: ['cand-a2'],
      reviewerIds: ['rev-1'],
      account: 'HR主账号',
      confirmedByUser: true,
      requestId: 'req-job-a-0003'
    })
    expect(push3.transaction.appendTo).toBe('ZY-BATCH-1')
    expect(uploadedPayloads[2]!.appendTo).toBe('ZY-BATCH-1')
    expect(((uploadedPayloads[2]!.batch as Record<string, unknown>).context as Record<string, unknown>).title).toBe('光学工程师')
  })

  it('rejects explicit appendTo combined with cross-job recommendedJobTitle with 400 CROSS_JOB_APPEND_FORBIDDEN (0 network calls)', async () => {
    const dir = await createTempDir('dsh-193-xjob-forbid-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const secretStore = new SecretStore({
      mode: 'file0600',
      filePath: path.join(dir, 'secrets.json')
    })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.example.com',
      token: 'sk_193_forbid',
      userId: 'u-hr-1',
      userName: '测试HR',
      agentId: 'agent-193',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })
    await seedVerifiedRound(configStore, dir, 'round-opt-02', '光学工程师', [
      { uid: 'cand-x1', name: '赵候选' }
    ])

    let fetchCount = 0
    const client = new ZhiyuClient({
      origin: 'https://zhiyu.example.com',
      secretStore,
      configStore,
      fetchImpl: async () => {
        fetchCount += 1
        return jsonResponse({})
      }
    })

    await expect(
      client.pushBatch({
        roundId: 'round-opt-02',
        platform: 'liepin',
        candidateUids: ['cand-x1'],
        reviewerIds: ['rev-1'],
        account: 'HR主账号',
        appendTo: 'ZY-EXISTING-BATCH',
        recommendedJobTitle: '系统工程师',
        confirmedByUser: true
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ZhiyuClientError &&
        err.code === 'CROSS_JOB_APPEND_FORBIDDEN' &&
        err.status === 400
    )
    expect(fetchCount).toBe(0)
  })
})

describe('Item #193 A1 + A2: Unified Mobile Bridge, Recommended Jobs & Shared Recent Reviewers', () => {
  it('exposes recommendedJobOptions on /recruiting-mobile/batches, persists 0600 recent-reviewers on push, and serves them on empty q across HTTP and Mobile Bridge', async () => {
    const dir = await createTempDir('dsh-193-bridge-')
    const uploadedBatches: Array<Record<string, unknown>> = []

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/skill/call')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            tool: string
            arguments: Record<string, unknown>
          }
          if (body.tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: 'mat-m1' } })
          }
          if (body.tool === 'screening_upload_batch') {
            uploadedBatches.push(body.arguments)
            return jsonResponse({ structuredContent: { batchId: 'ZY-MOB-XJOB-1' } })
          }
          if (body.tool === 'screening_search_reviewers') {
            return jsonResponse({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'oneid-r1',
                    name: '王磊',
                    department: '量子计算部',
                    title: '经理',
                    employeeNo: 'CQ0182'
                  }
                ]
              }
            })
          }
        }
        return jsonResponse({}, 404)
      }
    })

    const descriptor = await plugin.mobileBridge.start()
    const base = `http://127.0.0.1:${descriptor.port}`
    const headers = {
      'x-recruiting-internal-token': descriptor.token,
      'x-recruiting-device-id': 'dev-iphone-193',
      'x-ciqtek-oneid-sub': 'emp-hr-193',
      'content-type': 'application/json'
    }

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: 'https://zhiyu.example.com',
        token: 'sk_193_bridge_tok',
        userId: 'u-hr',
        userName: '测试HR',
        agentId: 'ag-193',
        role: 'member',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      })

      // Seed saved active job prompt B so mobile receives it in recommendedJobOptions
      await plugin.jobPromptStore.upsert({
        platform: 'liepin',
        jobId: 'job-b-99',
        jobTitle: '系统架构师',
        prompt: '负责核心仪器系统架构设计',
        jobStatus: 'active'
      })

      // Seed verified candidate in Job A
      const pdfPath = path.join(dir, 'mob-c1.pdf')
      await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nMOB-CAND-1\n%%EOF\n', 'utf8'))
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'liepin',
        uid: 'mob-c1',
        localPath: pdfPath,
        name: '周跨岗',
        jobTitle: '嵌入式开发工程师',
        filename: '周跨岗.pdf',
        sourcingChannel: 'im'
      })

      // 1. GET /recruiting-mobile/batches includes recommendedJobOptions with active configured job
      const batchesRes = await fetch(`${base}/recruiting-mobile/batches`, { headers })
      expect(batchesRes.status).toBe(200)
      const batchesJson = (await batchesRes.json()) as {
        data: {
          jobs: string[]
          recommendedJobOptions?: Array<{ jobTitle: string; jobStatus?: string; hasPrompt?: boolean }>
        }
      }
      expect(batchesJson.data.recommendedJobOptions?.some((o) => o.jobTitle === '系统架构师' && o.hasPrompt)).toBe(true)

      // 2. Empty q before any push returns empty recent list (200, source='recent')
      const emptyRecent = await fetch(`${base}/recruiting-mobile/zhiyu/reviewers?q=`, { headers })
      expect(emptyRecent.status).toBe(200)
      const emptyRecentJson = (await emptyRecent.json()) as {
        data: { reviewers: unknown[]; source: string }
      }
      expect(emptyRecentJson.data.source).toBe('recent')
      expect(emptyRecentJson.data.reviewers).toEqual([])

      // 3. Mobile cross-job push with 2 reviewers & reviewerProfiles
      const pushRes = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          roundId: null,
          platform: 'liepin',
          candidateUids: ['mob-c1'],
          reviewerIds: ['oneid-r1', 'oneid-r2'],
          reviewerProfiles: [
            { userId: 'oneid-r1', name: '王磊', department: '量子计算部', title: '经理', employeeNo: 'CQ0182' },
            { userId: 'oneid-r2', name: '陈帆', department: '系统架构部', title: '总监', employeeNo: 'CQ0511' }
          ],
          jobTitle: '嵌入式开发工程师',
          recommendedJobTitle: '系统架构师',
          recommendedJobKey: 'liepin:job-b-99',
          title: '系统架构师 · 12-11 手机推荐',
          reportMarkdown: '手机端评估建议转推系统架构师',
          confirmedByUser: true,
          requestId: 'mob-req-xjob-193'
        })
      })
      expect(pushRes.status).toBe(200)
      expect(uploadedBatches).toHaveLength(1)
      const sentBatch = uploadedBatches[0]!.batch as Record<string, unknown>
      expect((sentBatch.context as Record<string, unknown>).title).toBe('系统架构师')
      expect((sentBatch.context as Record<string, unknown>).key).toBe('liepin:job-b-99')
      expect(sentBatch.reviewerIds).toEqual(['oneid-r1', 'oneid-r2'])
      expect(String(sentBatch.reportMarkdown)).toContain('【跨岗推荐溯源】')
      expect(String(sentBatch.reportMarkdown)).toContain('嵌入式开发工程师')

      // 4. Verify 0600 recent-reviewers.json persisted and shared across both Mobile Bridge & Desktop HTTP on empty q
      const recentPath = plugin.configStore.getRecentReviewersPath()
      const stat = await fs.stat(recentPath)
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o777).toBe(0o600)
      }

      const mobRecent = await fetch(`${base}/recruiting-mobile/zhiyu/reviewers?q=`, { headers })
      expect(mobRecent.status).toBe(200)
      const mobRecentJson = (await mobRecent.json()) as {
        data: { reviewers: Array<{ userId: string; name: string }>; source: string }
      }
      expect(mobRecentJson.data.source).toBe('recent')
      expect(mobRecentJson.data.reviewers.map((r) => r.userId).sort()).toEqual(['oneid-r1', 'oneid-r2'])

      const desktopRecent = await plugin.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/zhiyu/reviewers',
        query: { q: '' }
      })
      expect(desktopRecent.status).toBe(200)
      const desktopBody = desktopRecent.body as {
        data: { reviewers: Array<{ userId: string }>; source: string }
      }
      expect(desktopBody.data.source).toBe('recent')
      expect(desktopBody.data.reviewers.map((r) => r.userId).sort()).toEqual(['oneid-r1', 'oneid-r2'])

      // 5. Audit log contains isCrossJob=true and ZERO PII (no candidate name / report text)
      const auditRaw = await fs.readFile(plugin.mobileBridge.getAuditLogPath(), 'utf8')
      expect(auditRaw).toContain('"isCrossJob":true')
      expect(auditRaw).not.toContain('周跨岗')
      expect(auditRaw).not.toContain('手机端评估建议转推系统架构师')
    } finally {
      await plugin.mobileBridge.close()
      plugin.dispose()
    }
  })
})

describe('Item #193 Desktop PushPreviewModal helpers & markup', () => {
  it('computes linked batch titles, cross-job detection, and deduplicated suggestions accurately', () => {
    expect(isCrossJobRecommendationTitle('光学工程师', '光学工程师', false)).toBe(false)
    expect(isCrossJobRecommendationTitle('光学工程师', '  光学工程师  ', false)).toBe(false)
    expect(isCrossJobRecommendationTitle('光学工程师', '精密机械工程师', false)).toBe(true)
    expect(isCrossJobRecommendationTitle('光学工程师', '', true)).toBe(false)
    expect(isCrossJobRecommendationTitle('光学工程师', '系统工程师', true)).toBe(true)

    expect(
      buildDefaultPushBatchTitle({
        platform: 'liepin',
        sourceJobTitle: '光学工程师',
        roundId: 'r-01',
        isMultiRound: false,
        recommendedJobTitle: '精密机械工程师'
      })
    ).toBe('猎聘-精密机械工程师-r-01')

    expect(
      buildDefaultPushBatchTitle({
        platform: 'liepin',
        sourceJobTitle: '光学工程师',
        roundId: 'r-01',
        isMultiRound: true,
        recommendedJobTitle: ''
      })
    ).toBe('猎聘-跨岗位批量推送')

    expect(
      buildDefaultPushBatchTitle({
        platform: 'liepin',
        sourceJobTitle: '光学工程师',
        roundId: 'r-01',
        isMultiRound: true,
        recommendedJobTitle: '系统工程师'
      })
    ).toBe('猎聘-系统工程师-跨岗批量推荐')

    const suggestions = buildRecommendedJobSuggestions(
      [
        {
          jobKey: 'liepin:1',
          platform: 'liepin',
          jobId: '1',
          jobTitle: '光学工程师',
          hasPrompt: false,
          source: 'archived',
          updatedAt: null,
          jobStatus: 'offline'
        },
        {
          jobKey: 'liepin:2',
          platform: 'liepin',
          jobId: '2',
          jobTitle: '精密机械工程师',
          hasPrompt: true,
          source: 'saved',
          updatedAt: '2026-12-11T00:00:00Z',
          jobStatus: 'active'
        }
      ],
      ['光学工程师', '系统工程师']
    )
    expect(suggestions.map((s) => s.jobTitle)).toEqual([
      '精密机械工程师',
      '系统工程师',
      '光学工程师'
    ])
  })

  it('renders recommended job combobox and pinned selected reviewers bar in PushPreviewModal', () => {
    const sampleCandidate: ReviewCandidate = {
      uid: 'u-modal-1',
      name: '林测试',
      platform: 'liepin',
      decision: 'recommend',
      score: 90,
      summary: '核心技术匹配',
      evidence: [],
      gaps: [],
      draftReason: '建议推进',
      attachment: {
        kind: 'original_attachment',
        verified: true,
        localPath: '/tmp/fake.pdf',
        sha256: '1234567890abcdef',
        filename: '林测试.pdf'
      },
      pushState: { status: 'not_pushed', requestId: null, batchId: null },
      roundId: 'r-modal-1',
      jobTitle: '光学工程师'
    }

    const html = renderToStaticMarkup(
      createElement(PushPreviewModal, {
        open: true,
        isDemoMode: false,
        platform: 'liepin',
        roundId: 'r-modal-1',
        jobTitle: '光学工程师',
        candidates: [sampleCandidate],
        zhiyuAuthenticated: true,
        onSearchReviewers: async () => [],
        onConfirmPush: async () => undefined,
        onClose: () => undefined
      })
    )

    expect(html).toContain('data-testid="recommended-job-input"')
    expect(html).toContain('value="光学工程师"')
    expect(html).toContain('data-testid="push-batch-title-input"')
    expect(html).toContain('data-testid="selected-reviewers-bar"')
    expect(html).toContain('已选面试官 (0)')
    expect(html).toContain('支持多选联合筛选')
  })
})

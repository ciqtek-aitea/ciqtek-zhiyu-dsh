import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  CommissionRuntimeManager,
  RECRUITING_SYSTEM_PROMPT,
  apply as applyHostPlugin,
  buildDeterministicPushRequestId,
  buildDirectPushRoundId,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  type BotListReviewersResult,
  type BotPushBatchResult,
  type DshCordisContext,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/host/index.js'

const SAMPLE_PDF_A = Buffer.from('%PDF-1.7\n% Candidate A Verified Original Resume\n%%EOF\n', 'utf8')
const SAMPLE_PDF_B = Buffer.from('%PDF-1.7\n% Candidate B Verified Original Resume\n%%EOF\n', 'utf8')

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function createMockCordisCtx() {
  const registeredTools = new Map<string, DshToolDefinition>()
  const guards: Array<
    (exec: DshToolExecution) => string | { reason: string; info?: { name: string; code: string; reason?: string } } | undefined
  > = []
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
  const disposers: Array<() => void> = []

  const ctx: DshCordisContext = {
    tools: {
      register: (tool) => {
        registeredTools.set(tool.name, tool)
        return () => {
          registeredTools.delete(tool.name)
        }
      },
      guard: (fn) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      }
    },
    effect: (cb) => {
      const dispose = cb()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    inject: () => undefined,
    on: (event, listener, options) => {
      const list = listeners.get(event) ?? []
      if (options?.prepend) {
        list.unshift(listener)
      } else {
        list.push(listener)
      }
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        const idx = cur.indexOf(listener)
        if (idx >= 0) cur.splice(idx, 1)
      }
    }
  }

  return {
    ctx,
    registeredTools,
    guards,
    listeners,
    dispose: () => {
      for (const fn of disposers.splice(0)) fn()
    }
  }
}

describe('Bot controlled direct push to Zhiyu (Mode B, Item #117)', () => {
  it('1. recruit_zhiyu_reviewers: uniqueMatch, ambiguous (multi-match), and structured ZHIYU_AUTH_REQUIRED', async () => {
    const dir = await makeTempDir('bot-zhiyu-rev-')
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_search_reviewers') {
          const q = String(body.arguments?.q ?? '')
          if (q === '林唯一') {
            return jsonResp({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'oneid-rev-001',
                    name: '林唯一',
                    department: '量子测控研发部',
                    title: '首席架构师',
                    employeeNo: '10086'
                  }
                ]
              }
            })
          }
          if (q === '张伟') {
            return jsonResp({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'oneid-rev-zw-1',
                    name: '张伟',
                    department: '量子测控研发部',
                    title: '资深工程师',
                    employeeNo: '1024'
                  },
                  {
                    userId: 'oneid-rev-zw-2',
                    name: '张伟',
                    department: '市场交付部',
                    title: '交付经理',
                    employeeNo: '2088'
                  }
                ]
              }
            })
          }
          return jsonResp({ structuredContent: { reviewers: [] } })
        }
        return jsonResp({ error: 'unexpected' }, 404)
      }
    })

    try {
      // Unauthenticated -> MUST return structured ZHIYU_AUTH_REQUIRED, never an empty ok list
      const unauth = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_reviewers', {
        query: '林唯一'
      })) as BotListReviewersResult
      expect(unauth.ok).toBe(false)
      expect(unauth.code).toBe('ZHIYU_AUTH_REQUIRED')
      expect(unauth.message).toContain('知遇 OneID 设备码授权')
      expect(unauth.uniqueMatch).toBe(false)
      expect(unauth.reviewers).toEqual([])

      // Authorize Zhiyu credential
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_reviewers_token_0001',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      // Unique match -> uniqueMatch: true, ambiguous: false
      const uniqueRes = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_reviewers', {
        query: '林唯一'
      })) as BotListReviewersResult
      expect(uniqueRes.ok).toBe(true)
      expect(uniqueRes.total).toBe(1)
      expect(uniqueRes.uniqueMatch).toBe(true)
      expect(uniqueRes.ambiguous).toBe(false)
      expect(uniqueRes.reviewers).toEqual([
        {
          id: 'oneid-rev-001',
          name: '林唯一',
          department: '量子测控研发部',
          title: '首席架构师',
          employeeNo: '10086'
        }
      ])

      // Ambiguous multi-match -> uniqueMatch: false, ambiguous: true (even when limit: 1!)
      const ambigRes = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_reviewers', {
        query: '张伟',
        limit: 1
      })) as BotListReviewersResult
      expect(ambigRes.ok).toBe(true)
      expect(ambigRes.total).toBe(2)
      expect(ambigRes.uniqueMatch).toBe(false)
      expect(ambigRes.ambiguous).toBe(true)
      expect(ambigRes.reviewers).toHaveLength(1)
      expect(ambigRes.reviewers[0]?.employeeNo).toBe('1024')
    } finally {
      plugin.dispose()
    }
  })

  it('2. recruit_zhiyu_push preview mode (execute=false): 0 network calls and per-candidate Strategy 2 status', async () => {
    const dir = await makeTempDir('bot-zhiyu-preview-')
    let networkCalls = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async () => {
        networkCalls += 1
        return jsonResp({ error: 'must not be called' }, 500)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_preview_token_0002',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      const pdfPath = path.join(dir, 'ready.pdf')
      await fs.writeFile(pdfPath, SAMPLE_PDF_A)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-ready-1',
        localPath: pdfPath,
        name: '王就绪',
        jobTitle: '射频工程师',
        filename: '王就绪-射频工程师.pdf',
        sourcingChannel: 'im'
      })
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          data: {
            candidateId: 'zl-online-only',
            detail: {
              baseInfo: { name: '赵仅在线' },
              resumeText: '完整在线简历正文但没有本人附件 PDF 原件'
            }
          }
        },
        { platform: 'zhilian', uid: 'zl-online-only' }
      )

      const preview = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-ready-1', 'zl-online-only'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '射频工程师'
      })) as BotPushBatchResult

      expect(networkCalls).toBe(0)
      expect(preview.ok).toBe(true)
      expect(preview.mode).toBe('preview')
      expect(preview.zhiyuAuthenticated).toBe(true)
      expect(preview.canExecute).toBe(false)
      expect(preview.roundId).toBe(buildDirectPushRoundId('zhilian', '射频工程师'))
      expect(preview.account).toBe('zhilian-account')
      expect(preview.readyCandidates).toHaveLength(1)
      expect(preview.readyCandidates[0]?.uid).toBe('zl-ready-1')
      expect(preview.missingOriginalCandidates).toHaveLength(1)
      expect(preview.missingOriginalCandidates[0]?.uid).toBe('zl-online-only')
      expect(preview.missingOriginalCandidates[0]?.reason).toContain('在线简历')
      // Preview must not write synthetic round file to disk
      expect(await plugin.configStore.readRoundIfExists(preview.roundId)).toBeNull()
    } finally {
      plugin.dispose()
    }
  })

  it('3. recruit_zhiyu_push Mode B live push: roundId=null direct push, lp_*<->user:* alias, non-liepin account fallback, and CaptureBatchStore/TalentPoolStore/SSE sync', async () => {
    const dir = await makeTempDir('bot-zhiyu-live-')
    const uploadedMaterials: Array<{ name: string; base64: string }> = []
    const uploadedBatches: Array<Record<string, unknown>> = []

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call')) {
          if (body.tool === 'screening_upload_material') {
            uploadedMaterials.push(body.arguments)
            return jsonResp({ structuredContent: { materialId: `mat-${uploadedMaterials.length}` } })
          }
          if (body.tool === 'screening_upload_batch') {
            uploadedBatches.push(body.arguments)
            return jsonResp({
              structuredContent: { batchId: `ZY-BOT-${uploadedBatches.length}` }
            })
          }
        }
        return jsonResp({ error: 'unexpected' }, 404)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_live_push_token_0003',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      // Scenario A: Liepin candidate archived under canonical `user:*` with `lp_*` candidateRef alias, roundId omitted
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          data: {
            candidateRef: 'lp_alias_999',
            detail: {
              resumeDetailVo: {
                encodeUsercId: 'enc999888777',
                baseInfo: { name: '陈猎聘', dqName: '合肥' }
              }
            }
          }
        },
        { platform: 'liepin', candidateRef: 'lp_alias_999' }
      )
      const lpPdfPath = path.join(dir, 'chen-liepin.pdf')
      await fs.writeFile(lpPdfPath, SAMPLE_PDF_A)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'liepin',
        uid: 'user:enc999888777',
        localPath: lpPdfPath,
        name: '陈猎聘',
        jobTitle: '低温物理工程师',
        filename: '陈猎聘-简历.pdf',
        sourcingChannel: 'im'
      })
      await plugin.captureBatchStore.recordAttachmentCapture({
        platform: 'liepin',
        uid: 'user:enc999888777',
        jobTitle: '低温物理工程师',
        sourcingChannel: 'im'
      })

      const sseEvents: Array<{ type: string; platform?: string }> = []
      const unsubSse = plugin.captureBatchStore.subscribe((ev) => {
        sseEvents.push({ type: ev.type, platform: ev.platform })
      })

      // Pass `lp_alias_999` (non-canonical alias!) and omit `roundId` -> must normalize to `user:enc999888777` & succeed!
      const lpPush = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'liepin',
        candidateUids: ['lp_alias_999'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '低温物理工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      unsubSse()

      expect(lpPush.ok).toBe(true)
      expect(lpPush.mode).toBe('pushed')
      expect(lpPush.batchId).toBe('ZY-BOT-1')
      expect(lpPush.batchUrl).toContain('/batches/ZY-BOT-1')
      expect(lpPush.roundId).toBe(buildDirectPushRoundId('liepin', '低温物理工程师'))
      expect(lpPush.readyCandidates[0]?.uid).toBe('user:enc999888777')
      expect(lpPush.readyCandidates[0]?.requestedUid).toBe('lp_alias_999')
      expect(sseEvents.some((e) => e.type === 'batch_update' && e.platform === 'liepin')).toBe(true)

      // Verify writeback into CaptureBatchStore and TalentPoolStore
      const poolAfter = await plugin.talentPoolStore.getTalentPoolCandidate('lp_alias_999', 'liepin')
      expect(poolAfter?.profile.latestPushState?.status).toBe('succeeded')
      expect(poolAfter?.profile.latestPushState?.batchId).toBe('ZY-BOT-1')
      expect(poolAfter?.profile.latestPushState?.pushedAt).toBeTruthy()

      const batchesAfter = await plugin.captureBatchStore.listCaptureBatches()
      const candInBatch = batchesAfter.batches
        .flatMap((b) => b.candidates)
        .find((c) => c.uid === 'user:enc999888777')
      expect(candInBatch?.pushState.status).toBe('succeeded')
      expect(candInBatch?.pushState.batchId).toBe('ZY-BOT-1')
      expect(candInBatch?.pushState.pushedAt).toBeTruthy()

      // Scenario B: Zhilian candidate without explicit account -> MUST NOT fall back to `'liepin-account'`!
      // Seed workspace config account name for zhilian -> prefers channel config account name
      const zlCfgDir = path.join(dir, '招聘配置', 'zhilian')
      await fs.mkdir(zlCfgDir, { recursive: true })
      await fs.writeFile(
        path.join(zlCfgDir, '当前配置.json'),
        JSON.stringify({ accountName: '国仪智联HR账号' }),
        'utf8'
      )
      const zlPdfPath = path.join(dir, 'qian-zhilian.pdf')
      await fs.writeFile(zlPdfPath, SAMPLE_PDF_B)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-2001',
        localPath: zlPdfPath,
        name: '钱智联',
        jobTitle: '射频工程师',
        filename: '钱智联.pdf',
        sourcingChannel: 'im'
      })

      const zlPush = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-2001'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '射频工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      expect(zlPush.ok).toBe(true)
      expect(zlPush.account).toBe('国仪智联HR账号')
      const zlBatchPayload = uploadedBatches[1]?.batch as { account?: string; platform?: string }
      expect(zlBatchPayload.platform).toBe('zhilian')
      expect(zlBatchPayload.account).toBe('国仪智联HR账号')

      // Scenario C: BOSS candidate without workspace config or coordinator account -> falls back to `'boss-account'` (NOT `'liepin-account'`)
      const bossPdfPath = path.join(dir, 'sun-boss.pdf')
      await fs.writeFile(bossPdfPath, SAMPLE_PDF_B)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: 'boss-3001',
        localPath: bossPdfPath,
        name: '孙直聘',
        jobTitle: '光学工程师',
        filename: '孙直聘.pdf',
        sourcingChannel: 'im'
      })

      const bossPush = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'boss',
        candidateUids: ['boss-3001'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      expect(bossPush.ok).toBe(true)
      expect(bossPush.account).toBe('boss-account')
      const bossBatchPayload = uploadedBatches[2]?.batch as { account?: string }
      expect(bossBatchPayload.account).toBe('boss-account')
    } finally {
      plugin.dispose()
    }
  })

  it('4. Strategy 2 hard gate: blocks missing original / online-only / tampered SHA-256 with 0 network calls and full breakdown', async () => {
    const dir = await makeTempDir('bot-zhiyu-strat2-')
    let networkCalls = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async () => {
        networkCalls += 1
        return jsonResp({ error: 'must not touch network' }, 500)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_strat2_token_0004',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      // 1) Valid original candidate
      const okPdf = path.join(dir, 'ok.pdf')
      await fs.writeFile(okPdf, SAMPLE_PDF_A)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-ok',
        localPath: okPdf,
        name: '合规候选人',
        filename: '合规候选人.pdf'
      })

      // 2) Online-resume-only candidate
      await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
        {
          data: {
            candidateId: 'zl-no-att',
            detail: { baseInfo: { name: '仅在线简历人' }, resumeText: '在线简历内容' }
          }
        },
        { platform: 'zhilian', uid: 'zl-no-att' }
      )

      // 3) Candidate whose original attachment file is tampered on disk (SHA-256 mismatch!)
      const tamperedPdf = path.join(dir, 'tampered.pdf')
      await fs.writeFile(tamperedPdf, SAMPLE_PDF_B)
      const originalSha = createHash('sha256').update(SAMPLE_PDF_B).digest('hex')
      await plugin.configStore.writeRound({
        schemaVersion: 1,
        platform: 'zhilian',
        roundId: 'round-tampered-check',
        jobContext: { key: 'job-rf', title: '射频工程师' },
        updatedAt: new Date().toISOString(),
        candidates: [
          {
            uid: 'zl-tampered',
            name: '被篡改原件人',
            decision: 'recommend',
            score: 90,
            summary: '原件测试',
            evidence: [],
            gaps: [],
            draftReason: '推荐',
            attachment: {
              kind: 'original_attachment',
              verified: true,
              localPath: tamperedPdf,
              sha256: originalSha,
              filename: '被篡改原件人.pdf'
            },
            pushState: { status: 'not_pushed', requestId: null, batchId: null }
          }
        ]
      })
      // Tamper the file AFTER recording SHA-256
      await fs.writeFile(tamperedPdf, Buffer.from('%PDF-1.7\n% TAMPERED BYTES\n%%EOF\n', 'utf8'))

      // Mixed batch (1 ready + 1 online-only + 1 nonexistent) -> 0 network calls, blocks ENTIRE push!
      const blockedMixed = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-ok', 'zl-no-att', 'zl-ghost'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '射频工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      expect(networkCalls).toBe(0)
      expect(blockedMixed.ok).toBe(false)
      expect(blockedMixed.code).toBe('ORIGINAL_ATTACHMENT_REQUIRED')
      expect(blockedMixed.readyCandidates.map((c) => c.uid)).toEqual(['zl-ok'])
      expect(blockedMixed.missingOriginalCandidates.map((c) => c.uid)).toEqual([
        'zl-no-att',
        'zl-ghost'
      ])
      expect(blockedMixed.nextStep).toContain('请示 HR')

      // SHA-256 tampered candidate -> 0 network calls, blocks with ORIGINAL_ATTACHMENT_REQUIRED + detailCode ATTACHMENT_SHA256_MISMATCH!
      const blockedTampered = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        roundId: 'round-tampered-check',
        candidateUids: ['zl-tampered'],
        reviewerIds: ['oneid-rev-001'],
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      expect(networkCalls).toBe(0)
      expect(blockedTampered.ok).toBe(false)
      expect(blockedTampered.code).toBe('ORIGINAL_ATTACHMENT_REQUIRED')
      expect(blockedTampered.missingOriginalCandidates).toHaveLength(1)
      expect(blockedTampered.missingOriginalCandidates[0]?.detailCode).toBe(
        'ATTACHMENT_SHA256_MISMATCH'
      )
      expect(blockedTampered.missingOriginalCandidates[0]?.reason).toContain('SHA-256')
    } finally {
      plugin.dispose()
    }
  })

  it('5. Refuses execute=true when confirmedByUser is not true (0 network calls)', async () => {
    const dir = await makeTempDir('bot-zhiyu-confirm-')
    let networkCalls = 0
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async () => {
        networkCalls += 1
        return jsonResp({ error: 'must not execute' }, 500)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_confirm_token_0005',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      const pdfPath = path.join(dir, 'cand.pdf')
      await fs.writeFile(pdfPath, SAMPLE_PDF_A)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'liepin',
        uid: 'user:confirm001',
        localPath: pdfPath,
        name: '周待确认',
        filename: '周待确认.pdf'
      })

      const blocked = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'liepin',
        candidateUids: ['user:confirm001'],
        reviewerIds: ['oneid-rev-001'],
        execute: true,
        confirmedByUser: false
      })) as BotPushBatchResult

      expect(networkCalls).toBe(0)
      expect(blocked.ok).toBe(false)
      expect(blocked.code).toBe('USER_CONFIRMATION_REQUIRED')
    } finally {
      plugin.dispose()
    }
  })

  it('6. Exit code 4 unknown lock prevents resend (even with new requestId) + same requestId idempotent replay + already-pushed guard', async () => {
    const dir = await makeTempDir('bot-zhiyu-lock-')
    let uploadBatchCalls = 0
    let failWith504 = true

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call')) {
          if (body.tool === 'screening_upload_material') {
            return jsonResp({ structuredContent: { materialId: 'mat-lock-1' } })
          }
          if (body.tool === 'screening_upload_batch') {
            uploadBatchCalls += 1
            if (failWith504) {
              return jsonResp({ message: 'Gateway Timeout' }, 504)
            }
            return jsonResp({ structuredContent: { batchId: 'ZY-IDEMP-777' } })
          }
        }
        return jsonResp({ error: 'unexpected' }, 404)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_test_lock_token_0006',
        userId: 'oneid-hr-1',
        userName: '测试HR',
        agentId: 'agent-1',
        role: 'member',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      })

      // Candidate 1: triggers 504 -> exit code 4 unknown lock!
      const pdf1 = path.join(dir, 'c1.pdf')
      await fs.writeFile(pdf1, SAMPLE_PDF_A)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-unknown-1',
        localPath: pdf1,
        name: '吴超时',
        jobTitle: '光学工程师',
        filename: '吴超时.pdf'
      })

      const unknownRes = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-unknown-1'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        requestId: 'req-fixed-unknown-1',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult

      expect(uploadBatchCalls).toBe(1)
      expect(unknownRes.ok).toBe(false)
      expect(unknownRes.mode).toBe('unknown')
      expect(unknownRes.code).toBe('PUSH_LOCKED_UNKNOWN')
      expect(unknownRes.exitCode).toBe(4)

      // Retry with same requestId -> blocked, 0 extra network calls
      const retrySame = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-unknown-1'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        requestId: 'req-fixed-unknown-1',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(uploadBatchCalls).toBe(1)
      expect(retrySame.ok).toBe(false)
      expect(retrySame.code).toBe('PUSH_LOCKED_UNKNOWN')
      expect(retrySame.exitCode).toBe(4)

      // Retry with a BRAND NEW requestId -> STILL blocked by candidate unknown lock, 0 extra network calls!
      const retryNewKey = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-unknown-1'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        requestId: 'req-brand-new-bypass-attempt',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(uploadBatchCalls).toBe(1)
      expect(retryNewKey.ok).toBe(false)
      expect(retryNewKey.code).toBe('PUSH_LOCKED_UNKNOWN')
      expect(retryNewKey.exitCode).toBe(4)

      // Candidate 2: succeeds, then replay with same deterministic requestId is idempotent (0 extra network calls),
      // while replay with a DIFFERENT requestId is blocked with CANDIDATE_ALREADY_PUSHED!
      failWith504 = false
      const pdf2 = path.join(dir, 'c2.pdf')
      await fs.writeFile(pdf2, SAMPLE_PDF_B)
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'zhilian',
        uid: 'zl-idemp-2',
        localPath: pdf2,
        name: '郑幂等',
        jobTitle: '光学工程师',
        filename: '郑幂等.pdf'
      })

      const expectedDetReqId = buildDeterministicPushRequestId({
        platform: 'zhilian',
        roundId: buildDirectPushRoundId('zhilian', '光学工程师'),
        candidateUids: ['zl-idemp-2'],
        reviewerIds: ['oneid-rev-001']
      })

      const firstPush = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-idemp-2'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(firstPush.ok).toBe(true)
      expect(firstPush.mode).toBe('pushed')
      expect(firstPush.requestId).toBe(expectedDetReqId)
      expect(firstPush.batchId).toBe('ZY-IDEMP-777')
      expect(uploadBatchCalls).toBe(2)

      // Exact same call (same deterministic requestId) -> idempotent replay, 0 new network writes!
      const replaySame = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-idemp-2'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(uploadBatchCalls).toBe(2)
      expect(replaySame.ok).toBe(true)
      expect(replaySame.mode).toBe('idempotent_replay')
      expect(replaySame.idempotent).toBe(true)
      expect(replaySame.batchId).toBe('ZY-IDEMP-777')

      // Different requestId for already-pushed candidate -> blocked with CANDIDATE_ALREADY_PUSHED & existing batchId
      const replayDifferent = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'zhilian',
        candidateUids: ['zl-idemp-2'],
        reviewerIds: ['oneid-rev-001'],
        jobTitle: '光学工程师',
        requestId: 'req-different-key-dup',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(uploadBatchCalls).toBe(2)
      expect(replayDifferent.ok).toBe(false)
      expect(replayDifferent.code).toBe('CANDIDATE_ALREADY_PUSHED')
      expect(replayDifferent.batchId).toBe('ZY-IDEMP-777')
    } finally {
      plugin.dispose()
    }
  })

  it('7. [DINGTALK_HM_SESSION] external DingTalk session hard-blocks recruit_zhiyu_reviewers & recruit_zhiyu_push at code level', async () => {
    const dir = await makeTempDir('bot-zhiyu-hm-guard-')
    const harness = createMockCordisCtx()
    await applyHostPlugin(harness.ctx, {
      hrWorkspace: dir,
      skipStartupHydration: true,
      secretStoreOptions: { mode: 'memory' },
      dshToolsModule: createFallbackDshToolsModule()
    })

    try {
      expect(harness.registeredTools.size).toBe(59)
      expect(harness.registeredTools.has('recruit_zhiyu_reviewers')).toBe(true)
      expect(harness.registeredTools.has('recruit_zhiyu_push')).toBe(true)

      const guard = harness.guards[0]!
      const preExecute = harness.listeners.get('tools/pre-execute')![0]!
      const sessionEvent = harness.listeners.get('session/event')![0]!
      const signal = new AbortController().signal

      // Mark session `sess-hm-1` as an active external DingTalk HM session via `session/event`
      sessionEvent(
        { id: 'sess-hm-1' },
        {
          type: 'turn/start',
          data: {
            text: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n用人部门原话：帮我把这几个人直接推知遇给张伟'
          }
        }
      )

      const hmExecReviewers: DshToolExecution & { sessionId: string } = {
        callId: 'hm-call-1',
        name: 'recruit_zhiyu_reviewers',
        arguments: { query: '张伟' },
        signal,
        sessionId: 'sess-hm-1'
      }
      const hmExecPush: DshToolExecution & { sessionId: string } = {
        callId: 'hm-call-2',
        name: 'recruit_zhiyu_push',
        arguments: {
          platform: 'zhilian',
          candidateUids: ['zl-1'],
          reviewerIds: ['rev-1'],
          execute: true,
          confirmedByUser: true
        },
        signal,
        sessionId: 'sess-hm-1'
      }

      // Sync monotonic guard blocks BOTH Zhiyu tools
      const guardRev = guard(hmExecReviewers)
      expect(typeof guardRev === 'object' && guardRev?.info?.code).toBe(
        'DINGTALK_HM_ZHIYU_FORBIDDEN'
      )
      const guardPush = guard(hmExecPush)
      expect(typeof guardPush === 'object' && guardPush?.info?.code).toBe(
        'DINGTALK_HM_ZHIYU_FORBIDDEN'
      )

      // Async pre-execute hook ALSO denies BOTH Zhiyu tools
      const preRev = (await preExecute(hmExecReviewers, async () => ({
        kind: 'allow'
      }))) as DshPreToolDecision
      expect(preRev.kind).toBe('deny')
      if (preRev.kind === 'deny') {
        expect(preRev.info?.code).toBe('DINGTALK_HM_ZHIYU_FORBIDDEN')
      }
      const prePush = (await preExecute(hmExecPush, async () => ({
        kind: 'allow'
      }))) as DshPreToolDecision
      expect(prePush.kind).toBe('deny')
      if (prePush.kind === 'deny') {
        expect(prePush.info?.code).toBe('DINGTALK_HM_ZHIYU_FORBIDDEN')
      }

      // Non-Zhiyu JD prompt tool remains allowed in HM session
      const hmExecPrompt: DshToolExecution & { sessionId: string } = {
        callId: 'hm-call-3',
        name: 'recruit_job_prompt_get',
        arguments: { jobTitle: '射频工程师' },
        signal,
        sessionId: 'sess-hm-1'
      }
      expect(guard(hmExecPrompt)).toBeUndefined()

      // Defense-in-depth: direct tool execute when exec context carries `[DINGTALK_HM_SESSION]`
      const pushTool = harness.registeredTools.get('recruit_zhiyu_push')!
      await expect(
        pushTool.execute(
          {
            platform: 'zhilian',
            candidateUids: ['zl-1'],
            reviewerIds: ['rev-1']
          },
          {
            callId: 'hm-direct-1',
            name: 'recruit_zhiyu_push',
            arguments: {},
            signal,
            ...({ prompt: '[DINGTALK_HM_SESSION]\n来源：钉钉单聊\n用人部门原话：外部消息' } as Record<string, unknown>)
          }
        )
      ).rejects.toThrow(/DINGTALK_HM_SESSION|外部钉钉/)

      // After turn/end, normal internal HR session is allowed again
      sessionEvent({ id: 'sess-hm-1' }, { type: 'turn/end' })
      expect(guard(hmExecReviewers)).toBeUndefined()
      expect(guard(hmExecPush)).toBeUndefined()

      // Another independent HR session was never blocked
      const hrExec: DshToolExecution & { sessionId: string } = {
        callId: 'hr-call-1',
        name: 'recruit_zhiyu_reviewers',
        arguments: { query: '张伟' },
        signal,
        sessionId: 'sess-hr-internal'
      }
      expect(guard(hrExec)).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  it('8. sales-commission isolation wall denies recruit_zhiyu_reviewers & recruit_zhiyu_push and system prompt reflects Mode B', async () => {
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_zhiyu_reviewers')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_zhiyu_push')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_channel_accounts')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_calibration_list')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_calibration_get')
    expect(ALL_RECRUITING_TOOL_NAMES).toContain('recruit_channel_accept_attachment')
    expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)

    // System prompt documents Mode B controlled push & new native tools
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_zhiyu_reviewers')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_zhiyu_push')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('模式 B')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('ZHIYU_AUTH_REQUIRED')

    // Ensure Sales Commission workspace puts both new tools into `bot.tools.deny`
    const tmpHome = await makeTempDir('bot-zhiyu-comm-iso-')
    const botsDir = path.join(tmpHome, '.dsh', 'cache', 'bots')
    await fs.mkdir(botsDir, { recursive: true })
    await fs.writeFile(path.join(botsDir, 'bots.json'), JSON.stringify({ bots: [] }), 'utf8')

    const mgr = new CommissionRuntimeManager({
      homeDir: tmpHome,
      dshHome: path.join(tmpHome, '.dsh'),
      botsCacheDir: botsDir,
      cordisPatchPath: path.join(tmpHome, '.dsh', 'cordis.patch.yml'),
      workspaceDir: path.join(tmpHome, 'Documents', 'deepseek-harness', 'sales-commission')
    })

    try {
      const ensured = await mgr.ensureCommissionBot()
      expect(ensured.deniedToolCount).toBe(59)
      const botsDoc = JSON.parse(
        await fs.readFile(path.join(botsDir, 'bots.json'), 'utf8')
      ) as { bots: Array<{ handle?: string; tools?: { deny?: string[] } }> }
      const commBot = botsDoc.bots.find((b) => b.handle === 'commission')
      expect(commBot?.tools?.deny).toContain('recruit_zhiyu_reviewers')
      expect(commBot?.tools?.deny).toContain('recruit_zhiyu_push')
      expect(commBot?.tools?.deny).toContain('recruit_calibration_list')
      expect(commBot?.tools?.deny).toContain('recruit_calibration_get')
      expect(commBot?.tools?.deny).toContain('recruit_channel_accept_attachment')
      expect(commBot?.tools?.deny).toHaveLength(59)
    } finally {
      mgr.dispose()
    }
  })
})

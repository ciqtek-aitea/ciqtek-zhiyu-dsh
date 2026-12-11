import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigStore } from '../src/host/services/config-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import {
  DEFAULT_APPEND_REVISION_REASON,
  ZhiyuClient,
  ZhiyuClientError,
  isDirectPushRoundId
} from '../src/host/services/zhiyu-client.js'
import { buildDirectPushRoundId, createRecruitingHostPlugin } from '../src/host/index.js'
import type { BotPushBatchResult } from '../src/host/index.js'
import type { ReviewRoundFile } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempWorkspace(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-zhiyu-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

async function createSampleAttachment(dir: string, filename: string, content: string) {
  const filePath = path.join(dir, filename)
  await fs.writeFile(filePath, content, 'utf8')
  const sha256 = createHash('sha256').update(content).digest('hex')
  return { filePath, sha256 }
}

async function seedRound(
  configStore: ConfigStore,
  roundId: string,
  attachmentOverride: Partial<ReviewRoundFile['candidates'][0]['attachment']>
) {
  await configStore.writeRound({
    schemaVersion: 1,
    platform: 'liepin',
    roundId,
    jobContext: {
      key: 'job-industrial-sw',
      title: '高级工业软件工程师',
      recruitmentType: 'social'
    },
    updatedAt: new Date().toISOString(),
    candidates: [
      {
        uid: 'lp-cand-001',
        name: '林晓峰',
        decision: 'recommend',
        score: 89,
        summary: '7年 C++/Qt 上位机研发经验',
        evidence: [{ claim: '上位机主程', sourceQuote: '主导扫描控制软件重构' }],
        gaps: [],
        draftReason: '高度匹配',
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: null,
          sha256: null,
          filename: '猎聘-林晓峰.pdf',
          ...attachmentOverride
        },
        pushState: { status: 'not_pushed', requestId: null, batchId: null }
      }
    ]
  })
}

describe('ZhiyuClient (0600 device auth + Policy 2 gate + no chatContacts + exit code 4 lock)', () => {
  it('stores device auth token in 0600 private file and distinguishes same-name reviewers', async () => {
    const ws = await makeTempWorkspace()
    const secretFile = path.join(ws, 'secrets', 'zhiyu.json')
    const configStore = new ConfigStore({ hrWorkspace: ws })
    const secretStore = new SecretStore({ mode: 'file0600', filePath: secretFile })

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (url.endsWith('/api/skill/device/start')) {
        return jsonResponse({
          deviceCode: 'dev-1',
          userCode: 'WXYZ5678',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          interval: 3
        })
      }
      if (url.endsWith('/api/skill/device/poll')) {
        return jsonResponse({
          status: 'approved',
          token: 'sk_screening_dsh_token_1234',
          agentId: 'agent-dsh',
          role: 'member',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          user: { id: 'oneid-hr-1', name: '朱鹏' }
        })
      }
      if (url.endsWith('/api/skill/device/ack')) {
        return jsonResponse({ ok: true })
      }
      if (url.endsWith('/api/skill/call') && body?.tool === 'screening_search_reviewers') {
        return jsonResponse({
          structuredContent: {
            reviewers: [
              {
                userId: '8c12a09e-0001',
                name: '张伟',
                department: '电镜研发一部',
                title: '高级软件经理',
                employeeNo: 'DJ0142'
              },
              {
                userId: '3f77d41b-0002',
                name: '张伟',
                department: '供应链管理部',
                title: '采购主管',
                employeeNo: 'GY0891'
              }
            ]
          }
        })
      }
      return jsonResponse({}, 404)
    })

    const client = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl: fetchMock
    })

    const started = await client.startDeviceAuth('MacBook-HR')
    expect(started.userCode).toBe('WXYZ5678')

    const polled = await client.pollDeviceAuth(started.deviceCode)
    expect(polled.status).toBe('approved')
    expect(polled.authStatus?.tokenPreview).toBe('sk_screening_***1234')

    const stat = await fs.stat(secretFile)
    expect(stat.mode & 0o777).toBe(0o600)

    const reviewers = await client.searchReviewers('张伟')
    expect(reviewers).toHaveLength(2)
    expect(reviewers[0].department).toBe('电镜研发一部')
    expect(reviewers[1].employeeNo).toBe('GY0891')
  })

  it('enforces Policy 2 original attachment gate, forbids chatContacts, and locks permanently on exit code 4', async () => {
    const ws = await makeTempWorkspace()
    const configStore = new ConfigStore({ hrWorkspace: ws })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_screening_test_9999',
      userId: 'u-1',
      userName: 'HR',
      agentId: 'a-1',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    // 1. Missing attachment -> hard blocked with 0 fetch calls
    const spyFetch = vi.fn()
    const blockedClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl: spyFetch
    })
    await seedRound(configStore, 'r-no-att', {
      kind: 'none',
      verified: false,
      localPath: null,
      sha256: null,
      filename: null
    })
    await expect(
      blockedClient.pushBatch({
        roundId: 'r-no-att',
        platform: 'liepin',
        candidateUids: ['lp-cand-001'],
        reviewerIds: ['rev-1'],
        account: 'HR',
        confirmedByUser: true
      })
    ).rejects.toMatchObject({ code: 'ORIGINAL_ATTACHMENT_REQUIRED' })
    expect(spyFetch).not.toHaveBeenCalled()

    // 2. Valid attachment -> verify no chatContacts, then simulate timeout -> exit code 4 lock -> empty reconcile stays locked -> match succeeds
    const att = await createSampleAttachment(ws, 'lin.pdf', '%PDF-1.7 valid')
    await seedRound(configStore, 'r-lock', {
      kind: 'original_attachment',
      verified: true,
      localPath: att.filePath,
      sha256: att.sha256,
      filename: '猎聘-林晓峰.pdf'
    })

    let capturedBatchArgs: Record<string, unknown> | null = null
    let remoteBatches: Array<Record<string, unknown>> = []

    const client = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          tool: string
          arguments: Record<string, unknown>
        }
        if (body.tool === 'screening_upload_material') {
          return jsonResponse({ structuredContent: { materialId: 'mat-1' } })
        }
        if (body.tool === 'screening_upload_batch') {
          capturedBatchArgs = body.arguments
          return jsonResponse({ message: 'Gateway Timeout' }, 504)
        }
        if (body.tool === 'screening_list_batches') {
          return jsonResponse({ structuredContent: { batches: remoteBatches } })
        }
        return jsonResponse({}, 404)
      }
    })

    let caught: unknown = null
    try {
      await client.pushBatch({
        roundId: 'r-lock',
        platform: 'liepin',
        candidateUids: ['lp-cand-001'],
        reviewerIds: ['rev-1'],
        account: 'HR',
        confirmedByUser: true,
        requestId: 'req-fixed-4'
      })
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(ZhiyuClientError)
    expect((caught as ZhiyuClientError).exitCode).toBe(4)

    // Verify payload had visualReviewed=true and NEVER chatContacts
    const batch = (capturedBatchArgs as unknown as { batch: Record<string, unknown> }).batch
    const candidates = batch.candidates as Array<Record<string, unknown>>
    expect(candidates[0].visualReviewed).toBe(true)
    expect('chatContacts' in candidates[0]).toBe(false)

    // Empty reconcile NEVER unlocks
    const recEmpty = await client.reconcilePushTransaction('req-fixed-4')
    expect(recEmpty.matched).toBe(false)
    expect(recEmpty.transaction.status).toBe('unknown')
    expect(recEmpty.transaction.locked).toBe(true)

    await expect(
      client.pushBatch({
        roundId: 'r-lock',
        platform: 'liepin',
        candidateUids: ['lp-cand-001'],
        reviewerIds: ['rev-1'],
        account: 'HR',
        confirmedByUser: true,
        requestId: 'req-new-forbidden'
      })
    ).rejects.toMatchObject({ code: 'CANDIDATE_PUSH_LOCKED_UNKNOWN' })

    // Matched reconcile transitions to succeeded
    remoteBatches = [
      {
        batchId: 'ZY-MATCH-77',
        requestId: 'req-fixed-4',
        platform: 'liepin',
        title: '猎聘批次'
      }
    ]
    const recMatched = await client.reconcilePushTransaction('req-fixed-4')
    expect(recMatched.matched).toBe(true)
    expect(recMatched.transaction.status).toBe('succeeded')
    expect(recMatched.transaction.batchId).toBe('ZY-MATCH-77')
  })

  it('derives unique Beijing-dated sourceRunId per direct-push request, reuses sourceRunId on same-requestId retry, and keeps already-pushed lock', async () => {
    const ws = await makeTempWorkspace()
    const configStore = new ConfigStore({ hrWorkspace: ws })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_screening_direct_push_test_0001',
      userId: 'u-zongying',
      userName: '宗莹',
      agentId: 'a-zongying',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    const directRoundId = buildDirectPushRoundId('boss', '服务工程师（电镜）-武汉')
    expect(isDirectPushRoundId(directRoundId)).toBe(true)

    const att1 = await createSampleAttachment(ws, 'cand-593357483.pdf', '%PDF-1.7 cand-1')
    const att2 = await createSampleAttachment(ws, 'cand-537316328.pdf', '%PDF-1.7 cand-2')
    const att3 = await createSampleAttachment(ws, 'cand-791648649.pdf', '%PDF-1.7 cand-3')

    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'boss',
      roundId: directRoundId,
      jobContext: {
        key: directRoundId,
        title: '服务工程师（电镜）-武汉'
      },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: '593357483',
          name: '候选人甲',
          platform: 'boss',
          decision: 'recommend',
          score: 85,
          summary: '电镜装机维护经验',
          evidence: [],
          gaps: [],
          draftReason: '直推 1',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: att1.filePath,
            sha256: att1.sha256,
            filename: 'cand-593357483.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: '537316328',
          name: '候选人乙',
          platform: 'boss',
          decision: 'recommend',
          score: 88,
          summary: '售后技术支持',
          evidence: [],
          gaps: [],
          draftReason: '直推 2',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: att2.filePath,
            sha256: att2.sha256,
            filename: 'cand-537316328.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: '791648649',
          name: '吴春强',
          platform: 'boss',
          decision: 'recommend',
          score: 90,
          summary: '电镜维修背景',
          evidence: [],
          gaps: [],
          draftReason: '直推 3',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: att3.filePath,
            sha256: att3.sha256,
            filename: 'cand-791648649.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    // Simulate Zhiyu backend strict uniqueness on (platform, sourceRunId, account)
    const seenRunKeys = new Set<string>()
    const capturedCalls: Array<Record<string, unknown>> = []
    let failThirdOnce = true

    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-11T06:16:00.000Z')) // Beijing 2026-12-11 14:16

      const client = new ZhiyuClient({
        origin: 'https://zhiyu.ciqtek.com',
        secretStore,
        configStore,
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            tool: string
            arguments: Record<string, unknown>
          }
          if (body.tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: `mat-${capturedCalls.length + 1}` } })
          }
          if (body.tool === 'screening_upload_batch') {
            capturedCalls.push(body.arguments)
            const batch = body.arguments.batch as Record<string, unknown>
            const runKey = `${String(batch.platform)}|${String(batch.sourceRunId)}|${String(batch.account)}`
            if (!body.arguments.appendTo && seenRunKeys.has(runKey)) {
              return jsonResponse({
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 409,
                      code: 'SOURCE_ROUND_EXISTS',
                      message: '同一提交人的来源轮次已存在，请用appendTo补充原批次'
                    })
                  }
                ]
              })
            }
            if (body.arguments.requestId === 'dsh-push-retry-0000cafe' && failThirdOnce) {
              failThirdOnce = false
              return jsonResponse({
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 400,
                      code: 'TEMP_VALIDATION_ERROR',
                      message: '模拟首次 400 失败'
                    })
                  }
                ]
              })
            }
            seenRunKeys.add(runKey)
            return jsonResponse({
              structuredContent: { batchId: `batch_${seenRunKeys.size}` }
            })
          }
          return jsonResponse({}, 404)
        }
      })

      // 1st direct push (candidate 1, reviewer A)
      const push1 = await client.pushBatch({
        roundId: directRoundId,
        platform: 'boss',
        candidateUids: ['593357483'],
        reviewerIds: ['rev-A'],
        account: '宗莹BOSS',
        confirmedByUser: true,
        requestId: 'dsh-push-first-1111aaaa'
      })
      expect(push1.transaction.batchId).toBe('batch_1')
      expect(push1.transaction.sourceRunId).toBe(`${directRoundId}-20261211-1111aaaa`)
      expect(push1.transaction.appendTo).toBeNull()
      expect(capturedCalls[0]?.appendTo).toBeUndefined()

      // 2nd direct push on SAME job (candidate 2, reviewer B) -> distinct sourceRunId, NO 409!
      const push2 = await client.pushBatch({
        roundId: directRoundId,
        platform: 'boss',
        candidateUids: ['537316328'],
        reviewerIds: ['rev-B'],
        account: '宗莹BOSS',
        confirmedByUser: true,
        requestId: 'dsh-push-second-2222bbbb'
      })
      expect(push2.transaction.batchId).toBe('batch_2')
      expect(push2.transaction.sourceRunId).toBe(`${directRoundId}-20261211-2222bbbb`)
      expect(push2.transaction.sourceRunId).not.toBe(push1.transaction.sourceRunId)
      expect(capturedCalls[1]?.appendTo).toBeUndefined()

      // 3rd direct push (吴春强 791648649, reviewer 93ab8d7e): fails once with 400, then retries next Beijing day with SAME requestId -> MUST reuse exact original sourceRunId!
      await expect(
        client.pushBatch({
          roundId: directRoundId,
          platform: 'boss',
          candidateUids: ['791648649'],
          reviewerIds: ['93ab8d7e'],
          account: '宗莹BOSS',
          confirmedByUser: true,
          requestId: 'dsh-push-retry-0000cafe'
        })
      ).rejects.toMatchObject({ code: 'TEMP_VALIDATION_ERROR' })

      vi.setSystemTime(new Date('2026-12-12T02:00:00.000Z')) // Next Beijing day
      const push3Retry = await client.pushBatch({
        roundId: directRoundId,
        platform: 'boss',
        candidateUids: ['791648649'],
        reviewerIds: ['93ab8d7e'],
        account: '宗莹BOSS',
        confirmedByUser: true,
        requestId: 'dsh-push-retry-0000cafe'
      })
      expect(push3Retry.transaction.batchId).toBe('batch_3')
      expect(push3Retry.transaction.sourceRunId).toBe(`${directRoundId}-20261211-0000cafe`)
      const thirdFirstAttemptBatch = capturedCalls[2]?.batch as Record<string, unknown>
      const thirdRetryAttemptBatch = capturedCalls[3]?.batch as Record<string, unknown>
      expect(thirdRetryAttemptBatch.sourceRunId).toBe(thirdFirstAttemptBatch.sourceRunId)
      expect(thirdRetryAttemptBatch.sourceBatchId).toBe(thirdFirstAttemptBatch.sourceBatchId)

      // Already-pushed candidate 593357483 MUST STILL be blocked with 0 extra network writes
      const callsBeforeDuplicate = capturedCalls.length
      await expect(
        client.pushBatch({
          roundId: directRoundId,
          platform: 'boss',
          candidateUids: ['593357483'],
          reviewerIds: ['rev-C'],
          account: '宗莹BOSS',
          confirmedByUser: true
        })
      ).rejects.toMatchObject({ code: 'CANDIDATE_ALREADY_PUSHED' })
      expect(capturedCalls).toHaveLength(callsBeforeDuplicate)
    } finally {
      vi.useRealTimers()
    }
  })

  it('auto-appends same Beijing day pushes for real sourcing rounds and auto-splits across Beijing days without appendTo', async () => {
    const ws = await makeTempWorkspace()
    const configStore = new ConfigStore({ hrWorkspace: ws })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_screening_real_round_test_0002',
      userId: 'u-hr',
      userName: '测试HR',
      agentId: 'a-hr',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    const realRoundId = 'boss-round-20261211-01'
    expect(isDirectPushRoundId(realRoundId)).toBe(false)

    const attA = await createSampleAttachment(ws, 'a.pdf', '%PDF-1.7 cand-A')
    const attB = await createSampleAttachment(ws, 'b.pdf', '%PDF-1.7 cand-B')
    const attC = await createSampleAttachment(ws, 'c.pdf', '%PDF-1.7 cand-C')
    const attD = await createSampleAttachment(ws, 'd.pdf', '%PDF-1.7 cand-D')

    await configStore.writeRound({
      schemaVersion: 1,
      platform: 'boss',
      roundId: realRoundId,
      jobContext: {
        key: 'job-sem-service',
        title: '服务工程师（电镜）-武汉',
        recruitmentType: 'social'
      },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: 'cand-A',
          name: '候选人A',
          platform: 'boss',
          decision: 'recommend',
          score: 88,
          summary: 'A',
          evidence: [],
          gaps: [],
          draftReason: '推荐A',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: attA.filePath,
            sha256: attA.sha256,
            filename: 'a.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'cand-B',
          name: '候选人B',
          platform: 'boss',
          decision: 'recommend',
          score: 86,
          summary: 'B',
          evidence: [],
          gaps: [],
          draftReason: '推荐B',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: attB.filePath,
            sha256: attB.sha256,
            filename: 'b.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'cand-C',
          name: '候选人C',
          platform: 'boss',
          decision: 'recommend',
          score: 84,
          summary: 'C',
          evidence: [],
          gaps: [],
          draftReason: '推荐C',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: attC.filePath,
            sha256: attC.sha256,
            filename: 'c.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        },
        {
          uid: 'cand-D',
          name: '候选人D',
          platform: 'boss',
          decision: 'recommend',
          score: 91,
          summary: 'D',
          evidence: [],
          gaps: [],
          draftReason: '推荐D',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: attD.filePath,
            sha256: attD.sha256,
            filename: 'd.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    const capturedArgs: Array<Record<string, unknown>> = []
    let failSecondOnce = true

    vi.useFakeTimers()
    try {
      // Beijing 2026-12-11 23:50 (UTC 2026-12-11T15:50:00Z)
      vi.setSystemTime(new Date('2026-12-11T15:50:00.000Z'))

      const client = new ZhiyuClient({
        origin: 'https://zhiyu.ciqtek.com',
        secretStore,
        configStore,
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body)) as {
            tool: string
            arguments: Record<string, unknown>
          }
          if (body.tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: `mat-${capturedArgs.length + 1}` } })
          }
          if (body.tool === 'screening_upload_batch') {
            capturedArgs.push(body.arguments)
            if (body.arguments.requestId === 'req-real-append-2222bbbb' && failSecondOnce) {
              failSecondOnce = false
              return jsonResponse({
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ error: 400, code: 'TRANSIENT_400', message: '暂态失败' })
                  }
                ]
              })
            }
            const appendTarget =
              typeof body.arguments.appendTo === 'string' ? body.arguments.appendTo : null
            return jsonResponse({
              structuredContent: {
                batchId: appendTarget ?? `batch_real_${capturedArgs.length}`
              }
            })
          }
          return jsonResponse({}, 404)
        }
      })

      // 1. First push on Beijing 2026-12-11
      const first = await client.pushBatch({
        roundId: realRoundId,
        platform: 'boss',
        candidateUids: ['cand-A'],
        reviewerIds: ['rev-1'],
        account: '宗莹BOSS',
        title: 'BOSS直聘-服务工程师-首推标题',
        confirmedByUser: true,
        requestId: 'req-real-first-1111aaaa'
      })
      expect(first.transaction.batchId).toBe('batch_real_1')
      expect(first.transaction.sourceRunId).toBe(realRoundId)
      expect(first.transaction.appendTo).toBeNull()
      expect(capturedArgs[0]?.appendTo).toBeUndefined()

      // 2. Second push on SAME Beijing day (2026-12-11 23:55) -> auto appendTo + revisionReason + original sourceBatchId/sourceRunId/title!
      vi.setSystemTime(new Date('2026-12-11T15:55:00.000Z'))
      await expect(
        client.pushBatch({
          roundId: realRoundId,
          platform: 'boss',
          candidateUids: ['cand-B'],
          reviewerIds: ['rev-1'],
          account: '宗莹BOSS',
          title: '用户误改的新标题',
          confirmedByUser: true,
          requestId: 'req-real-append-2222bbbb'
        })
      ).rejects.toMatchObject({ code: 'TRANSIENT_400' })

      // Verify persisted PushTransaction recorded appendTo so same-requestId retry stays 100% consistent
      const failedAppendTx = await configStore.readPushTransaction('req-real-append-2222bbbb')
      expect(failedAppendTx?.appendTo).toBe('batch_real_1')
      expect(failedAppendTx?.sourceBatchId).toBe(first.transaction.sourceBatchId)
      expect(failedAppendTx?.sourceRunId).toBe(first.transaction.sourceRunId)
      expect(failedAppendTx?.title).toBe('BOSS直聘-服务工程师-首推标题')

      const second = await client.pushBatch({
        roundId: realRoundId,
        platform: 'boss',
        candidateUids: ['cand-B'],
        reviewerIds: ['rev-1'],
        account: '宗莹BOSS',
        title: '再次传入不同标题',
        confirmedByUser: true,
        requestId: 'req-real-append-2222bbbb'
      })
      expect(second.transaction.batchId).toBe('batch_real_1')
      expect(second.transaction.appendTo).toBe('batch_real_1')
      const appendCall = capturedArgs[2]!
      const appendBatch = appendCall.batch as Record<string, unknown>
      expect(appendCall.appendTo).toBe('batch_real_1')
      expect(appendBatch.revisionReason).toBe(DEFAULT_APPEND_REVISION_REASON)
      expect(appendBatch.sourceBatchId).toBe(first.transaction.sourceBatchId)
      expect(appendBatch.sourceRunId).toBe(first.transaction.sourceRunId)
      expect(appendBatch.title).toBe('BOSS直聘-服务工程师-首推标题')

      // 3. Cross Beijing midnight -> Beijing 2026-12-12 00:05 (UTC 2026-12-11T16:05:00Z): MUST NOT appendTo; derive new dated sourceRunId & sourceBatchId!
      vi.setSystemTime(new Date('2026-12-11T16:05:00.000Z'))
      const third = await client.pushBatch({
        roundId: realRoundId,
        platform: 'boss',
        candidateUids: ['cand-C'],
        reviewerIds: ['rev-1'],
        account: '宗莹BOSS',
        title: '次日新批次标题',
        confirmedByUser: true,
        requestId: 'req-real-nextday-3333cccc'
      })
      const crossDayCall = capturedArgs[3]!
      const crossDayBatch = crossDayCall.batch as Record<string, unknown>
      expect(crossDayCall.appendTo).toBeUndefined()
      expect(crossDayBatch.revisionReason).toBeUndefined()
      expect(crossDayBatch.sourceRunId).toBe(`${realRoundId}-20261212-3333cccc`)
      expect(crossDayBatch.sourceBatchId).not.toBe(first.transaction.sourceBatchId)
      expect(crossDayBatch.title).toBe('次日新批次标题')
      expect(third.transaction.appendTo).toBeNull()
      expect(third.transaction.batchId).toBe('batch_real_4')

      // 4. Another push STILL on Beijing 2026-12-12 (09:30) -> auto-appends to Day 2 batch (batch_real_4), NOT Day 1, and honors custom revisionReason!
      vi.setSystemTime(new Date('2026-12-12T01:30:00.000Z'))
      const fourth = await client.pushBatch({
        roundId: realRoundId,
        platform: 'boss',
        candidateUids: ['cand-D'],
        reviewerIds: ['rev-2'],
        account: '宗莹BOSS',
        revisionReason: '次日上午补充高匹配人选',
        confirmedByUser: true,
        requestId: 'req-real-day2-append-4444dddd'
      })
      const day2AppendCall = capturedArgs[4]!
      const day2AppendBatch = day2AppendCall.batch as Record<string, unknown>
      expect(day2AppendCall.appendTo).toBe('batch_real_4')
      expect(day2AppendBatch.revisionReason).toBe('次日上午补充高匹配人选')
      expect(day2AppendBatch.sourceBatchId).toBe(third.transaction.sourceBatchId)
      expect(day2AppendBatch.sourceRunId).toBe(`${realRoundId}-20261212-3333cccc`)
      expect(day2AppendBatch.title).toBe('次日新批次标题')
      expect(fourth.transaction.appendTo).toBe('batch_real_4')
      expect(fourth.transaction.batchId).toBe('batch_real_4')
    } finally {
      vi.useRealTimers()
    }
  })

  it('supports consecutive same-job direct pushes via HTTP API and Bot tool without SOURCE_ROUND_EXISTS 409', async () => {
    const ws = await makeTempWorkspace()
    const seenRunKeys = new Set<string>()
    const recordedRunIds: string[] = []

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: ws,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call')) {
          if (body.tool === 'screening_upload_material') {
            return jsonResponse({ structuredContent: { materialId: `mat-${recordedRunIds.length + 1}` } })
          }
          if (body.tool === 'screening_upload_batch') {
            const batch = body.arguments.batch as Record<string, unknown>
            const runId = String(batch.sourceRunId)
            const key = `${String(batch.platform)}|${runId}|${String(batch.account)}`
            if (seenRunKeys.has(key)) {
              return jsonResponse({
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      error: 409,
                      code: 'SOURCE_ROUND_EXISTS',
                      message: '同一提交人的来源轮次已存在，请用appendTo补充原批次'
                    })
                  }
                ]
              })
            }
            seenRunKeys.add(key)
            recordedRunIds.push(runId)
            return jsonResponse({ structuredContent: { batchId: `batch_e2e_${recordedRunIds.length}` } })
          }
        }
        return jsonResponse({}, 404)
      }
    })

    try {
      await plugin.secretStore.setZhiyuCredential({
        origin: plugin.zhiyuClient.getOrigin(),
        token: 'sk_screening_e2e_direct_push_0003',
        userId: 'u-zy',
        userName: '宗莹',
        agentId: 'a-zy',
        role: 'member',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      })

      const pdf1 = path.join(ws, 'u1.pdf')
      const pdf2 = path.join(ws, 'u2.pdf')
      await fs.writeFile(pdf1, '%PDF-1.7 candidate 1')
      await fs.writeFile(pdf2, '%PDF-1.7 candidate 2')

      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: '593357483',
        localPath: pdf1,
        name: '候选人1',
        jobTitle: '服务工程师（电镜）-武汉',
        filename: '候选人1.pdf',
        sourcingChannel: 'im'
      })
      await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid: '791648649',
        localPath: pdf2,
        name: '吴春强',
        jobTitle: '服务工程师（电镜）-武汉',
        filename: '吴春强.pdf',
        sourcingChannel: 'im'
      })

      const sharedDirectRoundId = buildDirectPushRoundId('boss', '服务工程师（电镜）-武汉')

      // Push 1 via HTTP API (Calibration Studio click)
      const httpRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/zhiyu/push',
        body: {
          roundId: sharedDirectRoundId,
          platform: 'boss',
          candidateUids: ['593357483'],
          reviewerIds: ['rev-1'],
          account: '宗莹BOSS',
          jobTitle: '服务工程师（电镜）-武汉',
          confirmedByUser: true
        }
      })
      expect(httpRes.status).toBe(200)

      // Push 2 via Bot tool (recruit_zhiyu_push) on the SAME job & different reviewer -> succeeds with distinct sourceRunId!
      const botPreview = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'boss',
        candidateUids: ['791648649'],
        reviewerIds: ['93ab8d7e'],
        jobTitle: '服务工程师（电镜）-武汉',
        account: '宗莹BOSS',
        execute: false
      })) as BotPushBatchResult
      expect(botPreview.ok).toBe(true)
      expect(botPreview.canExecute).toBe(true)
      expect(botPreview.roundId).toBe(sharedDirectRoundId)

      const botPush = (await plugin.toolRegistry.invokeTool('recruit_zhiyu_push', {
        platform: 'boss',
        candidateUids: ['791648649'],
        reviewerIds: ['93ab8d7e'],
        jobTitle: '服务工程师（电镜）-武汉',
        account: '宗莹BOSS',
        execute: true,
        confirmedByUser: true
      })) as BotPushBatchResult
      expect(botPush.ok).toBe(true)
      expect(botPush.mode).toBe('pushed')
      expect(botPush.batchId).toBe('batch_e2e_2')

      expect(recordedRunIds).toHaveLength(2)
      expect(recordedRunIds[0]).not.toBe(recordedRunIds[1])
      expect(recordedRunIds[0]).toMatch(new RegExp(`^${sharedDirectRoundId}-\\d{8}-[A-Za-z0-9]+$`))
      expect(recordedRunIds[1]).toMatch(new RegExp(`^${sharedDirectRoundId}-\\d{8}-[A-Za-z0-9]+$`))

      // Re-pushing candidate 1 via HTTP API is still blocked with CANDIDATE_ALREADY_PUSHED
      const dupRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/zhiyu/push',
        body: {
          roundId: sharedDirectRoundId,
          platform: 'boss',
          candidateUids: ['593357483'],
          reviewerIds: ['93ab8d7e'],
          account: '宗莹BOSS',
          jobTitle: '服务工程师（电镜）-武汉',
          confirmedByUser: true
        }
      })
      expect(dupRes.status).toBe(400)
      expect((dupRes.body as { error?: { code?: string } }).error?.code).toBe(
        'CANDIDATE_ALREADY_PUSHED'
      )
    } finally {
      await plugin.dispose()
    }
  })
})

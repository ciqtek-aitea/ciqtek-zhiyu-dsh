import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import type { CaptureBatchListResponse, ReviewRoundFile } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'item-358-mobile-bridge-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('Item #358 E-358-08 (Host Bridge): RecruitingMobileBridge Zhiyu feedback sync, sanitization & 401-in-200 contract', () => {
  it('advertises zhiyu_feedback feature, serves sanitized zhiyuScreening across batches/talent-pool/detail, logs PII-free audit, and wraps Zhiyu 401 inside HTTP 200', async () => {
    const dir = await makeTempDir()
    let simulateZhiyu401 = false

    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/api/skill/call')) {
        if (simulateZhiyu401) {
          return new Response(
            JSON.stringify({ code: 'ZHIYU_AUTH_REQUIRED', message: 'token expired' }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          )
        }
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as {
          tool?: string
          arguments?: { batchId?: string }
        }
        if (parsedBody.tool === 'screening_get_batch') {
          return new Response(
            JSON.stringify({
              structuredContent: {
                batch: { id: 'zy-mob-1', title: '嵌入式研发批次' },
                candidates: [
                  {
                    id: 'rc-1',
                    uid: 'boss:m-cand-1',
                    name: '张量产',
                    reviews: [
                      {
                        id: 'rev-1',
                        reviewerId: 'u-1',
                        reviewerName: '张总监',
                        status: 'interview',
                        note: '量产经验很扎实，联系方式 13812345678 / test@example.com 请尽快约面',
                        updatedAt: '2026-12-17T07:30:00.000Z'
                      },
                      {
                        id: 'rev-2',
                        reviewerId: 'u-2',
                        reviewerName: '陈明',
                        status: 'hold',
                        note: '薪资预期再确认',
                        updatedAt: '2026-12-17T07:20:00.000Z'
                      }
                    ]
                  }
                ]
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (parsedBody.tool === 'screening_batch_feedback') {
          return new Response(JSON.stringify({ structuredContent: { hasFeedback: false } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        }
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    }) as unknown as typeof globalThis.fetch

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      fetchImpl
    })

    // Seed Zhiyu token in SecretStore + pushed candidate in TalentPool + PushTransaction + CaptureBatch
    await host.secretStore.setZhiyuCredential({
      origin: host.zhiyuClient.getOrigin(),
      token: 'sk_screening_test_secret_token_do_not_leak',
      userId: 'hr-mob-1',
      name: 'HR Mobile',
      savedAt: '2026-12-17T06:00:00.000Z'
    })

    const round: ReviewRoundFile = {
      schemaVersion: 1,
      roundId: 'round-mob-1',
      platform: 'boss',
      createdAt: '2026-12-17T06:00:00.000Z',
      updatedAt: '2026-12-17T06:00:00.000Z',
      jobContext: { key: 'boss:101', title: '嵌入式软件工程师' },
      candidates: [
        {
          uid: 'boss:m-cand-1',
          name: '张量产',
          decision: 'recommend',
          score: 91,
          summary: '量产驱动专家',
          evidence: [{ claim: 'Linux 驱动量产', sourceQuote: '量产3代仪器' }],
          gaps: [],
          draftReason: '',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: path.join(dir, 'fake.pdf'),
            sha256: 'a'.repeat(64),
            filename: 'resume.pdf'
          },
          pushState: {
            status: 'succeeded',
            requestId: 'req-mob-1',
            batchId: 'zy-mob-1'
          },
          jobKey: 'boss:101',
          jobTitle: '嵌入式软件工程师',
          platform: 'boss'
        }
      ]
    }
    await host.configStore.writeRound(round)
    await host.talentPoolStore.recordRoundEvaluations(round)
    await host.captureBatchStore.recordReviewBatch({
      platform: 'boss',
      roundId: round.roundId,
      jobKey: round.jobContext.key,
      jobTitle: round.jobContext.title,
      candidates: round.candidates
    })
    await host.configStore.savePushTransaction({
      requestId: 'req-mob-1',
      roundId: 'round-mob-1',
      platform: 'boss',
      sourceBatchId: 'src-batch-1',
      sourceRunId: 'src-run-1',
      account: 'default',
      candidateUids: ['boss:m-cand-1'],
      reviewerIds: ['u-1'],
      materialIds: { 'boss:m-cand-1': 'mat-1' },
      title: '嵌入式软件工程师',
      status: 'succeeded',
      locked: false,
      batchId: 'zy-mob-1',
      batchUrl: 'https://zhiyu.ciqtek.com/batches/zy-mob-1',
      reconciledAt: null,
      lastError: null,
      createdAt: '2026-12-17T06:10:00.000Z',
      updatedAt: '2026-12-17T06:10:00.000Z'
    })

    const desc = await host.mobileBridge.start()
    const base = `http://127.0.0.1:${desc.port}`
    const headers = {
      'x-recruiting-internal-token': desc.token,
      'x-recruiting-device-id': 'dev-iphone-1',
      'x-ciqtek-oneid-sub': 'sub-hr-1',
      'content-type': 'application/json'
    }

    try {
      // 1. Health declares zhiyu_feedback feature
      const healthRes = await fetch(`${base}/recruiting-mobile/health`, { headers })
      expect(healthRes.status).toBe(200)
      const healthJson = (await healthRes.json()) as {
        bridgeVersion: number
        features: string[]
      }
      expect(healthJson.bridgeVersion).toBe(1)
      expect(healthJson.features).toContain('zhiyu_feedback')

      // 2. Sync Zhiyu results via mobile bridge
      const syncRes = await fetch(`${base}/recruiting-mobile/zhiyu/sync-results`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ force: true, batchIds: ['zy-mob-1'] })
      })
      expect(syncRes.status).toBe(200)
      const syncJson = (await syncRes.json()) as {
        ok: boolean
        data: { synced: boolean; degraded: boolean; updatedCandidates: number }
      }
      expect(syncJson.ok).toBe(true)
      expect(syncJson.data.synced).toBe(true)
      expect(syncJson.data.degraded).toBe(false)
      expect(syncJson.data.updatedCandidates).toBe(1)

      // 3. Batches endpoint returns sanitized zhiyuScreening & supports ?zhiyuStatus=interview
      const batchesRes = await fetch(
        `${base}/recruiting-mobile/batches?zhiyuStatus=interview`,
        { headers }
      )
      expect(batchesRes.status).toBe(200)
      const batchesBodyText = await batchesRes.text()
      // Zero token / raw phone / raw email leakage
      expect(batchesBodyText).not.toContain('sk_screening_')
      expect(batchesBodyText).not.toContain('13812345678')
      expect(batchesBodyText).not.toContain('test@example.com')

      const batchesJson = JSON.parse(batchesBodyText) as {
        ok: boolean
        data: CaptureBatchListResponse
      }
      expect(batchesJson.data.zhiyuLastSyncAt).toBeTruthy()
      const cand = batchesJson.data.batches[0]?.candidates[0]
      expect(cand?.zhiyuScreening?.aggregatedStatus).toBe('interview')
      expect(cand?.zhiyuScreening?.reviewerCount).toBe(2)
      expect(cand?.zhiyuScreening?.primaryReviewerName).toBe('张总监')
      expect(cand?.zhiyuScreening?.primaryNote).toContain('量产经验很扎实')

      // 4. Talent pool detail returns sanitized zhiyuScreening
      const detailRes = await fetch(
        `${base}/recruiting-mobile/talent-pool/${encodeURIComponent('boss:m-cand-1')}`,
        { headers }
      )
      expect(detailRes.status).toBe(200)
      const detailJson = (await detailRes.json()) as {
        ok: boolean
        data: { zhiyuScreening?: { aggregatedStatus: string } }
      }
      expect(detailJson.data.zhiyuScreening?.aggregatedStatus).toBe('interview')

      // 5. Zhiyu 401 degradation MUST return HTTP 200 (NEVER 401) & preserve cached snapshot
      simulateZhiyu401 = true
      const degradedRes = await fetch(`${base}/recruiting-mobile/zhiyu/sync-results`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ force: true })
      })
      expect(degradedRes.status).toBe(200)
      const degradedJson = (await degradedRes.json()) as {
        ok: boolean
        data: {
          synced: boolean
          degraded: boolean
          degradedError: { code: string; status: number } | null
        }
      }
      expect(degradedJson.ok).toBe(true)
      expect(degradedJson.data.degraded).toBe(true)
      expect(degradedJson.data.degradedError?.code).toBe('ZHIYU_AUTH_REQUIRED')

      // Cached snapshot still intact after 401!
      const batchesAfter401 = await fetch(`${base}/recruiting-mobile/batches`, { headers })
      const after401Json = (await batchesAfter401.json()) as {
        data: CaptureBatchListResponse
      }
      expect(after401Json.data.batches[0]?.candidates[0]?.zhiyuScreening?.aggregatedStatus).toBe(
        'interview'
      )
      expect(after401Json.data.zhiyuDegradedError?.code).toBe('ZHIYU_AUTH_REQUIRED')

      // 6. Audit log records action=zhiyu_feedback_sync with zero PII
      const auditText = await fs.readFile(host.mobileBridge.getAuditLogPath(), 'utf8')
      expect(auditText).toContain('"action":"zhiyu_feedback_sync"')
      expect(auditText).not.toContain('张量产')
      expect(auditText).not.toContain('13812345678')
      expect(auditText).not.toContain('sk_screening_')
    } finally {
      await host.mobileBridge.close()
      host.dispose()
    }
  })
})

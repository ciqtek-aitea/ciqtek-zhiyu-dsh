import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigStore } from '../src/host/services/config-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient, ZhiyuClientError } from '../src/host/services/zhiyu-client.js'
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
})

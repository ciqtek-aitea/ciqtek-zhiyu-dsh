import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  type DshCordisContext,
  type RecruitingHostPlugin
} from '../src/host/index.js'
import type { CaptureBatchChangeEvent, ReviewRoundFile } from '../src/shared/types.js'

const tempDirs: string[] = []
const activePlugins: RecruitingHostPlugin[] = []

async function makeTempDir(prefix = 'dsh-mobile-bridge-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('RecruitingMobileBridge (E-MC-01, E-MC-02, E-MC-04, E-MC-05)', () => {
  it('E-MC-01: enforces loopback 0600 descriptor, constant-time token 401, strict 8-route whitelist 404, and PID-safe close', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)

    const desc = await plugin.mobileBridge.start()
    expect(desc.version).toBe(1)
    expect(desc.port).toBeGreaterThan(0)
    expect(desc.token).toMatch(/^[a-f0-9]{64}$/)
    expect(desc.pid).toBe(process.pid)

    const descPath = plugin.mobileBridge.getDescriptorPath()
    const rawDesc = JSON.parse(await fs.readFile(descPath, 'utf8')) as typeof desc
    expect(rawDesc.port).toBe(desc.port)
    expect(rawDesc.token).toBe(desc.token)
    expect(rawDesc.pid).toBe(process.pid)
    if (process.platform !== 'win32') {
      const stat = await fs.stat(descPath)
      expect(stat.mode & 0o777).toBe(0o600)
    }

    const base = `http://127.0.0.1:${desc.port}`

    // Missing token -> 401
    const noTok = await fetch(`${base}/recruiting-mobile/health`)
    expect(noTok.status).toBe(401)

    // Wrong token -> 401
    const badTok = await fetch(`${base}/recruiting-mobile/health`, {
      headers: { 'x-recruiting-internal-token': '0'.repeat(64) }
    })
    expect(badTok.status).toBe(401)

    // Valid token on /health -> 200
    const healthRes = await fetch(`${base}/recruiting-mobile/health`, {
      headers: { 'x-recruiting-internal-token': desc.token }
    })
    expect(healthRes.status).toBe(200)
    expect(await healthRes.json()).toEqual({
      ok: true,
      bridgeVersion: 1,
      features: [
        'calibration',
        'zhiyu_push',
        'pdf_stream',
        'beisen_phone_readback',
        'zhiyu_feedback',
        'job_prompts',
        'guarded_start'
      ],
      disabledPlatforms: [],
      enabledPlatforms: ['liepin', 'boss', 'zhilian', '51job'],
      tenant: {
        isExternalTenant: false,
        brandName: '知遇 AI 招聘',
        enableBeisen: true
      }
    })

    // Strict whitelist: all high-risk desktop admin/channel/CLI/commission/relay routes return 404
    const forbiddenRequests: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/channels/liepin/sync-snapshot' },
      { method: 'POST', path: '/recruiting-mobile/channels/liepin/sync-snapshot' },
      { method: 'POST', path: '/cli/update' },
      { method: 'POST', path: '/recruiting-mobile/cli/update' },
      { method: 'GET', path: '/commission/status' },
      { method: 'GET', path: '/recruiting-mobile/commission/status' },
      { method: 'POST', path: '/mobile-relay/pair' },
      { method: 'POST', path: '/recruiting-mobile/mobile-relay/pair' },
      { method: 'GET', path: '/api/recruiting/channels' },
      { method: 'POST', path: '/recruiting-mobile/zhiyu/auth/start' }
    ]

    for (const reqSpec of forbiddenRequests) {
      const res = await fetch(`${base}${reqSpec.path}`, {
        method: reqSpec.method,
        headers: {
          'x-recruiting-internal-token': desc.token,
          'content-type': 'application/json'
        },
        ...(reqSpec.method === 'POST' ? { body: '{}' } : {})
      })
      expect(res.status, `${reqSpec.method} ${reqSpec.path} must return 404`).toBe(404)
    }

    // PID guard: if another process overwrote recruiting-mobile.json, close() must NOT delete it
    await fs.writeFile(
      descPath,
      JSON.stringify({ ...desc, pid: process.pid + 99_999 }, null, 2),
      { mode: 0o600 }
    )
    await plugin.mobileBridge.close()
    await expect(fs.access(descPath)).resolves.toBeUndefined()

    // Restart & close cleanly when owned by current PID -> file IS deleted
    await plugin.mobileBridge.start()
    await expect(fs.access(descPath)).resolves.toBeUndefined()
    await plugin.mobileBridge.close()
    await expect(fs.access(descPath)).rejects.toThrow()
  })

  it('E-MC-02: streams 10MB synthetic PDF with matching SHA-256, honors ETag/If-None-Match 304, and rejects >30MB with 413', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)

    // Build deterministic 10MB synthetic PDF
    const tenMb = 10 * 1024 * 1024
    const pdfBuf = Buffer.alloc(tenMb, 0x41)
    Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'latin1').copy(pdfBuf, 0)
    Buffer.from('\n%%EOF\n', 'latin1').copy(pdfBuf, tenMb - 7)
    const expectedSha = createHash('sha256').update(pdfBuf).digest('hex')

    const pdfPath = path.join(dir, 'large-10mb.pdf')
    await fs.writeFile(pdfPath, pdfBuf)

    await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'cand-10mb',
      localPath: pdfPath,
      name: '大文件候选人',
      jobTitle: '光学工程师',
      filename: 'large-10mb.pdf',
      sourcingChannel: 'im'
    })

    const desc = await plugin.mobileBridge.start()
    const base = `http://127.0.0.1:${desc.port}`
    const authHeaders = { 'x-recruiting-internal-token': desc.token }

    // 1. Stream 10MB PDF and verify SHA-256 + headers
    const res1 = await fetch(`${base}/recruiting-mobile/talent-pool/cand-10mb/attachment`, {
      headers: authHeaders
    })
    expect(res1.status).toBe(200)
    expect(res1.headers.get('content-type')).toBe('application/pdf')
    expect(res1.headers.get('content-length')).toBe(String(tenMb))
    expect(res1.headers.get('content-disposition')).toContain('inline;')
    expect(res1.headers.get('etag')).toBe(`"sha256-${expectedSha}"`)
    expect(res1.headers.get('x-attachment-sha256')).toBe(expectedSha)
    expect(res1.headers.get('cache-control')).toBe('private, no-store')
    expect(res1.headers.get('x-content-type-options')).toBe('nosniff')

    const downloaded = Buffer.from(await res1.arrayBuffer())
    expect(downloaded.byteLength).toBe(tenMb)
    expect(createHash('sha256').update(downloaded).digest('hex')).toBe(expectedSha)

    // 2. If-None-Match exact, weak W/, and comma list -> 304 Not Modified with 0 bytes
    for (const inm of [
      `"sha256-${expectedSha}"`,
      `W/"sha256-${expectedSha}"`,
      `"sha256-deadbeef", W/"sha256-${expectedSha}"`
    ]) {
      const res304 = await fetch(`${base}/recruiting-mobile/talent-pool/cand-10mb/attachment`, {
        headers: {
          ...authHeaders,
          'if-none-match': inm
        }
      })
      expect(res304.status).toBe(304)
      expect(res304.headers.get('etag')).toBe(`"sha256-${expectedSha}"`)
      expect(res304.headers.get('x-attachment-sha256')).toBe(expectedSha)
      expect(res304.headers.get('cache-control')).toBe('private, no-store')
      expect((await res304.arrayBuffer()).byteLength).toBe(0)
    }

    // 3. >30MB attachment returns 413 ATTACHMENT_TOO_LARGE
    const resolved10mb = await plugin.talentPoolStore.resolveArchivedAttachment('cand-10mb', 'zhilian')
    expect(resolved10mb).not.toBeNull()
    // Sparse-truncate archived file to 31MB to test 30MB hard guard without slow disk I/O
    const over30Mb = 31 * 1024 * 1024
    await fs.truncate(resolved10mb!.filePath, over30Mb)

    const res413 = await fetch(`${base}/recruiting-mobile/talent-pool/cand-10mb/attachment`, {
      headers: authHeaders
    })
    expect(res413.status).toBe(413)
    const body413 = (await res413.json()) as { ok: boolean; code: string; error: string }
    expect(body413.ok).toBe(false)
    expect(body413.code).toBe('ATTACHMENT_TOO_LARGE')
    expect(typeof body413.error).toBe('string')
  })

  it('E-MC-04: supports batches filtering without rawResumeText, Liepin alias lookup, round & roundless calibration sync + SSE + PII-free audit log', async () => {
    const dir = await makeTempDir()
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' }
    })
    activePlugins.push(plugin)

    // Seed Candidate 1 (roundId != null, Liepin with alias lp_* <-> user:*)
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        data: {
          candidateId: 'lp_alias_999',
          resumeId: 'res-999',
          source: 'liepin-online-resume',
          detail: {
            resumeDetailVo: {
              encodeUsercId: 'abc1234567890',
              baseInfo: {
                name: '张敏敏感姓名',
                company: '国仪量子合作方',
                title: '高级软件工程师',
                dqName: '合肥'
              },
              workExperiences: [
                {
                  company: '国仪量子合作方',
                  title: '高级软件工程师',
                  startShow: '2021.03',
                  endShow: '至今',
                  duty: '负责核心 C++ 实时控制框架与高频数据采集，手机 13800138000'
                }
              ]
            },
            text: '张敏敏感姓名 13800138000 完整在线简历超长正文'.repeat(40)
          }
        }
      },
      { platform: 'liepin', jobTitle: '软件架构师', sourcingChannel: 'recommend' }
    )

    const round: ReviewRoundFile = {
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-cal-1',
      jobContext: { key: 'job-arch', title: '软件架构师' },
      updatedAt: '2026-12-09T10:00:00.000Z',
      candidates: [
        {
          uid: 'user:abc1234567890',
          name: '张敏敏感姓名',
          decision: 'recommend',
          score: 89,
          summary: '资深 C++ 架构师',
          evidence: [{ claim: 'C++', sourceQuote: '核心 C++ 实时控制框架' }],
          gaps: [],
          draftReason: '推荐面试',
          sourcingChannel: 'recommend',
          rawResumeText: 'SUPER_LONG_RAW_RESUME_SHOULD_BE_STRIPPED_FROM_BATCHES',
          attachment: {
            kind: 'none',
            verified: false,
            localPath: null,
            sha256: null,
            filename: null
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    }
    await plugin.configStore.writeRound(round)
    await plugin.talentPoolStore.recordRoundEvaluations(round)
    await plugin.talentPoolStore.recordCandidateGreeted({
      platform: 'liepin',
      uidHints: ['user:abc1234567890', 'lp_alias_999'],
      jobId: round.jobContext.key,
      jobTitle: round.jobContext.title
    })
    await plugin.captureBatchStore.recordReviewBatch({
      platform: 'liepin',
      roundId: round.roundId,
      jobKey: round.jobContext.key,
      jobTitle: round.jobContext.title,
      candidates: round.candidates
    })

    // Seed Candidate 2 (roundId == null, Zhilian IM with verified PDF)
    const pdfPath = path.join(dir, 'im-cand.pdf')
    await fs.writeFile(pdfPath, Buffer.from('%PDF-1.7\nIM-PDF\n%%EOF\n', 'latin1'))
    await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-im-200',
      localPath: pdfPath,
      name: '李四隐私姓名',
      jobTitle: '射频工程师',
      filename: 'im-cand.pdf',
      sourcingChannel: 'im'
    })
    await plugin.captureBatchStore.recordAttachmentCapture({
      platform: 'zhilian',
      uid: 'zl-im-200',
      jobTitle: '射频工程师',
      sourcingChannel: 'im'
    })

    const batchEvents: CaptureBatchChangeEvent[] = []
    const unsub = plugin.captureBatchStore.subscribe((ev) => batchEvents.push(ev))

    const desc = await plugin.mobileBridge.start()
    const base = `http://127.0.0.1:${desc.port}`
    const headers = {
      'x-recruiting-internal-token': desc.token,
      'x-recruiting-device-id': 'dev-iphone-42',
      'x-ciqtek-oneid-sub': 'oneid-emp-777',
      'content-type': 'application/json'
    }

    // 1. Batches query filtering + unreviewedCount + jobs + stripped rawResumeText
    const batchesAll = (await (
      await fetch(`${base}/recruiting-mobile/batches`, { headers })
    ).json()) as {
      ok: boolean
      data: {
        batches: Array<{ candidates: Array<Record<string, unknown>> }>
        unreviewedCount: number
        jobs: string[]
      }
    }
    expect(batchesAll.ok).toBe(true)
    expect(batchesAll.data.unreviewedCount).toBe(2)
    expect(batchesAll.data.jobs).toContain('软件架构师')
    expect(batchesAll.data.jobs).toContain('射频工程师')
    for (const b of batchesAll.data.batches) {
      for (const c of b.candidates) {
        expect(c.rawResumeText).toBeUndefined()
      }
    }

    const filteredImOrig = (await (
      await fetch(
        `${base}/recruiting-mobile/batches?platform=zhilian&sourceChannel=im&hasOriginal=1&q=${encodeURIComponent('李四')}&limit=1`,
        { headers }
      )
    ).json()) as { ok: boolean; data: { batches: Array<{ candidates: Array<{ uid: string }> }> } }
    expect(filteredImOrig.data.batches).toHaveLength(1)
    expect(filteredImOrig.data.batches[0]!.candidates[0]!.uid).toBe('zl-im-200')

    // 2. Detail lookup resolves Liepin alias lp_alias_999 -> canonical user:abc1234567890
    const detailAlias = (await (
      await fetch(`${base}/recruiting-mobile/talent-pool/lp_alias_999?platform=liepin`, { headers })
    ).json()) as {
      ok: boolean
      data: { profile: { uid: string; name: string }; originalResume: { fullText: string } | null }
    }
    expect(detailAlias.ok).toBe(true)
    expect(detailAlias.data.profile.uid).toBe('user:abc1234567890')
    expect(detailAlias.data.originalResume?.fullText).toContain('张敏敏感姓名')

    // 3. Round calibration writeback (roundId != null)
    const patchRoundRes = await fetch(
      `${base}/recruiting-mobile/rounds/round-cal-1/candidates/${encodeURIComponent('user:abc1234567890')}`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          decision: 'reject',
          humanVerdict: 'false_positive',
          calibrationNote: '核心方向不匹配-含敏感手机号13800138000'
        })
      }
    )
    expect(patchRoundRes.status).toBe(200)

    const updatedRound = await plugin.configStore.readRound('round-cal-1')
    expect(updatedRound.candidates[0]!.humanVerdict).toBe('false_positive')
    expect(updatedRound.candidates[0]!.calibrationNote).toBe('核心方向不匹配-含敏感手机号13800138000')

    // 4. Roundless calibration writeback (roundId == null)
    const patchPoolRes = await fetch(
      `${base}/recruiting-mobile/talent-pool/zl-im-200/calibration`,
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          platform: 'zhilian',
          humanVerdict: 'aligned',
          calibrationNote: '射频经验很稳-绝不能进审计日志'
        })
      }
    )
    expect(patchPoolRes.status).toBe(200)

    // Verify both reflected in batches and unreviewedCount dropped from 2 -> 0
    const batchesAfter = (await (
      await fetch(`${base}/recruiting-mobile/batches`, { headers })
    ).json()) as {
      data: {
        unreviewedCount: number
        batches: Array<{ candidates: Array<{ uid: string; humanVerdict?: string }> }>
      }
    }
    expect(batchesAfter.data.unreviewedCount).toBe(0)
    const allCandsAfter = batchesAfter.data.batches.flatMap((b) => b.candidates)
    expect(allCandsAfter.find((c) => c.uid === 'user:abc1234567890')?.humanVerdict).toBe('false_positive')
    expect(allCandsAfter.find((c) => c.uid === 'zl-im-200')?.humanVerdict).toBe('aligned')

    // Verify SSE batch_update fired for both writes
    expect(batchEvents.length).toBeGreaterThanOrEqual(2)
    expect(batchEvents.every((ev) => ev.type === 'batch_update')).toBe(true)
    unsub()

    // 5. Verify PII-free audit log
    const auditPath = plugin.mobileBridge.getAuditLogPath()
    const rawAudit = await fs.readFile(auditPath, 'utf8')
    if (process.platform !== 'win32') {
      const st = await fs.stat(auditPath)
      expect(st.mode & 0o777).toBe(0o600)
    }
    const lines = rawAudit
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({
      action: 'calibration_round',
      deviceId: 'dev-iphone-42',
      actorSub: 'oneid-emp-777',
      uid: 'user:abc1234567890',
      roundId: 'round-cal-1',
      resultCode: 'ok'
    })
    expect(lines[1]).toMatchObject({
      action: 'calibration_talent_pool',
      deviceId: 'dev-iphone-42',
      actorSub: 'oneid-emp-777',
      uid: 'zl-im-200',
      roundId: null,
      resultCode: 'ok'
    })

    // Strictly zero PII or token in audit log
    expect(rawAudit).not.toContain('张敏敏感姓名')
    expect(rawAudit).not.toContain('李四隐私姓名')
    expect(rawAudit).not.toContain('13800138000')
    expect(rawAudit).not.toContain('绝不能进审计日志')
    expect(rawAudit).not.toContain(desc.token)
  })

  it('E-MC-05: enforces Policy 2 422 gate, surfaces ZHIYU_AUTH_REQUIRED, preserves humanVerdict on push, supports roundId=null, and locks exit code 4', async () => {
    const dir = await makeTempDir()
    let uploadBatchCallCount = 0
    let uploadMaterialCallCount = 0
    let failBatchWith504 = false

    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = String(input)
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        if (url.endsWith('/api/skill/call')) {
          if (body.tool === 'screening_search_reviewers') {
            return jsonResponse({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'rev-1',
                    name: '王工',
                    department: '研发部',
                    title: '经理',
                    employeeNo: 'E001'
                  }
                ]
              }
            })
          }
          if (body.tool === 'screening_upload_material') {
            uploadMaterialCallCount += 1
            return jsonResponse({
              structuredContent: { materialId: `mat-${uploadMaterialCallCount}` }
            })
          }
          if (body.tool === 'screening_upload_batch') {
            uploadBatchCallCount += 1
            if (failBatchWith504) {
              return jsonResponse({ message: 'Gateway Timeout' }, 504)
            }
            return jsonResponse({
              structuredContent: { batchId: `ZY-MOBILE-${uploadBatchCallCount}` }
            })
          }
        }
        return jsonResponse({}, 404)
      }
    })
    activePlugins.push(plugin)

    const desc = await plugin.mobileBridge.start()
    const base = `http://127.0.0.1:${desc.port}`
    const headers = {
      'x-recruiting-internal-token': desc.token,
      'x-recruiting-device-id': 'dev-android-9',
      'x-ciqtek-oneid-sub': 'oneid-emp-999',
      'content-type': 'application/json'
    }

    // 1. Unauthenticated desktop -> GET /zhiyu/reviewers MUST return 401 ZHIYU_AUTH_REQUIRED (even when q is empty!)
    for (const qs of ['', '?q=王工']) {
      const revUnauth = await fetch(`${base}/recruiting-mobile/zhiyu/reviewers${qs}`, { headers })
      expect(revUnauth.status).toBe(401)
      const errBody = (await revUnauth.json()) as { error: { code: string } }
      expect(errBody.error.code).toBe('ZHIYU_AUTH_REQUIRED')
    }

    // Authenticate Zhiyu credential
    await plugin.secretStore.setZhiyuCredential({
      origin: plugin.zhiyuClient.getOrigin(),
      token: 'sk_screening_mobile_bridge_test_123456',
      userId: 'oneid-hr-1',
      userName: '测试HR',
      agentId: 'agent-1',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    // Authenticated reviewer search succeeds
    const revOk = await fetch(`${base}/recruiting-mobile/zhiyu/reviewers?q=${encodeURIComponent('王工')}`, {
      headers
    })
    expect(revOk.status).toBe(200)
    const revData = (await revOk.json()) as { data: { reviewers: Array<{ userId: string }> } }
    expect(revData.data.reviewers).toHaveLength(1)
    expect(revData.data.reviewers[0]!.userId).toBe('rev-1')

    // Seed Candidate A: NO attachment -> must fail with 422 & 0 network calls
    await plugin.talentPoolStore.archiveOriginalResumeFromPayload(
      {
        data: {
          candidateId: 'no-att-1',
          detail: {
            resumeDetailVo: {
              encodeUsercId: 'noatt00001111',
              baseInfo: { name: '无原件候选人' }
            }
          }
        }
      },
      { platform: 'liepin', jobTitle: '测试岗位' }
    )

    const blockedNoAtt = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roundId: null,
        platform: 'liepin',
        candidateUids: ['user:noatt00001111'],
        reviewerIds: ['rev-1'],
        confirmedByUser: true,
        requestId: 'req-no-att-1'
      })
    })
    expect(blockedNoAtt.status).toBe(422)
    expect(uploadMaterialCallCount).toBe(0)
    expect(uploadBatchCallCount).toBe(0)

    // Seed Candidate B: verified PDF, roundId=null, pre-existing humanVerdict='false_negative' (salvaged!)
    const pdfB = path.join(dir, 'cand-b.pdf')
    await fs.writeFile(pdfB, Buffer.from('%PDF-1.7\nCAND-B-REAL-PDF\n%%EOF\n', 'latin1'))
    await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'cand-b',
      localPath: pdfB,
      name: '捞回候选人',
      jobTitle: '算法工程师',
      filename: 'cand-b.pdf',
      sourcingChannel: 'im'
    })
    await plugin.talentPoolStore.updateCandidateCalibration('cand-b', {
      platform: 'zhilian',
      humanVerdict: 'false_negative',
      calibrationNote: 'HR 捞回'
    })

    // Missing confirmedByUser=true -> 422, 0 network calls
    const unconfirmed = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roundId: null,
        platform: 'zhilian',
        candidateUids: ['cand-b'],
        reviewerIds: ['rev-1'],
        confirmedByUser: false,
        requestId: 'req-unconfirmed-1'
      })
    })
    expect(unconfirmed.status).toBe(422)
    expect(uploadMaterialCallCount).toBe(0)

    // Real direct push with roundId: null -> 200 AND preserves humanVerdict='false_negative' untouched!
    const pushB = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roundId: null,
        platform: 'zhilian',
        candidateUids: ['cand-b'],
        reviewerIds: ['rev-1'],
        jobTitle: '算法工程师',
        confirmedByUser: true,
        requestId: 'req-push-b-1'
      })
    })
    expect(pushB.status).toBe(200)
    const pushBJson = (await pushB.json()) as {
      data: { transaction: { batchId: string; status: string } }
    }
    expect(pushBJson.data.transaction.status).toBe('succeeded')
    expect(pushBJson.data.transaction.batchId).toBe('ZY-MOBILE-1')

    const detailBAfter = await plugin.talentPoolStore.getTalentPoolCandidate('cand-b', 'zhilian')
    expect(detailBAfter?.profile.latestPushState?.status).toBe('succeeded')
    expect(detailBAfter?.profile.latestPushState?.batchId).toBe('ZY-MOBILE-1')
    expect(detailBAfter?.profile.latestHumanVerdict).toBe('false_negative')
    expect(detailBAfter?.profile.latestCalibrationNote).toBe('HR 捞回')

    // Seed Candidate C: verified PDF, unreviewed -> simulate 504 exit code 4 unknown lock
    const pdfC = path.join(dir, 'cand-c.pdf')
    await fs.writeFile(pdfC, Buffer.from('%PDF-1.7\nCAND-C-REAL-PDF\n%%EOF\n', 'latin1'))
    await plugin.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'cand-c',
      localPath: pdfC,
      name: '超时锁死候选人',
      jobTitle: '硬件工程师',
      filename: 'cand-c.pdf',
      sourcingChannel: 'im'
    })

    failBatchWith504 = true
    const pushC1 = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roundId: null,
        platform: 'zhilian',
        candidateUids: ['cand-c'],
        reviewerIds: ['rev-1'],
        jobTitle: '硬件工程师',
        confirmedByUser: true,
        requestId: 'req-push-c-lock'
      })
    })
    expect(pushC1.status).toBe(409)
    expect(pushC1.headers.get('x-recruiting-exit-code')).toBe('4')

    // Retrying with a new requestId MUST remain locked with exit code 4 & zero extra network uploads!
    const callsBeforeRetry = uploadBatchCallCount
    failBatchWith504 = false
    const pushC2 = await fetch(`${base}/recruiting-mobile/zhiyu/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        roundId: null,
        platform: 'zhilian',
        candidateUids: ['cand-c'],
        reviewerIds: ['rev-1'],
        jobTitle: '硬件工程师',
        confirmedByUser: true,
        requestId: 'req-push-c-new-id'
      })
    })
    expect(pushC2.status).toBe(409)
    expect(pushC2.headers.get('x-recruiting-exit-code')).toBe('4')
    expect(uploadBatchCallCount).toBe(callsBeforeRetry)

    // Verify audit log recorded zhiyu_push entries with batchId and zero PII
    const rawAudit = await fs.readFile(plugin.mobileBridge.getAuditLogPath(), 'utf8')
    expect(rawAudit).toContain('ZY-MOBILE-1')
    expect(rawAudit).toContain('oneid-emp-999')
    expect(rawAudit).not.toContain('捞回候选人')
    expect(rawAudit).not.toContain('超时锁死候选人')
  })

  it('mounts RecruitingMobileBridge automatically in Cordis apply() while keeping /api/recruiting/* strictly owner-only', async () => {
    const dir = await makeTempDir()
    const disposers: Array<() => void> = []
    let webHandler:
      | ((
          req: IncomingMessage,
          res: ServerResponse,
          peer?: { principal: { kind: string } }
        ) => Promise<void> | void)
      | null = null

    const ctx: DshCordisContext = {
      tools: {
        register: () => () => undefined,
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webHandler = route.handler
          return () => undefined
        }
      },
      on: () => () => undefined,
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') {
          disposers.push(d)
          return d
        }
        return () => undefined
      },
      inject: (_deps, cb) => {
        cb(ctx)
      }
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: dir,
      skipStartupHydration: true,
      dshToolsModule: createFallbackDshToolsModule(),
      cliExecutor: vi.fn()
    })

    // Bridge descriptor file exists and responds to /health
    const descPath = path.join(dir, '.workbench', 'recruiting-mobile.json')
    const desc = JSON.parse(await fs.readFile(descPath, 'utf8')) as { port: number; token: string }
    const health = await fetch(`http://127.0.0.1:${desc.port}/recruiting-mobile/health`, {
      headers: { 'x-recruiting-internal-token': desc.token }
    })
    expect(health.status).toBe(200)

    // Main /api/recruiting/* route still enforces owner-only (guest -> 403)
    expect(webHandler).not.toBeNull()
    let guestStatus = 0
    const fakeRes = {
      writeHead(code: number) {
        guestStatus = code
        return fakeRes
      },
      end() {
        return fakeRes
      }
    } as unknown as ServerResponse
    await webHandler!(
      { method: 'GET', url: '/api/recruiting/batches' } as IncomingMessage,
      fakeRes,
      { principal: { kind: 'guest' } }
    )
    expect(guestStatus).toBe(403)

    // Disposing plugin shuts down bridge and removes descriptor
    for (const d of disposers) d()
    await new Promise((r) => setTimeout(r, 80))
    await expect(fs.access(descPath)).rejects.toThrow()
  })
})

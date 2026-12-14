import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-http-api-'))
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

describe('Host HTTP API (/api/recruiting/*)', () => {
  it('handles full lifecycle across health, channels, sync-snapshot, mode, zhiyu auth/reviewers, rounds, push, and reconcile', async () => {
    const dir = await makeTempDir()
    const skillsDir = path.join(dir, 'skills')
    const cliPath = path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs')
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '// mock cli\n', 'utf8')

    let failPushWith504 = true
    const plugin = createRecruitingHostPlugin({
      hrWorkspace: dir,
      recruitingSkillsPath: skillsDir,
      liepinSessionPath: path.join(dir, 'sessions', 'liepin.json'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async ({ args }) => {
        if (args[0] === '-v') {
          return { exitCode: 0, stdout: 'v25.8.2', stderr: '' }
        }
        const sub = args[1]
        if (sub === 'whoami') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: { accountName: 'HR-HTTP', accountId: 'acc-http-1' }
            }),
            stderr: ''
          }
        }
        if (sub === 'quota') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { chatCredits: 18, resumeViewCredits: 40 } }),
            stderr: ''
          }
        }
        if (sub === 'doctor') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                workspace: { configured: true, workspaceId: 'ws-http' },
                account: { bound: true, expectedUserId: 'acc-http-1', companyId: 'comp-1' },
                session: { file: path.join(dir, 'sessions', 'liepin.json'), present: true },
                ready: true,
                issues: []
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
      },
      fetchImpl: async (input, init) => {
        const url = String(input)
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
        if (url.endsWith('/api/skill/device/start')) {
          return jsonResponse({
            deviceCode: 'dc-1',
            userCode: 'API1234',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            interval: 2
          })
        }
        if (url.endsWith('/api/skill/device/poll')) {
          return jsonResponse({
            status: 'approved',
            token: 'sk_screening_http_8888',
            agentId: 'agent-http',
            role: 'member',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            user: { id: 'oneid-hr-http', name: '朱鹏' }
          })
        }
        if (url.endsWith('/api/skill/device/ack')) {
          return jsonResponse({ ok: true })
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_search_reviewers') {
          return jsonResponse({
            structuredContent: {
              reviewers: [
                {
                  userId: 'rev-oneid-1',
                  name: '张伟',
                  department: '电镜研发一部',
                  title: '高级软件经理',
                  employeeNo: 'DJ0142'
                }
              ]
            }
          })
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_material') {
          return jsonResponse({ structuredContent: { materialId: 'mat-http-1' } })
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_batch') {
          if (failPushWith504) {
            return jsonResponse({ message: 'Gateway Timeout' }, 504)
          }
          return jsonResponse({ structuredContent: { batchId: 'ZY-HTTP-01' } })
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_list_batches') {
          return jsonResponse({
            structuredContent: {
              batches: [
                {
                  batchId: 'ZY-HTTP-RECONCILED',
                  requestId: 'req-http-fixed',
                  platform: 'liepin',
                  title: '猎聘批次'
                }
              ]
            }
          })
        }
        return jsonResponse({}, 404)
      }
    })

    const { httpRouter } = plugin

    // 1. Channels
    const chRes = await httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/channels' })
    expect(chRes.status).toBe(200)
    expect((chRes.body as { data: { descriptors: unknown[] } }).data.descriptors).toHaveLength(4)

    // 2. Sync snapshot
    const syncRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/liepin/sync-snapshot',
      body: {
        url: 'https://lpt.liepin.com/recommend',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [
          { name: 'UniqueKey', value: 'uk-h1', domain: '.liepin.com', httpOnly: true, secure: true },
          { name: 'XSRF-TOKEN', value: 'xsrf-h1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
        ]
      }
    })
    expect(syncRes.status).toBe(200)
    expect((syncRes.body as { data: { state: string } }).data.state).toBe('human_gui')

    // 3. Switch mode -> ai_running -> human_gui
    const aiRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/liepin/mode',
      body: { mode: 'ai_running' }
    })
    expect(aiRes.status).toBe(200)
    expect((aiRes.body as { data: { state: string } }).data.state).toBe('ai_running')

    const humanRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/channels/liepin/mode',
      body: { mode: 'human_gui' }
    })
    expect(humanRes.status).toBe(200)
    expect((humanRes.body as { data: { state: string } }).data.state).toBe('human_gui')

    // 4. Zhiyu device auth start & poll
    const startRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/auth/start',
      body: {}
    })
    expect(startRes.status).toBe(200)

    const pollRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/auth/poll',
      body: { deviceCode: 'dc-1' }
    })
    expect(pollRes.status).toBe(200)
    expect((pollRes.body as { data: { status: string } }).data.status).toBe('approved')

    // 5. Health (all 7 items pass now across node + CLI + zhiyu + all 4 recruiting platforms!)
    const healthRes = await httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/health'
    })
    expect(healthRes.status).toBe(200)
    expect((healthRes.body as { data: { allPassed: boolean; items: unknown[] } }).data.items).toHaveLength(7)
    expect((healthRes.body as { data: { allPassed: boolean } }).data.allPassed).toBe(true)

    // 6. Reviewers search
    const revRes = await httpRouter.handleRequest({
      method: 'GET',
      path: '/api/recruiting/zhiyu/reviewers',
      query: { q: '张伟' }
    })
    expect(revRes.status).toBe(200)
    expect((revRes.body as { data: { reviewers: unknown[] } }).data.reviewers).toHaveLength(1)

    // 7. Seed a round, list rounds, PATCH candidate
    const pdfPath = path.join(dir, 'cand.pdf')
    await fs.writeFile(pdfPath, '%PDF-http-test', 'utf8')
    const pdfSha = createHash('sha256').update('%PDF-http-test').digest('hex')

    await plugin.configStore.writeRound({
      schemaVersion: 1,
      platform: 'liepin',
      roundId: 'round-http-1',
      jobContext: { key: 'j-1', title: '高级工业软件工程师' },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: 'u-1',
          name: '接口测试人选',
          decision: 'review',
          score: 86,
          summary: '7年 C++',
          evidence: [{ claim: 'C++', sourceQuote: '7年 C++' }],
          gaps: [],
          draftReason: '原草稿',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: pdfPath,
            sha256: pdfSha,
            filename: '猎聘-接口测试人选.pdf'
          },
          pushState: { status: 'not_pushed', requestId: null, batchId: null }
        }
      ]
    })

    const roundsRes = await httpRouter.handleRequest({ method: 'GET', path: '/api/recruiting/rounds' })
    expect(roundsRes.status).toBe(200)
    expect((roundsRes.body as { data: { rounds: unknown[] } }).data.rounds).toHaveLength(1)

    const patchRes = await httpRouter.handleRequest({
      method: 'PATCH',
      path: '/api/recruiting/rounds/round-http-1/candidates/u-1',
      body: { decision: 'recommend', draftReason: 'HR 已改判推荐' }
    })
    expect(patchRes.status).toBe(200)
    expect(
      (patchRes.body as { data: { candidates: Array<{ decision: string }> } }).data.candidates[0]
        .decision
    ).toBe('recommend')

    // 8. Push returns 409 + X-Recruiting-Exit-Code: 4 on 504 timeout
    failPushWith504 = true
    const pushRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/push',
      body: {
        roundId: 'round-http-1',
        platform: 'liepin',
        candidateUids: ['u-1'],
        reviewerIds: ['rev-oneid-1'],
        account: 'HR-HTTP',
        confirmedByUser: true,
        requestId: 'req-http-fixed'
      }
    })
    expect(pushRes.status).toBe(409)
    expect(pushRes.headers['x-recruiting-exit-code']).toBe('4')

    // 9. Reconcile matches remote batch
    const recRes = await httpRouter.handleRequest({
      method: 'POST',
      path: '/api/recruiting/zhiyu/reconcile',
      body: { requestId: 'req-http-fixed' }
    })
    expect(recRes.status).toBe(200)
    expect((recRes.body as { data: { matched: boolean; transaction: { batchId: string } } }).data.matched).toBe(true)
    expect((recRes.body as { data: { transaction: { batchId: string } } }).data.transaction.batchId).toBe(
      'ZY-HTTP-RECONCILED'
    )

    plugin.dispose()
  })
})

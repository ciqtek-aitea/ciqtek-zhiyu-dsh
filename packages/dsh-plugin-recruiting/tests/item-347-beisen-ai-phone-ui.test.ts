import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runItem347GoldenEvalSuite } from '../eval/item-347-eval-suite.js'
import {
  BEISEN_MAVENS_ROUTES,
  BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX,
  BEISEN_PHONE_READBACK_NOTIFY_MARKER,
  BeisenMavensPhoneService,
  BeisenPhoneAutoPoller,
  SpecialistBlockerWatcher,
  apply as applyRecruitingPlugin,
  createRecruitingHostPlugin,
  maskBeisenPhoneNumber,
  verifySelectedSlotAgainstOffered,
  type DshCordisContext,
  type DshWebServerServiceLike
} from '../src/host/index.js'
import { computeHostFingerprint } from '../src/host/services/beisen-web-session-bridge.js'

const VALID_APPLY_1 = '11111111-1111-4111-8111-111111111111'
const VALID_APPLY_2 = '22222222-2222-4222-8222-222222222222'
const VALID_TASK_1 = '33333333-3333-4333-8333-333333333333'
const VALID_CONV_1 = '44444444-4444-4444-8444-444444444444'
const VALID_ASYNC_1 = '55555555-5555-4555-8555-555555555555'
const CST_14_30 = Date.parse('2026-12-16T14:30:00+08:00')

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-347-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeEncryptedQuarkPolicy(ttlSec = 600): { p: string; tp: string } {
  const key = randomBytes(32)
  const iv = randomBytes(16)
  const p = `${key.toString('base64')}${iv.toString('base64')}`
  const patch = {
    t: Array.from({ length: 12 }, (_, i) => `slot_${i}`),
    p: [0, 1, 2, -1, 3, -1, -1, 4, -1, -1],
    l: ttlSec
  }
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(patch), 'utf8'), cipher.final()])
  return { p, tp: ct.toString('base64') }
}

async function seedBeisenSession(stateDir: string): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 })
  await fs.writeFile(
    path.join(stateDir, 'session.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        source: 'dsh_desktop_webview',
        hostFingerprint: computeHostFingerprint(),
        updatedAt: '2026-12-16T06:00:00.000Z',
        origin: 'https://cloud.italent.cn',
        userAgent: 'Mozilla/5.0 Chrome/152.0.0.0',
        referer: 'https://cloud.italent.cn/',
        identity: { tenantId: 616719, operatorUserId: 642161230, operatorName: '朱鹏' },
        quarkRuntimeCheck: { rule: null, hookOverride: false },
        cookies: [
          {
            name: 'Tita_PC',
            value: 'top_secret_tita_cookie_347',
            domain: 'italent.cn',
            path: '/',
            hostOnly: false,
            secure: true,
            httpOnly: true
          }
        ],
        sha256: 'test_sha_347'
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
}

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function makeSseResponse(events: Array<{ id?: string; data: unknown }>): Response {
  const chunks = events.map((e) => `${e.id ? `id: ${e.id}\n` : ''}data: ${JSON.stringify(e.data)}\n\n`)
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const c of chunks) controller.enqueue(enc.encode(c))
      controller.close()
    }
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' }
  })
}

describe('Item #347: Beisen AI Phone Host Services, Poller, HTTP API, SSE & Mobile Bridge', () => {
  it('passes all 8 Golden Eval cases (E-347-01..E-347-08)', async () => {
    const report = await runItem347GoldenEvalSuite()
    for (const c of report.cases) {
      expect(c.passed, `${c.id} failed: ${c.error}`).toBe(true)
    }
    expect(report.total).toBe(8)
    expect(report.passed).toBe(8)
    expect(report.failed).toBe(0)
  })

  it('verifies slotMismatch deterministically across Chinese, slash-weekday and ISO formats', () => {
    const offered = [
      { startTime: '2026-10-30 14:00', endTime: '2026-10-30 15:00' },
      { startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }
    ]
    expect(
      verifySelectedSlotAgainstOffered('2026年10月30日（周五）14:00-15:00', offered).status
    ).toBe('matched')
    expect(
      verifySelectedSlotAgainstOffered('12/18(周五) 14:30-15:30', offered).status
    ).toBe('matched')
    expect(
      verifySelectedSlotAgainstOffered('2026-12-18 14:30~15:30', offered).status
    ).toBe('matched')

    const mismatch = verifySelectedSlotAgainstOffered('2026年12月19日（周六）10:00-11:00', offered)
    expect(mismatch.status).toBe('mismatch')
    expect(maskBeisenPhoneNumber('15712342171')).toBe('157****2171')
  })

  it('enforces confirmToken tamper rejection, idempotent replay, and same-applyId outcome_unknown lock', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSession(stateDir)
      const qp = makeEncryptedQuarkPolicy(600)
      let mode: 'ok' | 'interrupt' = 'ok'
      let executePosts = 0

      const fetchImpl: typeof globalThis.fetch = async (url) => {
        const u = new URL(String(url))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          return makeJsonResponse({
            code: 200,
            data: { p: qp.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qp.tp } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.createTask) {
          return makeJsonResponse({ code: '0', data: { taskId: VALID_TASK_1 } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.asyncTasks) {
          return makeJsonResponse({ code: '0', data: { items: [] } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.chat) {
          executePosts += 1
          if (mode === 'interrupt') {
            return makeSseResponse([
              {
                id: '1',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_1,
                  conversation_id: VALID_CONV_1,
                  metadata: { kind: 'text_message' },
                  parts: [{ text: '正在发起...' }]
                }
              }
            ])
          }
          return makeSseResponse([
            {
              id: '1',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                metadata: { kind: 'tool_call' },
                parts: [
                  {
                    data: {
                      tool_name: 'InterviewToolsApi/SendOutboundCall',
                      arguments: { taskId: 'biz-idem-1' }
                    }
                  }
                ]
              }
            },
            {
              id: '2',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        return makeJsonResponse({ code: '0', data: {} })
      }

      const svc = new BeisenMavensPhoneService({ stateDir, fetchImpl, nowFn: () => CST_14_30 })
      const baseArgs = {
        scenario: 'self_reservation_call' as const,
        applyId: VALID_APPLY_1,
        candidateName: '王若曦',
        interviewerUserId: 642161230,
        reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
        skipLivePreflight: true
      }

      const preview = await svc.previewCall(baseArgs)
      expect(preview.confirmToken).toBeTruthy()

      // Tamper candidate payload with same confirmToken -> BEISEN_PHONE_CONFIRM_TOKEN_MISMATCH
      await expect(
        svc.executeCall({
          ...baseArgs,
          candidateName: '篡改候选人',
          applyId: VALID_APPLY_2,
          confirmToken: preview.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_tamper_001'
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_CONFIRM_TOKEN_MISMATCH' })
      expect(executePosts).toBe(0)

      // Execute once -> initiated
      const res1 = await svc.executeCall({
        ...baseArgs,
        confirmToken: preview.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_idem_001'
      })
      expect(res1.status).toBe('initiated')
      expect(executePosts).toBe(1)

      // Re-submit same confirmToken + same operationId -> idempotentReplay: true (0 extra POSTs)
      const resReplay = await svc.executeCall({
        ...baseArgs,
        confirmToken: preview.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_idem_001'
      })
      expect(resReplay.idempotentReplay).toBe(true)
      expect(resReplay.operationId).toBe('op_idem_001')
      expect(executePosts).toBe(1)

      // Re-submit same confirmToken with a DIFFERENT operationId -> hard-rejected (0 extra POSTs)
      await expect(
        svc.executeCall({
          ...baseArgs,
          confirmToken: preview.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_idem_002'
        })
      ).rejects.toMatchObject({ code: 'OPERATION_ALREADY_ATTEMPTED_READ_HISTORY' })
      expect(executePosts).toBe(1)

      // Test outcome_unknown active lock on VALID_APPLY_2
      mode = 'interrupt'
      const args2 = { ...baseArgs, applyId: VALID_APPLY_2 }
      const p2 = await svc.previewCall(args2)
      const resUnknown = await svc.executeCall({
        ...args2,
        confirmToken: p2.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_unknown_lock_1'
      })
      expect(resUnknown.status).toBe('outcome_unknown')

      // Any subsequent preview on VALID_APPLY_2 is hard-blocked with BEISEN_PHONE_ACTIVE_CALL_EXISTS
      await expect(svc.previewCall(args2)).rejects.toMatchObject({
        code: 'BEISEN_PHONE_ACTIVE_CALL_EXISTS'
      })
    })
  })

  it('serves all 12 Desktop HTTP routes, enforces Owner Peer 403, and keeps Mobile Bridge strictly read-only with PII-free audit', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSession(stateDir)
      await seedBeisenSession(path.join(dir, 'hr', '.workbench', 'beisen-web'))
      const qp = makeEncryptedQuarkPolicy(600)
      let busyBroadcasts = 0

      const fetchImpl: typeof globalThis.fetch = async (url) => {
        const u = new URL(String(url))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          return makeJsonResponse({
            code: 200,
            data: { p: qp.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qp.tp } })
        }
        if (u.pathname === '/api/v2/UI/TableList') {
          return makeJsonResponse({
            code: 200,
            data: {
              biz_data: [
                {
                  ApplyId: VALID_APPLY_1,
                  ApplicantName: '周明',
                  MobilePhone: '13800138000',
                  JobTitle: '资深后端工程师',
                  StageName: '初筛通过'
                }
              ]
            }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.createTask) {
          return makeJsonResponse({ code: '0', data: { taskId: VALID_TASK_1 } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.asyncTasks) {
          return makeJsonResponse({
            code: '0',
            data: {
              items: [
                {
                  asyncTaskId: VALID_ASYNC_1,
                  agentCode: 'AIRecruiter',
                  taskId: VALID_TASK_1,
                  label: '周明的外呼任务',
                  logicalStatus: 'CompletedUnread',
                  customStatusText: '外呼拨打完成',
                  startTime: '2026-12-16 14:31',
                  endTime: '2026-12-16 14:32',
                  viewResultPrompt: '查看周明的外呼任务执行结果'
                }
              ]
            }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.history) {
          return makeJsonResponse({
            code: '0',
            data: {
              isLastData: true,
              items: [
                {
                  conversationId: 'conv-http-rb-1',
                  status: 'completed',
                  messageParts: [{ content: '查看周明的外呼任务执行结果' }],
                  turnMessages: [
                    {
                      role: 'assistant',
                      messageKind: 'content',
                      content: [
                        {
                          content:
                            '周明的外呼任务执行结果如下：\n\n| 应聘者 | 外呼状态 | 通话时长 | 选定面试时段 | 通话摘要 |\n| --- | --- | --- | --- | --- |\n| 周明（13800138000） | 已接通 | 2分05秒 | 2026年12月18日（周五）14:30-15:30 | 候选人已确认面试。 |'
                        }
                      ]
                    }
                  ]
                }
              ]
            }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.chat) {
          return makeSseResponse([
            {
              id: '1',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                metadata: { kind: 'tool_call' },
                parts: [
                  {
                    data: {
                      tool_name: 'InterviewToolsApi/SendOutboundCall',
                      arguments: { taskId: 'biz-http-1' }
                    }
                  }
                ]
              }
            },
            {
              id: '2',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.stopConversation) {
          return makeJsonResponse({ code: '0', data: {} })
        }
        return makeJsonResponse({ code: '0', data: {} })
      }

      const plugin = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'hr'),
        platformStateRoot: dir,
        fetchImpl,
        beisenMavensPhoneOptions: { nowFn: () => CST_14_30 },
        beisenPhonePreflightOptions: { nowFn: () => CST_14_30 },
        beisenPhonePollerOptions: {
          pollIntervalMs: 60_000,
          nowFn: () => CST_14_30,
          deliverToBeisen: async () => 'beisen_passive'
        }
      })

      try {
        await plugin.beisenService.webProtocol.hydrateFromDisk()
        plugin.beisenService.subscribeWebStatus((ev) => {
          if (ev.personalWeb.busy) busyBroadcasts += 1
        })

        // 1. GET /status
        const stRes = await plugin.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/beisen/phone/status'
        })
        expect(stRes.status).toBe(200)

        // 2. GET /preflight/applicants (must NOT trigger Beisen busy overlay & must mask phone)
        const appRes = await plugin.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/beisen/phone/preflight/applicants',
          query: { q: '周明' }
        })
        expect(appRes.status).toBe(200)
        expect(busyBroadcasts).toBe(0)
        expect(JSON.stringify(appRes.body)).not.toContain('13800138000')
        expect(JSON.stringify(appRes.body)).not.toContain('top_secret_tita_cookie_347')

        // 3. POST /preflight/slots (workday fallback with honest fallbackNotice)
        const slotsRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/beisen/phone/preflight/slots',
          body: { interviewerUserId: 642161230, durationMinutes: 60, daysAhead: 5 }
        })
        expect(slotsRes.status).toBe(200)
        const slotsData = (slotsRes.body as { data: { slots: unknown[]; source: string } }).data
        expect(slotsData.slots.length).toBeGreaterThan(0)
        expect(slotsData.source).toBe('workday_template_fallback')

        // 4. POST /calls/preview -> POST /calls/execute
        const previewRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/beisen/phone/calls/preview',
          body: {
            scenario: 'self_reservation_call',
            applyId: VALID_APPLY_1,
            candidateName: '周明',
            phoneMasked: '138****8000',
            interviewerUserId: 642161230,
            interviewerName: '朱鹏',
            reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
            skipLivePreflight: true
          }
        })
        expect(previewRes.status).toBe(200)
        const confirmToken = (previewRes.body as { data: { confirmToken: string } }).data.confirmToken

        const execRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/beisen/phone/calls/execute',
          body: {
            scenario: 'self_reservation_call',
            applyId: VALID_APPLY_1,
            candidateName: '周明',
            phoneMasked: '138****8000',
            interviewerUserId: 642161230,
            interviewerName: '朱鹏',
            reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
            skipLivePreflight: true,
            confirmToken,
            confirmedByUser: true,
            operationId: 'op_http_route_001'
          }
        })
        expect(execRes.status).toBe(200)

        // 5. GET /calls + GET /calls/:id + POST /calls/:id/readback
        const callsRes = await plugin.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/beisen/phone/calls'
        })
        expect(callsRes.status).toBe(200)
        expect(JSON.stringify(callsRes.body)).not.toContain('13800138000')

        const detailRes = await plugin.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/beisen/phone/calls/op_http_route_001'
        })
        expect(detailRes.status).toBe(200)

        const rbRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/beisen/phone/calls/op_http_route_001/readback',
          body: { allowFetchResult: true }
        })
        expect(rbRes.status).toBe(200)
        const rbPayload = (rbRes.body as { data: { source: string; slotMismatch: boolean } }).data
        expect(rbPayload.source).toBe('history_cache')
        expect(rbPayload.slotMismatch).toBe(false)
        expect(JSON.stringify(rbRes.body)).not.toContain('13800138000')

        // 6. POST /calls/cancel
        const cancelRes = await plugin.httpRouter.handleRequest({
          method: 'POST',
          path: '/api/recruiting/beisen/phone/calls/cancel',
          body: { conversationId: VALID_CONV_1, taskId: VALID_TASK_1 }
        })
        expect(cancelRes.status).toBe(200)

        // 7. Mobile Bridge readback route + PII-free audit entry + 404 write block
        const bridgeStarted = await plugin.mobileBridge.start()
        const bridgeUrl = `http://127.0.0.1:${bridgeStarted.port}`
        const mHeaders = {
          'x-recruiting-internal-token': bridgeStarted.token,
          'content-type': 'application/json'
        }
        const mDetail = await fetch(
          `${bridgeUrl}/recruiting-mobile/beisen/phone/calls/op_http_route_001`,
          { headers: mHeaders }
        )
        expect(mDetail.status).toBe(200)

        const mReadback = await fetch(
          `${bridgeUrl}/recruiting-mobile/beisen/phone/calls/op_http_route_001/readback`,
          { method: 'POST', headers: mHeaders, body: '{}' }
        )
        expect(mReadback.status).toBe(200)

        const auditText = await fs.readFile(plugin.mobileBridge.getAuditLogPath(), 'utf8')
        expect(auditText).toContain('"action":"beisen_phone_readback"')
        expect(auditText).not.toContain('13800138000')
        expect(auditText).not.toContain('top_secret_tita_cookie_347')

        const mWrite = await fetch(`${bridgeUrl}/recruiting-mobile/beisen/phone/calls/execute`, {
          method: 'POST',
          headers: mHeaders,
          body: '{}'
        })
        expect(mWrite.status).toBe(404)
      } finally {
        plugin.dispose()
      }
    })
  })

  it('rejects non-owner peer on /api/recruiting/beisen/phone/* with 403 FORBIDDEN_OWNER_REQUIRED and ignores readback notices in SpecialistBlockerWatcher', async () => {
    await withTempDir(async (dir) => {
      let registeredHandler:
        | ((req: unknown, res: unknown, peer?: { principal: { kind: string } }) => Promise<void> | void)
        | null = null
      const webServer: DshWebServerServiceLike = {
        register: (route) => {
          registeredHandler = route.handler as typeof registeredHandler
          return () => undefined
        }
      }
      const ctx = {
        tools: { register: () => () => undefined, guard: () => () => undefined },
        webServer,
        effect: (fn: () => (() => void) | void) => {
          fn()
          return () => undefined
        },
        inject: (_deps: readonly string[], cb: (c: DshCordisContext) => void) => cb(ctx),
        on: () => () => undefined
      } as unknown as DshCordisContext

      await applyRecruitingPlugin(ctx, {
        hrWorkspace: path.join(dir, 'hr'),
        platformStateRoot: dir,
        skipStartupHydration: true,
        skipMobileBridge: true,
        dshToolsModule: {
          defineTool: (o) => o as never,
          ToolArgsError: Error as never
        }
      })

      expect(registeredHandler).toBeTruthy()
      let statusCode = 0
      let responseText = ''
      await registeredHandler!(
        { method: 'GET', url: '/api/recruiting/beisen/phone/status' },
        {
          writeHead: (code: number) => {
            statusCode = code
          },
          end: (body: string) => {
            responseText = body
          }
        },
        { principal: { kind: 'guest' } }
      )
      expect(statusCode).toBe(403)
      expect(responseText).toContain('FORBIDDEN_OWNER_REQUIRED')

      // Verify SpecialistBlockerWatcher ignores BEISEN_PHONE_READBACK_NOTIFY user/message events
      const watcher = new SpecialistBlockerWatcher({
        configStore: createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'hr2'),
          platformStateRoot: dir
        }).configStore,
        botsCacheDir: path.join(dir, 'bots-empty')
      })
      try {
        watcher.observeSessionEvent('sess-beisen', {
          type: 'user/message',
          data: {
            id: `${BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX}1234`,
            content: [{ type: 'text', text: `${BEISEN_PHONE_READBACK_NOTIFY_MARKER}\n无阻塞通知` }]
          }
        })
        expect(watcher.listActiveAlerts()).toHaveLength(0)
      } finally {
        watcher.dispose()
      }
    })
  })

  it('stops polling cleanly after maxAttempts cap without redialing', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSession(stateDir)
      const qp = makeEncryptedQuarkPolicy(600)
      let executePosts = 0
      let pollHits = 0

      const fetchImpl: typeof globalThis.fetch = async (url) => {
        const u = new URL(String(url))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          return makeJsonResponse({
            code: 200,
            data: { p: qp.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qp.tp } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.createTask) {
          return makeJsonResponse({ code: '0', data: { taskId: VALID_TASK_1 } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.chat) {
          executePosts += 1
          return makeSseResponse([
            {
              id: '1',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                metadata: { kind: 'tool_call' },
                parts: [
                  {
                    data: {
                      tool_name: 'InterviewToolsApi/SendOutboundCall',
                      arguments: { taskId: 'biz-timeout-1' }
                    }
                  }
                ]
              }
            },
            {
              id: '2',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_1,
                conversation_id: VALID_CONV_1,
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.asyncTasks) {
          pollHits += 1
          return makeJsonResponse({
            code: '0',
            data: {
              items: [
                {
                  asyncTaskId: VALID_ASYNC_1,
                  agentCode: 'AIRecruiter',
                  taskId: VALID_TASK_1,
                  label: '林测试的外呼任务',
                  logicalStatus: 'Running',
                  customStatusText: '拨打中'
                }
              ]
            }
          })
        }
        return makeJsonResponse({ code: '0', data: {} })
      }

      const svc = new BeisenMavensPhoneService({ stateDir, fetchImpl, nowFn: () => CST_14_30 })
      const poller = new BeisenPhoneAutoPoller({
        phoneService: svc,
        pollIntervalMs: 25,
        maxAttempts: 2,
        maxDurationMs: 60_000,
        nowFn: () => CST_14_30,
        deliverToBeisen: async () => 'beisen_passive'
      })

      const reasons: string[] = []
      poller.subscribe((ev) => reasons.push(ev.reason))

      const args = {
        scenario: 'self_reservation_call' as const,
        applyId: VALID_APPLY_1,
        candidateName: '林测试',
        interviewerUserId: 642161230,
        reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
        skipLivePreflight: true
      }
      const p = await svc.previewCall(args)
      await svc.executeCall({
        ...args,
        confirmToken: p.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_timeout_cap_01'
      })

      await new Promise((r) => setTimeout(r, 180))
      poller.dispose()

      expect(executePosts).toBe(1)
      expect(pollHits).toBeGreaterThanOrEqual(2)
      expect(reasons).toContain('poll_timeout')
      expect(poller.getActivePollingCount()).toBe(0)
    })
  })
})

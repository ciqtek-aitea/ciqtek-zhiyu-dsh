import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runItem342GoldenEvalSuite } from '../eval/item-342-eval-suite.js'
import {
  BEISEN_MAVENS_ROUTES,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_STATUS_TOOL_NAME,
  BeisenMavensPhoneService,
  MavensSseParser,
  assertWithinCallingWindow,
  createRecruitingHostPlugin,
  evaluateBeisenPhoneToolGuard,
  getAsiaShanghaiClock,
  interpretMavensSseEvent,
  parseStructuredCallSummary,
  sanitizeBeisenPhoneText
} from '../src/host/index.js'
import { computeHostFingerprint } from '../src/host/services/beisen-web-session-bridge.js'

const VALID_APPLY_ID = '7e43b380-ccef-4ad5-8558-6231a8d37d4f'
const VALID_TASK_ID = '75a7f755-8a81-4025-8941-6ab7fed4d534'
const VALID_CONV_ID = '7aaab2e8-2b02-4eab-8977-83f49993eba3'
const VALID_ASYNC_ID = '6c9e6ffa-54a7-4bcf-ae80-5ea00db3571d'

// Asia/Shanghai timestamps for deterministic boundary tests
const CST_08_59 = Date.parse('2026-12-16T08:59:59+08:00')
const CST_09_00 = Date.parse('2026-12-16T09:00:00+08:00')
const CST_14_30 = Date.parse('2026-12-16T14:30:00+08:00')
const CST_20_59 = Date.parse('2026-12-16T20:59:59+08:00')
const CST_21_00 = Date.parse('2026-12-16T21:00:00+08:00')

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-test-342-'))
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

async function seedBeisenSessionFile(
  stateDir: string,
  overrides: { rule?: number[] | null; hookOverride?: boolean } = {}
): Promise<string> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 })
  const filePath = path.join(stateDir, 'session.json')
  const doc = {
    schemaVersion: 1,
    source: 'dsh_desktop_webview',
    hostFingerprint: computeHostFingerprint(),
    updatedAt: '2026-12-16T06:00:00.000Z',
    origin: 'https://cloud.italent.cn',
    userAgent: 'Mozilla/5.0 Chrome/152.0.0.0',
    referer: 'https://cloud.italent.cn/',
    identity: {
      tenantId: 616719,
      operatorUserId: 642161230,
      operatorName: '朱鹏'
    },
    quarkRuntimeCheck: {
      rule: overrides.rule ?? null,
      hookOverride: overrides.hookOverride ?? false
    },
    cookies: [
      {
        name: 'Tita_PC',
        value: 'mock_cookie_secret_value',
        domain: 'italent.cn',
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly: true
      }
    ],
    sha256: 'mock_sha'
  }
  await fs.writeFile(filePath, JSON.stringify(doc, null, 2), { mode: 0o600 })
  return filePath
}

function makeSseResponse(events: Array<{ id?: string; data: unknown }>): Response {
  const chunks = events.map((e) => {
    const idLine = e.id ? `id: ${e.id}\n` : ''
    return `${idLine}data: ${JSON.stringify(e.data)}\n\n`
  })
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

function makeJsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

describe('Item #342: Beisen Mavens+ AI Phone Outbound Protocol & Governance', () => {
  it('passes all 4 Golden Eval cases (E-342-01..E-342-04)', async () => {
    const report = await runItem342GoldenEvalSuite()
    for (const c of report.cases) {
      expect(c.passed, `${c.id} failed: ${c.error}`).toBe(true)
    }
    expect(report.total).toBe(4)
    expect(report.passed).toBe(4)
    expect(report.failed).toBe(0)
  })

  it('enforces Asia/Shanghai 09:00-21:00 calling window boundaries deterministically', () => {
    expect(getAsiaShanghaiClock(CST_08_59).withinCallingWindow).toBe(false)
    expect(getAsiaShanghaiClock(CST_09_00).withinCallingWindow).toBe(true)
    expect(getAsiaShanghaiClock(CST_14_30).withinCallingWindow).toBe(true)
    expect(getAsiaShanghaiClock(CST_20_59).withinCallingWindow).toBe(true)
    expect(getAsiaShanghaiClock(CST_21_00).withinCallingWindow).toBe(false)

    expect(() => assertWithinCallingWindow(CST_08_59)).toThrow(/BEISEN_PHONE_OUTSIDE_CALLING_WINDOW|不在允许/)
    expect(() => assertWithinCallingWindow(CST_21_00)).toThrow(/不在允许/)
    expect(assertWithinCallingWindow(CST_09_00).hour).toBe(9)
    expect(assertWithinCallingWindow(CST_20_59).hour).toBe(20)
  })

  it('isolates Quark policies per app (AIIntelligent vs Recruitment) and trips on hookOverride drift', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSessionFile(stateDir)
      const requestedApps: string[] = []
      const qPolicy = makeEncryptedQuarkPolicy(600)

      const mockFetch: typeof globalThis.fetch = async (input) => {
        const u = new URL(String(input))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          requestedApps.push(u.searchParams.get('a') ?? '')
          return makeJsonResponse({
            code: 200,
            data: { p: qPolicy.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qPolicy.tp } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.agents) {
          expect(u.searchParams.get('_qsrcapp')).toBe('AIIntelligent')
          expect(u.searchParams.get('quark_s')).toMatch(/^[a-f0-9]{64}$/)
          return makeJsonResponse({
            code: '0',
            data: [{ id: 'AIRecruiter', name: 'AIRecruiter', agentResource: { version: '1.6.16' } }]
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.skills) {
          return makeJsonResponse({
            code: '0',
            data: [{ value: '/skill://auto-interview-scheduler', label: '自助约面' }]
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.userTasks) {
          return makeJsonResponse({ code: '0', data: { items: [], isLastData: true } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.applyExtraDetail) {
          expect(u.searchParams.get('_qsrcapp')).toBe('Recruitment')
          return makeJsonResponse({ code: 200, data: [{ LockedJobName: '精益实习生(J10184)' }] })
        }
        throw new Error(`Unexpected URL: ${u.pathname}`)
      }

      const svc = new BeisenMavensPhoneService({
        stateDir,
        fetchImpl: mockFetch,
        nowFn: () => CST_14_30
      })

      const status = await svc.getStatus()
      expect(status.ok).toBe(true)
      expect(status.runtimeVersion).toBe('1.6.16')
      expect(status.hasAutoInterviewSchedulerSkill).toBe(true)

      const preview = await svc.previewCall({
        scenario: 'self_reservation_call',
        applyId: VALID_APPLY_ID,
        candidateName: '朱鹏',
        interviewerUserId: 642161230,
        interviewerName: '朱鹏',
        reservableTimes: [{ startTime: '2026-12-17 14:00:00', endTime: '2026-12-17 15:00:00' }]
      })
      expect(preview.ok).toBe(true)
      expect(preview.confirmToken).toMatch(/^bpc_/)
      expect(requestedApps).toEqual(['AIIntelligent', 'Recruitment'])
      expect(svc.getCachedQuarkPolicyApps().sort()).toEqual(['AIIntelligent', 'Recruitment'])

      // hookOverride drift circuit breaker
      await seedBeisenSessionFile(stateDir, { hookOverride: true })
      const driftedSvc = new BeisenMavensPhoneService({
        stateDir,
        fetchImpl: mockFetch,
        nowFn: () => CST_14_30
      })
      const driftedStatus = await driftedSvc.getStatus()
      expect(driftedStatus.ok).toBe(false)
      expect(driftedStatus.errorCode).toBe('BEISEN_WEB_QUARK_DRIFT')
    })
  })

  it('hard-rejects bare phone cold dialing, batch calling, and >15 time slots before any network call', async () => {
    await withTempDir(async (dir) => {
      let fetchCalls = 0
      const svc = new BeisenMavensPhoneService({
        stateDir: path.join(dir, 'beisen-web'),
        fetchImpl: async () => {
          fetchCalls += 1
          throw new Error('NETWORK_MUST_NOT_BE_CALLED')
        },
        nowFn: () => CST_14_30
      })

      await expect(
        svc.previewCall({ mobile: '15755172171', skipLivePreflight: true })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_CANDIDATE_RECORD_REQUIRED' })

      await expect(
        svc.previewCall({
          applyIds: [VALID_APPLY_ID, '22222222-3333-4444-5555-666666666666'],
          skipLivePreflight: true
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_SINGLE_CANDIDATE_ONLY' })

      const sixteenSlots = Array.from({ length: 16 }, (_, idx) => ({
        startTime: `2026-12-18 ${String(9 + Math.floor(idx / 2)).padStart(2, '0')}:${idx % 2 === 0 ? '00' : '30'}:00`,
        endTime: `2026-12-18 ${String(9 + Math.floor((idx + 1) / 2)).padStart(2, '0')}:${(idx + 1) % 2 === 0 ? '00' : '30'}:00`
      }))
      await expect(
        svc.previewCall({
          scenario: 'self_reservation_call',
          applyId: VALID_APPLY_ID,
          interviewerName: '朱鹏',
          reservableTimes: sixteenSlots,
          skipLivePreflight: true
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_SLOTS_LIMIT_EXCEEDED' })

      expect(fetchCalls).toBe(0)
    })
  })

  it('enforces confirmToken TTL, tamper detection, 0600 wx ledger idempotency, zero auto-answer, Chat/Continue, Chat/Reconnect, Chat/StopConversation, and outcome_unknown 0-retry', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSessionFile(stateDir)
      const qPolicy = makeEncryptedQuarkPolicy(600)
      let currentNow = CST_14_30
      let continuePayloadSeen: Record<string, unknown> | null = null
      let reconnectSeen = false
      let stopConvSeen: string | null = null
      let mode: 'ask_user_question' | 'reconnect_then_initiated' | 'stream_interrupt' =
        'ask_user_question'

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const u = new URL(String(input))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          return makeJsonResponse({
            code: 200,
            data: { p: qPolicy.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qPolicy.tp } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.createTask) {
          return makeJsonResponse({ code: '0', data: { taskId: VALID_TASK_ID } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.chat) {
          if (mode === 'ask_user_question') {
            return makeSseResponse([
              {
                id: '1',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_ID,
                  conversation_id: VALID_CONV_ID,
                  metadata: { kind: 'plugin_tool_inject_messages' },
                  parts: [{ text: 'INTERNAL_SECRET_DO_NOT_LEAK' }]
                }
              },
              {
                id: '2',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_ID,
                  conversation_id: VALID_CONV_ID,
                  metadata: { kind: 'text_message' },
                  parts: [{ text: '请确认是否使用外呼(3)联系 15755172171' }]
                }
              },
              {
                id: '3',
                data: {
                  event_type: 'task_status_update',
                  task_id: VALID_TASK_ID,
                  conversation_id: VALID_CONV_ID,
                  state: 'input_required',
                  data: {
                    reason: 'ask_user_question',
                    input: { questions: [{ question: '预约通知方式' }] }
                  }
                }
              }
            ])
          }
          if (mode === 'reconnect_then_initiated') {
            return makeSseResponse([
              {
                id: '1',
                data: {
                  event_type: 'task_status_update',
                  task_id: VALID_TASK_ID,
                  conversation_id: VALID_CONV_ID,
                  state: 'completed',
                  status: 'paused',
                  data: { reason: 'max_batch_duration', conversation_batch_id: 1 }
                }
              }
            ])
          }
          // stream_interrupt: no terminal event -> outcome_unknown
          return makeSseResponse([
            {
              id: '1',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                metadata: { kind: 'text_message' },
                parts: [{ text: '正在发起...' }]
              }
            }
          ])
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.continue) {
          continuePayloadSeen = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          return makeSseResponse([
            {
              id: '10',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                metadata: { kind: 'tool_call' },
                parts: [{ data: { tool_name: 'InterviewToolsApi/SendOutboundCall', arguments: { taskId: 'biz-1' } } }]
              }
            },
            {
              id: '11',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                metadata: { kind: 'text_message' },
                parts: [{ text: '智能外呼已触发' }]
              }
            },
            {
              id: '12',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.reconnect) {
          reconnectSeen = true
          return makeSseResponse([
            {
              id: '20',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                metadata: { kind: 'tool_call' },
                parts: [{ data: { tool_name: 'InterviewToolsApi/SendOutboundCall', arguments: { taskId: 'biz-2' } } }]
              }
            },
            {
              id: '21',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_ID,
                conversation_id: VALID_CONV_ID,
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.asyncTasks) {
          return makeJsonResponse({
            code: '0',
            data: {
              items: [
                {
                  asyncTaskId: VALID_ASYNC_ID,
                  agentCode: 'AIRecruiter',
                  taskId: VALID_TASK_ID,
                  label: '朱鹏的外呼任务',
                  logicalStatus: 'Running',
                  customStatusText: '数据准备完成,开始拨打外呼'
                }
              ]
            }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.stopConversation) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { conversationId?: string }
          stopConvSeen = parsed.conversationId ?? null
          return makeJsonResponse({ code: '0', data: {} })
        }
        throw new Error(`Unexpected URL: ${u.pathname}`)
      }

      const svc = new BeisenMavensPhoneService({
        stateDir,
        fetchImpl: mockFetch,
        nowFn: () => currentNow
      })

      const baseArgs = {
        scenario: 'self_reservation_call' as const,
        applyId: VALID_APPLY_ID,
        candidateName: '朱鹏',
        interviewerUserId: 642161230,
        interviewerName: '朱鹏',
        reservableTimes: [{ startTime: '2026-12-17 14:00:00', endTime: '2026-12-17 15:00:00' }],
        skipLivePreflight: true
      }

      // 1. Preview -> confirmToken tamper & expiry rejection
      const p1 = await svc.previewCall(baseArgs)
      expect(p1.confirmToken).toBeTruthy()
      await expect(
        svc.executeCall({
          ...baseArgs,
          candidateName: '篡改候选人',
          confirmToken: p1.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_tamper_001'
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_CONFIRM_TOKEN_MISMATCH' })

      currentNow = CST_14_30 + BEISEN_PHONE_CONFIRM_TOKEN_TTL_MS + 1_000
      await expect(
        svc.executeCall({
          ...baseArgs,
          confirmToken: p1.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_expired_001'
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PHONE_CONFIRM_TOKEN_EXPIRED' })

      // 2. Fresh preview -> execute hits ask_user_question (NEVER auto-answers; strips plugin_tool_inject_messages & masks phone)
      currentNow = CST_14_30
      const p2 = await svc.previewCall(baseArgs)
      const exec1 = await svc.executeCall({
        ...baseArgs,
        confirmToken: p2.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_exec_ask_001'
      })
      expect(exec1.status).toBe('needs_confirmation')
      expect(exec1.confirmationMode).toBe('ask_user_question')
      expect(exec1.continueToken).toMatch(/^bpcn_/)
      expect(exec1.assistantMessage).not.toContain('INTERNAL_SECRET_DO_NOT_LEAK')
      expect(exec1.assistantMessage).not.toContain('15755172171')
      expect(exec1.assistantMessage).toContain('157****2171')

      // Check 0600 ledger permissions & zero PII/cookie persistence
      const ledgerFile = path.join(svc.getLedgerDir(), 'op_exec_ask_001.json')
      const st = await fs.lstat(ledgerFile)
      expect(st.mode & 0o777).toBe(0o600)
      const ledgerText = await fs.readFile(ledgerFile, 'utf8')
      expect(ledgerText).not.toContain('mock_cookie_secret_value')
      expect(ledgerText).not.toContain('15755172171')

      // Reusing same operationId fails closed!
      const p2b = await svc.previewCall(baseArgs)
      await expect(
        svc.executeCall({
          ...baseArgs,
          confirmToken: p2b.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_exec_ask_001'
        })
      ).rejects.toMatchObject({ code: 'OPERATION_ALREADY_ATTEMPTED_READ_HISTORY' })

      // 3. Explicit HR continue -> sends Chat/Continue with behavior:"allow" + updateInput
      const cont = await svc.continueCall({
        operationId: 'op_cont_ask_001',
        taskId: VALID_TASK_ID,
        conversationId: VALID_CONV_ID,
        continueToken: exec1.continueToken!,
        confirmedByUser: true,
        answers: [{ question: '预约通知方式', answer: '外呼(3)' }]
      })
      expect(cont.status).toBe('initiated')
      expect(cont.asyncTaskId).toBe(VALID_ASYNC_ID)
      const sentContentText = String(
        ((continuePayloadSeen as { content?: Array<{ text?: string }> } | null)?.content?.[0]
          ?.text) ?? ''
      )
      expect(JSON.parse(sentContentText)).toEqual({
        behavior: 'allow',
        updateInput: {
          questions: [{ question: '预约通知方式' }],
          answers: [{ 预约通知方式: '外呼(3)' }]
        }
      })

      // 4. Reconnect path (max_batch_duration -> Chat/Reconnect)
      mode = 'reconnect_then_initiated'
      const p3 = await svc.previewCall(baseArgs)
      const exec3 = await svc.executeCall({
        ...baseArgs,
        confirmToken: p3.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_exec_reconn_001'
      })
      expect(reconnectSeen).toBe(true)
      expect(exec3.status).toBe('initiated')

      // 5. Interrupted SSE -> outcome_unknown + retryAllowed: false persisted in ledger
      mode = 'stream_interrupt'
      const p4 = await svc.previewCall(baseArgs)
      const exec4 = await svc.executeCall({
        ...baseArgs,
        confirmToken: p4.confirmToken!,
        confirmedByUser: true,
        operationId: 'op_exec_unknown_001'
      })
      expect(exec4.status).toBe('outcome_unknown')
      expect(exec4.retryAllowed).toBe(false)
      const unknownLedger = JSON.parse(
        await fs.readFile(path.join(svc.getLedgerDir(), 'op_exec_unknown_001.json'), 'utf8')
      ) as { status: string; retryAllowed: boolean }
      expect(unknownLedger.status).toBe('outcome_unknown')
      expect(unknownLedger.retryAllowed).toBe(false)

      // 6. Cancel calls Chat/StopConversation
      const cancelled = await svc.cancelCall({ conversationId: VALID_CONV_ID, taskId: VALID_TASK_ID })
      expect(cancelled.status).toBe('cancelled')
      expect(stopConvSeen).toBe(VALID_CONV_ID)
    })
  })

  it('readback hits GetTaskHistoryV2 cache with 0 writes when already present, and does single idempotent viewResultPrompt pull only when missing', async () => {
    await withTempDir(async (dir) => {
      const stateDir = path.join(dir, 'beisen-web')
      await seedBeisenSessionFile(stateDir)
      const qPolicy = makeEncryptedQuarkPolicy(600)
      let hasResultInHistory = false
      let chatPostCount = 0

      const mockFetch: typeof globalThis.fetch = async (input) => {
        const u = new URL(String(input))
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkKey) {
          return makeJsonResponse({
            code: 200,
            data: { p: qPolicy.p, vt: 'v1', tl: 600, tid: 616719, uid: 642161230 }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.quarkPolicy) {
          return makeJsonResponse({ code: 200, data: { tp: qPolicy.tp } })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.asyncTasks) {
          return makeJsonResponse({
            code: '0',
            data: {
              items: [
                {
                  asyncTaskId: VALID_ASYNC_ID,
                  agentCode: 'AIRecruiter',
                  taskId: VALID_TASK_ID,
                  label: '朱鹏的外呼任务',
                  logicalStatus: 'CompletedUnread',
                  customStatusText: '外呼拨打完成',
                  startTime: '2026-12-16 14:31',
                  endTime: '2026-12-16 14:32',
                  viewResultPrompt: '查看朱鹏的外呼任务执行结果'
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
              items: hasResultInHistory
                ? [
                    {
                      conversationId: 'conv-rb-1',
                      status: 'completed',
                      messageParts: [{ content: '查看朱鹏的外呼任务执行结果' }],
                      turnMessages: [
                        {
                          role: 'assistant',
                          messageKind: 'content',
                          content: [
                            {
                              content:
                                '朱鹏的外呼任务执行结果如下：\n\n| 应聘者 | 外呼状态 | 通话时长 | 通话摘要 |\n| --- | --- | --- | --- |\n| 朱鹏 | 未接通 | — | — |'
                            }
                          ]
                        }
                      ]
                    }
                  ]
                : []
            }
          })
        }
        if (u.pathname === BEISEN_MAVENS_ROUTES.chat) {
          chatPostCount += 1
          hasResultInHistory = true
          return makeSseResponse([
            {
              id: '1',
              data: {
                event_type: 'agent_message',
                task_id: VALID_TASK_ID,
                conversation_id: 'conv-rb-1',
                metadata: { kind: 'text_message' },
                parts: [
                  {
                    text:
                      '| 项目 | 详情 |\n|---|---|\n| 候选人 | 朱鹏 |\n| 通话状态 | 已接通 |\n| 通话时间 | 2026-12-16 14:31:55 |\n| 通话时长 | 2分52秒 |\n| 最终选择 | 2026-12-17 14:00-15:00 |\n| 面试方式 | 线上远程视频面试 |\n\n**📝 通话摘要**\n\n候选人确认周四下午两点参加线上视频面试，联系电话 15755172171。'
                  }
                ]
              }
            },
            {
              id: '2',
              data: {
                event_type: 'task_status_update',
                task_id: VALID_TASK_ID,
                conversation_id: 'conv-rb-1',
                state: 'completed',
                status: 'completed'
              }
            }
          ])
        }
        throw new Error(`Unexpected URL: ${u.pathname}`)
      }

      const svc = new BeisenMavensPhoneService({
        stateDir,
        fetchImpl: mockFetch,
        nowFn: () => CST_14_30
      })

      // First readback: history missing -> single viewResultPrompt pull (writesPerformed=1)
      const r1 = await svc.readback({ taskId: VALID_TASK_ID })
      expect(r1.ok).toBe(true)
      expect(r1.source).toBe('view_result_prompt')
      expect(r1.writesPerformed).toBe(1)
      expect(chatPostCount).toBe(1)
      expect(r1.callSummary?.callStatus).toBe('已接通')
      expect(r1.callSummary?.callDuration).toBe('2分52秒')
      expect(r1.callSummary?.selectedSlot).toBe('2026-12-17 14:00-15:00')
      expect(r1.callSummary?.summary).toContain('157****2171')
      expect(r1.callSummary?.summary).not.toContain('15755172171')

      // Second readback: hits history cache purely read-only (writesPerformed=0, chatPostCount stays 1!)
      const r2 = await svc.readback({ taskId: VALID_TASK_ID })
      expect(r2.ok).toBe(true)
      expect(r2.source).toBe('history_cache')
      expect(r2.writesPerformed).toBe(0)
      expect(chatPostCount).toBe(1)
      expect(r2.callSummary?.candidateName).toBe('朱鹏')
      expect(r2.callSummary?.callStatus).toBe('未接通')
    })
  })

  it('sanitizes PII/secrets, parses SSE split UTF-8 chunks, and enforces guard matrix via host.toolRegistry', async () => {
    const sanitized = sanitizeBeisenPhoneText(
      'cookie: Tita_PC=abc123\nMobile=15755172171 email=test@ciqtek.com ?quark_s=deadbeef12345678&sig=feedface99 Bearer tok_xyz'
    )
    expect(sanitized).toContain('157****2171')
    expect(sanitized).not.toContain('15755172171')
    expect(sanitized).not.toContain('test@ciqtek.com')
    expect(sanitized).not.toContain('deadbeef12345678')
    expect(sanitized).not.toContain('feedface99')
    expect(sanitized).not.toContain('tok_xyz')

    // Verify SSE parser handles split multibyte UTF-8 across chunks
    const frames: string[] = []
    const parser = new MavensSseParser((f) => frames.push(f.data))
    const rawBytes = new TextEncoder().encode(
      'id: 1\ndata: {"event_type":"agent_message","metadata":{"kind":"text_message"},"parts":[{"text":"外呼拨打完成"}]}\n\n'
    )
    parser.push(rawBytes.subarray(0, 45))
    parser.push(rawBytes.subarray(45))
    parser.finish()
    expect(frames).toHaveLength(1)
    const interpreted = interpretMavensSseEvent(JSON.parse(frames[0]!) as Record<string, unknown>)
    expect(interpreted.type).toBe('text')
    expect(interpreted.text).toBe('外呼拨打完成')

    // Verify 4-column table parser
    const parsedTable = parseStructuredCallSummary(
      '| 应聘者 | 外呼状态 | 通话时长 | 通话摘要 |\n| --- | --- | --- | --- |\n| 朱鹏 | 已接通 | 1分20秒 | 确认周五面试 |'
    )
    expect(parsedTable.candidateName).toBe('朱鹏')
    expect(parsedTable.callStatus).toBe('已接通')
    expect(parsedTable.callDuration).toBe('1分20秒')
    expect(parsedTable.summary).toBe('确认周五面试')

    // Direct guard matrix checks
    expect(
      evaluateBeisenPhoneToolGuard({
        toolName: BEISEN_PHONE_CALL_TOOL_NAME,
        args: { action: 'preview' },
        callerBotHandle: 'beisen'
      }).allowed
    ).toBe(true)
    expect(
      evaluateBeisenPhoneToolGuard({
        toolName: BEISEN_PHONE_STATUS_TOOL_NAME,
        callerBotHandle: 'zp',
        isDispatcherSession: true
      }).allowed
    ).toBe(true)
    expect(
      evaluateBeisenPhoneToolGuard({
        toolName: BEISEN_PHONE_READBACK_TOOL_NAME,
        callerBotHandle: 'boss'
      })
    ).toMatchObject({ allowed: false, code: 'BEISEN_PHONE_BOT_ROLE_FORBIDDEN' })

    // Verify host.toolRegistry enforces guard too
    await withTempDir(async (dir) => {
      const host = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, 'ws'),
        platformStateRoot: path.join(dir, 'state')
      })
      try {
        await expect(
          host.toolRegistry.invokeTool(
            BEISEN_PHONE_CALL_TOOL_NAME,
            { action: 'execute', confirmedByUser: true },
            { callerBotHandle: 'beisen', isAutomatedTurn: true, automatedTurnSource: 'source.kind:schedule' }
          )
        ).rejects.toMatchObject({ code: 'SCHEDULED_TURN_MUTATION_FORBIDDEN' })
      } finally {
        host.dispose()
      }
    })
  })
})

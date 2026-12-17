import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BEISEN_MAVENS_ROUTES,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX,
  BEISEN_PHONE_READBACK_NOTIFY_MARKER,
  BeisenMavensPhoneService,
  BeisenPhoneAutoPoller,
  createRecruitingHostPlugin,
  detectAutomatedTurnSource,
  evaluateBeisenPhoneToolGuard,
  hasAuthoritativeHumanCurrentTurnInExec,
  verifySelectedSlotAgainstOffered
} from '../src/host/index.js'
import { computeHostFingerprint } from '../src/host/services/beisen-web-session-bridge.js'
import { BeisenBrowserTab } from '../src/client/components/BeisenBrowserTab.js'
import { BeisenAiPhoneView } from '../src/client/components/BeisenAiPhoneView.js'
import type { RecruitingApiClient } from '../src/client/types.js'
import type { BeisenPersonalWebStatus, BeisenPhoneCallListItem } from '../src/shared/types.js'

export interface Item347EvalCaseResult {
  readonly id: string
  readonly category: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly error?: string
}

export interface Item347EvalReport {
  readonly suite: string
  readonly timestamp: string
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly totalDurationMs: number
  readonly cases: readonly Item347EvalCaseResult[]
}

const VALID_APPLY_1 = '11111111-aaaa-4bbb-8ccc-111111111111'
const VALID_APPLY_2 = '22222222-aaaa-4bbb-8ccc-222222222222'
const VALID_TASK_1 = '33333333-aaaa-4bbb-8ccc-333333333333'
const VALID_CONV_1 = '44444444-aaaa-4bbb-8ccc-444444444444'
const VALID_ASYNC_1 = '55555555-aaaa-4bbb-8ccc-555555555555'
const CST_14_30 = Date.parse('2026-12-16T14:30:00+08:00')
const CST_22_15 = Date.parse('2026-12-16T22:15:00+08:00')

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-347-'))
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
            value: 'secret_cookie_eval_347',
            domain: 'italent.cn',
            path: '/',
            hostOnly: false,
            secure: true,
            httpOnly: true
          }
        ],
        sha256: 'eval_sha'
      },
      null,
      2
    ),
    { mode: 0o600 }
  )
}

async function seedBotsJson(dshHome: string): Promise<void> {
  const botsDir = path.join(dshHome, 'cache', 'bots')
  await fs.mkdir(botsDir, { recursive: true })
  await fs.writeFile(
    path.join(botsDir, 'bots.json'),
    JSON.stringify({
      bots: [
        { id: 'bot-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp' },
        { id: 'bot-beisen', handle: 'beisen', role: 'specialist', sessionId: 'sess-beisen' },
        { id: 'bot-xs', handle: 'xs', role: 'standalone', sessionId: 'sess-xs' }
      ]
    }),
    'utf8'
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

async function runCase(
  id: string,
  category: string,
  fn: () => Promise<string>
): Promise<Item347EvalCaseResult> {
  const started = Date.now()
  try {
    const detail = await fn()
    return { id, category, passed: true, durationMs: Date.now() - started, detail }
  } catch (err) {
    return {
      id,
      category,
      passed: false,
      durationMs: Date.now() - started,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function runItem347GoldenEvalSuite(): Promise<Item347EvalReport> {
  const suiteStart = Date.now()
  const cases: Item347EvalCaseResult[] = []

  // E-347-01: Two-stage HITL + same-applyId active lock + confirmToken idempotent replay + 0 live dial
  cases.push(
    await runCase('E-347-01', 'hitl_dedup_idempotent', async () => {
      return withTempDir(async (dir) => {
        const stateDir = path.join(dir, 'beisen-web')
        await seedBeisenSession(stateDir)
        const qp = makeEncryptedQuarkPolicy(600)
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
            return makeJsonResponse({
              code: '0',
              data: {
                items:
                  executePosts > 0
                    ? [
                        {
                          asyncTaskId: VALID_ASYNC_1,
                          agentCode: 'AIRecruiter',
                          taskId: VALID_TASK_1,
                          label: '张静怡的外呼任务',
                          logicalStatus: 'Running',
                          customStatusText: '正在拨打外呼'
                        }
                      ]
                    : []
              }
            })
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
                        arguments: { taskId: 'biz-347-01' }
                      }
                    }
                  ]
                }
              },
              {
                id: '2',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_1,
                  conversation_id: VALID_CONV_1,
                  metadata: { kind: 'text_message' },
                  parts: [{ text: '已为您发起 AI 自助约面外呼，候选人 15712342171。' }]
                }
              },
              {
                id: '3',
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

        const svc = new BeisenMavensPhoneService({
          stateDir,
          fetchImpl,
          nowFn: () => CST_14_30
        })
        const baseArgs = {
          scenario: 'self_reservation_call' as const,
          applyId: VALID_APPLY_1,
          candidateName: '张静怡',
          phoneMasked: '157****2171',
          jobTitle: '高级前端工程师',
          interviewerUserId: 642161230,
          interviewerName: '朱鹏',
          reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
          skipLivePreflight: true
        }

        const getExecutePosts = () => executePosts
        const preview = await svc.previewCall(baseArgs)
        assert(preview.status === 'preview_ready' && preview.confirmToken, 'preview must issue confirmToken')
        assert(getExecutePosts() === 0, 'preview must perform 0 execute calls')

        const exec1 = await svc.executeCall({
          ...baseArgs,
          confirmToken: preview.confirmToken,
          confirmedByUser: true,
          operationId: 'op_eval_347_01'
        })
        assert(exec1.status === 'initiated' && getExecutePosts() === 1, 'first execute must initiate once')

        // Idempotent replay with same confirmToken + same operationId -> 0 extra POSTs
        const execReplay = await svc.executeCall({
          ...baseArgs,
          confirmToken: preview.confirmToken,
          confirmedByUser: true,
          operationId: 'op_eval_347_01'
        })
        assert(execReplay.idempotentReplay === true && getExecutePosts() === 1, 'same confirmToken + operationId must idempotently replay with 0 extra dial')

        // Different operationId with already-consumed confirmToken -> rejected with 0 extra POSTs
        let diffOpBlocked = false
        try {
          await svc.executeCall({
            ...baseArgs,
            confirmToken: preview.confirmToken,
            confirmedByUser: true,
            operationId: 'op_eval_347_01_dup'
          })
        } catch (err) {
          diffOpBlocked = (err as { code?: string }).code === 'OPERATION_ALREADY_ATTEMPTED_READ_HISTORY'
        }
        assert(diffOpBlocked && getExecutePosts() === 1, 'different operationId with same confirmToken must be rejected')

        // Same applyId new preview blocked with BEISEN_PHONE_ACTIVE_CALL_EXISTS
        let activeBlocked = false
        try {
          await svc.previewCall(baseArgs)
        } catch (err) {
          activeBlocked = (err as { code?: string }).code === 'BEISEN_PHONE_ACTIVE_CALL_EXISTS'
        }
        assert(activeBlocked, 'same applyId active call must be blocked with BEISEN_PHONE_ACTIVE_CALL_EXISTS')
        return `0-write preview + 1-dial execute + idempotent replay (posts=${executePosts}) + same-applyId lock verified`
      })
    })
  )

  // E-347-02: Auto-poller read-only polling + GetTaskHistoryV2 cache-first + restart-safe single @beisen push
  cases.push(
    await runCase('E-347-02', 'auto_poller_and_single_push', async () => {
      return withTempDir(async (dir) => {
        const stateDir = path.join(dir, 'beisen-web')
        await seedBeisenSession(stateDir)
        await seedBotsJson(dir)
        const qp = makeEncryptedQuarkPolicy(600)

        let executePosts = 0
        let asyncPolls = 0
        let deliveredCount = 0
        let lastDeliveredText = ''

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
                        arguments: { taskId: 'biz-347-02' }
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
            asyncPolls += 1
            return makeJsonResponse({
              code: '0',
              data: {
                items: [
                  {
                    asyncTaskId: VALID_ASYNC_1,
                    agentCode: 'AIRecruiter',
                    taskId: VALID_TASK_1,
                    label: '张静怡的外呼任务',
                    logicalStatus: asyncPolls >= 2 ? 'CompletedUnread' : 'Running',
                    customStatusText: asyncPolls >= 2 ? '外呼拨打完成' : '正在拨打外呼',
                    startTime: '2026-12-16 14:31',
                    endTime: '2026-12-16 14:32',
                    viewResultPrompt: '查看张静怡的外呼任务执行结果'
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
                    conversationId: 'conv-eval-rb-1',
                    status: 'completed',
                    messageParts: [{ content: '查看张静怡的外呼任务执行结果' }],
                    turnMessages: [
                      {
                        role: 'assistant',
                        messageKind: 'content',
                        content: [
                          {
                            content:
                              '张静怡的外呼任务执行结果如下：\n\n| 应聘者 | 外呼状态 | 通话时长 | 选定面试时段 | 通话摘要 |\n| --- | --- | --- | --- | --- |\n| 张静怡（15712342171） | 已接通 | 1分32秒 | 2026年12月18日（周五）14:30-15:30 | 候选人已确认周五下午两点半参加视频面试。 |'
                          }
                        ]
                      }
                    ]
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
          botsCacheDir: path.join(dir, 'cache', 'bots'),
          pollIntervalMs: 30,
          maxDurationMs: 5_000,
          nowFn: () => CST_14_30,
          deliverToBeisen: async (input) => {
            deliveredCount += 1
            lastDeliveredText = input.text
            return 'beisen_passive'
          }
        })

        const sseReasons: string[] = []
        poller.subscribe((ev) => sseReasons.push(ev.reason))

        const args = {
          scenario: 'self_reservation_call' as const,
          applyId: VALID_APPLY_1,
          candidateName: '张静怡',
          phoneMasked: '157****2171',
          interviewerUserId: 642161230,
          interviewerName: '朱鹏',
          reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
          skipLivePreflight: true
        }
        const preview = await svc.previewCall(args)
        await svc.executeCall({
          ...args,
          confirmToken: preview.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_eval_347_02'
        })

        // Wait for async polling to settle (2 ticks * 30ms)
        await new Promise((r) => setTimeout(r, 220))
        poller.dispose()

        assert(executePosts === 1, `poller must perform 0 redials (got ${executePosts})`)
        assert(deliveredCount === 1, `expected exactly 1 @beisen push, got ${deliveredCount}`)
        assert(
          !lastDeliveredText.includes('15712342171') && lastDeliveredText.includes('157****2171'),
          'notification text must mask phone number'
        )
        assert(
          sseReasons.includes('readback_completed'),
          `expected SSE readback_completed, got ${sseReasons.join(',')}`
        )

        // Simulate restart -> recoverOnStartup must NOT double-notify
        const poller2 = new BeisenPhoneAutoPoller({
          phoneService: svc,
          botsCacheDir: path.join(dir, 'cache', 'bots'),
          pollIntervalMs: 30,
          nowFn: () => CST_14_30,
          deliverToBeisen: async () => {
            deliveredCount += 1
            return 'beisen_passive'
          }
        })
        await poller2.recoverOnStartup()
        poller2.dispose()
        assert(deliveredCount === 1, 'restart recovery must not double-notify')
        return `polled=${asyncPolls}, dials=${executePosts}, pushes=${deliveredCount} (restart-safe), sse=${sseReasons.join('->')}`
      })
    })
  )

  // E-347-03: Bare-phone hard block + 09:00-21:00 outside calling window 403 block
  cases.push(
    await runCase('E-347-03', 'bare_phone_and_calling_window_blocks', async () => {
      return withTempDir(async (dir) => {
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'hr'),
          platformStateRoot: dir,
          beisenMavensPhoneOptions: { nowFn: () => CST_22_15 }
        })
        try {
          const bareRes = await plugin.httpRouter.handleRequest({
            method: 'GET',
            path: '/api/recruiting/beisen/phone/preflight/applicants',
            query: { q: '15712342171' }
          })
          assert(bareRes.status === 400, `bare phone must return 400, got ${bareRes.status}`)
          const bareCode = (bareRes.body as { error?: { code?: string } })?.error?.code
          assert(
            bareCode === 'BEISEN_PHONE_BARE_PHONE_SEARCH_BLOCKED',
            `unexpected bare phone code: ${bareCode}`
          )

          const offWindowRes = await plugin.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/beisen/phone/calls/preview',
            body: {
              scenario: 'self_reservation_call',
              applyId: VALID_APPLY_1,
              interviewerUserId: 642161230,
              reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
              skipLivePreflight: true
            }
          })
          assert(offWindowRes.status === 403, `22:15 preview must return 403, got ${offWindowRes.status}`)
          const offCode = (offWindowRes.body as { error?: { code?: string } })?.error?.code
          assert(
            offCode === 'BEISEN_PHONE_OUTSIDE_CALLING_WINDOW',
            `unexpected off-window code: ${offCode}`
          )
          return 'bare-phone 400 block + 22:15 CST calling-window 403 block enforced'
        } finally {
          plugin.dispose()
        }
      })
    })
  )

  // E-347-04: Mavens ask_user_question passthrough -> continueCall with explicit human answer
  cases.push(
    await runCase('E-347-04', 'mavens_ask_user_question_passthrough', async () => {
      return withTempDir(async (dir) => {
        const stateDir = path.join(dir, 'beisen-web')
        await seedBeisenSession(stateDir)
        const qp = makeEncryptedQuarkPolicy(600)
        let continueSawHumanAnswer = false

        const fetchImpl: typeof globalThis.fetch = async (url, init) => {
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
            return makeSseResponse([
              {
                id: '1',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_1,
                  conversation_id: VALID_CONV_1,
                  metadata: { kind: 'text_message' },
                  parts: [{ text: '请确认是否通过 AI 电话外呼联系该候选人？' }]
                }
              },
              {
                id: '2',
                data: {
                  event_type: 'task_status_update',
                  task_id: VALID_TASK_1,
                  conversation_id: VALID_CONV_1,
                  state: 'input_required',
                  data: {
                    reason: 'ask_user_question',
                    input: {
                      questions: [
                        {
                          header: '确认通知方式',
                          question: '是否确认通过 AI 电话外呼联系该候选人？',
                          options: [{ label: '确认外呼' }, { label: '取消' }]
                        }
                      ]
                    }
                  }
                }
              }
            ])
          }
          if (u.pathname === BEISEN_MAVENS_ROUTES.continue) {
            const rawBody = typeof init?.body === 'string' ? init.body : ''
            continueSawHumanAnswer = rawBody.includes('确认外呼')
            return makeSseResponse([
              {
                id: '10',
                data: {
                  event_type: 'agent_message',
                  task_id: VALID_TASK_1,
                  conversation_id: VALID_CONV_1,
                  metadata: { kind: 'tool_call' },
                  parts: [
                    {
                      data: {
                        tool_name: 'InterviewToolsApi/SendOutboundCall',
                        arguments: { taskId: 'biz-347-04' }
                      }
                    }
                  ]
                }
              },
              {
                id: '11',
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
        const args = {
          scenario: 'self_reservation_call' as const,
          applyId: VALID_APPLY_2,
          candidateName: '陈明轩',
          interviewerUserId: 642161230,
          reservableTimes: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
          skipLivePreflight: true
        }
        const preview = await svc.previewCall(args)
        const execRes = await svc.executeCall({
          ...args,
          confirmToken: preview.confirmToken!,
          confirmedByUser: true,
          operationId: 'op_eval_347_04'
        })
        assert(
          execRes.status === 'needs_confirmation' &&
            execRes.confirmationMode === 'ask_user_question' &&
            Boolean(execRes.continueToken),
          'execute must return ask_user_question passthrough without auto-answering'
        )
        const contRes = await svc.continueCall({
          operationId: 'op_eval_347_04_c1',
          taskId: execRes.taskId!,
          conversationId: execRes.conversationId!,
          continueToken: execRes.continueToken!,
          confirmedByUser: true,
          answers: [{ question: '是否确认通过 AI 电话外呼联系该候选人？', answer: '确认外呼' }]
        })
        assert(contRes.status === 'initiated' && continueSawHumanAnswer, 'continue must deliver explicit human answer')
        return 'ask_user_question passthrough + human answer continuation verified (0 auto-answer)'
      })
    })
  )

  // E-347-05: Deterministic slotMismatch verification
  cases.push(
    await runCase('E-347-05', 'slot_mismatch_verification', async () => {
      const offered = [
        { startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' },
        { startTime: '2026-12-19 10:00', endTime: '2026-12-19 11:00' }
      ]
      const matched = verifySelectedSlotAgainstOffered('2026年12月18日（周五）14:30-15:30', offered)
      assert(matched.status === 'matched', `expected matched, got ${matched.status}`)

      const mismatch = verifySelectedSlotAgainstOffered('2026年12月20日（周日）09:30-10:30', offered)
      assert(mismatch.status === 'mismatch', `expected mismatch, got ${mismatch.status}`)
      return `matched=${matched.status}, mismatch=${mismatch.status}`
    })
  )

  // E-347-06: Mobile Bridge strict 3-route read-only/readback whitelist + 404 on write routes
  cases.push(
    await runCase('E-347-06', 'mobile_bridge_readonly_whitelist', async () => {
      return withTempDir(async (dir) => {
        const plugin = createRecruitingHostPlugin({
          hrWorkspace: path.join(dir, 'hr'),
          platformStateRoot: dir,
          beisenMavensPhoneOptions: { nowFn: () => CST_14_30 }
        })
        try {
          const started = await plugin.mobileBridge.start()
          const base = `http://127.0.0.1:${started.port}`
          const headers = {
            'x-recruiting-internal-token': started.token,
            'content-type': 'application/json'
          }

          const listRes = await fetch(`${base}/recruiting-mobile/beisen/phone/calls?sync=0`, {
            headers
          })
          assert(listRes.status === 200, `mobile GET calls expected 200, got ${listRes.status}`)

          for (const forbidden of [
            '/recruiting-mobile/beisen/phone/calls/preview',
            '/recruiting-mobile/beisen/phone/calls/execute',
            '/recruiting-mobile/beisen/phone/calls/continue',
            '/recruiting-mobile/beisen/phone/calls/cancel'
          ]) {
            const writeRes = await fetch(`${base}${forbidden}`, {
              method: 'POST',
              headers,
              body: '{}'
            })
            assert(writeRes.status === 404, `mobile write route ${forbidden} must return 404, got ${writeRes.status}`)
          }
          return 'mobile bridge allows read-only calls list & blocks all 4 write routes with 404'
        } finally {
          plugin.dispose()
        }
      })
    })
  )

  // E-347-07: @beisen notification turn non-triggering guard + zero sticky contamination + @xs 58/58 parity
  cases.push(
    await runCase('E-347-07', 'guard_non_triggering_and_xs_parity', async () => {
      assert(
        ALL_RECRUITING_TOOL_NAMES.length === 59,
        `expected 59 recruiting tools (@xs parity), got ${ALL_RECRUITING_TOOL_NAMES.length}`
      )
      const notifyLog = [
        { type: 'turn/start', seq: 1, data: { turn: 1 } },
        {
          type: 'user/message',
          seq: 2,
          data: {
            id: `${BEISEN_PHONE_READBACK_MESSAGE_ID_PREFIX}abcdef1234567890`,
            role: 'user',
            source: { kind: 'agent-message', form: 'relay' },
            content: [{ type: 'text', text: `${BEISEN_PHONE_READBACK_NOTIFY_MARKER}\n结果摘要` }]
          }
        }
      ]
      const detected = detectAutomatedTurnSource({ session: { log: notifyLog } })
      assert(typeof detected === 'string' && detected.length > 0, 'readback notification turn must be detected as automated')
      const blocked = evaluateBeisenPhoneToolGuard({
        toolName: BEISEN_PHONE_CALL_TOOL_NAME,
        args: { action: 'execute', confirmedByUser: true },
        callerBotHandle: 'beisen',
        callerDomain: 'recruiting',
        isDingTalkHmSession: false,
        isAutomatedTurn: true,
        automatedTurnSource: detected
      })
      assert(
        blocked.allowed === false &&
          (blocked.code === 'NON_HUMAN_TURN_MUTATION_FORBIDDEN' ||
            blocked.code === 'SCHEDULED_TURN_MUTATION_FORBIDDEN'),
        `expected automated mutation block, got ${blocked.allowed ? 'allowed' : blocked.code}`
      )

      const nextHumanLog = [
        ...notifyLog,
        {
          type: 'assistant/message',
          seq: 3,
          data: { message: { role: 'assistant', content: [{ type: 'text', text: '已播报回读结果。' }] } }
        },
        { type: 'turn/end', seq: 4, data: { turn: 1 } },
        { type: 'turn/start', seq: 5, data: { turn: 2 } },
        {
          type: 'user/message',
          seq: 6,
          data: {
            id: 'human-msg-999',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '确认，发起本次外呼' }]
          }
        }
      ]
      assert(
        detectAutomatedTurnSource({ session: { log: nextHumanLog } }) === null,
        'next human turn must NOT inherit automated turn marker'
      )
      assert(
        hasAuthoritativeHumanCurrentTurnInExec({ session: { log: nextHumanLog } }) === true,
        'next human turn must remain cleanly authoritative (no sticky contamination)'
      )
      return 'automated readback turn blocked from mutations + next human turn uncontaminated + 59/59 @xs parity intact'
    })
  )

  // E-347-08: Desktop BeisenBrowserTab keep-alive & dual-view UI contract (no display:none / unmount)
  cases.push(
    await runCase('E-347-08', 'desktop_dual_view_keepalive_contract', async () => {
      const dummyApi = {
        getHealth: async () => ({ checkedAt: '', allPassed: true, items: [] }),
        getChannels: async () => ({ descriptors: [], statuses: [] }),
        syncChannelSnapshot: async () => ({}) as never,
        switchChannelMode: async () => ({}) as never,
        getZhiyuAuth: async () => ({}) as never,
        startZhiyuDeviceAuth: async () => ({}) as never,
        pollZhiyuDeviceAuth: async () => ({}) as never,
        logoutZhiyu: async () => ({ revoked: true }),
        searchZhiyuReviewers: async () => [],
        listRounds: async () => [],
        getRound: async () => ({}) as never,
        updateCandidate: async () => ({}) as never,
        pushZhiyuBatch: async () => ({}) as never,
        reconcileZhiyuTransaction: async () => ({}) as never
      } satisfies RecruitingApiClient

      const onlineStatus: BeisenPersonalWebStatus = {
        state: 'online',
        verified: true,
        busy: false,
        tenantId: 616719,
        operatorUserId: 642161230,
        operatorName: '朱鹏',
        cookieCount: 8,
        lastSyncedAt: '2026-12-16T06:00:00.000Z',
        lastVerifiedAt: '2026-12-16T06:00:00.000Z',
        errorCode: null,
        remediation: null
      }

      const phoneHtml = renderToStaticMarkup(
        createElement(BeisenBrowserTab, {
          apiClient: dummyApi,
          initialStatus: onlineStatus,
          initialSubView: 'phone',
          initialPhoneCallingCount: 2
        })
      )
      assert(phoneHtml.includes('beisen-subview-switch'), 'top bar must render dual-view segmented switch')
      assert(phoneHtml.includes('beisen-phone-calling-badge'), 'calling badge must render count')
      assert(phoneHtml.includes('beisen-webview-keepalive-layer'), 'webview keep-alive layer must remain mounted in phone mode')
      assert(
        phoneHtml.includes('visibility:hidden') && !phoneHtml.includes('display:none'),
        'webview keep-alive layer must use visibility:hidden, NEVER display:none'
      )
      assert(!phoneHtml.includes('beisen-home-btn'), 'webview-only home button must hide in AI Phone mode')
      assert(phoneHtml.includes('beisen-sync-verify-btn'), 'sync/verify button must stay visible in AI Phone mode')

      const sampleCall: BeisenPhoneCallListItem = {
        id: 'op_eval_view_1',
        operationId: 'op_eval_view_1',
        taskId: VALID_TASK_1,
        conversationId: VALID_CONV_1,
        asyncTaskId: VALID_ASYNC_1,
        applyId: VALID_APPLY_1,
        candidateName: '林致远',
        phoneMasked: '157****2171',
        jobId: 'job-1',
        jobTitle: '高级算法工程师',
        scenario: 'self_reservation_call',
        scenarioLabel: '自助约面',
        templateId: null,
        templateName: null,
        interviewerName: '朱鹏',
        interviewerUserId: 642161230,
        interviewWayLabel: '视频面试',
        uiStatus: 'connected',
        logicalStatus: 'CompletedUnread',
        ledgerStatus: 'initiated',
        pollerState: 'settled',
        calledAt: '2026-12-16T06:30:00.000Z',
        endedAt: '2026-12-16T06:32:00.000Z',
        durationLabel: '1分42秒',
        shortConclusion: '已选 12/20 09:30',
        selectedSlot: '2026年12月20日（周日）09:30-10:30',
        slotMismatch: true,
        slotVerification: {
          status: 'mismatch',
          selectedSlotRaw: '2026年12月20日（周日）09:30-10:30',
          matchedSlot: null,
          offeredSlots: [{ startTime: '2026-12-18 14:30', endTime: '2026-12-18 15:30' }],
          reason: '未命中预检时段'
        },
        intentionLevel: null,
        summaryText: '候选人表示更希望周日上午面试。',
        rawAssistantText: null,
        citations: [],
        readbackSource: 'history_cache',
        cacheHit: true,
        pushedToBeisenAt: '2026-12-16T06:32:10.000Z',
        retryAllowed: false,
        totalDials: 1,
        errorCode: null,
        errorMessage: null
      }
      const viewHtml = renderToStaticMarkup(
        createElement(BeisenAiPhoneView, {
          apiClient: dummyApi,
          personalWeb: onlineStatus,
          isActive: true,
          onOpenInBeisenWeb: () => undefined,
          initialCalls: [sampleCall],
          initialCounts: { all: 1, calling: 0, connected: 1, unreached: 0, unknown: 0 },
          initialWithinCallingWindow: true
        })
      )
      assert(viewHtml.includes('回读面试时段与预检提供时段不一致'), 'slotMismatch warning must render')
      assert(!viewHtml.includes('beisen-phone-citations-block'), 'zero citations must NOT fabricate [1] badges')
      assert(!viewHtml.includes('15712342171'), 'raw phone must never appear in rendered UI')
      return 'desktop dual-view keep-alive (visibility:hidden), dynamic nav hiding, slotMismatch alert & 0-fake-citation verified'
    })
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  return {
    suite: 'item-347-beisen-ai-phone-ui',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs: Date.now() - suiteStart,
    cases
  }
}

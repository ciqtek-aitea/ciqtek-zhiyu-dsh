import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BeisenConnectionsPanel } from '../src/client/components/BeisenConnectionsPanel.js'
import {
  formatBeisenOpenApiStatusLabel,
  resolveBeisenHeaderDotTones
} from '../src/client/lib/bots-panel-bridge.js'
import {
  createFetchRecruitingApiClient,
  parseBeisenStatusSsePayload
} from '../src/client/types.js'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
  BeisenProxyCallError,
  BeisenWorkflowService,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  HARD_BLOCKED_BEISEN_ACTIONS,
  ZhiyuClient,
  ZhiyuClientError
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import {
  beisenDualStatusResponseSchema,
  recruitingPluginConfigSchema
} from '../src/shared/schemas.js'
import type { BeisenDualStatusResponse, BeisenStatusSsePayload } from '../src/shared/types.js'

const execFileAsync = promisify(execFile)
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(THIS_DIR, '..')
const REPO_ROOT = path.resolve(PKG_ROOT, '..', '..')
const CLEANUP_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'cleanup-beisen-local-secrets.mjs')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-beisen-proxy-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const origBeisenEnv = {
  BEISEN_APP_KEY: process.env.BEISEN_APP_KEY,
  BEISEN_APP_SECRET: process.env.BEISEN_APP_SECRET,
  BEISEN_BASE_URL: process.env.BEISEN_BASE_URL
}

afterEach(async () => {
  if (origBeisenEnv.BEISEN_APP_KEY === undefined) delete process.env.BEISEN_APP_KEY
  else process.env.BEISEN_APP_KEY = origBeisenEnv.BEISEN_APP_KEY
  if (origBeisenEnv.BEISEN_APP_SECRET === undefined) delete process.env.BEISEN_APP_SECRET
  else process.env.BEISEN_APP_SECRET = origBeisenEnv.BEISEN_APP_SECRET
  if (origBeisenEnv.BEISEN_BASE_URL === undefined) delete process.env.BEISEN_BASE_URL
  else process.env.BEISEN_BASE_URL = origBeisenEnv.BEISEN_BASE_URL

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

async function seedZhiyuAuth(
  secretStore: SecretStore,
  overrides: Partial<{
    origin: string
    token: string
    userId: string
    userName: string
    agentId: string
    role: 'admin' | 'member'
    expiresAt: string
  }> = {}
) {
  await secretStore.setZhiyuCredential({
    origin: overrides.origin ?? 'https://zhiyu.ciqtek.com',
    token: overrides.token ?? 'sk_screening_test_hr_sara_token_001',
    userId: overrides.userId ?? 'oneid-hr-sara',
    userName: overrides.userName ?? '无锡Sara',
    agentId: overrides.agentId ?? 'agent-sara-1',
    role: overrides.role ?? 'member',
    expiresAt: overrides.expiresAt ?? new Date(Date.now() + 86_400_000).toISOString()
  })
}

function stableHash(val: unknown): string {
  const canonical = (v: unknown): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v)
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
    const keys = Object.keys(v as Record<string, unknown>).sort()
    return `{${keys
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return createHash('sha256').update(canonical(val)).digest('hex')
}

interface MockProxyUser {
  token: string
  userId: string
  userName: string
  proxyEnabled: boolean
  writeEnabled: boolean
}

interface MockProxyOptions {
  origin?: string
  connectorEnabled?: boolean
  probeBehavior?:
    | 'healthy'
    | 'upstream_401'
    | 'upstream_403_ip'
    | 'upstream_403_perm'
    | 'upstream_unreachable'
  users?: MockProxyUser[]
  onUpstreamCall?: (call: {
    action: string
    params: unknown
    query: unknown
    isWrite: boolean
    maxBatches: number
    userId: string
  }) =>
    | {
        mode: 'ok'
        data: unknown
        rows?: unknown[]
        summary?: Record<string, unknown>
      }
    | {
        mode: 'timeout'
      }
    | {
        mode: 'upstream_401' | 'upstream_401_m1_wire' | 'upstream_403_ip' | 'upstream_403_perm'
      }
}

function createMockZhiyuProxyHarness(options: MockProxyOptions = {}) {
  const origin = options.origin ?? 'https://zhiyu.ciqtek.com'
  const state = {
    connectorEnabled: options.connectorEnabled ?? true,
    probeBehavior: options.probeBehavior ?? ('healthy' as NonNullable<MockProxyOptions['probeBehavior']>),
    users: new Map<string, MockProxyUser>(
      (
        options.users ?? [
          {
            token: 'sk_screening_test_hr_sara_token_001',
            userId: 'oneid-hr-sara',
            userName: '无锡Sara',
            proxyEnabled: true,
            writeEnabled: true
          }
        ]
      ).map((u) => [u.token, u])
    )
  }

  const proxyRequests: Array<{
    url: string
    method: string
    headers: Record<string, string>
    body?: unknown
  }> = []
  const directBeisenCalls: string[] = []
  const auditLog: Array<{
    userId: string | null
    action: string
    purpose: string
    rowCount: number | null
    outcome: string
    httpStatus: number
  }> = []

  interface IdemRecord {
    intentId: string
    userId: string
    idempotencyKey: string
    action: string
    workflow: string
    payloadHash: string
    state: 'in_flight' | 'succeeded' | 'failed' | 'outcome_unknown'
    response: Record<string, unknown> | null
    errorCode: string | null
    errorMessage: string | null
    createdAt: string
    updatedAt: string
    completedAt: string | null
  }
  const idempotencyTable = new Map<string, IdemRecord>()
  const intentsById = new Map<string, IdemRecord>()
  let upstreamCount = 0
  let intentSeq = 0

  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('openapi.italent.cn')) {
      directBeisenCalls.push(url)
      return new Response(JSON.stringify({ code: 500, message: 'direct call forbidden in proxy test' }), {
        status: 500,
        headers: { 'content-type': 'application/json' }
      })
    }

    const hdrs = new Headers(init?.headers)
    const headerRecord: Record<string, string> = {}
    hdrs.forEach((v, k) => {
      headerRecord[k.toLowerCase()] = v
    })
    const parsedBody = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : undefined
    proxyRequests.push({
      url,
      method: init?.method ?? 'GET',
      headers: headerRecord,
      body: parsedBody
    })

    const parsedUrl = new URL(url)
    if (parsedUrl.origin !== origin) {
      return new Response(
        JSON.stringify({ ok: false, error: 'BEISEN_PROXY_HOST_FORBIDDEN', message: '不允许的 Host' }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )
    }

    // Step 2: Bearer token auth
    const auth = headerRecord.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const user = state.users.get(token)
    if (!token.startsWith('sk_screening_') || !user) {
      auditLog.push({
        userId: null,
        action: parsedUrl.pathname,
        purpose: '',
        rowCount: null,
        outcome: 'denied',
        httpStatus: 401
      })
      return new Response(
        JSON.stringify({
          ok: false,
          error: 'BEISEN_PROXY_AUTH_REQUIRED',
          healthState: 'auth_required',
          message: '知遇凭据无效或已过期'
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )
    }

    // Step 3: Connector enabled (Gravity Wave -> 503 zero CIQTEK leakage)
    if (!state.connectorEnabled) {
      auditLog.push({
        userId: user.userId,
        action: parsedUrl.pathname,
        purpose: '',
        rowCount: null,
        outcome: 'connector_unavailable',
        httpStatus: 503
      })
      return new Response(
        JSON.stringify({
          ok: false,
          error: 'BEISEN_PROXY_UNAVAILABLE',
          healthState: 'connector_disabled',
          message: '当前知遇服务未启用北森 OpenAPI 托管能力'
        }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      )
    }

    // Step 4: Fail-Closed HR whitelist
    if (!user.proxyEnabled) {
      auditLog.push({
        userId: user.userId,
        action: parsedUrl.pathname,
        purpose: '',
        rowCount: null,
        outcome: 'denied',
        httpStatus: 403
      })
      return new Response(
        JSON.stringify({
          ok: false,
          error: 'BEISEN_PROXY_ACCESS_DENIED',
          healthState: 'permission_denied',
          message: '当前账号暂未开通北森云端代理权限，请联系管理员开通'
        }),
        { status: 403, headers: { 'content-type': 'application/json' } }
      )
    }

    // GET /api/beisen-proxy/status
    if (parsedUrl.pathname === '/api/beisen-proxy/status' && (init?.method ?? 'GET') === 'GET') {
      const probe = parsedUrl.searchParams.get('probe') === '1'
      const nowIso = new Date().toISOString()
      let probeBody: Record<string, unknown> = {
        ok: true,
        ready: true,
        healthState: 'healthy',
        healthCode: null,
        healthMessage: '知遇云端托管代理已就绪',
        probe: { executed: false, state: 'skipped', checkedAt: null }
      }
      if (probe) {
        if (state.probeBehavior === 'upstream_401') {
          probeBody = {
            ok: false,
            ready: false,
            healthState: 'upstream_401',
            healthCode: 'BEISEN_TOKEN_REJECTED',
            healthMessage: '服务端北森连接器凭据认证失败(401)',
            probe: { executed: true, state: 'failed', checkedAt: nowIso }
          }
        } else if (state.probeBehavior === 'upstream_403_ip') {
          probeBody = {
            ok: false,
            ready: false,
            healthState: 'upstream_403_ip_or_perm',
            healthCode: 'CHECK_TRUSTED_IP',
            healthMessage: '北森开放平台拒绝服务端出口 IP（403）',
            probe: { executed: true, state: 'failed', checkedAt: nowIso }
          }
        } else if (state.probeBehavior === 'upstream_403_perm') {
          probeBody = {
            ok: false,
            ready: false,
            healthState: 'upstream_403_ip_or_perm',
            healthCode: 'CHECK_INTERFACE_AUTHORIZATION',
            healthMessage: '北森开放平台拒绝本次探活接口（403 接口未授权）',
            probe: { executed: true, state: 'failed', checkedAt: nowIso }
          }
        } else if (state.probeBehavior === 'upstream_unreachable') {
          probeBody = {
            ok: false,
            ready: false,
            healthState: 'unreachable',
            healthCode: 'BEISEN_UPSTREAM_UNREACHABLE',
            healthMessage: '知遇服务端暂时无法连接北森开放平台，请稍后重试',
            probe: { executed: true, state: 'failed', checkedAt: nowIso }
          }
        } else {
          probeBody = {
            ok: true,
            ready: true,
            healthState: 'healthy',
            healthCode: null,
            healthMessage: '知遇云端托管代理已验活就绪',
            probe: { executed: true, state: 'passed', checkedAt: nowIso }
          }
        }
      }
      return new Response(
        JSON.stringify({
          ...probeBody,
          transport: 'zhiyu_proxy',
          connectorEnabled: true,
          connectorConfigured: true,
          registryReady: true,
          endpointCount: 181,
          hardBlockedActions: [...HARD_BLOCKED_BEISEN_ACTIONS].sort(),
          user: {
            userId: user.userId,
            userName: user.userName,
            writeEnabled: user.writeEnabled
          },
          checkedAt: nowIso
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    // GET /api/beisen-proxy/writes?idempotencyKey=...
    if (parsedUrl.pathname === '/api/beisen-proxy/writes' && (init?.method ?? 'GET') === 'GET') {
      const idemKey = parsedUrl.searchParams.get('idempotencyKey')?.trim() ?? ''
      const row = idemKey ? idempotencyTable.get(`${user.userId}:${idemKey}`) : undefined
      if (!row || row.userId !== user.userId) {
        return new Response(
          JSON.stringify({ ok: false, error: 'BEISEN_WRITE_INTENT_NOT_FOUND', message: '未找到写入意图' }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          intentId: row.intentId,
          userId: row.userId,
          idempotencyKey: row.idempotencyKey,
          action: row.action,
          workflow: row.workflow,
          state: row.state,
          retryAllowed: false,
          upstreamHttpStatus: null,
          upstreamBusinessCode: null,
          errorCode: row.errorCode,
          errorMessage: row.errorMessage,
          response: row.response,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          completedAt: row.completedAt
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    // GET /api/beisen-proxy/writes/:intentId
    if (parsedUrl.pathname.startsWith('/api/beisen-proxy/writes/')) {
      const intentId = decodeURIComponent(parsedUrl.pathname.slice('/api/beisen-proxy/writes/'.length))
      const row = intentsById.get(intentId)
      if (!row || row.userId !== user.userId) {
        return new Response(
          JSON.stringify({ ok: false, error: 'BEISEN_WRITE_INTENT_NOT_FOUND', message: '未找到写入意图' }),
          { status: 404, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          ok: true,
          intentId: row.intentId,
          userId: row.userId,
          idempotencyKey: row.idempotencyKey,
          action: row.action,
          workflow: row.workflow,
          state: row.state,
          retryAllowed: false,
          upstreamHttpStatus: null,
          upstreamBusinessCode: null,
          errorCode: row.errorCode,
          errorMessage: row.errorMessage,
          response: row.response,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          completedAt: row.completedAt
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    // POST /api/beisen-proxy/call
    if (parsedUrl.pathname === '/api/beisen-proxy/call' && init?.method === 'POST') {
      const body = (parsedBody ?? {}) as {
        action: string
        params?: unknown
        query?: Record<string, unknown>
        executeWrite?: boolean
        confirmedByUser?: boolean
        purpose?: string
        maxBatches?: number
      }
      const action = String(body.action ?? '').trim()
      if (HARD_BLOCKED_BEISEN_ACTIONS.has(action)) {
        auditLog.push({
          userId: user.userId,
          action,
          purpose: String(body.purpose ?? ''),
          rowCount: null,
          outcome: 'hard_blocked',
          httpStatus: 403
        })
        return new Response(
          JSON.stringify({
            ok: false,
            error: BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
            message: '服务端已物理硬封禁 OpenAPI Offer 写操作'
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      }

      const isWrite = body.executeWrite === true
      const idemKey = headerRecord['idempotency-key']
      if (isWrite) {
        if (!user.writeEnabled) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: 'BEISEN_PROXY_ACCESS_DENIED',
              healthState: 'permission_denied',
              message: '当前账号仅开通只读代理权限'
            }),
            { status: 403, headers: { 'content-type': 'application/json' } }
          )
        }
        if (!idemKey) {
          return new Response(
            JSON.stringify({
              ok: false,
              error: 'BEISEN_INVALID_REQUEST',
              message: '写操作必须携带 Idempotency-Key'
            }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          )
        }
        const compositeKey = `${user.userId}:${idemKey}`
        const payloadHash = stableHash({
          action,
          query: body.query ?? {},
          params: body.params ?? {}
        })
        const existing = idempotencyTable.get(compositeKey)
        if (existing) {
          if (existing.payloadHash !== payloadHash) {
            return new Response(
              JSON.stringify({
                ok: false,
                error: 'BEISEN_IDEMPOTENCY_CONFLICT',
                intentId: existing.intentId,
                retryAllowed: false,
                message: '同一个 Idempotency-Key 对应了不同的北森写请求内容'
              }),
              { status: 409, headers: { 'content-type': 'application/json' } }
            )
          }
          if (existing.state === 'in_flight' || existing.state === 'outcome_unknown') {
            return new Response(
              JSON.stringify({
                ok: false,
                error: 'BEISEN_WRITE_OUTCOME_UNKNOWN',
                intentId: existing.intentId,
                retryAllowed: false,
                message: '原写请求结果未知，严禁重发写入，请先只读核验北森终态'
              }),
              { status: 409, headers: { 'content-type': 'application/json' } }
            )
          }
          auditLog.push({
            userId: user.userId,
            action,
            purpose: String(body.purpose ?? ''),
            rowCount: null,
            outcome: 'replayed',
            httpStatus: 200
          })
          return new Response(
            JSON.stringify({
              ...existing.response,
              replayed: true,
              intentId: existing.intentId
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }

        // New write intent
        intentSeq += 1
        const intentId = `bpw_mock_${intentSeq}`
        const ts = new Date().toISOString()
        const rec: IdemRecord = {
          intentId,
          userId: user.userId,
          idempotencyKey: idemKey,
          action,
          workflow: 'interview',
          payloadHash,
          state: 'in_flight',
          response: null,
          errorCode: null,
          errorMessage: null,
          createdAt: ts,
          updatedAt: ts,
          completedAt: null
        }
        idempotencyTable.set(compositeKey, rec)
        intentsById.set(intentId, rec)

        upstreamCount += 1
        const handlerRes = options.onUpstreamCall?.({
          action,
          params: body.params ?? {},
          query: body.query ?? {},
          isWrite: true,
          maxBatches: 1,
          userId: user.userId
        })
        if (handlerRes?.mode === 'timeout') {
          rec.state = 'outcome_unknown'
          rec.errorCode = 'BEISEN_WRITE_OUTCOME_UNKNOWN'
          rec.errorMessage = '上游北森写入超时，结果未知。严禁重发写入，请先只读核验终态。'
          rec.updatedAt = new Date().toISOString()
          auditLog.push({
            userId: user.userId,
            action,
            purpose: String(body.purpose ?? ''),
            rowCount: null,
            outcome: 'outcome_unknown',
            httpStatus: 504
          })
          return new Response(
            JSON.stringify({
              ok: false,
              error: 'BEISEN_WRITE_OUTCOME_UNKNOWN',
              intentId,
              retryAllowed: false,
              message: rec.errorMessage
            }),
            { status: 504, headers: { 'content-type': 'application/json' } }
          )
        }
        const okResp = {
          ok: true,
          mode: 'executed',
          action,
          name: action,
          workflow: 'interview',
          write: true,
          hitlTier: 'auto_write',
          requiresUserConfirmation: false,
          replayed: false,
          intentId,
          summary: (handlerRes && handlerRes.mode === 'ok' && handlerRes.summary) || {
            action,
            http: 200,
            code: 200,
            status: 'ACCEPTED_NEEDS_READBACK'
          },
          data: (handlerRes && handlerRes.mode === 'ok' ? handlerRes.data : { created: true }),
          checkedAt: new Date().toISOString()
        }
        rec.state = 'succeeded'
        rec.response = okResp
        rec.completedAt = new Date().toISOString()
        rec.updatedAt = rec.completedAt
        auditLog.push({
          userId: user.userId,
          action,
          purpose: String(body.purpose ?? ''),
          rowCount: null,
          outcome: 'ok',
          httpStatus: 200
        })
        return new Response(JSON.stringify(okResp), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }

      // Read path
      upstreamCount += 1
      const handlerRes = options.onUpstreamCall?.({
        action,
        params: body.params ?? {},
        query: body.query ?? {},
        isWrite: false,
        maxBatches: body.maxBatches ?? 1,
        userId: user.userId
      })
      if (handlerRes?.mode === 'upstream_401') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'BEISEN_TOKEN_REJECTED',
            healthState: 'upstream_401',
            message: '服务端北森连接器凭据认证失败(401)'
          }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        )
      }
      if (handlerRes?.mode === 'upstream_401_m1_wire') {
        // Exact M1 server wire response on call-path upstream 401 (no healthState field)
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'BEISEN_UPSTREAM_UNAUTHORIZED',
            reason: 'CHECK_INTERFACE_AUTHORIZATION',
            message: '北森上游认证失败（401）'
          }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        )
      }
      if (handlerRes?.mode === 'upstream_403_perm') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'BEISEN_UPSTREAM_UNAUTHORIZED',
            reason: 'CHECK_INTERFACE_AUTHORIZATION',
            message: '北森开放平台拒绝访问（403 接口未授权）'
          }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        )
      }
      if (handlerRes?.mode === 'upstream_403_ip') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: 'BEISEN_UPSTREAM_UNAUTHORIZED',
            healthState: 'upstream_403_ip_or_perm',
            reason: 'CHECK_TRUSTED_IP',
            message: '北森开放平台拒绝服务端出口 IP（403）'
          }),
          { status: 502, headers: { 'content-type': 'application/json' } }
        )
      }
      const rows =
        handlerRes?.mode === 'ok'
          ? (handlerRes.rows ?? (Array.isArray(handlerRes.data) ? handlerRes.data : []))
          : [{ jobCode: 'J10172', jobTitle: '光学算法工程师' }]
      const data = handlerRes?.mode === 'ok' ? handlerRes.data : rows
      const summary =
        (handlerRes?.mode === 'ok' && handlerRes.summary) || {
          action,
          http: 200,
          code: 200,
          status: 'DATA_RETURNED',
          count: rows.length,
          complete: true
        }
      auditLog.push({
        userId: user.userId,
        action,
        purpose: String(body.purpose ?? ''),
        rowCount: rows.length,
        outcome: 'ok',
        httpStatus: 200
      })
      return new Response(
        JSON.stringify({
          ok: true,
          mode: 'read',
          action,
          name: action,
          workflow: 'demand',
          write: false,
          hitlTier: 'read_only',
          requiresUserConfirmation: false,
          replayed: false,
          intentId: null,
          summary,
          data,
          rows,
          checkedAt: new Date().toISOString()
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    return new Response(JSON.stringify({ ok: false, error: 'NOT_FOUND' }), { status: 404 })
  })

  return {
    state,
    fetchImpl: fetchImpl as unknown as typeof globalThis.fetch,
    fetchMock: fetchImpl,
    proxyRequests,
    directBeisenCalls,
    auditLog,
    getUpstreamCount: () => upstreamCount
  }
}

const VALID_SILENT_INTERVIEW_PARAMS = {
  applyId: '11111111-2222-3333-4444-555555555557',
  createdBy: 3003,
  interviewWayId: 3,
  videoTool: { videoWay: 4 },
  evaluationTableId: '11111111-2222-3333-4444-555555555556',
  interviewStartTime: '2026-12-28T14:00:00',
  interviewEndTime: '2026-12-28T15:00:00',
  elinkTabs: ['1'],
  applicantNoticeSetting: [],
  interviewerNoticeSetting: []
}

describe('M2 Unit Tests: ConfigStore, ZhiyuClient proxy transport & exact error code passthrough', () => {
  it('defaults beisenOpenApiMode to proxy in Zod schema and ConfigStore sync cache, refreshing live on updates', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'wb') })

    // Default before any file exists
    expect(configStore.getBeisenOpenApiModeSync()).toBe('proxy')
    expect(configStore.hasExplicitBeisenOpenApiModeSync()).toBe(false)

    // Zod schema defaults omitted beisenOpenApiMode to 'proxy'
    const parsed = recruitingPluginConfigSchema.parse({
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      hrWorkspace: path.join(dir, 'wb'),
      recruitingSkillsPath: '',
      nodeBinaryPath: '',
      attachmentPolicy: 'original-attachment-only',
      theme: 'system',
      defaultCandidateLimit: 10,
      deviceId: 'dev-1',
      deviceName: 'Mac',
      liepinSessionPath: '/tmp/lp.json'
    })
    expect(parsed.beisenOpenApiMode).toBe('proxy')

    // Live switch to direct and back to proxy refreshes sync cache + fires listener
    await configStore.getConfig()
    const seenModes: Array<string | undefined> = []
    const unsub = configStore.onConfigChange((cfg) => seenModes.push(cfg.beisenOpenApiMode))
    try {
      await configStore.updateConfig({ beisenOpenApiMode: 'direct' })
      expect(configStore.getBeisenOpenApiModeSync()).toBe('direct')
      expect(configStore.hasExplicitBeisenOpenApiModeSync()).toBe(true)

      // Fresh ConfigStore hydrates persisted 'direct' synchronously
      const reloaded = new ConfigStore({ hrWorkspace: path.join(dir, 'wb') })
      expect(reloaded.getBeisenOpenApiModeSync()).toBe('direct')
      expect(reloaded.hasExplicitBeisenOpenApiModeSync()).toBe(true)

      await configStore.updateConfig({ beisenOpenApiMode: 'proxy' })
      expect(configStore.getBeisenOpenApiModeSync()).toBe('proxy')
      expect(seenModes).toEqual(['direct', 'proxy'])
    } finally {
      unsub()
    }
  })

  it('enforces origin consistency, expiry, redirect=error, device header, Idempotency-Key, and exact BEISEN_* error passthrough in ZhiyuClient', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'wb') })
    const secretStore = new SecretStore({ mode: 'memory' })

    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    const client = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. Missing credential -> BEISEN_PROXY_AUTH_REQUIRED (0 fetch calls)
    await expect(client.getBeisenProxyStatus()).rejects.toMatchObject({
      code: 'BEISEN_PROXY_AUTH_REQUIRED',
      status: 401
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. Origin mismatch -> BEISEN_PROXY_AUTH_REQUIRED (0 fetch calls)
    await seedZhiyuAuth(secretStore, { origin: 'https://zhiyu.gamstek.com' })
    await expect(client.getBeisenProxyStatus()).rejects.toMatchObject({
      code: 'BEISEN_PROXY_AUTH_REQUIRED',
      status: 401
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // 3. Expired token -> BEISEN_PROXY_AUTH_REQUIRED (0 fetch calls)
    await seedZhiyuAuth(secretStore, {
      origin: 'https://zhiyu.ciqtek.com',
      expiresAt: new Date(Date.now() - 60_000).toISOString()
    })
    await expect(client.getBeisenProxyStatus()).rejects.toMatchObject({
      code: 'BEISEN_PROXY_AUTH_REQUIRED',
      status: 401
    })
    expect(fetchMock).not.toHaveBeenCalled()

    // 4. Exact error code passthrough for ALL 8 server business error codes (NEVER ZHIYU_PERMISSION_DENIED)
    await seedZhiyuAuth(secretStore, { origin: 'https://zhiyu.ciqtek.com' })
    const errorCases: Array<{
      status: number
      body: Record<string, unknown>
      expectedCode: string
      isWrite: boolean
    }> = [
      {
        status: 403,
        body: { ok: false, error: 'BEISEN_OFFER_WRITE_HARD_BLOCKED', message: 'Offer hard blocked' },
        expectedCode: 'BEISEN_OFFER_WRITE_HARD_BLOCKED',
        isWrite: true
      },
      {
        status: 403,
        body: { ok: false, error: 'BEISEN_PROXY_ACCESS_DENIED', healthState: 'permission_denied', message: '未开通权限' },
        expectedCode: 'BEISEN_PROXY_ACCESS_DENIED',
        isWrite: false
      },
      {
        status: 503,
        body: { ok: false, error: 'BEISEN_PROXY_UNAVAILABLE', healthState: 'connector_disabled', message: '未启用' },
        expectedCode: 'BEISEN_PROXY_UNAVAILABLE',
        isWrite: true
      },
      {
        status: 409,
        body: { ok: false, error: 'BEISEN_WRITE_OUTCOME_UNKNOWN', intentId: 'bpw_123', retryAllowed: false, message: '结果未知' },
        expectedCode: 'BEISEN_WRITE_OUTCOME_UNKNOWN',
        isWrite: true
      },
      {
        status: 504,
        body: { ok: false, error: 'BEISEN_WRITE_OUTCOME_UNKNOWN', intentId: 'bpw_456', retryAllowed: false, message: '上游超时' },
        expectedCode: 'BEISEN_WRITE_OUTCOME_UNKNOWN',
        isWrite: true
      },
      {
        status: 409,
        body: { ok: false, error: 'BEISEN_IDEMPOTENCY_CONFLICT', message: '幂等冲突' },
        expectedCode: 'BEISEN_IDEMPOTENCY_CONFLICT',
        isWrite: true
      },
      {
        status: 403,
        body: { ok: false, error: 'BEISEN_HITL_CONFIRMATION_REQUIRED', message: '需人工确认' },
        expectedCode: 'BEISEN_HITL_CONFIRMATION_REQUIRED',
        isWrite: true
      },
      {
        status: 429,
        body: { ok: false, error: 'BEISEN_PROXY_RATE_LIMITED', retryAfterSec: 12, message: '限流' },
        expectedCode: 'BEISEN_PROXY_RATE_LIMITED',
        isWrite: false
      },
      {
        status: 401,
        body: { ok: false, error: 'BEISEN_PROXY_AUTH_REQUIRED', healthState: 'auth_required', message: '未认证' },
        expectedCode: 'BEISEN_PROXY_AUTH_REQUIRED',
        isWrite: false
      }
    ]

    for (const tc of errorCases) {
      let seenInit: RequestInit | undefined
      const singleFetch = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
        seenInit = init
        return new Response(JSON.stringify(tc.body), {
          status: tc.status,
          headers: { 'content-type': 'application/json' }
        })
      })
      const c = new ZhiyuClient({
        origin: 'https://zhiyu.ciqtek.com',
        secretStore,
        configStore,
        fetchImpl: singleFetch as unknown as typeof globalThis.fetch
      })
      let caught: unknown
      try {
        await c.callBeisenProxy(
          { action: 'GetJobListByCodes', params: { jobCodes: ['J1'] }, executeWrite: tc.isWrite, purpose: 'test' },
          { isWrite: tc.isWrite, idempotencyKey: tc.isWrite ? 'dsh-bs-test-idem-key-01' : undefined }
        )
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(ZhiyuClientError)
      const zErr = caught as ZhiyuClientError
      expect(zErr.code).toBe(tc.expectedCode)
      expect(zErr.code).not.toBe('ZHIYU_PERMISSION_DENIED')
      expect(zErr.code).not.toBe('ZHIYU_CONFLICT')
      expect(seenInit?.redirect).toBe('error')
      const hdrs = new Headers(seenInit?.headers)
      expect(hdrs.get('x-zhiyu-device-id')).toBeTruthy()
      if (tc.isWrite) {
        expect(hdrs.get('idempotency-key')).toBe('dsh-bs-test-idem-key-01')
      }
      if (tc.expectedCode === 'BEISEN_WRITE_OUTCOME_UNKNOWN') {
        expect(zErr.exitCode).toBe(4)
        expect(zErr.retryAllowed).toBe(false)
        expect(zErr.intentId).toBe(tc.body.intentId)
      }
      if (tc.expectedCode === 'BEISEN_PROXY_RATE_LIMITED') {
        expect(zErr.retryAfterSec).toBe(12)
      }
      expect(singleFetch).toHaveBeenCalledTimes(1)
    }

    // 5. Generic HTTP 500 or network disconnect on write -> BEISEN_WRITE_OUTCOME_UNKNOWN with 0 automatic retries
    const dropFetch = vi.fn(async () => {
      throw new Error('socket hang up')
    })
    const dropClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      secretStore,
      configStore,
      fetchImpl: dropFetch as unknown as typeof globalThis.fetch
    })
    await expect(
      dropClient.callBeisenProxy(
        { action: 'ArrangeSingleInterview', params: VALID_SILENT_INTERVIEW_PARAMS, executeWrite: true, purpose: 'test' },
        { isWrite: true, idempotencyKey: 'dsh-bs-drop-key-0001' }
      )
    ).rejects.toMatchObject({
      code: 'BEISEN_WRITE_OUTCOME_UNKNOWN',
      exitCode: 4,
      requestId: 'dsh-bs-drop-key-0001',
      retryAllowed: false
    })
    expect(dropFetch).toHaveBeenCalledTimes(1)
  })
})

describe('M2 Unit Tests (§5.1 Groups 1-6): Hard env shield, no silent fallback, panel UI, readback/preflight, 59/59 & 181 parity', () => {
  it('Groups 1 & 2: proxy mode hard-ignores process.env.BEISEN_*, local .env & token cache, and NEVER silently degrades to direct on 401/403/503/network failure', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    const internalDir = path.join(wbDir, '.workbench')
    await fs.mkdir(internalDir, { recursive: true })

    // Poison process.env, local beisen-openapi.env, AND local beisen-token-cache.json
    process.env.BEISEN_APP_KEY = 'POISONED_ZSHENV_APP_KEY'
    process.env.BEISEN_APP_SECRET = 'POISONED_ZSHENV_APP_SECRET'
    process.env.BEISEN_BASE_URL = 'https://openapi.italent.cn'
    await fs.writeFile(
      path.join(internalDir, 'beisen-openapi.env'),
      'BEISEN_APP_KEY=LOCAL_VALID_KEY\nBEISEN_APP_SECRET=LOCAL_VALID_SECRET\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    await fs.writeFile(
      path.join(internalDir, 'beisen-token-cache.json'),
      JSON.stringify({ token: 'stale_local_tok', expiresAt: Date.now() + 3_600_000 }),
      { mode: 0o600 }
    )

    const proxy = createMockZhiyuProxyHarness()
    const host = createRecruitingHostPlugin({
      hrWorkspace: wbDir,
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })

    try {
      expect(host.beisenService.getTransportMode()).toBe('proxy')

      // Without Zhiyu auth: NEVER falls back to local .env!
      const unauthStatus = await host.beisenService.getStatus()
      expect(unauthStatus.transportMode).toBe('proxy')
      expect(unauthStatus.configured).toBe(false)
      expect(unauthStatus.openApiHealthDetail?.state).toBe('auth_required')
      await expect(
        host.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PROXY_AUTH_REQUIRED' })
      expect(proxy.directBeisenCalls).toHaveLength(0)

      // With valid Zhiyu auth: routes exclusively to Zhiyu proxy
      await seedZhiyuAuth(host.secretStore)
      const okRes = await host.beisenService.callAction({
        action: 'GetJobListByCodes',
        params: { jobCodes: ['J10172'] }
      })
      expect(okRes.ok).toBe(true)
      expect(proxy.directBeisenCalls).toHaveLength(0)
      expect(proxy.proxyRequests.at(-1)?.url).toBe('https://zhiyu.ciqtek.com/api/beisen-proxy/call')

      // 403 permission denied -> NO fallback to direct
      proxy.state.users.get('sk_screening_test_hr_sara_token_001')!.proxyEnabled = false
      await expect(
        host.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PROXY_ACCESS_DENIED' })
      expect(proxy.directBeisenCalls).toHaveLength(0)

      // 503 connector disabled -> NO fallback to direct
      proxy.state.users.get('sk_screening_test_hr_sara_token_001')!.proxyEnabled = true
      proxy.state.connectorEnabled = false
      await expect(
        host.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PROXY_UNAVAILABLE' })
      expect(proxy.directBeisenCalls).toHaveLength(0)

      // Proxy mode with missing zhiyuClient -> fails closed, NEVER touches local .env
      const orphanSvc = new BeisenWorkflowService({
        configStore: host.configStore,
        beisenOpenApiMode: 'proxy',
        fetchImpl: proxy.fetchImpl
      })
      const orphanStatus = await orphanSvc.getStatus()
      expect(orphanStatus.configured).toBe(false)
      expect(orphanStatus.openApiHealthDetail?.state).toBe('connector_disabled')
      await expect(
        orphanSvc.callAction({ action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } })
      ).rejects.toMatchObject({ code: 'BEISEN_PROXY_UNAVAILABLE' })
      expect(proxy.directBeisenCalls).toHaveLength(0)

      // Network failure -> BEISEN_PROXY_UNREACHABLE, NO fallback to direct
      const netFailHost = createRecruitingHostPlugin({
        hrWorkspace: wbDir,
        zhiyuOrigin: 'https://zhiyu.ciqtek.com',
        fetchImpl: vi.fn(async (u: string | URL | Request) => {
          const url = String(u)
          if (url.includes('openapi.italent.cn')) {
            proxy.directBeisenCalls.push(url)
          }
          throw new Error('ECONNREFUSED')
        }) as unknown as typeof globalThis.fetch
      })
      try {
        await seedZhiyuAuth(netFailHost.secretStore)
        await expect(
          netFailHost.beisenService.callAction({
            action: 'GetJobListByCodes',
            params: { jobCodes: ['J10172'] }
          })
        ).rejects.toMatchObject({ code: 'BEISEN_PROXY_UNREACHABLE' })
        expect(proxy.directBeisenCalls).toHaveLength(0)
      } finally {
        netFailHost.dispose()
      }
    } finally {
      host.dispose()
    }
  })

  it('Group 4: renders all 7 Tech Spec §3.3 proxy states + header dots + SSE updates without scanning local .env', async () => {
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')
    const baseStatus: BeisenDualStatusResponse = {
      configured: true,
      registryReady: true,
      envFilePath: '',
      baseUrl: 'https://openapi.italent.cn',
      endpointCount: 181,
      workflows: { interview: 20, offer: 18 },
      hitlProtectedActions: ['Entry'],
      hardBlockedActions: ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer'],
      transportMode: 'proxy',
      openApiHealth: 'healthy',
      openApiHealthDetail: {
        state: 'healthy',
        code: null,
        message: '已通过知遇云端安全托管访问北森，本机无需保存密钥；操作人：无锡Sara',
        checkedAt: '2026-12-22T05:10:00.000Z',
        verified: true
      },
      proxyUserName: '无锡Sara',
      openApiLastErrorCode: null,
      openApiLastErrorSummary: null,
      openApiLastCheckedAt: '2026-12-22T05:10:00.000Z',
      tenantHints: {
        timezone: 'Asia/Shanghai',
        dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
        defaultApplicantInterviewTemplateCode: 'ApplicantInterviewInvitation'
      },
      personalWeb: {
        state: 'logged_out',
        verified: false,
        busy: false,
        tenantId: null,
        operatorUserId: null,
        operatorName: null,
        cookieCount: 0,
        lastSyncedAt: null,
        lastVerifiedAt: null,
        errorCode: null,
        remediation: null
      }
    }

    // Schema accepts extended BeisenDualStatusResponse cleanly
    expect(beisenDualStatusResponseSchema.safeParse(baseStatus).success).toBe(true)

    const cases: Array<{
      name: string
      patch: Partial<BeisenDualStatusResponse>
      expectedPill: string
      expectedTone: 'green' | 'amber' | 'red'
      expectedSnippet: string
      expectErrorEl: boolean
    }> = [
      {
        name: 'healthy',
        patch: {},
        expectedPill: '已连接 · 云端托管',
        expectedTone: 'green',
        expectedSnippet: '操作人：无锡Sara',
        expectErrorEl: false
      },
      {
        name: 'auth_required',
        patch: {
          configured: false,
          openApiHealth: 'auth_failed',
          openApiHealthDetail: { state: 'auth_required', code: 'BEISEN_PROXY_AUTH_REQUIRED' }
        },
        expectedPill: '待知遇授权',
        expectedTone: 'amber',
        expectedSnippet: '设备授权',
        expectErrorEl: true
      },
      {
        name: 'permission_denied',
        patch: {
          configured: false,
          openApiHealth: 'auth_failed',
          openApiHealthDetail: { state: 'permission_denied', code: 'BEISEN_PROXY_ACCESS_DENIED' }
        },
        expectedPill: '未开通代理权限',
        expectedTone: 'red',
        expectedSnippet: '未开通北森云端托管权限',
        expectErrorEl: true
      },
      {
        name: 'connector_disabled (Gravity Wave)',
        patch: {
          configured: false,
          openApiHealth: 'error',
          openApiHealthDetail: {
            state: 'connector_disabled',
            code: 'BEISEN_PROXY_UNAVAILABLE',
            message: 'should not leak https://zhiyu.ciqtek.com 121.40.171.92'
          }
        },
        expectedPill: '未启用托管服务',
        expectedTone: 'red',
        expectedSnippet: '当前服务暂未开通北森 OpenAPI 云端托管能力',
        expectErrorEl: true
      },
      {
        name: 'upstream_401',
        patch: {
          configured: true,
          openApiHealth: 'auth_failed',
          openApiHealthDetail: { state: 'upstream_401', code: 'BEISEN_TOKEN_REJECTED' }
        },
        expectedPill: '云端凭据异常 (401)',
        expectedTone: 'red',
        expectedSnippet: '服务端北森连接器凭据已失效',
        expectErrorEl: true
      },
      {
        name: 'upstream_403_ip_or_perm',
        patch: {
          configured: true,
          openApiHealth: 'ip_blocked',
          openApiHealthDetail: { state: 'upstream_403_ip_or_perm', code: 'CHECK_TRUSTED_IP' }
        },
        expectedPill: '北森接口受限 (403)',
        expectedTone: 'amber',
        expectedSnippet: '接口未授权或出口 IP 受限',
        expectErrorEl: true
      },
      {
        name: 'unreachable',
        patch: {
          configured: false,
          openApiHealth: 'error',
          openApiHealthDetail: { state: 'unreachable', code: 'BEISEN_PROXY_UNREACHABLE' }
        },
        expectedPill: '知遇连接中断',
        expectedTone: 'red',
        expectedSnippet: '暂时无法连接知遇服务端',
        expectErrorEl: true
      }
    ]

    for (const tc of cases) {
      const st: BeisenDualStatusResponse = { ...baseStatus, ...tc.patch }
      const html = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, {
          apiClient: dummyClient,
          initialStatus: st
        })
      )
      expect(html, tc.name).toContain('data-beisen-openapi-mode="proxy"')
      expect(html, tc.name).toContain(tc.expectedPill)
      expect(html, tc.name).toContain(`data-beisen-pill-tone="${tc.expectedTone}"`)
      expect(html, tc.name).toContain(tc.expectedSnippet)
      expect(html, tc.name).not.toContain('zhiyu.ciqtek.com')
      expect(html, tc.name).not.toContain('121.40.171.92')
      if (tc.expectErrorEl) {
        expect(html, tc.name).toContain('data-beisen-openapi-error="true"')
      } else {
        expect(html, tc.name).not.toContain('data-beisen-openapi-error="true"')
      }
      expect(resolveBeisenHeaderDotTones(st).openApi, tc.name).toBe(tc.expectedTone)
      expect(formatBeisenOpenApiStatusLabel(st), tc.name).toContain(tc.expectedPill)
    }

    // SSE payload parser preserves transportMode, openApiHealthDetail, and proxyUserName
    const ssePayload: BeisenStatusSsePayload = {
      personalWeb: baseStatus.personalWeb,
      openApiConfigured: true,
      transportMode: 'proxy',
      openApiHealth: 'healthy',
      openApiHealthDetail: {
        state: 'healthy',
        code: null,
        message: 'ok',
        checkedAt: '2026-12-22T05:10:00.000Z',
        verified: true
      },
      proxyUserName: '无锡Sara',
      openApiLastErrorCode: null,
      openApiLastErrorSummary: null,
      openApiLastCheckedAt: '2026-12-22T05:10:00.000Z',
      updatedAt: '2026-12-22T05:10:00.000Z'
    }
    const parsedSse = parseBeisenStatusSsePayload(JSON.stringify(ssePayload))
    expect(parsedSse?.transportMode).toBe('proxy')
    expect(parsedSse?.openApiHealthDetail?.state).toBe('healthy')
    expect(parsedSse?.proxyUserName).toBe('无锡Sara')

    // subscribeWebStatus() in proxy mode uses cached proxy health and NEVER scans local .env
    const sseDir = await makeTempDir()
    const sseWb = path.join(sseDir, 'wb')
    await fs.mkdir(path.join(sseWb, '.workbench'), { recursive: true })
    await fs.writeFile(
      path.join(sseWb, '.workbench', 'beisen-openapi.env'),
      'BEISEN_APP_KEY=LOCAL_ENV_MUST_BE_IGNORED\nBEISEN_APP_SECRET=LOCAL_SECRET_MUST_BE_IGNORED\n',
      { mode: 0o600 }
    )
    const sseProxy = createMockZhiyuProxyHarness({ connectorEnabled: false })
    const sseHost = createRecruitingHostPlugin({
      hrWorkspace: sseWb,
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: sseProxy.fetchImpl
    })
    const receivedSse: BeisenStatusSsePayload[] = []
    const unsubSse = sseHost.beisenService.subscribeWebStatus((p) => receivedSse.push(p))
    try {
      await seedZhiyuAuth(sseHost.secretStore)
      await sseHost.beisenService.getStatus()
      expect(receivedSse.at(-1)?.transportMode).toBe('proxy')
      expect(receivedSse.at(-1)?.openApiConfigured).toBe(false)
      expect(receivedSse.at(-1)?.openApiHealthDetail?.state).toBe('connector_disabled')
    } finally {
      unsubSse()
      sseHost.dispose()
    }
  })

  it('Group 5: BeisenInterviewReadbackService and BeisenPhonePreflightService transparently route through Zhiyu proxy with 0 local .env', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'wb')
    const applyId = '11111111-2222-3333-4444-555555555588'

    const proxy = createMockZhiyuProxyHarness({
      onUpstreamCall: ({ action }) => {
        if (action === 'GetInterviewsByApplyId') {
          const mockInterviewGuid = '1eaa1d0c-10af-4b9f-ae9b-7086ff329089'
          return {
            mode: 'ok',
            data: [
              {
                interviewId: mockInterviewGuid,
                round: 1,
                interviewStartTime: '2026-12-22T10:00:00',
                interviewEndTime: '2026-12-22T11:00:00',
                interviewers: [{ name: '李工' }]
              }
            ],
            rows: [
              {
                interviewId: mockInterviewGuid,
                round: 1,
                interviewStartTime: '2026-12-22T10:00:00',
                interviewEndTime: '2026-12-22T11:00:00',
                interviewers: [{ name: '李工' }]
              }
            ]
          }
        }
        if (action === 'GetEvaluationsByInterviewId') {
          return {
            mode: 'ok',
            data: [{ interviewerId: 3001, interviewerName: '李工', result: '通过', score: 90, comment: '推荐录用' }],
            rows: [{ interviewerId: 3001, interviewerName: '李工', result: '通过', score: 90, comment: '推荐录用' }]
          }
        }
        if (action === 'GetByOwnerAndTime') {
          return {
            mode: 'ok',
            data: [],
            rows: []
          }
        }
        return { mode: 'ok', data: [], rows: [] }
      }
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: wbDir,
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl,
      beisenPhonePreflightOptions: {
        nowFn: () => Date.parse('2026-12-22T09:00:00+08:00')
      }
    })

    try {
      await seedZhiyuAuth(host.secretStore)

      // 1. Interview readback seamlessly uses proxy
      const summary = await host.beisenService.interviewReadback.readSummary({
        applyId,
        candidateName: '张某',
        jobTitle: '光学工程师'
      })
      expect(summary.overallConclusion).toBe('pass')
      expect(summary.rounds).toHaveLength(1)

      // 2. Mavens+ phone preflight & Calendar/GetByOwnerAndTime seamlessly use proxy with 0 direct calls
      const slotsRes = await host.beisenPhonePreflightService.listReservableSlots({
        interviewerUserId: 642160788,
        durationMinutes: 60,
        daysAhead: 2
      })
      expect(slotsRes.slots.length).toBeGreaterThan(0)
      expect(proxy.directBeisenCalls).toHaveLength(0)

      const calRes = await host.beisenService.callAction({
        action: 'Calendar/GetByOwnerAndTime',
        params: {
          eventType: 2,
          ownerIds: [642160788],
          start: '2026-12-22T00:00:00',
          end: '2026-12-24T23:59:59'
        }
      })
      expect(calRes.ok).toBe(true)
      expect(proxy.directBeisenCalls).toHaveLength(0)
      expect(
        proxy.proxyRequests.some(
          (r) =>
            r.url.endsWith('/api/beisen-proxy/call') &&
            (r.body as { action?: string })?.action === 'GetByOwnerAndTime'
        )
      ).toBe(true)
    } finally {
      host.dispose()
    }
  })

  it('Group 6: enforces 59/59 tool count, @xs tools.deny=59/59, AdditionalMaterialQuery.write=false (103 read / 78 write / 15 offer writes), and 181 registry parity', async () => {
    const dir = await makeTempDir()
    const dshHome = path.join(dir, 'dsh-home')
    const botsJsonPath = path.join(dshHome, 'bots.json')
    await fs.mkdir(dshHome, { recursive: true })
    await fs.writeFile(botsJsonPath, JSON.stringify({ bots: [] }), 'utf8')

    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      commissionOptions: { dshHome, botsJsonPath }
    })

    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(59)
      expect(specs).toHaveLength(59)

      const ensured = await host.commissionRuntimeManager.ensureCommissionBot()
      expect(ensured.deniedToolCount).toBe(59)

      // 181 registry alignment & exact SHA-256 parity with M1 frozen assets
      const regPath = path.join(
        PKG_ROOT,
        'assets',
        'beisen',
        'assets',
        'data',
        'recruitment_workflows.json'
      )
      const readonlyRegPath = path.join(
        PKG_ROOT,
        'assets',
        'beisen',
        'assets',
        'data',
        'recruitment_readonly.json'
      )
      const regSha256 = createHash('sha256').update(fsSync.readFileSync(regPath)).digest('hex')
      const readonlyRegSha256 = createHash('sha256')
        .update(fsSync.readFileSync(readonlyRegPath))
        .digest('hex')
      expect(regSha256).toBe('3b9a980348b2adad0c6c4a58156823463460833c998359b6646487d4867e64f2')
      expect(readonlyRegSha256).toBe(
        '4dab344c3d20509a408988d562cc2196aea66e88ade723d68f2270ac3a2cb702'
      )

      const reg = JSON.parse(fsSync.readFileSync(regPath, 'utf8')) as {
        endpoints: Array<{
          action: string
          interfaceId: string
          workflow: string
          method: string
          url: string
          write: boolean
          evidenceStatus?: string
          parameters: unknown
          components?: unknown
        }>
      }
      expect(reg.endpoints).toHaveLength(181)
      const addMat = reg.endpoints.find((e) => e.action === 'AdditionalMaterialQuery')
      expect(addMat).toBeDefined()
      expect(addMat?.write).toBe(false)
      expect(host.beisenService.isWriteAction('AdditionalMaterialQuery')).toBe(false)
      const createOrUpdate = reg.endpoints.find((e) => e.action === 'CreateOrUpdateApplicant')
      expect(createOrUpdate?.evidenceStatus).toBe('READBACK_VERIFIED')

      const readCount = reg.endpoints.filter((e) => !e.write).length
      const writeCount = reg.endpoints.filter((e) => e.write).length
      const offerWriteCount = reg.endpoints.filter((e) => e.workflow === 'offer' && e.write).length
      expect(readCount).toBe(103)
      expect(writeCount).toBe(78)
      expect(offerWriteCount).toBe(15)

      // Cross-repo parity check when M1 sibling workspace is present locally
      const siblingM1RegPath = path.resolve(
        REPO_ROOT,
        '..',
        '..',
        'ciqtek-italent-agent',
        'item-574-beisen-proxy-prd',
        'apps',
        'screening',
        'server',
        'beisen-vendor',
        'recruitment_workflows.json'
      )
      if (fsSync.existsSync(siblingM1RegPath)) {
        const m1Reg = JSON.parse(fsSync.readFileSync(siblingM1RegPath, 'utf8')) as typeof reg
        expect(m1Reg.endpoints).toHaveLength(181)
        const m1Map = new Map(m1Reg.endpoints.map((e) => [e.action, e]))
        for (const ep of reg.endpoints) {
          const m1Ep = m1Map.get(ep.action)
          expect(m1Ep, `missing in M1: ${ep.action}`).toBeDefined()
          for (const field of [
            'action',
            'interfaceId',
            'workflow',
            'method',
            'url',
            'write',
            'parameters',
            'components'
          ] as const) {
            expect(ep[field], `${ep.action}.${field}`).toEqual(m1Ep?.[field])
          }
        }
      }
    } finally {
      host.dispose()
    }
  })
})

describe('Golden Eval Suite (E-574-01 ~ E-574-10): DSH Host + Local Mock Zhiyu Proxy', () => {
  it('E-574-01 & E-574-02 & E-574-04: zero-config new machine, polluted env immunity, and stringified JSON normalization via recruit_beisen_call', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'wb')
    const proxy = createMockZhiyuProxyHarness()
    const host = createRecruitingHostPlugin({
      hrWorkspace: wbDir,
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })

    try {
      await seedZhiyuAuth(host.secretStore)
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const callTool = specs.find((s) => s.name === 'recruit_beisen_call')!

      // E-574-01: brand new machine (no beisen-openapi.env) succeeds with OneID audit attribution
      const res01 = (await callTool.execute(
        { action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } },
        {} as never
      )) as { ok: boolean; mode: string; result: { rows?: unknown[] } }
      expect(res01.ok).toBe(true)
      expect(res01.mode).toBe('read')
      expect(res01.result.rows).toHaveLength(1)
      expect(proxy.auditLog.at(-1)).toMatchObject({
        userId: 'oneid-hr-sara',
        action: 'GetJobListByCodes',
        rowCount: 1,
        outcome: 'ok',
        httpStatus: 200
      })

      // E-574-02: polluted process.env + bad local beisen-openapi.env -> completely ignored, still 200 via proxy
      process.env.BEISEN_APP_KEY = 'BAD_OLD_KEY'
      process.env.BEISEN_APP_SECRET = 'BAD_OLD_SECRET'
      await fs.mkdir(path.join(wbDir, '.workbench'), { recursive: true })
      await fs.writeFile(
        path.join(wbDir, '.workbench', 'beisen-openapi.env'),
        'BEISEN_APP_KEY=BAD_FILE_KEY\nBEISEN_APP_SECRET=BAD_FILE_SECRET\n',
        { mode: 0o600 }
      )
      const res02 = (await callTool.execute(
        { action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } },
        {} as never
      )) as { ok: boolean }
      expect(res02.ok).toBe(true)
      expect(proxy.directBeisenCalls).toHaveLength(0)

      // E-574-04: stringified JSON normalized and forwarded; bad JSON rejected locally with 0 proxy calls
      const res04 = (await callTool.execute(
        { action: 'GetJobListByCodes', params: '{"jobCodes":["J1"]}' },
        {} as never
      )) as { ok: boolean }
      expect(res04.ok).toBe(true)
      expect((proxy.proxyRequests.at(-1)?.body as { params?: unknown })?.params).toEqual({
        jobCodes: ['J1']
      })

      const reqCountBefore = proxy.proxyRequests.length
      await expect(
        callTool.execute({ action: 'GetJobListByCodes', params: '{bad-json' }, {} as never)
      ).rejects.toThrow(/JSON 字符串解析失败/)
      expect(proxy.proxyRequests.length).toBe(reqCountBefore)
    } finally {
      host.dispose()
    }
  })

  it('E-574-03: multi-batch paginated read returns PARTIAL + nextBatchId cleanly on server budget truncation', async () => {
    const dir = await makeTempDir()
    const proxy = createMockZhiyuProxyHarness({
      onUpstreamCall: ({ maxBatches }) => ({
        mode: 'ok',
        data: { items: [{ id: 1 }, { id: 2 }], isLastBatch: false, nextBatchId: 'batch-cursor-99' },
        rows: [{ id: 1 }, { id: 2 }],
        summary: {
          action: 'GetJobList',
          http: 200,
          code: 200,
          status: 'PARTIAL',
          count: 2,
          batches: Math.min(2, maxBatches),
          complete: false,
          budgetTruncated: true,
          nextBatchId: 'batch-cursor-99'
        }
      })
    })
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })

    try {
      await seedZhiyuAuth(host.secretStore)
      const res = await host.beisenService.callAction({
        action: 'GetJobList',
        params: { startTime: '2026-12-01T00:00:00', endTime: '2026-12-20T00:00:00' },
        maxBatches: 5
      })
      expect(res.ok).toBe(true)
      expect(res.summary?.status).toBe('PARTIAL')
      expect(res.summary?.nextBatchId).toBe('batch-cursor-99')
      expect((proxy.proxyRequests.at(-1)?.body as { maxBatches?: number })?.maxBatches).toBe(5)
    } finally {
      host.dispose()
    }
  })

  it('E-574-05 & E-574-06: write preview (0 calls), idempotent write replay/conflict, and timeout outcome_unknown + write intent readback with 0 retries', async () => {
    const dir = await makeTempDir()
    let simulateTimeout = false
    const proxy = createMockZhiyuProxyHarness({
      onUpstreamCall: () => {
        if (simulateTimeout) return { mode: 'timeout' }
        return { mode: 'ok', data: { interviewId: 7788 } }
      }
    })
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })

    try {
      await seedZhiyuAuth(host.secretStore)

      // E-574-05a: Write preview -> 0 proxy calls
      const preview = await host.beisenService.callAction({
        action: 'ArrangeSingleInterview',
        params: VALID_SILENT_INTERVIEW_PARAMS,
        executeWrite: false
      })
      expect(preview.ok).toBe(true)
      expect(preview.mode).toBe('preview')
      expect(proxy.proxyRequests).toHaveLength(0)

      // E-574-05b: First write auto-generates dsh-bs-<uuid> Idempotency-Key & commits 1 upstream call
      const firstWrite = await host.beisenService.callAction({
        action: 'ArrangeSingleInterview',
        params: VALID_SILENT_INTERVIEW_PARAMS,
        executeWrite: true,
        purpose: '安排一面视频草稿'
      })
      expect(firstWrite.ok).toBe(true)
      expect(firstWrite.mode).toBe('executed')
      expect(firstWrite.idempotencyKey).toMatch(/^dsh-bs-[0-9a-f-]{36}$/i)
      expect(firstWrite.intentId).toBe('bpw_mock_1')
      expect(firstWrite.replayed).toBe(false)
      expect(proxy.getUpstreamCount()).toBe(1)

      // E-574-05c: Replay same idempotencyKey + same payload -> replayed: true, upstream still 1!
      const replayWrite = await host.beisenService.callAction({
        action: 'ArrangeSingleInterview',
        params: VALID_SILENT_INTERVIEW_PARAMS,
        executeWrite: true,
        purpose: '安排一面视频草稿',
        idempotencyKey: firstWrite.idempotencyKey
      })
      expect(replayWrite.ok).toBe(true)
      expect(replayWrite.replayed).toBe(true)
      expect(replayWrite.intentId).toBe('bpw_mock_1')
      expect(proxy.getUpstreamCount()).toBe(1)

      // Same idempotencyKey + different payload -> BEISEN_IDEMPOTENCY_CONFLICT
      await expect(
        host.beisenService.callAction({
          action: 'ArrangeSingleInterview',
          params: { ...VALID_SILENT_INTERVIEW_PARAMS, createdBy: 9999 },
          executeWrite: true,
          purpose: '安排一面视频草稿',
          idempotencyKey: firstWrite.idempotencyKey
        })
      ).rejects.toMatchObject({ code: 'BEISEN_IDEMPOTENCY_CONFLICT' })
      expect(proxy.getUpstreamCount()).toBe(1)

      // E-574-06: Write timeout -> BEISEN_WRITE_OUTCOME_UNKNOWN with idempotencyKey + intentId & 0 retries
      simulateTimeout = true
      const reqBeforeTimeout = proxy.proxyRequests.length
      let timeoutErr: unknown
      try {
        await host.beisenService.callAction({
          action: 'ArrangeSingleInterview',
          params: VALID_SILENT_INTERVIEW_PARAMS,
          executeWrite: true,
          purpose: '测试超时不确定态',
          idempotencyKey: 'dsh-bs-timeout-case-01'
        })
      } catch (err) {
        timeoutErr = err
      }
      expect(timeoutErr).toBeInstanceOf(BeisenProxyCallError)
      const pErr = timeoutErr as BeisenProxyCallError
      expect(pErr.code).toBe('BEISEN_WRITE_OUTCOME_UNKNOWN')
      expect(pErr.idempotencyKey).toBe('dsh-bs-timeout-case-01')
      expect(pErr.intentId).toBe('bpw_mock_2')
      expect(pErr.retryAllowed).toBe(false)
      expect(pErr.message).toContain('dsh-bs-timeout-case-01')
      expect(proxy.proxyRequests.length - reqBeforeTimeout).toBe(1) // strictly 0 retries!

      // Read-only reconciliation via GET /api/beisen-proxy/writes/:intentId AND ?idempotencyKey=... (P2-2)
      const intentStatus = await host.beisenService.getWriteIntentStatus('bpw_mock_2')
      expect(intentStatus.ok).toBe(true)
      expect(intentStatus.intentId).toBe('bpw_mock_2')
      expect(intentStatus.state).toBe('outcome_unknown')
      expect(intentStatus.retryAllowed).toBe(false)

      const intentByKey = await host.beisenService.getWriteIntentStatusByKey('dsh-bs-timeout-case-01')
      expect(intentByKey.ok).toBe(true)
      expect(intentByKey.intentId).toBe('bpw_mock_2')
      expect(intentByKey.idempotencyKey).toBe('dsh-bs-timeout-case-01')
      expect(intentByKey.state).toBe('outcome_unknown')
      expect(intentByKey.retryAllowed).toBe(false)
      expect(proxy.proxyRequests.at(-1)?.url).toBe(
        'https://zhiyu.ciqtek.com/api/beisen-proxy/writes?idempotencyKey=dsh-bs-timeout-case-01'
      )

      const reqBeforeBadKey = proxy.proxyRequests.length
      await expect(host.zhiyuClient.getBeisenProxyWriteStatusByKey('bad')).rejects.toMatchObject({
        code: 'BEISEN_INVALID_REQUEST',
        status: 400
      })
      expect(proxy.proxyRequests.length).toBe(reqBeforeBadKey)
    } finally {
      host.dispose()
    }
  })

  it('E-574-07 & E-574-08: dual-layer Offer write hard-block and instant single-HR revocation', async () => {
    const dir = await makeTempDir()
    const proxy = createMockZhiyuProxyHarness({
      users: [
        {
          token: 'sk_screening_test_hr_a_token_001',
          userId: 'oneid-hr-a',
          userName: 'HR-A',
          proxyEnabled: true,
          writeEnabled: true
        },
        {
          token: 'sk_screening_test_hr_b_token_002',
          userId: 'oneid-hr-b',
          userName: 'HR-B',
          proxyEnabled: true,
          writeEnabled: true
        }
      ]
    })

    const hostA = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb-a'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })
    const hostB = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb-b'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })

    try {
      await seedZhiyuAuth(hostA.secretStore, {
        token: 'sk_screening_test_hr_a_token_001',
        userId: 'oneid-hr-a',
        userName: 'HR-A'
      })
      await seedZhiyuAuth(hostB.secretStore, {
        token: 'sk_screening_test_hr_b_token_002',
        userId: 'oneid-hr-b',
        userName: 'HR-B'
      })

      // E-574-07 Layer 1 (DSH local fast-block, 0 proxy calls)
      const localBlocked = await hostA.beisenService.callAction({
        action: 'SendOffer',
        params: {
          offerId: '11111111-2222-3333-4444-555555555555',
          noticeTemplateCode: 'OfferDefaultTemplate',
          communicationType: '1'
        },
        executeWrite: true,
        confirmedByUser: true,
        purpose: 'bypass test'
      })
      expect(localBlocked.ok).toBe(false)
      expect(localBlocked.mode).toBe('hard_blocked')
      expect(localBlocked.blockedCode).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)
      expect(proxy.proxyRequests).toHaveLength(0)

      // E-574-07 Layer 2 (Direct ZhiyuClient bypass attempt -> server returns exact 403 BEISEN_OFFER_WRITE_HARD_BLOCKED)
      await expect(
        hostA.zhiyuClient.callBeisenProxy(
          {
            action: 'SendOffer',
            params: { offerId: '11111111-2222-3333-4444-555555555555' },
            executeWrite: true,
            confirmedByUser: true,
            purpose: 'bypass test'
          },
          { isWrite: true, idempotencyKey: 'dsh-bs-offer-bypass-01' }
        )
      ).rejects.toMatchObject({
        code: BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
        status: 403
      })
      expect(proxy.getUpstreamCount()).toBe(0)

      // E-574-08: Revoke HR-A -> immediate 403; HR-B continues 200 unaffected
      proxy.state.users.get('sk_screening_test_hr_a_token_001')!.proxyEnabled = false
      await expect(
        hostA.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({ code: 'BEISEN_PROXY_ACCESS_DENIED', status: 403 })

      const resB = await hostB.beisenService.callAction({
        action: 'GetJobListByCodes',
        params: { jobCodes: ['J10172'] }
      })
      expect(resB.ok).toBe(true)
    } finally {
      hostA.dispose()
      hostB.dispose()
    }
  })

  it('E-574-09 & E-574-10: live status probes (?verify=1 & ?verifyOpenApi=1) distinguish 401 vs 403 vs denied vs Gravity Wave 503 with zero false green or CIQTEK leaks', async () => {
    const dir = await makeTempDir()
    const proxy = createMockZhiyuProxyHarness()
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: proxy.fetchImpl
    })
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')

    try {
      await seedZhiyuAuth(host.secretStore)

      // 1. Healthy via HTTP /api/recruiting/beisen/status?verifyOpenApi=1
      const okHttp = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status',
        query: { verifyOpenApi: '1' }
      })
      expect(okHttp.status).toBe(200)
      const okData = (okHttp.body as { data: BeisenDualStatusResponse }).data
      expect(okData.transportMode).toBe('proxy')
      expect(okData.openApiHealthDetail?.state).toBe('healthy')
      expect(okData.openApiHealthDetail?.message).toContain('无锡Sara')
      expect(okData.openApiLastErrorCode).toBeNull()
      expect(okData.openApiLastErrorSummary).toBeNull()
      expect(okData.proxyUserName).toBe('无锡Sara')
      expect(proxy.proxyRequests.at(-1)?.url).toContain('/api/beisen-proxy/status?probe=1')

      // 2. Upstream 401 via ?verify=1
      proxy.state.probeBehavior = 'upstream_401'
      const res401 = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status',
        query: { verify: '1' }
      })
      const st401 = (res401.body as { data: BeisenDualStatusResponse }).data
      expect(st401.openApiHealthDetail?.state).toBe('upstream_401')
      const html401 = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: st401 })
      )
      expect(html401).toContain('云端凭据异常 (401)')
      expect(html401).toContain('data-beisen-pill-tone="red"')
      expect(html401).not.toContain('已连接 · 云端托管')

      // 3. Upstream 403 IP block via ?verifyOpenApi=1
      proxy.state.probeBehavior = 'upstream_403_ip'
      const res403 = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status',
        query: { verifyOpenApi: '1' }
      })
      const st403 = (res403.body as { data: BeisenDualStatusResponse }).data
      expect(st403.openApiHealthDetail?.state).toBe('upstream_403_ip_or_perm')
      const html403 = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: st403 })
      )
      expect(html403).toContain('北森接口受限 (403)')
      expect(html403).toContain('data-beisen-pill-tone="amber"')

      // 4. Permission denied (403)
      proxy.state.users.get('sk_screening_test_hr_sara_token_001')!.proxyEnabled = false
      const resDenied = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      const stDenied = (resDenied.body as { data: BeisenDualStatusResponse }).data
      expect(stDenied.openApiHealthDetail?.state).toBe('permission_denied')
      const htmlDenied = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: stDenied })
      )
      expect(htmlDenied).toContain('未开通代理权限')
      expect(htmlDenied).toContain('data-beisen-pill-tone="red"')

      // 5. E-574-10: External Gravity Wave instance (connector disabled -> 503, 0 CIQTEK leaks)
      proxy.state.users.get('sk_screening_test_hr_sara_token_001')!.proxyEnabled = true
      proxy.state.connectorEnabled = false
      const resGw = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      const stGw = (resGw.body as { data: BeisenDualStatusResponse }).data
      expect(stGw.configured).toBe(false)
      expect(stGw.openApiHealthDetail?.state).toBe('connector_disabled')
      expect(JSON.stringify(stGw)).not.toContain('zhiyu.ciqtek.com')
      expect(JSON.stringify(stGw)).not.toContain('121.40.171.92')
      const htmlGw = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: stGw })
      )
      expect(htmlGw).toContain('未启用托管服务')
      expect(htmlGw).toContain('当前服务暂未开通北森 OpenAPI 云端托管能力')
      expect(htmlGw).not.toContain('zhiyu.ciqtek.com')
      expect(htmlGw).not.toContain('121.40.171.92')

      // Readiness endpoint reports openApiReady=false without making network calls
      const reqBeforeReadiness = proxy.proxyRequests.length
      const readinessRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/guide/readiness'
      })
      expect(proxy.proxyRequests.length).toBe(reqBeforeReadiness)
      const readinessBody = readinessRes.body as { data?: { beisen?: { openApiReady?: boolean } } }
      expect(readinessBody.data?.beisen?.openApiReady).toBe(false)
    } finally {
      host.dispose()
    }
  })

  it('Round 1 Audit Regressions (P1-3, P1-4, P2-1, P2-5, P2-7): M1 401 wire classification, cold-start readiness fail-closed, AsyncLocalStorage isolation, server unreachable message, and selective config cache reset', async () => {
    const dir = await makeTempDir()
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')

    // 1. P1-3: Exact M1 call-path 401 wire response (BEISEN_UPSTREAM_UNAUTHORIZED + CHECK_INTERFACE_AUTHORIZATION + no healthState) -> upstream_401 (red)
    let callMode: 'upstream_401_m1_wire' | 'upstream_403_perm' = 'upstream_401_m1_wire'
    const wireProxy = createMockZhiyuProxyHarness({
      onUpstreamCall: () => ({ mode: callMode })
    })
    const wireHost = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb-wire'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: wireProxy.fetchImpl
    })
    try {
      await seedZhiyuAuth(wireHost.secretStore)
      await expect(
        wireHost.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({
        code: 'BEISEN_UPSTREAM_UNAUTHORIZED',
        healthState: 'upstream_401'
      })
      const st401Wire = await wireHost.beisenService.getStatus({ localOnly: true })
      expect(st401Wire.openApiHealthDetail?.state).toBe('upstream_401')
      expect(st401Wire.openApiHealth).toBe('auth_failed')
      expect(st401Wire.openApiLastErrorCode).toBe('BEISEN_TOKEN_REJECTED')
      const html401Wire = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: st401Wire })
      )
      expect(html401Wire).toContain('云端凭据异常 (401)')
      expect(html401Wire).toContain('data-beisen-pill-tone="red"')
      expect(html401Wire).not.toContain('北森接口受限 (403)')

      // Contrast: true 403 interface permission error still maps to upstream_403_ip_or_perm (amber)
      callMode = 'upstream_403_perm'
      await expect(
        wireHost.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toMatchObject({
        code: 'BEISEN_UPSTREAM_UNAUTHORIZED',
        healthState: 'upstream_403_ip_or_perm'
      })
      const st403Wire = await wireHost.beisenService.getStatus({ localOnly: true })
      expect(st403Wire.openApiHealthDetail?.state).toBe('upstream_403_ip_or_perm')

      // P2-1: M1 healthState='unreachable' preserves sanitized server healthMessage end-to-end
      wireProxy.state.probeBehavior = 'upstream_unreachable'
      const stUnreach = await wireHost.beisenService.getStatus({ verifyOpenApi: true })
      expect(stUnreach.openApiHealthDetail?.state).toBe('unreachable')
      expect(stUnreach.openApiHealthDetail?.message).toBe(
        '知遇服务端暂时无法连接北森开放平台，请稍后重试'
      )
      expect(stUnreach.openApiLastErrorSummary).toBe(
        '知遇服务端暂时无法连接北森开放平台，请稍后重试'
      )
      const htmlUnreach = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, { apiClient: dummyClient, initialStatus: stUnreach })
      )
      expect(htmlUnreach).toContain('知遇连接中断')
      expect(htmlUnreach).toContain('知遇服务端暂时无法连接北森开放平台，请稍后重试')
      expect(htmlUnreach).toContain('data-beisen-pill-tone="red"')
    } finally {
      wireHost.dispose()
    }

    // 2. P1-4a: Cold-start /api/recruiting/guide/readiness NEVER returns openApiReady=true for Gravity Wave or unauthorized HR
    for (const scenario of [
      { name: 'gravity-wave', connectorEnabled: false, proxyEnabled: true },
      { name: 'unauthorized-hr', connectorEnabled: true, proxyEnabled: false }
    ]) {
      const coldProxy = createMockZhiyuProxyHarness({
        connectorEnabled: scenario.connectorEnabled,
        users: [
          {
            token: 'sk_screening_test_hr_sara_token_001',
            userId: 'oneid-hr-sara',
            userName: '无锡Sara',
            proxyEnabled: scenario.proxyEnabled,
            writeEnabled: false
          }
        ]
      })
      const coldHost = createRecruitingHostPlugin({
        hrWorkspace: path.join(dir, `wb-cold-${scenario.name}`),
        zhiyuOrigin: 'https://zhiyu.ciqtek.com',
        fetchImpl: coldProxy.fetchImpl
      })
      try {
        await seedZhiyuAuth(coldHost.secretStore)
        // Strictly BEFORE any /api/recruiting/beisen/status call!
        const coldReadiness = await coldHost.httpRouter.handleRequest({
          method: 'GET',
          path: '/api/recruiting/guide/readiness'
        })
        expect(coldReadiness.status, scenario.name).toBe(200)
        expect(coldProxy.proxyRequests, scenario.name).toHaveLength(0)
        const body = coldReadiness.body as { data?: { beisen?: { openApiReady?: boolean } } }
        expect(body.data?.beisen?.openApiReady, scenario.name).toBe(false)
      } finally {
        coldHost.dispose()
      }
    }

    // 3. P1-4b + P2-5 + P2-7: Concurrent readiness + status uses AsyncLocalStorage (no cross-request leak),
    // healthy status keeps openApiLastErrorSummary=null, and unrelated config changes preserve proxy cache
    const concProxy = createMockZhiyuProxyHarness()
    const concHost = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb-conc'),
      zhiyuOrigin: 'https://zhiyu.ciqtek.com',
      fetchImpl: concProxy.fetchImpl
    })
    const sseEvents: BeisenStatusSsePayload[] = []
    const unsubConc = concHost.beisenService.subscribeWebStatus((p) => sseEvents.push(p))
    try {
      await seedZhiyuAuth(concHost.secretStore)

      // Delay ONLY the first beisenService-side getAuthStatus call (inside readiness) so concurrent /beisen/status overlaps
      let releaseReadinessAuth!: () => void
      const readinessEntered = new Promise<void>((resolve) => {
        const origGetAuth = concHost.zhiyuClient.getAuthStatus.bind(concHost.zhiyuClient)
        let callIndex = 0
        vi.spyOn(concHost.zhiyuClient, 'getAuthStatus').mockImplementation(async (verify?: boolean) => {
          callIndex += 1
          // Call #1 is readiness's own zhiyu check; Call #2 is readiness's beisenService.runLocalOnlyStatus -> refreshProxyHealth
          if (callIndex === 2) {
            resolve()
            await new Promise<void>((r) => {
              releaseReadinessAuth = r
            })
          }
          return origGetAuth(verify)
        })
      })

      const readinessPromise = concHost.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/guide/readiness'
      })
      await readinessEntered

      // Fire /api/recruiting/beisen/status WHILE readiness is paused inside runLocalOnlyStatus!
      const liveStatusPromise = concHost.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      const liveStatusRes = await liveStatusPromise
      releaseReadinessAuth()
      const readinessRes = await readinessPromise

      // /beisen/status MUST NOT be coerced to localOnly; it hit /api/beisen-proxy/status and returned healthy!
      const liveData = (liveStatusRes.body as { data: BeisenDualStatusResponse }).data
      expect(liveData.openApiHealthDetail?.state).toBe('healthy')
      expect(liveData.configured).toBe(true)
      expect(liveData.openApiLastErrorSummary).toBeNull()
      expect(sseEvents.at(-1)?.openApiLastErrorSummary).toBeNull()
      expect(
        concProxy.proxyRequests.some((r) => r.url.includes('/api/beisen-proxy/status?probe=0'))
      ).toBe(true)
      expect(readinessRes.status).toBe(200)

      // After healthy cache is warm, subsequent readiness returns openApiReady=true with 0 extra network calls
      const reqCountBeforeWarm = concProxy.proxyRequests.length
      const warmReadiness = await concHost.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/guide/readiness'
      })
      expect(concProxy.proxyRequests.length).toBe(reqCountBeforeWarm)
      expect(
        (warmReadiness.body as { data?: { beisen?: { openApiReady?: boolean } } }).data?.beisen
          ?.openApiReady
      ).toBe(true)

      // P2-7: Unrelated config update (theme / disabledPlatforms) MUST NOT clear cached proxyHealthState
      await concHost.configStore.updateConfig({ theme: 'dark', disabledPlatforms: ['51job'] })
      const afterThemeStatus = await concHost.beisenService.getStatus({ localOnly: true })
      expect(afterThemeStatus.openApiHealthDetail?.state).toBe('healthy')
      expect(afterThemeStatus.configured).toBe(true)

      // Changing zhiyuOrigin MUST sync ZhiyuClient origin (invalidating prior tenant token) AND reset cached proxyHealthState to unknown
      await concHost.configStore.updateConfig({ zhiyuOrigin: 'https://zhiyu.gamstek.com' })
      expect(concHost.zhiyuClient.getOrigin()).toBe('https://zhiyu.gamstek.com')
      const afterOriginStatus = await concHost.beisenService.getStatus({ localOnly: true })
      expect(afterOriginStatus.openApiHealthDetail?.state).toBe('auth_required')
      expect(afterOriginStatus.configured).toBe(false)
      // Once authenticated against the new origin, cached proxyHealthState MUST still be unknown (never stale CIQTEK healthy)
      await seedZhiyuAuth(concHost.secretStore, { origin: 'https://zhiyu.gamstek.com' })
      const afterOriginAuthedStatus = await concHost.beisenService.getStatus({ localOnly: true })
      expect(afterOriginAuthedStatus.openApiHealthDetail?.state).toBe('unknown')
      expect(afterOriginAuthedStatus.configured).toBe(false)
    } finally {
      unsubConc()
      concHost.dispose()
    }
  })
})

describe('M5 Retirement Script: scripts/cleanup-beisen-local-secrets.mjs (isolated temp HOME)', () => {
  it('previews safely in --dry-run, cleans & backs up 0600 in --execute without leaking secrets, preserves unrelated shell lines, and is 100% idempotent', async () => {
    const fakeHome = await makeTempDir('dsh-beisen-cleanup-home-')
    const wbDir = path.join(fakeHome, '.local', 'share', 'zhiyu-workbench', '.workbench')
    const ciqtekDir = path.join(fakeHome, '.config', 'ciqtek')
    await fs.mkdir(wbDir, { recursive: true })
    await fs.mkdir(ciqtekDir, { recursive: true })

    const SECRET_APP_KEY = 'SUPER_SECRET_BEISEN_KEY_987654'
    const SECRET_APP_VAL = 'SUPER_SECRET_BEISEN_VAL_123456'
    const SECRET_TOKEN = 'SUPER_SECRET_CACHED_TOKEN_XYZ'

    const openApiEnvPath = path.join(wbDir, 'beisen-openapi.env')
    const tokenCachePath = path.join(wbDir, 'beisen-token-cache.json')
    const legacyEnvPath = path.join(ciqtekDir, 'beisen-recruiting.env')
    const zshenvPath = path.join(fakeHome, '.zshenv')
    const zshrcPath = path.join(fakeHome, '.zshrc')

    await fs.writeFile(
      openApiEnvPath,
      `BEISEN_APP_KEY=${SECRET_APP_KEY}\nBEISEN_APP_SECRET=${SECRET_APP_VAL}\n`,
      { mode: 0o600 }
    )
    await fs.writeFile(
      tokenCachePath,
      JSON.stringify({ token: SECRET_TOKEN, expiresAt: Date.now() + 3600_000 }),
      { mode: 0o600 }
    )
    await fs.writeFile(
      legacyEnvPath,
      `export BEISEN_APP_KEY="${SECRET_APP_KEY}"\nexport BEISEN_APP_SECRET="${SECRET_APP_VAL}"\n`,
      { mode: 0o600 }
    )
    await fs.writeFile(
      zshenvPath,
      [
        '# User shell environment',
        'export PATH="$HOME/bin:$PATH"',
        'source "$HOME/.config/ciqtek/beisen-recruiting.env"',
        '# keep comment mentioning beisen-recruiting.env',
        'export EDITOR="vim"'
      ].join('\n') + '\n',
      { mode: 0o644 }
    )
    await fs.writeFile(
      zshrcPath,
      [
        'autoload -Uz compinit && compinit',
        '[ -f ~/.config/ciqtek/beisen-recruiting.env ] && . ~/.config/ciqtek/beisen-recruiting.env',
        'alias ll="ls -la"'
      ].join('\n') + '\n',
      { mode: 0o644 }
    )

    // 1. CLI --dry-run (default safe preview): ZERO mutations + ZERO secret leaks
    const dryRunRes = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--dry-run', '--home', fakeHome],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          BEISEN_APP_KEY: SECRET_APP_KEY,
          BEISEN_APP_SECRET: SECRET_APP_VAL
        }
      }
    )
    expect(dryRunRes.stdout).not.toContain(SECRET_APP_KEY)
    expect(dryRunRes.stdout).not.toContain(SECRET_APP_VAL)
    expect(dryRunRes.stdout).not.toContain(SECRET_TOKEN)
    const dryReceipt = JSON.parse(dryRunRes.stdout) as {
      ok: boolean
      mode: string
      clean: boolean
      secretValuesExposed: number
      files: {
        workbenchOpenApiEnv: { existed: boolean; removed: boolean; remaining: boolean }
        workbenchTokenCache: { existed: boolean; removed: boolean; remaining: boolean }
        legacyRecruitingEnv: { existed: boolean; removed: boolean; remaining: boolean }
      }
      shellFiles: Array<{ path: string; matchedLineNumbers: number[]; removedCount: number }>
      ambientProcessEnv: { hasBeisenAppKey: boolean; hasBeisenAppSecret: boolean }
    }
    expect(dryReceipt.ok).toBe(true)
    expect(dryReceipt.mode).toBe('dry-run')
    expect(dryReceipt.clean).toBe(false)
    expect(dryReceipt.secretValuesExposed).toBe(0)
    expect(dryReceipt.files.workbenchOpenApiEnv).toMatchObject({
      existed: true,
      removed: false,
      remaining: true
    })
    expect(dryReceipt.files.workbenchTokenCache).toMatchObject({
      existed: true,
      removed: false,
      remaining: true
    })
    expect(dryReceipt.files.legacyRecruitingEnv).toMatchObject({
      existed: true,
      removed: false,
      remaining: true
    })
    expect(dryReceipt.shellFiles[0]?.matchedLineNumbers).toEqual([3])
    expect(dryReceipt.shellFiles[1]?.matchedLineNumbers).toEqual([2])
    expect(dryReceipt.ambientProcessEnv.hasBeisenAppKey).toBe(true)
    expect(dryReceipt.ambientProcessEnv.hasBeisenAppSecret).toBe(true)
    // Files still intact after dry-run
    expect(fsSync.existsSync(openApiEnvPath)).toBe(true)
    expect(fsSync.existsSync(tokenCachePath)).toBe(true)
    expect(fsSync.existsSync(legacyEnvPath)).toBe(true)

    // 2. CLI --execute: removes all 3 secret files, backs up legacy env & RC files (0600), strips ONLY pollution lines
    const execRes = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--execute', '--home', fakeHome],
      {
        env: {
          ...process.env,
          HOME: fakeHome,
          BEISEN_APP_KEY: SECRET_APP_KEY,
          BEISEN_APP_SECRET: SECRET_APP_VAL
        }
      }
    )
    expect(execRes.stdout).not.toContain(SECRET_APP_KEY)
    expect(execRes.stdout).not.toContain(SECRET_APP_VAL)
    expect(execRes.stdout).not.toContain(SECRET_TOKEN)
    const execReceipt = JSON.parse(execRes.stdout) as {
      ok: boolean
      mode: string
      clean: boolean
      secretValuesExposed: number
      files: {
        workbenchOpenApiEnv: { removed: boolean; remaining: boolean }
        workbenchTokenCache: { removed: boolean; remaining: boolean }
        legacyRecruitingEnv: { backedUpTo: string | null; removed: boolean; remaining: boolean }
      }
      shellFiles: Array<{ removedCount: number; remainingMatches: number; backedUpTo: string | null }>
    }
    expect(execReceipt.ok).toBe(true)
    expect(execReceipt.mode).toBe('execute')
    expect(execReceipt.clean).toBe(true)
    expect(execReceipt.secretValuesExposed).toBe(0)
    expect(execReceipt.files.workbenchOpenApiEnv).toMatchObject({ removed: true, remaining: false })
    expect(execReceipt.files.workbenchTokenCache).toMatchObject({ removed: true, remaining: false })
    expect(execReceipt.files.legacyRecruitingEnv.removed).toBe(true)
    expect(execReceipt.files.legacyRecruitingEnv.remaining).toBe(false)
    expect(execReceipt.files.legacyRecruitingEnv.backedUpTo).toBeTruthy()
    const backupStat = await fs.stat(execReceipt.files.legacyRecruitingEnv.backedUpTo!)
    expect(backupStat.mode & 0o777).toBe(0o600)

    expect(fsSync.existsSync(openApiEnvPath)).toBe(false)
    expect(fsSync.existsSync(tokenCachePath)).toBe(false)
    expect(fsSync.existsSync(legacyEnvPath)).toBe(false)

    // Unrelated lines & comments in .zshenv and .zshrc preserved intact
    const cleanedZshenv = await fs.readFile(zshenvPath, 'utf8')
    expect(cleanedZshenv).toBe(
      [
        '# User shell environment',
        'export PATH="$HOME/bin:$PATH"',
        '# keep comment mentioning beisen-recruiting.env',
        'export EDITOR="vim"'
      ].join('\n') + '\n'
    )
    const cleanedZshrc = await fs.readFile(zshrcPath, 'utf8')
    expect(cleanedZshrc).toBe(
      ['autoload -Uz compinit && compinit', 'alias ll="ls -la"'].join('\n') + '\n'
    )

    // 3. Second --execute run is 100% idempotent
    const secondExecRes = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--execute', '--home', fakeHome],
      {
        env: {
          ...process.env,
          HOME: fakeHome
        }
      }
    )
    expect(secondExecRes.stdout).not.toContain(SECRET_APP_KEY)
    expect(secondExecRes.stdout).not.toContain(SECRET_APP_VAL)
    expect(secondExecRes.stdout).not.toContain(SECRET_TOKEN)
    const secondReceipt = JSON.parse(secondExecRes.stdout) as {
      clean: boolean
      files: {
        workbenchOpenApiEnv: { existed: boolean; removed: boolean }
        workbenchTokenCache: { existed: boolean; removed: boolean }
        legacyRecruitingEnv: { existed: boolean; backedUpTo: string | null; removed: boolean }
      }
      shellFiles: Array<{ removedCount: number; backedUpTo: string | null }>
    }
    expect(secondReceipt.clean).toBe(true)
    expect(secondReceipt.files.workbenchOpenApiEnv).toMatchObject({ existed: false, removed: false })
    expect(secondReceipt.files.workbenchTokenCache).toMatchObject({ existed: false, removed: false })
    expect(secondReceipt.files.legacyRecruitingEnv).toMatchObject({
      existed: false,
      backedUpTo: null,
      removed: false
    })
    expect(secondReceipt.shellFiles.every((f) => f.removedCount === 0 && f.backedUpTo === null)).toBe(
      true
    )
  })

  it('P1-1: cleanly removes multi-line if...then...fi blocks and trailing compound loaders with valid zsh syntax (zsh -n), handles dangling & secret symlinks without following, and fail-safe skips symlink .zshrc', async () => {
    // (a) Multi-line 3-line & 4-line `if ... then ... fi` blocks + compound line -> valid zsh syntax (`zsh -n` exit 0)
    const syntaxHome = await makeTempDir('dsh-beisen-cleanup-syntax-')
    const syntaxZshenv = path.join(syntaxHome, '.zshenv')
    const syntaxZshrc = path.join(syntaxHome, '.zshrc')
    await fs.writeFile(
      syntaxZshenv,
      [
        '# User env',
        'export PATH="$HOME/bin:$PATH" && source "$HOME/.config/ciqtek/beisen-recruiting.env"',
        'if [ -f "$HOME/.config/ciqtek/beisen-recruiting.env" ]; then',
        '  source "$HOME/.config/ciqtek/beisen-recruiting.env"',
        'fi',
        'export EDITOR="vim"'
      ].join('\n') + '\n',
      { mode: 0o644 }
    )
    await fs.writeFile(
      syntaxZshrc,
      [
        'autoload -Uz compinit && compinit',
        'if [[ -f ~/.config/ciqtek/beisen-recruiting.env ]]',
        'then',
        '  # legacy beisen',
        '  . ~/.config/ciqtek/beisen-recruiting.env',
        'fi',
        'alias ll="ls -la"'
      ].join('\n') + '\n',
      { mode: 0o644 }
    )

    const syntaxExec = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--execute', '--home', syntaxHome],
      { env: { ...process.env, HOME: syntaxHome } }
    )
    const syntaxReceipt = JSON.parse(syntaxExec.stdout) as {
      ok: boolean
      clean: boolean
      shellFiles: Array<{
        matchedLineNumbers: number[]
        modifiedLineNumbers: number[]
        manualReviewLineNumbers: number[]
        remainingMatches: number
      }>
    }
    expect(syntaxReceipt.ok).toBe(true)
    expect(syntaxReceipt.clean).toBe(true)
    expect(syntaxReceipt.shellFiles[0]?.matchedLineNumbers).toEqual([2, 3, 4, 5])
    expect(syntaxReceipt.shellFiles[0]?.modifiedLineNumbers).toEqual([2])
    expect(syntaxReceipt.shellFiles[1]?.matchedLineNumbers).toEqual([2, 3, 4, 5, 6])

    const cleanedSyntaxZshenv = await fs.readFile(syntaxZshenv, 'utf8')
    expect(cleanedSyntaxZshenv).toBe(
      ['# User env', 'export PATH="$HOME/bin:$PATH"', 'export EDITOR="vim"'].join('\n') + '\n'
    )
    const cleanedSyntaxZshrc = await fs.readFile(syntaxZshrc, 'utf8')
    expect(cleanedSyntaxZshrc).toBe(
      ['autoload -Uz compinit && compinit', 'alias ll="ls -la"'].join('\n') + '\n'
    )

    // Verify /bin/zsh -n exits 0 on both cleaned files (zero orphan `fi`!)
    if (fsSync.existsSync('/bin/zsh')) {
      await execFileAsync('/bin/zsh', ['-n', syntaxZshenv])
      await execFileAsync('/bin/zsh', ['-n', syntaxZshrc])
    }

    // (b) + (c) + (d): Dangling symlinks, secret symlink target preservation, and fail-safe skip on symlink .zshrc
    const symHome = await makeTempDir('dsh-beisen-cleanup-sym-')
    const symWb = path.join(symHome, '.local', 'share', 'zhiyu-workbench', '.workbench')
    const symCiqtek = path.join(symHome, '.config', 'ciqtek')
    const symDotfiles = path.join(symHome, 'dotfiles')
    await fs.mkdir(symWb, { recursive: true })
    await fs.mkdir(symCiqtek, { recursive: true })
    await fs.mkdir(symDotfiles, { recursive: true })

    // Dangling symlink for beisen-openapi.env (must unlink without ENOENT crash)
    const danglingOpenApiEnv = path.join(symWb, 'beisen-openapi.env')
    await fs.symlink(path.join(symHome, 'does-not-exist-openapi.env'), danglingOpenApiEnv)

    // Regular token cache (must still be cleaned even when dangling symlinks are present)
    const regularTokenCache = path.join(symWb, 'beisen-token-cache.json')
    await fs.writeFile(regularTokenCache, '{"token":"tok"}', { mode: 0o600 })

    // Symlink secret file pointing to unrelated sentinel target (must unlink symlink ONLY, NEVER backup/read target!)
    const sentinelTarget = path.join(symHome, 'unrelated-sentinel.txt')
    const sentinelContent = 'SENTINEL_TARGET_MUST_STAY_INTACT_AND_NEVER_BACKED_UP'
    await fs.writeFile(sentinelTarget, sentinelContent, { mode: 0o600 })
    const symlinkLegacyEnv = path.join(symCiqtek, 'beisen-recruiting.env')
    await fs.symlink(sentinelTarget, symlinkLegacyEnv)

    // Regular .zshenv with pollution line (must still be cleaned)
    const symZshenv = path.join(symHome, '.zshenv')
    await fs.writeFile(
      symZshenv,
      'export FOO=1\nsource "$HOME/.config/ciqtek/beisen-recruiting.env"\n',
      { mode: 0o644 }
    )

    // Symlink .zshrc pointing to dotfiles/.zshrc (must fail-safe skip & keep symlink intact!)
    const dotfilesZshrc = path.join(symDotfiles, '.zshrc')
    const dotfilesZshrcContent =
      'alias k="kubectl"\nsource "$HOME/.config/ciqtek/beisen-recruiting.env"\n'
    await fs.writeFile(dotfilesZshrc, dotfilesZshrcContent, { mode: 0o644 })
    const symlinkZshrc = path.join(symHome, '.zshrc')
    await fs.symlink(dotfilesZshrc, symlinkZshrc)

    // Also verify dangling symlink .zshrc does not crash in a separate isolated dir
    const danglingRcHome = await makeTempDir('dsh-beisen-cleanup-dangling-rc-')
    await fs.symlink(path.join(danglingRcHome, 'missing-zshrc'), path.join(danglingRcHome, '.zshrc'))
    const danglingRcRes = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--execute', '--home', danglingRcHome],
      { env: { ...process.env, HOME: danglingRcHome } }
    )
    const danglingRcReceipt = JSON.parse(danglingRcRes.stdout) as {
      ok: boolean
      shellFiles: Array<{ path: string; skippedReason: string | null }>
    }
    expect(danglingRcReceipt.ok).toBe(true)
    expect(danglingRcReceipt.shellFiles[1]?.skippedReason).toBe('symlink')

    // Execute cleanup on symHome
    const symExec = await execFileAsync(
      process.execPath,
      [CLEANUP_SCRIPT_PATH, '--execute', '--home', symHome],
      { env: { ...process.env, HOME: symHome } }
    )
    expect(symExec.stdout).not.toContain(sentinelContent)
    const symReceipt = JSON.parse(symExec.stdout) as {
      ok: boolean
      clean: boolean
      manualReviewRequired: boolean
      files: {
        workbenchOpenApiEnv: { existed: boolean; wasSymlink: boolean; removed: boolean; remaining: boolean }
        workbenchTokenCache: { existed: boolean; removed: boolean; remaining: boolean }
        legacyRecruitingEnv: {
          existed: boolean
          wasSymlink: boolean
          backedUpTo: string | null
          removed: boolean
          remaining: boolean
        }
      }
      shellFiles: Array<{
        path: string
        existed: boolean
        skippedReason: string | null
        removedCount: number
      }>
    }
    expect(symReceipt.ok).toBe(true)
    expect(symReceipt.manualReviewRequired).toBe(true)
    expect(symReceipt.clean).toBe(false)
    // (b) Dangling symlink unlinked cleanly & regular token cache cleaned
    expect(symReceipt.files.workbenchOpenApiEnv).toMatchObject({
      existed: true,
      wasSymlink: true,
      removed: true,
      remaining: false
    })
    expect(symReceipt.files.workbenchTokenCache).toMatchObject({
      existed: true,
      removed: true,
      remaining: false
    })
    await expect(fs.lstat(danglingOpenApiEnv)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat(regularTokenCache)).rejects.toMatchObject({ code: 'ENOENT' })

    // (c) Secret symlink unlinked directly WITHOUT backing up or touching target file
    expect(symReceipt.files.legacyRecruitingEnv).toMatchObject({
      existed: true,
      wasSymlink: true,
      backedUpTo: null,
      removed: true,
      remaining: false
    })
    await expect(fs.lstat(symlinkLegacyEnv)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await fs.readFile(sentinelTarget, 'utf8')).toBe(sentinelContent)
    const backupDir = path.join(symCiqtek, 'beisen-secret-cleanup-backups')
    const backupEntries = fsSync.existsSync(backupDir) ? await fs.readdir(backupDir) : []
    expect(backupEntries.some((f) => f.includes('beisen-recruiting.env'))).toBe(false)

    // Regular .zshenv still cleaned despite symlinks elsewhere
    expect(symReceipt.shellFiles[0]).toMatchObject({
      existed: true,
      skippedReason: null,
      removedCount: 1
    })
    expect(await fs.readFile(symZshenv, 'utf8')).toBe('export FOO=1\n')

    // (d) Symlink .zshrc stays an untouched symlink & records skippedReason: 'symlink'
    expect(symReceipt.shellFiles[1]).toMatchObject({
      existed: true,
      skippedReason: 'symlink',
      removedCount: 0
    })
    const zshrcLstat = await fs.lstat(symlinkZshrc)
    expect(zshrcLstat.isSymbolicLink()).toBe(true)
    expect(await fs.readlink(symlinkZshrc)).toBe(dotfilesZshrc)
    expect(await fs.readFile(dotfilesZshrc, 'utf8')).toBe(dotfilesZshrcContent)
  })
})

import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  BeisenDualStatusResponse,
  BeisenOpenApiHealthState,
  BeisenPersonalWebStatus,
  BeisenStatusSsePayload
} from '../../shared/types.js'
import { beisenAsiaShanghaiDateTimeSchema } from '../../shared/schemas.js'
import {
  BeisenInterviewReadbackService,
  defaultBeisenInterviewWatchesPath
} from './beisen-interview-readback.js'
import {
  BeisenWebProtocolService,
  type BeisenWebProtocolServiceOptions
} from './beisen-web-protocol-service.js'
import { BeisenOfferProtocolService } from './beisen-offer-protocol-service.js'
import type { ConfigStore } from './config-store.js'
import { getPluginPackageRoot } from './cli-runtime-manager.js'
import {
  normalizeJsonArrayElementsToolArg,
  normalizeJsonToolArg
} from './json-tool-arg.js'
import { redactSecrets } from './secret-store.js'

export { normalizeJsonArrayElementsToolArg, normalizeJsonToolArg }

export type BeisenWorkflowGroup =
  | 'demand'
  | 'sourcing'
  | 'channels'
  | 'screening'
  | 'interview'
  | 'offer'
  | 'configuration'

export type BeisenHitlTier = 'read_only' | 'auto_write' | 'hitl_required' | 'hard_blocked'

export const BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE = 'BEISEN_OFFER_WRITE_HARD_BLOCKED' as const

export interface BeisenRegistryEndpoint {
  action: string
  name: string
  interfaceId: string
  workflow: BeisenWorkflowGroup
  module?: string
  method: string
  url: string
  write: boolean
  parameters: Array<Record<string, unknown>>
  components?: Record<string, unknown>
  scene?: string
  warning?: string
  tips?: string
  rateLimit?: string
  permission?: string | null
  modifiedAt?: string
  docUrl?: string
  evidenceStatus?: string
  evidenceNote?: string
}

export interface BeisenActionSummary {
  action: string
  name: string
  workflow: BeisenWorkflowGroup
  method: string
  write: boolean
  hitlTier: BeisenHitlTier
  hitlReason: string | null
  blocked: boolean
  blockReason: string | null
  evidenceStatus: string
}

export interface BeisenHitlAssessment {
  tier: BeisenHitlTier
  requiresUserConfirmation: boolean
  code: string | null
  reason: string | null
}

export interface BeisenCallOptions {
  action: string
  params?: Record<string, unknown> | unknown[]
  query?: Record<string, unknown>
  executeWrite?: boolean
  confirmedByUser?: boolean
  purpose?: string
  maxBatches?: number
}

export interface BeisenCallResult {
  ok: boolean
  mode: 'read' | 'preview' | 'executed' | 'hitl_blocked' | 'hard_blocked'
  action: string
  name: string
  workflow: BeisenWorkflowGroup
  write: boolean
  hitlTier: BeisenHitlTier
  requiresUserConfirmation: boolean
  blockedCode?: string
  blockedReason?: string
  requestPreview?: {
    method: string
    url: string
    hasBody: boolean
  }
  summary?: Record<string, unknown>
  data?: unknown
  rows?: unknown[]
  checkedAt: string
}

export type BeisenStatusSummary = BeisenDualStatusResponse

export interface BeisenServiceOptions {
  configStore: ConfigStore
  envFilePath?: string
  assetsDir?: string
  envOverride?: NodeJS.ProcessEnv
  fetchImpl?: typeof globalThis.fetch
  webProtocolOptions?: BeisenWebProtocolServiceOptions
  watchesFilePath?: string
}

/**
 * Code-level HARD BAN (Tier X) for official OpenAPI Offer mutation actions.
 * Real-world testing confirmed OpenAPI Offer writes lock `userId=100` (invisible in HR UI),
 * trigger HTTP 417 on read/edit, and `SendOffer` bypasses company approval chains with no delete API.
 * Offer writes are unconditionally blocked even if `executeWrite=true` and `confirmedByUser=true`.
 */
export const HARD_BLOCKED_BEISEN_ACTIONS = new Set<string>([
  'CreateOfferInfo',
  'UpdateOfferInfo',
  'SendOffer',
  'ApproveOffer',
  'CancelOffer',
  'RecallOffer'
])

export const BEISEN_OFFER_WRITE_HARD_BLOCKED_REASON =
  '安全红线：已代码级永久硬封禁通过北森官方 OpenAPI 创建、修改或发送 Offer（避免 userId=100 锁死不可见、417 异常及绕过审批链风险）。请改用个人登录态 Offer 工具（recruit_beisen_offer_*）在本人北森会话下按 Tier 1/Tier 2 HITL 流程操作。'

export function isHardBlockedBeisenAction(
  endpoint: Pick<BeisenRegistryEndpoint, 'action' | 'write'> & {
    workflow?: BeisenWorkflowGroup
  }
): boolean {
  if (HARD_BLOCKED_BEISEN_ACTIONS.has(endpoint.action)) return true
  return endpoint.workflow === 'offer' && endpoint.write === true
}

/**
 * Actions that ALWAYS require explicit HR confirmation (`confirmedByUser: true` + `executeWrite: true`)
 * because they send external candidate notices, modify organization employee master data,
 * publish external job ads, or alter real bonus/blacklist ledgers.
 */
export const ALWAYS_HITL_BEISEN_ACTIONS = new Set<string>([
  'SendInfoCollection',
  'Entry',
  'CancelEntry',
  'BackToReadyEntry',
  'EntryHandle',
  'SetDismission',
  'AddToBlackList',
  'RemooveFromBlackList',
  'CreateJobAd',
  'UpdateJobAd',
  'UpdateJobAdStatus',
  'CreateHunterJobAd',
  'UpdateHunterJobAd',
  'CreatePost',
  'UpdatePost',
  'AddJobRanks',
  'UpdateJobRanks',
  'AddJobGrades',
  'UpdateJobGrades',
  'BatchAddBonusRecord',
  'UpdateRewardStatus',
  'InsertPointsChange',
  'SendSurvey'
])

const NOTICE_SETTING_ARRAY_KEYS = [
  'applicantNoticeSetting',
  'interviewerNoticeSetting',
  'addInterviewerNoticeSetting',
  'deleteInterviewerNoticeSetting',
  'carbonCopyNoticeSetting'
] as const

const INTERVIEW_NOTICE_SENSITIVE_ACTIONS = new Set<string>([
  'ArrangeSingleInterview',
  'EditSingleInterview',
  'CancelInterview',
  'CancelInterviewArrangeByIds'
])

function isExternalNoticeEnabledInValue(val: unknown, isCancelArrangeByIds: boolean): boolean {
  if (val === undefined || val === null) {
    // For CancelInterviewArrangeByIds, omitting notice settings may trigger default notices unless explicitly set to 4
    return isCancelArrangeByIds
  }
  if (Array.isArray(val)) {
    return val.some((item) => {
      const n = Number(item)
      return Number.isFinite(n) && n !== 4 && n !== 0
    })
  }
  if (typeof val === 'number') {
    return val !== 4 && val !== 0
  }
  if (typeof val === 'boolean') {
    return val
  }
  if (typeof val === 'string' && val.trim()) {
    const parts = val.split(',').map((s) => Number(s.trim()))
    return parts.some((n) => Number.isFinite(n) && n !== 4 && n !== 0)
  }
  return false
}

export function doesBeisenPayloadTriggerExternalNotice(
  action: string,
  params: Record<string, unknown> | unknown[] | undefined
): boolean {
  if (!INTERVIEW_NOTICE_SENSITIVE_ACTIONS.has(action)) return false
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return action === 'CancelInterviewArrangeByIds'
  }
  const obj = params as Record<string, unknown>
  const isCancelArrange = action === 'CancelInterviewArrangeByIds'

  // Check top-level and one-level nested settings objects (e.g. CancelInterviewSettingsDto)
  const inspectTarget = (target: Record<string, unknown>): boolean => {
    for (const key of NOTICE_SETTING_ARRAY_KEYS) {
      if (key in target && isExternalNoticeEnabledInValue(target[key], isCancelArrange)) {
        return true
      }
    }
    if (isCancelArrange) {
      // Require explicit 4 ("do not send") for applicant/interviewer/cc when running without HITL
      const explicitSilentKeys = [
        'applicantNoticeSetting',
        'interviewerNoticeSetting',
        'carbonCopyNoticeSetting'
      ]
      const allExplicitlySilent = explicitSilentKeys.every((k) => {
        const v = target[k]
        if (Array.isArray(v)) return v.length > 0 && v.every((x) => Number(x) === 4)
        return Number(v) === 4
      })
      if (!allExplicitlySilent) return true
    }
    return false
  }

  if (inspectTarget(obj)) return true
  for (const nested of Object.values(obj)) {
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      if (inspectTarget(nested as Record<string, unknown>)) return true
    }
  }
  return false
}

/**
 * Evaluates the code-level HITL approval tier for any Beisen OpenAPI action & payload.
 * Enforces owner's approved boundary:
 * - Read-only: always allowed
 * - Safe workflow prep (dedup/import/apply/phase transfer/interview draft w/o external notice/Offer draft): auto-allowed with `executeWrite: true` + `purpose`
 * - External interview invitations, `SendOffer`, `Entry`, blacklist, org master data: STRICT HITL (`confirmedByUser: true` required)
 */
export function evaluateBeisenHitlGuard(
  endpoint: Pick<BeisenRegistryEndpoint, 'action' | 'write'> & {
    workflow?: BeisenWorkflowGroup
  },
  params?: Record<string, unknown> | unknown[]
): BeisenHitlAssessment {
  if (isHardBlockedBeisenAction(endpoint)) {
    return {
      tier: 'hard_blocked',
      requiresUserConfirmation: false,
      code: BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
      reason: BEISEN_OFFER_WRITE_HARD_BLOCKED_REASON
    }
  }
  if (!endpoint.write) {
    return { tier: 'read_only', requiresUserConfirmation: false, code: null, reason: null }
  }
  if (ALWAYS_HITL_BEISEN_ACTIONS.has(endpoint.action)) {
    return {
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_CONFIRMATION_REQUIRED',
      reason: `北森高影响动作「${endpoint.action}」（正式入职 / 信息采集 / 黑名单 / 主数据变更）必须由 HR 显式确认后才能执行（需传 confirmedByUser: true）。`
    }
  }
  if (doesBeisenPayloadTriggerExternalNotice(endpoint.action, params)) {
    return {
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED',
      reason: `北森面试动作「${endpoint.action}」开启了对外邮件/短信通知，必须由 HR 确认收件人、时间与模板并显式授权（confirmedByUser: true）后才能发送；若仅生成草稿请关闭通知参数。`
    }
  }
  return { tier: 'auto_write', requiresUserConfirmation: false, code: null, reason: null }
}

const CALENDAR_TIME_WINDOW_MAX_MS = 30 * 24 * 60 * 60 * 1_000

/**
 * Official Beisen `Recruitment.InterviewArrangement` datasource options
 * (verified via `open.italent.cn/api/Metadata/GetDataSource` and CIQTEK live readback).
 */
export const BEISEN_INTERVIEW_WAY_OPTIONS = Object.freeze({
  1: '现场面试',
  2: '电话面试',
  3: '视频面试'
} as const)

export const BEISEN_VIDEO_WAY_OPTIONS = Object.freeze({
  0: '其他（自定义视频链接/会议号，不自动生成腾讯会议）',
  1: '北森视频面试',
  2: '牛客视频面试',
  3: '赛码视频面试',
  4: '腾讯会议',
  5: '飞书视频面试',
  6: '如流',
  7: 'ShowMeBug',
  8: 'Teams',
  9: '钉钉视频面试',
  10: 'Zoom'
} as const)

export const BEISEN_DEFAULT_TENANT_VIDEO_WAY = 4 as const
export const BEISEN_DEFAULT_TENANT_VIDEO_WAY_NAME = '腾讯会议' as const

export const BEISEN_VIDEO_INTERVIEW_JOB_TYPE_OPTIONS = Object.freeze({
  1: '技术',
  2: '非技术'
} as const)

export const BEISEN_NOTICE_SETTING_OPTIONS = Object.freeze({
  1: '邮件',
  2: '短信',
  3: '智能外呼'
} as const)

export const BEISEN_ELINK_TAB_OPTIONS = Object.freeze({
  '1': '原始简历',
  '2': '标准简历',
  '3': '筛选结果',
  '4': '面试评价',
  '5': '测评报告',
  '6': '应聘轨迹',
  '7': '附加资料',
  '8': '考试结果',
  '9': '试工评价',
  '10': '闪面报告',
  '12': '背调结果',
  '14': '问卷调研',
  '15': 'AI面试'
} as const)

const INTERVIEW_VIDEO_ACTIONS = new Set<string>([
  'ArrangeSingleInterview',
  'EditSingleInterview'
])

const BEISEN_ACTION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'Calendar/GetByOwnerAndTime': 'GetByOwnerAndTime'
})

const VALID_VIDEO_WAY_SET = new Set<number>(
  Object.keys(BEISEN_VIDEO_WAY_OPTIONS).map((k) => Number(k))
)

const VIDEO_WAY_INLINE_SUMMARY =
  '枚举值：4=腾讯会议（国仪量子默认，系统自动生成候选人/面试官双端腾讯会议链接，无需传 videoAppAccountId，面试官≤10人且开始时间不能选过去）；1=北森视频面试；2=牛客视频面试（需生态账号与 videoInterviewJobType）；3=赛码视频面试（需生态账号与 videoInterviewJobType）；5=飞书视频面试；6=如流；7=ShowMeBug；8=Teams；9=钉钉视频面试；10=Zoom；0=其他（自定义外链/会议号，不会自动生成腾讯会议）。'

export function validateBeisenInterviewVideoParams(
  action: string,
  params: Record<string, unknown> | unknown[] | undefined
): void {
  if (!INTERVIEW_VIDEO_ACTIONS.has(action)) return
  if (!params || typeof params !== 'object' || Array.isArray(params)) return
  const obj = params as Record<string, unknown>
  const rawWay = obj.interviewWayId
  const hasWay = rawWay !== undefined && rawWay !== null
  const interviewWayId = hasWay ? Number(rawWay) : null
  const rawVideoTool = obj.videoTool

  if (interviewWayId === 3) {
    if (
      rawVideoTool === undefined ||
      rawVideoTool === null ||
      typeof rawVideoTool !== 'object' ||
      Array.isArray(rawVideoTool)
    ) {
      throw new Error(
        `BEISEN_VIDEO_TOOL_REQUIRED: 视频面试（interviewWayId=3）必须显式传入 videoTool.videoWay；省略 videoTool 会导致北森按 videoWay=0（其他）建单且不会自动生成腾讯会议链接。国仪量子默认腾讯会议请传 videoTool: { videoWay: ${BEISEN_DEFAULT_TENANT_VIDEO_WAY} }（无需传 videoAppAccountId）；自定义外链请传 videoTool: { videoWay: 0, videoUrl: "..." }。`
      )
    }
    const vt = rawVideoTool as Record<string, unknown>
    if (vt.videoWay === undefined || vt.videoWay === null) {
      throw new Error(
        `BEISEN_VIDEO_TOOL_REQUIRED: 视频面试（interviewWayId=3）的 videoTool 必须显式指定 videoWay（国仪量子默认腾讯会议请传 videoWay: ${BEISEN_DEFAULT_TENANT_VIDEO_WAY}）。`
      )
    }
  }

  if (rawVideoTool === undefined || rawVideoTool === null) return
  if (typeof rawVideoTool !== 'object' || Array.isArray(rawVideoTool)) {
    throw new Error('BEISEN_VIDEO_TOOL_INVALID: videoTool 必须为对象（如 { videoWay: 4 }）。')
  }

  if (hasWay && interviewWayId !== 3) {
    throw new Error(
      `BEISEN_VIDEO_TOOL_WAY_MISMATCH: 传入 videoTool 时 interviewWayId 必须为 3（视频面试），当前为 ${String(rawWay)}。`
    )
  }

  const vt = rawVideoTool as Record<string, unknown>
  if (vt.videoWay === undefined || vt.videoWay === null) return

  if (typeof vt.videoWay !== 'number' || !Number.isSafeInteger(vt.videoWay) || !VALID_VIDEO_WAY_SET.has(vt.videoWay)) {
    throw new Error(
      `BEISEN_VIDEO_WAY_INVALID: videoTool.videoWay 无效（当前值 ${JSON.stringify(vt.videoWay)}）。${VIDEO_WAY_INLINE_SUMMARY}`
    )
  }

  const videoWay = vt.videoWay
  if (videoWay === BEISEN_DEFAULT_TENANT_VIDEO_WAY) {
    if (Array.isArray(obj.interviewerIds) && obj.interviewerIds.length > 10) {
      throw new Error(
        'BEISEN_TENCENT_MEETING_INTERVIEWER_LIMIT: 腾讯会议（videoWay=4）单场面试官人数不能超过 10 人。'
      )
    }
  } else if (videoWay === 2 || videoWay === 3) {
    if (vt.videoInterviewJobType === undefined || vt.videoInterviewJobType === null) {
      const toolLabel = videoWay === 2 ? '牛客视频面试' : '赛码视频面试'
      throw new Error(
        `BEISEN_VIDEO_JOB_TYPE_REQUIRED: videoWay=${videoWay} 对应「${toolLabel}」（非腾讯会议），必须传 videoInterviewJobType（1=技术，2=非技术）且依赖生态账号；如需自动生成腾讯会议链接请使用 videoWay=${BEISEN_DEFAULT_TENANT_VIDEO_WAY}。`
      )
    }
  } else if (videoWay === 0) {
    const hasCustomLink = [
      vt.videoUrl,
      vt.interviewerVideoUrl,
      vt.applicantVideoUrl,
      vt.meetingNumber
    ].some((v) => typeof v === 'string' && v.trim().length > 0)
    if (!hasCustomLink) {
      throw new Error(
        `BEISEN_CUSTOM_VIDEO_LINK_REQUIRED: videoWay=0 代表「其他（自定义视频工具）」，不会自动生成腾讯会议链接，必须至少填写 videoUrl / interviewerVideoUrl / applicantVideoUrl / meetingNumber 之一；如需自动生成腾讯会议链接请传 videoTool: { videoWay: ${BEISEN_DEFAULT_TENANT_VIDEO_WAY} }。`
      )
    }
  }
}

export function validateBeisenCalendarQueryParams(
  action: string,
  params: Record<string, unknown> | unknown[] | undefined
): void {
  if (!/GetByOwnerAndTime|Calendar/i.test(action)) return
  if (!params || typeof params !== 'object' || Array.isArray(params)) return
  const obj = params as Record<string, unknown>
  const pairs: ReadonlyArray<[string, string]> = [
    ['startTime', 'endTime'],
    ['start', 'end'],
    ['startDate', 'endDate']
  ]
  for (const [startKey, endKey] of pairs) {
    const rawStart = obj[startKey]
    const rawEnd = obj[endKey]
    if (rawStart === undefined && rawEnd === undefined) continue
    const startRes = beisenAsiaShanghaiDateTimeSchema.safeParse(rawStart)
    const endRes = beisenAsiaShanghaiDateTimeSchema.safeParse(rawEnd)
    if (!startRes.success || !endRes.success) {
      throw new Error(
        `BEISEN_CALENDAR_TIME_FORMAT_INVALID: 日历查询「${action}」的 ${startKey}/${endKey} 必须使用 Asia/Shanghai 裸格式 YYYY-MM-DDTHH:mm:ss（严禁带 UTC Z 或时区偏移）。`
      )
    }
    const startMs = Date.parse(`${startRes.data}+08:00`)
    const endMs = Date.parse(`${endRes.data}+08:00`)
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new Error(
        `BEISEN_CALENDAR_TIME_RANGE_INVALID: 日历查询「${action}」结束时间不能早于开始时间。`
      )
    }
    if (endMs - startMs >= CALENDAR_TIME_WINDOW_MAX_MS) {
      throw new Error(
        `BEISEN_CALENDAR_TIME_WINDOW_EXCEEDED: 日历查询「${action}」时间跨度必须严格小于 30 天。`
      )
    }
  }
}

function parseDotEnvFile(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const cleaned = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIdx = cleaned.indexOf('=')
    if (eqIdx <= 0) continue
    const key = cleaned.slice(0, eqIdx).trim()
    let val = cleaned.slice(eqIdx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    if (key) out[key] = val
  }
  return out
}

interface WorkflowApiModule {
  buildRequest: (
    entry: BeisenRegistryEndpoint,
    params: unknown,
    options?: { executeWrite?: boolean; purpose?: string; query?: Record<string, unknown> }
  ) => { url: string; method: string; body?: string }
  invoke: (
    entry: BeisenRegistryEndpoint,
    params: unknown,
    options?: {
      executeWrite?: boolean
      purpose?: string
      query?: Record<string, unknown>
      maxBatches?: number
      client?: unknown
      fetchImpl?: typeof globalThis.fetch
    }
  ) => Promise<{ summary: Record<string, unknown>; data?: unknown; rows?: unknown[] }>
  loadRegistry: () => { endpoints: BeisenRegistryEndpoint[] }
}

interface RecruitmentApiClientLike {
  token: () => Promise<string>
}

interface RecruitmentApiModule {
  BeisenClient: new (options?: {
    env?: NodeJS.ProcessEnv
    fetchImpl?: typeof globalThis.fetch
    cachePath?: string
  }) => RecruitmentApiClientLike
}

function resolveEndpointRefSchema(
  schema: Record<string, unknown> | undefined,
  components: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  let cur = schema
  const seen = new Set<string>()
  while (
    cur &&
    typeof cur === 'object' &&
    (typeof cur.$ref === 'string' || typeof cur.ref === 'string')
  ) {
    const refStr = typeof cur.$ref === 'string' ? cur.$ref : String(cur.ref)
    const key = refStr.split('/').pop() ?? ''
    if (!key || seen.has(key)) break
    seen.add(key)
    const next = components?.[key]
    if (!next || typeof next !== 'object') break
    cur = next as Record<string, unknown>
  }
  return cur
}

/**
 * Safely unwraps an accidental single-layer `{"body": ...}` shell ONLY when the Beisen OpenAPI
 * endpoint defines a top-level body parameter whose schema does not itself contain a `body` field.
 */
export function unwrapBeisenSingleBodyShell(
  entry: Pick<BeisenRegistryEndpoint, 'action' | 'parameters' | 'components'>,
  params: Record<string, unknown> | unknown[] | undefined
): Record<string, unknown> | unknown[] | undefined {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return params
  }
  const keys = Object.keys(params)
  if (keys.length !== 1 || keys[0] !== 'body') {
    return params
  }

  const hasQueryNamedBody = entry.parameters.some((p) => p.in === 'query' && p.name === 'body')
  if (hasQueryNamedBody) {
    return params
  }

  const bodyParam = entry.parameters.find((p) => p.in === 'body')
  if (!bodyParam) {
    throw new Error(
      `BEISEN_INVALID_ARGS: 接口「${entry.action}」无 body 参数，请直接传扁平查询参数对象作为 params（不要外包 {"body": ...}）。`
    )
  }

  const resolvedSchema = resolveEndpointRefSchema(
    bodyParam.schema as Record<string, unknown> | undefined,
    entry.components
  )
  const props = resolvedSchema?.properties
  if (props && typeof props === 'object' && Object.hasOwn(props, 'body')) {
    return params
  }

  let inner: unknown = (params as Record<string, unknown>).body
  if (typeof inner === 'string') {
    const parsedInner = normalizeJsonToolArg(inner, {
      fieldName: 'params.body',
      expect: 'object_or_array',
      allowEmpty: false
    })
    if (!parsedInner.ok) {
      throw new Error(`BEISEN_INVALID_ARGS: ${parsedInner.error}`)
    }
    inner = parsedInner.value
  }

  const expectedBodyType =
    typeof resolvedSchema?.type === 'string' ? resolvedSchema.type.toLowerCase() : ''
  if (expectedBodyType === 'array') {
    if (Array.isArray(inner)) return inner
    throw new Error(
      `BEISEN_INVALID_ARGS: 接口「${entry.action}」请直接传扁平 JSON 数组作为 params（如 ["..."]），不要外包 {"body": ...}。`
    )
  }
  if (expectedBodyType === 'object') {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      return inner as Record<string, unknown>
    }
    throw new Error(
      `BEISEN_INVALID_ARGS: 接口「${entry.action}」请直接传扁平 JSON 对象作为 params，不要外包 {"body": ...}。`
    )
  }
  if (inner && typeof inner === 'object') {
    return inner as Record<string, unknown> | unknown[]
  }
  throw new Error(
    `BEISEN_INVALID_ARGS: 接口「${entry.action}」请直接传扁平 JSON 参数作为 params，不要外包 {"body": ...}。`
  )
}

interface BeisenOpenApiHealthSnapshot {
  readonly fingerprint: string | null
  readonly health: BeisenOpenApiHealthState
  readonly lastErrorCode: string | null
  readonly lastErrorSummary: string | null
  readonly lastCheckedAt: string | null
}

const TRUSTED_IP_ERR_RE = /ip|白名单|受信|whitelist|trusted_ip/i
const LOCAL_ARG_VALIDATION_ERR_RE =
  /^(?:UNKNOWN_FIELD:|UNKNOWN_QUERY:|REQUIRED:|OBJECT:|ARRAY:|ARRAY_REQUIRED:|ARRAY_LIMIT:|INTEGER:|NUMBER:|BOOLEAN:|STRING:|GUID:|DATE:|ENUM:|NULL:|MIN_ITEMS:|MAX_ITEMS:|TIME_RANGE|FIELD_SELECTION_REQUIRED|FIELD_SCOPE|MODULE_SCOPE|SEARCH_IDENTIFIER_REQUIRED|USER_SCOPE:|BATCH_LIMIT:|WRITE_NOT_AUTHORIZED|PURPOSE_REQUIRED|OFFICIAL_HOST_REQUIRED|BASE_URL:|BEISEN_INVALID_ARGS|BEISEN_PURPOSE_REQUIRED|BEISEN_VIDEO_|BEISEN_CALENDAR_|BEISEN_TENCENT_MEETING_|BEISEN_CUSTOM_VIDEO_|UNKNOWN_BEISEN_ACTION)/

function computeOpenApiCredentialFingerprint(env: NodeJS.ProcessEnv): string | null {
  const key = env.BEISEN_APP_KEY?.trim()
  const secret = env.BEISEN_APP_SECRET?.trim()
  if (!key || !secret) return null
  const baseUrl = (env.BEISEN_BASE_URL || 'https://openapi.italent.cn').trim().replace(/\/$/, '')
  return createHash('sha256').update(`${key}\0${secret}\0${baseUrl}`).digest('hex')
}

function classifyOpenApiHealthFromSummary(
  summary: Record<string, unknown>,
  isOk: boolean
): {
  health: BeisenOpenApiHealthState
  lastErrorCode: string | null
  lastErrorSummary: string | null
} | null {
  const http = Number(summary.http)
  const bizCode = Number(summary.code ?? summary.businessCode)
  const statusStr = String(summary.status ?? '')
  const reasonStr = String(summary.reason ?? '')
  const msgStr = String(summary.message ?? '')

  if (isOk) {
    return {
      health: 'healthy',
      lastErrorCode: null,
      lastErrorSummary: null
    }
  }

  if (
    statusStr === 'AUTHORIZATION_REQUIRED' ||
    http === 401 ||
    http === 403 ||
    bizCode === 401 ||
    bizCode === 403
  ) {
    const isExplicitIpBlock =
      reasonStr === 'CHECK_TRUSTED_IP' ||
      TRUSTED_IP_ERR_RE.test(msgStr) ||
      ((http === 403 || bizCode === 403) &&
        reasonStr !== 'CHECK_EXACT_INTERFACE_ENTITY_FIELDS_AND_TOKEN' &&
        (!msgStr || /forbidden|access denied/i.test(msgStr)))
    if (isExplicitIpBlock) {
      return {
        health: 'ip_blocked',
        lastErrorCode: 'BEISEN_OPENAPI_IP_BLOCKED',
        lastErrorSummary: '当前网络出口 IP 不在北森受信白名单（403）'
      }
    }
    if (http === 401 || bizCode === 401) {
      return {
        health: 'auth_failed',
        lastErrorCode: 'BEISEN_OPENAPI_AUTH_FAILED',
        lastErrorSummary: '北森 OpenAPI 鉴权失败（401）'
      }
    }
    return {
      health: 'auth_failed',
      lastErrorCode: 'BEISEN_OPENAPI_FORBIDDEN',
      lastErrorSummary: '北森 OpenAPI 接口权限不足（403）'
    }
  }

  if (Number.isFinite(http) && http >= 500) {
    return {
      health: 'error',
      lastErrorCode: `BEISEN_OPENAPI_HTTP_${http}`,
      lastErrorSummary: `北森 OpenAPI 服务端异常（HTTP ${http}）`
    }
  }

  if (statusStr === 'RESPONSE_SHAPE_ERROR') {
    return {
      health: 'error',
      lastErrorCode: 'BEISEN_OPENAPI_RESPONSE_SHAPE_ERROR',
      lastErrorSummary: '北森 OpenAPI 返回响应结构异常'
    }
  }

  // Non-auth HTTP 200 business/parameter errors (e.g. bad query value) do not indicate broken auth/IP.
  return null
}

function sanitizeBeisenOpenApiErrorText(input: string, env: NodeJS.ProcessEnv): string {
  let safe = redactSecrets(input)
    .replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => {
      const qIdx = match.indexOf('?')
      return qIdx >= 0 ? `${match.slice(0, qIdx)}?[REDACTED]` : match
    })
    .replace(
      /([?&](?:access_token|app_secret|quark_s|token|sig|signature)=)[^&\s"'<>)]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /((?:access_token|app_secret|quark_s)["']?\s*[:=]\s*["']?)[^\s&"',;}\])]+/gi,
      '$1[REDACTED]'
    )
    .replace(/((?:set-cookie|cookie)\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
  for (const secretVal of [env.BEISEN_APP_KEY, env.BEISEN_APP_SECRET]) {
    const trimmed = (secretVal ?? '').trim()
    if (trimmed.length >= 6) {
      safe = safe.split(trimmed).join('[REDACTED]')
    }
  }
  return safe
}

function classifyOpenApiHealthFromError(
  rawMessage: string
): {
  health: BeisenOpenApiHealthState
  lastErrorCode: string
  lastErrorSummary: string
} | null {
  const msg = rawMessage.trim()
  if (!msg || LOCAL_ARG_VALIDATION_ERR_RE.test(msg)) {
    return null
  }
  const tokenMatch = /TOKEN_AUTH_FAILED:http=(\d+)(?::([a-z0-9_]+))?/i.exec(msg)
  if (tokenMatch) {
    const status = Number(tokenMatch[1])
    const tag = (tokenMatch[2] ?? '').toLowerCase()
    if (status === 403 || tag === 'trusted_ip') {
      return {
        health: 'ip_blocked',
        lastErrorCode: 'BEISEN_OPENAPI_IP_BLOCKED',
        lastErrorSummary: '当前网络出口 IP 不在北森受信白名单（403）'
      }
    }
    return {
      health: 'auth_failed',
      lastErrorCode: status === 401 ? 'BEISEN_OPENAPI_AUTH_FAILED' : `BEISEN_OPENAPI_TOKEN_HTTP_${status}`,
      lastErrorSummary:
        status === 401
          ? '北森 OpenAPI 鉴权失败（401）'
          : `北森 OpenAPI 令牌获取失败（HTTP ${status}）`
    }
  }
  if (/TOKEN_AUTH_FAILED|CREDENTIALS_MISSING/i.test(msg)) {
    return {
      health: 'auth_failed',
      lastErrorCode: 'BEISEN_OPENAPI_AUTH_FAILED',
      lastErrorSummary: '北森 OpenAPI 鉴权失败（401）'
    }
  }
  if (/NON_JSON_RESPONSE:http=403/i.test(msg)) {
    return {
      health: 'ip_blocked',
      lastErrorCode: 'BEISEN_OPENAPI_IP_BLOCKED',
      lastErrorSummary: '当前网络出口 IP 不在北森受信白名单（403）'
    }
  }
  if (/NON_JSON_RESPONSE:http=401/i.test(msg)) {
    return {
      health: 'auth_failed',
      lastErrorCode: 'BEISEN_OPENAPI_AUTH_FAILED',
      lastErrorSummary: '北森 OpenAPI 鉴权失败（401）'
    }
  }
  return {
    health: 'error',
    lastErrorCode: 'BEISEN_OPENAPI_TRANSPORT_ERROR',
    lastErrorSummary: '北森 OpenAPI 请求失败（网络异常或超时）'
  }
}

export function resolveBeisenAssetsDir(overrideDir?: string): string {
  if (overrideDir) return path.resolve(overrideDir)
  const pkgRoot = getPluginPackageRoot()
  const pkgAssets = path.join(pkgRoot, 'assets', 'beisen')
  if (fsSync.existsSync(path.join(pkgAssets, 'assets', 'data', 'recruitment_workflows.json'))) {
    return pkgAssets
  }
  // Fallback when running directly from source tree
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..', '..', 'assets', 'beisen')
}

export class BeisenWorkflowService {
  private readonly configStore: ConfigStore
  private readonly envFilePath: string
  private readonly assetsDir: string
  private readonly envOverride?: NodeJS.ProcessEnv
  private readonly fetchImpl?: typeof globalThis.fetch
  private registryCache: BeisenRegistryEndpoint[] | null = null
  private workflowModPromise: Promise<WorkflowApiModule> | null = null
  private recruitmentModPromise: Promise<RecruitmentApiModule> | null = null
  private readonly statusListeners = new Set<(payload: BeisenStatusSsePayload) => void>()
  private openApiHealthState: BeisenOpenApiHealthSnapshot = {
    fingerprint: null,
    health: 'unknown',
    lastErrorCode: null,
    lastErrorSummary: null,
    lastCheckedAt: null
  }
  readonly webProtocol: BeisenWebProtocolService
  readonly offerWeb: BeisenOfferProtocolService
  readonly interviewReadback: BeisenInterviewReadbackService

  constructor(options: BeisenServiceOptions) {
    this.configStore = options.configStore
    this.envFilePath =
      options.envFilePath ?? path.join(this.configStore.getWorkbenchDir(), 'beisen-openapi.env')
    this.assetsDir = resolveBeisenAssetsDir(options.assetsDir)
    this.envOverride = options.envOverride
    this.fetchImpl = options.fetchImpl
    const workbenchDir = this.configStore.getWorkbenchDir()
    const isTempWorkspace = path
      .resolve(workbenchDir)
      .startsWith(`${path.resolve(os.tmpdir())}${path.sep}`)
    const isolatedWebDir = isTempWorkspace ? path.join(workbenchDir, 'beisen-web') : null
    this.webProtocol = new BeisenWebProtocolService({
      fetchImpl: options.fetchImpl,
      ...(isolatedWebDir
        ? {
            sessionFilePath: path.join(isolatedWebDir, 'session.json'),
            ledgerDir: path.join(isolatedWebDir, 'screening-ledger'),
            legacyLedgerDir: path.join(isolatedWebDir, 'legacy-screening-ledger')
          }
        : {}),
      ...(options.webProtocolOptions ?? {})
    })
    this.offerWeb = new BeisenOfferProtocolService({
      webProtocol: this.webProtocol,
      ...(isolatedWebDir ? { ledgerDir: path.join(isolatedWebDir, 'offer-ledger') } : {})
    })
    this.interviewReadback = new BeisenInterviewReadbackService({
      caller: this,
      watchesFilePath:
        options.watchesFilePath ??
        defaultBeisenInterviewWatchesPath(this.configStore.getWorkbenchDir())
    })
  }

  private getEffectiveOpenApiHealth(env: NodeJS.ProcessEnv): {
    configured: boolean
    openApiHealth: BeisenOpenApiHealthState
    openApiLastErrorCode: string | null
    openApiLastErrorSummary: string | null
    openApiLastCheckedAt: string | null
  } {
    const fp = computeOpenApiCredentialFingerprint(env)
    if (!fp) {
      return {
        configured: false,
        openApiHealth: 'unknown',
        openApiLastErrorCode: null,
        openApiLastErrorSummary: null,
        openApiLastCheckedAt: null
      }
    }
    if (this.openApiHealthState.fingerprint !== null && this.openApiHealthState.fingerprint !== fp) {
      this.openApiHealthState = {
        fingerprint: fp,
        health: 'unknown',
        lastErrorCode: null,
        lastErrorSummary: null,
        lastCheckedAt: null
      }
    }
    return {
      configured: true,
      openApiHealth: this.openApiHealthState.health,
      openApiLastErrorCode: this.openApiHealthState.lastErrorCode,
      openApiLastErrorSummary: this.openApiHealthState.lastErrorSummary,
      openApiLastCheckedAt: this.openApiHealthState.lastCheckedAt
    }
  }

  private emitStatusPayload(payload: BeisenStatusSsePayload): void {
    for (const listener of this.statusListeners) {
      try {
        listener(payload)
      } catch {
        // Never break state transitions due to listener errors
      }
    }
  }

  private recordOpenApiHealth(
    env: NodeJS.ProcessEnv,
    update: {
      health: BeisenOpenApiHealthState
      lastErrorCode: string | null
      lastErrorSummary: string | null
      checkedAt: string
    }
  ): void {
    const fp = computeOpenApiCredentialFingerprint(env)
    this.openApiHealthState = {
      fingerprint: fp,
      health: update.health,
      lastErrorCode: update.lastErrorCode,
      lastErrorSummary: update.lastErrorSummary,
      lastCheckedAt: update.checkedAt
    }
    this.emitStatusPayload({
      personalWeb: this.webProtocol.getStatus(),
      openApiConfigured: Boolean(fp),
      openApiHealth: this.openApiHealthState.health,
      openApiLastErrorCode: this.openApiHealthState.lastErrorCode,
      openApiLastErrorSummary: this.openApiHealthState.lastErrorSummary,
      openApiLastCheckedAt: this.openApiHealthState.lastCheckedAt,
      updatedAt: update.checkedAt
    })
  }

  subscribeWebStatus(listener: (payload: BeisenStatusSsePayload) => void): () => void {
    this.statusListeners.add(listener)
    const unsubscribeWeb = this.webProtocol.subscribe((personalWeb: BeisenPersonalWebStatus) => {
      void this.resolveCredentialsEnv()
        .then((env) => {
          const oa = this.getEffectiveOpenApiHealth(env)
          listener({
            personalWeb,
            openApiConfigured: oa.configured,
            openApiHealth: oa.openApiHealth,
            openApiLastErrorCode: oa.openApiLastErrorCode,
            openApiLastErrorSummary: oa.openApiLastErrorSummary,
            openApiLastCheckedAt: oa.openApiLastCheckedAt,
            updatedAt: new Date().toISOString()
          })
        })
        .catch(() => {
          listener({
            personalWeb,
            openApiConfigured: false,
            openApiHealth: 'unknown',
            openApiLastErrorCode: null,
            openApiLastErrorSummary: null,
            openApiLastCheckedAt: null,
            updatedAt: new Date().toISOString()
          })
        })
    })
    return () => {
      this.statusListeners.delete(listener)
      unsubscribeWeb()
    }
  }

  dispose(): void {
    this.interviewReadback.stopScheduler()
  }

  getEnvFilePath(): string {
    return this.envFilePath
  }

  private async loadWorkflowModule(): Promise<WorkflowApiModule> {
    if (!this.workflowModPromise) {
      const modUrl = pathToFileURL(path.join(this.assetsDir, 'scripts', 'workflow_api.mjs')).href
      this.workflowModPromise = import(modUrl) as Promise<WorkflowApiModule>
    }
    return this.workflowModPromise
  }

  private async loadRecruitmentModule(): Promise<RecruitmentApiModule> {
    if (!this.recruitmentModPromise) {
      const modUrl = pathToFileURL(
        path.join(this.assetsDir, 'scripts', 'recruitment_api.mjs')
      ).href
      this.recruitmentModPromise = import(modUrl) as Promise<RecruitmentApiModule>
    }
    return this.recruitmentModPromise
  }

  private loadEndpointsSync(): BeisenRegistryEndpoint[] {
    if (this.registryCache) return this.registryCache
    const regPath = path.join(this.assetsDir, 'assets', 'data', 'recruitment_workflows.json')
    const raw = fsSync.readFileSync(regPath, 'utf8')
    const parsed = JSON.parse(raw) as { endpoints: BeisenRegistryEndpoint[] }
    this.registryCache = parsed.endpoints
    return this.registryCache
  }

  private tryLoadEndpointsSync(): { ready: boolean; endpoints: BeisenRegistryEndpoint[] } {
    try {
      return { ready: true, endpoints: this.loadEndpointsSync() }
    } catch {
      return { ready: false, endpoints: [] }
    }
  }

  isWriteAction(actionName: string): boolean {
    const clean = actionName.trim()
    if (!clean) return false
    const { endpoints } = this.tryLoadEndpointsSync()
    const entry = endpoints.find((ep) => ep.action === clean)
    if (entry) return entry.write === true
    return HARD_BLOCKED_BEISEN_ACTIONS.has(clean) || ALWAYS_HITL_BEISEN_ACTIONS.has(clean)
  }

  /**
   * Resolves OpenAPI credentials with strict atomic-pair precedence:
   * explicit `this.envOverride` (unit tests / DI) > DSH managed `beisen-openapi.env` > ambient `process.env`.
   * `(BEISEN_APP_KEY, BEISEN_APP_SECRET)` are resolved atomically from a single source so a partial
   * `beisen-openapi.env` or `envOverride` NEVER mixes half a credential pair with stale `process.env`.
   * `BEISEN_BASE_URL` follows independent `envOverride > fileEnv > process.env` precedence.
   */
  private async resolveCredentialsEnv(): Promise<NodeJS.ProcessEnv> {
    let fileEnv: Record<string, string> = {}
    try {
      const raw = await fs.readFile(this.envFilePath, 'utf8')
      fileEnv = parseDotEnvFile(raw)
    } catch {
      fileEnv = {}
    }

    const overrideKey = this.envOverride?.BEISEN_APP_KEY?.trim() || undefined
    const overrideSecret = this.envOverride?.BEISEN_APP_SECRET?.trim() || undefined
    const overrideDeclaresCreds =
      this.envOverride !== undefined &&
      (Boolean(overrideKey || overrideSecret) ||
        Object.hasOwn(this.envOverride, 'BEISEN_APP_KEY') ||
        Object.hasOwn(this.envOverride, 'BEISEN_APP_SECRET'))

    const fileKey = fileEnv.BEISEN_APP_KEY?.trim() || undefined
    const fileSecret = fileEnv.BEISEN_APP_SECRET?.trim() || undefined
    const fileDeclaresCreds = Boolean(fileKey || fileSecret)

    let appKey: string | undefined
    let appSecret: string | undefined

    if (overrideDeclaresCreds) {
      appKey = overrideKey
      appSecret = overrideSecret
    } else if (fileDeclaresCreds) {
      appKey = fileKey
      appSecret = fileSecret
    } else if (this.envOverride === undefined) {
      appKey = process.env.BEISEN_APP_KEY?.trim() || undefined
      appSecret = process.env.BEISEN_APP_SECRET?.trim() || undefined
    }

    const baseUrl =
      this.envOverride !== undefined
        ? this.envOverride.BEISEN_BASE_URL?.trim() || fileEnv.BEISEN_BASE_URL?.trim() || undefined
        : fileEnv.BEISEN_BASE_URL?.trim() || process.env.BEISEN_BASE_URL?.trim() || undefined

    const resolvedEnv: NodeJS.ProcessEnv =
      this.envOverride !== undefined ? { ...this.envOverride } : { ...process.env }

    if (appKey !== undefined) resolvedEnv.BEISEN_APP_KEY = appKey
    else delete resolvedEnv.BEISEN_APP_KEY
    if (appSecret !== undefined) resolvedEnv.BEISEN_APP_SECRET = appSecret
    else delete resolvedEnv.BEISEN_APP_SECRET
    if (baseUrl !== undefined) resolvedEnv.BEISEN_BASE_URL = baseUrl
    else delete resolvedEnv.BEISEN_BASE_URL

    return resolvedEnv
  }

  /**
   * Read-only OAuth client_credentials probe against `POST /token` to verify active credentials
   * and trusted-IP eligibility without mutating any business records.
   */
  async probeOpenApiHealth(): Promise<{
    configured: boolean
    openApiHealth: BeisenOpenApiHealthState
    openApiLastErrorCode: string | null
    openApiLastErrorSummary: string | null
    openApiLastCheckedAt: string | null
  }> {
    const checkedAt = new Date().toISOString()
    const env = await this.resolveCredentialsEnv()
    if (!env.BEISEN_APP_KEY?.trim() || !env.BEISEN_APP_SECRET?.trim()) {
      return this.getEffectiveOpenApiHealth(env)
    }
    const recruitmentMod = await this.loadRecruitmentModule()
    const tokenCachePath = path.join(this.configStore.getWorkbenchDir(), 'beisen-token-cache.json')
    const client = new recruitmentMod.BeisenClient({
      env,
      fetchImpl: this.fetchImpl ?? globalThis.fetch,
      cachePath: tokenCachePath
    })
    try {
      await client.token()
      this.recordOpenApiHealth(env, {
        health: 'healthy',
        lastErrorCode: null,
        lastErrorSummary: null,
        checkedAt
      })
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err)
      const classified = classifyOpenApiHealthFromError(rawMsg) ?? {
        health: 'error' as const,
        lastErrorCode: 'BEISEN_OPENAPI_PROBE_FAILED',
        lastErrorSummary: '北森 OpenAPI 探活失败（网络或服务异常）'
      }
      this.recordOpenApiHealth(env, {
        health: classified.health,
        lastErrorCode: classified.lastErrorCode,
        lastErrorSummary: classified.lastErrorSummary,
        checkedAt
      })
    }
    return this.getEffectiveOpenApiHealth(env)
  }

  async getStatus(options?: {
    verifyWebLive?: boolean
    verifyOpenApiLive?: boolean
  }): Promise<BeisenStatusSummary> {
    const { ready: registryReady, endpoints } = this.tryLoadEndpointsSync()
    if (options?.verifyOpenApiLive) {
      await this.probeOpenApiHealth()
    }
    const env = await this.resolveCredentialsEnv()
    const oaHealth = this.getEffectiveOpenApiHealth(env)
    const workflows: Record<string, number> = {}
    const hardBlockedSet = new Set<string>(HARD_BLOCKED_BEISEN_ACTIONS)
    for (const ep of endpoints) {
      workflows[ep.workflow] = (workflows[ep.workflow] ?? 0) + 1
      if (isHardBlockedBeisenAction(ep)) {
        hardBlockedSet.add(ep.action)
      }
    }
    const personalWeb = options?.verifyWebLive
      ? (await this.webProtocol.verifyLive()).personalWeb
      : this.webProtocol.getStatus()
    return {
      configured: oaHealth.configured,
      registryReady,
      envFilePath: this.envFilePath,
      baseUrl: (env.BEISEN_BASE_URL || 'https://openapi.italent.cn').trim(),
      endpointCount: endpoints.length,
      workflows,
      hitlProtectedActions: [...ALWAYS_HITL_BEISEN_ACTIONS].sort(),
      hardBlockedActions: [...hardBlockedSet].sort(),
      openApiHealth: oaHealth.openApiHealth,
      openApiLastErrorCode: oaHealth.openApiLastErrorCode,
      openApiLastErrorSummary: oaHealth.openApiLastErrorSummary,
      openApiLastCheckedAt: oaHealth.openApiLastCheckedAt,
      tenantHints: {
        timezone: 'Asia/Shanghai',
        dateTimeFormat: 'YYYY-MM-DDTHH:mm:ss',
        defaultApplicantInterviewTemplateCode: 'ApplicantInterviewInvitation',
        defaultVideoWay: BEISEN_DEFAULT_TENANT_VIDEO_WAY,
        defaultVideoWayName: BEISEN_DEFAULT_TENANT_VIDEO_WAY_NAME
      },
      personalWeb
    }
  }

  listActions(options: {
    workflow?: BeisenWorkflowGroup
    keyword?: string
    writeOnly?: boolean
  } = {}): BeisenActionSummary[] {
    const endpoints = this.loadEndpointsSync()
    const kw = (options.keyword || '').trim().toLowerCase()
    return endpoints
      .filter((ep) => {
        if (options.workflow && ep.workflow !== options.workflow) return false
        if (options.writeOnly && !ep.write) return false
        if (kw) {
          const hay = `${ep.action} ${ep.name} ${ep.workflow} ${ep.module ?? ''}`.toLowerCase()
          if (!hay.includes(kw)) return false
        }
        return true
      })
      .map((ep) => {
        const hitl = evaluateBeisenHitlGuard(ep)
        const blocked = hitl.tier === 'hard_blocked'
        return {
          action: ep.action,
          name: ep.name,
          workflow: ep.workflow,
          method: ep.method,
          write: ep.write,
          hitlTier: hitl.tier,
          hitlReason: hitl.reason,
          blocked,
          blockReason: blocked ? (hitl.code ?? BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE) : null,
          evidenceStatus: ep.evidenceStatus || 'NOT_TESTED'
        }
      })
  }

  describeAction(actionName: string): BeisenRegistryEndpoint & {
    hitlTier: BeisenHitlTier
    hitlReason: string | null
    blocked: boolean
    blockReason: string | null
    fieldOptions?: Record<string, Readonly<Record<string | number, string>>>
    tenantInterviewDefaults?: {
      videoWay: number
      videoWayName: string
      maxInterviewersForTencentMeeting: number
      videoAppAccountIdRequired: boolean
    }
  } {
    const resolvedAction = BEISEN_ACTION_ALIASES[actionName.trim()] ?? actionName.trim()
    const endpoints = this.loadEndpointsSync()
    const entry = endpoints.find((ep) => ep.action === resolvedAction)
    if (!entry) {
      throw new Error(`UNKNOWN_BEISEN_ACTION: 未找到北森招聘动作「${actionName}」，请先调用 recruit_beisen_list_actions 查询准确名称。`)
    }
    const hitl = evaluateBeisenHitlGuard(entry)
    const blocked = hitl.tier === 'hard_blocked'

    if (!INTERVIEW_VIDEO_ACTIONS.has(entry.action)) {
      return {
        ...entry,
        hitlTier: hitl.tier,
        hitlReason: hitl.reason,
        blocked,
        blockReason: blocked ? (hitl.code ?? BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE) : null
      }
    }

    const clonedComponents = entry.components
      ? (JSON.parse(JSON.stringify(entry.components)) as Record<string, unknown>)
      : undefined
    if (clonedComponents) {
      for (const comp of Object.values(clonedComponents)) {
        if (!comp || typeof comp !== 'object') continue
        const props = (comp as Record<string, unknown>).properties
        if (!props || typeof props !== 'object') continue
        const videoWayProp = (props as Record<string, unknown>).videoWay
        if (videoWayProp && typeof videoWayProp === 'object') {
          const desc = String((videoWayProp as Record<string, unknown>).description ?? '')
          if (!desc.includes('4=腾讯会议')) {
            ;(videoWayProp as Record<string, unknown>).description =
              `${desc}\n${VIDEO_WAY_INLINE_SUMMARY}`.trim()
          }
        }
      }
    }

    return {
      ...entry,
      ...(clonedComponents ? { components: clonedComponents } : {}),
      hitlTier: hitl.tier,
      hitlReason: hitl.reason,
      blocked,
      blockReason: blocked ? (hitl.code ?? BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE) : null,
      fieldOptions: {
        interviewWayId: BEISEN_INTERVIEW_WAY_OPTIONS,
        videoWay: BEISEN_VIDEO_WAY_OPTIONS,
        videoInterviewJobType: BEISEN_VIDEO_INTERVIEW_JOB_TYPE_OPTIONS,
        applicantNoticeSetting: BEISEN_NOTICE_SETTING_OPTIONS,
        interviewerNoticeSetting: BEISEN_NOTICE_SETTING_OPTIONS,
        elinkTabs: BEISEN_ELINK_TAB_OPTIONS
      },
      tenantInterviewDefaults: {
        videoWay: BEISEN_DEFAULT_TENANT_VIDEO_WAY,
        videoWayName: BEISEN_DEFAULT_TENANT_VIDEO_WAY_NAME,
        maxInterviewersForTencentMeeting: 10,
        videoAppAccountIdRequired: false
      }
    }
  }

  async callAction(options: BeisenCallOptions): Promise<BeisenCallResult> {
    const checkedAt = new Date().toISOString()
    const entry = this.describeAction(options.action)

    // Defensive JSON normalization (handles stringified / double-escaped params & query even on direct service calls)
    const normalizedParamsRes = normalizeJsonToolArg(options.params as unknown, {
      fieldName: 'params',
      expect: 'object_or_array'
    })
    if (!normalizedParamsRes.ok) {
      throw new Error(`BEISEN_INVALID_ARGS: ${normalizedParamsRes.error}`)
    }
    const normalizedQueryRes = normalizeJsonToolArg(options.query as unknown, {
      fieldName: 'query',
      expect: 'object'
    })
    if (!normalizedQueryRes.ok) {
      throw new Error(`BEISEN_INVALID_ARGS: ${normalizedQueryRes.error}`)
    }

    // 0. Code-level Tier X HARD BAN BEFORE any schema/body checks so Offer writes are unconditionally blocked
    //    (0 network requests, even if executeWrite=true AND confirmedByUser=true!)
    if (isHardBlockedBeisenAction(entry)) {
      const hardHitl = evaluateBeisenHitlGuard(entry, normalizedParamsRes.value)
      return {
        ok: false,
        mode: 'hard_blocked',
        action: entry.action,
        name: entry.name,
        workflow: entry.workflow,
        write: true,
        hitlTier: 'hard_blocked',
        requiresUserConfirmation: false,
        blockedCode: hardHitl.code ?? BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
        blockedReason: hardHitl.reason ?? BEISEN_OFFER_WRITE_HARD_BLOCKED_REASON,
        checkedAt
      }
    }

    const unwrappedParams = unwrapBeisenSingleBodyShell(entry, normalizedParamsRes.value)
    const params = unwrappedParams ?? {}
    const query = normalizedQueryRes.value ?? {}
    const hitl = evaluateBeisenHitlGuard(entry, params)

    // Strict Asia/Shanghai bare datetime & <30-day window guard for Calendar queries
    validateBeisenCalendarQueryParams(entry.action, params)

    // Strict video interview contract guard (prevent missing videoTool / wrong videoWay enum)
    validateBeisenInterviewVideoParams(entry.action, params)

    const workflowMod = await this.loadWorkflowModule()

    // 1. Write preview mode (default when executeWrite !== true): validate schema & return preview with 0 network calls
    if (entry.write && options.executeWrite !== true) {
      const previewPurpose = options.purpose?.trim() || 'dry-run-preview'
      const req = workflowMod.buildRequest(entry, params, {
        executeWrite: true,
        purpose: previewPurpose,
        query
      })
      return {
        ok: true,
        mode: 'preview',
        action: entry.action,
        name: entry.name,
        workflow: entry.workflow,
        write: true,
        hitlTier: hitl.tier,
        requiresUserConfirmation: hitl.requiresUserConfirmation,
        requestPreview: {
          method: req.method,
          url: req.url,
          hasBody: Boolean(req.body)
        },
        checkedAt
      }
    }

    // 2. Code-level Tier 3 HITL hard gate: MUST have explicit confirmedByUser: true
    if (entry.write && hitl.requiresUserConfirmation && options.confirmedByUser !== true) {
      const previewPurpose = options.purpose?.trim() || 'hitl-confirmation-pending'
      const req = workflowMod.buildRequest(entry, params, {
        executeWrite: true,
        purpose: previewPurpose,
        query
      })
      return {
        ok: false,
        mode: 'hitl_blocked',
        action: entry.action,
        name: entry.name,
        workflow: entry.workflow,
        write: true,
        hitlTier: 'hitl_required',
        requiresUserConfirmation: true,
        blockedCode: hitl.code ?? 'BEISEN_HITL_CONFIRMATION_REQUIRED',
        blockedReason:
          hitl.reason ??
          `北森动作「${entry.action}」属于人工审批闸门范围，请向 HR 展示预览并取得明确同意后再传 confirmedByUser: true。`,
        requestPreview: {
          method: req.method,
          url: req.url,
          hasBody: Boolean(req.body)
        },
        checkedAt
      }
    }

    // 3. Purpose mandatory for real writes
    const purpose = (options.purpose || '').trim()
    if (entry.write && !purpose) {
      throw new Error(
        `BEISEN_PURPOSE_REQUIRED: 执行北森写操作「${entry.action}」必须提供清晰的 purpose（说明业务目的与对象范围）。`
      )
    }

    const env = await this.resolveCredentialsEnv()
    if (!env.BEISEN_APP_KEY?.trim() || !env.BEISEN_APP_SECRET?.trim()) {
      throw new Error(
        `BEISEN_CREDENTIALS_MISSING: 未检测到北森 OpenAPI 凭据（请配置环境变量 BEISEN_APP_KEY/BEISEN_APP_SECRET 或 ${this.envFilePath}）。`
      )
    }

    const recruitmentMod = await this.loadRecruitmentModule()
    const tokenCachePath = path.join(this.configStore.getWorkbenchDir(), 'beisen-token-cache.json')
    const client = new recruitmentMod.BeisenClient({
      env,
      fetchImpl: this.fetchImpl ?? globalThis.fetch,
      cachePath: tokenCachePath
    })

    try {
      const res = await workflowMod.invoke(entry, params, {
        executeWrite: entry.write,
        purpose,
        query,
        maxBatches: options.maxBatches ?? 1,
        client,
        fetchImpl: this.fetchImpl ?? globalThis.fetch
      })
      const sanitizedSummary = { ...res.summary }
      if (typeof sanitizedSummary.message === 'string') {
        let safeSummaryMsg = redactSecrets(sanitizedSummary.message)
        for (const secretVal of [env.BEISEN_APP_KEY, env.BEISEN_APP_SECRET]) {
          const trimmed = (secretVal ?? '').trim()
          if (trimmed.length >= 6) {
            safeSummaryMsg = safeSummaryMsg.split(trimmed).join('[REDACTED]')
          }
        }
        sanitizedSummary.message = safeSummaryMsg
      }
      const statusStr = String(sanitizedSummary.status ?? '')
      const isOk = !['BUSINESS_ERROR', 'AUTHORIZATION_REQUIRED', 'RATE_LIMITED', 'SEMANTIC_INVALID', 'RESPONSE_SHAPE_ERROR'].includes(
        statusStr
      )
      const healthUpdate = classifyOpenApiHealthFromSummary(sanitizedSummary, isOk)
      if (healthUpdate) {
        this.recordOpenApiHealth(env, {
          ...healthUpdate,
          checkedAt
        })
      }
      return {
        ok: isOk,
        mode: entry.write ? 'executed' : 'read',
        action: entry.action,
        name: entry.name,
        workflow: entry.workflow,
        write: entry.write,
        hitlTier: hitl.tier,
        requiresUserConfirmation: hitl.requiresUserConfirmation,
        summary: sanitizedSummary,
        data: res.data,
        ...(res.rows !== undefined ? { rows: res.rows } : {}),
        checkedAt
      }
    } catch (err) {
      const rawErrMsg = err instanceof Error ? err.message : String(err)
      const healthErr = classifyOpenApiHealthFromError(rawErrMsg)
      if (healthErr) {
        this.recordOpenApiHealth(env, {
          ...healthErr,
          checkedAt
        })
      }
      const safeMsg = sanitizeBeisenOpenApiErrorText(rawErrMsg, env)
      throw new Error(`BEISEN_CALL_FAILED (${entry.action}): ${safeMsg}`)
    }
  }
}
